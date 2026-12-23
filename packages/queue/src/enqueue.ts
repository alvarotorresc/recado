import { ConfigurationError, QueueError } from './errors.js';
import type { SqlExecutor } from './executor.js';
import type { JobDefinition, JsonObject } from './job.js';

export interface EnqueueOptions {
  /** Earliest moment the job may run. Defaults to now, on the database clock. */
  runAt?: Date;
  /** While a job with the same name and key is pending or running, no other one is created. */
  dedupeKey?: string;
}

export type EnqueueResult = { status: 'enqueued'; id: string } | { status: 'deduplicated' };

// Values travel as text and are cast here, so every driver sends them the same way.
// The identifier comes back as text because drivers disagree on how to return a bigint.
const ENQUEUE_SQL = `
  SELECT job_id::text AS id, deduplicated
  FROM queue.enqueue($1::text, $2::text::jsonb, $3::text::timestamptz, $4::text, $5::int)
`;

export async function enqueue<P extends JsonObject>(
  db: SqlExecutor,
  job: JobDefinition<P>,
  payload: NoInfer<P>,
  options: EnqueueOptions = {},
): Promise<EnqueueResult> {
  // Checked here because a rejected statement would abort the caller's transaction.
  const serialized = JSON.stringify(payload) as string | undefined;
  if (!serialized?.startsWith('{')) {
    throw new ConfigurationError(`Job "${job.name}": the payload must be a JSON object.`);
  }
  const { runAt, dedupeKey } = options;
  if (runAt && Number.isNaN(runAt.getTime())) {
    throw new ConfigurationError(`Job "${job.name}": runAt is not a valid date.`);
  }

  const { rows } = await db.query<{ id: string | null; deduplicated: boolean }>(ENQUEUE_SQL, [
    job.name,
    serialized,
    runAt?.toISOString() ?? null,
    dedupeKey ?? null,
    job.options.maxAttempts,
  ]);
  const row = rows[0];
  if (row?.deduplicated) {
    return { status: 'deduplicated' };
  }
  if (!row?.id) {
    throw new QueueError(`Job "${job.name}": the database returned no identifier.`);
  }
  return { status: 'enqueued', id: row.id };
}
