// What can be read about what was sent. Texts, addresses and tokens never come out.
import type { Queryable } from './database.js';

export async function readNotification(
  db: Queryable,
  projectId: string,
  id: string,
): Promise<object | null> {
  const { rows } = await db.query<{ notification: object }>(
    `SELECT jsonb_build_object(
       'id', n.id, 'userRef', n.user_ref, 'type', n.type, 'priority', n.priority,
       'status', n.status, 'createdAt', n.created_at, 'expiresAt', n.expires_at,
       'closedAt', n.closed_at, 'fallback', n.fallback, 'fallbackAt', n.fallback_at,
       'confirmedAt', n.acked_at, 'contentPurged', n.content_encrypted IS NULL,
       'deliveries', coalesce((
         SELECT jsonb_agg(jsonb_build_object(
           'id', d.id, 'provider', d.provider, 'status', d.status, 'code', d.code,
           'providerEvent', d.provider_event, 'nextAttemptAt',
             CASE d.status WHEN 'pending' THEN d.due_at END,
           'attempts', coalesce((
             SELECT jsonb_agg(jsonb_build_object(
               'startedAt', a.started_at, 'finishedAt', a.finished_at,
               'result', a.result, 'code', a.code) ORDER BY a.id)
             FROM notify.attempts a WHERE a.delivery_id = d.id), '[]'))
           ORDER BY d.created_at, d.id)
         FROM notify.deliveries d WHERE d.notification_id = n.id), '[]')
     ) AS notification
     FROM notify.notifications n WHERE n.project_id = $1 AND n.id = $2`,
    [projectId, id],
  );
  return rows[0]?.notification ?? null;
}

/** The last seven days, day by day, and how each provider is right now. */
export async function projectStats(db: Queryable, projectId: string): Promise<object> {
  const { rows } = await db.query<{ stats: object }>(
    `SELECT jsonb_build_object(
       'days', coalesce((
         SELECT jsonb_agg(to_jsonb(s) ORDER BY s.day, s.provider, s.status) FROM (
           SELECT (created_at AT TIME ZONE 'UTC')::date AS day, provider, status,
             count(*)::int AS count
           FROM notify.deliveries
           WHERE project_id = $1 AND created_at > now() - interval '7 days' GROUP BY 1, 2, 3) s
       ), '[]'),
       'paused', coalesce((
         SELECT jsonb_agg(jsonb_build_object(
           'provider', provider, 'until', paused_until, 'reason', reason) ORDER BY provider)
         FROM notify.provider_state WHERE project_id = $1 AND paused_until > now()), '[]'),
       'emailsToday', coalesce((
         SELECT sent FROM notify.email_usage
         WHERE project_id = $1 AND day = (now() AT TIME ZONE 'UTC')::date), 0),
       'emailDailyLimit', (SELECT email_daily_limit FROM notify.projects WHERE id = $1),
       'devices', (
         SELECT count(*)::int FROM notify.devices WHERE project_id = $1 AND gone_at IS NULL
       )
     ) AS stats`,
    [projectId],
  );
  return rows[0]!.stats;
}
