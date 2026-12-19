import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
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
  return { ended, output: () => output, kill: (signal: NodeJS.Signals) => child.kill(signal) };
}
/** The key of an example never changes: a set made by one version is found by the next. */
const keyOf = (state: string, number = 1) =>
  createHash('sha256')
    .update(`demo-seed/${state}/${number}`)
    .digest('hex')
    .slice(0, 32)
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

/** Another person who works in the same stand all the time, with tasks of the same kind. */
async function startNeighbour() {
  const boris = await loginAs(stack, 'boris');
  const tasks: string[] = [];
  let working = true;
  const work = (async () => {
    while (working) {
      // the application may be down: one of the tests kills it
      const reply = await boris
        .post('/api/tasks', {
          title: `Работа соседа ${tasks.length}`,
          object_code: `OBJ-100${1 + (tasks.length % 9)}`,
          instructions: 'Обычная работа',
          idempotency_key: randomUUID(),
          confirm_similar: true,
        })
        .catch(() => null);
      if (reply?.status === 201) tasks.push((reply.body as { id: string }).id);
      await sleep(120);
    }
  })();
  return {
    tasks,
    async stop() {
      working = false;
      await work;
    },
    /** Every task was sent once, accepted, executed in the usual time and reported. */
    async noticedNothing() {
      expect(tasks.length).toBeGreaterThan(20);
      const unlike = (condition: string) =>
        sql(
          `SELECT t.title, o.delivery, o.execution FROM tasks t JOIN operations o ON o.task_id = t.id
           WHERE t.id = ANY($1) AND NOT (${condition})`,
          [tasks],
        );
      await expect
        .poll(() => unlike(`o.delivery = 'accepted' AND o.execution = 'succeeded'`), {
          timeout: 15_000,
        })
        .toEqual([]);
      expect(
        await unlike(`(SELECT count(*) FROM delivery_attempts a WHERE a.operation_id = o.id) = 1
          AND NOT EXISTS (SELECT FROM inbox_events e WHERE e.disposition = 'quarantined'
                          AND position(convert_to(o.id::text, 'UTF8') IN e.raw_body) > 0)
          AND NOT EXISTS (SELECT FROM discrepancies d WHERE d.operation_id = o.id
                          AND d.kind <> 'missed_update')`),
      ).toEqual([]);
      const { rows } = await stack.emulatorDb.query(
        `SELECT payload ->> 'title' AS title FROM operations
         WHERE reference = ANY($1) AND run_after > created_at + interval '1 second'`,
        [tasks],
      );
      expect(rows).toEqual([]);
    },
  };
}
const createAsAnna = async (key: string, over: object) => {
  const anna = await loginAs(stack, 'anna');
  const reply = await anna.post('/api/tasks', {
    title: 'Покраска ограждения склада',
    object_code: 'OBJ-0000',
    instructions: 'Зачистить и покрасить ограждение в два слоя.',
    idempotency_key: key,
    confirm_similar: true,
    ...over,
  });
  expect(reply.status).toBe(201);
  return (reply.body as { id: string }).id;
};
const tasksOfAnna = () =>
  sql(`SELECT t.id, t.title, t.object_code FROM tasks t JOIN users u ON u.id = t.author_id
       WHERE u.login = 'anna' ORDER BY t.created_at`);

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
  const own = (await tasksOfAnna()).map((t) => t.id);
  return {
    tasks: await sql(
      `SELECT t.id, t.title, o.delivery, o.execution, o.control, o.row_version
                      FROM tasks t JOIN operations o ON o.task_id = t.id
                      WHERE t.id = ANY($1) ORDER BY t.id`,
      [own],
    ),
    discrepancies: await sql(
      `SELECT d.id, d.kind, d.status FROM discrepancies d
                              JOIN operations o ON o.id = d.operation_id
                              WHERE o.task_id = ANY($1) ORDER BY d.id`,
      [own],
    ),
    messages: await sql(`SELECT id FROM inbox_events WHERE disposition = 'quarantined'`),
    actions: await sql('SELECT id FROM operator_actions ORDER BY id'),
  };
};

describe('npm run demo:seed', () => {
  test('дважды подряд один набор, сосед работает всё это время и ничего не замечает', async () => {
    const neighbour = await startNeighbour();
    let output: string;
    try {
      output = await seed();
      expect(await modesOn()).toEqual([]);
      const accepted = await sql(`SELECT t.title FROM operations o JOIN tasks t ON t.id = o.task_id
        WHERE o.delivery = 'accepted' AND o.execution = 'running' AND t.title NOT LIKE 'Работа соседа%'
          AND NOT EXISTS (SELECT FROM discrepancies d WHERE d.operation_id = o.id)`);
      expect(accepted, 'принято').toHaveLength(1);
    } finally {
      await neighbour.stop();
    }
    expect(await missing()).toEqual([]);
    await neighbour.noticedNothing();

    const first = await theSet();
    expect(first.tasks).toHaveLength(11);
    expect(first.messages).toHaveLength(1);
    expect(first.actions).toHaveLength(1);
    const { rows } = await stack.emulatorDb.query(
      `SELECT (SELECT count(*)::int FROM (SELECT FROM executions GROUP BY reference
                                          HAVING count(*) > 1) repeated) AS repeated,
              (SELECT extract(epoch FROM max(run_after) - now())::float8 FROM operations) AS longest`,
    );
    expect(rows[0].repeated).toBe(0);
    expect(rows[0].longest).toBeGreaterThan(3000);
    expect(rows[0].longest).toBeLessThanOrEqual(3600);
    for (const word of [...Object.keys(EXAMPLES), 'принято', 'anna', 'olga', 'demo']) {
      expect(output.toLowerCase()).toContain(word);
    }
    for (const { id } of first.tasks) expect(output).toContain(`${stack.apiUrl}/tasks/${id}`);

    const again = await startNeighbour();
    try {
      await seed();
      await expect.poll(() => again.tasks.length, { timeout: 15_000 }).toBeGreaterThan(20);
    } finally {
      await again.stop();
    }
    await again.noticedNothing();
    expect(await theSet()).toEqual(first);
    expect(await modesOn()).toEqual([]);
    expect(await missing()).toEqual([]);
  });

  test('остановлен на каждом шаге: повтор доводит до конца, сосед ничего не замечает', async () => {
    const neighbour = await startNeighbour();
    const stops = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL'] as const;
    try {
      for (let step = 1; step <= 11; step++) {
        const signal = stops[step % 4] as NodeJS.Signals;
        const before = (await tasksOfAnna()).length;
        const run = startSeed();
        // right after the order has been made: whether the failure meets it is a matter of chance
        await expect
          .poll(
            async () => new Set((await tasksOfAnna()).map((t) => t.title + t.object_code)).size,
            { interval: 5, timeout: 60_000 },
          )
          .toBeGreaterThanOrEqual(step);
        await expect.poll(run.output, { interval: 5 }).toContain('Создаём'); // it has started
        run.kill(signal);
        const { code, output } = await run.ended;
        if (signal === 'SIGKILL') continue; // nobody is left to turn the failures off
        expect(code, output).toBe(130);
        expect(output).toContain('Остановлено');
        expect(await modesOn(), `шаг ${step}, ${signal}`).toEqual([]);
        expect((await tasksOfAnna()).length - before).toBeLessThanOrEqual(5);
      }
      await seed();
    } finally {
      await neighbour.stop();
    }
    expect(await modesOn()).toEqual([]);
    expect(await missing()).toEqual([]);
    await neighbour.noticedNothing();
    const first = await theSet();
    await seed();
    expect(await theSet()).toEqual(first);
  });

  test('приложение пропало на полпути: сбои выключены, повтор доводит до конца', async () => {
    const broken = startSeed();
    await expect.poll(modesOn, { interval: 20 }).toContain('unavailable');
    await stack.killApi();
    const { code, output } = await broken.ended;
    expect(code).toBe(1);
    expect(output).toMatch(/Не получилось: пример «/);
    expect(await modesOn()).toEqual([]);
    await stack.startApi();
    await seed();
    expect(await missing()).toEqual([]);
  });

  test('сбой не подействовал: назван пример, одно задание за запуск, повтор возможен всегда', async () => {
    let stealing = true;
    const thief = (async () => {
      while (stealing) await control('DELETE');
    })();
    try {
      for (let run = 1; run <= 22; run++) {
        const { code, output } = await startSeed().ended;
        expect(code, output).toBe(1);
        expect(output).toContain('Не получилось: пример «Результат задерживается»');
        expect(await tasksOfAnna()).toHaveLength(run);
      }
    } finally {
      stealing = false;
      await thief;
    }
    await seed();
    expect(await missing()).toEqual([]);
    expect(await tasksOfAnna()).toHaveLength(22 + 11);
  });

  test.each(['Выполнено', 'Неразобранное сообщение'])(
    'ошибка в примере «%s» останавливает соседние до выключения сбоев',
    async (state) => {
      // the key is taken by another content, so this example fails at once
      await createAsAnna(keyOf(state), { title: 'Занято' });
      const { code, output } = await startSeed().ended;
      expect(code).toBe(1);
      expect(output).toContain(`Не получилось: пример «${state}»`);
      expect(output.split('Не получилось')[1]).toMatch(/^.*\nСбои.*выключены\.\n$/); // no more work
      expect(await modesOn()).toEqual([]);
      const titles = (await tasksOfAnna()).map((t) => t.title);
      expect(titles).not.toContain('Промывка резервной линии'); // the next one of its neighbours
    },
  );

  test('сбои, включённые человеком, возвращаются как были', async () => {
    await turnOn('unavailable', null);
    await turnOn('drop_event', 3);
    await turnOn('duplicate_event', null, { title: 'Моя работа' });
    await turnOn('malformed_event', 2, { title: 'Моя работа' });
    const set = async () => ((await control('GET')).body as Mode[]).filter((m) => m.enabled);
    const before = await set();
    const run = startSeed();
    await expect.poll(async () => (await tasksOfAnna()).length).toBeGreaterThan(1);
    await turnOn('hold_response', 1000, { ms: 1 }); // turned on meanwhile: it stays too
    const { code, output } = await run.ended;
    expect(code, output).toBe(0);
    expect((await set()).filter((m) => m.kind !== 'hold_response')).toEqual(before);
    expect(await modesOn()).toContain('hold_response');
    expect(output).toMatch(/На время заполнения выключены.*«Недоступность», «Потеря события»/);
    expect(output).toMatch(/Снова включены.*«Недоступность»/);

    const stopped = startSeed();
    await expect.poll(modesOn, { interval: 5 }).not.toContain('drop_event');
    stopped.kill('SIGHUP');
    expect((await stopped.ended).code).toBe(130);
    expect((await set()).filter((m) => m.kind !== 'hold_response')).toEqual(before);
  });

  test('сбои, которые человек выключил или израсходовал за это время, не возвращаются', async () => {
    const off = (kind: string) => control('PUT', kind, { enabled: false, remaining: null });
    for (const kind of ['drop_event', 'duplicate_event', 'reorder_events', 'delay_event'] as const)
      await turnOn(kind, 5, kind === 'delay_event' ? { ms: 1 } : undefined);
    await turnOn('unavailable', null); // the seed needs this one itself
    const run = startSeed();
    await expect.poll(run.output, { interval: 20 }).toContain('На время заполнения выключены');
    await expect.poll(modesOn, { interval: 20 }).toEqual(['slow_execution']);
    await off('drop_event');
    await turnOn('duplicate_event', 1);
    const boris = await loginAs(stack, 'boris');
    const own = { title: 'Своё', object_code: 'OBJ-1001', instructions: 'Работа' };
    await boris.post('/api/tasks', { ...own, idempotency_key: randomUUID() });
    await expect.poll(modesOn, { interval: 20 }).not.toContain('duplicate_event');
    await turnOn('unavailable', null);
    await off('unavailable');
    const { code, output } = await run.ended;
    expect(code, output).toBe(0);
    expect(await modesOn()).toEqual(['delay_event', 'reorder_events']);
    expect(output).toContain('Снова включены ваши: «Задержка события», «Нарушение порядка».');
  });

  test('неразборчивое сообщение прошлого запуска не дошло: делается другое, а не вечное ожидание', async () => {
    const lost = await createAsAnna(keyOf('Неразобранное сообщение'), {
      title: 'Диагностика вентиляции',
      object_code: 'OBJ-1009',
      instructions: 'Измерить расход воздуха в трёх точках.',
    });
    await expect
      .poll(() => sql(`SELECT 1 FROM operations WHERE execution = 'succeeded'`))
      .toHaveLength(1);
    await stack.emulatorDb.query(
      `UPDATE outgoing_events SET body = '{', status = 'undelivered' WHERE version = 3`,
    );
    const output = await seed();
    expect(output).not.toContain(lost);
    expect(await tasksOfAnna()).toHaveLength(12);
    expect(await missing()).toEqual([]);
  });

  test('отклонённое уже исправил человек: его исправление и есть пример', async () => {
    const rejected = await createAsAnna(keyOf('Отклонено'), {});
    await expect
      .poll(() =>
        sql(`SELECT 1 FROM operations WHERE task_id = $1 AND delivery = 'rejected'`, [rejected]),
      )
      .toHaveLength(1);
    const manual = await createAsAnna(randomUUID(), {
      title: 'Покраска забора',
      object_code: 'OBJ-1010',
      corrects_task_id: rejected,
    });
    const output = await seed();
    expect(output).toContain(`${stack.apiUrl}/tasks/${manual}`);
    expect(await tasksOfAnna()).toHaveLength(11);
    expect(await missing()).toEqual([]);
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
