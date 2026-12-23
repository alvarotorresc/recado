// The life of one claimed job: keep its lease, run the handler, stop it when it has to
// stop and write down what happened.
import { retryDelaySeconds } from './backoff.js';
import { PermanentError, QueueError } from './errors.js';
import type { SqlExecutor } from './executor.js';
import type { JobDefinition, JsonObject } from './job.js';
import { harmless } from './logger.js';
import { completeJob, failJob, releaseJob, renewLease } from './store.js';
import type { ClaimedJob, JobRef, Logger } from './types.js';

export interface JobContext<P> {
  id: string;
  payload: P;
  /** Starts at 1. */
  attempt: number;
  maxAttempts: number;
  /** Scheduled time the job belongs to, or null when it does not come from a schedule. */
  slot: Date | null;
  /**
   * Aborted when the handler has to stop; `reason` is a `JobAbortedError`. From then on the
   * job is not recorded as completed, even if the handler returns normally: it cannot be
   * told apart from one that left its work half done.
   */
  signal: AbortSignal;
}

export type JobHandler<P> = (context: JobContext<P>) => Promise<void>;

export type JobOutcome = 'completed' | 'retrying' | 'failed' | 'released' | 'lost' | 'abandoned';

export type AbortCode = 'TIMEOUT' | 'LEASE_LOST' | 'SHUTDOWN';

/** The `reason` of the handler's signal. */
export class JobAbortedError extends QueueError {
  declare readonly code: AbortCode;

  constructor(message: string, code: AbortCode) {
    super(message, code);
    this.name = 'JobAbortedError';
  }
}

const RENEWALS_PER_LEASE = 3;
const FIRST_RETRY_PAUSE_MS = 50;
const MAX_RETRY_PAUSE_MS = 1000;
/** A result is given at least this long to be written, however little lease is left. */
const MIN_WRITE_MS = 1000;
/**
 * Leases a result is insisted on for while the database renews the job and yet rejects the
 * result. Without a limit, one that can never be stored would hold the job for good.
 */
const MAX_WRITE_LEASES = 3;
/** How often a pending write checks whether it is still worth waiting for. */
const WRITE_CHECK_MS = 50;

/**
 * Runs a claimed job to the end and reports what became of it. It does not reject because
 * of the handler or of the database.
 *
 * - Once the handler has been told to stop, returning normally does not complete the job: a
 *   handler may return early because of it, and recording that as completed would lose the
 *   work without a trace. A timeout counts as a failure and a shutdown releases the job.
 * - `lost`: the lease is gone, so nothing is written and the job belongs to whoever takes it.
 * - `abandoned`: the shutdown could not wait any longer, or the database kept rejecting the
 *   result. The row stays `running` and is recovered once its lease expires, so no other
 *   worker starts it while it may be alive.
 */
export async function runJob(input: {
  db: SqlExecutor;
  job: ClaimedJob;
  /** `performance.now()` from before the claim was sent, which is when the lease starts. */
  claimedAt: number;
  definition: JobDefinition<JsonObject>;
  handler: JobHandler<JsonObject>;
  leaseSeconds: number;
  graceMs: number;
  shutdown: AbortSignal;
  logger: Logger;
  formatError: (error: unknown) => string;
}): Promise<{ outcome: JobOutcome; error: string | null }> {
  const { db, job, definition, handler, graceMs, shutdown } = input;
  const ref: JobRef = { id: job.id, lockToken: job.lockToken };
  const about = { jobId: job.id, job: job.name };
  const log = harmless(input.logger);
  const format = (error: unknown): string => {
    try {
      const text: unknown = input.formatError(error);
      // `(error) => (error as Error).message` type checks and gives undefined for a string.
      if (typeof text !== 'string') throw new TypeError('formatError did not return a string.');
      return text;
    } catch (formattingError) {
      log.error('Could not format the error of a job.', { ...about, error: formattingError });
      return 'Error: the error could not be formatted.';
    }
  };

  // The answer to the claim may have come late, with the lease nearly or already over and
  // the job on its way to another worker. It is only started with a lease known to be alive.
  const leaseMs = input.leaseSeconds * 1000;
  let leasedAt = input.claimedAt;
  if (performance.now() - leasedAt > leaseMs / RENEWALS_PER_LEASE) {
    leasedAt = performance.now();
    const held = await renewLease(db, { ...ref, leaseSeconds: input.leaseSeconds }).catch(
      (error: unknown) => {
        log.warn('Could not renew the lease of a job.', { ...about, error });
        return false;
      },
    );
    if (!held || performance.now() - leasedAt >= leaseMs) {
      log.warn('Lost the lease of a job before starting it.', about);
      return { outcome: 'lost', error: null };
    }
  }

  // Aborting twice does nothing, so the first cause stays as the reason.
  const controller = new AbortController();
  const abort = (code: AbortCode, message: string) => {
    controller.abort(new JobAbortedError(message, code));
  };
  const aborted = new Promise<undefined>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  const abortCause = () => controller.signal.reason as JobAbortedError | undefined;

  let shutdownAt: number | undefined;
  const onShutdown = () => {
    shutdownAt = performance.now();
    abort('SHUTDOWN', 'The worker is shutting down.');
  };
  shutdown.addEventListener('abort', onShutdown, { once: true });

  const lease = keepLease(db, ref, input.leaseSeconds, leasedAt, (error) => {
    log.warn('Could not renew the lease of a job.', { ...about, error });
  });
  lease.lost.addEventListener('abort', () => {
    abort('LEASE_LOST', 'The lease on the job was lost.');
  });

  let timeout: NodeJS.Timeout | undefined;
  try {
    if (shutdown.aborted) {
      onShutdown();
    }
    const { timeoutSeconds } = definition.options;
    timeout = setTimeout(() => {
      abort('TIMEOUT', `The job ran for longer than ${timeoutSeconds} s.`);
    }, timeoutSeconds * 1000);

    // Both branches are handled here, so a handler that rejects after being left behind
    // cannot become an unhandled rejection. The executor also catches synchronous throws.
    const settled = new Promise<void>((resolve) => {
      resolve(
        handler({
          id: job.id,
          payload: job.payload,
          attempt: job.attempts,
          maxAttempts: job.maxAttempts,
          slot: job.slot,
          signal: controller.signal,
        }),
      );
    }).then(
      () => ({ threw: false, error: undefined, cause: abortCause() }),
      (error: unknown) => ({ threw: true, error, cause: abortCause() }),
    );

    const result =
      (await Promise.race([settled, aborted])) ?? (await within(settled, graceMs))?.value;
    clearTimeout(timeout);

    if (lease.lost.aborted) {
      log.warn('Lost the lease of a job while it was running.', about);
      return { outcome: 'lost', error: null };
    }

    const cause = result ? result.cause : abortCause();
    if (!result && cause?.code === 'SHUTDOWN') {
      log.warn('Abandoned a job that did not stop in time for the shutdown.', about);
      return { outcome: 'abandoned', error: null };
    }

    const fail = (thrown: unknown, permanent: boolean) => {
      const error = format(thrown);
      const retryInSeconds = permanent
        ? null
        : retryDelaySeconds(job.attempts, {
            baseSeconds: definition.options.retryBaseSeconds,
            capSeconds: definition.options.retryCapSeconds,
          });
      return { error, write: () => failJob(db, { ...ref, error, retryInSeconds }) };
    };

    let report: { error: string | null; write: () => Promise<JobOutcome> };
    const permanent = result?.error instanceof PermanentError;
    if (cause?.code === 'TIMEOUT') {
      if (!result) {
        log.warn('A job ignored its timeout and may still be running.', about);
      }
      report = fail(permanent ? result.error : cause, permanent);
    } else if (cause?.code === 'SHUTDOWN' && !permanent) {
      const error = format(result?.threw ? result.error : cause);
      report = { error, write: () => releaseJob(db, { ...ref, error }) };
    } else if (!result?.threw) {
      report = {
        error: null,
        write: async () => ((await completeJob(db, ref)) ? 'completed' : 'lost'),
      };
    } else {
      report = fail(result.error, permanent);
    }

    // The lease is still being renewed while the result is written.
    const startedAt = performance.now();
    // Once shutting down, a database that does not answer is only waited for briefly.
    const giveUpAt = () =>
      Math.min(
        lease.expiresAt(),
        startedAt + MAX_WRITE_LEASES * leaseMs,
        shutdownAt === undefined ? Infinity : Math.max(shutdownAt, startedAt) + graceMs,
      );
    const outcome = await persist(
      report.write,
      () => performance.now() >= Math.max(giveUpAt(), startedAt + MIN_WRITE_MS),
      (error) => log.warn('Could not record the result of a job.', { ...about, error }),
    );
    if (outcome === undefined) {
      const expired = performance.now() >= lease.expiresAt();
      log.error('Gave up recording the result of a job.', about);
      return { outcome: expired ? 'lost' : 'abandoned', error: report.error };
    }
    if (outcome === 'lost') {
      log.warn('Lost the lease of a job before recording its result.', about);
    }
    return { outcome, error: report.error };
  } finally {
    clearTimeout(timeout);
    shutdown.removeEventListener('abort', onShutdown);
    lease.stop();
  }
}

/**
 * Renews the lease several times over its length, one renewal at a time, until stopped or
 * lost. Expiry is watched separately on the monotonic clock, because a renewal sent to an
 * unresponsive database may never return.
 */
function keepLease(
  db: SqlExecutor,
  ref: JobRef,
  leaseSeconds: number,
  leasedAt: number,
  onError: (error: unknown) => void,
) {
  const leaseMs = leaseSeconds * 1000;
  const intervalMs = leaseMs / RENEWALS_PER_LEASE;
  const retryMs = Math.min(leaseMs / 10, MAX_RETRY_PAUSE_MS);
  const lost = new AbortController();
  let expiresAt = leasedAt + leaseMs;
  let stopped = false;
  let renewal: NodeJS.Timeout | undefined;
  let expiry: NodeJS.Timeout | undefined;

  const stop = () => {
    stopped = true;
    clearTimeout(renewal);
    clearTimeout(expiry);
  };
  const lose = () => {
    stop();
    lost.abort();
  };
  const watchExpiry = () => {
    clearTimeout(expiry);
    expiry = setTimeout(lose, expiresAt - performance.now());
  };
  const schedule = (delayMs: number) => {
    renewal = setTimeout(() => void renew(), delayMs);
  };
  const renew = async () => {
    // The database sets the new expiry after this instant, so counting from here is safe.
    const sentAt = performance.now();
    try {
      const held = await renewLease(db, { ...ref, leaseSeconds });
      if (stopped) return;
      if (!held) {
        lose();
        return;
      }
      expiresAt = sentAt + leaseMs;
      watchExpiry();
      schedule(Math.max(0, sentAt + intervalMs - performance.now()));
    } catch (error) {
      if (stopped) return;
      onError(error);
      schedule(retryMs);
    }
  };

  watchExpiry();
  schedule(Math.max(0, leasedAt + intervalMs - performance.now()));

  return { lost: lost.signal, expiresAt: () => expiresAt, stop };
}

/**
 * Sends a write until the database answers or `outOfTime` says so, in which case it
 * resolves with undefined. A query that hangs is waited for, never sent a second time.
 */
async function persist<T>(
  write: () => Promise<T>,
  outOfTime: () => boolean,
  onError: (error: unknown) => void,
): Promise<T | undefined> {
  let pauseMs = FIRST_RETRY_PAUSE_MS;
  while (true) {
    const attempt = write().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let answer = await within(attempt, WRITE_CHECK_MS);
    while (!answer) {
      if (outOfTime()) return undefined;
      answer = await within(attempt, WRITE_CHECK_MS);
    }
    if (answer.value.ok) return answer.value.value;

    onError(answer.value.error);
    if (outOfTime()) return undefined;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    if (outOfTime()) return undefined;
    pauseMs = Math.min(pauseMs * 2, MAX_RETRY_PAUSE_MS);
  }
}

/** The value of a promise that never rejects, or null if it takes more than `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<{ value: T } | null> {
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, ms, null);
  });
  try {
    return await Promise.race([promise.then((value) => ({ value })), elapsed]);
  } finally {
    clearTimeout(timer);
  }
}
