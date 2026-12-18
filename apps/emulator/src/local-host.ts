import { type CanActivate, type ExecutionContext, ForbiddenException } from '@nestjs/common';

/** This computer, and the name of the service inside Compose. */
const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\]|emulator)(:\d+)?$/i;

/**
 * There is no login here, so the name in the address matters: a foreign one may be made to lead to
 * 127.0.0.1, and its page could then read and switch everything as its own.
 */
export class LocalHost implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const { headers } = ctx.switchToHttp().getRequest<{ headers: { host?: string } }>();
    if (LOCAL.test(headers.host ?? '')) return true;
    throw new ForbiddenException({
      code: 'FOREIGN_HOST',
      message: 'Панель эмулятора открывается только по адресу этого компьютера',
    });
  }
}
