// A real application process: a worker, or a producer of jobs, that only uses the public
// interface of the library. It reports on standard output, one JSON document per line, and
// its handlers write every execution down in the `witness` table.
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { JobAbortedError } from '../../../src/index.js';
import {
  createWorker,
  enqueue,
  fromPg,
  PermanentError,
  type JobHandler,
  type JsonObject,
} from '../../../src/index.js';
import type { ChildConfig, EnqueuerConfig, WorkerConfig } from './config.js';
import { DEFINITIONS, once, planFor, work } from './jobs.js';
import { rng } from './seed.js';

const config = JSON.parse(process.env.TORTURE_CHILD ?? '') as ChildConfig;

function emit(type: string, data: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ type, at: Date.now(), ...data }, (_key, value: unknown) =>
    value instanceof Error ? `${value.name}: ${value.message}` : value,
  );
  process.stdout.write(`${line}\n`);
}

// Nothing is left running if the test process goes away.
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(3);
}, 500).unref();
process.on('warning', (warning) => emit('warning', { message: warning.message }));
process.on('exit', (code) => emit('exiting', { code }));

/** The pool of the handlers, looked after the way an application would. */
function applicationPool(max: number): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    max,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });
  pool.on('error', () => {});
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
}

async function runWorker(settings: WorkerConfig): Promise<void> {
  // Deliberately without any listener: keeping the process alive when the database goes
  // away is the job of the worker.
  const pool = new pg.Pool({ connectionString: config.connectionString, max: settings.poolMax });
  const witness = applicationPool(4);
  let runs = 0;

  const log = (level: string) => (message: string, context?: Record<string, unknown>) => {
    emit('log', { level, message, context });
  };
  const worker = createWorker({
    pool,
    ...settings.options,
    logger: { info: log('info'), warn: log('warn'), error: log('error') },
    onFailed: (job) => emit('failed', { job }),
    // A formatter that types check and that returns undefined for a thrown string.
    ...(settings.formatError === 'message-only'
      ? { formatError: (error: unknown) => (error as Error).message }
      : {}),
  });

  const recordEnd = async (run: string, finishedAt: number, how: string): Promise<void> => {
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        await witness.query('UPDATE witness SET finished_ms = $2, how = $3 WHERE run = $1', [
          run,
          finishedAt,
          how,
        ]);
        return;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await sleep(200);
      }
    }
  };

  const handler: JobHandler<JsonObject> = async ({ id, payload, attempt, signal }) => {
    const plan = planFor(payload, config.tag, attempt);
    const run = `${config.proc}/${++runs}`;
    const startedAt = Date.now();
    // The insert of an execution that cannot be written down fails the job: nothing runs
    // without a witness.
    const inserted = await witness.query<{ earlier: number }>(
      `INSERT INTO witness (run, job_id, attempt, proc, started_ms, dedupe)
       VALUES ($1, $2::bigint, $3, $4, $5, $6)
       RETURNING (SELECT count(*)::int FROM witness AS w WHERE w.job_id = $2::bigint) AS earlier`,
      [run, id, attempt, config.proc, startedAt, (payload.key as string | undefined) ?? null],
    );
    let how = 'done';
    try {
      await sleep(plan.ms ?? 0, undefined, plan.ignore ? {} : { signal });
      if (plan.end === 'throw') throw new Error(`${config.tag} threw`);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- what the test is about.
      if (plan.end === 'throw-string') throw 'boom';
      if (plan.end === 'permanent') throw new PermanentError(`${config.tag} permanent`);
      if (plan.end === 'permanent-first' && inserted.rows[0]?.earlier === 0) {
        throw new PermanentError(`${config.tag} permanent the first time`);
      }
    } catch (error) {
      how = signal.aborted ? `aborted:${(signal.reason as JobAbortedError).code}` : 'threw';
      throw error;
    } finally {
      const recorded = recordEnd(run, Date.now(), how);
      if (plan.hasty) recorded.catch((error: unknown) => emit('warning', { message: error }));
      else await recorded;
    }
  };

  for (const name of settings.handle) worker.handle(DEFINITIONS[name]!, handler);
  for (const { name, cron, timezone, job, payload } of settings.schedules ?? []) {
    worker.schedule(name, cron, { timezone }, DEFINITIONS[job]!, payload);
  }

  process.once('SIGTERM', () => {
    const askedAt = Date.now();
    emit('sigterm');
    void (async () => {
      await worker.stop();
      emit('stopped', { ms: Date.now() - askedAt });
      if (settings.exit === 'forced') {
        // What an application with a handler that will not stop has to do.
        process.exit(0);
      }
      // Otherwise the process has to be able to end on its own.
      await Promise.all([pool.end(), witness.end()]);
      emit('closed', { ms: Date.now() - askedAt });
    })();
  });

  await worker.start();
  emit('ready');
}

/** Transactions that enqueue a few keys, in any order, and then commit or give up. */
async function runEnqueuer(settings: EnqueuerConfig): Promise<void> {
  const pool = applicationPool(settings.connections);
  const errors: Record<string, number> = {};

  const produce = async (connection: number): Promise<void> => {
    const random = rng(`${config.proc}/${connection}`, settings.seed);
    for (let round = 0; round < settings.transactions; round += 1) {
      const keys = new Set<string>();
      const wanted = random.between(1, 3);
      while (keys.size < wanted) keys.add(`k${random.between(1, settings.keys)}`);
      const rollback = random() < 0.15;
      const client = await pool.connect();
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${settings.isolation}`);
        const results: { key: string; status: string; id?: string }[] = [];
        for (const key of keys) {
          const result = await enqueue(
            fromPg(client),
            random() < 0.1 ? once : work,
            { key, ms: random.between(0, 15), end: random() < 0.1 ? 'permanent-first' : 'done' },
            { dedupeKey: key },
          );
          results.push({ key, ...result });
        }
        if (rollback) {
          await client.query('ROLLBACK');
          emit('rolledback', { results });
        } else {
          const { command } = await client.query('COMMIT');
          emit(command === 'COMMIT' ? 'committed' : 'rolledback', { results });
        }
      } catch (error) {
        const code = (error as { code?: string }).code ?? (error as Error).message;
        errors[code] = (errors[code] ?? 0) + 1;
        await client.query('ROLLBACK').catch(() => {});
      } finally {
        client.release();
      }
    }
  };

  emit('ready');
  await Promise.all(Array.from({ length: settings.connections }, (_, n) => produce(n)));
  emit('produced', { errors });
  await pool.end();
}

if (config.role === 'worker') await runWorker(config);
else await runEnqueuer(config);
