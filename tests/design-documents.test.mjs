// ID ごとの設計の文書（機能 FN・画面 UI・帳票 RP・処理 BT・連携 IF）と、要求ごとのテスト仕様（REQ-NN-<題>-テスト仕様.md）の試験。
// 材料は tests/fixtures/requirements-v3/ の写しで、まとまり「発送の登録」の要求 REQ-10 と受入条件 AC-20 を、表の行から
// 要求の文書（要求/REQ-10-….md。機能 の欄に FN-05）へ移した組を、一時の案件の docs/product/requirements に置く。
// 承認は work/approvals/<作業記録>/product-intent.json の requirementScopes（requirementApprovalScope で作った固定）で表す。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRequirements } from '../tools/lib/requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { checkRequirementSet, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { requirementApprovalScope, requirementScopesStatus } from '../tools/lib/requirements-approval.mjs';
import { inspectProductDocuments, productDocumentShape } from '../tools/lib/document-shape.mjs';
import { ID_DOCUMENT_KINDS, idDesignDocumentErrors, idDocumentKind } from '../tools/lib/id-documents.mjs';
import { REQUIREMENT_ID_KINDS } from '../tools/lib/product-documents.mjs';
import {
  createDesignDocument, designDocumentPath, designSetErrors, functionRequirements, readDesignSources, testRefsFromSpecs, unitRequirementTestSpecs,
} from '../tools/lib/design-documents.mjs';
import { testSpecCommand } from '../tools/lib/test-spec.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');
const SET = 'docs/product/requirements';
const UNIT = '10-発送の登録.md';
const UNIT_PATH = `${SET}/${UNIT}`;
const REQ_ROW = '| 受付から日数がたっても発送されていない注文が目立つ | REQ-10 | 機能 | 重要 | 1 | 提案 | AI の提案 | G-02 | ISS-48 | 発送漏れに気づけるようにする |\n';
const REQ_PATH = '要求/REQ-10-発送されていない注文が目立つ.md';

function requirementText({ id = 'REQ-10', unit = '発送の登録', functions = 'FN-05', acLine, title = '受付から日数がたっても発送されていない注文が目立つ' }) {
  const fields = ['doc_format: 3', 'part: 要求', `id: ${id}`, ...(unit === null ? [] : [`まとまり: ${unit}`]), '種類: 機能', '目標: G-02', '出どころ: AI の提案', '状態: 提案',
    '優先度: 重要', '未決: ISS-48', '答える人: 倉庫担当', ...(functions === null ? [] : [`機能: ${functions}`])];
  return ['---', ...fields, '---', '', `# ${title}`, '', '## 説明', '', '発送漏れに気づけるようにする。', '', '## 業務での使われ方', '',
    '| 場面 | 誰が | 何をする |', '|---|---|---|', '| 発送漏れに気づく | 倉庫担当 | 受付から 3 営業日を過ぎた注文の印を見て、先に確かめる |', '', '## 受入条件', '', acLine, ''].join('\n');
}

// 一時の案件を作る（正本の組の写しと、REQ-10 を要求の文書へ移した組）。
async function project({ functions = 'FN-05' } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'design-documents-'));
  const dir = join(root, SET);
  await mkdir(dirname(dir), { recursive: true });
  await cp(FIXTURES, dir, { recursive: true });
  const unitText = await readFile(join(dir, UNIT), 'utf8');
  const acLine = unitText.split('\n').find(line => line.startsWith('- AC-20: '));
  assert.ok(acLine && unitText.includes(REQ_ROW));
  await writeFile(join(dir, UNIT), unitText.replace(REQ_ROW, '').replace(`${acLine}\n`, ''));
  await mkdir(join(dir, '要求'), { recursive: true });
  await writeFile(join(dir, REQ_PATH), requirementText({ functions, acLine }));
  return { root, dir, acLine };
}
const modelOf = async root => parseRequirementSet(await readRequirementSources(join(root, SET)));
async function approve(root, session, unitPath = UNIT_PATH, { decision = 'approved', scopes = true } = {}) {
  const model = await modelOf(root);
  const receipt = { schemaVersion: 1, gate: 'product-intent', sessionId: session, decision, ...(scopes ? { requirementScopes: [requirementApprovalScope(model, unitPath)] } : {}) };
  await mkdir(join(root, 'work/approvals', session), { recursive: true });
  await writeFile(join(root, 'work/approvals', session, 'product-intent.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}
async function editFile(path, from, to) {
  const text = await readFile(path, 'utf8');
  assert.equal(text.split(from).length - 1, 1, `${path} に「${from}」がちょうど 1 か所ある`);
  await writeFile(path, text.replace(from, to));
}
const FN05_ROW = '| 発送待ちの一覧（日数がたった未発送の印） | FN-05 | REQ-08, REQ-10 |';

test('種類の決まり: 設計の文書は 21 の ID を受け、役割のフォルダーの直下に <ID>-<題>.md で置く。テスト仕様は要求ごと。採番の種類に RP・BT・IF', () => {
  assert.deepEqual(['FN-01', 'UI-02', 'RP-03', 'BT-04', 'IF-05'].map(id => designDocumentPath(id, '題').path), [
    'docs/product/functions/FN-01-題.md', 'docs/product/ui/UI-02-題.md', 'docs/product/ui/RP-03-題.md', 'docs/product/functions/BT-04-題.md', 'docs/product/interfaces/IF-05-題.md',
  ]);
  assert.equal(designDocumentPath('REQ-01', '題', { test: true }).path, 'docs/product/tests/REQ-01-題-テスト仕様.md');
  assert.throws(() => designDocumentPath('REQ-01', '題'), /FN-NN/);
  assert.throws(() => designDocumentPath('FN-01', '題', { test: true }), /REQ-NN/);
  // 形 3 の part の引き方（要件の層）は要求だけ。設計の層の種類は part で引かれない。
  assert.equal(idDocumentKind('要求'), ID_DOCUMENT_KINDS.REQ);
  assert.equal(idDocumentKind('機能設計'), null);
  for (const kind of ['RP', 'BT', 'IF']) assert.ok(REQUIREMENT_ID_KINDS.includes(kind), kind);
});

test('要件のモデル: 要求の文書の 機能 の欄を 21 の機能の行と同じ向き（機能 → 要求）に読む。両方にあって組が違えば失敗、21 の列に無い要求は比べない', async () => {
  const { root, dir } = await project({ functions: 'FN-05' });
  try {
    let model = await modelOf(root);
    assert.ok(model.definitions['FN-05'].references.some(reference => reference.id === 'REQ-10' && reference.column === '要求'));
    assert.ok(!model.definitions['REQ-10'].references.some(reference => reference.id === 'FN-05'), '要求の側の参照にはしない');
    assert.deepEqual(functionRequirements(model)['FN-05'], { requirements: ['REQ-08', 'REQ-10'], acceptance: ['AC-17', 'AC-20'] });
    const sources = await readRequirementSources(dir);
    const errorsOf = list => checkRequirements({ files: list, model: parseRequirementSet(list), tier: 3 }).errors;
    assert.deepEqual(errorsOf(sources), [], '同じ組なら失敗しない');
    // 要求の文書が FN-06 を指し、21 の FN-05 の行が REQ-10 を指したまま: 食い違いで失敗する。
    const mismatch = sources.map(source => (source.path === REQ_PATH ? { ...source, text: source.text.replace('機能: FN-05', '機能: FN-06') } : source));
    const [entry] = errorsOf(mismatch);
    assert.deepEqual([entry.code, entry.document, entry.id], ['requirement-function-mismatch', REQ_PATH, 'REQ-10']);
    assert.equal(entry.line, mismatch.find(source => source.path === REQ_PATH).text.split('\n').indexOf('機能: FN-06') + 1);
    // 21 の列から REQ-10 を外す（新しい組）: 要求の文書だけで結び、比べない。FN-06 は REQ-10 を指す側として読まれる。
    const documentOnly = mismatch.map(source => (source.path === '21-機能と画面.md' ? { ...source, text: source.text.replace(FN05_ROW, FN05_ROW.replace('REQ-08, REQ-10', 'REQ-08')) } : source));
    assert.deepEqual(errorsOf(documentOnly), []);
    model = parseRequirementSet(documentOnly);
    assert.deepEqual(functionRequirements(model)['FN-06'].requirements, ['REQ-09', 'REQ-10']);
    assert.deepEqual(functionRequirements(model)['FN-05'].requirements, ['REQ-08']);
    // 定義の無い機能を書くと、定義の無い ID への参照で失敗する。
    const unknown = sources.map(source => (source.path === REQ_PATH ? { ...source, text: source.text.replace('機能: FN-05', '機能: FN-05, FN-99') } : source));
    assert.ok(errorsOf(unknown).some(item => item.code === 'undefined-reference' && item.id === 'FN-99' && item.document === REQ_PATH));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('design new（AC-02）: 21 にあり、承認済みで要確認でない取り出しにある ID だけを、決めた置き場に作る。ほかは断る', async () => {
  const { root, dir } = await project();
  try {
    // 承認の前は断る。
    await assert.rejects(createDesignDocument(root, { id: 'FN-05', title: '発送待ちの一覧' }), /承認済みの作るものの決定の取り出しにありません/);
    // 取り消された受領証と、requirementScopes の無い旧い受領証だけでは断る。
    await approve(root, 'revoked', UNIT_PATH, { decision: 'revoked' });
    await approve(root, 'old', UNIT_PATH, { scopes: false });
    await assert.rejects(createDesignDocument(root, { id: 'FN-05', title: '発送待ちの一覧' }), /取り出しにありません/);
    const receipt = await approve(root, 'first');
    const rows = Object.keys(receipt.requirementScopes[0].rows);
    assert.ok(rows.includes('FN-05') && rows.includes('UI-05') && !rows.includes('FN-01'), rows.join(','));
    // 21 に無い ID、取り出しに無い ID は断る。題が無ければ断る。
    await assert.rejects(createDesignDocument(root, { id: 'FN-99', title: '無い機能' }), /21（part: 機能と画面）の表の行にありません/);
    await assert.rejects(createDesignDocument(root, { id: 'FN-01', title: '商品の登録' }), /取り出しにありません/);
    await assert.rejects(createDesignDocument(root, { id: 'FN-05' }), /--title/);
    const made = await createDesignDocument(root, { id: 'FN-05', title: '発送待ちの一覧' });
    assert.deepEqual([made.path, made.sessions], ['docs/product/functions/FN-05-発送待ちの一覧.md', ['first']]);
    const text = await readFile(join(root, made.path), 'utf8');
    assert.match(text, /^---\ndoc_format: 2\nid: FN-05\ntitle: 発送待ちの一覧\n/);
    assert.deepEqual(productDocumentShape(text, 'functions', made.path).filter(item => item.level === 'error'), [], '雛形のままで形の検査に通る');
    const screen = await createDesignDocument(root, { id: 'UI-05', title: '発送待ちの一覧' });
    assert.equal(screen.path, 'docs/product/ui/UI-05-発送待ちの一覧.md');
    assert.deepEqual(productDocumentShape(await readFile(join(root, screen.path), 'utf8'), 'ui', screen.path).filter(item => item.level === 'error'), []);
    // 同じ ID の 2 本目は作らない（題が違っても）。
    await assert.rejects(createDesignDocument(root, { id: 'FN-05', title: '別の題' }), /既にあります/);
    // 承認の後に取り出しの行（21 の FN-06 の行）が変わると、その受領証は要確認になり、それだけなら断る。
    await editFile(join(dir, '21-機能と画面.md'), '| 発送の登録 | FN-06 |', '| 発送の登録（倉庫） | FN-06 |');
    await assert.rejects(createDesignDocument(root, { id: 'FN-06', title: '発送の登録' }), /要確認/);
    // 要確認の受領証と、今のままの受領証の両方にある ID は作る。
    await approve(root, 'second');
    const both = await createDesignDocument(root, { id: 'FN-06', title: '発送の登録' });
    assert.deepEqual(both.sessions, ['second']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('testspec draft --id（AC-03）: 要求ごとのテスト仕様を作り、要求のまとまりの作るものの決定が承認されていなければ断る', async () => {
  const { root } = await project();
  try {
    await assert.rejects(testSpecCommand(root, 'draft', ['--id', 'REQ-10']), /承認されていません/);
    // 別のまとまりの承認では作れない。
    await approve(root, 'other', `${SET}/10-注文の受付.md`);
    await assert.rejects(testSpecCommand(root, 'draft', ['--id', 'REQ-10']), /承認されていません/);
    await assert.rejects(testSpecCommand(root, 'draft', ['--id', 'REQ-10', '--feature', '発送']), /使い方/);
    await approve(root, 'first');
    // 要求の文書の無い要求（表の行のままの REQ-09）は断る。
    await assert.rejects(testSpecCommand(root, 'draft', ['--id', 'REQ-09']), /要求の文書/);
    const { report } = await testSpecCommand(root, 'draft', ['--id', 'REQ-10']);
    assert.equal(report.path, 'docs/product/tests/REQ-10-受付から日数がたっても発送されていない注文が目立つ-テスト仕様.md');
    assert.deepEqual([report.unit, report.acceptance], ['発送の登録', ['AC-20']]);
    const text = await readFile(join(root, report.path), 'utf8');
    assert.match(text, /^---\ndoc_format: 2\nid: REQ-10\n/);
    assert.ok(!/^requirement:/m.test(text), 'requirement を書かない');
    assert.deepEqual(idDesignDocumentErrors(report.path, text), []);
    assert.deepEqual(productDocumentShape(text, 'tests', report.path).filter(item => item.level === 'error'), []);
    assert.deepEqual(Object.keys(testRefsFromSpecs([{ path: report.path, text }])), ['AC-20'], '受入条件ごとの試験の行');
    await assert.rejects(testSpecCommand(root, 'draft', ['--id', 'REQ-10']), /既にあります/);
    // まとまりに属する要求のテスト仕様だけを返す（B・C が使う部品）。
    const { testSpecs } = await readDesignSources(root);
    const model = await modelOf(root);
    assert.deepEqual(unitRequirementTestSpecs(model, '発送の登録', testSpecs).map(entry => entry.path), [report.path]);
    assert.deepEqual(unitRequirementTestSpecs(model, '注文の受付', testSpecs), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('形の検査と requirements check（AC-04）: 名前と id の違い・置き場の違い・同じ ID の 2 本・21 に無い ID・結び付きの欄・まとまりの誤り・要求の文書の無いテスト仕様・requirement を持つテスト仕様を失敗にする', async () => {
  const { root, dir, acLine } = await project();
  try {
    const design = (id, extra = '') => `---\ndoc_format: 2\nid: ${id}\ntitle: 題\n${extra}---\n\n# 題\n\n## 処理フロー\n\n該当なし（試験）\n\n## 状態遷移図\n\n該当なし（試験）\n\n## ディシジョンテーブル\n\n該当なし（試験）\n\n## 変更の履歴\n\n| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |\n|---|---|---|---|\n| 2026-12-10 | 作成 | 試験 | ${id} |\n`;
    const spec = (id, extra = '') => `---\ndoc_format: 2\nid: ${id}\ntitle: 題\n${extra}---\n\n# 題\n\n## 対象と層\n\n| 層 | 確かめること | 適用 | 理由 |\n|---|---|---|---|\n| 2 | unit | 適用する | 試験 |\n\n## テスト一覧\n\n| テストID | 層 | 対象ID | 環境 | 前提 | 手順 | 期待する結果 | 自動化 | 状態 |\n|---|---|---|---|---|---|---|---|---|\n| TC-90 | 2 | AC-20 | local | 前提 | 開く | 出る | 手動 | 作成済み |\n\n## 変更の履歴\n\n| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |\n|---|---|---|---|\n| 2026-12-10 | 作成 | 試験 | ${id} |\n`;
    const write = async (path, text) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
    await write('docs/product/functions/FN-05-発送待ち.md', design('FN-05'));
    await write('docs/product/tests/REQ-10-発送-テスト仕様.md', spec('REQ-10'));
    await writeRequirementViews(join(root, SET), { tier: 3 });
    assert.deepEqual((await checkRequirementSet(join(root, SET), { tier: 3 })).errors, [], '正しい組は通る');
    assert.deepEqual((await inspectProductDocuments(root)).errors, []);
    // 1 件の形（形の検査）。
    const shape = (path, text, role) => productDocumentShape(text, role, path).filter(item => item.level === 'error').map(item => item.code);
    assert.deepEqual(shape('docs/product/functions/FN-05-x.md', design('FN-06'), 'functions'), ['id-document-name-mismatch']);
    assert.deepEqual(shape('docs/product/ui/FN-05-x.md', design('FN-05'), 'ui').filter(code => code.startsWith('id-')), ['id-document-location']);
    assert.deepEqual(shape('docs/product/functions/FN-05-x.md', design('FN-05', '要求: REQ-10\n'), 'functions'), ['id-document-link-field']);
    assert.deepEqual(shape('docs/product/functions/FN-05-x.md', design('FN-05', 'requirement: docs/product/requirements/10-発送の登録.md\n'), 'functions'), ['id-document-link-field']);
    assert.deepEqual(shape('docs/product/tests/REQ-10-x-テスト仕様.md', spec('REQ-10', 'requirement: docs/product/requirements/10-発送の登録.md\n'), 'tests'), ['id-document-link-field']);
    assert.deepEqual(shape('docs/product/tests/REQ-10-x-テスト仕様.md', spec('REQ-11'), 'tests'), ['id-document-name-mismatch']);
    // 依頼ごとの旧い設計書（ID で始まらない名前）は、ID の点検をしない。
    assert.deepEqual(idDesignDocumentErrors('docs/product/functions/発送-機能設計.md', '---\ndoc_format: 2\nid: x-functions\nrequirement: a.md\n---\n'), []);
    // 組をまたぐ点検（requirements check）。
    await write('docs/product/functions/FN-05-発送待ちの別名.md', design('FN-05'));
    await write('docs/product/functions/FN-99-無い機能.md', design('FN-99'));
    await write('docs/product/tests/REQ-77-無い要求-テスト仕様.md', spec('REQ-77'));
    await write('docs/product/tests/REQ-08-表の行の要求-テスト仕様.md', spec('REQ-08'));
    await write('docs/product/ui/UI-05-置き場違い.md', design('FN-07').replace('## 処理フロー', '## 画面遷移図\n\n該当なし（試験）\n\n## 処理フロー'));
    await editFile(join(dir, REQ_PATH), 'まとまり: 発送の登録', 'まとまり: 発送');
    await writeRequirementViews(join(root, SET), { tier: 3 });
    const errors = (await checkRequirementSet(join(root, SET), { tier: 3 })).errors;
    const found = errors.map(item => `${item.code} ${item.id ?? '—'} ${item.document}`);
    for (const expected of [
      'design-document-duplicate FN-05 docs/product/functions/FN-05-発送待ちの別名.md',
      'design-document-undefined-id FN-99 docs/product/functions/FN-99-無い機能.md',
      'test-spec-without-requirement REQ-77 docs/product/tests/REQ-77-無い要求-テスト仕様.md',
      'test-spec-without-requirement REQ-08 docs/product/tests/REQ-08-表の行の要求-テスト仕様.md',
      'test-spec-without-requirement REQ-10 docs/product/tests/REQ-10-発送-テスト仕様.md',
      `requirement-unit-invalid — ${REQ_PATH}`,
    ]) assert.ok(found.includes(expected), `${expected}\n${found.join('\n')}`);
    assert.ok(errors.some(item => item.code === 'design-document-invalid' && item.document === 'docs/product/ui/UI-05-置き場違い.md' && /id-document-name-mismatch/.test(item.detail)));
    // まとまりの欄が無い要求の文書も失敗にする。
    await editFile(join(dir, REQ_PATH), 'まとまり: 発送\n', '');
    const missing = checkRequirements({ files: await readRequirementSources(dir), model: await modelOf(root), tier: 3 }).errors;
    assert.ok(missing.some(item => item.code === 'requirement-unit-invalid' && item.document === REQ_PATH && /id-document-owner-missing/.test(item.detail)));
    assert.ok(acLine);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('追跡表と設計一覧（AC-05）: 機能・画面・外部 IF・テストの列が結び付きとリンクで埋まり、テスト仕様を直すと作り直すまで check が失敗する', async () => {
  const { root, dir } = await project();
  try {
    // 連携の行（IF-02 → FN-05）を 21 の画面の表に足す。
    await editFile(join(dir, '21-機能と画面.md'), '| 商品の取り込み | UI-10 | FN-13 |', '| 運送会社への発送の知らせ | IF-02 | FN-05 | 発送を知らせる | 提案 | — |\n| 商品の取り込み | UI-10 | FN-13 |');
    await approve(root, 'first');
    await createDesignDocument(root, { id: 'FN-05', title: '発送待ちの一覧' });
    await createDesignDocument(root, { id: 'IF-02', title: '運送会社への知らせ' });
    await testSpecCommand(root, 'draft', ['--id', 'REQ-10']);
    await writeRequirementViews(join(root, SET), { tier: 3 });
    const view = name => readFile(join(dir, '表示', name), 'utf8');
    const trace = await view('追跡表.md');
    const row = trace.split('\n').find(line => line.includes('| REQ-10 |'));
    assert.ok(row.includes('[FN-05](<../../functions/FN-05-発送待ちの一覧.md>)'), row);
    assert.ok(row.includes('UI-05'), row);
    assert.ok(row.includes('[IF-02](<../../interfaces/IF-02-運送会社への知らせ.md>)'), row);
    assert.match(row, /\[TC-\d+\]\(<\.\.\/\.\.\/tests\/REQ-10-受付から日数がたっても発送されていない注文が目立つ-テスト仕様\.md>\)/);
    assert.ok(trace.split('\n').find(line => line.includes('| REQ-09 |')).endsWith('| — |'), 'テスト仕様の無い要求のテストの列は —');
    // 設計一覧（md と HTML）。
    const list = await view('設計一覧.md');
    assert.ok(list.includes('[発送待ちの一覧](<../../functions/FN-05-発送待ちの一覧.md>)'), list);
    assert.ok(list.split('\n').some(line => line.includes('| FN-01 |') && line.endsWith('| — |')), '文書の無い ID は —');
    // board は答え待ちの間も設計一覧を出すので、回答用紙で伏せうる要求の文を載せない（ID とテスト仕様へのリンクだけ）。
    assert.ok(list.split('\n').some(line => line.startsWith('| REQ-10 | 発送の登録 | [REQ-10 のテスト仕様]')), list);
    // リンクの宛先（ファイル名の題）は除く。テスト仕様は承認の後にしか作れず、その時には答え待ちの伏せた行が残っていない。
    assert.equal(list.replace(/\(<[^>]*>\)/g, '').includes('受付から日数がたっても発送されていない注文が目立つ'), false, '要求の文を載せない');
    const html = await view('設計一覧.html');
    assert.ok(html.includes('<a href="../../functions/FN-05-%E7%99%BA%E9%80%81%E5%BE%85%E3%81%A1%E3%81%AE%E4%B8%80%E8%A6%A7.md">'), html.slice(0, 400));
    assert.ok(!/<script/i.test(html));
    assert.deepEqual((await checkRequirementSet(join(root, SET), { tier: 3 })).errors, []);
    // テスト仕様の試験の行の受入 ID を直すと、作り直すまで check が失敗し、作り直すと通る。
    const specPath = join(root, 'docs/product/tests/REQ-10-受付から日数がたっても発送されていない注文が目立つ-テスト仕様.md');
    const text = await readFile(specPath, 'utf8');
    await writeFile(specPath, text.replace(/(\| TC-\d+ \| 2 \| AC-20 \|[^\n]*\n)/, '$1| TC-98 | 2 | AC-20 | local | 前提 | 開く | 出る | 手動 | 未作成 |\n'));
    const stale = (await checkRequirementSet(join(root, SET), { tier: 3 })).errors;
    // 追跡表（テストの列）と設計一覧（試験の数）が古くなる。
    assert.deepEqual(stale.map(item => `${item.code} ${item.document}`).sort(), ['views-differ 表示/設計一覧.html', 'views-differ 表示/設計一覧.md', 'views-differ 表示/追跡表.md'].sort());
    await writeRequirementViews(join(root, SET), { tier: 3 });
    assert.deepEqual((await checkRequirementSet(join(root, SET), { tier: 3 })).errors, []);
    assert.ok((await view('追跡表.md')).includes('[TC-98]'));
    // 表示を作る関数（純粋）に渡す組と、フォルダーから読む組は同じ（views と check が同じ入力を同じ関数で読む）。
    const designs = await readDesignSources(root);
    const views = renderRequirementViews(await readRequirementSources(dir), { tier: 3, designs, answerImportRecord: null });
    assert.equal(views.get('追跡表.md'), await view('追跡表.md'));
    assert.deepEqual(designSetErrors({ model: await modelOf(root), ...designs }), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('後の依頼が要求の文書の 機能 の欄だけで同じ機能に結んでも（AC-08）、先のまとまりの作るものの決定は要確認にならない', async () => {
  const { root, dir, acLine } = await project();
  try {
    const before = await modelOf(root);
    const first = requirementApprovalScope(before, `${SET}/10-注文の受付.md`);
    assert.ok(Object.keys(first.rows).includes('FN-03'), '先のまとまり（注文の受付）の取り出しに FN-03 がある');
    // 後の依頼: 発送の登録に新しい要求 REQ-90（機能: FN-03）と受入条件 AC-90 を足す。21 の行は直さない。
    const later = requirementText({ id: 'REQ-90', functions: 'FN-03', title: '発送の時に注文の内容を見直せる', acLine: '- AC-90: 発送の登録の画面から、その注文の内容が見られる。（要求: REQ-90）' });
    await writeFile(join(dir, '要求/REQ-90-発送の時に注文の内容を見直せる.md'), later);
    const after = await modelOf(root);
    assert.ok(after.definitions['FN-03'].references.some(reference => reference.id === 'REQ-90'), '機能 → 要求 の向きに読む');
    assert.equal(requirementScopesStatus(after, [first]).state, 'current', '先のまとまりは要確認にならない');
    assert.deepEqual(after.functionLinks['REQ-90'], { document: ['FN-03'], table: [], documentPath: '要求/REQ-90-発送の時に注文の内容を見直せる.md', line: 13 });
    const errors = checkRequirements({ files: await readRequirementSources(dir), model: after, tier: 3 }).errors;
    assert.ok(!errors.some(item => item.code === 'requirement-function-mismatch'), '21 の列に無い要求は比べない');
    assert.ok(acLine);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('読み取りは役割のフォルダーの直下の ID の文書だけ: 依頼ごとの旧い設計書と README は読まない', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'design-sources-'));
  try {
    await mkdir(join(root, 'docs/product/functions'), { recursive: true });
    await mkdir(join(root, 'docs/product/tests'), { recursive: true });
    await writeFile(join(root, 'docs/product/functions/発送-機能設計.md'), '---\ndoc_format: 2\nid: x-functions\n---\n# 発送\n');
    await writeFile(join(root, 'docs/product/functions/README.md'), '# 読まない\n');
    await writeFile(join(root, 'docs/product/functions/名前違い.md'), '---\ndoc_format: 2\nid: FN-03\n---\n# 名前の違う機能の文書\n');
    await writeFile(join(root, 'docs/product/tests/発送-テスト仕様.md'), '---\ndoc_format: 2\nid: x-tests\nrequirement: a.md\n---\n');
    await writeFile(join(root, 'docs/product/tests/REQ-01-題-テスト仕様.md'), '---\ndoc_format: 2\nid: REQ-01\n---\n# 題\n');
    const { designs, testSpecs } = await readDesignSources(root);
    assert.deepEqual(designs.map(item => [item.path, item.id, item.fileId]), [['docs/product/functions/名前違い.md', 'FN-03', null]]);
    assert.deepEqual(testSpecs.map(item => item.path), ['docs/product/tests/REQ-01-題-テスト仕様.md']);
    assert.deepEqual((await readdir(join(root, 'docs/product/functions'))).length, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});
