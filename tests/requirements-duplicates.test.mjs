// 番号の重なりを「見つける」側の試験: harness check（案件の CI が回す物）と、会話の開始時の 1 行と、番号の記録の読み方。
// 利用者向けの文書（docs/USAGE.md の「2 人以上で進める」）に書いたコマンドが、書いたとおりに動く事も、同じ写しで確かめる。
// 案件の持ち物の中身は決めつけない（材料は tests/fixtures/requirements-v3/ の写しを、一時フォルダーの案件の形に置く）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harnessManagedPath } from '../tools/lib/distribution.mjs';
import { allocateRequirementIds } from '../tools/lib/product-documents.mjs';
import { idRecordHasMergeMarkers, parseIdRecordText } from '../tools/lib/requirements-id-sources.mjs';
import { RECORD_MARKER_MESSAGE, duplicateIdMessage, duplicateIdNotice, duplicateIdProblems, readDuplicateIds } from '../tools/lib/requirements-duplicates.mjs';
import { NO_DUPLICATES_TEXT } from '../tools/lib/requirements-renumber.mjs';
import { hookFixture } from './helpers/hook.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SET = 'docs/product/requirements';
const RECORD = `${SET}/番号の記録.json`;
const temporaryBase = await realpath(tmpdir());

async function scratch(t, prefix = 'harness-duplicates-') {
  const root = await mkdtemp(join(temporaryBase, prefix));
  t.after(async () => { assert.ok(root.startsWith(`${temporaryBase}${sep}`)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  return root;
}
async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}
const placeSet = root => cp(join(repository, 'tests/fixtures/requirements-v3'), join(root, SET), { recursive: true });
// 同じ番号・別の題の要求の文書（2 人が別々の枝で足した形）。
const requirement = (id, ac, title) => `---\ndoc_format: 3\npart: 要求\nid: ${id}\nまとまり: 発送の登録\n種類: 機能\n目標: G-02\n出どころ: AI の提案\n状態: 提案\n優先度: 重要\n未決: —\n答える人: 倉庫担当\n機能: FN-12\n---\n\n# ${title}\n\n## 説明\n\n${title}。\n\n## 業務での使われ方\n\n| 場面 | 誰が | 何をする |\n|---|---|---|\n| ${title} | 倉庫担当 | 一覧で確かめる |\n\n## 受入条件\n\n- ${ac}: ${title}と、結果が一覧に出る（要求: ${id}）\n`;
const FIRST = `${SET}/要求/REQ-90-売上の訂正を登録する.md`, SECOND = `${SET}/要求/REQ-90-月次の一覧を出力する.md`;
async function placeDuplicates(root) {
  await put(root, FIRST, requirement('REQ-90', 'AC-90', '売上の訂正を登録する'));
  await put(root, SECOND, requirement('REQ-90', 'AC-90', '月次の一覧を出力する'));
}

test('番号の記録の読み方: 合わせた後の形（同じ種類が 2 行・行末のカンマのずれ・合わせた時の印）は大きい方で読み、ほかの読めない記録は今までどおり止める', async t => {
  const clean = '{\n  "schemaVersion": 1,\n  "highest": {\n    "AC": 7,\n    "REQ": 2\n  }\n}\n';
  assert.deepEqual(parseIdRecordText(clean), { highest: { AC: 7, REQ: 2 }, merged: false });
  const union = '{\n  "schemaVersion": 1,\n  "highest": {\n    "AC": 10,\n    "AC": 7,\n    "REQ": 2\n    "REQ": 3\n  }\n}\n';
  assert.deepEqual(parseIdRecordText(union), { highest: { AC: 10, REQ: 3 }, merged: true }, '後ろの行ではなく、大きい方');
  const marked = '{\n  "schemaVersion": 1,\n  "highest": {\n<<<<<<< HEAD\n    "AC": 10,\n    "REQ": 2\n=======\n    "AC": 7,\n    "REQ": 3\n>>>>>>> person-b\n  }\n}\n';
  assert.deepEqual(parseIdRecordText(marked), { highest: { AC: 10, REQ: 3 }, merged: true });
  assert.equal(idRecordHasMergeMarkers(marked), true);
  assert.equal(idRecordHasMergeMarkers(union), false);
  for (const broken of ['{', 'not json', '{\n  "schemaVersion": 1,\n  "highest": {\n    "AC": 10,\n    "AC": "x"\n  }\n}\n', '{\n  "schemaVersion": 2,\n  "highest": {\n    "AC": 1\n  }\n}\n', '{\n  "schemaVersion": 1,\n  "highest": {\n    "AC": 10,\n    "AC": 7,\n    "note": "x"\n  }\n}\n']) {
    assert.ok(parseIdRecordText(broken).error, `読めない記録は止める: ${JSON.stringify(broken).slice(0, 40)}`);
  }
  // 採番: 印の残る記録でも大きい方の次を配り、きれいな JSON に書き戻す。読めない記録は、今までどおりの文で止まる。
  const root = await scratch(t);
  await placeSet(root);
  const base = JSON.parse(await readFile(join(root, RECORD), 'utf8')).highest;
  await writeFile(join(root, RECORD), `{\n  "schemaVersion": 1,\n  "highest": {\n<<<<<<< HEAD\n    "AC": ${base.AC + 5},\n=======\n    "AC": ${base.AC + 9},\n>>>>>>> other\n    "REQ": ${base.REQ}\n  }\n}\n`);
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'AC' })).ids, [`AC-${base.AC + 10}`]);
  assert.equal(JSON.parse(await readFile(join(root, RECORD), 'utf8')).highest.AC, base.AC + 10);
  await writeFile(join(root, RECORD), '{ こわれた');
  await assert.rejects(allocateRequirementIds(root, { kind: 'AC' }), /番号の記録\.json を読めないため、ID を安全に割り当てられません（.*）。記録を直してください。/);
  await writeFile(join(root, RECORD), '{"schemaVersion":2,"highest":{}}');
  await assert.rejects(allocateRequirementIds(root, { kind: 'AC' }), /番号の記録\.json の形が違うため、ID を安全に割り当てられません/);
});

test('重なりの読み: 番号と 2 つの場所を言う。番号の記録の無い案件・要件の組の無い案件・ハーネス本体では、何も読まずに空を返す', async t => {
  const root = await scratch(t);
  await placeSet(root);
  assert.deepEqual(await duplicateIdProblems(root), { problems: [], warning: null }, '材料の組に重なりは無い');
  assert.equal(await duplicateIdNotice(root), null);
  await placeDuplicates(root);
  const found = await readDuplicateIds(root);
  assert.deepEqual(found.duplicates.map(entry => entry.id).sort(), ['AC-90', 'REQ-90']);
  const { problems, warning } = await duplicateIdProblems(root);
  assert.equal(warning, null);
  assert.equal(problems.length, 2);
  const requirementProblem = problems.find(line => line.startsWith('番号 REQ-90 '));
  assert.equal(requirementProblem, `番号 REQ-90 が 2 か所で定義されています: ${FIRST}（4 行目） と ${SECOND}（4 行目）。別々に足した要求を合わせた時に起きます。次の手: node tools/harness.mjs requirements renumber で直し方を確かめ、--write を付けて直す（手で番号を書き換えない）。`);
  assert.equal(requirementProblem, duplicateIdMessage(found.duplicates.find(entry => entry.id === 'REQ-90')));
  assert.equal(await duplicateIdNotice(root), '要件の番号が重なっています（AC-90 ほか 1 件）。先に node tools/harness.mjs requirements renumber で直し方を確かめ、--write で直します（手で番号を書き換えない）。');
  // 番号の記録に残った印。
  const record = await readFile(join(root, RECORD), 'utf8');
  await writeFile(join(root, RECORD), record.replace('    "AC": ', '<<<<<<< HEAD\n    "AC": 1,\n=======\n    "AC": ').replace('    "BR": ', '>>>>>>> other\n    "BR": '));
  assert.equal((await duplicateIdProblems(root)).problems[0], RECORD_MARKER_MESSAGE);
  // 読めない組（階層が深すぎる）は失敗にせず、警告の 1 行。
  await put(root, `${SET}/${Array.from({ length: 30 }, (_, index) => `d${index}`).join('/')}/x.md`, '# x\n');
  const unreadable = await duplicateIdProblems(root);
  assert.deepEqual(unreadable.problems, []);
  assert.match(unreadable.warning, /^警告: 要件の番号の重なりを確かめられませんでした（/);
  assert.equal(await duplicateIdNotice(root), null);

  // 今と変わらない事: 番号の記録が無ければ、形 3 の文書が 2 つ同じ番号でも何も言わない（形 2 だけの案件・組の無い案件・ハーネス本体）。
  const format2 = await scratch(t);
  await put(format2, `${SET}/受注-要件定義.md`, '---\ndoc_format: 2\n---\n# 受注\n\n- REQ-01: a\n- REQ-01: b\n');
  await put(format2, FIRST, requirement('REQ-90', 'AC-90', 'a'));
  await put(format2, SECOND, requirement('REQ-90', 'AC-90', 'b'));
  assert.deepEqual(await duplicateIdProblems(format2), { problems: [], warning: null });
  assert.equal(await duplicateIdNotice(format2), null);
  assert.deepEqual(await duplicateIdProblems(await scratch(t)), { problems: [], warning: null });
  // ハーネス本体の根（番号の記録が無い）。更新した案件の中で回る時は、案件の持ち物を決めつけない。
  if (!existsSync(join(repository, RECORD))) assert.deepEqual(await duplicateIdProblems(repository), { problems: [], warning: null });
});

// ---- 案件の check と、利用者向けの文書のコマンド ----
// check 全体を動かすため、配布の管理対象のファイルだけを一時フォルダーに写す（document-shape.test.mjs の copyManaged と同じ考え方）。
const CHECK_ROOT_FILES = new Set(['README.md', 'package.json', 'package-lock.json']);
const CHECK_PLACEHOLDERS = ['docs/product/README.md', 'docs/product/standards/DATABRICKS.md', 'docs/product/standards/FRONTEND.md', 'docs/product/standards/QUALITY.md', 'docs/product/standards/SECURITY.md'];
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', '.venv', 'venv', '.databricks', '__pycache__', '.pytest_cache']);
const PROJECT_DIRECTORIES = new Set(['apps', 'work', '.harness', 'tmp', 'test-results', 'playwright-report', 'docs/product']);
const SKILL_TARGETS = ['.claude/skills/', '.github/skills/'];
const SKILL_SOURCES = ['harness/skills', 'vendor/databricks-skills'];
function generatedSkillWithoutSource(source, path) {
  const target = SKILL_TARGETS.find(prefix => path.startsWith(prefix));
  return Boolean(target) && !SKILL_SOURCES.some(base => existsSync(join(source, base, path.slice(target.length))));
}
async function copyManaged(source, target, directory = '') {
  for (const entry of await readdir(directory ? join(source, directory) : source, { withFileTypes: true })) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { if (!SKIPPED_DIRECTORIES.has(entry.name) && !PROJECT_DIRECTORIES.has(path)) await copyManaged(source, target, path); }
    else if (entry.isFile() && (harnessManagedPath(path) || CHECK_ROOT_FILES.has(path)) && !generatedSkillWithoutSource(source, path)) {
      await mkdir(dirname(join(target, path)), { recursive: true });
      await copyFile(join(source, path), join(target, path));
    }
  }
}
function harness(scratchRoot, root, ...args) {
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  const env = { ...Object.fromEntries(inherited), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratchRoot, 'gitconfig'), GIT_CEILING_DIRECTORIES: scratchRoot };
  return spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env });
}

test('harness check と USAGE の節のコマンド: 重なりの無い組は合格し、同じ番号・別の題の要求が 2 つあると番号と 2 つの場所を言って失敗し、renumber --write の後は合格する', async t => {
  const scratchRoot = await scratch(t, 'harness-duplicates-check-');
  await writeFile(join(scratchRoot, 'gitconfig'), '');
  const root = join(scratchRoot, 'project');
  await copyManaged(repository, root);
  for (const path of CHECK_PLACEHOLDERS) await put(root, path, '# 試験用の代わりの文書（check は存在だけを確かめる）\n');

  // 要件の組が無い形: 今のとおり。
  const none = harness(scratchRoot, root, 'check');
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stdout.trim(), 'Harness check passed.');

  // 形 3 の組があり、重なりが無い: 合格（出力に、番号の重なりの行は無い）。
  await placeSet(root);
  await put(root, 'docs/product/intake/20261201-000000-000-発送/intake.json', `${JSON.stringify({ schemaVersion: 1, id: '20261201-000000-000-発送', title: '発送', tier: 3, status: 'accepted', sources: [], questions: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' })}\n`);
  const views = harness(scratchRoot, root, 'requirements', 'views', '--tier', '3', '--write');
  assert.equal(views.status, 0, views.stderr);
  const passing = harness(scratchRoot, root, 'check');
  assert.equal(passing.status, 0, passing.stderr);
  assert.doesNotMatch(passing.stdout + passing.stderr, /番号/);
  const nothing = harness(scratchRoot, root, 'requirements', 'renumber');
  assert.equal(nothing.status, 0, nothing.stderr);
  assert.equal(nothing.stderr.trim(), NO_DUPLICATES_TEXT);

  // 同じ番号・別の題の要求が 2 つ（2 人が別々に足して合わせた形）: 失敗し、番号と 2 つの場所と次の手を言う。
  await placeDuplicates(root);
  const failed = harness(scratchRoot, root, 'check');
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /^Harness check failed:/m);
  const problems = failed.stderr.split(/\r?\n/).filter(line => line.startsWith('- '));
  assert.deepEqual(problems.map(line => /^- 番号 ([A-Z]+-\d+) が 2 か所で定義されています/.exec(line)?.[1]), ['AC-90', 'REQ-90'], problems.join('\n'));
  assert.ok(problems[1].includes(FIRST) && problems[1].includes(SECOND) && problems[1].includes('次の手: node tools/harness.mjs requirements renumber'), problems[1]);

  // USAGE の節に書いたとおり: renumber は計画を見せ（決められない時は 2 つの文書を見せて止まる）、--move と --write で書き、check が合格する。
  const usage = await readFile(join(repository, 'docs/USAGE.md'), 'utf8');
  const section = usage.slice(usage.indexOf('2 人以上で進める'));
  for (const text of ['npm run harness:check', 'node tools/harness.mjs requirements renumber`', 'node tools/harness.mjs requirements renumber --write', `「${NO_DUPLICATES_TEXT}」`, '--move <文書>', 'requirements views --tier 2 --write', '`remaining`', '`rewritten`', 'git pull --no-rebase origin main', '承認を取り直します']) {
    assert.ok(section.includes(text), `USAGE の「2 人以上で進める」に ${text} がある`);
  }
  const before = await readFile(join(root, SECOND), 'utf8');
  const stopped = harness(scratchRoot, root, 'requirements', 'renumber', '--write');
  assert.equal(stopped.status, 1, '共有の枝が分からない時は、決めずに止まる');
  assert.deepEqual(JSON.parse(stopped.stdout).undecided.find(entry => entry.id === 'REQ-90').places.map(place => place.document), [FIRST, SECOND]);
  assert.equal(await readFile(join(root, SECOND), 'utf8'), before);
  const shown = harness(scratchRoot, root, 'requirements', 'renumber', '--move', SECOND);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stderr, /まだ書いていません/);
  assert.equal(await readFile(join(root, SECOND), 'utf8'), before, '既定は見せるだけ');
  const written = harness(scratchRoot, root, 'requirements', 'renumber', '--move', SECOND, '--write');
  assert.equal(written.status, 0, written.stderr);
  const result = JSON.parse(written.stdout);
  assert.equal(result.status, 'written');
  assert.equal(result.views, 'rewritten');
  assert.ok(!existsSync(join(root, SECOND)) && existsSync(join(root, result.renamed[0].to)));
  const fixed = harness(scratchRoot, root, 'check');
  assert.equal(fixed.status, 0, fixed.stderr);
  const checked = harness(scratchRoot, root, 'requirements', 'check', '--tier', '3');
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const again = harness(scratchRoot, root, 'requirements', 'renumber', '--write');
  assert.equal(again.status, 0);
  assert.equal(again.stderr.trim(), NO_DUPLICATES_TEXT);

  // 番号の記録に、合わせた時の印が残る: check が失敗し、renumber --write が書き戻す。
  const record = await readFile(join(root, RECORD), 'utf8');
  await writeFile(join(root, RECORD), record.replace('    "BR": ', '<<<<<<< HEAD\n    "BR": 1,\n=======\n    "BR": ').replace('    "DATA": ', '>>>>>>> other\n    "DATA": '));
  const markedCheck = harness(scratchRoot, root, 'check');
  assert.equal(markedCheck.status, 1);
  assert.ok(markedCheck.stderr.includes(`- ${RECORD_MARKER_MESSAGE}`), markedCheck.stderr);
  assert.equal(harness(scratchRoot, root, 'requirements', 'renumber', '--write').status, 0);
  assert.deepEqual(JSON.parse(await readFile(join(root, RECORD), 'utf8')).highest.BR, JSON.parse(record).highest.BR);
  assert.equal(harness(scratchRoot, root, 'check').status, 0);
});

test('会話の開始時の文: 番号の重なりがある時だけ 1 行足す。無い時と、番号の記録の無い案件では 1 字も足さない', async t => {
  const context = root => {
    const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'context', '--provider', 'claude'], { cwd: root, encoding: 'utf8', shell: false, timeout: 60_000, input: '{}', env: { ...process.env, HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', HARNESS_DRIVE_ID: '', HARNESS_DRIVE_TASK: '' } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).additionalContext.replace(/確認時刻 [^）]*）/g, '確認時刻）');
  };
  const root = await hookFixture(t, { product: true, prefix: 'harness-duplicates-hook-0' });
  const plain = context(root);
  assert.doesNotMatch(plain, /番号が重なっています/);
  await placeSet(root);
  assert.equal(context(root), plain, '重なりの無い組では、開始時の文は変わらない');
  await placeDuplicates(root);
  const noticed = context(root);
  assert.match(noticed, /要件の番号が重なっています（AC-90 ほか 1 件）。先に node tools\/harness\.mjs requirements renumber で直し方を確かめ、--write で直します/);
  assert.equal(noticed.split('要件の番号が重なっています').length, 2, '1 行だけ');
});
