import { describe, expect, it } from 'vitest';
import { retryDelaySeconds } from '../src/backoff.js';

const policy = { baseSeconds: 10, capSeconds: 3600 };
const lowest = () => 0;
const highest = () => 1 - Number.EPSILON;

const total = (attempts: number, random: () => number) =>
  Array.from({ length: attempts }, (_, index) =>
    retryDelaySeconds(index + 1, policy, random),
  ).reduce((sum, delay) => sum + delay, 0);

describe('retryDelaySeconds', () => {
  it('should double the base on each attempt', () => {
    const delays = [1, 2, 3, 4].map((attempt) => retryDelaySeconds(attempt, policy, highest));

    delays.forEach((delay, index) => expect(delay).toBeCloseTo(10 * 2 ** index));
  });

  it('should add up to between 43 and 85 minutes over the nine retries of ten attempts', () => {
    expect(total(9, lowest)).toBe(2555);
    expect(total(9, highest)).toBeCloseTo(5110);
  });

  it('should stay between half and the whole delay when the factor is random', () => {
    for (let index = 0; index < 1000; index += 1) {
      const delay = retryDelaySeconds(3, policy);

      expect(delay).toBeGreaterThanOrEqual(20);
      expect(delay).toBeLessThanOrEqual(40);
    }
  });

  it('should spread the delays when no random source is given', () => {
    const delays = new Set(Array.from({ length: 20 }, () => retryDelaySeconds(3, policy)));

    expect(delays.size).toBeGreaterThan(1);
  });

  it.each([10, 11, 100, 5000, Number.MAX_SAFE_INTEGER])(
    'should not exceed the cap on attempt %d',
    (attempt) => {
      expect(retryDelaySeconds(attempt, policy, highest)).toBeCloseTo(3600);
      expect(retryDelaySeconds(attempt, policy, lowest)).toBe(1800);
    },
  );

  it('should stay at zero when the base is zero, however high the attempt', () => {
    expect(retryDelaySeconds(5000, { baseSeconds: 0, capSeconds: 3600 }, highest)).toBe(0);
  });
});
