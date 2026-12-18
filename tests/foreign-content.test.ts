import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';
import { withTx } from '../apps/api/src/db/tx.js';
import { deliverOnce } from '../apps/api/src/exchange/deliver.js';
import { ExternalClient } from '../apps/api/src/exchange/external-client.js';
import { type Client, loginAs, type Reply } from './support/client.js';
import { exchangeOf } from './support/exchange.js';
import { type Call, type Gateway, startGateway } from './support/gateway.js';
import { latch } from './support/latch.js';
import { applicationIsBlocked } from './support/locks.js';
import { EMULATOR_TOKEN, type Stack, startStack } from './support/stack.js';

/** Our operation_id stands for another order in the external system (spec section 4). */
let stack: Stack;
let gateway: Gateway;
let anna: Client;
let olga: Client;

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
  await stack.appOwnerDb.query('DELETE FROM outbox');
  expect((await exchange.control('DELETE')).status).toBe(204);
});

const exchange = exchangeOf(() => ({ stack, client: anna }));
const { create, operation, view, inbox, postForeign } = exchange;
const { delivery } = loadConfig({
  DATABASE_URL: 'postgres://unused',
  EMULATOR_URL: 'http://unused',
  EMULATOR_TOKEN: 'unused',
  CALLBACK_SECRET: 'unused',
});
const deliver = () =>
  deliverOnce({
    pool: stack.appDb,
    client: new ExternalClient({ url: gateway.url, token: EMULATOR_TOKEN, timeoutMs: 5000 }),
    delivery,
  });

type Fields = Record<string, unknown>;
const sql = async (text: string, values: unknown[] = []) =>
  (await stack.appOwnerDb.query(text, values)).rows;
const discrepancies = (id: string) =>
  sql('SELECT * FROM discrepancies WHERE external_operation_id = $1 ORDER BY opened_at, id', [id]);
const history = (id: string) =>
  sql('SELECT * FROM audit_log WHERE operation_id = $1 ORDER BY id', [id]);
const refused = async (id: string) =>
  (await history(id)).filter((record) => record.action === 'fact_not_ours');
const queryState = async (id: string) =>
  olga.post(`/api/operator/operations/${id}/query-state`, {
    row_version: Number((await operation(id)).row_version),
  });
const outcome = (reply: Reply) => [reply.status, (reply.body as Fields).outcome];
const queued = async (id: string) =>
  ((await olga.get('/api/operator/queue?limit=200')).body as { items: Fields[] }).items.filter(
    (item) => item.operation_id === id,
  );
const events = async (id: string) => (await inbox(id)).map((e) => e.disposition);

const OURS = {
  title: 'Осмотр узла',
  object_code: 'OBJ-1001',
  instructions: 'Проверить давление',
};

/** The external system has finished another order under our id; its events are withheld. */
async function taken(over: Parameters<typeof postForeign>[1] = {}) {
  const ids = await create();
  await exchange.withholdEvents();
  await postForeign(ids.operation, over);
  await expect
    .poll(async () => (await exchange.outgoing(ids.operation)).map((e) => e.version))
    .toEqual([2, 3]);
  return ids;
}

test('409 на отправку: нужна помощь и расхождение; чужой итог не принимается никаким путём', async () => {
  const { task, operation: id } = await taken();
  expect(await deliver()).toBe('sent');
  const state = await operation(id);
  expect(state).toMatchObject({ delivery: 'needs_help', execution: 'unconfirmed' });
  const [first, ...others] = await discrepancies(id);
  expect(others).toEqual([]);
  expect(first).toMatchObject({ kind: 'content_mismatch', status: 'open', operation_id: id });
  expect(first.details).toEqual({
    ours: { reference: task, payload: OURS },
    theirs: { reference: null, payload: null },
  });
  expect((await history(id)).filter((r) => r.entity === 'discrepancy')).toMatchObject([
    {
      action: 'discrepancy_opened',
      entity_id: first.id,
      actor_name: 'worker',
      reason: expect.stringMatching(/с другим содержанием/),
    },
  ]);

  // by callback
  await exchange.releaseEvents(id);
  await expect.poll(() => events(id)).toEqual(['conflict', 'conflict']);
  expect(await operation(id)).toEqual(state);
  expect(await refused(id)).toMatchObject(Array(2).fill({ source: 'callback' }));
  expect((await refused(id)).map((r) => r.reason)).toContainEqual(
    expect.stringMatching(/выполнено.*не применён.*содержание.*чужого поручения/),
  );

  // by a state query, which also tells what the other content is
  expect(outcome(await queryState(id))).toEqual([200, 'conflict']);
  expect(await operation(id)).toEqual(state);
  expect((await refused(id)).at(-1)).toMatchObject({ source: 'state_query', actor_kind: 'user' });
  const found = await discrepancies(id);
  expect(found.map((d) => [d.kind, d.status, d.closed_by_kind])).toEqual([
    ['content_mismatch', 'closed', 'system'],
    ['content_mismatch', 'open', null],
  ]);
  expect(found[1].details.theirs).toEqual({
    reference: 'чужое поручение',
    payload: { ...OURS, title: 'Другая работа' },
  });

  // and after a person has closed it
  const closed = await olga.post(`/api/operator/discrepancies/${found[1].id}/close`, {
    row_version: 1,
    reason: 'это не наша операция',
  });
  expect(closed.status).toBe(200);
  expect(outcome(await queryState(id))).toEqual([200, 'conflict']);
  await sql(`UPDATE operations SET delivery = 'pending' WHERE id = $1`, [id]);
  await sql('INSERT INTO outbox (operation_id) VALUES ($1)', [id]);
  expect(await deliver()).toBe('sent'); // 409 again brings nothing new
  expect(await operation(id)).toMatchObject({ delivery: 'needs_help', external_version: 0 });
  expect((await discrepancies(id)).map((d) => d.status)).toEqual(['closed', 'closed']);
  expect((await view(task)).status.text).toBe('Есть проблема с отправкой, разбирается оператор');
});

test.each<[string, (task: string) => Fields]>([
  ['другое поручение с тем же текстом', () => ({ payload: OURS })],
  ['другой текст с тем же номером задания', (task) => ({ reference: task })],
])('запрос состояния: %s', async (_name, over) => {
  const ids = await create();
  await exchange.withholdEvents();
  await postForeign(ids.operation, over(ids.task));
  await expect.poll(async () => (await exchange.outgoing(ids.operation)).length).toBe(2);
  const before = await operation(ids.operation);
  expect(outcome(await queryState(ids.operation))).toEqual([200, 'conflict']);
  expect(await operation(ids.operation)).toEqual(before);
  expect(await discrepancies(ids.operation)).toMatchObject([
    { kind: 'content_mismatch', status: 'open' },
  ]);
  expect(await refused(ids.operation)).toHaveLength(1);
  const opened = (await history(ids.operation)).find((r) => r.action === 'discrepancy_opened');
  expect(opened).toMatchObject({ actor_kind: 'user', source: 'state_query' });
});

test('409 опоздал: операция уже принята по обратному вызову, итог всё равно не наш', async () => {
  const { task, operation: id } = await create();
  await exchange.turnOn('delay_event', 1, { ms: 3_600_000 }); // the result waits, "running" does not
  await postForeign(id);
  const arrived = latch<Call>();
  gateway.handle((call) => arrived.open(call));
  const done = deliver();
  const call = await arrived.opened;
  await expect.poll(async () => (await operation(id)).execution).toBe('running');
  await call.relay();
  await done;
  expect(await operation(id)).toMatchObject({ delivery: 'accepted', execution: 'running' });
  expect(await discrepancies(id)).toMatchObject([{ kind: 'content_mismatch', status: 'open' }]);

  await exchange.releaseEvents(id);
  await expect.poll(() => events(id)).toEqual(['applied', 'conflict']);
  expect((await view(task)).status.text).toBe('Принято, выполняется');
});

test('409 и обратный вызов с итогом одновременно: проверка под замком операции', async () => {
  const { task, operation: id } = await taken();
  const arrived = latch<Call>();
  gateway.handle((call) => arrived.open(call));
  const done = deliver();
  const call = await arrived.opened;
  await withTx(stack.appOwnerDb, async (tx) => {
    await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE', [id]);
    await call.relay();
    await applicationIsBlocked(stack.appOwnerDb, 1);
    await exchange.releaseEvents(id); // waits for the same lock, behind the 409
    await applicationIsBlocked(stack.appOwnerDb, 2);
  });
  await done;
  await expect.poll(() => events(id)).toEqual(['conflict', 'conflict']);
  expect((await operation(id)).execution).toBe('unconfirmed');
  expect((await view(task)).status.text).not.toBe('Выполнено');
});

test('снятая с контроля: расхождение открыто, контроль не возвращается, в очереди нет', async () => {
  const { operation: id } = await taken();
  await sql(
    `UPDATE operations SET delivery = 'needs_help', control = 'released', released_reason = 'р'
     WHERE id = $1`,
    [id],
  );
  expect(outcome(await queryState(id))).toEqual([200, 'conflict']);
  expect(await operation(id)).toMatchObject({ control: 'released', released_reason: 'р' });
  expect(await queued(id)).toEqual([]);
  const card = (await olga.get(`/api/operator/operations/${id}`)).body as Fields;
  expect(card.discrepancies).toMatchObject([{ kind: 'content_mismatch', status: 'open' }]);
});

describe('совет', () => {
  test('повтор и запрос состояния не предлагаются, даже если операции там уже нет', async () => {
    const { operation: id } = await taken();
    await deliver();
    await sql(
      `INSERT INTO inbox_events (event_id, operation_id, raw_body, disposition, reason)
       VALUES ($1, $2, 'x', 'quarantined', 'Состояние операции в сообщении не разобрать')`,
      [randomUUID(), id],
    );
    const check = async (types: string[]) => {
      const items = await queued(id);
      expect(items.map((i) => i.type).sort()).toEqual(types);
      for (const { recommended_action: text } of items) {
        expect(text).not.toMatch(/повторите отправку|запросите состояние/i);
        expect(text).toMatch(/владельца внешней системы/);
      }
      return items.find((i) => i.type === 'operation')?.recommended_action;
    };
    expect(await check(['discrepancy', 'inbox', 'operation'])).toMatch(
      /повтор не поможет.*снимите/i,
    );

    // closed, and the other side has dropped its operation: the result still could not be ours
    await sql(
      `UPDATE discrepancies SET status = 'closed', closed_at = now(),
                      closed_by_kind = 'system' WHERE operation_id = $1`,
      [id],
    );
    await stack.emulatorDb.query('DELETE FROM operations WHERE operation_id = $1', [id]);
    expect(outcome(await queryState(id))).toEqual([200, 'not_found']);
    await check(['inbox', 'operation']);
  });
});

test('ответ о состоянии без содержания: неразборчиво, 502', async () => {
  const { operation: id } = await taken();
  const before = await operation(id);
  for (const missing of ['reference', 'payload']) {
    gateway.handle(async (call) => {
      const { [missing]: _cut, ...rest } = JSON.parse((await call.forward()).body);
      call.answer(200, JSON.stringify(rest));
    });
    expect((await queryState(id)).status, missing).toBe(502);
  }
  expect(await operation(id)).toEqual(before);
  expect(await discrepancies(id)).toEqual([]);
});
