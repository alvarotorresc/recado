export interface PushContent {
  title?: string;
  body?: string;
  /** For the application on the device. Without a title, the push shows nothing by itself. */
  data?: Record<string, string>;
  /** A newer push with the same key replaces one the device has not received yet. */
  collapseKey?: string;
  /** Android notification channel. */
  channelId?: string;
  /** On Android, hand the push to the application instead of letting the system show it. */
  dataOnly?: boolean;
}

export interface EmailContent {
  to: string;
  subject: string;
  html?: string;
  text?: string;
  /** One of the senders configured for the project. */
  sender?: string;
  /** Where answers to this email go. The reply address of the sender when missing. */
  replyTo?: string;
}

export interface NotificationInput {
  /**
   * What makes this notification unique, such as `order-sent:42`. Asking twice with the same
   * key creates one notification, so a request that got no answer can simply be repeated.
   */
  idempotencyKey: string;
  type: string;
  /** Whom it is for, by your own identifier. Needed for push. */
  userRef?: string;
  /** `normal` by default. The others may use the last emails of the day. */
  priority?: 'urgent' | 'transactional' | 'normal';
  push?: PushContent;
  email?: EmailContent;
  /**
   * Hold the email back, and send it only if the push does not make it in time: a device
   * confirms it (`confirmed`, by default) or a push service accepts it (`accepted`).
   */
  fallback?: { afterSeconds: number; unless?: 'confirmed' | 'accepted' };
  /** After this long it is no longer worth delivering. One day by default. */
  ttlSeconds?: number;
}

export type NotificationStatus = 'pending' | 'sent' | 'failed' | 'expired' | 'skipped';

export interface AcceptedNotification {
  id: string;
  status: NotificationStatus;
}

export type BatchResult = AcceptedNotification | { error: { code: string; message?: string } };

export interface NotificationDetails {
  id: string;
  userRef: string | null;
  type: string;
  priority: 'urgent' | 'transactional' | 'normal';
  status: NotificationStatus;
  createdAt: string;
  expiresAt: string;
  closedAt: string | null;
  fallback: 'waiting' | 'sent' | 'cancelled' | null;
  fallbackAt: string | null;
  confirmedAt: string | null;
  contentPurged: boolean;
  deliveries: {
    id: string;
    provider: 'fcm' | 'webpush' | 'brevo';
    status: 'pending' | 'sending' | NotificationStatus;
    code: string | null;
    providerEvent: string | null;
    nextAttemptAt: string | null;
    attempts: {
      startedAt: string;
      finishedAt: string | null;
      result: 'sent' | 'retry' | 'permanent' | 'misconfigured' | 'unknown' | null;
      code: string | null;
    }[];
  }[];
}

export type Device =
  | { provider: 'fcm'; platform: 'android' | 'web'; token: string }
  | {
      provider: 'webpush';
      /** What `PushSubscription.toJSON()` returns in the browser. */
      subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
    };

export type DeviceInput = Device & { userRef: string };

export interface RecadoClientOptions {
  /** Where the service is, for example `http://recado:8080`. */
  url: string;
  apiKey: string;
  /** Time to wait for each answer. 10 seconds by default. */
  timeoutMs?: number;
}

/** The service refused a request, or did not answer it. */
export class RecadoError extends Error {
  constructor(
    message: string,
    /** The one the service gave, or `unreachable`. */
    readonly code: string,
    /** Undefined when there was no answer. */
    readonly status: number | undefined,
    /** Whether the same request may work later. When false, repeating it is pointless. */
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RecadoError';
  }
}

const MAX_BATCH = 100;
/** Below the 10 MB that the service accepts in one request. */
const MAX_BATCH_BYTES = 8_000_000;

function* inBatches(notifications: NotificationInput[]): Generator<NotificationInput[]> {
  let batch: NotificationInput[] = [];
  let bytes = 0;
  for (const notification of notifications) {
    const size = Buffer.byteLength(JSON.stringify(notification)) + 1;
    if (batch.length === MAX_BATCH || (batch.length > 0 && bytes + size > MAX_BATCH_BYTES)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(notification);
    bytes += size;
  }
  if (batch.length > 0) yield batch;
}

export class RecadoClient {
  readonly #url: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;

  constructor({ url, apiKey, timeoutMs = 10_000 }: RecadoClientOptions) {
    this.#url = url.replace(/\/+$/, '');
    this.#apiKey = apiKey;
    this.#timeoutMs = timeoutMs;
  }

  async notify({
    idempotencyKey,
    ...notification
  }: NotificationInput): Promise<AcceptedNotification> {
    return (await this.#request('POST', '/v1/notifications', notification, {
      'idempotency-key': idempotencyKey,
    })) as AcceptedNotification;
  }

  /**
   * Any number of notifications, in requests of up to 100. The results keep the order, and
   * each one is accepted or refused on its own. If a request fails, those before it were
   * accepted; repeating the whole call is safe.
   */
  async notifyMany(notifications: NotificationInput[]): Promise<BatchResult[]> {
    const results: BatchResult[] = [];
    for (const batch of inBatches(notifications)) {
      const answer = await this.#request('POST', '/v1/notifications/batch', {
        notifications: batch,
      });
      results.push(...(answer as { results: BatchResult[] }).results);
    }
    return results;
  }

  /** What became of a notification, or null if there is none with that identifier. */
  async getNotification(id: string): Promise<NotificationDetails | null> {
    try {
      const path = `/v1/notifications/${encodeURIComponent(id)}`;
      return (await this.#request('GET', path)) as NotificationDetails;
    } catch (error) {
      if (error instanceof RecadoError && error.status === 404) return null;
      throw error;
    }
  }

  /** Call it every time the application starts: it also says that the device is in use. */
  async registerDevice(device: DeviceInput): Promise<void> {
    await this.#request('PUT', '/v1/devices', device);
  }

  /** `target` is the token of FCM or the endpoint of the subscription. */
  async removeDevice(target: string): Promise<void> {
    await this.#request('DELETE', '/v1/devices', { target });
  }

  /**
   * Leaves a person with these devices and no others, for an application that keeps its own
   * list. Not to be mixed with `registerDevice`.
   */
  async replaceDevices(userRef: string, devices: Device[]): Promise<void> {
    await this.#request('PUT', `/v1/users/${encodeURIComponent(userRef)}/devices`, { devices });
  }

  /**
   * Says that a device showed the push, for an application whose devices already tell it so.
   * With a fallback, the email does not go out.
   */
  async confirm(idempotencyKey: string): Promise<void> {
    await this.#request('POST', '/v1/confirmations', { idempotencyKey });
  }

  /** Erases the devices of a person and everything that was sent to them. */
  async forgetUser(userRef: string): Promise<void> {
    await this.#request('DELETE', `/v1/users/${encodeURIComponent(userRef)}`);
  }

  async #request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<unknown> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(this.#url + path, {
        method,
        headers: {
          authorization: `Bearer ${this.#apiKey}`,
          ...(body !== undefined && { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      text = await response.text();
    } catch (cause) {
      throw new RecadoError('The service did not answer.', 'unreachable', undefined, true, {
        cause,
      });
    }

    let answer: unknown;
    try {
      answer = text === '' ? undefined : JSON.parse(text);
    } catch {
      answer = undefined;
    }
    if (response.ok) return answer;

    const { status } = response;
    const error = (answer as { error?: { code?: string; message?: string } } | undefined)?.error;
    throw new RecadoError(
      error?.message ?? `The service answered ${status}.`,
      error?.code ?? `http_${status}`,
      status,
      // A wrong key counts as something that somebody will fix, not as a wrong notification.
      status >= 500 || [401, 403, 408, 429].includes(status),
    );
  }
}
