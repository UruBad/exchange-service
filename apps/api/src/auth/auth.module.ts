import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ErrorFilter } from '../http/error.filter.js';
import { AuthController } from './auth.controller.js';
import { AuthGuard, ContentTypeGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';

/** Global guards, in order: Content-Type first, then session and role. Needs DB_POOL. */
export const authProviders = [
  AuthService,
  { provide: APP_GUARD, useClass: ContentTypeGuard },
  { provide: APP_GUARD, useClass: AuthGuard },
  // Lives here so every module that registers the guards also gets the same error mapping.
  { provide: APP_FILTER, useClass: ErrorFilter },
];

/** Login, logout and /api/me; only the HTTP process registers them. */
export const authControllers = [AuthController];
