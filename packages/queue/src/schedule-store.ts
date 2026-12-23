/** The SQL of the recurring schedules. Every operation is a single statement. */
import type { SqlExecutor } from './executor.js';
import type { JsonObject } from './job.js';

export interface ScheduleInput {
  name: string;
  cron: string;
  timezone: string;
  jobName: string;
  payload: JsonObject;
  maxAttempts: number;
}

// A new schedule, or a new cron or time zone, starts counting now: past times never fire.
const REGISTER_SQL = `
  INSERT INTO queue.schedules AS s (name, cron, timezone, job_name, payload, max_attempts, last_slot)
  VALUES ($1::text, $2::text, $3::text, $4::text, $5::text::jsonb, $6::int, now())
  ON CONFLICT (name) DO UPDATE SET
    cron = EXCLUDED.cron,
    timezone = EXCLUDED.timezone,
    job_name = EXCLUDED.job_name,
    payload = EXCLUDED.payload,
    max_attempts = EXCLUDED.max_attempts,
    last_slot = CASE
      WHEN (s.cron, s.timezone) = (EXCLUDED.cron, EXCLUDED.timezone) THEN s.last_slot
      ELSE EXCLUDED.last_slot
    END
`;

const READ_SQL = `
  SELECT name, cron, timezone, last_slot AS "lastSlot", now() AS "now"
  FROM queue.schedules
  WHERE name = ANY($1::text[])
`;

// Moving last_slot forward and creating the job happen together or not at all. Comparing
// last_slot lets only one caller through for each slot (a concurrent one waits for the row
// and then no longer matches), and comparing cron and time zone keeps a process that still
// holds an older schedule from firing it.
const FIRE_SQL = `
  WITH advanced AS (
    UPDATE queue.schedules
    SET last_slot = $4::text::timestamptz
    WHERE name = $1::text AND cron = $2::text AND timezone = $3::text
      AND last_slot < $4::text::timestamptz
    RETURNING job_name, payload, max_attempts, last_slot
  )
  SELECT e.deduplicated
  FROM advanced AS a,
    queue.enqueue(a.job_name, a.payload, NULL, $5::text, a.max_attempts, a.last_slot) AS e
`;

export async function registerSchedule(db: SqlExecutor, input: ScheduleInput): Promise<void> {
  await db.query(REGISTER_SQL, [
    input.name,
    input.cron,
    input.timezone,
    input.jobName,
    JSON.stringify(input.payload),
    input.maxAttempts,
  ]);
}

/** `now` is the clock of the database, the one slots are measured against. */
export async function readSchedules(
  db: SqlExecutor,
  names: string[],
): Promise<{ name: string; cron: string; timezone: string; lastSlot: Date; now: Date }[]> {
  const { rows } = await db.query<{
    name: string;
    cron: string;
    timezone: string;
    lastSlot: Date;
    now: Date;
  }>(READ_SQL, [names]);
  return rows;
}

/** True when this call created the job of the slot. */
export async function fireSchedule(
  db: SqlExecutor,
  input: { name: string; cron: string; timezone: string; slot: Date },
): Promise<boolean> {
  const slot = input.slot.toISOString();
  const { rows } = await db.query<{ deduplicated: boolean }>(FIRE_SQL, [
    input.name,
    input.cron,
    input.timezone,
    slot,
    `schedule:${input.name}:${slot}`,
  ]);
  return rows[0]?.deduplicated === false;
}
