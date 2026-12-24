// A worker's side of the store: claiming jobs and reporting on the ones it holds.
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { enqueue } from '../src/enqueue.js';
import { fromPg, type SqlExecutor } from '../src/executor.js';
import { defineJob } from '../src/job.js';
import {
  claimJobs,
  completeJob,
  failJob,
  reapExpired,
  releaseJob,
  renewLease,
} from '../src/store.js';
import type { ClaimedJob, JobRef } from '../src/types.js';
import { describeBothModes, type DatabaseContext } from './support/index.js';

const job = defineJob('job');
const once = defineJob('once', { maxAttempts: 1 });
const CLAIM = { names: ['job', 'once'], limit: 10, leaseSeconds: 60, workerId: 'worker-1' };

const insertPending = (ctx: DatabaseContext, count: number) =>
  ctx.adminPool.query(`INSERT INTO queue.jobs (name) SELECT 'job' FROM generate_series(1, $1)`, [
    count,
  ]);

const claimOne = async (ctx: DatabaseContext, definition = job): Promise<ClaimedJob> => {
  await enqueue(ctx.db, definition, {});
  const [claimed] = await claimJobs(ctx.db, CLAIM);
  if (!claimed) {
    throw new Error('Nothing was claimed');
  }
  return claimed;
};

const expireLease = (ctx: DatabaseContext, id: string) =>
  ctx.adminPool.query(
    `UPDATE queue.jobs SET locked_until = now() - interval '1 second' WHERE id = $1`,
    [id],
  );

/** The row, with its times as offsets from the last change so they are exact. */
const readRow = async (ctx: DatabaseContext, id: string) => {
  const { rows } = await ctx.adminPool.query(
    `SELECT state, attempts, last_error, lock_token, locked_by, locked_until,
       finished_at IS NOT NULL AS finished,
       extract(epoch FROM run_at - updated_at)::float8 AS run_in,
       updated_at > '2001-01-01' AS touched
     FROM queue.jobs WHERE id = $1`,
    [id],
  );
  return rows[0] as Record<string, unknown>;
};

const forgetLastUpdate = (ctx: DatabaseContext) =>
  ctx.adminPool.query(`UPDATE queue.jobs SET updated_at = '2000-01-01'`);

const NO_LEASE = { lock_token: null, locked_by: null, locked_until: null, touched: true };

/** Holds a transaction open around `work`, so that its row locks stay taken meanwhile. */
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

const inTransaction = async <T>(
  pool: pg.Pool,
  settings: string[],
  work: (db: SqlExecutor) => Promise<T>,
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const setting of settings) {
      await client.query(`SET LOCAL ${setting}`);
    }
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

/** Runs one operation that errors, instead of hanging, if it has to wait for a row lock. */
const withoutWaiting = <T>(pool: pg.Pool, work: (db: SqlExecutor) => Promise<T>) =>
  inTransaction(pool, [`lock_timeout = '2s'`], work);

describeBothModes('claimJobs', (ctx) => {
  it('should return the job with its data and lease it to the worker', async () => {
    const slot = new Date('2027-01-03T19:00:00.000Z');
    await ctx.pool.query(
      `SELECT * FROM queue.enqueue('job', '{"a":1}', p_max_attempts => 3,
         p_slot => $1::text::timestamptz)`,
      [slot.toISOString()],
    );

    const claimed = await claimJobs(ctx.db, { ...CLAIM, leaseSeconds: 90 });

    const { rows } = await ctx.adminPool.query(
      `SELECT id::text, state, attempts, lock_token::text, locked_by, run_at, created_at,
         extract(epoch FROM locked_until - updated_at)::float8 AS lease
       FROM queue.jobs`,
    );
    expect(claimed).toEqual([
      {
        id: rows[0].id,
        name: 'job',
        payload: { a: 1 },
        attempts: 1,
        maxAttempts: 3,
        lockToken: rows[0].lock_token,
        runAt: rows[0].run_at,
        createdAt: rows[0].created_at,
        slot,
      },
    ]);
    expect(rows[0]).toMatchObject({
      state: 'running',
      attempts: 1,
      locked_by: 'worker-1',
      lease: 90,
    });
  });

  it('should give each claimed job its own token', async () => {
    await insertPending(ctx, 3);

    const claimed = await claimJobs(ctx.db, CLAIM);

    expect(new Set(claimed.map(({ lockToken }) => lockToken)).size).toBe(3);
  });

  it('should take the jobs due first, in order, when there are more than the limit', async () => {
    await ctx.adminPool.query(
      `INSERT INTO queue.jobs (name, run_at)
       SELECT 'job', now() - make_interval(mins => minutes)
       FROM unnest(ARRAY[1, 5, 3, 4, 2]) AS minutes`,
    );

    const claimed = await claimJobs(ctx.db, { ...CLAIM, limit: 3 });

    expect(claimed.map(({ id }) => id)).toEqual(['2', '4', '3']);
  });

  it.each([1, 4, 50])(
    'should never take more than %i when the table holds 1,000 analyzed jobs',
    async (limit) => {
      await insertPending(ctx, 1000);
      await ctx.adminPool.query('ANALYZE queue.jobs');

      const claimed = await claimJobs(ctx.db, { ...CLAIM, limit });

      const { rows } = await ctx.adminPool.query(
        `SELECT count(*)::int AS running FROM queue.jobs WHERE state = 'running'`,
      );
      expect(claimed).toHaveLength(limit);
      expect(rows).toEqual([{ running: limit }]);
    },
  );

  // Postgres may pick this kind of plan on its own; here the other ones are ruled out. A
  // locking query that is run again for each row would take the whole table.
  it('should not take more than the limit under a nested loop plan', async () => {
    await insertPending(ctx, 100);
    const nestedLoopsOnly = ['hashjoin', 'mergejoin', 'material', 'hashagg', 'sort'].map(
      (node) => `enable_${node} = off`,
    );

    const claimed = await inTransaction(ctx.pool, [...nestedLoopsOnly, 'jit = off'], (db) =>
      claimJobs(db, { ...CLAIM, limit: 4 }),
    );

    expect(claimed).toHaveLength(4);
  });

  it('should read only the jobs it takes, however long the queue is', async () => {
    // What the planner knows is from when the queue was empty, as before any sudden backlog.
    await ctx.pool.query('ANALYZE queue.jobs');
    await ctx.pool.query(`SELECT queue.enqueue('job') FROM generate_series(1, 5000)`);
    const client = await ctx.pool.connect();
    // Counts of the session, which may include earlier transactions: only the change matters.
    const rowsRead = async () => {
      const { rows } = await client.query<{ read: number }>(
        `SELECT (seq_tup_read + idx_tup_fetch)::int AS read
         FROM pg_stat_xact_user_tables WHERE relid = 'queue.jobs'::regclass`,
      );
      return rows[0]!.read;
    };
    try {
      await client.query('BEGIN');
      const before = await rowsRead();
      const claimed = await claimJobs(fromPg(client), { ...CLAIM, limit: 2 });

      expect(claimed).toHaveLength(2);
      expect((await rowsRead()) - before).toBeLessThan(10);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('should leave a job alone when its time has not come', async () => {
    await enqueue(ctx.db, job, {}, { runAt: new Date(Date.now() + 3_600_000) });

    expect(await claimJobs(ctx.db, CLAIM)).toEqual([]);
  });

  it('should leave jobs of other names alone', async () => {
    await enqueue(ctx.db, defineJob('someone.else'), {});

    expect(await claimJobs(ctx.db, CLAIM)).toEqual([]);
  });

  it('should skip the jobs another connection is claiming instead of waiting', async () => {
    await insertPending(ctx, 5);
    let held: ClaimedJob[] = [];

    const others = await whileLocking(
      ctx.pool,
      async (db) => {
        held = await claimJobs(db, { ...CLAIM, limit: 2 });
      },
      () => withoutWaiting(ctx.pool, (db) => claimJobs(db, CLAIM)),
    );

    expect(held.map(({ id }) => id)).toEqual(['1', '2']);
    expect(others.map(({ id }) => id)).toEqual(['3', '4', '5']);
  });

  it('should give every job to exactly one of many concurrent claimers', async () => {
    await insertPending(ctx, 200);

    const claimer = async (workerId: string) => {
      const ids: string[] = [];
      for (;;) {
        const claimed = await claimJobs(ctx.db, { ...CLAIM, limit: 7, workerId });
        if (claimed.length === 0) {
          return ids;
        }
        ids.push(...claimed.map(({ id }) => id));
      }
    };
    const ids = (await Promise.all(Array.from({ length: 8 }, (_, i) => claimer(`w${i}`)))).flat();

    expect(ids).toHaveLength(200);
    expect(new Set(ids).size).toBe(200);
  });
});

describeBothModes('completeJob', (ctx) => {
  it('should mark the job completed and clear its lease', async () => {
    const claimed = await claimOne(ctx);
    await forgetLastUpdate(ctx);

    expect(await completeJob(ctx.db, claimed)).toBe(true);

    expect(await readRow(ctx, claimed.id)).toMatchObject({
      state: 'completed',
      finished: true,
      ...NO_LEASE,
    });
  });
});

describeBothModes('failJob', (ctx) => {
  it('should schedule a retry when the job has attempts left', async () => {
    const claimed = await claimOne(ctx);
    await forgetLastUpdate(ctx);

    const outcome = await failJob(ctx.db, { ...claimed, error: 'boom', retryInSeconds: 12.5 });

    expect(outcome).toBe('retrying');
    expect(await readRow(ctx, claimed.id)).toMatchObject({
      state: 'pending',
      attempts: 1,
      last_error: 'boom',
      finished: false,
      run_in: 12.5,
      ...NO_LEASE,
    });
  });

  it('should fail the job when it was its only attempt', async () => {
    const claimed = await claimOne(ctx, once);
    await forgetLastUpdate(ctx);

    const outcome = await failJob(ctx.db, { ...claimed, error: 'boom', retryInSeconds: 5 });

    expect(outcome).toBe('failed');
    expect(await readRow(ctx, claimed.id)).toMatchObject({
      state: 'failed',
      finished: true,
      ...NO_LEASE,
    });
  });

  it('should fail the job for good when no retry delay is given', async () => {
    const claimed = await claimOne(ctx);

    const outcome = await failJob(ctx.db, { ...claimed, error: 'boom', retryInSeconds: null });

    expect(outcome).toBe('failed');
    expect(await readRow(ctx, claimed.id)).toMatchObject({ state: 'failed', finished: true });
  });
});

describeBothModes('releaseJob', (ctx) => {
  it('should make the job due at once when it has attempts left', async () => {
    const claimed = await claimOne(ctx);
    await forgetLastUpdate(ctx);

    const outcome = await releaseJob(ctx.db, { ...claimed, error: 'shutting down' });

    expect(outcome).toBe('released');
    expect(await readRow(ctx, claimed.id)).toMatchObject({
      state: 'pending',
      attempts: 1,
      last_error: 'shutting down',
      finished: false,
      run_in: 0,
      ...NO_LEASE,
    });
  });

  it('should fail the job when it was its only attempt', async () => {
    const claimed = await claimOne(ctx, once);
    await forgetLastUpdate(ctx);

    const outcome = await releaseJob(ctx.db, { ...claimed, error: 'shutting down' });

    expect(outcome).toBe('failed');
    expect(await readRow(ctx, claimed.id)).toMatchObject({
      state: 'failed',
      finished: true,
      ...NO_LEASE,
    });
    expect(await claimJobs(ctx.db, CLAIM)).toEqual([]);
  });
});

describeBothModes('renewLease', (ctx) => {
  it('should extend the lease from now', async () => {
    const claimed = await claimOne(ctx);
    await expireLease(ctx, claimed.id);

    expect(await renewLease(ctx.db, { ...claimed, leaseSeconds: 45 })).toBe(true);

    const { rows } = await ctx.adminPool.query(
      `SELECT extract(epoch FROM locked_until - updated_at)::float8 AS lease FROM queue.jobs`,
    );
    expect(rows).toEqual([{ lease: 45 }]);
  });
});

describeBothModes('a stale lock token', (ctx) => {
  it.each<[string, (ref: JobRef) => Promise<unknown>, unknown]>([
    ['complete', (ref) => completeJob(ctx.db, ref), false],
    ['fail', (ref) => failJob(ctx.db, { ...ref, error: 'late', retryInSeconds: null }), 'lost'],
    ['renew', (ref) => renewLease(ctx.db, { ...ref, leaseSeconds: 3600 }), false],
    ['release', (ref) => releaseJob(ctx.db, { ...ref, error: 'late' }), 'lost'],
  ])('should not %s a job another worker has claimed since', async (_name, operation, answer) => {
    const stale = await claimOne(ctx);
    await expireLease(ctx, stale.id);
    await reapExpired(ctx.db, { limit: 10 });
    const [current] = await claimJobs(ctx.db, { ...CLAIM, workerId: 'worker-2' });
    const before = await readRow(ctx, stale.id);

    expect(await operation(stale)).toBe(answer);

    expect(await readRow(ctx, stale.id)).toEqual(before);
    expect(current?.lockToken).not.toBe(stale.lockToken);
    expect(await completeJob(ctx.db, current!)).toBe(true);
  });

  it('should report a finished job as lost when its own worker reports it again', async () => {
    const claimed = await claimOne(ctx);
    await completeJob(ctx.db, claimed);

    expect(await completeJob(ctx.db, claimed)).toBe(false);
    expect(await renewLease(ctx.db, { ...claimed, leaseSeconds: 60 })).toBe(false);
    expect(await releaseJob(ctx.db, { ...claimed, error: 'late' })).toBe('lost');
  });
});

describeBothModes('the stored error', (ctx) => {
  const writers = {
    failJob: (ref: JobRef, error: string) =>
      failJob(ctx.db, { ...ref, error, retryInSeconds: null }),
    releaseJob: (ref: JobRef, error: string) => releaseJob(ctx.db, { ...ref, error }),
  };

  describe.each(Object.entries(writers))('written by %s', (_name, write) => {
    it.each([
      ['be cut at 2,000 characters', 'x'.repeat(5000), 'x'.repeat(2000)],
      // The odd offset puts the 2,000th character across a UTF-16 boundary.
      ['keep whole characters at the cut', `a${'🎉'.repeat(2500)}`, `a${'🎉'.repeat(1999)}`],
      ['keep line breaks up to the cut', 'é\n'.repeat(1500), 'é\n'.repeat(1000)],
      ['drop the NUL characters Postgres rejects', 'bad\0byte\0', 'badbyte'],
    ])('should %s', async (_case, error, stored) => {
      const claimed = await claimOne(ctx);

      await write(claimed, error);

      expect((await readRow(ctx, claimed.id)).last_error).toBe(stored);
    });
  });
});
