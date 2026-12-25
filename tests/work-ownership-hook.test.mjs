// hook の各事件での会話の持ち主の台帳の更新と、別の会話の未コミットの編集との重なりの確認。
// 一時フォルダーに git と product.config.json のある案件を作り、tools/agent-hook.mjs を Claude Code の形（session_id）と
// Copilot の形（sessionId）の入力で起動して確かめる。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { bindConversation, conversationKey, readClaims, recordResponseEnd } from '../tools/lib/work-claims.mjs';
import { bindingPlanOf, overlapCheck, promptSessionIds } from '../tools/lib/hook-policy.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROVIDERS = ['claude', 'copilot'];

async function put(root, path, value) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
}
function git(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const sessionText = (id, { title = 'demo', status = 'active' } = {}) => `---\nid: ${id}\ntitle: ${title}\nstatus: ${status}\nintent: build\nprovider: claude\nphase: implement\ngate: product-intent\ngate_status: approved\nrequirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\nplan: unassigned\nupdated: 2026-09-26T00:00:00Z\nlast_checkpoint: 2026-09-26T00:00:00Z\n---\n\n# 作業セッション: ${title}\n\n## 確認済みの状態\n\n- 未確認\n\n## 次の作業\n\n- 未定\n\n## 停止理由と人の判断\n\n- none\n`;

// git と product.config.json のある案件。sessions: { id: { title, status } }。
async function fixture(t, sessions = {}) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, 'harness-work-ownership-hook-'));
  t.after(async () => {
    assert.ok(root.startsWith(base + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  for (const name of ['harness/router.json', 'harness/workloads.json']) await put(root, name, await readFile(join(repository, name), 'utf8'));
  await put(root, 'product.config.json', { schemaVersion: 1, name: 'demo', displayName: 'demo', initializedAt: '2026-01-01T00:00:00Z' });
  await put(root, '.gitignore', '.harness/runtime/\n');
  await put(root, 'src/app.js', 'export const a = 1;\n');
  await put(root, 'src/other.js', 'export const b = 1;\n');
  await put(root, 'docs/product/notes.md', '# メモ\n');
  await put(root, 'AGENTS.md', '# 規約\n');
  for (const [id, options] of Object.entries(sessions)) await put(root, `work/sessions/${id}.md`, sessionText(id, options));
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

// 会話の ID は hook の入力だけから渡す（試験を動かす会話の CLAUDE_CODE_SESSION_ID などを受け継がない）。
const cleanEnv = (extra = {}) => ({ ...process.env, HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '', HARNESS_DRIVE_ID: '', HARNESS_CONVERSATION_ID: '', CLAUDE_CODE_SESSION_ID: '', ...extra });
function hook(root, provider, action, conversation, payload = {}, env = {}) {
  const input = provider === 'claude' ? { session_id: conversation, cwd: root, ...payload } : { sessionId: conversation, cwd: root, ...payload };
  const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), action, '--provider', provider], {
    cwd: root, input: JSON.stringify(input), encoding: 'utf8', timeout: 20000, env: cleanEnv(env),
  });
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.trim().split('\n').find(text => text.startsWith('{') && text !== '{}') ?? result.stdout.trim().split('\n')[0];
  return line ? JSON.parse(line) : {};
}
const editPayload = (provider, path) => provider === 'claude'
  ? { tool_name: 'Write', tool_input: { file_path: path, content: 'x' } }
  : { toolName: 'create', toolArgs: { path, content: 'x' } };
const shellPayload = (provider, command) => provider === 'claude'
  ? { tool_name: 'Bash', tool_input: { command } }
  : { toolName: 'powershell', toolArgs: { command } };
const routePayload = prompt => ({ prompt });
const decisionOf = result => result.permissionDecision ?? result.hookSpecificOutput?.permissionDecision ?? 'none';
const reasonOf = result => result.permissionDecisionReason ?? result.hookSpecificOutput?.permissionDecisionReason ?? '';
const entryOf = (root, provider, id) => readClaims(root).conversations[conversationKey(provider, id)];
const ownerIdOf = (root, workSession) => {
  const ledger = readClaims(root);
  const owner = ledger.sessions[workSession]?.owner;
  return owner ? ledger.conversations[owner]?.id ?? null : null;
};
function cli(root, args, env = {}) {
  return spawnSync(process.execPath, ['tools/harness.mjs', ...args], { cwd: root, encoding: 'utf8', env: cleanEnv(env) });
}
const pendingFiles = async root => readdir(join(root, '.harness/runtime/claims/pending')).catch(() => []);

for (const provider of PROVIDERS) {
  test(`${provider}: 会話の状態は 開始で応答を終えた・依頼と道具の前で応答中・応答の終わり（編集の追跡が無くても）で応答を終えた`, async t => {
    const root = await fixture(t);
    const id = `state-${provider}`;
    hook(root, provider, 'context', id);
    assert.equal(entryOf(root, provider, id).state, 'idle', '開始時に応答を終えたで登録');
    hook(root, provider, 'route', id, routePayload('こんにちは'));
    assert.equal(entryOf(root, provider, id).state, 'responding', '依頼で応答中');
    hook(root, provider, 'stop', id);
    assert.equal(entryOf(root, provider, id).state, 'idle', '編集の無い応答の終わりでも応答を終えた');
    const seen = entryOf(root, provider, id).lastSeen;
    hook(root, provider, 'policy', id, shellPayload(provider, 'git status'));
    const after = entryOf(root, provider, id);
    assert.equal(after.state, 'responding', '道具の前で応答中');
    assert.ok(after.lastSeen >= seen, '最後に見えた時刻が進む');
  });
}

test('台帳が書けなくても hook の出力は変わらない', async t => {
  const root = await fixture(t);
  // 台帳の置き場をファイルにして、台帳の読み書きを失敗させる。
  await put(root, '.harness/runtime/claims', 'not a directory');
  const routed = hook(root, 'claude', 'route', 'broken', routePayload('こんにちは'));
  assert.match(routed.hookSpecificOutput.additionalContext, /推定は実行の許可ではありません/);
  assert.equal(decisionOf(hook(root, 'claude', 'policy', 'broken', editPayload('claude', 'src/app.js'))), 'none');
  assert.deepEqual(hook(root, 'claude', 'stop', 'broken'), {});
});

test('setup していない案件（product.config.json が無い）では台帳を書かない', async t => {
  const root = await fixture(t);
  await rm(join(root, 'product.config.json'));
  hook(root, 'claude', 'route', 'np', routePayload('こんにちは'));
  assert.equal(existsSync(join(root, '.harness/runtime/claims/ledger.json')), false);
});

test('依頼の文の作業記録の ID の判定: ID がそのまま含まれる時だけ。前方一致・ほかの ID の一部・題名では当たらない', () => {
  const names = ['20261208-100000-000-在庫の画面', '20261208-110000-000-売上', '20261208-100000-000-在庫'];
  assert.deepEqual(promptSessionIds('20261208-100000-000-在庫の画面の続き', names), ['20261208-100000-000-在庫の画面'], '長い ID が当たれば、それに含まれる短い ID は数えない');
  assert.deepEqual(promptSessionIds('在庫の画面の続き', names), [], '題名では当たらない');
  assert.deepEqual(promptSessionIds('20261208-100000-000 の続き', names), [], '前方一致では当たらない');
  assert.deepEqual(promptSessionIds('x20261208-110000-000-売上', names), [], '前に英数字が続く時は別の ID の一部');
  assert.deepEqual(promptSessionIds('20261208-110000-000-売上-2 の続き', names), [], '後ろに - が続く時は別の ID の一部');
  assert.deepEqual(promptSessionIds('「20261208-110000-000-売上」の続き', names), ['20261208-110000-000-売上']);
});

for (const provider of PROVIDERS) {
  test(`${provider}: 依頼の文に進行中の作業記録の ID があれば、その会話をその作業記録に結ぶ（題名・前方一致・閉じた作業記録では結ばない）`, async t => {
    const stock = '20261208-100000-000-在庫の画面', sales = '20261208-110000-000-売上', closed = '20261208-120000-000-終わった作業';
    const root = await fixture(t, { [stock]: { title: '在庫の画面' }, [sales]: { title: '売上' }, [closed]: { title: '終わった作業', status: 'completed' } });
    const id = `prompt-${provider}`;
    hook(root, provider, 'route', id, routePayload('在庫の画面の続き'));
    assert.equal(ownerIdOf(root, stock), null, '題名では結ばない');
    hook(root, provider, 'route', id, routePayload('20261208-100000-000 の続き'));
    assert.equal(ownerIdOf(root, stock), null, '前方一致では結ばない');
    hook(root, provider, 'route', id, routePayload(`${closed} の続き`));
    assert.equal(ownerIdOf(root, closed), null, '進行中でない作業記録には結ばない');
    hook(root, provider, 'route', id, routePayload(`${stock}の続き`));
    assert.equal(ownerIdOf(root, stock), id, 'ID で結ぶ');
    assert.equal(entryOf(root, provider, id).workSession, stock);
    hook(root, provider, 'route', id, routePayload(`${stock} と ${sales} を比べて`));
    assert.equal(entryOf(root, provider, id).workSession, stock, '2 つの ID が当たる時は結び替えない');
  });
}

test('Copilot の 2 か所の hook（Claude の形と Copilot の形、同じ会話の id）が同じ依頼を見ても、結び付けは移らず履歴も増えない', async t => {
  const stock = '20261208-100000-000-在庫の画面';
  const root = await fixture(t, { [stock]: { title: '在庫の画面' } });
  hook(root, 'claude', 'route', 'dual', routePayload(`${stock} の続き`));
  hook(root, 'copilot', 'route', 'dual', routePayload(`${stock} の続き`));
  const ledger = readClaims(root);
  assert.equal(ledger.sessions[stock].owner, conversationKey('claude', 'dual'));
  assert.deepEqual(ledger.sessions[stock].history, []);
});

test('Copilot の 2 か所の hook: 結び付けが Claude の形の側にあり、編集の追跡を Copilot の形の側の Stop が先に消費しても、コミットはその作業記録に帰属する', async t => {
  const stock = '20261208-100000-000-在庫の画面';
  const root = await fixture(t, { [stock]: { title: '在庫の画面' } });
  hook(root, 'claude', 'route', 'dual', routePayload(`${stock} の続き`));
  assert.equal(readClaims(root).sessions[stock].owner, conversationKey('claude', 'dual'));
  hook(root, 'copilot', 'policy', 'dual', shellPayload('copilot', 'git status'));
  await put(root, 'src/app.js', 'export const a = 2;\n');
  git(root, 'commit', '-q', '-am', '在庫の画面を直す');
  const sha = git(root, 'rev-parse', 'HEAD').trim();
  hook(root, 'copilot', 'stop', 'dual');
  hook(root, 'claude', 'stop', 'dual');
  const ledger = readClaims(root);
  assert.deepEqual(ledger.sessions[stock].commits.map(commit => commit.sha), [sha], 'Copilot の形の Stop が帰属させる');
  assert.deepEqual(ledger.unattributedCommits, [], '持ち主の分からないコミットにしない');
});

test('結ぶ予定の読み取り: 記録の CLI のコマンドだけ。--id の要る操作で --id が無ければ予定にしない', () => {
  assert.deepEqual(bindingPlanOf('node tools/harness.mjs session checkpoint --id S-1 --summary "a" --next b'), { kind: 'session', verb: 'checkpoint', id: 'S-1' });
  assert.deepEqual(bindingPlanOf('cd app && node tools\\harness.mjs session claim --id=S-2'), { kind: 'session', verb: 'claim', id: 'S-2' });
  assert.deepEqual(bindingPlanOf('node tools/harness.mjs session close --id "S 3" --outcome blocked --summary x'), { kind: 'session', verb: 'close', id: 'S 3' });
  assert.deepEqual(bindingPlanOf('node tools/harness.mjs session start --title "x" --intent define'), { kind: 'new', verb: 'start' });
  assert.deepEqual(bindingPlanOf('node tools/harness.mjs intake create --title x --summary y'), { kind: 'new', verb: 'intake-create' });
  assert.equal(bindingPlanOf('node tools/harness.mjs session checkpoint --summary a --next b'), null, '--id が無い');
  assert.equal(bindingPlanOf('node tools/harness.mjs session checkpoint --id ../x --summary a'), null, 'パスの区切りを含む ID');
  assert.equal(bindingPlanOf('node tools/harness.mjs session list'), null);
  assert.equal(bindingPlanOf('echo node tools/harness.mjs-session start'), null);
});

for (const provider of PROVIDERS) {
  test(`${provider}: 環境に会話の ID が無い時、記録の CLI の予定を残し、次の事件で作業記録の更新を確かめてから結ぶ。失敗したコマンドでは結ばない`, async t => {
    const work = 'S-plan', other = 'S-fail';
    const root = await fixture(t, { [work]: { title: '予定の作業' }, [other]: { title: '失敗する作業' } });
    const id = `plan-${provider}`;
    // 成功する checkpoint: 予定 → CLI（環境に会話の ID は無い） → 応答の終わりで確かめて結ぶ。
    const command = `node tools/harness.mjs session checkpoint --id ${work} --summary "確かめた" --next "次"`;
    hook(root, provider, 'policy', id, shellPayload(provider, command));
    assert.equal((await pendingFiles(root)).length, 1, '予定を残す');
    assert.equal(ownerIdOf(root, work), null, '予定の時点では結ばない');
    const done = cli(root, ['session', 'checkpoint', '--id', work, '--summary', '確かめた', '--next', '次']);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(ownerIdOf(root, work), null, 'CLI は環境に会話の ID が無いので結ばない');
    hook(root, provider, 'stop', id);
    assert.equal(ownerIdOf(root, work), id, '作業記録の更新を確かめて結ぶ');
    assert.equal(readClaims(root).sessions[work].history.length, 0);
    assert.deepEqual(await pendingFiles(root), [], '確定したら予定を消す');

    // 失敗する checkpoint（--next が無い）: 作業記録は更新されないので結ばず、応答の終わりで予定を消す。
    const failing = `node tools/harness.mjs session checkpoint --id ${other} --summary "確かめた"`;
    hook(root, provider, 'policy', id, shellPayload(provider, failing));
    const failed = cli(root, ['session', 'checkpoint', '--id', other, '--summary', '確かめた']);
    assert.notEqual(failed.status, 0);
    hook(root, provider, 'policy', id, shellPayload(provider, 'git status'));
    assert.equal(ownerIdOf(root, other), null, '道具の前で確かめられなければ結ばない');
    hook(root, provider, 'stop', id);
    assert.equal(ownerIdOf(root, other), null, '失敗したコマンドでは結ばない');
    assert.equal(entryOf(root, provider, id).workSession, work, '前の結び付けは変わらない');
    assert.deepEqual(await pendingFiles(root), [], '応答の終わりで予定を消す');
  });
}

test('copilot: session start の予定は、予定の後に新しく作られた作業記録を次の道具の前で確かめて結ぶ', async t => {
  const root = await fixture(t, { 'S-old': { title: '前からある作業' } });
  hook(root, 'copilot', 'policy', 'starter', shellPayload('copilot', 'node tools/harness.mjs session start --title "新しい作業" --intent define --objective "試す"'));
  const started = cli(root, ['session', 'start', '--title', '新しい作業', '--intent', 'define', '--objective', '試す']);
  assert.equal(started.status, 0, started.stderr);
  const created = (await readdir(join(root, 'work/sessions'))).map(name => name.replace(/\.md$/, '')).find(name => name !== 'S-old');
  assert.ok(created);
  hook(root, 'copilot', 'policy', 'starter', shellPayload('copilot', 'git status'));
  assert.equal(ownerIdOf(root, created), 'starter');
  assert.equal(ownerIdOf(root, 'S-old'), null);
});

// 依頼の作成（intake create）は CLI 自身では会話を結ばない（intake.mjs は台帳を書かない）。環境に会話の ID がある Claude Code でも、
// PreToolUse の hook が結ぶ予定を残し、次の事件で新しく作られた作業記録に結ぶ。session start は CLI が環境から結び、hook の確定は
// 同じ会話の結び付けなので何もしない（二重に結んでも履歴は増えない）。
test('claude: 環境に会話の ID があっても、intake create の予定を残し、応答の終わりに新しく作られた作業記録に結ぶ。session start は二重に結んでも害が無い', async t => {
  const root = await fixture(t, { 'S-old': { title: '前からある作業' } });
  await installWorkloadCatalog(root);
  for (const folder of ['harness/schemas', 'harness/templates']) await cp(join(repository, folder), join(root, folder), { recursive: true });
  await put(root, 'harness.config.json', await readFile(join(repository, 'harness.config.json'), 'utf8'));
  const env = { CLAUDE_CODE_SESSION_ID: 'intaker' };
  const command = 'node tools/harness.mjs intake create --title "地域別の売り上げ" --summary "地域別の売り上げを見たい" --tier 2';
  hook(root, 'claude', 'policy', 'intaker', shellPayload('claude', command), env);
  assert.equal((await pendingFiles(root)).length, 1, '環境に会話の ID があっても予定を残す');
  const created = cli(root, ['intake', 'create', '--title', '地域別の売り上げ', '--summary', '地域別の売り上げを見たい', '--tier', '2'], env);
  assert.equal(created.status, 0, created.stderr);
  const session = basename(JSON.parse(created.stdout).session, '.md');
  assert.equal(ownerIdOf(root, session), null, 'intake create の CLI 自身は結ばない');
  hook(root, 'claude', 'stop', 'intaker', {}, env);
  assert.equal(ownerIdOf(root, session), 'intaker', '応答の終わりに新しく作られた作業記録に結ぶ');
  assert.equal(ownerIdOf(root, 'S-old'), null);
  assert.deepEqual(readClaims(root).sessions[session].history, []);
  assert.deepEqual(await pendingFiles(root), [], '確定したら予定を消す');

  // session start: CLI が環境から結び、hook の確定は同じ会話なので履歴を増やさない。
  const startEnv = { CLAUDE_CODE_SESSION_ID: 'starter2' };
  hook(root, 'claude', 'policy', 'starter2', shellPayload('claude', 'node tools/harness.mjs session start --title "二つ目" --intent define --objective "試す"'), startEnv);
  const started = cli(root, ['session', 'start', '--title', '二つ目', '--intent', 'define', '--objective', '試す'], startEnv);
  assert.equal(started.status, 0, started.stderr);
  const second = basename(started.stdout.trim().split('\n').pop().trim(), '.md');
  assert.equal(ownerIdOf(root, second), 'starter2', 'CLI が環境の会話の ID で結ぶ');
  hook(root, 'claude', 'stop', 'starter2', {}, startEnv);
  const ledger = readClaims(root);
  assert.equal(ownerIdOf(root, second), 'starter2');
  assert.deepEqual(ledger.sessions[second].history, [], '二重に結んでも履歴は増えない');
  assert.equal(ownerIdOf(root, session), 'intaker', '別の会話の結び付けは変わらない');
  assert.deepEqual(await pendingFiles(root), []);
});

// session claim も成功のたびに作業記録へ「引継ぎ」の塊を足す（memory.mjs の claimSession）ので、他の記録の操作と同じく更新の時刻で確かめる。
// 失敗した claim（進行中でない・実行されなかった）では結ばない。CLI の入口 session claim を、環境に会話の ID の無い形で走らせる。
test('copilot: session claim の予定は、claim が作業記録を書いた時だけ次の事件で結び、失敗した・実行されなかった claim では結ばない', async t => {
  const root = await fixture(t, { 'S-claim': { title: '引き継ぐ作業' }, 'S-done': { title: '終わった作業', status: 'completed' } });
  hook(root, 'copilot', 'policy', 'claimer', shellPayload('copilot', 'node tools/harness.mjs session claim --id S-done'));
  const refused = cli(root, ['session', 'claim', '--id', 'S-done']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /session resume/);
  hook(root, 'copilot', 'stop', 'claimer');
  assert.equal(ownerIdOf(root, 'S-done'), null, '進行中でない作業記録の claim は失敗するので結ばない');
  hook(root, 'copilot', 'policy', 'claimer', shellPayload('copilot', 'node tools/harness.mjs session claim --id S-claim'));
  hook(root, 'copilot', 'stop', 'claimer');
  assert.equal(ownerIdOf(root, 'S-claim'), null, '実行されなかった（失敗した）claim では、進行中の作業記録でも結ばない');
  hook(root, 'copilot', 'policy', 'claimer', shellPayload('copilot', 'node tools/harness.mjs session claim --id S-claim'));
  const claimedRun = cli(root, ['session', 'claim', '--id', 'S-claim']);
  assert.equal(claimedRun.status, 0, claimedRun.stderr);
  const claimed = JSON.parse(claimedRun.stdout);
  assert.equal(claimed.claim.bound, false, '環境に会話の ID が無いので CLI 自身は結ばない');
  assert.equal(ownerIdOf(root, 'S-claim'), null, '次の事件の前には結ばない');
  assert.match(await readFile(join(root, 'work/sessions/S-claim.md'), 'utf8'), /\n## 引継ぎ \S+\n\n- 引継ぎ: \S+ にこの作業記録を引き継いだ（前の持ち主 なし）\n/);
  hook(root, 'copilot', 'stop', 'claimer');
  assert.equal(ownerIdOf(root, 'S-claim'), 'claimer', '作業記録の更新を確かめて結ぶ');
});

// ---- 重なりの確認 ----
// 会話 A が作業記録 S-a を持ち、src/app.js を未コミットで編集して応答を終えた状態を、hook を通して作る。
async function otherConversationEditing(t, provider = 'claude') {
  const root = await fixture(t, { 'S-a': { title: '在庫の一覧' }, 'S-b': { title: '売上の一覧' } });
  hook(root, provider, 'route', 'conv-a', routePayload('S-a の続き'));
  assert.equal(ownerIdOf(root, 'S-a'), 'conv-a');
  assert.equal(decisionOf(hook(root, provider, 'policy', 'conv-a', editPayload(provider, 'src/app.js'))), 'none');
  await put(root, 'src/app.js', 'export const a = 2;\n');
  hook(root, provider, 'stop', 'conv-a');
  const entry = entryOf(root, provider, 'conv-a');
  assert.deepEqual(entry.dirtyFiles, ['src/app.js'], '応答の終わりに未コミットの一覧に残る');
  assert.equal(entry.state, 'idle');
  return root;
}

for (const provider of PROVIDERS) {
  test(`${provider}: 別の会話（応答を終えて人の返事を待つ会話）が未コミットで編集中のファイルを編集ツールで書くと、対話では ask、無人では deny`, async t => {
    const root = await otherConversationEditing(t);
    const asked = hook(root, provider, 'policy', 'conv-b', editPayload(provider, 'src/app.js'));
    assert.equal(decisionOf(asked), 'ask');
    const reason = reasonOf(asked);
    assert.match(reason, /^別の会話が未コミットで編集中のファイルです（src\/app\.js）/);
    assert.match(reason, /作業記録「在庫の一覧」（S-a）/, '相手の作業記録の題');
    assert.match(reason, /応答を終えた・最後に見えた \d{4}-\d{2}-\d{2} \d{2}:\d{2}/, '相手の状態と最後に見えた時刻');
    assert.match(reason, /相手の会話で続ける／node tools\/harness\.mjs session claim --id S-a で引き継ぐ／作業記録ごとに worktree を分ける/, '取りうる手');
    const denied = hook(root, provider, 'policy', 'conv-b', editPayload(provider, 'src/app.js'), { HARNESS_LOOP_ID: 'loop-1' });
    assert.equal(decisionOf(denied), 'deny');
    assert.match(reasonOf(denied), /^別の会話が未コミットで編集中のファイルです/);
    // 重ならないファイルは止めない。
    assert.equal(decisionOf(hook(root, provider, 'policy', 'conv-b', editPayload(provider, 'src/other.js'))), 'none');
  });
}

test('同じ会話は止めない（Copilot が Claude の形と Copilot の形の 2 か所の hook を同じ会話の id で走らせる時も）', async t => {
  const root = await otherConversationEditing(t, 'claude');
  assert.equal(decisionOf(hook(root, 'claude', 'policy', 'conv-a', editPayload('claude', 'src/app.js'))), 'none');
  assert.equal(decisionOf(hook(root, 'copilot', 'policy', 'conv-a', editPayload('copilot', 'src/app.js'))), 'none');
});

test('相手の編集がコミット済み・元に戻った時は止めない', async t => {
  const root = await otherConversationEditing(t);
  git(root, 'checkout', '--', 'src/app.js');
  assert.equal(decisionOf(hook(root, 'claude', 'policy', 'conv-b', editPayload('claude', 'src/app.js'))), 'none', '元に戻った');
  await put(root, 'src/app.js', 'export const a = 3;\n');
  assert.equal(decisionOf(hook(root, 'claude', 'policy', 'conv-b', editPayload('claude', 'src/app.js'))), 'ask', '再び未コミットなら確かめる');
  git(root, 'commit', '-q', '-am', 'A のコミット');
  assert.equal(decisionOf(hook(root, 'copilot', 'policy', 'conv-b', editPayload('copilot', 'src/app.js'))), 'none', 'コミット済み');
});

test('docs/・work/ の編集は止めない。保護パスの deny は重なりより先に効く', async t => {
  const root = await fixture(t, { 'S-a': { title: '在庫の一覧' } });
  await bindConversation(root, { provider: 'claude', id: 'conv-a', workSession: 'S-a' });
  await put(root, 'docs/product/notes.md', '# 変えたメモ\n');
  await put(root, 'AGENTS.md', '# 変えた規約\n');
  await put(root, 'work/notes.md', 'x\n');
  await recordResponseEnd(root, { provider: 'claude', id: 'conv-a', dirtyFiles: ['docs/product/notes.md', 'AGENTS.md', 'work/notes.md'] });
  for (const provider of PROVIDERS) {
    assert.equal(decisionOf(hook(root, provider, 'policy', 'conv-b', editPayload(provider, 'docs/product/notes.md'))), 'none', 'docs/');
    assert.equal(decisionOf(hook(root, provider, 'policy', 'conv-b', editPayload(provider, 'work/notes.md'))), 'none', 'work/');
    const protectedEdit = hook(root, provider, 'policy', 'conv-b', editPayload(provider, 'AGENTS.md'));
    assert.equal(decisionOf(protectedEdit), 'deny');
    assert.doesNotMatch(reasonOf(protectedEdit), /別の会話が未コミットで編集中/, '保護パスの理由が先');
  }
});

test('重なりの確認は、台帳に当たらない編集では git を起動せず、当たった時だけ git を 1 回起動する', async t => {
  const root = await fixture(t, { 'S-a': { title: '在庫の一覧' } });
  await bindConversation(root, { provider: 'claude', id: 'conv-a', workSession: 'S-a' });
  await put(root, 'src/app.js', 'export const a = 9;\n');
  await recordResponseEnd(root, { provider: 'claude', id: 'conv-a', dirtyFiles: ['src/app.js'] });
  const childProcess = createRequire(import.meta.url)('node:child_process');
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = Object.fromEntries(names.map(name => [name, childProcess[name]]));
  const launched = [];
  for (const name of names) childProcess[name] = (...args) => { launched.push([name, args[0]]); return originals[name](...args); };
  syncBuiltinESMExports();
  t.after(() => { Object.assign(childProcess, originals); syncBuiltinESMExports(); });
  const input = { session_id: 'conv-b', cwd: root };
  assert.equal(await overlapCheck(root, 'write', ['src/other.js'], input), null);
  assert.equal(await overlapCheck(root, 'write', ['docs/product/notes.md'], input), null);
  assert.deepEqual(launched, [], '台帳に当たらない編集では子プロセスを起動しない');
  const reason = await overlapCheck(root, 'write', ['src/app.js'], input);
  assert.match(reason ?? '', /^別の会話が未コミットで編集中のファイルです/);
  assert.deepEqual(launched.map(([, command]) => command), ['git'], '当たった時だけ git を 1 回');
});

test('無人の子（HARNESS_DRIVE_ID か HARNESS_LOOP_ID）の記録の CLI は、受け継いだ会話の ID で作業記録に結ばない', async t => {
  const root = await fixture(t, { 'S-drive': { title: '無人の作業' } });
  const checkpoint = ['session', 'checkpoint', '--id', 'S-drive', '--summary', '確かめた', '--next', '次'];
  for (const extra of [{ HARNESS_LOOP_ID: 'loop-1' }, { HARNESS_DRIVE_ID: 'drive-1' }]) {
    const result = cli(root, checkpoint, { CLAUDE_CODE_SESSION_ID: 'parent-conversation', ...extra });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(ownerIdOf(root, 'S-drive'), null, JSON.stringify(extra));
  }
  const attended = cli(root, checkpoint, { CLAUDE_CODE_SESSION_ID: 'parent-conversation' });
  assert.equal(attended.status, 0, attended.stderr);
  assert.equal(ownerIdOf(root, 'S-drive'), 'parent-conversation', '対話の会話では結ぶ（対照）');
});

const sleep = ms => new Promise(done => setTimeout(done, ms));
const lastPositionLine = text => text.split('\n').filter(line => line.startsWith('- 現在地:')).at(-1) ?? '';

test('応答の中で checkpoint の後にコミットすると、応答の終わりに記録の後のコミットだけを挙げて checkpoint を 1 回求める。次の記録の行は前の記録の後のコミットだけを数える', async t => {
  const root = await fixture(t, { 'S-x': { title: '在庫の一覧' } });
  hook(root, 'claude', 'route', 'conv-a', routePayload('S-x の続き'));
  hook(root, 'claude', 'policy', 'conv-a', editPayload('claude', 'src/app.js'));
  // 記録と応答の始まり・コミットの時刻は秒で比べるので、秒をまたぐ。
  await sleep(1100);
  await put(root, 'src/app.js', 'export const a = 2;\n');
  git(root, 'commit', '-q', '-am', 'first code commit');
  const recorded = cli(root, ['session', 'checkpoint', '--id', 'S-x', '--summary', '一つ目を確かめた', '--next', '二つ目'], { CLAUDE_CODE_SESSION_ID: 'conv-a' });
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.match(lastPositionLine(await readFile(join(root, 'work/sessions/S-x.md'), 'utf8')), /この作業のコミット 1 件（[0-9a-f]{7} first code commit）/);
  await sleep(1100);
  hook(root, 'claude', 'policy', 'conv-a', editPayload('claude', 'src/app.js'));
  await put(root, 'src/app.js', 'export const a = 3;\n');
  git(root, 'commit', '-q', '-am', 'second code commit');
  const stopped = hook(root, 'claude', 'stop', 'conv-a');
  assert.equal(stopped.decision, 'block', JSON.stringify(stopped));
  assert.match(stopped.reason, /作業記録 S-x（在庫の一覧）の最後の記録の後にコミットしました（1件: [0-9a-f]{7} second code commit）/);
  assert.doesNotMatch(stopped.reason, /first code commit/, '記録の前のコミットは挙げない');
  // 次の応答で記録する。記録の行の「この作業のコミット」は前の記録の後の物だけ。
  hook(root, 'claude', 'route', 'conv-a', routePayload('続けて'));
  await sleep(1100);
  const again = cli(root, ['session', 'checkpoint', '--id', 'S-x', '--summary', '二つ目を確かめた', '--next', '三つ目'], { CLAUDE_CODE_SESSION_ID: 'conv-a' });
  assert.equal(again.status, 0, again.stderr);
  const line = lastPositionLine(await readFile(join(root, 'work/sessions/S-x.md'), 'utf8'));
  assert.match(line, /この作業のコミット 1 件（[0-9a-f]{7} second code commit）/, line);
  assert.doesNotMatch(line, /first code commit/, '前の記録の前のコミットを数えない');
});

test('応答の中で checkpoint した後にコミットが無ければ、応答の終わりに checkpoint を求めない', async t => {
  const root = await fixture(t, { 'S-x': { title: '在庫の一覧' } });
  hook(root, 'claude', 'route', 'conv-a', routePayload('S-x の続き'));
  hook(root, 'claude', 'policy', 'conv-a', editPayload('claude', 'src/app.js'));
  await sleep(1100);
  await put(root, 'src/app.js', 'export const a = 2;\n');
  git(root, 'commit', '-q', '-am', 'first code commit');
  await sleep(1100);
  const recorded = cli(root, ['session', 'checkpoint', '--id', 'S-x', '--summary', '確かめた', '--next', '次'], { CLAUDE_CODE_SESSION_ID: 'conv-a' });
  assert.equal(recorded.status, 0, recorded.stderr);
  const stopped = hook(root, 'claude', 'stop', 'conv-a');
  assert.doesNotMatch(String(stopped.reason ?? ''), /最後の記録の後にコミットしました/, JSON.stringify(stopped));
});

// 編集 → checkpoint → コードと作業記録を 1 つのコミット。oneLine は 1 行の命令（checkpoint && git add -A && git commit）の形で、
// 記録とコミットを同じ秒に続けて行う。
async function recordAndCommitTogether(t, { oneLine = false } = {}) {
  const root = await fixture(t, { 'S-x': { title: '在庫の一覧' } });
  hook(root, 'claude', 'route', 'conv-a', routePayload('S-x の続き'));
  hook(root, 'claude', 'policy', 'conv-a', editPayload('claude', 'src/app.js'));
  await sleep(1100);
  await put(root, 'src/app.js', 'export const a = 2;\n');
  if (oneLine) hook(root, 'claude', 'policy', 'conv-a', shellPayload('claude', 'node tools/harness.mjs session checkpoint --id S-x --summary "確かめた" --next "次" && git add -A && git commit -m "code and record together"'));
  else await sleep(1100);
  const recorded = cli(root, ['session', 'checkpoint', '--id', 'S-x', '--summary', '確かめた', '--next', '次'], { CLAUDE_CODE_SESSION_ID: 'conv-a' });
  assert.equal(recorded.status, 0, recorded.stderr);
  if (!oneLine) await sleep(1100);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'code and record together');
  assert.match(git(root, 'show', '--name-only', '--format=', 'HEAD'), /work\/sessions\/S-x\.md/, '記録のコミットは作業記録のファイルを含む');
  return root;
}

for (const oneLine of [false, true]) {
  test(`記録の前に変えたコードと作業記録を 1 つのコミットにまとめた時は、その記録のコミットとみなして checkpoint を求めない（${oneLine ? '1 行の命令' : '別の命令'}）`, async t => {
    const root = await recordAndCommitTogether(t, { oneLine });
    const stopped = hook(root, 'claude', 'stop', 'conv-a');
    assert.doesNotMatch(String(stopped.reason ?? ''), /最後の記録の後にコミットしました/, JSON.stringify(stopped));
  });
}

test('記録のコミットの後に、さらにコードだけのコミットをすると、その後のコミットだけを挙げて checkpoint を求める', async t => {
  const root = await recordAndCommitTogether(t);
  await sleep(1100);
  hook(root, 'claude', 'policy', 'conv-a', editPayload('claude', 'src/other.js'));
  await put(root, 'src/other.js', 'export const b = 2;\n');
  git(root, 'commit', '-q', '-am', 'code only after record commit');
  const stopped = hook(root, 'claude', 'stop', 'conv-a');
  assert.equal(stopped.decision, 'block', JSON.stringify(stopped));
  assert.match(stopped.reason, /最後の記録の後にコミットしました（1件: [0-9a-f]{7} code only after record commit）/);
  assert.doesNotMatch(stopped.reason, /code and record together/, '記録のコミットは挙げない');
});

test('checkpoint の後に編集したコードを作業記録といっしょにコミットした時（git commit -a）は、記録のコミットとみなさず checkpoint を求める', async t => {
  const root = await fixture(t, { 'S-x': { title: '在庫の一覧' } });
  hook(root, 'claude', 'route', 'conv-a', routePayload('S-x の続き'));
  hook(root, 'claude', 'policy', 'conv-a', editPayload('claude', 'src/app.js'));
  await sleep(1100);
  await put(root, 'src/app.js', 'export const a = 2;\n');
  git(root, 'commit', '-q', '-am', 'first code commit');
  const recorded = cli(root, ['session', 'checkpoint', '--id', 'S-x', '--summary', '確かめた', '--next', '次'], { CLAUDE_CODE_SESSION_ID: 'conv-a' });
  assert.equal(recorded.status, 0, recorded.stderr);
  await sleep(1100);
  hook(root, 'claude', 'policy', 'conv-a', editPayload('claude', 'src/app.js'));
  await put(root, 'src/app.js', 'export const a = 3;\n');
  git(root, 'commit', '-q', '-am', 'edited after checkpoint');
  assert.match(git(root, 'show', '--name-only', '--format=', 'HEAD'), /work\/sessions\/S-x\.md/, 'コミットは作業記録のファイルを含む');
  const stopped = hook(root, 'claude', 'stop', 'conv-a');
  assert.equal(stopped.decision, 'block', JSON.stringify(stopped));
  assert.match(stopped.reason, /最後の記録の後にコミットしました（1件: [0-9a-f]{7} edited after checkpoint）/);
});

test('copilot: 失敗した記録の CLI の予定は、その間に持ち主の別の会話が同じ作業記録へ記録しても、持ち主を奪わない', async t => {
  const root = await fixture(t, { 'S-x': { title: '在庫の一覧' } });
  const claimed = cli(root, ['session', 'claim', '--id', 'S-x'], { CLAUDE_CODE_SESSION_ID: 'conv-a' });
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(ownerIdOf(root, 'S-x'), 'conv-a');
  const failing = 'node tools/harness.mjs session checkpoint --id S-x --summary "x"';
  hook(root, 'copilot', 'policy', 'conv-c', shellPayload('copilot', failing));
  assert.equal((await pendingFiles(root)).length, 1, '予定を残す');
  assert.notEqual(cli(root, ['session', 'checkpoint', '--id', 'S-x', '--summary', 'x']).status, 0, '--next の無い checkpoint は失敗する');
  const owners = cli(root, ['session', 'checkpoint', '--id', 'S-x', '--summary', '持ち主の記録', '--next', '次'], { CLAUDE_CODE_SESSION_ID: 'conv-a' });
  assert.equal(owners.status, 0, owners.stderr);
  hook(root, 'copilot', 'stop', 'conv-c');
  assert.equal(ownerIdOf(root, 'S-x'), 'conv-a', '持ち主は変わらない');
  assert.deepEqual(await pendingFiles(root), [], '予定は応答の終わりで消す');
  // 対照: 予定の後に自分の記録が成功すれば結ぶ（持ち主の記録の後に書いた）。
  hook(root, 'copilot', 'policy', 'conv-c', shellPayload('copilot', 'node tools/harness.mjs session checkpoint --id S-x --summary "y" --next "z"'));
  await sleep(20);
  assert.equal(cli(root, ['session', 'checkpoint', '--id', 'S-x', '--summary', 'y', '--next', 'z']).status, 0);
  hook(root, 'copilot', 'stop', 'conv-c');
  assert.equal(ownerIdOf(root, 'S-x'), 'conv-c', '自分の記録の後は結ぶ');
});

test('重なりの確認は、上限の大きさの台帳（会話 200 × 未コミット 200）と書き込み先 1,000 件でも、判定の時間の予算の半分より短く終わる', async t => {
  const root = await fixture(t);
  const conversations = {};
  for (let index = 0; index < 200; index += 1) {
    const key = conversationKey('claude', `limit-${index}`);
    conversations[key] = { key, provider: 'claude', id: `limit-${index}`, state: 'idle', lastSeen: new Date().toISOString(), workSession: null,
      dirtyFiles: Array.from({ length: 200 }, (_, file) => `src/module-${index}/component-${file}/index.tsx`) };
  }
  await put(root, '.harness/runtime/claims/ledger.json', { schemaVersion: 1, conversations, sessions: {}, unattributedCommits: [] });
  const { POLICY_BUDGET_MS } = await import('../tools/lib/hook-policy.mjs');
  const targets = Array.from({ length: 1000 }, (_, index) => `src/other/file-${index}.ts`);
  const started = performance.now();
  assert.equal(await overlapCheck(root, 'write', targets, { session_id: 'me', cwd: root }), null);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < POLICY_BUDGET_MS / 2, `${Math.round(elapsed)}ms`);
});

test('重なりの確認の git: 時間切れは止める側（理由に確かめられなかったことを書く）、git を読めない時は止めない、変更が無ければ止めない。最後に見えた時刻は開始時の文と同じ UTC の形', async t => {
  const root = await fixture(t, { 'S-a': { title: '在庫の一覧' } });
  await bindConversation(root, { provider: 'claude', id: 'conv-a', workSession: 'S-a', now: '2026-12-10T01:23:45.678Z' });
  await recordResponseEnd(root, { provider: 'claude', id: 'conv-a', dirtyFiles: ['src/app.js'], now: '2026-12-10T01:23:45.678Z' });
  const input = { session_id: 'conv-b', cwd: root };
  const calls = [];
  const runner = result => (argv, options) => { calls.push({ argv, options }); return result; };
  const timedOut = await overlapCheck(root, 'write', ['src/app.js'], input, { runGit: runner({ error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, signal: 'SIGTERM', stdout: '' }) });
  assert.match(timedOut ?? '', /^別の会話が未コミットで編集中のファイルです（src\/app\.js）/);
  assert.match(timedOut, /今も未コミットかを確かめられませんでした/);
  assert.match(timedOut, /最後に見えた 2026-12-10 01:23 UTC/);
  assert.equal(calls.length, 1, 'git は 1 回');
  assert.ok(calls[0].options.timeout >= 2500, `上限は開始時の文の git と同じ水準: ${calls[0].options.timeout}`);
  assert.equal(await overlapCheck(root, 'write', ['src/app.js'], input, { runGit: runner({ error: Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' }), status: null, stdout: '' }) }), null, 'git が無い');
  assert.equal(await overlapCheck(root, 'write', ['src/app.js'], input, { runGit: runner({ status: 128, stdout: '' }) }), null, 'git の管理外');
  assert.equal(await overlapCheck(root, 'write', ['src/app.js'], input, { runGit: runner({ status: 0, stdout: '' }) }), null, 'コミット済み・元に戻った');
  const live = await overlapCheck(root, 'write', ['src/app.js'], input, { runGit: runner({ status: 0, stdout: ' M src/app.js\0' }) });
  assert.match(live ?? '', /^別の会話が未コミットで編集中のファイルです（src\/app\.js）/);
  assert.doesNotMatch(live, /確かめられませんでした/);
  const { renderWorkState, workState } = await import('../tools/lib/work-state.mjs');
  assert.match(renderWorkState(await workState(root, { now: '2026-12-10T02:00:00Z' })), /最後に見えた 2026-12-10 01:23 UTC/, '開始時の文も同じ形');
});
