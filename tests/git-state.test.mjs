// 配備の準備で「出す版が履歴に残っているか」を示す読み取りコマンド git-state。
// 案件で 126 件の未コミットのまま本番に出た（リモート未設定・バックアップ無し）ことへの対策。止めずに件数と HEAD を示し、
// どの版を出すかを利用者が決める。一時フォルダーで実際の git を使い、利用者の git 設定・hook に依存しないようにする。
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { harnessManagedPath } from '../tools/lib/distribution.mjs';
import { verifyCheckRecord } from '../tools/lib/platform.mjs';
import { commandResult } from '../tools/lib/shared.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporaryBase = await realpath(tmpdir());
// 実装前に個別のケースとして落ちるよう、部品は各ケースの中で読み込む。
const gitStateModule = () => import('../tools/lib/git-state.mjs');

async function scratchFolder(t) {
  const scratch = await mkdtemp(join(temporaryBase, 'harness-git-state-'));
  t.after(async () => { assert.ok(scratch.startsWith(`${temporaryBase}${sep}`)); await rm(scratch, { recursive: true, force: true }); });
  await mkdir(join(scratch, 'empty-hooks'), { recursive: true });
  await writeFile(join(scratch, 'gitconfig'), '');
  return scratch;
}

// 利用者の git 設定・環境変数（GIT_DIR など）を持ち込まない。上の階層のリポジトリも探さない。
function isolatedEnvironment(scratch, overrides = {}) {
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name) && name !== 'HARNESS_DATABRICKS_COMMAND');
  return { ...Object.fromEntries(inherited), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratch, 'gitconfig'), GIT_CEILING_DIRECTORIES: scratch, ...overrides };
}

function git(scratch, cwd, args) {
  const isolated = ['-c', 'user.name=Harness Test', '-c', 'user.email=harness-test@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false',
    '-c', `core.hooksPath=${join(scratch, 'empty-hooks')}`, '-c', `init.templateDir=${join(scratch, 'empty-hooks')}`, '-c', 'core.autocrlf=false'];
  const result = spawnSync('git', [...isolated, ...args], { cwd, encoding: 'utf8', shell: false, timeout: 60_000, env: isolatedEnvironment(scratch) });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.error?.message}`);
  return result.stdout.trim();
}

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

// 案件の形: tools/ を置き、CLI の root（tools/ の親）を一時の案件にする。tools/ は数え上げに混ざらないよう .git/info/exclude で外す。
async function project(t, { init = true } = {}) {
  const scratch = await scratchFolder(t);
  const root = join(scratch, 'project');
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  if (init) {
    git(scratch, root, ['init', '-q', '-b', 'main']);
    await put(root, '.git/info/exclude', '/tools/\n');
  }
  return { scratch, root };
}

function harness(scratch, root, args, { env = {}, preload } = {}) {
  const node = preload ? ['--import', pathToFileURL(preload).href] : [];
  return spawnSync(process.execPath, [...node, join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 60_000, env: isolatedEnvironment(scratch, env) });
}

function exitedZero(result) {
  assert.equal(result.status, 0, `終了コードは 0（止めない）: ${result.stderr}`);
}

// 未コミットの行を 1 行まるごと取り出す（件数の取り違え・内訳の位置の食い違いを部分一致で見逃さない）。
function uncommittedLine(text) {
  const lines = String(text).split(/\r?\n/).filter((line) => line.startsWith('未コミット'));
  assert.equal(lines.length, 1, `未コミットの行がちょうど 1 行: ${text}`);
  return lines[0];
}

// 判断の行は「本番など人が行う反映」の時だけ判断を求め、dev への配備は記録するだけでよい、と読める形であること。
function assertDecisionScope(text) {
  assert.match(text, /本番など人が行う反映では[^\n]*どの版を出すか[^\n]*利用者に/, text);
  assert.match(text, /dev への配備では[^\n]*記録するだけでよい[^\n]*止めない[^\n]*聞き直さない/, text);
  for (const sentence of text.split(/[。\n]/)) {
    if (/判断を[^。\n]*求め|決めてもらって/.test(sentence)) assert.match(sentence, /本番など人が行う反映/, `判断を求めるのは本番など人が行う反映の時だけ: ${sentence}`);
  }
}

test('git-state: 未コミット（変更・stage 済み・rename・未追跡、うち work/）・HEAD・ブランチ・リモート未設定を日本語で示し、終了コード 0', async (t) => {
  const { scratch, root } = await project(t);
  await put(root, 'README.md', '# 案件\n');
  await put(root, 'docs/a.md', '設計\n');
  await put(root, 'work/log/2026-10-22.md', '- 記録\n');
  git(scratch, root, ['add', 'README.md', 'docs/a.md', 'work/log/2026-10-22.md']);
  git(scratch, root, ['commit', '-q', '-m', '初回']);
  const head = git(scratch, root, ['rev-parse', 'HEAD']);
  await put(root, 'README.md', '# 案件（変更）\n');
  git(scratch, root, ['mv', 'docs/a.md', 'docs/b.md']);
  await put(root, 'work/log/2026-10-22.md', '- 記録\n- 追記\n');
  await put(root, 'notes.txt', 'メモ\n');
  await put(root, 'work/sessions/日本語の記録.md', '# 作業記録\n');

  const text = harness(scratch, root, ['git-state']);
  exitedZero(text);
  // 合計を先に出し、work/ の件数は合計の内訳、rename は変更の件数に含まれる（足し算しない）と読める形。
  // 未追跡の work/ は 1 件・全体の work/ は 2 件なので、work/ の件数を未追跡の直後に置くと取り違える。
  assert.equal(uncommittedLine(text.stdout), '未コミット: 計 5 件（うち work/ の記録 2 件）。内訳は変更 3 件（うち stage 済み 1 件。rename 1 件はこの 3 件に含む）・未追跡 2 件');
  assert.ok(text.stdout.includes(`HEAD ${head.slice(0, 7)}（main）`), text.stdout);
  assert.match(text.stdout, /リモート: 未設定（履歴の写し（バックアップ）がありません）/);
  assert.match(text.stdout, /どの版を出すか/);
  assertDecisionScope(text.stdout);
  assert.doesNotMatch(text.stdout, /[\u0000]/);

  const json = harness(scratch, root, ['git-state', '--json']);
  exitedZero(json);
  const state = JSON.parse(json.stdout);
  assert.equal(state.git, 'available');
  assert.equal(state.repository, true);
  assert.equal(state.hasCommits, true);
  assert.equal(state.head, head);
  assert.equal(state.headShort, head.slice(0, 7));
  assert.equal(state.branch, 'main');
  assert.equal(state.detached, false);
  assert.deepEqual(state.changes, { total: 3, staged: 1, unstaged: 2, renamed: 1, unmerged: 0, work: 1 });
  assert.deepEqual(state.untracked, { total: 2, work: 1 });
  assert.deepEqual(state.uncommitted, { total: 5, work: 2 });
  assert.deepEqual(state.remotes, []);
  assert.equal(state.upstream, null);

  // 読み取りだけ: 実行の前後で作業ツリーと index の状態が変わらない。
  const before = git(scratch, root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']);
  harness(scratch, root, ['git-state']);
  assert.equal(git(scratch, root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']), before);

  const unknown = harness(scratch, root, ['git-state', '--bogus']);
  assert.notEqual(unknown.status, 0, '知らない引数は黙って無視しない');
});

test('git-state: 何も変えていなければ未コミットなしと示す', async (t) => {
  const { scratch, root } = await project(t);
  await put(root, 'README.md', '# 案件\n');
  git(scratch, root, ['add', 'README.md']);
  git(scratch, root, ['commit', '-q', '-m', '初回']);
  const result = harness(scratch, root, ['git-state']);
  exitedZero(result);
  assert.equal(uncommittedLine(result.stdout), '未コミット: なし');
  assert.equal(JSON.parse(harness(scratch, root, ['git-state', '--json']).stdout).uncommitted.total, 0);
});

test('git-state: work/ の件数は未コミット全体の内訳として出す（追跡済みの work/ だけの変更、未追跡の work/ と全体の work/ が違う場合）', async (t) => {
  const { scratch, root } = await project(t);
  await put(root, 'README.md', '# 案件\n');
  await put(root, 'work/log/2026-10-22.md', '- 記録\n');
  await put(root, 'work/sessions/作業.md', '# 作業記録\n');
  git(scratch, root, ['add', 'README.md', 'work']);
  git(scratch, root, ['commit', '-q', '-m', '初回']);

  // 追跡済みの work/ を 2 件だけ変えた: 未追跡は 0 件で、work/ の 2 件は変更の側にある。
  await put(root, 'work/log/2026-10-22.md', '- 記録\n- 追記\n');
  await put(root, 'work/sessions/作業.md', '# 作業記録\n- 追記\n');
  const trackedOnly = harness(scratch, root, ['git-state']);
  exitedZero(trackedOnly);
  assert.equal(uncommittedLine(trackedOnly.stdout), '未コミット: 計 2 件（うち work/ の記録 2 件）。内訳は変更 2 件・未追跡 0 件');
  const trackedState = JSON.parse(harness(scratch, root, ['git-state', '--json']).stdout);
  assert.deepEqual(trackedState.changes, { total: 2, staged: 0, unstaged: 2, renamed: 0, unmerged: 0, work: 2 });
  assert.deepEqual(trackedState.untracked, { total: 0, work: 0 });
  assert.deepEqual(trackedState.uncommitted, { total: 2, work: 2 });

  // 未追跡の work/ は 1 件、全体の work/ は 3 件: 合計の内訳としての件数（3）を出す。
  await put(root, 'work/evidence/結果.json', '{}\n');
  await put(root, 'app.py', 'print(1)\n');
  const mixed = harness(scratch, root, ['git-state']);
  exitedZero(mixed);
  assert.equal(uncommittedLine(mixed.stdout), '未コミット: 計 4 件（うち work/ の記録 3 件）。内訳は変更 2 件・未追跡 2 件');
  const mixedState = JSON.parse(harness(scratch, root, ['git-state', '--json']).stdout);
  assert.deepEqual(mixedState.untracked, { total: 2, work: 1 });
  assert.deepEqual(mixedState.uncommitted, { total: 4, work: 3 });
});

test('git-state: Git 管理外のフォルダーでは例外にせず管理外と示し、終了コード 0', async (t) => {
  const { scratch, root } = await project(t, { init: false });
  await put(root, 'README.md', '# 案件\n');
  const text = harness(scratch, root, ['git-state']);
  exitedZero(text);
  assert.match(text.stdout, /Git の管理外/);
  assert.doesNotMatch(text.stderr, /Harness error/);
  const json = harness(scratch, root, ['git-state', '--json']);
  exitedZero(json);
  const state = JSON.parse(json.stdout);
  assert.equal(state.git, 'available');
  assert.equal(state.repository, false);
  assert.equal(state.head, null);
});

test('git-state: git が無い環境（PATH に git が無い）でも例外にせず、確かめられないことを示して終了コード 0', async (t) => {
  const { scratch, root } = await project(t, { init: false });
  const emptyPath = join(scratch, 'empty-path');
  await mkdir(emptyPath, { recursive: true });
  // Windows では環境変数の名前の大小を区別しないので、Path / PATH を落としてから空のフォルダーだけを PATH にする。
  const environment = isolatedEnvironment(scratch);
  for (const name of Object.keys(environment)) if (name.toUpperCase() === 'PATH') delete environment[name];
  const run = (args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 60_000, env: { ...environment, PATH: emptyPath } });
  const text = run(['git-state']);
  exitedZero(text);
  assert.match(text.stdout, /git が見つかりません/);
  const json = run(['git-state', '--json']);
  exitedZero(json);
  const state = JSON.parse(json.stdout);
  assert.equal(state.git, 'missing');
  assert.equal(state.repository, null);
});

test('git-state: コミットが 1 つも無いリポジトリでは出す版が履歴に無いと示し、未追跡を数えて終了コード 0', async (t) => {
  const { scratch, root } = await project(t);
  await put(root, 'app.py', 'print(1)\n');
  await put(root, 'work/log/a.md', '- 記録\n');
  const text = harness(scratch, root, ['git-state']);
  exitedZero(text);
  assert.match(text.stdout, /コミットがありません/);
  assert.equal(uncommittedLine(text.stdout), '未コミット: 計 2 件（うち work/ の記録 1 件）。内訳は変更 0 件・未追跡 2 件');
  const state = JSON.parse(harness(scratch, root, ['git-state', '--json']).stdout);
  assert.equal(state.repository, true);
  assert.equal(state.hasCommits, false);
  assert.equal(state.head, null);
  assert.equal(state.branch, 'main');
  assert.deepEqual(state.untracked, { total: 2, work: 1 });
});

test('git-state: upstream があり 1 件未 push なら、リモートの名前と未 push の件数を示して終了コード 0', async (t) => {
  const { scratch, root } = await project(t);
  const bare = join(scratch, 'remote.git');
  git(scratch, scratch, ['init', '-q', '--bare', bare]);
  await put(root, 'README.md', '# 案件\n');
  git(scratch, root, ['add', 'README.md']);
  git(scratch, root, ['commit', '-q', '-m', '初回']);
  git(scratch, root, ['remote', 'add', 'origin', bare]);
  git(scratch, root, ['push', '-q', '-u', 'origin', 'main']);
  await put(root, 'README.md', '# 案件（2 回目）\n');
  git(scratch, root, ['add', 'README.md']);
  git(scratch, root, ['commit', '-q', '-m', '2 回目']);
  const text = harness(scratch, root, ['git-state']);
  exitedZero(text);
  assert.match(text.stdout, /リモート: origin/);
  assert.match(text.stdout, /upstream origin\/main より 1 件先行（未 push）/);
  assert.equal(uncommittedLine(text.stdout), '未コミット: なし');
  assert.match(text.stdout, /出す版の判断: 未 pushがあります。/);
  assertDecisionScope(text.stdout);
  const state = JSON.parse(harness(scratch, root, ['git-state', '--json']).stdout);
  assert.deepEqual(state.remotes, ['origin']);
  assert.deepEqual(state.upstream, { name: 'origin/main', ahead: 1, behind: 0 });
});

test('git-state の部品: -z の rename の元の名前・unmerged・detached・upstream の消失を読み分け、git の失敗は例外にしない', async () => {
  const { readGitState, renderGitState } = await gitStateModule();
  const porcelain = [
    '# branch.oid 0123456789abcdef0123456789abcdef01234567', '# branch.head (detached)',
    '1 .M N... 100644 100644 100644 aaaaaaa aaaaaaa work/log/a.md',
    '2 R. N... 100644 100644 100644 bbbbbbb bbbbbbb R100 docs/新しい名前.md', 'docs/古い名前.md',
    'u UU N... 100644 100644 100644 100644 ccccccc ddddddd eeeeeee src/app.py',
    '? work/sessions/記録.md', '? notes.txt', '',
  ].join('\0');
  const calls = [];
  const fake = (responses) => (command, args, options) => {
    calls.push({ command, args, options });
    const key = args.includes('status') ? 'status' : args.includes('remote') ? 'remote' : 'other';
    return { command, args, ok: true, status: 0, signal: null, stdout: '', stderr: '', error: null, ...responses[key] };
  };
  const detached = readGitState('/project', { runner: fake({ status: { stdout: porcelain }, remote: { stdout: 'origin\nbackup\n' } }) });
  assert.equal(detached.head, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(detached.branch, null);
  assert.equal(detached.detached, true);
  assert.deepEqual(detached.changes, { total: 3, staged: 1, unstaged: 1, renamed: 1, unmerged: 1, work: 1 });
  assert.deepEqual(detached.untracked, { total: 2, work: 1 });
  assert.deepEqual(detached.remotes, ['origin', 'backup']);
  assert.ok(calls.every((call) => call.command === 'git' && call.options.cwd === '/project' && call.options.timeout <= 15_000), '短い timeout で、案件の root で git だけを呼ぶ');
  assert.ok(calls.some((call) => call.args.join(' ').includes('status --porcelain=v2 --branch -z --untracked-files=all')));
  assert.ok(calls.every((call) => call.args.includes('--no-optional-locks')), 'index を書き換えない');
  const text = renderGitState(detached);
  assert.match(text, /HEAD 0123456（detached HEAD・ブランチなし）/);
  // stage 済み（rename）と競合は別の 2 件で、rename はその stage 済みの 1 件。合計は変更 3 件＋未追跡 2 件。
  assert.equal(uncommittedLine(text), '未コミット: 計 5 件（うち work/ の記録 2 件）。内訳は変更 3 件（うち stage 済み 1 件・競合 1 件。rename 1 件はこの 3 件に含む）・未追跡 2 件');
  assert.match(text, /リモート: origin、backup/);
  assert.match(text, /upstream: 未設定/);
  assertDecisionScope(text);

  const gone = readGitState('/project', { runner: fake({ status: { stdout: ['# branch.oid 0123456789abcdef0123456789abcdef01234567', '# branch.head main', '# branch.upstream origin/main', ''].join('\0') }, remote: { stdout: 'origin\n' } }) });
  assert.deepEqual(gone.upstream, { name: 'origin/main', ahead: null, behind: null });
  assert.match(renderGitState(gone), /upstream origin\/main が見つかりません/);

  const behind = readGitState('/project', { runner: fake({ status: { stdout: ['# branch.oid 0123456789abcdef0123456789abcdef01234567', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +0 -2', ''].join('\0') }, remote: { stdout: 'origin\n' } }) });
  assert.deepEqual(behind.upstream, { name: 'origin/main', ahead: 0, behind: 2 });
  assert.match(renderGitState(behind), /upstream origin\/main と同じか遅れ（未 push なし・2 件遅れ）/);

  const missing = readGitState('/project', { runner: () => ({ ok: false, status: null, stdout: '', stderr: '', error: 'spawnSync git ENOENT' }) });
  assert.equal(missing.git, 'missing');
  assertDecisionScope(renderGitState(missing));
  const timedOut = readGitState('/project', { runner: () => ({ ok: false, status: null, stdout: '', stderr: '', error: 'spawnSync git ETIMEDOUT' }) });
  assert.equal(timedOut.git, 'error');
  assert.match(renderGitState(timedOut), /確かめられませんでした/);
  assertDecisionScope(renderGitState(timedOut));
  const thrown = readGitState('/project', { runner: () => { throw new Error('boom'); } });
  assert.equal(thrown.git, 'error');
  const outside = readGitState('/project', { runner: () => ({ ok: false, status: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', error: null }) });
  assert.equal(outside.repository, false);
  assertDecisionScope(renderGitState(outside));
});

test('git-state の部品: git remote の読み取りだけが失敗した時も、出す版の判断の行にリモートを確かめられないことを含める', async () => {
  const { readGitState, renderGitState } = await gitStateModule();
  // 全部コミット済み・upstream なしで、git remote だけが失敗する。
  const clean = ['# branch.oid 0123456789abcdef0123456789abcdef01234567', '# branch.head main', ''].join('\0');
  const runner = (command, args) => args.includes('remote')
    ? { command, args, ok: false, status: 128, signal: null, stdout: '', stderr: 'fatal: unable to read config\n', error: null }
    : { command, args, ok: true, status: 0, signal: null, stdout: clean, stderr: '', error: null };
  const state = readGitState('/project', { runner });
  assert.equal(state.git, 'available');
  assert.equal(state.remotes, null);
  assert.deepEqual(state.uncommitted, { total: 0, work: 0 });
  const text = renderGitState(state);
  assert.equal(uncommittedLine(text), '未コミット: なし');
  assert.match(text, /リモート: 確かめられませんでした（リモートの一覧を読めませんでした: fatal: unable to read config）/);
  const decision = text.split('\n').filter((line) => line.startsWith('出す版の判断'));
  assert.equal(decision.length, 1, `判断の行がある: ${text}`);
  assert.match(decision[0], /リモートを確かめられない/);
  assertDecisionScope(text);
});

test('git-state の部品: platform check 用の要約は、読み取り・整形が例外を投げても例外を外へ出さず、確かめられなかったと返す', async () => {
  const { summarizeGitState, readGitState, renderGitState } = await gitStateModule();
  assert.equal(typeof summarizeGitState, 'function');
  const fromReader = summarizeGitState('/project', { read: () => { throw new Error('読み取りの失敗'); } });
  assert.match(fromReader, /Git の状態を確かめられませんでした（読み取りの失敗）/);
  assertDecisionScope(fromReader);
  const fromRenderer = summarizeGitState('/project', { read: () => ({}), render: () => { throw new TypeError('整形の失敗'); } });
  assert.match(fromRenderer, /Git の状態を確かめられませんでした（整形の失敗）/);
  // 失敗しなければ、読み取りと整形の結果をそのまま返す。
  const runner = (command, args) => ({ command, args, ok: true, status: 0, signal: null, stdout: args.includes('remote') ? 'origin\n' : ['# branch.oid 0123456789abcdef0123456789abcdef01234567', '# branch.head main', ''].join('\0'), stderr: '', error: null });
  assert.equal(summarizeGitState('/project', { read: (root) => readGitState(root, { runner }) }), renderGitState(readGitState('/project', { runner })));
});

// ---- 追跡済みの証拠の変更 ----
// 案件で e2e が work/evidence/ に直接書き出し、追跡済みの証拠 90 件が書き換わった。証拠は {path, sha256} で束縛されるので、
// HEAD に commit 済みの work/evidence/ の変更・削除・型の変更だけを、読むだけで返す。

// 読み取りの git も、利用者の git 設定を持ち込まない環境で動かす（呼び方の引数・cwd・timeout は部品のまま）。
function isolatedRunner(scratch) {
  return (command, args, options) => commandResult(command, args, { ...options, env: isolatedEnvironment(scratch, { LANGUAGE: 'C', LC_ALL: 'C' }) });
}

const EVIDENCE_COMMITTED = {
  'work/evidence/a.json': '{"a":1}\n', 'work/evidence/日本語の結果.md': '# 結果\n', 'work/evidence/sub/b.png': 'png', 'work/evidence/keep.txt': 'keep\n',
  'work/evidence/del.txt': 'del\n', 'work/evidence/removed.txt': 'removed\n', 'work/evidence/same.txt': 'same\n', 'docs/outside.md': 'doc\n', 'work/log/x.md': '- log\n',
};

test('readTrackedEvidenceChanges: commit 済みの work/evidence/ の変更・削除を作業ツリーと索引の両方から HEAD 比で返し、索引に足しただけの新規・未追跡・外は返さない。日本語の名前はそのまま返す', async (t) => {
  const { readTrackedEvidenceChanges } = await gitStateModule();
  const { scratch, root } = await project(t);
  const runner = isolatedRunner(scratch);
  for (const [path, content] of Object.entries(EVIDENCE_COMMITTED)) await put(root, path, content);
  git(scratch, root, ['add', '-A']);
  git(scratch, root, ['commit', '-q', '-m', '初回']);
  assert.deepEqual(readTrackedEvidenceChanges(root, { runner }), { changes: [], reason: null }, '何も変えていなければ空');

  await put(root, 'work/evidence/a.json', '{"a":2}\n'); // 作業ツリーだけの変更
  await put(root, 'work/evidence/日本語の結果.md', '# 結果（上書き）\n'); // 索引に足した変更
  git(scratch, root, ['add', 'work/evidence/日本語の結果.md']);
  await rm(join(root, 'work/evidence/del.txt')); // 作業ツリーでの削除
  git(scratch, root, ['rm', '-q', '--cached', 'work/evidence/removed.txt']); // 索引だけの削除（ファイルは残る）
  await put(root, 'work/evidence/keep.txt', 'changed\n'); // 索引に足してから作業ツリーを元に戻した（索引だけが HEAD と違う）
  git(scratch, root, ['add', 'work/evidence/keep.txt']);
  await put(root, 'work/evidence/keep.txt', 'keep\n');
  await put(root, 'work/evidence/same.txt', 'same\n'); // 同じ内容で書き直しただけ
  await put(root, 'work/evidence/new.json', '{}\n'); // 索引に足しただけの新規
  git(scratch, root, ['add', 'work/evidence/new.json']);
  await put(root, 'work/evidence/untracked.json', '{}\n'); // 未追跡
  await put(root, 'docs/outside.md', 'doc（変更）\n'); // work/evidence/ の外
  await put(root, 'work/log/x.md', '- log\n- 追記\n');

  const before = git(scratch, root, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
  const result = readTrackedEvidenceChanges(root, { runner });
  assert.deepEqual(result, { changes: ['work/evidence/a.json', 'work/evidence/del.txt', 'work/evidence/keep.txt', 'work/evidence/removed.txt', 'work/evidence/日本語の結果.md'], reason: null });
  assert.ok(result.changes.every((path) => !/["\\]/.test(path)), '引用符・エスケープにしない');
  assert.equal(git(scratch, root, ['status', '--porcelain=v2', '-z', '--untracked-files=all']), before, '読むだけで作業ツリーと索引を変えない');
});

test('readTrackedEvidenceChanges: Git 管理外・commit が無い時は例外にせず、空の一覧と理由を返す', async (t) => {
  const { readTrackedEvidenceChanges } = await gitStateModule();
  const outside = await project(t, { init: false });
  await put(outside.root, 'work/evidence/a.json', '{}\n');
  assert.deepEqual(readTrackedEvidenceChanges(outside.root, { runner: isolatedRunner(outside.scratch) }), { changes: [], reason: 'not-repository' });

  const unborn = await project(t);
  await put(unborn.root, 'work/evidence/a.json', '{}\n');
  git(unborn.scratch, unborn.root, ['add', 'work']);
  assert.deepEqual(readTrackedEvidenceChanges(unborn.root, { runner: isolatedRunner(unborn.scratch) }), { changes: [], reason: 'no-head' });
});

test('readTrackedEvidenceChanges の部品: readGitState と同じ呼び方で git を呼び、-z の出力をそのまま読み、git が無い・失敗・例外は空の一覧と理由にする', async () => {
  const { readTrackedEvidenceChanges } = await gitStateModule();
  const calls = [];
  const fake = (responses) => (command, args, options) => {
    calls.push({ command, args, options });
    const key = args.includes('rev-parse') ? 'head' : args.includes('--cached') ? 'cached' : 'worktree';
    return { command, args, ok: true, status: 0, signal: null, stdout: '', stderr: '', error: null, ...responses[key] };
  };
  const result = readTrackedEvidenceChanges('/project', { runner: fake({
    head: { stdout: '0123456789abcdef0123456789abcdef01234567\n' },
    worktree: { stdout: ['work/evidence/b c.json', 'work/evidence/日本語.md', ''].join('\0') },
    cached: { stdout: ['work/evidence/日本語.md', 'work/evidence/a.json', ''].join('\0') },
  }) });
  assert.deepEqual(result, { changes: ['work/evidence/a.json', 'work/evidence/b c.json', 'work/evidence/日本語.md'], reason: null }, '両方の差分を重複なく、名前の順に返す');
  assert.ok(calls.every((call) => call.command === 'git' && call.options.cwd === '/project' && call.options.timeout <= 15_000), '短い timeout で、案件の root で git だけを呼ぶ');
  assert.ok(calls.every((call) => call.args[0] === '--no-optional-locks'), 'index を書き換えない');
  assert.ok(calls.every((call) => call.options.env?.LANGUAGE === 'C' && call.options.env?.LC_ALL === 'C'), '表示の言語を固定する');
  const diffs = calls.filter((call) => call.args.includes('diff')).map((call) => call.args.join(' '));
  assert.deepEqual(diffs, [
    '--no-optional-locks diff --name-only -z --no-renames --diff-filter=DMT --relative HEAD -- work/evidence',
    '--no-optional-locks diff --cached --name-only -z --no-renames --diff-filter=DMT --relative HEAD -- work/evidence',
  ]);

  assert.deepEqual(readTrackedEvidenceChanges('/project', { runner: () => ({ ok: false, status: null, stdout: '', stderr: '', error: 'spawnSync git ENOENT' }) }), { changes: [], reason: 'git-missing' });
  assert.deepEqual(readTrackedEvidenceChanges('/project', { runner: () => ({ ok: false, status: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n', error: null }) }), { changes: [], reason: 'not-repository' });
  assert.deepEqual(readTrackedEvidenceChanges('/project', { runner: () => ({ ok: false, status: 1, stdout: '', stderr: '', error: null }) }), { changes: [], reason: 'no-head' });
  const timedOut = readTrackedEvidenceChanges('/project', { runner: () => ({ ok: false, status: null, stdout: '', stderr: '', error: 'spawnSync git ETIMEDOUT' }) });
  assert.deepEqual(timedOut.changes, []);
  assert.equal(timedOut.reason, 'error');
  assert.match(timedOut.detail, /ETIMEDOUT/);
  const thrown = readTrackedEvidenceChanges('/project', { runner: () => { throw new Error('boom'); } });
  assert.equal(thrown.reason, 'error');
  assert.deepEqual(thrown.changes, []);
  const dubious = readTrackedEvidenceChanges('/project', { runner: () => ({ ok: false, status: 128, stdout: '', stderr: 'fatal: detected dubious ownership in repository\n', error: null }) });
  assert.equal(dubious.reason, 'error');
  assert.match(dubious.detail, /dubious ownership/);
  const diffFails = readTrackedEvidenceChanges('/project', { runner: fake({ head: { stdout: 'abc\n' }, cached: { ok: false, status: 128, stderr: 'fatal: bad object HEAD\n' } }) });
  assert.deepEqual(diffFails.changes, [], '途中で失敗したら一部だけを返さない');
  assert.equal(diffFails.reason, 'error');
});

test('renderTrackedEvidenceChanges: 0 件・失敗は何も出さず、1 件以上は件数・先頭 6 件・7 件以上ならほか N 件・直し方を "- " で始まらない行で示す', async () => {
  const { renderTrackedEvidenceChanges } = await gitStateModule();
  assert.equal(renderTrackedEvidenceChanges({ changes: [], reason: null }), null);
  assert.equal(renderTrackedEvidenceChanges({ changes: [], reason: 'git-missing' }), null);
  assert.equal(renderTrackedEvidenceChanges({ changes: [], reason: 'error', detail: 'x' }), null);
  const paths = (count) => Array.from({ length: count }, (_, index) => `work/evidence/${String(index + 1).padStart(2, '0')}.json`);
  const six = renderTrackedEvidenceChanges({ changes: paths(6), reason: null }).split('\n');
  assert.match(six[0], /^警告: commit 済みの証拠（work\/evidence\/）が 6 件/);
  assert.deepEqual(six.slice(1, 7), paths(6).map((path) => `  ${path}`));
  assert.ok(!six.some((line) => /ほか/.test(line)), '6 件までは「ほか」を出さない');
  const seven = renderTrackedEvidenceChanges({ changes: paths(7), reason: null }).split('\n');
  assert.match(seven[0], /が 7 件/);
  assert.deepEqual(seven.slice(1, 7), paths(6).map((path) => `  ${path}`));
  assert.equal(seven[7], '  ほか 1 件');
  const advice = seven.at(-1);
  assert.match(advice, /^直し方: /);
  assert.match(advice, /テストの出力は test-results\/ に/);
  assert.match(advice, /HARNESS_EVIDENCE_DIR/);
  assert.match(advice, /訂正は新しいファイルで/);
  assert.match(advice, /元に戻すかどうかは利用者が決め/);
  for (const text of [six, seven]) assert.ok(!text.some((line) => line.startsWith('- ')), '更新後の検査が指摘として拾う "- " 行にしない');
});

// check 全体を動かすため、check に要るファイルだけを一時フォルダーに写して git init する。この試験は案件にも配布され、案件の
// npm run test:harness でも動くので、リポジトリを丸ごと写さない（案件の apps/・製品のコード・データ・node_modules を写すと遅く、案件の状態で結果が変わる）。
// 写すもの: 配布の管理対象のファイル（harnessManagedPath。ハーネスの更新で入れ替わる tools/・harness/・skill など）と、
// check が存在・JSON を確かめる管理外のルートのファイル（CHECK_ROOT_FILES）。check が存在だけを確かめる docs/product/ の必須ファイルは、
// 案件の内容を写さずに代わりの短い文書を置く（CHECK_PLACEHOLDERS。tools/harness.mjs の requiredFiles のうち管理外のもの）。
// 写さないもの: 上の他すべて。product.config.json・apps/・docs/product/ の中身・work/・.harness/・.gitignore など案件のファイル、
// .claude/skills・.github/skills のうち正本（harness/skills・vendor/databricks-skills）の無い案件独自の skill と、
// 深さによらず node_modules・.git・.venv などの階層（SKIPPED_DIRECTORIES）。案件だけにある最上位の階層（PROJECT_DIRECTORIES）は辿りもしない。
const CHECK_ROOT_FILES = new Set(['README.md', 'package.json', 'package-lock.json']);
const CHECK_PLACEHOLDERS = ['docs/product/README.md', 'docs/product/standards/DATABRICKS.md', 'docs/product/standards/FRONTEND.md',
  'docs/product/standards/QUALITY.md', 'docs/product/standards/SECURITY.md'];
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', '.venv', 'venv', '.databricks', '__pycache__', '.pytest_cache']);
const PROJECT_DIRECTORIES = new Set(['apps', 'work', '.harness', 'tmp', 'test-results', 'playwright-report', 'docs/product']);
// .claude/skills・.github/skills は階層ごと管理対象と判定されるが、案件独自の skill も置ける。写すのは正本（SKILL_SOURCES）に
// 同じ相対パスのファイルがある生成物だけにする（案件独自の skill を写すと、写しの check が「skill の一覧が正本と違う」で落ちる）。
const SKILL_TARGETS = ['.claude/skills/', '.github/skills/'];
const SKILL_SOURCES = ['harness/skills', 'vendor/databricks-skills'];
function generatedSkillWithoutSource(source, path) {
  const target = SKILL_TARGETS.find((prefix) => path.startsWith(prefix));
  return Boolean(target) && !SKILL_SOURCES.some((base) => existsSync(join(source, base, path.slice(target.length))));
}
async function copyManaged(source, target, directory = '') {
  for (const entry of await readdir(directory ? join(source, directory) : source, { withFileTypes: true })) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name) && !PROJECT_DIRECTORIES.has(path)) await copyManaged(source, target, path);
    } else if (entry.isFile() && (harnessManagedPath(path) || CHECK_ROOT_FILES.has(path)) && !generatedSkillWithoutSource(source, path)) {
      await mkdir(dirname(join(target, path)), { recursive: true });
      await copyFile(join(source, path), join(target, path));
    }
  }
}
async function harnessCopy(t, source = repository) {
  const scratch = await scratchFolder(t);
  const root = join(scratch, 'harness');
  await copyManaged(source, root);
  for (const path of CHECK_PLACEHOLDERS) await put(root, path, '# 試験用の代わりの文書（check は存在だけを確かめる）\n');
  for (const path of ['product.config.json', 'apps', 'work', '.harness', '.gitignore', 'node_modules']) assert.ok(!existsSync(join(root, path)), `案件のファイル・階層を写さない: ${path}`);
  assert.ok(existsSync(join(root, 'tools/harness.mjs')) && existsSync(join(root, 'harness/skills')), '配布の管理対象は写す');
  git(scratch, root, ['init', '-q', '-b', 'main']);
  return { scratch, root };
}

test('check: commit 済みの証拠の変更を stdout に警告として出し（件数・先頭 6 件・ほか N 件・直し方）、終了コードと stderr の指摘の一覧は変えない', async (t) => {
  const { scratch, root } = await harnessCopy(t);
  const names = ['01.json', '02.json', '03.json', '04.json', '05.json', '06.json', 'sub/07.png', '日本語の結果.md'].map((name) => `work/evidence/2026-10-01-e2e/${name}`);
  for (const path of names) await put(root, path, `${path}\n`);
  git(scratch, root, ['add', 'work/evidence']);
  git(scratch, root, ['commit', '-q', '-m', '証拠']);

  // 変更が無ければ従来どおり（警告なし・stderr なし・exit 0）。
  const clean = harness(scratch, root, ['check']);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stdout.trim(), 'Harness check passed.');
  assert.equal(clean.stderr, '');

  // 7 件を書き換え、1 件を消す（テストが固定のフォルダーに上書きした状態）。
  for (const path of names.filter((name) => !name.endsWith('06.json'))) await put(root, path, `${path}（上書き）\n`);
  await rm(join(root, 'work/evidence/2026-10-01-e2e/06.json'));
  const warned = harness(scratch, root, ['check']);
  assert.equal(warned.status, 0, `検出だけなら exit 0: ${warned.stderr}`);
  assert.equal(warned.stderr, '', 'stderr には出さない');
  const lines = warned.stdout.trim().split(/\r?\n/);
  assert.match(lines[0], /^警告: commit 済みの証拠（work\/evidence\/）が 8 件/);
  assert.deepEqual(lines.slice(1, 7), [...names].sort().slice(0, 6).map((path) => `  ${path}`));
  assert.equal(lines[7], '  ほか 2 件');
  assert.match(lines[8], /^直し方: .*test-results\/.*新しいファイル.*利用者が決め/);
  assert.equal(lines.at(-1), 'Harness check passed.');
  assert.ok(!lines.some((line) => line.startsWith('- ')), lines.join('\n'));

  // 他の問題があれば従来どおり exit 1。指摘の一覧（stderr の "- " 行）に証拠の警告を混ぜない。
  await rm(join(root, 'docs/USAGE.md'));
  const failed = harness(scratch, root, ['check']);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /^Harness check failed:/m);
  const problems = failed.stderr.split(/\r?\n/).filter((line) => line.startsWith('- '));
  assert.ok(problems.includes('- Missing required file: docs/USAGE.md'), problems.join('\n'));
  assert.ok(!failed.stderr.includes('work/evidence') && !failed.stderr.includes('警告'), failed.stderr);
  assert.match(failed.stdout, /^警告: commit 済みの証拠（work\/evidence\/）が 8 件/m);
  assert.doesNotMatch(failed.stdout, /Harness check passed/);
});

test('check の試験の写し: 案件独自の skill（.github/skills・.claude/skills にあり正本が無いもの）は写さず、写しの check が通る', async (t) => {
  const sourceScratch = await scratchFolder(t);
  const source = join(sourceScratch, 'project');
  await copyManaged(repository, source);
  for (const path of ['.github/skills/product-only/SKILL.md', '.claude/skills/product-only/SKILL.md']) await put(source, path, '---\nname: product-only\ndescription: 案件独自の skill\n---\n');
  const { scratch, root } = await harnessCopy(t, source);
  for (const path of ['.github/skills/product-only', '.claude/skills/product-only']) assert.ok(!existsSync(join(root, path)), `案件独自の skill を写さない: ${path}`);
  for (const path of ['.github/skills/build-work/SKILL.md', '.claude/skills/build-work/SKILL.md']) assert.ok(existsSync(join(root, path)), `正本のある skill の生成物は写す: ${path}`);
  const result = harness(scratch, root, ['check']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'Harness check passed.');
});

// ---- platform check の実行時の表示 ----
const DEV_HOST = 'https://dev.cloud.databricks.com', PROD_HOST = 'https://prod.cloud.databricks.com';
const platformRules = {
  schemaVersion: 1, platform: { id: 'acme', version: '2026-10' },
  environments: [
    { id: 'dev', role: 'development', match: { workspaceHost: DEV_HOST }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: 'agent' } },
    { id: 'prod', role: 'production', match: { workspaceHost: PROD_HOST, catalog: 'prod_sales' }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: 'human', route: 'リリース手順書' } },
  ],
  targets: { dev: 'dev', prod: 'prod' },
  approval: { actor: '利用者', decidedAt: '2026-10-04T00:00:00Z', evidence: 'work/evidence/platform/2026-10-04-decision.md', provenance: 'human-decision-record' },
};
const databricksResponses = (overrides = {}) => ({
  'bundle validate': { bundle: { name: 'smoke', mode: 'development' }, workspace: { host: DEV_HOST, root_path: '/Workspace/Users/a@x/.bundle/smoke/dev' }, resources: { jobs: { j: { name: 'j' } } } },
  'auth profiles': { profiles: [{ name: 'DEV', host: DEV_HOST }] },
  'auth describe': { status: 'success', details: { host: DEV_HOST } },
  'current-user me': { userName: 'a@x' },
  'api get': { workspace_id: 1234 },
  'grants get-effective': { privilege_assignments: [] },
  'catalogs get': { name: 'prod_sales', owner: 'platform-admins' },
  ...overrides,
});

// 偽の databricks: 子プロセスの中で databricks の呼び出しだけを差し替える（通信も認証もしない）。git は本物を呼ぶ。
async function fakeDatabricksPreload(scratch, name, responses) {
  const path = join(scratch, `${name}.mjs`);
  await writeFile(path, [
    "import childProcess from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    `const responses = ${JSON.stringify(responses)};`,
    'const original = childProcess.spawnSync;',
    'childProcess.spawnSync = (command, args = [], options) => {',
    "  if (command !== 'databricks') return original(command, args, options);",
    "  const response = responses[args.slice(0, 2).join(' ')];",
    "  if (response === undefined) return { pid: 0, output: [], status: 1, signal: null, stdout: '', stderr: 'unknown' };",
    "  return { pid: 0, output: [], status: 0, signal: null, stdout: JSON.stringify(response), stderr: '' };",
    '};',
    'syncBuiltinESMExports();',
    '',
  ].join('\n'));
  return path;
}

// platform check が動く案件を作り、全部をコミットする（tools/ は .git/info/exclude で外してある）。
async function committedPlatformProject(t) {
  const { scratch, root } = await project(t);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await put(root, 'product.config.json', JSON.stringify({ schemaVersion: 1, name: 'smoke', displayName: 'smoke', initializedAt: '2026-01-01T00:00:00Z' }));
  await put(root, 'databricks.yml', 'bundle:\n  name: smoke\ninclude:\n  - resources/*.yml\ntargets:\n  dev:\n    mode: development\n  prod:\n    mode: production\n');
  await put(root, 'resources/job.yml', 'resources:\n  jobs:\n    j:\n      name: j\n');
  await put(root, 'platform.config.json', JSON.stringify(platformRules));
  git(scratch, root, ['add', 'harness', 'product.config.json', 'databricks.yml', 'resources', 'platform.config.json']);
  git(scratch, root, ['commit', '-q', '-m', '初回']);
  return { scratch, root, head: git(scratch, root, ['rev-parse', 'HEAD']) };
}

// 未追跡の件数（全体と work/）を git 自身に数えさせる。
function untrackedCounts(scratch, root) {
  const paths = git(scratch, root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  return { total: paths.length, work: paths.filter((path) => path.startsWith('work/')).length };
}

test('platform check: 全部コミット済みなら、チェック自身が書いた証拠を数えずに「未コミット: なし」と出す', async (t) => {
  const { scratch, root, head } = await committedPlatformProject(t);
  assert.deepEqual(untrackedCounts(scratch, root), { total: 0, work: 0 });
  const passing = harness(scratch, root, ['platform', 'check', '--target', 'dev', '--profile', 'DEV'], { preload: await fakeDatabricksPreload(scratch, 'pass', databricksResponses()) });
  assert.equal(passing.status, 0, passing.stderr);
  const output = JSON.parse(passing.stdout);
  assert.equal(output.result, 'pass');
  // チェックは証拠を書いた（実行の後には未追跡がある）が、要約はチェックの前の状態を示す。
  const after = untrackedCounts(scratch, root);
  assert.ok(after.work >= 1, `チェックが work/ に証拠を書いた: ${JSON.stringify(after)}`);
  assert.ok(git(scratch, root, ['ls-files', '--others', '--exclude-standard']).includes(output.evidence), output.evidence);
  assert.equal(uncommittedLine(passing.stderr), '未コミット: なし');
  assert.ok(passing.stderr.includes(`HEAD ${head.slice(0, 7)}（main）`), passing.stderr);
  // 同じ状態で git-state を実行すると、チェックの証拠の分が未追跡として数えられる（要約が読む時点の違いの確認）。
  const later = harness(scratch, root, ['git-state']);
  assert.equal(uncommittedLine(later.stdout), `未コミット: 計 ${after.total} 件（うち work/ の記録 ${after.work} 件）。内訳は変更 0 件・未追跡 ${after.total} 件`);
});

test('platform check: 実行の後に同じ Git の要約を標準エラーに出し、標準出力の JSON・保存する記録・合否は変えない', async (t) => {
  const { scratch, root, head } = await committedPlatformProject(t);
  await put(root, 'resources/job.yml', 'resources:\n  jobs:\n    j:\n      name: j2\n');

  const passing = harness(scratch, root, ['platform', 'check', '--target', 'dev', '--profile', 'DEV'], { preload: await fakeDatabricksPreload(scratch, 'pass', databricksResponses()) });
  assert.equal(passing.status, 0, passing.stderr);
  const output = JSON.parse(passing.stdout);
  assert.equal(output.result, 'pass');
  assert.ok(!Object.keys(output).some((key) => /git/i.test(key)), '標準出力の JSON に Git の欄を足さない');
  assert.match(passing.stderr, /Git の状態/);
  // チェックの前の状態（変更 1 件・未追跡 0 件）を示す。チェック自身の証拠は数えない。
  assert.equal(uncommittedLine(passing.stderr), '未コミット: 計 1 件（うち work/ の記録 0 件）。内訳は変更 1 件・未追跡 0 件');
  assert.ok(passing.stderr.includes(`HEAD ${head.slice(0, 7)}（main）`), passing.stderr);
  assert.match(passing.stderr, /リモート: 未設定/);
  // 保存する記録は従来どおりの形（schema の追加の欄なし）で、判定に使える。
  const evidence = JSON.parse(await readFile(join(root, output.evidence), 'utf8'));
  const { evidence: _path, ...printed } = output;
  assert.deepEqual(Object.keys(evidence).sort(), Object.keys(printed).sort());
  assert.equal((await verifyCheckRecord(root, output.fingerprint)).ok, true);

  // 不合格でも要約を出し、終了コード 1 と JSON の結果は変えない。件数は不合格のチェックの前の状態（1 回目の証拠を含む）。
  const beforeFailing = untrackedCounts(scratch, root);
  assert.ok(beforeFailing.work >= 1, JSON.stringify(beforeFailing));
  const failing = harness(scratch, root, ['platform', 'check', '--target', 'dev', '--profile', 'DEV'], {
    preload: await fakeDatabricksPreload(scratch, 'fail', databricksResponses({ 'bundle validate': { bundle: { mode: 'development' }, workspace: { host: PROD_HOST, root_path: '/x' }, resources: {} } })),
  });
  assert.equal(failing.status, 1, failing.stderr);
  assert.equal(JSON.parse(failing.stdout).result, 'fail');
  assert.match(failing.stderr, /Git の状態/);
  assert.equal(uncommittedLine(failing.stderr), `未コミット: 計 ${1 + beforeFailing.total} 件（うち work/ の記録 ${beforeFailing.work} 件）。内訳は変更 1 件・未追跡 ${beforeFailing.total} 件`);
});

test('release-work: 準備の最初に git-state を実行し（dev でも）、件数と HEAD を示し、出す版の判断は本番など人が行う反映の時に求め、配備した版（HEAD と件数）を記録に残す（正本と生成物）', async () => {
  for (const path of ['harness/skills/release-work/SKILL.md', '.claude/skills/release-work/SKILL.md', '.github/skills/release-work/SKILL.md']) {
    const text = await readFile(join(repository, path), 'utf8');
    assert.ok(text.includes('node tools/harness.mjs git-state'), `${path}: git-state の実行`);
    assert.match(text, /git-state[^\n]*(?:読み取りだけ)[^\n]*止めない/, `${path}: 読み取りだけで止めない`);
    const step = text.split('\n').find((line) => line.startsWith('1. ') && line.includes('git-state'));
    assert.ok(step, `${path}: 手順 1 が git-state の実行`);
    assert.match(step, /準備の最初に、dev への配備でも必ず `node tools\/harness\.mjs git-state` を実行/, `${path}: dev でも準備の最初に実行`);
    assert.match(step, /未コミットの件数（うち work\/ の記録の件数）と HEAD を利用者に示す/, `${path}: 件数と HEAD を示す`);
    assert.match(step, /dev への配備では[^。]*示して記録[^。]*止めない[^。]*聞き直さない/, `${path}: dev は示して記録するだけで止めない・聞き直さない`);
    // 判断を求める文は、どれも本番など人が行う反映の時のこと。
    const asking = step.split('。').filter((sentence) => /判断を[^。]*求める/.test(sentence));
    assert.ok(asking.length >= 1, `${path}: 判断を求める文がある`);
    for (const sentence of asking) assert.match(sentence, /本番など人が行う反映（dev 以外）の準備では/, `${path}: 判断を求めるのは本番など人が行う反映の時: ${sentence}`);
    assert.match(step, /本番など人が行う反映（dev 以外）の準備では[^。]*未コミット[^。]*未 push[^。]*リモート未設定[^。]*反映を止めずに[^。]*どの版を出すかの判断を利用者に求める/, `${path}: 本番などでは示す状態と判断`);
    assert.match(text, /work\/ の記録/, `${path}: work/ の記録の件数`);
    assert.match(text, /どの版を出すか/, `${path}: 判断を求める`);
    assert.match(text, /コミットしてから HEAD を出す/, `${path}: 選択肢（コミット）`);
    assert.match(text, /含める範囲を明示/, `${path}: 選択肢（未コミットを含める範囲）`);
    assert.match(text, /見送る/, `${path}: 選択肢（見送る）`);
    assert.match(text, /履歴の写し（バックアップ）/, `${path}: リモートが無い時のバックアップ`);
    assert.match(text, /git add -A[^\n]*しない/, `${path}: 判断の代わりに一括 commit しない`);
    assert.match(text, /配備した版（HEAD[^\n]*未コミット[^\n]*件数[^\n]*範囲/, `${path}: 記録に HEAD と未コミットの範囲`);
    assert.match(text, /配備した版（HEAD と未コミットの件数（うち work\/ の記録の件数）。/, `${path}: dev でも記録に HEAD と件数を残す`);
    // 既存の意味は変えない。
    assert.match(text, /本番・破壊的な操作は、組織の承認済みリリース手順で人が行う/, path);
    assert.match(text, /hookに止められたコマンドを、利用者に代わりに実行してもらって回避しない/, path);
  }
});
