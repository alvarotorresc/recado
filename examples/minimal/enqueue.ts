// Saves an order and queues its receipt in one transaction, then does the same and rolls
// back: the second job never exists.
import pg from 'pg';
import { defineJob, enqueue, fromPg, getJob } from 'recado';

const sendReceipt = defineJob<{ orderId: number }>('receipt.send');

const client = new pg.Client({
  connectionString: 'postgres://postgres:postgres@127.0.0.1:54329/postgres',
});
await client.connect();

// The tables of the pretend application.
await client.query(`
  CREATE TABLE IF NOT EXISTS orders (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS receipts (order_id int PRIMARY KEY REFERENCES orders);
`);

async function placeOrder(end: 'COMMIT' | 'ROLLBACK') {
  await client.query('BEGIN');
  const { rows } = await client.query<{ id: number }>(
    'INSERT INTO orders DEFAULT VALUES RETURNING id',
  );
  const orderId = rows[0]!.id;
  const result = await enqueue(fromPg(client), sendReceipt, { orderId });
  await client.query(end);

  if (result.status !== 'enqueued') return;
  const job = await getJob(fromPg(client), result.id);
  console.log(`${end}: order ${orderId}, job ${result.id} is ${job?.state ?? 'not there'}`);
}

await placeOrder('COMMIT');
await placeOrder('ROLLBACK');
await client.end();
