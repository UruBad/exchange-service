import type { Pool } from 'pg';
import type { DiscrepancyKind } from '../exchange/discrepancies.js';
import { cursorTime, toPage } from '../tasks/input.js';
import { discrepancyAdvice, messageAdvice, operationAdvice } from './advice.js';
import type { QueueKind, QueueQuery } from './input.js';
import { MESSAGE_OPERATION_SQL } from './operations.js';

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
  code: string | null;
};

export type QueueItem = {
  type: QueueKind;
  id: string;
  operation_id: string | null;
  reason: string;
  since: Date;
  recommended_action: string;
  row_version: number;
};

/** Every part is read by its own partial index, oldest first, and gives at most one page. */
const PARTS: Record<QueueKind, { time: string; id: string; sql: string }> = {
  operation: {
    time: 'o.delivery_changed_at',
    id: 'o.id',
    sql: `SELECT 'operation' AS type, o.id, o.id AS operation_id, o.delivery_changed_at AS since,
                 o.row_version, o.delivery_reason AS reason, NULL AS external_id, NULL AS kind,
                 a.outcome, a.code
          FROM operations o
          LEFT JOIN LATERAL (SELECT outcome, code FROM delivery_attempts
                             WHERE operation_id = o.id ORDER BY number DESC LIMIT 1) a ON true
          WHERE o.delivery = 'needs_help' AND o.control = 'active'`,
  },
  discrepancy: {
    time: 'd.opened_at',
    id: 'd.id',
    sql: `SELECT 'discrepancy', d.id, d.operation_id, d.opened_at, d.row_version, NULL,
                 d.external_operation_id, d.kind, NULL, NULL
          FROM discrepancies d LEFT JOIN operations o ON o.id = d.operation_id
          WHERE d.status = 'open' AND o.control IS DISTINCT FROM 'released'`,
  },
  inbox: {
    time: 'e.received_at',
    id: 'e.id',
    sql: `SELECT 'inbox', e.id, o.id, e.received_at, e.row_version, e.reason, e.operation_id, NULL,
                 NULL, NULL
          FROM inbox_events e LEFT JOIN operations o ON o.id = ${MESSAGE_OPERATION_SQL}
          WHERE e.disposition = 'quarantined' AND e.closed_at IS NULL`,
  },
};

/** Problems that wait for an operator, oldest first by (time, id). One query for a page. */
export async function listQueue(
  db: Pool,
  { kind, cursor, limit }: QueueQuery,
): Promise<{ items: QueueItem[]; next_cursor: string | null }> {
  const parts = kind ? [PARTS[kind]] : [PARTS.operation, PARTS.discrepancy, PARTS.inbox];
  const union = parts.map(({ time, id, sql }) => {
    const after = cursor ? `AND (${time}, ${id}) > ($2::timestamptz, $3::uuid)` : '';
    return `(${sql} ${after} ORDER BY ${time}, ${id} LIMIT $1)`;
  });
  const names = `(type, id, operation_id, since, row_version, reason, external_id, kind, outcome,
                  code)`;
  const { rows } = await db.query<Row>(
    `SELECT p.*, ${cursorTime('p.since')} AS cursor_at
     FROM (${union.join(' UNION ALL ')}) AS p ${names} ORDER BY p.since, p.id LIMIT $1`,
    [limit + 1, ...(cursor ? [cursor.at, cursor.id] : [])],
  );
  return toPage('queue', rows, limit, toItem);
}

function toItem(row: Row): QueueItem {
  const { reason, recommended_action } = advice(row);
  return {
    type: row.type,
    id: row.id,
    operation_id: row.operation_id,
    // there is no card to open, so the row itself names the operation
    reason: row.operation_id || !row.external_id ? reason : `${reason} (${row.external_id})`,
    since: row.since,
    recommended_action,
    row_version: Number(row.row_version),
  };
}

function advice(row: Row) {
  if (row.type === 'operation') return operationAdvice(row.reason, row);
  if (row.type === 'inbox') return messageAdvice(row.reason, row.operation_id !== null);
  return discrepancyAdvice(row.kind as DiscrepancyKind);
}
