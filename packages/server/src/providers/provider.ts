import type { EmailContent, PushContent, Subscription } from '../requests.js';

export type ProviderName = 'fcm' | 'webpush' | 'brevo';

export interface Outcome {
  /**
   * - `retry`: it may work later.
   * - `permanent`: this message to this destination never will.
   * - `misconfigured`: nothing will work for this project until somebody fixes it.
   */
  result: 'sent' | 'retry' | 'permanent' | 'misconfigured';
  /** Short and stable. Never the text of the provider, which may contain an address. */
  code: string;
  messageId?: string;
  retryAfterSeconds?: number;
  /** The device no longer exists and has to be forgotten. */
  gone?: boolean;
  /** The credentials of the project may be the cause, or only this destination. */
  credentialsRefused?: boolean;
}

export interface PushMessage {
  content: PushContent;
  urgent: boolean;
  /** Seconds the provider may keep it while the device is not reachable. */
  ttlSeconds: number;
  /** Present when the device has to confirm that the message arrived. */
  ackToken: string | null;
}

export interface FcmTarget {
  token: string;
  platform: 'android' | 'web';
}

export interface EmailMessage {
  content: EmailContent;
  deliveryId: string;
}

export interface Providers {
  fcm: (config: unknown, to: FcmTarget, message: PushMessage, signal: AbortSignal) => Send;
  webpush: (config: unknown, to: Subscription, message: PushMessage, signal: AbortSignal) => Send;
  brevo: (config: unknown, message: EmailMessage, signal: AbortSignal) => Send;
}
type Send = Promise<Outcome>;

const REQUEST_TIMEOUT_MS = 10_000;

export type Reply = { response: Response; body: unknown };

/**
 * A request to a provider. It resolves with an outcome when there is no answer, and rejects
 * only if `signal` is aborted, as then nobody can say whether the message went out.
 */
export async function call(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Reply | Outcome> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout]),
    });
    const text = await response.text();
    return { response, body: parseJson(text) };
  } catch (error) {
    if (signal.aborted) throw error;
    return { result: 'retry', code: timeout.aborted ? 'timeout' : 'network' };
  }
}

export function isOutcome(value: Reply | Outcome): value is Outcome {
  return 'result' in value;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Both forms of Retry-After, in seconds. */
export function retryAfter(response: Response): { retryAfterSeconds?: number } {
  const value = response.headers.get('retry-after');
  if (!value) return {};
  const seconds = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000;
  return seconds > 0 ? { retryAfterSeconds: Math.min(Math.ceil(seconds), 86_400) } : {};
}
