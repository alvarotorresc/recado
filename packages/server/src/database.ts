import { readdirSync, readFileSync } from 'node:fs';
import type pg from 'pg';
import { migrationSql, SCHEMA_VERSION } from 'recado';

export type Queryable = Pick<pg.ClientBase, 'query'>;

export async function transaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: unknown) => {
      broken = rollbackError as Error;
    });
    throw error;
  } finally {
    // A connection that could not even roll back is not given to anybody else.
    client.release(broken);
  }
}

// Resolves to the sql/ directory of the package both from src/ and from the flat dist/.
const SQL_DIRECTORY = new URL('../sql/', import.meta.url);
const MIGRATION_LOCK = 7_267_111;

/**
 * Only when there is something to do: replaying the SQL of the queue is harmless, but it
 * locks tables that other processes are using.
 */
async function migrateQueue(client: pg.PoolClient): Promise<void> {
  const { rows } = await client.query<{ installed: boolean }>(
    `SELECT to_regclass('queue.meta') IS NOT NULL AS installed`,
  );
  const version = rows[0]!.installed
    ? (await client.query<{ version: number }>('SELECT version FROM queue.meta')).rows[0]!.version
    : 0;
  if (version < SCHEMA_VERSION) await client.query(migrationSql(version));
}

/** Brings the database to the version of this code. Safe with several processes at once. */
export async function migrate(pool: pg.Pool): Promise<void> {
  const files = readdirSync(SQL_DIRECTORY)
    .filter((file) => /^\d{4}_.*\.sql$/.test(file))
    .sort();
  await transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await migrateQueue(client);
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS notify;
      CREATE TABLE IF NOT EXISTS notify.migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query<{ name: string }>('SELECT name FROM notify.migrations');
    const applied = new Set(rows.map(({ name }) => name));
    const unknown = [...applied].find((name) => !files.includes(name));
    if (unknown) {
      throw new Error(`The database is newer than this version of the service (${unknown}).`);
    }
    for (const file of files.filter((name) => !applied.has(name))) {
      await client.query(readFileSync(new URL(file, SQL_DIRECTORY), 'utf8'));
      await client.query('INSERT INTO notify.migrations (name) VALUES ($1)', [file]);
    }
  });
}
