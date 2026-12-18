import { createHash } from 'node:crypto';
import { Controller, ForbiddenException, Get, Inject, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { authProviders } from '../apps/api/src/auth/auth.module.js';
import { AllowAnyContentType, Public, Roles } from '../apps/api/src/auth/decorators.js';
import { seedDemoUsers } from '../apps/api/src/db/demo-users.js';
import { DB_POOL } from '../apps/api/src/db/health.js';
import { type Client, loginAs, readReply } from './support/client.js';
import { type Stack, startStack } from './support/stack.js';

// Routes that exist only in this test. The production code has no test-only route:
// the probe app registers the real guards against the real database.
@Controller('probe')
class ProbeController {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}
  @Get('undecorated') getUndecorated() {
    return { reached: true };
  }
  @Post('undecorated') postUndecorated() {
    return { reached: true };
  }
  @Public() @Get('public') pub() {
    return { reached: true };
  }
  @Roles('operator') @Get('operator') operatorOnly() {
    return { reached: true };
  }
  @Public() @Get('db-error') async dbError() {
    await this.pool.query('SELECT 1/0');
  }
  @Public() @Get('http-error') httpError() {
    throw new ForbiddenException('custom');
  }
  @Public() @AllowAnyContentType() @Post('raw') raw() {
    return { reached: true };
  }
}

let stack: Stack;
let probeUrl: string;
let closeProbe: () => Promise<void>;

beforeAll(async () => {
  stack = await startStack({ emulator: false });
  @Module({
    controllers: [ProbeController],
    providers: [{ provide: DB_POOL, useValue: stack.appDb }, ...authProviders],
  })
  class ProbeModule {}
  const app = await NestFactory.create(ProbeModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  probeUrl = await app.getUrl();
  closeProbe = () => app.close();
});
afterAll(async () => {
  await closeProbe?.();
  await stack?.stop();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${stack.apiUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }).then(readReply);

describe('вход', () => {
  test('неверный пароль и неизвестный логин дают одинаковый 401', async () => {
    const wrong = await post('/api/auth/login', { login: 'anna', password: 'nope' });
    const unknown = await post('/api/auth/login', { login: 'nobody', password: 'nope' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
    expect(unknown.headers.get('set-cookie')).toBeNull();
  });

  test('неизвестный логин тоже считает scrypt: время не выдаёт существование логина', async () => {
    const time = async (login: string) => {
      const t = performance.now();
      await post('/api/auth/login', { login, password: 'nope' });
      return performance.now() - t;
    };
    const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
    await time('anna');
    const known: number[] = [];
    const unknown: number[] = [];
    for (let i = 0; i < 7; i++) {
      known.push(await time('anna'));
      unknown.push(await time(`ghost-${i}`));
    }
    expect(median(unknown)).toBeGreaterThan(median(known) * 0.5);
  });

  test('успех: 204, cookie sid с нужными флагами, в БД только хеш токена, срок 12 часов', async () => {
    const res = await post('/api/auth/login', { login: 'anna', password: 'demo' });
    expect(res.status).toBe(204);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^sid=[A-Za-z0-9_-]{43,}/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    const token = setCookie.split(';')[0]?.slice(4) as string;
    const hash = createHash('sha256').update(token).digest('hex');
    const { rows } = await stack.appOwnerDb.query(
      `SELECT id, extract(epoch FROM expires_at - created_at) AS ttl FROM sessions WHERE id IN ($1, $2)`,
      [token, hash],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(hash);
    expect(Math.round(rows[0].ttl)).toBe(12 * 3600);
  });

  test('GET /api/me отдаёт id, имя и роль каждого демо-пользователя', async () => {
    const expected = {
      anna: ['Анна Белова', 'initiator'],
      boris: ['Борис Ким', 'initiator'],
      olga: ['Ольга Орлова', 'operator'],
      oleg: ['Олег Титов', 'operator'],
    } as const;
    for (const [login, [name, role]] of Object.entries(expected)) {
      const me = await (await loginAs(stack, login)).get('/api/me');
      expect(me.status).toBe(200);
      expect(me.body).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name, role });
    }
  });

  test('демо-пользователи создаются повторяемо, runtime-роль пользователей не создаёт', async () => {
    const url = stack.appOwnerDb.options.connectionString as string;
    await seedDemoUsers(url);
    await seedDemoUsers(url);
    const { rows } = await stack.appOwnerDb.query(
      `SELECT login FROM users WHERE login IN ('anna','boris','olga','oleg')`,
    );
    expect(rows).toHaveLength(4);
    await expect(
      stack.appDb.query(
        `INSERT INTO users (login, name, role, password_hash) VALUES ('x', 'x', 'operator', 'x')`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('сессии и роли', () => {
  test('нет cookie или чужая cookie: 401', async () => {
    const none = await fetch(`${stack.apiUrl}/api/me`).then(readReply);
    expect(none.status).toBe(401);
    const bogus = await fetch(`${stack.apiUrl}/api/me`, { headers: { cookie: 'sid=abc' } });
    expect(bogus.status).toBe(401);
  });

  test('чужая роль: 403, своя роль: 200', async () => {
    const anna = await loginAs(stack, 'anna', probeUrl);
    const olga = await loginAs(stack, 'olga', probeUrl);
    expect((await anna.get('/probe/operator')).status).toBe(403);
    expect((await olga.get('/probe/operator')).status).toBe(200);
    const anonymous = await fetch(`${probeUrl}/probe/operator`);
    expect(anonymous.status).toBe(401);
  });

  test('после выхода прежняя cookie даёт 401 и строка сессии удалена', async () => {
    const boris = await loginAs(stack, 'boris');
    expect((await boris.get('/api/me')).status).toBe(200);
    const out = await boris.post('/api/auth/logout');
    expect(out.status).toBe(204);
    expect((await boris.get('/api/me')).status).toBe(401);
    const token = boris.cookie.slice(4);
    const hash = createHash('sha256').update(token).digest('hex');
    const { rows } = await stack.appOwnerDb.query('SELECT 1 FROM sessions WHERE id = $1', [hash]);
    expect(rows).toHaveLength(0);
  });

  test('истёкшая сессия: 401', async () => {
    const oleg = await loginAs(stack, 'oleg');
    expect((await oleg.get('/api/me')).status).toBe(200);
    const hash = createHash('sha256').update(oleg.cookie.slice(4)).digest('hex');
    await stack.appOwnerDb.query(
      `UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [hash],
    );
    expect((await oleg.get('/api/me')).status).toBe(401);
  });

  test('маршрут без @Roles и @Public отвечает 403, даже вошедшему; @Public открыт', async () => {
    const anna: Client = await loginAs(stack, 'anna', probeUrl);
    const olga: Client = await loginAs(stack, 'olga', probeUrl);
    for (const c of [anna, olga]) {
      expect((await c.get('/probe/undecorated')).status).toBe(403);
      expect((await c.post('/probe/undecorated', {})).status).toBe(403);
    }
    expect((await fetch(`${probeUrl}/probe/undecorated`)).status).toBe(403);
    expect((await fetch(`${probeUrl}/probe/public`)).status).toBe(200);
  });
});

describe('Content-Type изменяющих запросов', () => {
  test('POST с text/plain или без типа: 415', async () => {
    const anna = await loginAs(stack, 'anna');
    const withType = (type?: string) =>
      fetch(`${stack.apiUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { cookie: anna.cookie, ...(type ? { 'content-type': type } : {}) },
        body: type ? 'x' : undefined,
      });
    expect((await withType('text/plain')).status).toBe(415);
    expect((await withType()).status).toBe(415);
    const login = await fetch(`${stack.apiUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"login":"anna","password":"demo"}',
    });
    expect(login.status).toBe(415);
    // the rejected request did not log anyone out
    expect((await anna.get('/api/me')).status).toBe(200);
  });

  test('выход без тела с application/json работает; charset допустим', async () => {
    const anna = await loginAs(stack, 'anna');
    const res = await fetch(`${stack.apiUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { cookie: anna.cookie, 'content-type': 'application/json; charset=utf-8' },
    });
    expect(res.status).toBe(204);
  });

  test('маршрут с @AllowAnyContentType принимает сырое тело, остальные нет', async () => {
    const raw = await fetch(`${probeUrl}/probe/raw`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'raw bytes',
    });
    expect(raw.status).toBe(201);
    const other = await fetch(`${probeUrl}/probe/undecorated`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'x',
    });
    expect(other.status).toBe(415);
  });
});

describe('некорректный ввод входа', () => {
  const login = (raw: string, type = 'application/json') =>
    fetch(`${stack.apiUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': type },
      body: raw,
    }).then(readReply);
  const cases: [string, string][] = [
    ['нет login', JSON.stringify({ password: 'demo' })],
    ['нет password', JSON.stringify({ login: 'anna' })],
    ['login не строка', JSON.stringify({ login: 5, password: 'demo' })],
    ['password не строка', JSON.stringify({ login: 'anna', password: { a: 1 } })],
    ['пустой login', JSON.stringify({ login: '', password: 'demo' })],
    ['пустой password', JSON.stringify({ login: 'anna', password: '' })],
    ['U+0000 в login', JSON.stringify({ login: 'an\u0000na', password: 'demo' })],
    ['U+0000 в password', JSON.stringify({ login: 'anna', password: 'de\u0000mo' })],
    ['login длиннее 128', JSON.stringify({ login: 'a'.repeat(129), password: 'demo' })],
    ['password длиннее 128', JSON.stringify({ login: 'anna', password: 'p'.repeat(129) })],
    ['пароль 100 КБ', JSON.stringify({ login: 'anna', password: 'p'.repeat(100_000) })],
    ['тело null', 'null'],
    ['тело массив', '[]'],
    ['невалидный JSON', '{"login":'],
  ];
  test.each(cases)('%s: 400 до запроса к БД и scrypt', async (_name, raw) => {
    const t = performance.now();
    const res = await login(raw);
    expect(res.status).toBe(400);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(performance.now() - t).toBeLessThan(5000);
  });
  test('граница: 128 символов допустимы и дают 401', async () => {
    const res = await login(JSON.stringify({ login: 'a'.repeat(128), password: 'p'.repeat(128) }));
    expect(res.status).toBe(401);
  });
});

describe('вход и cookie', () => {
  test('вход удаляет истёкшие строки сессий', async () => {
    const { rows } = await stack.appOwnerDb.query(`SELECT id FROM users WHERE login = 'anna'`);
    await stack.appOwnerDb.query(
      `INSERT INTO sessions (id, user_id, expires_at) VALUES ('stale-1', $1, now() - interval '1 hour'),
       ('fresh-1', $1, now() + interval '1 hour')`,
      [rows[0].id],
    );
    await loginAs(stack, 'anna');
    const left = await stack.appOwnerDb.query(
      `SELECT id FROM sessions WHERE id IN ('stale-1', 'fresh-1')`,
    );
    expect(left.rows.map((r) => r.id)).toEqual(['fresh-1']);
  });

  test.each([
    ['пустой sid', 'sid='],
    ['мусор', 'sid=%%%;;=;'],
    ['два sid', 'sid=aaa; sid=bbb'],
    ['длинный sid', `sid=${'x'.repeat(4_000)}`],
    ['sid с нулевым байтом', 'sid=a%00b'],
  ])('%s: 401, не 500', async (_n, cookie) => {
    const res = await fetch(`${stack.apiUrl}/api/me`, { headers: { cookie } });
    expect(res.status).toBe(401);
  });
});

describe('сбой базы данных', () => {
  test('ошибка БД не про доступность остаётся 500 без текста ошибки; HttpException не меняется', async () => {
    const res = await fetch(`${probeUrl}/probe/db-error`).then(readReply);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/division|zero|1\/0|22012/i);
    const http = await fetch(`${probeUrl}/probe/http-error`).then(readReply);
    expect(http.status).toBe(403);
    expect(JSON.stringify(http.body)).toContain('custom');
  });

  test('при остановленной БД /api/me и вход дают 503, после возврата та же cookie работает', async () => {
    const anna = await loginAs(stack, 'anna');
    try {
      await stack.stopDb('app');
      const me = await anna.get('/api/me');
      expect(me.status).toBe(503);
      expect(me.body).toMatchObject({ code: 'UNAVAILABLE' });
      const lg = await post('/api/auth/login', { login: 'anna', password: 'demo' });
      expect(lg.status).toBe(503);
      expect(lg.body).toMatchObject({ code: 'UNAVAILABLE' });
      expect(lg.headers.get('set-cookie')).toBeNull();
      await expect
        .poll(() => stack.apiOutput().match(/"msg":"database unavailable"/g))
        .toHaveLength(2);
    } finally {
      await stack.startDb('app');
    }
    let status = 0;
    for (let i = 0; i < 50 && status !== 200; i++) {
      status = (await anna.get('/api/me')).status;
      if (status !== 200) await new Promise((r) => setTimeout(r, 300));
    }
    expect(status).toBe(200);
  });
});

describe('X-Expected-User: запрос с экрана другого пользователя', () => {
  const rowsIn = async () =>
    (
      await stack.appOwnerDb.query(
        `SELECT (SELECT count(*)::int FROM tasks) AS tasks,
                (SELECT count(*)::int FROM operations) AS operations,
                (SELECT count(*)::int FROM outbox) AS outbox,
                (SELECT count(*)::int FROM audit_log) AS audit,
                (SELECT count(*)::int FROM sessions) AS sessions`,
      )
    ).rows[0];

  test('совпал или отсутствует: как обычно; не совпал: 409 и ничего не исполнено', async () => {
    const anna = await loginAs(stack, 'anna');
    const olga = await loginAs(stack, 'olga');
    const idOf = async (c: Client) => ((await c.get('/api/me')).body as { id: string }).id;
    const [annaId, olgaId] = [await idOf(anna), await idOf(olga)];
    const send = (client: Client, method: string, path: string, expected?: string) =>
      fetch(`${stack.apiUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          cookie: client.cookie,
          ...(expected === undefined ? {} : { 'x-expected-user': expected }),
        },
        ...(method === 'POST' ? { body: JSON.stringify(task()) } : {}),
      }).then(readReply);
    const task = () => ({
      idempotency_key: crypto.randomUUID(),
      title: 'Осмотр',
      object_code: 'OBJ-1001',
      instructions: crypto.randomUUID(),
    });

    for (const expected of [annaId, undefined]) {
      expect((await send(anna, 'GET', '/api/tasks', expected)).status).toBe(200);
      expect((await send(anna, 'POST', '/api/tasks', expected)).status).toBe(201);
    }
    const before = await rowsIn();
    for (const expected of [olgaId, 'anna', '']) {
      for (const [method, path] of [
        ['GET', '/api/tasks'],
        ['POST', '/api/tasks'],
        ['POST', '/api/auth/logout'],
      ] as const) {
        const res = await send(anna, method, path, expected);
        expect(res.status, `${method} ${path} ${expected}`).toBe(409);
        expect(res.body).toMatchObject({ code: 'SESSION_CHANGED' });
        expect(JSON.stringify(res.body)).not.toContain('items');
      }
    }
    // the changed session matters more than the role of its new owner
    expect((await send(olga, 'GET', '/api/tasks', annaId)).body).toMatchObject({
      code: 'SESSION_CHANGED',
    });
    expect(await rowsIn()).toEqual(before);
    expect((await anna.get('/api/me')).status).toBe(200);
    // without a session it is still 401
    const guest = await fetch(`${stack.apiUrl}/api/tasks`, {
      headers: { 'x-expected-user': annaId },
    });
    expect(guest.status).toBe(401);
  });
});
