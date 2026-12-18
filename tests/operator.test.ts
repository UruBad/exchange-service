import { createHmac, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';
import { withTx } from '../apps/api/src/db/tx.js';
import { deliverOnce } from '../apps/api/src/exchange/deliver.js';
import {
  closeBySystem,
  type DiscrepancyKind,
  openDiscrepancy,
  type Side,
} from '../apps/api/src/exchange/discrepancies.js';
import { ExternalClient } from '../apps/api/src/exchange/external-client.js';
import { lockOperation } from '../apps/api/src/exchange/lock.js';
import { type Client, loginAs, type Reply, readReply } from './support/client.js';
import { exchangeOf, type Ids } from './support/exchange.js';
import { type Call, type Gateway, startGateway } from './support/gateway.js';
import { latch } from './support/latch.js';
import { applicationIsBlocked } from './support/locks.js';
import { technicalWords } from './support/plain.js';
import { CALLBACK_SECRET, EMULATOR_TOKEN, type Stack, startStack } from './support/stack.js';

let stack: Stack;
/** Between the application (its worker and its api) and the emulator. */
let gateway: Gateway;
let anna: Client;
let olga: Client;
let oleg: Client;

const OLGA = 'Ольга Орлова';
const OLEG = 'Олег Титов';

beforeAll(async () => {
  gateway = await startGateway(() => stack.emulatorUrl);
  stack = await startStack({
    emulatorEnv: { EXECUTION_DELAY_MS: '0', CALLBACK_RETRY_BASE_MS: '50' },
    apiEnv: { EMULATOR_URL: gateway.url, SEND_TIMEOUT_MS: '1000' },
  });
  [anna, olga, oleg] = (await Promise.all(
    ['anna', 'olga', 'oleg'].map((login) => loginAs(stack, login)),
  )) as [Client, Client, Client];
});
afterAll(async () => {
  await gateway?.close();
  await stack?.stop();
});
beforeEach(async () => {
  gateway.reset();
  await stack.appOwnerDb.query('DELETE FROM outbox'); // deliverOnce must not find older operations
  expect((await exchange.control('DELETE')).status).toBe(204);
});

const exchange = exchangeOf(() => ({ stack, client: anna }));
const { create, operation, queue, attempts, makeDue, view, confirmed, executions, received } =
  exchange;

const defaults = loadConfig({
  DATABASE_URL: 'postgres://unused',
  EMULATOR_URL: 'http://unused',
  EMULATOR_TOKEN: 'unused',
  CALLBACK_SECRET: 'unused',
}).delivery;
const deliver = (maxAttempts = 10) =>
  deliverOnce({
    pool: stack.appDb,
    client: new ExternalClient({ url: gateway.url, token: EMULATOR_TOKEN, timeoutMs: 5000 }),
    delivery: { ...defaults, maxAttempts },
    random: () => 0.5,
  });

type Fields = Record<string, unknown>;
type Command = 'retry' | 'query-state' | 'release' | 'return';
type QueueItem = {
  type: 'operation' | 'discrepancy' | 'inbox';
  id: string;
  operation_id: string | null;
  reason: string;
  since: string;
  recommended_action: string;
  title: string | null;
  allowed_actions: Command[];
  recommended_command: Command | null;
  group_retry: boolean;
  open_discrepancies: string[];
  row_version: number;
};
type Card = Fields & {
  id: string;
  row_version: number;
  allowed_actions: Command[];
  open_discrepancies: string[];
  attempts: Fields[];
  events: Fields[];
  actions: Fields[];
  discrepancies: (Fields & { id: string; row_version: number })[];
  problems: QueueItem[];
  recommended_command: Command | null;
  history: (Fields & { action: string; actor: string; reason: string | null })[];
};

const sql = async (text: string, values: unknown[] = []) =>
  (await stack.appOwnerDb.query(text, values)).rows;
const body = <T = Fields>(reply: Reply) => reply.body as T;
const versionOf = async (id: string) => Number((await operation(id)).row_version);
const card = async (id: string) => {
  const reply = await olga.get(`/api/operator/operations/${id}`);
  expect(reply.status).toBe(200);
  return body<Card>(reply);
};
/** The whole request in the operator's hands: `row_version` and `seen` are what the screen shows. */
const send = (
  who: Client,
  id: string,
  command: Command,
  row_version: number,
  reason?: string,
  seen: string[] = [],
) =>
  who.post(`/api/operator/operations/${id}/${command}`, {
    row_version,
    reason,
    ...(command === 'release' && { seen_discrepancies: seen }),
  });
/** The same from a screen that shows this moment. */
const act = async (who: Client, id: string, command: Command, reason?: string) =>
  send(who, id, command, await versionOf(id), reason, (await card(id)).open_discrepancies);
const code = (reply: Reply) => [reply.status, body(reply).code];

/** All pages of the queue. */
async function wholeQueue(params = '', between?: () => Promise<unknown>): Promise<QueueItem[]> {
  const items: QueueItem[] = [];
  let cursor = '';
  do {
    const reply = await olga.get(`/api/operator/queue?${params}${cursor}`);
    expect(reply.status).toBe(200);
    const page = body<{ items: QueueItem[]; next_cursor: string | null }>(reply);
    items.push(...page.items);
    cursor = page.next_cursor ? `&cursor=${page.next_cursor}` : '';
    if (cursor) await between?.();
  } while (cursor);
  return items;
}
const queued = async (id: string) =>
  (await wholeQueue()).filter((i) => i.id === id || i.operation_id === id);

/** A task with its operation in a state set by the owner of the schema, outside the exchange. */
async function seed(state: Fields = {}): Promise<string> {
  const [row] = await sql(
    `WITH t AS (INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key,
                                   content_hash, similarity_hash)
       SELECT id, 'Осмотр узла', 'OBJ-1001', 'Проверить давление', gen_random_uuid()::text, 'c', 's'
       FROM users WHERE login = 'anna' RETURNING id)
     INSERT INTO operations (task_id) SELECT id FROM t RETURNING id`,
  );
  const cols = Object.keys(state);
  if (cols.length > 0) {
    await sql(
      `UPDATE operations SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [row.id, ...Object.values(state)],
    );
  }
  return row.id;
}
const NEEDS_HELP = { delivery: 'needs_help', delivery_reason: 'Нет связи с внешней системой' };
const DONE = { summary: 'Давление в норме', reference: 'R-1' };

/** A real operation whose sending has failed for good. */
async function failed(): Promise<Ids> {
  const ids = await create();
  gateway.handle((call) => call.answer(503, ''));
  expect(await deliver(1)).toBe('sent');
  gateway.reset();
  expect((await operation(ids.operation)).delivery).toBe('needs_help');
  return ids;
}

/** A signed callback, as the external system sends it. */
async function callback(operation_id: unknown, version: number, over: Fields = {}) {
  const raw = JSON.stringify({
    event_id: randomUUID(),
    operation_id,
    version,
    status: 'accepted',
    occurred_at: '2026-12-18T12:00:00.000Z',
    ...over,
  });
  const signature = createHmac('sha256', CALLBACK_SECRET).update(raw).digest('hex');
  return readReply(
    await fetch(`${stack.apiUrl}/api/integration/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': `sha256=${signature}` },
      body: raw,
    }),
  );
}
/** The answer to a state query: the fact and the content of our task. */
const stateOf = async (id: string, over: Fields = {}) =>
  JSON.stringify({
    operation_id: id,
    version: 2,
    status: 'running',
    reference: (await operation(id)).task_id,
    payload: {
      title: 'Осмотр узла',
      object_code: 'OBJ-1001',
      instructions: 'Проверить давление',
    },
    ...over,
  });
const SUCCEEDED = { status: 'succeeded', result: DONE };

/** Opens a discrepancy as the system does: under the lock of the operation, if it is ours. */
async function disagree(id: string, kind: DiscrepancyKind, theirs: Side = { status: 'x' }) {
  await withTx(stack.appDb, async (tx) => {
    await lockOperation(tx, id);
    await openDiscrepancy(tx, {
      externalOperationId: id,
      kind,
      ours: null,
      theirs,
      actor: { kind: 'system', name: 'reconciler' },
      reason: 'открыто проверкой',
    });
  });
  return discrepancy(id, kind);
}
const discrepancy = async (id: string, kind: string) =>
  (
    await sql(
      `SELECT *, row_version::int AS row_version FROM discrepancies
       WHERE external_operation_id = $1 AND kind = $2`,
      [id, kind],
    )
  )[0];
/** A message the application could not apply. */
async function quarantine(operation_id: unknown = randomUUID()) {
  const event_id = randomUUID();
  expect((await callback(operation_id, 1, { event_id, status: 'непонятно' })).status).toBe(202);
  return (await message(event_id)) as Fields & { id: string };
}
const message = async (event_id: unknown) =>
  (
    await sql(
      'SELECT *, row_version::int AS row_version FROM inbox_events WHERE event_id = $1 LIMIT 1',
      [event_id],
    )
  )[0];
const close = (
  who: Client,
  what: 'discrepancies' | 'inbox',
  id: string,
  row_version = 1,
  reason: unknown = 'разобрано',
) => who.post(`/api/operator/${what}/${id}/close`, { row_version, reason });

/** Everything an operator's command must never write (INV-4). */
const facts = async (id: string) =>
  (
    await sql(
      `SELECT execution, external_version, result, error, accepted_at, confirmed_at
       FROM operations WHERE id = $1`,
      [id],
    )
  )[0];
/** What the commands have left about one object. */
const records = async (id: string) => ({
  actions: await sql(
    `SELECT a.command, u.name, a.reason, a.version_before::int AS version_before
     FROM operator_actions a JOIN users u ON u.id = a.actor_id WHERE target_id = $1
     ORDER BY a.created_at`,
    [id],
  ),
  history: await sql(
    `SELECT l.action, u.name, l.reason, l.before, l.after, l.source FROM audit_log l
     LEFT JOIN users u ON u.id = l.actor_id WHERE l.entity_id = $1 ORDER BY l.id`,
    [id],
  ),
});

/**
 * Starts the requests so that they reach the operation in this order: the test holds its lock and
 * each next one starts when the one before is already waiting.
 */
async function inOrder(id: string, ...requests: (() => Promise<Reply>)[]): Promise<Reply[]> {
  const started: Promise<Reply>[] = [];
  await withTx(stack.appOwnerDb, async (tx) => {
    await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE', [id]);
    for (const request of requests) {
      started.push(request());
      await applicationIsBlocked(stack.appOwnerDb, started.length);
    }
  });
  return Promise.all(started);
}

const COMMANDS: Command[] = ['retry', 'query-state', 'release', 'return'];

describe('права', () => {
  const ID = randomUUID();
  const valid = { row_version: 1, reason: 'проверка' };
  const inputOf = (c: Command) => (c === 'release' ? { ...valid, seen_discrepancies: [] } : valid);
  const routes: [string, string, unknown?][] = [
    ['GET', '/api/operator/queue'],
    ['GET', '/api/operator/operations'],
    ['GET', '/api/operator/discrepancies'],
    ['GET', '/api/operator/metrics'],
    ['GET', '/api/operator/reconciliation/runs'],
    ['POST', '/api/operator/reconciliation/runs', {}],
    ['GET', `/api/operator/operations/${ID}`],
    ['GET', `/api/operator/inbox/${ID}`],
    ...COMMANDS.map((c): [string, string, unknown] => [
      'POST',
      `/api/operator/operations/${ID}/${c}`,
      inputOf(c),
    ]),
    [
      'POST',
      '/api/operator/operations/retry-batch',
      { items: [{ id: randomUUID(), row_version: 1 }] },
    ],
    ['POST', `/api/operator/discrepancies/${ID}/close`, valid],
    ['POST', `/api/operator/inbox/${ID}/close`, valid],
  ];

  test.each(routes)('%s %s: гость 401, инициатор 403, чужой экран 409', async (...route) => {
    const [method, path, input] = route;
    const call = async (headers: Record<string, string>) =>
      readReply(
        await fetch(`${stack.apiUrl}${path}`, {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          body: input === undefined ? null : JSON.stringify(input),
        }),
      );
    expect((await call({})).status).toBe(401);
    expect((await call({ cookie: anna.cookie })).status).toBe(403);
    const { id } = body<{ id: string }>(await oleg.get('/api/me'));
    const foreign = await call({ cookie: olga.cookie, 'x-expected-user': id });
    expect(code(foreign)).toEqual([409, 'SESSION_CHANGED']);
  });

  test.each(routes.filter(([, path]) => path.includes(ID)))(
    '%s %s: нет такого: 404',
    async (...r) => {
      const [method, path, input] = r;
      for (const id of [ID, 'не-uuid', '1']) {
        const reply = await olga.request(method, path.replace(ID, encodeURIComponent(id)), input);
        expect(code(reply), id).toEqual([404, 'NOT_FOUND']);
      }
    },
  );
});

describe('поля запроса', () => {
  const badVersions = [undefined, null, 0, -1, 1.5, '1', 1e20, {}];

  test('row_version обязателен и бывает только целым числом', async () => {
    const id = await seed(NEEDS_HELP);
    for (const row_version of badVersions) {
      const reply = await olga.post(`/api/operator/operations/${id}/retry`, { row_version });
      expect(code(reply), String(row_version)).toEqual([400, 'VALIDATION']);
    }
    for (const input of [[], null, { row_version: 1, extra: 1 }]) {
      expect((await olga.post(`/api/operator/operations/${id}/retry`, input)).status).toBe(400);
    }
    expect(await records(id)).toEqual({ actions: [], history: [] });
  });

  test('причина: обязательна для снятия, возврата и закрытия, от 1 до 1000 символов', async () => {
    const id = await seed(NEEDS_HELP);
    const released = await seed({ ...NEEDS_HELP, control: 'released' });
    const found = await disagree(id, 'result_overdue');
    const { id: event } = await quarantine();
    const targets = [
      `operations/${id}/release`,
      `operations/${released}/return`,
      `discrepancies/${found.id}/close`,
      `inbox/${event}/close`,
    ];
    for (const target of targets) {
      const post = (reason: unknown) =>
        olga.post(`/api/operator/${target}`, {
          row_version: 1,
          reason,
          ...(target.endsWith('/release') && { seen_discrepancies: [found.id] }),
        });
      for (const empty of [undefined, null, '', ' \n\t ']) {
        expect(code(await post(empty)), target).toEqual([400, 'REASON_REQUIRED']);
      }
      for (const bad of [5, {}, 'a\0b', '\ud800', 'я'.repeat(1001)]) {
        expect(code(await post(bad)), target).toEqual([400, 'VALIDATION']);
      }
      expect((await post(`  ${'😀'.repeat(1000)} `)).status, target).toBe(200);
    }
    expect((await operation(id)).released_reason).toBe('😀'.repeat(1000));
  });

  test('причина повтора и запроса необязательна, но сохраняется', async () => {
    const id = await seed(NEEDS_HELP);
    expect((await act(olga, id, 'retry', ' связь вернулась ')).status).toBe(200);
    expect((await records(id)).actions).toMatchObject([{ reason: 'связь вернулась' }]);
    expect(code(await act(olga, id, 'query-state', 'я'.repeat(1001)))).toEqual([400, 'VALIDATION']);
  });
});

describe('повторить', () => {
  test('T-07b: лимит исчерпан, связь вернулась: тот же operation_id, «Выполнено»', async () => {
    const { task, operation: id } = await create();
    await exchange.turnOn('unavailable', null);
    for (let i = 0; i < 2; i++) {
      await makeDue(id);
      expect(await deliver(2)).toBe('sent');
    }
    expect((await view(task)).status.code).toBe('needs_help');
    expect(await queue(id)).toBeUndefined();
    expect((await exchange.control('DELETE')).status).toBe(204);

    const before = await versionOf(id);
    const reply = await act(olga, id, 'retry');
    expect(reply.status).toBe(200);
    expect(body<{ current: Card }>(reply).current).toMatchObject({
      id,
      delivery: 'pending',
      delivery_reason: null,
      row_version: before + 1,
      allowed_actions: ['query-state'],
    });
    expect(body<{ current: Card }>(reply).current).toEqual(await card(id));
    expect(await queue(id)).toMatchObject({ attempts_in_cycle: 0, lease_token: null });
    expect(await queued(id)).toEqual([]);

    expect(await deliver(2)).toBe('sent');
    await confirmed(task);
    expect(await received(task)).toMatchObject([{ operation_id: id, post_count: 1 }]);
    expect(await executions(task)).toHaveLength(1);
    expect((await attempts(id)).map((a) => a.number)).toEqual([1, 2, 3]);
  });

  test('ждёт повтора: отправка сразу и новый счёт попыток; попытки не старят экран', async () => {
    const { operation: id } = await create();
    gateway.handle((call) => call.answer(503, ''));
    await deliver();
    const shown = await versionOf(id);
    for (let i = 0; i < 3; i++) {
      await makeDue(id);
      expect(await deliver()).toBe('sent');
    }
    expect(await versionOf(id)).toBe(shown);
    expect(await queue(id)).toMatchObject({ attempts_in_cycle: 4 });
    expect((await queue(id)).due_in).toBeGreaterThan(3);

    expect((await send(olga, id, 'retry', shown)).status).toBe(200);
    expect(await queue(id)).toMatchObject({ attempts_in_cycle: 0 });
    expect((await queue(id)).due_in).toBeLessThanOrEqual(0);
    gateway.reset();
    expect(await deliver()).toBe('sent');
    expect((await operation(id)).delivery).toBe('accepted');
  });

  describe('запрос ещё в пути', () => {
    /** The second attempt is held by the gateway while the operator starts a new cycle. */
    async function retriedInFlight() {
      const { operation: id } = await create();
      gateway.handle((call) => call.answer(503, ''));
      await deliver();
      await makeDue(id);
      const arrived = latch<Call>();
      gateway.handle((call) => arrived.open(call));
      const done = deliver(2); // the last attempt of the old cycle
      const call = await arrived.opened;
      const lease = await queue(id);
      expect((await act(olga, id, 'retry')).status).toBe(200);
      expect(await queue(id)).toMatchObject({
        attempts_in_cycle: 0,
        lease_token: lease.lease_token,
        lease_until: lease.lease_until,
      });
      expect(await deliver(2)).toBe('idle'); // never two senders at once
      expect(gateway.calls).toHaveLength(2);
      return { id, call, done };
    }

    test('он не удался: новый цикл начинается сразу и целиком', async () => {
      const { id, call, done } = await retriedInFlight();
      const before = await operation(id);
      const { history } = await records(id);
      call.answer(503, '');
      await done;
      expect((await attempts(id)).at(-1)).toMatchObject({ number: 2, outcome: 'transient_error' });
      expect(await operation(id)).toEqual(before);
      expect(before.delivery).toBe('pending');
      expect((await records(id)).history).toEqual(history);
      expect(await queue(id)).toMatchObject({ attempts_in_cycle: 0, lease_token: null });
      expect((await queue(id)).due_in).toBeLessThanOrEqual(0);

      gateway.handle((c) => c.answer(503, ''));
      expect(await deliver(2)).toBe('sent');
      expect((await operation(id)).delivery).toBe('retry_wait'); // the first of two
      expect(await queue(id)).toMatchObject({ attempts_in_cycle: 1 });
    });

    test('он удался: принято, из очереди убрано', async () => {
      const { id, call, done } = await retriedInFlight();
      await call.relay();
      await done;
      expect((await operation(id)).delivery).toBe('accepted');
      expect(await queue(id)).toBeUndefined();
      expect(await received((await card(id)).task_id as string)).toMatchObject([{ post_count: 1 }]);
    });

    test.each<[string, number, string, string]>([
      ['неразборчиво', 200, '{', 'needs_help'],
      ['422', 422, '{"code":"X","message":"нет"}', 'rejected'],
    ])('ответ окончательный, %s: он и решает', async (_name, status, text, delivery) => {
      const { id, call, done } = await retriedInFlight();
      call.answer(status, text);
      await done;
      expect((await operation(id)).delivery).toBe(delivery);
      expect(await queue(id)).toBeUndefined();
      expect(await deliver()).toBe('idle');
    });
  });

  test('обратный вызов в тот же момент, оба порядка: у принятой операции нет строки очереди', async () => {
    for (const first of ['callback', 'retry']) {
      const id = await seed(NEEDS_HELP);
      const accept = () => callback(id, 1);
      const retry = () => send(olga, id, 'retry', 1);
      const replies = await inOrder(id, ...(first === 'retry' ? [retry, accept] : [accept, retry]));
      expect(replies.map((r) => r.status)).toEqual(first === 'retry' ? [200, 200] : [200, 409]);
      if (first === 'callback') {
        expect(body(replies[1] as Reply)).toMatchObject({
          code: 'STALE',
          changed_by: 'Внешняя система',
          current: { delivery: 'accepted' },
        });
      }
      expect(await operation(id)).toMatchObject({ delivery: 'accepted', external_version: 1 });
      expect(await queue(id)).toBeUndefined();
      expect(await deliver()).toBe('idle');
    }
  });

  test('T-22b: принятую и снятую повторить нельзя', async () => {
    const { operation: accepted } = await create();
    await exchange.withholdEvents();
    await deliver();
    expect((await operation(accepted)).delivery).toBe('accepted');
    const released = await seed(NEEDS_HELP);
    expect((await act(oleg, released, 'release', 'не наше')).status).toBe(200);
    for (const id of [accepted, released]) {
      const before = await operation(id);
      const reply = await act(olga, id, 'retry');
      expect(code(reply)).toEqual([409, 'NOT_ALLOWED']);
      expect(body(reply).current).toEqual(await card(id));
      expect(await operation(id)).toEqual(before);
      expect(await queue(id)).toBeUndefined();
      expect((await records(id)).actions.filter((a) => a.command === 'retry')).toEqual([]);
    }
  });
});

describe('что разрешено', () => {
  test('все сочетания признаков: таблица спеки, карточка и сами команды согласны', async () => {
    gateway.handle((call) => call.answer(404, '{"code":"NOT_FOUND"}'));
    const deliveries = ['pending', 'retry_wait', 'accepted', 'rejected', 'needs_help'];
    const executionStates: Fields[] = [
      { execution: 'unconfirmed' },
      { execution: 'running' },
      { execution: 'succeeded', result: DONE, external_version: 3, confirmed_at: new Date() },
      { execution: 'failed', external_version: 3, confirmed_at: new Date() },
    ];
    let seen = 0;
    for (const delivery of deliveries) {
      for (const state of executionStates) {
        for (const control of ['active', 'released']) {
          for (const problem of [false, true]) {
            const final = state.execution === 'succeeded' || state.execution === 'failed';
            const active = control === 'active';
            const expected = COMMANDS.filter(
              (c) =>
                ({
                  retry: active && (delivery === 'needs_help' || delivery === 'retry_wait'),
                  'query-state': true,
                  release: active && !final && (delivery === 'needs_help' || problem),
                  return: !active,
                })[c],
            );
            const name = JSON.stringify({ delivery, ...state, control, problem });
            const make = async () => {
              const id = await seed({ delivery, control, ...state });
              if (problem) await disagree(id, 'contradiction');
              return id;
            };
            expect((await card(await make())).allowed_actions, name).toEqual(expected);
            for (const command of COMMANDS) {
              if (command === 'query-state' && seen > 3) continue; // always allowed, slow to ask
              const id = await make();
              const shown = problem ? [(await discrepancy(id, 'contradiction')).id] : [];
              const reply = await send(olga, id, command, 1, 'проверка', shown);
              const allowed = expected.includes(command);
              expect(reply.status, `${command} ${name}`).toBe(allowed ? 200 : 409);
              if (!allowed) expect(body(reply).code).toBe('NOT_ALLOWED');
            }
            seen++;
          }
        }
      }
    }
    expect(seen).toBe(80);
  });
});

describe('снять с контроля и вернуть', () => {
  test('T-09: снято, не подтверждено, в очереди нет; поздний результат даёт «Выполнено»', async () => {
    const { task, operation: id } = await create();
    await exchange.turnOn('malformed_response', 1);
    await exchange.withholdEvents();
    await deliver();
    await disagree(id, 'contradiction');
    expect((await queued(id)).map((i) => i.type).sort()).toEqual(['discrepancy', 'operation']);

    const reply = await act(olga, id, 'release', ' исход выясняем вне системы ');
    expect(reply.status).toBe(200);
    expect(body(reply).current).toMatchObject({
      control: 'released',
      released_reason: 'исход выясняем вне системы',
      execution: 'unconfirmed',
      allowed_actions: ['query-state', 'return'],
    });
    expect(await queued(id)).toEqual([]);
    expect((await view(task)).status).toMatchObject({ code: 'released', tone: 'warning' });

    await expect.poll(async () => (await executions(task)).length).toBe(1); // the late result
    await exchange.releaseEvents(id);
    await confirmed(task);
    expect(await operation(id)).toMatchObject({ control: 'released', execution: 'succeeded' });
    expect(await queued(id)).toEqual([]);
    expect(await executions(task)).toHaveLength(1);
  });

  test('вернуть: снова в очереди с прежним возрастом, вместе с расхождением', async () => {
    const id = await seed(NEEDS_HELP);
    await disagree(id, 'result_overdue');
    const before = await queued(id);
    expect(before).toHaveLength(2);
    await act(olga, id, 'release', 'подождём');
    expect((await act(oleg, id, 'return', 'ответа нет')).status).toBe(200);
    expect(await operation(id)).toMatchObject({ control: 'active', released_reason: null });
    expect((await queued(id)).map(({ row_version: _v, ...i }) => i)).toEqual(
      before.map(({ row_version: _v, ...i }) => i),
    );
    const { actions, history } = await records(id);
    expect(actions).toEqual([
      { command: 'release', name: OLGA, reason: 'подождём', version_before: 1 },
      { command: 'return', name: OLEG, reason: 'ответа нет', version_before: 2 },
    ]);
    expect(history).toMatchObject([
      {
        action: 'control_released',
        name: OLGA,
        reason: 'подождём',
        before: { control: 'active', released_reason: null },
        after: { control: 'released', released_reason: 'подождём' },
      },
      {
        action: 'control_returned',
        name: OLEG,
        reason: 'ответа нет',
        before: { control: 'released', released_reason: 'подождём' },
        after: { control: 'active', released_reason: null },
      },
    ]);
  });

  describe('расхождение, которого оператор не видел', () => {
    const RUNNING = { delivery: 'accepted', execution: 'running', external_version: 2 };
    /** Our version with other content: a contradiction, while the version of the row stays. */
    const contradict = (id: string) => () => callback(id, 2);
    const release = (id: string, seen: string[]) => () =>
      send(olga, id, 'release', 1, 'подождём', seen);
    /** When and by whom the history says it was opened. */
    const opening = async (id: string): Promise<Date> => {
      const [record] = await sql(
        `SELECT at FROM audit_log WHERE entity = 'discrepancy' AND entity_id = $1
           AND action = 'discrepancy_opened' ORDER BY id DESC LIMIT 1`,
        [id],
      );
      return record.at;
    };
    const inQueue = async (id: string) => (await queued(id)).map((i) => i.id).sort();

    /** Refused with the fresh card; nothing is changed or recorded about the operation. */
    async function refused(reply: Reply, id: string, who: string, at: Date) {
      expect(code(reply)).toEqual([409, 'STALE']);
      expect(body(reply)).toMatchObject({
        message: `Запись уже изменил(а) ${who}`,
        changed_by: who,
        changed_at: at.toISOString(),
      });
      expect(body(reply).current).toEqual(await card(id));
      expect(await operation(id)).toMatchObject({ control: 'active', row_version: '1' });
      expect((await records(id)).actions).toEqual([]);
    }

    test('противоречие открылось после чтения: 409; со свежим списком снимается', async () => {
      const id = await seed(RUNNING);
      const overdue = await disagree(id, 'result_overdue');
      const shown = await card(id);
      expect(shown.open_discrepancies).toEqual([overdue.id]);
      expect((await contradict(id)()).status).toBe(200);
      expect(await versionOf(id)).toBe(shown.row_version);

      const found = await discrepancy(id, 'contradiction');
      const reply = await release(id, shown.open_discrepancies)();
      await refused(reply, id, 'Внешняя система', await opening(found.id));
      expect(await inQueue(id)).toEqual([overdue.id, found.id].sort());

      const fresh = body<{ current: Card }>(reply).current.open_discrepancies;
      expect(fresh).toEqual([overdue.id, found.id]);
      expect(
        (
          await release(
            id,
            fresh.map((x) => x.toUpperCase()),
          )()
        ).status,
      ).toBe(200);
      expect(await inQueue(id)).toEqual([]);
    });

    test('другой вид, и при «нужна помощь»: имя и время из записи об открытии', async () => {
      const id = await seed(NEEDS_HELP);
      const write = async (entity: string, name: string, at: string) =>
        (
          await sql(
            `INSERT INTO audit_log (at, actor_kind, actor_name, entity, entity_id, action)
             VALUES (${at}, 'system', $2, 'discrepancy', $1, 'проверка') RETURNING at`,
            [entity, name],
          )
        )[0].at as Date;
      const found = await disagree(id, 'missing_externally');
      // closed and opened again: the record of the closing does not tell who opened it
      await write(found.id, 'callback', `now() - interval '1 hour'`);
      await refused(await release(id, [])(), id, 'Сверка', await opening(found.id));
      const at = await write(found.id, 'worker', 'clock_timestamp()');
      await refused(await release(id, [randomUUID()])(), id, 'Система отправки', at);
      expect((await queued(id)).map((i) => i.open_discrepancies)).toEqual([[found.id], [found.id]]);
    });

    test('закрытое тем временем не мешает, если снять ещё можно', async () => {
      const id = await seed(RUNNING);
      const [a, b] = [await disagree(id, 'result_overdue'), await disagree(id, 'contradiction')];
      await close(oleg, 'discrepancies', a.id);
      expect((await release(id, [a.id, b.id])()).status).toBe(200);

      const other = await seed(RUNNING);
      const only = await disagree(other, 'result_overdue');
      await close(oleg, 'discrepancies', only.id);
      expect(code(await release(other, [only.id])())).toEqual([409, 'NOT_ALLOWED']);
    });

    test('обратный вызов в тот же момент, оба порядка: противоречие всегда в очереди', async () => {
      for (const first of ['callback', 'release']) {
        const id = await seed(RUNNING);
        const overdue = await disagree(id, 'result_overdue');
        const both = [contradict(id), release(id, [overdue.id])];
        const replies = await inOrder(id, ...(first === 'callback' ? both : both.reverse()));
        expect(replies.map((r) => r.status)).toEqual(
          first === 'callback' ? [200, 409] : [200, 200],
        );
        const found = await discrepancy(id, 'contradiction');
        if (first === 'callback')
          await refused(replies[1] as Reply, id, 'Внешняя система', await opening(found.id));
        expect(found.status).toBe('open');
        // released before it opened: the system has returned the operation
        expect((await operation(id)).control).toBe('active');
        expect(await inQueue(id)).toEqual([overdue.id, found.id].sort());
      }
    });

    test('список обязателен: до 100 UUID, иначе 400', async () => {
      const id = await seed(NEEDS_HELP);
      const post = (input: Fields) =>
        olga.post(`/api/operator/operations/${id}/release`, {
          row_version: 1,
          reason: 'р',
          ...input,
        });
      const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
      for (const seen_discrepancies of [null, {}, 'x', ['x'], [1], [null], ids(101)]) {
        expect(code(await post({ seen_discrepancies }))).toEqual([400, 'VALIDATION']);
      }
      expect(code(await post({}))).toEqual([400, 'VALIDATION']);
      expect((await operation(id)).control).toBe('active');
      expect((await post({ seen_discrepancies: ids(100) })).status).toBe(200);
      const extra = { row_version: 2, reason: 'р', seen_discrepancies: [] };
      expect((await olga.post(`/api/operator/operations/${id}/return`, extra)).status).toBe(400);
    });
  });

  test('T-09: ни одно действие не пишет факт исполнения', async () => {
    gateway.handle((call) => call.answer(404, '{"code":"NOT_FOUND"}'));
    // columns that have values, so that clearing one would show as well
    const id = await seed({
      ...NEEDS_HELP,
      execution: 'running',
      external_version: 2,
      accepted_at: new Date('2026-12-01T10:00:00Z'),
    });
    const own = await disagree(id, 'result_overdue');
    const event = await quarantine(id);
    const before = await facts(id);
    const steps: [string, () => Promise<Reply>][] = [
      ['release', () => act(olga, id, 'release', 'р')],
      ['return', () => act(olga, id, 'return', 'р')],
      ['query-state 404', () => act(olga, id, 'query-state')],
      ['retry', () => act(olga, id, 'retry')],
      [
        'retry-batch',
        async () => {
          await sql(`UPDATE operations SET delivery = 'needs_help' WHERE id = $1`, [id]);
          const items = [{ id, row_version: await versionOf(id) }];
          const reply = await olga.post('/api/operator/operations/retry-batch', { items });
          expect(body<{ results: Fields[] }>(reply).results).toMatchObject([{ ok: true }]);
          return reply;
        },
      ],
      ['close discrepancy', () => close(olga, 'discrepancies', own.id)],
      ['close message', () => close(olga, 'inbox', event.id)],
    ];
    for (const [name, step] of steps) {
      expect((await step()).status, name).toBe(200);
      expect(await facts(id), name).toEqual(before);
    }
  });
});

describe('T-13: два оператора', () => {
  const release = (id: string) => () => send(olga, id, 'release', 1, 'не наше');
  const retry = (id: string) => () => send(oleg, id, 'retry', 1);

  /** One record for the winner, none for the loser, who learns the winner's name. */
  async function oneWon(id: string, winner: Reply, loser: Reply, who: 'olga' | 'oleg') {
    const [name, command, event] =
      who === 'olga' ? [OLGA, 'release', 'control_released'] : [OLEG, 'retry', 'retry_requested'];
    expect(winner.status).toBe(200);
    expect(code(loser)).toEqual([409, 'STALE']);
    const stale = body<{ changed_by: string; changed_at: string; message: string; current: Card }>(
      loser,
    );
    expect(stale.changed_by).toBe(name);
    expect(stale.message).toBe(`Запись уже изменил(а) ${name}`);
    const { actions, history } = await records(id);
    expect(actions).toMatchObject([{ command, name, version_before: 1 }]);
    expect(history).toMatchObject([{ action: event, name }]);
    const [record] = await sql('SELECT at FROM audit_log WHERE entity_id = $1', [id]);
    expect(stale.changed_at).toBe(record.at.toISOString());
    expect(stale.current).toEqual(await card(id));
    expect(stale.current.row_version).toBe(2);
  }

  test('оба порядка', async () => {
    const one = await seed(NEEDS_HELP);
    const [a, b] = (await inOrder(one, release(one), retry(one))) as [Reply, Reply];
    await oneWon(one, a, b, 'olga');
    expect(await queue(one)).toBeUndefined();

    const two = await seed(NEEDS_HELP);
    const [c, d] = (await inOrder(two, retry(two), release(two))) as [Reply, Reply];
    await oneWon(two, c, d, 'oleg');
    expect(await queue(two)).toMatchObject({ attempts_in_cycle: 0 });
  });

  test('20 раз одновременно: всегда одно 200 и одно 409 с именем', async () => {
    for (let i = 0; i < 20; i++) {
      const id = await seed(NEEDS_HELP);
      const [a, b] = await Promise.all([release(id)(), retry(id)()]);
      if (a.status === 200) await oneWon(id, a, b, 'olga');
      else await oneWon(id, b, a, 'oleg');
    }
  });

  test('STALE проверяется раньше NOT_ALLOWED; имя берётся из последней смены признаков', async () => {
    const id = await seed(NEEDS_HELP);
    await act(olga, id, 'release', 'не наше');
    await callback(id, 1, { status: 'running' });
    expect(await versionOf(id)).toBe(3);
    await callback(id, 2, { status: 'running' }); // applied, but the signs are the same
    await act(oleg, id, 'query-state');
    const reply = await send(oleg, id, 'retry', 1);
    expect(code(reply)).toEqual([409, 'STALE']);
    expect(body(reply).changed_by).toBe('Внешняя система');
    expect(code(await send(oleg, id, 'retry', 3))).toEqual([409, 'NOT_ALLOWED']);
  });

  test('изменил worker: русское имя системы', async () => {
    const { operation: id } = await create();
    const shown = await versionOf(id);
    gateway.handle((call) => call.answer(503, ''));
    await deliver();
    const reply = await send(olga, id, 'retry', shown);
    expect(body(reply)).toMatchObject({ code: 'STALE', changed_by: 'Система отправки' });
  });
});

describe('запросить состояние', () => {
  const queryState = (id: string, who = olga) => act(who, id, 'query-state');
  const outcome = (reply: Reply) => [reply.status, body(reply).outcome];

  test('200: факт применён от имени оператора, «Выполнено»', async () => {
    const { task, operation: id } = await create();
    await exchange.withholdEvents();
    await deliver();
    await expect.poll(async () => (await executions(task)).length).toBe(1);
    expect((await view(task)).status.text).toBe('Принято, выполняется');
    const reply = await queryState(id);
    expect(outcome(reply)).toEqual([200, 'applied']);
    expect(body(reply).current).toEqual(await card(id));
    expect((await view(task)).status.text).toBe('Выполнено');
    const { actions, history } = await records(id);
    expect(actions).toMatchObject([{ command: 'query-state', name: OLGA }]);
    expect(history.slice(-2)).toMatchObject([
      { action: 'state_requested', name: OLGA },
      { action: 'fact_applied', name: OLGA, source: 'state_query' },
    ]);
    expect(gateway.calls.at(-1)).toMatchObject({ method: 'GET', path: `/operations/${id}` });
    expect(gateway.calls.at(-1)?.headers.authorization).toBe(`Bearer ${EMULATOR_TOKEN}`);

    // finished: still allowed, and nothing changes
    const before = await operation(id);
    expect(outcome(await queryState(id))).toEqual([200, 'duplicate']);
    expect(await operation(id)).toEqual(before);
    const { history: after } = await records(id);
    expect(after.slice(history.length)).toMatchObject([
      { action: 'state_requested', name: OLGA },
      { action: 'state_unchanged', name: OLGA, source: 'state_query' },
    ]);
    expect(after.at(-1)?.reason).toMatch(/не изменилось.*версия 3/);
  });

  test('потерянный ответ: нужна помощь, снята с контроля, запрос приносит результат', async () => {
    const { task, operation: id } = await create();
    await exchange.turnOn('malformed_response', 1);
    await exchange.withholdEvents();
    await deliver();
    await act(olga, id, 'release', 'не знаем');
    await expect.poll(async () => (await executions(task)).length).toBe(1);
    expect(outcome(await queryState(id))).toEqual([200, 'applied']);
    expect(await operation(id)).toMatchObject({ delivery: 'accepted', control: 'released' });
    expect((await view(task)).status.text).toBe('Выполнено');
  });

  test('404 настоящего эмулятора: только запись в истории', async () => {
    const { operation: id } = await failed();
    const before = await operation(id);
    const reply = await queryState(id);
    expect(outcome(reply)).toEqual([200, 'not_found']);
    expect(await operation(id)).toEqual(before);
    expect(await queue(id)).toBeUndefined();
    expect(await sql('SELECT 1 FROM discrepancies WHERE operation_id = $1', [id])).toEqual([]);
    const { history } = await records(id);
    expect(history.slice(-2)).toMatchObject([
      { action: 'state_requested', name: OLGA },
      { action: 'state_not_found', name: OLGA, source: 'state_query' },
    ]);
    expect(history.at(-1)?.reason).toMatch(/не наш/i);
  });

  test.each<[string, (call: Call, id: string) => void | Promise<void>, RegExp, string]>([
    ['503', (call) => call.answer(503, ''), /временно недоступна/, '503'],
    ['429', (call) => call.answer(429, ''), /временно недоступна/, '429'],
    ['401', (call) => call.answer(401, '{}'), /не приняла наш ключ доступа/, '401'],
    ['403', (call) => call.answer(403, '{}'), /не приняла наш ключ доступа/, '403'],
    [
      '302',
      (call) => call.answer(302, '', { location: '/elsewhere' }),
      /не сообщила состояние/,
      '302',
    ],
    ['обрыв', (call) => void call.res.destroy(), /Нет связи/, 'UND_ERR_SOCKET'],
    ['нет ответа', () => {}, /не ответила/, 'TIMEOUT'],
    ['не JSON', (call) => call.answer(200, '<html>'), /не разобрать/, '200'],
    [
      'о другой операции',
      async (call, id) => call.answer(200, await stateOf(id, { operation_id: randomUUID() })),
      /не разобрать/,
      '200',
    ],
    [
      'успех без результата',
      async (call, id) => call.answer(200, await stateOf(id, { status: 'succeeded' })),
      /не разобрать/,
      '200',
    ],
    [
      'наш токен',
      async (call, id) => call.answer(200, await stateOf(id, { x: EMULATOR_TOKEN })),
      /секретн/,
      '200',
    ],
  ])(
    '%s: 502, состояние прежнее, причина словами в истории, код отдельно',
    async (_name, answer, reason, code_) => {
      const { operation: id } = await create();
      gateway.handle((call) => call.answer(503, ''));
      await deliver();
      const state = async () => {
        const { due_in: _due, ...row } = await queue(id);
        return [await operation(id), row];
      };
      const before = await state();
      gateway.handle((call) => answer(call, id));
      const reply = await queryState(id);
      expect(code(reply)).toEqual([502, 'STATE_UNAVAILABLE']);
      expect(body(reply).message).toMatch(reason);
      expect(body(reply).current).toEqual(await card(id));
      expect(await state()).toEqual(before);
      const { actions, history } = await records(id);
      expect(actions).toMatchObject([{ command: 'query-state', name: OLGA }]);
      expect(history.slice(-2)).toMatchObject([
        { action: 'state_requested' },
        { action: 'state_query_failed', name: OLGA, source: 'state_query' },
      ]);
      expect(history.at(-1)?.reason).toMatch(reason);
      expect(technicalWords(history.at(-1)?.reason)).toEqual([]);
      expect(history.at(-1)?.after).toEqual({ code: code_ });
      expect(JSON.stringify(history)).not.toContain(EMULATOR_TOKEN);
    },
  );

  test('режим «недоступность» настоящего эмулятора: 502', async () => {
    const { operation: id } = await failed();
    await exchange.turnOn('unavailable', null);
    expect(code(await queryState(id))).toEqual([502, 'STATE_UNAVAILABLE']);
    expect((await operation(id)).delivery).toBe('needs_help');
  });

  test('во время запроса нет ни замка, ни транзакции; смена версии факту не мешает', async () => {
    const id = await seed(NEEDS_HELP);
    const arrived = latch<Call>();
    gateway.handle((call) => arrived.open(call));
    const pending = send(olga, id, 'query-state', 1);
    const call = await arrived.opened;
    const open = await sql(
      `SELECT query FROM pg_stat_activity WHERE usename = 'app_runtime' AND xact_start IS NOT NULL`,
    );
    const free = await withTx(stack.appOwnerDb, (tx) =>
      tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE NOWAIT', [id]),
    ).then(
      () => true,
      () => false,
    );
    expect({ open, free }).toEqual({ open: [], free: true });
    expect((await records(id)).actions).toHaveLength(1); // recorded before the request

    expect((await send(oleg, id, 'release', 1, 'подождём')).status).toBe(200);
    call.answer(200, await stateOf(id, { ...SUCCEEDED, version: 3 }));
    expect(outcome(await pending)).toEqual([200, 'applied']);
    expect(await operation(id)).toMatchObject({ execution: 'succeeded', control: 'released' });
  });

  test('устаревший экран: 409, внешняя система не спрошена', async () => {
    const id = await seed(NEEDS_HELP);
    await act(oleg, id, 'release', 'не наше');
    expect(code(await send(olga, id, 'query-state', 1))).toEqual([409, 'STALE']);
    expect(gateway.calls).toEqual([]);
    expect((await records(id)).actions).toHaveLength(1);
  });
});

describe('групповой повтор', () => {
  type Result = { id: string; ok: boolean; code?: string; row_version?: number } & Fields;
  const FRESH = { delivery: 'needs_help', execution: 'unconfirmed', control: 'active' };
  const batch = (items: unknown) => olga.post('/api/operator/operations/retry-batch', { items });

  test('у каждой свой итог; отказ и сбой одной не мешают остальным', async () => {
    const [good, stale, finished, broken, last] = [
      await seed(NEEDS_HELP),
      await seed(NEEDS_HELP),
      await seed({ delivery: 'accepted' }),
      await seed(NEEDS_HELP),
      await seed({ delivery: 'retry_wait' }),
    ];
    await act(oleg, stale, 'release', 'не наше');
    const unknown = randomUUID();
    await sql(`CREATE FUNCTION fail_one() RETURNS trigger LANGUAGE plpgsql AS
                 $$ BEGIN RAISE EXCEPTION 'broken on purpose'; END $$`);
    await sql(`CREATE TRIGGER fail_one BEFORE UPDATE ON operations FOR EACH ROW
               WHEN (OLD.id = '${broken}') EXECUTE FUNCTION fail_one()`);
    const ids = [good, stale, finished, broken, unknown, last];
    let reply: Reply;
    try {
      reply = await batch(ids.map((id) => ({ id, row_version: 1 })));
    } finally {
      await sql('DROP FUNCTION fail_one CASCADE');
    }
    expect(reply.status).toBe(200);
    const { results } = body<{ results: Result[] }>(reply);
    expect(results.map((r) => [r.id, r.ok, r.code])).toEqual([
      [good, true, undefined],
      [stale, false, 'STALE'],
      [finished, false, 'NOT_ALLOWED'],
      [broken, false, 'INTERNAL'],
      [unknown, false, 'NOT_FOUND'],
      [last, true, undefined],
    ]);
    expect(results[0]?.row_version).toBe(2);
    expect(results[1]).toMatchObject({ changed_by: OLEG, message: expect.any(String) });
    expect(results[1]).toMatchObject({ ...FRESH, control: 'released' });
    expect(results[2]).toMatchObject({ ...FRESH, delivery: 'accepted' });
    expect(JSON.stringify(results)).not.toContain('broken on purpose');
    for (const id of [good, last]) {
      expect((await operation(id)).delivery).toBe('pending');
      expect(await queue(id)).toMatchObject({ attempts_in_cycle: 0 });
      expect((await records(id)).actions).toMatchObject([{ command: 'retry', name: OLGA }]);
      expect((await records(id)).history).toHaveLength(1);
    }
    expect(await operation(broken)).toMatchObject({ delivery: 'needs_help', row_version: '1' });
    expect(await records(broken)).toEqual({ actions: [], history: [] });
    expect(await queue(broken)).toBeUndefined();
  });

  test('каждая операция в своей транзакции', async () => {
    const [first, second] = [await seed(NEEDS_HELP), await seed(NEEDS_HELP)];
    let pending: Promise<Reply> | undefined;
    await withTx(stack.appOwnerDb, async (tx) => {
      await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE', [second]);
      pending = batch([first, second].map((id) => ({ id, row_version: 1 })));
      await applicationIsBlocked(stack.appOwnerDb);
      expect((await operation(first)).delivery).toBe('pending'); // committed already
    });
    expect(body<{ results: Result[] }>((await pending) as Reply).results).toMatchObject([
      { ok: true },
      { ok: true },
    ]);
  });

  test('карточка не читается: повтор не ждёт таблицу, нужную только ей', async () => {
    const [good, stale, finished] = [
      await seed(NEEDS_HELP),
      await seed(NEEDS_HELP),
      await seed({ delivery: 'accepted' }),
    ];
    await act(oleg, stale, 'release', 'не наше');
    const reply = await withTx(stack.appOwnerDb, async (tx) => {
      await tx.query('LOCK TABLE delivery_attempts IN ACCESS EXCLUSIVE MODE');
      return batch([good, stale, finished].map((id) => ({ id, row_version: 1 })));
    });
    expect(body<{ results: Result[] }>(reply).results).toEqual([
      { id: good, ok: true, row_version: 2 },
      {
        id: stale,
        ok: false,
        code: 'STALE',
        message: `Запись уже изменил(а) ${OLEG}`,
        changed_by: OLEG,
        changed_at: expect.any(String),
        row_version: 2,
        ...FRESH,
        control: 'released',
      },
      {
        id: finished,
        ok: false,
        code: 'NOT_ALLOWED',
        message: expect.any(String),
        row_version: 1,
        ...FRESH,
        delivery: 'accepted',
      },
    ]);
  });

  /** Keeps `ids[1]` locked while the batch runs, until `during` is over. */
  async function whileSecondIsLocked(ids: string[], during: (pending: Promise<Reply>) => unknown) {
    const tx = await stack.appOwnerDb.connect();
    tx.on('error', () => {}); // the test may stop the database
    try {
      await tx.query('BEGIN');
      await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE', [ids[1]]);
      const pending = batch(ids.map((id) => ({ id, row_version: 1 })));
      await applicationIsBlocked(stack.appOwnerDb);
      await during(pending);
      return pending;
    } finally {
      tx.release(true);
    }
  }
  const codes = (reply: Reply) =>
    body<{ results: Result[] }>(reply).results.map((r) => r.code ?? 'ok');

  test('одна операция занята дольше срока ответа БД: остальные исполнены', async () => {
    const ids = [await seed(NEEDS_HELP), await seed(NEEDS_HELP), await seed(NEEDS_HELP)];
    const reply = await whileSecondIsLocked(ids, (pending) => pending);
    expect(codes(reply)).toEqual(['ok', 'UNAVAILABLE', 'ok']);
  });

  test('БД пропала посреди списка: остановка, у неисполненных свой итог', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await seed(NEEDS_HELP));
    let reply: Reply;
    try {
      reply = await whileSecondIsLocked(ids, () => stack.stopDb('app'));
    } finally {
      await stack.startDb('app');
    }
    expect(reply.status).toBe(200);
    expect(codes(reply)).toEqual(['ok', 'UNAVAILABLE', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN']);
    expect(body<{ results: Result[] }>(reply).results[4]).toEqual({
      id: ids[4],
      ok: false,
      code: 'NOT_RUN',
      message: expect.stringMatching(/не выполнял/i),
    });
    const states = await sql('SELECT delivery FROM operations WHERE id = ANY($1) ORDER BY id', [
      ids.slice(1),
    ]);
    expect(states).toEqual(Array(4).fill({ delivery: 'needs_help' }));
    await expect.poll(async () => (await olga.get('/api/operator/queue')).status).toBe(200);
  });

  test('неверный список: 400, ничего не исполнено; 100 операций можно', async () => {
    const id = await seed(NEEDS_HELP);
    const item = { id, row_version: 1 };
    const many = (n: number) =>
      Array.from({ length: n }, () => ({ id: randomUUID(), row_version: 1 }));
    const bad: unknown[] = [
      undefined,
      {},
      [],
      [item, ...many(100)],
      [item, item],
      [item, { id: id.toUpperCase(), row_version: 1 }],
      [item, null],
      [item, { id: 'x', row_version: 1 }],
      [item, { id: randomUUID() }],
      [item, { id: randomUUID(), row_version: '1' }],
      [item, { id: randomUUID(), row_version: 1, extra: 1 }],
    ];
    for (const items of bad) {
      expect(code(await batch(items)), JSON.stringify(items)?.slice(0, 90)).toEqual([
        400,
        'VALIDATION',
      ]);
    }
    expect((await operation(id)).delivery).toBe('needs_help');
    const reply = await batch([item, ...many(99)]);
    expect(reply.status).toBe(200);
    expect(body<{ results: Result[] }>(reply).results.filter((r) => r.ok)).toHaveLength(1);
  });
});

describe('закрыть расхождение или сообщение', () => {
  test('расхождение операции: закрыто, операция не тронута, повтор невозможен', async () => {
    const id = await seed({ delivery: 'accepted' });
    const open = await disagree(id, 'result_overdue');
    const before = await operation(id);
    const reply = await close(olga, 'discrepancies', open.id, 1, ' позвонили ');
    expect(reply.status).toBe(200);
    const { current } = body<{ current: Fields }>(reply);
    expect(current).toMatchObject({
      id: open.id,
      operation_id: id,
      status: 'closed',
      closed_by: OLGA,
      close_reason: 'позвонили',
      row_version: 2,
    });
    expect((await card(id)).discrepancies).toEqual([current]);
    expect(await operation(id)).toEqual(before);
    expect(await queued(id)).toEqual([]);
    const { actions, history } = await records(open.id);
    expect(actions).toEqual([
      { command: 'close', name: OLGA, reason: 'позвонили', version_before: 1 },
    ]);
    expect(history).toMatchObject([
      { action: 'discrepancy_opened', reason: 'открыто проверкой', after: { status: 'open' } },
      {
        action: 'discrepancy_closed',
        name: OLGA,
        reason: 'позвонили',
        before: { status: 'open' },
        after: { status: 'closed' },
      },
    ]);

    const late = await close(oleg, 'discrepancies', open.id, 1);
    expect(code(late)).toEqual([409, 'STALE']);
    expect(body(late)).toMatchObject({ changed_by: OLGA, current });
    const again = await close(oleg, 'discrepancies', open.id, 2);
    expect(code(again)).toEqual([409, 'NOT_ALLOWED']);
    expect(body(again).current).toEqual(current);
    expect((await records(open.id)).actions).toHaveLength(1);

    // the same data does not bring it back, new data does
    await disagree(id, 'result_overdue');
    expect(await discrepancy(id, 'result_overdue')).toMatchObject({ status: 'closed' });
    expect(await queued(id)).toEqual([]);
    await disagree(id, 'result_overdue', { status: 'y' });
    expect(await queued(id)).toMatchObject([{ type: 'discrepancy' }]);
  });

  test('операция нам неизвестна: расхождение закрывается', async () => {
    const id = randomUUID();
    const open = await disagree(id, 'unknown_to_us');
    const [item] = (await wholeQueue()).filter((i) => i.id === open.id);
    expect(item).toMatchObject({ operation_id: null, type: 'discrepancy' });
    expect(item?.reason).toContain(id);
    const replies = await Promise.all([
      close(olga, 'discrepancies', open.id),
      close(oleg, 'discrepancies', open.id),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await records(open.id)).actions).toHaveLength(1);
  });

  test('система закрывает то же расхождение в тот же момент: победитель один', async () => {
    const finish = (id: string) => () => callback(id, 3, SUCCEEDED);
    const one = await seed({ delivery: 'accepted' });
    const mine = await disagree(one, 'result_overdue');
    const first = await inOrder(one, () => close(olga, 'discrepancies', mine.id), finish(one));
    expect(first.map((r) => r.status)).toEqual([200, 200]);
    expect(await discrepancy(one, 'result_overdue')).toMatchObject({
      status: 'closed',
      closed_by_kind: 'user',
      close_reason: 'разобрано',
      row_version: 2,
    });
    expect((await records(mine.id)).history).toMatchObject([
      { action: 'discrepancy_opened' },
      { name: OLGA },
    ]);

    const two = await seed({ delivery: 'accepted' });
    const theirs = await disagree(two, 'result_overdue');
    const [applied, late] = (await inOrder(two, finish(two), () =>
      close(olga, 'discrepancies', theirs.id),
    )) as [Reply, Reply];
    expect(applied.status).toBe(200);
    expect(code(late)).toEqual([409, 'STALE']);
    expect(body(late)).toMatchObject({
      changed_by: 'Внешняя система',
      current: { status: 'closed', closed_by: 'Система', row_version: 2 },
    });
    const { actions, history } = await records(theirs.id);
    expect(actions).toEqual([]);
    expect(history).toMatchObject([
      { action: 'discrepancy_opened' },
      { action: 'discrepancy_closed', name: null },
    ]);

    for (const id of [one, two]) expect((await operation(id)).execution).toBe('succeeded');
  });

  test('открыто снова после закрытия: опоздавший узнаёт, кто открыл, а не кто закрыл', async () => {
    const id = await seed({ delivery: 'accepted' });
    const open = await disagree(id, 'missing_externally');
    await withTx(stack.appDb, async (tx) => {
      await lockOperation(tx, id);
      await closeBySystem(tx, {
        operationId: id,
        kind: 'missing_externally',
        actor: { kind: 'system', name: 'callback' },
        source: 'callback',
        reason: 'нашлась',
      });
    });
    await disagree(id, 'missing_externally');
    const late = await close(olga, 'discrepancies', open.id, 1);
    expect(code(late)).toEqual([409, 'STALE']);
    expect(body(late)).toMatchObject({ changed_by: 'Сверка', current: { status: 'open' } });
    const { history } = await records(open.id);
    expect(history.map((h) => [h.action, h.before?.status, h.after.status])).toEqual([
      ['discrepancy_opened', undefined, 'open'],
      ['discrepancy_closed', 'open', 'closed'],
      ['discrepancy_opened', 'closed', 'open'],
    ]);
  });

  describe('прочитать сообщение', () => {
    const read = (id: string) => olga.get(`/api/operator/inbox/${id}`);
    const store = async (raw: Buffer, disposition = 'quarantined') =>
      (
        await sql(
          `INSERT INTO inbox_events (event_id, raw_body, disposition, reason)
           VALUES ($1, $2, $3, 'причина') RETURNING id`,
          [randomUUID(), raw, disposition],
        )
      )[0].id as string;

    test('тело целиком, причина, время и версия; после закрытия тоже', async () => {
      const operation_id = randomUUID();
      const event_id = randomUUID();
      const note = 'я'.repeat(20_000);
      await callback(operation_id, 1, { event_id, status: 'непонятно', note });
      const stored = (await message(event_id)) as Fields & { id: string; received_at: Date };
      const reply = await read(stored.id);
      expect(reply.status).toBe(200);
      const shown = body(reply);
      expect(shown).toEqual({
        id: stored.id,
        event_id,
        operation_id,
        disposition: 'quarantined',
        reason: 'Состояние операции в сообщении не разобрать',
        reported: null,
        received_at: stored.received_at.toISOString(),
        body: expect.any(String),
        body_bytes: (stored.raw_body as Buffer).length,
        closed_at: null,
        closed_by: null,
        close_reason: null,
        row_version: 1,
        problem: (await wholeQueue('kind=inbox')).find((item) => item.id === stored.id),
      });
      expect(shown.problem).toMatchObject({ operation_id: null, title: null });
      expect(JSON.parse(shown.body as string)).toMatchObject({ event_id, note });

      await close(olga, 'inbox', stored.id, shown.row_version as number);
      expect(body(await read(stored.id))).toMatchObject({
        closed_by: OLGA,
        row_version: 2,
        problem: null,
      });
    });

    test('не UTF-8 и U+0000 показаны безопасно; длинное тело обрезано, размер назван', async () => {
      const odd = Buffer.from([0x41, 0xff, 0x00, 0xd0, 0x42]);
      expect(body(await read(await store(odd)))).toMatchObject({ body: 'A\uFFFD\0\uFFFDB' });
      const long = body(await read(await store(Buffer.alloc(64 * 1024 + 10, 'a'))));
      expect(long).toMatchObject({ body: 'a'.repeat(64 * 1024), body_bytes: 64 * 1024 + 10 });
    });

    test('не карантин: 404', async () => {
      expect(code(await read(await store(Buffer.from('{}'), 'applied')))).toEqual([
        404,
        'NOT_FOUND',
      ]);
    });
  });

  test('сообщение в карантине: закрыто один раз; применённое закрыть нельзя', async () => {
    const id = await seed(NEEDS_HELP);
    const event = await quarantine(id);
    const before = await operation(id);
    expect((await queued(id)).map((i) => i.type)).toEqual(['operation', 'inbox']);
    const replies = await Promise.all([
      close(olga, 'inbox', event.id, 1, 'разобрала Ольга'),
      close(oleg, 'inbox', event.id, 1, 'разобрал Олег'),
    ]);
    const [won, lost] = replies.sort((a, b) => a.status - b.status) as [Reply, Reply];
    expect([won.status, ...code(lost)]).toEqual([200, 409, 'STALE']);
    const { current } = body<{ current: Fields }>(won);
    expect(current).toMatchObject({ id: event.id, disposition: 'quarantined', row_version: 2 });
    expect(current.body).toContain('непонятно');
    expect(body(lost)).toMatchObject({ changed_by: current.closed_by, current });
    expect(await message(event.event_id)).toMatchObject({ close_reason: current.close_reason });
    const { actions, history } = await records(event.id);
    expect(actions).toMatchObject([{ command: 'close', name: current.closed_by }]);
    expect(history).toMatchObject([{ action: 'message_closed', name: current.closed_by }]);
    expect((await card(id)).history.map((h) => h.action)).toEqual(['message_closed']);
    expect(await operation(id)).toEqual(before);
    expect((await queued(id)).map((i) => i.type)).toEqual(['operation']);

    const event_id = randomUUID();
    await callback(id, 1, { event_id });
    const applied = await message(event_id);
    expect(code(await close(olga, 'inbox', applied.id))).toEqual([409, 'NOT_ALLOWED']);
  });
});

describe('очередь проблем', () => {
  test('что в ней есть и чего нет; поля строки; отбор по виду', async () => {
    const help = await seed(NEEDS_HELP);
    const released = await seed({ ...NEEDS_HELP, control: 'released' });
    await disagree(released, 'contradiction');
    const fine = [
      await seed(),
      await seed({ delivery: 'retry_wait' }),
      await seed({ delivery: 'rejected' }),
    ];
    const overdue = await seed({ delivery: 'accepted' });
    const open = await disagree(overdue, 'result_overdue');
    const lost = await quarantine();
    const all = await wholeQueue();
    const row = (id: string) => all.find((i) => i.id === id);
    expect(row(help)).toEqual({
      type: 'operation',
      id: help,
      operation_id: help,
      reason: NEEDS_HELP.delivery_reason,
      since: expect.stringMatching(/^\d{4}-.*Z$/),
      recommended_action: expect.any(String),
      title: 'Осмотр узла',
      allowed_actions: ['retry', 'query-state', 'release'],
      recommended_command: 'query-state',
      group_retry: false,
      open_discrepancies: [],
      row_version: 1,
    });
    expect(row(open.id)).toMatchObject({
      type: 'discrepancy',
      operation_id: overdue,
      title: 'Осмотр узла',
      allowed_actions: ['query-state', 'release'],
      open_discrepancies: [open.id],
    });
    expect(row(open.id)?.since).toBe(open.opened_at.toISOString());
    expect(row(lost.id)).toMatchObject({
      type: 'inbox',
      operation_id: null,
      title: null,
      allowed_actions: [],
      row_version: 1,
    });
    for (const id of [released, ...fine]) {
      expect(all.filter((i) => i.id === id || i.operation_id === id)).toEqual([]);
    }
    for (const type of ['operation', 'discrepancy', 'inbox']) {
      expect(await wholeQueue(`kind=${type}`)).toEqual(all.filter((i) => i.type === type));
    }
    for (const bad of ['kind=x', 'kind=operation&kind=inbox', 'cursor=x', 'limit=0', 'limit=201']) {
      expect(code(await olga.get(`/api/operator/queue?${bad}`)), bad).toEqual([400, 'VALIDATION']);
    }
    const foreign = body(await olga.get('/api/operator/operations?limit=1')).next_cursor;
    expect((await olga.get(`/api/operator/queue?cursor=${foreign}`)).status).toBe(400);
  });

  test('возраст операции считается от начала проблемы', async () => {
    const { operation: id } = await create();
    await sql(`UPDATE operations SET created_at = now() - interval '1 day' WHERE id = $1`, [id]);
    gateway.handle((call) => call.answer(503, ''));
    await deliver(1);
    const [item] = await queued(id);
    expect(Date.now() - Date.parse(item?.since ?? '')).toBeLessThan(60_000);
    expect((await operation(id)).delivery_changed_at.toISOString()).toBe(item?.since);
  });

  test('старые сверху, страницы без повторов и пропусков, даже при равном времени', async () => {
    const at = '2020-01-01T00:00:00.000001Z';
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const id = await seed({ ...NEEDS_HELP, delivery_changed_at: at });
      const open = await disagree(id, 'contradiction');
      const event = await quarantine();
      await sql('UPDATE discrepancies SET opened_at = $2 WHERE id = $1', [open.id, at]);
      await sql('UPDATE inbox_events SET received_at = $2 WHERE id = $1', [event.id, at]);
      ids.push(id, open.id, event.id);
    }
    const oldest = await seed({ ...NEEDS_HELP, delivery_changed_at: '2020-01-01T00:00:00Z' });
    const all = await wholeQueue('limit=200');
    expect(all[0]?.id).toBe(oldest);
    expect(all.slice(1, 10).map((i) => i.id)).toEqual([...ids].sort());
    const times = all.map((i) => Date.parse(i.since));
    expect(times).toEqual([...times].sort((a, b) => a - b));

    const added: string[] = [];
    const paged = await wholeQueue('limit=2', async () => {
      if (added.length < 3) added.push(await seed(NEEDS_HELP));
    });
    expect(paged.map((i) => i.id)).toEqual([...all.map((i) => i.id), ...added]);
    await sql(`UPDATE operations SET delivery = 'accepted' WHERE delivery = 'needs_help'`);
  });

  test('строки уходят и возвращаются между страницами: оставшиеся видны по одному разу', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      ids.push(
        await seed({ ...NEEDS_HELP, delivery_changed_at: `2019-01-01T00:00:00.00000${i}Z` }),
      );
    }
    const at = (i: number) => ids[i] as string;
    const steps = [
      async () => {
        // pages hold two rows, so 0 and 1 have been shown
        await act(olga, at(0), 'retry'); // gone, shown already
        await act(olga, at(2), 'retry'); // gone, not shown yet
        await act(olga, at(3), 'release', 'подождём');
        await act(olga, at(8), 'release', 'подождём');
      },
      async () => {
        await act(olga, at(3), 'return', 'пора'); // behind the cursor: only a new walk shows it
        await act(olga, at(8), 'return', 'пора'); // ahead of it
        await act(olga, at(4), 'release', 'подождём'); // shown already
      },
    ];
    const walk = await wholeQueue('kind=operation&limit=2', async () => steps.shift()?.());
    const mine = (items: QueueItem[]) => items.map((i) => ids.indexOf(i.id)).filter((i) => i >= 0);
    expect(mine(walk)).toEqual([0, 1, 4, 5, 6, 7, 8, 9]);
    expect(mine(await wholeQueue('kind=operation&limit=2'))).toEqual([1, 3, 5, 6, 7, 8, 9]);
  });

  test('один запрос к БД на страницу, сколько бы в ней ни было строк', async () => {
    const { listQueue } = await import('../apps/api/src/operator/queue.js');
    for (let i = 0; i < 5; i++) await disagree(await seed(NEEDS_HELP), 'contradiction');
    let queries = 0;
    const db = {
      query: (text: string, values: unknown[]) => {
        queries++;
        return stack.appDb.query(text, values);
      },
    } as unknown as Pool;
    const { items } = await listQueue(db, { kind: null, limit: 50, cursor: null });
    expect(items.length).toBeGreaterThanOrEqual(10);
    expect(queries).toBe(1);
  });

  describe('совет по причине', () => {
    const REPEAT = /повторите отправку/i;
    const advice = async (id: string, externalId?: string) => {
      const [item] = await queued(id);
      const text = `${item?.reason} ${item?.recommended_action}`;
      expect(text).not.toMatch(
        /needs_help|retry_wait|pending|accepted|rejected|released|unconfirmed/,
      );
      expect(text).not.toMatch(/созда(й|т|в)/i); // never a second task for an unknown outcome
      for (const part of [item?.reason, item?.recommended_action]) {
        // an operation that is not ours has no card, so its row names the id
        const known = { texts: externalId ? [externalId] : [] };
        expect(technicalWords(part as string, known)).toEqual([]);
        expect(part).toMatch(/^[А-Я].*[а-я]/);
        expect(part?.length).toBeLessThan(200);
      }
      return item?.recommended_action ?? '';
    };

    test.each<[string, number, string, boolean]>([
      ['недоступна', 503, '', true],
      ['неразборчиво', 200, '{', false],
      ['ID занят', 409, '{}', false],
      ['нет доступа', 401, '{}', true],
    ])('операция, %s', async (_name, status, text, repeat) => {
      const { operation: id } = await create();
      gateway.handle((call) => call.answer(status, text));
      await deliver(1);
      const found = await advice(id);
      expect(REPEAT.test(found), found).toBe(repeat);
      if (status === 200) expect(found).toMatch(/запросите состояние/i);
    });

    test('попытка прервана: исход неизвестен, сначала состояние', async () => {
      const { operation: id } = await create();
      const arrived = latch<Call>();
      gateway.handle((call) => arrived.open(call));
      const done = deliver(1);
      const call = await arrived.opened;
      await exchange.expireLease(id);
      expect(await deliver(1)).toBe('exhausted');
      expect(await advice(id)).toMatch(/запросите состояние/i);
      call.answer(503, '');
      await done;
    });

    test('состояние запрошено, операции там нет: повторить с тем же ID, а не спрашивать снова', async () => {
      const { operation: id } = await create();
      gateway.handle((call) => call.answer(200, '{'));
      await deliver(1);
      const event = await quarantine(id);
      expect(await advice(id)).not.toMatch(REPEAT);
      gateway.reset();
      expect(body(await act(olga, id, 'query-state')).outcome).toBe('not_found');
      const items = await queued(id);
      expect(items.map((i) => i.id)).toEqual([id, event.id]);
      for (const { recommended_action } of items) {
        expect(recommended_action).toMatch(REPEAT);
        expect(recommended_action).toMatch(/тем же ID/);
        expect(recommended_action).not.toMatch(/запросите/i);
      }

      // sent again and unreadable again: the old answer says nothing about this attempt
      await act(olga, id, 'retry');
      gateway.handle((call) => call.answer(200, '{'));
      await deliver(1);
      for (const { recommended_action } of await queued(id)) {
        expect(recommended_action).toMatch(/запросите состояние/i);
      }
    });

    test('принятая операция, которой там нет: не повторять и не спрашивать снова', async () => {
      const id = await seed({ delivery: 'accepted' });
      await disagree(id, 'result_overdue');
      expect(await advice(id)).toMatch(/запросите состояние/i);
      expect(body(await act(olga, id, 'query-state')).outcome).toBe('not_found');
      expect(await advice(id)).not.toMatch(/повторите|запросите/i);
    });

    test('каждый вид расхождения', async () => {
      const kinds: DiscrepancyKind[] = [
        'missed_update',
        'missing_externally',
        'contradiction',
        'content_mismatch',
        'result_overdue',
      ];
      for (const kind of kinds) {
        const id = await seed({ delivery: 'accepted' });
        await disagree(id, kind);
        expect(await advice(id), kind).not.toMatch(REPEAT); // accepted is never sent again (A-09)
      }
      const theirs = randomUUID();
      const unknown = await disagree(theirs, 'unknown_to_us');
      expect(await advice(unknown.id, theirs)).toMatch(/выясните у владельца/i);
      expect(await advice(unknown.id, theirs)).not.toMatch(REPEAT);
    });
  });
});

describe('операции: список и карточка', () => {
  test('список: отборы, поиск, содержание и автор, новые сверху', async () => {
    const word = `Узел ${randomUUID()}`;
    const ids: string[] = [];
    for (const state of [
      NEEDS_HELP,
      { ...NEEDS_HELP, control: 'released' },
      { delivery: 'accepted', execution: 'running' },
    ]) {
      const id = await seed(state);
      await sql(
        'UPDATE tasks SET title = $2 WHERE id = (SELECT task_id FROM operations WHERE id = $1)',
        [id, word],
      );
      ids.unshift(id);
    }
    const list = async (params: string) => {
      const reply = await olga.get(`/api/operator/operations?${params}`);
      expect(reply.status).toBe(200);
      return body<{ items: Card[]; next_cursor: string | null }>(reply);
    };
    const q = `q=${encodeURIComponent(word.toLowerCase())}`;
    const { items } = await list(q);
    expect(items.map((i) => i.id)).toEqual(ids);
    expect(items[2]).toMatchObject({
      delivery: 'needs_help',
      execution: 'unconfirmed',
      control: 'active',
      row_version: 1,
      allowed_actions: ['retry', 'query-state', 'release'],
      title: word,
      object_code: 'OBJ-1001',
      author: 'Анна Белова',
    });
    const found = async (params: string) => (await list(`${q}&${params}`)).items.map((i) => i.id);
    expect(await found('delivery=needs_help')).toEqual([ids[1], ids[2]]);
    expect(await found('delivery=needs_help&control=released')).toEqual([ids[1]]);
    expect(await found('execution=running')).toEqual([ids[0]]);
    expect((await list(`q=${ids[1]}`)).items.map((i) => i.id)).toEqual([ids[1]]);
    expect((await list('q=%25%25%25')).items).toEqual([]);
    const first = await list(`${q}&limit=2`);
    const second = await list(`${q}&limit=2&cursor=${first.next_cursor}`);
    expect([...first.items, ...second.items].map((i) => i.id)).toEqual(ids);
    expect(second.next_cursor).toBeNull();
    for (const bad of ['delivery=x', 'execution=x', 'control=x', 'cursor=x', 'q=%00']) {
      expect(code(await olga.get(`/api/operator/operations?${bad}`)), bad).toEqual([
        400,
        'VALIDATION',
      ]);
    }
  });

  test('рекомендованное действие и групповой повтор следуют совету', async () => {
    const marks = async (id: string) =>
      (await queued(id)).map((i) => [i.type, i.recommended_command, i.group_retry]);
    // the advice is to send again: the only row that a group may take
    const { operation: down } = await failed();
    expect(await marks(down)).toEqual([['operation', 'retry', true]]);
    expect((await card(down)).recommended_command).toBe('retry');

    // "not found" makes the rows of a message advise it too, and they are not operations
    await quarantine(down);
    expect(body(await act(olga, down, 'query-state')).outcome).toBe('not_found');
    expect(await marks(down)).toEqual([
      ['operation', 'retry', true],
      ['inbox', 'retry', false],
    ]);

    // another order under our id: a retry is allowed and will not help
    const { operation: foreign } = await failed();
    await disagree(foreign, 'content_mismatch');
    expect((await card(foreign)).allowed_actions).toContain('retry');
    expect(await marks(foreign)).toEqual([
      ['operation', 'release', false],
      ['discrepancy', 'release', false],
    ]);
    expect((await card(foreign)).recommended_command).toBe('release');

    // first find out what has become of it
    const { operation: unclear } = await create();
    gateway.handle((call) => call.answer(200, '{'));
    await deliver(1);
    expect(await marks(unclear)).toEqual([['operation', 'query-state', false]]);

    // nothing to press: the owner of the other system knows
    const finished = await seed({ delivery: 'accepted' });
    await disagree(finished, 'contradiction');
    expect(await marks(finished)).toEqual([['discrepancy', null, false]]);
    expect((await card(finished)).recommended_command).toBeNull();
    // never one that is not allowed
    await act(olga, foreign, 'release', 'не наше');
    const released = await card(foreign);
    expect(released.recommended_command).toBeNull();
  });

  test('карточка: что сообщили входящие, где это читается', async () => {
    const id = await seed(NEEDS_HELP);
    await callback(id, 1);
    await callback(id, 2, { status: 'running' });
    await callback(id, 1);
    await quarantine(id);
    await callback(id, 3, { ...SUCCEEDED, note: 'я'.repeat(20_000) }); // longer than the excerpt
    expect((await card(id)).events.map((e) => e.reported)).toEqual([
      { status: 'accepted', version: 1 },
      { status: 'running', version: 2 },
      { status: 'accepted', version: 1 },
      null,
      { status: 'succeeded', version: 3 },
    ]);
  });

  test('карточка не читает тела сообщений целиком', async () => {
    const id = await seed(NEEDS_HELP);
    await callback(id, 1, { note: 'я'.repeat(20_000) });
    const read: number[] = [];
    const db = {
      query: async (text: string, values: unknown[]) => {
        const reply = await stack.appDb.query(text, values);
        for (const row of reply.rows) {
          for (const value of Object.values(row))
            if (Buffer.isBuffer(value)) read.push(value.length);
        }
        return reply;
      },
    } as unknown as PoolClient;
    const { readCard } = await import('../apps/api/src/operator/operations.js');
    const shown = await readCard(db, id);
    expect(shown?.events).toMatchObject([{ reported: { status: 'accepted', version: 1 } }]);
    expect(shown?.events[0]?.body_bytes).toBeGreaterThan(40_000);
    expect(read).toEqual([4000]);
  });

  test('карточка: её строки очереди и совет, те же, что в очереди; у снятой их нет', async () => {
    const id = await seed(NEEDS_HELP);
    await disagree(id, 'result_overdue');
    await quarantine(id);
    const other = await seed(NEEDS_HELP);
    const { problems } = await card(id);
    expect(problems.map((p) => p.type)).toEqual(['operation', 'discrepancy', 'inbox']);
    expect(problems).toEqual(await queued(id));
    expect((await card(other)).problems).toEqual(await queued(other));
    const reply = body<{ current: Card }>(await act(olga, other, 'release', 'ждём'));
    expect(reply.current.problems).toEqual([]);
    expect((await card(await seed())).problems).toEqual([]);
  });

  test('карточка: признаки, задание, попытки, все события, действия, история', async () => {
    const { task, operation: id } = await failed();
    await act(olga, id, 'retry', 'связь вернулась');
    await deliver();
    await confirmed(task);
    const { items: sent } = { items: await exchange.outgoing(id) };
    await callback(id, 1);
    await quarantine(id);
    await expect.poll(async () => (await exchange.inbox(id)).length).toBe(sent.length + 2);
    const open = await disagree(id, 'content_mismatch');

    const found = await card(id);
    expect(found).toMatchObject({
      id,
      task_id: task,
      title: 'Осмотр узла',
      object_code: 'OBJ-1001',
      instructions: 'Проверить давление',
      author: 'Анна Белова',
      delivery: 'accepted',
      execution: 'succeeded',
      control: 'active',
      external_version: 3,
      allowed_actions: ['query-state'],
      result: { summary: expect.any(String), reference: expect.any(String) },
      attempts: [
        { number: 1, outcome: 'transient_error', code: '503' },
        { number: 2, outcome: 'delivered', code: '202' },
      ],
      actions: [{ command: 'retry', actor: OLGA, reason: 'связь вернулась' }],
      discrepancies: [{ id: open.id, kind: 'content_mismatch', status: 'open', closed_by: null }],
    });
    expect(found.events.map((e) => e.disposition)).toEqual(
      (await exchange.inbox(id)).map((e) => e.disposition),
    );
    expect(found.events.at(-1)).toMatchObject({ disposition: 'quarantined', closed_by: null });
    expect(found.events.at(-1)?.body).toContain('непонятно');
    expect(found.history[0]).toMatchObject({ action: 'task_created', actor: 'Анна Белова' });
    expect(found.history.map((h) => [h.action, h.actor])).toEqual(
      expect.arrayContaining([
        ['delivery_changed', 'Система отправки'],
        ['retry_requested', OLGA],
        ['fact_applied', 'Внешняя система'],
      ]),
    );
    expect((await olga.get(`/api/operator/operations/${id.toUpperCase()}`)).body).toEqual(found);
  });
});

test('T-14: каждая смена признака и каждое действие записаны: кто, когда, почему', async () => {
  // what really changes in the tables is written down by triggers, with the transaction
  await sql(`
    CREATE TABLE observed (xid text, entity text, id text, field text, was text, became text);
    CREATE FUNCTION observe() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    DECLARE xid text := pg_current_xact_id()::xid::text;
    BEGIN
      IF TG_TABLE_NAME = 'operations' THEN
        INSERT INTO observed SELECT xid, 'operation', NEW.id, f, was, became
        FROM (VALUES ('delivery', OLD.delivery, NEW.delivery),
                     ('execution', OLD.execution, NEW.execution),
                     ('control', OLD.control, NEW.control)) v (f, was, became) WHERE was <> became;
      ELSIF TG_TABLE_NAME = 'discrepancies' THEN
        INSERT INTO observed SELECT xid, 'discrepancy', NEW.id, 'status', OLD.status, NEW.status
        WHERE OLD.status <> NEW.status;
      ELSIF OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL THEN
        INSERT INTO observed VALUES (xid, 'inbox_event', NEW.id, 'status', 'open', 'closed');
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER observe AFTER UPDATE ON operations FOR EACH ROW EXECUTE FUNCTION observe();
    CREATE TRIGGER observe AFTER UPDATE ON discrepancies FOR EACH ROW EXECUTE FUNCTION observe();
    CREATE TRIGGER observe AFTER UPDATE ON inbox_events FOR EACH ROW EXECUTE FUNCTION observe()`);
  const [{ last }] = await sql('SELECT COALESCE(max(id), 0)::text AS last FROM audit_log');
  const [{ done }] = await sql('SELECT count(*)::int AS done FROM operator_actions');
  let succeeded = 0;
  const ok = async (reply: Promise<Reply>) => {
    expect((await reply).status).toBe(200);
    succeeded++;
  };
  try {
    const { task, operation: id } = await failed(); // the worker: needs help
    await ok(act(olga, id, 'release', 'подождём'));
    expect((await send(oleg, id, 'retry', 1)).status).toBe(409);
    await ok(act(oleg, id, 'return', 'пора'));
    await ok(act(olga, id, 'retry'));
    gateway.handle((call) => call.answer(503, ''));
    await deliver(); // waits for a repeat
    gateway.reset();
    const items = [{ id, row_version: await versionOf(id) }];
    await ok(olga.post('/api/operator/operations/retry-batch', { items }));
    await ok(act(olga, id, 'query-state')); // not found
    await deliver();
    await confirmed(task);

    const refused = (await create('OBJ-0000')).operation;
    await deliver(); // rejected
    await callback(refused, 1, { status: 'running' }); // contradiction, accepted
    await ok(act(olga, refused, 'release', 'выясняем'));
    await callback(refused, 1); // another contradiction: the system returns the operation
    expect((await operation(refused)).control).toBe('active');
    const [open] = await sql(
      `SELECT id FROM discrepancies WHERE operation_id = $1 AND status = 'open' LIMIT 1`,
      [refused],
    );
    await ok(close(olga, 'discrepancies', open.id));
    await disagree(refused, 'result_overdue');
    const payload = { title: 'Осмотр узла', object_code: 'OBJ-0000' };
    gateway.handle(async (call) =>
      call.answer(
        200,
        await stateOf(refused, {
          ...SUCCEEDED,
          payload: { ...payload, instructions: 'Проверить давление' },
        }),
      ),
    );
    await ok(act(oleg, refused, 'query-state')); // the result, which closes "overdue"
    await ok(close(olga, 'inbox', (await quarantine(refused)).id));
  } finally {
    await sql('DROP FUNCTION observe CASCADE');
  }

  const observed = await sql('SELECT * FROM observed ORDER BY xid, entity, id, field');
  const recorded = await sql(
    `SELECT l.xmin::text AS xid, l.entity, l.entity_id AS id, k.field,
            l.before ->> k.field AS was, l.after ->> k.field AS became
     FROM audit_log l, unnest(ARRAY['control', 'delivery', 'execution', 'status']) k (field)
     WHERE l.id > $1 AND l.before IS NOT NULL
       AND l.before ->> k.field IS DISTINCT FROM l.after ->> k.field
     ORDER BY 1, 2, 3, 4`,
    [last],
  );
  await sql('DROP TABLE observed');
  expect(recorded).toEqual(observed);
  const kinds = new Set(observed.map((o) => `${o.field}: ${o.was} -> ${o.became}`));
  expect(kinds).toEqual(
    new Set([
      'delivery: pending -> needs_help',
      'delivery: needs_help -> pending',
      'delivery: pending -> retry_wait',
      'delivery: retry_wait -> pending',
      'delivery: pending -> accepted',
      'delivery: pending -> rejected',
      'delivery: rejected -> accepted',
      'control: active -> released',
      'control: released -> active',
      'status: open -> closed',
      ...[...kinds].filter((k) => k.startsWith('execution: ')),
    ]),
  );
  expect([...kinds].filter((k) => k.endsWith('-> succeeded'))).not.toEqual([]);

  const entries = await sql(
    `SELECT action, reason, at, COALESCE(actor_id::text, actor_name) AS who FROM audit_log
     WHERE id > $1 AND action <> 'task_created'`,
    [last],
  );
  for (const entry of entries) {
    expect(entry.reason, entry.action).toMatch(/[а-я]/);
    expect(entry.who, entry.action).toBeTruthy();
    expect(entry.at).toBeInstanceOf(Date);
  }
  // every command that succeeded: one action and, in its transaction, one record of that person
  const actions = await sql(
    `SELECT a.command, (SELECT count(*)::int FROM audit_log l
                        WHERE l.xmin = a.xmin AND l.actor_id = a.actor_id
                          AND l.entity_id = a.target_id::text) AS records
     FROM operator_actions a ORDER BY a.created_at OFFSET $1`,
    [done],
  );
  expect(actions).toHaveLength(succeeded);
  expect(actions.filter((a) => a.records !== 1)).toEqual([]);
});
