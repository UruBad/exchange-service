import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { createWorkerApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = await createWorkerApp();
await app.listen(config.workerPort, config.host);
const { port } = app.getHttpServer().address() as AddressInfo; // WORKER_PORT=0 lets the system choose
console.log(JSON.stringify({ msg: 'worker listening', port }));
