import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { DB_POOL } from './db/health.js';
import { withTx } from './db/tx.js';
import { isStorable } from './storable.js';

export const KINDS = [
  'unavailable',
  'lose_response_after_execution',
  'duplicate_event',
  'delay_event',
  'reorder_events',
  'drop_event',
  'malformed_response',
  'malformed_event',
  'hold_response',
  'slow_execution',
] as const;
export type Kind = (typeof KINDS)[number];
const HOUR_MS = 3_600_000;
/** Kinds that wait need `ms`, up to this much. */
const MAX_MS: Partial<Record<Kind, number>> = {
  delay_event: HOUR_MS,
  hold_response: HOUR_MS,
  slow_execution: 30 * 24 * HOUR_MS, // an order that stays unfinished for a whole demonstration
};
const MAX_REMAINING = 1_000_000;
const MAX_TITLE = 200;

/** With `title` the mode affects, and is used up by, only operations with exactly that title. */
type Params = { ms?: number; title?: string };
/** `remaining`: how many more requests, events or operations it affects; null: until turned off. */
export type Mode = { kind: Kind; enabled: boolean; remaining: number | null; params: Params };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isInteger = (value: unknown, min: number, max: number): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

const isTitle = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim() !== '' &&
  [...value].length <= MAX_TITLE &&
  isStorable(value);

function parseMode(kindName: string, body: unknown): Mode {
  const invalid = (message: string) => new BadRequestException({ code: 'INVALID_MODE', message });
  const kind = KINDS.find((k) => k === kindName);
  if (!kind) throw invalid(`Неизвестный режим. Есть: ${KINDS.join(', ')}`);
  if (!isObject(body)) throw invalid('Нужен объект {enabled, remaining, params?}');
  const { enabled, remaining, params = {} } = body;
  if (typeof enabled !== 'boolean') throw invalid('enabled: нужно true или false');
  // 0 is what a used up mode shows, so it may only be sent back together with enabled: false
  if (remaining !== null && !isInteger(remaining, enabled ? 1 : 0, MAX_REMAINING)) {
    throw invalid(`remaining: нужно целое число от 1 до ${MAX_REMAINING} или null`);
  }
  const maxMs = MAX_MS[kind];
  const allowed = maxMs ? ['ms', 'title'] : ['title'];
  if (!isObject(params) || Object.keys(params).some((name) => !allowed.includes(name))) {
    throw invalid(`params: для ${kind} можно задать: ${allowed.join(', ')}`);
  }
  if (maxMs && (enabled || 'ms' in params) && !isInteger(params.ms, 1, maxMs)) {
    throw invalid(`params.ms: нужно целое число от 1 до ${maxMs}`);
  }
  if ('title' in params && !isTitle(params.title)) {
    throw invalid(`params.title: нужна непустая строка до ${MAX_TITLE} символов`);
  }
  return { kind, enabled, remaining, params };
}

const once = (kind: Kind, params: Params = {}) => ({ kind, remaining: 1, params });
/** No event of the next operation comes before its result, and the result waits for a minute. */
const EVENTS_LATE = [once('reorder_events'), once('delay_event', { ms: 60_000 })];

/** Sets of modes that show one story each; the panel tells what to expect. */
const SCENARIOS = new Map<string, Pick<Mode, 'kind' | 'remaining' | 'params'>[]>([
  // without late events "running" arrives first and confirms the acceptance: nothing is sent again
  ['lost-answer', [once('lose_response_after_execution'), ...EVENTS_LATE]],
  ['unavailable', [{ kind: 'unavailable', remaining: null, params: {} }]],
  ['unreadable-answer', [once('malformed_response'), ...EVENTS_LATE]],
  ['lost-result', [once('drop_event')]],
]);

/**
 * Failures turned on for a test or a demonstration. They live only in the database, so a restart
 * keeps them and every process sees the same ones.
 */
@Injectable()
export class FailureModes {
  constructor(@Inject(DB_POOL) private readonly db: Pool) {}

  async list(): Promise<Mode[]> {
    const { rows } = await this.db.query<Mode>(
      'SELECT kind, enabled, remaining, params FROM failure_modes',
    );
    return KINDS.map(
      (kind) =>
        rows.find((row) => row.kind === kind) ?? {
          kind,
          enabled: false,
          remaining: null,
          params: {},
        },
    );
  }

  async set(kind: string, body: unknown): Promise<Mode> {
    const mode = parseMode(kind, body);
    await this.save(this.db, mode);
    return mode;
  }

  private async save(db: Pool | PoolClient, mode: Mode) {
    await db.query(
      `INSERT INTO failure_modes (kind, enabled, remaining, params) VALUES ($1, $2, $3, $4)
       ON CONFLICT (kind) DO UPDATE
       SET enabled = $2, remaining = $3, params = $4, updated_at = clock_timestamp()`,
      [mode.kind, mode.enabled, mode.remaining, mode.params],
    );
  }

  turnOffAll(): Promise<void> {
    return this.replaceAll([]);
  }

  /** Turns the other modes off and those of the scenario on, at one moment for everybody. */
  async start(scenario: string): Promise<void> {
    const modes = SCENARIOS.get(scenario);
    if (!modes) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Нет такого сценария' });
    await this.replaceAll(modes.map((mode) => ({ ...mode, enabled: true })));
  }

  private async replaceAll(modes: Mode[]): Promise<void> {
    await withTx(this.db, async (tx) => {
      // an execution takes its modes one after another; meeting it halfway would be a deadlock
      await tx.query('LOCK TABLE failure_modes IN EXCLUSIVE MODE');
      await tx.query('DELETE FROM failure_modes');
      for (const mode of modes) await this.save(tx, mode);
    });
  }

  /**
   * Uses up one unit of the mode; returns its parameters, or null if it is off. One statement,
   * so parallel callers never use more units than there are, and the last unit turns it off.
   * Inside a transaction the unit comes back with a rollback. `title` is that of the operation in
   * question; null, when there is none, leaves a mode for one title alone.
   */
  async take(
    kind: Kind,
    title: string | null,
    db: Pool | PoolClient = this.db,
  ): Promise<Params | null> {
    const { rows } = await db.query<{ params: Params }>(
      `UPDATE failure_modes
       SET remaining = remaining - 1, enabled = remaining IS DISTINCT FROM 1,
           updated_at = clock_timestamp()
       WHERE kind = $1 AND enabled
         AND (params ->> 'title' IS NULL OR params ->> 'title' = $2::text)
       RETURNING params`,
      [kind, title],
    );
    return rows[0]?.params ?? null;
  }
}

type Req = { method: string; path: string; body?: unknown };
type Res = { status(code: number): { json(body: unknown): void } };

/**
 * For everything under /operations. Without `titleOf` it stands first: a system that is down checks
 * no tokens. A mode for one title has to know the request, so it comes after the body parser.
 */
export function unavailable(
  modes: FailureModes,
  titleOf: (req: Req) => Promise<string | null> = async () => null,
) {
  return (req: Req, res: Res, next: (err?: unknown) => void) => {
    const taken = titleOf(req).then((title) => modes.take('unavailable', title));
    taken.then((on) => {
      if (!on) return next();
      res.status(503).json({ code: 'UNAVAILABLE', message: 'Сервис временно недоступен' });
    }, next);
  };
}
