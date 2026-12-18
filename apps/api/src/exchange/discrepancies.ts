import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { isUuid } from '../validation.js';
import { type Actor, writeAudit } from './audit.js';
import { canonical } from './canonical.js';
import type { FactSource } from './fact.js';

export const DISCREPANCY_KINDS = [
  'missed_update',
  'missing_externally',
  'unknown_to_us',
  'contradiction',
  'content_mismatch',
  'result_overdue',
] as const;
export type DiscrepancyKind = (typeof DISCREPANCY_KINDS)[number];

export type SystemActor = Extract<Actor, { kind: 'system' }>;

/** What one side knows; null if it knows nothing. `version` is shown but does not identify. */
export type Side = { version?: number; [field: string]: unknown } | null;

const withoutVersion = (side: Side) => side && { ...side, version: undefined };
const fingerprint = (ours: Side, theirs: Side) =>
  createHash('sha256')
    .update(canonical([withoutVersion(ours), withoutVersion(theirs)]))
    .digest('hex');

/**
 * One row per external id, kind and content of the sides. Opens a new row, or again one that the
 * system had closed, with a history record, and returns its id. Returns null if there is nothing
 * to open: a row closed by a person stays closed until the content changes.
 * If the operation is ours, the caller must hold its lock (lockOperation) and take the decision
 * and `ours` from the locked row: otherwise a fact applied meanwhile makes the record false.
 */
export async function openDiscrepancy(
  tx: PoolClient,
  d: {
    externalOperationId: string;
    kind: DiscrepancyKind;
    ours: Side;
    theirs: Side;
    actor: Actor;
    source?: FactSource;
    reason: string;
  },
): Promise<string | null> {
  const id = d.externalOperationId;
  const { rows } = await tx.query<{ id: string; operation_id: string | null; is_new: boolean }>(
    `INSERT INTO discrepancies AS d
       (external_operation_id, operation_id, kind, fingerprint, details, opened_at)
     VALUES ($1, (SELECT id FROM operations WHERE id = $2::uuid), $3, $4, $5, clock_timestamp())
     ON CONFLICT (external_operation_id, kind, fingerprint) DO UPDATE
       SET status = 'open', details = excluded.details, opened_at = excluded.opened_at,
           closed_at = NULL, closed_by_kind = NULL, closed_by = NULL, close_reason = NULL,
           row_version = d.row_version + 1
       WHERE d.status = 'closed' AND d.closed_by_kind = 'system'
     RETURNING id, operation_id, row_version = 1 AS is_new`,
    [
      id,
      isUuid(id) && id === id.toLowerCase() ? id : null,
      d.kind,
      fingerprint(d.ours, d.theirs),
      JSON.stringify({ ours: d.ours, theirs: d.theirs }),
    ],
  );
  const opened = rows[0];
  if (!opened) return null;
  await writeAudit(tx, {
    actor: d.actor,
    entity: 'discrepancy',
    entityId: opened.id,
    event: 'discrepancy_opened',
    operationId: opened.operation_id ?? undefined,
    source: d.source,
    reason: d.reason,
    before: opened.is_new ? undefined : { kind: d.kind, status: 'closed' },
    after: { kind: d.kind, status: 'open' },
  });
  return opened.id;
}

/** Closes the open discrepancies of one kind that a new fact has settled, with a history record. */
export async function closeBySystem(
  tx: PoolClient,
  d: {
    operationId: string;
    kind: DiscrepancyKind;
    /** Stays open. */
    except?: string;
    actor: SystemActor;
    source: FactSource;
    reason: string;
  },
): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `UPDATE discrepancies
     SET status = 'closed', closed_at = clock_timestamp(), closed_by_kind = 'system',
         close_reason = $3, row_version = row_version + 1
     WHERE operation_id = $1 AND kind = $2 AND status = 'open' AND id IS DISTINCT FROM $4::uuid
     RETURNING id`,
    [d.operationId, d.kind, d.reason, d.except ?? null],
  );
  for (const { id } of rows) {
    await writeAudit(tx, {
      actor: d.actor,
      entity: 'discrepancy',
      entityId: id,
      event: 'discrepancy_closed',
      operationId: d.operationId,
      source: d.source,
      reason: d.reason,
      before: { kind: d.kind, status: 'open' },
      after: { kind: d.kind, status: 'closed' },
    });
  }
}
