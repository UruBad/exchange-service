import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';
import { WorkerWatch } from '../apps/api/src/operator/worker-watch.js';
import { takeRunLock } from '../apps/api/src/reconcile/run-lock.js';
import { type Client, loginAs } from './support/client.js';
import { exchangeOf } from './support/exchange.js';
import { type Proc, type Stack, startStack } from './support/stack.js';

/** Far above the pauses of a live worker on a busy computer: up to 1.1 s were measured. */
const THRESHOLD = 4_500;
/** Three of them are as long as the threshold. */
const INTERVAL = 1_500;

let stack: Stack;
let anna: Client;
let olga: Client;
let worker: Proc | undefined;
const exchange = exchangeOf(() => ({ stack, client: anna }));

beforeAll(async () => {
  stack = await startStack({
    emulatorEnv: { SCHEDULES: 'on', EXECUTION_DELAY_MS: '0', CALLBACK_RETRY_BASE_MS: '50' },
    apiEnv: {
      SCHEDULES: 'on',
      WORKER_STALLED_MS: String(THRESHOLD),
      RECONCILE_INTERVAL_MS: String(INTERVAL),
    },
  });
  [anna, olga] = (await Promise.all(['anna', 'olga'].map((l) => loginAs(stack, l)))) as [
    Client,
    Client,
  ];
});
afterAll(async () => {
  await stack?.stop();
});
beforeEach(async () => {
  await stack.startEmulator();
  expect((await exchange.control('DELETE')).status).toBe(204);
  await stack.appOwnerDb.query(
    `TRUNCATE tasks, operations, outbox, delivery_attempts, inbox_events, operator_actions,
              audit_log, discrepancies, reconciliation_runs CASCADE`,
  );
  await stack.emulatorDb.query('TRUNCATE operations, executions, outgoing_events');
});
afterEach(async () => {
  await worker?.kill('SIGKILL');
  worker = undefined;
});

const sql = async (text: string, values: unknown[] = []) =>
  (await stack.appOwnerDb.query(text, values)).rows;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

describe('настоящий процесс', () => {
  const start = async (env: Record<string, string> = {}) => {
    worker = await stack.spawnWorker({
      SCHEDULES: 'on',
      WORKER_POLL_MS: '50',
      RETRY_BASE_MS: '100',
      RETRY_MAX_MS: '300',
      MAX_ATTEMPTS: '1000',
      RECONCILE_INTERVAL_MS: String(INTERVAL),
      RECONCILE_POLL_MS: '50',
      RECONCILE_RETRY_MS: '50',
      ...env,
    });
  };
  /** Both pages of the operator say the same. */
  const shown = async () => {
    const answers = await Promise.all(
      ['queue', 'metrics'].map((path) => olga.get(`/api/operator/${path}`)),
    );
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    const [queue, metrics] = answers.map(
      (a) => (a.body as { worker_stalled_since: string | null }).worker_stalled_since,
    );
    return { queue, metrics };
  };
  const QUIET = { queue: null, metrics: null };
  const runs = async () => (await sql('SELECT 1 FROM reconciliation_runs')).length;
  /** Everything the pages say in a time longer than all thresholds. */
  const watch = async (ms = 2 * THRESHOLD) => {
    const seen = new Set<string>();
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      seen.add(JSON.stringify(await shown()));
    }
    return [...seen];
  };

  test('убит: видно и когда задание ждёт, и без заданий; запущен: ушло, задание выполнено', async () => {
    await start();
    await expect.poll(runs).toBeGreaterThan(0);
    await expect.poll(shown).toEqual(QUIET);
    await worker?.kill('SIGKILL');
    const killed = Date.now();
    const { task, operation } = await exchange.create();
    await expect.poll(async () => (await shown()).queue).not.toBeNull();
    // the sends and the runs become overdue one after the other; then the older moment stays
    await sleep(THRESHOLD);
    const { queue, metrics } = await shown();
    expect(metrics).toBe(queue);
    expect(Math.abs(Date.parse(queue as string) - killed)).toBeLessThan(THRESHOLD + INTERVAL);
    expect((await exchange.view(task)).status.text).toBe('Отправляем');
    expect((await exchange.operation(operation)).delivery).toBe('pending');

    await start();
    await expect.poll(shown).toEqual(QUIET);
    await exchange.confirmed(task);
    expect(await watch()).toEqual([JSON.stringify(QUIET)]);
  });

  test.each([
    ['отвечает 503', () => exchange.turnOn('unavailable', null)],
    ['не отвечает вовсе', () => exchange.turnOn('hold_response', null, { ms: 600_000 })],
    ['не запущена', () => stack.killEmulator()],
  ])(
    'внешняя система %s, заданий много, отправитель один: предупреждения нет',
    async (_name, breakIt) => {
      await start({ WORKER_PARALLEL: '1', SEND_TIMEOUT_MS: '700' });
      await expect.poll(runs).toBeGreaterThan(0);
      await expect.poll(shown).toEqual(QUIET);
      await breakIt();
      for (let i = 0; i < 12; i++) await exchange.create();
      expect(await watch()).toEqual([JSON.stringify(QUIET)]);
      const [{ n }] = await sql('SELECT count(*)::int AS n FROM delivery_attempts');
      expect(n).toBeGreaterThan(2);
    },
  );
});

describe('что считается остановкой', () => {
  const MINUTE = 60_000;
  const config = (over: Record<string, string> = {}) =>
    loadConfig({
      DATABASE_URL: 'x',
      EMULATOR_URL: stack.emulatorUrl,
      EMULATOR_TOKEN: 'x',
      CALLBACK_SECRET: 'x',
      WORKER_STALLED_MS: String(MINUTE),
      RECONCILE_INTERVAL_MS: String(MINUTE),
      ...over,
    });
  const ago = (ms: number) => new Date(Date.now() - ms);
  const since = (startedAt = new Date(), over = {}) =>
    new WorkerWatch(stack.appDb, config(over)).stalledSince(startedAt);
  const waiting = async (due: Date, leaseUntil: Date | null = null) => {
    const { operation } = await exchange.create();
    await sql(
      `UPDATE outbox SET next_attempt_at = $2, lease_until = $3, lease_token = $4
       WHERE operation_id = $1`,
      [operation, due, leaseUntil, leaseUntil && randomUUID()],
    );
    return operation;
  };
  const attempt = (operation: string, at: Date) =>
    sql(`INSERT INTO delivery_attempts (operation_id, number, started_at) VALUES ($1, 1, $2)`, [
      operation,
      at,
    ]);
  const ran = (at: Date) =>
    sql(
      `INSERT INTO reconciliation_runs (trigger, status, boundary_at, finished_at, error)
       VALUES ('schedule', 'failed', $1, $1, 'недоступна')`,
      [at],
    );

  test('пустая новая установка: нет; никто не начал сверку за три интервала: да', async () => {
    expect(await since()).toBeNull();
    expect(await since(ago(2.9 * MINUTE))).toBeNull();
    const started = ago(3.1 * MINUTE);
    expect(await since(started)).toEqual(new Date(started.getTime() + MINUTE));
  });

  test('сверка: от начала последней, удачной или нет', async () => {
    await ran(ago(60 * MINUTE));
    const last = ago(2.9 * MINUTE);
    await ran(last);
    expect(await since(ago(60 * MINUTE))).toBeNull();
    await sql(
      `UPDATE reconciliation_runs SET boundary_at = boundary_at - interval '12 seconds',
              finished_at = finished_at - interval '12 seconds'`,
    );
    // a restart of the api does not hide it
    expect(await since()).toEqual(new Date(last.getTime() - 12_000 + MINUTE));
  });

  test('сверка шла дольше трёх интервалов и только что кончилась: нет', async () => {
    await ran(ago(10 * MINUTE));
    await sql('UPDATE reconciliation_runs SET finished_at = now()');
    expect(await since()).toBeNull();
  });

  test('сверка идёт дольше трёх интервалов: нет, пока жив её замок', async () => {
    await ran(ago(10 * MINUTE));
    const lock = await takeRunLock(stack.appDb);
    expect(lock).not.toBeNull();
    expect(await since()).toBeNull();
    await lock?.release();
    await expect.poll(() => since()).not.toBeNull();
  });

  test('отправка: ждёт дольше порога', async () => {
    const due = ago(0.9 * MINUTE);
    const operation = await waiting(due);
    expect(await since()).toBeNull();
    await sql(`UPDATE outbox SET next_attempt_at = next_attempt_at - interval '10 seconds'`);
    expect(await since()).toEqual(new Date(due.getTime() - 10_000));
    await sql(`UPDATE operations SET delivery = 'retry_wait' WHERE id = $1`, [operation]);
    expect(await since()).toEqual(new Date(due.getTime() - 10_000));
    expect(await since(ago(60 * MINUTE), { SCHEDULES: 'off' })).toBeNull();
    // the older of the two signs
    const started = ago(9 * MINUTE);
    expect(await since(started)).toEqual(new Date(started.getTime() + MINUTE));
  });

  test('повтор ещё впереди, хотя задание старое: нет', async () => {
    const operation = await waiting(new Date(Date.now() + 10 * MINUTE));
    await attempt(operation, ago(5 * MINUTE));
    expect(await since()).toBeNull();
  });

  test('живая аренда: нет; кончилась давно: да, с её конца', async () => {
    await waiting(ago(5 * MINUTE), new Date(Date.now() + 5_000));
    await waiting(ago(5 * MINUTE)); // waits for its turn
    expect(await since()).toBeNull();
    const ended = ago(1.5 * MINUTE);
    await sql('UPDATE outbox SET lease_until = $1 WHERE lease_until IS NOT NULL', [ended]);
    await sql('UPDATE outbox SET next_attempt_at = now() WHERE lease_until IS NULL');
    expect(await since()).toEqual(ended);
  });

  test('очередь длинная, но её разбирают: нет; разбирать перестали: с последней попытки', async () => {
    await waiting(ago(10 * MINUTE));
    const operation = await waiting(new Date(Date.now() + MINUTE));
    const last = ago(0.9 * MINUTE);
    await attempt(operation, last);
    expect(await since()).toBeNull();
    const before = new Date(last.getTime() - 10_000);
    await sql('UPDATE delivery_attempts SET started_at = $1', [before]);
    expect(await since()).toEqual(before);
  });
});

test('порог: по умолчанию минута, неверный не принимается', () => {
  const env = {
    DATABASE_URL: 'x',
    EMULATOR_URL: 'http://x',
    EMULATOR_TOKEN: 'x',
    CALLBACK_SECRET: 'x',
  };
  expect(loadConfig(env).workerStalledMs).toBe(60_000);
  expect(() => loadConfig({ ...env, WORKER_STALLED_MS: '0' })).toThrow('WORKER_STALLED_MS');
});
