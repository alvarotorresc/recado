// Many processes enqueuing the same few keys while others run and retry those jobs.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { enqueue, fromPg, retryJob } from '../../src/index.js';
import { describeBothModes, waitFor } from '../support/index.js';
import type { EnqueuerConfig } from './support/config.js';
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
} from './support/harness.js';
import { once, work } from './support/jobs.js';
import { rng, SEED } from './support/seed.js';

const LEVELS: EnqueuerConfig['isolation'][] = ['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'];

describeBothModes('duplicates', (ctx) => {
  const fleet = createFleet();
  beforeEach(() => createWitness(ctx.pool));
  afterEach(() => fleet.killAll());

  it.each(LEVELS)(
    'should keep one active job per key with concurrent enqueuers in %s',
    async (isolation) => {
      const workers = Array.from({ length: 3 }, () =>
        fleet.worker(ctx.connectionString, { handle: [work.name, once.name] }),
      );
      await Promise.all(workers.map((proc) => proc.ready()));
      const enqueuers = Array.from({ length: 4 }, () =>
        fleet.enqueuer(ctx.connectionString, {
          isolation,
          connections: 4,
          transactions: 50,
          keys: 6,
          seed: rng(`dedupe ${ctx.mode} ${isolation}`, SEED).between(1, 1e9),
        }),
      );

      const retries: Record<string, number> = {};
      const deadline = performance.now() + 240_000;
      let producing = true;
      const retrier = (async () => {
        while (producing || (await count(ctx.adminPool, `state <> 'completed'`)) > 0) {
          const { rows } = await ctx.adminPool.query<{ id: string }>(
            `SELECT id::text AS id FROM queue.jobs WHERE state = 'failed'`,
          );
          await Promise.all(
            rows.map(async ({ id }) => {
              const outcome = await retryJob(ctx.db, id);
              retries[outcome] = (retries[outcome] ?? 0) + 1;
            }),
          );
          await new Promise((resolve) => setTimeout(resolve, 50));
          if (performance.now() > deadline) break;
        }
      })();
      await Promise.all(enqueuers.map((proc) => proc.event('produced', 240_000)));
      producing = false;
      await retrier;
      await drained(ctx.adminPool, 60_000, fleet);

      const errors: Record<string, number> = {};
      for (const proc of enqueuers) {
        const seen = proc.of('produced')[0]!.errors as Record<string, number>;
        for (const [code, n] of Object.entries(seen)) errors[code] = (errors[code] ?? 0) + n;
      }
      type Result = { key: string; status: string; id?: string };
      const results = (type: string) =>
        enqueuers.flatMap((proc) => proc.of(type).flatMap((event) => event.results as Result[]));
      const committed = results('committed');
      const created = committed.filter((result) => result.status === 'enqueued');
      const jobs = await readJobs(ctx.adminPool);
      await waitFor(
        async () => (await readRuns(ctx.adminPool)).every((run) => run.finishedMs !== null),
        { message: 'every handler to end' },
      );
      const runs = await readRuns(ctx.adminPool);
      note(
        `${ctx.mode} ${isolation}: ${created.length} jobs, ` +
          `${committed.length - created.length} deduplicated, errors ${JSON.stringify(errors)}, ` +
          `retryJob ${JSON.stringify(retries)}, ${runs.length} executions`,
      );
      expect(created.length).toBeGreaterThan(20);
      expect(committed.length).toBeGreaterThan(created.length);
      // A committed "enqueued" is a job, and there is no job without one.
      expect(jobs.map((job) => job.id).sort()).toEqual(created.map((result) => result.id!).sort());
      expect(jobs.filter((job) => job.state !== 'completed')).toEqual([]);
      const perJob = byJob(runs);
      expect(jobs.filter((job) => !perJob.get(job.id)?.some((run) => run.how === 'done'))).toEqual(
        [],
      );
      const names = new Map(jobs.map((job) => [job.id, job.name]));
      expect(
        overlaps(runs, new Map(), { key: (run) => `${names.get(run.jobId)}/${run.dedupe}` }),
      ).toEqual([]);
      // Only the errors that Postgres asks an application to retry.
      const expected = isolation === 'READ COMMITTED' ? ['40P01'] : ['40001', '40P01'];
      expect(Object.keys(errors).filter((code) => !expected.includes(code))).toEqual([]);
    },
    600_000,
  );

  it('should deadlock two transactions that enqueue keys in opposite order, in READ COMMITTED', async () => {
    const first = await ctx.pool.connect();
    const second = await ctx.pool.connect();
    try {
      await first.query('BEGIN');
      await second.query('BEGIN');
      await enqueue(fromPg(first), work, {}, { dedupeKey: 'a' });
      await enqueue(fromPg(second), work, {}, { dedupeKey: 'b' });
      const results = await Promise.allSettled([
        enqueue(fromPg(first), work, {}, { dedupeKey: 'b' }).then(() => first.query('COMMIT')),
        enqueue(fromPg(second), work, {}, { dedupeKey: 'a' }).then(() => second.query('COMMIT')),
      ]);

      const codes = results.map((result) =>
        result.status === 'rejected' ? (result.reason as { code: string }).code : 'committed',
      );
      expect(codes.sort()).toEqual(['40P01', 'committed']);
    } finally {
      await first.query('ROLLBACK').catch(() => {});
      await second.query('ROLLBACK').catch(() => {});
      first.release();
      second.release();
    }
  });
});
