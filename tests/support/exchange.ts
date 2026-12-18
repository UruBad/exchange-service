import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { type Client, readReply } from './client.js';
import { EMULATOR_TOKEN, type Stack } from './stack.js';

export type Ids = { task: string; operation: string };
export type Mode = { kind: string; enabled: boolean; remaining: number | null; params: object };
export const HOUR = 3_600_000;
export type Item = {
  id: string;
  status: { text: string; code: string; tone: string };
  result: string;
  reason: string | null;
};

/** What the delivery tests ask of the application, of its database and of the emulator. */
export function exchangeOf(env: () => { stack: Stack; client: Client }) {
  const rows = async (sql: string, id: string) =>
    (await env().stack.appOwnerDb.query(sql, [id])).rows;
  const emulatorRows = async (sql: string, id: string) =>
    (await env().stack.emulatorDb.query(sql, [id])).rows;
  const seenByEmulator = async (path: string) =>
    (await fetch(`${env().stack.emulatorUrl}/control/${path}`)).json();
  /** The emulator's failure modes, through its own control API. */
  const control = async (method: string, kind = '', body?: unknown) =>
    readReply(
      await fetch(`${env().stack.emulatorUrl}/control/failure-modes${kind && `/${kind}`}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
  const turnOn = async (kind: string, remaining: number | null, params?: object) => {
    const reply = await control('PUT', kind, { enabled: true, remaining, params });
    expect(reply.status, kind).toBe(200);
    expect(reply.body).toEqual({ kind, enabled: true, remaining, params: params ?? {} });
  };
  const view = async (task: string) => (await env().client.get(`/api/tasks/${task}`)).body as Item;

  return {
    control,
    turnOn,
    /** No event of the next operation reaches the application until `releaseEvents`. */
    async withholdEvents() {
      await turnOn('reorder_events', 1); // "running" waits for the result
      await turnOn('delay_event', 1, { ms: HOUR }); // and the result waits for an hour
    },
    /** Another caller gives the emulator an order of its own, under an id we may know or not. */
    async postForeign(id: string, over: { reference?: string; payload?: object } = {}) {
      const reply = await fetch(`${env().stack.emulatorUrl}/operations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${EMULATOR_TOKEN}`,
        },
        body: JSON.stringify({
          operation_id: id,
          attempt_id: randomUUID(),
          reference: 'чужое поручение',
          payload: {
            title: 'Другая работа',
            object_code: 'OBJ-1001',
            instructions: 'Проверить давление',
          },
          ...over,
        }),
      });
      expect(reply.status).toBe(202);
    },
    releaseEvents: (id: string) =>
      emulatorRows(
        'UPDATE outgoing_events SET next_attempt_at = now() WHERE operation_id = $1',
        id,
      ),
    outgoing: (id: string) =>
      emulatorRows('SELECT * FROM outgoing_events WHERE operation_id = $1 ORDER BY version', id),
    /** What the application has recorded about the events of the operation, unreadable ones too. */
    inbox: (id: string) =>
      rows(
        `SELECT event_id, disposition, reason, convert_from(raw_body, 'UTF8') AS body
         FROM inbox_events WHERE position(convert_to($1, 'UTF8') IN raw_body) > 0
         ORDER BY received_at, id`,
        id,
      ),
    /**
     * The references of all operations and of all executions in the emulator, read when it has
     * nothing left to execute: only then can a second execution no longer come. No filter by
     * operation_id: a repeat under another id must show.
     */
    async emulatorRecord(timeout = 15_000) {
      const { emulatorDb } = env().stack;
      const unfinished = async () =>
        (
          await emulatorDb.query(
            `SELECT operation_id, status FROM operations WHERE status IN ('accepted', 'running')`,
          )
        ).rows;
      await expect.poll(unfinished, { timeout }).toEqual([]);
      const references = async (table: 'operations' | 'executions') =>
        (await emulatorDb.query<{ reference: string }>(`SELECT reference FROM ${table}`)).rows
          .map((r) => r.reference)
          .sort();
      return {
        operations: await references('operations'),
        executions: await references('executions'),
      };
    },
    async create(object_code = 'OBJ-1001'): Promise<Ids> {
      const reply = await env().client.post('/api/tasks', {
        idempotency_key: randomUUID(),
        title: 'Осмотр узла',
        object_code,
        instructions: 'Проверить давление',
        confirm_similar: true,
      });
      expect(reply.status).toBe(201);
      const task = (reply.body as { id: string }).id;
      const [operation] = await rows('SELECT id FROM operations WHERE task_id = $1', task);
      return { task, operation: operation.id };
    },
    operation: async (id: string) => (await rows('SELECT * FROM operations WHERE id = $1', id))[0],
    queue: async (id: string) =>
      (
        await rows(
          `SELECT *, extract(epoch FROM next_attempt_at - now())::float8 AS due_in
           FROM outbox WHERE operation_id = $1`,
          id,
        )
      )[0],
    attempts: (id: string) =>
      rows('SELECT * FROM delivery_attempts WHERE operation_id = $1 ORDER BY number', id),
    makeDue: (id: string) =>
      rows('UPDATE outbox SET next_attempt_at = now() WHERE operation_id = $1', id),
    /** What the clock does when a worker dies or hangs for longer than its lease. */
    expireLease: (id: string) =>
      rows('UPDATE outbox SET lease_until = now() WHERE operation_id = $1', id),
    view,
    confirmed: (task: string) =>
      expect
        .poll(async () => (await view(task)).status.text, { timeout: 15_000 })
        .toBe('Выполнено'),
    /** The emulator's own record, by reference: a changed operation_id cannot hide a repeat. */
    executions: async (task: string) =>
      (await seenByEmulator(`executions?reference=${task}`)) as { operation_id: string }[],
    received: async (task: string) =>
      (
        (await seenByEmulator('operations')) as {
          operation_id: string;
          reference: string;
          payload: unknown;
          status: string;
          post_count: number;
        }[]
      ).filter((o) => o.reference === task),
  };
}
