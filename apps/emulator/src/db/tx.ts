import type { Pool, PoolClient } from 'pg';

/**
 * Runs `fn` in one transaction. A client whose rollback failed may still be inside
 * the transaction, so it is destroyed instead of being returned to the pool. The same goes
 * for a client that lost its connection; nobody else listens for that while it is checked out,
 * and an error without a listener would end the process.
 */
export async function withTx<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  let broken: Error | undefined;
  const markBroken = (err: Error) => {
    broken ??= err;
  };
  tx.on('error', markBroken);
  try {
    await tx.query('BEGIN');
    const out = await fn(tx);
    await tx.query('COMMIT');
    return out;
  } catch (err) {
    await tx.query('ROLLBACK').catch(markBroken);
    throw err;
  } finally {
    tx.release(broken);
    // a discarded client may fail once more while closing, so only a healthy one is let go
    if (!broken) tx.off('error', markBroken);
  }
}
