import type { Pool, PoolClient } from 'pg';

/**
 * Runs `fn` in one transaction. A client whose rollback failed may still be inside
 * the transaction, so it is destroyed instead of being returned to the pool.
 */
export async function withTx<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  let broken = false;
  try {
    await tx.query('BEGIN');
    const out = await fn(tx);
    await tx.query('COMMIT');
    return out;
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw err;
  } finally {
    tx.release(broken);
  }
}
