import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';

export type Role = 'initiator' | 'operator';
export type AuthUser = { id: string; login: string; name: string; role: Role };

export const ROLES_KEY = 'auth:roles';
export const PUBLIC_KEY = 'auth:public';
export const ANY_CONTENT_TYPE_KEY = 'auth:any-content-type';

/** Allows the route for the listed roles only. A route with neither @Roles nor @Public is denied. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

/** Route open without a session. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/**
 * Opts a state-changing route out of the "application/json only" rule, for routes that must
 * read raw bytes (the integration callback). Combine with @Public or @Roles as usual.
 */
export const AllowAnyContentType = () => SetMetadata(ANY_CONTENT_TYPE_KEY, true);

/** The authenticated user; set by the auth guard on routes with @Roles. */
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest<{ user?: AuthUser }>().user as AuthUser;
});
