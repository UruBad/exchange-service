import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createCleaner } from './clean.mjs';
import { checkArchive, readTar } from './check-archive.mjs';
import { pack } from './pack.mjs';

// Every secret below is invented. They are put together here, so that no scanner takes them for real ones.
const j = (...parts) => parts.join('');
const SID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = 'aaaaaaaa-0000-4000-8000-00000000acc1';
const ORG = 'bbbbbbbb-0000-4000-8000-0000000000c2';
const USER = 'ivanpetrov';
const MAIL = j('ivan.petrov', '@', 'corp-mail.ru');
const PEM = j('-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKCAQEA7x9Zq1\nb0JhQ2Vk\n-----END RSA ', 'PRIVATE KEY-----');
const SECRETS = {
  'anthropic key': j('sk-', 'ant-api03-Zz9Yy8Xx7Ww6Vv5Uu4Tt3'),
  'github token': j('gh', 'p_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'),
  'aws key': j('AKI', 'AZ7Y6X5W4V3U2T1S0'),
  jwt: j('ey', 'JhbGciOiJIUzI1NiJ9.ey', 'JzdWIiOiJxIn0.c2lnbmF0dXJlMTIz'),
  'private key': PEM,
  'authorization header': j('Authorization: Bea', 'rer q7W8e9R0t1Y2u3I4o5P6'),
  'basic authorization': j('Authorization: Bas', 'ic aXZhbjpxdWVydHkxMjM0'),
  cookie: j('Cookie: sid=', 'f00dfacecafebeef1234'),
  'set-cookie': j('Set-Cookie: sid=', 'deadc0dedeadc0de9876; Path=/; HttpOnly'),
  'password in the environment': j('DB_PASS', 'WORD=Tr0ub4dor-and-3'),
  'password in JSON': j('{"pass', 'word":"Tr0ub4dor-and-3"}'),
  'password in a URL': j('postgres://admin:', 'Tr0ub4dor-and-3@db.internal:5432/x'),
  email: MAIL,
  'account id': ACCOUNT,
  'organisation id': ORG,
  'user in a path': `/Users/${USER}/Documents/repo/src/a.ts`,
  'path of another project': `/Users/${USER}/Documents/birdwatch/plan.md`,
  'another project': 'birdwatch-api-1   Up 3 days',
};
// The part that must be gone, whatever stands around it.
const CORE = [
  'Zz9Yy8Xx7Ww6', 'A1b2C3d4E5f6', 'Z7Y6X5W4V3U2', 'c2lnbmF0dXJlMTIz', 'MIIEowIBAAKC', 'b0JhQ2Vk', 'q7W8e9R0t1Y2', 'aXZhbjpxdWVy',
  'f00dfacecafe', 'deadc0dedead', 'Tr0ub4dor', 'ivan.petrov', 'corp-mail', ACCOUNT, ORG, USER, 'birdwatch',
];
const cleaner = (extra = {}) => createCleaner({
  user: USER, home: `/Users/${USER}`, repo: `/Users/${USER}/Documents/repo`, accounts: [ACCOUNT], organisations: [ORG],
  terms: ['birdwatch'], isPublic: (v) => ['app_owner', 'demo-pass-1'].includes(v), ...extra,
});
/** Reads every text inside: nested JSON, unicode escapes and base64. */
function reveal(text, depth = 0) {
  if (depth > 5) return text;
  let all = text;
  const plain = text.replace(/\\+u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  if (plain !== text) all += `\n${plain}`;
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{12,}={0,2}/g)) {
    const inner = Buffer.from(m[0], 'base64').toString('utf8');
    if (!/[\ufffd\x00-\x08]/.test(inner)) all += `\n${reveal(inner, depth + 1)}`;
  }
  return all;
}
const assertGone = (text, name) => {
  const shown = reveal(text);
  for (const c of CORE) assert.ok(!shown.includes(c), `${name}: ${c} is still there`);
};
const forms = {
  plain: (s) => s,
  'inside a sentence': (s) => `before ${s} after`,
  'JSON in a string': (s) => JSON.stringify({ out: s }),
  'JSON in JSON in a string': (s) => JSON.stringify({ a: [JSON.stringify({ out: s })] }),
  'a cut piece of escaped JSON': (s) => `${JSON.stringify(JSON.stringify({ out: s })).slice(1, -1)},"cut`,
  'a line of JSON between other lines': (s) => `first\n${JSON.stringify({ out: s })}\nlast`,
  base64: (s) => `data ${Buffer.from(`text: ${s} end`).toString('base64')} end`,
  'base64url without padding': (s) => Buffer.from(`?>?> ${s} end`).toString('base64url'),
  'base64 in wrapped lines': (s) => Buffer.from(`text: ${s} and a longer ending of this text, so that it takes more than one line`).toString('base64').replace(/.{76}/g, '$&\n'),
  'base64 in base64': (s) => Buffer.from(`x ${Buffer.from(`y ${s} y`).toString('base64')} x`).toString('base64'),
};

for (const [kind, secret] of Object.entries(SECRETS)) {
  test(`cleaned in every form: ${kind}`, () => {
    for (const [form, make] of Object.entries(forms)) {
      const c = cleaner();
      const row = { type: 'user', sessionId: SID, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: make(secret) }] } };
      const line = c.line(JSON.stringify(row), 'a.jsonl');
      const back = JSON.parse(line);
      assertGone(line, `${kind}, ${form}`);
      assert.equal(back.message.content[0].tool_use_id, 'toolu_1');
      assert.ok(Object.values(c.counts()['a.jsonl'] ?? {}).some((n) => n > 0), `${kind}, ${form}: not counted`);
      assertGone(c.text(make(secret), 'a.txt'), `${kind}, ${form}, text file`);
    }
  });
}

test('unicode escapes do not hide an address', () => {
  const hidden = MAIL.replace('@', '\\u0040');
  assertGone(cleaner().line(JSON.stringify({ a: `cut {"m":"${hidden}", "x` }), 'a'), 'escape');
});

test('nested JSON stays JSON after the cleaning', () => {
  const inner = { env: SECRETS['password in JSON'], note: `"${MAIL}"`, list: [PEM] };
  const back = JSON.parse(cleaner().line(JSON.stringify({ a: JSON.stringify({ b: JSON.stringify(inner) }) }), 'a'));
  const deep = JSON.parse(JSON.parse(back.a).b);
  assert.deepEqual(Object.keys(deep), ['env', 'note', 'list']);
  assert.match(JSON.parse(deep.env).password, /^\[УДАЛЕНО: /);
  assert.equal(deep.note, '"[УДАЛЕНО: email]"');
});

test('demonstration passwords, code and ordinary words stay', () => {
  const same = [
    'APP_DB_PASSWORD=app_owner', '{"password":"demo-pass-1"}', 'const password: string = read();', 'authorization: `Bearer ${token}`',
    'cookie: string;', 'postgres://app:app_owner@db:5432/app', 'npm i biome@2.6.11', 'noreply@anthropic.com', 'token = randomBytes(32)',
    '/Users/you/x', 'a task-notification-about-something-long', 'git@github.com:org/repo.git', 'POSTGRES_PASSWORD: ${APP_DB_PASSWORD:-app}',
  ];
  for (const s of same) assert.equal(cleaner().text(s, 'a'), s);
});

test('the user name gets the same label everywhere, the author name stays', () => {
  const out = cleaner().text(`/Users/${USER}/Documents/repo/a -Users-${USER}-Documents-repo ${USER} staff; Author: Ivan Petrov <${MAIL}>`, 'a');
  assert.equal(out, '/Users/[пользователь]/Documents/repo/a -Users-[пользователь]-Documents-repo [пользователь] staff; Author: Ivan Petrov <[УДАЛЕНО: email]>');
});

test('lists of skills, connectors and tools become a label with their number', () => {
  const skills = '- birds: watch birds\n- cooking: cook something';
  const reminder = `<system-reminder>\nThe following skills are available for use with the Skill tool:\n\n${skills}\n</system-reminder>\nDo the work.`;
  const row = { type: 'attachment', uuid: 'u1', attachment: { type: 'skill_listing', content: skills, names: ['birds', 'cooking'], skillCount: 2 }, rendered: [{ content: reminder }] };
  const out = cleaner().line(JSON.stringify(row), 'a');
  assert.ok(!/cooking|watch birds/.test(out));
  assert.equal(JSON.parse(out).uuid, 'u1');
  assert.equal(JSON.parse(out).attachment.type, 'skill_listing');
  const text = cleaner().text(reminder, 'a');
  assert.ok(!text.includes('cooking') && text.includes('Do the work.'));
  const tools = { type: 'api-request-shape', shape: { tools: [{ name: 'Bash', description: 'run' }, { name: 'mcp__birds__watch', description: 'x' }] } };
  const shape = JSON.parse(cleaner().line(JSON.stringify(tools), 'a')).shape.tools;
  assert.equal(shape[0].name, 'Bash');
  assert.ok(!JSON.stringify(shape).includes('birds'));
});

test('signatures and images stay, a foreign image does not', () => {
  const image = (id) => ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg' } }] });
  const c = cleaner({ foreignImages: new Set(['toolu_9']) });
  const row = { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '', signature: `Ab${USER}cd/+==` }] } };
  assert.deepEqual(JSON.parse(c.line(JSON.stringify(row), 'a')), row);
  const own = { type: 'user', message: { content: [image('toolu_8')] } };
  assert.deepEqual(JSON.parse(c.line(JSON.stringify(own), 'a')), own);
  assert.match(c.line(JSON.stringify({ type: 'user', message: { content: [image('toolu_9')] } }), 'a'), /УДАЛЕНО: изображение/);
});

// ---- the whole pack

const T = Date.parse('2026-12-18T10:00:00.000Z');
const at = (s) => new Date(T + s * 1000).toISOString();
const answer = (sec, content, extra = {}) => ({
  type: 'assistant', uuid: `as-${sec}`, parentUuid: `p-${sec}`, sessionId: SID, timestamp: at(sec), version: '2.1.352', requestId: `req_${sec}`,
  message: { id: `msg_${sec}`, model: extra.model ?? 'claude-opus-5-5', content: [content], usage: { input_tokens: 1, output_tokens: 2 } }, ...(extra.agentId ? { agentId: extra.agentId } : {}),
});
const bash = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const result = (sec, id, content, agentId) => ({
  type: 'user', uuid: `us-${sec}`, parentUuid: `as-${sec}`, sessionId: SID, timestamp: at(sec), ...(agentId ? { agentId } : {}),
  message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
});
const lines = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

function stage() {
  const home = mkdtempSync(join(tmpdir(), 'pack-'));
  const repo = join(home, 'repo'); const logs = join(home, 'logs');
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', TZ: 'UTC' };
  const git = (args, sec) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...env, ...(sec === undefined ? {} : { GIT_AUTHOR_DATE: at(sec), GIT_COMMITTER_DATE: at(sec) }) },
  }).trim();
  const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  mkdirSync(repo, { recursive: true });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Ivan Petrov']); git(['config', 'user.email', MAIL]);
  put(join(repo, '.gitignore'), '/agent-sessions/\n/.superpowers/\n');
  put(join(repo, 'docs/interventions.md'), '# Вмешательства\n');
  put(join(repo, 'a.txt'), '1\n');
  const commit = (sec, subject, model) => {
    git(['add', '-A']);
    git(['commit', '-q', '-m', `${subject}\n\nCo-Authored-By: ${model} <noreply@anthropic.com>\nSession-Id: ${SID}`], sec);
    return git(['rev-parse', 'HEAD']);
  };
  const wrong = commit(20, 'feat: by the subagent', 'Claude Opus 5.5');
  put(join(repo, 'a.txt'), '2\n');
  const right = commit(50, 'docs: by the main session', 'Claude Opus 5.5');
  const sdd = join(repo, '.superpowers/sdd/plan');
  put(join(sdd, 'progress.md'), `# Ledger\nTask 1: implementer done ${wrong.slice(0, 7)}; mail ${MAIL}\n`);
  put(join(sdd, 'task-1-brief.md'), 'brief\n'); put(join(sdd, 'task-1-report.md'), 'report\n');
  put(join(logs, `${SID}.jsonl`), lines([
    { type: 'session-owner', accountUuid: ACCOUNT, organizationUuid: ORG, sessionId: SID },
    { type: 'user', uuid: 'u1', parentUuid: null, sessionId: SID, timestamp: at(0), message: { content: `go, ${SECRETS.cookie}` } },
    answer(1, { type: 'tool_use', id: 'toolu_a', name: 'Agent', input: { description: 'Implement Task 1: start', prompt: 'x' } }),
    result(2, 'toolu_a', 'started'),
    answer(49, bash('toolu_c', 'git commit -m docs')),
    result(51, 'toolu_c', `[main ${right.slice(0, 7)}] docs: by the main session\nsee ${join(logs, SID, 'tool-results', 'big.txt')}`),
    { type: 'user', uuid: 'u9', parentUuid: 'x', sessionId: SID, timestamp: at(60), message: { content: SECRETS['another project'] } },
  ]));
  put(join(logs, SID, 'subagents', 'agent-abc.jsonl'), lines([
    { type: 'user', uuid: 's1', parentUuid: null, sessionId: SID, agentId: 'abc', timestamp: at(3), message: { content: 'x' } },
    answer(19, bash('toolu_b', 'git commit -q -m x'), { model: 'claude-sonnet-5-5', agentId: 'abc' }),
    result(21, 'toolu_b', SECRETS['github token'], 'abc'),
  ]));
  put(join(logs, SID, 'subagents', 'agent-abc.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Implement Task 1: start', toolUseId: 'toolu_a', model: 'sonnet' }));
  put(join(logs, SID, 'tool-results', 'big.txt'), `big ${PEM}\n`);
  const out = join(repo, 'agent-sessions');
  put(join(out, 'private-terms.txt'), '# others\nbirdwatch\n');
  return { home, repo, logs, out, env, git, wrong, right, put };
}
const options = (s, extra = {}) => ({
  repo: s.repo, logDirs: [s.logs], taskDirs: [], out: s.out, user: USER, home: `/Users/${USER}`, facts: { literals: [MAIL, ACCOUNT, ORG, USER] }, ...extra,
});
const open = (path) => new Map(readTar(gunzipSync(readFileSync(path))).map((f) => [f.name.replace(/^agent-sessions\//, ''), f.data.toString('utf8')]));
const snapshot = (dir) => readdirSync(dir, { recursive: true }).map(String).sort().map((f) => {
  const st = statSync(join(dir, f));
  return [f, st.mtimeMs, st.isFile() ? createHash('sha256').update(readFileSync(join(dir, f))).digest('hex') : 'dir'];
});

test('the archive holds every part, cleaned, with its SHA-256 next to it', () => {
  const s = stage(); const { archive } = pack(options(s));
  const files = open(archive);
  for (const f of ['README.md', 'registry.json', 'commit.txt', 'subagents.json', 'subagents.md', 'trailers.json', 'usage.json', 'cleaning.json',
    'interventions.md', 'work/progress.md', 'work/task-1-brief.md', 'work/task-1-report.md',
    `logs/${SID}.jsonl`, `logs/${SID}/subagents/agent-abc.jsonl`, `logs/${SID}/subagents/agent-abc.meta.json`, `logs/${SID}/tool-results/big.txt`]) {
    assert.ok(files.has(f), f);
  }
  for (const [name, text] of files) assertGone(text, name);
  assert.equal(files.get('commit.txt').trim(), s.right);
  const sum = createHash('sha256').update(readFileSync(archive)).digest('hex');
  assert.equal(readFileSync(`${archive}.sha256`, 'utf8'), `${sum}  agent-sessions.tar.gz\n`);
  assert.ok(![...files.keys()].some((f) => f.includes('private-terms')));
  execFileSync('tar', ['-tzf', archive]);
});

test('links between sessions, agents, calls and results survive', () => {
  const s = stage(); const files = open(pack(options(s)).archive);
  const ids = (text) => text.trim().split('\n').map((l) => JSON.parse(l)).map((r) => [
    r.sessionId, r.agentId, r.uuid, r.parentUuid, r.timestamp, r.requestId, r.message?.id, r.message?.model,
    ...(Array.isArray(r.message?.content) ? r.message.content.flatMap((b) => [b.id, b.tool_use_id, b.name]) : []),
  ]);
  for (const f of [`${SID}.jsonl`, `${SID}/subagents/agent-abc.jsonl`]) {
    assert.deepEqual(ids(files.get(`logs/${f}`)), ids(readFileSync(join(s.logs, f), 'utf8')));
  }
});

test('the registry is built anew and an old one is never packed', () => {
  const s = stage();
  writeFileSync(join(s.out, 'registry.json'), '{"sessions":[],"old":true}');
  const reg = JSON.parse(open(pack(options(s)).archive).get('registry.json'));
  assert.equal(reg.old, undefined);
  assert.deepEqual(reg.sessions.map((x) => x.id), [SID, 'abc']);
  assert.equal(reg.sessions[0].cost, null);
});

test('commits are tied to the agent that made them, and a wrong model in a trailer is found', () => {
  const s = stage(); const files = open(pack(options(s)).archive);
  const [agent] = JSON.parse(files.get('subagents.json')).subagents;
  assert.equal(agent.id, 'abc'); assert.equal(agent.task, '1'); assert.equal(agent.role, 'исполнитель');
  assert.deepEqual(agent.models, ['claude-sonnet-5-5']);
  assert.deepEqual(agent.commits.map((c) => c.hash), [s.wrong]);
  const trailers = JSON.parse(files.get('trailers.json'));
  assert.deepEqual(trailers.wrong_model.map((c) => c.hash), [s.wrong]);
  assert.equal(trailers.wrong_model[0].real_model, 'claude-sonnet-5-5');
  assert.deepEqual(trailers.unattributed, []);
  assert.ok(files.get('README.md').includes(s.wrong));
});

test('the guide names the URL when it is given and says so when it is not', () => {
  const s = stage();
  assert.match(open(pack(options(s)).archive).get('README.md'), /URL репозитория: не указан/);
  assert.match(open(pack(options(s, { repoUrl: 'https://example.com/x.git' })).archive).get('README.md'), /URL репозитория: https:\/\/example\.com\/x\.git/);
});

test('the original logs stay byte for byte, with their time', () => {
  const s = stage(); const before = snapshot(s.logs);
  pack(options(s));
  assert.deepEqual(snapshot(s.logs), before);
});

test('a truncated last line is left out and reported', () => {
  const s = stage();
  appendFileSync(join(s.logs, `${SID}.jsonl`), '{"type":"user","timest');
  const files = open(pack(options(s)).archive);
  const text = files.get(`logs/${SID}.jsonl`);
  assert.ok(text.endsWith('\n') && !text.includes('"timest\n') && !text.endsWith('"timest'));
  for (const l of text.trim().split('\n')) JSON.parse(l);
  assert.equal(JSON.parse(files.get('usage.json')).sessions[0].incomplete_tail_bytes, 22);
  assert.ok(files.get('README.md').includes(at(60)));
});

test('two packs of the same input are the same file', () => {
  const s = stage();
  const one = readFileSync(pack(options(s)).archive);
  const two = readFileSync(pack(options(s)).archive);
  assert.ok(one.equals(two));
});

test('a pack for another commit is refused', () => {
  const s = stage();
  assert.throws(() => pack(options(s, { commit: s.wrong })), /HEAD/);
  assert.throws(() => pack(options(s, { commit: 'f'.repeat(40) })), /commit/);
  assert.equal(existsSync(join(s.out, 'agent-sessions.tar.gz')), false);
  pack(options(s, { commit: s.right }));
});

test('changes in tracked files are refused, an untracked .claude is not', () => {
  const s = stage();
  s.put(join(s.repo, '.claude/settings.json'), '{}');
  const files = open(pack(options(s)).archive);
  assert.ok(![...files.keys()].some((f) => f.includes('.claude')));
  writeFileSync(join(s.repo, 'a.txt'), 'changed\n');
  assert.throws(() => pack(options(s)), /uncommitted/);
  s.git(['add', 'a.txt']);
  assert.throws(() => pack(options(s)), /uncommitted/);
});

test('the second check finds what the cleaner was made to miss', () => {
  for (const [kind, secret] of Object.entries(SECRETS)) {
    for (const [form, make] of Object.entries(forms)) {
      const s = { data: Buffer.from(lines([{ type: 'user', message: { content: make(secret) } }])), name: 'logs/x.jsonl' };
      const found = checkArchive([s], { literals: [MAIL, ACCOUNT, ORG, USER, 'birdwatch'], isPublic: () => false });
      assert.ok(found.length > 0, `${kind}, ${form}`);
      assert.ok(!CORE.some((c) => JSON.stringify(found).includes(c)), 'a finding never shows the value');
    }
  }
});

test('a pack with a blind cleaner fails and leaves no archive', () => {
  const s = stage();
  const blind = () => ({ line: (l) => l, text: (t) => t, value: (v) => v, counts: () => ({}) });
  assert.throws(() => pack(options(s, { makeCleaner: blind })), /second check/);
  assert.equal(existsSync(join(s.out, 'agent-sessions.tar.gz')), false);
});

test('CLI: non-zero code when the second check finds something, zero after the cleaning is complete', () => {
  const s = stage();
  const cli = fileURLToPath(new URL('./pack.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, '--repo', s.repo, '--logs', s.logs, ...args], { encoding: 'utf8', env: s.env });
  // The name of another project is known to the machine, but not to the list for the cleaner.
  writeFileSync(join(s.out, 'private-terms.txt'), '');
  mkdirSync(join(s.home, 'birdwatch'));
  const bad = run();
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(bad.stderr, /second check/);
  assert.ok(!/birdwatch/.test(bad.stderr + bad.stdout));
  writeFileSync(join(s.out, 'private-terms.txt'), 'birdwatch\n');
  const good = run('--commit', s.right);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(run('--commit', s.wrong).status, 1);
});

test('a commit made through a script of the agent is found too, one that nobody ran is not invented', () => {
  const s = stage();
  const commit = (sec, text) => { writeFileSync(join(s.repo, 'a.txt'), text); s.git(['commit', '-qam', text], sec); return s.git(['rev-parse', 'HEAD']); };
  const scripted = commit(70, '3'); const unknown = commit(90, '4');
  appendFileSync(join(s.logs, SID, 'subagents', 'agent-abc.jsonl'), lines([
    answer(69, bash('toolu_d', '/tmp/commit.sh message a.txt'), { model: 'claude-sonnet-5-5', agentId: 'abc' }), result(71, 'toolu_d', 'ok', 'abc'),
  ]));
  const files = open(pack(options(s)).archive); const trailers = JSON.parse(files.get('trailers.json'));
  assert.equal(trailers.commits.find((c) => c.hash === scripted).session, 'abc');
  assert.deepEqual(trailers.unattributed.map((c) => c.hash), [unknown]);
  assert.match(files.get('README.md'), /не установлен/);
});

test('the role comes from the launch description', () => {
  const s = stage(); const meta = join(s.logs, SID, 'subagents', 'agent-abc.meta.json');
  for (const [description, role] of [['Final fix wave after the branch reviews', 'исполнитель'], ['Re-review Task 2 fix round 1', 'повторный ревьюер'], ['Review Task 2', 'ревьюер'], ['/code-review high', 'ревьюер'], ['Look around', null]]) {
    writeFileSync(meta, JSON.stringify({ description, toolUseId: 'toolu_a' }));
    assert.equal(JSON.parse(open(pack(options(s)).archive).get('subagents.json')).subagents[0].role, role, description);
  }
});

test('a copy of a log inside a tool result is cleaned like the log', () => {
  const row = { type: 'attachment', attachment: { type: 'skill_listing', content: '- birds: watch birds', names: ['birds'] } };
  const copy = `head\n${JSON.stringify(row)}\n${JSON.stringify(row)}`;
  for (const out of [cleaner().text(copy, 'a'), cleaner().line(JSON.stringify({ type: 'user', toolUseResult: { stdout: copy } }), 'a')]) assert.ok(!out.includes('birds'));
});

test('programs of the owner in a process list are labelled, those of the project stay', () => {
  const list = 'node 127.0.0.1:3100\nchessgame 127.0.0.1:25001\nchessgame 4242 ivanpetrov 22u IPv4 0x8a 0t0 TCP *:80 (LISTEN)\npostgres [::1]:5432';
  const out = cleaner().text(list, 'a');
  assert.equal(out, 'node 127.0.0.1:3100\n[УДАЛЕНО: посторонняя программа]\n[УДАЛЕНО: посторонняя программа]\npostgres [::1]:5432');
  assert.ok(!cleaner().line(JSON.stringify({ a: JSON.stringify({ b: list }).slice(0, -1) }), 'a').includes('chessgame'));
  assert.equal(checkArchive([{ name: 'a.txt', data: Buffer.from(list) }]).filter((f) => f.kind === 'another program').length, 1);
  assert.deepEqual(checkArchive([{ name: 'a.txt', data: Buffer.from(out) }]), []);
});

test('names of installed plugins that the work did not use are labelled', () => {
  const out = cleaner().text('superpowers@claude-plugins-official birdcage@claude-plugins-official', 'a');
  assert.equal(out, 'superpowers@claude-plugins-official [УДАЛЕНО: инструмент коннектора]');
});
