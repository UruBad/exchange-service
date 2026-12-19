import { OperatorActions } from './actions.js';
import { OperatorController } from './operator.controller.js';
import { WorkerWatch } from './worker-watch.js';

/** Needs DB_POOL and CONFIG; only the HTTP process registers them. */
export const operatorProviders = [OperatorActions, WorkerWatch];
export const operatorControllers = [OperatorController];
