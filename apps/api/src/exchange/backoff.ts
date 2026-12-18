const JITTER = 0.2;

/**
 * Pause after attempt number `attempt` of a cycle: doubles from the base up to the maximum, then
 * moves by up to 20% either way, so that operations that failed together do not return together.
 * `random` returns a number from 0 to 1, like Math.random.
 */
export function nextDelayMs(
  attempt: number,
  cfg: { retryBaseMs: number; retryMaxMs: number },
  random: () => number,
): number {
  const pause = Math.min(cfg.retryBaseMs * 2 ** (attempt - 1), cfg.retryMaxMs);
  return Math.round(pause * (1 - JITTER + 2 * JITTER * random()));
}
