// The job definitions shared by the tests, which enqueue, and the child processes, which run.
import { defineJob, type JobDefinition, type JsonObject } from '../../../src/index.js';

/** Retries quickly and, for all practical purposes, for ever. */
export const work = defineJob('torture.work', {
  maxAttempts: 50,
  retryBaseSeconds: 0.2,
  retryCapSeconds: 1,
});

/** Never to be run twice. */
export const once = defineJob('torture.once', { maxAttempts: 1 });

export const four = defineJob('torture.four', {
  maxAttempts: 4,
  retryBaseSeconds: 0.5,
  retryCapSeconds: 60,
});

export const DEFINITIONS: Record<string, JobDefinition<JsonObject>> = Object.fromEntries(
  [work, once, four].map((job) => [job.name, job]),
);

/**
 * What a handler does, taken from the payload of its job: `on[tag]` replaces the plan in the
 * processes with that tag, and `later` replaces it from the second attempt on.
 */
export type Plan = {
  /** How long it works. */
  ms?: number;
  /** Keeps working when told to stop. */
  ignore?: boolean;
  /** Returns without waiting for the witness to be written, so that the result is sent at once. */
  hasty?: boolean;
  end?: 'done' | 'throw' | 'throw-string' | 'permanent' | 'permanent-first';
  later?: Plan;
  on?: Record<string, Plan>;
};

export function planFor(payload: Plan, tag: string, attempt: number): Plan {
  const plan = payload.on?.[tag] ?? payload;
  return attempt > 1 && plan.later ? plan.later : plan;
}

export const payloadOf = (plan: Plan & { [key: string]: unknown }) => plan as JsonObject;
