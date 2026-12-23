# Benchmark

Compares recado with [pg-boss](https://github.com/timgit/pg-boss) on the same throwaway Postgres container. It needs Docker.

```sh
pnpm --filter recado bench          # from 10 minutes to over an hour, depending on the disk
pnpm --filter recado bench --quick  # one small round, to check that it works
```

The [Benchmark workflow](../../../.github/workflows/benchmark.yml) runs it on a fresh GitHub machine.

## Results

<!-- results -->

## Method

One Postgres 16 container with its default configuration (`synchronous_commit` and `fsync` on), reached directly, without a pooler. Each measurement gets a new database and is preceded by a `CHECKPOINT`. Both libraries get a pool of as many connections as jobs at a time plus 4. Every measurement is repeated 5 times, and the two libraries swap order each round. The tables show the median, with the lowest and the highest.

- **Transactions per second.** 20,000 transactions, each inserting a row in a table of the application and enqueueing one job, from 1 and from 8 connections. Both libraries enqueue inside the transaction: pg-boss through the `db` option of `send`. The first column is the same transaction without a job.
- **Jobs per second.** A queue filled with 3,000 jobs for each one that runs at a time (3,000, 12,000 and 48,000) is emptied by one process with a handler that does nothing. The clock stops when all of them are stored as completed. pg-boss works with `localConcurrency`, `batchSize: 1` and `burstWhenBatchFull: true`, so that, like recado, it runs each job on its own and asks for the next at once.
- **Bytes per completed job.** Size of the job table with its indexes after emptying the queue, divided by the number of jobs. The payload is empty.
- **Delay until the start.** 100 jobs enqueued one by one in an idle queue, at random points of the polling cycle, from just before the `COMMIT` until the handler starts. Both libraries use their default polling: 1 second in recado and 2 in pg-boss. pg-boss is also measured with `LISTEN/NOTIFY`, which recado does not have.

## What it does not say

- With an empty handler, what is measured is the overhead of the queue. A handler that calls a mail provider takes far longer than that.
- pg-boss can go faster by taking jobs in batches, which is not measured because it changes what a failure means: by default the batch fails as a whole.
- Everything runs on one small virtual machine, database included. The disk decides most of the numbers, since every commit waits for it. Compare the columns, not the absolute values.
