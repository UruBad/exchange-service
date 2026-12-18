import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { bearerAuth } from './auth.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = await NestFactory.create<NestExpressApplication>(AppModule, {
  logger: ['error', 'warn'],
  bodyParser: false, // registered below, after authentication
});
app.enableShutdownHooks();
app.use('/operations', bearerAuth(config.token));
app.useBodyParser('json');
await app.listen(config.port, config.host);
console.log(JSON.stringify({ msg: 'emulator listening', port: config.port }));
