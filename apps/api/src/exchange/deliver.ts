import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { DeliveryConfig } from '../config.js';
import { withTx } from '../db/tx.js';
import { applyFact } from './apply-fact.js';
import { recordIdConflict } from './apply-state.js';
import { type Actor, writeAudit } from './audit.js';
import { nextDelayMs } from './backoff.js';
import type { ExternalClient, OutgoingOperation, SendOutcome, Trace } from './external-client.js';
import { type Delivery, lockOperation, type OperationRow } from './lock.js';

export type DeliverDeps = {
  pool: Pool;
  client: Pick<ExternalClient, 'sendOperation'>;
  delivery: Pick<DeliveryConfig, 'leaseMs' | 'retryBaseMs' | 'retryMaxMs' | 'maxAttempts'>;
  random?: () => number;
};

const WORKER: Actor = { kind: 'system', name: 'worker' };

/** An attempt that has been recorded and may now be sent. Its id is also the lease token. */
type Claim = { attemptId: string; operation: OutgoingOperation };

const ATTEMPT_OUTCOME: Record<SendOutcome['kind'], string> = {
  fact: 'delivered',
  rejected: 'rejected',
  transient: 'transient_error',
  malformed: 'unreadable',
  id_conflict: 'permanent_error',
  refused: 'permanent_error',
};

/**
 * One attempt to deliver one due operation (target-design section 5): claim and count it, send it
 * outside any transaction, record the outcome. A crash in between leaves a lease that expires.
 * 'sent' means an attempt was made, whatever came of it; 'exhausted' means that an interrupted
 * attempt was the last one allowed.
 */
export async function deliverOnce(deps: DeliverDeps): Promise<'sent' | 'idle' | 'exhausted'> {
  const claim = await claimNext(deps);
  if (claim === 'idle' || claim === 'exhausted') return claim;
  const { attemptId, operation } = claim;
  const { trace, ...outcome } = await deps.client.sendOperation(operation, attemptId);
  console.log(
    JSON.stringify({
      level: 'info',
      msg: 'delivery attempt',
      operation_id: operation.operationId,
      attempt_id: attemptId,
      outcome: ATTEMPT_OUTCOME[outcome.kind],
      code: trace.code,
    }),
  );
  await settle(deps, claim, outcome, trace);
  return 'sent';
}

/**
 * Labels attempts whose sender is gone. The claim does it for an operation that is sent again, but
 * one settled by a callback is never claimed, and its attempt would look "in flight" for ever.
 * Only a label: a late answer replaces it, as it does for an attempt abandoned by the claim.
 */
export async function abandonLostAttempts({
  pool,
  delivery,
}: {
  pool: Pool;
  delivery: Pick<DeliveryConfig, 'leaseMs'>;
}): Promise<void> {
  await pool.query(
    `UPDATE delivery_attempts SET outcome = 'abandoned', finished_at = clock_timestamp()
     WHERE attempt_id IN (
       SELECT a.attempt_id FROM delivery_attempts a
       WHERE a.outcome = 'in_flight'
         AND a.started_at <= clock_timestamp() - $1 * interval '1 millisecond'
         AND NOT EXISTS (SELECT FROM outbox b WHERE b.lease_token = a.attempt_id
                         AND b.operation_id = a.operation_id AND b.lease_until > clock_timestamp())
       FOR UPDATE OF a SKIP LOCKED)`,
    [delivery.leaseMs],
  );
}

async function claimNext(deps: DeliverDeps): Promise<Claim | 'idle' | 'exhausted'> {
  for (;;) {
    const claim = await withTx(deps.pool, (tx) => tryClaim(tx, deps));
    // 'lost': another process took the candidate first, so look for the next one
    if (claim !== 'lost') return claim;
  }
}

async function tryClaim(
  tx: PoolClient,
  { delivery: cfg }: DeliverDeps,
): Promise<Claim | 'idle' | 'exhausted' | 'lost'> {
  // The lock is on the operation, as everywhere. A row of the outbox must never be locked first:
  // a callback locks the operation and then deletes that row.
  const { rows: candidates } = await tx.query<{ id: string }>(
    `SELECT operations.id FROM operations JOIN outbox ON outbox.operation_id = operations.id
     WHERE operations.delivery IN ('pending', 'retry_wait') AND outbox.next_attempt_at <= now()
       AND (outbox.lease_until IS NULL OR outbox.lease_until <= now())
     ORDER BY outbox.next_attempt_at LIMIT 1
     FOR NO KEY UPDATE OF operations SKIP LOCKED`,
  );
  if (!candidates[0]) return 'idle';
  const op = await lockOperation(tx, candidates[0].id);
  // The candidate's outbox row was read before the lock and may have been claimed since.
  const { rows } = await tx.query<{ attempts_in_cycle: number; due: boolean }>(
    `SELECT attempts_in_cycle,
            next_attempt_at <= clock_timestamp()
              AND (lease_until IS NULL OR lease_until <= clock_timestamp()) AS due
     FROM outbox WHERE operation_id = $1`,
    [candidates[0].id],
  );
  const queued = rows[0];
  if (!op || !queued?.due) return 'lost';

  await tx.query(
    `UPDATE delivery_attempts SET outcome = 'abandoned', finished_at = clock_timestamp()
     WHERE operation_id = $1 AND outcome = 'in_flight'`,
    [op.id],
  );
  if (queued.attempts_in_cycle >= cfg.maxAttempts) {
    // The sweep may have labelled the attempt before. If the last one was not interrupted, the
    // limit was lowered during the pause and the last error is known.
    const { rows: previous } = await tx.query<{ outcome: string }>(
      `SELECT outcome FROM delivery_attempts WHERE operation_id = $1 ORDER BY number DESC LIMIT 1`,
      [op.id],
    );
    const interrupted = previous[0]?.outcome === 'abandoned';
    const last = interrupted ? 'Последняя прервана, её исход неизвестен' : op.delivery_reason;
    const reason = `${spent(queued.attempts_in_cycle)}. ${last ?? 'Исход неизвестен'}`;
    await changeDelivery(tx, op, 'needs_help', reason);
    return 'exhausted';
  }

  const attemptId = randomUUID();
  await tx.query(
    `UPDATE outbox SET attempts_in_cycle = attempts_in_cycle + 1, lease_token = $2,
            lease_until = clock_timestamp() + $3 * interval '1 millisecond'
     WHERE operation_id = $1`,
    [op.id, attemptId, cfg.leaseMs],
  );
  await tx.query(
    `INSERT INTO delivery_attempts (attempt_id, operation_id, number, started_at)
     SELECT $2, $1, COALESCE(max(number), 0) + 1, clock_timestamp()
     FROM delivery_attempts WHERE operation_id = $1`,
    [op.id, attemptId],
  );
  const { rows: tasks } = await tx.query<OutgoingOperation['payload']>(
    'SELECT title, object_code, instructions FROM tasks WHERE id = $1',
    [op.task_id],
  );
  const payload = tasks[0] as OutgoingOperation['payload'];
  return { attemptId, operation: { operationId: op.id, reference: op.task_id, payload } };
}

async function settle(deps: DeliverDeps, claim: Claim, outcome: SendOutcome, trace: Trace) {
  const { attemptId } = claim;
  await withTx(deps.pool, async (tx) => {
    const op = await lockOperation(tx, claim.operation.operationId);
    if (!op) throw new Error(`operation ${claim.operation.operationId} disappeared`);
    // a late answer also replaces 'abandoned': this is what really happened
    await tx.query(
      `UPDATE delivery_attempts
       SET outcome = $2, code = $3, response_excerpt = $4, finished_at = clock_timestamp()
       WHERE attempt_id = $1`,
      [attemptId, ATTEMPT_OUTCOME[outcome.kind], trace.code, trace.excerpt],
    );
    if (outcome.kind === 'fact') {
      // a fact is true whoever holds the lease
      const context = { source: 'send_response', actor: WORKER } as const;
      const disposition = await applyFact(tx, op, outcome.fact, context);
      // The first fact about an operation is refused only for other content. The next answer would
      // be refused too, so there is nothing to wait for.
      if (disposition !== 'conflict') return;
    }
    if (outcome.kind === 'id_conflict') {
      // also true whoever holds the lease, and an accepted operation must learn it too
      await recordIdConflict(tx, op, { source: 'send_response', actor: WORKER });
    }

    const { rows } = await tx.query<{ attempts_in_cycle: number; lease_token: string | null }>(
      'SELECT attempts_in_cycle, lease_token FROM outbox WHERE operation_id = $1',
      [op.id],
    );
    const queued = rows[0];
    // A later attempt decides now, or a fact has already said that the operation is accepted.
    if (queued?.lease_token !== attemptId || op.delivery === 'accepted') return;

    if (outcome.kind === 'rejected') {
      await changeDelivery(tx, op, 'rejected', outcome.message);
    } else if (outcome.kind === 'fact') {
      await changeDelivery(tx, op, 'needs_help', FACT_REFUSED);
    } else if (outcome.kind !== 'transient') {
      await changeDelivery(tx, op, 'needs_help', outcome.detail);
    } else if (queued.attempts_in_cycle === 0) {
      // While this request was on its way the operator began a new cycle, to which it does not
      // belong: it costs the cycle nothing and does not put off its first attempt.
      await tx.query(
        'UPDATE outbox SET lease_token = NULL, lease_until = NULL WHERE operation_id = $1',
        [op.id],
      );
    } else if (queued.attempts_in_cycle >= deps.delivery.maxAttempts) {
      const reason = `${spent(queued.attempts_in_cycle)}. ${outcome.detail}`;
      await changeDelivery(tx, op, 'needs_help', reason);
    } else {
      await changeDelivery(tx, op, 'retry_wait', outcome.detail);
      const pause = nextDelayMs(
        queued.attempts_in_cycle,
        deps.delivery,
        deps.random ?? Math.random,
      );
      await tx.query(
        `UPDATE outbox SET lease_token = NULL, lease_until = NULL,
                next_attempt_at = clock_timestamp() + $2 * interval '1 millisecond'
         WHERE operation_id = $1`,
        [op.id, pause],
      );
    }
  });
}

const FACT_REFUSED =
  'Внешняя система ответила на отправку, но ответ не применён: раньше для этого ID записано различие в содержании';
const spent = (attempts: number) => `Автоматические попытки кончились (${attempts})`;

/**
 * Changes the delivery sign with a history record. Only a waiting operation stays in the outbox;
 * a new cycle puts it back. row_version grows with the sign, not with every attempt.
 */
async function changeDelivery(
  tx: PoolClient,
  op: OperationRow,
  delivery: Extract<Delivery, 'retry_wait' | 'rejected' | 'needs_help'>,
  reason: string,
): Promise<void> {
  await tx.query(
    `UPDATE operations SET delivery = $2, delivery_reason = $3, updated_at = clock_timestamp(),
            delivery_changed_at = CASE WHEN delivery <> $2 THEN clock_timestamp()
                                       ELSE delivery_changed_at END,
            row_version = row_version + CASE WHEN delivery <> $2 THEN 1 ELSE 0 END
     WHERE id = $1`,
    [op.id, delivery, reason],
  );
  if (delivery !== 'retry_wait') {
    await tx.query('DELETE FROM outbox WHERE operation_id = $1', [op.id]);
  }
  await writeAudit(tx, {
    actor: WORKER,
    entity: 'operation',
    entityId: op.id,
    event: 'delivery_changed',
    operationId: op.id,
    reason,
    before: { delivery: op.delivery, delivery_reason: op.delivery_reason },
    after: { delivery, delivery_reason: reason },
  });
}
