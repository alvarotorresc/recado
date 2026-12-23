// SIGTERM, with handlers that finish, that stop when told to and that do not, while other
// processes wait for the jobs.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { enqueue } from '../../src/index.js';
import { describeBothModes, waitFor } from '../support/index.js';
import {
  byJob,
  createFleet,
  createWitness,
  dockerDatabase,
  drained,
  note,
  overlaps,
  readJobs,
  readRuns,
  type Proc,
} from './support/harness.js';
import { once, payloadOf, work, type Plan } from './support/jobs.js';
import { rng } from './support/seed.js';

const DOCKER_LIMIT_MS = 10_000;

const KINDS: Record<string, Plan> = {
  short: { ms: 300 },
  medium: { ms: 3000 },
  cooperative: { ms: 600_000, later: { ms: 100 } },
  ignoring: { ms: 600_000, ignore: true, later: { ms: 100 } },
};

describeBothModes('SIGTERM', (ctx) => {
  const fleet = createFleet();
  beforeEach(() => createWitness(ctx.pool));
  afterEach(() => fleet.killAll());

  /** Sends SIGTERM and reports how long the process took to be gone. */
  const terminate = async (proc: Proc) => {
    const askedAt = Date.now();
    proc.signal('SIGTERM');
    const exit = await Promise.race([
      proc.exited,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 60_000).unref()),
    ]);
    if (!exit) throw new Error(`${proc.name} did not end in 60 s.\n${proc.report()}`);
    return { askedAt, exit, ms: exit.at - askedAt };
  };

  const enqueueKinds = async (kinds: string[], each: number) => {
    const ids = new Map<string, { kind: string; single: boolean }>();
    for (const kind of kinds) {
      for (const job of [work, once]) {
        for (let n = 0; n < each; n += 1) {
          const result = await enqueue(ctx.db, job, payloadOf(KINDS[kind]!));
          if (result.status === 'enqueued') ids.set(result.id, { kind, single: job === once });
        }
      }
    }
    return ids;
  };

  const running = (howMany: number) =>
    waitFor(async () => (await readRuns(ctx.adminPool)).length === howMany, {
      timeoutMs: 60_000,
      message: `${howMany} running handlers`,
    });

  it('should overlap nothing and end in time, with another process waiting', async () => {
    const ids = await enqueueKinds(Object.keys(KINDS), 2);
    const handle = [work.name, once.name];
    // The default lease and shutdown times, as an application would have them.
    const options = { concurrency: ids.size, maintenanceIntervalMs: 1000 };
    const a = await fleet
      .worker(ctx.connectionString, { tag: 'A', handle, options, exit: 'forced' })
      .ready();
    await running(ids.size);
    const b = await fleet.worker(ctx.connectionString, { tag: 'B', handle, options }).ready();

    const stopping = terminate(a);
    await a.event('sigterm');
    const later: string[] = [];
    for (let n = 0; n < 6; n += 1) {
      const result = await enqueue(ctx.db, work, payloadOf({ ms: 100 }));
      if (result.status === 'enqueued') later.push(result.id);
    }
    const { exit, ms } = await stopping;

    await drained(ctx.adminPool, 150_000, fleet);
    const runs = await readRuns(ctx.adminPool);
    const perJob = byJob(runs);
    const jobs = await readJobs(ctx.adminPool);
    const died = new Map([[a.name, exit.at]]);
    note(
      `${ctx.mode}: SIGTERM to exit in ${ms} ms ` + `(stop() ${String(a.of('stopped')[0]?.ms)} ms)`,
    );
    expect(exit.code, a.report()).toBe(0);
    expect(ms).toBeLessThan(DOCKER_LIMIT_MS);
    // An ignored handler only ends with its process.
    expect(overlaps(runs, died), fleet.report()).toEqual([]);
    expect(later.flatMap((id) => perJob.get(id)!.map((run) => run.proc))).toEqual(
      later.map(() => b.name),
    );

    for (const [id, { kind, single }] of ids) {
      const job = jobs.find((row) => row.id === id)!;
      const procs = perJob.get(id)!.map((run) => run.proc[0]);
      const context = `${kind}${single ? ' once' : ''} ${JSON.stringify(job)}`;
      if (kind === 'short' || kind === 'medium') {
        expect(procs, context).toEqual(['A']);
        expect(job.state, context).toBe('completed');
      } else if (single) {
        expect(procs, context).toEqual(['A']);
        expect(job.state, context).toBe('failed');
      } else {
        expect(procs, context).toEqual(['A', 'B']);
        expect(job, context).toMatchObject({ state: 'completed', attempts: 2 });
      }
      // A job whose handler stopped is free at once; an ignored one waits for its lease.
      const second = perJob.get(id)![1];
      if (second && kind === 'cooperative') {
        expect(second.startedMs - exit.at, context).toBeLessThan(10_000);
      }
      if (second && kind === 'ignoring') {
        expect(second.startedMs - exit.at, context).toBeGreaterThan(30_000);
      }
    }
  }, 300_000);

  it('should end by itself, leaving nothing behind, when every handler stops', async () => {
    const ids = await enqueueKinds(['short', 'cooperative'], 3);
    const handle = [work.name, once.name];
    const a = await fleet
      .worker(ctx.connectionString, { tag: 'A', handle, options: { concurrency: ids.size } })
      .ready();
    await running(ids.size);

    const { exit, ms } = await terminate(a);

    note(`${ctx.mode}: natural exit ${ms} ms after SIGTERM`);
    expect(exit.code, a.report()).toBe(0);
    expect(a.of('closed')).toHaveLength(1);
    expect(ms).toBeLessThan(DOCKER_LIMIT_MS);
  }, 120_000);

  it('should survive a rolling restart of every process, again and again', async () => {
    const random = rng(`rolling ${ctx.mode}`);
    const PROCESSES = 4;
    const RESTARTS = 12;
    const JOBS = 800;
    for (let n = 0; n < JOBS; n += 1) {
      const dice = random();
      const plan: Plan =
        dice < 0.02
          ? { ms: 20_000, ignore: true, later: { ms: 50 } }
          : dice < 0.06
            ? { ms: 30_000, later: { ms: 50 } }
            : { ms: random.between(10, 250) };
      await enqueue(ctx.db, work, payloadOf(plan));
    }
    const spawnOne = () =>
      fleet.worker(ctx.connectionString, {
        options: { leaseSeconds: 15, maintenanceIntervalMs: 500 },
        exit: 'forced',
      });
    const alive = Array.from({ length: PROCESSES }, spawnOne);
    await Promise.all(alive.map((proc) => proc.ready()));

    const died = new Map<string, number>();
    const times: number[] = [];
    for (let restart = 0; restart < RESTARTS; restart += 1) {
      const victim = alive.shift()!;
      await new Promise((resolve) => setTimeout(resolve, random.between(0, 1500)));
      const { exit, ms } = await terminate(victim);
      expect(exit.code, victim.report()).toBe(0);
      died.set(victim.name, exit.at);
      times.push(ms);
      const replacement = spawnOne();
      alive.push(replacement);
      await replacement.ready();
    }
    await drained(ctx.adminPool, 240_000, fleet);

    const runs = await readRuns(ctx.adminPool);
    const jobs = await readJobs(ctx.adminPool);
    note(
      `${ctx.mode}: ${RESTARTS} restarts, slowest exit ${Math.max(...times)} ms, ` +
        `${runs.length} executions for ${JOBS} jobs`,
    );
    expect(Math.max(...times)).toBeLessThan(DOCKER_LIMIT_MS);
    expect(overlaps(runs, died), fleet.report()).toEqual([]);
    expect(jobs.filter((job) => job.state !== 'completed')).toEqual([]);
  }, 600_000);

  it('should stop in time when the database does not answer', async () => {
    const handle = [work.name, once.name];
    const a = await fleet
      .worker(ctx.connectionString, { tag: 'A', handle, options: { concurrency: 4 } })
      .ready();
    await enqueue(ctx.db, work, payloadOf({ ms: 600_000, later: { ms: 50 } }));
    await enqueue(ctx.db, work, payloadOf({ ms: 2000, later: { ms: 50 } }));
    await running(2);

    await dockerDatabase('pause');
    let stoppedMs: number;
    try {
      a.signal('SIGTERM');
      stoppedMs = Number((await a.event('stopped', 45_000)).ms);
    } finally {
      await dockerDatabase('unpause');
    }
    await a.exited;
    note(`${ctx.mode}: stop() with a hung database resolved in ${stoppedMs} ms`);

    await fleet
      .worker(ctx.connectionString, {
        tag: 'B',
        handle,
        options: { leaseSeconds: 5, maintenanceIntervalMs: 500 },
      })
      .ready();
    await drained(ctx.adminPool, 150_000, fleet);
    expect(stoppedMs).toBeLessThan(DOCKER_LIMIT_MS);
    expect((await readJobs(ctx.adminPool)).map((job) => job.state)).toEqual([
      'completed',
      'completed',
    ]);
  }, 300_000);
});
