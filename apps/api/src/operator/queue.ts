import type { Pool, PoolClient } from 'pg';
import type { DiscrepancyKind } from '../exchange/discrepancies.js';
import type { Control, Delivery, Execution } from '../exchange/lock.js';
import { cursorTime, toPage } from '../tasks/input.js';
import { discrepancyAdvice, messageAdvice, operationAdvice } from './advice.js';
import { allowedActions, type Command } from './allowed.js';
import type { QueueKind, QueueQuery } from './input.js';
import { MESSAGE_OPERATION_SQL, OPEN_DISCREPANCIES_SQL } from './sql.js';

type Row = {
  type: QueueKind;
  id: string;
  operation_id: string | null;
  since: Date;
  cursor_at: string;
  row_version: string;
  /** The stored reason of an operation or of a message. */
  reason: string | null;
  /** The id the external system uses, whether we know it or not. */
  external_id: string | null;
  kind: DiscrepancyKind | null;
  outcome: string | null;
  open_discrepancies: string[];
  /** The other side has answered "no such operation" since the event of this row. */
  not_found: boolean;
  /** It has another order under our id, so no fact about the operation is ever applied. */
  foreign_content: boolean;
  title: string | null;
  /** The signs of the operation; null if it is not ours. */
  delivery: Delivery | null;
  execution: Execution;
  control: Control;
};

export type QueueItem = {
  type: QueueKind;
  id: string;
  operation_id: string | null;
  reason: string;
  since: Date;
  recommended_action: string;
  /** Of the task; null if the operation is not ours. */
  title: string | null;
  /** What may be done with the operation; empty if it is not ours. */
  allowed_actions: Command[];
  /** The one the advice comes down to; null if none of the allowed does it. */
  recommended_command: Command | null;
  /** Fit for a group retry: an operation whose advice is to send it again. */
  group_retry: boolean;
  /** Of the operation, for `seen_discrepancies` of a release; empty if it is not ours. */
  open_discrepancies: string[];
  row_version: number;
};

/**
 * The columns about the operation `o`, the same in every part. "Not found" counts only if it is
 * later than the event of the row and than the last attempt, which may have brought the operation.
 */
const ABOUT_OPERATION = (since: string) => `${OPEN_DISCREPANCIES_SQL} AS open_discrepancies,
  EXISTS (SELECT FROM audit_log l WHERE l.operation_id = o.id AND l.action = 'state_not_found'
          AND l.at > GREATEST(${since},
            (SELECT max(COALESCE(a.finished_at, a.started_at)) FROM delivery_attempts a
             WHERE a.operation_id = o.id))) AS not_found,
  EXISTS (SELECT FROM discrepancies x
          WHERE x.operation_id = o.id AND x.kind = 'content_mismatch') AS foreign_content,
  (SELECT t.title FROM tasks t WHERE t.id = o.task_id) AS title, o.delivery, o.execution, o.control`;

/** Every part is read by its own partial index, oldest first, and gives at most one page. */
const PARTS: Record<QueueKind, { time: string; id: string; sql: string }> = {
  operation: {
    time: 'o.delivery_changed_at',
    id: 'o.id',
    sql: `SELECT 'operation' AS type, o.id, o.id AS operation_id, o.delivery_changed_at AS since,
                 o.row_version, o.delivery_reason AS reason, NULL AS external_id, NULL AS kind,
                 a.outcome,
                 ${ABOUT_OPERATION('o.delivery_changed_at')}
          FROM operations o
          LEFT JOIN LATERAL (SELECT outcome FROM delivery_attempts
                             WHERE operation_id = o.id ORDER BY number DESC LIMIT 1) a ON true
          WHERE o.delivery = 'needs_help' AND o.control = 'active'`,
  },
  discrepancy: {
    time: 'd.opened_at',
    id: 'd.id',
    sql: `SELECT 'discrepancy', d.id, d.operation_id, d.opened_at, d.row_version, NULL,
                 d.external_operation_id, d.kind, NULL,
                 ${ABOUT_OPERATION('d.opened_at')}
          FROM discrepancies d LEFT JOIN operations o ON o.id = d.operation_id
          WHERE d.status = 'open' AND o.control IS DISTINCT FROM 'released'`,
  },
  inbox: {
    time: 'e.received_at',
    id: 'e.id',
    sql: `SELECT 'inbox', e.id, o.id, e.received_at, e.row_version, e.reason, e.operation_id, NULL,
                 NULL, ${ABOUT_OPERATION('e.received_at')}
          FROM inbox_events e LEFT JOIN operations o ON o.id = ${MESSAGE_OPERATION_SQL}
          WHERE e.disposition = 'quarantined' AND e.closed_at IS NULL`,
  },
};

const NAMES = `(type, id, operation_id, since, row_version, reason, external_id, kind, outcome,
  open_discrepancies, not_found, foreign_content, title, delivery, execution, control)`;
const ALL_PARTS = [PARTS.operation, PARTS.discrepancy, PARTS.inbox];

/** What the queue holds about one operation or one message, oldest first. */
export async function readProblems(
  db: Pool | PoolClient,
  where: 'o.id = $1' | 'e.id = $1',
  id: string,
): Promise<QueueItem[]> {
  const parts = where === 'e.id = $1' ? [PARTS.inbox] : ALL_PARTS;
  const { rows } = await db.query<Row>(
    `SELECT p.* FROM (${parts.map(({ sql }) => `${sql} AND ${where}`).join(' UNION ALL ')}) AS p ${NAMES}
     ORDER BY p.since, p.id`,
    [id],
  );
  return rows.map(toItem);
}

/** Problems that wait for an operator, oldest first by (time, id). One query for a page. */
export async function listQueue(
  db: Pool,
  { kind, cursor, limit }: QueueQuery,
): Promise<{ items: QueueItem[]; next_cursor: string | null }> {
  const parts = kind ? [PARTS[kind]] : ALL_PARTS;
  const union = parts.map(({ time, id, sql }) => {
    const after = cursor ? `AND (${time}, ${id}) > ($2::timestamptz, $3::uuid)` : '';
    return `(${sql} ${after} ORDER BY ${time}, ${id} LIMIT $1)`;
  });
  const { rows } = await db.query<Row>(
    `SELECT p.*, ${cursorTime('p.since')} AS cursor_at
     FROM (${union.join(' UNION ALL ')}) AS p ${NAMES} ORDER BY p.since, p.id LIMIT $1`,
    [limit + 1, ...(cursor ? [cursor.at, cursor.id] : [])],
  );
  return toPage('queue', rows, limit, toItem);
}

function toItem(row: Row): QueueItem {
  const allowed_actions = row.delivery ? allowedActions({ ...row, delivery: row.delivery }) : [];
  const { reason, recommended_action, command } = advice(row, allowed_actions);
  const recommended_command = command && allowed_actions.includes(command) ? command : null;
  return {
    type: row.type,
    id: row.id,
    operation_id: row.operation_id,
    // there is no card to open, so the row itself names the operation
    reason: row.operation_id || !row.external_id ? reason : `${reason} (${row.external_id})`,
    since: row.since,
    recommended_action,
    title: row.title,
    allowed_actions,
    recommended_command,
    group_retry: row.type === 'operation' && recommended_command === 'retry',
    open_discrepancies: row.open_discrepancies,
    row_version: Number(row.row_version),
  };
}

function advice(row: Row, allowed: Command[]) {
  const known = {
    notFound: row.not_found,
    foreign: row.foreign_content,
    canRetry: allowed.includes('retry'),
  };
  if (row.type === 'operation') return operationAdvice(row.reason, row, known);
  if (row.type === 'inbox') return messageAdvice(row.reason, row.operation_id !== null, known);
  return discrepancyAdvice(row.kind as DiscrepancyKind, known);
}
