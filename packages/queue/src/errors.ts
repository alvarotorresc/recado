export class QueueError extends Error {
  readonly code: string;

  constructor(message: string, code = 'QUEUE_ERROR', options?: ErrorOptions) {
    super(message, options);
    this.name = 'QueueError';
    this.code = code;
  }
}

/** Throw it from a handler to fail the job at once, without using the remaining attempts. */
export class PermanentError extends QueueError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'PERMANENT', options);
    this.name = 'PermanentError';
  }
}

/** The queue schema is missing, has another version or is not accessible to this role. */
export class InstallationError extends QueueError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'INSTALLATION', options);
    this.name = 'InstallationError';
  }
}

/** Invalid cron expression, time zone or option. */
export class ConfigurationError extends QueueError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'CONFIGURATION', options);
    this.name = 'ConfigurationError';
  }
}
