import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { AuthService, COOKIE_NAME, SESSION_HOURS } from './auth.service.js';
import { type AuthUser, CurrentUser, Public, Roles } from './decorators.js';

type CookieRes = { setHeader(name: string, value: string): void };

/** Checked before any query or hash: a string of 1..128 characters without U+0000. */
const validCredential = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= 128 && !v.includes('\u0000');

const cookie = (value: string, maxAge: number) =>
  `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;

@Controller('api')
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Public()
  @Post('auth/login')
  @HttpCode(204)
  async login(@Body() body: unknown, @Res({ passthrough: true }) res: CookieRes) {
    const fields = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const { login, password } = fields as Record<string, unknown>;
    if (!validCredential(login) || !validCredential(password)) {
      throw new BadRequestException('Нужны login и password: строки от 1 до 128 символов');
    }
    const token = await this.auth.login(login, password);
    res.setHeader('Set-Cookie', cookie(token, SESSION_HOURS * 3600));
  }

  @Roles('initiator', 'operator')
  @Post('auth/logout')
  @HttpCode(204)
  async logout(@Req() req: { sessionToken?: string }, @Res({ passthrough: true }) res: CookieRes) {
    if (req.sessionToken) await this.auth.logout(req.sessionToken);
    res.setHeader('Set-Cookie', cookie('', 0));
  }

  @Roles('initiator', 'operator')
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return { id: user.id, name: user.name, role: user.role };
  }
}
