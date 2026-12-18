export type Config = { host: string; port: number; databaseUrl: string };

export const CONFIG = Symbol('CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  return {
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 3200),
    databaseUrl,
  };
}
