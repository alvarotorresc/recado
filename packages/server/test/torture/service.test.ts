// The real program under load while things break around it.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDatabase, stopDatabase } from '../../../queue/test/support/outage.js';
import { waitFor } from '../../../queue/test/support/wait.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';
import { startFakeProvider, type Answer, type FakeProvider } from '../support/fake-provider.js';
import { runCli, startServer, type RunningService } from '../support/process.js';

let database: TestDatabase;
let brevo: FakeProvider;
let env: Record<string, string>;
let key: string;
let services: RunningService[] = [];

const accepted: Answer = { status: 201, body: { messageId: '1' } };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  database = await createTestDatabase({ migrated: false });
  brevo = await startFakeProvider(() => accepted);
  env = {
    DATABASE_URL: database.url,
    RECADO_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    BREVO_URL: brevo.url,
  };
  key = (await runCli(['project', 'create', 'shop'], env)).stdout.trim();
  await runCli(['project', 'set', 'shop', 'email-limit', '100000'], env);
  const credentials = {
    apiKey: 'x',
    senders: { default: { email: 'hello@shop.example' } },
  };
  await runCli(['credentials', 'set', 'shop', 'brevo'], env, JSON.stringify(credentials));
});
afterEach(async () => {
  await Promise.all(services.map((service) => service.end('SIGKILL')));
  services = [];
  await brevo.close();
  await database.drop();
});
afterAll(() => startDatabase());

async function start(count: number): Promise<void> {
  services = await Promise.all(Array.from({ length: count }, () => startServer(env)));
}

/** Asks as an application with its own queue would: until it gets an answer. */
async function notify(index: number): Promise<void> {
  for (;;) {
    const service = services[Math.floor(Math.random() * services.length)]!;
    try {
      const response = await fetch(`${service.url}/v1/notifications`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'idempotency-key': `n-${index}` },
        body: JSON.stringify({
          type: 'x',
          userRef: `user-${index % 10}`,
          email: { to: `person-${index}@customer.example`, subject: 'Hi', text: 'Hi' },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      await response.arrayBuffer();
      if (response.ok) return;
    } catch {
      // Nobody knows whether it was stored. The key makes asking again harmless.
    }
    await pause(100);
  }
}

async function load(total: number, workers = 20): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < total) await notify(next++);
    }),
  );
}

const open = async () =>
  (
    await database.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notify.notifications WHERE status = 'pending'`,
    )
  ).rows[0]!.n;

/** Every person got the email, and more than once only when an attempt was left in doubt. */
async function expectAllDelivered(total: number): Promise<void> {
  await waitFor(async () => (await open()) === 0, { timeoutMs: 400_000, message: 'deliveries' });
  const { rows } = await database.pool.query<{ id: string; status: string; doubts: number }>(
    `SELECT d.id, d.status,
       (SELECT count(*)::int FROM notify.attempts a
        WHERE a.delivery_id = d.id AND a.result <> 'sent') AS doubts
     FROM notify.deliveries d`,
  );
  const received = new Map<string, number>();
  for (const request of brevo.requests) {
    const id = request.json().headers['X-Mailin-custom'] as string;
    received.set(id, (received.get(id) ?? 0) + 1);
  }
  expect(rows).toHaveLength(total);
  for (const { id, status, doubts } of rows) {
    expect(status).toBe('sent');
    expect(received.get(id)).toBeGreaterThanOrEqual(1);
    expect(received.get(id)).toBeLessThanOrEqual(1 + doubts);
  }
}

describe('the service', () => {
  it('should lose nothing while its processes are killed over and over', async () => {
    brevo.reply = async () => {
      await pause(Math.random() * 100);
      return accepted;
    };
    await start(2);
    const work = load(2000);
    for (let round = 0; round < 8; round += 1) {
      await pause(1000 + Math.random() * 1000);
      const victim = round % 2;
      await services[victim]!.end('SIGKILL');
      services[victim] = await startServer(env);
    }
    await work;

    await expectAllDelivered(2000);
  });

  it('should repeat an email when it dies before writing down that it went out', async () => {
    await start(1);
    let deaths = 0;
    brevo.reply = async () => {
      if (deaths++ === 0) {
        await services[0]!.end('SIGKILL');
        services = [await startServer(env)];
        return null;
      }
      return accepted;
    };
    await notify(1);

    await expectAllDelivered(1);
    expect(brevo.requests).toHaveLength(2);
  });

  it('should lose nothing when the database goes away in the middle', async () => {
    await start(2);
    const work = load(2000);
    await pause(1500);
    await stopDatabase({ kill: true });
    await pause(5000);
    await startDatabase();
    await work;

    await expectAllDelivered(2000);
  });

  it('should deliver everything through a provider that fails, hangs and recovers', async () => {
    let healthy = false;
    brevo.reply = () => {
      if (healthy) return accepted;
      const dice = Math.random();
      if (dice < 0.4) return { status: 503 };
      if (dice < 0.5) return null;
      if (dice < 0.6) return { status: 429, headers: { 'retry-after': '2' } };
      return accepted;
    };
    await start(2);
    await load(300);
    await pause(20_000);
    healthy = true;

    await expectAllDelivered(300);
  });

  it('should finish what it is doing when it is told to stop', async () => {
    brevo.reply = async () => {
      await pause(300);
      return accepted;
    };
    await start(1);
    await load(50);
    expect(await services[0]!.end('SIGTERM')).toBe(0);

    const { rows } = await database.pool.query(
      `SELECT 1 FROM notify.deliveries WHERE status = 'sending'`,
    );
    expect(rows).toEqual([]);
    await start(1);
    await expectAllDelivered(50);
    expect(brevo.requests).toHaveLength(50);
  });

  it('should leave no trace of a person erased under load', async () => {
    await start(2);
    const work = load(1000);
    const erase = async (user: string) => {
      const response = await fetch(`${services[0]!.url}/v1/users/${user}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${key}` },
      });
      expect(response.status).toBe(204);
    };
    for (let round = 0; round < 20; round += 1) {
      await erase(`user-${round % 10}`);
      await pause(50);
    }
    await work;
    for (let user = 0; user < 10; user += 1) await erase(`user-${user}`);

    await waitFor(async () => {
      const { rows } = await database.pool.query(
        `SELECT 1 FROM queue.jobs WHERE name = 'notify.deliver' AND state IN ('pending', 'running')`,
      );
      return rows.length === 0;
    });
    for (const table of ['notifications', 'deliveries', 'attempts', 'devices']) {
      const { rows } = await database.pool.query(`SELECT 1 FROM notify.${table}`);
      expect(rows, table).toEqual([]);
    }
  });
});
