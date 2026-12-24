import { readdir, readFile } from 'node:fs/promises';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { enqueue } from '../src/enqueue.js';
import { ConfigurationError, InstallationError } from '../src/errors.js';
import { fromPg, type SqlExecutor } from '../src/executor.js';
import { checkInstallation, migrationSql, SCHEMA_VERSION } from '../src/installation.js';
import { defineJob } from '../src/job.js';
import { createPool, createTestDatabase, type Mode, type TestDatabase } from './support/index.js';

const SQL_DIRECTORY = new URL('../sql/', import.meta.url);
const readSql = (file: string) => readFile(new URL(file, SQL_DIRECTORY), 'utf8');

/** A login role that owns nothing. Its password is its name. */
const APP = 'recado_app';
/** A login role that only has what it inherits from `recado_group`. */
const MEMBER = 'recado_member';
const GROUP = 'recado_group';

// Roles belong to the whole cluster, so creating them must survive their existing.
async function createRole(admin: pg.Pool, name: string, options: string): Promise<void> {
  await admin.query(`
    DO $$ BEGIN
      CREATE ROLE ${name} ${options};
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
    END $$
  `);
}

const separateRoleSql = async (role: string) => {
  const sql = await readSql('separate-role.sql');
  const edited = sql.replace(`:= 'queue_app';`, `:= '${role}';`);
  expect(edited).not.toBe(sql);
  return edited;
};

interface Scenario {
  database: TestDatabase;
  /** As the owner of the tables. */
  owner: pg.Pool;
  /** As the owner, or as a role whose password is its name, through the path of the mode. */
  connect: (role?: string) => { pool: pg.Pool; db: SqlExecutor };
  admin: (sql: string) => Promise<pg.QueryResult>;
  applySeparateRole: (role: string) => Promise<void>;
}

/** One database for each test, since these tests alter the schema and its privileges. */
function useScenarios(mode: Mode): (options?: { migrate?: boolean }) => Promise<Scenario> {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  return async (options) => {
    const database = await createTestDatabase(options);
    cleanups.push(() => database.drop());

    const connect: Scenario['connect'] = (role) => {
      const url = new URL(database.connectionString(mode));
      if (role) {
        url.username = role;
        url.password = role;
      }
      const pool = createPool(url.href, 2);
      cleanups.push(() => pool.end());
      return { pool, db: fromPg(pool) };
    };
    const owner = connect().pool;
    await createRole(database.adminPool, APP, `LOGIN PASSWORD '${APP}'`);
    await createRole(database.adminPool, GROUP, 'NOLOGIN');
    await createRole(database.adminPool, MEMBER, `LOGIN PASSWORD '${MEMBER}' IN ROLE ${GROUP}`);

    return {
      database,
      owner,
      connect,
      admin: (sql) => database.adminPool.query(sql),
      applySeparateRole: async (role) => {
        await owner.query(await separateRoleSql(role));
      },
    };
  };
}

async function installationError(db: SqlExecutor): Promise<string> {
  const error: unknown = await checkInstallation(db).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(InstallationError);
  return (error as InstallationError).message;
}

const grantPrivileges = (role: string) => `
  GRANT USAGE ON SCHEMA queue TO ${role};
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA queue TO ${role};
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA queue TO ${role};
`;

const allowAll = (table: string, role: string) =>
  `CREATE POLICY all_${table} ON queue.${table} TO ${role} USING (true) WITH CHECK (true);`;

describe.each<Mode>(['direct', 'pooled'])('checkInstallation (%s)', (mode) => {
  const scenario = useScenarios(mode);

  it('should resolve when the owner runs it against a fresh installation', async () => {
    const { connect } = await scenario();

    await expect(checkInstallation(connect().db)).resolves.toBeUndefined();
  });

  it('should resolve when the schema comes from migrationSql', async () => {
    const { owner, connect } = await scenario({ migrate: false });

    await owner.query(migrationSql());

    await expect(checkInstallation(connect().db)).resolves.toBeUndefined();
  });

  it.each([
    ['the owner', undefined],
    ['another role', APP],
  ])('should say how to install when the schema is missing for %s', async (_case, role) => {
    const { connect } = await scenario({ migrate: false });

    expect(await installationError(connect(role).db)).toBe(
      'The queue schema is not installed. Add the SQL printed by `recado sql` to your ' +
        'migrations and apply them.',
    );
  });

  it('should print the command for the missing SQL when the version is older', async () => {
    const { admin, connect } = await scenario();
    await admin('UPDATE queue.meta SET version = 0');

    expect(await installationError(connect().db)).toContain(
      `is at version 0 and this version of recado needs version ${SCHEMA_VERSION}. ` +
        'Add the SQL printed by `recado sql --from 0`',
    );
  });

  it('should report the older version before the objects it does not have yet', async () => {
    const { admin, connect } = await scenario();
    await admin('UPDATE queue.meta SET version = 0; DROP TABLE queue.schedules');

    expect(await installationError(connect().db)).toContain('recado sql --from 0');
  });

  it('should ask to upgrade the library when the version is newer', async () => {
    const { admin, connect } = await scenario();
    await admin(`UPDATE queue.meta SET version = ${SCHEMA_VERSION + 1}`);

    const message = await installationError(connect().db);

    expect(message).toContain(`is at version ${SCHEMA_VERSION + 1}, newer than`);
    expect(message).toContain('Upgrade recado');
  });

  it.each([
    ['the version is not recorded', 'DELETE FROM queue.meta', 'the recorded schema version'],
    ['a table is gone', 'DROP TABLE queue.schedules', 'table queue.schedules'],
    ['enqueue is gone', 'DROP FUNCTION queue.enqueue', 'function queue.enqueue'],
    ['retry_job is gone', 'DROP FUNCTION queue.retry_job', 'function queue.retry_job'],
    ['claim is gone', 'DROP FUNCTION queue.claim', 'function queue.claim'],
  ])('should call the installation incomplete when %s', async (_case, sql, object) => {
    const { admin, connect } = await scenario();
    await admin(sql);

    expect(await installationError(connect().db)).toContain(
      `incomplete: ${object} does not exist. Add the SQL printed by \`recado sql\``,
    );
  });

  it('should list what is missing when the role has no privileges', async () => {
    const { connect } = await scenario();

    const message = await installationError(connect(APP).db);

    expect(message).toContain(`Role "${APP}" is missing privileges`);
    expect(message).toContain('USAGE on schema queue');
    expect(message).toContain('UPDATE on queue.jobs');
    expect(message).toContain('EXECUTE on queue.enqueue');
    expect(message).toContain('sql/separate-role.sql');
    expect(message).not.toContain('Row level security');
  });

  it.each([
    ['USAGE ON SCHEMA queue', 'USAGE on schema queue'],
    ['SELECT ON queue.meta', 'SELECT on queue.meta'],
    ['SELECT ON queue.jobs', 'SELECT on queue.jobs'],
    ['INSERT ON queue.jobs', 'INSERT on queue.jobs'],
    ['UPDATE ON queue.jobs', 'UPDATE on queue.jobs'],
    ['DELETE ON queue.jobs', 'DELETE on queue.jobs'],
    ['SELECT ON queue.schedules', 'SELECT on queue.schedules'],
    ['INSERT ON queue.schedules', 'INSERT on queue.schedules'],
    ['UPDATE ON queue.schedules', 'UPDATE on queue.schedules'],
    [
      'EXECUTE ON FUNCTION queue.enqueue(text, jsonb, timestamptz, text, integer, timestamptz)',
      'EXECUTE on queue.enqueue',
    ],
    ['EXECUTE ON FUNCTION queue.retry_job(bigint)', 'EXECUTE on queue.retry_job'],
    [
      'EXECUTE ON FUNCTION queue.claim(text[], integer, text, double precision)',
      'EXECUTE on queue.claim',
    ],
  ])('should name the privilege when the role lacks %s', async (privilege, named) => {
    const { admin, connect, applySeparateRole } = await scenario();
    await applySeparateRole(APP);
    await admin(`REVOKE ${privilege} FROM ${APP}`);

    expect(await installationError(connect(APP).db)).toContain(
      `is missing privileges on the queue: ${named}.`,
    );
  });

  it('should detect hidden rows when the role has privileges but no policy', async () => {
    const { admin, connect } = await scenario();
    const { pool, db } = connect(APP);
    await admin(grantPrivileges(APP));
    await admin(`SELECT * FROM queue.enqueue('waiting')`);

    // The danger: the job is there, and the role gets no rows and no error.
    await expect(pool.query('SELECT * FROM queue.jobs')).resolves.toMatchObject({ rows: [] });
    const message = await installationError(db);

    expect(message).toContain('Row level security hides rows of queue.meta, queue.jobs');
    expect(message).toContain(`from role "${APP}"`);
    expect(message).toContain('the worker would find no work and report no error');
    expect(message).not.toContain('missing privileges');
  });

  it.each(['jobs', 'schedules'])(
    'should detect hidden rows when only queue.%s has no policy',
    async (uncovered) => {
      const { admin, connect } = await scenario();
      await admin(grantPrivileges(APP));
      for (const table of ['meta', 'jobs', 'schedules'].filter((name) => name !== uncovered)) {
        await admin(allowAll(table, APP));
      }

      expect(await installationError(connect(APP).db)).toContain(
        `hides rows of queue.${uncovered} from role`,
      );
    },
  );

  it.each([
    ['it is for another role', `TO ${GROUP} USING (true) WITH CHECK (true)`],
    ['its condition filters rows', `TO ${APP} USING (name = 'a') WITH CHECK (true)`],
    ['it rejects some new values', `TO ${APP} USING (true) WITH CHECK (name = 'a')`],
    ['it only allows reading', `FOR SELECT TO ${APP} USING (true)`],
  ])('should detect hidden rows when the policy of a table is useless: %s', async (_case, rest) => {
    const { admin, connect } = await scenario();
    await admin(grantPrivileges(APP));
    await admin(allowAll('meta', APP) + allowAll('schedules', APP));
    await admin(`CREATE POLICY partial ON queue.jobs ${rest}`);

    expect(await installationError(connect(APP).db)).toContain('hides rows of queue.jobs from');
  });

  it('should detect hidden rows when a restrictive policy narrows the role', async () => {
    const { admin, connect, applySeparateRole } = await scenario();
    await applySeparateRole(APP);
    await admin(`CREATE POLICY narrow ON queue.jobs AS RESTRICTIVE USING (name = 'a')`);

    expect(await installationError(connect(APP).db)).toContain('hides rows of queue.jobs from');
  });

  it('should accept a restrictive policy that is meant for another role', async () => {
    const { admin, connect, applySeparateRole } = await scenario();
    await applySeparateRole(APP);
    await admin(`CREATE POLICY narrow ON queue.jobs AS RESTRICTIVE TO ${GROUP} USING (false)`);

    await expect(checkInstallation(connect(APP).db)).resolves.toBeUndefined();
  });

  it('should detect hidden rows when row level security is forced on the owner', async () => {
    const { admin, connect } = await scenario();
    await admin('ALTER TABLE queue.jobs FORCE ROW LEVEL SECURITY');

    expect(await installationError(connect().db)).toContain('hides rows of queue.jobs from');
  });

  it('should accept policies written for each command', async () => {
    const { admin, connect } = await scenario();
    await admin(grantPrivileges(APP));
    await admin(allowAll('meta', APP) + allowAll('schedules', APP));
    await admin(`
      CREATE POLICY r ON queue.jobs FOR SELECT TO ${APP} USING (true);
      CREATE POLICY a ON queue.jobs FOR INSERT TO ${APP} WITH CHECK (true);
      CREATE POLICY w ON queue.jobs FOR UPDATE TO ${APP} USING (true);
      CREATE POLICY d ON queue.jobs FOR DELETE TO public USING (true);
    `);

    await expect(checkInstallation(connect(APP).db)).resolves.toBeUndefined();
  });
});

describe.each<Mode>(['direct', 'pooled'])('sql/separate-role.sql (%s)', (mode) => {
  const scenario = useScenarios(mode);

  it('should let the role do the work of a worker when applied twice', async () => {
    const { owner, connect, applySeparateRole } = await scenario();
    await enqueue(fromPg(owner), defineJob('from.owner'), {});

    await applySeparateRole(APP);
    await applySeparateRole(APP);

    const { pool, db } = connect(APP);
    await expect(checkInstallation(db)).resolves.toBeUndefined();
    await expect(pool.query('SELECT version FROM queue.meta')).resolves.toMatchObject({
      rows: [{ version: SCHEMA_VERSION }],
    });
    await expect(enqueue(db, defineJob('from.app'), {})).resolves.toMatchObject({
      status: 'enqueued',
    });
    const claimed = await pool.query(`
      UPDATE queue.jobs
      SET state = 'running', lock_token = gen_random_uuid(), locked_until = now()
      RETURNING name
    `);
    expect(claimed.rowCount).toBe(2);
    await expect(pool.query('DELETE FROM queue.jobs')).resolves.toMatchObject({ rowCount: 2 });
    const upsert = `
      INSERT INTO queue.schedules (name, cron, timezone, job_name)
      VALUES ('weekly', '0 20 * * 0', 'UTC', 'from.app')
      ON CONFLICT (name) DO UPDATE SET last_slot = now()
      RETURNING name
    `;
    await pool.query(upsert);
    await expect(pool.query(upsert)).resolves.toMatchObject({ rows: [{ name: 'weekly' }] });
  });

  it('should not let the role change the recorded schema version', async () => {
    const { connect, applySeparateRole } = await scenario();

    await applySeparateRole(APP);

    await expect(
      connect(APP).pool.query('UPDATE queue.meta SET version = 99'),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('should work for a role that inherits from the granted one', async () => {
    const { connect, applySeparateRole } = await scenario();

    await applySeparateRole(GROUP);

    await expect(checkInstallation(connect(MEMBER).db)).resolves.toBeUndefined();
  });

  it('should keep working for each role when applied for several', async () => {
    const { connect, applySeparateRole } = await scenario();

    await applySeparateRole(APP);
    await applySeparateRole(GROUP);

    await expect(checkInstallation(connect(APP).db)).resolves.toBeUndefined();
    await expect(checkInstallation(connect(MEMBER).db)).resolves.toBeUndefined();
  });
});

describe.each<Mode>(['direct', 'pooled'])('sql/supabase.sql (%s)', (mode) => {
  const scenario = useScenarios(mode);
  const API_ROLES = ['anon', 'authenticated', 'service_role'];

  it('should apply without error when the Supabase roles do not exist', async () => {
    const { owner, admin } = await scenario();
    await admin(`DROP ROLE IF EXISTS ${API_ROLES.join(', ')}`);

    await expect(owner.query(await readSql('supabase.sql'))).resolves.toBeDefined();
  });

  it('should take every privilege on the queue from the API roles', async () => {
    const { database, owner, admin, connect } = await scenario();
    await createRole(database.adminPool, 'anon', 'NOLOGIN');
    await createRole(database.adminPool, 'authenticated', 'NOLOGIN');
    await createRole(database.adminPool, 'service_role', 'NOLOGIN BYPASSRLS');
    // As a project with generous default privileges would have left them.
    for (const role of API_ROLES) {
      await owner.query(`
        GRANT ALL ON SCHEMA queue TO ${role};
        GRANT ALL ON ALL TABLES IN SCHEMA queue TO ${role};
        GRANT ALL ON ALL SEQUENCES IN SCHEMA queue TO ${role};
        GRANT ALL ON ALL FUNCTIONS IN SCHEMA queue TO ${role};
      `);
    }

    const sql = await readSql('supabase.sql');
    await owner.query(sql);
    await owner.query(sql);

    const { rows } = await admin(`
      SELECT r.rolname,
        has_schema_privilege(r.oid, 'queue', 'USAGE, CREATE') AS schema,
        (SELECT bool_or(has_table_privilege(r.oid, c.oid,
           'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'))
         FROM pg_class c
         WHERE c.relnamespace = 'queue'::regnamespace AND c.relkind = 'r') AS tables,
        (SELECT bool_or(has_sequence_privilege(r.oid, c.oid, 'USAGE, SELECT, UPDATE'))
         FROM pg_class c
         WHERE c.relnamespace = 'queue'::regnamespace AND c.relkind = 'S') AS sequences,
        (SELECT bool_or(has_function_privilege(r.oid, p.oid, 'EXECUTE'))
         FROM pg_proc p WHERE p.pronamespace = 'queue'::regnamespace) AS functions
      FROM pg_roles r
      WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
      ORDER BY r.rolname
    `);
    const nothing = { schema: false, tables: false, sequences: false, functions: false };
    expect(rows).toEqual(API_ROLES.map((rolname) => ({ rolname, ...nothing })));
    await expect(checkInstallation(connect().db)).resolves.toBeUndefined();
  });
});

describe('sql files', () => {
  it('should never drop anything', async () => {
    const files = (await readdir(SQL_DIRECTORY)).filter((file) => file.endsWith('.sql'));

    expect(files).toEqual(expect.arrayContaining(['separate-role.sql', 'supabase.sql']));
    for (const file of files) {
      const statements = (await readSql(file)).replace(/--.*$/gm, '');
      expect(statements, file).not.toMatch(/\b(DROP|TRUNCATE\s+TABLE)\b/i);
    }
  });
});

describe('migrationSql', () => {
  it('should return the numbered files and nothing else when called without a range', async () => {
    expect(migrationSql()).toBe(await readSql('0001_init.sql'));
    expect(migrationSql(0, SCHEMA_VERSION)).toBe(migrationSql());
  });

  it('should return nothing when the range is empty', () => {
    expect(migrationSql(SCHEMA_VERSION)).toBe('');
    expect(migrationSql(0, 0)).toBe('');
  });

  it('should have a file for every version up to the current one', async () => {
    const versions = (await readdir(SQL_DIRECTORY))
      .filter((file) => /^\d+_.*\.sql$/.test(file))
      .map((file) => Number.parseInt(file, 10))
      .sort((a, b) => a - b);

    expect(versions).toEqual(Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1));
  });

  it.each([
    [-1, SCHEMA_VERSION],
    [0, SCHEMA_VERSION + 1],
    [SCHEMA_VERSION + 1, SCHEMA_VERSION + 1],
    [1, 0],
    [0.5, SCHEMA_VERSION],
    [0, Number.NaN],
  ])('should reject the range when it goes from %s to %s', (from, to) => {
    expect(() => migrationSql(from, to)).toThrow(ConfigurationError);
  });
});
