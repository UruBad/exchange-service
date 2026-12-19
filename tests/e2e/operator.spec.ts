import { randomUUID } from 'node:crypto';
import type { Browser, Locator, Page } from '@playwright/test';
import { type Client, loginAs } from '../support/client.js';
import { applicationIsBlocked } from '../support/locks.js';
import { technicalWords } from '../support/plain.js';
import type { Stack } from '../support/stack.js';
import {
  test as base,
  cleanStack,
  emulatorOf,
  expect,
  FIELDS,
  signIn,
  startWorker,
  stopWorker,
  submitLogin,
  type User,
} from './support.js';

const OLGA = 'Ольга Первая';
const OLEG = 'Олег Второй';

type Ids = { task: string; id: string };
type World = ReturnType<typeof worldOf>;

/** Real operations brought to trouble by the emulator's failure modes. */
function worldOf(stack: Stack, client: Client) {
  const emulator = emulatorOf(stack);
  const stored = async (id: string) =>
    (await stack.appOwnerDb.query('SELECT * FROM operations WHERE id = $1', [id])).rows[0];
  const create = async (title: string, over: object = {}): Promise<Ids> => {
    const input = { ...FIELDS, title, confirm_similar: true, ...over };
    const reply = await client.post('/api/tasks', { ...input, idempotency_key: randomUUID() });
    expect(reply.status).toBe(201);
    const task = (reply.body as { id: string }).id;
    const { rows } = await stack.appOwnerDb.query('SELECT id FROM operations WHERE task_id = $1', [
      task,
    ]);
    return { task, id: rows[0].id };
  };
  const executed = async (id: string) => {
    const status = 'SELECT status FROM operations WHERE operation_id = $1';
    await expect
      .poll(async () => (await stack.emulatorDb.query(status, [id])).rows[0]?.status)
      .toBe('succeeded');
  };
  const needsHelp = (id: string) =>
    expect.poll(async () => (await stored(id)).delivery, { timeout: 20_000 }).toBe('needs_help');
  return {
    ...emulator,
    stored,
    create,
    needsHelp,
    /** Finished there, whatever we know of it. */
    executed,
    /** The external system is down for longer than all attempts; it is back when this returns. */
    async stuck(...titles: string[]): Promise<Ids[]> {
      await emulator.turnOn('unavailable');
      const all = await Promise.all(titles.map((title) => create(title)));
      for (const { id } of all) await needsHelp(id);
      await emulator.turnOff();
      return all;
    },
    /** Executed there, and neither an answer nor an event has reached us. */
    async answerLost(title: string): Promise<Ids> {
      await emulator.turnOn('lose_response_after_execution');
      await emulator.withholdEvents();
      const ids = await create(title);
      await needsHelp(ids.id);
      await executed(ids.id);
      await emulator.turnOff();
      return ids;
    },
    async succeeded(title: string, over: object = {}): Promise<Ids> {
      const ids = await create(title, over);
      await expect.poll(async () => (await stored(ids.id)).execution).toBe('succeeded');
      return ids;
    },
    /** No failure mode changes an outcome: the other side changes its mind in its own database. */
    contradict: (id: string) =>
      stack.emulatorDb.query(
        `UPDATE operations SET status = 'failed', version = version + 1, result = NULL,
                error = '{"code":"E7","message":"акт отозван"}' WHERE operation_id = $1`,
        [id],
      ),
    allowed: async (operator: Client, id: string) =>
      ((await operator.get(`/api/operator/operations/${id}`)).body as { allowed_actions: string[] })
        .allowed_actions,
    /** Another operator, who works over the API. */
    async act(operator: Client, id: string, command: string, reason = 'решено') {
      const { body } = await operator.get(`/api/operator/operations/${id}`);
      const { row_version, open_discrepancies } = body as {
        row_version: number;
        open_discrepancies: string[];
      };
      const reply = await operator.post(`/api/operator/operations/${id}/${command}`, {
        row_version,
        reason,
        ...(command === 'release' && { seen_discrepancies: open_discrepancies }),
      });
      expect(reply.status, command).toBe(200);
    },
    async reconcile(operator: Client) {
      expect((await operator.post('/api/operator/reconciliation/runs', {})).status).toBe(202);
      const state = async () =>
        (
          await stack.appOwnerDb.query(
            'SELECT status FROM reconciliation_runs ORDER BY created_at DESC LIMIT 1',
          )
        ).rows[0].status;
      await expect.poll(state).toMatch(/completed|failed/);
    },
    discrepancies: async (id: string) =>
      (
        await stack.appOwnerDb.query(
          'SELECT * FROM discrepancies WHERE external_operation_id = $1 ORDER BY opened_at',
          [id],
        )
      ).rows,
  };
}

/** `olga` uses the page, `oleg` is a second operator. */
const test = base.extend<{ world: World; olga: User; oleg: User; second: Client }>({
  world: async ({ stack, client }, use) => {
    await cleanStack(stack);
    await use(worldOf(stack, client));
    await emulatorOf(stack).turnOff();
  },
  olga: async ({ newUser }, use) => use(await newUser('operator', OLGA)),
  oleg: async ({ newUser }, use) => use(await newUser('operator', OLEG)),
  second: async ({ stack, oleg }, use) => use(await loginAs(stack, oleg.login)),
});

const rows = (page: Page) => page.locator('tbody tr');
const rowOf = (page: Page, text: string) => rows(page).filter({ hasText: text });
const cardPath = (id: string) => `/operator/operations/${id}`;
const todo = (page: Page) => page.getByRole('region', { name: 'Что сделать' });
const sign = (page: Page, name: 'Доставка' | 'Исполнение' | 'Контроль') =>
  page.getByRole('region', { name: 'Состояние' }).locator(`dt:text-is("${name}") + dd`);
const press = (page: Page, name: string) => todo(page).getByRole('button', { name }).click();
/** What has come of an action. */
const told = (page: Page) => page.getByRole('main').getByRole('group').first();
const dialog = (page: Page) => page.getByRole('dialog');
const reasonField = (page: Page) => dialog(page).getByLabel('Причина');
const confirmButton = (page: Page, name: string) => dialog(page).getByRole('button', { name });
const openFromQueue = async (page: Page, title: string) => {
  await rowOf(page, title).getByRole('link', { name: title }).first().click();
  await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
};
const gone = async (page: Page, title: string) => {
  await page.getByRole('link', { name: 'Очередь проблем' }).click();
  await expect(page.getByRole('heading', { name: 'Очередь проблем' })).toBeVisible();
  await expect(page.getByText('Загружаем…')).toHaveCount(0);
  await expect(rowOf(page, title)).toHaveCount(0);
};
const done = async (page: Page) => {
  await expect(sign(page, 'Исполнение').locator('.status[data-tone=success]')).toContainText(
    'Выполнено',
  );
  await expect(sign(page, 'Исполнение')).toContainText('выполнены');
};
/** POST requests of the page to one address. */
const postsTo = (page: Page, part: string) => {
  const bodies: Record<string, unknown>[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes(part)) bodies.push(r.postDataJSON());
  });
  return bodies;
};

/** Holds one command: the answer to it, or the request itself, until `release`. */
async function hold(page: Page, part: string, what: 'answer' | 'request' = 'answer') {
  let release = () => {};
  const gate = new Promise<void>((ok) => {
    release = ok;
  });
  let held = 0;
  await page.route(`**/${part}`, async (route) => {
    const response = what === 'answer' ? await route.fetch() : undefined;
    held += 1;
    await gate;
    await (response ? route.fulfill({ response }) : route.continue());
  });
  return { release, held: () => expect.poll(() => held).toBe(1) };
}
/** Two refreshes and a bit. */
const twoRefreshes = (page: Page) => page.waitForTimeout(6500);

/** All that is read without opening anything, apart from the body of a message. */
const firstView = (page: Page) =>
  page.locator('main').evaluate((main) => {
    const texts: string[] = [];
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const at = walker.currentNode.parentElement;
      const hidden = at?.closest('pre') || (at?.closest('details') && !at.closest('summary'));
      if (!hidden) texts.push(walker.currentNode.textContent ?? '');
    }
    return texts.join('\n');
  });

test.describe('от очереди до итога', () => {
  test('потеря ответа: запрос состояния приносит результат', async ({ page, olga, world }) => {
    const { task, id } = await world.answerLost('Потерян ответ');
    await signIn(page, olga, '/operator');
    const row = rowOf(page, 'Потерян ответ');
    await expect(row).toContainText('Автоматические попытки кончились (3)');
    await expect(row).toContainText(/меньше минуты|мин/);
    await expect(row).not.toContainText(/needs_help|transient|[{}]/);
    await openFromQueue(page, 'Потерян ответ');
    await expect(sign(page, 'Доставка')).toContainText('Нужна помощь');
    await expect(sign(page, 'Исполнение')).toContainText('Не подтверждено');
    await expect(rowOf(page, 'Временный сбой')).toHaveCount(3);

    await press(page, 'Запросить состояние');
    await expect(told(page)).toContainText('новое состояние, оно применено');
    await expect(told(page)).toContainText('исполнение — выполнено');
    await expect(told(page)).toBeFocused();
    await done(page);
    await expect(rowOf(page, 'Состояние обновлено')).toContainText(OLGA);
    await gone(page, 'Потерян ответ');
    expect(await world.executions(task)).toHaveLength(1);
    expect((await world.stored(id)).execution).toBe('succeeded');
  });

  test('долгая недоступность: повтор после восстановления', async ({ page, olga, world }) => {
    const [ids] = (await world.stuck('Долгий сбой')) as [Ids];
    await signIn(page, olga, '/operator');
    await expect(rowOf(page, 'Долгий сбой')).toContainText(
      'Повторите отправку, когда внешняя система снова доступна',
    );
    await openFromQueue(page, 'Долгий сбой');
    await expect(todo(page)).toContainText('Повторите отправку');
    await press(page, 'Повторить отправку');
    await expect(told(page)).toContainText('доставка — ждёт отправки');
    await done(page); // by itself, at a refresh
    await expect(rowOf(page, 'Повтор отправки')).toContainText(OLGA);
    await gone(page, 'Долгий сбой');
    expect(await world.executions(ids.task)).toHaveLength(1);
  });

  test('неразборчивый ответ: причина словами, сам ответ только в технических данных', async ({
    page,
    olga,
    world,
  }) => {
    await world.turnOn('malformed_response', 1);
    await world.withholdEvents();
    const { id } = await world.create('Странный ответ');
    await world.needsHelp(id);
    await world.executed(id);
    await signIn(page, olga, '/operator');
    await expect(rowOf(page, 'Странный ответ')).toContainText('не разобрать');
    await openFromQueue(page, 'Странный ответ');
    await expect(page.getByText('<html>accepted')).toBeHidden();
    await expect(page.getByText(id)).toBeHidden();
    await page.getByText('Технические данные').click();
    await expect(page.getByText('<html>accepted')).toBeVisible();
    await expect(page.getByText(id)).toBeVisible();
    await press(page, 'Запросить состояние');
    await done(page);
    await gone(page, 'Странный ответ');
  });

  test('неразборчивое событие: сообщение прочитано, состояние запрошено, сообщение закрыто', async ({
    page,
    olga,
    world,
    stack,
  }) => {
    await world.turnOn('malformed_event', 1);
    const { id } = await world.create('Битое событие');
    await expect.poll(async () => (await world.stored(id)).execution).toBe('running');
    await signIn(page, olga, '/operator');
    // half of a JSON names no operation that we could read
    const row = rowOf(page, 'Текст сообщения не разобрать');
    await expect(row).toContainText('затем закройте его');
    await row.getByRole('link', { name: 'Прочитать сообщение' }).click();
    await expect(page.locator('pre')).toContainText(id);

    await page.getByRole('link', { name: 'Все операции' }).click();
    await page.getByRole('link', { name: 'Битое событие' }).click();
    await press(page, 'Запросить состояние');
    await done(page);

    await page.getByRole('link', { name: 'Очередь проблем' }).click();
    await page.getByRole('link', { name: 'Прочитать сообщение' }).click();
    await page.getByRole('button', { name: 'Закрыть сообщение' }).click();
    await expect(dialog(page)).toContainText('применено не будет');
    await reasonField(page).fill('состояние получено запросом');
    await confirmButton(page, 'Закрыть сообщение').click();
    await expect(told(page)).toContainText(OLGA);
    await expect(page.getByRole('region', { name: 'Разобрано' })).toContainText(
      'состояние получено запросом',
    );
    await gone(page, 'Текст сообщения не разобрать');
    const { rows: events } = await stack.appOwnerDb.query(
      `SELECT close_reason FROM inbox_events WHERE disposition = 'quarantined'`,
    );
    expect(events).toEqual([{ close_reason: 'состояние получено запросом' }]);
  });

  test('противоречие: стороны видны рядом, закрытие не меняет «Выполнено»', async ({
    page,
    olga,
    world,
  }) => {
    const { id } = await world.succeeded('Спорный итог');
    await world.contradict(id);
    await signIn(page, olga, '/operator/reconciliation');
    await page.getByRole('button', { name: 'Запустить сверку' }).click();
    await expect(told(page)).toContainText('Запрос на сверку принят');
    await expect(rowOf(page, OLGA)).toContainText('Завершена');
    await expect(rowOf(page, OLGA)).toContainText('новых расхождений 1');
    await page.getByRole('link', { name: 'Очередь проблем' }).click();
    await expect(rowOf(page, 'Спорный итог')).toContainText('противоречат нашим');
    await openFromQueue(page, 'Спорный итог');
    const found = page.getByRole('region', { name: 'Расхождения' });
    await expect(found.getByText('акт отозван')).toBeHidden();
    await found.getByText('Сравнить сведения').click();
    await expect(found).toContainText('акт отозван (код E7)');
    await expect(found).toContainText('Выполнено');
    await found.getByRole('button', { name: 'Закрыть расхождение' }).click();
    await expect(dialog(page)).toContainText('состояние операции не изменится');
    await reasonField(page).fill('акт подтверждён по телефону');
    await confirmButton(page, 'Закрыть расхождение').click();
    await expect(told(page)).toContainText('акт подтверждён по телефону');
    await expect(found).toContainText(`${OLGA}, `);
    await done(page);
    await gone(page, 'Спорный итог');

    await page.getByRole('link', { name: 'Сверка' }).click();
    await expect(page.getByText('Таких расхождений нет')).toBeVisible();
    await page.getByLabel('Состояние').selectOption('closed');
    await expect(rowOf(page, 'акт подтверждён по телефону')).toContainText('Закрыто');
  });

  test('потерянный результат: «просрочен» в очереди, запрос состояния закрывает', async ({
    page,
    olga,
    world,
    second,
  }) => {
    await world.turnOn('drop_event', 1);
    const { id } = await world.create('Пропал результат');
    await expect.poll(async () => (await world.stored(id)).execution).toBe('running');
    await new Promise((ok) => setTimeout(ok, 1600)); // RESULT_OVERDUE_MS
    await world.turnOn('unavailable'); // otherwise the reconciliation would bring the result itself
    await world.reconcile(second);
    await world.turnOff();
    await signIn(page, olga, '/operator');
    const row = rowOf(page, 'Пропал результат');
    await expect(row).toContainText('результат не пришёл в срок');
    await expect(row).toContainText('Запросите состояние');
    await openFromQueue(page, 'Пропал результат');
    await press(page, 'Запросить состояние');
    await done(page);
    await expect(page.getByRole('region', { name: 'Расхождения' })).toContainText(
      'Получен итог исполнения',
    );
    await gone(page, 'Пропал результат');
  });
});

test.describe('снять с контроля и вернуть', () => {
  test('без причины невозможно; поздний результат приходит и к снятой', async ({
    page,
    olga,
    world,
  }) => {
    const { id } = await world.answerLost('Снимаемая');
    const posts = postsTo(page, '/release');
    await signIn(page, olga, cardPath(id));
    await press(page, 'Снять с контроля');
    await expect(dialog(page)).toHaveAccessibleName('Снять операцию с контроля?');
    await expect(dialog(page)).toHaveAccessibleDescription(
      /уйдёт из очереди.*исполнение во внешней системе это не отменит/,
    );
    for (const empty of ['', '   \n ']) {
      await reasonField(page).fill(empty);
      await confirmButton(page, 'Снять с контроля').click();
      await expect(reasonField(page)).toHaveAccessibleDescription(/Укажите причину/);
      await expect(reasonField(page)).toBeFocused();
    }
    await reasonField(page).fill('я'.repeat(1001));
    await expect(dialog(page)).toContainText('1001 из 1000');
    await confirmButton(page, 'Снять с контроля').click();
    await expect(reasonField(page)).toHaveAccessibleDescription(/Не больше 1000 символов/);
    expect(posts).toHaveLength(1); // only the long one was for the server to judge
    expect((await world.stored(id)).control).toBe('active');

    await reasonField(page).fill('исполнитель подтвердил устно');
    await confirmButton(page, 'Снять с контроля').click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(told(page)).toContainText('контроль — снято с контроля');
    await expect(sign(page, 'Контроль')).toContainText('Причина: исполнитель подтвердил устно');
    await expect(sign(page, 'Исполнение')).toContainText('Не подтверждено');
    await expect(rowOf(page, 'исполнитель подтвердил устно')).toContainText(OLGA);

    await world.releaseEvents(id);
    await done(page);
    await expect(sign(page, 'Контроль')).toContainText('Снято с контроля');
    await gone(page, 'Снимаемая');
  });

  test('вернуть: причина обязательна, операция снова в очереди, отправки нет', async ({
    page,
    olga,
    world,
    second,
  }) => {
    const [{ id }] = (await world.stuck('Возвращаемая')) as [Ids];
    await world.act(second, id, 'release');
    const posts = postsTo(page, '/return');
    await signIn(page, olga, cardPath(id));
    await press(page, 'Вернуть на контроль');
    await expect(dialog(page)).toHaveAccessibleDescription(/повторной отправки не будет/);
    await confirmButton(page, 'Вернуть на контроль').click();
    await expect(reasonField(page)).toHaveAccessibleDescription(/Укажите причину/);
    expect(posts).toHaveLength(0);
    await reasonField(page).fill('нужно дожать');
    await confirmButton(page, 'Вернуть на контроль').click();
    await expect(told(page)).toContainText('контроль — активно');
    await page.getByRole('link', { name: 'Очередь проблем' }).click();
    await expect(rowOf(page, 'Возвращаемая')).toBeVisible();
    expect((await world.stored(id)).delivery).toBe('needs_help');
  });

  test('расхождение открылось при открытом окне: 409, операция в очереди, решение заново', async ({
    page,
    olga,
    world,
    second,
    stack,
  }) => {
    const { id } = await world.answerLost('Новое расхождение');
    const posts = postsTo(page, '/release');
    await signIn(page, olga, cardPath(id));
    await press(page, 'Снять с контроля');
    await reasonField(page).fill('разберёмся позже');

    await stack.emulatorDb.query(
      `UPDATE operations SET reference = 'чужое поручение' WHERE operation_id = $1`,
      [id],
    );
    const version = (await world.stored(id)).row_version;
    await world.reconcile(second);
    expect((await world.stored(id)).row_version).toBe(version); // the version alone would not tell
    // the card behind the dialog already knows, and the dialog must not
    const behind = page.locator('td').filter({ hasText: 'Содержание задания во внешней системе' });
    await expect(behind).toHaveCount(1);
    await expect(dialog(page)).not.toContainText('Содержание задания');
    await expect(reasonField(page)).toBeFocused();
    await expect(reasonField(page)).toHaveValue('разберёмся позже');

    await confirmButton(page, 'Снять с контроля').click();
    await expect(told(page)).toContainText(/Запись уже изменил\(а\) Сверка, \d\d\.\d\d\.\d{4}/);
    await expect(told(page)).toContainText('Ваше действие не выполнено');
    await expect(told(page)).toBeFocused();
    expect(posts).toMatchObject([{ seen_discrepancies: [] }]);
    expect((await world.stored(id)).control).toBe('active');
    await expect(todo(page)).toContainText('Содержание задания во внешней системе отличается');

    const open = (await world.discrepancies(id)).map((d) => d.id);
    await press(page, 'Снять с контроля');
    await expect(dialog(page)).toContainText('Содержание задания во внешней системе отличается');
    await expect(reasonField(page)).toHaveValue('разберёмся позже');
    await page.keyboard.press('Escape');
    await page.getByRole('link', { name: 'Очередь проблем' }).click();
    await expect(rowOf(page, 'Новое расхождение')).toHaveCount(2);
    await openFromQueue(page, 'Новое расхождение');
    await press(page, 'Снять с контроля');
    await confirmButton(page, 'Снять с контроля').click();
    await expect(told(page)).toContainText('контроль — снято с контроля');
    expect(posts[1]).toMatchObject({ seen_discrepancies: open, reason: 'разберёмся позже' });
  });

  test('действие стало недоступным при той же версии: свежее состояние', async ({
    page,
    olga,
    world,
    second,
  }) => {
    await world.turnOn('drop_event', 1);
    const { id } = await world.create('Недоступно');
    await expect.poll(async () => (await world.stored(id)).execution).toBe('running');
    await new Promise((ok) => setTimeout(ok, 1600)); // RESULT_OVERDUE_MS
    await world.turnOn('unavailable');
    await world.reconcile(second);
    await signIn(page, olga, cardPath(id));
    await press(page, 'Снять с контроля');
    await reasonField(page).fill('снимаю');
    const [found] = await world.discrepancies(id);
    const closing = await second.post(`/api/operator/discrepancies/${found.id}/close`, {
      row_version: 1,
      reason: 'разобрано',
    });
    expect(closing.status).toBe(200);
    await confirmButton(page, 'Снять с контроля').click();
    await expect(told(page)).toContainText('Сейчас это действие недоступно');
    await expect(told(page)).toContainText('контроль — активно');
    await expect(todo(page).getByRole('button', { name: 'Снять с контроля' })).toHaveCount(0);
  });
});

async function secondPage(browser: Browser, stack: Stack, user: User, path: string) {
  const context = await browser.newContext({ baseURL: stack.apiUrl, locale: 'ru-RU' });
  const page = await context.newPage();
  await signIn(page, user, path);
  return page;
}

test.describe('два оператора', () => {
  test('второй видит, кто и когда изменил запись, и решает заново', async ({
    page,
    browser,
    stack,
    olga,
    oleg,
    world,
  }) => {
    const [{ id }] = (await world.stuck('Общая')) as [Ids];
    const shown = Number((await world.stored(id)).row_version);
    await signIn(page, olga, cardPath(id));
    const other = await secondPage(browser, stack, oleg, cardPath(id));
    const posts = postsTo(other, '/release');
    await press(other, 'Снять с контроля');
    await reasonField(other).fill('решение Олега');

    for (const [name, command] of [
      ['Снять с контроля', 'release'],
      ['Вернуть на контроль', 'return'],
    ] as const) {
      await press(page, name);
      await reasonField(page).fill(`решение Ольги: ${command}`);
      await confirmButton(page, name).click();
      await expect(told(page)).toContainText(`Сервис принял действие «${name}»`);
    }

    // refreshed behind the dialog, which still speaks of what was shown
    await expect(other.locator('td').filter({ hasText: 'решение Ольги: return' })).toHaveCount(1);
    await confirmButton(other, 'Снять с контроля').click();
    await expect(told(other)).toContainText(`Запись уже изменил(а) ${OLGA}, `);
    await expect(told(other)).toContainText('контроль — активно');
    expect((await world.stored(id)).control).toBe('active');
    await press(other, 'Снять с контроля');
    await expect(reasonField(other)).toHaveValue('решение Олега');
    await confirmButton(other, 'Снять с контроля').click();
    await expect(told(other)).toContainText('контроль — снято с контроля');
    expect(posts.map((b) => b.row_version)).toEqual([shown, shown + 2]);
    await expect(sign(page, 'Контроль')).toContainText('решение Олега');
    await other.context().close();
  });

  test('сообщение уже закрыл другой: его имя и причина', async ({
    page,
    olga,
    world,
    second,
    stack,
  }) => {
    await world.callback('{"event_id":"битое', 202);
    const { rows: events } = await stack.appOwnerDb.query('SELECT id FROM inbox_events');
    await signIn(page, olga, `/operator/messages/${events[0].id}`);
    await page.getByRole('button', { name: 'Закрыть сообщение' }).click();
    await reasonField(page).fill('закрываю');
    const closing = await second.post(`/api/operator/inbox/${events[0].id}/close`, {
      row_version: 1,
      reason: 'мусор из теста связи',
    });
    expect(closing.status).toBe(200);
    // refreshed behind the dialog, which still speaks of what was shown
    await expect(page.locator('h2').filter({ hasText: 'Разобрано' })).toHaveCount(1);
    await confirmButton(page, 'Закрыть сообщение').click();
    await expect(told(page)).toContainText(`Запись уже изменил(а) ${OLEG}, `);
    await expect(told(page)).toContainText('мусор из теста связи');
  });

  test('в соседней вкладке вошёл другой оператор: действие не уходит от его имени', async ({
    page,
    context,
    olga,
    oleg,
    world,
  }) => {
    const [{ id }] = (await world.stuck('Чужими руками')) as [Ids];
    const { row_version } = await world.stored(id);
    // focus and visibility events never reach the page, as with two windows side by side
    await page.addInitScript(() => {
      const stop = (e: Event) => e.stopImmediatePropagation();
      window.addEventListener('focus', stop, true);
      window.addEventListener('visibilitychange', stop, true);
    });
    await signIn(page, olga, cardPath(id));
    // without refreshes only the command itself can notice it
    await page.route('**/api/operator/operations/*', (route) => route.abort());
    const other = await context.newPage();
    await other.goto('/operator');
    await other.getByRole('button', { name: 'Выйти' }).click();
    await submitLogin(other, oleg);
    await expect(other.getByRole('banner')).toContainText(OLEG);
    await press(page, 'Повторить отправку');
    await expect(page.getByRole('banner')).toContainText(OLEG);
    expect(await world.stored(id)).toMatchObject({ delivery: 'needs_help', row_version });
  });
});

test.describe('ответа нет или он плохой', () => {
  test('ответ на снятие потерян: «могло выполниться», карточка загружена, второго запроса нет', async ({
    page,
    olga,
    world,
  }) => {
    const [{ id }] = (await world.stuck('Без ответа')) as [Ids];
    const posts = postsTo(page, '/release');
    await signIn(page, olga, cardPath(id));
    await page.route('**/release', async (route) => {
      await route.fetch();
      await route.abort('connectionreset');
    });
    await press(page, 'Снять с контроля');
    await reasonField(page).fill('связь пропала');
    await confirmButton(page, 'Снять с контроля').click();
    await expect(told(page)).toContainText('Действие могло выполниться');
    await expect(told(page)).not.toContainText('Сервис принял');
    await expect(sign(page, 'Контроль')).toContainText('связь пропала');
    await page.waitForTimeout(3500); // a refresh later it is still one request
    expect(posts).toHaveLength(1);
  });

  test('запрос не дошёл: причина на месте, повторяет только человек', async ({
    page,
    olga,
    world,
  }) => {
    const [{ id }] = (await world.stuck('Не дошло')) as [Ids];
    await signIn(page, olga, cardPath(id));
    await page.route('**/release', (route) => route.abort('connectionrefused'));
    await press(page, 'Снять с контроля');
    await reasonField(page).fill('первая попытка');
    await confirmButton(page, 'Снять с контроля').click();
    await expect(told(page)).toContainText('Действие могло выполниться');
    await expect(sign(page, 'Контроль')).toContainText('Активно');
    await page.unrouteAll();
    await press(page, 'Снять с контроля');
    await expect(reasonField(page)).toHaveValue('первая попытка');
    await confirmButton(page, 'Снять с контроля').click();
    await expect(sign(page, 'Контроль')).toContainText('первая попытка');
    // used, so the next release starts with an empty one
    await press(page, 'Вернуть на контроль');
    await expect(reasonField(page)).toHaveValue('');
  });

  test('сессия закончилась при отправке: после входа причина на месте, действия не было', async ({
    page,
    olga,
    world,
    stack,
  }) => {
    const [{ id }] = (await world.stuck('Сессия')) as [Ids];
    await signIn(page, olga, cardPath(id));
    await press(page, 'Снять с контроля');
    await reasonField(page).fill('долго писала причину');
    await stack.appOwnerDb.query('DELETE FROM sessions WHERE user_id = $1', [olga.id]);
    await confirmButton(page, 'Снять с контроля').click();
    await expect(page.getByText('Сессия закончилась')).toBeVisible();
    await submitLogin(page, olga);
    await expect(page).toHaveURL(new RegExp(id));
    expect((await world.stored(id)).control).toBe('active');
    await press(page, 'Снять с контроля');
    await expect(reasonField(page)).toHaveValue('долго писала причину');
    await confirmButton(page, 'Снять с контроля').click();
    await expect(sign(page, 'Контроль')).toContainText('долго писала причину');
  });

  test('после входа другого оператора чужой причины нет', async ({ page, olga, oleg, world }) => {
    const [{ id }] = (await world.stuck('Чужая причина')) as [Ids];
    await signIn(page, olga, cardPath(id));
    await press(page, 'Снять с контроля');
    await reasonField(page).fill('личная заметка');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Выйти' }).click();
    await submitLogin(page, oleg);
    await expect(page.getByRole('banner')).toContainText(OLEG);
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain(
      'личная заметка',
    );
  });

  test('запрос состояния: недоступна, не нашла, без изменений', async ({ page, olga, world }) => {
    const [{ id }] = (await world.stuck('Запросы')) as [Ids];
    await signIn(page, olga, cardPath(id));
    await world.turnOn('unavailable');
    await press(page, 'Запросить состояние');
    await expect(told(page)).toContainText('Состояние узнать не удалось');
    await expect(told(page)).toContainText('Внешняя система временно недоступна');
    await expect(told(page)).toContainText('доставка — нужна помощь');
    await world.turnOff();
    await press(page, 'Запросить состояние');
    await expect(told(page)).toContainText('не нашла эту операцию');
    await expect(todo(page)).toContainText('во внешней системе этой операции нет');
    await press(page, 'Повторить отправку');
    await done(page);
    await press(page, 'Запросить состояние');
    await expect(told(page)).toContainText('не изменилось');
  });
});

test.describe('ответ пришёл, когда страницу уже оставили', () => {
  /** Olga sends a release from the card, and leaves while it is on its way. */
  async function leave(page: Page, world: World, olga: User, what: 'answer' | 'request') {
    const [{ id }] = (await world.stuck('Оставленная')) as [Ids];
    await signIn(page, olga, '/operator');
    await openFromQueue(page, 'Оставленная');
    const held = await hold(page, 'release', what);
    await press(page, 'Снять с контроля');
    await reasonField(page).fill('решение Ольги');
    await confirmButton(page, 'Снять с контроля').click();
    await held.held();
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Очередь проблем' })).toBeVisible();
    return { id, release: held.release };
  }
  const asked = (page: Page) => {
    const seen: { path: string; user: string | undefined }[] = [];
    page.on('request', (r) => {
      seen.push({ path: new URL(r.url()).pathname, user: r.headers()['x-expected-user'] });
    });
    return seen;
  };

  test('старая карточка больше не запрашивается', async ({ page, olga, world }) => {
    const { id, release } = await leave(page, world, olga, 'answer');
    const seen = asked(page);
    release();
    await twoRefreshes(page);
    expect(seen.filter(({ path }) => path.includes(id))).toEqual([]);
    expect(seen.filter(({ path }) => path.endsWith('/queue')).length).toBeGreaterThan(0);
  });

  for (const what of ['answer', 'request'] as const) {
    test(`вошёл другой оператор, потом отпущен ${what}: его окно и текст на месте`, async ({
      page,
      olga,
      oleg,
      second,
      world,
    }) => {
      const { id, release } = await leave(page, world, olga, what);
      if (what === 'answer') await world.act(second, id, 'return');
      await page.getByRole('button', { name: 'Выйти' }).click();
      await submitLogin(page, oleg);
      await expect(page.getByRole('banner')).toContainText(OLEG);
      await openFromQueue(page, 'Оставленная');
      await press(page, 'Снять с контроля');
      await reasonField(page).fill('решение Олега');

      const seen = asked(page);
      release();
      await twoRefreshes(page);
      expect(seen.filter(({ user }) => user === olga.id)).toEqual([]);
      await expect(dialog(page)).toBeVisible();
      await expect(reasonField(page)).toHaveValue('решение Олега');
      await expect(page.getByRole('banner')).toContainText(OLEG);
      await page.reload();
      await press(page, 'Снять с контроля');
      await expect(reasonField(page)).toHaveValue('решение Олега');
    });
  }
});

test('пока запрос в пути, окно не закрыть; ответ закрывает его', async ({ page, olga, world }) => {
  const [{ id }] = (await world.stuck('В пути')) as [Ids];
  await signIn(page, olga, cardPath(id));
  const held = await hold(page, 'release');
  await press(page, 'Снять с контроля');
  await reasonField(page).fill('снимаю');
  await confirmButton(page, 'Снять с контроля').click();
  await held.held();
  await expect(confirmButton(page, 'Отмена')).toBeDisabled();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await expect(dialog(page)).toBeVisible();
  held.release();
  await expect(dialog(page)).toHaveCount(0);
  await expect(told(page)).toContainText('контроль — снято с контроля');
});

test('двойное нажатие «Запросить состояние»: один запрос', async ({ page, olga, world }) => {
  const [{ id }] = (await world.stuck('Дважды')) as [Ids];
  const posts = postsTo(page, '/query-state');
  await signIn(page, olga, cardPath(id));
  const { row_version } = await world.stored(id);
  // both before the page is drawn again, so a disabled button does not help
  await todo(page)
    .getByRole('button', { name: 'Запросить состояние' })
    .evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
  await expect(told(page)).toContainText('не нашла эту операцию');
  await page.waitForTimeout(500);
  expect(posts).toHaveLength(1);
  expect((await world.stored(id)).row_version).toBe(row_version); // the version would not stop it
});

test('сохранённая причина не появляется у другой операции', async ({ page, olga, world }) => {
  const [one, other] = (await world.stuck('Одна', 'Другая')) as [Ids, Ids];
  await signIn(page, olga, cardPath(one.id));
  await press(page, 'Снять с контроля');
  await reasonField(page).fill('только про одну');
  await page.keyboard.press('Escape');
  await page.goto(cardPath(other.id));
  await press(page, 'Снять с контроля');
  await expect(reasonField(page)).toHaveValue('');
  await page.goto(cardPath(one.id));
  await press(page, 'Снять с контроля');
  await expect(reasonField(page)).toHaveValue('только про одну');
});

test('расхождение уже закрыл другой: версия из окна, его имя и причина', async ({
  page,
  olga,
  world,
  second,
  stack,
}) => {
  const { id } = await world.succeeded('Закрываемое');
  await world.contradict(id);
  await world.reconcile(second);
  const [found] = await world.discrepancies(id);
  for (const path of [cardPath(id), '/operator/reconciliation?state=all']) {
    await stack.appOwnerDb.query(
      `UPDATE discrepancies SET status = 'open', closed_at = NULL, closed_by = NULL,
              closed_by_kind = NULL, close_reason = NULL, row_version = 1`,
    );
    if (path === cardPath(id)) await signIn(page, olga, path);
    else await page.goto(path);
    await page.getByRole('button', { name: 'Закрыть расхождение' }).click();
    await reasonField(page).fill('закрываю я');
    const closing = await second.post(`/api/operator/discrepancies/${found.id}/close`, {
      row_version: 1,
      reason: 'акт нашёлся',
    });
    expect(closing.status).toBe(200);
    // refreshed behind the dialog
    await expect(page.locator('td').filter({ hasText: /: акт нашёлся/ })).toHaveCount(1);
    await confirmButton(page, 'Закрыть расхождение').click();
    await expect(told(page)).toContainText(`Запись уже изменил(а) ${OLEG}, `);
    await expect(told(page)).toContainText('акт нашёлся');
  }
});

test('чужое содержание: в группу не берётся, в карточке повтор есть, выделен совет', async ({
  page,
  olga,
  world,
  second,
}) => {
  const [foreign, plain, asked] = (await world.stuck('Чужое', 'Обычная', 'С сообщением')) as [
    Ids,
    Ids,
    Ids,
  ];
  await world.withholdEvents();
  await world.postForeign(foreign.id, 'другое поручение', 'Другая работа');
  await world.executed(foreign.id);
  await world.reconcile(second);
  await world.callback(`{"event_id":"e-9","operation_id":"${asked.id}","version":"семь"}`, 202);
  await world.act(second, asked.id, 'query-state'); // "not found": the message advises a retry too

  await signIn(page, olga, '/operator');
  await expect(rowOf(page, 'Чужое').first()).toContainText('Повтор не поможет');
  await expect(rowOf(page, 'Чужое').getByRole('checkbox')).toHaveCount(0);
  const message = rowOf(page, 'С сообщением').filter({ hasText: 'Прочитать сообщение' });
  await expect(message).toContainText('Повторите отправку');
  await expect(message.getByRole('checkbox')).toHaveCount(0);
  await page.getByRole('button', { name: 'Выбрать все показанные' }).click();
  await expect(page.getByText('Выбрано: 2')).toBeVisible();

  const { id: settled } = await world.succeeded('Решённая');
  await world.contradict(settled);
  await world.reconcile(second);
  for (const [id, names] of [
    [foreign.id, ['Снять с контроля']],
    [plain.id, ['Повторить отправку']],
    [settled, []],
  ] as const) {
    await page.goto(cardPath(id));
    await expect(todo(page).getByRole('button')).not.toHaveCount(0);
    await expect(todo(page).locator('button.primary')).toHaveText([...names]);
  }
  await page.goto(cardPath(foreign.id));
  await expect(todo(page).getByRole('button', { name: 'Повторить отправку' })).toBeVisible();
});

test('карточка: что именно сообщила внешняя система', async ({ page, olga, world }) => {
  const { id } = await world.succeeded('Что сообщили');
  await world.callback(`{"event_id":"e-8","operation_id":"${id}","version":"семь"}`, 202);
  await signIn(page, olga, cardPath(id));
  const messages = page.getByRole('region', { name: 'Входящие сообщения' });
  await expect(messages.locator('tbody tr')).toHaveCount(3);
  await expect(messages).toContainText('Сообщено: выполняется, версия 2');
  await expect(messages).toContainText('Сообщено: выполнено, версия 3');
  await expect(messages.locator('tbody tr').last()).not.toContainText('Сообщено');
});

test('после всех сбоев на первом виде нет технических слов', async ({
  page,
  olga,
  world,
  second,
  stack,
}) => {
  const ids: string[] = [];
  const [down] = (await world.stuck('Была недоступна')) as [Ids];
  ids.push(down.id, (await world.answerLost('Без связи')).id);
  await world.turnOn('malformed_response', 1);
  await world.withholdEvents();
  const unclear = await world.create('Неясный ответ');
  await world.needsHelp(unclear.id);
  await world.executed(unclear.id); // has used up both modes for its events
  const settled = await world.succeeded('Спор об итоге');
  const failed = await world.create('Не вышло', { object_code: 'OBJ-1099' });
  const rejected = await world.create('Отклонили', { object_code: 'OBJ-0000' });
  await expect.poll(async () => (await world.stored(failed.id)).execution).toBe('failed');
  await expect.poll(async () => (await world.stored(rejected.id)).delivery).toBe('rejected');
  // the send itself finds another order under the id
  await world.turnOn('unavailable');
  const taken = await world.create('Занятый номер');
  await world.needsHelp(taken.id);
  await world.turnOff();
  await world.withholdEvents(); // they would come before our retry
  await world.postForeign(taken.id, 'другое поручение', 'Другая работа');
  await world.executed(taken.id);
  await world.act(second, taken.id, 'retry');
  await world.needsHelp(taken.id);
  await world.turnOn('drop_event', 1);
  const lost = await world.create('Итог пропал');
  await expect.poll(async () => (await world.stored(lost.id)).execution).toBe('running');
  ids.push(unclear.id, settled.id, failed.id, rejected.id, taken.id, lost.id);

  const event = (over: object) =>
    JSON.stringify({ event_id: 'e-1', operation_id: settled.id, version: 2, ...over });
  await world.callback('{"event_id":"битое', 202);
  await world.callback(event({ event_id: 7, status: 'running' }), 202);
  await world.callback(event({ status: 'непонятно' }), 202);
  const stranger = randomUUID();
  await world.callback(event({ operation_id: stranger, status: 'running' }), 202);
  await world.callback(event({ status: 'running' }), 200);
  const { rows: applied } = await stack.appOwnerDb.query(
    `SELECT event_id FROM inbox_events WHERE disposition = 'applied' AND operation_id = $1`,
    [settled.id],
  );
  await world.callback(
    event({ event_id: applied[0].event_id, version: 9, status: 'running' }),
    202,
  );

  await world.contradict(settled.id);
  await world.postForeign('EXT-77', 'чужой заказ', 'Чужая работа');
  await new Promise((ok) => setTimeout(ok, 1600)); // RESULT_OVERDUE_MS
  await world.reconcile(second);
  await world.turnOn('unavailable');
  await world.reconcile(second);
  await world.act(second, down.id, 'release');
  await world.act(second, down.id, 'return');

  const known = {
    texts: [
      ...[FIELDS.object_code, 'OBJ-1099', 'OBJ-0000', 'EXT-77', stranger],
      ...ids.map((id) => `ACT-${id}`), // numbers of their results
    ],
    codes: ['OBJECT_BLOCKED', 'E7'], // theirs: an operator quotes them to the other side
  };
  const plain = async (where: string) =>
    expect(technicalWords(await firstView(page), known), where).toEqual([]);
  await signIn(page, olga, '/operator');
  await expect.poll(() => rows(page).count()).toBeGreaterThan(10);
  await plain('queue');
  for (const path of ['/operator/operations', '/operator/reconciliation?state=all']) {
    await page.goto(path);
    await expect(rows(page).nth(3)).toBeVisible();
    await plain(path);
  }
  await expect(rowOf(page, 'Не удалась')).toContainText('временно недоступна');
  for (const id of ids) {
    await page.goto(cardPath(id));
    await press(page, 'Запросить состояние');
    await expect(told(page)).toContainText('Состояние узнать не удалось');
    await plain((await world.stored(id)).delivery_reason ?? id);
  }
  await page.goto(cardPath(failed.id));
  await expect(sign(page, 'Исполнение')).toContainText('(код OBJECT_BLOCKED)');
  await page.goto(cardPath(down.id));
  // the codes are there for those who look for them
  await page.getByText('Технические данные').click();
  await expect(page.locator('.technical')).toContainText(/Запрос состояния от [\d., :]+503/);
  const { rows: messages } = await stack.appOwnerDb.query(
    `SELECT id FROM inbox_events WHERE disposition = 'quarantined'`,
  );
  expect(messages.length).toBeGreaterThanOrEqual(5);
  for (const { id } of messages) {
    await page.goto(`/operator/messages/${id}`);
    await expect(page.locator('pre')).toBeVisible();
    await plain(id);
  }
});

test.describe('групповой повтор', () => {
  test('изменена другим: видно свежее состояние; снятая отметка не возвращается', async ({
    page,
    olga,
    world,
    second,
  }) => {
    const [one, two] = (await world.stuck('Раз', 'Два')) as [Ids, Ids];
    await signIn(page, olga, '/operator');
    await page.getByRole('button', { name: 'Выбрать все показанные' }).click();
    for (const { id } of [one, two]) {
      await world.act(second, id, 'release');
      await world.act(second, id, 'return');
    }
    const held = await hold(page, 'retry-batch');
    await page.getByRole('button', { name: 'Повторить отправку выбранных' }).click();
    await held.held();
    const box = (title: string) => page.getByRole('checkbox', { name: title });
    await box('Раз').uncheck();
    held.release();
    await expect(told(page)).toContainText('Поставлено на отправку: 0 из 2');
    await expect(told(page).getByRole('listitem').first()).toContainText(
      /Запись уже изменил\(а\) Олег Второй, .*Сейчас: доставка — нужна помощь, .*контроль — активно/,
    );
    await expect(box('Раз')).not.toBeChecked();
    await expect(box('Два')).toBeChecked();
  });

  test('итог по каждой: принята, изменена другим, не дошла очередь; выбор остаётся', async ({
    page,
    olga,
    world,
    second,
    stack,
  }) => {
    const titles = ['Группа А', 'Группа Б', 'Группа В', 'Группа Г'];
    const all = await world.stuck(...titles);
    await world.callback('не JSON', 202);
    await signIn(page, olga, '/operator');
    await expect(rows(page)).toHaveCount(5);
    const submit = page.getByRole('button', { name: 'Повторить отправку выбранных' });
    await expect(submit).toBeDisabled();
    await expect(rowOf(page, 'Текст сообщения не разобрать').getByRole('checkbox')).toHaveCount(0);
    await page.getByRole('button', { name: 'Выбрать все показанные' }).click();
    await expect(page.getByText('Выбрано: 4')).toBeVisible();
    const order = await rows(page).getByRole('link').allInnerTexts();
    const ids = order
      .filter((t) => titles.includes(t))
      .map((t) => (all[titles.indexOf(t)] as Ids).id);

    // another operator is faster, and his retry fails again
    await world.turnOn('unavailable');
    await world.act(second, ids[0] as string, 'release');
    await world.act(second, ids[0] as string, 'return');
    await world.turnOff();
    // the page has loaded the new version, and what was chosen is still the old one
    const refreshed = () => page.waitForResponse('**/api/operator/queue*');
    await refreshed();
    await refreshed();
    // the database goes away while the third waits
    const tx = await stack.appOwnerDb.connect();
    tx.on('error', () => {});
    try {
      await tx.query('BEGIN');
      await tx.query('SELECT 1 FROM operations WHERE id = $1 FOR UPDATE', [ids[2]]);
      await submit.click();
      await applicationIsBlocked(stack.appOwnerDb, 1);
      await stack.stopDb('app');
    } finally {
      tx.release(true);
      await stack.startDb('app');
    }
    const result = told(page);
    await expect(result).toContainText('Поставлено на отправку: 1 из 4');
    const line = (n: number) => result.getByRole('listitem').filter({ hasText: named(n) });
    const named = (n: number) => titles[all.findIndex((o) => o.id === ids[n])] as string;
    await expect(line(0)).toContainText(`Запись уже изменил(а) ${OLEG}, `);
    await expect(line(1)).toContainText('поставлена на отправку');
    await expect(line(2)).toContainText('отправка могла начаться');
    await expect(line(3)).toContainText('Не выполнялась');
    for (const n of [0, 2, 3]) {
      await expect(line(n).getByRole('link')).toHaveAttribute('href', cardPath(ids[n] as string));
    }
    await expect(line(1).getByRole('link')).toHaveCount(0);

    await expect(rowOf(page, named(1))).toHaveCount(0);
    for (const n of [0, 2, 3]) {
      await expect(rowOf(page, named(n)).getByRole('checkbox')).toBeChecked();
    }
    await expect(page.getByText('Выбрано: 3')).toBeVisible();
    await submit.click();
    await expect(told(page)).toContainText('Поставлено на отправку: 3 из 3');
    await expect(rows(page)).toHaveCount(1);
    for (const { task } of all) {
      await expect.poll(() => world.executions(task)).toHaveLength(1);
    }
  });

  test('не больше 100; обновление хранит строки, выбор, фокус и прокрутку', async ({
    page,
    olga,
    world,
    second,
  }) => {
    const titles = Array.from({ length: 104 }, (_, n) => `Много №${n}.`);
    const all = await world.stuck(...titles);
    await signIn(page, olga, '/operator');
    await expect(rows(page)).toHaveCount(50);
    const more = page.getByRole('button', { name: 'Показать ещё' });
    await more.click();
    await expect(rows(page)).toHaveCount(100);
    await more.click();
    await expect(rows(page)).toHaveCount(104);
    await page.getByRole('button', { name: 'Выбрать все показанные' }).click();
    await expect(page.getByText('Выбрано: 100. Больше 100 за один раз нельзя')).toBeVisible();
    await expect(page.getByRole('checkbox', { checked: false }).first()).toBeDisabled();

    const box = rows(page).nth(60).getByRole('checkbox');
    const name = (await box.getAttribute('aria-label')) as string;
    const mine = page.getByRole('checkbox', { name, exact: true });
    await mine.focus();
    await mine.scrollIntoViewIfNeeded();
    const top = () => mine.evaluate((el) => Math.round(el.getBoundingClientRect().top));
    const before = await top();
    const first = (await rows(page).first().getByRole('link').first().innerText()) as string;
    await world.act(second, (all[titles.indexOf(first)] as Ids).id, 'release');
    await world.stuck('Самая новая');
    await expect(rowOf(page, first)).toHaveCount(0);
    await expect(rowOf(page, 'Самая новая')).toHaveCount(1);
    await expect(rows(page)).toHaveCount(104);
    await expect(mine).toBeFocused();
    await expect(mine).toBeChecked();
    await expect(page.getByText('Выбрано: 99')).toBeVisible();
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
  });
});

test.describe('сверка', () => {
  test('показатели; запуск, который никто не берёт, ждёт с подсказкой и потом идёт', async ({
    page,
    olga,
    world,
    stack,
  }) => {
    await stopWorker();
    try {
      await world.create('Ждёт отправки');
      await signIn(page, olga, '/operator/reconciliation');
      await expect(page.getByText('Сверок ещё не было')).toBeVisible();
      const metric = (name: string) => page.locator(`dt:text-is("${name}") + dd`);
      await expect(metric('Ждут отправки')).toHaveText('1');
      await expect(metric('Старейшая ждёт')).toHaveText('меньше минуты');
      await expect(metric('Последняя удачная сверка')).toHaveText('Ещё не было');
      const start = page.getByRole('button', { name: 'Запустить сверку' });
      await start.click();
      await expect(rowOf(page, OLGA)).toContainText('Ждёт запуска');
      await expect(rowOf(page, OLGA)).toContainText('фоновый процесс, возможно, остановлен');
      await expect(rowOf(page, OLGA)).toContainText('Нет данных');
      await start.click();
      await expect(told(page)).toContainText('Сверка уже ждёт запуска');
      await expect(rows(page)).toHaveCount(1);
    } finally {
      await startWorker(stack);
    }
    await expect(rowOf(page, OLGA)).toContainText('Завершена');
    await expect(rowOf(page, OLGA)).not.toContainText('остановлен');
    await expect(page.locator('dt:text-is("Последняя удачная сверка") + dd')).toContainText(':');
  });

  test('операция, которой у нас нет: из очереди в список, закрыта с причиной', async ({
    page,
    olga,
    world,
    second,
  }) => {
    await world.postForeign('EXT-77', 'чужой заказ', 'Чужая работа');
    await world.reconcile(second);
    await world.turnOn('unavailable');
    await world.reconcile(second);
    await signIn(page, olga, '/operator');
    await rowOf(page, 'EXT-77').getByRole('link', { name: 'Открыть в сверке' }).click();
    await expect(rowOf(page, 'Выгрузка оборвалась')).toContainText('Не удалась');
    const row = rowOf(page, 'EXT-77');
    await row.getByText('Сравнить сведения').click();
    await expect(row).toContainText('чужой заказ');
    await page.waitForTimeout(3500);
    await expect(row.getByText('чужой заказ')).toBeVisible(); // still open after a refresh
    await row.getByRole('button', { name: 'Закрыть расхождение' }).click();
    await reasonField(page).fill('заказ соседней системы');
    await confirmButton(page, 'Закрыть расхождение').click();
    await expect(told(page)).toContainText('заказ соседней системы');
    await expect(rowOf(page, 'EXT-77')).toHaveCount(0);
    await page.getByLabel('Состояние').selectOption('all');
    await expect(rowOf(page, 'EXT-77')).toContainText(OLGA);
    await page.reload(); // the filters are in the address
    await expect(rowOf(page, 'EXT-77')).toContainText('заказ соседней системы');
  });
});

test.describe('фоновый процесс остановлен', () => {
  const warning = (page: Page) => page.getByRole('alert').filter({ hasText: 'Фоновый процесс' });

  test('предупреждение в очереди и в сверке, пока он стоит; потом уходит, задание выполнено', async ({
    page,
    olga,
    world,
    stack,
  }) => {
    await signIn(page, olga, '/operator');
    await expect(page.getByText('Проблем нет. Здесь появится')).toBeVisible();
    await expect(warning(page)).toHaveCount(0);
    await stopWorker('SIGKILL');
    let id = '';
    try {
      ({ id } = await world.create('Никто не отправляет'));
      await expect(warning(page)).toContainText('не отправляет задания и не запускает сверку с');
      await expect(warning(page)).toContainText(/\d\d:\d\d:\d\d/);
      await expect(warning(page)).toContainText('Сообщите администратору');
      await expect(page.getByText('Проблем нет')).toHaveCount(0);
      await expect(page.locator('.empty')).toContainText('не значит, что всё в порядке');
      expect(technicalWords(await firstView(page))).toEqual([]);
      await page.setViewportSize({ width: 375, height: 800 });
      expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(375);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.getByRole('link', { name: 'Сверка' }).click();
      await expect(warning(page)).toContainText('Сообщите администратору');
    } finally {
      await startWorker(stack);
    }
    await expect(warning(page)).toHaveCount(0);
    await expect.poll(async () => (await world.stored(id)).execution).toBe('succeeded');
    await page.getByRole('link', { name: 'Очередь проблем' }).click();
    await expect(page.getByText('Проблем нет. Здесь появится')).toBeVisible();
  });

  test('внешняя система недоступна, попытки идут: предупреждения нет', async ({
    page,
    olga,
    world,
    stack,
  }) => {
    await stopWorker();
    await startWorker(stack, { MAX_ATTEMPTS: '1000', RETRY_MAX_MS: '500' });
    try {
      await world.turnOn('unavailable');
      const { id } = await world.create('Система лежит');
      await signIn(page, olga, '/operator');
      await twoRefreshes(page); // much longer than WORKER_STALLED_MS
      expect((await world.stored(id)).delivery).toBe('retry_wait');
      await expect(warning(page)).toHaveCount(0);
      await expect(page.getByText('Проблем нет. Здесь появится')).toBeVisible();
    } finally {
      await stopWorker();
      await startWorker(stack);
    }
  });
});

test('все операции: поиск и отборы, строка ведёт в карточку', async ({ page, olga, world }) => {
  await world.stuck('Насос не работает');
  const { id } = await world.succeeded('Покраска забора');
  await signIn(page, olga, '/operator/operations');
  await expect(rows(page)).toHaveCount(2);
  await page.getByLabel('Поиск').fill('НАСОС');
  await expect(rows(page)).toHaveCount(1);
  await expect(rowOf(page, 'Насос не работает')).toContainText('Нужна помощь');
  await page.getByLabel('Исполнение').selectOption('succeeded');
  await expect(page.getByText('Ничего не найдено')).toBeVisible();
  await page.reload();
  await page.getByLabel('Поиск').fill(id);
  await expect(rowOf(page, 'Покраска забора')).toContainText('Выполнено');
  await page.getByLabel('Доставка').selectOption('accepted');
  await page.getByLabel('Контроль').selectOption('active');
  await expect(rows(page)).toHaveCount(1);
  await page.getByRole('link', { name: 'Покраска забора' }).click();
  await expect(page).toHaveURL(new RegExp(id));
  await done(page);
});

test('кнопки только те, что разрешил сервер; зелёная отметка только у «Выполнено»', async ({
  page,
  olga,
  world,
  second,
}) => {
  const [help, released] = (await world.stuck('Помощь', 'Снятая')) as [Ids, Ids];
  await world.act(second, released.id, 'release');
  const states: [string, string[]][] = [
    [help.id, ['Повторить отправку', 'Запросить состояние', 'Снять с контроля']],
    [released.id, ['Запросить состояние', 'Вернуть на контроль']],
    [(await world.succeeded('Готовая')).id, ['Запросить состояние']],
  ];
  for (const object_code of ['OBJ-0000', 'OBJ-1099']) {
    const { id } = await world.create(`Неудача ${object_code}`, { object_code });
    await expect
      .poll(async () => {
        const { delivery, execution } = await world.stored(id);
        return [delivery, execution].some((s) => s === 'rejected' || s === 'failed');
      })
      .toBe(true);
    states.push([id, ['Запросить состояние']]);
  }
  const greens = (scope: Locator) =>
    scope.evaluate((root) =>
      [...root.querySelectorAll('*')]
        .filter((node) => {
          const s = getComputedStyle(node);
          return [s.color, s.backgroundColor, s.borderLeftColor].some((c) => {
            const [r = 0, g = 0, b = 0, a = 1] = (c.match(/[\d.]+/g) ?? []).map(Number);
            return a > 0 && g > r + 8 && g > b + 8;
          });
        })
        .map((node) => node.textContent?.replace('✓', '').trim())
        .filter(Boolean),
    );
  await signIn(page, olga);
  for (const [id, names] of states) {
    expect(await world.allowed(second, id)).toHaveLength(names.length);
    await page.goto(cardPath(id));
    await expect(todo(page).getByRole('button')).toHaveText(names);
    const finished = (await world.stored(id)).execution === 'succeeded';
    expect(new Set(await greens(page.locator('body')))).toEqual(
      new Set(finished ? ['Выполнено'] : []),
    );
    expect((await page.locator('main').innerText()).includes('✓')).toBe(finished);
  }
  await page.goto('/operator/operations');
  await expect(rows(page)).toHaveCount(5);
  expect(new Set(await greens(page.locator('body')))).toEqual(new Set(['Выполнено']));
  await expect(page.getByText('✓')).toHaveCount(1);
});

test.describe('чужие адреса', () => {
  for (const [role, paths, text, back] of [
    [
      'initiator',
      ['/operator', '/operator/operations', '/operator/reconciliation', '/operator/messages/x'],
      'Эта страница для операторов',
      'К моим заданиям',
    ],
    [
      'operator',
      ['/tasks', '/tasks/new', '/tasks/x/correct', '/report'],
      'Эта страница для инициаторов',
      'К очереди проблем',
    ],
  ] as const) {
    test(`${role}: «нет доступа», данные не запрошены, есть путь назад`, async ({
      page,
      newUser,
    }) => {
      const asked: string[] = [];
      page.on('request', (r) => {
        const { pathname } = new URL(r.url());
        if (/^\/api\/(tasks|report|operator)/.test(pathname)) asked.push(pathname);
      });
      const user = await newUser(role);
      let first = true;
      for (const path of paths) {
        if (first) await signIn(page, user, path);
        else await page.goto(path);
        first = false;
        await expect(page.getByRole('heading', { name: 'Нет доступа' })).toBeVisible();
        await expect(page.getByText(text)).toBeVisible();
      }
      expect(asked).toEqual([]);
      const nav = page.getByRole('navigation').getByRole('link');
      await expect(nav).toHaveText(
        role === 'operator'
          ? ['Очередь проблем', 'Все операции', 'Сверка']
          : ['Мои задания', 'Отчёт о выполнении'],
      );
      await page.getByRole('link', { name: back }).click();
      await expect(page.getByRole('heading', { name: 'Нет доступа' })).toHaveCount(0);
      expect(asked.length).toBeGreaterThan(0);
    });
  }
});

test('окно: фокус внутрь и обратно, Esc закрывает, ничего не отправлено', async ({
  page,
  olga,
  world,
}) => {
  const [{ id }] = (await world.stuck('Клавиатура')) as [Ids];
  const posts = postsTo(page, '/api/operator');
  await signIn(page, olga, cardPath(id));
  const button = todo(page).getByRole('button', { name: 'Снять с контроля' });
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(reasonField(page)).toBeFocused();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(
      () => document.activeElement === document.body || !!document.activeElement?.closest('dialog'),
    );
    expect(inside).toBe(true);
  }
  await page.waitForTimeout(3500); // a refresh does not close it
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(button).toBeFocused();
  expect(posts).toEqual([]);
});

test('разметка во всех внешних текстах выводится текстом; на 375 px ничего не вылезает', async ({
  page,
  olga,
  world,
  second,
}) => {
  const html = (n: string) => `<img src=x onerror="window.hacked='${n}'">`;
  const helpless = async (title: string, over: object) => {
    const ids = await world.create(title, over);
    await expect.poll(async () => (await world.stored(ids.id)).delivery).toBe('rejected');
    return ids;
  };
  // the refusal of the external system repeats the code of the object
  const rejected = await helpless(html('title'), {
    object_code: html('code').slice(0, 50),
    instructions: html('instructions'),
  });
  const fact = (id: string, over: object) =>
    JSON.stringify({ event_id: randomUUID(), operation_id: id, version: 9, ...over });
  const succeeded = await world.create('С разметкой в результате', {
    object_code: html('r').slice(0, 50),
  });
  await world.callback(
    fact(succeeded.id, {
      status: 'succeeded',
      result: { summary: html('summary'), reference: html('reference') },
    }),
    200,
  );
  const failed = await world.create('С разметкой в ошибке', {
    object_code: html('e').slice(0, 50),
  });
  await world.callback(
    fact(failed.id, { status: 'failed', error: { code: html('error'), message: html('message') } }),
    200,
  );
  await world.callback(
    fact(failed.id, {
      version: 10,
      status: 'succeeded',
      result: { summary: html('other'), reference: 'x' },
    }),
    200,
  );
  await world.callback(fact(html('unknown'), { status: html('status') }), 202);
  await world.postForeign(html('foreign'), html('order'), html('work'));
  await world.reconcile(second);

  await signIn(page, olga, '/operator');
  const safe = async (...texts: string[]) => {
    const closed = page.locator('details:not([open]) > summary');
    while ((await closed.count()) > 0) await closed.first().click();
    for (const text of texts) await expect(page.locator('main')).toContainText(html(text));
    await expect(page.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => 'hacked' in window)).toBe(false);
    await page.setViewportSize({ width: 375, height: 740 });
    const over = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
    expect(await over()).toBe(0);
    await page.setViewportSize({ width: 1280, height: 800 });
  };
  // its events, which name an operation unknown to us, are in the queue as well
  await expect(rowOf(page, html('foreign')).first()).toBeVisible();
  await safe('foreign');
  await page.getByRole('link', { name: 'Прочитать сообщение' }).first().click();
  await expect(page.locator('pre')).toBeVisible();
  await expect(page.locator('pre')).toContainText('unknown');
  await safe();
  await page.goto('/operator/operations');
  await expect(rows(page)).toHaveCount(3);
  await safe('title');
  await page.goto('/operator/reconciliation');
  await expect(rowOf(page, html('foreign'))).toBeVisible();
  await safe('foreign', 'order', 'work');
  await page.goto(cardPath(rejected.id));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(html('title'));
  await safe('instructions');
  await page.goto(cardPath(succeeded.id));
  await expect(sign(page, 'Исполнение')).toContainText(html('summary'));
  await safe('reference');
  await page.goto(cardPath(failed.id));
  await expect(sign(page, 'Исполнение')).toContainText(html('message'));
  await safe('error', 'other');

  const reason = html('reason');
  await page.goto('/operator');
  await page.getByRole('link', { name: 'Прочитать сообщение' }).first().click();
  await page.getByRole('button', { name: 'Закрыть сообщение' }).click();
  await reasonField(page).fill(reason);
  await confirmButton(page, 'Закрыть сообщение').click();
  await expect(told(page)).toContainText(reason);
  await safe('reason');
});
