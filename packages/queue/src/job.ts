import { ConfigurationError } from './errors.js';

export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export interface JobOptions {
  /** Attempts before the job is set aside as failed. 1 means it is never run twice. */
  maxAttempts?: number;
  retryBaseSeconds?: number;
  retryCapSeconds?: number;
  timeoutSeconds?: number;
}

declare const payloadType: unique symbol;

export interface JobDefinition<P extends JsonObject> {
  readonly name: string;
  readonly options: Required<JobOptions>;
  /** Type-only marker that ties the definition to its payload. It never exists at run time. */
  readonly [payloadType]?: P;
}

const DEFAULT_OPTIONS: Required<JobOptions> = {
  maxAttempts: 10,
  retryBaseSeconds: 10,
  retryCapSeconds: 3600,
  timeoutSeconds: 300,
};

const MAX_INTEGER = 2_147_483_647;
// The longest delay a Node.js timer accepts, in seconds.
const MAX_TIMEOUT_SECONDS = 2_147_483;

export function defineJob<P extends JsonObject = JsonObject>(
  name: string,
  options: JobOptions = {},
): JobDefinition<P> {
  if (name === '') {
    throw new ConfigurationError('A job needs a non-empty name.');
  }
  const resolved: Required<JobOptions> = {
    maxAttempts: options.maxAttempts ?? DEFAULT_OPTIONS.maxAttempts,
    retryBaseSeconds: options.retryBaseSeconds ?? DEFAULT_OPTIONS.retryBaseSeconds,
    retryCapSeconds: options.retryCapSeconds ?? DEFAULT_OPTIONS.retryCapSeconds,
    timeoutSeconds: options.timeoutSeconds ?? DEFAULT_OPTIONS.timeoutSeconds,
  };
  const { maxAttempts, retryBaseSeconds, retryCapSeconds, timeoutSeconds } = resolved;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_INTEGER) {
    throw new ConfigurationError(`Job "${name}": maxAttempts must be a positive integer.`);
  }
  for (const [option, value] of Object.entries({ retryBaseSeconds, retryCapSeconds })) {
    if (!(value >= 0 && value <= MAX_INTEGER)) {
      throw new ConfigurationError(
        `Job "${name}": ${option} must be a number of seconds from 0 to ${MAX_INTEGER}.`,
      );
    }
  }
  if (!(timeoutSeconds > 0 && timeoutSeconds <= MAX_TIMEOUT_SECONDS)) {
    throw new ConfigurationError(
      `Job "${name}": timeoutSeconds must be above zero and at most ${MAX_TIMEOUT_SECONDS}.`,
    );
  }

  return Object.freeze({ name, options: Object.freeze(resolved) });
}
