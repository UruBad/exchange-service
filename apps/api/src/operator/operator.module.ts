import { OperatorActions } from './actions.js';
import { OperatorController } from './operator.controller.js';

/** Needs DB_POOL and CONFIG; only the HTTP process registers them. */
export const operatorProviders = [OperatorActions];
export const operatorControllers = [OperatorController];
