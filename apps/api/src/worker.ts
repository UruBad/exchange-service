import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './app.module.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = await NestFactory.create(WorkerModule, { logger: ['error', 'warn'] });
app.enableShutdownHooks();
await app.listen(config.workerPort, config.host);
console.log(JSON.stringify({ msg: 'worker listening', port: config.workerPort }));
