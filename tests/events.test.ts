import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { withTx } from '../apps/api/src/db/tx.js';
import { isDatabaseUnavailable } from '../apps/api/src/http/error.filter.js';
import { databaseUnavailable as isEmulatorDatabaseUnavailable } from '../apps/emulator/src/error.filter.js';
import { type Reply, readReply } from './support/client.js';
import { applicationIsBlocked } from './support/locks.js';
import { technicalWords } from './support/plain.js';
import { CALLBACK_SECRET, type Stack, startStack } from './support/stack.js';

let stack: Stack;

beforeAll(async () => {
  stack = await startStack({ emulator: false });
});
afterAll(async () => {
  await stack?.stop();
});

const LIMIT = 64 * 1024;
const DONE = { summary: 'Давление в норме', reference: 'R-1' };

type Fields = Record<string, unknown>;
const event = (operationId: string, over: Fields = {}): Fields => ({
  event_id: randomUUID(),
  operation_id: operationId,
  version: 3,
  status: 'succeeded',
  result: DONE,
  occurred_at: '2026-12-18T12:00:00.000Z',
  ...over,
});

const sign = (raw: Buffer, secret = CALLBACK_SECRET) =>
  `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

/** Sends exactly these bytes; `headers` may replace the correct signature. */
async function sendRaw(body: Buffer | string, headers: Record<string, string> = {}) {
  const raw = Buffer.from(body);
  return readReply(
    await fetch(`${stack.apiUrl}/api/integration/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': sign(raw), ...headers },
      body: raw,
    }),
  );
}
const send = (body: unknown) => sendRaw(JSON.stringify(body));
const answer = (r: Reply) => [r.status, (r.body as { disposition?: string }).disposition];

async function newOperation(): Promise<string> {
  const { rows } = await stack.appOwnerDb.query(
    `WITH t AS (INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key,
                                   content_hash, similarity_hash)
       SELECT id, 't', 'o', 'i', gen_random_uuid()::text, 'c', 's' FROM users WHERE login = 'anna'
       RETURNING id)
     INSERT INTO operations (task_id) SELECT id FROM t RETURNING id`,
  );
  const id = rows[0].id as string;
  await stack.appOwnerDb.query('INSERT INTO outbox (operation_id) VALUES ($1)', [id]);
  return id;
}
const operation = async (id: string) =>
  (await stack.appOwnerDb.query('SELECT * FROM operations WHERE id = $1', [id])).rows[0];
const history = async (id: string) =>
  (
    await stack.appOwnerDb.query('SELECT * FROM audit_log WHERE operation_id = $1 ORDER BY id', [
      id,
    ])
  ).rows;
const inboxBy = async (column: 'operation_id' | 'event_id', value: unknown) =>
  (
    await stack.appOwnerDb.query(
      `SELECT * FROM inbox_events WHERE ${column} = $1 ORDER BY received_at, id`,
      [value],
    )
  ).rows;
const inboxSize = async () =>
  (await stack.appOwnerDb.query('SELECT count(*)::int AS n FROM inbox_events')).rows[0].n as number;

describe('приём события', () => {
  test('применено: 200, состояние, журнал и история; сессия не нужна', async () => {
    const id = await newOperation();
    const body = event(id);
    const raw = Buffer.from(JSON.stringify(body));
    expect(answer(await sendRaw(raw, { 'content-type': 'text/plain' }))).toEqual([200, 'applied']);
    expect(await operation(id)).toMatchObject({
      delivery: 'accepted',
      execution: 'succeeded',
      external_version: 3,
      result: DONE,
    });
    const rows = await inboxBy('operation_id', id);
    expect(rows).toMatchObject([
      { event_id: body.event_id, disposition: 'applied', reason: null, closed_at: null },
    ]);
    expect(rows[0].raw_body.equals(raw)).toBe(true);
    expect(await history(id)).toMatchObject([
      { action: 'fact_applied', actor_kind: 'system', actor_name: 'callback', source: 'callback' },
    ]);
  });

  test('устаревшее и противоречивое: 200, своя строка, состояние прежнее', async () => {
    const id = await newOperation();
    await send(event(id));
    const before = await operation(id);
    const stale = event(id, { version: 2, status: 'running', result: undefined });
    expect(answer(await send(stale))).toEqual([200, 'stale']);
    const other = event(id, { version: 4, result: { ...DONE, reference: 'R-2' } });
    expect(answer(await send(other))).toEqual([200, 'conflict']);
    expect(await operation(id)).toEqual(before);
    const rows = await inboxBy('operation_id', id);
    expect(rows.map((r) => r.disposition)).toEqual(['applied', 'stale', 'conflict']);
  });

  test('T-05: одно событие три раза одновременно: одно применение, три строки', async () => {
    const id = await newOperation();
    const body = event(id);
    let replies: Promise<Reply[]> | undefined;
    await withTx(stack.appOwnerDb, async (tx) => {
      await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR NO KEY UPDATE', [id]);
      replies = Promise.all([send(body), send(body), send(body)]);
      await applicationIsBlocked(stack.appOwnerDb, 3);
    });
    const got = ((await replies) as Reply[]).map(answer).sort();
    expect(got).toEqual([
      [200, 'applied'],
      [200, 'duplicate'],
      [200, 'duplicate'],
    ]);
    const rows = await inboxBy('event_id', body.event_id);
    expect(rows.map((r) => r.disposition).sort()).toEqual(['applied', 'duplicate', 'duplicate']);
    expect(await history(id)).toHaveLength(1);
  });

  test('T-05: то же событие три раза подряд', async () => {
    const id = await newOperation();
    const body = event(id);
    for (const want of ['applied', 'duplicate', 'duplicate']) {
      expect(answer(await send(body))).toEqual([200, want]);
    }
    expect(await inboxBy('event_id', body.event_id)).toHaveLength(3);
    expect(await history(id)).toHaveLength(1);
  });

  test('occurred_at не нужен и ни на что не влияет', async () => {
    for (const occurred_at of [undefined, 'вчера', 5]) {
      const id = await newOperation();
      expect(answer(await send(event(id, { occurred_at })))).toEqual([200, 'applied']);
    }
  });
});

describe('повторный event_id', () => {
  test('то же содержание после более новой версии: повтор, а не устаревшее', async () => {
    const id = await newOperation();
    const first = event(id, { version: 2, status: 'running', result: undefined });
    await send(first);
    await send(event(id));
    // other bytes, the same fact
    const again = JSON.stringify({ ...first, occurred_at: undefined }, null, 2);
    expect(answer(await sendRaw(again))).toEqual([200, 'duplicate']);
  });

  test('другое содержание: карантин, состояние прежнее', async () => {
    const [id, other] = [await newOperation(), await newOperation()];
    const first = event(id, { version: 2, status: 'running', result: undefined });
    await send(first);
    const before = [await operation(id), await operation(other)];
    for (const over of [{ version: 3 }, { operation_id: other }]) {
      expect(answer(await send({ ...first, ...over }))).toEqual([202, 'quarantined']);
    }
    expect([await operation(id), await operation(other)]).toEqual(before);
    const rows = await inboxBy('event_id', first.event_id);
    expect(rows.map((r) => r.disposition)).toEqual(['applied', 'quarantined', 'quarantined']);
    expect(rows[1].reason).toBe('Сообщение с таким номером уже применено, но с другим содержанием');
  });

  test('гонка двух операций за один event_id: второй получает карантин, а не 500', async () => {
    const [winner, loser] = [await newOperation(), await newOperation()];
    const body = event(loser);
    let reply: Promise<Reply> | undefined;
    await withTx(stack.appOwnerDb, async (tx) => {
      await tx.query(
        `INSERT INTO inbox_events (event_id, operation_id, raw_body, disposition)
         VALUES ($1, $2, $3, 'applied')`,
        [body.event_id, winner, Buffer.from(JSON.stringify({ ...body, operation_id: winner }))],
      );
      reply = send(body);
      await applicationIsBlocked(stack.appOwnerDb); // its own check has already passed
    });
    expect(answer((await reply) as Reply)).toEqual([202, 'quarantined']);
    expect(await operation(loser)).toMatchObject({ delivery: 'pending', external_version: 0 });
    expect(await history(loser)).toEqual([]);
  });
});

describe('T-17: подпись', () => {
  test('неверная или отсутствующая: 401, ничего не записано, одна строка в журнале', async () => {
    const id = await newOperation();
    const raw = Buffer.from(JSON.stringify(event(id)));
    const good = sign(raw);
    const [size, before] = [await inboxSize(), await operation(id)];
    const bad = [
      '',
      'sha256=',
      good.slice('sha256='.length),
      good.slice(0, -2),
      `${good}00`,
      sign(raw, 'another-secret'),
      sign(Buffer.concat([raw, Buffer.from(' ')])),
      `sha256=${'z'.repeat(64)}`,
    ];
    const lines = () => stack.apiOutput().match(/"msg":"callback signature rejected"/g) ?? [];
    const logged = lines().length;
    for (const signature of bad) {
      const reply = await sendRaw(raw, { 'x-signature': signature });
      expect(reply.status, signature).toBe(401);
      expect(reply.body).toMatchObject({ code: 'INVALID_SIGNATURE' });
    }
    const unsigned = await fetch(`${stack.apiUrl}/api/integration/events`, {
      method: 'POST',
      body: raw,
    });
    expect(unsigned.status).toBe(401);
    expect(await inboxSize()).toBe(size);
    expect(await operation(id)).toEqual(before);
    await expect.poll(() => lines().length - logged).toBe(bad.length + 1);
    expect(stack.apiOutput()).not.toContain(CALLBACK_SECRET);
  });

  test('неверная подпись под неразборчивым телом и пустое тело: тоже 401', async () => {
    const size = await inboxSize();
    expect((await sendRaw('{', { 'x-signature': 'sha256=00' })).status).toBe(401);
    expect((await sendRaw('', { 'x-signature': '' })).status).toBe(401);
    expect(await inboxSize()).toBe(size);
  });

  test('считается по полученным байтам, а не по пересобранному JSON', async () => {
    const id = await newOperation();
    const text = JSON.stringify(event(id), null, 3).replace('"version": 3', '"version" : 3.0');
    expect(text).toContain('3.0');
    expect(answer(await sendRaw(`\n${text}\n`))).toEqual([200, 'applied']);
  });
});

describe('карантин', () => {
  const known = { id: '' };
  beforeAll(async () => {
    known.id = await newOperation();
  });

  test.each<[string, (id: string) => Buffer | string]>([
    ['пустое тело', () => ''],
    ['не JSON', () => 'не json'],
    ['обрезанный JSON', (id) => JSON.stringify(event(id)).slice(0, -5)],
    ['не UTF-8', () => Buffer.from([0x22, 0xff, 0xfe, 0x22])],
    ['null', () => 'null'],
    ['массив', (id) => JSON.stringify([event(id)])],
    [
      'U+0000 в результате',
      (id) => JSON.stringify(event(id, { result: { ...DONE, summary: 'a\0' } })),
    ],
    ['U+0000 в event_id', (id) => JSON.stringify(event(id, { event_id: 'a\0' }))],
    ['U+0000 в operation_id', () => JSON.stringify(event('a\0'))],
    ['суррогат в event_id', (id) => JSON.stringify(event(id, { event_id: '\ud800' }))],
    ['succeeded без результата', (id) => JSON.stringify(event(id, { result: undefined }))],
    ['нет event_id', (id) => JSON.stringify(event(id, { event_id: undefined }))],
    ['event_id числом', (id) => JSON.stringify(event(id, { event_id: 7 }))],
    ['event_id длиннее 200', (id) => JSON.stringify(event(id, { event_id: 'e'.repeat(201) }))],
    ['неизвестная операция', () => JSON.stringify(event(randomUUID()))],
    ['operation_id не UUID', () => JSON.stringify(event('op-1'))],
    ['operation_id в другом регистре', (id) => JSON.stringify(event(id.toUpperCase()))],
    ['operation_id длиннее 200', () => JSON.stringify(event('x'.repeat(5000)))],
  ])('%s: 202, байты и причина сохранены, операция прежняя', async (_name, make) => {
    const before = await operation(known.id);
    const raw = Buffer.from(make(known.id));
    const size = await inboxSize();
    expect(answer(await sendRaw(raw))).toEqual([202, 'quarantined']);
    expect(await inboxSize()).toBe(size + 1);
    const { rows } = await stack.appOwnerDb.query(
      'SELECT * FROM inbox_events ORDER BY received_at DESC LIMIT 1',
    );
    expect(rows[0]).toMatchObject({ disposition: 'quarantined', closed_at: null });
    expect(rows[0].raw_body.equals(raw)).toBe(true);
    expect(rows[0].reason).toMatch(/[а-я]/);
    expect(technicalWords(rows[0].reason)).toEqual([]);
    expect(await operation(known.id)).toEqual(before);
    expect(await history(known.id)).toEqual([]);
  });

  test('то, что удалось прочитать, сохранено для поиска', async () => {
    const operationId = randomUUID();
    const body = event(operationId, { result: undefined });
    await send(body);
    expect(await inboxBy('operation_id', operationId)).toMatchObject([{ event_id: body.event_id }]);
  });
});

describe('размер тела', () => {
  const padded = (id: string, size: number) => {
    const text = JSON.stringify(event(id));
    return text + ' '.repeat(size - Buffer.byteLength(text));
  };

  test('ровно 64 КБ принято, на байт больше: 413, ничего не записано', async () => {
    const id = await newOperation();
    const size = await inboxSize();
    expect((await sendRaw(padded(id, LIMIT + 1))).status).toBe(413);
    expect((await sendRaw(padded(id, LIMIT + 1), { 'x-signature': '' })).status).toBe(413);
    expect(await inboxSize()).toBe(size);
    expect(answer(await sendRaw(padded(id, LIMIT)))).toEqual([200, 'applied']);
  });

  test('размер не объявлен заранее: тоже 413', async () => {
    const id = await newOperation();
    const res = await fetch(`${stack.apiUrl}/api/integration/events`, {
      method: 'POST',
      body: new Blob([padded(id, LIMIT * 4)]).stream(),
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
  });
});

test.each(['/api/integration/events/', '/API/Integration/Events', '/api/integration/events?x=1'])(
  'адрес %s: тело тоже читается как есть',
  async (path) => {
    const id = await newOperation();
    // spaces that parsing and writing JSON again would lose, so only the raw bytes fit the signature
    const raw = Buffer.from(JSON.stringify(event(id), null, 2));
    const res = await fetch(`${stack.apiUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': sign(raw) },
      body: raw,
    });
    expect(answer(await readReply(res))).toEqual([200, 'applied']);
  },
);

test('EAI_AGAIN: имя БД временно не разрешается, это недоступность БД', () => {
  const err = Object.assign(new Error('getaddrinfo EAI_AGAIN app-db'), { code: 'EAI_AGAIN' });
  expect(isDatabaseUnavailable(err)).toBe(true);
  expect(isEmulatorDatabaseUnavailable(err)).toBe(true);
  expect(isDatabaseUnavailable(Object.assign(new Error('x'), { code: '23505' }))).toBe(false);
});

test('остальные маршруты по-прежнему разбирают JSON', async () => {
  const res = await fetch(`${stack.apiUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{',
  });
  expect(res.status).toBe(400);
});

test('БД недоступна: 503, после возврата то же событие применяется', async () => {
  const id = await newOperation();
  const body = event(id);
  try {
    await stack.stopDb('app');
    expect((await send(body)).status).toBe(503);
  } finally {
    await stack.startDb('app');
  }
  await expect.poll(async () => (await send(body)).status, { timeout: 15_000 }).toBe(200);
  expect(await operation(id)).toMatchObject({ execution: 'succeeded' });
  expect((await inboxBy('event_id', body.event_id))[0]).toMatchObject({ disposition: 'applied' });
});
