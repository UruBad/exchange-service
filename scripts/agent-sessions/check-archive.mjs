// The second check: reads a finished archive and reports what must not be in it, by kind and place, never by value.
// It shares neither code nor patterns with clean.mjs, and it learns the private names from the machine itself.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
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
  ['xoxb-', 15], ['xoxp-', 15], ['xoxa-', 15], ['xoxs-', 15], ['glpat-', 20], ['npm_', 34], ['figd_', 24], ['hf_', 32], ['ya29.', 24],
];
const mixed = (s) => /[0-9]/.test(s) && /[A-Za-z]/.test(s);
const harmlessHost = (h) => h === 'anthropic.com' || h === 'github.com' || /(^|\.)example\.(com|org|net)$/.test(h) || /\.(test|local|localhost|invalid|example)$/.test(h);
const fileEnding = new Set('tgz gz zip js mjs cjs ts mts cts tsx jsx json md txt yaml yml html css png sql sh map lock'.split(' '));

function lookFor(text, facts, report) {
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
    if (m[3] !== '(' && value(m[2]) && (m[1] || !/^[\w$]+(\.[\w$]+)+$/.test(m[2]))) report('password');
  }
  for (const m of text.matchAll(/:\/\/[^\s/:@"'`]*:([^\s/@"'`]+)@/g)) if (value(m[1])) report('password in a URL');
  for (let i = text.search(/@|%40/); i >= 0;) {
    const host = /^(?:@|%40)([A-Za-z0-9.-]+)/.exec(text.slice(i, i + 120))?.[1]?.toLowerCase().replace(/[.-]+$/, '');
    if (host && /[\w]$/.test(text.slice(Math.max(0, i - 1), i)) && /\.[a-z]{2,}$/.test(host) && !harmlessHost(host) && !fileEnding.has(host.split('.').at(-1))) report('email');
    const next = text.slice(i + 1).search(/@|%40/); i = next < 0 ? -1 : i + 1 + next;
  }
  if (/(?:account|organi[sz]ation)\w*["']? ?[:=] ?\[?["']?[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text)) report('account or organisation id');
  if (text.includes(':')) {
    const programs = text.split('\n').map((l) => /^([\w.\\-]+) (?:[^\s/]+:\d+|.* \(LISTEN\))$/.exec(l.trim())?.[1]).filter(Boolean);
    // One such line can be anything, a list of them is a list of running programs.
    if (programs.length > 2 && programs.some((p) => !/^(node|postgres|docker|com\.docke|k6|chrom|COMMAND|tcp|GET|POST)/i.test(p))) report('another program');
  }
  const low = text.toLowerCase();
  for (const { text: needle, kind, word } of facts.needles) {
    for (let i = low.indexOf(needle); i >= 0; i = low.indexOf(needle, i + 1)) {
      if (!word || (!/[\p{L}\p{N}]/u.test(low[i - 1] ?? ' ') && !/[\p{L}\p{N}]/u.test(low[i + needle.length] ?? ' '))) { report(kind); break; }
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

function strings(value, use, key = '') {
  if (typeof value === 'string') { if (key !== 'signature') use(value); } else if (Array.isArray(value)) for (const v of value) strings(v, use, key);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { use(k); if (typeof v === 'string' && v.length < 200 && k !== 'signature') use(`${k}: "${v}"`); else strings(v, use, k); }
}

/** files: [{ name, data }]. Returns [{ file, line, kind }], one entry per kind and line. */
export function checkArchive(files, { literals = [], isPublic = () => false } = {}) {
  const facts = {
    isPublic,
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

/** Private names and ids of this machine: the user, the accounts, other projects. Nothing of it is printed or packed. */
export function machineFacts({ repo, home, user, logDirs, isPublic }) {
  const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }); } catch { return ''; } };
  const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
  const folders = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith('.')).map((d) => d.name) : []);
  const out = new Map();
  const add = (kind, values, word = false) => { for (const v of values) if (v && v.length > 3) out.set(`${kind}:${v}`, { text: v, kind, word }); };
  add('user name of the computer', [user]);
  const host = hostname().replace(/\.(local|lan|home)$/, '');
  if (!/^(localhost|mac|macbook.?(pro|air)?)$/i.test(host)) add('name of the computer', [host]);
  let account = {};
  try { const c = JSON.parse(read(join(home, '.claude.json'))); account = { ...c.oauthAccount, machineID: c.machineID, userID: c.userID }; } catch { /* no such file */ }
  add('account', [account.accountUuid, account.organizationUuid, account.emailAddress, account.machineID, account.userID]);
  for (const dir of logDirs) {
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
      add('account', new Set([...read(join(dir, name)).matchAll(/"(?:owner)?(?:account|organization)uuid":"([^"]+)"/gi)].map((m) => m[1])));
    }
  }
  const addresses = [run('git', ['config', '--global', 'user.email']), run('git', ['-C', repo, 'config', 'user.email']), run('git', ['-C', repo, 'log', '--all', '--format=%ae%n%ce'])].join('\n').split('\n');
  add('email', new Set(addresses.map((a) => a.trim()).filter((a) => a.includes('@') && !a.startsWith('noreply@'))));
  const own = repo.split('/').at(-1).split('-')[0];
  const names = new Set();
  for (const line of run('docker', ['ps', '-a', '--format', '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "org.testcontainers"}}']).split('\n')) {
    const [container, project, test] = line.split('\t');
    if (!test) { names.add(container); names.add(project); }
  }
  for (const dir of [home, join(home, 'Documents'), dirname(repo), join(home, '.claude/skills')]) for (const n of folders(dir)) if (!STANDARD.test(n)) names.add(n);
  // A short or everyday word says nothing; neither does a name that this repository uses itself.
  add('another project', [...names].filter((n) => n && n.length > 4 && !n.startsWith(own) && !repo.includes(n) && !isPublic(n.toLowerCase()) && (/[\d_-]/.test(n) || n.length > 5 || /^z/.test(n)) && !/^\p{Script=Cyrillic}+$/u.test(n)), true);
  return { literals: [...out.values()], isPublic };
}
