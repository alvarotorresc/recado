import type { Logger } from './types.js';

/** A logger that throws, rejects or is missing must not disturb the queue. */
export function harmless(logger: Logger | undefined): Logger {
  const through = (level: keyof Logger) => (message: string, context?: Record<string, unknown>) => {
    try {
      const result: unknown = logger?.[level](message, context);
      if (result instanceof Promise) result.catch(() => {});
    } catch {
      // There is nowhere left to report it.
    }
  };
  return { info: through('info'), warn: through('warn'), error: through('error') };
}
