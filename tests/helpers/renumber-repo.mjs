// 番号の重なりの試験（requirements-renumber*.test.mjs）が使う、使い捨てのリポジトリの材料。
// - git は、試験の中の一時フォルダーに作るリポジトリだけで動かす（共有の場所 hub と、人ごとの clone。ネットワークには出ない）。
// - 材料の hub（tests/fixtures/requirements-v3/ の写し・表示・git init・commit）は、試験のファイルごとに 1 回だけ作り、各試験はその写しから始める。
// - .gitattributes は、ここに書いた 2 行を使う（案件の根の .gitattributes は読まない。案件が自分の版を残していても、この試験は同じに動く）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequirementDocument } from '../../tools/lib/product-documents.mjs';
import { parseIdRecordText } from '../../tools/lib/requirements-id-sources.mjs';
import { readDuplicateIds } from '../../tools/lib/requirements-duplicates.mjs';
import { checkRequirementSet, writeRequirementViews } from '../../tools/lib/requirements-views.mjs';

export const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const SET = 'docs/product/requirements';
export const RECORD = `${SET}/番号の記録.json`;
export const UNIT = '発送の登録';
export const FUNCTION_ID = 'FN-12';
// 番号の記録を衝突させない行（配る .gitattributes にも同じ行がある事は、開発元だけの試験が確かめる）。
export const UNION_LINE = 'docs/product/requirements/番号の記録.json merge=union';
export const temporaryBase = await realpath(tmpdir());
export const hasGit = spawnSync('git', ['--version'], { shell: false, windowsHide: true }).status === 0;

// この試験の git（試験が打つ物も、道具が中で打つ物も）は、PC の設定を読まず、この一時の設定だけを読む。最初に使う時に 1 回だけ用意する。
let prepared = null;
let seedHome = null;
// 後始末は、試験のファイルの終わりに 1 回（試験の中で登録すると、その試験の終わりに消えてしまう）。
test.after(async () => { if (!seedHome) return; assert.ok(seedHome.startsWith(temporaryBase + sep)); await rm(seedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
function prepare() {
  prepared ??= (async () => {
    const home = await mkdtemp(join(temporaryBase, 'harness-renumber-seed-'));
    seedHome = home;
    await writeFile(join(home, 'gitconfig'), '[user]\n\tname = tester\n\temail = tester@example.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n\tfscache = true\n[gc]\n\tauto = 0\n[advice]\n\tdetachedHead = false\n');
    for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = join(home, 'gitconfig');
    process.env.GIT_TERMINAL_PROMPT = '0';
    if (!hasGit) return { home, seed: null };
    // 材料の hub。形 3 の正本の組（表示つき）と、番号の記録を衝突させない .gitattributes を持つ。
    const seed = join(home, 'hub');
    await mkdir(join(seed, 'docs/product'), { recursive: true });
    await cp(join(repository, 'tests/fixtures/requirements-v3'), join(seed, SET), { recursive: true });
    await writeFile(join(seed, '.gitattributes'), `* text=auto eol=lf\n${UNION_LINE}\n`);
    await mkdir(join(seed, 'docs/product/intake/20261201-000000-000-発送'), { recursive: true });
    await writeFile(join(seed, 'docs/product/intake/20261201-000000-000-発送/intake.json'), `${JSON.stringify({ id: '20261201-000000-000-発送', tier: 3, createdAt: '2026-12-01T00:00:00.000Z', status: 'accepted' }, null, 2)}\n`);
    await writeFile(join(seed, '.gitignore'), '*.lock\n.create/\n');
    await writeRequirementViews(join(seed, SET), { tier: 3 });
    gitOk(home, 'init', '-q', '-b', 'main', seed);
    assert.equal(resolve(gitOk(seed, 'rev-parse', '--show-toplevel')).toLowerCase(), resolve(seed).toLowerCase(), '使い捨てのリポジトリの根が一時フォルダーの中である');
    commitAll(seed, 'base');
    // 写しと clone が読むファイルの数を減らす（1 つの pack にまとめる）。
    gitOk(seed, 'repack', '-a', '-d', '-q');
    return { home, seed };
  })();
  return prepared;
}

export function git(root, ...args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', '-C', root, ...args], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 60_000 });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
export function gitOk(root, ...args) {
  const result = git(root, ...args);
  assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}
export async function scratch(t) {
  await prepare();
  const base = await mkdtemp(join(temporaryBase, 'harness-renumber-'));
  t.after(async () => { assert.ok(base.startsWith(temporaryBase + sep)); await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  return base;
}
// 共有の場所（hub）。材料の hub の写し。attributes: false で、番号の記録の行を抜いた .gitattributes にする。branch で、既定の枝の名前を変える。
export async function hub(t, { attributes = true, branch = 'main' } = {}) {
  const base = await scratch(t);
  const root = join(base, 'hub');
  await cp((await prepare()).seed, root, { recursive: true });
  assert.equal(resolve(gitOk(root, 'rev-parse', '--show-toplevel')).toLowerCase(), resolve(root).toLowerCase(), '使い捨てのリポジトリの根が一時フォルダーの中である');
  if (!attributes) { await writeFile(join(root, '.gitattributes'), '* text=auto eol=lf\n'); commitAll(root, '番号の記録の行の無い .gitattributes'); }
  if (branch !== 'main') gitOk(root, 'branch', '-m', 'main', branch);
  return { base, root, branch };
}
// 形 3 の正本の組の写しだけ（git なし）。
export async function plainProject(t) {
  const root = join(await scratch(t), 'project');
  await mkdir(join(root, 'docs/product'), { recursive: true });
  await cp(join(repository, 'tests/fixtures/requirements-v3'), join(root, SET), { recursive: true });
  return root;
}
export function clone(shared, name, from = shared.root) {
  const root = join(shared.base, name);
  gitOk(shared.base, 'clone', '-q', from, root);
  return root;
}
export const commitAll = (root, message) => { gitOk(root, 'add', '-A'); gitOk(root, 'commit', '-q', '-m', message); };
// 取り込みの後始末。表示/（道具が正本から作る物）がぶつかった時は、案内のとおり、取り込みの途中で表示を作り直して続ける。正本がぶつかった時は失敗にする。
export async function settle(root, merged) {
  if (merged.status === 0) return { conflicted: [] };
  const conflicted = gitOk(root, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
  assert.ok(conflicted.length && conflicted.every(path => path.startsWith(`${SET}/表示/`)), `ぶつかるのは表示だけ: ${conflicted.join('、')}\n${merged.stdout}${merged.stderr}`);
  await writeRequirementViews(join(root, SET), { tier: 3 });
  const left = Object.entries(await snapshot(root, ['docs'])).filter(([, text]) => /^<{7} /m.test(text)).map(([path]) => path);
  assert.deepEqual(left, [], '表示を作り直すと、合わせた時の印が消える');
  commitAll(root, '取り込み（表示を作り直した）');
  return { conflicted };
}
export const mergeIn = (root, ref) => settle(root, git(root, 'merge', '--no-edit', ref));
// hub が、その人の枝を取り込む（hub の側から読む）。
export async function hubTakes(shared, from, branch = 'main') {
  gitOk(shared.root, 'fetch', '-q', from, branch);
  return mergeIn(shared.root, 'FETCH_HEAD');
}
// 要求の文書の「説明」の節に 1 行足す（受入条件の節には足さない）。
export async function addNote(path, note) {
  const text = await readFile(path, 'utf8');
  assert.equal(text.split('## 説明\n\n').length, 2);
  const next = text.replace('## 説明\n\n', () => `## 説明\n\n${note}\n\n`);
  await writeFile(path, next);
  return next;
}
// 雛形の行を埋めた要求の文書の文（点検の失敗が 0 件の、書き終えた形）。
export function filled(text, created, title) {
  for (const [from, to] of [['目標: 未確定', '目標: G-02'], ['出どころ: 依頼', '出どころ: AI の提案'], ['状態: 合意待ち', '状態: 提案'], ['優先度: 未確定', '優先度: 重要'],
    ['答える人: 依頼した人', '答える人: 倉庫担当'], ['機能: 未確定', `機能: ${FUNCTION_ID}`], ['| 未確定 | 未確定 | 未確定 |', `| ${title} | 倉庫担当 | 一覧で確かめる |`],
    [`- ${created.acceptance}: 未確定（`, `- ${created.acceptance}: ${title}と、結果が一覧に出る（`]]) {
    assert.equal(text.split(from).length, 2, from);
    text = text.replace(from, () => to);
  }
  return text;
}
// 要求を道具で足し、雛形の行を埋める。views: true で表示も作り直す（表示のぶつかりや点検を見る試験だけ。ほかは renumber --write が作り直す）。
export async function addRequirement(root, title, { views = false } = {}) {
  const created = await quiet(() => createRequirementDocument(root, { unit: UNIT, title }));
  const path = join(root, created.path);
  await writeFile(path, filled(await readFile(path, 'utf8'), created, title));
  if (views) await writeRequirementViews(join(root, SET), { tier: 3 });
  return created;
}
// 同じ番号・別の題の要求の文書を、もう 1 つ置く（番号の重なりを、git を使わずに作る）。
export async function addTwin(root, created, fromTitle, title) {
  const twin = created.path.replace(fromTitle, title);
  assert.notEqual(twin, created.path);
  await writeFile(join(root, twin), (await readFile(join(root, created.path), 'utf8')).replace(`# ${fromTitle}`, `# ${title}`));
  return twin;
}
// 道具が stderr に出す 1 行を集める（console.error）。
export async function quiet(action, lines = []) {
  const original = console.error;
  console.error = (...args) => { lines.push(args.join(' ')); };
  try { return await action(); } finally { console.error = original; }
}
export async function snapshot(root, directories = ['docs', 'work']) {
  const found = {};
  const walk = async relative => {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(path); else found[path] = await readFile(join(root, path), 'utf8');
    }
  };
  for (const directory of directories) if (existsSync(join(root, directory))) await walk(directory);
  return found;
}
export const duplicateIds = async root => (await readDuplicateIds(root)).duplicates.map(entry => entry.id).sort();
export const checkErrors = async root => (await checkRequirementSet(join(root, SET), { tier: 3 })).errors.map(entry => `${entry.code} ${entry.document ?? ''} ${entry.id ?? ''} ${entry.detail ?? ''}`);
export const recordOf = async root => parseIdRecordText(await readFile(join(root, RECORD), 'utf8'));
