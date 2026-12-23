import type { JsonObject } from './job.js';

export interface Logger {
  info: (message: string, context?: Record<string, unknown>) => void;
  warn: (message: string, context?: Record<string, unknown>) => void;
  error: (message: string, context?: Record<string, unknown>) => void;
}

export type JobState = 'pending' | 'running' | 'completed' | 'failed';

/** A job this worker has just taken, together with the token that proves it holds it. */
export interface ClaimedJob {
  id: string;
  name: string;
  payload: JsonObject;
  attempts: number;
  maxAttempts: number;
  lockToken: string;
  runAt: Date;
  createdAt: Date;
  /** Scheduled time the job belongs to, or null when it does not come from a schedule. */
  slot: Date | null;
}

export interface JobRef {
  id: string;
  lockToken: string;
}

export interface JobRecord {
  id: string;
  name: string;
  payload: JsonObject;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  runAt: Date;
  lastError: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  slot: Date | null;
}
