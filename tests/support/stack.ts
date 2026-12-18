import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { seedDemoUsers } from '../../apps/api/src/db/demo-users.js';
import { migrate as migrateApp } from '../../apps/api/src/db/migrate.js';
import { migrate as migrateEmulator } from '../../apps/emulator/src/db/migrate.js';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PG_IMAGE = 'postgres:17-alpine';

/** Credentials the stack gives to the emulator. */
export const EMULATOR_TOKEN = 'test-emulator-token';
export const CALLBACK_SECRET = 'test-callback-secret';

export type Proc = {
  pid: number;
  alive(): boolean;
  /** Everything the process has logged lately. */
  output(): string;
  kill(signal: NodeJS.Signals): Promise<void>;
};

type ProcState = { pid: number | undefined; alive: boolean; output: string };

export type Stack = {
  appDb: Pool; // runtime role, as the application sees the database
  appOwnerDb: Pool; // owner role, for test set-up and direct schema checks
  emulatorDb: Pool;
  apiUrl: string;
  emulatorUrl: string;
  workerUrl: string | null;
  /** The delivery loop is off unless `env` says SCHEDULES=on. */
  spawnWorker(env?: Record<string, string>): Promise<Proc>;
  /** What the api process has logged. */
  apiOutput(): string;
  /** The api process and the main emulator process; a restart gives each a new one. */
  apiProcess(): ProcState;
  emulatorProcess(): ProcState;
  killApi(): Promise<void>;
  /** At the same address, so the emulator's callbacks and the clients find it again. */
  startApi(): Promise<void>;
  killEmulator(): Promise<void>;
  /** `env` overrides the emulator settings of this start only. */
  startEmulator(env?: Record<string, string>): Promise<void>;
  /** One more emulator process on the same emulator database, with its own port. */
  spawnEmulator(env?: Record<string, string>): Promise<Proc & { url: string }>;
  /** Stops the container without removing it; the data and the host port are kept. */
  stopDb(which: 'app' | 'emulator'): Promise<void>;
  startDb(which: 'app' | 'emulator'): Promise<void>;
  stop(): Promise<void>;
};

/**
 * For the databases, the main emulator and the api, whose addresses must outlive a restart. The
 * range is below the ports a system hands out itself, so only another stack could take the same one.
 */
const randomPort = (from: number) => () => from + Math.floor(Math.random() * 6_000);
const databasePort = randomPort(20_000);
const emulatorPort = randomPort(26_000);
const apiPort = randomPort(14_000);
const PORT_TAKEN = /EADDRINUSE|address already in use|port is already allocated/i;

/** Docker may share a port with a process that listens on 127.0.0.1 without reporting an error. */
async function assertFree(port: number) {
  const probe = createServer();
  await new Promise<void>((ok, fail) => {
    probe.once('error', fail);
    probe.listen(port, '127.0.0.1', ok);
  });
  await new Promise((ok) => probe.close(ok));
}

/** Calls `start` with a port, and again with another one while the port turns out to be taken. */
export async function onFixedPort<T>(
  start: (port: number) => Promise<T>,
  pick: () => number,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const port = pick();
      await assertFree(port);
      return await start(port);
    } catch (err) {
      if (attempt >= 5 || !PORT_TAKEN.test(String(err))) throw err;
    }
  }
}

/** Waits for every start; if one failed, stops the others and throws its error. */
export async function allOrNone<T>(starting: Promise<T>[], stop: (started: T) => Promise<unknown>) {
  const results = await Promise.allSettled(starting);
  const started = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const failed = results.find((r) => r.status === 'rejected');
  if (!failed) return started;
  await Promise.allSettled(started.map(stop));
  throw failed.reason;
}

export async function startPg(user: string, password: string, db: string, hostPort: number) {
  const container = await new PostgreSqlContainer(PG_IMAGE)
    .withUsername(user)
    .withPassword(password)
    .withDatabase(db)
    .withExposedPorts({ container: 5432, host: hostPort })
    .start();
  return { container, hostPort };
}

type StartedPg = Awaited<ReturnType<typeof startPg>>;

function pgUrl(user: string, password: string, port: number, db: string) {
  return `postgres://${user}:${password}@127.0.0.1:${port}/${db}`;
}

function makePool(url: string): Pool {
  const pool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 3000 });
  pool.on('error', () => {}); // idle clients die when a container is stopped on purpose
  return pool;
}

class Child {
  readonly output: string[] = [];
  private exited: Promise<void>;
  constructor(
    readonly proc: ChildProcess,
    label: string,
  ) {
    const keep = (b: Buffer) => {
      this.output.push(b.toString());
      if (this.output.length > 200) this.output.shift();
    };
    proc.stdout?.on('data', keep);
    proc.stderr?.on('data', keep);
    this.exited = new Promise((ok) => proc.once('exit', () => ok()));
    this.label = label;
  }
  label: string;
  get alive() {
    return this.proc.exitCode === null && this.proc.signalCode === null;
  }
  async kill(signal: NodeJS.Signals) {
    if (this.alive) this.proc.kill(signal);
    await this.exited;
  }
}

const stateOf = (c: Child | null): ProcState => ({
  pid: c?.proc.pid,
  alive: c?.alive ?? false,
  output: c?.output.join('') ?? '',
});

const asProc = (c: Child): Proc => ({
  pid: c.proc.pid as number,
  alive: () => c.alive,
  output: () => c.output.join(''),
  kill: (signal) => c.kill(signal),
});

const live = new Set<Child>();
process.on('exit', () => {
  for (const c of live) if (c.alive) c.proc.kill('SIGKILL');
});

function launch(file: string, env: Record<string, string>, label: string): Child {
  const proc = spawn(process.execPath, ['--import', 'tsx', file], {
    cwd: root,
    env: { ...process.env, NODE_ENV: 'test', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const child = new Child(proc, label);
  live.add(child);
  proc.once('exit', () => live.delete(child));
  return child;
}

/** Waits until the process listens and returns its address: with port 0 only the process knows it. */
async function listening(child: Child, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!child.alive) throw new Error(`${child.label} exited early:\n${child.output.join('')}`);
    const port = /listening","port":(\d+)/.exec(child.output.join(''))?.[1];
    if (port) return `http://127.0.0.1:${port}`;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${child.label} did not start to listen:\n${child.output.join('')}`);
}

export async function startStack(
  opts: {
    emulator?: boolean;
    emulatorEnv?: Record<string, string>;
    apiEnv?: Record<string, string>;
    pickEmulatorPort?: () => number;
  } = {},
): Promise<Stack> {
  const withEmulator = opts.emulator ?? true;
  const [app, emu] = (await allOrNone(
    [
      onFixedPort((port) => startPg('app_owner', 'app_owner', 'app', port), databasePort),
      onFixedPort((port) => startPg('emulator', 'emulator', 'emulator', port), databasePort),
    ],
    (db) => db.container.stop(),
  )) as [StartedPg, StartedPg];
  const containers: StartedPostgreSqlContainer[] = [app.container, emu.container];
  const children: Child[] = [];
  const pools: Pool[] = [];
  const cleanup = async () => {
    await Promise.all(children.map((c) => c.kill('SIGKILL')));
    await Promise.all(pools.map((p) => p.end().catch(() => {})));
    await Promise.all(containers.map((c) => c.stop().catch(() => {})));
  };

  try {
    const appOwnerUrl = pgUrl('app_owner', 'app_owner', app.hostPort, 'app');
    const appRuntimeUrl = pgUrl('app_runtime', 'app_runtime', app.hostPort, 'app');
    const emuUrl = pgUrl('emulator', 'emulator', emu.hostPort, 'emulator');

    await migrateApp(appOwnerUrl, resolve(root, 'apps/api/migrations'));
    await seedDemoUsers(appOwnerUrl);
    await migrateEmulator(emuUrl, resolve(root, 'apps/emulator/migrations'));

    const appDb = makePool(appRuntimeUrl);
    const appOwnerDb = makePool(appOwnerUrl);
    const emulatorDb = makePool(emuUrl);
    pools.push(appDb, appOwnerDb, emulatorDb);

    const commonEnv = { HOST: '127.0.0.1', SCHEDULES: 'off' };
    const appEnv = (emulatorUrl: string) => ({
      ...commonEnv,
      DATABASE_URL: appRuntimeUrl,
      EMULATOR_URL: emulatorUrl,
      EMULATOR_TOKEN,
      CALLBACK_SECRET,
    });
    const start = (file: string, env: Record<string, string>, label: string) => {
      const c = launch(file, env, label);
      children.push(c);
      return c;
    };
    const startEmu = (port: number, callbackBase: string, env: Record<string, string> = {}) =>
      start(
        'apps/emulator/src/main.ts',
        {
          ...commonEnv,
          PORT: String(port),
          DATABASE_URL: emuUrl,
          EMULATOR_TOKEN,
          CALLBACK_SECRET,
          CALLBACK_URL: `${callbackBase}/api/integration/events`,
          ...opts.emulatorEnv,
          ...env,
        },
        'emulator',
      );

    // each of the two needs the address of the other, so a taken port restarts both
    const {
      port: mainPort,
      emulatorUrl,
      apiUrl,
      startApi,
      ...main
    } = await onFixedPort(async (port) => {
      const emulatorUrl = `http://127.0.0.1:${port}`;
      const apiEnv = { ...appEnv(emulatorUrl), PORT: String(apiPort()), ...opts.apiEnv };
      const startApi = () => start('apps/api/src/main.ts', apiEnv, 'api');
      const apiChild = startApi();
      const apiUrl = await listening(apiChild);
      const emuChild = withEmulator ? startEmu(port, apiUrl) : null;
      try {
        if (emuChild) await listening(emuChild);
      } catch (err) {
        await apiChild.kill('SIGKILL');
        throw err;
      }
      return { port, emulatorUrl, apiUrl, startApi, apiChild, emuChild };
    }, opts.pickEmulatorPort ?? emulatorPort);
    let { apiChild, emuChild } = main;

    const spawnedWorkers: { url: string }[] = [];
    const pgOf = (which: 'app' | 'emulator') => (which === 'app' ? app.container : emu.container);

    return {
      appDb,
      appOwnerDb,
      emulatorDb,
      apiUrl,
      emulatorUrl,
      get workerUrl() {
        return spawnedWorkers.at(-1)?.url ?? null;
      },
      apiOutput: () => apiChild.output.join(''),
      async spawnWorker(env) {
        const c = start(
          'apps/api/src/worker.ts',
          { ...appEnv(emulatorUrl), WORKER_PORT: '0', ...env },
          'worker',
        );
        spawnedWorkers.push({ url: await listening(c) });
        return asProc(c);
      },
      apiProcess: () => stateOf(apiChild),
      emulatorProcess: () => stateOf(emuChild),
      killApi: () => apiChild.kill('SIGKILL'),
      async startApi() {
        if (apiChild.alive) return;
        apiChild = startApi();
        await listening(apiChild);
      },
      async killEmulator() {
        if (emuChild) await emuChild.kill('SIGKILL');
      },
      async startEmulator(env) {
        if (emuChild?.alive) return;
        emuChild = startEmu(mainPort, apiUrl, env);
        await listening(emuChild);
      },
      async spawnEmulator(env) {
        const c = startEmu(0, apiUrl, env);
        return { url: await listening(c), ...asProc(c) };
      },
      async stopDb(which) {
        await run('docker', ['stop', '-t', '2', pgOf(which).getId()]);
      },
      async startDb(which) {
        await run('docker', ['start', pgOf(which).getId()]);
        const url = which === 'app' ? appOwnerUrl : emuUrl;
        const deadline = Date.now() + 60_000;
        for (;;) {
          const probe = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
          probe.on('error', () => {});
          try {
            await probe.query('select 1');
            return;
          } catch (err) {
            if (Date.now() > deadline) throw err;
            await new Promise((r) => setTimeout(r, 300));
          } finally {
            await probe.end().catch(() => {});
          }
        }
      },
      stop: cleanup,
    } satisfies Stack;
  } catch (err) {
    await cleanup();
    throw err;
  }
}
