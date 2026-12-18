import { TasksController } from './tasks.controller.js';
import { TasksService } from './tasks.service.js';

/** Needs DB_POOL; only the HTTP process registers them. */
export const taskProviders = [TasksService];
export const taskControllers = [TasksController];
