import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller.js';
import { AuthGuard, ContentTypeGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';

/** Global guards, in order: Content-Type first, then session and role. Needs DB_POOL. */
export const authProviders = [
  AuthService,
  { provide: APP_GUARD, useClass: ContentTypeGuard },
  { provide: APP_GUARD, useClass: AuthGuard },
];

/** Login, logout and /api/me; only the HTTP process registers them. */
export const authControllers = [AuthController];
