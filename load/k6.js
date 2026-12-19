/**
 * 20 people for 10 minutes: 18 initiators and 2 operators, each with one session. After every
 * request a person thinks for 0.5 to 1.5 s, so each makes about one request a second; the screens
 * of the application refresh once in 3 s. Of the requests 60% are lists, 25% cards, 10% creations
 * and 5% commands of operators. Every answer is checked for what it says, not only for its status.
 *
 * The console output is the list for check.ts: one JSON line for every task that was answered,
 * every repeat and every wrong answer. Commands: load/report.md.
 */
import { sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Rate } from 'k6/metrics';

const API = __ENV.API_URL || 'http://api:3100';
const MODES = `${__ENV.EMULATOR_URL || 'http://emulator:3200'}/control/failure-modes`;
const NAME = __ENV.NAME || 'run';
const SECONDS = Number(__ENV.SECONDS || 600);
const FAILURES = __ENV.FAILURES === 'on';
const INITIATORS = 18;
const OPERATORS = 2;

const KINDS = {
  list: [
    ...['tasks_first', 'tasks_next', 'tasks_search', 'tasks_state', 'report'],
    ...['queue_first', 'queue_next', 'queue_kind', 'operations', 'operations_next'],
    ...['operations_search', 'discrepancies', 'runs', 'metrics'],
  ],
  card: ['task_card', 'operation_card', 'message_card'],
  create: ['create', 'create_repeat', 'create_similar'],
  command: ['retry', 'retry_batch', 'query_state', 'release', 'return', 'close', 'reconcile'],
};
const CODES = ['STALE', 'NOT_ALLOWED', 'SIMILAR_EXISTS', 'ALREADY_RUNNING'];

/** One sample for every request of a person: true if the answer was not the right one. */
const errors = new Rate('errors');
const created = new Counter('tasks_created');
const expected409 = new Counter('expected_409');
const batchRefused = new Counter('batch_items_refused');
/** The external system was away, and the operator was told so: only in the run with failures. */
const expected502 = new Counter('expected_502');

const thresholds = {
  'http_req_duration{type:read}': ['p(95)<300'],
  'http_req_duration{type:write}': ['p(95)<500'],
  'errors{scenario:people}': ['rate<0.01'],
  'http_req_failed{scenario:people}': ['rate<0.01'],
  // 20 people make 20 requests a second; far fewer would mean that the load was not there
  'http_reqs{scenario:people}': [`count>=${Math.floor(SECONDS * 17)}`],
};
// these are always true: only a metric with a threshold is in the summary by its tag
for (const kind of [...Object.values(KINDS).flat(), 'login']) {
  thresholds[`http_req_duration{kind:${kind}}`] = ['max>=0'];
}
for (const code of CODES) thresholds[`expected_409{code:${code}}`] = ['count>=0'];

export const options = {
  scenarios: {
    people: {
      // one long iteration for each person, so nobody is cut off in the middle of a request
      executor: 'per-vu-iterations',
      exec: 'person',
      vus: INITIATORS + OPERATORS,
      iterations: 1,
      maxDuration: `${SECONDS + 90}s`,
    },
    ...(FAILURES && {
      failures: {
        executor: 'per-vu-iterations',
        exec: 'failures',
        vus: 1,
        iterations: 1,
        maxDuration: `${SECONDS + 90}s`,
      },
    }),
  },
  thresholds,
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max', 'count'],
};

const chance = (share) => Math.random() < share;
const pick = (list) => list[Math.floor(Math.random() * list.length)];
/** One of [weight, value] pairs. */
function weighted(pairs) {
  let left = Math.random() * pairs.reduce((sum, [weight]) => sum + weight, 0);
  for (const [weight, value] of pairs) {
    left -= weight;
    if (left < 0) return value;
  }
  return pairs[0][1];
}
const think = () => sleep(0.5 + Math.random());
const log = (line) => console.log(JSON.stringify(line));

// Requests

const groupOf = (kind) => Object.keys(KINDS).find((group) => KINDS[group].includes(kind));
function request(kind, method, path, body) {
  const group = groupOf(kind);
  const type = group ? (group === 'list' || group === 'card' ? 'read' : 'write') : 'login';
  const expected = { read: [200], login: [204], write: [200, 201, 202, 409] }[type];
  if (FAILURES && kind === 'query_state') expected.push(502);
  return {
    method,
    url: `${API}${path}`,
    body: body ? JSON.stringify(body) : null,
    params: {
      headers: { 'content-type': 'application/json' },
      tags: { kind, type, name: kind },
      responseCallback: http.expectedStatuses(...expected),
      timeout: '30s',
    },
  };
}
const read = (response) => {
  let body = null;
  try {
    body = response.json();
  } catch {
    // an empty or a broken answer: the checks will say so
  }
  return { status: response.status, body, tags: response.request.tags };
};

/** `problem` returns what is wrong with the answer, or nothing. A throw is a wrong answer too. */
function judge(kind, { status, body }, problem) {
  let wrong;
  try {
    wrong = problem(status, body);
  } catch (err) {
    wrong = `ответ не такой: ${err}`;
  }
  errors.add(Boolean(wrong), { kind });
  if (wrong) log({ wrong, kind, status, code: body?.code, message: body?.message });
  return !wrong;
}
function call(kind, method, path, body, problem) {
  const { url, params, ...rest } = request(kind, method, path, body);
  const reply = read(http.request(method, url, rest.body, params));
  const ok = judge(kind, reply, problem);
  return { ...reply, ok };
}
const get = (kind, path, problem) =>
  call(kind, 'GET', path, null, (status, body) =>
    status === 200 ? problem(body) : `статус ${status}`,
  );
/** encodeURIComponent for every value: k6 has no URLSearchParams. */
const query = (params) =>
  Object.entries(params)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('&');

// Lists

const LIMIT = 50;
/** Reads a list page by page, and looks whether the pages are in order and never repeat a row. */
class Listing {
  constructor(path, time, oldestFirst = false) {
    Object.assign(this, { path, time, oldestFirst, cursor: null, filter: {} });
  }
  page(kind, filter, rowProblem, pageProblem) {
    const next = filter === null;
    if (!next) Object.assign(this, { filter, rowProblem, seen: {}, last: null });
    const params = { ...this.filter, limit: LIMIT, cursor: next ? this.cursor : null };
    const { body, ok } = get(kind, `${this.path}?${query(params)}`, ({ items, next_cursor }) => {
      if (items.length > LIMIT) return `строк ${items.length}`;
      if (next_cursor && items.length < LIMIT) return 'неполная страница не последняя';
      for (const item of items) {
        const at = item[this.time];
        if (this.seen[item.id]) return `строка ${item.id} повторилась`;
        if (this.last && (this.oldestFirst ? at < this.last : at > this.last)) return 'порядок';
        this.seen[item.id] = true;
        this.last = at;
        const wrong = this.rowProblem?.(item);
        if (wrong) return `${wrong}: ${item.id}`;
      }
      return pageProblem?.(items);
    });
    this.cursor = ok ? body.next_cursor : null;
    return ok ? body : { items: [] };
  }
}

const WORDS = ['насоса', 'Фильтра', 'кровли', 'ОСМОТР', 'ремонт', 'цех 1', 'OBJ-1007', 'obj-1003'];
const contains = (item, q) =>
  [item.title, item.object_code].some((text) => text.toLowerCase().includes(q.toLowerCase()));

// Initiator

const STEPS = [
  'Проверить давление на входе и выходе, записать показания в журнал.',
  'Отключить питание, убедиться в отсутствии напряжения, повесить табличку.',
  'Снять старый узел, поставить новый, проверить герметичность соединений.',
  'Сверить показания с образцовым прибором в трёх точках диапазона.',
  'Сделать фотографии до и после работ, приложить к акту.',
];
function newTask() {
  const steps = STEPS.slice(0, 1 + Math.floor(Math.random() * STEPS.length));
  return {
    title: `${pick(['Осмотр', 'Ремонт', 'Замена'])} ${pick(['насоса', 'фильтра', 'кровли'])}, заявка ${crypto.randomUUID().slice(0, 13)}`,
    object_code: weighted([
      [92, `OBJ-${1001 + Math.floor(Math.random() * 10)}`],
      [4, 'OBJ-1099'], // will fail
      [4, 'OBJ-2000'], // will be rejected
    ]),
    instructions: steps.join(' '),
    idempotency_key: crypto.randomUUID(),
  };
}

const STATES = ['succeeded', 'failed', 'rejected', 'released', 'needs_help', 'overdue'];

function initiator(me) {
  const tasks = new Listing('/api/tasks', 'created_at');
  const report = new Listing('/api/report', 'confirmed_at');
  /** What the lists have shown and what has been created: a card must say the same. */
  const known = {};
  let ids = [];
  let newest = null;
  const remember = (items) => {
    for (const item of items) known[item.id] = { ...known[item.id], ...item };
    ids = Object.keys(known);
  };

  const taskProblem = (item) => {
    if (item.status.code !== 'succeeded') return;
    if (!item.result || !item.confirmed_at) return 'выполнено без результата';
  };
  const lists = {
    tasks_first: () => {
      // only this session creates tasks of this person
      const newestFirst = (items) =>
        newest && items[0]?.id !== newest ? `созданное задание не первое: ${newest}` : undefined;
      return tasks.page('tasks_first', {}, taskProblem, newestFirst).items;
    },
    tasks_next: () => (tasks.cursor ? tasks.page('tasks_next', null).items : lists.tasks_first()),
    tasks_search: () => {
      const own = newest && chance(0.2) ? known[newest] : null;
      const q = own ? own.title.slice(-13) : pick(WORDS);
      return tasks.page(
        'tasks_search',
        { q },
        (item) => (contains(item, q) ? taskProblem(item) : 'не подходит под поиск'),
        (items) =>
          own && !items.some(({ id }) => id === newest) ? `не нашлось ${newest}` : undefined,
      ).items;
    },
    tasks_state: () => {
      const state = pick(STATES);
      return tasks.page('tasks_state', { state }, (item) =>
        item.status.code === state ? taskProblem(item) : `состояние ${item.status.code}`,
      ).items;
    },
    report: () => {
      if (report.cursor && chance(0.3)) return report.page('report', null).items;
      const from = new Date(Date.now() - pick([7, 30, 60]) * 86_400_000).toISOString();
      return report.page('report', { from }, (item) =>
        item.status.code !== 'succeeded' || item.confirmed_at < from
          ? 'в отчёте лишнее'
          : taskProblem(item),
      ).items;
    },
  };
  const list = () =>
    remember(
      lists[
        weighted([
          [35, 'tasks_first'],
          [30, 'tasks_next'],
          [15, 'tasks_search'],
          [10, 'tasks_state'],
          [10, 'report'],
        ])
      ](),
    );

  const card = () => {
    if (ids.length === 0) return list();
    const before = known[pick(ids)];
    get('task_card', `/api/tasks/${before.id}`, (task) => {
      for (const field of ['id', 'title', 'object_code', 'instructions']) {
        if (before[field] && task[field] !== before[field]) return `другое поле ${field}`;
      }
      if (!task.instructions) return 'нет содержания';
      return taskProblem(task);
    });
  };

  /** Any answer that names the task is written down; check.ts looks for it in the databases. */
  const note = (input, { status, body }) => {
    if (status === 201) created.add(1);
    if ((status === 201 || status === 200) && body?.id) {
      log({ task: body.id, status, key: input.idempotency_key, title: input.title, author: me });
    }
  };
  const sameContent = (input, body) =>
    body.title === input.title &&
    body.object_code === input.object_code &&
    body.instructions === input.instructions;
  const createProblem = (input, expected) => (status, body) => {
    if (status !== expected) return `статус ${status} вместо ${expected}`;
    if (!body.id || !sameContent(input, body)) return 'другое содержание';
    if (status === 201 && body.status.code !== 'pending') return `состояние ${body.status.code}`;
  };
  const send = (kind, input, problem) => {
    const reply = call(kind, 'POST', '/api/tasks', input, problem);
    note(input, reply);
    return reply;
  };
  const finish = (input, { body }) => {
    newest = body.id;
    remember([body]);
    lastInput = input;
  };
  let lastInput = null;

  /** The form was sent twice at the same moment; one answer is 201 and the other is 200. */
  const doubleClick = (input) => {
    const replies = http
      .batch(['create', 'create_repeat'].map((kind) => request(kind, 'POST', '/api/tasks', input)))
      .map(read);
    const statuses = replies.map(({ status }) => status).sort();
    const one = statuses.join() === '200,201' && replies[0].body?.id === replies[1].body?.id;
    replies.forEach((reply, i) => {
      note(input, reply);
      judge(i === 0 ? 'create' : 'create_repeat', reply, (_status, body) =>
        one && sameContent(input, body) ? undefined : `двойное нажатие: ответы ${statuses}`,
      );
    });
    if (one) finish(input, replies[0]);
  };

  const create = () => {
    if (lastInput && chance(0.05)) {
      // the same work once more, on purpose: a warning first, then an agreement with the same key
      const input = { ...lastInput, idempotency_key: crypto.randomUUID() };
      const { ok } = call('create_similar', 'POST', '/api/tasks', input, (status, body) => {
        if (status !== 409 || body.code !== 'SIMILAR_EXISTS') return `статус ${status}`;
        if (!body.tasks.some((task) => task.title === input.title)) return 'нет похожего';
        expected409.add(1, { code: body.code });
      });
      if (!ok) return;
      think();
      const agreed = { ...input, confirm_similar: true };
      const reply = send('create', agreed, createProblem(input, 201));
      if (reply.ok) finish(input, reply);
      return;
    }
    const input = newTask();
    if (chance(0.05)) return doubleClick(input);
    let reply = send('create', input, createProblem(input, 201));
    // as the form does it: no answer, so the same key again
    for (let i = 0; i < 3 && (reply.status === 0 || reply.status >= 500); i++) {
      log({ unknown: input.idempotency_key });
      think();
      reply = send('create_repeat', input, (status, body) =>
        createProblem(input, status === 201 ? 201 : 200)(status, body),
      );
    }
    if (!reply.ok) return;
    finish(input, reply);
    if (chance(0.05)) {
      think();
      const first = reply.body.id;
      send('create_repeat', input, (status, body) =>
        status === 200 && body.id === first && sameContent(input, body)
          ? undefined
          : `повтор: статус ${status}, задание ${body?.id} вместо ${first}`,
      );
    }
  };
  // a creation is 1.2 requests on average
  return () =>
    weighted([
      [59, list],
      [22, card],
      [8.5, create],
    ])();
}

// Operator

const REASON = 'Разобрано по телефону с исполнителем';

function operator() {
  const queue = new Listing('/api/operator/queue', 'since', true);
  const operations = new Listing('/api/operator/operations', 'created_at');
  const discrepancies = new Listing('/api/operator/discrepancies', 'opened_at');
  /** Rows of the queue on the screen, without those already dealt with. */
  let problems = [];
  let readAt = 0;
  let released = [];
  let shown = [];

  const itemProblem = (item) =>
    item.reason && item.recommended_action && item.row_version >= 1 ? undefined : 'пустая строка';
  const readQueue = (kind, filter, problem = itemProblem) => {
    const { items } = queue.page(kind, filter, problem);
    problems = filter === null ? [...problems, ...items] : items;
    readAt = Date.now();
  };
  const signs = (filter) => (item) => {
    const other = Object.keys(filter).find((name) => item[name] !== filter[name]);
    return other ? `не тот признак ${other}` : undefined;
  };
  const readReleased = () => {
    const filter = { control: 'released' };
    released = operations.page('operations', filter, signs(filter)).items;
  };
  const lists = {
    queue_first: () => readQueue('queue_first', {}),
    queue_next: () => (queue.cursor ? readQueue('queue_next', null) : lists.queue_first()),
    queue_kind: () => {
      const kind = pick(['operation', 'discrepancy', 'inbox']);
      readQueue('queue_kind', { kind }, (item) =>
        item.type === kind ? itemProblem(item) : `в отборе ${kind} строка ${item.type}`,
      );
    },
    operations: () => {
      if (chance(0.3)) return readReleased();
      const filter = pick([
        {},
        { delivery: 'needs_help' },
        { delivery: 'accepted', execution: 'running' },
        { execution: 'failed' },
        { delivery: 'rejected' },
      ]);
      shown = operations.page('operations', filter, signs(filter)).items;
    },
    operations_next: () => {
      if (!operations.cursor) return lists.operations();
      shown = operations.page('operations_next', null).items;
    },
    operations_search: () => {
      const q = pick(WORDS);
      shown = operations.page('operations_search', { q }, (item) =>
        contains(item, q) ? undefined : 'не подходит под поиск',
      ).items;
    },
    discrepancies: () => {
      if (discrepancies.cursor && chance(0.3)) return discrepancies.page('discrepancies', null);
      const filter = pick([{}, { state: 'open' }, { kind: 'missed_update' }]);
      const same = { status: filter.state, kind: filter.kind };
      for (const name of Object.keys(same)) if (!same[name]) delete same[name];
      discrepancies.page('discrepancies', filter, signs(same));
    },
    runs: () =>
      get('runs', '/api/operator/reconciliation/runs?limit=20', ({ items }) =>
        items.length === 20 ? undefined : `запусков ${items.length}`,
      ),
    metrics: () =>
      get('metrics', '/api/operator/metrics', (m) =>
        m.queue_size >= 0 && m.last_successful_run_at ? undefined : 'нет чисел',
      ),
  };
  const list = () =>
    lists[
      weighted([
        [35, 'queue_first'],
        [15, 'queue_next'],
        [10, 'queue_kind'],
        [12, 'operations'],
        [8, 'operations_next'],
        [8, 'operations_search'],
        [6, 'discrepancies'],
        [3, 'runs'],
        [3, 'metrics'],
      ])
    ]();

  const readCard = (id, version = 0) =>
    get('operation_card', `/api/operator/operations/${id}`, (o) => {
      if (o.id !== id || !o.title || !o.instructions) return 'не та операция';
      if (o.row_version < version) return `версия ${o.row_version}, раньше была ${version}`;
      if (!o.history.some((h) => h.action === 'task_created')) return 'в истории нет создания';
      if (o.delivery !== 'pending' && o.attempts.length === 0) return 'нет попыток';
      if (o.execution !== 'succeeded') return;
      const proof = (h) => h.action === 'fact_applied' && h.after.execution === 'succeeded';
      if (!o.result || !o.history.some(proof)) return 'итог без результата или истории';
    });
  const card = () => {
    const item = chance(0.7) ? pick(problems) : pick(shown);
    if (!item) return list();
    if (item.type === 'inbox') {
      return get('message_card', `/api/operator/inbox/${item.id}`, (m) =>
        m.id === item.id && m.body.length > 0 ? undefined : 'не то сообщение',
      );
    }
    const id = item.type ? item.operation_id : item.id;
    if (!id) return list(); // an operation that is not ours has no card
    readCard(id, item.type === 'discrepancy' ? 0 : item.row_version);
  };

  /** A release is also refused for a new discrepancy, which does not raise the version. */
  const isFresh = ({ row_version, seen_discrepancies: seen }, current) =>
    current.row_version !== row_version ||
    Boolean(seen && current.open_discrepancies.some((id) => !seen.includes(id)));
  /** A refusal is right if somebody has been faster, and then it shows the fresh state. */
  const command = (kind, path, body, problem) =>
    call(kind, 'POST', path, body, (status, answer) => {
      if (status === 409 && ['STALE', 'NOT_ALLOWED', 'ALREADY_RUNNING'].includes(answer.code)) {
        if (!answer.current) return 'в отказе нет свежего состояния';
        if (answer.code === 'STALE' && !isFresh(body, answer.current)) return 'версия прежняя';
        expected409.add(1, { code: answer.code });
        return;
      }
      if (FAILURES && status === 502 && answer.code === 'STATE_UNAVAILABLE') {
        expected502.add(1);
        return;
      }
      if (status !== (kind === 'reconcile' ? 202 : 200)) return `статус ${status}`;
      return problem(answer);
    });
  const OUTCOMES = ['applied', 'stale', 'duplicate', 'conflict', 'not_found'];
  /** `of` is an operation: a row of the queue about it, its card or its row in a list. */
  const commands = {
    retry: (of) =>
      command(
        'retry',
        `/api/operator/operations/${of.id}/retry`,
        { row_version: of.row_version },
        ({ current }) =>
          current.id === of.id &&
          current.delivery === 'pending' &&
          current.row_version === of.row_version + 1
            ? undefined
            : 'повтор не записан',
      ),
    'query-state': (of) =>
      command(
        'query_state',
        `/api/operator/operations/${of.id}/query-state`,
        { row_version: of.row_version },
        ({ outcome, current }) =>
          OUTCOMES.includes(outcome) && current.id === of.id ? undefined : `исход ${outcome}`,
      ),
    release: (of) =>
      command(
        'release',
        `/api/operator/operations/${of.id}/release`,
        {
          row_version: of.row_version,
          reason: REASON,
          seen_discrepancies: of.open_discrepancies,
        },
        ({ current }) =>
          current.control === 'released' && current.released_reason === REASON
            ? undefined
            : 'не снято с контроля',
      ),
    return: (of) =>
      command(
        'return',
        `/api/operator/operations/${of.id}/return`,
        { row_version: of.row_version, reason: REASON },
        ({ current }) => (current.control === 'active' ? undefined : 'не вернулось'),
      ),
  };
  const close = (item) => {
    const what = item.type === 'inbox' ? 'inbox' : 'discrepancies';
    command(
      'close',
      `/api/operator/${what}/${item.id}/close`,
      { row_version: item.row_version, reason: REASON },
      ({ current }) =>
        current.closed_at && current.close_reason === REASON ? undefined : 'не закрыто',
    );
  };
  const batch = () => {
    const items = problems.filter((p) => p.group_retry).slice(0, 2 + Math.floor(Math.random() * 6));
    if (items.length === 0) return false;
    problems = problems.filter((p) => !items.includes(p));
    command(
      'retry_batch',
      '/api/operator/operations/retry-batch',
      { items: items.map(({ id, row_version }) => ({ id, row_version })) },
      ({ results }) => {
        if (results.map((r) => r.id).join() !== items.map((i) => i.id).join()) return 'не те';
        const refused = results.filter((r) => !r.ok);
        batchRefused.add(refused.length);
        const sent = new Map(items.map((i) => [i.id, i]));
        const bad = refused.find((r) =>
          r.code === 'STALE' ? !isFresh(sent.get(r.id), r) : r.code !== 'NOT_ALLOWED',
        );
        return bad && `в списке ${bad.code}, версия ${bad.row_version}`;
      },
    );
    return true;
  };
  const giveBack = () => {
    if (released.length === 0) {
      readReleased();
      think();
    }
    const [of] = released.splice(Math.floor(Math.random() * released.length), 1);
    if (of) commands.return(of);
    return Boolean(of);
  };

  const act = () => {
    if (chance(0.02)) {
      return command('reconcile', '/api/operator/reconciliation/runs', {}, (run) =>
        run.status === 'queued' ? undefined : `запуск ${run.status}`,
      );
    }
    if (chance(0.15) && giveBack()) return;
    if (problems.length === 0 || Date.now() - readAt > 15_000) {
      lists.queue_first();
      think();
    }
    if (chance(0.1) && batch()) return;
    const item = pick(problems);
    if (!item) {
      // nothing waits: asking about any operation is still a command
      if (shown.length === 0) lists.operations();
      if (shown.length > 0) commands['query-state'](pick(shown));
      return;
    }
    const same = (p) => p === item || (p.operation_id && p.operation_id === item.operation_id);
    problems = problems.filter((p) => !same(p));
    if (item.type === 'operation' && item.group_retry && chance(0.6)) return commands.retry(item);
    // a problem that no command settles is closed; the advice for the others names the command
    if (item.type === 'inbox' || (item.type === 'discrepancy' && !item.recommended_command)) {
      return close(item);
    }
    // the version of the operation is on its card
    const { body, ok } = readCard(item.operation_id);
    think();
    if (!ok) return;
    const name = weighted([
      [50, 'query-state'],
      [50, 'release'],
    ]);
    commands[body.allowed_actions.includes(name) ? name : 'query-state'](body);
  };

  return () =>
    weighted([
      [66, act], // often reads a list or a card first
      [14, card],
      [17, list],
    ])();
}

// Scenarios

export function person() {
  const number = exec.scenario.iterationInTest;
  const until = Date.now() + SECONDS * 1000;
  sleep(Math.random() * 2); // people do not begin at the same moment
  const login =
    number < INITIATORS
      ? `load-initiator-${number + 1}`
      : `load-operator-${number - INITIATORS + 1}`;
  const { ok } = call('login', 'POST', '/api/auth/login', { login, password: 'demo' }, (status) =>
    status === 204 ? undefined : `вход ${login}: статус ${status}`,
  );
  if (!ok) exec.test.abort(`${login} не вошёл`);
  const step = number < INITIATORS ? initiator(login) : operator();
  while (Date.now() < until) {
    think();
    step();
  }
}

/** From 20% to 40% of the time every answer to a sending is lost, then 45 s without any answer. */
export function failures() {
  const set = (method, kind, body) => {
    const url = kind ? `${MODES}/${kind}` : MODES;
    const headers = { 'content-type': 'application/json' };
    const response = http.request(method, url, body ? JSON.stringify(body) : null, { headers });
    if (response.status >= 300) exec.test.abort(`сбой ${kind}: ${response.status}`);
    log({ failures: kind ?? 'off', at: new Date().toISOString() });
  };
  const on = (kind, params = {}) => set('PUT', kind, { enabled: true, remaining: null, params });
  sleep(SECONDS * 0.2);
  // the events are late too, or "running" would confirm the acceptance and nothing would be repeated
  on('reorder_events');
  on('delay_event', { ms: 5000 });
  on('lose_response_after_execution');
  sleep(SECONDS * 0.2);
  set('DELETE');
  sleep(SECONDS * 0.1);
  on('unavailable');
  sleep(Math.min(45, SECONDS * 0.2));
  set('DELETE');
}

// Summary

export function handleSummary({ metrics, state }) {
  const round = (n) => Math.round((n ?? 0) * 100) / 100;
  const timing = (tag) => {
    const v = metrics[`http_req_duration{${tag}}`]?.values;
    if (!v?.count) return null;
    const [p95, p99] = [v['p(95)'], v['p(99)']];
    return {
      count: v.count,
      median: round(v.med),
      p95: round(p95),
      p99: round(p99),
      max: round(v.max),
    };
  };
  const kinds = {};
  const mix = {};
  let total = 0;
  for (const [group, names] of Object.entries(KINDS)) {
    mix[group] = 0;
    for (const name of names) {
      const t = timing(`kind:${name}`);
      if (!t) continue;
      kinds[name] = t;
      mix[group] += t.count;
      total += t.count;
    }
  }
  for (const group of Object.keys(mix)) mix[group] = `${round((mix[group] / total) * 100)}%`;
  const sum = (name) => metrics[name]?.values.count ?? 0;
  const failed = [];
  for (const [name, metric] of Object.entries(metrics)) {
    for (const [rule, { ok }] of Object.entries(metric.thresholds ?? {})) {
      if (!ok) failed.push(`${name}: ${rule}`);
    }
  }
  const summary = {
    name: NAME,
    failures: FAILURES,
    seconds: round((state?.testRunDurationMs ?? 0) / 1000),
    requests: total,
    requests_per_second: round(total / SECONDS),
    mix,
    read: timing('type:read'),
    write: timing('type:write'),
    error_rate: metrics['errors{scenario:people}']?.values.rate ?? null,
    errors: metrics['errors{scenario:people}']?.values.passes ?? null,
    http_failed_rate: metrics['http_req_failed{scenario:people}']?.values.rate ?? null,
    expected_409: Object.fromEntries(CODES.map((c) => [c, sum(`expected_409{code:${c}}`)])),
    batch_items_refused: sum('batch_items_refused'),
    expected_502: sum('expected_502'),
    tasks_created: sum('tasks_created'),
    login: timing('kind:login'),
    thresholds_failed: failed,
    kinds,
  };
  const text = JSON.stringify(summary, null, 2);
  return { stdout: `${text}\n`, [`/tmp/${NAME}.json`]: `${text}\n` };
}
