import type { PoolClient } from 'pg';

export type Actor =
  { kind: 'user'; id: string } | { kind: 'system'; name: 'worker' | 'callback' | 'reconciler' };

export type AuditRecord = {
  actor: Actor;
  entity: string;
  entityId: string;
  event: string;
  /** Groups the record into the history of this operation, whatever the entity is. */
  operationId?: string;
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
                            action, reason, before, after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      actor.kind,
      actor.kind === 'user' ? actor.id : null,
      actor.kind === 'system' ? actor.name : null,
      record.entity,
      record.entityId,
      record.operationId ?? null,
      record.event,
      record.reason ?? null,
      json(record.before),
      json(record.after),
    ],
  );
}
