import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type Client, loginAs } from './support/client.js';
import { exchangeOf } from './support/exchange.js';
import { type Proc, type Stack, startStack } from './support/stack.js';

/**
 * `npm run check` runs this for a short time, `npm run test:chaos` for a full minute.
 * CHAOS_SEED repeats the same victims' lifetimes and pauses; what each kill interrupts still
 * depends on the machine.
 */
const SECONDS = Number(process.env.CHAOS_SECONDS ?? 15);
const SEED = Number(process.env.CHAOS_SEED ?? Math.floor(Math.random() * 2 ** 32));
const TASKS = 100;
/** Enough for an expired lease, a callback interrupted twice and the execution itself. */
const DRAIN_MS = 60_000;

const WORKER = {
  SCHEDULES: 'on',
  WORKER_POLL_MS: '50',
  SEND_TIMEOUT_MS: '1000',
  LEASE_MS: '2000',
  RETRY_BASE_MS: '200',
  RETRY_MAX_MS: '1000',
  MAX_ATTEMPTS: '100',
};
const EMULATOR = {
  // longer than the lease: a repeated POST has to come before the callback makes it unnecessary
  EXECUTION_DELAY_MS: '3000',
  CALLBACK_TIMEOUT_MS: '1000',
  CALLBACK_RETRY_BASE_MS: '100',
};

/** mulberry32: a small generator with a seed, which Math.random does not have. */
function randomFrom(seed: number) {
  let state = seed >>> 0;
  return (from: number, to: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return from + (((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * (to - from);
  };
}

let stack: Stack;
let anna: Client;
const { create, turnOn, emulatorRecord } = exchangeOf(() => ({ stack, client: anna }));

beforeAll(async () => {
  stack = await startStack({ emulatorEnv: EMULATOR });
  anna = await loginAs(stack, 'anna');
});
afterAll(() => stack?.stop());

test(`хаос ${SECONDS} с: ни одно из ${TASKS} заданий не потеряно и не исполнено дважды`, {
  timeout: SECONDS * 1000 + DRAIN_MS + 60_000,
}, async () => {
  console.log(`chaos: CHAOS_SEED=${SEED} CHAOS_SECONDS=${SECONDS}`);
  await turnOn('hold_response', null, { ms: 400 }); // kills land while an answer is awaited
  await turnOn('reorder_events', null); // "running" does not confirm the acceptance early
  const end = Date.now() + SECONDS * 1000;
  const kills = { worker: 0, emulator: 0 };
  let worker: Proc = await stack.spawnWorker(WORKER);

  let over = false; // something failed: nobody may start a process any more

  /** Each victim has its own generator, so that one does not change the other's schedule. */
  async function torment(
    victim: keyof typeof kills,
    seed: number,
    state: () => { alive: boolean; output: string },
    kill: () => Promise<void>,
    start: () => Promise<void>,
  ) {
    const random = randomFrom(seed);
    for (;;) {
      const life = random(200, 3000);
      const pause = random(0, 1000);
      if (Date.now() + life >= end) return; // the victim is running and stays so
      await sleep(life);
      if (over) return;
      const { alive, output } = state();
      if (!alive) throw new Error(`${victim} died by itself:\n${output}`);
      await kill();
      kills[victim] += 1;
      await sleep(pause);
      if (over) return;
      await start();
    }
  }

  const created: string[] = [];
  async function createTasks() {
    const every = (SECONDS * 1000) / TASKS; // work arrives until the very end
    const started = Date.now();
    for (let i = 0; i < TASKS; i++) {
      await sleep(Math.max(0, started + i * every - Date.now()));
      if (over) return;
      created.push((await create()).task);
    }
  }

  const running = [
    createTasks(),
    torment(
      'worker',
      SEED,
      () => ({ alive: worker.alive(), output: worker.output() }),
      () => worker.kill('SIGKILL'),
      async () => {
        worker = await stack.spawnWorker(WORKER);
      },
    ),
    torment(
      'emulator',
      SEED + 1,
      () => stack.emulatorProcess(),
      () => stack.killEmulator(),
      () => stack.startEmulator(),
    ),
  ];
  try {
    await Promise.all(running);
  } finally {
    over = true;
    await Promise.allSettled(running); // before the stack is stopped
  }

  const stopped = Date.now();
  const states = async () =>
    (
      await stack.appOwnerDb.query<{ id: string; delivery: string; execution: string }>(
        `SELECT t.id, o.delivery, o.execution, o.delivery_reason,
                  (SELECT array_agg(outcome ORDER BY number) FROM delivery_attempts a
                   WHERE a.operation_id = o.id) AS attempts
           FROM tasks t JOIN operations o ON o.task_id = t.id`,
      )
    ).rows;
  const unfinished = async () => (await states()).filter((s) => s.execution !== 'succeeded');
  while ((await unfinished()).length > 0 && Date.now() - stopped < DRAIN_MS) await sleep(200);
  const drainedIn = Date.now() - stopped;
  expect(worker.alive(), worker.output()).toBe(true);
  expect(stack.emulatorProcess()).toMatchObject({ alive: true });
  await worker.kill('SIGTERM'); // the answers on the way are recorded

  const one = async (sql: string, db = stack.appOwnerDb) => (await db.query(sql)).rows[0];
  const attempts = await one(
    `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE outcome = 'abandoned')::int AS abandoned,
              count(*) FILTER (WHERE outcome = 'transient_error')::int AS transient,
              count(*) FILTER (WHERE outcome = 'in_flight')::int AS never_settled
       FROM delivery_attempts`,
  );
  const posts = await one(
    `SELECT coalesce(sum(post_count - 1), 0)::int AS repeated,
              count(*) FILTER (WHERE post_count > 1)::int AS operations
       FROM operations`,
    stack.emulatorDb,
  );
  const left = await unfinished();
  const summary = { seed: SEED, seconds: SECONDS, kills, attempts, posts };
  console.log(
    `chaos summary: ${JSON.stringify({ ...summary, drainedIn, unfinished: left.length })}`,
  );

  // none is missing, and one that is not finished is at least in front of an operator
  expect(created).toHaveLength(TASKS);
  expect((await states()).map((s) => s.id).sort()).toEqual([...created].sort());
  const visible = (s: { delivery: string; execution: string }) =>
    s.execution === 'failed' || s.delivery === 'needs_help' || s.delivery === 'rejected';
  expect(
    left.filter((s) => !visible(s)),
    'застряли незаметно',
  ).toEqual([]);
  expect(left, 'не завершены').toEqual([]);

  // The worker is stopped, so nothing more is sent; what was sent may still have to be executed.
  const record = await emulatorRecord();
  expect(record.operations, 'операции по reference').toEqual([...created].sort());
  expect(record.executions, 'исполнения по reference').toEqual([...created].sort());

  // without these the run would have proved nothing
  expect(kills.worker).toBeGreaterThan(0);
  expect(kills.emulator).toBeGreaterThan(0);
  expect(attempts.abandoned).toBeGreaterThan(0);
  expect(posts.repeated).toBeGreaterThan(0);
});
