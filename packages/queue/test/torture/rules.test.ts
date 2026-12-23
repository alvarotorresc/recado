// What becomes of a job whose handler fails, with real processes.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { enqueue, getJob, retryJob } from '../../src/index.js';
import { describeBothModes, waitFor } from '../support/index.js';
import { byJob, createFleet, createWitness, drained, readRuns } from './support/harness.js';
import { four, once, payloadOf, work, type Plan } from './support/jobs.js';

describeBothModes('failing jobs', (ctx) => {
  const fleet = createFleet();
  beforeEach(() => createWitness(ctx.pool));
  afterEach(() => fleet.killAll());

  const handle = [work.name, once.name, four.name];

  const add = async (job: typeof work, plan: Plan) => {
    const result = await enqueue(ctx.db, job, payloadOf(plan));
    if (result.status !== 'enqueued') throw new Error('not enqueued');
    return result.id;
  };
  const runsOf = async (id: string) => byJob(await readRuns(ctx.adminPool)).get(id) ?? [];

  it('should retry within its limits, or not at all', async () => {
    const worker = await fleet.worker(ctx.connectionString, { handle }).ready();
    const always = await add(four, { end: 'throw' });
    const permanent = await add(four, { end: 'permanent' });
    const single = await add(once, { end: 'throw' });

    await drained(ctx.adminPool, 90_000, fleet);

    const executions = await runsOf(always);
    expect(executions.map((run) => run.attempt)).toEqual([1, 2, 3, 4]);
    // Never sooner than half of 0.5 s, 1 s and 2 s. Later is fine: the machine is loaded.
    const gaps = executions.slice(1).map((run, n) => run.startedMs - executions[n]!.finishedMs!);
    for (const [n, gap] of gaps.entries()) expect(gap).toBeGreaterThanOrEqual(250 * 2 ** n);
    expect(await runsOf(permanent)).toHaveLength(1);
    expect(await runsOf(single)).toHaveLength(1);
    for (const id of [always, permanent, single]) {
      expect(await getJob(ctx.db, id)).toMatchObject({ state: 'failed' });
    }
    await waitFor(() => worker.of('failed').length >= 3, { message: 'onFailed three times' });
    expect(worker.of('failed')).toHaveLength(3);

    // Relaunched by hand, the single-attempt job runs once more and no further.
    expect(await retryJob(ctx.db, single)).toBe('retried');
    await drained(ctx.adminPool, 60_000, fleet);
    expect(await runsOf(single)).toHaveLength(2);
    expect(await getJob(ctx.db, single)).toMatchObject({ state: 'failed', attempts: 1 });
  }, 180_000);

  /** Waits a while for a job to leave `running`, and returns it however that went. */
  const settled = async (id: string) => {
    await waitFor(async () => (await getJob(ctx.db, id))!.state !== 'running', {
      timeoutMs: 30_000,
      intervalMs: 200,
      message: 'the result to be written',
    }).catch(() => {});
    const { rows } = await ctx.adminPool.query<{ lockedFor: number | null }>(
      `SELECT extract(epoch FROM locked_until - now())::float8 AS "lockedFor"
       FROM queue.jobs WHERE id = $1`,
      [id],
    );
    return { ...(await getJob(ctx.db, id))!, lockedFor: rows[0]!.lockedFor };
  };

  it('should not keep a job for ever when its error cannot be written', async () => {
    // `(error) => (error as Error).message` type checks, and gives undefined for a string.
    await fleet
      .worker(ctx.connectionString, {
        handle,
        formatError: 'message-only',
        options: { concurrency: 1, leaseSeconds: 2 },
      })
      .ready();
    const broken = await add(once, { end: 'throw-string' });
    await waitFor(async () => (await runsOf(broken)).length === 1, { timeoutMs: 60_000 });
    const next = await add(work, { ms: 10 });

    const job = await settled(broken);

    expect(job, `still locked for ${job.lockedFor} s, many leases later`).toMatchObject({
      state: 'failed',
    });
    // The only slot of the worker is free again.
    await waitFor(async () => (await getJob(ctx.db, next))!.state === 'completed', {
      timeoutMs: 30_000,
      message: 'the job that was waiting for the slot',
    });
  }, 180_000);
});
