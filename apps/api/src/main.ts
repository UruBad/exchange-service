import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { EVENTS_PATH } from './exchange/events.controller.js';
import { MAX_BODY_BYTES } from './exchange/wire.js';

const config = loadConfig();
const app = await NestFactory.create<NestExpressApplication>(AppModule, {
  logger: ['error', 'warn'],
  bodyParser: false, // registered below: the callback is signed over raw bytes
});
app.useBodyParser('raw', {
  type: (req: { url?: string }) => req.url?.split('?')[0] === EVENTS_PATH,
  limit: MAX_BODY_BYTES,
  inflate: false,
});
app.useBodyParser('json'); // skips a body that has been read
app.enableShutdownHooks();
if (config.webDir && existsSync(config.webDir)) app.useStaticAssets(config.webDir);
await app.listen(config.port, config.host);
console.log(JSON.stringify({ msg: 'api listening', port: config.port }));
