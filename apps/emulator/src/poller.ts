/**
 * Calls `step` until it reports that nothing is left to do, then sleeps and looks again.
 * The work itself is in the database; a poller holds nothing that a SIGKILL could lose.
 */
export class Poller {
  private stopping = false;
  private wake = () => {};
  private readonly loop: Promise<void>;

  constructor(name: string, step: () => Promise<boolean>, idleMs = 100) {
    this.loop = this.run(name, step, idleMs);
  }

  async stop() {
    this.stopping = true;
    this.wake();
    await this.loop;
  }

  private async run(name: string, step: () => Promise<boolean>, idleMs: number) {
    while (!this.stopping) {
      let pause = idleMs;
      try {
        if (await step()) continue;
      } catch (err) {
        // usually the database is away: keep the process alive and try again
        logError(`${name} step failed`, err);
        pause = 1000;
      }
      if (this.stopping) return;
      await new Promise<void>((ok) => {
        const timer = setTimeout(ok, pause);
        this.wake = () => {
          clearTimeout(timer);
          ok();
        };
      });
    }
  }
}

export function logError(msg: string, err: unknown, fields: Record<string, unknown> = {}) {
  console.error(JSON.stringify({ level: 'error', msg, ...fields, error: String(err) }));
}
