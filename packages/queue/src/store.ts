// Every SQL statement that reads or moves a job. Each operation is one statement, so it is
// safe behind a transaction pooler, and every timestamp comes from the database clock.
import type { SqlExecutor } from './executor.js';
import type { ClaimedJob, JobRecord, JobRef, JobState } from './types.js';

const MAX_ERROR_CHARACTERS = 2000;
const MAX_ID = 9_223_372_036_854_775_807n;
const LEASE_EXPIRED_ERROR = 'The lease expired before the job reported a result.';

/** Assignments every job gets when it stops running. */
const CLEAR_LEASE = `
  lock_token = NULL,
  locked_by = NULL,
  locked_until = NULL,
  updated_at = now()`;

/** A running job is only changed by whoever holds its current token. */
const HELD_JOB = `id = $1::text::bigint AND state = 'running' AND lock_token = $2::text::uuid`;

/**
 * The single rule for a running job that did not complete: back to pending while it has
 * attempts left, otherwise failed. The arguments are SQL expressions, never values.
 */
function giveBack({ error, runAt = 'now()', permanent = 'false' }: GiveBack): string {
  const retry = `jobs.attempts < jobs.max_attempts AND NOT (${permanent})`;
  return `
    state = CASE WHEN ${retry} THEN 'pending' ELSE 'failed' END,
    run_at = CASE WHEN ${retry} THEN ${runAt} ELSE jobs.run_at END,
    finished_at = CASE WHEN ${retry} THEN NULL ELSE now() END,
    last_error = ${error},
    ${CLEAR_LEASE}`;
}

interface GiveBack {
  error: string;
  runAt?: string;
  permanent?: string;
}

// The locking query must run exactly once, hence its own materialized CTE. Written as a
// subquery of the UPDATE, a nested loop may run it again for every row it compares and take
// more jobs than the limit.
const CLAIM_SQL = `
  WITH due AS MATERIALIZED (
    SELECT id FROM queue.jobs
    WHERE state = 'pending' AND run_at <= now() AND name = ANY($1::text[])
    ORDER BY run_at, id
    LIMIT $2::int
    FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE queue.jobs AS jobs
    SET state = 'running',
      attempts = jobs.attempts + 1,
      lock_token = gen_random_uuid(),
      locked_by = $3::text,
      locked_until = now() + make_interval(secs => $4::float8),
      updated_at = now()
    FROM due
    WHERE jobs.id = due.id
    RETURNING jobs.*
  )
  SELECT id::text AS id, name, payload, attempts, max_attempts AS "maxAttempts",
    lock_token::text AS "lockToken", run_at AS "runAt", created_at AS "createdAt", slot
  FROM claimed
  ORDER BY claimed.run_at, claimed.id`;

const COMPLETE_SQL = `
  UPDATE queue.jobs
  SET state = 'completed', finished_at = now(), ${CLEAR_LEASE}
  WHERE ${HELD_JOB}
  RETURNING id::text AS id`;

const FAIL_SQL = `
  UPDATE queue.jobs AS jobs
  SET ${giveBack({
    error: '$3::text',
    runAt: 'now() + make_interval(secs => $4::float8)',
    permanent: '$4::float8 IS NULL',
  })}
  WHERE ${HELD_JOB}
  RETURNING state`;

const RELEASE_SQL = `
  UPDATE queue.jobs AS jobs
  SET ${giveBack({ error: '$3::text' })}
  WHERE ${HELD_JOB}
  RETURNING state`;

const RENEW_SQL = `
  UPDATE queue.jobs
  SET locked_until = now() + make_interval(secs => $3::float8), updated_at = now()
  WHERE ${HELD_JOB}
  RETURNING id::text AS id`;

// SKIP LOCKED lets several instances run maintenance at once without queuing on each other.
const REAP_SQL = `
  WITH expired AS MATERIALIZED (
    SELECT id FROM queue.jobs
    WHERE state = 'running' AND locked_until < now()
    ORDER BY locked_until, id
    LIMIT $1::int
    FOR UPDATE SKIP LOCKED
  )
  UPDATE queue.jobs AS jobs
  SET ${giveBack({ error: '$2::text' })}
  FROM expired
  WHERE jobs.id = expired.id
  RETURNING jobs.id::text AS id, jobs.name, jobs.state`;

const PURGE_SQL = `
  WITH old AS MATERIALIZED (
    SELECT id FROM queue.jobs
    WHERE state IN ('completed', 'failed')
      AND finished_at < now() - make_interval(secs => 86400 *
        CASE state WHEN 'completed' THEN $1::float8 ELSE $2::float8 END)
    ORDER BY finished_at, id
    LIMIT $3::int
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM queue.jobs AS jobs
  USING old
  WHERE jobs.id = old.id
  RETURNING jobs.id::text AS id`;

const UNHANDLED_SQL = `
  SELECT name, count(*)::int AS count, min(run_at) AS "oldestRunAt"
  FROM queue.jobs
  WHERE state = 'pending'
    AND run_at < now() - make_interval(secs => $2::float8)
    AND NOT name = ANY($1::text[])
  GROUP BY name
  ORDER BY name`;

const GET_SQL = `
  SELECT id::text AS id, name, payload, state, attempts, max_attempts AS "maxAttempts",
    run_at AS "runAt", last_error AS "lastError", created_at AS "createdAt",
    finished_at AS "finishedAt", slot
  FROM queue.jobs
  WHERE id = $1::text::bigint`;

const STATS_SQL = `
  SELECT name, state, count(*)::int AS count, min(run_at) AS "oldestRunAt"
  FROM queue.jobs
  GROUP BY name, state
  ORDER BY name, state`;

// The key check answers the ordinary "key already in use" case without raising an error,
// which would abort the caller's transaction. The unique index still covers the race.
const KEY_TAKEN = `EXISTS (
  SELECT 1 FROM queue.jobs AS other
  WHERE other.name = jobs.name AND other.dedupe_key = jobs.dedupe_key
    AND other.state IN ('pending', 'running')
)`;

const RETRY_SQL = `
  WITH retried AS (
    UPDATE queue.jobs AS jobs
    SET state = 'pending', attempts = 0, run_at = now(), finished_at = NULL, updated_at = now()
    WHERE jobs.id = $1::text::bigint AND jobs.state = 'failed' AND NOT ${KEY_TAKEN}
    RETURNING jobs.id
  )
  SELECT EXISTS (SELECT 1 FROM retried) AS retried,
    jobs.state = 'failed' AND ${KEY_TAKEN} AS taken
  FROM queue.jobs AS jobs
  WHERE jobs.id = $1::text::bigint`;

/** Takes up to `limit` due jobs of the given names, oldest first, and counts the attempt. */
export async function claimJobs(
  db: SqlExecutor,
  input: { names: string[]; limit: number; leaseSeconds: number; workerId: string },
): Promise<ClaimedJob[]> {
  const { rows } = await db.query<ClaimedJob>(CLAIM_SQL, [
    input.names,
    input.limit,
    input.workerId,
    input.leaseSeconds,
  ]);
  return rows;
}

/** False when the lease was lost: the job is no longer this worker's to change. */
export async function completeJob(db: SqlExecutor, ref: JobRef): Promise<boolean> {
  const { rows } = await db.query(COMPLETE_SQL, [ref.id, ref.lockToken]);
  return rows.length > 0;
}

/** `retryInSeconds: null` fails the job for good, whatever attempts it has left. */
export async function failJob(
  db: SqlExecutor,
  input: JobRef & { error: string; retryInSeconds: number | null },
): Promise<'retrying' | 'failed' | 'lost'> {
  const { rows } = await db.query<{ state: 'pending' | 'failed' }>(FAIL_SQL, [
    input.id,
    input.lockToken,
    clipError(input.error),
    input.retryInSeconds,
  ]);
  const state = rows[0]?.state;
  if (!state) {
    return 'lost';
  }
  return state === 'pending' ? 'retrying' : 'failed';
}

/** Extends the lease from now. False when the lease was lost. */
export async function renewLease(
  db: SqlExecutor,
  input: JobRef & { leaseSeconds: number },
): Promise<boolean> {
  const { rows } = await db.query(RENEW_SQL, [input.id, input.lockToken, input.leaseSeconds]);
  return rows.length > 0;
}

/** Hands back a job whose handler has stopped, to be picked up at once. */
export async function releaseJob(
  db: SqlExecutor,
  input: JobRef & { error: string },
): Promise<'released' | 'failed' | 'lost'> {
  const { rows } = await db.query<{ state: 'pending' | 'failed' }>(RELEASE_SQL, [
    input.id,
    input.lockToken,
    clipError(input.error),
  ]);
  const state = rows[0]?.state;
  if (!state) {
    return 'lost';
  }
  return state === 'pending' ? 'released' : 'failed';
}

/** Recovers running jobs whose lease has expired, as their worker stopped renewing it. */
export async function reapExpired(
  db: SqlExecutor,
  input: { limit: number },
): Promise<{ id: string; name: string; outcome: 'retrying' | 'failed' }[]> {
  const { rows } = await db.query<{ id: string; name: string; state: 'pending' | 'failed' }>(
    REAP_SQL,
    [input.limit, LEASE_EXPIRED_ERROR],
  );
  return rows.map(({ id, name, state }) => ({
    id,
    name,
    outcome: state === 'pending' ? 'retrying' : 'failed',
  }));
}

/** Deletes a batch of finished jobs past their retention and returns how many. */
export async function purgeFinished(
  db: SqlExecutor,
  input: { completedDays: number; failedDays: number; limit: number },
): Promise<number> {
  const { rows } = await db.query(PURGE_SQL, [input.completedDays, input.failedDays, input.limit]);
  return rows.length;
}

/** Overdue pending jobs of names outside `names`: nobody here is going to run them. */
export async function findUnhandled(
  db: SqlExecutor,
  input: { names: string[]; overdueSeconds: number },
): Promise<{ name: string; count: number; oldestRunAt: Date }[]> {
  const { rows } = await db.query<{ name: string; count: number; oldestRunAt: Date }>(
    UNHANDLED_SQL,
    [input.names, input.overdueSeconds],
  );
  return rows;
}

export async function getJob(db: SqlExecutor, id: string): Promise<JobRecord | null> {
  if (!isJobId(id)) {
    return null;
  }
  const { rows } = await db.query<JobRecord>(GET_SQL, [id]);
  return rows[0] ?? null;
}

/** Jobs per name and state, with the earliest run time of each group. */
export async function stats(
  db: SqlExecutor,
): Promise<{ name: string; state: JobState; count: number; oldestRunAt: Date }[]> {
  const { rows } = await db.query<{
    name: string;
    state: JobState;
    count: number;
    oldestRunAt: Date;
  }>(STATS_SQL);
  return rows;
}

/**
 * Puts a failed job back in the queue with all its attempts. `deduplicated` means another
 * job with its key is already pending or running.
 */
export async function retryJob(
  db: SqlExecutor,
  id: string,
): Promise<'retried' | 'deduplicated' | 'not_failed' | 'not_found'> {
  if (!isJobId(id)) {
    return 'not_found';
  }
  try {
    const { rows } = await db.query<{ retried: boolean; taken: boolean }>(RETRY_SQL, [id]);
    const row = rows[0];
    if (!row) {
      return 'not_found';
    }
    if (row.retried) {
      return 'retried';
    }
    return row.taken ? 'deduplicated' : 'not_failed';
  } catch (error) {
    if (isUniqueViolation(error)) {
      return 'deduplicated';
    }
    throw error;
  }
}

// Checked here because a rejected cast would abort the caller's transaction.
function isJobId(id: string): boolean {
  return /^\d{1,19}$/.test(id) && BigInt(id) <= MAX_ID;
}

// Postgres rejects NUL characters in text. The `u` flag counts code points, so a
// surrogate pair is never cut in half.
function clipError(error: string): string {
  const clipped = new RegExp(`^.{0,${MAX_ERROR_CHARACTERS}}`, 'su');
  return clipped.exec(error.replaceAll('\0', ''))?.[0] ?? '';
}

// `pg` puts the SQLSTATE in `code`; Prisma puts it in `meta.code`.
function isUniqueViolation(error: unknown): boolean {
  const { code, meta } = (error ?? {}) as { code?: unknown; meta?: { code?: unknown } };
  return code === '23505' || meta?.code === '23505';
}
