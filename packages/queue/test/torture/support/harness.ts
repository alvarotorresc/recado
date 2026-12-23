// Starts, watches and kills child processes, and reads what their handlers wrote down.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type pg from 'pg';
import { inject } from 'vitest';
import { waitFor } from '../../support/index.js';
import type { ChildConfig, EnqueuerConfig, WorkerConfig } from './config.js';
import { work } from './jobs.js';
import { SEED } from './seed.js';

const CHILD = fileURLToPath(new URL('./child.ts', import.meta.url));
const PACKAGE = fileURLToPath(new URL('../../../', import.meta.url));

export interface Event {
  type: string;
  at: number;
  [key: string]: unknown;
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  at: number;
}

export interface Proc {
  readonly name: string;
  readonly events: Event[];
  readonly exit: Exit | undefined;
  readonly exited: Promise<Exit>;
  of: (type: string) => Event[];
  signal: (signal: NodeJS.Signals) => void;
  /** Resolves when the worker has started. */
  ready: () => Promise<Proc>;
  /** The first event of a type, waited for. */
  event: (type: string, timeoutMs?: number) => Promise<Event>;
  /** Warnings, errors and standard error, to explain a failure. */
  report: () => string;
}

function start(config: ChildConfig): Proc {
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', CHILD], {
    cwd: PACKAGE,
    env: { ...process.env, TORTURE_CHILD: JSON.stringify(config), TORTURE_SEED: String(SEED) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const events: Event[] = [];
  let stderr = '';
  let pending = '';
  let exit: Exit | undefined;
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      try {
        events.push(JSON.parse(line) as Event);
      } catch {
        stderr += `${line}\n`;
      }
    }
  });
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const exited = new Promise<Exit>((resolve) => {
    let at = 0;
    child.once('exit', () => (at = Date.now()));
    child.once('close', (code, signal) => {
      exit = { code, signal, at: at || Date.now() };
      resolve(exit);
    });
  });

  const of = (type: string) => events.filter((event) => event.type === type);
  const report = () => {
    const logs = events
      .filter(
        (event) => (event.type === 'log' && event.level !== 'info') || event.type === 'warning',
      )
      .slice(-15)
      .map((event) => JSON.stringify(event));
    return [`--- ${config.proc} (exit ${JSON.stringify(exit)})`, ...logs, stderr].join('\n');
  };
  const event = async (type: string, timeoutMs = 120_000) => {
    await waitFor(() => of(type).length > 0 || exit !== undefined, {
      timeoutMs,
      message: `"${type}" from ${config.proc}`,
    });
    const found = of(type)[0];
    if (!found) throw new Error(`${config.proc} ended without "${type}".\n${report()}`);
    return found;
  };

  const proc: Proc = {
    name: config.proc,
    events,
    get exit() {
      return exit;
    },
    exited,
    of,
    signal: (signal) => void child.kill(signal),
    ready: async () => {
      await event('ready');
      return proc;
    },
    event,
    report,
  };
  return proc;
}

type WorkerSpec = Partial<Omit<WorkerConfig, 'role' | 'connectionString'>>;

/** The processes of one test file. `killAll` in `afterEach` leaves none behind. */
export function createFleet() {
  const procs: Proc[] = [];
  let count = 0;
  const add = (config: ChildConfig) => {
    const proc = start(config);
    procs.push(proc);
    return proc;
  };
  return {
    procs,
    worker(connectionString: string, spec: WorkerSpec = {}): Proc {
      const tag = spec.tag ?? 'W';
      return add({
        role: 'worker',
        connectionString,
        proc: `${tag}${++count}`,
        tag,
        handle: [work.name],
        poolMax: 8,
        exit: 'natural',
        ...spec,
        options: {
          concurrency: 5,
          pollIntervalMs: 100,
          maintenanceIntervalMs: 500,
          ...spec.options,
        },
      });
    },
    enqueuer(
      connectionString: string,
      spec: Omit<EnqueuerConfig, 'role' | 'connectionString' | 'proc' | 'tag'>,
    ): Proc {
      return add({ role: 'enqueuer', connectionString, proc: `E${++count}`, tag: 'E', ...spec });
    },
    async killAll(): Promise<void> {
      for (const proc of procs) if (!proc.exit) proc.signal('SIGKILL');
      await Promise.all(procs.map((proc) => proc.exited));
      procs.length = 0;
    },
    report: () => procs.map((proc) => proc.report()).join('\n'),
  };
}

export interface Run {
  run: string;
  jobId: string;
  attempt: number;
  proc: string;
  startedMs: number;
  finishedMs: number | null;
  how: string | null;
  dedupe: string | null;
}

export async function createWitness(pool: pg.Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS witness (
      run text PRIMARY KEY,
      job_id bigint NOT NULL,
      attempt int NOT NULL,
      proc text NOT NULL,
      started_ms double precision NOT NULL,
      finished_ms double precision,
      how text,
      dedupe text
    )`);
  await pool.query('TRUNCATE witness');
}

export async function readRuns(pool: pg.Pool): Promise<Run[]> {
  const { rows } = await pool.query<Run>(
    `SELECT run, job_id::text AS "jobId", attempt, proc, started_ms AS "startedMs",
       finished_ms AS "finishedMs", how, dedupe
     FROM witness ORDER BY started_ms, run`,
  );
  return rows;
}

/**
 * Executions of one job that were alive at the same time. An execution ends when its
 * handler does or, without that, when its process died; `diedAt` is taken before the
 * signal is sent, so a start that comes before it really did overlap.
 */
export function overlaps(
  runs: Run[],
  diedAt = new Map<string, number>(),
  { toleranceMs = 0, key = (run: Run): string => run.jobId } = {},
) {
  const found: { first: Run; second: Run; ms: number }[] = [];
  const byKey = new Map<string, Run[]>();
  for (const run of runs) byKey.set(key(run), [...(byKey.get(key(run)) ?? []), run]);
  const endOf = (run: Run) =>
    Math.min(run.finishedMs ?? Infinity, diedAt.get(run.proc) ?? Infinity);
  for (const group of byKey.values()) {
    group.sort((a, b) => a.startedMs - b.startedMs);
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const first = group[i]!;
        const second = group[j]!;
        const ms = Math.min(endOf(first), endOf(second)) - second.startedMs;
        if (ms > toleranceMs) found.push({ first, second, ms });
      }
    }
  }
  return found;
}

export function byJob(runs: Run[]): Map<string, Run[]> {
  const jobs = new Map<string, Run[]>();
  for (const run of runs) jobs.set(run.jobId, [...(jobs.get(run.jobId) ?? []), run]);
  return jobs;
}

export interface Row {
  id: string;
  name: string;
  state: string;
  attempts: number;
  lastError: string | null;
}

export async function readJobs(pool: pg.Pool): Promise<Row[]> {
  const { rows } = await pool.query<Row>(
    `SELECT id::text AS id, name, state, attempts, last_error AS "lastError"
     FROM queue.jobs ORDER BY id`,
  );
  return rows;
}

export async function count(pool: pg.Pool, where = 'true'): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM queue.jobs WHERE ${where}`,
  );
  return rows[0]!.n;
}

/** Waits until no job is pending or running. */
export async function drained(pool: pg.Pool, timeoutMs: number, fleet?: { report: () => string }) {
  await waitFor(async () => (await count(pool, `state IN ('pending', 'running')`)) === 0, {
    timeoutMs,
    intervalMs: 250,
    message: 'every job to end',
  }).catch(async (error: unknown) => {
    const left = (await readJobs(pool)).filter(
      (job) => !['completed', 'failed'].includes(job.state),
    );
    throw new Error(
      `${(error as Error).message}. Left: ${left.length} ${JSON.stringify(left.slice(0, 5))}\n` +
        (fleet?.report() ?? ''),
    );
  });
}

export function note(message: string): void {
  process.stdout.write(`[torture seed=${SEED}] ${message}\n`);
}

/** Runs a docker command on the Postgres of this run, and on nothing else. */
export async function dockerDatabase(command: 'pause' | 'unpause'): Promise<void> {
  if (!inject('torture')) throw new Error('Only in torture mode');
  await promisify(execFile)('docker', [command, inject('stack').postgresContainerId]);
}
