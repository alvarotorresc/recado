/**
 * Scheduled times of a five field cron expression in a time zone.
 *
 * croner only answers which wall clock times match the expression: it is always asked in
 * UTC, where no clock ever changes, and its timer is never used. Which instants a wall
 * clock time stands for is decided here, so that daylight saving behaves like this:
 *
 * - A time that does not exist that day (the clock jumps over it) is skipped.
 * - A time that happens twice runs once, the first time, when the expression names fixed
 *   times: single values or lists in both the minute and the hour fields.
 * - With a wildcard, range or step in the minute or hour field the expression describes a
 *   rhythm ("every five minutes", "every hour"), which goes on through the repeated hour.
 */
import { Cron } from 'croner';
import { ConfigurationError } from './errors.js';

const DAY_MS = 86_400_000;
const RHYTHM = /[*?/-]/;

function parseCron(cron: string): { wallTimes: Cron; rhythm: boolean } {
  const fields = cron.trim().split(/\s+/);
  // croner also accepts seconds, a year, nicknames and dates ("... 10:00 GMT"): none of
  // them is a five field expression.
  if (fields.length !== 5 || cron.includes(':')) {
    throw new ConfigurationError(
      `Invalid cron expression "${cron}": expected five fields ` +
        '(minute, hour, day of month, month, day of week).',
    );
  }
  let wallTimes: Cron;
  try {
    wallTimes = new Cron(cron, { utcOffset: 0 });
  } catch (error) {
    throw new ConfigurationError(`Invalid cron expression "${cron}".`, { cause: error });
  }
  const [minute = '', hour = ''] = fields;
  return { wallTimes, rhythm: RHYTHM.test(minute) || RHYTHM.test(hour) };
}

/**
 * The clock of a time zone. A "wall time" is what that clock shows, written as if it were
 * UTC milliseconds.
 */
function zoneClock(timezone: string) {
  let format: Intl.DateTimeFormat;
  try {
    // An undefined zone would silently mean the zone of the server.
    if (!timezone) throw new RangeError('No time zone given');
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
  } catch (error) {
    throw new ConfigurationError(`Invalid time zone "${timezone}".`, { cause: error });
  }

  /** How far ahead of UTC the clock is at that instant. */
  const offsetAt = (instant: number): number => {
    const parts: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
    for (const { type, value } of format.formatToParts(instant)) {
      parts[type] = Number(value);
    }
    const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = parts;
    const wall = Date.UTC(year, month - 1, day, hour, minute, second);
    return wall - Math.floor(instant / 1000) * 1000;
  };

  /**
   * The instants at which the clock shows a wall time, earliest first: none when it jumps
   * over it, two when it goes back over it. Assumes at most one change within a day.
   */
  const instantsOf = (wall: number): number[] => {
    const offsets = new Set([offsetAt(wall - DAY_MS), offsetAt(wall + DAY_MS)]);
    return [...offsets]
      .filter((offset) => offsetAt(wall - offset) === offset)
      .map((offset) => wall - offset)
      .sort((a, b) => a - b);
  };

  return { offsetAt, instantsOf };
}

export function assertSchedule(cron: string, timezone: string): void {
  const { wallTimes } = parseCron(cron);
  if (wallTimes.nextRun(new Date(0)) === null) {
    throw new ConfigurationError(`Invalid cron expression "${cron}": it never matches a date.`);
  }
  zoneClock(timezone);
}

/** The last scheduled time in (after, now], or null when there is none. */
export function latestSlot(cron: string, timezone: string, after: Date, now: Date): Date | null {
  const { wallTimes, rhythm } = parseCron(cron);
  const { offsetAt, instantsOf } = zoneClock(timezone);
  const from = after.getTime();
  const to = now.getTime();

  const offsetNow = offsetAt(to);
  // Wall times outside this range cannot stand for an instant inside (after, now]. The day
  // of slack covers a clock change next to either end.
  const lowest = from + Math.min(offsetAt(from), offsetAt(from + DAY_MS));
  let cursor = to + Math.max(offsetNow, offsetAt(to - DAY_MS)) + 1;
  let latest: number | null = null;

  // Walks the matching wall times backwards. Where the clock went back, an earlier wall
  // time can stand for a later instant, so the first hit is not necessarily the answer.
  for (;;) {
    const wall = wallTimes.previousRuns(1, new Date(cursor))[0]?.getTime();
    if (wall === undefined || wall <= lowest) break;
    if (latest !== null && wall <= latest + Math.min(offsetAt(latest), offsetNow)) break;

    const instants = instantsOf(wall);
    for (const instant of rhythm ? instants : instants.slice(0, 1)) {
      if (instant > from && instant <= to && (latest === null || instant > latest)) {
        latest = instant;
      }
    }
    cursor = wall;
  }

  return latest === null ? null : new Date(latest);
}
