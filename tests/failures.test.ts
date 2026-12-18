import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';
import { deliverOnce } from '../apps/api/src/exchange/deliver.js';
import { ExternalClient } from '../apps/api/src/exchange/external-client.js';
import { type Client, loginAs, readReply } from './support/client.js';
import { exchangeOf, HOUR, type Mode } from './support/exchange.js';
import { type Gateway, startGateway } from './support/gateway.js';
import { EMULATOR_TOKEN, type Stack, startStack } from './support/stack.js';

let stack: Stack;
/** Only counts and observes the requests here; every failure comes from the emulator itself. */
let gateway: Gateway;
let anna: Client;

beforeAll(async () => {
  stack = await startStack({
    emulatorEnv: { EXECUTION_DELAY_MS: '0', CALLBACK_RETRY_BASE_MS: '50' },
  });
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
  expect((await control('DELETE')).status).toBe(204);
});

const { create, operation, queue, attempts, makeDue, expireLease, ...seen } = exchangeOf(() => ({
  stack,
  client: anna,
}));
const { view, confirmed, executions, received, inbox, outgoing } = seen;
const { control, turnOn, withholdEvents, releaseEvents: release } = seen;

const defaults = loadConfig({
  DATABASE_URL: 'postgres://unused',
  EMULATOR_URL: 'http://unused',
  EMULATOR_TOKEN: 'unused',
  CALLBACK_SECRET: 'unused',
}).delivery;
const deliver = (over: Partial<typeof defaults> = {}) =>
  deliverOnce({
    pool: stack.appDb,
    client: new ExternalClient({ url: gateway.url, token: EMULATOR_TOKEN, timeoutMs: 5000 }),
    delivery: { ...defaults, ...over },
    random: () => 0.5,
  });

const modes = async () => (await control('GET')).body as Mode[];
const mode = async (kind: string) => (await modes()).find((m) => m.kind === kind);
const inboxOf = async (id: string, count: number) => {
  await expect.poll(async () => (await inbox(id)).length, { timeout: 10_000 }).toBe(count);
  return (await inbox(id)).map((e) => [/"version":\d/.exec(e.body)?.[0].at(-1), e.disposition]);
};

const newOperation = (object_code = 'OBJ-1001') => ({
  operation_id: randomUUID(),
  attempt_id: randomUUID(),
  reference: `ref-${randomUUID()}`,
  payload: { title: 'Осмотр', object_code, instructions: 'Проверить узел' },
});
const request = async (path = '', body?: object | string, base = stack.emulatorUrl) =>
  readReply(
    await fetch(`${base}/operations${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${EMULATOR_TOKEN}` },
      body: body && JSON.stringify(body),
    }),
  );
const honest = async (id: string) => (await request(`/${id}`)).body as { status: string };
const finished = (id: string) =>
  expect
    .poll(async () => (await honest(id)).status, { timeout: 10_000 })
    .toMatch(/^(succeeded|failed)$/);

describe('повторы приложения', () => {
  test('T-04: ответ потерян, события задержаны; повтор даёт «Выполнено» и одно исполнение', async () => {
    const { task, operation: id } = await create();
    await turnOn('lose_response_after_execution', 1);
    await withholdEvents();
    const known: unknown[] = [];
    gateway.handle(async (call) => {
      known.push({ op: await operation(id), executed: (await executions(task)).length });
      await call.relay();
    });

    expect(await deliver()).toBe('sent');
    expect(await attempts(id)).toMatchObject([
      { outcome: 'transient_error', code: 'UND_ERR_SOCKET' },
    ]);
    await makeDue(id);
    expect(await deliver()).toBe('sent');

    // a second execution would be visible once nothing with this reference is unfinished
    await expect
      .poll(async () => (await received(task)).map((o) => o.status))
      .not.toEqual(expect.arrayContaining([expect.stringMatching(/accepted|running/)]));
    expect(await executions(task), 'исполнения по reference').toHaveLength(1);

    // the second POST went out after the execution, and the application knew nothing about it
    expect(known).toHaveLength(2);
    expect(known[1]).toMatchObject({
      op: { delivery: 'retry_wait', execution: 'unconfirmed', external_version: 0 },
      executed: 1,
    });
    const [first, second] = gateway.calls.map((c) => c.sent);
    expect(first?.operation_id).toBe(id);
    expect(second?.operation_id).toBe(id);
    expect(second?.attempt_id).not.toBe(first?.attempt_id);
    const [own, ...others] = await received(task);
    expect(others).toEqual([]);
    expect(own?.operation_id).toBe(id);
    expect(own?.post_count).toBeGreaterThanOrEqual(2);
    expect(await inbox(id)).toEqual([]);
    expect((await view(task)).status.text).toBe('Выполнено');

    await release(id);
    expect(await inboxOf(id, 2)).toEqual([
      ['3', 'duplicate'],
      ['2', 'stale'],
    ]);
    expect((await view(task)).status.text).toBe('Выполнено');
    expect(await executions(task)).toHaveLength(1);
  });

  test('T-07: недоступна дольше лимита: ровно 10 попыток, паузы растут, одиннадцатой нет', async () => {
    const { task, operation: id } = await create();
    await turnOn('unavailable', null);
    expect(defaults.maxAttempts).toBe(10);
    const short = { retryBaseMs: 20 };
    const pauses: number[] = [];
    for (let n = 1; n <= 10; n++) {
      // waits for the pause to pass: nothing moves the clock in this test
      await expect.poll(() => deliver(short), { interval: 10, timeout: 15_000 }).toBe('sent');
      expect(gateway.calls).toHaveLength(n);
      const { rows } = await stack.appOwnerDb.query(
        `SELECT extract(epoch FROM next_attempt_at - finished_at)::float8 * 1000 AS pause
         FROM outbox JOIN delivery_attempts USING (operation_id)
         WHERE operation_id = $1 AND number = $2`,
        [id, n],
      );
      if (rows[0]) pauses.push(rows[0].pause);
    }
    // 20, 40, 80... ms; no upper bound here, a busy machine only adds to the pause
    expect(pauses).toHaveLength(9);
    for (const [i, pause] of pauses.entries()) expect(pause).toBeGreaterThanOrEqual(20 * 2 ** i);

    const op = await operation(id);
    expect(op).toMatchObject({ delivery: 'needs_help', execution: 'unconfirmed' });
    expect(op.delivery_reason).toMatch(/\(10\).*временно недоступна$/);
    expect((await view(task)).status.code).toBe('needs_help');
    expect(await queue(id)).toBeUndefined();
    expect(await deliver(short)).toBe('idle');
    expect((await attempts(id)).map((a) => a.outcome)).toEqual(Array(10).fill('transient_error'));
    expect(gateway.calls).toHaveLength(10);
    expect(await received(task)).toEqual([]);
  });

  test('T-08: 422: второй попытки нет, причина сохранена', async () => {
    const { task, operation: id } = await create('OBJ-0000');
    await deliver();
    expect(await queue(id)).toBeUndefined();
    expect(await deliver()).toBe('idle');
    expect(gateway.calls).toHaveLength(1);
    expect(await attempts(id)).toMatchObject([{ outcome: 'rejected', code: '422' }]);
    expect(await view(task)).toMatchObject({
      status: { code: 'rejected' },
      reason: 'Объект OBJ-0000 не найден',
    });
  });

  test('T-08: неразборчивый ответ: повтора нет, обратный вызов приносит «Выполнено»', async () => {
    const { task, operation: id } = await create();
    await turnOn('malformed_response', 1);
    await withholdEvents();
    await deliver();
    expect(await queue(id)).toBeUndefined();
    expect(await deliver()).toBe('idle');
    expect(gateway.calls).toHaveLength(1);
    const [attempt, ...more] = await attempts(id);
    expect(more).toEqual([]);
    expect(attempt).toMatchObject({ outcome: 'unreadable', code: '200' });
    expect(() => JSON.parse(attempt.response_excerpt)).toThrow();
    const op = await operation(id);
    expect(op).toMatchObject({ delivery: 'needs_help', execution: 'unconfirmed' });
    expect(op.delivery_reason).toContain('не разобрать');
    expect((await view(task)).status.code).toBe('needs_help');

    await finished(id); // the emulator did execute it
    expect(await executions(task)).toHaveLength(1);
    expect(await inbox(id)).toEqual([]);
    await release(id);
    await confirmed(task);
    expect(await operation(id)).toMatchObject({ delivery: 'accepted', delivery_reason: null });
    expect(await executions(task)).toHaveLength(1);
  });

  test('T-08: неразборчивое событие: в карантине с причиной, ничего не повторяется', async () => {
    const { task, operation: id } = await create();
    await turnOn('malformed_event', 1);
    await deliver();
    await expect
      .poll(async () => (await outgoing(id)).map((e) => e.status))
      .toEqual(['delivered', 'delivered']);
    const events = await inbox(id);
    expect(events.map((e) => e.disposition)).toEqual(['applied', 'quarantined']);
    // it is there at all only because the signature was valid
    expect(events[1]).toMatchObject({ reason: 'Текст сообщения не разобрать', event_id: null });
    expect(() => JSON.parse(events[1].body)).toThrow();
    expect((await outgoing(id)).map((e) => e.attempts)).toEqual([1, 1]);
    expect(await attempts(id)).toHaveLength(1);
    expect(await deliver()).toBe('idle');
    expect((await view(task)).status.text).toBe('Принято, выполняется');
    expect(await honest(id)).toMatchObject({ status: 'succeeded', version: 3 });

    // only one result was affected
    const next = await create();
    await deliver();
    await confirmed(next.task);
  });

  test('T-21: исход отправки ни разу не записан: после лимита «нужна помощь»', async () => {
    const { task, operation: id } = await create();
    await turnOn('unavailable', null);
    const limit = 3;
    await stack.appOwnerDb.query(`
      CREATE FUNCTION fail_outcome() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'outcome is not recorded'; END $$;
      CREATE TRIGGER fail_outcome BEFORE UPDATE ON delivery_attempts FOR EACH ROW
        WHEN (NEW.outcome <> 'abandoned') EXECUTE FUNCTION fail_outcome()`);
    const rounds: string[] = [];
    try {
      for (let i = 0; i < limit + 3; i++) {
        rounds.push(await deliver({ maxAttempts: limit }).catch((e: Error) => e.message));
        await expireLease(id);
      }
    } finally {
      await stack.appOwnerDb.query('DROP FUNCTION fail_outcome CASCADE');
    }
    expect(gateway.calls).toHaveLength(limit);
    const failed = Array(limit).fill('outcome is not recorded');
    expect(rounds).toEqual([...failed, 'exhausted', 'idle', 'idle']);
    expect((await attempts(id)).map((a) => a.outcome)).toEqual(Array(limit).fill('abandoned'));
    const op = await operation(id);
    expect(op).toMatchObject({ delivery: 'needs_help', execution: 'unconfirmed' });
    expect(op.delivery_reason).toContain('исход неизвестен');
    expect((await view(task)).status.code).toBe('needs_help');
  });
});

describe('сбои событий', () => {
  test('reorder_events: результат раньше «выполняется», итог верный, одна операция', async () => {
    await turnOn('reorder_events', 1);
    const [first, second] = [await create(), await create()];
    await deliver();
    expect(await inboxOf(first.operation, 2)).toEqual([
      ['3', 'applied'],
      ['2', 'stale'],
    ]);
    expect(await operation(first.operation)).toMatchObject({
      execution: 'succeeded',
      external_version: 3,
    });
    expect((await view(first.task)).status.text).toBe('Выполнено');
    expect(await mode('reorder_events')).toMatchObject({ enabled: false, remaining: 0 });

    await deliver();
    expect(await inboxOf(second.operation, 2)).toEqual([
      ['2', 'applied'],
      ['3', 'applied'],
    ]);
  });

  test('duplicate_event: те же байты дважды, применены один раз', async () => {
    await turnOn('duplicate_event', 1);
    const { task, operation: id } = await create();
    await deliver();
    expect(await inboxOf(id, 3)).toEqual([
      ['2', 'applied'],
      ['3', 'applied'],
      ['3', 'duplicate'],
    ]);
    const [, sent, again] = await inbox(id);
    expect(again.event_id).toBe(sent.event_id);
    expect(again.body).toBe(sent.body);
    await expect.poll(async () => (await outgoing(id))[1].status).toBe('delivered');
    expect((await view(task)).status.text).toBe('Выполнено');
    expect(await executions(task)).toHaveLength(1);
  });

  test('delay_event: результат приходит не раньше срока, «выполняется» сразу', async () => {
    await turnOn('delay_event', 1, { ms: 1500 });
    const { task, operation: id } = await create();
    await deliver();
    expect(await inboxOf(id, 1)).toEqual([['2', 'applied']]);
    await finished(id);
    expect((await view(task)).status.text).toBe('Принято, выполняется');
    await confirmed(task);
    const { rows } = await stack.emulatorDb.query(
      `SELECT extract(epoch FROM clock_timestamp() - created_at)::float8 * 1000 AS age
       FROM outgoing_events WHERE operation_id = $1 AND version = 3`,
      [id],
    );
    expect(rows[0].age).toBeGreaterThanOrEqual(1500);
  });

  test('drop_event: результат не отправляется никогда, эмулятор говорит правду', async () => {
    await turnOn('drop_event', 1);
    await turnOn('reorder_events', 1); // the event that waits for a dropped one is not lost
    const { task, operation: id } = await create();
    await deliver();
    expect(await inboxOf(id, 1)).toEqual([['2', 'applied']]);
    expect((await outgoing(id))[1]).toMatchObject({ status: 'dropped', attempts: 0 });
    expect(await honest(id)).toMatchObject({ status: 'succeeded', version: 3 });
    expect(await executions(task)).toHaveLength(1);

    const next = await create();
    await deliver();
    await confirmed(next.task); // later than the dropped one, and the sender has passed it by
    expect(await inbox(id)).toHaveLength(1);
    expect((await view(task)).status.text).toBe('Принято, выполняется');
  });
});

describe('сбои запросов', () => {
  test('unavailable: 503 на каждый запрос /operations, ничего не изменено, /control открыт', async () => {
    const known = newOperation();
    await request('', known);
    await finished(known.operation_id);
    const before = await received(known.reference);
    await turnOn('unavailable', null);
    const fresh = newOperation();
    for (const [path, body] of [
      ['', known],
      ['', fresh],
      ['', 'not an envelope'],
      ['', undefined],
      [`/${known.operation_id}`, undefined],
      ['/', undefined],
    ] as const) {
      expect((await request(path, body)).status, `${path} ${body}`).toBe(503);
    }
    expect(await received(known.reference)).toEqual(before);
    expect(await received(fresh.reference)).toEqual([]);
    expect(await mode('unavailable')).toMatchObject({ enabled: true, remaining: null });
    expect((await fetch(`${stack.emulatorUrl}/health/ready`)).status).toBe(200);

    expect((await control('DELETE')).status).toBe(204);
    expect((await request('', fresh)).status).toBe(202);
  });

  test('потеря ответа: исполнено сразу, не дожидаясь срока, затем обрыв', async () => {
    const slow = await stack.spawnEmulator({ EXECUTION_DELAY_MS: String(HOUR) });
    const op = newOperation();
    await turnOn('lose_response_after_execution', 2);
    await expect(request('', op, slow.url)).rejects.toThrow('fetch failed');
    expect(await executions(op.reference)).toHaveLength(1);
    expect(await honest(op.operation_id)).toMatchObject({ status: 'succeeded', version: 3 });
    await expect(request('', op, slow.url)).rejects.toThrow('fetch failed');
    expect(await executions(op.reference)).toHaveLength(1);

    const reply = await request('', op, slow.url);
    expect(reply).toMatchObject({ status: 200, body: { status: 'succeeded', version: 3 } });
    expect(await received(op.reference)).toMatchObject([{ post_count: 3 }]);
    await slow.kill('SIGKILL');
  });

  test('hold_response: принято и записано сразу, ответ ждёт', async () => {
    await turnOn('hold_response', 1, { ms: 1500 });
    const op = newOperation();
    let answered = false;
    const started = performance.now();
    const reply = request('', op).finally(() => {
      answered = true;
    });
    await finished(op.operation_id);
    expect(answered).toBe(false);
    expect(await reply).toMatchObject({ status: 202, body: { status: 'accepted', version: 1 } });
    expect(performance.now() - started).toBeGreaterThanOrEqual(1490);
  });

  test('hold_response: остановка эмулятора не ждёт конца задержки', async () => {
    const emulator = await stack.spawnEmulator();
    await turnOn('hold_response', 1, { ms: HOUR });
    const reply = request('', newOperation(), emulator.url);
    await expect.poll(() => mode('hold_response')).toMatchObject({ remaining: 0 });
    const exit = emulator.kill('SIGTERM').then(() => 'stopped');
    const late = new Promise((ok) => setTimeout(ok, 15_000, 'still waiting').unref());
    try {
      expect(await Promise.race([exit, late])).toBe('stopped');
      expect(await reply).toMatchObject({ status: 202, body: { status: 'accepted' } });
    } finally {
      await emulator.kill('SIGKILL');
      await reply.catch(() => {});
    }
  });

  test('отклонённый POST не расходует режимы ответа', async () => {
    await turnOn('lose_response_after_execution', 1);
    await turnOn('malformed_response', 1);
    await turnOn('hold_response', 1, { ms: HOUR });
    expect((await request('', newOperation('OBJ-0000'))).status).toBe(422);
    expect((await request('', { operation_id: 'x' })).status).toBe(400);
    expect((await modes()).filter((m) => m.enabled).map((m) => m.remaining)).toEqual([1, 1, 1]);
  });
});

describe('режим только для операций с одной темой', () => {
  const titled = (title: string) => {
    const op = newOperation();
    return { ...op, payload: { ...op.payload, title } };
  };
  const OWN = 'Осмотр «для показа»';

  test('unavailable: 503 только запросам об этих операциях, список и чужие не затронуты', async () => {
    const [own, foreign] = [titled(OWN), titled('Чужая работа')];
    await request('', own);
    await request('', foreign);
    await turnOn('unavailable', 3, { title: OWN });
    for (const [path, body, status] of [
      ['?limit=1', undefined, 200],
      ['', foreign, 200],
      ['', titled(`${OWN} `), 202],
      ['', 'не конверт', 400],
      [`/${foreign.operation_id}`, undefined, 200],
      [`/${randomUUID()}`, undefined, 404],
      ['/%00', undefined, 404],
      ['/%', undefined, 400],
    ] as const) {
      expect((await request(path, body)).status, `${path} ${JSON.stringify(body)}`).toBe(status);
    }
    expect(await mode('unavailable')).toMatchObject({ enabled: true, remaining: 3 });

    const fresh = titled(OWN);
    expect((await request('', fresh)).status).toBe(503);
    expect(await received(fresh.reference)).toEqual([]);
    expect((await request(`/${own.operation_id}`)).status).toBe(503);
    expect((await request(`/${own.operation_id}/`)).status).toBe(503);
    expect(await mode('unavailable')).toMatchObject({ enabled: false, remaining: 0 });
    expect((await request('', fresh)).status).toBe(202);
  });

  test.each<[string, object]>([
    ['lose_response_after_execution', {}],
    ['malformed_response', {}],
    ['hold_response', { ms: 1 }],
    ['slow_execution', { ms: 1 }],
    ['reorder_events', {}],
    ['drop_event', {}],
    ['delay_event', { ms: 1 }],
    ['duplicate_event', {}],
    ['malformed_event', {}],
  ])('%s: чужая операция единицу не тратит и не портится', async (kind, params) => {
    await turnOn(kind, 1, { ...params, title: OWN });
    const foreign = titled('Чужая работа');
    expect(await request('', foreign)).toMatchObject({ status: 202, body: { version: 1 } });
    await finished(foreign.operation_id);
    expect(await outgoing(foreign.operation_id)).toMatchObject([
      { sent_last: false },
      { duplicated: false, body: expect.stringMatching(/\}$/) },
    ]);
    expect((await outgoing(foreign.operation_id)).map((e) => e.status)).not.toContain('dropped');
    expect(await mode(kind)).toMatchObject({ enabled: true, remaining: 1 });

    const own = titled(OWN);
    await request('', own).catch(() => {}); // one of the modes breaks the connection
    await finished(own.operation_id);
    expect(await mode(kind)).toMatchObject({ enabled: false, remaining: 0 });
  });
});

describe('управление режимами', () => {
  test('20 одновременных запросов в два процесса: затронуто ровно 5', async () => {
    const second = await stack.spawnEmulator();
    for (let round = 0; round < 5; round++) {
      await turnOn('unavailable', 5);
      const replies = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          request('?limit=1', undefined, i % 2 ? second.url : stack.emulatorUrl),
        ),
      );
      expect(replies.filter((r) => r.status === 503)).toHaveLength(5);
      expect(await mode('unavailable')).toMatchObject({ enabled: false, remaining: 0 });
    }
    await second.kill('SIGKILL');
  });

  test('12 операций завершают два процесса: потеряно ровно 3 события', async () => {
    const slow = await stack.spawnEmulator({ EXECUTION_DELAY_MS: String(HOUR) });
    await turnOn('drop_event', 3);
    const ops = Array.from({ length: 12 }, () => newOperation());
    await Promise.all(ops.map((op) => request('', op, slow.url)));
    const ids = ops.map((op) => op.operation_id);
    await stack.emulatorDb.query(
      'UPDATE operations SET run_after = now() WHERE operation_id = ANY($1)',
      [ids],
    );
    await Promise.all(ids.map(finished));
    const { rows } = await stack.emulatorDb.query(
      `SELECT count(*)::int AS n FROM outgoing_events
       WHERE operation_id = ANY($1) AND status = 'dropped'`,
      [ids],
    );
    expect(rows[0].n).toBe(3);
    expect(await mode('drop_event')).toMatchObject({ enabled: false, remaining: 0 });
    await slow.kill('SIGKILL');
  });

  test('режимы сохраняются после перезапуска эмулятора', async () => {
    await turnOn('drop_event', 2);
    await turnOn('hold_response', null, { ms: 1 });
    const before = await modes();
    await stack.killEmulator();
    await stack.startEmulator();
    expect(await modes()).toEqual(before);
    const op = newOperation();
    await request('', op);
    await finished(op.operation_id);
    expect((await outgoing(op.operation_id))[1]).toMatchObject({ status: 'dropped' });
    expect(await mode('drop_event')).toMatchObject({ enabled: true, remaining: 1 });
  });

  test('список, выключение одного и всех', async () => {
    const off = { enabled: false, remaining: null, params: {} };
    const kinds = [
      'unavailable',
      'lose_response_after_execution',
      'duplicate_event',
      'delay_event',
      'reorder_events',
      'drop_event',
      'malformed_response',
      'malformed_event',
      'hold_response',
      'slow_execution',
    ];
    expect(await modes()).toEqual(kinds.map((kind) => ({ kind, ...off })));
    await turnOn('unavailable', null);
    await turnOn('delay_event', 4, { ms: 10 });
    const reply = await control('PUT', 'unavailable', { enabled: false, remaining: null });
    expect(reply).toMatchObject({ status: 200, body: { kind: 'unavailable', ...off } });
    expect((await request('?limit=1')).status).toBe(200);
    expect((await modes()).filter((m) => m.enabled).map((m) => m.kind)).toEqual(['delay_event']);
    await control('DELETE');
    expect(await modes()).toEqual(kinds.map((kind) => ({ kind, ...off })));
  });

  test.each<[string, string, unknown]>([
    ['неизвестный вид', 'explode', { enabled: true, remaining: 1 }],
    ['прежнее имя', 'lose_event', { enabled: true, remaining: 1 }],
    ['имя из прототипа', 'constructor', { enabled: true, remaining: 1 }],
    ['нет enabled', 'unavailable', { remaining: 1 }],
    ['enabled строкой', 'unavailable', { enabled: 'true', remaining: 1 }],
    ['нет remaining', 'unavailable', { enabled: true }],
    ['remaining ноль', 'unavailable', { enabled: true, remaining: 0 }],
    ['remaining меньше нуля', 'unavailable', { enabled: true, remaining: -1 }],
    ['remaining дробное', 'unavailable', { enabled: true, remaining: 1.5 }],
    ['remaining строкой', 'unavailable', { enabled: true, remaining: '1' }],
    ['remaining больше integer', 'unavailable', { enabled: true, remaining: 2 ** 31 }],
    ['нет ms', 'delay_event', { enabled: true, remaining: 1 }],
    ['ms ноль', 'hold_response', { enabled: true, remaining: 1, params: { ms: 0 } }],
    ['ms строкой', 'delay_event', { enabled: true, remaining: 1, params: { ms: '5' } }],
    ['ms больше часа', 'hold_response', { enabled: true, remaining: 1, params: { ms: HOUR + 1 } }],
    ['лишний параметр', 'drop_event', { enabled: true, remaining: 1, params: { ms: 5 } }],
    ['тема пустая', 'drop_event', { enabled: true, remaining: 1, params: { title: ' ' } }],
    ['тема числом', 'drop_event', { enabled: true, remaining: 1, params: { title: 5 } }],
    [
      'тема длиннее 200',
      'drop_event',
      { enabled: true, remaining: 1, params: { title: 'я'.repeat(201) } },
    ],
    ['тема с U+0000', 'drop_event', { enabled: true, remaining: 1, params: { title: 'a\0' } }],
    ['params списком', 'drop_event', { enabled: true, remaining: 1, params: [] }],
    ['тело списком', 'unavailable', []],
    ['не JSON', 'unavailable', '{'],
  ])('%s: 400, режимы прежние', async (_name, kind, body) => {
    const before = await modes();
    expect(await control('PUT', kind, body)).toMatchObject({
      status: 400,
      body: { message: expect.any(String) },
    });
    expect(await modes()).toEqual(before);
  });
});
