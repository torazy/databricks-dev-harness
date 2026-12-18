// 作業記録の現在地（枝・HEAD・この作業のコミット・未コミット）と、会話の結び付け（memory.mjs）、
// 応答の終わりの帰属と、応答の中のコミットの後の checkpoint の要求（edit-records.mjs）。一時フォルダーに git の案件を作って確かめる。
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { checkpointSession, claimSession, closeSession, resumeSession, startSession } from '../tools/lib/memory.mjs';
import { stopRecordCheck, trackBaseline, trackEdits } from '../tools/lib/edit-records.mjs';
import { conversationKey, readClaims, sessionCommits, touchConversation } from '../tools/lib/work-claims.mjs';
import { parseFrontmatter, replaceFrontmatterField, sha256 } from '../tools/lib/shared.mjs';

const gitAvailable = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const needsGit = { skip: gitAvailable ? false : 'git がありません' };
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(key)));
function git(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnv() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
async function put(root, path, value) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
}
function commit(root, message, ...paths) {
  git(root, 'add', '--', ...paths);
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

// 会話の ID を環境で渡す（CLI と同じ読み方）。試験の後に元へ戻す。
function asConversation(t, id) {
  const saved = { HARNESS_CONVERSATION_ID: process.env.HARNESS_CONVERSATION_ID, HARNESS_CONVERSATION_PROVIDER: process.env.HARNESS_CONVERSATION_PROVIDER, CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID };
  delete process.env.HARNESS_CONVERSATION_PROVIDER;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  if (id) process.env.HARNESS_CONVERSATION_ID = id; else delete process.env.HARNESS_CONVERSATION_ID;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}

async function fixture(t, { withGit = true } = {}) {
  t.mock.method(console, 'log', () => {});
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-work-ownership-'));
  t.after(async () => {
    assert.ok(root.startsWith(base + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await put(root, 'harness/router.json', { routes: [{ id: 'build' }, { id: 'define' }, { id: 'mock-ui' }, { id: 'improve-harness' }] });
  await put(root, 'product.config.json', { schemaVersion: 1, name: 'demo', displayName: 'demo', initializedAt: '2026-01-01T00:00:00Z' });
  await put(root, '.gitignore', '.harness/runtime/\n');
  await put(root, 'src/app.js', 'export const a = 1;\n');
  if (withGit) {
    git(root, 'init', '-q', '-b', 'main');
    for (const [key, value] of [['user.name', 'harness-test'], ['user.email', 'harness-test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(root, 'config', key, value);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
  }
  return root;
}
const fields = async path => parseFrontmatter(await readFile(path, 'utf8'));
const key = id => conversationKey('claude', id);
const start = (root, title = '注文の更新') => startSession(root, { title, intent: 'improve-harness', objective: title });

test('start・checkpoint・close は枝と HEAD を作業記録に書き、checkpoint と close は記録の塊に現在地の 1 行を足し、会話を結ぶ', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const head0 = git(root, 'rev-parse', 'HEAD');
  const started = await start(root);
  let front = await fields(started.path);
  assert.equal(front.branch, 'main');
  assert.equal(front.head, head0);
  assert.match(await readFile(started.path, 'utf8'), /\nhead: [0-9a-f]{40}\nworktree: \.\n/, 'ひな型の worktree 欄はコロンの後に空白を置く');
  assert.equal(readClaims(root).sessions[started.id].owner, key('conv-a'), 'start の成功で結ぶ');
  assert.equal(readClaims(root).conversations[key('conv-a')].workSession, started.id);

  await put(root, 'src/app.js', 'export const a = 2;\n');
  const head1 = commit(root, '注文の検証を足す', 'src/app.js');
  await put(root, 'src/new.js', 'x\n');
  await checkpointSession(root, { id: started.id, summary: '検証を足した', next: '画面を直す' });
  const text = await readFile(started.path, 'utf8');
  front = parseFrontmatter(text);
  assert.equal(front.head, head1, 'checkpoint で HEAD を書き直す');
  assert.match(text, /## 記録 [^\n]+\n\n- 要約: 検証を足した\n- 現在地: 枝 main・HEAD [0-9a-f]{7}・この作業のコミット 0 件・未コミット 1 件（work\/ の外）\n- 次: 画面を直す\n$/, '現在地は次より前で、塊は次で終わる。帰属していないコミットは数えない。未コミットは work/ の外だけ');
  assert.ok(text.includes(`HEAD ${head1.slice(0, 7)}`));
  // 判断・証拠・止まっている理由がある時も、現在地は要約・判断・証拠の後、次の前。
  await checkpointSession(root, { id: started.id, summary: '要約', decision: '判断', evidence: 'work/evidence/x.md', next: '次の作業', blocker: 'none' });
  assert.match(await readFile(started.path, 'utf8'), /\n- 要約: 要約\n- 判断: 判断\n- 証拠: work\/evidence\/x\.md\n- 現在地: 枝 main・[^\n]+\n- 次: 次の作業\n- 停止理由: none\n$/);

  await closeSession(root, { id: started.id, outcome: 'blocked', summary: '止める' });
  const closed = await readFile(started.path, 'utf8');
  assert.match(closed, /## 終了 [^\n]+\n\n- 結果: 中断（blocked）\n- 要約: 止める\n- 現在地: 枝 main・HEAD [0-9a-f]{7}・[^\n]+\n- 独立した確認: なし（完了ではない）\n$/, 'close も要約の後に現在地');
  assert.equal(parseFrontmatter(closed).status, 'blocked');
});

test('git の無い案件では branch・head を unassigned のまま書き、例外を投げない', async t => {
  const root = await fixture(t, { withGit: false });
  asConversation(t, null);
  const started = await start(root);
  const front = await fields(started.path);
  assert.equal(front.branch, 'unassigned');
  assert.equal(front.head, 'unassigned');
  await checkpointSession(root, { id: started.id, summary: 's', next: 'n' });
  // 枝・HEAD・未コミットのどれも読めず、帰属したコミットも無い時は、示せる物が無いので現在地の行を書かない（記録の塊は要約と次だけ）。
  const text = await readFile(started.path, 'utf8');
  assert.match(text, /## 記録 [^\n]+\n\n- 要約: s\n- 次: n\n$/);
  assert.doesNotMatch(text, /- 現在地: /);
  assert.equal(parseFrontmatter(text).head, 'unassigned');
  await closeSession(root, { id: started.id, outcome: 'blocked', summary: '止める' });
  assert.match(await readFile(started.path, 'utf8'), /- 要約: 止める\n- 独立した確認: なし（完了ではない）\n$/);
  assert.deepEqual(readClaims(root).conversations, {}, '環境に会話の ID が無ければ台帳に書かない');
});

test('失敗した記録の操作では台帳に書かない', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, null);
  const started = await start(root);
  asConversation(t, 'conv-b');
  await assert.rejects(checkpointSession(root, { id: started.id, summary: '次が無い' }));
  await assert.rejects(closeSession(root, { id: started.id, outcome: 'completed', summary: '受領証が無い' }));
  await assert.rejects(claimSession(root, { id: 'no-such-session' }));
  assert.deepEqual(readClaims(root).conversations, {});
});

test('session claim は会話を結び、branch・head だけを書き、status・resume_epoch・last_checkpoint は変えない。閉じた作業記録には使えない', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const started = await start(root);
  let text = replaceFrontmatterField(await readFile(started.path, 'utf8'), 'resume_epoch', 'epoch-1');
  text = replaceFrontmatterField(text, 'head', 'unassigned');
  await writeFile(started.path, text);
  const before = parseFrontmatter(text);
  await put(root, 'src/app.js', 'export const a = 10;\n');
  const head1 = commit(root, '別の変更', 'src/app.js');
  asConversation(t, 'conv-b');
  const claimed = await claimSession(root, { id: started.id });
  const after = await fields(started.path);
  for (const name of ['status', 'resume_epoch', 'last_checkpoint', 'updated']) assert.equal(after[name], before[name], name);
  assert.equal(after.head, head1);
  assert.equal(claimed.claim.bound, true);
  assert.equal(claimed.claim.previousOwner.id, 'conv-a', '前の持ち主を返す');
  const ledger = readClaims(root);
  assert.equal(ledger.sessions[started.id].owner, key('conv-b'));
  assert.equal(ledger.sessions[started.id].history.length, 1);
  assert.equal(ledger.sessions[started.id].history[0].via, 'claim');
  assert.equal(ledger.conversations[key('conv-a')].workSession, null);
  // claim は成功のたびに「引継ぎ」の塊（時刻と前の持ち主の 1 行・現在地の行）を足す。「## 記録」ではないので最後の記録の読み方は変えない。
  const claimedText = await readFile(started.path, 'utf8');
  assert.match(claimedText, /\n## 引継ぎ (\S+)\n\n- 引継ぎ: \1 にこの作業記録を引き継いだ（前の持ち主 claude・応答中・最後に見えた [^）\n]+）\n- 現在地: 枝 main・HEAD [0-9a-f]{7}・[^\n]+\n$/);
  // 枝と HEAD が変わらない claim（同じ会話がもう一度）でも作業記録を書く（hook の予定の確定が更新時刻で確かめられる）。
  await claimSession(root, { id: started.id });
  const again = await readFile(started.path, 'utf8');
  assert.notEqual(again, claimedText, '枝と HEAD が同じでも書く');
  assert.match(again, /- 引継ぎ: \S+ にこの作業記録を引き継いだ（前の持ち主 この会話（持ち主は変わらない））\n/);
  for (const name of ['status', 'resume_epoch', 'last_checkpoint', 'updated']) assert.equal(parseFrontmatter(again)[name], before[name], name);
  await closeSession(root, { id: started.id, outcome: 'blocked', summary: '止める' });
  await assert.rejects(claimSession(root, { id: started.id }), /session resume/);
});

test('1 つの会話が別の作業記録を結ぶと前の結び付けが外れ、前の作業記録のコミットの帰属は残る（memory 経由）', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const first = await start(root, '一つ目');
  const input = { session_id: 'conv-a' };
  await trackBaseline(root, input);
  await put(root, 'src/app.js', 'export const a = 3;\n');
  const sha = commit(root, '一つ目の変更', 'src/app.js');
  await checkpointSession(root, { id: first.id, summary: 's', next: 'n' });
  assert.equal(await stopRecordCheck(root, input), null, 'checkpoint の後は求めない');
  assert.deepEqual(sessionCommits(root, first.id).map(commit => commit.sha), [sha]);
  const second = await start(root, '二つ目');
  const ledger = readClaims(root);
  assert.equal(ledger.sessions[first.id].owner, null, '前の作業記録は持ち主なし');
  assert.equal(ledger.sessions[second.id].owner, key('conv-a'));
  assert.deepEqual(sessionCommits(root, first.id).map(commit => commit.sha), [sha], '帰属は前の作業記録に残る');
});

test('checkpoint の記録の行は、前の記録の後に帰属したコミットと、この応答の中のまだ帰属していないコミットを SHA と件名で示す', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const started = await start(root);
  const input = { session_id: 'conv-a' };
  await trackBaseline(root, input);
  await put(root, 'src/app.js', 'export const a = 4;\n');
  const first = commit(root, '一つ目のコミット', 'src/app.js');
  await put(root, 'work/notes.md', 'memo\n');
  commit(root, '作業記録だけ', 'work/notes.md');
  await checkpointSession(root, { id: started.id, summary: 's', next: 'n' });
  const text = await readFile(started.path, 'utf8');
  assert.ok(text.includes(`この作業のコミット 1 件（${first.slice(0, 7)} 一つ目のコミット）`), text);
  assert.ok(!text.includes('作業記録だけ'), 'work/ だけのコミットは数えない');
});

test('checkpoint の記録の行は、前の記録と同じ秒のコミットも、前の記録の HEAD から今の HEAD までの範囲で数えて落とさない', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const started = await start(root);
  const input = { session_id: 'conv-a' };
  await trackBaseline(root, input);
  // 前の記録の時刻とコミットの時刻を同じ秒に固定する（応答の始まりより後の秒にして、応答の中のコミットとして数えられるようにする）。
  const second = new Date((Math.floor(Date.now() / 1000) + 120) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  await writeFile(started.path, replaceFrontmatterField(await readFile(started.path, 'utf8'), 'last_checkpoint', second));
  await put(root, 'src/app.js', 'export const a = 41;\n');
  git(root, 'add', '--', 'src/app.js');
  const committed = spawnSync('git', ['-C', root, 'commit', '-q', '-m', '同じ秒のコミット'], { encoding: 'utf8', env: { ...gitEnv(), GIT_COMMITTER_DATE: second, GIT_AUTHOR_DATE: second } });
  assert.equal(committed.status, 0, committed.stderr);
  const sha = git(root, 'rev-parse', 'HEAD');
  assert.equal(git(root, 'log', '-1', '--format=%ct'), String(Date.parse(second) / 1000), 'コミットの時刻は記録と同じ秒');
  await checkpointSession(root, { id: started.id, summary: 's', next: 'n' });
  const text = await readFile(started.path, 'utf8');
  assert.ok(text.includes(`この作業のコミット 1 件（${sha.slice(0, 7)} 同じ秒のコミット）`), text);
  // 次の記録は、前の記録の HEAD（このコミット）より後の物だけを数える。
  await checkpointSession(root, { id: started.id, summary: 's2', next: 'n2' });
  const again = (await readFile(started.path, 'utf8')).split('## 記録').at(-1);
  assert.ok(again.includes('この作業のコミット 0 件'), again);
});

test('応答の終わり: 応答の中のコミット（work/ だけの物を除く）を持つ作業記録に帰属させ、まだ未コミットの編集を会話の一覧に残し、コミット・元に戻った物は消す', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const started = await start(root);
  await checkpointSession(root, { id: started.id, summary: 's', next: 'n' });
  const input = { session_id: 'conv-a', cwd: root };
  await trackBaseline(root, input);
  await trackEdits(root, input, 'Write', [join(root, 'src/b.js'), join(root, 'src/c.js')]);
  await put(root, 'src/b.js', 'b\n');
  await put(root, 'src/c.js', 'c\n');
  await put(root, 'src/app.js', 'export const a = 5;\n');
  const code = commit(root, 'コードを直す', 'src/app.js');
  await put(root, 'work/notes.md', 'memo\n');
  const workOnly = commit(root, '記録だけ', 'work/notes.md');
  await stopRecordCheck(root, { ...input, stop_hook_active: true });
  assert.deepEqual(sessionCommits(root, started.id).map(entry => entry.sha), [code], 'work/ だけのコミットは帰属させない');
  assert.ok(!sessionCommits(root, started.id).some(entry => entry.sha === workOnly));
  const entry = () => readClaims(root).conversations[key('conv-a')];
  assert.deepEqual([...entry().dirtyFiles].sort(), ['src/b.js', 'src/c.js']);
  assert.equal(entry().state, 'idle');
  // 次の応答: b をコミットし、c を消す（元に戻した）。一覧から消える。
  await trackBaseline(root, input);
  commit(root, 'b を足す', 'src/b.js');
  await rm(join(root, 'src/c.js'));
  await stopRecordCheck(root, { ...input, stop_hook_active: true });
  assert.deepEqual(entry().dirtyFiles, [], 'コミットされた物・元に戻った物は消える');
});

test('持つ作業記録の無い会話の応答の中のコミットは、持ち主の分からないコミットになる', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, null);
  const input = { sessionId: 'copilot-x', cwd: root };
  await trackBaseline(root, input);
  await put(root, 'src/app.js', 'export const a = 6;\n');
  const sha = commit(root, '持ち主なし', 'src/app.js');
  assert.equal(await stopRecordCheck(root, input), null);
  const ledger = readClaims(root);
  assert.deepEqual(ledger.unattributedCommits.map(entry => entry.sha), [sha]);
  assert.equal(ledger.conversations[conversationKey('copilot', 'copilot-x')].provider, 'copilot', 'Copilot の sessionId の形も読む');
});

test('応答の中のコミットの後に checkpoint が無ければ 1 回だけ止めて求め、同じ HEAD では繰り返さず、checkpoint とその記録のコミットの後には出ない', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const started = await start(root);
  const old = replaceFrontmatterField(await readFile(started.path, 'utf8'), 'last_checkpoint', '2026-01-01T00:00:00Z');
  await writeFile(started.path, old);
  const input = { session_id: 'conv-a', cwd: root };
  await trackBaseline(root, input);
  await put(root, 'src/app.js', 'export const a = 7;\n');
  const sha = commit(root, '画面を直す', 'src/app.js');
  const reason = await stopRecordCheck(root, input);
  assert.match(reason ?? '', new RegExp(`作業記録 ${started.id}（注文の更新）の最後の記録の後にコミットしました（1件: ${sha.slice(0, 7)} 画面を直す）`));
  assert.match(reason, new RegExp(`node tools/harness\\.mjs session checkpoint --id ${started.id} --summary`));
  assert.equal(await stopRecordCheck(root, { ...input, stop_hook_active: true }), null, 'stop hook の続きの終了では求めない');
  // 同じ HEAD の次の応答でも繰り返さない（記録の前のコミットが応答の基準より前でも、同じ HEAD）。
  await trackBaseline(root, input);
  assert.equal(await stopRecordCheck(root, input), null, '同じ HEAD では繰り返さない');
  // 次の応答で、コミットの後に checkpoint し、その記録をコミットすれば求めない。
  await trackBaseline(root, input);
  await put(root, 'src/app.js', 'export const a = 8;\n');
  const second = commit(root, 'もう一度直す', 'src/app.js');
  await checkpointSession(root, { id: started.id, summary: 's', next: 'n' });
  assert.ok((await readFile(started.path, 'utf8')).includes(`${second.slice(0, 7)} もう一度直す`), 'checkpoint の行にこの応答のコミットが出る');
  commit(root, '記録', `work/sessions/${started.id}.md`);
  assert.equal(await stopRecordCheck(root, input), null, 'checkpoint とその記録のコミットの後には出ない');
  assert.deepEqual(sessionCommits(root, started.id).map(entry => entry.sha), [sha, second]);
});

test('結び付いた作業記録が無い・work/ だけのコミットの応答では checkpoint を求めない', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const started = await start(root);
  await writeFile(started.path, replaceFrontmatterField(await readFile(started.path, 'utf8'), 'last_checkpoint', '2026-01-01T00:00:00Z'));
  const input = { session_id: 'conv-a', cwd: root };
  await trackBaseline(root, input);
  await put(root, 'work/notes.md', 'memo\n');
  commit(root, '記録だけ', 'work/notes.md');
  assert.equal(await stopRecordCheck(root, input), null, 'work/ だけのコミット');
  const other = { session_id: 'conv-z', cwd: root };
  await trackBaseline(root, other);
  await put(root, 'src/app.js', 'export const a = 9;\n');
  commit(root, '結び付いていない会話', 'src/app.js');
  assert.equal(await stopRecordCheck(root, other), null, '結び付いた作業記録が無い');
});

test('3 件を超える変更の要求と重なる時は 1 つの止めにまとめる', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const started = await start(root);
  await writeFile(started.path, replaceFrontmatterField(await readFile(started.path, 'utf8'), 'last_checkpoint', '2026-01-01T00:00:00Z'));
  const input = { session_id: 'conv-a', cwd: root };
  await trackBaseline(root, input);
  const names = ['src/m1.js', 'src/m2.js', 'src/m3.js', 'src/m4.js'];
  for (const name of names) await put(root, name, `${name}\n`);
  commit(root, '四つ足す', ...names);
  const reason = await stopRecordCheck(root, input);
  assert.match(reason ?? '', /最後の記録の後にコミットしました/);
  assert.match(reason, /3件を超える変更/);
  assert.equal(reason.match(/利用者にコマンドの実行を頼まないでください。/g).length, 2);
});

test('session resume の振る舞いは変わらない（結び付けも書かない）', needsGit, async t => {
  const root = await fixture(t);
  asConversation(t, 'conv-a');
  const started = await start(root);
  await closeSession(root, { id: started.id, outcome: 'blocked', summary: '止める' });
  const before = readClaims(root);
  const text = await readFile(started.path, 'utf8');
  const resumed = await resumeSession(root, { id: started.id, owner_stopped: true, summary: '再開', expected_revision: sha256(text) });
  assert.equal(resumed.status, 'active');
  assert.deepEqual(readClaims(root), before);
});

// ---- CLI の入口 session claim（決めること 2）----
// harness.mjs は自分の置き場から案件の root を決めるので、tools/ を一時の案件へ写して起動する。会話の ID は環境の
// HARNESS_CONVERSATION_ID・HARNESS_CONVERSATION_PROVIDER だけで渡す（試験を動かす会話の CLAUDE_CODE_SESSION_ID などを受け継がない）。
const repository = fileURLToPath(new URL('..', import.meta.url));
function harnessCli(root, args, conversation) {
  const env = Object.fromEntries(Object.entries(gitEnv()).filter(([name]) => !/^(?:CLAUDE_CODE_SESSION_ID|HARNESS_(?:CONVERSATION_ID|CONVERSATION_PROVIDER|SESSION_ID|LOOP_ID|DRIVE_ID))$/i.test(name)));
  if (conversation) Object.assign(env, { HARNESS_CONVERSATION_ID: conversation.id, HARNESS_CONVERSATION_PROVIDER: conversation.provider ?? 'claude' });
  return spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', env, timeout: 30000 });
}

test('CLI の session claim: 会話を結び、前の持ち主と状態・最後に見えた時刻を JSON で返し、応答中の時だけ先頭に注意を出す。--id が無い・作業記録が無い・閉じている時は非 0', needsGit, async t => {
  const root = await fixture(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  const started = harnessCli(root, ['session', 'start', '--title', '注文の更新', '--intent', 'improve-harness', '--objective', '注文'], { id: 'conv-a' });
  assert.equal(started.status, 0, started.stderr);
  const id = basename(started.stdout.trim().split('\n').pop().trim(), '.md');
  assert.equal(readClaims(root).sessions[id].owner, key('conv-a'), 'CLI の start が環境の会話を結ぶ');
  const path = join(root, 'work/sessions', `${id}.md`);
  const before = await fields(path);

  // 前の持ち主（conv-a）が応答を終えている: 注意は出さず、前の持ち主の状態と時刻を返す。
  await touchConversation(root, { provider: 'claude', id: 'conv-a', state: 'idle' });
  const idle = harnessCli(root, ['session', 'claim', '--id', id], { id: 'conv-b' });
  assert.equal(idle.status, 0, idle.stderr);
  const idleOut = JSON.parse(idle.stdout);
  assert.equal(idleOut.notice, undefined, '応答を終えた持ち主では注意を出さない');
  assert.equal(idleOut.id, id);
  assert.equal(idleOut.path, `work/sessions/${id}.md`);
  assert.equal(idleOut.claim.bound, true);
  assert.equal(idleOut.claim.previousOwner.id, 'conv-a');
  assert.equal(idleOut.claim.previousOwner.state, 'idle');
  assert.ok(idleOut.claim.previousOwner.lastSeen, '最後に見えた時刻を返す');
  let ledger = readClaims(root);
  assert.equal(ledger.sessions[id].owner, key('conv-b'));
  assert.equal(ledger.sessions[id].history.at(-1).via, 'claim');
  assert.equal(ledger.conversations[key('conv-a')].workSession, null, '前の持ち主の結び付けは外れる');
  const after = await fields(path);
  for (const name of ['status', 'resume_epoch', 'last_checkpoint', 'updated']) assert.equal(after[name], before[name], name);

  // 前の持ち主（conv-b）が応答中: 出力の先頭（JSON の最初の欄）に注意を出す。
  const busy = harnessCli(root, ['session', 'claim', '--id', id], { id: 'conv-a' });
  assert.equal(busy.status, 0, busy.stderr);
  const busyOut = JSON.parse(busy.stdout);
  assert.equal(Object.keys(busyOut)[0], 'notice');
  assert.match(busyOut.notice, /^注意: 前の持ち主の会話（claude）は応答中です/);
  assert.match(busyOut.notice, /（最後に見えた \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC）/, '最後に見えた時刻は開始時の文と同じ UTC の形（ISO のままにしない）');
  assert.equal(busyOut.claim.previousOwner.id, 'conv-b');
  assert.equal(busyOut.claim.previousOwner.state, 'responding');
  assert.equal(readClaims(root).sessions[id].owner, key('conv-a'));

  // 失敗は非 0 で短い理由。台帳は変えない。
  ledger = readClaims(root);
  const missing = harnessCli(root, ['session', 'claim'], { id: 'conv-c' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--id/);
  const unknown = harnessCli(root, ['session', 'claim', '--id', 'no-such-session'], { id: 'conv-c' });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Session not found/);
  const closed = harnessCli(root, ['session', 'close', '--id', id, '--outcome', 'blocked', '--summary', '止める'], { id: 'conv-a' });
  assert.equal(closed.status, 0, closed.stderr);
  ledger = readClaims(root);
  const reopened = harnessCli(root, ['session', 'claim', '--id', id], { id: 'conv-c' });
  assert.notEqual(reopened.status, 0);
  assert.match(reopened.stderr, /session resume/);
  assert.deepEqual(readClaims(root), ledger, '失敗した claim は台帳に書かない');
  assert.equal(readClaims(root).conversations[key('conv-c')], undefined);
});
