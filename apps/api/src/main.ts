import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = await NestFactory.create<NestExpressApplication>(AppModule, {
  logger: ['error', 'warn'],
});
app.enableShutdownHooks();
if (config.webDir && existsSync(config.webDir)) app.useStaticAssets(config.webDir);
await app.listen(config.port, config.host);
console.log(JSON.stringify({ msg: 'api listening', port: config.port }));
