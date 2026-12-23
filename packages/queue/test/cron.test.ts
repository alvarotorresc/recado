import { afterEach, describe, expect, it } from 'vitest';
import { assertSchedule, latestSlot } from '../src/cron.js';
import { ConfigurationError } from '../src/errors.js';

const MADRID = 'Europe/Madrid';
const MINUTE = 60_000;

// Europe/Madrid jumps from 02:00 to 03:00 on 2027-03-28 and goes back from 03:00 to 02:00 on
// 2027-10-31. These are the local midnights around both days.
const SPRING_DAY = ['2027-03-27T23:00:00Z', '2027-03-28T22:00:00Z'] as const;
const AUTUMN_DAY = ['2027-10-30T22:00:00Z', '2027-10-31T23:00:00Z'] as const;

const slot = (cron: string, after: string, now: string, timezone = MADRID) =>
  latestSlot(cron, timezone, new Date(after), new Date(now))?.toISOString() ?? null;

/** What a worker polling every minute would fire in [start, end). */
const fired = (cron: string, [start, end]: readonly [string, string], timezone = MADRID) => {
  const slots: string[] = [];
  let last = new Date(Date.parse(start) - 1);
  for (let now = Date.parse(start); now < Date.parse(end); now += MINUTE) {
    const next = latestSlot(cron, timezone, last, new Date(now));
    if (next) {
      slots.push(next.toISOString());
      last = next;
    }
  }
  return slots;
};

describe('latestSlot', () => {
  it('should return the slot in the time zone of the schedule', () => {
    expect(slot('0 20 * * *', '2027-01-09T00:00:00Z', '2027-01-09T23:00:00Z')).toBe(
      '2027-01-09T19:00:00.000Z',
    );
  });

  it('should include a slot at now and exclude one at after', () => {
    expect(slot('0 10 * * *', '2027-01-09T00:00:00Z', '2027-01-09T09:00:00Z')).toBe(
      '2027-01-09T09:00:00.000Z',
    );
    expect(slot('0 10 * * *', '2027-01-09T09:00:00Z', '2027-01-09T20:00:00Z')).toBeNull();
    expect(slot('0 10 * * *', '2027-01-09T00:00:00Z', '2027-01-09T08:59:59.999Z')).toBeNull();
    expect(slot('0 10 * * *', '2027-01-09T08:59:59.999Z', '2027-01-09T09:00:00Z')).toBe(
      '2027-01-09T09:00:00.000Z',
    );
  });

  it('should return only the last one when several slots were missed', () => {
    expect(slot('0 10 * * *', '2027-01-01T00:00:00Z', '2027-01-09T12:00:00Z')).toBe(
      '2027-01-09T09:00:00.000Z',
    );
  });

  it('should return null when now is not later than after', () => {
    expect(slot('* * * * *', '2027-01-09T12:00:00Z', '2027-01-09T12:00:00Z')).toBeNull();
    expect(slot('* * * * *', '2027-01-09T12:00:00Z', '2027-01-09T11:00:00Z')).toBeNull();
  });

  it('should find a rare slot when it is years behind', () => {
    expect(slot('0 12 29 2 *', '2020-01-01T00:00:00Z', '2027-01-01T00:00:00Z')).toBe(
      '2024-02-29T11:00:00.000Z',
    );
  });

  it.each([
    ['30 2 * * *', '2027-03-27T12:00:00Z', '2027-03-28T12:00:00Z'],
    ['30 2,14 * * *', '2027-03-28T00:00:00Z', '2027-03-28T11:00:00Z'],
  ])('should skip a fixed time that does not exist that day (%s)', (cron, after, now) => {
    expect(slot(cron, after, now)).toBeNull();
  });

  it('should not move a skipped time to the end of the gap', () => {
    expect(fired('30 2 * * *', SPRING_DAY)).toEqual([]);
  });

  it('should run a fixed time once, the first time, when the clock goes back over it', () => {
    expect(fired('30 2 * * *', AUTUMN_DAY)).toEqual(['2027-10-31T00:30:00.000Z']);
    expect(slot('30 2 * * *', '2027-10-31T00:30:00Z', '2027-10-31T12:00:00Z')).toBeNull();
    expect(slot('30 2 * * *', '2027-10-30T12:00:00Z', '2027-10-31T01:45:00Z')).toBe(
      '2027-10-31T00:30:00.000Z',
    );
  });

  it('should treat a list of times as fixed times', () => {
    expect(fired('30 2,14 * * *', AUTUMN_DAY)).toEqual([
      '2027-10-31T00:30:00.000Z',
      '2027-10-31T13:30:00.000Z',
    ]);
    expect(fired('15,45 2 * * *', AUTUMN_DAY)).toEqual([
      '2027-10-31T00:15:00.000Z',
      '2027-10-31T00:45:00.000Z',
    ]);
  });

  it.each([
    ['*/5 * * * *', AUTUMN_DAY, 300],
    ['*/5 * * * *', SPRING_DAY, 276],
    ['0 * * * *', AUTUMN_DAY, 25],
    ['0 * * * *', SPRING_DAY, 23],
  ] as const)('should keep the real rhythm of %s (%j)', (cron, day, times) => {
    const slots = fired(cron, day);

    expect(slots).toHaveLength(times);
    const step = (Date.parse(day[1]) - Date.parse(day[0])) / times;
    expect(slots).toEqual(
      slots.map((_, index) => new Date(Date.parse(day[0]) + index * step).toISOString()),
    );
  });

  it('should keep the rhythm of a range through the repeated hour and the gap', () => {
    expect(fired('0 1-3 * * *', AUTUMN_DAY)).toEqual([
      '2027-10-30T23:00:00.000Z',
      '2027-10-31T00:00:00.000Z',
      '2027-10-31T01:00:00.000Z',
      '2027-10-31T02:00:00.000Z',
    ]);
    expect(fired('0 1-3 * * *', SPRING_DAY)).toEqual([
      '2027-03-28T00:00:00.000Z',
      '2027-03-28T01:00:00.000Z',
    ]);
  });

  it('should keep the rhythm of a step within one hour during the repeated hour', () => {
    expect(fired('*/20 2 * * *', AUTUMN_DAY)).toHaveLength(6);
    expect(fired('*/20 2 * * *', SPRING_DAY)).toHaveLength(0);
  });

  it('should pick the latest instant when an earlier clock time happened later', () => {
    // 02:10 on the second pass: 02:45 (first pass) came before 02:00 (second pass).
    expect(slot('0,45 * * * *', '2027-10-30T12:00:00Z', '2027-10-31T01:10:00Z')).toBe(
      '2027-10-31T01:00:00.000Z',
    );
  });

  it('should find a slot whose clock time is ahead of the clock after it went back', () => {
    // It is 02:05 again; 02:55 already happened, before the change.
    expect(slot('55 2 * * *', '2027-10-30T12:00:00Z', '2027-10-31T01:05:00Z')).toBe(
      '2027-10-31T00:55:00.000Z',
    );
  });

  it.each([
    // The Sunday before and the Sunday of each change, both at 20:00 local time.
    ['2027-03-21T23:00:00Z', '2027-03-21T19:00:00.000Z'],
    ['2027-03-28T23:00:00Z', '2027-03-28T18:00:00.000Z'],
    ['2027-10-24T23:00:00Z', '2027-10-24T18:00:00.000Z'],
    ['2027-10-31T23:00:00Z', '2027-10-31T19:00:00.000Z'],
  ])('should keep the local hour of a weekly schedule (%s)', (now, expected) => {
    expect(slot('0 20 * * 0', '2027-01-01T00:00:00Z', now)).toBe(expected);
  });

  it('should handle a clock that changes by half an hour', () => {
    // Lord Howe goes back from 02:00 to 01:30 on 2027-04-04.
    const day = ['2027-04-03T13:00:00Z', '2027-04-04T13:30:00Z'] as const;

    expect(fired('45 1 * * *', day, 'Australia/Lord_Howe')).toEqual(['2027-04-03T14:45:00.000Z']);
    expect(fired('*/15 * * * *', day, 'Australia/Lord_Howe')).toHaveLength(98);
  });

  it('should take less than 50 ms when a schedule of every minute is a year behind', () => {
    const after = new Date('2026-06-01T00:00:00Z');
    const now = new Date('2027-06-01T00:00:30Z');

    const start = performance.now();
    const result = latestSlot('* * * * *', MADRID, after, now);
    const elapsed = performance.now() - start;

    expect(result?.toISOString()).toBe('2027-06-01T00:00:00.000Z');
    expect(elapsed).toBeLessThan(50);
  });

  describe('on a server with another time zone', () => {
    const original = process.env.TZ;

    afterEach(() => {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    });

    it.each(['UTC', 'Europe/Madrid', 'America/New_York', 'Pacific/Auckland'])(
      'should return the same slot when the server is in %s',
      (serverZone) => {
        process.env.TZ = serverZone;

        expect(slot('30 2 * * *', '2027-10-30T12:00:00Z', '2027-10-31T12:00:00Z')).toBe(
          '2027-10-31T00:30:00.000Z',
        );
        expect(slot('0 2 14 3 *', '2027-01-01T00:00:00Z', '2027-06-01T00:00:00Z')).toBe(
          '2027-03-14T01:00:00.000Z',
        );
      },
    );
  });

  it('should reject an invalid schedule', () => {
    const now = new Date();

    expect(() => latestSlot('nope', MADRID, now, now)).toThrow(ConfigurationError);
    expect(() => latestSlot('* * * * *', 'Mars/Olympus', now, now)).toThrow(ConfigurationError);
  });
});

describe('assertSchedule', () => {
  it.each([
    '* * * * *',
    '*/5 * * * *',
    '0 20 * * 0',
    '30 2,14 1-15 JAN-MAR MON-FRI',
    '0 0 L * *',
    '0 0 29 2 *',
    ' 0  9 * * 1#2 ',
  ])('should accept "%s"', (cron) => {
    expect(() => assertSchedule(cron, MADRID)).not.toThrow();
  });

  it.each([
    ['empty', ''],
    ['four fields', '* * * *'],
    ['seconds', '*/10 * * * * *'],
    ['seconds and year', '0 0 0 1 1 * 2030'],
    ['a nickname', '@daily'],
    ['a date', '2027-01-01T00:00:00'],
    ['a date of five words', 'Jan 1 2027 10:00 GMT'],
    ['a minute out of range', '61 * * * *'],
    ['a step of zero', '*/0 * * * *'],
    ['text', 'every day at ten am'],
    ['a date that never comes', '0 0 31 2 *'],
  ])('should reject the cron expression when it is %s', (_case, cron) => {
    expect(() => assertSchedule(cron, MADRID)).toThrow(ConfigurationError);
  });

  it.each(['UTC', 'Europe/Madrid', 'America/Argentina/Buenos_Aires'])(
    'should accept the time zone %s',
    (timezone) => {
      expect(() => assertSchedule('0 0 * * *', timezone)).not.toThrow();
    },
  );

  it.each(['', 'Mars/Olympus', 'Madrid', undefined])(
    'should reject the time zone "%s"',
    (timezone) => {
      expect(() => assertSchedule('0 0 * * *', timezone as string)).toThrow(ConfigurationError);
    },
  );
});
