// Recognises what describes the owner's computer instead of this project: listings of files, programs,
// containers, skills, settings and logs, the commands that search for them, and later quotations.
// The rule is the reverse of a list of secrets: such a result goes as a whole, only lines known to be ours stay.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const KINDS = {
  containers: 'контейнеры и образы', programs: 'программы и порты', files: 'файлы владельца', settings: 'настройки и навыки', logs: 'журналы и архив сессий',
};
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const blocks = (row) => (Array.isArray(row?.message?.content) ? row.message.content : []);
const BREAK = /(\r?\n|\\+n|(?<=[.!?;])\s+)/;
export const segments = (text) => text.split(BREAK);

// ---- commands

const SAFE_HOME = /^\/(?:\.nvm|\.npm(?:\/|$)|\.docker|Library\/Caches\/ms-playwright|Library\/Containers\/com\.docker\.docker|\.claude\/plugins\/cache\/claude-plugins-official\/superpowers)/;
const LOGS = /\.claude\/projects|CLAUDE_CONFIG_DIR|agent-sessions\.tar|trial\.tgz|private-terms|(?<!scripts)\/agent-sessions(?![\w.-])|(?<![\w/])agent-sessions\/(?:logs|work|README|subagents|cleaning|usage|trailers|registry)|\btar\s+-?[a-z]*[xt][a-z]*\b[^\n]*sessions/;
const SETTINGS = /\.claude\/(?:settings|skills|commands|agents|plugins(?!\/cache\/claude-plugins-official\/superpowers))|\.claude\.json|\bclaude\s+(?:mcp|plugins?|config|doctor)\b|\bgit\s+config\s+(?:[^\n;|&]*\s)?(?:--global|--system|--list|-l)\b|\.gitconfig|\bdefaults\s+read\b|(?:^|[;&|(\n])\s*(?:env|printenv|export\s+-p|set)\s*(?:$|[;&|)\n])/;
const HOME_IN_SCRIPT = /homedir\(\)|process\.env\.HOME|expanduser|Path\.home/;
const CONTAINERS = /\bdocker\s+(?:ps|stats|images|info|events|inspect|context|image\s+(?:ls|list|prune|inspect)|volume\s+(?:ls|list|prune|inspect)|network\s+(?:ls|list|inspect)|container\s+(?:ls|list|prune|inspect)|system\s+(?:df|info)|compose\s+ls)\b/;
const PROGRAMS = /(?:^|[;&|(\n"'`]|\bdo\b|\bthen\b)\s*(?:ps\s+-?[a-zA-Z]*[aAexX][a-zA-Z]*\b|pgrep\b|lsof\b|netstat\b|top\s+-l|launchctl\b|system_profiler\b|osascript\b|mdfind\b|brew\s+(?:list|ls|services)\b|npm\s+(?:ls|list)\s+[^\n;|&]*(?:-g|--global)\b|(?:scutil|ifconfig|networksetup|hostname)\b(?!\s*[:=,)]))|\/Applications\b/;
const LIST_VERB = /\b(?:ls|find|du|tree|stat|cat|head|tail|grep|rg|file|readdirSync|listdir)\b/;

/** What a command lists: { kind, hunt }, or null. `hunt` means that the command itself can quote what it looks for. */
export function classify(command, { home, repo }) {
  if (LOGS.test(command)) return { kind: 'logs', hunt: true };
  if (SETTINGS.test(command)) return { kind: 'settings', hunt: true };
  if (HOME_IN_SCRIPT.test(command)) return { kind: 'files', hunt: true };
  const places = new RegExp(`(?:${esc(home)}|(?<![\\w.~/])~|\\$HOME|\\$\\{HOME\\})(/[^\\s;|&"'()<>]*)?`, 'g');
  for (const line of command.split(/\n|;|&&|\|\|/)) {
    if (!LIST_VERB.test(line)) continue;
    for (const m of line.matchAll(places)) {
      const rest = m[1] ?? ''; const full = home + rest;
      if (full !== repo && !full.startsWith(`${repo}/`) && !SAFE_HOME.test(rest)) return { kind: 'files', hunt: true };
    }
  }
  if (CONTAINERS.test(command)) return { kind: 'containers', hunt: false };
  if (PROGRAMS.test(command)) return { kind: 'programs', hunt: false };
  return null;
}

/** Files that a command fills with a listing, and scripts that make one. */
function products(command, where) {
  const out = []; let rest = command;
  const name = (path) => basename(path.replace(/["']/g, ''));
  for (const m of command.matchAll(/>\s*(\S+)\s*<<-?\s*['"]?(\w+)['"]?[^\n]*\n([^]*?)\n\2(?=\n|$)/g)) {
    const found = classify(m[3], where);
    if (found) out.push([name(m[1]), { ...found, hunt: true }]);
    rest = rest.replace(m[0], '');
  }
  for (const line of rest.split('\n')) {
    const found = classify(line, where);
    if (found) for (const m of line.matchAll(/(?<![0-9&])>{1,2}\s*([^\s;|&<>()]+)/g)) out.push([name(m[1]), found]);
  }
  if (LOGS.test(command)) for (const m of command.matchAll(/\btar\b[^\n;|&]*-C\s*([^\s;|&]+)/g)) out.push([name(m[1]), { kind: 'logs', hunt: true }]);
  return out.filter(([n]) => n.length > 3 && n !== 'null' && !/[$`]/.test(n));
}

// ---- names from the machine

export function ownerNames({ home, repo }) {
  const names = new Set(); const ids = new Set(); const prefixes = new Set();
  const list = (dir) => { try { return readdirSync(dir); } catch { return []; } };
  const docker = (...args) => { try { return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }).split(/\s+/); } catch { return []; } };
  for (const dir of [home, join(home, 'Documents'), join(home, 'Desktop'), join(home, 'Downloads'), dirname(repo), join(home, '.claude/skills'), join(home, '.claude/commands'), join(home, '.claude/agents')]) {
    for (const n of list(dir)) if (!n.startsWith('.')) names.add(n.replace(/\.md$/, ''));
  }
  for (const n of list(join(home, '.ssh'))) names.add(n);
  for (const n of [
    ...docker('ps', '-a', '--format', '{{.Names}} {{.Image}} {{.Label "com.docker.compose.project"}}'), ...docker('images', '--format', '{{.Repository}}'),
    ...docker('volume', 'ls', '--format', '{{.Name}}'), ...docker('network', 'ls', '--format', '{{.Name}}'),
  ]) if (!/^[0-9a-f]{64}$|^<none>$/.test(n)) names.add(n);
  const own = repo.replace(/[^a-zA-Z0-9]/g, '-');
  for (const project of list(join(home, '.claude/projects'))) {
    if (project === own || project.startsWith(`${own}--claude-worktrees-`)) continue;
    for (const f of list(join(home, '.claude/projects', project))) {
      const id = /^([0-9a-f-]{36})/.exec(f)?.[1];
      if (!id) continue;
      ids.add(id);
      for (const a of list(join(home, '.claude/projects', project, f, 'subagents'))) { const m = /^agent-([0-9a-f]+)/.exec(a); if (m) ids.add(m[1]); }
    }
  }
  for (const f of ['settings.json', 'settings.local.json']) {
    try { for (const p of variablePrefixes(readFileSync(join(home, '.claude', f), 'utf8'))) prefixes.add(p); } catch { /* no such file */ }
  }
  return { names: [...names], ids: [...ids], prefixes: [...prefixes] };
}
const COMMON_PREFIX = /^(?:BASH|LC|XDG|NODE|NPM|CLAUDE|PATH|USER|HOME|GIT|SSH|TERM|SHELL|APP|DB|POSTGRES|PG|EMULATOR|DEMO|CHAOS|LOAD|PLAYWRIGHT|VITEST|COMPOSE|DOCKER|DATABASE)$/;
const variablePrefixes = (text) => new Set([...text.matchAll(/\b([A-Z][A-Z0-9]{2,})_[A-Z][A-Z0-9_]*\b/g)].map((m) => m[1]).filter((p) => !COMMON_PREFIX.test(p)));

// ---- everything together

const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
function* shingles(list) {
  for (let i = 0; i < list.length; i++) {
    if (i + 4 <= list.length && /\p{Script=Cyrillic}/u.test(list[i] + list[i + 3])) yield list.slice(i, i + 4).join(' ');
    if (i + 5 <= list.length) yield list.slice(i, i + 5).join(' ');
  }
}
const STATUS = /\b(?:Up (?:about |less than )?(?:an? |\d+ )(?:second|minute|hour|day|week|month)s?|Exited \(\d+\)(?: \d+| about))/;
const OURS = /^[\s"'`|*-]*(?:Container |Volume |Network |Image )?(?:exchange|exch?-task)[\w.-]*/i;
const HEADER = /CONTAINER ID +IMAGE|REPOSITORY +TAG|DRIVER +VOLUME NAME|NETWORK ID +NAME|\bPID +PPID\b|USER +PID +%CPU|COMMAND +PID +USER/;
const LOG_COPY = /\\*"(?:parentUuid|sessionId)\\*":\\*"[0-9a-f]{8}-[0-9a-f-]{27}\\*"/;
const HOOK_TEXT = /\$\{OSTYPE-|\[ -z \\*"\$\{\w+-\}/;
const PROGRAM_PATH = /\/Applications\/|\/System\/Library\/|\/usr\/libexec\/|\/Library\/(?:Application Support|LaunchAgents|LaunchDaemons|PrivilegedHelperTools)/;
const SUMMARY = /^(?:Test Files|Tests|Duration|Checked \d+ files|ℹ (?:pass|fail)|exit \d+)\b/;

/**
 * sources: [{ name, kind, data }]. Reads all logs once and returns what the cleaner has to ask:
 * which calls and files are listings, whether a piece of text speaks of the computer, whether a line is ours.
 */
export function learn({ sources, home, repo, terms = [], machine = { names: [], ids: [], prefixes: [] }, isPublic = () => false, publicText = '', dictionary = new Set(), ownIds = new Set() }) {
  const where = { home, repo };
  const rows = sources.filter((s) => s.kind === 'log').flatMap((s) => s.data.toString('utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } }));

  // Names: a word of the dictionary or of this repository says nothing about the owner.
  const telling = (n) => n.length > 3 && !/^[\d.:-]+$/.test(n) && !isPublic(n) && !/^(?:exchange|exch?-|testcontainers)/i.test(n)
    && !(/^\p{L}+$/u.test(n) && (dictionary.has(n.toLowerCase()) || /^\p{Script=Cyrillic}+$/u.test(n) || n.length < 5));
  const names = new Set([...terms, ...machine.names.filter(telling)].map((n) => n.toLowerCase()));
  const prefixes = new Set(machine.prefixes);
  const phrases = new Set();
  for (const row of rows) {
    const a = row.attachment;
    if (a?.type === 'hook_success' && typeof a.command === 'string') for (const p of variablePrefixes(a.command)) prefixes.add(p);
    if (a?.type === 'skill_listing') {
      for (const n of a.names ?? []) if (typeof n === 'string' && /[-:]/.test(n) && telling(n) && !/^superpowers:/.test(n)) names.add(n.toLowerCase());
      for (const text of [a.content, a.contentWithoutServedSkills]) if (typeof text === 'string') for (const line of text.split('\n')) for (const s of shingles(words(line))) phrases.add(s);
    }
  }
  const common = new Set();
  for (const line of publicText.split('\n')) for (const s of shingles(words(line))) if (phrases.has(s)) common.add(s);
  for (const s of common) phrases.delete(s);
  // Containers and programs that are gone by now are known from the listings only.
  const heard = (text) => {
    for (const line of text.split('\n')) {
      const t = line.trim(); const first = /^[A-Za-z][\w.-]{3,}(?=\s)/.exec(t)?.[0];
      if (first && STATUS.test(t) && !OURS.test(t) && /[-_]/.test(first) && telling(first)) names.add(first.toLowerCase());
    }
  };
  for (const row of rows) for (const b of blocks(row)) if (b.type === 'tool_result' && typeof b.content === 'string' && b.content.length < 200000) heard(b.content);

  const list = [...names].sort((a, b) => b.length - a.length);
  const NAMES = list.length ? new RegExp(`(?<![A-Za-zА-Яа-яЁё])(?:${list.map(esc).join('|')})(?![A-Za-zА-Яа-яЁё])`, 'i') : null;
  const STEMS = terms.length ? new RegExp(`(?<![A-Za-zА-Яа-яЁё])(?:${terms.map(esc).join('|')})`, 'i') : null;
  const PREFIX = prefixes.size ? new RegExp(`\\b(?:${[...prefixes].map(esc).join('|')})_[A-Z]`) : null;
  const foreign = new Set(machine.ids.filter((i) => !ownIds.has(i)));
  const about = (text) => {
    if (text.length < 4) return false;
    if (STEMS?.test(text) || NAMES?.test(text) || PREFIX?.test(text) || HOOK_TEXT.test(text) || PROGRAM_PATH.test(text)) return true;
    if (STATUS.test(text) && !OURS.test(text) && /^\s*[\w./:-]+\s/.test(text) && /[-_:/]/.test(text.trim().split(/\s/)[0])) return true;
    if (foreign.size) for (const m of text.matchAll(/(?<![0-9a-f-])(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|a[0-9a-f]{16})(?![0-9a-f])/g)) if (foreign.has(m[0])) return true;
    if (phrases.size) for (const s of shingles(words(text))) if (phrases.has(s)) return true;
    return false;
  };
  const cache = new Map();
  const taint = (text) => {
    let known = cache.get(text);
    if (known === undefined) { known = about(text); if (cache.size > 200000) cache.clear(); cache.set(text, known); }
    return known;
  };

  const publicLines = new Set(publicText.split('\n').map((l) => l.replace(/^[+\- ]/, '').trim()).filter((l) => l.length > 7));
  const ours = (line) => {
    const t = line.trim();
    if (t.length < 3 || taint(line)) return false;
    if (publicLines.has(t) || publicLines.has(t.replace(/^(?:[+-]|\d+[:\t-])\s*/, '')) || SUMMARY.test(t)) return true;
    const commit = /^[0-9a-f]{7,40} (.+)$/.exec(t);
    return commit ? publicLines.has(commit[1]) : OURS.test(t) && t.length < 300 && !LOG_COPY.test(t);
  };
  /** A listing by its content, whatever command made it. */
  const looks = (text) => {
    if (LOG_COPY.test(text)) return 'logs';
    if (text.includes('The following skills are available')) return 'settings';
    const lines = text.split(/\r?\n|\\+n/); let hits = 0; let header = false;
    for (const l of lines) {
      if (HEADER.test(l)) header = true;
      if (taint(l) && (hits += 1) > 2) break;
    }
    if (header) return 'containers';
    return hits > 2 || (hits > 0 && hits * 3 >= lines.length) ? 'files' : null;
  };

  // Calls: by the command, by a script or file that an earlier listing made, by the content of the result.
  const listings = new Map(); const files = new Map(); const uses = new Map();
  const hunts = (command) => {
    const own = classify(command, where);
    if (own?.hunt) return own;
    for (const m of command.matchAll(/[\w.-]+\.\w{1,6}|[\w-]{5,}/g)) if (files.has(m[0])) return files.get(m[0]);
    return own;
  };
  const texts = (b) => (typeof b.content === 'string' ? [b.content] : (b.content ?? []).map((c) => c.text ?? ''));
  for (const row of rows) for (const b of blocks(row)) if (b.type === 'tool_use') uses.set(b.id, b);
  for (const b of uses.values()) if (typeof b.input?.command === 'string') for (const [name, found] of products(b.input.command, where)) if (!isPublic(name)) files.set(name, found);
  const saved = (row, b) => {
    const r = row.toolUseResult ?? {}; const out = [];
    for (const path of [r.persistedOutputPath, r.backgroundOutputPath, r.outputFile]) if (typeof path === 'string') out.push(basename(path));
    if (r.backgroundTaskId) out.push(`${r.backgroundTaskId}.output`);
    for (const t of texts(b)) for (const m of t.slice(0, 2000).matchAll(/(?:saved to|written to): \S*\/([\w-]+\.(?:txt|json|output))/g)) out.push(m[1]);
    return out;
  };
  // Whoever works on the logs or the archive sees everything in them, so there nothing is taken for harmless.
  const guarded = new Set();
  for (const s of sources.filter((x) => x.kind === 'log')) {
    const own = s.data.toString('utf8').split('\n').flatMap((l) => { try { return l ? blocks(JSON.parse(l)).filter((b) => b.type === 'tool_use') : []; } catch { return []; } });
    const commands = own.filter((b) => typeof b.input?.command === 'string');
    const reading = commands.filter((b) => hunts(b.input.command)?.kind === 'logs').length;
    if (reading < 10 || reading * 4 < commands.length) continue;
    for (const b of own) listings.set(b.id, { kind: 'logs', hunt: true });
    for (const b of commands) if (!/^\s*(?:cd [^;&|]+[;&|]+\s*)?(?:git|npm|node --test|npx)\b[^\n]*$/.test(b.input.command)) guarded.add(b.input.command);
  }
  for (let round = 0; round < 3; round++) {
    for (const row of rows) {
      for (const b of blocks(row)) {
        if (b.type !== 'tool_result') continue;
        const use = uses.get(b.tool_use_id); const path = use?.input?.file_path;
        let found = listings.get(b.tool_use_id) ?? null;
        if (!found && typeof use?.input?.command === 'string') found = hunts(use.input.command);
        if (!found && typeof path === 'string') {
          if (files.has(basename(path))) found = files.get(basename(path));
          else if (path.startsWith(`${home}/`) && !path.startsWith(`${repo}/`) && !SAFE_HOME.test(path.slice(home.length))) found = path.includes('/.claude/projects/') ? { kind: 'logs', hunt: false } : { kind: 'files', hunt: false };
        }
        if (!found) { const kind = texts(b).map(looks).find(Boolean); if (kind) found = { kind, hunt: false }; }
        if (!found) continue;
        listings.set(b.tool_use_id, found);
        for (const f of saved(row, b)) files.set(f, found);
      }
    }
  }
  return {
    listings, files, taint, ours, looks, ownIds,
    /** A command is withheld when it searches the computer or quotes something of it. */
    withhold: (command) => { const c = hunts(command); return (c?.hunt ? c.kind : null) ?? (guarded.has(command) ? 'logs' : null) ?? (segments(command).some(taint) ? 'files' : null); },
    guarded: guarded.size, sizes: { names: names.size, phrases: phrases.size, foreign_ids: foreign.size },
  };
}
