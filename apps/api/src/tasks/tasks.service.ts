import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { DB_POOL } from '../db/health.js';
import { withTx } from '../db/tx.js';
import { writeAudit } from '../exchange/audit.js';
import type { Control, Delivery, Execution } from '../exchange/lock.js';
import { isUuid } from '../validation.js';
import { contentHash, similarityHash, similarityLockKey } from './content.js';
import { initiatorStatus, RESULT_OVERDUE_SQL, STATUS_CODE_SQL } from './initiator-status.js';
import {
  type CreateTask,
  cursorTime,
  type ListName,
  type ListQuery,
  type PageQuery,
  type ReportQuery,
  toPage,
} from './input.js';

/** How many similar tasks the warning shows. */
const MAX_SIMILAR = 10;

type Row = {
  id: string;
  title: string;
  object_code: string;
  created_at: Date;
  corrects_task_id: string | null;
  corrected_by_task_id: string | null;
  delivery: Delivery;
  execution: Execution;
  control: Control;
  result: { summary: string } | null;
  reason: string | null;
  confirmed_at: Date | null;
  result_overdue: boolean;
};

// Only what the initiator may see. delivery_reason is an answer of the external system for a
// rejected operation and an internal detail of the exchange for any other.
const COLUMNS = `t.id, t.title, t.object_code, t.created_at, t.corrects_task_id,
  c.id AS corrected_by_task_id, o.delivery, o.execution, o.control, o.result, o.confirmed_at,
  CASE WHEN o.execution = 'failed' THEN o.error ->> 'message'
       WHEN o.execution <> 'succeeded' AND o.delivery = 'rejected' THEN o.delivery_reason
  END AS reason,
  ${RESULT_OVERDUE_SQL} AS result_overdue`;
const FROM = `FROM tasks t JOIN operations o ON o.task_id = t.id
  LEFT JOIN tasks c ON c.corrects_task_id = t.id`;

function toItem(row: Row) {
  return {
    id: row.id,
    title: row.title,
    object_code: row.object_code,
    created_at: row.created_at,
    status: initiatorStatus({ ...row, resultOverdue: row.result_overdue }),
    result: row.result?.summary ?? null,
    reason: row.reason,
    confirmed_at: row.confirmed_at,
    corrects_task_id: row.corrects_task_id,
    corrected_by_task_id: row.corrected_by_task_id,
  };
}
export type TaskItem = ReturnType<typeof toItem>;
export type TaskView = TaskItem & { instructions: string };
export type TaskPage = { items: TaskItem[]; next_cursor: string | null };

const notFound = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Задание не найдено' });
const conflict = (code: string, message: string, details: object = {}) =>
  new ConflictException({ code, message, ...details });
const alreadyCorrected = () => conflict('ALREADY_CORRECTED', 'Исправленное задание уже создано');

@Injectable()
export class TasksService {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  /**
   * One transaction: task, operation, outbox row and audit record appear together or not at all.
   * Uniqueness is decided by the insert; a request that loses, or that is refused because of
   * a task committed meanwhile, looks at its key again, since that task may be its own twin.
   */
  create(authorId: string, input: CreateTask): Promise<{ created: boolean; task: TaskView }> {
    return withTx(this.pool, async (tx) => {
      const existing = await this.findByKey(tx, authorId, input);
      if (existing) return { created: false, task: existing };

      const refusal = await this.findRefusal(tx, authorId, input);
      const taskId = refusal ? null : await this.insert(tx, authorId, input);
      if (taskId) return { created: true, task: await this.read(tx, authorId, taskId) };

      const twin = await this.findByKey(tx, authorId, input);
      if (twin) return { created: false, task: twin };
      // the key is free, so the insert lost on the only other unique column
      throw refusal ?? alreadyCorrected();
    });
  }

  get(authorId: string, taskId: string): Promise<TaskView> {
    return this.read(this.pool, authorId, taskId);
  }

  list(authorId: string, query: ListQuery): Promise<TaskPage> {
    const params: unknown[] = [authorId];
    const where = ['t.author_id = $1'];
    if (query.q !== null) {
      params.push(query.q);
      // strpos has no wildcards, so % and _ are ordinary characters
      where.push(`(strpos(lower(t.title), lower($${params.length})) > 0
        OR strpos(lower(t.object_code), lower($${params.length})) > 0)`);
    }
    if (query.state !== null) {
      params.push(query.state);
      where.push(`${STATUS_CODE_SQL} = $${params.length}`);
    }
    return this.page('tasks', 't.created_at', where, params, query);
  }

  /** Confirmed successes of the caller; the period is half-open: [from, to). */
  async report(authorId: string, query: ReportQuery): Promise<TaskPage & { total: number }> {
    const params: unknown[] = [authorId];
    const where = ['t.author_id = $1', `o.execution = 'succeeded'`];
    if (query.from !== null) {
      params.push(query.from);
      where.push(`o.confirmed_at >= $${params.length}::timestamptz`);
    }
    if (query.to !== null) {
      params.push(query.to);
      where.push(`o.confirmed_at < $${params.length}::timestamptz`);
    }
    const { rows } = await this.pool.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM tasks t JOIN operations o ON o.task_id = t.id
       WHERE ${where.join(' AND ')}`,
      params,
    );
    const page = await this.page('report', 'o.confirmed_at', where, params, query);
    return { ...page, total: rows[0]?.total ?? 0 };
  }

  /** Newest first by (time, id). */
  private async page(
    list: ListName,
    time: 't.created_at' | 'o.confirmed_at',
    conditions: string[],
    values: unknown[],
    { cursor, limit }: PageQuery,
  ): Promise<TaskPage> {
    const where = [...conditions];
    const params = [...values];
    if (cursor) {
      params.push(cursor.at, cursor.id);
      where.push(`(${time}, t.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    params.push(limit + 1);
    const { rows } = await this.pool.query<Row & { cursor_at: string }>(
      `SELECT ${COLUMNS},
              ${cursorTime(time)} AS cursor_at
       ${FROM} WHERE ${where.join(' AND ')}
       ORDER BY ${time} DESC, t.id DESC LIMIT $${params.length}`,
      params,
    );
    return toPage(list, rows, limit, toItem);
  }

  /** Another author's task and a missing one look the same (INV-6). */
  private async read(db: Pool | PoolClient, authorId: string, taskId: string): Promise<TaskView> {
    if (!isUuid(taskId)) throw notFound();
    const { rows } = await db.query<Row & { instructions: string }>(
      `SELECT ${COLUMNS}, t.instructions ${FROM} WHERE t.id = $1 AND t.author_id = $2`,
      [taskId, authorId],
    );
    const row = rows[0];
    if (!row) throw notFound();
    return { ...toItem(row), instructions: row.instructions };
  }

  private async findByKey(
    tx: PoolClient,
    authorId: string,
    input: CreateTask,
  ): Promise<TaskView | null> {
    const { rows } = await tx.query<{ id: string; content_hash: string }>(
      'SELECT id, content_hash FROM tasks WHERE author_id = $1 AND idempotency_key = $2',
      [authorId, input.idempotency_key],
    );
    const found = rows[0];
    if (!found) return null;
    if (found.content_hash !== contentHash(input)) {
      throw conflict('KEY_REUSED', 'С этим ключом уже создано задание с другим содержанием', {
        task_id: found.id,
      });
    }
    return this.read(tx, authorId, found.id);
  }

  /** The correction rules, then the similarity warning. */
  private async findRefusal(
    tx: PoolClient,
    authorId: string,
    input: CreateTask,
  ): Promise<Error | null> {
    if (input.corrects_task_id !== null) {
      const { rows } = await tx.query<{ correctable: boolean; corrected: boolean }>(
        `SELECT o.execution <> 'succeeded'
                  AND (o.execution = 'failed' OR o.delivery = 'rejected') AS correctable,
                c.id IS NOT NULL AS corrected
         ${FROM} WHERE t.id = $1 AND t.author_id = $2`,
        [input.corrects_task_id, authorId],
      );
      const original = rows[0];
      if (!original) return notFound();
      if (!original.correctable) {
        return conflict(
          'NOT_CORRECTABLE',
          'Исправить можно только отклонённое или невыполненное задание',
        );
      }
      if (original.corrected) return alreadyCorrected();
    }
    if (input.confirm_similar) return null;
    // Of two similar tasks at the same moment the second waits here until the first is committed
    // and then sees it. The lock comes before the insert, and nobody waits for it after an insert,
    // so there is no circle of waiting. Keys of two numbers never meet the locks of migrations and
    // reconciliation, which have one; two contents with the same key only wait for each other.
    await tx.query('SELECT pg_advisory_xact_lock($1, $2)', similarityLockKey(authorId, input));
    const { rows } = await tx.query<Row>(
      `SELECT ${COLUMNS} ${FROM}
       WHERE t.author_id = $1 AND t.similarity_hash = $2
         AND t.created_at > now() - interval '24 hours' AND t.id IS DISTINCT FROM $3::uuid
       ORDER BY t.created_at DESC, t.id DESC LIMIT ${MAX_SIMILAR}`,
      [authorId, similarityHash(input), input.corrects_task_id],
    );
    if (rows.length === 0) return null;
    return conflict('SIMILAR_EXISTS', 'Похожее задание уже создано за последние 24 часа', {
      tasks: rows.map(toItem),
    });
  }

  /** Returns null if a unique column is already taken; waits for a concurrent insert to finish. */
  private async insert(
    tx: PoolClient,
    authorId: string,
    input: CreateTask,
  ): Promise<string | null> {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO tasks (author_id, title, object_code, instructions, idempotency_key,
                          content_hash, similarity_hash, corrects_task_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING id`,
      [
        authorId,
        input.title,
        input.object_code,
        input.instructions,
        input.idempotency_key,
        contentHash(input),
        similarityHash(input),
        input.corrects_task_id,
      ],
    );
    const taskId = rows[0]?.id;
    if (!taskId) return null;
    // the signs start from the column defaults
    const operation = await tx.query<{ id: string }>(
      'INSERT INTO operations (task_id) VALUES ($1) RETURNING id',
      [taskId],
    );
    const operationId = operation.rows[0]?.id as string;
    await tx.query('INSERT INTO outbox (operation_id) VALUES ($1)', [operationId]);
    await writeAudit(tx, {
      actor: { kind: 'user', id: authorId },
      entity: 'task',
      entityId: taskId,
      event: 'task_created',
      operationId,
      after: {
        title: input.title,
        object_code: input.object_code,
        instructions: input.instructions,
        corrects_task_id: input.corrects_task_id,
        confirm_similar: input.confirm_similar,
      },
    });
    return taskId;
  }
}
