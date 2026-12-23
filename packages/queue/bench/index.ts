// Measures recado next to pg-boss on one throwaway Postgres. The method and its limits are
// in README.md. Usage: pnpm --filter recado bench [--quick]
import { cpus } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { createWorker, defineJob, enqueue, fromPg, migrationSql } from '../src/index.js';
import { connectionString, startStack, SUPERUSER } from '../test/support/stack.js';
import { waitFor } from '../test/support/wait.js';

const quick = process.argv.includes('--quick');
const ROUNDS = quick ? 1 : 5;
/** Fewer with less concurrency, so that every round takes a similar time. */
const jobsFor = (concurrency: number) => (quick ? 30 : 3000) * concurrency;
const TRANSACTIONS = quick ? 200 : 20_000;
const DELAY_SAMPLES = quick ? 10 : 100;
const CONCURRENCIES = [1, 4, 16];
const PRODUCERS = [1, 8];
/** Connections a queue may use on top of one for each job at a time. */
const SPARE_CONNECTIONS = 4;
const NAME = 'bench.job';

type Handler = (payload: { sentAt?: number }) => void;

interface Contender {
  name: string;
  /** Enqueues inside the open transaction of `client`. */
  enqueueIn: (client: pg.PoolClient, payload: { sentAt?: number }) => Promise<unknown>;
  /** Fills the queue as fast as it can, outside the clock. */
  fill: (count: number) => Promise<void>;
  work: (concurrency: number, handler: Handler) => Promise<void>;
  count: (state: 'waiting' | 'completed') => Promise<number>;
  /** Bytes of the tables of the queue with their indexes. */
  size: () => Promise<number>;
  close: () => Promise<void>;
}

type Setup = (url: string, concurrency: number) => Promise<Contender>;

/** Dropping a database cuts connections that are still closing, which is no failure. */
const openPool = (url: string, max: number) => {
  const pool = new pg.Pool({ connectionString: url, max });
  pool.on('error', () => {});
  return pool;
};

const scalar = async (pool: pg.Pool, sql: string): Promise<number> => {
  const { rows } = await pool.query<{ value: string }>(sql);
  return Number(rows[0]!.value);
};

const recado: Setup = async (url, concurrency) => {
  const pool = openPool(url, concurrency + SPARE_CONNECTIONS);
  await pool.query(migrationSql());
  const job = defineJob<{ sentAt?: number }>(NAME);
  let worker: ReturnType<typeof createWorker> | undefined;
  return {
    name: 'recado',
    enqueueIn: (client, payload) => enqueue(fromPg(client), job, payload),
    fill: async (count) => {
      await pool.query(`SELECT queue.enqueue('${NAME}') FROM generate_series(1, $1::int)`, [count]);
    },
    work: async (limit, handler) => {
      worker = createWorker({ pool, concurrency: limit });
      worker.handle(job, async ({ payload }) => handler(payload));
      await worker.start();
    },
    count: (state) => {
      const stored = state === 'waiting' ? 'pending' : state;
      return scalar(pool, `SELECT count(*) AS value FROM queue.jobs WHERE state = '${stored}'`);
    },
    size: () => scalar(pool, `SELECT pg_total_relation_size('queue.jobs') AS value`),
    close: async () => {
      await worker?.stop();
      await pool.end();
    },
  };
};

const pgBoss =
  ({ notify }: { notify: boolean }): Setup =>
  async (url, concurrency) => {
    const boss = new PgBoss({
      connectionString: url,
      max: concurrency + SPARE_CONNECTIONS,
      useListenNotify: notify,
    });
    boss.on('error', (error) => console.error(error));
    await boss.start();
    await boss.createQueue(NAME, { notify });
    const pool = openPool(url, 2);
    return {
      name: notify ? 'pg-boss, notify' : 'pg-boss',
      enqueueIn: (client, payload) =>
        boss.send(NAME, payload, {
          db: { executeSql: (text: string, values?: unknown[]) => client.query(text, values) },
        }),
      fill: async (count) => {
        for (let left = count; left > 0; left -= 1000) {
          await boss.insert(
            NAME,
            Array.from({ length: Math.min(left, 1000) }, () => ({ data: {} })),
          );
        }
      },
      work: async (limit, handler) => {
        await boss.work<{ sentAt?: number }>(
          NAME,
          // One job at a time in each worker, asking again at once while there are jobs.
          { localConcurrency: limit, batchSize: 1, burstWhenBatchFull: true },
          async ([job]) => handler(job!.data),
        );
      },
      count: (state) => {
        const stored = state === 'waiting' ? 'created' : state;
        return scalar(pool, `SELECT count(*) AS value FROM pgboss.job WHERE state = '${stored}'`);
      },
      size: () =>
        scalar(
          pool,
          `SELECT sum(pg_total_relation_size(c.oid)) AS value FROM pg_class c
           WHERE c.relkind = 'r' AND c.oid IN (
             SELECT relid FROM pg_partition_tree('pgboss.job') WHERE isleaf)`,
        ),
      close: async () => {
        await boss.stop({ graceful: true });
        await pool.end();
      },
    };
  };

const stack = await startStack();
const admin = new pg.Client({
  connectionString: connectionString(stack, 'postgres', SUPERUSER, 'direct'),
});
await admin.connect();
let databases = 0;

/** Runs `measure` with a contender on a database of its own, dropped afterwards. */
async function withFresh<T>(
  setup: Setup,
  concurrency: number,
  measure: (contender: Contender, url: string) => Promise<T>,
): Promise<T> {
  const name = `bench_${++databases}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = connectionString(stack, name, SUPERUSER, 'direct');
  const contender = await setup(url, concurrency);
  try {
    // What the previous measurement left to be written should not be paid by this one.
    await admin.query('CHECKPOINT');
    return await measure(contender, url);
  } finally {
    await contender.close();
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  }
}

/** Transactions per second that write a row of the application and enqueue a job. */
const enqueueRate = (setup: Setup | null, producers: number) =>
  withFresh(setup ?? recado, producers, async (contender, url) => {
    const pool = openPool(url, producers);
    await pool.query('CREATE TABLE orders (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY)');
    let left = TRANSACTIONS;
    const startedAt = performance.now();
    await Promise.all(
      Array.from({ length: producers }, async () => {
        const client = await pool.connect();
        while (left-- > 0) {
          await client.query('BEGIN');
          await client.query('INSERT INTO orders DEFAULT VALUES');
          if (setup) await contender.enqueueIn(client, {});
          await client.query('COMMIT');
        }
        client.release();
      }),
    );
    const seconds = (performance.now() - startedAt) / 1000;
    await pool.end();
    return TRANSACTIONS / seconds;
  });

/** Jobs per second emptying a full queue with a handler that does nothing, and its size. */
const drain = (setup: Setup, concurrency: number) =>
  withFresh(setup, concurrency, async (contender) => {
    const jobs = jobsFor(concurrency);
    await contender.fill(jobs);
    if ((await contender.count('waiting')) !== jobs) throw new Error('The queue is not full');
    let handled = 0;
    const startedAt = performance.now();
    await contender.work(concurrency, () => (handled += 1));
    await waitFor(() => handled >= jobs, { timeoutMs: 600_000, intervalMs: 5 });
    await waitFor(async () => (await contender.count('completed')) === jobs, { intervalMs: 5 });
    const seconds = (performance.now() - startedAt) / 1000;
    if (handled !== jobs) throw new Error(`${contender.name} ran ${handled} of ${jobs} jobs`);
    return { rate: jobs / seconds, bytes: (await contender.size()) / jobs };
  });

/** Milliseconds from just before a commit to the start of the handler, queue idle. */
const startDelays = (setup: Setup) =>
  withFresh(setup, 4, async (contender, url) => {
    const pool = openPool(url, 1);
    const delays: number[] = [];
    await contender.work(4, ({ sentAt }) => delays.push(Date.now() - sentAt!));
    for (let n = 1; n <= DELAY_SAMPLES; n += 1) {
      // At any point of the polling cycle, and with nothing else in the queue.
      await sleep(Math.random() * 1000);
      const client = await pool.connect();
      await client.query('BEGIN');
      await contender.enqueueIn(client, { sentAt: Date.now() });
      await client.query('COMMIT');
      client.release();
      await waitFor(() => delays.length === n, { intervalMs: 5 });
    }
    await pool.end();
    return delays;
  });

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
};
const summary = (values: number[]) =>
  `${Math.round(quantile(values, 0.5))} (${Math.round(Math.min(...values))} to ${Math.round(Math.max(...values))})`;
const row = (...cells: (string | number)[]) => console.log(`| ${cells.join(' | ')} |`);

async function rounds<T>(setups: Setup[], measure: (setup: Setup) => Promise<T>): Promise<T[][]> {
  const results: T[][] = setups.map(() => []);
  for (let round = 0; round < ROUNDS; round += 1) {
    // The order alternates, so that neither always runs on the warmer or fuller disk.
    const order = setups.map((_, index) => index);
    if (round % 2 === 1) order.reverse();
    for (const index of order) results[index]!.push(await measure(setups[index]!));
  }
  return results;
}

try {
  const plain = pgBoss({ notify: false });
  const { rows } = await admin.query<{ version: string }>(
    `SELECT split_part(current_setting('server_version'), ' ', 1) AS version`,
  );
  console.log(
    `Node.js ${process.version}, Postgres ${rows[0]!.version}, ${cpus()[0]!.model} ` +
      `(${cpus().length} threads). Median of ${ROUNDS} rounds, with the lowest and highest.\n`,
  );

  row('Transactions per second', 'without a queue', 'recado', 'pg-boss');
  row('---', '---', '---', '---');
  for (const producers of PRODUCERS) {
    const none: number[] = [];
    for (let round = 0; round < ROUNDS; round += 1) none.push(await enqueueRate(null, producers));
    const [ours, theirs] = await rounds([recado, plain], (setup) => enqueueRate(setup, producers));
    row(`${producers} connection(s)`, summary(none), summary(ours!), summary(theirs!));
  }

  console.log();
  row('Jobs per second', 'recado', 'pg-boss');
  row('---', '---', '---');
  let bytes: [number, number] = [0, 0];
  for (const concurrency of CONCURRENCIES) {
    const [ours, theirs] = await rounds([recado, plain], (setup) => drain(setup, concurrency));
    row(
      `concurrency ${concurrency}`,
      summary(ours!.map(({ rate }) => rate)),
      summary(theirs!.map(({ rate }) => rate)),
    );
    bytes = [
      quantile(
        ours!.map((result) => result.bytes),
        0.5,
      ),
      quantile(
        theirs!.map((result) => result.bytes),
        0.5,
      ),
    ];
  }
  console.log(`\nBytes per completed job: recado ${bytes.map(Math.round).join(', pg-boss ')}.\n`);

  row('Delay until the start, ms', 'median', '95 %', 'highest');
  row('---', '---', '---', '---');
  for (const [name, setup] of [
    ['recado', recado],
    ['pg-boss', plain],
    ['pg-boss with `notify`', pgBoss({ notify: true })],
  ] as const) {
    const delays = await startDelays(setup);
    row(name, ...[0.5, 0.95, 1].map((q) => Math.round(quantile(delays, q))));
  }
} finally {
  await admin.end();
  await stack.stop();
}
