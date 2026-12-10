// 作業記録の設計の文書の組（designs:）の試験。
// - 形 3 の新しい依頼（intake create --tier）は設計の文書を作らず、依頼の記録は per-id、作業記録は designs: []、計画は architecture: を書かない。
// - design new --session は作業記録の組に足す。task の architecture: は組の中の機能の文書。
// - 旧い作業記録（architecture: の 1 本）と形 2 の依頼は今のまま。
// 材料は tests/fixtures/requirements-v3/ の写し（design-documents.test.mjs と同じ組。REQ-10 を要求の文書へ移し、機能 の欄に FN-05）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIntake } from '../tools/lib/intake.mjs';
import { createDesignDocument } from '../tools/lib/design-documents.mjs';
import { requirementApprovalScope } from '../tools/lib/requirements-approval.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { addSessionDesign, parseDesignList, sessionDesignSet } from '../tools/lib/session-designs.mjs';
import { assertTaskSessionScope } from '../tools/lib/tasks.mjs';
import { parseFrontmatter } from '../tools/lib/shared.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');
const SET = 'docs/product/requirements';
const UNIT = '10-発送の登録.md';
const UNIT_PATH = `${SET}/${UNIT}`;
const REQ_ROW = '| 受付から日数がたっても発送されていない注文が目立つ | REQ-10 | 機能 | 重要 | 1 | 提案 | AI の提案 | G-02 | ISS-48 | 発送漏れに気づけるようにする |\n';
const REQ_PATH = '要求/REQ-10-発送されていない注文が目立つ.md';

async function scratch(t, prefix) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, prefix));
  t.after(async () => { assert.ok(root.startsWith(parent + sep)); await rm(root, { recursive: true, force: true }); });
  return root;
}

// 一時の案件（正本の組の写しと、REQ-10 を要求の文書へ移した組）。
async function project(t) {
  const root = await scratch(t, 'design-sets-');
  const dir = join(root, SET);
  await mkdir(dirname(dir), { recursive: true });
  await cp(FIXTURES, dir, { recursive: true });
  const unitText = await readFile(join(dir, UNIT), 'utf8');
  const acLine = unitText.split('\n').find(line => line.startsWith('- AC-20: '));
  assert.ok(acLine && unitText.includes(REQ_ROW));
  await writeFile(join(dir, UNIT), unitText.replace(REQ_ROW, '').replace(`${acLine}\n`, ''));
  await mkdir(join(dir, '要求'), { recursive: true });
  const fields = ['doc_format: 3', 'part: 要求', 'id: REQ-10', 'まとまり: 発送の登録', '種類: 機能', '目標: G-02', '出どころ: AI の提案', '状態: 提案',
    '優先度: 重要', '未決: ISS-48', '答える人: 倉庫担当', '機能: FN-05'];
  await writeFile(join(dir, REQ_PATH), ['---', ...fields, '---', '', '# 受付から日数がたっても発送されていない注文が目立つ', '', '## 説明', '', '発送漏れに気づけるようにする。', '',
    '## 業務での使われ方', '', '| 場面 | 誰が | 何をする |', '|---|---|---|', '| 発送漏れに気づく | 倉庫担当 | 受付から 3 営業日を過ぎた注文の印を見て、先に確かめる |', '', '## 受入条件', '', acLine, ''].join('\n'));
  return root;
}
async function approve(root, session) {
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  await mkdir(join(root, 'work/approvals', session), { recursive: true });
  await writeFile(join(root, 'work/approvals', session, 'product-intent.json'), `${JSON.stringify({ schemaVersion: 1, gate: 'product-intent', sessionId: session, decision: 'approved', requirementScopes: [requirementApprovalScope(model, UNIT_PATH)] }, null, 2)}\n`);
}
// 作業記録（新しい形は designs:、旧い形は architecture:）。
async function writeSession(root, id, { designs, architecture, status = 'active' } = {}) {
  await mkdir(join(root, 'work/sessions'), { recursive: true });
  const reference = designs !== undefined ? `designs: ${JSON.stringify(designs)}` : `architecture: ${architecture}`;
  await writeFile(join(root, 'work/sessions', `${id}.md`), `---\nid: ${id}\ntitle: 試験\nstatus: ${status}\nintent: build\ngate: none\ngate_status: not-applicable\nupdated: 2026-12-10T00:00:00Z\nrequirement: ${UNIT_PATH}\n${reference}\nplan: unassigned\n---\n\n# 作業セッション: 試験\n`);
}
const sessionFields = async (root, id) => parseFrontmatter(await readFile(join(root, 'work/sessions', `${id}.md`), 'utf8'));

test('形 3 の intake create（AC-01）: 依頼ごとの設計書を作らず、依頼の記録は per-id、作業記録は designs: [] で architecture: も undefined も書かない。形 2 は今のまま（AC-10）', async t => {
  const root = await scratch(t, 'design-sets-intake-');
  await installWorkloadCatalog(root);
  const logs = [];
  t.mock.method(console, 'log', value => logs.push(String(value)));
  const manifest = await createIntake(root, { title: '受注の管理', summary: '合成の依頼。実資源へのアクセスはしない。', workload: ['rich-app', 'api'], tier: '3' });
  assert.equal(manifest.documentLayout, 'per-id');
  assert.equal(Object.hasOwn(manifest, 'designPath'), false);
  for (const key of ['functionsPath', 'uiPath', 'interfacesPath', 'testsPath']) assert.equal(Object.hasOwn(manifest.artifacts, key), false, key);
  for (const path of ['docs/product/functions/受注の管理-機能設計.md', 'docs/product/ui/受注の管理-画面設計.md', 'docs/product/interfaces/受注の管理-外部インターフェース設計.md', 'docs/product/tests/受注の管理-テスト仕様.md']) {
    assert.ok(!existsSync(join(root, path)), `依頼ごとの設計書を作らない: ${path}`);
  }
  assert.ok(!manifest.createdDocuments.some(path => /^docs\/product\/(functions|ui|interfaces|tests)\//.test(path)), manifest.createdDocuments.join(','));
  const output = JSON.parse(logs.at(-1));
  assert.equal(Object.hasOwn(output, 'design'), false, '出力に設計の参照を出さない');
  const session = await readFile(join(root, manifest.artifacts.sessionPath), 'utf8');
  const fields = parseFrontmatter(session);
  assert.equal(fields.designs, '[]', '作業記録は空の組を持つ');
  assert.equal(Object.hasOwn(fields, 'architecture'), false, '作業記録は architecture: を書かない');
  assert.deepEqual(sessionDesignSet(fields), { perId: true, paths: [] }, '全体設計へ後退しない');
  const plan = await readFile(join(root, manifest.artifacts.planPath), 'utf8');
  assert.equal(Object.hasOwn(parseFrontmatter(plan), 'architecture'), false, '計画は architecture: を書かない');
  for (const path of [manifest.artifacts.sessionPath, manifest.artifacts.planPath, ...manifest.createdDocuments]) {
    assert.doesNotMatch(await readFile(join(root, path), 'utf8'), /undefined/, `undefined を書かない: ${path}`);
  }
  assert.doesNotMatch(JSON.stringify(manifest), /undefined|全体設計\.md"?\s*,?\s*"designPath/);
  // 形 2（--tier なし）は今のまま、依頼ごとの機能設計を作って設計の参照にする。
  const legacy = await createIntake(root, { title: '在庫の管理', summary: '合成の依頼。実資源へのアクセスはしない。', workload: ['api'] });
  assert.equal(legacy.designPath, 'docs/product/functions/在庫の管理-機能設計.md');
  assert.equal(Object.hasOwn(legacy, 'documentLayout'), false);
  assert.ok(existsSync(join(root, legacy.designPath)));
  assert.equal(parseFrontmatter(await readFile(join(root, legacy.artifacts.sessionPath), 'utf8')).architecture, legacy.designPath);
  assert.equal(parseFrontmatter(await readFile(join(root, legacy.artifacts.planPath), 'utf8')).architecture, legacy.designPath);
});

test('組の欄の読み方: JSON の配列。旧い architecture: の 1 本は 1 件の組、unassigned は空。形の違う欄と重複は断る', () => {
  assert.deepEqual(sessionDesignSet({ designs: '[]' }), { perId: true, paths: [] });
  assert.deepEqual(sessionDesignSet({ designs: '["docs/product/functions/FN-01-a.md"]', architecture: 'x' }), { perId: true, paths: ['docs/product/functions/FN-01-a.md'] });
  assert.deepEqual(sessionDesignSet({ architecture: 'docs/product/functions/受注-機能設計.md' }), { perId: false, paths: ['docs/product/functions/受注-機能設計.md'] });
  assert.deepEqual(sessionDesignSet({ architecture: 'unassigned' }), { perId: false, paths: [] });
  assert.throws(() => parseDesignList('docs/a.md'), /JSON の配列/);
  assert.throws(() => parseDesignList('["a.md","a.md"]'), /同じパス/);
});

test('design new --session: 進行中の新しい形の作業記録の組に足す。既にある文書は作らずに足す。旧い作業記録・進行中でない作業記録・その作業記録の承認の取り出しに無い ID は文書を作らずに断る', async t => {
  const root = await project(t);
  await approve(root, 'first');
  await approve(root, 'new-form');
  await approve(root, 'later');
  await writeSession(root, 'new-form', { designs: [] });
  await writeSession(root, 'old-form', { architecture: 'docs/product/functions/受注-機能設計.md' });
  await writeSession(root, 'closed', { designs: [], status: 'completed' });
  await writeSession(root, 'outsider', { designs: [] });
  await assert.rejects(createDesignDocument(root, { id: 'FN-05', title: '発送待ちの一覧', session: 'old-form' }), /旧い形/);
  await assert.rejects(createDesignDocument(root, { id: 'FN-05', title: '発送待ちの一覧', session: 'closed' }), /進行中ではありません/);
  // ほかの作業記録（first・new-form・later）の承認の取り出しにあっても、--session の作業記録の承認に無い ID は組に足さない。
  await assert.rejects(createDesignDocument(root, { id: 'FN-05', title: '発送待ちの一覧', session: 'outsider' }),
    /FN-05 が、作業記録 outsider の承認済みの作るものの決定の取り出しにありません（取り出しに持つ作業記録: first、later、new-form）/);
  assert.deepEqual(sessionDesignSet(await sessionFields(root, 'outsider')).paths, [], '断る時は組に足さない');
  assert.ok(!existsSync(join(root, 'docs/product/functions/FN-05-発送待ちの一覧.md')), '断る時は文書を作らない');
  const made = await createDesignDocument(root, { id: 'FN-05', title: '発送待ちの一覧', session: 'new-form' });
  assert.equal(made.created, true);
  assert.deepEqual(made.designs, ['docs/product/functions/FN-05-発送待ちの一覧.md']);
  assert.deepEqual(sessionDesignSet(await sessionFields(root, 'new-form')).paths, made.designs);
  // 2 本目の作業記録（後の依頼）は、同じ ID の今の文書を作らずに組に足す。
  await writeSession(root, 'later', { designs: [] });
  const reused = await createDesignDocument(root, { id: 'FN-05', title: '別の題', session: 'later' });
  assert.deepEqual([reused.created, reused.path, reused.designs], [false, made.path, [made.path]]);
  // --session が無ければ今までどおり断る。
  await assert.rejects(createDesignDocument(root, { id: 'FN-05', title: '別の題' }), /既にあります/);
  // 同じ文書を 2 回足しても組は変わらない。
  assert.equal((await addSessionDesign(root, 'new-form', made.path)).added, false);
});

test('task の architecture:（AC-07）: 組を持つ作業記録では組の中の 1 件だけを通し、組が空なら design new --session を案内する。旧い作業記録は同じ 1 本だけ（AC-10）', () => {
  const root = resolve('/repo');
  const fn = 'docs/product/functions/FN-05-発送待ちの一覧.md';
  const session = { id: 'S', requirement: UNIT_PATH, designs: JSON.stringify([fn, 'docs/product/ui/UI-05-発送待ちの一覧.md']) };
  assertTaskSessionScope(root, { requirement: UNIT_PATH, architecture: fn }, session, 'linux', { exact: true });
  assert.throws(() => assertTaskSessionScope(root, { requirement: UNIT_PATH, architecture: 'docs/product/functions/FN-06-発送の登録.md' }, session, 'linux', { exact: true }), /組（designs:）の 1 件/);
  assert.throws(() => assertTaskSessionScope(root, { requirement: UNIT_PATH, architecture: undefined }, { ...session, designs: '[]' }, 'linux', { exact: true }), /が空のため[\s\S]*design new --id FN-NN[\s\S]*--session S/);
  assert.throws(() => assertTaskSessionScope(root, { requirement: 'docs/product/requirements/10-別.md', architecture: fn }, session, 'linux', { exact: true }), /must match its session/);
  // 旧い作業記録は今のまま（architecture: と同じ 1 本）。
  const legacy = { id: 'L', requirement: UNIT_PATH, architecture: 'docs/product/functions/受注-機能設計.md' };
  assertTaskSessionScope(root, { requirement: UNIT_PATH, architecture: legacy.architecture }, legacy, 'linux', { exact: true });
  assert.throws(() => assertTaskSessionScope(root, { requirement: UNIT_PATH, architecture: fn }, legacy, 'linux', { exact: true }), /must match its session/);
});

test('画面の契約（AC-09）: 組を持つ作業記録では契約の designs を組と照らし、screens[].id を UI-NN にして画面の文書が組にあることを確かめる。画面の承認は画面の文書の hash を固定する', async t => {
  const root = await scratch(t, 'design-sets-ui-');
  const { validateUiContract, validateUiApproval } = await import('../tools/lib/ui-contract.mjs');
  const { uiFixture } = await import('./helpers/ui-fidelity.mjs');
  const { atomicWrite, sha256 } = await import('../tools/lib/shared.mjs');
  const fn = 'docs/product/functions/FN-01-受注.md', ui = 'docs/product/ui/UI-01-受注の一覧.md', ui2 = 'docs/product/ui/UI-02-受注の詳細.md';
  const requirement = 'docs/product/requirements/demo.md';
  const { c, path, save, ref } = await uiFixture(root, { sessionId: 'per-id', requirement, createSession: false });
  for (const [file, text] of [[fn, '# 受注\n'], [ui, '# 受注の一覧\n'], [ui2, '# 受注の詳細\n']]) await atomicWrite(join(root, file), text);
  const session = designs => atomicWrite(join(root, 'work/sessions/per-id.md'), `---\nid: per-id\nstatus: active\ngate: ui-mock\ngate_status: pending\nrequirement: ${requirement}\ndesigns: ${JSON.stringify(designs)}\n---\nSynthetic session\n`);
  await session([fn, ui]);
  // 旧い形の契約（architecture）は組を持つ作業記録では使えない。
  await assert.rejects(validateUiContract(root, path, { phase: 'mock' }), /bind designs instead of architecture/);
  delete c.architecture; c.designs = [await ref(fn), await ref(ui)]; await save();
  const checked = await validateUiContract(root, path, { phase: 'mock' });
  assert.ok(checked.artifactHashes[ui] && checked.artifactHashes[fn], '画面の文書と機能の文書の hash を契約が固定する');
  // 画面の承認（ui-mock）の固定に画面の文書が入り、画面の文書を変えると承認が古くなる。
  await atomicWrite(join(root, 'work/evidence/human-ui.md'), 'synthetic human approval evidence\n');
  const record = { gate: 'ui-mock', decision: 'approved', actor: 'synthetic-human', sessionId: 'per-id', uiContract: path, evidence: 'work/evidence/human-ui.md',
    artifactHashes: { ...checked.artifactHashes, 'work/evidence/human-ui.md': sha256(await readFile(join(root, 'work/evidence/human-ui.md'))) } };
  await validateUiApproval(root, record, { sessionId: 'per-id' });
  await atomicWrite(join(root, ui), '# 受注の一覧（承認の後に直した）\n');
  await assert.rejects(validateUiApproval(root, record, { sessionId: 'per-id' }), /changed artifact: docs\/product\/ui\/UI-01/);
  // 止まった時の文に、取り直しの手順（日本語）が付く（決めること 7）。止めの判定は同じ。
  await assert.rejects(validateUiApproval(root, record, { sessionId: 'per-id' }), error =>
    /changed artifact: docs\/product\/ui\/UI-01-受注の一覧\.md\n画面の承認の後に/.test(error.message)
    && /git log -p <文書>/.test(error.message) && /独立レビューを取り直し/.test(error.message)
    && /approval page --gate ui-mock/.test(error.message) && /approval create --gate ui-mock/.test(error.message));
  await atomicWrite(join(root, ui), '# 受注の一覧\n');
  await validateUiApproval(root, record, { sessionId: 'per-id' });
  // 文書でない物（人の承認の証拠）が変わった時は、文書の取り直しの手順を付けない。
  await atomicWrite(join(root, 'work/evidence/human-ui.md'), 'changed\n');
  await assert.rejects(validateUiApproval(root, record, { sessionId: 'per-id' }), error =>
    /approved artifact changed: work\/evidence\/human-ui\.md$/.test(error.message) && !error.message.includes('画面の承認の後に'));
  await atomicWrite(join(root, 'work/evidence/human-ui.md'), 'synthetic human approval evidence\n');
  await validateUiApproval(root, record, { sessionId: 'per-id' });
  // 契約の組が作業記録の組と違えば断る（後から組に足した文書を契約が持たない）。
  await session([fn, ui, ui2]);
  await assert.rejects(validateUiContract(root, path, { phase: 'mock' }), /session requirement\/design mismatch/);
  await session([fn, ui]);
  // screens[].id は UI-NN にし、組にその画面の文書が要る。
  c.screens[0].id = 'main'; c.review.screens = ['main']; await save();
  await assert.rejects(validateUiContract(root, path, { phase: 'mock' }), /screen ID \(UI-NN\)/);
  c.screens[0].id = 'UI-02'; c.review.screens = ['UI-02']; await save();
  await assert.rejects(validateUiContract(root, path, { phase: 'mock' }), /screen document for UI-02 is not in the session designs/);
});

test('画面の契約（AC-10）: 旧い作業記録（architecture: の 1 本）は今の照合のまま。designs を持つ契約は断る', async t => {
  const root = await scratch(t, 'design-sets-ui-legacy-');
  const { validateUiContract } = await import('../tools/lib/ui-contract.mjs');
  const { uiFixture } = await import('./helpers/ui-fidelity.mjs');
  const { c, path, save, ref } = await uiFixture(root, { sessionId: 'legacy' });
  await validateUiContract(root, path, { phase: 'mock' });
  c.designs = [await ref('docs/product/architecture/demo.md')]; delete c.architecture; await save();
  await assert.rejects(validateUiContract(root, path, { phase: 'mock' }), /session has no design set/);
});

test('drive の受入条件の照合（AC-07）: 組を持つ作業記録の task の受入条件は、task の機能に要求の文書の 機能 の欄で結ぶ要求の受入条件でなければ断る', async t => {
  const root = await project(t);
  const { functionAcceptanceMismatch } = await import('../tools/lib/drive.mjs');
  const fn = 'docs/product/functions/FN-05-発送待ちの一覧.md';
  // REQ-10（機能: FN-05）の受入条件 AC-20 は通る。
  assert.deepEqual(await functionAcceptanceMismatch(root, [{ id: 'T-1', architecture: fn, done_when: 'AC-20 を満たす' }], true), []);
  // FN-05 に結ばない要求の受入条件は断る。
  const outside = await functionAcceptanceMismatch(root, [{ id: 'T-2', architecture: fn, done_when: 'AC-20 と AC-01 を満たす' }], true);
  assert.equal(outside.length, 1); assert.match(outside[0], /T-2（FN-05 に結ぶ要求の受入条件に無い: AC-01）/);
  // 機能の文書でない architecture: は断る。
  const screen = await functionAcceptanceMismatch(root, [{ id: 'T-3', architecture: 'docs/product/ui/UI-05-発送待ちの一覧.md', done_when: 'AC-20 を満たす' }], true);
  assert.match(screen[0], /T-3（architecture: .* が機能の文書 FN-NN-<題>\.md ではありません）/);
  // 旧い組の 21 の要求の列（FN-05 の行の REQ-10）も結び付きとして読む: 要求の文書の 機能 の欄を外しても通る。
  const path = join(root, SET, REQ_PATH);
  await writeFile(path, (await readFile(path, 'utf8')).replace('機能: FN-05\n', ''));
  assert.deepEqual(await functionAcceptanceMismatch(root, [{ id: 'T-1', architecture: fn, done_when: 'AC-20 を満たす' }], true), []);
  // 21 の列からも外すと（結び付きが無くなると）、同じ受入条件でも断る。
  const table = join(root, SET, '21-機能と画面.md');
  const before = await readFile(table, 'utf8');
  assert.ok(before.includes('| FN-05 | REQ-08, REQ-10 |'));
  await writeFile(table, before.replace('| FN-05 | REQ-08, REQ-10 |', '| FN-05 | REQ-08 |'));
  assert.equal((await functionAcceptanceMismatch(root, [{ id: 'T-1', architecture: fn, done_when: 'AC-20 を満たす' }], true)).length, 1);
});
