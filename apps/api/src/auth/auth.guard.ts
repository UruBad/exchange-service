import {
  type CanActivate,
  ConflictException,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService, COOKIE_NAME } from './auth.service.js';
import {
  ANY_CONTENT_TYPE_KEY,
  type AuthUser,
  PUBLIC_KEY,
  ROLES_KEY,
  type Role,
} from './decorators.js';

type Req = {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  user?: AuthUser;
  sessionToken?: string;
};

/** The user whose name is on the screen that sends the request. Optional. */
export const EXPECTED_USER_HEADER = 'x-expected-user';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function readCookie(header: string | string[] | undefined, name: string): string | null {
  const raw = Array.isArray(header) ? header.join(';') : (header ?? '');
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

/** Every state-changing request must say it is JSON, unless the route opts out. */
@Injectable()
export class ContentTypeGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (ctx.getType() !== 'http') return true;
    const req = ctx.switchToHttp().getRequest<Req>();
    if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
    if (
      this.reflector.getAllAndOverride<boolean>(ANY_CONTENT_TYPE_KEY, [
        ctx.getHandler(),
        ctx.getClass(),
      ])
    )
      return true;
    const type = String(req.headers['content-type'] ?? '')
      .split(';')[0]
      ?.trim()
      .toLowerCase();
    if (type !== 'application/json') {
      throw new UnsupportedMediaTypeException('Ожидается Content-Type: application/json');
    }
    return true;
  }
}

/** Deny by default: a route with neither @Public nor @Roles answers 403. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return false;
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, targets);
    if (!roles || roles.length === 0) throw new ForbiddenException('Маршрут закрыт');

    const req = ctx.switchToHttp().getRequest<Req>();
    const token = readCookie(req.headers.cookie, COOKIE_NAME);
    const user = token ? await this.auth.userForToken(token) : null;
    if (!token || !user) throw new UnauthorizedException('Нужно войти');
    // The browser has one session cookie for all tabs. This guards against confusion, not attack.
    const expected = req.headers[EXPECTED_USER_HEADER];
    if (expected !== undefined && expected !== user.id) {
      throw new ConflictException({
        code: 'SESSION_CHANGED',
        message: 'В этом браузере вошёл другой пользователь',
      });
    }
    if (!roles.includes(user.role)) throw new ForbiddenException('Недостаточно прав');
    req.user = user;
    req.sessionToken = token;
    return true;
  }
}
