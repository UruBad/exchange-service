// The second check: reads a finished archive and reports what must not be in it, by kind and place, never by value.
// It shares neither code nor patterns with clean.mjs, and it learns the private names from the machine itself.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';

export function readTar(buffer) {
  const files = [];
  const field = (at, from, length) => buffer.toString('utf8', at + from, at + from + length).split('\0')[0];
  for (let at = 0; at + 512 <= buffer.length && buffer[at] !== 0;) {
    const size = parseInt(field(at, 124, 12), 8); const prefix = field(at, 345, 155);
    files.push({ name: (prefix ? `${prefix}/` : '') + field(at, 0, 100), data: buffer.subarray(at + 512, at + 512 + size) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

const PREFIXES = [
  ['sk-', 20], ['ghp_', 30], ['gho_', 30], ['ghu_', 30], ['ghs_', 30], ['ghr_', 30], ['github_pat_', 24], ['AKIA', 20], ['ASIA', 20], ['eyJ', 24],
  ['xoxb-', 15], ['xoxp-', 15], ['xoxa-', 15], ['xoxs-', 15], ['session_01', 26], ['cse_01', 22], ['glpat-', 20], ['npm_', 34], ['figd_', 24], ['hf_', 32], ['ya29.', 24],
];
const mixed = (s) => /[0-9]/.test(s) && /[A-Za-z]/.test(s);
const harmlessHost = (h) => h === 'anthropic.com' || h === 'github.com' || /(^|\.)example\.(com|org|net)$/.test(h) || /\.(test|local|localhost|invalid|example)$/.test(h);
const fileEnding = new Set('tgz gz zip js mjs cjs ts mts cts tsx jsx json md txt yaml yml html css png sql sh map lock'.split(' '));

const harmlessWord = new Set('string number boolean undefined required optional password passwd secret token cookie session unknown missing incorrect'.split(' '));
const ownPrograms = /^(?:node|postgres|docker|com\.docke\w*|k6|chrom\w*|api|web|worker|emulator|proxy|localhost|(?:[\w-]+-)?(?:api|db|emulator|worker))$/i;
const publicPlaces = /^(?:Documents(?:\/Claude)?|Library(?:\/(?:Caches(?:\/ms-playwright.*)?|Containers(?:\/com\.docker\.docker.*)?|Group))?|\.nvm(?:\/.*)?|\.npm(?:rc)?(?:\/.*)?|\.gitconfig|\.docker(?:\/.*)?|\.claude(?:\.json|-)?|\.agents|\.claude\/(?:keybindings\.json|settings(?:\.local)?\.json|remote-settings\.json|policy-limits\.json|\.last-cleanup|CLAUDE\.md|projects|skills|commands|agents|plugins(?:\/cache(?:\/claude-plugins-official(?:\/superpowers.*)?)?)?))\/?$/;

function lookForComputer(text, facts, report) {
  // Home folder: after the label for the user, or after a tilde, only known places may follow.
  for (const m of text.matchAll(/(?:\/Users\/\[пользователь\]|(?<![\w.~/])~)\/([^\s"'`:;,()<>|[\]{}*?$&#\\]+)/g)) {
    const place = m[1].replace(/[./]+$/, '');
    if (facts.repoPlace && (place === facts.repoPlace || place.startsWith(`${facts.repoPlace}/`) || facts.repoPlace.startsWith(place) || place.startsWith('.claude/projects/-Users-'))) continue;
    // A path that the repository itself publishes, an invented one in a test for example, is no secret.
    if (place.length > 7 && facts.isPublic(place)) continue;
    if (place && !publicPlaces.test(place) && !'.claude/projects/'.startsWith(place)) report('path in the home folder');
  }
  if (/\bif \[ -z \\*"?\$\{\w+-\}|case \\*"?\$\{OSTYPE-/.test(text)) report('hook command');
  for (const line of text.split('\n')) {
    if (/^\s*[\w./:-]+\s.*\b(?:Up (?:about )?\w+ (?:seconds?|minutes?|hours?|days?|weeks?|months?)|Exited \(\d+\))/.test(line) && !/^\s*(?:exchange|exch?-task|Container|api|web|worker|app-db|emulator|migrate)/i.test(line) && /[-_:/]/.test(line.trim().split(/\s/)[0])) report('container');
    const program = /^([\w.\\-]+) (?:(?:\*|localhost|127\.0\.0\.1|\[[0-9a-f:]+\]):\d+|.* \(LISTEN\))$/.exec(line.replace(/["'}\],\s]+$/, '').trim())?.[1];
    if (program && !ownPrograms.test(program)) report('another program');
  }
  for (const m of text.matchAll(/(?:session|agent)_?(?:uu)?id["'\\]*\s*[:=]\s*["'\\]*([0-9a-f]{8}-[0-9a-f-]{27}|a[0-9a-f]{16})(?![0-9a-f])/gi)) if (facts.ownIds.size && !facts.ownIds.has(m[1])) report('session of another project');
  for (const m of text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)) {
    if (facts.foreignIds.has(m[0])) report('session of another project');
    else if (!facts.ownIds.has(m[0]) && /(?:account|organi[sz]ation|\borg\b|аккаунт|учётн|организаци)[^\n]*$/i.test(text.slice(Math.max(0, m.index - 40), m.index))) report('account or organisation id');
  }
  if (facts.foreignIds.size) for (const m of text.matchAll(/(?<![0-9a-f])a[0-9a-f]{16}(?![0-9a-f])/g)) if (facts.foreignIds.has(m[0])) report('session of another project');
  if (facts.sayings.size) {
    const seen = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
    for (let i = 0; i + 6 <= seen.length; i++) if (facts.sayings.has(seen.slice(i, i + 6).join(' '))) { report('description of a private skill'); break; }
  }
}

function lookFor(text, facts, report) {
  lookForComputer(text, facts, report);
  for (const word of text.split(/[^A-Za-z0-9_.-]+/)) {
    for (const [prefix, length] of PREFIXES) {
      if (word.startsWith(prefix) && word.length >= length && mixed(word.slice(prefix.length)) && (prefix !== 'eyJ' || word.includes('.')) && (!/^(AKIA|ASIA)/.test(prefix) || /^[A-Z0-9]{20}$/.test(word))) report('token');
    }
  }
  for (let i = text.indexOf('PRIVATE KEY-----'); i >= 0; i = text.indexOf('PRIVATE KEY-----', i + 1)) {
    if (/^\s*[A-Za-z0-9+/]{16}/.test(text.slice(i + 16, i + 60))) report('private key');
  }
  const value = (v) => v.length >= 8 && mixed(v) && !v.startsWith('$') && !facts.isPublic(v);
  for (const m of text.matchAll(/\b(?:bearer|basic) +([^\s"'`,;)\\]+)/gi)) if (m[1].length >= 12 && !/[${(]/.test(m[1]) && value(m[1])) report('authorization');
  for (const m of text.matchAll(/cookie["']? ?[:=] ?["']?\w[\w.-]*=([\w.%-]+)/gi)) if (m[1].length >= 12 && value(m[1])) report('cookie');
  for (const m of text.matchAll(/(?:passw(?:or)?d|secret|api_?key)["']? ?[:=] ?(["']?)([A-Za-z0-9!@#%^&+=/_.~-]+)(.?)/gi)) {
    if (m[2].length >= 8 && m[1] && /^[A-Za-z]+$|^\d+$/.test(m[2]) && !harmlessWord.has(m[2].toLowerCase()) && !facts.isPublic(m[2])) report('password');
    if (m[3] !== '(' && value(m[2]) && (m[1] || !/^[\w$]+(\.[\w$]+)+$/.test(m[2]))) report('password');
  }
  for (const m of text.matchAll(/(?:password|passphrase|пароль)(?: (?:is|was|это|—|-) | ?[:=] ?)([A-Za-z]{8,}|\d{6,})(?=$|[\s"',;])/gi)) {
    if (!harmlessWord.has(m[1].toLowerCase()) && !facts.isPublic(m[1])) report('password');
  }
  for (const m of text.matchAll(/:\/\/[^\s/:@"'`]*:([^\s/@"'`]+)@/g)) if (value(m[1])) report('password in a URL');
  for (let i = text.search(/@|%40/); i >= 0;) {
    const host = /^(?:@|%40)([A-Za-z0-9.-]+)/.exec(text.slice(i, i + 120))?.[1]?.toLowerCase().replace(/[.-]+$/, '');
    if (host && /[\w]$/.test(text.slice(Math.max(0, i - 1), i)) && /\.[a-z]{2,}$/.test(host) && !harmlessHost(host) && !fileEnding.has(host.split('.').at(-1))) report('email');
    const next = text.slice(i + 1).search(/@|%40/); i = next < 0 ? -1 : i + 1 + next;
  }
  if (/(?:account|organi[sz]ation)\w*["']? ?[:=] ?\[?["']?[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text)) report('account or organisation id');
  const low = text.toLowerCase();
  for (const { text: needle, kind, word } of facts.needles) {
    for (let i = low.indexOf(needle); i >= 0; i = low.indexOf(needle, i + 1)) {
      if (!word || (!/\p{L}/u.test(low[i - 1] ?? ' ') && !/\p{L}/u.test(low[i + needle.length] ?? ' '))) { report(kind); break; }
    }
  }
}

/** Text as a person could read it: without escapes, and what base64 holds. */
function* readings(text, depth = 0) {
  yield text;
  if (depth > 4) return;
  let open = text;
  for (let i = 0; i < 5 && open.includes('\\'); i++) {
    const next = open.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/])|([nrt]))/g, (_, hex, mark) => (hex ? String.fromCharCode(parseInt(hex, 16)) : mark ?? '\n'));
    if (next === open) break;
    open = next;
  }
  if (open !== text) yield open;
  if (/%[0-9a-f]{2}/i.test(open)) {
    const bytes = open.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replace(/%/g, ''), 'hex').toString('utf8'));
    if (bytes !== open) yield bytes;
  }
  for (const run of open.match(/(?<![0-9a-z])(?:[0-9a-f]{2}){6,}(?![0-9a-z])/gi) ?? []) {
    const bytes = Buffer.from(run, 'hex');
    if (bytes.every((b) => b === 10 || b === 9 || b >= 32) && !bytes.toString('utf8').includes('\ufffd')) yield* readings(bytes.toString('utf8'), depth + 1);
  }
  const joined = open.replace(/([A-Za-z0-9+/]{40})\n(?=[A-Za-z0-9+/])/g, '$1');
  for (const source of joined === open ? [open] : [open, joined]) {
    for (const run of source.match(/[A-Za-z0-9+/_-]{16,}/g) ?? []) {
      if (run.length < 2000 || !/^(iVBOR|\/9j\/|R0lGOD|UklGR)/.test(run)) {
        const bytes = Buffer.from(run, 'base64'); const head = bytes.subarray(0, 300);
        const bad = head.reduce((n, b) => n + (b < 9 || (b > 13 && b < 32) || b === 127 ? 1 : 0), 0);
        const plain = head.reduce((n, b) => n + (b >= 32 && b < 127 ? 1 : 0), 0);
        const inner = bad === 0 ? bytes.toString('utf8') : '';
        // Text has readable letters almost everywhere; chance bytes do not decode.
        if (inner && (plain > head.length * 0.9 || !inner.slice(0, -2).includes('\ufffd'))) yield* readings(inner, depth + 1);
      }
    }
  }
}

// Only a long unreadable value is a signature; a text under that name is read like any other.
const sealed = (key, value) => key === 'signature' && value.length > 99 && /^[\w+/-]+=*$/.test(value);
function strings(value, use, key = '') {
  if (typeof value === 'string') { if (!sealed(key, value)) use(value); } else if (Array.isArray(value)) for (const v of value) strings(v, use, key);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { use(k); if (typeof v === 'string' && v.length < 200 && !sealed(k, v)) { use(`${k}: "${v}"`); use(v); } else strings(v, use, k); }
}

/** files: [{ name, data }]. Returns [{ file, line, kind }], one entry per kind and line. */
export function checkArchive(files, { literals = [], isPublic = () => false, ownIds = [], foreignIds = [], sayings = [], repoPlace = '' } = {}) {
  const facts = {
    isPublic, ownIds: new Set(ownIds), foreignIds: new Set(foreignIds), sayings: new Set(sayings), repoPlace,
    needles: literals.filter(Boolean).map((l) => (typeof l === 'string' ? { text: l, kind: 'private value', word: false } : l)).map((l) => ({ ...l, text: l.text.toLowerCase() })),
  };
  const found = new Map(); const clean = new Set();
  for (const { name, data } of files) {
    const seen = (line) => (kind) => found.set(`${name}:${line}:${kind}`, { file: name, line, kind });
    const read = (text, line) => {
      if (clean.has(text)) return;
      const before = found.size;
      for (const r of readings(text)) lookFor(r, facts, seen(line));
      if (found.size === before && text.length < 100000) { if (clean.size > 50000) clean.clear(); clean.add(text); }
    };
    read(name, 0);
    const text = data.toString('utf8');
    if (!/\.jsonl?$/.test(name)) { read(text, 0); continue; }
    const rows = name.endsWith('.json') ? [text] : text.split('\n');
    rows.forEach((row, i) => {
      if (!row) return;
      let value;
      try { value = JSON.parse(row); } catch { seen(i + 1)('not valid JSON'); read(row, i + 1); return; }
      strings(value, (s) => read(s, i + 1));
    });
  }
  return [...found.values()];
}

const STANDARD = /^(applications|desktop|documents|downloads|library|movies|music|pictures|public|sites|users|postman|mobile|docker|server|virtual machines.*)$/i;

/**
 * What is private on this computer. Nothing of it is printed or packed, only the number of names of each kind.
 * A source that cannot be read stops the check, unless `allowMissing` names it.
 */
const EXPECTED = ['file or folder of the owner', 'container, image or volume', 'private skill', 'phrase from a description of a private skill', 'session of another project'];
/** Kinds of private names for which the computer gave none: either there are none, or they could not be read. */
export const emptyLookups = (counts) => EXPECTED.filter((kind) => !counts[kind]);

export function machineFacts({ repo, home, user, logDirs, isPublic, ownIds = [], allowMissing = [] }) {
  const missing = [];
  const need = (source, get, otherwise) => { try { return get(); } catch { if (!allowMissing.includes(source)) missing.push(source); return otherwise; } };
  const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000 });
  const maybe = (get, otherwise) => { try { return get(); } catch { return otherwise; } };
  const out = new Map(); const counts = {};
  const add = (kind, values, word = false) => {
    for (const v of values) if (typeof v === 'string' && v.length > 3 && !out.has(v.toLowerCase())) { out.set(v.toLowerCase(), { text: v, kind, word }); counts[kind] = (counts[kind] ?? 0) + 1; }
  };
  const dictionary = new Set(maybe(() => readFileSync('/usr/share/dict/words', 'utf8').toLowerCase().split('\n'), []));
  const own = repo.split('/').at(-1).split('-')[0];
  // A short or everyday word says nothing; neither does a name that this repository uses itself.
  const telling = (values) => [...new Set(values)].filter((n) => n && n.length > 4 && !n.startsWith('.') && !STANDARD.test(n) && !n.startsWith(own) && !/^(ex|exch)-/.test(n) && !repo.includes(n)
    && !/^[\d.:-]+$/.test(n) && !/^[0-9a-f]{64}$/.test(n) && !isPublic(n.toLowerCase()) && !dictionary.has(n.toLowerCase()) && !/^\p{Script=Cyrillic}+$/u.test(n));

  add('user name of the computer', [user]);
  const host = hostname().replace(/\.(local|lan|home)$/, '');
  if (!/^(localhost|mac|macbook.?(pro|air)?)$/i.test(host)) add('name of the computer', [host]);
  const config = need('account', () => JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')), {});
  add('account', [config.oauthAccount?.accountUuid, config.oauthAccount?.organizationUuid, config.oauthAccount?.emailAddress, config.machineID, config.userID]);
  for (const dir of logDirs) {
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
      add('account', new Set([...readFileSync(join(dir, name), 'utf8').matchAll(/"(?:owner)?(?:account|organization)uuid":"([^"]+)"/gi)].map((m) => m[1])));
    }
  }
  const addresses = [['config', '--global', 'user.email'], ['-C', repo, 'config', 'user.email'], ['-C', repo, 'log', '--all', '--format=%ae%n%ce']].map((a) => maybe(() => run('git', ...a), '')).join('\n').split('\n');
  add('email', new Set(addresses.map((a) => a.trim()).filter((a) => a.includes('@') && !a.startsWith('noreply@'))));
  add('file or folder of the owner', telling([...need('home', () => readdirSync(home), []), ...[join(home, 'Documents'), join(home, 'Desktop'), join(home, 'Downloads'), join(home, '.ssh'), dirname(repo)].flatMap((d) => maybe(() => readdirSync(d), []))]), true);
  const docker = need('docker', () => [
    ...run('docker', 'ps', '-a', '--format', '{{.Names}}\t{{.Image}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "org.testcontainers"}}').split('\n').map((l) => l.split('\t')).filter((l) => !l[3]).flat(),
    ...run('docker', 'images', '--format', '{{.Repository}}').split('\n'), ...run('docker', 'volume', 'ls', '-q').split('\n'), ...run('docker', 'network', 'ls', '--format', '{{.Name}}').split('\n'),
  ], []);
  add('container, image or volume', telling(docker), true);
  const settings = need('settings', () => { const t = readFileSync(join(home, '.claude/settings.json'), 'utf8'); JSON.parse(t); return t; }, '');
  const known = /^(CLAUDE|NODE|NPM|PATH|HOME|BASH|GIT|SSH|DOCKER|XDG)_/;
  add('variable of a hook', telling([...new Set(settings.match(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/g) ?? [])].filter((v) => !known.test(v))), true);

  const sayings = new Set(); const skills = [];
  for (const dir of ['skills', 'commands', 'agents'].map((d) => join(home, '.claude', d))) {
    for (const name of maybe(() => readdirSync(dir), [])) {
      skills.push(name.replace(/\.md$/, ''));
      const text = maybe(() => readFileSync(statSync(join(dir, name)).isDirectory() ? join(dir, name, 'SKILL.md') : join(dir, name), 'utf8'), '');
      const about = /^---\n([^]*?)\n---/.exec(text)?.[1] ?? '';
      const list = about.replace(/^\w+:/gm, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      for (let i = 0; i + 6 <= list.length; i++) sayings.add(list.slice(i, i + 6).join(' '));
    }
  }
  add('private skill', telling(skills), true);
  counts['phrase from a description of a private skill'] = sayings.size;

  const foreignIds = new Set(); const mine = repo.replace(/[^a-zA-Z0-9]/g, '-'); const projects = join(home, '.claude/projects');
  for (const project of maybe(() => readdirSync(projects), [])) {
    if (project.startsWith(mine)) continue;
    for (const entry of maybe(() => readdirSync(join(projects, project), { recursive: true }).map(String), [])) {
      for (const m of entry.matchAll(/(?:^|\/)([0-9a-f]{8}-[0-9a-f-]{27})(?=[./]|$)|agent-(a[0-9a-f]{16})/g)) foreignIds.add(m[1] ?? m[2]);
    }
  }
  for (const id of ownIds) foreignIds.delete(id);
  counts['session of another project'] = foreignIds.size;
  if (missing.length) {
    throw new Error(`the second check cannot read: ${missing.join(', ')}. Without it private names would pass unseen. Make it readable, or allow it with --allow-missing ${missing.join(',')}`);
  }
  return { literals: [...out.values()], isPublic, ownIds, foreignIds, sayings, counts, repoPlace: repo.startsWith(`${home}/`) ? repo.slice(home.length + 1) : '' };
}
