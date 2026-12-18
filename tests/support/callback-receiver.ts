import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export type ReceivedEvent = {
  at: number;
  raw: Buffer;
  signature: string | undefined;
  contentType: string | undefined;
  answered: number | 'hang';
  json: {
    event_id: string;
    operation_id: string;
    version: number;
    status: string;
    result?: { summary: string; reference: string };
    error?: { code: string; message: string };
    occurred_at: string;
  };
};

/** Decides the answer; `seen` is how many times this event arrived before. */
export type Answer = (event: ReceivedEvent['json'], seen: number) => number | 'hang';

/** Plays the application's callback endpoint and records the exact bytes it was sent. */
export async function startCallbackReceiver() {
  const received: ReceivedEvent[] = [];
  const answers = new Map<string, Answer>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const json = JSON.parse(raw.toString('utf8')) as ReceivedEvent['json'];
      const seen = received.filter((e) => e.json.event_id === json.event_id).length;
      const answered = answers.get(json.operation_id)?.(json, seen) ?? 200;
      received.push({
        at: Date.now(),
        raw,
        signature: req.headers['x-signature'] as string | undefined,
        contentType: req.headers['content-type'],
        answered,
        json,
      });
      if (answered === 'hang') return; // the sender has to give up by itself
      res.writeHead(answered).end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`,
    /** Sets the answer for one operation; the default is 200. */
    answer: (operationId: string, fn: Answer) => answers.set(operationId, fn),
    eventsOf: (operationId: string) => received.filter((e) => e.json.operation_id === operationId),
    async close() {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    },
  };
}

export type CallbackReceiver = Awaited<ReturnType<typeof startCallbackReceiver>>;
