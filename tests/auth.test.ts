import { createHash } from 'node:crypto';
import { Controller, Get, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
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
