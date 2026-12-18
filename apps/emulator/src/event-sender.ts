import { createHmac } from 'node:crypto';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { CONFIG, type Config } from './config.js';
import { DB_POOL } from './db/health.js';
import { logError, Poller } from './poller.js';

const MAX_ATTEMPTS = 20;
/** Pauses double up to this multiple of the first one: 1 s grows to 64 s, about 16 minutes in all. */
const MAX_PAUSE_FACTOR = 64;
/** Time to record the outcome after the HTTP timeout, before another process may retry. */
const LEASE_MARGIN_MS = 5000;
/** Parallel senders, so that one slow answer does not hold back the other operations. */
const LANES = 4;

type EventRow = {
  id: string;
  operation_id: string;
  body: string;
  attempts: number;
  duplicated: boolean;
};

/**
 * Delivers outgoing_events: signed, at least once, in version order within an operation unless a
 * failure mode has put one of them last.
 */
@Injectable()
export class EventSender implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private lanes: Poller[] = [];
  private readonly shutdown = new AbortController();

  constructor(
    @Inject(DB_POOL) private readonly db: Pool,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onApplicationBootstrap() {
    this.lanes = Array.from(
      { length: LANES },
      () => new Poller('event sender', () => this.sendNext()),
    );
  }

  async beforeApplicationShutdown() {
    this.shutdown.abort();
    await Promise.all(this.lanes.map((lane) => lane.stop()));
  }

  private async sendNext(): Promise<boolean> {
    const event = await this.claim();
    if (!event) return this.giveUpInterrupted();
    const problem = await this.send(event.body);
    if (problem === null && event.duplicated) await this.send(event.body);
    await this.settle(event, problem);
    return true;
  }

  /**
   * Takes the next due event for the length of the lease and counts the attempt before it is
   * made, so a crash uses up an attempt too. An event waits for the earlier ones of its operation;
   * one that is sent last waits for a later one to exist and to be finished with.
   */
  private async claim(): Promise<EventRow | undefined> {
    const { rows } = await this.db.query<EventRow>(
      `UPDATE outgoing_events SET attempts = attempts + 1,
              next_attempt_at = now()
                + ($1 * CASE WHEN duplicated THEN 2 ELSE 1 END + $3) * interval '1 millisecond'
       WHERE id = (
         SELECT e.id FROM outgoing_events e
         WHERE e.status = 'pending' AND e.next_attempt_at <= now() AND e.attempts < $2
           AND NOT EXISTS (SELECT 1 FROM outgoing_events other
                           WHERE other.operation_id = e.operation_id AND other.status = 'pending'
                             AND CASE WHEN e.sent_last THEN other.version > e.version
                                      ELSE other.version < e.version AND NOT other.sent_last END)
           AND (NOT e.sent_last OR EXISTS (SELECT 1 FROM outgoing_events later
                                           WHERE later.operation_id = e.operation_id
                                             AND later.version > e.version))
         ORDER BY e.next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING id, operation_id, body, attempts, duplicated`,
      [this.config.callbackTimeoutMs, MAX_ATTEMPTS, LEASE_MARGIN_MS],
    );
    return rows[0];
  }

  /** A process killed during the last attempt leaves a pending event with no attempts left. */
  private async giveUpInterrupted(): Promise<boolean> {
    const { rows } = await this.db.query<Pick<EventRow, 'id' | 'operation_id'>>(
      `UPDATE outgoing_events SET status = 'undelivered'
       WHERE status = 'pending' AND attempts >= $1 AND next_attempt_at <= now()
       RETURNING id, operation_id`,
      [MAX_ATTEMPTS],
    );
    for (const event of rows) logUndelivered(event, 'interrupted during the last attempt');
    return rows.length > 0;
  }

  /** Returns null when the receiver confirmed the event, otherwise what went wrong. */
  private async send(body: string): Promise<string | null> {
    const bytes = Buffer.from(body, 'utf8');
    const signature = createHmac('sha256', this.config.callbackSecret).update(bytes).digest('hex');
    try {
      const res = await fetch(this.config.callbackUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature': `sha256=${signature}`,
        },
        body: bytes,
        redirect: 'manual',
        signal: AbortSignal.any([
          this.shutdown.signal,
          AbortSignal.timeout(this.config.callbackTimeoutMs),
        ]),
      });
      await res.body?.cancel();
      return res.ok ? null : `status ${res.status}`;
    } catch (err) {
      return String(err);
    }
  }

  private async settle(event: EventRow, problem: string | null) {
    if (problem === null) {
      await this.db.query(`UPDATE outgoing_events SET status = 'delivered' WHERE id = $1`, [
        event.id,
      ]);
      return;
    }
    const last = event.attempts >= MAX_ATTEMPTS;
    const pause =
      this.config.callbackRetryBaseMs * Math.min(2 ** (event.attempts - 1), MAX_PAUSE_FACTOR);
    // attempts doubles as the lease token: a late failure must not undo a newer attempt
    await this.db.query(
      `UPDATE outgoing_events SET status = $3,
              next_attempt_at = now() + $4 * interval '1 millisecond'
       WHERE id = $1 AND attempts = $2 AND status = 'pending'`,
      [event.id, event.attempts, last ? 'undelivered' : 'pending', pause],
    );
    if (last) logUndelivered(event, problem);
  }
}

function logUndelivered(event: Pick<EventRow, 'id' | 'operation_id'>, reason: string) {
  logError('event undelivered', reason, { event_id: event.id, operation_id: event.operation_id });
}
