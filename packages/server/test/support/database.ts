import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import {
  APP_ROLE,
  connectionString,
  SUPERUSER,
  type StackInfo,
} from '../../../queue/test/support/stack.js';
import { migrate } from '../../src/database.js';

declare module 'vitest' {
  interface ProvidedContext {
    stack: StackInfo;
    torture: boolean;
  }
}

export interface TestDatabase {
  url: string;
  pool: pg.Pool;
  drop: () => Promise<void>;
}

export function createPool(url: string, max = 20): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max });
  pool.on('error', () => {});
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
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

export async function createTestDatabase({ migrated = true } = {}): Promise<TestDatabase> {
  const name = `server_test_${randomBytes(6).toString('hex')}`;
  await asSuperuser(`CREATE DATABASE ${name} OWNER ${APP_ROLE.user}`);
  const url = connectionString(inject('stack'), name, APP_ROLE, 'direct');
  const pool = createPool(url);
  if (migrated) await migrate(pool);
  return {
    url,
    pool,
    async drop() {
      await pool.end();
      await asSuperuser(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}
