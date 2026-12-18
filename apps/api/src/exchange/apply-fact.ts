import type { PoolClient } from 'pg';
import { type Actor, type AuditEvent, writeAudit } from './audit.js';
import { canonical } from './canonical.js';
import {
  closeBySystem,
  type DiscrepancyKind,
  openDiscrepancy,
  type SystemActor,
} from './discrepancies.js';
import type { Disposition, ExternalStatus, Fact, FactSource, Failure, Result } from './fact.js';
import type { Execution, OperationRow } from './lock.js';

type Content = { execution: Execution; result: Result | null; error: Failure | null };

const EXECUTION: Record<ExternalStatus, Execution> = {
  accepted: 'unconfirmed',
  running: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
};

// Words for the history, which an operator reads.
const THEIR_WORDS: Record<ExternalStatus, string> = {
  accepted: 'принято',
  running: 'выполняется',
  succeeded: 'выполнено',
  failed: 'не выполнено',
};
const OUR_WORDS: Record<Execution, string> = { ...THEIR_WORDS, unconfirmed: 'не подтверждено' };

/** Who acts for the system when the fact itself was brought by a person. */
const SYSTEM_ACTOR: Record<FactSource, SystemActor['name']> = {
  send_response: 'worker',
  callback: 'callback',
  state_query: 'reconciler',
  reconciliation: 'reconciler',
};

const isFinal = (execution: Execution) => execution === 'succeeded' || execution === 'failed';

function describe(
  version: number,
  words: string,
  { result, error }: Pick<Content, 'result' | 'error'>,
): string {
  const outcome = result
    ? `, ${result.summary} (${result.reference})`
    : error
      ? `, ${error.message} (код ${error.code})`
      : '';
  return `версия ${version}, «${words}»${outcome}`;
}

/** The tables of spec section 4: versions first, then content. `foreign`: about another order. */
function decide(
  op: OperationRow,
  version: number,
  theirs: Content,
  { foreign, versionBefore }: { foreign: boolean; versionBefore: number },
): Disposition {
  if (foreign) return 'conflict';
  if (version < op.external_version) return versionBefore > version ? 'conflict' : 'stale';
  if (version > op.external_version && !isFinal(op.execution)) return 'applied';
  const ours: Content = { execution: op.execution, result: op.result, error: op.error };
  return canonical(ours) === canonical(theirs) ? 'duplicate' : 'conflict';
}

/** The kinds of discrepancies this operation has, with those that are open. */
async function knownDiscrepancies(tx: PoolClient, op: OperationRow) {
  const { rows } = await tx.query<{ kind: DiscrepancyKind; open: boolean }>(
    `SELECT kind, bool_or(status = 'open') AS open FROM discrepancies
     WHERE operation_id = $1 GROUP BY kind`,
    [op.id],
  );
  return new Map(rows.map(({ kind, open }) => [kind, open]));
}

/** Has this run or an earlier one written the same record? */
async function hasRecord(tx: PoolClient, op: OperationRow, event: AuditEvent, reason: string) {
  const { rowCount } = await tx.query(
    `SELECT 1 FROM audit_log WHERE operation_id = $1 AND action = $2 AND reason = $3
       AND source = 'reconciliation' LIMIT 1`,
    [op.id, event, reason],
  );
  return rowCount === 1;
}

export type FactContext = {
  source: FactSource;
  actor: Actor;
  /**
   * Our version before the other side was asked. If it was already higher than the answer, the
   * answer is not late: the other side has lost state. Unknown for the ways that only bring facts.
   */
  versionBefore?: number;
};

/** Who acts when the system draws a conclusion from a fact, whoever has brought it. */
export const systemActor = ({ actor, source }: FactContext): SystemActor =>
  actor.kind === 'system' ? actor : { kind: 'system', name: SYSTEM_ACTOR[source] };

/** Rows already passed to applyFact: one read of a row serves one decision. */
const used = new WeakSet<OperationRow>();

const outdated = (op: OperationRow) =>
  new Error(`outdated row of operation ${op.id}: lock it again`);

/**
 * The only code that writes `operations.execution` (INV-3, INV-5). Call it in the transaction
 * that took `op` from lockOperation, once per row: for another fact lock the operation again.
 */
export async function applyFact(
  tx: PoolClient,
  op: OperationRow,
  fact: Fact,
  ctx: FactContext,
): Promise<Disposition> {
  if (fact.operationId !== op.id) {
    throw new Error(`fact about another operation: ${fact.operationId}, locked ${op.id}`);
  }
  if (used.has(op)) throw outdated(op);
  used.add(op);
  const { source } = ctx;
  const system = systemActor(ctx);
  const theirs: Content = {
    execution: EXECUTION[fact.status],
    result: fact.result,
    error: fact.error,
  };
  const known = await knownDiscrepancies(tx, op);
  // The other side has another order under this id, open or closed makes no difference: whatever
  // it reports is not the outcome of ours.
  const foreign = known.has('content_mismatch');
  const disposition = decide(op, fact.version, theirs, {
    foreign,
    versionBefore: ctx.versionBefore ?? 0,
  });
  const applied = disposition === 'applied';
  const wasRejected = applied && op.delivery === 'rejected';

  const told = describe(fact.version, THEIR_WORDS[fact.status], fact);
  const ourState = describe(op.external_version, OUR_WORDS[op.execution], op);

  const contradicts = (disposition === 'conflict' && !foreign) || wasRejected;
  const opened =
    contradicts &&
    (await openDiscrepancy(tx, {
      externalOperationId: op.id,
      kind: 'contradiction',
      ours: {
        version: op.external_version,
        execution: op.execution,
        result: op.result,
        error: op.error,
        ...(wasRejected && { delivery: op.delivery, delivery_reason: op.delivery_reason }),
      },
      theirs: {
        version: fact.version,
        status: fact.status,
        result: fact.result,
        error: fact.error,
      },
      actor: ctx.actor,
      source,
      reason: wasRejected
        ? `Внешняя система отклонила операцию, а теперь сообщает: ${told}`
        : `Внешняя система сообщает: ${told}. У нас ${ourState}`,
    })) !== null;
  const returned = opened && op.control === 'released';

  const before = {
    delivery: op.delivery,
    delivery_reason: op.delivery_reason,
    execution: op.execution,
    control: op.control,
    external_version: op.external_version,
    result: op.result,
    error: op.error,
  };
  const after: typeof before = applied
    ? {
        ...before,
        ...theirs,
        delivery: 'accepted',
        delivery_reason: null,
        external_version: fact.version,
      }
    : before;

  if (applied || returned) {
    await save(tx, op, {
      ...after,
      control: returned ? 'active' : op.control,
      released_reason: returned ? null : op.released_reason,
    });
  }
  if (applied) await tx.query('DELETE FROM outbox WHERE operation_id = $1', [op.id]);

  // every run meets the same facts again: what brings nothing new would flood the history
  const silent = source === 'reconciliation';
  const record = (event: AuditEvent, reason: string) =>
    writeAudit(tx, {
      actor: ctx.actor,
      entity: 'operation',
      entityId: op.id,
      event,
      operationId: op.id,
      source,
      reason,
      before,
      after,
    });
  if (applied) {
    const note = wasRejected
      ? '. Раньше она отклонила эту операцию: есть расхождение «противоречие»'
      : '';
    await record('fact_applied', `Внешняя система сообщила: ${told}${note}`);
  } else if (foreign) {
    const reason = `Внешняя система сообщила: ${told}. Факт не применён: раньше для этого ID записано различие в содержании, поэтому такие факты не применяются`;
    const repeated = silent && (await hasRecord(tx, op, 'fact_not_ours', reason));
    if (!repeated) await record('fact_not_ours', reason);
  } else if (disposition === 'stale' && !silent) {
    await record(
      'fact_stale',
      `Устаревшее сообщение внешней системы: ${told}. У нас ${ourState}, состояние не изменено`,
    );
  } else if (disposition === 'conflict' && (opened || !silent)) {
    const note = opened ? 'открыто расхождение «противоречие»' : 'такое расхождение уже есть';
    await record(
      'fact_conflict',
      `Сообщение внешней системы противоречит нашим данным: ${told}. У нас ${ourState}, состояние не изменено, ${note}`,
    );
  }

  if (returned) {
    await writeAudit(tx, {
      actor: system,
      entity: 'operation',
      entityId: op.id,
      event: 'control_returned',
      operationId: op.id,
      source,
      reason: 'Операция снова на контроле: открылось новое противоречие с внешней системой',
      before: { control: 'released', released_reason: op.released_reason },
      after: { control: 'active', released_reason: null },
    });
  }

  const settle = { operationId: op.id, actor: system, source };
  const settled = applied || disposition === 'duplicate';
  if (settled && isFinal(after.execution) && known.get('result_overdue')) {
    await closeBySystem(tx, {
      ...settle,
      kind: 'result_overdue',
      reason: 'Получен итог исполнения',
    });
  }
  const asked = source === 'state_query' || source === 'reconciliation';
  if (asked && known.get('missing_externally')) {
    // whatever the disposition, the other side has answered about this operation
    await closeBySystem(tx, {
      ...settle,
      kind: 'missing_externally',
      reason: 'Операция есть во внешней системе',
    });
  }
  return disposition;
}

type State = Pick<
  OperationRow,
  | 'delivery'
  | 'delivery_reason'
  | 'execution'
  | 'control'
  | 'released_reason'
  | 'external_version'
  | 'result'
  | 'error'
>;

/** Refuses to write if the row has changed since `op` was read, that is if the lock was not held. */
async function save(tx: PoolClient, op: OperationRow, next: State): Promise<void> {
  // clock_timestamp(): now() is the start of the transaction, before the wait for the lock
  const { rowCount } = await tx.query(
    `UPDATE operations
     SET delivery = $4, delivery_reason = $5, execution = $6, control = $7, released_reason = $8,
         external_version = $9, result = $10, error = $11,
         delivery_changed_at = CASE WHEN delivery <> $4 THEN clock.at ELSE delivery_changed_at END,
         accepted_at = COALESCE(accepted_at, clock.at),
         confirmed_at = CASE WHEN $6 IN ('succeeded', 'failed')
                             THEN COALESCE(confirmed_at, clock.at) END,
         row_version = row_version
           + CASE WHEN (delivery, execution, control) IS DISTINCT FROM ($4, $6, $7) THEN 1 ELSE 0 END,
         updated_at = clock.at
     FROM (SELECT clock_timestamp() AS at) clock
     WHERE id = $1 AND row_version = $2 AND external_version = $3`,
    [
      op.id,
      op.row_version,
      op.external_version,
      next.delivery,
      next.delivery_reason,
      next.execution,
      next.control,
      next.released_reason,
      next.external_version,
      next.result && JSON.stringify(next.result),
      next.error && JSON.stringify(next.error),
    ],
  );
  if (rowCount !== 1) throw outdated(op);
}
