// 開始時の文（workState・renderWorkState）・context --json・依頼ごとの抜き書き（routeFocus）・
// 区切りの案内（stopGuidance）に、会話が持つ作業記録の番・持ち主・現在地を出す。一時フォルダーに git の案件を作り、
// 作業記録 2 件と会話の持ち主の台帳（work-claims.mjs の関数で書く）を用意して確かめる。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { claudeAssistant, claudeHuman } from './helpers/human-route-fixture.mjs';
import { startSession } from '../tools/lib/memory.mjs';
import { bindConversation, recordResponseEnd, touchConversation } from '../tools/lib/work-claims.mjs';
import { deriveTurn, renderRouteFocus, renderWorkState, routeFocus, touchesOverlap, workState, ROUTE_FOCUS_LIMIT } from '../tools/lib/work-state.mjs';
import { stopGuidance } from '../tools/lib/session-usage.mjs';
import { commandResult, parseFrontmatter, replaceFrontmatterField } from '../tools/lib/shared.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const gitAvailable = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const needsGit = { skip: gitAvailable ? false : 'git がありません' };
const gitEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(key))), ...extra });
function git(root, args, extra = {}) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnv(extra) });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
async function put(root, path, value) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
}
// date（ISO）を渡すと、作者と記録の時刻をその秒にする（記録と同じ秒のコミット）。
async function commit(root, message, files, date) {
  for (const [path, content] of Object.entries(files)) await put(root, path, content);
  git(root, ['add', '--', ...Object.keys(files)]);
  git(root, ['commit', '-q', '-m', message], date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {});
  return git(root, ['rev-parse', 'HEAD']);
}

// 会話の ID を環境で渡す（memory.mjs の start が結ぶ）。注目の環境（HARNESS_SESSION_ID）は空にする。
function environment(t) {
  const keys = ['HARNESS_CONVERSATION_ID', 'HARNESS_CONVERSATION_PROVIDER', 'CLAUDE_CODE_SESSION_ID', 'HARNESS_SESSION_ID'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  return id => { if (id) process.env.HARNESS_CONVERSATION_ID = id; else delete process.env.HARNESS_CONVERSATION_ID; };
}

async function fixture(t, { withTools = false } = {}) {
  t.mock.method(console, 'log', () => {});
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-ownership-view-'));
  t.after(async () => {
    assert.ok(root.startsWith(base + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await put(root, 'harness/router.json', { routes: [{ id: 'build' }, { id: 'define' }, { id: 'mock-ui' }, { id: 'improve-harness' }] });
  await put(root, 'product.config.json', { schemaVersion: 1, name: 'demo', displayName: 'demo', initializedAt: '2026-01-01T00:00:00Z' });
  await put(root, '.gitignore', '.harness/runtime/\ntools/\n');
  await put(root, 'src/app.js', 'export const a = 1;\n');
  if (withTools) {
    await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
    for (const file of ['harness.config.json', 'AGENTS.md']) await put(root, file, await readFile(join(repository, file), 'utf8'));
  }
  git(root, ['init', '-q', '-b', 'main']);
  for (const [key, value] of [['user.name', 'harness-test'], ['user.email', 'harness-test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(root, ['config', key, value]);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'init']);
  return root;
}
const A = { provider: 'claude', id: 'conv-a' };
const B = { provider: 'claude', id: 'conv-b' };
const C = { provider: 'copilot', id: 'conv-c' };
const sessionOf = (state, id) => state.sessions.find(session => session.id === id);
function section(text, id) {
  const start = text.indexOf('## ' + id + ' ');
  assert.ok(start >= 0, id + ' の節が無い');
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end < 0 ? undefined : end);
}
async function setFrontmatter(path, fields) {
  let text = await readFile(path, 'utf8');
  for (const [key, value] of Object.entries(fields)) text = replaceFrontmatterField(text, key, value);
  await writeFile(path, text);
}

// 作業記録 2 件（S1 は会話 A、S2 は会話 B）。記録の後に、A が同じ秒のコミットを含む 2 件と未コミット 1 件、B が 1 件、
// 人が端末で 1 件（持ち主の分からない物）、work/ だけのコミット 1 件、誰の物か分からない未コミット 1 件、work/ の未コミット 1 件。
async function scenario(t, options = {}) {
  const asConversation = environment(t);
  const root = await fixture(t, options);
  asConversation(A.id);
  // 題名は ASCII にする（日本語の ID の抜き書きは別の試験で確かめる）。
  const s1 = await startSession(root, { title: 'order update', intent: 'improve-harness', objective: '注文' });
  asConversation(B.id);
  const s2 = await startSession(root, { title: 'stock screen', intent: 'improve-harness', objective: '在庫' });
  asConversation(null);
  const recordedAt = parseFrontmatter(await readFile(s1.path, 'utf8')).last_checkpoint;
  const c1 = await commit(root, '注文の検証を足す', { 'src/order.js': 'v1\n' }, recordedAt);
  const c2 = await commit(root, '注文の画面を直す', { 'src/order.js': 'v2\n' });
  await put(root, 'src/mine.js', 'draft\n');
  const later = new Date(Date.now() + 2000);
  await recordResponseEnd(root, { ...A, commits: [{ sha: c1, subject: '注文の検証を足す' }, { sha: c2, subject: '注文の画面を直す' }], dirtyFiles: ['src/mine.js'], now: later });
  const c3 = await commit(root, '在庫の一覧を足す', { 'src/stock.js': 's\n' });
  await recordResponseEnd(root, { ...B, commits: [{ sha: c3, subject: '在庫の一覧を足す' }], dirtyFiles: [], now: later });
  const c4 = await commit(root, '人が端末で直す', { 'src/app.js': 'export const a = 2;\n' });
  await commit(root, '記録だけ', { 'work/notes.md': 'memo\n' });
  await put(root, 'src/unknown.js', 'x\n');
  await put(root, 'work/scratch.md', 'x\n');
  return { root, s1, s2, c1, c2, c3, c4, recordedAt };
}

test('注目は会話が台帳で持つ作業記録になり、指定（--session）が先に効き、会話が無ければ今のまま未選択', needsGit, async t => {
  const { root, s1, s2 } = await scenario(t);
  const ofA = await workState(root, { conversation: A });
  assert.equal(ofA.focusSessionId, s1.id);
  assert.equal(ofA.focusSource, 'conversation');
  assert.equal(ofA.sessions[0].id, s1.id);
  assert.match(renderWorkState(ofA), new RegExp(`注目: ${s1.id}（この会話が持つ作業記録）`));
  assert.equal((await workState(root, { conversation: B })).focusSessionId, s2.id);
  assert.equal((await workState(root, { session: s2.id, conversation: A })).focusSessionId, s2.id, '指定が先');
  const none = await workState(root, {});
  assert.equal(none.focusSessionId, null);
  assert.match(renderWorkState(none), /注目: 未選択/);
  assert.equal((await workState(root, { conversation: C })).focusSessionId, null, '何も持たない会話は未選択');
});

test('現在地: この作業のコミット（同じ秒も落とさない）とそれ以外の件数、別の作業記録の会話のコミットを混ぜない、未コミットの分け方、work/ を数えない。git は 3 回まで', needsGit, async t => {
  const { root, s1, s2, c1, c2, c3 } = await scenario(t);
  const calls = [];
  const state = await workState(root, { conversation: A, gitRunner: (argv, options) => { calls.push(argv); return commandResult('git', argv, options); } });
  assert.ok(calls.length <= 3, String(calls.length));
  const head = git(root, ['rev-parse', 'HEAD']);
  const one = sessionOf(state, s1.id).position;
  assert.equal(one.recordBranch, 'main');
  assert.equal(one.currentBranch, 'main');
  assert.equal(one.currentHead, head);
  assert.equal(one.inBranch, true);
  assert.equal(one.thisWorkCommitCount, 2, '記録と同じ秒のコミットも数える');
  assert.deepEqual(one.thisWorkCommits.map(commit => commit.sha), [c1.slice(0, 7), c2.slice(0, 7)]);
  assert.deepEqual(one.thisWorkCommits.map(commit => commit.subject), ['注文の検証を足す', '注文の画面を直す']);
  assert.equal(one.otherCommitCount, 2, '別の作業記録の物（c3）と持ち主の分からない物（c4）。work/ だけのコミットは数えない');
  assert.equal(one.thisWorkDirty, 1);
  assert.equal(one.unknownDirty, 1, 'work/ の未コミットは数えない');
  const two = sessionOf(state, s2.id).position;
  assert.equal(two.thisWorkCommitCount, 1);
  assert.deepEqual(two.thisWorkCommits.map(commit => commit.sha), [c3.slice(0, 7)], 'A のコミットを B の作業記録に混ぜない');
  assert.equal(two.otherCommitCount, 3);
  assert.equal(two.thisWorkDirty, 0);
  assert.equal(two.unknownDirty, 1);
  assert.equal(sessionOf(state, s1.id).commitsSinceRecord, 4);
  const text = section(renderWorkState(state), s1.id);
  assert.ok(text.includes(`- 現在地: 記録の時 main ${s1.head.slice(0, 7)} → 今 main ${head.slice(0, 7)}。記録の後のこの作業のコミット 2件（${c1.slice(0, 7)} 注文の検証を足す、${c2.slice(0, 7)} 注文の画面を直す）・それ以外 2件。未コミット: この作業 1件・誰の物か分からない 1件`), text);
  assert.ok(!text.includes('現在地が古い可能性があります'), 'head のある作業記録は今の注意の代わりに現在地と番で示す');
});

test('記録の時の HEAD が今の枝に無い（reset・rebase）時は、そう出して範囲の数を出さない', needsGit, async t => {
  const asConversation = environment(t);
  const root = await fixture(t);
  await commit(root, '捨てる変更', { 'src/app.js': 'export const a = 3;\n' });
  asConversation(A.id);
  const s1 = await startSession(root, { title: '注文', intent: 'improve-harness', objective: '注文' });
  asConversation(null);
  git(root, ['reset', '-q', '--hard', 'HEAD~1']);
  await commit(root, '書き直した変更', { 'src/app.js': 'export const a = 4;\n' });
  const state = await workState(root, { conversation: A });
  const position = sessionOf(state, s1.id).position;
  assert.equal(position.inBranch, false);
  assert.equal(position.thisWorkCommitCount, null);
  assert.equal(position.otherCommitCount, null);
  assert.equal(sessionOf(state, s1.id).commitsSinceRecord, null);
  assert.equal(sessionOf(state, s1.id).commitCountReason, 'record-head-not-in-branch');
  const text = section(renderWorkState(state), s1.id);
  assert.match(text, /記録の時の HEAD が今の枝に無い/);
  assert.doesNotMatch(text, /記録の後のこの作業のコミット/);
});

test('番: 決めること 5 の表の各行（deriveTurn）', () => {
  const idle = { provider: 'claude', state: 'idle', lastSeen: '2026-12-08T00:00:00Z' };
  const responding = { ...idle, state: 'responding' };
  const stale = { ...idle, state: 'stale' };
  assert.equal(deriveTurn({ gate: 'product-intent', gateStatus: 'pending', next: '次', owner: responding, changedAfterRecord: true }).kind, 'human', '人の番が先');
  assert.match(deriveTurn({ gate: 'product-intent', gateStatus: 'pending', next: '次', owner: null }).next, /人が関門（product-intent）を判断する/);
  for (const owner of [idle, stale, null]) {
    const turn = deriveTurn({ gateStatus: 'approved', next: '画面を直す', owner, changedAfterRecord: true });
    assert.equal(turn.kind, 'handoff-risk', JSON.stringify(owner));
    assert.equal(turn.label, '引継ぎ漏れの恐れ');
    assert.equal(turn.next, '記録の後の変更を確かめて checkpoint する。次: 画面を直す');
  }
  assert.equal(deriveTurn({ gateStatus: 'approved', next: 'n', owner: responding, changedAfterRecord: true }).label, 'AI の番（応答中）');
  assert.equal(deriveTurn({ gateStatus: 'approved', next: 'n', owner: responding }).next, 'n');
  assert.equal(deriveTurn({ gateStatus: 'approved', next: 'n', owner: idle }).label, 'AI の番（持ち主の会話で続けられる）');
  assert.equal(deriveTurn({ gateStatus: 'approved', next: 'n', owner: stale }).label, 'AI の番（持ち主なし）');
  assert.equal(deriveTurn({ gateStatus: 'approved', next: 'n', owner: null }).label, 'AI の番（持ち主なし）');
});

test('番（通し）: 引継ぎ漏れの恐れは、持ち主が応答を終えたばかり・止まっている・無しで、コミットと未コミットのどちらでも出る', needsGit, async t => {
  // 応答を終えたばかり（コミットと未コミットの両方）。
  const { root, s1, s2 } = await scenario(t);
  let state = await workState(root, {});
  let one = sessionOf(state, s1.id);
  assert.equal(one.owner.state, 'idle');
  assert.equal(one.turn.kind, 'handoff-risk');
  assert.ok(section(renderWorkState(state), s1.id).includes('- 番: 引継ぎ漏れの恐れ（記録の後の変更を確かめて checkpoint する。次: '), renderWorkState(state));
  assert.match(section(renderWorkState(state), s1.id), /／持ち主: claude・応答を終えた・最後に見えた \S+/);
  // 応答中なら AI の番（応答中）。
  await touchConversation(root, { ...A, state: 'responding' });
  assert.equal(sessionOf(await workState(root, {}), s1.id).turn.kind, 'ai-responding');
  // 止まっている（応答中のまま 30 分を超えて見えない）。未コミットだけでも出る: A のコミットは記録してから（checkpoint 相当の head を今に）。
  await setFrontmatter(s1.path, { head: git(root, ['rev-parse', 'HEAD']) });
  await touchConversation(root, { ...A, state: 'responding', now: new Date(Date.now() - 40 * 60_000) });
  state = await workState(root, {});
  one = sessionOf(state, s1.id);
  assert.equal(one.owner.state, 'stale');
  assert.equal(one.position.thisWorkCommitCount, 0);
  assert.equal(one.position.thisWorkDirty, 1);
  assert.equal(one.turn.kind, 'handoff-risk', '止まっている × 未コミット');
  assert.match(section(renderWorkState(state), s1.id), /持ち主: claude・止まっている/);
  // 止まっている × コミット（未コミットを片付ける）。
  await setFrontmatter(s1.path, { head: s1.head });
  await recordResponseEnd(root, { ...A, dirtyFiles: [] });
  await touchConversation(root, { ...A, state: 'responding', now: new Date(Date.now() - 40 * 60_000) });
  one = sessionOf(await workState(root, {}), s1.id);
  assert.equal(one.position.thisWorkDirty, 0);
  assert.equal(one.turn.kind, 'handoff-risk', '止まっている × コミット');
  // 持ち主が無い × コミット: A が別の作業記録を結ぶと S1 は持ち主なしになり、コミットの帰属は残る。
  await bindConversation(root, { ...A, workSession: s2.id });
  state = await workState(root, {});
  one = sessionOf(state, s1.id);
  assert.equal(one.owner, null);
  assert.equal(one.turn.kind, 'handoff-risk', '持ち主なし × コミット');
  assert.match(section(renderWorkState(state), s1.id), /／持ち主: 無し/);
  // 記録の後に変更が無ければ、持ち主なしの AI の番。
  await setFrontmatter(s1.path, { head: git(root, ['rev-parse', 'HEAD']) });
  assert.equal(sessionOf(await workState(root, {}), s1.id).turn.kind, 'ai-no-owner');
  // 持ち主が応答を終え、変更が無ければ、持ち主の会話で続けられる。
  await setFrontmatter(s2.path, { head: git(root, ['rev-parse', 'HEAD']) });
  await recordResponseEnd(root, { ...A, dirtyFiles: [] });
  assert.equal(sessionOf(await workState(root, {}), s2.id).turn.kind, 'ai-owner-idle');
  // 関門の保留は人の番。
  await setFrontmatter(s2.path, { gate: 'product-intent', gate_status: 'pending' });
  assert.equal(sessionOf(await workState(root, {}), s2.id).turn.label, '人の番');
});

test('持ち主が無く、作業記録を指す会話の未コミットがある時も引継ぎ漏れの恐れ（台帳の形で）', needsGit, async t => {
  const { root, s1 } = await scenario(t);
  // 台帳で S1 の持ち主が外れ、会話 A がまだ S1 を指して未コミットを持つ形（持ち主の欄だけが外れた台帳）。
  const file = join(root, '.harness/runtime/claims/ledger.json');
  const ledger = JSON.parse(await readFile(file, 'utf8'));
  ledger.sessions[s1.id].owner = null;
  ledger.sessions[s1.id].commits = [];
  await writeFile(file, JSON.stringify(ledger));
  const one = sessionOf(await workState(root, {}), s1.id);
  assert.equal(one.owner, null);
  assert.equal(one.position.thisWorkCommitCount, 0);
  assert.equal(one.position.thisWorkDirty, 1);
  assert.equal(one.turn.kind, 'handoff-risk', '持ち主なし × 未コミット');
});

test('context --json に番・持ち主・現在地が出て、開始時の文は 4,000 字に収まる', needsGit, async t => {
  const { root, s1, c1 } = await scenario(t, { withTools: true });
  const result = spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'context', '--json'], { cwd: root, encoding: 'utf8', timeout: 30_000, env: gitEnv({ HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '' }) });
  assert.equal(result.status, 0, result.stderr);
  const one = JSON.parse(result.stdout).sessions.find(session => session.id === s1.id);
  assert.equal(one.turn.kind, 'handoff-risk');
  assert.equal(one.turn.label, '引継ぎ漏れの恐れ');
  assert.equal(one.owner.provider, 'claude');
  assert.equal(one.owner.state, 'idle');
  assert.ok(one.owner.lastSeen);
  assert.equal(one.position.thisWorkCommitCount, 2);
  assert.equal(one.position.thisWorkCommits[0].sha, c1.slice(0, 7));
  assert.equal(one.position.otherCommitCount, 2);
  assert.equal(one.position.thisWorkDirty, 1);
  assert.equal(one.position.unknownDirty, 1);
  for (const provider of ['claude', 'copilot']) {
    const hook = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'context', '--provider', provider], { cwd: root, encoding: 'utf8', input: '{}', timeout: 30_000, env: gitEnv({ HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '' }) });
    assert.equal(hook.status, 0, hook.stderr);
    const context = JSON.parse(hook.stdout).additionalContext;
    assert.ok(Array.from(context).length <= 4000, String(Array.from(context).length));
    assert.match(context, /引継ぎ漏れの恐れ/);
    assert.match(context, /記録の後のこの作業のコミット 2件/);
  }
});

test('head の無い古い作業記録は今の表示（以降のコミット N件と注意）のまま', needsGit, async t => {
  const asConversation = environment(t);
  const root = await fixture(t);
  asConversation(A.id);
  const s1 = await startSession(root, { title: '古い形', intent: 'improve-harness', objective: '古い' });
  asConversation(null);
  const text = (await readFile(s1.path, 'utf8')).replace(/^head: .*\n/m, '').replace(/^branch: .*\n/m, '');
  // 記録は init の後、コミットはその後（秒で分ける。古い数え方は時刻で数える）。
  const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  await writeFile(s1.path, replaceFrontmatterField(text, 'last_checkpoint', iso(Date.now() + 60_000)));
  await commit(root, 'コードを直す', { 'src/app.js': 'export const a = 5;\n' }, iso(Date.now() + 120_000));
  const state = await workState(root, {});
  const one = sessionOf(state, s1.id);
  assert.equal(one.position, null);
  assert.equal(one.commitsSinceRecord, 1);
  const rendered = section(renderWorkState(state), s1.id);
  assert.match(rendered, /以降のコミット 1件/);
  assert.match(rendered, /現在地が古い可能性があります/);
  assert.doesNotMatch(rendered, /- 現在地: /);
});

test('依頼ごとの抜き書き: 会話が持つ作業記録の番と記録の時の枝・HEAD・この作業のコミット数・未コミット数の 1 行を、git を起動せずに上限の中で出す', needsGit, async t => {
  const { root, s1 } = await scenario(t);
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = Object.fromEntries(names.map(name => [name, childProcess[name]]));
  const launched = [];
  for (const name of names) childProcess[name] = (...args) => { launched.push([name, args[0]]); return originals[name](...args); };
  t.after(() => { for (const name of names) childProcess[name] = originals[name]; });
  const focus = await routeFocus(root, { conversation: A });
  const line = renderRouteFocus(focus);
  const without = await routeFocus(root, {});
  for (const name of names) childProcess[name] = originals[name];
  assert.deepEqual(launched, [], 'git を起動しない');
  assert.equal(focus.kind, 'one');
  assert.equal(focus.session.id, s1.id);
  assert.equal(focus.session.ownership.turn.label, '引継ぎ漏れの恐れ');
  assert.equal(focus.session.ownership.commitsAfter, 2);
  assert.equal(focus.session.ownership.dirty, 1);
  assert.ok(line.includes(`／番 引継ぎ漏れの恐れ／記録の時 main ${s1.head.slice(0, 7)}・記録の後のこの作業のコミット 2件・未コミット 1件`), line);
  assert.ok(Array.from(line).length <= ROUTE_FOCUS_LIMIT, String(Array.from(line).length));
  assert.equal(without.kind, 'multiple', '会話が無ければ今のまま（2 件なら件数だけ）');
  assert.equal((await routeFocus(root, { conversation: C })).kind, 'multiple', '何も持たない会話も今のまま');
});

test('依頼ごとの抜き書き: 日本語の題で作った作業記録の ID（slugify が Unicode の文字を残す）でも抜き書きが出る。パスの区切り・「..」を含む ID は読まない', needsGit, async t => {
  const asConversation = environment(t);
  const root = await fixture(t);
  asConversation(A.id);
  const started = await startSession(root, { title: '案件の作業を1単位が最後まで持ち状況が見える', intent: 'improve-harness', objective: '日本語の題' });
  asConversation(null);
  assert.match(started.id, /^\d{8}-\d{6}-\d{3}-案件の作業を1単位が最後まで持ち状況が見える$/);
  const focus = await routeFocus(root, { conversation: A });
  assert.equal(focus.kind, 'one');
  assert.equal(focus.session.id, started.id);
  assert.ok(focus.session.ownership, '会話が持つ作業記録の番と現在地');
  const line = renderRouteFocus(focus);
  assert.ok(line.includes(started.id.slice(0, 30)), line);
  assert.equal((await routeFocus(root, {})).kind, 'one', '会話が無くても 1 件なら読む');
  // ID の形の検査はパスの外を指す形を拒む（作業記録のファイル名から作る ID ではありえないが、frontmatter の id は書き換えられる）。
  for (const bad of ['../outside', 'a/b', 'a\\b', 'a..b', '-lead', '名前 空白', 'C:x']) {
    await writeFile(started.path, replaceFrontmatterField(await readFile(started.path, 'utf8'), 'id', bad));
    await assert.rejects(routeFocus(root, {}), /作業記録の ID を読めません/, bad);
  }
});

test('結び直すと、前の作業記録の未コミットは前の作業記録の物として数え、結び直した先の物にしない（開始時の文・抜き書き）', needsGit, async t => {
  const { root, s1, s2 } = await scenario(t);
  // 会話 A は S1 を持ち src/mine.js を未コミットで持つ。A が S2 を結ぶ（B から引き継ぐ）。
  await bindConversation(root, { ...A, workSession: s2.id, via: 'claim' });
  const state = await workState(root, {});
  assert.equal(sessionOf(state, s1.id).position.thisWorkDirty, 1, '前の作業記録の未コミットのまま');
  assert.equal(sessionOf(state, s1.id).owner, null);
  assert.equal(sessionOf(state, s1.id).turn.kind, 'handoff-risk');
  assert.equal(sessionOf(state, s2.id).position.thisWorkDirty, 0, '結び直した先の物として数えない');
  assert.equal(sessionOf(state, s2.id).position.unknownDirty, 1, '誰の物か分からない物は今のまま');
  const focus = await routeFocus(root, { conversation: A });
  assert.equal(focus.session.id, s2.id);
  assert.equal(focus.session.ownership.dirty, 0);
});

// ---- 区切りの案内（session-usage.mjs の stopGuidance）----
const CONVERSATION = 'b7f3c2a0-1d2e-4f00-9a11-000000000002';
const HUMAN_AT = '2026-12-07T01:00:00.000Z';
const AFTER = '2026-12-07T01:05:00.000Z';
const LATER = '2026-12-07T01:05:30.000Z';
const NOW = new Date('2026-12-07T01:06:00.000Z');
const STARTED = '2026-12-07T00:10:00.000Z';

async function guidanceFixture(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-ownership-guidance-'));
  t.after(async () => {
    assert.ok(root.startsWith(base + sep));
    await rm(root, { recursive: true, force: true });
  });
  // S-OWNED はこの会話が持つ。S-NEWER は最後の checkpoint が新しい（今の推測ならこちらが選ばれる）。
  const record = (id, title, checkpoint) => `---\nid: ${id}\ntitle: ${title}\nstatus: active\ngate_status: approved\nstarted: ${STARTED}\nlast_checkpoint: ${checkpoint}\nbranch: main\nhead: unassigned\n---\n# 作業記録\n`;
  await put(root, 'work/sessions/S-OWNED.md', record('S-OWNED', '売上画面の改修', AFTER));
  await put(root, 'work/sessions/S-NEWER.md', record('S-NEWER', '別の作業', LATER));
  const asks = ['売上の画面はどこにありますか？', '一覧の並び順はどうなっていますか？', '集計の結果はどう見えますか？'];
  const lines = asks.flatMap((ask, index) => [claudeHuman(ask, { timestamp: index === asks.length - 1 ? HUMAN_AT : new Date(Date.parse('2026-12-07T00:20:00.000Z') + index * 60_000).toISOString() }), claudeAssistant('直しました。')]);
  const transcript = join(root, 'transcript.jsonl');
  await writeFile(transcript, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  await put(root, `.harness/runtime/usage/${CONVERSATION}.json`, { schemaVersion: 1, sessionId: CONVERSATION, startedAt: '2026-12-07T00:00:00.000Z',
    context: { latestTokens: 182_000, maxTokens: 182_000, source: 'statusline' }, cost: { totalUsd: 6.4, baselineUsd: 0, estimated: true } });
  return { root, input: { session_id: CONVERSATION, transcript_path: transcript } };
}
const conversation = { provider: 'claude', id: CONVERSATION };
const guide = (root, input, options = {}) => stopGuidance(root, input, { env: {}, now: NOW, pendingCandidates: async () => [], activeDecisionCount: async () => 0, ...options });

test('区切りの案内: 勧め先はこの会話が持つ作業記録で、再開の文は「<作業記録 ID> の続き」', async t => {
  const { root, input } = await guidanceFixture(t);
  await bindConversation(root, { ...conversation, workSession: 'S-OWNED', now: new Date(AFTER) });
  await recordResponseEnd(root, { ...conversation, dirtyFiles: [], now: new Date(AFTER) });
  const message = await guide(root, input, { conversation });
  assert.ok(message, '案内が出る');
  assert.match(message, /新しい会話で『S-OWNED の続き』と送ると、そこから再開できます。/);
  assert.doesNotMatch(message, /別の作業|S-NEWER|先に node tools\/harness\.mjs session checkpoint/);
});

test('区切りの案内: 日本語の作業記録の ID でも勧め先に出る', async t => {
  const { root, input } = await guidanceFixture(t);
  const id = '20261207-001000-000-売上画面の改修';
  await put(root, `work/sessions/${id}.md`, `---\nid: ${id}\ntitle: 売上画面の改修\nstatus: active\ngate_status: approved\nstarted: ${STARTED}\nlast_checkpoint: ${AFTER}\nbranch: main\nhead: unassigned\n---\n# 作業記録\n`);
  await bindConversation(root, { ...conversation, workSession: id, now: new Date(AFTER) });
  const message = await guide(root, input, { conversation });
  assert.match(message ?? '', new RegExp(`新しい会話で『${id} の続き』と送ると`));
});

test('区切りの案内: 記録の後にこの作業のコミットか未コミットがある時は「先に checkpoint する」を添える', async t => {
  for (const kind of ['commit', 'dirty']) {
    await t.test(kind, async t2 => {
      const { root, input } = await guidanceFixture(t2);
      await bindConversation(root, { ...conversation, workSession: 'S-OWNED', now: new Date(AFTER) });
      await recordResponseEnd(root, { ...conversation, commits: kind === 'commit' ? [{ sha: 'abcdef1234567', subject: '集計を直す' }] : [], dirtyFiles: kind === 'dirty' ? ['src/a.js'] : [], now: new Date(LATER) });
      const message = await guide(root, input, { conversation });
      assert.ok(message, '案内が出る');
      assert.match(message, /先に node tools\/harness\.mjs session checkpoint --id S-OWNED で記録してから、新しい会話で『S-OWNED の続き』と送ると/);
    });
  }
});

test('区切りの案内: 会話が作業記録を持っていない時は勧め先を出さない（推測で選ばない）。会話が渡らない時は今の選び方', async t => {
  const { root, input } = await guidanceFixture(t);
  assert.equal(await guide(root, input, { conversation }), null);
  const usage = JSON.parse(await readFile(join(root, `.harness/runtime/usage/${CONVERSATION}.json`), 'utf8'));
  assert.equal(usage.guidance?.lastSuppressed, 'no-claim');
  // 会話が渡らない（hook の外からの呼び出し）時は今のまま、最後の checkpoint が新しい作業記録の題名で勧める。
  const legacy = await guide(root, input);
  assert.match(legacy ?? '', /『別の作業 の続き』/);
});

// ---- 触る範囲の重なり ----
// task のファイルを直接書く（taskRecords が読む欄だけ）。touches は配列。
async function putTask(root, { id, session, touches, status = 'planned' }) {
  const fields = { id, title: id + ' の作業', session, requirement: 'unassigned', architecture: 'unassigned', done_when: 'AC-1', risk: 'low', status,
    depends_on: '[]', evidence: '[]', verifier_evidence: 'none', created: '2026-12-01T00:00:00Z', updated: '2026-12-01T00:00:00Z',
    integration_contract: 'none', integration_release: 'none', integration_environment: 'none', touches: JSON.stringify(touches) };
  await put(root, `work/tasks/${id}.md`, `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join('\n')}\n---\n\n# Task ${id}\n`);
}
// 作業記録 3 件: S1 は会話 A、S2 は会話 B、S3 は持ち主なし。S1 の task は src/order/**、S2 は src/order/stock.js（重なる）と終わった task、S3 は src/order/a.js。
async function overlapScenario(t, options = {}) {
  const asConversation = environment(t);
  const root = await fixture(t, options);
  asConversation(A.id);
  const s1 = await startSession(root, { title: 'order update', intent: 'improve-harness', objective: '注文' });
  asConversation(B.id);
  const s2 = await startSession(root, { title: 'stock screen', intent: 'improve-harness', objective: '在庫' });
  asConversation(null);
  const s3 = await startSession(root, { title: 'no owner', intent: 'improve-harness', objective: '持ち主なし' });
  await putTask(root, { id: 'T-1', session: s1.id, touches: ['src/order/**', 'uc:none', 'screen:none'] });
  await putTask(root, { id: 'T-2', session: s2.id, touches: ['src/order/stock.js'] });
  await putTask(root, { id: 'T-3', session: s2.id, touches: ['src/billing/**'], status: 'cancelled' });
  await putTask(root, { id: 'T-4', session: s3.id, touches: ['src/order/a.js'] });
  return { root, s1, s2, s3, asConversation };
}

test('触る範囲の重なり（touchesOverlap）: ファイル・UC・画面のどれかが交わる値を返し、none・判定できない値は比べず、片側だけのファイルでも UC・画面で比べる', () => {
  assert.deepEqual(touchesOverlap(['src/order/**'], ['src/order/stock.js']).sort(), ['src/order/**', 'src/order/stock.js']);
  assert.deepEqual(touchesOverlap(['src/order/**', 'uc:main.sales.orders'], ['src/stock/**', 'uc:main.sales.orders']), ['uc:main.sales.orders']);
  assert.deepEqual(touchesOverlap(['uc:main.sales.orders'], ['src/a.js', 'uc:main.sales.orders']), ['uc:main.sales.orders'], 'ファイルの宣言が片側に無くても UC で比べる');
  assert.deepEqual(touchesOverlap(['screen:UI-01'], ['screen:UI-01']), ['screen:UI-01']);
  assert.deepEqual(touchesOverlap(['src/order/**'], ['src/stock/**']), []);
  assert.deepEqual(touchesOverlap([], ['src/order/**']), [], 'touches の無い側は比べない');
});

test('触る範囲の重なり: ほかの会話が持つ進行中の作業記録の task の touches と重なると、workState と開始時の文に出す。持ち主の無い作業記録・終わった task・touches の無い task は比べない', needsGit, async t => {
  const { root, s1, s2, s3 } = await overlapScenario(t);
  const state = await workState(root, { all: true });
  const one = sessionOf(state, s1.id);
  assert.deepEqual(one.overlaps.map(overlap => overlap.id), [s2.id], '持ち主の無い S3 は相手にしない');
  assert.deepEqual([...one.overlaps[0].values].sort(), ['src/order/**', 'src/order/stock.js']);
  assert.deepEqual(sessionOf(state, s2.id).overlaps.map(overlap => overlap.id), [s1.id]);
  assert.deepEqual(sessionOf(state, s3.id).overlaps.map(overlap => overlap.id), [s1.id], '持ち主の無い作業記録からは、会話が持つ作業記録との重なりを見る');
  const text = section(renderWorkState(state), s1.id);
  assert.ok(text.includes('- 重なり: stock screen（' + s2.id + '）と '), text);
  // 終わった・取り消した task は和に入れない（src/billing/** と重なる task を足しても出ない）。
  await putTask(root, { id: 'T-5', session: s1.id, touches: ['src/billing/x.js'] });
  const again = sessionOf(await workState(root, { all: true }), s1.id);
  assert.ok(!again.overlaps.some(overlap => overlap.values.includes('src/billing/**')));
  // touches の無い task だけの作業記録は比べない。
  await putTask(root, { id: 'T-6', session: s2.id, touches: [] });
  assert.equal(sessionOf(await workState(root, { all: true }), s2.id).overlaps.length, 1);
});

test('触る範囲の重なり: session claim・checkpoint の CLI の出力に「重なり: <題（ID）> と <パス>」を出し、止めない（終了 0）', needsGit, async t => {
  const { root, s1, s2 } = await overlapScenario(t, { withTools: true });
  const cli = (args, conversation) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', timeout: 30_000,
    env: gitEnv({ HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '', HARNESS_DRIVE_ID: '', HARNESS_CONVERSATION_ID: conversation }) });
  const claimed = cli(['session', 'claim', '--id', s1.id], 'conv-d');
  assert.equal(claimed.status, 0, claimed.stderr);
  const json = JSON.parse(claimed.stdout);
  assert.equal(json.overlaps.length, 1);
  assert.ok(json.overlaps[0].startsWith('重なり: stock screen（' + s2.id + '）と '), json.overlaps[0]);
  const recorded = cli(['session', 'checkpoint', '--id', s2.id, '--summary', '在庫を直した', '--next', '画面を確かめる'], B.id);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.match(recorded.stdout, /^重なり: order update（.+）と .*src\/order\/\*\*/m);
});
