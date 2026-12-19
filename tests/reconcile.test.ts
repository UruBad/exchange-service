import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';
import { createPool } from '../apps/api/src/db/pool.js';
import { withTx } from '../apps/api/src/db/tx.js';
import { deliverOnce } from '../apps/api/src/exchange/deliver.js';
import { ExternalClient } from '../apps/api/src/exchange/external-client.js';
import { type RunResult, runReconciliation } from '../apps/api/src/reconcile/reconcile.js';
import { takeRunLock } from '../apps/api/src/reconcile/run-lock.js';
import { beginRun } from '../apps/api/src/reconcile/runs.js';
import { type Client, loginAs, type Reply } from './support/client.js';
import { exchangeOf, type Ids } from './support/exchange.js';
import { type Call, type Gateway, startGateway } from './support/gateway.js';
import { latch } from './support/latch.js';
import { applicationIsBlocked } from './support/locks.js';
import { technicalWords } from './support/plain.js';
import { startProxy } from './support/proxy.js';
import { EMULATOR_TOKEN, type Proc, type Stack, startStack } from './support/stack.js';

let stack: Stack;
/** Between the application and the emulator: it can hold or cut a page, never invent one. */
let gateway: Gateway;
let anna: Client;
let olga: Client;
const workers: Proc[] = [];

beforeAll(async () => {
  gateway = await startGateway(() => stack.emulatorUrl);
  stack = await startStack({
    emulatorEnv: { EXECUTION_DELAY_MS: '0', CALLBACK_RETRY_BASE_MS: '50' },
    apiEnv: { EMULATOR_URL: gateway.url, SEND_TIMEOUT_MS: '1000' },
  });
  [anna, olga] = (await Promise.all(['anna', 'olga'].map((l) => loginAs(stack, l)))) as [
    Client,
    Client,
  ];
});
afterAll(async () => {
  await gateway?.close();
  await stack?.stop();
});
beforeEach(async () => {
  gateway.reset();
  await stack.startEmulator();
  expect((await exchange.control('DELETE')).status).toBe(204);
  // a run compares everything there is, so every test starts with nothing
  await stack.emulatorDb.query('TRUNCATE operations, executions, outgoing_events');
  await sql(`TRUNCATE tasks, operations, outbox, delivery_attempts, inbox_events, operator_actions,
                      audit_log, discrepancies, reconciliation_runs CASCADE`);
});
afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.kill('SIGKILL')));
  // whatever path opened a discrepancy, the history names it, the actor and the reason
  const silent = await sql(
    `SELECT d.kind FROM discrepancies d WHERE NOT EXISTS (
       SELECT FROM audit_log l
       WHERE l.entity = 'discrepancy' AND l.entity_id = d.id::text AND l.at >= d.opened_at
         AND l.action = 'discrepancy_opened' AND l.reason ~ '[а-я]'
         AND l.operation_id IS NOT DISTINCT FROM d.operation_id)`,
  );
  expect(silent).toEqual([]);
});

const exchange = exchangeOf(() => ({ stack, client: anna }));
const { create, operation, view, confirmed, inbox, postForeign, releaseEvents } = exchange;
const { delivery } = loadConfig({
  DATABASE_URL: 'postgres://unused',
  EMULATOR_URL: 'http://unused',
  EMULATOR_TOKEN: 'unused',
  CALLBACK_SECRET: 'unused',
});
const client = (timeoutMs = 5000) =>
  new ExternalClient({ url: gateway.url, token: EMULATOR_TOKEN, timeoutMs });
const deliver = (maxAttempts = 10) =>
  deliverOnce({ pool: stack.appDb, client: client(), delivery: { ...delivery, maxAttempts } });
const RECONCILER = { kind: 'system', name: 'reconciler' } as const;
const run = (timeoutMs?: number) =>
  runReconciliation(
    {
      pool: stack.appDb,
      client: client(timeoutMs),
      reconcile: { overdueMs: 600_000, retryMs: 10 },
    },
    { actor: RECONCILER },
  );

type Fields = Record<string, unknown>;
/** 13 s on an idle computer, 100 s on one whose processors are all taken by something else. */
const SLOW_COMPUTER_MS = 400_000;
const sql = async (text: string, values: unknown[] = []) =>
  (await stack.appOwnerDb.query(text, values)).rows;
const theirs = (text: string, id: string) => stack.emulatorDb.query(text, [id]);
const body = <T = Fields>(reply: Reply) => reply.body as T;

const discrepancies = async () =>
  (
    await sql(
      `SELECT external_operation_id AS id, kind, status, closed_by_kind AS by FROM discrepancies
       ORDER BY opened_at, id`,
    )
  ).map((d) => [d.id, d.kind, d.status === 'open' ? 'open' : `closed by ${d.by}`]);
const history = async (id: string) =>
  (await sql('SELECT action FROM audit_log WHERE operation_id = $1 ORDER BY id', [id])).map(
    (r) => r.action as string,
  );
/** Everything an unchanged run must leave as it is. */
const everything = async () => ({
  operations: await sql('SELECT * FROM operations ORDER BY id'),
  discrepancies: await sql('SELECT * FROM discrepancies ORDER BY id'),
  audit: await sql('SELECT * FROM audit_log ORDER BY id'),
});
async function unchangedRun() {
  const before = await everything();
  expect(await run()).toMatchObject({ status: 'completed', fixed: 0, opened: 0 });
  expect(await everything()).toEqual(before);
}
const closeByHand = async (id: string) => {
  const [open] = await sql(
    `SELECT id, row_version::int AS v FROM discrepancies
     WHERE external_operation_id = $1 AND status = 'open'`,
    [id],
  );
  const path = `/api/operator/discrepancies/${open.id}/close`;
  expect((await olga.post(path, { row_version: open.v, reason: 'разобрано' })).status).toBe(200);
};
const release = async (id: string) => {
  await sql(
    `UPDATE operations SET control = 'released', released_reason = 'ждём',
            row_version = row_version + 1 WHERE id = $1`,
    [id],
  );
};
const queued = async (id: string) =>
  body<{ items: Fields[] }>(await olga.get('/api/operator/queue?limit=200')).items.filter(
    (i) => i.operation_id === id,
  );

/** Executed by the emulator and confirmed at ours, with every event received. */
async function done(object_code?: string): Promise<Ids> {
  const ids = await create(object_code);
  expect(await deliver()).toBe('sent');
  await expect.poll(async () => (await operation(ids.operation)).external_version).toBe(3);
  return ids;
}
/** Accepted at ours in version 1; the emulator has finished, and its events are withheld. */
async function accepted(): Promise<Ids> {
  const ids = await create();
  await exchange.withholdEvents();
  expect(await deliver()).toBe('sent');
  await expect
    .poll(async () => (await exchange.outgoing(ids.operation)).map((e) => e.version))
    .toEqual([2, 3]);
  expect(await operation(ids.operation)).toMatchObject({
    delivery: 'accepted',
    external_version: 1,
  });
  return ids;
}
const stillRunning = (id: string) =>
  theirs(
    `UPDATE operations SET status = 'running', version = 2, result = NULL,
            run_after = now() + interval '1 hour' WHERE operation_id = $1`,
    id,
  );
/** Accepted long ago and never finished by the emulator. */
async function overdue(): Promise<Ids> {
  const ids = await accepted();
  await stillRunning(ids.operation);
  await sql(`UPDATE operations SET accepted_at = now() - interval '11 minutes' WHERE id = $1`, [
    ids.operation,
  ]);
  return ids;
}
const forget = (id: string) => theirs('DELETE FROM operations WHERE operation_id = $1', id);
const isList = (call: Call) => call.method === 'GET' && call.path.startsWith('/operations?');

/** Starts a run whose next page has been read by the emulator and waits in the gateway. */
async function heldRun(start: () => Promise<unknown> = run) {
  const arrived = latch<() => void>();
  gateway.handle(async (call) => {
    if (!isList(call)) return call.relay();
    const { status, body: text } = await call.forward();
    gateway.handle((next) => next.relay());
    arrived.open(() => call.answer(status, text));
  });
  const result = start();
  return { result, answer: await arrived.opened };
}

describe('T-15: обратный вызов потерян навсегда', () => {
  async function lost() {
    const ids = await create();
    await exchange.turnOn('drop_event', 1);
    await deliver();
    await expect.poll(async () => (await operation(ids.operation)).execution).toBe('running');
    await expect.poll(async () => (await exchange.executions(ids.task)).length).toBe(1);
    expect((await view(ids.task)).status.text).toBe('Принято, выполняется');
    return ids;
  }

  test('T-15a: результат приносит запрос состояния', async () => {
    const { task, operation: id } = await lost();
    const { row_version } = await operation(id);
    const path = `/api/operator/operations/${id}/query-state`;
    const reply = await olga.post(path, { row_version: Number(row_version) });
    expect(body(reply).outcome).toBe('applied');
    expect((await view(task)).status.text).toBe('Выполнено');
  });

  test('T-15b: результат приносит сверка; пропуск записан и сразу закрыт', async () => {
    const { task, operation: id } = await lost();
    expect(await run()).toEqual({
      runId: expect.any(String),
      status: 'completed',
      compared: 1,
      fixed: 1,
      opened: 0,
    });
    expect((await view(task)).status.text).toBe('Выполнено');
    expect(await discrepancies()).toEqual([[id, 'missed_update', 'closed by system']]);
    expect((await history(id)).slice(-3)).toEqual([
      'fact_applied',
      'discrepancy_opened',
      'discrepancy_closed',
    ]);
    await unchangedRun();
  });

  test('ответ на отправку потерян, нужна помощь: сверка переводит в «принято»', async () => {
    const { task, operation: id } = await create();
    await exchange.turnOn('lose_response_after_execution', 1);
    await exchange.withholdEvents();
    await deliver(1);
    expect((await operation(id)).delivery).toBe('needs_help');
    expect(await run()).toMatchObject({ status: 'completed', fixed: 1 });
    expect(await operation(id)).toMatchObject({ delivery: 'accepted', execution: 'succeeded' });
    expect((await view(task)).status.text).toBe('Выполнено');
    expect(await queued(id)).toEqual([]);
  });
});

describe('T-20: виды расхождений', () => {
  test('у нас принято, у них нет: открыто; нашлась: закрыто системой; пропала снова: открыто', async () => {
    const { operation: id } = await done();
    const { rows } = await theirs('SELECT * FROM operations WHERE operation_id = $1', id);
    await forget(id);
    expect(await run()).toMatchObject({ status: 'completed', compared: 0, opened: 1 });
    expect(await discrepancies()).toEqual([[id, 'missing_externally', 'open']]);
    await unchangedRun();

    const bringBack = () =>
      stack.emulatorDb.query(
        `INSERT INTO operations (operation_id, reference, payload, status, version, result, run_after)
         SELECT $1, $2, $3, $4, $5, $6, now()`,
        ['operation_id', 'reference', 'payload', 'status', 'version', 'result'].map(
          (c) => rows[0][c],
        ),
      );
    await bringBack();
    await run();
    expect(await discrepancies()).toEqual([[id, 'missing_externally', 'closed by system']]);
    await forget(id);
    expect(await run()).toMatchObject({ opened: 1 });
    expect(await discrepancies()).toEqual([[id, 'missing_externally', 'open']]);

    await closeByHand(id);
    await unchangedRun(); // a person has settled it
  });

  test('у них есть, у нас нет: ID любого вида', async () => {
    const { operation: ours } = await done();
    const ids = ['EXT-1', ours.toUpperCase(), randomUUID()];
    for (const id of ids) await postForeign(id);
    expect(await run()).toMatchObject({ status: 'completed', compared: 4, opened: 3 });
    expect((await discrepancies()).map(([id, ...rest]) => [id, ...rest]).sort()).toEqual(
      ids.map((id) => [id, 'unknown_to_us', 'open']).sort(),
    );
    const [found] = await sql(`SELECT * FROM discrepancies WHERE external_operation_id = 'EXT-1'`);
    expect(found).toMatchObject({
      operation_id: null,
      details: { ours: null, theirs: { reference: 'чужое поручение' } },
    });
    await expect
      .poll(async () => (await exchange.received('чужое поручение')).map((o) => o.status))
      .toEqual(Array(3).fill('succeeded'));
    await unchangedRun(); // their progress is not a new discrepancy
    await closeByHand('EXT-1');
    await unchangedRun();
    await theirs(`UPDATE operations SET reference = 'другое' WHERE operation_id = $1`, 'EXT-1');
    expect(await run()).toMatchObject({ opened: 1 });
  });

  test('T-16: другой итог: состояние прежнее; закрытое возвращается только с новыми данными', async () => {
    const { task, operation: id } = await done();
    const before = await operation(id);
    const change = (code: string) =>
      theirs(
        `UPDATE operations SET status = 'failed', version = version + 1, result = NULL,
                error = '{"code":"${code}","message":"нет доступа"}' WHERE operation_id = $1`,
        id,
      );
    await change('E1');
    expect(await run()).toMatchObject({ status: 'completed', opened: 1, fixed: 0 });
    expect(await operation(id)).toEqual(before);
    expect((await view(task)).status.text).toBe('Выполнено');
    expect(await discrepancies()).toEqual([[id, 'contradiction', 'open']]);
    await unchangedRun();
    await closeByHand(id);
    await unchangedRun();
    await change('E2');
    expect(await run()).toMatchObject({ opened: 1 });
    expect((await discrepancies()).map((d) => d[2])).toEqual(['closed by user', 'open']);
  });

  test('они вернулись к прежней версии: противоречие, а не «устарело»', async () => {
    const { operation: id } = await done();
    const before = await operation(id);
    await stillRunning(id);
    expect(await run()).toMatchObject({ status: 'completed', opened: 1 });
    expect(await discrepancies()).toEqual([[id, 'contradiction', 'open']]);
    expect(await operation(id)).toEqual(before);
    expect(await history(id)).not.toContain('fact_stale');
    await unchangedRun();
  });

  test('содержание различается: итог не принят ни сверкой, ни вызовом, ни запросом', async () => {
    const { task, operation: id } = await accepted();
    const before = await operation(id);
    await theirs(
      `UPDATE operations SET payload = jsonb_set(payload, '{title}', '"Другое"')
       WHERE operation_id = $1`,
      id,
    );
    expect(await run()).toMatchObject({ status: 'completed', fixed: 0, opened: 1 });
    expect(await discrepancies()).toEqual([[id, 'content_mismatch', 'open']]);
    const refused = async () => (await history(id)).filter((a) => a === 'fact_not_ours').length;
    expect(await refused()).toBe(1);
    await unchangedRun();

    await releaseEvents(id);
    await expect
      .poll(async () => (await inbox(id)).map((e) => e.disposition))
      .toEqual(['conflict', 'conflict']);
    const query = async () =>
      body(
        await olga.post(`/api/operator/operations/${id}/query-state`, {
          row_version: Number(before.row_version),
        }),
      ).outcome;
    expect(await query()).toBe('conflict');
    await closeByHand(id);
    expect(await query()).toBe('conflict');
    await unchangedRun();
    expect(await refused()).toBe(5);
    expect(await operation(id)).toEqual(before);
    expect((await view(task)).status.text).toBe('Принято, выполняется');
  });

  test('результат просрочен: открыто, инициатор видит задержку; итог закрывает', async () => {
    const { task, operation: id } = await overdue();
    const recent = await accepted();
    await stillRunning(recent.operation);
    expect(await run()).toMatchObject({ status: 'completed', fixed: 2, opened: 1 });
    const found = async () => (await discrepancies()).filter((d) => d[1] === 'result_overdue');
    expect(await found()).toEqual([[id, 'result_overdue', 'open']]);
    expect((await view(task)).status.code).toBe('overdue');
    await unchangedRun();
    await releaseEvents(id);
    await confirmed(task);
    expect(await found()).toEqual([[id, 'result_overdue', 'closed by system']]);
  });

  test('просроченное закрыл человек: то же не возвращается, с новым состоянием возвращается', async () => {
    const { operation: id } = await overdue();
    gateway.handle((call) => call.answer(403, '{}')); // ours is still "unconfirmed"
    expect(await run()).toMatchObject({ status: 'failed', opened: 1 });
    await closeByHand(id);
    expect(await run()).toMatchObject({ status: 'failed', opened: 0 });
    gateway.reset();
    expect(await run()).toMatchObject({ status: 'completed', fixed: 1, opened: 1 }); // "running"
    await closeByHand(id);
    await unchangedRun();
  });
});

describe('операция снята с контроля', () => {
  test.each<[string, string, () => Promise<string>]>([
    [
      'missing_externally',
      'released',
      async () => {
        const { operation: id } = await accepted();
        await forget(id);
        return id;
      },
    ],
    [
      'content_mismatch',
      'released',
      async () => {
        const { operation: id } = await accepted();
        await theirs(`UPDATE operations SET reference = 'иное' WHERE operation_id = $1`, id);
        return id;
      },
    ],
    ['result_overdue', 'released', async () => (await overdue()).operation],
    ['missed_update', 'released', async () => (await accepted()).operation],
    [
      'contradiction',
      'active',
      async () => {
        const { operation: id } = await done();
        await stillRunning(id);
        return id;
      },
    ],
  ])('%s: контроль %s', async (kind, control, make) => {
    const id = await make();
    await release(id);
    expect(await run()).toMatchObject({ status: 'completed' });
    expect((await operation(id)).control).toBe(control);
    expect(await queued(id)).toHaveLength(control === 'active' ? 1 : 0);
    const { items } = body<{ items: Fields[] }>(
      await olga.get(`/api/operator/discrepancies?kind=${kind}`),
    );
    const status = kind === 'missed_update' ? 'closed' : 'open';
    expect(items).toMatchObject([{ operation_id: id, kind, status, control }]);
    const card = body(await olga.get(`/api/operator/operations/${id}`));
    expect((card.discrepancies as Fields[]).map((d) => d.kind)).toContain(kind);
    await unchangedRun();
  });
});

describe('выгрузка', () => {
  /** 500 operations that sort before any of ours fill the first page. */
  const fillFirstPage = () =>
    stack.emulatorDb.query(
      `INSERT INTO operations (operation_id, reference, payload, status, version, result, run_after)
       SELECT '!' || lpad(n::text, 5, '0'), 'чужое', '{"title":"t"}', 'succeeded', 3,
              '{"summary":"s","reference":"r"}', now() FROM generate_series(1, 500) n`,
    );

  test.each<[string, (call: Call, first: string) => void, RegExp]>([
    ['обрыв', (call) => void call.res.destroy(), /Нет связи/],
    ['половина ответа', (call, first) => call.answer(200, first.slice(0, 1000)), /не разобрать/],
    ['указатель повторён', (call, first) => call.answer(200, first), /указатель/],
    [
      'указатель пошёл назад',
      (call, first) => {
        // from there on the pages are honest again, so the export would look whole
        if (call.path.includes('cursor=%2100001')) return void call.relay();
        call.answer(200, JSON.stringify({ ...JSON.parse(first), next_cursor: '!00001' }));
      },
      /указатель/,
    ],
    ['403', (call) => call.answer(403, '{}'), /не отдала/],
  ])(
    'вторая страница, %s: запуск неудачен, «у них нет» не открыто',
    async (_name, spoil, reason) => {
      await fillFirstPage();
      const { operation: gone } = await done();
      await forget(gone);
      const { operation: late } = await accepted(); // on the second page
      let first = '';
      gateway.handle(async (call) => {
        if (!isList(call)) return call.relay();
        if (call.path.includes('cursor=')) return spoil(call, first);
        const page = await call.forward();
        first = page.body;
        call.answer(page.status, page.body);
      });
      const logged = vi.spyOn(console, 'log');
      const result = await run();
      const lines = logged.mock.calls.map(([line]) => JSON.parse(line));
      logged.mockRestore();
      expect(result).toMatchObject({ status: 'failed', fixed: 0, opened: 500 });
      // the code of the failure is only in the log, so the line must lead to the run
      const broken = { msg: 'export broken', run_id: result?.runId, code: expect.any(String) };
      expect(lines.filter((l) => l.msg === 'export broken')).toMatchObject(
        reason.test('указатель') ? [] : [broken],
      );
      const [row] = await sql('SELECT status, error FROM reconciliation_runs');
      expect(row).toMatchObject({ status: 'failed', error: expect.stringMatching(reason) });
      expect(technicalWords(row.error)).toEqual([]);
      expect((await discrepancies()).filter((d) => d[1] !== 'unknown_to_us')).toEqual([]);

      gateway.reset();
      expect(await run()).toMatchObject({
        status: 'completed',
        compared: 501,
        fixed: 1,
        opened: 1,
      });
      expect((await discrepancies()).slice(500).sort()).toEqual(
        [
          [gone, 'missing_externally', 'open'],
          [late, 'missed_update', 'closed by system'],
        ].sort(),
      );
    },
  );

  test('временная ошибка: страница запрошена снова, не больше трёх раз', async () => {
    const { operation: id } = await accepted();
    await exchange.turnOn('unavailable', 2);
    expect(await run()).toMatchObject({ status: 'completed', fixed: 1 });
    expect((await operation(id)).execution).toBe('succeeded');
    await exchange.turnOn('unavailable', null);
    gateway.reset();
    expect(await run()).toMatchObject({ status: 'failed' });
    expect(gateway.calls).toHaveLength(3);
  });

  test('запись не разобрать: остальные применены, запуск неудачен, «у них нет» не открыто', async () => {
    const [bad, good] = [await accepted(), await accepted()];
    await theirs(`UPDATE operations SET payload = '"x"' WHERE operation_id = $1`, bad.operation);
    const { operation: gone } = await done();
    await forget(gone);
    expect(await run()).toMatchObject({ status: 'failed', compared: 1, fixed: 1, opened: 0 });
    expect((await operation(good.operation)).execution).toBe('succeeded');
    expect((await discrepancies()).map((d) => d[1])).toEqual(['missed_update']);
    const [{ error }] = await sql('SELECT error FROM reconciliation_runs');
    expect(error).toMatch(/Не разобрать записей.*1/);
  });

  test('принята после начала запуска: «у них нет» не открыто', async () => {
    const { result, answer } = await heldRun(); // the page has been read without it
    const { operation: id } = await accepted();
    answer();
    expect(await result).toMatchObject({ status: 'completed', compared: 0, opened: 0 });
    expect(await discrepancies()).toEqual([]);
    expect(await run()).toMatchObject({ compared: 1, fixed: 1 });
    expect((await operation(id)).execution).toBe('succeeded');
  });

  test('во время HTTP нет ни транзакции, ни замка операции', async () => {
    const { operation: id } = await accepted();
    const { result, answer } = await heldRun();
    const open = await sql(
      `SELECT query FROM pg_stat_activity WHERE usename = 'app_runtime' AND xact_start IS NOT NULL`,
    );
    await withTx(stack.appOwnerDb, (tx) =>
      tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE NOWAIT', [id]),
    );
    expect(open).toEqual([]);
    answer();
    expect(await result).toMatchObject({ status: 'completed' });
  });

  test('эмулятор недоступен: неудача; открыто только «результат просрочен»', async () => {
    const { operation: late } = await overdue();
    const { operation: gone } = await done();
    await forget(gone);
    await stack.killEmulator();
    expect(await run()).toMatchObject({ status: 'failed', compared: 0, opened: 1 });
    expect(await discrepancies()).toEqual([[late, 'result_overdue', 'open']]);
    const { operation: next } = await create();
    expect(await deliver()).toBe('sent');
    expect((await operation(next)).delivery).toBe('retry_wait');
    await stack.startEmulator();
    await exchange.makeDue(next);
    await deliver();
    expect((await operation(next)).delivery).toBe('accepted');
  });
});

test('БД эмулятора перезапущена во время запуска: неудача без ложных выводов, следующий работает', async () => {
  const { operation: gone } = await done();
  await forget(gone);
  const { operation: late } = await accepted();
  const arrived = latch<Call>();
  gateway.handle((call) => {
    gateway.handle((next) => next.relay());
    arrived.open(call);
  });
  const result = run(15_000);
  const call = await arrived.opened;
  try {
    await stack.stopDb('emulator');
    await call.relay();
    expect(await result).toMatchObject({ status: 'failed', compared: 0, fixed: 0, opened: 0 });
  } finally {
    await stack.startDb('emulator');
  }
  expect(await discrepancies()).toEqual([]);
  const [{ error }] = await sql('SELECT error FROM reconciliation_runs');
  expect(error).toMatch(/Выгрузка оборвалась.*недоступна$/);
  await expect.poll(async () => (await run(15_000))?.status, { timeout: 15_000 }).toBe('completed');
  expect((await operation(late)).execution).toBe('succeeded');
  expect((await discrepancies()).map((d) => d.slice(0, 2)).sort()).toEqual(
    [
      [gone, 'missing_externally'],
      [late, 'missed_update'],
    ].sort(),
  );
});

describe('обратный вызов во время запуска', () => {
  /** The page carries version 2, and the result arrives by callback before it is compared. */
  async function pageIsBehind() {
    const ids = await accepted();
    const { rows } = await theirs(
      'SELECT * FROM operations WHERE operation_id = $1',
      ids.operation,
    );
    await stillRunning(ids.operation);
    const held = await heldRun();
    await stack.emulatorDb.query(
      `UPDATE operations SET status = 'succeeded', version = 3, result = $2
       WHERE operation_id = $1`,
      [ids.operation, rows[0].result],
    );
    return { ...ids, ...held };
  }
  async function nothingLost(task: string, id: string) {
    expect((await view(task)).status.text).toBe('Выполнено');
    expect((await operation(id)).external_version).toBe(3);
    expect(await discrepancies()).toEqual([]);
    expect(await sql(`SELECT action FROM audit_log WHERE actor_name = 'reconciler'`)).toEqual([]);
  }

  test('пришёл раньше сравнения: ни ложного расхождения, ни потери', async () => {
    const { task, operation: id, result, answer } = await pageIsBehind();
    await releaseEvents(id);
    await confirmed(task);
    answer();
    expect(await result).toMatchObject({ status: 'completed', fixed: 0, opened: 0 });
    await nothingLost(task, id);
  });

  test('пришёл в момент сравнения: решает строка под замком', async () => {
    const { task, operation: id, result, answer } = await pageIsBehind();
    await withTx(stack.appOwnerDb, async (tx) => {
      await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE', [id]);
      await releaseEvents(id);
      await applicationIsBlocked(stack.appOwnerDb, 1); // the callback is first
      answer();
      await applicationIsBlocked(stack.appOwnerDb, 2);
    });
    expect(await result).toMatchObject({ status: 'completed', fixed: 0, opened: 0 });
    await nothingLost(task, id);
  });

  test('итог пришёл, пока «просрочено» ждало замка: не открыто', async () => {
    const { task, operation: id } = await overdue();
    gateway.handle((call) => call.answer(403, '{}')); // the export brings nothing
    let result: ReturnType<typeof run> | undefined;
    await withTx(stack.appOwnerDb, async (tx) => {
      await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE', [id]);
      await releaseEvents(id);
      await applicationIsBlocked(stack.appOwnerDb, 1);
      result = run();
      await applicationIsBlocked(stack.appOwnerDb, 2);
    });
    expect(await result).toMatchObject({ status: 'failed', opened: 0 });
    await confirmed(task);
    expect(await discrepancies()).toEqual([]);
  });
});

test('сбой одной операции не мешает остальным, но запуск неудачен', async () => {
  const all = [await accepted(), await accepted(), await accepted()];
  const ids = all.map((o) => o.operation).sort();
  await sql(`CREATE FUNCTION fail_one() RETURNS trigger LANGUAGE plpgsql AS
               $$ BEGIN RAISE EXCEPTION 'broken on purpose'; END $$`);
  await sql(`CREATE TRIGGER fail_one BEFORE UPDATE ON operations FOR EACH ROW
             WHEN (OLD.id = '${ids[1]}') EXECUTE FUNCTION fail_one()`);
  try {
    expect(await run()).toMatchObject({ status: 'failed', compared: 3, fixed: 2, opened: 0 });
  } finally {
    await sql('DROP FUNCTION fail_one CASCADE');
  }
  const states = await Promise.all(ids.map(async (id) => (await operation(id)).execution));
  expect(states).toEqual(['succeeded', 'unconfirmed', 'succeeded']);
  const [{ error }] = await sql('SELECT error FROM reconciliation_runs');
  expect(error).toBe('Не удалось сверить операций: 1');
  expect(await run()).toMatchObject({ status: 'completed', fixed: 1 });
});

describe('один запуск в каждый момент', () => {
  const runs = () => sql('SELECT * FROM reconciliation_runs ORDER BY created_at, id');
  const post = () => olga.post('/api/operator/reconciliation/runs');

  test('20 запросов сразу: один 202, остальные 409 с его данными', async () => {
    const replies = await Promise.all(Array.from({ length: 20 }, post));
    const created = replies.filter((r) => r.status === 202);
    expect(created).toHaveLength(1);
    const own = body(created[0] as Reply);
    expect(own).toEqual({
      id: expect.any(String),
      trigger: 'manual',
      requested_by: 'Ольга Орлова',
      status: 'queued',
      created_at: expect.any(String),
      boundary_at: null,
      finished_at: null,
      compared: null,
      fixed: null,
      opened: null,
      error: null,
    });
    for (const reply of replies.filter((r) => r.status !== 202)) {
      expect(reply.status).toBe(409);
      expect(body(reply)).toEqual({
        code: 'ALREADY_RUNNING',
        message: 'Сверка уже ждёт запуска',
        current: own,
      });
    }
    // the queued run is the one that starts, and its boundary is the real start
    expect(await run()).toMatchObject({ runId: own.id, status: 'completed' });
    const [row] = await runs();
    expect(row.boundary_at.getTime()).toBeGreaterThan(Date.parse(own.created_at as string));
    expect((await post()).status).toBe(202);
  });

  test('второй процесс не начинает и не портит идущий запуск', async () => {
    const { operation: id } = await accepted();
    const { result, answer } = await heldRun();
    expect(await run()).toBeNull();
    const reply = await post();
    expect([reply.status, body(reply)]).toMatchObject([
      409,
      { message: 'Сверка уже идёт', current: { status: 'running', trigger: 'schedule' } },
    ]);
    answer();
    expect(await result).toMatchObject({ status: 'completed', fixed: 1 });
    expect((await runs()).map((r) => r.status)).toEqual(['completed']);
    expect((await operation(id)).execution).toBe('succeeded');
  });

  test('соединение с замком потеряно: запуск остановлен и неудачен, следующий работает', async () => {
    const { operation: id } = await accepted();
    const { result } = await heldRun(); // the page never comes
    const cut = await sql(
      `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted`,
    );
    expect(cut).toHaveLength(1);
    expect(await result).toMatchObject({ status: 'failed', fixed: 0 });
    expect((await runs())[0].error).toMatch(/замком/);
    expect((await operation(id)).execution).toBe('unconfirmed');
    expect(await run()).toMatchObject({ status: 'completed', fixed: 1 });
  });
});

test('другой процесс уже признал запуск неудачным: он не становится удачным', async () => {
  await accepted();
  const { result, answer } = await heldRun();
  // what a worker does that got the lock while the first one has not noticed its loss
  const next = await beginRun(stack.appDb, { actor: RECONCILER });
  answer();
  const first = await result;
  expect(first).toMatchObject({ status: 'failed' });
  const rows = await sql('SELECT id, status, error FROM reconciliation_runs ORDER BY created_at');
  expect(rows).toEqual([
    {
      id: (first as RunResult).runId,
      status: 'failed',
      error: expect.stringMatching(/остановился или потерял соединение с базой/),
    },
    { id: next?.id, status: 'running', error: null },
  ]);
});

describe('соединение с замком', () => {
  const holder = async () =>
    (
      await sql(
        `SELECT a.pid, a.client_port FROM pg_locks l JOIN pg_stat_activity a USING (pid)
         WHERE l.locktype = 'advisory' AND l.granted`,
      )
    )[0];

  test('связь молча пропала: release не ждёт её возвращения', async () => {
    const url = new URL((stack.appDb.options as { connectionString: string }).connectionString);
    const proxy = await startProxy(`http://${url.host}`);
    url.host = new URL(proxy.url).host;
    const pool = createPool(url.href);
    try {
      const lock = await takeRunLock(pool);
      expect(await holder()).toBeDefined();
      proxy.silence();
      const started = Date.now();
      await lock?.release();
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      await pool.end();
      await proxy.close();
    }
  }, 15_000);

  test('сервер сам проверяет, жив ли держатель замка', async () => {
    const lock = await takeRunLock(stack.appDb);
    try {
      const { client_port } = await holder();
      const port = client_port.toString(16).toUpperCase().padStart(4, '0');
      const [{ sockets }] = await sql(
        `SELECT pg_read_file('/proc/net/tcp') || pg_read_file('/proc/net/tcp6') AS sockets`,
      );
      // "02:" is the keepalive timer, then its time left in hundredths of a second
      const left = new RegExp(`:${port} 01 \\S+ 02:([0-9A-F]+)`).exec(sockets)?.[1];
      expect(Number.parseInt(left ?? '', 16)).toBeLessThanOrEqual(1000);
    } finally {
      await lock?.release();
    }
  });
});

describe('процесс worker', () => {
  const start = async (env: Record<string, string> = {}) => {
    const worker = await stack.spawnWorker({
      SCHEDULES: 'on',
      EMULATOR_URL: gateway.url,
      WORKER_POLL_MS: '50',
      ...env,
    });
    workers.push(worker);
    return worker;
  };
  const post = async () => {
    const reply = await olga.post('/api/operator/reconciliation/runs');
    expect(reply.status).toBe(202);
    return body<{ id: string }>(reply).id;
  };
  const runOf = async (id: string) =>
    (await sql('SELECT * FROM reconciliation_runs WHERE id = $1', [id]))[0];

  test('берёт ручной запуск; отправка идёт, пока выгрузка висит', async () => {
    await start();
    const held = latch<Call>();
    gateway.handle((call) => (isList(call) ? held.open(call) : call.relay()));
    const id = await post();
    const call = await held.opened;
    expect((await runOf(id)).status).toBe('running');
    const { task } = await create();
    await confirmed(task);
    expect((await runOf(id)).status).toBe('running');
    await call.relay();
    await expect.poll(async () => (await runOf(id)).status).toBe('completed');
  });

  test('SIGKILL во время запуска: старый помечен неудачным, следующий работает', async () => {
    const { operation: lost } = await accepted();
    const first = await start();
    const held = latch<Call>();
    gateway.handle((call) => (isList(call) ? held.open(call) : call.relay()));
    const old = await post();
    await held.opened;
    await first.kill('SIGKILL');
    expect((await runOf(old)).status).toBe('running');
    expect((await olga.post('/api/operator/reconciliation/runs')).status).toBe(409);

    gateway.reset();
    await start();
    await expect.poll(async () => (await runOf(old)).status).toBe('failed');
    expect(await runOf(old)).toMatchObject({ error: expect.stringMatching(/прерван/) });
    const next = await post();
    await expect.poll(async () => (await runOf(next)).status).toBe('completed');
    expect((await operation(lost)).execution).toBe('succeeded');
  });

  test('БД приложения перезапущена во время запуска: тот же процесс ведёт следующий', async () => {
    const { operation: late } = await accepted();
    const worker = await start({ DB_RETRY_PAUSE_MS: '200' });
    const held = latch<Call>();
    gateway.handle((call) => (isList(call) ? held.open(call) : call.relay()));
    const old = await post();
    await held.opened;
    try {
      await stack.stopDb('app');
    } finally {
      await stack.startDb('app');
    }
    gateway.reset();
    await expect.poll(async () => (await runOf(old)).status, { timeout: 15_000 }).toBe('failed');
    expect((await operation(late)).execution).toBe('unconfirmed');
    await expect
      .poll(async () => (await olga.get('/api/me')).status, { timeout: 15_000 })
      .toBe(200);
    const next = await post();
    await expect
      .poll(async () => (await runOf(next)).status, { timeout: 15_000 })
      .toBe('completed');
    expect((await operation(late)).execution).toBe('succeeded');
    expect(worker.alive()).toBe(true);
  });

  test('SIGTERM во время запуска: процесс не ждёт выгрузку, запуск неудачен', async () => {
    const worker = await start();
    const held = latch<Call>();
    gateway.handle((call) => held.open(call));
    const id = await post();
    await held.opened;
    await worker.kill('SIGTERM');
    expect(await runOf(id)).toMatchObject({
      status: 'failed',
      error: 'Запуск остановлен: процесс завершается',
    });
  });

  test('расписание: запуски идут сами; SCHEDULES=off их выключает', async () => {
    const { task } = await accepted();
    await start({ SCHEDULES: 'off', RECONCILE_INTERVAL_MS: '100', RECONCILE_POLL_MS: '50' });
    await new Promise((ok) => setTimeout(ok, 600));
    expect(await sql('SELECT 1 FROM reconciliation_runs')).toEqual([]);
    await start({ RECONCILE_INTERVAL_MS: '300', RECONCILE_POLL_MS: '50' });
    await confirmed(task);
    const rows = () => sql('SELECT * FROM reconciliation_runs ORDER BY created_at');
    await expect.poll(async () => (await rows()).length).toBeGreaterThan(2);
    const [a, b] = await rows();
    expect(a).toMatchObject({ trigger: 'schedule', status: 'completed', requested_by: null });
    expect(b.boundary_at - a.boundary_at).toBeGreaterThanOrEqual(300);
  });
});

test('5000 операций: запуск целиком, без долгих запросов; повторный ничего не меняет', {
  timeout: SLOW_COMPUTER_MS,
}, async ({ signal, onTestFinished }) => {
  const N = 5000;
  await sql(
    `WITH t AS (INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key,
                                   content_hash, similarity_hash)
       SELECT u.id, 'Осмотр узла ' || n, 'OBJ-1001', repeat('Проверить давление. ', 20),
              gen_random_uuid()::text, 'c', 's'
       FROM users u, generate_series(1, ${N}) n WHERE u.login = 'anna' RETURNING id)
     INSERT INTO operations (task_id, delivery, external_version, accepted_at, execution)
     SELECT id, 'accepted', 2, now() - interval '1 hour', 'running' FROM t`,
  );
  const ours = await sql(
    `SELECT o.id, t.id AS reference, json_build_object('title', t.title,
            'object_code', t.object_code, 'instructions', t.instructions) AS payload
     FROM operations o JOIN tasks t ON t.id = o.task_id`,
  );
  await stack.emulatorDb.query(
    `INSERT INTO operations (operation_id, reference, payload, status, version, result, run_after)
     SELECT x ->> 'id', x ->> 'reference', x -> 'payload', 'succeeded', 3,
            '{"summary":"s","reference":"r"}', now() FROM jsonb_array_elements($1::jsonb) x`,
    [JSON.stringify(ours)],
  );
  // the pool of the worker: a query of 5 s fails there
  const pool = createPool((stack.appDb.options as { connectionString: string }).connectionString);
  const reconcile = { overdueMs: 600_000, retryMs: 10 };
  let running: Promise<RunResult | null> | undefined;
  // out of time, the run stops with the test: left alone, it would spoil the tests after it
  onTestFinished(async () => {
    await running?.catch(() => {});
    await pool.end();
  });
  for (const fixed of [N, 0]) {
    const started = Date.now();
    running = runReconciliation(
      { pool, client: client(), reconcile, signal },
      { actor: RECONCILER },
    );
    expect(await running).toMatchObject({ status: 'completed', compared: N, fixed, opened: 0 });
    console.log(`${N} operations, ${fixed} of them to fix: ${Date.now() - started} ms`);
  }
});

describe('чтение', () => {
  const get = async <T = Fields>(path: string) => {
    const reply = await olga.get(`/api/operator/${path}`);
    expect(reply.status, path).toBe(200);
    return body<T>(reply);
  };
  type Page = { items: Fields[]; next_cursor: string | null };
  async function pages(path: string) {
    const ids: unknown[] = [];
    let cursor = '';
    do {
      const page = await get<Page>(`${path}limit=2${cursor}`);
      ids.push(...page.items.map((i) => i.id));
      cursor = page.next_cursor ? `&cursor=${page.next_cursor}` : '';
    } while (cursor);
    return ids;
  }

  test('расхождения: отборы, страницы, новые сверху; запуски; неверные параметры', async () => {
    const { operation: fixed } = await accepted();
    for (const n of [1, 2, 3]) await postForeign(`EXT-${n}`);
    for (let i = 0; i < 3; i++) await run();
    const { items } = await get<Page>('discrepancies');
    expect(items).toHaveLength(4);
    expect(await pages('discrepancies?')).toEqual(items.map((i) => i.id));
    const times = items.map((i) => Date.parse(i.opened_at as string));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const closed = (await get<Page>('discrepancies?state=closed')).items;
    expect(closed).toEqual([
      {
        id: expect.any(String),
        external_operation_id: fixed,
        operation_id: fixed,
        control: 'active',
        kind: 'missed_update',
        status: 'closed',
        details: {
          ours: { version: 1, delivery: 'accepted', execution: 'unconfirmed' },
          theirs: { version: 3, status: 'succeeded', result: expect.any(Object), error: null },
        },
        reason: expect.any(String),
        opened_at: expect.any(String),
        closed_at: expect.any(String),
        closed_by: 'Система',
        close_reason: expect.any(String),
        row_version: 2,
      },
    ]);
    const unknown = (await get<Page>('discrepancies?state=open&kind=unknown_to_us')).items;
    expect(unknown).toHaveLength(3);
    expect((await get<Page>('discrepancies?state=open&kind=missed_update')).items).toEqual([]);

    const runs = (await get<Page>('reconciliation/runs')).items;
    expect(runs.map((r) => [r.compared, r.fixed, r.opened])).toEqual([
      [4, 0, 0],
      [4, 0, 0],
      [4, 1, 3],
    ]);
    expect(await pages('reconciliation/runs?')).toEqual(runs.map((r) => r.id));
    for (const bad of [
      'discrepancies?state=x',
      'discrepancies?kind=x',
      'discrepancies?cursor=x',
      'reconciliation/runs?limit=0',
    ]) {
      expect((await olga.get(`/api/operator/${bad}`)).status, bad).toBe(400);
    }
  });

  test('показатели: очередь отправки, возраст старейшей, последняя удачная сверка', async () => {
    expect(await get('metrics')).toEqual({
      queue_size: 0,
      oldest_unsent_at: null,
      oldest_unsent_age_s: null,
      last_successful_run_at: null,
      worker_stalled_since: null, // SCHEDULES=off: nobody is expected to work
    });
    await done();
    expect(await run()).toMatchObject({ status: 'completed' });
    const [{ finished_at }] = await sql('SELECT finished_at FROM reconciliation_runs');
    const { operation: old } = await create();
    await create();
    await sql(`UPDATE operations SET created_at = now() - interval '90 seconds' WHERE id = $1`, [
      old,
    ]);
    await exchange.turnOn('unavailable', null);
    expect(await run()).toMatchObject({ status: 'failed' });
    const shown = await get('metrics');
    expect(shown).toMatchObject({
      queue_size: 2,
      oldest_unsent_at: (await operation(old)).created_at.toISOString(),
      last_successful_run_at: finished_at.toISOString(),
    });
    expect(shown.oldest_unsent_age_s).toBeGreaterThanOrEqual(90);
    expect(shown.oldest_unsent_age_s).toBeLessThan(100);
  });
});
