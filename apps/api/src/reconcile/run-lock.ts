import { Client, type Pool } from 'pg';

// Arbitrary constant key, different from the one of the migrations.
const LOCK_KEY = 7_265_002;
/** Whether a live process is running a reconciliation now. */
export const RUN_LOCK_HELD_SQL = `EXISTS (SELECT FROM pg_locks l
  WHERE l.locktype = 'advisory' AND l.granted AND l.classid = 0 AND l.objid = ${LOCK_KEY}
    AND l.objsubid = 1
    AND l.database = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database()))`;
/**
 * A link may be lost without a word to either side. The first probe comes after 5 s of silence. The
 * holder gives up after about 15 s and the server after 20 s, so the lock is not free before the
 * holder knows.
 */
const KEEPALIVE_DELAY_MS = 5_000;
const SERVER_KEEPALIVE = `SET tcp_keepalives_idle = 5; SET tcp_keepalives_interval = 5;
  SET tcp_keepalives_count = 3`;
const RELEASE_TIMEOUT_MS = 2_000;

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
  const client = new Client({
    ...pool.options,
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_DELAY_MS,
  });
  const lost = new AbortController();
  const lose = () => lost.abort(new Error('Потеряно соединение с замком сверки'));
  client.on('error', lose);
  client.on('end', lose);
  const release = async () => {
    // a server out of reach does not answer the goodbye
    const late = setTimeout(() => client.connection.stream.destroy(), RELEASE_TIMEOUT_MS);
    await client.end().catch(() => {});
    clearTimeout(late);
  };
  try {
    await client.connect();
    await client.query(SERVER_KEEPALIVE);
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
