// Free of test-runner imports, so child processes can use it too.

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** What was being waited for, shown when the wait times out. */
  message?: string;
}

/**
 * Polls until `condition` returns a truthy value and resolves with it. An error thrown by
 * the condition counts as "not yet" (useful while the database is down) and is reported as
 * the cause if the wait times out. Use this instead of fixed sleeps.
 */
export async function waitFor<T>(
  condition: () => T | Promise<T>,
  { timeoutMs = 30_000, intervalMs = 20, message = 'condition' }: WaitOptions = {},
): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await condition();
      if (value) {
        return value;
      }
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    if (performance.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${message}`, {
        cause: lastError,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
