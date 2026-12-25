# recado

A background job queue for TypeScript that stores jobs in your own Postgres database. You enqueue a job in the same transaction as the change that calls for it, and a worker inside your Node.js process runs it, with retries and cron schedules.

It is meant for the work that follows a write. Say your API saves an order and then calls the mail provider. If the provider is down, or the process restarts between the two steps, the order is there, the receipt is never sent, and all that is left is a log line. With a queue in the same database, the order and the job "send its receipt" are committed together or not at all, and the job stays in a table until it succeeds or is set aside as failed.

Requirements: Node.js 22.12 or later, Postgres 15 or later, and `pg` 8.11 or later. The other runtime dependencies are `croner`, to compute schedule times, and the type definitions of `pg`.

## Quick start

The package is not on npm yet. Today you build a tarball from a clone of this repository:

```sh
# in the root of the clone
pnpm install
pnpm --filter recado build
pnpm --filter recado pack --pack-destination /tmp
```

With pnpm it can also be installed from this repository, at a commit. It is built during the install, so the project has to allow it: pnpm says which line to add to `allowBuilds`.

```sh
pnpm add 'https://codeload.github.com/alvarotorresc/recado/tar.gz/<commit>#path:/packages/queue' pg
```

To follow the rest of this page, install the tarball in a new project next to the clone:

```sh
mkdir ../recado-quickstart && cd ../recado-quickstart
pnpm init
npm pkg set type=module
pnpm add /tmp/recado-0.0.0.tgz pg
pnpm add -D typescript@~6.0 @types/node@22 @types/pg
```

Start a database, print the SQL of the queue and apply it:

```sh
docker run -d --name recado-quickstart -e POSTGRES_PASSWORD=postgres \
  -p 127.0.0.1:54330:5432 postgres:16-alpine
until docker exec recado-quickstart pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done

pnpm exec recado sql > queue.sql
docker exec -i recado-quickstart psql -q -v ON_ERROR_STOP=1 -U postgres < queue.sql
```

Save this as `quickstart.ts`:

```ts
import pg from 'pg';
import { createWorker, defineJob, enqueue, fromPg } from 'recado';

// Shared by the code that enqueues and the code that runs: it types the payload.
const sendReceipt = defineJob<{ orderId: number }>('receipt.send');

const pool = new pg.Pool({
  connectionString: 'postgres://postgres:postgres@127.0.0.1:54330/postgres',
});

// Enqueue inside a transaction, next to the change it belongs to.
const client = await pool.connect();
await client.query('BEGIN');
await enqueue(fromPg(client), sendReceipt, { orderId: 42 });
await client.query('COMMIT');
client.release();

// Run it, then stop.
const worker = createWorker({ pool, logger: console });
const handled = new Promise<void>((resolve) => {
  worker.handle(sendReceipt, async ({ payload }) => {
    console.log(`sending the receipt of order ${payload.orderId}`);
    resolve();
  });
});
await worker.start();
await handled;
await worker.stop();
await pool.end();
```

Compile and run it:

```sh
pnpm exec tsc --module nodenext --target es2023 --strict --types node quickstart.ts
node quickstart.js
```

```
sending the receipt of order 42
```

Remove the database with `docker rm -f -v recado-quickstart`.

A real application keeps the worker running and calls `worker.stop()` when it receives `SIGTERM`. CommonJS works too: `require('recado')`.

To watch a second process recover the job of a killed one, run [the example of the repository](../../README.md#watch-a-job-survive-a-killed-process).

## What it promises

1. **All or nothing.** A job exists if and only if the transaction that created it commits.
2. **It is not lost.** A committed job ends up completed, or set aside as failed with its last error. Both are kept for a while (7 and 30 days by default). If no process has a handler for its name (it was renamed, or misspelled when enqueued from SQL), it stays pending: it is neither deleted nor failed, and a worker with a `logger` warns about it.
3. **It runs at least once**, unless it is marked not to repeat.
4. **One process at a time**, as long as the one holding it keeps giving signs of life. The exception is a handler that ignores the order to stop, after its time limit or after `worker.stop()`: if its process stays alive, it may overlap with the next attempt.
5. **Never before its time.** A job for tomorrow does not run today.
6. **One firing per scheduled time**, even with several copies of the application running.

These rest on Postgres keeping what it committed. The queue is as durable as your database and its backups.

## What it does not promise

- **Exactly once.** If the process dies after doing the work and before recording it, the job runs again. Your handler has to expect that.
- **Order** between jobs.
- **Exact timing.** With free workers, a job starts about a second after its time.
- **Undo.** A notification that was sent cannot be recalled.

There are also no priorities, rate limits, multi-step flows or cancellation, and no `LISTEN/NOTIFY`: the worker polls once a second.

To drop or move a job that is in the future, let the handler check at the start whether it still makes sense ("does the plan still exist, and is it still tomorrow?"). If the date moves, enqueue a new job with the new date in its `dedupeKey`; the old one finds nothing to do.

## Writing handlers that can run twice

Every attempt of a job has the same `id`. Use it, or an identifier in the payload, to make the repetition harmless.

When the effect is in your database, let a unique constraint refuse the second write:

```ts
worker.handle(grantCredit, async ({ payload }) => {
  await pool.query(
    'INSERT INTO credits (order_id, amount) VALUES ($1, $2) ON CONFLICT (order_id) DO NOTHING',
    [payload.orderId, payload.amount],
  );
});
```

When the effect is in another service, pass it an idempotency key, if it accepts one:

```ts
worker.handle(chargeOrder, async ({ id, payload, signal }) => {
  const response = await fetch(PAYMENTS_URL, {
    method: 'POST',
    headers: { 'Idempotency-Key': `order-job-${id}` },
    body: JSON.stringify({ orderId: payload.orderId }),
    signal,
  });
  // No more attempts: sending the same request again would not help.
  if (response.status === 422) throw new PermanentError('The charge was rejected.');
  if (!response.ok) throw new Error(`Payment service answered ${response.status}.`);
});
```

If the service has no such key, you choose between a possible repetition and `maxAttempts: 1`.

## Retries and failures

A handler that throws is retried. By default there are 10 attempts, and the wait between them doubles from 10 seconds up to a cap of 1 hour. Each wait is randomised between 50 % and 100 %, so that jobs that failed together do not come back together. In total, a job that always fails at once is set aside after 43 to 85 minutes, enough to ride out an ordinary outage of a provider.

The attempt is counted when it starts, so a job that brings its process down ends up failed instead of bringing it down forever.

Throw `PermanentError` to fail a job at once. `onFailed` is called when a job is set aside; it is a courtesy that can be missed if the process dies or the answer of the database is lost, so the stored row is what you rely on. With several workers, a job recovered from a dead process is reported to whichever of them does the maintenance.

### Jobs that must not repeat: `maxAttempts: 1`

```ts
const chargeCard = defineJob<{ orderId: number }>('card.charge', { maxAttempts: 1 });
```

Once started, such a job is never run again on its own. The small print:

- Any interruption fails it: an error, a timeout, a dead process, or a shutdown while it runs.
- `failed` does not mean "did not happen". The process may have died after doing the work.
- It can also end up `failed` without having run, if the process dies right after taking it.
- A person can run it again with `retryJob`.
- `maxAttempts` is stored in the row when the job is enqueued. From SQL it defaults to 10, so pass it.

## Looking up and retrying jobs

```ts
const db = fromPg(pool);
await getJob(db, id); // the stored job, or null
await stats(db); // count and earliest runAt for each name and state
await retryJob(db, id); // 'retried' | 'deduplicated' | 'not_failed' | 'not_found'
```

`retryJob` gives a failed job all its attempts again. It answers `deduplicated` when another job with the same `dedupeKey` is pending or running.

It can be called inside a transaction, which stays usable whatever the answer. From SQL it is `SELECT queue.retry_job(id)`.

## Duplicates and data that changes

With a `dedupeKey`, no second job of the same name and key is created while one is pending or running. `enqueue` then returns `{ status: 'deduplicated' }`, and your transaction goes on.

This does not mean "run again with the latest data". The job already there may have read the old data, and the new one is discarded. When a job depends on data that changes, put the version of that data in the key:

```ts
// Wrong: a price change made while the job runs is never indexed.
await enqueue(db, reindexProduct, { productId }, { dedupeKey: `${productId}` });

// Right: each version of the product gets its own job.
const { rows } = await client.query(
  'UPDATE products SET price = $2, version = version + 1 WHERE id = $1 RETURNING version',
  [productId, price],
);
await enqueue(
  fromPg(client),
  reindexProduct,
  { productId },
  { dedupeKey: `${productId}:${rows[0].version}` },
);
```

### Concurrent transactions

An `enqueue` whose key was just used by a transaction that is still open waits for that transaction to end. Two consequences:

- A transaction that enqueues several keys can deadlock with one that enqueues them in another order, at any isolation level. Enqueue keys in a fixed order, for example sorted.
- In `REPEATABLE READ` or `SERIALIZABLE`, two transactions that enqueue the same key at once can end in a serialization error.

Both are ordinary Postgres errors that abort the transaction. Retry it, as you would for any other deadlock or serialization failure.

## Time limits, the signal and shutdown

Each attempt has a time limit, 5 minutes by default. The handler gets an `AbortSignal`, aborted when the time runs out, when the lease is lost or when the worker shuts down; `signal.reason.code` says which (`TIMEOUT`, `LEASE_LOST`, `SHUTDOWN`). Pass the signal on to `fetch` and to anything else that accepts it.

**After the signal, returning without an error does not count as completing the job.** A handler that stopped early looks the same as one that finished, and the queue prefers to repeat work over losing it. A timeout is recorded as a failed attempt, and a shutdown puts the job back.

JavaScript cannot kill a function. A handler that ignores the signal after a timeout may still be running when its retry starts.

While it runs, a job is held under a lease of 60 seconds, renewed every 20. If its process dies, the job is recovered when the lease expires, at the next maintenance pass (every 15 seconds). A handler that blocks the event loop for that long cannot renew its lease either.

`worker.stop()` stops taking jobs and waits 7 seconds for the running ones. Then it aborts their signal and gives them 1 more second. With the defaults it returns in under 10 seconds, the time Docker waits before killing a container.

- A job whose handler stops in time goes back to the queue to be taken at once, or fails if it had no attempts left. The interrupted attempt counts.
- A job whose handler ignores the signal is left alone until its lease expires, which gives this process time to end. Call `process.exit()` after `stop()`: if that handler kept the process alive past the lease, another one would run the job at the same time.

`stop()` does not close your pool. The worker does not listen for process signals: call `stop()` from your own handler.

## Scheduled jobs

```ts
worker.handle(sendDigest, async ({ slot }) => {
  // `slot` is the time this run was due.
});
worker.schedule('weekly-digest', '0 20 * * 0', { timezone: 'Europe/Madrid' }, sendDigest);
```

Register the handler first. The expression has exactly five fields, and the time zone is required.

- A new schedule, or one whose expression or time zone changed, starts counting now. Past times do not fire.
- If the application was down for several times, it fires once on return, for the latest one. The handler gets that time in `slot` and can decide it is too late.
- While two versions of the application run with different schedules, the one that started last wins, and the other one logs a warning. If the winner then goes away, as when a process of the old version restarts in the middle of a deployment, the schedule does not fire until a process of the new version starts again.
- A schedule removed from the code stops firing. Its row stays in `queue.schedules`, so adding it again later counts as having been down: it fires once for the latest time. Delete the row to start afresh.

### Daylight saving time

The minute and hour fields decide which of two behaviours you get:

|                              | Fixed times                  | Rhythm                               |
| ---------------------------- | ---------------------------- | ------------------------------------ |
| Minute and hour fields       | single values or lists       | a `*`, range or step in either field |
| Examples                     | `30 2 * * *`, `0 0,12 * * *` | `*/5 * * * *`, `0 1-3 * * *`         |
| A time the clock jumps over  | skipped                      | skipped                              |
| A time the clock shows twice | runs once, the first time    | runs both times                      |

So `0 0,1,2,3 * * *` is a list of fixed times, and `0 1-3 * * *` is a rhythm. In `Europe/Madrid` the clock jumps over 02:00 to 03:00 one night in March and repeats it one night in October. Avoid scheduling fixed times in that hour.

## Installation in an application

### Migrations

The worker never creates or changes tables. `recado sql` prints the SQL, you add it to your migrations, and `worker.start()` rejects with an `InstallationError` that says what to do if the schema is missing, has another version or is not accessible. The SQL can be applied twice and contains no `DROP`. A later version of the schema is printed with `recado sql --from <your version>`.

Everything lives in a schema called `queue`: the tables `jobs`, `schedules` and `meta`, and the functions `queue.enqueue`, `queue.retry_job` and `queue.claim`. The last one is for the worker; do not call it yourself.

Connect the application with the role that owns those tables, normally the one that runs the migrations. Row level security is on and has no policies.

### Separate roles

If the application connects with another role, copy `node_modules/recado/sql/separate-role.sql` into a migration and set the name of your role in it.

### Enqueueing from SQL

```sql
SELECT * FROM queue.enqueue('receipt.send', '{"orderId": 42}');
-- With a time, a key and a single attempt
SELECT * FROM queue.enqueue('card.charge', '{"orderId": 42}', now() + interval '1 hour', 'order-42', 1);
```

It returns `(job_id, deduplicated)`. It knows nothing about your job definitions.

### Prisma

Enqueue with the client of an interactive transaction:

```ts
import { enqueue } from 'recado';
import { fromPrisma } from 'recado/prisma';

await prisma.$transaction(async (tx) => {
  const order = await tx.order.create({ data });
  await enqueue(fromPrisma(tx), sendReceipt, { orderId: order.id });
});
```

The worker still needs a `pg` pool of its own.

Add the SQL to an empty migration:

```sh
pnpm exec prisma migrate dev --create-only --name add_queue
pnpm exec recado sql >> prisma/migrations/*_add_queue/migration.sql
pnpm exec prisma migrate dev
```

- **Do not list `queue` in `schemas`** in your Prisma schema. Outside it, Migrate leaves the queue alone; inside it, Prisma proposes to drop its tables. Checked with Prisma 6.19.3.
- A development reset does not empty the `queue` schema, so old jobs can survive it and run against the new data.
- Behind a transaction pooler, add `pgbouncer=true` to the connection string Prisma uses.

### Poolers and Supabase

Every statement of the worker stands alone: no session `SET`, no session locks, no `LISTEN`, no named prepared statements. The tests run directly against Postgres and again through **PgBouncer in transaction mode**. That is the pooling mode of Supabase's pooler, but the library has not been run against Supabase itself.

On Supabase, also add `node_modules/recado/sql/supabase.sql` to your migrations. It removes from `anon`, `authenticated` and `service_role` any access to the queue.

### The connection pool

- Set `connectionTimeoutMillis` on your pool, so that nothing waits forever for a connection.
- If handlers use the same pool as the worker, its `max` has to be greater than `concurrency`. A handler that ignores its time limit frees its place but may keep its connection.
- The worker gives each of its own operations up to 30 seconds (less with a shorter lease), then treats it as a database error and tries again.
- While it runs, the worker listens for connection errors on the pool, so a database restart does not crash the process.

### Logging and personal data

Without a `logger` the worker says nothing, except for a `RecadoWarning` process warning after 5 consecutive failures of the same operation. Pass one.

Put identifiers in payloads, not personal data. A failed job stores the name and message of its error, cut to 2,000 characters, without the stack or the payload. Use `formatError` if your messages can carry something you should not store.

## Options

### `createWorker`

| Option                    | Default         | Meaning                                                                   |
| ------------------------- | --------------- | ------------------------------------------------------------------------- |
| `pool`                    | required        | A `pg` Pool                                                               |
| `concurrency`             | `4`             | Jobs run at the same time, besides handlers that ignored their time limit |
| `pollIntervalMs`          | `1000`          | Pause between looks for work when idle, ±20 %                             |
| `leaseSeconds`            | `60`            | How long a job stays taken without a sign of life                         |
| `shutdownTimeoutMs`       | `7000`          | Wait for running jobs before aborting them                                |
| `shutdownGraceMs`         | `1000`          | Time to stop after an abort, on shutdown or timeout                       |
| `maintenanceIntervalMs`   | `15000`         | How often expired jobs are recovered and old ones gone                    |
| `retention.completedDays` | `7`             | How long completed jobs are kept                                          |
| `retention.failedDays`    | `30`            | How long failed jobs are kept                                             |
| `logger`                  | none            | `info`, `warn` and `error`; `console` fits                                |
| `formatError`             | `name: message` | What is stored as the error of a job                                      |
| `onFailed`                | none            | Called when a job is set aside as failed                                  |

A worker only takes the jobs it has a handler for. To keep a slow kind of job from holding up the rest, give it a worker of its own. Each worker then warns, at most once an hour for each name, about jobs of the others that are more than a minute overdue, since it cannot know that somebody else handles them.

`retention` applies to every finished job in the database, whoever ran it. With several workers, the shortest one wins, so give them all the same.

### `defineJob(name, options)`

| Option             | Default | Meaning                       |
| ------------------ | ------- | ----------------------------- |
| `maxAttempts`      | `10`    | Attempts before failing       |
| `retryBaseSeconds` | `10`    | First wait; it doubles        |
| `retryCapSeconds`  | `3600`  | Longest wait between attempts |
| `timeoutSeconds`   | `300`   | Time limit of one attempt     |

### `enqueue(db, job, payload, options)`

| Option      | Default | Meaning                                     |
| ----------- | ------- | ------------------------------------------- |
| `runAt`     | now     | Earliest moment the job may run             |
| `dedupeKey` | none    | One pending or running job per name and key |

The payload is a JSON object. Declare its type with `type`, not with `interface`: TypeScript does not accept an interface where a JSON object is expected.

## Why not pg-boss?

For most applications, use [pg-boss](https://github.com/timgit/pg-boss). It is far more mature, it can also create jobs inside your transaction, and it has much that this library leaves out, such as priorities, rate limiting and dead letter queues.

[The benchmark](bench/README.md) compares both on the same database. recado is ahead in throughput, and pg-boss with `notify` reacts in milliseconds where recado takes about half a second.

recado exists to understand and demonstrate each guarantee: a small queue whose behaviour can be read in one sitting, with a test that tries to break each promise.

## How it is tested

The tests use a real Postgres in a container, with no database mocks, and run both directly and through PgBouncer in transaction mode. They cover rolled back transactions (with `pg` and with Prisma), concurrent claims and duplicates, lost leases, retries, both daylight saving changes, shutdown, permissions and database outages. The commands are in [the repository README](../../README.md#local-development).

## License

[MIT](LICENSE)
