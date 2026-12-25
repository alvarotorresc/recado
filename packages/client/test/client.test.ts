import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  type Harness,
  type TestProject,
} from '../../server/test/support/harness.js';
import { createBrowser } from '../../server/test/support/browser.js';
import { RecadoClient, RecadoError } from '../src/index.js';

let h: Harness;
let service: { url: string; close: () => Promise<void> };
let project: TestProject;
let client: RecadoClient;

const email = { to: 'ana@customer.example', subject: 'Hi', text: 'Hi' };

beforeAll(async () => {
  h = await createHarness();
  service = await h.listen();
});
beforeEach(async () => {
  await h.reset();
  project = await h.createProject();
  client = new RecadoClient({ url: `${service.url}/`, apiKey: project.key });
});
afterAll(async () => {
  await service.close();
  await h.close();
});

const failure = async (request: Promise<unknown>): Promise<RecadoError> => {
  const error: unknown = await request.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(RecadoError);
  return error as RecadoError;
};

describe('RecadoClient', () => {
  it('should register devices, notify them and tell what happened', async () => {
    await client.registerDevice({
      userRef: 'ana',
      provider: 'fcm',
      platform: 'android',
      token: 'phone',
    });
    await client.registerDevice({
      userRef: 'ana',
      provider: 'webpush',
      subscription: createBrowser('https://push.example/1').subscription,
    });

    const { id, status } = await client.notify({
      idempotencyKey: 'order-sent:1',
      type: 'order.sent',
      userRef: 'ana',
      priority: 'urgent',
      push: { title: 'Hi', data: { orderId: '1' }, collapseKey: 'order-1', channelId: 'orders' },
      email,
      fallback: { afterSeconds: 60 },
      ttlSeconds: 600,
    });
    expect(status).toBe('pending');
    await h.run();

    expect(h.outbox.map(({ to }) => to).sort()).toEqual(['https://push.example/1', 'phone']);
    expect(await client.getNotification(id)).toMatchObject({
      id,
      type: 'order.sent',
      fallback: 'waiting',
      deliveries: [{ status: 'sent' }, { status: 'sent' }],
    });
  });

  it('should list the devices of a person and confirm for them', async () => {
    await client.replaceDevices('ana', [{ provider: 'fcm', platform: 'android', token: 'phone' }]);
    const { id } = await client.notify({
      idempotencyKey: 'alert:1',
      type: 'alert',
      userRef: 'ana',
      push: { title: 'Hi' },
      email,
      fallback: { afterSeconds: 60 },
    });
    await h.run();

    await client.confirm('alert:1');

    expect(await client.getNotification(id)).toMatchObject({
      status: 'sent',
      fallback: 'cancelled',
      confirmedAt: expect.any(String),
    });
  });

  it('should carry the reply address of an email to the provider', async () => {
    const replyTo = 'eva@customer.example';

    await client.notify({ idempotencyKey: 'a', type: 'x', email: { ...email, replyTo } });
    await h.run();

    expect(h.outbox).toMatchObject([{ provider: 'brevo', message: { content: { replyTo } } }]);
  });

  it('should return the same notification when a request is repeated', async () => {
    const input = { idempotencyKey: 'same', type: 'x', email };

    expect((await client.notify(input)).id).toBe((await client.notify(input)).id);
  });

  it('should return null for a notification that does not exist', async () => {
    expect(await client.getNotification('nonsense')).toBeNull();
  });

  it('should split a long list and keep the order', async () => {
    const results = await client.notifyMany(
      Array.from({ length: 205 }, (_, index) => ({
        idempotencyKey: `n-${index}`,
        type: 'x',
        email: { ...email, ...(index === 150 && { to: 'nonsense' }) },
      })),
    );

    expect(results).toHaveLength(205);
    expect(results.findIndex((result) => 'error' in result)).toBe(150);
    expect(await client.notifyMany([])).toEqual([]);
  });

  it('should split a list that is too large for one request', async () => {
    const html = 'x'.repeat(400_000);
    const results = await client.notifyMany(
      Array.from({ length: 50 }, (_, index) => ({
        idempotencyKey: `n-${index}`,
        type: 'x',
        email: { ...email, html },
      })),
    );

    expect(results.filter((result) => 'id' in result)).toHaveLength(50);
  });

  it('should remove a device and forget a person', async () => {
    for (const token of ['phone', 'tablet']) await project.addPhone('ana/1', token);
    const devices = async () =>
      ((await (await project.request('GET', '/v1/stats')).json()) as { devices: number }).devices;

    await client.removeDevice('phone');
    expect(await devices()).toBe(1);
    await client.forgetUser('ana/1');
    expect(await devices()).toBe(0);
  });

  it('should say that a wrong request is not worth repeating', async () => {
    const invalid = await failure(client.notify({ idempotencyKey: 'a', type: 'x' }));
    expect(invalid).toMatchObject({ code: 'invalid_request', status: 422, retryable: false });
    expect(invalid.message).toContain('push, email or both');

    await client.notify({ idempotencyKey: 'a', type: 'x', email });
    const conflict = await failure(client.notify({ idempotencyKey: 'a', type: 'y', email }));
    expect(conflict).toMatchObject({ code: 'idempotency_conflict', status: 409, retryable: false });
  });

  it('should say that the rest may work later', async () => {
    const stranger = new RecadoClient({ url: service.url, apiKey: 'wrong' });
    expect(await failure(stranger.forgetUser('ana'))).toMatchObject({
      status: 401,
      retryable: true,
    });

    let status = 502;
    const proxy = createServer((_, response) => {
      if (status) response.writeHead(status).end('<h1>Bad gateway</h1>');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const behind = new RecadoClient({ url, apiKey: 'x', timeoutMs: 200 });
    expect(await failure(behind.forgetUser('ana'))).toMatchObject({
      code: 'http_502',
      status: 502,
      retryable: true,
    });

    status = 0;
    const silent = await failure(behind.forgetUser('ana'));
    expect(silent).toMatchObject({ code: 'unreachable', status: undefined, retryable: true });
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  });
});
