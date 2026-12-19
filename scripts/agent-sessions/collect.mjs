#!/usr/bin/env node
// Builds a machine-readable registry of the Claude Code sessions of this project.
// Reads the logs only; anything the logs do not contain is null plus a reason in `unavailable`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const LAUNCH_TOOLS = new Set(['Agent', 'Task']);
const USAGE_FIELDS = {
  input: 'input_tokens', output: 'output_tokens',
  cache_creation: 'cache_creation_input_tokens', cache_read: 'cache_read_input_tokens',
};
const emptyTokens = () => ({ input: 0, output: 0, cache_creation: 0, cache_read: 0 });
const blocks = (row) => (Array.isArray(row.message?.content) ? row.message.content : []);

export function localIso(utc) {
  const d = new Date(utc);
  const offset = -d.getTimezoneOffset();
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  const shifted = new Date(d.getTime() + offset * 60000).toISOString().slice(0, -1);
  return `${shifted}${offset < 0 ? '-' : '+'}${pad(offset / 60)}:${pad(offset % 60)}`;
}

function readLog(file) {
  const log = {
    file, unparsed: 0, first: null, last: null, title: null, turnMs: null, apiErrors: 0,
    active: 0, interruptions: [],
    versions: new Set(), models: new Set(), usage: new Map(), tools: new Map(), results: new Map(), notified: new Map(),
  };
  let seen = null; let idle = false; let asked = null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { log.unparsed += 1; continue; }
    // A subagent log repeats queued commands of its parent with their old time.
    const copied = row.isSidechain === true && row.attachment?.type === 'queued_command';
    if (row.timestamp && !copied) {
      const t = Date.parse(row.timestamp);
      if (seen !== null && t > seen && !idle && asked === null) log.active += t - seen;
      // After a compaction old rows are written again; they say nothing about the present state.
      const current = seen === null || t >= seen - 60000;
      seen = Math.max(seen ?? t, t);
      const prompt = row.type === 'user' && !blocks(row).some((b) => b.type === 'tool_result');
      const answer = row.type === 'assistant' && !row.isApiErrorMessage;
      // A prompt counts from its time on, but only if an answer follows: a blocked session is not at work.
      if (current && prompt) asked = t;
      if (current && answer) {
        const open = log.interruptions.at(-1);
        if (open && !open.resumed_at_utc) open.resumed_at_utc = new Date(asked ?? t).toISOString();
      }
      if (current && row.type === 'assistant') {
        if (asked !== null) log.active += seen - asked;
        asked = null;
        idle = !answer || row.message?.stop_reason === 'end_turn' || blocks(row).some((b) => b.name === 'SubagentHandback');
        if (!answer) {
          log.interruptions.push({ at_utc: row.timestamp, error: row.error ?? null, http_status: row.apiErrorStatus ?? null, message: blocks(row).map((b) => b.text ?? '').join(' ').trim() || null, resumed_at_utc: null });
        }
      }
      if (!log.first || row.timestamp < log.first) log.first = row.timestamp;
      if (!log.last || row.timestamp > log.last) log.last = row.timestamp;
    }
    if (row.version) log.versions.add(row.version);
    if (row.type === 'ai-title' && row.aiTitle) log.title = row.aiTitle;
    if (row.type === 'queue-operation' && typeof row.content === 'string') {
      const m = /^<task-notification>\s*<task-id>([^<]+)<\/task-id>[\s\S]*?<status>([^<]+)<\/status>/.exec(row.content);
      if (m) log.notified.set(m[1], { status: m[2], at: row.timestamp });
    }
    if (row.type === 'system' && row.subtype === 'turn_duration') log.turnMs = (log.turnMs ?? 0) + (row.durationMs ?? 0);
    if (row.type === 'assistant') {
      // '<synthetic>' rows are written by the client (e.g. API errors), not by a model.
      if (row.isApiErrorMessage) log.apiErrors += 1;
      const model = row.message?.model;
      if (model && model !== '<synthetic>') {
        log.models.add(model);
        // One API message spans several rows with the same usage; the last row wins.
        if (row.message.usage) log.usage.set(`${row.message.id}|${row.requestId ?? ''}`, row.message.usage);
      }
      for (const b of blocks(row)) if (b.type === 'tool_use') log.tools.set(b.id, b.name);
    }
    if (row.type === 'user') {
      for (const b of blocks(row)) {
        if (b.type === 'tool_result') log.results.set(b.tool_use_id, { failed: b.is_error === true, info: row.toolUseResult });
      }
    }
  }
  return log;
}

function sumUsage(usages) {
  const total = emptyTokens();
  for (const u of usages) for (const [k, field] of Object.entries(USAGE_FIELDS)) total[k] += u[field] ?? 0;
  return total;
}

function describe(log, base) {
  const unavailable = { cost: 'not recorded in Claude Code logs' };
  const orNull = (field, value, reason) => {
    if (value === null || value === undefined) { unavailable[field] = reason; return null; }
    return value;
  };
  const list = (set) => (set.size ? [...set] : null);
  const byName = {};
  for (const name of log.tools.values()) byName[name] = (byName[name] ?? 0) + 1;
  const failed = [...log.tools.keys()].filter((id) => log.results.get(id)?.failed).length;
  const noTime = 'no timestamped events in the log';
  return {
    ...base,
    tool: 'Claude Code',
    versions: orNull('versions', list(log.versions), 'no event carries a version'),
    models: orNull('models', list(log.models), 'no model answer in the log'),
    task: orNull('task', base.task ?? log.title, 'no title or description in the log'),
    started_at_utc: orNull('started_at_utc', log.first, noTime),
    started_at_local: orNull('started_at_local', log.first && localIso(log.first), noTime),
    ended_at_utc: orNull('ended_at_utc', log.last, noTime),
    ended_at_local: orNull('ended_at_local', log.last && localIso(log.last), noTime),
    wall_clock_ms: orNull('wall_clock_ms', log.first && Date.parse(log.last) - Date.parse(log.first), noTime),
    turn_duration_ms: orNull('turn_duration_ms', log.turnMs, 'no turn_duration events in the log'),
    active_ms: orNull('active_ms', log.first && log.active, noTime),
    interruptions: log.interruptions,
    api_calls: log.usage.size,
    tokens: orNull('tokens', log.usage.size ? sumUsage(log.usage.values()) : null, 'no usage records in the log'),
    tool_calls: { total: log.tools.size, failed, by_name: byName },
    api_errors: log.apiErrors,
    cost: null,
    outcome: orNull('outcome', base.outcome, base.kind === 'subagent'
      ? 'the parent log has no final status for this agent'
      : 'the log has no explicit session result'),
    unparsed_lines: log.unparsed,
    unavailable,
  };
}

const subdirs = (dir) => readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

function findLogs(logDir) {
  const found = [];
  for (const name of readdirSync(logDir).sort()) {
    // Claude Code can set a transcript aside as *.orphaned-*.jsonl or *.jsonl.superseded-*.
    const m = /^([0-9a-f-]{36})(.*)$/.exec(name);
    if (!m || !/\.jsonl(\.superseded-.*)?$/.test(m[2])) continue;
    found.push({ kind: m[2] === '.jsonl' ? 'main' : 'set_aside', id: m[1], root: m[1], file: join(logDir, name) });
  }
  for (const root of subdirs(logDir)) {
    const dir = join(logDir, root, 'subagents');
    if (!existsSync(dir)) continue;
    for (const rel of readdirSync(dir, { recursive: true }).map(String).sort()) {
      const m = /^agent-(.+)\.jsonl$/.exec(basename(rel));
      if (!m) continue;
      const file = join(dir, rel);
      let meta = {};
      try { meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')); } catch { /* older versions write no meta */ }
      found.push({ kind: 'subagent', id: m[1], root, file, meta });
    }
  }
  return found;
}

export function collectRegistry({ logDirs, commits = null } = {}) {
  const entries = logDirs.flatMap((dir) => findLogs(dir).map((e) => ({ ...e, dir, log: readLog(e.file) })));
  const launches = new Map(); // tool_use_id -> who launched it and what came back
  const statusByAgent = new Map();
  for (const e of entries) {
    for (const [id, name] of e.log.tools) {
      if (LAUNCH_TOOLS.has(name) && !launches.has(id)) launches.set(id, { owner: e, result: e.log.results.get(id) });
    }
    for (const { info } of e.log.results.values()) {
      if (info?.agentId && info.status) statusByAgent.set(info.agentId, info.status);
    }
  }
  // A background agent reports its end in a notification, after the 'async_launched' result.
  const notifiedAt = new Map();
  for (const e of entries) for (const [id, { status, at }] of e.log.notified) { statusByAgent.set(id, status); notifiedAt.set(id, at); }
  const linked = new Set();
  const sessions = entries.map((e) => {
    const base = { id: e.id, kind: e.kind, parent_id: null, root_session_id: e.root, log_file: relative(e.dir, e.file) };
    let parentReason = null;
    if (e.kind === 'subagent') {
      const launch = launches.get(e.meta.toolUseId);
      if (launch) linked.add(e.meta.toolUseId);
      for (const [id, l] of launches) if (l.result?.info?.agentId === e.id) linked.add(id);
      base.parent_id = launch?.owner.id ?? e.root;
      if (!launch) parentReason = 'launching call not found; parent is taken from the log folder';
      base.agent_type = e.meta.agentType ?? null;
      base.launch_tool_use_id = e.meta.toolUseId ?? null;
      base.task = e.meta.description;
      // 'async_launched' only says that the agent started, so it is not an outcome.
      const status = statusByAgent.get(e.id);
      base.outcome = status && status !== 'async_launched' ? status : null;
    }
    const resumed = e.log.interruptions.at(-1)?.resumed_at_utc;
    const restarted = base.outcome && resumed && notifiedAt.get(e.id) < resumed;
    if (restarted) base.outcome = null;
    const s = describe(e.log, base);
    if (restarted) s.unavailable.outcome = 'the agent was resumed after an interruption and has no later final status';
    if (parentReason) s.unavailable.parent_link = parentReason;
    return s;
  });
  for (const [id, { owner, result }] of launches) {
    if (linked.has(id) || !result?.failed) continue;
    const reason = 'the launch failed and left no log of its own';
    sessions.push({
      id: null, kind: 'subagent_launch_failed', parent_id: owner.id, root_session_id: owner.root,
      launch_tool_use_id: id, tool: 'Claude Code', outcome: 'launch_failed',
      versions: null, models: null, task: null, started_at_utc: null, ended_at_utc: null, tokens: null, tool_calls: null, cost: null,
      unavailable: Object.fromEntries(['id', 'versions', 'models', 'task', 'started_at_utc', 'ended_at_utc', 'tokens', 'tool_calls', 'cost'].map((f) => [f, reason])),
    });
  }
  for (const s of sessions) {
    s.commits = commits ? commits.filter((c) => s.id && c.session_ids.includes(s.id)).map(({ hash, subject }) => ({ hash, subject })) : [];
  }
  const usage = new Map(entries.flatMap((e) => [...e.log.usage]));
  const times = entries.flatMap((e) => [e.log.first, e.log.last]).filter(Boolean).sort();
  return {
    sessions,
    totals: {
      logs: entries.length,
      api_calls: usage.size,
      tokens: usage.size ? sumUsage(usage.values()) : null,
      first_event_utc: times[0] ?? null,
      last_event_utc: times.at(-1) ?? null,
      calendar_ms: times.length ? Date.parse(times.at(-1)) - Date.parse(times[0]) : null,
      sum_of_session_wall_clock_ms: sessions.reduce((n, s) => n + (s.wall_clock_ms ?? 0), 0),
      sum_of_session_active_ms: sessions.reduce((n, s) => n + (s.active_ms ?? 0), 0),
    },
  };
}

export function defaultLogDirs(repo) {
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  const slug = repo.replace(/[^a-zA-Z0-9]/g, '-');
  if (!existsSync(projects)) return [];
  return subdirs(projects).filter((d) => d === slug || d.startsWith(`${slug}--claude-worktrees-`)).map((d) => join(projects, d));
}

export function readCommits(repo) {
  try {
    const out = execFileSync('git', ['-C', repo, 'log', '--all', '--format=%H%x1f%s%x1f%(trailers:key=Session-Id,valueonly,separator=%x2C)%x1e'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
      const [hash, subject, ids = ''] = r.split('\x1f');
      return { hash, subject, session_ids: ids.split(',').map((i) => i.trim()).filter(Boolean) };
    });
  } catch { return null; } // a repository without commits
}

export function buildRegistry({ logDirs, repo }) {
  return {
    schema_version: 1,
    time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    notes: [
      'ended_at is the last event in the log; the log has no explicit end-of-session record.',
      'totals count each API message once, so copied history is not added twice.',
      'calendar_ms is elapsed time; sum_of_session_wall_clock_ms adds parallel sessions up.',
      'active_ms leaves out the time between the end of an answer, or an API error, and the next prompt or answer.',
      'interruptions lists API errors that stopped the session and when it went on.',
      'null means unavailable; the reason is in the `unavailable` map of the entry.',
    ],
    ...collectRegistry({ logDirs, commits: readCommits(repo) }),
  };
}

function main(argv) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const logDirs = []; let out = join(repo, 'agent-sessions', 'registry.json');
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i + 1] === undefined) throw new Error(`no value for ${argv[i]}`);
    if (argv[i] === '--logs') logDirs.push(resolve(argv[i + 1]));
    else if (argv[i] === '--out') out = resolve(argv[i + 1]);
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!logDirs.length) logDirs.push(...defaultLogDirs(repo));
  if (!logDirs.length) throw new Error('no Claude Code logs found for this project');
  let parent = dirname(out);
  while (!existsSync(parent)) parent = dirname(parent);
  for (const dir of logDirs) {
    if (`${realpathSync(parent)}${sep}`.startsWith(`${realpathSync(dir)}${sep}`)) throw new Error('refusing to write inside the log directory');
  }
  const registry = { generated_at: localIso(new Date()), ...buildRegistry({ logDirs, repo }) };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(registry, null, 2)}\n`);
  console.log(`${registry.sessions.length} entries -> ${out}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`collect: ${e.message}`); process.exit(1); }
}
