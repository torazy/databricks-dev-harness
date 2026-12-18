// 会話の持ち主の台帳（tools/lib/work-claims.mjs）の契約。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import {
  CLAIM_LIMITS, STALE_MS, bindConversation, boundConversation, conversationFromEnv, conversationFromHookInput, conversationKey, conversationState,
  dirtyByOthers, noteCheckpointRequest, ownerOf, readClaims, recordResponseEnd, sessionCommits, touchConversation,
} from '../tools/lib/work-claims.mjs';

async function fixture(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-work-claims-'));
  t.after(async () => {
    assert.ok(root.startsWith(base + sep));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}
const ledgerPath = root => join(root, '.harness/runtime/claims/ledger.json');
const sha = n => String(n).repeat(40).slice(0, 40);
const T0 = '2026-12-08T00:00:00.000Z';
const later = minutes => new Date(Date.parse(T0) + minutes * 60_000).toISOString();

test('会話のキーは provider ごとに区別し、ID が空なら null', () => {
  assert.equal(conversationKey('claude', ''), null);
  assert.equal(conversationKey('claude', undefined), null);
  assert.equal(conversationKey('claude', 'x'.repeat(CLAIM_LIMITS.idLength + 1)), null);
  assert.match(conversationKey('claude', 'abc'), /^[0-9a-f]{32}$/);
  assert.equal(conversationKey('claude', 'abc'), conversationKey('claude', 'abc'), '同じ会話は同じキー');
  assert.notEqual(conversationKey('claude', 'abc'), conversationKey('copilot', 'abc'), 'provider が違えば別の会話');
});

test('環境の会話: 試験用の HARNESS_CONVERSATION_ID を優先し、無ければ CLAUDE_CODE_SESSION_ID、どちらも無ければ null', () => {
  assert.deepEqual(conversationFromEnv({ CLAUDE_CODE_SESSION_ID: 'c1' }), { provider: 'claude', id: 'c1' });
  assert.deepEqual(conversationFromEnv({ CLAUDE_CODE_SESSION_ID: 'c1', HARNESS_CONVERSATION_ID: 'h1' }), { provider: 'claude', id: 'h1' });
  assert.deepEqual(conversationFromEnv({ HARNESS_CONVERSATION_ID: 'h1', HARNESS_CONVERSATION_PROVIDER: 'copilot' }), { provider: 'copilot', id: 'h1' });
  assert.equal(conversationFromEnv({}), null);
  assert.equal(conversationFromEnv({ CLAUDE_CODE_SESSION_ID: '  ' }), null);
});

test('環境の会話: 無人の子（HARNESS_DRIVE_ID か HARNESS_LOOP_ID がある）では、受け継いだ会話の ID があっても null', () => {
  assert.equal(conversationFromEnv({ CLAUDE_CODE_SESSION_ID: 'parent', HARNESS_DRIVE_ID: 'drive-1' }), null);
  assert.equal(conversationFromEnv({ CLAUDE_CODE_SESSION_ID: 'parent', HARNESS_LOOP_ID: 'loop-1' }), null);
  assert.equal(conversationFromEnv({ HARNESS_CONVERSATION_ID: 'h1', HARNESS_DRIVE_ID: 'drive-1' }), null);
  assert.deepEqual(conversationFromEnv({ CLAUDE_CODE_SESSION_ID: 'parent', HARNESS_DRIVE_ID: '', HARNESS_LOOP_ID: '  ' }), { provider: 'claude', id: 'parent' }, '空の値は無人の印とみなさない');
});

test('hook の入力の会話: Claude Code の session_id と Copilot の sessionId', () => {
  assert.deepEqual(conversationFromHookInput({ session_id: 's1' }), { provider: 'claude', id: 's1' });
  assert.deepEqual(conversationFromHookInput({ sessionId: 's2' }), { provider: 'copilot', id: 's2' });
  assert.equal(conversationFromHookInput({}), null);
});

test('台帳が無い・壊れている時は空の台帳として読み、例外を投げない', async t => {
  const root = await fixture(t);
  const empty = { schemaVersion: 1, conversations: {}, sessions: {}, unattributedCommits: [] };
  assert.deepEqual(readClaims(root), empty);
  await mkdir(join(root, '.harness/runtime/claims'), { recursive: true });
  await writeFile(ledgerPath(root), '{壊れた');
  assert.deepEqual(readClaims(root), empty);
  assert.equal(ownerOf(root, 'w1'), null);
  assert.deepEqual(sessionCommits(root, 'w1'), []);
  assert.deepEqual(dirtyByOthers(root, { provider: 'claude', id: 'a' }, 'src/a.js'), []);
  // 壊れた台帳の上にも書ける（書き直す）。
  await touchConversation(root, { provider: 'claude', id: 'a', state: 'responding', now: T0 });
  assert.equal(Object.keys(readClaims(root).conversations).length, 1);
});

test('結び付け: 1 会話 1 作業記録。別の作業記録を結ぶと前の結び付けが外れ、帰属したコミットは前の作業記録に残る', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' };
  const first = await bindConversation(root, { ...a, workSession: 'w1', via: 'start', now: T0 });
  assert.deepEqual(first, { previousOwner: null, previousWorkSession: null });
  assert.equal(ownerOf(root, 'w1', T0).id, 'conv-a');
  await recordResponseEnd(root, { ...a, commits: [{ sha: sha(1), subject: '一つ目' }], dirtyFiles: ['src/a.js'], now: later(1) });
  const second = await bindConversation(root, { ...a, workSession: 'w2', via: 'claim', now: later(2) });
  assert.equal(second.previousWorkSession, 'w1');
  assert.equal(second.previousOwner, null);
  assert.equal(ownerOf(root, 'w1', later(2)), null, '前の作業記録は持ち主なし');
  assert.equal(ownerOf(root, 'w2', later(2)).key, conversationKey('claude', 'conv-a'));
  assert.deepEqual(sessionCommits(root, 'w1').map(commit => commit.sha), [sha(1)], 'コミットの帰属は前の作業記録に残る');
  // 決めること 2: 未コミットの編集の帰属も前の作業記録に残る（会話の一覧から作業記録の側へ移し、結び直した先の物として数えない）。
  const ledger = readClaims(root);
  assert.deepEqual(ledger.conversations[conversationKey('claude', 'conv-a')].dirtyFiles, [], '結び直した会話の一覧は空になる');
  assert.deepEqual(ledger.sessions.w1.dirtyFiles, ['src/a.js'], '未コミットの一覧は前の作業記録の側に残る');
  assert.deepEqual(ledger.sessions.w2.dirtyFiles, []);
});

test('結び直しの未コミット: 前の作業記録の側に移した一覧は、持ち主の無い物として重なりの確認では数えず、今は未コミットでない物は応答の終わりで除く', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' }, b = { provider: 'claude', id: 'conv-b' };
  await bindConversation(root, { ...a, workSession: 'w1', now: T0 });
  await recordResponseEnd(root, { ...a, dirtyFiles: ['src/a.js', 'src/b.js'], now: later(1) });
  assert.equal(dirtyByOthers(root, b, 'src/a.js', later(1)).length, 1, '結び直す前は別の会話の未コミット');
  await bindConversation(root, { ...a, workSession: 'w2', now: later(2) });
  assert.deepEqual(dirtyByOthers(root, b, 'src/a.js', later(2)), [], '作業記録の側に移した物は止めない');
  assert.deepEqual(dirtyByOthers(root, a, 'src/a.js', later(2)), [], '元の会話自身も止めない');
  // 同じ会話が w2 でまた同じファイルを編集すれば、その会話の一覧に入り、別の会話からは数える。
  await recordResponseEnd(root, { ...a, dirtyFiles: ['src/c.js'], now: later(3) });
  assert.deepEqual(readClaims(root).sessions.w1.dirtyFiles, ['src/a.js', 'src/b.js'], 'stillDirty が無い（git を読めない）時は残す');
  await recordResponseEnd(root, { ...a, dirtyFiles: ['src/c.js'], stillDirty: path => path === 'src/b.js', now: later(4) });
  assert.deepEqual(readClaims(root).sessions.w1.dirtyFiles, ['src/b.js'], 'コミットされた・元に戻った物は除く');
  assert.deepEqual(readClaims(root).conversations[conversationKey('claude', 'conv-a')].dirtyFiles, ['src/c.js']);
});

test('引き継ぎの未コミット: 別の会話が作業記録を引き継ぐと、前の持ち主の未コミットはその作業記録の側に移り、引き継いだ会話の編集を止めない', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' }, b = { provider: 'claude', id: 'conv-b' };
  await bindConversation(root, { ...a, workSession: 'w1', now: T0 });
  await recordResponseEnd(root, { ...a, dirtyFiles: ['src/a.js'], now: later(1) });
  await bindConversation(root, { ...b, workSession: 'w1', via: 'claim', now: later(2) });
  const ledger = readClaims(root);
  assert.deepEqual(ledger.sessions.w1.dirtyFiles, ['src/a.js']);
  assert.deepEqual(ledger.conversations[conversationKey('claude', 'conv-a')].dirtyFiles, []);
  assert.deepEqual(dirtyByOthers(root, b, 'src/a.js', later(2)), [], '重なりの理由の文が勧める session claim で止まらなくなる');
});

test('Copilot の 2 か所の hook: 結び付けが別の provider のキーにあっても、同じ会話の id の応答の終わりのコミットと未コミットはその作業記録に帰属する', async t => {
  const root = await fixture(t);
  for (const [bound, ended] of [['claude', 'copilot'], ['copilot', 'claude']]) {
    const id = `dual-${bound}`, workSession = `w-${bound}`;
    await bindConversation(root, { provider: bound, id, workSession, now: T0 });
    await recordResponseEnd(root, { provider: ended, id, commits: [{ sha: sha(bound === 'claude' ? 4 : 5), subject: 'x' }], dirtyFiles: ['src/x.js'], now: later(1) });
    const ledger = readClaims(root);
    assert.deepEqual(sessionCommits(root, workSession).map(commit => commit.sha), [sha(bound === 'claude' ? 4 : 5)], `${bound} に結び ${ended} で終えた`);
    assert.equal(ledger.sessions[workSession].commits[0].conversation, conversationKey(bound, id), '帰属は結び付けを持つ会話');
    assert.deepEqual(ledger.conversations[conversationKey(bound, id)].dirtyFiles, ['src/x.js'], '未コミットも結び付けを持つ項目に');
    assert.equal(ledger.conversations[conversationKey(bound, id)].state, 'idle');
    assert.equal(ledger.conversations[conversationKey(ended, id)].state, 'idle');
    await noteCheckpointRequest(root, { provider: ended, id, head: sha(6) });
    assert.equal(readClaims(root).conversations[conversationKey(bound, id)].checkpointRequestedHead, sha(6), 'checkpoint を求めた HEAD も同じ項目に');
  }
  assert.deepEqual(readClaims(root).unattributedCommits, [], '持ち主の分からないコミットにしない');
  // 別の id の会話の結び付けは拾わない。
  await recordResponseEnd(root, { provider: 'copilot', id: 'someone-else', commits: [{ sha: sha(7), subject: 'y' }], now: later(2) });
  assert.deepEqual(readClaims(root).unattributedCommits.map(commit => commit.sha), [sha(7)]);
  assert.equal(boundConversation(readClaims(root), 'copilot', 'dual-claude').key, conversationKey('claude', 'dual-claude'));
  assert.equal(boundConversation(readClaims(root), 'copilot', 'nobody'), null);
});

test('別の会話が持つ作業記録を結ぶと、止めずに移し、履歴に { at, from, to, via } を 1 行残し、前の持ち主の状態を返す', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' }, b = { provider: 'copilot', id: 'conv-b' };
  await bindConversation(root, { ...a, workSession: 'w1', via: 'start', now: T0 });
  const moved = await bindConversation(root, { ...b, workSession: 'w1', via: 'claim', now: later(5) });
  assert.equal(moved.previousOwner.id, 'conv-a');
  assert.equal(moved.previousOwner.provider, 'claude');
  assert.equal(moved.previousOwner.state, 'responding', '結んだ直後の前の持ち主は応答中');
  assert.equal(moved.previousOwner.lastSeen, T0);
  const ledger = readClaims(root);
  assert.deepEqual(ledger.sessions.w1.history, [{ at: later(5), from: conversationKey('claude', 'conv-a'), to: conversationKey('copilot', 'conv-b'), via: 'claim' }]);
  assert.equal(ledger.conversations[conversationKey('claude', 'conv-a')].workSession, null, '前の持ち主の結び付けは外れる');
  assert.equal(ownerOf(root, 'w1', later(5)).id, 'conv-b');
  // 前の持ち主が応答を終えていれば idle、応答中のまま STALE_MS を過ぎていれば stale。
  await recordResponseEnd(root, { ...b, now: later(6) });
  assert.equal((await bindConversation(root, { ...a, workSession: 'w1', via: 'claim', now: later(7) })).previousOwner.state, 'idle');
  await touchConversation(root, { ...a, state: 'responding', now: later(8) });
  const stale = later(8 + STALE_MS / 60_000 + 1);
  assert.equal((await bindConversation(root, { ...b, workSession: 'w1', via: 'claim', now: stale })).previousOwner.state, 'stale');
});

test('会話の状態: 応答中・応答を終えた・止まっている（応答中のまま 30 分）', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' };
  await touchConversation(root, { ...a, state: 'responding', now: T0 });
  const entry = () => readClaims(root).conversations[conversationKey('claude', 'conv-a')];
  assert.equal(conversationState(entry(), later(29)), 'responding');
  assert.equal(conversationState(entry(), later(31)), 'stale');
  await touchConversation(root, { ...a, state: 'idle', now: later(31) });
  assert.equal(conversationState(entry(), later(120)), 'idle', '応答を終えた会話は時間が経っても idle');
  await assert.rejects(touchConversation(root, { ...a, state: 'unknown' }));
});

test('応答の終わり: コミットは持つ作業記録へ（重ねて渡しても 1 回）、持たない会話のコミットは持ち主の分からないコミットへ。未コミットの一覧は置き換え', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' }, c = { provider: 'claude', id: 'conv-c' };
  await bindConversation(root, { ...a, workSession: 'w1', now: T0 });
  await recordResponseEnd(root, { ...a, commits: [{ sha: sha(1), subject: 'x' }, { sha: sha(2), subject: 'y' }], dirtyFiles: ['src/a.js', 'src/b.js'], now: later(1) });
  await recordResponseEnd(root, { ...a, commits: [{ sha: sha(2), subject: 'y' }], dirtyFiles: ['src/b.js'], now: later(2) });
  assert.deepEqual(sessionCommits(root, 'w1').map(commit => [commit.sha, commit.subject, commit.conversation]), [[sha(1), 'x', conversationKey('claude', 'conv-a')], [sha(2), 'y', conversationKey('claude', 'conv-a')]]);
  const entry = readClaims(root).conversations[conversationKey('claude', 'conv-a')];
  assert.equal(entry.state, 'idle');
  assert.equal(entry.lastSeen, later(2));
  assert.deepEqual(entry.dirtyFiles, ['src/b.js'], 'コミット・元に戻った物は呼び出し側が除いて渡し、一覧は置き換わる');
  await recordResponseEnd(root, { ...c, commits: [{ sha: sha(3), subject: 'z' }], now: later(3) });
  assert.deepEqual(readClaims(root).unattributedCommits.map(commit => commit.sha), [sha(3)]);
  // 形の崩れたコミットは落とす。
  await recordResponseEnd(root, { ...a, commits: [{ sha: 'not-a-sha', subject: 'bad' }], now: later(4) });
  assert.equal(sessionCommits(root, 'w1').length, 2);
});

test('別の会話の未コミット: 同じ会話は数えず、別の会話（応答を終えた会話も）の一覧にあれば返す', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' }, b = { provider: 'copilot', id: 'conv-b' };
  await bindConversation(root, { ...a, workSession: 'w1', now: T0 });
  await recordResponseEnd(root, { ...a, dirtyFiles: ['src/a.js'], now: later(1) });
  assert.deepEqual(dirtyByOthers(root, a, 'src/a.js', later(2)), [], '同じ会話は数えない');
  assert.deepEqual(dirtyByOthers(root, b, 'src/a.js', later(2)), [{ key: conversationKey('claude', 'conv-a'), provider: 'claude', state: 'idle', lastSeen: later(1), workSession: 'w1' }]);
  assert.deepEqual(dirtyByOthers(root, b, 'src/other.js', later(2)), []);
});

test('別の会話の未コミット: 会話の id が同じなら provider が違っても同じ会話（Copilot の 2 か所の hook）として数えない', async t => {
  const root = await fixture(t);
  await recordResponseEnd(root, { provider: 'claude', id: 'same-conv', dirtyFiles: ['src/a.js'], now: T0 });
  assert.deepEqual(dirtyByOthers(root, { provider: 'copilot', id: 'same-conv' }, 'src/a.js', later(1)), [], 'Copilot の形の hook から見ても同じ会話');
  assert.equal(dirtyByOthers(root, { provider: 'copilot', id: 'other-conv' }, 'src/a.js', later(1)).length, 1, 'id が違えば別の会話');
});

test('台帳の大きさの上限: コミットは作業記録ごとに最新 50 件、履歴は 20 件', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' };
  await bindConversation(root, { ...a, workSession: 'w1', now: T0 });
  const commits = Array.from({ length: 60 }, (_, index) => ({ sha: index.toString(16).padStart(40, '0'), subject: `c${index}` }));
  await recordResponseEnd(root, { ...a, commits, now: later(1) });
  const kept = sessionCommits(root, 'w1');
  assert.equal(kept.length, CLAIM_LIMITS.commitsPerSession);
  assert.equal(kept.at(-1).subject, 'c59', '新しい物を残す');
  for (let index = 0; index < 25; index += 1) await bindConversation(root, { provider: 'claude', id: `conv-${index % 2 ? 'a' : 'b'}`, workSession: 'w1', now: later(2 + index) });
  assert.equal(readClaims(root).sessions.w1.history.length, CLAIM_LIMITS.historyPerSession);
});

test('checkpoint を求めた HEAD を会話に残す', async t => {
  const root = await fixture(t);
  await noteCheckpointRequest(root, { provider: 'claude', id: 'conv-a', head: sha(9) });
  assert.equal(readClaims(root).conversations[conversationKey('claude', 'conv-a')].checkpointRequestedHead, sha(9));
  assert.ok(JSON.parse(await readFile(ledgerPath(root), 'utf8')).schemaVersion === 1);
});

test('会話の状態の更新: 状態が同じで最後に見えた時刻が 1 分より新しい時は台帳を書かない。状態が変わる・1 分を過ぎた・時刻が戻った時は書く', async t => {
  const root = await fixture(t);
  const a = { provider: 'claude', id: 'conv-a' };
  const seen = () => readClaims(root).conversations[conversationKey('claude', 'conv-a')];
  await touchConversation(root, { ...a, state: 'responding', now: T0 });
  const written = await readFile(ledgerPath(root), 'utf8');
  const second = new Date(Date.parse(T0) + 30_000).toISOString();
  assert.equal((await touchConversation(root, { ...a, state: 'responding', now: second })).state, 'responding');
  assert.equal(await readFile(ledgerPath(root), 'utf8'), written, '同じ状態の 30 秒後は書かない');
  await touchConversation(root, { ...a, state: 'idle', now: second });
  assert.equal(seen().state, 'idle', '状態が変われば書く');
  assert.equal(seen().lastSeen, second);
  await touchConversation(root, { ...a, state: 'idle', now: later(2) });
  assert.equal(seen().lastSeen, later(2), '1 分を過ぎれば書く');
  await touchConversation(root, { ...a, state: 'idle', now: T0 });
  assert.equal(seen().lastSeen, T0, '時刻が戻った時も書く');
});

test('別の会話の未コミットの一覧の引き方: dirtyIndexOfOthers は台帳を 1 回読んだ物から、dirtyByOthers と同じ答えを返す', async t => {
  const root = await fixture(t);
  await bindConversation(root, { provider: 'claude', id: 'conv-a', workSession: 'w1', now: T0 });
  await recordResponseEnd(root, { provider: 'claude', id: 'conv-a', dirtyFiles: ['src/App.js', 'src\\lib\\x.js'], now: T0 });
  await recordResponseEnd(root, { provider: 'copilot', id: 'conv-b', dirtyFiles: ['src/App.js'], now: T0 });
  const { dirtyIndexOfOthers } = await import('../tools/lib/work-claims.mjs');
  const self = { provider: 'claude', id: 'conv-b' };
  const lookup = dirtyIndexOfOthers(readClaims(root), self, later(1));
  for (const path of ['src/App.js', 'src/lib/x.js', 'src\\lib\\x.js', 'src/none.js', '']) {
    assert.deepEqual(lookup(path), dirtyByOthers(root, self, path, later(1)), path);
  }
  assert.deepEqual(lookup('src/App.js').map(other => other.workSession), ['w1'], '同じ会話の id（provider 違い）は数えない');
});
