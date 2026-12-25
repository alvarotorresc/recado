import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setCredentials } from '../src/projects.js';
import { createBrowser } from './support/browser.js';
import type { Outcome, PushMessage } from '../src/providers/provider.js';
import {
  BREVO_CREDENTIALS,
  createHarness,
  email,
  push,
  sent,
  type Harness,
  type TestProject,
} from './support/harness.js';

let h: Harness;
let project: TestProject;

const DAY = 86_400;
const down: Outcome = { result: 'retry', code: 'http_503' };

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  project = await h.createProject();
});
afterAll(() => h.close());

const destinations = () => h.outbox.map(({ to }) => to);
const deliveriesOf = async (id: string) =>
  (await project.read(id)).deliveries as {
    provider: string;
    status: string;
    code: string;
    attempts: { result: string | null; code: string }[];
  }[];
const pausedProviders = async () =>
  (
    (await (await project.request('GET', '/v1/stats')).json()) as {
      paused: { provider: string; reason: string }[];
    }
  ).paused.map(({ provider, reason }) => `${provider}: ${reason}`);
/** Lets time pass in steps, running what becomes due at each of them. */
async function live(seconds: number, step = 60): Promise<void> {
  for (let passed = 0; passed < seconds; passed += step) {
    await h.advance(step);
    await h.run();
  }
}

describe('delivering', () => {
  it('should send to every device of the person and by email, once', async () => {
    await project.addPhone('ana', 'phone');
    await project.addPhone('ana', 'tablet');
    await project.addPhone('eva', 'other');
    const id = await project.notify({ type: 'x', userRef: 'ana', push, email });

    await h.run();
    await live(2 * DAY, DAY / 4);

    expect(destinations().sort()).toEqual(['ana@customer.example', 'phone', 'tablet']);
    expect(await project.read(id)).toMatchObject({ status: 'sent', contentPurged: false });
  });

  it('should skip a push when the person has no device', async () => {
    const id = await project.notify({ type: 'x', userRef: 'ana', push });

    expect((await project.read(id)).status).toBe('skipped');
  });

  it('should not send data without a title to Web Push, which would have to show it', async () => {
    await project.addPhone('ana', 'phone');
    await project.request('PUT', '/v1/devices', {
      userRef: 'ana',
      provider: 'webpush',
      subscription: {
        endpoint: 'https://push.example/1',
        keys: {
          p256dh: Buffer.alloc(65, 4).toString('base64url'),
          auth: Buffer.alloc(16).toString('base64url'),
        },
      },
    });

    await project.notify({ type: 'x', userRef: 'ana', push: { data: { refresh: 'yes' } } });
    await h.run();
    expect(destinations()).toEqual(['phone']);

    await project.notify({ type: 'x', userRef: 'ana', push });
    await h.run();
    expect(destinations()).toContain('https://push.example/1');
  });

  it('should not repeat the devices that got it when another one fails', async () => {
    await project.addPhone('ana', 'phone');
    await project.addPhone('ana', 'tablet');
    let failures = 2;
    h.answer = ({ to }) => (to === 'tablet' && failures-- > 0 ? down : sent);
    const id = await project.notify({ type: 'x', userRef: 'ana', push });

    await h.run();
    await live(600);

    expect(destinations().filter((to) => to === 'phone')).toHaveLength(1);
    expect(destinations().filter((to) => to === 'tablet')).toHaveLength(3);
    expect((await project.read(id)).status).toBe('sent');
  });

  it('should do nothing when the same job runs twice', async () => {
    await project.notify({ type: 'x', email });
    await h.pool.query(
      `INSERT INTO queue.jobs (name, payload) SELECT name, payload FROM queue.jobs`,
    );

    expect(await h.run()).toBe(2);

    expect(h.outbox).toHaveLength(1);
  });

  it('should not try again before its time because the same job runs twice', async () => {
    h.answer = () => down;
    await project.notify({ type: 'x', email });
    await h.pool.query(
      `INSERT INTO queue.jobs (name, payload) SELECT name, payload FROM queue.jobs`,
    );

    expect(await h.run()).toBe(2);

    expect(h.outbox).toHaveLength(1);
  });

  it('should not send to a phone that has changed hands meanwhile', async () => {
    await project.addPhone('ana', 'phone');
    const id = await project.notify({ type: 'x', userRef: 'ana', push });
    await project.addPhone('eva', 'phone');

    await h.run();

    expect(h.outbox).toEqual([]);
    expect(await deliveriesOf(id)).toMatchObject([{ status: 'failed', code: 'device_gone' }]);
  });
});

describe('failures', () => {
  it('should forget a device that no longer exists', async () => {
    await project.addPhone('ana', 'phone');
    h.answer = () => ({ result: 'permanent', code: 'unregistered', gone: true });
    const id = await project.notify({ type: 'x', userRef: 'ana', push });
    await h.run();

    expect((await project.read(id)).status).toBe('failed');
    const next = await project.notify({ type: 'x', userRef: 'ana', push });
    expect((await project.read(next)).status).toBe('skipped');
  });

  it('should keep a device that registered again while its message was failing', async () => {
    await project.addPhone('ana', 'phone');
    h.answer = async () => {
      await project.addPhone('ana', 'phone');
      return { result: 'permanent', code: 'unregistered', gone: true };
    };
    await project.notify({ type: 'x', userRef: 'ana', push });
    await h.run();

    const next = await project.notify({ type: 'x', userRef: 'ana', push });
    expect((await project.read(next)).status).toBe('pending');
  });

  it('should keep a device whose message was the problem', async () => {
    await project.addPhone('ana', 'phone');
    h.answer = () => ({ result: 'permanent', code: 'invalid_message' });
    await project.notify({ type: 'x', userRef: 'ana', push });
    await h.run();

    const next = await project.notify({ type: 'x', userRef: 'ana', push });
    expect((await project.read(next)).status).toBe('pending');
  });

  it('should deliver when a provider comes back, however long it took', async () => {
    h.answer = () => down;
    const id = await project.notify({ type: 'x', email });
    await h.run();
    await live(20 * 3600, 600);
    expect((await project.read(id)).status).toBe('pending');

    h.answer = () => sent;
    await live(3 * 3600, 600);

    expect((await project.read(id)).status).toBe('sent');
  });

  it('should not deliver after it expires', async () => {
    h.answer = () => down;
    const id = await project.notify({ type: 'x', email, ttlSeconds: 3600 });
    await h.run();
    await live(3500, 100);
    h.answer = () => sent;
    h.outbox = [];
    await h.advance(200);
    await h.run();
    await live(DAY, 3600);

    expect(h.outbox).toEqual([]);
    expect((await project.read(id)).status).toBe('expired');
  });

  it('should keep trying for as long as the notification is worth it', async () => {
    h.answer = () => down;
    const id = await project.notify({ type: 'x', email, ttlSeconds: 7 * DAY });
    await h.run();
    await live(6 * DAY, 3600);
    h.answer = () => sent;
    await live(2 * 3600, 600);

    expect((await project.read(id)).status).toBe('sent');
  });

  it('should wait as long as the provider asks', async () => {
    h.answer = () => ({ ...down, retryAfterSeconds: 1000 });
    await project.notify({ type: 'x', email });
    await h.run();
    await live(960);
    expect(h.outbox).toHaveLength(1);
    await live(120);
    expect(h.outbox).toHaveLength(2);
  });

  it('should say that it expired when it does, not when the provider was to be tried', async () => {
    h.answer = () => ({ ...down, retryAfterSeconds: 50_000 });
    const id = await project.notify({ type: 'x', email, ttlSeconds: 600 });
    await h.run();
    await live(660);

    expect((await project.read(id)).status).toBe('expired');
  });

  it('should tell the provider for how long the push is worth keeping', async () => {
    await project.addPhone('ana');
    await project.notify({ type: 'x', userRef: 'ana', push, ttlSeconds: 1000 });
    await h.advance(400);
    await h.run();

    const { ttlSeconds } = h.outbox[0]!.message as PushMessage;
    expect(ttlSeconds).toBeGreaterThan(590);
    expect(ttlSeconds).toBeLessThanOrEqual(600);
  });

  it('should send again when it is not known whether the message went out', async () => {
    const id = await project.notify({ type: 'x', email });
    // The process dies with the request on its way: the attempt stays open.
    await h.pool.query(
      `WITH d AS (UPDATE notify.deliveries SET status = 'sending' RETURNING id)
       INSERT INTO notify.attempts (delivery_id) SELECT id FROM d`,
    );

    await h.run();

    expect(h.outbox).toHaveLength(1);
    expect(await deliveriesOf(id)).toMatchObject([
      { status: 'sent', attempts: [{ result: 'unknown' }, { result: 'sent' }] },
    ]);
  });

  it('should give up on a message that keeps taking the process down', async () => {
    const id = await project.notify({ type: 'x', email });
    const { rows } = await h.pool.query('SELECT name, payload FROM queue.jobs');
    for (let crash = 1; crash <= 3; crash += 1) {
      await h.pool.query(
        `WITH d AS (UPDATE notify.deliveries SET status = 'sending' RETURNING id)
         INSERT INTO notify.attempts (delivery_id, finished_at, result)
         SELECT id, CASE WHEN $1 < 3 THEN now() END, CASE WHEN $1 < 3 THEN 'unknown' END FROM d`,
        [crash],
      );
    }
    expect(rows).toHaveLength(1);

    await h.run();

    expect(h.outbox).toEqual([]);
    expect(await deliveriesOf(id)).toMatchObject([{ status: 'failed', code: 'unknown' }]);
  });
});

describe('a provider in trouble', () => {
  it('should be left alone after failing several times in a row, and used again after', async () => {
    h.answer = () => down;
    for (let index = 0; index < 5; index += 1) await project.notify({ type: 'x', email });
    await h.run();
    expect(h.outbox).toHaveLength(5);
    expect(await pausedProviders()).toEqual(['brevo: http_503']);

    await project.notify({ type: 'x', email });
    await h.run();
    expect(h.outbox).toHaveLength(5);

    h.answer = () => sent;
    await live(600);
    expect(h.outbox).toHaveLength(11);
    expect(await pausedProviders()).toEqual([]);
  });

  it('should start counting again once it works', async () => {
    h.answer = () => down;
    for (let index = 0; index < 5; index += 1) await project.notify({ type: 'x', email });
    await h.run();
    h.answer = () => sent;
    await live(600);

    h.answer = () => down;
    await project.notify({ type: 'x', email });
    await h.run();

    expect(await pausedProviders()).toEqual([]);
  });

  it('should be left alone for longer each time, and not because many fail together', async () => {
    h.answer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return down;
    };
    for (let index = 0; index < 30; index += 1) await project.notify({ type: 'x', email });
    const pausedFor = async () =>
      (
        await h.pool.query<{ seconds: number }>(
          'SELECT extract(epoch FROM paused_until - now())::float8 AS seconds FROM notify.provider_state',
        )
      ).rows[0]!.seconds;

    await Promise.all(Array.from({ length: 15 }, () => h.run()));
    expect(await pausedFor()).toBeGreaterThan(50);
    expect(await pausedFor()).toBeLessThanOrEqual(60);

    await h.advance(75);
    await Promise.all(Array.from({ length: 15 }, () => h.run()));
    expect(await pausedFor()).toBeGreaterThan(100);
    expect(await pausedFor()).toBeLessThanOrEqual(120);
  });

  it('should not affect other providers or projects', async () => {
    const other = await h.createProject();
    await project.addPhone('ana', 'phone');
    h.answer = ({ provider }) => (provider === 'brevo' ? down : sent);
    for (let index = 0; index < 5; index += 1) await project.notify({ type: 'x', email });
    await h.run();
    h.outbox = [];

    await project.notify({ type: 'x', userRef: 'ana', push });
    await other.notify({ type: 'x', email });
    await h.run();

    expect(destinations().sort()).toEqual(['ana@customer.example', 'phone']);
  });

  it('should not stop sending to browsers because one push service fails', async () => {
    const browsers = Array.from({ length: 6 }, (_, index) => `https://push.example/${index}`);
    for (const endpoint of browsers) {
      const { subscription } = createBrowser(endpoint);
      await project.request('PUT', '/v1/devices', {
        userRef: 'ana',
        provider: 'webpush',
        subscription,
      });
    }
    h.answer = () => ({ result: 'retry', code: 'network' });
    await project.notify({ type: 'x', userRef: 'ana', push });
    await h.run();

    expect(h.outbox).toHaveLength(6);
    expect(await pausedProviders()).toEqual([]);
  });

  it('should tell wrong Web Push keys from one browser that subscribed with others', async () => {
    const refused: Outcome = { result: 'permanent', code: 'http_403', credentialsRefused: true };
    const register = async (userRef: string) => {
      const { subscription } = createBrowser(`https://push.example/${userRef}`);
      await project.request('PUT', '/v1/devices', { userRef, provider: 'webpush', subscription });
    };
    await register('ana');
    await register('eva');

    h.answer = () => refused;
    const waiting = await project.notify({ type: 'x', userRef: 'ana', push });
    await h.run();
    expect((await project.read(waiting)).status).toBe('pending');
    expect(await pausedProviders()).toEqual(['webpush: http_403']);

    h.answer = ({ to }) => (to.endsWith('eva') ? refused : sent);
    await live(1200);
    expect((await project.read(waiting)).status).toBe('sent');
    const old = await project.notify({ type: 'x', userRef: 'eva', push });
    await h.run();
    expect((await project.read(old)).status).toBe('failed');
    expect(await pausedProviders()).toEqual([]);
  });

  it('should keep the messages until wrong credentials are fixed', async () => {
    h.answer = () => ({ result: 'misconfigured', code: 'http_401' });
    const ids = [
      await project.notify({ type: 'x', email }),
      await project.notify({ type: 'x', email }),
    ];
    await h.run();
    expect(h.outbox).toHaveLength(1);
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: 'A provider rejects the credentials of a project.',
      }),
    );

    await setCredentials(h.pool, h.vault, project.id, 'brevo', BREVO_CREDENTIALS);
    h.answer = () => sent;
    await live(1200);

    for (const id of ids) expect((await project.read(id)).status).toBe('sent');
  });

  it('should keep the messages of a project without credentials until it has them', async () => {
    project = await h.createProject({ credentials: false });
    const id = await project.notify({ type: 'x', email });
    await h.run();
    expect(await deliveriesOf(id)).toMatchObject([{ status: 'pending', code: 'not_configured' }]);

    await setCredentials(h.pool, h.vault, project.id, 'brevo', BREVO_CREDENTIALS);
    await live(600);

    expect((await project.read(id)).status).toBe('sent');
  });
});

describe('the daily limit of emails', () => {
  beforeEach(async () => {
    await h.pool.query('UPDATE notify.projects SET email_daily_limit = 10');
  });

  it('should keep the last ones for what cannot wait', async () => {
    for (let index = 0; index < 9; index += 1) await project.notify({ type: 'normal', email });
    await h.run();
    expect(h.outbox).toHaveLength(8);

    await project.notify({ type: 'code', priority: 'transactional', email });
    await project.notify({ type: 'alert', priority: 'urgent', email });
    const late = await project.notify({ type: 'alert', priority: 'urgent', email });
    await h.run();

    expect(h.outbox).toHaveLength(10);
    expect(await deliveriesOf(late)).toMatchObject([{ status: 'pending', code: 'daily_limit' }]);
  });

  it('should send the rest the next day', async () => {
    for (let index = 0; index < 9; index += 1)
      await project.notify({ type: 'normal', email, ttlSeconds: 3 * DAY });
    await h.run();
    await h.pool.query('UPDATE notify.email_usage SET day = day - 1');
    await live(DAY + 600, 3600);

    expect(h.outbox).toHaveLength(9);
  });

  it('should not count the ones that did not go out', async () => {
    h.answer = () => ({ result: 'permanent', code: 'http_400' });
    for (let index = 0; index < 12; index += 1) await project.notify({ type: 'normal', email });
    await h.run();

    expect(h.outbox).toHaveLength(12);
  });
});

describe('the fallback to email', () => {
  const urgent = {
    type: 'alert',
    priority: 'urgent',
    userRef: 'ana',
    push,
    email,
    fallback: { afterSeconds: 180 },
  };
  const confirm = async (token: string) =>
    (await h.publicRequest('/v1/acks', { method: 'POST', body: JSON.stringify({ token }) })).status;
  const tokenOf = (index = 0) => (h.outbox[index]!.message as PushMessage).ackToken!;

  it('should send no email when the device confirms in time', async () => {
    await project.addPhone('ana', 'phone');
    const id = await project.notify(urgent);
    await h.run();
    expect((await project.read(id)).status).toBe('pending');

    expect(await confirm(tokenOf())).toBe(204);
    await live(600);

    expect(destinations()).toEqual(['phone']);
    expect(await project.read(id)).toMatchObject({
      status: 'sent',
      fallback: 'cancelled',
      confirmedAt: expect.any(String),
    });
  });

  it('should send the email when nobody confirms, and not before', async () => {
    await project.addPhone('ana', 'phone');
    const id = await project.notify(urgent);
    await h.run();
    await h.advance(170);
    await h.run();
    expect(destinations()).toEqual(['phone']);

    await h.advance(20);
    await h.run();

    expect(destinations()).toEqual(['phone', 'ana@customer.example']);
    expect(await project.read(id)).toMatchObject({ status: 'sent', fallback: 'sent' });
  });

  it('should send the email at once when there is no device', async () => {
    const id = await project.notify(urgent);
    await h.run();
    await live(600);

    expect(destinations()).toEqual(['ana@customer.example']);
    expect((await project.read(id)).status).toBe('sent');
  });

  it('should send the email at once when every device is gone', async () => {
    await project.addPhone('ana', 'phone');
    await project.addPhone('ana', 'tablet');
    h.answer = ({ provider }) =>
      provider === 'fcm' ? { result: 'permanent', code: 'unregistered', gone: true } : sent;
    await project.notify(urgent);

    await h.run();

    expect(destinations().sort()).toEqual(['ana@customer.example', 'phone', 'tablet']);
  });

  it('should not send a delayed push after the email', async () => {
    await project.addPhone('ana', 'phone');
    h.answer = ({ provider }) => (provider === 'fcm' ? down : sent);
    const id = await project.notify(urgent);
    await h.run();
    await live(240, 30);
    h.outbox = [];
    h.answer = () => sent;

    await live(DAY, 3600);

    expect(h.outbox).toEqual([]);
    expect((await project.read(id)).status).toBe('sent');
  });

  it('should not let the provider keep the push beyond the email', async () => {
    await project.addPhone('ana', 'phone');
    await project.notify(urgent);
    await h.run();

    expect((h.outbox[0]!.message as PushMessage).ttlSeconds).toBeLessThanOrEqual(180);
  });

  it('should wake up for the fallback when its moment has passed, not just before', async () => {
    await project.addPhone('ana', 'phone');
    await project.notify(urgent);
    const { rows } = await h.pool.query(
      `SELECT j.run_at > n.fallback_at AS after
       FROM queue.jobs j, notify.notifications n WHERE j.name = 'notify.fall-back'`,
    );

    expect(rows).toEqual([{ after: true }]);
  });

  it('should take back an email that has not left when the confirmation comes late', async () => {
    await project.addPhone('ana', 'phone');
    h.answer = ({ provider }) => (provider === 'brevo' ? down : sent);
    const id = await project.notify(urgent);
    await h.run();
    await h.advance(185);
    await h.run();
    const token = tokenOf();
    h.outbox = [];
    h.answer = () => sent;

    await confirm(token);
    await live(DAY, 3600);

    expect(h.outbox).toEqual([]);
    expect((await project.read(id)).status).toBe('sent');
  });

  it('should not say it was sent when nobody confirmed and the email failed', async () => {
    await project.addPhone('ana', 'phone');
    h.answer = ({ provider }) =>
      provider === 'brevo' ? { result: 'permanent', code: 'http_400' } : sent;
    const id = await project.notify(urgent);
    await h.run();
    await h.advance(185);
    await h.run();

    expect((await project.read(id)).status).toBe('failed');
  });

  it('should also take the word of the application', async () => {
    await project.addPhone('ana', 'phone');
    await project.notify(urgent, 'alert:1');
    const id = await project.notify(urgent, 'alert:2');
    await h.run();

    const stranger = await h.createProject();
    for (const [from, idempotencyKey] of [
      [project, 'alert:1'],
      [project, 'nothing:1'],
      [stranger, 'alert:2'],
    ] as const) {
      const response = await from.request('POST', '/v1/confirmations', { idempotencyKey });
      expect(response.status).toBe(204);
    }
    await live(600);

    // Only the first was confirmed by its own application.
    expect(destinations().filter((to) => to === 'ana@customer.example')).toHaveLength(1);
    expect(await project.read(id)).toMatchObject({ fallback: 'sent' });
  });

  describe('unless the push is accepted', () => {
    const quiet = {
      ...urgent,
      priority: 'normal',
      fallback: { afterSeconds: 180, unless: 'accepted' },
    };

    it('should be enough that a push service takes it, with nothing to confirm', async () => {
      await project.addPhone('ana', 'phone');
      const id = await project.notify(quiet);
      await h.run();
      await live(600);

      expect(destinations()).toEqual(['phone']);
      // The phone may be off: the push is worth its whole life, not only those minutes.
      expect(h.outbox[0]!.message).toMatchObject({ ackToken: null });
      expect((h.outbox[0]!.message as PushMessage).ttlSeconds).toBeGreaterThan(DAY - 60);
      expect(await project.read(id)).toMatchObject({ status: 'sent', fallback: 'cancelled' });
    });

    it('should be enough that one of the devices takes it', async () => {
      await project.addPhone('ana', 'old phone');
      await project.addPhone('ana', 'phone');
      h.answer = ({ to }) =>
        to === 'old phone' ? { result: 'permanent', code: 'unregistered', gone: true } : sent;
      const id = await project.notify(quiet);
      await h.run();
      await live(600);

      expect(destinations().sort()).toEqual(['old phone', 'phone']);
      expect((await project.read(id)).status).toBe('sent');
    });

    it('should send the email at once when every device is gone, or there is none', async () => {
      await project.notify(quiet);
      await project.addPhone('eva', 'phone');
      h.answer = ({ provider }) =>
        provider === 'fcm' ? { result: 'permanent', code: 'unregistered', gone: true } : sent;
      await project.notify({ ...quiet, userRef: 'eva' });

      await h.run();

      expect(destinations().sort()).toEqual([
        'ana@customer.example',
        'ana@customer.example',
        'phone',
      ]);
    });

    it('should send the email when the push service is down for that long', async () => {
      await project.addPhone('ana', 'phone');
      h.answer = ({ provider }) => (provider === 'fcm' ? down : sent);
      const id = await project.notify(quiet);
      await h.run();
      await live(300, 30);

      expect(destinations().filter((to) => to === 'ana@customer.example')).toHaveLength(1);
      expect(await project.read(id)).toMatchObject({ status: 'sent', fallback: 'sent' });
    });
  });

  it('should either send the email or accept the confirmation when both come at once', async () => {
    for (let round = 0; round < 20; round += 1) {
      await h.reset();
      project = await h.createProject();
      await project.addPhone('ana', 'phone');
      const id = await project.notify(urgent);
      await h.run();
      await h.advance(181);

      await Promise.all([h.run(), confirm(tokenOf()), confirm(tokenOf())]);
      await h.run();

      // A confirmation that comes just after can still take back an email that has not left.
      expect((await project.read(id)).status).toBe('sent');
      const emails = (await deliveriesOf(id)).filter(({ provider }) => provider === 'brevo');
      expect(emails.length).toBeLessThanOrEqual(1);
      expect(destinations()).toHaveLength(emails[0]?.status === 'sent' ? 2 : 1);
    }
  });

  it('should answer the same to a token that is not real', async () => {
    await project.addPhone('ana', 'phone');
    const id = await project.notify(urgent);
    await h.run();

    expect(await confirm('nonsense')).toBe(204);
    expect(await confirm(`${id}.${'A'.repeat(43)}`)).toBe(204);

    expect((await project.read(id)).confirmedAt).toBeNull();
  });
});

describe('sending again', () => {
  const resend = async (id: string) => {
    const response = await project.request('POST', `/v1/notifications/${id}/resend`);
    return response.status;
  };

  it('should give a failed notification another chance', async () => {
    h.answer = () => ({ result: 'permanent', code: 'http_400' });
    const id = await project.notify({ type: 'x', email, ttlSeconds: 600 });
    await h.run();
    await h.advance(3600);
    h.answer = () => sent;

    expect(await resend(id)).toBe(202);
    expect(await resend(id)).toBe(409);
    await h.run();

    expect(await deliveriesOf(id)).toMatchObject([
      { status: 'sent', attempts: [{ result: 'permanent' }, { result: 'sent' }] },
    ]);
    expect(await resend(id)).toBe(409);
  });

  it('should have the time it had at first, and no more each time', async () => {
    h.answer = () => ({ result: 'permanent', code: 'http_400' });
    const id = await project.notify({ type: 'x', email, ttlSeconds: 600 });
    await h.run();
    for (let time = 0; time < 3; time += 1) {
      await h.advance(12 * 3600);
      await resend(id);
      const { expiresAt } = await project.read(id);
      expect(Date.parse(expiresAt as string) - Date.now()).toBeLessThanOrEqual(600_000);
      await h.run();
    }
  });

  it('should only repeat the email once it has taken the place of the push', async () => {
    await project.addPhone('ana', 'phone');
    h.answer = ({ provider }) =>
      provider === 'fcm' ? down : { result: 'permanent', code: 'http_400' };
    const id = await project.notify({
      type: 'x',
      userRef: 'ana',
      push,
      email,
      fallback: { afterSeconds: 10 },
    });
    await h.run();
    await live(60, 20);
    expect((await project.read(id)).status).toBe('failed');
    h.outbox = [];
    h.answer = () => sent;

    expect(await resend(id)).toBe(202);
    await h.run();

    expect(destinations()).toEqual(['ana@customer.example']);
    expect((await project.read(id)).status).toBe('sent');
  });
});

describe('what Brevo reports', () => {
  const hook = async (body: unknown, token: string = BREVO_CREDENTIALS.webhookToken) =>
    (
      await h.publicRequest(`/hooks/brevo/${project.slug}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      })
    ).status;
  const deliveryId = async (id: string): Promise<string> =>
    (await project.read(id)).deliveries[0].id;

  it('should stop writing to an address that bounced', async () => {
    const id = await project.notify({ type: 'x', email });
    await h.run();
    const event = {
      event: 'hard_bounce',
      email: 'Ana@Customer.example',
      'X-Mailin-custom': await deliveryId(id),
    };

    expect(await hook(event)).toBe(204);
    const next = await project.notify({ type: 'x', email });
    await h.run();

    expect(h.outbox).toHaveLength(1);
    expect(await deliveriesOf(id)).toMatchObject([{ providerEvent: 'hard_bounce' }]);
    expect(await deliveriesOf(next)).toMatchObject([{ status: 'failed', code: 'suppressed' }]);
  });

  it('should note that an email was delivered, and take several events at once', async () => {
    const id = await project.notify({ type: 'x', email });
    await h.run();
    const custom = await deliveryId(id);

    await hook([
      { event: 'request', email: email.to, 'X-Mailin-custom': custom },
      { something: 'else' },
      { event: 'delivered', email: email.to, 'X-Mailin-custom': custom },
    ]);

    expect(await deliveriesOf(id)).toMatchObject([{ providerEvent: 'delivered' }]);
  });

  it('should refuse a wrong token and ignore the emails of other projects', async () => {
    const id = await project.notify({ type: 'x', email });
    await h.run();
    const event = {
      event: 'hard_bounce',
      email: email.to,
      'X-Mailin-custom': await deliveryId(id),
    };
    expect(await hook(event, 'another-token-of-enough-length')).toBe(401);

    const owner = project;
    project = await h.createProject();
    expect(await hook(event)).toBe(204);
    project = owner;

    const { rows } = await h.pool.query('SELECT 1 FROM notify.suppressions');
    expect(rows).toEqual([]);
  });
});

it('should not log addresses, texts or tokens', async () => {
  await project.addPhone('ana', 'very-secret-token');
  h.answer = () => ({ result: 'permanent', code: 'http_400' });
  await project.notify({ type: 'x', userRef: 'ana', push, email });
  await h.run();

  const logs = JSON.stringify(h.logs);
  expect(h.logs.length).toBeGreaterThan(0);
  for (const secret of ['very-secret-token', email.to, push.title]) {
    expect(logs).not.toContain(secret);
  }
});
