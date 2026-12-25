import { createVerify, generateKeyPairSync, createPublicKey, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateVAPIDKeys } from 'web-push';
import { createBrevo } from '../src/providers/brevo.js';
import { createFcm } from '../src/providers/fcm.js';
import type { PushMessage } from '../src/providers/provider.js';
import { createEndpointCheck, createWebPush } from '../src/providers/webpush.js';
import { createBrowser } from './support/browser.js';
import { startFakeProvider, type Answer, type FakeProvider } from './support/fake-provider.js';

let fake: FakeProvider;
const signal = new AbortController().signal;

const message = (changes: Partial<PushMessage> = {}): PushMessage => ({
  content: { title: 'Title', body: 'Body', data: { orderId: '7' } },
  urgent: false,
  ttlSeconds: 600,
  ackToken: null,
  ...changes,
});

beforeEach(async () => {
  fake = await startFakeProvider(() => ({ status: 200, body: {} }));
});
afterEach(() => fake.close());

/** A port where nobody listens. */
async function deadUrl(): Promise<string> {
  const server = await startFakeProvider(() => null);
  await server.close();
  return server.url;
}

describe('fcm', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const android = { token: 'phone-token', platform: 'android' } as const;
  const config = () => ({
    project_id: 'demo',
    client_email: 'service@demo.example',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token_uri: `${fake.url}/token`,
  });
  const granted: Answer = { status: 200, body: { access_token: 'access', expires_in: 3600 } };
  const answerSend = (answer: Answer | null) => {
    fake.reply = ({ path }) => (path === '/token' ? granted : answer);
  };
  const failure = (status: number, errorCode: string, extra: object = {}): Answer => ({
    status,
    body: { error: { code: status, status: errorCode, details: [{ errorCode }], ...extra } },
  });
  const sentMessage = () => fake.requests.at(-1)!.json().message;

  it('should send with a token signed by the service account', async () => {
    answerSend({ status: 200, body: { name: 'projects/demo/messages/1' } });

    expect(await createFcm(fake.url)(config(), android, message(), signal)).toEqual({
      result: 'sent',
      code: 'sent',
      messageId: 'projects/demo/messages/1',
    });

    const [auth, send] = fake.requests;
    const assertion = new URLSearchParams(auth!.body.toString()).get('assertion')!;
    const [head, claims, signature] = assertion.split('.');
    expect(
      createVerify('RSA-SHA256')
        .update(`${head}.${claims}`)
        .verify(publicKey, signature!, 'base64url'),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({
      iss: 'service@demo.example',
      aud: `${fake.url}/token`,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
    });
    expect(send).toMatchObject({
      path: '/v1/projects/demo/messages:send',
      headers: { authorization: 'Bearer access' },
    });
  });

  it('should ask for the access token once', async () => {
    answerSend({ status: 200, body: { name: '1' } });
    const send = createFcm(fake.url);

    await send(config(), android, message(), signal);
    await send(config(), android, message(), signal);

    expect(fake.requests.map(({ path }) => path).filter((path) => path === '/token')).toHaveLength(
      1,
    );
  });

  it('should let Android show an ordinary push', async () => {
    answerSend({ status: 200, body: { name: '1' } });
    const content = { ...message().content, channelId: 'orders', collapseKey: 'order-7' };

    await createFcm(fake.url)(config(), android, message({ content }), signal);

    expect(sentMessage()).toEqual({
      token: 'phone-token',
      data: { orderId: '7' },
      notification: { title: 'Title', body: 'Body' },
      android: {
        priority: 'HIGH',
        ttl: '600s',
        collapse_key: 'order-7',
        notification: { channel_id: 'orders' },
      },
    });
  });

  it('should send only data when the device has to confirm', async () => {
    answerSend({ status: 200, body: { name: '1' } });

    const content = { ...message().content, channelId: 'orders' };
    const urgent = message({ content, ackToken: 'ack', urgent: true });

    await createFcm(fake.url)(config(), android, urgent, signal);

    expect(sentMessage()).toEqual({
      token: 'phone-token',
      data: { orderId: '7', title: 'Title', body: 'Body', channelId: 'orders', recadoAck: 'ack' },
      android: { priority: 'HIGH', ttl: '600s' },
    });
  });

  it('should send only data when the application shows its own notifications', async () => {
    answerSend({ status: 200, body: { name: '1' } });
    const content = { ...message().content, dataOnly: true };

    await createFcm(fake.url)(config(), android, message({ content }), signal);

    expect(sentMessage()).toEqual({
      token: 'phone-token',
      data: { orderId: '7', title: 'Title', body: 'Body' },
      android: { priority: 'HIGH', ttl: '600s' },
    });
  });

  it('should send only data to a browser, and quietly when there is nothing to show', async () => {
    answerSend({ status: 200, body: { name: '1' } });
    const send = createFcm(fake.url);

    await send(config(), { token: 'tab', platform: 'web' }, message(), signal);
    expect(sentMessage()).toEqual({
      token: 'tab',
      data: { orderId: '7', title: 'Title', body: 'Body' },
      webpush: { headers: { TTL: '600', Urgency: 'normal' } },
    });

    await send(config(), android, message({ content: { data: { refresh: 'yes' } } }), signal);
    expect(sentMessage()).toEqual({
      token: 'phone-token',
      data: { refresh: 'yes' },
      android: { priority: 'NORMAL', ttl: '600s' },
    });
  });

  it.each([
    ['an unregistered device', failure(404, 'UNREGISTERED'), 'permanent', 'unregistered', true],
    [
      'a token of another project',
      failure(403, 'SENDER_ID_MISMATCH'),
      'permanent',
      'sender_id_mismatch',
      undefined,
    ],
    [
      'a malformed token',
      failure(400, 'INVALID_ARGUMENT', {
        details: [{ fieldViolations: [{ field: 'message.token' }] }],
      }),
      'permanent',
      'invalid_token',
      true,
    ],
    [
      'a malformed token, said in words',
      failure(400, 'INVALID_ARGUMENT', {
        message: 'The registration token is not a valid FCM registration token',
      }),
      'permanent',
      'invalid_token',
      true,
    ],
    [
      'a malformed message',
      failure(400, 'INVALID_ARGUMENT'),
      'permanent',
      'invalid_message',
      undefined,
    ],
    ['a server error', failure(500, 'INTERNAL'), 'retry', 'http_500', undefined],
    ['no answer it understands', { status: 502 }, 'retry', 'http_502', undefined],
    [
      'wrong permissions',
      failure(403, 'PERMISSION_DENIED'),
      'misconfigured',
      'http_403',
      undefined,
    ],
    ['a rejected access token', { status: 401 }, 'misconfigured', 'http_401', undefined],
    ['an unknown project', failure(404, 'NOT_FOUND'), 'misconfigured', 'http_404', undefined],
    [
      'broken web credentials',
      failure(401, 'THIRD_PARTY_AUTH_ERROR'),
      'misconfigured',
      'third_party_auth_error',
      undefined,
    ],
  ] as const)('should classify %s', async (_case, answer, result, code, gone) => {
    answerSend(answer);

    const outcome = await createFcm(fake.url)(config(), android, message(), signal);

    expect(outcome).toMatchObject({ result, code });
    expect(outcome.gone).toBe(gone);
  });

  it('should wait at least a minute after going over a quota, and longer if told so', async () => {
    answerSend(failure(429, 'QUOTA_EXCEEDED'));
    const send = createFcm(fake.url);
    expect(await send(config(), android, message(), signal)).toMatchObject({
      result: 'retry',
      retryAfterSeconds: 60,
    });

    answerSend({ ...failure(429, 'QUOTA_EXCEEDED'), headers: { 'retry-after': '120' } });
    expect(await send(config(), android, message(), signal)).toMatchObject({
      retryAfterSeconds: 120,
    });
  });

  it('should tell a refused account from an authentication service that is down', async () => {
    const send = createFcm(fake.url);

    fake.reply = () => ({ status: 400, body: { error: 'invalid_grant' } });
    expect(await send(config(), android, message(), signal)).toMatchObject({
      result: 'misconfigured',
      code: 'auth_rejected',
    });
    fake.reply = () => ({ status: 503 });
    expect(await send(config(), android, message(), signal)).toMatchObject({
      result: 'retry',
      code: 'auth_unavailable',
    });
    expect(
      await send({ ...config(), private_key: 'PRIVATE KEY' }, android, message(), signal),
    ).toMatchObject({ result: 'misconfigured', code: 'invalid_private_key' });
  });
});

describe('webpush', () => {
  const vapid = generateVAPIDKeys();
  const config = { subject: 'mailto:hello@shop.example', ...vapid };
  const send = createWebPush(() => true);

  it('should send something only the browser can open', async () => {
    fake.reply = () => ({ status: 201 });
    const browser = createBrowser(`${fake.url}/push/1`);
    const content = { ...message().content, collapseKey: 'order-7' };

    const outcome = await send(
      config,
      browser.subscription,
      message({ content, urgent: true, ackToken: 'ack' }),
      signal,
    );

    expect(outcome).toEqual({ result: 'sent', code: 'sent' });
    const [request] = fake.requests;
    expect(request!.headers).toMatchObject({
      ttl: '600',
      urgency: 'high',
      topic: 'order-7',
      'content-encoding': 'aes128gcm',
    });
    expect(request!.body.toString('latin1')).not.toContain('Title');
    expect(browser.open(request!.body)).toEqual({
      title: 'Title',
      body: 'Body',
      data: { orderId: '7' },
      recadoAck: 'ack',
    });
  });

  it('should sign the request with the key of the project', async () => {
    fake.reply = () => ({ status: 201 });
    await send(config, createBrowser(`${fake.url}/push/1`).subscription, message(), signal);

    const { authorization } = fake.requests[0]!.headers;
    const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec(authorization!)!;
    const [head, claims, signature] = token!.split('.');
    const point = Buffer.from(vapid.publicKey, 'base64url');
    const publicKey = createPublicKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
    });

    expect(key).toBe(vapid.publicKey);
    expect(
      verify(
        'sha256',
        Buffer.from(`${head}.${claims}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature!, 'base64url'),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({
      aud: fake.url,
      sub: 'mailto:hello@shop.example',
    });
  });

  it.each([
    [404, { result: 'permanent', code: 'unregistered', gone: true }],
    [410, { result: 'permanent', code: 'unregistered', gone: true }],
    [413, { result: 'permanent', code: 'http_413' }],
    [403, { result: 'permanent', code: 'http_403', credentialsRefused: true }],
    [302, { result: 'permanent', code: 'http_302' }],
    [503, { result: 'retry', code: 'http_503' }],
  ])('should classify a %i', async (status, outcome) => {
    fake.reply = () => ({ status, headers: { location: `${fake.url}/elsewhere` } });
    const { subscription } = createBrowser(`${fake.url}/push/1`);

    expect(await send(config, subscription, message(), signal)).toEqual(outcome);
    expect(fake.requests).toHaveLength(1);
  });

  it('should obey Retry-After as a date', async () => {
    const date = new Date(Date.now() + 90_000).toUTCString();
    fake.reply = () => ({ status: 429, headers: { 'retry-after': date } });
    const { subscription } = createBrowser(`${fake.url}/push/1`);

    const { retryAfterSeconds } = await send(config, subscription, message(), signal);

    expect(retryAfterSeconds).toBeGreaterThan(80);
    expect(retryAfterSeconds).toBeLessThanOrEqual(90);
  });

  it('should drop a subscription whose keys are not valid', async () => {
    const { subscription } = createBrowser(`${fake.url}/push/1`);
    const p256dh = Buffer.alloc(65, 1).toString('base64url');
    const broken = { ...subscription, keys: { ...subscription.keys, p256dh } };

    expect(await send(config, broken, message(), signal)).toMatchObject({
      result: 'permanent',
      gone: true,
    });
  });

  it('should only call known push services', async () => {
    const isAllowed = createEndpointCheck(['push.example']);
    const { subscription } = createBrowser(`${fake.url}/push/1`);

    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/x',
      'https://web.push.apple.com/x',
      'https://push.example/x',
    ]) {
      expect(isAllowed(endpoint), endpoint).toBe(true);
    }
    for (const endpoint of [
      'https://localhost/x',
      'https://169.254.169.254/latest',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evilpush.apple.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://fcm.googleapis.com@evil.example/x',
    ]) {
      expect(isAllowed(endpoint), endpoint).toBe(false);
    }
    expect(await createWebPush(isAllowed)(config, subscription, message(), signal)).toEqual({
      result: 'permanent',
      code: 'endpoint_not_allowed',
    });
    expect(fake.requests).toHaveLength(0);
  });
});

describe('brevo', () => {
  const config = {
    apiKey: 'secret',
    senders: {
      default: { email: 'hello@shop.example', name: 'Shop' },
      billing: { email: 'billing@shop.example', replyTo: 'help@shop.example' },
    },
  };
  const content = { to: 'ana@customer.example', subject: 'Hi', text: 'Text', html: '<p>Text</p>' };
  const email = (changes: object = {}) => ({
    content: { ...content, ...changes },
    deliveryId: 'delivery-1',
  });

  it('should send the email with the identifier of the delivery', async () => {
    fake.reply = () => ({ status: 201, body: { messageId: '<1@brevo>' } });

    expect(await createBrevo(fake.url)(config, email(), signal)).toEqual({
      result: 'sent',
      code: 'sent',
      messageId: '<1@brevo>',
    });
    expect(fake.requests[0]).toMatchObject({
      path: '/v3/smtp/email',
      headers: { 'api-key': 'secret' },
    });
    expect(fake.requests[0]!.json()).toEqual({
      sender: { email: 'hello@shop.example', name: 'Shop' },
      to: [{ email: 'ana@customer.example' }],
      subject: 'Hi',
      htmlContent: '<p>Text</p>',
      textContent: 'Text',
      headers: { 'X-Mailin-custom': 'delivery-1' },
    });
  });

  it('should prefer the reply address of the email to the one of the sender', async () => {
    fake.reply = () => ({ status: 201, body: {} });
    const send = createBrevo(fake.url);
    const replyTo = 'eva@customer.example';

    await send(config, email({ replyTo }), signal);
    await send(config, email({ replyTo, sender: 'billing' }), signal);

    expect(fake.requests.map((request) => request.json())).toEqual([
      expect.objectContaining({
        sender: { email: 'hello@shop.example', name: 'Shop' },
        replyTo: { email: replyTo },
      }),
      expect.objectContaining({
        sender: { email: 'billing@shop.example' },
        replyTo: { email: replyTo },
      }),
    ]);
  });

  it('should use the sender it is asked for, and fail when there is none', async () => {
    fake.reply = () => ({ status: 201, body: {} });
    const send = createBrevo(fake.url);

    await send(config, email({ sender: 'billing' }), signal);
    expect(fake.requests[0]!.json()).toMatchObject({
      sender: { email: 'billing@shop.example' },
      replyTo: { email: 'help@shop.example' },
    });
    expect(await send(config, email({ sender: 'nobody' }), signal)).toEqual({
      result: 'permanent',
      code: 'unknown_sender',
    });
  });

  it.each([
    [400, 'permanent', 'http_400'],
    [401, 'misconfigured', 'http_401'],
    [402, 'misconfigured', 'no_credits'],
    [429, 'retry', 'http_429'],
    [500, 'retry', 'http_500'],
  ])('should classify a %i', async (status, result, code) => {
    fake.reply = () => ({ status, body: { message: 'ana@customer.example is not valid' } });

    expect(await createBrevo(fake.url)(config, email(), signal)).toEqual({ result, code });
  });

  it('should retry when nobody listens', async () => {
    expect(await createBrevo(await deadUrl())(config, email(), signal)).toEqual({
      result: 'retry',
      code: 'network',
    });
  });

  it('should retry when the answer takes too long', { timeout: 20_000 }, async () => {
    fake.reply = () => null;

    expect(await createBrevo(fake.url)(config, email(), signal)).toEqual({
      result: 'retry',
      code: 'timeout',
    });
  });

  it('should reject when it is told to stop, as nobody knows if the email went out', async () => {
    const stop = new AbortController();
    fake.reply = () => {
      stop.abort(new Error('shutting down'));
      return null;
    };

    await expect(createBrevo(fake.url)(config, email(), stop.signal)).rejects.toThrow(
      'shutting down',
    );
  });
});
