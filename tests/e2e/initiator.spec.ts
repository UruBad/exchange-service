import type { Page } from '@playwright/test';
import { STATUS_CODES } from '../../apps/api/src/tasks/initiator-status.js';
import type { Stack } from '../support/stack.js';
import {
  expect,
  expectForm,
  FIELDS,
  fillForm,
  freezeAnswers,
  insertTask,
  openOverdue,
  problemOf,
  STATES,
  signIn,
  submitButton,
  submitLogin,
  tasksOf,
  test,
  type User,
} from './support.js';

const rows = (page: Page) => page.locator('tbody tr');
const rowOf = (page: Page, title: string) => rows(page).filter({ hasText: title });
const signInOrOpen = async (page: Page, user: User, path: string) => {
  await page.goto(path);
  const login = page.getByLabel('Логин');
  await expect(login.or(page.getByRole('button', { name: 'Выйти' }))).toBeVisible();
  if (await login.isVisible()) await submitLogin(page, user);
};
const card = /\/tasks\/[0-9a-f-]{36}$/;

test.describe('вход', () => {
  test('неверный пароль: сообщение, логин на месте', async ({ page, author }) => {
    await page.goto('/');
    await page.getByLabel('Логин').fill(author.login);
    await page.getByLabel('Пароль').fill('не тот');
    await page.getByRole('button', { name: 'Войти' }).click();
    await expect(page.getByRole('alert')).toContainText('Неверный логин или пароль');
    await expect(page.getByLabel('Логин')).toHaveValue(author.login);
  });

  test('после входа открывается запрошенный адрес, но не чужой сайт', async ({ page, author }) => {
    await signIn(page, author, '/report');
    await expect(page).toHaveURL(/\/report/);
    await page.getByRole('button', { name: 'Выйти' }).click();
    await signIn(page, author, '/login?next=//example.com/tasks');
    await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/tasks$/);
  });
});

test.describe('одно поручение, одно задание', () => {
  test('двойное нажатие при задержке ответа: одно задание', async ({ page, stack, author }) => {
    await signIn(page, author, '/tasks/new');
    let posts = 0;
    await page.route('**/api/tasks', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      posts += 1;
      const response = await route.fetch();
      await new Promise((ok) => setTimeout(ok, 1500));
      await route.fulfill({ response });
    });
    await fillForm(page);
    await submitButton(page).dblclick();
    await expect(page.getByRole('button', { name: 'Отправляем' })).toBeDisabled();
    await expect(page).toHaveURL(card);
    expect(posts).toBe(1);
    await page.getByRole('link', { name: 'Мои задания' }).click();
    await expect(rows(page)).toHaveCount(1);
    expect(await tasksOf(stack, author)).toHaveLength(1);
  });

  test('обновление страницы во время зависшей отправки: то же задание', async ({
    page,
    stack,
    author,
  }) => {
    await signIn(page, author, '/tasks/new');
    const server = await freezeAnswers(page);
    await fillForm(page);
    await submitButton(page).click();
    await server.reached();
    server.thaw();
    await page.reload();
    await expectForm(page, FIELDS);
    await submitButton(page).click();
    await expect(page).toHaveURL(card);
    await expect(page.getByText('Это задание уже было создано')).toBeVisible();
    const tasks = await tasksOf(stack, author);
    expect(tasks).toHaveLength(1);
    expect(page.url()).toContain(tasks[0]?.id);
    expect(new Set(server.keys).size).toBe(1);

    await page.getByRole('link', { name: 'Мои задания' }).click();
    await page.getByRole('link', { name: 'Новое задание' }).click();
    await expectForm(page, { title: '', object_code: '', instructions: '' });
  });

  test('15 с без ответа: предупреждение, повтор с тем же ключом, одно задание', async ({
    page,
    stack,
    author,
  }) => {
    await signIn(page, author, '/tasks/new');
    const server = await freezeAnswers(page);
    await fillForm(page);
    await submitButton(page).click();
    await server.reached();
    server.thaw();
    const notice = problemOf(page);
    await expect(notice).toContainText('уже могло быть создано', { timeout: 20_000 });
    await expect(notice).toContainText('второго задания не появится');
    // announced once: it has the focus, so it is not an alert as well
    await expect(notice).toBeFocused();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expectForm(page, FIELDS);
    await submitButton(page).click();
    await expect(page).toHaveURL(card);
    expect(await tasksOf(stack, author)).toHaveLength(1);
    expect(server.keys).toHaveLength(2);
    expect(new Set(server.keys).size).toBe(1);
  });

  test('связь оборвалась: черновик на месте, повтор создаёт одно задание', async ({
    page,
    stack,
    author,
  }) => {
    await signIn(page, author, '/tasks/new');
    await fillForm(page);
    await page.route('**/api/tasks', (route) => route.abort('connectionreset'));
    await submitButton(page).click();
    await expect(problemOf(page)).toContainText('второго задания не появится');
    await page.unrouteAll();
    await submitButton(page).click();
    await expect(page).toHaveURL(card);
    expect(await tasksOf(stack, author)).toHaveLength(1);
  });

  test('сессия закончилась при отправке: вход, черновик и ключ на месте', async ({
    page,
    stack,
    author,
  }) => {
    await signIn(page, author, '/tasks/new');
    const keys: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/api/tasks')) {
        keys.push(r.postDataJSON().idempotency_key);
      }
    });
    await fillForm(page);
    await stack.appOwnerDb.query('DELETE FROM sessions WHERE user_id = $1', [author.id]);
    await submitButton(page).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByText('Сессия закончилась')).toBeVisible();
    expect(await tasksOf(stack, author)).toHaveLength(0);
    await submitLogin(page, author);
    await expect(page).toHaveURL(/\/tasks\/new$/);
    await expectForm(page, FIELDS);
    await submitButton(page).click();
    await expect(page).toHaveURL(card);
    expect(await tasksOf(stack, author)).toHaveLength(1);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  test('вошёл другой пользователь: чужого черновика нет ни на экране, ни в хранилище', async ({
    page,
    author,
    newUser,
  }) => {
    await signIn(page, author, '/tasks/new');
    await fillForm(page, { title: 'Личное поручение' });
    const stored = () => page.evaluate(() => JSON.stringify({ ...sessionStorage }));
    expect(await stored()).toContain('Личное поручение');
    const keyOf = (text: string) => /[0-9a-f-]{36}/.exec(text.split('key')[1] ?? '')?.[0];
    const before = keyOf(await stored());
    expect(before).toBeTruthy();
    await page.getByRole('button', { name: 'Выйти' }).click();
    await submitLogin(page, await newUser());
    await expect(page.getByRole('heading', { name: 'Мои задания' })).toBeVisible();
    expect(await stored()).not.toContain('Личное поручение');
    await page.getByRole('link', { name: 'Новое задание' }).click();
    await expectForm(page, { title: '', object_code: '', instructions: '' });
    expect(await stored()).not.toContain(before);
  });

  test('тот же ключ, другой текст: ссылка на прежнее, новый ключ только по явному нажатию', async ({
    page,
    stack,
    author,
  }) => {
    await signIn(page, author, '/tasks/new');
    const server = await freezeAnswers(page);
    await fillForm(page);
    await submitButton(page).click();
    await server.reached();
    server.thaw();
    await page.reload();
    await page.getByLabel('Тема').fill('Совсем другая тема');
    await submitButton(page).click();
    const notice = problemOf(page);
    await expect(notice).toContainText('с прежним текстом');
    const [first] = await tasksOf(stack, author);
    await expect(notice.getByRole('link')).toHaveAttribute('href', `/tasks/${first?.id}`);
    await expect(page.getByLabel('Тема')).toHaveValue('Совсем другая тема');
    expect(await tasksOf(stack, author)).toHaveLength(1);
    expect(new Set(server.keys).size).toBe(1);

    await notice.getByRole('button', { name: 'Создать этот текст отдельным заданием' }).click();
    await expect(page).toHaveURL(card);
    expect((await tasksOf(stack, author)).map((t) => t.title)).toEqual([
      FIELDS.title,
      'Совсем другая тема',
    ]);
    expect(new Set(server.keys).size).toBe(2);
  });

  test('тот же ключ, другой текст: «Начать заново» очищает черновик и берёт новый ключ', async ({
    page,
    stack,
    author,
  }) => {
    await signIn(page, author, '/tasks/new');
    const server = await freezeAnswers(page);
    await fillForm(page);
    await submitButton(page).click();
    await server.reached();
    server.thaw();
    await page.reload();
    await page.getByLabel('Тема').fill('Другая тема');
    await submitButton(page).click();
    await problemOf(page).getByRole('button', { name: 'Начать заново' }).click();
    const empty = { title: '', object_code: '', instructions: '' };
    await expectForm(page, empty);
    await expect(problemOf(page)).toHaveCount(0);
    await expect(page.getByLabel('Тема')).toBeFocused();
    await page.reload();
    await expectForm(page, empty);
    expect(await tasksOf(stack, author)).toHaveLength(1);
    expect(new Set(server.keys).size).toBe(1);
    await fillForm(page, { title: 'Новое поручение' });
    await submitButton(page).click();
    await expect(page).toHaveURL(card);
    expect(await tasksOf(stack, author)).toHaveLength(2);
    expect(new Set(server.keys).size).toBe(2);
  });

  test('испорченный черновик в хранилище: пустая форма, отправка работает', async ({
    page,
    stack,
    author,
  }) => {
    const key = '0b7f2f2e-8c1c-4c55-9d59-0f6d7a3f1c11';
    const good = { userId: author.id, key, fields: FIELDS };
    await signIn(page, author);
    for (const bad of [
      'не JSON',
      '[]',
      '"text"',
      JSON.stringify({ ...good, key: 'x' }),
      JSON.stringify({ ...good, fields: { ...FIELDS, title: 5 } }),
      JSON.stringify({ ...good, fields: { title: 'только тема' } }),
      JSON.stringify({ ...good, fields: { ...FIELDS, confirm_similar: true } }),
    ]) {
      await page.evaluate((value) => sessionStorage.setItem('draft:new', value), bad);
      await page.goto('/tasks/new');
      await expectForm(page, { title: '', object_code: '', instructions: '' });
    }
    await fillForm(page);
    await submitButton(page).click();
    await expect(page).toHaveURL(card);
    const tasks = await tasksOf(stack, author);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.idempotency_key).not.toBe(key);
  });

  test('похожее задание: предупреждение со ссылкой, по согласию второе', async ({
    page,
    stack,
    author,
    client,
  }) => {
    const first = await client.post('/api/tasks', {
      ...FIELDS,
      idempotency_key: crypto.randomUUID(),
    });
    expect(first.status).toBe(201);
    await signIn(page, author, '/tasks/new');
    const server = await freezeAnswers(page);
    server.thaw();
    await fillForm(page);
    await submitButton(page).click();
    const notice = problemOf(page);
    await expect(notice).toContainText('Похожее задание уже есть');
    await expect(notice.getByRole('link', { name: FIELDS.title })).toHaveAttribute(
      'href',
      `/tasks/${(first.body as { id: string }).id}`,
    );
    expect(await tasksOf(stack, author)).toHaveLength(1);
    await notice.getByRole('button', { name: 'Это другое поручение, создать' }).click();
    await expect(page).toHaveURL(card);
    expect(await tasksOf(stack, author)).toHaveLength(2);
    expect(server.keys).toHaveLength(2);
    expect(new Set(server.keys).size).toBe(1);
  });
});

/** Focus and visibility events never reach the page, as with two windows side by side. */
const withoutFocusEvents = (page: Page) =>
  page.addInitScript(() => {
    const stop = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener('focus', stop, true);
    window.addEventListener('visibilitychange', stop, true);
  });

test.describe('в соседней вкладке вошёл другой пользователь', () => {
  const NAME = 'Павел Другой';
  const takeOver = async (other: Page, user: User) => {
    await other.goto('/tasks');
    await other.getByRole('button', { name: 'Выйти' }).click();
    await submitLogin(other, user);
    await expect(other.getByText(NAME)).toBeVisible();
  };

  test('отправка формы: задания нет ни у кого, экран переключился', async ({
    page,
    context,
    stack,
    author,
    newUser,
  }) => {
    await withoutFocusEvents(page);
    await signIn(page, author, '/tasks/new');
    await fillForm(page, { title: 'Личное поручение' });
    const second = await newUser('initiator', NAME);
    await takeOver(await context.newPage(), second);
    await expect(page.getByText('Мария Тестова')).toBeVisible(); // nothing noticed yet
    await submitButton(page).click();
    await expect(page.getByRole('banner')).toContainText(NAME);
    await expect(page.getByRole('alert')).toContainText('вошёл другой пользователь');
    await expectForm(page, { title: '', object_code: '', instructions: '' });
    expect(await tasksOf(stack, author)).toHaveLength(0);
    expect(await tasksOf(stack, second)).toHaveLength(0);
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain(
      'Личное поручение',
    );
    await page.getByRole('button', { name: 'Понятно' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('список: чужие строки не появляются под прежним именем', async ({
    page,
    context,
    stack,
    author,
    newUser,
  }) => {
    await withoutFocusEvents(page);
    const second = await newUser('initiator', NAME);
    await insertTask(stack, author, 'Строка первого', STATES.accepted);
    await insertTask(stack, second, 'Строка второго', STATES.accepted);
    await signIn(page, author);
    await expect(rowOf(page, 'Строка первого')).toBeVisible();
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      new MutationObserver(() => {
        const text = document.body.textContent;
        const names = ['Мария Тестова', 'Павел Другой'].filter((n) => text.includes(n));
        const rows = ['Строка первого', 'Строка второго'].filter((r) => text.includes(r));
        seen.push([...names, ...rows].join('+'));
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await takeOver(await context.newPage(), second);
    await expect(rowOf(page, 'Строка второго')).toBeVisible();
    await expect(page.getByRole('banner')).toContainText(NAME);
    const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
    expect(seen.filter((s) => /Мария.*второго|Павел.*первого/.test(s))).toEqual([]);
    expect(seen).toContain('Павел Другой+Строка второго');
  });

  test('выход с прежнего экрана не завершает чужую сессию', async ({
    page,
    context,
    author,
    newUser,
  }) => {
    await withoutFocusEvents(page);
    await signIn(page, author, '/tasks/new');
    const other = await context.newPage();
    await takeOver(other, await newUser('initiator', NAME));
    await page.getByRole('button', { name: 'Выйти' }).click();
    await expect(page.getByRole('banner')).toContainText(NAME);
    await other.reload();
    await expect(other.getByRole('banner')).toContainText(NAME);
  });
});

test.describe('ответ о сессии опоздал', () => {
  const NAME = 'Павел Другой';
  type Held = { status: number; release: () => Promise<void> };

  /** Lets requests to `path` reach the server and keeps the answers until they are released. */
  async function holdAnswers(page: Page, path: string) {
    const method = path === '/api/me' ? 'GET' : 'POST';
    const held: Held[] = [];
    let holding = true;
    await page.route(`**${path}`, async (route) => {
      if (!holding || route.request().method() !== method) return route.fallback();
      const response = await route.fetch();
      held.push({
        status: response.status(),
        release: async () => {
          await route.fulfill({ response });
          await page.waitForTimeout(300); // what the page makes of it
        },
      });
    });
    return {
      /** The n-th held answer, as the server has given it. */
      async nth(n: number, status: number): Promise<Held> {
        await expect.poll(() => held.length).toBe(n);
        const answer = held[n - 1] as Held;
        expect(answer.status).toBe(status);
        return answer;
      },
      pass: () => {
        holding = false;
      },
    };
  }
  /** What the browser does when a person comes back to the tab. */
  const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const endSessions = (stack: Stack, user: User) =>
    stack.appOwnerDb.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
  const signedIn = (page: Page) => page.getByRole('button', { name: 'Выйти' });

  for (const who of ['тот же', 'другой']) {
    test(`401 прежней сессии после входа, вошёл ${who}: экран на месте, новый 401 действует`, async ({
      page,
      stack,
      author,
      newUser,
    }) => {
      await signIn(page, author, '/tasks/new');
      await endSessions(stack, author);
      const checks = await holdAnswers(page, '/api/me');
      await comeBack(page);
      const late = await checks.nth(1, 401);
      checks.pass();
      await page.getByRole('link', { name: 'Мои задания' }).click();
      await expect(page.getByText('Сессия закончилась')).toBeVisible();
      const next = who === 'другой' ? await newUser('initiator', NAME) : author;
      await submitLogin(page, next);
      await expect(signedIn(page)).toBeVisible();
      await late.release();
      await expect(signedIn(page)).toBeVisible();
      await expect(page).toHaveURL(/\/tasks$/);

      await page.getByRole('link', { name: 'Новое задание' }).click(); // asks for nothing itself
      await endSessions(stack, next);
      await comeBack(page);
      await expect(page.getByText('Сессия закончилась')).toBeVisible();
    });
  }

  test('401 на отправку формы из прежней сессии того же пользователя: экран на месте', async ({
    page,
    stack,
    author,
  }) => {
    await signIn(page, author, '/tasks/new');
    await fillForm(page);
    await endSessions(stack, author);
    const posts = await holdAnswers(page, '/api/tasks');
    await submitButton(page).click();
    const late = await posts.nth(1, 401);
    await page.getByRole('link', { name: 'Мои задания' }).click();
    await expect(page.getByText('Сессия закончилась')).toBeVisible();
    await submitLogin(page, author);
    await expect(signedIn(page)).toBeVisible();
    await late.release();
    await expect(signedIn(page)).toBeVisible();
  });

  test('200 после выхода: экраны прежнего пользователя не возвращаются', async ({
    page,
    author,
  }) => {
    await signIn(page, author);
    const checks = await holdAnswers(page, '/api/me');
    await comeBack(page);
    const late = await checks.nth(1, 200);
    checks.pass();
    await signedIn(page).click();
    await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible();
    // the screens would ask for their data and go again with a 401, too fast to be seen here
    const asked: string[] = [];
    page.on('request', (r) => asked.push(r.url()));
    await late.release();
    expect(asked).toEqual([]);
    await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible();
    await expect(page.getByText('Сессия закончилась')).toHaveCount(0);
    await submitLogin(page, author);
    await expect(signedIn(page)).toBeVisible();
  });

  test('две проверки ответили в обратном порядке: вошёл другой', async ({
    page,
    context,
    author,
    newUser,
  }) => {
    await signIn(page, author, '/tasks/new');
    const checks = await holdAnswers(page, '/api/me');
    await comeBack(page);
    const first = await checks.nth(1, 200);
    await context.clearCookies();
    const other = await context.newPage();
    await signIn(other, await newUser('initiator', NAME));
    await comeBack(page);
    const second = await checks.nth(2, 200);
    await second.release();
    await expect(page.getByRole('banner')).toContainText(NAME);
    await first.release();
    await expect(page.getByRole('banner')).toContainText(NAME);
  });

  test('две проверки ответили в обратном порядке: 401, потом прежние 200 и наоборот', async ({
    page,
    context,
    stack,
    author,
  }) => {
    await signIn(page, author, '/tasks/new');
    const checks = await holdAnswers(page, '/api/me');
    await comeBack(page);
    const good = await checks.nth(1, 200);
    await endSessions(stack, author);
    await comeBack(page);
    const bad = await checks.nth(2, 401);
    await bad.release();
    await expect(page.getByText('Сессия закончилась')).toBeVisible();
    await good.release();
    await expect(page.getByText('Сессия закончилась')).toBeVisible();

    await comeBack(page);
    const before = await checks.nth(3, 401);
    await signIn(await context.newPage(), author); // the same person, from another tab
    await comeBack(page);
    const after = await checks.nth(4, 200);
    await after.release();
    await expect(signedIn(page)).toBeVisible();
    await before.release();
    await expect(signedIn(page)).toBeVisible();
  });

  test('ответ на выход опоздал, а в соседней вкладке уже вошёл другой: его экран на месте', async ({
    page,
    context,
    author,
    newUser,
  }) => {
    await signIn(page, author, '/tasks/new');
    const leaving = await holdAnswers(page, '/api/auth/logout');
    await signedIn(page).click();
    const late = await leaving.nth(1, 204);
    await signIn(await context.newPage(), await newUser('initiator', NAME));
    await comeBack(page);
    await expect(page.getByRole('banner')).toContainText(NAME);
    await late.release();
    await expect(page.getByRole('banner')).toContainText(NAME);
  });
});

test.describe('форма', () => {
  test('ошибки сервера показаны у полей, ввод сохранён', async ({ page, stack, author }) => {
    await signIn(page, author, '/tasks/new');
    await fillForm(page, { title: '   ', object_code: 'К'.repeat(51) });
    await submitButton(page).click();
    await expect(page.getByLabel('Тема')).toHaveAccessibleDescription(/Заполните поле/);
    await expect(page.getByLabel('Тема')).toBeFocused();
    await expect(page.getByLabel('Код объекта')).toHaveAccessibleDescription(
      /Не больше 50 символов/,
    );
    await expect(page.getByLabel('Что сделать')).not.toHaveAttribute('aria-invalid', 'true');
    await expectForm(page, { ...FIELDS, title: '   ', object_code: 'К'.repeat(51) });
    expect(await tasksOf(stack, author)).toHaveLength(0);
  });

  test('длина считается в символах, а не в единицах UTF-16', async ({ page, stack, author }) => {
    await signIn(page, author, '/tasks/new');
    await fillForm(page, { title: '🔧'.repeat(201) });
    await expect(page.getByText('201 из 200')).toBeVisible();
    await submitButton(page).click();
    await expect(page.getByLabel('Тема')).toHaveAccessibleDescription(/Не больше 200 символов/);
    await page.getByLabel('Тема').fill('🔧'.repeat(200));
    await expect(page.getByText('200 из 200')).toBeVisible();
    await submitButton(page).click();
    await expect(page).toHaveURL(card);
    expect((await tasksOf(stack, author))[0]?.title).toBe('🔧'.repeat(200));
  });

  test('всё доступно с клавиатуры', async ({ page, author }) => {
    await page.goto('/tasks/new');
    await page.getByLabel('Логин').focus();
    await page.keyboard.type(author.login);
    await page.keyboard.press('Tab');
    await page.keyboard.type('demo');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Новое задание' })).toBeFocused();
    for (const text of [FIELDS.title, FIELDS.object_code, 'Осмотреть']) {
      await page.keyboard.press('Tab');
      await page.keyboard.type(text);
    }
    await page.keyboard.press('Tab');
    await expect(submitButton(page)).toBeFocused();
    const outline = await submitButton(page).evaluate((b) => getComputedStyle(b).outlineStyle);
    expect(outline).toBe('solid');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(card);
    await expect(page.getByRole('heading', { name: FIELDS.title })).toBeFocused();
  });
});

test.describe('исход задания', () => {
  test('отклонено, исправлено, выполнено', async ({ page, stack, author }) => {
    await signIn(page, author, '/tasks/new');
    await fillForm(page, { object_code: 'OBJ-0000' });
    await submitButton(page).click();
    await expect(page.getByText('Отклонено внешней системой')).toBeVisible();
    const original = page.url();
    await page.getByRole('link', { name: 'Создать исправленное' }).click();
    await expectForm(page, { ...FIELDS, object_code: 'OBJ-0000' });

    // a correction has a draft of its own, and it survives a reload
    await page.getByLabel('Код объекта').fill('OBJ-1002');
    await page.reload();
    await expectForm(page, { ...FIELDS, object_code: 'OBJ-1002' });
    await page.goto('/tasks/new');
    await expectForm(page, { title: '', object_code: '', instructions: '' });
    await page.goto(`${original}/correct`);
    await submitButton(page).click();

    await expect(page).toHaveURL(card);
    await expect(page.getByText('Выполнено', { exact: true })).toBeVisible();
    await expect(page.getByText('Работы на объекте OBJ-1002 выполнены')).toBeVisible();
    const correction = new URL(page.url()).pathname;
    const tasks = await tasksOf(stack, author);
    expect(tasks).toHaveLength(2);
    expect(tasks[1]?.corrects_task_id).toBe(tasks[0]?.id);

    await page.getByRole('link', { name: 'Исходное задание' }).click();
    await expect(page).toHaveURL(original);
    await expect(page.getByRole('link', { name: 'Исправленное задание' })).toHaveAttribute(
      'href',
      correction,
    );
    await expect(page.getByRole('link', { name: 'Создать исправленное' })).toHaveCount(0);
    await page.goto(`${original}/correct`);
    await expect(page.getByRole('link', { name: 'Исправленное задание' })).toBeVisible();
    await expect(submitButton(page)).toHaveCount(0);
  });

  test('исправление дошло без ответа, текст изменили: ссылка на созданное, второго не предлагаем', async ({
    page,
    stack,
    author,
  }) => {
    const id = await insertTask(stack, author, 'Исходное', STATES.failed);
    await signIn(page, author, `/tasks/${id}/correct`);
    await page.route('**/api/tasks', async (route) => {
      await route.fetch();
      await route.abort('connectionreset');
    });
    await submitButton(page).click();
    await expect(problemOf(page)).toContainText('уже могло быть создано');
    await page.unrouteAll();
    await page.getByLabel('Тема').fill('Исправлено ещё раз');
    await submitButton(page).click();
    const notice = problemOf(page);
    await expect(notice).toContainText('с прежним текстом');
    await expect(notice.getByRole('button')).toHaveCount(0);
    const correction = (await tasksOf(stack, author)).find((t) => t.corrects_task_id === id);
    await expect(notice.getByRole('link')).toHaveAttribute('href', `/tasks/${correction?.id}`);
    expect(await tasksOf(stack, author)).toHaveLength(2);
  });

  test('другой пользователь вошёл в соседней вкладке: черновик не уходит от его имени', async ({
    page,
    context,
    author,
    newUser,
  }) => {
    await signIn(page, author, '/tasks/new');
    await fillForm(page, { title: 'Личное поручение' });
    const other = await context.newPage();
    await other.goto('/tasks');
    await other.getByRole('button', { name: 'Выйти' }).click();
    await submitLogin(other, await newUser());
    await expect(other.getByRole('heading', { name: 'Мои задания' })).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expectForm(page, { title: '', object_code: '', instructions: '' });
  });

  test('зелёная отметка есть только у «Выполнено»', async ({ page, stack, author }) => {
    const ids: Record<string, string> = {};
    for (const [code, state] of Object.entries(STATES)) {
      ids[code] = await insertTask(stack, author, `Задание ${code}`, state);
    }
    expect(Object.keys(ids).sort()).toEqual([...STATUS_CODES].sort());
    await openOverdue(stack, ids.overdue as string);

    /** The status element as a person sees it: its text, a check mark, anything green. */
    const look = (scope: ReturnType<Page['locator']>) =>
      scope.locator('.status').evaluate((el) => ({
        text: el.textContent ?? '',
        check: /[✓✔✅]/u.test(el.textContent ?? ''),
        green: [el, ...el.querySelectorAll('*')].some((node) => {
          const s = getComputedStyle(node);
          return [s.color, s.backgroundColor, s.borderLeftColor].some((c) => {
            const [r = 0, g = 0, b = 0, a = 1] = (c.match(/[\d.]+/g) ?? []).map(Number);
            return a > 0 && g > r + 8 && g > b + 8;
          });
        }),
      }));

    await signIn(page, author);
    await expect(rows(page)).toHaveCount(STATUS_CODES.length);
    for (const code of STATUS_CODES) {
      const success = code === 'succeeded';
      expect(await look(rowOf(page, `Задание ${code}`)), code).toMatchObject({
        check: success,
        green: success,
      });
    }
    for (const code of STATUS_CODES) {
      const success = code === 'succeeded';
      await page.goto(`/tasks/${ids[code]}`);
      const seen = await look(page.locator('main'));
      expect(seen, `карточка ${code}`).toMatchObject({ check: success, green: success });
      expect(seen.text.length).toBeGreaterThan(5);
      expect(await page.locator('main').innerText()).toMatch(
        {
          rejected: /создайте исправленное/i,
          failed: /создайте исправленное/i,
          released: /обратитесь к оператору/i,
        }[code as string] ?? /ничего делать не нужно/i,
      );
    }
  });

  test('снятое с контроля: к оператору, без «Создать исправленное»', async ({
    page,
    stack,
    author,
  }) => {
    const id = await insertTask(stack, author, 'Снятое', STATES.released);
    await signIn(page, author, `/tasks/${id}`);
    await expect(page.getByText('оператор снял задание с контроля')).toBeVisible();
    await expect(page.getByText('Обратитесь к оператору')).toBeVisible();
    await expect(page.getByText('может привести ко второму исполнению')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Создать исправленное' })).toHaveCount(0);
    await page.goto(`/tasks/${id}/correct`);
    await expect(page.getByText('Исправить можно только')).toBeVisible();
    await expect(submitButton(page)).toHaveCount(0);
  });

  test('разметка в тексте задания выводится текстом', async ({ page, client, author }) => {
    const title = '<img src=x onerror="window.hacked=1">';
    await client.post('/api/tasks', {
      title,
      object_code: 'OBJ-1001',
      instructions: `<script>window.hacked=1</script>${title}`,
      idempotency_key: crypto.randomUUID(),
    });
    await signIn(page, author);
    await page.getByRole('link', { name: title }).click();
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    await expect(page.getByText('<script>window.hacked=1</script>')).toBeVisible();
    await expect(page.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => 'hacked' in window)).toBe(false);
  });

  test('новый адрес никогда не показывает прежнее задание', async ({ page, stack, author }) => {
    const [a, b] = [
      await insertTask(stack, author, 'Первое', STATES.failed),
      await insertTask(stack, author, 'Второе', STATES.failed),
    ];
    // what is on the screen at the moment the next task is asked for
    await page.addInitScript(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      const original = window.fetch;
      window.fetch = (...args) => {
        const field = document.querySelector<HTMLInputElement>('#title');
        const text = document.querySelector('main')?.textContent ?? '';
        seen.push(`${location.pathname} ${args[0]} ${text} ${field?.value ?? ''}`);
        return original(...args);
      };
    });
    for (const suffix of ['', '/correct']) {
      await signInOrOpen(page, author, `/tasks/${a}${suffix}`);
      await expect(page.getByText('Первое').first()).toBeVisible();
      await page.evaluate((path) => {
        history.pushState({}, '', path);
        window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
      }, `/tasks/${b}${suffix}`);
      await expect(page.getByText('Второе').first()).toBeVisible();
      const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
      const asked = seen.filter((s) => s.startsWith(`/tasks/${b}${suffix} /api/tasks/${b}`));
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.filter((s) => s.includes('Первое'))).toEqual([]);
    }
  });

  test('чужое и несуществующее задание: не найдено', async ({ page, stack, author, newUser }) => {
    const foreign = await insertTask(stack, await newUser(), 'Чужое');
    await signIn(page, author, `/tasks/${foreign}`);
    await expect(page.getByRole('heading', { name: 'Задание не найдено' })).toBeVisible();
  });
});

test.describe('список', () => {
  test('пусто, поиск и отбор по состоянию', async ({ page, stack, author }) => {
    await signIn(page, author);
    await expect(page.getByText('Заданий пока нет')).toBeVisible();
    await insertTask(stack, author, 'Покраска забора', STATES.succeeded);
    await insertTask(stack, author, 'Осмотр крыши', STATES.accepted);
    await expect(rows(page)).toHaveCount(2); // by itself, at the next refresh

    await page.getByLabel('Поиск').fill('КРЫШИ');
    await expect(rows(page)).toHaveCount(1);
    await expect(rowOf(page, 'Осмотр крыши')).toBeVisible();
    const filter = page.getByLabel('Состояние');
    await filter.selectOption('succeeded');
    await expect(page.getByText('Ничего не найдено')).toBeVisible();
    await page.reload(); // the filters are in the address
    await expect(page.getByLabel('Поиск')).toHaveValue('КРЫШИ');
    await page.getByLabel('Поиск').fill('');
    await expect(rowOf(page, 'Покраска забора')).toBeVisible();
    await expect(rows(page)).toHaveCount(1);
    const values = await filter
      .locator('option')
      .evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value));
    expect(values.filter(Boolean).sort()).toEqual([...STATUS_CODES].sort());
  });

  test('обновление не теряет страницы, прокрутку и фокус', async ({ page, stack, author }) => {
    const start = Date.now() - 3_600_000;
    for (let i = 0; i < 120; i++) {
      await insertTask(
        stack,
        author,
        `Задание №${i}.`,
        STATES.accepted,
        new Date(start + i * 1000),
      );
    }
    await signIn(page, author);
    await expect(rows(page)).toHaveCount(50);
    const more = page.getByRole('button', { name: 'Показать ещё' });
    await more.click();
    await expect(rows(page)).toHaveCount(100);
    await more.click();
    await expect(rows(page)).toHaveCount(120);
    await expect(more).toHaveCount(0);

    const link = page.getByRole('link', { name: 'Задание №5.' });
    await link.focus();
    await link.scrollIntoViewIfNeeded();
    const top = () => link.evaluate((el) => Math.round(el.getBoundingClientRect().top));
    const before = await top();
    await insertTask(stack, author, 'Самое новое', STATES.accepted);
    await stack.appOwnerDb.query(
      `UPDATE operations SET delivery = 'needs_help'
       FROM tasks t WHERE t.id = task_id AND t.author_id = $1 AND t.title = 'Задание №5.'`,
      [author.id],
    );
    await expect(rowOf(page, 'Самое новое')).toHaveCount(1);
    await expect(rowOf(page, 'Задание №5.')).toContainText('разбирается оператор');
    await expect(rows(page)).toHaveCount(121);
    const titles = await rows(page).getByRole('link').allInnerTexts();
    expect(new Set(titles).size).toBe(121);
    await expect(link).toBeFocused();
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
  });

  test('сбой обновления: данные остаются, есть пометка, потом она уходит', async ({
    page,
    stack,
    author,
  }) => {
    const id = await insertTask(stack, author, 'Видно всегда', STATES.accepted);
    for (const path of ['/tasks', `/tasks/${id}`]) {
      if (path === '/tasks') await signIn(page, author);
      else await page.goto(path);
      await expect(page.getByText('Видно всегда')).toBeVisible();
      await page.route('**/api/tasks**', (route) => route.abort());
      await page.route('**/api/tasks/*', (route) => route.abort());
      const stale = page.getByText('могут быть устаревшими');
      await expect(stale).toBeVisible();
      await expect(page.getByText('Видно всегда')).toBeVisible();
      await page.unrouteAll();
      await expect(stale).toHaveCount(0);
    }
  });

  test('первая загрузка не удалась: ошибка с повтором, а не пустой список', async ({
    page,
    author,
  }) => {
    await page.route('**/api/tasks**', (route) => route.abort());
    await signIn(page, author);
    await expect(page.getByText('Не удалось загрузить')).toBeVisible();
    await expect(page.getByText('Заданий пока нет')).toHaveCount(0);
    await page.unrouteAll();
    await page.getByRole('button', { name: 'Повторить' }).click();
    await expect(page.getByText('Заданий пока нет')).toBeVisible();
  });

  test('скрытая вкладка не опрашивает сервер', async ({ page, author }) => {
    await signIn(page, author);
    let requests = 0;
    page.on('request', (r) => {
      if (r.url().includes('/api/tasks')) requests += 1;
    });
    const setVisibility = (value: string) =>
      page.evaluate((v) => {
        Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
        Object.defineProperty(document, 'hidden', { value: v === 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }, value);
    await expect.poll(() => requests).toBeGreaterThanOrEqual(2);
    await setVisibility('hidden');
    await page.waitForTimeout(500); // a request on the way may finish
    requests = 0;
    await page.waitForTimeout(7000);
    expect(requests).toBe(0);
    await setVisibility('visible');
    await expect.poll(() => requests, { timeout: 1500 }).toBeGreaterThanOrEqual(1);
  });

  test('сессия закончилась при обновлении: вход и назад в то же место', async ({
    page,
    stack,
    author,
  }) => {
    const id = await insertTask(stack, author, 'Карточка', STATES.accepted);
    await signIn(page, author, `/tasks/${id}`);
    await stack.appOwnerDb.query('DELETE FROM sessions WHERE user_id = $1', [author.id]);
    await expect(page).toHaveURL(/\/login/);
    await submitLogin(page, author);
    await expect(page).toHaveURL(new RegExp(`/tasks/${id}$`));
    await expect(page.getByRole('heading', { name: 'Карточка' })).toBeVisible();
  });
});

test.describe('отчёт', () => {
  test('местные даты, последний день целиком, только подтверждённые', async ({
    page,
    stack,
    author,
    newUser,
  }) => {
    // Vladivostok is UTC+10: the local day 10 March is [9 March 14:00Z, 10 March 14:00Z)
    const done = (title: string, at: string) =>
      insertTask(stack, author, title, { ...STATES.succeeded, confirmed_at: new Date(at) });
    await done('Накануне', '2026-03-09T13:59:59.999Z');
    await done('Первая минута', '2026-03-09T14:00:00Z');
    await done('Последняя минута', '2026-03-11T13:59:59.999Z');
    await done('На следующий день', '2026-03-11T14:00:00Z');
    await insertTask(stack, author, 'Неуспех', {
      ...STATES.failed,
      confirmed_at: new Date('2026-03-10T00:00:00Z'),
    });
    await insertTask(stack, await newUser(), 'Чужое', {
      ...STATES.succeeded,
      confirmed_at: new Date('2026-03-10T00:00:00Z'),
    });

    await signIn(page, author, '/report');
    await page.getByLabel('С даты').fill('2026-03-10');
    await page.getByLabel('По дату').fill('2026-03-11');
    await expect(page.getByText('Выполнено заданий: 2')).toBeVisible();
    expect(await rows(page).getByRole('link').allInnerTexts()).toEqual([
      'Последняя минута',
      'Первая минута',
    ]);
    await expect(rowOf(page, 'Первая минута')).toContainText('10.03.2026, 00:00');

    await page.getByLabel('С даты').fill('2026-03-12');
    await expect(page.getByText('Начало периода позже конца')).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await page.getByLabel('По дату').fill('2026-03-12');
    await expect(page.getByText('Выполнено заданий: 1')).toBeVisible();
    await page.getByLabel('С даты').fill('2026-03-13');
    await page.getByLabel('По дату').fill('2026-03-13');
    await expect(page.getByText('За этот период подтверждённых выполнений нет')).toBeVisible();
  });
});

test.describe('отчёт в дни перевода часов', () => {
  test.use({ timezoneId: 'Europe/Berlin' });

  for (const { day, hours, from, to } of [
    { day: '2026-03-29', hours: 23, from: '2026-03-28T23:00:00Z', to: '2026-03-29T22:00:00Z' },
    { day: '2026-10-25', hours: 25, from: '2026-10-24T22:00:00Z', to: '2026-10-25T23:00:00Z' },
  ]) {
    test(`${day}: ${hours} ч, ни часом больше или меньше`, async ({ page, stack, author }) => {
      const [start, end] = [Date.parse(from), Date.parse(to)];
      expect((end - start) / 3_600_000).toBe(hours);
      for (const [title, at] of [
        ['До начала', start - 1],
        ['В начале', start],
        ['В конце', end - 1],
        ['После конца', end],
      ] as const) {
        await insertTask(stack, author, title, {
          ...STATES.succeeded,
          confirmed_at: new Date(at),
        });
      }
      await signIn(page, author, `/report?from=${day}&to=${day}`);
      await expect(page.getByText('Выполнено заданий: 2')).toBeVisible();
      expect(await rows(page).getByRole('link').allInnerTexts()).toEqual(['В конце', 'В начале']);
    });
  }
});
