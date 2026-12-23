import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { inject } from 'vitest';
import { APP_ROLE, connectionString, SUPERUSER } from './stack.js';

export type Mode = 'direct' | 'pooled';

export interface TestDatabase {
  readonly name: string;
  /** As the owner of the queue tables: what an application would use. */
  connectionString: (mode: Mode) => string;
  /** As a superuser, always direct. */
  readonly adminConnectionString: string;
  readonly adminPool: pg.Pool;
  drop: () => Promise<void>;
}

/** A pool that survives the database going away, instead of crashing the process. */
export function createPool(url: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max });
  pool.on('error', () => {});
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
}

async function readMigrations(): Promise<string[]> {
  const directory = new URL('../../sql/', import.meta.url);
  const files = (await readdir(directory)).filter((file) => /^\d+_.*\.sql$/.test(file)).sort();
  return Promise.all(files.map((file) => readFile(new URL(file, directory), 'utf8')));
}

async function asSuperuser(sql: string): Promise<void> {
  const client = new pg.Client({
    connectionString: connectionString(inject('stack'), 'postgres', SUPERUSER, 'direct'),
  });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/**
 * A new database owned by the application role, with the numbered migrations applied
 * unless `migrate` is false. Most tests should use `describeBothModes` instead.
 */
export async function createTestDatabase({ migrate = true } = {}): Promise<TestDatabase> {
  const stack = inject('stack');
  const name = `queue_test_${randomBytes(6).toString('hex')}`;
  await asSuperuser(`CREATE DATABASE ${name} OWNER ${APP_ROLE.user}`);

  if (migrate) {
    const owner = new pg.Client({
      connectionString: connectionString(stack, name, APP_ROLE, 'direct'),
    });
    await owner.connect();
    try {
      for (const migration of await readMigrations()) {
        await owner.query(migration);
      }
    } finally {
      await owner.end();
    }
  }

  const adminConnectionString = connectionString(stack, name, SUPERUSER, 'direct');
  const adminPool = createPool(adminConnectionString, 5);

  return {
    name,
    connectionString: (mode) => connectionString(stack, name, APP_ROLE, mode),
    adminConnectionString,
    adminPool,
    async drop() {
      await adminPool.end();
      await asSuperuser(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}
