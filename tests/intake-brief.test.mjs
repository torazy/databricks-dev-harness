// 骨子の段（要件定義は骨子を人と決めてから文書にする）の道具の試験。
// 確かめること: CLI の intake create（段 2・3）が依頼の記録と作業記録だけを作ること（AC-01）、骨子の台帳の記録と出どころ（AC-02）、
// 骨子の 1 枚の断りと作成（AC-03）、骨子の合意の記録と古さ（AC-04）、展開（AC-05）、骨子の合意の無い依頼の intake approve の断り。
// 骨子の 1 枚の中身（AI の整理と根拠・仮定と気になった点・頁で選んで貼る答え・展開に入る文）は tests/intake-brief-sheet.test.mjs。
// 一時の案件で行う。会話の記録は合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { answerIntake, approveIntake, assertBriefRowsVerified, createIntake, expandIntake, removeIntakeBrief, setIntakeBrief, showIntake, showIntakeBrief, writeBoardDecision } from '../tools/lib/intake.mjs';
import { BRIEF_GATE, BRIEF_ITEMS, BRIEF_REQUIRED_IDS, BRIEF_STEPS, briefIntakes, briefPagePlan, briefState, briefStatus, briefVersion, hasBriefLedger, intakesBeforeBrief, readBriefAgreement, unrestatedUnknowns } from '../tools/lib/intake-brief.mjs';
import { createApproval, decisionPagePath, PAGE_GATES } from '../tools/lib/approval.mjs';
import { buildDecisionPage, writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { answerGate, BUTTON_GATES, decisionPageData, gateActions } from '../tools/lib/project-board-gates.mjs';
import { AUTONOMOUS_ENV_KEYS, transcriptScanCount } from '../tools/lib/human-route.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { checkRequirementSet } from '../tools/lib/requirements-views.mjs';
import { validateSchema } from '../tools/lib/schema.mjs';
import { parseFrontmatter } from '../tools/lib/shared.mjs';
import { agreeBriefAsHuman, answerAsHuman, appendHumanTurn, approveAsHuman, BRIEF_ANSWERS, BRIEF_SHOWN_AT, briefChecks, createBriefIntake, createThroughBrief, fillRequirementTemplate, recordBriefOutline, setBriefAsHuman } from './helpers/intake-human.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';
import { addDecision, decisionStopReason, pendingCandidates, skipDecision } from '../tools/lib/decision-ledger.mjs';
import { setupHumanConversation, transcriptLines, writeConversationPointer, writeTranscript } from './helpers/human-route-fixture.mjs';

const SET = 'docs/product/requirements';
const TITLE = '地域別の売り上げ分析';
const SUMMARY = '営業責任者が地域別売上の異常を見つける分析アプリを作って';
const REQUEST = { title: TITLE, summary: SUMMARY, workload: ['api'], tier: '2' };
const DESIGN_DIRECTORIES = ['docs/product/architecture', 'docs/product/functions', 'docs/product/ui', 'docs/product/interfaces', 'docs/product/tests', 'docs/product/data', 'docs/product/environments', 'docs/product/runbooks', 'work/plans'];
const temporaryBase = await realpath(tmpdir());
// 必須の 3 項目だけを人の言葉で記録し、既定の整理（outline）を置いた時の、骨子の 1 枚の項目（ひとこと・使われ方・範囲・目的の受け取り）。
const SHEET_IDS = ['S-01', 'B-02', 'B-03', 'B-01'];
// 頁の項目は、上の確かめる項目と、「誰に確かめるか」の 4 つ（選ぶ項目。会話の言葉の道では省ける）。
const SHEET_PAGE_IDS = [...SHEET_IDS, 'W-01', 'W-02', 'W-03', 'W-04'];
const ALL_OK = SHEET_IDS.map(id => `${id}=ok`);
const approvalSchema = JSON.parse(await readFile(new URL('../harness/schemas/approval.schema.json', import.meta.url), 'utf8'));

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-intake-brief-'));
  // 人の会話から CLI を打つ時の環境（駆動役・ループの環境変数を外す。試験の後に戻す）。
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-intake-brief-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: TITLE }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
// 入れた CLI を持つ案件（CLI の入口の試験）。
async function installedProject(t) {
  const root = await project(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !AUTONOMOUS_ENV_KEYS.includes(key)));
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env });
  return { root, run };
}
const manifestOf = async (root, id) => JSON.parse(await readFile(join(root, 'docs/product/intake', id, 'intake.json'), 'utf8'));
const filesIn = async (root, directory) => readdir(join(root, directory), { recursive: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
async function assertNoDocuments(root, label) {
  assert.deepEqual(await filesIn(root, SET), [], `${label}: docs/product/requirements/ に何も作らない`);
  for (const directory of DESIGN_DIRECTORIES) assert.deepEqual(await filesIn(root, directory), [], `${label}: ${directory} に何も作らない`);
}
const lastLog = t => JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
// 必須の 3 項目を人の言葉で記録し、整理した骨子（outline。既定の整理）を置く（骨子の 1 枚は、整理した骨子が無いと作らない）。
async function setRequired(root, id) {
  for (const item of BRIEF_REQUIRED_IDS) await setBriefAsHuman(root, { id, item, answer: BRIEF_ANSWERS[item] });
  await recordBriefOutline(root, { id });
}
const receiptPath = (root, manifest) => join(root, 'work/approvals', manifest.sessionId, 'brief.json');

// ---- AC-01 ----

test('AC-01: CLI の intake create（--tier 2 と --tier を省いた段 2）は依頼の記録と作業記録だけを作り、要件と設計の文書の置き場に何も作らず、骨子の台帳（空）と次の手を出す', async t => {
  for (const tierArgs of [['--tier', '2'], [], ['--tier', '3']]) {
    const { root, run } = await installedProject(t);
    const created = run('intake', 'create', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api', ...tierArgs);
    assert.equal(created.status, 0, created.stderr);
    const output = JSON.parse(created.stdout);
    await assertNoDocuments(root, `intake create ${tierArgs.join(' ') || '（--tier なし）'}`);
    assert.deepEqual(output.created, []);
    assert.equal(output.stage, 'brief');
    assert.ok(output.next.includes('依頼の言い直しと最初の問いを会話に出して止まる'), output.next);
    // 依頼の記録は人の答えの後に作る（最初の応答の型）ので、もう答えをもらった時に問いを繰り返さない事も言う。
    assert.ok(output.next.includes('この会話でもう出して人が答えた後なら、問いを繰り返さず、答えの記録へ進む → 要件の文書はまだ書かない'), output.next);
    assert.ok(output.next.includes('要件の文書はまだ書かない'), output.next);
    assert.deepEqual(output.briefItems.map(item => item.id), BRIEF_ITEMS.map(item => item.id), '出力の項目の一覧は道具の定数と同じ');
    const manifest = JSON.parse(await readFile(join(root, output.intake), 'utf8'));
    assert.deepEqual(manifest.brief.items, {}, '骨子の台帳は空');
    assert.equal(manifest.tier, tierArgs[1] === '3' ? 3 : 2);
    assert.equal(manifest.summary, SUMMARY, '依頼の原文を持つ');
    assert.deepEqual(Object.keys(manifest.artifacts), ['sessionPath'], '文書のパスを持たない');
    assert.ok(hasBriefLedger(manifest));
    const session = parseFrontmatter(await readFile(join(root, output.session), 'utf8'));
    assert.equal(session.status, 'active');
    assert.equal(session.requirement, 'unassigned');
    assert.equal(session.gate, 'product-intent');
    assert.equal(session.gate_status, 'pending');
    assert.match(await readFile(join(root, output.session), 'utf8'), /骨子の合意（brief）待ち/);
  }
});

test('AC-01: --tier 1 と形 2 の案件の intake create は今までどおり要件定義を作り、骨子の台帳を持たない。内部の createIntake の既定（段 2・3）も今までどおり正本の組を作る', async t => {
  const tierOne = await installedProject(t);
  const one = tierOne.run('intake', 'create', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api', '--tier', '1');
  assert.equal(one.status, 0, one.stderr);
  const oneOutput = JSON.parse(one.stdout);
  assert.match(oneOutput.requirementPath, /-要件定義\.md$/);
  assert.ok(existsSync(join(tierOne.root, oneOutput.requirementPath)));
  const oneManifest = JSON.parse(await readFile(join(tierOne.root, oneOutput.intake), 'utf8'));
  assert.equal(hasBriefLedger(oneManifest), false);
  assert.equal(oneManifest.tier, undefined);

  // 形 2 の案件（形 2 の要件定義がある）: --tier を省くと形 2 のまま。
  const form2 = await installedProject(t);
  await mkdir(join(form2.root, SET), { recursive: true });
  await writeFile(join(form2.root, SET, '既存の機能-要件定義.md'), '---\nstatus: accepted\n---\n# 既存の機能\n\n## 受入条件\n\n- AC-01: 一覧が出る\n');
  const two = form2.run('intake', 'create', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api');
  assert.equal(two.status, 0, two.stderr);
  const twoOutput = JSON.parse(two.stdout);
  assert.match(twoOutput.requirementPath, /-要件定義\.md$/);
  assert.equal(hasBriefLedger(JSON.parse(await readFile(join(form2.root, twoOutput.intake), 'utf8'))), false);

  // 内部の関数の既定は変えない（段 2・3 を渡すと、すぐに正本の組を作る）。
  const root = await project(t);
  const manifest = await createIntake(root, REQUEST);
  assert.equal(hasBriefLedger(manifest), false);
  assert.ok(existsSync(join(root, SET, '00-目的と範囲.md')));
  assert.ok(existsSync(join(root, manifest.artifacts.requirementPath)));
  assert.deepEqual((await briefState(root, manifest)), { applicable: false, expanded: false, status: null, agreement: null, canWriteDocuments: true, next: null }, '前の依頼には何も当てない');
});

// ---- AC-02 ----

test('AC-02: 項目の一覧は道具の定数 1 つ（7 項目。目的・使う人と場面・範囲が必須）で、台帳の状態・頁・CLI の出力が同じ一覧を使う', async t => {
  assert.deepEqual(BRIEF_ITEMS.map(item => item.label), ['目的', '使う人と場面', '範囲', 'データ', '成功の姿', '言葉の意味', '仮定と未決']);
  assert.deepEqual(BRIEF_ITEMS.filter(item => item.required).map(item => item.label), ['目的', '使う人と場面', '範囲']);
  assert.deepEqual([...BRIEF_REQUIRED_IDS], ['B-01', 'B-02', 'B-03']);
  assert.ok(Object.isFrozen(BRIEF_ITEMS));
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const ids = BRIEF_ITEMS.map(item => item.id);
  assert.deepEqual(briefStatus(created).items.map(item => item.id), ids, '台帳の状態');
  assert.deepEqual((await showIntakeBrief(root, { id: created.id })).items.map(item => item.id), ids, 'intake brief show');
  await setRequired(root, created.id);
  // 骨子の 1 枚の項目は、ひとこと（S-01）と、台帳の項目のうち整理した文のある物（使われ方・範囲・根拠のある項目の受け取り）。台帳の項目の ID は同じ一覧の物。
  const pageIds = (await buildDecisionPage(root, { session: created.sessionId, gate: BRIEF_GATE })).items.map(item => item.id);
  assert.deepEqual(pageIds, SHEET_PAGE_IDS, '骨子の 1 枚の項目');
  assert.ok(pageIds.filter(id => id.startsWith('B-')).every(id => ids.includes(id)), '頁の B の項目は台帳の項目の一覧の物');
  assert.ok(PAGE_GATES.includes(BRIEF_GATE) && !BUTTON_GATES.includes(BRIEF_GATE));
});

test('AC-02: intake brief set --via chat は、引用が会話の記録に無ければ断り台帳を変えない。会話の記録にあれば人の言葉として記録する', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const before = await readFile(join(root, 'docs/product/intake', created.id, 'intake.json'), 'utf8');
  await appendHumanTurn(root, { quote: '週に 1 回、会議の前に見ます。' });
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: '売上の異常に気づく', via: 'chat', quote: '売上の異常に早く気づきたいです。' }),
    /intake brief set --via chat を記録できません: 原文が今の会話の人の発言に見つかりません/);
  // 引用は合うが、答えが人の発言にも AI が見せた案にも無い時も断る（intake answer と同じ照合）。
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: '売上の異常に気づく', via: 'chat', quote: '週に 1 回、会議の前に見ます。' }), /intake brief set --via chat を記録できません/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: '売上の異常に気づく', via: 'chat' }), /--quote が要ります/);
  assert.equal(await readFile(join(root, 'docs/product/intake', created.id, 'intake.json'), 'utf8'), before, '断った時は台帳が変わらない');

  await setIntakeBrief(root, { id: created.id, item: '使う人と場面', answer: '週に 1 回、会議の前に見ます', via: 'chat', quote: '週に 1 回、会議の前に見ます。' });
  const output = lastLog(t);
  assert.equal(output.item, 'B-02');
  assert.equal(output.provenance, 'human');
  const row = (await manifestOf(root, created.id)).brief.items['B-02'][0];
  assert.equal(row.via, 'chat');
  assert.equal(row.quote, '週に 1 回、会議の前に見ます。');
  assert.equal(row.answerSource, 'human');
  assert.match(row.humanEntryId, /\S/);
  assert.match(row.transcriptSha256, /^[a-f0-9]{64}$/);

  // AI が項目の ID の行で見せた案への人の了承も、intake answer と同じ照合で通る（出どころに「AI が見せた案への了承」と出る）。
  await appendHumanTurn(root, { shown: 'B-03 の案: 今回は見るだけにする', quote: 'はい、その案でお願いします。' });
  await setIntakeBrief(root, { id: created.id, item: 'B-03', answer: '今回は見るだけにする', via: 'chat', quote: 'はい、その案でお願いします。' });
  const shown = await showIntakeBrief(root, { id: created.id });
  assert.equal((await manifestOf(root, created.id)).brief.items['B-03'][0].answerSource, 'assistant');
  assert.match(shown.items.find(item => item.id === 'B-03').rows[0].source, /あなたの言葉「はい、その案でお願いします。」（AI が見せた案への了承）/);

  // 駆動役・ループの中では人の言葉を記録できない（今の照合のまま）。
  process.env.HARNESS_LOOP_ID = 'loop-1';
  try { await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: '週に 1 回、会議の前に見ます', via: 'chat', quote: '週に 1 回、会議の前に見ます。' }), /駆動役・自律ループの中では/); }
  finally { delete process.env.HARNESS_LOOP_ID; }
});

test('AC-02: --via agent --source は資料の出どころ、--via agent だけは AI の補いで、どちらも人の言葉として数えない。intake brief show が項目ごとの内容・出どころと出どころの無い項目を出す', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await mkdir(join(root, 'docs/product/intake/資料'), { recursive: true });
  await writeFile(join(root, 'docs/product/intake/資料/営業の課題.md'), '# 営業の課題\n\n地域別の売上の落ち込みに気づくのが遅い。\n');
  await setIntakeBrief(root, { id: created.id, item: '目的', answer: '地域別の売上の落ち込みに早く気づく', via: 'agent', source: 'docs/product/intake/資料/営業の課題.md' });
  assert.equal(lastLog(t).provenance, 'source');
  await setIntakeBrief(root, { id: created.id, item: '範囲', answer: '見るだけにする', via: 'agent' });
  assert.equal(lastLog(t).provenance, 'agent');
  await setIntakeBrief(root, { id: created.id, item: 'データ', answer: '分からない', via: 'agent', ask: '情報システムの担当' });
  await setIntakeBrief(root, { id: created.id, item: '言葉の意味', key: '地域', answer: '都道府県', via: 'agent' });
  await setIntakeBrief(root, { id: created.id, item: '言葉の意味', key: '異常', answer: '未定', via: 'agent' });
  await setIntakeBrief(root, { id: created.id, item: '言葉の意味', key: '地域', answer: '支社の区切り', via: 'agent' });
  const shown = await showIntakeBrief(root, { id: created.id });
  const item = id => shown.items.find(entry => entry.id === id);
  assert.equal(item('B-01').provenance, 'source');
  assert.equal(item('B-01').rows[0].source, '資料 docs/product/intake/資料/営業の課題.md');
  assert.equal(item('B-03').provenance, 'agent');
  assert.match(item('B-03').rows[0].source, /^AI の補い/);
  assert.equal(item('B-02').provenance, 'none');
  assert.deepEqual(item('B-04').rows[0], { answer: '分からない', unknown: true, ask: '情報システムの担当', provenance: 'agent', source: item('B-04').rows[0].source });
  assert.deepEqual(item('B-06').rows.map(row => [row.key, row.answer]), [['異常', '未定'], ['地域', '支社の区切り']], '同じ --key の行は置き換え、別の --key は行を足す');
  // 出どころの無い項目: 人の言葉も資料も無い項目（AI の補いだけ・行なし）。資料のある目的は入らない。
  assert.deepEqual(shown.withoutProvenance.map(entry => entry.id), ['B-02', 'B-03', 'B-04', 'B-05', 'B-06', 'B-07']);
  assert.deepEqual(shown.askNext.map(entry => entry.label), ['使う人と場面', '範囲'], '人に聞く必須の項目');
  assert.equal(shown.agreement.state, 'none');
  assert.ok(shown.next.includes(BRIEF_STEPS.ask) && shown.next.includes('B-02 使う人と場面'), shown.next);
  assert.deepEqual(shown.unknowns.map(entry => [entry.item, entry.key ?? null]), [['B-04', null], ['B-05', null], ['B-06', '異常']], '未決にする物: 分からないの行と、行の無いデータ・成功の姿');
  // intake show も台帳（manifest.brief）と、出どころの無い項目・合意の状態・次の手を出す。
  await showIntake(root, { id: created.id });
  const whole = lastLog(t);
  assert.equal(whole.brief.items['B-01'][0].source, 'docs/product/intake/資料/営業の課題.md');
  assert.deepEqual(whole.briefWork.withoutProvenance, shown.withoutProvenance);
  assert.equal(whole.briefWork.stage, 'brief');
  assert.equal(whole.briefWork.next, shown.next);
  // 人の名を付けた agent・agent の --quote・予約の経路・知らない項目・形の違う引数は断る。
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: 'x', via: 'agent', actor: '営業部長' }), /人の名（営業部長）は付けられません/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: 'x', via: 'agent', quote: '人の言葉' }), /--quote は --via chat の時だけ/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: 'x', via: 'board' }), /--via board は intake brief set では使えません/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: 'x' }), /経路 --via（chat か agent）が要ります/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '機能の一覧', answer: 'x', via: 'agent' }), /--item は骨子の項目の ID か名前です/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '言葉の意味', answer: 'x', via: 'agent' }), /--key "<語・題>" で行を指定してください/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', key: '地域', answer: 'x', via: 'agent' }), /--key は指定できません/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: '決まっている', via: 'agent', ask: '部長' }), /--ask（聞く相手）は、答えが「分からない」/);
  await assert.rejects(setIntakeBrief(root, { id: created.id, item: '目的', answer: 'x', via: 'agent', source: 'docs/無い資料.md' }), /資料（--source）が見つかりません/);
  // 行を消す。
  await removeIntakeBrief(root, { id: created.id, item: '言葉の意味', key: '異常' });
  assert.deepEqual((await manifestOf(root, created.id)).brief.items['B-06'].map(row => row.key), ['地域']);
  await assert.rejects(removeIntakeBrief(root, { id: created.id, item: '成功の姿' }), /消す行がありません/);
});

test('AC-02: 骨子の台帳の無い前の依頼では intake brief set・show・intake expand を断る', async t => {
  const root = await project(t);
  const manifest = await createIntake(root, REQUEST);
  for (const call of [() => setIntakeBrief(root, { id: manifest.id, item: '目的', answer: 'x', via: 'agent' }), () => showIntakeBrief(root, { id: manifest.id }), () => expandIntake(root, { id: manifest.id })]) {
    await assert.rejects(call(), /骨子の段を通る依頼.*だけで使います/);
  }
});

// ---- AC-03 ----

test('AC-03: 目的・使う人と場面・範囲のどれかに人の言葉も資料の出どころも無い時、approval page --gate brief は頁を作らずに断り、聞く項目を出す', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  await assert.rejects(writeDecisionPage(root, options), /骨子の合意の頁を作れません: 目的・使う人と場面・範囲 に、人の言葉（--via chat）も資料の出どころ（--via agent --source）もありません。\n人に聞く項目: B-01 目的（[^）]+）、B-02 使う人と場面（[^）]+）、B-03 範囲（[^）]+）\n次の手: 出どころの無い項目を会話で人に聞いて止まる/);
  // AI の補いだけでは進めない。「分からない」の人の言葉も、必須の項目では出どころに数えない。
  await setBriefAsHuman(root, { id: created.id, item: '目的', answer: BRIEF_ANSWERS['B-01'] });
  await setBriefAsHuman(root, { id: created.id, item: '使う人と場面', answer: '分からない' });
  await setIntakeBrief(root, { id: created.id, item: '範囲', answer: '見るだけにする', via: 'agent' });
  await assert.rejects(writeDecisionPage(root, options), error => {
    assert.match(error.message, /骨子の合意の頁を作れません: 使う人と場面・範囲 に/);
    assert.doesNotMatch(error.message, /B-01/);
    return true;
  });
  assert.deepEqual(await filesIn(root, 'work/evidence/decision-pages'), [], '頁も見せる物の指定も書かない');
  // CLI の入口でも同じ（終了コード 1）。
  const cli = await installedProject(t);
  const made = JSON.parse(cli.run('intake', 'create', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api').stdout);
  const session = made.session.replace(/^work\/sessions\//, '').replace(/\.md$/, '');
  const page = cli.run('approval', 'page', '--session', session, '--gate', 'brief', '--write');
  assert.equal(page.status, 1);
  assert.match(page.stderr, /骨子の合意の頁を作れません/);
  assert.match(page.stderr, /人に聞く項目: B-01 目的/);
  await assertNoDocuments(cli.root, '頁を断った後');
});

test('AC-03: データ・成功の姿・言葉の意味が「分からない」の時は、必須の 3 項目に出どころがあれば頁ができる（資料の出どころでもよい）', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await writeFile(join(root, 'docs/product/intake/営業の資料.md'), '# 資料\n\n営業責任者 3 人が毎週使う。\n');
  await setBriefAsHuman(root, { id: created.id, item: '目的', answer: BRIEF_ANSWERS['B-01'] });
  await setIntakeBrief(root, { id: created.id, item: '使う人と場面', answer: '営業責任者 3 人が毎週使う', via: 'agent', source: 'docs/product/intake/営業の資料.md' });
  await setBriefAsHuman(root, { id: created.id, item: '範囲', answer: BRIEF_ANSWERS['B-03'] });
  await setBriefAsHuman(root, { id: created.id, item: 'データ', answer: '分からない', ask: '情報システムの担当' });
  await setBriefAsHuman(root, { id: created.id, item: '成功の姿', answer: '分からない' });
  await setBriefAsHuman(root, { id: created.id, item: '言葉の意味', key: '異常', answer: '分からない' });
  await recordBriefOutline(root, created);
  const written = await writeDecisionPage(root, { session: created.sessionId, gate: BRIEF_GATE });
  // 「分からない」の項目は答える項目にせず、「まだ決まっていないこと」に出す（聞く相手つき）。出る文は、整理した骨子の open が言い直した文
  // （道具の行の文「…（あなたの答え: 分からない）」は、言い直しが要る行として intake brief outline --show に出て、頁には出ない）。
  assert.deepEqual(written.page.items.map(item => item.id), SHEET_PAGE_IDS);
  assert.deepEqual(written.page.brief.sheet.open.map(entry => [entry.text, entry.ask]), [['データの場所と持ち主がまだ決まっていない', '情報システムの担当'], ['成功の姿がまだ決まっていない', null], ['「異常」の意味がまだ決まっていない', null]]);
  assert.deepEqual(unrestatedUnknowns({ ...(await manifestOf(root, created.id)).brief.outline, open: [] }, briefStatus(await manifestOf(root, created.id))).map(entry => [entry.toolText, entry.ask]),
    [['データの場所と持ち主（あなたの答え: 分からない）', '情報システムの担当'], ['成功の姿（あなたの答え: 分からない）', null], ['「異常」の意味（あなたの答え: 分からない）', null]], '道具の行の文（言い直す前）');
  assert.equal(written.path, decisionPagePath(created.sessionId, BRIEF_GATE, briefVersion(await manifestOf(root, created.id))), '頁の版は台帳と整理した骨子の中身の hash');
  assert.ok(existsSync(join(root, written.path)) && existsSync(join(root, written.specPath)));
});

// ---- AC-04 ----

test('AC-04: 骨子の 1 枚は道具が台帳と整理した骨子から作り、AI の整理と根拠（あなたの言葉・資料）を分け、AI の補いは仮定の節に出し、「誰が → いつ → 何を見て → 何を決める」の図を持つ', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await setRequired(root, created.id);
  await writeFile(join(root, 'docs/product/intake/データの資料.md'), '# データ\n\n売上は販売管理の表にある。\n');
  await setIntakeBrief(root, { id: created.id, item: 'データ', answer: '売上は販売管理の表にある', via: 'agent', source: 'docs/product/intake/データの資料.md' });
  await setIntakeBrief(root, { id: created.id, item: '仮定と未決', key: '比べる期間', answer: '前の年の同じ月と比べる <b>仮</b>', via: 'agent' });
  await recordBriefOutline(root, created);
  const written = await writeDecisionPage(root, { session: created.sessionId, gate: BRIEF_GATE });
  const html = await readFile(join(root, written.path), 'utf8');
  // script は道具の決まった 1 つだけ（CSP にその sha256 を書く）。外のリソースは無い。
  assert.equal((html.match(/<script/gi) ?? []).length, 1, 'script は決まった 1 つだけ');
  assert.match(html, /default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-[A-Za-z0-9+/]+=*'/);
  assert.doesNotMatch(html, /unsafe-eval|script-src[^;"]*'unsafe-inline'|https?:\/\//, 'inline の script を一般に通さない・外への参照が無い');
  // AI の整理（主）と根拠（小さく引用）を分ける。
  assert.ok(html.includes(`<td>目的の整理: ${BRIEF_ANSWERS['B-01']}</td>`), 'AI の受け取り（整理した文）の欄');
  assert.match(html, /<div class="src h">「営業責任者が地域別の売上の落ち込みに早く気づいて手を打てるようにする（骨子の答え \d+）」<\/div>/, '根拠（あなたの言葉）の欄');
  assert.ok(html.includes('<div class="src s">資料 docs/product/intake/データの資料.md（売上は販売管理の表にある）</div>'), '根拠（資料）の欄とパス');
  // AI の補いの行は、根拠の欄でなく「AI が置いた仮定」の節に出る（文は escape する）。
  assert.ok(html.includes('<span class="tag ai">AI の仮定</span>仮定と未決「比べる期間」: 前の年の同じ月と比べる &lt;b&gt;仮&lt;/b&gt;'), 'AI の補いは仮定の節（文は escape する）');
  assert.doesNotMatch(html, /<b>仮<\/b>/);
  assert.match(html, /<h2>使われ方<\/h2>\n<div class="flow"><div><b>誰が<\/b><br>[^<]+<\/div><span class="arrow">→<\/span><div><b>いつ<\/b><br>[^<]+<\/div><span class="arrow">→<\/span><div><b>何を見て<\/b><br>[^<]+<\/div><span class="arrow">→<\/span><div><b>何を決める<\/b><br>[^<]+<\/div><\/div>/);
  assert.ok(html.includes(SUMMARY), '依頼の原文');
  assert.ok(html.includes(written.page.version));
  // 会話に ○× を書かせる注意書き（前の読むだけの頁の文）は出さない。答えは頁の中で選ぶ。
  assert.doesNotMatch(html, /この頁は読むだけの控えです|答えは会話で伝えてください|rollback|deploy-version/);
  assert.ok(html.includes('全部選んだら、一番下の「答えをまとめる」を押します。'));
  // board の頁のデータも同じ項目（項目の事実に、AI の整理と根拠）。
  const page = written.page;
  assert.deepEqual(page.items.map(item => item.id), ['S-01', 'B-02', 'B-03', 'B-01', 'B-04', 'A-01', 'W-01', 'W-02', 'W-03', 'W-04']);
  assert.deepEqual(page.items.find(item => item.id === 'A-01').facts, ['なぜ置いたか: 置いた理由の記録なし（骨子の台帳に AI の補いとして記録された行）']);
  assert.match(page.items.find(item => item.id === 'A-01').label, /^AI が置いた仮定（あなたは言っていません）: 仮定と未決「比べる期間」: 前の年の同じ月と比べる <b>仮<\/b>$/);
  assert.deepEqual(page.items.find(item => item.id === 'B-04').facts, ['AI の受け取り: データの整理: 売上は販売管理の表にある', '根拠（資料）: 資料 docs/product/intake/データの資料.md（売上は販売管理の表にある）']);
  assert.match(page.note, /「AI の整理」「AI の受け取り」は AI の文で、「根拠」があなたの言葉と資料です。/);
  assert.deepEqual(page.files, []);
  await assert.rejects(buildDecisionPage(root, { session: created.sessionId, gate: BRIEF_GATE, artifact: ['docs/product/intake/データの資料.md'] }), /--artifact・--ui-contract は指定できません/);
});

test('AC-04: 会話の控えの道（approval create --gate brief --via chat）は、× か ？ の項目・抜けた項目・頁を見る前の言葉では合意にならず、全部 ○ の時に見せた版を固定して記録する', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await setRequired(root, created.id);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  const quote = 'この骨子で進めてください。';
  // 頁を作っていない版は記録しない。
  await appendHumanTurn(root, { quote });
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check: ALL_OK }), /今の版の控えの頁がありません/);
  const written = await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote });
  for (const [check, pattern] of [
    [ALL_OK.map(value => (value === 'B-02=ok' ? 'B-02=ng' : value)), /確かめた（ok）でない項目 B-02=ng/],
    [ALL_OK.map(value => (value === 'B-03=ok' ? 'B-03=unknown' : value)), /確かめた（ok）でない項目 B-03=unknown/],
    [ALL_OK.slice(0, 3), /答えの無い項目 B-01/],
    [[...ALL_OK, 'B-08=ok'], /頁に無い項目 B-08/],
  ]) {
    await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check }), pattern);
    assert.equal(existsSync(receiptPath(root, created)), false, '断った時は受領証を書かない');
  }
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote: '言っていない言葉です。', check: ALL_OK }), /合意の言葉を照合できません/);
  await assert.rejects(createApproval(root, { ...options, via: 'agent', check: ALL_OK }), /--via agent はありません/);
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check: ALL_OK, artifact: ['x.md'] }), /骨子の合意では --artifact を指定できません/);
  const sessionBefore = await readFile(join(root, 'work/sessions', `${created.sessionId}.md`), 'utf8');
  const receipt = await createApproval(root, { ...options, via: 'chat', quote, check: ALL_OK });
  assert.equal(receipt.gate, 'brief');
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.intakeId, created.id);
  assert.equal(receipt.briefVersion, written.page.version);
  assert.equal(receipt.pageVersion, written.page.version);
  assert.equal(receipt.route.via, 'chat');
  assert.equal(receipt.route.quote, quote);
  assert.deepEqual(receipt.checks, SHEET_IDS.map(id => ({ id, answer: 'ok' })));
  assert.deepEqual(receipt.brief.map(item => item.id), BRIEF_ITEMS.map(item => item.id), '合意した骨子の根拠の行（台帳）を受領証に残す');
  assert.equal(receipt.briefSheet.headline, written.page.brief.sheet.headline, '人が確かめた整理の文を受領証に残す');
  assert.deepEqual(receipt.briefSheet.received, [{ id: 'B-01', text: `目的の整理: ${BRIEF_ANSWERS['B-01']}` }]);
  assert.match(receipt.evidence, /^work\/evidence\/approvals\//);
  assert.deepEqual(JSON.parse(await readFile(receiptPath(root, created), 'utf8')), receipt);
  assert.deepEqual(validateSchema(approvalSchema, receipt), [], '受領証は承認の schema に合う（harness check が通る）');
  assert.equal(await readFile(join(root, 'work/sessions', `${created.sessionId}.md`), 'utf8'), sessionBefore, '作業記録の関門の欄は変えない');
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  // 同じ発言で 2 度合意しない。
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check: ALL_OK }), /同じ発言で 2 度承認しません/);
  // 案件の設定（humanGates）に brief が無くても働く（既にある案件の設定のまま）。
  assert.equal(JSON.parse(await readFile(join(root, 'harness.config.json'), 'utf8')).humanGates.includes('brief'), false);
});

test('AC-04: 合意の後に台帳を変えると合意は古くなり、見せ直した頁への合意で取り直す。頁を見せた後に台帳が変わった合意は断る', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await setRequired(root, created.id);
  await agreeBriefAsHuman(root, created);
  const agreed = await readBriefAgreement(root, await manifestOf(root, created.id));
  assert.equal(agreed.state, 'valid');
  await setIntakeBrief(root, { id: created.id, item: '仮定と未決', key: '比べる期間', answer: '前の年の同じ月と比べる', via: 'agent' });
  assert.equal(lastLog(t).agreement.state, 'stale', 'intake brief set の出力に合意の古さ');
  const stale = await readBriefAgreement(root, await manifestOf(root, created.id));
  assert.equal(stale.state, 'stale');
  assert.equal(stale.agreedVersion, agreed.version);
  assert.notEqual(stale.version, agreed.version);
  assert.equal((await briefState(root, await manifestOf(root, created.id))).canWriteDocuments, false);
  assert.deepEqual((await intakesBeforeBrief(root)).map(entry => entry.id), [created.id]);
  // 古い頁を見た言葉では記録しない（見た後に変わった）。
  const quote = '直した骨子で合意します。';
  await appendHumanTurn(root, { quote });
  await assert.rejects(createApproval(root, { session: created.sessionId, gate: BRIEF_GATE, via: 'chat', quote, check: ALL_OK }), /見た後に変わった/);
  // 同じ中身に戻すと、合意した版と同じになる（版は中身と出どころだけで決まる）。
  await removeIntakeBrief(root, { id: created.id, item: '仮定と未決', key: '比べる期間' });
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  // 変えた台帳で頁を見せ直し、合意を取り直す。
  await setIntakeBrief(root, { id: created.id, item: '仮定と未決', key: '比べる期間', answer: '前の年の同じ月と比べる', via: 'agent' });
  await agreeBriefAsHuman(root, created);
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  assert.deepEqual(await intakesBeforeBrief(root), []);
  // 受領証を手で書き換えた形（別の依頼・別の関門）は合意に数えない。
  const path = receiptPath(root, created);
  const receipt = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...receipt, intakeId: '別の依頼' }));
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'broken');
  await writeFile(path, JSON.stringify({ ...receipt, route: { via: 'agent' } }));
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'broken');
});

test('AC-04: board の道。AI が打つ approval create --via board（受領なし・作り物の受領）は今までどおり断られ、board が書いた使い捨ての受領（全部 ○）でだけ記録できる', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await setRequired(root, created.id);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  await writeFile(join(root, 'work/evidence/board-brief.md'), 'board の骨子の 1 枚で人が全項目を確かめて合意した（合成）。\n');
  const evidence = 'work/evidence/board-brief.md';
  await assert.rejects(createApproval(root, { ...options, via: 'board', evidence }), /--via board は board のボタンの押下だけが使う経路で、board の受領（--board-receipt）がありません/);
  await assert.rejects(createApproval(root, { ...options, via: 'board', board_receipt: 'a'.repeat(32), evidence }), /board の受領を使えません: 受領が見つからないか読めません/);
  await assert.rejects(createApproval(root, { ...options, via: 'board', board_receipt: 'a'.repeat(32), evidence, check: ALL_OK }), /--check は会話の道（--via chat）だけが使います/);
  const page = await buildDecisionPage(root, options);
  // 誰に確かめるかの 4 つ（選ぶ項目）は、1 番（依頼した人）。
  const ok = page.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' }));
  // ほかの関門・ほかの作業記録の受領、× のある受領、古い版の受領は使えない。
  const other = await writeBoardDecision(root, { gate: 'ui-mock', session: created.sessionId, pageVersion: page.version, checks: ok });
  await assert.rejects(createApproval(root, { ...options, via: 'board', board_receipt: other, evidence }), /受領がこの作業記録（.*）の関門（brief）の物ではありません/);
  const withNg = await writeBoardDecision(root, { gate: BRIEF_GATE, session: created.sessionId, pageVersion: page.version, checks: ok.map(check => (check.id === 'B-03' ? { ...check, answer: 'ng' } : check)) });
  await assert.rejects(createApproval(root, { ...options, via: 'board', board_receipt: withNg, evidence }), /board の受領の答えが頁の項目と合いません: 確かめた（ok）でない項目 B-03=ng/);
  const oldVersion = await writeBoardDecision(root, { gate: BRIEF_GATE, session: created.sessionId, pageVersion: '0'.repeat(64), checks: ok });
  await assert.rejects(createApproval(root, { ...options, via: 'board', board_receipt: oldVersion, evidence }), /見た後に変わった/);
  assert.equal(existsSync(receiptPath(root, created)), false);
  const pressed = await writeBoardDecision(root, { gate: BRIEF_GATE, session: created.sessionId, pageVersion: page.version, checks: ok });
  const receipt = await createApproval(root, { ...options, via: 'board', board_receipt: pressed, evidence, actor: '営業部長' });
  assert.equal(receipt.route.via, 'board');
  assert.deepEqual(validateSchema(approvalSchema, receipt), [], '受領証は承認の schema に合う');
  assert.equal(receipt.actor, '営業部長');
  assert.equal(receipt.briefVersion, page.version);
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  // 同じ受領で 2 度目は通らない。
  await assert.rejects(createApproval(root, { ...options, via: 'board', board_receipt: pressed, evidence }), /board の受領を使えません/);
});

test('AC-04: board の画面の道。骨子の段を通る依頼の作業記録に「確かめて答える: 骨子の合意」が出て、× があれば承認できず、全部 ○ の承認で受領証ができる', async t => {
  const { root } = await installedProject(t);
  const created = await createBriefIntake(root, REQUEST);
  // 必須の項目に出どころが無い間は、ボタンは理由と次の手を出して開けない。
  const blocked = (await gateActions(root, created.sessionId)).buttons.find(button => button.gate === BRIEF_GATE);
  assert.equal(blocked.available, false);
  assert.match(blocked.reason, /骨子の合意の頁を作れません/);
  await setRequired(root, created.id);
  const actions = await gateActions(root, created.sessionId);
  assert.deepEqual(actions.buttons.map(button => button.gate), [BRIEF_GATE, ...BUTTON_GATES]);
  const button = actions.buttons[0];
  assert.equal(button.label, '骨子の合意');
  assert.equal(button.available, true);
  const data = await decisionPageData(root, created.sessionId, BRIEF_GATE);
  assert.equal(data.ok, true);
  assert.equal(data.version, button.version);
  assert.deepEqual(data.items.map(item => item.id), SHEET_PAGE_IDS);
  const checks = data.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' }));
  const refused = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks: checks.map(check => (check.id === 'B-01' ? { ...check, answer: 'unknown' } : check)), decision: 'approve' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /○ でない項目があります: B-01/);
  const approved = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks, decision: 'approve' });
  assert.equal(approved.ok, true, approved.error);
  assert.equal(approved.receiptPath, `work/approvals/${created.sessionId}/brief.json`);
  const receipt = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
  assert.equal(receipt.route.via, 'board');
  assert.equal(receipt.briefVersion, data.version);
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  // 骨子の台帳の無い依頼の作業記録には、骨子の合意の欄を出さない。
  const plain = await project(t);
  const old = await createIntake(plain, REQUEST);
  assert.deepEqual((await gateActions(plain, old.sessionId)).buttons.map(item => item.gate), [...BUTTON_GATES]);
  assert.equal((await decisionPageData(plain, old.sessionId, BRIEF_GATE)).ok, false);
});

// ---- AC-05 ----

test('AC-05: intake expand は、骨子の合意が無い・古い時に断って次の手を出し、何も作らない', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await assert.rejects(expandIntake(root, { id: created.id }), /intake expand を実行できません: 骨子の合意がありません。要件の文書は作っていません。\n次の手: 出どころの無い項目を会話で人に聞いて止まる/);
  await setRequired(root, created.id);
  await assert.rejects(expandIntake(root, { id: created.id }), new RegExp(`次の手: approval page --session ${created.sessionId} --gate brief --write で骨子の 1 枚を作り`));
  await agreeBriefAsHuman(root, created);
  await setIntakeBrief(root, { id: created.id, item: '成功の姿', answer: '会議の前に 5 分で分かる', via: 'agent' });
  await assert.rejects(expandIntake(root, { id: created.id }), /intake expand を実行できません: 骨子の合意の後に骨子の台帳が変わっています（合意が古い）。要件の文書は作っていません。\n次の手: 骨子の合意の後に台帳が変わったので、合意を取り直す。/);
  await assertNoDocuments(root, '断った後');
  assert.equal((await manifestOf(root, created.id)).brief.expandedAt, undefined);
});

test('AC-05: 有効な骨子の合意があれば、要件の正本の組を作り、00-目的と範囲 の 3 節と最初の要求の文書の説明に骨子の文を入れ、目的と範囲の未決の行を立てず、「分からない」の項目を承認を止める未決の行にし、Q-01・Q-02 を閉じる', async t => {
  const root = await project(t);
  const expanded = await createThroughBrief(root, REQUEST, {
    answers: { 'B-01': BRIEF_ANSWERS['B-01'], 'B-02': BRIEF_ANSWERS['B-02'], 'B-03': BRIEF_ANSWERS['B-03'] },
    extra: [{ item: 'データ', answer: '分からない', ask: '情報システムの担当' }, { item: '言葉の意味', key: '異常', answer: '分からない' }, { item: '言葉の意味', key: '地域', answer: '支社の区切り' }],
  });
  const output = lastLog(t);
  assert.equal(output.stage, 'expanded');
  assert.deepEqual(output.closedQuestions, ['Q-01', 'Q-02']);
  assert.equal(output.notClosed, undefined);
  assert.match(output.next, /雛形の行を requirements fill --file <依頼の記録のフォルダーの JSON> --tier 2 で 1 回で埋める（道具が番号・表示・点検まで行う）→ 出力の check に残りがあれば、その行だけを編集して requirements views --tier 2 --write/);
  // 作る物は、内部の createIntake（段 2・3）が作る物と同じ組。
  const reference = await project(t);
  const direct = await createIntake(reference, REQUEST);
  assert.deepEqual(expanded.createdDocuments, direct.createdDocuments, '作った文書の一覧が同じ');
  assert.deepEqual(Object.keys(expanded.artifacts).sort(), Object.keys(direct.artifacts).sort());
  for (const path of [...expanded.createdDocuments, expanded.artifacts.planPath]) assert.ok(existsSync(join(root, path)), `${path} がある`);
  const session = parseFrontmatter(await readFile(join(root, expanded.artifacts.sessionPath), 'utf8'));
  assert.equal(session.requirement, expanded.artifacts.requirementPath);
  assert.equal(session.plan, expanded.artifacts.planPath);
  assert.equal(session.gate, 'product-intent');
  assert.equal(session.gate_status, 'pending');
  assert.doesNotMatch(await readFile(join(root, expanded.artifacts.sessionPath), 'utf8'), /骨子の合意（brief）待ち|要件の文書はまだ書かない/);
  // 00-目的と範囲 の 3 節。
  const product = await readFile(join(root, SET, '00-目的と範囲.md'), 'utf8');
  const section = heading => product.slice(product.indexOf(`## ${heading}\n`), product.indexOf('\n## ', product.indexOf(`## ${heading}\n`) + 1));
  // 入るのは、人が骨子の 1 枚で確かめた整理の文（既定の整理: ひとこと・目的の整理・使われ方・やること）。出どころは「骨子の合意で確かめた文」で、根拠の人の言葉を添える。
  assert.ok(section('背景と目的').includes(`${TITLE}を作る。使う人が、決まった場面で見て、次の手を決められるようにする。\n\n目的の整理: ${BRIEF_ANSWERS['B-01']}\n`), '背景と目的に、ひとことと目的の整理した文');
  assert.match(section('背景と目的'), /出どころ: 骨子の合意 \d{4}-\d{2}-\d{2} で確かめた文（根拠: 依頼した人の言葉「営業責任者が地域別の売上の落ち込みに早く気づいて手を打てるようにする（骨子の答え \d+）」）/);
  assert.ok(section('利用者と関係者').includes('| 依頼した人が挙げた使う人 | — | — | いつ 依頼した人が挙げた場面／何を見て 依頼の中身／何を決める 次の手 |'), '利用者と関係者に使われ方の整理');
  assert.match(section('利用者と関係者'), /出どころ: 骨子の合意 \d{4}-\d{2}-\d{2} で確かめた文（根拠: 依頼した人の言葉「営業責任者 3 人が毎週月曜の会議の前に使う（骨子の答え \d+）」）/);
  assert.ok(section('範囲').includes('| 依頼の中身を見られるようにする | 作る | 骨子の合意で確かめた |'), '範囲に、やることの整理');
  assert.match(section('範囲'), /根拠: 依頼した人の言葉「今回は売上を見るだけにして、登録と通知はやらない（骨子の答え \d+）」/);
  for (const heading of ['背景と目的', '利用者と関係者', '範囲']) assert.doesNotMatch(section(heading), /未確定/, `${heading} に雛形の残りが無い`);
  const errors = (await checkRequirementSet(join(root, SET), { tier: 2 })).errors;
  const productGaps = list => list.filter(entry => entry.code === 'template-row-left' && /00-目的と範囲 の「/.test(entry.message ?? entry.detail ?? ''));
  assert.deepEqual(productGaps(errors), [], '点検が 00-目的と範囲 の 3 節を雛形の残りに数えない');
  assert.equal(productGaps((await checkRequirementSet(join(reference, SET), { tier: 2 })).errors).length, 3, '骨子を通らない組では 3 節が雛形の残りに数えられる（上の確かめが空振りでない）');
  assert.deepEqual(errors.filter(entry => entry.code === 'undefined-reference'), [], '未定義の ID の参照が無い');
  // 最初の要求の文書の説明。
  const requirementPath = expanded.createdDocuments.find(path => /要求\/REQ-\d+/.test(path));
  const requirement = await readFile(join(root, requirementPath), 'utf8');
  const description = requirement.slice(requirement.indexOf('## 説明'), requirement.indexOf('## 業務での使われ方'));
  assert.ok(description.includes(SUMMARY));
  assert.match(description, /骨子の合意で決めたこと（骨子の合意 \d{4}-\d{2}-\d{2} で、依頼した人が骨子の 1 枚で確かめた文。括弧の中は根拠）。/);
  for (const [line, id] of [['- 使う人と場面: 誰が 依頼した人が挙げた使う人／いつ 依頼した人が挙げた場面／何を見て 依頼の中身／何を決める 次の手', 'B-02'], ['- 今回やること: 依頼の中身を見られるようにする', 'B-03'], [`- 目的: 目的の整理: ${BRIEF_ANSWERS['B-01']}`, 'B-01']]) {
    assert.match(description, new RegExp(`${line}（根拠: 依頼した人の言葉「${BRIEF_ANSWERS[id]}（骨子の答え \\d+）」）`));
  }
  assert.match(description, /- 言葉の意味: 言葉の意味の整理: 地域: 支社の区切り（根拠: 異常: 依頼した人の言葉「分からない（骨子の答え \d+）」、地域: 依頼した人の言葉「支社の区切り（骨子の答え \d+）」）/);
  // 未決の行: 目的・範囲の行は無い。「分からない」（データ・言葉の意味「異常」）と行の無い成功の姿は、承認を止める行。
  // 題は、整理した骨子の open が言い直した文（道具の行 1 つにつき 1 件。聞く相手は台帳の行の物）。
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  assert.deepEqual(model.issues.filter(issue => /依頼の目的|依頼の範囲/.test(issue.title)), []);
  const briefIssues = model.issues.filter(issue => issue.title.includes('（骨子の未決）'));
  assert.deepEqual(briefIssues.map(issue => issue.title), [
    'データの場所と持ち主がまだ決まっていない（骨子の未決）',
    'どうなったら『使える』と言えますか（例: 月末の締めまでに、訂正が全部済んでいる。骨子では、まだ決まっていない）（骨子の未決）',
    '「異常」の意味がまだ決まっていない（骨子の未決）',
  ]);
  assert.deepEqual(briefIssues.map(issue => issue.id), expanded.briefIssues);
  const issuesText = await readFile(join(root, SET, '30-未決.md'), 'utf8');
  for (const issue of briefIssues) {
    const cells = issuesText.split('\n').find(line => line.includes(`| ${issue.id} |`)).split('|').map(cell => cell.trim());
    assert.equal(cells[3], `止める（${TITLE}）`, `${issue.id} は承認を止める`);
    assert.equal(cells[6], '作る前');
    assert.equal(cells[13], '未決');
  }
  assert.ok(model.issues.some(issue => issue.title.includes('（非機能の観点）')), '重い非機能の観点の未決は今までどおり立つ');
  // 依頼の台帳の Q-01・Q-02 は、骨子の項目の照合の記録で閉じている（人が答えた経路 chat）。
  const brief = expanded.brief.items;
  for (const [questionId, itemId] of [['Q-01', 'B-01'], ['Q-02', 'B-03']]) {
    const question = expanded.questions.find(item => item.id === questionId);
    assert.equal(question.status, 'answered');
    assert.equal(question.answer, BRIEF_ANSWERS[itemId]);
    assert.equal(question.answeredVia, 'chat');
    assert.equal(question.humanEntryId, brief[itemId][0].humanEntryId);
    assert.equal(question.quote, brief[itemId][0].quote);
    assert.equal(question.closedBy.gate, 'brief');
    assert.equal(expanded.questionIssues?.[questionId], undefined, '問いに結ぶ未決を持たない');
  }
  assert.ok(expanded.questions.some(item => item.id === 'Q-03' && item.status === 'open'), 'ほかの問いは開いたまま');
  const unit = await readFile(join(root, expanded.artifacts.requirementPath), 'utf8');
  assert.ok(unit.includes(`回答: ${BRIEF_ANSWERS['B-01']}`), 'まとまりの文書の質問台帳に答えが入る');
  // 2 度目の展開は断る。
  await assert.rejects(expandIntake(root, { id: expanded.id }), /この依頼は展開済みです/);
  assert.equal((await briefState(root, expanded)).canWriteDocuments, true);
});

// 資料が濃い依頼の骨子（目的は資料の出どころ、範囲は AI が見せた案への了承、ほかは人の言葉）を記録する。合意と展開は呼ぶ側。
const SOURCE_PURPOSE = '地域別の売上の落ち込みに早く気づく';
const SHOWN_SCOPE = '今回は見るだけにする';
async function setSourceBrief(root, id) {
  await writeFile(join(root, 'docs/product/intake/営業の資料.md'), `# 資料\n\n${SOURCE_PURPOSE}。\n`);
  await setIntakeBrief(root, { id, item: '目的', answer: SOURCE_PURPOSE, via: 'agent', source: 'docs/product/intake/営業の資料.md' });
  await setBriefAsHuman(root, { id, item: '使う人と場面', answer: BRIEF_ANSWERS['B-02'] });
  await appendHumanTurn(root, { shown: `B-03 の案: ${SHOWN_SCOPE}`, quote: 'はい、範囲はその案でお願いします。' });
  await setIntakeBrief(root, { id, item: 'B-03', answer: SHOWN_SCOPE, via: 'chat', quote: 'はい、範囲はその案でお願いします。' });
  for (const item of ['データ', '成功の姿']) await setBriefAsHuman(root, { id, item, answer: BRIEF_ANSWERS[BRIEF_ITEMS.find(entry => entry.label === item).id] });
}

test('AC-05: 目的が資料の出どころ・範囲が AI の見せた案への了承の時も、骨子の合意で Q-01・Q-02 を閉じ（経路 brief。受領証の場所と固定した版を残す）、目的と範囲の未決の行を立てない。2 件目の依頼は新しいまとまりの文書を足し、骨子の未決の行を表の終わりに足す', async t => {
  const root = await project(t);
  const first = await createBriefIntake(root, REQUEST);
  await setSourceBrief(root, first.id);
  const agreed = await agreeBriefAsHuman(root, first);
  const expanded = await expandIntake(root, { id: first.id });
  const output = lastLog(t);
  assert.deepEqual(output.closedQuestions, ['Q-01', 'Q-02', 'Q-04']);
  assert.deepEqual(output.closedVia, { 'Q-01': 'brief', 'Q-02': 'brief', 'Q-04': 'chat' });
  assert.equal(output.notClosed, undefined);
  for (const [id, itemId, answer] of [['Q-01', 'B-01', SOURCE_PURPOSE], ['Q-02', 'B-03', SHOWN_SCOPE]]) {
    const question = expanded.questions.find(item => item.id === id);
    assert.equal(question.status, 'answered', `${id} は閉じている`);
    assert.equal(question.answer, answer, `${id} の答えは骨子の文`);
    assert.equal(question.answeredVia, 'brief', `${id} の経路は骨子の合意`);
    assert.deepEqual(question.closedBy, { gate: 'brief', item: itemId, briefVersion: agreed.briefVersion, receipt: `work/approvals/${first.sessionId}/brief.json` }, `${id}: 受領証の場所と固定した版`);
    for (const field of ['quote', 'humanEntryId', 'quoteSha256', 'transcriptSha256', 'answerSource']) assert.equal(question[field], undefined, `${id}: 会話の照合の欄（${field}）を持たない`);
    assert.equal(expanded.questionIssues?.[id], undefined, `${id} に結ぶ未決を持たない`);
  }
  assert.equal(expanded.brief.expandedVersion, agreed.briefVersion);
  // 目的と範囲の未決の行は無い（回答の画面で聞き直さない）。ほかの問いは開いたまま。
  const firstModel = parseRequirementSet(await readRequirementSources(join(root, SET)));
  assert.deepEqual(firstModel.issues.filter(issue => /依頼の目的|依頼の範囲/.test(issue.title)), []);
  assert.ok(firstModel.issues.some(issue => issue.title.includes('（依頼の問い）')), 'ほかの人の問いの未決の行は今までどおり立つ');
  assert.ok(expanded.questions.some(item => item.id === 'Q-03' && item.status === 'open'));
  const unit = await readFile(join(root, expanded.artifacts.requirementPath), 'utf8');
  assert.ok(unit.includes(`回答: ${SOURCE_PURPOSE}`) && unit.includes(`回答: ${SHOWN_SCOPE}`), 'まとまりの文書の質問台帳に骨子の文が入る');
  // intake show: 骨子の合意で閉じた問いを「人の経路で答え直す問い」に出さない。指示は展開の後の順。
  await showIntake(root, { id: first.id });
  const work = lastLog(t).work;
  assert.deepEqual(work.humanRouteReanswers, []);
  assert.ok(!work.humanDecisionTopics.some(item => ['Q-01', 'Q-02'].includes(item.id)));
  assert.match(work.instruction, /今は展開の後: 目的・範囲（Q-01・Q-02）は骨子の合意で閉じているので聞き直さない。/);
  const product = await readFile(join(root, SET, '00-目的と範囲.md'), 'utf8');
  assert.match(product, /出どころ: 骨子の合意 \d{4}-\d{2}-\d{2} で確かめた文（根拠: 資料 docs\/product\/intake\/営業の資料\.md）/);
  assert.match(product, /根拠: AI が見せた案「今回は見るだけにする」への依頼した人の了承「はい、範囲はその案でお願いします。」/, 'AI が見せた案への了承は、根拠にそう書く');
  assert.deepEqual(expanded.briefIssues ?? [], []);
  // 2 件目の依頼: 新しいまとまりの文書を足す。00-目的と範囲 は上書きしない。骨子の未決の行は表の終わりに足す。
  const issuesBefore = await readFile(join(root, SET, '30-未決.md'), 'utf8');
  const second = await createThroughBrief(root, { title: '在庫の照会', summary: '在庫を照会する画面を作りたい。', workload: ['api'], tier: '2' }, {
    answers: { 'B-01': '倉庫の担当が欠品に早く気づく', 'B-02': '倉庫の担当 5 人が毎朝使う', 'B-03': '照会だけにして、発注はやらない', 'B-05': '欠品を朝のうちに挙げられる' },
    extra: [{ item: 'データ', answer: '分からない', ask: '倉庫の管理者' }],
  });
  assert.equal(await readFile(join(root, SET, '00-目的と範囲.md'), 'utf8'), product, '00-目的と範囲 は上書きしない');
  assert.ok(existsSync(join(root, SET, '10-在庫の照会.md')));
  assert.ok(existsSync(join(root, SET, `10-${TITLE}.md`)));
  const issuesAfter = await readFile(join(root, SET, '30-未決.md'), 'utf8');
  assert.equal(second.briefIssues.length, 1);
  const added = issuesAfter.split('\n').find(line => line.includes(`| ${second.briefIssues[0]} |`));
  assert.match(added, /^\| データの場所と持ち主がまだ決まっていない（骨子の未決） \| ISS-\d+ \| 止める（在庫の照会） \|/);
  // 2 件目からの依頼は、骨子の未決のほかに、依頼の問いの未決も表の終わりに足す。前からある行は変えない。
  const oldLines = new Set(issuesBefore.split('\n'));
  const addedLines = issuesAfter.split('\n').filter(line => !oldLines.has(line));
  assert.ok(addedLines.includes(added) && addedLines.every(line => /^\| [^|]+（(?:依頼の問い|骨子の未決)） \| ISS-\d+ \|/.test(line)), addedLines.join('\n'));
  assert.equal(issuesAfter.split('\n').filter(line => oldLines.has(line)).join('\n'), issuesBefore, '前からある行はそのまま');
  assert.ok(issuesAfter.indexOf(addedLines[0]) > issuesAfter.lastIndexOf(issuesBefore.trimEnd().split('\n').at(-1)), '足した行は表の終わり');
  const requirementPath = second.createdDocuments.find(path => /要求\/REQ-\d+/.test(path));
  assert.match(await readFile(join(root, requirementPath), 'utf8'), /- 目的: 目的の整理: 倉庫の担当が欠品に早く気づく（根拠: 依頼した人の言葉「倉庫の担当が欠品に早く気づく（骨子の答え \d+）」）/);
  assert.deepEqual((await briefIntakes(root)).map(entry => [entry.title, entry.state.expanded]), [[TITLE, true], ['在庫の照会', true]]);
});

// ---- 決めること 8: 骨子の合意の無い依頼の intake approve・answer の断り ----

test('骨子の段を通る依頼は、骨子の合意と展開の前の intake approve・intake answer を断る。骨子の台帳の無い前の依頼は今までどおり', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await appendHumanTurn(root, { quote: 'この内容で承認します。' });
  await assert.rejects(approveIntake(root, { id: created.id, via: 'chat', quote: 'この内容で承認します。' }),
    /intake approve を記録できません: この依頼は骨子の段を通る依頼で、骨子の合意がありません。\n次の手: 出どころの無い項目を会話で人に聞いて止まる/);
  await assert.rejects(answerIntake(root, { id: created.id, question: 'Q-06', answer: '資料で確かめた', via: 'agent' }), /intake answer は、骨子の合意と展開（intake expand）の後に使います/);
  await setRequired(root, created.id);
  await agreeBriefAsHuman(root, created);
  await assert.rejects(approveIntake(root, { id: created.id, via: 'chat', quote: 'この内容で承認します。' }), /骨子の合意はありますが、展開（intake expand）がまだです。\n次の手: intake expand --id /);
  assert.equal(existsSync(join(root, 'work/approvals', created.sessionId, 'product-intent.json')), false);
  // 台帳（brief）だけを依頼の記録から消しても、骨子の段の印が残るので止めは外れない。
  const path = join(root, 'docs/product/intake', created.id, 'intake.json');
  const { brief, ...withoutLedger } = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify(withoutLedger));
  await assert.rejects(approveIntake(root, { id: created.id, via: 'chat', quote: 'この内容で承認します。' }), /intake approve を記録できません: この依頼は骨子の段を通る依頼で/);
  // 前の依頼（骨子の台帳が無い）は今までどおり: 骨子の断りではなく、今の止め（未回答の問い）で断る。
  const old = await project(t);
  const manifest = await createIntake(old, REQUEST);
  await appendHumanTurn(old, { quote: 'この内容で承認します。' });
  // 開いた問いの ID と題、問いの種類ごとの次の手を言う。形 3 の依頼（未決の行に結んだ人の問い）は、回答の画面と取り込みの手。
  await assert.rejects(approveIntake(old, { id: manifest.id, via: 'chat', quote: 'この内容で承認します。' }), error => {
    assert.match(error.message, /^intake approve を記録できません: 大事な問いが 8 件、答えの無いまま開いています: Q-01「[^」]+」、.* ほか 3 件。承認は記録していません。$/m);
    assert.match(error.message, /^次の手（回答の画面で人が答える問い: Q-01, Q-02, Q-03, Q-04, Q-05, Q-07）: .*requirements import --tier 2 --file <そのパス> で取り込む/m);
    assert.match(error.message, /人の判断の問いを、人に聞かずに AI が埋めないでください。$/);
    return true;
  });
  // 形 2 の依頼（回答の画面の無い依頼）: 人の判断の問いは、会話で聞いて intake answer で記録する手を言う（画面の手を言わない）。
  const plain = await project(t);
  const { tier, ...withoutTier } = REQUEST;
  const second = await createIntake(plain, withoutTier);
  await appendHumanTurn(plain, { quote: 'この内容で承認します。' });
  await assert.rejects(approveIntake(plain, { id: second.id, via: 'chat', quote: 'この内容で承認します。' }), error => {
    assert.match(error.message, /^intake approve を記録できません: 大事な問いが \d+ 件、答えの無いまま開いています: Q-01「[^」]+」/);
    assert.match(error.message, new RegExp(`^次の手（会話で人に聞く問い: Q-01, [^）]*）: 会話で人に聞いて止まり、人の言葉をもらってから、その原文を答えのファイル（.*intake answer --id ${second.id} --file <そのパス> で記録する`, 'm'));
    assert.ok(!error.message.includes('回答の画面で人が答える問い') && !error.message.includes('requirements import'), '画面を使わない依頼に、画面の手を言わない');
    return true;
  });
  assert.equal(existsSync(join(old, 'work/approvals', manifest.sessionId, 'product-intent.json')), false);
});

test('展開の後は今の順のまま進み、残りの問いに答えて雛形を埋めれば intake approve が通る（Q-01・Q-02 は骨子の照合の記録で照らし直される）。合意の後に台帳を変えると承認を断る', async t => {
  const root = await project(t);
  const expanded = await createThroughBrief(root, REQUEST);
  assert.deepEqual(expanded.briefIssues ?? [], [], '既定の答えは「分からない」が無い');
  const before = await manifestOf(root, expanded.id);
  // 大事な問いが開いたままの承認の断り: どの問いが開いているかと、問いの種類ごとの次の手を言う（英語の 1 文だけにしない）。
  await appendHumanTurn(root, { quote: 'この内容で承認します。' });
  const refused = await approveIntake(root, { id: expanded.id, via: 'chat', quote: 'この内容で承認します。' }).then(() => null, error => error.message);
  assert.match(refused, /^intake approve を記録できません: 大事な問いが 5 件、答えの無いまま開いています: Q-03「機密区分、利用者、必要権限、監査要件は何ですか。」、Q-05「[^」]+」、Q-06「[^」]+…」、Q-07「[^」]+」、Q-40「[^」]+」。承認は記録していません。$/m, '開いた問いの ID と題');
  assert.match(refused, /^次の手（回答の画面で人が答える問い: Q-03, Q-05, Q-07）: 回答の画面で人に答えてもらう（.*requirements views --tier 2 --write .*）。人が保存したファイルの場所を伝えたら requirements import --tier 2 --file <そのパス> で取り込む（intake answer は要らない）。$/m);
  assert.match(refused, new RegExp(`^次の手（AI が調べる問い: Q-06, Q-40）: 資料を調べ、intake answer --id ${expanded.id} --question <問い> --answer "調べた答え" --via agent で記録する。$`, 'm'));
  assert.ok(!/Cannot approve|material questions/.test(refused), '英語だけの断りにしない');
  assert.equal(existsSync(join(root, 'work/approvals', expanded.sessionId, 'product-intent.json')), false, '止める判定は変えない（承認は記録しない）');
  for (const question of before.questions.filter(item => item.status !== 'answered')) {
    if (question.resolutionOwner === 'agent-investigation') await answerIntake(root, { id: expanded.id, question: question.id, answer: `資料で確かめた（${question.id}）`, via: 'agent' });
    else await answerAsHuman(root, { id: expanded.id, question: question.id, answer: `${question.id} は依頼のとおりにする` });
  }
  await fillRequirementTemplate(root, { tier: 2 });
  // 展開の後に台帳を変えると、骨子の合意が古くなり、承認を断る。
  await setIntakeBrief(root, { id: expanded.id, item: '仮定と未決', key: '比べる期間', answer: '前の年の同じ月', via: 'agent' });
  await appendHumanTurn(root, { quote: 'この内容で承認します（古い合意）。' });
  await assert.rejects(approveIntake(root, { id: expanded.id, via: 'chat', quote: 'この内容で承認します（古い合意）。' }), /骨子の合意の後に骨子の台帳が変わっています（合意が古い）。\n次の手: .*合意を取り直した後、目的と範囲の文書と要求の文書の骨子の文を、合意した文に合わせてください。/s);
  // 展開済みの時の次の手は、実際に通る道だけ（台帳を戻す・合意を取り直す・目的と範囲の答え直し）で、「要件の文書はまだ書かない」を出さない。
  await assert.rejects(approveIntake(root, { id: expanded.id, via: 'chat', quote: 'この内容で承認します（古い合意）。' }), error => {
    const next = error.message.split('\n').find(line => line.startsWith('次の手: ')) ?? '';
    assert.ok(next.startsWith(`次の手: 骨子の合意の後に台帳が変わった。台帳を展開した時の中身に戻す（intake brief set・intake brief remove・intake brief outline）か、次の手で合意を取り直す: approval page --session ${expanded.sessionId} --gate brief --write で骨子の 1 枚を作り`), next);
    // 主の例は答えのファイルの形。旗の形は「1 件だけの時」の控えとして 1 つだけ残る。
    assert.ok(next.includes(`目的・範囲の問いを、JSON のファイル（docs/product/intake/${expanded.id}/answers.json。形は { "rows": [ { "question": "<問い>", "answer": "…", "quote": "人の言葉そのまま" } ] }）に書いて intake answer --id ${expanded.id} --file <そのパス> で答え直してください（1 件だけの時は intake answer --id ${expanded.id} --question <問い> --answer "…" --via chat --quote "人の言葉そのまま" でもよい。`), next);
    assert.equal(next.split('--quote "人の言葉そのまま"').length - 1, 1, '旗の形は控えの 1 つだけ');
    assert.doesNotMatch(error.message, /要件の文書はまだ書かない|骨子の合意の後に intake expand が作る/);
    return true;
  });
  await removeIntakeBrief(root, { id: expanded.id, item: '仮定と未決', key: '比べる期間' });
  const approved = await approveAsHuman(root, { id: expanded.id });
  assert.equal(approved.status, 'accepted');
  const receipt = JSON.parse(await readFile(join(root, 'work/approvals', expanded.sessionId, 'product-intent.json'), 'utf8'));
  assert.equal(receipt.decision, 'approved');
  const decisions = Object.fromEntries(receipt.humanDecisions.map(entry => [entry.question, entry]));
  for (const id of ['Q-01', 'Q-02']) {
    assert.equal(decisions[id].via, 'chat');
    assert.equal(decisions[id].answerSource, 'human');
  }
});

// ---- 骨子の合意で閉じた目的・範囲の問い（経路 brief）の承認の止め ----

// 展開の後の残りの問いに答え（AI が調べる問いは agent、人の問いは人の言葉）、雛形を埋める（承認の止めのうち、骨子の経路の他を外す）。
async function answerRest(root, id) {
  for (const question of (await manifestOf(root, id)).questions.filter(item => item.status !== 'answered')) {
    if (question.resolutionOwner === 'agent-investigation') await answerIntake(root, { id, question: question.id, answer: `資料で確かめた（${question.id}）`, via: 'agent' });
    else await answerAsHuman(root, { id, question: question.id, answer: `${question.id} は依頼のとおりにする` });
  }
  await fillRequirementTemplate(root, { tier: 2 });
}
const editJson = async (path, change) => { const value = JSON.parse(await readFile(path, 'utf8')); change(value); await writeFile(path, JSON.stringify(value, null, 2)); };
const questionOf = (manifest, id) => manifest.questions.find(item => item.id === id);

test('骨子の合意で閉じた Q-01・Q-02（経路 brief）は、intake approve が今も有効な受領証・展開した版・項目の ok を確かめた時だけ通る。受領証が無い・壊れている・古い・項目が ok でない・版や答えが違う時と、経路の欄を手で書き換えただけの問いは止まる', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await setSourceBrief(root, created.id);
  const agreed = await agreeBriefAsHuman(root, created);
  const expanded = await expandIntake(root, { id: created.id });
  await answerRest(root, expanded.id);
  const manifestPath = join(root, 'docs/product/intake', expanded.id, 'intake.json');
  const receiptFile = receiptPath(root, expanded);
  const intentReceipt = join(root, 'work/approvals', expanded.sessionId, 'product-intent.json');
  const good = { manifest: await readFile(manifestPath, 'utf8'), receipt: await readFile(receiptFile, 'utf8') };
  const quote = 'この内容で承認します（骨子の経路の確かめ）。';
  await appendHumanTurn(root, { quote });
  const closedBy = questionOf(JSON.parse(good.manifest), 'Q-01').closedBy;
  const cases = [
    ['受領証が無い', () => rm(receiptFile), /intake approve を記録できません: この依頼は骨子の段を通る依頼で、骨子の合意がありません。/],
    ['受領証が壊れている', () => writeFile(receiptFile, '{ 壊れた'), /骨子の合意の受領証（work\/approvals\/[^）]+\/brief\.json）を読めないか、この依頼の骨子の合意の形ではありません/],
    ['受領証の経路が人の経路でない', () => editJson(receiptFile, receipt => { receipt.route = { via: 'agent' }; }), /この依頼の骨子の合意の形ではありません/],
    ['合意の後に台帳が変わった（古い）', () => editJson(manifestPath, manifest => { manifest.brief.items['B-01'][0].answer = '別の目的'; }), /骨子の合意の後に骨子の台帳が変わっています（合意が古い）/],
    ['受領証の B-01 が ok でない', () => editJson(receiptFile, receipt => { receipt.checks = receipt.checks.map(check => (check.id === 'B-01' ? { ...check, answer: 'ng' } : check)); }),
      /^Error: 人に確かめ直す問い: Q-01\n次の手: 骨子の合意を取り直す（approval page --session \S+ --gate brief --write [\s\S]*理由: Q-01: 骨子の合意の受領証の項目の確かめで、目的（B-01）が ok ではありません。/],
    ['受領証に B-03 の答えが無い', () => editJson(receiptFile, receipt => { receipt.checks = receipt.checks.filter(check => check.id !== 'B-03'); }), /^Error: 人に確かめ直す問い: Q-02\n[\s\S]*Q-02: 骨子の合意の受領証の項目の確かめで、範囲（B-03）が ok ではありません。/],
    ['問いの答えを手で書き換えた', () => editJson(manifestPath, manifest => { questionOf(manifest, 'Q-01').answer = '手で書いた目的'; }), /Q-01: 問いの答えが、合意した骨子の目的（B-01）の文と違います。/],
    ['問いを閉じた記録の版が違う', () => editJson(manifestPath, manifest => { questionOf(manifest, 'Q-02').closedBy.briefVersion = '0'.repeat(64); }), /Q-02: 問いを閉じた記録（closedBy）が、今の骨子の合意（項目・版）と合いません。/],
    ['問いを閉じた記録が無い（経路の欄だけ）', () => editJson(manifestPath, manifest => { delete questionOf(manifest, 'Q-01').closedBy; }), /Q-01: 問いを閉じた記録（closedBy）が、今の骨子の合意（項目・版）と合いません。/],
    ['展開した版が違う', () => editJson(manifestPath, manifest => { manifest.brief.expandedVersion = '0'.repeat(64); }), /^Error: 人に確かめ直す問い: Q-01, Q-02\n[\s\S]*今の骨子の合意の版が、展開した時の版と違います/],
    // 人の言葉で答えた Q-03 の経路の欄を brief に書き換える（閉じた記録は Q-01 の物を写す）。目的・範囲の他の問いには使えない。
    ['ほかの問いに経路 brief を書いた', () => editJson(manifestPath, manifest => { Object.assign(questionOf(manifest, 'Q-03'), { answeredVia: 'brief', closedBy }); }),
      /^Error: 人に確かめ直す問い: Q-03\n[\s\S]*Q-03: 骨子の合意の経路（answeredVia: brief）を使えるのは Q-01・Q-02 だけです。[\s\S]*依頼の記録の経路の欄を書き換えただけでは通りません。/],
  ];
  for (const [label, mutate, pattern] of cases) {
    await mutate();
    await assert.rejects(approveIntake(root, { id: expanded.id, via: 'chat', quote }), pattern, label);
    assert.equal(existsSync(intentReceipt), false, `${label}: 承認の受領証を書かない`);
    await writeFile(manifestPath, good.manifest);
    await writeFile(receiptFile, good.receipt);
  }
  // 骨子の台帳の無い前の依頼で、目的の問いの経路の欄を brief に書き換えても通らない（受領証が無い）。
  const old = await project(t);
  const plain = await createIntake(old, REQUEST);
  await editJson(join(old, 'docs/product/intake', plain.id, 'intake.json'), manifest => { Object.assign(questionOf(manifest, 'Q-01'), { status: 'answered', answer: '手で書いた目的', answeredVia: 'brief', closedBy }); });
  await appendHumanTurn(old, { quote });
  await assert.rejects(approveIntake(old, { id: plain.id, via: 'chat', quote }), /^Error: 人に確かめ直す問い: Q-01\n[\s\S]*Q-01: この依頼は骨子の段を通る依頼ではなく、骨子の合意の受領証がありません。/);
  // 何も書き換えていなければ通り、受領証に骨子の合意の経路（確かめた受領証の場所と版）が残る。
  const approved = await approveAsHuman(root, { id: expanded.id });
  assert.equal(approved.status, 'accepted');
  const receipt = JSON.parse(await readFile(intentReceipt, 'utf8'));
  const decisions = Object.fromEntries(receipt.humanDecisions.map(entry => [entry.question, entry]));
  const briefReceipt = `work/approvals/${expanded.sessionId}/brief.json`;
  assert.deepEqual(decisions['Q-01'], { question: 'Q-01', via: 'brief', item: 'B-01', briefVersion: agreed.briefVersion, receipt: briefReceipt });
  assert.deepEqual(decisions['Q-02'], { question: 'Q-02', via: 'brief', item: 'B-03', briefVersion: agreed.briefVersion, receipt: briefReceipt });
  assert.equal(decisions['Q-03'].via, 'chat', 'ほかの人の問いは今までどおり会話の経路');
  assert.deepEqual(validateSchema(approvalSchema, receipt), [], '受領証は承認の schema に合う');
});

test('展開の後に台帳を変えて骨子の合意を取り直すと、合意は有効でも展開した版と違うので、骨子の経路の Q-01・Q-02 は止まる。人の言葉で答え直せば（経路 chat）通る', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await setSourceBrief(root, created.id);
  await agreeBriefAsHuman(root, created);
  const expanded = await expandIntake(root, { id: created.id });
  await answerRest(root, expanded.id);
  await setIntakeBrief(root, { id: expanded.id, item: '仮定と未決', key: '比べる期間', answer: '前の年の同じ月', via: 'agent' });
  await agreeBriefAsHuman(root, expanded);
  assert.equal((await readBriefAgreement(root, await manifestOf(root, expanded.id))).state, 'valid', '取り直した合意は有効');
  const quote = 'この内容で承認します（合意の取り直しの後）。';
  await appendHumanTurn(root, { quote });
  await assert.rejects(approveIntake(root, { id: expanded.id, via: 'chat', quote }),
    /^Error: 人に確かめ直す問い: Q-01, Q-02\n次の手: [\s\S]*台帳を展開した時の中身に戻すか、その問いの答えを 1 行ずつ「Q-01 の案: 答えの文」の形で人に見せ[\s\S]*intake answer --id \S+ --file <そのパス> で記録し直してください（何件でも 1 回。1 件だけの時は intake answer --id \S+ --question <問い> [^\n]*でもよい）。\n理由: Q-01: 今の骨子の合意の版が、展開した時の版と違います/);
  assert.equal(existsSync(join(root, 'work/approvals', expanded.sessionId, 'product-intent.json')), false);
  // 人の言葉で答え直すと、経路は chat になり、骨子の合意で閉じた記録は残らない。
  await answerAsHuman(root, { id: expanded.id, question: 'Q-01', answer: SOURCE_PURPOSE });
  await answerAsHuman(root, { id: expanded.id, question: 'Q-02', answer: SHOWN_SCOPE });
  const reanswered = await manifestOf(root, expanded.id);
  for (const id of ['Q-01', 'Q-02']) {
    assert.equal(questionOf(reanswered, id).answeredVia, 'chat');
    assert.equal(questionOf(reanswered, id).closedBy, undefined);
  }
  const approved = await approveAsHuman(root, { id: expanded.id });
  assert.equal(approved.status, 'accepted');
});

// ---- 骨子の 1 枚を作る時・合意を記録する時の、台帳の人の言葉の行の照らし直し ----

test('骨子の 1 枚を作る時と合意を記録する時に、台帳の人の言葉の行を会話の記録で照らし直す。台帳を手で人の言葉の形に書き換えた行（必須の 3 項目とほかの項目）があれば、頁を作らず合意も記録しない', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await setRequired(root, created.id);
  await setIntakeBrief(root, { id: created.id, item: 'データ', answer: '売上の表', via: 'agent' });
  await appendHumanTurn(root, { shown: 'B-05 の案: 会議の前に 5 分で分かる', quote: 'はい、成功の姿はその案でお願いします。' });
  await setIntakeBrief(root, { id: created.id, item: 'B-05', answer: '会議の前に 5 分で分かる', via: 'chat', quote: 'はい、成功の姿はその案でお願いします。' });
  await recordBriefOutline(root, created);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  const manifestPath = join(root, 'docs/product/intake', created.id, 'intake.json');
  const good = await readFile(manifestPath, 'utf8');
  const human = JSON.parse(good).brief.items['B-01'][0];
  const cases = [
    ['B-02 の答えと引用を書き換えた', items => { Object.assign(items['B-02'][0], { answer: '全社員が毎日使う', quote: '全社員が毎日使います。' }); }, /: B-02 使う人と場面。/],
    ['B-01 を、会話の記録に無い発言の ID で人の言葉の形にした', items => { items['B-01'] = [{ answer: '手で書いた目的', unknown: false, via: 'chat', quote: '手で書いた目的です。', humanEntryId: 'no-such-entry', answerSource: 'human' }]; }, /: B-01 目的。/],
    ['B-03 の答えだけを書き換えた（引用は会話にある）', items => { items['B-03'][0].answer = '通知も送る'; }, /: B-03 範囲。/],
    ['AI の補いの B-04 に、別の項目の照合の記録を写して人の言葉の形にした', items => { items['B-04'] = [{ ...human, answer: '売上の表' }]; }, /: B-04 データ。/],
    ['言葉の意味（B-06）の行を人の言葉の形で足した', items => { items['B-06'] = [{ ...human, key: '地域', answer: '都道府県' }]; }, /: B-06 言葉の意味「地域」。/],
    ['AI が見せた案への了承（B-05）を、人が言った言葉に書き換えた', items => { items['B-05'][0].answerSource = 'human'; }, /: B-05 成功の姿。[\s\S]*答えの出どころ（人が言った言葉か、AI が見せた案への了承か）が、会話の記録と台帳の記録で違います。/],
    ['必須の 3 項目を全部書き換えた', items => { for (const id of BRIEF_REQUIRED_IDS) items[id][0].answer = `${id} を手で書いた`; }, /: B-01 目的、B-02 使う人と場面、B-03 範囲。/],
  ];
  for (const [label, change, pattern] of cases) {
    const manifest = JSON.parse(good);
    change(manifest.brief.items);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    await assert.rejects(writeDecisionPage(root, options), error => {
      assert.match(error.message, /^骨子の合意の頁を作れません: 骨子の台帳の「あなたの言葉」の行を、答えを記録した会話の記録で照らし直せません: /, label);
      assert.match(error.message, pattern, label);
      // 記録し直しの主の例は答えのファイルの形。旗の形は「1 件だけの時」の控えの 1 つだけ。
      assert.match(error.message, /\n次の手: [^\n]*答えのファイル（docs\/product\/intake\/\S+\/answers\.json。形は \{ "rows": \[ \{ "item": "<項目>", "answer": "…", "quote": "人の言葉そのまま" \} \] \}）に編集の道具で書いて intake brief set --id \S+ --file <そのパス> で記録し直して（何件でも 1 回。1 件だけの時は intake brief set --id \S+ --item <項目> --answer "…" --via chat --quote "人の言葉そのまま" でもよい）から、骨子の 1 枚を作り直してください。/, label);
      assert.equal(error.message.split('--quote "人の言葉そのまま"').length - 1, 1, label);
      assert.match(error.message, /台帳（依頼の記録）を手で書き換えた行は、人の言葉として数えません。/, label);
      return true;
    });
    // approval page（--write なし）と、board で人が頁を開く時も同じ。
    await assert.rejects(buildDecisionPage(root, options), /照らし直せません/, label);
    const opened = await decisionPageData(root, created.sessionId, BRIEF_GATE);
    assert.equal(opened.ok, false, label);
    assert.match(opened.error, /骨子の台帳の人の言葉の行を、答えを記録した会話の記録で確かめられません。/, label);
  }
  assert.deepEqual(await filesIn(root, 'work/evidence/decision-pages'), [], '頁も見せる物の指定も書かない');
  await writeFile(manifestPath, good);
  // 駆動役・ループの中では、人の言葉の行を照らし直せないので頁を作らない。
  process.env.HARNESS_LOOP_ID = 'loop-1';
  try { await assert.rejects(writeDecisionPage(root, options), /照らし直せません[\s\S]*駆動役・自律ループの中では/); }
  finally { delete process.env.HARNESS_LOOP_ID; }
  // 書き換えていない台帳では頁ができる。
  const written = await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  const quote = 'この骨子で合意します（照らし直しの確かめ）。';
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote });
  // 頁を見せた後に、照合した会話の記録の識別だけを書き換える（頁の版は変わらない）。合意の記録の時の照らし直しで止まる（会話の道も board の道も）。
  await editJson(manifestPath, manifest => { manifest.brief.items['B-02'][0].transcriptSha256 = 'f'.repeat(64); });
  assert.equal(briefVersion(await manifestOf(root, created.id)), written.page.version, '頁の版は変わらない（照らし直しだけで止まることを確かめる）');
  const checks = briefChecks(written.page);
  assert.deepEqual(written.page.items.map(item => item.id), ['S-01', 'B-02', 'B-03', 'B-01', 'B-05', 'A-01', 'W-01', 'W-02', 'W-03', 'W-04']);
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check: checks }), /照らし直せません: B-02 使う人と場面。/);
  await writeFile(join(root, 'work/evidence/board-brief.md'), 'board の骨子の 1 枚で人が全項目を確かめて合意した（合成）。\n');
  const pressed = await writeBoardDecision(root, { gate: BRIEF_GATE, session: created.sessionId, pageVersion: written.page.version, checks: written.page.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' })) });
  await assert.rejects(createApproval(root, { ...options, via: 'board', board_receipt: pressed, evidence: 'work/evidence/board-brief.md' }), /照らし直せません: B-02 使う人と場面。/);
  assert.equal(existsSync(receiptPath(root, created)), false, '断った時は合意の受領証を書かない');
  await writeFile(manifestPath, good);
  const receipt = await createApproval(root, { ...options, via: 'chat', quote, check: checks });
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.briefVersion, written.page.version);
});

test('骨子の段を通る依頼の intake show の指示と作業記録の次の手は、骨子の順（言い直しと問いで止まる → 答えを記録 → 骨子の合意 → 展開 → 残りを埋めて回答の画面）で、展開の前に回答の画面で聞く前提の文を持たない', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await showIntake(root, { id: created.id });
  const before = lastLog(t).work.instruction;
  for (const phrase of ['順は、言い直しと問いで止まる → 答えを記録 → 骨子の合意 → 展開 → 残りを埋めて回答の画面。', '今は展開の前: 依頼の言い直しと最初の問いを会話に出して止まる', '要件の文書はまだ書かない',
    // 記録の主の例は答えのファイルの形。旗の形は「1 件だけの時」の控え。
    'JSON のファイル（docs/product/intake/<依頼>/answers.json。形は { "rows": [ { "item": "B-04", "quote": "人の言葉そのまま" } ] }）に編集の道具で書き、intake brief set --id <依頼> --file <そのパス> で記録する（何件でも 1 回。人の言葉は削らず、言い換えない。',
    '記録の後に道具がファイルを消す。出力の notQuoted を読んで、落とした答えが無いか確かめる。',
    '1 件だけの時は intake brief set --id <依頼> --item <項目> --via chat --quote "人の言葉そのまま" でもよい）', '骨子の項目の案は「B-04 の案: 答えの文」の形（項目の ID と案を同じ行）で見せる。',
    'intake brief outline --id <依頼> --file <そのパス>', 'approval page --session <作業記録> --gate brief --write', '出力の tell の文（頁の場所・答え方・かなり初期の「やることの確認」であること）だけを人に伝えて止まる（会話に ○× を書かせない',
    'approval create --session <作業記録> --gate brief --via chat --from-reply', 'intake expand --id <依頼>', '展開の前は intake answer・intake question add を使わない', '人の判断の問いは、人が言った言葉か、人に見せて了承された案だけを人の答えにする。']) {
    assert.ok(before.includes(phrase), `展開の前の指示: ${phrase}`);
  }
  assert.doesNotMatch(before, /形 3（段 2・3）の依頼は回答の画面で聞き/, '展開の前に、回答の画面で聞く前提の文を持たない');
  const session = await readFile(join(root, 'work/sessions', `${created.sessionId}.md`), 'utf8');
  const next = session.slice(session.indexOf('\n# '));
  const steps = ['依頼の言い直しと最初の問いを会話に出して止まる', '要件の文書はまだ書かない', `intake brief set --id ${created.id} --file <そのパス>`, `intake brief set --id ${created.id} --item <項目>`, `intake brief outline --id ${created.id} --file`, `approval page --session ${created.sessionId} --gate brief --write`,
    `approval create --session ${created.sessionId} --gate brief --via chat --from-reply`,
    `intake expand --id ${created.id} で要件の正本の組を作る。残りの雛形の行を AI の案で埋めてから、回答の画面を人に渡して止まり、承認を求める。`];
  const positions = steps.map(step => next.indexOf(step));
  assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])), `作業記録の次の手が骨子の順に並ぶ: ${positions.join(',')}`);
  // 骨子の台帳の無い前の依頼の指示は今までどおり。
  const old = await project(t);
  const plain = await createIntake(old, REQUEST);
  await showIntake(old, { id: plain.id });
  assert.match(lastLog(t).work.instruction, /形 3（段 2・3）の依頼は回答の画面で聞き、問いを渡したらそのターンを終える。/);
});

test('CLI の入口: intake brief set / show / remove・intake expand の引数の検査と、骨子の段の一連の流れ（AI の補いと資料だけでは展開まで進めない）', async t => {
  const { root, run } = await installedProject(t);
  const made = JSON.parse(run('intake', 'create', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api').stdout);
  const id = made.intake.split('/').at(-2);
  const session = made.session.replace(/^work\/sessions\//, '').replace(/\.md$/, '');
  assert.match(run('intake', 'brief').stderr, /intake brief は set・remove・show・outline のどれかです/);
  assert.match(run('intake', 'brief', 'set', '--id', id, '--item', '目的', '--answer', 'x', '--via', 'agent', '--unknown-flag', 'y').stderr, /知らない引数: --unknown-flag/);
  assert.match(run('intake', 'brief', 'show').stderr, /--id <依頼の ID> を 1 つ指定してください/);
  assert.match(run('intake', 'expand', '--id', id, '--force').stderr, /intake expand で指定できるのは --id だけです/);
  const set = run('intake', 'brief', 'set', '--id', id, '--item', '目的', '--answer', '売上の落ち込みに早く気づく', '--via', 'agent');
  assert.equal(set.status, 0, set.stderr);
  assert.equal(JSON.parse(set.stdout).provenance, 'agent');
  // 人の言葉の引用が会話の記録に無い（会話の場所の記録が無い）時は断る。
  const chat = run('intake', 'brief', 'set', '--id', id, '--item', '目的', '--answer', '売上の落ち込みに早く気づく', '--via', 'chat', '--quote', '売上の落ち込みに早く気づきたい');
  assert.equal(chat.status, 1);
  assert.match(chat.stderr, /intake brief set --via chat を記録できません/);
  const shown = JSON.parse(run('intake', 'brief', 'show', '--id', id).stdout);
  assert.equal(shown.stage, 'brief');
  assert.deepEqual(shown.askNext.map(entry => entry.id), ['B-01', 'B-02', 'B-03']);
  const expand = run('intake', 'expand', '--id', id);
  assert.equal(expand.status, 1);
  assert.match(expand.stderr, /intake expand を実行できません: 骨子の合意がありません/);
  const board = run('approval', 'create', '--session', session, '--gate', 'brief', '--via', 'board');
  assert.equal(board.status, 1);
  assert.match(board.stderr, /--via board は board のボタンの押下だけが使う経路/);
  const approve = run('intake', 'approve', '--id', id, '--via', 'chat', '--quote', '承認します');
  assert.equal(approve.status, 1);
  assert.match(approve.stderr, /intake approve を記録できません: この依頼は骨子の段を通る依頼で、骨子の合意がありません/);
  assert.equal(run('intake', 'brief', 'remove', '--id', id, '--item', '目的').status, 0);
  await assertNoDocuments(root, '一連の流れの後');
  // 旗が足りない時の断りの文の例は、答えのファイルの形（旗の形の例を持たない）。
  const bare = run('intake', 'brief').stderr;
  assert.ok(bare.includes('（intake brief set --id ID --file docs/product/intake/ID/answers.json、intake brief outline --id ID --file docs/product/intake/ID/outline.json、intake brief show --id ID）'), bare);
  assert.ok(!bare.includes('--quote'), bare);
  // 旗の形の断りの文の使い方も、主の例は答えのファイルの形で、旗の形は控えの 1 つだけ。
  const noVia = run('intake', 'brief', 'set', '--id', id, '--item', '目的', '--answer', 'x').stderr;
  assert.match(noVia, /intake brief set には経路 --via（chat か agent）が要ります。使い方: 答えを docs\/product\/intake\/<依頼>\/answers\.json に JSON（[^）]+）で書き、intake brief set --id <依頼> --file <そのパス> で記録します/);
  assert.equal(noVia.split('--quote "人の言葉そのまま"').length - 1, 1, noVia);
  const help = run('--help');
  // ヘルプ: intake brief set・intake answer の 1 行目は答えのファイルの形で、旗の形は「1 件だけの時の控え」の 1 行だけ。
  const helpLines = `${help.stdout}${help.stderr}`.split('\n');
  for (const [command, fileLine, spare] of [
    ['intake brief set', /^  intake brief set --id ID --file docs\/product\/intake\/ID\/answers\.json   \(骨子の台帳に根拠（人の言葉・資料）を、何件でも 1 回で書く。答えのファイルは \{ "rows": \[ \{ "item": "B-04", "quote": "人の言葉そのまま" \}/, /^  intake brief set --id ID --item 項目 \[--answer TEXT\] --via chat --quote "人の言葉そのまま" [^(]+\(1 件だけの時の控え。/],
    ['intake answer', /^  intake answer --id ID --file docs\/product\/intake\/ID\/answers\.json   \(問いの答えを、何件でも 1 回で記録する。答えのファイルは \{ "rows": \[ \{ "question": "Q-01", "answer": "答え", "quote": "人の言葉そのまま" \}/, /^  intake answer --id ID --question Q-01 --answer TEXT --via chat --quote "人の言葉そのまま" [^(]+\(1 件だけの時の控え。/],
  ]) {
    const rows = helpLines.filter(line => line.startsWith(`  ${command} `));
    assert.equal(rows.length, 2, `${command}: ヘルプは 2 行（答えのファイルの形と、控えの旗の形）`);
    assert.match(rows[0], fileLine); assert.match(rows[1], spare);
    assert.ok(!rows[0].includes('--quote') && !rows[0].includes('--via'), `${command}: 主の例に旗が無い`);
  }
  const fileHelp = helpLines.find(line => line.startsWith('  intake brief set --id ID --file')) ?? '';
  for (const phrase of ['編集の道具で書く（Bash のヒアドキュメントで書かない）', '記録の後に道具がファイルを消す', '出力の quoteKind は引用の種類、notQuoted は人の発言のうちどの行にも引いていない文']) assert.ok(fileHelp.includes(phrase), phrase);
  assert.match(`${help.stdout}${help.stderr}`, /intake brief set --id ID --item 項目/);
  assert.match(`${help.stdout}${help.stderr}`, /intake expand --id ID/);
});

// ---- 答えのファイル（intake brief set --file）: 人の答えの文をコマンドの行に載せずに記録する ----
const answersFile = id => `docs/product/intake/${id}/answers.json`;
const writeAnswers = (root, id, rows) => writeFile(join(root, answersFile(id)), `${JSON.stringify({ rows }, null, 2)}\n`);
async function setFromFile(root, id, rows) {
  await writeAnswers(root, id, rows);
  return setIntakeBrief(root, { id, file: answersFile(id) });
}
const ledgerText = (root, id) => readFile(join(root, 'docs/product/intake', id, 'intake.json'), 'utf8');

test('intake brief set --file: 3 行（人の言葉 2 行と AI の補い 1 行）が 1 回で台帳に入り、引用はファイルに書いた字のまま。記録の後に答えのファイルは無く、出力は短い 1 つの JSON。intake brief show に quoteKind が出る', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const purpose = '営業責任者が地域別の売上の落ち込みに早く気づけるようにしたいです。';
  const users = '営業責任者 3 人が毎週月曜の会議の前に使います。';
  await appendHumanTurn(root, { quote: purpose });
  await appendHumanTurn(root, { quote: users });
  const calls = console.log.mock.calls.length;
  await setFromFile(root, created.id, [
    { item: 'B-01', quote: purpose },
    { item: '使う人と場面', quote: users, answer: '営業責任者 3 人が毎週月曜の会議の前に使います' },
    { item: 'B-07', key: '異常の幅', via: 'agent', answer: '前年同月比で 2 割以上の落ち込みを異常とする' },
  ]);
  assert.equal(console.log.mock.calls.length, calls + 1, '出力は 1 つの JSON');
  const output = lastLog(t);
  const items = (await manifestOf(root, created.id)).brief.items;
  assert.equal(items['B-01'][0].quote, purpose);
  assert.equal(items['B-01'][0].answer, purpose);
  assert.equal(items['B-02'][0].quote, users);
  assert.equal(items['B-07'][0].via, 'agent');
  assert.equal(items['B-07'][0].quoteKind, undefined);
  assert.ok(!existsSync(join(root, answersFile(created.id))), '記録の後に答えのファイルは無い');
  assert.deepEqual(output.recorded, [
    { row: 1, item: 'B-01', label: '目的', via: 'chat', provenance: 'human', quoteKind: 'full' },
    { row: 2, item: 'B-02', label: '使う人と場面', via: 'chat', provenance: 'human', quoteKind: 'full' },
    { row: 3, item: 'B-07', label: '仮定と未決', key: '異常の幅', via: 'agent', provenance: 'agent' },
  ]);
  assert.deepEqual(output.file, { path: answersFile(created.id), deleted: true });
  assert.deepEqual(output.notQuoted, []);
  assert.match(output.version, /^[a-f0-9]{64}$/);
  assert.equal(typeof output.next, 'string');
  assert.ok(!JSON.stringify(output).includes(purpose) && !JSON.stringify(output).includes('前年同月比'), '行の本文を出力に繰り返さない');
  const shown = await showIntakeBrief(root, { id: created.id });
  assert.equal(shown.items.find(item => item.id === 'B-01').rows[0].quoteKind, 'full');
  assert.ok(!('quoteKind' in shown.items.find(item => item.id === 'B-07').rows[0]));
});

test('intake brief set --file は全部か無しか: 1 行でも断られたら台帳は同じバイト列のままで、答えのファイルが残り、断りの文に断られた行の全部の番号と理由がある', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const purpose = '売上の落ち込みに早く気づきたいです。';
  await appendHumanTurn(root, { quote: purpose });
  const before = await ledgerText(root, created.id);
  await assert.rejects(setFromFile(root, created.id, [
    { item: 'B-01', quote: purpose },
    { item: 'B-02', quote: '会話に無い言葉です。' },
    { item: 'B-07', key: '異常の幅', via: 'agent', answer: 'AI の補い' },
  ]), error => {
    assert.match(error.message, /intake brief set --file を記録できません: 1 行が断られました。台帳は変えていません。/);
    assert.match(error.message, /- 行 2（B-02）: 原文が今の会話の人の発言に見つかりません/);
    assert.ok(!/- 行 1（|- 行 3（/.test(error.message));
    assert.match(error.message, /次の手: .+answers\.json を直して、同じコマンドを打ち直してください/);
    return true;
  });
  assert.equal(await ledgerText(root, created.id), before);
  assert.ok(existsSync(join(root, answersFile(created.id))), '断った時は答えのファイルを消さない');
  await assert.rejects(setFromFile(root, created.id, [
    { item: 'B-01', quote: purpose },
    { item: 'B-02', quote: '会話に無い言葉です。' },
    { item: 'B-07', key: '異常の幅', via: 'agent', answer: 'AI の補い', actor: '田中' },
  ]), error => {
    assert.match(error.message, /2 行が断られました/);
    assert.match(error.message, /- 行 2（B-02）: 原文が今の会話の人の発言に見つかりません/);
    assert.match(error.message, /- 行 3（B-07「異常の幅」）: .*人の名（田中）は付けられません/);
    return true;
  });
  assert.equal(await ledgerText(root, created.id), before);
  assert.ok(existsSync(join(root, answersFile(created.id))));
});

test('intake brief set --file は字を変えない: シェルで置き換わる字（%PATH%・" & echo・$HOME・バッククォート・$(…)・--で始まる文・C:\\temp）と改行をはさむ全文の引用が、ファイルに書いた字のまま台帳に入る', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const quotes = ['パスは %PATH% に入れてあります。', '"月次" & echo 集計の表を使います。', '置き場は $HOME の下です。', '列の名前は `region` です。',
    '件数は $(wc -l) で数えています。', '--で始まる文も答えです。', '元の表は C:\\temp にあります。', '売上を見るだけにします。\n登録はやりません。'];
  for (const quote of quotes) await appendHumanTurn(root, { quote });
  await setFromFile(root, created.id, quotes.map((quote, at) => ({ item: 'B-06', key: `語 ${at + 1}`, quote })));
  const rows = (await manifestOf(root, created.id)).brief.items['B-06'];
  assert.deepEqual(rows.map(row => row.quote), quotes);
  assert.equal(rows.at(-1).quoteKind, 'full');
  assert.ok(rows.every(row => row.via === 'chat' && row.answerSource === 'human'));
});

test('欠けの知らせ: 人の発言の文のうち、どの行にも引いていない文を出力の notQuoted に出す（断らない・保存しない）。引いた文は位置で数え、引いたのに出る誤りが無い', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const first = 'Databricks の sales.monthly_sales というテーブルにあります。', second = '管理は情報システムの田中さんです。';
  await appendHumanTurn(root, { quote: `${first}${second}` });
  // 後ろの文だけを引いた記録は通り、前の文を知らせる。
  await setFromFile(root, created.id, [{ item: 'B-04', quote: second }]);
  let output = lastLog(t);
  assert.equal((await manifestOf(root, created.id)).brief.items['B-04'][0].quoteKind, 'sentence');
  assert.deepEqual(output.notQuoted, [{ rows: ['B-04'], count: 1, sentences: [first] }]);
  assert.match(output.notQuotedNote, /人の発言のうち、どの行にも引いていない文が 1 個あります。落とした答えが無いか確かめ、あれば記録し直してください（あいさつや頼みの文なら、そのままでよい）/);
  assert.ok(!(await ledgerText(root, created.id)).includes(first), '引いていない文の本文は台帳に入らない');
  // 旗の形でも同じ。
  await setIntakeBrief(root, { id: created.id, item: 'B-04', via: 'chat', quote: second });
  output = lastLog(t);
  assert.equal(output.quoteKind, 'sentence');
  assert.deepEqual(output.notQuoted, [{ rows: ['B-04'], count: 1, sentences: [first] }]);
  // 2 文とも引いた記録（1 行に続けて・2 行に分けて）では空。
  await setFromFile(root, created.id, [{ item: 'B-04', quote: `${first}${second}` }]);
  assert.deepEqual(lastLog(t).notQuoted, []);
  await setFromFile(root, created.id, [{ item: 'B-04', quote: first }, { item: 'B-07', key: '管理', quote: second }]);
  assert.deepEqual(lastLog(t).notQuoted, []);
  // 前の呼び出しで前の文を記録済みなら、後ろの文だけの記録でも空（今回置き換えた古い行は数えない）。
  await removeIntakeBrief(root, { id: created.id, item: 'B-07', key: '管理' });
  await setIntakeBrief(root, { id: created.id, item: 'B-07', key: '場所', via: 'chat', quote: first });
  assert.deepEqual(lastLog(t).notQuoted, [{ rows: ['B-04', 'B-07「場所」'], count: 1, sentences: [second] }], '古い B-04（前の文）は残っているので、後ろの文が出る');
  await setFromFile(root, created.id, [{ item: 'B-04', quote: second }]);
  assert.deepEqual(lastLog(t).notQuoted, []);

  // 引いたのに出る誤りが無い事。発言ごとに、全部の文を違う引き方で引く。
  const cases = [
    ['箇条の発言で印を外して引いた項目', '- 目的は売上の確認です\n- 使うのは営業の 3 人です', ['目的は売上の確認です', '使うのは営業の 3 人です']],
    ['番号つきの行', '1. 売上を地域別に見ます。\n2. 登録はしません。', ['売上を地域別に見ます。', '2. 登録はしません。']],
    ['末尾の句点を落とした引用', '締めは月末です。確認は翌営業日です。', ['締めは月末です', '確認は翌営業日です']],
    ['同じ文が 2 回ある発言', 'そうです。単位は千円です。そうです。', ['そうです。', '単位は千円です。']],
    ['1 行の全部（line）', '対象は国内だけです。海外は見ません。\n期間は 3 年分です。来年も同じです。', ['対象は国内だけです。海外は見ません。', '期間は 3 年分です。来年も同じです。']],
    ['続いた文（sentences）', '集計は月ごとです。週では見ません。日でも見ません。', ['集計は月ごとです。週では見ません。', '日でも見ません。']],
  ];
  for (const [name, message, quoted] of cases) {
    await appendHumanTurn(root, { quote: message });
    await setFromFile(root, created.id, quoted.map((quote, at) => ({ item: 'B-06', key: `${name} ${at + 1}`, quote })));
    assert.deepEqual(lastLog(t).notQuoted, [], name);
  }
  const kinds = (await manifestOf(root, created.id)).brief.items['B-06'].map(row => row.quoteKind);
  assert.ok(kinds.includes('line') && kinds.includes('sentences') && kinds.includes('sentence'), kinds.join(','));
  // AI の案への了承の行は、引いた了承の言葉の文を覆った物として数える。
  await appendHumanTurn(root, { shown: 'B-03 の案: 今回は見るだけにする', quote: 'はい、その案でお願いします。' });
  await setFromFile(root, created.id, [{ item: 'B-03', quote: 'はい、その案でお願いします。', answer: '今回は見るだけにする' }]);
  assert.equal((await manifestOf(root, created.id)).brief.items['B-03'][0].answerSource, 'assistant');
  assert.deepEqual(lastLog(t).notQuoted, []);
  // 12 文を引かなかった発言では、出る文が 10 で数が 12。200 字を越える文は切る。
  const many = Array.from({ length: 13 }, (_, at) => (at === 1 ? `${'長'.repeat(250)}です。` : `確認の文 ${at + 1} です。`));
  await appendHumanTurn(root, { quote: many.join('') });
  await setFromFile(root, created.id, [{ item: 'B-05', quote: many[0] }]);
  output = lastLog(t);
  assert.equal(output.notQuoted[0].count, 12);
  assert.equal(output.notQuoted[0].sentences.length, 10);
  assert.equal(output.notQuoted[0].sentences[0].length, 201);
  assert.match(output.notQuotedNote, /12 個あります/);
  assert.ok(!(await ledgerText(root, created.id)).includes('確認の文 5 です'));
});

test('欠けの知らせ: 同じ文を後の発言で言い直した時、その文の行が後の発言を指していても、前の発言の同じ文を「引いていない」と数えない。引いていない文は今までどおり出る', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const place = '売上は基幹の表にあります。', unit = '単位は千円です。', extra = '更新は毎朝です。';
  await appendHumanTurn(root, { quote: `${place}${unit}${extra}` });
  await appendHumanTurn(root, { quote: unit });
  // 「単位は千円です。」の行は最も新しい発言（2 通目）を指す。1 通目の同じ文は、引いた文として数える。
  await setFromFile(root, created.id, [{ item: 'B-04', quote: place }, { item: 'B-06', key: '単位', quote: unit }, { item: 'B-07', key: '更新', quote: extra }]);
  const items = (await manifestOf(root, created.id)).brief.items;
  assert.notEqual(items['B-04'][0].humanEntryId, items['B-06'][0].humanEntryId, '2 つの行は別の発言を指す');
  assert.deepEqual(lastLog(t).notQuoted, []);
  // 1 通目の文を 1 つ落とすと、その文だけが出る（言い直した文は出ない）。
  await removeIntakeBrief(root, { id: created.id, item: 'B-07', key: '更新' });
  await setFromFile(root, created.id, [{ item: 'B-04', quote: place }, { item: 'B-06', key: '単位', quote: unit }]);
  assert.deepEqual(lastLog(t).notQuoted, [{ rows: ['B-04'], count: 1, sentences: [extra] }]);
});

test('intake brief set --file と答えの旗は一緒に書けず、行ごとの決まりは旗の形と同じ理由で断られる', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const before = await ledgerText(root, created.id);
  await writeAnswers(root, created.id, [{ item: 'B-07', key: 'a', via: 'agent', answer: 'x' }]);
  for (const extra of [{ item: 'B-01' }, { quote: '引用' }, { via: 'agent' }, { answer: 'x' }, { key: 'k' }, { ask: '田中' }, { source: 'README.md' }, { actor: '田中' }]) {
    await assert.rejects(setIntakeBrief(root, { id: created.id, file: answersFile(created.id), ...extra }), /intake brief set の --file は、答えの旗（--\w+）と一緒には書けません（どちらか一方にします）。台帳は変えていません。/);
  }
  await assert.rejects(setFromFile(root, created.id, [
    { item: 'B-07', key: 'a', via: 'agent', answer: 'x', actor: '田中' },
    { item: 'B-02', via: 'agent', answer: 'x', quote: '引用' },
    { item: 'B-03', via: 'chat', answer: 'x' },
    { item: 'B-04', via: 'board', answer: 'x' },
    { item: 'B-05', via: 'agent', answer: 'x\u200B' },
    { item: 'B-06', key: 'k', via: 'agent', answer: '決まっている', ask: '田中' },
    { item: 'B-01', key: 'k', via: 'agent', answer: 'x' },
    { item: '無い項目', via: 'agent', answer: 'x' },
    { item: 'B-07', key: 'b', answer: 'x' },
  ]), error => {
    const text = error.message;
    assert.match(text, /9 行が断られました。台帳は変えていません。/);
    assert.match(text, /- 行 1（B-07「a」）: --via agent の記録は actor を agent として残します。人の名（田中）は付けられません/);
    assert.match(text, /- 行 2（B-02）: --quote は --via chat の時だけ指定できます/);
    assert.match(text, /- 行 3（B-03）: --via chat には、人が会話で言った言葉そのままの --quote が要ります/);
    assert.match(text, /- 行 4（B-04）: --via board は intake brief set では使えません/);
    assert.match(text, /- 行 5（B-05）: intake brief set の --answer に、頁に書けない字・見えない字があります/);
    assert.match(text, /- 行 6（B-06「k」）: --ask（聞く相手）は、答えが「分からない」「未定」「未確認」の時だけ指定できます/);
    assert.match(text, /- 行 7（B-01）: 目的（B-01）は 1 行だけの項目なので、--key は指定できません/);
    assert.match(text, /- 行 8（無い項目）: intake brief set の --item は骨子の項目の ID か名前です/);
    assert.match(text, /- 行 9（B-07「b」）: intake brief set には経路 --via（chat か agent）が要ります/);
    // 行ごとの理由は短い（使い方の長い文を行ごとに繰り返さない）。使い方は断りの文の最後に 1 回だけ出て、主の例は答えのファイルの形。
    const lines = text.split('\n');
    for (const line of lines.filter(entry => entry.startsWith('- 行 '))) assert.ok(!line.includes('使い方: ') && line.length < 200, line);
    assert.equal(text.split('使い方: ').length - 1, 1, '使い方は 1 回だけ');
    assert.match(lines.at(-1), /^使い方: 答えを docs\/product\/intake\/<依頼>\/answers\.json に JSON（\{ "rows": \[ \{ "item": "B-04", "quote": "人の言葉そのまま" \} \] \}）で書き、intake brief set --id <依頼> --file <そのパス> で記録します/);
    assert.equal(lines.at(-1).split('--quote "人の言葉そのまま"').length - 1, 1, '旗の形は控えの 1 つだけ');
    // 人の答えの決まりの文（行 2 の理由に付く長い文）も、行に繰り返さず、最後に 1 回だけ。
    assert.match(lines.at(-2), /^人の判断の問いは、人が言った言葉か、人に見せて了承された案だけを人の答えにする。/);
    assert.equal(text.split('人の判断の問いは、人が言った言葉か').length - 1, 1, '人の答えの決まりは 1 回だけ');
    assert.match(lines.at(-3), /^次の手: .+answers\.json を直して、同じコマンドを打ち直してください/);
    return true;
  });
  assert.equal(await ledgerText(root, created.id), before);
  // 記録済みの整理した骨子のファイルと、形の合わないファイルは断る（消さない）。
  await setRequired(root, created.id);
  const outlined = await ledgerText(root, created.id);
  await assert.rejects(setIntakeBrief(root, { id: created.id, file: `docs/product/intake/${created.id}/Outline.json` }), /整理した骨子として記録済みのファイル（.+outline\.json）は指定できません/);
  assert.ok(existsSync(join(root, 'docs/product/intake', created.id, 'outline.json')));
  await writeFile(join(root, answersFile(created.id)), '{ "rows": [ { "item": "B-04", "quote": "C:\\work にあります" } ] }');
  await assert.rejects(setIntakeBrief(root, { id: created.id, file: answersFile(created.id) }), /JSON として読めません.+人の言葉の中の \\ と " は、JSON の決まりで/);
  assert.equal(await ledgerText(root, created.id), outlined);
});

test('互換と上限: quoteKind の無い古い台帳でも intake brief show と骨子の合意の照らし直しが通り、quoteKind は骨子の版に入らない。40 行の記録で会話の記録を読むのは 1 回', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await setRequired(root, created.id);
  await agreeBriefAsHuman(root, created);
  const path = join(root, 'docs/product/intake', created.id, 'intake.json');
  const current = await manifestOf(root, created.id);
  const version = briefVersion(current);
  assert.equal(current.brief.items['B-01'][0].quoteKind, 'full');
  assert.equal((await readBriefAgreement(root, current)).state, 'valid');
  // 古い台帳（quoteKind の欄が無い）の形にする。
  await editJson(path, value => { for (const rows of Object.values(value.brief.items)) for (const row of rows) delete row.quoteKind; });
  const old = await manifestOf(root, created.id);
  assert.equal(briefVersion(old), version, 'quoteKind は版に入らない');
  assert.equal((await readBriefAgreement(root, old)).state, 'valid', '合意は古い扱いにならない');
  await assertBriefRowsVerified(root, old);
  const shown = await showIntakeBrief(root, { id: created.id });
  assert.equal(shown.items.find(item => item.id === 'B-01').rows[0].quoteKind, null, '無い行は記録なし');

  // 40 行のファイルの記録で、会話の記録の読み取りは 1 回。
  const second = await createBriefIntake(root, { ...REQUEST, title: '在庫の確認' });
  const sentences = Array.from({ length: 40 }, (_, at) => `語 ${at + 1} の意味は値 ${at + 1} です。`);
  await appendHumanTurn(root, { quote: sentences.join('\n') });
  await writeAnswers(root, second.id, sentences.map((quote, at) => ({ item: 'B-06', key: `語 ${at + 1}`, quote })));
  const scans = transcriptScanCount();
  await setIntakeBrief(root, { id: second.id, file: answersFile(second.id) });
  assert.equal(transcriptScanCount() - scans, 1);
  assert.equal(lastLog(t).recorded.length, 40);
  assert.deepEqual(lastLog(t).notQuoted, []);
  assert.equal((await manifestOf(root, second.id)).brief.items['B-06'].length, 40);
});

test('CLI の入口: intake brief set --id ID --file は行に依頼の ID とパスだけで記録でき、答えの旗と一緒の形は断る', async t => {
  const { root, run } = await installedProject(t);
  const made = JSON.parse(run('intake', 'create', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api').stdout);
  const id = made.intake.split('/').at(-2);
  await writeAnswers(root, id, [{ item: 'B-07', key: '異常の幅', via: 'agent', answer: '前年同月比で 2 割以上の落ち込み' }]);
  const mixed = run('intake', 'brief', 'set', '--id', id, '--file', answersFile(id), '--item', 'B-07');
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /--file は、答えの旗（--item）と一緒には書けません/);
  const set = run('intake', 'brief', 'set', '--id', id, '--file', answersFile(id));
  assert.equal(set.status, 0, set.stderr);
  const output = JSON.parse(set.stdout);
  assert.deepEqual(output.recorded, [{ row: 1, item: 'B-07', label: '仮定と未決', key: '異常の幅', via: 'agent', provenance: 'agent' }]);
  assert.equal(output.file.deleted, true);
  assert.ok(!existsSync(join(root, answersFile(id))));
});

test('CLI の入口: 人が 5 つの答えを 1 通で渡した発言から、6 行の答えのファイルを process として記録すると、台帳の引用は人の言葉と 1 字も違わず、引いていない文は無い。データの行の前の文を落とすと notQuoted に出る', async t => {
  const { root, run } = await installedProject(t);
  const made = JSON.parse(run('intake', 'create', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api').stdout);
  const id = made.intake.split('/').at(-2);
  // 人の 1 通の発言（番号つきの 5 つの答えを 1 行で）。
  const said = {
    purpose: '毎月の営業会議の前に、前の年より落ちている支社を見つけて、支社長に理由を聞いて対策を決めたいです。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。',
    width: '異常の幅は分からない。営業企画の佐藤さんに聞きます。',
    region: '地域は支社です。全国に8支社あります。',
    users: '営業責任者の私と、営業企画の3人です。毎月の営業会議の前と、週に1回の確認で見ます。',
    dataPlace: 'Databricks の sales.monthly_sales というテーブルにあります。', dataOwner: '管理は情報システムの田中さんです。',
    scope: '見るだけでよいです。支社長への連絡や対策の記録、原因の分析は今回は要りません。',
  };
  const message = `1. ${said.purpose}${said.width} 2. ${said.region} 3. ${said.users} 4. ${said.dataPlace}${said.dataOwner} 5. ${said.scope}`;
  await appendHumanTurn(root, { quote: message });
  const rows = dataQuote => [{ item: 'B-01', quote: said.purpose }, { item: 'B-02', quote: said.users }, { item: 'B-03', quote: said.scope }, { item: 'B-04', quote: dataQuote },
    { item: 'B-06', key: '地域', quote: said.region }, { item: 'B-07', key: '異常の幅', quote: said.width }];
  const quotesOf = async () => { const { items } = (await manifestOf(root, id)).brief; return ['B-01', 'B-02', 'B-03', 'B-04', 'B-06', 'B-07'].map(item => items[item][0].quote); };

  // (a)(b)(c) 6 行とも人の言葉の全部を引いた記録。
  await writeAnswers(root, id, rows(`${said.dataPlace}${said.dataOwner}`));
  const full = run('intake', 'brief', 'set', '--id', id, '--file', answersFile(id));
  assert.equal(full.status, 0, full.stderr);
  const output = JSON.parse(full.stdout);
  assert.equal(output.recorded.length, 6);
  assert.ok(output.recorded.every(row => row.via === 'chat' && row.provenance === 'human'), full.stdout);
  assert.deepEqual(await quotesOf(), [said.purpose, said.users, said.scope, `${said.dataPlace}${said.dataOwner}`, said.region, said.width], '台帳の引用は人の言葉と 1 字も違わない');
  assert.deepEqual(output.notQuoted, [], '人の答えの文は全部どれかの行に引かれている');
  assert.equal(output.notQuotedNote, undefined);
  assert.equal(output.file.deleted, true);
  assert.ok(!existsSync(join(root, answersFile(id))), '答えのファイルは記録の後に無い');

  // (d) データの行から前の文を落とした 6 行では、記録は通り、落とした文を知らせる。
  await writeAnswers(root, id, rows(said.dataOwner));
  const dropped = run('intake', 'brief', 'set', '--id', id, '--file', answersFile(id));
  assert.equal(dropped.status, 0, dropped.stderr);
  const second = JSON.parse(dropped.stdout);
  assert.equal(second.notQuoted.length, 1, dropped.stdout);
  assert.equal(second.notQuoted[0].count, 1);
  assert.equal(second.notQuoted[0].sentences.length, 1);
  assert.ok(second.notQuoted[0].sentences[0].endsWith(said.dataPlace), second.notQuoted[0].sentences[0]);
  assert.match(second.notQuotedNote, /どの行にも引いていない文が 1 個あります/);
  assert.equal((await quotesOf())[3], said.dataOwner);
});

test('骨子の 1 枚の中身（briefPagePlan）は台帳と整理した骨子だけから決まり、依頼の記録の無い作業記録・骨子の台帳の無い依頼では断る', async t => {
  const root = await project(t);
  await assert.rejects(briefPagePlan(root, 'no-such-session'), /骨子の台帳がありません/);
  const old = await createIntake(root, REQUEST);
  await assert.rejects(buildDecisionPage(root, { session: old.sessionId, gate: BRIEF_GATE }), /骨子の台帳がありません/);
  await assert.rejects(createApproval(root, { session: old.sessionId, gate: BRIEF_GATE, via: 'chat', quote: '合意します', check: ALL_OK }), /骨子の台帳がありません/);
});

// ---- 記録した答えを、会話の終わりの点検がもう一度求めない ----

const RECORDED_NOTE_TEXT = 'この答えは記録済み。判断の台帳（decision add）には要りません。';
const BRIEF_REPLY_LINES = ['1. 営業責任者が地域別の売上の落ち込みに早く気づけるようにしたいです。', '2. 営業責任者 3 人が毎週月曜の会議の前に使います。', '3. 今回は売上を見るだけにして、登録と通知はやりません。'];
const BRIEF_REPLY_ROWS = [{ item: 'B-01', quote: BRIEF_REPLY_LINES[0] }, { item: 'B-02', quote: BRIEF_REPLY_LINES[1] }, { item: 'B-03', quote: BRIEF_REPLY_LINES[2] }];
// 最初の問いに人が 1 通で答えた会話（provider ごとの記録の形）と、その会話の終わりの点検の入力。
async function answeredConversation(root, provider, lines) {
  const { transcriptPath } = await setupHumanConversation(root, [{ ai: '目的と、使う人と、今回やらない事を教えてください。' }, { human: lines.join('\n') }], { provider, session: 'conv-brief' });
  return provider === 'claude' ? { session_id: 'conv-brief', transcript_path: transcriptPath, cwd: root, hook_event_name: 'Stop', stop_hook_active: false }
    : { sessionId: 'conv-brief', transcriptPath, cwd: root };
}
const stopCheck = (root, input) => decisionStopReason(root, input, { env: {} });
// 依頼の作業記録の区切りが人の発言より後なので、候補が 1 件でも点検は止める（測った会話と同じ形）。
const STOPPED = /未整理の判断の候補が 1 件あります/;

test('骨子の台帳に丸ごと入った人の答えは、会話の終わりの点検の候補にならない（Claude Code と Copilot。答えのファイルの形）。記録の出力に「記録済み」の 1 文が出る', async t => {
  for (const provider of ['claude', 'copilot']) {
    // 比べる相手: 記録していなければ候補になる。
    const plain = await project(t);
    await createBriefIntake(plain, REQUEST);
    assert.match(await stopCheck(plain, await answeredConversation(plain, provider, BRIEF_REPLY_LINES)), STOPPED, `${provider}: 記録していない答えは候補になり、点検で止まる`);
    assert.equal((await pendingCandidates(plain)).length, 1);
    const root = await project(t);
    const created = await createBriefIntake(root, REQUEST);
    const input = await answeredConversation(root, provider, BRIEF_REPLY_LINES);
    await setFromFile(root, created.id, BRIEF_REPLY_ROWS);
    assert.equal(lastLog(t).decisionNote, RECORDED_NOTE_TEXT, `${provider}: 出力に 1 文`);
    assert.deepEqual(lastLog(t).notQuoted, []);
    assert.equal(await stopCheck(root, input), null, `${provider}: 点検で止まらない`);
    assert.deepEqual(await pendingCandidates(root), [], `${provider}: 候補にならない`);
  }
});

test('答えのほかに記録していない決定が混ざる発言・引用が発言の一部だけの発言は、今までどおり候補になる。残りを記録すると片付く（旗の形）', async t => {
  for (const provider of ['claude', 'copilot']) {
    const extra = 'あと、承認は部長も必要です。';
    const root = await project(t);
    const created = await createBriefIntake(root, REQUEST);
    const input = await answeredConversation(root, provider, [...BRIEF_REPLY_LINES, extra]);
    await setFromFile(root, created.id, BRIEF_REPLY_ROWS);
    assert.equal(lastLog(t).decisionNote, undefined, `${provider}: 記録していない決定がある時は「記録済み」と言わない`);
    assert.deepEqual(lastLog(t).notQuoted.flatMap(entry => entry.sentences), [extra]);
    assert.match(await stopCheck(root, input), STOPPED);
    assert.equal((await pendingCandidates(root)).length, 1, `${provider}: 今までどおり候補になる`);
    // 残りの文を旗の形で記録すると、発言の全部が台帳に入り、次の点検で候補が片付く。
    await setIntakeBrief(root, { id: created.id, item: 'B-07', key: '承認の経路', via: 'chat', quote: extra });
    assert.equal(lastLog(t).decisionNote, RECORDED_NOTE_TEXT);
    assert.equal(await stopCheck(root, input), null);
    assert.deepEqual(await pendingCandidates(root), [], `${provider}: 残りを記録したら片付く`);
    // 引用が発言の一部（3 行のうち 2 行）だけ。
    const part = await project(t);
    const partCreated = await createBriefIntake(part, REQUEST);
    const partInput = await answeredConversation(part, provider, BRIEF_REPLY_LINES);
    await setFromFile(part, partCreated.id, BRIEF_REPLY_ROWS.slice(0, 2));
    assert.equal(lastLog(t).decisionNote, undefined);
    assert.match(await stopCheck(part, partInput), STOPPED);
    assert.equal((await pendingCandidates(part)).length, 1, `${provider}: 引用が一部だけの時は候補になる`);
  }
});

test('骨子の台帳への記録に失敗した時は印を付けず、候補が残る。AI の補いだけの記録では「記録済み」と言わない', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const input = await answeredConversation(root, 'claude', BRIEF_REPLY_LINES);
  await assert.rejects(setFromFile(root, created.id, [...BRIEF_REPLY_ROWS.slice(0, 2), { item: 'B-03', quote: '会話に無い言葉です。' }]), /台帳は変えていません/);
  assert.equal(existsSync(join(root, '.harness/runtime/decisions/recorded')), false, '印を書かない');
  assert.match(await stopCheck(root, input), STOPPED);
  assert.equal((await pendingCandidates(root)).length, 1);
  await setIntakeBrief(root, { id: created.id, item: 'B-07', key: '異常の幅', via: 'agent', answer: '前年同月比で 2 割以上の落ち込みを異常とする' });
  assert.equal(lastLog(t).decisionNote, undefined);
  assert.equal(existsSync(join(root, '.harness/runtime/decisions/recorded')), false);
});

test('intake create の出力に、答えのファイルの行の決まり（1 項目 1 行）が出る。同じ項目の 2 行は今までどおり断る', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const output = JSON.parse(console.log.mock.calls.find(call => { try { return JSON.parse(call.arguments[0]).stage === 'brief'; } catch { return false; } }).arguments[0]);
  assert.match(output.briefRows, /1 項目 1 行/);
  assert.match(output.briefRows, /同じ項目を 2 行書くと断る/);
  assert.match(output.briefRows, /やること・やらないことは同じ行に書く/);
  for (const item of BRIEF_ITEMS) assert.ok(output.briefRows.includes(item.id), `${item.id} が、1 行だけの項目か行を複数持てる項目のどちらかに出る`);
  await answeredConversation(root, 'claude', BRIEF_REPLY_LINES);
  const before = await ledgerText(root, created.id);
  await assert.rejects(setFromFile(root, created.id, [BRIEF_REPLY_ROWS[0], { item: 'B-03', quote: BRIEF_REPLY_LINES[1] }, BRIEF_REPLY_ROWS[2]]), /行 3: 行 2 と同じ行き先（B-03）です。同じ行き先は 1 行にまとめます。/);
  assert.equal(await ledgerText(root, created.id), before, '台帳は変わらない');
});

test('CLI の入口: どのコマンドでも --help・-h は、そのコマンドの説明の行だけを出して終了 0。何も実行せず、ファイルを書かない。無いコマンドは全体の説明と断りで終了 1', async t => {
  const { root, run } = await installedProject(t);
  const snapshot = async () => (await readdir(root, { recursive: true })).filter(name => !name.startsWith(`tools${sep}`) && !name.startsWith(`harness${sep}`)).sort();
  const before = await snapshot();
  const full = run('--help');
  assert.equal(full.status, 0, full.stderr);
  // 1 語目だけ: そのコマンドの行の全部。ほかのコマンドの行は出ない。
  const intake = run('intake', '--help');
  assert.equal(intake.status, 0, intake.stderr);
  assert.match(intake.stdout, /^intake の使い方/);
  assert.match(intake.stdout, /^ {2}intake create --title TITLE/m);
  assert.match(intake.stdout, /^ {2}intake brief set --id ID --file/m);
  assert.doesNotMatch(intake.stdout, /^ {2}(?!intake )\S/m, 'ほかのコマンドの行は出ない');
  assert.ok(intake.stdout.length < full.stdout.length / 2, '全体の説明より短い');
  // 2 語目まで: その行と、続きの行。
  const checkpoint = run('session', 'checkpoint', '--help');
  assert.equal(checkpoint.status, 0, checkpoint.stderr);
  assert.match(checkpoint.stdout, /^session checkpoint の使い方/);
  assert.match(checkpoint.stdout, /^ {2}session checkpoint --id ID --summary TEXT --next TEXT/m);
  assert.match(checkpoint.stdout, /\[--blocker TEXT\]/, '続きの行も出る');
  assert.doesNotMatch(checkpoint.stdout, /^ {2}session (?!checkpoint )/m);
  assert.doesNotMatch(checkpoint.stderr, /Specify --id/);
  // 書くコマンドに付けても実行しない（引数がそろっていても）。
  for (const args of [['intake', 'create', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api', '--help'], ['intake', 'create', '-h', '--title', TITLE, '--summary', SUMMARY],
    ['log', '--summary', '説明を見る', '--help'], ['session', 'start', '--title', '説明', '--intent', 'define', '--objective', '説明を見る', '-h'], ['decision', 'skip', '--reason', '説明を見る', '--help'], ['check', '-h']]) {
    const result = run(...args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`^${args[0]}(?: ${args[1]})? の使い方`), args.join(' '));
    assert.equal(result.stderr, '', args.join(' '));
  }
  // 当たる行が無い: 全体の説明と断りの文で終了 1。
  const unknown = run('nosuch', 'thing', '--help');
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stdout, full.stdout, '全体の説明を出す');
  assert.match(unknown.stderr, /そのコマンドはありません: nosuch/);
  assert.deepEqual(await snapshot(), before, '説明を見るだけでは、案件のファイルは 1 つも増えも減りもしない');
  // 旗の直後の --help・-h は、説明の求めか旗の値かを見分けられない: 本体を動かさず、説明と断りの文を stderr に出して終了 1（成功と返さない）。
  for (const args of [['log', '--summary', '--help'], ['log', '--summary', '-h'], ['approval', 'page', '--session', 'none', '--gate', 'brief', '--write', '-h'],
    ['intake', 'brief', 'set', '--id', 'none', '--item', '目的', '--via', 'agent', '--answer', '-h'], ['session', 'start', '--title', '説明', '--intent', 'define', '--objective', '--help'], ['check', '--strict', '--help']]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '', `${args.join(' ')}: stdout には何も出さない`);
    assert.match(result.stderr, new RegExp(`^${args[0]}(?: ${args[1]})? の使い方`), args.join(' '));
    assert.match(result.stderr, /旗の直後の --help・-h は値と区別できないので、何も実行していない。説明はコマンドのすぐ後に --help/, args.join(' '));
    assert.equal(result.stderr.split('Harness error:').length, 2, `${args.join(' ')}: 本体の断りの文は出ない（本体は走っていない）`);
  }
  assert.deepEqual(await snapshot(), before, '旗の直後の --help・-h でも、案件のファイルは 1 つも増えも減りもしない');
  // 値を = で渡した時（--summary=-h）は旗の値で、説明の求めではない（本体が動く）。
  const inline = run('intake', 'brief', 'set', '--id', 'none', '--item', '目的', '--via', 'agent', '--answer=-h');
  assert.equal(inline.status, 1, '依頼が無いので、コマンドの本体が断る');
  assert.doesNotMatch(inline.stderr, /の使い方|旗の直後/);
  // 準備（setup）も同じ分岐を通る: 説明の求めは、どのコマンドの分岐よりも先に見る（試験では準備を走らせず、入口の順を読む）。
  const source = await readFile(join(repository, 'tools/harness.mjs'), 'utf8');
  const dispatch = source.slice(source.indexOf('const wantsCommandHelp ='));
  assert.match(dispatch, /^const wantsCommandHelp = [^\n]*helpRequested\(process\.argv\.slice\(3\)\);\ntry \{\n {2}if \(wantsCommandHelp === "clear"\) \{ if \(!commandHelp\(process\.argv\.slice\(2\)\)\) process\.exitCode = 1; \}\n {2}else if \(wantsCommandHelp === "after-flag"\) \{\n[^}]*process\.exitCode = 1;\n {2}\}\n {2}else if \(command === "setup"\)/);
  assert.match(source, /function helpRequested\(args\) \{\n[^}]*return "none";\n[^}]*\? "after-flag" : "clear";\n\}/, '説明の求めがあれば、戻り値は none 以外（準備の分岐へ進まない）');
  assert.equal(source.split('command === "setup"').length, 2, '準備の分岐は 1 つだけで、説明の求めの後ろにある');
  assert.match(full.stdout, /^ {2}setup \[--project-name NAME\]/m, '準備の説明の行がある（setup --help はこの行を出す）');
});

// ---- 台帳から人の言葉が消えた時（remove・置き換え） ----

const MONTHLY_Q = '集計の単位は日次と月次のどちらにしますか？';
const MONTHLY = '月次にしてください。';
// 人の答えを台帳に記録した会話（記録済みの印が付いている）。turns を足すと、後のターンの形になる。
async function recordedAnswer(t, provider, { laterTurn = false } = {}) {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const turns = [{ ai: MONTHLY_Q }, { human: MONTHLY }];
  const input = async (all) => {
    const { transcriptPath } = await setupHumanConversation(root, all, { provider, session: 'conv-brief' });
    return provider === 'claude' ? { session_id: 'conv-brief', transcript_path: transcriptPath, cwd: root, hook_event_name: 'Stop', stop_hook_active: false } : { sessionId: 'conv-brief', transcriptPath, cwd: root };
  };
  let stopInput = await input(turns);
  await setIntakeBrief(root, { id: created.id, item: 'B-01', via: 'chat', quote: MONTHLY });
  assert.equal(lastLog(t).decisionNote, RECORDED_NOTE_TEXT);
  if (laterTurn) {
    assert.equal(await stopCheck(root, stopInput), null, '記録したターンの点検は止まらない');
    assert.deepEqual(await pendingCandidates(root), []);
  }
  return { root, created, stopInput, laterTurn };
}
// 消した後の点検。後のターンの形では、点検の入力は同じ会話の記録（人の新しい発言は無い）。
async function assertBackToCandidate(t, { root, stopInput }, label) {
  const output = lastLog(t);
  assert.equal(output.lostHumanWords.length, 1, label);
  assert.deepEqual(output.lostHumanWords[0].words, [MONTHLY], `${label}: 消えた言葉を出力に出す`);
  assert.match(output.lostHumanWords[0].candidate, /^C-\d{8}-[0-9a-f]{6}$/);
  assert.match(output.lostHumanWordsNote, /人の言葉が台帳から消えた。判断の台帳に残す（別の決定なら decision add [^）]*）か、残さない理由を書く（言い直しなら decision skip [^）]*）。候補: C-/);
  assert.ok(output.lostHumanWordsNote.includes(output.lostHumanWords[0].candidate));
  assert.deepEqual((await pendingCandidates(root)).map(item => item.id), [output.lostHumanWords[0].candidate], `${label}: 点検を待たずに、未整理の候補に戻っている`);
  await stopCheck(root, stopInput);
  assert.equal((await pendingCandidates(root)).length, 1, `${label}: 点検の後も候補が残る`);
  assert.deepEqual(JSON.parse(await readFile(join(root, '.harness/runtime/decisions/recorded', (await readdir(join(root, '.harness/runtime/decisions/recorded')))[0]), 'utf8')).entries, [], `${label}: 記録済みの印は外れている`);
}

test('intake brief remove と、AI の補い・資料での置き換えで台帳から人の言葉が消えた時は、印を外して未整理の候補に戻し、消えた言葉と候補の番号を出力に出す（同じターン・後のターン。Claude Code と Copilot）', async t => {
  for (const provider of ['claude', 'copilot']) {
    for (const laterTurn of [false, true]) {
      const label = `${provider}・${laterTurn ? '後のターン' : '同じターン'}`;
      const removed = await recordedAnswer(t, provider, { laterTurn });
      await removeIntakeBrief(removed.root, { id: removed.created.id, item: 'B-01' });
      await assertBackToCandidate(t, removed, `${label}・remove`);
      const replaced = await recordedAnswer(t, provider, { laterTurn });
      await setIntakeBrief(replaced.root, { id: replaced.created.id, item: 'B-01', via: 'agent', answer: '日次で集計する' });
      await assertBackToCandidate(t, replaced, `${label}・AI の補いでの置き換え`);
      assert.equal(lastLog(t).decisionNote, undefined);
    }
  }
  // 答えのファイルでの置き換えも同じ。
  const filed = await recordedAnswer(t, 'claude');
  await setFromFile(filed.root, filed.created.id, [{ item: 'B-01', via: 'agent', answer: '日次で集計する' }]);
  await assertBackToCandidate(t, filed, '答えのファイルでの置き換え');
  // 行を複数持つ項目（key つき）の remove と、同じ key の置き換えも同じ。
  for (const how of ['remove', 'replace']) {
    const root = await project(t);
    const created = await createBriefIntake(root, REQUEST);
    const { transcriptPath } = await setupHumanConversation(root, [{ ai: MONTHLY_Q }, { human: MONTHLY }], { session: 'conv-brief' });
    await setIntakeBrief(root, { id: created.id, item: 'B-07', key: '集計の単位', via: 'chat', quote: MONTHLY });
    if (how === 'remove') await removeIntakeBrief(root, { id: created.id, item: 'B-07', key: '集計の単位' });
    else await setIntakeBrief(root, { id: created.id, item: 'B-07', key: '集計の単位', via: 'agent', answer: '日次で集計する' });
    await assertBackToCandidate(t, { root, stopInput: { session_id: 'conv-brief', transcript_path: transcriptPath, cwd: root, hook_event_name: 'Stop', stop_hook_active: false } }, `B-07・${how}`);
  }
});

test('人の別の発言での置き換えも、前の言葉を候補に戻す（言い直しは skip の 1 回で片付く）。同じ引用の記録し直し・同じ文を引く行が残る時は何も変えない。同じ発言の別の文への置き換えで消えた文は候補に戻す', async t => {
  // 言い直し: 道具は別の決定と見分けないので、前の言葉を候補に戻す。新しい発言の側には印が付く。
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const { transcriptPath } = await setupHumanConversation(root, [{ ai: MONTHLY_Q }, { human: MONTHLY }, { ai: '月次で集計します。' }, { human: 'やはり週次にしてください。' }], { session: 'conv-brief' });
  const input = { session_id: 'conv-brief', transcript_path: transcriptPath, cwd: root, hook_event_name: 'Stop', stop_hook_active: false };
  await setIntakeBrief(root, { id: created.id, item: 'B-01', via: 'chat', quote: MONTHLY });
  await setIntakeBrief(root, { id: created.id, item: 'B-01', via: 'chat', quote: 'やはり週次にしてください。' });
  const restated = lastLog(t);
  assert.deepEqual([restated.restated, restated.restatedNote], [undefined, undefined], '言い直しだけの欄は無い（出力の文は 1 つ）');
  assert.deepEqual(restated.lostHumanWords.map(entry => [entry.rows, entry.words]), [[['B-01'], [MONTHLY]]]);
  assert.match(restated.lostHumanWordsNote, /（別の決定なら decision add [^）]*--candidate <番号>）か、残さない理由を書く（言い直しなら decision skip --candidate <番号> --reason "言い直し"）。候補: C-/);
  assert.equal(restated.decisionNote, RECORDED_NOTE_TEXT, '新しい発言は記録済み');
  assert.match(await stopCheck(root, input), STOPPED);
  assert.deepEqual((await pendingCandidates(root)).map(item => item.id), [restated.lostHumanWords[0].candidate]);
  // 言い直しは、案内のとおりの skip の 1 回で片付く。
  await skipDecision(root, { reason: '言い直し', candidate: restated.lostHumanWords[0].candidate });
  assert.deepEqual(await pendingCandidates(root), []);
  // 同じ引用の記録し直し。
  await setIntakeBrief(root, { id: created.id, item: 'B-01', via: 'chat', quote: 'やはり週次にしてください。' });
  assert.deepEqual([lastLog(t).lostHumanWords, lastLog(t).restated, lastLog(t).decisionNote], [undefined, undefined, RECORDED_NOTE_TEXT]);
  assert.deepEqual(await pendingCandidates(root), []);
  // 同じ文を引く行がほかに残っている時は、消しても人の言葉は台帳に残る。
  const twice = await recordedAnswer(t, 'claude');
  await setIntakeBrief(twice.root, { id: twice.created.id, item: 'B-07', key: '集計の単位', via: 'chat', quote: MONTHLY });
  await removeIntakeBrief(twice.root, { id: twice.created.id, item: 'B-01' });
  assert.equal(lastLog(t).lostHumanWords, undefined);
  assert.equal(await stopCheck(twice.root, twice.stopInput), null);
  assert.deepEqual(await pendingCandidates(twice.root), []);
  // 同じ発言の別の文で置き換えた: 消えた文は台帳のどこにも無いので、候補に戻す。
  const part = await project(t);
  const partCreated = await createBriefIntake(part, REQUEST);
  const said = ['月次にしてください。', '部門別に見ます。'];
  const talk = await setupHumanConversation(part, [{ ai: MONTHLY_Q }, { human: said.join('\n') }], { session: 'conv-brief' });
  await setFromFile(part, partCreated.id, [{ item: 'B-01', quote: said[0] }, { item: 'B-02', quote: said[1] }]);
  assert.equal(lastLog(t).decisionNote, RECORDED_NOTE_TEXT);
  await setIntakeBrief(part, { id: partCreated.id, item: 'B-01', via: 'chat', quote: said[1] });
  assert.deepEqual(lastLog(t).lostHumanWords.map(entry => entry.words), [[said[0]]]);
  assert.equal(lastLog(t).decisionNote, undefined);
  assert.match(await stopCheck(part, { session_id: 'conv-brief', transcript_path: talk.transcriptPath, cwd: part, hook_event_name: 'Stop', stop_hook_active: false }), STOPPED);
  // AI の補い・資料の行を消した時は、人の言葉は消えていない。
  await setIntakeBrief(part, { id: partCreated.id, item: 'B-07', key: '異常の幅', via: 'agent', answer: '2 割以上の落ち込み' });
  await removeIntakeBrief(part, { id: partCreated.id, item: 'B-07', key: '異常の幅' });
  assert.equal(lastLog(t).lostHumanWords, undefined);
});

test('引用に入らなかった文が問いの形だけでも、記録済みにしない（1 行目だけを引いた発言は、今までどおり候補になる）', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const { transcriptPath } = await setupHumanConversation(root, [{ ai: '骨子を作ります。' }, { human: `${MONTHLY}\n集計は粗利だけに絞ります。問題ありますか？` }], { session: 'conv-brief' });
  await setIntakeBrief(root, { id: created.id, item: 'B-01', via: 'chat', quote: MONTHLY });
  assert.equal(lastLog(t).decisionNote, undefined);
  assert.equal(existsSync(join(root, '.harness/runtime/decisions/recorded')), false);
  assert.match(await stopCheck(root, { session_id: 'conv-brief', transcript_path: transcriptPath, cwd: root, hook_event_name: 'Stop', stop_hook_active: false }), STOPPED);
});

test('別の事を決めた発言で同じ項目を置き換えた時、前の決定が候補に残る（同じターン・後のターン。Claude Code と Copilot）', async t => {
  const first = '売上訂正を登録できるようにしてください。';
  const second = '部門長は自分の部門だけ見るようにしてください。';
  for (const provider of ['claude', 'copilot']) {
    for (const laterTurn of [false, true]) {
      const label = `${provider}・${laterTurn ? '後のターン' : '同じターン'}`;
      const root = await project(t);
      const created = await createBriefIntake(root, REQUEST);
      // 会話の記録の行は 1 回だけ作り、後のターンは同じ記録に書き足す（発言の識別子を変えない）。
      const lines = transcriptLines(provider, [{ ai: '今回の範囲を教えてください。' }, { human: first }, { ai: 'ほかにありますか？' }, { human: second }]);
      const input = async count => {
        const transcriptPath = await writeTranscript(root, lines.slice(0, count), { name: provider === 'claude' ? 'claude.jsonl' : 'events.jsonl' });
        await writeConversationPointer(root, transcriptPath, { provider, session: 'conv-brief' });
        return provider === 'claude' ? { session_id: 'conv-brief', transcript_path: transcriptPath, cwd: root, hook_event_name: 'Stop', stop_hook_active: false } : { sessionId: 'conv-brief', transcriptPath, cwd: root };
      };
      let stopInput = await input(laterTurn ? 2 : 4);
      await setIntakeBrief(root, { id: created.id, item: 'B-03', via: 'chat', quote: first });
      if (laterTurn) {
        assert.equal(await stopCheck(root, stopInput), null, label);
        stopInput = await input(4);
      }
      await setIntakeBrief(root, { id: created.id, item: 'B-03', via: 'chat', quote: second });
      const output = lastLog(t);
      assert.deepEqual(output.lostHumanWords.map(entry => entry.words), [[first]], `${label}: 消えた言葉が出力に出る`);
      assert.equal(output.decisionNote, RECORDED_NOTE_TEXT, `${label}: 新しい発言は記録済み`);
      assert.equal(JSON.stringify((await manifestOf(root, created.id)).brief).includes(first), false, `${label}: 前の決定は台帳に無い`);
      await stopCheck(root, stopInput);
      const pending = await pendingCandidates(root);
      assert.deepEqual(pending.map(item => item.id), [output.lostHumanWords[0].candidate], `${label}: 前の決定が候補に残る`);
      // 別の決定は、案内のとおり decision add で残せる。
      const record = await addDecision(root, { kind: 'decision', summary: '売上訂正を登録できるようにする。', quote: first, candidate: pending[0].id }, { env: {} });
      assert.deepEqual(record.candidates, [pending[0].id]);
      assert.deepEqual(await pendingCandidates(root), []);
    }
  }
});

test('台帳から人の言葉が消えたのに候補に戻せない時（候補の置き場を別の処理が使用中）は、消えた言葉を出力に出して終了コードを 1 にする', async t => {
  const { root, created } = await recordedAnswer(t, 'claude');
  // 候補のファイルの錠を、生きている別の処理の物として先に置く。
  const lock = join(root, '.harness/runtime/decisions/candidates.jsonl.lock');
  await mkdir(join(root, '.harness/runtime/decisions'), { recursive: true });
  await writeFile(lock, JSON.stringify({ pid: process.pid, host: hostname(), createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), token: 'held-by-test' }));
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  await removeIntakeBrief(root, { id: created.id, item: 'B-01' });
  const output = lastLog(t);
  assert.equal(output.removed, 'B-01', '台帳は書かれ、出力も出る');
  assert.deepEqual(output.lostHumanWords, [{ rows: ['B-01'], words: [MONTHLY], candidate: null }]);
  assert.equal(output.lostHumanWordsNote, undefined);
  assert.match(output.lostHumanWordsFailed, /人の言葉が台帳から消えたが、候補に戻せなかった。言葉は 「月次にしてください。」。decision add /);
  assert.equal(process.exitCode, 1, '終了コードは 1');
  process.exitCode = before;
  await rm(lock, { force: true });
  assert.deepEqual(await pendingCandidates(root), [], '候補は作られていない（出力が唯一の知らせ）');
});
