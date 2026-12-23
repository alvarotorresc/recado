import { createHook } from 'node:async_hooks';
import { connect, createServer, type Socket } from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { enqueue } from '../src/enqueue.js';
import { ConfigurationError, InstallationError, PermanentError } from '../src/errors.js';
import { fromPg } from '../src/executor.js';
import { defineJob, type JsonObject } from '../src/job.js';
import type { JobContext } from '../src/runner.js';
import type { Logger } from '../src/types.js';
import {
  createWorker,
  jittered,
  outageDelayMs,
  type Worker,
  type WorkerOptions,
} from '../src/worker.js';
import { createPool, describeBothModes, waitFor, type DatabaseContext } from './support/index.js';

const work = defineJob<{ n: number }>('test.work');
const other = defineJob('test.other');
const once = defineJob('test.once', { maxAttempts: 1 });
const flaky = defineJob('test.flaky', { retryBaseSeconds: 0.05 });

// Parts that tell the statements of the worker apart.
const CLAIM = "SET state = 'running'";
const UNHANDLED = 'NOT name = ANY';
const REAP = 'WITH expired';
const SCHEDULE_READ = 'last_slot AS';

/** A schedule that is due exactly once a year, so that no minute boundary matters. */
const YEARLY = '0 0 1 1 *';
const nothing = async () => {};

interface LogEntry {
  level: keyof Logger;
  message: string;
  context?: Record<string, unknown>;
  at: number;
}

function recorder() {
  const entries: LogEntry[] = [];
  const at = (level: keyof Logger) => (message: string, context?: Record<string, unknown>) => {
    entries.push({ level, message, context, at: performance.now() });
  };
  return {
    entries,
    of: (message: string) => entries.filter((entry) => entry.message.includes(message)),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
  };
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
function untilAborted({ signal }: { signal: AbortSignal }): Promise<never> {
  return new Promise((_, reject) => {
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

/** Every timer created by the worker or the runner, to check that none is left alive. */
function trackTimers() {
  const timers: { _destroyed: boolean }[] = [];
  const hook = createHook({
    init(_id, type, _trigger, resource) {
      if (type !== 'Timeout') return;
      // [0] is the message and [1] is this function.
      const caller = new Error().stack
        ?.split('\n')
        .slice(2)
        .find((line) => !line.includes('node:'));
      if (/\/src\/(worker|runner)\.ts/.test(caller ?? '')) {
        timers.push(resource as { _destroyed: boolean });
      }
    },
  }).enable();
  return {
    created: () => timers.length,
    alive: () => timers.filter((timer) => !timer._destroyed).length,
    stop: () => hook.disable(),
  };
}

/** A relay in front of the database, to take it away from one pool and give it back. */
async function startProxy(target: string) {
  const url = new URL(target);
  const sockets = new Set<Socket>();
  let down = false;
  let mute = false;
  const server = createServer((client) => {
    if (down) {
      client.destroy();
      return;
    }
    const upstream = connect(Number(url.port), url.hostname);
    if (mute) {
      sockets.add(client).add(upstream);
      return;
    }
    for (const [socket, peer] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => {
        sockets.delete(socket);
        peer.destroy();
      });
      socket.pipe(peer);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('The proxy has no port');
  const through = new URL(target);
  through.hostname = '127.0.0.1';
  through.port = String(address.port);
  const cut = () => {
    down = true;
    for (const socket of sockets) socket.destroy();
  };

  return {
    connectionString: through.toString(),
    cut,
    /** Connections opened from now on are accepted but never answered. */
    mute: (value: boolean) => {
      mute = value;
    },
    /** The open connections stop answering without closing; new ones work. */
    freeze: () => {
      for (const socket of sockets) socket.unpipe().pause();
    },
    restore: () => {
      down = false;
    },
    close: () => {
      cut();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('jittered', () => {
  it('should stay within 20 % of the value', () => {
    expect(jittered(1000, () => 0)).toBe(800);
    expect(jittered(1000, () => 0.5)).toBe(1000);
    expect(jittered(1000, () => 1)).toBeCloseTo(1200);
  });
});

describe('outageDelayMs', () => {
  const middle = () => 0.5;

  it('should double from the poll interval up to 30 seconds', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7].map((n) => outageDelayMs(n, 1000, middle));

    expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  it('should never pass 30 seconds, whatever the jitter and the number of failures', () => {
    expect(outageDelayMs(6, 1000, () => 1)).toBe(30_000);
    expect(outageDelayMs(100_000, 1000, () => 1)).toBe(30_000);
  });

  it('should not ask more often than usual when the interval is above 30 seconds', () => {
    expect(outageDelayMs(3, 60_000, middle)).toBe(60_000);
  });
});

describe('createWorker configuration', () => {
  // Never connects: nothing here reaches the database.
  const pool = new pg.Pool({ connectionString: 'postgresql://nobody@127.0.0.1:1/nothing' });
  const build = (options: Partial<WorkerOptions> = {}) => createWorker({ pool, ...options });
  const withHandler = () => {
    const worker = build();
    worker.handle(work, nothing);
    return worker;
  };

  afterAll(() => pool.end());

  it.each<[string, Partial<WorkerOptions>]>([
    ['no pool', { pool: undefined }],
    ['a pool that is not one', { pool: {} as pg.Pool }],
    ['zero concurrency', { concurrency: 0 }],
    ['a fractional concurrency', { concurrency: 1.5 }],
    ['a zero poll interval', { pollIntervalMs: 0 }],
    ['a poll interval that is not a number', { pollIntervalMs: Number.NaN }],
    ['a poll interval no timer can hold', { pollIntervalMs: 2 ** 31 }],
    ['a zero lease', { leaseSeconds: 0 }],
    ['an endless lease', { leaseSeconds: Infinity }],
    ['a negative shutdown timeout', { shutdownTimeoutMs: -1 }],
    ['a negative grace', { shutdownGraceMs: -1 }],
    ['a zero maintenance interval', { maintenanceIntervalMs: 0 }],
    ['a negative retention', { retention: { completedDays: -1 } }],
    ['an endless retention', { retention: { failedDays: Infinity } }],
    ['a hook that is not a function', { onFailed: 'log' as unknown as () => void }],
    ['a formatter that is not a function', { formatError: 1 as unknown as () => string }],
    ['a logger with a missing level', { logger: { info() {}, warn() {} } as unknown as Logger }],
  ])('should reject %s', (_name, options) => {
    expect(() => build(options)).toThrow(ConfigurationError);
  });

  it('should reject a second handler for the same job', () => {
    expect(() => withHandler().handle(work, nothing)).toThrow(ConfigurationError);
  });

  it('should reject a handler that is not a function', () => {
    expect(() => build().handle(work, undefined as unknown as () => Promise<void>)).toThrow(
      ConfigurationError,
    );
  });

  it('should reject a second schedule with the same name', () => {
    const worker = withHandler();
    worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, work, { n: 1 });

    expect(() => worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, work, { n: 1 })).toThrow(
      /already defined/,
    );
  });

  it.each([
    ['an empty name', '', YEARLY, 'UTC', {}, /name/],
    ['an invalid cron', 'a', '* * *', 'UTC', {}, /cron/],
    ['an invalid time zone', 'a', YEARLY, 'Mars/Olympus', {}, /time zone/],
    ['a payload that is not an object', 'a', YEARLY, 'UTC', [1], /payload/],
  ])('should reject a schedule with %s', (_case, name, cron, timezone, payload, message) => {
    const schedule = () =>
      withHandler().schedule(name, cron, { timezone }, work, payload as { n: number });

    expect(schedule).toThrow(ConfigurationError);
    expect(schedule).toThrow(message);
  });

  it('should reject a schedule of a job without a handler in this worker', () => {
    expect(() => withHandler().schedule('a', YEARLY, { timezone: 'UTC' }, other)).toThrow(
      /call handle\(\)/,
    );
  });

  it('should stop without having started, returning the same promise every time', async () => {
    const worker = build();

    const first = worker.stop();

    expect(worker.stop()).toBe(first);
    await first;
    expect(pool.listenerCount('error')).toBe(0);
  });

  it('should not start, or accept handlers, after stop', async () => {
    const worker = withHandler();
    await worker.stop();

    await expect(worker.start()).rejects.toThrow(ConfigurationError);
    expect(() => worker.handle(other, nothing)).toThrow(ConfigurationError);
    expect(() => worker.schedule('a', YEARLY, { timezone: 'UTC' }, work, { n: 1 })).toThrow(
      ConfigurationError,
    );
  });
});

describeBothModes('createWorker', (ctx: DatabaseContext) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  const cleanups: (() => unknown)[] = [];
  const triggers: string[] = [];

  beforeAll(() => {
    process.on('unhandledRejection', onUnhandled);
  });

  afterAll(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    // In reverse: locks are released and workers stopped before their pools end.
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    for (const trigger of triggers.splice(0)) {
      await ctx.adminPool.query(`DROP TRIGGER IF EXISTS ${trigger} ON queue.jobs`);
    }
    vi.restoreAllMocks();
    expect(unhandled).toEqual([]);
  });

  function newWorker(options: Partial<WorkerOptions> = {}) {
    const logger = recorder();
    const worker: Worker = createWorker({
      pool: ctx.pool,
      pollIntervalMs: 50,
      shutdownTimeoutMs: 300,
      shutdownGraceMs: 100,
      logger,
      ...options,
    });
    cleanups.push(() => worker.stop());
    return Object.assign(worker, { logger });
  }

  /** A pool that remembers every statement sent through it. */
  function countingPool() {
    const pool = createPool(ctx.connectionString);
    cleanups.push(() => pool.end());
    const calls: { sql: string; done: boolean }[] = [];
    pool.on('connect', (client) => {
      const query = client.query.bind(client) as (config: pg.QueryConfig) => Promise<unknown>;
      client.query = ((config: pg.QueryConfig) => {
        const call = { sql: config.text, done: false };
        calls.push(call);
        return query(config).finally(() => {
          call.done = true;
        });
      }) as unknown as pg.PoolClient['query'];
    });
    const matching = (part: string) => calls.filter((call) => call.sql.includes(part));
    return {
      pool,
      count: (part: string) => matching(part).length,
      answered: (part: string) => matching(part).filter((call) => call.done).length,
    };
  }

  /** A pool with no error listeners of its own, as an application may well have. */
  function barePool(connectionString = ctx.connectionString) {
    const pool = new pg.Pool({ connectionString, max: 5 });
    cleanups.push(() => pool.end());
    return pool;
  }

  async function proxy() {
    const relay = await startProxy(ctx.connectionString);
    cleanups.push(() => relay.close());
    return relay;
  }

  const add = async (n = 1) => {
    const result = await enqueue(ctx.db, work, { n });
    return result.status === 'enqueued' ? result.id : '';
  };

  async function sql<Row extends object>(text: string, params: unknown[] = []): Promise<Row[]> {
    return (await ctx.adminPool.query<Row>(text, params)).rows;
  }

  interface Row {
    id: string;
    name: string;
    state: string;
    attempts: number;
    lastError: string | null;
    payload: JsonObject;
    slot: Date | null;
  }

  const jobs = () =>
    sql<Row>(
      `SELECT id::text AS id, name, state, attempts, last_error AS "lastError", payload, slot
       FROM queue.jobs ORDER BY queue.jobs.id`,
    );

  const count = async (state: string) =>
    (
      await sql<{ n: number }>('SELECT count(*)::int AS n FROM queue.jobs WHERE state = $1', [
        state,
      ])
    )[0]!.n;

  const waitForCount = (state: string, expected: number) =>
    waitFor(async () => (await count(state)) === expected, {
      message: `${expected} jobs in state ${state}`,
    });

  /** Makes the database itself fail, or slow down, the writes that match `when`. */
  async function injectFault(
    event: 'INSERT' | 'UPDATE' | 'DELETE',
    when: string,
    body = `RAISE EXCEPTION 'injected fault';`,
  ): Promise<() => Promise<void>> {
    const name = `test_fault_${triggers.length}`;
    triggers.push(name);
    await ctx.adminPool.query(`
      CREATE OR REPLACE FUNCTION public.${name}() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN ${body} IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END $$;
      CREATE TRIGGER ${name} BEFORE ${event} ON queue.jobs
        FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION public.${name}();
    `);
    return async () => {
      await ctx.adminPool.query(`DROP TRIGGER IF EXISTS ${name} ON queue.jobs`);
    };
  }

  /** Runs `lock` in a transaction that stays open until the returned function is called. */
  async function hold(lock: string): Promise<() => Promise<void>> {
    const client = await ctx.adminPool.connect();
    await client.query('BEGIN');
    await client.query(lock);
    let held = true;
    const release = async () => {
      if (!held) return;
      held = false;
      await client.query('ROLLBACK');
      client.release();
    };
    cleanups.push(release);
    return release;
  }

  /** Makes every write that matches `when` wait until released. Reads go through. */
  async function holdWrites(when: string) {
    const release = await hold('SELECT pg_advisory_xact_lock(4242)');
    await injectFault('UPDATE', when, 'PERFORM pg_advisory_xact_lock(4242);');
    const blocked = () =>
      waitFor(
        async () =>
          (
            await sql(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)
          ).length > 0,
        { message: 'a statement to be held' },
      );
    return { release, blocked };
  }

  const holdClaims = () => holdWrites(`OLD.state = 'pending' AND NEW.state = 'running'`);

  const lockJobs = () => hold('LOCK TABLE queue.jobs IN ACCESS EXCLUSIVE MODE');

  const makeDue = () => sql(`UPDATE queue.schedules SET last_slot = '2000-01-01'`);

  const overdue = (name: string, seconds = 61) =>
    sql(
      `INSERT INTO queue.jobs (name, run_at) VALUES ($1, now() - make_interval(secs => $2::int))`,
      [name, seconds],
    );

  const expired = (name: string, total: number, maxAttempts: number) =>
    sql(
      `INSERT INTO queue.jobs
         (name, state, attempts, max_attempts, lock_token, locked_until)
       SELECT $1, 'running', 1, $3::int, gen_random_uuid(), now() - interval '1 second'
       FROM generate_series(1, $2::int)`,
      [name, total, maxAttempts],
    );

  const finished = (state: 'completed' | 'failed', total: number, days: number) =>
    sql(
      `INSERT INTO queue.jobs (name, state, finished_at)
       SELECT 'old', $1, now() - make_interval(days => $3::int) FROM generate_series(1, $2::int)`,
      [state, total, days],
    );

  describe('claiming', () => {
    it('should only claim as many jobs as it has free slots', async () => {
      const release = gate();
      const worker = newWorker({ concurrency: 3 });
      worker.handle(work, () => release.promise);
      await add();
      await worker.start();
      await waitForCount('running', 1);

      for (let n = 0; n < 5; n += 1) await add(n);
      await waitForCount('running', 3);

      expect(await count('pending')).toBe(3);
      expect((await jobs()).filter((job) => job.attempts === 0)).toHaveLength(3);
      release.open();
      await waitForCount('completed', 6);
    });

    it('should run four jobs at a time by default', async () => {
      const release = gate();
      let started = 0;
      const worker = newWorker();
      worker.handle(work, async () => {
        started += 1;
        await release.promise;
      });
      for (let n = 0; n < 7; n += 1) await add(n);

      await worker.start();
      await waitFor(() => started === 4);

      expect(await count('pending')).toBe(3);
      release.open();
      await waitForCount('completed', 7);
    });

    it('should claim again without waiting after a full answer', async () => {
      const worker = newWorker({ concurrency: 2, pollIntervalMs: 60_000 });
      worker.handle(work, nothing);
      for (let n = 0; n < 9; n += 1) await add(n);

      await worker.start();

      await waitForCount('completed', 9);
    });

    it('should wait for the poll interval after an answer with room to spare', async () => {
      const { pool, count: sent } = countingPool();
      const failed: string[] = [];
      const worker = newWorker({
        pool,
        pollIntervalMs: 60_000,
        onFailed: ({ id }) => void failed.push(id),
      });
      worker.handle(work, async () => {
        throw new PermanentError('no');
      });
      await add();

      await worker.start();
      await waitFor(() => failed.length === 1);

      expect(sent(CLAIM)).toBe(1);
    });

    it('should pick up jobs enqueued while it is idle', async () => {
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool });
      worker.handle(work, nothing);
      await worker.start();
      await waitFor(() => sent(CLAIM) >= 3);

      await add();

      await waitForCount('completed', 1);
    });

    it('should never have two claims in flight', async () => {
      const { pool, count: sent } = countingPool();
      // Schedules are checked at the maintenance interval here, and firing one asks for a claim.
      const worker = newWorker({ pool, pollIntervalMs: 60_000, maintenanceIntervalMs: 50 });
      worker.handle(work, nothing);
      worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, work, { n: 2 });
      await add();
      const claims = await holdClaims();
      await worker.start();
      await claims.blocked();

      await makeDue();
      const passes = sent(SCHEDULE_READ);
      await waitFor(async () => (await jobs()).length === 2 && sent(SCHEDULE_READ) > passes + 2);

      expect(sent(CLAIM)).toBe(1);
      await claims.release();
      await waitForCount('completed', 2);
    });

    it('should not let a slow type hold back another worker of the same process', async () => {
      const release = gate();
      const slow = newWorker({ concurrency: 1 });
      slow.handle(other, () => release.promise);
      const fast = newWorker({ concurrency: 1 });
      fast.handle(work, nothing);
      await enqueue(ctx.db, other, {});
      await enqueue(ctx.db, other, {});

      await slow.start();
      await fast.start();
      await waitForCount('running', 1);
      for (let n = 0; n < 5; n += 1) await add(n);

      await waitForCount('completed', 5);
      release.open();
      await waitForCount('completed', 7);
    });
  });

  describe('running jobs', () => {
    it('should renew the lease before starting when the claim was answered late', async () => {
      const { pool, answered } = countingPool();
      const worker = newWorker({ pool, leaseSeconds: 6 });
      // The lease starts when the claim is run, and over a third of it goes by in the answer.
      await injectFault(
        'UPDATE',
        `OLD.state = 'pending' AND NEW.state = 'running'`,
        'PERFORM pg_sleep(2.5);',
      );
      let renewals = -1;
      worker.handle(work, async () => {
        renewals = answered('SET locked_until');
      });
      await add();

      await worker.start();

      await waitForCount('completed', 1);
      expect(renewals).toBe(1);
    });

    it('should run a job enqueued in a transaction only if it commits', async () => {
      const seen: number[] = [];
      const worker = newWorker();
      worker.handle(work, async ({ payload }) => {
        seen.push(payload.n);
      });
      await worker.start();
      const client = await ctx.pool.connect();
      try {
        await client.query('BEGIN');
        await enqueue(fromPg(client), work, { n: 1 });
        await client.query('ROLLBACK');
        await client.query('BEGIN');
        await enqueue(fromPg(client), work, { n: 2 });
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      await waitForCount('completed', 1);

      expect(seen).toEqual([2]);
      expect(await jobs()).toHaveLength(1);
    });

    it('should retry a failing job until it succeeds', async () => {
      const attempts: number[] = [];
      const worker = newWorker();
      worker.handle(flaky, async ({ attempt, maxAttempts }) => {
        expect(maxAttempts).toBe(10);
        attempts.push(attempt);
        if (attempt < 3) throw new Error('not yet');
      });
      await enqueue(ctx.db, flaky, {});

      await worker.start();
      await waitForCount('completed', 1);

      expect(attempts).toEqual([1, 2, 3]);
      expect((await jobs())[0]).toMatchObject({ attempts: 3, lastError: 'Error: not yet' });
    });

    it('should store what the formatter of the application returns', async () => {
      const worker = newWorker({ formatError: () => 'redacted' });
      worker.handle(once, async () => {
        throw new Error('secret');
      });
      await enqueue(ctx.db, once, {});

      await worker.start();
      await waitForCount('failed', 1);

      expect((await jobs())[0]!.lastError).toBe('redacted');
    });
  });

  describe('onFailed', () => {
    it('should report a job that fails for good, and not one that will be retried', async () => {
      const failed: unknown[] = [];
      const worker = newWorker({ onFailed: (job) => void failed.push(job) });
      worker.handle(work, async ({ payload }) => {
        if (payload.n === 1) throw new Error('later');
        throw new PermanentError('no such address');
      });
      await add(1);
      const id = await add(2);

      await worker.start();
      await waitFor(() => failed.length > 0);
      await waitForCount('running', 0);
      await worker.stop();

      expect(failed).toEqual([{ id, name: 'test.work', error: 'PermanentError: no such address' }]);
    });

    it('should report the jobs that maintenance sets aside, with their error', async () => {
      const failed: { id: string; name: string; error: string | null }[] = [];
      await expired('orphan', 1, 1);
      await expired('orphan', 1, 5);
      const worker = newWorker({ onFailed: (job) => void failed.push(job) });

      await worker.start();
      await waitFor(() => failed.length > 0);
      await worker.stop();

      const [first] = await jobs();
      expect(failed).toEqual([{ id: first!.id, name: 'orphan', error: first!.lastError }]);
      expect(first!.lastError).toMatch(/lease expired/);
    });

    it.each([
      [
        'throws',
        () => {
          throw new Error('hook');
        },
      ],
      ['rejects', () => Promise.reject(new Error('hook'))],
    ])('should log a hook that %s and carry on', async (_case, onFailed) => {
      const worker = newWorker({ concurrency: 1, onFailed });
      worker.handle(once, async () => {
        throw new Error('no');
      });
      worker.handle(work, nothing);
      await enqueue(ctx.db, once, {});
      await add();

      await worker.start();

      await waitForCount('completed', 1);
      await waitFor(() => worker.logger.of('onFailed hook failed').length === 1);
    });

    it('should not hold back claiming while the hook runs', async () => {
      const worker = newWorker({ concurrency: 1, onFailed: () => new Promise<void>(() => {}) });
      worker.handle(once, async () => {
        throw new Error('no');
      });
      worker.handle(work, nothing);
      await enqueue(ctx.db, once, {});
      await add();

      await worker.start();

      await waitForCount('completed', 1);
    });
  });

  describe('logger', () => {
    it.each<[string, Logger[keyof Logger]]>([
      [
        'throws',
        () => {
          throw new Error('logger');
        },
      ],
      ['rejects', () => Promise.reject(new Error('logger'))],
    ])('should carry on with a logger that %s', async (_case, broken) => {
      const logger = { info: broken, warn: broken, error: broken };
      await overdue('nobody');
      const worker = newWorker({
        logger,
        onFailed: () => Promise.reject(new Error('hook')),
      });
      worker.handle(once, async () => {
        throw new Error('no');
      });
      worker.handle(work, nothing);
      await enqueue(ctx.db, once, {});
      await add();

      await worker.start();

      await waitForCount('completed', 1);
      await waitForCount('failed', 1);
    });
  });

  describe('database errors', () => {
    const CLAIMING = `OLD.state = 'pending' AND NEW.state = 'running'`;

    it('should wait longer after each error and go back to normal once it works', async () => {
      const worker = newWorker();
      worker.handle(work, nothing);
      let heal = await injectFault('UPDATE', CLAIMING);
      await add();
      await worker.start();
      const errors = () => worker.logger.of('Could not claim jobs');

      await waitFor(() => errors().length >= 5);
      const gaps = errors()
        .slice(1, 5)
        .map((entry, i) => entry.at - errors()[i]!.at);
      gaps.forEach((gap, i) => expect(gap).toBeGreaterThan(50 * 2 ** i * 0.8 - 5));

      await heal();
      await waitForCount('completed', 1);
      expect(worker.logger.of('Able to claim jobs again')).toHaveLength(1);

      const before = errors().length;
      heal = await injectFault('UPDATE', CLAIMING);
      await add();
      await waitFor(() => errors().length >= before + 2);
      const [first, second] = errors().slice(before);
      // Without starting over, this wait would be above a second.
      expect(second!.at - first!.at).toBeLessThan(600);
      await heal();
    });

    it('should say nothing on the console, but warn the process once per outage', async () => {
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        vi.spyOn(console, method),
      );
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool, logger: undefined, pollIntervalMs: 10 });
      worker.handle(work, nothing);
      const heal = await injectFault('UPDATE', CLAIMING);
      await add();

      await worker.start();
      await waitFor(() => sent(CLAIM) >= 7);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toEqual([
        expect.stringMatching(/could not claim jobs 5 times.*injected fault/),
        { type: 'RecadoWarning' },
      ]);
      for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
      await heal();
    });

    it('should not raise a process warning when there is a logger', async () => {
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
      const worker = newWorker({ pollIntervalMs: 10 });
      worker.handle(work, nothing);
      const heal = await injectFault('UPDATE', CLAIMING);
      await add();

      await worker.start();
      await waitFor(() => worker.logger.of('Could not claim jobs').length >= 6);

      expect(warn).not.toHaveBeenCalled();
      await heal();
    });

    it('should carry on when the database goes away and comes back', async () => {
      const relay = await proxy();
      const pool = barePool(relay.connectionString);
      const release = gate();
      let started = 0;
      const worker = newWorker({ pool, leaseSeconds: 30 });
      worker.handle(work, async ({ payload }) => {
        started += 1;
        if (payload.n === 1) await release.promise;
      });
      await add(1);
      await worker.start();
      await waitFor(() => started === 1);
      // Leaves idle connections, so that the pool itself hears about the outage.
      await Promise.all([1, 2, 3].map(() => pool.query('SELECT pg_sleep(0.05)')));

      relay.cut();
      await waitFor(() => worker.logger.of('A database connection failed').length > 0);
      release.open();
      await waitFor(() => worker.logger.of('Could not claim jobs').length >= 2);
      await waitFor(() => worker.logger.of('Could not record the result').length >= 1);
      await add(2);
      relay.restore();

      await waitForCount('completed', 2);
      expect((await jobs()).map((job) => job.attempts)).toEqual([1, 1]);
    });

    it('should claim again when a connection stops answering without failing', async () => {
      const relay = await proxy();
      const pool = barePool(relay.connectionString);
      // A pool does not end while one of its connections hangs.
      cleanups.push(() => {
        // The worker has stopped listening by now.
        pool.on('error', () => {});
        relay.cut();
      });
      const worker = newWorker({
        pool,
        leaseSeconds: 3,
        pollIntervalMs: 20,
        maintenanceIntervalMs: 500,
      });
      worker.handle(work, nothing);
      await add();
      await worker.start();
      await waitForCount('completed', 1);

      relay.freeze();
      await add();

      await waitForCount('completed', 2);
      expect(worker.logger.of('Could not claim jobs')).not.toHaveLength(0);
    });

    it('should claim again when a connection never finishes opening', async () => {
      const relay = await proxy();
      const pool = barePool(relay.connectionString);
      // A pool does not end while one of its connections hangs.
      cleanups.push(() => {
        // The worker has stopped listening by now.
        pool.on('error', () => {});
        relay.cut();
      });
      relay.mute(true);
      const logger = recorder();
      const worker = newWorker({
        pool,
        leaseSeconds: 3,
        pollIntervalMs: 20,
        logger,
      });
      worker.handle(work, nothing);
      await add();

      await expect(worker.start()).rejects.toThrow('did not answer');
      relay.mute(false);
      await worker.start();

      await waitForCount('completed', 1);
    });

    it('should keep the process alive when a checked out client loses its connection', async () => {
      const relay = await proxy();
      const pool = barePool(relay.connectionString);
      const worker = newWorker({ pool });
      worker.handle(work, nothing);
      await worker.start();
      const client = await pool.connect();
      await client.query('SELECT 1');

      relay.cut();

      await waitFor(() => worker.logger.of('A database connection failed').length > 0);
      await expect(client.query('SELECT 1')).rejects.toThrow();
      client.release(true);
      relay.restore();
      await add();
      await waitForCount('completed', 1);
    });

    it('should carry on after the server ends every session', async () => {
      const pool = barePool();
      const release = gate();
      const worker = newWorker({ pool });
      worker.handle(work, ({ payload }) => (payload.n === 1 ? release.promise : nothing()));
      await add(1);
      await worker.start();
      await waitForCount('running', 1);
      const held = await pool.connect();
      cleanups.push(() => held.release(true));

      await sql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND usename = 'app'`);
      release.open();
      // Not through ctx.pool: its sessions were ended too, and it may not know yet.
      await enqueue(fromPg(ctx.adminPool), work, { n: 2 });

      await waitForCount('completed', 2);
    });
  });

  describe('start', () => {
    it('should reject an installation it cannot use, leave nothing behind and allow a retry', async () => {
      const pool = barePool();
      const worker = newWorker({ pool });
      worker.handle(work, nothing);
      await sql('UPDATE queue.meta SET version = 99');
      cleanups.push(() => sql('UPDATE queue.meta SET version = 1'));

      await expect(worker.start()).rejects.toThrow(InstallationError);
      expect(pool.listenerCount('error')).toBe(0);

      await sql('UPDATE queue.meta SET version = 1');
      await worker.start();
      await add();
      await waitForCount('completed', 1);
    });

    it('should reject a second start and late registrations', async () => {
      const worker = newWorker();
      worker.handle(work, nothing);
      const first = worker.start();

      await expect(worker.start()).rejects.toThrow(ConfigurationError);
      await first;
      await expect(worker.start()).rejects.toThrow(ConfigurationError);
      expect(() => worker.handle(other, nothing)).toThrow(ConfigurationError);
      expect(() => worker.schedule('a', YEARLY, { timezone: 'UTC' }, work, { n: 1 })).toThrow(
        ConfigurationError,
      );
    });
  });

  describe('stop', () => {
    it('should wait for the jobs that finish within the timeout, and claim no more', async () => {
      const release = gate();
      // One slot, so that the job fills the answer and its slot would be filled at once.
      const worker = newWorker({ concurrency: 1, shutdownTimeoutMs: 60_000 });
      let signal: AbortSignal | undefined;
      worker.handle(work, async (context) => {
        signal = context.signal;
        await release.promise;
      });
      await add();
      await worker.start();
      await waitFor(() => signal);

      let stopped = false;
      const stopping = worker.stop().then(() => {
        stopped = true;
      });
      await add(2);
      expect(await count('running')).toBe(1);
      expect(stopped).toBe(false);
      release.open();
      await stopping;

      expect(signal!.aborted).toBe(false);
      expect((await jobs()).map((job) => job.state)).toEqual(['completed', 'pending']);
    });

    it('should return at once when nothing is in flight', async () => {
      const worker = newWorker({ shutdownTimeoutMs: 600_000 });
      worker.handle(work, nothing);
      await worker.start();
      await add();
      await waitForCount('completed', 1);

      await worker.stop();
    });

    it('should hand over the jobs that stop when told, for another worker to take', async () => {
      const failed: string[] = [];
      let started = 0;
      const running = async (context: JobContext<JsonObject>) => {
        started += 1;
        await untilAborted(context);
      };
      const first = newWorker({ onFailed: ({ name }) => void failed.push(name) });
      first.handle(work, running);
      first.handle(once, running);
      await add();
      await enqueue(ctx.db, once, {});
      await first.start();
      await waitFor(() => started === 2);
      const second = newWorker();
      second.handle(work, nothing);
      second.handle(once, nothing);
      await second.start();

      await first.stop();

      await waitForCount('completed', 1);
      expect((await jobs()).map(({ state, attempts }) => ({ state, attempts }))).toEqual([
        { state: 'completed', attempts: 2 },
        { state: 'failed', attempts: 1 },
      ]);
      expect(failed).toEqual(['test.once']);
    });

    it('should leave a job that ignores the signal running, for its lease to expire', async () => {
      const release = gate();
      let started = 0;
      const worker = newWorker({ shutdownTimeoutMs: 50, shutdownGraceMs: 50 });
      worker.handle(work, async () => {
        started += 1;
        await release.promise;
      });
      await add();
      await worker.start();
      await waitFor(() => started === 1);

      await worker.stop();

      expect((await jobs())[0]).toMatchObject({ state: 'running', attempts: 1 });
      release.open();
    });

    it('should wait for a claim in flight and run the jobs it brings', async () => {
      const release = gate();
      const signals: AbortSignal[] = [];
      const { pool, answered } = countingPool();
      const worker = newWorker({ pool, shutdownTimeoutMs: 60_000 });
      worker.handle(work, async ({ signal }) => {
        signals.push(signal);
        await release.promise;
      });
      await add(1);
      await add(2);
      const claims = await holdClaims();
      await worker.start();
      await claims.blocked();
      // The first maintenance pass is over, so that the claim is all that is in flight.
      await waitFor(() => answered(UNHANDLED) === 1);

      const stopping = worker.stop();
      await claims.release();
      await waitFor(() => signals.length === 2);
      // They run within the timeout: they are not told to stop as soon as they arrive.
      await count('running');
      expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
      release.open();
      await stopping;

      expect((await jobs()).map((job) => job.state)).toEqual(['completed', 'completed']);
    });

    it('should not end before the jobs told to stop are recorded', async () => {
      const release = gate();
      let told = false;
      const worker = newWorker({ shutdownTimeoutMs: 50, shutdownGraceMs: 60_000 });
      worker.handle(work, async (context) => {
        await untilAborted(context).catch(() => {});
        told = true;
        await release.promise;
      });
      await add();
      await worker.start();
      await waitForCount('running', 1);

      let stopped = false;
      const stopping = worker.stop().then(() => {
        stopped = true;
      });
      await waitFor(() => told);
      await count('running');
      expect(stopped).toBe(false);
      release.open();
      await stopping;

      expect((await jobs())[0]).toMatchObject({ state: 'pending', attempts: 1 });
    });

    it('should hand back, without running them, the jobs of a claim that answers too late', async () => {
      const failed: unknown[] = [];
      let started = 0;
      const handler = async () => {
        started += 1;
      };
      const worker = newWorker({
        shutdownTimeoutMs: 50,
        shutdownGraceMs: 10,
        onFailed: (job) => void failed.push(job),
      });
      worker.handle(work, handler);
      worker.handle(once, handler);
      await add();
      await enqueue(ctx.db, once, {});
      const claims = await holdClaims();
      await worker.start();
      await claims.blocked();

      await worker.stop();
      await claims.release();

      await waitFor(() => failed.length === 1);
      await waitForCount('running', 0);
      const rows = await jobs();
      expect(rows.map(({ state, attempts }) => ({ state, attempts }))).toEqual([
        { state: 'pending', attempts: 1 },
        { state: 'failed', attempts: 1 },
      ]);
      expect(rows[1]!.lastError).toMatch(/before the job could start/);
      expect(failed).toEqual([{ id: rows[1]!.id, name: 'test.once', error: rows[1]!.lastError }]);
      expect(started).toBe(0);
    });

    it('should end within its limits when the database does not answer', async () => {
      const release = gate();
      let started = 0;
      const worker = newWorker({
        shutdownTimeoutMs: 300,
        maintenanceIntervalMs: 20,
        pollIntervalMs: 20,
      });
      worker.handle(work, async () => {
        started += 1;
        await release.promise;
      });
      await add();
      await worker.start();
      await waitFor(() => started === 1);
      await lockJobs();
      release.open();

      const before = performance.now();
      await worker.stop();

      expect(performance.now() - before).toBeLessThan(3000);
    });

    it('should not leave the worker running when called during start', async () => {
      const timers = trackTimers();
      cleanups.push(() => timers.stop());
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool, shutdownTimeoutMs: 5000 });
      worker.handle(work, nothing);
      worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, work, { n: 1 });
      await add();

      const starting = worker.start();
      await worker.stop();
      await starting;

      expect(sent(CLAIM) + sent(REAP) + sent(SCHEDULE_READ)).toBe(0);
      expect(timers.alive()).toBe(0);
      expect(pool.listenerCount('acquire')).toBe(0);
      expect((await jobs())[0]).toMatchObject({ state: 'pending', attempts: 0 });
      await expect(worker.start()).rejects.toThrow(ConfigurationError);
    });

    it('should end a start that the database does not answer, and not run afterwards', async () => {
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool, shutdownTimeoutMs: 100, shutdownGraceMs: 10 });
      worker.handle(work, nothing);
      const release = await hold('LOCK TABLE queue.meta IN ACCESS EXCLUSIVE MODE');
      const starting = worker.start();
      await waitFor(() => sent('FROM queue.meta') === 1);

      await worker.stop();
      await release();
      await starting;

      expect(sent(CLAIM) + sent(REAP)).toBe(0);
    });

    it('should leave no timer or listener behind, and the pool open', async () => {
      const timers = trackTimers();
      cleanups.push(() => timers.stop());
      const pool = barePool();
      const events = ['error', 'acquire', 'release'] as const;
      const listeners = () => events.map((event) => pool.listenerCount(event));
      const before = listeners();
      const worker = newWorker({ pool, shutdownTimeoutMs: 5000 });
      worker.handle(work, untilAborted);
      worker.handle(once, nothing);
      worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, once);
      await enqueue(ctx.db, once, {});
      await worker.start();
      await waitForCount('completed', 1);
      const client = await pool.connect();
      const guarded = client.listenerCount('error');
      expect(listeners()).not.toEqual(before);

      await worker.stop();

      expect(timers.created()).toBeGreaterThan(0);
      expect(timers.alive()).toBe(0);
      expect(listeners()).toEqual(before);
      expect(client.listenerCount('error')).toBe(guarded - 1);
      client.release();
      expect((await pool.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    });

    it('should wait for the onFailed hook', async () => {
      const release = gate();
      let called = false;
      const worker = newWorker({
        shutdownTimeoutMs: 60_000,
        onFailed: async () => {
          called = true;
          await release.promise;
        },
      });
      worker.handle(once, async () => {
        throw new Error('no');
      });
      await enqueue(ctx.db, once, {});
      await worker.start();
      await waitFor(() => called);

      let stopped = false;
      const stopping = worker.stop().then(() => {
        stopped = true;
      });
      // A round trip to the database, so that a stop that does not wait has time to end.
      await count('failed');
      expect(stopped).toBe(false);
      release.open();
      await stopping;
    });

    it('should not wait for a hook beyond its limits', async () => {
      let called = false;
      const worker = newWorker({
        shutdownTimeoutMs: 100,
        onFailed: () => {
          called = true;
          return new Promise<void>(() => {});
        },
      });
      worker.handle(once, async () => {
        throw new Error('no');
      });
      await enqueue(ctx.db, once, {});
      await worker.start();
      await waitFor(() => called);

      await worker.stop();
    });
  });

  describe('maintenance', () => {
    it('should recover every expired job in one pass, batch after batch', async () => {
      await expired('orphan', 250, 10);
      const worker = newWorker({ maintenanceIntervalMs: 600_000 });

      await worker.start();

      await waitForCount('pending', 250);
    });

    it('should repeat at its interval', async () => {
      const worker = newWorker({ maintenanceIntervalMs: 20 });
      await worker.start();
      await expired('orphan', 1, 10);
      await waitForCount('pending', 1);
      await expired('orphan', 1, 10);

      await waitForCount('pending', 2);
    });

    it('should delete old jobs in batches, with a limit for each pass', async () => {
      await finished('completed', 12_500, 8);
      await overdue('nobody');
      const worker = newWorker({ maintenanceIntervalMs: 600_000 });

      await worker.start();
      // Looking for unhandled jobs comes after deleting.
      await waitFor(() => worker.logger.of('overdue jobs').length === 1);

      expect(await count('completed')).toBe(2500);
    });

    it('should keep finished jobs for as long as asked', async () => {
      await finished('completed', 1, 2);
      await finished('completed', 1, 4);
      await finished('failed', 1, 4);
      await finished('failed', 1, 6);
      const worker = newWorker({ retention: { completedDays: 3, failedDays: 5 } });

      await worker.start();

      await waitFor(async () => (await jobs()).length === 2);
      expect((await jobs()).map((job) => job.state)).toEqual(['completed', 'failed']);
    });

    it('should report overdue unhandled jobs once, again after an hour and if they return', async () => {
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool, maintenanceIntervalMs: 10 });
      worker.handle(work, nothing);
      const reports = () => worker.logger.of('no handler for');
      const passes = async (n: number) => {
        const before = sent(UNHANDLED);
        await waitFor(() => sent(UNHANDLED) >= before + n);
      };
      await overdue('nobody');
      await worker.start();
      await passes(5);
      expect(reports()).toHaveLength(1);
      expect(reports()[0]).toMatchObject({
        level: 'warn',
        context: { jobs: [{ name: 'nobody', count: 1 }] },
      });

      const realNow = performance.now.bind(performance);
      vi.spyOn(performance, 'now').mockImplementation(() => realNow() + 3_600_000);
      await passes(5);
      expect(reports()).toHaveLength(2);

      await sql('DELETE FROM queue.jobs');
      await passes(3);
      await overdue('nobody');
      await passes(5);
      expect(reports()).toHaveLength(3);
      expect(await count('pending')).toBe(1);
    });

    it('should only report jobs more than a minute late, of types it does not handle', async () => {
      await overdue('recent', 30);
      await overdue('test.other', 120);
      await overdue('forgotten', 61);
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool });
      worker.handle(other, untilAborted);

      await worker.start();
      await waitFor(() => worker.logger.of('no handler for').length > 0);

      expect(sent(UNHANDLED)).toBe(1);
      expect(worker.logger.of('no handler for')[0]!.context).toMatchObject({
        jobs: [{ name: 'forgotten' }],
      });
    });

    it('should do the other tasks when recovering expired jobs fails', async () => {
      await expired('orphan', 1, 10);
      await finished('completed', 1, 8);
      await overdue('nobody');
      await injectFault('UPDATE', `OLD.state = 'running'`);
      const worker = newWorker();

      await worker.start();

      await waitFor(() => worker.logger.of('no handler for').length === 1);
      expect(await count('completed')).toBe(0);
      expect(worker.logger.of('Could not recover expired jobs')).not.toHaveLength(0);
    });

    it('should do the other tasks when deleting old jobs fails', async () => {
      await expired('orphan', 1, 10);
      await finished('completed', 1, 8);
      await overdue('nobody');
      await injectFault('DELETE', 'true');
      const worker = newWorker();

      await worker.start();

      await waitFor(() => worker.logger.of('no handler for').length === 1);
      expect(await count('running')).toBe(0);
      expect(worker.logger.of('Could not delete old jobs')).not.toHaveLength(0);
    });

    it('should not start a pass before the previous one ends', async () => {
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool, pollIntervalMs: 20, maintenanceIntervalMs: 10 });
      worker.handle(work, nothing);
      await expired('orphan', 1, 10);
      const reaps = await holdWrites(`OLD.state = 'running' AND NEW.state = 'pending'`);

      await worker.start();
      await reaps.blocked();
      const claims = sent(CLAIM);
      await waitFor(() => sent(CLAIM) >= claims + 5);

      expect(sent(REAP)).toBe(1);
      await reaps.release();
      await waitFor(() => sent(REAP) >= 3);
    });
  });

  describe('schedules', () => {
    it('should create a job soon after its time, without waiting for maintenance', async () => {
      const seen: { payload: JsonObject; slot: Date | null }[] = [];
      const { pool, answered } = countingPool();
      const worker = newWorker({ pool, maintenanceIntervalMs: 600_000 });
      worker.handle(work, async ({ payload, slot }) => {
        seen.push({ payload, slot });
      });
      worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, work, { n: 7 });
      await worker.start();
      // Past the first look, so that only a later one can find the schedule due.
      await waitFor(() => answered(SCHEDULE_READ) >= 1);

      await makeDue();

      await waitForCount('completed', 1);
      const [{ year }] = (await sql<{ year: number }>(
        `SELECT extract(year FROM now() AT TIME ZONE 'UTC')::int AS year`,
      )) as [{ year: number }];
      expect(seen).toEqual([{ payload: { n: 7 }, slot: new Date(Date.UTC(year, 0, 1)) }]);
    });

    it('should claim the job of a schedule at once', async () => {
      // With this poll interval, only firing the schedule can lead to the claim.
      const worker = newWorker({ pollIntervalMs: 600_000, maintenanceIntervalMs: 50 });
      worker.handle(other, nothing);
      worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, other);
      await worker.start();

      await makeDue();

      await waitForCount('completed', 1);
    });

    it('should register its schedules without firing past times', async () => {
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool });
      worker.handle(flaky, nothing);
      worker.schedule('yearly', YEARLY, { timezone: 'Europe/Madrid' }, flaky);

      await worker.start();
      await waitFor(() => sent(SCHEDULE_READ) >= 4);

      expect(await jobs()).toEqual([]);
      expect(await sql('SELECT * FROM queue.schedules')).toMatchObject([
        { name: 'yearly', job_name: 'test.flaky', timezone: 'Europe/Madrid', max_attempts: 10 },
      ]);
    });

    it('should create one job for each time with several workers', async () => {
      const copies: ((part: string) => number)[] = [];
      for (let i = 0; i < 5; i += 1) {
        const { pool, count: sent } = countingPool();
        const worker = newWorker({ pool, pollIntervalMs: 10 });
        worker.handle(once, nothing);
        worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, once);
        await worker.start();
        copies.push(sent);
      }

      await makeDue();
      await waitForCount('completed', 1);
      const before = copies.map((sent) => sent(SCHEDULE_READ));
      await waitFor(() => copies.every((sent, i) => sent(SCHEDULE_READ) > before[i]! + 2));

      expect(await jobs()).toHaveLength(1);
    });

    it('should not fire a schedule that a newer version changed', async () => {
      const { pool, count: sent } = countingPool();
      const worker = newWorker({ pool });
      worker.handle(once, nothing);
      worker.schedule('yearly', YEARLY, { timezone: 'UTC' }, once);
      await worker.start();

      await sql(`UPDATE queue.schedules SET cron = '0 0 2 1 *', last_slot = '2000-01-01'`);
      const passes = sent(SCHEDULE_READ);
      await waitFor(() => sent(SCHEDULE_READ) >= passes + 4);

      expect(await jobs()).toEqual([]);
      // Said once, or a schedule that no live worker fires would go unnoticed.
      expect(worker.logger.of('Not firing the schedule "yearly"')).toHaveLength(1);
    });

    it('should fire the others when one fails, and try that one less often', async () => {
      const worker = newWorker({ pollIntervalMs: 50 });
      worker.handle(work, nothing);
      worker.handle(once, nothing);
      worker.schedule('broken', YEARLY, { timezone: 'UTC' }, work, { n: 1 });
      worker.schedule('sound', YEARLY, { timezone: 'UTC' }, once);
      const heal = await injectFault('INSERT', `NEW.name = 'test.work'`);
      await worker.start();

      await makeDue();

      await waitForCount('completed', 1);
      const errors = () => worker.logger.of('Could not fire the schedule "broken"');
      await waitFor(() => errors().length >= 5);
      // It waits 50, 100, 200 and 400 ms between them, give or take 20 %.
      expect(errors()[4]!.at - errors()[0]!.at).toBeGreaterThan(750 * 0.8 - 5);
      await heal();
      await waitForCount('completed', 2);
    });
  });
});
