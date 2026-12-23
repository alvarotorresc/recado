-- Extra SQL for Supabase. Add it to your migrations after the queue schema, and again
-- after each later migration of the queue, so that new objects are covered too.
-- Safe to apply more than once. Roles that do not exist are skipped.
--
-- It takes away whatever the roles behind the Supabase APIs may have been granted on the
-- queue, for example through default privileges. The queue is internal to your backend:
-- connect it with the role that owns the tables.
--
-- service_role is included although it bypasses row level security, or rather because it
-- does: privileges are the only thing that keeps it out. A leaked service key then cannot
-- read, add or change jobs. If you do want to reach the queue with it, grant it yourself.

DO $$
DECLARE
  api_role name;
BEGIN
  FOR api_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'service_role')
  LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA queue FROM %I', api_role);
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA queue FROM %I', api_role);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA queue FROM %I', api_role);
    EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA queue FROM %I', api_role);
  END LOOP;
END $$;
