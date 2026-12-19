import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectRegistry } from './collect.mjs';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const at = (s) => `2026-12-18T10:00:${String(s).padStart(2, '0')}.000Z`;
const jsonl = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

const assistant = (sec, id, content, usage, extra = {}) => ({
  type: 'assistant', timestamp: at(sec), version: '2.1.352', requestId: `req_${id}`,
  message: {
    id, model: 'claude-opus-5-5', content: [content],
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...usage },
  },
  ...extra,
});
const toolUse = (id, name) => ({ type: 'tool_use', id, name, input: {} });
const toolResult = (sec, id, isError = false, toolUseResult) => ({
  type: 'user', timestamp: at(sec), version: '2.1.352',
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] }, toolUseResult,
});

function fixture() {
  const logs = mkdtempSync(join(tmpdir(), 'sessions-'));
  writeFileSync(join(logs, `${S1}.jsonl`), jsonl([
    { type: 'mode', mode: 'default', sessionId: S1 },
    { type: 'user', timestamp: at(1), version: '2.1.352', message: { content: 'go' } },
    // One API message is logged as several rows that repeat the same usage.
    assistant(2, 'm1', { type: 'text', text: 'hi' }, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }),
    assistant(3, 'm1', toolUse('t-ok', 'Agent'), { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }),
    assistant(4, 'm1', toolUse('t-fail', 'Agent'), { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }),
    toolResult(5, 't-ok', false, { agentId: 'aaa', status: 'completed' }),
    toolResult(6, 't-fail', true),
    { type: 'ai-title', aiTitle: 'Main work', sessionId: S1 },
    '{"type":"assistant","timest',
  ]));
  const sub = join(logs, S1, 'subagents');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'agent-aaa.jsonl'), jsonl([
    { type: 'user', timestamp: at(4), version: '2.1.352', isSidechain: true, agentId: 'aaa', message: { content: 'x' } },
    assistant(5, 'm2', toolUse('t-nested', 'Agent'), { input_tokens: 1, output_tokens: 2 }),
  ]));
  writeFileSync(join(sub, 'agent-aaa.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look', toolUseId: 't-ok' }));
  writeFileSync(join(sub, 'agent-bbb.jsonl'), jsonl([
    assistant(6, 'm3', { type: 'text', text: 'y' }, { output_tokens: 3 }),
  ]));
  writeFileSync(join(sub, 'agent-bbb.meta.json'), JSON.stringify({ agentType: 'Plan', description: 'Nested', toolUseId: 't-nested' }));
  // Died before the first model answer.
  writeFileSync(join(logs, `${S2}.jsonl`), jsonl([{ type: 'mode', mode: 'default', sessionId: S2 }]));
  return logs;
}
const byId = (reg, id) => reg.sessions.find((s) => s.id === id);

test('repeated rows of one API message are counted once', () => {
  const s = byId(collectRegistry({ logDirs: [fixture()] }), S1);
  assert.deepEqual(s.tokens, { input: 10, output: 5, cache_creation: 0, cache_read: 100 });
  assert.equal(s.api_calls, 1);
});

test('session carries version, model, title, start and end', () => {
  const s = byId(collectRegistry({ logDirs: [fixture()] }), S1);
  assert.deepEqual(s.versions, ['2.1.352']);
  assert.deepEqual(s.models, ['claude-opus-5-5']);
  assert.equal(s.task, 'Main work');
  assert.equal(s.parent_id, null);
  assert.equal(s.started_at_utc, at(1));
  assert.equal(s.ended_at_utc, at(6));
  assert.match(s.started_at_local, /[+-]\d\d:\d\d$/);
});

test('tool calls are counted by name together with failures', () => {
  const s = byId(collectRegistry({ logDirs: [fixture()] }), S1);
  assert.deepEqual(s.tool_calls, { total: 2, failed: 1, by_name: { Agent: 2 } });
});

test('subagents point at the session or the agent that launched them', () => {
  const reg = collectRegistry({ logDirs: [fixture()] });
  assert.equal(byId(reg, 'aaa').parent_id, S1);
  assert.equal(byId(reg, 'aaa').outcome, 'completed');
  assert.equal(byId(reg, 'bbb').parent_id, 'aaa');
  assert.equal(byId(reg, 'bbb').root_session_id, S1);
});

test('a subagent launch that failed without a log is still listed', () => {
  const failed = collectRegistry({ logDirs: [fixture()] }).sessions.filter((s) => s.kind === 'subagent_launch_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].launch_tool_use_id, 't-fail');
  assert.equal(failed[0].id, null);
  assert.equal(failed[0].tokens, null);
  assert.ok(failed[0].unavailable.tokens);
});

test('missing values are null with a stated reason, never zero', () => {
  const s = byId(collectRegistry({ logDirs: [fixture()] }), S2);
  for (const f of ['versions', 'models', 'started_at_utc', 'ended_at_utc', 'tokens', 'cost', 'outcome']) {
    assert.equal(s[f], null, f);
    assert.ok(s.unavailable[f], `reason for ${f}`);
  }
});

test('an unreadable line is reported and does not stop the run', () => {
  const s = byId(collectRegistry({ logDirs: [fixture()] }), S1);
  assert.equal(s.unparsed_lines, 1);
});

test('messages copied into another log are counted once in totals', () => {
  const logs = fixture();
  writeFileSync(join(logs, '33333333-3333-4333-8333-333333333333.jsonl'), readFileSync(join(logs, `${S1}.jsonl`)));
  const reg = collectRegistry({ logDirs: [logs] });
  assert.equal(reg.totals.tokens.output, 5 + 2 + 3);
  assert.equal(reg.totals.api_calls, 3);
});

test('commits are linked by the Session-Id trailer', () => {
  const reg = collectRegistry({ logDirs: [fixture()], commits: [{ hash: 'abc', subject: 'one', session_ids: [S1] }] });
  assert.deepEqual(byId(reg, S1).commits, [{ hash: 'abc', subject: 'one' }]);
  assert.deepEqual(byId(reg, S2).commits, []);
});

const cli = fileURLToPath(new URL('./collect.mjs', import.meta.url));
const snapshot = (dir) => readdirSync(dir, { recursive: true }).sort().map((f) => {
  const p = join(dir, f); const st = statSync(p);
  return [f, st.mtimeMs, st.isFile() ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'dir'];
});

test('CLI writes the registry and leaves the logs byte for byte intact', () => {
  const logs = fixture(); const out = join(mkdtempSync(join(tmpdir(), 'out-')), 'registry.json');
  const before = snapshot(logs);
  execFileSync(process.execPath, [cli, '--logs', logs, '--out', out]);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).sessions.length, 5);
  assert.deepEqual(snapshot(logs), before);
});

test('CLI refuses to write inside the log directory', () => {
  const logs = fixture(); const out = join(logs, 'registry.json');
  assert.notEqual(spawnSync(process.execPath, [cli, '--logs', logs, '--out', out]).status, 0);
  assert.equal(existsSync(out), false);
});

test('the outcome of a background subagent comes from its task notification', () => {
  const logs = fixture();
  const note = (id, status) => ({
    type: 'queue-operation', operation: 'enqueue', timestamp: at(7), sessionId: S1,
    content: `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>x</tool-use-id>\n<status>${status}</status>\n</task-notification>`,
  });
  writeFileSync(join(logs, `${S1}.jsonl`), jsonl([
    assistant(3, 'm1', toolUse('t-ok', 'Agent'), { output_tokens: 5 }),
    toolResult(4, 't-ok', false, { agentId: 'aaa', status: 'async_launched' }),
    note('aaa', 'failed'),
  ]));
  assert.equal(byId(collectRegistry({ logDirs: [logs] }), 'aaa').outcome, 'failed');
});

test('rows copied from the parent do not move the start of a subagent', () => {
  const logs = fixture();
  writeFileSync(join(logs, S1, 'subagents', 'agent-aaa.jsonl'), jsonl([
    { type: 'attachment', timestamp: '2026-12-18T08:00:00.000Z', isSidechain: true, attachment: { type: 'queued_command' } },
    { type: 'user', timestamp: at(4), isSidechain: true, agentId: 'aaa', message: { content: 'x' } },
    assistant(5, 'm2', { type: 'text', text: 'y' }, { output_tokens: 2 }),
  ]));
  const s = byId(collectRegistry({ logDirs: [logs] }), 'aaa');
  assert.equal(s.started_at_utc, at(4));
  assert.equal(s.wall_clock_ms, 1000);
});

const stopped = (sec) => ({
  type: 'assistant', timestamp: at(sec), isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429,
  message: { model: '<synthetic>', content: [{ type: 'text', text: 'limit' }] },
});
const note = (sec, status) => ({
  type: 'queue-operation', operation: 'enqueue', timestamp: at(sec), sessionId: S1,
  content: `<task-notification>\n<task-id>aaa</task-id>\n<status>${status}</status>\n</task-notification>`,
});

test('an interruption is listed, and the idle time after it is not active time', () => {
  const logs = fixture();
  writeFileSync(join(logs, S1, 'subagents', 'agent-aaa.jsonl'), jsonl([
    { type: 'user', timestamp: at(10), agentId: 'aaa', message: { content: 'x' } },
    stopped(12),
    // This prompt got no answer, the session was still blocked.
    { type: 'user', timestamp: at(20), agentId: 'aaa', message: { content: 'still there?' } },
    { type: 'user', timestamp: at(50), agentId: 'aaa', message: { content: 'continue' } },
    assistant(53, 'm2', { type: 'text', text: 'y' }, { output_tokens: 2 }),
  ]));
  writeFileSync(join(logs, `${S1}.jsonl`), jsonl([note(13, 'failed')]));
  const s = byId(collectRegistry({ logDirs: [logs] }), 'aaa');
  assert.deepEqual(s.interruptions, [{ at_utc: at(12), error: 'rate_limit', http_status: 429, message: 'limit', resumed_at_utc: at(50) }]);
  assert.equal(s.wall_clock_ms, 43000);
  assert.equal(s.active_ms, 5000);
  // "failed" was true before the restart only.
  assert.equal(s.outcome, null);
  assert.match(s.unavailable.outcome, /resumed/);
});

test('the time between the end of an answer and the next prompt is idle', () => {
  const logs = fixture();
  const end = (sec, id) => { const r = assistant(sec, id, { type: 'text', text: 'y' }, {}); r.message.stop_reason = 'end_turn'; return r; };
  writeFileSync(join(logs, S1, 'subagents', 'agent-aaa.jsonl'), jsonl([
    { type: 'user', timestamp: at(1), message: { content: 'x' } }, end(4, 'm2'),
    { type: 'user', timestamp: at(30), message: { content: 'more' } }, end(32, 'm3'),
  ]));
  assert.equal(byId(collectRegistry({ logDirs: [logs] }), 'aaa').active_ms, 5000);
});
