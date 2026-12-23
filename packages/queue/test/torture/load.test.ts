// Eight processes and ten thousand jobs: one execution each, nothing left behind.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { defineJob, enqueue, fromPg, stats } from '../../src/index.js';
import { describeBothModes, waitFor } from '../support/index.js';
import {
  byJob,
  count,
  createFleet,
  createWitness,
  note,
  readJobs,
  readRuns,
} from './support/harness.js';
import { payloadOf, work } from './support/jobs.js';
import { rng } from './support/seed.js';

const PROCESSES = 8;
const JOBS = Number(process.env.TORTURE_JOBS ?? 10_000);
const forgotten = defineJob('torture.nobody-handles-this');

describeBothModes('load', (ctx) => {
  const fleet = createFleet();
  beforeEach(() => createWitness(ctx.pool));
  afterEach(() => fleet.killAll());

  it(`should run each of ${JOBS} jobs exactly once across ${PROCESSES} processes`, async () => {
    const random = rng(`load ${ctx.mode}`);
    await enqueue(ctx.db, forgotten, {}, { runAt: new Date(Date.now() - 120_000) });
    const procs = Array.from({ length: PROCESSES }, () =>
      fleet.worker(ctx.connectionString, { options: { concurrency: 8 }, poolMax: 10 }),
    );
    await Promise.all(procs.map((proc) => proc.ready()));

    const startedAt = performance.now();
    const client = await ctx.pool.connect();
    try {
      for (let sent = 0; sent < JOBS;) {
        await client.query('BEGIN');
        const batch = Math.min(500, JOBS - sent);
        for (let n = 0; n < batch; n += 1) {
          await enqueue(fromPg(client), work, payloadOf({ ms: random.between(0, 5) }));
        }
        await client.query('COMMIT');
        sent += batch;
      }
    } finally {
      client.release();
    }
    await waitFor(async () => (await count(ctx.adminPool, `state = 'completed'`)) >= JOBS, {
      timeoutMs: 420_000,
      intervalMs: 500,
      message: `${JOBS} completed jobs`,
    }).catch(async (error: unknown) => {
      const groups = JSON.stringify(await stats(ctx.db));
      throw new Error(`${(error as Error).message} ${groups}\n${fleet.report()}`);
    });
    const seconds = (performance.now() - startedAt) / 1000;

    await waitFor(
      () =>
        procs.some((proc) =>
          proc.of('log').some((event) => String(event.message).includes('no handler')),
        ),
      { timeoutMs: 60_000, message: 'the warning about the unhandled job' },
    );
    for (const proc of procs) proc.signal('SIGTERM');
    const exits = await Promise.all(procs.map((proc) => proc.exited));

    const runs = await readRuns(ctx.adminPool);
    const perProcess = procs.map((proc) => runs.filter((run) => run.proc === proc.name).length);
    note(
      `${ctx.mode}: ${JOBS} jobs in ${seconds.toFixed(1)} s (${(JOBS / seconds).toFixed(0)}/s, ` +
        `machine loaded); per process ${perProcess.join(' ')}`,
    );
    expect(runs).toHaveLength(JOBS);
    expect(byJob(runs).size).toBe(JOBS);
    expect(runs.filter((run) => run.attempt !== 1 || run.finishedMs === null)).toEqual([]);
    expect(Math.min(...perProcess)).toBeGreaterThan(0);
    const jobs = await readJobs(ctx.adminPool);
    expect(jobs.filter((job) => job.state === 'completed')).toHaveLength(JOBS);
    // Neither lost nor failed: the job nobody handles is still waiting.
    expect(jobs.filter((job) => job.state !== 'completed')).toMatchObject([
      { name: forgotten.name, state: 'pending', attempts: 0 },
    ]);
    expect(exits.map((exit) => exit.code)).toEqual(procs.map(() => 0));
  }, 600_000);
});
