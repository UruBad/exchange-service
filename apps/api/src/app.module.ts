import { Module } from '@nestjs/common';
import { authControllers, authProviders } from './auth/auth.module.js';
import { CONFIG, type Config, loadConfig } from './config.js';
import { DB_POOL, HealthController, PoolShutdown } from './db/health.js';
import { createPool } from './db/pool.js';
import { DeliveryLoop } from './exchange/delivery-loop.js';
import { EventsController } from './exchange/events.controller.js';
import { operatorControllers, operatorProviders } from './operator/operator.module.js';
import { ReconcileController } from './reconcile/reconcile.controller.js';
import { ReconcileLoop } from './reconcile/scheduler.js';
import { taskControllers, taskProviders } from './tasks/tasks.module.js';

const providers = [
  { provide: CONFIG, useFactory: (): Config => loadConfig() },
  { provide: DB_POOL, useFactory: () => createPool(loadConfig().databaseUrl) },
  PoolShutdown,
  ...authProviders,
];

/** HTTP process. */
@Module({
  controllers: [
    HealthController,
    ...authControllers,
    ...taskControllers,
    ...operatorControllers,
    ReconcileController,
    EventsController,
  ],
  providers: [...providers, ...taskProviders, ...operatorProviders],
})
export class AppModule {}

/** Worker process: delivery and reconciliation; HTTP only for health checks. */
@Module({ controllers: [HealthController], providers: [...providers, DeliveryLoop, ReconcileLoop] })
export class WorkerModule {}
