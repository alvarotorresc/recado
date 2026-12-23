import { describe, expect, expectTypeOf, it } from 'vitest';
import * as recado from '../src/index.js';

describe('public interface', () => {
  it('should export exactly what applications use', () => {
    expect(Object.keys(recado).sort()).toEqual([
      'ConfigurationError',
      'InstallationError',
      'JobAbortedError',
      'PermanentError',
      'QueueError',
      'SCHEMA_VERSION',
      'checkInstallation',
      'createWorker',
      'defineJob',
      'enqueue',
      'fromPg',
      'getJob',
      'migrationSql',
      'retryJob',
      'stats',
    ]);
  });

  it('should type the payload of a handler and of a schedule from the job definition', () => {
    const job = recado.defineJob<{ id: string }>('a');
    const check = (worker: recado.Worker) => {
      worker.handle(job, async ({ payload }: recado.JobContext<{ id: string }>) => {
        expectTypeOf(payload).toEqualTypeOf<{ id: string }>();
      });
      // @ts-expect-error the payload does not match the definition
      worker.schedule('b', '0 0 * * *', { timezone: 'UTC' }, job, { id: 1 });
      // @ts-expect-error the job needs a payload, so it cannot be left out
      worker.schedule('c', '0 0 * * *', { timezone: 'UTC' }, job);
      worker.schedule('d', '0 0 * * *', { timezone: 'UTC' }, recado.defineJob('d'));
      const optional = recado.defineJob<{ id?: string }>('e');
      worker.schedule('e', '0 0 * * *', { timezone: 'UTC' }, optional);
    };

    expectTypeOf(check).toBeFunction();
  });
});
