import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Repeats `step`, which returns the pause before the next one in milliseconds, until `signal`.
 * A failure is usually the database being away: the process stays alive and tries again.
 */
export async function repeat(
  name: string,
  step: () => Promise<number>,
  { signal, errorPauseMs }: { signal: AbortSignal; errorPauseMs: number },
): Promise<void> {
  while (!signal.aborted) {
    let pause = 0;
    try {
      pause = await step();
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: `${name} failed`, error: String(err) }));
      pause = errorPauseMs;
    }
    if (pause > 0) await sleep(pause, undefined, { signal }).catch(() => {});
  }
}
