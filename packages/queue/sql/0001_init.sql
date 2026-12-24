-- Queue schema, version 1.
-- Apply it from your own migrations, connected as the role that will run the application.
-- Safe to apply more than once: existing jobs and schedules are kept.

CREATE SCHEMA IF NOT EXISTS queue;
REVOKE ALL ON SCHEMA queue FROM PUBLIC;

-- A single row holding the installed schema version.
CREATE TABLE IF NOT EXISTS queue.meta (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL
);

CREATE TABLE IF NOT EXISTS queue.jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL CHECK (name <> ''),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'running', 'completed', 'failed')),
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
  lock_token uuid,
  locked_by text,
  locked_until timestamptz,
  dedupe_key text,
  slot timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT jobs_running_has_lease
    CHECK (state <> 'running' OR (lock_token IS NOT NULL AND locked_until IS NOT NULL)),
  CONSTRAINT jobs_finished_at_matches_state
    CHECK ((state IN ('completed', 'failed')) = (finished_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS jobs_pending_idx ON queue.jobs (run_at, id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS jobs_running_idx ON queue.jobs (locked_until) WHERE state = 'running';
CREATE INDEX IF NOT EXISTS jobs_finished_idx ON queue.jobs (finished_at)
  WHERE state IN ('completed', 'failed');
CREATE UNIQUE INDEX IF NOT EXISTS jobs_dedupe_idx ON queue.jobs (name, dedupe_key)
  WHERE state IN ('pending', 'running') AND dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS queue.schedules (
  name text PRIMARY KEY CHECK (name <> ''),
  cron text NOT NULL,
  timezone text NOT NULL,
  job_name text NOT NULL CHECK (job_name <> ''),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  max_attempts integer NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
  last_slot timestamptz NOT NULL DEFAULT now()
);

-- Row level security with no policies: only the table owner can see or change rows.
ALTER TABLE queue.meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE queue.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE queue.schedules ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON ALL TABLES IN SCHEMA queue FROM PUBLIC;

-- The only definition of how a job is inserted. Callable from plain SQL.
-- A NULL p_run_at means now. With a p_dedupe_key that is already pending or running,
-- nothing is inserted and the result is (NULL, true).
CREATE OR REPLACE FUNCTION queue.enqueue(
  p_name text,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_run_at timestamptz DEFAULT NULL,
  p_dedupe_key text DEFAULT NULL,
  p_max_attempts integer DEFAULT 10,
  p_slot timestamptz DEFAULT NULL
)
RETURNS TABLE (job_id bigint, deduplicated boolean)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO queue.jobs AS j (name, payload, run_at, dedupe_key, max_attempts, slot)
  VALUES (p_name, p_payload, coalesce(p_run_at, now()), p_dedupe_key, p_max_attempts, p_slot)
  ON CONFLICT (name, dedupe_key)
    WHERE state IN ('pending', 'running') AND dedupe_key IS NOT NULL
    DO NOTHING
  RETURNING j.id INTO job_id;

  deduplicated := job_id IS NULL;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION queue.enqueue(text, jsonb, timestamptz, text, integer, timestamptz)
  FROM PUBLIC;

-- Puts a failed job back in the queue with all its attempts. Callable from plain SQL.
-- The result is 'retried', 'deduplicated' (another job with its key is pending or running),
-- 'not_failed' or 'not_found'. The handled violation only undoes this function: the
-- transaction it is called in stays usable.
CREATE OR REPLACE FUNCTION queue.retry_job(p_id bigint)
RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE queue.jobs
  SET state = 'pending', attempts = 0, run_at = now(), finished_at = NULL, updated_at = now()
  WHERE id = p_id AND state = 'failed';
  IF FOUND THEN
    RETURN 'retried';
  END IF;

  PERFORM 1 FROM queue.jobs WHERE id = p_id;
  RETURN CASE WHEN FOUND THEN 'not_failed' ELSE 'not_found' END;
EXCEPTION WHEN unique_violation THEN
  RETURN 'deduplicated';
END;
$$;

REVOKE ALL ON FUNCTION queue.retry_job(bigint) FROM PUBLIC;

-- Takes up to p_limit due jobs of the given names, oldest first, and counts the attempt.
-- For the worker only: whoever takes a job has to renew its lease and record its result.
--
-- The locking query must run exactly once, hence its own materialized CTE. Written as a
-- subquery of the UPDATE, a nested loop may run it again for every row it compares and take
-- more jobs than the limit.
--
-- The settings make it walk jobs_pending_idx and stop at the limit. Left to itself, the
-- planner relies on statistics that a sudden backlog makes wrong, and may read and sort
-- every pending job to take a few. They apply only inside the function.
CREATE OR REPLACE FUNCTION queue.claim(
  p_names text[],
  p_limit integer,
  p_worker text,
  p_lease_seconds double precision
)
RETURNS SETOF queue.jobs
LANGUAGE sql
SET search_path = pg_catalog, pg_temp
SET enable_seqscan = off
SET enable_bitmapscan = off
SET enable_sort = off
SET enable_hashjoin = off
SET enable_mergejoin = off
AS $$
  WITH due AS MATERIALIZED (
    SELECT id FROM queue.jobs
    WHERE state = 'pending' AND run_at <= now() AND name = ANY(p_names)
    ORDER BY run_at, id
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE queue.jobs AS jobs
  SET state = 'running',
    attempts = jobs.attempts + 1,
    lock_token = gen_random_uuid(),
    locked_by = p_worker,
    locked_until = now() + make_interval(secs => p_lease_seconds),
    updated_at = now()
  FROM due
  WHERE jobs.id = due.id
  RETURNING jobs.*;
$$;

REVOKE ALL ON FUNCTION queue.claim(text[], integer, text, double precision) FROM PUBLIC;

-- Keeps the version of a newer installation when the migrations are replayed.
INSERT INTO queue.meta (version) VALUES (1) ON CONFLICT DO NOTHING;
