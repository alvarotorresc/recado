// Runs the queued jobs. Stop it with Ctrl+C, or kill it in the middle of a job and start
// another one to see the job picked up again.
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { createWorker, defineJob } from 'recado';

// In an application, the worker and the code that enqueues import the same definition.
const sendReceipt = defineJob<{ orderId: number }>('receipt.send');

const pool = new pg.Pool({
  connectionString: 'postgres://postgres:postgres@127.0.0.1:54329/postgres',
  connectionTimeoutMillis: 5000,
});

const worker = createWorker({
  pool,
  // Much shorter than the defaults (60 s and 15 s) so that recovery is quick to watch.
  leaseSeconds: 5,
  maintenanceIntervalMs: 1000,
  logger: console,
});

worker.handle(sendReceipt, async ({ id, payload, attempt, signal }) => {
  console.log(`job ${id}: attempt ${attempt}, sending the receipt of order ${payload.orderId}`);
  // Stands for the slow part, such as calling a mail provider.
  await sleep(10_000, undefined, { signal });
  // Running the job twice leaves one receipt: the order is the primary key.
  await pool.query('INSERT INTO receipts (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [
    payload.orderId,
  ]);
  console.log(`job ${id}: done`);
});

await worker.start();
console.log(`worker ready, pid ${process.pid}`);

let stopping: Promise<void> | undefined;
function shutDown() {
  stopping ??= (async () => {
    console.log('stopping');
    await worker.stop();
    await pool.end();
  })();
}
// `on` and not `once`: under a script runner the same Ctrl+C can arrive twice, and a signal
// without a listener would end the process in the middle of the shutdown.
process.on('SIGINT', shutDown);
process.on('SIGTERM', shutDown);
