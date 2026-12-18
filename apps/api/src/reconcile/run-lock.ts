import { Client, type Pool } from 'pg';

// Arbitrary constant key, different from the one of the migrations.
const LOCK_KEY = 7_265_002;

export type RunLock = {
  /** Aborted when the connection is gone, and the lock with it. */
  lost: AbortSignal;
  release(): Promise<void>;
};

/**
 * The right to run a reconciliation, or null if another process has it. A lock of a session needs
 * a connection of its own; PostgreSQL releases it when the holder dies, however that happens.
 */
export async function takeRunLock(pool: Pool): Promise<RunLock | null> {
  const client = new Client({ ...pool.options, keepAlive: true });
  const lost = new AbortController();
  const lose = () => lost.abort(new Error('Потеряно соединение с замком сверки'));
  client.on('error', lose);
  client.on('end', lose);
  const release = () => client.end().catch(() => {});
  try {
    await client.connect();
    const { rows } = await client.query<{ taken: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS taken',
      [LOCK_KEY],
    );
    if (rows[0]?.taken) return { lost: lost.signal, release };
  } catch (err) {
    await release();
    throw err;
  }
  await release();
  return null;
}
