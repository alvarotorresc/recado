// The codes of the service in words, for whoever has to decide what to do about them.
import type { ProviderName } from '../providers/provider.js';
import type { AttemptResult } from './queries.js';

export const PROVIDERS: Record<ProviderName, string> = {
  fcm: 'Firebase',
  webpush: 'Web Push',
  brevo: 'Email',
};

export const STATUSES = {
  pending: 'Waiting',
  sending: 'Sending',
  sent: 'Sent',
  failed: 'Failed',
  expired: 'Expired',
  skipped: 'No destination',
} as const;

export const RESULTS: Record<NonNullable<AttemptResult>, string> = {
  sent: 'Accepted by the provider',
  retry: 'Failed, tried again later',
  permanent: 'Refused',
  misconfigured: 'Credentials refused',
  unknown: 'In doubt: the service stopped before the answer',
};

const CODES: Record<string, string> = {
  auth_rejected: 'Firebase does not accept the service account.',
  auth_unavailable: 'The Google sign-in service did not answer.',
  confirmed: 'A device confirmed before it went out.',
  content_purged: 'The text had already been erased.',
  daily_limit: 'The daily limit of emails is used up. It goes out tomorrow.',
  device_gone: 'The device was removed or changed hands.',
  endpoint_not_allowed: 'The browser belongs to a push service that is not accepted.',
  expired: 'It could not be delivered in time.',
  internal_error: 'Something failed inside the service. The log has the details.',
  invalid_message: 'Firebase does not accept the message.',
  invalid_private_key: 'The key of the service account cannot be read.',
  invalid_subscription: 'The browser gave keys that are not valid.',
  invalid_token: 'The token of the device is not valid.',
  network: 'The provider could not be reached.',
  no_credits: 'The Brevo account has no emails left.',
  not_configured: 'The project has no credentials for this provider.',
  provider_paused: 'The provider is paused after several failures.',
  quota_exceeded: 'Firebase asks to slow down.',
  replaced_by_email: 'The email took its place.',
  sender_id_mismatch: 'The device belongs to another Firebase project.',
  suppressed: 'The address bounced or complained before.',
  third_party_auth_error: 'Firebase does not accept the web credentials.',
  timeout: 'The provider took too long to answer.',
  unknown: 'Nobody knows whether it went out, three times in a row.',
  unknown_sender: 'The project has no sender with that name.',
  unregistered: 'The application was uninstalled or the browser unsubscribed.',
};

/** What a code means, or null when it adds nothing to the state. */
export function explain(code: string | null): string | null {
  if (!code || code === 'sent') return null;
  const status = /^http_(\d+)$/.exec(code)?.[1];
  if (status) return `The provider answered ${status}.`;
  return CODES[code] ?? code;
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

const moment = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'medium' });
const shortMoment = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

/** In the time zone of the process, which TZ sets. */
export const formatMoment = (date: Date | string) => moment.format(new Date(date));
export const formatShort = (date: Date | string) => shortMoment.format(new Date(date));
