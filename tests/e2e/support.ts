import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test as base, expect, type Page } from '@playwright/test';
import { type Client, loginAs } from '../support/client.js';
import { type Stack, startStack } from '../support/stack.js';

export type User = { id: string; login: string };
export type Fields = { title: string; object_code: string; instructions: string };

/** The full stack with its loops on; every test gets an author of its own. */
export const test = base.extend<
  { author: User; client: Client },
  { stack: Stack; newUser: (role?: 'initiator' | 'operator', name?: string) => Promise<User> }
>({
  stack: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires the pattern
    async ({}, use) => {
      const stack = await startStack({
        apiEnv: { WEB_DIR: resolve('apps/web/dist') },
        emulatorEnv: { SCHEDULES: 'on', EXECUTION_DELAY_MS: '300', CALLBACK_RETRY_BASE_MS: '200' },
      });
      try {
        await stack.spawnWorker({ SCHEDULES: 'on', WORKER_POLL_MS: '100', RETRY_BASE_MS: '200' });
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

export { expect };
