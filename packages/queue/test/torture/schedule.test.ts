// Several processes with the same schedules, and two versions of an application at once.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { describeBothModes, waitFor } from '../support/index.js';
import { count, createFleet, createWitness, note, type Proc } from './support/harness.js';
import type { WorkerConfig } from './support/config.js';
import { work } from './support/jobs.js';

const PROCESSES = 5;
const NAMES = ['s0', 's1', 's2', 's3', 's4'];
const ROUNDS = 20;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const schedule = (name: string, cron: string, timezone = 'UTC', version = 1) => ({
  name,
  cron,
  timezone,
  job: work.name,
  payload: { schedule: name, version },
});

const everyMinute: NonNullable<WorkerConfig['schedules']> = NAMES.map((name) =>
  schedule(name, '* * * * *'),
);

describeBothModes('schedules', (ctx) => {
  const fleet = createFleet();
  beforeEach(() => createWitness(ctx.pool));
  afterEach(async () => {
    await fleet.killAll();
    await ctx.adminPool.query('DROP TRIGGER IF EXISTS slow_fire ON queue.schedules');
  });

  const startWorkers = async (
    howMany: number,
    schedules: WorkerConfig['schedules'],
    tag = 'S',
  ): Promise<Proc[]> => {
    const procs = Array.from({ length: howMany }, () =>
      fleet.worker(ctx.connectionString, { tag, schedules }),
    );
    await Promise.all(procs.map((proc) => proc.ready()));
    return procs;
  };

  /** Jobs per schedule and scheduled time. */
  const fired = async () => {
    const { rows } = await ctx.adminPool.query<{
      name: string;
      slot: Date;
      n: number;
      version: number;
      lateMs: number;
    }>(
      `SELECT payload->>'schedule' AS name, slot, count(*)::int AS n,
         max((payload->>'version')::int) AS version,
         max(extract(epoch FROM created_at - slot) * 1000)::float8 AS "lateMs"
       FROM queue.jobs GROUP BY 1, 2 ORDER BY 1, 2`,
    );
    return rows;
  };

  /** Moves last_slot back: the same as time having passed for the schedule. */
  const rewind = (to: string) =>
    ctx.adminPool.query(`UPDATE queue.schedules SET last_slot = ${to}`);
  const thisMinute = `date_trunc('minute', now()) - interval '1 millisecond'`;

  /**
   * Deletes the jobs and rewinds in one step. In two, a real minute could begin in between:
   * its job would be created, and then asked for a second time.
   */
  const startOver = (to = thisMinute) =>
    ctx.adminPool.query(`
      BEGIN;
      LOCK TABLE queue.schedules IN SHARE ROW EXCLUSIVE MODE;
      DELETE FROM queue.jobs;
      UPDATE queue.schedules SET last_slot = ${to.replace('now()', 'clock_timestamp()')};
      COMMIT`);

  const eachFired = (names: string[]) =>
    waitFor(
      async () => {
        const rows = await fired();
        const done = (await count(ctx.adminPool, `state <> 'completed'`)) === 0;
        return done && names.every((name) => rows.some((row) => row.name === name));
      },
      { timeoutMs: 60_000, message: `a job of each of ${names.join(', ')}` },
    );

  it(`should create one job per scheduled time with ${PROCESSES} processes`, async () => {
    await startWorkers(PROCESSES, everyMinute);
    // Whoever fires keeps the row locked for a while, so that all the others pile up on it.
    await ctx.adminPool.query(`
      CREATE OR REPLACE FUNCTION public.slow_fire() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_catalog.pg_sleep(0.15); RETURN NEW; END $$`);
    await ctx.adminPool.query(`
      CREATE TRIGGER slow_fire AFTER UPDATE ON queue.schedules FOR EACH ROW
      WHEN (NEW.last_slot > OLD.last_slot) EXECUTE FUNCTION public.slow_fire()`);

    let jobs = 0;
    let waiters = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
      await startOver();
      let watching = true;
      const watch = (async () => {
        while (watching) {
          const { rows } = await ctx.adminPool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          waiters = Math.max(waiters, rows[0]!.n);
          await pause(20);
        }
      })();
      await eachFired(NAMES);
      // Room for a second, wrong job to show up: several polls of every process.
      await pause(400);
      watching = false;
      await watch;
      const rows = await fired();
      expect(rows.filter((row) => row.n !== 1)).toEqual([]);
      jobs += rows.length;
    }
    note(
      `${ctx.mode}: ${ROUNDS} rounds, ${jobs} jobs, never two for a time; ` +
        `up to ${waiters} processes waiting on the same row`,
    );
    expect(waiters).toBeGreaterThanOrEqual(2);
    expect(jobs).toBeLessThanOrEqual((ROUNDS + 2) * NAMES.length);
  }, 300_000);

  it('should create a single job after having been down for many times', async () => {
    const first = await startWorkers(PROCESSES, everyMinute);
    for (const proc of first) proc.signal('SIGTERM');
    await Promise.all(first.map((proc) => proc.exited));
    await startOver(`now() - interval '365 days'`);
    const { rows: before } = await ctx.adminPool.query<{ now: Date }>(
      `SELECT date_trunc('minute', now()) AS now`,
    );

    await startWorkers(PROCESSES, everyMinute);
    await eachFired(NAMES);
    await pause(1000);

    const rows = await fired();
    for (const name of NAMES) {
      const slots = rows.filter((row) => row.name === name);
      expect(slots.every((row) => row.n === 1 && row.slot >= before[0]!.now)).toBe(true);
      // A second one only if a minute went by while the test was starting.
      expect(slots.length).toBeLessThanOrEqual(3);
    }
  }, 300_000);

  it('should follow the version that started last, and never the older cron', async () => {
    const yearly = '0 0 1 1 *';
    const older = [schedule('v', '* * * * *'), schedule('z', '0 12 * * *')];
    const newer = [schedule('v', yearly, 'UTC', 2), schedule('z', '0 12 * * *', 'Asia/Tokyo', 2)];
    await startWorkers(2, older, 'OLD');
    await startWorkers(3, newer, 'NEW');
    await ctx.adminPool.query('DELETE FROM queue.jobs');

    for (let round = 0; round < 5; round += 1) {
      await rewind(thisMinute);
      await pause(700);
      // The old processes are due every minute, but the row is no longer theirs.
      expect((await fired()).filter((row) => row.name === 'v')).toEqual([]);
    }

    await startOver(`now() - interval '2 years'`);
    await eachFired(['v', 'z']);
    await pause(700);
    const newest = await fired();
    expect(newest.map((row) => [row.name, row.n, row.version])).toEqual([
      ['v', 1, 2],
      ['z', 1, 2],
    ]);
    expect(newest[0]!.slot.toISOString()).toMatch(/-01-01T00:00:00\.000Z$/);
    // Noon in Tokyo, not in UTC.
    expect(newest[1]!.slot.getUTCHours()).toBe(3);

    // An old process restarts after the new ones: now it is the last one.
    await startWorkers(1, older, 'OLD');
    await startOver(`now() - interval '2 days'`);
    await eachFired(['v', 'z']);
    await pause(700);
    const rolledBack = await fired();
    expect(rolledBack.every((row) => row.n === 1 && row.version === 1)).toBe(true);
    expect(rolledBack.find((row) => row.name === 'z')!.slot.getUTCHours()).toBe(12);
  }, 300_000);

  it('should create one job for each real minute that goes by', async () => {
    await startWorkers(PROCESSES, everyMinute);
    const { rows: from } = await ctx.adminPool.query<{ last: Date }>(
      'SELECT min(last_slot) AS last FROM queue.schedules',
    );
    const MINUTES = 2;
    await waitFor(
      async () => {
        const rows = await fired();
        return NAMES.every((name) => rows.filter((row) => row.name === name).length >= MINUTES);
      },
      { timeoutMs: 240_000, intervalMs: 500, message: `${MINUTES} minute boundaries` },
    );
    await pause(1000);

    const rows = await fired();
    const firstSlot = Math.floor(from[0]!.last.getTime() / 60_000 + 1) * 60_000;
    note(
      `${ctx.mode}: real minutes, job created at most ` +
        `${Math.max(...rows.map((row) => row.lateMs)).toFixed(0)} ms after its time`,
    );
    for (const name of NAMES) {
      const slots = rows.filter((row) => row.name === name);
      expect(slots.map((row) => row.n)).toEqual(slots.map(() => 1));
      // No gaps and no extras.
      expect(slots.map((row) => row.slot.getTime())).toEqual(
        slots.map((_, n) => firstSlot + n * 60_000),
      );
    }
  }, 300_000);
});
