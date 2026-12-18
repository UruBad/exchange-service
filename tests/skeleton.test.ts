import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { migrate } from '../apps/api/src/db/migrate.js';
import { type Stack, startStack } from './support/stack.js';

let stack: Stack;

beforeAll(async () => {
  stack = await startStack();
});
afterAll(async () => {
  await stack?.stop();
});

async function status(url: string): Promise<number> {
  try {
    return (await fetch(`${url}/health/ready`)).status;
  } catch {
    return 0;
  }
}

async function waitFor(fn: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function operationId(): Promise<string> {
  const { rows: u } = await stack.appOwnerDb.query(
    `INSERT INTO users (login, name, role, password_hash) VALUES ($1, 'U', 'initiator', 'x') RETURNING id`,
    [`u-${Math.random()}`],
  );
  const { rows: t } = await stack.appOwnerDb.query(
    `INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key, content_hash, similarity_hash)
     VALUES ($1, 't', 'OBJ-1001', 'i', $2, 'h', 's') RETURNING id`,
    [u[0].id, `k-${Math.random()}`],
  );
  const { rows: o } = await stack.appOwnerDb.query(
    'INSERT INTO operations (task_id) VALUES ($1) RETURNING id',
    [t[0].id],
  );
  return o[0].id;
}

describe('skeleton', () => {
  test('health/ready отвечает 200 у api, worker и emulator и 503 без БД', async () => {
    const worker = await stack.spawnWorker();
    expect(worker.pid).toBeGreaterThan(0);
    expect(await status(stack.apiUrl)).toBe(200);
    expect(await status(stack.emulatorUrl)).toBe(200);
    expect(await status(stack.workerUrl as string)).toBe(200);
    expect((await fetch(`${stack.apiUrl}/health/live`)).status).toBe(200);

    try {
      await stack.stopDb('app');
      await stack.stopDb('emulator');
      expect(await waitFor(async () => (await status(stack.apiUrl)) === 503)).toBe(true);
      expect(await waitFor(async () => (await status(stack.workerUrl as string)) === 503)).toBe(
        true,
      );
      expect(await waitFor(async () => (await status(stack.emulatorUrl)) === 503)).toBe(true);
      expect((await fetch(`${stack.apiUrl}/health/live`)).status).toBe(200);

      await stack.startDb('app');
      await stack.startDb('emulator');
      // recovery without restarting any process
      expect(await waitFor(async () => (await status(stack.apiUrl)) === 200)).toBe(true);
      expect(await waitFor(async () => (await status(stack.workerUrl as string)) === 200)).toBe(
        true,
      );
      expect(await waitFor(async () => (await status(stack.emulatorUrl)) === 200)).toBe(true);
    } finally {
      // never leave the shared stack with stopped databases, whatever failed above
      await stack.startDb('app');
      await stack.startDb('emulator');
    }
    await worker.kill('SIGTERM');
  });

  test('повторный запуск migrate ничего не применяет', async () => {
    const owner = stack.appOwnerDb.options.connectionString as string;
    const dir = resolve(import.meta.dirname, '../apps/api/migrations');
    expect(await migrate(owner, dir)).toEqual([]);
    const { rows } = await stack.appOwnerDb.query(
      'SELECT name FROM schema_migrations ORDER BY name',
    );
    expect(rows.length).toBeGreaterThan(0);
  });

  test('migrate применяет только новые файлы под advisory lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mig-'));
    await writeFile(join(dir, '001_a.sql'), 'CREATE TABLE zz_a (id int);');
    await writeFile(join(dir, '002_b.sql'), 'CREATE TABLE zz_b (id int);');
    const owner = stack.appOwnerDb.options.connectionString as string;
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => migrate(owner, dir)));
    expect(results.flat().sort()).toEqual(['001_a.sql', '002_b.sql']);
    await stack.appOwnerDb.query('DROP TABLE zz_a, zz_b');
    await stack.appOwnerDb.query(
      `DELETE FROM schema_migrations WHERE name IN ('001_a.sql','002_b.sql')`,
    );
  });

  test('app_runtime не может изменить audit_log', async () => {
    const opId = await operationId();
    await stack.appDb.query(
      `INSERT INTO audit_log (operation_id, entity, entity_id, actor_kind, actor_name, action)
       VALUES ($1, 'operation', $1::uuid::text, 'system', 'worker', 'test')`,
      [opId],
    );
    const { rows } = await stack.appDb.query('SELECT count(*)::int AS n FROM audit_log');
    expect(rows[0].n).toBeGreaterThan(0);
    await expect(stack.appDb.query(`UPDATE audit_log SET action = 'x'`)).rejects.toMatchObject({
      code: '42501',
    });
    await expect(stack.appDb.query('DELETE FROM audit_log')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(stack.appDb.query('TRUNCATE audit_log')).rejects.toMatchObject({ code: '42501' });
  });

  test('app_runtime не удаляет задания и операции и не меняет содержимое задания', async () => {
    const opId = await operationId();
    const denied = (sql: string, params: unknown[] = []) =>
      expect(stack.appDb.query(sql, params)).rejects.toMatchObject({ code: '42501' });
    await denied('DELETE FROM tasks');
    await denied('DELETE FROM operations WHERE id = $1', [opId]);
    await denied(`UPDATE tasks SET title = 'changed'`);
    await denied('DELETE FROM users');
    await denied(`UPDATE users SET role = 'operator'`);
    await denied(
      `INSERT INTO users (login, name, role, password_hash) VALUES ('x', 'x', 'operator', 'x')`,
    );
    await denied('DELETE FROM operator_actions');
    await denied(`UPDATE operator_actions SET command = 'x'`);
    // what the application really needs stays allowed
    await stack.appDb.query('SELECT count(*) FROM tasks');
    await stack.appDb.query(`UPDATE operations SET row_version = row_version WHERE id = $1`, [
      opId,
    ]);
  });

  test('T-12: «Выполнено» без результата, версии или даты подтверждения отклоняется БД', async () => {
    const opId = await operationId();
    const bad = (sql: string) =>
      expect(stack.appDb.query(sql, [opId])).rejects.toMatchObject({ code: '23514' });
    await bad(`UPDATE operations SET execution = 'succeeded' WHERE id = $1`);
    await bad(
      `UPDATE operations SET execution = 'succeeded', result = '{"summary":"s","reference":"r"}', confirmed_at = now() WHERE id = $1`,
    );
    await bad(
      `UPDATE operations SET execution = 'succeeded', external_version = 2, confirmed_at = now() WHERE id = $1`,
    );
    await bad(`UPDATE operations SET execution = 'failed' WHERE id = $1`);
    // result and version present, confirmation date missing
    await bad(
      `UPDATE operations SET execution = 'succeeded', external_version = 2,
       result = '{"summary":"s","reference":"r"}' WHERE id = $1`,
    );
    // failed with a version but without the confirmation date
    await bad(`UPDATE operations SET execution = 'failed', external_version = 3 WHERE id = $1`);
    await stack.appDb.query(
      `UPDATE operations SET execution = 'succeeded', external_version = 2, confirmed_at = now(),
       result = '{"summary":"s","reference":"r"}' WHERE id = $1`,
      [opId],
    );
  });

  test('схема: состояния ограничены, расхождения уникальны, начальные значения верны', async () => {
    const opId = await operationId();
    const { rows } = await stack.appDb.query(
      'SELECT delivery, execution, control, external_version, row_version FROM operations WHERE id = $1',
      [opId],
    );
    expect(rows[0]).toMatchObject({
      delivery: 'pending',
      execution: 'unconfirmed',
      control: 'active',
      external_version: 0,
    });
    await expect(
      stack.appDb.query(`UPDATE operations SET delivery = 'bogus' WHERE id = $1`, [opId]),
    ).rejects.toMatchObject({ code: '23514' });

    const ins = `INSERT INTO discrepancies (external_operation_id, kind, fingerprint) VALUES ($1, 'missed_update', 'fp')`;
    await stack.appDb.query(ins, ['ext-1']);
    await expect(stack.appDb.query(ins, ['ext-1'])).rejects.toMatchObject({ code: '23505' });
    await expect(
      stack.appDb.query(
        `INSERT INTO discrepancies (kind, fingerprint) VALUES ('missed_update', 'fp')`,
      ),
    ).rejects.toMatchObject({ code: '23502' });

    const { rows: cols } = await stack.appDb.query(
      `SELECT table_name FROM information_schema.columns
       WHERE column_name = 'row_version' AND table_name IN ('operations','discrepancies','inbox_events')`,
    );
    expect(cols.map((c) => c.table_name).sort()).toEqual([
      'discrepancies',
      'inbox_events',
      'operations',
    ]);
    await expect(
      stack.appDb.query(
        `INSERT INTO inbox_events (raw_body, disposition) VALUES ('\\x00ff'::bytea, 'applied')`,
      ),
    ).resolves.toBeDefined();
  });
});
