import { resolve } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';

// Everything comes from our own origin: no external scripts, styles, fonts or connections.
const CSP = [
  "default-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

type Req = { method: string; path: string };
type Res = { setHeader(name: string, value: string): void; sendFile(path: string): void };
type Next = () => void;

/** Addresses of the server, in any case, as the router matches them, and paths of files. */
const NOT_A_SCREEN = /^\/(api|health)(\/|$)|\.[^/]*$/i;

function isScreen(req: Req): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  try {
    return !NOT_A_SCREEN.test(decodeURIComponent(req.path));
  } catch {
    return false; // malformed encoding
  }
}

export function useSecurityHeaders(app: NestExpressApplication) {
  app.use(function securityHeaders(_req: Req, res: Res, next: Next) {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
}

/** Serves the built web app; an address of one of its screens gets index.html. */
export function serveWebApp(app: NestExpressApplication, dir: string) {
  app.useStaticAssets(dir);
  const index = resolve(dir, 'index.html');
  app.use(function screenOfWebApp(req: Req, res: Res, next: Next) {
    if (isScreen(req)) res.sendFile(index);
    else next();
  });
}
