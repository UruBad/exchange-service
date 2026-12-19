import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { CONFIG, type Config } from '../config.js';
import { DB_POOL } from '../db/health.js';
import { RUN_LOCK_HELD_SQL } from '../reconcile/run-lock.js';

/** So many intervals without a reconciliation mean that nobody starts them. */
const MISSED_INTERVALS = 3;

const ms = (parameter: string) => `${parameter} * interval '1 millisecond'`;

/**
 * Sends that nobody takes ($1: the threshold). A live lease or a recent attempt, whatever came of
 * it, means that the worker is there and the queue is only long. Attempts are looked at only if
 * something is overdue, which is rare.
 */
const SENDING = `SELECT GREATEST(due.since, last.at) AS since
  FROM (SELECT min(GREATEST(x.next_attempt_at, x.lease_until)) AS since
        FROM outbox x JOIN operations o ON o.id = x.operation_id
        WHERE o.delivery IN ('pending', 'retry_wait')) due
  CROSS JOIN LATERAL (SELECT max(started_at) AS at FROM delivery_attempts
                      WHERE due.since IS NOT NULL) last
  WHERE GREATEST(due.since, last.at) <= clock_timestamp() - ${ms('$1')}
    AND NOT EXISTS (SELECT FROM outbox WHERE lease_until > clock_timestamp())`;

/**
 * Runs that nobody starts ($2: the interval, $3: the start of this process, for the time before the
 * first run). A failed run counts: the worker was there. So does a long one under way.
 */
const RECONCILIATION = `SELECT last.at + ${ms('$2')} AS since
  FROM (SELECT COALESCE(max(COALESCE(finished_at, boundary_at)), $3::timestamptz) AS at
        FROM reconciliation_runs) last
  WHERE last.at <= clock_timestamp() - ${MISSED_INTERVALS} * ${ms('$2')} AND NOT ${RUN_LOCK_HELD_SQL}`;

/** Notices from overdue work that the worker has stopped: it cannot tell that itself. */
@Injectable()
export class WorkerWatch {
  private readonly startedAt = new Date();

  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(CONFIG)
    private readonly config: Pick<Config, 'reconcile' | 'schedulesEnabled' | 'workerStalledMs'>,
  ) {}

  /** Since when the work has been left undone; null if the worker does it. */
  async stalledSince(startedAt = this.startedAt): Promise<Date | null> {
    const { workerStalledMs, reconcile, schedulesEnabled } = this.config;
    if (!schedulesEnabled) return null; // nobody is expected to do it
    const { rows } = await this.pool.query<{ since: Date | null }>(
      `SELECT min(since) AS since FROM (${SENDING} UNION ALL ${RECONCILIATION}) AS undone`,
      [workerStalledMs, reconcile.intervalMs, startedAt],
    );
    return rows[0]?.since ?? null;
  }
}
