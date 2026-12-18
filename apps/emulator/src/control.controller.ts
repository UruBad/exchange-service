import { Controller, Get, Inject, Query } from '@nestjs/common';
import type { Pool } from 'pg';
import { DB_POOL } from './db/health.js';

/** What really happened, for tests and the demonstration. No login: the port is on localhost. */
@Controller('control')
export class ControlController {
  constructor(@Inject(DB_POOL) private readonly db: Pool) {}

  @Get('executions')
  async executions(@Query('reference') reference?: unknown) {
    const filter = reference === undefined ? null : String(reference);
    if (filter?.includes('\0')) return []; // cannot be stored, so there are none
    const { rows } = await this.db.query(
      `SELECT reference, operation_id, executed_at FROM executions
       WHERE $1::text IS NULL OR reference = $1 ORDER BY id`,
      [filter],
    );
    return rows;
  }

  @Get('operations')
  async operations() {
    const { rows } = await this.db.query(
      `SELECT operation_id, reference, payload, status, version, result, error, post_count,
              created_at, updated_at
       FROM operations ORDER BY created_at, operation_id`,
    );
    return rows;
  }
}
