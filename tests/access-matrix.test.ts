import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createApp, createWorkerApp } from '../apps/api/src/app.js';
import { type Client, loginAs, type Reply, readReply } from './support/client.js';
import { CALLBACK_SECRET, EMULATOR_TOKEN, type Stack, startStack } from './support/stack.js';

type Role = 'initiator' | 'operator';
type Expected =
  | { public: string } // why it is open without a login
  | {
      roles: Role[];
      /** The answer to the own role: to the request below, about a record that does not exist. */
      status: number;
      /** What `:id` names. Only a task has an owner; an operator works with everybody's records. */
      id?: 'task' | 'operation' | 'discrepancy' | 'message';
      body?: object;
    };

const OPERATOR = { roles: ['operator'], status: 200 } satisfies Expected;
const INITIATOR = { roles: ['initiator'], status: 200 } satisfies Expected;
const ANYBODY = { roles: ['initiator', 'operator'], status: 200 } satisfies Expected;
const COMMAND = { row_version: 1, reason: 'проверка' };

/** T-10. A route of the application that is not here fails the test, and so does a line too many. */
const MATRIX: Record<string, Expected> = {
  'GET /health/live': { public: 'Docker спрашивает, жив ли процесс' },
  'GET /health/ready': { public: 'Docker спрашивает, готов ли процесс' },
  'POST /api/auth/login': { public: 'вход: сессии ещё нет' },
  'POST /api/integration/events': { public: 'внешняя система: вместо сессии подпись тела' },
  'POST /api/auth/logout': { ...ANYBODY, status: 204 },
  'GET /api/me': ANYBODY,
  'POST /api/tasks': { ...INITIATOR, status: 400 },
  'GET /api/tasks': INITIATOR,
  'GET /api/tasks/:id': { ...INITIATOR, id: 'task', status: 404 },
  'GET /api/report': INITIATOR,
  'GET /api/operator/queue': OPERATOR,
  'GET /api/operator/operations': OPERATOR,
  'GET /api/operator/operations/:id': { ...OPERATOR, id: 'operation', status: 404 },
  'POST /api/operator/operations/retry-batch': { ...OPERATOR, status: 400 },
  'POST /api/operator/operations/:id/retry': {
    ...OPERATOR,
    id: 'operation',
    status: 404,
    body: COMMAND,
  },
  'POST /api/operator/operations/:id/query-state': {
    ...OPERATOR,
    id: 'operation',
    status: 404,
    body: COMMAND,
  },
  'POST /api/operator/operations/:id/release': {
    ...OPERATOR,
    id: 'operation',
    status: 404,
    body: { ...COMMAND, seen_discrepancies: [] },
  },
  'POST /api/operator/operations/:id/return': {
    ...OPERATOR,
    id: 'operation',
    status: 404,
    body: COMMAND,
  },
  'POST /api/operator/discrepancies/:id/close': {
    ...OPERATOR,
    id: 'discrepancy',
    status: 404,
    body: COMMAND,
  },
  'GET /api/operator/inbox/:id': { ...OPERATOR, id: 'message', status: 404 },
  'POST /api/operator/inbox/:id/close': { ...OPERATOR, id: 'message', status: 404, body: COMMAND },
  'POST /api/operator/reconciliation/runs': { ...OPERATOR, status: 202 },
  'GET /api/operator/reconciliation/runs': OPERATOR,
  'GET /api/operator/discrepancies': OPERATOR,
  'GET /api/operator/metrics': OPERATOR,
};
const routes = Object.entries(MATRIX).map(([name, expected]) => {
  const [method, path] = name.split(' ') as [string, string];
  return { name, method, path, expected };
});
const closed = routes.flatMap(({ expected, ...route }) =>
  'roles' in expected ? [{ ...route, ...expected }] : [],
);
const LOGINS = { initiator: 'boris', operator: 'olga' } as const;

const PAGE = '<!doctype html><title>страница приложения</title>';
let stack: Stack;
let app: Awaited<ReturnType<typeof createApp>>;
let url: string;
let webDir: string;
/** What exists: a task of anna, its operation, and a record of each other kind. */
let existing: Record<'task' | 'operation' | 'discrepancy' | 'message', string>;

beforeAll(async () => {
  stack = await startStack({ emulator: false });
  webDir = await mkdtemp(join(tmpdir(), 'web-'));
  await writeFile(join(webDir, 'index.html'), PAGE);
  Object.assign(process.env, {
    DATABASE_URL: stack.appDb.options.connectionString,
    EMULATOR_URL: 'http://127.0.0.1:9',
    EMULATOR_TOKEN,
    CALLBACK_SECRET,
    SCHEDULES: 'off',
  });
  app = await createApp({ webDir });
  await app.listen(0, '127.0.0.1');
  url = await app.getUrl();

  const anna = await loginAs(stack, 'anna', url);
  const reply = await anna.post('/api/tasks', newTask({ title: 'Задание Анны' }));
  const task = (reply.body as { id: string }).id;
  const insert = async (sql: string, values: unknown[]) =>
    (await stack.appOwnerDb.query(sql, values)).rows[0].id as string;
  const operation = await insert('SELECT id FROM operations WHERE task_id = $1', [task]);
  existing = {
    task,
    operation,
    discrepancy: await insert(
      `INSERT INTO discrepancies (external_operation_id, operation_id, kind, fingerprint)
       VALUES ($1::text, $1::text::uuid, 'contradiction', 'f') RETURNING id`,
      [operation],
    ),
    message: await insert(
      `INSERT INTO inbox_events (raw_body, disposition, reason)
       VALUES ('{', 'quarantined', 'причина') RETURNING id`,
      [],
    ),
  };
});
afterAll(async () => {
  await app?.close();
  await stack?.stop();
  if (webDir) await rm(webDir, { recursive: true });
});

const newTask = (over: object = {}) => ({
  idempotency_key: randomUUID(),
  title: 'Осмотр',
  object_code: 'OBJ-1001',
  instructions: 'Проверить узел',
  ...over,
});
const asGuest = async (method: string, path: string, body?: object) =>
  readReply(
    await fetch(`${url}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(body ?? {}),
    }),
  );
const as = (login: string) => loginAs(stack, login, url);
const call = (who: Client, method: string, path: string, body?: object) =>
  who.request(method, path, method === 'GET' ? undefined : (body ?? {}));
const answer = ({ status, body }: Reply) => ({ status, body });

/** The router itself: whatever registered a route, it is here. */
type Layer = {
  name: string;
  route?: { path: string; methods?: Record<string, boolean> };
};
const layers = (of: Pick<typeof app, 'getHttpAdapter'> = app) =>
  (of.getHttpAdapter().getInstance() as { router: { stack: Layer[] } }).router.stack;
const routesOf = (of?: Pick<typeof app, 'getHttpAdapter'>) =>
  layers(of).flatMap(({ route }) =>
    route ? Object.keys(route.methods ?? {}).map((m) => `${m.toUpperCase()} ${route.path}`) : [],
  );
const withoutRoute = (of?: Pick<typeof app, 'getHttpAdapter'>) =>
  layers(of)
    .flatMap(({ name, route }) => (route ? [] : [name]))
    .sort();

/** /operations/:id also matches /operations/retry-batch. */
const readable = (path: string) =>
  `GET ${path}` in MATRIX || path === '/api/operator/operations/retry-batch';

/** What Nest itself puts into an application without code of ours: it has no names for these. */
@Module({})
class Empty {}
async function ofNest(prepare: (bare: NestExpressApplication) => void) {
  const bare = await NestFactory.create<NestExpressApplication>(Empty, {
    logger: false,
    bodyParser: false,
  });
  prepare(bare);
  await bare.init();
  const names = withoutRoute(bare);
  await bare.close();
  return names;
}

describe('T-10: кто что может', () => {
  test('у каждого маршрута приложения есть строка в таблице, и наоборот', () => {
    const found = routesOf();
    expect(found.length).toBeGreaterThan(20);
    expect(found.sort()).toEqual(Object.keys(MATRIX).sort());
    for (const { path, expected, name } of routes) {
      const named = 'roles' in expected && expected.id !== undefined;
      expect(named, `${name}: что значит :id`).toBe(path.includes(':'));
    }
  });

  /** They answer without a route, so nothing above would notice a new one. */
  test('обработчики без маршрута известны по именам', async () => {
    const nest = await ofNest((bare) => bare.useStaticAssets(webDir));
    const own = ['securityHeaders', 'rawParser', 'jsonParser', 'screenOfWebApp'];
    expect(withoutRoute()).toEqual([...nest, ...own].sort());
    // sorted above because of Nest's own; ours stand in this order, all of them before the routes
    const order = layers().map(({ name, route }) => (route ? 'a route' : name));
    expect(order.filter((name) => own.includes(name))).toEqual(own);
    expect(order.indexOf('a route')).toBeGreaterThan(order.lastIndexOf('screenOfWebApp'));
  });

  test('у процесса доставки открыты только проверки здоровья', async () => {
    const worker = await createWorkerApp();
    try {
      await worker.init();
      expect(routesOf(worker).sort()).toEqual(['GET /health/live', 'GET /health/ready']);
      const nest = await ofNest((bare) => {
        bare.useBodyParser('json');
        bare.useBodyParser('urlencoded');
      });
      expect(withoutRoute(worker)).toEqual(nest);
    } finally {
      await worker.close();
    }
  });

  test.each(closed)('$name: гость 401, чужая роль 403, своя проходит', async (route) => {
    const { method, path, roles, status, id, body } = route;
    const at = (value: string) => path.replace(':id', value);
    const ids = id ? [existing[id], randomUUID()] : [''];
    const guest = await Promise.all(ids.map((value) => asGuest(method, at(value), body)));
    for (const reply of guest) expect(reply.status).toBe(401);
    // neither refusal tells whether the record exists
    expect(new Set(guest.map((r) => JSON.stringify(r.body))).size).toBe(1);

    for (const role of ['initiator', 'operator'] as const) {
      const who = await as(LOGINS[role]);
      if (roles.includes(role)) {
        const reply = await call(who, method, at(randomUUID()), body);
        expect(reply.status, role).toBe(status);
        continue;
      }
      const refused = [];
      for (const value of ids) refused.push(answer(await call(who, method, at(value), body)));
      for (const reply of refused) {
        expect(reply).toEqual({
          status: 403,
          body: expect.objectContaining({ message: 'Недостаточно прав' }),
        });
      }
      expect(refused.at(-1)).toEqual(refused[0]);
    }
  });

  test.each(closed)('$name: HEAD, OPTIONS и регистр адреса прав не обходят', async (route) => {
    const { method, path, roles, id } = route;
    const address = path.replace(':id', randomUUID());
    const known = path.replace(':id', id ? existing[id] : '');
    const stranger = roles.length === 1 ? (roles[0] === 'operator' ? 'boris' : 'olga') : null;
    if (stranger) {
      const who = await as(stranger);
      for (const at of [address, known]) {
        const head = await who.request('HEAD', at);
        // only a route that reads answers to HEAD
        expect(head.status, at).toBe(readable(path) ? 403 : 404);
        expect(head.body).toBeNull();
      }
      for (const at of [address, known]) {
        const options = answer(await who.request('OPTIONS', at));
        expect(options.status, at).toBe(404);
        expect(options).toEqual(answer(await asGuest('OPTIONS', at)));
        expect(options.body).toMatchObject({ message: `Cannot OPTIONS ${at}` }); // and no more
      }
    }
    expect((await asGuest(method, address.toUpperCase())).status).toBe(401);
    expect((await asGuest(method, `${address}/`)).status).toBe(401);
    if (method === 'GET') expect((await asGuest('HEAD', address)).status).toBe(401);
  });

  test('метод, которого у адреса нет, никому ничего не даёт', async () => {
    const boris = await as('boris');
    const all = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
    for (const path of new Set(routes.map((r) => r.path))) {
      const known = routes.filter((r) => r.path === path).map((r) => r.method);
      for (const method of all.filter((m) => !known.includes(m))) {
        // /operations/:id also matches /operations/retry-batch
        const address = path.replace(':id', existing.operation);
        const expected = `${method} ${path}` === 'GET /api/operator/operations/retry-batch';
        expect((await asGuest(method, address)).status, `${method} ${path}`).toBe(
          expected ? 401 : 404,
        );
        expect((await call(boris, method, address)).status).toBe(expected ? 403 : 404);
      }
    }
  });
});

describe('T-10: чужое задание неотличимо от несуществующего', () => {
  const owned = closed.filter(({ id }) => id === 'task');

  test.each(owned)('$name', async ({ method, path, body }) => {
    const at = (id: string) => path.replace(':id', id);
    expect((await call(await as('anna'), method, at(existing.task), body)).status).toBe(200);
    const boris = await as('boris');
    const foreign = answer(await call(boris, method, at(existing.task), body));
    expect(foreign.status).toBe(404);
    expect(foreign).toEqual(answer(await call(boris, method, at(randomUUID()), body)));
    expect(foreign).toEqual(answer(await call(boris, method, at('не-id'), body)));
    expect(foreign).toEqual(answer(await call(boris, method, at(existing.operation), body)));
  });

  test('corrects_task_id в теле', async () => {
    // it could be corrected, so only the owner stands in the way
    await stack.appOwnerDb.query(
      `UPDATE operations SET delivery = 'rejected', delivery_reason = 'Не найден' WHERE id = $1`,
      [existing.operation],
    );
    const boris = await as('boris');
    const correct = async (id: string) =>
      answer(await boris.post('/api/tasks', newTask({ corrects_task_id: id })));
    const foreign = await correct(existing.task);
    expect(foreign.status).toBe(404);
    expect(foreign).toEqual(await correct(randomUUID()));
    const { rows } = await stack.appOwnerDb.query(
      'SELECT id FROM tasks WHERE corrects_task_id = $1',
      [existing.task],
    );
    expect(rows).toEqual([]);
    const anna = await as('anna');
    const own = await anna.post('/api/tasks', newTask({ corrects_task_id: existing.task }));
    expect(own.status).toBe(201);
  });

  test('ключ, содержание, список, поиск и отчёт чужого не выдают', async () => {
    const anna = await as('anna');
    const boris = await as('boris');
    const secret = newTask({ title: `Тайна ${randomUUID()}` });
    const { id } = (await anna.post('/api/tasks', secret)).body as { id: string };
    await stack.appOwnerDb.query(
      `UPDATE operations SET delivery = 'accepted', execution = 'succeeded', external_version = 3,
              confirmed_at = now(), result = '{"summary":"итог","reference":"А-1"}'
       WHERE task_id = $1`,
      [id],
    );
    expect(JSON.stringify((await anna.get('/api/report')).body)).toContain(id);
    for (const path of [
      '/api/tasks',
      `/api/tasks?q=${encodeURIComponent('Тайна')}`,
      '/api/report',
    ]) {
      const shown = JSON.stringify((await boris.get(path)).body);
      expect(shown, path).not.toContain(id);
      expect(shown, path).not.toContain('Тайна');
    }
    // the same key and the same content: no warning about a similar task, and a task of his own
    const twin = await boris.post('/api/tasks', secret);
    expect(twin.status).toBe(201);
    expect((twin.body as { id: string }).id).not.toBe(id);
  });

  test('номера операций в теле: инициатору 403 за свою и чужую, оператору чужой ID не найден', async () => {
    const batch = (...ids: string[]) => ({ items: ids.map((id) => ({ id, row_version: 1 })) });
    const path = '/api/operator/operations/retry-batch';
    for (const login of ['anna', 'boris']) {
      const who = await as(login);
      expect((await who.post(path, batch(existing.operation))).status, login).toBe(403);
    }
    const olga = await as('olga');
    const unknown = randomUUID();
    // the id of a task is not the id of an operation
    const reply = await olga.post(path, batch(existing.task, unknown));
    expect(answer(reply)).toEqual({
      status: 200,
      body: {
        results: [existing.task, unknown].map((id) => ({
          id,
          ok: false,
          code: 'NOT_FOUND',
          message: 'Операция не найдена',
        })),
      },
    });
  });
});

describe('T-10: адреса без маршрута', () => {
  test('страница приложения одна для всех и данных не содержит', async () => {
    const clients = [await as('anna'), await as('boris'), await as('olga')];
    for (const path of ['/', `/tasks/${existing.task}`, '/operator', '/login']) {
      const replies = [
        await asGuest('GET', path),
        ...(await Promise.all(clients.map((c) => c.get(path)))),
      ];
      for (const reply of replies) expect(answer(reply), path).toEqual({ status: 200, body: PAGE });
    }
  });

  test.each([
    '/api/unknown',
    '/API/unknown',
    '/%61pi/tasks/x/y',
    '/health/unknown',
    '/config.js',
    '/.env',
    '/..%2fpackage.json',
  ])('%s: 404, а не страница', async (path) => {
    const reply = await asGuest('GET', path);
    expect(reply.status).toBe(404);
    expect(JSON.stringify(reply.body)).not.toContain('страница приложения');
  });

  test('страница отвечает только на чтение', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect((await asGuest(method, '/tasks')).status, method).toBe(404);
    }
  });
});
