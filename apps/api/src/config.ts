export type Config = {
  host: string;
  port: number;
  workerPort: number;
  databaseUrl: string;
  emulatorUrl: string | null;
  /** SCHEDULES=off disables every timer; tests drive the loops explicitly. */
  schedulesEnabled: boolean;
  webDir: string | null;
};

export const CONFIG = Symbol('CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  return {
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 3100),
    workerPort: Number(env.WORKER_PORT ?? 3101),
    databaseUrl,
    emulatorUrl: env.EMULATOR_URL ?? null,
    schedulesEnabled: env.SCHEDULES !== 'off',
    webDir: env.WEB_DIR ?? null,
  };
}
