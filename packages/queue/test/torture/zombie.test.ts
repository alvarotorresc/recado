// A process that stops giving signs of life while holding jobs, and comes back.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { enqueue } from '../../src/index.js';
import { describeBothModes, waitFor } from '../support/index.js';
import {
  byJob,
  createFleet,
  createWitness,
  drained,
  note,
  overlaps,
  readJobs,
  readRuns,
} from './support/harness.js';
import { once, payloadOf, work, type Plan } from './support/jobs.js';

interface Snapshot {
  id: string;
  state: string;
  lockToken: string | null;
  lastError: string | null;
  version: string;
  finishedAt: string | null;
}

const EACH = 4;

describeBothModes('frozen process', (ctx) => {
  const fleet = createFleet();
  beforeEach(() => createWitness(ctx.pool));
  afterEach(async () => {
    await fleet.killAll();
    await ctx.adminPool.query('DROP TRIGGER IF EXISTS slow_claim ON queue.jobs');
  });

  const snapshot = async (): Promise<Snapshot[]> => {
    const { rows } = await ctx.adminPool.query<Snapshot>(
      `SELECT id::text AS id, state, lock_token::text AS "lockToken", last_error AS "lastError",
         xmin::text AS version, finished_at::text AS "finishedAt"
       FROM queue.jobs ORDER BY id`,
    );
    return rows;
  };

  it('should not change what another process did when it wakes up and writes late', async () => {
    // A finishes its handler as soon as it wakes up, before it notices the lost lease, and
    // so really sends its stale result.
    const aEnds = ['done', 'throw', 'permanent'] as const;
    const bPlans: Record<string, Plan> = {
      completes: { ms: 50, end: 'done' },
      fails: { ms: 50, end: 'permanent' },
      'still running': { ms: 9000, end: 'done' },
    };
    const cases = new Map<string, { a: string; b: string; once: boolean }>();
    for (const a of aEnds) {
      for (const [b, plan] of Object.entries(bPlans)) {
        for (let n = 0; n < EACH; n += 1) {
          const result = await enqueue(
            ctx.db,
            work,
            payloadOf({ on: { A: { ms: 2500, end: a, hasty: true }, B: plan } }),
          );
          if (result.status === 'enqueued') cases.set(result.id, { a, b, once: false });
        }
      }
    }
    for (let n = 0; n < EACH; n += 1) {
      const result = await enqueue(ctx.db, once, payloadOf({ ms: 2500, hasty: true }));
      if (result.status === 'enqueued') cases.set(result.id, { a: 'done', b: '-', once: true });
    }

    const handle = [work.name, once.name];
    const options = { concurrency: 50, leaseSeconds: 9 };
    const a = await fleet.worker(ctx.connectionString, { tag: 'A', handle, options }).ready();
    await waitFor(async () => (await readRuns(ctx.adminPool)).length === cases.size, {
      timeoutMs: 60_000,
      message: 'every job to be running in A',
    });
    a.signal('SIGSTOP');
    const atFreeze = await readRuns(ctx.adminPool);
    expect(
      atFreeze.filter((run) => run.finishedMs !== null),
      'the machine was too slow to freeze A in the middle of its handlers',
    ).toEqual([]);

    await fleet.worker(ctx.connectionString, { tag: 'B', handle, options }).ready();
    await waitFor(
      async () =>
        (await snapshot()).every((job) => {
          const { b, once: single } = cases.get(job.id)!;
          if (single) return job.state === 'failed';
          if (b === 'completes') return job.state === 'completed';
          if (b === 'fails') return job.state === 'failed';
          return job.state === 'running';
        }) && (await readRuns(ctx.adminPool)).length === cases.size * 2 - EACH,
      { timeoutMs: 90_000, message: 'B to take over' },
    );
    const before = await snapshot();
    a.signal('SIGCONT');
    // Every one of the writes of A has been answered.
    await waitFor(
      () =>
        a.of('log').filter((event) => String(event.message).includes('Lost the lease')).length >=
        cases.size,
      { timeoutMs: 60_000, message: 'A to be told that its jobs are gone' },
    ).catch((error: unknown) => {
      throw new Error(`${(error as Error).message}\n${a.report()}`);
    });
    const after = await snapshot();
    const stale = a
      .of('log')
      .filter((event) => String(event.message).includes('before recording its result')).length;
    note(`${ctx.mode}: ${stale} stale writes sent by the woken process, all to be refused`);
    expect(stale).toBeGreaterThan(0);

    for (const [index, job] of after.entries()) {
      const previous = before[index]!;
      if (previous.state === 'running') {
        // Still B's: the same lease, though its renewal rewrites the row.
        expect(job.lockToken === previous.lockToken || job.state === 'completed', job.id).toBe(
          true,
        );
      } else {
        expect(job, `job ${job.id}`).toEqual(previous);
      }
    }

    await drained(ctx.adminPool, 90_000, fleet);
    const jobs = await readJobs(ctx.adminPool);
    for (const job of jobs) {
      const { b, once: single } = cases.get(job.id)!;
      if (single) {
        expect(job).toMatchObject({ state: 'failed', attempts: 1 });
        expect(job.lastError).toContain('lease expired');
      } else if (b === 'fails') {
        expect(job).toMatchObject({ state: 'failed', lastError: 'PermanentError: B permanent' });
      } else {
        expect(job).toMatchObject({ state: 'completed', attempts: 2 });
      }
    }
    const perJob = byJob(await readRuns(ctx.adminPool));
    for (const [id, { once: single }] of cases) {
      expect(perJob.get(id)?.map((run) => run.proc[0])).toEqual(single ? ['A'] : ['A', 'B']);
    }
  }, 300_000);

  it('should stop a handler that was frozen past its lease', async () => {
    for (let n = 0; n < 10; n += 1) {
      await enqueue(ctx.db, work, payloadOf({ on: { A: { ms: 60_000 }, B: { ms: 20 } } }));
    }
    const options = { concurrency: 20, leaseSeconds: 3 };
    const a = await fleet.worker(ctx.connectionString, { tag: 'A', options }).ready();
    await waitFor(async () => (await readRuns(ctx.adminPool)).length === 10, {
      timeoutMs: 60_000,
      message: 'every job to be running in A',
    });
    a.signal('SIGSTOP');
    await fleet.worker(ctx.connectionString, { tag: 'B', options }).ready();
    await drained(ctx.adminPool, 90_000, fleet);
    const before = await snapshot();
    a.signal('SIGCONT');
    await waitFor(
      async () => (await readRuns(ctx.adminPool)).every((run) => run.finishedMs !== null),
      { timeoutMs: 30_000, message: 'the handlers of A to stop' },
    );

    const runs = await readRuns(ctx.adminPool);
    expect(runs.filter((run) => run.proc.startsWith('A')).map((run) => run.how)).toEqual(
      Array.from({ length: 10 }, () => 'aborted:LEASE_LOST'),
    );
    expect(await snapshot()).toEqual(before);
    expect(before.every((job) => job.state === 'completed')).toBe(true);
  }, 300_000);

  /**
   * Nothing is frozen or killed: the database takes 2.5 s to answer one claim, as under a
   * table lock or an overloaded server, with a lease of 3 s. The lease starts in the
   * database when the claim is run; the worker only starts counting when it is answered.
   */
  const claimSlowly = async (job: typeof work) => {
    await ctx.adminPool.query(`
      CREATE OR REPLACE FUNCTION public.slow_claim() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_catalog.pg_sleep(2.5); RETURN NEW; END $$`);
    await ctx.adminPool.query(`
      CREATE TRIGGER slow_claim BEFORE UPDATE ON queue.jobs FOR EACH ROW
      WHEN (OLD.state = 'pending' AND NEW.state = 'running' AND NEW.attempts = 1)
      EXECUTE FUNCTION public.slow_claim()`);

    const worker = await fleet
      .worker(ctx.connectionString, {
        handle: [job.name],
        options: { leaseSeconds: 3, maintenanceIntervalMs: 50, pollIntervalMs: 50 },
      })
      .ready();
    await enqueue(ctx.db, job, payloadOf({ ms: 6000 }));
    await waitFor(async () => (await readRuns(ctx.adminPool)).length > 0, { timeoutMs: 60_000 });
    await drained(ctx.adminPool, 60_000, fleet);
    await waitFor(
      async () => (await readRuns(ctx.adminPool)).every((run) => run.finishedMs !== null),
      { timeoutMs: 60_000, message: 'every handler to end' },
    );

    const runs = await readRuns(ctx.adminPool);
    const jobs = await readJobs(ctx.adminPool);
    const lost = worker
      .of('log')
      .filter((event) => String(event.message).includes('Lost the lease'));
    note(
      `${ctx.mode}: late claim answer (${job.name}): ` +
        `${runs.map((run) => `attempt ${run.attempt} ${run.how}`).join(', ')}; ` +
        `row ${jobs[0]!.state}; lease lost ${lost.length} times`,
    );
    return { runs, job: jobs[0]! };
  };

  it('should not run a job twice at once when the answer to a claim comes late', async () => {
    const { runs } = await claimSlowly(work);

    expect(overlaps(runs), 'a healthy, unfrozen process ran the same job twice at once').toEqual(
      [],
    );
  }, 180_000);

  it('should not record as failed a single-attempt job whose claim was answered late', async () => {
    const { job } = await claimSlowly(once);

    expect(job, 'the handler ran to the end in a healthy process').toMatchObject({
      state: 'completed',
    });
  }, 180_000);
});
