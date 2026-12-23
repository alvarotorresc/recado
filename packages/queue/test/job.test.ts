import { describe, expect, expectTypeOf, it } from 'vitest';
import { enqueue } from '../src/enqueue.js';
import { ConfigurationError } from '../src/errors.js';
import type { SqlExecutor } from '../src/executor.js';
import { defineJob } from '../src/job.js';

describe('defineJob', () => {
  it('should apply the default options when none are given', () => {
    const job = defineJob('notice.send');

    expect(job.name).toBe('notice.send');
    expect(job.options).toEqual({
      maxAttempts: 10,
      retryBaseSeconds: 10,
      retryCapSeconds: 3600,
      timeoutSeconds: 300,
    });
  });

  it('should keep the defaults of the options that are not overridden', () => {
    const job = defineJob('charge', { maxAttempts: 1, timeoutSeconds: 0.5 });

    expect(job.options).toEqual({
      maxAttempts: 1,
      retryBaseSeconds: 10,
      retryCapSeconds: 3600,
      timeoutSeconds: 0.5,
    });
  });

  it('should reject an empty name when defining a job', () => {
    expect(() => defineJob('')).toThrow(ConfigurationError);
  });

  it.each([
    { maxAttempts: 0 },
    { maxAttempts: 1.5 },
    { retryBaseSeconds: -1 },
    { retryCapSeconds: Number.POSITIVE_INFINITY },
    { retryBaseSeconds: Number.NaN },
    // Added to a date, it would be beyond any timestamp of Postgres.
    { retryCapSeconds: 1e14 },
    { timeoutSeconds: 0 },
    { timeoutSeconds: Number.NaN },
    { timeoutSeconds: 3_000_000 },
  ])('should reject the options when they are %o', (options) => {
    expect(() => defineJob('job', options)).toThrow(ConfigurationError);
  });

  it('should type the payload of enqueue after the definition', () => {
    const job = defineJob<{ noticeId: string; urgent?: boolean }>('notice.send');
    const db = {} as SqlExecutor;

    // Never called: these lines only have to satisfy (or fail) the type checker.
    const typeChecks = () => {
      void enqueue(db, job, { noticeId: 'a' });
      void enqueue(db, job, { noticeId: 'a', urgent: true });
      // @ts-expect-error wrong type
      void enqueue(db, job, { noticeId: 1 });
      // @ts-expect-error missing property
      void enqueue(db, job, {});
      // @ts-expect-error unknown property
      void enqueue(db, job, { noticeId: 'a', extra: true });
    };

    expectTypeOf(typeChecks).toBeFunction();
  });
});
