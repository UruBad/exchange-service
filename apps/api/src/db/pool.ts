import { Pool } from 'pg';

/** Connections of one process; the worker must not run more senders than this. */
export const POOL_SIZE = 10;

/** Pool with an error handler: an idle client killed by a database restart must not crash the process. */
export function createPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    max: POOL_SIZE,
    connectionTimeoutMillis: 2000,
    query_timeout: 5000,
  });
  pool.on('error', (err) => {
    console.error(
      JSON.stringify({ level: 'warn', msg: 'idle pg client error', error: err.message }),
    );
  });
  return pool;
}
