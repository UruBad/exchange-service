import {
  Body,
  type CanActivate,
  Controller,
  Delete,
  type ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  UnsupportedMediaTypeException,
  UseGuards,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { DB_POOL } from './db/health.js';
import { Executor } from './executor.js';
import { FailureModes } from './failure-modes.js';
import { LocalHost } from './local-host.js';
import { snapshot } from './operations.js';

/** The panel shows this many operations; those executed more than once come first. */
const SHOWN = 50;

/**
 * There is no login, and any page in the same browser can reach localhost. A change therefore has
 * to be JSON, which another page cannot send without asking first, and not from a foreign page.
 */
class LocalChanges implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const { method, headers } = ctx
      .switchToHttp()
      .getRequest<{ method: string; headers: Record<string, string | undefined> }>();
    if (method === 'GET' || method === 'HEAD') return true;
    const type = headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json') {
      throw new UnsupportedMediaTypeException({
        code: 'NOT_JSON',
        message: 'Ожидается Content-Type: application/json',
      });
    }
    // what a browser says about the page that sends the request; LocalHost has checked the host
    if (headers.origin !== undefined && headers.origin !== `http://${headers.host}`) {
      throw new ForbiddenException({
        code: 'FOREIGN_PAGE',
        message: 'Переключать сбои может только панель эмулятора',
      });
    }
    return true;
  }
}

/** What really happened, and the failure modes, for tests and the demonstration. No login: the port is on localhost. */
@UseGuards(LocalHost, LocalChanges)
@Controller('control')
export class ControlController {
  constructor(
    @Inject(DB_POOL) private readonly db: Pool,
    @Inject(FailureModes) private readonly modes: FailureModes,
    @Inject(Executor) private readonly executor: Executor,
  ) {}

  @Get('failure-modes')
  listModes() {
    return this.modes.list();
  }

  @Put('failure-modes/:kind')
  setMode(@Param('kind') kind: string, @Body() body: unknown) {
    return this.modes.set(kind, body);
  }

  @Delete('failure-modes')
  @HttpCode(204)
  turnOffModes() {
    return this.modes.turnOffAll();
  }

  @Post('scenarios/:name')
  @HttpCode(200)
  async startScenario(@Param('name') name: string) {
    await this.modes.start(name);
    return this.modes.list();
  }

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

  /** `garbled_events`: what has become of the events that a failure mode made unreadable. */
  @Get('operations')
  async operations(@Query('reference') reference?: unknown) {
    const filter = reference === undefined ? null : String(reference);
    if (filter?.includes('\0')) return [];
    const { rows } = await this.db.query(
      `SELECT operation_id, reference, payload, status, version, result, error, post_count,
              run_after, created_at, updated_at,
              ARRAY(SELECT e.status FROM outgoing_events e
                    WHERE e.operation_id = o.operation_id AND e.body IS NOT JSON
                    ORDER BY e.version) AS garbled_events
       FROM operations o WHERE $1::text IS NULL OR reference = $1
       ORDER BY created_at, operation_id`,
      [filter],
    );
    return rows;
  }

  @Post('operations/:id/revoke-result')
  @HttpCode(200)
  async revokeResult(@Param('id') id: string) {
    return snapshot(await this.executor.revokeResult(id));
  }

  /** Everything on the panel. Executions are counted by reference: a repeat under another id shows. */
  @Get('overview')
  async overview() {
    const { rows: operations } = await this.db.query(
      `WITH repeated AS (
         SELECT reference FROM executions GROUP BY reference HAVING count(*) > 1)
       SELECT o.operation_id, o.reference, o.payload ->> 'title' AS title, o.status, o.version,
              o.post_count,
              (SELECT count(*)::int FROM executions e WHERE e.reference = o.reference) AS executions
       FROM operations o
       ORDER BY o.reference IN (SELECT reference FROM repeated) DESC, o.created_at DESC,
                o.operation_id
       LIMIT $1`,
      [SHOWN],
    );
    const { rows: totals } = await this.db.query(
      `SELECT (SELECT count(*)::int FROM operations) AS operations,
              COALESCE(sum(n), 0)::int AS executions,
              count(*) FILTER (WHERE n > 1)::int AS violations
       FROM (SELECT count(*) AS n FROM executions GROUP BY reference) by_reference`,
    );
    return { modes: await this.modes.list(), operations, totals: totals[0] };
  }
}
