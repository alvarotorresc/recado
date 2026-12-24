import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { transaction } from '../src/database.js';
import { eraseOld, rescueOpen } from '../src/maintenance.js';
import { createHarness, email, push, type Harness, type TestProject } from './support/harness.js';

let h: Harness;
let project: TestProject;

const HOUR = 3600;
const DAY = 24 * HOUR;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await h.reset();
  project = await h.createProject();
});
afterAll(() => h.close());

const count = async (table: string) =>
  (await h.pool.query(`SELECT count(*)::int AS n FROM notify.${table}`)).rows[0].n as number;

describe('eraseOld', () => {
  it('should erase the content after 72 hours and the history after 60 days', async () => {
    const id = await project.notify({ type: 'x', email });
    await h.run();

    await h.advance(71 * HOUR);
    await eraseOld(h.pool);
    expect((await project.read(id)).contentPurged).toBe(false);

    await h.advance(2 * HOUR);
    await eraseOld(h.pool);
    expect(await project.read(id)).toMatchObject({ contentPurged: true, status: 'sent' });

    await h.advance(58 * DAY);
    await eraseOld(h.pool);
    expect([
      await count('notifications'),
      await count('deliveries'),
      await count('attempts'),
    ]).toEqual([0, 0, 0]);
  });

  it('should not send again what no longer has content', async () => {
    h.answer = () => ({ result: 'permanent', code: 'http_400' });
    const id = await project.notify({ type: 'x', email });
    await h.run();
    await h.advance(73 * HOUR);
    await eraseOld(h.pool);

    const response = await project.request('POST', `/v1/notifications/${id}/resend`);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'content_purged' } });
  });

  it('should leave alone what is still to be delivered', async () => {
    h.answer = () => ({ result: 'retry', code: 'http_503' });
    const id = await project.notify({ type: 'x', email, ttlSeconds: 28 * DAY });
    await h.run();
    await h.advance(10 * DAY);
    await eraseOld(h.pool);

    expect((await project.read(id)).contentPurged).toBe(false);
  });

  it('should follow the times of each project, in as many batches as needed', async () => {
    const strict = await h.createProject();
    await h.pool.query('UPDATE notify.projects SET content_hours = 1 WHERE id = $1', [strict.id]);
    await h.pool.query(
      `INSERT INTO notify.notifications (project_id, idempotency_key, request_hash, type, priority,
         content_encrypted, status, ttl_seconds, expires_at, closed_at)
       SELECT p.id, i::text, '', 'x', 'normal', '', 'sent', 60, now(), now()
       FROM notify.projects p, generate_series(1, 2500) AS i`,
    );
    await h.advance(2 * HOUR);
    await eraseOld(h.pool);

    const { rows } = await h.pool.query(
      `SELECT project_id, count(content_encrypted)::int AS kept FROM notify.notifications GROUP BY 1`,
    );
    expect(Object.fromEntries(rows.map((row) => [row.project_id, row.kept]))).toEqual({
      [project.id]: 2500,
      [strict.id]: 0,
    });
  });

  it('should forget the devices nobody has used in a long time', async () => {
    await project.addPhone('ana');
    await h.advance(200 * DAY);
    await project.addPhone('eva');
    await h.advance(100 * DAY);
    await eraseOld(h.pool);

    expect(await count('devices')).toBe(1);
  });
});

describe('rescueOpen', () => {
  const rescue = () => transaction(h.pool, rescueOpen);

  it('should bring back a delivery that was left without a job', async () => {
    const id = await project.notify({ type: 'x', email });
    await h.pool.query('DELETE FROM queue.jobs');
    await h.advance(HOUR);

    await rescue();
    await h.run();

    expect((await project.read(id)).status).toBe('sent');
  });

  it('should bring back a fallback that was left without a job', async () => {
    await project.addPhone('ana', 'phone');
    await project.notify({
      type: 'x',
      userRef: 'ana',
      push,
      email,
      fallback: { afterSeconds: 60 },
    });
    await h.run();
    await h.pool.query('DELETE FROM queue.jobs');
    await h.advance(HOUR);

    await rescue();
    await h.run();

    expect(h.outbox.map(({ to }) => to)).toEqual(['phone', 'ana@customer.example']);
  });

  it('should not add a job when the delivery still has one', async () => {
    await project.notify({ type: 'x', email });
    await h.advance(HOUR);

    await rescue();
    await rescue();

    const { rows } = await h.pool.query('SELECT 1 FROM queue.jobs');
    expect(rows).toHaveLength(1);
  });
});
