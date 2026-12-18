import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { loginAs } from './support/client.js';
import { exchangeOf, type Mode } from './support/exchange.js';
import { type Proc, type Stack, startStack } from './support/stack.js';

let stack: Stack;
let worker: Proc;
beforeAll(async () => {
  stack = await startStack({
    emulatorEnv: { EXECUTION_DELAY_MS: '200', CALLBACK_RETRY_BASE_MS: '50' },
  });
  // the schedules of the demonstration, only faster
  worker = await stack.spawnWorker({
    SCHEDULES: 'on',
    WORKER_POLL_MS: '50',
    RETRY_BASE_MS: '200',
    MAX_ATTEMPTS: '3',
    RECONCILE_INTERVAL_MS: '1000',
    RECONCILE_RETRY_MS: '50',
    RESULT_OVERDUE_MS: '3000',
    DB_RETRY_PAUSE_MS: '200',
  });
});
afterAll(async () => {
  await worker?.kill('SIGKILL');
  await stack?.stop();
});
beforeEach(async () => {
  await stack.startApi();
  expect((await control('DELETE')).status).toBe(204);
  await stack.emulatorDb.query('TRUNCATE operations, executions, outgoing_events');
  await expect
    .poll(() =>
      sql(`TRUNCATE tasks, operations, outbox, delivery_attempts, inbox_events, operator_actions,
                    audit_log, discrepancies, reconciliation_runs CASCADE`).then(
        () => 'done',
        (err) => err.code, // the worker is never still, and a deadlock ends one of the two
      ),
    )
    .toBe('done');
});

const { control, turnOn } = exchangeOf(() => ({ stack, client: undefined as never }));
const sql = async (text: string, values: unknown[] = []) =>
  (await stack.appOwnerDb.query(text, values)).rows;
const modesOn = async () =>
  ((await control('GET')).body as Mode[]).filter((m) => m.enabled).map((m) => m.kind);

/** `npm run demo:seed` as a person starts it, but for the addresses. */
function startSeed(env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['scripts/demo-seed.ts'], {
    env: {
      ...process.env,
      DEMO_APP_URL: stack.apiUrl,
      DEMO_EMULATOR_URL: stack.emulatorUrl,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      output += chunk;
    });
  }
  const ended = once(child, 'close').then(([code]) => ({ code: code as number | null, output }));
  return { ended, kill: (signal: NodeJS.Signals) => child.kill(signal) };
}
const seed = async (env?: Record<string, string>) => {
  const result = await startSeed(env).ended;
  expect(result, result.output).toMatchObject({ code: 0 });
  return result.output;
};

/** The example by its state: how the state shows in what the application has recorded. */
const EXAMPLES: Record<string, string> = {
  выполнено: `o.execution = 'succeeded' AND o.delivery = 'accepted'`,
  'не выполнено': `o.execution = 'failed'`,
  отклонено: `o.delivery = 'rejected'`,
  'снято с контроля': `o.control = 'released' AND o.released_reason IS NOT NULL`,
  'нужна помощь': `o.delivery = 'needs_help' AND o.control = 'active'`,
  'результат задерживается': `o.execution = 'running' AND EXISTS (SELECT FROM discrepancies d
     WHERE d.operation_id = o.id AND d.kind = 'result_overdue' AND d.status = 'open')`,
  'ждёт повтора': `EXISTS (SELECT FROM audit_log l
     WHERE l.operation_id = o.id AND l.after ->> 'delivery' = 'retry_wait')
     AND o.delivery <> 'needs_help'`,
  противоречие: `EXISTS (SELECT FROM discrepancies d
     WHERE d.operation_id = o.id AND d.kind = 'contradiction' AND d.status = 'open')`,
  исправление: 't.corrects_task_id IS NOT NULL',
};
const missing = async () => {
  const absent: string[] = [];
  for (const [state, condition] of Object.entries(EXAMPLES)) {
    const found = await sql(
      `SELECT 1 FROM operations o JOIN tasks t ON t.id = o.task_id WHERE ${condition}`,
    );
    if (found.length === 0) absent.push(state);
  }
  const held = await sql(`SELECT 1 FROM inbox_events
     WHERE disposition = 'quarantined' AND closed_at IS NULL`);
  return held.length === 0 ? [...absent, 'неразобранное сообщение'] : absent;
};
/** Everything of the set that a repeated run could double, when nothing moves any more. */
const theSet = async () => {
  const moving = () =>
    sql(`SELECT o.id FROM operations o WHERE o.delivery IN ('pending', 'retry_wait')
           OR (o.execution IN ('unconfirmed', 'running') AND o.delivery = 'accepted'
               AND NOT EXISTS (SELECT FROM discrepancies d WHERE d.operation_id = o.id))`);
  await expect.poll(moving, { timeout: 20_000 }).toEqual([]);
  return {
    tasks: await sql(`SELECT t.id, t.title, o.delivery, o.execution, o.control, o.row_version
                      FROM tasks t JOIN operations o ON o.task_id = t.id ORDER BY t.id`),
    discrepancies: await sql('SELECT id, kind, status FROM discrepancies ORDER BY id'),
    messages: await sql(`SELECT id FROM inbox_events WHERE disposition = 'quarantined'`),
    actions: await sql('SELECT id FROM operator_actions ORDER BY id'),
  };
};

describe('npm run demo:seed', () => {
  test('дважды подряд один набор: по примеру каждого состояния', async () => {
    await turnOn('drop_event', null); // left over from a demonstration
    const output = await seed();
    expect(await modesOn()).toEqual([]);
    const accepted = await sql(`SELECT 1 FROM operations o WHERE o.delivery = 'accepted'
      AND o.execution = 'running' AND NOT EXISTS (
        SELECT FROM discrepancies d WHERE d.operation_id = o.id)`);
    expect(accepted, 'принято').toHaveLength(1);
    expect(await missing()).toEqual([]);

    const first = await theSet();
    expect(first.tasks).toHaveLength(11);
    expect(first.messages).toHaveLength(1);
    expect(first.actions).toHaveLength(1);
    const { rows: repeated } = await stack.emulatorDb.query(
      'SELECT reference FROM executions GROUP BY reference HAVING count(*) > 1',
    );
    expect(repeated).toEqual([]);
    for (const word of [...Object.keys(EXAMPLES), 'принято', 'anna', 'olga', 'demo']) {
      expect(output.toLowerCase()).toContain(word);
    }
    for (const { id } of first.tasks) expect(output).toContain(`${stack.apiUrl}/tasks/${id}`);

    await seed();
    expect(await theSet()).toEqual(first);
    expect(await modesOn()).toEqual([]);
    expect(await missing()).toEqual([]);
  });

  test('прерван или сломался на полпути: сбои выключены, повтор доводит до конца', async () => {
    const created = (n: number) =>
      expect
        .poll(async () => (await sql('SELECT 1 FROM tasks')).length, { interval: 5 })
        .toBeGreaterThanOrEqual(n);

    // in the window between the order and what the failure mode does to it
    const stopped = startSeed();
    await created(1);
    stopped.kill('SIGINT');
    expect((await stopped.ended).code).toBe(130);
    expect(await modesOn()).toEqual([]);

    const broken = startSeed();
    await expect.poll(modesOn, { interval: 20 }).toContain('unavailable');
    await stack.killApi();
    const { code, output } = await broken.ended;
    expect(code).toBe(1);
    expect(output).toMatch(/Не получилось/);
    expect(await modesOn()).toEqual([]);
    await stack.startApi();

    const killed = startSeed();
    await expect.poll(modesOn, { interval: 20 }).toContain('unavailable');
    killed.kill('SIGKILL'); // nobody is left to turn the failures off
    await killed.ended;

    await seed();
    expect(await modesOn()).toEqual([]);
    expect(await missing()).toEqual([]);
    const first = await theSet();
    await seed();
    expect(await theSet()).toEqual(first);
  });

  test.each([
    ['DEMO_APP_URL', 'http://example.com:3100'],
    ['DEMO_APP_URL', 'http://127.0.0.1.example.com'],
    ['DEMO_EMULATOR_URL', 'http://localhost@example.com'],
    ['DEMO_EMULATOR_URL', 'http://192.168.0.5:3200'],
    ['DEMO_EMULATOR_URL', 'file:///etc/hosts'],
    ['DEMO_APP_URL', 'не адрес'],
  ])('%s=%s: отказ, ничего не сделано', async (name, address) => {
    await turnOn('drop_event', 3);
    const { code, output } = await startSeed({ [name]: address }).ended;
    expect(code).toBe(2);
    expect(output).toContain('только со стендом на этом компьютере');
    expect(await sql('SELECT 1 FROM tasks')).toEqual([]);
    expect(await modesOn()).toEqual(['drop_event']);
  });

  test('стенд не запущен: сказано, что сделать', async () => {
    const { code, output } = await startSeed({ DEMO_APP_URL: 'http://127.0.0.1:9' }).ended;
    expect(code).toBe(1);
    expect(output).toContain('docker compose up --build --wait');
  });

  test('оператор видит в очереди то, что обещано', async () => {
    await seed();
    const olga = await loginAs(stack, 'olga');
    const { items } = (await olga.get('/api/operator/queue')).body as {
      items: { type: string; reason: string }[];
    };
    expect(items.filter((i) => i.type === 'operation')).toHaveLength(1);
    expect(items.filter((i) => i.type === 'inbox')).toHaveLength(1);
    expect(items.filter((i) => i.type === 'discrepancy').length).toBeGreaterThanOrEqual(2);
  });
});
