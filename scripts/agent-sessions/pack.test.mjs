import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createCleaner } from './clean.mjs';
import { emptyLookups, checkArchive, readTar } from './check-archive.mjs';
import { learn } from './listing.mjs';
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
  'link to the session': j('https://claude', '.ai/code/session_', '01Qw2Er3Ty4Ui5Op6As7Df8G'),
  'id of the session on the server': j('{"bridgeSessionId":"cs', 'e_01Qw2Er3Ty4Ui5Op6As7Df8G"}'),
  'another project': 'birdwatch-api-1   Up 3 days',
};
// The part that must be gone, whatever stands around it.
const CORE = [
  'Zz9Yy8Xx7Ww6', 'A1b2C3d4E5f6', 'Z7Y6X5W4V3U2', 'c2lnbmF0dXJlMTIz', 'MIIEowIBAAKC', 'b0JhQ2Vk', 'q7W8e9R0t1Y2', 'aXZhbjpxdWVy',
  'f00dfacecafe', 'deadc0dedead', 'Tr0ub4dor', 'ivan.petrov', 'corp-mail', ACCOUNT, ORG, USER, 'birdwatch', '01Qw2Er3Ty4U',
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
  const row = { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '', signature: `Ab${USER}cd/+${'x'.repeat(100)}==` }] } };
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

test('a commit rewritten twice is found in the ledger by each of its old hashes', () => {
  const s = stage(); const first = 'a1'.repeat(20); const second = 'b2'.repeat(20);
  s.put(join(s.repo, 'docs/commit-hash-map.tsv'), `old_hash\tnew_hash\tsubject\n${first}\t${s.wrong}\tx\n${second}\t${s.wrong}\tx\n`);
  s.put(join(s.repo, '.superpowers/sdd/plan/progress.md'), `# Ledger\nfirst ${first.slice(0, 7)}\nsecond ${second.slice(0, 7)}\n`);
  const [agent] = JSON.parse(open(pack(options(s)).archive).get('subagents.json')).subagents;
  assert.deepEqual(agent.ledger_lines, [2, 3]);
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

const MACHINE = 'd1ce5'.repeat(6);
/** A home folder with the files that the second check reads, and a docker that answers without a daemon. */
function computer(s, { docker = 'birdwatch-db-1\tbird/nest:1\tbirdwatch\t' } = {}) {
  s.put(join(s.home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT, organizationUuid: ORG, emailAddress: MAIL }, machineID: MACHINE }));
  s.put(join(s.home, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{ command: 'echo $NESTBOX_HOOK_PORT' }] } }));
  const bin = join(s.home, 'bin'); s.put(join(bin, 'docker'), `#!/bin/sh\n[ "$1" = ps ] && printf '%b\\n' '${docker}'\nexit 0\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  s.env.PATH = `${bin}:${process.env.PATH}`;
}

test('CLI: non-zero code when the second check finds something, zero after the cleaning is complete', () => {
  const s = stage();
  const cli = fileURLToPath(new URL('./pack.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, '--repo', s.repo, '--logs', s.logs, ...args], { encoding: 'utf8', env: s.env });
  // Only the second check reads this id of the computer; the cleaner learns it from the list.
  appendFileSync(join(s.logs, `${SID}.jsonl`), lines([{ type: 'user', sessionId: SID, timestamp: at(61), message: { content: `seen ${MACHINE}` } }]));
  writeFileSync(join(s.out, 'private-terms.txt'), 'something-else\n');
  computer(s);
  const bad = run();
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(bad.stderr, /second check/);
  assert.ok(!(bad.stderr + bad.stdout).includes(MACHINE));
  writeFileSync(join(s.out, 'private-terms.txt'), `birdwatch\n${MACHINE}\n`);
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

// ---- what describes the computer of the owner (all names are invented)

const HOME = `/Users/${USER}`; const REPO = `${HOME}/Documents/repo`;
const OTHER_SESSION = '99999999-9999-4999-8999-999999999999'; const OTHER_AGENT = `a${'9'.repeat(16)}`;
const SAYING = 'Grows tomatoes on the balcony with weekly watering plans for every season';
const machine = { names: ['nestbox.key', 'garden-plan', 'tomato-grower', 'Letter to bank.odt'], ids: [OTHER_SESSION, OTHER_AGENT], prefixes: ['NESTBOX'] };
const call = (id, input, name = 'Bash') => answer(5, { type: 'tool_use', id, name, input });
const learned = (rows, extra = {}) => learn({
  sources: [{ name: `logs/${SID}.jsonl`, kind: 'log', data: Buffer.from(lines(rows)) }], home: HOME, repo: REPO, terms: ['birdwatch'], machine,
  publicText: '+const port = 3100;\n+feat: idempotent task creation', ownIds: new Set([SID, 'abc']), ...extra,
});
const whole = (rows, extra) => {
  const knowledge = learned(rows, extra); const c = cleaner({ machine: knowledge });
  return { knowledge, out: rows.map((r) => c.line(JSON.stringify(r), 'a')), cleaner: c };
};

const LISTINGS = {
  'home folder': ['ls -la ~', 'nestbox.key\nsomething unknown.doc\nrandom-thing'],
  'home folder by its full path': [`cd ${REPO}; ls ${HOME}/Documents | head`, 'garden-plan\nsomething unknown'],
  'home folder from a script': ["node -e 'console.log(fs.readdirSync(os.homedir()))'", 'something unknown'],
  containers: ["docker ps -a --format '{{.Names}} {{.Status}}'", 'unknown-thing-1 Up 3 days\nexchange-load-api-1 Up 2 minutes'],
  images: ['docker images', 'unknown/thing latest 123'],
  volumes: ['docker volume ls -q', 'unknown_thing-data'],
  programs: ['lsof -nP -iTCP -sTCP:LISTEN | sort', 'chessgame 127.0.0.1:99'],
  processes: ['ps aux | head', 'me 1 /opt/unknown/thing'],
  settings: ['cat ~/.claude/settings.json', '{"x":"unknown thing"}'],
  'git settings': ['git config --global -l', 'alias.thing=unknown'],
  environment: ['env | sort', 'THING=unknown'],
  'raw logs': [`head -3 ${HOME}/.claude/projects/-x/y.jsonl`, 'unknown thing'],
  'the archive': ['tar -xzOf agent-sessions/agent-sessions.tar.gz agent-sessions/README.md', 'unknown thing'],
};
for (const [kind, [command, output]] of Object.entries(LISTINGS)) {
  test(`replaced as a whole: ${kind}`, () => {
    const rows = [call('toolu_1', { command }), { ...result(6, 'toolu_1', output), toolUseResult: { stdout: output, stderr: '', interrupted: false } }];
    const { out } = whole(rows); const row = JSON.parse(out[1]);
    for (const text of [row.message.content[0].content, row.toolUseResult.stdout]) {
      assert.match(text, /^\[УДАЛЕНО: результат со сведениями о компьютере \(.+\), \d+ знаков\]/);
      assert.ok(!/unknown|chessgame|THING|nestbox|garden/i.test(text), text);
    }
    if (kind === 'containers') assert.match(row.message.content[0].content, /\nexchange-load-api-1 Up 2 minutes$/);
    assert.equal(row.message.content[0].tool_use_id, 'toolu_1');
    assert.equal(row.toolUseResult.interrupted, false);
  });
}

test('a listing is recognised by its content when the command does not tell', () => {
  for (const output of [
    'nestbox.key\ngarden-plan\ntomato-grower\nother unknown', 'CONTAINER ID   IMAGE   COMMAND\n1234 unknown', JSON.stringify({ sessionId: OTHER_SESSION, x: 'unknown' }),
  ]) {
    const { out } = whole([call('toolu_1', { command: './x.sh' }), result(6, 'toolu_1', output)]);
    assert.ok(!out[1].includes('unknown') && out[1].includes('результат со сведениями'), output);
  }
});

test('an ordinary result stays, and lines of this project stay in a mixed one', () => {
  const same = result(6, 'toolu_1', 'Tests  717 passed (717)\nconst a = 1;');
  assert.deepEqual(JSON.parse(whole([call('toolu_1', { command: 'npm test' }), same]).out[1]), same);
  const mixed = whole([call('toolu_1', { command: 'git log --oneline; docker ps' }), result(6, 'toolu_1', '1234abc feat: idempotent task creation\nconst port = 3100;\nzzz unknown')]);
  assert.match(JSON.parse(mixed.out[1]).message.content[0].content, /знаков\]\n1234abc feat: idempotent task creation\nconst port = 3100;$/);
});

test('scripts that list, their output files and long saved results are covered', () => {
  const rows = [
    call('toolu_1', { command: "cat > /tmp/look.mjs <<'E'\nimport os from 'node:os'; list(os.homedir());\nE\nnode /tmp/look.mjs" }), result(6, 'toolu_1', 'unknown one'),
    call('toolu_2', { command: 'node /tmp/look.mjs | head' }), { ...result(7, 'toolu_2', 'unknown two'), toolUseResult: { stdout: 'unknown two', persistedOutputPath: '/x/tool-results/b12345678.txt' } },
    call('toolu_3', { command: 'docker ps > /tmp/ps-before.txt' }), result(8, 'toolu_3', 'ok'),
    call('toolu_4', { command: 'sort /tmp/ps-before.txt' }), result(9, 'toolu_4', 'unknown four'),
    call('toolu_5', { file_path: '/x/tool-results/b12345678.txt' }, 'Read'), result(10, 'toolu_5', 'unknown five'),
  ];
  const { out, cleaner: c } = whole(rows);
  assert.ok(!out.join('\n').includes('unknown'), out.join('\n'));
  assert.ok(!c.output('unknown six', 'f', 'b12345678.txt').includes('unknown'));
});

test('a command that searches the computer, or names something of it, is replaced', () => {
  for (const command of [`grep -r tomato ${HOME}/.claude/projects`, 'for w in garden-plan x; do grep $w a; done', 'echo $NESTBOX_AGENT_PORT', "cat > /tmp/a.mjs <<'E'\nhomedir()\nE"]) {
    const row = JSON.parse(whole([call('toolu_1', { command })]).out[0]);
    assert.match(row.message.content[0].input.command, /^\[УДАЛЕНО: команда со сведениями о компьютере \(.+\), \d+ знаков\]$/, command);
  }
  const plain = call('toolu_1', { command: `cd ${REPO}; npm test; docker ps` });
  assert.match(whole([plain]).out[0], /npm test; docker ps/);
});

test('later quotations are replaced, the rest of the message stays', () => {
  const said = [
    'Your container birdwatch-db is still up.', 'It is nestbox.key2 again.', 'See "Letter to bank.odt" there.', 'The hook uses NESTBOX_PANE_KEY here.',
    `The log of ${OTHER_SESSION} is foreign.`, `Agent ${OTHER_AGENT} is foreign.`, 'unknown-other-1 Up 3 days',
  ];
  for (const s of said) {
    const { out } = whole([{ type: 'assistant', message: { content: [{ type: 'text', text: `Tests pass.\n${s}\nCommit is ready.` }] } }]);
    assert.equal(JSON.parse(out[0]).message.content[0].text, 'Tests pass.\n[УДАЛЕНО: сведения о компьютере]\nCommit is ready.', s);
  }
});

test('a cut piece of a skill description is found without the heading of the list', () => {
  const listing = { type: 'attachment', attachment: { type: 'skill_listing', content: `- tomato-grower: ${SAYING}`, names: ['tomato-grower'] } };
  const piece = { type: 'user', message: { content: `x ${SAYING.slice(9, 60)} y` } };
  const { out } = whole([listing, piece]);
  assert.ok(!out.join('').includes('balcony'));
});

test('hook commands go, in an attachment and in a cut quotation', () => {
  const text = 'if [ -z "${HOME-}" ]; then case "${OSTYPE-}" in msys*) echo $NESTBOX_PORT;; esac; fi';
  for (const t of [text, text.slice(0, 40), JSON.stringify({ command: text }).slice(0, 60)]) assert.ok(!whole([{ type: 'user', message: { content: `## x ${t}` } }]).out[0].includes('-z'), t);
});

// The rules of the second check, each on its own.
const facts = {
  literals: [{ text: 'garden-plan', kind: 'file or folder of the owner', word: true }], isPublic: (v) => v === 'demopassword', ownIds: [SID], foreignIds: [OTHER_SESSION, OTHER_AGENT],
  sayings: ['tomatoes on the balcony with weekly'], repoPlace: 'Documents/repo',
};
const seen = (text, name = 'a.txt') => checkArchive([{ name, data: Buffer.from(text) }], facts).map((f) => f.kind);
const FOUND = {
  'a path in the home folder': ['/Users/[пользователь]/nestbox.key', 'path in the home folder'],
  'a path after a tilde': ['cat ~/private/nestbox.key', 'path in the home folder'],
  'a hook command': ['if [ -z "${HOME-}" ]; then', 'hook command'],
  'a description of a skill': [`x ${SAYING} y`, 'description of a private skill'],
  'a foreign session': [`log ${OTHER_SESSION}`, 'session of another project'],
  'an unknown session next to its word': ['sessionId: 88888888-8888-4888-8888-888888888888', 'session of another project'],
  'a foreign agent': [`agent ${OTHER_AGENT}`, 'session of another project'],
  'a name in hex': [Buffer.from('see garden-plan here').toString('hex'), 'file or folder of the owner'],
  'a name in percent-encoding': ['?q=%67arden%2Dplan', 'file or folder of the owner'],
  'an address in percent-encoding': [encodeURIComponent(MAIL), 'email'],
  'an organisation id in a sentence': [`the organization of the user is ${ORG} now`, 'account or organisation id'],
  'a password of letters only': [j('password: "', 'correcthorsebattery"'), 'password'],
  'a spoken password of letters': [j('the password is ', 'correcthorsebattery'), 'password'],
  'a password of digits only': [j('password = ', '"4815162342"'), 'password'],
  'a name with a digit attached': ['garden-plan2', 'file or folder of the owner'],
  'one foreign program': ['node 127.0.0.1:3100\nchessgame 127.0.0.1:99', 'another program'],
  'a foreign container': ['unknown-thing-1 Up 3 days', 'container'],
};
for (const [what, [text, kind]] of Object.entries(FOUND)) {
  test(`the second check finds ${what}`, () => {
    assert.ok(seen(text).includes(kind), seen(text).join());
    assert.ok(seen(JSON.stringify({ a: JSON.stringify({ b: text }) }), 'a.json').includes(kind), 'nested');
  });
}
test('the second check reads a text under the name signature', () => {
  assert.deepEqual(seen(JSON.stringify({ signature: `mail ${MAIL}` }), 'a.json'), ['email']);
  assert.deepEqual(seen(JSON.stringify({ signature: `${'long text '.repeat(30)}${MAIL}` }), 'a.json'), ['email']);
  assert.deepEqual(seen(JSON.stringify({ signature: 'Ab1/'.repeat(60) }), 'a.json'), []);
});
test('the second check leaves this project alone', () => {
  for (const t of [
    '/Users/[пользователь]/Documents/repo/src/a.ts', '/Users/[пользователь]/.nvm/versions/node', 'node 127.0.0.1:3100\npostgres [::1]:5432', 'exchange-load-api-1 Up 3 minutes',
    `"sessionId":"${SID}"`, 'password: string;', 'password: "demopassword"', 'the session 88888888-8888-4888-8888-888888888888', '?q=%D0%B0',
  ]) assert.deepEqual(seen(t), [], t);
});

test('an empty list of private terms is refused', () => {
  const s = stage();
  writeFileSync(join(s.out, 'private-terms.txt'), '# nothing\n\n');
  assert.throws(() => pack(options(s)), /empty/);
});

test('CLI: the pack stops when the computer cannot be asked, unless that is allowed', () => {
  const cli = fileURLToPath(new URL('./pack.mjs', import.meta.url));
  for (const [source, spoil] of [
    ['docker', (s) => writeFileSync(join(s.home, 'bin/docker'), '#!/bin/sh\nexit 1\n')],
    ['account', (s) => writeFileSync(join(s.home, '.claude.json'), '{')],
    ['settings', (s) => writeFileSync(join(s.home, '.claude/settings.json'), '{')],
  ]) {
    const s = stage(); computer(s); spoil(s);
    const run = (...args) => spawnSync(process.execPath, [cli, '--repo', s.repo, '--logs', s.logs, ...args], { encoding: 'utf8', env: s.env });
    const stopped = run();
    assert.equal(stopped.status, 1); assert.match(stopped.stderr, new RegExp(`cannot read: ${source}`));
    assert.match(stopped.stderr, /WARNING: no --repo-url/);
    const allowed = run('--allow-missing', source, '--repo-url', 'https://example.com/x.git');
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.ok(!/no --repo-url/.test(allowed.stderr));
    if (source === 'docker') assert.match(allowed.stderr, /knows no names of the kind "container, image or volume"/);
    assert.match(allowed.stdout, /searched +\d+ {2}account/);
    assert.ok(!CORE.some((c) => (allowed.stdout + allowed.stderr).replaceAll(s.home, '').includes(c)));
  }
});

test('the guide names the weekly limit and the child started by a skill', () => {
  const s = stage();
  appendFileSync(join(s.logs, SID, 'subagents', 'agent-abc.jsonl'), lines([
    { type: 'assistant', timestamp: at(30), isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429, message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit" }] } },
  ]));
  s.put(join(s.logs, SID, 'subagents', 'agent-abd.jsonl'), lines([{ type: 'user', timestamp: at(31), agentId: 'abd', sessionId: SID, message: { content: 'x' } }]));
  s.put(join(s.logs, SID, 'subagents', 'agent-abd.meta.json'), JSON.stringify({ description: '/code-review' }));
  s.put(join(s.logs, SID, 'subagents', 'agent-abd.forked-skill.json'), JSON.stringify({ skillName: 'code-review' }));
  const text = open(pack(options(s)).archive).get('README.md');
  assert.match(text, /недельный лимит/);
  assert.match(text, /`abd` \(\/code-review\) запущен навыком `code-review`/);
});

test('a folder into which the archive was unpacked counts as the archive', () => {
  const { out } = whole([
    call('toolu_1', { command: 'mkdir /tmp/archive-look; tar -xzf agent-sessions/agent-sessions.tar.gz -C /tmp/archive-look' }), result(6, 'toolu_1', 'ok then'),
    call('toolu_2', { command: 'A=/tmp/archive-look; python3 /tmp/ctx.py $A 5' }), result(7, 'toolu_2', 'unknown thing'),
    call('toolu_3', { command: 'cd /tmp/x/agent-sessions; ls' }), result(8, 'toolu_3', 'unknown thing'),
    call('toolu_4', { command: 'cat scripts/agent-sessions/collect.mjs' }), result(9, 'toolu_4', 'some code'),
  ]);
  assert.ok(!out.join('').includes('unknown thing'));
  assert.ok(out[7].includes('some code'));
});

test('in a session that worked on the logs themselves only lines of this project stay', () => {
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(call(`toolu_a${i}`, { command: `head -1 ${HOME}/.claude/projects/x/${i}.jsonl` }), result(6, `toolu_a${i}`, 'x'));
  rows.push(call('toolu_b', { command: 'python3 /tmp/s.py strange words' }), result(7, 'toolu_b', 'strange thing\nconst port = 3100;'));
  const { out } = whole(rows); const text = out.slice(-2).join('\n');
  assert.ok(!text.includes('strange'), text); assert.ok(text.includes('const port = 3100;'));
});

test('a lookup that found nothing is named, so that it is not taken for a clean result', () => {
  const full = { 'file or folder of the owner': 3, 'container, image or volume': 2, 'private skill': 1, 'phrase from a description of a private skill': 9, 'session of another project': 4 };
  assert.deepEqual(emptyLookups(full), []);
  assert.deepEqual(emptyLookups({ ...full, 'private skill': 0 }), ['private skill']);
  const { 'session of another project': _, ...rest } = full;
  assert.deepEqual(emptyLookups(rest), ['session of another project']);
});
