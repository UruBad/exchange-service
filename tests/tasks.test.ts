import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { writeAudit } from '../apps/api/src/exchange/audit.js';
import { contentHash, similarityHash } from '../apps/api/src/tasks/content.js';
import {
  initiatorStatus,
  STATUS_CODES,
  type StatusInput,
} from '../apps/api/src/tasks/initiator-status.js';
import { type Client, loginAs, type Reply } from './support/client.js';
import { applicationIsBlocked } from './support/locks.js';
import { type Stack, startStack } from './support/stack.js';

let stack: Stack;

beforeAll(async () => {
  stack = await startStack({ emulator: false });
});
afterAll(async () => {
  await stack?.stop();
});

type Status = { code: string; text: string; action: string; tone: string };
type Item = {
  id: string;
  title: string;
  object_code: string;
  created_at: string;
  status: Status;
  result: string | null;
  reason: string | null;
  confirmed_at: string | null;
  corrects_task_id: string | null;
  corrected_by_task_id: string | null;
};
type Page = { items: Item[]; next_cursor: string | null; total?: number };
type Fields = Record<string, unknown>;

/** A fresh author for each test, so that tests do not see each other's tasks. */
async function newInitiator(): Promise<Client & { id: string }> {
  const login = `user-${randomUUID()}`;
  const { rows } = await stack.appOwnerDb.query(
    `INSERT INTO users (login, name, role, password_hash)
     SELECT $1, 'Тест', 'initiator', password_hash FROM users WHERE login = 'anna' RETURNING id`,
    [login],
  );
  return { ...(await loginAs(stack, login)), id: rows[0].id };
}

const draft = (over: Fields = {}): Fields => ({
  idempotency_key: randomUUID(),
  title: 'Осмотр узла',
  object_code: 'OBJ-1001',
  instructions: 'Проверить давление',
  ...over,
});
const item = (r: Reply) => r.body as Item;
const page = (r: Reply) => r.body as Page;
const ids = (p: Page) => p.items.map((i) => i.id);

async function create(client: Client, over: Fields = {}): Promise<string> {
  const res = await client.post('/api/tasks', draft({ confirm_similar: true, ...over }));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return item(res).id;
}

/** Sets the state as the schema owner, within the CHECK constraints. */
async function setState(taskId: string, state: Fields) {
  const all: Fields = { ...state };
  if (state.execution === 'succeeded' || state.execution === 'failed') {
    all.external_version ??= 3;
    all.confirmed_at ??= new Date().toISOString();
  }
  if (state.execution === 'succeeded') {
    all.result ??= JSON.stringify({ summary: 'Готово', reference: 'r' });
  }
  if (state.execution === 'failed') {
    all.error ??= JSON.stringify({ code: 'E1', message: 'Нет доступа' });
  }
  const cols = Object.keys(all);
  await stack.appOwnerDb.query(
    `UPDATE operations SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE task_id = $1`,
    [taskId, ...Object.values(all)],
  );
}

async function openOverdue(taskId: string, status = 'open') {
  await stack.appOwnerDb.query(
    `INSERT INTO discrepancies (external_operation_id, operation_id, kind, fingerprint, status)
     SELECT id::text, id, 'result_overdue', 'f', $2 FROM operations WHERE task_id = $1`,
    [taskId, status],
  );
}

/** Rows of one author in every table that creation writes. */
async function rowsOf(authorId: string) {
  const { rows } = await stack.appOwnerDb.query(
    `SELECT count(DISTINCT t.id)::int AS tasks, count(DISTINCT o.id)::int AS operations,
            count(DISTINCT x.operation_id)::int AS outbox,
            (SELECT count(*)::int FROM audit_log a WHERE a.actor_id = $1) AS audit
     FROM tasks t LEFT JOIN operations o ON o.task_id = t.id
     LEFT JOIN outbox x ON x.operation_id = o.id WHERE t.author_id = $1`,
    [authorId],
  );
  return rows[0];
}
const ONE_OF_EACH = { tasks: 1, operations: 1, outbox: 1, audit: 1 };
const NOTHING = { tasks: 0, operations: 0, outbox: 0, audit: 0 };

/**
 * Plays the winner of a race: writes `fields` as a complete task in an open transaction,
 * starts `request`, ends the transaction once `waiting` requests are blocked, and returns the reply.
 * With `lockOperations` the request is stopped earlier, between its key lookup and its checks.
 */
async function loseRaceTo<T = Reply>(
  author: { id: string },
  fields: Fields,
  request: () => Promise<T>,
  { lockOperations = false, waiting = 1, end = 'COMMIT' as 'COMMIT' | 'ROLLBACK' } = {},
): Promise<{ winner: string; reply: T }> {
  const content = fields as {
    title: string;
    object_code: string;
    instructions: string;
    corrects_task_id?: string;
  };
  const tx: PoolClient = await stack.appOwnerDb.connect();
  try {
    await tx.query('BEGIN');
    if (lockOperations) await tx.query('LOCK TABLE operations IN ACCESS EXCLUSIVE MODE');
    const { rows } = await tx.query(
      `INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key,
                          content_hash, similarity_hash, corrects_task_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        author.id,
        content.title,
        content.object_code,
        content.instructions,
        fields.idempotency_key,
        contentHash(content),
        similarityHash(content),
        content.corrects_task_id ?? null,
      ],
    );
    await tx.query('INSERT INTO operations (task_id) VALUES ($1)', [rows[0].id]);
    const pending = request();
    await applicationIsBlocked(stack.appOwnerDb, waiting);
    await tx.query(end);
    return { winner: rows[0].id, reply: await pending };
  } finally {
    await tx.query('ROLLBACK').catch(() => {});
    tx.release();
  }
}

describe('T-01: один ключ, одно задание', () => {
  test('20 одновременных запросов: один 201, остальные 200, по одной строке в каждой таблице', async () => {
    const anna = await newInitiator();
    const body = draft();
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => anna.post('/api/tasks', body)),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([...Array(19).fill(200), 201]);
    expect(new Set(replies.map((r) => item(r).id)).size).toBe(1);
    expect(await rowsOf(anna.id)).toEqual(ONE_OF_EACH);

    const other = await anna.post('/api/tasks', { ...body, title: 'Другая тема' });
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({
      code: 'KEY_REUSED',
      task_id: item(replies[0] as Reply).id,
    });
    expect(await rowsOf(anna.id)).toEqual(ONE_OF_EACH);
  });

  test('20 одновременных запросов с разным содержанием: один 201, остальные KEY_REUSED', async () => {
    const anna = await newInitiator();
    const body = draft();
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) => anna.post('/api/tasks', { ...body, title: `Т-${i}` })),
    );
    const won = replies.filter((r) => r.status === 201);
    expect(won).toHaveLength(1);
    for (const r of replies.filter((x) => x.status !== 201)) {
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'KEY_REUSED', task_id: item(won[0] as Reply).id });
    }
    expect(await rowsOf(anna.id)).toEqual(ONE_OF_EACH);
  });

  test('проигранная гонка на вставке: 200 с заданием победителя или KEY_REUSED', async () => {
    const anna = await newInitiator();
    const body = draft();
    const same = await loseRaceTo(anna, body, () => anna.post('/api/tasks', body));
    expect(same.reply.status).toBe(200);
    expect(item(same.reply).id).toBe(same.winner);

    const second = draft({ title: 'Вторая' });
    const other = await loseRaceTo(anna, second, () =>
      anna.post('/api/tasks', { ...second, title: 'Третья' }),
    );
    expect(other.reply.status).toBe(409);
    expect(other.reply.body).toMatchObject({ code: 'KEY_REUSED', task_id: other.winner });
  });

  test('победитель откатился, пока другие ждали: один 201, остальные 200', async () => {
    const anna = await newInitiator();
    const body = draft();
    const { winner, reply: replies } = await loseRaceTo(
      anna,
      body,
      () => Promise.all(Array.from({ length: 5 }, () => anna.post('/api/tasks', body))),
      { waiting: 5, end: 'ROLLBACK' },
    );
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    const created = new Set(replies.map((r) => item(r).id));
    expect(created.size).toBe(1);
    expect(created).not.toContain(winner);
    expect(await rowsOf(anna.id)).toEqual(ONE_OF_EACH);
  });

  test('победитель с тем же ключом не выглядит похожим заданием', async () => {
    const anna = await newInitiator();
    const body = draft();
    const { winner, reply } = await loseRaceTo(anna, body, () => anna.post('/api/tasks', body), {
      lockOperations: true,
    });
    expect(reply.status).toBe(200);
    expect(item(reply).id).toBe(winner);
  });

  test('победитель с тем же ключом не выглядит чужим исправлением', async () => {
    const anna = await newInitiator();
    const original = await create(anna);
    await setState(original, { delivery: 'rejected' });
    const body = draft({ corrects_task_id: original });
    const { winner, reply } = await loseRaceTo(anna, body, () => anna.post('/api/tasks', body), {
      lockOperations: true,
    });
    expect(reply.status).toBe(200);
    expect(item(reply).id).toBe(winner);
  });

  test('ключ сравнивается без учёта регистра, содержание после NFC и обрезки', async () => {
    const anna = await newInitiator();
    const body = draft({ title: 'Йод', instructions: 'Две\n  строки' });
    const id = await create(anna, body);
    const again = await anna.post('/api/tasks', {
      ...body,
      idempotency_key: String(body.idempotency_key).toUpperCase(),
      title: `  ${'Йод'.normalize('NFD')}\n`,
    });
    expect(again.status).toBe(200);
    expect(item(again).id).toBe(id);
    expect(again.body).toMatchObject({ title: 'Йод', instructions: 'Две\n  строки' });
  });

  test('ключ проверяется раньше правил исправления и похожести', async () => {
    const anna = await newInitiator();
    const body = draft();
    const id = await create(anna, body);
    const res = await anna.post('/api/tasks', { ...body, corrects_task_id: randomUUID() });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'KEY_REUSED', task_id: id });
  });

  test('одинаковый ключ у двух авторов: два задания', async () => {
    const [anna, boris] = [await newInitiator(), await newInitiator()];
    const body = draft();
    const a = await anna.post('/api/tasks', body);
    const b = await boris.post('/api/tasks', body);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(item(a).id).not.toBe(item(b).id);
  });
});

describe('создание: одна транзакция', () => {
  test('новое задание: признаки по умолчанию, очередь, запись истории', async () => {
    const anna = await newInitiator();
    const res = await anna.post('/api/tasks', draft());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      title: 'Осмотр узла',
      object_code: 'OBJ-1001',
      instructions: 'Проверить давление',
      status: { code: 'pending', text: 'Отправляем', action: 'none' },
      corrects_task_id: null,
      corrected_by_task_id: null,
    });
    const { rows } = await stack.appOwnerDb.query(
      `SELECT o.delivery, o.execution, o.control, o.external_version, x.attempts_in_cycle,
              a.actor_kind, a.entity, a.entity_id, a.action, a.operation_id = o.id AS grouped
       FROM operations o JOIN outbox x ON x.operation_id = o.id
       JOIN audit_log a ON a.operation_id = o.id WHERE o.task_id = $1`,
      [item(res).id],
    );
    expect(rows).toEqual([
      {
        delivery: 'pending',
        execution: 'unconfirmed',
        control: 'active',
        external_version: 0,
        attempts_in_cycle: 0,
        actor_kind: 'user',
        entity: 'task',
        entity_id: item(res).id,
        action: 'task_created',
        grouped: true,
      },
    ]);
  });

  test.each(['operations', 'outbox', 'audit_log'])(
    'сбой при записи в %s: 500 и ни одной строки; повтор с тем же ключом создаёт',
    async (table) => {
      const anna = await newInitiator();
      const body = draft();
      const owner = stack.appOwnerDb;
      await owner.query(
        `CREATE OR REPLACE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`,
      );
      await owner.query(
        `CREATE TRIGGER fail_insert BEFORE INSERT ON ${table} EXECUTE FUNCTION fail_insert()`,
      );
      try {
        expect((await anna.post('/api/tasks', body)).status).toBe(500);
        expect(await rowsOf(anna.id)).toEqual(NOTHING);
      } finally {
        await owner.query(`DROP TRIGGER fail_insert ON ${table}`);
      }
      expect((await anna.post('/api/tasks', body)).status).toBe(201);
      expect(await rowsOf(anna.id)).toEqual(ONE_OF_EACH);
    },
  );

  test('writeAudit: запись от системы без операции и с причиной', async () => {
    const entityId = randomUUID();
    const tx = await stack.appDb.connect();
    try {
      await writeAudit(tx, {
        actor: { kind: 'system', name: 'reconciler' },
        entity: 'discrepancy',
        entityId,
        event: 'discrepancy_closed',
        reason: 'устранено',
        before: { status: 'open' },
        after: { status: 'closed' },
      });
    } finally {
      tx.release();
    }
    const { rows } = await stack.appDb.query(
      `SELECT actor_kind, actor_id, actor_name, entity, operation_id, action, reason, before, after
       FROM audit_log WHERE entity_id = $1`,
      [entityId],
    );
    expect(rows).toEqual([
      {
        actor_kind: 'system',
        actor_id: null,
        actor_name: 'reconciler',
        entity: 'discrepancy',
        operation_id: null,
        action: 'discrepancy_closed',
        reason: 'устранено',
        before: { status: 'open' },
        after: { status: 'closed' },
      },
    ]);
  });
});

describe('проверка полей', () => {
  const bad: [string, Fields][] = [
    ['U+0000 в теме', { title: 'a\u0000b' }],
    ['U+0000 в коде объекта', { object_code: 'OBJ\u0000' }],
    ['U+0000 в тексте', { instructions: '\u0000' }],
    ['U+0000 в ключе', { idempotency_key: `${randomUUID()}\u0000` }],
    ['U+0000 в исходном', { corrects_task_id: `${randomUUID()}\u0000` }],
    ['одиночный суррогат', { title: 'a\ud800b' }],
    ['пустая тема', { title: '' }],
    ['тема из пробелов', { title: ' \n\t ' }],
    ['нет темы', { title: undefined }],
    ['тема не строка', { title: 5 }],
    ['тема 201', { title: 'я'.repeat(201) }],
    ['код 51', { object_code: 'O'.repeat(51) }],
    ['текст 4001', { instructions: 'x'.repeat(4001) }],
    ['ключ не UUID', { idempotency_key: 'abc' }],
    ['нет ключа', { idempotency_key: undefined }],
    ['исходное не UUID', { corrects_task_id: 'abc' }],
    ['confirm_similar строкой', { confirm_similar: 'true' }],
    ['confirm_similar null', { confirm_similar: null }],
    ['неизвестное поле', { author_id: randomUUID() }],
  ];
  test('каждая ошибка: 400 с именем поля, строк нет', async () => {
    const anna = await newInitiator();
    for (const [name, over] of bad) {
      const res = await anna.post('/api/tasks', draft(over));
      expect(res.status, name).toBe(400);
      expect(res.body, name).toMatchObject({
        code: 'VALIDATION',
        fields: { [Object.keys(over)[0] as string]: expect.any(String) },
      });
    }
    for (const body of [[], null]) expect((await anna.post('/api/tasks', body)).status).toBe(400);
    expect(await rowsOf(anna.id)).toEqual(NOTHING);
  });

  test('границы: длина в кодовых точках после обрезки', async () => {
    const anna = await newInitiator();
    const title = '😀'.repeat(200);
    const res = await anna.post(
      '/api/tasks',
      draft({
        title: `  ${title}  `,
        object_code: 'O'.repeat(50),
        instructions: '😀'.repeat(4000),
      }),
    );
    expect(res.status).toBe(201);
    expect(item(res).title).toBe(title);
    expect((await anna.post('/api/tasks', draft({ title: '😀'.repeat(201) }))).status).toBe(400);
  });
});

describe('T-02: похожее задание', () => {
  test('новый ключ: SIMILAR_EXISTS; с согласием и тем же ключом: 201', async () => {
    const anna = await newInitiator();
    const first = await create(anna);
    const body = draft();
    const warned = await anna.post('/api/tasks', body);
    expect(warned.status).toBe(409);
    expect(warned.body).toMatchObject({
      code: 'SIMILAR_EXISTS',
      tasks: [{ id: first, title: 'Осмотр узла', status: { code: 'pending' } }],
    });
    expect((await rowsOf(anna.id)).tasks).toBe(1);
    expect((await anna.post('/api/tasks', { ...body, confirm_similar: false })).status).toBe(409);
    const agreed = await anna.post('/api/tasks', { ...body, confirm_similar: true });
    expect(agreed.status).toBe(201);
    expect((await rowsOf(anna.id)).tasks).toBe(2);
  });

  test('чужое похожее не раскрывается, старше 24 часов не считается', async () => {
    const [anna, boris] = [await newInitiator(), await newInitiator()];
    const first = await create(anna);
    expect((await boris.post('/api/tasks', draft())).status).toBe(201);
    const age = (interval: string) =>
      stack.appOwnerDb.query('UPDATE tasks SET created_at = now() - $2::interval WHERE id = $1', [
        first,
        interval,
      ]);
    await age('23 hours 59 minutes');
    expect((await anna.post('/api/tasks', draft())).status).toBe(409);
    await age('24 hours 1 minute');
    expect((await anna.post('/api/tasks', draft())).status).toBe(201);
  });

  test('исправление: само исходное не считается похожим, другое похожее считается', async () => {
    const anna = await newInitiator();
    const original = await create(anna);
    await setState(original, { delivery: 'rejected' });
    const twin = await create(anna);
    const body = draft({ corrects_task_id: original });
    const warned = await anna.post('/api/tasks', body);
    expect(warned.status).toBe(409);
    expect((warned.body as { tasks: Item[] }).tasks.map((t) => t.id)).toEqual([twin]);
    await stack.appOwnerDb.query(
      `UPDATE tasks SET created_at = now() - interval '2 days' WHERE id = $1`,
      [twin],
    );
    expect((await anna.post('/api/tasks', body)).status).toBe(201);
  });

  test('хеши: перенос текста между полями и связь с исходным различаются', () => {
    const base = { title: 'ab', object_code: 'c', instructions: 'd' };
    const moved = { title: 'a', object_code: 'bc', instructions: 'd' };
    const quoted = { title: 'ab","c', object_code: 'd', instructions: 'e' };
    const split = { title: 'ab', object_code: 'c","d', instructions: 'e' };
    for (const hash of [contentHash, similarityHash]) {
      expect(hash(base)).toMatch(/^[0-9a-f]{64}$/);
      expect(hash(moved)).not.toBe(hash(base));
      expect(hash(quoted)).not.toBe(hash(split));
      expect(hash({ ...base, title: ' ab ' })).toBe(hash(base));
    }
    const correction = { ...base, corrects_task_id: randomUUID() };
    expect(contentHash(correction)).not.toBe(contentHash(base));
    expect(similarityHash(correction)).toBe(similarityHash(base));
  });
});

describe('T-02: похожие задания в один момент', () => {
  const GATE = 99_000_001;

  /**
   * Stops the next creation by `author` after its last insert, before it commits; those that come
   * after `release` pass. `fail`: the stopped one then rolls back.
   */
  async function holdCreation(author: { id: string }, { fail = false } = {}) {
    const gate = await stack.appOwnerDb.connect();
    await gate.query('SELECT pg_advisory_lock($1)', [GATE]);
    await gate.query(
      `CREATE OR REPLACE FUNCTION hold_creation() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.actor_id = '${author.id}' AND NEW.after ->> 'title' = 'Осмотр узла'
            AND NOT (NEW.after ->> 'confirm_similar')::boolean
            AND NOT pg_try_advisory_xact_lock_shared(${GATE}) THEN
           PERFORM pg_advisory_xact_lock_shared(${GATE});
           IF ${fail} THEN RAISE EXCEPTION 'injected failure'; END IF;
         END IF;
         RETURN NEW;
       END $$`,
    );
    await gate.query(
      `CREATE OR REPLACE TRIGGER hold_creation BEFORE INSERT ON audit_log
       FOR EACH ROW EXECUTE FUNCTION hold_creation()`,
    );
    let held = true;
    const release = async () => {
      if (held) await gate.query('SELECT pg_advisory_unlock($1)', [GATE]);
      held = false;
    };
    const remove = async () => {
      await release();
      await gate.query('DROP TRIGGER IF EXISTS hold_creation ON audit_log');
      gate.release();
    };
    return { release, remove };
  }
  const similar = (r: Reply) => (r.body as { tasks: Item[] }).tasks.map((t) => t.id);

  test('20 запросов с разными ключами: один 201, остальные видят его в SIMILAR_EXISTS', async () => {
    const anna = await newInitiator();
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => anna.post('/api/tasks', draft())),
    );
    const [won, ...more] = replies.filter((r) => r.status === 201);
    expect(more).toHaveLength(0);
    const refused = replies.filter((r) => r !== won);
    expect(refused.map((r) => r.status)).toEqual(Array(19).fill(409));
    for (const r of refused) {
      expect(r.body).toMatchObject({ code: 'SIMILAR_EXISTS' });
      expect(similar(r)).toEqual([item(won as Reply).id]);
    }
    expect(await rowsOf(anna.id)).toEqual(ONE_OF_EACH);
  });

  test('ждёт только такое же задание того же автора без согласия', async () => {
    const [anna, boris] = [await newInitiator(), await newInitiator()];
    const body = draft();
    const gate = await holdCreation(anna);
    try {
      const first = anna.post('/api/tasks', body);
      await applicationIsBlocked(stack.appOwnerDb, 1);
      const same = anna.post('/api/tasks', draft());
      const twin = anna.post('/api/tasks', body); // the same key
      await applicationIsBlocked(stack.appOwnerDb, 3);

      const free = [
        await boris.post('/api/tasks', draft()),
        await anna.post('/api/tasks', draft({ title: 'Другая тема' })),
        await anna.post('/api/tasks', draft({ confirm_similar: true })),
      ];
      expect(free.map((r) => r.status)).toEqual([201, 201, 201]);

      await gate.release();
      const won = await first;
      expect(won.status).toBe(201);
      expect((await twin).status).toBe(200);
      expect(item(await twin).id).toBe(item(won).id);
      expect((await same).status).toBe(409);
      // the agreed one is a similar task too
      expect(similar(await same).sort()).toEqual([item(won).id, item(free[2] as Reply).id].sort());
      expect((await rowsOf(anna.id)).tasks).toBe(3);
    } finally {
      await gate.remove();
    }
  });

  test('первый откатился: создаёт один из ждавших, остальные видят его', async () => {
    const anna = await newInitiator();
    const gate = await holdCreation(anna, { fail: true });
    try {
      const first = anna.post('/api/tasks', draft());
      await applicationIsBlocked(stack.appOwnerDb, 1);
      const waiting = Array.from({ length: 4 }, () => anna.post('/api/tasks', draft()));
      await applicationIsBlocked(stack.appOwnerDb, 5);
      await gate.release();
      expect((await first).status).toBe(500);
      const replies = await Promise.all(waiting);
      expect(replies.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
      const won = item(replies.find((r) => r.status === 201) as Reply).id;
      for (const r of replies) if (r.status === 409) expect(similar(r)).toEqual([won]);
      expect(await rowsOf(anna.id)).toEqual(ONE_OF_EACH);
    } finally {
      await gate.remove();
    }
  });

  test('один ключ с согласием и без него сразу: одно задание и один ответ', async () => {
    const anna = await newInitiator();
    const body = draft();
    const replies = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        anna.post('/api/tasks', { ...body, confirm_similar: i % 2 === 0 }),
      ),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([...Array(19).fill(200), 201]);
    expect(new Set(replies.map((r) => item(r).id)).size).toBe(1);
    expect(await rowsOf(anna.id)).toEqual(ONE_OF_EACH);
  });

  test('ключи, содержание, согласие и исправления вперемешку: ни взаимной блокировки, ни 500', async () => {
    for (let round = 0; round < 10; round++) {
      const anna = await newInitiator();
      const original = await create(anna, { title: 'Исходное' });
      await setState(original, { delivery: 'rejected' });
      const keys = [randomUUID(), randomUUID(), randomUUID()];
      const replies = await Promise.all(
        Array.from({ length: 36 }, (_, i) =>
          anna.post('/api/tasks', {
            ...draft({ idempotency_key: keys[i % 3], title: `Т-${Math.floor(i / 3) % 2}` }),
            confirm_similar: Math.floor(i / 6) % 2 === 0,
            ...(Math.floor(i / 12) === 0 && { corrects_task_id: original }),
          }),
        ),
      );
      const statuses = new Set(replies.map((r) => r.status));
      expect([...statuses].filter((s) => ![200, 201, 409].includes(s))).toEqual([]);
      expect(statuses).toContain(201);
    }
  });
});

describe('T-22a: исправление', () => {
  const correct = (c: Client, original: string, over: Fields = {}) =>
    c.post('/api/tasks', draft({ corrects_task_id: original, confirm_similar: true, ...over }));

  test.each<[string, Fields, boolean]>([
    ['ждёт отправки', {}, false],
    ['ждёт повтора', { delivery: 'retry_wait' }, false],
    ['нужна помощь', { delivery: 'needs_help' }, false],
    ['принято', { delivery: 'accepted', execution: 'running' }, false],
    ['выполнено', { delivery: 'accepted', execution: 'succeeded' }, false],
    ['выполнено при отклонённой доставке', { delivery: 'rejected', execution: 'succeeded' }, false],
    ['снято, исход неизвестен', { delivery: 'needs_help', control: 'released' }, false],
    ['снято, принято', { delivery: 'accepted', control: 'released' }, false],
    ['отклонено', { delivery: 'rejected' }, true],
    ['не выполнено', { delivery: 'accepted', execution: 'failed' }, true],
    ['снято, но отклонено', { delivery: 'rejected', control: 'released' }, true],
    [
      'снято, но не выполнено',
      { delivery: 'accepted', execution: 'failed', control: 'released' },
      true,
    ],
  ])('%s', async (_name, state, allowed) => {
    const anna = await newInitiator();
    const original = await create(anna);
    if (Object.keys(state).length > 0) await setState(original, state);
    const res = await correct(anna, original);
    if (allowed) {
      expect(res.status).toBe(201);
      expect(item(res).corrects_task_id).toBe(original);
      const view = item(await anna.get(`/api/tasks/${original}`));
      expect(view.corrected_by_task_id).toBe(item(res).id);
    } else {
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'NOT_CORRECTABLE' });
      expect((await rowsOf(anna.id)).tasks).toBe(1);
    }
  });

  test('чужое и несуществующее исходное: одинаковый 404, даже если уже исправлено', async () => {
    const [anna, boris] = [await newInitiator(), await newInitiator()];
    const original = await create(anna);
    await setState(original, { delivery: 'rejected' });
    const foreign = await correct(boris, original);
    const missing = await correct(boris, randomUUID());
    expect([foreign.status, missing.status]).toEqual([404, 404]);
    expect(foreign.body).toEqual(missing.body);
    expect((await correct(anna, original)).status).toBe(201);
    expect((await correct(boris, original)).status).toBe(404);
    expect(await rowsOf(boris.id)).toEqual(NOTHING);
  });

  test('второе исправление, последовательно и одновременно: ALREADY_CORRECTED', async () => {
    const anna = await newInitiator();
    const original = await create(anna);
    await setState(original, { delivery: 'rejected' });
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, i) => correct(anna, original, { title: `Исправление ${i}` })),
    );
    expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of [...replies, await correct(anna, original)].filter((x) => x.status !== 201)) {
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'ALREADY_CORRECTED' });
    }
    expect((await rowsOf(anna.id)).tasks).toBe(2);
  });

  test('проигранная гонка на вставке исправления: ALREADY_CORRECTED', async () => {
    const anna = await newInitiator();
    const original = await create(anna);
    await setState(original, { delivery: 'rejected' });
    const { reply } = await loseRaceTo(anna, draft({ corrects_task_id: original }), () =>
      correct(anna, original),
    );
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({ code: 'ALREADY_CORRECTED' });
  });
});

describe('ИНВ-6: чужие задания и роли', () => {
  test('чужое задание: 404 в карточке, нет в списке и отчёте', async () => {
    const [anna, boris] = [await newInitiator(), await newInitiator()];
    const id = await create(anna);
    await setState(id, { delivery: 'accepted', execution: 'succeeded' });
    expect((await anna.get(`/api/tasks/${id}`)).status).toBe(200);
    expect(ids(page(await anna.get('/api/tasks')))).toEqual([id]);
    expect(ids(page(await anna.get('/api/report')))).toEqual([id]);

    const foreign = await boris.get(`/api/tasks/${id}`);
    const missing = await boris.get(`/api/tasks/${randomUUID()}`);
    expect([foreign.status, missing.status]).toEqual([404, 404]);
    expect(foreign.body).toEqual(missing.body);
    expect((await boris.get('/api/tasks/not-a-uuid')).status).toBe(404);
    expect(page(await boris.get('/api/tasks')).items).toEqual([]);
    expect(page(await boris.get('/api/report'))).toMatchObject({ items: [], total: 0 });
  });

  test('оператор: 403, гость: 401', async () => {
    const olga = await loginAs(stack, 'olga');
    expect((await olga.post('/api/tasks', draft())).status).toBe(403);
    for (const path of ['/api/tasks', `/api/tasks/${randomUUID()}`, '/api/report']) {
      expect((await olga.get(path)).status).toBe(403);
      expect((await fetch(`${stack.apiUrl}${path}`)).status).toBe(401);
    }
  });

  test('карточка показывает исход и причину, но не служебные данные обмена', async () => {
    const anna = await newInitiator();
    const id = await create(anna);
    await setState(id, {
      delivery: 'needs_help',
      control: 'released',
      delivery_reason: 'секрет-доставки',
      released_reason: 'секрет-оператора',
    });
    const view = await anna.get(`/api/tasks/${id}`);
    expect(view.body).toMatchObject({ status: { code: 'released' }, reason: null });
    expect(JSON.stringify(view.body)).not.toContain('секрет');

    await setState(id, { control: 'active', delivery: 'rejected', delivery_reason: 'Нет объекта' });
    expect(item(await anna.get(`/api/tasks/${id}`))).toMatchObject({
      reason: 'Нет объекта',
      status: { code: 'rejected', text: 'Отклонено внешней системой: Нет объекта' },
    });
    await setState(id, { delivery: 'accepted', execution: 'failed' });
    expect(item(await anna.get(`/api/tasks/${id}`))).toMatchObject({
      reason: 'Нет доступа',
      status: { code: 'failed', text: 'Не выполнено: Нет доступа' },
    });
    const done = await create(anna);
    await setState(done, { delivery: 'accepted', execution: 'succeeded' });
    expect(item(await anna.get(`/api/tasks/${done}`))).toMatchObject({
      result: 'Готово',
      confirmed_at: expect.stringMatching(/^\d{4}-/),
      status: { code: 'succeeded', tone: 'success' },
    });
  });
});

describe('initiatorStatus', () => {
  const op = (over: Partial<StatusInput> = {}): StatusInput => ({
    delivery: 'pending',
    execution: 'unconfirmed',
    control: 'active',
    resultOverdue: false,
    reason: null,
    ...over,
  });
  test.each<[Partial<StatusInput>, string, string, string]>([
    // the first rows also satisfy conditions of later ones: the first match must win
    [
      { execution: 'succeeded', delivery: 'rejected', control: 'released', resultOverdue: true },
      'succeeded',
      'Выполнено',
      'none',
    ],
    [
      { execution: 'failed', delivery: 'rejected', control: 'released', reason: 'сбой' },
      'failed',
      'Не выполнено: сбой',
      'create_corrected',
    ],
    [
      { delivery: 'rejected', control: 'released', reason: 'нет объекта' },
      'rejected',
      'Отклонено внешней системой: нет объекта',
      'create_corrected',
    ],
    [
      { delivery: 'needs_help', control: 'released' },
      'released',
      'Исход не подтверждён, оператор снял задание с контроля',
      'contact_operator',
    ],
    [
      { delivery: 'needs_help', resultOverdue: true },
      'needs_help',
      'Есть проблема с отправкой, разбирается оператор',
      'none',
    ],
    [
      { delivery: 'accepted', execution: 'running', resultOverdue: true },
      'overdue',
      'Результат задерживается, разбирается оператор',
      'none',
    ],
    [{ delivery: 'accepted' }, 'accepted', 'Принято, выполняется', 'none'],
    [
      { delivery: 'retry_wait', resultOverdue: true },
      'retry_wait',
      'Отправляем, внешняя система пока недоступна',
      'none',
    ],
    [{ delivery: 'pending' }, 'pending', 'Отправляем', 'none'],
  ])('%o', (state, code, text, action) => {
    const s = initiatorStatus(op(state));
    expect(s).toMatchObject({ code, text, action });
    expect(s.tone === 'success').toBe(code === 'succeeded');
  });

  test('отбор в SQL совпадает с initiatorStatus для всех сочетаний признаков', async () => {
    const anna = await newInitiator();
    const expected = new Map<string, string[]>(STATUS_CODES.map((c) => [c, []]));
    let n = 0;
    for (const delivery of ['pending', 'retry_wait', 'accepted', 'rejected', 'needs_help'] as const)
      for (const execution of ['unconfirmed', 'running', 'succeeded', 'failed'] as const)
        for (const control of ['active', 'released'] as const)
          for (const resultOverdue of [false, true]) {
            const id = await create(anna, { title: `Сочетание ${n++}` });
            await setState(id, { delivery, execution, control });
            // a closed discrepancy must not count
            await openOverdue(id, resultOverdue ? 'open' : 'closed');
            expected
              .get(initiatorStatus(op({ delivery, execution, control, resultOverdue })).code)
              ?.push(id);
          }
    expect(n).toBe(80);
    let seen = 0;
    for (const [code, want] of expected) {
      expect(want.length, code).toBeGreaterThan(0);
      const got = page(await anna.get(`/api/tasks?state=${code}&limit=200`));
      expect(ids(got).sort(), code).toEqual([...want].sort());
      expect(new Set(got.items.map((i) => i.status.code))).toEqual(new Set([code]));
      seen += got.items.length;
    }
    expect(seen).toBe(80);
  });
});

describe('списки', () => {
  /** Reads every page; `between` runs after the first one. */
  async function walk(c: Client, path: string, between?: () => Promise<unknown>) {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const sep = path.includes('?') ? '&' : '?';
      const res = await c.get(`${path}${cursor ? `${sep}cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      const p = page(res);
      seen.push(...ids(p));
      if (cursor === null) await between?.();
      cursor = p.next_cursor;
    } while (cursor);
    return seen;
  }

  test('страницы по 2 с добавлением между ними: прежние строки без повторов и пропусков', async () => {
    const anna = await newInitiator();
    const old: string[] = [];
    for (let i = 0; i < 5; i++) old.unshift(await create(anna, { title: `Прежнее ${i}` }));
    let n = 0;
    const seen = await walk(anna, '/api/tasks?limit=2', async () => {
      for (; n < 3; n++) await create(anna, { title: `Новое ${n}` });
    });
    expect(seen).toEqual(old);
  });

  test('одинаковое время и разница в микросекундах не теряют строк', async () => {
    const anna = await newInitiator();
    const all: string[] = [];
    for (let i = 0; i < 7; i++) all.push(await create(anna, { title: `Т ${i}` }));
    const times = ['000100', '000100', '000100', '000200', '000300', '000301', '999999'];
    for (const [i, id] of all.entries()) {
      await setState(id, {
        delivery: 'accepted',
        execution: 'succeeded',
        confirmed_at: `2026-12-01T10:00:00.${times[i]}Z`,
      });
      await stack.appOwnerDb.query('UPDATE tasks SET created_at = $2 WHERE id = $1', [
        id,
        `2026-12-01T10:00:00.${times[i]}Z`,
      ]);
    }
    const order = all
      .map((id, i) => ({ id, t: times[i] as string }))
      .sort((a, b) => (a.t + a.id < b.t + b.id ? 1 : -1))
      .map((x) => x.id);
    expect(await walk(anna, '/api/tasks?limit=2')).toEqual(order);
    expect(await walk(anna, '/api/report?limit=2')).toEqual(order);
  });

  test('размер страницы по умолчанию 50, не больше 200', async () => {
    const anna = await newInitiator();
    await stack.appOwnerDb.query(
      `WITH t AS (INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key,
                                     content_hash, similarity_hash)
         SELECT $1, 'n', 'o', 'i', g::text, g::text, g::text FROM generate_series(1, 210) g
         RETURNING id)
       INSERT INTO operations (task_id) SELECT id FROM t`,
      [anna.id],
    );
    expect(page(await anna.get('/api/tasks')).items).toHaveLength(50);
    expect(page(await anna.get('/api/tasks?limit=200')).items).toHaveLength(200);
    expect(await walk(anna, '/api/tasks?limit=70')).toHaveLength(210);
    const last = page(await anna.get('/api/tasks?limit=200'));
    const tail = page(await anna.get(`/api/tasks?limit=10&cursor=${last.next_cursor}`));
    expect(tail.items).toHaveLength(10);
    expect(tail.next_cursor).toBeNull();
  });

  test('неверные параметры: 400, а не 500', async () => {
    const anna = await newInitiator();
    const id = randomUUID();
    const cur = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const cursors = [
      '',
      'abc',
      '%00',
      cur(null),
      cur(['tasks', '2026-13-45T00:00:00.000000Z', id]),
      cur(['tasks', '2026-02-30T00:00:00.000000Z', id]),
      cur(['tasks', '2026-12-01T00:00:00.000000Z', 'x']),
      cur(['report', '2026-12-01T00:00:00.000000Z', id]),
    ].map((c) => `cursor=${c}`);
    const limits = ['0', '-1', '201', '1.5', 'x', '', '1e2'].map((l) => `limit=${l}`);
    const rest = ['state=nope', 'state=', 'q=%00', 'q=a&q=b', 'limit=1&limit=2'];
    for (const qs of [...cursors, ...limits, ...rest]) {
      expect((await anna.get(`/api/tasks?${qs}`)).status, qs).toBe(400);
    }
    // a cursor belongs to its own list: the same values pass or fail by the list name only
    const report = (list: string) =>
      anna.get(`/api/report?cursor=${cur([list, '2026-12-01T00:00:00.000000Z', id])}`);
    expect((await report('report')).status).toBe(200);
    expect((await report('tasks')).status).toBe(400);
  });

  test('поиск: тема и код, без учёта регистра, % _ и \\ буквально', async () => {
    const anna = await newInitiator();
    const percent = await create(anna, { title: 'Скидка 100% готова', object_code: 'OBJ-1' });
    const under = await create(anna, { title: 'узел a_b', object_code: 'Obj-Ёлка' });
    const slash = await create(anna, { title: 'путь c\\d', object_code: 'OBJ-3' });
    const plain = await create(anna, { title: 'Узел acb 1000', object_code: 'OBJ-4' });
    const find = async (q: string) =>
      ids(page(await anna.get(`/api/tasks?q=${encodeURIComponent(q)}`))).sort();
    expect(await find('100%')).toEqual([percent]);
    expect(await find('a_b')).toEqual([under]);
    expect(await find('\\')).toEqual([slash]);
    expect(await find('УЗЕЛ')).toEqual([under, plain].sort());
    expect(await find('oBj-ёЛ')).toEqual([under]);
    expect(await find('Проверить давление')).toEqual([]);
    expect(await find('  ')).toHaveLength(4);
  });
});

describe('отчёт', () => {
  test('только выполненные, новые сверху, период [from, to), общее число', async () => {
    const anna = await newInitiator();
    const at = async (confirmed_at: string) => {
      const id = await create(anna, { title: confirmed_at });
      await setState(id, { delivery: 'accepted', execution: 'succeeded', confirmed_at });
      return id;
    };
    const a = await at('2026-12-10T00:00:00Z');
    const b = await at('2026-12-11T12:00:00Z');
    const c = await at('2026-12-12T00:00:00Z');
    const failed = await create(anna);
    await setState(failed, {
      delivery: 'accepted',
      execution: 'failed',
      confirmed_at: '2026-12-11T00:00:00Z',
    });
    await setState(await create(anna), { delivery: 'accepted', execution: 'running' });

    const all = page(await anna.get('/api/report'));
    expect(ids(all)).toEqual([c, b, a]);
    expect(all.total).toBe(3);
    expect(all.items[0]).toMatchObject({ result: 'Готово', status: { code: 'succeeded' } });

    const q = (from: string, to: string, more = '') =>
      anna.get(`/api/report?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${more}`);
    const period = page(await q('2026-12-10T04:00:00+04:00', '2026-12-12T00:00:00Z', '&limit=1'));
    expect(ids(period)).toEqual([b]);
    expect(period.total).toBe(2);
    const next = page(
      await q(
        '2026-12-10T04:00:00+04:00',
        '2026-12-12T00:00:00Z',
        `&limit=1&cursor=${period.next_cursor}`,
      ),
    );
    expect(ids(next)).toEqual([a]);
    expect(next.total).toBe(2);
    expect(next.next_cursor).toBeNull();
  });

  test('неверный период: 400', async () => {
    const anna = await newInitiator();
    const bad = [
      '2026-12-10',
      '2026-12-10T00:00:00',
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '0000-01-01T00:00:00Z',
      '2026-12-10T25:00:00Z',
      '2026-12-10T00:00:00+23:00',
      'x',
      '',
    ];
    for (const v of bad)
      for (const name of ['from', 'to']) {
        const res = await anna.get(`/api/report?${name}=${encodeURIComponent(v)}`);
        expect(res.status, `${name}=${v}`).toBe(400);
      }
    const reversed = await anna.get(
      '/api/report?from=2026-12-11T00:00:00Z&to=2026-12-10T00:00:00Z',
    );
    expect(reversed.status).toBe(400);
  });
});
