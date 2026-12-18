import { Module } from '@nestjs/common';
import { CONFIG, type Config, loadConfig } from './config.js';
import { DB_POOL, HealthController, PoolShutdown } from './db/health.js';
import { createPool } from './db/pool.js';

const providers = [
  { provide: CONFIG, useFactory: (): Config => loadConfig() },
  { provide: DB_POOL, useFactory: () => createPool(loadConfig().databaseUrl) },
  PoolShutdown,
];

/** HTTP process: later tasks add auth, tasks, callbacks and operator routes here. */
@Module({ controllers: [HealthController], providers })
export class AppModule {}

/** Worker process: only health checks for now; the delivery loop arrives in a later task. */
@Module({ controllers: [HealthController], providers })
export class WorkerModule {}
