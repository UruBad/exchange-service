import type { Pool, PoolClient } from 'pg';

/**
 * Runs `fn` in one transaction; commits on return, rolls back on throw.
 * If the rollback itself fails (for example after a query timeout the statement may
 * still be running), the client is destroyed instead of being returned to the pool.
 */
export async function withTx<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  let broken: Error | undefined;
  try {
    await tx.query('BEGIN');
    const out = await fn(tx);
    await tx.query('COMMIT');
    return out;
  } catch (err) {
    try {
      await tx.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    tx.release(broken);
  }
}
