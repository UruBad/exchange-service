import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import type { ReconcileConfig } from '../config.js';
import { withTx } from '../db/tx.js';
import { applyState } from '../exchange/apply-state.js';
import { closeBySystem, openDiscrepancy } from '../exchange/discrepancies.js';
import type { ExternalClient, PageOutcome } from '../exchange/external-client.js';
import type { ExternalState } from '../exchange/fact.js';
import { lockOperation, type OperationRow } from '../exchange/lock.js';
import { takeRunLock } from './run-lock.js';
import { beginRun, type Counts, finishRun, type Trigger } from './runs.js';

export type ReconcileDeps = {
  pool: Pool;
  client: Pick<ExternalClient, 'listOperations'>;
  reconcile: Pick<ReconcileConfig, 'overdueMs' | 'retryMs'>;
  /** Stops the run, which then ends as failed. */
  signal?: AbortSignal;
};
export type RunResult = Counts & { runId: string; status: 'completed' | 'failed' };

const PAGE_ATTEMPTS = 3;
const ACTOR = { kind: 'system', name: 'reconciler' } as const;
const FROM_EXPORT = { source: 'reconciliation', actor: ACTOR } as const;

/**
 * Compares all operations of the external system with ours (spec section 6). Returns null if
 * another process is doing it or if the trigger is not due. Nothing is locked during HTTP, except
 * the right to run; every operation has a transaction of its own.
 */
export async function runReconciliation(
  deps: ReconcileDeps,
  trigger: Trigger,
): Promise<RunResult | null> {
  const lock = await takeRunLock(deps.pool);
  if (!lock) return null;
  try {
    const run = await beginRun(deps.pool, trigger);
    if (!run) return null;
    const signal = AbortSignal.any([lock.lost, ...(deps.signal ? [deps.signal] : [])]);
    return await execute({ ...deps, signal }, run);
  } finally {
    await lock.release();
  }
}

type Deps = ReconcileDeps & { signal: AbortSignal };

async function execute(deps: Deps, run: { id: string; boundaryAt: Date }): Promise<RunResult> {
  const { pool, signal } = deps;
  const problems: string[] = [];
  let compared = 0;
  let failed = 0;
  const lastRecord = await lastAuditId(pool);
  /** One failing operation does not stop the others. */
  const handle = async (id: string, work: (tx: PoolClient) => Promise<void>) => {
    signal.throwIfAborted();
    try {
      await withTx(pool, work);
    } catch (err) {
      failed++;
      log('error', 'operation not reconciled', { operation_id: id, error: String(err) });
    }
  };

  try {
    const versionsBefore = await knownVersions(pool);
    const seen = new Set<string>();
    const exportProblem = await readExport(deps, run.id, async (state) => {
      const id = state.fact.operationId;
      seen.add(id);
      compared++;
      await handle(id, (tx) => compare(tx, state, versionsBefore.get(id) ?? 0));
    });
    if (exportProblem) problems.push(exportProblem);
    else {
      // only a whole export can tell that something is not there
      for (const id of await acceptedOperations(pool)) {
        if (!seen.has(id)) await handle(id, (tx) => recordMissing(tx, id, run.boundaryAt));
      }
    }
    const acceptedBefore = new Date(run.boundaryAt.getTime() - deps.reconcile.overdueMs);
    for (const id of await overdueOperations(pool, acceptedBefore)) {
      await handle(id, (tx) => recordOverdue(tx, id, acceptedBefore));
    }
    signal.throwIfAborted();
  } catch (err) {
    problems.push(`Запуск остановлен: ${signal.aborted ? reasonOf(signal) : 'внутренняя ошибка'}`);
    log('error', 'reconciliation stopped', { run_id: run.id, error: String(err) });
  }
  if (failed > 0) problems.push(`Не удалось сверить операций: ${failed}`);

  const counts = { compared, ...(await changesSince(pool, lastRecord)) };
  const error = problems.length > 0 ? problems.join('. ') : null;
  const recorded = await finishRun(pool, run.id, counts, error);
  const status = error === null && recorded ? 'completed' : 'failed';
  log('info', 'reconciliation finished', { run_id: run.id, status, ...counts });
  return { runId: run.id, ...counts, status };
}

/** Hands over every readable item. Returns why the export is not whole, or null if it is. */
async function readExport(
  deps: Deps,
  runId: string,
  onState: (state: ExternalState) => Promise<void>,
): Promise<string | null> {
  let unreadable = 0;
  let cursor: string | null = null;
  for (;;) {
    const page: PageOutcome = await readPage(deps, cursor);
    if (page.kind !== 'page') {
      log('error', 'export broken', { run_id: runId, kind: page.kind, code: page.code });
      return `Выгрузка оборвалась. ${page.detail}`;
    }
    for (const state of page.states) await onState(state);
    unreadable += page.unreadable;
    const next: string | null = page.nextCursor;
    if (next === null) break;
    // pages go by id, so a cursor that does not grow would lead round in circles
    if (cursor !== null && Buffer.compare(Buffer.from(next), Buffer.from(cursor)) <= 0) {
      return 'Выгрузка оборвалась. Внешняя система повторила указатель страницы';
    }
    cursor = next;
  }
  return unreadable > 0 ? `Не разобрать записей в выгрузке: ${unreadable}` : null;
}

async function readPage(deps: Deps, cursor: string | null): Promise<PageOutcome> {
  for (let attempt = 1; ; attempt++) {
    const page = await deps.client.listOperations(cursor, deps.signal);
    deps.signal.throwIfAborted();
    if (page.kind !== 'transient' || attempt >= PAGE_ATTEMPTS) return page;
    await sleep(deps.reconcile.retryMs * 2 ** (attempt - 1), undefined, { signal: deps.signal });
  }
}

/** `versionBefore`: our version of the operation when the run began. */
async function compare(tx: PoolClient, state: ExternalState, versionBefore: number) {
  const { fact, content } = state;
  const op = await lockOperation(tx, fact.operationId);
  if (!op) {
    await openDiscrepancy(tx, {
      externalOperationId: fact.operationId,
      kind: 'unknown_to_us',
      ours: null,
      theirs: content,
      ...FROM_EXPORT,
      reason: 'Во внешней системе есть операция с этим ID, у нас такой нет',
    });
    return;
  }
  const disposition = await applyState(tx, op, state, { ...FROM_EXPORT, versionBefore });
  if (disposition === 'applied') await recordMissedUpdate(tx, op, state);
}

/** `op` is the operation as it was before the fact. */
async function recordMissedUpdate(tx: PoolClient, op: OperationRow, { fact }: ExternalState) {
  const { version, status, result, error } = fact;
  await openDiscrepancy(tx, {
    externalOperationId: op.id,
    kind: 'missed_update',
    ours: { version: op.external_version, delivery: op.delivery, execution: op.execution },
    theirs: { version, status, result, error },
    ...FROM_EXPORT,
    reason: `Состояние внешней системы новее нашего: версия ${version}, у нас ${op.external_version}`,
  });
  await closeBySystem(tx, {
    operationId: op.id,
    kind: 'missed_update',
    ...FROM_EXPORT,
    reason: 'Сверка применила состояние внешней системы',
  });
}

async function recordMissing(tx: PoolClient, id: string, boundaryAt: Date) {
  const op = await lockOperation(tx, id);
  // one accepted after the run began may be too new for the export
  if (op?.delivery !== 'accepted' || !op.accepted_at || op.accepted_at >= boundaryAt) return;
  await openDiscrepancy(tx, {
    externalOperationId: id,
    kind: 'missing_externally',
    ours: { version: op.external_version, execution: op.execution, accepted_at: op.accepted_at },
    theirs: null,
    ...FROM_EXPORT,
    reason: 'Операция была принята, но в полной выгрузке внешней системы её нет',
  });
}

async function recordOverdue(tx: PoolClient, id: string, acceptedBefore: Date) {
  const op = await lockOperation(tx, id);
  if (op?.delivery !== 'accepted' || !op.accepted_at || op.accepted_at >= acceptedBefore) return;
  if (op.execution === 'succeeded' || op.execution === 'failed') return;
  await openDiscrepancy(tx, {
    externalOperationId: id,
    kind: 'result_overdue',
    ours: { version: op.external_version, execution: op.execution, accepted_at: op.accepted_at },
    theirs: null,
    actor: ACTOR,
    reason: 'Операция принята, но результат не пришёл в срок',
  });
}

/** Only these runs open the two kinds below, so an open one cannot appear meanwhile. */
const NOT_OPEN = (kind: 'missing_externally' | 'result_overdue') => `NOT EXISTS (
  SELECT FROM discrepancies d
  WHERE d.operation_id = o.id AND d.kind = '${kind}' AND d.status = 'open')`;

/** Candidates only: the decision is taken from the locked row. */
async function acceptedOperations(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT o.id FROM operations o
     WHERE o.delivery = 'accepted' AND ${NOT_OPEN('missing_externally')}`,
  );
  return rows.map((row) => row.id);
}

/** Candidates only, as above. */
async function overdueOperations(pool: Pool, acceptedBefore: Date): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT o.id FROM operations o
     WHERE o.delivery = 'accepted' AND o.execution IN ('unconfirmed', 'running')
       AND o.accepted_at < $1 AND ${NOT_OPEN('result_overdue')}`,
    [acceptedBefore],
  );
  return rows.map((row) => row.id);
}

async function knownVersions(pool: Pool): Promise<Map<string, number>> {
  const { rows } = await pool.query<{ id: string; external_version: number }>(
    'SELECT id, external_version FROM operations WHERE external_version > 0',
  );
  return new Map(rows.map((row) => [row.id, row.external_version]));
}

async function lastAuditId(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    'SELECT COALESCE(max(id), 0) AS id FROM audit_log',
  );
  return (rows[0] as { id: string }).id;
}

/** Counted from the history, so a rolled back change is not counted. Only a run acts as ACTOR there. */
async function changesSince(pool: Pool, id: string): Promise<Omit<Counts, 'compared'>> {
  const { rows } = await pool.query<{ fixed: number; opened: number }>(
    `SELECT count(*) FILTER (WHERE action = 'fact_applied')::int AS fixed,
            count(*) FILTER (WHERE action = 'discrepancy_opened'
                               AND after ->> 'kind' <> 'missed_update')::int AS opened
     FROM audit_log WHERE id > $1 AND actor_name = $2`,
    [id, ACTOR.name],
  );
  return rows[0] as { fixed: number; opened: number };
}

const reasonOf = ({ reason }: AbortSignal) =>
  reason instanceof Error && /[а-я]/.test(reason.message) ? reason.message : 'процесс завершается';

const log = (level: 'info' | 'error', msg: string, fields: object) =>
  console.log(JSON.stringify({ level, msg, ...fields }));
