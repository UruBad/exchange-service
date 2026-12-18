import type { PoolClient } from 'pg';
import { applyFact, type FactContext, systemActor } from './apply-fact.js';
import { canonical } from './canonical.js';
import { closeBySystem, openDiscrepancy } from './discrepancies.js';
import type { Disposition, ExternalState } from './fact.js';
import type { OperationRow } from './lock.js';

/** Only what we send can differ: the other side may add fields of its own to the payload. */
function comparable({ reference, payload }: ExternalState['content']): ExternalState['content'] {
  const { title, object_code, instructions } = payload as Record<string, unknown>;
  return { reference, payload: { title, object_code, instructions } };
}

const OTHER_CONTENT = 'Под ID нашей операции у внешней системы поручение с другим содержанием';

/** The content we send for this operation, in the form the external system returns it. */
async function ourContent(tx: PoolClient, op: OperationRow): Promise<ExternalState['content']> {
  const { rows } = await tx.query(
    'SELECT title, object_code, instructions FROM tasks WHERE id = $1',
    [op.task_id],
  );
  return { reference: op.task_id, payload: rows[0] };
}

/**
 * Applies what the other side tells about an operation together with its content. Other content
 * opens a discrepancy first, and then applyFact refuses the fact. Same rules for `op` as there.
 */
export async function applyState(
  tx: PoolClient,
  op: OperationRow,
  { fact, content }: ExternalState,
  ctx: FactContext,
): Promise<Disposition> {
  const ours = await ourContent(tx, op);
  const theirs = comparable(content);
  if (canonical(ours) !== canonical(theirs)) {
    const id = await openDiscrepancy(tx, {
      externalOperationId: op.id,
      kind: 'content_mismatch',
      ours,
      theirs,
      ...ctx,
      reason: OTHER_CONTENT,
    });
    if (id) {
      // one that a 409 had opened knew nothing about the content
      await closeBySystem(tx, {
        operationId: op.id,
        kind: 'content_mismatch',
        except: id,
        actor: systemActor(ctx),
        source: ctx.source,
        reason: 'Стало известно другое содержание: открыто новое расхождение',
      });
    }
  }
  return applyFact(tx, op, fact, ctx);
}

/** The answer 409 to a send: the content is other, but not told, so it adds nothing to a known one. */
export async function recordIdConflict(
  tx: PoolClient,
  op: OperationRow,
  ctx: FactContext,
): Promise<void> {
  const { rowCount } = await tx.query(
    `SELECT 1 FROM discrepancies WHERE operation_id = $1 AND kind = 'content_mismatch' LIMIT 1`,
    [op.id],
  );
  if (rowCount) return;
  await openDiscrepancy(tx, {
    externalOperationId: op.id,
    kind: 'content_mismatch',
    ours: await ourContent(tx, op),
    theirs: { reference: null, payload: null },
    ...ctx,
    reason: `${OTHER_CONTENT}: она отказалась принять отправку`,
  });
}
