import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe } from 'vitest';
import { fromPg, type SqlExecutor } from '../../src/executor.js';
import { createPool, createTestDatabase, type Mode, type TestDatabase } from './database.js';

export interface DatabaseContext {
  readonly mode: Mode;
  /** Owner role, through the path of the current mode. Hand it to child processes. */
  readonly connectionString: string;
  /** Superuser, always direct. */
  readonly adminConnectionString: string;
  /** Owner role, through the path of the current mode (max 10 connections). */
  readonly pool: pg.Pool;
  /** Superuser, always direct: to set up and inspect rows. */
  readonly adminPool: pg.Pool;
  /** `fromPg(pool)`. */
  readonly db: SqlExecutor;
}

/**
 * Runs the suite twice, directly against Postgres and through PgBouncer in transaction
 * mode. Each run gets its own database, and its queue tables are emptied before every
 * test. Read `ctx` inside tests and hooks only: it is filled in by a `beforeAll`.
 * A suite that drops or alters the schema needs `createTestDatabase` instead.
 */
export function describeBothModes(name: string, suite: (ctx: DatabaseContext) => void): void {
  describe.each<Mode>(['direct', 'pooled'])(`${name} (%s)`, (mode) => {
    let database: TestDatabase | undefined;
    const ctx = { mode } as { -readonly [K in keyof DatabaseContext]: DatabaseContext[K] };

    beforeAll(async () => {
      database = await createTestDatabase();
      ctx.connectionString = database.connectionString(mode);
      ctx.adminConnectionString = database.adminConnectionString;
      ctx.adminPool = database.adminPool;
      ctx.pool = createPool(ctx.connectionString);
      ctx.db = fromPg(ctx.pool);
    });

    beforeEach(async () => {
      await ctx.adminPool.query('TRUNCATE queue.jobs, queue.schedules RESTART IDENTITY');
    });

    afterAll(async () => {
      await ctx.pool?.end();
      await database?.drop();
    });

    suite(ctx);
  });
}
