// The database stops, crashes and hangs while jobs are being enqueued and run.
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { enqueue, fromPg } from '../../src/index.js';
import {
  createPool,
  describeBothModes,
  startDatabase,
  stopDatabase,
  waitFor,
} from '../support/index.js';
import {
  byJob,
  count,
  createFleet,
  createWitness,
  dockerDatabase,
  drained,
  note,
  overlaps,
  readJobs,
  readRuns,
} from './support/harness.js';
import { payloadOf, work } from './support/jobs.js';
import { rng } from './support/seed.js';

const PROCESSES = 4;
const PRODUCERS = 6;
const LEASE_SECONDS = 5;

type Fate = 'committed' | 'rolled back' | 'refused' | 'unknown';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeBothModes('database outage', (ctx) => {
  const fleet = createFleet();
  let app: pg.Pool;

  beforeAll(() => {
    app = createPool(ctx.connectionString, PRODUCERS);
  });
  afterAll(() => app.end());
  beforeEach(async () => {
    await createWitness(ctx.pool);
    await ctx.pool.query('CREATE TABLE IF NOT EXISTS app_rows (tag text PRIMARY KEY)');
    await ctx.pool.query('TRUNCATE app_rows');
  });
  afterEach(() => fleet.killAll());

  it('should keep the workers alive and lose no committed job', async () => {
    const random = rng(`outage ${ctx.mode}`);
    const procs = Array.from({ length: PROCESSES }, () =>
      fleet.worker(ctx.connectionString, { options: { leaseSeconds: LEASE_SECONDS } }),
    );
    await Promise.all(procs.map((proc) => proc.ready()));

    // Each producer writes a row of the application and its job in one transaction.
    const fates = new Map<string, Fate>();
    let producing = true;
    const produce = async (producer: number) => {
      for (let n = 0; producing; n += 1) {
        const tag = `${producer}-${n}`;
        const dice = random();
        const ms = random() < 0.03 ? random.between(2000, 7000) : random.between(5, 300);
        let client: pg.PoolClient | undefined;
        let committing = false;
        try {
          client = await app.connect();
          await client.query('BEGIN');
          await client.query('INSERT INTO app_rows VALUES ($1)', [tag]);
          await enqueue(fromPg(client), work, payloadOf({ ms, tag }));
          if (dice < 0.1) {
            await client.query('ROLLBACK');
            fates.set(tag, 'rolled back');
          } else {
            // A failed statement turns the COMMIT that follows into a rollback.
            if (dice < 0.2) await client.query('SELECT 1 / 0').catch(() => {});
            committing = true;
            const { command } = await client.query('COMMIT');
            fates.set(tag, command === 'COMMIT' ? 'committed' : 'rolled back');
          }
          client.release();
        } catch {
          // Without an answer to the COMMIT, it may have happened or not.
          fates.set(tag, committing && dice >= 0.2 ? 'unknown' : 'refused');
          client?.release(true);
          await pause(200);
        }
        await pause(random.between(0, 60));
      }
    };
    const producers = Array.from({ length: PRODUCERS }, (_, n) => produce(n));

    const progress = async (jobs: number) => {
      const target = (await count(ctx.adminPool, `state = 'completed'`)) + jobs;
      await waitFor(async () => (await count(ctx.adminPool, `state = 'completed'`)) >= target, {
        timeoutMs: 120_000,
        intervalMs: 200,
        message: `${jobs} more completed jobs`,
      }).catch((error: unknown) => {
        throw new Error(`${(error as Error).message}\n${fleet.report()}`);
      });
    };
    const dead = () => procs.filter((proc) => proc.exit).map((proc) => proc.report());

    try {
      await progress(200);
      await stopDatabase();
      // The length of the outage is what is being tested, not a wait for something.
      await pause(2000);
      await startDatabase();
      await progress(200);
      expect(dead()).toEqual([]);

      await stopDatabase({ kill: true });
      await pause(LEASE_SECONDS * 1000 + 3000);
      await startDatabase();
      await progress(200);
      expect(dead()).toEqual([]);

      await dockerDatabase('pause');
      try {
        await pause(LEASE_SECONDS * 1000 + 3000);
      } finally {
        await dockerDatabase('unpause');
      }
      await progress(200);
      expect(dead()).toEqual([]);

      await stopDatabase({ kill: true });
      await startDatabase();
      await progress(200);
    } finally {
      producing = false;
      await startDatabase();
      await Promise.all(producers);
    }
    await drained(ctx.adminPool, 180_000, fleet);
    expect(dead()).toEqual([]);

    const { rows: appRows } = await ctx.adminPool.query<{ tag: string }>(
      'SELECT tag FROM app_rows',
    );
    const { rows: jobRows } = await ctx.adminPool.query<{ tag: string }>(
      `SELECT payload->>'tag' AS tag FROM queue.jobs`,
    );
    const inApp = new Set(appRows.map((row) => row.tag));
    const queued = new Set(jobRows.map((row) => row.tag));
    const of = (fate: Fate) => [...fates].filter(([, value]) => value === fate).map(([tag]) => tag);
    const runs = await readRuns(ctx.adminPool);
    // An execution cut off from the database holds no live lease, so this is informative.
    const simultaneous = overlaps(runs);
    note(
      `${ctx.mode}: ${of('committed').length} committed, ${of('rolled back').length} rolled ` +
        `back, ${of('refused').length} refused, ${of('unknown').length} unknown; ` +
        `${runs.length} executions; overlaps: ${simultaneous.length} ` +
        `(longest ${Math.max(0, ...simultaneous.map((o) => o.ms))} ms)`,
    );
    // All or nothing, whatever happened to the transaction.
    expect([...queued].sort()).toEqual([...inApp].sort());
    expect(of('committed').filter((tag) => !queued.has(tag))).toEqual([]);
    expect([...of('rolled back'), ...of('refused')].filter((tag) => queued.has(tag))).toEqual([]);

    const jobs = await readJobs(ctx.adminPool);
    expect(jobs.filter((job) => job.state !== 'completed')).toEqual([]);
    const perJob = byJob(runs);
    expect(jobs.filter((job) => !perJob.get(job.id)?.some((run) => run.how === 'done'))).toEqual(
      [],
    );
    // A second either way: an overloaded machine fires timers late.
    expect(overlaps(runs, new Map(), { toleranceMs: 1000 }), fleet.report()).toEqual([]);
  }, 600_000);
});
