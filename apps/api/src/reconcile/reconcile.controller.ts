import { ConflictException, Controller, Get, HttpCode, Inject, Post, Query } from '@nestjs/common';
import type { Pool } from 'pg';
import { type AuthUser, CurrentUser, Roles } from '../auth/decorators.js';
import { DB_POOL } from '../db/health.js';
import { parseDiscrepanciesQuery } from '../operator/input.js';
import { listDiscrepancies } from '../operator/operations.js';
import { WorkerWatch } from '../operator/worker-watch.js';
import { parsePage } from '../tasks/input.js';
import { listRuns, readMetrics, requestRun } from './runs.js';

@Roles('operator')
@Controller('api/operator')
export class ReconcileController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(WorkerWatch) private readonly worker: WorkerWatch,
  ) {}

  /** The worker starts it within a second or so. */
  @Post('reconciliation/runs')
  @HttpCode(202)
  async start(@CurrentUser() user: AuthUser) {
    const { created, run } = await requestRun(this.pool, user.id);
    if (created) return run;
    throw new ConflictException({
      code: 'ALREADY_RUNNING',
      message: run.status === 'queued' ? 'Сверка уже ждёт запуска' : 'Сверка уже идёт',
      current: run,
    });
  }

  @Get('reconciliation/runs')
  runs(@Query() query: Record<string, unknown>) {
    return listRuns(this.pool, parsePage('runs', query));
  }

  @Get('discrepancies')
  discrepancies(@Query() query: Record<string, unknown>) {
    return listDiscrepancies(this.pool, parseDiscrepanciesQuery(query));
  }

  @Get('metrics')
  async metrics() {
    const metrics = await readMetrics(this.pool);
    return { ...metrics, worker_stalled_since: await this.worker.stalledSince() };
  }
}
