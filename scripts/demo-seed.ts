/**
 * Fills the running demonstration with one example of every state, the way people would do it:
 * through the API of the application and the control panel API of the emulator. It is safe to
 * repeat, also after an interrupted run. Node runs this file as it is: npm run demo:seed.
 */
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

type Mode = { kind: string; remaining: number | null; ms?: number };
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
  events: { reported: { status: string } | null }[];
  history: { action: string; after: { delivery?: string } | null }[];
};
type Example = {
  state: string;
  content: Content;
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
const THIRTY_DAYS_MS = 30 * 24 * 3_600_000;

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

const stopping = new AbortController();
for (const name of ['SIGINT', 'SIGTERM'] as const) process.on(name, () => stopping.abort());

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

async function expectOk(method: string, url: string, body?: object, cookie?: string) {
  stopping.signal.throwIfAborted();
  const reply = await request(method, url, body, cookie);
  if (reply.status < 200 || reply.status > 299) {
    const { message } = (reply.body ?? {}) as { message?: string };
    throw new Error(`${method} ${url}: ${reply.status} ${message ?? ''}`);
  }
  return reply;
}

async function signIn(login: string) {
  const { cookie } = await expectOk('POST', `${APP}/api/auth/login`, { login, password: PASSWORD });
  return async <T>(method: string, path: string, body?: object) =>
    (await expectOk(method, `${APP}/api${path}`, body, cookie)).body as T;
}
type User = Awaited<ReturnType<typeof signIn>>;
let anna: User;
let olga: User;

const failuresOff = () => expectOk('DELETE', `${CONTROL}/failure-modes`);
async function failuresOn(modes: Mode[]) {
  await failuresOff();
  for (const { kind, remaining, ms } of modes) {
    const body = { enabled: true, remaining, ...(ms && { params: { ms } }) };
    await expectOk('PUT', `${CONTROL}/failure-modes/${kind}`, body);
  }
}

// Examples

const isFinal = ({ execution }: Card) => execution === 'succeeded' || execution === 'failed';
const wasDelivery = (card: Card, delivery: string) =>
  card.history.some((h) => h.action === 'delivery_changed' && h.after?.delivery === delivery);
const has = (card: Card, kind: string) => card.discrepancies.some((d) => d.kind === kind);

const command = (card: Card, name: string, body: object = {}) =>
  olga('POST', `/operator/operations/${card.id}/${name}`, {
    row_version: card.row_version,
    ...body,
  });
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
const reportedFinal = ({ events }: Card) =>
  events.some(({ reported }) => reported?.status === 'succeeded');
const QUARANTINED: Example = {
  state: 'Неразобранное сообщение',
  content: {
    title: 'Диагностика вентиляции',
    object_code: 'OBJ-1009',
    instructions: 'Измерить расход воздуха в трёх точках.',
  },
  // the broken message names no operation; the outcome came another way, with a reconciliation
  reached: (card) => isFinal(card) && !reportedFinal(card),
  missed: (card) => isFinal(card) && reportedFinal(card),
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
  reached: (card) => has(card, 'result_overdue'),
  missed: isFinal,
  note: 'исполнение закончится через 30 дней',
};
const ACCEPTED: Example = {
  state: 'Принято',
  content: {
    title: 'Монтаж освещения во дворе',
    object_code: 'OBJ-1006',
    instructions: 'Установить четыре светильника, проверить датчик движения.',
  },
  reached: (card) => card.execution === 'running' || has(card, 'result_overdue'),
  missed: isFinal,
  note: 'держится минуту-полторы, затем сверка отметит, что результат задерживается',
};
const WAITS: Example = {
  state: 'Ждёт повтора',
  content: {
    title: 'Поверка счётчиков воды',
    object_code: 'OBJ-1007',
    instructions: 'Снять показания, сверить с эталоном.',
  },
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

const tasks = new Map<Example, string>();

async function readCard(example: Example, task: string): Promise<Card> {
  const query = new URLSearchParams({ q: example.content.title, limit: '200' });
  const { items } = await olga<{ items: { id: string; task_id: string }[] }>(
    'GET',
    `/operator/operations?${query}`,
  );
  const found = items.find((item) => item.task_id === task);
  if (!found) throw new Error(`Операция задания ${task} не найдена`);
  return olga<Card>('GET', `/operator/operations/${found.id}`);
}

async function waitFor(example: Example, until: (card: Card) => boolean): Promise<boolean> {
  const task = tasks.get(example) as string;
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const card = await readCard(example, task);
    if (until(card)) return true;
    if (example.missed?.(card)) return false;
    if (Date.now() > deadline) {
      throw new Error(`не дождались состояния «${example.state}», задание ${APP}/tasks/${task}`);
    }
    await (example.act ?? retryIfStuck)(card);
    await sleep(POLL_MS, undefined, { signal: stopping.signal });
  }
}

/** Creates the example, or finds that of an earlier run, and brings it to its state. */
async function reach(example: Example, corrects?: Example, until = example.reached) {
  for (let number = 1; number <= 20; number++) {
    const { id } = await anna<{ id: string }>('POST', '/tasks', {
      ...example.content,
      idempotency_key: keyOf(example, number),
      confirm_similar: true,
      ...(corrects && { corrects_task_id: tasks.get(corrects) }),
    });
    tasks.set(example, id);
    if (await waitFor(example, until)) {
      console.log(`  ${example.state}: «${example.content.title}»`);
      return;
    }
  }
  throw new Error(`пример «${example.state}» не получился: не включены ли сбои вручную?`);
}

/** The modes are on until every example of the group has got what it needs. */
async function withFailures(modes: Mode[], work: () => Promise<unknown>) {
  await failuresOn(modes);
  await work();
  await failuresOff();
}

async function fill() {
  await failuresOff();
  const slow: Mode = { kind: 'slow_execution', remaining: 1, ms: THIRTY_DAYS_MS };
  const down: Mode = { kind: 'unavailable', remaining: null };

  // it takes the longest to become late, so it goes first and the others do not wait for it
  const begun = (card: Card) => card.execution === 'running' || OVERDUE.reached(card);
  await withFailures([slow], () => reach(OVERDUE, undefined, begun));
  await Promise.all([SUCCEEDED, FAILED, REJECTED, CONTRADICTION].map((e) => reach(e)));
  await reach(CORRECTION, REJECTED);
  await withFailures([{ kind: 'malformed_event', remaining: 1 }], () => reach(QUARANTINED));
  await withFailures([down], () => Promise.all([reach(NEEDS_HELP), reach(RELEASED)]));
  console.log('  Ждём, пока сверка заметит просроченный результат (до полутора минут)…');
  if (!(await waitFor(OVERDUE, OVERDUE.reached))) throw new Error('задание исполнено раньше срока');

  // these two do not last, so they are the last ones
  await withFailures([slow], () => reach(ACCEPTED));
  await withFailures([down], () => reach(WAITS));
}

async function report() {
  console.log('\nЧто получилось. Все задания создала anna:\n');
  for (const [{ state, content, note }, id] of tasks) {
    const { status } = await anna<{ status: { text: string } }>('GET', `/tasks/${id}`);
    console.log(`${state}: «${content.title}»${note ? ` (${note})` : ''}`);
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
Все сбои выключены. Повторный запуск новых заданий не добавит.`);
}

/** Never gives up at once: failures left on would spoil the demonstration. */
async function failuresOffForSure(): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if ((await request('DELETE', `${CONTROL}/failure-modes`)).status === 204) return true;
    } catch {
      // the emulator may be starting again
    }
    await sleep(500);
  }
  return false;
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
  } catch (err) {
    code = stopping.signal.aborted ? 130 : 1;
    console.error(
      code === 130
        ? 'Остановлено. Запуск можно повторить.'
        : `Не получилось: ${err instanceof Error ? err.message : err}. Запуск можно повторить.`,
    );
  }
  if (!(await failuresOffForSure())) {
    console.error(`Сбои могли остаться включёнными: выключите их на панели ${EMULATOR}`);
    return code || 1;
  }
  if (code === 0) await report();
  return code;
}

process.exitCode = await main();
