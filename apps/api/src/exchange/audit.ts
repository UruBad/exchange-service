import type { PoolClient } from 'pg';
import type { FactSource } from './fact.js';

export type Actor =
  { kind: 'user'; id: string } | { kind: 'system'; name: 'worker' | 'callback' | 'reconciler' };

/** Every event the history may hold. `reason` says in words what happened. */
export type AuditEvent =
  | 'task_created'
  | 'delivery_changed'
  | 'fact_applied'
  | 'fact_stale'
  | 'fact_conflict'
  | 'fact_not_ours'
  | 'retry_requested'
  | 'state_requested'
  | 'state_unchanged'
  | 'state_not_found'
  | 'state_query_failed'
  | 'control_released'
  | 'control_returned'
  | 'discrepancy_opened'
  | 'discrepancy_closed'
  | 'message_closed';

export type AuditRecord = {
  actor: Actor;
  entity: string;
  entityId: string;
  event: AuditEvent;
  /** Groups the record into the history of this operation, whatever the entity is. */
  operationId?: string;
  /** The way an external fact reached us, if the record is about one. */
  source?: FactSource;
  reason?: string;
  before?: unknown;
  after?: unknown;
};

const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));

/** Call it in the transaction that makes the change (INV-7). */
export async function writeAudit(tx: PoolClient, record: AuditRecord): Promise<void> {
  const { actor } = record;
  await tx.query(
    `INSERT INTO audit_log (actor_kind, actor_id, actor_name, entity, entity_id, operation_id,
                            action, source, reason, before, after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      actor.kind,
      actor.kind === 'user' ? actor.id : null,
      actor.kind === 'system' ? actor.name : null,
      record.entity,
      record.entityId,
      record.operationId ?? null,
      record.event,
      record.source ?? null,
      record.reason ?? null,
      json(record.before),
      json(record.after),
    ],
  );
}
