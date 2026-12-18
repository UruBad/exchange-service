export type Config = {
  host: string;
  port: number;
  databaseUrl: string;
  /** Bearer token the caller must present for everything under /operations. */
  token: string;
  executionDelayMs: number;
  callbackUrl: string;
  callbackSecret: string;
  callbackTimeoutMs: number;
  /** First pause between callback attempts; the following ones grow from it. */
  callbackRetryBaseMs: number;
};

export const CONFIG = Symbol('CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const milliseconds = (name: string, fallback: number, min: number) => {
    const value = env[name] ? Number(env[name]) : fallback;
    if (!Number.isInteger(value) || value < min || value > 3_600_000) {
      throw new Error(`${name} must be an integer from ${min} to 3600000`);
    }
    return value;
  };
  const callbackUrl = required('CALLBACK_URL');
  if (!URL.canParse(callbackUrl)) throw new Error('CALLBACK_URL is not a valid URL');
  return {
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 3200),
    databaseUrl: required('DATABASE_URL'),
    token: required('EMULATOR_TOKEN'),
    executionDelayMs: milliseconds('EXECUTION_DELAY_MS', 2000, 0),
    callbackUrl,
    callbackSecret: required('CALLBACK_SECRET'),
    callbackTimeoutMs: milliseconds('CALLBACK_TIMEOUT_MS', 10_000, 1),
    callbackRetryBaseMs: milliseconds('CALLBACK_RETRY_BASE_MS', 1000, 1),
  };
}
