import type { PoolClient } from 'pg';
import { isUuid } from '../validation.js';
import type { Failure, Result } from './fact.js';

/** The three independent signs of an operation (spec section 4). */
export type Delivery = 'pending' | 'retry_wait' | 'accepted' | 'rejected' | 'needs_help';
export type Execution = 'unconfirmed' | 'running' | 'succeeded' | 'failed';
export type Control = 'active' | 'released';

declare const locked: unique symbol;

/** A row of `operations`. Only lockOperation makes one, so holding it means holding the lock. */
export type OperationRow = {
  id: string;
  task_id: string;
  delivery: Delivery;
  execution: Execution;
  control: Control;
  external_version: number;
  result: Result | null;
  error: Failure | null;
  delivery_reason: string | null;
  released_reason: string | null;
  accepted_at: Date | null;
  confirmed_at: Date | null;
  /** bigint, which pg returns as text */
  row_version: string;
  readonly [locked]: true;
};

/**
 * Every change of an operation starts here. The lock lasts until the end of the transaction;
 * the row is valid until the first change made through it. An external system compares ids as
 * text, so an id written in another case is not ours.
 */
export async function lockOperation(tx: PoolClient, id: string): Promise<OperationRow | null> {
  if (!isUuid(id) || id !== id.toLowerCase()) return null;
  const { rows } = await tx.query<OperationRow>(
    `SELECT id, task_id, delivery, execution, control, external_version, result, error,
            delivery_reason, released_reason, accepted_at, confirmed_at, row_version
     FROM operations WHERE id = $1 FOR NO KEY UPDATE`,
    [id],
  );
  return rows[0] ?? null;
}
