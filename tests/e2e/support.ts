import { createHmac, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test as base, expect, type Page } from '@playwright/test';
import { type Client, loginAs } from '../support/client.js';
import {
  CALLBACK_SECRET,
  EMULATOR_TOKEN,
  type Proc,
  type Stack,
  startStack,
} from '../support/stack.js';

export type User = { id: string; login: string };
export type Fields = { title: string; object_code: string; instructions: string };

const HOUR = '3600000';
/** Short limits, so that a failure reaches the operator in a second or two. */
const WORKER_ENV = {
  SCHEDULES: 'on',
  WORKER_POLL_MS: '100',
  RETRY_BASE_MS: '200',
  MAX_ATTEMPTS: '3',
  RECONCILE_INTERVAL_MS: HOUR, // only the runs that a test asks for
  RECONCILE_POLL_MS: '100',
  RECONCILE_RETRY_MS: '50',
  RESULT_OVERDUE_MS: '1500',
  DB_RETRY_PAUSE_MS: '200',
};
let worker: Proc | undefined;
export const stopWorker = (signal: NodeJS.Signals = 'SIGTERM') => worker?.kill(signal);
export async function startWorker(stack: Stack, env: Record<string, string> = {}) {
  worker = await stack.spawnWorker({ ...WORKER_ENV, ...env });
}

/** The full stack with its loops on; every test gets an author of its own. */
export const test = base.extend<
  { author: User; client: Client },
  { stack: Stack; newUser: (role?: 'initiator' | 'operator', name?: string) => Promise<User> }
>({
  stack: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires the pattern
    async ({}, use) => {
      const stack = await startStack({
        // the api starts no loops; with schedules on it watches those of the worker
        apiEnv: {
          WEB_DIR: resolve('apps/web/dist'),
          SCHEDULES: 'on',
          WORKER_STALLED_MS: '2000',
          RECONCILE_INTERVAL_MS: HOUR,
        },
        emulatorEnv: { SCHEDULES: 'on', EXECUTION_DELAY_MS: '300', CALLBACK_RETRY_BASE_MS: '200' },
      });
      try {
        await startWorker(stack);
        await use(stack);
      } finally {
        await stack.stop();
      }
    },
    { scope: 'worker', timeout: 240_000 },
  ],
  newUser: [
    async ({ stack }, use) => {
      await use(async (role = 'initiator', name = 'Мария Тестова') => {
        const login = `user-${randomUUID()}`;
        const { rows } = await stack.appOwnerDb.query(
          `INSERT INTO users (login, name, role, password_hash)
           SELECT $1, $3, $2, password_hash FROM users WHERE login = 'anna'
           RETURNING id`,
          [login, role, name],
        );
        return { id: rows[0].id, login };
      });
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ stack }, use) => use(stack.apiUrl),
  author: async ({ newUser }, use) => use(await newUser()),
  /** The same author over the API, for tasks that the test does not create on the screen. */
  client: async ({ stack, author }, use) => use(await loginAs(stack, author.login)),
});

export const FIELDS: Fields = {
  title: 'Осмотр насосной станции',
  object_code: 'OBJ-1001',
  instructions: 'Проверить давление\nи записать показания',
};

export async function submitLogin(page: Page, user: User) {
  await page.getByLabel('Логин').fill(user.login);
  await page.getByLabel('Пароль').fill('demo');
  await page.getByRole('button', { name: 'Войти' }).click();
}

export async function signIn(page: Page, user: User, path = '/tasks') {
  await page.goto(path);
  await submitLogin(page, user);
  await expect(page.getByRole('button', { name: 'Выйти' })).toBeVisible();
}

export const submitButton = (page: Page) => page.getByRole('button', { name: 'Отправить задание' });

/** The answer of the form to a submit; it takes the focus instead of being an alert. */
export const problemOf = (page: Page) => page.locator('form').getByRole('group');

export async function fillForm(page: Page, fields: Partial<Fields> = {}) {
  const all = { ...FIELDS, ...fields };
  await page.getByLabel('Тема').fill(all.title);
  await page.getByLabel('Код объекта').fill(all.object_code);
  await page.getByLabel('Что сделать').fill(all.instructions);
}

export async function expectForm(page: Page, fields: Fields) {
  await expect(page.getByLabel('Тема')).toHaveValue(fields.title);
  await expect(page.getByLabel('Код объекта')).toHaveValue(fields.object_code);
  await expect(page.getByLabel('Что сделать')).toHaveValue(fields.instructions);
}

/** What the server holds, whatever the screen says. */
export async function tasksOf(stack: Stack, user: User) {
  const { rows } = await stack.appOwnerDb.query<
    Fields & { id: string; idempotency_key: string; corrects_task_id: string | null }
  >('SELECT * FROM tasks WHERE author_id = $1 ORDER BY created_at, id', [user.id]);
  return rows;
}

/**
 * Lets the creation requests reach the server and withholds the answers.
 * `keys` collects the idempotency key of every request.
 */
export async function freezeAnswers(page: Page) {
  const keys: string[] = [];
  let frozen = true;
  let answered = 0;
  await page.route('**/api/tasks', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    keys.push(route.request().postDataJSON().idempotency_key);
    if (!frozen) return route.continue();
    await route.fetch();
    answered += 1; // and the browser never hears about it
  });
  return {
    keys,
    /** Waits until the server has answered the withheld requests. */
    reached: (n = 1) => expect.poll(() => answered).toBe(n),
    thaw: () => {
      frozen = false;
    },
  };
}

/** A task in a chosen state, written by the schema owner and invisible to the worker. */
export async function insertTask(
  stack: Stack,
  user: User,
  title: string,
  state: Record<string, unknown> = {},
  createdAt = new Date(),
): Promise<string> {
  const { rows } = await stack.appOwnerDb.query(
    `INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key,
                        content_hash, similarity_hash, created_at)
     VALUES ($1, $2, 'OBJ-1001', 'Описание работ', $3, $3, $3, $4) RETURNING id`,
    [user.id, title, randomUUID(), createdAt],
  );
  const all: Record<string, unknown> = { task_id: rows[0].id, ...state };
  if (all.execution === 'succeeded' || all.execution === 'failed') {
    all.external_version = 3;
    all.confirmed_at ??= new Date();
  }
  if (all.execution === 'succeeded') all.result ??= { summary: 'Акт подписан', reference: 'A-1' };
  if (all.execution === 'failed') all.error ??= { code: 'E', message: 'Нет доступа на объект' };
  const names = Object.keys(all);
  await stack.appOwnerDb.query(
    `INSERT INTO operations (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`)})`,
    Object.values(all),
  );
  return rows[0].id;
}

/** One state for each row of the status table; `overdue` also needs openOverdue. */
export const STATES: Record<string, Record<string, unknown>> = {
  succeeded: { delivery: 'accepted', execution: 'succeeded' },
  failed: { delivery: 'accepted', execution: 'failed' },
  rejected: { delivery: 'rejected', delivery_reason: 'Объект OBJ-0000 не найден' },
  released: { delivery: 'needs_help', control: 'released', released_reason: 'Разбираем' },
  needs_help: { delivery: 'needs_help' },
  overdue: { delivery: 'accepted' },
  accepted: { delivery: 'accepted' },
  retry_wait: { delivery: 'retry_wait' },
  pending: { delivery: 'pending' },
};

export async function openOverdue(stack: Stack, taskId: string) {
  await stack.appOwnerDb.query(
    `INSERT INTO discrepancies (external_operation_id, operation_id, kind, fingerprint)
     SELECT id::text, id, 'result_overdue', 'f' FROM operations WHERE task_id = $1`,
    [taskId],
  );
}

/** What the emulator and the other side do; the failures themselves are the emulator's own. */
export function emulatorOf(stack: Stack) {
  const json = { 'content-type': 'application/json' };
  const modes = `${stack.emulatorUrl}/control/failure-modes`;
  const turnOn = async (kind: string, remaining: number | null = null, params: object = {}) => {
    const body = JSON.stringify({ enabled: true, remaining, params });
    const res = await fetch(`${modes}/${kind}`, { method: 'PUT', headers: json, body });
    expect(res.status, kind).toBe(200);
  };
  return {
    turnOn,
    turnOff: async () => {
      expect((await fetch(modes, { method: 'DELETE', headers: json })).status).toBe(204);
    },
    /** No event of the next operation arrives within the test. */
    async withholdEvents() {
      await turnOn('reorder_events', 1);
      await turnOn('delay_event', 1, { ms: 3_600_000 });
    },
    releaseEvents: (operation: string) =>
      stack.emulatorDb.query(
        'UPDATE outgoing_events SET next_attempt_at = now() WHERE operation_id = $1',
        [operation],
      ),
    executions: async (reference: string) =>
      (await (
        await fetch(`${stack.emulatorUrl}/control/executions?reference=${reference}`)
      ).json()) as unknown[],
    /** Another caller gives the emulator an order of its own. */
    async postForeign(id: string, reference: string, title: string) {
      const payload = { title, object_code: 'OBJ-1001', instructions: title };
      const res = await fetch(`${stack.emulatorUrl}/operations`, {
        method: 'POST',
        headers: { ...json, authorization: `Bearer ${EMULATOR_TOKEN}` },
        body: JSON.stringify({ operation_id: id, attempt_id: randomUUID(), reference, payload }),
      });
      expect(res.status).toBe(202);
    },
    /** A signed message of the external system, whatever is in it. */
    async callback(raw: string, status: number) {
      const signature = createHmac('sha256', CALLBACK_SECRET).update(raw).digest('hex');
      const res = await fetch(`${stack.apiUrl}/api/integration/events`, {
        method: 'POST',
        headers: { ...json, 'x-signature': `sha256=${signature}` },
        body: raw,
      });
      expect(res.status).toBe(status);
    },
  };
}

/** Nothing of other tests may stand in the queue, which all operators share. */
export async function cleanStack(stack: Stack) {
  await emulatorOf(stack).turnOff();
  const truncate = () =>
    stack.appOwnerDb
      .query(
        `TRUNCATE tasks, operations, outbox, delivery_attempts, inbox_events, operator_actions,
                  audit_log, discrepancies, reconciliation_runs CASCADE`,
      )
      .then(
        () => 'done',
        (err) => err.code, // the worker is never still, and a deadlock ends one of the two
      );
  await expect.poll(truncate).toBe('done');
  await stack.emulatorDb.query('TRUNCATE operations, executions, outgoing_events');
}

export { expect };
