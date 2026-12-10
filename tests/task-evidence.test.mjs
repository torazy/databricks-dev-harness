import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createTask, updateTask, taskProofCommand, validateTaskCompletion, listTasks } from '../tools/lib/tasks.mjs';
import { validateReceipt, fileHash, sealEvidence } from '../tools/lib/evidence.mjs';
import { acceptanceDefinitions } from '../tools/lib/acceptance.mjs';
import { runVerdictCommand } from '../tools/lib/verdict.mjs';
import * as verdictLib from '../tools/lib/verdict.mjs';
import { FLOW_CHECKS } from '../tools/lib/integration-contract.mjs';
import { digest } from '../tools/lib/delivery-assurance.mjs';
import { sha256 } from '../tools/lib/shared.mjs';
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
}
const INTEGRATION_PATH = 'work/quality/save.integration.json';
// integrated: 統合済み（requireIntegrated に合格する）の契約を置く。integration-contract.test.mjs の contract() と同じ作り方。
function integratedContract() {
  const evidence = { path: 'work/evidence/save.md', sha256: sha256('試験用の実行結果\n') };
  const c = { schemaVersion: 1, session: 'S-1', stage: 'integration', producer: { actor: 'implementer', context: 'first' },
    features: [{ id: 'FN-01', consumer: 'ui', writes: true, backend: 'local-persistent',
      checks: [...FLOW_CHECKS, 'write', 'persisted-readback'].map(id => ({ id, status: 'pass', reason: '合成fixtureによる契約試験', evidence: [evidence] })) }],
    isolation: { testTarget: 'test-db:8100', previewTarget: 'preview-db:8101', processOwnership: 'fixture専用process', dataOwnership: 'fixture専用DB', evidence }, reviews: [] };
  const { reviews, ...basis } = c;
  c.reviews = [{ actor: 'verifier', context: 'second', independent: true, status: 'pass', reviewedSha256: digest(JSON.stringify(basis)), features: ['FN-01'], evidence }];
  return c;
}
const DEMO_REQUIREMENT = '---\nstatus: accepted\n---\n## 受入条件\n- AC-01: 商品を保存する\n  再取得して一致する\n- AC-02: 日別集計する\n';
async function fixture(t, { integration = false, integrated = false, requirement = DEMO_REQUIREMENT, doneWhen = 'AC-01 の保存と再取得を検証する' } = {}) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, 'harness-task-proof-'));
  t.after(async () => { assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-task-proof-/); await rm(root, { recursive: true, force: true }); });
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  for (const p of ['AGENTS.md', 'harness.config.json']) await put(root, p, await readFile(join(repository, p), 'utf8'));
  await put(root, 'docs/product/requirements/demo.md', requirement);
  await put(root, 'docs/product/architecture/demo.md', '# 設計\n## FN-01 保存\nINSERTと再取得\n## FN-02 集計\nSUMする\n');
  await put(root, 'work/evidence/save.md', '試験用の実行結果\n');
  await put(root, 'apps/save.ts', 'fixture source\n');
  await put(root, 'work/sessions/S-1.md', '---\nid: S-1\ntitle: demo\nstatus: active\nintent: build\nprovider: codex\nphase: verify\ngate_status: approved\nrequirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\n---\n');
  const integrationPath = INTEGRATION_PATH;
  if (integration) await put(root, integrationPath, integrated ? integratedContract() : await readFile(join(repository, 'harness/templates/integration-contract.json'), 'utf8'));
  let task = await createTask(root, { id: 'APP-01', title: '保存を実装', session: 'S-1', done_when: doneWhen, ...(integration ? { integration_contract: integrationPath } : {}) });
  for (const status of ['ready', 'running', 'verifying']) task = await updateTask(root, { id: task.id, status, expected_revision: task.revision, summary: status });
  return { root, task };
}
async function passingReview(root) {
  const review = await taskProofCommand(root, 'review-context', { id: 'APP-01', design_heading: 'FN-01 保存', artifact: ['apps/save.ts', 'work/evidence/save.md'] });
  return { ...review, status: 'pass', independent: true, reviewer: 'separate-reviewer', provider: 'codex', reviewerContext: 'separate-context', results: [{ id: 'AC-01', status: 'pass', evidence: ['work/evidence/save.md'] }] };
}
async function seal(root, review, suffix = '') {
  const path = 'work/reviews/review' + suffix + '.json';
  await put(root, path, review);
  return taskProofCommand(root, 'seal', { id: 'APP-01', review: path, output: 'work/reviews/seal' + suffix + '.json' });
}
// 審判（verdict）の記録と承認済みの verdict-contract を fixture に直書きする（検査コマンドは実行せず result を直接書く）。readVerdict が schema で検証するので harness/schemas/ も置く。
// decision: 'approved'（既定）| 'revoked' | null（承認ファイル無し）。
const VERDICT_PATH = 'work/verdict/S-1.json';
const APPROVAL_PATH = 'work/approvals/S-1/verdict-contract.json';
const CHECK_FILE = 'tests/save.test.mjs';
async function putVerdict(root, { ac01 = 'pass', requirementSha256, decision = 'approved' } = {}) {
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await put(root, CHECK_FILE, '// 案件のテスト\n');
  const at = '2026-11-04T00:00:00.000Z';
  const result = ac01 === null ? null : { status: ac01, at, checks: [{ index: 0, kind: 'test', exitCode: ac01 === 'pass' ? 0 : 1, durationMs: 1, outputSha256: 'a'.repeat(64), log: 'work/evidence/verdict/S-1/AC-01-test-0.log' }] };
  const verdict = { schemaVersion: 1, session: 'S-1', requirement: 'docs/product/requirements/demo.md',
    requirementSha256: requirementSha256 ?? await fileHash(root, 'docs/product/requirements/demo.md'), testSpecs: [],
    items: [{ ac: 'AC-01', task: 'APP-01', checks: [{ kind: 'test', argv: ['node', '--test', CHECK_FILE], files: [CHECK_FILE] }], result },
      { ac: 'AC-02', task: null, checks: [{ kind: 'manual', argv: [], files: [], note: '人が画面で確かめる' }], result: null }],
    baseline: { at, checksSha256: 'c'.repeat(64), allFailed: true }, createdAt: at, updatedAt: at };
  await put(root, VERDICT_PATH, verdict);
  if (decision) {
    const artifactHashes = {};
    for (const path of ['work/evidence/save.md', VERDICT_PATH, 'docs/product/requirements/demo.md', CHECK_FILE]) artifactHashes[path] = await fileHash(root, path);
    await put(root, APPROVAL_PATH, { schemaVersion: 1, sessionId: 'S-1', gate: 'verdict-contract', decision, actor: 'owner', evidence: 'work/evidence/save.md', artifactHashes, decidedAt: at, provenance: 'fixture', verdictPath: VERDICT_PATH, ...(decision === 'revoked' ? { revokedAt: at, reason: 'fixture' } : {}) });
  }
  return verdict;
}
async function projectIndex(root, ids) {
  await put(root,'docs/product/index-requirements.md','<!-- harness:item REQ-01 -->\n# 要求\n');
  await put(root,'docs/product/index-architecture.md','<!-- harness:item ARC-01 -->\n# 構成\n');
  await put(root,'docs/product/index-functions.md','<!-- harness:item FN-01 -->\n# 保存\n<!-- harness:item FN-02 -->\n# 集計\n');
  const paths={requirements:'docs/product/index-requirements.md',architecture:'docs/product/index-architecture.md',functions:'docs/product/index-functions.md'};
  await put(root,'work/project.json',{schemaVersion:1,projectId:'demo',workloads:['api'],documents:['requirements','architecture','functions','ui','data','interfaces','environments','runbooks','decisions','knowledge'].map(role=>({role,path:paths[role]??null,reason:paths[role]?'':'合成試験対象外'})),releases:[{id:'dev',featureIds:['FN-01','FN-02']}],relations:[],taskLinks:ids.map(taskId=>({taskId,designIds:['FN-01']}))});
}

test('done task from a completed session can be independently reverified in another active indexed session',async t=>{
  const {root,task}=await fixture(t),result=await seal(root,await passingReview(root));
  const done=await updateTask(root,{id:task.id,status:'done',expected_revision:task.revision,summary:'verified',evidence:'work/evidence/save.md',verifier_evidence:result.path});
  const original=await readFile(join(root,'work/sessions/S-1.md'),'utf8');
  await put(root,'work/sessions/S-1.md',original.replace('status: active','status: completed'));
  await put(root,'work/sessions/S-2.md',original.replace('id: S-1','id: S-2'));
  await assert.rejects(passingReview(root),/active/);
  const opts={id:task.id,verification_session:'S-2',design_heading:'FN-01 保存',artifact:['apps/save.ts','work/evidence/save.md']};
  await assert.rejects(taskProofCommand(root,'review-context',opts),/indexed project/);
  await projectIndex(root,[task.id]);
  const index=JSON.parse(await readFile(join(root,'work/project.json'),'utf8'));
  await put(root,'work/project.json',{schemaVersion:1,projectId:'fake',taskLinks:index.taskLinks});
  await assert.rejects(taskProofCommand(root,'review-context',opts),/unknown or missing/);
  await put(root,'work/project.json',{...index,taskLinks:[{taskId:task.id,designIds:['NONEXISTENT-ID']}]});
  await assert.rejects(taskProofCommand(root,'review-context',opts),/Unknown task design/);
  await put(root,'work/project.json',index);
  await put(root,'apps/save.ts','changed implementation; independent recheck required');
  await assert.rejects(validateTaskCompletion(root,done),/artifact changed/);
  const context=await taskProofCommand(root,'review-context',opts);
  assert.equal(context.implementationContext,'S-1');assert.equal(context.verificationSession,'S-2');
  const checked={...context,status:'pass',independent:true,reviewer:'separate-reviewer',provider:'codex',reviewerContext:'new-independent-context',results:[{id:'AC-01',status:'pass',evidence:['work/evidence/save.md']}]};
  await put(root,'work/reviews/recheck.json',checked);
  const resealed=await taskProofCommand(root,'seal',{id:task.id,verification_session:'S-2',review:'work/reviews/recheck.json',output:'work/reviews/new-receipt.json'});
  await put(root,'work/sessions/S-2.md',original.replace('id: S-1','id: S-2').replace('gate_status: approved','gate_status: pending'));
  await assert.rejects(taskProofCommand(root,'reverify',{id:task.id,verification_session:'S-2',expected_revision:done.revision,summary:'new verification',verifier_evidence:resealed.path}),/Verification session/);
  await put(root,'work/sessions/S-2.md',original.replace('id: S-1','id: S-2'));
  const refreshed=await taskProofCommand(root,'reverify',{id:task.id,verification_session:'S-2',expected_revision:done.revision,summary:'new verification',verifier_evidence:resealed.path});
  assert.equal(refreshed.session,'S-1');assert.equal(refreshed.status,'done');
  await put(root,'work/sessions/S-2.md',original.replace('id: S-1','id: S-2').replace('status: active','status: completed'));
  await validateTaskCompletion(root,refreshed);
  assert.match(await readFile(join(root,'work/tasks/APP-01.md'),'utf8'),/verification session S-2; prior receipt/);
});

test('cross-session dependencies require both indexed members and preserve stale-proof refusal',async t=>{
  const {root,task}=await fixture(t),result=await seal(root,await passingReview(root));
  await updateTask(root,{id:task.id,status:'done',expected_revision:task.revision,summary:'verified',evidence:'work/evidence/save.md',verifier_evidence:result.path});
  await put(root,'work/sessions/S-2.md',(await readFile(join(root,'work/sessions/S-1.md'),'utf8')).replace('id: S-1','id: S-2'));
  const options={id:'APP-02',title:'aggregate',session:'S-2',done_when:'AC-02',depends_on:'APP-01'};
  await assert.rejects(createTask(root,options),/same session or indexed/);
  await projectIndex(root,['APP-01','APP-02']);
  await assert.rejects(createTask(root,options),/Create the task without/);
  let next=await createTask(root,{...options,depends_on:undefined});
  next=await updateTask(root,{id:next.id,status:'ready',depends_on:'APP-01',expected_revision:next.revision,summary:'dependency verified'});
  await put(root,'apps/save.ts','changed');
  await assert.rejects(updateTask(root,{id:next.id,status:'running',expected_revision:next.revision,summary:'start'}),/artifact changed/);
});
test('task proof completes a scoped dependency while full-session completion stays blocked', async t => {
  const { root, task } = await fixture(t), result = await seal(root, await passingReview(root));
  const done = await updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: '独立確認済み', evidence: 'work/evidence/save.md', verifier_evidence: result.path });
  assert.equal(done.status, 'done');
  const next = await createTask(root, { id: 'APP-02', title: '集計', session: 'S-1', done_when: 'AC-02 を確認する', depends_on: 'APP-01' });
  assert.equal((await updateTask(root, { id: next.id, status: 'ready', expected_revision: next.revision, summary: '依存確認済み' })).status, 'ready');
  // task の受領証は v2 になったので、session 全体の receipt の検査は最初の版の検査（schemaVersion 1 だけ）で拒否する。拒否することは変わらない。
  await assert.rejects(validateReceipt(root, result.path, { sessionId: 'S-1', requirement: task.requirement }), /acceptance|Verification|Passing independent-verification receipt/);
});
test('unrelated requirement/design changes preserve proof; related change requires explicit re-review', async t => {
  const { root, task } = await fixture(t), result = await seal(root, await passingReview(root));
  const done = await updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'verified', evidence: 'work/evidence/save.md', verifier_evidence: result.path });
  const req = await readFile(join(root, task.requirement), 'utf8');
  await put(root, task.requirement, req.replace('日別集計する', '月別集計する') + '- AC-03: CSV出力する\n');
  await put(root, task.architecture, (await readFile(join(root, task.architecture), 'utf8')).replace('SUMする', '月別SUMする'));
  await validateTaskCompletion(root, done);
  await put(root, task.requirement, req.replace('再取得して一致する', '別利用者でも再取得できる'));
  await assert.rejects(validateTaskCompletion(root, done), /scope is stale/);
  const resealed = await seal(root, await passingReview(root), '-2');
  const refreshed = await taskProofCommand(root, 'reverify', { id: task.id, expected_revision: done.revision, summary: '関連条件の変更を独立再確認', verifier_evidence: resealed.path });
  assert.equal(refreshed.status, 'done');
  await validateTaskCompletion(root, (await listTasks(root, { id: task.id }))[0]);
});
test('stale implementation, self context, wrong task, missing result and draft requirements cannot seal', async t => {
  const { root, task } = await fixture(t), good = await passingReview(root);
  for (const mutate of [r => r.reviewer = 'codex', r => r.reviewerContext = 'S-1', r => r.scope.taskId = 'APP-02', r => r.results = [], r => r.results[0].evidence = ['missing.md'], r => r.policyHash = 'old']) {
    const review = structuredClone(good); mutate(review); await assert.rejects(seal(root, review));
  }
  await put(root, 'apps/save.ts', 'changed');
  await assert.rejects(seal(root, good), /artifact changed/);
  await put(root, task.requirement, '---\nstatus: draft\n---\n- AC-01: 保存\n');
  await assert.rejects(passingReview(root), /accepted/);
});
test('criterion scope includes continuation lines and rejects unsupported criterion syntax', () => {
  assert.deepEqual(acceptanceDefinitions('## 受入条件\n- AC-01: 保存\n  再取得\n- AC-02: 集計'), [{ id: 'AC-01', body: '保存\n再取得' }, { id: 'AC-02', body: '集計' }]);
  assert.throws(() => acceptanceDefinitions('## 受入条件\n- AC-01: 保存\n- AC-01: 重複'), /Duplicate/);
});
test('task receipt output cannot overwrite source, its review or an aliased evidence input', async t => {
  const { root } = await fixture(t), review = await passingReview(root);
  await put(root, 'work/reviews/review.json', review);
  for (const output of ['AGENTS.md', 'apps/save.ts', 'work/reviews/../reviews/review.json', 'work/reviews/../evidence/save.md']) {
    await assert.rejects(taskProofCommand(root, 'seal', { id: 'APP-01', review: 'work/reviews/review.json', output }), /receipts|overwrite/);
  }
  assert.deepEqual(JSON.parse(await readFile(join(root, 'work/reviews/review.json'), 'utf8')), review);
});
test('declared integration task cannot finish with mock-only evidence even with a passing task review', async t => {
  const { root, task } = await fixture(t, { integration: true });
  const result = await seal(root, await passingReview(root));
  await assert.rejects(updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'attempt', evidence: 'work/evidence/save.md', verifier_evidence: result.path }), /Integration completion/);
  assert.equal((await listTasks(root, { id: task.id }))[0].status, 'verifying');
});
test('審判が全 pass なら review-context が verdict JSON を自動で結び、seal の後に done にできる', async t => {
  const { root, task } = await fixture(t);
  await putVerdict(root);
  const review = await passingReview(root);
  // v2 では値がファイル全体の sha256 ではなく、この task の AC の部分の digest になった。
  assert.equal(review.schemaVersion, 2);
  assert.equal(review.artifactHashes[VERDICT_PATH], 'task-verdict:' + verdictLib.taskVerdictDigest(JSON.parse(await readFile(join(root, VERDICT_PATH), 'utf8')), ['AC-01']), 'review-context が verdict JSON の task 単位の digest を artifacts に加える');
  const result = await seal(root, review);
  const done = await updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: '審判 pass の後に独立確認', evidence: 'work/evidence/save.md', verifier_evidence: result.path });
  assert.equal(done.status, 'done');
  await validateTaskCompletion(root, done);
});
// 形 3（doc_format: 3）のまとまりの文書。ID は表の先頭の列に置かず、要求との関係は受入条件の本文に書く。
const FORMAT3_REQUIREMENT = ['---', 'doc_format: 3', 'part: まとまり', 'status: accepted', '---', '# 商品', '',
  '## 要求', '', '| 名前 | ID | 状態 |', '|---|---|---|', '| 商品を保存できる | REQ-05 | 合意 |', '',
  '## 受入条件', '', '- AC-01: 商品を保存する（要求: REQ-05）', '  再取得して一致する', '- AC-02: 日別集計する（要求: REQ-05）', ''].join('\n');
test('形 3 の要件では done_when の REQ・BR を受入 ID と数えず、review-context・seal・done が通り審判の digest は AC-01 だけを結ぶ', async t => {
  const { root, task } = await fixture(t, { requirement: FORMAT3_REQUIREMENT, doneWhen: 'REQ-05 と BR-02 を満たし、AC-01 の保存と再取得を検証する' });
  const recorded = await putVerdict(root);
  const review = await passingReview(root);
  assert.deepEqual(review.scope.acceptance.map(ac => ac.id), ['AC-01']);
  assert.deepEqual(review.results.map(r => r.id), ['AC-01']);
  assert.equal(review.artifactHashes[VERDICT_PATH], 'task-verdict:' + verdictLib.taskVerdictDigest(recorded, ['AC-01']), '審判の digest に入る ids は AC-01 だけ');
  assert.notEqual(review.artifactHashes[VERDICT_PATH], 'task-verdict:' + verdictLib.taskVerdictDigest(recorded, ['AC-01', 'BR-02', 'REQ-05']));
  const result = await seal(root, review);
  const done = await updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: '審判 pass の後に独立確認', evidence: 'work/evidence/save.md', verifier_evidence: result.path });
  assert.equal(done.status, 'done');
  await validateTaskCompletion(root, done);
});
test('形 3 の要件でも、done_when が要求の ID だけ（AC が無い）なら review-context を今と同じく拒否する', async t => {
  const { root } = await fixture(t, { requirement: FORMAT3_REQUIREMENT, doneWhen: 'REQ-05 を満たす' });
  await putVerdict(root);
  await assert.rejects(taskProofCommand(root, 'review-context', { id: 'APP-01', design_heading: 'FN-01 保存', artifact: ['apps/save.ts'] }), /done_when must name the exact existing acceptance IDs/);
});
test('verdict-contract の承認が無い・revoked なら、審判が全 pass でも done を拒否する', async t => {
  for (const decision of [null, 'revoked']) {
    const { root, task } = await fixture(t);
    await putVerdict(root, { decision });
    const result = await seal(root, await passingReview(root));
    await assert.rejects(updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'attempt', evidence: 'work/evidence/save.md', verifier_evidence: result.path }), /Verdict contract must be approved before task completion: work\/approvals\/S-1\/verdict-contract\.json/);
    assert.equal((await listTasks(root, { id: task.id }))[0].status, 'verifying');
  }
});
test('承認で固定した検査ファイルが承認後に変わっていれば done を拒否する', async t => {
  const { root, task } = await fixture(t);
  await putVerdict(root);
  const result = await seal(root, await passingReview(root));
  await put(root, CHECK_FILE, '// 承認後に弱めた検査\n');
  await assert.rejects(updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'attempt', evidence: 'work/evidence/save.md', verifier_evidence: result.path }), /Verdict contract drift: approved files changed after approval \(tests\/save\.test\.mjs\)/);
  assert.equal((await listTasks(root, { id: task.id }))[0].status, 'verifying');
});
test('審判の項目が fail か未実行（result null）なら done を拒否する', async t => {
  for (const ac01 of ['fail', null]) {
    const { root, task } = await fixture(t);
    await putVerdict(root, { ac01 });
    const result = await seal(root, await passingReview(root));
    await assert.rejects(updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'attempt', evidence: 'work/evidence/save.md', verifier_evidence: result.path }), /Verdict must pass every task criterion.*not passed: AC-01/);
    assert.equal((await listTasks(root, { id: task.id }))[0].status, 'verifying');
  }
});
test('seal の後に verdict run が result を書き換えると受領証が失効し done を拒否する', async t => {
  const { root, task } = await fixture(t);
  await putVerdict(root);
  const result = await seal(root, await passingReview(root));
  const verdict = JSON.parse(await readFile(join(root, VERDICT_PATH), 'utf8'));
  verdict.items[0].result = { ...verdict.items[0].result, at: '2026-11-04T01:00:00.000Z' };
  verdict.updatedAt = '2026-11-04T01:00:00.000Z';
  await put(root, VERDICT_PATH, verdict);
  await assert.rejects(updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'attempt', evidence: 'work/evidence/save.md', verifier_evidence: result.path }), /Task artifact changed: work\/verdict\/S-1\.json/);
  assert.equal((await listTasks(root, { id: task.id }))[0].status, 'verifying');
});
test('verdict の requirementSha256 が今の要件と違えば done を拒否する', async t => {
  const { root, task } = await fixture(t);
  await putVerdict(root, { requirementSha256: 'b'.repeat(64) });
  const result = await seal(root, await passingReview(root));
  await assert.rejects(updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'attempt', evidence: 'work/evidence/save.md', verifier_evidence: result.path }), /Verdict is stale/);
  assert.equal((await listTasks(root, { id: task.id }))[0].status, 'verifying');
});
test('受領証が verdict JSON を結んでいない（seal の後に審判を置いた）なら done を拒否する', async t => {
  const { root, task } = await fixture(t);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true }); // policyHash が schema を含むので seal の前に置く
  const review = await passingReview(root);
  assert.equal(review.artifactHashes[VERDICT_PATH], undefined, 'verdict が無い session では artifacts に加えない');
  const result = await seal(root, review);
  await putVerdict(root);
  await assert.rejects(updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'attempt', evidence: 'work/evidence/save.md', verifier_evidence: result.path }), /Independent receipt must bind the current verdict/);
  assert.equal((await listTasks(root, { id: task.id }))[0].status, 'verifying');
});
// 受領証 v2 は審判の記録を task 単位の digest（その task の done_when の AC の checks と result 全部、要件の sha256）で結ぶ。
const doneOptions = (task, path) => ({ id: task.id, status: 'done', expected_revision: task.revision, summary: '審判 pass の後に独立確認', evidence: 'work/evidence/save.md', verifier_evidence: path });
test('v2 の review-context は審判のキーに task 単位の digest を結び、他の AC・updatedAt・整形の変化では失効せず、この task の AC の result の変化で seal と done が失効する', async t => {
  const { root, task } = await fixture(t);
  await putVerdict(root);
  const review = await passingReview(root);
  assert.equal(review.schemaVersion, 2, '新しく作る review-context は v2');
  const recorded = JSON.parse(await readFile(join(root, VERDICT_PATH), 'utf8'));
  assert.equal(typeof verdictLib.taskVerdictDigest, 'function', 'verdict.mjs が taskVerdictDigest を出す');
  assert.match(review.artifactHashes[VERDICT_PATH], /^task-verdict:[a-f0-9]{64}$/);
  assert.equal(review.artifactHashes[VERDICT_PATH], 'task-verdict:' + verdictLib.taskVerdictDigest(recorded, ['AC-01']));
  assert.notEqual(review.artifactHashes[VERDICT_PATH], 'task-verdict:' + await fileHash(root, VERDICT_PATH), 'ファイル全体の sha256 ではない');
  const result = await seal(root, review);
  const receipt = JSON.parse(await readFile(join(root, result.path), 'utf8'));
  assert.equal(receipt.schemaVersion, 2, 'seal の受領証も v2');
  assert.equal(receipt.artifactHashes[VERDICT_PATH], review.artifactHashes[VERDICT_PATH]);
  // seal の後に、他の AC（AC-02）の result と updatedAt を書き換え、整形し直す（bytes は変わるが、この task の AC の部分は同じ）。
  const before = await fileHash(root, VERDICT_PATH);
  const other = structuredClone(recorded);
  other.items[1].result = { status: 'manual', at: '2026-11-04T02:00:00.000Z', checks: [] };
  other.updatedAt = '2026-11-04T02:00:00.000Z';
  await put(root, VERDICT_PATH, JSON.stringify(other, null, 2) + '\n');
  assert.notEqual(await fileHash(root, VERDICT_PATH), before, '審判の記録の bytes は変わった');
  const done = await updateTask(root, doneOptions(task, result.path));
  assert.equal(done.status, 'done');
  await validateTaskCompletion(root, done);
  // この task の AC（AC-01）の result の at を書き換えると、done の検査と新しい seal が失効する。
  const changed = structuredClone(other);
  changed.items[0].result = { ...changed.items[0].result, at: '2026-11-04T03:00:00.000Z' };
  await put(root, VERDICT_PATH, changed);
  await assert.rejects(validateTaskCompletion(root, done), /Task artifact changed: work\/verdict\/S-1\.json/);
  await assert.rejects(seal(root, review, '-2'), /Task artifact changed: work\/verdict\/S-1\.json/);
});
test('v2 の受領証の審判の値が task-verdict: で始まらない・記録が無いなら失効する', async t => {
  const { root, task } = await fixture(t);
  await putVerdict(root);
  const review = await passingReview(root);
  await assert.rejects(seal(root, { ...review, artifactHashes: { ...review.artifactHashes, [VERDICT_PATH]: await fileHash(root, VERDICT_PATH) } }, '-raw'), /Task artifact changed: work\/verdict\/S-1\.json/, 'v2 にファイル全体の sha256 を書いた値は通さない');
  const result = await seal(root, review);
  const verdict = await readFile(join(root, VERDICT_PATH), 'utf8');
  await rm(join(root, VERDICT_PATH));
  await assert.rejects(validateTaskCompletion(root, { ...task, verifier_evidence: result.path, evidence: ['work/evidence/save.md'] }), /Task artifact changed: work\/verdict\/S-1\.json/, '記録が無ければ digest を計算できず失効');
  await put(root, VERDICT_PATH, verdict);
  await validateTaskCompletion(root, { ...task, verifier_evidence: result.path, evidence: ['work/evidence/save.md'] });
});
test('手で作った v1 の受領証（審判の記録のファイル全体の sha256）は記録が同じなら done にでき、bytes が変われば今の文言で失効する', async t => {
  const { root, task } = await fixture(t);
  await putVerdict(root);
  const v2 = await passingReview(root);
  const v1 = { ...v2, schemaVersion: 1, artifactHashes: { ...v2.artifactHashes, [VERDICT_PATH]: await fileHash(root, VERDICT_PATH) } };
  const result = await seal(root, v1);
  const receipt = JSON.parse(await readFile(join(root, result.path), 'utf8'));
  assert.equal(receipt.schemaVersion, 1, 'v1 の review から作った受領証は v1 のまま');
  assert.equal(receipt.artifactHashes[VERDICT_PATH], await fileHash(root, VERDICT_PATH));
  const done = await updateTask(root, doneOptions(task, result.path));
  assert.equal(done.status, 'done');
  await validateTaskCompletion(root, done);
  // v1 はファイル全体の sha256 なので、この task に関係の無い updatedAt の書き換えだけでも失効する（今と同じ）。
  const verdict = JSON.parse(await readFile(join(root, VERDICT_PATH), 'utf8'));
  await put(root, VERDICT_PATH, { ...verdict, updatedAt: '2026-11-04T05:00:00.000Z' });
  await assert.rejects(validateTaskCompletion(root, done), /Task artifact changed: work\/verdict\/S-1\.json/);
});
// 審判のある session では、依存先の「今も審判に合格している」で依存元を進める。
async function doneWithDependent(t, { verdict = true } = {}) {
  const { root, task } = await fixture(t);
  if (verdict) await putVerdict(root);
  else await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  const result = await seal(root, await passingReview(root));
  const done = await updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: '独立確認済み', evidence: 'work/evidence/save.md', verifier_evidence: result.path });
  const next = await createTask(root, { id: 'APP-02', title: '集計', session: 'S-1', done_when: 'AC-02 を確認する', depends_on: 'APP-01' });
  return { root, done, next };
}
const ready = (root, next) => updateTask(root, { id: next.id, status: 'ready', expected_revision: next.revision, summary: '依存確認済み' });
test('審判のある session では、後の verdict run --task で verdict JSON の sha256 が変わっても依存元を ready にできる', async t => {
  const { root, done, next } = await doneWithDependent(t);
  const before = await fileHash(root, VERDICT_PATH);
  const run = await runVerdictCommand(root, 'run', ['--session', 'S-1', '--task', 'APP-02']);
  assert.equal(run.exitCode, 0, run.text);
  assert.notEqual(await fileHash(root, VERDICT_PATH), before, 'verdict run が verdict JSON を書き換えた');
  // v2 の受領証は APP-01 の done_when の AC（AC-01）の部分だけを結ぶ。APP-02 の verdict run は AC-02 と updatedAt しか変えないので、
  // 依存先自身の done の検査も通る（v1 はファイル全体の sha256 なので失効する。v1 の失効は別の試験で確かめる）。
  await validateTaskCompletion(root, done);
  assert.equal((await ready(root, next)).status, 'ready');
});
test('審判のある session では、依存先の成果物が後で変わっても依存元を ready にできる', async t => {
  const { root, done, next } = await doneWithDependent(t);
  await put(root, 'apps/save.ts', '後の task が変えた実装\n');
  await assert.rejects(validateTaskCompletion(root, done), /Task artifact changed: apps\/save\.ts/);
  assert.equal((await ready(root, next)).status, 'ready');
});
test('審判のある session でも、依存先の AC が verdict で fail・review が変わった・受領証が独立でないなら依存元を ready にできない', async t => {
  const { root, next } = await doneWithDependent(t);
  const original = JSON.parse(await readFile(join(root, VERDICT_PATH), 'utf8'));
  const failed = structuredClone(original);
  failed.items[0].result = { ...failed.items[0].result, status: 'fail' };
  await put(root, VERDICT_PATH, failed);
  await assert.rejects(ready(root, next), /Verdict must pass every task criterion.*not passed: AC-01/);
  await put(root, VERDICT_PATH, { ...original, items: original.items.map((item, index) => index === 0 ? { ...item, result: null } : item) });
  await assert.rejects(ready(root, next), /not passed: AC-01/, '未実行（result null）も拒否');
  await put(root, VERDICT_PATH, original);
  const review = await readFile(join(root, 'work/reviews/review.json'), 'utf8');
  await put(root, 'work/reviews/review.json', review.replace('separate-reviewer', 'other-reviewer'));
  await assert.rejects(ready(root, next), /Independent task review changed/);
  await put(root, 'work/reviews/review.json', review);
  const receipt = JSON.parse(await readFile(join(root, 'work/reviews/seal.json'), 'utf8'));
  await put(root, 'work/reviews/seal.json', { ...receipt, reviewer: 'codex' });
  await assert.rejects(ready(root, next), /Independent task reviewer required/, 'reviewer が implementer と同じ');
  await put(root, 'work/reviews/seal.json', { ...receipt, reviewerContext: 'S-1' });
  await assert.rejects(ready(root, next), /Separate reviewer context required/);
  await put(root, 'work/reviews/seal.json', { ...receipt, artifactHashes: { 'apps/save.ts': receipt.artifactHashes['apps/save.ts'] }, results: [{ id: 'AC-01', status: 'pass', evidence: ['apps/save.ts'] }] });
  await assert.rejects(ready(root, next), /Task evidence must be included in the independent receipt: work\/evidence\/save\.md/, 'evidence が受領証のキーに無い');
  await put(root, 'work/reviews/seal.json', receipt);
  await put(root, APPROVAL_PATH, { ...JSON.parse(await readFile(join(root, APPROVAL_PATH), 'utf8')), decision: 'revoked' });
  await assert.rejects(ready(root, next), /Verdict contract must be approved/);
});
test('依存先の AC の result が cwd 付き（本線の外の pass）なら依存元を ready にできず、本線の pass に戻すと ready にできる', async t => {
  const { root, next } = await doneWithDependent(t);
  const original = JSON.parse(await readFile(join(root, VERDICT_PATH), 'utf8'));
  const outside = structuredClone(original);
  outside.items[0].result = { ...outside.items[0].result, cwd: 'tmp/worktrees/APP-02' };
  await put(root, VERDICT_PATH, outside);
  await assert.rejects(ready(root, next), /not passed: AC-01; 本線の外で出た pass（本線で未確認）: AC-01 \(cwd tmp\/worktrees\/APP-02\)/);
  assert.equal((await listTasks(root, { id: next.id }))[0].status, 'planned');
  await put(root, VERDICT_PATH, original);
  assert.equal((await ready(root, next)).status, 'ready');
});
test('審判のある session で統合契約を持つ依存先は、受領証のキーに統合契約の path が無ければ依存元を ready にできない', async t => {
  const { root, task } = await fixture(t, { integration: true, integrated: true });
  await putVerdict(root);
  const result = await seal(root, await passingReview(root));
  await updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: '独立確認済み', evidence: 'work/evidence/save.md', verifier_evidence: result.path });
  const next = await createTask(root, { id: 'APP-02', title: '集計', session: 'S-1', done_when: 'AC-02 を確認する', depends_on: 'APP-01' });
  const receipt = JSON.parse(await readFile(join(root, result.path), 'utf8'));
  assert.ok(Object.hasOwn(receipt.artifactHashes, INTEGRATION_PATH), 'review-context が統合契約を結ぶ');
  const { [INTEGRATION_PATH]: _omitted, ...withoutContract } = receipt.artifactHashes;
  await put(root, result.path, { ...receipt, artifactHashes: withoutContract });
  await assert.rejects(ready(root, next), /Independent task receipt must bind the integration contract/);
  await put(root, result.path, { ...receipt, artifactHashes: { ...receipt.artifactHashes, [INTEGRATION_PATH]: 'f'.repeat(64) } });
  assert.equal((await ready(root, next)).status, 'ready', 'キーがあれば値（sha256）は見ない');
});
test('審判のある session でも、依存先が session 全体の receipt を持つ時は従来の検査（成果物の byte 一致）に倒す', async t => {
  const { root, task } = await fixture(t);
  await putVerdict(root);
  await put(root, 'work/reviews/session-review.json', { reviewer: 'separate-reviewer', provider: 'codex', independent: true, acceptance: [{ id: 'AC-01', status: 'pass', evidence: ['work/evidence/save.md'] }, { id: 'AC-02', status: 'pass', evidence: ['work/evidence/save.md'] }] });
  t.mock.method(console, 'log', () => {});
  await sealEvidence(root, { review: 'work/reviews/session-review.json', session: 'S-1', requirement: task.requirement, artifact: ['apps/save.ts', VERDICT_PATH, 'work/evidence/save.md'], output: 'work/reviews/S-1.receipt.json' });
  await updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'session receipt', evidence: 'work/evidence/save.md', verifier_evidence: 'work/reviews/S-1.receipt.json' });
  let next = await createTask(root, { id: 'APP-02', title: '集計', session: 'S-1', done_when: 'AC-02 を確認する', depends_on: 'APP-01' });
  next = await ready(root, next);
  assert.equal(next.status, 'ready');
  await put(root, 'apps/save.ts', '後で変えた実装\n');
  await assert.rejects(updateTask(root, { id: next.id, status: 'running', expected_revision: next.revision, summary: 'start' }), /Verified artifact changed: apps\/save\.ts/, 'task-receipt の経路なら通るが、session 全体の receipt は従来どおり byte 一致を見る');
});
test('審判の無い session では従来どおり、依存先の成果物が変われば依存元を ready にできない', async t => {
  const { root, next } = await doneWithDependent(t, { verdict: false });
  await put(root, 'apps/save.ts', '後で変えた実装\n');
  await assert.rejects(ready(root, next), /Task artifact changed: apps\/save\.ts/);
  assert.equal((await listTasks(root, { id: next.id }))[0].status, 'planned');
});
// 審判のある session の依存の再検証は設計書の見出し・本文を比べない。done_when・受入条件の本文・scopeHash は比べ続ける。
const ARCHITECTURE_PATH = 'docs/product/architecture/demo.md';
const REQUIREMENT_PATH = 'docs/product/requirements/demo.md';
const dependencyStale = pattern => error => { assert.equal(error.code, 'dependency-stale', '依存の検査の例外は code dependency-stale'); assert.match(error.message, pattern); return true; };
test('依存先が done の後で受領証が結んだ設計書の節の本文を変えても依存元を ready にでき、依存先自身の done の検査は stale で失敗する', async t => {
  const { root, done, next } = await doneWithDependent(t);
  await put(root, ARCHITECTURE_PATH, '# 設計\n## FN-01 保存\nINSERTと再取得\n- 後の task のために足した行\n## FN-02 集計\nSUMする\n');
  await assert.rejects(validateTaskCompletion(root, done), /Task review scope is stale or belongs to another task/, '依存先自身の done の検査は今どおり設計書の本文を比べる');
  assert.equal((await ready(root, next)).status, 'ready');
});
test('依存先が done の後で受領証が結んだ設計書の見出しを変えても依存元を ready にでき、依存先自身の done の検査は失敗する', async t => {
  const { root, done, next } = await doneWithDependent(t);
  await put(root, ARCHITECTURE_PATH, '# 設計\n## FN-01 保存と再取得\nINSERTと再取得\n## FN-02 集計\nSUMする\n');
  await assert.rejects(validateTaskCompletion(root, done), /Design heading missing or ambiguous: FN-01 保存/, '依存先自身の done の検査は今どおり見出しを探す');
  let advanced = await ready(root, next);
  assert.equal(advanced.status, 'ready');
  advanced = await updateTask(root, { id: next.id, status: 'running', expected_revision: advanced.revision, summary: '着手' });
  assert.equal(advanced.status, 'running', 'ready 以降（running）へも進める');
});
test('依存先の done_when か受入条件の本文が変わった時は依存元を進められず、例外の code は dependency-stale', async t => {
  const { root, next } = await doneWithDependent(t);
  const taskPath = 'work/tasks/APP-01.md', taskText = await readFile(join(root, taskPath), 'utf8');
  assert.ok(taskText.includes('done_when: "AC-01 の保存と再取得を検証する"'));
  await put(root, taskPath, taskText.replace('done_when: "AC-01 の保存と再取得を検証する"', 'done_when: "AC-01 の保存だけを検証する"'));
  await assert.rejects(ready(root, next), dependencyStale(/Task review scope is stale or belongs to another task/), 'done_when の変更');
  assert.equal((await listTasks(root, { id: next.id }))[0].status, 'planned');
  await put(root, taskPath, taskText);
  const requirement = await readFile(join(root, REQUIREMENT_PATH), 'utf8');
  await put(root, REQUIREMENT_PATH, requirement.replace('再取得して一致する', '再取得して全項目が一致する'));
  await assert.rejects(ready(root, next), dependencyStale(/Task review scope is stale or belongs to another task/), '受入条件の本文の変更');
  assert.equal((await listTasks(root, { id: next.id }))[0].status, 'planned');
  await put(root, REQUIREMENT_PATH, requirement);
  assert.equal((await ready(root, next)).status, 'ready', '元に戻せば進められる');
});
test('設計書を比べない経路でも、受領証の scope.design を書き換えれば scopeHash の不一致で依存元を進められない', async t => {
  const { root, next } = await doneWithDependent(t);
  const receipt = JSON.parse(await readFile(join(root, 'work/reviews/seal.json'), 'utf8'));
  await put(root, 'work/reviews/seal.json', { ...receipt, scope: { ...receipt.scope, design: [{ heading: 'FN-01 保存', body: '書き換えた本文' }] } });
  await assert.rejects(ready(root, next), dependencyStale(/Task review scope is stale or belongs to another task/));
  await put(root, 'work/reviews/seal.json', { ...receipt, scope: { ...receipt.scope, design: [] } });
  await assert.rejects(ready(root, next), dependencyStale(/Exact distinct design headings required/), '見出しの無い受領証は通さない');
});
test('依存先が done でない時の例外にも code dependency-stale が付く', async t => {
  const { root, next } = await doneWithDependent(t);
  const later = await createTask(root, { id: 'APP-03', title: '後続', session: 'S-1', done_when: 'AC-02 を確認する', depends_on: 'APP-02' });
  assert.equal(next.status, 'planned');
  await assert.rejects(updateTask(root, { id: later.id, status: 'ready', expected_revision: later.revision, summary: '依存確認' }), dependencyStale(/^Unfinished task dependency: APP-02$/));
});
test('resealing preserves the previous task receipt', async t => {
  const { root } = await fixture(t), review = await passingReview(root);
  const result = await seal(root, review);
  const before = await readFile(join(root, result.path), 'utf8');
  await assert.rejects(seal(root, review), /already exists/);
  assert.equal(await readFile(join(root, result.path), 'utf8'), before);
});

// 設計の文書の組（designs:）を持つ作業記録の task。設計の参照は機能の文書 FN-01 の 1 本（組の 1 件）。
const FUNCTION_DESIGN = 'docs/product/functions/FN-01-保存.md';
async function perIdFixture(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, 'harness-task-proof-'));
  t.after(async () => { assert.ok(root.startsWith(parent + sep)); await rm(root, { recursive: true, force: true }); });
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  for (const p of ['AGENTS.md', 'harness.config.json']) await put(root, p, await readFile(join(repository, p), 'utf8'));
  await put(root, 'docs/product/requirements/demo.md', DEMO_REQUIREMENT);
  await put(root, FUNCTION_DESIGN, '---\nid: FN-01\ntitle: 保存\n---\n\n# 保存\n\nINSERTと再取得\n');
  await put(root, 'work/evidence/save.md', '試験用の実行結果\n');
  await put(root, 'apps/save.ts', 'fixture source\n');
  await put(root, 'work/sessions/S-1.md', `---\nid: S-1\ntitle: demo\nstatus: active\nintent: build\nprovider: codex\nphase: verify\ngate_status: approved\nrequirement: docs/product/requirements/demo.md\ndesigns: ${JSON.stringify([FUNCTION_DESIGN])}\n---\n`);
  let task = await createTask(root, { id: 'APP-01', title: '保存を実装', session: 'S-1', done_when: 'AC-01 の保存と再取得を検証する' });
  for (const status of ['ready', 'running', 'verifying']) task = await updateTask(root, { id: task.id, status, expected_revision: task.revision, summary: status });
  return { root, task };
}

test('組を持つ作業記録の task の証拠（AC-07）: 見出しを使わず封の時に機能の文書の全体の hash を固定し、終わった後の文書の変更では done を無効にせず、成果物のバイトが変われば無効にする', async t => {
  const { root, task } = await perIdFixture(t);
  assert.equal(task.architecture, FUNCTION_DESIGN, '組が 1 件なら task の architecture: はその 1 件');
  await assert.rejects(taskProofCommand(root, 'review-context', { id: 'APP-01', design_heading: '保存', artifact: ['apps/save.ts'] }), /見出し/);
  const context = await taskProofCommand(root, 'review-context', { id: 'APP-01', artifact: ['apps/save.ts', 'work/evidence/save.md'] });
  assert.deepEqual(context.scope.design, [{ path: FUNCTION_DESIGN, sha256: await fileHash(root, FUNCTION_DESIGN) }], '機能の文書の全体の hash を固定する');
  const review = { ...context, status: 'pass', independent: true, reviewer: 'separate-reviewer', provider: 'codex', reviewerContext: 'separate-context', results: [{ id: 'AC-01', status: 'pass', evidence: ['work/evidence/save.md'] }] };
  // 封の前に機能の文書が変わると封をしない（封の時の固定は弱めない）。
  const before = await readFile(join(root, FUNCTION_DESIGN), 'utf8');
  await put(root, FUNCTION_DESIGN, before + '\n## 追記\n');
  await put(root, 'work/reviews/review.json', review);
  await assert.rejects(taskProofCommand(root, 'seal', { id: 'APP-01', review: 'work/reviews/review.json', output: 'work/reviews/seal.json' }), /stale/);
  await put(root, FUNCTION_DESIGN, before);
  const sealed = await taskProofCommand(root, 'seal', { id: 'APP-01', review: 'work/reviews/review.json', output: 'work/reviews/seal.json' });
  const done = await updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'verified', evidence: 'work/evidence/save.md', verifier_evidence: sealed.path });
  // 後の依頼が本線で機能の文書に節を足しても、終わった task の確かめ直し（受領証の写し）は通る。
  await put(root, FUNCTION_DESIGN, before + '\n## 後の依頼が足した節\n');
  await validateTaskCompletion(root, done, { completed: true });
  const listed = (await listTasks(root)).find(item => item.id === 'APP-01');
  assert.equal(listed.status, 'done');
  // 新しく done にする検査（completed なし）は、封の時の固定と違えば通さない。
  await assert.rejects(validateTaskCompletion(root, done), /stale/);
  // 成果物のバイトが変われば、終わった task の確かめ直しでも今どおり無効にする。
  await put(root, 'apps/save.ts', 'changed source\n');
  await assert.rejects(validateTaskCompletion(root, done, { completed: true }), /Task artifact changed: apps\/save\.ts/);
});
