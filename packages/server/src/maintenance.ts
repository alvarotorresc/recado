// Erases what is no longer needed and rescues what was left without a job.
import { defineJob } from 'recado';
import type { Queryable } from './database.js';
import { enqueueDelivery, enqueueFallback } from './notifications.js';

export const clean = defineJob('notify.clean', { timeoutSeconds: 600 });
export const rescue = defineJob('notify.rescue');

const BATCH = 1000;

export async function eraseOld(db: Queryable): Promise<void> {
  const batches = [
    `UPDATE notify.notifications SET content_encrypted = NULL WHERE id IN (
       SELECT n.id FROM notify.notifications n JOIN notify.projects p ON p.id = n.project_id
       WHERE n.content_encrypted IS NOT NULL
         AND n.closed_at < now() - make_interval(hours => p.content_hours)
       LIMIT ${BATCH} FOR UPDATE OF n SKIP LOCKED)`,
    `DELETE FROM notify.notifications WHERE id IN (
       SELECT n.id FROM notify.notifications n JOIN notify.projects p ON p.id = n.project_id
       WHERE n.closed_at < now() - make_interval(days => p.history_days)
       LIMIT ${BATCH} FOR UPDATE OF n SKIP LOCKED)`,
  ];
  for (const sql of batches) {
    while (((await db.query(sql)).rowCount ?? 0) === BATCH);
  }
  await db.query(
    `DELETE FROM notify.devices d USING notify.projects p
     WHERE p.id = d.project_id AND d.last_seen_at < now() - make_interval(days => p.device_days)`,
  );
  await db.query(
    `DELETE FROM notify.suppressions s USING notify.projects p
     WHERE p.id = s.project_id AND s.created_at < now() - make_interval(days => p.history_days)`,
  );
  await db.query(`DELETE FROM notify.email_usage WHERE day < current_date - 40`);
}

/**
 * A job that failed for good, because the database was away for hours, leaves its delivery
 * open with nobody in charge. The job is created again; if one is still there, the queue
 * refuses the second.
 */
export async function rescueOpen(client: Queryable): Promise<void> {
  const { rows: deliveries } = await client.query<{ id: string; turn: number }>(
    `SELECT id, turn FROM notify.deliveries
     WHERE closed_at IS NULL AND due_at < now() - interval '10 minutes'
     ORDER BY due_at LIMIT ${BATCH}`,
  );
  for (const { id, turn } of deliveries) await enqueueDelivery(client, id, turn);
  const { rows: waiting } = await client.query<{ id: string }>(
    `SELECT id FROM notify.notifications
     WHERE fallback = 'waiting' AND fallback_at < now() - interval '2 minutes'
     ORDER BY fallback_at LIMIT ${BATCH}`,
  );
  for (const { id } of waiting) await enqueueFallback(client, id);
}
