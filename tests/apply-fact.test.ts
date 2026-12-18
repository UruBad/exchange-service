import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { withTx } from '../apps/api/src/db/tx.js';
import { applyFact } from '../apps/api/src/exchange/apply-fact.js';
import type { Actor } from '../apps/api/src/exchange/audit.js';
import { closeBySystem, openDiscrepancy } from '../apps/api/src/exchange/discrepancies.js';
import {
  type Disposition,
  type Fact,
  type FactSource,
  parseFact,
} from '../apps/api/src/exchange/fact.js';
import { lockOperation } from '../apps/api/src/exchange/lock.js';
import { applicationIsBlocked } from './support/locks.js';
import { type Stack, startStack } from './support/stack.js';

let stack: Stack;
let operatorId: string;

beforeAll(async () => {
  stack = await startStack({ emulator: false });
  const { rows } = await stack.appOwnerDb.query(`SELECT id FROM users WHERE login = 'olga'`);
  operatorId = rows[0].id;
});
afterAll(async () => {
  await stack?.stop();
});

type Fields = Record<string, unknown>;
type Content = Pick<Fact, 'status'> & Partial<Pick<Fact, 'result' | 'error'>>;

const DONE = { summary: 'Давление в норме', reference: 'R-1' };
const BROKEN = { code: 'E1', message: 'Нет доступа' };
const ACCEPTED: Content = { status: 'accepted' };
const RUNNING: Content = { status: 'running' };
const SUCCEEDED: Content = { status: 'succeeded', result: DONE };
const FAILED: Content = { status: 'failed', error: BROKEN };

const ACTOR: Record<FactSource, Actor> = {
  send_response: { kind: 'system', name: 'worker' },
  callback: { kind: 'system', name: 'callback' },
  state_query: { kind: 'system', name: 'worker' },
  reconciliation: { kind: 'system', name: 'reconciler' },
};

const OPENED = { actor: ACTOR.reconciliation, reason: 'открыто проверкой' };

const factOf = (operationId: string, version: number, content: Content): Fact => ({
  operationId,
  version,
  result: null,
  error: null,
  ...content,
});

/** A task with its operation and outbox row; `state` is set by the owner of the schema. */
async function newOperation(state: Fields = {}): Promise<string> {
  const { rows } = await stack.appOwnerDb.query(
    `WITH t AS (INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key,
                                   content_hash, similarity_hash)
       SELECT id, 't', 'o', 'i', gen_random_uuid()::text, 'c', 's' FROM users WHERE login = 'anna'
       RETURNING id)
     INSERT INTO operations (task_id) SELECT id FROM t RETURNING id`,
  );
  const id = rows[0].id as string;
  await stack.appOwnerDb.query('INSERT INTO outbox (operation_id) VALUES ($1)', [id]);
  const cols = Object.keys(state);
  if (cols.length > 0) {
    await stack.appOwnerDb.query(
      `UPDATE operations SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [id, ...Object.values(state)],
    );
  }
  return id;
}

/** What every caller does inside its own transaction, as the runtime role. */
async function applyIn(
  tx: PoolClient,
  id: string,
  version: number,
  content: Content,
  source: FactSource = 'callback',
  actor: Actor = ACTOR[source],
): Promise<Disposition> {
  const op = await lockOperation(tx, id);
  if (!op) throw new Error('operation not found');
  return applyFact(tx, op, factOf(id, version, content), { source, actor });
}
const apply = (
  id: string,
  version: number,
  content: Content,
  source?: FactSource,
  actor?: Actor,
): Promise<Disposition> =>
  withTx(stack.appDb, (tx) => applyIn(tx, id, version, content, source, actor));

async function operation(id: string) {
  const { rows } = await stack.appOwnerDb.query(
    `SELECT o.*, o.row_version::int AS row_version,
            EXISTS (SELECT FROM outbox x WHERE x.operation_id = o.id) AS queued
     FROM operations o WHERE id = $1`,
    [id],
  );
  return rows[0];
}
async function discrepancies(externalId: string) {
  const { rows } = await stack.appOwnerDb.query(
    `SELECT *, row_version::int AS row_version FROM discrepancies
     WHERE external_operation_id = $1 ORDER BY opened_at, id`,
    [externalId],
  );
  return rows;
}
async function history(id: string) {
  const { rows } = await stack.appOwnerDb.query(
    'SELECT * FROM audit_log WHERE operation_id = $1 ORDER BY id',
    [id],
  );
  return rows;
}
const actions = async (id: string) => (await history(id)).map((r) => r.action);

async function closeByHand(externalId: string) {
  await stack.appOwnerDb.query(
    `UPDATE discrepancies SET status = 'closed', closed_at = now(), closed_by_kind = 'user',
            closed_by = $2, close_reason = 'разобрано' WHERE external_operation_id = $1`,
    [externalId, operatorId],
  );
}

describe('доставка: любой корректный факт означает «принято»', () => {
  test.each(['pending', 'retry_wait', 'needs_help'])('%s', async (delivery) => {
    const id = await newOperation({ delivery, delivery_reason: 'нет связи' });
    expect(await apply(id, 1, ACCEPTED, 'send_response')).toBe('applied');
    const op = await operation(id);
    expect(op).toMatchObject({
      delivery: 'accepted',
      delivery_reason: null,
      execution: 'unconfirmed',
      external_version: 1,
      row_version: 2,
      queued: false,
      confirmed_at: null,
    });
    expect(op.accepted_at).toBeInstanceOf(Date);
    expect(await discrepancies(id)).toEqual([]);
  });

  test('rejected: факт применён и открыто противоречие', async () => {
    const id = await newOperation({ delivery: 'rejected', delivery_reason: 'нет объекта' });
    expect(await apply(id, 2, RUNNING)).toBe('applied');
    expect(await operation(id)).toMatchObject({
      delivery: 'accepted',
      execution: 'running',
      delivery_reason: null,
      queued: false,
      row_version: 2,
    });
    const found = await discrepancies(id);
    expect(found).toMatchObject([{ kind: 'contradiction', status: 'open', operation_id: id }]);
    expect(found[0].details).toMatchObject({
      ours: { delivery: 'rejected', delivery_reason: 'нет объекта' },
      theirs: { status: 'running', version: 2 },
    });
    const [opened, record] = await history(id);
    expect(opened).toMatchObject({
      action: 'discrepancy_opened',
      entity: 'discrepancy',
      entity_id: found[0].id,
      actor_name: 'callback',
      source: 'callback',
      before: null,
      after: { kind: 'contradiction', status: 'open' },
    });
    expect(opened.reason).toMatch(/отклонила операцию, а теперь сообщает.*выполняется/);
    expect(record).toMatchObject({ action: 'fact_applied', before: { delivery: 'rejected' } });
    expect(record.reason).toContain('отклонила');
  });

  test('rejected и снята: одно изменение, контроль возвращён системой', async () => {
    const id = await newOperation({ delivery: 'rejected', control: 'released' });
    expect(await apply(id, 3, SUCCEEDED)).toBe('applied');
    expect(await operation(id)).toMatchObject({
      delivery: 'accepted',
      execution: 'succeeded',
      control: 'active',
      row_version: 2,
    });
    const [, applied, returned] = await history(id);
    expect(applied).toMatchObject({ action: 'fact_applied', after: { control: 'released' } });
    expect(returned).toMatchObject({ action: 'control_returned', after: { control: 'active' } });
  });

  test('accepted: время принятия не меняется', async () => {
    const accepted_at = new Date('2026-12-01T10:00:00Z');
    const id = await newOperation({ delivery: 'accepted', accepted_at, external_version: 1 });
    expect(await apply(id, 2, RUNNING)).toBe('applied');
    expect((await operation(id)).accepted_at).toEqual(accepted_at);
  });
});

describe('исполнение: таблица применения факта', () => {
  test.each<[string, Content, Fields]>([
    ['accepted', ACCEPTED, { execution: 'unconfirmed', result: null, error: null }],
    ['running', RUNNING, { execution: 'running', result: null, error: null }],
    ['succeeded', SUCCEEDED, { execution: 'succeeded', result: DONE, error: null }],
    ['failed', FAILED, { execution: 'failed', result: null, error: BROKEN }],
  ])('версия больше, итога нет: %s переносится', async (_name, content, expected) => {
    const id = await newOperation();
    expect(await apply(id, 4, content)).toBe('applied');
    const op = await operation(id);
    expect(op).toMatchObject({ ...expected, external_version: 4, row_version: 2, queued: false });
    const final = content.status === 'succeeded' || content.status === 'failed';
    expect(op.confirmed_at !== null).toBe(final);
    if (final) expect(op.confirmed_at).toEqual(op.accepted_at);
  });

  test('T-06: версия 3 succeeded, затем 2 running: устарело, операция не изменилась', async () => {
    const id = await newOperation();
    await apply(id, 3, SUCCEEDED);
    const before = await operation(id);
    expect(await apply(id, 2, RUNNING)).toBe('stale');
    expect(await operation(id)).toEqual(before);
    expect(await discrepancies(id)).toEqual([]);
    expect(await actions(id)).toEqual(['fact_applied', 'fact_stale']);
  });

  test('меньшая версия устарела, даже если её содержание противоречит', async () => {
    const id = await newOperation();
    await apply(id, 3, SUCCEEDED);
    expect(await apply(id, 2, FAILED)).toBe('stale');
    expect(await discrepancies(id)).toEqual([]);
  });

  test('версия равна, содержание то же: повтор, порядок ключей не важен', async () => {
    const id = await newOperation();
    await apply(id, 3, SUCCEEDED);
    const before = await operation(id);
    const reordered = { reference: DONE.reference, summary: DONE.summary };
    for (const result of [DONE, reordered]) {
      expect(await apply(id, 3, { status: 'succeeded', result })).toBe('duplicate');
    }
    expect(await operation(id)).toEqual(before);
    expect(await actions(id)).toEqual(['fact_applied']);
  });

  test.each<[string, Content, Content]>([
    ['другой статус', RUNNING, ACCEPTED],
    ['другой итог', SUCCEEDED, FAILED],
    ['другой результат', SUCCEEDED, { status: 'succeeded', result: { ...DONE, reference: 'R' } }],
    ['другая причина', FAILED, { status: 'failed', error: { ...BROKEN, message: 'иная' } }],
  ])('версия равна, %s: противоречие', async (_name, first, second) => {
    const id = await newOperation();
    await apply(id, 2, first);
    const before = await operation(id);
    expect(await apply(id, 2, second)).toBe('conflict');
    expect(await operation(id)).toEqual(before);
    expect(await discrepancies(id)).toMatchObject([{ kind: 'contradiction', status: 'open' }]);
  });

  test('итог есть, новая версия с тем же итогом: повтор, версия прежняя', async () => {
    for (const outcome of [SUCCEEDED, FAILED]) {
      const id = await newOperation();
      await apply(id, 3, outcome);
      const before = await operation(id);
      expect(await apply(id, 4, outcome)).toBe('duplicate');
      expect(await operation(id)).toEqual(before);
      expect(await actions(id)).toEqual(['fact_applied']);
    }
  });

  test.each<[string, Content, Content]>([
    ['T-16: succeeded, затем failed', SUCCEEDED, FAILED],
    ['failed, затем succeeded', FAILED, SUCCEEDED],
    ['succeeded, затем running', SUCCEEDED, RUNNING],
    [
      'succeeded с другим результатом',
      SUCCEEDED,
      { status: 'succeeded', result: { ...DONE, summary: 'иначе' } },
    ],
  ])('итог есть, новая версия с другим: %s', async (_name, first, second) => {
    const id = await newOperation();
    await apply(id, 3, first);
    const before = await operation(id);
    expect(await apply(id, 4, second)).toBe('conflict');
    expect(await operation(id)).toEqual(before);
    const found = await discrepancies(id);
    expect(found).toMatchObject([{ kind: 'contradiction', status: 'open', operation_id: id }]);
    expect(found[0].details).toMatchObject({
      ours: { execution: first.status, version: 3 },
      theirs: { status: second.status, version: 4 },
    });
  });

  test('row_version растёт только при смене доставки, исполнения или контроля', async () => {
    const id = await newOperation();
    await apply(id, 1, RUNNING);
    expect((await operation(id)).row_version).toBe(2);
    expect(await apply(id, 2, RUNNING)).toBe('applied');
    expect(await operation(id)).toMatchObject({ row_version: 2, external_version: 2 });
    expect(await apply(id, 2, RUNNING)).toBe('duplicate');
    expect((await operation(id)).row_version).toBe(2);
    await apply(id, 3, SUCCEEDED);
    expect((await operation(id)).row_version).toBe(3);
  });
});

describe('контроль', () => {
  test('снята, поздний succeeded: итог записан, контроль прежний', async () => {
    const id = await newOperation({ delivery: 'needs_help', control: 'released' });
    expect(await apply(id, 3, SUCCEEDED)).toBe('applied');
    expect(await operation(id)).toMatchObject({ execution: 'succeeded', control: 'released' });
    expect(await actions(id)).toEqual(['fact_applied']);
  });

  test('T-16: снятая возвращается, только если противоречие открылось', async () => {
    const id = await newOperation();
    await apply(id, 3, SUCCEEDED);
    const release = () =>
      stack.appOwnerDb.query(
        `UPDATE operations SET control = 'released', released_reason = 'не наше' WHERE id = $1`,
        [id],
      );
    await release();
    expect(await apply(id, 4, FAILED)).toBe('conflict');
    expect(await operation(id)).toMatchObject({
      control: 'active',
      released_reason: null,
      execution: 'succeeded',
      external_version: 3,
      row_version: 3,
    });
    expect((await history(id)).at(-1)).toMatchObject({
      action: 'control_returned',
      actor_kind: 'system',
      actor_name: 'callback',
      before: { control: 'released', released_reason: 'не наше' },
      after: { control: 'active', released_reason: null },
    });

    // the operator has settled it: the same content with a new version changes nothing
    await closeByHand(id);
    await release();
    const settled = await operation(id);
    expect(await apply(id, 5, FAILED)).toBe('conflict');
    expect(await operation(id)).toEqual(settled);
    expect(await discrepancies(id)).toMatchObject([{ status: 'closed' }]);

    // new data of the other side does
    const other: Content = { status: 'failed', error: { ...BROKEN, code: 'E2' } };
    expect(await apply(id, 6, other)).toBe('conflict');
    expect((await operation(id)).control).toBe('active');
    expect(await discrepancies(id)).toHaveLength(2);
  });

  test('факт получил оператор: возвращает всё равно система', async () => {
    const id = await newOperation();
    await apply(id, 3, SUCCEEDED);
    await stack.appOwnerDb.query(`UPDATE operations SET control = 'released' WHERE id = $1`, [id]);
    await apply(id, 4, FAILED, 'state_query', { kind: 'user', id: operatorId });
    const [, opened, conflict, returned] = await history(id);
    expect(opened).toMatchObject({ actor_kind: 'user', actor_id: operatorId });
    expect(conflict).toMatchObject({ actor_kind: 'user', actor_id: operatorId });
    expect(returned).toMatchObject({
      action: 'control_returned',
      actor_kind: 'system',
      actor_name: 'reconciler',
    });
  });
});

describe('расхождения, которые закрывает система', () => {
  const ensureOpen = (id: string, kind: 'result_overdue' | 'missing_externally') =>
    withTx(stack.appDb, (tx) =>
      openDiscrepancy(tx, {
        externalOperationId: id,
        kind,
        ours: { a: 1 },
        theirs: null,
        ...OPENED,
      }),
    );
  const statusOf = async (id: string) => (await discrepancies(id))[0]?.status;

  test('итог закрывает result_overdue, промежуточный факт нет', async () => {
    const id = await newOperation();
    await ensureOpen(id, 'result_overdue');
    await apply(id, 2, RUNNING, 'reconciliation');
    expect(await statusOf(id)).toBe('open');
    await apply(id, 3, FAILED);
    const [closed] = await discrepancies(id);
    expect(closed).toMatchObject({ status: 'closed', closed_by_kind: 'system', row_version: 2 });
    expect(closed.closed_at).toBeInstanceOf(Date);
    expect((await history(id)).at(-1)).toMatchObject({
      action: 'discrepancy_closed',
      entity: 'discrepancy',
      entity_id: closed.id,
      actor_kind: 'system',
      source: 'callback',
      reason: closed.close_reason,
      before: { kind: 'result_overdue', status: 'open' },
      after: { kind: 'result_overdue', status: 'closed' },
    });
  });

  test('повтор итога тоже закрывает result_overdue, повтор промежуточного факта нет', async () => {
    const id = await newOperation();
    await apply(id, 2, RUNNING);
    await ensureOpen(id, 'result_overdue');
    expect(await apply(id, 2, RUNNING)).toBe('duplicate');
    expect(await statusOf(id)).toBe('open');
    const done = await newOperation();
    await apply(done, 3, SUCCEEDED);
    await ensureOpen(done, 'result_overdue');
    expect(await apply(done, 3, SUCCEEDED)).toBe('duplicate');
    expect(await statusOf(done)).toBe('closed');
    expect(await actions(done)).toEqual([
      'fact_applied',
      'discrepancy_opened',
      'discrepancy_closed',
    ]);
  });

  test.each<[FactSource, string]>([
    ['state_query', 'closed'],
    ['reconciliation', 'closed'],
    ['callback', 'open'],
    ['send_response', 'open'],
  ])('missing_externally после факта из %s: %s', async (source, expected) => {
    // a repeated fact: nothing new about the state, but the other side knows the operation
    const id = await newOperation();
    await apply(id, 2, RUNNING);
    await ensureOpen(id, 'missing_externally');
    expect(await apply(id, 2, RUNNING, source)).toBe('duplicate');
    expect(await statusOf(id)).toBe(expected);
  });

  test('закрытое человеком и чужие расхождения не трогает', async () => {
    const [id, other] = [await newOperation(), await newOperation()];
    await ensureOpen(id, 'result_overdue');
    await closeByHand(id);
    await ensureOpen(other, 'result_overdue');
    await withTx(stack.appDb, (tx) =>
      closeBySystem(tx, {
        operationId: id,
        kind: 'result_overdue',
        actor: { kind: 'system', name: 'reconciler' },
        source: 'reconciliation',
        reason: 'проверка',
      }),
    );
    expect(await discrepancies(id)).toMatchObject([{ closed_by_kind: 'user', row_version: 1 }]);
    expect(await statusOf(other)).toBe('open');
    expect(await actions(id)).toEqual(['discrepancy_opened']);
  });
});

describe('ИНВ-7: история', () => {
  test('кто, источник, почему, было и стало', async () => {
    const id = await newOperation({ delivery: 'needs_help', delivery_reason: 'нет связи' });
    await apply(id, 3, SUCCEEDED, 'state_query', { kind: 'user', id: operatorId });
    await apply(id, 2, RUNNING, 'send_response');
    await apply(id, 4, FAILED, 'callback');
    const records = await history(id);
    const final = { delivery: 'accepted', execution: 'succeeded', external_version: 3 };
    expect(records).toMatchObject([
      {
        action: 'fact_applied',
        actor_kind: 'user',
        actor_id: operatorId,
        source: 'state_query',
        entity: 'operation',
        entity_id: id,
        before: {
          delivery: 'needs_help',
          delivery_reason: 'нет связи',
          execution: 'unconfirmed',
          external_version: 0,
        },
        after: { ...final, delivery_reason: null, result: DONE },
      },
      {
        action: 'fact_stale',
        actor_name: 'worker',
        source: 'send_response',
        before: final,
        after: final,
      },
      { action: 'discrepancy_opened', actor_name: 'callback', entity: 'discrepancy' },
      {
        action: 'fact_conflict',
        actor_name: 'callback',
        source: 'callback',
        before: final,
        after: final,
      },
    ]);
    expect(records[0].reason).toBe(
      'Внешняя система сообщила: версия 3, «выполнено», Давление в норме (R-1)',
    );
    expect(records[1].reason).toContain('версия 2, «выполняется»');
    expect(records[2].reason).toMatch(/версия 4.*У нас версия 3/);
    expect(records[3].reason).toContain('версия 4, «не выполнено», Нет доступа (код E1)');
  });

  test('время записи: когда изменение сделано, а не когда началась транзакция', async () => {
    const id = await newOperation();
    const started = await withTx(stack.appDb, async (tx) => {
      const { rows } = await tx.query('SELECT now() AS at, pg_sleep(0.05)');
      await applyIn(tx, id, 1, RUNNING);
      return rows[0].at as Date;
    });
    const [record] = await history(id);
    expect(record.at.getTime()).toBeGreaterThanOrEqual(started.getTime() + 50);
  });

  test('то же противоречие из сверки не повторяется в истории, из других источников пишется', async () => {
    const id = await newOperation();
    await apply(id, 3, SUCCEEDED);
    for (let i = 0; i < 3; i++) {
      expect(await apply(id, 4, FAILED, 'reconciliation')).toBe('conflict');
    }
    const once = ['fact_applied', 'discrepancy_opened', 'fact_conflict'];
    expect(await actions(id)).toEqual(once);
    await apply(id, 4, FAILED, 'callback');
    expect(await actions(id)).toEqual([...once, 'fact_conflict']);
    expect(await discrepancies(id)).toHaveLength(1);
  });
});

describe('порядок, повторы и одновременность', () => {
  test('200 случайных порядков с повторами: всегда итог v3', async () => {
    const seed = Number(process.env.APPLY_FACT_SEED ?? Date.now() % 2 ** 31);
    let s = seed;
    // mulberry32
    const random = () => {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const pick = (n: number) => Math.floor(random() * n);
    const content = [ACCEPTED, RUNNING, SUCCEEDED];
    const sources = Object.keys(ACTOR) as FactSource[];

    for (let run = 0; run < 200; run++) {
      const order = [1, 2, 3, ...Array.from({ length: pick(5) }, () => 1 + pick(3))];
      for (let i = order.length - 1; i > 0; i--) {
        const j = pick(i + 1);
        [order[i], order[j]] = [order[j] as number, order[i] as number];
      }
      const where = `APPLY_FACT_SEED=${seed} run=${run} order=${order.join(',')}`;
      const id = await newOperation();
      let seen = 0;
      for (const version of order) {
        const got = await apply(
          id,
          version,
          content[version - 1] as Content,
          sources[pick(sources.length)],
        );
        const want = version > seen ? 'applied' : version === seen ? 'duplicate' : 'stale';
        expect(got, where).toBe(want);
        seen = Math.max(seen, version);
      }
      expect(await operation(id), where).toMatchObject({
        delivery: 'accepted',
        execution: 'succeeded',
        external_version: 3,
        result: DONE,
        error: null,
        queued: false,
      });
      expect(await discrepancies(id), where).toEqual([]);
    }
  });

  /** `second` starts while the transaction of `first` is open, and has to wait for it. */
  async function overlap<T>(
    first: (tx: PoolClient) => Promise<T>,
    second: (tx: PoolClient) => Promise<T>,
  ): Promise<[T, T]> {
    let waiting: Promise<T> | undefined;
    const one = await withTx(stack.appDb, async (tx) => {
      const out = await first(tx);
      waiting = withTx(stack.appDb, second);
      waiting.catch(() => {}); // reported by the await below
      await applicationIsBlocked(stack.appOwnerDb);
      return out;
    });
    return [one, (await waiting) as T];
  }

  test.each<[string, [number, number], Disposition[]]>([
    ['v2, затем v3', [2, 3], ['applied', 'applied']],
    ['v3, затем v2', [3, 2], ['applied', 'stale']],
  ])('две транзакции сразу, %s: итог v3', async (_name, [a, b], expected) => {
    const id = await newOperation();
    const fact = (v: number) => (tx: PoolClient) => applyIn(tx, id, v, v === 3 ? FAILED : RUNNING);
    expect(await overlap(fact(a), fact(b))).toEqual(expected);
    expect(await operation(id)).toMatchObject({
      execution: 'failed',
      external_version: 3,
      error: BROKEN,
    });
  });

  test('один факт от двух получателей сразу: применён один раз', async () => {
    const id = await newOperation();
    const got = await overlap(
      (tx) => applyIn(tx, id, 3, SUCCEEDED, 'callback'),
      (tx) => applyIn(tx, id, 3, SUCCEEDED, 'send_response'),
    );
    expect(got).toEqual(['applied', 'duplicate']);
    expect((await operation(id)).row_version).toBe(2);
    expect(await actions(id)).toEqual(['fact_applied']);
  });

  test('одно расхождение об неизвестной нам операции от двух сразу: открыто один раз', async () => {
    const externalOperationId = `ext-${randomUUID()}`;
    const open = (tx: PoolClient) =>
      openDiscrepancy(tx, {
        externalOperationId,
        kind: 'unknown_to_us',
        ours: null,
        theirs: {},
        ...OPENED,
      });
    expect(await overlap(open, open)).toEqual([expect.any(String), null]);
  });
});

describe('защита от неверного вызова', () => {
  test('факт о другой операции: ошибка, ничего не изменилось', async () => {
    const [id, other] = [await newOperation(), await newOperation()];
    const before = await operation(id);
    const call = withTx(stack.appDb, async (tx) => {
      const op = await lockOperation(tx, id);
      if (!op) throw new Error('operation not found');
      return applyFact(tx, op, factOf(other, 1, RUNNING), {
        source: 'callback',
        actor: ACTOR.callback,
      });
    });
    await expect(call).rejects.toThrow(/another operation/);
    expect(await operation(id)).toEqual(before);
  });

  test('строка прочитана до другого изменения: ошибка, а не запись поверх', async () => {
    const id = await newOperation();
    const call = withTx(stack.appDb, async (tx) => {
      const op = await lockOperation(tx, id);
      if (!op) throw new Error('operation not found');
      const ctx = { source: 'callback', actor: ACTOR.callback } as const;
      await applyFact(tx, op, factOf(id, 3, SUCCEEDED), ctx);
      return applyFact(tx, op, factOf(id, 2, RUNNING), ctx);
    });
    await expect(call).rejects.toThrow(/outdated/);
    expect(await history(id)).toEqual([]);
  });

  test('та же строка второй раз: ошибка, даже если первый факт ничего не записал', async () => {
    const id = await newOperation();
    await apply(id, 2, RUNNING);
    const ctx = { source: 'callback', actor: ACTOR.callback } as const;
    const firsts: [number, Content][] = [
      [2, RUNNING],
      [3, SUCCEEDED],
    ];
    for (const [version, content] of firsts) {
      // the caller swallows the error and commits, so anything the second call wrote would stay
      await withTx(stack.appDb, async (tx) => {
        const op = await lockOperation(tx, id);
        if (!op) throw new Error('operation not found');
        await applyFact(tx, op, factOf(id, version, content), ctx);
        const reused = applyFact(tx, op, factOf(id, 2, ACCEPTED), ctx);
        await expect(reused).rejects.toThrow(/outdated/);
      });
    }
    expect(await discrepancies(id)).toEqual([]);
    expect(await operation(id)).toMatchObject({ execution: 'succeeded', external_version: 3 });
    expect(await actions(id)).toEqual(['fact_applied', 'fact_applied']);
  });

  test('lockOperation: неизвестный, чужого вида и записанный иначе ID дают null', async () => {
    const id = await newOperation();
    await withTx(stack.appDb, async (tx) => {
      for (const unknown of [randomUUID(), 'ext-1', '', id.toUpperCase()]) {
        expect(await lockOperation(tx, unknown), unknown).toBeNull();
      }
      expect(await lockOperation(tx, id)).toMatchObject({ id, external_version: 0 });
    });
  });
});

describe('openDiscrepancy', () => {
  const base = {
    kind: 'contradiction' as const,
    ours: { version: 3, execution: 'succeeded', result: DONE },
    theirs: { version: 4, status: 'failed', error: BROKEN },
  };
  const open = (externalOperationId: string, over: Partial<typeof base> = {}) =>
    withTx(stack.appDb, (tx) =>
      openDiscrepancy(tx, { externalOperationId, ...OPENED, ...base, ...over }),
    );

  test('версия и порядок ключей не входят в отпечаток, данные обеих сторон входят', async () => {
    const id = await newOperation();
    expect(await open(id)).toEqual(expect.any(String));
    expect(await open(id)).toBeNull();
    const same = {
      ours: {
        result: { reference: DONE.reference, summary: DONE.summary },
        execution: 'succeeded',
        version: 9,
      },
      theirs: { ...base.theirs, version: 10 },
    };
    expect(await open(id, same)).toBeNull();
    expect(await open(id, { ours: { ...base.ours, execution: 'running' } })).toEqual(
      expect.any(String),
    );
    expect(await open(id, { theirs: { ...base.theirs, status: 'running' } })).toEqual(
      expect.any(String),
    );
    const found = await discrepancies(id);
    expect(found).toHaveLength(3);
    expect(found[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(found[0].details).toEqual({ ours: base.ours, theirs: base.theirs });
  });

  test('закрытое системой открывается снова, закрытое человеком нет', async () => {
    const id = await newOperation();
    await open(id);
    await withTx(stack.appDb, (tx) =>
      closeBySystem(tx, {
        operationId: id,
        kind: 'contradiction',
        actor: { kind: 'system', name: 'reconciler' },
        source: 'reconciliation',
        reason: 'проверка',
      }),
    );
    expect(await open(id)).toEqual(expect.any(String));
    expect(await discrepancies(id)).toMatchObject([
      { status: 'open', closed_at: null, closed_by_kind: null, close_reason: null, row_version: 3 },
    ]);
    await closeByHand(id);
    expect(await open(id)).toBeNull();
    expect(await discrepancies(id)).toMatchObject([{ status: 'closed', closed_by: operatorId }]);
  });

  test('операция нам неизвестна: запись без operation_id', async () => {
    for (const external of [`ext-${randomUUID()}`, randomUUID()]) {
      expect(await open(external)).toEqual(expect.any(String));
      expect(await discrepancies(external)).toMatchObject([{ operation_id: null }]);
    }
  });
});

describe('parseFact', () => {
  const wire = (over: Fields = {}): Fields => ({
    operation_id: 'op-1',
    version: 3,
    status: 'succeeded',
    result: DONE,
    ...over,
  });
  const failed = (over: Fields = {}) =>
    wire({ status: 'failed', result: undefined, error: BROKEN, ...over });

  test('корректные факты; лишние поля отбрасываются', () => {
    expect(
      parseFact(wire({ event_id: 'e', occurred_at: 'x', result: { ...DONE, extra: '\u0000' } })),
    ).toEqual(factOf('op-1', 3, SUCCEEDED));
    expect(parseFact(failed({ result: null }))).toEqual(factOf('op-1', 3, FAILED));
    for (const status of ['accepted', 'running'] as const) {
      expect(parseFact({ operation_id: 'op-1', version: 1, status })).toEqual(
        factOf('op-1', 1, { status }),
      );
    }
    expect(parseFact(wire({ version: 2147483647 }))?.version).toBe(2147483647);
    expect(parseFact(wire({ result: { ...DONE, summary: 'Готово 😀' } }))).not.toBeNull();
  });

  test.each<[string, unknown]>([
    ['null', null],
    ['строка', 'x'],
    ['массив', [wire()]],
    ['нет ID', wire({ operation_id: undefined })],
    ['пустой ID', wire({ operation_id: '' })],
    ['ID не строка', wire({ operation_id: 1 })],
    ['ID длиннее 200', wire({ operation_id: 'x'.repeat(201) })],
    ['U+0000 в ID', wire({ operation_id: 'a\u0000' })],
    ['нет версии', wire({ version: undefined })],
    ['версия 0', wire({ version: 0 })],
    ['версия -1', wire({ version: -1 })],
    ['версия 1.5', wire({ version: 1.5 })],
    ['версия строкой', wire({ version: '3' })],
    ['версия больше integer', wire({ version: 2147483648 })],
    ['нет статуса', wire({ status: undefined })],
    ['неизвестный статус', wire({ status: 'done' })],
    ['статус из прототипа', wire({ status: 'toString' })],
    ['succeeded без результата', wire({ result: undefined })],
    ['succeeded с result null', wire({ result: null })],
    ['результат строкой', wire({ result: 'готово' })],
    ['пустой summary', wire({ result: { ...DONE, summary: '' } })],
    ['нет reference', wire({ result: { summary: 'x' } })],
    ['U+0000 в summary', wire({ result: { ...DONE, summary: 'a\u0000b' } })],
    ['суррогат в reference', wire({ result: { ...DONE, reference: '\ud800' } })],
    ['succeeded с причиной', wire({ error: BROKEN })],
    ['failed без причины', failed({ error: undefined })],
    ['failed без code', failed({ error: { message: 'x' } })],
    ['пустой message', failed({ error: { ...BROKEN, message: '' } })],
    ['суррогат в message', failed({ error: { ...BROKEN, message: 'a\udc00' } })],
    ['failed с результатом', failed({ result: DONE })],
    ['running с результатом', wire({ status: 'running' })],
    ['accepted с причиной', failed({ status: 'accepted' })],
  ])('неразборчиво: %s', (_name, input) => {
    expect(parseFact(input)).toBeNull();
  });
});
