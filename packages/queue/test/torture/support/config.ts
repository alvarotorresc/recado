// What a test tells a child process to be.
import type { WorkerOptions } from '../../../src/index.js';
import type { JsonObject } from '../../../src/index.js';

interface Common {
  connectionString: string;
  /** Unique name of the process, written next to every execution. */
  proc: string;
  /** Picks the plan of the handlers that behave differently from process to process. */
  tag: string;
}

export interface WorkerConfig extends Common {
  role: 'worker';
  /** Names of the jobs it handles. */
  handle: string[];
  options: Pick<
    WorkerOptions,
    | 'concurrency'
    | 'pollIntervalMs'
    | 'leaseSeconds'
    | 'maintenanceIntervalMs'
    | 'shutdownTimeoutMs'
    | 'shutdownGraceMs'
  >;
  poolMax: number;
  schedules?: {
    name: string;
    cron: string;
    timezone: string;
    job: string;
    payload: JsonObject;
  }[];
  formatError?: 'message-only';
  /** `forced` calls `process.exit` once stopped; `natural` waits for the process to end. */
  exit: 'forced' | 'natural';
}

export interface EnqueuerConfig extends Common {
  role: 'enqueuer';
  isolation: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
  connections: number;
  transactions: number;
  keys: number;
  seed: number;
}

export type ChildConfig = WorkerConfig | EnqueuerConfig;
