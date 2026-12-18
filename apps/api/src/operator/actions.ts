import {
  BadGatewayException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { CONFIG, type Config } from '../config.js';
import { DB_POOL } from '../db/health.js';
import { withTx } from '../db/tx.js';
import { applyState } from '../exchange/apply-state.js';
import { type AuditEvent, type AuditRecord, writeAudit } from '../exchange/audit.js';
import { ExternalClient } from '../exchange/external-client.js';
import type { Disposition } from '../exchange/fact.js';
import { lockOperation, type OperationRow } from '../exchange/lock.js';
import { isDatabaseUnavailable } from '../http/error.filter.js';
import { allowedActions, type Command } from './allowed.js';
import type { BatchItem, CommandInput, ReasonedInput, ReleaseInput } from './input.js';
import { actorName, SYSTEM } from './names.js';
import { readCard, readDiscrepancies, readMessages } from './operations.js';
import { MESSAGE_OPERATION_SQL, OPEN_DISCREPANCIES_SQL } from './sql.js';

export type Card = NonNullable<Awaited<ReturnType<typeof readCard>>>;
/** `current` is the fresh state after the command, as the card endpoint returns it. */
export type Done = { current: Card };
export type StateAnswer = Done & { outcome: Disposition | 'not_found' };
export type BatchResult =
  | { id: string; ok: true; row_version: number }
  | ({ id: string; ok: false; code: string; message: string } & Partial<Fresh>);
/** `seen_discrepancies` is there for a release only. */
type RunInput = CommandInput & Partial<Pick<ReleaseInput, 'seen_discrepancies'>>;

type Change = Pick<AuditRecord, 'before' | 'after'>;
/** Changes the delivery or the control of a locked operation; never the fact of execution. */
type Apply = (tx: PoolClient, op: OperationRow, reason: string | null) => Promise<Change>;

/** The signs of an operation as its history records hold them. */
const SIGNS_CHANGED = `(l.before -> 'delivery', l.before -> 'execution', l.before -> 'control')
  IS DISTINCT FROM (l.after -> 'delivery', l.after -> 'execution', l.after -> 'control')`;

const notFound = (message: string) => new NotFoundException({ code: 'NOT_FOUND', message });
const notAllowed = (current: unknown) =>
  new ConflictException({
    code: 'NOT_ALLOWED',
    message: 'Сейчас это действие недоступно',
    current,
  });

/** Somebody has changed the record since the operator saw it. The name comes from the history. */
async function stale(
  tx: PoolClient,
  entity: 'operation' | 'discrepancy' | 'inbox_event',
  id: string,
  current: unknown,
  changedAt: Date,
  /** Older records are about something else. */
  since: Date | null = null,
) {
  const { rows } = await tx.query<{
    at: Date;
    actor_name: string | null;
    user_name: string | null;
  }>(
    `SELECT l.at, l.actor_name, u.name AS user_name
     FROM audit_log l LEFT JOIN users u ON u.id = l.actor_id
     WHERE l.entity = $1 AND l.entity_id = $2 ${entity === 'operation' ? `AND ${SIGNS_CHANGED}` : ''}
       AND ($3::timestamptz IS NULL OR l.at >= $3)
     ORDER BY l.id DESC LIMIT 1`,
    [entity, id, since],
  );
  const name = rows[0] ? actorName(rows[0]) : SYSTEM;
  return new ConflictException({
    code: 'STALE',
    message: `Запись уже изменил(а) ${name}`,
    changed_by: name,
    changed_at: rows[0]?.at ?? changedAt,
    current,
  });
}

/** The command itself and the history, in the transaction of the change (INV-7). */
async function record(
  tx: PoolClient,
  a: {
    command: Command | 'close';
    userId: string;
    target: 'operation' | 'discrepancy' | 'inbox_event';
    id: string;
    operationId?: string;
    versionBefore: number;
    /** What the operator wrote. */
    reason: string | null;
    event: AuditEvent;
    /** For the history if the operator wrote nothing. */
    otherwise?: string;
  } & Change,
) {
  await tx.query(
    `INSERT INTO operator_actions (command, actor_id, target_type, target_id, reason,
                                   version_before, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())`,
    [a.command, a.userId, a.target, a.id, a.reason, a.versionBefore],
  );
  await writeAudit(tx, {
    actor: { kind: 'user', id: a.userId },
    entity: a.target,
    entityId: a.id,
    event: a.event,
    operationId: a.operationId,
    reason: a.reason ?? a.otherwise,
    before: a.before,
    after: a.after,
  });
}

/** A new cycle of attempts with the same operation_id. */
const retry: Apply = async (tx, op) => {
  await tx.query(
    `UPDATE operations SET delivery = 'pending', delivery_reason = NULL,
            delivery_changed_at = clock_timestamp(), updated_at = clock_timestamp(),
            row_version = row_version + 1
     WHERE id = $1`,
    [op.id],
  );
  // An operation that needs help has no row in the queue. One that waits has it, perhaps with the
  // lease of a request on its way: the lease stays, so the new attempt waits for that request.
  await tx.query(
    `INSERT INTO outbox (operation_id, next_attempt_at) VALUES ($1, clock_timestamp())
     ON CONFLICT (operation_id) DO UPDATE
       SET attempts_in_cycle = 0, next_attempt_at = excluded.next_attempt_at`,
    [op.id],
  );
  return {
    before: { delivery: op.delivery, delivery_reason: op.delivery_reason },
    after: { delivery: 'pending', delivery_reason: null },
  };
};

const setControl =
  (control: 'active' | 'released'): Apply =>
  async (tx, op, reason) => {
    const released_reason = control === 'released' ? reason : null;
    await tx.query(
      `UPDATE operations SET control = $2, released_reason = $3, updated_at = clock_timestamp(),
              row_version = row_version + 1
       WHERE id = $1`,
      [op.id, control, released_reason],
    );
    return {
      before: { control: op.control, released_reason: op.released_reason },
      after: { control, released_reason },
    };
  };

const EFFECTS: Record<Command, { event: AuditEvent; otherwise?: string; apply?: Apply }> = {
  retry: {
    event: 'retry_requested',
    otherwise: 'Оператор повторил отправку: новый цикл попыток с тем же ID операции',
    apply: retry,
  },
  'query-state': {
    event: 'state_requested',
    otherwise: 'Оператор запросил состояние операции у внешней системы',
  },
  release: { event: 'control_released', apply: setControl('released') },
  return: { event: 'control_returned', apply: setControl('active') },
};

/** Commands of an operator. Only applyFact, with an answer of the other side, writes execution. */
@Injectable()
export class OperatorActions {
  private readonly client: ExternalClient;

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(CONFIG) { emulatorUrl: url, emulatorToken: token, delivery }: Config,
  ) {
    this.client = new ExternalClient({ url, token, timeoutMs: delivery.sendTimeoutMs });
  }

  async run(userId: string, id: string, command: Command, input: RunInput): Promise<Done> {
    return { current: (await this.change(userId, id, command, input, readCard)) as Card };
  }

  /**
   * The lock, the version, the rules, the change and its records: one transaction. `show` reads
   * the fresh state, for the answer and for a refusal.
   */
  private change<T>(
    userId: string,
    id: string,
    command: Command,
    input: RunInput,
    show: (tx: PoolClient, id: string) => Promise<T>,
  ): Promise<T> {
    return withTx(this.pool, async (tx) => {
      const op = await lockOperation(tx, id);
      if (!op) throw notFound('Операция не найдена');
      const { rows } = await tx.query<{ open_discrepancies: string[]; updated_at: Date }>(
        `SELECT ${OPEN_DISCREPANCIES_SQL} AS open_discrepancies, o.updated_at
         FROM operations o WHERE o.id = $1`,
        [id],
      );
      const { open_discrepancies, updated_at } = rows[0] as (typeof rows)[0];
      if (Number(op.row_version) !== input.row_version) {
        throw await stale(tx, 'operation', id, await show(tx, id), updated_at);
      }
      // The version follows the three signs, so a discrepancy opens without raising it. A release
      // would hide one that the operator has not seen, and for good.
      const unseen =
        input.seen_discrepancies &&
        open_discrepancies.findLast((open) => !input.seen_discrepancies?.includes(open));
      if (unseen) {
        const { rows: opened } = await tx.query<{ opened_at: Date }>(
          'SELECT opened_at FROM discrepancies WHERE id = $1',
          [unseen],
        );
        const at = (opened[0] as { opened_at: Date }).opened_at;
        throw await stale(tx, 'discrepancy', unseen, await show(tx, id), at, at);
      }
      if (!allowedActions({ ...op, open_discrepancies }).includes(command)) {
        throw notAllowed(await show(tx, id));
      }
      const { event, otherwise, apply } = EFFECTS[command];
      const signs = await apply?.(tx, op, input.reason);
      await record(tx, {
        command,
        userId,
        target: 'operation',
        id,
        operationId: id,
        versionBefore: input.row_version,
        reason: input.reason,
        event,
        otherwise,
        ...signs,
      });
      return show(tx, id);
    });
  }

  /**
   * Each item in a transaction of its own; whatever happens to one, the others are tried. Only a
   * database that is away ends the batch: every other item would wait for it in vain.
   */
  async retryBatch(userId: string, items: BatchItem[]): Promise<{ results: BatchResult[] }> {
    const results: BatchResult[] = [];
    let stopped = false;
    for (const { id, row_version: shown } of items) {
      if (stopped) {
        results.push({ id, ok: false, ...NOT_RUN });
        continue;
      }
      const input = { row_version: shown, reason: null };
      try {
        const { row_version } = await this.change(userId, id, 'retry', input, freshState);
        results.push({ id, ok: true, row_version });
      } catch (err) {
        results.push({ id, ok: false, ...failure(id, err) });
        // one connection lost or one row locked for too long looks the same, so ask
        stopped = isDatabaseUnavailable(err) && !(await this.databaseAnswers());
      }
    }
    return { results };
  }

  private databaseAnswers(): Promise<boolean> {
    return this.pool.query('SELECT 1').then(
      () => true,
      () => false,
    );
  }

  /**
   * The request is recorded first. The other side is asked with no transaction open, so it cannot
   * hold up anybody. Its answer is true whatever has happened to the record meanwhile, so the
   * version is not compared again.
   */
  async queryState(userId: string, id: string, input: CommandInput): Promise<StateAnswer> {
    await this.run(userId, id, 'query-state', input);
    const answer = await this.client.queryState(id);
    const actor = { kind: 'user', id: userId } as const;
    const done = await withTx(this.pool, async (tx) => {
      const op = await lockOperation(tx, id);
      if (!op) throw notFound('Операция не найдена');
      let outcome: StateAnswer['outcome'] | 'failed';
      if (answer.kind === 'state') {
        outcome = await applyState(tx, op, answer.state, { source: 'state_query', actor });
        if (outcome === 'duplicate') {
          // applyFact leaves no record of a repeat; without one this looks like a lost answer
          const { version } = answer.state.fact;
          await writeAudit(tx, {
            actor,
            entity: 'operation',
            entityId: id,
            event: 'state_unchanged',
            operationId: id,
            source: 'state_query',
            reason: `Состояние во внешней системе не изменилось: версия ${version}`,
          });
        }
      } else {
        outcome = answer.kind === 'not_found' ? 'not_found' : 'failed';
        await writeAudit(tx, {
          actor,
          entity: 'operation',
          entityId: id,
          event: outcome === 'not_found' ? 'state_not_found' : 'state_query_failed',
          operationId: id,
          source: 'state_query',
          reason: answer.detail,
          after: { code: answer.code },
        });
      }
      return { outcome, current: (await readCard(tx, id)) as Card };
    });
    const { outcome, current } = done;
    if (outcome !== 'failed') return { outcome, current };
    throw new BadGatewayException({
      code: 'STATE_UNAVAILABLE',
      message: answer.kind === 'state' ? '' : answer.detail,
      current,
    });
  }

  /** The operation is locked first, as applyFact does it: the system may be closing the same row. */
  closeDiscrepancy(userId: string, id: string, { row_version, reason }: ReasonedInput) {
    return withTx(this.pool, async (tx) => {
      const read = async () => (await readDiscrepancies(tx, 'd.id = $1', id))[0];
      const found = await read();
      if (!found) throw notFound('Расхождение не найдено');
      if (found.operation_id) await lockOperation(tx, found.operation_id);
      await tx.query('SELECT 1 FROM discrepancies WHERE id = $1 FOR UPDATE', [id]);
      const current = (await read()) as typeof found;
      if (current.row_version !== row_version) {
        const changedAt = current.closed_at ?? current.opened_at;
        throw await stale(tx, 'discrepancy', id, current, changedAt);
      }
      if (current.status !== 'open') throw notAllowed(current);
      await tx.query(
        `UPDATE discrepancies
         SET status = 'closed', closed_at = clock_timestamp(), closed_by_kind = 'user',
             closed_by = $2, close_reason = $3, row_version = row_version + 1
         WHERE id = $1`,
        [id, userId, reason],
      );
      await record(tx, {
        command: 'close',
        userId,
        target: 'discrepancy',
        id,
        operationId: current.operation_id ?? undefined,
        versionBefore: row_version,
        reason,
        event: 'discrepancy_closed',
        before: { kind: current.kind, status: 'open' },
        after: { kind: current.kind, status: 'closed' },
      });
      return { current: (await read()) as typeof found };
    });
  }

  closeMessage(userId: string, id: string, { row_version, reason }: ReasonedInput) {
    return withTx(this.pool, async (tx) => {
      const read = async () => (await readMessages(tx, 'e.id = $1', id))[0];
      await tx.query('SELECT 1 FROM inbox_events WHERE id = $1 FOR UPDATE', [id]);
      const current = await read();
      if (!current) throw notFound('Сообщение не найдено');
      if (current.row_version !== row_version) {
        const changedAt = current.closed_at ?? current.received_at;
        throw await stale(tx, 'inbox_event', id, current, changedAt);
      }
      if (current.disposition !== 'quarantined' || current.closed_at) throw notAllowed(current);
      await tx.query(
        `UPDATE inbox_events SET closed_at = clock_timestamp(), closed_by = $2, close_reason = $3,
                row_version = row_version + 1
         WHERE id = $1`,
        [id, userId, reason],
      );
      // the id in a message is only text: it may belong to no operation of ours
      const { rows } = await tx.query<{ id: string }>(
        `SELECT o.id FROM operations o JOIN inbox_events e ON o.id = ${MESSAGE_OPERATION_SQL}
         WHERE e.id = $1`,
        [id],
      );
      await record(tx, {
        command: 'close',
        userId,
        target: 'inbox_event',
        id,
        operationId: rows[0]?.id,
        versionBefore: row_version,
        reason,
        event: 'message_closed',
        before: { status: 'open' },
        after: { status: 'closed' },
      });
      return { current: (await read()) as typeof current };
    });
  }
}

const NOT_RUN = { code: 'NOT_RUN', message: 'Не выполнялась: сервис временно недоступен' };

type Fresh = { row_version: number } & Pick<OperationRow, 'delivery' | 'execution' | 'control'>;
/** All that a batch shows of an operation. */
async function freshState(tx: PoolClient, id: string): Promise<Fresh> {
  const { rows } = await tx.query<Fresh>(
    `SELECT row_version::int AS row_version, delivery, execution, control
     FROM operations WHERE id = $1`,
    [id],
  );
  return rows[0] as Fresh;
}

/** What one item of a batch tells about its failure: the same code as the single command. */
function failure(id: string, err: unknown): { code: string; message: string } & Partial<Fresh> {
  if (err instanceof HttpException) {
    const { current, ...told } = err.getResponse() as {
      code: string;
      message: string;
      current?: Fresh;
    };
    return { ...told, ...current };
  }
  console.error(
    JSON.stringify({
      level: 'error',
      msg: 'batch item failed',
      operation_id: id,
      error: String(err),
    }),
  );
  return isDatabaseUnavailable(err)
    ? { code: 'UNAVAILABLE', message: 'Сервис временно недоступен' }
    : { code: 'INTERNAL', message: 'Внутренняя ошибка' };
}
