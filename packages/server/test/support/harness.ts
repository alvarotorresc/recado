// The service without its clock: jobs run when the test says so, and time passes by moving
// every stored moment back.
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type pg from 'pg';
import type { Logger } from 'recado';
import { generateVAPIDKeys } from 'web-push';
import { createApi, createPublicApi } from '../../src/api.js';
import { createVault, type Vault } from '../../src/crypto.js';
import { transaction } from '../../src/database.js';
import { runDelivery } from '../../src/deliveries.js';
import { fallBackIfWaiting } from '../../src/notifications.js';
import { createProject, issueKey, setCredentials } from '../../src/projects.js';
import type {
  EmailMessage,
  FcmTarget,
  Outcome,
  ProviderName,
  PushMessage,
} from '../../src/providers/provider.js';
import type { Subscription } from '../../src/requests.js';
import { createTestDatabase } from './database.js';

export interface Sent {
  provider: ProviderName;
  /** Token, endpoint or address. */
  to: string;
  message: PushMessage | EmailMessage;
  config: any;
}

export const sent: Outcome = { result: 'sent', code: 'sent' };

export const FCM_CREDENTIALS = {
  project_id: 'demo',
  client_email: 'service@demo.example',
  private_key: '-----BEGIN PRIVATE KEY-----\nnot used by the fakes\n-----END PRIVATE KEY-----',
};
export const BREVO_CREDENTIALS = {
  apiKey: 'brevo-api-key',
  senders: { default: { email: 'hello@shop.example', name: 'Shop' } },
  webhookToken: 'a-webhook-token-of-enough-length',
};

export interface Harness {
  pool: pg.Pool;
  url: string;
  vault: Vault;
  /** Everything the providers were given, in order. */
  outbox: Sent[];
  /** What the providers answer. Everything is sent unless a test says otherwise. */
  answer: (sent: Sent, signal: AbortSignal) => Outcome | Promise<Outcome>;
  logs: { level: string; message: string; context: unknown }[];
  createProject: (options?: { credentials?: boolean }) => Promise<TestProject>;
  publicRequest: (path: string, init?: RequestInit) => Promise<Response>;
  /** The API on a real port. */
  listen: () => Promise<{ url: string; close: () => Promise<void> }>;
  /** Runs the jobs that are due, and those they create, until none is. */
  run: () => Promise<number>;
  advance: (seconds: number) => Promise<void>;
  /** Empties the database and forgets what was sent. */
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

export interface TestProject {
  id: string;
  slug: string;
  key: string;
  request: (
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => Promise<Response>;
  /** Asks for a notification and returns its identifier. */
  notify: (body: object, key?: string) => Promise<string>;
  read: (id: string) => Promise<any>;
  addPhone: (userRef: string, token?: string) => Promise<string>;
}

export async function createHarness(): Promise<Harness> {
  const database = await createTestDatabase();
  const { pool } = database;
  const vault = createVault(randomBytes(32));
  const logs: Harness['logs'] = [];
  const log =
    (level: string): Logger['info'] =>
    (message, context) =>
      logs.push({ level, message, context });
  const logger: Logger = { info: log('info'), warn: log('warn'), error: log('error') };

  const deliver = (entry: Sent, signal: AbortSignal) => {
    harness.outbox.push(entry);
    return Promise.resolve(harness.answer(entry, signal));
  };
  const context = {
    pool,
    vault,
    logger,
    isEndpointAllowed: (endpoint: string) => endpoint.startsWith('https://push.example/'),
    providers: {
      fcm: (config: unknown, target: FcmTarget, message: PushMessage, signal: AbortSignal) =>
        deliver({ provider: 'fcm', to: target.token, message, config }, signal),
      webpush: (config: unknown, target: Subscription, message: PushMessage, signal: AbortSignal) =>
        deliver({ provider: 'webpush', to: target.endpoint, message, config }, signal),
      brevo: (config: unknown, message: EmailMessage, signal: AbortSignal) =>
        deliver({ provider: 'brevo', to: message.content.to, message, config }, signal),
    },
  };
  const api = createApi(context);
  const publicApi = createPublicApi(context);

  const harness: Harness = {
    pool,
    url: database.url,
    vault,
    outbox: [],
    answer: () => sent,
    logs,

    async createProject({ credentials = true } = {}) {
      const slug = `p-${randomUUID().slice(0, 8)}`;
      const id = await createProject(pool, slug);
      const key = await issueKey(pool, id);
      if (credentials) {
        await setCredentials(pool, vault, id, 'fcm', FCM_CREDENTIALS);
        await setCredentials(pool, vault, id, 'brevo', BREVO_CREDENTIALS);
        await setCredentials(pool, vault, id, 'webpush', {
          subject: 'mailto:hello@shop.example',
          ...generateVAPIDKeys(),
        });
      }
      const project: TestProject = {
        id,
        slug,
        key,
        request: async (method, path, body, headers = {}) =>
          api.request(path, {
            method,
            headers: {
              authorization: `Bearer ${key}`,
              ...headers,
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        async notify(body, idempotencyKey = randomUUID()) {
          const response = await project.request('POST', '/v1/notifications', body, {
            'idempotency-key': idempotencyKey,
          });
          const answer = (await response.json()) as { id: string };
          if (!response.ok) throw new Error(JSON.stringify(answer));
          return answer.id;
        },
        read: async (notificationId) =>
          (await project.request('GET', `/v1/notifications/${notificationId}`)).json(),
        async addPhone(userRef, token = `token-${randomUUID()}`) {
          const body = { userRef, provider: 'fcm', platform: 'android', token };
          const response = await project.request('PUT', '/v1/devices', body);
          if (response.status !== 204) throw new Error(await response.text());
          return token;
        },
      };
      return project;
    },

    publicRequest: async (path, init) => publicApi.request(path, init),

    async listen() {
      const server = serve({ fetch: api.fetch, port: 0, hostname: '127.0.0.1' });
      await new Promise((resolve) => server.once('listening', resolve));
      return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
      };
    },

    async run() {
      for (let count = 0; ; count += 1) {
        const { rows } = await pool.query<{ name: string; payload: any }>(
          `DELETE FROM queue.jobs WHERE id = (
             SELECT id FROM queue.jobs WHERE run_at <= now() ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
           ) RETURNING name, payload`,
        );
        const job = rows[0];
        if (!job) return count;
        if (job.name === 'notify.deliver') {
          await runDelivery(context, job.payload, new AbortController().signal);
        } else {
          await transaction(pool, (client) =>
            fallBackIfWaiting(client, job.payload.notificationId as string),
          );
        }
      }
    },

    async advance(seconds) {
      const back = `- make_interval(secs => ${seconds})`;
      await pool.query(`
        UPDATE queue.jobs SET run_at = run_at ${back};
        UPDATE notify.deliveries SET due_at = due_at ${back}, created_at = created_at ${back},
          closed_at = closed_at ${back};
        UPDATE notify.notifications SET created_at = created_at ${back},
          expires_at = expires_at ${back}, fallback_at = fallback_at ${back},
          closed_at = closed_at ${back};
        UPDATE notify.provider_state SET paused_until = paused_until ${back};
        UPDATE notify.credentials SET updated_at = updated_at ${back};
        UPDATE notify.devices SET last_seen_at = last_seen_at ${back};
        UPDATE notify.suppressions SET created_at = created_at ${back}`);
    },

    async reset() {
      await pool.query('TRUNCATE notify.projects, queue.jobs CASCADE');
      harness.outbox = [];
      harness.answer = () => sent;
      logs.length = 0;
    },

    close: () => database.drop(),
  };
  return harness;
}

export const push = { title: 'Your order is on its way', body: 'It arrives tomorrow.' };
export const email = {
  to: 'ana@customer.example',
  subject: 'Your order is on its way',
  text: 'It arrives tomorrow.',
};
