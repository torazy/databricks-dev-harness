// 骨子の 1 枚の作り直し（AI の整理と根拠を分ける・頁で選んで答える・貼られた答えを道具が読む・合意した整理を展開に入れる）の試験。
// 受入条件 AC-15〜AC-19（要件「要件定義は骨子を人と決めてから文書にする」）と、道具の入口（intake brief outline・--answer を省く・--from-reply）。
// 一時の案件で行う。会話の記録は合成（本文は架空。題材は人が了承した見本と同じ）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import process from 'node:process';
import { createApproval } from '../tools/lib/approval.mjs';
import { BRIEF_PAGE_CSP, BRIEF_PAGE_SCRIPT_SHA256, BRIEF_PAGE_SCRIPT_TEXT, buildDecisionPage, renderDecisionPageHtml, writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { BRIEF_GATE, BRIEF_ITEMS, BRIEF_OUTLINE_MISSING_CODE, briefNextStep, briefStatus, briefVersion, readBriefAgreement, writtenBeforeBrief } from '../tools/lib/intake-brief.mjs';
import { normalizeOutline, OUTLINE_ASK_LABEL, OUTLINE_LIMITS } from '../tools/lib/intake-brief-outline.mjs';
import { BRIEF_REPLY_AGREE, BRIEF_REPLY_ITEM_SEPARATOR, hasBriefReply, judgeBriefReply, parseBriefReply } from '../tools/lib/intake-brief-reply.mjs';
import { expandIntake, setIntakeBrief, setIntakeBriefOutline, showIntakeBrief, showIntakeBriefOutline } from '../tools/lib/intake.mjs';
import { answerGate, decisionPageData, gateActions } from '../tools/lib/project-board-gates.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { BRIEF_CONCERN_ASPECTS, briefChoiceValue, isAiAdded } from '../tools/lib/requirements-weight.mjs';
import * as outlineModule from '../tools/lib/intake-brief-outline.mjs';
import { validateSchema } from '../tools/lib/schema.mjs';
import { claudeAssistant, claudeHuman, transcriptLines, writeConversationPointer, writeTranscript } from './helpers/human-route-fixture.mjs';
import { decisionStopReason, pendingCandidates } from '../tools/lib/decision-ledger.mjs';
import { appendHumanTurn, approveAsHuman, BRIEF_ANSWERS, BRIEF_SHOWN_AT, chatTranscriptPath, createBriefIntake, fillRequirementTemplate, setBriefAsHuman } from './helpers/intake-human.mjs';
import { answerSheet, outlineFileOf, recordOutline, recordSampleBrief, SAMPLE_ITEM_IDS, SAMPLE_OUTLINE, SAMPLE_REQUEST, SAMPLE_WORDS, sheetDom } from './helpers/intake-brief-sample.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const SET = 'docs/product/requirements';
const temporaryBase = await realpath(tmpdir());
const approvalSchema = JSON.parse(await readFile(new URL('../harness/schemas/approval.schema.json', import.meta.url), 'utf8'));

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-brief-sheet-'));
  // 人の会話から CLI を打つ時の環境（駆動役・ループの環境変数を外す。試験の後に戻す）。
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-brief-sheet-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: SAMPLE_REQUEST.title }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
// 入れた CLI を持つ案件（CLI の入口と board の道の試験）。
async function installedProject(t) {
  const root = await project(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !AUTONOMOUS_ENV_KEYS.includes(key)));
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env });
  return { root, run };
}
const manifestPathOf = (root, id) => join(root, 'docs/product/intake', id, 'intake.json');
const manifestOf = async (root, id) => JSON.parse(await readFile(manifestPathOf(root, id), 'utf8'));
const receiptPath = (root, manifest) => join(root, 'work/approvals', manifest.sessionId, 'brief.json');
const filesIn = async (root, directory) => readdir(join(root, directory), { recursive: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
const lastLog = () => JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
const section = (html, heading) => { const from = html.indexOf(`<h2>${heading}`); assert.ok(from >= 0, `節「${heading}」がある`); const to = html.indexOf('<h2>', from + 1); return html.slice(from, to < 0 ? undefined : to); };

// 見本の題材で、根拠と整理した骨子を記録した依頼（頁はまだ作らない）。
async function sampleIntake(t, options = {}) {
  const root = await project(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  await recordSampleBrief(root, created, options);
  return { root, created, options: { session: created.sessionId, gate: BRIEF_GATE } };
}
// 頁を作り（見せた時刻は合成の会話より前）、HTML と頁の script が読む物を返す。
async function shownSheet(root, options, now = BRIEF_SHOWN_AT) {
  const written = await writeDecisionPage(root, options, { now });
  const html = await readFile(join(root, written.path), 'utf8');
  return { written, html, dom: sheetDom(html) };
}
// 人が、頁の「答えをまとめる」でできた文を会話に貼る。
const paste = (root, text) => appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。頁で選んで、答えをまとめて、会話に貼ってください。', quote: text });
const fromReply = (root, options) => createApproval(root, { ...options, via: 'chat', from_reply: true });
// 頁の「答えをまとめる」でできる文は、改行の無い 1 行（項目の区切りは「 ｜ 」）。SEP はその区切り、asLines は項目ごとに行を分けた前の形（今も読める）。
const SEP = BRIEF_REPLY_ITEM_SEPARATOR;
const asLines = text => text.split(SEP).join('\n');
// 会話の記録の、一番新しい人の発言の時刻。
const lastHumanAt = async root => (await readFile(chatTranscriptPath(root), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(line => line.type === 'user').at(-1).timestamp;
// 一番新しい人の発言の少し後の時刻（合成の会話の発言は 1 秒おき。次の発言より前）。頁の作り直し・board の差し戻しを、会話の発言の間に置く。
const justAfterLastHuman = async root => new Date(Date.parse(await lastHumanAt(root)) + 500).toISOString();
// 見本の整理した骨子から、台帳の行の言い直し（open の item つきの 1 件）を除いた物（台帳にその「分からない」の行が無い段で記録する時の形）。
const SAMPLE_OUTLINE_PLAIN = Object.freeze({ ...SAMPLE_OUTLINE, open: SAMPLE_OUTLINE.open.filter(entry => !entry.item) });

// ---- 整理した骨子（intake brief outline）: 形・上限・置き場・版 ----

test('整理した骨子の形: 必須（headline・flow の 4 つ・scope.in）と上限を確かめ、合わない所を 1 件ずつ言う。仮定と気になった点の ID は並びの順に道具が振る', () => {
  assert.deepEqual(normalizeOutline(SAMPLE_OUTLINE).problems, []);
  const problemsOf = change => { const outline = structuredClone(SAMPLE_OUTLINE); change(outline); return normalizeOutline(outline).problems.join('\n'); };
  assert.match(normalizeOutline([]).problems[0], /JSON のオブジェクト/);
  const empty = normalizeOutline({});
  assert.equal(empty.outline, null);
  assert.equal(empty.problems.length, 3, '無い必須の物を 1 件ずつ言う');
  assert.match(empty.problems.join('\n'), /headline（ひとことで言うと）: 必須です[\s\S]*flow（使われ方）: 必須です[\s\S]*scope（今回やること・やらないこと）: 必須です/);
  const L = OUTLINE_LIMITS;
  assert.deepEqual([L.headline, L.flow, L.sketchColumns, L.sketchRows, L.scope, L.assumptions, L.concerns, L.optionsMin, L.optionsMax, L.open], [400, 80, 6, 6, 8, 7, 3, 2, 4, 7], '上限は仕様の値');
  for (const [label, change, pattern] of [
    ['headline が長い', o => { o.headline = 'あ'.repeat(401); }, /headline（ひとことで言うと）: 400 字までです（今は 401 字）/],
    ['flow の句が長い', o => { o.flow.when = 'い'.repeat(81); }, /flow\.when（いつ）: 80 字までです/],
    ['flow の句が無い', o => { delete o.flow.decides; }, /flow\.decides（何を決める）: 必須です/],
    ['あら絵が 7 列', o => { o.sketch.columns = ['1', '2', '3', '4', '5', '6', '7']; o.sketch.rows = [['1', '2', '3', '4', '5', '6', '7']]; }, /sketch\.columns（列の名前）: 6 件までです/],
    ['あら絵が 7 行', o => { o.sketch.rows = Array.from({ length: 7 }, () => ['a', 'b', 'c', 'd', 'e']); }, /sketch\.rows（行）: 6 件までです/],
    ['あら絵の行の列の数が違う', o => { o.sketch.rows[0] = ['a']; }, /sketch\.rows\[0\]: 列の数（5）と同じ数の文を書きます/],
    ['やることが空', o => { o.scope.in = []; }, /scope\.in（やること）: 1 件以上要ります/],
    ['やることが 9 件', o => { o.scope.in = Array.from({ length: 9 }, (_, i) => `やること ${i}`); }, /scope\.in（やること）: 8 件までです/],
    ['仮定が 8 件', o => { o.assumptions = Array.from({ length: 8 }, (_, i) => ({ text: `仮定 ${i}`, why: '理由' })); }, /assumptions（AI が置いた仮定）: 7 件までです/],
    ['仮定に置いた理由が無い', o => { delete o.assumptions[0].why; }, /assumptions\[0\]\.why（置いた理由）: 必須です/],
    ['気になった点が 4 件', o => { o.concerns = Array.from({ length: 4 }, (_, i) => ({ question: `問い ${i}`, options: [{ label: 'a' }, { label: 'b' }] })); }, /concerns（AI が気になった点）: 3 件までです/],
    ['選択肢が 1 件', o => { o.concerns[0].options = [{ label: 'a' }]; }, /concerns\[0\]\.options: 選択肢は 2〜4 件です（今は 1 件/],
    ['選択肢が 5 件', o => { o.concerns[0].options = ['a', 'b', 'c', 'd', 'e'].map(label => ({ label })); }, /concerns\[0\]\.options: 選択肢は 2〜4 件です（今は 5 件/],
    ['選択肢の文が同じ', o => { o.concerns[0].options = [{ label: 'a' }, { label: 'a' }]; }, /同じ文の選択肢があります/],
    ['道具が足す選択肢を書いた', o => { o.concerns[0].options[1].label = OUTLINE_ASK_LABEL; }, /道具が最後に足すので、書きません/],
    ['未決が 8 件', o => { o.open = Array.from({ length: 8 }, (_, i) => ({ text: `未決 ${i}` })); }, /open（まだ決まっていないこと）: 7 件までです/],
    ['知らない欄', o => { o.recommendation = 'AI のおすすめ'; }, /outline: 知らない欄「recommendation」があります/],
    ['使う人と場面を items に書いた', o => { o.items['B-02'] = '営業の 4 人'; }, /使う人と場面（B-02）の整理は flow（使われ方）に書きます/],
    ['範囲を items に書いた', o => { o.items['B-03'] = '見るだけ'; }, /範囲（B-03）の整理は scope（今回やること・やらないこと）に書きます/],
  ]) assert.match(problemsOf(change), pattern, label);
  // 2 か所違えば 2 件言う。
  assert.equal(normalizeOutline({ ...SAMPLE_OUTLINE, headline: '', open: 'x' }).problems.length, 2);
});

test('intake brief outline: ファイルは依頼の記録のフォルダーの .json に限り、形が合わなければ台帳を変えずに断る。記録した整理は版に入り、人の言葉として数えず、点検は要件の文書と数えない', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  const id = created.id;
  const before = await readFile(manifestPathOf(root, id), 'utf8');
  const emptyVersion = briefVersion(JSON.parse(before));
  // 置き場と形の断り（どれも台帳は変わらない）。
  await mkdir(join(root, 'docs/product/requirements'), { recursive: true });
  await writeFile(join(root, 'docs/product/requirements/outline.json'), JSON.stringify(SAMPLE_OUTLINE));
  await writeFile(join(root, 'docs/product/intake', id, 'outline.md'), JSON.stringify(SAMPLE_OUTLINE));
  await writeFile(join(root, 'docs/product/intake', id, '壊れた.json'), '{ "headline": ');
  await writeFile(join(root, 'docs/product/intake', id, '形違い.json'), JSON.stringify({ ...SAMPLE_OUTLINE, headline: 'あ'.repeat(401), flow: { who: '営業' } }));
  for (const [file, pattern] of [
    ['docs/product/requirements/outline.json', new RegExp(`依頼の記録のフォルダー（docs/product/intake/${id}/）の下の \\.json に書きます`)],
    [`docs/product/intake/${id}/outline.md`, /の下の \.json に書きます/],
    [`docs/product/intake/${id}/intake.json`, /依頼の記録（intake\.json）そのものは指定できません/],
    [`docs/product/intake/${id}/無い.json`, /ファイルが見つかりません/],
    [`docs/product/intake/${id}/壊れた.json`, /JSON として読めません/],
    [`docs/product/intake/${id}/形違い.json`, /整理した骨子の形が合いません（4 件）。台帳は変えていません。\n- headline（ひとことで言うと）: 400 字までです[\s\S]*\n- flow\.when（いつ）: 必須です[\s\S]*\n- flow\.sees[\s\S]*\n- flow\.decides/],
  ]) await assert.rejects(setIntakeBriefOutline(root, { id, file }), pattern, file);
  await assert.rejects(setIntakeBriefOutline(root, { id }), /--file <JSON のパス> か --show が要ります/);
  assert.equal(await readFile(manifestPathOf(root, id), 'utf8'), before, '断った時は台帳が変わらない');
  await rm(join(root, 'docs/product/requirements'), { recursive: true });

  // 記録: 台帳に正規の形で入り、版が変わる。整理の文は人の言葉として数えない（出どころの無い項目・人に聞く項目は変わらない）。
  // 台帳にまだ行が無いので、台帳の「分からない」の行の言い直し（item つきの open）は書かない形で記録する（当たる行の無い言い直しは断られる）。
  await assert.rejects(recordOutline(root, id, SAMPLE_OUTLINE), /open\[0\]: item "B-06"・key "異常" に当たる「分からない」の行が、骨子の台帳にありません/);
  assert.equal(await readFile(manifestPathOf(root, id), 'utf8'), before, '断った時は台帳が変わらない');
  await recordOutline(root, id, SAMPLE_OUTLINE_PLAIN);
  const output = lastLog();
  const recorded = await manifestOf(root, id);
  assert.deepEqual(recorded.brief.outline, normalizeOutline(SAMPLE_OUTLINE_PLAIN).outline);
  assert.equal(recorded.brief.outlineFile, outlineFileOf(id));
  assert.notEqual(briefVersion(recorded), emptyVersion, '整理した骨子は版に入る');
  assert.equal(output.version, briefVersion(recorded));
  assert.equal(output.outline, 'recorded');
  assert.equal(output.recorded, true);
  const status = briefStatus(recorded);
  assert.deepEqual(status.missingRequired.map(item => item.id), ['B-01', 'B-02', 'B-03'], '整理の文があっても、必須の項目の出どころは台帳の行だけで決まる');
  assert.deepEqual(output.withoutProvenance.map(item => item.id), BRIEF_ITEMS.map(item => item.id));
  assert.deepEqual(output.askNext.map(item => item.id), ['B-01', 'B-02', 'B-03']);
  assert.match(output.next, /出どころの無い項目を会話で人に聞いて止まる/);
  // 整理の文だけでは頁を作らない（人に聞く項目を出す）。
  await assert.rejects(writeDecisionPage(root, { session: created.sessionId, gate: BRIEF_GATE }), /骨子の合意の頁を作れません: 目的・使う人と場面・範囲 に、人の言葉（--via chat）も資料の出どころ/);
  // 点検（骨子の合意の前に書かれた文書）は、依頼の記録のフォルダーの outline.json を要件の文書と数えない。要件と設計の置き場にも何も無い。
  const checked = await writtenBeforeBrief(root);
  assert.deepEqual(checked.errors, [], 'outline.json を骨子の合意の前に書かれた文書と数えない');
  assert.deepEqual(checked.intakes.map(entry => entry.id), [id]);
  assert.deepEqual(await filesIn(root, SET), []);
  assert.deepEqual((await manifestOf(root, id)).sources ?? [], [], '依頼の資料としても数えない');

  // 根拠を記録すると、足りない物（整理した文の無い項目・根拠の無い整理）を出す。直すと頁を作れる。
  for (const { quote, ...row } of SAMPLE_WORDS) { await appendHumanTurn(root, { quote }); await setIntakeBrief(root, { id, ...row, via: 'chat', quote }); }
  const { 'B-05': dropped, ...items } = SAMPLE_OUTLINE.items;
  await recordOutline(root, id, { ...SAMPLE_OUTLINE, items: { ...items, 'B-07': '支社長は使わない' } });
  const gaps = lastLog().gaps;
  assert.equal(gaps.length, 2);
  assert.match(gaps[0], /^B-05 成功の姿 に根拠（人の言葉・資料）の行があるのに、整理した文が無い/);
  assert.match(gaps[1], /^B-07 仮定と未決 の整理した文に、根拠（人の言葉・資料）の行が台帳に無い（.*人が言っていない事なら assumptions へ移す）/);
  await assert.rejects(writeDecisionPage(root, { session: created.sessionId, gate: BRIEF_GATE }), error => error.code === BRIEF_OUTLINE_MISSING_CODE && /足りない物: B-05 成功の姿/.test(error.message));
  await recordOutline(root, id, SAMPLE_OUTLINE);
  assert.deepEqual(lastLog().gaps, []);
  assert.deepEqual(lastLog().pageItems.map(item => item.id), [...SAMPLE_ITEM_IDS], '頁の項目の ID（S・B・A・C）を出す');
  // --show: 今の整理・頁の項目・選ぶ項目の選択肢の番号・上限を出す（書かない）。
  const snapshot = await readFile(manifestPathOf(root, id), 'utf8');
  const shown = await showIntakeBriefOutline(root, { id });
  assert.deepEqual(shown.outline, normalizeOutline(SAMPLE_OUTLINE).outline);
  assert.deepEqual(shown.pageItems.find(item => item.id === 'C-02').choices, [{ value: '1', label: '仮に 10% で作り始め、後で変えられるようにする' }, { value: '2', label: '佐藤さんの答えを待ってから進める' }, { value: '3', label: OUTLINE_ASK_LABEL }]);
  assert.deepEqual(shown.limits, OUTLINE_LIMITS);
  assert.equal(shown.fileExample, outlineFileOf(id));
  assert.equal(await readFile(manifestPathOf(root, id), 'utf8'), snapshot, '--show は書かない');
  assert.equal((await showIntakeBrief(root, { id })).outline, 'recorded');
});

test('intake brief set: --via chat --quote の時は --answer を省け、答えは引用の文になる。照合は変わらず、会話の記録に無い引用は断る。--via agent は --answer が要る', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  const id = created.id;
  const quote = '見るだけでよいです。支社長への連絡や対策の記録は今回は要りません。';
  await assert.rejects(setIntakeBrief(root, { id, item: '範囲', via: 'chat', quote }), /intake brief set --via chat を記録できません/, '会話の記録が無ければ断る');
  await appendHumanTurn(root, { quote });
  await assert.rejects(setIntakeBrief(root, { id, item: '範囲', via: 'chat', quote: '全部作ってください。' }), /原文が今の会話の人の発言に見つかりません/, '人が言っていない引用は断る');
  await setIntakeBrief(root, { id, item: '範囲', via: 'chat', quote });
  const row = (await manifestOf(root, id)).brief.items['B-03'][0];
  assert.equal(row.answer, quote, '答えは引用の文');
  assert.equal(row.quote, quote);
  assert.equal(row.answerSource, 'human');
  assert.match(row.humanEntryId, /\S/);
  assert.equal(lastLog().provenance, 'human');
  // 「分からない」とだけ言った引用は、省いた時も「分からない」の行になる。
  await appendHumanTurn(root, { quote: '分からない。' });
  await setIntakeBrief(root, { id, item: 'データ', via: 'chat', quote: '分からない。' });
  assert.equal((await manifestOf(root, id)).brief.items['B-04'][0].unknown, true);
  // 省けるのは chat の引用がある時だけ。値の無い --answer の旗・agent・引用なしは今までどおり断る。
  await assert.rejects(setIntakeBrief(root, { id, item: '目的', via: 'agent' }), /intake brief set には --answer が要ります（省けるのは --via chat --quote/);
  await assert.rejects(setIntakeBrief(root, { id, item: '目的', via: 'agent', source: 'docs/x.md' }), /--answer が要ります/);
  await assert.rejects(setIntakeBrief(root, { id, item: '目的', answer: true, via: 'chat', quote }), /--answer が要ります/);
  await assert.rejects(setIntakeBrief(root, { id, item: '目的', via: 'chat' }), /--answer が要ります/);
  // --answer を付けた形の照合は今までどおり（答えが人の発言にも AI の案にも無ければ断る）。
  await assert.rejects(setIntakeBrief(root, { id, item: '目的', answer: '全社の売上を伸ばす', via: 'chat', quote }), /intake brief set --via chat を記録できません/);
});

// ---- AC-15・AC-16: 骨子の 1 枚の中身 ----

test('AC-15: 整理（outline）の無い骨子では頁を作らず、次の手（整理した骨子を書く）を出す。人の言葉の写しだけの頁は作らない', async t => {
  const { root, created, options } = await sampleIntake(t, { outline: null });
  await assert.rejects(writeDecisionPage(root, options), error => {
    assert.equal(error.code, BRIEF_OUTLINE_MISSING_CODE);
    assert.match(error.message, /^骨子の合意の頁を作れません: 整理した骨子（outline。AI が「こう受け取った」をまとめた文）がありません。人の言葉の写しだけの頁は作りません。\n足りない物: 整理した骨子（outline）がまだ記録されていない\n次の手: 整理した骨子を JSON のファイル/);
    assert.ok(error.message.includes(`intake brief outline --id ${created.id} --file <そのパス> で記録する`), error.message);
    return true;
  });
  await assert.rejects(buildDecisionPage(root, options), /人の言葉の写しだけの頁は作りません/);
  assert.deepEqual(await filesIn(root, 'work/evidence/decision-pages'), [], '頁も見せる物の指定も書かない');
  // 次の手（intake brief show）も、頁の前に整理を書く手を出す。
  const shown = await showIntakeBrief(root, { id: created.id });
  assert.equal(shown.outline, 'none');
  assert.match(shown.next, new RegExp(`^整理した骨子を JSON のファイル（docs/product/intake/${created.id}/outline\\.json）に書き、intake brief outline --id ${created.id} --file`));
  assert.match(shown.next, /今は足りない: 整理した骨子（outline）がまだ記録されていない。その後に、approval page --session \S+ --gate brief --write で骨子の 1 枚を作り/);
  // 台帳を手で書き換えて形の合わなくなった整理でも作らない。
  await recordOutline(root, created.id, SAMPLE_OUTLINE);
  const manifest = await manifestOf(root, created.id);
  delete manifest.brief.outline.headline;
  await writeFile(manifestPathOf(root, created.id), JSON.stringify(manifest, null, 2));
  await assert.rejects(buildDecisionPage(root, options), /足りない物: headline（ひとことで言うと）: 必須です/);
});

test('AC-15: 骨子の 1 枚は、AI の整理（ひとこと・使われ方・あら絵・範囲・項目ごとの受け取り）と、その根拠（あなたの言葉）を分けて出す。節の並びと言い回しは了承された見本のとおり', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, html } = await shownSheet(root, options);
  // 節の並び（見本と同じ）。
  assert.deepEqual([...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map(match => match[1]), ['ひとことで言うと', '使われ方', '画面のあら絵（話を合わせるための絵で、画面の設計ではありません）', '今回やること・やらないこと',
    'AI の受け取りと、その根拠', 'AI が置いた仮定（あなたは言っていません。違えば × を）', 'AI が気になった点（ここを決めると、作る物が変わります）', '誰に確かめるか', 'まだ決まっていないこと（合意しても、これが決まるまで承認は止まります）', '合意の後に起きること', '答えを渡す']);
  assert.ok(html.includes('<h1>骨子の確認: 地域別売上の異常を見つける分析アプリ</h1>'));
  assert.ok(html.includes('<p class="small">あなたの答えから、AI が「こう受け取りました」をまとめた 1 枚です。合っていれば ○、違えば × と直し、まだ決められなければ ？ を選んでください。全部選んだら、一番下の「答えをまとめる」を押します。目安 3 分。</p>'));
  // ひとこと: AI の整理した文が主（人の言葉の写しではない）。
  assert.ok(section(html, 'ひとことで言うと').includes(`<div class="lead">${SAMPLE_OUTLINE.headline}</div>`));
  for (const { quote } of SAMPLE_WORDS) assert.ok(!section(html, 'ひとことで言うと').includes(quote), 'ひとことの節に人の言葉を写さない');
  // 使われ方: 誰が → いつ → 何を見て → 何を決める（整理した句）。根拠の人の言葉は小さく添える。
  const flow = section(html, '使われ方');
  assert.ok(flow.includes('<div class="flow"><div><b>誰が</b><br>営業責任者 1 人<br>営業企画 3 人</div><span class="arrow">→</span><div><b>いつ</b><br>毎月の営業会議の前<br>週 1 回の確認</div><span class="arrow">→</span><div><b>何を見て</b><br>8 支社の、前の年の同じ月との比較<br>落ち込みの目印</div><span class="arrow">→</span><div><b>何を決める</b><br>どの支社長に理由を聞くか<br>訪問の強化・販促などの対策</div></div>'));
  assert.ok(flow.includes('<p class="small">根拠（あなたの言葉）</p><div class="src h">「営業責任者の私と、営業企画の3人です。毎月の営業会議の前と、週に1回の確認で見ます。」</div>'));
  // あら絵: 架空の数字と書く。
  const sketch = section(html, '画面のあら絵');
  assert.ok(sketch.includes('<div class="small">2026 年 11 月 支社ごとの売上（前の年の同じ月との比較）　※数字は架空</div>'));
  assert.ok(sketch.includes('<tr><td>九州</td><td>1,360</td><td>1,600</td><td>85%</td><td class="down">▼ 落ち込み</td></tr>'));
  // 範囲: やること・やらないこと。
  const scope = section(html, '今回やること・やらないこと');
  assert.ok(scope.includes('<div><b>やること</b><ul><li>支社ごとの、前の年の同じ月との比較の一覧</li><li>落ち込んだ支社の目印</li></ul></div><div><b>やらないこと</b><ul><li>支社長への連絡</li><li>対策の記録</li><li>原因の分析</li></ul></div>'));
  assert.ok(scope.includes('<div class="src h">「見るだけでよいです。支社長への連絡や対策の記録、原因の分析は今回は要りません。」</div>'));
  // 項目ごとの受け取り: 整理した文の列と、根拠（あなたの言葉）の列が別。並びは 目的・成功の姿・言葉の意味・データ。
  const received = section(html, 'AI の受け取りと、その根拠');
  assert.ok(received.includes('<th style="width:13%">項目</th><th>AI の受け取り（整理した文）</th><th style="width:32%">根拠（あなたの言葉）</th><th style="width:22%">答え</th>'));
  const rows = [...received.matchAll(/<tr><td>([^<]+)<\/td><td>([^<]+)<\/td><td>((?:<div class="src h">[^<]+<\/div>)+)<\/td><td data-b="([^"]+)" class="ans">/g)].map(match => [match[1], match[2], match[3], match[4]]);
  assert.deepEqual(rows.map(row => [row[0], row[3]]), [['目的', 'B-01 目的'], ['成功の姿', 'B-05 成功の姿'], ['言葉の意味', 'B-06 言葉の意味'], ['データ', 'B-04 データ']]);
  assert.equal(rows[0][1], SAMPLE_OUTLINE.items['B-01'], '整理した文の列は AI の整理');
  assert.equal(rows[0][2], `<div class="src h">「${SAMPLE_WORDS[0].quote}」</div>`, '根拠の列は人の言葉そのまま');
  assert.equal(rows[2][2], '<div class="src h">地域: 「支社です。全国に8支社あります。」</div><div class="src h">異常: 「分からない。営業企画の佐藤さんに聞きます。」（聞く相手: 営業企画の佐藤さん）</div>');
  // 未決・合意の後・答えを渡す。
  const open = section(html, 'まだ決まっていないこと');
  // 台帳の「分からない」の行（言葉の意味「異常」）は、整理した骨子の open が言い直した 1 行で出る（道具の文「…（あなたの答え: 分からない）」は出ない。聞く相手は台帳の行の物）。
  assert.ok(open.includes('<tr><td>どれだけ落ちたら「異常」として目印を付けるか</td><td>営業企画の佐藤さん</td></tr><tr><td>テーブルの列・何年分あるか・いつ最新の月が入るか</td><td>情報システムの田中さん</td></tr>'));
  assert.equal((open.match(/<tr><td>/g) ?? []).length, 2, '未決は 2 行（同じ事を 2 行にしない）');
  assert.ok(!open.includes('あなたの答え: 分からない') && !open.includes('まだ聞いていない'), '道具の未決の行の文は頁に出ない');
  assert.ok(section(html, '合意の後に起きること').includes('<ol class="steps"><li>AI が、この骨子から要件の文書を作ります（数分）。</li><li>残りの細かい決め事（見てよい人の範囲、データの持ち出し、費用、使う環境など 10 問ほど）を、同じように選んで答える画面で聞きます。</li><li>その後、架空のデータで動く画面の試作を見せます。実データにつなぐのは、あなたの承認の後です。</li></ol>'));
  const hand = section(html, '答えを渡す');
  assert.ok(hand.includes('× か ？ が 1 つでもあれば合意にはならず、AI が直してもう一度見せます。全部 ○（と選んだ答え）なら、この骨子で進みます。'));
  assert.ok(hand.includes('○ を選んで直しの欄に何か書いた時は、その下で「この直しを入れて進める」か「直した物をもう一度見る」を選びます。「この直しを入れて進める」なら、AI が直しを入れて先へ進み、直した所は次の画面で前と後を並べて確かめます。「直した物をもう一度見る」なら、合意にはならず、AI が反映してもう一度見せます（○ のままでよければ、直しの欄を空にしてください）。気になった点の補足は、選んだ答えと一緒に記録します。'), '直しの欄に書くとどうなるかを、答えを渡す節で言う');
  assert.ok(hand.includes('<button type="button" id="briefBuild">答えをまとめる</button> <button type="button" class="sub" id="briefCopy">コピー</button>'));
  assert.ok(hand.includes('できた文（改行の無い 1 行）を、書き換えずにそのまま AI との会話に貼って送ります（案件の画面を開いている人は、同じ頁からそのまま送れます）。'));
  assert.ok(!html.includes('board を開いている時'), '道具の名前だけの言い方をしない');
  // できた文は 1 行の長い文なので、欄の幅で折り返して全部見える。
  assert.ok(hand.includes('<textarea id="briefOut" readonly wrap="soft" aria-label="まとめた答えの文（1 行）"></textarea>'));
  assert.match(html, /textarea\{[^}]*white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-all[^}]*\}/);
  // 判断の頁の項目（board と会話の答えが同じ項目で動く）も、整理と根拠を分けて持つ。
  assert.deepEqual(written.page.items.map(item => item.id), [...SAMPLE_ITEM_IDS]);
  assert.deepEqual(written.page.items.find(item => item.id === 'B-01').facts, [`AI の受け取り: ${SAMPLE_OUTLINE.items['B-01']}`, `根拠（あなたの言葉）: 「${SAMPLE_WORDS[0].quote}」`]);
  assert.deepEqual(written.page.items.find(item => item.id === 'S-01').facts, [`AI の整理: ${SAMPLE_OUTLINE.headline}`]);
  assert.equal(created.sessionId, written.page.session);
});

test('AC-16: AI が置いた仮定と気になった点は、人の言葉の根拠と別の節に出る。台帳の「AI の補い」の行も仮定の節に出し、根拠の欄には出さない。AI が見せた案への了承は根拠にそう書く', async t => {
  const { root, created, options } = await sampleIntake(t);
  // 台帳の AI の補い（人の言葉でも資料でもない行）と、AI が見せた案への人の了承（仮定と未決の、人が了承した行）。
  await setIntakeBrief(root, { id: created.id, item: '仮定と未決', key: '更新の頻度', answer: '月に 1 回の更新で足りる', via: 'agent' });
  await appendHumanTurn(root, { shown: 'B-07 の案: 支社長はこの画面を使わない', quote: 'はい、その前提で合っています。' });
  await setIntakeBrief(root, { id: created.id, item: 'B-07', key: '使わない人', answer: '支社長はこの画面を使わない', via: 'chat', quote: 'はい、その前提で合っています。' });
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, items: { ...SAMPLE_OUTLINE.items, 'B-07': '支社長は使わない（使うのは本部の 4 人だけ）' } });
  const { written, html } = await shownSheet(root, options);
  const assumptions = section(html, 'AI が置いた仮定');
  const concerns = section(html, 'AI が気になった点');
  // 「分からない・ほかの人に聞く」を選んだ時にどうなるかを、その選択肢の横に書く。まだ決まっていないことには、ここで答える事は無いと書く。
  assert.ok(concerns.includes('これを選んでも、骨子の合意は進みます。この点は、合意の後に、回答の画面で決めます（誰に聞くかを下に書くと、その人に聞きます）'), '分からない・ほかの人に聞く の行き先');
  assert.equal(concerns.includes('data-ask-name='), /<div class="who"[^>]*>[\s\S]*?<label><input/.test(html) && concerns.includes('名前を押すと下の欄に入ります'), '押して選べる名前は、聞く人がいる時だけ');
  assert.ok(html.includes('ここで答える事はありません。聞く相手があなたの物は、合意の後に、回答の画面であなたに聞きます。ほかの人が聞く相手の物は、その人に聞きます。') || html.includes('まだ決まっていないことはありません。'), 'まだ決まっていないことの案内');
  const received = section(html, 'AI の受け取りと、その根拠');
  // 仮定の節: outline の仮定（置いた理由つき）と、台帳の AI の補いの行。人の言葉の引用は無い。
  for (const entry of SAMPLE_OUTLINE.assumptions) assert.ok(assumptions.includes(`<td><span class="tag ai">AI の仮定</span>${entry.text}</td><td class="small">${entry.why}</td>`), entry.text);
  assert.ok(assumptions.includes('<span class="tag ai">AI の仮定</span>仮定と未決「更新の頻度」: 月に 1 回の更新で足りる</td><td class="small">置いた理由の記録なし（骨子の台帳に AI の補いとして記録された行）</td>'));
  assert.doesNotMatch(assumptions, /class="src/, '仮定の節に根拠（人の言葉・資料）の欄は無い');
  for (const { quote } of SAMPLE_WORDS) assert.ok(!assumptions.includes(quote) && !concerns.includes(quote), '仮定・気になった点の節に人の言葉を置かない');
  // 根拠の欄（人の言葉・資料）に、AI の仮定・AI の補いの文は出ない。
  const evidence = [...html.matchAll(/<div class="src [hs]">([^<]*)<\/div>/g)].map(match => match[1]).join('\n');
  for (const text of [...SAMPLE_OUTLINE.assumptions.map(entry => entry.text), '月に 1 回の更新で足りる', ...Object.values(SAMPLE_OUTLINE.items)]) assert.ok(!evidence.includes(text), `根拠の欄に AI の文を置かない: ${text}`);
  assert.ok(!received.includes('月に 1 回の更新で足りる'), 'AI の補いの行は受け取りの表に出さない');
  // AI が見せた案への了承は、根拠の欄に「AI が見せた案への了承」と分かる形で出す（人が言った言葉と見分けられる）。
  assert.ok(received.includes('<div class="src h">使わない人: AI が見せた案「支社長はこの画面を使わない」への了承「はい、その前提で合っています。」</div>'));
  // 気になった点の節: 選択肢と、選ぶと変わること。道具が最後に「分からない・ほかの人に聞く」を足す。
  assert.ok(concerns.includes('<b>「週に 1 回の確認」では、何を見たいですか。</b><p class="small">データは月ごとのテーブルです。'));
  assert.deepEqual([...concerns.matchAll(/<label class="opt"><input type="radio" name="(b\d+)" value="([^"]*)">/g)].map(match => match[2]),
    ['月の数字が入った後に見られれば足りる', '月の途中の売上も見たい', OUTLINE_ASK_LABEL, '仮に 10% で作り始め、後で変えられるようにする', '佐藤さんの答えを待ってから進める', OUTLINE_ASK_LABEL]);
  assert.ok(concerns.includes('月の途中の売上も見たい<span class="why">日ごとか週ごとのデータが別に要ります。田中さんへの確認に足します</span>'));
  // 項目の ID: 仮定は A-01 から（outline の仮定の後に台帳の AI の補い）、気になった点は C-01 から。
  const ids = written.page.items.map(item => item.id);
  assert.deepEqual(ids, ['S-01', 'B-02', 'S-02', 'B-03', 'B-01', 'B-05', 'B-06', 'B-04', 'B-07', 'A-01', 'A-02', 'A-03', 'A-04', 'C-01', 'C-02', 'W-01', 'W-02', 'W-03', 'W-04']);
  assert.equal(written.page.items.find(item => item.id === 'A-04').label, 'AI が置いた仮定（あなたは言っていません）: 仮定と未決「更新の頻度」: 月に 1 回の更新で足りる');
  assert.equal(written.page.items.find(item => item.id === 'C-01').kind, 'choice');
  // 整理した骨子の文は人の言葉として数えない（出どころは台帳の行だけで決まる）。
  const status = briefStatus(await manifestOf(root, created.id));
  assert.equal(status.items.find(item => item.id === 'B-07').rows.filter(row => row.provenance === 'human').length, 1);
  assert.deepEqual(status.withoutProvenance.map(item => item.id), []);
});

test('骨子の 1 枚の script は道具の決まった 1 つだけで、CSP にその sha256 を書く。人の言葉・AI の文は escape して要素と属性に置き、script の中へ埋め込まない', async t => {
  const hostile = '</script><script>alert(1)</script> "引用" <img src=x onerror=alert(2)> \'単引用\' & 終わり';
  const words = [
    { item: 'B-01', quote: `目的は ${hostile} です。` }, { item: 'B-02', quote: `使う人は ${hostile} です。` }, { item: 'B-03', quote: `範囲は ${hostile} です。` },
  ];
  const outline = {
    headline: `ひとこと ${hostile}`, flow: { who: `誰 ${hostile.slice(0, 60)}`, when: '毎月', sees: '<b>一覧</b>', decides: '"対策"' },
    sketch: { caption: `絵 ${hostile}`, columns: ['<th>列', '"列"'], rows: [['<td>', '▼ <img src=x onerror=alert(3)>']], note: hostile },
    scope: { in: [`やる ${hostile}`], out: [`やらない ${hostile}`] }, items: { 'B-01': `目的の整理 ${hostile}` },
    assumptions: [{ text: `仮定 "引用" <img src=x onerror=alert(4)>`, why: `理由 ${hostile}` }],
    concerns: [{ question: `問い </script> "引用"`, note: hostile, options: [{ label: `選択肢 "a" </script>`, effect: hostile }, { label: '<img src=x onerror=alert(5)>' }] }],
    // データ（B-04）と成功の姿（B-05）は記録が無いので、道具が出す未決の行を open で言い直す（item つき）。
    open: [{ text: `未決 ${hostile}`, ask: '<b>田中</b>' }, { text: `データ ${hostile}`, item: 'B-04' }, { text: '成功の姿 <img src=x onerror=alert(6)>', item: 'B-05' }],
  };
  const { root, options } = await sampleIntake(t, { words, outline });
  const { written, html, dom } = await shownSheet(root, options);
  // script は 1 つだけで、道具の決まった文と同じ。CSP の sha256 は、頁の script の中身から計算した値と同じ。
  assert.equal(dom.scriptCount, 1);
  assert.equal(dom.script, BRIEF_PAGE_SCRIPT_TEXT);
  const digest = createHash('sha256').update(dom.script, 'utf8').digest('base64');
  assert.equal(digest, BRIEF_PAGE_SCRIPT_SHA256);
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${digest}'; base-uri 'none'; form-action 'none'">`));
  assert.equal(BRIEF_PAGE_CSP.includes("'unsafe-inline'; script-src 'sha256-"), true);
  assert.doesNotMatch(BRIEF_PAGE_CSP, /script-src[^;]*unsafe/);
  assert.equal((html.match(/<\/script>/gi) ?? []).length, 1, '閉じる script の札は道具の 1 つだけ');
  assert.equal((html.match(/<script/gi) ?? []).length, 1);
  assert.doesNotMatch(html, /<img|onerror=alert\(\d\)>|<b>田中|<th>列|<td>,/i, '人の言葉・AI の文の札はそのまま出ない');
  assert.doesNotMatch(html, /\son[a-z]+="/i, 'イベントの属性を持たない');
  // 属性の値（引用符の中。人の言葉・AI の文は escape して入る）を除いた札に、外への参照の属性が無い。
  const tags = [...html.matchAll(/<[a-zA-Z][^<>]*>/g)].map(match => match[0].replace(/"[^"]*"/g, '""'));
  assert.ok(tags.length > 50);
  for (const tag of tags) assert.doesNotMatch(tag, /\s(?:src|href|action|srcset|data|on[a-z]+)=/i, `外への参照・イベントの属性を持たない: ${tag}`);
  assert.deepEqual([...new Set(tags.map(tag => /^<([a-zA-Z0-9]+)/.exec(tag)[1]))].filter(name => ['img', 'iframe', 'link', 'object', 'embed', 'a', 'form', 'base'].includes(name)), [], '外を読む札・送る札を持たない');
  // script の中に、依頼ごとの文（題・人の言葉・AI の文）は無い（script は頁ごとに同じ文）。
  for (const text of ['alert', '引用', 'ひとこと', SAMPLE_REQUEST.title, written.page.version.slice(0, 12)]) assert.ok(!dom.script.includes(text), `script に埋め込まない: ${text}`);
  // escape した文は、属性と本文から元の文で読める（選択肢の値・項目の名前・見出し）。
  assert.equal(dom.head, `骨子の確認の答え（${SAMPLE_REQUEST.title}・版 ${written.page.version.slice(0, 12)}）`);
  const concern = dom.blocks.find(block => block.name.startsWith('C-01 '));
  assert.deepEqual(concern.values, ['選択肢 "a" </script>', '<img src=x onerror=alert(5)>', OUTLINE_ASK_LABEL]);
  assert.equal(concern.name, 'C-01 問い </script> "引用"');
  assert.ok(html.includes('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt; &quot;引用&quot; &lt;img src=x onerror=alert(2)&gt; &#39;単引用&#39; &amp; 終わり'));
  // その頁で選んだ答えの文を、読み取りが読める（引用符・札を含む名前と選択肢でも）。
  const built = answerSheet(dom, { choices: { 'C-01': 0 }, notes: { 'B-03': '直し </script> "x" / y' }, how: { 'B-03': 'again' } });
  const reply = parseBriefReply(built.text, written.page.items);
  assert.deepEqual(reply.problems, []);
  assert.deepEqual(reply.answers.find(entry => entry.id === 'C-01'), { id: 'C-01', answer: '1' });
  assert.deepEqual(reply.answers.find(entry => entry.id === 'B-03'), { id: 'B-03', answer: 'ok', note: '直し </script> "x" / y' });
});

// ---- AC-17: 頁の中で全部の答えを選び、まとめた文を 1 回貼る ----

test('AC-17: 頁の中に全部の項目の答えの欄（○ × ？・選択肢・直しの欄）があり、「答えをまとめる」の文は決まった形で、読み取りがそのまま読める。合意の行は全部 ○ で全部選んだ時だけ付く', async t => {
  const { root, options } = await sampleIntake(t);
  const { written, html, dom } = await shownSheet(root, options);
  const items = written.page.items;
  // 全部の項目に答えの欄がある（頁の並び = 項目の順）。確かめる項目は ○ × ？、選ぶ項目は選択肢。どれも直し・補足の欄を持つ。
  assert.deepEqual(dom.blocks.map(block => block.name), items.map(item => `${item.id} ${item.name}`));
  assert.deepEqual(dom.blocks.map(block => block.name), ['S-01 ひとこと', 'B-02 使われ方', 'S-02 あら絵', 'B-03 範囲', 'B-01 目的', 'B-05 成功の姿', 'B-06 言葉の意味', 'B-04 データ',
    'A-01 比べる相手は「前の年の同じ月」だけ（予算や目標とは比べない）', 'A-02 見るのは落ち込みだけ（急に伸びた支社には目印を付けない）', 'A-03 4 人とも全支社を同じように見られる（人ごとに見える支社を分…',
    'C-01 「週に 1 回の確認」では、何を見たいですか', 'C-02 落ち込みの幅（何 % から目印か）が佐藤さんから返るまで、ど…',
    'W-01 細かい業務の決まり', 'W-02 記録を何年残すかと、守る社内の決まり', 'W-03 データの中身と、アプリを動かす場所', 'W-04 費用と、外に出してはいけない情報'], '項目の名前は道具が決める（長い文は 30 字で切る）');
  for (const block of dom.blocks) {
    assert.equal(block.hasFix, true, `${block.name}: 直し・補足の欄`);
    if (!block.choice) assert.deepEqual(block.values, ['○', '×', '？'], block.name);
  }
  // 選ぶ欄: 気になった点の 2 つと、誰に確かめるかの 4 つ（依頼した人・ほかの人・分からない）。
  assert.deepEqual(dom.blocks.filter(block => block.choice).map(block => block.values.length), [3, 3, 3, 3, 3, 3]);
  assert.ok(html.includes('<label class="o"><input type="radio" name="b0" value="○">○ 合っている</label><label class="x"><input type="radio" name="b0" value="×">× 違う</label><label class="u"><input type="radio" name="b0" value="？">？ まだ決められない</label>'));
  assert.ok(html.includes('○ こういう物</label>') && html.includes('× 思っていた物と違う</label>'));
  // 直しの欄の置き文字は、書くとどうなるか（AI が直しに入れる）を言う。気になった点の補足は、選んだ答えと一緒に記録すると言う。
  for (const placeholder of ['違う所・足したい事（書くと、AI が直しに入れます）', '違う所（書くと、AI が直しに入れます）', '違う所（例: グラフで見たい、月の推移も見たい。書くと、AI が直しに入れます）',
    '足す物・外す物（書くと、AI が直しに入れます）', '直し（書くと、AI が直しに入れます）', '補足（任意。選んだ答えと一緒に記録します）']) assert.ok(html.includes(`placeholder="${placeholder}"`), placeholder);
  assert.equal((html.match(/placeholder="[^"]*（任意）"/g) ?? []).length, 0, '「任意」とだけ書いた直しの欄は残さない（書くと合意にならない事が分からないため）');
  assert.equal((html.match(/placeholder="直し（書くと、AI が直しに入れます）"/g) ?? []).length, 7, '項目ごとの受け取り 4 件と仮定 3 件の直しの欄');
  // 全部 ○・全部選んだ: 文の形（改行の無い 1 行。先頭が見出し、項目、最後に合意の句。区切りは「 ｜ 」= 全角の縦棒 U+FF5C の前後に半角の空白）。
  const all = answerSheet(dom, { choices: { 'C-01': 0, 'C-02': 2 }, notes: { 'C-01': '月の初めに見ます' } });
  const version = written.page.version.slice(0, 12);
  assert.equal(SEP, ' ｜ ');
  assert.equal(new RegExp(`[\\r\\n${String.fromCodePoint(0x2028, 0x2029)}]`, 'u').test(all.text), false,'頁の script が作る文に改行は無い（貼った文の最初の改行で送信される端末でも、全部が届く）');
  assert.deepEqual(all.text.split(SEP), [
    `骨子の確認の答え（地域別売上の異常を見つける分析アプリ・版 ${version}）`, 'S-01 ひとこと: ○', 'B-02 使われ方: ○', 'S-02 あら絵: ○', 'B-03 範囲: ○', 'B-01 目的: ○', 'B-05 成功の姿: ○', 'B-06 言葉の意味: ○', 'B-04 データ: ○',
    'A-01 比べる相手は「前の年の同じ月」だけ（予算や目標とは比べない）: ○', 'A-02 見るのは落ち込みだけ（急に伸びた支社には目印を付けない）: ○', 'A-03 4 人とも全支社を同じように見られる（人ごとに見える支社を分…: ○',
    'C-01 「週に 1 回の確認」では、何を見たいですか: 月の数字が入った後に見られれば足りる / 月の初めに見ます', `C-02 落ち込みの幅（何 % から目印か）が佐藤さんから返るまで、ど…: ${OUTLINE_ASK_LABEL}`,
    'W-01 細かい業務の決まり: 依頼した人（あなた）', 'W-02 記録を何年残すかと、守る社内の決まり: 依頼した人（あなた）', 'W-03 データの中身と、アプリを動かす場所: 依頼した人（あなた）', 'W-04 費用と、外に出してはいけない情報: 依頼した人（あなた）',
    'この骨子で合意します。']);
  assert.equal(all.state, '全部 ○ です。合意の文を足しました。');
  const reply = parseBriefReply(all.text, items);
  assert.deepEqual(reply.problems, []);
  assert.equal(reply.versionPrefix, version);
  assert.deepEqual(reply.answers.filter(entry => entry.id.startsWith('C-')), [{ id: 'C-01', answer: '1', note: '月の初めに見ます' }, { id: 'C-02', answer: '3' }]);
  assert.equal(judgeBriefReply(reply, items).agreed, true);
  // × と ？ がある: 合意の行は付かない。直しの文が行に入る。
  const fixed = answerSheet(dom, { marks: { 'B-03': '×', 'A-02': '？' }, notes: { 'B-03': '対策の記録も入れたい' } });
  assert.ok(fixed.text.includes(`${SEP}B-03 範囲: × / 対策の記録も入れたい${SEP}`));
  assert.equal(/[\r\n]/.test(fixed.text), false);
  assert.ok(!fixed.text.includes(BRIEF_REPLY_AGREE));
  assert.equal(fixed.state, '× か ？ が 2 件あります。AI が直して見せ直します。');
  const judged = judgeBriefReply(parseBriefReply(fixed.text, items), items);
  assert.equal(judged.agreed, false);
  assert.deepEqual(judged.revise.map(entry => [entry.id, entry.mark, entry.note]), [['B-03', '×', '対策の記録も入れたい'], ['A-02', '？', null]]);
  // 未回答がある: どれが未回答かを頁に出し、合意の行は付かない。
  const partial = answerSheet(dom, { skip: ['S-02', 'C-02'] });
  assert.equal(partial.state, '未回答: S-02 あら絵、C-02 落ち込みの幅（何 % から目印か）が佐藤さんから返るまで、ど…');
  assert.ok(partial.text.includes(`${SEP}S-02 あら絵: （未回答）${SEP}`) && !partial.text.includes(BRIEF_REPLY_AGREE));
  assert.equal(/[\r\n]/.test(partial.text), false);
  assert.deepEqual(judgeBriefReply(parseBriefReply(partial.text, items), items).unanswered, ['S-02', 'C-02']);
});

test('貼る文は 1 行: 読み取りは、改行でも「｜」でも項目の区切りとして読む（項目ごとに行を分けた前の形も、混ざった形も読める）。形に合わない文は、今までどおり人が足した文', async t => {
  const { root, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const items = written.page.items;
  const version = written.page.version.slice(0, 12);
  const one = answerSheet(dom, { marks: { 'B-03': '×' }, choices: { 'C-01': 1, 'C-02': 2 }, notes: { 'B-03': '対策の記録も入れたい', 'C-01': '日ごとに見たい' } }).text;
  const lined = asLines(one);
  assert.ok(lined.includes('\n') && !lined.includes('｜'), '前の形は、項目ごとに行を分けた文');
  // 半分は改行、半分は「｜」で区切った形（人が途中で折り返した・一部だけ行を分けた）と、区切りの前後の空白が無い形・CRLF の形。
  const parts = one.split(SEP);
  const mixed = `${parts.slice(0, 5).join('\n')}\n${parts.slice(5).join(SEP)}`;
  const tight = parts.join('｜');
  const crlf = parts.join('\r\n');
  const read = text => { const reply = parseBriefReply(text, items); return { version: reply.versionPrefix, answers: reply.answers, agreeLine: reply.agreeLine, problems: reply.problems, before: reply.before, extra: reply.extra }; };
  const expected = read(one);
  assert.equal(expected.version, version);
  assert.deepEqual(expected.problems, []);
  assert.deepEqual([expected.before, expected.extra], [[], []]);
  assert.deepEqual(expected.answers.find(entry => entry.id === 'B-03'), { id: 'B-03', answer: 'ng', note: '対策の記録も入れたい' });
  assert.deepEqual(expected.answers.find(entry => entry.id === 'C-01'), { id: 'C-01', answer: '2', note: '日ごとに見たい' });
  for (const [label, text] of [['行を分けた前の形', lined], ['混ざった形', mixed], ['空白の無い区切り', tight], ['CRLF', crlf]]) assert.deepEqual(read(text), expected, label);
  // 全部 ○ の 1 行と、その行を分けた形は、どちらも合意と読める。
  const agree = answerSheet(dom).text;
  for (const text of [agree, asLines(agree)]) {
    const reply = parseBriefReply(text, items);
    assert.equal(reply.agreeLine, true);
    assert.equal(judgeBriefReply(reply, items).agreed, true);
  }
  // 形に合わない文（区切りの間に人が足した文・見出しの前の文）は、人が足した文として読む（合意にしない）。
  const added = parseBriefReply(`先に一言 ${agree.replace(`${SEP}B-03 範囲: ○`, `${SEP}ここは後で相談したい${SEP}B-03 範囲: ○`)}`, items);
  assert.deepEqual(added.problems, []);
  assert.deepEqual(added.before, ['先に一言']);
  assert.deepEqual(added.extra, ['ここは後で相談したい']);
  const judged = judgeBriefReply(added, items);
  assert.equal(judged.agreed, false);
  assert.deepEqual(judged.added, ['先に一言', 'ここは後で相談したい']);
});

test('貼る文は 1 行: 項目の区切りの字「｜」は、項目の名前・選択肢の文・題・直しの欄に入らない（整理した骨子の検査が断り、道具が「|」に置き換える）', async t => {
  // 整理した骨子の形の検査: 項目の名前になる文（仮定の text・気になった点の question）と選択肢の文の「｜」を断り、どの欄かを言う。
  const problemsOf = change => { const outline = structuredClone(SAMPLE_OUTLINE); change(outline); return normalizeOutline(outline).problems; };
  for (const [label, change, pattern] of [
    ['仮定の text', o => { o.assumptions[1].text = '見るのは落ち込み｜伸びは見ない'; }, /^assumptions\[1\]\.text（仮定）: 「｜」（全角の縦棒。頁の答えの文で、項目を分ける区切り）を入れられません。「\|」（半角の縦棒）か「・」などに言い換えてください。$/u],
    ['気になった点の question', o => { o.concerns[0].question = '週に 1 回｜月に 1 回のどちらで見ますか。'; }, /^concerns\[0\]\.question（問い）: 「｜」（全角の縦棒。/u],
    ['選択肢の文', o => { o.concerns[1].options[0].label = '仮に 10%｜後で変える'; }, /^concerns\[1\]\.options\[0\]\.label[^:]*: 「｜」（全角の縦棒。/u],
  ]) {
    const problems = problemsOf(change);
    assert.equal(problems.length, 1, `${label}: ${problems.join(' / ')}`);
    assert.match(problems[0], pattern, label);
  }
  // 区切りにならない欄（ひとこと・仮定の理由・選択肢の影響など）と、半角の縦棒は断らない。
  assert.deepEqual(problemsOf(o => { o.headline = `${o.headline}（月｜週）`; o.assumptions[0].why = '理由｜補足'; o.concerns[0].options[1].effect = '影響｜補足'; o.assumptions[1].text = '落ち込み|伸び'; }), []);
  // 台帳の行から作る名前（言葉の意味の語など）と題の「｜」は、道具が「|」に置き換える（頁の文が、区切りを 1 つも余分に持たない）。
  const root = await project(t);
  const created = await createBriefIntake(root, { ...SAMPLE_REQUEST, title: '売上｜在庫の分析アプリ' });
  await recordSampleBrief(root, created);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  const { written, dom } = await shownSheet(root, options);
  assert.equal(dom.head, `骨子の確認の答え（売上|在庫の分析アプリ・版 ${written.page.version.slice(0, 12)}）`);
  for (const block of dom.blocks) assert.equal(block.name.includes('｜'), false, block.name);
  // 直しの欄・補足の欄に人が書いた「｜」と改行は、頁の script が「|」と空白に置き換える（1 行のまま。書いた文は 1 つの項目の直しとして読める）。
  const text = answerSheet(dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録｜連絡の記録も\n入れたい', 'C-01': '月初｜月末' } }).text;
  assert.equal(/[\r\n]/.test(text), false);
  assert.equal(text.split(SEP).length, 1 + written.page.items.length, '区切りは、見出しと項目の数だけ（合意の句は付かない）');
  const reply = parseBriefReply(text, written.page.items);
  assert.deepEqual(reply.problems, []);
  assert.deepEqual([reply.before, reply.extra], [[], []]);
  assert.deepEqual(reply.answers.find(entry => entry.id === 'B-03'), { id: 'B-03', answer: 'ng', note: '対策の記録|連絡の記録も 入れたい' });
  assert.equal(reply.answers.find(entry => entry.id === 'C-01').note, '月初|月末');
  // その 1 行を貼ると、今までと同じに読める（合意にせず、直しの文を出す）。
  await paste(root, text);
  const output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual(output.revise, [{ id: 'B-03', name: '範囲', answer: '×', note: '対策の記録|連絡の記録も 入れたい' }]);
});

test('AC-17: 人がまとめた文を会話に 1 回貼ると、道具（--from-reply）が読んで骨子の合意を記録する。AI は ○× を書き写さない（--quote・--check を渡さない）。○ の仮定と選んだ答えを、発言の ID と一緒に受領証と台帳に残す', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const text = answerSheet(dom, { choices: { 'C-01': 0, 'C-02': 2 }, notes: { 'C-01': '月の初めに見ます' } }).text;
  const pasted = await paste(root, text);
  const receipt = await fromReply(root, options);
  const output = lastLog();
  assert.equal(output.agreed, true);
  assert.equal(output.receipt, `work/approvals/${created.sessionId}/brief.json`);
  // 合意を記録した時の出力に、待つ前に人に伝える 1 文（tell）が付き、next は「tell を先に伝えてから展開」になった（展開の手そのものは同じ）。
  assert.equal(output.tell, '骨子の合意を記録しました。これから要件の文書と回答の画面を作ります。数分かかります。できたら、開くファイルをお伝えします。');
  assert.equal(output.next, `tell の文を先に人に伝えてから（文を変えない）、intake expand --id ${created.id} で要件の正本の組を作る。`);
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.briefVersion, written.page.version);
  // 受領証の quote は、貼られた 1 行の文を、項目ごとに行を分けた形（読んだ行を改行でつないだ物。証拠の控えも 1 項目 1 行で読める）。
  assert.equal(/[\r\n]/.test(text), false, '人が貼るのは、改行の無い 1 行');
  assert.deepEqual(receipt.route, { via: 'chat', fromReply: true, quote: asLines(text), entryId: pasted.entryId, entryAt: receipt.route.entryAt, quoteSha256: createHash('sha256').update(asLines(text)).digest('hex'), verifiedAt: receipt.route.verifiedAt });
  // 項目ごとの答えは、人が貼った文から道具が読んだ物（S・B・A・C）。
  assert.deepEqual(receipt.checks.map(check => check.id), [...SAMPLE_ITEM_IDS]);
  assert.deepEqual(receipt.checks.filter(check => !/^[CW]-/.test(check.id)), SAMPLE_ITEM_IDS.filter(id => !/^[CW]-/.test(id)).map(id => ({ id, answer: 'ok' })), '確かめる項目は、直しの文の無い ○ だけ');
  assert.deepEqual([output.notes, output.otherLines], [undefined, undefined], '合意の出力に、行き場の無い文（○ の直し・足された文）の欄は無い');
  assert.deepEqual(receipt.checks.filter(check => check.id.startsWith('C-')), [{ id: 'C-01', answer: '1', note: '月の初めに見ます' }, { id: 'C-02', answer: '3' }]);
  // ○ の仮定は「人が骨子で確かめた」、気になった点の答えは「人が選んだ」。
  assert.deepEqual(receipt.briefSheet.assumptions.map(entry => [entry.id, entry.text, entry.confirmed]), SAMPLE_OUTLINE.assumptions.map((entry, index) => [`A-0${index + 1}`, entry.text, '人が骨子で確かめた']));
  assert.deepEqual(receipt.briefSheet.concerns, [
    { id: 'C-01', question: SAMPLE_OUTLINE.concerns[0].question, answer: '1', label: '月の数字が入った後に見られれば足りる', ask: false, note: '月の初めに見ます', chosen: '人が選んだ' },
    { id: 'C-02', question: SAMPLE_OUTLINE.concerns[1].question, answer: '3', label: OUTLINE_ASK_LABEL, ask: true, chosen: '人が選んだ' }]);
  assert.equal(receipt.briefSheet.headline, SAMPLE_OUTLINE.headline);
  assert.deepEqual(receipt.brief.map(item => item.id), BRIEF_ITEMS.map(item => item.id), '台帳の根拠の行も残す');
  assert.deepEqual(validateSchema(approvalSchema, receipt), [], '受領証は承認の schema に合う');
  assert.deepEqual(JSON.parse(await readFile(receiptPath(root, created), 'utf8')), receipt);
  // 台帳にも、発言の ID と一緒に残す（版は変わらず、合意は有効のまま）。
  const manifest = await manifestOf(root, created.id);
  assert.equal(manifest.brief.confirmed.entryId, pasted.entryId);
  assert.equal(manifest.brief.confirmed.version, written.page.version);
  assert.deepEqual(manifest.brief.confirmed.assumptions.map(entry => entry.confirmed), ['人が骨子で確かめた', '人が骨子で確かめた', '人が骨子で確かめた']);
  assert.deepEqual(manifest.brief.confirmed.concerns.map(entry => [entry.id, entry.answer, entry.chosen]), [['C-01', '月の数字が入った後に見られれば足りる', '人が選んだ'], ['C-02', OUTLINE_ASK_LABEL, '人が選んだ']]);
  assert.equal((await readBriefAgreement(root, manifest)).state, 'valid');
  // 証拠の控えに、人が貼った原文が残る。
  const evidence = await readFile(join(root, receipt.evidence), 'utf8');
  assert.ok(evidence.includes('> S-01 ひとこと: ○') && evidence.includes('> この骨子で合意します。'));
  // 同じ発言で 2 度合意しない。
  await assert.rejects(fromReply(root, options), /同じ発言で 2 度承認しません/);
});

test('AC-17: 貼られた文に × か ？ か未回答があれば合意にせず、どの項目が何で直しの文が何かと次の手を出し、読んだ答えを台帳に残す（受領証は作らない）', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const pasted = await paste(root, answerSheet(dom, { marks: { 'B-03': '×', 'A-02': '？' }, notes: { 'B-03': '対策の記録も入れたい', 'C-01': '月の初めに見ます' } }).text);
  const result = await fromReply(root, options);
  const output = lastLog();
  assert.deepEqual(result, output);
  assert.equal(output.agreed, false);
  assert.deepEqual(output.revise, [{ id: 'B-03', name: '範囲', answer: '×', note: '対策の記録も入れたい' }, { id: 'A-02', name: '見るのは落ち込みだけ（急に伸びた支社には目印を付けない）', answer: '？', note: null }]);
  assert.deepEqual(output.unanswered, []);
  assert.deepEqual(output.notes, [{ id: 'C-01', name: '「週に 1 回の確認」では、何を見たいですか', note: '月の初めに見ます' }], '気になった点の補足は notes に出る（直す項目には数えない）');
  assert.deepEqual([output.otherLines, output.revoked], [undefined, undefined]);
  assert.match(output.next, new RegExp(`^× か ？ の項目を、人の直しの文に合わせて直して見せ直す: 整理した骨子を直す（JSON のファイルを直して intake brief outline --id ${created.id} --file <そのパス>。[^）]*）→ approval page --session ${created.sessionId} --gate brief --write で頁を作り直す → 出力の tell の文を人に伝えて止まる → 貼られたら approval create --session ${created.sessionId} --gate brief --via chat --from-reply。$`));
  assert.equal(existsSync(receiptPath(root, created)), false, '合意の受領証は作らない');
  let manifest = await manifestOf(root, created.id);
  assert.equal(manifest.brief.confirmed, undefined);
  assert.equal(manifest.brief.replies.length, 1);
  assert.equal(manifest.brief.replies[0].agreed, false);
  assert.equal(manifest.brief.replies[0].entryId, pasted.entryId);
  assert.equal(manifest.brief.replies[0].version, written.page.version);
  assert.deepEqual(manifest.brief.replies[0].answers.find(entry => entry.id === 'B-03'), { id: 'B-03', answer: 'ng', note: '対策の記録も入れたい' });
  assert.equal(briefVersion(manifest), written.page.version, '答えの記録は版を変えない');
  assert.equal((await readBriefAgreement(root, manifest)).state, 'none');
  // 未回答がある文・合意の行を消した文も合意にならない。
  await paste(root, answerSheet(dom, { skip: ['C-01'] }).text);
  assert.equal((await fromReply(root, options)).agreed, false);
  assert.deepEqual(lastLog().unanswered, [{ id: 'C-01', name: '「週に 1 回の確認」では、何を見たいですか' }]);
  assert.match(lastLog().next, /未回答の項目があります。.*AI が代わりに選んではいけません/);
  const noAgree = answerSheet(dom).text.replace(`${SEP}${BRIEF_REPLY_AGREE}`, '');
  assert.ok(!noAgree.includes(BRIEF_REPLY_AGREE));
  await paste(root, noAgree);
  assert.equal((await fromReply(root, options)).agreed, false);
  assert.match(lastLog().next, /合意の行（この骨子で合意します。）がありません。.*AI が合意の行を足してはいけません/);
  // 行を書き換えた文（頁に無い項目・形の違う答え）は、読めない行として断る。
  await paste(root, answerSheet(dom).text.replace('S-02 あら絵: ○', 'S-02 あら絵: たぶん ○').replace('B-01 目的: ○', 'B-09 追加: ○'));
  await assert.rejects(fromReply(root, options), /貼られた答えに読めない行があります: S-02: 答えが ○・×・？ のどれでもありません。B-09: 今の頁に無い項目です。合意を記録しません。[\s\S]*AI が答えの文を書き直してはいけません/);
  assert.equal(existsSync(receiptPath(root, created)), false);
  manifest = await manifestOf(root, created.id);
  assert.equal(manifest.brief.replies.length, 3, '合意でなかった答えを記録として残す');
  // 直して見せ直した頁に、全部 ○ の答えを貼ると合意になる（1 回貼るだけ）。
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, scope: { in: [...SAMPLE_OUTLINE.scope.in, '対策の記録'], out: ['支社長への連絡', '原因の分析'] } });
  const again = await shownSheet(root, options);
  assert.notEqual(again.written.page.version, written.page.version);
  await paste(root, answerSheet(again.dom).text);
  const receipt = await fromReply(root, options);
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.briefVersion, again.written.page.version);
});

// ---- AC-18: 貼られた文は、会話の記録の人の発言から道具が読む ----

test('AC-18: AI が書いた同じ形の文（AI の出力・道具の結果・差し込みの文）では合意にならない。人の発言に答えの文が無ければ断る', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { dom } = await shownSheet(root, options);
  const text = answerSheet(dom).text;
  assert.ok(text.endsWith(BRIEF_REPLY_AGREE));
  // 会話の記録が無い時。
  await rm(join(root, '.harness/runtime/conversation'), { recursive: true, force: true });
  await assert.rejects(fromReply(root, options), /approval create --from-reply で人の答えを読めません/);
  // AI の出力の中の同じ形の文と、人の短い相づち。
  await appendHumanTurn(root, { shown: text, quote: 'はい、それで合意します。' });
  await assert.rejects(fromReply(root, options), /人の答えを読めません: 今の会話の人の発言に、頁の「答えをまとめる」でできた文が見つかりません（AI の文・道具の結果・差し込みの文・要約は人の発言に数えません）。\n次の手: [\s\S]*AI が同じ形の文を書いても、人の答えにはなりません。/);
  // 道具の結果・差し込みの文（user の行でも人の発言でない物）と、その後の AI の文。
  const lines = [
    claudeHuman([{ type: 'tool_result', tool_use_id: 'toolu_1', content: text }]),
    claudeHuman(text, { isMeta: true }),
    claudeAssistant(`人の答えを書き写します。\n${text}`),
  ];
  await appendFile(chatTranscriptPath(root), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  await writeConversationPointer(root, chatTranscriptPath(root), { provider: 'claude' });
  await assert.rejects(fromReply(root, options), /人の答えを読めません/);
  assert.equal(existsSync(receiptPath(root, created)), false);
  assert.equal((await manifestOf(root, created.id)).brief.replies, undefined, '読めなかった時は何も残さない');
  // 駆動役・ループの中では人の答えを読めない（今の照合のまま）。
  await paste(root, text);
  process.env.HARNESS_LOOP_ID = 'loop-1';
  try { await assert.rejects(fromReply(root, options), /駆動役・自律ループの中では/); } finally { delete process.env.HARNESS_LOOP_ID; }
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 人が貼った文なら読める（上の断りが空振りでない）。
  assert.equal((await fromReply(root, options)).decision, 'approved');
});

test('AC-18: 版の違う文（前の頁への答え）・頁を作る前の発言・今の版の頁が無い時は断り、頁を作り直して見せ直すと言う', async t => {
  const { root, created, options } = await sampleIntake(t);
  // 今の版の頁をまだ作っていない。
  await assert.rejects(fromReply(root, options), /今の版の控えの頁がありません/);
  const first = await shownSheet(root, options);
  await paste(root, answerSheet(first.dom).text);
  // 貼った後に整理を直した（版が変わる）: 頁を作り直す前は「頁が無い・見た後に変わった」、作り直した後は「版が違う」。
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, headline: '直したひとこと。落ち込んだ支社を会議の前に見つける画面です。' });
  await assert.rejects(fromReply(root, options), /見た後に変わった|今の版の控えの頁がありません/);
  const second = await shownSheet(root, options);
  assert.notEqual(second.written.page.version, first.written.page.version);
  await assert.rejects(fromReply(root, options), new RegExp(`版が違う: 一番新しい貼られた答えは、今の骨子の 1 枚の物ではありません（答えの版 ${first.written.page.version.slice(0, 12)}、今の版 ${second.written.page.version.slice(0, 12)}）。前の頁への答えでは合意を記録しません。\\n次の手: approval page --session ${created.sessionId} --gate brief --write で骨子の 1 枚を作り直し`));
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 頁を作る前の発言は使わない: 今の版の答えの文が貼られていても、今の版の頁を最初に作った時刻がその発言より後なら断る。
  // 同じ版の頁は、作り直しても最初に作った時刻を保つので、新しい版（3 つ目）で確かめる: 頁を書かずに答えの文を作って貼り、その発言より後の時刻で頁を初めて作る。
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, headline: 'もう一度直したひとこと。落ち込んだ支社を会議の前に見つける画面です。' });
  const draft = sheetDom(renderDecisionPageHtml(await buildDecisionPage(root, options)));
  await paste(root, answerSheet(draft).text);
  const shownAt = new Date(Date.parse(await lastHumanAt(root)) + 500).toISOString();
  const third = await shownSheet(root, options, shownAt);
  assert.notEqual(third.written.page.version, second.written.page.version);
  assert.equal(draft.head, third.dom.head, '貼った文は、今の版の頁の物と同じ形');
  const beforeShown = /今の版の控えの頁を作った時（[^）]+）より後の物ではありません。頁を見る前の言葉では承認しません。/;
  await assert.rejects(fromReply(root, options), beforeShown);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 同じ版の頁を、前の時刻を渡して作り直しても、最初に作った時刻は変わらない（見せる前の発言を、作り直しで「見せた後」に替えられない）。
  await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  await assert.rejects(fromReply(root, options), beforeShown);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 見せた後の発言なら通る。
  await paste(root, answerSheet(third.dom).text);
  const receipt = await fromReply(root, options);
  assert.equal(receipt.briefVersion, third.written.page.version);
});

test('同じ版の頁を作り直しても、頁の指定の最初に作った時刻（createdAt）を保つ。× を貼った後に AI が頁を作り直しても、貼られた × は「頁を作る前の発言」にならず、読める', async t => {
  const { root, created, options } = await sampleIntake(t);
  const first = await shownSheet(root, options);
  const specOf = async written => JSON.parse(await readFile(join(root, written.specPath), 'utf8'));
  assert.equal((await specOf(first.written)).createdAt, BRIEF_SHOWN_AT);
  assert.equal((await specOf(first.written)).remadeAt, undefined);
  // 人が × を貼った後に、AI が中身を変えずに頁を作り直す（今の時刻 = 貼った発言より後）。
  await paste(root, answerSheet(first.dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text);
  const remadeAt = '2027-06-01T00:00:00.000Z';
  const again = await shownSheet(root, options, remadeAt);
  assert.equal(again.written.page.version, first.written.page.version);
  assert.equal(again.written.specPath, first.written.specPath);
  assert.equal(again.html, first.html, '版が同じなら、頁の中身も同じ');
  const spec = await specOf(again.written);
  assert.equal(spec.createdAt, BRIEF_SHOWN_AT, '最初に作った時刻を保つ');
  assert.equal(spec.remadeAt, remadeAt, '作り直した時刻は別の欄に残す');
  // 貼られた × は読める（合意にせず、直す所を出す）。
  const output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual(output.revise, [{ id: 'B-03', name: '範囲', answer: '×', note: '対策の記録も入れたい' }]);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 版が変わった頁は、新しい時刻で作る（前の版の時刻を引き継がない）。
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, scope: { in: [...SAMPLE_OUTLINE.scope.in, '対策の記録'], out: ['支社長への連絡', '原因の分析'] } });
  const next = await shownSheet(root, options, remadeAt);
  assert.notEqual(next.written.page.version, first.written.page.version);
  assert.equal((await specOf(next.written)).createdAt, remadeAt);
  assert.equal((await specOf(next.written)).remadeAt, undefined);
});

test('--from-reply は骨子の合意の会話の道だけで使い、--quote・--check と一緒には使えない。会話に文で答えた時の --quote と --check は S・A・C の ID も受け、気になった点の値は選択肢の番号', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  await paste(root, answerSheet(dom).text);
  for (const [extra, pattern] of [
    [{ quote: 'この骨子で合意します。' }, /--from-reply の時は --quote を指定しません（道具が会話の記録の人の発言から答えを読みます。AI は ○× を書き写しません）/],
    [{ check: ['S-01=ok'] }, /--from-reply の時は --check を指定しません/],
    [{ via: 'board' }, /--from-reply は --via chat と一緒に使います/],
    [{ from_reply: 'yes' }, /--from-reply は値を取りません/],
  ]) await assert.rejects(createApproval(root, { ...options, via: 'chat', from_reply: true, ...extra }), pattern);
  await assert.rejects(createApproval(root, { session: created.sessionId, gate: 'ui-mock', via: 'chat', from_reply: true }), /--from-reply は、骨子の合意（--gate brief）だけで使います/);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 会話に文で答えた時（--quote と --check）。全部の項目（S・B・A・C）が要る。C の値は選択肢の番号。
  const quote = '全部合っています。週 1 回の件は月の数字が入った後で足ります。幅は佐藤さんを待ちます。この骨子で合意します。';
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote });
  const checks = written.page.items.map(item => `${item.id}=${item.kind === 'choice' ? (item.id === 'C-02' ? '2' : '1') : 'ok'}`);
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check: checks.filter(value => !value.startsWith('A-03')) }), /答えの無い項目 A-03/);
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check: checks.map(value => (value === 'C-01=1' ? 'C-01=月の数字が入った後に見られれば足りる' : value)) }),
    /会話の答え（--check）が頁の項目と合いません[\s\S]*骨子の 1 枚の気になった点（C-01 など）の値は、選んだ選択肢の番号です（1 から。最後の番号が「分からない・ほかの人に聞く」。例: --check C-01=2）/);
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check: checks.map(value => (value === 'S-02=ok' ? 'S-02=ng' : value)) }), /確かめた（ok）でない項目 S-02=ng/);
  const receipt = await createApproval(root, { ...options, via: 'chat', quote, check: checks });
  assert.equal(receipt.route.fromReply, undefined);
  assert.equal(receipt.route.quote, quote);
  assert.deepEqual(receipt.briefSheet.concerns.map(entry => [entry.id, entry.label]), [['C-01', '月の数字が入った後に見られれば足りる'], ['C-02', '佐藤さんの答えを待ってから進める']]);
  assert.deepEqual(validateSchema(approvalSchema, receipt), []);
});

// 手順（define-work）に書いた整理した骨子の形の例を、文書から読んで道具に渡す。例は、成功の姿（B-05）をまだ聞いていない骨子の物で、
// 道具が出す未決の行を open の item つきの 1 件が言い直している。
test('define-work の整理した骨子の形の例は、成功の姿をまだ聞いていない骨子にそのまま記録でき、足りない物（gaps）が無く、骨子の 1 枚を作れる。例から B-05 の言い直しを抜くと作れない', async t => {
  const skill = await readFile(join(repository, 'harness/skills/define-work/SKILL.md'), 'utf8');
  const fence = '`'.repeat(3);
  const from = skill.indexOf('形の例（題材は在庫の点検');
  assert.ok(from > 0, 'define-work に形の例がある');
  const block = skill.slice(skill.indexOf(`${fence}json`, from) + `${fence}json`.length);
  const example = JSON.parse(block.slice(0, block.indexOf(fence)));
  assert.deepEqual(example.open.filter(entry => entry.item).map(entry => [entry.item, entry.key ?? null]), [['B-05', null]], '例に、道具の未決の行（成功の姿）の言い直しが 1 件ある');
  const { root, created, options } = await sampleIntake(t, { words: SAMPLE_WORDS.filter(row => ['B-01', 'B-02', 'B-03', 'B-04'].includes(row.item)), outline: example });
  assert.deepEqual([lastLog().gaps, lastLog().restate], [[], []]);
  const shown = await shownSheet(root, options);
  assert.deepEqual([...section(shown.html, 'まだ決まっていないこと').matchAll(/<tr><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map(match => [match[1], match[2]]),
    [['何個の差から目印を付けるか', '倉庫の責任者']], '成功の姿は、書く欄があるので、この一覧には出さない');
  assert.ok(shown.html.includes('空のまま進めると、要件の回答の画面でもう一度聞きます。聞く相手は「倉庫の責任者」です。'), '聞く相手は、書く欄の説明に出す');
  // 例から言い直しを抜くと、足りない物に出て、頁を作れない。
  await recordOutline(root, created.id, { ...example, open: example.open.filter(entry => !entry.item) });
  assert.match(lastLog().gaps.join('\n'), /^未決の行「成功の姿（まだ聞いていない）」を、整理した骨子の open で言い直していません。open に \{ "item": "B-05", "text": "何が決まっていないか", "ask": "誰に聞くか" \} を足してください/);
  await assert.rejects(writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT }), error => error.code === BRIEF_OUTLINE_MISSING_CODE);
});

// 手順（define-work）とコマンド一覧（CLI_REFERENCE）に書いた「会話に文で答えた時」の --check の例を、文書から読んで道具に渡す。
// 例の骨子は、あら絵なし・根拠は目的と使う人と場面と範囲だけ・仮定 1 件・気になった点 1 件（頁の項目は S-01・B-02・B-03・B-01・A-01・C-01）。
test('define-work と CLI_REFERENCE の「会話に文で答えた時」の --check の例は、--show の pageItems と同じ項目で、その例のまま骨子の合意を記録できる', async t => {
  const example = /例 `((?:--check [SBAC]-\d{2}=[a-z0-9]+ ?)+)`/;
  const [skill, reference] = await Promise.all(['harness/skills/define-work/SKILL.md', 'docs/harness/operations/CLI_REFERENCE.md'].map(path => readFile(join(repository, path), 'utf8')));
  const written = example.exec(skill)?.[1] ?? null;
  assert.ok(written, 'define-work に --check の例がある');
  assert.equal(example.exec(reference)?.[1] ?? null, written, 'CLI_REFERENCE の例は define-work と同じ');
  const checks = written.split('--check ').map(value => value.trim()).filter(Boolean);
  const { sketch, items, assumptions, concerns, open, ...rest } = SAMPLE_OUTLINE;
  // 根拠は目的・使う人・範囲だけ。記録の無いデータ（B-04）と成功の姿（B-05）は、道具が出す未決の行を open で言い直す（頁の項目は増えない）。
  const { root, created, options } = await sampleIntake(t, { words: SAMPLE_WORDS.slice(0, 3), outline: { ...rest, items: { 'B-01': items['B-01'] }, assumptions: assumptions.slice(0, 1), concerns: concerns.slice(0, 1),
    open: [{ text: '売上のデータがどこにあり、誰が管理しているか', item: 'B-04' }, { text: '何がどう変われば、使えると言えるか', item: 'B-05' }] } });
  const shown = await showIntakeBriefOutline(root, { id: created.id });
  assert.deepEqual(shown.gaps, []);
  // 「誰に確かめるか」の 4 つ（W）は、会話の言葉の道では省ける（AI の仮の割り当てが無い骨子。省いた事は、依頼した人に確かめる）ので、例に無い。
  assert.deepEqual(checks.map(value => value.split('=')[0]), shown.pageItems.map(item => item.id).filter(id => !id.startsWith('W-')), '例の項目は、--show の pageItems の項目（誰に確かめるかの 4 つを除く）と同じ並び');
  assert.ok(checks.every(value => (value.startsWith('C-') ? /^C-\d{2}=\d+$/.test(value) : value.endsWith('=ok'))), '確かめる項目は ok、気になった点は選択肢の番号');
  await shownSheet(root, options);
  const quote = '全部合っています。週 1 回の件は月の途中の売上も見たいです。この骨子で合意します。';
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote });
  const receipt = await createApproval(root, { ...options, via: 'chat', quote, check: checks });
  assert.deepEqual(receipt.checks.map(check => `${check.id}=${check.answer}`), checks);
  assert.deepEqual(receipt.briefSheet.concerns.map(entry => [entry.id, entry.label]), [['C-01', '月の途中の売上も見たい']]);
  assert.deepEqual(validateSchema(approvalSchema, receipt), []);
  // 前の例の形（B-01〜B-07 の全部に ok を並べる）は、頁に無い項目と答えの無い項目で断られる。
  const old = ['B-01', 'B-02', 'B-03', 'B-04', 'B-05', 'B-06', 'B-07'].map(id => `${id}=ok`);
  const again = '前の言い方でも合意します。この骨子で合意します。';
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote: again });
  await assert.rejects(createApproval(root, { ...options, via: 'chat', quote: again, check: old }), /答えの無い項目 S-01、A-01、C-01。頁に無い項目 B-04、B-05、B-06、B-07/);
});

test('AC-17: board の「確かめて答える: 骨子の合意」も同じ項目（S・B・A・C）で動き、整理した骨子が無い時は開けずに次の手を出す', async t => {
  const { root } = await installedProject(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  await recordSampleBrief(root, created, { outline: null });
  const blocked = (await gateActions(root, created.sessionId)).buttons.find(button => button.gate === BRIEF_GATE);
  assert.equal(blocked.available, false);
  assert.match(blocked.reason, /人の言葉の写しだけの頁は作りません/);
  assert.equal(blocked.next, 'AI が整理した骨子（intake brief outline）を書いて記録してから、頁を開き直してください。');
  assert.equal(blocked.command, `node tools/harness.mjs approval create --session ${created.sessionId} --gate brief --via chat --from-reply`);
  await recordOutline(root, created.id, SAMPLE_OUTLINE);
  const data = await decisionPageData(root, created.sessionId, BRIEF_GATE);
  assert.equal(data.ok, true, data.error);
  assert.deepEqual(data.items.map(item => item.id), [...SAMPLE_ITEM_IDS]);
  assert.deepEqual(data.items.find(item => item.id === 'C-01').choices.map(choice => [choice.value, choice.label]), [['1', '月の数字が入った後に見られれば足りる'], ['2', '月の途中の売上も見たい'], ['3', OUTLINE_ASK_LABEL]]);
  assert.deepEqual(data.brief, { intakeId: created.id, request: { title: SAMPLE_REQUEST.title, summary: SAMPLE_REQUEST.summary } });
  // 誰に確かめるかの 4 つ（W）は、1 番（依頼した人）を選ぶ（2 番は、この骨子では「ほかの人（名前を書く）」で、名前が要る）。
  const checks = data.items.map(item => ({ id: item.id, answer: item.kind !== 'choice' ? 'ok' : item.id.startsWith('W-') ? '1' : '2' }));
  const refused = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks: checks.map(check => (check.id === 'A-01' ? { ...check, answer: 'ng' } : check)), decision: 'approve' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /○ でない項目があります: A-01/);
  const approved = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks, decision: 'approve' });
  assert.equal(approved.ok, true, approved.error);
  const receipt = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
  assert.equal(receipt.route.via, 'board');
  assert.deepEqual(receipt.briefSheet.concerns.map(entry => entry.label), ['月の途中の売上も見たい', '佐藤さんの答えを待ってから進める']);
  assert.deepEqual(receipt.briefSheet.assumptions.map(entry => entry.confirmed), ['人が骨子で確かめた', '人が骨子で確かめた', '人が骨子で確かめた']);
  assert.deepEqual(validateSchema(approvalSchema, receipt), []);
});

// ---- AC-19: 展開 ----

test('AC-19: 合意した整理の文・○ の仮定・気になった点の答えは、展開の後の文書に人が確かめた物として入り、回答の画面の「AI が足したこと」に確かめていない行として出ない。「分からない・ほかの人に聞く」を選んだ点と、まだ決まっていないことは未決の行になる', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { dom } = await shownSheet(root, options);
  await paste(root, answerSheet(dom, { choices: { 'C-01': 0, 'C-02': 2 }, notes: { 'C-01': '月の初めに見ます' } }).text);
  await fromReply(root, options);
  const expanded = await expandIntake(root, { id: created.id });
  const output = lastLog();
  // unknowns は、「分からない・ほかの人に聞く」を選んだ点 1 件と、整理した骨子のまだ決まっていないこと 2 件（台帳の「分からない」の行の言い直し 1 件と、AI が足した 1 件）。
  assert.deepEqual(output.fromBrief, { text: '合意した整理の文（ひとこと・目的・使われ方・やること・やらないこと・項目ごとの受け取り）を docs/product/requirements/00-目的と範囲.md と最初の要求の文書の説明に入れた', confirmedAssumptions: 3, chosen: 1, unknowns: 3 });
  assert.deepEqual(output.closedQuestions, ['Q-01', 'Q-02', 'Q-04']);
  // 00-目的と範囲: 人の言葉の写しでなく、人が確かめた整理の文。出どころは「骨子の合意で確かめた文」で、根拠の人の言葉を添える。
  const product = await readFile(join(root, SET, '00-目的と範囲.md'), 'utf8');
  const part = heading => product.slice(product.indexOf(`## ${heading}\n`), product.indexOf('\n## ', product.indexOf(`## ${heading}\n`) + 1));
  assert.ok(part('背景と目的').includes(`${SAMPLE_OUTLINE.headline}\n\n${SAMPLE_OUTLINE.items['B-01']}\n\n出どころ: 骨子の合意 `));
  assert.match(part('背景と目的'), /出どころ: 骨子の合意 \d{4}-\d{2}-\d{2} で確かめた文（根拠: 依頼した人の言葉「毎月の営業会議の前に、前の年より落ちている支社を見つけて、支社長に理由を聞いて対策を決めたいです。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。」）/);
  assert.ok(part('利用者と関係者').includes('| 営業責任者 1 人 営業企画 3 人 | — | — | いつ 毎月の営業会議の前 週 1 回の確認／何を見て 8 支社の、前の年の同じ月との比較 落ち込みの目印／何を決める どの支社長に理由を聞くか 訪問の強化・販促などの対策 |'));
  assert.ok(part('範囲').includes(['| 支社ごとの、前の年の同じ月との比較の一覧 | 作る | 骨子の合意で確かめた |', '| 落ち込んだ支社の目印 | 作る | 骨子の合意で確かめた |', '| 支社長への連絡 | 作らない | 骨子の合意で確かめた |', '| 対策の記録 | 作らない | 骨子の合意で確かめた |', '| 原因の分析 | 作らない | 骨子の合意で確かめた |'].join('\n')));
  for (const heading of ['背景と目的', '利用者と関係者', '範囲']) assert.doesNotMatch(part(heading), /未確定/, `${heading} に雛形の残りが無い`);
  // 最初の要求の文書の説明: 整理の文（根拠つき）・人が骨子で確かめた前提・人が選んだこと。
  const requirementPath = expanded.createdDocuments.find(path => /要求\/REQ-\d+/.test(path));
  const requirement = await readFile(join(root, requirementPath), 'utf8');
  const description = requirement.slice(requirement.indexOf('## 説明'), requirement.indexOf('## 業務での使われ方'));
  assert.match(description, /骨子の合意で決めたこと（骨子の合意 \d{4}-\d{2}-\d{2} で、依頼した人が骨子の 1 枚で確かめた文。括弧の中は根拠）。/);
  assert.ok(description.includes(`- ひとことで言うと: ${SAMPLE_OUTLINE.headline}\n`));
  assert.ok(description.includes('- 今回やること: 支社ごとの、前の年の同じ月との比較の一覧、落ち込んだ支社の目印（根拠: 依頼した人の言葉「見るだけでよいです。支社長への連絡や対策の記録、原因の分析は今回は要りません。」）\n- 今回やらないこと: 支社長への連絡、対策の記録、原因の分析\n'));
  assert.ok(description.includes(`- 成功の姿: ${SAMPLE_OUTLINE.items['B-05']}（根拠: 依頼した人の言葉「会議の前に、落ちた支社が先に分かっている状態です。」）\n`));
  assert.ok(description.includes(`- データ: ${SAMPLE_OUTLINE.items['B-04']}（根拠: 依頼した人の言葉「Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。」）\n`));
  assert.ok(description.includes(`人が骨子で確かめた前提（AI が置いた仮定を骨子の 1 枚に出し、依頼した人が合っていると答えた物。確かめ済みなので聞き直さない）。\n\n${SAMPLE_OUTLINE.assumptions.map(entry => `- ${entry.text}`).join('\n')}\n`));
  assert.ok(description.includes('骨子の合意で人が選んだこと（AI が気になった点に、依頼した人が骨子の 1 枚で選んだ答え。決まったこと）。\n\n- 「週に 1 回の確認」では、何を見たいですか。 → 月の数字が入った後に見られれば足りる（補足: 月の初めに見ます）\n'));
  assert.ok(!description.includes('落ち込みの幅（何 % から目印か）'), '「分からない・ほかの人に聞く」を選んだ点は、決まったことに入れない');
  assert.doesNotMatch(description, /^\s*-?\s*[SBAC]-\d{2}/m, '骨子の 1 枚の項目の ID を文書に書かない');
  // 未決の行: 「分からない・ほかの人に聞く」を選んだ気になった点、整理した骨子のまだ決まっていないこと（台帳の「分からない」の行（言葉の意味「異常」）を
  // 言い直した 1 件と、AI が足した 1 件）。どれも承認を止める。台帳の行は、言い直した文の 1 件だけになる（道具の文の行と 2 件にならない）。
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  const briefIssues = model.issues.filter(issue => issue.title.includes('（骨子の未決）'));
  assert.deepEqual(briefIssues.map(issue => issue.title), [
    '落ち込みの幅（何 % から目印か）が佐藤さんから返るまで、どう進めますか（骨子の未決）',
    'どれだけ落ちたら「異常」として目印を付けるか（骨子の未決）',
    'テーブルの列・何年分あるか・いつ最新の月が入るか（骨子の未決）',
  ]);
  assert.equal(briefIssues.filter(issue => issue.title.includes('異常')).length, 1, '「異常」の未決は 1 件だけ');
  assert.deepEqual(briefIssues.map(issue => issue.id), expanded.briefIssues);
  const issuesText = await readFile(join(root, SET, '30-未決.md'), 'utf8');
  for (const issue of briefIssues) assert.equal(issuesText.split('\n').find(line => line.includes(`| ${issue.id} |`)).split('|')[3].trim(), `止める（${SAMPLE_REQUEST.title}）`, `${issue.id} は承認を止める`);
  // ○ の仮定と選んだ答えは、要求・業務の決まり・非機能の行（AI が足した、確かめていない行）になっていない。
  const confirmed = [...SAMPLE_OUTLINE.assumptions.map(entry => entry.text), '月の数字が入った後に見られれば足りる'];
  const aiAdded = Object.values(model.definitions).filter(definition => ['REQ', 'BR', 'NF'].includes(definition.kind) && isAiAdded(definition.source));
  for (const text of confirmed) assert.ok(!aiAdded.some(definition => JSON.stringify(definition).includes(text)), `AI が足した行に出ない: ${text}`);
  // 雛形を埋めて作った回答の画面でも、聞き直さない（問い・印を付ける行のどこにも、○ の仮定と選んだ答えが出ない）。未決にした物は問いとして出る。
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  const sheet = await readFile(join(root, SET, '表示/回答-依頼した人.html'), 'utf8');
  const data = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(sheet)[1];
  const shownText = JSON.stringify(JSON.parse(data));
  for (const text of confirmed) assert.ok(!shownText.includes(text), `回答の画面で聞き直さない: ${text}`);
  assert.ok(shownText.includes('テーブルの列・何年分あるか・いつ最新の月が入るか'), '未決にした物は回答の画面で聞く');
  // 骨子で権限を聞かなかった依頼（印の付いた点が無い）では、展開の後の回答の画面に「権限」の問いが、候補つきで 1 回出る。
  const permissionIssues = model.issues.filter(issue => issue.title.includes('非機能の観点「権限」'));
  assert.equal(permissionIssues.length, 1, '権限の観点の未決は 1 件');
  const permissionShown = JSON.parse(data).qs.filter(question => question.id === permissionIssues[0].id);
  assert.equal(permissionShown.length, 1, '回答の画面に 1 回だけ出る');
  for (const text of ['使う人によって違いますか', '全員が同じ物を見てよい', '役割・部署・担当によって、見える範囲（行）が違う', '見える範囲は同じだが、一部の項目（金額・個人の情報など）を見せない人がいる', '範囲も項目も、人によって違う']) {
    assert.ok(JSON.stringify(permissionShown[0]).includes(text), `回答の画面の権限の問いにある: ${text}`);
  }
  // 目的と範囲の問いは閉じている（答えは人の言葉の行。照合の記録を持つ）。
  for (const [questionId, itemId] of [['Q-01', 'B-01'], ['Q-02', 'B-03']]) {
    const question = expanded.questions.find(item => item.id === questionId);
    assert.equal(question.status, 'answered');
    assert.equal(question.answeredVia, 'chat');
    assert.equal(question.answer, expanded.brief.items[itemId][0].answer);
  }
});

// ---- 気になった点の印（aspect: 権限）: 骨子で答えた事を、展開の後にもう 1 回聞かない ----

// 見本の整理した骨子に、印（aspect: 権限）の付いた気になった点を 1 件足した物（使う人の役割が 2 つある依頼の形）。
const PERMISSION_CONCERN = Object.freeze({
  question: '支社長は、ほかの支社の数字も見てよいですか。', note: '使う人に「営業責任者」と「各支社長」がいるので聞いています。', aspect: '権限',
  options: [{ label: '全員が、全部の支社を見てよい', effect: '見え方を分けません' }, { label: '支社長は自分の支社だけ。責任者は全部', effect: '人によって見える行を分けます' }, { label: '支社は全部見てよいが、粗利などの一部の項目は責任者だけ', effect: '人によって項目を隠します' }],
});
const OUTLINE_WITH_PERMISSION = Object.freeze({ ...SAMPLE_OUTLINE, concerns: [...SAMPLE_OUTLINE.concerns, PERMISSION_CONCERN] });
// 02-全体に関わること の観点の行（列: 決めること・ID・観点・値・答える人・出どころ・状態・未決）。
const aspectRowOf = async (root, aspect) => {
  const line = (await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8')).split('\n').find(row => row.split('|')[3]?.trim() === aspect);
  const [title, id, , value, answerer, source, status, issue] = line.split('|').slice(1, -1).map(text => text.trim());
  return { line, title, id, value, answerer, source, status, issue };
};
const permissionIssuesOf = model => model.issues.filter(issue => issue.title.includes('非機能の観点「権限」'));
const blockerCodes = async (root, id) => {
  const { checkRequirementSet } = await import('../tools/lib/requirements-views.mjs');
  return (await checkRequirementSet(join(root, SET), { tier: 2 })).errors.filter(entry => entry.id === id).map(entry => entry.code);
};

test('気になった点の印（aspect）: 書けるのは「権限」だけで、知らない値と 2 件めは、何を書けばよいかを言って断る。印の無い点は今までどおり', () => {
  const { OUTLINE_CONCERN_ASPECTS, OUTLINE_USAGE } = outlineModule;
  assert.deepEqual([...OUTLINE_CONCERN_ASPECTS], ['権限']);
  assert.deepEqual([...OUTLINE_CONCERN_ASPECTS], [...BRIEF_CONCERN_ASPECTS], '道具の 2 か所の一覧は同じ');
  const made = normalizeOutline(structuredClone(OUTLINE_WITH_PERMISSION));
  assert.deepEqual(made.problems, []);
  assert.deepEqual(made.outline.concerns.map(entry => entry.aspect ?? null), [null, null, '権限'], '印は付けた点にだけ残る');
  const unknown = structuredClone(OUTLINE_WITH_PERMISSION);
  unknown.concerns[2].aspect = '費用';
  assert.deepEqual(normalizeOutline(unknown).problems, ['concerns[2].aspect: 書ける印は「権限」だけです（指定: 費用）。使う人によって見えるデータが違うかを聞く点にだけ "aspect": "権限" を付け、ほかの点には aspect を書きません。']);
  const twice = structuredClone(OUTLINE_WITH_PERMISSION);
  twice.concerns[0].aspect = '権限';
  assert.deepEqual(normalizeOutline(twice).problems, ['concerns: 印 "aspect": "権限" の付いた点が 2 件あります（同じ事は 1 回だけ聞くので、1 件にまとめてください）。']);
  assert.ok(OUTLINE_USAGE.includes('任意の印 "aspect": "権限" を 1 件だけ付けられる'), '形の説明に印がある');
});

test('気になった点の印（aspect: 権限）: 人が骨子の 1 枚で選んだ答えは、展開が 02 の権限の行に入れ、同じ問いの未決を立てず、回答の画面で聞き直さない。行は骨子の合意の記録と受領証に照らし、出どころにそう書いただけの行・書き換えた行は承認を止める', async t => {
  const { root, created, options } = await sampleIntake(t, { outline: OUTLINE_WITH_PERMISSION });
  const { dom, html } = await shownSheet(root, options);
  assert.ok(section(html, '合意の後に起きること').includes('残りの細かい決め事（データの持ち出し、費用、使う環境など 10 問ほど）'), 'この頁で聞く「見てよい範囲」を、後で聞く物に挙げない');
  await paste(root, answerSheet(dom, { choices: { 'C-01': 0, 'C-02': 0, 'C-03': 1 } }).text);
  await fromReply(root, options);
  const expanded = await expandIntake(root, { id: created.id });
  const chosen = '支社長は自分の支社だけ。責任者は全部';
  // 02 の権限の行: 値は人が選んだ答え、出どころは骨子の合意（版つき）、状態は合意、未決は無い。
  const row = await aspectRowOf(root, '権限');
  assert.equal(row.value, chosen);
  assert.equal(row.title, PERMISSION_CONCERN.question);
  assert.match(row.source, /^依頼した人が骨子の 1 枚で選んだ答え（骨子の合意 \d{4}-\d{2}-\d{2}。版 [0-9a-f]{16}）$/);
  assert.equal(isAiAdded(row.source), false, '人の答えとして数える出どころ');
  assert.deepEqual([row.answerer, row.status, row.issue], ['依頼した人', '合意', '—']);
  // 同じ問いの未決を立てない（ほかの重い観点の未決は今までどおり 5 件）。
  let model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  assert.deepEqual(permissionIssuesOf(model), [], '権限の観点の未決を立てない');
  assert.equal(model.issues.filter(issue => issue.title.endsWith('（非機能の観点）')).length, 5, 'ほかの重い観点は今までどおり聞く');
  assert.ok(!model.issues.some(issue => issue.title.includes('支社長は、ほかの支社')), '骨子で答えた問いは未決に無い');
  // 骨子の合意の記録（取り込みの記録）と依頼の記録に、行・値・版・受領証を残す。
  const manifest = await manifestOf(root, created.id);
  const recordPath = join(root, SET, '取り込みの記録.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  const entry = { id: row.id, aspect: '権限', value: chosen, intake: created.id, concern: 'C-03', briefVersion: manifest.brief.expandedVersion, receipt: `work/approvals/${manifest.sessionId}/brief.json` };
  // expandedBy は、道具が展開した組の印の 2 つ目の置き場（展開が依頼の ID を書く）。
  assert.deepEqual(record, { schemaVersion: 1, sections: [], briefAgreements: [entry], expandedBy: [created.id] });
  assert.deepEqual(expanded.briefAspects, [{ id: row.id, aspect: '権限', value: chosen, concern: 'C-03', briefVersion: manifest.brief.expandedVersion }]);
  assert.deepEqual(lastLog().briefAspects, [{ id: row.id, aspect: '権限', value: chosen }]);
  // 展開の出力の知らせ: 埋めた行を書き直さず、聞き直さない、と 1 行出る。
  assert.deepEqual(lastLog().notes.filter(note => note.includes('権限')), [`docs/product/requirements/02-全体に関わること.md の権限の行（${row.id}）は、人が骨子の 1 枚で選んだ答え「${chosen}」で埋めました。書き直さず、聞き直しません（値や出どころを変えると、承認が止まります）。`]);
  // 雛形を埋めた後の点検で、この行は止まらない。回答の画面は、同じ問いを出さない（問いにも、印を付ける行にも）。
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  assert.deepEqual(await blockerCodes(root, row.id), [], '骨子の合意の記録と合う行は止まらない');
  const sheet = await readFile(join(root, SET, '表示/回答-依頼した人.html'), 'utf8');
  const shown = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(sheet)[1]);
  assert.ok(!shown.qs.some(question => /使う人によって違いますか|支社長は、ほかの支社/.test(JSON.stringify(question))), '回答の画面に同じ問いが出ない');
  assert.ok(!shown.ai.some(entry => entry.id === row.id), '印を付ける行（AI が足したこと）にも出ない');
  assert.ok(shown.qs.some(question => JSON.stringify(question).includes('関係のない人に見られると困りますか')), 'ほかの重い観点は問いに出る');
  // 承認の止め（要件の点検）: 値を書き換えた行・記録の無い行・出どころにそう書いただけの行は heavy-aspect-provisional で止まる。
  const overallPath = join(root, SET, '02-全体に関わること.md');
  const overall = await readFile(overallPath, 'utf8');
  const filledRow = (await aspectRowOf(root, '権限')).line;
  const withRow = async line => { await writeFile(overallPath, overall.replace(filledRow, line)); const { refreshRequirementViews } = await import('../tools/lib/requirements-approval.mjs'); await refreshRequirementViews(root, { tier: 2 }); };
  await withRow(filledRow.replace(chosen, '全員が、全部の支社を見てよい'));
  assert.deepEqual(await blockerCodes(root, row.id), ['heavy-aspect-provisional'], '選んだ答えと違う値に書き換えた行は止まる');
  const { requirementApprovalStatus } = await import('../tools/lib/requirements-approval.mjs');
  const status = await requirementApprovalStatus(root, manifest.artifacts.requirementPath);
  assert.equal(status.canApprove, false);
  assert.deepEqual(status.heavyAspectProvisional.map(gap => gap.id), [row.id], '承認の止めにも出る');
  await withRow(filledRow);
  await writeFile(recordPath, `${JSON.stringify({ ...record, briefAgreements: [] }, null, 2)}\n`);
  assert.deepEqual(await blockerCodes(root, row.id), ['heavy-aspect-provisional'], '骨子の合意の記録が無い行（出どころにそう書いただけ）は止まる');
  await writeFile(recordPath, `${JSON.stringify({ ...record, briefAgreements: [{ ...entry, briefVersion: 'f'.repeat(64) }] }, null, 2)}\n`);
  assert.deepEqual(await blockerCodes(root, row.id), ['heavy-aspect-provisional'], '版の違う記録とは合わない');
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  // AI が出どころを「人」「骨子の合意」と書いただけの行は、今までどおり止まる（重い観点の仮の答え・AI の提案だけの合意）。
  for (const [source, state, codes] of [['人', '提案', ['heavy-aspect-provisional']], ['骨子の合意', '提案', ['heavy-aspect-provisional']], ['骨子の合意', '合意', ['ai-proposal-agreed', 'heavy-mark-not-from-screen']]]) {
    await withRow(filledRow.replace(row.source, source).replace('| 合意 |', `| ${state} |`));
    assert.deepEqual((await blockerCodes(root, row.id)).sort(), codes, `出どころ「${source}」・状態「${state}」の行は止まる`);
  }
  await withRow(filledRow);
  assert.deepEqual(await blockerCodes(root, row.id), []);
  // 依頼の承認（intake approve）は、記録を受領証と版と人が選んだ答えで照らす。行・記録・依頼の記録を全部、別の答えに書き換えても通らない。
  const forged = '全員が、全部の支社を見てよい';
  await withRow(filledRow.replace(chosen, forged));
  await writeFile(recordPath, `${JSON.stringify({ ...record, briefAgreements: [{ ...entry, value: forged }] }, null, 2)}\n`);
  assert.deepEqual(await blockerCodes(root, row.id), [], '行と記録だけを見る点検は通る（受領証は依頼の承認が照らす）');
  await assert.rejects(approveAsHuman(root, { id: created.id, actor: '依頼した人' }), /骨子の合意で埋めた行を、受領証と照らせません: [^\n]*その依頼の記録に、この行を骨子の合意で埋めた記録がありません/);
  await writeFile(manifestPathOf(root, created.id), `${JSON.stringify({ ...manifest, briefAspects: [{ ...manifest.briefAspects[0], value: forged }] }, null, 2)}\n`);
  await assert.rejects(approveAsHuman(root, { id: created.id, actor: '依頼した人' }), /骨子の合意で埋めた行を、受領証と照らせません: [^\n]*骨子の合意の受領証で人が選んだ答えが、記録の値「全員が、全部の支社を見てよい」と違います/);
  // 受領証が無い時も通らない。
  await writeFile(manifestPathOf(root, created.id), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  await withRow(filledRow);
  await rm(receiptPath(root, manifest));
  await assert.rejects(approveAsHuman(root, { id: created.id, actor: '依頼した人' }), /骨子の合意/);
});

test('気になった点の印（aspect: 権限）: 骨子の 1 枚で「分からない・ほかの人に聞く」を選んだ時は、承認を止める未決が 1 件だけ立ち、02 の権限の行はその 1 件を指す（観点の未決を別に立てない）。候補は骨子の 1 枚の選択肢', async t => {
  const { root, created, options } = await sampleIntake(t, { outline: OUTLINE_WITH_PERMISSION });
  const { dom } = await shownSheet(root, options);
  await paste(root, answerSheet(dom, { choices: { 'C-01': 0, 'C-02': 0, 'C-03': 3 } }).text);
  await fromReply(root, options);
  const expanded = await expandIntake(root, { id: created.id });
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  assert.deepEqual(permissionIssuesOf(model), [], '権限の観点の未決を別に立てない');
  const asked = model.issues.filter(issue => issue.title.includes('支社長は、ほかの支社'));
  assert.deepEqual(asked.map(issue => issue.title), [`${PERMISSION_CONCERN.question.replace(/。$/, '')}（骨子の未決）`], '未決は 1 件だけ');
  // 経緯（骨子で何と答えたか・聞く相手）は、題でなく困ることに残る。
  assert.ok(asked[0].trouble.includes(`依頼した人は、骨子の 1 枚のこの点に『${OUTLINE_ASK_LABEL}』と答えました（聞く相手: 未定）`), asked[0].trouble);
  assert.equal(asked[0].approval.stops, true, '承認を止める');
  assert.deepEqual(asked[0].candidates.choices.map(choice => choice.text), PERMISSION_CONCERN.options.map(option => option.label), '回答の画面で、骨子の 1 枚の選択肢から選べる');
  const row = await aspectRowOf(root, '権限');
  assert.deepEqual([row.value, row.status, row.issue], ['', '未決', asked[0].id], '02 の権限の行は、値が空で、その未決を指す');
  assert.ok(expanded.briefIssues.includes(asked[0].id));
  assert.ok(expanded.questionIssues['Q-03'].includes(asked[0].id), '依頼の問い（Q-03）に結ぶ');
  assert.equal(expanded.briefAspects, undefined, '答えで埋めた行は無い');
  // 取り込みの記録には、展開の印（expandedBy）だけがあり、骨子の合意の記録は無い。
  assert.deepEqual(JSON.parse(await readFile(join(root, SET, '取り込みの記録.json'), 'utf8')), { schemaVersion: 1, sections: [], expandedBy: [created.id] }, '骨子の合意の記録は作らない');
});

test('気になった点の印（aspect: 権限）: 人が選択肢を選んで補足も書いた時は、02 の行の値が「選んだ文（補足: 人の言葉）」になり、記録・点検・承認の照合も同じ形。補足の縦棒・改行で表が壊れない。補足に未定の語がある時は行を埋めず、今までどおり未決を立てる', async t => {
  assert.equal(briefChoiceValue('自分の支社だけ', '課長も\n自分の課|部だけ'), '自分の支社だけ（補足: 課長も 自分の課／部だけ）', '改行と縦棒は 1 行の文に直す');
  assert.equal(briefChoiceValue('自分の支社だけ', null), '自分の支社だけ');
  const { root, created, options } = await sampleIntake(t, { outline: OUTLINE_WITH_PERMISSION });
  const { dom } = await shownSheet(root, options);
  await paste(root, answerSheet(dom, { choices: { 'C-01': 0, 'C-02': 0, 'C-03': 1 }, notes: { 'C-03': '課長も自分の課|部だけです' } }).text);
  await fromReply(root, options);
  const expanded = await expandIntake(root, { id: created.id });
  const value = '支社長は自分の支社だけ。責任者は全部（補足: 課長も自分の課／部だけです）';
  const row = await aspectRowOf(root, '権限');
  assert.equal(row.value, value, '補足が 02 の行に入る');
  assert.equal(row.line.split('|').length, 10, '表の列の数は変わらない（8 列）');
  assert.equal(row.status, '合意');
  assert.equal(expanded.briefAspects[0].value, value);
  assert.equal(JSON.parse(await readFile(join(root, SET, '取り込みの記録.json'), 'utf8')).briefAgreements[0].value, value);
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  assert.deepEqual(await blockerCodes(root, row.id), [], '点検は、補足つきの値を記録と照らして通す');
  // 依頼の承認の照合（受領証の選んだ答えと補足）は通る。ほかの理由（まだ答えていない重い問い）では止まる。
  const refused = await approveAsHuman(root, { id: created.id, actor: '依頼した人' }).then(() => null, error => error);
  assert.ok(refused, 'ほかの重い問いが残るので、承認はまだ通らない');
  assert.doesNotMatch(refused.message, /受領証と照らせません/, '補足つきの値は受領証と合う');
  // 補足を落とした値に書き換えると（行・記録・依頼の記録の全部）、承認の照合で止まる。
  const manifest = await manifestOf(root, created.id);
  const recordPath = join(root, SET, '取り込みの記録.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  const bare = '支社長は自分の支社だけ。責任者は全部';
  await writeFile(recordPath, `${JSON.stringify({ ...record, briefAgreements: [{ ...record.briefAgreements[0], value: bare }] }, null, 2)}\n`);
  await writeFile(manifestPathOf(root, created.id), `${JSON.stringify({ ...manifest, briefAspects: [{ ...manifest.briefAspects[0], value: bare }] }, null, 2)}\n`);
  await assert.rejects(approveAsHuman(root, { id: created.id, actor: '依頼した人' }), /受領証と照らせません: [^\n]*骨子の合意の受領証で人が選んだ答えが、記録の値「支社長は自分の支社だけ。責任者は全部」と違います/);
});

test('気になった点の印（aspect: 権限）: 補足に未定の語がある時は、02 の行を埋めず、今までどおり権限の未決を候補つきで立てる', async t => {
  const { root, created, options } = await sampleIntake(t, { outline: OUTLINE_WITH_PERMISSION });
  const { dom } = await shownSheet(root, options);
  await paste(root, answerSheet(dom, { choices: { 'C-01': 0, 'C-02': 0, 'C-03': 1 }, notes: { 'C-03': '粗利を見せるかは未定です' } }).text);
  await fromReply(root, options);
  const expanded = await expandIntake(root, { id: created.id });
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  const issues = permissionIssuesOf(model);
  assert.equal(issues.length, 1, '権限の未決を立てる');
  assert.equal(issues[0].candidates.choices.length, 4);
  assert.equal(issues[0].approval.stops, true);
  const row = await aspectRowOf(root, '権限');
  assert.deepEqual([row.value, row.status, row.issue], ['', '未決', issues[0].id], '行は埋めない');
  assert.equal(expanded.briefAspects, undefined);
});

test('気になった点の印（aspect: 権限）: 2 件目からの依頼で人が選んだ答えは、02 の行を道具が書き換えず、展開の出力に「行に入れて、変更の記録に書く」と知らせる。1 件目が埋めた行は、2 件目の承認の時も 1 件目の受領証・版・選んだ答えで照らす', async t => {
  const { root, created, options } = await sampleIntake(t, { outline: OUTLINE_WITH_PERMISSION });
  const first = await shownSheet(root, options);
  await paste(root, answerSheet(first.dom, { choices: { 'C-01': 0, 'C-02': 0, 'C-03': 1 } }).text);
  await fromReply(root, options);
  await expandIntake(root, { id: created.id });
  const chosen = '支社長は自分の支社だけ。責任者は全部';
  const row = await aspectRowOf(root, '権限');
  assert.equal(row.value, chosen);
  // 2 件目の依頼（同じ製品の別のまとまり）。骨子の 1 枚で、権限の印の付いた点に別の答えを選ぶ。
  const second = await createBriefIntake(root, { ...SAMPLE_REQUEST, title: '支社別の粗利を見る画面', summary: '支社別の粗利を見る画面を足して' });
  await recordSampleBrief(root, second, { outline: OUTLINE_WITH_PERMISSION });
  const secondOptions = { session: second.sessionId, gate: BRIEF_GATE };
  const shown = await writeDecisionPage(root, secondOptions, { now: await justAfterLastHuman(root) });
  const secondDom = sheetDom(await readFile(join(root, shown.path), 'utf8'));
  await paste(root, answerSheet(secondDom, { choices: { 'C-01': 0, 'C-02': 0, 'C-03': 2 } }).text);
  await fromReply(root, secondOptions);
  const expanded = await expandIntake(root, { id: second.id });
  const other = '支社は全部見てよいが、粗利などの一部の項目は責任者だけ';
  const source = `依頼した人（骨子の合意 ${String((await readBriefAgreement(root, await manifestOf(root, second.id))).decidedAt).slice(0, 10)}）`;
  assert.deepEqual(lastLog().notes.filter(note => note.includes('権限')), [`骨子の 1 枚で人が選んだ権限の答え「${other}」は、まだ要件の文書に入っていません。docs/product/requirements/02-全体に関わること.md の権限の行（${row.id}）の値に入れ、出どころを「${source}」にして、変更の記録に書いてください（既にある行なので、道具は書き換えていません。骨子で答えた事なので、聞き直しません）。`]);
  assert.equal((await aspectRowOf(root, '権限')).line, row.line, '02 の権限の行は書き換えない');
  assert.equal(expanded.briefAspects, undefined, '2 件目は行を埋めていない');
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  assert.deepEqual(permissionIssuesOf(model), [], '観点の未決を立て直さない');
  // 2 件目の承認: 1 件目の正しい答えがある時は、骨子の合意の照合では止まらない（ほかの理由では止まる）。
  const approveSecond = () => approveAsHuman(root, { id: second.id, actor: '依頼した人' }).then(() => null, error => error);
  const before = await approveSecond();
  assert.ok(!before || !/受領証と照らせません/.test(before.message), `1 件目の正しい答えは、2 件目の承認を止めない: ${before?.message ?? ''}`);
  // 知らせのとおりに値と出どころを直した行は、点検の重い観点の止めにも、骨子の合意の照合にも当たらない（行き止まりにしない）。値だけを直した行は止まる。
  const plain = await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8');
  const rewritten = (value, from) => { const cells = row.line.split('|'); cells[4] = ` ${value} `; if (from) cells[6] = ` ${from} `; return plain.replace(row.line, cells.join('|')); };
  await writeFile(join(root, SET, '02-全体に関わること.md'), rewritten(other, source));
  assert.deepEqual((await blockerCodes(root, row.id)).filter(code => code === 'heavy-aspect-provisional'), [], '知らせのとおりに直した行は止まらない');
  assert.doesNotMatch((await approveSecond())?.message ?? '', /受領証と照らせません/);
  await writeFile(join(root, SET, '02-全体に関わること.md'), rewritten(other, null));
  assert.ok((await blockerCodes(root, row.id)).includes('heavy-aspect-provisional'), '値だけを直して出どころを骨子の答えのままにした行は止まる');
  await writeFile(join(root, SET, '02-全体に関わること.md'), plain);
  // 行・記録・1 件目の依頼の記録を、別の答えに書き換えた形は、2 件目の承認で止まる（1 件目の受領証で人が選んだ答えと違う）。
  const firstManifest = await manifestOf(root, created.id);
  const recordPath = join(root, SET, '取り込みの記録.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  const overallPath = join(root, SET, '02-全体に関わること.md');
  const overall = await readFile(overallPath, 'utf8');
  const forged = '全員が、全部の支社を見てよい';
  await writeFile(overallPath, overall.replace(row.line, row.line.replace(chosen, forged)));
  await writeFile(recordPath, `${JSON.stringify({ ...record, briefAgreements: [{ ...record.briefAgreements[0], value: forged }] }, null, 2)}\n`);
  await writeFile(manifestPathOf(root, created.id), `${JSON.stringify({ ...firstManifest, briefAspects: [{ ...firstManifest.briefAspects[0], value: forged }] }, null, 2)}\n`);
  assert.match((await approveSecond()).message, new RegExp(`骨子の合意で埋めた行を、受領証と照らせません: ${row.id}（権限。依頼「${created.id}」）: 骨子の合意の受領証で人が選んだ答えが、記録の値「全員が、全部の支社を見てよい」と違います`));
  // 1 件目の受領証が無い時・1 件目の依頼の記録を読めない時も止まる。
  await writeFile(overallPath, overall);
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  await writeFile(manifestPathOf(root, created.id), `${JSON.stringify(firstManifest, null, 2)}\n`);
  await writeFile(recordPath, `${JSON.stringify({ ...record, briefAgreements: [{ ...record.briefAgreements[0], intake: 'no-such-intake' }] }, null, 2)}\n`);
  assert.match((await approveSecond()).message, /受領証と照らせません: [^\n]*その依頼の記録を読めません/);
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  // 1 件目の骨子の台帳が後で変わった時も止まる。断りは、進めない手（骨子の合意の取り直し）を勧めない。
  await setBriefAsHuman(root, { id: created.id, item: 'B-04', answer: BRIEF_ANSWERS['B-04'] + '（後で変えた）' });
  const refused = (await approveSecond()).message;
  assert.match(refused, /受領証と照らせません: [^\n]*骨子の合意の後に骨子の台帳が変わっています/);
  assert.match(refused, /次の手: その行の値を空にして状態を「未決」にし、30-未決 に/);
  assert.doesNotMatch(refused, /approval page/);
  await rm(receiptPath(root, firstManifest));
  assert.match((await approveSecond()).message, /受領証と照らせません: [^\n]*骨子の合意の受領証がありません/);
  // 断りの「次の手」のとおりに行を未決へ戻すと、残った記録ではもう止まらない。行の値が空の重い観点なので、要件の点検の側が止める。
  const cells = row.line.split('|');
  cells[4] = '  ';
  cells[6] = ' AI の提案 ';
  cells[7] = ' 未決 ';
  await writeFile(overallPath, overall.replace(row.line, cells.join('|')));
  assert.equal((await aspectRowOf(root, '権限')).value, '');
  const after = await approveSecond();
  assert.ok(after, '人の答えの無い権限の行がある間は、承認しない');
  assert.doesNotMatch(after.message, /受領証と照らせません/);
});

test('気になった点の印（aspect: 権限）: 2 件目で、今の行と同じ答えを選んだ時は「直さない」と、今の行が未決の時は「その未決を回答の画面で確かめる」と知らせる', async t => {
  const secondNotes = async firstChoice => {
    const { root, created, options } = await sampleIntake(t, { outline: OUTLINE_WITH_PERMISSION });
    await paste(root, answerSheet((await shownSheet(root, options)).dom, { choices: { 'C-01': 0, 'C-02': 0, 'C-03': firstChoice } }).text);
    await fromReply(root, options);
    await expandIntake(root, { id: created.id });
    const row = await aspectRowOf(root, '権限');
    const second = await createBriefIntake(root, { ...SAMPLE_REQUEST, title: '支社別の粗利を見る画面', summary: '支社別の粗利を見る画面を足して' });
    await recordSampleBrief(root, second, { outline: OUTLINE_WITH_PERMISSION });
    const secondOptions = { session: second.sessionId, gate: BRIEF_GATE };
    const shown = await writeDecisionPage(root, secondOptions, { now: await justAfterLastHuman(root) });
    await paste(root, answerSheet(sheetDom(await readFile(join(root, shown.path), 'utf8')), { choices: { 'C-01': 0, 'C-02': 0, 'C-03': 1 } }).text);
    await fromReply(root, secondOptions);
    await expandIntake(root, { id: second.id });
    assert.equal((await aspectRowOf(root, '権限')).line, row.line, '02 の権限の行は書き換えない');
    return { row, notes: lastLog().notes.filter(note => note.includes('権限')) };
  };
  const place = id => `docs/product/requirements/02-全体に関わること.md の権限の行（${id}）`;
  const same = await secondNotes(1);
  assert.deepEqual(same.notes, [`骨子の 1 枚で人が選んだ権限の答え「${same.row.value}」は、今の${place(same.row.id)}の値と同じです。行を直さず、聞き直しません。`]);
  const open = await secondNotes(3);
  assert.deepEqual([open.row.value, open.row.status], ['', '未決']);
  assert.deepEqual(open.notes, [`骨子の 1 枚で人が選んだ権限の答え「${same.row.value}」は、まだ要件の文書に入っていません。${place(open.row.id)}は、承認を止める未決 ${open.row.issue} を指しています。行は直さず、回答の画面の ${open.row.issue} で、この答えでよいかを依頼した人に確かめてください。`]);
});

test('整理した骨子の無い合意（前の版で記録した合意）の展開は、今までどおり台帳の行の文を入れる', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, { ...SAMPLE_REQUEST, workload: ['api'] });
  for (const item of ['B-01', 'B-02', 'B-03']) await setBriefAsHuman(root, { id: created.id, item, answer: BRIEF_ANSWERS[item] });
  const manifest = await manifestOf(root, created.id);
  assert.equal(manifest.brief.outline, undefined);
  // 前の版の道具が書いた受領証の形（整理の欄が無く、項目は台帳の 7 つ）。
  await mkdir(join(root, 'work/approvals', created.sessionId), { recursive: true });
  await writeFile(receiptPath(root, created), JSON.stringify({ schemaVersion: 1, sessionId: created.sessionId, gate: 'brief', decision: 'approved', actor: 'user', decidedAt: '2026-12-10T00:00:00.000Z',
    intakeId: created.id, briefVersion: briefVersion(manifest), route: { via: 'chat', quote: 'この骨子で合意します。', entryId: 'entry-old' }, checks: BRIEF_ITEMS.map(item => ({ id: item.id, answer: 'ok' })) }));
  assert.equal((await readBriefAgreement(root, manifest)).state, 'valid');
  assert.equal(briefNextStep(manifest, briefStatus(manifest), await readBriefAgreement(root, manifest)), `intake expand --id ${created.id} で要件の正本の組を作る。`);
  const expanded = await expandIntake(root, { id: created.id });
  assert.equal(lastLog().fromBrief, undefined);
  const product = await readFile(join(root, SET, '00-目的と範囲.md'), 'utf8');
  assert.match(product, new RegExp(`## 背景と目的\\n\\n${BRIEF_ANSWERS['B-01']}\\n\\n出どころ: 骨子の合意 2026-12-10（依頼した人の言葉）`));
  assert.ok(product.includes(`| ${BRIEF_ANSWERS['B-02']} | — | — | 骨子の合意のとおり |`) && product.includes(`| ${BRIEF_ANSWERS['B-03']} | 文のとおり | 骨子の合意 |`));
  const requirement = await readFile(join(root, expanded.createdDocuments.find(path => /要求\/REQ-\d+/.test(path))), 'utf8');
  for (const [label, id] of [['目的', 'B-01'], ['使う人と場面', 'B-02'], ['範囲', 'B-03']]) assert.ok(requirement.includes(`- ${label}: ${BRIEF_ANSWERS[id]}（出どころ: 骨子の合意 2026-12-10（依頼した人の言葉））`));
});

// ---- CLI の入口 ----

test('CLI の入口: intake brief outline（--file・--show）・approval page の出力の頁の場所・approval create --from-reply の引数の検査と help', async t => {
  const { root, run } = await installedProject(t);
  const made = JSON.parse(run('intake', 'create', '--title', SAMPLE_REQUEST.title, '--summary', SAMPLE_REQUEST.summary, '--workload', 'rich-app').stdout);
  const id = made.intake.split('/').at(-2);
  const session = made.session.replace(/^work\/sessions\//, '').replace(/\.md$/, '');
  for (const phrase of ['intake brief outline --id', '--file', 'approval page --session', '出力の tell の文（頁の場所・答え方・かなり初期の「やることの確認」であること）だけを人に伝えて止まる（会話に ○× を書かせない', '--from-reply', 'intake expand --id']) assert.ok(made.next.includes(phrase), `intake create の次の手: ${phrase}`);
  assert.ok(made.next.indexOf('intake brief outline') < made.next.indexOf('approval page --session') && made.next.indexOf('approval page --session') < made.next.indexOf('--from-reply'), '次の手は、整理 → 頁 → 貼られた答えの取り込みの順');
  // intake brief outline の引数。
  assert.match(run('intake', 'brief', 'outline', '--id', id).stderr, /--file <JSON のパス>（記録する）か --show（読む）のどちらか 1 つを指定してください/);
  assert.match(run('intake', 'brief', 'outline', '--id', id, '--file', outlineFileOf(id), '--show').stderr, /どちらか 1 つを指定してください/);
  assert.match(run('intake', 'brief', 'outline', '--id', id, '--show', '--item', '目的').stderr, /知らない引数: --item/);
  assert.match(run('intake', 'brief', 'outline', '--show').stderr, /--id <依頼の ID> を 1 つ指定してください/);
  const missing = run('intake', 'brief', 'outline', '--id', id, '--file', outlineFileOf(id));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /intake brief outline を記録できません: ファイルが見つかりません/);
  await writeFile(join(root, outlineFileOf(id)), JSON.stringify({ ...SAMPLE_OUTLINE, concerns: [{ question: '問い', options: [{ label: 'a' }] }] }));
  const wrong = run('intake', 'brief', 'outline', '--id', id, '--file', outlineFileOf(id));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /整理した骨子の形が合いません（1 件）。台帳は変えていません。\n- concerns\[0\]\.options: 選択肢は 2〜4 件です/);
  await writeFile(join(root, outlineFileOf(id)), JSON.stringify(SAMPLE_OUTLINE_PLAIN));
  const recorded = run('intake', 'brief', 'outline', '--id', id, '--file', outlineFileOf(id));
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(JSON.parse(recorded.stdout).recorded, true);
  const shown = JSON.parse(run('intake', 'brief', 'outline', '--id', id, '--show').stdout);
  assert.equal(shown.outline.headline, SAMPLE_OUTLINE.headline);
  assert.equal(shown.fileExample, outlineFileOf(id));
  // --show は、言い直しが要る行（道具が出す未決の行。ここでは記録の無いデータと成功の姿）を、item・道具の文・open に足す形で出す。
  assert.deepEqual(shown.restate, [
    { item: 'B-04', toolText: 'データの場所と持ち主（まだ聞いていない）', ask: null, add: '{ "item": "B-04", "text": "何が決まっていないか", "ask": "誰に聞くか" }' },
    { item: 'B-05', toolText: '成功の姿（まだ聞いていない）', ask: null, add: '{ "item": "B-05", "text": "何が決まっていないか", "ask": "誰に聞くか" }' },
  ]);
  assert.deepEqual(JSON.parse(recorded.stdout).restate, shown.restate, '記録した時の出力にも出す');
  // 整理だけでは頁を作れない（人の言葉が無い）。--from-reply も、頁が無ければ断る。
  const page = run('approval', 'page', '--session', session, '--gate', 'brief', '--write');
  assert.equal(page.status, 1);
  assert.match(page.stderr, /人に聞く項目: B-01 目的/);
  const reply = run('approval', 'create', '--session', session, '--gate', 'brief', '--via', 'chat', '--from-reply');
  assert.equal(reply.status, 1);
  assert.match(reply.stderr, /骨子の合意の頁を作れません/);
  assert.match(run('approval', 'create', '--session', session, '--gate', 'brief', '--via', 'chat', '--from-reply', '--quote', '合意します').stderr, /--from-reply の時は --quote を指定しません/);
  assert.match(run('approval', 'create', '--session', session, '--gate', 'ui-mock', '--via', 'chat', '--from-reply').stderr, /--from-reply は、骨子の合意（--gate brief）だけで使います/);
  const help = run('--help');
  const usage = `${help.stdout}${help.stderr}`;
  assert.match(usage, /intake brief outline --id ID --file docs\/product\/intake\/ID\/outline\.json/);
  assert.match(usage, /intake brief outline --id ID --show/);
  assert.match(usage, /intake brief set --id ID --item 項目 \[--answer TEXT\] --via chat --quote/);
  assert.match(usage, /approval create --session ID --gate brief --via chat --from-reply/);
  assert.match(usage, /気になった点（C）は選んだ選択肢の番号/);
});

test('CLI の入口: approval page --gate brief --write の出力に、頁の場所と、人に伝える文と、貼られた後の手が出る', async t => {
  const { root, run } = await installedProject(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  await recordSampleBrief(root, created);
  // 台帳の人の言葉の行を照らし直せる会話の記録が要る（CLI は別のプロセスなので、場所の記録を今の時刻で書き直す）。
  await writeConversationPointer(root, chatTranscriptPath(root), { provider: 'claude' });
  // 合成の会話の時刻（2026-12-05 から）が頁の後になるよう、同じ版の頁を、見せた時刻を前に置いて先に作っておく
  // （同じ版の頁は、CLI が今の時刻で作り直しても、最初に作った時刻を保つ）。
  await writeDecisionPage(root, { session: created.sessionId, gate: BRIEF_GATE }, { now: BRIEF_SHOWN_AT });
  const page = run('approval', 'page', '--session', created.sessionId, '--gate', 'brief', '--write');
  assert.equal(page.status, 0, page.stderr);
  const output = JSON.parse(page.stdout);
  assert.equal(output.written, true);
  assert.match(output.path, new RegExp(`^work/evidence/decision-pages/${created.sessionId}-brief-[a-f0-9]{16}\\.html$`));
  assert.ok(existsSync(join(root, output.path)));
  assert.equal(output.items, SAMPLE_ITEM_IDS.length);
  // tell は人にそのまま伝える文（頁の場所・答え方・かなり初期の「やることの確認」であることの 3 つ）。AI への決まり（伝えて止まる・○× を書かせない）は next に出る。
  assert.equal(output.tell, [
    `骨子の 1 枚を作りました。次のファイルをブラウザーで開いてください: ${join(root, output.path)}`,
    '頁の中で項目ごとに選び、一番下の「答えをまとめる」と「コピー」を押して、できた文（1 行）をそのままこの会話に貼ってください。',
    'これは、かなり初期の「やることの確認」です。合意の後に、細かい要件を、選んで答える画面で確かめます。',
  ].join('\n'));
  // tell の頁の場所は、人がそのままブラウザーで開ける絶対パス（そのパスに頁がある）。path は案件の根からの相対パスのまま。
  const told = /ブラウザーで開いてください: (.+)$/m.exec(output.tell)[1];
  assert.ok(isAbsolute(told) && existsSync(told), `tell の頁の場所は絶対パスで、頁がある: ${told}`);
  assert.ok(!isAbsolute(output.path));
  assert.equal(output.next, `tell の文だけを人に伝えて止まる（文を足さない。会話に ○× を書かせない。頁の中身を会話に写さない）。人が答えを会話に貼ったら approval create --session ${created.sessionId} --gate brief --via chat --from-reply（道具が人の発言から読む。AI は ○× を書き写さない）。`);
  // 人が貼った後、CLI の --from-reply が合意を記録する（終了コード 0、出力は JSON）。
  const html = await readFile(join(root, output.path), 'utf8');
  const spec = JSON.parse(await readFile(join(root, output.spec), 'utf8'));
  assert.ok(typeof spec.createdAt === 'string' || typeof spec.createdAt === 'number');
  // CLI が同じ版の頁を作り直した: 最初に作った時刻を保ち、作り直した時刻（今）を別の欄に残す。
  assert.equal(spec.createdAt, BRIEF_SHOWN_AT);
  assert.ok(Date.parse(spec.remadeAt) > Date.parse(BRIEF_SHOWN_AT), `作り直した時刻: ${spec.remadeAt}`);
  await paste(root, answerSheet(sheetDom(html), { marks: { 'S-02': '×' }, notes: { 'S-02': 'グラフで見たい' } }).text);
  const revise = run('approval', 'create', '--session', created.sessionId, '--gate', 'brief', '--via', 'chat', '--from-reply');
  assert.equal(revise.status, 0, revise.stderr);
  const revised = JSON.parse(revise.stdout);
  assert.equal(revised.agreed, false);
  assert.deepEqual(revised.revise, [{ id: 'S-02', name: 'あら絵', answer: '×', note: 'グラフで見たい' }]);
  assert.match(revised.next, /整理した骨子を直す/);
  await paste(root, answerSheet(sheetDom(html)).text);
  const agree = run('approval', 'create', '--session', created.sessionId, '--gate', 'brief', '--via', 'chat', '--from-reply');
  assert.equal(agree.status, 0, agree.stderr);
  assert.equal(JSON.parse(agree.stdout).agreed, true);
  assert.equal(JSON.parse(await readFile(receiptPath(root, created), 'utf8')).route.fromReply, true);
  // 合意の後に同じ頁を作り直した時: 頁の場所・版・中身は同じで、答えを求める文を出さず、合意は済んでいる事と次の段（展開）を言う。
  const again = run('approval', 'page', '--session', created.sessionId, '--gate', 'brief', '--write');
  assert.equal(again.status, 0, again.stderr);
  const after = JSON.parse(again.stdout);
  assert.deepEqual([after.path, after.version, after.items], [output.path, output.version, output.items]);
  assert.equal(await readFile(join(root, after.path), 'utf8'), html, '頁の中身は合意の前と同じ');
  const agreedAt = JSON.parse(await readFile(receiptPath(root, created), 'utf8')).decidedAt;
  assert.equal(after.tell, [`この骨子は合意済みです（合意の記録: ${agreedAt}）。合意した時と同じ中身の頁を作り直しました: ${join(root, after.path)}`, 'もう一度答えていただく必要はありません。'].join('\n'));
  assert.equal(after.next, `骨子の合意は今の版で済んでいる（work/approvals/${created.sessionId}/brief.json）。人に答えを求め直さない（tell は、人が頁を見直したい時だけ伝える）。次の手: intake expand --id ${created.id} で要件の正本の組を作る。`);
  assert.ok(!after.tell.includes('貼ってください') && !after.next.includes('--from-reply'), '合意の前の文を出さない');
  // 展開の後に作り直した時は、次の段は残りの行を埋めて回答の画面を渡す段。
  assert.equal(run('intake', 'expand', '--id', created.id).status, 0);
  const expandedPage = JSON.parse(run('approval', 'page', '--session', created.sessionId, '--gate', 'brief', '--write').stdout);
  assert.equal(expandedPage.version, output.version);
  assert.match(expandedPage.tell, /^この骨子は合意済みです/);
  assert.match(expandedPage.next, /次の手: 展開済み。残りの雛形の行を埋め、回答の画面を人に渡して止まる。$/);
});

test('骨子の 1 枚を作った後（人に渡した後）は、intake brief show と intake expand の断りの次の手の先頭が、頁を作る手ではなく、返事を待って記録する手になる', async t => {
  const { root, created, options } = await sampleIntake(t);
  const WAIT = '骨子の 1 枚は今の台帳の版で作ってある（';
  const PAGE = `approval page --session ${created.sessionId} --gate brief --write で骨子の 1 枚を作り`;
  // 頁を作る前: 先頭は頁を作る手。
  const before = await showIntakeBrief(root, { id: created.id });
  assert.ok(before.next.startsWith(PAGE), before.next);
  await assert.rejects(expandIntake(root, { id: created.id }), error => error.message.includes(`骨子の合意がありません。要件の文書は作っていません。\n次の手: ${PAGE}`));
  // 頁を作った後: 先頭は返事を待つ手（頁の場所を言う）。続けて、貼られた答えを記録する手と、まだ伝えていない時だけの作り直し。
  const { written, dom } = await shownSheet(root, options);
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).shownPage, written.path, '頁の場所は、頁を作る道具の場所と同じ');
  const waiting = await showIntakeBrief(root, { id: created.id });
  assert.ok(waiting.next.startsWith(`${WAIT}${written.path}）ので、人の返事を待つ（頁を作り直さない。会話に ○× を書かせない）。人が頁の答えを会話に貼ったら approval create --session ${created.sessionId} --gate brief --via chat --from-reply で取り込む`), waiting.next);
  assert.match(waiting.next, new RegExp(`頁の場所をまだ人に伝えていない時だけ、approval page --session ${created.sessionId} --gate brief --write を打ち直し、出力の tell の文だけを人に伝えて止まる`));
  assert.equal(waiting.agreement.state, 'none', '合意の状態は変えない');
  await assert.rejects(expandIntake(root, { id: created.id }), error => error.message.includes(`intake expand を実行できません: 骨子の合意がありません。要件の文書は作っていません。\n次の手: ${WAIT}${written.path}）ので、人の返事を待つ`));
  assert.equal(existsSync(join(root, SET)), false, '止める判定は変えない（展開しない）');
  // 人が × を貼った後（今の版への合意でない答えが台帳にある）: 返事を待つ手にしない。
  await paste(root, answerSheet(dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text);
  assert.equal((await fromReply(root, options)).agreed, false);
  assert.ok(!(await showIntakeBrief(root, { id: created.id })).next.includes(WAIT));
  // 台帳を変えると版が変わり、その版の頁はまだ無いので、先頭は頁を作る手に戻る。
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, headline: `${SAMPLE_OUTLINE.headline}（直し）` });
  const changed = await showIntakeBrief(root, { id: created.id });
  assert.ok(changed.next.startsWith(PAGE), changed.next);
});

// ---- 人が伝えた × や直しが、合意のまま通り抜けない（独立レビューの指摘の直し） ----

test('合意の後に、同じ版の頁へ × を貼り直すと、前の合意の受領証を取り消す。intake brief show の次の手は直して見せ直すになり、intake expand は断る。同じ頁に全部 ○ を貼り直せば合意に戻る', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  await paste(root, answerSheet(dom).text);
  const first = await fromReply(root, options);
  assert.equal(first.decision, 'approved');
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  // 人が読み直して、同じ頁（同じ版）で範囲を × にして貼り直す。
  const pasted = await paste(root, answerSheet(dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text);
  const result = await fromReply(root, options);
  assert.equal(result.agreed, false);
  assert.equal(result.revoked, `work/approvals/${created.sessionId}/brief.json`);
  assert.deepEqual(result.revise, [{ id: 'B-03', name: '範囲', answer: '×', note: '対策の記録も入れたい' }]);
  assert.match(result.next, /^前の骨子の合意（同じ版）は取り消しました（一番新しい人の答えが合意でないため。intake expand は通りません）。× か ？ の項目を、人の直しの文に合わせて直して見せ直す: /);
  // 受領証の側に残る（台帳の記録だけを正にしない）: 受領証は取り消しの形で、どの発言で取り消したかを持つ。
  const revoked = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
  assert.equal(revoked.decision, 'revoked');
  assert.equal(revoked.briefVersion, written.page.version);
  assert.equal(typeof revoked.revokedAt, 'string');
  assert.ok(revoked.reason.includes(pasted.entryId) && revoked.reason.includes('合意でない答え'));
  assert.deepEqual(validateSchema(approvalSchema, revoked), [], '取り消した受領証も承認の schema に合う');
  let manifest = await manifestOf(root, created.id);
  assert.equal(manifest.brief.confirmed, undefined, '台帳の控え（人が確かめた仮定・選んだ答え）も消す');
  assert.equal(briefVersion(manifest), written.page.version, '版は変わらない（同じ版の合意が使えなくなる）');
  const agreement = await readBriefAgreement(root, manifest);
  assert.equal(agreement.state, 'revoked');
  // 次の手は「直して見せ直す」で、展開ではない。
  const shown = await showIntakeBrief(root, { id: created.id });
  assert.equal(shown.agreement.state, 'revoked');
  assert.match(shown.next, /^前の骨子の合意は取り消されている（合意の後に、人が同じ骨子の 1 枚に × か ？ か直しの文を貼ったか、board で差し戻した）ので、直して見せ直す: /);
  assert.ok(shown.next.includes(`intake brief outline --id ${created.id} --file`) && shown.next.includes(`approval page --session ${created.sessionId} --gate brief --write`));
  assert.doesNotMatch(shown.next, /で要件の正本の組を作る。$/, '展開を次の手に出さない');
  assert.equal(briefNextStep(manifest, briefStatus(manifest), agreement), shown.next);
  // 展開は断り、要件の文書を作らない。
  await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意は取り消されています（合意の後に、人が同じ骨子の 1 枚に × か ？ か直しの文を会話に貼ったか、board で差し戻した。一番新しい人の答えが合意ではない）/);
  assert.deepEqual(await filesIn(root, SET), [], '要件の正本の組は作らない');
  // 取り消した後に、AI が同じ答え（×）を読み直しても合意にならず、受領証は取り消しのまま。
  assert.equal((await fromReply(root, options)).agreed, false);
  assert.equal(JSON.parse(await readFile(receiptPath(root, created), 'utf8')).decision, 'revoked');
  // 人が同じ頁に全部 ○ の答えを貼り直せば、新しい合意になり、展開できる。
  await paste(root, answerSheet(dom).text);
  const again = await fromReply(root, options);
  assert.equal(again.decision, 'approved');
  assert.equal(again.revokedAt, undefined);
  manifest = await manifestOf(root, created.id);
  assert.equal((await readBriefAgreement(root, manifest)).state, 'valid');
  // 書き換えた文（読めない行）を貼り直した時も、前の合意は取り消してから断る（一番新しい人の答えが合意でない）。
  await paste(root, answerSheet(dom).text.replace('B-03 範囲: ○', 'B-03 範囲: だいたい ○'));
  await assert.rejects(fromReply(root, options), new RegExp(`貼られた答えに読めない行があります: B-03: 答えが ○・×・？ のどれでもありません。合意を記録しません。前の骨子の合意（同じ版。work/approvals/${created.sessionId}/brief.json）は取り消しました。`));
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'revoked');
  await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意は取り消されています/);
});

test('board で合意した後に、人が会話で同じ版の頁の × を貼った時も、board の合意の受領証を取り消し、intake expand は断る', async t => {
  const { root } = await installedProject(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  await recordSampleBrief(root, created);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  const { dom } = await shownSheet(root, options);
  const data = await decisionPageData(root, created.sessionId, BRIEF_GATE);
  const approved = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks: data.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' })), decision: 'approve' });
  assert.equal(approved.ok, true, approved.error);
  assert.equal(JSON.parse(await readFile(receiptPath(root, created), 'utf8')).route.via, 'board');
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  await paste(root, answerSheet(dom, { marks: { 'A-02': '？' }, notes: { 'A-02': '伸びた支社も見たいかもしれない' } }).text);
  const result = await fromReply(root, options);
  assert.equal(result.agreed, false);
  assert.equal(result.revoked, `work/approvals/${created.sessionId}/brief.json`);
  const receipt = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
  assert.deepEqual([receipt.decision, receipt.route.via], ['revoked', 'board']);
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'revoked');
  await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意は取り消されています/);
});

test('board の骨子の 1 枚の差し戻しは、今の版への有効な合意（board の合意でも、会話の合意でも）を取り消す。返す文で「前の合意は取り消しました」と言い、intake expand は断る。合意が無い時の差し戻しは今までどおり', async t => {
  for (const via of ['board', 'chat']) {
    const { root } = await installedProject(t);
    const created = await createBriefIntake(root, SAMPLE_REQUEST);
    await recordSampleBrief(root, created);
    const options = { session: created.sessionId, gate: BRIEF_GATE };
    const { written, dom } = await shownSheet(root, options);
    const data = await decisionPageData(root, created.sessionId, BRIEF_GATE);
    const okChecks = data.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' }));
    // 差し戻しの時刻は、合成の会話の時刻の並びに置く（一番新しい人の発言の少し後。差し戻しの後の貼り付けが、差し戻しより後の発言になる）。
    const returned = async () => answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, decision: 'return', now: await justAfterLastHuman(root),
      checks: okChecks.map(check => (check.id === 'B-03' ? { ...check, answer: 'ng', note: '対策の記録も入れたい' } : check)) });
    const receiptRelative = `work/approvals/${created.sessionId}/brief.json`;
    // 合意がまだ無い時の差し戻し: 証拠だけを残す（取り消す物が無い。返す文に取り消しを言わない）。
    const plain = await returned();
    assert.equal(plain.ok, true, plain.error);
    assert.equal(plain.revoked, undefined);
    assert.equal(plain.message, '骨子の合意を差し戻しました。答えと書き添えを証拠のファイルに残しました（受領証は作っていません）。');
    assert.equal(existsSync(receiptPath(root, created)), false);
    // 合意する（board のボタンか、会話に貼った答え）。
    if (via === 'board') {
      const approved = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks: okChecks, decision: 'approve' });
      assert.equal(approved.ok, true, approved.error);
    } else {
      await paste(root, answerSheet(dom).text);
      assert.equal((await fromReply(root, options)).decision, 'approved');
    }
    const before = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
    assert.deepEqual([before.decision, before.route.via], ['approved', via]);
    assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
    // 合意の後に、人が board の同じ版の頁で × を付けて差し戻す。
    const result = await returned();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.decision, 'return');
    assert.equal(result.revoked, receiptRelative);
    assert.equal(result.message, `骨子の合意を差し戻しました。答えと書き添えを証拠のファイルに残しました（受領証は作っていません）。前の合意は取り消しました（同じ版の前の骨子の合意の受領証 ${receiptRelative}。AI が直して見せ直すまで、要件の文書は作られません）。`);
    // 受領証は取り消しの形で、どの差し戻し（証拠のファイル）で取り消したかを持つ。ほかの欄は残る。
    const revoked = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
    assert.equal(revoked.decision, 'revoked');
    assert.equal(typeof revoked.revokedAt, 'string');
    assert.ok(revoked.reason.includes('board') && revoked.reason.includes(result.evidencePath), revoked.reason);
    const { revokedAt: _at, reason: _reason, ...kept } = revoked;
    assert.deepEqual({ ...kept, decision: 'approved' }, before, '取り消しの欄（decision・revokedAt・reason）のほかは変えない');
    assert.deepEqual(validateSchema(approvalSchema, revoked), [], '取り消した受領証も承認の schema に合う');
    assert.ok((await readFile(join(root, result.evidencePath), 'utf8')).includes('対策の記録も入れたい'), '直しの文は証拠のファイルにある');
    // 合意は取り消しの状態になり、次の手は「直して見せ直す」、展開は断る。
    const manifest = await manifestOf(root, created.id);
    assert.equal(manifest.brief.confirmed, undefined, '台帳の控えも消す');
    assert.equal(briefVersion(manifest), written.page.version, '版は変わらない');
    const agreement = await readBriefAgreement(root, manifest);
    assert.equal(agreement.state, 'revoked');
    const shown = await showIntakeBrief(root, { id: created.id });
    assert.match(shown.next, /^前の骨子の合意は取り消されている（合意の後に、人が同じ骨子の 1 枚に × か ？ か直しの文を貼ったか、board で差し戻した）ので、直して見せ直す: /);
    assert.match(shown.next, /board で差し戻した時は、受領証の reason に書いた証拠のファイルの、項目ごとの答えと書き添え/);
    assert.doesNotMatch(shown.next, /で要件の正本の組を作る。$/);
    await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意は取り消されています（合意の後に、人が同じ骨子の 1 枚に × か ？ か直しの文を会話に貼ったか、board で差し戻した。一番新しい人の答えが合意ではない）/);
    assert.deepEqual(await filesIn(root, SET), [], '要件の正本の組は作らない');
    // もう一度差し戻しても、取り消す物はもう無い（受領証は取り消しのまま）。
    const again = await returned();
    assert.equal(again.ok, true, again.error);
    assert.equal(again.revoked, undefined);
    assert.equal(JSON.parse(await readFile(receiptPath(root, created), 'utf8')).revokedAt, revoked.revokedAt);
    // 人が同じ頁に全部 ○ の答えを貼り直せば、新しい合意になる。
    await paste(root, answerSheet(dom).text);
    assert.equal((await fromReply(root, options)).decision, 'approved');
    assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  }
});

test('骨子の台帳の行（intake brief set の --answer・--key・--ask・--source）でも、サロゲートの片割れ・制御文字・ゼロ幅の字・向きを変える字を断り、台帳を変えない', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  const code = point => String.fromCharCode(point);
  const quote = '売上の表は販売管理にあります。持ち主は営業企画です。';
  await appendHumanTurn(root, { quote });
  const before = await readFile(manifestPathOf(root, created.id), 'utf8');
  for (const [label, row, pattern] of [
    ['--answer にサロゲートの片割れ', { item: 'B-04', via: 'chat', quote, answer: `売上の表は販売管理にあります${code(0xD83D)}` }, /^intake brief set の --answer に、頁に書けない字・見えない字があります: サロゲートの片割れ（U\+D83D/],
    ['--answer に制御文字', { item: 'B-04', via: 'agent', answer: `販売管理${code(0x1B)}[31m` }, /^intake brief set の --answer に、頁に書けない字・見えない字があります: 制御文字（U\+001B）/],
    ['--key にゼロ幅の字', { item: 'B-06', via: 'agent', key: `地域${code(0x200B)}`, answer: '支社' }, /^intake brief set の --key に、頁に書けない字・見えない字があります: ゼロ幅の字（U\+200B）/],
    ['--ask に向きを変える字', { item: 'B-06', via: 'agent', key: '異常', answer: '分からない', ask: `佐藤さん${code(0x202E)}` }, /^intake brief set の --ask に、頁に書けない字・見えない字があります: 向きを変える字（U\+202E）/],
    ['--source にサロゲートの片割れ', { item: 'B-04', via: 'agent', answer: '販売管理の表', source: `docs/${code(0xDE00)}.md` }, /^intake brief set の --source に、頁に書けない字・見えない字があります: サロゲートの片割れ（U\+DE00/],
  ]) {
    const failure = await setIntakeBrief(root, { id: created.id, ...row }).then(() => null, error => error);
    assert.match(failure?.message ?? '', pattern, label);
    assert.match(failure.message, /その字を消して書き直してください。台帳は変えていません。$/, label);
    assert.equal(await readFile(manifestPathOf(root, created.id), 'utf8'), before, `${label}: 台帳は変えない`);
  }
  // 断らない字（絵文字 = 組になったサロゲート）と、ふつうの行は今までどおり書ける。
  await setIntakeBrief(root, { id: created.id, item: 'B-04', via: 'chat', quote });
  await setIntakeBrief(root, { id: created.id, item: 'B-06', via: 'agent', key: '地域', answer: `支社${String.fromCodePoint(0x1F600)}` });
  const manifest = await manifestOf(root, created.id);
  assert.equal(briefStatus(manifest).items.find(item => item.id === 'B-04').rows.length, 1);
  assert.equal(briefStatus(manifest).items.find(item => item.id === 'B-06').rows.length, 1);
});

test('○ を選んだ項目に直しの文がある答え・答えの前後や行の間に人が文を足した答えは、合意にせず、その文を出力に出して、反映して見せ直すと言う。気になった点の補足は合意を止めない', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const items = written.page.items;
  // 頁: ○ の項目に直しを書いて「直した物をもう一度見る」を選ぶと、合意の行を付けず、状態の文で「反映して見せ直す」と言う。
  const fixed = answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい', 'A-02': '隔週かもしれない', 'C-01': '月の初めに見ます' }, how: { 'B-03': 'again', 'A-02': 'again' } });
  assert.ok(!fixed.text.includes(BRIEF_REPLY_AGREE), '○ の項目に直しがある時は、頁が合意の行を付けない');
  assert.equal(fixed.state, '直しを書いた項目が 2 件あるので、AI が反映して見せ直します（○ のままでよければ、直しの欄を空にしてください）。');
  assert.ok(fixed.text.includes(`${SEP}B-03 範囲: ○ / 先月の例は消してよい${SEP}`));
  // 気になった点の補足だけなら、合意の行が付く。
  assert.ok(answerSheet(dom, { notes: { 'C-01': '月の初めに見ます' } }).text.endsWith(`${SEP}${BRIEF_REPLY_AGREE}`));
  // 読み取り: 人が合意の行を手で足しても、○ の項目の直しの文があれば合意にならない（区切りで足しても、改行で足しても）。
  const forced = `${fixed.text}${SEP}${BRIEF_REPLY_AGREE}`;
  const judged = judgeBriefReply(parseBriefReply(forced, items), items);
  assert.equal(judged.agreed, false);
  assert.equal(parseBriefReply(forced, items).agreeLine, true);
  assert.equal(judgeBriefReply(parseBriefReply(`${fixed.text}\n${BRIEF_REPLY_AGREE}`, items), items).agreed, false);
  assert.deepEqual(judged.revise.map(entry => [entry.id, entry.mark, entry.note]), [['B-03', '○', '先月の例は消してよい'], ['A-02', '○', '隔週かもしれない']]);
  await paste(root, forced);
  let output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual(output.revise, [{ id: 'B-03', name: '範囲', answer: '○', note: '先月の例は消してよい' }, { id: 'A-02', name: '見るのは落ち込みだけ（急に伸びた支社には目印を付けない）', answer: '○', note: '隔週かもしれない' }]);
  assert.deepEqual(output.notes, [{ id: 'C-01', name: '「週に 1 回の確認」では、何を見たいですか', note: '月の初めに見ます' }]);
  assert.match(output.next, /^全部 ○ ですが、○ の項目に直しの文があり、合意にしていません（○ に添えた文や足した文は、合意の後どこにも入らないため）。その文を整理した骨子に反映して見せ直す: /);
  assert.match(output.next, /AI が文を削って合意にしてはいけません/);
  assert.equal(existsSync(receiptPath(root, created)), false, '合意の受領証は作らない');
  // 答えの前（見出しより前）・項目の行の間・合意の行の後に人が足した文: 合意にせず、足した文を全部出す（見出しより前の行も）。
  const clean = answerSheet(dom).text;
  assert.ok(clean.endsWith(BRIEF_REPLY_AGREE));
  const between = clean.replace(`${SEP}B-03 範囲: ○${SEP}`, `${SEP}B-03 範囲: ○${SEP}通知も本当は欲しいです。${SEP}`);
  assert.notEqual(between, clean);
  const added = `確認しました。ただ、支社は来年 9 つに増えます。\n${between}\nあと、スマホでも見たいです。`;
  const pasted = await paste(root, added);
  output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual(output.revise, []);
  assert.deepEqual(output.otherLines, ['確認しました。ただ、支社は来年 9 つに増えます。', '通知も本当は欲しいです。', 'あと、スマホでも見たいです。']);
  assert.match(output.next, /^全部 ○ ですが、答えの前後に人が足した文（otherLines）があり、合意にしていません/);
  const manifest = await manifestOf(root, created.id);
  assert.equal(manifest.brief.replies.at(-1).entryId, pasted.entryId);
  assert.deepEqual(manifest.brief.replies.at(-1).otherLines, output.otherLines, '足された文は台帳の記録にも残る');
  assert.equal(existsSync(receiptPath(root, created)), false);
  await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意/);
  // × と、○ の直しと、足した文が一緒の時の次の手。
  await paste(root, `${answerSheet(dom, { marks: { 'S-02': '×' }, notes: { 'S-02': 'グラフで見たい', 'B-01': '先月の例は書かなくてよい' }, how: { 'B-01': 'again' } }).text}\n急ぎません。`);
  output = await fromReply(root, options);
  assert.deepEqual(output.revise.map(entry => [entry.id, entry.answer]), [['S-02', '×'], ['B-01', '○']]);
  assert.deepEqual(output.otherLines, ['急ぎません。']);
  assert.match(output.next, /^× か ？ の項目と、○ の項目に書かれた直しの文・答えの前後に足された文（otherLines）を、人の文に合わせて反映して見せ直す: /);
  // 頁でできた文だけ（気になった点の補足つき）を貼れば合意になる。
  await paste(root, answerSheet(dom, { notes: { 'C-01': '月の初めに見ます' } }).text);
  assert.equal((await fromReply(root, options)).decision, 'approved');
});

test('board の骨子の合意でも、○ の項目か全体に書き添えがある時は合意にしない（何も記録しない）。気になった点の書き添えは補足として記録する', async t => {
  const { root } = await installedProject(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  await recordSampleBrief(root, created);
  const data = await decisionPageData(root, created.sessionId, BRIEF_GATE);
  const checks = data.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' }));
  const answer = extra => answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks, decision: 'approve', ...extra });
  const noted = await answer({ checks: checks.map(check => (check.id === 'B-03' ? { ...check, note: '対策の記録も入れたい' } : check)) });
  assert.equal(noted.ok, false);
  assert.match(noted.error, /^○ の項目に書き添えがあります: B-03。書き添えた事は合意の後どこにも入らないので、合意を記録しません。何も記録していません。$/);
  assert.match(noted.next, /直しがある項目は × を選んで（直しの文を書き添えて）差し戻してください。.*○ のままでよければ、書き添えを空にして承認してください/);
  const whole = await answer({ note: '通知も欲しいです' });
  assert.equal(whole.ok, false);
  assert.match(whole.error, /^全体の書き添えがあります。書き添えた事は合意の後どこにも入らないので、合意を記録しません。/);
  assert.equal(existsSync(receiptPath(root, created)), false, '受領証は作らない');
  // 気になった点の書き添え（補足）は止めない。選んだ答えと一緒に受領証に残る。
  const approved = await answer({ checks: checks.map(check => (check.id === 'C-01' ? { ...check, note: '月の初めに見ます' } : check)) });
  assert.equal(approved.ok, true, approved.error);
  const receipt = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.briefSheet.concerns[0].note, '月の初めに見ます');
});

test('会話の言葉の道（--quote・--check）は、照合した発言か、それより新しい人の発言に、頁の答えの文が貼られている時は断り、--from-reply へ回す。今の版へ貼られた一番新しい答えが合意でない間は、後の言葉でも断る。一番新しい貼られた答えが合意の時の、後の言葉は通る', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const checks = written.page.items.map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`);
  const byWords = quote => createApproval(root, { ...options, via: 'chat', quote, check: checks });
  const next = new RegExp(`次の手: approval create --session ${created.sessionId} --gate brief --via chat --from-reply（--quote・--check は書かない。[^）]*）。AI が、貼られた答えの 1 行や、その前の言葉を、合意の言葉として引いてはいけません。`);
  // 頁を見た後に、人が先に言葉で合意を言い、その後で頁の × を貼った（一番新しい人の答えは、貼られた ×）。
  const early = '全部合っています。この骨子で進めてください。';
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote: early });
  const rejected = answerSheet(dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text;
  // 項目ごとに行を分けた前の形の貼り付け（○ の項目が 1 行になっていて、行として引ける形）で確かめる。頁が作る 1 行の形は下の (1b)。
  await paste(root, asLines(rejected));
  // (1) 貼られた答えの 1 行（○ の行）を、合意の言葉として引く。
  const inReply = /^会話の言葉（--quote）では合意を記録しません: 照合した人の発言に、頁の「答えをまとめる」でできた文（骨子の確認の答え（…）があります。貼られた答えは、道具が読みます。/;
  let failure = await byWords('S-01 ひとこと: ○').then(() => null, error => error);
  assert.match(failure?.message ?? '', inReply);
  assert.match(failure.message, next);
  // (1b) 頁が作る 1 行の形の貼り付け: 1 つの項目（○）は発言の一部なので照合で断り、全文を引いても、貼られた答えの文として断る。
  await paste(root, rejected);
  failure = await byWords('A-01 比べる相手は「前の年の同じ月」だけ（予算や目標とは比べない）: ○').then(() => null, error => error);
  assert.match(failure?.message ?? '', /^(?:approval create --via chat の合意の言葉を照合できません: 原文が人の発言の一部だけです|会話の言葉（--quote）では合意を記録しません: )/);
  failure = await byWords(rejected).then(() => null, error => error);
  assert.match(failure?.message ?? '', inReply);
  assert.match(failure.message, next);
  // (2) 貼られる前の言葉を、合意の言葉として引く。
  failure = await byWords(early).then(() => null, error => error);
  assert.match(failure?.message ?? '', /^会話の言葉（--quote）では合意を記録しません: 照合した人の発言より後に、人が今の版の骨子の 1 枚の答え（骨子の確認の答え（…）を会話に貼っています。一番新しい人の答えは、貼られた文です。/);
  assert.match(failure.message, next);
  assert.equal(existsSync(receiptPath(root, created)), false, '言葉の道では合意を記録しない');
  // 回された先（--from-reply）は、× を読んで合意にしない。
  assert.equal((await fromReply(root, options)).agreed, false);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // (3) × を貼った後の人の言葉（「お願いします。」「はい、直してください。」のような相づちも、合意の言い直しも）では、合意にしない:
  // 今の版の頁へ貼られた一番新しい答えが合意でない間は、後ろに人の別の発言があっても、言葉の道を断る（貼られた × を言葉で合意に替えない）。
  const notAgreed = /^会話の言葉（--quote）では合意を記録しません: 人が今の版の骨子の 1 枚に貼った一番新しい答え（骨子の確認の答え（…）が、合意ではありません（× か ？・○ の項目の直しの文・未回答・足した文・読めない行のどれかがある）。貼られた答えを、その後の人の言葉で合意に替えません。\n次の手: approval create --session [^ ]+ --gate brief --via chat --from-reply で貼られた答えを読み（まだなら）、出力の直す所に合わせて整理した骨子を直して、頁を作り直し、見せ直す。全部 ○ にするなら、人に、頁で選び直して「答えをまとめる」でできた文を貼り直してもらう（AI が、後の言葉を合意の言葉として引いてはいけません）。$/;
  for (const later of ['お願いします。', 'はい、直してください。', 'やはり範囲は今のままでよいです。全部合っています。この骨子で合意します。']) {
    await appendHumanTurn(root, { shown: '範囲を直しますか。', quote: later });
    failure = await byWords(later).then(() => null, error => error);
    assert.match(failure?.message ?? '', notAgreed, later);
  }
  assert.equal(existsSync(receiptPath(root, created)), false, '× を貼った後の言葉では合意を記録しない');
  // 未回答のある答え・○ の項目に直しの文がある答え・文を足した答え・読めない行のある答えが一番新しい時も、後の言葉を断る。
  const clean = answerSheet(dom).text;
  for (const [label, text] of [
    ['未回答', answerSheet(dom, { skip: ['C-01'] }).text],
    ['○ の項目に直しの文', answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい' }, how: { 'B-03': 'again' } }).text],
    ['足した文', `${clean}\nあと、スマホでも見たいです。`],
    ['合意の行なし', clean.replace(`${SEP}${BRIEF_REPLY_AGREE}`, '')],
    ['読めない行', clean.replace('B-03 範囲: ○', 'B-03 範囲: だいたい ○')],
  ]) {
    await paste(root, text);
    await appendHumanTurn(root, { shown: 'どうしますか。', quote: `${label}の後ですが、この骨子で合意します。` });
    failure = await byWords(`${label}の後ですが、この骨子で合意します。`).then(() => null, error => error);
    assert.match(failure?.message ?? '', notAgreed, label);
  }
  assert.equal(existsSync(receiptPath(root, created)), false);
  // (4) 人が頁で選び直して、全部 ○ の答えを貼り直した（一番新しい貼られた答えが合意）: その後に人が言った合意の言葉は通る。
  await paste(root, clean);
  const later = '貼ったとおりです。全部合っています。この骨子で合意します。';
  await appendHumanTurn(root, { shown: '答えを受け取りました。', quote: later });
  const receipt = await byWords(later);
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.route.quote, later);
});

test('見出しが行頭に無い貼り付け（前に字を足した・引用の印が付いた）も、貼られた答えとして数える: 言葉の道は断り、--from-reply は見出しの前の字を人が足した文として読む', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const checks = written.page.items.map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`);
  const byWords = quote => createApproval(root, { ...options, via: 'chat', quote, check: checks });
  const clean = answerSheet(dom).text;
  for (const text of [`答えです→${clean}`, `> ${clean}`, `> ${asLines(clean).split('\n').join('\n> ')}`]) assert.equal(hasBriefReply(text), true, text.slice(0, 20));
  assert.equal(hasBriefReply('骨子の確認をしました。答えは後で貼ります。'), false);
  // (1) 前に字を足した 1 行（「答えです→骨子の確認の答え（…」）: × の項目つき。
  const fixed = `答えです→${answerSheet(dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text}`;
  await paste(root, fixed);
  // 貼った文の 1 つの項目（○）を、言葉の道で合意の言葉として引けない。
  let failure = await byWords('S-01 ひとこと: ○').then(() => null, error => error);
  assert.match(failure?.message ?? '', /^(?:会話の言葉（--quote）では合意を記録しません: |approval create --via chat の合意の言葉を照合できません: )/);
  // 貼った後の言葉も、言葉の道では通らない（一番新しい貼られた答えが合意でない）。
  await appendHumanTurn(root, { shown: '範囲を直しますか。', quote: 'お願いします。' });
  failure = await byWords('お願いします。').then(() => null, error => error);
  assert.match(failure?.message ?? '', /^会話の言葉（--quote）では合意を記録しません: 人が今の版の骨子の 1 枚に貼った一番新しい答え（骨子の確認の答え（…）が、合意ではありません/);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // --from-reply は読める: 見出しの前の字は、人が足した文。× と直しの文を出す。
  let output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual(output.revise, [{ id: 'B-03', name: '範囲', answer: '×', note: '対策の記録も入れたい' }]);
  assert.deepEqual(output.otherLines, ['答えです→']);
  // 項目ごとに行を分けた形で、見出しの前に字がある貼り付け: 貼った文の 1 行（○ の行）を引いても、貼られた答えの文として断る（見出しが行頭に無くても数える）。
  await paste(root, asLines(fixed));
  failure = await byWords('S-01 ひとこと: ○').then(() => null, error => error);
  assert.match(failure?.message ?? '', /^会話の言葉（--quote）では合意を記録しません: 照合した人の発言に、頁の「答えをまとめる」でできた文（骨子の確認の答え（…）があります。貼られた答えは、道具が読みます。/);
  output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual([output.revise.map(entry => entry.id), output.otherLines], [['B-03'], ['答えです→']]);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // (2) 全部 ○ でも、前に字を足した貼り付けは合意にしない（足した文があるため）。
  await paste(root, `答えです→${clean}`);
  output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual([output.revise, output.unanswered, output.otherLines], [[], [], ['答えです→']]);
  assert.match(output.next, /^全部 ○ ですが、答えの前後に人が足した文（otherLines）があり、合意にしていません/);
  // (3) 行ごとに引用の印（> ）が付いた貼り付け（項目ごとに行を分けた形）: 断ったまま（項目の行を読めない）で、次の手を言う。
  await paste(root, `> ${asLines(clean).split('\n').join('\n> ')}`);
  output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.equal(output.unanswered.length, written.page.items.length, '引用の印の付いた項目の行は、答えとして読まない');
  assert.match(output.next, /^未回答の項目があり、答えの前後に、項目の答えとして読めない行（otherLines）があります（項目の行の頭に引用の印「>」などの字が付いている時・行を書き換えた時も、その行は読めず、未回答になります）。人に、頁の「答えをまとめる」でできた文（1 行）を、書き換えずにそのまま貼り直してもらってください（AI が代わりに選ぶ・文を直して貼ることはしません）。/);
  assert.ok(output.otherLines.includes('> S-01 ひとこと: ○'), '読めなかった行は otherLines に出る');
  failure = await byWords('> S-01 ひとこと: ○').then(() => null, error => error);
  assert.match(failure?.message ?? '', /^会話の言葉（--quote）では合意を記録しません: 照合した人の発言に、頁の「答えをまとめる」でできた文/);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 頁でできた文をそのまま貼れば合意になる。
  await paste(root, clean);
  assert.equal((await fromReply(root, options)).decision, 'approved');
});

test('合意の後に、合意と同じ答え（全部 ○・合意の行つき）を、文を足して貼り直した時も、前の合意を取り消す（道具は、足した文があいさつか直しかを見分けられない）。足した文を出し、人に伝える事（反映が要るなら直して見せ直す・要らなければ頁でまとめた文だけを貼り直せば合意に戻る）を言う。合意がまだ無い時は合意にしない。× ・？・未回答・○ の直しがあれば取り消す', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const clean = answerSheet(dom, { choices: { 'C-01': 0, 'C-02': 2 }, notes: { 'C-01': '月の初めに見ます' } }).text;
  const withWords = `${clean}\nありがとうございます。これで進めてください。`;
  const receiptRelative = `work/approvals/${created.sessionId}/brief.json`;
  // 合意がまだ無い時: 足した文つきの全部 ○ は、今までどおり合意にしない（受領証は作らない）。
  await paste(root, withWords);
  let output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual([output.kept, output.revoked], [undefined, undefined]);
  assert.match(output.next, /^全部 ○ ですが、答えの前後に人が足した文（otherLines）があり、合意にしていません/);
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 合意する。
  await paste(root, clean);
  const first = await fromReply(root, options);
  assert.equal(first.decision, 'approved');
  // 合意の後に、同じ答えを、文を足して貼り直した: 前の合意を取り消す（足した文が、あいさつでも直しでも。「やっぱり対策の記録も入れてください。」のような
  // 直しを、合意のまま通さない）。足した文を出し、人に伝える事を言う。
  for (const [label, addedLine, text] of [
    ['後ろに足したあいさつ', 'ありがとうございます。これで進めてください。', withWords],
    ['前に足した直し', 'やっぱり対策の記録も入れてください。', `やっぱり対策の記録も入れてください。\n${clean}`],
  ]) {
    await paste(root, clean);
    assert.equal((await fromReply(root, options)).decision, 'approved', `${label}: 合意に戻す`);
    const pasted = await paste(root, text);
    output = await fromReply(root, options);
    assert.equal(output.agreed, false, `${label}: 足した文があるので、新しい合意にはしない`);
    assert.equal(output.kept, undefined, `${label}: 取り消さずに残す道は無い`);
    assert.equal(output.revoked, receiptRelative, label);
    assert.deepEqual(output.otherLines, [addedLine], label);
    assert.deepEqual([output.revise, output.unanswered], [[], []], label);
    assert.match(output.next, /^足した文があるので、前の骨子の合意（同じ版）は取り消しました（intake expand は通りません）。人に、こう伝える:「足した文があるので、前の合意は取り消しました。足した文に反映が要るなら、直して見せ直します。要らなければ、頁でまとめた文だけを書き換えずに貼り直してもらえば、合意に戻ります」。全部 ○ ですが、答えの前後に人が足した文（otherLines）があり、合意にしていません/, label);
    const receipt = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
    assert.equal(receipt.decision, 'revoked', label);
    assert.ok(receipt.reason.includes(pasted.entryId), receipt.reason);
    const manifest = await manifestOf(root, created.id);
    assert.equal((await readBriefAgreement(root, manifest)).state, 'revoked', label);
    assert.equal(manifest.brief.replies.at(-1).entryId, pasted.entryId, '貼り直された答えは、台帳の記録に残す');
    assert.deepEqual(manifest.brief.replies.at(-1).otherLines, output.otherLines);
    assert.equal(manifest.brief.confirmed, undefined, '台帳の控えも消す');
    assert.equal(briefVersion(manifest), written.page.version, '版は変わらない');
    await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意は取り消されています/, label);
    // 次の手（intake brief show）も、足した文だけで取り消された時に人に伝える事を言う。
    assert.match((await showIntakeBrief(root, { id: created.id })).next, /全部 ○ の答えに人が足した文だけで取り消された時は、人に「足した文があるので、前の合意は取り消しました。足した文に反映が要るなら直して見せ直します。要らなければ、頁でまとめた文だけを書き換えずに貼り直してもらえば合意に戻ります」と伝える/);
  }
  // 人が、頁でまとめた文だけを書き換えずに貼り直せば、合意に戻る。
  await paste(root, clean);
  assert.equal((await fromReply(root, options)).decision, 'approved');
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'valid');
  // 選んだ答え・補足が前の合意と違う時も、取り消す（一番新しい人の答えが、前の合意と違う）。
  await paste(root, `${answerSheet(dom, { choices: { 'C-01': 1, 'C-02': 2 } }).text}\n考え直しました。`);
  output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual([output.kept, output.revoked], [undefined, receiptRelative]);
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'revoked');
  let manifest;
  // × ・？・未回答・○ の直し・合意の行なしは、足した文の有無に関係なく、今までどおり取り消す。
  for (const [label, make] of [
    ['×', () => `${answerSheet(dom, { marks: { 'B-03': '×' } }).text}\nお願いします。`],
    ['？', () => `${answerSheet(dom, { marks: { 'A-02': '？' } }).text}\nお願いします。`],
    ['未回答', () => `${answerSheet(dom, { skip: ['C-02'] }).text}\nお願いします。`],
    ['○ の項目の直し', () => `${answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい' }, how: { 'B-03': 'again' } }).text}\nお願いします。`],
    ['合意の行なし', () => `${clean.replace(`${SEP}${BRIEF_REPLY_AGREE}`, '')}\nお願いします。`],
  ]) {
    await paste(root, clean);
    assert.equal((await fromReply(root, options)).decision, 'approved', `${label}: 合意に戻す`);
    await paste(root, make());
    output = await fromReply(root, options);
    assert.equal(output.agreed, false, label);
    assert.deepEqual([output.kept, output.revoked], [undefined, receiptRelative], label);
    manifest = await manifestOf(root, created.id);
    assert.equal((await readBriefAgreement(root, manifest)).state, 'revoked', label);
    await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意は取り消されています/, label);
  }
});

test('会話の言葉の道（--quote・--check）は、貼られた答えの文が会話に無い時と、前の版の頁への答えしか貼られていない時は、今までどおり通る', async t => {
  const { root, created, options } = await sampleIntake(t);
  const first = await shownSheet(root, options);
  // 前の版の頁への × を貼った後に、整理を直して頁を作り直した（今の版の答えの文は貼られていない）。
  // 直した頁を作った時刻は、× を貼った発言の後（前の版への答えは、今の頁を作る前の物）。
  await paste(root, answerSheet(first.dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text);
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, scope: { in: [...SAMPLE_OUTLINE.scope.in, '対策の記録'], out: ['支社長への連絡', '原因の分析'] } });
  const second = await shownSheet(root, options, await justAfterLastHuman(root));
  assert.notEqual(second.written.page.version, first.written.page.version);
  // 直した頁を見る前の言葉（前の版の × より前の言葉ではなく、後の言葉）で合意する。
  const quote = '直した物を見ました。全部合っています。この骨子で合意します。';
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作り直しました。', quote });
  const receipt = await createApproval(root, { ...options, via: 'chat', quote, check: second.written.page.items.map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`) });
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.briefVersion, second.written.page.version);
});

// ---- 整理した骨子の形: 頁の答えの文を壊す文・頁に書けない字 ----

test('整理した骨子の形: 頁の答えの文の形を壊す選択肢の文（「 / 」・「（未回答）」・道具が足す文・重なり）と、名前にできない文を断る。断らない文は、頁の文をそのまま読める', async t => {
  const problemsOf = change => { const outline = structuredClone(SAMPLE_OUTLINE); change(outline); return normalizeOutline(outline).problems; };
  for (const [label, change, pattern] of [
    ['選択肢の文に「 / 」がある', o => { o.concerns[0].options[1].label = '月次 / 週次も'; }, /^concerns\[0\]\.options\[1\]\.label: 選択肢の文に「 \/ 」（空白・斜線・空白。頁の答えの文で、答えと補足を分ける区切り）を入れられません。/],
    ['全角の空白でも同じ（答えの文は空白をそろえて読む）', o => { o.concerns[0].options[1].label = '月次　/　週次も'; }, /^concerns\[0\]\.options\[1\]\.label: 選択肢の文に「 \/ 」/],
    ['選択肢の文が「（未回答）」', o => { o.concerns[0].options[0].label = '（未回答）'; }, /^concerns\[0\]\.options\[0\]\.label: 「（未回答）」は、頁が答えの無い項目に付ける印と同じ文なので、選択肢の文にできません。/],
    ['選択肢の文が、道具が足す文と同じ（空白違い）', o => { o.concerns[1].options[0].label = ` ${OUTLINE_ASK_LABEL}　`; }, /^concerns\[1\]\.options\[0\]\.label: 「分からない・ほかの人に聞く」は道具が最後に足すので、書きません。/],
    ['同じ気になった点の中で選択肢が重なる（空白違い）', o => { o.concerns[0].options = [{ label: '月の数字 だけ' }, { label: '月の数字　だけ' }]; }, /^concerns\[0\]\.options: 同じ文の選択肢があります/],
    ['仮定の文が句点だけ（名前にできない）', o => { o.assumptions[0].text = '。。'; }, /^assumptions\[0\]\.text（仮定）: 頁の答えの行の名前にできる字がありません/],
    ['気になった点の問いが句点だけ', o => { o.concerns[0].question = '．'; }, /^concerns\[0\]\.question（問い）: 頁の答えの行の名前にできる字がありません/],
  ]) {
    const problems = problemsOf(change);
    assert.equal(problems.length, 1, `${label}: ${problems.join(' | ')}`);
    assert.match(problems[0], pattern, label);
  }
  // 斜線だけ（空白の無い「/」）・補足を分ける区切りでない文は断らない。別の気になった点の選択肢と同じ文も断らない。
  assert.deepEqual(problemsOf(o => { o.concerns[0].options[0].label = '月次/週次のどちらか'; o.concerns[1].options[0].label = '月次/週次のどちらか'; }), []);
  // 断らない文（項目の名前に「: 」や「 / 」がある・選択肢の文が別の選択肢で始まる・末尾が空白と句点）は、頁でできた文をそのまま読める。
  const outline = { ...SAMPLE_OUTLINE,
    assumptions: [{ text: '比べる相手: 前の年 / 予算は見ない 。', why: '理由' }, ...SAMPLE_OUTLINE.assumptions.slice(1)],
    concerns: [{ question: '見たい物は: 月次 / 週次 ？', options: [{ label: '月次' }, { label: '月次と週次' }, { label: '月次: 途中の数字も' }] }, SAMPLE_OUTLINE.concerns[1]] };
  const { root, options } = await sampleIntake(t, { outline });
  const { written, dom } = await shownSheet(root, options);
  const items = written.page.items;
  assert.equal(items.find(item => item.id === 'A-01').name, '比べる相手: 前の年 / 予算は見ない', '名前の末尾の句点と空白は落とす');
  for (const choice of [0, 1, 2, 3]) {
    const reply = parseBriefReply(answerSheet(dom, { choices: { 'C-01': choice }, notes: { 'C-01': '月次と週次 / 補足です' } }).text, items);
    assert.deepEqual(reply.problems, [], `選択肢 ${choice + 1}`);
    assert.deepEqual(reply.answers.find(entry => entry.id === 'C-01'), { id: 'C-01', answer: String(choice + 1), note: '月次と週次 / 補足です' }, `選んだ選択肢 ${choice + 1} のまま読める（補足の文で別の選択肢に化けない）`);
    assert.equal(reply.answers.find(entry => entry.id === 'A-01').answer, 'ok');
  }
});

test('整理した骨子の形: サロゲートの片割れ・制御文字・ゼロ幅の字・向きを変える字のある文は、どの欄かを言って断る。改行とタブは今までどおり空白に直す。字数は改行を数えない', () => {
  const problemsOf = change => { const outline = structuredClone(SAMPLE_OUTLINE); change(outline); return normalizeOutline(outline).problems; };
  const code = point => String.fromCharCode(point);
  for (const [label, change, pattern] of [
    ['サロゲートの片割れ（上位だけ）', o => { o.assumptions[0].text = `全部の項目${code(0xD83D)}`; }, /^assumptions\[0\]\.text（仮定）: 頁に書けない字・見えない字があります: サロゲートの片割れ（U\+D83D。/],
    ['サロゲートの片割れ（下位だけ）', o => { o.headline = `${code(0xDE00)}売上を見る画面です。`; }, /^headline（ひとことで言うと）: 頁に書けない字・見えない字があります: サロゲートの片割れ（U\+DE00/],
    ['制御文字（NUL）', o => { o.scope.in[0] = `一覧${code(0)}`; }, /^scope\.in\[0\]: 頁に書けない字・見えない字があります: 制御文字（U\+0000）/],
    ['制御文字（ESC）', o => { o.flow.who = `営業${code(0x1B)}[31m責任者`; }, /^flow\.who（誰が）: 頁に書けない字・見えない字があります: 制御文字（U\+001B）/],
    ['制御文字（C1）', o => { o.items['B-01'] = `目的${code(0x85)}`; }, /^items\.B-01: 頁に書けない字・見えない字があります: 制御文字（U\+0085）/],
    ['ゼロ幅の空白', o => { o.concerns[0].options[0].label = `月次${code(0x200B)}`; }, /^concerns\[0\]\.options\[0\]\.label: 頁に書けない字・見えない字があります: ゼロ幅の字（U\+200B）/],
    ['ゼロ幅の接合子', o => { o.concerns[0].question = `何を${code(0x200D)}見たいですか。`; }, /^concerns\[0\]\.question（問い）: 頁に書けない字・見えない字があります: ゼロ幅の字（U\+200D）/],
    ['BOM', o => { o.open[0].text = `${code(0xFEFF)}列の名前`; }, /^open\[0\]\.text: 頁に書けない字・見えない字があります: ゼロ幅の字（U\+FEFF）/],
    ['向きを変える字（U+202E）', o => { o.assumptions[1].why = `理由${code(0x202E)}`; }, /^assumptions\[1\]\.why（置いた理由）: 頁に書けない字・見えない字があります: 向きを変える字（U\+202E）/],
    ['向きを変える字（U+2066）', o => { o.sketch.rows[0][0] = `北海道${code(0x2066)}`; }, /^sketch\.rows\[0\]\[0\]: 頁に書けない字・見えない字があります: 向きを変える字（U\+2066）/],
  ]) {
    const problems = problemsOf(change);
    assert.equal(problems.length, 1, `${label}: ${problems.join(' | ')}`);
    assert.match(problems[0], pattern, label);
    assert.match(problems[0], /その字を消して書き直してください。$/, label);
  }
  // 絵文字（組になったサロゲート）・改行・タブは断らない。
  assert.deepEqual(problemsOf(o => { o.headline = `売上を見る画面です${String.fromCodePoint(0x1F600)}。\n見るだけです。\tほかはしません。`; }), []);
  assert.equal(normalizeOutline({ ...SAMPLE_OUTLINE, headline: '売上を見る画面です。\n見るだけです。\tほかはしません。' }).outline.headline, '売上を見る画面です。 見るだけです。 ほかはしません。');
  // 字数は改行を数えない: 流れの句は、行を分けて書いても、字の数が上限（80 字）までなら通る。81 字は、行を分けても断る。
  const lines = count => Array.from({ length: 5 }, (_, index) => 'あ'.repeat(index === 4 ? count - 64 : 16)).join('\n');
  assert.deepEqual(problemsOf(o => { o.flow.who = lines(80); }), [], '5 行・80 字は通る（改行は数えない）');
  assert.deepEqual(problemsOf(o => { o.flow.who = lines(81); }), ['flow.who（誰が）: 80 字までです（今は 81 字）。短くしてください。']);
});

// ---- 断りが壊れた時に落ちる試験（展開の項目の確かめ・2 度答えた項目・名前の違う項目） ----

test('展開は、合意の受領証の項目の確かめで ok でない確かめる項目・選んだ答えの無い気になった点があれば断り、要件の文書を作らない', async t => {
  for (const [label, change, pattern] of [
    ['確かめる項目が ng', checks => checks.map(check => (check.id === 'B-03' ? { ...check, answer: 'ng' } : check)), /の項目の確かめで、B-03 範囲 が ok ではありません/],
    ['確かめる項目の答えが無い', checks => checks.filter(check => check.id !== 'A-02'), /の項目の確かめで、A-02 見るのは落ち込みだけ（急に伸びた支社には目印を付けない） が ok ではありません/],
    ['気になった点の答えが選択肢に無い', checks => checks.map(check => (check.id === 'C-01' ? { ...check, answer: '9' } : check)), /に、気になった点 C-01 「週に 1 回の確認」では、何を見たいですか の答えがありません/],
  ]) {
    const { root, created, options } = await sampleIntake(t);
    const { dom } = await shownSheet(root, options);
    await paste(root, answerSheet(dom).text);
    const receipt = await fromReply(root, options);
    assert.equal(receipt.decision, 'approved');
    // 受領証の項目の確かめだけを書き換える（版・経路・合意の欄はそのまま）。
    await writeFile(receiptPath(root, created), `${JSON.stringify({ ...receipt, checks: change(receipt.checks) }, null, 2)}\n`);
    await assert.rejects(expandIntake(root, { id: created.id }), pattern, label);
    assert.deepEqual(await filesIn(root, SET), [], `${label}: 要件の正本の組は作らない`);
    // 受領証を戻せば展開できる（上の断りが空振りでない）。
    await writeFile(receiptPath(root, created), `${JSON.stringify(receipt, null, 2)}\n`);
    assert.ok((await expandIntake(root, { id: created.id })).createdDocuments.length > 0, label);
  }
});

test('貼られた答えで、同じ項目に 2 度答えた行・項目の名前が今の頁と違う行は、読めない行として断り、合意を記録しない', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const items = written.page.items;
  const clean = answerSheet(dom).text;
  // 2 度答えた項目（先に ○、後に ×。どちらが人の答えか分からない）。
  const twice = clean.replace(`${SEP}B-03 範囲: ○${SEP}`, `${SEP}B-03 範囲: ○${SEP}B-03 範囲: × / 対策の記録も入れたい${SEP}`);
  assert.notEqual(twice, clean);
  assert.deepEqual(parseBriefReply(twice, items).problems, ['B-03: 2 度答えています']);
  assert.deepEqual(parseBriefReply(asLines(twice), items).problems, ['B-03: 2 度答えています'], '項目ごとに行を分けた前の形でも同じ');
  assert.equal(judgeBriefReply(parseBriefReply(twice, items), items).agreed, false);
  await paste(root, twice);
  await assert.rejects(fromReply(root, options), /貼られた答えに読めない行があります: B-03: 2 度答えています。合意を記録しません。/);
  // 名前の違う項目（前の頁の名前・書き換えた名前。ID だけ合っていても、今の頁の項目への答えとは読まない）。
  const renamed = clean.replace('A-01 比べる相手は「前の年の同じ月」だけ（予算や目標とは比べない）: ○', 'A-01 比べる相手は予算と目標: ○');
  assert.notEqual(renamed, clean);
  assert.deepEqual(parseBriefReply(renamed, items).problems, ['A-01: 項目の名前が今の頁と違います']);
  assert.equal(parseBriefReply(renamed, items).answers.find(entry => entry.id === 'A-01').answer, null, '名前の違う行の答えは読まない');
  await paste(root, renamed);
  await assert.rejects(fromReply(root, options), /貼られた答えに読めない行があります: A-01: 項目の名前が今の頁と違います。合意を記録しません。/);
  assert.equal(existsSync(receiptPath(root, created)), false);
  assert.equal((await manifestOf(root, created.id)).brief.replies, undefined, '読めない行のある答えは台帳に残さない');
  // 頁でできた文のままなら合意になる（上の断りが空振りでない）。
  await paste(root, clean);
  assert.equal((await fromReply(root, options)).decision, 'approved');
});

// ---- まだ決まっていないこと: 台帳の「分からない」の行の文と、その言い直し ----

test('まだ決まっていないこと: 道具が出す未決の行（台帳の「分からない」の行）は、整理した骨子の open で item（と key）を付けて言い直すまで頁を作らない（言い直していない行を 1 行ずつ、何を足すかと一緒に言う）。言い直した 1 件は道具の行の代わりに出て 2 行にならず、展開の後の未決の行も 1 件。当たる行の無い item・key は断る', async t => {
  const withOpen = open => ({ ...(({ items, ...rest }) => ({ ...rest, items: { 'B-01': items['B-01'], 'B-05': items['B-05'], 'B-06': items['B-06'] } }))(SAMPLE_OUTLINE), open });
  const aiOpen = { text: 'テーブルの列・何年分あるか・いつ最新の月が入るか', ask: '情報システムの田中さん' };
  const { root, created, options } = await sampleIntake(t, { words: [...SAMPLE_WORDS.filter(row => row.item !== 'B-04'), { item: 'B-04', answer: '分からない', ask: '情報システムの田中さん', quote: 'データの場所は分からない。情報システムの田中さんに聞いてください。' }],
    outline: withOpen([aiOpen]) });
  const rowsOf = html => [...section(html, 'まだ決まっていないこと').matchAll(/<tr><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map(match => [match[1], match[2]]);
  // 言い直しの無い時: 頁を作らない。足りない物（gaps）に、言い直していない行を 1 行ずつ、人が読める文（項目の名前だけの「データ」「言葉の意味「異常」」ではない）と、
  // open に足す形で言う。--show の restate にも出す。
  const unrestated = [
    '未決の行「データの場所と持ち主（あなたの答え: 分からない）」を、整理した骨子の open で言い直していません。open に { "item": "B-04", "text": "何が決まっていないか", "ask": "誰に聞くか" } を足してください（道具が出す未決の行は、必ず open で言い直す。item を付けずに同じ事を書くと、同じ問いが 2 回出る）',
    '未決の行「「異常」の意味（あなたの答え: 分からない）」を、整理した骨子の open で言い直していません。open に { "item": "B-06", "key": "異常", "text": "何が決まっていないか", "ask": "誰に聞くか" } を足してください（道具が出す未決の行は、必ず open で言い直す。item を付けずに同じ事を書くと、同じ問いが 2 回出る）',
  ];
  assert.deepEqual(lastLog().gaps, unrestated, '記録した時の出力の gaps');
  const outlineShown = await showIntakeBriefOutline(root, { id: created.id });
  assert.deepEqual(outlineShown.gaps, unrestated);
  assert.deepEqual(outlineShown.restate.map(entry => [entry.item, entry.key ?? null, entry.toolText, entry.ask]), [
    ['B-04', null, 'データの場所と持ち主（あなたの答え: 分からない）', '情報システムの田中さん'], ['B-06', '異常', '「異常」の意味（あなたの答え: 分からない）', '営業企画の佐藤さん']]);
  await assert.rejects(writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT }), error => error.code === BRIEF_OUTLINE_MISSING_CODE
    && error.message.startsWith(`骨子の合意の頁を作れません: 整理した骨子（outline。AI が「こう受け取った」をまとめた文）に直す所があります。\n足りない物: ${unrestated.join('／')}\n次の手: `)
    && !error.message.includes('整理した骨子（outline。AI が「こう受け取った」をまとめた文）がありません'));
  assert.deepEqual(await filesIn(root, 'work/evidence/decision-pages'), [], '頁を作らない');
  assert.match((await showIntakeBrief(root, { id: created.id })).next, /今は足りない: 未決の行「データの場所と持ち主（あなたの答え: 分からない）」を、整理した骨子の open で言い直していません。/);
  // 1 行だけ言い直しても、残りの行で作れない。
  await recordOutline(root, created.id, withOpen([aiOpen, { text: '売上のデータがどこにあるか', item: 'B-04' }]));
  assert.deepEqual(lastLog().gaps, [unrestated[1]]);
  assert.deepEqual(lastLog().restate.map(entry => entry.item), ['B-06']);
  // 当たる「分からない」の行が台帳に無い item・key は、台帳を変えずに断る。
  let shown;
  const before = await manifestOf(root, created.id);
  for (const [label, open, pattern] of [
    ['台帳に「分からない」の行が無い項目', [{ text: '成功の姿をどう測るか', item: 'B-05' }], /open\[0\]: item "B-05" に当たる「分からない」の行が、骨子の台帳にありません（今の台帳の「分からない」: B-04、B-06（key "異常"））。/],
    ['台帳に無い語', [{ text: '「地域」の区切り', item: 'B-06', key: '地域' }], /open\[0\]: item "B-06"・key "地域" に当たる「分からない」の行が、骨子の台帳にありません/],
    ['行が複数の項目なのに key が無い', [{ text: '何 % から異常か', item: 'B-06' }], /open\[0\]: B-06 言葉の意味 は行を複数持つ項目なので、言い直す行を key（台帳の行の語・題）でも示します/],
    ['1 行だけの項目に key を書いた', [{ text: 'データの場所', item: 'B-04', key: '場所' }], /open\[0\]: B-04 データ は 1 行だけの項目なので、key は書きません/],
    ['知らない項目の ID', [{ text: '何か', item: 'B-99' }], /open\[0\]\.item: 骨子の台帳の項目の ID（B-01・B-02・B-03・B-04・B-05・B-06・B-07）で書きます（指定: B-99）/],
    ['item の無い key', [{ text: '何か', key: '異常' }], /open\[0\]\.key: key は item（台帳の「分からない」の行の項目の ID）と一緒に書きます/],
    ['同じ行の言い直しが 2 件', [{ text: '何 % から異常か', item: 'B-06', key: '異常' }, { text: '異常の幅', item: 'B-06', key: '異常' }], /open: 台帳の同じ行（B-06「異常」）を言い直した物が 2 件あります/],
  ]) {
    await assert.rejects(recordOutline(root, created.id, withOpen(open)), pattern, label);
    assert.deepEqual(await manifestOf(root, created.id), before, `${label}: 台帳は変えない`);
  }
  // 言い直し: 「異常」の行は AI の文で出て、道具の行と重ならない（聞く相手は、open に無ければ台帳の行の物）。データの行は、open の聞く相手を使う。
  await recordOutline(root, created.id, withOpen([
    { text: '何 % 以上落ちたら「異常」として目印を付けるか', item: 'B-06', key: '異常' },
    { text: 'テーブルの列・何年分あるか・いつ最新の月が入るか', ask: '情報システムの田中さん' },
    { text: '売上のデータがどこにあり、誰が管理しているか', ask: '情報システムの部長', item: 'b-04' },
  ]));
  shown = await shownSheet(root, options);
  assert.deepEqual(rowsOf(shown.html), [
    ['売上のデータがどこにあり、誰が管理しているか', '情報システムの部長'],
    ['何 % 以上落ちたら「異常」として目印を付けるか', '営業企画の佐藤さん'],
    ['テーブルの列・何年分あるか・いつ最新の月が入るか', '情報システムの田中さん'],
  ], '台帳の「分からない」の行ごとに 1 行（言い直した文）で、道具の行は出ない');
  assert.ok(!section(shown.html, 'まだ決まっていないこと').includes('あなたの答え: 分からない'));
  // 言い直した後に、人がその事を答えた（台帳の「分からない」の行が無くなった）: 当たる行の無い言い直しが残るので、頁を作らずに断り、足りない物に出す
  // （決まった事を「まだ決まっていないこと」に出し続けない。整理した骨子を直してから作り直す）。
  await setBriefAsHuman(root, { id: created.id, item: 'B-06', key: '異常', answer: '前の年の同じ月より 10% 以上落ちること' });
  const stale = /open\[0\]: item "B-06"・key "異常" に当たる「分からない」の行が、骨子の台帳にありません（今の台帳の「分からない」: B-04）。/;
  await assert.rejects(writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT }), stale);
  assert.match((await showIntakeBriefOutline(root, { id: created.id })).gaps.join('\n'), stale);
  const unknown = '異常の幅はやはり分からない。営業企画の佐藤さんに聞きます。';
  await appendHumanTurn(root, { quote: unknown });
  await setIntakeBrief(root, { id: created.id, item: 'B-06', key: '異常', answer: '分からない', ask: '営業企画の佐藤さん', via: 'chat', quote: unknown });
  shown = await shownSheet(root, options);
  assert.equal(rowsOf(shown.html).length, 3);
  // 展開の後の未決の行も、言い直した行ごとに 1 件（2 件にしない）。
  await paste(root, answerSheet(shown.dom).text);
  assert.equal((await fromReply(root, options)).decision, 'approved');
  const expanded = await expandIntake(root, { id: created.id });
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  const titles = model.issues.filter(issue => issue.title.includes('（骨子の未決）')).map(issue => issue.title);
  assert.equal(titles.length, expanded.briefIssues.length);
  assert.deepEqual(titles.filter(title => !title.startsWith('骨子で気になった点')), [
    '売上のデータがどこにあり、誰が管理しているか（骨子の未決）',
    '何 % 以上落ちたら「異常」として目印を付けるか（骨子の未決）',
    'テーブルの列・何年分あるか・いつ最新の月が入るか（骨子の未決）',
  ]);
  assert.equal(titles.filter(title => title.includes('異常')).length, 1, '「異常」の未決は 1 件だけ');
});

test('まだ聞いていない項目（記録の無い成功の姿）: AI が item を付けずに同じ事を open に書いても、道具の行を言い直すまで頁を作らない（同じ問いを 2 回出さない）。言い直せば、頁の未決は 1 行、展開の後の未決も 1 件で、聞いていない事を「分からない」とした、と書かない', async t => {
  const words = SAMPLE_WORDS.filter(row => row.item !== 'B-05');
  const { 'B-05': _dropped, ...items } = SAMPLE_OUTLINE.items;
  const abnormal = SAMPLE_OUTLINE.open.find(entry => entry.item === 'B-06');
  // AI が、道具の行（成功の姿（まだ聞いていない））と同じ事を、item を付けずに書いた（頁の未決に 2 行・回答の画面に同じ問いが 2 問出る元）。
  const duplicate = { text: '成功の姿（何がどう変われば使えると言えるか）', ask: '営業責任者' };
  const outlineWith = open => ({ ...SAMPLE_OUTLINE, items, open });
  const { root, created, options } = await sampleIntake(t, { words, outline: outlineWith([abnormal, duplicate]) });
  const gap = '未決の行「成功の姿（まだ聞いていない）」を、整理した骨子の open で言い直していません。open に { "item": "B-05", "text": "何が決まっていないか", "ask": "誰に聞くか" } を足してください（道具が出す未決の行は、必ず open で言い直す。item を付けずに同じ事を書くと、同じ問いが 2 回出る）';
  assert.deepEqual(lastLog().gaps, [gap]);
  assert.deepEqual(lastLog().restate, [{ item: 'B-05', toolText: '成功の姿（まだ聞いていない）', ask: null, add: '{ "item": "B-05", "text": "何が決まっていないか", "ask": "誰に聞くか" }' }]);
  await assert.rejects(writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT }), error => error.code === BRIEF_OUTLINE_MISSING_CODE
    && error.message.startsWith(`骨子の合意の頁を作れません: 整理した骨子（outline。AI が「こう受け取った」をまとめた文）に直す所があります。\n足りない物: ${gap}\n`));
  await assert.rejects(buildDecisionPage(root, options), /整理した骨子の open で言い直していません/);
  assert.deepEqual(await filesIn(root, 'work/evidence/decision-pages'), [], '頁も見せる物の指定も書かない');
  // 言い直す（同じ 1 件に item を付ける）: 足りない物が無くなり、頁の未決はその事について 1 行。
  await recordOutline(root, created.id, outlineWith([abnormal, { ...duplicate, item: 'B-05' }]));
  assert.deepEqual([lastLog().gaps, lastLog().restate], [[], []]);
  const shown = await shownSheet(root, options);
  const open = section(shown.html, 'まだ決まっていないこと');
  assert.deepEqual([...open.matchAll(/<tr><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map(match => [match[1], match[2]]), [
    ['どれだけ落ちたら「異常」として目印を付けるか', '営業企画の佐藤さん'],
  ], '成功の姿は、書く欄があるので、この一覧には出さない（同じ事を 2 か所に出さない）');
  assert.ok(shown.html.includes('空のまま進めると、要件の回答の画面でもう一度聞きます。聞く相手は「営業責任者」です。'), '聞く相手は、書く欄の説明に出す');
  assert.ok(!shown.html.includes('まだ聞いていない') && !shown.html.includes('あなたの答え: 分からない'), '道具の未決の行の文は頁に出ない');
  // 展開の後の未決（30-未決）も、その事について 1 件。聞いていない項目を「分からない」とした、と書かない。
  await paste(root, answerSheet(shown.dom).text);
  assert.equal((await fromReply(root, options)).decision, 'approved');
  const expanded = await expandIntake(root, { id: created.id });
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  const titles = model.issues.filter(issue => issue.title.includes('（骨子の未決）')).map(issue => issue.title);
  assert.equal(titles.length, expanded.briefIssues.length);
  assert.deepEqual(titles, [
    'どうなったら『使える』と言えますか（例: 月末の締めまでに、訂正が全部済んでいる。骨子では、まだ決まっていない。聞く相手: 営業責任者）（骨子の未決）',
    'どれだけ落ちたら「異常」として目印を付けるか（骨子の未決）',
  ]);
  const issuesText = await readFile(join(root, SET, '30-未決.md'), 'utf8');
  assert.equal(issuesText.split('\n').filter(line => /成功の姿|『使える』と言えますか/.test(line)).length, 1, '成功の姿の未決は 1 件だけ');
  assert.ok(!issuesText.includes('「分からない」とした'), '聞いていない項目を、人が「分からない」とした、と書かない');
});

test('道具が出す未決の行の言い直し（item つきの open）は件数の上限に数えない（「分からない」の行が多くても、全部言い直して頁を作れる）。AI が足す未決（item なし）の上限は今までどおり', async t => {
  const terms = Array.from({ length: OUTLINE_LIMITS.open + 2 }, (_, index) => `語${index + 1}`);
  const words = [...SAMPLE_WORDS.filter(row => row.item !== 'B-06'), ...terms.map(key => ({ item: 'B-06', key, answer: '分からない', quote: `「${key}」の意味は分からない。` }))];
  const { 'B-06': _dropped, ...items } = SAMPLE_OUTLINE.items;
  const restates = terms.map(key => ({ text: `「${key}」が何を指すか`, item: 'B-06', key }));
  const { root, options } = await sampleIntake(t, { words, outline: { ...SAMPLE_OUTLINE, items, open: [...restates, ...SAMPLE_OUTLINE_PLAIN.open] } });
  assert.deepEqual(lastLog().gaps, []);
  const shown = await shownSheet(root, options);
  assert.equal((section(shown.html, 'まだ決まっていないこと').match(/<tr><td>/g) ?? []).length, terms.length + 1);
  // AI が足す未決（item なし）は、今までどおり上限まで。
  const many = Array.from({ length: OUTLINE_LIMITS.open + 1 }, (_, index) => ({ text: `未決 ${index + 1}` }));
  assert.match(normalizeOutline({ ...SAMPLE_OUTLINE_PLAIN, open: many }).problems.join('\n'), new RegExp(`open（まだ決まっていないこと）: ${OUTLINE_LIMITS.open} 件までです（今は ${OUTLINE_LIMITS.open + 1} 件）`));
  assert.match(normalizeOutline({ ...SAMPLE_OUTLINE_PLAIN, open: [...restates, ...many] }).problems.join('\n'), /open（まだ決まっていないこと）: \d+ 件までです/);
});

// ---- board の差し戻しの後・読めない貼り付けの後・頁の作り直しの前の言葉 ----

test('board の差し戻しの後は、差し戻しより後の答えだけを合意に使う: 差し戻しの前後の言葉（--quote）と、差し戻しより前に貼られた全部 ○（--from-reply）は断る。差し戻しの後に全部 ○ を貼り直すか、board で承認し直すと合意に戻る。整理を直して版が変われば、前の版の差し戻しは数えない', async t => {
  for (const agreedFirst of [true, false]) {
    const { root } = await installedProject(t);
    const created = await createBriefIntake(root, SAMPLE_REQUEST);
    await recordSampleBrief(root, created);
    const options = { session: created.sessionId, gate: BRIEF_GATE };
    const { written, dom } = await shownSheet(root, options);
    const data = await decisionPageData(root, created.sessionId, BRIEF_GATE);
    const okChecks = data.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' }));
    const checks = written.page.items.map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`);
    const byWords = quote => createApproval(root, { ...options, via: 'chat', quote, check: checks });
    const clean = answerSheet(dom).text;
    const state = async () => (await readBriefAgreement(root, await manifestOf(root, created.id))).state;
    // 差し戻しより前の人の発言: 頁でまとめた全部 ○ の貼り付け（まだ読ませていない）と、その後の言葉。
    const early = 'いい感じですね。';
    await paste(root, clean);
    await appendHumanTurn(root, { shown: '答えを受け取りました。', quote: early });
    // (d) は、合意が無いままの差し戻し。ほかは、board で全部 ○ の合意をしてから差し戻す。
    if (agreedFirst) {
      const approved = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks: okChecks, decision: 'approve' });
      assert.equal(approved.ok, true, approved.error);
      assert.equal(await state(), 'valid');
    }
    const returnedAt = await justAfterLastHuman(root);
    const returned = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, decision: 'return', now: returnedAt,
      checks: okChecks.map(check => (check.id === 'B-03' ? { ...check, answer: 'ng', note: '対策の記録も入れたい' } : check)) });
    assert.equal(returned.ok, true, returned.error);
    const expected = agreedFirst ? 'revoked' : 'none';
    assert.equal(await state(), expected);
    const refusedWords = new RegExp(`^会話の言葉（--quote）では合意を記録しません: 人が board の同じ版の骨子の 1 枚で、× か ？ を付けて差し戻しています（${returnedAt.replace('.', '\\.')}）。人の一番新しい答えは差し戻しで、その後に、合意の答え（頁でまとめて貼られた全部 ○ の答えか、board での承認のし直し）がありません。差し戻しを、その前後の人の言葉で合意に替えません。\\n次の手: 差し戻しの証拠のファイル（${returned.evidencePath.replace(/[.]/g, '\\.')}）の、項目ごとの答えと書き添えに合わせて整理した骨子を直して、.* で頁を作り直し、見せ直す。全部 ○ にするなら、人に、頁で選び直して「答えをまとめる」でできた文を貼り直してもらうか、board で答え直してもらう`);
    // (a)(d) 差し戻しの後の人の言葉（「お願いします。」）を、合意の言葉として引く。
    const later = 'board で差し戻しました。お願いします。';
    await appendHumanTurn(root, { shown: '差し戻しを受け取りました。', quote: later });
    for (const quote of ['お願いします。', later]) {
      const failure = await byWords(quote).then(() => null, error => error);
      assert.match(failure?.message ?? '', refusedWords, `差し戻しの後の言葉: ${quote}`);
    }
    // (b) 差し戻しより前の発言を、合意の言葉として引く。
    let failure = await byWords(early).then(() => null, error => error);
    assert.match(failure?.message ?? '', refusedWords, '差し戻しより前の言葉');
    // (c) 差し戻しより前に貼られた全部 ○ の文を、--from-reply で読ませる。
    failure = await fromReply(root, options).then(() => null, error => error);
    assert.match(failure?.message ?? '', /^board の差し戻しより前に貼られた答えです: 一番新しい貼られた答え（[^）]+）は、人が board の同じ版の骨子の 1 枚で × か ？ を付けて差し戻した時（[^）]+）より後の物ではありません。人の一番新しい答えは差し戻しなので、その前の答えは読みません。合意を記録しません。\n次の手: 差し戻しの証拠のファイル/);
    assert.equal(await state(), expected, '(a)〜(d) のどれでも合意にならない');
    await assert.rejects(expandIntake(root, { id: created.id }), /intake expand を実行できません/);
    // 整理を直して版が変われば、前の版の差し戻しは数えない（直した頁を見た後の言葉で合意できる）。版を戻すと、差し戻しはまた数える。
    await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, scope: { in: [...SAMPLE_OUTLINE.scope.in, '対策の記録'], out: ['支社長への連絡', '原因の分析'] } });
    const fixed = await shownSheet(root, options, await justAfterLastHuman(root));
    assert.notEqual(fixed.written.page.version, written.page.version);
    const agree = '直した物を見ました。全部合っています。この骨子で合意します。';
    await appendHumanTurn(root, { shown: '骨子の 1 枚を作り直しました。', quote: agree });
    const fixedChecks = fixed.written.page.items.map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`);
    assert.equal((await createApproval(root, { ...options, via: 'chat', quote: agree, check: fixedChecks })).decision, 'approved', '版が変われば、前の版の差し戻しは数えない');
    await recordOutline(root, created.id, SAMPLE_OUTLINE);
    await shownSheet(root, options, await justAfterLastHuman(root));
    const back = '元の物でも合意します。お願いします。';
    await appendHumanTurn(root, { shown: '骨子の 1 枚を元に戻しました。', quote: back });
    failure = await byWords(back).then(() => null, error => error);
    assert.match(failure?.message ?? '', refusedWords, '同じ版に戻すと、その版への差し戻しはまた数える');
    // 差し戻しの後に、人が頁で選び直して全部 ○ を貼り直すと、合意になる。その後の言葉も通る。
    await paste(root, clean);
    assert.equal((await fromReply(root, options)).decision, 'approved');
    assert.equal(await state(), 'valid');
    const thanks = '貼ったとおりです。この骨子で合意します。';
    await appendHumanTurn(root, { shown: '答えを受け取りました。', quote: thanks });
    assert.equal((await byWords(thanks)).decision, 'approved', '差し戻しの後に貼られた全部 ○ の後の言葉は通る');
    // もう一度差し戻した後は、board で承認し直すと合意に戻る（board の道は今までどおり）。
    const again = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, decision: 'return', now: await justAfterLastHuman(root),
      checks: okChecks.map(check => (check.id === 'A-01' ? { ...check, answer: 'unknown' } : check)) });
    assert.equal(again.ok, true, again.error);
    assert.equal(await state(), 'revoked');
    failure = await byWords(thanks).then(() => null, error => error);
    assert.match(failure?.message ?? '', /^(?:会話の言葉（--quote）では合意を記録しません: |照合した人の発言（[^）]+）は、この作業記録・関門の承認で既に使いました)/);
    const reapproved = await answerGate(root, { session: created.sessionId, gate: BRIEF_GATE, actor: '営業部長', version: data.version, checks: okChecks, decision: 'approve' });
    assert.equal(reapproved.ok, true, reapproved.error);
    assert.equal(await state(), 'valid');
  }
});

test('見出しの版を読めない貼り付け（版の字が 11 桁・見出しの先頭の字が欠けた・見出しが無く項目の行だけ）が一番新しい時は、--from-reply も、その後の言葉（--quote）も断り、貼り直してもらう。今の頁を作った後に貼られた別の版の答えも同じ', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const checks = written.page.items.map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`);
  const byWords = quote => createApproval(root, { ...options, via: 'chat', quote, check: checks });
  const clean = answerSheet(dom).text;
  const rejected = answerSheet(dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text;
  const prefix = written.page.version.slice(0, 12);
  const unreadable = /^会話の言葉（--quote）では合意を記録しません: 今の骨子の 1 枚を作った後に人が会話に貼った一番新しい答えの文を、今の版の答えとして読めません（見出し「骨子の確認の答え（題・版 12 桁）」の字が欠けている・版の字が読めない・別の版の頁の答え、のどれか）。読めない貼り付けを、その後の人の言葉で合意に替えません。\n次の手: 人に、今の頁（.*）で選び直して、「答えをまとめる」でできた文を、書き換えずにそのまま貼り直してもらう → approval create --session \S+ --gate brief --via chat --from-reply/;
  let count = 0;
  for (const [label, text, replyError] of [
    ['版の字が 11 桁', rejected.replace(`版 ${prefix}）`, `版 ${prefix.slice(0, 11)}）`), /貼られた答えの先頭の見出し（骨子の確認の答え（題・版））を読めません。合意を記録しません。/],
    ['見出しの先頭の 1 字が欠けた', rejected.slice(1), /貼られた答えの先頭の見出し（骨子の確認の答え（題・版））を読めません。合意を記録しません。/],
    ['見出しが無く、項目の行だけ', rejected.slice(rejected.indexOf(SEP) + SEP.length), /貼られた答えの先頭の見出し（骨子の確認の答え（題・版））を読めません。合意を記録しません。/],
    ['別の版の答え（今の頁を作った後に貼られた）', rejected.replace(`版 ${prefix}）`, '版 0123456789ab）'), /版が違う: 一番新しい貼られた答えは、今の骨子の 1 枚の物ではありません/],
  ]) {
    // 先に全部 ○ の文が貼られていても（まだ読んでいない）、一番新しい貼り付けが読めない時は、前の貼り付けを読まない。
    await paste(root, clean);
    await paste(root, text);
    await assert.rejects(fromReply(root, options), replyError, `${label}: --from-reply`);
    count += 1;
    const quote = `お願いします（${count}）。`;
    await appendHumanTurn(root, { shown: '貼り直してもらえますか。', quote });
    const failure = await byWords(quote).then(() => null, error => error);
    assert.match(failure?.message ?? '', unreadable, `${label}: その後の言葉`);
    assert.equal(existsSync(receiptPath(root, created)), false, label);
  }
  // 今の頁でまとめた文を、書き換えずに貼り直せば合意になる。その後の言葉も通る。
  await paste(root, clean);
  assert.equal((await fromReply(root, options)).decision, 'approved');
  const thanks = '貼り直しました。この骨子で合意します。';
  await appendHumanTurn(root, { shown: '答えを受け取りました。', quote: thanks });
  assert.equal((await byWords(thanks)).decision, 'approved');
});

test('会話の言葉の道（--quote・--check）: 貼られた答えが無い時も、同じ版の頁を作り直す前の言葉は断る（言葉には版の字が無いので、一番新しく頁を作った時より後の言葉だけ）', async t => {
  const { root, created, options } = await sampleIntake(t);
  const first = await shownSheet(root, options);
  const checks = first.written.page.items.map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`);
  const byWords = quote => createApproval(root, { ...options, via: 'chat', quote, check: checks });
  // 最初に頁を作った後（作り直す前）の人の言葉。
  const before = '全部合っています。この骨子で合意します。';
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote: before });
  // AI が、中身を変えずに頁を作り直す（版は同じ。作り直した時刻は、上の言葉より後）。
  const remadeAt = await justAfterLastHuman(root);
  const again = await shownSheet(root, options, remadeAt);
  assert.equal(again.written.page.version, first.written.page.version);
  const spec = JSON.parse(await readFile(join(root, again.written.specPath), 'utf8'));
  assert.deepEqual([spec.createdAt, spec.remadeAt], [BRIEF_SHOWN_AT, remadeAt]);
  // 作り直す前の言葉は、最初に作った時刻より後でも、言葉の道では使えない。
  const tooEarly = await byWords(before).then(() => null, error => error);
  assert.match(tooEarly?.message ?? '', new RegExp(`^照合した人の発言（[^）]+）は、今の版の控えの頁を作った時（${remadeAt.replace('.', '\\.')}）より後の物ではありません。頁を見る前の言葉では承認しません。`));
  assert.equal(existsSync(receiptPath(root, created)), false);
  // 作り直した後の言葉は通る。
  const after = '作り直した頁も見ました。この骨子で合意します。';
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作り直しました。', quote: after });
  assert.equal((await byWords(after)).decision, 'approved');
});

test('頁の答えの文の見出しの字（骨子の確認の答え）: 仮定の text・気になった点の question・選択肢の label にあれば、整理した骨子の検査が欄を言って断る。台帳の行から作る名前と題にある時は、頁が作る文と道具が照らす名前の両方で括弧を半角に置き換え、全部 ○ が合意と読める', async t => {
  const problemsOf = change => { const outline = structuredClone(SAMPLE_OUTLINE); change(outline); return normalizeOutline(outline).problems; };
  for (const [label, change, pattern] of [
    ['仮定の text', outline => { outline.assumptions[0].text = '比べる相手は、骨子の確認の答え（前の年の同じ月）のとおり'; }, /^assumptions\[0\]\.text（仮定）: 「骨子の確認の答え」（頁の答えの文の見出しの字）を入れられません。/],
    ['気になった点の question', outline => { outline.concerns[1].question = '骨子の確認の答えは、誰が貼りますか。'; }, /^concerns\[1\]\.question（問い）: 「骨子の確認の答え」（頁の答えの文の見出しの字）を入れられません。/],
    ['選択肢の label', outline => { outline.concerns[0].options[1].label = '骨子の確認の答え（月の途中も見たい）'; }, /^concerns\[0\]\.options\[1\]\.label: 「骨子の確認の答え」（頁の答えの文の見出しの字）を入れられません。/],
  ]) {
    const problems = problemsOf(change);
    assert.equal(problems.length, 1, `${label}: ${problems.join(' / ')}`);
    assert.match(problems[0], pattern, label);
  }
  // 題と、台帳の「AI の補い」の行（仮定の名前になる）に見出しの字がある依頼: 行き止まりにならず、頁でまとめた全部 ○ の文が合意と読める。
  const root = await project(t);
  const created = await createBriefIntake(root, { ...SAMPLE_REQUEST, title: '骨子の確認の答え（売上）を見る画面' });
  await recordSampleBrief(root, created);
  await setIntakeBrief(root, { id: created.id, item: 'B-07', key: '骨子の確認の答え（版）', answer: '骨子の確認の答え（月ごと）で見る', via: 'agent' });
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  const { written, dom } = await shownSheet(root, options);
  const ledgerAssumption = written.page.items.find(item => item.id === 'A-04');
  assert.ok(ledgerAssumption.name.includes('骨子の確認の答え(') && !ledgerAssumption.name.includes('骨子の確認の答え（'), ledgerAssumption.name);
  assert.equal(dom.head, `骨子の確認の答え（骨子の確認の答え(売上）を見る画面・版 ${written.page.version.slice(0, 12)}）`);
  const clean = answerSheet(dom).text;
  assert.equal(clean.split('骨子の確認の答え（').length, 2, '頁が作る文の中の見出しの字は、先頭の 1 つだけ');
  const reply = parseBriefReply(clean, written.page.items);
  assert.deepEqual([reply.problems, reply.extra, reply.before], [[], [], []]);
  assert.equal(judgeBriefReply(reply, written.page.items).agreed, true);
  await paste(root, clean);
  assert.equal((await fromReply(root, options)).decision, 'approved');
});

// ---- 記録した頁の答えを、会話の終わりの点検がもう一度求めない ----

const RECORDED_NOTE_TEXT = 'この答えは記録済み。判断の台帳（decision add）には要りません。';
const STOPPED = /未整理の判断の候補が 1 件あります/;
const stopInput = (root, path) => ({ session_id: 'default', transcript_path: path, cwd: root, hook_event_name: 'Stop', stop_hook_active: false });
const stopCheck = (root, input) => decisionStopReason(root, input, { env: {} });
// 頁の答えの取り込みが付けた印（骨子の台帳への記録が付けた印は数えない）。
async function approvalMarks(root) {
  const directory = join(root, '.harness/runtime/decisions/recorded');
  const names = existsSync(directory) ? await readdir(directory) : [];
  const files = await Promise.all(names.map(async name => JSON.parse(await readFile(join(directory, name), 'utf8'))));
  return files.flatMap(value => value.entries).filter(entry => entry.by === 'approval');
}
// 人が、頁の「答えをまとめる」でできた文を Copilot の会話に貼る（記録の形は events.jsonl）。
async function pasteCopilot(root, text) {
  const lines = transcriptLines('copilot', [{ ai: '骨子の 1 枚を作りました。頁で選んで、答えをまとめて、会話に貼ってください。' }, { human: text }]);
  const path = await writeTranscript(root, lines, { name: 'copilot-brief/events.jsonl' });
  await writeConversationPointer(root, path, { provider: 'copilot', session: 'copilot-brief', recordedAt: new Date(Date.now() + 2000) });
  return { path, input: { sessionId: 'copilot-brief', transcriptPath: path, cwd: root } };
}

test('--from-reply が受け取った頁の答えは、会話の終わりの点検の候補にならない（合意の時も、× で差し戻した時も。Claude Code と Copilot）。出力に「記録済み」の 1 文が出る', async t => {
  // 比べる相手: 道具が受け取っていない貼り付けは候補になり、点検で止まる。
  const plain = await sampleIntake(t);
  const plainSheet = await shownSheet(plain.root, plain.options);
  const plainPasted = await paste(plain.root, answerSheet(plainSheet.dom, {}).text);
  assert.match(await stopCheck(plain.root, stopInput(plain.root, plainPasted.path)), STOPPED, '受け取っていない頁の答えは候補になる');
  // 合意（Claude Code）。
  const { root, options } = await sampleIntake(t);
  const { dom } = await shownSheet(root, options);
  const pasted = await paste(root, answerSheet(dom, {}).text);
  assert.equal((await fromReply(root, options)).decision, 'approved');
  assert.equal(lastLog().decisionNote, RECORDED_NOTE_TEXT);
  assert.equal((await approvalMarks(root)).length, 1);
  assert.equal(await stopCheck(root, stopInput(root, pasted.path)), null, '点検で止まらない');
  assert.deepEqual(await pendingCandidates(root), []);
  // 合意（Copilot）。
  const copilot = await sampleIntake(t);
  const copilotSheet = await shownSheet(copilot.root, copilot.options);
  const copilotPasted = await pasteCopilot(copilot.root, answerSheet(copilotSheet.dom, {}).text);
  assert.equal((await fromReply(copilot.root, copilot.options)).decision, 'approved');
  assert.equal(lastLog().decisionNote, RECORDED_NOTE_TEXT);
  assert.equal(await stopCheck(copilot.root, copilotPasted.input), null);
  assert.deepEqual(await pendingCandidates(copilot.root), []);
  // × で差し戻した答え（合意でない答えの記録に、項目ごとの答えと直しの文が入る）。
  const returned = await sampleIntake(t);
  const returnedSheet = await shownSheet(returned.root, returned.options);
  const returnedPasted = await paste(returned.root, answerSheet(returnedSheet.dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text);
  assert.equal((await fromReply(returned.root, returned.options)).agreed, false);
  assert.equal(lastLog().decisionNote, RECORDED_NOTE_TEXT);
  assert.equal(await stopCheck(returned.root, stopInput(returned.root, returnedPasted.path)), null);
  assert.deepEqual(await pendingCandidates(returned.root), []);
});

test('頁の答えの前後に人が足した文に、記録していない決定がある時・取り込みに失敗した時は、今までどおり候補になる', async t => {
  // 足した文に決定がある。
  for (const provider of ['claude', 'copilot']) {
    const { root, options } = await sampleIntake(t);
    const { dom } = await shownSheet(root, options);
    const text = `あと、承認は部長も必要です。\n${answerSheet(dom, {}).text}`;
    const input = provider === 'claude' ? stopInput(root, (await paste(root, text)).path) : (await pasteCopilot(root, text)).input;
    const output = await fromReply(root, options);
    assert.equal(output.agreed, false);
    assert.deepEqual(output.otherLines, ['あと、承認は部長も必要です。']);
    assert.equal(lastLog().decisionNote, undefined, `${provider}: 「記録済み」と言わない`);
    assert.deepEqual(await approvalMarks(root), [], `${provider}: 頁の答えの印を書かない`);
    assert.match(await stopCheck(root, input), STOPPED, `${provider}: 今までどおり候補になる`);
  }
  // 足した文が礼だけでも、記録済みにしない（人が足した字が 1 字でもあれば、今までどおり候補になる）。
  const thanks = await sampleIntake(t);
  const thanksSheet = await shownSheet(thanks.root, thanks.options);
  const thanksPasted = await paste(thanks.root, `ありがとうございます。\n${answerSheet(thanksSheet.dom, {}).text}`);
  assert.equal((await fromReply(thanks.root, thanks.options)).agreed, false);
  assert.equal(lastLog().decisionNote, undefined);
  assert.deepEqual(await approvalMarks(thanks.root), []);
  assert.match(await stopCheck(thanks.root, stopInput(thanks.root, thanksPasted.path)), STOPPED);
  // 取り込みに失敗した（読めない行がある）。
  const failed = await sampleIntake(t);
  const failedSheet = await shownSheet(failed.root, failed.options);
  const failedPasted = await paste(failed.root, answerSheet(failedSheet.dom, {}).text.replace('○', '◎'));
  await assert.rejects(fromReply(failed.root, failed.options), /貼られた答えに読めない行があります/);
  assert.deepEqual(await approvalMarks(failed.root), [], '失敗した時は印を書かない');
  assert.match(await stopCheck(failed.root, stopInput(failed.root, failedPasted.path)), STOPPED);
});

test('合意でない頁の答えの記録が上限（20 件）で消える時は、その発言の印を外して未整理の候補に戻し、出力に候補の番号を出す。合意の受領証に入った答えは対象外', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { dom } = await shownSheet(root, options);
  const pastes = [];
  for (let at = 0; at < 21; at += 1) {
    pastes.push(await paste(root, answerSheet(dom, { marks: { 'B-03': '×' }, notes: { 'B-03': `直しの文 ${at + 1}` } }).text));
    assert.equal((await fromReply(root, options)).agreed, false);
    if (at < 20) assert.equal(lastLog().droppedReplies, undefined, `${at + 1} 件目では消えない`);
  }
  const output = lastLog();
  assert.deepEqual(output.droppedReplies.map(entry => entry.entryId), [pastes[0].entryId], '消えたのは一番古い答え');
  assert.match(output.droppedRepliesNote, /古い頁の答え（合意でない答え）の記録が上限で消えた。判断の台帳に残す（decision add --candidate <番号>）か、残さない理由を書く/);
  const replies = (await manifestOf(root, created.id)).brief.replies;
  assert.equal(replies.length, 20);
  assert.equal(replies.some(entry => entry.entryId === pastes[0].entryId), false);
  assert.deepEqual((await pendingCandidates(root)).map(item => [item.id, item.entryId]), [[output.droppedReplies[0].candidate, pastes[0].entryId]]);
  const marks = await approvalMarks(root);
  assert.equal(marks.length, 20, '消えた答えの印は外れ、残った 20 件の印は残る');
  assert.equal(marks.some(entry => entry.entryId === pastes[0].entryId), false);
  // 合意の答えは受領証に入るので、台帳の上限とは関係なく記録済みのまま。
  const agreed = await paste(root, answerSheet(dom, {}).text);
  assert.equal((await fromReply(root, options)).decision, 'approved');
  assert.equal(lastLog().droppedReplies, undefined);
  assert.equal((await approvalMarks(root)).some(entry => entry.entryId === agreed.entryId), true);
  assert.equal((await pendingCandidates(root)).length, 1);
});
