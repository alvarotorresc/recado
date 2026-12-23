/**
 * Seconds to wait before the next attempt, after `attempt` (starting at 1) has failed: the
 * base doubles each time up to the cap, then loses up to half of it at random so that jobs
 * that failed together do not all come back together.
 */
export function retryDelaySeconds(
  attempt: number,
  policy: { baseSeconds: number; capSeconds: number },
  random: () => number = Math.random,
): number {
  // 2 ** 1023 is the largest power of two that is not Infinity (and Infinity * 0 is NaN).
  const growth = 2 ** Math.min(attempt - 1, 1023);
  const delay = Math.min(policy.capSeconds, policy.baseSeconds * growth);
  return delay * (0.5 + random() / 2);
}
