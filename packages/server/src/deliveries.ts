// One message to one destination, from the queue to the provider.
//
// The attempt is written down before calling the provider and closed after. If the process
// dies in between, the next run finds an open attempt: the message may or may not have gone
// out, no provider can tell, and it is sent again. A repeated notification is a nuisance; a
// lost one can matter.
import type pg from 'pg';
import type { Logger } from 'recado';
import type { Vault } from './crypto.js';
import { transaction, type Queryable } from './database.js';
import { contentContext, enqueueDelivery, settle, type Content } from './notifications.js';
import type { FcmTarget, Outcome, ProviderName, Providers } from './providers/provider.js';
import type { Priority, Subscription } from './requests.js';

/** Times a message is repeated without knowing whether the previous one went out. */
const MAX_UNKNOWN = 3;
const FIRST_RETRY_SECONDS = 10;
const MAX_RETRY_SECONDS = 3600;

/** Consecutive failures after which a provider is left alone for a while. */
const FAILURES_TO_PAUSE = 5;
const FIRST_PAUSE_SECONDS = 60;
const MAX_PAUSE_SECONDS = 900;
const MISCONFIGURED_PAUSE_SECONDS = 900;
const NOT_CONFIGURED_WAIT_SECONDS = 300;
/** Share of the daily emails that ordinary notifications may use. The rest is kept. */
const NORMAL_EMAIL_SHARE = 0.8;

const RECORD_ATTEMPTS = 5;
const RECORD_PAUSE_MS = 300;

export interface DeliveryContext {
  pool: pg.Pool;
  vault: Vault;
  providers: Providers;
  logger: Logger;
}

interface Claim {
  deliveryId: string;
  notificationId: string;
  projectId: string;
  provider: ProviderName;
  attemptId: string;
  turn: number;
  retries: number;
  deviceId: string | null;
  send: (signal: AbortSignal) => Promise<Outcome>;
}

interface Row {
  id: string;
  notification_id: string;
  project_id: string;
  provider: ProviderName;
  device_id: string | null;
  status: string;
  turn: number;
  retries: number;
  user_ref: string | null;
  priority: Priority;
  content_encrypted: Buffer | null;
  fallback: string | null;
  fallback_unless: string | null;
  expired: boolean;
  /** Seconds a push may wait for its device. */
  ttl: number;
  email_daily_limit: number;
}

export async function runDelivery(
  context: DeliveryContext,
  { deliveryId, turn }: { deliveryId: string; turn: number },
  signal: AbortSignal,
): Promise<void> {
  const { pool, logger } = context;
  const claim = await transaction(pool, (client) => begin(context, client, deliveryId, turn));
  if (!claim) return;

  let outcome: Outcome;
  try {
    outcome = await claim.send(signal);
  } catch (error) {
    // Told to stop with the request on its way: the attempt stays open.
    if (signal.aborted) throw error;
    logger.error('A provider adapter threw.', { deliveryId, provider: claim.provider, error });
    outcome = { result: 'retry', code: 'internal_error' };
  }
  await record(context, claim, outcome);
}

/** The message is out by now, so a passing fault of the database should not repeat it. */
async function record(context: DeliveryContext, claim: Claim, outcome: Outcome): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await transaction(context.pool, (client) => finish(context, client, claim, outcome));
      return;
    } catch (error) {
      if (attempt === RECORD_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, RECORD_PAUSE_MS * attempt));
    }
  }
}

async function begin(
  context: DeliveryContext,
  client: Queryable,
  deliveryId: string,
  turn: number,
): Promise<Claim | null> {
  // The notification first: it is the lock.
  await client.query(
    `SELECT 1 FROM notify.notifications
     WHERE id = (SELECT notification_id FROM notify.deliveries WHERE id = $1) FOR UPDATE`,
    [deliveryId],
  );
  const { rows } = await client.query<Row>(
    `SELECT d.id, d.notification_id, d.project_id, d.provider, d.device_id, d.status, d.turn,
       d.retries, n.user_ref, n.priority, n.content_encrypted, n.fallback, n.fallback_unless,
       n.expires_at <= now() AS expired,
       greatest(1, floor(extract(epoch FROM
         least(n.expires_at, CASE WHEN n.fallback = 'waiting' AND n.fallback_unless = 'confirmed'
           THEN n.fallback_at END) - now())))::int AS ttl,
       p.email_daily_limit
     FROM notify.deliveries d
     JOIN notify.notifications n ON n.id = d.notification_id
     JOIN notify.projects p ON p.id = d.project_id
     WHERE d.id = $1`,
    [deliveryId],
  );
  const row = rows[0];
  if (row?.turn !== turn || !['pending', 'sending'].includes(row.status)) return null;

  const close = async (status: 'failed' | 'expired', code: string) => {
    await closeDelivery(client, row.id, status, code);
    await settle(client, row.notification_id);
    return null;
  };

  if (row.status === 'sending') {
    const { rows: unknown } = await client.query<{ count: number }>(
      `WITH closed AS (
         UPDATE notify.attempts SET result = 'unknown', finished_at = now()
         WHERE delivery_id = $1 AND result IS NULL RETURNING 1
       )
       SELECT (SELECT count(*) FROM closed)::int + count(*)::int AS count
       FROM notify.attempts WHERE delivery_id = $1 AND result = 'unknown'`,
      [row.id],
    );
    if (unknown[0]!.count >= MAX_UNKNOWN) return close('failed', 'unknown');
  }
  if (row.expired) return close('expired', 'expired');
  if (row.fallback === 'sent' && row.provider !== 'brevo') {
    return close('expired', 'replaced_by_email');
  }
  if (!row.content_encrypted) return close('failed', 'content_purged');

  const credentials = await client.query<{ config_encrypted: Buffer }>(
    'SELECT config_encrypted FROM notify.credentials WHERE project_id = $1 AND provider = $2',
    [row.project_id, row.provider],
  );
  if (!credentials.rows[0]) {
    context.logger.error('A provider has no credentials.', {
      projectId: row.project_id,
      provider: row.provider,
    });
    await postpone(client, row, 'not_configured', NOT_CONFIGURED_WAIT_SECONDS);
    return null;
  }
  const config = context.vault.decrypt<unknown>(
    credentials.rows[0].config_encrypted,
    credentialContext(row.project_id, row.provider),
  );
  const content = context.vault.decrypt<Content>(
    row.content_encrypted,
    contentContext(row.notification_id),
  );

  // Everything that can end the delivery for good comes before what only delays it.
  let send: Claim['send'];
  if (row.provider === 'brevo') {
    const email = content.email!;
    const suppressed = await client.query(
      'SELECT 1 FROM notify.suppressions WHERE project_id = $1 AND email_hash = $2',
      [row.project_id, emailHash(context.vault, email.to)],
    );
    if (suppressed.rowCount) return close('failed', 'suppressed');
    send = (signal) =>
      context.providers.brevo(config, { content: email, deliveryId: row.id }, signal);
  } else {
    // The device may be somebody else's by now: the same phone with another account.
    const { rows: devices } = await client.query<{ target_encrypted: Buffer }>(
      `SELECT target_encrypted FROM notify.devices
       WHERE id = $1 AND project_id = $2 AND user_ref = $3 AND gone_at IS NULL`,
      [row.device_id, row.project_id, row.user_ref],
    );
    if (!devices[0]) return close('failed', 'device_gone');
    const target = context.vault.decrypt<unknown>(
      devices[0].target_encrypted,
      deviceContext(row.project_id),
    );
    const message = {
      content: content.push!,
      urgent: row.priority === 'urgent',
      ttlSeconds: row.ttl,
      ackToken:
        row.fallback_unless !== 'confirmed' ? null : context.vault.ackToken(row.notification_id),
    };
    const { provider } = row;
    send = (signal) =>
      provider === 'fcm'
        ? context.providers.fcm(config, target as FcmTarget, message, signal)
        : context.providers.webpush(config, target as Subscription, message, signal);
  }

  const { rows: paused } = await client.query<{ seconds: number }>(
    `SELECT extract(epoch FROM paused_until - now())::float8 AS seconds FROM notify.provider_state
     WHERE project_id = $1 AND provider = $2 AND paused_until > now()`,
    [row.project_id, row.provider],
  );
  if (paused[0]) {
    // Spread out, so that they do not all come back at the same instant.
    await postpone(client, row, 'provider_paused', paused[0].seconds + Math.random() * 10);
    return null;
  }
  if (row.provider === 'brevo' && !(await takeEmail(client, row))) {
    await postpone(client, row, 'daily_limit', secondsToTomorrow() + Math.random() * 300);
    return null;
  }

  const { rows: attempts } = await client.query<{ id: string }>(
    `WITH delivery AS (
       UPDATE notify.deliveries SET status = 'sending' WHERE id = $1 RETURNING id
     )
     INSERT INTO notify.attempts (delivery_id) SELECT id FROM delivery RETURNING id::text`,
    [row.id],
  );
  return {
    deliveryId: row.id,
    notificationId: row.notification_id,
    projectId: row.project_id,
    provider: row.provider,
    attemptId: attempts[0]!.id,
    turn: row.turn,
    retries: row.retries,
    deviceId: row.device_id,
    send,
  };
}

async function finish(
  { logger }: DeliveryContext,
  client: Queryable,
  claim: Claim,
  answer: Outcome,
): Promise<void> {
  await client.query('SELECT 1 FROM notify.notifications WHERE id = $1 FOR UPDATE', [
    claim.notificationId,
  ]);
  const outcome = await judge(client, claim, answer);
  const { rows } = await client.query<{ started_at: Date }>(
    `UPDATE notify.attempts SET result = $2, code = $3, finished_at = now()
     WHERE id = $1 AND result IS NULL RETURNING started_at`,
    [claim.attemptId, outcome.result, outcome.code],
  );
  // Erased meanwhile, or given up as unknown by another run, which is the one in charge now.
  if (!rows[0]) return;
  const about = {
    deliveryId: claim.deliveryId,
    projectId: claim.projectId,
    provider: claim.provider,
    code: outcome.code,
  };
  const row = { id: claim.deliveryId, turn: claim.turn };

  if (claim.provider === 'brevo' && outcome.result !== 'sent') {
    await client.query(
      `UPDATE notify.email_usage SET sent = sent - 1
       WHERE project_id = $1 AND day = ($2::timestamptz AT TIME ZONE 'UTC')::date AND sent > 0`,
      [claim.projectId, rows[0].started_at],
    );
  }

  switch (outcome.result) {
    case 'sent':
      await closeDelivery(client, claim.deliveryId, 'sent', outcome.code, outcome.messageId);
      await client.query(
        `UPDATE notify.provider_state SET failures = 0, paused_until = NULL, reason = NULL
         WHERE project_id = $1 AND provider = $2 AND failures > 0`,
        [claim.projectId, claim.provider],
      );
      break;
    case 'permanent':
      logger.warn('A delivery failed.', about);
      await closeDelivery(client, claim.deliveryId, 'failed', outcome.code);
      if (outcome.gone) {
        // Unless the device registered again while the message was on its way.
        await client.query(
          `UPDATE notify.devices SET gone_at = now(), target_encrypted = NULL
           WHERE id = $1 AND last_seen_at <= $2`,
          [claim.deviceId, rows[0].started_at],
        );
      }
      break;
    case 'retry': {
      // Each browser has its own push service, chosen by whoever registered it. One that
      // fails says nothing about the others.
      if (claim.provider !== 'webpush') await countFailure(client, claim, outcome.code);
      const longest = Math.min(FIRST_RETRY_SECONDS * 2 ** claim.retries, MAX_RETRY_SECONDS);
      const wait = Math.max(outcome.retryAfterSeconds ?? 0, longest * (0.5 + Math.random() * 0.5));
      await client.query('UPDATE notify.deliveries SET retries = retries + 1 WHERE id = $1', [
        claim.deliveryId,
      ]);
      await postpone(client, row, outcome.code, wait);
      break;
    }
    case 'misconfigured':
      logger.error('A provider rejects the credentials of a project.', about);
      await pause(client, claim, outcome.code, MISCONFIGURED_PAUSE_SECONDS);
      await postpone(client, row, outcome.code, MISCONFIGURED_PAUSE_SECONDS);
      break;
  }
  await settle(client, claim.notificationId);
}

/**
 * A push service refuses the credentials both when they are wrong and when one subscription
 * was made with older ones. If they have worked since they were stored, it is the second.
 */
async function judge(client: Queryable, claim: Claim, outcome: Outcome): Promise<Outcome> {
  if (!outcome.credentialsRefused) return outcome;
  const { rowCount } = await client.query(
    `SELECT 1 FROM notify.deliveries d JOIN notify.credentials c USING (project_id, provider)
     WHERE d.project_id = $1 AND d.provider = $2 AND d.status = 'sent'
       AND d.closed_at > c.updated_at LIMIT 1`,
    [claim.projectId, claim.provider],
  );
  return rowCount ? outcome : { ...outcome, result: 'misconfigured' };
}

async function closeDelivery(
  client: Queryable,
  id: string,
  status: 'sent' | 'failed' | 'expired',
  code: string,
  messageId: string | null = null,
): Promise<void> {
  await client.query(
    `UPDATE notify.deliveries
     SET status = $2, code = $3, provider_message_id = $4, closed_at = now() WHERE id = $1`,
    [id, status, code, messageId],
  );
}

/** Gives the delivery another turn, never later than the moment it expires. */
async function postpone(
  client: Queryable,
  { id, turn }: { id: string; turn: number },
  code: string,
  seconds: number,
): Promise<void> {
  const { rows } = await client.query<{ due_at: Date }>(
    `UPDATE notify.deliveries d
     SET status = 'pending', turn = d.turn + 1, code = $2,
       due_at = least(now() + make_interval(secs => $3), n.expires_at)
     FROM notify.notifications n
     WHERE d.id = $1 AND n.id = d.notification_id
     RETURNING d.due_at`,
    [id, code, seconds],
  );
  if (rows[0]) await enqueueDelivery(client, id, turn + 1, rows[0].due_at);
}

async function countFailure(client: Queryable, claim: Claim, code: string): Promise<void> {
  // Once paused, the messages that were already on their way say nothing new.
  const { rows } = await client.query<{ failures: number }>(
    `INSERT INTO notify.provider_state AS s (project_id, provider, failures) VALUES ($1, $2, 1)
     ON CONFLICT (project_id, provider) DO UPDATE SET failures = s.failures + 1
       WHERE s.paused_until IS NULL OR s.paused_until <= now()
     RETURNING failures`,
    [claim.projectId, claim.provider],
  );
  if (!rows[0]) return;
  const extra = rows[0].failures - FAILURES_TO_PAUSE;
  if (extra >= 0) {
    const seconds = Math.min(FIRST_PAUSE_SECONDS * 2 ** Math.min(extra, 10), MAX_PAUSE_SECONDS);
    await pause(client, claim, code, seconds);
  }
}

async function pause(
  client: Queryable,
  { projectId, provider }: Claim,
  reason: string,
  seconds: number,
): Promise<void> {
  // failures is left above zero so that the next success clears the pause.
  await client.query(
    `INSERT INTO notify.provider_state AS s (project_id, provider, failures, paused_until, reason)
     VALUES ($1, $2, 1, now() + make_interval(secs => $4), $3)
     ON CONFLICT (project_id, provider) DO UPDATE SET failures = greatest(s.failures, 1),
       paused_until = greatest(s.paused_until, EXCLUDED.paused_until), reason = EXCLUDED.reason`,
    [projectId, provider, reason, seconds],
  );
}

/** Counts one email against the day. False when the share of this priority is used up. */
async function takeEmail(client: Queryable, row: Row): Promise<boolean> {
  const share = row.priority === 'normal' ? NORMAL_EMAIL_SHARE : 1;
  const limit = Math.floor(row.email_daily_limit * share);
  if (limit === 0) return false;
  const { rowCount } = await client.query(
    `INSERT INTO notify.email_usage AS u (project_id, day, sent)
     VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (project_id, day) DO UPDATE SET sent = u.sent + 1 WHERE u.sent < $2`,
    [row.project_id, limit],
  );
  return rowCount === 1;
}

function secondsToTomorrow(): number {
  const day = 86_400_000;
  return (day - (Date.now() % day)) / 1000;
}

export const credentialContext = (projectId: string, provider: string) =>
  `credential:${projectId}:${provider}`;
export const deviceContext = (projectId: string) => `device:${projectId}`;
export const emailHash = (vault: Vault, email: string) =>
  vault.digest(email.trim().toLowerCase(), 'email');
