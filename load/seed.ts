/**
 * Fills the empty load stand with 5000 tasks of 20 people, written straight into both databases so
 * that the two sides agree. The rows are volume for the load and prove nothing about the exchange.
 * The end waits for a reconciliation, which has to find exactly the discrepancies made here.
 * Run: npx tsx load/seed.ts
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { hashPassword } from '../apps/api/src/auth/password.js';
import { withTx } from '../apps/api/src/db/tx.js';
import { canonical } from '../apps/api/src/exchange/canonical.js';
import { takeRunLock } from '../apps/api/src/reconcile/run-lock.js';
import { contentHash, similarityHash } from '../apps/api/src/tasks/content.js';
import { openStand, SEEDED_TASKS, sleep } from './stand.js';

const INITIATORS = 20;
const OPERATORS = 2;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

/** How many tasks of each kind: 5000 in all. `late` ones have got their result from a reconciliation. */
const MIX = {
  succeeded: 3820,
  helped: 150, // needed help once, an operator has sent it again
  late: 80,
  garbled: 60, // the same, and the broken message waits in the queue
  failed: 150,
  rejected: 150,
  needs_help: 300,
  released: 60,
  overdue: 80,
  contradiction: 60,
  missing: 20,
  mismatch: 10,
  running_now: 60, // will be done in the first minutes of the load, until then it is overdue
} as const;
type Kind = keyof typeof MIX;
const UNKNOWN_TO_US = 20;
const CORRECTED = { failed: 50, rejected: 70 };
const RUNS = 2000;

/** The same stand every time, but for the ids. */
let state = 20_261_218;
function random(): number {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}
const between = (from: number, to: number) => from + random() * (to - from);
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;

const WORKS = [
  ...['Осмотр', 'Ремонт', 'Замена', 'Поверка', 'Промывка', 'Наладка', 'Диагностика', 'Окраска'],
  ...['Утепление', 'Испытание', 'Монтаж', 'Демонтаж'],
];
const THINGS = [
  ...['насоса', 'фильтра', 'задвижки', 'счётчика воды', 'датчика давления', 'вентиляции'],
  ...['кровли', 'освещения', 'ограждения', 'котла', 'пожарного гидранта', 'щита управления'],
];
const PLACES = ['цех', 'склад', 'корпус', 'котельная', 'участок', 'станция'];
const STEPS = [
  'Проверить давление на входе и выходе, записать показания в журнал.',
  'Отключить питание, вывесить предупреждающую табличку, убедиться в отсутствии напряжения.',
  'Снять старый узел, очистить посадочное место, поставить новый, проверить герметичность.',
  'Сверить показания с образцовым прибором в трёх точках диапазона.',
  'Сделать фотографии до и после работ, приложить к акту.',
  'Предупредить дежурного по объекту за час до начала и после окончания работ.',
  'При отклонении больше пяти процентов остановить работы и сообщить мастеру.',
];

type Row = Record<string, unknown>;
/** In the order of writing: the later tables refer to the earlier ones. */
const app = {
  users: [] as Row[],
  tasks: [] as Row[],
  operations: [] as Row[],
  delivery_attempts: [] as Row[],
  inbox_events: [] as Row[],
  operator_actions: [] as Row[],
  audit_log: [] as Row[],
  discrepancies: [] as Row[],
  reconciliation_runs: [] as Row[],
};
const emulator = {
  operations: [] as Row[],
  executions: [] as Row[],
  outgoing_events: [] as Row[],
};

const iso = (ms: number) => new Date(ms).toISOString();
const bytes = (text: string) => `\\x${Buffer.from(text, 'utf8').toString('hex')}`;

type Outcome = {
  result: { summary: string; reference: string } | null;
  error: { code: string; message: string } | null;
};
type External = 'accepted' | 'running' | 'succeeded' | 'failed';
const NONE: Outcome = { result: null, error: null };
const REVOKED = {
  code: 'RESULT_REVOKED',
  message: 'Акт отозван: при проверке работ нашли ошибку',
};
const WORDS: Record<External, string> = {
  accepted: 'принято',
  running: 'выполняется',
  succeeded: 'выполнено',
  failed: 'не выполнено',
};
const snapshot = (id: string, version: number, status: External, { result, error }: Outcome) => ({
  operation_id: id,
  version,
  status,
  ...(result && { result }),
  ...(error && { error }),
});

let operators: string[] = [];

/** One task with everything that the exchange would have left about it on both sides. */
class Story {
  readonly task = randomUUID();
  readonly id = randomUUID();
  private attempts = 0;
  private at: number;
  private readonly content: { title: string; object_code: string; instructions: string };
  /** As the application holds them; the history copies them before and after each change. */
  private signs = {
    delivery: 'pending',
    delivery_reason: null as string | null,
    execution: 'unconfirmed',
    control: 'active',
    external_version: 0,
    ...NONE,
  };
  private op = {
    row_version: 1,
    accepted_at: null as string | null,
    confirmed_at: null as string | null,
    delivery_changed_at: '',
    released_reason: null as string | null,
  };

  constructor(
    author: string,
    private readonly createdAt: number,
    objectCode: string,
    corrects: string | null = null,
  ) {
    this.at = createdAt;
    const steps = Array.from({ length: Math.ceil(between(0, random() < 0.05 ? 30 : 6)) }, () =>
      pick(STEPS),
    );
    this.content = {
      title: `${pick(WORKS)} ${pick(THINGS)}, ${pick(PLACES)} ${Math.ceil(between(0, 40))}`,
      object_code: objectCode,
      instructions: steps.join(' ') || 'Выполнить по регламенту.',
    };
    app.tasks.push({
      id: this.task,
      author_id: author,
      ...this.content,
      idempotency_key: randomUUID(),
      content_hash: contentHash({ ...this.content, corrects_task_id: corrects }),
      similarity_hash: similarityHash(this.content),
      corrects_task_id: corrects,
      created_at: iso(createdAt),
    });
    this.op.delivery_changed_at = iso(createdAt);
    this.history('task_created', {
      actor: author,
      entity: 'task',
      entity_id: this.task,
      after: { ...this.content, corrects_task_id: corrects, confirm_similar: false },
    });
  }

  private later(ms: number): string {
    this.at += ms;
    return iso(this.at);
  }

  private history(
    action: string,
    { actor, ...more }: { actor: string } & Row, // a name of the system or the id of a person
  ) {
    const person = actor.includes('-');
    app.audit_log.push({
      at: iso(this.at),
      actor_kind: person ? 'user' : 'system',
      actor_id: person ? actor : null,
      actor_name: person ? null : actor,
      entity: 'operation',
      entity_id: this.id,
      operation_id: this.id,
      action,
      ...more,
    });
  }

  private attempt(outcome: string, code: string, excerpt: string | null) {
    const started = this.later(between(50, 600));
    app.delivery_attempts.push({
      attempt_id: randomUUID(),
      operation_id: this.id,
      number: ++this.attempts,
      started_at: started,
      finished_at: this.later(between(5, 80)),
      outcome,
      code,
      response_excerpt: excerpt,
    });
  }

  private setDelivery(delivery: string, reason: string | null, event: string, actor: string) {
    const before = { delivery: this.signs.delivery, delivery_reason: this.signs.delivery_reason };
    if (before.delivery !== delivery) {
      this.op.row_version++;
      this.op.delivery_changed_at = iso(this.at);
    }
    Object.assign(this.signs, { delivery, delivery_reason: reason });
    this.history(event, {
      actor,
      reason: reason ?? 'Оператор повторил отправку: новый цикл попыток с тем же ID операции',
      before,
      after: { delivery, delivery_reason: reason },
    });
  }

  private action(command: string, operator: string, reason: string | null) {
    app.operator_actions.push({
      id: randomUUID(),
      command,
      actor_id: operator,
      target_type: 'operation',
      target_id: this.id,
      reason,
      version_before: this.op.row_version,
      created_at: iso(this.at),
    });
  }

  /** The external system is away for `times` attempts; with `last` the cycle ends here. */
  unavailable(times: number, last = false) {
    const body = '{"code":"UNAVAILABLE","message":"Сервис временно недоступен"}';
    const why = 'Внешняя система временно недоступна';
    for (let i = 1; i <= times; i++) {
      this.attempt('transient_error', '503', body);
      if (last && i === times) {
        const reason = `Автоматические попытки кончились (${times}). ${why}`;
        this.setDelivery('needs_help', reason, 'delivery_changed', 'worker');
      } else this.setDelivery('retry_wait', why, 'delivery_changed', 'worker');
      this.later(1000 * 2 ** (i - 1));
    }
    return this;
  }

  retriedBy(operator: string) {
    this.later(between(2, 40) * MINUTE);
    this.action('retry', operator, null);
    this.setDelivery('pending', null, 'retry_requested', operator);
    return this;
  }

  releasedBy(operator: string) {
    this.later(between(2, 40) * MINUTE);
    const released_reason = 'Исход уточняем у исполнителя по телефону';
    this.action('release', operator, released_reason);
    this.signs.control = 'released';
    this.op.released_reason = released_reason;
    this.op.row_version++;
    this.history('control_released', {
      actor: operator,
      reason: released_reason,
      before: { control: 'active', released_reason: null },
      after: { control: 'released', released_reason },
    });
    return this;
  }

  reject() {
    const message = `Объект ${this.content.object_code} не найден`;
    this.attempt('rejected', '422', JSON.stringify({ code: 'UNKNOWN_OBJECT', message }));
    this.setDelivery('rejected', message, 'delivery_changed', 'worker');
    return this;
  }

  private apply(version: number, status: External, outcome: Outcome, source: string) {
    const before = { ...this.signs };
    const at = iso(this.at);
    const final = status === 'succeeded' || status === 'failed';
    const execution = status === 'accepted' ? 'unconfirmed' : status;
    if (before.delivery !== 'accepted') this.op.delivery_changed_at = at;
    if (before.delivery !== 'accepted' || before.execution !== execution) this.op.row_version++;
    Object.assign(this.signs, {
      ...outcome,
      delivery: 'accepted',
      delivery_reason: null,
      execution,
      external_version: version,
    });
    this.op.accepted_at ??= at;
    if (final) this.op.confirmed_at ??= at;
    const told = outcome.result
      ? `, ${outcome.result.summary} (${outcome.result.reference})`
      : outcome.error
        ? `, ${outcome.error.message} (код ${outcome.error.code})`
        : '';
    this.history('fact_applied', {
      actor: { send_response: 'worker', reconciliation: 'reconciler' }[source] ?? 'callback',
      source,
      reason: `Внешняя система сообщила: версия ${version}, «${WORDS[status]}»${told}`,
      before,
      after: { ...this.signs },
    });
  }

  /** The event leaves the emulator and reaches the application; broken, it only waits there. */
  private event(version: number, status: External, outcome: Outcome, broken = false) {
    const eventId = randomUUID();
    const whole = JSON.stringify({
      event_id: eventId,
      ...snapshot(this.id, version, status, outcome),
      occurred_at: iso(this.at),
    });
    const body = broken ? whole.slice(0, Math.ceil(whole.length / 2)) : whole;
    this.outgoing(eventId, version, body, 'delivered');
    this.later(between(5, 60));
    const received = {
      event_id: broken ? null : eventId,
      operation_id: broken ? null : this.id,
      raw_body: bytes(body),
      reported_status: broken ? null : status,
      reported_version: broken ? null : version,
      row_version: 1,
    };
    const receive = (disposition: string) =>
      app.inbox_events.push({
        ...received,
        id: randomUUID(),
        disposition,
        reason: broken ? 'Текст сообщения не разобрать' : null,
        received_at: iso(this.at),
      });
    receive(broken ? 'quarantined' : 'applied');
    if (broken) return;
    this.apply(version, status, outcome, 'callback');
    if (random() < 0.05) {
      this.later(1000); // the answer to the event was lost, so it has come again
      receive('duplicate');
    }
  }

  private outgoing(id: string, version: number, body: string, status: string) {
    emulator.outgoing_events.push({
      id,
      operation_id: this.id,
      version,
      body,
      status,
      duplicated: false,
      sent_last: false,
      attempts: status === 'dropped' ? 0 : 1,
      next_attempt_at: iso(this.at),
      created_at: iso(this.at),
    });
  }

  accept() {
    const answer = JSON.stringify(snapshot(this.id, 1, 'accepted', NONE));
    this.attempt('delivered', '202', answer);
    this.apply(1, 'accepted', NONE, 'send_response');
    return this;
  }

  run() {
    this.later(between(20, 250));
    this.event(2, 'running', NONE);
    return this;
  }

  outcome(): [External, Outcome] {
    const code = this.content.object_code;
    if (code === 'OBJ-1099') {
      const message = `Объект ${code} недоступен для работ`;
      return ['failed', { result: null, error: { code: 'OBJECT_BLOCKED', message } }];
    }
    const summary = `Работы на объекте ${code} выполнены`;
    return ['succeeded', { result: { summary, reference: `ACT-${this.id}` }, error: null }];
  }

  finish() {
    this.later(2000);
    const [status, outcome] = this.outcome();
    this.event(3, status, outcome);
    return this;
  }

  /** The event with the result is lost or broken, so a reconciliation brings it. */
  finishLate(broken: boolean) {
    this.later(2000);
    const [status, outcome] = this.outcome();
    if (broken) this.event(3, status, outcome, true);
    else this.outgoing(randomUUID(), 3, '{}', 'dropped');
    this.later(between(1, 30) * SECOND);
    const ours = { version: 2, delivery: 'accepted', execution: 'running' };
    this.apply(3, status, outcome, 'reconciliation');
    this.discrepancy('missed_update', ours, { version: 3, status, ...outcome }, true);
    return this;
  }

  discrepancy(kind: string, ours: Row | null, theirs: Row | null, closed = false) {
    const id = randomUUID();
    const row = discrepancyRow(id, this.id, this.id, kind, ours, theirs, this.at);
    const about = { actor: 'reconciler', source: 'reconciliation', entity: 'discrepancy' };
    this.history('discrepancy_opened', {
      ...about,
      entity_id: id,
      reason: 'Сверка нашла различие с внешней системой',
      after: { kind, status: 'open' },
    });
    if (closed) {
      const close_reason = 'Сверка применила состояние внешней системы';
      Object.assign(row, {
        status: 'closed',
        closed_at: iso(this.at),
        closed_by_kind: 'system',
        close_reason,
        row_version: 2,
      });
      this.history('discrepancy_closed', {
        ...about,
        entity_id: id,
        reason: close_reason,
        before: { kind, status: 'open' },
        after: { kind, status: 'closed' },
      });
    }
    app.discrepancies.push(row);
    return this;
  }

  overdue() {
    this.later(80 * SECOND);
    const { accepted_at } = this.op;
    return this.discrepancy(
      'result_overdue',
      { version: 2, execution: 'running', accepted_at },
      null,
    );
  }

  revoked() {
    this.later(between(1, 60) * MINUTE);
    const { external_version: version, execution, result, error } = this.signs;
    const theirs = { version: 4, status: 'failed', result: null, error: REVOKED };
    return this.discrepancy('contradiction', { version, execution, result, error }, theirs);
  }

  lostThere() {
    this.later(between(1, 60) * MINUTE);
    const { external_version: version, execution } = this.signs;
    const ours = { version, execution, accepted_at: this.op.accepted_at };
    return this.discrepancy('missing_externally', ours, null);
  }

  /** Under our id the other side has an order of somebody else. */
  takenThere() {
    const message = 'Операция с таким operation_id уже принята с другим содержанием';
    this.attempt('permanent_error', '409', JSON.stringify({ code: 'CONTENT_MISMATCH', message }));
    const reason = 'Внешняя система уже знает операцию с этим ID, но с другим содержанием';
    this.setDelivery('needs_help', reason, 'delivery_changed', 'worker');
    const theirs = {
      reference: `foreign-${this.id}`,
      payload: { ...this.content, title: 'Чужое' },
    };
    executedThere(this.id, theirs.reference, theirs.payload, this.createdAt);
    const ours = { reference: this.task, payload: this.content };
    return this.discrepancy('content_mismatch', ours, theirs);
  }

  /** What the external system holds about it, if anything. */
  there(status: External, version: number, outcome: Outcome, runAfter = this.createdAt + 3000) {
    emulator.operations.push({
      operation_id: this.id,
      reference: this.task,
      payload: this.content,
      status,
      version,
      ...outcome,
      run_after: iso(runAfter),
      post_count: 1,
      created_at: this.op.accepted_at,
      updated_at: iso(this.at),
    });
    if (version < 3) return;
    emulator.executions.push({
      operation_id: this.id,
      reference: this.task,
      executed_at: this.op.confirmed_at,
    });
  }

  end() {
    app.operations.push({
      id: this.id,
      task_id: this.task,
      ...this.signs,
      ...this.op,
      created_at: iso(this.createdAt),
      updated_at: iso(this.at),
    });
  }
}

function executedThere(id: string, reference: string, payload: object, at: number) {
  const result = { summary: 'Работы выполнены', reference: `ACT-${id}` };
  emulator.operations.push({
    ...{ operation_id: id, reference, payload, status: 'succeeded', version: 3, result },
    ...{ run_after: iso(at), post_count: 1, created_at: iso(at), updated_at: iso(at) },
  });
  emulator.executions.push({ operation_id: id, reference, executed_at: iso(at) });
}

function discrepancyRow(
  id: string,
  externalId: string,
  operationId: string | null,
  kind: string,
  ours: Row | null,
  theirs: Row | null,
  at: number,
): Row {
  // the same as openDiscrepancy does: a wrong one would show in the reconciliation at the end
  const sides = [ours, theirs].map((side) => side && { ...side, version: undefined });
  return {
    id,
    external_operation_id: externalId,
    operation_id: operationId,
    kind,
    fingerprint: createHash('sha256').update(canonical(sides)).digest('hex'),
    status: 'open',
    details: { ours, theirs },
    opened_at: iso(at),
    row_version: 1,
  };
}

const OBJECTS = Array.from({ length: 10 }, (_, i) => `OBJ-${1001 + i}`);

function tell(kind: Kind, author: string, at: number, corrects: string | null = null): Story {
  const code = kind === 'failed' ? 'OBJ-1099' : kind === 'rejected' ? 'OBJ-2000' : pick(OBJECTS);
  const story = new Story(author, at, code, corrects);
  const operator = pick(operators);
  const [status, outcome] = story.outcome();
  switch (kind) {
    case 'succeeded':
    case 'failed':
      if (random() < 0.08) story.unavailable(Math.ceil(between(0, 3)));
      story.accept().run().finish().there(status, 3, outcome);
      break;
    case 'helped':
      story.unavailable(5, true).retriedBy(operator).accept().run().finish();
      story.there(status, 3, outcome);
      break;
    case 'late':
    case 'garbled':
      story
        .accept()
        .run()
        .finishLate(kind === 'garbled')
        .there(status, 3, outcome);
      break;
    case 'rejected':
      story.reject();
      break;
    case 'needs_help':
      story.unavailable(5, true);
      if (random() < 0.2) story.retriedBy(operator).unavailable(5, true);
      break;
    case 'released':
      story.unavailable(5, true).releasedBy(operator);
      break;
    case 'overdue':
    case 'running_now': {
      const due = kind === 'overdue' ? between(1, 3) * DAY : between(2, 12) * MINUTE;
      story
        .accept()
        .run()
        .overdue()
        .there('running', 2, NONE, Date.now() + due);
      break;
    }
    case 'contradiction':
      story.accept().run().finish().revoked();
      story.there('failed', 4, { result: null, error: REVOKED });
      break;
    case 'missing':
      story.accept().run().finish().lostThere();
      break;
    case 'mismatch':
      story.takenThere();
  }
  story.end();
  return story;
}

/** In the order of time, as the rows of a living system lie; a correction follows its original. */
const byTime = (rows: Row[], column: string) =>
  rows.sort((a, b) => (String(a[column]) < String(b[column]) ? -1 : 1));

async function write(tx: PoolClient, tables: Record<string, Row[]>) {
  for (const [table, rows] of Object.entries(tables)) {
    for (let from = 0; from < rows.length; from += 1000) {
      const part = rows.slice(from, from + 1000);
      // only what is given, so that the defaults of the schema stay in force
      const columns = [...new Set(part.flatMap(Object.keys))].join(', ');
      await tx.query(
        `INSERT INTO ${table} (${columns})
         SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1)`,
        [JSON.stringify(part)],
      );
    }
  }
}

const count = async (db: Pool, table: string) =>
  (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n;

async function main() {
  const stand = await openStand();
  for (const [name, db, table] of [
    ['приложения', stand.app, 'tasks'],
    ['эмулятора', stand.emulator, 'operations'],
  ] as const) {
    if ((await count(db, table)) !== 0) throw new Error(`В базе ${name} уже есть данные`);
  }

  const password_hash = await hashPassword('demo');
  const person = (login: string, name: string, role: string) => {
    const id = randomUUID();
    app.users.push({
      id,
      login,
      name,
      role,
      password_hash,
      created_at: iso(Date.now() - 90 * DAY),
    });
    return id;
  };
  const initiators = Array.from({ length: INITIATORS }, (_, i) =>
    person(`load-initiator-${i + 1}`, `Инициатор ${i + 1}`, 'initiator'),
  );
  operators = Array.from({ length: OPERATORS }, (_, i) =>
    person(`load-operator-${i + 1}`, `Оператор ${i + 1}`, 'operator'),
  );

  const now = Date.now();
  let turn = 0;
  const author = () => initiators[turn++ % INITIATORS] as string;
  for (const [kind, total] of Object.entries(MIX) as [Kind, number][]) {
    let left: number = total;
    if (kind === 'succeeded') left -= CORRECTED.failed + CORRECTED.rejected; // they are below
    // a problem is recent, or an operator would have solved it; all is older than an hour or two
    const problem = !['succeeded', 'helped', 'late', 'failed', 'rejected'].includes(kind);
    for (let i = 0; i < left; i++) {
      const whose = author();
      const at = now - 2 * 60 * MINUTE - between(0, problem ? 2 : 60) * DAY;
      const story = tell(kind, whose, at);
      if ((kind === 'failed' || kind === 'rejected') && i < CORRECTED[kind]) {
        tell('succeeded', whose, at + between(5, 100) * MINUTE, story.task);
      }
    }
  }
  for (let i = 0; i < UNKNOWN_TO_US; i++) {
    const id = randomUUID();
    const at = now - between(0.1, 2) * DAY;
    const payload = { title: 'Чужая работа', object_code: 'OBJ-1001', instructions: 'Не наша' };
    const theirs = { reference: `foreign-${id}`, payload };
    executedThere(id, theirs.reference, payload, at);
    app.discrepancies.push(
      discrepancyRow(randomUUID(), id, null, 'unknown_to_us', null, theirs, at),
    );
  }
  for (let i = RUNS; i > 0; i--) {
    const at = now - i * 30 * SECOND;
    app.reconciliation_runs.push({
      ...{ id: randomUUID(), trigger: 'schedule', status: 'completed', created_at: iso(at) },
      ...{ boundary_at: iso(at), finished_at: iso(at + 5000) },
      ...{ compared: emulator.operations.length, fixed: 0, opened: 0 },
    });
  }
  if (app.tasks.length !== SEEDED_TASKS) throw new Error(`Вышло заданий: ${app.tasks.length}`);
  byTime(app.tasks, 'created_at');
  byTime(app.operations, 'created_at');
  byTime(app.audit_log, 'at');
  byTime(app.inbox_events, 'received_at');
  byTime(app.delivery_attempts, 'started_at');
  byTime(emulator.operations, 'created_at');
  byTime(emulator.outgoing_events, 'created_at');

  // a reconciliation between the two commits would see only one of the sides
  let lock = await takeRunLock(stand.app);
  while (!lock) {
    await sleep(500);
    lock = await takeRunLock(stand.app);
  }
  try {
    await withTx(stand.app, async (ours) => {
      await write(ours, app);
      await withTx(stand.emulator, (theirs) => write(theirs, emulator));
    });
  } finally {
    await lock.release();
  }
  for (const db of [stand.app, stand.emulator]) await db.query('ANALYZE');
  await stand.app.query('CREATE EXTENSION pg_stat_statements');
  console.log(`Задания: ${await count(stand.app, 'tasks')}`, MIX);
  for (const [name, db, tables] of [
    ['приложение', stand.app, app],
    ['эмулятор', stand.emulator, emulator],
  ] as const) {
    const sizes: string[] = [];
    for (const table of Object.keys(tables)) sizes.push(`${table} ${await count(db, table)}`);
    const { rows } = await db.query(
      'SELECT pg_size_pretty(pg_database_size(current_database())) AS size',
    );
    console.log(`${name}: ${sizes.join(', ')}; ${rows[0].size}`);
  }
  await reconciled(stand.app);
  await Promise.all([stand.app.end(), stand.emulator.end()]);
}

/** The application itself compares both sides. It may settle what is under way and open nothing. */
async function reconciled(db: Pool) {
  const { rows: clock } = await db.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  console.log('Ждём сверку…');
  for (const deadline = Date.now() + 3 * MINUTE; ; await sleep(1000)) {
    const { rows } = await db.query(
      `SELECT status, compared, fixed, opened, error,
              extract(epoch FROM finished_at - boundary_at)::float8 AS seconds
       FROM reconciliation_runs
       WHERE boundary_at > $1 AND finished_at IS NOT NULL ORDER BY boundary_at LIMIT 1`,
      [clock[0]?.now],
    );
    if (!rows[0]) {
      if (Date.now() > deadline) throw new Error('Сверка не прошла за три минуты');
      continue;
    }
    const { rows: found } = await db.query(
      'SELECT kind, details FROM discrepancies WHERE opened_at > $1 LIMIT 5',
      [clock[0]?.now],
    );
    const run = rows[0];
    console.log('Сверка:', run);
    if (
      run.status !== 'completed' ||
      run.opened !== 0 ||
      run.fixed !== 0 ||
      found.length > 0 ||
      run.compared !== emulator.operations.length
    ) {
      throw new Error(`Сверка нашла лишнее: ${JSON.stringify(found)}`);
    }
    const { rows: open } = await db.query(
      `SELECT kind, count(*)::int AS n FROM discrepancies WHERE status = 'open' GROUP BY kind ORDER BY kind`,
    );
    console.log(
      'Открытые расхождения, все задуманные:',
      open.map((o) => `${o.kind} ${o.n}`).join(', '),
    );
    return;
  }
}

await main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
