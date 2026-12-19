import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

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
