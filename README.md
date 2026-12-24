# Recado

Background work and notifications for TypeScript applications, on Postgres.

| Package                                      | What it is                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [`recado`](packages/queue/README.md)         | A job queue that lives in your application's own database. A library                              |
| [`recado-server`](packages/server/README.md) | A service that delivers push and email notifications, with retries and history. It uses the queue |
| [`recado-client`](packages/client/README.md) | A typed client for the service                                                                    |

Each one can be used without the others. The README of each package covers how to install it, what it guarantees and what it does not.

## Watch a job survive a killed process

The queue at work. [`examples/minimal`](examples/minimal) is a pretend shop: an order is saved and its receipt is queued in the same transaction. You need Node.js 22.12 or later, pnpm and Docker.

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

| Command             | What it does                             |
| ------------------- | ---------------------------------------- |
| `pnpm build`        | Builds the packages                      |
| `pnpm test`         | Tests against a real Postgres            |
| `pnpm test:torture` | Kills processes and databases under load |
| `pnpm lint`         | ESLint and Prettier                      |
| `pnpm typecheck`    | TypeScript, without emitting             |

Set `POSTGRES_IMAGE` to test another version, for example `POSTGRES_IMAGE=postgres:15-alpine pnpm test`.

## License

[MIT](LICENSE)
