import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  HOLE,
  parseSource,
  ROOT,
  readSources,
  type Source,
  writtenColumns,
} from './support/source.js';

const api = await readSources('apps/api');
const emulator = await readSources('apps/emulator');
const web = await readSources('apps/web');
const read = (path: string) => readFile(join(ROOT, path), 'utf8');

/** Imports that lead out of the directory of the app, and paths into another app, whatever reads them. */
function leavesApp({ path, strings, imports }: Source): string[] {
  const own = path.split('/').slice(0, 2).join('/');
  const inside = (target: string, dir: string) => `${target}/`.startsWith(`${dir}/`);
  const named = (s: string) => /(^|\/)(apps\/(api|emulator|web)|@exchange)\//.test(s);
  const others = ['apps/api', 'apps/emulator', 'apps/web'].filter((app) => app !== own);
  return [
    ...imports.filter((s) =>
      s.startsWith('.') ? !inside(join(dirname(path), s), own) : named(s) || s.startsWith('/'),
    ),
    ...strings.filter((s) =>
      s.startsWith('.') ? others.some((app) => inside(join(dirname(path), s), app)) : named(s),
    ),
  ];
}
const violations = (sources: Source[], of: (source: Source) => string[]) =>
  sources.flatMap((source) => of(source).map((what) => `${source.path}: ${what}`));

describe('границы', () => {
  test.each([
    ['api', api, 40],
    ['emulator', emulator, 15],
    ['web', web, 35],
  ] as const)('apps/%s не берёт ничего из других приложений', (_name, sources, atLeast) => {
    expect(sources.length).toBeGreaterThanOrEqual(atLeast); // the test has found the code
    expect(violations(sources, leavesApp)).toEqual([]);
  });

  test('общего пакета нет', async () => {
    for (const app of ['api', 'emulator', 'web']) {
      const { dependencies = {}, devDependencies = {} } = JSON.parse(
        await read(`apps/${app}/package.json`),
      );
      for (const [name, version] of Object.entries({ ...dependencies, ...devDependencies })) {
        expect(name, app).not.toMatch(/^@exchange\//);
        expect(version, `${app}: ${name}`).toMatch(/^\d+\.\d+\.\d+$/); // neither a file nor a link
      }
    }
    const { workspaces } = JSON.parse(await read('package.json'));
    expect(workspaces).toEqual(['apps/api', 'apps/emulator', 'apps/web']);
  });

  test('приложение не знает, где БД эмулятора, и наоборот', async () => {
    const address = (theirs: RegExp) => (source: Source) =>
      source.strings.filter((s) => /postgres(ql)?:\/\//i.test(s) || theirs.test(s));
    const emulatorDb = /emulator[-_]?db|emulator_database|5543[23]/i;
    const appDb = /app[-_]?db|app_runtime|app_owner|5543[23]/i;
    expect(violations(api, address(emulatorDb))).toEqual([]);
    expect(violations(emulator, address(appDb))).toEqual([]);

    const compose = await read('compose.yaml');
    const service = (name: string) =>
      new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n|\\n)+)`, 'm').exec(compose)?.[1] ?? '';
    for (const name of ['api', 'worker', 'migrate-app']) {
      expect(service(name), name).toContain('networks: [app-net');
      expect(service(name), name).not.toMatch(/emulator-(db|net)|EMULATOR_DB/);
    }
    for (const name of ['emulator', 'migrate-emulator']) {
      expect(service(name), name).toContain('networks: [emulator-net');
      expect(service(name), name).not.toMatch(/app-(db|net)|APP_DB/);
    }
  });

  test('демонстрационные данные идут только через HTTP', async () => {
    const seed = parseSource('scripts/demo-seed.ts', await read('scripts/demo-seed.ts'));
    expect(seed.imports.length).toBeGreaterThan(0);
    for (const name of seed.imports) expect(name).toMatch(/^node:(crypto|timers\/promises)$/);
    expect(seed.strings.join('\n')).not.toMatch(/postgres|5543[23]/i);
  });
});

describe('факт пишет одна функция', () => {
  const FACT = ['execution', 'external_version', 'result', 'error', 'confirmed_at'];
  const THE_ONLY = 'apps/api/src/exchange/apply-fact.ts';
  const writes = (source: Source) => source.strings.flatMap((s) => writtenColumns(s, 'operations'));

  const forbidden = (columns: string[]) =>
    columns.filter((column) => FACT.includes(column) || column.includes(HOLE));

  test('столбцы факта есть в схеме, и ни одна миграция их не меняет', async () => {
    const dir = 'apps/api/migrations';
    const names = (await readdir(join(ROOT, dir))).filter((name) => name.endsWith('.sql'));
    expect(names).toContain('001_init.sql');
    const initial = await read(`${dir}/001_init.sql`);
    const table = /CREATE TABLE operations \(([\s\S]*?)\n\);/.exec(initial)?.[1] ?? '';
    for (const column of FACT) expect(table).toMatch(new RegExp(`^ {2}${column} `, 'm'));
    for (const name of names) {
      const schema = await read(`${dir}/${name}`);
      expect(forbidden(writtenColumns(schema, 'operations')), name).toEqual([]);
      // code that the database runs by itself would be out of sight here
      expect(schema, name).not.toMatch(
        /\bCREATE\s+(OR\s+REPLACE\s+)?(CONSTRAINT\s+)?(FUNCTION|PROCEDURE|TRIGGER|RULE)\b|\bEXECUTE\s+('|\$|format)/i,
      );
    }
  });

  test('execution, версию, результат, причину и дату пишет только apply-fact.ts', () => {
    const others = api.filter((source) => source.path !== THE_ONLY);
    expect(others).toHaveLength(api.length - 1);
    expect(violations(others, (source) => forbidden(writes(source)))).toEqual([]);
    const own = api.filter((source) => source.path === THE_ONLY).flatMap(writes);
    expect(own).toEqual(expect.arrayContaining(FACT));
    // the test does read what the others write
    expect(others.flatMap(writes)).toEqual(expect.arrayContaining(['delivery', 'control']));
  });

  test.each<[string, string, string[]]>([
    ['в одну строку', '`UPDATE operations SET execution = $1 WHERE id = $2`', ['execution']],
    [
      'в несколько строк, с комментариями и кавычками',
      '`update\n  /* x */ only public."operations" as o\n set -- y\n "execution"\n = $1, error=$2 where id = $3`',
      ['execution', 'error'],
    ],
    [
      'списком',
      "'UPDATE operations SET (result, error) = ($1, $2), control = $3 WHERE id = $4'",
      ['result', 'error', 'control'],
    ],
    [
      'внутри WITH',
      '`WITH x AS (UPDATE operations SET confirmed_at = now() RETURNING id) SELECT 1`',
      ['confirmed_at'],
    ],
    [
      'при вставке',
      '`INSERT INTO operations (task_id, execution) VALUES ($1, $2)`',
      ['task_id', 'execution'],
    ],
    [
      'при конфликте вставки',
      '`INSERT INTO operations (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET external_version = 9 RETURNING id`',
      ['id', 'external_version'],
    ],
    [
      'через MERGE',
      '`MERGE INTO operations o USING t ON t.id = o.id WHEN MATCHED THEN UPDATE SET result = t.r RETURNING o.id`',
      ['result'],
    ],
    ['склейкой строк', "'UPDATE operations ' + 'SET execution = ' + value", ['execution', HOLE]],
    ['имя столбца вычислено', `\`UPDATE operations SET \${name} = $1\``, [HOLE]],
    ['имя таблицы вычислено', `\`UPDATE \${table} SET execution = $1;\``, ['execution']],
    ['хвост вычислен', "'UPDATE operations SET ' + rest", [HOLE]],
    [
      'столбец добавлен по условию',
      `\`UPDATE operations SET control = $1\${done ? ", execution = 'succeeded'" : ''} WHERE id = $2\``,
      ['control', HOLE],
    ],
    ['хвост из переменной', "'UPDATE operations SET control = $1' + extra", ['control', HOLE]],
    [
      'дописано после +=',
      `'UPDATE operations SET control = $1'; sql += ", execution = 'failed'"`,
      ['control', HOLE],
    ],
    [
      'собрано из списка',
      `['UPDATE operations SET control = $1', ", execution = 'failed'"].join('')`,
      ['control', HOLE],
    ],
    [
      'условие после WHERE вычислено',
      `\`UPDATE operations SET control = $1 WHERE \${where}\``,
      ['control'],
    ],
    ['другая таблица', '`UPDATE discrepancies SET error = $1`', []],
    ['замок', '`SELECT execution FROM t FOR NO KEY UPDATE OF operations`', []],
    ['только чтение', "`SELECT 1 FROM operations o WHERE o.execution = 'failed'`", []],
  ])('разбор SQL: %s', (_name, code, expected) => {
    const { strings } = parseSource('x.ts', `const sql = ${code};`);
    const found = new Set(strings.flatMap((s) => writtenColumns(s, 'operations')));
    expect([...found].sort()).toEqual([...expected].sort());
  });
});

test('разбор импортов: любой способ назвать чужой модуль', () => {
  const foreign = [
    "import { a } from '../../emulator/src/a.js'",
    "import '../../emulator/src/a.js'",
    "export * from '../../emulator/src/a.js'",
    "import type { A } from '../../web/src/a.js'",
    "type A = import('../../emulator/src/a.js').A",
    `const a = await import(\`../../emulator/src/\${'a'}.js\`)`,
    "const a = require('../../emulator/src/a.js')",
    "new Worker(new URL('../../emulator/src/a.js', import.meta.url))",
    "import a from '@exchange/emulator/src/a.js'",
    "spawn('node', ['apps/emulator/src/main.ts'])",
  ];
  for (const code of foreign) {
    expect(leavesApp(parseSource('apps/api/src/x.ts', code)), code).not.toEqual([]);
  }
  const own =
    "// see '../../emulator/src/a.js'\nimport a from './db/a.js'; const url = '/operations';";
  expect(leavesApp(parseSource('apps/api/src/x.ts', own))).toEqual([]);
});
