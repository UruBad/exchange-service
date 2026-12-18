import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { readReply } from './support/client.js';
import type { Mode } from './support/exchange.js';
import { EMULATOR_TOKEN, type Stack, startStack } from './support/stack.js';

type Row = {
  operation_id: string;
  reference: string;
  title: string;
  status: string;
  version: number;
  post_count: number;
  executions: number;
};
type Overview = {
  modes: Mode[];
  operations: Row[];
  totals: { operations: number; executions: number; violations: number };
};

let stack: Stack;
beforeAll(async () => {
  stack = await startStack({
    emulatorEnv: { EXECUTION_DELAY_MS: '0', CALLBACK_RETRY_BASE_MS: '50' },
  });
});
afterAll(() => stack?.stop());
beforeEach(async () => {
  expect((await command('DELETE', '/control/failure-modes')).status).toBe(204);
  await stack.emulatorDb.query('TRUNCATE operations, executions, outgoing_events');
});

const JSON_TYPE = { 'content-type': 'application/json' };
const command = async (method: string, path: string, body?: object) =>
  readReply(
    await fetch(`${stack.emulatorUrl}${path}`, {
      method,
      headers: JSON_TYPE,
      body: body && JSON.stringify(body),
    }),
  );
/** fetch does not let a caller choose the Host header, a browser behind a hostile DNS does. */
const raw = (method: string, path: string, headers: Record<string, string>, body = '') =>
  new Promise<{ status: number; headers: NodeJS.Dict<string | string[]> }>((ok, fail) => {
    const call = httpRequest(`${stack.emulatorUrl}${path}`, { method, headers }, (res) => {
      res.resume().once('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    call.once('error', fail).end(body);
  });
const overview = async () => (await command('GET', '/control/overview')).body as Overview;
const enabled = async () =>
  (await overview()).modes
    .filter((m) => m.enabled)
    .map(({ kind, remaining, params }) => [kind, remaining, params]);
const turnOn = async (kind: string, remaining: number | null, params = {}) => {
  const body = { enabled: true, remaining, params };
  expect((await command('PUT', `/control/failure-modes/${kind}`, body)).status).toBe(200);
};

const post = async (over: { operation_id?: string; reference?: string; title?: string } = {}) => {
  const { title = 'Осмотр', ...ids } = over;
  const operation = { operation_id: randomUUID(), reference: randomUUID(), ...ids };
  const res = await fetch(`${stack.emulatorUrl}/operations`, {
    method: 'POST',
    headers: { ...JSON_TYPE, authorization: `Bearer ${EMULATOR_TOKEN}` },
    body: JSON.stringify({
      ...operation,
      attempt_id: randomUUID(),
      payload: { title, object_code: 'OBJ-1001', instructions: 'Проверить узел' },
    }),
  });
  expect(res.status).toBeLessThan(300);
  return operation;
};
const rowOf = async (id: string) =>
  (await overview()).operations.find((o) => o.operation_id === id) as Row;
const finished = (id: string) =>
  expect.poll(async () => (await rowOf(id)).status).toMatch(/succeeded|failed/);

describe('страница', () => {
  test('всё со своего адреса, без встроенного кода; чужая страница её не встроит', async () => {
    const res = await fetch(`${stack.emulatorUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    const policy = (res.headers.get('content-security-policy') ?? '').split('; ');
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    for (const rule of policy) expect(rule).toMatch(/^[a-z-]+ '(self|none)'$/);
    const html = await res.text();
    expect(html).not.toMatch(/https?:|\/\/|<style|style=|\son\w+=|<script(?![^>]*src=)/i);
    const used = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    expect(used).toHaveLength(3);
    for (const path of used) {
      const file = await fetch(new URL(path as string, stack.emulatorUrl));
      expect(file.status, path).toBe(200);
      expect(file.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });
});

describe('кто может переключать', () => {
  const changes: [string, string, string][] = [
    ['PUT', '/control/failure-modes/drop_event', '{"enabled":true,"remaining":1}'],
    ['POST', '/control/scenarios/unavailable', '{}'],
    ['DELETE', '/control/failure-modes', ''],
    ['POST', '/control/operations/x/revoke-result', '{}'],
  ];

  test.each(changes)('%s %s: только JSON и не с чужой страницы', async (method, path, body) => {
    await turnOn('malformed_event', 5);
    const before = await enabled();
    const own = new URL(stack.emulatorUrl);
    const refused = async (headers: Record<string, string>) =>
      (await raw(method, path, headers, body)).status;
    expect(await refused({})).toBe(415);
    expect(await refused({ 'content-type': 'text/plain' })).toBe(415);
    expect(await refused({ 'content-type': 'application/x-www-form-urlencoded' })).toBe(415);
    for (const origin of [
      'http://evil.example',
      'null',
      'http://127.0.0.1:3100',
      `https://${own.host}`,
    ]) {
      expect(await refused({ ...JSON_TYPE, origin }), origin).toBe(403);
    }
    // a hostile name that now leads to 127.0.0.1: the origin and the host agree
    const host = `evil.example:${own.port}`;
    expect(await refused({ ...JSON_TYPE, host, origin: `http://${host}` })).toBe(403);
    expect(await enabled()).toEqual(before);

    const allowed = await raw(method, path, { ...JSON_TYPE, origin: own.origin }, body);
    expect([200, 204, 404]).toContain(allowed.status); // 404: there is no operation "x"
  });

  test.each([
    '/control/overview',
    '/control/operations',
    '/control/failure-modes',
    '/',
    '/panel.js',
  ])('чтение %s под чужим именем: 403', async (path) => {
    const { port } = new URL(stack.emulatorUrl);
    const status = async (host: string) => (await raw('GET', path, { host })).status;
    for (const host of [
      `evil.example:${port}`,
      'evil.example',
      '127.0.0.1.evil.example',
      'emulator.evil.example',
      '192.168.0.5:3200',
    ]) {
      expect(await status(host), host).toBe(403);
    }
    for (const host of [`127.0.0.1:${port}`, 'LOCALHOST', '[::1]:3200', 'emulator:3200']) {
      expect(await status(host), host).toBe(200);
    }
  });

  test('предварительный запрос чужой страницы ничего не разрешает', async () => {
    const { headers } = await raw('OPTIONS', '/control/failure-modes/drop_event', {
      origin: 'http://evil.example',
      'access-control-request-method': 'PUT',
      'access-control-request-headers': 'content-type',
    });
    expect(Object.keys(headers).filter((h) => h.startsWith('access-control'))).toEqual([]);
  });
});

describe('обзор', () => {
  test('считает исполнения по номеру задания, а не операции', async () => {
    await turnOn('slow_execution', 1, { ms: 60_000 });
    const waiting = await post({ title: 'Ждёт' });
    const once = await post({ title: 'Раз' });
    await post({ ...once, title: 'Раз' }); // the same order again
    await finished(once.operation_id);
    const twice = await post({ title: 'Два' });
    await finished(twice.operation_id);
    const twin = await post({ title: 'Двойник', reference: twice.reference });
    await finished(twin.operation_id);
    // what must never happen, so nothing but the database can show it
    const thrice = await post({ title: 'Три' });
    await finished(thrice.operation_id);
    await stack.emulatorDb.query(
      `INSERT INTO executions (operation_id, reference)
       SELECT operation_id, reference FROM executions, generate_series(1, 2) WHERE reference = $1`,
      [thrice.reference],
    );

    const { operations, totals } = await overview();
    const found = Object.fromEntries(operations.map((o) => [o.title, o]));
    expect(found.Ждёт).toEqual({
      ...waiting,
      title: 'Ждёт',
      status: 'running',
      version: 2,
      post_count: 1,
      executions: 0,
    });
    expect(found.Раз).toMatchObject({ version: 3, post_count: 2, executions: 1 });
    expect(found.Два).toMatchObject({ post_count: 1, executions: 2 });
    expect(found.Двойник).toMatchObject({ post_count: 1, executions: 2 });
    expect(found.Три).toMatchObject({ executions: 3 });
    expect(totals).toEqual({ operations: 5, executions: 6, violations: 2 });
  });

  test('новые сверху, не больше 50, но нарушение видно всегда', async () => {
    const old = await post({ title: 'Старое' });
    await finished(old.operation_id);
    await stack.emulatorDb.query(
      'INSERT INTO executions (operation_id, reference) VALUES ($1, $2)',
      [old.operation_id, old.reference],
    );
    await stack.emulatorDb.query(
      `INSERT INTO operations (operation_id, reference, payload, run_after, status, created_at)
       SELECT 'op-' || n, 'ref-' || n, '{"title":"Много"}', now(), 'succeeded',
              now() + n * interval '1 second' FROM generate_series(1, 60) n`,
    );
    const { operations, totals } = await overview();
    expect(operations).toHaveLength(50);
    expect(operations[0]).toMatchObject({ title: 'Старое', executions: 2 });
    expect(operations.slice(1, 3).map((o) => o.reference)).toEqual(['ref-60', 'ref-59']);
    expect(totals.operations).toBe(61);
  });
});

describe('готовые сценарии', () => {
  const MINUTE = { ms: 60_000 };
  test.each<[string, unknown[]]>([
    [
      'lost-answer',
      [
        ['lose_response_after_execution', 1, {}],
        ['delay_event', 1, MINUTE],
        ['reorder_events', 1, {}],
      ],
    ],
    ['unavailable', [['unavailable', null, {}]]],
    [
      'unreadable-answer',
      [
        ['delay_event', 1, MINUTE],
        ['reorder_events', 1, {}],
        ['malformed_response', 1, {}],
      ],
    ],
    ['lost-result', [['drop_event', 1, {}]]],
  ])('%s: остальные режимы сначала выключены', async (name, expected) => {
    await turnOn('duplicate_event', 7);
    await turnOn('delay_event', null, { ms: 5 });
    expect((await command('POST', `/control/scenarios/${name}`, {})).status).toBe(200);
    expect(await enabled()).toEqual(expected);
  });

  test('неизвестный сценарий: 404, режимы прежние', async () => {
    await turnOn('duplicate_event', 7);
    for (const name of ['nothing', 'constructor']) {
      expect((await command('POST', `/control/scenarios/${name}`, {})).status).toBe(404);
    }
    expect(await enabled()).toEqual([['duplicate_event', 7, {}]]);
  });
});

describe('состояния, которых сам обмен не даёт', () => {
  test('/control/operations говорит, отложено ли исполнение и испорчено ли сообщение', async () => {
    await turnOn('slow_execution', 1, { ms: 60_000, title: 'Отложено' });
    await turnOn('malformed_event', 1, { title: 'Испорчено' });
    const [slow, garbled, honest] = [
      await post({ title: 'Отложено' }),
      await post({ title: 'Испорчено' }),
      await post({ title: 'Обычное' }),
    ];
    await finished(garbled.operation_id);
    await finished(honest.operation_id);
    const seen = async (reference: string) => {
      const { body } = await command('GET', `/control/operations?reference=${reference}`);
      const [row, ...others] = body as Record<string, string>[];
      expect(others).toEqual([]);
      const wait = Date.parse(row?.run_after ?? '') - Date.parse(row?.created_at ?? '');
      return [wait, row?.garbled_events];
    };
    expect(await seen(slow.reference)).toEqual([60_000, []]);
    expect(await seen(garbled.reference)).toEqual([
      0,
      [expect.stringMatching(/^(pending|delivered)$/)],
    ]);
    expect(await seen(honest.reference)).toEqual([0, []]);
    expect((await command('GET', '/control/operations')).body).toHaveLength(3);
    expect((await command('GET', '/control/operations?reference=%00')).body).toEqual([]);
  });

  test('slow_execution: принято сейчас, исполнение потом; повтор единицу не тратит', async () => {
    await turnOn('slow_execution', 2, { ms: 2000 });
    const started = performance.now();
    const slow = await post();
    await post(slow);
    await expect.poll(async () => (await rowOf(slow.operation_id)).status).toBe('running');
    expect((await rowOf(slow.operation_id)).executions).toBe(0);
    expect(await enabled()).toEqual([['slow_execution', 1, { ms: 2000 }]]);
    await finished(slow.operation_id);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1900);
    expect((await rowOf(slow.operation_id)).executions).toBe(1);
  });

  test('отзыв результата: новая версия с другим итогом, второго исполнения нет', async () => {
    const revoke = (id: string) =>
      command('POST', `/control/operations/${encodeURIComponent(id)}/revoke-result`, {});
    const { operation_id: id } = await post();
    await finished(id);
    const first = await revoke(id);
    expect(first).toMatchObject({
      status: 200,
      body: { operation_id: id, version: 4, status: 'failed', error: { code: 'RESULT_REVOKED' } },
    });
    expect(first.body).not.toHaveProperty('result');
    expect(await revoke(id)).toMatchObject({ status: 200, body: first.body as object }); // once
    expect(await rowOf(id)).toMatchObject({ version: 4, executions: 1 });
    const { rows } = await stack.emulatorDb.query(
      'SELECT version FROM outgoing_events WHERE operation_id = $1 ORDER BY version',
      [id],
    );
    expect(rows.map((r) => r.version)).toEqual([2, 3, 4]);

    await turnOn('slow_execution', 1, { ms: 60_000 });
    expect((await revoke((await post()).operation_id)).status).toBe(409); // nothing to revoke yet
    expect((await revoke(randomUUID())).status).toBe(404);
    expect((await revoke('a\0')).status).toBe(404);
  });
});
