import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Sent = {
  operation_id: string;
  attempt_id: string;
  reference: string;
  payload: { title: string; object_code: string; instructions: string };
};
export type Call = {
  headers: IncomingHttpHeaders;
  sent: Sent;
  res: ServerResponse;
  /** Passes the request on to the real emulator. */
  forward(): Promise<{ status: number; body: string }>;
  /** Does what it would do without a handler, an answer cut short included. */
  relay(): Promise<void>;
  answer(status: number, body: string | Buffer, headers?: Record<string, string>): void;
};
export type Handler = (call: Call) => void | Promise<void>;

/**
 * Stands between the application and the real emulator, so that a test can hold, change or break
 * one answer. Without a handler it only forwards.
 */
export async function startGateway(target: string) {
  const relay: Handler = (call) => call.relay();
  let handler = relay;
  let calls: Call[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const call: Call = {
      headers: req.headers,
      sent: JSON.parse(raw.toString() || 'null') as Sent,
      res,
      async forward() {
        const { authorization = '', 'content-type': type = '' } = req.headers;
        const reply = await fetch(`${target}${req.url}`, {
          method: req.method,
          headers: { authorization, 'content-type': type },
          body: raw,
        });
        return { status: reply.status, body: await reply.text() };
      },
      async relay() {
        const reply = await call.forward().catch(() => null);
        if (reply) call.answer(reply.status, reply.body);
        else res.destroy();
      },
      answer(status, body, headers = {}) {
        res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body);
      },
    };
    calls.push(call);
    try {
      await handler(call);
    } catch (err) {
      call.answer(599, `gateway handler failed: ${err}`);
    }
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    get calls() {
      return calls;
    },
    handle(fn: Handler) {
      handler = fn;
    },
    reset() {
      handler = relay;
      calls = [];
    },
    async close() {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    },
  };
}
export type Gateway = Awaited<ReturnType<typeof startGateway>>;
