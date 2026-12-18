import { Client } from 'pg';
import { createPool } from '../../apps/api/src/db/pool.js';
import { withTx } from '../../apps/api/src/db/tx.js';

/**
 * Run as a separate process by tests/tx.test.ts: an unhandled connection error must be
 * visible as an exit code. The backend is terminated inside an open transaction, either
 * while a statement is running or while the transaction is idle.
 */
const url = process.env.DATABASE_URL as string;
const whileRunning = process.argv[2] === 'running';
const pool = createPool(url);
const killer = new Client({ connectionString: url });
await killer.connect();

const backend = async (tx: { query: (sql: string) => Promise<{ rows: { pid: number }[] }> }) =>
  (await tx.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;

let terminated: number | undefined;
let rejected = false;
try {
  await withTx(pool, async (tx) => {
    terminated = await backend(tx);
    await tx.query('INSERT INTO tx_probe VALUES (99)');
    const sleeping = whileRunning ? tx.query('SELECT pg_sleep(4)') : null;
    const kill = killer.query('SELECT pg_terminate_backend($1)', [terminated]);
    await Promise.all([sleeping, kill]);
    await new Promise((r) => setTimeout(r, 500)); // the idle connection learns of its end
  });
} catch {
  rejected = true;
}
const next = await withTx(pool, backend);
console.log(JSON.stringify({ rejected, nextWorks: next !== undefined && next !== terminated }));
await killer.end();
await pool.end();
