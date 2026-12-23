// Processes killed at random while their handlers run, under load.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { enqueue } from '../../src/index.js';
import { describeBothModes, waitFor } from '../support/index.js';
import {
  byJob,
  count,
  createFleet,
  createWitness,
  drained,
  note,
  overlaps,
  readJobs,
  readRuns,
  type Proc,
} from './support/harness.js';
import { once, payloadOf, work } from './support/jobs.js';
import { rng } from './support/seed.js';

const PROCESSES = 6;
const WORK = 700;
const ONCE = 250;
const KILLS = 25;
const LEASE_SECONDS = 4;

describeBothModes('SIGKILL', (ctx) => {
  const fleet = createFleet();
  beforeEach(() => createWitness(ctx.pool));
  afterEach(() => fleet.killAll());

  it('should finish every job, with no overlap and no second run of single-attempt jobs', async () => {
    const random = rng(`sigkill ${ctx.mode}`);
    const jobs = [
      ...Array.from({ length: WORK }, () => work),
      ...Array.from({ length: ONCE }, () => once),
    ]
      .map((job) => ({ job, order: random() }))
      .sort((a, b) => a.order - b.order);
    for (const { job } of jobs) {
      // A few outlive the lease, so that they depend on its renewal.
      const ms = random() < 0.02 ? random.between(5000, 9000) : random.between(20, 600);
      await enqueue(ctx.db, job, payloadOf({ ms }));
    }

    const spawnOne = () =>
      fleet.worker(ctx.connectionString, {
        handle: [work.name, once.name],
        options: { leaseSeconds: LEASE_SECONDS },
      });
    const alive = new Set<Proc>(Array.from({ length: PROCESSES }, spawnOne));
    await Promise.all([...alive].map((proc) => proc.ready()));

    const diedAt = new Map<string, number>();
    let kills = 0;
    while (kills < KILLS) {
      if ((await count(ctx.adminPool, `state IN ('pending', 'running')`)) === 0) break;
      // Kill one of those in the middle of a handler, after a random moment.
      const busy = await waitFor(
        async () => {
          const { rows } = await ctx.adminPool.query<{ proc: string }>(
            'SELECT DISTINCT proc FROM witness WHERE finished_ms IS NULL',
          );
          const names = new Set(rows.map((row) => row.proc));
          const candidates = [...alive].filter((proc) => names.has(proc.name));
          const left = await count(ctx.adminPool, `state IN ('pending', 'running')`);
          return candidates.length > 0 || left === 0 ? { candidates } : undefined;
        },
        { timeoutMs: 120_000, message: 'a process in the middle of a handler' },
      );
      if (busy.candidates.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, random.between(0, 400)));
      const victim = busy.candidates[random.between(0, busy.candidates.length - 1)]!;
      diedAt.set(victim.name, Date.now());
      victim.signal('SIGKILL');
      alive.delete(victim);
      await victim.exited;
      alive.add(spawnOne());
      kills += 1;
    }
    await drained(ctx.adminPool, 240_000, fleet);
    const unexpected = fleet.procs.filter((proc) => proc.exit && !diedAt.has(proc.name));
    expect(unexpected.map((proc) => proc.report())).toEqual([]);

    const runs = await readRuns(ctx.adminPool);
    const rows = await readJobs(ctx.adminPool);
    const perJob = byJob(runs);
    const interrupted = runs.filter((run) => run.finishedMs === null);
    const failedOnce = rows.filter((row) => row.state === 'failed');
    const neverRan = failedOnce.filter((row) => !perJob.has(row.id));
    note(
      `${ctx.mode}: ${kills} kills, ${interrupted.length} executions cut short, ` +
        `${runs.length} executions for ${rows.length} jobs, ${failedOnce.length} single-attempt ` +
        `jobs failed (${neverRan.length} without ever running)`,
    );
    expect(kills).toBeGreaterThanOrEqual(10);
    expect(interrupted.length).toBeGreaterThanOrEqual(10);
    // Only a dead process leaves an execution unfinished.
    expect(interrupted.filter((run) => !diedAt.has(run.proc))).toEqual([]);
    expect(overlaps(runs, diedAt), fleet.report()).toEqual([]);
    expect(rows).toHaveLength(WORK + ONCE);
    expect(rows.filter((row) => row.name === work.name && row.state !== 'completed')).toEqual([]);
    expect(
      rows.filter((row) => row.name === once.name && (perJob.get(row.id)?.length ?? 0) > 1),
    ).toEqual([]);
    // Completed means that the handler got to the end in the attempt that was recorded.
    const unproven = rows.filter(
      (row) =>
        row.state === 'completed' &&
        !perJob.get(row.id)?.some((run) => run.attempt === row.attempts && run.how === 'done'),
    );
    expect(unproven).toEqual([]);
    for (const row of failedOnce) expect(row.lastError).toContain('lease expired');
  }, 600_000);
});
