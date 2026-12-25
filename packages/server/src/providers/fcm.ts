// Firebase Cloud Messaging through its HTTP v1 API.
import { createHash, createSign } from 'node:crypto';
import { z } from 'zod';
import { call, isOutcome, retryAfter, type Outcome, type Providers } from './provider.js';
import type { FcmTarget, PushMessage } from './provider.js';

/** The JSON of a Firebase service account. Its other fields are dropped. */
export const fcmConfig = z.object({
  project_id: z.string().regex(/^[\w-]+$/),
  client_email: z.string().min(1),
  private_key: z.string().includes('PRIVATE KEY'),
  token_uri: z.url().default('https://oauth2.googleapis.com/token'),
});
type FcmConfig = z.infer<typeof fcmConfig>;

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_MARGIN_MS = 5 * 60_000;
/** What Firebase asks to wait, at the least, after going over a quota. */
const QUOTA_WAIT_SECONDS = 60;

const errorBody = z.object({
  error: z.object({
    status: z.string().optional(),
    message: z.string().optional(),
    details: z
      .array(
        z.object({
          errorCode: z.string().optional(),
          fieldViolations: z.array(z.object({ field: z.string().optional() })).optional(),
        }),
      )
      .optional(),
  }),
});

export function createFcm(baseUrl = 'https://fcm.googleapis.com'): Providers['fcm'] {
  const accessTokens = new Map<string, { token: string; expiresAt: number }>();

  async function accessToken(config: FcmConfig, signal: AbortSignal): Promise<string | Outcome> {
    const account = createHash('sha256').update(JSON.stringify(config)).digest('hex');
    const known = accessTokens.get(account);
    if (known && known.expiresAt > Date.now()) return known.token;

    let assertion: string;
    try {
      assertion = signAssertion(config);
    } catch {
      return { result: 'misconfigured', code: 'invalid_private_key' };
    }
    const reply = await call(
      config.token_uri,
      {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
      },
      signal,
    );
    if (isOutcome(reply)) return reply;
    if (reply.response.status === 429 || reply.response.status >= 500) {
      return { result: 'retry', code: 'auth_unavailable', ...retryAfter(reply.response) };
    }
    const granted = z
      .object({ access_token: z.string(), expires_in: z.number() })
      .safeParse(reply.body);
    if (!reply.response.ok || !granted.success) {
      return { result: 'misconfigured', code: 'auth_rejected' };
    }
    const expiresAt = Date.now() + granted.data.expires_in * 1000 - TOKEN_MARGIN_MS;
    accessTokens.set(account, { token: granted.data.access_token, expiresAt });
    return granted.data.access_token;
  }

  return async (rawConfig, target, message, signal) => {
    const config = fcmConfig.parse(rawConfig);
    const token = await accessToken(config, signal);
    if (typeof token !== 'string') return token;

    const reply = await call(
      `${baseUrl}/v1/projects/${config.project_id}/messages:send`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: buildMessage(target, message) }),
      },
      signal,
    );
    if (isOutcome(reply)) return reply;
    if (reply.response.ok) {
      const { data } = z.object({ name: z.string() }).safeParse(reply.body);
      return { result: 'sent', code: 'sent', ...(data ? { messageId: data.name } : {}) };
    }
    if (reply.response.status === 401) accessTokens.clear();
    return classify(reply.response, reply.body);
  };
}

function signAssertion(config: FcmConfig): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: config.client_email,
    scope: SCOPE,
    aud: config.token_uri,
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(config.private_key, 'base64url');
  return `${unsigned}.${signature}`;
}

/**
 * Android shows a message with a `notification` block by itself, without waking the
 * application up. So one that has to be confirmed goes as data only, and the application
 * shows it, and so does one asked for with `dataOnly`. Browsers also get data only:
 * otherwise the Firebase SDK shows it twice.
 */
function buildMessage({ token, platform }: FcmTarget, message: PushMessage): object {
  const { title, body, data, collapseKey, channelId, dataOnly } = message.content;
  const android = {
    priority: message.urgent || title !== undefined ? 'HIGH' : 'NORMAL',
    ttl: `${message.ttlSeconds}s`,
    ...(collapseKey && { collapse_key: collapseKey }),
  };
  if (platform === 'android' && title !== undefined && !message.ackToken && !dataOnly) {
    return {
      token,
      ...(data && { data }),
      notification: { title, ...(body !== undefined && { body }) },
      android: { ...android, ...(channelId && { notification: { channel_id: channelId } }) },
    };
  }
  return {
    token,
    data: {
      ...data,
      ...(title !== undefined && { title }),
      ...(body !== undefined && { body }),
      ...(channelId && { channelId }),
      ...(message.ackToken && { recadoAck: message.ackToken }),
    },
    ...(platform === 'android'
      ? { android }
      : {
          webpush: {
            headers: {
              TTL: String(message.ttlSeconds),
              Urgency: message.urgent ? 'high' : 'normal',
              ...(collapseKey && { Topic: collapseKey }),
            },
          },
        }),
  };
}

function classify(response: Response, body: unknown): Outcome {
  const error = errorBody.safeParse(body).data?.error;
  const details = error?.details ?? [];
  const code = details.find((detail) => detail.errorCode)?.errorCode ?? error?.status;

  switch (code) {
    case 'UNREGISTERED':
      return { result: 'permanent', code: 'unregistered', gone: true };
    case 'SENDER_ID_MISMATCH':
      // The device is fine for another Firebase project: maybe for the right one, if the
      // credentials are what is wrong.
      return { result: 'permanent', code: 'sender_id_mismatch' };
    case 'INVALID_ARGUMENT': {
      // Either the token or the message is wrong. Only the first says anything about the
      // device, and forgetting it by mistake would leave the person without notifications.
      const aboutToken =
        details.some(({ fieldViolations }) =>
          fieldViolations?.some(({ field }) => field === 'message.token'),
        ) || /registration token/i.test(error?.message ?? '');
      return aboutToken
        ? { result: 'permanent', code: 'invalid_token', gone: true }
        : { result: 'permanent', code: 'invalid_message' };
    }
    case 'QUOTA_EXCEEDED':
    case 'RESOURCE_EXHAUSTED': {
      const { retryAfterSeconds = 0 } = retryAfter(response);
      return {
        result: 'retry',
        code: 'quota_exceeded',
        retryAfterSeconds: Math.max(retryAfterSeconds, QUOTA_WAIT_SECONDS),
      };
    }
    case 'THIRD_PARTY_AUTH_ERROR':
      return { result: 'misconfigured', code: 'third_party_auth_error' };
  }
  if (response.status === 429 || response.status >= 500) {
    return { result: 'retry', code: `http_${response.status}`, ...retryAfter(response) };
  }
  if ([401, 403, 404].includes(response.status)) {
    return { result: 'misconfigured', code: `http_${response.status}` };
  }
  return { result: 'permanent', code: `http_${response.status}` };
}
