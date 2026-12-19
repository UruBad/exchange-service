import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { loadConfig as loadApi } from '../apps/api/src/config.js';
import { loadConfig as loadEmulator } from '../apps/emulator/src/config.js';

const root = resolve(import.meta.dirname, '..');
type Service = { restart?: string; environment?: Record<string, string> };

/** What Compose makes of compose.yaml with the variables of one file and none of the shell. */
function composeWith(envFile: string): { services: Record<string, Service> } {
  const { PATH, HOME } = process.env;
  const args = ['compose', '--env-file', envFile, '-f', 'compose.yaml', 'config', '--format'];
  const out = execFileSync('docker', [...args, 'json'], { cwd: root, env: { PATH, HOME } });
  return JSON.parse(out.toString());
}

test('упавший процесс запускается снова, разовые миграции нет', () => {
  const { services } = composeWith('/dev/null');
  const restart = (names: string[]) => names.map((name) => services[name]?.restart);
  const always = 'unless-stopped';
  expect(restart(['api', 'worker', 'emulator'])).toEqual([always, always, always]);
  expect(restart(['migrate-app', 'migrate-emulator'])).toEqual(['no', 'no']);
});

/**
 * A volume keeps the password of the first start, so whoever copies the example after a start
 * without .env must get the same values.
 */
test('.env.example ничего не меняет в настройках по умолчанию', () => {
  expect(composeWith('.env.example')).toEqual(composeWith('/dev/null'));
});

test('.env.example называет все переменные compose.yaml, и только их', () => {
  const names = (file: string, pattern: RegExp) =>
    [...readFileSync(resolve(root, file), 'utf8').matchAll(pattern)].map((m) => m[1]);
  const inExample = names('.env.example', /^([A-Z_]+)=/gm);
  expect(new Set(inExample).size).toBe(inExample.length);
  expect(inExample.sort()).toEqual([...new Set(names('compose.yaml', /\$\{([A-Z_]+)/g))].sort());
});

test('процессы читают каждую переменную, которую им передаёт Compose', () => {
  const { services } = composeWith('.env.example');
  const unread = (service: string, load: (env: NodeJS.ProcessEnv) => unknown) => {
    const left = new Set(Object.keys(services[service]?.environment ?? {}));
    const env = new Proxy(services[service]?.environment ?? {}, {
      get(target, name) {
        left.delete(String(name));
        return Reflect.get(target, name);
      },
    });
    load(env);
    return [...left];
  };
  expect(unread('api', loadApi)).toEqual([]);
  expect(unread('worker', loadApi)).toEqual([]);
  expect(unread('emulator', loadEmulator)).toEqual([]);
});
