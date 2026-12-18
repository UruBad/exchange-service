import { BadRequestException } from '@nestjs/common';
import { DISCREPANCY_KINDS, type DiscrepancyKind } from '../exchange/discrepancies.js';
import type { Control, Delivery, Execution } from '../exchange/lock.js';
import { isObject } from '../exchange/wire.js';
import { normalizeText } from '../tasks/content.js';
import {
  invalid,
  type PageQuery,
  param,
  parsePage,
  parseSearch,
  type Query,
} from '../tasks/input.js';
import { isStorable, isUuid } from '../validation.js';

export type QueueKind = 'operation' | 'discrepancy' | 'inbox';
export type QueueQuery = PageQuery & { kind: QueueKind | null };
export type OperationsQuery = PageQuery & {
  q: string | null;
  delivery: Delivery | null;
  execution: Execution | null;
  control: Control | null;
};
export type DiscrepanciesQuery = PageQuery & {
  state: 'open' | 'closed' | null;
  kind: DiscrepancyKind | null;
};
/** `row_version` is the version of the record on the operator's screen. */
export type CommandInput = { row_version: number; reason: string | null };
export type ReasonedInput = CommandInput & { reason: string };
/** `seen_discrepancies`: the open discrepancies that the operator's screen has shown. */
export type ReleaseInput = ReasonedInput & { seen_discrepancies: string[] };
export type BatchItem = { id: string; row_version: number };

const MAX_REASON = 1000;
const MAX_BATCH = 100;
const MAX_SEEN = 100;

const isVersion = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;

function choice<T extends string>(query: Query, name: string, values: readonly T[]): T | null {
  const value = param(query, name);
  if (value === null) return null;
  const found = values.find((v) => v === value);
  if (!found) throw invalid({ [name]: 'Неизвестное значение' });
  return found;
}

export const parseQueueQuery = (query: Query): QueueQuery => ({
  ...parsePage('queue', query),
  kind: choice(query, 'kind', ['operation', 'discrepancy', 'inbox']),
});

export const parseOperationsQuery = (query: Query): OperationsQuery => ({
  ...parsePage('operations', query),
  q: parseSearch(query),
  delivery: choice(query, 'delivery', [
    'pending',
    'retry_wait',
    'accepted',
    'rejected',
    'needs_help',
  ]),
  execution: choice(query, 'execution', ['unconfirmed', 'running', 'succeeded', 'failed']),
  control: choice(query, 'control', ['active', 'released']),
});

export const parseDiscrepanciesQuery = (query: Query): DiscrepanciesQuery => ({
  ...parsePage('discrepancies', query),
  state: choice(query, 'state', ['open', 'closed']),
  kind: choice(query, 'kind', DISCREPANCY_KINDS),
});

export function parseCommand(body: unknown): CommandInput {
  if (!isObject(body)) throw invalid({ body: 'Ожидается объект JSON' });
  const { row_version, reason, ...unknown } = body;
  const errors = new Map(Object.keys(unknown).map((name) => [name, 'Неизвестное поле']));
  if (!isVersion(row_version)) errors.set('row_version', 'Нужно целое число от 1');
  let text: string | null = null;
  if (typeof reason === 'string') {
    if (!isStorable(reason)) errors.set('reason', 'Недопустимый символ');
    text = normalizeText(reason) || null;
    if ([...(text ?? '')].length > MAX_REASON) {
      errors.set('reason', `Не больше ${MAX_REASON} символов`);
    }
  } else if (reason !== undefined && reason !== null) {
    errors.set('reason', 'Нужна строка');
  }
  if (errors.size > 0) throw invalid(Object.fromEntries(errors));
  return { row_version: row_version as number, reason: text };
}

export function parseReasoned(body: unknown): ReasonedInput {
  const { row_version, reason } = parseCommand(body);
  if (reason === null) {
    throw new BadRequestException({ code: 'REASON_REQUIRED', message: 'Укажите причину' });
  }
  return { row_version, reason };
}

export function parseRelease(body: unknown): ReleaseInput {
  if (!isObject(body)) throw invalid({ body: 'Ожидается объект JSON' });
  const { seen_discrepancies: seen, ...rest } = body;
  if (!Array.isArray(seen) || seen.length > MAX_SEEN || !seen.every(isUuid)) {
    throw invalid({ seen_discrepancies: `Нужен список ID показанных расхождений, до ${MAX_SEEN}` });
  }
  return { ...parseReasoned(rest), seen_discrepancies: seen.map((id) => id.toLowerCase()) };
}

/** Refuses the whole list before anything runs. */
export function parseBatch(body: unknown): BatchItem[] {
  if (!isObject(body)) throw invalid({ body: 'Ожидается объект JSON' });
  const { items, ...unknown } = body;
  if (Object.keys(unknown).length > 0) throw invalid({ body: 'Неизвестное поле' });
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_BATCH) {
    throw invalid({ items: `Нужен список от 1 до ${MAX_BATCH} операций` });
  }
  const parsed = items.map((item: unknown) => {
    if (!isObject(item) || !isUuid(item.id) || !isVersion(item.row_version)) {
      throw invalid({ items: 'В каждой строке нужны id и row_version' });
    }
    if (Object.keys(item).length > 2) throw invalid({ items: 'Неизвестное поле' });
    return { id: item.id.toLowerCase(), row_version: item.row_version };
  });
  if (new Set(parsed.map((item) => item.id)).size < parsed.length) {
    throw invalid({ items: 'Операция указана дважды' });
  }
  return parsed;
}
