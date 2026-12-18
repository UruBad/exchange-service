import { Module } from '@nestjs/common';
import { CONFIG, type Config, loadConfig } from './config.js';
import { DB_POOL, HealthController, PoolShutdown } from './db/health.js';
import { createPool } from './db/pool.js';

@Module({
  controllers: [HealthController],
  providers: [
    { provide: CONFIG, useFactory: (): Config => loadConfig() },
    { provide: DB_POOL, useFactory: () => createPool(loadConfig().databaseUrl) },
    PoolShutdown,
  ],
})
export class AppModule {}
