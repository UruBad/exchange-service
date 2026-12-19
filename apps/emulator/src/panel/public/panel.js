const REFRESH_MS = 2000;
const TIMEOUT_MS = 10_000;

const MODES = {
  unavailable: ['Недоступность', 'На любой запрос отвечает «временно недоступна».'],
  lose_response_after_execution: [
    'Потеря ответа после исполнения',
    'Исполняет операцию и обрывает связь вместо ответа.',
  ],
  duplicate_event: ['Повтор события', 'Сообщение с итогом приходит дважды.'],
  delay_event: ['Задержка события', 'Сообщение с итогом приходит позже.'],
  reorder_events: ['Нарушение порядка', 'Сообщение «выполняется» приходит после итога.'],
  drop_event: ['Потеря события', 'Сообщение с итогом не приходит никогда.'],
  malformed_response: ['Неразборчивый ответ', 'На отправку приходит ответ, который не разобрать.'],
  malformed_event: ['Неразборчивое событие', 'Сообщение с итогом приходит наполовину.'],
  hold_response: ['Задержка ответа', 'Операция принята сразу, а ответ приходит позже.'],
  slow_execution: ['Долгое исполнение', 'Операция принята, но исполняется намного дольше.'],
};
/** Modes that wait, with the delay to offer, in seconds. */
const DELAYS = { delay_event: 60, hold_response: 15, slow_execution: 120 };
const STATUS = {
  accepted: 'Принята',
  running: 'Выполняется',
  succeeded: 'Выполнена',
  failed: 'Не выполнена',
};

const byId = (id) => document.getElementById(id);
/** Texts of operations come from people, so every text goes in as text, never as markup. */
function element(tag, { text, ...props } = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) node.setAttribute(name, value);
  if (text !== undefined) node.textContent = text;
  node.append(...children);
  return node;
}
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

async function call(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS), // the commands after this one are waiting
  });
  const reply = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(reply.message);
  return reply;
}

// Modes. The rows are built once, so a refresh never touches what is being typed.

const rows = new Map();

function numberField(label, props) {
  const input = element('input', { type: 'number', min: '1', inputmode: 'decimal', ...props });
  return [input, element('label', { text: label }, input)];
}

function buildMode({ kind, params }) {
  const [name, effect] = MODES[kind] ?? [kind, ''];
  const toggle = element('button', {
    type: 'button',
    role: 'switch',
    'aria-labelledby': `name-${kind}`,
    'aria-describedby': `state-${kind}`,
  });
  const state = element('p', { class: 'state', id: `state-${kind}` });
  const [uses, usesLabel] = numberField('Сколько раз', { step: '1', placeholder: 'без счёта' });
  const fields = element('form', { class: 'fields' }, usesLabel);
  let delay = null;
  if (kind in DELAYS) {
    const [input, label] = numberField('Задержка, секунд', { step: '0.1', min: '0.1' });
    input.required = true;
    input.value = String(params.ms ? params.ms / 1000 : DELAYS[kind]);
    delay = input;
    fields.append(label);
  }
  // wanted: what the last click asks for while its command waits; title: the only one it affects
  const row = { toggle, state, uses, delay, fields, wanted: null, title: undefined };
  fields.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault(); // a form with one field would send itself
    if (!isOn(row)) switchMode(kind, row);
  });
  toggle.addEventListener('click', () => switchMode(kind, row));
  rows.set(kind, row);
  const title = element('h3', { id: `name-${kind}`, text: name });
  byId('modes').append(
    element(
      'li',
      {},
      element('div', { class: 'head' }, title, toggle),
      element('p', { text: effect }),
      state,
      fields,
    ),
  );
}
/** After the commands that still wait, so that the second of two quick clicks turns it back. */
const isOn = ({ toggle, wanted }) =>
  wanted?.enabled ?? toggle.getAttribute('aria-checked') === 'true';

function switchMode(kind, row) {
  const { uses, delay, fields } = row;
  const enabled = !isOn(row);
  if (enabled && !fields.reportValidity()) return;
  const params = {
    ...(enabled && delay && { ms: Math.round(Number(delay.value) * 1000) }),
    ...(row.title && { title: row.title }),
  };
  const remaining = enabled && uses.value !== '' ? Number(uses.value) : null;
  const name = (MODES[kind] ?? [kind])[0];
  const wanted = { enabled };
  row.wanted = wanted;
  command(
    () => call('PUT', `/control/failure-modes/${kind}`, { enabled, remaining, params }),
    `«${name}»: ${enabled ? 'включён' : 'выключен'}.`,
  ).then(() => {
    if (row.wanted === wanted) row.wanted = null;
  });
}

function showMode({ kind, enabled, remaining, params }) {
  const row = rows.get(kind);
  const { toggle, state, uses, delay } = row;
  row.title = params.title;
  toggle.setAttribute('aria-checked', String(enabled));
  setText(toggle, enabled ? 'Включён' : 'Выключен');
  const left = remaining === null ? 'до выключения' : `осталось раз: ${remaining}`;
  const wait = params.ms ? `, задержка ${params.ms / 1000} с` : '';
  const used = remaining === 0 ? 'Сработал столько раз, сколько просили. ' : '';
  const only = params.title ? `только для заданий с темой «${params.title}»` : '';
  const next = only && `Включится ${only}. Снять ограничение: «Выключить все сбои».`;
  setText(state, enabled ? `Действует: ${left}${wait}${only && `, ${only}`}` : `${used}${next}`);
  for (const input of [uses, delay]) if (input) input.readOnly = enabled;
}

// Operations

const cell = (label, ...content) =>
  element('td', { 'data-label': label }, element('div', {}, ...content));

function operationRow(o) {
  const repeated = o.executions > 1;
  const row = element(
    'tr',
    repeated ? { class: 'violation' } : {},
    cell(
      'Задание',
      element('span', { text: o.title }),
      element('span', { class: 'reference', text: o.reference }),
    ),
    cell('Состояние', STATUS[o.status] ?? o.status),
    cell('Версия', String(o.version)),
    cell('Получено отправок', String(o.post_count)),
    cell(
      'Исполнений задания',
      repeated
        ? element('strong', { text: `${o.executions} — нарушение: исполнено больше одного раза` })
        : String(o.executions),
    ),
  );
  return row;
}

let shown = '';
function showOperations({ operations, totals }) {
  const now = JSON.stringify([operations, totals]);
  if (now === shown) return; // keeps a selection of text
  shown = now;
  const some = totals.operations > operations.length ? ` Показаны ${operations.length}.` : '';
  byId('totals').textContent =
    totals.operations === 0
      ? 'Операций ещё не было: создайте задание в приложении.'
      : `Операций: ${totals.operations}, исполнений: ${totals.executions}, нарушений: ${totals.violations}.${some}`;
  byId('operations').hidden = operations.length === 0;
  byId('operations').tBodies[0].replaceChildren(...operations.map(operationRow));
}

// Refresh

let started = 0;
let showing = 0;
let timer;

/** `told` is for what came of a command; trouble with a refresh has its own words. */
let offline = false;
async function refresh() {
  clearTimeout(timer);
  const number = ++started;
  try {
    const overview = await call('GET', '/control/overview');
    if (number > showing) {
      showing = number;
      for (const mode of overview.modes) {
        if (!rows.has(mode.kind)) buildMode(mode);
        showMode(mode);
      }
      showOperations(overview);
    }
    if (offline) tell('Связь с эмулятором восстановлена.');
    offline = false;
  } catch {
    if (!offline) tell('Нет связи с эмулятором. Показано то, что было известно раньше.', true);
    offline = true;
  }
  if (number === started) timer = setTimeout(refresh, REFRESH_MS);
}

function tell(text, failed = false) {
  byId('told').textContent = text;
  byId('told').classList.toggle('failed', failed);
}

let last = Promise.resolve();
/**
 * One at a time, in the order of the clicks: none is lost, and the last one decides. The buttons
 * stay enabled: a disabled one would lose the focus.
 */
function command(run, done) {
  last = last.then(() => perform(run, done));
  return last;
}
/** For commands about all modes: what was asked of one of them before no longer counts. */
function commandForAll(run, done) {
  for (const row of rows.values()) row.wanted = null;
  command(run, done);
}
async function perform(run, done) {
  try {
    await run();
    tell(done);
  } catch (err) {
    tell(`Не получилось: ${err.message}`, true);
  }
  showing = started; // a refresh that began before the command knows nothing of it
  await refresh();
}

for (const button of document.querySelectorAll('[data-scenario]')) {
  button.addEventListener('click', () =>
    commandForAll(
      () => call('POST', `/control/scenarios/${button.dataset.scenario}`, {}),
      `Сценарий «${button.textContent}» включён. Теперь создайте задание в приложении.`,
    ),
  );
}
byId('all-off').addEventListener('click', () =>
  commandForAll(() => call('DELETE', '/control/failure-modes'), 'Все сбои выключены.'),
);
refresh();
