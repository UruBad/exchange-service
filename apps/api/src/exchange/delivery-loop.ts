import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { CONFIG, type Config } from '../config.js';
import { DB_POOL } from '../db/health.js';
import { abandonLostAttempts, deliverOnce } from './deliver.js';
import { ExternalClient } from './external-client.js';

/**
 * Runs deliverOnce in parallel lanes, and the sweep of lost attempts beside them.
 * All state is in the database; the loop holds none.
 */
@Injectable()
export class DeliveryLoop implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly stopping = new AbortController();
  private lanes: Promise<void>[] = [];

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.schedulesEnabled) return;
    const { emulatorUrl: url, emulatorToken: token, delivery } = this.config;
    const client = new ExternalClient({ url, token, timeoutMs: delivery.sendTimeoutMs });
    const send = async () =>
      (await deliverOnce({ pool: this.pool, client, delivery })) === 'idle' ? delivery.pollMs : 0;
    const sweep = async () => {
      await abandonLostAttempts({ pool: this.pool, delivery });
      return delivery.leaseMs;
    };
    setMaxListeners(0, this.stopping.signal); // one for every sleeping lane
    this.lanes = Array.from({ length: delivery.parallel }, () => this.run('delivery step', send));
    this.lanes.push(this.run('attempt sweep', sweep));
  }

  /** Starts nothing new and waits for the answers on the way, at most for the send timeout. */
  async beforeApplicationShutdown() {
    if (this.lanes.length === 0) return;
    console.log(JSON.stringify({ level: 'info', msg: 'delivery loop stopping' }));
    this.stopping.abort();
    await Promise.all(this.lanes);
  }

  /** Repeats `step`, which returns the pause before the next one in milliseconds. */
  private async run(name: string, step: () => Promise<number>) {
    const { signal } = this.stopping;
    while (!signal.aborted) {
      let pause = 0;
      try {
        pause = await step();
      } catch (err) {
        // usually the database is away: keep the process alive and try again
        console.error(
          JSON.stringify({ level: 'error', msg: `${name} failed`, error: String(err) }),
        );
        pause = this.config.delivery.errorPauseMs;
      }
      if (pause > 0) await sleep(pause, undefined, { signal }).catch(() => {});
    }
  }
}
