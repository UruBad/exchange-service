import { BadRequestException } from '@nestjs/common';
import { isStorable, isUuid } from '../validation.js';
import { type Content, normalizeText } from './content.js';
import { STATUS_CODES, type StatusCode } from './initiator-status.js';

export type CreateTask = Content & {
  idempotency_key: string;
  corrects_task_id: string | null;
  confirm_similar: boolean;
};
export type Cursor = { at: string; id: string };
export type PageQuery = { limit: number; cursor: Cursor | null };
export type ListQuery = PageQuery & { q: string | null; state: StatusCode | null };
export type ReportQuery = PageQuery & { from: string | null; to: string | null };

const TEXT_LIMITS = { title: 200, object_code: 50, instructions: 4000 } as const;
const MAX_SEARCH = 200;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export const invalid = (fields: Record<string, string>) =>
  new BadRequestException({ code: 'VALIDATION', message: 'Проверьте поля запроса', fields });

export function parseCreateTask(body: unknown): CreateTask {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid({ body: 'Ожидается объект JSON' });
  }
  const { title, object_code, instructions, idempotency_key, corrects_task_id, ...rest } =
    body as Record<string, unknown>;
  const { confirm_similar, ...unknown } = rest;
  const errors = new Map<string, string>();

  const text = (name: keyof typeof TEXT_LIMITS, value: unknown): string => {
    const max = TEXT_LIMITS[name];
    if (typeof value !== 'string') errors.set(name, 'Нужна строка');
    else if (!isStorable(value)) errors.set(name, 'Недопустимый символ');
    else {
      const clean = normalizeText(value);
      if (clean === '') errors.set(name, 'Заполните поле');
      else if ([...clean].length > max) errors.set(name, `Не больше ${max} символов`);
      return clean;
    }
    return '';
  };
  const uuid = (name: string, value: unknown): string => {
    if (isUuid(value)) return value.toLowerCase();
    errors.set(name, 'Нужен UUID');
    return '';
  };

  const input: CreateTask = {
    title: text('title', title),
    object_code: text('object_code', object_code),
    instructions: text('instructions', instructions),
    idempotency_key: uuid('idempotency_key', idempotency_key),
    corrects_task_id:
      corrects_task_id === undefined ? null : uuid('corrects_task_id', corrects_task_id),
    confirm_similar: confirm_similar === true,
  };
  if (confirm_similar !== undefined && typeof confirm_similar !== 'boolean') {
    errors.set('confirm_similar', 'Нужно true или false');
  }
  for (const name of Object.keys(unknown)) errors.set(name, 'Неизвестное поле');
  if (errors.size > 0) throw invalid(Object.fromEntries(errors));
  return input;
}

export type Query = Record<string, unknown>;

/** Absent gives null; a repeated or nested parameter is an error. */
export function param(query: Query, name: string): string | null {
  const value = query[name];
  if (value === undefined) return null;
  if (typeof value !== 'string' || !isStorable(value)) {
    throw invalid({ [name]: 'Нужно одно строковое значение' });
  }
  return value;
}

const TIMESTAMP =
  /^(\d{4})-(0[1-9]|1[0-2])-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,6})?)?(Z|[+-](0\d|1[0-4]):[0-5]\d)$/;

/** Checked in full here, so that PostgreSQL never refuses the value. Microseconds are kept. */
function isTimestamp(text: string): boolean {
  const match = TIMESTAMP.exec(text);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // day 0 of the next month is the last day of this one
  return year >= 1000 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** `list` keeps a cursor of one list from being used in another, which sorts by another time. */
export type ListName = 'tasks' | 'report' | 'queue' | 'operations' | 'discrepancies' | 'runs';

export const encodeCursor = (list: ListName, { at, id }: Cursor) =>
  Buffer.from(JSON.stringify([list, at, id])).toString('base64url');

function decodeCursor(list: ListName, text: string): Cursor {
  try {
    const [name, at, id] = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (name === list && typeof at === 'string' && isTimestamp(at) && isUuid(id)) return { at, id };
  } catch {
    // not our cursor
  }
  throw invalid({ cursor: 'Неверный указатель страницы' });
}

export function parsePage(list: ListName, query: Query): PageQuery {
  const limit = param(query, 'limit');
  const cursor = param(query, 'cursor');
  const size = limit === null ? DEFAULT_LIMIT : /^\d{1,3}$/.test(limit) ? Number(limit) : 0;
  if (size < 1 || size > MAX_LIMIT) throw invalid({ limit: `Целое число от 1 до ${MAX_LIMIT}` });
  return { limit: size, cursor: cursor === null ? null : decodeCursor(list, cursor) };
}

export function parseSearch(query: Query): string | null {
  const q = normalizeText(param(query, 'q') ?? '');
  if ([...q].length > MAX_SEARCH) throw invalid({ q: `Не больше ${MAX_SEARCH} символов` });
  return q || null;
}

/** SQL for Cursor.at. It keeps microseconds, which a JS Date would lose. */
export const cursorTime = (time: string) =>
  `to_char(${time} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The query asks for one row more than the page holds, to know whether there is a next one. */
export function toPage<R extends { id: string; cursor_at: string }, T>(
  list: ListName,
  rows: R[],
  limit: number,
  toItem: (row: R) => T,
): { items: T[]; next_cursor: string | null } {
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  const more = rows.length > limit && last;
  return {
    items: shown.map(toItem),
    next_cursor: more ? encodeCursor(list, { at: last.cursor_at, id: last.id }) : null,
  };
}

export function parseListQuery(query: Query): ListQuery {
  const state = param(query, 'state');
  const code = STATUS_CODES.find((c) => c === state) ?? null;
  if (state !== null && code === null) throw invalid({ state: 'Неизвестное состояние' });
  return { ...parsePage('tasks', query), q: parseSearch(query), state: code };
}

export function parseReportQuery(query: Query): ReportQuery {
  const bound = (name: string) => {
    const value = param(query, name);
    if (value !== null && !isTimestamp(value)) {
      throw invalid({ [name]: 'Нужны дата и время ISO 8601 со смещением' });
    }
    return value;
  };
  const [from, to] = [bound('from'), bound('to')];
  if (from !== null && to !== null && Date.parse(from) > Date.parse(to)) {
    throw invalid({ from: 'Начало периода позже конца' });
  }
  return { ...parsePage('report', query), from, to };
}
