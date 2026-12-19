import { Pool } from 'pg';

/**
 * Both databases of the load stand, and of no other: the address has to be this computer and the
 * server has to carry the name that only load/compose.yaml gives.
 */
export async function openStand(): Promise<{ app: Pool; emulator: Pool }> {
  const app = await open('LOAD_APP_DB', 'postgres://app_owner:app_owner@127.0.0.1:55432/app');
  const emulator = await open(
    'LOAD_EMULATOR_DB',
    'postgres://emulator:emulator@127.0.0.1:55433/emulator',
  );
  return { app, emulator };
}

async function open(name: string, fallback: string): Promise<Pool> {
  const url = new URL(process.env[name] || fallback);
  const refuse = (why: string) => new Error(`${name}: ${why}. Нужен стенд из load/compose.yaml`);
  // pg also takes a host from the parameters
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.search !== '') {
    throw refuse(`чужой адрес ${url.host}${url.search}`);
  }
  const pool = new Pool({ connectionString: url.href, max: 2, connectionTimeoutMillis: 3000 });
  const { rows } = await pool.query<{ cluster_name: string }>('SHOW cluster_name');
  if (rows[0]?.cluster_name !== 'exchange-load') {
    await pool.end();
    throw refuse(`по адресу ${url.host} другая база`);
  }
  return pool;
}

/** What seed.ts writes and check.ts looks for again. */
export const SEEDED_TASKS = 5000;

export const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
