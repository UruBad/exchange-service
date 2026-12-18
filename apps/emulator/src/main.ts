import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { bearerAuth } from './auth.js';
import { loadConfig } from './config.js';
import { FailureModes, unavailable } from './failure-modes.js';
import { OperationsService } from './operations.js';

const config = loadConfig();
const app = await NestFactory.create<NestExpressApplication>(AppModule, {
  logger: ['error', 'warn'],
  bodyParser: false, // registered below, after authentication
});
app.enableShutdownHooks();
app.use('/operations', unavailable(app.get(FailureModes)));
app.use('/operations', bearerAuth(config.token));
app.useBodyParser('json');
const operations = app.get(OperationsService);
app.use(
  '/operations',
  unavailable(app.get(FailureModes), (req) => operations.titleOf(req)),
);
await app.listen(config.port, config.host);
const { port } = app.getHttpServer().address() as AddressInfo; // PORT=0 lets the system choose
console.log(JSON.stringify({ msg: 'emulator listening', port }));
