import type { Pool, PoolClient } from 'pg';

/**
 * Runs `fn` in one transaction; commits on return, rolls back on throw.
 * If the rollback itself fails (for example after a query timeout the statement may
 * still be running), the client is destroyed instead of being returned to the pool.
 * The pool does not listen for errors of a client it has handed out, so this function does:
 * a connection lost between two statements must reject the call, not end the process.
 */
export async function withTx<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken ??= err;
  };
  tx.on('error', onError);
  try {
    await tx.query('BEGIN');
    const out = await fn(tx);
    await tx.query('COMMIT');
    return out;
  } catch (err) {
    try {
      await tx.query('ROLLBACK');
    } catch (rollbackErr) {
      broken ??= rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    tx.release(broken);
    // A broken client is never reused and may report a second error while it closes,
    // so it keeps the listener. A healthy one is watched by the pool again.
    if (!broken) tx.off('error', onError);
  }
}
