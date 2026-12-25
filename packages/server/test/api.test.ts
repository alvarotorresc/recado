import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createNotification } from '../src/notifications.js';
import { issueKey, revokeKey } from '../src/projects.js';
import { createBrowser } from './support/browser.js';
import { createHarness, email, push, type Harness, type TestProject } from './support/harness.js';

let h: Harness;
let project: TestProject;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  project = await h.createProject();
});
afterAll(() => h.close());

const post = (body: unknown, key: string = randomUUID(), from = project) =>
  from.request('POST', '/v1/notifications', body, { 'idempotency-key': key });
const count = async (table: string, of = project) =>
  (
    await h.pool.query(`SELECT count(*)::int AS n FROM notify.${table} WHERE project_id = $1`, [
      of.id,
    ])
  ).rows[0].n;

describe('authentication', () => {
  it.each(['', 'Bearer', 'Bearer nonsense', `Bearer rcd_0123456789abcdef_${'a'.repeat(43)}`])(
    'should refuse %j',
    async (authorization) => {
      const response = await project.request('GET', '/v1/stats', undefined, { authorization });

      expect(response.status).toBe(401);
    },
  );

  it('should refuse the right identifier with another secret', async () => {
    const other = await issueKey(h.pool, project.id);
    const mixed = project.key.slice(0, 21) + other.slice(21);

    const response = await project.request('GET', '/v1/stats', undefined, {
      authorization: `Bearer ${mixed}`,
    });

    expect(response.status).toBe(401);
  });

  it('should accept two keys at once and stop accepting a revoked one', async () => {
    const second = await issueKey(h.pool, project.id);
    const status = async (key: string) =>
      (await project.request('GET', '/v1/stats', undefined, { authorization: `Bearer ${key}` }))
        .status;

    expect([await status(project.key), await status(second)]).toEqual([200, 200]);
    expect(await revokeKey(h.pool, project.key)).toBe(true);
    expect([await status(project.key), await status(second)]).toEqual([401, 200]);
  });
});

describe('POST /v1/notifications', () => {
  it('should accept a notification', async () => {
    const response = await post({ type: 'order.sent', email });

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ id: expect.any(String), status: 'pending' });
  });

  it('should return the first one when the same request is repeated', async () => {
    const data = { orderId: '7', shop: 'centre' };
    const first = await post(
      { type: 'order.sent', email, push: { ...push, data }, userRef: 'ana' },
      'same',
    );
    // The same content with its keys in another order.
    const reordered = {
      data: { shop: 'centre', orderId: '7' },
      body: push.body,
      title: push.title,
    };
    const again = await post(
      { userRef: 'ana', push: reordered, email, type: 'order.sent' },
      'same',
    );

    expect(again.status).toBe(200);
    expect(((await again.json()) as any).id).toBe(((await first.json()) as any).id);
    expect(await count('notifications')).toBe(1);
  });

  it('should refuse the same key with other content', async () => {
    await post({ type: 'order.sent', email }, 'same');
    const other = await post(
      { type: 'order.sent', email: { ...email, to: 'eva@x.example' } },
      'same',
    );

    expect(other.status).toBe(409);
    expect(((await other.json()) as any).error.code).toBe('idempotency_conflict');
  });

  it('should create one when a hundred equal requests arrive together', async () => {
    const responses = await Promise.all(
      Array.from({ length: 100 }, () => post({ type: 'order.sent', email }, 'race')),
    );

    const ids = await Promise.all(
      responses.map(async (response) => ((await response.json()) as any).id),
    );
    expect(new Set(ids).size).toBe(1);
    expect(responses.filter(({ status }) => status === 202)).toHaveLength(1);
    expect(await count('deliveries')).toBe(1);
    await h.run();
    expect(h.outbox).toHaveLength(1);
  });

  it.each([
    ['no content', {}],
    ['a push to nobody', { push }],
    ['an unknown field', { email, pusj: push }],
    ['a body without title', { userRef: 'ana', push: { body: 'x' } }],
    ['an empty push', { userRef: 'ana', push: {} }],
    ['data that is not text', { userRef: 'ana', push: { data: { n: 1 } } }],
    ['a reserved key', { userRef: 'ana', push: { title: 'x', data: { recadoAck: 'x' } } }],
    [
      'a push that is too long',
      { userRef: 'ana', push: { title: 'x', data: { x: 'x'.repeat(3000) } } },
    ],
    ['an address that is not one', { email: { ...email, to: 'ana' } }],
    ['a reply address that is not one', { email: { ...email, replyTo: 'eva' } }],
    [
      'two lines in the reply address',
      { email: { ...email, replyTo: 'eva@x.example\r\nBcc: ana@x.example' } },
    ],
    ['two lines in the subject', { email: { ...email, subject: 'x\r\nBcc: eva@x.example' } }],
    ['an email without text', { email: { to: email.to, subject: 'x' } }],
    ['a fallback without email', { userRef: 'ana', push, fallback: { afterSeconds: 60 } }],
    [
      'a fallback after the end',
      { userRef: 'ana', push, email, ttlSeconds: 60, fallback: { afterSeconds: 60 } },
    ],
  ])('should refuse %s', async (_case, body) => {
    const response = await post({ type: 'x', ...body });

    expect(response.status).toBe(422);
    expect(await count('notifications')).toBe(0);
  });

  it('should not repeat in the error what was sent', async () => {
    const response = await post({ type: 'x', email: { ...email, to: 'ana-at-home' } });

    expect(await response.text()).not.toContain('ana-at-home');
  });

  it('should need an idempotency key and valid JSON', async () => {
    const without = await project.request('POST', '/v1/notifications', { type: 'x', email });
    expect(without.status).toBe(422);

    const broken = await project.request('POST', '/v1/notifications', undefined, {
      'idempotency-key': 'x',
    });
    expect(broken.status).toBe(400);
  });

  it('should refuse a body that is too large', async () => {
    const response = await post({ type: 'x', email: { ...email, html: 'x'.repeat(1_100_000) } });

    expect(response.status).toBe(413);
  });
});

describe('POST /v1/notifications/batch', () => {
  it('should treat each notification on its own', async () => {
    await post({ type: 'x', email }, 'taken');
    const response = await project.request('POST', '/v1/notifications/batch', {
      notifications: [
        { idempotencyKey: 'a', type: 'x', email },
        { idempotencyKey: 'b', type: 'x' },
        { idempotencyKey: 'taken', type: 'y', email },
        { idempotencyKey: 'a', type: 'x', email },
        { type: 'x', email },
      ],
    });

    expect(response.status).toBe(200);
    const { results } = (await response.json()) as any;
    expect(results).toMatchObject([
      { status: 'pending' },
      { error: { code: 'invalid_request' } },
      { error: { code: 'idempotency_conflict' } },
      { status: 'pending' },
      { error: { code: 'invalid_request' } },
    ]);
    expect(results[3].id).toBe(results[0].id);
  });
});

describe('devices', () => {
  const devicesOf = async (userRef: string) =>
    (
      await h.pool.query('SELECT 1 FROM notify.devices WHERE project_id = $1 AND user_ref = $2', [
        project.id,
        userRef,
      ])
    ).rowCount;

  it('should keep one row for a device that registers again', async () => {
    await project.addPhone('ana', 'phone');
    await project.addPhone('ana', 'phone');

    expect(await devicesOf('ana')).toBe(1);
  });

  it('should hand a device over to whoever uses it now', async () => {
    await project.addPhone('ana', 'phone');
    await project.addPhone('eva', 'phone');

    expect([await devicesOf('ana'), await devicesOf('eva')]).toEqual([0, 1]);
  });

  it('should drop the ones not seen for longest when there are too many', async () => {
    for (let index = 0; index < 12; index += 1) await project.addPhone('ana', `phone-${index}`);

    const id = await project.notify({ type: 'x', userRef: 'ana', push });
    await h.run();

    expect((await project.read(id)).deliveries).toHaveLength(10);
    expect(h.outbox.map(({ to }) => to)).not.toContain('phone-0');
    expect(h.outbox.map(({ to }) => to)).toContain('phone-11');
  });

  it('should remove a device', async () => {
    await project.addPhone('ana', 'phone');
    const response = await project.request('DELETE', '/v1/devices', { target: 'phone' });

    expect(response.status).toBe(204);
    expect(await devicesOf('ana')).toBe(0);
  });

  describe('all those of a person', () => {
    const phone = (token: string) => ({ provider: 'fcm', platform: 'android', token });
    const replace = async (userRef: string, devices: object[]) =>
      (await project.request('PUT', `/v1/users/${userRef}/devices`, { devices })).status;
    const reached = async (userRef: string) => {
      h.outbox = [];
      await project.notify({ type: 'x', userRef, push });
      await h.run();
      return h.outbox.map(({ to }) => to).sort();
    };

    it('should be the ones of the last list, and no others', async () => {
      await project.addPhone('eva', 'shared');
      expect(await replace('ana', [phone('old'), phone('kept')])).toBe(204);
      expect(await replace('ana', [phone('kept'), phone('shared')])).toBe(204);

      expect(await reached('ana')).toEqual(['kept', 'shared']);
      expect(await reached('eva')).toEqual([]);

      expect(await replace('ana', [])).toBe(204);
      expect(await reached('ana')).toEqual([]);
    });

    it('should not come back by being listed once their push service forgot them', async () => {
      await replace('ana', [phone('dead'), phone('alive')]);
      h.answer = ({ to }) =>
        to === 'dead'
          ? { result: 'permanent', code: 'unregistered', gone: true }
          : { result: 'sent', code: 'sent' };
      expect(await reached('ana')).toEqual(['alive', 'dead']);

      await replace('ana', [phone('dead'), phone('alive')]);
      expect(await reached('ana')).toEqual(['alive']);

      const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
      await replace('ana', [{ ...phone('dead'), registeredAt: at(-60) }, phone('alive')]);
      expect(await reached('ana')).toEqual(['alive']);
      // It registered with the application after that.
      await replace('ana', [{ ...phone('dead'), registeredAt: at(60) }, phone('alive')]);
      expect(await reached('ana')).toEqual(['alive', 'dead']);

      // Said by the device itself, it counts too.
      await project.addPhone('ana', 'dead');
      expect(await reached('ana')).toEqual(['alive', 'dead']);
    });

    it('should be left as they were by a list with something wrong', async () => {
      await replace('ana', [phone('phone')]);
      const { subscription } = createBrowser('https://elsewhere.example/1');

      expect(await replace('ana', [{ provider: 'webpush', subscription }])).toBe(422);
      expect(await replace('ana', [{ provider: 'fcm' }])).toBe(422);

      expect(await reached('ana')).toEqual(['phone']);
    });
  });

  it('should only take subscriptions of known push services', async () => {
    const register = async (endpoint: string) =>
      (
        await project.request('PUT', '/v1/devices', {
          userRef: 'ana',
          provider: 'webpush',
          subscription: createBrowser(endpoint).subscription,
        })
      ).status;

    expect(await register('https://push.example/1')).toBe(204);
    expect(await register('https://10.0.0.1/1')).toBe(422);
    expect(await register('http://push.example/1')).toBe(422);
  });

  it('should not store tokens, addresses or texts that can be read', async () => {
    await project.addPhone('ana', 'very-secret-token');
    const replyTo = 'eva@customer.example';
    await project.notify({ type: 'x', userRef: 'ana', push, email: { ...email, replyTo } });

    for (const table of ['devices', 'notifications', 'deliveries', 'credentials']) {
      const { rows } = await h.pool.query(
        `SELECT coalesce(string_agg(t::text, ''), '') AS dump FROM notify.${table} t`,
      );
      const text: string = rows[0].dump;
      const dump = text + Buffer.from(text.replaceAll(/[^0-9a-f]/g, ''), 'hex').toString();
      for (const secret of ['very-secret-token', email.to, replyTo, push.title, 'brevo-api-key']) {
        expect(dump).not.toContain(secret);
      }
    }
    const { rows } = await h.pool.query('SELECT payload::text FROM queue.jobs');
    expect(JSON.stringify(rows)).not.toContain('ana@');
  });
});

describe('DELETE /v1/users/:userRef', () => {
  it('should leave no trace of the person, and nothing of others missing', async () => {
    for (const userRef of ['ana/1', 'eva']) {
      await project.addPhone(userRef);
      await project.notify({ type: 'x', userRef, push, email });
    }
    const response = await project.request('DELETE', `/v1/users/${encodeURIComponent('ana/1')}`);

    expect(response.status).toBe(204);
    expect([
      await count('devices'),
      await count('notifications'),
      await count('deliveries'),
    ]).toEqual([1, 1, 2]);
  });

  it('should not let a notification that is being stored survive', async () => {
    const client = await h.pool.connect();
    await client.query('BEGIN');
    await createNotification(client, h.vault, project.id, 'late', {
      type: 'x',
      userRef: 'ana',
      email,
    });
    const erased = project.request('DELETE', '/v1/users/ana');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await client.query('COMMIT');
    client.release();

    expect((await erased).status).toBe(204);
    expect(await count('notifications')).toBe(0);
  });

  it('should not deadlock with a delivery that finds the device gone', async () => {
    for (let round = 0; round < 15; round += 1) {
      await project.addPhone('ana');
      await project.notify({ type: 'x', userRef: 'ana', push });
      let erased: Promise<Response> | undefined;
      h.answer = () => {
        erased = project.request('DELETE', '/v1/users/ana');
        return { result: 'permanent', code: 'unregistered', gone: true };
      };
      await h.run();
      expect((await erased!).status).toBe(204);
    }
  });

  it('should leave the jobs that were waiting with nothing to do', async () => {
    await project.addPhone('ana');
    await project.notify({ type: 'x', userRef: 'ana', push, email });
    await project.request('DELETE', '/v1/users/ana');

    await h.run();

    expect(h.outbox).toEqual([]);
  });

  it('should erase a person whose message is on its way', async () => {
    await project.addPhone('ana');
    await project.notify({ type: 'x', userRef: 'ana', push });
    h.answer = async () => {
      await project.request('DELETE', '/v1/users/ana');
      return { result: 'retry', code: 'http_500' };
    };

    await h.run();

    expect([await count('devices'), await count('deliveries')]).toEqual([0, 0]);
    const { rows } = await h.pool.query('SELECT 1 FROM queue.jobs');
    expect(rows).toEqual([]);
  });
});

describe('two projects', () => {
  it('should never see each other', async () => {
    const other = await h.createProject();
    await project.addPhone('ana', 'phone');
    const id = await project.notify({ type: 'x', userRef: 'ana', push, email }, 'same');

    expect((await other.request('GET', `/v1/notifications/${id}`)).status).toBe(404);
    expect((await other.request('POST', `/v1/notifications/${id}/resend`)).status).toBe(404);
    // The same key, person and token belong to each project separately.
    expect((await post({ type: 'y', email }, 'same', other)).status).toBe(202);
    await other.request('DELETE', '/v1/devices', { target: 'phone' });
    await other.request('DELETE', '/v1/users/ana');
    expect(await (await other.request('GET', '/v1/stats')).json()).toMatchObject({ devices: 0 });

    expect([await count('devices'), await count('notifications')]).toEqual([1, 1]);
    const alone = await other.notify({ type: 'x', userRef: 'ana', push });
    expect((await other.read(alone)).status).toBe('skipped');
  });
});

describe('the public API', () => {
  it('should not have the routes of the private one', async () => {
    const response = await h.publicRequest('/v1/stats', {
      headers: { authorization: `Bearer ${project.key}` },
    });

    expect(response.status).toBe(404);
  });

  it('should let a browser of any page send confirmations', async () => {
    const response = await h.publicRequest('/v1/acks', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://shop.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-headers')).toContain('content-type');
  });
});

it('should count what was sent in the statistics', async () => {
  await project.notify({ type: 'x', email });
  await h.run();

  const stats = await (await project.request('GET', '/v1/stats')).json();

  expect(stats).toMatchObject({
    days: [{ provider: 'brevo', status: 'sent', count: 1 }],
    paused: [],
    emailsToday: 1,
    emailDailyLimit: 300,
  });
});
