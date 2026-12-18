import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type CallbackReceiver, startCallbackReceiver } from './support/callback-receiver.js';
import { readReply } from './support/client.js';
import { CALLBACK_SECRET, EMULATOR_TOKEN, type Stack, startStack } from './support/stack.js';

let stack: Stack;
let receiver: CallbackReceiver;

beforeAll(async () => {
  receiver = await startCallbackReceiver();
  stack = await startStack({
    emulatorEnv: {
      CALLBACK_URL: receiver.url,
      EXECUTION_DELAY_MS: '50',
      CALLBACK_RETRY_BASE_MS: '5',
      CALLBACK_TIMEOUT_MS: '500',
    },
  });
});
afterAll(async () => {
  await stack?.stop();
  await receiver?.close();
});

type Body = {
  operation_id: string;
  attempt_id: string;
  reference: string;
  payload: { title: string; object_code: string; instructions: string };
};
type Snapshot = { operation_id: string; version: number; status: string } & Record<string, unknown>;

const auth = { authorization: `Bearer ${EMULATOR_TOKEN}` };

function operation(objectCode = 'OBJ-1001'): Body {
  return {
    operation_id: randomUUID(),
    attempt_id: randomUUID(),
    reference: `task-${randomUUID()}`,
    payload: { title: 'Осмотр', object_code: objectCode, instructions: 'Проверить узел' },
  };
}

async function post(body: unknown, base = stack.emulatorUrl) {
  return readReply(
    await fetch(`${base}/operations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

async function get(path: string) {
  return readReply(await fetch(`${stack.emulatorUrl}${path}`, { headers: auth }));
}

async function waitFor<T>(what: string, fn: () => Promise<T | false | undefined>, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const row = async (id: string) =>
  (await stack.emulatorDb.query('SELECT * FROM operations WHERE operation_id = $1', [id])).rows[0];

const waitFinal = (id: string) =>
  waitFor(`final status of ${id}`, async () => {
    const r = await get(`/operations/${id}`);
    const s = r.body as Snapshot;
    return (s.status === 'succeeded' || s.status === 'failed') && s;
  });

/** The witness: what was really executed, counted by reference and not by operation_id. */
async function executions(reference: string) {
  const r = await fetch(
    `${stack.emulatorUrl}/control/executions?reference=${encodeURIComponent(reference)}`,
  );
  expect(r.status).toBe(200);
  return (await r.json()) as { reference: string; operation_id: string; executed_at: string }[];
}

async function postCount(id: string) {
  const r = await fetch(`${stack.emulatorUrl}/control/operations`);
  expect(r.status).toBe(200);
  const all = (await r.json()) as { operation_id: string; post_count: number }[];
  return all.find((o) => o.operation_id === id)?.post_count;
}

const outgoing = async (id: string) =>
  (
    await stack.emulatorDb.query(
      'SELECT * FROM outgoing_events WHERE operation_id = $1 ORDER BY version',
      [id],
    )
  ).rows;

const lockWaiters = async () =>
  (
    await stack.emulatorDb.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )
  ).rows[0].n as number;

describe('приём операции', () => {
  test('без токена или с чужим токеном 401, ничего не записано; /control открыт', async () => {
    const op = operation();
    const send = (headers: Record<string, string>, body = JSON.stringify(op)) =>
      fetch(`${stack.emulatorUrl}/operations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      });
    expect((await send({})).status).toBe(401);
    expect((await send({ authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await send({ authorization: EMULATOR_TOKEN })).status).toBe(401);
    // authentication comes before the envelope, even when the body cannot be parsed
    expect((await send({}, '{not json')).status).toBe(401);
    for (const path of [
      '/operations',
      '/operations/',
      '/OPERATIONS',
      `/operations/${randomUUID()}`,
    ]) {
      expect((await fetch(`${stack.emulatorUrl}${path}`)).status, path).toBe(401);
    }
    expect(await row(op.operation_id)).toBeUndefined();
    expect((await fetch(`${stack.emulatorUrl}/control/operations`)).status).toBe(200);
  });

  test('повтор с тем же содержанием: 200, тот же исход, одно исполнение', async () => {
    const op = operation();
    const first = await post(op);
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ operation_id: op.operation_id, version: 1, status: 'accepted' });
    const done = await waitFinal(op.operation_id);
    expect(done).toMatchObject({
      version: 3,
      status: 'succeeded',
      result: { summary: expect.any(String), reference: expect.any(String) },
    });
    expect(done).not.toHaveProperty('error');

    const again = await post({ ...op, attempt_id: randomUUID() });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      operation_id: op.operation_id,
      version: 3,
      status: 'succeeded',
      result: done.result,
    });
    expect(await executions(op.reference)).toEqual([
      {
        reference: op.reference,
        operation_id: op.operation_id,
        executed_at: expect.any(String),
      },
    ]);
    expect(await postCount(op.operation_id)).toBe(2);
  });

  test('тот же ID, другое содержание: 409, хранится прежнее', async () => {
    const op = operation();
    expect((await post(op)).status).toBe(202);
    expect((await post({ ...op, reference: 'other' })).status).toBe(409);
    expect((await post({ ...op, payload: { ...op.payload, title: 'Другое' } })).status).toBe(409);
    expect(await row(op.operation_id)).toMatchObject({
      reference: op.reference,
      payload: op.payload,
      post_count: 3,
    });
  });

  test('известный ID с неверным содержанием: 409, не 422', async () => {
    const op = operation();
    expect((await post(op)).status).toBe(202);
    for (const payload of [
      { ...op.payload, object_code: 'OBJ-0000' },
      { ...op.payload, title: 'a\u0000b' },
      { ...op.payload, title: undefined },
      { ...op.payload, extra: 1 },
      null,
      undefined,
    ]) {
      expect((await post({ ...op, payload })).status).toBe(409);
    }
    expect(await postCount(op.operation_id)).toBe(7);
  });

  test('OBJ-0000: 422, операция не создана, тот же ID потом принимается', async () => {
    const op = operation('OBJ-0000');
    const r = await post(op);
    expect(r.status).toBe(422);
    expect(r.body).toEqual({ code: expect.any(String), message: expect.any(String) });
    expect((await get(`/operations/${op.operation_id}`)).status).toBe(404);
    const fixed = { ...op, payload: { ...op.payload, object_code: 'OBJ-1010' } };
    expect((await post(fixed)).status).toBe(202);
  });

  test('OBJ-1099: принято, итог failed с причиной, это тоже исполнение', async () => {
    const op = operation('OBJ-1099');
    expect((await post(op)).status).toBe(202);
    const done = await waitFinal(op.operation_id);
    expect(done).toMatchObject({
      version: 3,
      status: 'failed',
      error: { code: expect.any(String), message: expect.any(String) },
    });
    expect(done).not.toHaveProperty('result');
    expect(await executions(op.reference)).toHaveLength(1);
  });

  test('неверный конверт 400, неверное содержание 422, никогда не 500', async () => {
    const op = operation();
    const badText = ['', 5, null, undefined, 'a\u0000b', '\ud800', 'x'.repeat(5000)];
    for (const field of ['operation_id', 'attempt_id', 'reference']) {
      for (const value of badText) {
        expect((await post({ ...op, [field]: value })).status, `${field}=${value}`).toBe(400);
      }
    }
    for (const body of ['{not json', '[]', '"text"', '']) {
      expect((await post(body)).status, body).toBe(400);
    }
    for (const payload of [
      undefined,
      'text',
      [],
      { ...op.payload, title: 'a\u0000b' },
      { ...op.payload, instructions: '\ud800' },
      { ...op.payload, object_code: 'OBJ-1001\u0000' },
      { ...op.payload, title: '' },
      { ...op.payload, instructions: 7 },
      { ...op.payload, extra: 'a\u0000b' },
    ]) {
      expect((await post({ ...op, payload })).status, JSON.stringify(payload)).toBe(422);
    }
    expect(await row(op.operation_id)).toBeUndefined();
    expect((await get('/operations/a%00b')).status).toBe(404);
    expect((await get('/operations/%zz')).status).toBe(400);
    expect((await fetch(`${stack.emulatorUrl}/control/executions?reference=a%00b`)).status).toBe(
      200,
    );
  });
});

describe('исполнение не больше одного раза', () => {
  test('T-19: 20 одновременных POST в два процесса, одно исполнение', async () => {
    const second = await stack.spawnEmulator();
    try {
      const op = operation();
      const replies = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          post({ ...op, attempt_id: randomUUID() }, i % 2 ? second.url : stack.emulatorUrl),
        ),
      );
      const codes = replies.map((r) => r.status).sort();
      expect(codes).toEqual([...Array(19).fill(200), 202]);
      await waitFinal(op.operation_id);
      expect(await executions(op.reference)).toHaveLength(1);
      expect(await postCount(op.operation_id)).toBe(20);
    } finally {
      await second.kill('SIGKILL');
    }
  });

  test('два первых POST дошли до вставки вместе: 202 и 200', async () => {
    const op = operation();
    const tx = await stack.emulatorDb.connect();
    try {
      // an uncommitted row with the same id stops both requests inside their INSERT
      await tx.query('BEGIN');
      await tx.query(
        `INSERT INTO operations (operation_id, reference, payload, run_after)
         VALUES ($1, 'x', '{}', now())`,
        [op.operation_id],
      );
      const replies = Promise.all([post(op), post({ ...op, attempt_id: randomUUID() })]);
      await waitFor('both inserts blocked', async () => (await lockWaiters()) >= 2, 4000);
      await tx.query('ROLLBACK');
      expect((await replies).map((r) => r.status).sort()).toEqual([200, 202]);
    } finally {
      tx.release(true);
    }
    await waitFinal(op.operation_id);
    expect(await executions(op.reference)).toHaveLength(1);
  });

  test('два исполнителя ждут замок одной операции: исполняет один', async () => {
    // the second process accepts the operation with a long delay, so the lock is taken in time
    const second = await stack.spawnEmulator({ EXECUTION_DELAY_MS: '2000' });
    const tx = await stack.emulatorDb.connect();
    const op = operation();
    try {
      expect((await post(op, second.url)).status).toBe(202);
      await waitFor('running', async () => (await row(op.operation_id)).status === 'running');
      await tx.query('BEGIN');
      const { rows } = await tx.query(
        'SELECT status, run_after > now() AS early FROM operations WHERE operation_id = $1 FOR UPDATE',
        [op.operation_id],
      );
      expect(rows[0]).toEqual({ status: 'running', early: true });
      await waitFor('both executors blocked', async () => (await lockWaiters()) >= 2, 6000);
      expect(await executions(op.reference)).toHaveLength(0);
      await tx.query('COMMIT');
      await waitFinal(op.operation_id);
      // nobody is still waiting for the row, so a second execution would already be visible
      await waitFor('no waiters', async () => (await lockWaiters()) === 0);
      await tx.query('SELECT 1 FROM operations WHERE operation_id = $1 FOR UPDATE', [
        op.operation_id,
      ]);
      expect(await executions(op.reference)).toHaveLength(1);
      expect(await row(op.operation_id)).toMatchObject({ version: 3, status: 'succeeded' });
      expect((await outgoing(op.operation_id)).map((e) => e.version)).toEqual([2, 3]);
    } finally {
      tx.release(true);
      await second.kill('SIGKILL');
    }
  });

  test('двойное исполнение не скрывается: схема его допускает, /control показывает', async () => {
    const reference = `dup-${randomUUID()}`;
    for (const id of ['one', 'one', 'two']) {
      await stack.emulatorDb.query(
        'INSERT INTO executions (operation_id, reference) VALUES ($1, $2)',
        [id, reference],
      );
    }
    expect((await executions(reference)).map((e) => e.operation_id)).toEqual(['one', 'one', 'two']);
  });

  test('T-18a: SIGKILL между 202 и исполнением, после запуска одно исполнение', async () => {
    const op = operation();
    await stack.killEmulator();
    try {
      await stack.startEmulator({ EXECUTION_DELAY_MS: '5000' });
      expect((await post(op)).status).toBe(202);
      await stack.killEmulator();
      // the process is dead; the database shows that the kill landed before the execution
      const { rows } = await stack.emulatorDb.query(
        `SELECT status IN ('accepted', 'running') AS unfinished, run_after > now() AS early,
                (SELECT count(*)::int FROM executions WHERE reference = $2) AS executed
         FROM operations WHERE operation_id = $1`,
        [op.operation_id, op.reference],
      );
      expect(rows[0]).toEqual({ unfinished: true, early: true, executed: 0 });
    } finally {
      await stack.startEmulator();
    }
    // the new process is live before the due time, so it could have executed too early
    const { rows: live } = await stack.emulatorDb.query(
      'SELECT run_after > now() AS early FROM operations WHERE operation_id = $1',
      [op.operation_id],
    );
    expect(live[0]).toEqual({ early: true });
    const done = await waitFinal(op.operation_id);
    expect(done).toMatchObject({ status: 'succeeded', version: 3 });
    const executed = await executions(op.reference);
    expect(executed).toHaveLength(1);
    // the stored due time was kept, not restarted or skipped
    const due = (await row(op.operation_id)).run_after as Date;
    expect(Date.parse(executed[0]?.executed_at as string)).toBeGreaterThanOrEqual(due.getTime());
  });

  test('БД пропала внутри транзакции исполнения: процесс тот же, одно исполнение', async () => {
    const op = operation();
    await stack.killEmulator();
    await stack.startEmulator({ EXECUTION_DELAY_MS: '2000' });
    const { pid } = stack.emulatorProcess();
    const tx = await stack.emulatorDb.connect();
    tx.on('error', () => {}); // this connection is lost on purpose as well
    try {
      expect((await post(op)).status).toBe(202);
      await waitFor('running', async () => (await row(op.operation_id)).status === 'running');
      await tx.query('BEGIN');
      const { rows } = await tx.query(
        'SELECT status FROM operations WHERE operation_id = $1 FOR UPDATE',
        [op.operation_id],
      );
      expect(rows[0]).toEqual({ status: 'running' });
      // the executor is inside its transaction and waits for the row
      await waitFor('executor blocked', async () => {
        const { rows: blocked } = await stack.emulatorDb.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
           AND wait_event_type = 'Lock' AND query LIKE '%FROM operations%FOR UPDATE'`,
        );
        return blocked.length === 1;
      });
      await stack.stopDb('emulator');
      await stack.startDb('emulator');
      expect(stack.emulatorProcess()).toMatchObject({ pid, alive: true });

      await waitFinal(op.operation_id);
      await waitFor('both events delivered', async () => {
        const events = await outgoing(op.operation_id);
        return events.length === 2 && events.every((e) => e.status === 'delivered');
      });
      expect(await executions(op.reference)).toHaveLength(1);
      expect(stack.emulatorProcess()).toMatchObject({ pid, alive: true });
    } finally {
      tx.release(true);
      await stack.startDb('emulator');
      await stack.killEmulator();
      await stack.startEmulator();
    }
  });
});

describe('обратный вызов', () => {
  const sign = (raw: Buffer) =>
    `sha256=${createHmac('sha256', CALLBACK_SECRET).update(raw).digest('hex')}`;
  const waitDelivered = (id: string) =>
    waitFor(`delivery of ${id}`, async () => {
      const rows = await outgoing(id);
      return rows.length === 2 && rows.every((e) => e.status === 'delivered') && rows;
    });

  test('обратный вызов повторяется, пока получатель отвечает 503, затем доставлен один раз', async () => {
    const op = operation();
    receiver.answer(op.operation_id, (_e, seen) => (seen < 5 ? 503 : 204));
    await post(op);
    await waitDelivered(op.operation_id);
    const events = receiver.eventsOf(op.operation_id);
    // strictly in version order: running is finished with before the result is first sent
    expect(events.map((e) => e.json.version)).toEqual([...Array(6).fill(2), ...Array(6).fill(3)]);
    expect(events.filter((e) => e.answered === 204)).toHaveLength(2);
    expect(new Set(events.map((e) => e.json.event_id)).size).toBe(2);
    for (const e of events) {
      expect(e.signature).toBe(sign(e.raw));
      expect(e.contentType).toMatch(/^application\/json/);
    }
    // every retry repeats the same bytes
    expect(new Set(events.map((e) => e.raw.toString('utf8'))).size).toBe(2);
    expect(events[0]?.json).toEqual({
      event_id: expect.any(String),
      operation_id: op.operation_id,
      version: 2,
      status: 'running',
      occurred_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    });
    expect(events.at(-1)?.json).toEqual({
      event_id: expect.any(String),
      operation_id: op.operation_id,
      version: 3,
      status: 'succeeded',
      result: { summary: expect.any(String), reference: expect.any(String) },
      occurred_at: expect.any(String),
    });
  });

  test('получатель завис или вернул перенаправление: тоже повтор', async () => {
    const op = operation('OBJ-1099');
    receiver.answer(op.operation_id, (_e, seen) => [302, 'hang' as const][seen] ?? 200);
    await post(op);
    await waitDelivered(op.operation_id);
    const events = receiver.eventsOf(op.operation_id);
    expect(events.map((e) => e.answered)).toEqual([302, 'hang', 200, 302, 'hang', 200]);
    expect(events.at(-1)?.json).toMatchObject({ status: 'failed', error: expect.any(Object) });
  });

  test('после 20 попыток событие недоставлено, следующее событие уходит', async () => {
    const op = operation();
    receiver.answer(op.operation_id, (e) => (e.version === 2 ? 500 : 200));
    await post(op);
    const rows = await waitFor('second event', async () => {
      const r = await outgoing(op.operation_id);
      return r[1]?.status === 'delivered' && r;
    });
    expect(rows[0]).toMatchObject({ version: 2, status: 'undelivered', attempts: 20 });
    const events = receiver.eventsOf(op.operation_id);
    expect(events.map((e) => e.json.version)).toEqual([...Array(20).fill(2), 3]);
    // pauses grow: the last ones are far longer than the first
    const gap = (i: number) => (events[i + 1]?.at as number) - (events[i]?.at as number);
    expect(gap(15)).toBeGreaterThanOrEqual(300);
  });

  test('SIGKILL до доставки: после запуска то же событие доставлено', async () => {
    const op = operation();
    receiver.answer(op.operation_id, () => 503);
    await post(op);
    await waitFor('first refusals', async () => receiver.eventsOf(op.operation_id).length >= 2);
    await stack.killEmulator();
    let before: { id: string }[];
    try {
      before = await outgoing(op.operation_id);
      expect(before[0]).toMatchObject({ version: 2, status: 'pending' });
    } finally {
      receiver.answer(op.operation_id, () => 200);
      await stack.startEmulator();
    }
    const after = await waitDelivered(op.operation_id);
    expect(after[0].id).toBe(before[0]?.id);
    const ok = receiver.eventsOf(op.operation_id).filter((e) => e.answered === 200);
    expect(ok.map((e) => e.json.version)).toEqual([2, 3]);
    expect(ok[0]?.json.event_id).toBe(before[0]?.id);
  });

  test('SIGKILL после приёма события, но до записи об этом: то же событие приходит снова', async () => {
    const op = operation();
    receiver.answer(op.operation_id, () => 'hang');
    await stack.killEmulator();
    try {
      await stack.startEmulator({ CALLBACK_TIMEOUT_MS: '5000' });
      await post(op);
      await waitFor('event received', async () => receiver.eventsOf(op.operation_id).length > 0);
      await stack.killEmulator();
      // received once, and the dead sender has recorded no outcome
      expect(receiver.eventsOf(op.operation_id)).toHaveLength(1);
      expect((await outgoing(op.operation_id))[0]).toMatchObject({
        version: 2,
        status: 'pending',
        attempts: 1,
      });
    } finally {
      receiver.answer(op.operation_id, () => 200);
      await stack.killEmulator();
      await stack.startEmulator();
    }
    await waitDelivered(op.operation_id);
    const events = receiver.eventsOf(op.operation_id);
    expect(events.map((e) => e.json.version)).toEqual([2, 2, 3]);
    expect(events[1]?.json.event_id).toBe(events[0]?.json.event_id);
    expect(events[1]?.raw.equals(events[0]?.raw as Buffer)).toBe(true);
  });

  test('зависший получатель одной операции не задерживает события другой', async () => {
    const stuck = operation();
    const other = operation();
    receiver.answer(stuck.operation_id, () => 'hang');
    await stack.killEmulator();
    try {
      await stack.startEmulator({ CALLBACK_TIMEOUT_MS: '30000' });
      await post(stuck);
      await waitFor('hanging', async () => receiver.eventsOf(stuck.operation_id).length > 0);
      await post(other);
      await waitDelivered(other.operation_id);
      // the first attempt of the stuck operation was still waiting for its answer
      expect(receiver.eventsOf(stuck.operation_id)).toHaveLength(1);
      expect((await outgoing(stuck.operation_id))[0]).toMatchObject({
        status: 'pending',
        attempts: 1,
      });
    } finally {
      receiver.answer(stuck.operation_id, () => 200);
      await stack.killEmulator();
      await stack.startEmulator();
    }
  });

  test('падение на последней попытке: событие недоставлено, его ID есть в журнале', async () => {
    const id = randomUUID();
    await stack.emulatorDb.query(
      `INSERT INTO outgoing_events (id, operation_id, version, body, attempts)
       VALUES ($1, 'crashed', 2, '{}', 20)`,
      [id],
    );
    await waitFor('undelivered', async () => (await outgoing('crashed'))[0]?.status !== 'pending');
    expect((await outgoing('crashed'))[0]).toMatchObject({ status: 'undelivered', attempts: 20 });
    await waitFor('log line', async () => stack.emulatorProcess().output.includes(id), 3000);
  });

  test('получатель недоступен по сети: попытки продолжаются', async () => {
    const op = operation();
    await stack.killEmulator();
    try {
      await stack.startEmulator({ CALLBACK_URL: 'http://127.0.0.1:1/events' });
      await post(op);
      await waitFor('failed attempts', async () => {
        const [first] = await outgoing(op.operation_id);
        return first?.attempts >= 3 && first.status === 'pending';
      });
    } finally {
      await stack.killEmulator();
      await stack.startEmulator();
    }
    await waitDelivered(op.operation_id);
  });
});

describe('GET /operations', () => {
  type Page = { items: Snapshot[]; next_cursor: string | null };
  const page = async (query: string) => {
    const r = await get(`/operations?${query}`);
    expect(r.status).toBe(200);
    return r.body as Page;
  };

  test('limit=2 по 5 операциям: 5 разных ID, порядок не сбивают новые операции', async () => {
    const since = (await stack.emulatorDb.query('SELECT clock_timestamp() AS t')).rows[0].t as Date;
    await new Promise((r) => setTimeout(r, 5)); // the filter has millisecond precision
    const ops = Array.from({ length: 5 }, () => operation());
    for (const op of ops) expect((await post(op)).status).toBe(202);
    for (const op of ops) await waitFinal(op.operation_id);
    const filter = `updated_since=${encodeURIComponent(new Date(since.getTime() + 1).toISOString())}`;

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const p: Page = await page(
        `${filter}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(p.items.length).toBeLessThanOrEqual(2);
      seen.push(...p.items.map((i) => i.operation_id));
      cursor = p.next_cursor;
      // an operation added before the cursor must not shift the following pages
      if (pages++ === 0) {
        const early = { ...operation(), operation_id: `!-${randomUUID()}` };
        expect((await post(early)).status).toBe(202);
      }
    } while (cursor);
    expect(seen).toEqual(ops.map((o) => o.operation_id).sort());

    const { items } = await page(`${filter}&limit=500`);
    const first = items.find((i) => i.operation_id === ops[0]?.operation_id);
    expect(first).toMatchObject({
      version: 3,
      status: 'succeeded',
      reference: ops[0]?.reference,
      payload: ops[0]?.payload,
    });
    expect((await page('updated_since=2999-01-01T00:00:00Z')).items).toEqual([]);
  });

  test('по умолчанию 100, не больше 500; неверные параметры 400', async () => {
    await stack.emulatorDb.query(
      `INSERT INTO operations (operation_id, reference, payload, status, version, run_after)
       SELECT 'bulk-' || i, 'bulk', '{}', 'succeeded', 3, now() FROM generate_series(1, 510) i`,
    );
    expect((await page('')).items).toHaveLength(100);
    expect((await page('limit=500')).items).toHaveLength(500);
    expect((await page('limit=501')).items).toHaveLength(500);
    for (const q of [
      'limit=0',
      'limit=-1',
      'limit=abc',
      'limit=1.5',
      'limit=1&limit=2',
      'cursor=a%00b',
      'updated_since=yesterday',
      'updated_since=2026-13-45T00:00:00Z',
    ]) {
      expect((await get(`/operations?${q}`)).status, q).toBe(400);
    }
  });
});
