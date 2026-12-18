import { randomUUID } from 'node:crypto';
import {
  type BeforeApplicationShutdown,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { DB_POOL } from './db/health.js';
import { withTx } from './db/tx.js';
import { FailureModes } from './failure-modes.js';
import { type Failure, type OperationRow, type Result, snapshot } from './operations.js';
import { logError, Poller } from './poller.js';

const BATCH = 50;
const REVOKED = {
  code: 'RESULT_REVOKED',
  message: 'Акт отозван: при проверке работ нашли ошибку',
};

/** The business outcome. A failure is an execution too. */
function outcomeOf(op: OperationRow): { result: Result } | { error: Failure } {
  const { object_code: code } = op.payload;
  if (code === 'OBJ-1099') {
    return { error: { code: 'OBJECT_BLOCKED', message: `Объект ${code} недоступен для работ` } };
  }
  return {
    result: {
      summary: `Работы на объекте ${code} выполнены`,
      reference: `ACT-${op.operation_id}`,
    },
  };
}

/** Moves operations forward: accepted -> running -> succeeded or failed. */
@Injectable()
export class Executor implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private poller?: Poller;

  constructor(
    @Inject(DB_POOL) private readonly db: Pool,
    @Inject(FailureModes) private readonly modes: FailureModes,
  ) {}

  onApplicationBootstrap() {
    this.poller = new Poller('executor', () => this.step());
  }

  async beforeApplicationShutdown() {
    await this.poller?.stop();
  }

  /** The candidates are only a hint: start and execute check the status again under the lock. */
  private async step(): Promise<boolean> {
    const { rows } = await this.db.query<Pick<OperationRow, 'operation_id' | 'status'>>(
      `SELECT operation_id, status FROM operations
       WHERE status = 'accepted' OR (status = 'running' AND run_after <= now())
       ORDER BY run_after LIMIT $1`,
      [BATCH],
    );
    let progress = false;
    for (const { operation_id: id, status } of rows) {
      try {
        const moved = status === 'accepted' ? await this.start(id) : await this.execute(id);
        progress ||= moved;
      } catch (err) {
        // one operation that cannot move must not stop the others
        logError('operation step failed', err, { operation_id: id });
      }
    }
    return progress;
  }

  /** Executes at once, whatever the delay. Harmless if the loop does the same, or already has. */
  async finish(operationId: string): Promise<void> {
    await this.start(operationId);
    await this.execute(operationId);
  }

  /** accepted -> running. Returns false if another process has already done it. */
  async start(operationId: string): Promise<boolean> {
    return withTx(this.db, async (tx) => {
      const op = await lock(tx, operationId);
      if (op?.status !== 'accepted') return false;
      const sent_last = (await this.modes.take('reorder_events', op.payload.title, tx)) !== null;
      await advance(tx, operationId, { status: 'running' }, { sent_last });
      return true;
    });
  }

  /** running -> final. The execution record, the status and the event are one transaction. */
  async execute(operationId: string): Promise<boolean> {
    return withTx(this.db, async (tx) => {
      const op = await lock(tx, operationId);
      if (op?.status !== 'running') return false;
      await tx.query('INSERT INTO executions (operation_id, reference) VALUES ($1, $2)', [
        op.operation_id,
        op.reference,
      ]);
      const outcome = outcomeOf(op);
      const status = 'result' in outcome ? 'succeeded' : 'failed';
      await advance(
        tx,
        operationId,
        { status, ...outcome },
        await this.resultEvent(op.payload.title, tx),
      );
      return true;
    });
  }

  /**
   * The other side changes its mind about a result it has already reported, which no failure mode
   * does. Nothing is executed again. Doing it twice changes nothing.
   */
  async revokeResult(operationId: string): Promise<OperationRow> {
    return withTx(this.db, async (tx) => {
      const op = operationId.includes('\0') ? undefined : await lock(tx, operationId);
      if (!op) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Операция не найдена' });
      if (op.error?.code === REVOKED.code) return op;
      if (op.status !== 'succeeded') {
        throw new ConflictException({
          code: 'NO_RESULT',
          message: 'Отозвать можно только результат выполненной операции',
        });
      }
      return advance(tx, operationId, { status: 'failed', error: REVOKED }, {});
    });
  }

  /** The modes for the event with the result. A dropped event leaves the others untouched. */
  private async resultEvent(title: string, tx: PoolClient): Promise<EventFailures> {
    if (await this.modes.take('drop_event', title, tx)) return { dropped: true };
    return {
      delayMs: (await this.modes.take('delay_event', title, tx))?.ms,
      duplicated: (await this.modes.take('duplicate_event', title, tx)) !== null,
      malformed: (await this.modes.take('malformed_event', title, tx)) !== null,
    };
  }
}

/** How the event differs from an honest one. The operation itself is never affected. */
type EventFailures = {
  sent_last?: boolean;
  dropped?: boolean;
  delayMs?: number;
  duplicated?: boolean;
  malformed?: boolean;
};

async function lock(tx: PoolClient, operationId: string): Promise<OperationRow | undefined> {
  const { rows } = await tx.query<OperationRow>(
    'SELECT * FROM operations WHERE operation_id = $1 FOR UPDATE',
    [operationId],
  );
  return rows[0];
}

/** One change of state: the version grows by 1 and the event with the new state is queued. */
async function advance(
  tx: PoolClient,
  operationId: string,
  to: Pick<OperationRow, 'status'> & { result?: Result; error?: Failure },
  failures: EventFailures,
): Promise<OperationRow> {
  const { rows } = await tx.query<OperationRow>(
    `UPDATE operations SET status = $2, result = $3, error = $4, version = version + 1,
            updated_at = clock_timestamp()
     WHERE operation_id = $1 RETURNING *`,
    [operationId, to.status, to.result ?? null, to.error ?? null],
  );
  const op = rows[0] as OperationRow;
  const eventId = randomUUID();
  const body = JSON.stringify({
    event_id: eventId,
    ...snapshot(op),
    occurred_at: op.updated_at.toISOString(),
  });
  await tx.query(
    `INSERT INTO outgoing_events
       (id, operation_id, version, body, status, sent_last, duplicated, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + $8 * interval '1 millisecond')`,
    [
      eventId,
      op.operation_id,
      op.version,
      // half of the JSON; it is signed when it is sent, so the signature is valid
      failures.malformed ? body.slice(0, Math.ceil(body.length / 2)) : body,
      failures.dropped ? 'dropped' : 'pending',
      failures.sent_last ?? false,
      failures.duplicated ?? false,
      failures.delayMs ?? 0,
    ],
  );
  return op;
}
