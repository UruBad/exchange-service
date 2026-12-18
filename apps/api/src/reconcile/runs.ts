import type { Pool } from 'pg';
import type { Actor } from '../exchange/audit.js';
import { cursorTime, type PageQuery, toPage } from '../tasks/input.js';

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed';
export type Counts = { compared: number; fixed: number; opened: number };
export type RunView = {
  id: string;
  trigger: 'manual' | 'schedule';
  /** Who asked for it; null for the schedule. */
  requested_by: string | null;
  status: RunStatus;
  created_at: Date;
  /** When it really began: later changes are outside its conclusions. */
  boundary_at: Date | null;
  finished_at: Date | null;
  compared: number | null;
  fixed: number | null;
  opened: number | null;
  error: string | null;
};

/** A run is due `everyMs` after the last one, or after `since` if there has been none. */
export type Schedule = { everyMs: number; since: Date };
/** Who starts a run. With a schedule: only if it is due. */
export type Trigger = { actor: Actor; schedule?: Schedule };

const COLUMNS = `r.id, r.trigger, u.name AS requested_by, r.status, r.created_at, r.boundary_at,
  r.finished_at, r.compared, r.fixed, r.opened, r.error`;
const FROM = 'FROM reconciliation_runs r LEFT JOIN users u ON u.id = r.requested_by';

const DUE = `COALESCE((SELECT max(boundary_at) FROM reconciliation_runs), $1::timestamptz)
  <= clock_timestamp() - $2 * interval '1 millisecond'`;

/** Puts a manual run in the queue of the worker. `created` is false if one is there already. */
export async function requestRun(
  pool: Pool,
  userId: string,
): Promise<{ created: boolean; run: RunView }> {
  for (;;) {
    const { rows: added } = await pool.query<{ id: string }>(
      `INSERT INTO reconciliation_runs (trigger, requested_by) VALUES ('manual', $1)
       ON CONFLICT DO NOTHING RETURNING id`,
      [userId],
    );
    const { rows } = await pool.query<RunView>(
      `SELECT ${COLUMNS} ${FROM}
       WHERE CASE WHEN $1::uuid IS NULL THEN r.status IN ('queued', 'running') ELSE r.id = $1 END`,
      [added[0]?.id ?? null],
    );
    if (rows[0]) return { created: added.length > 0, run: rows[0] };
    // the other run has ended between the two statements
  }
}

/** A cheap question before the lock: is there a run to do, or one to clean up after? */
export async function runWaits(pool: Pool, { since, everyMs }: Schedule): Promise<boolean> {
  const { rows } = await pool.query<{ waits: boolean }>(
    `SELECT ${DUE} OR EXISTS (SELECT FROM reconciliation_runs
                              WHERE status IN ('queued', 'running')) AS waits`,
    [since, everyMs],
  );
  return rows[0]?.waits === true;
}

/**
 * Call it with the run lock: then a row that says "running" belongs to a dead worker. Starts the
 * queued run or, if there is none, the one of the trigger; null if that is not due.
 */
export async function beginRun(
  pool: Pool,
  { actor, schedule }: Trigger,
): Promise<{ id: string; boundaryAt: Date } | null> {
  await pool.query(
    `UPDATE reconciliation_runs SET status = 'failed', finished_at = clock_timestamp(),
            error = 'Запуск прерван: процесс остановился или потерял соединение с базой'
     WHERE status = 'running'`,
  );
  if (actor.kind === 'user') await requestRun(pool, actor.id);
  else {
    await pool.query(
      `INSERT INTO reconciliation_runs (trigger) SELECT 'schedule' WHERE ${DUE}
       ON CONFLICT DO NOTHING`,
      [schedule?.since ?? new Date(0), schedule?.everyMs ?? 0],
    );
  }
  const { rows } = await pool.query<{ id: string; boundary_at: Date }>(
    `UPDATE reconciliation_runs SET status = 'running', boundary_at = clock_timestamp()
     WHERE status = 'queued' RETURNING id, boundary_at`,
  );
  return rows[0] ? { id: rows[0].id, boundaryAt: rows[0].boundary_at } : null;
}

/** Returns false if somebody who got the lock has already declared the run failed. */
export async function finishRun(
  pool: Pool,
  id: string,
  { compared, fixed, opened }: Counts,
  error: string | null,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE reconciliation_runs SET status = $2, finished_at = clock_timestamp(),
            compared = $3, fixed = $4, opened = $5, error = $6
     WHERE id = $1 AND status = 'running'`,
    [id, error === null ? 'completed' : 'failed', compared, fixed, opened, error],
  );
  return rowCount === 1;
}

/** Newest first. */
export async function listRuns(pool: Pool, { cursor, limit }: PageQuery) {
  const after = cursor ? 'WHERE (r.created_at, r.id) < ($2::timestamptz, $3::uuid)' : '';
  const { rows } = await pool.query<RunView & { cursor_at: string }>(
    `SELECT ${COLUMNS}, ${cursorTime('r.created_at')} AS cursor_at ${FROM} ${after}
     ORDER BY r.created_at DESC, r.id DESC LIMIT $1`,
    [limit + 1, ...(cursor ? [cursor.at, cursor.id] : [])],
  );
  return toPage('runs', rows, limit, ({ cursor_at: _, ...run }) => run);
}

/** The state of the exchange (target-design section 8). The queue is the one of sending. */
export async function readMetrics(pool: Pool) {
  const { rows } = await pool.query<{
    queue_size: number;
    oldest_unsent_at: Date | null;
    oldest_unsent_age_s: number | null;
    last_successful_run_at: Date | null;
  }>(
    `SELECT count(*)::int AS queue_size, min(o.created_at) AS oldest_unsent_at,
            floor(extract(epoch FROM clock_timestamp() - min(o.created_at)))::int
              AS oldest_unsent_age_s,
            (SELECT max(finished_at) FROM reconciliation_runs WHERE status = 'completed')
              AS last_successful_run_at
     FROM operations o WHERE o.delivery IN ('pending', 'retry_wait')`,
  );
  return rows[0];
}
