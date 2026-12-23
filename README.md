# Recado

A background job queue for TypeScript that keeps its jobs in your application's own Postgres database.

The library lives in [`packages/queue`](packages/queue/README.md). Its README covers installation, what the queue guarantees, what it does not, and every option.

## Watch a job survive a killed process

[`examples/minimal`](examples/minimal) is a pretend shop: an order is saved and its receipt is queued in the same transaction. You need Node.js 22.12 or later, pnpm and Docker.

```sh
pnpm install
```

Terminal 1, a Postgres with the queue schema, on port 54329:

```sh
pnpm example:db
```

Terminal 2, a worker:

```sh
pnpm example:worker
```

Terminal 3, two orders. The second transaction rolls back:

```sh
pnpm example:enqueue
```

```
COMMIT: order 1, job 1 is pending
ROLLBACK: order 2, job 2 is not there
```

The job takes ten seconds. While it runs, kill the worker from terminal 3 with `kill -9 <pid>`, using the pid it printed:

```
worker ready, pid 1359539
job 1: attempt 1, sending the receipt of order 1
```

Start `pnpm example:worker` again. The dead process stopped renewing its lease, which lasts five seconds in this example (60 by default), so the new one recovers the job and runs it again:

```
worker ready, pid 1359903
job 1: attempt 2, sending the receipt of order 1
job 1: done
```

Ctrl+C stops the worker in order. If a job is running, it gets seven seconds to finish and is then told to stop and put back in the queue.

To throw the database away:

```sh
docker compose -f examples/minimal/compose.yaml down -v
```

## Local development

Node.js 22.12 or later, pnpm 10 and Docker. The tests start their own Postgres and PgBouncer containers.

| Command             | What it does                                           |
| ------------------- | ------------------------------------------------------ |
| `pnpm build`        | Builds the package as ESM and CommonJS, with types     |
| `pnpm test`         | Tests against Postgres, directly and through PgBouncer |
| `pnpm test:torture` | Kills processes and databases under load               |
| `pnpm lint`         | ESLint and Prettier                                    |
| `pnpm typecheck`    | TypeScript, without emitting                           |

Set `POSTGRES_IMAGE` to test another version, for example `POSTGRES_IMAGE=postgres:15-alpine pnpm test`.

## License

[MIT](LICENSE)
