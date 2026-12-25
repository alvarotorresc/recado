// The two HTTP applications: the API, for the applications of the private network, and the
// few routes that phones, browsers and Brevo have to reach from outside.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { routePath } from 'hono/route';
import type pg from 'pg';
import type { Logger } from 'recado';
import { z } from 'zod';
import { authenticateBrevo, recordEvents } from './bounces.js';
import type { Vault } from './crypto.js';
import { transaction } from './database.js';
import { forgetUser, registerDevice, removeDevice, replaceDevices } from './devices.js';
import { acknowledge, confirm, createNotification, resend } from './notifications.js';
import { authenticate } from './projects.js';
import {
  ackSchema,
  batchSchema,
  confirmationSchema,
  deviceListSchema,
  deviceRemovalSchema,
  deviceSchema,
  idempotencyKey,
  notificationSchema,
  userRef,
  type Device,
} from './requests.js';
import { projectStats, readNotification } from './queries.js';

export interface ApiContext {
  pool: pg.Pool;
  vault: Vault;
  logger: Logger;
  isEndpointAllowed: (endpoint: string) => boolean;
}

const MAX_BODY_BYTES = 1_000_000;
const MAX_BATCH_BYTES = 10_000_000;
const MAX_PUBLIC_BODY_BYTES = 1_000_000;
const MAX_ACK_BYTES = 1000;

/** An answer other than success. The message is for the developer who made the request. */
class Refusal extends Error {
  constructor(
    readonly status: 400 | 401 | 404 | 409 | 413 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new Refusal(404, 'not_found', 'There is no such thing.');

function check<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  // Only where and what: the values that were sent are not repeated.
  const issues = result.error.issues.map(({ path, message }) =>
    path.length > 0 ? `${path.join('.')}: ${message}` : message,
  );
  throw new Refusal(422, 'invalid_request', issues.join(' '));
}

async function readJson(request: { json: () => Promise<unknown> }): Promise<unknown> {
  try {
    return await request.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Refusal(400, 'invalid_json', 'The body is not valid JSON.');
    }
    throw error;
  }
}

const tooLarge = () => {
  throw new Refusal(413, 'too_large', 'The body is too large.');
};

function createApp<Variables extends object>(logger: Logger) {
  const app = new Hono<{ Variables: Variables }>();
  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such route.' } }, 404));
  app.onError((error, c) => {
    if (error instanceof Refusal) {
      return c.json({ error: { code: error.code, message: error.message } }, error.status);
    }
    logger.error('A request failed.', { method: c.req.method, route: routePath(c), error });
    return c.json({ error: { code: 'internal', message: 'Something went wrong here.' } }, 500);
  });
  return app;
}

export function createApi({ pool, vault, logger, isEndpointAllowed }: ApiContext) {
  const app = createApp<{ projectId: string }>(logger);

  app.get('/healthz', async (c) => {
    await pool.query('SELECT 1 FROM notify.migrations LIMIT 1');
    return c.json({ status: 'ok' });
  });

  app.use('/v1/*', async (c, next) => {
    const key = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    const projectId = key ? await authenticate(pool, key) : null;
    if (!projectId) throw new Refusal(401, 'unauthorized', 'The API key is missing or not valid.');
    c.set('projectId', projectId);
    await next();
  });
  app.use('/v1/notifications/batch', bodyLimit({ maxSize: MAX_BATCH_BYTES, onError: tooLarge }));
  app.use('/v1/notifications', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }));
  app.use('/v1/devices', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }));
  app.use('/v1/users/*', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge }));
  app.use('/v1/confirmations', bodyLimit({ maxSize: MAX_ACK_BYTES, onError: tooLarge }));

  app.post('/v1/notifications', async (c) => {
    const key = check(idempotencyKey, c.req.header('idempotency-key'));
    const request = check(notificationSchema, await readJson(c.req));
    const created = await transaction(pool, (client) =>
      createNotification(client, vault, c.get('projectId'), key, request),
    );
    if (created.outcome === 'conflict') {
      throw new Refusal(
        409,
        'idempotency_conflict',
        'That idempotency key was used for a different notification.',
      );
    }
    const { id, status } = created;
    return c.json({ id, status }, created.outcome === 'created' ? 202 : 200);
  });

  // Each one succeeds or fails on its own, and the answer keeps their order.
  app.post('/v1/notifications/batch', async (c) => {
    const { notifications } = check(batchSchema, await readJson(c.req));
    const results: object[] = [];
    for (const { idempotencyKey: givenKey, ...item } of notifications) {
      try {
        const key = check(idempotencyKey, givenKey);
        const request = check(notificationSchema, item);
        const created = await transaction(pool, (client) =>
          createNotification(client, vault, c.get('projectId'), key, request),
        );
        results.push(
          created.outcome === 'conflict'
            ? { error: { code: 'idempotency_conflict' } }
            : { id: created.id, status: created.status },
        );
      } catch (error) {
        if (error instanceof Refusal) {
          results.push({ error: { code: error.code, message: error.message } });
          continue;
        }
        logger.error('One notification of a batch failed.', { error });
        results.push({ error: { code: 'internal' } });
      }
    }
    return c.json({ results });
  });

  app.get('/v1/notifications/:id', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id')).data;
    const found = id && (await readNotification(pool, c.get('projectId'), id));
    if (!found) throw notFound();
    return c.json(found);
  });

  app.post('/v1/notifications/:id/resend', async (c) => {
    const id = z.uuid().safeParse(c.req.param('id')).data;
    if (!id) throw notFound();
    const outcome = await transaction(pool, (client) => resend(client, c.get('projectId'), id));
    switch (outcome) {
      case 'resent':
        return c.json({ id, status: 'pending' }, 202);
      case 'not_found':
        throw notFound();
      case 'not_failed':
        throw new Refusal(409, 'not_failed', 'Only a failed or expired one can be sent again.');
      case 'purged':
        throw new Refusal(409, 'content_purged', 'Its content has already been erased.');
    }
  });

  // The answer does not say whether there was anything to confirm.
  app.post('/v1/confirmations', async (c) => {
    const { idempotencyKey: key } = check(confirmationSchema, await readJson(c.req));
    await transaction(pool, (client) => confirm(client, c.get('projectId'), key));
    return c.body(null, 204);
  });

  const assertAllowed = (device: Device) => {
    if (device.provider !== 'webpush' || isEndpointAllowed(device.subscription.endpoint)) return;
    throw new Refusal(
      422,
      'endpoint_not_allowed',
      'The endpoint does not belong to a known push service.',
    );
  };

  app.put('/v1/devices', async (c) => {
    const device = check(deviceSchema, await readJson(c.req));
    assertAllowed(device);
    await transaction(pool, (client) => registerDevice(client, vault, c.get('projectId'), device));
    return c.body(null, 204);
  });

  // In the body and not in the path, which ends up in the logs of every proxy.
  app.delete('/v1/devices', async (c) => {
    const { target } = check(deviceRemovalSchema, await readJson(c.req));
    await removeDevice(pool, vault, c.get('projectId'), target);
    return c.body(null, 204);
  });

  app.put('/v1/users/:userRef/devices', async (c) => {
    const user = check(userRef, c.req.param('userRef'));
    const { devices } = check(deviceListSchema, await readJson(c.req));
    devices.forEach(assertAllowed);
    await transaction(pool, (client) =>
      replaceDevices(client, vault, c.get('projectId'), user, devices),
    );
    return c.body(null, 204);
  });

  app.delete('/v1/users/:userRef', async (c) => {
    const user = check(userRef, c.req.param('userRef'));
    await transaction(pool, (client) => forgetUser(client, c.get('projectId'), user));
    return c.body(null, 204);
  });

  app.get('/v1/stats', async (c) => c.json(await projectStats(pool, c.get('projectId'))));

  return app;
}

export function createPublicApi({ pool, vault, logger }: ApiContext) {
  const app = createApp(logger);

  app.get('/healthz', (c) => c.json({ status: 'ok' }));

  // The answer is the same whatever happens, so it says nothing about which tokens are real.
  app.use('/v1/acks', cors({ origin: '*', allowMethods: ['POST'] }));
  app.post('/v1/acks', bodyLimit({ maxSize: MAX_ACK_BYTES, onError: tooLarge }), async (c) => {
    const body = ackSchema.safeParse(await readJson(c.req)).data;
    const id = body && vault.readAckToken(body.token);
    if (id) await transaction(pool, (client) => acknowledge(client, id));
    return c.body(null, 204);
  });

  app.post(
    '/hooks/brevo/:slug',
    bodyLimit({ maxSize: MAX_PUBLIC_BODY_BYTES, onError: tooLarge }),
    async (c) => {
      const token = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
      const projectId = token && (await authenticateBrevo(pool, vault, c.req.param('slug'), token));
      if (!projectId) throw new Refusal(401, 'unauthorized', 'The token is missing or not valid.');
      await recordEvents(pool, vault, projectId, await readJson(c.req));
      return c.body(null, 204);
    },
  );

  return app;
}
