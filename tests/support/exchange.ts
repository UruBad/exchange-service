import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { Client } from './client.js';
import type { Stack } from './stack.js';

export type Ids = { task: string; operation: string };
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
  const control = async (path: string) =>
    (await fetch(`${env().stack.emulatorUrl}/control/${path}`)).json();
  const view = async (task: string) => (await env().client.get(`/api/tasks/${task}`)).body as Item;

  return {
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
      (await control(`executions?reference=${task}`)) as { operation_id: string }[],
    received: async (task: string) =>
      (
        (await control('operations')) as {
          operation_id: string;
          reference: string;
          payload: unknown;
          status: string;
          post_count: number;
        }[]
      ).filter((o) => o.reference === task),
  };
}
