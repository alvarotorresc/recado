import { readFile } from 'node:fs/promises';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { enqueue } from '../src/enqueue.js';
import { ConfigurationError } from '../src/errors.js';
import { fromPg } from '../src/executor.js';
import { defineJob, type JsonObject } from '../src/job.js';
import { describeBothModes, waitFor, type DatabaseContext } from './support/index.js';

const notice = defineJob<{ noticeId: string }>('notice.send');

const countJobs = async (ctx: DatabaseContext) => {
  const { rows } = await ctx.adminPool.query('SELECT count(*)::int AS count FROM queue.jobs');
  return rows[0].count as number;
};

const transaction = async <T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await work(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
};

describeBothModes('enqueue', (ctx) => {
  it('should store a pending job with its payload and options', async () => {
    const charge = defineJob<{ amount: number }>('charge', { maxAttempts: 3 });

    const result = await enqueue(ctx.db, charge, { amount: 5 });

    const { rows } = await ctx.adminPool.query(
      `SELECT id::text, name, payload, state, attempts, max_attempts, dedupe_key, slot,
              run_at = created_at AS runs_now
       FROM queue.jobs`,
    );
    expect(rows).toEqual([
      {
        id: result.status === 'enqueued' ? result.id : 'none',
        name: 'charge',
        payload: { amount: 5 },
        state: 'pending',
        attempts: 0,
        max_attempts: 3,
        dedupe_key: null,
        slot: null,
        runs_now: true,
      },
    ]);
  });

  it('should leave no job when the transaction is rolled back', async () => {
    await transaction(ctx.pool, async (client) => {
      await enqueue(fromPg(client), notice, { noticeId: 'a' });
    });

    expect(await countJobs(ctx)).toBe(0);
  });

  it('should keep the job when the transaction is committed', async () => {
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      await enqueue(fromPg(client), notice, { noticeId: 'a' });
      expect(await countJobs(ctx)).toBe(0);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    expect(await countJobs(ctx)).toBe(1);
  });

  it.each(['pending', 'running'])(
    'should deduplicate and keep the transaction usable when the key is %s',
    async (state) => {
      await enqueue(ctx.db, notice, { noticeId: 'a' }, { dedupeKey: 'k' });
      if (state === 'running') {
        await ctx.adminPool.query(
          `UPDATE queue.jobs
           SET state = 'running', lock_token = gen_random_uuid(), locked_until = now()`,
        );
      }

      const client = await ctx.pool.connect();
      try {
        await client.query('BEGIN');
        const db = fromPg(client);
        const repeated = await enqueue(db, notice, { noticeId: 'b' }, { dedupeKey: 'k' });
        expect(repeated).toEqual({ status: 'deduplicated' });
        const other = await enqueue(db, notice, { noticeId: 'c' }, { dedupeKey: 'other' });
        expect(other.status).toBe('enqueued');
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      expect(await countJobs(ctx)).toBe(2);
    },
  );

  it.each(['completed', 'failed'])(
    'should enqueue again when the job with that key is %s',
    async (state) => {
      await enqueue(ctx.db, notice, { noticeId: 'a' }, { dedupeKey: 'k' });
      await ctx.adminPool.query('UPDATE queue.jobs SET state = $1, finished_at = now()', [state]);

      const result = await enqueue(ctx.db, notice, { noticeId: 'b' }, { dedupeKey: 'k' });

      expect(result.status).toBe('enqueued');
      expect(await countJobs(ctx)).toBe(2);
    },
  );

  it('should not deduplicate across job names', async () => {
    await enqueue(ctx.db, notice, { noticeId: 'a' }, { dedupeKey: 'k' });

    const result = await enqueue(ctx.db, defineJob('other'), {}, { dedupeKey: 'k' });

    expect(result.status).toBe('enqueued');
  });

  describe.each(['read committed', 'repeatable read', 'serializable'])(
    'with two concurrent %s transactions',
    (isolation) => {
      it('should create a single job when both use the same key', async () => {
        const first = await ctx.pool.connect();
        const second = await ctx.pool.connect();
        try {
          // Both take their snapshot before either of them writes.
          for (const client of [first, second]) {
            await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
            await client.query('SELECT count(*) FROM queue.jobs');
          }
          const winner = await enqueue(
            fromPg(first),
            notice,
            { noticeId: 'a' },
            { dedupeKey: 'k' },
          );
          expect(winner.status).toBe('enqueued');

          const loser = enqueue(fromPg(second), notice, { noticeId: 'b' }, { dedupeKey: 'k' }).then(
            (result) => ({ result, code: undefined }),
            (error: { code?: string }) => ({ result: undefined, code: error.code }),
          );
          await waitFor(
            async () => {
              const { rows } = await ctx.adminPool.query(
                `SELECT 1 FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'`,
              );
              return rows.length > 0;
            },
            { message: 'the second transaction to block on the first' },
          );
          await first.query('COMMIT');

          if (isolation === 'read committed') {
            expect(await loser).toEqual({ result: { status: 'deduplicated' }, code: undefined });
          } else {
            // serialization_failure: an ordinary error the application already retries.
            expect(await loser).toEqual({ result: undefined, code: '40001' });
          }
          await second.query('ROLLBACK');
        } finally {
          first.release(true);
          second.release(true);
        }

        expect(await countJobs(ctx)).toBe(1);
      });
    },
  );

  it('should store the exact instant when runAt is in the future', async () => {
    const runAt = new Date('2031-03-30T01:30:00.123Z');

    await enqueue(ctx.db, notice, { noticeId: 'a' }, { runAt });

    const { rows } = await ctx.adminPool.query('SELECT run_at FROM queue.jobs');
    expect(rows).toEqual([{ run_at: runAt }]);
  });

  it.each([
    ['an array', [1]],
    ['a string', 'text'],
    ['null', null],
    ['undefined', undefined],
    ['a date', new Date(0)],
  ])(
    'should reject the payload without breaking the transaction when it is %s',
    async (_case, payload) => {
      await transaction(ctx.pool, async (client) => {
        await expect(
          enqueue(fromPg(client), notice, payload as unknown as { noticeId: string }),
        ).rejects.toThrow(ConfigurationError);

        const { rows } = await client.query('SELECT 1 AS alive');
        expect(rows).toEqual([{ alive: 1 }]);
      });
    },
  );

  it('should reject runAt when it is not a valid date', async () => {
    await expect(
      enqueue(ctx.db, notice, { noticeId: 'a' }, { runAt: new Date('nope') }),
    ).rejects.toThrow(ConfigurationError);
  });

  it('should keep special characters when they are part of the payload', async () => {
    const payload: JsonObject = { text: `O'Brien "x" \\ ñ 🎉`, nested: { list: [1, null, true] } };

    await enqueue(ctx.db, defineJob('echo'), payload, { dedupeKey: `'); DROP TABLE x; --` });

    const { rows } = await ctx.adminPool.query('SELECT payload, dedupe_key FROM queue.jobs');
    expect(rows).toEqual([{ payload, dedupe_key: `'); DROP TABLE x; --` }]);
  });
});

describeBothModes('queue.enqueue', (ctx) => {
  it('should enqueue a job when called from SQL with only a name', async () => {
    const { rows } = await ctx.pool.query(
      `SELECT job_id::text, deduplicated FROM queue.enqueue('from.sql')`,
    );

    const stored = await ctx.adminPool.query(
      `SELECT id::text, payload, max_attempts, run_at <= now() AS due FROM queue.jobs`,
    );
    expect(rows).toEqual([{ job_id: stored.rows[0].id, deduplicated: false }]);
    expect(stored.rows).toEqual([{ id: rows[0].job_id, payload: {}, max_attempts: 10, due: true }]);
  });

  it('should report a duplicate without an identifier when the key is taken', async () => {
    const sql = `SELECT job_id, deduplicated
                 FROM queue.enqueue('from.sql', '{"a":1}', NULL, 'k', 2)`;
    await ctx.pool.query(sql);

    const { rows } = await ctx.pool.query(sql);

    expect(rows).toEqual([{ job_id: null, deduplicated: true }]);
    expect(await countJobs(ctx)).toBe(1);
  });

  it('should store the slot when one is given', async () => {
    const slot = new Date('2027-01-03T19:00:00.000Z');

    await ctx.pool.query(`SELECT * FROM queue.enqueue('weekly', p_slot => $1::text::timestamptz)`, [
      slot.toISOString(),
    ]);

    const { rows } = await ctx.adminPool.query('SELECT slot FROM queue.jobs');
    expect(rows).toEqual([{ slot }]);
  });

  it.each(['[1]', '"text"', '1', 'null'])(
    'should reject the payload when it is %s',
    async (payload) => {
      await expect(
        ctx.pool.query(`SELECT * FROM queue.enqueue('from.sql', $1::text::jsonb)`, [payload]),
      ).rejects.toMatchObject({ code: '23514' });
    },
  );
});

describeBothModes('queue schema', (ctx) => {
  it('should keep jobs and the installed version when the migration is applied again', async () => {
    const sql = await readFile(new URL('../sql/0001_init.sql', import.meta.url), 'utf8');
    await enqueue(ctx.db, defineJob('kept'), {});
    await ctx.adminPool.query('UPDATE queue.meta SET version = 99');

    try {
      await ctx.pool.query(sql);

      const { rows } = await ctx.adminPool.query(
        'SELECT version, (SELECT count(*)::int FROM queue.jobs) AS jobs FROM queue.meta',
      );
      expect(rows).toEqual([{ version: 99, jobs: 1 }]);
    } finally {
      await ctx.adminPool.query('UPDATE queue.meta SET version = 1');
    }
  });

  it('should record the installed version', async () => {
    const { rows } = await ctx.db.query('SELECT version FROM queue.meta');

    expect(rows).toEqual([{ version: 1 }]);
  });

  it('should enable row level security on every table', async () => {
    const { rows } = await ctx.adminPool.query(
      `SELECT relname, relrowsecurity FROM pg_class
       WHERE relnamespace = 'queue'::regnamespace AND relkind = 'r' ORDER BY relname`,
    );

    expect(rows).toEqual(
      ['jobs', 'meta', 'schedules'].map((relname) => ({ relname, relrowsecurity: true })),
    );
  });

  it('should give no privileges on the schema or the function to other roles', async () => {
    const { rows } = await ctx.adminPool.query(
      `SELECT
         (SELECT count(*)::int FROM pg_namespace n, aclexplode(n.nspacl) a
          WHERE n.nspname = 'queue' AND a.grantee = 0) AS schema_public,
         (SELECT count(*)::int FROM pg_proc p, aclexplode(coalesce(p.proacl,
            acldefault('f', p.proowner))) a
          WHERE p.pronamespace = 'queue'::regnamespace AND a.grantee = 0) AS function_public`,
    );

    expect(rows).toEqual([{ schema_public: 0, function_public: 0 }]);
  });
});
