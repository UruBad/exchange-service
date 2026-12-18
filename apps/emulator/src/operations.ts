import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { CONFIG, type Config } from './config.js';
import { DB_POOL } from './db/health.js';
import { withTx } from './db/tx.js';
import { FailureModes } from './failure-modes.js';
import { isStorable } from './storable.js';

export type Status = 'accepted' | 'running' | 'succeeded' | 'failed';
export type Payload = { title: string; object_code: string; instructions: string };
export type Result = { summary: string; reference: string };
export type Failure = { code: string; message: string };

export type OperationRow = {
  operation_id: string;
  reference: string;
  payload: Payload;
  status: Status;
  version: number;
  result: Result | null;
  error: Failure | null;
  updated_at: Date;
};

/** The whole state of an operation, as the POST answer and every event carry it. */
export function snapshot(op: OperationRow) {
  return {
    operation_id: op.operation_id,
    version: op.version,
    status: op.status,
    ...(op.result && { result: op.result }),
    ...(op.error && { error: op.error }),
  };
}

/** State queries also return the content, so that the caller can compare it with its own. */
export const details = (op: OperationRow) => ({
  ...snapshot(op),
  reference: op.reference,
  payload: op.payload,
});

/** Objects the system knows. OBJ-1099 is accepted, but its execution fails. */
const isKnownObject = (code: string) => /^OBJ-(100[1-9]|1010|1099)$/.test(code);

const MAX_ID_LENGTH = 200; // ids are indexed, and PostgreSQL limits the size of an index entry
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const PAYLOAD_FIELDS = ['title', 'object_code', 'instructions'] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseEnvelope(body: unknown) {
  const read = (field: string) => {
    const value = isObject(body) ? body[field] : undefined;
    if (
      typeof value !== 'string' ||
      value === '' ||
      value.length > MAX_ID_LENGTH ||
      !isStorable(value)
    ) {
      throw new BadRequestException({
        code: 'INVALID_ENVELOPE',
        message: `Поле ${field}: нужна непустая строка до ${MAX_ID_LENGTH} символов`,
      });
    }
    return value;
  };
  return {
    operationId: read('operation_id'),
    attemptId: read('attempt_id'),
    reference: read('reference'),
    payload: (body as Record<string, unknown>).payload,
  };
}

function parsePayload(payload: unknown): Payload {
  const invalid = (code: string, message: string) =>
    new UnprocessableEntityException({ code, message });
  if (
    !isObject(payload) ||
    Object.keys(payload).length !== PAYLOAD_FIELDS.length ||
    !PAYLOAD_FIELDS.every((f) => {
      const value = payload[f];
      return typeof value === 'string' && value.trim() !== '' && isStorable(value);
    })
  ) {
    throw invalid(
      'INVALID_PAYLOAD',
      `Содержание: нужны только непустые строки ${PAYLOAD_FIELDS.join(', ')}`,
    );
  }
  const valid = payload as Payload;
  if (!isKnownObject(valid.object_code)) {
    throw invalid('UNKNOWN_OBJECT', `Объект ${valid.object_code} не найден`);
  }
  return valid;
}

const samePayload = (stored: Payload, given: unknown) =>
  isObject(given) &&
  Object.keys(given).length === PAYLOAD_FIELDS.length &&
  PAYLOAD_FIELDS.every((f) => given[f] === stored[f]);

export type ListQuery = { updated_since?: unknown; cursor?: unknown; limit?: unknown };

function parseListQuery(query: ListQuery) {
  const invalid = (field: string) =>
    new BadRequestException({ code: 'INVALID_QUERY', message: `Неверный параметр ${field}` });
  const { updated_since: since, cursor, limit = String(DEFAULT_LIMIT) } = query;

  if (typeof limit !== 'string' || !/^\d{1,9}$/.test(limit) || Number(limit) < 1) {
    throw invalid('limit');
  }
  if (cursor !== undefined && (typeof cursor !== 'string' || !isStorable(cursor))) {
    throw invalid('cursor');
  }
  let sinceMs: number | null = null;
  if (since !== undefined) {
    const iso = /^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
    sinceMs = typeof since === 'string' && iso.test(since) ? Date.parse(since) : Number.NaN;
    if (Number.isNaN(sinceMs)) throw invalid('updated_since');
  }
  return { sinceMs, cursor: cursor ?? null, limit: Math.min(Number(limit), MAX_LIMIT) };
}

@Injectable()
export class OperationsService {
  constructor(
    @Inject(DB_POOL) private readonly db: Pool,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(FailureModes) private readonly modes: FailureModes,
  ) {}

  /** A known operation_id is recognised before the payload is judged: 422 means "never accepted". */
  async accept(body: unknown): Promise<{ created: boolean; operation: OperationRow }> {
    const request = parseEnvelope(body);
    const known = await this.repeated(request.operationId);
    if (known) return this.answerKnown(known, request);

    const payload = parsePayload(request.payload);
    const operation = await withTx(this.db, async (tx) => {
      const { rows } = await tx.query<OperationRow>(
        `INSERT INTO operations (operation_id, reference, payload, run_after)
         VALUES ($1, $2, $3, now() + $4 * interval '1 millisecond')
         ON CONFLICT (operation_id) DO NOTHING RETURNING *`,
        [request.operationId, request.reference, payload, this.config.executionDelayMs],
      );
      const slow = rows[0] && (await this.modes.take('slow_execution', payload.title, tx));
      if (slow) {
        await tx.query(
          `UPDATE operations SET run_after = now() + $2 * interval '1 millisecond'
           WHERE operation_id = $1`,
          [request.operationId, slow.ms],
        );
      }
      return rows[0];
    });
    if (operation) return { created: true, operation };

    // a concurrent POST created it first, and its row is committed by now
    const winner = await this.repeated(request.operationId);
    if (!winner) throw new Error(`operation ${request.operationId} disappeared`);
    return this.answerKnown(winner, request);
  }

  /** Counts the POST, whatever the answer will be. */
  private async repeated(operationId: string): Promise<OperationRow | undefined> {
    const { rows } = await this.db.query<OperationRow>(
      'UPDATE operations SET post_count = post_count + 1 WHERE operation_id = $1 RETURNING *',
      [operationId],
    );
    return rows[0];
  }

  private answerKnown(known: OperationRow, request: { reference: string; payload: unknown }) {
    if (known.reference !== request.reference || !samePayload(known.payload, request.payload)) {
      throw new ConflictException({
        code: 'CONTENT_MISMATCH',
        message: 'Операция с таким operation_id уже принята с другим содержанием',
      });
    }
    return { created: false, operation: known };
  }

  /** The title of the operation that a request under /operations names, if it names one. */
  async titleOf(req: { method: string; path: string; body?: unknown }): Promise<string | null> {
    if (req.method === 'POST') {
      const payload = isObject(req.body) ? req.body.payload : undefined;
      const title = isObject(payload) ? payload.title : undefined;
      return typeof title === 'string' && isStorable(title) ? title : null;
    }
    const id = /^\/([^/]+)\/?$/.exec(req.path)?.[1];
    if (id === undefined) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(id);
    } catch {
      return null; // the router will refuse it
    }
    return (await this.find(decoded))?.payload.title ?? null;
  }

  async find(operationId: string): Promise<OperationRow | undefined> {
    if (!isStorable(operationId)) return undefined;
    const { rows } = await this.db.query<OperationRow>(
      'SELECT * FROM operations WHERE operation_id = $1',
      [operationId],
    );
    return rows[0];
  }

  /** Keyset pages by id: operations added meanwhile never repeat or hide the existing ones. */
  async list(query: ListQuery) {
    const { sinceMs, cursor, limit } = parseListQuery(query);
    const { rows } = await this.db.query<OperationRow>(
      `SELECT * FROM operations
       WHERE ($1::text IS NULL OR operation_id > $1)
         AND ($2::float8 IS NULL OR updated_at >= to_timestamp($2::float8 / 1000))
       ORDER BY operation_id LIMIT $3`,
      [cursor, sinceMs, limit + 1],
    );
    const items = rows.slice(0, limit);
    return {
      items: items.map(details),
      next_cursor: rows.length > limit ? (items.at(-1)?.operation_id ?? null) : null,
    };
  }
}
