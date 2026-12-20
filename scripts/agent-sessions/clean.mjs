// Cleans Claude Code logs: what must not leave the machine becomes a label, the structure and the ids stay.
// What describes the owner's computer is recognised in listing.mjs and goes as a whole.
// check-archive.mjs looks for the same things with patterns of its own. Never let the two share code.

import { KINDS, segments } from './listing.mjs';

const label = (kind, n) => `[УДАЛЕНО: ${kind}${n === undefined ? '' : `, ${n}`}]`;
export const USER_LABEL = '[пользователь]';
const KIND = {
  key: 'закрытый ключ', token: 'токен', auth: 'заголовок Authorization', cookie: 'cookie', password: 'пароль', email: 'email',
  account: 'id учётной записи', link: 'ссылка на сессию', organisation: 'id организации', user: 'имя пользователя компьютера', host: 'имя компьютера',
  path: 'путь вне репозитория', foreign: 'посторонний проект', skills: 'список навыков', connectors: 'список инструментов коннекторов',
  connector: 'инструмент коннектора', instructions: 'инструкции коннекторов', hook: 'команда хука', program: 'посторонняя программа', machine: 'сведения о компьютере', listing: 'результат со сведениями о компьютере', command: 'команда со сведениями о компьютере', session: 'id чужой сессии', image: 'изображение',
};

const Q = '[\\\\"\'`]'; // quotes, also escaped ones
const NL = '(?:\\r?\\n|\\\\+n)'; // a line break, also an escaped one
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const any = (list) => list.filter(Boolean).map(esc).sort((a, b) => b.length - a.length).join('|');

const SESSION_LINK = /(?:https?:(?:\\*\/){2})?(?:(?:www\.)?claude\.ai(?:\\*\/)code(?:\\*\/))?(?:session|cse)_01[A-Za-z0-9]{16,}/g;
const TOKENS = new RegExp(`(?<![A-Za-z0-9_-])(?:${[
  'sk-ant-[\\w-]{16,}', 'sk-(?=[\\w-]*\\d)[\\w-]{20,}', 'gh[opsur]_\\w{30,}', 'github_pat_\\w{20,}', '(?:AKIA|ASIA)[0-9A-Z]{16}',
  'eyJ[\\w-]{8,}\\.[\\w-]{6,}(?:\\.[\\w-]*)?', 'xox[abeprs]-[\\w-]{10,}', 'AIza[\\w-]{35}(?![\\w-])', 'ya29\\.[\\w-]{20,}', 'glpat-[\\w-]{16,}',
  'npm_[A-Za-z0-9]{30,}', 'figd_[\\w-]{20,}', 'hf_[A-Za-z0-9]{30,}', '\\d{8,10}:AA[\\w-]{33}',
].join('|')})`, 'g');
const PRIVATE_KEY = new RegExp(`-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:(?!-----BEGIN)[^]){0,12000}?-----END [A-Z ]*PRIVATE KEY-----|(?:${NL}[A-Za-z0-9+/=]{16,})+)|PRIVATE KEY-----(?:${NL}[A-Za-z0-9+/=]{8,})+`, 'g');
const AUTH = new RegExp(`(authorization${Q}*\\s*[:=]\\s*${Q}*)((?:bearer|basic|token|digest)\\s+)?([\\w.~+/=-]{6,})`, 'gi');
const BEARER = /\b(bearer\s+)([\w.~+/=-]{16,})/gi;
const COOKIE = new RegExp(`((?:set-)?cookie${Q}*\\s*[:=]\\s*${Q}*)([^\\n"'\`\\\\]{4,})`, 'gi');
const COOKIE_ATTRIBUTE = /^(?:path|max-age|expires|domain|samesite|priority|version)$/i;
const COOKIE_JAR = /(\t(?:TRUE|FALSE)\t\d+\t[^\t\n]+\t)([^\s]{8,})/g;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/"'`\\]*:)([^\s@"'`/\\]{3,})(?=@)/gi;
const ASSIGNED = new RegExp(`([\\w-]*(?:password|passwd|secret|token(?!s)|api[_-]?key)[\\w-]*)(${Q}*\\s*[:=]\\s*)(${Q}*)([^\\s"'\`\\\\,;<>(){}\\[\\]]{6,})(\\(?)`, 'gi');
const SECRET_KEY = /^(?:[\w-]*(?:password|passwd|secret|api[_-]?key|(?:access|refresh|auth|session|bearer)[_-]?token)|token|authorization|(?:set-)?cookie)$/i;
const PLAIN_WORD = /^(?:str|text|true|false|null|none|unused|wrong|unknown|missing|string|number|boolean|undefined|required|optional|password|passwd|secret|token|cookie|bearer|session)$/i;
// A password of letters or digits only, next to the word for it.
const SPOKEN = new RegExp(`((?:password|passwd|passphrase|пароль)${Q}*(?:\\s*[:=]\\s*|\\s+(?:is|was|это|—|-)\\s+)${Q}*)([A-Za-z]{8,}|\\d{6,})(?![\\w(.\\[-])`, 'gi');
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ORG_PROSE = new RegExp(`((?:account|organi[sz]ation|\\borg\\b|аккаунт|учётн|организаци)[^\\n]{0,40}?)(?<![0-9a-f-])(${UUID})`, 'gi');
const SESSION = new RegExp(`((?:session|agent|parent)_?(?:uu)?id\\W{1,8})(${UUID}|a[0-9a-f]{16})(?![0-9a-f])`, 'gi');
const EMAIL = /(?<![\w.+-])([\w.+-]+)(?:@|%40)((?:[a-z0-9-]+\.)+[a-z]{2,})(?![\w-])/gi;
const NOT_A_DOMAIN = /\.(?:tgz|gz|zip|[cm]?[jt]sx?|json|md|txt|ya?ml|html|css|png|sql|sh|map|lock)$/i;
const OPEN_ADDRESS = /^(?:noreply@anthropic\.com|git@github\.com|.*@(?:.*\.)?example\.(?:com|org|net)|.*\.(?:test|local|localhost|invalid|example))$/i;
const ACCOUNT_FIELD = new RegExp(`((account|organi[sz]ation|org)(?:[_-]?(?:uu)?id)?${Q}*\\s*[:=]\\s*${Q}*)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})`, 'gi');
const SKILLS = new RegExp(`(The following skills are available[^\\n\\\\]*)(${NL}+- [^]*?)(?=</system-reminder>|${NL}This list is shortened|${NL}Today's date is|${NL}#+ |$)`, 'g');
const SERVED = new RegExp(`(The skills below are served by MCP servers[^\\n\\\\]*)(${NL}+- [^]*?)(?=</system-reminder>|${NL}End of the skills|${NL}This list is shortened|$)`, 'g');
const INSTRUCTIONS = new RegExp(`(# MCP Server Instructions${NL}+The following MCP servers have provided[^\\n\\\\]*)(${NL}+[^]*?)(?=</system-reminder>|${NL}While auto mode|$)`, 'g');
const CONNECTOR_TOOL = /\bmcp__[\w-]+/g;

const PLUGIN = /\b(?!superpowers@)[\w-]+@claude-plugins-official\b/g;
// Rows of lsof, whole or cut down to the program and its address.
const PROGRAM = new RegExp(`(^|${NL})(?!(?:node|api|web|worker|emulator|[\\w-]+-(?:api|db|emulator)|postgres|com\\.docke\\w*|docker\\w*|k6|chrom\\w*|COMMAND)\\s)[\\w.\\\\-]+(?: (?:\\*|localhost|127\\.0\\.0\\.1|\\[[0-9a-f:]+\\]):\\d+| +\\d+ +\\S+ +\\d+u +IPv[46] [^\\n\\\\]*)(?=$|${NL}|")`, 'g');

// Places in the home folder that say nothing about the owner's other work.
const HOME_OK = /^(?:\.(?!claude\/projects\/|claude\/skills|claude\/plugins\/|ssh|aws|kube|config)[\w.-]+|\.claude\/plugins(?:\/cache(?:\/claude-plugins-official(?:\/superpowers.*)?)?)?|Library\/(?:Caches\/ms-playwright|Containers\/com\.docker\.docker)|Library(?:\/Caches|\/Containers|\/Group)?)(?:\/|\.?$)/;

export function createCleaner({
  user, home = `/Users/${user}`, repo, hosts = [], accounts = [], organisations = [], terms = [], isPublic = () => false, usedTools = new Set(), foreignImages = new Set(), machine = null,
}) {
  const files = {}; const memo = new Map(); const images = new Map();
  const slug = (path) => path.replace(/[^a-zA-Z0-9]/g, '-');
  const inRepo = repo.startsWith(`${home}/`) ? repo.slice(home.length + 1) : null;
  const USER = new RegExp(esc(user), 'gi');
  const PATHS = new RegExp(`(${esc(home)}|(?<![\\w.~/])~)/([^\\s"'\`\\\\:;,()<>|\\[\\]{}*?$&#]+)`, 'g');
  const SLUGS = new RegExp(`${esc(slug(home))}-[\\w-]+`, 'g');
  const literal = (list) => (list.filter(Boolean).length ? new RegExp(`(?:${any(list)})`, 'gi') : null);
  const ACCOUNTS = literal(accounts); const ORGS = literal(organisations); const HOSTS = literal(hosts);
  const FOREIGN_TEST = terms.length ? new RegExp(`(?<![A-Za-zА-Яа-я])(?:${any(terms)})`, 'i') : null;
  const FOREIGN = terms.length ? new RegExp(`[\\w./@:-]*(?<![A-Za-zА-Яа-я])(?:${any(terms)})[\\w./@:-]*`, 'gi') : null;

  const insideAllowed = (rel) => {
    const r = rel.replace(/[./]+$/, '');
    if (r === '' || HOME_OK.test(rel)) return true;
    if (inRepo !== null && (inRepo.startsWith(r) || rel === inRepo || rel.startsWith(`${inRepo}/`) || rel.startsWith(`${inRepo}.`))) return true;
    const own = `.claude/projects/${slug(repo)}`;
    return own.startsWith(r) || rel.startsWith(own);
  };
  const isSecret = (value, { quoted, env }) => {
    if (value.length < 6 || isPublic(value) || PLAIN_WORD.test(value) || /^[$%[]|\.\.\.|…|\$\{/.test(value)) return false;
    if (!/^[\x21-\x7e]+$/.test(value)) return false;
    if (quoted) return true;
    if (/[*|]/.test(value)) return false;
    return env || (value.length >= 8 && /\d/.test(value) && /[a-z]/i.test(value) && !/^[\w$]+(?:\.[\w$]+)+$/.test(value));
  };
  const secretKind = (name) => (/pass/i.test(name) ? KIND.password : /cookie/i.test(name) ? KIND.cookie : /authorization/i.test(name) ? KIND.auth : KIND.token);

  function plain(text, add) {
    const mark = (kind, n) => { add(kind); return label(kind, n); };
    const listed = (kind) => (_, head, body) => `${head}\n${mark(kind, (body.match(/(?:^|n|\n)- /g) ?? []).length || undefined)}\n`;
    let s = text;
    s = s.replace(SKILLS, listed(KIND.skills)).replace(SERVED, listed(KIND.skills)).replace(INSTRUCTIONS, (_, head) => `${head}\n${mark(KIND.instructions)}\n`);
    if (machine) {
      const parts = segments(s); let out = ''; let dropped = false;
      for (let i = 0; i < parts.length; i += 2) {
        const gap = i ? parts[i - 1] : '';
        if (machine.taint(parts[i])) {
          // Neighbouring pieces share one label.
          if (!dropped) out += gap + mark(KIND.machine);
          dropped = true;
        } else { out += gap + parts[i]; if (parts[i].trim()) dropped = false; }
      }
      s = out;
    }
    s = s.replace(PROGRAM, (_, start) => start + mark(KIND.program));
    s = s.replace(PRIVATE_KEY, () => mark(KIND.key));
    s = s.replace(SESSION_LINK, () => mark(KIND.link));
    s = s.replace(TOKENS, () => mark(KIND.token));
    s = s.replace(AUTH, (all, head, scheme = '', value) => {
      if (isPublic(value) || PLAIN_WORD.test(value)) return all;
      const strong = scheme ? !/^[a-z]+$/.test(value) || value.length > 12 : value.length >= 12 && /\d/.test(value) && /[a-z]/i.test(value);
      return strong ? `${head}${scheme}${mark(KIND.auth)}` : all;
    });
    s = s.replace(BEARER, (all, head, value) => (!isPublic(value) && /\d/.test(value) && /[a-z]/i.test(value) ? `${head}${mark(KIND.token)}` : all));
    s = s.replace(COOKIE, (all, head, body) => head + body.replace(/([\w.-]+)=([^\s;,]{4,})/g, (pair, name, value) => (
      COOKIE_ATTRIBUTE.test(name) || isPublic(value) || /^[$[{(]/.test(value) ? pair : `${name}=${mark(KIND.cookie)}`)));
    s = s.replace(/\b(sid=)([\w.%-]{12,})/g, (all, head, value) => (isPublic(value) ? all : head + mark(KIND.cookie)));
    s = s.replace(COOKIE_JAR, (all, head, value) => (isPublic(value) ? all : head + mark(KIND.cookie)));
    s = s.replace(URL_PASSWORD, (all, head, value) => (isPublic(value) || /^[$[{%]/.test(value) ? all : head + mark(KIND.password)));
    s = s.replace(ASSIGNED, (all, name, eq, quote, value, call) => {
      const env = /^[A-Z][A-Z0-9_]*$/.test(name) && eq === '=';
      return !call && isSecret(value, { quoted: quote !== '', env }) ? `${name}${eq}${quote}${mark(secretKind(name))}` : all;
    });
    s = s.replace(SPOKEN, (all, head, value) => (isPublic(value) || PLAIN_WORD.test(value) ? all : head + mark(KIND.password)));
    s = s.replace(EMAIL, (all, name, domain) => (OPEN_ADDRESS.test(`${name}@${domain}`) || NOT_A_DOMAIN.test(domain) ? all : mark(KIND.email)));
    s = s.replace(ACCOUNT_FIELD, (_, head, what) => head + mark(/^acc/i.test(what) ? KIND.account : KIND.organisation));
    s = s.replace(ORG_PROSE, (all, head, id) => (machine?.ownIds.has(id) ? all : head + mark(/acc|акк|уч/i.test(head) ? KIND.account : KIND.organisation)));
    if (machine) s = s.replace(SESSION, (all, head, id) => (machine.ownIds.has(id) ? all : head + mark(KIND.session)));
    if (ACCOUNTS) s = s.replace(ACCOUNTS, () => mark(KIND.account));
    if (ORGS) s = s.replace(ORGS, () => mark(KIND.organisation));
    if (HOSTS) s = s.replace(HOSTS, () => mark(KIND.host));
    s = s.replace(PATHS, (all, root, rel) => (insideAllowed(rel) ? all : `${root}/${mark(KIND.path)}`));
    s = s.replace(SLUGS, (all) => (all.startsWith(slug(repo)) || slug(repo).startsWith(all) ? all : `${slug(home)}-${mark(KIND.path)}`));
    if (FOREIGN_TEST?.test(s)) s = s.replace(FOREIGN, () => mark(KIND.foreign));
    s = s.replace(PLUGIN, () => mark(KIND.connector));
    s = s.replace(CONNECTOR_TOOL, (all) => (usedTools.has(all) || !/^mcp__[a-z].*__/i.test(all) ? all : mark(KIND.connector)));
    return s.replace(USER, () => { add(KIND.user); return USER_LABEL; });
  }

  /** The text inside base64, or null when it is not text. */
  function decode(b64) {
    const readable = (buf) => !buf.some((b) => b < 32 && b !== 9 && b !== 10 && b !== 13);
    if (!readable(Buffer.from(b64.slice(0, 12), 'base64'))) return null;
    const buf = Buffer.from(b64, 'base64');
    if (!readable(buf)) return null;
    // A cut piece can end in the middle of a character.
    for (let cut = 0; cut < 4; cut++) {
      try { return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, buf.length - cut)); } catch { /* try a shorter piece */ }
    }
    return null;
  }
  const encode = (text, like) => {
    const std = Buffer.from(text).toString('base64');
    const out = /[-_]/.test(like) ? std.replace(/\+/g, '-').replace(/\//g, '_') : std;
    return like.endsWith('=') || like.length % 4 === 0 ? out : out.replace(/=+$/, '');
  };
  function base64(text, add, depth) {
    const inner = (b64, rebuild) => {
      const open = decode(b64);
      if (open === null) return null;
      const closed = string(open, add, depth + 1);
      return closed === open ? null : rebuild(encode(closed, b64));
    };
    let s = text.replace(/(?:[A-Za-z0-9+/]{40,}(?:\r?\n|\\+n))+[A-Za-z0-9+/]+={0,2}/g, (all) => {
      const gap = /\r?\n|\\+n/.exec(all); const width = gap.index;
      return inner(all.replace(/\r?\n|\\+n/g, ''), (b) => b.replace(new RegExp(`.{${width}}(?=.)`, 'g'), (l) => l + gap[0])) ?? all;
    });
    s = s.replace(/(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{16,}={0,2}/g, (all) => inner(all, (b) => b) ?? all);
    s = s.replace(/(?<![0-9a-zA-Z])(?:[0-9a-fA-F]{2}){8,}(?![0-9a-zA-Z])/g, (all) => {
      const open = decode(Buffer.from(all, 'hex').toString('base64'));
      if (open === null) return all;
      const closed = string(open, add, depth + 1);
      return closed === open ? all : Buffer.from(closed).toString('hex');
    });
    return s.replace(/[\w.~!*()+/:@&=$,;?#-]*(?:%[0-9a-fA-F]{2}[\w.~!*()+/:@&=$,;?#-]*)+/g, (all) => {
      let open;
      try { open = decodeURIComponent(all); } catch { return all; }
      const closed = string(open, add, depth + 1);
      return closed === open ? all : encodeURIComponent(closed);
    });
  }

  function string(text, add, depth = 0) {
    if (text.length < 4 || depth > 8) return text;
    const known = text.length < 50000 ? memo.get(text) : undefined;
    if (known) { for (const [kind, n] of known.found) add(kind, n); return known.out; }
    const found = new Map();
    const note = (kind, n = 1) => found.set(kind, (found.get(kind) ?? 0) + n);
    const out = open(text, note, depth);
    if (text.length < 50000) { if (memo.size > 40000) memo.clear(); memo.set(text, { out, found }); }
    for (const [kind, n] of found) add(kind, n);
    return out;
  }
  const parse = (text) => { try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : undefined; } catch { return undefined; } };
  function json(text, add, depth) {
    if (!/^\s*[[{]/.test(text)) return undefined;
    const value = parse(text);
    if (value === undefined) return undefined;
    let changed = false;
    const next = walk(value, (k, n) => { changed = true; add(k, n); }, { depth: depth + 1 });
    if (!changed) return text;
    const [, before, after] = /^(\s*)[^]*?(\s*)$/.exec(text);
    return before + JSON.stringify(next, null, text.trim().includes('\n') ? 2 : undefined) + after;
  }
  function open(text, add, depth) {
    const whole = json(text, add, depth);
    if (whole !== undefined) return whole;
    let s = text;
    if (/^[[{]["{[]/m.test(s) && s.includes('\n')) s = s.split('\n').map((l) => (/^[[{]["{[]/.test(l) ? json(l, add, depth) ?? l : l)).join('\n');
    s = base64(s, add, depth);
    const direct = new Map(); const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);
    const tally = (m) => (kind) => m.set(kind, (m.get(kind) ?? 0) + 1);
    let out = plain(s, tally(direct)); let best = direct;
    if (/\\u00[2-7][0-9a-f]/i.test(s)) {
      // Letters written as \u0040 hide a value from the patterns; quotes and backslashes must stay escaped.
      const letters = s.replace(/\\+u00([2-7][0-9a-f])/gi, (all, h) => (/22|5c/i.test(h) ? all : String.fromCharCode(parseInt(h, 16))));
      const other = new Map(); const cleaned = plain(letters, tally(other));
      if (sum(other) > sum(direct)) { out = cleaned; best = other; }
    }
    for (const [kind, n] of best) add(kind, n);
    return out;
  }

  const sized = (what, kind, length) => `[УДАЛЕНО: ${what} (${KINDS[kind] ?? kind}), ${length} знаков]`;
  /** A listing goes as a whole; only lines known to be of this project stay. */
  function redact(text, kind, add) {
    const lines = text.split('\n'); const kept = lines.filter((l) => machine.ours(l));
    if (kept.length === lines.filter((l) => l.trim()).length) return text;
    add(KIND.listing);
    return [sized(KIND.listing, kind, text.length), ...kept].join('\n');
  }
  function withheld(value, kind, add, key = '') {
    if (typeof value === 'string') return /(?:Path|Id|type|media_type|base64|data|status)$/.test(key) || !value.trim() ? value : redact(value, kind, add);
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      if (value.length && value.every((v) => typeof v === 'string')) return redact(value.join('\n'), kind, add).split('\n');
      return value.map((v) => withheld(v, kind, add, key));
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withheld(v, kind, add, k)]));
  }

  function image(holder, field, ctx, add) {
    if (ctx.foreign) { add(KIND.image); return label(KIND.image); }
    images.set(holder[field].length + holder[field].slice(-64), true);
    ctx.images?.();
    return holder[field];
  }
  function walk(value, add, ctx, key = '') {
    if (typeof value === 'string') {
      if (key === 'signature' && /^[A-Za-z0-9+/_-]{80,}={0,2}$/.test(value)) return value;
      if (machine && key === 'command') {
        const kind = machine.withhold(value);
        if (kind) { add(KIND.command); return sized(KIND.command, kind, value.length); }
      }
      if (machine && /^(?:session|agent|parent)_?(?:uu)?id$/i.test(key) && ctx.depth > 0 && new RegExp(`^(?:${UUID}|a[0-9a-f]{16})$`).test(value) && !machine.ownIds.has(value)) { add(KIND.session); return label(KIND.session); }
      if (SECRET_KEY.test(key) && isSecret(value, { quoted: true })) { add(secretKind(key)); return label(secretKind(key)); }
      return string(value, add, ctx.depth);
    }
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => walk(v, add, ctx, key));
    if (value.type === 'attachment' && value.attachment) return object(attachment(value, add), add, ctx);
    return object(value, add, ctx);
  }
  function object(value, add, ctx) {
    let inner = ctx;
    if (value.type === 'tool_result' && value.tool_use_id) {
      inner = { ...ctx, foreign: foreignImages.has(value.tool_use_id) };
      const found = machine?.listings.get(value.tool_use_id);
      if (found) value = { ...value, content: withheld(value.content, found.kind, add) };
    }
    const picture = /^image\//.test(value.media_type ?? value.type ?? '');
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      let name = string(k, add, ctx.depth);
      while (Object.hasOwn(out, name)) name += ' ';
      if (picture && (k === 'data' || k === 'base64') && typeof v === 'string') out[name] = image(value, k, inner, add);
      else if (k === 'tools' && Array.isArray(v) && v.some((t) => t?.name)) out[name] = tools(v, add, inner);
      else out[name] = walk(v, add, inner, k);
    }
    return out;
  }
  const tools = (list, add, ctx) => list.map((t) => {
    if (!/^mcp__/.test(t?.name ?? '') || usedTools.has(t.name)) return walk(t, add, ctx);
    add(KIND.connector);
    return { name: label(KIND.connector) };
  });

  const LISTS = {
    skill_listing: [KIND.skills, 'names'], deferred_tools_delta: [KIND.connectors, 'addedNames'], mcp_instructions_delta: [KIND.instructions, 'addedNames'],
  };
  function attachment(row, add) {
    const a = row.attachment; const list = LISTS[a?.type];
    if (a?.type === 'hook_success' && a.command) { add(KIND.hook); return { ...row, attachment: { ...a, command: label(KIND.hook) } }; }
    if (!list) return row;
    const [kind, names] = list; const mark = label(kind, a[names]?.length ?? 0);
    add(kind);
    const short = {};
    for (const [k, v] of Object.entries(a)) {
      short[k] = k === 'type' || !['string', 'object'].includes(typeof v) || v === null ? v : Array.isArray(v) ? (v.length ? [mark] : v) : mark;
    }
    return { ...row, attachment: short, ...(row.rendered ? { rendered: row.rendered.map((r) => ({ ...r, content: mark })) } : {}) };
  }

  const counter = (file) => (kind, n = 1) => { files[file] ??= {}; files[file][kind] = (files[file][kind] ?? 0) + n; };
  return {
    /** One line of a log. A line that needs no cleaning comes back as it was. */
    line(text, file) {
      const row = parse(text);
      if (row === undefined) return this.text(text, file);
      let changed = false; const count = counter(file);
      const add = (kind, n) => { changed = true; count(kind, n); };
      const results = Array.isArray(row.message?.content) ? row.message.content.filter((b) => b?.type === 'tool_result') : [];
      const ctx = { depth: 0, foreign: results.some((b) => foreignImages.has(b.tool_use_id)), images: () => { ctx.seen = (ctx.seen ?? 0) + 1; } };
      const found = machine && results.map((b) => machine.listings.get(b.tool_use_id)).find(Boolean);
      const next = walk(found && row.toolUseResult ? { ...row, toolUseResult: withheld(row.toolUseResult, found.kind, () => {}) } : row, add, ctx);
      if (ctx.seen) { files[file] ??= {}; files[file]['изображения проекта, оставлены'] = (files[file]['изображения проекта, оставлены'] ?? 0) + ctx.seen; }
      return changed ? JSON.stringify(next) : text;
    },
    text: (text, file) => string(text, counter(file)),
    /** The output of a tool in a file of its own. */
    output(text, file, name) {
      const kind = machine?.files.get(name)?.kind ?? machine?.looks(text);
      return this.text(kind ? redact(text, kind, counter(file)) : text, file);
    },
    value: (value, file) => walk(value, counter(file), { depth: 0 }),
    counts: () => files,
    distinctImages: () => images.size,
  };
}
