import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { CONFIG, type Config, loadConfig } from './config.js';
import { ControlController } from './control.controller.js';
import { DB_POOL, HealthController, PoolShutdown } from './db/health.js';
import { createPool } from './db/pool.js';
import { ErrorFilter } from './error.filter.js';
import { EventSender } from './event-sender.js';
import { Executor } from './executor.js';
import { FailureModes } from './failure-modes.js';
import { OperationsController } from './operations.controller.js';
import { OperationsService } from './operations.js';
import { PanelController } from './panel/panel.controller.js';

@Module({
  controllers: [HealthController, OperationsController, ControlController, PanelController],
  providers: [
    { provide: CONFIG, useFactory: (): Config => loadConfig() },
    { provide: DB_POOL, useFactory: () => createPool(loadConfig().databaseUrl) },
    { provide: APP_FILTER, useClass: ErrorFilter },
    PoolShutdown,
    OperationsService,
    FailureModes,
    Executor,
    EventSender,
  ],
})
export class AppModule {}
