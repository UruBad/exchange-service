#!/usr/bin/env node
// Packs the cleaned agent sessions of this project for hand-in: agent-sessions/agent-sessions.tar.gz.
// The logs are only read. Nothing is sent anywhere.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { checkArchive, emptyLookups, machineFacts, readTar } from './check-archive.mjs';
import { createCleaner } from './clean.mjs';
import { buildRegistry, defaultLogDirs } from './collect.mjs';
import { learn, ownerNames } from './listing.mjs';

const ARCHIVE = 'agent-sessions.tar.gz';
const ROOT = 'agent-sessions';
const NONE = 'недоступно';
const blocks = (row) => (Array.isArray(row.message?.content) ? row.message.content : []);
const rowsOf = (text) => text.split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---- tar.gz that depends on the content only

function tarHeader(name, size, mtime) {
  const h = Buffer.alloc(512);
  let file = name; let prefix = '';
  if (Buffer.byteLength(file) > 100) {
    const cut = name.indexOf('/', name.length - 101);
    prefix = name.slice(0, cut); file = name.slice(cut + 1);
    if (cut < 0 || Buffer.byteLength(file) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`name too long for tar: ${name.length} characters`);
  }
  const octal = (n, width) => `${n.toString(8).padStart(width - 1, '0')}\0`;
  h.write(file, 0); h.write(octal(0o644, 8), 100); h.write(octal(0, 8), 108); h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124); h.write(octal(mtime, 12), 136); h.write('        ', 148); h.write('0', 156);
  h.write('ustar\x0000', 257); h.write(prefix, 345);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}
function tarGz(files, mtime) {
  const parts = [];
  for (const [name, data] of [...files].sort(([a], [b]) => byName(a, b))) {
    parts.push(tarHeader(`${ROOT}/${name}`, data.length, mtime), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  const gz = gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]), { level: 9 });
  gz[9] = 255; // the system that packed it is of no interest
  return gz;
}

// ---- input

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 2 ** 30 });

function checkRepo(repo, commit) {
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  if (commit) {
    let asked;
    try { asked = git(repo, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`).trim(); } catch { throw new Error(`unknown commit ${commit}`); }
    if (asked !== head) throw new Error(`commit ${asked} is not HEAD (${head}): check it out first`);
  }
  if (git(repo, 'status', '--porcelain', '--untracked-files=no').trim()) throw new Error('uncommitted changes in tracked files: commit them first');
  return head;
}

/** A log is still being written: keep what is there up to the last complete line. */
function completePart(data) {
  const end = data.lastIndexOf(10) + 1;
  const tail = data.subarray(end);
  if (!tail.length) return { data, cut: 0 };
  try { JSON.parse(tail.toString('utf8')); return { data: Buffer.concat([data, Buffer.from('\n')]), cut: 0 }; } catch { return { data: data.subarray(0, end), cut: tail.length }; }
}

function readSources(logDirs, taskDirs) {
  const sources = []; const skipped = [];
  const take = (dir, rel, as) => {
    const path = join(dir, rel); const stat = lstatSync(path);
    if (stat.isDirectory()) return;
    if (!stat.isFile()) { skipped.push({ file: as, reason: 'ссылка на журнал, который уже есть в архиве' }); return; }
    const data = readFileSync(path);
    if (/\.jsonl(\.superseded-.*)?$/.test(rel)) { sources.push({ name: as, kind: 'log', ...completePart(data) }); return; }
    if (data.includes(0)) { skipped.push({ file: as, reason: 'не текст' }); return; }
    sources.push({ name: as, kind: 'text', data, cut: 0 });
  };
  logDirs.forEach((dir, i) => {
    const root = i ? `logs-${i + 1}` : 'logs';
    for (const rel of readdirSync(dir, { recursive: true }).map(String).sort(byName)) if (!/(^|\/)(\.DS_Store|memory(\/|$))/.test(rel)) take(dir, rel, `${root}/${rel}`);
  });
  for (const { dir, session } of taskDirs) {
    for (const rel of readdirSync(dir).sort(byName)) if (rel.endsWith('.output')) take(dir, rel, `logs/${session}/task-outputs/${rel}`);
  }
  return { sources, skipped };
}

function defaultTaskDirs(repo, logDirs) {
  const slug = repo.replace(/[^a-zA-Z0-9]/g, '-');
  const roots = [...new Set(['/private/tmp', '/tmp', tmpdir()])].map((t) => join(t, `claude-${userInfo().uid}`, slug)).filter((d) => existsSync(d));
  const sessions = logDirs.flatMap((d) => readdirSync(d)).filter((f) => /^[0-9a-f-]{36}\.jsonl$/.test(f)).map((f) => f.slice(0, 36));
  const seen = new Set();
  return roots.flatMap((r) => sessions.map((session) => ({ session, dir: join(r, session, 'tasks') })))
    .filter(({ dir }) => existsSync(dir) && !seen.has(realpathSync(dir)) && seen.add(realpathSync(dir)));
}

/** What the cleaner has to know about the logs before it starts. */
function survey(sources, repo) {
  const accounts = new Set(); const organisations = new Set(); const usedTools = new Set(); const foreignImages = new Set(); const mentioned = new Set();
  const look = (value, key) => {
    if (typeof value === 'string') {
      if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(value)) { if (/account/i.test(key)) accounts.add(value); else if (/organi[sz]ation/i.test(key)) organisations.add(value); }
    } else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) look(v, Array.isArray(value) ? key : k);
  };
  for (const s of sources.filter((x) => x.kind === 'log')) {
    const text = s.data.toString('utf8');
    for (const m of text.matchAll(/[0-9a-f]{12}\/(?:tool-results|tasks)\/([\w-]+\.(?:txt|json|output))/g)) mentioned.add(m[1]);
    for (const row of rowsOf(text)) {
      if (row.type !== 'user' && row.type !== 'assistant') look(row, '');
      else for (const b of blocks(row)) {
        if (b.type !== 'tool_use') continue;
        usedTools.add(b.name);
        const path = b.input?.file_path;
        if (path && !path.startsWith(`${repo}/`) && !/^(?:\/private)?\/tmp\//.test(path)) foreignImages.add(b.id);
      }
    }
  }
  return { accounts: [...accounts], organisations: [...organisations], usedTools, foreignImages, mentioned };
}

// ---- who made which commit

const modelId = (name) => name.replace(/\s*<.*$/, '').replace(/\s*\(.*\)/, '').trim().toLowerCase().replace(/[ .]+/g, '-');

function readHistory(repo) {
  return git(repo, 'log', 'HEAD', '--reverse', '--format=%H%x1f%ct%x1f%s%x1f%(trailers:key=Co-Authored-By,valueonly,separator=%x2C)%x1e').split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
    const [hash, time, subject, by = ''] = r.split('\x1f');
    return { hash, time: Number(time), subject, trailer_models: by.split(',').map(modelId).filter((m) => m.startsWith('claude')) };
  });
}

function attribute(sources, history, hashMap) {
  const calls = new Map();
  for (const s of sources.filter((x) => x.kind === 'log')) {
    const agent = /agent-([^/]+)\.jsonl$/.exec(s.name)?.[1] ?? /([0-9a-f-]{36})[^/]*$/.exec(s.name)?.[1];
    for (const row of rowsOf(s.data.toString('utf8'))) {
      for (const b of blocks(row)) {
        if (b.type === 'tool_use' && !calls.has(b.id) && /commit/.test(b.input?.command ?? '')) calls.set(b.id, { direct: /\bgit\b[^\n|]*\bcommit\b/.test(b.input.command), session: agent, model: row.message.model, from: Date.parse(row.timestamp), to: null, text: '' });
        const call = b.type === 'tool_result' && calls.get(b.tool_use_id);
        if (call && call.to === null) { call.to = Date.parse(row.timestamp); call.text = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? ''); }
      }
    }
  }
  const current = (short) => { const old = [...hashMap].find(([o]) => o.startsWith(short)); return old ? old[1] : short; };
  for (const call of calls.values()) call.printed = [...call.text.matchAll(/\[[^\]\s]+(?: \([\w-]+\))? ([0-9a-f]{7,40})\]/g)].map((m) => current(m[1]));
  return history.map((c) => {
    const all = [...calls.values()];
    const printed = all.filter((x) => x.printed.some((h) => c.hash.startsWith(h)));
    const timed = all.filter((x) => x.to !== null && c.time * 1000 >= Math.floor(x.from / 1000) * 1000 && c.time * 1000 <= x.to);
    // Best proof first: the printed hash, then a `git commit` at that time, then a script whose call speaks of a commit.
    const hits = [printed, timed.filter((x) => x.direct), timed].find((l) => l.length) ?? [];
    const sure = new Set(hits.map((h) => h.session)).size === 1;
    return {
      ...c, session: sure ? hits[0].session : null, real_model: sure ? hits[0].model : null,
      evidence: !sure ? null : [printed.length && 'вывод git commit', timed.some((t) => t.session === hits[0].session) && (timed.some((t) => t.direct) ? 'время коммита внутри вызова git commit' : 'время коммита внутри вызова скрипта')].filter(Boolean).join(', '),
      candidates: sure ? undefined : [...new Set(hits.map((h) => h.session))],
    };
  });
}

function roleOf(s) {
  const d = s.task ?? '';
  if (/^re-?review/i.test(d)) return 'повторный ревьюер';
  if (/critique|pre-mortem/i.test(d)) return 'критик';
  if (/^implement|\bfix\b/i.test(d)) return 'исполнитель';
  if (/review/i.test(d)) return 'ревьюер';
  return null;
}

// ---- texts

const duration = (ms) => (ms === null || ms === undefined ? NONE : `${Math.floor(ms / 3600000)} ч ${String(Math.floor(ms / 60000) % 60).padStart(2, '0')} мин`);
const count = (n) => (n === null || n === undefined ? NONE : String(n).replace(/\B(?=(\d{3})+$)/g, ' '));
const cell = (v) => String(v ?? NONE).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
const short = (c) => `\`${c.hash.slice(0, 7)}\``;

function guide({ head, repoUrl, registry, subagents, trailers, usage, cleaning, terms, skills }) {
  const t = registry.totals; const main = usage.sessions.filter((s) => s.kind === 'main');
  const stops = registry.sessions.filter((s) => s.interruptions?.length);
  return `# Архив агентских сессий

- Полный хеш итогового коммита: \`${head}\`
- URL репозитория: ${repoUrl ?? 'не указан. На момент сборки у репозитория не было опубликованного адреса'}
- Инструмент: Claude Code, версии ${[...new Set(registry.sessions.flatMap((s) => s.versions ?? []))].join(', ') || NONE}
${main.map((s) => `- Журнал главной сессии \`${s.id}\` доведён до ${s.log_until_utc ?? NONE}. Сессия в это время ещё могла идти: событий после этого момента, в том числе самой сборки архива, в нём нет`).join('\n')}

## Что где лежит

| Файл | Что в нём |
|---|---|
| \`registry.json\` | машиночитаемый реестр всех сессий: ID, родитель, версия, модели, начало и конец, задача, исход, прерывания, коммиты |
| \`subagents.md\`, \`subagents.json\` | субагент → задача → роль → настоящая модель → коммиты |
| \`trailers.json\` | автор каждого коммита по журналам и коммиты с неверной моделью в подписи |
| \`usage.json\` | токены, время и вызовы инструментов по сессиям |
| \`cleaning.json\` | что удалено: виды и количество по файлам, без самих значений; чего в архиве нет |
| \`interventions.md\` | решения и вмешательства человека |
| \`work/\` | журнал хода работы \`progress.md\`, задания исполнителям и их отчёты |
| \`logs/<сессия>.jsonl\` | журнал главной сессии, одно событие в строке |
| \`logs/<сессия>/subagents/\` | журналы субагентов и их описания \`.meta.json\` |
| \`logs/<сессия>/tool-results/\`, \`task-outputs/\` | длинные результаты инструментов и вывод фоновых команд, на которые ссылаются журналы |
| \`commit.txt\` | хеш итогового коммита |

## Как пройти по связям

1. Субагент запускается вызовом инструмента \`Agent\` (исключение названо в разделе о сессиях). В \`registry.json\` у него есть \`parent_id\` и \`launch_tool_use_id\`; в журнале родителя этот ID стоит в \`message.content[].id\`.
2. Внутри журнала события связаны полями \`uuid\` и \`parentUuid\`, вызов и его результат — \`id\` и \`tool_use_id\`.
3. Журнал субагента начинается с копий нескольких записей родителя (\`queued_command\`) с более ранним временем. В реестре они не считаются началом работы.
4. Рассуждения модели в журнале есть только как подпись (\`signature\`). Текста в нём нет, он не удалялся.

## Время и расход

- Календарное время от первого до последнего события: **${duration(t.calendar_ms)}**.
- Сумма длительностей всех сессий, параллельные складываются: ${duration(t.sum_of_session_wall_clock_ms)}.
- Сумма активного времени всех сессий: **${duration(t.sum_of_session_active_ms)}**. Простой между концом ответа и следующим заданием, а также после остановки по лимиту, в неё не входит.
- Токены: ввод ${count(t.tokens?.input)}, вывод ${count(t.tokens?.output)}, запись в кеш ${count(t.tokens?.cache_creation)}, чтение из кеша ${count(t.tokens?.cache_read)}.
- Стоимость: **недоступна**, Claude Code не пишет её в журналы. Оценка не приводится.
- \`turn_duration_ms\` — число самого инструмента. Оно может включать ожидание фоновых агентов, поэтому активное время посчитано отдельно, по событиям.

## Прерванные и возобновлённые сессии

${stops.length ? table(['Сессия', 'Задача', 'Остановлена (UTC)', 'Причина', 'Продолжена (UTC)'], stops.flatMap((s) => s.interruptions.map((i) => [`\`${s.id}\``, s.task, i.at_utc, `${/weekly limit/i.test(i.message ?? '') ? 'исчерпан недельный лимит использования Claude' : i.error ?? NONE} (HTTP ${i.http_status ?? NONE})`, i.resumed_at_utc ?? 'не продолжена']))) : 'В журналах нет.'}

${registry.sessions.filter((s) => s.kind === 'subagent' && !s.launch_tool_use_id).map((s) => `Субагент \`${s.id}\` (${s.task ?? NONE}) запущен навыком${skills.get(s.id) ? ` \`${skills.get(s.id)}\`` : ''}, а не вызовом \`Agent\`: \`launch_tool_use_id\` у него нет, родитель взят из папки журналов.\n\n`).join('')}Запусков субагентов, которые не удались и не оставили журнала: ${registry.sessions.filter((s) => s.kind === 'subagent_launch_failed').length}.

## Подписи коммитов

Строка \`Session-Id\` в коммитах называет только главную сессию. Кто сделал коммит на самом деле, показывает \`subagents.md\`: связь найдена по вызовам \`git commit\` в журналах.

${trailers.wrong_model.length ? `В ${trailers.wrong_model.length} из ${trailers.commits.length} коммитов в \`Co-Authored-By\` указана не та модель. Подписи не исправлены:

${table(['Коммит', 'Сообщение', 'В подписи', 'На самом деле', 'Сессия'], trailers.wrong_model.map((c) => [`\`${c.hash}\``, c.subject, c.trailer_models.join(', '), c.real_model, `\`${c.session}\``]))}` : 'Коммитов с неверной моделью в подписи нет.'}
${trailers.no_model.length ? `\nБез модели в подписи: ${trailers.no_model.map(short).join(', ')}.\n` : ''}${trailers.unattributed.length ? `\nАвтор по журналам не установлен: ${trailers.unattributed.map(short).join(', ')}.\n` : ''}
Журналы содержат прежние хеши: историю переписывали дважды, меняли адрес автора и убирали ссылки на сессию из сообщений. Старые хеши есть и в названиях задач субагентов. Соответствие — в \`docs/commit-hash-map.tsv\` репозитория.

## Что удалено

Удалённое заменено метками вида \`[УДАЛЕНО: вид]\`, имя пользователя компьютера — меткой \`[пользователь]\`, везде одинаковой. Всего замен: ${count(cleaning.total)}. ID сессий и агентов, связи, время и модели не менялись.

${table(['Вид', 'Замен'], Object.entries(cleaning.by_kind).map(([k, n]) => [k, count(n)]))}

- Одно значение считается столько раз, сколько встречается; журналы повторяют одни и те же данные по несколько раз.
- Среди удалённых «токенов» и «паролей» есть выдуманные значения из тестов. Демонстрационные пароли этого репозитория оставлены.
- Результаты, которые описывают компьютер владельца (файлы, программы, контейнеры, навыки, настройки, чужие журналы), заменены целиком: ${count(cleaning.machine_listings.calls)} вызовов инструментов. Метка называет вид и длину. Оставлены только строки, о которых точно известно, что они относятся к этому проекту.
- Так же заменены команды, которые такие сведения ищут, и фразы, которые их пересказывают. Всё сомнительное заменено, поэтому местами потеряны и безобидные подробности, больше всего в журналах сборки и проверки этого архива.
- Снимки экрана этого проекта оставлены: ${cleaning.screenshots.entries} записей, разных изображений ${cleaning.screenshots.distinct}.
- Перед сохранением архив проверила вторая программа со своими правилами. Она ищет: ключи и токены известных видов, ссылки на сессию, заголовки Authorization, cookie, пароли рядом со словом «пароль» или password, адреса почты, ID учётной записи и организации; пути и имена файлов домашней папки, имена контейнеров, образов и томов, переменные и текст хуков, имена и описания личных навыков, чужие сессии, посторонние программы. Текст читается и внутри JSON, base64, hex и процентной записи.
- Чего не может гарантировать никто: имя, которого нет ни в списке, ни на компьютере в момент сборки, секрет неизвестного вида, пересказ чужих сведений другими словами. Обычные слова, имена до четырёх букв и имена только из кириллицы программа пропускает, иначе она находила бы их в любом тексте. Изображения программа не читает.

## Чего нет

${cleaning.not_available.length ? cleaning.not_available.map((m) => `- ${m}`).join('\n') : '- Все файлы, на которые ссылаются журналы, на месте.'}
- Журнал отдельной сессии, в которой до старта готовился \`docs/plan-initial.md\`, недоступен.

Субагентов в таблице: ${subagents.length}.
`;
}

// ---- the pack

const linkFields = new Set(['sessionId', 'session_id', 'agentId', 'uuid', 'parentUuid', 'logicalParentUuid', 'leafUuid', 'tool_use_id', 'toolUseID', 'toolUseId', 'sourceToolAssistantUUID', 'requestId', 'timestamp', 'model', 'promptId', 'messageId']);
function links(value, out = [], key = '') {
  if (value && typeof value === 'object') {
    if (['tool_use', 'message'].includes(value.type)) out.push(value.id);
    for (const [k, v] of Object.entries(value)) { if (linkFields.has(k) && typeof v === 'string') out.push(v); else if (k !== 'input' && k !== 'wireToolInputs') links(v, out, key); }
  }
  return out;
}

export function pack({
  repo, logDirs, taskDirs = [], out, commit, repoUrl = null, user, home, hosts = [], facts, machine, allowMissing = [], makeCleaner = createCleaner, warn = () => {},
}) {
  const head = checkRepo(repo, commit);
  const termsFile = join(out, 'private-terms.txt');
  if (!existsSync(termsFile)) throw new Error(`${termsFile} is missing: list the names of your other projects there, one per line, at least one`);
  const terms = readFileSync(termsFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!terms.length) throw new Error(`${termsFile} is empty: name your other projects there, one per line, at least one`);
  if (!repoUrl) warn('WARNING: no --repo-url given, the guide will say that the address of the repository is not set');
  for (const f of [ARCHIVE, `${ARCHIVE}.sha256`]) rmSync(join(out, f), { force: true }); // an old archive is worse than none

  const { sources, skipped } = readSources(logDirs, taskDirs);
  const known = survey(sources, repo);
  const published = git(repo, 'log', 'HEAD', '-p', '--no-color', '--no-ext-diff', '--format=%B').toLowerCase();
  const isPublic = (v) => v.length > 3 && published.includes(v.toLowerCase());

  // The registry is built from the same copy that is packed, so both end at the same event.
  const copy = mkdtempSync(join(tmpdir(), 'agent-sessions-'));
  let registry;
  try {
    const dirs = logDirs.map((_, i) => join(copy, i ? `logs-${i + 1}` : 'logs'));
    for (const d of dirs) mkdirSync(d);
    for (const s of sources) { const to = join(copy, s.name); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, s.data); }
    registry = buildRegistry({ logDirs: dirs, repo });
  } finally { rmSync(copy, { recursive: true, force: true }); }

  const sdd = join(repo, '.superpowers/sdd');
  const plans = existsSync(sdd) ? readdirSync(sdd).sort(byName).filter((d) => existsSync(join(sdd, d, 'progress.md'))) : [];
  if (!plans.length) throw new Error('no ledger found in .superpowers/sdd');
  const ownIds = new Set(registry.sessions.map((s) => s.id).filter(Boolean));
  const dictionary = new Set(existsSync('/usr/share/dict/words') ? readFileSync('/usr/share/dict/words', 'utf8').toLowerCase().split('\n') : []);
  const briefs = plans.flatMap((p) => readdirSync(join(sdd, p)).filter((f) => /^task-\d+-brief\.md$/.test(f)).map((f) => readFileSync(join(sdd, p, f), 'utf8')));
  const publicText = [git(repo, 'log', 'HEAD', '-p', '--no-color', '--no-ext-diff', '--format=%B'), ...briefs].join('\n');
  const knowledge = learn({ sources, home, repo, terms, machine, isPublic, publicText, dictionary, ownIds });
  const cleaner = makeCleaner({ user, home, repo, hosts, terms, isPublic, ...known, machine: knowledge });

  const mapFile = join(repo, 'docs/commit-hash-map.tsv');
  const hashMap = new Map(existsSync(mapFile) ? readFileSync(mapFile, 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t')) : []);
  const commits = attribute(sources, readHistory(repo), hashMap);
  const brief = ({ hash, subject }) => ({ hash, subject });
  for (const s of registry.sessions) s.commits_made = commits.filter((c) => s.id && c.session === s.id).map(brief);
  registry.notes.push('commits follows the Session-Id trailer, which names the main session only; commits_made is who ran `git commit` according to the logs.');
  const trailers = {
    notes: ['real_model is the model of the answer that ran `git commit`, taken from the log.', 'wrong_model lists the commits whose Co-Authored-By does not name it.'],
    wrong_model: commits.filter((c) => c.real_model && c.trailer_models.length && !c.trailer_models.includes(modelId(c.real_model))),
    no_model: commits.filter((c) => !c.trailer_models.length).map(brief),
    unattributed: commits.filter((c) => !c.session),
    commits,
  };

  const files = new Map();
  const put = (name, text) => files.set(name, Buffer.isBuffer(text) ? text : Buffer.from(text));
  const putJson = (name, value) => put(name, `${JSON.stringify(cleaner.value(value, name), null, 2)}\n`);

  // The ledger, the briefs and the reports.
  const ledger = [];
  for (const plan of plans) {
    for (const f of readdirSync(join(sdd, plan)).sort(byName).filter((n) => /^(progress|task-[\w-]+)\.md$/.test(n))) {
      const text = readFileSync(join(sdd, plan, f), 'utf8');
      if (f === 'progress.md') ledger.push(...text.split('\n'));
      const name = `work/${plans.length > 1 ? `${plan}/` : ''}${f}`;
      put(name, cleaner.text(text, name));
    }
  }
  put('interventions.md', cleaner.text(readFileSync(join(repo, 'docs/interventions.md'), 'utf8'), 'interventions.md'));
  put('commit.txt', `${head}\n`);

  const oldHashes = (hash) => [...hashMap].filter(([, now]) => now === hash).map(([old]) => old);
  const inLedger = (needles) => ledger.flatMap((l, i) => (needles.some((n) => l.includes(n)) ? [{ n: i + 1, task: /^Task (\d+)/.exec(l)?.[1] }] : []));
  const subagents = registry.sessions.filter((s) => s.kind === 'subagent').map((s) => {
    const made = commits.filter((c) => c.session === s.id);
    const lines = inLedger([s.id, ...made.flatMap((c) => [c.hash, ...oldHashes(c.hash)]).map((h) => h.slice(0, 7))]);
    const task = /Task (\d+)/.exec(s.task ?? '')?.[1] ?? lines.find((l) => l.task)?.task ?? null;
    return {
      id: s.id, parent_id: s.parent_id, description: s.task, task, role: roleOf(s), models: s.models, outcome: s.outcome,
      interrupted: s.interruptions.length, commits: made.map((c) => ({ ...brief(c), model: c.real_model, evidence: c.evidence })), ledger_lines: lines.map((l) => l.n),
    };
  }).sort((a, b) => byName(registry.sessions.find((s) => s.id === a.id).started_at_utc ?? '', registry.sessions.find((s) => s.id === b.id).started_at_utc ?? ''));
  const own = registry.sessions.filter((s) => s.kind !== 'subagent' && s.commits_made.length);

  const usage = {
    notes: [
      'calendar_ms is the time on the clock from the first to the last event; the two sums add parallel sessions up.',
      'active_ms leaves out idle time; after an API error the time until the next answered prompt is idle.',
      'cost is null: Claude Code does not record it.',
      'log_until_utc is the last event packed; incomplete_tail_bytes is what was being written at that moment and was left out.',
    ],
    cost: null, totals: registry.totals,
    sessions: registry.sessions.map((s) => ({
      id: s.id, kind: s.kind, task: s.task, models: s.models, tokens: s.tokens, api_calls: s.api_calls ?? null, active_ms: s.active_ms ?? null,
      wall_clock_ms: s.wall_clock_ms ?? null, turn_duration_ms: s.turn_duration_ms ?? null, tool_calls: s.tool_calls, cost: null,
      log_until_utc: s.ended_at_utc, incomplete_tail_bytes: sources.find((x) => s.log_file && x.name.endsWith(`/${s.log_file}`))?.cut ?? 0, unavailable: s.unavailable,
    })),
  };

  for (const s of sources) {
    const text = s.data.toString('utf8');
    const name = cleaner.text(s.name, 'file names');
    if (s.kind === 'log') {
      put(name, text.split('\n').map((l, i) => {
        if (!l) return l;
        const cleaned = cleaner.line(l, name);
        let row; let after;
        try { row = JSON.parse(l); } catch { return cleaned; } // a broken line of the log itself, also listed in the registry
        try { after = JSON.parse(cleaned); } catch { throw new Error(`the cleaning broke the JSON of ${name}:${i + 1}`); }
        if (links(row).join('\n') !== links(after).join('\n')) throw new Error(`the cleaning changed a link in ${name}:${i + 1}`);
        return cleaned;
      }).join('\n'));
    } else put(name, cleaner.output ? cleaner.output(text, name, s.name.split('/').at(-1)) : cleaner.text(text, name));
  }

  putJson('registry.json', registry);
  putJson('subagents.json', { notes: ['Made from the logs; ledger_lines are line numbers of work/progress.md.', 'null means that neither the logs nor the ledger say it.'], subagents, other_sessions: own.map((s) => ({ id: s.id, kind: s.kind, models: s.models, commits: s.commits_made })) });
  putJson('trailers.json', trailers);
  putJson('usage.json', usage);
  const commitList = (list) => list.map((c) => `\`${c.hash}\` ${c.subject}`).join('; ') || '—';
  put('subagents.md', cleaner.text(`# Субагенты, задачи и коммиты

Составлено по журналам и \`work/progress.md\`. Модель — та, что отвечала в журнале, а не та, что указана в подписи коммита.

${table(['Субагент', 'Описание запуска', 'Задача', 'Роль', 'Модель', 'Исход', 'Коммиты'], subagents.map((a) => [`\`${a.id}\``, a.description, a.task, a.role, a.models?.join(', '), a.outcome, commitList(a.commits)]))}

## Коммиты главной сессии

${own.map((s) => `\`${s.id}\`, ${s.models?.join(', ') ?? NONE}:\n\n${s.commits_made.map((c) => `- \`${c.hash}\` ${c.subject}`).join('\n')}`).join('\n\n') || 'Нет.'}
`, 'subagents.md'));

  const skills = new Map(sources.flatMap((s) => {
    const id = /agent-([^/]+)\.forked-skill\.json$/.exec(s.name)?.[1];
    try { return id ? [[id, JSON.parse(s.data.toString('utf8')).skillName]] : []; } catch { return []; }
  }));
  const present = new Set(sources.map((s) => s.name.split('/').at(-1)));
  const links2logs = new Set(skipped.map((s) => s.file.split('/').at(-1)));
  const lost = [...known.mentioned].filter((m) => !present.has(m) && !links2logs.has(m) && !sources.some((s) => s.name.endsWith(`agent-${m.replace(/\.output$/, '')}.jsonl`))).sort(byName);
  const perFile = cleaner.counts(); const byKind = {}; let pictures = 0;
  for (const kinds of Object.values(perFile)) for (const [k, n] of Object.entries(kinds)) { if (/оставлены/.test(k)) pictures += n; else byKind[k] = (byKind[k] ?? 0) + n; }
  const cleaning = {
    notes: ['Counts only; the removed values are not recorded anywhere.', 'A value counts every time it occurs.'],
    total: Object.values(byKind).reduce((a, b) => a + b, 0), by_kind: Object.fromEntries(Object.entries(byKind).sort(([, a], [, b]) => b - a)),
    machine_listings: { calls: knowledge.listings.size, files: sources.filter((s) => knowledge.files.has(s.name.split('/').at(-1))).length },
    screenshots: { entries: pictures, distinct: cleaner.distinctImages?.() ?? null }, by_file: Object.fromEntries(Object.entries(perFile).sort(([a], [b]) => byName(a, b))),
    left_out: skipped, not_available: lost.length ? [`Файлы, на которые журналы ссылаются, но которых уже нет на диске или которые только упомянуты в тексте: ${lost.join(', ')}`] : [],
  };
  putJson('cleaning.json', cleaning);
  put('README.md', cleaner.text(guide({ head, repoUrl, registry, subagents, trailers, usage, cleaning, terms: terms.length, skills }), 'README.md'));

  const searched = facts ?? machineFacts({ repo, home, user, logDirs, isPublic, ownIds: [...ownIds], allowMissing });
  if (!facts) for (const kind of emptyLookups(searched.counts)) warn(`WARNING: the second check knows no names of the kind "${kind}" and could not search for them`);
  const data = tarGz(files, Number(git(repo, 'show', '-s', '--format=%ct', 'HEAD').trim()));
  const found = checkArchive(readTar(gunzipSync(data)), searched);
  if (found.length) {
    const error = new Error(`the second check found ${found.length} places that must not be in the archive; nothing was written`);
    error.found = found;
    throw error;
  }
  if (git(repo, 'rev-parse', 'HEAD').trim() !== head) throw new Error('HEAD moved during the pack: run it again');
  mkdirSync(out, { recursive: true });
  const archive = join(out, ARCHIVE); const sha256 = createHash('sha256').update(data).digest('hex');
  writeFileSync(join(out, 'registry.json'), files.get('registry.json'));
  writeFileSync(archive, data);
  writeFileSync(`${archive}.sha256`, `${sha256}  ${ARCHIVE}\n`);
  const others = git(repo, 'status', '--porcelain').split('\n').filter((l) => l.startsWith('??') && !l.startsWith('?? .claude/'));
  if (others.length) warn(`${others.length} untracked path(s) besides .claude/ are not part of the commit`);
  return { archive, sha256, head, bytes: data.length, files: files.size, cleaning, trailers, searched: searched.counts ?? {} };
}

function main(argv) {
  const opt = { logs: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!['commit', 'repo', 'repo-url', 'logs', 'out', 'allow-missing'].includes(name) || !argv[i].startsWith('--')) throw new Error(`unknown option ${argv[i]}`);
    if (argv[i + 1] === undefined) throw new Error(`no value for ${argv[i]}`);
    if (name === 'logs') opt.logs.push(realpathSync(argv[i + 1])); else opt[name] = argv[i + 1];
  }
  const repo = realpathSync(opt.repo ?? resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
  const logDirs = opt.logs.length ? opt.logs : defaultLogDirs(repo);
  if (!logDirs.length) throw new Error('no Claude Code logs found for this project');
  const host = hostname().replace(/\.(local|lan|home)$/, '');
  const done = pack({
    repo, logDirs, taskDirs: defaultTaskDirs(repo, logDirs), out: resolve(opt.out ?? join(repo, 'agent-sessions')), commit: opt.commit, repoUrl: opt['repo-url'] ?? null,
    user: userInfo().username, home: homedir(), hosts: /^(localhost|mac|macbook.?(pro|air)?)$/i.test(host) ? [] : [host], warn: (m) => console.error(`pack: ${m}`),
    machine: ownerNames({ home: homedir(), repo }), allowMissing: (opt['allow-missing'] ?? '').split(',').filter(Boolean),
  });
  console.log(`${done.archive}\ncommit  ${done.head}\nsha256  ${done.sha256}\nsize    ${done.bytes} bytes, ${done.files} files`);
  for (const [kind, n] of Object.entries(done.searched)) console.log(`searched ${String(n).padStart(6)}  ${kind}`);
  for (const [kind, n] of Object.entries(done.cleaning.by_kind)) console.log(`cleaned ${String(n).padStart(7)}  ${kind}`);
  console.log(`kept    ${String(done.cleaning.screenshots.entries).padStart(7)}  screenshots (${done.cleaning.screenshots.distinct} different)`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) {
    console.error(`pack: ${e.message}`);
    const places = new Map();
    for (const f of e.found ?? []) { const k = `${f.kind}\t${f.file}`; places.set(k, [...(places.get(k) ?? []), f.line]); }
    for (const [k, l] of [...places].slice(0, 60)) console.error(`  ${k}\tlines ${l.slice(0, 8).join(', ')}${l.length > 8 ? ` and ${l.length - 8} more` : ''}`);
    process.exit(1);
  }
}
