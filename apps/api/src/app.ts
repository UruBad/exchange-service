import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule, WorkerModule } from './app.module.js';
import type { Config } from './config.js';
import { isEventsPath } from './exchange/events.controller.js';
import { MAX_BODY_BYTES } from './exchange/wire.js';
import { serveWebApp, useSecurityHeaders } from './http/web.js';

/** The whole HTTP process, not yet listening. A test reads its routes, so nothing is added later. */
export async function createApp({ webDir }: Pick<Config, 'webDir'>) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn'],
    bodyParser: false, // registered below: the callback is signed over raw bytes
  });
  useSecurityHeaders(app);
  app.useBodyParser('raw', {
    type: (req: { path: string }) => isEventsPath(req.path),
    limit: MAX_BODY_BYTES,
    inflate: false,
  });
  app.useBodyParser('json'); // skips a body that has been read
  app.enableShutdownHooks();
  if (webDir && existsSync(webDir)) serveWebApp(app, webDir);
  return app;
}

/** The worker process, likewise; HTTP only for health checks. */
export async function createWorkerApp() {
  const app = await NestFactory.create(WorkerModule, { logger: ['error', 'warn'] });
  app.enableShutdownHooks();
  return app;
}
