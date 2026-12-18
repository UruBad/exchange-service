import type { Pool, PoolClient } from 'pg';
import { withTx } from '../db/tx.js';
import type { DiscrepancyKind } from '../exchange/discrepancies.js';
import type { ExternalStatus, Failure, Result } from '../exchange/fact.js';
import type { Control, Delivery, Execution } from '../exchange/lock.js';
import { MAX_BODY_BYTES } from '../exchange/wire.js';
import { cursorTime, toPage } from '../tasks/input.js';
import { discrepancyReason } from './advice.js';
import { allowedActions } from './allowed.js';
import type { DiscrepanciesQuery, OperationsQuery } from './input.js';
import { actorName, SYSTEM } from './names.js';
import { readProblems } from './queue.js';
import { OPEN_DISCREPANCIES_SQL } from './sql.js';

/** Enough to recognise a message; the whole body may have 64 KB. */
const BODY_EXCERPT = 4000;

type OperationSummaryRow = {
  id: string;
  task_id: string;
  title: string;
  object_code: string;
  author: string;
  delivery: Delivery;
  delivery_reason: string | null;
  execution: Execution;
  control: Control;
  released_reason: string | null;
  external_version: number;
  result: Result | null;
  error: Failure | null;
  accepted_at: Date | null;
  confirmed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  open_discrepancies: string[];
  row_version: string;
};

const COLUMNS = `o.id, o.task_id, t.title, t.object_code, u.name AS author, o.delivery,
  o.delivery_reason, o.execution, o.control, o.released_reason, o.external_version, o.result,
  o.error, o.accepted_at, o.confirmed_at, o.created_at, o.updated_at,
  ${OPEN_DISCREPANCIES_SQL} AS open_discrepancies, o.row_version`;
const FROM =
  'FROM operations o JOIN tasks t ON t.id = o.task_id JOIN users u ON u.id = t.author_id';

const toSummary = <T extends OperationSummaryRow>(row: T) => ({
  ...row,
  row_version: Number(row.row_version),
  allowed_actions: allowedActions(row),
});

/** Newest first. */
export async function listOperations(db: Pool, query: OperationsQuery) {
  const params: unknown[] = [query.limit + 1];
  const where = ['true'];
  const add = (value: unknown, condition: (param: string) => string) => {
    if (value === null) return;
    params.push(value);
    where.push(condition(`$${params.length}`));
  };
  add(query.delivery, (p) => `o.delivery = ${p}`);
  add(query.execution, (p) => `o.execution = ${p}`);
  add(query.control, (p) => `o.control = ${p}`);
  // strpos has no wildcards, so % and _ are ordinary characters
  add(
    query.q,
    (
      p,
    ) => `(strpos(lower(t.title), lower(${p})) > 0 OR strpos(lower(t.object_code), lower(${p})) > 0
             OR strpos(o.id::text, lower(${p})) > 0)`,
  );
  if (query.cursor) {
    params.push(query.cursor.at, query.cursor.id);
    where.push(
      `(o.created_at, o.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
    );
  }
  const { rows } = await db.query<OperationSummaryRow & { cursor_at: string }>(
    `SELECT ${COLUMNS}, ${cursorTime('o.created_at')} AS cursor_at ${FROM}
     WHERE ${where.join(' AND ')} ORDER BY o.created_at DESC, o.id DESC LIMIT $1`,
    params,
  );
  return toPage('operations', rows, query.limit, ({ cursor_at: _, ...row }) => toSummary(row));
}

/** One moment of the database for all parts of the card. */
export const getCard = (pool: Pool, id: string) =>
  withTx(pool, async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return readCard(tx, id);
  });

/** Everything about one operation, or null. Commands return it as `current`. */
export async function readCard(tx: PoolClient, id: string) {
  const { rows } = await tx.query<OperationSummaryRow & { instructions: string }>(
    `SELECT ${COLUMNS}, t.instructions ${FROM} WHERE o.id = $1`,
    [id],
  );
  if (!rows[0]) return null;
  const attempts = await tx.query(
    `SELECT attempt_id, number, started_at, finished_at, outcome, code, response_excerpt
     FROM delivery_attempts WHERE operation_id = $1 ORDER BY number`,
    [id],
  );
  const actions = await tx.query(
    `SELECT a.id, a.command, u.name AS actor, a.reason, a.version_before::int AS version_before,
            a.created_at
     FROM operator_actions a JOIN users u ON u.id = a.actor_id
     WHERE a.target_type = 'operation' AND a.target_id = $1 ORDER BY a.created_at, a.id`,
    [id],
  );
  const history = await tx.query<{ user_name: string | null; actor_name: string | null }>(
    `SELECT l.id::int AS id, l.at, l.entity, l.entity_id, l.action, l.source, l.reason, l.before,
            l.after, l.actor_name, u.name AS user_name
     FROM audit_log l LEFT JOIN users u ON u.id = l.actor_id
     WHERE l.operation_id = $1 ORDER BY l.id`,
    [id],
  );
  const problems = await readProblems(tx, 'o.id = $1', id);
  return {
    ...toSummary(rows[0]),
    problems,
    /** Of the oldest problem that has one. */
    recommended_command: problems.find((p) => p.recommended_command)?.recommended_command ?? null,
    attempts: attempts.rows,
    events: await readMessages(tx, 'e.operation_id = $1::text', id),
    actions: actions.rows,
    discrepancies: await readDiscrepancies(tx, 'd.operation_id = $1', id),
    history: history.rows.map(({ user_name, actor_name, ...row }) => ({
      ...row,
      actor: actorName({ user_name, actor_name }),
    })),
  };
}

type DiscrepancyRow = {
  id: string;
  external_operation_id: string;
  operation_id: string | null;
  /** Of our operation: the queue hides the discrepancies of a released one. */
  control: Control | null;
  kind: DiscrepancyKind;
  status: 'open' | 'closed';
  details: unknown;
  opened_at: Date;
  closed_at: Date | null;
  close_reason: string | null;
  row_version: number;
  user_name: string | null;
};
const DISCREPANCIES = `SELECT d.id, d.external_operation_id, d.operation_id, o.control, d.kind,
    d.status, d.details, d.opened_at, d.closed_at, d.close_reason,
    d.row_version::int AS row_version, u.name AS user_name, ${cursorTime('d.opened_at')} AS cursor_at
  FROM discrepancies d LEFT JOIN users u ON u.id = d.closed_by
  LEFT JOIN operations o ON o.id = d.operation_id`;

const toDiscrepancy = ({
  user_name,
  cursor_at: _,
  ...row
}: DiscrepancyRow & { cursor_at: string }) => ({
  ...row,
  reason: discrepancyReason(row.kind),
  closed_by: row.status === 'closed' ? (user_name ?? SYSTEM) : null,
});

export async function readDiscrepancies(
  tx: PoolClient,
  where: 'd.operation_id = $1' | 'd.id = $1',
  id: string,
) {
  const { rows } = await tx.query<DiscrepancyRow & { cursor_at: string }>(
    `${DISCREPANCIES} WHERE ${where} ORDER BY d.opened_at, d.id`,
    [id],
  );
  return rows.map(toDiscrepancy);
}

/** All of them, also those the queue does not show, newest first. */
export async function listDiscrepancies(
  db: Pool,
  { state, kind, cursor, limit }: DiscrepanciesQuery,
) {
  const { rows } = await db.query<DiscrepancyRow & { cursor_at: string }>(
    `${DISCREPANCIES}
     WHERE ($2::text IS NULL OR d.status = $2) AND ($3::text IS NULL OR d.kind = $3)
       AND ($4::timestamptz IS NULL OR (d.opened_at, d.id) < ($4, $5::uuid))
     ORDER BY d.opened_at DESC, d.id DESC LIMIT $1`,
    [limit + 1, state, kind, cursor?.at ?? null, cursor?.id ?? null],
  );
  return toPage('discrepancies', rows, limit, toDiscrepancy);
}

/**
 * One quarantined message with its body, for a person to read before closing it, or null.
 * `problem` is its row in the queue; a closed one has none.
 */
export async function getMessage(pool: Pool, id: string) {
  const [message] = await readMessages(pool, 'e.id = $1', id, MAX_BODY_BYTES);
  if (message?.disposition !== 'quarantined') return null;
  const [problem = null] = await readProblems(pool, 'e.id = $1', id);
  return { ...message, problem };
}

/**
 * Incoming messages with the start of their body, which is only ever shown as text: bytes that
 * are not UTF-8 become U+FFFD.
 */
export async function readMessages(
  tx: Pool | PoolClient,
  where: 'e.operation_id = $1::text' | 'e.id = $1',
  id: string,
  bodyBytes = BODY_EXCERPT,
) {
  const { rows } = await tx.query<{
    id: string;
    event_id: string | null;
    operation_id: string | null;
    disposition: string;
    reason: string | null;
    received_at: Date;
    /** What it says about the operation, if that can be read. */
    reported: { status: ExternalStatus; version: number } | null;
    body: Buffer;
    body_bytes: number;
    closed_at: Date | null;
    closed_by: string | null;
    close_reason: string | null;
    row_version: number;
  }>(
    `SELECT e.id, e.event_id, e.operation_id, e.disposition, e.reason, e.received_at,
            CASE WHEN e.reported_status IS NOT NULL
                 THEN json_build_object('status', e.reported_status, 'version', e.reported_version)
            END AS reported,
            substring(e.raw_body FOR $2) AS body, length(e.raw_body) AS body_bytes, e.closed_at,
            u.name AS closed_by, e.close_reason, e.row_version::int AS row_version
     FROM inbox_events e LEFT JOIN users u ON u.id = e.closed_by
     WHERE ${where} ORDER BY e.received_at, e.id`,
    [id, bodyBytes],
  );
  return rows.map((row) => ({ ...row, body: row.body.toString('utf8') }));
}
