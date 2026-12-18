import { setMaxListeners } from 'node:events';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { CONFIG, type Config } from '../config.js';
import { DB_POOL } from '../db/health.js';
import { repeat } from '../repeat.js';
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
    const until = { signal: this.stopping.signal, errorPauseMs: delivery.errorPauseMs };
    this.lanes = Array.from({ length: delivery.parallel }, () =>
      repeat('delivery step', send, until),
    );
    this.lanes.push(repeat('attempt sweep', sweep, until));
  }

  /** Starts nothing new and waits for the answers on the way, at most for the send timeout. */
  async beforeApplicationShutdown() {
    if (this.lanes.length === 0) return;
    console.log(JSON.stringify({ level: 'info', msg: 'delivery loop stopping' }));
    this.stopping.abort();
    await Promise.all(this.lanes);
  }
}
