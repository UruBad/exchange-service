/**
 * Fills the running demonstration with one example of every state, the way people would do it:
 * through the API of the application and the control panel API of the emulator. It is safe to
 * repeat, also after an interrupted run, and other people may work in the stand meanwhile: every
 * failure is turned on for the title of one example only. Node runs this file as it is: npm run demo:seed.
 */
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

type Params = { ms?: number; title?: string };
type Mode = { kind: string; enabled: boolean; remaining: number | null; params: Params };
/** A failure that an example needs; it is always limited to the title of the example. */
type Failure = { kind: string; remaining: number | null; ms?: number };
type Content = { title: string; object_code: string; instructions: string };
/** What an operator sees of an operation; only what is needed here. */
type Card = {
  id: string;
  delivery: string;
  execution: string;
  row_version: number;
  allowed_actions: string[];
  open_discrepancies: string[];
  discrepancies: { kind: string }[];
  history: { action: string; after: { delivery?: string } | null }[];
  /** The record of the emulator; undefined until the order has reached it. */
  external?: { status: string; run_after: string; created_at: string; garbled_events: string[] };
};
type Example = {
  state: string;
  content: Content;
  failure?: Failure;
  /** Its traces stay when the state itself has passed, so a repeated run finds them. */
  reached(card: Card): boolean;
  /** It will never come: the order went out when the failure was not there. */
  missed?(card: Card): boolean;
  /** What a person does on the way to the state. */
  act?(card: Card): Promise<unknown>;
  note?: string;
};

const PASSWORD = 'demo';
const POLL_MS = 250;
const TIMEOUT_MS = 180_000;
const HOUR_MS = 3_600_000;

const APP = localAddress('DEMO_APP_URL', 'http://127.0.0.1:3100');
const EMULATOR = localAddress('DEMO_EMULATOR_URL', 'http://127.0.0.1:3200');
const CONTROL = `${EMULATOR}/control`;

function localAddress(name: string, fallback: string): string {
  const given = process.env[name] || fallback;
  const url = URL.canParse(given) ? new URL(given) : null;
  if (url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return url.origin;
  }
  console.error(
    `Демонстрационные данные работают только со стендом на этом компьютере: ${name}=${given}`,
  );
  process.exit(2);
}

// Requests

class Interrupted extends Error {}

/** Aborted by a signal or by the first example that fails; the reason says which. */
const stopping = new AbortController();
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(name, () => stopping.abort(new Interrupted()));
}
// a closed terminal takes the output with it, and the failures still have to be turned off
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});

type Reply = { status: number; body: unknown; cookie: string };
async function request(method: string, url: string, body?: object, cookie = ''): Promise<Reply> {
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', cookie },
    body: body ? JSON.stringify(body) : null,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  const json = /json/.test(response.headers.get('content-type') ?? '');
  return {
    status: response.status,
    body: json && text ? JSON.parse(text) : text,
    cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '',
  };
}

class Refused extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(what: string, { status, body }: Reply) {
    const { code, message = '' } = (body ?? {}) as { code?: string; message?: string };
    super(`${what}: ${status} ${message}`);
    this.status = status;
    this.code = code;
  }
}

async function expectOk(method: string, url: string, body?: object, cookie?: string) {
  stopping.signal.throwIfAborted();
  const reply = await request(method, url, body, cookie);
  if (reply.status < 200 || reply.status > 299) throw new Refused(`${method} ${url}`, reply);
  return reply;
}

async function signIn(login: string) {
  const { cookie } = await expectOk('POST', `${APP}/api/auth/login`, { login, password: PASSWORD });
  const send = (method: string, path: string, body?: object) =>
    expectOk(method, `${APP}/api${path}`, body, cookie);
  return Object.assign(
    async <T>(method: string, path: string, body?: object) =>
      (await send(method, path, body)).body as T,
    { send },
  );
}
type User = Awaited<ReturnType<typeof signIn>>;
let anna: User;
let olga: User;

// Examples

const isFinal = ({ execution }: Card) => execution === 'succeeded' || execution === 'failed';
const wasDelivery = (card: Card, delivery: string) =>
  card.history.some((h) => h.action === 'delivery_changed' && h.after?.delivery === delivery);
/** Due much later than usual. The record stays the same when the execution has come. */
const postponed = ({ external }: Card) =>
  external !== undefined &&
  Date.parse(external.run_after) - Date.parse(external.created_at) >= HOUR_MS / 2;
const SLOW: Failure = { kind: 'slow_execution', remaining: 1, ms: HOUR_MS };
const DOWN: Failure = { kind: 'unavailable', remaining: null };
const has = (card: Card, kind: string) => card.discrepancies.some((d) => d.kind === kind);

async function command(card: Card, name: string, body: object = {}) {
  try {
    await olga('POST', `/operator/operations/${card.id}/${name}`, {
      row_version: card.row_version,
      ...body,
    });
  } catch (err) {
    // the record has changed since it was read: it will be read again
    if (!(err instanceof Refused && err.status === 409)) throw err;
  }
}
/** Only the emulator being away for a while brings the other examples here. */
const retryIfStuck = async (card: Card) => {
  if (card.delivery === 'needs_help' && card.allowed_actions.includes('retry')) {
    await command(card, 'retry');
  }
};

const SUCCEEDED: Example = {
  state: 'Выполнено',
  content: {
    title: 'Осмотр насосной станции',
    object_code: 'OBJ-1001',
    instructions: 'Проверить давление на входе и выходе, записать показания.',
  },
  reached: (card) => card.execution === 'succeeded',
};
const FAILED: Example = {
  state: 'Не выполнено',
  content: {
    title: 'Замена фильтра на закрытом участке',
    object_code: 'OBJ-1099',
    instructions: 'Снять старый фильтр, поставить новый, проверить герметичность.',
  },
  reached: (card) => card.execution === 'failed',
  note: 'можно создать исправленное',
};
const REJECTED: Example = {
  state: 'Отклонено',
  content: {
    title: 'Покраска ограждения склада',
    object_code: 'OBJ-0000',
    instructions: 'Зачистить и покрасить ограждение в два слоя.',
  },
  reached: (card) => card.delivery === 'rejected',
  note: 'внешняя система не знает такого объекта',
};
const CORRECTION: Example = {
  state: 'Исправление отклонённого',
  content: { ...REJECTED.content, object_code: 'OBJ-1002' },
  reached: (card) => card.execution === 'succeeded',
};
const CONTRADICTION: Example = {
  state: 'Противоречие',
  content: {
    title: 'Испытание пожарного гидранта',
    object_code: 'OBJ-1008',
    instructions: 'Проверить напор и составить акт.',
  },
  reached: (card) => has(card, 'contradiction'),
  act: async (card) => {
    await retryIfStuck(card);
    if (card.execution === 'succeeded') {
      await expectOk('POST', `${CONTROL}/operations/${card.id}/revoke-result`, {});
    }
  },
  note: 'внешняя система отозвала результат, расхождение ждёт оператора',
};
const QUARANTINED: Example = {
  state: 'Неразобранное сообщение',
  content: {
    title: 'Диагностика вентиляции',
    object_code: 'OBJ-1009',
    instructions: 'Измерить расход воздуха в трёх точках.',
  },
  failure: { kind: 'malformed_event', remaining: 1 },
  // the broken message has arrived; the outcome came another way, with a reconciliation
  reached: (card) => isFinal(card) && card.external?.garbled_events.includes('delivered') === true,
  missed: ({ external }) =>
    /succeeded|failed/.test(external?.status ?? '') &&
    external?.garbled_events.every((status) => status === 'undelivered') === true,
  note: 'само задание выполнено, результат принесла сверка, сообщение ждёт в очереди',
};
const acceptedWithoutFailure = (card: Card) => card.delivery === 'accepted';
const NEEDS_HELP: Example = {
  state: 'Нужна помощь',
  content: {
    title: 'Проверка датчиков давления',
    object_code: 'OBJ-1003',
    instructions: 'Сверить показания датчиков с образцовым манометром.',
  },
  failure: DOWN,
  reached: (card) => wasDelivery(card, 'needs_help'),
  missed: acceptedWithoutFailure,
  act: async () => {},
  note: 'повтор отправки теперь сработает',
};
const RELEASED: Example = {
  state: 'Снято с контроля',
  content: {
    title: 'Промывка резервной линии',
    object_code: 'OBJ-1004',
    instructions: 'Промыть линию и взять пробу воды.',
  },
  failure: DOWN,
  reached: (card) => card.history.some((h) => h.action === 'control_released'),
  missed: acceptedWithoutFailure,
  act: async (card) => {
    if (!card.allowed_actions.includes('release')) return;
    await command(card, 'release', {
      reason: 'Исход уточняем у исполнителя по телефону',
      seen_discrepancies: card.open_discrepancies,
    });
  },
};
const OVERDUE: Example = {
  state: 'Результат задерживается',
  content: {
    title: 'Ремонт кровли котельной',
    object_code: 'OBJ-1005',
    instructions: 'Заменить повреждённые листы, проверить водосток.',
  },
  failure: SLOW,
  reached: (card) => postponed(card) && has(card, 'result_overdue'),
  missed: (card) => card.external !== undefined && (!postponed(card) || isFinal(card)),
  note: 'исполнение придёт через час после создания; чтобы увидеть снова, включите на панели «Долгое исполнение» и создайте задание',
};
const ACCEPTED: Example = {
  state: 'Принято',
  content: {
    title: 'Монтаж освещения во дворе',
    object_code: 'OBJ-1006',
    instructions: 'Установить четыре светильника, проверить датчик движения.',
  },
  failure: SLOW,
  reached: (card) => postponed(card) && card.delivery === 'accepted',
  missed: (card) => card.external !== undefined && !postponed(card),
  note: 'держится минуту-полторы, затем сверка отметит, что результат задерживается',
};
const WAITS: Example = {
  state: 'Ждёт повтора',
  content: {
    title: 'Поверка счётчиков воды',
    object_code: 'OBJ-1007',
    instructions: 'Снять показания, сверить с эталоном.',
  },
  failure: DOWN,
  reached: (card) => wasDelivery(card, 'retry_wait'),
  missed: acceptedWithoutFailure,
  act: async () => {},
  note: 'держится несколько секунд, затем повтор проходит и задание выполняется; чтобы увидеть снова, включите на панели «Долгая недоступность» и создайте задание',
};

/** The same for every run; the number changes only after an example that has been missed. */
function keyOf(example: Example, number: number): string {
  const hex = createHash('sha256').update(`demo-seed/${example.state}/${number}`).digest('hex');
  return hex.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

// Failures

const MODES = `${CONTROL}/failure-modes`;
const MODE_NAMES: Record<string, string> = {
  unavailable: 'Недоступность',
  lose_response_after_execution: 'Потеря ответа после исполнения',
  duplicate_event: 'Повтор события',
  delay_event: 'Задержка события',
  reorder_events: 'Нарушение порядка',
  drop_event: 'Потеря события',
  malformed_response: 'Неразборчивый ответ',
  malformed_event: 'Неразборчивое событие',
  hold_response: 'Задержка ответа',
  slow_execution: 'Долгое исполнение',
};
const OUR_TITLES = new Set(
  [NEEDS_HELP, RELEASED, WAITS, OVERDUE, ACCEPTED, QUARANTINED].map((e) => e.content.title),
);
/** How this script leaves a mode it has turned off: a person's "off" has no uses left over. */
const OFF_FOR_NOW = 1_000_000;
/** As this script has left it, or as one of its examples has used it up; nobody has touched it. */
const isOurs = ({ enabled, remaining, params }: Mode) =>
  params.title !== undefined && OUR_TITLES.has(params.title)
    ? enabled || remaining === 0
    : !enabled && remaining === OFF_FOR_NOW;
const namesOf = (modes: Iterable<Mode>) =>
  [...modes].map(({ kind }) => `«${MODE_NAMES[kind] ?? kind}»`).join(', ');

/** What a person had turned on, as it was when the seed took its place. */
const paused = new Map<string, Mode>();
/** Those of them that have been turned on again. */
const restored = new Map<string, Mode>();

const readModes = async () => (await expectOk('GET', MODES)).body as Mode[];
const turnOff = (kind: string) =>
  expectOk('PUT', `${MODES}/${kind}`, { enabled: false, remaining: OFF_FOR_NOW });

/** A failure for every task would spoil the examples; one for another title does not matter. */
async function pauseOthers() {
  const modes = (await readModes()).filter((mode) => mode.enabled);
  for (const mode of modes) {
    if (!isOurs(mode) && mode.params.title !== undefined) continue;
    if (!isOurs(mode)) paused.set(mode.kind, mode); // ours is what a killed run has left
    await turnOff(mode.kind);
  }
  if (paused.size > 0) {
    console.log(
      `На время заполнения выключены сбои, включённые вручную: ${namesOf(paused.values())}. В конце вернём.`,
    );
  }
}

async function arm({ kind, remaining, ms }: Failure, title: string) {
  const current = (await readModes()).find((mode) => mode.kind === kind);
  if (current && !isOurs(current)) {
    // a person has touched it since: what counts is how they have left it
    if (current.enabled) paused.set(kind, current);
    else paused.delete(kind);
  }
  const params = { title, ...(ms && { ms }) };
  await expectOk('PUT', `${MODES}/${kind}`, { enabled: true, remaining, params });
}

async function disarm({ kind }: Failure) {
  const current = (await readModes()).find((mode) => mode.kind === kind);
  if (current && isOurs(current)) await turnOff(kind);
}

/** Leaves the modes as they were before the run. What a person has changed since then stays. */
async function restoreModes() {
  const send = async (method: string, path = '', body?: object) => {
    const reply = await request(method, `${MODES}${path}`, body);
    if (reply.status !== 200) throw new Refused(`${method} ${MODES}${path}`, reply);
    return reply.body;
  };
  for (const mode of (await send('GET')) as Mode[]) {
    if (!isOurs(mode)) continue;
    const before = paused.get(mode.kind);
    const { enabled, remaining, params } = before ?? {
      enabled: false,
      remaining: null,
      params: {},
    };
    await send('PUT', `/${mode.kind}`, { enabled, remaining, params });
    if (before) restored.set(mode.kind, before);
  }
}

/** Never gives up at once: failures left on would spoil the demonstration. */
async function restoreForSure(): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await restoreModes();
      return true;
    } catch {
      await sleep(500); // the emulator may be starting again
    }
  }
  return false;
}

// Filling

const tasks = new Map<Example, string>();

async function readCard(example: Example, task: string): Promise<Card> {
  const query = new URLSearchParams({ q: example.content.title, limit: '200' });
  const { items } = await olga<{ items: { id: string; task_id: string }[] }>(
    'GET',
    `/operator/operations?${query}`,
  );
  const found = items.find((item) => item.task_id === task);
  if (!found) throw new Error(`Операция задания ${task} не найдена`);
  // the emulator first: what the card says is then at least as new
  const { body } = await expectOk('GET', `${CONTROL}/operations?reference=${task}`);
  const card = await olga<Card>('GET', `/operator/operations/${found.id}`);
  return { ...card, external: (body as Card['external'][])[0] };
}

async function waitFor(example: Example, until: (card: Card) => boolean): Promise<boolean> {
  const task = tasks.get(example) as string;
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const card = await readCard(example, task);
    if (until(card)) return true;
    if (example.missed?.(card)) return false;
    if (Date.now() > deadline) {
      throw new Error(`не дождались этого состояния, задание ${APP}/tasks/${task}`);
    }
    await (example.act ?? retryIfStuck)(card);
    await sleep(POLL_MS, undefined, { signal: stopping.signal });
  }
}

/** Creates the example, or finds that of an earlier run, and brings it to its state. */
async function reach(example: Example, corrects?: Example, until = example.reached) {
  const { content, failure } = example;
  for (let number = 1; ; number++) {
    if (failure) await arm(failure, content.title);
    let reply: Reply;
    try {
      reply = await anna.send('POST', '/tasks', {
        ...content,
        idempotency_key: keyOf(example, number),
        confirm_similar: true,
        ...(corrects && { corrects_task_id: tasks.get(corrects) }),
      });
    } catch (err) {
      if (!corrects || !(err instanceof Refused) || err.code !== 'ALREADY_CORRECTED') throw err;
      // a person has corrected it already, in a way of their own
      const original = `/tasks/${tasks.get(corrects)}`;
      const { corrected_by_task_id: id } = await anna<{ corrected_by_task_id: string }>(
        'GET',
        original,
      );
      tasks.set(example, id);
      break;
    }
    tasks.set(example, (reply.body as { id: string }).id);
    if (await waitFor(example, until)) break;
    // an earlier run has left this one; only one new task for each example in a run
    if (reply.status === 201) throw new Error('сбой на задание не подействовал');
  }
  if (failure) await disarm(failure);
  console.log(`  ${example.state}: «${content.title}»`);
}

/** Says which example an error belongs to. */
async function named(example: Example, work: Promise<unknown>) {
  try {
    await work;
  } catch (err) {
    stopping.signal.throwIfAborted(); // the first error counts
    throw new Error(`пример «${example.state}»: ${err instanceof Error ? err.message : err}`);
  }
}
const make = (example: Example, corrects?: Example, until?: Example['reached']) =>
  named(example, reach(example, corrects, until));

/** The first error stops all, and nothing is under way any more when it is thrown. */
async function together(works: Promise<unknown>[]) {
  const guarded = works.map((work) => work.catch((err) => stopping.abort(err)));
  await Promise.all(guarded);
  stopping.signal.throwIfAborted();
}

async function fill() {
  await pauseOthers();
  // it takes the longest to become late, so it goes first and the others do not wait for it
  await make(OVERDUE, undefined, (card) => postponed(card) && card.delivery === 'accepted');
  await together([SUCCEEDED, FAILED, REJECTED, CONTRADICTION].map((example) => make(example)));
  await make(CORRECTION, REJECTED);
  const unanswered = async () => {
    await make(NEEDS_HELP); // one by one: a failure is for one title at a time
    await make(RELEASED);
  };
  await together([make(QUARANTINED), unanswered()]);
  console.log('  Ждём, пока сверка заметит просроченный результат (до полутора минут)…');
  const late = waitFor(OVERDUE, OVERDUE.reached).then((came) => {
    if (!came) throw new Error('задание исполнено раньше, чем сверка это заметила');
  });
  await named(OVERDUE, late);

  // these two do not last, so they are the last ones
  await make(ACCEPTED);
  await make(WAITS);
}

async function report() {
  console.log('\nЧто получилось. Все задания создала anna:\n');
  for (const [{ state, content, note }, id] of tasks) {
    const { title, status } = await anna<{ title: string; status: { text: string } }>(
      'GET',
      `/tasks/${id}`,
    );
    const by = title === content.title ? '' : ', это исправление создано вручную';
    console.log(`${state}: «${title}»${by}${note ? ` (${note})` : ''}`);
    console.log(`  сейчас: ${status.text}`);
    console.log(`  ${APP}/tasks/${id}`);
  }
  console.log(`
Войти: ${APP}
  инициатор  anna / ${PASSWORD}  все задания выше
  инициатор  boris / ${PASSWORD}  чужих заданий не видит
  оператор   olga / ${PASSWORD}  очередь проблем: ${APP}/operator
  оператор   oleg / ${PASSWORD}  второй оператор
Панель сбоев: ${EMULATOR}
Повторный запуск новых заданий не добавит.`);
}

async function main(): Promise<number> {
  for (const address of [APP, EMULATOR]) {
    const ready = await request('GET', `${address}/health/ready`).catch(() => null);
    if (ready?.status !== 200) {
      console.error(
        `Стенд не отвечает: ${address}. Запустите его: docker compose up --build --wait`,
      );
      return 1;
    }
  }
  let code = 0;
  try {
    [anna, olga] = await Promise.all([signIn('anna'), signIn('olga')]);
    console.log('Создаём примеры, это займёт около двух минут:');
    await fill();
    await report();
  } catch (err) {
    code = stopping.signal.reason instanceof Interrupted ? 130 : 1;
    console.error(
      code === 130
        ? 'Остановлено. Запуск можно повторить.'
        : `Не получилось: ${err instanceof Error ? err.message : err}. Запуск можно повторить.`,
    );
  }
  const cleared = await restoreForSure();
  if (!cleared) {
    console.error(`Сбои для примеров могли остаться включёнными: проверьте панель ${EMULATOR}`);
    const left = [...paused.values()].filter(({ kind }) => !restored.has(kind));
    if (left.length > 0) console.error(`Включите снова сами: ${namesOf(left)}`);
    return code || 1;
  }
  const back = restored.size > 0 ? ` Снова включены ваши: ${namesOf(restored.values())}.` : '';
  console.log(`Сбои, нужные для примеров, выключены.${back}`);
  return code;
}

process.exitCode = await main();
