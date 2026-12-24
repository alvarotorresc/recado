-- Only for applications that connect with a role other than the owner of the queue tables.
-- Apply it from your migrations, connected as the owner, after the queue schema.
-- Safe to apply more than once.
--
-- TO SET THE ROLE NAME: edit the value of app_role below. The role must already exist.
-- To grant several roles, apply the file once for each of them.
--
-- The role gets what the worker needs: use of the schema, reading and changing jobs and
-- schedules, reading the schema version, running the functions of the schema, and one policy per
-- table. Row level security is on, so without the policies the role would see no rows and
-- get no error.

DO $$
DECLARE
  app_role constant name := 'queue_app'; -- <- your application role
  policy constant name := 'recado_' || app_role;
  relation text;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA queue TO %I', app_role);
  EXECUTE format('GRANT SELECT ON queue.meta TO %I', app_role);
  EXECUTE format(
    'GRANT SELECT, INSERT, UPDATE, DELETE ON queue.jobs, queue.schedules TO %I',
    app_role
  );
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION queue.enqueue(text, jsonb, timestamptz, text, integer, timestamptz) TO %I',
    app_role
  );

  EXECUTE format('GRANT EXECUTE ON FUNCTION queue.retry_job(bigint) TO %I', app_role);
  EXECUTE format(
    'GRANT EXECUTE ON FUNCTION queue.claim(text[], integer, text, double precision) TO %I',
    app_role
  );

  FOREACH relation IN ARRAY ARRAY['meta', 'jobs', 'schedules'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy
      WHERE polrelid = format('queue.%I', relation)::regclass AND polname = policy
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON queue.%I TO %I USING (true) WITH CHECK (true)',
        policy, relation, app_role
      );
    END IF;
  END LOOP;
END $$;
