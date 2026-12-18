import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';
import { withTx } from '../apps/api/src/db/tx.js';
import { nextDelayMs } from '../apps/api/src/exchange/backoff.js';
import { abandonLostAttempts, deliverOnce } from '../apps/api/src/exchange/deliver.js';
import { ExternalClient } from '../apps/api/src/exchange/external-client.js';
import { type Client, loginAs } from './support/client.js';
import { exchangeOf, type Ids, type Item } from './support/exchange.js';
import { type Call, type Gateway, type Handler, startGateway } from './support/gateway.js';
import { latch } from './support/latch.js';
import { applicationIsBlocked } from './support/locks.js';
import { technicalWords } from './support/plain.js';
import { EMULATOR_TOKEN, type Proc, type Stack, startStack } from './support/stack.js';

let stack: Stack;
let gateway: Gateway;
let anna: Client;

const FAST = { EXECUTION_DELAY_MS: '0', CALLBACK_RETRY_BASE_MS: '50' };

beforeAll(async () => {
  stack = await startStack({ emulatorEnv: FAST });
  gateway = await startGateway(stack.emulatorUrl);
  anna = await loginAs(stack, 'anna');
});
afterAll(async () => {
  await gateway?.close();
  await stack?.stop();
});
beforeEach(async () => {
  gateway.reset();
  await stack.appOwnerDb.query('DELETE FROM outbox'); // deliverOnce must not find older operations
});

const defaults = loadConfig({
  DATABASE_URL: 'postgres://unused',
  EMULATOR_URL: 'http://unused',
  EMULATOR_TOKEN: 'unused',
  CALLBACK_SECRET: 'unused',
}).delivery;

type Over = { url?: string; token?: string; timeoutMs?: number; maxAttempts?: number };
/** One delivery by a worker of its own; the pool is the runtime role's. */
function deliver(over: Over = {}) {
  const { url = gateway.url, token = EMULATOR_TOKEN, timeoutMs = 5000, maxAttempts = 10 } = over;
  return deliverOnce({
    pool: stack.appDb,
    client: new ExternalClient({ url, token, timeoutMs }),
    delivery: { ...defaults, maxAttempts },
    random: () => 0.5,
  });
}

const {
  create,
  operation,
  queue,
  attempts,
  makeDue,
  expireLease,
  view,
  confirmed,
  executions,
  received,
} = exchangeOf(() => ({ stack, client: anna }));
const history = async (id: string) =>
  (
    await stack.appOwnerDb.query(
      `SELECT * FROM audit_log WHERE operation_id = $1 AND action <> 'task_created' ORDER BY id`,
      [id],
    )
  ).rows;
const reported = async (task: string) =>
  ((await anna.get('/api/report')).body as { items: Item[] }).items.some((i) => i.id === task);

const factBody = (operation_id: string, over: object = {}) =>
  JSON.stringify({ operation_id, version: 1, status: 'accepted', ...over });

describe('успешный обмен', () => {
  test('сквозной путь: создать, отправить, обратный вызов, «Выполнено» и отчёт', async () => {
    const { task, operation: id } = await create();
    expect(await reported(task)).toBe(false);
    expect(await deliver({ url: stack.emulatorUrl })).toBe('sent');
    await confirmed(task);
    expect(await view(task)).toMatchObject({
      status: { tone: 'success' },
      result: 'Работы на объекте OBJ-1001 выполнены',
    });
    expect(await reported(task)).toBe(true);
    expect(await received(task)).toMatchObject([
      {
        operation_id: id,
        post_count: 1,
        payload: {
          title: 'Осмотр узла',
          object_code: 'OBJ-1001',
          instructions: 'Проверить давление',
        },
      },
    ]);
    expect(await executions(task)).toHaveLength(1);
    expect(await attempts(id)).toMatchObject([{ number: 1, outcome: 'delivered', code: '202' }]);
    expect(await queue(id)).toBeUndefined();
    expect(await deliver()).toBe('idle');
  });

  test('T-03: до результата «Принято, выполняется», в отчёте нет', async () => {
    const slow = await stack.spawnEmulator({ EXECUTION_DELAY_MS: '3000000' });
    const { task, operation: id } = await create();
    expect(await deliver({ url: slow.url })).toBe('sent');
    await expect.poll(async () => (await operation(id)).execution).toBe('running');
    expect((await view(task)).status).toMatchObject({
      text: 'Принято, выполняется',
      tone: 'neutral',
    });
    expect(await reported(task)).toBe(false);
    expect(await executions(task)).toEqual([]);

    await stack.emulatorDb.query('UPDATE operations SET run_after = now() WHERE reference = $1', [
      task,
    ]);
    await confirmed(task);
    expect(await reported(task)).toBe(true);
    await slow.kill('SIGTERM');
  });

  test('попытка посчитана и записана до отправки, транзакция во время запроса не открыта', async () => {
    const { operation: id } = await create();
    let seen: unknown;
    gateway.handle(async (call) => {
      // NOWAIT fails if the sender still holds the operation
      await withTx(stack.appOwnerDb, (tx) =>
        tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE NOWAIT', [id]),
      );
      seen = { attempts: await attempts(id), queue: await queue(id), sent: call.sent };
      call.answer(202, factBody(id));
    });
    await deliver();
    const [attempt] = await attempts(id);
    expect(seen).toMatchObject({
      attempts: [{ number: 1, outcome: 'in_flight', finished_at: null }],
      queue: { attempts_in_cycle: 1, lease_token: attempt.attempt_id },
      sent: { operation_id: id, attempt_id: attempt.attempt_id },
    });
    expect(gateway.calls[0]?.headers.authorization).toBe(`Bearer ${EMULATOR_TOKEN}`);
    expect(attempt.finished_at.getTime()).toBeGreaterThanOrEqual(attempt.started_at.getTime());
  });

  test('строка операции занята: берётся следующая, без ожидания и без замка на очереди', async () => {
    const [busy, free] = [await create(), await create()];
    await withTx(stack.appOwnerDb, async (tx) => {
      // what a callback does: the operation first, then its queue row
      await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR NO KEY UPDATE', [busy.operation]);
      const blocked = applicationIsBlocked(stack.appOwnerDb).then(() => 'blocked');
      expect(await Promise.race([deliver(), blocked])).toBe('sent');
      expect(await Promise.race([deliver(), blocked])).toBe('idle');
      await tx.query('SELECT 1 FROM outbox WHERE operation_id = $1 FOR UPDATE NOWAIT', [
        busy.operation,
      ]);
    });
    expect(await attempts(busy.operation)).toEqual([]);
    expect(await attempts(free.operation)).toHaveLength(1);
    expect(await deliver()).toBe('sent');
  });

  test('40 операций, 10 отправителей сразу: по одной попытке на операцию', async () => {
    const ids: Ids[] = [];
    for (let i = 0; i < 40; i++) ids.push(await create());
    const lane = async () => {
      while ((await deliver()) !== 'idle');
    };
    await Promise.all(Array.from({ length: 10 }, lane));
    const { rows } = await stack.appOwnerDb.query(
      `SELECT operation_id, count(*)::int AS n FROM delivery_attempts
       WHERE operation_id = ANY($1) GROUP BY 1`,
      [ids.map((i) => i.operation)],
    );
    expect(rows).toHaveLength(40);
    expect(rows.filter((r) => r.n !== 1)).toEqual([]);
  });
});

describe('временная ошибка', () => {
  const status =
    (code: number): Handler =>
    (call) =>
      call.answer(code, '{"code":"X"}');
  const partial: Handler = ({ res }) => {
    res.writeHead(202, { 'content-type': 'application/json', 'content-length': '500' });
    res.write('{"operation_id":');
  };

  test.each<[string, Handler, string]>([
    ['408', status(408), '408'],
    ['429', status(429), '429'],
    ['500', status(500), '500'],
    ['503', status(503), '503'],
    ['обрыв до ответа', ({ res }) => void res.destroy(), 'UND_ERR_SOCKET'],
    [
      'обрыв посреди тела',
      (call) => {
        partial(call);
        setImmediate(() => call.res.destroy());
      },
      'UND_ERR_SOCKET',
    ],
    ['ответа нет', () => {}, 'TIMEOUT'],
    ['тело не закончено', partial, 'TIMEOUT'],
  ])('%s: ждёт повтора, затем тот же operation_id с новой попыткой', async (_name, fail, code) => {
    const { task, operation: id } = await create();
    gateway.handle(fail);
    expect(await deliver({ timeoutMs: 300 })).toBe('sent');
    const op = await operation(id);
    expect(op).toMatchObject({
      delivery: 'retry_wait',
      execution: 'unconfirmed',
      row_version: '2',
    });
    expect(op.delivery_reason).toMatch(/[а-я]/);
    expect(technicalWords(op.delivery_reason)).toEqual([]); // the code is in the attempt
    const queued = await queue(id);
    expect(queued).toMatchObject({ attempts_in_cycle: 1, lease_token: null, lease_until: null });
    expect(queued.due_in).toBeGreaterThan(3);
    expect(queued.due_in).toBeLessThanOrEqual(5);
    expect(await attempts(id)).toMatchObject([{ outcome: 'transient_error', code }]);
    expect(await history(id)).toMatchObject([
      {
        action: 'delivery_changed',
        actor_kind: 'system',
        actor_name: 'worker',
        before: { delivery: 'pending' },
        after: { delivery: 'retry_wait' },
      },
    ]);
    expect((await history(id))[0].reason).toContain(op.delivery_reason);
    expect((await view(task)).status.code).toBe('retry_wait');
    expect(await deliver()).toBe('idle'); // not due yet

    await makeDue(id);
    expect(await deliver({ timeoutMs: 300 })).toBe('sent');
    // signs are the same, so an operator's open card is not outdated by a mere retry
    expect((await operation(id)).row_version).toBe('2');

    gateway.reset();
    await makeDue(id);
    expect(await deliver()).toBe('sent');
    await confirmed(task);
    const all = await attempts(id);
    expect(all.map((a) => [a.number, a.outcome])).toEqual([
      [1, 'transient_error'],
      [2, 'transient_error'],
      [3, 'delivered'],
    ]);
    expect(gateway.calls[0]?.sent).toMatchObject({
      operation_id: id,
      attempt_id: all[2].attempt_id,
      reference: task,
    });
    expect(await executions(task)).toHaveLength(1);
    expect((await operation(id)).delivery_reason).toBeNull();
  });

  test('соединение не установлено', async () => {
    const { operation: id } = await create();
    const closed = await startGateway(stack.emulatorUrl);
    await closed.close();
    expect(await deliver({ url: closed.url })).toBe('sent');
    expect(await attempts(id)).toMatchObject([
      { outcome: 'transient_error', code: 'ECONNREFUSED' },
    ]);
  });

  test('ответ потерян после исполнения: повтор с тем же ID, одно исполнение по reference', async () => {
    const { task, operation: id } = await create();
    // no callback can arrive, so only the repeated POST can bring the outcome
    await stack.killEmulator();
    await stack.startEmulator({ ...FAST, CALLBACK_URL: 'http://127.0.0.1:1/' });
    try {
      gateway.handle(async (call) => {
        await call.forward();
        await expect.poll(async () => (await executions(task)).length).toBe(1);
        call.res.destroy();
      });
      await deliver();
      expect((await operation(id)).delivery).toBe('retry_wait');
      gateway.reset();
      await makeDue(id);
      await deliver();
      expect(await received(task)).toMatchObject([{ operation_id: id, post_count: 2 }]);
      expect((await view(task)).status.text).toBe('Выполнено');
      expect(await executions(task)).toHaveLength(1);
      expect((await attempts(id)).at(-1)).toMatchObject({ outcome: 'delivered', code: '200' });
    } finally {
      await stack.killEmulator();
      await stack.startEmulator(FAST);
    }
  });

  test('лимит: последняя ошибка сразу даёт «нужна помощь», новых попыток нет', async () => {
    const { task, operation: id } = await create();
    gateway.handle(status(503));
    for (let i = 1; i <= 3; i++) {
      expect(await deliver({ maxAttempts: 3 })).toBe('sent');
      expect((await operation(id)).delivery).toBe(i < 3 ? 'retry_wait' : 'needs_help');
      await makeDue(id);
    }
    expect(await deliver({ maxAttempts: 3 })).toBe('idle');
    expect(gateway.calls).toHaveLength(3);
    expect(await queue(id)).toBeUndefined();
    const op = await operation(id);
    expect(op).toMatchObject({ row_version: '3', execution: 'unconfirmed' });
    expect(op.delivery_reason).toContain('временно недоступна');
    expect(op.delivery_reason).toContain('3');
    expect((await view(task)).status.code).toBe('needs_help');
    expect((await history(id)).map((h) => [h.before.delivery, h.after.delivery])).toEqual([
      ['pending', 'retry_wait'],
      ['retry_wait', 'retry_wait'],
      ['retry_wait', 'needs_help'],
    ]);

    // a new cycle: the limit starts again, the numbers go on
    await stack.appOwnerDb.query(`UPDATE operations SET delivery = 'pending' WHERE id = $1`, [id]);
    await stack.appOwnerDb.query('INSERT INTO outbox (operation_id) VALUES ($1)', [id]);
    await deliver({ maxAttempts: 3 });
    expect((await attempts(id)).map((a) => a.number)).toEqual([1, 2, 3, 4]);
    expect(await queue(id)).toMatchObject({ attempts_in_cycle: 1 });
  });
});

test('лимит уменьшили, пока операция ждёт повтора: причина остаётся последней известной', async () => {
  const { operation: id } = await create();
  gateway.handle((call) => call.answer(503, ''));
  await deliver();
  await makeDue(id);
  expect(await deliver({ maxAttempts: 1 })).toBe('exhausted');
  expect(gateway.calls).toHaveLength(1);
  const op = await operation(id);
  expect(op.delivery).toBe('needs_help');
  expect(op.delivery_reason).toBe(
    'Автоматические попытки кончились (1). Внешняя система временно недоступна',
  );
  expect(await attempts(id)).toMatchObject([{ outcome: 'transient_error' }]);
});

describe('отказ без повтора', () => {
  async function refusedAs(id: string, delivery: string, outcome: string, code: string) {
    expect(await queue(id)).toBeUndefined();
    expect(await deliver()).toBe('idle');
    expect(await attempts(id)).toMatchObject([{ outcome, code }]);
    const op = await operation(id);
    expect(op).toMatchObject({ delivery, execution: 'unconfirmed', row_version: '2' });
    expect(op.delivery_reason).toMatch(/[а-я]/);
    const known = { texts: ['OBJ-0000'] };
    for (const { reason } of await history(id)) expect(technicalWords(reason, known)).toEqual([]);
    const opened = { action: 'discrepancy_opened', after: { kind: 'content_mismatch' } };
    expect(await history(id)).toMatchObject([
      ...(code === '409' ? [opened] : []),
      {
        action: 'delivery_changed',
        actor_name: 'worker',
        before: { delivery: 'pending', delivery_reason: null },
        after: { delivery, delivery_reason: op.delivery_reason },
      },
    ]);
    return op.delivery_reason as string;
  }

  test('422 настоящего эмулятора: отклонено, причина видна инициатору', async () => {
    const { task, operation: id } = await create('OBJ-0000');
    expect(await deliver()).toBe('sent');
    expect(await refusedAs(id, 'rejected', 'rejected', '422')).toBe('Объект OBJ-0000 не найден');
    expect(await view(task)).toMatchObject({
      status: { code: 'rejected', action: 'create_corrected' },
      reason: 'Объект OBJ-0000 не найден',
    });
    expect(await received(task)).toEqual([]);
  });

  test('409 настоящего эмулятора: ID занят другим содержанием', async () => {
    const { task, operation: id } = await create();
    await stack.emulatorDb.query(
      `INSERT INTO operations (operation_id, reference, payload, status, version, result, run_after)
       VALUES ($1, 'другое', '{}', 'succeeded', 3, '{"summary":"s","reference":"r"}', now())`,
      [id],
    );
    expect(await deliver()).toBe('sent');
    expect(await refusedAs(id, 'needs_help', 'permanent_error', '409')).toContain('содержанием');
    expect(await received(task)).toEqual([]);
  });

  test('неверный токен: 401 настоящего эмулятора', async () => {
    const { task, operation: id } = await create();
    await deliver({ token: 'wrong' });
    expect(await refusedAs(id, 'needs_help', 'permanent_error', '401')).toContain('не приняла');
    expect(await received(task)).toEqual([]);
  });

  test.each([301, 302, 307, 400, 403, 404, 409, 410])('%i: нужна помощь', async (code) => {
    const { operation: id } = await create();
    const elsewhere = { location: `${gateway.url}/elsewhere` };
    gateway.handle((call) => call.answer(code, '{}', code < 400 ? elsewhere : {}));
    await deliver();
    expect(gateway.calls).toHaveLength(1); // a redirect is not followed
    await refusedAs(id, 'needs_help', 'permanent_error', String(code));
  });

  /** Valid JSON that JSON.stringify cannot write back: it runs out of stack. */
  const DEEP = '['.repeat(30_000) + ']'.repeat(30_000);
  const big = (id: string, size: number) => factBody(id).padEnd(size, ' ');
  test.each<[string, number, (id: string) => string | Buffer]>([
    ['не JSON', 200, () => '<html>ok</html>'],
    ['пустой ответ', 202, () => ''],
    ['не UTF-8', 202, (id) => Buffer.concat([Buffer.from(factBody(id)), Buffer.from([0xff])])],
    ['факт о другой операции', 202, () => factBody(randomUUID())],
    ['succeeded без результата', 200, (id) => factBody(id, { status: 'succeeded' })],
    ['больше 64 КБ', 202, (id) => big(id, 64 * 1024 + 1)],
    ['422 не JSON', 422, () => 'плохо'],
    ['422 без message', 422, () => '{"code":"X"}'],
    ['422 с U+0000', 422, () => JSON.stringify({ code: 'X', message: 'a\0' })],
    ['422 больше 64 КБ', 422, () => '{"code":"X","message":"y"}'.padEnd(64 * 1024 + 1)],
    ['глубокая вложенность', 202, () => DEEP],
    ['годный факт с глубоким полем', 202, (id) => factBody(id, { x: '@' }).replace('"@"', DEEP)],
    ['422 с глубоким полем', 422, () => `{"code":"X","message":"y","x":${DEEP}}`],
  ])('неразборчиво: %s', async (_name, code, body) => {
    const { operation: id } = await create();
    gateway.handle((call) => call.answer(code, body(id)));
    expect(await deliver()).toBe('sent');
    await refusedAs(id, 'needs_help', 'unreadable', String(code));
    expect(gateway.calls).toHaveLength(1);
  });

  test.each([
    [503, 'retry_wait', 'transient_error'],
    [403, 'needs_help', 'permanent_error'],
  ])('%i с глубокой вложенностью: решает код ответа', async (code, delivery, outcome) => {
    const { operation: id } = await create();
    gateway.handle((call) => call.answer(code, DEEP));
    await deliver();
    expect((await operation(id)).delivery).toBe(delivery);
    expect(await attempts(id)).toMatchObject([{ outcome, code: String(code) }]);
  });

  test('ровно 64 КБ читается', async () => {
    const { operation: id } = await create();
    gateway.handle((call) => call.answer(202, big(id, 64 * 1024)));
    await deliver();
    expect((await operation(id)).delivery).toBe('accepted');
  });

  test.each<[string, number, (id: string) => string]>([
    ['в годном ответе', 202, (id) => factBody(id, { echo: EMULATOR_TOKEN })],
    ['в отказе', 422, () => JSON.stringify({ code: 'X', message: `Токен ${EMULATOR_TOKEN}` })],
    ['записан через \\u', 202, (id) => factBody(id, { echo: '@' }).replace('@', escapedToken)],
    ['весь через \\u', 202, (id) => factBody(id, { echo: '@' }).replace('@', fullyEscaped)],
    [
      'обоими способами',
      202,
      () => JSON.stringify([EMULATOR_TOKEN, '@']).replace('@', escapedToken),
    ],
    ['через \\u, ответ оборван', 202, () => `{"echo":"${escapedToken}`],
    ['через \\u, больше 64 КБ', 202, () => `{"echo":"${escapedToken}"}`.padEnd(64 * 1024 + 1)],
  ])('в ответе наш токен, %s: неразборчиво, хранится со звёздочками', async (_n, code, body) => {
    const { operation: id } = await create();
    gateway.handle((call) => call.answer(code, body(id)));
    await deliver();
    await refusedAs(id, 'needs_help', 'unreadable', String(code));
    const [{ response_excerpt: excerpt }] = await attempts(id);
    expect(excerpt).toContain('***');
    expect(excerpt).not.toContain(EMULATOR_TOKEN.slice(1)); // what both ways of writing share
    expect(excerpt).not.toContain(fullyEscaped);
    expect(await dump()).not.toContain(EMULATOR_TOKEN);
  });

  test('наш токен в ответе 503 не отменяет повтор', async () => {
    const { operation: id } = await create();
    gateway.handle((call) => call.answer(503, `Bearer ${EMULATOR_TOKEN}`));
    await deliver();
    expect(await attempts(id)).toMatchObject([
      { outcome: 'transient_error', response_excerpt: 'Bearer ***' },
    ]);
  });

  /** The first letter written as \u0074: the same JSON value in other characters. */
  const escapedToken = `\\u${EMULATOR_TOKEN.charCodeAt(0).toString(16).padStart(4, '0')}${EMULATOR_TOKEN.slice(1)}`;
  const fullyEscaped = Array.from(
    EMULATOR_TOKEN,
    (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  ).join('');
  const dump = async () =>
    (
      await stack.appOwnerDb.query(
        `SELECT (SELECT string_agg(a::text, '') FROM delivery_attempts a)
             || (SELECT string_agg(l::text, '') FROM audit_log l)
             || (SELECT string_agg(o::text, '') FROM operations o) AS dump`,
      )
    ).rows[0].dump;

  test('косая черта в токене: в ответе она бывает записана как \\/', async () => {
    const { operation: id } = await create();
    gateway.handle((call) => call.answer(503, String.raw`Bearer a/b, "a\/b", "\u0061\u002Fb"`));
    await deliver({ token: 'a/b' });
    expect(await attempts(id)).toMatchObject([{ response_excerpt: 'Bearer ***, "***", "***"' }]);
  });

  test('отрывок ответа: до 500 символов, без U+0000, без половин символа и без токена', async () => {
    const tail = `😀\0\x01"${EMULATOR_TOKEN}"`;
    for (const body of [
      tail.repeat(300),
      `${'x'.repeat(499)}😀`,
      'x'.repeat(485) + EMULATOR_TOKEN,
    ]) {
      const { operation: id } = await create();
      gateway.handle((call) => call.answer(200, body));
      await deliver();
      const [{ response_excerpt: excerpt }] = await attempts(id);
      expect(excerpt.length).toBeLessThanOrEqual(500);
      expect(excerpt.length).toBeGreaterThan(450);
      expect(excerpt.isWellFormed()).toBe(true);
    }
    const { operation: id } = await create();
    const message = 'м'.repeat(2000);
    gateway.handle((call) => call.answer(422, JSON.stringify({ code: 'X', message })));
    await deliver();
    expect((await operation(id)).delivery_reason.length).toBeLessThanOrEqual(500);
    expect(await dump()).not.toContain(EMULATOR_TOKEN.slice(0, 12));
  });
});

describe('факт раньше ответа на отправку', () => {
  /** Lets the emulator finish everything before the answer to the POST is released. */
  const afterResult =
    (task: string, reply: (call: Call, real: { status: number; body: string }) => void): Handler =>
    async (call) => {
      const real = await call.forward();
      await confirmed(task);
      reply(call, real);
    };

  test('обычный ответ приходит последним: итог сохраняется', async () => {
    const { task, operation: id } = await create();
    gateway.handle(afterResult(task, (call, real) => call.answer(real.status, real.body)));
    expect(await deliver()).toBe('sent');
    expect((await view(task)).status.text).toBe('Выполнено');
    expect(await attempts(id)).toMatchObject([{ outcome: 'delivered' }]);
    expect((await history(id)).at(-1)).toMatchObject({
      action: 'fact_stale',
      actor_name: 'worker',
      source: 'send_response',
    });
  });

  test.each<[string, number, string, string]>([
    ['500', 500, '', 'transient_error'],
    ['422', 422, '{"code":"X","message":"нет"}', 'rejected'],
    ['404', 404, '{}', 'permanent_error'],
    ['неразборчиво', 200, '{', 'unreadable'],
  ])('поздняя ошибка %s не переводит доставку назад', async (_name, status, body, outcome) => {
    const { task, operation: id } = await create();
    let before: unknown;
    gateway.handle(
      afterResult(task, async (call) => {
        before = await operation(id);
        call.answer(status, body);
      }),
    );
    expect(await deliver({ maxAttempts: 1 })).toBe('sent');
    expect(await operation(id)).toEqual(before);
    expect(before).toMatchObject({ delivery: 'accepted', execution: 'succeeded' });
    expect(await attempts(id)).toMatchObject([{ outcome }]);
    expect(await queue(id)).toBeUndefined();
    expect((await history(id)).map((h) => h.action)).not.toContain('delivery_changed');
  });
});

describe('аренда потеряна', () => {
  /** Starts a delivery and returns once its request is held by the gateway. */
  async function held(over: Over = {}) {
    const arrived = latch<Call>();
    gateway.handle((call) => arrived.open(call));
    const done = deliver(over);
    return { call: await arrived.opened, done };
  }

  test('действующую аренду никто не перехватывает', async () => {
    const { operation: id } = await create();
    const first = await held();
    expect(await deliver()).toBe('idle');
    expect(await queue(id)).toMatchObject({ attempts_in_cycle: 1 });
    first.call.answer(202, factBody(id));
    expect(await first.done).toBe('sent');
  });

  test.each<[string, number, string, string]>([
    ['500', 500, '', 'transient_error'],
    ['422', 422, '{"code":"X","message":"нет"}', 'rejected'],
    ['неразборчиво', 200, '{', 'unreadable'],
  ])('поздняя ошибка %s меняет только свою попытку', async (_name, status, body, outcome) => {
    const { task, operation: id } = await create();
    const first = await held();
    await expireLease(id);
    const second = await held();
    expect((await attempts(id)).map((a) => a.outcome)).toEqual(['abandoned', 'in_flight']);
    expect(second.call.sent.operation_id).toBe(first.call.sent.operation_id);
    expect(second.call.sent.attempt_id).not.toBe(first.call.sent.attempt_id);

    const [op, queued] = [await operation(id), await queue(id)];
    first.call.answer(status, body);
    expect(await first.done).toBe('sent');
    expect((await attempts(id)).map((a) => a.outcome)).toEqual([outcome, 'in_flight']);
    expect(await operation(id)).toEqual(op);
    const { due_in: _a, ...after } = await queue(id);
    const { due_in: _b, ...before } = queued;
    expect(after).toEqual(before);
    expect(await history(id)).toEqual([]);

    const real = await second.call.forward();
    second.call.answer(real.status, real.body);
    await second.done;
    await confirmed(task);
    expect(await executions(task)).toHaveLength(1);
  });

  test('лимит израсходован прерванной попыткой: «нужна помощь»; поздний факт применяется', async () => {
    const { task, operation: id } = await create();
    const first = await held({ maxAttempts: 1 });
    await expireLease(id);
    expect(await deliver({ maxAttempts: 1 })).toBe('exhausted');
    expect(gateway.calls).toHaveLength(1);
    expect(await attempts(id)).toMatchObject([{ outcome: 'abandoned', code: null }]);
    expect((await attempts(id))[0].finished_at).toBeInstanceOf(Date);
    const op = await operation(id);
    expect(op).toMatchObject({ delivery: 'needs_help', row_version: '2' });
    expect(op.delivery_reason).toContain('прервана');
    expect(await queue(id)).toBeUndefined();
    expect(await history(id)).toMatchObject([
      { action: 'delivery_changed', after: { delivery: 'needs_help' }, reason: op.delivery_reason },
    ]);
    expect(await deliver({ maxAttempts: 1 })).toBe('idle');

    const real = await first.call.forward();
    first.call.answer(real.status, real.body);
    await first.done;
    expect(await attempts(id)).toMatchObject([{ outcome: 'delivered', code: '202' }]);
    expect((await operation(id)).delivery).toBe('accepted');
    await confirmed(task);
    expect(await executions(task)).toHaveLength(1);
  });

  describe('попытка умершего отправителя', () => {
    const { leaseMs } = defaults;
    const sweep = () => abandonLostAttempts({ pool: stack.appDb, delivery: { leaseMs } });
    /** The attempt began one second more than a lease ago; its lease itself is not touched. */
    const makeOld = (id: string) =>
      stack.appOwnerDb.query(
        `UPDATE delivery_attempts SET started_at = now() - $2 * interval '1 millisecond'
         WHERE operation_id = $1`,
        [id, leaseMs + 1000],
      );
    const state = async (id: string) => {
      const { due_in: _due, ...queued } = (await queue(id)) ?? {};
      return { op: await operation(id), queued, history: await history(id) };
    };

    test('итог принёс обратный вызов: старше аренды помечается, поздний ответ принят', async () => {
      const { task, operation: id } = await create();
      const { call, done } = await held();
      const real = await call.forward();
      await confirmed(task);
      expect(await queue(id)).toBeUndefined();
      const before = await state(id);
      await sweep();
      expect(await attempts(id)).toMatchObject([{ outcome: 'in_flight' }]); // may still be answered

      await makeOld(id);
      await sweep();
      const [attempt] = await attempts(id);
      expect(attempt).toMatchObject({ outcome: 'abandoned', code: null });
      expect(attempt.finished_at).toBeInstanceOf(Date);
      expect(await state(id)).toEqual(before);

      call.answer(real.status, real.body);
      expect(await done).toBe('sent');
      expect(await attempts(id)).toMatchObject([{ outcome: 'delivered', code: '202' }]);
      expect((await view(task)).status.text).toBe('Выполнено');
    });

    test('действующая аренда: не тронута; после её конца помечена, лимит считается верно', async () => {
      const { operation: id } = await create();
      const { call, done } = await held({ maxAttempts: 1 });
      await makeOld(id);
      const before = await state(id);
      await sweep();
      expect(await attempts(id)).toMatchObject([{ outcome: 'in_flight', finished_at: null }]);
      expect(await state(id)).toEqual(before);

      await expireLease(id);
      const expired = await state(id);
      await sweep();
      expect(await attempts(id)).toMatchObject([{ outcome: 'abandoned' }]);
      expect(await state(id)).toEqual(expired);

      // the claim finds the attempt labelled already and must still know that it was interrupted
      expect(await deliver({ maxAttempts: 1 })).toBe('exhausted');
      expect((await operation(id)).delivery_reason).toContain('прервана');
      call.answer(500, '');
      await done;
    });
  });
});

describe('процесс worker', () => {
  const LOOP = { SCHEDULES: 'on', WORKER_POLL_MS: '50', DB_RETRY_PAUSE_MS: '200' };
  const settled = async (ids: Ids[]) =>
    (
      await stack.appOwnerDb.query(
        `SELECT count(*)::int AS n FROM operations WHERE id = ANY($1) AND execution = 'succeeded'`,
        [ids.map((i) => i.operation)],
      )
    ).rows[0].n as number;

  test('SCHEDULES=off: цикла нет', async () => {
    const { operation: id } = await create();
    const worker = await stack.spawnWorker({ ...LOOP, SCHEDULES: 'off' });
    const probe = await stack.spawnWorker({ ...LOOP, EMULATOR_URL: gateway.url });
    // the attempt is recorded before its request arrives, so wait for the request
    await expect.poll(() => gateway.calls.length).toBe(1);
    expect(await attempts(id)).toHaveLength(1);
    expect(worker.output()).not.toContain('"msg":"delivery');
    await Promise.all([worker.kill('SIGTERM'), probe.kill('SIGTERM')]);
  });

  test('два worker и 50 операций при сбое и возврате: попытки не пересекаются, 50 исполнений', async () => {
    const ids: Ids[] = [];
    for (let i = 0; i < 50; i++) ids.push(await create());
    const operations = ids.map((i) => i.operation);
    await stack.killEmulator();
    const env = { ...LOOP, RETRY_BASE_MS: '100', RETRY_MAX_MS: '400', MAX_ATTEMPTS: '1000' };
    const workers = await Promise.all([stack.spawnWorker(env), stack.spawnWorker(env)]);
    const tried = async () =>
      (
        await stack.appOwnerDb.query(
          `SELECT count(*)::int AS n FROM outbox
           WHERE operation_id = ANY($1) AND attempts_in_cycle >= 2`,
          [operations],
        )
      ).rows[0].n;
    await expect.poll(tried, { timeout: 30_000 }).toBe(50);
    await stack.startEmulator(FAST);
    await expect.poll(() => settled(ids), { timeout: 60_000 }).toBe(50);

    // a callback may confirm an operation before its sender has recorded the answer
    const outcomes = async () =>
      (
        await stack.appOwnerDb.query(
          `SELECT DISTINCT outcome FROM delivery_attempts WHERE operation_id = ANY($1)`,
          [operations],
        )
      ).rows.map((r) => r.outcome);
    await expect.poll(outcomes).not.toContain('in_flight');
    expect(await outcomes()).not.toContain('abandoned');

    const { rows: overlapping } = await stack.appOwnerDb.query(
      `SELECT a.operation_id FROM delivery_attempts a JOIN delivery_attempts b
         ON b.operation_id = a.operation_id AND b.number > a.number
       WHERE a.operation_id = ANY($1)
         AND (a.finished_at IS NULL OR a.finished_at > b.started_at)`,
      [operations],
    );
    expect(overlapping).toEqual([]);
    const { rows: counts } = await stack.emulatorDb.query(
      `SELECT reference, count(*)::int AS n FROM executions WHERE reference = ANY($1) GROUP BY 1`,
      [ids.map((i) => i.task)],
    );
    expect(counts).toHaveLength(50);
    expect(counts.filter((c) => c.n !== 1)).toEqual([]);
    for (const worker of workers) {
      expect(worker.output()).toContain('"msg":"delivery attempt"');
      expect(worker.output()).not.toContain(EMULATOR_TOKEN);
    }
    await Promise.all(workers.map((w) => w.kill('SIGTERM')));
  });

  test('сбой БД: процесс жив и после возврата отправляет', async () => {
    const worker = await stack.spawnWorker(LOOP);
    try {
      await stack.stopDb('app');
      await expect
        .poll(() => worker.output(), { timeout: 15_000 })
        .toContain('"msg":"delivery step failed"');
    } finally {
      await stack.startDb('app');
    }
    await expect
      .poll(async () => (await anna.get('/api/me')).status, { timeout: 15_000 })
      .toBe(200);
    const { task } = await create();
    await confirmed(task);
    expect(worker.alive()).toBe(true);
    await worker.kill('SIGTERM');
  });

  test('SIGTERM: начатая отправка доведена до записи, новых нет', async () => {
    const { operation: id } = await create();
    const arrived = latch<Call>();
    gateway.handle((call) => arrived.open(call));
    const worker: Proc = await stack.spawnWorker({ ...LOOP, EMULATOR_URL: gateway.url });
    const call = await arrived.opened;
    const exited = worker.kill('SIGTERM');
    await expect.poll(() => worker.output()).toContain('"msg":"delivery loop stopping"');
    const { operation: later } = await create();
    call.answer(202, factBody(id));
    await exited;
    expect((await operation(id)).delivery).toBe('accepted');
    expect(await attempts(id)).toMatchObject([{ outcome: 'delivered' }]);
    expect(await attempts(later)).toEqual([]);
  });
});

describe('nextDelayMs и конфигурация', () => {
  test.each([
    [1, 5_000],
    [2, 10_000],
    [7, 320_000],
    [8, 600_000],
    [10, 600_000],
    [5000, 600_000],
  ])('попытка %i: %i мс ±20%%', (attempt, middle) => {
    const cfg = { retryBaseMs: 5_000, retryMaxMs: 600_000 };
    expect(nextDelayMs(attempt, cfg, () => 0)).toBe(middle * 0.8);
    expect(nextDelayMs(attempt, cfg, () => 0.5)).toBe(middle);
    expect(nextDelayMs(attempt, cfg, () => 1 - 2 ** -53)).toBeLessThanOrEqual(middle * 1.2);
    expect(nextDelayMs(attempt, cfg, () => 0.999)).toBeGreaterThan(middle * 1.19);
  });

  const env = {
    DATABASE_URL: 'postgres://x',
    EMULATOR_URL: 'http://emulator:3200/',
    EMULATOR_TOKEN: 't',
    CALLBACK_SECRET: 's',
  };

  test('значения по умолчанию', () => {
    expect(loadConfig(env).delivery).toMatchObject({
      sendTimeoutMs: 10_000,
      leaseMs: 30_000,
      retryBaseMs: 5_000,
      retryMaxMs: 600_000,
      maxAttempts: 10,
      parallel: 10,
    });
  });

  test.each([
    ['25000', '30000'],
    ['5000', '10000'],
    ['500', '1000'],
  ])('таймаут %s при аренде %s допустим', (SEND_TIMEOUT_MS, LEASE_MS) => {
    expect(loadConfig({ ...env, SEND_TIMEOUT_MS, LEASE_MS }).delivery).toMatchObject({
      sendTimeoutMs: Number(SEND_TIMEOUT_MS),
      leaseMs: Number(LEASE_MS),
    });
  });

  test.each<[string, Record<string, string>]>([
    ['таймаут равен аренде', { SEND_TIMEOUT_MS: '30000' }],
    ['аренда короче таймаута', { LEASE_MS: '9000' }],
    ['до аренды 10 с меньше 5 с', { LEASE_MS: '10000', SEND_TIMEOUT_MS: '5001' }],
    ['до аренды 30 с меньше 5 с', { SEND_TIMEOUT_MS: '25001' }],
    ['короткая аренда, таймаут больше половины', { LEASE_MS: '1000', SEND_TIMEOUT_MS: '501' }],
    ['отправителей больше, чем соединений', { WORKER_PARALLEL: '11' }],
    ['кавычка в токене', { EMULATOR_TOKEN: 'a"b' }],
    ['обратная косая черта в токене', { EMULATOR_TOKEN: 'a\\b' }],
    ['нет адреса', { EMULATOR_URL: '' }],
    ['адрес не HTTP', { EMULATOR_URL: 'ftp://x' }],
    ['нет токена', { EMULATOR_TOKEN: '' }],
    ['токен с переводом строки', { EMULATOR_TOKEN: 'a\nb' }],
    ['нет ключа подписи', { CALLBACK_SECRET: '' }],
    ['попыток ноль', { MAX_ATTEMPTS: '0' }],
    ['не число', { RETRY_BASE_MS: '5s' }],
  ])('%s: запуск невозможен', (_name, over) => {
    expect(() => loadConfig({ ...env, ...over })).toThrow();
  });
});
