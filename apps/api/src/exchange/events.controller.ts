import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  Body,
  Controller,
  Headers,
  HttpStatus,
  Inject,
  Post,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { AllowAnyContentType, Public } from '../auth/decorators.js';
import { CONFIG, type Config } from '../config.js';
import { DB_POOL } from '../db/health.js';
import { withTx } from '../db/tx.js';
import { applyFact } from './apply-fact.js';
import { canonical } from './canonical.js';
import { type Disposition, type Fact, parseFact } from './fact.js';
import { lockOperation } from './lock.js';
import { isId, isObject, parseJson } from './wire.js';

const EVENTS_PATH = '/api/integration/events';

/** The router ignores letter case and one slash at the end, so the raw body reader does too. */
export const isEventsPath = (path: string) => path.toLowerCase().replace(/\/$/, '') === EVENTS_PATH;

/** Why a signed event is set aside for a person instead of being applied. */
type Quarantine = { reason: string };

/** Compares the signature of the received bytes in constant time. */
export function isSigned(raw: Buffer, header: string | undefined, secret: string): boolean {
  const given = /^sha256=([0-9a-f]{64})$/i.exec(header ?? '')?.[1];
  if (!given) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(Buffer.from(given, 'hex'), expected);
}

/** Records one authenticated event and applies its fact, in one transaction. */
export async function receiveEvent(pool: Pool, raw: Buffer): Promise<Disposition | 'quarantined'> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTx(pool, (tx) => receive(tx, raw));
    } catch (err) {
      // Another operation has just used the same event_id. It is committed now, so the second
      // pass sees it and puts this event into quarantine.
      const { constraint } = err as { constraint?: unknown };
      if (constraint !== 'inbox_events_applied_uq' || attempt >= 3) throw err;
    }
  }
}

async function receive(tx: PoolClient, raw: Buffer): Promise<Disposition | 'quarantined'> {
  const body = parseJson(raw);
  const field = (name: string) => (isObject(body) && isId(body[name]) ? body[name] : null);
  const eventId = field('event_id');
  const fact = parseFact(body);
  const decision = await decide(tx, body, eventId, fact);
  const [disposition, reason] =
    typeof decision === 'string' ? [decision, null] : ['quarantined' as const, decision.reason];
  await tx.query(
    `INSERT INTO inbox_events (event_id, operation_id, raw_body, disposition, reason,
                               reported_status, reported_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      eventId,
      field('operation_id'),
      raw,
      disposition,
      reason,
      fact?.status ?? null,
      fact?.version ?? null,
    ],
  );
  return disposition;
}

async function decide(
  tx: PoolClient,
  body: unknown,
  eventId: string | null,
  fact: Fact | null,
): Promise<Disposition | Quarantine> {
  if (body === undefined) return { reason: 'Текст сообщения не разобрать' };
  if (!eventId) return { reason: 'У сообщения нет пригодного номера' };
  if (!fact) return { reason: 'Состояние операции в сообщении не разобрать' };
  const op = await lockOperation(tx, fact.operationId);
  if (!op) return { reason: 'Сообщение об операции, которой у нас нет' };

  const { rows } = await tx.query<{ raw_body: Buffer }>(
    `SELECT raw_body FROM inbox_events WHERE event_id = $1 AND disposition = 'applied'`,
    [eventId],
  );
  if (rows[0]) {
    const same = canonical(parseFact(parseJson(rows[0].raw_body))) === canonical(fact);
    return same
      ? 'duplicate'
      : { reason: 'Сообщение с таким номером уже применено, но с другим содержанием' };
  }
  return applyFact(tx, op, fact, {
    source: 'callback',
    actor: { kind: 'system', name: 'callback' },
  });
}

@Public()
@AllowAnyContentType()
@Controller(EVENTS_PATH)
export class EventsController {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** The body is a Buffer: main.ts reads this path as raw bytes and limits their number. */
  @Post()
  async post(
    @Body() body: unknown,
    @Headers('x-signature') signature: string | undefined,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const raw = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    if (!isSigned(raw, signature, this.config.callbackSecret)) {
      console.error(
        JSON.stringify({ level: 'warn', msg: 'callback signature rejected', bytes: raw.length }),
      );
      throw new UnauthorizedException({ code: 'INVALID_SIGNATURE', message: 'Неверная подпись' });
    }
    const disposition = await receiveEvent(this.pool, raw);
    res.status(disposition === 'quarantined' ? HttpStatus.ACCEPTED : HttpStatus.OK);
    return { disposition };
  }
}
