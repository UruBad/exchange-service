import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  type PipeTransform,
  Post,
  Query,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { type AuthUser, CurrentUser, Roles } from '../auth/decorators.js';
import { DB_POOL } from '../db/health.js';
import { isUuid } from '../validation.js';
import { OperatorActions } from './actions.js';
import {
  parseBatch,
  parseCommand,
  parseOperationsQuery,
  parseQueueQuery,
  parseReasoned,
  parseRelease,
} from './input.js';
import { getCard, getMessage, listOperations } from './operations.js';
import { listQueue } from './queue.js';
import { WorkerWatch } from './worker-watch.js';

const missing = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Запись не найдена' });

/** A malformed id names nothing that exists. */
const ID: PipeTransform<string, string> = {
  transform(id) {
    if (!isUuid(id)) throw missing();
    return id.toLowerCase();
  },
};

@Roles('operator')
@Controller('api/operator')
export class OperatorController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(OperatorActions) private readonly actions: OperatorActions,
    @Inject(WorkerWatch) private readonly worker: WorkerWatch,
  ) {}

  @Get('queue')
  async queue(@Query() query: Record<string, unknown>) {
    const page = await listQueue(this.pool, parseQueueQuery(query));
    return { ...page, worker_stalled_since: await this.worker.stalledSince() };
  }

  @Get('operations')
  operations(@Query() query: Record<string, unknown>) {
    return listOperations(this.pool, parseOperationsQuery(query));
  }

  @Get('operations/:id')
  async operation(@Param('id', ID) id: string) {
    const card = await getCard(this.pool, id);
    if (!card) throw missing();
    return card;
  }

  @Post('operations/retry-batch')
  @HttpCode(200)
  retryBatch(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.actions.retryBatch(user.id, parseBatch(body));
  }

  @Post('operations/:id/retry')
  @HttpCode(200)
  retry(@CurrentUser() user: AuthUser, @Param('id', ID) id: string, @Body() body: unknown) {
    return this.actions.run(user.id, id, 'retry', parseCommand(body));
  }

  /** 502 if the external system gave no usable answer. */
  @Post('operations/:id/query-state')
  @HttpCode(200)
  queryState(@CurrentUser() user: AuthUser, @Param('id', ID) id: string, @Body() body: unknown) {
    return this.actions.queryState(user.id, id, parseCommand(body));
  }

  @Post('operations/:id/release')
  @HttpCode(200)
  release(@CurrentUser() user: AuthUser, @Param('id', ID) id: string, @Body() body: unknown) {
    return this.actions.run(user.id, id, 'release', parseRelease(body));
  }

  @Post('operations/:id/return')
  @HttpCode(200)
  return(@CurrentUser() user: AuthUser, @Param('id', ID) id: string, @Body() body: unknown) {
    return this.actions.run(user.id, id, 'return', parseReasoned(body));
  }

  @Post('discrepancies/:id/close')
  @HttpCode(200)
  closeDiscrepancy(
    @CurrentUser() user: AuthUser,
    @Param('id', ID) id: string,
    @Body() body: unknown,
  ) {
    return this.actions.closeDiscrepancy(user.id, id, parseReasoned(body));
  }

  @Get('inbox/:id')
  async message(@Param('id', ID) id: string) {
    const message = await getMessage(this.pool, id);
    if (!message) throw missing();
    return message;
  }

  @Post('inbox/:id/close')
  @HttpCode(200)
  closeMessage(@CurrentUser() user: AuthUser, @Param('id', ID) id: string, @Body() body: unknown) {
    return this.actions.closeMessage(user.id, id, parseReasoned(body));
  }
}
