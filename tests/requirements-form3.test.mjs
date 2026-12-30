// 形 3（製品に 1 組の要件の正本。front matter の doc_format: 3）の雛形・形の検査・採番の記録。
// 試験の材料は tests/fixtures/requirements-v3/（架空の商品管理アプリの正本の組）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptanceDefinitions } from '../tools/lib/acceptance.mjs';
import { readRequirementAcceptance } from '../tools/lib/requirement-acceptance.mjs';
import { FORMAT3_SECTIONS, inspectProductDocuments, isCurrentDocumentFormat, productDocumentFiles, productDocumentShape } from '../tools/lib/document-shape.mjs';
import { planReformat } from '../tools/lib/document-reformat.mjs';
import { createIntake } from '../tools/lib/intake.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { answerAsHuman, appendHumanTurn, approveAsHuman, expandBriefIntake, fillRequirementTemplate } from './helpers/intake-human.mjs';
import { ID_RECORD_PATH, QUESTION_ID_FLOOR, REQUIREMENTS_SET_FILES, allocateRequirementIds, createRequirementDocument } from '../tools/lib/product-documents.mjs';
import { verifyUpdate } from '../tools/lib/update-verification.mjs';
import { harnessManagedPath } from '../tools/lib/distribution.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');
const temporaryBase = await realpath(tmpdir());

async function scratch(t, prefix = 'harness-form3-') {
  const root = await mkdtemp(join(temporaryBase, prefix));
  t.after(async () => { assert.ok(root.startsWith(`${temporaryBase}${sep}`)); await rm(root, { recursive: true, force: true }); });
  return root;
}
async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}
async function fixtureFiles(directory = FIXTURES, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await fixtureFiles(join(directory, entry.name), path));
    else found.push(path);
  }
  return found.sort();
}
const fixture = name => readFile(join(FIXTURES, name), 'utf8');
const errors = findings => findings.filter(item => item.level === 'error').map(item => item.code);
const UNITS = ['10-商品の管理.md', '10-注文の受付.md', '10-発送の登録.md', '10-月次の売上一覧.md', '10-安全と運用.md'];
const quiet = t => t.mock.method(console, 'log', () => {});

// ---- 試験の材料 ----

test('試験の材料: 正本の組の全部が形 3 で、形の検査の指摘 0。まとまりの文書は受入条件の解析器で読め、各受入条件が要求を指す', async () => {
  const files = await fixtureFiles();
  assert.deepEqual(files, [
    '00-目的と範囲.md', '01-回答の記録.md', '02-全体に関わること.md',
    ...UNITS.slice().sort(),
    '20-業務フロー.md', '21-機能と画面.md', '22-データ.md', '23-用語.md', '24-確かめる例.md', '30-未決.md',
    '変更/0001-取扱終了の商品を一覧で隠す.md', '番号の記録.json',
  ].sort());
  const parts = new Set();
  let criteria = 0;
  for (const name of files.filter(name => name.endsWith('.md'))) {
    const text = await fixture(name);
    assert.ok(isCurrentDocumentFormat(text), name);
    assert.match(text, /^---\ndoc_format: 3\npart: [^\n]+\nstatus: draft\n---\n/, name);
    assert.deepEqual(productDocumentShape(text, 'requirements'), [], name);
    // 開発の項目番号・判断記録の番号は書かない。
    assert.doesNotMatch(text, /\bHM-\d{4}\b|\bADR-\d{4}\b|docs\/development\//, name);
    parts.add(text.match(/^part: (.+)$/m)[1]);
    if (UNITS.includes(name)) {
      const definitions = acceptanceDefinitions(text);
      assert.ok(definitions.length > 0, name);
      for (const { id, body } of definitions) assert.match(body, /（要求: REQ-\d+(?:、REQ-\d+)*）/, `${name} ${id}`);
      criteria += definitions.length;
    } else assert.throws(() => acceptanceDefinitions(text), /No acceptance criteria|Invalid acceptance/, `${name} は受入条件を持たない`);
  }
  assert.equal(criteria, 46);
  assert.deepEqual([...parts].sort(), Object.keys(FORMAT3_SECTIONS).sort(), '全種類の part が材料にある');
  const record = JSON.parse(await fixture('番号の記録.json'));
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.highest.REQ, 31);
  assert.equal(record.highest.AC, 47);
});

// ---- 形の検査（形 3）----

// 正しい材料に誤りを 1 つだけ入れ、指摘の種類を確かめる。
async function broken(name, from, to) {
  const text = await fixture(name);
  assert.ok(text.includes(from), `${name}: ${from}`);
  return productDocumentShape(text.replace(from, to), 'requirements');
}

test('形 3 の検査: 節が欠けると error（part ごとの節の表）', async () => {
  assert.deepEqual(errors(await broken('10-商品の管理.md', '## 業務の決まり\n', '## 業務の約束\n')), ['missing-section']);
  assert.deepEqual(errors(await broken('00-目的と範囲.md', '## 答える人\n', '## 答える方\n')), ['missing-section']);
  assert.deepEqual(errors(await broken('30-未決.md', '## 未決の一覧\n', '')), ['missing-section']);
  // 形 3 は「変更の履歴」の節を求めない。
  assert.doesNotMatch(await fixture('00-目的と範囲.md'), /^## 変更の履歴$/m);
});

test('形 3 の検査: ID が先頭の列の表と、表の外の行頭の ID は error（文法）', async () => {
  // 表の行の先頭の列が ID。
  assert.deepEqual(errors(await broken('21-機能と画面.md', '| 商品の一覧 | UI-01 | 1 | 見出し | — |', '| UI-01 | 商品の一覧 | 1 | 見出し | — |')), ['format3-id-first-column']);
  // 表の外の箇条の行頭が ID。
  assert.deepEqual(errors(await broken('21-機能と画面.md', '- 機能 FN-11 の記録を書く側は', '- FN-11 の記録を書く側は')), ['format3-id-line-start']);
  // 行頭の「語:」に ID（受入条件の解析器が定義の候補と見る形）。
  assert.deepEqual(errors(await broken('00-目的と範囲.md', '- 作るもの: 商品の登録', '- 作る（Q-02）: 商品の登録')), ['format3-id-line-start']);
  // 地の文の行頭の ID と、ID の形の番号（商品コード A-100 など）。
  assert.deepEqual(errors(await broken('22-データ.md', '- 機能 FN-06 は商品の在庫数を', 'FN-06 は商品の在庫数を')), ['format3-id-line-start']);
  assert.deepEqual(errors(await broken('00-目的と範囲.md', '- 決まっていないことは、必ず', '- A-100 の例: 決まっていないことは、必ず')), ['format3-id-line-start']);
});

test('形 3 の検査: 受入条件の節はまとまりの文書だけ。節の中は「- AC-NN: 本文」の行だけ', async () => {
  // まとまり以外の文書の受入条件の節。
  const overall = await broken('02-全体に関わること.md', '## 非機能\n', '## 受入条件\n\n- AC-90: 何か。（要求: REQ-15）\n\n## 非機能\n');
  assert.ok(errors(overall).includes('format3-acceptance-outside-unit'), JSON.stringify(overall));
  // 節の中の地の文・見出し・表・囲み。
  const unit = '10-商品の管理.md';
  for (const inserted of ['数値は例です。', '### REQ-01 商品を登録できる', '| 例 | 値 |\n|---|---|\n| a | b |', '```text\n例\n```']) {
    const findings = await broken(unit, '## 受入条件\n\n', `## 受入条件\n\n${inserted}\n\n`);
    assert.ok(errors(findings).includes('format3-acceptance-line'), `${inserted}: ${JSON.stringify(findings)}`);
  }
  // 受入条件の解析器が読めない（重複）。
  const duplicated = await broken(unit, '- AC-02: ', '- AC-01: ');
  assert.ok(errors(duplicated).includes('format3-acceptance'), JSON.stringify(duplicated));
});

test('形 3 の検査: part が無い・不明、requirements の外の形 3 は error。doc_format: 4 と 1 は旧形式のまま', async () => {
  const product = await fixture('00-目的と範囲.md');
  assert.deepEqual(errors(productDocumentShape(product.replace('part: 製品\n', ''), 'requirements')), ['format3-part']);
  assert.deepEqual(errors(productDocumentShape(product.replace('part: 製品\n', 'part: 製品の外\n'), 'requirements')), ['format3-part']);
  assert.deepEqual(errors(productDocumentShape(product, 'functions')), ['format3-location']);
  assert.deepEqual(productDocumentShape(product, 'benchmark'), []);
  for (const value of ['4', '1', '"3\'']) {
    const findings = productDocumentShape(product.replace('doc_format: 3', `doc_format: ${value}`), 'requirements');
    assert.deepEqual(findings.map(item => item.code), ['legacy'], value);
    assert.equal(isCurrentDocumentFormat(product.replace('doc_format: 3', `doc_format: ${value}`)), false, value);
  }
});

test('形 3 の検査: 質問台帳の除外は、まとまりの文書で開始の印から終わりの印までだけ。見出しだけでは外さない', async () => {
  const heading = '## 確認済みの回答 — 正本の質問台帳';
  const start = '<!-- intake-answers:start -->', end = '<!-- intake-answers:end -->';
  const rows = '- REQ-01 の行頭\n\n| REQ-02 | a |\n';
  const acceptance = '### 受入条件\n\n- AC-99: x\n';
  const terms = await fixture('23-用語.md');
  // (例 1) まとまり以外の文書の、見出しだけの台帳の節: 行頭の ID と表の先頭の列の ID は error。
  const plain = errors(productDocumentShape(`${terms}\n${heading}\n\n${rows}`, 'requirements'));
  assert.ok(plain.includes('format3-id-line-start') && plain.includes('format3-id-first-column'), JSON.stringify(plain));
  // (例 2) 同じ節の受入条件の見出しと定義は error。
  const nested = errors(productDocumentShape(`${terms}\n${heading}\n\n${acceptance}`, 'requirements'));
  assert.ok(nested.includes('format3-acceptance-outside-unit') && nested.includes('format3-id-line-start'), JSON.stringify(nested));
  // まとまり以外の文書は、印で囲んでも外さない。
  const marked = errors(productDocumentShape(`${terms}\n${start}\n${heading}\n\n${rows}\n${end}\n`, 'requirements'));
  assert.ok(marked.includes('format3-id-line-start') && marked.includes('format3-id-first-column'), JSON.stringify(marked));
  const unit = await fixture('10-商品の管理.md');
  const ledger = `${start}\n${heading}\n\n### Q-01 purpose\n\n質問: 何を作るか\n\n回答: 合成の回答\n\n${end}\n`;
  // まとまりの文書で、印の中の台帳は指摘 0。
  assert.deepEqual(productDocumentShape(`${unit}\n${ledger}`, 'requirements'), []);
  // まとまりの文書でも、見出しだけ・終わりの印が無い・開始の印の次が台帳の見出しでない時は外さない。
  for (const [label, text] of [
    ['見出しだけ', `${unit}\n${heading}\n\n${rows}`],
    ['見出しだけ（受入条件）', `${unit}\n${heading}\n\n${acceptance}`],
    ['終わりの印なし', `${unit}\n${start}\n${heading}\n\n${rows}`],
    ['開始の印の次が見出しでない', `${unit}\n${start}\n\n${rows}\n${heading}\n\n${end}\n`],
    ['終わりの印の後ろ', `${unit}\n${ledger}\n${rows}`],
  ]) {
    assert.ok(errors(productDocumentShape(text, 'requirements')).includes('format3-id-line-start'), label);
  }
});

test('形 3 の検査: 置き場所は requirements/ の直下（ベンチマークの名前を除く）と 変更/ の直下だけ。part: 変更 は 変更/ だけ', async () => {
  const product = await fixture('00-目的と範囲.md');
  const change = await fixture('変更/0001-取扱終了の商品を一覧で隠す.md');
  const located = (text, path) => errors(productDocumentShape(text, 'requirements', path));
  assert.deepEqual(located(product, 'docs/product/requirements/00-目的と範囲.md'), []);
  assert.deepEqual(located(change, 'docs/product/requirements/変更/0001-取扱終了の商品を一覧で隠す.md'), []);
  for (const [text, path] of [
    [product, 'docs/product/requirements/sub/00-目的と範囲.md'],
    [product, 'docs/product/requirements/変更/00-目的と範囲.md'],
    [change, 'docs/product/requirements/0002-直下の変更.md'],
    [change, 'docs/product/requirements/変更/sub/0003-下の変更.md'],
  ]) assert.deepEqual(located(text, path), ['format3-location'], path);
  assert.deepEqual(errors(productDocumentShape(product, 'benchmark', 'docs/product/requirements/売上-ベンチマーク.md')), ['format3-location']);
});

test('案件の形の検査: 形 3 の文書を下のフォルダー・ベンチマークの名前・変更/ の別の part・直下の part: 変更 に置くと error', async t => {
  const root = await scratch(t);
  await installFixtures(root);
  const misplaced = {
    'docs/product/requirements/sub/23-用語.md': await fixture('23-用語.md'),
    'docs/product/requirements/売上-ベンチマーク.md': await fixture('00-目的と範囲.md'),
    'docs/product/requirements/変更/23-用語.md': await fixture('23-用語.md'),
    'docs/product/requirements/0002-直下の変更.md': await fixture('変更/0001-取扱終了の商品を一覧で隠す.md'),
  };
  for (const [path, text] of Object.entries(misplaced)) await put(root, path, text);
  const report = await inspectProductDocuments(root);
  assert.deepEqual(report.errors.map(item => `${item.path}:${item.code}`), Object.keys(misplaced).sort().map(path => `${path}:format3-location`));
});

// 材料の組を案件の docs/product/requirements/ に写す。
async function installFixtures(root) {
  await cp(FIXTURES, join(root, 'docs/product/requirements'), { recursive: true });
}

test('案件の形の検査: 材料の組は指摘 0 で旧形式に数えず、表示/ は集めない。形 3 を functions に置くと error', async t => {
  const root = await scratch(t);
  await installFixtures(root);
  await put(root, 'docs/product/requirements/表示/回答用紙-依頼者.md', '# 道具が作る表示（front matter なし）\n\n- REQ-01 の行頭の ID も検査しない\n');
  await put(root, 'docs/product/requirements/表示/sub/x.md', '# 表示\n');
  // ちょうど 表示/ だけを除く（似た名前のフォルダーは集める）。
  await put(root, 'docs/product/requirements/表示の下書き/y.md', '# 旧形式の下書き\n');
  const { files } = await productDocumentFiles(root);
  assert.ok(!files.some(file => file.path.includes('/表示/')), JSON.stringify(files));
  assert.ok(files.some(file => file.path === 'docs/product/requirements/表示の下書き/y.md'));
  let report = await inspectProductDocuments(root);
  assert.deepEqual({ legacy: report.legacy, errors: report.errors, warnings: report.warnings }, { legacy: ['docs/product/requirements/表示の下書き/y.md'], errors: [], warnings: [] });
  assert.equal(report.current, 15);
  await put(root, 'docs/product/functions/正本の写し.md', await fixture('00-目的と範囲.md'));
  report = await inspectProductDocuments(root);
  assert.deepEqual(report.errors.map(item => `${item.path}:${item.code}`), ['docs/product/functions/正本の写し.md:format3-location']);
});

test('更新の検証: 形 3 の文書を旧形式に数えず、表示/ は数えない', async t => {
  const root = await scratch(t);
  t.mock.method(console, 'log', () => {});
  await installFixtures(root);
  await put(root, 'docs/product/requirements/表示/承認の1枚.md', '# 表示（front matter なし）\n');
  const plan = { schemaVersion: 1, contract: { id: 'update-20261205-000000-000-abcd1234', fromVersion: '1.0.0', toVersion: '1.1.0', sourceSelection: { kind: 'stamped-release' }, operations: [{ path: 'AGENTS.md', action: 'update' }] }, migrations: [] };
  const applied = { status: 'applied', version: '1.1.0', backupPath: '.harness/backups/update-20261205-000000-000-abcd1234', changedFiles: 1, deletedFiles: [] };
  let check = (await verifyUpdate(root, { plan, result: applied })).checks.find(entry => entry.id === 'product-documents');
  assert.equal(check.status, 'pass', JSON.stringify(check));
  assert.deepEqual(check.details.legacy, []);
  assert.equal(check.details.total, 15);
  // doc_format: 4 の文書は旧形式のまま数える。
  await put(root, 'docs/product/requirements/未来の形.md', '---\ndoc_format: 4\n---\n# x\n');
  check = (await verifyUpdate(root, { plan, result: applied })).checks.find(entry => entry.id === 'product-documents');
  assert.equal(check.status, 'not-run');
  assert.deepEqual(check.details.legacy, ['docs/product/requirements/未来の形.md']);
});

test('作り直し: 形 3 だけの組は「旧形式なし」。--doc に形 3 を渡すと形 3 である旨で断る', async t => {
  const root = await scratch(t);
  await installFixtures(root);
  await put(root, 'docs/product/requirements/表示/x.md', '# 表示（front matter なし）\n');
  await assert.rejects(planReformat(root, { out: 'work/evidence/2026-12-05-x' }), /旧形式の設計書がありません/);
  await assert.rejects(planReformat(root, { out: 'work/evidence/2026-12-05-y', docs: ['docs/product/requirements/00-目的と範囲.md'] }), /形 3（doc_format: 3/);
  await assert.rejects(planReformat(root, { out: 'work/evidence/2026-12-05-z', docs: ['docs/product/requirements/表示/x.md'] }), /役割のフォルダー/);
});

// ---- 依頼の作成（--tier）と採番 ----

async function project(t) {
  const root = await scratch(t, 'harness-form3-intake-');
  await installWorkloadCatalog(root);
  return root;
}
const create = (root, title, extra = {}) => createIntake(root, { title, summary: '合成の依頼。実資源へのアクセスはしない。', workload: ['api'], ...extra });

test('intake create --tier 2: 正本の組と採番の記録ができ、要件はまとまりの文書。2 件目は共有の正本を上書きしない', async t => {
  const root = await project(t);
  quiet(t);
  const first = await create(root, '商品の管理', { tier: '2' });
  assert.equal(first.tier, 2);
  assert.equal(first.artifacts.requirementPath, 'docs/product/requirements/10-商品の管理.md');
  // 依頼ごとの設計書（機能設計・画面設計・外部インターフェース設計・テスト仕様）は作らない（設計の文書は承認の後に ID ごとに作る）。
  // 依頼の記録は設計の参照を持たず per-id の印を持つ。実行計画・作業記録は作る。
  for (const key of ['functionsPath', 'uiPath', 'interfacesPath', 'testsPath']) assert.equal(Object.hasOwn(first.artifacts, key), false, key);
  for (const path of ['docs/product/functions/商品の管理-機能設計.md', 'docs/product/tests/商品の管理-テスト仕様.md', 'docs/product/interfaces/商品の管理-外部インターフェース設計.md']) assert.ok(!existsSync(join(root, path)), path);
  assert.equal(first.documentLayout, 'per-id');
  assert.equal(Object.hasOwn(first, 'designPath'), false);
  assert.equal(first.artifacts.planPath, 'work/plans/商品の管理-実行計画.md');
  assert.ok(!existsSync(join(root, 'docs/product/requirements/商品の管理-要件定義.md')));
  for (const path of [...REQUIREMENTS_SET_FILES, ID_RECORD_PATH, first.artifacts.requirementPath]) assert.ok(existsSync(join(root, path)), path);
  assert.ok(!existsSync(join(root, 'docs/product/requirements/変更')), '変更の記録は作成時に作らない');
  assert.ok(!existsSync(join(root, 'docs/product/requirements/表示')), '表示は作成時に作らない');
  assert.deepEqual(first.createdDocuments.filter(path => REQUIREMENTS_SET_FILES.includes(path)), REQUIREMENTS_SET_FILES);
  // 作業記録の requirement はまとまりの文書を指す。
  assert.match(await readFile(join(root, first.artifacts.sessionPath), 'utf8'), /^requirement: docs\/product\/requirements\/10-商品の管理\.md$/m);
  const unit = await readFile(join(root, first.artifacts.requirementPath), 'utf8');
  assert.match(unit, /^doc_format: 3$/m);
  assert.match(unit, /^part: まとまり$/m);
  assert.match(unit, /^status: draft$/m);
  // 新しく作る組は要求を 1 件 1 文書にする: まとまりの文書は要求の表と受入条件の節を持たず、最初の要求は 要求/REQ-01-<題>.md。
  assert.doesNotMatch(unit, /^## 要求$/m);
  assert.doesNotMatch(unit, /^## 受入条件$/m);
  const firstRequirement = 'docs/product/requirements/要求/REQ-01-合成の依頼.md';
  assert.ok(first.createdDocuments.includes(firstRequirement), JSON.stringify(first.createdDocuments));
  const requirementText = await readFile(join(root, firstRequirement), 'utf8');
  assert.match(requirementText, /^part: 要求$/m);
  assert.match(requirementText, /^id: REQ-01$/m);
  assert.match(requirementText, /^まとまり: 商品の管理$/m);
  assert.match(requirementText, /^# 合成の依頼$/m);
  assert.deepEqual(acceptanceDefinitions(requirementText), [{ id: 'AC-01', body: '未確定（要求: REQ-01）' }]);
  assert.deepEqual((await readRequirementAcceptance(root, first.artifacts.requirementPath)).definitions.map(entry => [entry.id, entry.document]), [['AC-01', firstRequirement]]);
  for (const path of REQUIREMENTS_SET_FILES) {
    const text = await readFile(join(root, path), 'utf8');
    assert.match(text, /^doc_format: 3$/m, path);
    assert.match(text, /^status: draft$/m, path);
  }
  const record = JSON.parse(await readFile(join(root, ID_RECORD_PATH), 'utf8'));
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.highest.REQ, 1);
  assert.equal(record.highest.AC, 1);
  // 作ったばかりの組は形の検査の指摘 0。
  let report = await inspectProductDocuments(root);
  assert.deepEqual({ legacy: report.legacy, errors: report.errors, warnings: report.warnings }, { legacy: [], errors: [], warnings: [] });

  // 2 件目: 共有の正本は直したものを上書きしない。同名のまとまりの文書は断る。
  const productPath = join(root, 'docs/product/requirements/00-目的と範囲.md');
  const edited = (await readFile(productPath, 'utf8')).replace('## 背景と目的\n\n未確定', '## 背景と目的\n\n雑貨の卸の会社の受注を置き換える。');
  await writeFile(productPath, edited);
  const second = await create(root, '注文の受付', { tier: '3' });
  assert.equal(second.tier, 3);
  assert.equal(await readFile(productPath, 'utf8'), edited);
  assert.ok(!second.createdDocuments.some(path => REQUIREMENTS_SET_FILES.includes(path)));
  assert.match(await readFile(join(root, 'docs/product/requirements/要求/REQ-02-合成の依頼.md'), 'utf8'), /- AC-02: 未確定（要求: REQ-02）/);
  assert.match(await readFile(join(root, 'docs/product/requirements/要求/REQ-02-合成の依頼.md'), 'utf8'), /^まとまり: 注文の受付$/m);
  await assert.rejects(create(root, '別の題名', { tier: '2', name: '商品の管理' }), /上書き/);

  // 回答と承認まで流しても、形の検査は指摘 0（質問台帳の節は形 3 の文法の検査から外す）。答えと承認は人が会話で了承した形（経路 chat）で記録する。
  for (const question of first.questions) await answerAsHuman(root, { id: first.id, question: question.id, answer: '合成の回答', actor: 'test-user' });
  // 雛形のままでは承認しない。AI が雛形を埋めた後に承認する。
  await assert.rejects(approveAsHuman(root, { id: first.id, actor: 'test-user', evidence: '合成の承認' }), /雛形の「未確定」のままの行・節/);
  await fillRequirementTemplate(root, { tier: 2 });
  await approveAsHuman(root, { id: first.id, actor: 'test-user', evidence: '合成の承認' });
  assert.match(await readFile(join(root, first.artifacts.requirementPath), 'utf8'), /^status: accepted$/m);
  report = await inspectProductDocuments(root);
  assert.deepEqual(report.errors, []);
});

test('requirements new（AC-03）: まとまりに結ぶ要求の文書を次の番号で作り、ファイル名の ID と front matter の id が合う。無いまとまり・空の題は断り、点検はファイル名と id の違いで失敗する', async t => {
  const root = await project(t);
  quiet(t);
  await create(root, '商品の管理', { tier: '2' });
  const made = await createRequirementDocument(root, { unit: '商品の管理', title: '在庫の数を一覧で見られる' });
  assert.deepEqual(made, { id: 'REQ-02', acceptance: 'AC-02', path: 'docs/product/requirements/要求/REQ-02-在庫の数を一覧で見られる.md', unit: '商品の管理' });
  const text = await readFile(join(root, made.path), 'utf8');
  assert.match(text, /^id: REQ-02$/m);
  assert.match(text, /^まとまり: 商品の管理$/m);
  assert.deepEqual(acceptanceDefinitions(text), [{ id: 'AC-02', body: '未確定（要求: REQ-02）' }]);
  const record = JSON.parse(await readFile(join(root, ID_RECORD_PATH), 'utf8'));
  assert.deepEqual([record.highest.REQ, record.highest.AC], [2, 2]);
  // requirements id と同じ番号の記録: 次の requirements id は REQ-03 を配る。
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'REQ' })).ids, ['REQ-03']);
  await assert.rejects(createRequirementDocument(root, { unit: '無いまとまり', title: '題' }), /まとまり「無いまとまり」の文書/);
  await assert.rejects(createRequirementDocument(root, { unit: '商品の管理', title: '  ' }), /--title/);
  // 作った文書は形の検査の指摘 0。ファイル名の ID を変えると id-document-name-mismatch で失敗する。
  assert.deepEqual((await inspectProductDocuments(root)).errors, []);
  await writeFile(join(root, 'docs/product/requirements/要求/REQ-09-在庫の数を一覧で見られる.md'), text);
  assert.ok((await inspectProductDocuments(root)).errors.some(error => error.code === 'id-document-name-mismatch'));
});

test('intake create: --tier を省くと今の形（形 2）のままで、採番の記録も正本の組も作らない', async t => {
  const root = await project(t);
  quiet(t);
  const manifest = await create(root, '在庫の照会');
  assert.equal(manifest.tier, undefined);
  assert.equal(manifest.artifacts.requirementPath, 'docs/product/requirements/在庫の照会-要件定義.md');
  assert.ok(!existsSync(join(root, ID_RECORD_PATH)));
  for (const path of REQUIREMENTS_SET_FILES) assert.ok(!existsSync(join(root, path)), path);
  assert.match(await readFile(join(root, manifest.artifacts.requirementPath), 'utf8'), /^doc_format: 2$/m);
  // 形 2 だけの案件では requirements id を断り、ロックのフォルダーも作らない。
  await rm(join(root, 'docs/product/intake'), { recursive: true, force: true });
  await assert.rejects(allocateRequirementIds(root, { kind: 'REQ' }), /正本の組/);
  assert.ok(!existsSync(join(root, 'docs/product/intake')));
});

test('intake create: --tier の値なし・2 と 3 以外・重複は何も作らずに止める', async t => {
  const root = await project(t);
  quiet(t);
  for (const tier of [true, '1', 'x', '', '2.0', ['2', '3']]) {
    await assert.rejects(create(root, '商品の管理', { tier }), /--tier/, JSON.stringify(tier));
  }
  assert.ok(!existsSync(join(root, 'docs/product')), '何も作らない');
});

test('採番: 種類ごとの最大の番号を消した後も同じ番号を配らない（依頼の作成と requirements id）', async t => {
  const root = await project(t);
  quiet(t);
  const first = await create(root, '商品の管理', { tier: '2' });
  // 最大の番号（REQ-01・AC-01）を、走査の対象の文書（docs/product と work/plans）の全部から消す。
  const scanned = async directory => (await readdir(join(root, directory), { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.md')).map(entry => join(entry.parentPath ?? entry.path, entry.name));
  for (const path of [...await scanned('docs/product'), ...await scanned('work/plans')]) {
    const text = await readFile(path, 'utf8');
    await writeFile(path, text.replaceAll('REQ-01', 'REQ-00').replaceAll('AC-01', 'AC-00'));
  }
  for (const path of [...await scanned('docs/product'), ...await scanned('work/plans')]) assert.doesNotMatch(await readFile(path, 'utf8'), /REQ-01|AC-01/, path);
  const second = await create(root, '注文の受付', { tier: '2' });
  assert.deepEqual(second.documentIds.REQ, ['REQ-02']);
  assert.deepEqual(second.documentIds.AC, ['AC-02']);

  // requirements id: 配った番号を記録し、文書に書かずに消えても採り直さない。
  assert.deepEqual(await allocateRequirementIds(root, { kind: 'REQ', count: '2' }), { kind: 'REQ', ids: ['REQ-03', 'REQ-04'], record: ID_RECORD_PATH });
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'REQ' })).ids, ['REQ-05']);
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'BR', count: 3 })).ids, ['BR-01', 'BR-02', 'BR-03']);
  // 問い Q は依頼の固定の質問と名前の空間が同じなので、下限より大きい番号だけを配る。
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'Q' })).ids, [`Q-${QUESTION_ID_FLOOR + 1}`]);
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'Q' })).ids, [`Q-${QUESTION_ID_FLOOR + 2}`]);
  const record = JSON.parse(await readFile(join(root, ID_RECORD_PATH), 'utf8'));
  assert.equal(record.highest.REQ, 5);
  assert.equal(record.highest.BR, 3);
  assert.equal(record.highest.Q, QUESTION_ID_FLOOR + 2);
  // 次の依頼も記録の最大を見る（文書には REQ-03〜05 が無い）。
  const third = await create(root, '発送の登録', { tier: '2' });
  assert.deepEqual(third.documentIds.REQ, ['REQ-06']);
  // 種類・数の誤りと、壊れた記録は断る。
  for (const options of [{ kind: 'TC' }, { kind: 'req' }, { kind: undefined }, { kind: 'REQ', count: 0 }, { kind: 'REQ', count: '51' }, { kind: 'REQ', count: 'x' }]) {
    await assert.rejects(allocateRequirementIds(root, options), /requirements id/, JSON.stringify(options));
  }
  await writeFile(join(root, ID_RECORD_PATH), '{"schemaVersion":1,"highest":{"REQ":"x"}}\n');
  await assert.rejects(allocateRequirementIds(root, { kind: 'REQ' }), /番号の記録\.json/);
  await assert.rejects(create(root, '月次の売上', { tier: '2' }), /番号の記録\.json/);
});

// ---- CLI と check（案件の写しで動かす）----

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

test('CLI: intake create --tier の誤りは終了コード 0 でない。--tier 2 で作った依頼は回答・承認の後も harness check が通り、requirements id が番号を配る', async t => {
  const scratchRoot = await scratch(t, 'harness-form3-cli-');
  await writeFile(join(scratchRoot, 'gitconfig'), '');
  const root = join(scratchRoot, 'harness');
  await copyManaged(repository, root);
  for (const path of CHECK_PLACEHOLDERS) await put(root, path, '# 試験用の代わりの文書（check は存在だけを確かめる）\n');
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  const env = { ...Object.fromEntries(inherited), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratchRoot, 'gitconfig'), GIT_CEILING_DIRECTORIES: scratchRoot, HARNESS_SESSION_ID: '', ...Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, ''])) };
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env });
  const base = ['intake', 'create', '--title', '商品の管理', '--summary', '合成の依頼。実資源へのアクセスはしない。', '--workload', 'api'];
  // --tier 1 は形 2 の依頼として受ける（intake-document-contract の試験）ので、誤りの例から外し、別の誤りの値（4）を入れる。
  for (const extra of [['--tier'], ['--tier', '4'], ['--tier', 'x'], ['--tier', '2', '--tier', '3']]) {
    const result = run(...base, ...extra);
    assert.notEqual(result.status, 0, `${extra.join(' ')}: ${result.stdout}`);
    assert.match(result.stderr, /--tier/, extra.join(' '));
  }
  assert.ok(!existsSync(join(root, 'docs/product/intake')), '誤りでは依頼を作らない');
  const refused = run('requirements', 'id', '--kind', 'REQ');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /正本の組/);

  const created = run(...base, '--tier', '2');
  assert.equal(created.status, 0, created.stderr);
  const output = JSON.parse(created.stdout);
  // CLI の intake create（段 2・3）は骨子の段で作る。骨子を記録 → 合意 → expand まで進めてから、今までと同じ事を確かめる。
  assert.equal(output.stage, 'brief');
  assert.equal(JSON.parse(await readFile(join(root, output.intake), 'utf8')).tier, 2);
  quiet(t);
  const manifest = await expandBriefIntake(root, JSON.parse(await readFile(join(root, output.intake), 'utf8')));
  assert.equal(manifest.artifacts.requirementPath, 'docs/product/requirements/10-商品の管理.md');
  assert.equal(manifest.tier, 2);
  // 答えと承認は人が会話で了承した形（経路 chat）で記録する。合成の会話の記録と、hook が残す場所の記録を書いてから CLI を打つ。
  for (const [index, question] of manifest.questions.entries()) {
    const quote = `はい、その案で記録してください（CLI ${index + 1}）。`;
    await appendHumanTurn(root, { shown: `${question.id} の案: 合成の回答`, quote });
    const answered = run('intake', 'answer', '--id', manifest.id, '--question', question.id, '--answer', '合成の回答', '--via', 'chat', '--quote', quote, '--actor', 'test-user');
    assert.equal(answered.status, 0, answered.stderr);
  }
  // 雛形のままでは承認しない。AI が雛形を埋めた後に承認する。
  await fillRequirementTemplate(root, { tier: 2 });
  const approveQuote = 'この内容で承認します（CLI）。';
  await appendHumanTurn(root, { quote: approveQuote });
  const approved = run('intake', 'approve', '--id', manifest.id, '--via', 'chat', '--quote', approveQuote, '--actor', 'test-user', '--evidence', '合成の承認');
  assert.equal(approved.status, 0, approved.stderr);
  const checked = run('check');
  assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
  assert.match(checked.stdout, /Harness check passed\./);

  // intake create（段 2）が依頼の問い（骨子で決まった成功の姿は、もう一度聞かないので 1 件）と重い非機能の観点（6 件）の未決を採番するので、次の番号は番号の記録の ISS の後ろ。
  const highest = JSON.parse(await readFile(join(root, ID_RECORD_PATH), 'utf8')).highest.ISS;
  assert.ok(highest >= 7, `依頼の作成で採った未決の番号: ${highest}`);
  const issued = run('requirements', 'id', '--kind', 'ISS', '--count', '2');
  assert.equal(issued.status, 0, issued.stderr);
  assert.deepEqual(JSON.parse(issued.stdout).ids, [highest + 1, highest + 2].map(n => `ISS-${String(n).padStart(2, '0')}`));
  const wrong = run('requirements', 'id', '--kind', 'REQ', '--extra', 'x');
  assert.notEqual(wrong.status, 0);
});

test('採番: 表示/ の md に大きな番号の ID が出ても、番号は繰り上がらない（表示は道具が正本から作る物）', async t => {
  const root = await project(t);
  quiet(t);
  await create(root, '商品の管理', { tier: '2' });
  await put(root, 'docs/product/requirements/表示/追跡表.md', '# 追跡表\n\n| 要求 | 要求ID |\n|---|---|\n| 表示の行 | REQ-90 |\n\nAC-95、ISS-80 も表示に出る。\n');
  await put(root, 'docs/product/requirements/表示/下の階層/絵.md', '# 絵\n\nREQ-91\n');
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'REQ' })).ids, ['REQ-02']);
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'AC' })).ids, ['AC-02']);
  // intake create（段 2）が依頼の問いと重い非機能の観点の未決を採番するので、次の番号はその後ろ。表示/ の ISS-80 は数えない。
  const issued = JSON.parse(await readFile(join(root, ID_RECORD_PATH), 'utf8')).highest.ISS;
  assert.ok(issued >= 7 && issued < 80, `依頼の作成で採った未決の番号: ${issued}`);
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'ISS' })).ids, [`ISS-${String(issued + 1).padStart(2, '0')}`]);
  // 表示/ の外（正本の組の中）に書いた番号は今までどおり数える。
  await put(root, 'docs/product/requirements/変更/0001-例.md', '# 変更\n\nREQ-40\n');
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'REQ' })).ids, ['REQ-41']);
});
