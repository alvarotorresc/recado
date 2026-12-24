import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { waitFor } from '../../queue/test/support/wait.js';
import { createTestDatabase, type TestDatabase } from './support/database.js';
import { startFakeProvider } from './support/fake-provider.js';
import { runCli, startServer } from './support/process.js';

let database: TestDatabase;
let env: Record<string, string>;

const BREVO = JSON.stringify({
  apiKey: 'brevo-api-key',
  senders: { default: { email: 'hello@shop.example' } },
});

beforeAll(async () => {
  database = await createTestDatabase({ migrated: false });
  env = {
    DATABASE_URL: database.url,
    RECADO_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };
});
afterAll(() => database.drop());

describe('recado-server', () => {
  it('should create what it needs and deliver a notification', async () => {
    const created = await runCli(['project', 'create', 'shop'], env);
    expect(created).toMatchObject({ code: 0, stderr: '' });
    const key = created.stdout.trim();
    expect(await runCli(['credentials', 'set', 'shop', 'brevo'], env, BREVO)).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
    });

    const brevo = await startFakeProvider(() => ({ status: 201, body: { messageId: '1' } }));
    const service = await startServer({ ...env, BREVO_URL: brevo.url });
    try {
      const response = await fetch(`${service.url}/v1/notifications`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'idempotency-key': '1' },
        body: JSON.stringify({
          type: 'x',
          email: { to: 'ana@customer.example', subject: 'Hi', text: 'Hi' },
        }),
      });
      expect(response.status).toBe(202);
      await waitFor(() => brevo.requests.length === 1);
      expect((await fetch(`${service.url}/healthz`)).status).toBe(200);
      expect((await fetch(`${service.publicUrl}/healthz`)).status).toBe(200);
    } finally {
      expect(await service.end('SIGTERM')).toBe(0);
      await brevo.close();
    }
    expect(service.output.join('')).not.toContain('ana@customer.example');
  });

  it('should add and revoke keys, and change the settings of a project', async () => {
    const { stdout } = await runCli(['key', 'create', 'shop'], env);
    expect(stdout).toMatch(/^rcd_/);
    expect((await runCli(['key', 'revoke', stdout.trim()], env)).code).toBe(0);
    expect((await runCli(['key', 'revoke', stdout.trim()], env)).code).toBe(1);

    expect((await runCli(['project', 'set', 'shop', 'email-limit', '50'], env)).code).toBe(0);
    const { rows } = await database.pool.query('SELECT email_daily_limit FROM notify.projects');
    expect(rows).toEqual([{ email_daily_limit: 50 }]);
  });

  it.each([
    [['nonsense'], 'Unknown command'],
    [['project', 'create', 'shop'], 'already exists'],
    [['project', 'set', 'shop', 'nonsense', '1'], 'not valid'],
    [['key', 'create', 'nobody'], 'no project'],
    [['credentials', 'set', 'shop', 'sms'], 'fcm, webpush or brevo'],
  ])('should explain what is wrong with %j', async (args, problem) => {
    const { code, stdout, stderr } = await runCli(args, env);

    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(problem);
  });

  it('should not show a secret it could not use', async () => {
    const wrong = await runCli(
      ['credentials', 'set', 'shop', 'brevo'],
      env,
      JSON.stringify({ apiKey: 'very-secret', senders: {} }),
    );
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain('default');
    const broken = await runCli(['credentials', 'set', 'shop', 'brevo'], env, 'very-secret');
    expect(broken.stderr).toContain('not valid JSON');
    expect(wrong.stderr + broken.stderr).not.toContain('very-secret');
  });

  it('should print keys that it then accepts', async () => {
    const secret = await runCli(['secret']);
    expect(Buffer.from(secret.stdout, 'base64')).toHaveLength(32);

    const { publicKey, privateKey } = JSON.parse((await runCli(['vapid'])).stdout);
    const config = { subject: 'https://shop.example', publicKey, privateKey };
    const stored = await runCli(
      ['credentials', 'set', 'shop', 'webpush'],
      env,
      JSON.stringify(config),
    );
    expect(stored).toMatchObject({ code: 0, stderr: '' });

    const other = JSON.parse((await runCli(['vapid'])).stdout);
    const mixed = await runCli(
      ['credentials', 'set', 'shop', 'webpush'],
      env,
      JSON.stringify({ ...config, publicKey: other.publicKey }),
    );
    expect(mixed.code).toBe(1);
    expect(mixed.stderr).toContain('does not belong');
  });

  it('should stop in time although a client never finishes its request', async () => {
    const service = await startServer(env);
    const socket = connect(Number(new URL(service.publicUrl).port), '127.0.0.1');
    socket.on('error', () => {});
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write('POST /v1/acks HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const startedAt = performance.now();

    expect(await service.end('SIGTERM')).toBe(0);

    expect(performance.now() - startedAt).toBeLessThan(8000);
    socket.destroy();
  });

  it('should only open the panel when it has a password', async () => {
    const PANEL_PASSWORD = 'a-long-password';
    const service = await startServer({ ...env, PANEL_PORT: '0', PANEL_PASSWORD });
    const panelPort = (JSON.parse(service.output.at(-1)!) as { panelPort: number }).panelPort;
    const authorization = `Basic ${Buffer.from(`admin:${PANEL_PASSWORD}`).toString('base64')}`;
    const response = await fetch(`http://127.0.0.1:${panelPort}/`, { headers: { authorization } });
    expect(response.status).toBe(200);
    await service.end('SIGTERM');

    const without = await startServer(env);
    expect(without.output.at(-1)).not.toContain('panelPort');
    await without.end('SIGTERM');
  });

  it('should say what is missing from the environment', async () => {
    const { code, stderr } = await runCli(['start'], { RECADO_ENCRYPTION_KEY: 'short' });

    expect(code).toBe(1);
    expect(stderr).toContain('DATABASE_URL');
    expect(stderr).toContain('32 bytes');
    expect(stderr).not.toContain('short');
  });

  it('should refuse a database of a newer version', async () => {
    await database.pool.query(`INSERT INTO notify.migrations (name) VALUES ('9999_future.sql')`);

    const { code, stderr } = await runCli(['key', 'create', 'shop'], env);

    await database.pool.query(`DELETE FROM notify.migrations WHERE name = '9999_future.sql'`);
    expect(code).toBe(1);
    expect(stderr).toContain('newer than this version');
  });

  it('should not wait for the tables another process is using when it starts', async () => {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN; SELECT 1 FROM queue.jobs; SELECT 1 FROM notify.deliveries');

      expect((await runCli(['key', 'create', 'shop'], env)).code).toBe(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('should let several processes start at once on an empty database', async () => {
    const empty = await createTestDatabase({ migrated: false });
    try {
      const own = { ...env, DATABASE_URL: empty.url };
      const results = await Promise.all(
        ['one', 'two', 'three'].map((slug) => runCli(['project', 'create', slug], own)),
      );
      expect(results.map(({ code, stderr }) => ({ code, stderr }))).toEqual(
        results.map(() => ({ code: 0, stderr: '' })),
      );
    } finally {
      await empty.drop();
    }
  });
});
