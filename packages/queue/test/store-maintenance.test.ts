// The rest of the store: recovering and purging jobs, looking at them and retrying them.
import type pg from 'pg';
import { expect, it } from 'vitest';
import { enqueue } from '../src/enqueue.js';
import { fromPg, type SqlExecutor } from '../src/executor.js';
import { defineJob } from '../src/job.js';
import {
  claimJobs,
  findUnhandled,
  getJob,
  purgeFinished,
  reapExpired,
  renewLease,
  retryJob,
  stats,
} from '../src/store.js';
import { describeBothModes, waitFor, type DatabaseContext } from './support/index.js';

const job = defineJob('job');
const CLAIM = { names: ['job'], limit: 10, leaseSeconds: 60, workerId: 'worker-1' };
const RETENTION = { completedDays: 7, failedDays: 30, limit: 100 };

/** Inserts a row in any state, keeping the table's own consistency rules. */
const insert = async (
  ctx: DatabaseContext,
  {
    name = 'job',
    state = 'pending',
    ageDays = 0,
    attempts = 0,
    maxAttempts = 10,
    dedupeKey = null as string | null,
  } = {},
): Promise<string> => {
  const { rows } = await ctx.adminPool.query(
    `INSERT INTO queue.jobs
       (name, state, attempts, max_attempts, dedupe_key, run_at, lock_token, locked_until,
        finished_at)
     SELECT $1, $2, $4, $5, $6, at,
       CASE WHEN $2 = 'running' THEN gen_random_uuid() END,
       CASE WHEN $2 = 'running' THEN now() + interval '1 minute' END,
       CASE WHEN $2 IN ('completed', 'failed') THEN at END
     FROM (SELECT now() - make_interval(secs => $3::float8 * 86400) AS at) AS past
     RETURNING id::text`,
    [name, state, ageDays, attempts, maxAttempts, dedupeKey],
  );
  return rows[0].id as string;
};

const ids = async (ctx: DatabaseContext) => {
  const { rows } = await ctx.adminPool.query('SELECT id::text FROM queue.jobs ORDER BY id');
  return rows.map((row) => row.id as string);
};

const expireLeases = (ctx: DatabaseContext) =>
  ctx.adminPool.query(
    `UPDATE queue.jobs SET locked_until = now() - interval '1 second' WHERE state = 'running'`,
  );

const whileLocking = async <T>(
  pool: pg.Pool,
  lock: (db: SqlExecutor) => Promise<unknown>,
  work: () => Promise<T>,
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lock(fromPg(client));
    return await work();
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
};

/** Runs one operation that errors, instead of hanging, if it has to wait for a row lock. */
const withoutWaiting = async <T>(pool: pg.Pool, work: (db: SqlExecutor) => Promise<T>) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '2s'`);
    const result = await work(fromPg(client));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

const waitForABlockedQuery = (ctx: DatabaseContext) =>
  waitFor(
    async () => {
      const { rows } = await ctx.adminPool.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      return rows.length > 0;
    },
    { message: 'a query to block' },
  );

describeBothModes('reapExpired', (ctx) => {
  it('should put a job with attempts left back, due at once and without a lease', async () => {
    const id = await insert(ctx, { state: 'running', attempts: 1 });
    await expireLeases(ctx);

    const reaped = await reapExpired(ctx.db, { limit: 10 });

    expect(reaped).toEqual([{ id, name: 'job', outcome: 'retrying' }]);
    const { rows } = await ctx.adminPool.query(
      `SELECT state, attempts, lock_token, locked_by, locked_until, finished_at,
         run_at = updated_at AS due_now, last_error
       FROM queue.jobs`,
    );
    expect(rows).toEqual([
      {
        state: 'pending',
        attempts: 1,
        lock_token: null,
        locked_by: null,
        locked_until: null,
        finished_at: null,
        due_now: true,
        last_error: 'The lease expired before the job reported a result.',
      },
    ]);
  });

  it('should fail a job that was on its only attempt', async () => {
    const id = await insert(ctx, { state: 'running', attempts: 1, maxAttempts: 1 });
    await expireLeases(ctx);

    const reaped = await reapExpired(ctx.db, { limit: 10 });

    expect(reaped).toEqual([{ id, name: 'job', outcome: 'failed' }]);
    expect(await getJob(ctx.db, id)).toMatchObject({
      state: 'failed',
      finishedAt: expect.any(Date),
    });
  });

  it('should not touch a job whose lease is still alive', async () => {
    const id = await insert(ctx, { state: 'running', attempts: 1 });

    expect(await reapExpired(ctx.db, { limit: 10 })).toEqual([]);

    expect(await getJob(ctx.db, id)).toMatchObject({ state: 'running' });
  });

  it('should recover no more than the limit', async () => {
    for (let i = 0; i < 3; i++) {
      await insert(ctx, { state: 'running', attempts: 1 });
    }
    await expireLeases(ctx);

    expect(await reapExpired(ctx.db, { limit: 2 })).toHaveLength(2);
    expect(await reapExpired(ctx.db, { limit: 2 })).toHaveLength(1);
  });

  it('should skip the jobs another instance is recovering instead of waiting', async () => {
    const all = [];
    for (let i = 0; i < 3; i++) {
      all.push(await insert(ctx, { state: 'running', attempts: 1 }));
    }
    await expireLeases(ctx);
    let first: { id: string }[] = [];

    const second = await whileLocking(
      ctx.pool,
      async (db) => {
        first = await reapExpired(db, { limit: 1 });
      },
      () => withoutWaiting(ctx.pool, (db) => reapExpired(db, { limit: 10 })),
    );

    expect(first).toHaveLength(1);
    expect([...first, ...second].map(({ id }) => id).sort()).toEqual(all);
  });

  it('should leave a job alone while its worker is renewing the expired lease', async () => {
    await enqueue(ctx.db, job, {});
    const [claimed] = await claimJobs(ctx.db, CLAIM);
    await expireLeases(ctx);

    const reaped = await whileLocking(
      ctx.pool,
      (db) => renewLease(db, { ...claimed!, leaseSeconds: 60 }),
      () => withoutWaiting(ctx.pool, (db) => reapExpired(db, { limit: 10 })),
    );

    expect(reaped).toEqual([]);
  });
});

describeBothModes('purgeFinished', (ctx) => {
  it('should delete finished jobs only once their own retention has passed', async () => {
    await insert(ctx, { state: 'completed', ageDays: 7.1 });
    const recentCompleted = await insert(ctx, { state: 'completed', ageDays: 6.9 });
    await insert(ctx, { state: 'failed', ageDays: 30.1 });
    const recentFailed = await insert(ctx, { state: 'failed', ageDays: 29.9 });
    const pending = await insert(ctx, { ageDays: 100 });
    const running = await insert(ctx, { state: 'running', ageDays: 100 });

    expect(await purgeFinished(ctx.db, RETENTION)).toBe(2);

    expect(await ids(ctx)).toEqual([recentCompleted, recentFailed, pending, running]);
  });

  it('should delete no more than the limit, the oldest first', async () => {
    const newest = await insert(ctx, { state: 'completed', ageDays: 10 });
    await insert(ctx, { state: 'completed', ageDays: 20 });
    await insert(ctx, { state: 'failed', ageDays: 40 });

    expect(await purgeFinished(ctx.db, { ...RETENTION, limit: 2 })).toBe(2);

    expect(await ids(ctx)).toEqual([newest]);
  });

  it('should skip the rows another instance is deleting instead of waiting', async () => {
    for (let i = 0; i < 5; i++) {
      await insert(ctx, { state: 'completed', ageDays: 8 });
    }

    const second = await whileLocking(
      ctx.pool,
      (db) => purgeFinished(db, { ...RETENTION, limit: 2 }),
      () => withoutWaiting(ctx.pool, (db) => purgeFinished(db, RETENTION)),
    );

    expect(second).toBe(3);
  });
});

describeBothModes('findUnhandled', (ctx) => {
  it('should report overdue pending jobs of names nobody here handles', async () => {
    await insert(ctx, { name: 'renamed', ageDays: 2 });
    await insert(ctx, { name: 'renamed', ageDays: 1 });
    await insert(ctx, { name: 'typo', ageDays: 1 });
    await insert(ctx, { name: 'job', ageDays: 3 });
    await insert(ctx, { name: 'just.enqueued' });
    await insert(ctx, { name: 'done', state: 'completed', ageDays: 3 });

    const found = await findUnhandled(ctx.db, { names: ['job'], overdueSeconds: 60 });

    const { rows } = await ctx.adminPool.query(
      `SELECT name, min(run_at) AS oldest FROM queue.jobs GROUP BY name`,
    );
    const oldest = Object.fromEntries(rows.map((row) => [row.name, row.oldest as Date]));
    expect(found).toEqual([
      { name: 'renamed', count: 2, oldestRunAt: oldest.renamed },
      { name: 'typo', count: 1, oldestRunAt: oldest.typo },
    ]);
  });
});

describeBothModes('getJob', (ctx) => {
  it('should return the stored job', async () => {
    const result = await enqueue(ctx.db, defineJob<{ a: number }>('job'), { a: 1 });
    const id = result.status === 'enqueued' ? result.id : '';

    const record = await getJob(ctx.db, id);

    expect(record).toEqual({
      id,
      name: 'job',
      payload: { a: 1 },
      state: 'pending',
      attempts: 0,
      maxAttempts: 10,
      runAt: expect.any(Date),
      lastError: null,
      createdAt: expect.any(Date),
      finishedAt: null,
      slot: null,
    });
  });

  it.each(['999', 'abc', '', '1.5', '-1', '9223372036854775808'])(
    'should return null and keep the transaction usable when the id is "%s"',
    async (id) => {
      await withoutWaiting(ctx.pool, async (db) => {
        expect(await getJob(db, id)).toBeNull();
        expect((await db.query('SELECT 1')).rows).toHaveLength(1);
      });
    },
  );
});

describeBothModes('stats', (ctx) => {
  it('should count jobs per name and state with the earliest run time', async () => {
    await insert(ctx, { name: 'b', ageDays: 1 });
    await insert(ctx, { name: 'a', ageDays: 2 });
    await insert(ctx, { name: 'a', ageDays: 3 });
    await insert(ctx, { name: 'a', state: 'failed', ageDays: 4 });

    const result = await stats(ctx.db);

    expect(result.map(({ name, state, count }) => ({ name, state, count }))).toEqual([
      { name: 'a', state: 'failed', count: 1 },
      { name: 'a', state: 'pending', count: 2 },
      { name: 'b', state: 'pending', count: 1 },
    ]);
    const { rows } = await ctx.adminPool.query(
      `SELECT min(run_at) AS oldest FROM queue.jobs WHERE name = 'a' AND state = 'pending'`,
    );
    expect(result[1]?.oldestRunAt).toEqual(rows[0].oldest);
  });
});

describeBothModes('retryJob', (ctx) => {
  const failed = (dedupeKey: string | null = null) =>
    insert(ctx, { state: 'failed', ageDays: 1, attempts: 10, dedupeKey });

  it('should make a failed job pending again with all its attempts', async () => {
    const id = await failed();

    expect(await retryJob(ctx.db, id)).toBe('retried');

    expect(await getJob(ctx.db, id)).toMatchObject({
      state: 'pending',
      attempts: 0,
      finishedAt: null,
    });
    expect(await claimJobs(ctx.db, CLAIM)).toMatchObject([{ id, attempts: 1 }]);
  });

  it('should retry a job without a key while others without a key are pending', async () => {
    const id = await failed();
    await insert(ctx);

    expect(await retryJob(ctx.db, id)).toBe('retried');
  });

  it.each(['pending', 'running'])(
    'should report a duplicate and keep the transaction usable when its key is %s',
    async (state) => {
      const id = await failed('k');
      await insert(ctx, { state, dedupeKey: 'k' });

      await withoutWaiting(ctx.pool, async (db) => {
        expect(await retryJob(db, id)).toBe('deduplicated');
        expect((await db.query('SELECT 1')).rows).toHaveLength(1);
      });

      expect(await getJob(ctx.db, id)).toMatchObject({ state: 'failed' });
    },
  );

  const drivers: [string, (db: SqlExecutor) => SqlExecutor][] = [
    ['pg', (db) => db],
    [
      // Prisma wraps the database error and keeps the SQLSTATE in `meta.code`.
      'Prisma',
      (db) => ({
        query: <Row extends object>(sql: string, params?: readonly unknown[]) =>
          db.query<Row>(sql, params).catch((error: { code: string }) => {
            throw Object.assign(new Error('Raw query failed'), {
              code: 'P2010',
              meta: { code: error.code },
            });
          }),
      }),
    ],
  ];

  it.each(drivers)(
    'should report a duplicate with %s errors when the key is taken while it runs',
    async (_driver, wrap) => {
      const id = await failed('k');
      const other = await ctx.pool.connect();
      try {
        await other.query('BEGIN');
        // Not committed yet, so only the unique index can see it.
        await enqueue(fromPg(other), job, {}, { dedupeKey: 'k' });
        const outcome = retryJob(wrap(ctx.db), id);
        await waitForABlockedQuery(ctx);
        await other.query('COMMIT');

        expect(await outcome).toBe('deduplicated');
      } finally {
        other.release(true);
      }
    },
  );

  it('should report one retry when two connections retry the same job', async () => {
    const id = await failed('k');
    const first = await ctx.pool.connect();
    try {
      await first.query('BEGIN');
      expect(await retryJob(fromPg(first), id)).toBe('retried');
      const second = retryJob(ctx.db, id);
      await waitForABlockedQuery(ctx);
      await first.query('COMMIT');

      expect(await second).toBe('not_failed');
    } finally {
      first.release(true);
    }
  });

  it.each(['pending', 'running', 'completed'])(
    'should change nothing when the job is %s',
    async (state) => {
      const id = await insert(ctx, { state, attempts: 3 });

      expect(await retryJob(ctx.db, id)).toBe('not_failed');

      expect(await getJob(ctx.db, id)).toMatchObject({ state, attempts: 3 });
    },
  );

  it.each(['999', 'abc'])('should report a missing job when the id is "%s"', async (id) => {
    expect(await retryJob(ctx.db, id)).toBe('not_found');
  });
});
