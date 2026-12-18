import { type AddressInfo, createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { allOrNone, onFixedPort, type Stack, startPg, startStack } from './support/stack.js';

/** A port some other program listens on, and then one that nobody does. */
async function takenThenFree() {
  const other = createServer().listen(0, '127.0.0.1');
  await new Promise((ok) => other.once('listening', ok));
  const taken = (other.address() as AddressInfo).port;
  const ports = [taken, 21_000 + Math.floor(Math.random() * 10_000)];
  const picked: number[] = [];
  const pick = () => {
    const port = ports[Math.min(picked.length, 1)] as number;
    picked.push(port);
    return port;
  };
  return { taken, picked, pick, close: () => other.close() };
}

describe('занятый порт', () => {
  test('база запускается на другом порту', async () => {
    const ports = await takenThenFree();
    try {
      const { container, hostPort } = await onFixedPort(
        (port) => startPg('u', 'p', 'd', port),
        ports.pick,
      );
      await container.stop();
      expect(ports.picked).toHaveLength(2);
      expect(hostPort).not.toBe(ports.taken);
    } finally {
      ports.close();
    }
  });

  test('порт заняли после проверки: повтор; другая ошибка не повторяется', async () => {
    const startFailingOnce = async (message: string) => {
      const ports = await takenThenFree();
      ports.close(); // the check finds both ports free
      let starts = 0;
      const done = onFixedPort(async () => {
        starts += 1;
        if (starts === 1) throw new Error(message);
      }, ports.pick);
      return { error: await done.then(() => null, String), starts };
    };
    for (const taken of ['listen EADDRINUSE', 'Bind failed: port is already allocated']) {
      expect(await startFailingOnce(taken)).toEqual({ error: null, starts: 2 });
    }
    expect(await startFailingOnce('no such image')).toEqual({
      error: 'Error: no such image',
      starts: 1,
    });
  });

  describe('весь стек', () => {
    let stack: Stack;
    let ports: Awaited<ReturnType<typeof takenThenFree>>;
    beforeAll(async () => {
      ports = await takenThenFree();
      stack = await startStack({ pickEmulatorPort: ports.pick });
    });
    afterAll(async () => {
      ports?.close();
      await stack?.stop();
    });

    test('эмулятор и api запускаются вместе на другом порту', async () => {
      expect(ports.picked).toHaveLength(2);
      expect(stack.emulatorUrl).toBe(`http://127.0.0.1:${ports.picked[1]}`);
      for (const url of [stack.emulatorUrl, stack.apiUrl]) {
        expect((await fetch(`${url}/health/ready`)).status).toBe(200);
      }
    });

    test('процессы с портом 0 сообщают настоящий порт', async () => {
      const [a, b] = await Promise.all([stack.spawnEmulator(), stack.spawnEmulator()]);
      expect(a.url).not.toBe(b.url);
      expect((await fetch(`${a.url}/health/live`)).status).toBe(200);
      await Promise.all([a.kill('SIGKILL'), b.kill('SIGKILL')]);
    });
  });
});

test('второй запуск не удался: первый остановлен, ошибка сохранена', async () => {
  const stopped: string[] = [];
  const slow = new Promise<string>((ok) => setTimeout(ok, 50, 'first'));
  const starting = [slow, Promise.reject(new Error('second failed'))];
  await expect(allOrNone(starting, async (s) => stopped.push(s))).rejects.toThrow('second failed');
  expect(stopped).toEqual(['first']);
});
