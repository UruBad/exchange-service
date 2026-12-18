import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { CONFIG, type Config } from '../config.js';
import { DB_POOL } from '../db/health.js';
import { ExternalClient } from '../exchange/external-client.js';
import { repeat } from '../repeat.js';
import { runReconciliation } from './reconcile.js';
import { runWaits } from './runs.js';

/** Picks up the runs that operators ask for and starts those of the schedule. */
@Injectable()
export class ReconcileLoop implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly stopping = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.schedulesEnabled) return;
    const { emulatorUrl: url, emulatorToken: token, delivery, reconcile } = this.config;
    const { signal } = this.stopping;
    const deps = {
      pool: this.pool,
      client: new ExternalClient({ url, token, timeoutMs: delivery.sendTimeoutMs }),
      reconcile,
      signal,
    };
    const schedule = { everyMs: reconcile.intervalMs, since: new Date() };
    const actor = { kind: 'system', name: 'reconciler' } as const;
    const step = async () => {
      if (await runWaits(this.pool, schedule)) await runReconciliation(deps, { actor, schedule });
      return reconcile.pollMs;
    };
    this.loop = repeat('reconciliation step', step, {
      signal,
      errorPauseMs: delivery.errorPauseMs,
    });
  }

  /** A run on its way stops after the current operation and is recorded as failed. */
  async beforeApplicationShutdown() {
    this.stopping.abort();
    await this.loop;
  }
}
