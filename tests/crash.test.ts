import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { type Client, loginAs } from './support/client.js';
import { exchangeOf, HOUR, type Ids } from './support/exchange.js';
import { applicationIsBlocked } from './support/locks.js';
import { startProxy, type TcpProxy } from './support/proxy.js';
import { type Proc, type Stack, startStack } from './support/stack.js';

let stack: Stack;
/** Between the worker and the emulator. */
let proxy: TcpProxy;
let anna: Client;
let workers: Proc[] = [];

const FAST = { EXECUTION_DELAY_MS: '0', CALLBACK_RETRY_BASE_MS: '50' };

beforeAll(async () => {
  stack = await startStack({ emulatorEnv: FAST });
  proxy = await startProxy(stack.emulatorUrl);
  anna = await loginAs(stack, 'anna');
});
afterAll(async () => {
  await proxy?.close();
  await stack?.stop();
});
beforeEach(async () => {
  await stack.appOwnerDb.query('DELETE FROM outbox'); // a worker must not find older operations
  expect((await control('DELETE')).status).toBe(204);
});
afterEach(async () => {
  await Promise.all(workers.map((w) => w.kill('SIGKILL')));
  workers = [];
  proxy.release();
});

const { create, operation, queue, attempts, view, confirmed, inbox, outgoing, ...emulator } =
  exchangeOf(() => ({ stack, client: anna }));
const { control, turnOn, withholdEvents, releaseEvents, executions, received } = emulator;

/** A real process with its loop on. The lease is short: a dead worker's operation returns in 6 s. */
async function startWorker(env: Record<string, string> = {}) {
  const worker = await stack.spawnWorker({
    SCHEDULES: 'on',
    EMULATOR_URL: proxy.url,
    WORKER_POLL_MS: '50',
    DB_RETRY_PAUSE_MS: '200',
    SEND_TIMEOUT_MS: '3000',
    LEASE_MS: '6000',
    RETRY_BASE_MS: '100',
    RETRY_MAX_MS: '500',
    MAX_ATTEMPTS: '100',
    ...env,
  });
  workers.push(worker);
  return worker;
}

/** The application has sent once and cannot know what came of it. */
async function expectInFlight(id: string) {
  expect(await attempts(id)).toMatchObject([
    { number: 1, outcome: 'in_flight', finished_at: null },
  ]);
  expect(await queue(id)).toMatchObject({ attempts_in_cycle: 1 });
  expect(await operation(id)).toMatchObject({
    delivery: 'pending',
    execution: 'unconfirmed',
    external_version: 0,
  });
  expect(await inbox(id)).toEqual([]);
}

const outcomes = async (ids: Ids) => (await attempts(ids.operation)).map((a) => a.outcome);

const newTask = () => ({
  idempotency_key: randomUUID(),
  title: 'Осмотр узла',
  object_code: 'OBJ-1001',
  instructions: 'Проверить давление',
  confirm_similar: true,
});

const executedOnce = async ({ task, operation: id }: Ids, posts: number) => {
  expect(await received(task)).toMatchObject([
    { operation_id: id, status: 'succeeded', post_count: posts },
  ]);
  expect(await executions(task), 'исполнения по reference').toMatchObject([{ operation_id: id }]);
};

describe('T-11: SIGKILL worker', () => {
  test('T-11a: до отправки: запрос не дошёл, новый worker отправляет, одно исполнение', async () => {
    const ids = await create();
    proxy.holdBeforeForward();
    const worker = await startWorker();
    await proxy.waitHeld();
    await worker.kill('SIGKILL');
    await expect.poll(() => proxy.held()).toBe(0); // the request died with its sender
    proxy.release();

    await expectInFlight(ids.operation);
    expect(await received(ids.task)).toEqual([]);

    await startWorker();
    await confirmed(ids.task);
    await expect.poll(() => outcomes(ids)).toEqual(['abandoned', 'delivered']);
    await executedOnce(ids, 1);
  });

  test('T-11b: после исполнения, до ответа: повтор с тем же ID, одно исполнение', async () => {
    const ids = await create();
    await withholdEvents();
    proxy.holdResponse();
    const worker = await startWorker();
    await proxy.waitHeld();
    await expect.poll(async () => (await executions(ids.task)).length, { interval: 20 }).toBe(1);
    await worker.kill('SIGKILL');
    await expect.poll(() => proxy.held()).toBe(0);
    proxy.release();

    await expectInFlight(ids.operation);
    await executedOnce(ids, 1);

    await startWorker();
    await expect.poll(() => outcomes(ids)).toEqual(['abandoned', 'delivered']);
    await executedOnce(ids, 2);
    expect((await view(ids.task)).status.text).toBe('Выполнено');
    expect(await inbox(ids.operation)).toEqual([]); // only the second answer could bring the outcome
  });
});

test('SIGKILL worker, итог принёс обратный вызов: новый worker помечает попытку прерванной', async () => {
  const ids = await create();
  proxy.holdResponse();
  const worker = await startWorker();
  await proxy.waitHeld();
  await worker.kill('SIGKILL');
  await confirmed(ids.task);
  proxy.release();
  expect(await queue(ids.operation)).toBeUndefined();
  expect(await outcomes(ids)).toEqual(['in_flight']);
  const before = await operation(ids.operation);

  await startWorker();
  await expect.poll(() => outcomes(ids)).toEqual(['abandoned']);
  expect(await operation(ids.operation)).toEqual(before);
  await executedOnce(ids, 1);
});

test('T-18b: SIGKILL эмулятора после исполнения, до ответа: то же, одно исполнение', async () => {
  const ids = await create();
  await withholdEvents();
  await turnOn('lose_response_after_execution', 1); // executes and commits before the answer
  await turnOn('hold_response', 1, { ms: HOUR }); // and then keeps the caller waiting
  await startWorker();
  const held = async () =>
    (
      await stack.emulatorDb.query(
        `SELECT remaining FROM failure_modes WHERE kind = 'hold_response'`,
      )
    ).rows[0].remaining;
  await expect.poll(held, { interval: 20 }).toBe(0);
  await stack.killEmulator();
  try {
    const { rows } = await stack.emulatorDb.query(
      `SELECT status, post_count, (SELECT count(*)::int FROM executions WHERE reference = $2) AS executed
       FROM operations WHERE operation_id = $1`,
      [ids.operation, ids.task],
    );
    expect(rows).toEqual([{ status: 'succeeded', post_count: 1, executed: 1 }]);
    expect(await operation(ids.operation)).toMatchObject({
      execution: 'unconfirmed',
      external_version: 0,
    });
    expect(await inbox(ids.operation)).toEqual([]);
  } finally {
    await stack.startEmulator();
  }

  await expect.poll(() => outcomes(ids)).toContain('delivered');
  await executedOnce(ids, 2);
  expect((await view(ids.task)).status.text).toBe('Выполнено');
  const all = await attempts(ids.operation);
  // the connection broke; a timeout would mean that the kill had come too late
  expect(all[0]).toMatchObject({ outcome: 'transient_error', code: 'UND_ERR_SOCKET' });
  expect(all.at(-1)).toMatchObject({ outcome: 'delivered', code: '200' });
  expect(await inbox(ids.operation)).toEqual([]);
});

describe('SIGKILL api', () => {
  afterEach(() => stack.startApi());

  /** The task is there with all its parts and has not been sent yet. */
  async function createdWhole(task: string): Promise<Ids> {
    const { rows } = await stack.appOwnerDb.query(
      `SELECT o.id, o.delivery, b.attempts_in_cycle,
              (SELECT array_agg(action) FROM audit_log l WHERE l.operation_id = o.id) AS history
       FROM tasks t LEFT JOIN operations o ON o.task_id = t.id
       LEFT JOIN outbox b ON b.operation_id = o.id WHERE t.id = $1`,
      [task],
    );
    expect(rows).toEqual([
      {
        id: expect.any(String),
        delivery: 'pending',
        attempts_in_cycle: 0,
        history: ['task_created'],
      },
    ]);
    return { task, operation: rows[0].id };
  }

  test('сразу после 201: задание на месте целиком и исполнено один раз', async () => {
    const { pid } = stack.apiProcess();
    const reply = await anna.post('/api/tasks', newTask());
    await stack.killApi(); // nothing in between: a late write must not get the time to finish
    expect(stack.apiProcess().alive).toBe(false);
    expect(reply.status).toBe(201);
    const ids = await createdWhole((reply.body as { id: string }).id);

    await stack.startApi();
    expect(stack.apiProcess().pid).not.toBe(pid);
    expect((await view(ids.task)).status.text).toBe('Отправляем');
    await startWorker();
    await confirmed(ids.task);
    await executedOnce(ids, 1);
  });

  test('до фиксации: ответа 201 нет, повтор с тем же ключом даёт одно задание', async () => {
    const LOCK = 9001;
    const input = newTask();
    // the commit of anything that has put a row into the queue waits for the lock of the test
    await stack.appOwnerDb.query(`
      CREATE FUNCTION slow_commit() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${LOCK}); RETURN NULL; END $$;
      CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON outbox
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_commit()`);
    const tx = await stack.appOwnerDb.connect();
    try {
      await tx.query('SELECT pg_advisory_lock($1)', [LOCK]);
      const reply = anna.post('/api/tasks', input).then(
        (r) => r.status,
        () => 'connection lost',
      );
      await applicationIsBlocked(stack.appOwnerDb);
      expect(await Promise.race([reply, sleep(500, 'no answer yet')])).toBe('no answer yet');
      await stack.killApi();
      expect(await reply).toBe('connection lost');
    } finally {
      await tx.query('SELECT pg_advisory_unlock_all()');
      tx.release();
      await stack.appOwnerDb.query('DROP FUNCTION slow_commit CASCADE');
    }

    await stack.startApi();
    // 200 if the commit went through without the process that asked for it
    const again = await anna.post('/api/tasks', input);
    expect([200, 201]).toContain(again.status);
    const ids = await createdWhole((again.body as { id: string }).id);
    const { rows } = await stack.appOwnerDb.query(
      'SELECT id FROM tasks WHERE idempotency_key = $1',
      [input.idempotency_key],
    );
    expect(rows).toEqual([{ id: ids.task }]);
    await startWorker();
    await confirmed(ids.task);
    await executedOnce(ids, 1);
  });

  /** Accepted by the emulator and executed, but the application has not heard about it yet. */
  async function acceptedAndExecuted() {
    const ids = await create();
    await withholdEvents();
    const worker = await startWorker();
    await expect.poll(async () => (await operation(ids.operation)).delivery).toBe('accepted');
    await expect.poll(async () => (await executions(ids.task)).length).toBe(1);
    await worker.kill('SIGKILL');
    expect(await inbox(ids.operation)).toEqual([]);
    return ids;
  }
  const result = async (id: string) => (await outgoing(id)).find((e) => e.version === 3);

  test('событие получено, но не записано: повтор эмулятора применён один раз', async () => {
    const ids = await acceptedAndExecuted();
    const tx = await stack.appOwnerDb.connect();
    try {
      await tx.query('BEGIN');
      await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE', [ids.operation]);
      await releaseEvents(ids.operation);
      await applicationIsBlocked(stack.appOwnerDb); // the api has the event and waits for the row
      await stack.killApi();
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
    }
    expect(await inbox(ids.operation)).toEqual([]);
    expect(await operation(ids.operation)).toMatchObject({ execution: 'unconfirmed' });
    expect(await result(ids.operation)).toMatchObject({ status: 'pending' });

    await stack.startApi();
    await confirmed(ids.task);
    await expect.poll(async () => (await inbox(ids.operation)).length).toBe(2);
    const events = await inbox(ids.operation);
    expect(events.map((e) => e.disposition)).toEqual(['applied', 'stale']);
    const sent = await result(ids.operation);
    expect(sent.attempts).toBeGreaterThanOrEqual(2);
    expect(events[0].event_id).toBe(sent.id);
    await executedOnce(ids, 1);
  });

  test('событие записано, ответ не ушёл: повтор эмулятора ничего не меняет', async () => {
    const callbacks = await startProxy(stack.apiUrl);
    try {
      await stack.killEmulator();
      await stack.startEmulator({ CALLBACK_URL: `${callbacks.url}/api/integration/events` });
      const ids = await acceptedAndExecuted();
      callbacks.holdResponse();
      await releaseEvents(ids.operation);
      await callbacks.waitHeld();
      await stack.killApi();
      await expect.poll(() => callbacks.held()).toBe(0);
      callbacks.release();
      expect((await inbox(ids.operation)).map((e) => e.disposition)).toEqual(['applied']);
      expect(await result(ids.operation)).toMatchObject({ status: 'pending' });
      const before = await operation(ids.operation);
      expect(before).toMatchObject({ execution: 'succeeded', external_version: 3 });

      await stack.startApi();
      await expect
        .poll(async () => (await outgoing(ids.operation)).map((e) => e.status))
        .toEqual(['delivered', 'delivered']);
      const events = await inbox(ids.operation);
      expect(events.map((e) => e.disposition)).toEqual(['applied', 'duplicate', 'stale']);
      expect(events[1].event_id).toBe(events[0].event_id);
      expect(await operation(ids.operation)).toEqual(before);
      expect((await view(ids.task)).status.text).toBe('Выполнено');
      await executedOnce(ids, 1);
    } finally {
      try {
        await stack.killEmulator();
        await stack.startEmulator();
      } finally {
        await callbacks.close();
      }
    }
  });
});

test('БД приложения пропала во время отправки: 503, затем работа теми же процессами', async () => {
  const TASKS = 60;
  const SENDERS = 4;
  const ids = await Promise.all(Array.from({ length: TASKS }, () => create()));
  await turnOn('hold_response', null, { ms: 300 }); // every sender is in the middle of an exchange
  const worker = await startWorker({ WORKER_PARALLEL: String(SENDERS) });
  const apiPid = stack.apiProcess().pid;
  const emulatorPid = stack.emulatorProcess().pid;
  const operations = ids.map((i) => i.operation);
  const count = async (condition: string) =>
    (
      await stack.appOwnerDb.query(
        `SELECT count(*)::int AS n FROM operations o WHERE id = ANY($1) AND ${condition}`,
        [operations],
      )
    ).rows[0].n as number;
  const succeeded = () => count(`execution = 'succeeded'`);
  const interrupted = `EXISTS (SELECT FROM delivery_attempts a WHERE a.operation_id = o.id
                               AND a.outcome IN ('in_flight', 'abandoned'))`;
  await expect.poll(succeeded, { timeout: 20_000 }).toBeGreaterThanOrEqual(5);

  const input = newTask();
  const tx = await stack.appOwnerDb.connect();
  tx.on('error', () => {}); // this connection is lost on purpose as well
  let before = 0;
  try {
    // Sent, not yet answered and not yet confirmed: the answer and the callback are to come, and
    // both the worker and the api will be inside a transaction, waiting for this row.
    const lockOneInFlight = async () => {
      await tx.query('ROLLBACK');
      await tx.query('BEGIN');
      const { rows } = await tx.query(
        `SELECT id FROM operations o WHERE id = ANY($1) AND delivery = 'pending'
           AND EXISTS (SELECT FROM delivery_attempts a
                       WHERE a.operation_id = o.id AND a.outcome = 'in_flight')
         LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [operations],
      );
      return rows.length;
    };
    await expect.poll(lockOneInFlight, { interval: 20 }).toBe(1);
    await applicationIsBlocked(stack.appOwnerDb, 2);
    before = await succeeded();
    await stack.stopDb('app');
    expect((await anna.get('/api/tasks')).status).toBe(503);
    expect((await anna.post('/api/tasks', input)).status).toBe(503);
    for (const url of [stack.apiUrl, stack.workerUrl]) {
      expect((await fetch(`${url}/health/ready`)).status).toBe(503);
      expect((await fetch(`${url}/health/live`)).status).toBe(200);
    }
    // Until every sender has met the outage: one that gave up would have failed only once, so with
    // this many failures none could have slept through it and finished the work for the others.
    const failures = () => worker.output().match(/"msg":"delivery step failed"/g)?.length;
    await expect.poll(failures).toBeGreaterThanOrEqual(SENDERS);
  } finally {
    tx.release(true);
    await stack.startDb('app');
  }
  expect(before).toBeLessThan(TASKS);

  await expect.poll(async () => (await anna.get('/api/tasks')).status).toBe(200);
  const again = await anna.post('/api/tasks', input); // the same key: the form was not lost
  expect(again.status).toBe(201);
  const late = (again.body as { id: string }).id;
  await confirmed(late);
  await expect.poll(succeeded, { timeout: 60_000, interval: 200 }).toBe(TASKS);

  expect(worker.alive()).toBe(true);
  expect(stack.apiProcess()).toMatchObject({ pid: apiPid, alive: true });
  expect(stack.emulatorProcess()).toMatchObject({ pid: emulatorPid, alive: true });
  // After a clean stop nothing is in flight, so only the outage can have left an attempt without
  // its outcome: it did strike while deliveries were running.
  await worker.kill('SIGTERM');
  expect(await count(interrupted)).toBeGreaterThanOrEqual(1);

  // nothing more can be sent, and the emulator has executed everything it was sent
  const references = [late, ...ids.map((i) => i.task)].sort();
  const ours = (all: string[]) => all.filter((r) => references.includes(r));
  const record = await emulator.emulatorRecord();
  expect(ours(record.operations), 'операции по reference').toEqual(references);
  expect(ours(record.executions), 'исполнения по reference').toEqual(references);
});
