// What the panel shows. It is for whoever runs the service, so it sees every project, but
// it does not show texts or addresses either.
import type { Queryable } from '../database.js';
import type { DeliveryStatus, NotificationStatus } from '../notifications.js';
import type { ProviderName } from '../providers/provider.js';

export const PAGE_SIZE = 50;
const RECENT_DAYS = 7;

export type AttemptResult = 'sent' | 'retry' | 'permanent' | 'misconfigured' | 'unknown' | null;

export interface DeliverySummary {
  id: string;
  provider: ProviderName;
  status: DeliveryStatus;
  code: string | null;
  attempts: AttemptResult[];
}

export interface NotificationSummary {
  id: string;
  project: string;
  type: string;
  userRef: string | null;
  status: NotificationStatus;
  /** The email is held back until a device confirms or the time runs out. */
  unconfirmed: boolean;
  createdAt: Date;
  /** Position in the list, for the next page. */
  cursor: string;
  deliveries: DeliverySummary[];
}

export interface Filters {
  project?: string | undefined;
  status?: string | undefined;
  type?: string | undefined;
  before?: string | undefined;
}

const DELIVERIES = `coalesce((
  SELECT jsonb_agg(jsonb_build_object(
    'id', d.id, 'provider', d.provider, 'status', d.status, 'code', d.code,
    'attempts', coalesce((
      SELECT jsonb_agg(a.result ORDER BY a.id) FROM notify.attempts a WHERE a.delivery_id = d.id
    ), '[]')) ORDER BY d.created_at, d.id)
  FROM notify.deliveries d WHERE d.notification_id = n.id), '[]')`;

export async function listNotifications(
  db: Queryable,
  { project, status, type, before }: Filters,
): Promise<NotificationSummary[]> {
  const [moment = null, id = null] = before?.split('_') ?? [];
  const { rows } = await db.query<NotificationSummary>(
    `SELECT n.id, p.slug AS project, n.type, n.user_ref AS "userRef", n.status,
       n.fallback IS NOT DISTINCT FROM 'waiting' AS unconfirmed, n.created_at AS "createdAt",
       (extract(epoch FROM n.created_at) * 1000000)::bigint || '_' || n.id AS cursor,
       ${DELIVERIES} AS deliveries
     FROM notify.notifications n JOIN notify.projects p ON p.id = n.project_id
     WHERE ($1::text IS NULL OR p.slug = $1)
       AND ($2::text IS NULL OR n.status = ANY(string_to_array($2, ',')))
       AND ($3::text IS NULL OR n.type = $3)
       AND ($4::bigint IS NULL OR (n.created_at, n.id) <
         (timestamptz 'epoch' + $4::bigint * interval '1 microsecond', $5::uuid))
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT ${PAGE_SIZE + 1}`,
    [project ?? null, status ?? null, type ?? null, moment, id],
  );
  return rows;
}

export interface Overview {
  projects: string[];
  /** Notifications of the last days that did not reach anybody. */
  failed: number;
  paused: { project: string; provider: ProviderName; until: Date; reason: string }[];
  emails: { project: string; sent: number; limit: number }[];
}

export async function readOverview(db: Queryable, project?: string): Promise<Overview> {
  const only = [project ?? null];
  const projects = await db.query<{ slug: string }>(
    'SELECT slug FROM notify.projects ORDER BY slug',
  );
  const failed = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM notify.notifications n JOIN notify.projects p ON p.id = n.project_id
     WHERE n.status IN ('failed', 'expired')
       AND n.created_at > now() - interval '${RECENT_DAYS} days'
       AND ($1::text IS NULL OR p.slug = $1)`,
    only,
  );
  const paused = await db.query<Overview['paused'][number]>(
    `SELECT p.slug AS project, s.provider, s.paused_until AS until, s.reason
     FROM notify.provider_state s JOIN notify.projects p ON p.id = s.project_id
     WHERE s.paused_until > now() AND ($1::text IS NULL OR p.slug = $1)
     ORDER BY p.slug, s.provider`,
    only,
  );
  const emails = await db.query<Overview['emails'][number]>(
    `SELECT p.slug AS project, u.sent, p.email_daily_limit AS limit
     FROM notify.email_usage u JOIN notify.projects p ON p.id = u.project_id
     WHERE u.sent > 0 AND u.day = (now() AT TIME ZONE 'UTC')::date AND ($1::text IS NULL OR p.slug = $1)
     ORDER BY p.slug`,
    only,
  );
  return {
    projects: projects.rows.map(({ slug }) => slug),
    failed: failed.rows[0]!.count,
    paused: paused.rows,
    emails: emails.rows,
  };
}

export interface NotificationPage {
  id: string;
  projectId: string;
  project: string;
  type: string;
  userRef: string | null;
  priority: string;
  status: NotificationStatus;
  createdAt: Date;
  expiresAt: Date;
  closedAt: Date | null;
  fallback: 'waiting' | 'sent' | 'cancelled' | null;
  fallbackAt: Date | null;
  confirmedAt: Date | null;
  purged: boolean;
  deliveries: {
    id: string;
    provider: ProviderName;
    status: DeliveryStatus;
    code: string | null;
    providerEvent: string | null;
    dueAt: string;
    attempts: {
      startedAt: string;
      finishedAt: string | null;
      result: AttemptResult;
      code: string | null;
    }[];
  }[];
}

export async function readPage(db: Queryable, id: string): Promise<NotificationPage | null> {
  const { rows } = await db.query<NotificationPage>(
    `SELECT n.id, n.project_id AS "projectId", p.slug AS project, n.type,
       n.user_ref AS "userRef", n.priority, n.status, n.created_at AS "createdAt",
       n.expires_at AS "expiresAt", n.closed_at AS "closedAt", n.fallback,
       n.fallback_at AS "fallbackAt", n.acked_at AS "confirmedAt",
       n.content_encrypted IS NULL AS purged,
       coalesce((
         SELECT jsonb_agg(jsonb_build_object(
           'id', d.id, 'provider', d.provider, 'status', d.status, 'code', d.code,
           'providerEvent', d.provider_event, 'dueAt', d.due_at,
           'attempts', coalesce((
             SELECT jsonb_agg(jsonb_build_object(
               'startedAt', a.started_at, 'finishedAt', a.finished_at,
               'result', a.result, 'code', a.code) ORDER BY a.id)
             FROM notify.attempts a WHERE a.delivery_id = d.id), '[]'))
           ORDER BY d.created_at, d.id)
         FROM notify.deliveries d WHERE d.notification_id = n.id), '[]') AS deliveries
     FROM notify.notifications n JOIN notify.projects p ON p.id = n.project_id
     WHERE n.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}
