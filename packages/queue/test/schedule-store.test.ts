import { describe, expect, it } from 'vitest';
import { latestSlot } from '../src/cron.js';
import {
  fireSchedule,
  readSchedules,
  registerSchedule,
  type ScheduleInput,
} from '../src/schedule-store.js';
import { describeBothModes, waitFor, type DatabaseContext } from './support/index.js';

const weekly: ScheduleInput = {
  name: 'weekly-reminder',
  cron: '0 20 * * 0',
  timezone: 'Europe/Madrid',
  jobName: 'reminder.send',
  payload: { kind: 'weekly' },
  maxAttempts: 3,
};

const PAST = '2027-01-03T19:00:00.000Z';
const slot = new Date('2027-01-10T19:00:00.000Z');
const firing = { name: weekly.name, cron: weekly.cron, timezone: weekly.timezone, slot };

const lastSlot = async (ctx: DatabaseContext) => {
  const { rows } = await ctx.adminPool.query('SELECT last_slot FROM queue.schedules');
  return (rows[0].last_slot as Date).toISOString();
};

const jobs = async (ctx: DatabaseContext) => {
  const { rows } = await ctx.adminPool.query<{ slot: Date }>(
    `SELECT name, payload, state, max_attempts, dedupe_key, slot, run_at <= now() AS due
     FROM queue.jobs ORDER BY id`,
  );
  return rows;
};

/** A schedule registered long ago, so that `slot` is still to be fired. */
const registerInThePast = async (ctx: DatabaseContext, input: ScheduleInput = weekly) => {
  await registerSchedule(ctx.db, input);
  await ctx.adminPool.query('UPDATE queue.schedules SET last_slot = $1 WHERE name = $2', [
    PAST,
    input.name,
  ]);
};

/** Whether last_slot was set to the database clock between `since` and this call. */
const setSince = async (ctx: DatabaseContext, since: string) => {
  const { rows } = await ctx.adminPool.query(
    `SELECT last_slot >= $1::text::timestamptz AND last_slot <= now() AS recent
     FROM queue.schedules`,
    [since],
  );
  return rows[0].recent as boolean;
};

const databaseNow = async (ctx: DatabaseContext) => {
  const { rows } = await ctx.adminPool.query('SELECT now()::text AS now');
  return rows[0].now as string;
};

/**
 * Starts `calls` while another transaction holds the lock taken by `lockSql`, and lets them
 * go once all of them are waiting for it, so that they really run at the same time.
 */
const releaseTogether = async <T>(
  ctx: DatabaseContext,
  lockSql: string,
  calls: (() => Promise<T>)[],
): Promise<T[]> => {
  const holder = await ctx.adminPool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(lockSql);
    const results = Promise.all(calls.map((call) => call()));
    results.catch(() => {});
    await waitFor(
      async () => {
        const { rows } = await ctx.adminPool.query(
          `SELECT count(*)::int AS count FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        return rows[0].count === calls.length;
      },
      { message: 'every call to be waiting for the lock' },
    );
    await holder.query('COMMIT');
    return await results;
  } finally {
    holder.release(true);
  }
};

describeBothModes('registerSchedule', (ctx) => {
  it('should start counting from now when the schedule is new', async () => {
    const before = await databaseNow(ctx);

    await registerSchedule(ctx.db, weekly);

    expect(await setSince(ctx, before)).toBe(true);
    const { rows } = await ctx.adminPool.query(
      'SELECT name, cron, timezone, job_name, payload, max_attempts FROM queue.schedules',
    );
    expect(rows).toEqual([
      {
        name: 'weekly-reminder',
        cron: '0 20 * * 0',
        timezone: 'Europe/Madrid',
        job_name: 'reminder.send',
        payload: { kind: 'weekly' },
        max_attempts: 3,
      },
    ]);
  });

  it('should keep last_slot when nothing changes', async () => {
    await registerInThePast(ctx);

    await registerSchedule(ctx.db, weekly);

    expect(await lastSlot(ctx)).toBe(PAST);
  });

  it('should keep last_slot and store the rest when only the job changes', async () => {
    await registerInThePast(ctx);

    await registerSchedule(ctx.db, {
      ...weekly,
      jobName: 'other',
      payload: { kind: 'other' },
      maxAttempts: 7,
    });

    expect(await lastSlot(ctx)).toBe(PAST);
    const { rows } = await ctx.adminPool.query(
      'SELECT job_name, payload, max_attempts FROM queue.schedules',
    );
    expect(rows).toEqual([{ job_name: 'other', payload: { kind: 'other' }, max_attempts: 7 }]);
  });

  it.each([
    ['cron', { cron: '0 21 * * 0' }],
    ['time zone', { timezone: 'Atlantic/Canary' }],
  ])('should start counting from now when the %s changes', async (_field, change) => {
    await registerInThePast(ctx);
    const before = await databaseNow(ctx);

    await registerSchedule(ctx.db, { ...weekly, ...change });

    expect(await setSince(ctx, before)).toBe(true);
    const { rows } = await ctx.adminPool.query('SELECT cron, timezone FROM queue.schedules');
    expect(rows).toEqual([{ cron: weekly.cron, timezone: weekly.timezone, ...change }]);
  });

  it('should create a single row when five copies register at the same time', async () => {
    await releaseTogether(
      ctx,
      'LOCK TABLE queue.schedules IN EXCLUSIVE MODE',
      Array.from({ length: 5 }, () => () => registerSchedule(ctx.db, weekly)),
    );

    const { rows } = await ctx.adminPool.query('SELECT name FROM queue.schedules');
    expect(rows).toEqual([{ name: weekly.name }]);
  });
});

describeBothModes('readSchedules', (ctx) => {
  it('should return the requested schedules with the clock of the database', async () => {
    await registerInThePast(ctx);
    await registerSchedule(ctx.db, { ...weekly, name: 'not-asked-for' });
    const before = new Date(await databaseNow(ctx));

    const schedules = await readSchedules(ctx.db, [weekly.name, 'unknown']);

    expect(schedules).toEqual([
      {
        name: weekly.name,
        cron: weekly.cron,
        timezone: weekly.timezone,
        lastSlot: new Date(PAST),
        now: expect.any(Date) as Date,
      },
    ]);
    const [read] = schedules;
    expect(read?.now.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(read?.now.getTime()).toBeLessThanOrEqual(Date.parse(await databaseNow(ctx)));
  });

  it('should return nothing when no name is given', async () => {
    await registerSchedule(ctx.db, weekly);

    expect(await readSchedules(ctx.db, [])).toEqual([]);
  });
});

describeBothModes('fireSchedule', (ctx) => {
  it('should advance last_slot and create the job of the row', async () => {
    await registerInThePast(ctx);

    expect(await fireSchedule(ctx.db, firing)).toBe(true);

    expect(await lastSlot(ctx)).toBe(slot.toISOString());
    expect(await jobs(ctx)).toEqual([
      {
        name: 'reminder.send',
        payload: { kind: 'weekly' },
        state: 'pending',
        max_attempts: 3,
        dedupe_key: 'schedule:weekly-reminder:2027-01-10T19:00:00.000Z',
        slot,
        due: true,
      },
    ]);
  });

  it('should leave last_slot alone when the job cannot be created', async () => {
    await registerInThePast(ctx);
    await ctx.adminPool.query(`
      CREATE FUNCTION public.reject_job() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'rejected'; END $$;
      CREATE TRIGGER reject_job BEFORE INSERT ON queue.jobs
        FOR EACH ROW EXECUTE FUNCTION public.reject_job();
    `);

    try {
      await expect(fireSchedule(ctx.db, firing)).rejects.toThrow('rejected');

      expect(await lastSlot(ctx)).toBe(PAST);
    } finally {
      await ctx.adminPool.query(`
        DROP TRIGGER reject_job ON queue.jobs;
        DROP FUNCTION public.reject_job();
      `);
    }
  });

  it('should create a single job when five connections fire the same slot', async () => {
    await registerInThePast(ctx);

    const results = await releaseTogether(
      ctx,
      'SELECT 1 FROM queue.schedules FOR UPDATE',
      Array.from({ length: 5 }, () => () => fireSchedule(ctx.db, firing)),
    );

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await jobs(ctx)).toHaveLength(1);
  });

  it('should create a single job for five connections even if it finishes at once', async () => {
    await registerInThePast(ctx);
    // A finished job no longer holds its key, so only last_slot can stop the other callers.
    await ctx.adminPool.query(`
      CREATE FUNCTION public.finish_job() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN NEW.state := 'completed'; NEW.finished_at := now(); RETURN NEW; END $$;
      CREATE TRIGGER finish_job BEFORE INSERT ON queue.jobs
        FOR EACH ROW EXECUTE FUNCTION public.finish_job();
    `);

    try {
      const results = await releaseTogether(
        ctx,
        'SELECT 1 FROM queue.schedules FOR UPDATE',
        Array.from({ length: 5 }, () => () => fireSchedule(ctx.db, firing)),
      );

      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await jobs(ctx)).toHaveLength(1);
    } finally {
      await ctx.adminPool.query(`
        DROP TRIGGER finish_job ON queue.jobs;
        DROP FUNCTION public.finish_job();
      `);
    }
  });

  it('should not fire again when the job of that slot has already finished', async () => {
    await registerInThePast(ctx);
    await fireSchedule(ctx.db, firing);
    await ctx.adminPool.query(`UPDATE queue.jobs SET state = 'completed', finished_at = now()`);

    expect(await fireSchedule(ctx.db, firing)).toBe(false);
    expect(await jobs(ctx)).toHaveLength(1);
  });

  it('should not go back to a slot older than the last one', async () => {
    await registerInThePast(ctx);
    await fireSchedule(ctx.db, firing);

    const older = await fireSchedule(ctx.db, {
      ...firing,
      slot: new Date('2027-01-06T19:00:00.000Z'),
    });

    expect(older).toBe(false);
    expect(await lastSlot(ctx)).toBe(slot.toISOString());
    expect(await jobs(ctx)).toHaveLength(1);
  });

  it.each([
    ['cron', { cron: '0 21 * * 0' }],
    ['time zone', { timezone: 'Atlantic/Canary' }],
  ])('should not fire when the %s of the row is another one', async (_field, newer) => {
    // A newer version of the application has registered another timetable.
    await registerInThePast(ctx, { ...weekly, ...newer });

    expect(await fireSchedule(ctx.db, firing)).toBe(false);

    expect(await lastSlot(ctx)).toBe(PAST);
    expect(await jobs(ctx)).toEqual([]);
    expect(await fireSchedule(ctx.db, { ...firing, ...newer })).toBe(true);
  });

  it('should not fire a schedule that does not exist', async () => {
    expect(await fireSchedule(ctx.db, firing)).toBe(false);
    expect(await jobs(ctx)).toEqual([]);
  });

  describe('with the slot computed from the row', () => {
    it('should fire once for all the slots missed while the application was down', async () => {
      // A worker fires with the cron it holds in memory, never with the one in the row.
      const held = { ...weekly, cron: '* * * * *' };
      await registerSchedule(ctx.db, held);
      await ctx.adminPool.query(`UPDATE queue.schedules SET last_slot = now() - interval '3 days'`);
      const poll = async () => {
        const [row] = await readSchedules(ctx.db, [weekly.name]);
        if (!row) return null;
        const due = latestSlot(held.cron, held.timezone, row.lastSlot, row.now);
        return due && (await fireSchedule(ctx.db, { ...held, slot: due })) ? due : null;
      };

      const first = await poll();

      expect(first).not.toBeNull();
      expect((await jobs(ctx)).map((job) => job.slot)).toEqual([first]);
      const [row] = await readSchedules(ctx.db, [weekly.name]);
      expect(row?.lastSlot).toEqual(first);
    });

    it('should have nothing to fire right after the schedule is registered', async () => {
      await registerSchedule(ctx.db, weekly);

      const [row] = await readSchedules(ctx.db, [weekly.name]);

      expect(row && latestSlot(row.cron, row.timezone, row.lastSlot, row.now)).toBeNull();
    });
  });
});
