// Joins the pieces together: claims jobs while there is room for them and runs each one,
// fires the schedules, keeps the tables tidy and shuts all of it down in order.
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { Pool, PoolClient, QueryConfig } from 'pg';
import { assertSchedule, latestSlot } from './cron.js';
import { ConfigurationError, QueueError } from './errors.js';
import { fromPg, type SqlExecutor } from './executor.js';
import { checkInstallation } from './installation.js';
import type { JobDefinition, JsonObject } from './job.js';
import { harmless } from './logger.js';
import { runJob, type JobHandler } from './runner.js';
import { fireSchedule, readSchedules, registerSchedule } from './schedule-store.js';
import {
  claimJobs,
  findUnhandled,
  getJob,
  purgeFinished,
  reapExpired,
  releaseJob,
} from './store.js';
import type { ClaimedJob, Logger } from './types.js';

export interface WorkerOptions {
  /** The application's pool. The worker never closes it. */
  pool: Pool;
  /** Jobs run at the same time. */
  concurrency?: number;
  /** Pause between two looks for work when there is none. */
  pollIntervalMs?: number;
  /** How long a job stays taken if its process stops giving signs of life. */
  leaseSeconds?: number;
  /** How long `stop` waits for running jobs before telling them to stop. */
  shutdownTimeoutMs?: number;
  /** How long a job is given to stop once told to. */
  shutdownGraceMs?: number;
  /** How often expired jobs are recovered and old ones deleted. */
  maintenanceIntervalMs?: number;
  /** How long finished jobs are kept. */
  retention?: { completedDays?: number; failedDays?: number };
  logger?: Logger;
  /** What is stored as the error of a job. By default, the name and message of the error. */
  formatError?: (error: unknown) => string;
  /**
   * Called when a job is set aside as failed. A courtesy: it is not called again if the
   * process dies first, so the stored row is what can be relied on.
   */
  onFailed?: (job: { id: string; name: string; error: string | null }) => void | Promise<void>;
}

/** The payload can only be left out when an empty one is valid for the job. */
type SchedulePayload<P> = Record<string, never> extends P ? [payload?: P] : [payload: P];

export interface Worker {
  /** Registers the handler of a job. Only jobs with a handler are claimed. */
  handle<P extends JsonObject>(job: JobDefinition<P>, handler: JobHandler<NoInfer<P>>): void;
  /** Creates a job at every time of a cron expression. Its handler is registered first. */
  schedule<P extends JsonObject>(
    name: string,
    cron: string,
    options: { timezone: string },
    job: JobDefinition<P>,
    ...payload: SchedulePayload<NoInfer<P>>
  ): void;
  /** Rejects with an `InstallationError` if the queue cannot be used. */
  start(): Promise<void>;
  /** Stops claiming and waits for the running jobs. Safe to call more than once. */
  stop(): Promise<void>;
}

interface Registration {
  definition: JobDefinition<JsonObject>;
  handler: JobHandler<JsonObject>;
}

interface Schedule {
  cron: string;
  timezone: string;
  jobName: string;
  payload: JsonObject;
  maxAttempts: number;
  failures: FailureStreak;
  /** After a failure, the moment before which this schedule is not tried again. */
  retryAt: number;
  /** Whether the stored cron or time zone are the ones of another version. */
  replaced: boolean;
}

interface FailureStreak {
  readonly count: number;
  failed: (error: unknown) => void;
  recovered: () => void;
}

type FailedJob = Parameters<NonNullable<WorkerOptions['onFailed']>>[0];

const MAX_TIMER_MS = 2_147_483_647;
const MAX_OUTAGE_DELAY_MS = 30_000;
const MAX_ANSWER_MS = 30_000;
/** Consecutive failures after which a worker without a logger raises a process warning. */
const FAILURES_BEFORE_WARNING = 5;
const REAP_BATCH = 100;
const PURGE_BATCH = 1000;
const MAX_PURGE_BATCHES = 10;
const UNHANDLED_OVERDUE_SECONDS = 60;
const UNHANDLED_REMINDER_MS = 3_600_000;
const MAX_RETENTION_DAYS = 1_000_000;
/** `runJob` waits at least this long for a result to be written, however short the grace. */
const MIN_WRITE_MS = 1000;
const STOP_MARGIN_MS = 250;
const HANDED_BACK_ERROR = 'The worker shut down before the job could start.';

/** `ms` give or take 20 %, so that several workers do not end up asking at the same time. */
export function jittered(ms: number, random: () => number = Math.random): number {
  return ms * (0.8 + random() * 0.4);
}

/** The wait after `failures` consecutive errors: it doubles from the usual interval. */
export function outageDelayMs(
  failures: number,
  intervalMs: number,
  random: () => number = Math.random,
): number {
  return Math.min(
    Math.max(MAX_OUTAGE_DELAY_MS, intervalMs),
    jittered(intervalMs * 2 ** (failures - 1), random),
  );
}

export function createWorker(options: WorkerOptions): Worker {
  const settings = resolveOptions(options);
  const { pool, concurrency, pollIntervalMs, onFailed } = settings;
  const db = impatientExecutor(pool, Math.min(MAX_ANSWER_MS, settings.leaseSeconds * 1000));
  const log = harmless(options.logger);
  const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

  const handlers = new Map<string, Registration>();
  const schedules = new Map<string, Schedule>();

  let phase: 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' = 'idle';
  let stopping: Promise<void> | undefined;
  let unguard: (() => void) | undefined;
  const shutdown = new AbortController();

  /** Everything `stop` has to wait for. */
  const inFlight = new Set<Promise<void>>();
  const track = (work: Promise<unknown>) => {
    const tracked: Promise<void> = work
      .catch((error: unknown) => log.error('Unexpected failure in the worker.', { error }))
      .then(() => {
        inFlight.delete(tracked);
      });
    inFlight.add(tracked);
  };

  /** Waits until nothing is in flight, `ms` at most. */
  const drain = async (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    let expired = false;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve();
      }, ms);
    });
    // In a loop: a claim in flight adds jobs while it is being waited for.
    while (inFlight.size > 0 && !expired) {
      await Promise.race([Promise.all(inFlight), limit]);
    }
    clearTimeout(timer);
  };

  function failureStreak(activity: string): FailureStreak {
    let count = 0;
    return {
      get count() {
        return count;
      },
      failed(error) {
        count += 1;
        log.error(`Could not ${activity}.`, { error, failures: count });
        // Saying nothing at all about a queue that has stopped working is not acceptable.
        if (count === FAILURES_BEFORE_WARNING && !options.logger) {
          const reason = error instanceof Error ? error.message : 'unknown error';
          process.emitWarning(
            `recado could not ${activity} ${count} times in a row (${reason}). ` +
              'Pass a logger to createWorker to follow it.',
            { type: 'RecadoWarning' },
          );
        }
      },
      recovered() {
        if (count === 0) return;
        count = 0;
        log.info(`Able to ${activity} again.`);
      },
    };
  }

  const attempt = async (failures: FailureStreak, work: () => Promise<void>) => {
    try {
      await work();
      failures.recovered();
    } catch (error) {
      failures.failed(error);
    }
  };

  const notifyFailed = (job: FailedJob) => {
    if (!onFailed) return;
    track(
      Promise.resolve()
        .then(() => onFailed(job))
        .catch((error: unknown) => {
          log.error('The onFailed hook failed.', { jobId: job.id, job: job.name, error });
        }),
    );
  };

  // Claiming: one query at a time, never for more jobs than there are free slots.

  const claims = failureStreak('claim jobs');
  let busy = 0;
  let claiming = false;
  /** Set when a slot that frees up should be filled at once. */
  let claimDue = false;
  let claimTimer: NodeJS.Timeout | undefined;

  const claim = () => {
    claimDue = true;
    if (phase === 'running' && !claiming && busy < concurrency) {
      claiming = true;
      track(claimRound());
    }
  };

  const claimLater = (ms: number) => {
    if (phase !== 'running') return;
    clearTimeout(claimTimer);
    claimTimer = setTimeout(claim, ms);
  };

  const claimRound = async () => {
    claimDue = false;
    clearTimeout(claimTimer);
    const limit = concurrency - busy;
    const claimedAt = performance.now();
    let jobs: ClaimedJob[];
    try {
      jobs = await claimJobs(db, {
        names: [...handlers.keys()],
        limit,
        leaseSeconds: settings.leaseSeconds,
        workerId,
      });
    } catch (error) {
      claiming = false;
      claims.failed(error);
      claimLater(outageDelayMs(claims.count, pollIntervalMs));
      return;
    }
    claiming = false;
    claims.recovered();

    // The answer came after `stop` gave up waiting: these jobs must not start now.
    if (shutdown.signal.aborted) {
      await handBack(jobs);
      return;
    }
    for (const job of jobs) run(job, claimedAt);
    // A full answer means there is probably more: ask again as soon as there is room.
    if (jobs.length === limit) claim();
    else claimLater(jittered(pollIntervalMs));
  };

  const run = (job: ClaimedJob, claimedAt: number) => {
    // Only names with a handler are claimed.
    const { definition, handler } = handlers.get(job.name)!;
    busy += 1;
    track(
      runJob({
        db,
        job,
        claimedAt,
        definition,
        handler,
        leaseSeconds: settings.leaseSeconds,
        graceMs: settings.shutdownGraceMs,
        shutdown: shutdown.signal,
        logger: log,
        formatError: settings.formatError,
      })
        .then(({ outcome, error }) => {
          if (outcome === 'failed') notifyFailed({ id: job.id, name: job.name, error });
        })
        .finally(() => {
          busy -= 1;
          if (claimDue) claim();
        }),
    );
  };

  const handBack = async (jobs: ClaimedJob[]) => {
    await Promise.all(
      jobs.map(async ({ id, name, lockToken }) => {
        try {
          const result = await releaseJob(db, { id, lockToken, error: HANDED_BACK_ERROR });
          if (result === 'failed') notifyFailed({ id, name, error: HANDED_BACK_ERROR });
        } catch (error) {
          log.warn('Could not hand back a job; it is recovered once its lease expires.', {
            jobId: id,
            job: name,
            error,
          });
        }
      }),
    );
  };

  // Schedules have their own, short rhythm: a job has to exist soon after its time, and
  // the maintenance interval would add up to that much delay.

  const scheduleIntervalMs = Math.min(pollIntervalMs, settings.maintenanceIntervalMs);
  const scheduleReads = failureStreak('read the schedules');

  const fireDue = async () => {
    await attempt(scheduleReads, async () => {
      for (const row of await readSchedules(db, [...schedules.keys()])) {
        const schedule = schedules.get(row.name)!;
        if (phase !== 'running' || performance.now() < schedule.retryAt) continue;
        const replaced = row.cron !== schedule.cron || row.timezone !== schedule.timezone;
        if (replaced && !schedule.replaced) {
          log.warn(
            `Not firing the schedule "${row.name}": another worker started later with a ` +
              'different one. If that worker is gone, restart this one.',
            { stored: `${row.cron} ${row.timezone}`, own: `${schedule.cron} ${schedule.timezone}` },
          );
        }
        schedule.replaced = replaced;
        if (replaced) continue;
        await attempt(schedule.failures, async () => {
          // The cron and time zone are the ones in memory, never the ones of the row: an
          // older version of the application must not fire a newer schedule.
          const { cron, timezone } = schedule;
          const slot = latestSlot(cron, timezone, row.lastSlot, row.now);
          if (slot && (await fireSchedule(db, { name: row.name, cron, timezone, slot }))) claim();
        });
        if (schedule.failures.count > 0) {
          schedule.retryAt =
            performance.now() + outageDelayMs(schedule.failures.count, scheduleIntervalMs);
        }
      }
    });
  };

  const scheduleLoop = periodic(fireDue, track, () =>
    scheduleReads.count > 0
      ? outageDelayMs(scheduleReads.count, scheduleIntervalMs)
      : jittered(scheduleIntervalMs),
  );

  // Maintenance.

  const reap = async () => {
    let jobs;
    do {
      jobs = await reapExpired(db, { limit: REAP_BATCH });
      for (const { id, name, outcome } of jobs) {
        if (outcome !== 'failed' || !onFailed) continue;
        const record = await getJob(db, id).catch(() => null);
        notifyFailed({ id, name, error: record?.lastError ?? null });
      }
    } while (jobs.length === REAP_BATCH && phase === 'running');
  };

  const purge = async () => {
    for (let batch = 0; batch < MAX_PURGE_BATCHES && phase === 'running'; batch += 1) {
      const deleted = await purgeFinished(db, { ...settings.retention, limit: PURGE_BATCH });
      if (deleted < PURGE_BATCH) return;
    }
  };

  /** When each unhandled job name was last reported, so that the log is not flooded. */
  const reportedAt = new Map<string, number>();
  const reportUnhandled = async () => {
    const found = await findUnhandled(db, {
      names: [...handlers.keys()],
      overdueSeconds: UNHANDLED_OVERDUE_SECONDS,
    });
    const now = performance.now();
    for (const name of reportedAt.keys()) {
      if (!found.some((group) => group.name === name)) reportedAt.delete(name);
    }
    const unreported = found.filter(
      ({ name }) => now - (reportedAt.get(name) ?? -Infinity) >= UNHANDLED_REMINDER_MS,
    );
    if (unreported.length === 0) return;
    for (const { name } of unreported) reportedAt.set(name, now);
    log.warn('There are overdue jobs that this worker has no handler for.', { jobs: unreported });
  };

  const maintenance = [
    { failures: failureStreak('recover expired jobs'), work: reap },
    { failures: failureStreak('delete old jobs'), work: purge },
    { failures: failureStreak('look for unhandled jobs'), work: reportUnhandled },
  ];
  const maintain = async () => {
    for (const { failures, work } of maintenance) {
      if (phase !== 'running') return;
      await attempt(failures, work);
    }
  };
  const maintenanceLoop = periodic(maintain, track, () => settings.maintenanceIntervalMs);

  // Life cycle.

  const boot = async () => {
    await checkInstallation(db);
    for (const [name, { cron, timezone, jobName, payload, maxAttempts }] of schedules) {
      if (phase !== 'starting') return;
      await registerSchedule(db, { name, cron, timezone, jobName, payload, maxAttempts });
    }
    // `stop` may have been called while the database was answering.
    if (phase !== 'starting') return;
    phase = 'running';
    claim();
    if (schedules.size > 0) scheduleLoop.start();
    maintenanceLoop.start();
  };

  const shutDown = async () => {
    phase = 'stopping';
    clearTimeout(claimTimer);
    scheduleLoop.stop();
    maintenanceLoop.stop();

    await drain(settings.shutdownTimeoutMs);
    shutdown.abort();
    // What `runJob` needs to end once told to: the grace of the handler and one write.
    const graceMs = settings.shutdownGraceMs;
    await drain(graceMs + Math.max(graceMs, MIN_WRITE_MS) + STOP_MARGIN_MS);

    unguard?.();
    phase = 'stopped';
  };

  const assertNotStarted = (method: string) => {
    if (phase !== 'idle') {
      throw new ConfigurationError(`${method}() has to be called before start() and stop().`);
    }
  };

  return {
    handle<P extends JsonObject>(job: JobDefinition<P>, handler: JobHandler<NoInfer<P>>) {
      assertNotStarted('handle');
      if (handlers.has(job.name)) {
        throw new ConfigurationError(`Job "${job.name}" already has a handler.`);
      }
      if (typeof handler !== 'function') {
        throw new ConfigurationError(`Job "${job.name}": the handler must be a function.`);
      }
      // A handler only ever receives the payload of jobs with its name.
      handlers.set(job.name, {
        definition: job,
        handler: handler as unknown as JobHandler<JsonObject>,
      });
    },

    schedule<P extends JsonObject>(
      name: string,
      cron: string,
      { timezone }: { timezone: string },
      job: JobDefinition<P>,
      ...[payload]: SchedulePayload<NoInfer<P>>
    ) {
      assertNotStarted('schedule');
      if (!name) {
        throw new ConfigurationError('A schedule needs a non-empty name.');
      }
      if (schedules.has(name)) {
        throw new ConfigurationError(`Schedule "${name}" is already defined.`);
      }
      if (!handlers.has(job.name)) {
        throw new ConfigurationError(
          `Schedule "${name}": call handle() for job "${job.name}" before scheduling it.`,
        );
      }
      assertSchedule(cron, timezone);
      const serialized = JSON.stringify(payload ?? {}) as string | undefined;
      if (!serialized?.startsWith('{')) {
        throw new ConfigurationError(`Schedule "${name}": the payload must be a JSON object.`);
      }
      schedules.set(name, {
        cron,
        timezone,
        jobName: job.name,
        payload: JSON.parse(serialized) as JsonObject,
        maxAttempts: job.options.maxAttempts,
        failures: failureStreak(`fire the schedule "${name}"`),
        retryAt: 0,
        replaced: false,
      });
    },

    async start() {
      if (phase !== 'idle') {
        throw new ConfigurationError('A worker can only be started once, and not after stop().');
      }
      phase = 'starting';
      unguard = guardPool(pool, (error) => {
        log.warn('A database connection failed.', { error });
      });
      const booting = boot();
      // The caller receives the error; `stop` only needs to know when it is over.
      track(booting.catch(() => {}));
      try {
        await booting;
      } catch (error) {
        // A start that failed, say with the database still coming up, can be retried.
        if (phase === 'starting') {
          phase = 'idle';
          unguard();
        }
        throw error;
      }
    },

    stop() {
      return (stopping ??= shutDown());
    },
  };
}

function resolveOptions(options: WorkerOptions) {
  const between = (option: string, value: number, min: number, max: number): number => {
    if (!(typeof value === 'number' && value >= min && value <= max)) {
      throw new ConfigurationError(`${option} must be a number from ${min} to ${max}.`);
    }
    return value;
  };
  const optionalFunction = (option: string, value: unknown) => {
    if (value !== undefined && typeof value !== 'function') {
      throw new ConfigurationError(`${option} must be a function.`);
    }
  };

  const { pool, concurrency = 4, onFailed, logger } = options;
  if (typeof pool?.connect !== 'function' || typeof pool.on !== 'function') {
    throw new ConfigurationError('pool must be a pg Pool.');
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new ConfigurationError('concurrency must be a positive integer.');
  }
  optionalFunction('onFailed', onFailed);
  optionalFunction('formatError', options.formatError);
  if (logger) {
    for (const level of ['info', 'warn', 'error'] as const) {
      optionalFunction(`logger.${level}`, logger[level] ?? null);
    }
  }

  return {
    pool,
    concurrency,
    onFailed,
    // Room is left for the jitter on top of the longest timer Node.js accepts.
    pollIntervalMs: between('pollIntervalMs', options.pollIntervalMs ?? 1000, 1, MAX_TIMER_MS / 2),
    leaseSeconds: between('leaseSeconds', options.leaseSeconds ?? 60, 0.1, MAX_TIMER_MS / 1000),
    shutdownTimeoutMs: between(
      'shutdownTimeoutMs',
      options.shutdownTimeoutMs ?? 7000,
      0,
      MAX_TIMER_MS,
    ),
    shutdownGraceMs: between(
      'shutdownGraceMs',
      options.shutdownGraceMs ?? 1000,
      0,
      MAX_TIMER_MS / 4,
    ),
    maintenanceIntervalMs: between(
      'maintenanceIntervalMs',
      options.maintenanceIntervalMs ?? 15_000,
      1,
      MAX_TIMER_MS,
    ),
    retention: {
      completedDays: between(
        'retention.completedDays',
        options.retention?.completedDays ?? 7,
        0,
        MAX_RETENTION_DAYS,
      ),
      failedDays: between(
        'retention.failedDays',
        options.retention?.failedDays ?? 30,
        0,
        MAX_RETENTION_DAYS,
      ),
    },
    formatError:
      options.formatError ??
      ((error: unknown) =>
        error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
  };
}

/** Runs `pass` now, and again `delayMs()` after each run ends, so runs never overlap. */
function periodic(
  pass: () => Promise<void>,
  track: (work: Promise<unknown>) => void,
  delayMs: () => number,
) {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const run = () => {
    track(
      pass().finally(() => {
        if (!stopped) timer = setTimeout(run, delayMs());
      }),
    );
  };
  return {
    start: run,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/**
 * A connection can stop answering without ever failing, both while it opens and later on.
 * The worker would wait for it for good and look idle, so each step has a limit: past it,
 * the operation fails and is tried again like after any other database error.
 */
function impatientExecutor(pool: Pool, limitMs: number): SqlExecutor {
  const connect = () =>
    new Promise<PoolClient>((resolve, reject) => {
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        reject(new QueueError(`The database did not answer within ${limitMs} ms.`));
      }, limitMs);
      pool.connect().then(
        (client) => {
          clearTimeout(timer);
          // Nothing has been sent through it, so it goes back as good as new.
          if (late) client.release();
          else resolve(client);
        },
        (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });

  return fromPg({
    async query(text, values) {
      const client = await connect();
      try {
        const result = await client.query({ text, values, query_timeout: limitMs } as QueryConfig);
        client.release();
        return result;
      } catch (error) {
        // Closes the connection, as the pool does after an error of its own queries.
        client.release(true);
        throw error;
      }
    },
  });
}

/**
 * A pool emits `error` when an idle connection dies, say because the database restarted,
 * and a connection that somebody has checked out emits it on itself. With nobody
 * listening, either one ends the process. Returns the function that removes the listeners.
 */
function guardPool(pool: Pool, onError: (error: Error) => void): () => void {
  const checkedOut = new Set<PoolClient>();
  const onPoolError = (error: Error) => onError(error);
  const onClientError = (error: Error) => onError(error);
  const onAcquire = (client: PoolClient) => {
    checkedOut.add(client);
    client.on('error', onClientError);
  };
  const onRelease = (_error: Error | undefined, client: PoolClient) => {
    checkedOut.delete(client);
    client.off('error', onClientError);
  };

  pool.on('error', onPoolError).on('acquire', onAcquire).on('release', onRelease);
  return () => {
    pool.off('error', onPoolError).off('acquire', onAcquire).off('release', onRelease);
    for (const client of checkedOut) client.off('error', onClientError);
    checkedOut.clear();
  };
}
