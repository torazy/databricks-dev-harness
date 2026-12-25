// テストの出力先を返すヘルパー testOutputDir。
// 案件で 13 本の e2e が work/evidence/<固定の日付フォルダー>/ に直接書き出し、実行のたびに追跡済みの証拠 90 件が書き換わった。
// 既定は test-results/<名前>/ に出し、work/evidence/ へは HARNESS_EVIDENCE_DIR で新しいフォルダーを指定した時だけ書く。
// 一時フォルダーで実際の git を使い、利用者の git 設定・hook・GIT_ 変数・HARNESS_EVIDENCE_DIR を持ち込まない。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandResult } from '../tools/lib/shared.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporaryBase = await realpath(tmpdir());
// 実装前に個別のケースとして落ちるよう、部品は各ケースの中で読み込む。
const helper = () => import('../tools/lib/test-output.mjs');

async function scratchFolder(t) {
  const scratch = await mkdtemp(join(temporaryBase, 'harness-test-output-'));
  t.after(async () => { assert.ok(scratch.startsWith(`${temporaryBase}${sep}`)); await rm(scratch, { recursive: true, force: true }); });
  await mkdir(join(scratch, 'empty-hooks'), { recursive: true });
  await writeFile(join(scratch, 'gitconfig'), '');
  return scratch;
}

// 利用者の git 設定・環境変数（GIT_DIR など）と、試験を実行した環境の HARNESS_EVIDENCE_DIR を持ち込まない。上の階層のリポジトリも探さない。
function isolatedEnvironment(scratch, overrides = {}) {
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name) && !/^HARNESS_EVIDENCE_DIR$/i.test(name) && name !== 'HARNESS_DATABRICKS_COMMAND');
  return { ...Object.fromEntries(inherited), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratch, 'gitconfig'), GIT_CEILING_DIRECTORIES: scratch, ...overrides };
}

function git(scratch, cwd, args) {
  const isolated = ['-c', 'user.name=Harness Test', '-c', 'user.email=harness-test@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false',
    '-c', `core.hooksPath=${join(scratch, 'empty-hooks')}`, '-c', `init.templateDir=${join(scratch, 'empty-hooks')}`, '-c', 'core.autocrlf=false'];
  const result = spawnSync('git', [...isolated, ...args], { cwd, encoding: 'utf8', shell: false, timeout: 60_000, env: isolatedEnvironment(scratch) });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.error?.message}`);
  return result.stdout.trim();
}

// ヘルパーが呼ぶ git も、利用者の git 設定を持ち込まない環境で動かす（呼び方の引数・cwd・timeout はヘルパーのまま）。
function isolatedRunner(scratch) {
  return (command, args, options) => commandResult(command, args, { ...options, env: isolatedEnvironment(scratch, { LANGUAGE: 'C', LC_ALL: 'C' }) });
}

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function isDirectory(path) {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

const digest = async (path) => createHash('sha256').update(await readFile(path)).digest('hex');

// 案件の形の一時フォルダー。init なら git init して README だけを commit する。
async function project(t, { init = true } = {}) {
  const scratch = await scratchFolder(t);
  const root = join(scratch, 'project');
  await mkdir(root, { recursive: true });
  if (init) {
    git(scratch, root, ['init', '-q', '-b', 'main']);
    await put(root, 'README.md', '# 案件\n');
    git(scratch, root, ['add', 'README.md']);
    git(scratch, root, ['commit', '-q', '-m', '初回']);
  }
  return { scratch, root, runner: isolatedRunner(scratch) };
}

test('testOutputDir: 既定では <root>/test-results/<name>/ を作って返し、work/evidence/ の下を返さない。再実行では同じフォルダーを再利用する', async (t) => {
  const { testOutputDir } = await helper();
  const { root, runner } = await project(t, { init: false });
  const first = testOutputDir('e2e', { root, env: {}, runner });
  assert.equal(first, join(root, 'test-results', 'e2e'));
  assert.ok(await isDirectory(first), 'フォルダーを作る');
  assert.ok(relative(join(root, 'work', 'evidence'), first).startsWith(`..${sep}`), 'work/evidence/ の下ではない');
  await writeFile(join(first, 'trace.zip'), 'old');
  // 2 回目は同じフォルダーを返し、既存のファイルを消さない（再利用してよい）。
  assert.equal(testOutputDir('e2e', { root, env: {}, runner }), first);
  assert.equal(await readFile(join(first, 'trace.zip'), 'utf8'), 'old');
  // 環境変数が空なら指定が無いのと同じ。日本語の名前もそのまま 1 階層として受け付ける。
  assert.equal(testOutputDir('画面の確認', { root, env: { HARNESS_EVIDENCE_DIR: '' }, runner }), join(root, 'test-results', '画面の確認'));
  assert.ok(!existsSync(join(root, 'work')), '既定では work/ を作らない');
});

test('testOutputDir: HARNESS_EVIDENCE_DIR が work/evidence/ の下を指す時だけ <値>/<name>/ を返す。commit 前の再実行と複数 worker は許し、commit した後の同じ値は拒否する', async (t) => {
  const { testOutputDir } = await helper();
  const { scratch, root, runner } = await project(t);
  const value = 'work/evidence/2026-10-22-e2e';
  const env = { HARNESS_EVIDENCE_DIR: value };
  const target = join(root, 'work', 'evidence', '2026-10-22-e2e', 'e2e');
  assert.equal(testOutputDir('e2e', { root, env, runner }), target);
  assert.ok(await isDirectory(target));
  assert.ok(!existsSync(join(root, 'test-results')), '指定がある時は test-results/ を作らない');
  await writeFile(join(target, 'result.json'), '{"run":1}\n');
  // commit 前の再実行（同じ値で 2 回目）は許す。索引に足しただけ（未 commit）でも許す。
  assert.equal(testOutputDir('e2e', { root, env, runner }), target);
  git(scratch, root, ['add', 'work/evidence']);
  assert.equal(testOutputDir('e2e', { root, env, runner }), target);
  // Playwright の複数 worker が同じ値を使う（別の名前・同じ名前）ことも許す。
  assert.equal(testOutputDir('worker-1', { root, env, runner }), join(root, 'work', 'evidence', '2026-10-22-e2e', 'worker-1'));
  assert.equal(testOutputDir('worker-2', { root, env, runner }), join(root, 'work', 'evidence', '2026-10-22-e2e', 'worker-2'));
  // 絶対パスで指定しても同じ場所。
  assert.equal(testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: join(root, value) }, runner }), target);

  // commit した後に同じ値で再実行すると拒否する（別の名前でも、そのフォルダーには commit 済みの証拠がある）。
  git(scratch, root, ['commit', '-q', '-m', '証拠']);
  const before = await digest(join(target, 'result.json'));
  assert.throws(() => testOutputDir('e2e', { root, env, runner }), /commit 済み/);
  assert.throws(() => testOutputDir('other', { root, env, runner }), /commit 済み/);
  assert.ok(!existsSync(join(root, 'work', 'evidence', '2026-10-22-e2e', 'other')), '拒否した時はフォルダーを作らない');
  assert.equal(await digest(join(target, 'result.json')), before, 'commit 済みの証拠を変えない');
  // 新しいフォルダーなら許す。名前の接頭辞が同じだけのフォルダーは別のフォルダーとして扱う。
  assert.equal(testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: `${value}-2` }, runner }), join(root, 'work', 'evidence', '2026-10-22-e2e-2', 'e2e'));
});

test('testOutputDir: work/evidence/ の外・work/evidence/ そのもの・不正な name は拒否し、フォルダーを作らない', async (t) => {
  const { testOutputDir } = await helper();
  const { scratch, root, runner } = await project(t);
  const outside = ['test-results/x', 'work', 'work/evidence-other/x', 'work/log/x', '../outside', join(scratch, 'elsewhere'), 'work/evidence/../sessions/x'];
  for (const value of outside) {
    assert.throws(() => testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: value }, runner }), /work\/evidence\/ の下/, value);
  }
  for (const value of ['work/evidence', 'work/evidence/', 'work/evidence/.', join(root, 'work', 'evidence')]) {
    assert.throws(() => testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: value }, runner }), /work\/evidence\/ そのもの/, value);
  }
  assert.ok(!existsSync(join(scratch, 'elsewhere')) && !existsSync(join(root, 'work')) && !existsSync(join(scratch, 'outside')), '拒否した時はどこにもフォルダーを作らない');

  const invalid = ['', '.', '..', 'a/b', 'a\\b', '../x', '..\\x', 'x/..', 'a..b', 'C:x', 'name.', 'name ', 'nul', 'a\nb', 'a\u0000b', 'a*b'];
  for (const name of invalid) {
    assert.throws(() => testOutputDir(name, { root, env: {}, runner }), /1 階層のフォルダー名/, JSON.stringify(name));
    assert.throws(() => testOutputDir(name, { root, env: { HARNESS_EVIDENCE_DIR: 'work/evidence/2026-10-22-e2e' }, runner }), /1 階層のフォルダー名/, JSON.stringify(name));
  }
  for (const name of [undefined, null, 1, ['e2e']]) assert.throws(() => testOutputDir(name, { root, env: {}, runner }), /1 階層のフォルダー名/, String(name));
  assert.ok(!existsSync(join(root, 'test-results')) && !existsSync(join(root, 'work')), '不正な name ではフォルダーを作らない');
});

// 綴り違いの形: work/evidence/2026-10-22-e2e を commit した後に 2026-10-22-E2E を許すと、commit 済みの result.json が書き換わる。
// 大文字小文字を区別しないファイルシステム（Windows・macOS の既定）では綴り違いが同じフォルダーを指すので拒否する。
// 区別するファイルシステム（Linux の既定）では綴りの違うフォルダーは別のフォルダーなので許す。どちらかは実際のファイルシステムで確かめ、Windows・macOS は区別しない側として扱う。
test('testOutputDir: 大文字小文字だけが違う HARNESS_EVIDENCE_DIR（フォルダー名・work・evidence の綴り違い）で commit 済みの証拠を上書きしない。手元で消したフォルダーの綴り違いも拒否する', async (t) => {
  const { testOutputDir } = await helper();
  const { scratch, root, runner } = await project(t);
  const target = testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: 'work/evidence/2026-10-22-e2e' }, runner });
  await writeFile(join(target, 'result.json'), '{"run":1}\n');
  git(scratch, root, ['add', 'work/evidence']);
  git(scratch, root, ['commit', '-q', '-m', '証拠']);
  const before = await digest(join(target, 'result.json'));
  const status = () => git(scratch, root, ['status', '--porcelain', '--untracked-files=all']);
  const insensitiveFs = existsSync(join(root, 'work', 'evidence', '2026-10-22-E2E'));
  const insensitive = insensitiveFs || process.platform === 'win32' || process.platform === 'darwin';
  const call = (value, name = 'e2e') => () => testOutputDir(name, { root, env: { HARNESS_EVIDENCE_DIR: value }, runner });

  // フォルダー名だけの綴り違い。区別しない環境では commit 済みとして拒否する（別の name でも）。
  const folderVariants = ['work/evidence/2026-10-22-E2E', 'work/evidence/2026-10-22-E2e/'];
  // work・evidence の綴り違い。Windows では同じフォルダーとして commit 済みを見つけ、macOS・Linux では work/evidence/ の外として拒否する。
  const rootVariants = ['WORK/EVIDENCE/2026-10-22-e2e', 'Work/Evidence/2026-10-22-e2e/', 'work/EVIDENCE/2026-10-22-e2e', 'WORK/evidence/2026-10-22-E2E', join(root, 'Work', 'evidence', '2026-10-22-e2e')];
  if (insensitive) {
    for (const value of folderVariants) {
      assert.throws(call(value), /commit 済み/, value);
      assert.throws(call(value, 'other'), /commit 済み/, value);
    }
  }
  for (const value of rootVariants) assert.throws(call(value), insensitive ? /commit 済み|work\/evidence\/ の下/ : /work\/evidence\/ の下/, value);
  if (process.platform === 'win32') for (const value of rootVariants) assert.throws(call(value), /commit 済み/, `Windows では同じフォルダーとして commit 済みを見つける: ${value}`);
  assert.equal(await digest(join(target, 'result.json')), before, 'commit 済みの証拠を変えない');
  assert.equal(status(), '', '拒否した後も作業ツリーは汚れない（綴り違いのフォルダーも作らない）');

  // 既にある未 commit のフォルダーを綴り違いで指定して許す時は、実際の綴りで返す（区別しないファイルシステム）。
  const fresh = testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: 'work/evidence/2026-10-23-new' }, runner });
  assert.equal(testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: 'work/evidence/2026-10-23-NEW' }, runner }),
    insensitiveFs ? fresh : join(root, 'work', 'evidence', '2026-10-23-NEW', 'e2e'));
  await rm(join(root, 'work', 'evidence', '2026-10-23-new'), { recursive: true, force: true });
  await rm(join(root, 'work', 'evidence', '2026-10-23-NEW'), { recursive: true, force: true });

  // 手元で消した（HEAD には残っている）フォルダーを綴り違いで作り直すことも拒否する。work/ ごと消した場合も同じ。
  await rm(join(root, 'work', 'evidence', '2026-10-22-e2e'), { recursive: true, force: true });
  if (insensitive) {
    for (const value of folderVariants) assert.throws(call(value), /commit 済み/, `手元で消したフォルダー: ${value}`);
    await rm(join(root, 'work'), { recursive: true, force: true });
    for (const value of [...folderVariants, ...rootVariants]) assert.throws(call(value), /commit 済み|work\/evidence\/ の下/, `work/ ごと消した: ${value}`);
    assert.ok(!existsSync(join(root, 'work')), '拒否した時はフォルダーを作らない');
  } else {
    // 区別するファイルシステムでは、綴りの違うフォルダーは別のフォルダーなので許す。
    assert.equal(call('work/evidence/2026-10-22-E2E')(), join(root, 'work', 'evidence', '2026-10-22-E2E', 'e2e'));
  }
});

// 同じ原因（指定の綴りが実際の綴りと違う）の別の形: Windows の 8.3 形式の短い名前（2026-1~1）でも commit 済みのフォルダーを指せた。
test('testOutputDir: Windows の 8.3 形式の短い名前で commit 済みの証拠のフォルダーを指しても拒否する', async (t) => {
  const { testOutputDir } = await helper();
  const { scratch, root, runner } = await project(t);
  await put(root, 'work/evidence/2026-10-22-e2e-long/e2e/result.json', '{"run":1}\n');
  git(scratch, root, ['add', 'work/evidence']);
  git(scratch, root, ['commit', '-q', '-m', '証拠']);
  const short = 'work/evidence/2026-1~1';
  if (!existsSync(join(root, short))) { t.skip('この環境（ボリューム）では 8.3 形式の短い名前が作られない'); return; }
  assert.throws(() => testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: short }, runner }), /実際の綴りを確かめられません|commit 済み/);
  assert.equal(git(scratch, root, ['status', '--porcelain', '--untracked-files=all']), '');
});

// 末尾の点・空白の形: work/evidence/2026-x. と work/evidence/2026-x  を許すと、Windows では 2026-x と区別のつかない壊れたフォルダーができる。
test('testOutputDir: HARNESS_EVIDENCE_DIR の work/evidence/ より下の各階層にも name と同じ規則（末尾の点・空白、".."、使えない文字、予約名は不可）を掛け、フォルダーを作らない', async (t) => {
  const { testOutputDir } = await helper();
  const { root, runner } = await project(t, { init: false });
  const invalid = ['work/evidence/2026-x.', 'work/evidence/2026-x ', 'work/evidence/2026-x./run', 'work/evidence/2026-x /run', 'work/evidence/run/name.',
    'work/evidence/nul', 'work/evidence/run/com1.txt', 'work/evidence/a..b', 'work/evidence/a*b', 'work/evidence/a?b', 'work/evidence/x:y', 'work/evidence/a\u0001b'];
  for (const value of invalid) {
    assert.throws(() => testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: value }, runner }), /使えない階層名/, JSON.stringify(value));
  }
  assert.ok(!existsSync(join(root, 'work')), '拒否した時はフォルダーを作らない');
  // 規則に合う名前（日本語・途中の点・2 階層）は許す。
  assert.equal(testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: 'work/evidence/2026-10-22.画面/run-1' }, runner }), join(root, 'work', 'evidence', '2026-10-22.画面', 'run-1', 'e2e'));
});

// ディレクトリの symlink（Windows では junction）を作る。権限が無くて作れない時だけ false を返す。
async function linkDirectory(target, path) {
  try { await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir'); return true; }
  catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return false; throw error; }
}

test('testOutputDir: symlink（Windows では junction）を通るパスは拒否し、リンク先に書かない', async (t) => {
  const { testOutputDir } = await helper();
  const { scratch, root, runner } = await project(t);
  const elsewhere = join(scratch, 'elsewhere');
  await mkdir(elsewhere, { recursive: true });
  await mkdir(join(root, 'work', 'evidence'), { recursive: true });
  if (!(await linkDirectory(elsewhere, join(root, 'work', 'evidence', 'link')))) { t.skip('この環境ではディレクトリの symlink・junction を作れない'); return; }
  // 途中の階層・指定したフォルダーそのものがリンク。
  for (const value of ['work/evidence/link/run', 'work/evidence/link']) {
    assert.throws(() => testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: value }, runner }), /symlink/, value);
  }
  assert.ok(!existsSync(join(elsewhere, 'run')) && !existsSync(join(elsewhere, 'e2e')), 'リンク先にフォルダーを作らない');

  // work/ 自体がリンクでも拒否する。
  const other = await project(t);
  const realWork = join(other.scratch, 'real-work');
  await mkdir(join(realWork, 'evidence'), { recursive: true });
  assert.ok(await linkDirectory(realWork, join(other.root, 'work')));
  assert.throws(() => testOutputDir('e2e', { root: other.root, env: { HARNESS_EVIDENCE_DIR: 'work/evidence/run' }, runner: other.runner }), /symlink/);
  assert.ok(!existsSync(join(realWork, 'evidence', 'run')), 'リンク先にフォルダーを作らない');
});

test('testOutputDir: git が無い・Git 管理外・commit が無い時は追跡済みのファイルがあり得ないので許し、git が他の理由で失敗した時は確かめられないので拒否する', async (t) => {
  const { testOutputDir } = await helper();
  const env = { HARNESS_EVIDENCE_DIR: 'work/evidence/2026-10-22-e2e' };
  const outside = await project(t, { init: false });
  assert.equal(testOutputDir('e2e', { root: outside.root, env, runner: outside.runner }), join(outside.root, 'work', 'evidence', '2026-10-22-e2e', 'e2e'), 'Git 管理外は許す');

  const empty = await scratchFolder(t);
  const unborn = join(empty, 'project');
  await mkdir(unborn, { recursive: true });
  git(empty, unborn, ['init', '-q', '-b', 'main']);
  await put(unborn, 'work/evidence/2026-10-22-e2e/staged.json', '{}\n');
  git(empty, unborn, ['add', 'work']);
  assert.equal(testOutputDir('e2e', { root: unborn, env, runner: isolatedRunner(empty) }), join(unborn, 'work', 'evidence', '2026-10-22-e2e', 'e2e'), 'commit が 1 つも無いリポジトリは許す');

  const calls = [];
  const missing = (command, args, options) => { calls.push({ command, args, options }); return { command, args, ok: false, status: null, signal: null, stdout: '', stderr: '', error: 'spawnSync git ENOENT' }; };
  const { root } = await project(t, { init: false });
  assert.equal(testOutputDir('e2e', { root, env, runner: missing }), join(root, 'work', 'evidence', '2026-10-22-e2e', 'e2e'), 'git が無い時は許す');
  assert.ok(calls.length >= 1 && calls.every((call) => call.command === 'git' && call.args.includes('--no-optional-locks') && call.options.cwd === root && call.options.timeout <= 15_000), '案件の root で、index を書き換えない形で git を呼ぶ');
  assert.ok(calls.every((call) => call.options.env?.LC_ALL === 'C'), '表示の言語を固定する');

  const failing = () => ({ ok: false, status: 128, signal: null, stdout: '', stderr: 'fatal: detected dubious ownership in repository\n', error: null });
  assert.throws(() => testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: 'work/evidence/2026-10-23-e2e' }, runner: failing }), /確かめられません/);
  const thrown = () => { throw new Error('boom'); };
  assert.throws(() => testOutputDir('e2e', { root, env: { HARNESS_EVIDENCE_DIR: 'work/evidence/2026-10-24-e2e' }, runner: thrown }), /確かめられません/);
  assert.ok(!existsSync(join(root, 'work', 'evidence', '2026-10-23-e2e')) && !existsSync(join(root, 'work', 'evidence', '2026-10-24-e2e')), '確かめられない時はフォルダーを作らない');
});

test('testOutputDir: root を渡さなければヘルパーの場所（tools/lib/ の 2 つ上）を案件のルートにする。案件のテストを 2 回実行しても作業ツリーは汚れず、HARNESS_EVIDENCE_DIR は既定で process.env から読む', async (t) => {
  const scratch = await scratchFolder(t);
  const root = join(scratch, 'project');
  for (const path of ['tools/lib/test-output.mjs', 'tools/lib/shared.mjs']) await cp(join(repository, path), join(root, path));
  await put(root, '.gitignore', 'test-results/\n');
  await put(root, 'work/evidence/2026-10-01-old/result.json', '{"old":true}\n');
  await put(root, 'tests/e2e.mjs', [
    "import { writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { testOutputDir } from '../tools/lib/test-output.mjs';",
    "const directory = testOutputDir('e2e');",
    "writeFileSync(join(directory, 'result.json'), JSON.stringify({ at: process.hrtime.bigint().toString() }));",
    'console.log(directory);',
    '',
  ].join('\n'));
  git(scratch, root, ['init', '-q', '-b', 'main']);
  git(scratch, root, ['add', '-A']);
  git(scratch, root, ['commit', '-q', '-m', '初回（追跡済みの偽の証拠を含む）']);
  const old = await digest(join(root, 'work/evidence/2026-10-01-old/result.json'));
  const run = (env = {}) => spawnSync(process.execPath, [join(root, 'tests/e2e.mjs')], { cwd: scratch, encoding: 'utf8', shell: false, timeout: 60_000, env: isolatedEnvironment(scratch, env) });
  const status = () => git(scratch, root, ['status', '--porcelain', '--untracked-files=all']);

  for (let index = 0; index < 2; index += 1) {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), join(root, 'test-results', 'e2e'), 'cwd に関わらず案件のルートの test-results/ に出す');
    assert.equal(status(), '', `${index + 1} 回目の後も作業ツリーは汚れない`);
  }

  // 証拠として残すと決めた時だけ、新しいフォルダーが増える。commit 前の再実行は許す。
  const value = 'work/evidence/2026-10-22-e2e';
  for (let index = 0; index < 2; index += 1) {
    const result = run({ HARNESS_EVIDENCE_DIR: value });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), join(root, 'work', 'evidence', '2026-10-22-e2e', 'e2e'));
  }
  const lines = status().split('\n').filter(Boolean);
  assert.deepEqual(lines, ['?? work/evidence/2026-10-22-e2e/e2e/result.json'], '新しいフォルダーのファイルだけが増える');
  git(scratch, root, ['add', 'work/evidence/2026-10-22-e2e']);
  git(scratch, root, ['commit', '-q', '-m', '証拠']);
  const committed = await digest(join(root, 'work/evidence/2026-10-22-e2e/e2e/result.json'));
  // commit した後に同じ値で再実行すると拒否する。既存の追跡済みの証拠のフォルダーも拒否する。
  for (const rejected of [value, 'work/evidence/2026-10-01-old']) {
    const result = run({ HARNESS_EVIDENCE_DIR: rejected });
    assert.notEqual(result.status, 0, `${rejected} は拒否する`);
    assert.match(result.stderr, /commit 済み/);
  }
  assert.equal(await digest(join(root, 'work/evidence/2026-10-22-e2e/e2e/result.json')), committed);
  assert.equal(await digest(join(root, 'work/evidence/2026-10-01-old/result.json')), old);
  assert.equal(status(), '', '拒否した後も作業ツリーは汚れない');
});

// hook は安全装置なので、テスト用の道具を読み込まない（読み込みの連鎖を静的に辿る）。
test('hook（tools/agent-hook.mjs）とその読み込み先は test-output.mjs と git-state.mjs を読み込まない', async () => {
  const seen = new Set();
  const visit = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await readFile(file, 'utf8');
    for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g)) await visit(resolve(dirname(file), match[1]));
  };
  await visit(join(repository, 'tools', 'agent-hook.mjs'));
  const modules = [...seen].map((path) => relative(repository, path).replaceAll('\\', '/'));
  // 連鎖を辿れていることの確かめ（直接の読み込みと、その先の読み込み）。
  for (const expected of ['tools/lib/shared.mjs', 'tools/lib/platform.mjs', 'tools/lib/edit-records.mjs']) assert.ok(modules.includes(expected), `${expected} を辿れる: ${modules.join(', ')}`);
  assert.ok(modules.length > 8, modules.join(', '));
  assert.ok(!modules.includes('tools/lib/test-output.mjs'), `hook が test-output.mjs を読み込んでいる: ${modules.join(', ')}`);
  assert.ok(!modules.includes('tools/lib/git-state.mjs'), `hook が git-state.mjs を読み込んでいる: ${modules.join(', ')}`);
});
