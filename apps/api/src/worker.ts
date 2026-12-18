import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './app.module.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = await NestFactory.create(WorkerModule, { logger: ['error', 'warn'] });
app.enableShutdownHooks();
await app.listen(config.workerPort, config.host);
const { port } = app.getHttpServer().address() as AddressInfo; // WORKER_PORT=0 lets the system choose
console.log(JSON.stringify({ msg: 'worker listening', port }));
