import { type AddressInfo, connect, createServer, type Socket } from 'node:net';

type Direction = 'request' | 'response';
type Bytes = Buffer | string;
type Link = {
  client: Socket;
  /** Opened by the first bytes that are passed on, never earlier. */
  target: Socket | null;
  held: Record<Direction, Bytes[]>;
};

/**
 * A TCP proxy that can stop the bytes of one direction. It stands between two real processes, so
 * that a test can kill one of them at a known moment. What is held belongs to its connection:
 * when either side dies, the bytes are thrown away and never arrive.
 */
export async function startProxy(targetUrl: string) {
  const { hostname, port } = new URL(targetUrl);
  const links = new Set<Link>();
  let holding: Direction | null = null;
  let waiting: (() => void)[] = [];

  const isHeld = (link: Link) => link.held.request.length + link.held.response.length > 0;
  const opened = () => [...links].filter((link) => link.target).length;
  const held = () => [...links].filter(isHeld).length;

  function pass(link: Link, direction: Direction, bytes: Bytes) {
    if (holding === direction) {
      link.held[direction].push(bytes);
      for (const wake of waiting.splice(0)) wake();
    } else if (direction === 'request') {
      link.target ??= open(link);
      link.target.write(bytes);
    } else {
      link.client.write(bytes);
    }
  }

  function open(link: Link): Socket {
    const target = connect(Number(port), hostname);
    target.on('error', () => {}); // followed by 'close'
    target.on('data', (bytes) => pass(link, 'response', bytes));
    target.on('close', () => {
      // an answer that was passed on is delivered to the end; one that is held dies with its sender
      if (isHeld(link)) link.client.destroy();
      else link.client.destroySoon();
    });
    return target;
  }

  const server = createServer((client) => {
    const link: Link = { client, target: null, held: { request: [], response: [] } };
    links.add(link);
    client.on('error', () => {}); // followed by 'close'
    client.on('data', (bytes) => pass(link, 'request', bytes));
    client.on('close', () => {
      links.delete(link);
      link.target?.destroy();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));

  function release() {
    holding = null;
    for (const link of links) {
      for (const direction of ['request', 'response'] as const) {
        for (const bytes of link.held[direction].splice(0)) pass(link, direction, bytes);
      }
    }
  }

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Keeps requests back; a new connection does not reach the target at all. */
    holdBeforeForward() {
      release();
      holding = 'request';
    },
    /** Passes requests on and keeps the answers back. */
    holdResponse() {
      release();
      holding = 'response';
    },
    /** Passes on what is held and holds nothing more. */
    release,
    /** The links of now are lost and neither side is told, not even when the other one hangs up. */
    silence() {
      for (const { client, target } of links) {
        client.pause();
        target?.pause();
      }
    },
    /** Resolves when the bytes of at least one connection are held. */
    async waitHeld(timeoutMs = 10_000) {
      if (held() > 0) return;
      await new Promise<void>((ok, fail) => {
        const timer = setTimeout(() => {
          const state = { holding, connections: links.size, toTarget: opened(), target: targetUrl };
          fail(new Error(`nothing held after ${timeoutMs} ms: ${JSON.stringify(state)}`));
        }, timeoutMs);
        waiting.push(() => {
          clearTimeout(timer);
          ok();
        });
      });
    },
    /** Connections whose bytes are held; 0 again once the killed side is known to be gone. */
    held,
    async close() {
      waiting = [];
      for (const { client, target } of links) {
        client.destroy();
        target?.destroy();
      }
      await new Promise((ok) => server.close(ok));
    },
  };
}

export type TcpProxy = Awaited<ReturnType<typeof startProxy>>;
