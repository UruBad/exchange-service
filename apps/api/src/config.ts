import { POOL_SIZE } from './db/pool.js';

/** Timings and limits of sending, in milliseconds (spec section 5, target-design section 5). */
export type DeliveryConfig = {
  /** Covers the whole exchange, from the connection to the last byte of the answer. */
  sendTimeoutMs: number;
  /** How long an operation belongs to one attempt. */
  leaseMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
  /** Attempts in one cycle; the operator's "retry" starts a new cycle. */
  maxAttempts: number;
  /** Parallel senders, at most one for each connection of the pool. */
  parallel: number;
  /** Pause of a sender that found nothing to do, and of one that failed, usually for the database. */
  pollMs: number;
  errorPauseMs: number;
};

/** Timings of the reconciliation, in milliseconds (spec sections 5 and 6). */
export type ReconcileConfig = {
  /** From the start of one run to the next one of the schedule. */
  intervalMs: number;
  /** How often the worker looks for a run that an operator has asked for. */
  pollMs: number;
  /** How long an accepted operation may stay without an outcome. */
  overdueMs: number;
  /** First pause before a page is asked for again. */
  retryMs: number;
};

export type Config = {
  host: string;
  port: number;
  workerPort: number;
  databaseUrl: string;
  emulatorUrl: string;
  emulatorToken: string;
  /** Key of the signatures of callbacks. */
  callbackSecret: string;
  delivery: DeliveryConfig;
  reconcile: ReconcileConfig;
  /** How long work may be due before the operator is told that the worker has stopped. */
  workerStalledMs: number;
  /** SCHEDULES=off disables every timer; tests drive the loops explicitly. */
  schedulesEnabled: boolean;
  webDir: string | null;
};

/** Time to record the outcome after the timeout, before another attempt may start. */
const LEASE_MARGIN_MS = 5_000;

export const CONFIG = Symbol('CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const integer = (name: string, fallback: number, max = 3_600_000) => {
    const value = env[name] ? Number(env[name]) : fallback;
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new Error(`${name} must be an integer from 1 to ${max}`);
    }
    return value;
  };

  const emulatorUrl = required('EMULATOR_URL');
  if (!URL.canParse(emulatorUrl) || !/^https?:$/.test(new URL(emulatorUrl).protocol)) {
    throw new Error('EMULATOR_URL is not an HTTP URL');
  }
  const emulatorToken = required('EMULATOR_TOKEN');
  // JSON escapes a quote and a backslash, so an echoed token would not be recognised in an answer
  if (!/^[\x21-\x7e]+$/.test(emulatorToken) || /["\\]/.test(emulatorToken)) {
    throw new Error('EMULATOR_TOKEN must be printable ASCII without spaces, quotes or backslashes');
  }
  const delivery: DeliveryConfig = {
    sendTimeoutMs: integer('SEND_TIMEOUT_MS', 10_000),
    leaseMs: integer('LEASE_MS', 30_000),
    retryBaseMs: integer('RETRY_BASE_MS', 5_000),
    retryMaxMs: integer('RETRY_MAX_MS', 600_000),
    maxAttempts: integer('MAX_ATTEMPTS', 10, 1000),
    parallel: integer('WORKER_PARALLEL', POOL_SIZE, POOL_SIZE),
    pollMs: integer('WORKER_POLL_MS', 500),
    errorPauseMs: integer('DB_RETRY_PAUSE_MS', 2_000),
  };
  // Otherwise a second attempt could start while the first still waits for its answer or records it.
  // A lease shorter than 10 s is only for tests: half of it is enough there.
  const margin = Math.min(LEASE_MARGIN_MS, delivery.leaseMs / 2);
  if (delivery.sendTimeoutMs > delivery.leaseMs - margin) {
    throw new Error(`SEND_TIMEOUT_MS must be at least ${margin} ms less than LEASE_MS`);
  }
  return {
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 3100),
    workerPort: Number(env.WORKER_PORT ?? 3101),
    databaseUrl: required('DATABASE_URL'),
    emulatorUrl,
    emulatorToken,
    callbackSecret: required('CALLBACK_SECRET'),
    delivery,
    reconcile: {
      intervalMs: integer('RECONCILE_INTERVAL_MS', 300_000),
      pollMs: integer('RECONCILE_POLL_MS', 1_000),
      overdueMs: integer('RESULT_OVERDUE_MS', 600_000),
      retryMs: integer('RECONCILE_RETRY_MS', 1_000),
    },
    workerStalledMs: integer('WORKER_STALLED_MS', 60_000),
    schedulesEnabled: env.SCHEDULES !== 'off',
    webDir: env.WEB_DIR ?? null,
  };
}
