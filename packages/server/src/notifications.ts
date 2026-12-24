// The life of a notification inside the database: what is created when it is asked for,
// when it falls back to email and when it is over.
//
// Every function here runs in a transaction that holds the row of the notification, taken
// before any of its deliveries. That is the only lock, so the end of a delivery, a
// confirmation and the fallback cannot cross each other.
import { randomUUID } from 'node:crypto';
import { defineJob, enqueue, fromPg } from 'recado';
import type { Vault } from './crypto.js';
import type { Queryable } from './database.js';
import {
  ttlSecondsOf,
  type EmailContent,
  type NotificationRequest,
  type PushContent,
} from './requests.js';

export type NotificationStatus = 'pending' | 'sent' | 'failed' | 'expired' | 'skipped';
export type DeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'expired' | 'skipped';

export interface Content {
  push?: PushContent | undefined;
  email?: EmailContent | undefined;
}

export const deliver = defineJob<{ deliveryId: string; turn: number }>('notify.deliver', {
  timeoutSeconds: 60,
});
export const fallBack = defineJob<{ notificationId: string }>('notify.fall-back');

export const contentContext = (notificationId: string) => `notification:${notificationId}`;

export function enqueueDelivery(
  client: Queryable,
  deliveryId: string,
  turn: number,
  runAt?: Date,
): Promise<unknown> {
  return enqueue(
    fromPg(client),
    deliver,
    { deliveryId, turn },
    { dedupeKey: `${deliveryId}:${turn}`, ...(runAt && { runAt }) },
  );
}

/** JSON with its keys in order, so that the same request always gives the same text. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
}

export type Creation =
  | { outcome: 'created' | 'existing'; id: string; status: NotificationStatus }
  | { outcome: 'conflict' };

export async function createNotification(
  client: Queryable,
  vault: Vault,
  projectId: string,
  key: string,
  request: NotificationRequest,
): Promise<Creation> {
  const id = randomUUID();
  const requestHash = vault.digest(canonicalJson(request), 'request');
  const content: Content = { push: request.push, email: request.email };

  // A request with the same key that is still being stored is waited for here.
  const inserted = await client.query(
    `INSERT INTO notify.notifications
       (id, project_id, idempotency_key, request_hash, user_ref, type, priority,
        content_encrypted, expires_at, fallback, fallback_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9),
       CASE WHEN $10::int IS NOT NULL THEN 'waiting' END, now() + make_interval(secs => $10::int))
     ON CONFLICT (project_id, idempotency_key) DO NOTHING`,
    [
      id,
      projectId,
      key,
      requestHash,
      request.userRef ?? null,
      request.type,
      request.priority ?? 'normal',
      vault.encrypt(content, contentContext(id)),
      ttlSecondsOf(request),
      request.fallback?.afterSeconds ?? null,
    ],
  );
  if (inserted.rowCount === 0) {
    const { rows } = await client.query<{
      id: string;
      status: NotificationStatus;
      same: boolean;
    }>(
      `SELECT id, status, request_hash = $3 AS same FROM notify.notifications
       WHERE project_id = $1 AND idempotency_key = $2`,
      [projectId, key, requestHash],
    );
    const existing = rows[0];
    // Erased between the two statements: rare enough to let the caller ask again.
    if (!existing) throw new Error('The notification was erased while it was being repeated.');
    return existing.same
      ? { outcome: 'existing', id: existing.id, status: existing.status }
      : { outcome: 'conflict' };
  }

  if (request.push) {
    // A browser has to show every push it gets, so data alone is not sent to Web Push.
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO notify.deliveries (notification_id, project_id, provider, device_id)
       SELECT $1, project_id, provider, id FROM notify.devices
       WHERE project_id = $2 AND user_ref = $3 AND ($4 OR provider <> 'webpush')
       RETURNING id`,
      [id, projectId, request.userRef, request.push.title !== undefined],
    );
    for (const delivery of rows) await enqueueDelivery(client, delivery.id, 1);
  }
  if (request.fallback) {
    const { rows } = await client.query<{ fallback_at: Date }>(
      'SELECT fallback_at FROM notify.notifications WHERE id = $1',
      [id],
    );
    await enqueueFallback(client, id, rows[0]!.fallback_at);
  } else if (request.email) {
    await addEmail(client, id, projectId);
  }
  return { outcome: 'created', id, status: await settle(client, id) };
}

export function enqueueFallback(
  client: Queryable,
  notificationId: string,
  runAt?: Date,
): Promise<unknown> {
  return enqueue(
    fromPg(client),
    fallBack,
    { notificationId },
    { dedupeKey: notificationId, ...(runAt && { runAt }) },
  );
}

async function addEmail(client: Queryable, notificationId: string, projectId: string) {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO notify.deliveries (notification_id, project_id, provider)
     VALUES ($1, $2, 'brevo') RETURNING id`,
    [notificationId, projectId],
  );
  await enqueueDelivery(client, rows[0]!.id, 1);
}

/**
 * Draws the conclusions of whatever just happened to a notification: sends the email that
 * was held back if no device can confirm any more, and closes it once nothing is left.
 */
export async function settle(client: Queryable, id: string): Promise<NotificationStatus> {
  const { rows } = await client.query<{
    project_id: string;
    status: NotificationStatus;
    fallback: string | null;
  }>('SELECT project_id, status, fallback FROM notify.notifications WHERE id = $1 FOR UPDATE', [
    id,
  ]);
  const notification = rows[0];
  if (!notification) return 'skipped';
  if (notification.status !== 'pending') return notification.status;

  const deliveries = await client.query<{ status: DeliveryStatus }>(
    'SELECT status FROM notify.deliveries WHERE notification_id = $1',
    [id],
  );
  const has = (...statuses: DeliveryStatus[]) =>
    deliveries.rows.some(({ status }) => statuses.includes(status));

  if (notification.fallback === 'waiting') {
    if (!has('pending', 'sending', 'sent')) await sendFallback(client, id, notification.project_id);
    return 'pending';
  }
  if (has('pending', 'sending')) return 'pending';

  const status = (['sent', 'expired', 'failed'] as const).find((one) => has(one)) ?? 'skipped';
  await client.query(
    'UPDATE notify.notifications SET status = $2, closed_at = now() WHERE id = $1',
    [id, status],
  );
  return status;
}

/** Only for a notification that is locked and whose fallback is waiting. */
async function sendFallback(client: Queryable, id: string, projectId: string): Promise<void> {
  await client.query(`UPDATE notify.notifications SET fallback = 'sent' WHERE id = $1`, [id]);
  // A push that has not left yet would arrive after the email.
  await client.query(
    `UPDATE notify.deliveries SET status = 'expired', code = 'replaced_by_email', closed_at = now()
     WHERE notification_id = $1 AND status = 'pending'`,
    [id],
  );
  await addEmail(client, id, projectId);
}

/** Nobody confirmed in time. Does nothing if somebody did, or if the email has gone already. */
export async function fallBackIfWaiting(client: Queryable, id: string): Promise<void> {
  const { rows } = await client.query<{ project_id: string }>(
    `SELECT project_id FROM notify.notifications
     WHERE id = $1 AND fallback = 'waiting' AND fallback_at <= now() FOR UPDATE`,
    [id],
  );
  if (rows[0]) await sendFallback(client, id, rows[0].project_id);
}

/** A device confirmed that it got the push. */
export async function acknowledge(client: Queryable, id: string): Promise<void> {
  const { rowCount } = await client.query(
    `UPDATE notify.notifications
     SET acked_at = now(), fallback = CASE fallback WHEN 'waiting' THEN 'cancelled' ELSE fallback END
     WHERE id = $1 AND acked_at IS NULL`,
    [id],
  );
  if (rowCount) await settle(client, id);
}

/**
 * Tries the failed deliveries of a notification again, with as much time as it had at first.
 * If the email took the place of the pushes, only the email.
 */
export async function resend(
  client: Queryable,
  projectId: string,
  id: string,
): Promise<'resent' | 'not_found' | 'not_failed' | 'purged'> {
  const { rows } = await client.query<{
    status: NotificationStatus;
    purged: boolean;
    fallback: string | null;
  }>(
    `SELECT status, content_encrypted IS NULL AS purged, fallback FROM notify.notifications
     WHERE project_id = $1 AND id = $2 FOR UPDATE`,
    [projectId, id],
  );
  const notification = rows[0];
  if (!notification) return 'not_found';
  if (notification.status !== 'failed' && notification.status !== 'expired') return 'not_failed';
  if (notification.purged) return 'purged';

  await client.query(
    `UPDATE notify.notifications
     SET status = 'pending', closed_at = NULL, expires_at = now() + (expires_at - created_at)
     WHERE id = $1`,
    [id],
  );
  const reopened = await client.query<{ id: string; turn: number }>(
    `UPDATE notify.deliveries
     SET status = 'pending', closed_at = NULL, turn = turn + 1, retries = 0, due_at = now(), code = NULL
     WHERE notification_id = $1 AND status IN ('failed', 'expired') AND ($2 OR provider = 'brevo')
     RETURNING id, turn`,
    [id, notification.fallback !== 'sent'],
  );
  for (const delivery of reopened.rows) await enqueueDelivery(client, delivery.id, delivery.turn);
  await settle(client, id);
  return 'resent';
}
