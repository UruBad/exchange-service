import 'reflect-metadata';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { isEventsPath } from './exchange/events.controller.js';
import { MAX_BODY_BYTES } from './exchange/wire.js';
import { serveWebApp, useSecurityHeaders } from './http/web.js';

const config = loadConfig();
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
if (config.webDir && existsSync(config.webDir)) serveWebApp(app, config.webDir);
await app.listen(config.port, config.host);
const { port } = app.getHttpServer().address() as AddressInfo; // PORT=0 lets the system choose
console.log(JSON.stringify({ msg: 'api listening', port }));
