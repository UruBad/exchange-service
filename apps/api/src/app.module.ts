import { Module } from '@nestjs/common';
import { authControllers, authProviders } from './auth/auth.module.js';
import { CONFIG, type Config, loadConfig } from './config.js';
import { DB_POOL, HealthController, PoolShutdown } from './db/health.js';
import { createPool } from './db/pool.js';
import { taskControllers, taskProviders } from './tasks/tasks.module.js';

const providers = [
  { provide: CONFIG, useFactory: (): Config => loadConfig() },
  { provide: DB_POOL, useFactory: () => createPool(loadConfig().databaseUrl) },
  PoolShutdown,
  ...authProviders,
];

/** HTTP process: later tasks add callbacks and operator routes here. */
@Module({
  controllers: [HealthController, ...authControllers, ...taskControllers],
  providers: [...providers, ...taskProviders],
})
export class AppModule {}

/** Worker process: only health checks for now; the delivery loop arrives in a later task. */
@Module({ controllers: [HealthController], providers })
export class WorkerModule {}
