import { createHook } from 'node:async_hooks';
import { getEventListeners } from 'node:events';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { enqueue } from '../src/enqueue.js';
import { PermanentError } from '../src/errors.js';
import type { SqlExecutor } from '../src/executor.js';
import { defineJob, type JobDefinition, type JsonObject } from '../src/job.js';
import { JobAbortedError, runJob, type JobHandler } from '../src/runner.js';
import { claimJobs, reapExpired } from '../src/store.js';
import type { ClaimedJob, Logger } from '../src/types.js';
import { describeBothModes, waitFor, type DatabaseContext } from './support/index.js';

const work = defineJob('test.work');
const once = defineJob('test.once', { maxAttempts: 1 });

// Conditions that pick out one kind of write on queue.jobs.
const RENEWAL = `OLD.state = 'running' AND NEW.state = 'running' AND OLD.lock_token = NEW.lock_token`;
const COMPLETION = `NEW.state = 'completed'`;
const HAND_BACK = `OLD.state = 'running' AND NEW.state = 'pending'`;
const RAISE = `RAISE EXCEPTION 'injected fault';`;

interface LogEntry {
  level: keyof Logger;
  message: string;
}

function recorder(): Logger & { entries: LogEntry[]; has: (message: string) => boolean } {
  const entries: LogEntry[] = [];
  const at = (level: keyof Logger) => (message: string) => {
    entries.push({ level, message });
  };
  return {
    entries,
    has: (message) => entries.some((entry) => entry.message.includes(message)),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : `Thrown: ${String(error)}`;
}

/** A promise settled from outside, to hold a handler for as long as a test needs. */
function gate() {
  let open!: () => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

/** Rejects with the abort reason, the way a well behaved handler stops. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

function reasonCode(signal: AbortSignal): string | undefined {
  return signal.reason instanceof JobAbortedError ? signal.reason.code : undefined;
}

/** Every timer created from the runner itself, to check that none is left alive. */
function trackRunnerTimers() {
  const timers: { _destroyed: boolean }[] = [];
  const hook = createHook({
    init(_id, type, _trigger, resource) {
      if (type !== 'Timeout') return;
      // [0] is the message and [1] is this function.
      const caller = new Error().stack
        ?.split('\n')
        .slice(2)
        .find((line) => !line.includes('node:'));
      if (caller?.includes('/src/runner.ts')) timers.push(resource as { _destroyed: boolean });
    },
  }).enable();
  return {
    created: () => timers.length,
    alive: () => timers.filter((timer) => !timer._destroyed).length,
    stop: () => hook.disable(),
  };
}

describeBothModes('runJob', (ctx) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  const cleanups: (() => unknown)[] = [];

  beforeAll(() => {
    process.on('unhandledRejection', onUnhandled);
  });

  afterAll(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    await ctx.adminPool.query('DROP TRIGGER IF EXISTS test_fault ON queue.jobs');
    expect(unhandled).toEqual([]);
  });

  async function claim(
    definition: JobDefinition<JsonObject> = work,
    leaseSeconds = 30,
  ): Promise<ClaimedJob> {
    await enqueue(ctx.db, definition, { n: 1 });
    const [job] = await claimJobs(ctx.db, {
      names: [definition.name],
      limit: 1,
      leaseSeconds,
      workerId: 'test',
    });
    if (!job) throw new Error('Nothing was claimed');
    return job;
  }

  /** Claims a job and runs it, with the same lease length for both. */
  async function start(
    handler: JobHandler<JsonObject>,
    options: {
      definition?: JobDefinition<JsonObject>;
      leaseSeconds?: number;
      graceMs?: number;
      shutdown?: AbortSignal;
      logger?: Logger;
      formatError?: (error: unknown) => string;
      db?: SqlExecutor;
      /** How long ago the claim was sent. */
      claimedMsAgo?: number;
    } = {},
  ) {
    const definition = options.definition ?? work;
    const leaseSeconds = options.leaseSeconds ?? 30;
    const job = await claim(definition, leaseSeconds);
    // Counted from here, so that a slow machine does not turn every claim into a late one.
    const claimedAt = performance.now() - (options.claimedMsAgo ?? 0);
    const result = runJob({
      db: options.db ?? ctx.db,
      job,
      claimedAt,
      definition,
      handler,
      leaseSeconds,
      graceMs: options.graceMs ?? 200,
      shutdown: options.shutdown ?? new AbortController().signal,
      logger: options.logger ?? recorder(),
      formatError: options.formatError ?? formatError,
    });
    return { job, result };
  }

  async function row(id: string) {
    const { rows } = await ctx.adminPool.query<{
      state: string;
      attempts: number;
      lastError: string | null;
      lockToken: string | null;
      lockedUntil: Date | null;
      retryInSeconds: number;
    }>(
      `SELECT state, attempts, last_error AS "lastError", lock_token::text AS "lockToken",
         locked_until AS "lockedUntil",
         extract(epoch FROM run_at - updated_at)::float8 AS "retryInSeconds"
       FROM queue.jobs WHERE id = $1`,
      [id],
    );
    return rows[0]!;
  }

  async function leaseHasExpired(id: string): Promise<boolean> {
    const { rows } = await ctx.adminPool.query<{ expired: boolean }>(
      'SELECT locked_until < now() AS expired FROM queue.jobs WHERE id = $1',
      [id],
    );
    return rows[0]!.expired;
  }

  /** Makes the database itself fail, or slow down, the writes that match `when`. */
  async function injectFault(when: string, body = RAISE): Promise<() => Promise<void>> {
    await ctx.adminPool.query(`
      CREATE SEQUENCE IF NOT EXISTS public.test_faults;
      ALTER SEQUENCE public.test_faults RESTART;
      CREATE OR REPLACE FUNCTION public.test_fault() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN ${body} RETURN NEW; END $$;
      CREATE TRIGGER test_fault BEFORE UPDATE ON queue.jobs
        FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION public.test_fault();
    `);
    return async () => {
      await ctx.adminPool.query('DROP TRIGGER IF EXISTS test_fault ON queue.jobs');
    };
  }

  /** Holds a lock on the table, so that every query of the runner hangs. */
  async function freezeJobs(): Promise<() => Promise<void>> {
    const client = await ctx.adminPool.connect();
    await client.query('BEGIN');
    await client.query('LOCK TABLE queue.jobs IN ACCESS EXCLUSIVE MODE');
    let frozen = true;
    const thaw = async () => {
      if (!frozen) return;
      frozen = false;
      await client.query('ROLLBACK');
      client.release();
    };
    cleanups.push(thaw);
    return thaw;
  }

  /** Drops every connection to the test database and refuses new ones. */
  async function takeDatabaseDown(context: DatabaseContext): Promise<() => Promise<void>> {
    const url = new URL(context.adminConnectionString);
    const name = url.pathname.slice(1);
    url.pathname = '/postgres';
    const server = new pg.Client({ connectionString: url.toString() });
    await server.connect();
    await server.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS false`);
    await server.query(
      'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1',
      [name],
    );
    let down = true;
    const bringBack = async () => {
      if (!down) return;
      down = false;
      await server.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`);
      await server.end();
    };
    cleanups.push(bringBack);
    return bringBack;
  }

  describe('when the handler settles', () => {
    it('should complete the job when the handler returns', async () => {
      const seen: unknown[] = [];
      const { job, result } = await start(async ({ signal, ...context }) => {
        seen.push({ ...context, aborted: signal.aborted });
      });

      await expect(result).resolves.toEqual({ outcome: 'completed', error: null });
      expect(seen).toEqual([
        {
          id: job.id,
          payload: { n: 1 },
          attempt: 1,
          maxAttempts: 10,
          slot: null,
          aborted: false,
        },
      ]);
      expect(await row(job.id)).toMatchObject({ state: 'completed', lockToken: null });
    });

    it('should schedule a retry with backoff when the handler throws', async () => {
      const { job, result } = await start(async () => {
        throw new Error('boom');
      });

      await expect(result).resolves.toEqual({ outcome: 'retrying', error: 'Error: boom' });
      const stored = await row(job.id);
      expect(stored).toMatchObject({ state: 'pending', attempts: 1, lastError: 'Error: boom' });
      expect(stored.retryInSeconds).toBeGreaterThanOrEqual(5);
      expect(stored.retryInSeconds).toBeLessThanOrEqual(10);
    });

    it('should fail the job when the last attempt throws', async () => {
      const { job, result } = await start(
        async () => {
          throw new Error('boom');
        },
        { definition: once },
      );

      await expect(result).resolves.toEqual({ outcome: 'failed', error: 'Error: boom' });
      expect(await row(job.id)).toMatchObject({ state: 'failed', attempts: 1 });
    });

    it('should fail the job at once when the handler throws a PermanentError', async () => {
      const { job, result } = await start(async () => {
        throw new PermanentError('no such address');
      });

      await expect(result).resolves.toEqual({
        outcome: 'failed',
        error: 'PermanentError: no such address',
      });
      expect(await row(job.id)).toMatchObject({ state: 'failed', attempts: 1 });
    });

    it('should treat a synchronous throw of a non-error like any failure', async () => {
      const { job, result } = await start(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test
        throw 'plain text';
      });

      await expect(result).resolves.toEqual({ outcome: 'retrying', error: 'Thrown: plain text' });
      expect(await row(job.id)).toMatchObject({ state: 'pending' });
    });

    it('should treat a rejection without a value like any failure', async () => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
      const { result } = await start(() => Promise.reject());

      await expect(result).resolves.toEqual({ outcome: 'retrying', error: 'Thrown: undefined' });
    });

    it('should still record the failure when formatting the error throws', async () => {
      const { job, result } = await start(
        async () => {
          throw new Error('boom');
        },
        {
          formatError: () => {
            throw new Error('broken formatter');
          },
        },
      );

      await expect(result).resolves.toMatchObject({ outcome: 'retrying' });
      expect((await row(job.id)).lastError).toBe('Error: the error could not be formatted.');
    });

    it('should still record the failure when the formatter does not return a string', async () => {
      const logger = recorder();
      const { job, result } = await start(
        async () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- it is the point.
          throw 'boom';
        },
        { definition: once, logger, formatError: (error) => (error as Error).message },
      );

      await expect(result).resolves.toMatchObject({ outcome: 'failed' });
      expect(await row(job.id)).toMatchObject({
        state: 'failed',
        lastError: 'Error: the error could not be formatted.',
      });
      expect(logger.has('Could not format the error')).toBe(true);
    });

    it('should not let a broken logger change the outcome', async () => {
      const broken = () => {
        throw new Error('broken logger');
      };
      const stuck = gate();
      const { result } = await start(() => stuck.promise, {
        definition: defineJob('test.work', { timeoutSeconds: 0.1 }),
        logger: { info: broken, warn: broken, error: broken },
      });

      await expect(result).resolves.toMatchObject({ outcome: 'retrying' });
      stuck.open();
    });

    it('should leave no timer or listener behind', async () => {
      const shutdown = new AbortController();
      const timers = trackRunnerTimers();
      cleanups.push(timers.stop);

      const { result } = await start(async () => {}, { shutdown: shutdown.signal });
      await result;

      expect(timers.created()).toBeGreaterThan(0);
      expect(timers.alive()).toBe(0);
      expect(getEventListeners(shutdown.signal, 'abort')).toHaveLength(0);
    });
  });

  describe('lease', () => {
    it('should keep a job longer than its lease for a single execution', async () => {
      let executions = 0;
      const taken: unknown[] = [];
      const { job, result } = await start(
        async ({ id }) => {
          executions += 1;
          const first = (await row(id)).lockedUntil!.getTime();
          // Plays another instance until the lease has been extended past two lengths.
          await waitFor(
            async () => {
              taken.push(...(await reapExpired(ctx.db, { limit: 10 })));
              taken.push(
                ...(await claimJobs(ctx.db, {
                  names: [work.name],
                  limit: 1,
                  leaseSeconds: 30,
                  workerId: 'other',
                })),
              );
              return taken.length > 0 || (await row(id)).lockedUntil!.getTime() > first + 4500;
            },
            { timeoutMs: 60_000 },
          );
        },
        { leaseSeconds: 3 },
      );

      await expect(result).resolves.toEqual({ outcome: 'completed', error: null });
      expect(taken).toEqual([]);
      expect(executions).toBe(1);
      expect((await row(job.id)).attempts).toBe(1);
    });

    it('should renew before starting when the answer to the claim came late', async () => {
      const events: string[] = [];
      const { result } = await start(
        async () => {
          events.push('started');
        },
        {
          claimedMsAgo: 20_000,
          db: {
            query: (sql, params) => {
              events.push(sql.includes('SET locked_until') ? 'renewed' : 'result');
              return ctx.db.query(sql, params);
            },
          },
        },
      );

      await expect(result).resolves.toEqual({ outcome: 'completed', error: null });
      expect(events).toEqual(['renewed', 'started', 'result']);
    });

    it('should not start a job taken by another while the claim was being answered', async () => {
      let started = false;
      const job = await claim();
      await ctx.adminPool.query(
        `UPDATE queue.jobs SET locked_until = now() - interval '1 second' WHERE id = $1`,
        [job.id],
      );
      await reapExpired(ctx.db, { limit: 10 });

      const result = await runJob({
        db: ctx.db,
        job,
        claimedAt: performance.now() - 31_000,
        definition: work,
        handler: async () => {
          started = true;
        },
        leaseSeconds: 30,
        graceMs: 200,
        shutdown: new AbortController().signal,
        logger: recorder(),
        formatError,
      });

      expect(result).toEqual({ outcome: 'lost', error: null });
      expect(started).toBe(false);
      expect((await row(job.id)).state).toBe('pending');
    });

    it('should never have two renewals in flight', async () => {
      // Each renewal takes longer than the interval between them.
      await injectFault(RENEWAL, 'PERFORM pg_sleep(1.35);');
      let inFlight = 0;
      let mostInFlight = 0;
      let answered = 0;
      let watching = false;
      const db: SqlExecutor = {
        async query<Row extends object>(sql: string, params?: readonly unknown[]) {
          if (!watching) return ctx.db.query<Row>(sql, params);
          inFlight += 1;
          mostInFlight = Math.max(mostInFlight, inFlight);
          try {
            return await ctx.db.query<Row>(sql, params);
          } finally {
            inFlight -= 1;
            answered += 1;
          }
        },
      };

      const { result } = await start(
        async () => {
          // The handler sends no queries, so whatever goes through now is a renewal.
          watching = true;
          await waitFor(() => answered >= 2);
          watching = false;
        },
        { db, leaseSeconds: 2.7 },
      );

      await result;
      expect(mostInFlight).toBe(1);
    });

    it('should abort the handler and report lost when the lease is taken away', async () => {
      let code: string | undefined;
      const { job, result } = await start(
        async ({ id, signal }) => {
          await ctx.adminPool.query(
            'UPDATE queue.jobs SET lock_token = gen_random_uuid() WHERE id = $1',
            [id],
          );
          await untilAborted(signal).catch(() => {
            code = reasonCode(signal);
          });
        },
        { leaseSeconds: 1 },
      );

      await expect(result).resolves.toEqual({ outcome: 'lost', error: null });
      expect(code).toBe('LEASE_LOST');
      // Whoever holds it now is left alone, even though the handler returned normally.
      const stored = await row(job.id);
      expect(stored.state).toBe('running');
      expect(stored.lockToken).not.toBe(job.lockToken);
    });

    it('should report lost after the grace period when the handler ignores the loss', async () => {
      const stuck = gate();
      const { result } = await start(
        async ({ id }) => {
          await ctx.adminPool.query(
            'UPDATE queue.jobs SET lock_token = gen_random_uuid() WHERE id = $1',
            [id],
          );
          await stuck.promise;
        },
        { leaseSeconds: 1 },
      );

      await expect(result).resolves.toEqual({ outcome: 'lost', error: null });
      stuck.fail(new Error('late'));
    });

    it('should keep trying to renew after a database error', async () => {
      await injectFault(RENEWAL, `IF nextval('public.test_faults') <= 2 THEN ${RAISE} END IF;`);
      const logger = recorder();
      const { result } = await start(
        async ({ id, signal }) => {
          const first = (await row(id)).lockedUntil!.getTime();
          await waitFor(
            async () => signal.aborted || (await row(id)).lockedUntil!.getTime() > first + 800,
          );
          signal.throwIfAborted();
        },
        { leaseSeconds: 4, logger },
      );

      await expect(result).resolves.toEqual({ outcome: 'completed', error: null });
      expect(logger.has('Could not renew the lease')).toBe(true);
    });

    it('should report lost once renewals have failed for the whole lease', async () => {
      await injectFault(RENEWAL);
      let code: string | undefined;
      let abortedAfterMs = 0;
      const startedAt = performance.now();
      const { job, result } = await start(
        async ({ signal }) => {
          await untilAborted(signal).finally(() => {
            code = reasonCode(signal);
            abortedAfterMs = performance.now() - startedAt;
          });
        },
        { leaseSeconds: 1 },
      );

      await expect(result).resolves.toEqual({ outcome: 'lost', error: null });
      expect(code).toBe('LEASE_LOST');
      // Not at the first error: only when the lease is over.
      expect(abortedAfterMs).toBeGreaterThanOrEqual(990);
      expect(await row(job.id)).toMatchObject({ state: 'running', lockToken: job.lockToken });
    });

    it('should report lost when a renewal never comes back', async () => {
      let code: string | undefined;
      const { result } = await start(
        async ({ signal }) => {
          await freezeJobs();
          await untilAborted(signal).finally(() => {
            code = reasonCode(signal);
          });
        },
        { leaseSeconds: 1 },
      );

      await expect(result).resolves.toEqual({ outcome: 'lost', error: null });
      expect(code).toBe('LEASE_LOST');
    });
  });

  describe('recording the result', () => {
    it('should complete the job when the database comes back in time', async () => {
      let bringBack: (() => Promise<void>) | undefined;
      const logger = recorder();
      const startedAt = performance.now();
      const { job, result } = await start(
        async () => {
          bringBack = await takeDatabaseDown(ctx);
        },
        { leaseSeconds: 10, logger },
      );
      // Behind the pooler the query may be held instead of rejected.
      await waitFor(
        () =>
          logger.has('Could not record the result') ||
          (bringBack !== undefined && performance.now() - startedAt > 1500),
      );
      await bringBack!();

      await expect(result).resolves.toEqual({ outcome: 'completed', error: null });
      expect(await row(job.id)).toMatchObject({ state: 'completed' });
    });

    it('should keep renewing while the result cannot be written', async () => {
      const restore = await injectFault(COMPLETION);
      const logger = recorder();
      const { job, result } = await start(async () => {}, { leaseSeconds: 3, logger });
      const first = (await row(job.id)).lockedUntil!.getTime();
      await waitFor(async () => (await row(job.id)).lockedUntil!.getTime() > first + 3500, {
        timeoutMs: 60_000,
      });
      await restore();

      await expect(result).resolves.toEqual({ outcome: 'completed', error: null });
      expect(logger.has('Could not record the result')).toBe(true);
    });

    it('should retry writing a failure until the database accepts it', async () => {
      const restore = await injectFault(HAND_BACK);
      const logger = recorder();
      const { job, result } = await start(
        async () => {
          throw new Error('boom');
        },
        { logger },
      );
      await waitFor(() => logger.has('Could not record the result'));
      await restore();

      await expect(result).resolves.toEqual({ outcome: 'retrying', error: 'Error: boom' });
      expect(await row(job.id)).toMatchObject({ state: 'pending', lastError: 'Error: boom' });
    });

    it('should report lost when the result is rejected for the whole lease', async () => {
      await injectFault(`${COMPLETION} OR (${RENEWAL})`);
      const startedAt = performance.now();
      const { job, result } = await start(async () => {}, { leaseSeconds: 1 });

      await expect(result).resolves.toEqual({ outcome: 'lost', error: null });
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(990);
      expect(await row(job.id)).toMatchObject({ state: 'running' });
    });

    it('should let go of the job when only its result is rejected, again and again', async () => {
      await injectFault(HAND_BACK);
      const { job, result } = await start(
        async () => {
          throw new Error('boom');
        },
        // Long enough for the renewals not to miss it on a slow machine.
        { leaseSeconds: 5 },
      );

      await expect(result).resolves.toEqual({ outcome: 'abandoned', error: 'Error: boom' });
      // Nobody renews it any more, so it is recovered like any other expired job.
      await waitFor(() => leaseHasExpired(job.id));
      expect((await row(job.id)).state).toBe('running');
    });

    it('should stop waiting for a write that hangs when the lease ends', async () => {
      const { result } = await start(
        async () => {
          await freezeJobs();
        },
        { leaseSeconds: 1 },
      );

      await expect(result).resolves.toEqual({ outcome: 'lost', error: null });
    });

    // Retried because the write only has one second, which a very busy machine may exceed.
    it(
      'should still record the result of a handler that blocked past its lease',
      { retry: 3 },
      async () => {
        // The expiry timer is overdue by the time the write is sent, and the write is slow.
        await injectFault(COMPLETION, 'PERFORM pg_sleep(0.05);');
        const { job, result } = await start(
          () => {
            const until = performance.now() + 1100;
            while (performance.now() < until);
            return Promise.resolve();
          },
          { leaseSeconds: 1 },
        );

        await expect(result).resolves.toEqual({ outcome: 'completed', error: null });
        expect((await row(job.id)).state).toBe('completed');
      },
    );

    it('should report lost when another worker took the job before the result', async () => {
      const { job, result } = await start(async ({ id }) => {
        await ctx.adminPool.query(
          'UPDATE queue.jobs SET lock_token = gen_random_uuid() WHERE id = $1',
          [id],
        );
      });

      await expect(result).resolves.toEqual({ outcome: 'lost', error: null });
      expect((await row(job.id)).state).toBe('running');
    });
  });

  describe('timeout', () => {
    const short = defineJob('test.work', { timeoutSeconds: 0.2 });
    const message = 'JobAbortedError: The job ran for longer than 0.2 s.';

    it('should abort the handler and count a failure', async () => {
      let code: string | undefined;
      const { job, result } = await start(
        async ({ signal }) => {
          await untilAborted(signal).finally(() => {
            code = reasonCode(signal);
          });
        },
        { definition: short },
      );

      await expect(result).resolves.toEqual({ outcome: 'retrying', error: message });
      expect(code).toBe('TIMEOUT');
      expect(await row(job.id)).toMatchObject({ state: 'pending', lastError: message });
    });

    it('should wait for a handler that stops within the grace period', async () => {
      let stopped = false;
      const { result } = await start(
        async ({ signal }) => {
          await untilAborted(signal).catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 100));
          stopped = true;
        },
        { definition: short, graceMs: 5000 },
      );

      await result;
      expect(stopped).toBe(true);
    });

    it('should count a failure when the handler ignores the signal', async () => {
      const stuck = gate();
      const { job, result } = await start(() => stuck.promise, { definition: short });

      await expect(result).resolves.toEqual({ outcome: 'retrying', error: message });
      expect((await row(job.id)).state).toBe('pending');
      stuck.fail(new Error('late'));
    });

    it('should count a failure when the handler returns normally after being told', async () => {
      const { job, result } = await start(
        async ({ signal }) => {
          await untilAborted(signal).catch(() => {});
        },
        { definition: short },
      );

      await expect(result).resolves.toEqual({ outcome: 'retrying', error: message });
      expect((await row(job.id)).state).toBe('pending');
    });

    it('should fail a single attempt job that times out', async () => {
      const stuck = gate();
      const { job, result } = await start(() => stuck.promise, {
        definition: defineJob('test.once', { maxAttempts: 1, timeoutSeconds: 0.2 }),
      });

      await expect(result).resolves.toMatchObject({ outcome: 'failed' });
      expect((await row(job.id)).state).toBe('failed');
      stuck.open();
    });

    it('should honour a PermanentError thrown in response to the timeout', async () => {
      const { job, result } = await start(
        async ({ signal }) => {
          await untilAborted(signal).catch(() => {
            throw new PermanentError('never again');
          });
        },
        { definition: short },
      );

      await expect(result).resolves.toEqual({
        outcome: 'failed',
        error: 'PermanentError: never again',
      });
      expect((await row(job.id)).state).toBe('failed');
    });
  });

  describe('shutdown', () => {
    /** Starts a job and shuts the worker down once its handler is running. */
    async function startAndShutDown(
      handler: JobHandler<JsonObject>,
      options: Parameters<typeof start>[1] = {},
    ) {
      const shutdown = new AbortController();
      const running = gate();
      const started = await start(
        (context) => {
          running.open();
          return handler(context);
        },
        { ...options, shutdown: shutdown.signal },
      );
      await running.promise;
      shutdown.abort();
      return { ...started, shutdown };
    }

    it('should release a job whose handler returns normally after being told to stop', async () => {
      let code: string | undefined;
      const { job, result } = await startAndShutDown(async ({ signal }) => {
        await untilAborted(signal).catch(() => {
          code = reasonCode(signal);
        });
        // Winding down takes a moment, well within the grace period.
        await new Promise((resolve) => setTimeout(resolve, 50));
      });

      await expect(result).resolves.toMatchObject({ outcome: 'released' });
      expect(code).toBe('SHUTDOWN');
      expect(await row(job.id)).toMatchObject({
        state: 'pending',
        lastError: 'JobAbortedError: The worker is shutting down.',
      });
    });

    it('should release a job whose handler stops by throwing', async () => {
      const { job, result } = await startAndShutDown(({ signal }) => untilAborted(signal));

      const error = 'JobAbortedError: The worker is shutting down.';
      await expect(result).resolves.toEqual({ outcome: 'released', error });
      const stored = await row(job.id);
      expect(stored).toMatchObject({ state: 'pending', attempts: 1, lastError: error });
      expect(stored.retryInSeconds).toBe(0);
    });

    it('should fail instead of release a single attempt job', async () => {
      const { job, result } = await startAndShutDown(({ signal }) => untilAborted(signal), {
        definition: once,
      });

      await expect(result).resolves.toMatchObject({ outcome: 'failed' });
      expect((await row(job.id)).state).toBe('failed');
    });

    it('should fail a job that throws a PermanentError while stopping', async () => {
      const { job, result } = await startAndShutDown(async ({ signal }) => {
        await untilAborted(signal).catch(() => {
          throw new PermanentError('never again');
        });
      });

      await expect(result).resolves.toMatchObject({ outcome: 'failed' });
      expect((await row(job.id)).state).toBe('failed');
    });

    it('should abandon a handler that ignores the signal and let its lease expire', async () => {
      const stuck = gate();
      const timers = trackRunnerTimers();
      cleanups.push(timers.stop);
      const { job, result, shutdown } = await startAndShutDown(() => stuck.promise, {
        definition: once,
        leaseSeconds: 1,
      });

      await expect(result).resolves.toEqual({ outcome: 'abandoned', error: null });
      expect(await row(job.id)).toMatchObject({ state: 'running', lockToken: job.lockToken });
      expect(timers.alive()).toBe(0);
      expect(getEventListeners(shutdown.signal, 'abort')).toHaveLength(0);
      // It would never expire if the lease were still being renewed.
      await waitFor(() => leaseHasExpired(job.id));
      stuck.fail(new Error('late'));
    });

    it('should not turn into a timeout when it expires during the grace period', async () => {
      const stuck = gate();
      const { job, result } = await startAndShutDown(() => stuck.promise, {
        definition: defineJob('test.work', { timeoutSeconds: 0.3 }),
        graceMs: 600,
      });

      await expect(result).resolves.toEqual({ outcome: 'abandoned', error: null });
      expect((await row(job.id)).state).toBe('running');
      stuck.open();
    });

    it('should hand an already aborted signal to a job started during shutdown', async () => {
      const shutdown = new AbortController();
      shutdown.abort();
      let code: string | undefined;
      const { result } = await start(
        async ({ signal }) => {
          code = reasonCode(signal);
          signal.throwIfAborted();
        },
        { shutdown: shutdown.signal },
      );

      await expect(result).resolves.toMatchObject({ outcome: 'released' });
      expect(code).toBe('SHUTDOWN');
    });

    it('should release the job when the database answers again within the grace', async () => {
      const restore = await injectFault(HAND_BACK);
      const logger = recorder();
      const { job, result } = await startAndShutDown(({ signal }) => untilAborted(signal), {
        graceMs: 10_000,
        logger,
      });
      await waitFor(() => logger.has('Could not record the result'));
      await restore();

      await expect(result).resolves.toMatchObject({ outcome: 'released' });
      expect((await row(job.id)).state).toBe('pending');
    });

    it('should not wait for the whole lease when the database fails during shutdown', async () => {
      await injectFault(COMPLETION);
      const shutdown = new AbortController();
      const logger = recorder();
      const { job, result } = await start(async () => {}, {
        shutdown: shutdown.signal,
        leaseSeconds: 60,
        logger,
      });
      // The handler is done and the result is being retried when the shutdown arrives.
      await waitFor(() => logger.has('Could not record the result'));
      shutdown.abort();

      await expect(result).resolves.toEqual({ outcome: 'abandoned', error: null });
      expect((await row(job.id)).state).toBe('running');
    });
  });
});
