import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type BeforeApplicationShutdown,
  Body,
  Controller,
  Get,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { Executor } from './executor.js';
import { FailureModes } from './failure-modes.js';
import { details, type ListQuery, OperationsService, snapshot } from './operations.js';

type Response = {
  status(code: number): Response;
  json(body: unknown): void;
  send(body: string): void;
  socket: { destroy(): void } | null;
};

@Controller('operations')
export class OperationsController implements BeforeApplicationShutdown {
  private readonly stopping = new AbortController();

  constructor(
    @Inject(OperationsService) private readonly operations: OperationsService,
    @Inject(Executor) private readonly executor: Executor,
    @Inject(FailureModes) private readonly modes: FailureModes,
  ) {
    setMaxListeners(0, this.stopping.signal); // one for every answer held back
  }

  /** Answers held back by a failure mode go out at once: the server waits for them to finish. */
  beforeApplicationShutdown() {
    this.stopping.abort();
  }

  /**
   * The failure modes begin after the operation has been accepted and committed: they spoil the
   * answer, never the state. A refused POST is answered honestly and uses up nothing.
   */
  @Post()
  async post(@Body() body: unknown, @Res() res: Response) {
    const { created, operation } = await this.operations.accept(body);
    const { title } = operation.payload;
    const lost = await this.modes.take('lose_response_after_execution', title);
    if (lost) await this.executor.finish(operation.operation_id);
    const malformed = !lost && (await this.modes.take('malformed_response', title));
    const held = await this.modes.take('hold_response', title);
    if (held) await sleep(held.ms, undefined, { signal: this.stopping.signal }).catch(() => {});

    if (lost) res.socket?.destroy();
    else if (malformed) res.status(HttpStatus.OK).send('<html>accepted');
    else res.status(created ? HttpStatus.ACCEPTED : HttpStatus.OK).json(snapshot(operation));
  }

  @Get()
  list(@Query() query: ListQuery) {
    return this.operations.list(query);
  }

  @Get(':id')
  async one(@Param('id') id: string) {
    const operation = await this.operations.find(id);
    if (!operation) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Операция не найдена' });
    }
    return details(operation);
  }
}
