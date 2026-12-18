import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Pool } from 'pg';
import { DB_POOL } from '../db/health.js';
import type { AuthUser } from './decorators.js';
import { dummyHash, verifyPassword } from './password.js';

export const SESSION_HOURS = 12;
export const COOKIE_NAME = 'sid';

/** The database stores only this hash, never the token the browser holds. */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

@Injectable()
export class AuthService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  /** Same error and same scrypt work for an unknown login and a wrong password. */
  async login(login: string, password: string): Promise<string> {
    const { rows } = await this.pool.query<{ id: string; password_hash: string }>(
      'SELECT id, password_hash FROM users WHERE login = $1',
      [login],
    );
    const user = rows[0];
    const ok = await verifyPassword(password, user?.password_hash ?? (await dummyHash()));
    if (!user || !ok) throw new UnauthorizedException('Неверный логин или пароль');
    await this.pool.query('DELETE FROM sessions WHERE expires_at <= now()');
    const token = randomBytes(32).toString('base64url');
    await this.pool.query(
      `INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))`,
      [hashToken(token), user.id, SESSION_HOURS],
    );
    return token;
  }

  async logout(token: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE id = $1', [hashToken(token)]);
  }

  async userForToken(token: string): Promise<AuthUser | null> {
    const { rows } = await this.pool.query<AuthUser>(
      `SELECT u.id, u.login, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = $1 AND s.expires_at > now()`,
      [hashToken(token)],
    );
    return rows[0] ?? null;
  }
}
