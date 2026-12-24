import type { Logger } from 'recado';

/** One JSON object per line. Callers pass identifiers and codes, never texts or addresses. */
export function createLogger(write: (line: string) => void): Logger {
  const at =
    (level: string) =>
    (message: string, context: Record<string, unknown> = {}) => {
      write(
        JSON.stringify(
          { time: new Date().toISOString(), level, message, ...context },
          (_, value) => (value instanceof Error ? describe(value) : (value as unknown)),
        ),
      );
    };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

function describe(error: Error): Record<string, unknown> {
  const { code } = error as { code?: unknown };
  return { name: error.name, message: error.message, ...(code === undefined ? {} : { code }) };
}
