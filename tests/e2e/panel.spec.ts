import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test as base, cleanStack, emulatorOf, expect, FIELDS } from './support.js';

/** The page of the emulator, with everything that went wrong in the browser. */
const test = base.extend<{ panel: Page; create: (title: string) => Promise<string> }>({
  panel: async ({ stack, page }, use) => {
    await cleanStack(stack);
    const problems: string[] = [];
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    page.on('pageerror', (err) => problems.push(String(err)));
    page.on('request', (r) => {
      if (!r.url().startsWith(stack.emulatorUrl)) problems.push(`чужой адрес ${r.url()}`);
    });
    await page.goto(stack.emulatorUrl);
    await expect(page.getByRole('switch')).toHaveCount(10);
    await use(page);
    await emulatorOf(stack).turnOff();
    expect(problems).toEqual([]);
  },
  /** Through the application; returns the id of the task, which is the reference there. */
  create: async ({ client }, use) =>
    use(async (title) => {
      const input = { ...FIELDS, title, confirm_similar: true, idempotency_key: randomUUID() };
      const reply = await client.post('/api/tasks', input);
      expect(reply.status).toBe(201);
      return (reply.body as { id: string }).id;
    }),
});

const told = (page: Page) => page.getByRole('status');
const mode = (page: Page, name: string) =>
  page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
const toggle = (page: Page, name: string) => page.getByRole('switch', { name, exact: true });
const rowOf = (page: Page, text: string) => page.locator('tbody tr').filter({ hasText: text });
const column = (page: Page, text: string, name: string) =>
  rowOf(page, text).locator(`td[data-label="${name}"] > div`);

test('режим: включить на три раза, увидеть остаток и число исполнений задания', async ({
  panel,
  create,
}) => {
  await mode(panel, 'Повтор события').getByLabel('Сколько раз').fill('3');
  await toggle(panel, 'Повтор события').click();
  await expect(toggle(panel, 'Повтор события')).toBeChecked();
  await expect(told(panel)).toHaveText('«Повтор события»: включён.');
  await expect(mode(panel, 'Повтор события')).toContainText('осталось раз: 3');
  const task = await create('Одно исполнение');
  await expect(column(panel, task, 'Исполнений задания')).toHaveText('1');
  await expect(column(panel, task, 'Состояние')).toHaveText('Выполнена');
  await expect(column(panel, task, 'Версия')).toHaveText('3');
  await expect(column(panel, task, 'Получено отправок')).toHaveText('1');
  await expect(rowOf(panel, task)).toContainText('Одно исполнение');
  await expect(mode(panel, 'Повтор события')).toContainText('осталось раз: 2');
  await expect(panel.getByText('нарушений: 0')).toBeVisible();

  await toggle(panel, 'Повтор события').click();
  await expect(toggle(panel, 'Повтор события')).not.toBeChecked();
  await mode(panel, 'Задержка события').getByLabel('Задержка, секунд').fill('1.5');
  await panel.keyboard.press('Enter');
  await expect(mode(panel, 'Задержка события')).toContainText('до выключения, задержка 1.5 с');
  await panel.getByRole('button', { name: 'Выключить все сбои' }).click();
  await expect(panel.getByRole('switch', { checked: true })).toHaveCount(0);
});

test('режим для одной темы: ограничение видно', async ({ panel, stack }) => {
  await emulatorOf(stack).turnOn('drop_event', 2, { title: '<b>Чужая</b> тема' });
  await expect(mode(panel, 'Потеря события')).toContainText(
    'осталось раз: 2, только для заданий с темой «<b>Чужая</b> тема»',
  );
  await emulatorOf(stack).turnOn('drop_event', 2);
  await expect(mode(panel, 'Потеря события')).toContainText('осталось раз: 2');
  await expect(mode(panel, 'Потеря события')).not.toContainText('только для');
});

test('тема не теряется, когда режим выключают и включают, и об этом сказано', async ({
  panel,
  stack,
}) => {
  await emulatorOf(stack).turnOn('delay_event', 2, { ms: 1500, title: 'Чужая тема' });
  const row = mode(panel, 'Задержка события');
  await expect(toggle(panel, 'Задержка события')).toBeChecked();
  await toggle(panel, 'Задержка события').click();
  await expect(toggle(panel, 'Задержка события')).not.toBeChecked();
  await expect(row).toContainText('Включится только для заданий с темой «Чужая тема»');
  await panel.reload();
  await expect(row).toContainText('Включится только для заданий с темой «Чужая тема»');
  await toggle(panel, 'Задержка события').click();
  await expect(row).toContainText('только для заданий с темой «Чужая тема»');
  await expect(toggle(panel, 'Задержка события')).toBeChecked();

  await panel.getByRole('button', { name: 'Выключить все сбои' }).click();
  await expect(row).not.toContainText('Чужая тема');
  await toggle(panel, 'Задержка события').click();
  await expect(row).toContainText('Действует');
  await expect(row).not.toContainText('Чужая тема');
});

test('включить и сразу выключить, пока команда выполняется: выключен', async ({ panel }) => {
  const sent: unknown[] = [];
  await panel.route('**/control/failure-modes/**', async (route) => {
    sent.push(route.request().postDataJSON().enabled);
    await new Promise((ok) => setTimeout(ok, 700));
    await route.continue();
  });
  const button = toggle(panel, 'Потеря события');
  await button.click();
  await button.click();
  await expect.poll(() => sent).toEqual([true, false]);
  await expect(told(panel)).toHaveText('«Потеря события»: выключен.');
  await expect(button).not.toBeChecked();
  await button.click(); // nothing of the two clicks is remembered
  await expect(button).toBeChecked();
});

test('нажатия во время команды не пропадают, «Выключить все сбои» действует всегда', async ({
  panel,
}) => {
  // the emulator is slow to answer, so every next click comes while a command is under way
  await panel.route('**/control/failure-modes/**', async (route) => {
    await new Promise((ok) => setTimeout(ok, 700));
    await route.continue();
  });
  await toggle(panel, 'Потеря события').click();
  await toggle(panel, 'Повтор события').click();
  await expect(toggle(panel, 'Потеря события')).toBeChecked();
  await expect(toggle(panel, 'Повтор события')).toBeChecked();

  await toggle(panel, 'Неразборчивый ответ').click();
  await toggle(panel, 'Неразборчивое событие').click();
  await panel.getByRole('button', { name: 'Выключить все сбои' }).click();
  await expect(told(panel)).toHaveText('Все сбои выключены.');
  await expect(panel.getByRole('switch', { checked: true })).toHaveCount(0);
  await panel.waitForTimeout(1500); // nothing is left to come after it
  await expect(panel.getByRole('switch', { checked: true })).toHaveCount(0);
});

test('два исполнения одного задания отмечены словом', async ({ panel, create, stack }) => {
  const honest = await create('Честное');
  const doubled = await create('Двойное');
  await expect(column(panel, doubled, 'Исполнений задания')).toHaveText('1');
  await stack.emulatorDb.query(
    `INSERT INTO executions (operation_id, reference)
     SELECT operation_id, reference FROM executions WHERE reference = $1`,
    [doubled],
  );
  await expect(column(panel, doubled, 'Исполнений задания')).toHaveText(
    '2 — нарушение: исполнено больше одного раза',
  );
  await expect(panel.getByText('нарушений: 1')).toBeVisible();
  await expect(rowOf(panel, honest)).not.toContainText('нарушение');
});

test('сценарий «Потеря ответа с повтором»: две отправки, одно исполнение, «Выполнено»', async ({
  panel,
  create,
  client,
}) => {
  await toggle(panel, 'Потеря события').click();
  await expect(toggle(panel, 'Потеря события')).toBeChecked();
  await panel.getByRole('button', { name: 'Потеря ответа с повтором' }).click();
  await expect(told(panel)).toContainText('Теперь создайте задание');
  await expect(panel.getByRole('switch', { checked: true })).toHaveCount(3);
  await expect(toggle(panel, 'Потеря события')).not.toBeChecked();
  const task = await create('Ответ потеряется');
  await expect(column(panel, task, 'Получено отправок')).toHaveText('2');
  await expect(column(panel, task, 'Исполнений задания')).toHaveText('1');
  const status = async () =>
    ((await client.get(`/api/tasks/${task}`)).body as { status: { text: string } }).status.text;
  await expect.poll(status).toBe('Выполнено');
  await expect(panel.getByRole('switch', { checked: true })).toHaveCount(0); // all used up
});

test('обновление не трогает то, что печатают, и видит чужие изменения', async ({
  panel,
  create,
  stack,
}) => {
  const uses = mode(panel, 'Задержка ответа').getByLabel('Сколько раз');
  await uses.fill('12');
  const refreshed = () =>
    panel.waitForResponse((r) => r.url().endsWith('/control/overview') && r.ok());
  await create('Пока печатают');
  await expect(rowOf(panel, 'Пока печатают')).toHaveCount(1);
  await emulatorOf(stack).turnOn('hold_response', 4, { ms: 1 }); // by somebody else
  await expect(mode(panel, 'Задержка ответа')).toContainText('осталось раз: 4');
  await refreshed();
  await expect(uses).toBeFocused();
  await expect(uses).toHaveValue('12');
  await emulatorOf(stack).turnOff();
  await expect(toggle(panel, 'Задержка ответа')).not.toBeChecked();
  await panel.keyboard.press('End');
  await panel.keyboard.type('3');
  await expect(uses).toHaveValue('123');
});

test('плохое число не уходит на сервер', async ({ panel }) => {
  await mode(panel, 'Потеря события').getByLabel('Сколько раз').fill('0');
  await toggle(panel, 'Потеря события').click();
  await mode(panel, 'Задержка ответа').getByLabel('Задержка, секунд').fill('');
  await toggle(panel, 'Задержка ответа').click();
  await panel.waitForTimeout(300);
  await expect(panel.getByRole('switch', { checked: true })).toHaveCount(0);
  await expect(told(panel)).toHaveText('');
});

test('разметка в теме выводится текстом; на 375 px ничего не вылезает', async ({
  panel,
  create,
}) => {
  const title = `<img src="/x" onerror="alert(1)"><b>жирно</b> ${'длинное'.repeat(20)}`;
  await create(title);
  await expect(rowOf(panel, title)).toHaveCount(1);
  await expect(panel.locator('tbody').locator('img, b')).toHaveCount(0);
  await panel.setViewportSize({ width: 375, height: 700 });
  const overflow = () =>
    panel.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  for (const button of await panel.getByRole('button').all()) {
    expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(40);
  }
});

test('эмулятор пропал и вернулся: сказано словами, данные на месте', async ({
  stack,
  page,
  create,
}) => {
  await cleanStack(stack);
  await page.goto(stack.emulatorUrl);
  const task = await create('До обрыва');
  await expect(column(page, task, 'Исполнений задания')).toHaveText('1');
  await stack.killEmulator();
  await expect(told(page)).toContainText('Нет связи с эмулятором');
  await expect(rowOf(page, task)).toBeVisible();
  await page.getByRole('button', { name: 'Потерянный результат' }).click();
  await expect(told(page)).toContainText('Нет связи');
  await stack.startEmulator();
  await expect(told(page)).toHaveText('Связь с эмулятором восстановлена.');
});
