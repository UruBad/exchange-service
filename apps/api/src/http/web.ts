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

export function useContentSecurityPolicy(app: NestExpressApplication) {
  app.use((_req: Req, res: Res, next: Next) => {
    res.setHeader('Content-Security-Policy', CSP);
    next();
  });
}

/** Serves the built web app; an address of one of its screens gets index.html. */
export function serveWebApp(app: NestExpressApplication, dir: string) {
  app.useStaticAssets(dir);
  const index = resolve(dir, 'index.html');
  app.use((req: Req, res: Res, next: Next) => {
    const isScreen = /^(GET|HEAD)$/.test(req.method) && !NOT_A_SCREEN.test(req.path);
    if (isScreen) res.sendFile(index);
    else next();
  });
}
