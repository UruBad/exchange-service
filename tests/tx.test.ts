import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { withTx } from '../apps/api/src/db/tx.js';
import { type Stack, startStack } from './support/stack.js';

let stack: Stack;
let pool: Pool;

beforeAll(async () => {
  stack = await startStack({ emulator: false });
  await stack.appOwnerDb.query('CREATE TABLE tx_probe (id int)');
  // one connection and a short query_timeout: a reused broken client is then unavoidable
  pool = new Pool({
    connectionString: stack.appOwnerDb.options.connectionString,
    max: 1,
    query_timeout: 400,
  });
  pool.on('error', () => {});
});
afterAll(async () => {
  await pool?.end().catch(() => {});
  await stack?.stop();
});

describe('withTx', () => {
  test('клиент после таймаута запроса не возвращается в пул и работа не коммитится', async () => {
    await expect(
      withTx(pool, async (tx) => {
        await tx.query('INSERT INTO tx_probe VALUES (1)');
        await tx.query('SELECT pg_sleep(3)');
      }),
    ).rejects.toThrow(/timeout/i);

    // the next caller must get a clean connection that sees none of the first call's work
    const seen = await withTx(pool, async (tx) => {
      const { rows } = await tx.query('SELECT count(*)::int AS n FROM tx_probe');
      return rows[0].n;
    });
    expect(seen).toBe(0);

    // and the abandoned transaction must never commit afterwards
    await new Promise((r) => setTimeout(r, 3500));
    const { rows } = await stack.appOwnerDb.query('SELECT count(*)::int AS n FROM tx_probe');
    expect(rows[0].n).toBe(0);
  });

  test('успешная транзакция коммитится, ошибка откатывается', async () => {
    await withTx(pool, (tx) => tx.query('INSERT INTO tx_probe VALUES (10)'));
    await expect(
      withTx(pool, async (tx) => {
        await tx.query('INSERT INTO tx_probe VALUES (11)');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const { rows } = await stack.appOwnerDb.query('SELECT id FROM tx_probe ORDER BY id');
    expect(rows.map((r) => r.id)).toEqual([10]);
  });

  test.each(['running', 'idle'])(
    'соединение оборвано внутри транзакции (%s): ошибка вызова, процесс жив, следующая работает',
    async (mode) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', resolve(import.meta.dirname, 'support/tx-terminate-child.ts'), mode],
        {
          env: {
            ...process.env,
            DATABASE_URL: stack.appOwnerDb.options.connectionString as string,
          },
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (b) => {
        stdout += b;
      });
      child.stderr.on('data', (b) => {
        stderr += b;
      });
      const code = await new Promise((ok) => child.once('close', ok));
      expect(code, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ rejected: true, nextWorks: true });
      const { rows } = await stack.appOwnerDb.query('SELECT 1 FROM tx_probe WHERE id = 99');
      expect(rows).toEqual([]);
    },
  );
});
