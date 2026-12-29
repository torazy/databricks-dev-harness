// 受入条件の読み手（受領証の検査・テスト仕様の照合・範囲の承認・品質契約・配備の模擬）が、形 3 のまとまりの文書に結ぶ
// 要求の文書（docs/product/requirements/要求/REQ-NN-<題>.md）の受入条件を読み、その文書の bytes も固定することの試験。
// まとまりの文書には受入条件の節が無く、受入条件は要求の文書だけにある組（新しく作る形 3 の組）を一時フォルダーに置く。
import './helpers/real-node-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { sealEvidence, validateReceipt } from '../tools/lib/evidence.mjs';
import { closeSession } from '../tools/lib/memory.mjs';
import { checkTestSpec, TEST_COLUMNS, LAYER_COLUMNS } from '../tools/lib/test-spec.mjs';
import { recordScope, checkScope } from '../tools/lib/scoped-approval.mjs';
import { checkDelivery, digest, OPERATIONS } from '../tools/lib/delivery-assurance.mjs';
import { captureDeploymentCandidate, runDeploymentSimulation, simulationIdentity } from '../tools/lib/deployment-simulation.mjs';
import { initLoop, setLoopGate, approveLoopGate, recordLoop } from '../tools/lib/loop.mjs';
import { readJson, writeJson, parseFrontmatter } from '../tools/lib/shared.mjs';
import { NON_FUNCTIONAL_ASPECTS } from '../tools/lib/requirements-weight.mjs';
import { approveViaBoard } from './helpers/approval-route.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UNIT = 'docs/product/requirements/10-注文の受付.md';
const REQ_01 = 'docs/product/requirements/要求/REQ-01-注文を登録できる.md';
const REQ_02 = 'docs/product/requirements/要求/REQ-02-注文を取り消せる.md';
const OTHER = 'docs/product/requirements/要求/REQ-03-在庫を見られる.md';
const ARCHITECTURE = 'docs/product/functions/注文の受付-機能設計.md';
const EVIDENCE = 'work/evidence/run.md';
const REVIEW = 'work/reviews/S.json';
const RECEIPT = 'work/reviews/S.receipt.json';

const unitDocument = () => `---
id: 注文の受付
title: 注文の受付
doc_format: 3
part: まとまり
status: accepted
owner: unassigned
---

# 注文の受付

依頼の要約: 注文を受け付ける。

要求は 1 件 1 文書で 要求/ に置きます。
`;
// 全体に関わること（非機能の 12 の観点を「該当なし」で覆う。作るものの決定の承認は、形 3 の組の承認を止める物が残る組を断る）。
const SHARED = 'docs/product/requirements/02-全体に関わること.md';
const sharedDocument = () => `---
doc_format: 3
part: 全体
status: draft
---

# 全体に関わること

## 非機能

| 決めること | 非機能ID | 観点 | 値 | 答える人 | 状態 | 出どころ | 要求 | 未決 |
|---|---|---|---|---|---|---|---|---|
${NON_FUNCTIONAL_ASPECTS.map((aspect, index) => `| ${aspect}の扱い | NF-${81 + index} | ${aspect} | 該当なし（合成） | 依頼した人 | 合意 | 依頼 | — | — |`).join('\n')}
`;
// 製品の文書（目標を 1 件持つ）。
const PRODUCT = 'docs/product/requirements/00-製品.md';
const productDocument = () => `---
doc_format: 3
part: 製品
status: draft
---

# 試験の製品 — 製品

## 目標と測り方

| 目標 | ID | 測り方 | 出どころ | 状態 |
|---|---|---|---|---|
| 依頼の業務を画面で行えるようにする | G-01 | 依頼した人が画面で確かめる | 依頼 | 合意 |
`;
const requirementDocument = ({ id, unit = '注文の受付', title, ac, body }) => `---
doc_format: 3
part: 要求
id: ${id}
まとまり: ${unit}
種類: 機能
目標: —
出どころ: 依頼
状態: 合意
優先度: —
未決: —
答える人: 依頼した人
---

# ${title}

## 説明

${title}。

## 業務での使われ方

| 場面 | 誰が | 何をする |
|---|---|---|
| 依頼の業務 | 依頼した人 | ${title} |

## 受入条件

- ${ac}: ${body}（要求: ${id}）
`;

async function put(root, path, value) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2));
  return { path, sha256: digest(await readFile(join(root, path))) };
}
async function fixture(t, { tools = false } = {}) {
  t.mock.method(console, 'log', () => {});
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, 'harness-acceptance-readers-'));
  t.after(async () => {
    assert.ok(root.startsWith(base + sep));
    assert.match(root.slice(base.length + 1), /^harness-acceptance-readers-/);
    await rm(root, { recursive: true, force: true });
  });
  if (tools) {
    await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
    for (const path of ['AGENTS.md', 'harness.config.json']) await put(root, path, await readFile(join(repository, path)));
  } else {
    await put(root, 'AGENTS.md', '# 試験の方針\n');
    await put(root, 'tools/agent-hook.mjs', '// 試験の方針\n');
    await writeJson(join(root, 'harness.config.json'), { humanGates: ['product-intent'], loop: { maxIterations: 3 } });
  }
  await put(root, UNIT, unitDocument());
  await put(root, SHARED, sharedDocument());
  await put(root, PRODUCT, productDocument());
  await put(root, REQ_01, requirementDocument({ id: 'REQ-01', title: '注文を登録できる', ac: 'AC-01', body: '注文を登録できる' }));
  // 別のまとまりに結ぶ要求の文書。このまとまりの受入条件には入らない。
  await put(root, OTHER, requirementDocument({ id: 'REQ-03', unit: '在庫の確認', title: '在庫を見られる', ac: 'AC-03', body: '在庫を見られる' }));
  await put(root, ARCHITECTURE, '# 注文の受付 — 機能設計\n');
  await put(root, EVIDENCE, '合成の記録。実行の証明ではない。\n');
  await put(root, 'work/sessions/S.md', `---\nid: S\nstatus: active\nprovider: claude\ngate: none\ngate_status: not-applicable\nrequirement: ${UNIT}\narchitecture: ${ARCHITECTURE}\n---\n# 試験の作業記録\n`);
  return root;
}
async function putReview(root, ids) {
  await writeJson(join(root, REVIEW), { reviewer: 'independent-fixture', provider: 'copilot', independent: true,
    acceptance: ids.map(id => ({ id, status: 'pass', evidence: [EVIDENCE] })) });
}
const sealOptions = { session: 'S', requirement: UNIT, review: REVIEW, output: RECEIPT };

// ---- 受領証（evidence seal・validateReceipt・session complete） ----

test('受領証: まとまりの文書に結ぶ要求の文書の受入条件で封をし、要求の文書の bytes も固定し、session complete が通る', async t => {
  const root = await fixture(t);
  await putReview(root, ['AC-01']);
  const receipt = await sealEvidence(root, sealOptions);
  assert.deepEqual(receipt.acceptance.map(entry => entry.id), ['AC-01']);
  assert.ok(receipt.artifactHashes[REQ_01], '要求の文書が受領証の固定の組に入る');
  assert.equal(receipt.artifactHashes[REQ_01], digest(await readFile(join(root, REQ_01))));
  assert.equal(receipt.artifactHashes[OTHER], undefined, '別のまとまりの要求の文書は固定しない');
  await validateReceipt(root, RECEIPT, { sessionId: 'S', requirement: UNIT, implementer: 'claude' });
  await closeSession(root, { id: 'S', outcome: 'completed', summary: '試験のみ。', verifier_evidence: RECEIPT });
  assert.equal(parseFrontmatter(await readFile(join(root, 'work/sessions/S.md'), 'utf8')).status, 'completed');
});

test('受領証: 要求の文書の受入条件を網羅しない独立レビューは封をできない', async t => {
  const root = await fixture(t);
  await putReview(root, ['AC-03']);
  await assert.rejects(sealEvidence(root, sealOptions), /Missing acceptance.*AC-01|Unexpected acceptance.*AC-03/);
});

test('受領証: 封の後に要求の文書を書き換えると、受領証の検査と session complete が止まる', async t => {
  const root = await fixture(t);
  await putReview(root, ['AC-01']);
  await sealEvidence(root, sealOptions);
  await put(root, REQ_01, (await readFile(join(root, REQ_01), 'utf8')).replace('- AC-01: 注文を登録できる', '- AC-01: 注文を下書きにできる'));
  await assert.rejects(validateReceipt(root, RECEIPT, { sessionId: 'S', requirement: UNIT, implementer: 'claude' }), /Verified artifact changed.*REQ-01/);
  await assert.rejects(closeSession(root, { id: 'S', outcome: 'completed', summary: '止まる。', verifier_evidence: RECEIPT }), /Verified artifact changed/);
  assert.equal(parseFrontmatter(await readFile(join(root, 'work/sessions/S.md'), 'utf8')).status, 'active');
});

test('受領証: 封の後にまとまりへ結ぶ要求の文書を足すと、固定されていない受入条件として止まる', async t => {
  const root = await fixture(t);
  await putReview(root, ['AC-01']);
  await sealEvidence(root, sealOptions);
  await put(root, REQ_02, requirementDocument({ id: 'REQ-02', title: '注文を取り消せる', ac: 'AC-02', body: '注文を取り消せる' }));
  await assert.rejects(validateReceipt(root, RECEIPT, { sessionId: 'S', requirement: UNIT, implementer: 'claude' }), /linked requirement document.*REQ-02/i);
});

test('受領証: 固定した要求の文書の受入条件の数で網羅を確かめる（受領証から受入条件を消すと止まる）', async t => {
  const root = await fixture(t);
  await put(root, REQ_02, requirementDocument({ id: 'REQ-02', title: '注文を取り消せる', ac: 'AC-02', body: '注文を取り消せる' }));
  await putReview(root, ['AC-01', 'AC-02']);
  await sealEvidence(root, sealOptions);
  const receipt = await readJson(join(root, RECEIPT));
  assert.ok(receipt.artifactHashes[REQ_01] && receipt.artifactHashes[REQ_02]);
  receipt.acceptance = receipt.acceptance.filter(entry => entry.id === 'AC-01');
  await writeJson(join(root, RECEIPT), receipt);
  await assert.rejects(validateReceipt(root, RECEIPT, { sessionId: 'S', requirement: UNIT, implementer: 'claude' }), /Missing acceptance.*AC-02/);
});

// ---- テスト仕様の照合 ----

const LAYERS = [['1', '規約・lint', '適用する', 'lint がある'], ['2', 'unit', '適用する', '主要な処理'], ['3', 'データ品質', 'しない', 'データ処理が無い'], ['4', 'dev 結合', 'しない', '結合が無い'], ['5', 'E2E', 'しない', '画面が無い']];
const table = (columns, body) => [`| ${columns.join(' | ')} |`, `|${columns.map(() => '---').join('|')}|`, ...body.map(row => `| ${row.join(' | ')} |`)];
function specText(rows) {
  return ['---', 'id: 注文-tests', 'status: proposed', `requirement: ${UNIT}`, 'updated: 2026-12-08', '---', '', '# 注文 — テスト仕様書', '', '## 関連する文書', '', '- 要件定義', '',
    '## 対象と層', '', ...table(LAYER_COLUMNS, LAYERS), '', '## テスト一覧', '', ...table(TEST_COLUMNS, rows), ''].join('\n');
}
const SPEC = 'docs/product/tests/注文-テスト仕様.md';

test('テスト仕様: 要求の文書の受入条件を、まとまりの文書を requirement に持つテスト仕様の有効な対象 ID とし、網羅も見る', async t => {
  const root = await fixture(t);
  await put(root, SPEC, specText([['TC-01', '2', 'AC-01', 'local', '架空データ', '登録する → 一覧に出る', '出る', '手動', '未作成']]));
  const covered = await checkTestSpec(root, SPEC);
  assert.deepEqual(covered.findings.map(finding => finding.code), []);
  await put(root, SPEC, specText([['TC-01', '2', 'AC-09', 'local', '架空データ', '登録する → 一覧に出る', '出る', '手動', '未作成']]));
  const unknown = await checkTestSpec(root, SPEC);
  assert.deepEqual(unknown.findings.map(finding => [finding.code, finding.id]), [['UNKNOWN_ACCEPTANCE_ID', 'TC-01'], ['UNCOVERED_ACCEPTANCE', 'AC-01']]);
});

// ---- 結ぶ候補が多い組（読み手の読める本数の上限） ----

test('テスト仕様と品質契約: 別のまとまりの要求の文書が 129 本あっても、結ぶ 1 本だけを読み、読める本数の上限で断らない', async t => {
  const root = await fixture(t);
  for (let index = 0; index < 129; index += 1) {
    const number = String(100 + index);
    await put(root, `docs/product/requirements/要求/REQ-${number}-在庫を見られる.md`, requirementDocument({ id: `REQ-${number}`, unit: '在庫の確認', title: '在庫を見られる', ac: `AC-${number}`, body: '在庫を見られる' }));
  }
  await put(root, SPEC, specText([['TC-01', '2', 'AC-01', 'local', '架空データ', '登録する → 一覧に出る', '出る', '手動', '未作成']]));
  assert.deepEqual((await checkTestSpec(root, SPEC)).findings, []);
  const requirementRef = { path: REQ_01, sha256: digest(await readFile(join(root, REQ_01))) };
  const evidenceRef = { path: EVIDENCE, sha256: digest(await readFile(join(root, EVIDENCE))) };
  assert.deepEqual((await checkDelivery(root, await deliveryContract(root, { artifacts: [evidenceRef, requirementRef] }))).findings, []);
});

// ---- 作るものの決定の承認（approval create の固定の組と、loop の承認の鮮度） ----

const fakeGit = (_command, args) => ({ ok: true, status: 0, stderr: '',
  stdout: { 'rev-parse --is-inside-work-tree': 'true', 'rev-parse --verify HEAD': 'a'.repeat(40), 'branch --show-current': 'fixture', 'status --porcelain': '' }[args.join(' ')] });
async function intentFixture(t) {
  const root = await fixture(t);
  await writeJson(join(root, 'harness.config.json'), { humanGates: ['product-intent'], loop: { maxIterations: 4, maxWallMinutes: 10, maxProcessMinutes: 1, checks: [['fixture-check']] } });
  await put(root, 'work/sessions/P.md', `---\nid: P\nstatus: active\nprovider: claude\ngate: product-intent\ngate_status: pending\nrequirement: ${UNIT}\narchitecture: ${ARCHITECTURE}\n---\n# 試験の作業記録\n`);
  const receipt = await approveViaBoard(root, { session: 'P', gate: 'product-intent', actor: 'owner', evidence: EVIDENCE });
  const state = await initLoop(root, { session: 'P', provider: 'claude', verifier_provider: 'copilot' }, { run: fakeGit });
  await setLoopGate(root, { id: state.id, gate: 'product-intent' });
  return { root, receipt, loop: state.id, evidence: 'work/approvals/P/product-intent.json' };
}

test('作るものの決定の承認: 結ぶ要求の文書を固定し、承認の後に書き換えると古くなり、戻すと通る。別のまとまりの要求の文書は固定せず、変えても古くならない', async t => {
  const { root, receipt, loop, evidence } = await intentFixture(t);
  assert.equal(receipt.artifactHashes[REQ_01], digest(await readFile(join(root, REQ_01))));
  assert.equal(receipt.artifactHashes[OTHER], undefined);
  const original = await readFile(join(root, REQ_01), 'utf8');
  await put(root, REQ_01, original.replace('- AC-01: 注文を登録できる', '- AC-01: 注文を下書きにできる'));
  await assert.rejects(approveLoopGate(root, { id: loop, evidence }), /Approval is stale: docs\/product\/requirements\/要求\/REQ-01-/);
  await put(root, REQ_01, original);
  await put(root, OTHER, (await readFile(join(root, OTHER), 'utf8')).replace('- AC-03: 在庫を見られる', '- AC-03: 在庫を地域で見られる'));
  assert.equal((await approveLoopGate(root, { id: loop, evidence })).gate.status, 'approved');
});

test('作るものの決定の承認: 承認の後にまとまりへ結ぶ要求の文書を足すと古くなる', async t => {
  const { root, loop, evidence } = await intentFixture(t);
  await put(root, REQ_02, requirementDocument({ id: 'REQ-02', title: '注文を取り消せる', ac: 'AC-02', body: '注文を取り消せる' }));
  await assert.rejects(approveLoopGate(root, { id: loop, evidence }), /Approval is stale: docs\/product\/requirements\/要求\/REQ-02-/);
});

// ---- loop の要件の固定（初期化の後の要件の変化で止まる） ----

const POLICY_CHANGED = /Harness policy or accepted requirement changed after initialization/;
async function loopFixture(t) {
  const root = await fixture(t);
  await writeJson(join(root, 'harness.config.json'), { humanGates: ['product-intent'], loop: { maxIterations: 4, maxWallMinutes: 10, maxProcessMinutes: 1, checks: [['fixture-check']] } });
  const state = await initLoop(root, { session: 'S', provider: 'claude', verifier_provider: 'copilot' }, { run: fakeGit });
  return { root, id: state.id, state };
}

test('loop: 初期化の時に結ぶ要求の文書の sha256 を記録し、別のまとまりの要求の文書を変えても止まらない', async t => {
  const { root, id, state } = await loopFixture(t);
  assert.deepEqual(state.requirement.documents, { [REQ_01]: digest(await readFile(join(root, REQ_01))) });
  await put(root, OTHER, (await readFile(join(root, OTHER), 'utf8')).replace('- AC-03: 在庫を見られる', '- AC-03: 在庫を地域で見られる'));
  await assert.rejects(recordLoop(root, { id, outcome: 'progress' }), /No started iteration/);
});

for (const [name, change] of [
  ['書き換える', root => readFile(join(root, REQ_01), 'utf8').then(text => put(root, REQ_01, text.replace('- AC-01: 注文を登録できる', '- AC-01: 注文を下書きにできる')))],
  ['足す', root => put(root, REQ_02, requirementDocument({ id: 'REQ-02', title: '注文を取り消せる', ac: 'AC-02', body: '注文を取り消せる' }))],
  ['消す', root => rm(join(root, REQ_01))],
]) {
  test(`loop: 初期化の後にまとまりに結ぶ要求の文書を${name}と、記録の時に要件の変化として止まる`, async t => {
    const { root, id } = await loopFixture(t);
    await change(root);
    await assert.rejects(recordLoop(root, { id, outcome: 'progress' }), POLICY_CHANGED);
    assert.equal((await readJson(join(root, `work/loops/${id}.json`))).status, 'blocked');
  });
}

test('loop: 結ぶ文書の欄の無い前の記録は、今も結ぶ文書が無い組なら通り、今は結ぶ文書がある組なら止まる', async t => {
  const { root, id } = await loopFixture(t);
  const path = join(root, `work/loops/${id}.json`);
  const record = await readJson(path);
  delete record.requirement.documents;
  await writeJson(path, record);
  await assert.rejects(recordLoop(root, { id, outcome: 'progress' }), POLICY_CHANGED);
  const legacy = await fixture(t);
  await rm(join(legacy, REQ_01));
  await put(legacy, UNIT, unitDocument().replace('要求は 1 件 1 文書で 要求/ に置きます。\n', '## 受入条件\n\n- AC-01: 注文を登録できる\n'));
  await writeJson(join(legacy, 'harness.config.json'), { humanGates: ['product-intent'], loop: { maxIterations: 4, maxWallMinutes: 10, maxProcessMinutes: 1, checks: [['fixture-check']] } });
  const state = await initLoop(legacy, { session: 'S', provider: 'claude', verifier_provider: 'copilot' }, { run: fakeGit });
  assert.equal(Object.hasOwn(state.requirement, 'documents'), false, '結ぶ文書の無い組では欄を足さない');
  await assert.rejects(recordLoop(legacy, { id: state.id, outcome: 'progress' }), /No started iteration/);
});

// ---- 結ぶ候補の判定の大きさの上限 ----

test('結ぶ候補の判定: 置き場の要求の文書が大きすぎる時は、結ぶかを決めずに断る（固定の抜けにしない）', async t => {
  const root = await fixture(t);
  await put(root, 'docs/product/requirements/要求/REQ-09-大きい.md', requirementDocument({ id: 'REQ-09', unit: '在庫の確認', title: '大きい', ac: 'AC-09', body: '大きい' }) + 'あ'.repeat(400 * 1024));
  const { readRequirementAcceptance } = await import('../tools/lib/requirement-acceptance.mjs');
  await assert.rejects(readRequirementAcceptance(root, UNIT), /大きすぎ.*REQ-09/);
  await putReview(root, ['AC-01']);
  await assert.rejects(sealEvidence(root, sealOptions), /大きすぎ.*REQ-09/);
});

// ---- 範囲の承認 ----

async function scopeFixture(t) {
  const root = await fixture(t, { tools: true });
  await put(root, 'product.config.json', { name: 'orders', initializedAt: '2026-12-01T00:00:00Z' });
  await put(root, 'apps/orders/index.ts', 'export const fixture = true;\n');
  await put(root, 'work/evidence/decision.md', '持ち主が合成の範囲を承認した記録。実行の承認ではない。\n');
  for (const id of ['S-1', 'S-2']) await put(root, `work/sessions/${id}.md`, `---\nid: ${id}\nstatus: active\nrequirement: ${UNIT}\narchitecture: ${ARCHITECTURE}\ngate: product-intent\ngate_status: approved\n---\n# 試験の作業記録\n`);
  await put(root, 'work/evidence/request.json', { schemaVersion: 1, product: 'orders', component: 'apps/orders', candidateSha256: 'a'.repeat(64), environment: 'dev',
    workspace: { host: 'https://fixture.invalid', id: 'workspace-1', profile: 'fixture-dev' }, principal: 'app-1',
    resources: ['table-1'], operations: ['deploy'], permissions: [], cost: { currency: 'USD', maximumMinor: 100, basis: 'total-candidate' } });
  return root;
}
const scopeRecord = root => recordScope(root, { id: 'scope-1', session: 'S-1', request: 'work/evidence/request.json', actor: 'fixture-owner', evidence: 'work/evidence/decision.md', expires_at: new Date(Date.now() + 3600000).toISOString() });
const scopeCheck = root => checkScope(root, { id: 'scope-1', session: 'S-2', request: 'work/evidence/request.json' });

test('範囲の承認: 要求の文書の組で記録でき、固定の組に要求の文書が入り、別の作業記録から再利用できる', async t => {
  const root = await scopeFixture(t);
  const recorded = await scopeRecord(root);
  assert.equal(recorded.recorded, true);
  const saved = await readJson(join(root, 'work/approvals/scopes/scope-1.json'));
  assert.equal(saved.binding[REQ_01], digest(await readFile(join(root, REQ_01))));
  assert.equal(saved.binding[OTHER], undefined, '別のまとまりの要求の文書は固定しない');
  const checked = await scopeCheck(root);
  assert.equal(checked.eligibleForReuse, true, checked.reason);
});

test('範囲の承認: 承認の後に要求の文書を書き換えるか、まとまりへ結ぶ要求の文書を足すと context-changed で止まる', async t => {
  const root = await scopeFixture(t);
  await scopeRecord(root);
  const original = await readFile(join(root, REQ_01), 'utf8');
  await put(root, REQ_01, original.replace('- AC-01: 注文を登録できる', '- AC-01: 注文を下書きにできる'));
  assert.equal((await scopeCheck(root)).reason, 'context-changed');
  await put(root, REQ_01, original);
  assert.equal((await scopeCheck(root)).eligibleForReuse, true);
  await put(root, REQ_02, requirementDocument({ id: 'REQ-02', title: '注文を取り消せる', ac: 'AC-02', body: '注文を取り消せる' }));
  assert.equal((await scopeCheck(root)).reason, 'context-changed');
});

test('範囲の承認: 固定の組に、まとまりの隣の要求の置き場でないパスを足した記録は形の誤りで断る', async t => {
  const root = await scopeFixture(t);
  await scopeRecord(root);
  const path = join(root, 'work/approvals/scopes/scope-1.json');
  const saved = await readJson(path);
  const { integritySha256, ...body } = saved;
  body.binding['docs/product/requirements/他/REQ-09-余計.md'] = 'b'.repeat(64);
  const { createHash } = await import('node:crypto');
  const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
    : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}' : JSON.stringify(value);
  await writeFile(path, JSON.stringify({ ...body, integritySha256: createHash('sha256').update(canonical(body)).digest('hex') }, null, 2));
  assert.equal((await scopeCheck(root)).reason, 'invalid-schema');
});

// ---- 品質契約（delivery check） ----

async function deliveryContract(root, { artifacts }) {
  return { schemaVersion: 1, producer: { actor: 'builder', context: 'build-context' }, requirement: await put(root, UNIT, await readFile(join(root, UNIT))),
    artifacts, requirements: ['AC-01'], risks: [], interfaces: [],
    testCases: [{ id: 'TC-01', requirements: ['AC-01'], level: 'unit', environment: 'local', preconditions: '架空データ', steps: ['登録する'], expected: '出る', result: null }],
    operations: OPERATIONS.map(id => ({ id, status: 'not-applicable', reason: '合成の試験のみ', testIds: [], document: null })), reviews: [] };
}

test('品質契約: まとまりの文書を requirement に持つ契約は、要求の文書の受入条件と照らし、要求の文書の固定を求める', async t => {
  const root = await fixture(t);
  const requirementRef = { path: REQ_01, sha256: digest(await readFile(join(root, REQ_01))) };
  const evidenceRef = { path: EVIDENCE, sha256: digest(await readFile(join(root, EVIDENCE))) };
  const bound = await checkDelivery(root, await deliveryContract(root, { artifacts: [evidenceRef, requirementRef] }));
  assert.deepEqual(bound.findings, []);
  const unbound = await checkDelivery(root, await deliveryContract(root, { artifacts: [evidenceRef] }));
  assert.deepEqual(unbound.findings.map(finding => finding.code), ['REQUIREMENT_MISMATCH']);
  assert.match(unbound.findings[0].message, /REQ-01/);
  await put(root, REQ_01, (await readFile(join(root, REQ_01), 'utf8')).replace('- AC-01: 注文を登録できる', '- AC-01: 注文を下書きにできる'));
  const changed = await checkDelivery(root, await deliveryContract(root, { artifacts: [evidenceRef, requirementRef] }));
  assert.deepEqual(changed.findings.map(finding => finding.code), ['ARTIFACT_MISMATCH']);
});

// ---- 配備の模擬（候補の固定） ----

test('配備の模擬: 要求の文書の組で候補を作れ、候補に要求の文書の sha256 が入り、要求の文書を書き換えると候補の ID が変わる', async t => {
  const root = await fixture(t);
  await put(root, 'app/src/main.ts', 'export const fixture = true;\n');
  const options = { component: 'app', requirement: UNIT, session: 'S', identity: simulationIdentity() };
  const first = await captureDeploymentCandidate(root, options);
  assert.deepEqual(first.requirement.documents, [{ path: REQ_01, sha256: digest(await readFile(join(root, REQ_01))) }]);
  assert.deepEqual(await captureDeploymentCandidate(root, options), first);
  await put(root, REQ_01, (await readFile(join(root, REQ_01), 'utf8')).replace('- AC-01: 注文を登録できる', '- AC-01: 注文を下書きにできる'));
  const changed = await captureDeploymentCandidate(root, options);
  assert.notEqual(changed.id, first.id);
});

test('配備の模擬: 実行の途中で要求の文書を書き換えると candidate-changed で止まり、次の工程を呼ばない', async t => {
  const root = await fixture(t);
  await put(root, 'app/src/main.ts', 'export const fixture = true;\n');
  const candidate = await captureDeploymentCandidate(root, { component: 'app', requirement: UNIT, session: 'S', identity: simulationIdentity() });
  await writeJson(join(root, 'work/approval.json'), { schemaVersion: 1, kind: 'fixture-approval', mode: 'simulation', decision: 'approved', actor: 'fixture-owner',
    candidateId: candidate.id, session: 'S', identity: candidate.identity, issuedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString() });
  const calls = [];
  const bind = ctx => ({ runId: ctx.runId, candidateId: ctx.candidate.id, identity: ctx.candidate.identity });
  const adapter = {
    validate: async ctx => { calls.push('validate'); await put(root, REQ_01, (await readFile(join(root, REQ_01), 'utf8')).replace('- AC-01: 注文を登録できる', '- AC-01: 注文を下書きにできる')); return { ...bind(ctx), status: 'passed', checks: ['build', 'typecheck', 'lint', 'test'] }; },
    deploy: async ctx => { calls.push('deploy'); return { ...bind(ctx), status: 'accepted', deploymentId: 'sim-001' }; },
    observe: async ctx => { calls.push('observe'); return { ...bind(ctx), state: 'SUCCEEDED', deploymentId: ctx.deploymentId }; },
    start: async ctx => { calls.push('start'); return { ...bind(ctx), state: 'RUNNING', deploymentId: ctx.deploymentId }; },
    health: async ctx => { calls.push('health'); return { ...bind(ctx), status: 'healthy', deploymentId: ctx.deploymentId, url: 'https://app.invalid/', observedAt: new Date().toISOString() }; },
  };
  const run = await runDeploymentSimulation(root, { id: 'run-1', candidate, approval: 'work/approval.json', timeoutMs: 120_000, stageTimeoutMs: 5000 }, { adapter });
  assert.equal(run.status, 'stopped');
  assert.equal(run.reason, 'candidate-changed');
  assert.deepEqual(calls, ['validate']);
});
