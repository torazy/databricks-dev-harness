// 骨子の 1 枚で、○ に一言（直しの文）を足した時の扱いと、見せ直す時の引き継ぎの試験。
// 一時の案件で行う。会話の記録は合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { createApproval } from '../tools/lib/approval.mjs';
import { BRIEF_PAGE_CSP, BRIEF_PAGE_SCRIPT_TEXT, writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { BRIEF_GATE, briefVersion, readBriefAgreement } from '../tools/lib/intake-brief.mjs';
import { normalizeOutline } from '../tools/lib/intake-brief-outline.mjs';
import { briefAmendLeftovers } from '../tools/lib/intake-issues.mjs';
import { BRIEF_REPLY_AGREE, BRIEF_REPLY_ITEM_SEPARATOR, BRIEF_REPLY_PROCEED, judgeBriefReply, looksLikeBriefReply, parseBriefReply } from '../tools/lib/intake-brief-reply.mjs';
import { expandIntake, setIntakeBrief } from '../tools/lib/intake.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { BRIEF_AMEND_MARK, isToolRaisedHeavyIssue } from '../tools/lib/requirements-weight.mjs';
import { validateSchema } from '../tools/lib/schema.mjs';
import { appendHumanTurn, BRIEF_SHOWN_AT, chatTranscriptPath, createBriefIntake } from './helpers/intake-human.mjs';
import { answerSheet, recordOutline, recordSampleBrief, SAMPLE_OUTLINE, SAMPLE_REQUEST, sheetDom } from './helpers/intake-brief-sample.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const temporaryBase = await realpath(tmpdir());
const approvalSchema = JSON.parse(await readFile(new URL('../harness/schemas/approval.schema.json', import.meta.url), 'utf8'));
const SEP = BRIEF_REPLY_ITEM_SEPARATOR;

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-brief-amend-'));
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-brief-amend-/);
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
async function sampleIntake(t) {
  const root = await project(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  await recordSampleBrief(root, created);
  return { root, created, options: { session: created.sessionId, gate: BRIEF_GATE } };
}
async function shownSheet(root, options, now = BRIEF_SHOWN_AT) {
  const written = await writeDecisionPage(root, options, { now });
  const html = await readFile(join(root, written.path), 'utf8');
  return { written, html, dom: sheetDom(html) };
}
const paste = (root, text) => appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。頁で選んで、答えをまとめて、会話に貼ってください。', quote: text });
const fromReply = (root, options) => createApproval(root, { ...options, via: 'chat', from_reply: true });
const manifestOf = async (root, id) => JSON.parse(await readFile(join(root, 'docs/product/intake', id, 'intake.json'), 'utf8'));
const receiptPath = (root, manifest) => join(root, 'work/approvals', manifest.sessionId, 'brief.json');
const lastLog = () => JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
// 一番新しい人の発言の少し後の時刻（合成の会話の発言は 1 秒おき）。頁の作り直しを、会話の発言の間に置く。
const justAfterLastHuman = async root => new Date(Date.parse((await readFile(chatTranscriptPath(root), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(line => line.type === 'user').at(-1).timestamp) + 500).toISOString();
const writeManifest = (root, id, manifest) => writeFile(join(root, 'docs/product/intake', id, 'intake.json'), `${JSON.stringify(manifest, null, 2)}\n`);
// 範囲だけを直した整理した骨子（人の × の直し「対策の記録も入れたい」を入れた形）。
const OUTLINE_SCOPE_FIXED = Object.freeze({ ...SAMPLE_OUTLINE, scope: { in: [...SAMPLE_OUTLINE.scope.in, '対策の記録'], out: ['支社長への連絡', '原因の分析'] } });

test('頁: ○ を選んで直しの欄に文を書いた項目には「この直しを入れて進める」「直した物をもう一度見る」の 2 つがあり、選んでいない時は文を作らずに選ぶように知らせる（道具は決めない）', async t => {
  const { root, options } = await sampleIntake(t);
  const { html, dom } = await shownSheet(root, options);
  // 確かめる項目の全部に 2 つの選択があり、選ぶ項目（気になった点）には無い。
  for (const block of dom.blocks) assert.deepEqual(block.hows, block.choice ? [] : ['go', 'again'], block.name);
  assert.ok(html.includes('<label><input class="how" type="radio" name="h0" value="go">この直しを入れて進める</label><label><input class="how" type="radio" name="h0" value="again">直した物をもう一度見る</label>'));
  // 2 つの選択は、普段は出さず、○ を選んで直しの欄に字がある時だけ出す（頁の決まった style）。
  assert.ok(html.includes('.how{display:none;'));
  assert.ok(html.includes('.pick:has(label.o input:checked)~input.fix:not(:placeholder-shown)~.how,.how.need{display:block}'));
  // 頁は 1 ファイルで開け、script は決まった 1 つだけ（CSP は sha256 の形のまま）。外の資源を読まない。
  assert.equal(dom.scriptCount, 1);
  assert.equal(dom.script, BRIEF_PAGE_SCRIPT_TEXT);
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${BRIEF_PAGE_CSP}">`));
  assert.ok(BRIEF_PAGE_CSP.includes(`script-src 'sha256-${createHash('sha256').update(BRIEF_PAGE_SCRIPT_TEXT, 'utf8').digest('base64')}'`));
  assert.equal(/(?:src|href)="https?:/i.test(html), false);
  assert.equal(/HM-\d{4}/.test(html), false, '項目番号を人に見せない');

  // どちらも選んでいない: 文を作らず、どの項目で選ぶかを言う。選ぶ所を出す（need の印）。
  const unchosen = answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい', 'A-02': '隔週かもしれない' }, how: { 'A-02': 'go' } });
  assert.equal(unchosen.text, '');
  assert.equal(unchosen.state, '直しを書いた項目で、「この直しを入れて進める」か「直した物をもう一度見る」のどちらかを選んでください: B-03 範囲');
  assert.equal(dom.blocks.find(block => block.name === 'B-03 範囲').howClass, 'how need');
  assert.equal(dom.blocks.find(block => block.name.startsWith('A-02')).howClass, 'how');
  // × の項目の直し・直しの無い ○ では、選ぶ事を求めない。
  const ng = answerSheet(dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } });
  assert.ok(ng.text.includes(`${SEP}B-03 範囲: × / 対策の記録も入れたい${SEP}`));
  assert.ok(answerSheet(dom).text.endsWith(`${SEP}${BRIEF_REPLY_AGREE}`));

  // この直しを入れて進める: 決まった印つきの行になり、合意の行が付く。
  const go = answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい' }, how: { 'B-03': 'go' } });
  assert.equal(BRIEF_REPLY_PROCEED, '○（直しを入れて進める）');
  assert.ok(go.text.includes(`${SEP}B-03 範囲: ○（直しを入れて進める） / 先月の例は消してよい${SEP}`));
  assert.ok(go.text.endsWith(`${SEP}${BRIEF_REPLY_AGREE}`));
  assert.equal(go.state, '全部 ○ です。直しを書いた 1 件は、AI が直しを入れて進めます（直した所は、次の画面で前と後を並べて確かめます）。合意の文を足しました。');
  assert.equal(/[\r\n]/.test(go.text), false);
  // 直した物をもう一度見る: 前の版と同じ形（○ / 文）で、合意の行は付かない。
  const again = answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい' }, how: { 'B-03': 'again' } });
  assert.ok(again.text.includes(`${SEP}B-03 範囲: ○ / 先月の例は消してよい${SEP}`));
  assert.ok(!again.text.includes(BRIEF_REPLY_AGREE));
  // 進める項目と、もう一度見る項目が混ざった時は、合意の行は付かない。
  const mixed = answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい', 'B-01': '九州の例は要らない' }, how: { 'B-03': 'go', 'B-01': 'again' } });
  assert.ok(mixed.text.includes('B-03 範囲: ○（直しを入れて進める） / 先月の例は消してよい') && !mixed.text.includes(BRIEF_REPLY_AGREE));
});

test('読み取りと判定: 「○（直しを入れて進める） / 文」は合意を止めず、直しの項目と文を返す。「○ / 文」（前の版の形）・直しの文の無い印・手で足した合意の行は合意にならない', async t => {
  const { root, options } = await sampleIntake(t);
  const { written, dom } = await shownSheet(root, options);
  const items = written.page.items;
  const go = answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい', 'C-01': '月の初めに見ます' }, how: { 'B-03': 'go' } }).text;
  const reply = parseBriefReply(go, items);
  assert.deepEqual(reply.problems, []);
  assert.deepEqual(reply.answers.find(entry => entry.id === 'B-03'), { id: 'B-03', answer: 'ok', note: '先月の例は消してよい', proceed: true });
  const judged = judgeBriefReply(reply, items);
  assert.equal(judged.agreed, true);
  assert.deepEqual(judged.revise, []);
  assert.deepEqual(judged.amended, [{ id: 'B-03', name: '範囲', note: '先月の例は消してよい' }]);
  // 前の版の形（○ / 文）は、合意の行を手で足しても合意にならない。
  const old = `${answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい' }, how: { 'B-03': 'again' } }).text}${SEP}${BRIEF_REPLY_AGREE}`;
  const oldJudged = judgeBriefReply(parseBriefReply(old, items), items);
  assert.equal(oldJudged.agreed, false);
  assert.deepEqual(oldJudged.revise.map(entry => [entry.id, entry.mark, entry.note]), [['B-03', '○', '先月の例は消してよい']]);
  assert.deepEqual(oldJudged.amended, []);
  // 直しの文の無い印は読めない行（頁が作らない形）。選ぶ項目に印を書いても、選択肢のどれでもない。
  const bare = go.replace('B-03 範囲: ○（直しを入れて進める） / 先月の例は消してよい', 'B-03 範囲: ○（直しを入れて進める）');
  assert.notEqual(bare, go);
  assert.deepEqual(parseBriefReply(bare, items).problems, ['B-03: 「○（直しを入れて進める）」に直しの文がありません']);
  assert.equal(judgeBriefReply(parseBriefReply(bare, items), items).agreed, false);
  // × の項目が 1 つでもあれば、進める項目があっても合意にならない。
  const withNg = answerSheet(dom, { marks: { 'S-02': '×' }, notes: { 'S-02': 'グラフで見たい', 'B-03': '先月の例は消してよい' }, how: { 'B-03': 'go' } }).text;
  assert.equal(judgeBriefReply(parseBriefReply(`${withNg}${SEP}${BRIEF_REPLY_AGREE}`, items), items).agreed, false);
  // 見出しの無い、印つきの項目の行だけの貼り付けも、貼り付けらしい発言として数える（言葉の合意に使わない）。
  assert.equal(looksLikeBriefReply('B-03 範囲: ○（直しを入れて進める） / 先月の例は消してよい'), true);
});

test('AC-2: 「○（直しを入れて進める） / 文」の答えを貼ると合意でき、受領証に直しの項目と文が残る。「○ / 文」の答えは合意にならず、受領証を作らない', async t => {
  const { root, created, options } = await sampleIntake(t);
  const { dom } = await shownSheet(root, options);
  // 直した物をもう一度見る（○ / 文）: 合意にならない。
  await paste(root, answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい' }, how: { 'B-03': 'again' } }).text);
  let output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  assert.deepEqual(output.revise, [{ id: 'B-03', name: '範囲', answer: '○', note: '先月の例は消してよい' }]);
  assert.equal(existsSync(receiptPath(root, created)), false);
  await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意/);
  // この直しを入れて進める: 合意になる。
  const text = answerSheet(dom, { notes: { 'B-03': '先月の例は消してよい', 'A-02': '伸びた支社も見たい' }, how: { 'B-03': 'go', 'A-02': 'go' } }).text;
  const pasted = await paste(root, text);
  const receipt = await fromReply(root, options);
  assert.equal(receipt.decision, 'approved');
  assert.deepEqual(validateSchema(approvalSchema, receipt), []);
  const stored = JSON.parse(await readFile(receiptPath(root, created), 'utf8'));
  assert.deepEqual(stored.checks.filter(check => check.note), [{ id: 'B-03', answer: 'ok', note: '先月の例は消してよい' }, { id: 'A-02', answer: 'ok', note: '伸びた支社も見たい' }]);
  assert.ok(stored.route.quote.includes('B-03 範囲: ○（直しを入れて進める） / 先月の例は消してよい'), '人が貼った文（印つき）が受領証に残る');
  assert.equal(stored.route.entryId, pasted.entryId);
  assert.deepEqual(stored.amendments, [{ id: 'B-03', name: '範囲', note: '先月の例は消してよい' }, { id: 'A-02', name: '見るのは落ち込みだけ（急に伸びた支社には目印を付けない）', note: '伸びた支社も見たい' }]);
  assert.equal(stored.carried, undefined, '最初の頁への合意に、引き継いだ項目は無い');
  output = lastLog();
  assert.equal(output.agreed, true);
  assert.deepEqual(output.amendments, [{ id: 'B-03', name: '範囲', note: '先月の例は消してよい' }, { id: 'A-02', name: '見るのは落ち込みだけ（急に伸びた支社には目印を付けない）', note: '伸びた支社も見たい' }]);
  assert.match(output.next, /直しの文（amendments）を、書かれた事だけ整理した骨子に入れて記録し直す（JSON のファイルを直して intake brief outline --id /);
  assert.deepEqual((await manifestOf(root, created.id)).brief.confirmed.amendments, output.amendments);
});

// ---- 見せ直す時: 変わっていない項目は前の答えを引き継ぐ ----

test('AC-4: 見せ直した骨子の 1 枚で、中身が同じ項目は前の答えが先に選ばれて畳まれ、変わった項目と前に ○ でなかった項目だけが開く。受領証に引き継いだ ID が残る', async t => {
  const { root, created, options } = await sampleIntake(t);
  const first = await shownSheet(root, options);
  // 最初の頁には、先に選ばれた答えも「今回見てほしい所」も無い。
  // （「誰に確かめるか」の 4 行だけは、最初の頁でも、仮の割り当ての「依頼した人（あなた）」が先に選ばれている。）
  assert.deepEqual(first.dom.blocks.map(block => block.preset), first.dom.blocks.map(block => (block.name.startsWith('W-') ? '依頼した人（あなた）' : null)));
  assert.ok(!first.html.includes('今回見てほしい所') && !first.html.includes('<details'));
  // 人: 範囲は ×（直しつき）、仮定の 2 つ目は ？、気になった点の 1 つ目に補足。ほかは ○。
  const pasted = await paste(root, answerSheet(first.dom, { marks: { 'B-03': '×', 'A-02': '？' }, choices: { 'C-01': 1, 'C-02': 0 }, notes: { 'B-03': '対策の記録も入れたい', 'C-01': '月の途中も見ます' } }).text);
  const output = await fromReply(root, options);
  assert.equal(output.agreed, false);
  // 読んだ答えは、項目の中身の指紋と一緒に依頼の記録に残る。
  const record = (await manifestOf(root, created.id)).brief.replies.at(-1);
  assert.equal(record.entryId, pasted.entryId);
  assert.deepEqual(Object.keys(record.fingerprints), first.written.page.items.map(item => item.id));
  for (const value of Object.values(record.fingerprints)) assert.match(value, /^[a-f0-9]{64}$/);
  assert.equal(typeof record.text, 'string');
  // AI が範囲だけを直して見せ直す。
  await recordOutline(root, created.id, OUTLINE_SCOPE_FIXED);
  const second = await shownSheet(root, options, await justAfterLastHuman(root));
  assert.notEqual(second.written.page.version, first.written.page.version);
  const presets = Object.fromEntries(second.dom.blocks.map(block => [block.name.split(' ')[0], block.preset]));
  // 中身が同じで前に ○ の項目・選んだ答えは先に選ばれる。変わった範囲（B-03）と、前に ？ だった仮定（A-02）は選ばれない。
  assert.deepEqual(presets, { 'S-01': '○', 'B-02': '○', 'S-02': '○', 'B-03': null, 'B-01': '○', 'B-05': '○', 'B-06': '○', 'B-04': '○', 'A-01': '○', 'A-02': null, 'A-03': '○',
    'C-01': '月の途中の売上も見たい', 'C-02': '仮に 10% で作り始め、後で変えられるようにする',
    // 誰に確かめるかの 4 つも、前の答え（依頼した人）が先に選ばれる。
    'W-01': '依頼した人（あなた）', 'W-02': '依頼した人（あなた）', 'W-03': '依頼した人（あなた）', 'W-04': '依頼した人（あなた）' });
  assert.equal(second.dom.blocks.find(block => block.name.startsWith('C-01')).presetNote, '月の途中も見ます', '選ぶ項目の補足も引き継ぐ');
  assert.deepEqual(second.written.page.brief.carried.map(entry => entry.id), ['S-01', 'B-02', 'S-02', 'B-01', 'B-05', 'B-06', 'B-04', 'A-01', 'A-03', 'C-01', 'C-02', 'W-01', 'W-02', 'W-03', 'W-04']);
  // 頁: 先頭に「今回見てほしい所」（開いている項目の名前。項目の番号は出さない）、引き継いだ項目は畳む（開いて変えられる）。
  const lead = second.html.slice(second.html.indexOf('<div class="again">'), second.html.indexOf('</div>', second.html.indexOf('<div class="again">')));
  assert.ok(lead.includes('<b>今回見てほしい所</b>'));
  assert.ok(lead.includes('前に見てもらった時から変わっていない 15 項目は、前の答えを先に選んで畳んであります（開いて変えられます）。'));
  assert.ok(lead.includes('<li>今回やること・やらないこと</li>') && lead.includes('<li>AI が置いた仮定: 見るのは落ち込みだけ（急に伸びた支社には目印を付けない）</li>'));
  assert.equal((lead.match(/<li>/g) ?? []).length, 2);
  assert.equal(/[SBAC]-\d{2}/.test(lead), false);
  assert.ok(second.html.includes('<details class="same"><summary>前と同じ（前の答え: ○）'));
  assert.ok(second.html.includes('<summary>前と同じ（前の答え: 月の途中の売上も見たい）'));
  const scope = second.html.slice(second.html.indexOf('<h2>今回やること・やらないこと</h2>'), second.html.indexOf('<h2>AI の受け取りと、その根拠</h2>'));
  assert.ok(!scope.includes('<details'), '変わった項目は畳まない');
  // 答えの文には全部の項目が出る（畳んだ項目も）。開いている 2 つを答えれば合意の行が付く。
  const half = answerSheet(second.dom, { keep: true, skip: ['B-03', 'A-02'] });
  assert.equal(half.state, '未回答: B-03 範囲、A-02 見るのは落ち込みだけ（急に伸びた支社には目印を付けない）');
  const all = answerSheet(second.dom, { keep: true });
  assert.equal(all.text.split(SEP).length, second.written.page.items.length + 2);
  assert.ok(all.text.includes('C-01 「週に 1 回の確認」では、何を見たいですか: 月の途中の売上も見たい / 月の途中も見ます'));
  assert.ok(all.text.endsWith(`${SEP}${BRIEF_REPLY_AGREE}`));
  // 人が畳んだ項目を開いて変えた時は、その項目は引き継いだ物に数えない。
  await paste(root, answerSheet(second.dom, { keep: true, choices: { 'C-02': 1 } }).text);
  const receipt = await fromReply(root, options);
  assert.equal(receipt.decision, 'approved');
  assert.deepEqual(validateSchema(approvalSchema, receipt), []);
  assert.deepEqual(receipt.carried, ['S-01', 'B-02', 'S-02', 'B-01', 'B-05', 'B-06', 'B-04', 'A-01', 'A-03', 'C-01', 'W-01', 'W-02', 'W-03', 'W-04']);
  assert.deepEqual(lastLog().carried, receipt.carried);
  assert.deepEqual((await manifestOf(root, created.id)).brief.confirmed.carried, receipt.carried);
  // 前の版の受領証（引き継ぎと直しの欄が無い）は、今までどおり形に合う。
  const { carried, ...older } = receipt;
  assert.deepEqual(validateSchema(approvalSchema, older), []);
  assert.deepEqual(validateSchema(approvalSchema, { ...older, amendments: [{ id: 'B-03', name: '範囲', note: '直し' }] }), []);
  assert.notDeepEqual(validateSchema(approvalSchema, { ...older, carried: ['x'] }), []);
});

test('AC-4: 記録に無い答え・会話の記録と照らせない答え・書き換えた記録は引き継がない（全部の項目が開いたまま）', async t => {
  const { root, created, options } = await sampleIntake(t);
  const first = await shownSheet(root, options);
  // 記録に無い答え（人が貼ったが、道具が読んでいない）: 引き継がない。
  await paste(root, answerSheet(first.dom, { marks: { 'B-03': '×' }, notes: { 'B-03': '対策の記録も入れたい' } }).text);
  const original = await manifestOf(root, created.id);
  await recordOutline(root, created.id, OUTLINE_SCOPE_FIXED);
  const unread = await shownSheet(root, options, await justAfterLastHuman(root));
  assert.deepEqual(unread.dom.blocks.map(block => block.preset), unread.dom.blocks.map(block => (block.name.startsWith('W-') ? '依頼した人（あなた）' : null)));
  assert.deepEqual(unread.written.page.brief.carried, []);
  // 道具が読んだ後は引き継ぐ（比べる基準）。
  await writeManifest(root, created.id, original);
  await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  assert.equal((await fromReply(root, options)).agreed, false);
  await recordOutline(root, created.id, OUTLINE_SCOPE_FIXED);
  const read = await shownSheet(root, options, await justAfterLastHuman(root));
  // 引き継ぐのは、前に ○ の 10 項目・選んだ答えの 2 項目と、誰に確かめるかの 4 項目。
  assert.equal(read.written.page.brief.carried.length, 16);
  // 記録の文を書き換えた（× を ○ にした・人が言っていない答えにした）: 会話の記録の発言と合わないので、引き継がない。
  const recorded = await manifestOf(root, created.id);
  const forged = structuredClone(recorded);
  forged.brief.replies.at(-1).text = forged.brief.replies.at(-1).text.replace('B-03 範囲: × / 対策の記録も入れたい', 'B-03 範囲: ○');
  forged.brief.replies.at(-1).fingerprints['B-03'] = read.written.page.brief.itemFingerprints['B-03'];
  await writeManifest(root, created.id, forged);
  const fromForged = await shownSheet(root, options, await justAfterLastHuman(root));
  assert.deepEqual(fromForged.written.page.brief.carried, []);
  assert.ok(!fromForged.html.includes('今回見てほしい所'));
  // 記録の発言の ID を、会話の記録に無い物にした: 引き継がない。
  const lost = structuredClone(recorded);
  lost.brief.replies.at(-1).entryId = 'no-such-entry';
  await writeManifest(root, created.id, lost);
  assert.deepEqual((await shownSheet(root, options, await justAfterLastHuman(root))).written.page.brief.carried, []);
  // 指紋の無い記録（前の版の道具が残した記録）: 引き継がない。
  const old = structuredClone(recorded);
  delete old.brief.replies.at(-1).fingerprints; delete old.brief.replies.at(-1).text;
  await writeManifest(root, created.id, old);
  assert.deepEqual((await shownSheet(root, options, await justAfterLastHuman(root))).written.page.brief.carried, []);
  // 指紋だけを今の中身に書き換えても、答えは人の発言から読むので、× だった項目は先に選ばれない。
  const swapped = structuredClone(recorded);
  swapped.brief.replies.at(-1).fingerprints['B-03'] = read.written.page.brief.itemFingerprints['B-03'];
  await writeManifest(root, created.id, swapped);
  const fromSwapped = await shownSheet(root, options, await justAfterLastHuman(root));
  assert.equal(fromSwapped.dom.blocks.find(block => block.name === 'B-03 範囲').preset, null);
});

// ---- 直しのある合意の後の展開 ----

const SET = 'docs/product/requirements';
// 範囲の ○ に一言を足して「この直しを入れて進める」で合意した依頼。
async function amendedAgreement(t, notes = { 'B-03': '対策の記録も入れたい' }) {
  const made = await sampleIntake(t);
  const { dom } = await shownSheet(made.root, made.options);
  await paste(made.root, answerSheet(dom, { notes, how: Object.fromEntries(Object.keys(notes).map(id => [id, 'go'])) }).text);
  const receipt = await fromReply(made.root, made.options);
  assert.equal(receipt.decision, 'approved');
  return { ...made, receipt };
}
const issueRows = async root => (await readFile(join(root, SET, '30-未決.md'), 'utf8')).split('\n').filter(line => line.includes(BRIEF_AMEND_MARK));
const HEADLINE_CHANGED = `${SAMPLE_OUTLINE.headline}対策の記録は付けられます。`;

test('AC-3: 直しのある合意の後の展開は、合意した骨子と直した骨子の違いを欄ごとに全部、依頼した人が答える承認を止める未決にする。AI が頼まれずに変えた所も 1 件として出る', async t => {
  const { root, created, receipt } = await amendedAgreement(t);
  // 合意した骨子の写しが依頼の記録に残る。
  assert.deepEqual((await manifestOf(root, created.id)).brief.agreed, { version: receipt.briefVersion, outline: (await manifestOf(root, created.id)).brief.outline });
  // AI が直す: 範囲（頼まれた所）と、使われ方の「何を決める」（頼まれていない所）。
  await recordOutline(root, created.id, { ...OUTLINE_SCOPE_FIXED, flow: { ...SAMPLE_OUTLINE.flow, decides: 'どの支社長に理由を聞くか\n対策を記録する' } });
  const state = await readBriefAgreement(root, await manifestOf(root, created.id));
  assert.equal(state.state, 'valid');
  assert.equal(state.amended, true);
  assert.equal(state.agreedVersion, receipt.briefVersion);
  const manifest = await expandIntake(root, { id: created.id });
  const output = lastLog();
  assert.deepEqual(output.briefAmendments.map(entry => entry.field), ['flow.decides', 'scope.in', 'scope.out']);
  assert.deepEqual(output.briefAmendments.map(entry => entry.asked), [false, true, true], '頼まれた所（範囲）と、頼まれずに変えた所（何を決める）を分けて知らせる');
  assert.deepEqual(manifest.brief.amended.diffs.map(entry => [entry.field, entry.before, entry.after]), [
    ['flow.decides', 'どの支社長に理由を聞くか・訪問の強化・販促などの対策', 'どの支社長に理由を聞くか・対策を記録する'],
    ['scope.in', '支社ごとの、前の年の同じ月との比較の一覧、落ち込んだ支社の目印', '支社ごとの、前の年の同じ月との比較の一覧、落ち込んだ支社の目印、対策の記録'],
    ['scope.out', '支社長への連絡、対策の記録、原因の分析', '支社長への連絡、原因の分析']]);
  assert.equal(manifest.brief.amended.agreedVersion, receipt.briefVersion);
  assert.equal(manifest.brief.expandedVersion, state.version);
  // 未決の一覧: 違い 1 つにつき 1 件。文に前と後、候補は 3 つ、依頼した人が答え、承認を止める。
  const rows = await issueRows(root);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const cells = row.split('|').map(text => text.trim());
    assert.ok(cells[1].endsWith('（骨子の直し）'), cells[1]);
    assert.match(cells[3], /^止める（/);
    assert.equal(cells[5], '依頼した人');
    assert.equal(cells[8], 'A: 後のとおり。B: 前のまま。C: 書き直す（どう直すかを下に書く）');
    assert.equal(cells[13], '未決');
  }
  assert.ok(rows[0].includes('| 『使われ方（何を決める）』で、あなたの直しに無い所を AI が変えました。これでよいですか（骨子の直し） |') && rows[0].includes('【前】どの支社長に理由を聞くか・訪問の強化・販促などの対策【後】どの支社長に理由を聞くか・対策を記録する【足した物】'), rows[0]);
  assert.ok(rows[1].includes('| 『今回やること』に、あなたの直し『対策の記録も入れたい』を入れました。これでよいですか（骨子の直し） |') && rows[1].includes('【前】支社ごとの、前の年の同じ月との比較の一覧、落ち込んだ支社の目印【後】支社ごとの、前の年の同じ月との比較の一覧、落ち込んだ支社の目印、対策の記録【足した物】対策の記録【消した物】（なし） |'), rows[1]);
  // 道具が立てた重い未決として数える（AI が止めを増やした物ではない）。
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  const raised = model.issues.filter(issue => String(issue.title).endsWith(BRIEF_AMEND_MARK));
  assert.equal(raised.length, 3);
  for (const issue of raised) assert.equal(isToolRaisedHeavyIssue(model, issue), true);
  assert.deepEqual(manifest.brief.amended.issues, raised.map(issue => issue.id));
  // 展開の後に整理した骨子をまた変えると、合意は古くなる。
  await recordOutline(root, created.id, { ...OUTLINE_SCOPE_FIXED, headline: HEADLINE_CHANGED });
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'stale');
});

test('AC-3: 一言に当たる違いが無い時（直しの入れ忘れ・空白だけの書き換え）と、違いが 4 つを超える時は、展開を断り、要件の文書を作らない', async t => {
  const { root, created } = await amendedAgreement(t);
  const noDocuments = () => assert.equal(existsSync(join(root, SET, '30-未決.md')), false, '要件の文書は作らない');
  // 整理した骨子を直していない。
  await assert.rejects(expandIntake(root, { id: created.id }), /直しの入れ忘れ: 範囲（人の直し「対策の記録も入れたい」）に当たる違いが、整理した骨子にありません[\s\S]*要件の文書は作っていません/);
  noDocuments();
  // 頼まれた範囲を直さず、ほかの所だけを変えた。
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, headline: HEADLINE_CHANGED });
  await assert.rejects(expandIntake(root, { id: created.id }), /直しの入れ忘れ: 範囲/);
  noDocuments();
  // 空白だけの書き換えは、違いに数えない。
  await recordOutline(root, created.id, { ...SAMPLE_OUTLINE, scope: { in: SAMPLE_OUTLINE.scope.in.map(text => text.replaceAll('、', '、 ')), out: SAMPLE_OUTLINE.scope.out.map(text => ` ${text}　`) } });
  await assert.rejects(expandIntake(root, { id: created.id }), /直しの入れ忘れ: 範囲/);
  noDocuments();
  // 違いが 5 つ（範囲の 2 つ・ひとこと・使われ方の 2 つ）: 一言の直しの範囲を超えているので、見せ直す。
  await recordOutline(root, created.id, { ...OUTLINE_SCOPE_FIXED, headline: HEADLINE_CHANGED, flow: { ...SAMPLE_OUTLINE.flow, who: '営業責任者 1 人', decides: '対策を記録する' } });
  await assert.rejects(expandIntake(root, { id: created.id }), /合意した骨子との違いが 5 つあります（4 つまで）[\s\S]*approval page --session [^\s]+ --gate brief --write/);
  noDocuments();
  // 気になった点（人が選んだ問い）を変えた時も、見せ直す。
  await recordOutline(root, created.id, { ...OUTLINE_SCOPE_FIXED, concerns: [{ ...SAMPLE_OUTLINE.concerns[0], question: '週に 1 回、何を見ますか。' }, SAMPLE_OUTLINE.concerns[1]] });
  await assert.rejects(expandIntake(root, { id: created.id }), /気になった点（人が選んで答えた問い）が、合意した骨子と違います/);
  noDocuments();
  // 誰に確かめるか（名前と仮の割り当て）を変えた時も、見せ直す（断りの文に、誰に確かめるかと出す）。
  await recordOutline(root, created.id, { ...OUTLINE_SCOPE_FIXED, askTo: { people: ['情報システムの田中さん'], assign: { data: '情報システムの田中さん' } } });
  await assert.rejects(expandIntake(root, { id: created.id }), /誰に確かめるか（出た名前と、仮の割り当て）が、合意した骨子と違います[\s\S]*approval page --session [^\s]+ --gate brief --write/);
  noDocuments();
  // 4 つちょうどは通る。
  await recordOutline(root, created.id, { ...OUTLINE_SCOPE_FIXED, headline: HEADLINE_CHANGED, flow: { ...SAMPLE_OUTLINE.flow, decides: '対策を記録する' } });
  const manifest = await expandIntake(root, { id: created.id });
  assert.equal(manifest.brief.amended.diffs.length, 4);
  assert.equal((await issueRows(root)).length, 4);
});

test('AC-3・AC-14: 直しの無い合意では、合意の後に整理した骨子が変わっていれば、今までどおり展開を断る。直しのある合意でも、台帳の行（人の言葉）を変えたら断る', async t => {
  // 直しの無い合意。
  const plain = await sampleIntake(t);
  const { dom } = await shownSheet(plain.root, plain.options);
  await paste(plain.root, answerSheet(dom).text);
  const receipt = await fromReply(plain.root, plain.options);
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.amendments, undefined);
  assert.equal((await manifestOf(plain.root, plain.created.id)).brief.agreed, undefined, '直しの無い合意では、写しを足さない');
  await recordOutline(plain.root, plain.created.id, OUTLINE_SCOPE_FIXED);
  assert.equal((await readBriefAgreement(plain.root, await manifestOf(plain.root, plain.created.id))).state, 'stale');
  await assert.rejects(expandIntake(plain.root, { id: plain.created.id }), /骨子の合意の後に骨子の台帳が変わっています（合意が古い）/);
  // 元の整理に戻せば、今までどおり展開できる（違いの未決は立たない）。
  await recordOutline(plain.root, plain.created.id, SAMPLE_OUTLINE);
  const expanded = await expandIntake(plain.root, { id: plain.created.id });
  assert.equal(expanded.brief.amended, undefined);
  assert.deepEqual(await issueRows(plain.root), []);
});

test('AC-3: 直しのある合意でも、台帳の行（人の言葉）を変えた時と、写しを書き換えた時は、合意が古いとして展開を断る', async t => {
  const { root, created } = await amendedAgreement(t);
  await recordOutline(root, created.id, OUTLINE_SCOPE_FIXED);
  const good = await manifestOf(root, created.id);
  assert.equal((await readBriefAgreement(root, good)).state, 'valid');
  // 写しを、直した後の骨子に書き換えた（違いを 0 に見せる）: 合意した版と合わないので、古い。
  const forged = structuredClone(good);
  forged.brief.agreed.outline = forged.brief.outline;
  assert.equal((await readBriefAgreement(root, forged)).state, 'stale');
  // 受領証に直しが無いのに、写しだけがある: 古い。
  const noCopy = structuredClone(good);
  delete noCopy.brief.agreed;
  assert.equal((await readBriefAgreement(root, noCopy)).state, 'stale');
  // 台帳の行を変えた。
  await appendHumanTurn(root, { quote: '会議の 3 日前には分かっていてほしいです。' });
  await setIntakeBrief(root, { id: created.id, item: 'B-05', via: 'chat', quote: '会議の 3 日前には分かっていてほしいです。' });
  assert.equal((await readBriefAgreement(root, await manifestOf(root, created.id))).state, 'stale');
  await assert.rejects(expandIntake(root, { id: created.id }), /骨子の合意の後に骨子の台帳が変わっています（合意が古い）/);
});

// ---- どの直しで、どの欄を変えたか（整理した骨子の任意の欄 amended） ----

const SKETCH_FIXED = { ...SAMPLE_OUTLINE.sketch, columns: ['支社', '今月', '前の年の同じ月', '前の年との比', '2 年前との比'], rows: SAMPLE_OUTLINE.sketch.rows.map(row => [...row.slice(0, 4), '—']) };
const SCOPE_IN_FIXED = { in: [...SAMPLE_OUTLINE.scope.in, '2 年前の同じ月との比較'], out: SAMPLE_OUTLINE.scope.out };

test('直しの入れ先（amended）: AI が「どの直しで、どの欄を変えたか」を書くと、その欄の違いは人の直しを入れた物として出る。書かれていない違いは「直しに無い所を、AI が変えました」のまま。版と違いの計算には入らない', async t => {
  // 形: 項目は確かめる項目の ID、欄は整理した骨子の欄の名前。知らない物は断る。
  assert.deepEqual(normalizeOutline({ ...SAMPLE_OUTLINE, amended: [{ item: 'S-02', fields: ['sketch', 'scope.in'] }] }).outline.amended, [{ item: 'S-02', fields: ['sketch', 'scope.in'] }]);
  assert.match(normalizeOutline({ ...SAMPLE_OUTLINE, amended: [{ item: 'C-01', fields: ['sketch'] }] }).problems.join('／'), /amended\[0\]\.item/);
  assert.match(normalizeOutline({ ...SAMPLE_OUTLINE, amended: [{ item: 'S-02', fields: ['concerns'] }] }).problems.join('／'), /amended\[0\]\.fields/);
  // 人: あら絵の ○ に一言を足して進める。直す所は、絵と範囲の両方。
  const withField = await amendedAgreement(t, { 'S-02': '2 年前とも比べたい' });
  await recordOutline(withField.root, withField.created.id, { ...SAMPLE_OUTLINE, sketch: SKETCH_FIXED, scope: SCOPE_IN_FIXED, flow: { ...SAMPLE_OUTLINE.flow, decides: '対策を決める' } });
  const plainVersion = briefVersion(await manifestOf(withField.root, withField.created.id));
  await recordOutline(withField.root, withField.created.id, { ...SAMPLE_OUTLINE, sketch: SKETCH_FIXED, scope: SCOPE_IN_FIXED, flow: { ...SAMPLE_OUTLINE.flow, decides: '対策を決める' }, amended: [{ item: 'S-02', fields: ['sketch', 'scope.in', 'headline'] }] });
  assert.equal(briefVersion(await manifestOf(withField.root, withField.created.id)), plainVersion, '直しの入れ先の欄は版に入らない');
  const manifest = await expandIntake(withField.root, { id: withField.created.id });
  // 書いた欄のうち実際に違いがある物（絵・やること）だけが、人の直しに結ばれる。違いの無い欄（ひとこと）は違いにならない。何を決める は頼まれずに変えた所。
  assert.deepEqual(manifest.brief.amended.diffs.map(entry => [entry.field, entry.asked]), [['flow.decides', []], ['sketch', ['S-02']], ['scope.in', ['S-02']]]);
  const rows = await issueRows(withField.root);
  assert.ok(rows[0].includes('で、あなたの直しに無い所を AI が変えました。これでよいですか（骨子の直し） |'));
  assert.ok(rows[1].includes('| 『画面のあら絵』に、あなたの直し『2 年前とも比べたい』を入れました。これでよいですか（骨子の直し） |'));
  assert.ok(rows[2].includes('| 『今回やること』に、あなたの直し『2 年前とも比べたい』を入れました。これでよいですか（骨子の直し） |'));
});

test('直しの入れ先（amended）: 書いていない時は、項目ごとの決まった欄で結ぶ。書いた欄のどれにも違いが無く、決まった欄にも違いが無い直しは、入れ忘れとして断る', async t => {
  // 書いていない: 範囲の違いは、あら絵の直しに結ばれない（頼まれずに変えた所として出る）。
  const plain = await amendedAgreement(t, { 'S-02': '2 年前とも比べたい' });
  await recordOutline(plain.root, plain.created.id, { ...SAMPLE_OUTLINE, sketch: SKETCH_FIXED, scope: SCOPE_IN_FIXED });
  const manifest = await expandIntake(plain.root, { id: plain.created.id });
  assert.deepEqual(manifest.brief.amended.diffs.map(entry => [entry.field, entry.asked]), [['sketch', ['S-02']], ['scope.in', []]]);
  // 書いた欄（ひとこと）に違いが無く、あら絵にも違いが無い: 入れ忘れ。
  const missed = await amendedAgreement(t, { 'S-02': '2 年前とも比べたい' });
  await recordOutline(missed.root, missed.created.id, { ...SAMPLE_OUTLINE, flow: { ...SAMPLE_OUTLINE.flow, decides: '対策を決める' }, amended: [{ item: 'S-02', fields: ['headline'] }] });
  await assert.rejects(expandIntake(missed.root, { id: missed.created.id }), /直しの入れ忘れ: あら絵（人の直し「2 年前とも比べたい」）/);
  // 書いた欄に違いがあれば、決まった欄（あら絵）に違いが無くても通る（直す所が範囲だけだった時）。
  await recordOutline(missed.root, missed.created.id, { ...SAMPLE_OUTLINE, scope: SCOPE_IN_FIXED, amended: [{ item: 'S-02', fields: ['scope.in'] }] });
  assert.deepEqual((await expandIntake(missed.root, { id: missed.created.id })).brief.amended.diffs.map(entry => [entry.field, entry.asked]), [['scope.in', ['S-02']]]);
});

test('骨子の直しの未決に「後のとおり」でない決まった答えが付いたのに、展開が入れた「後」の文が文書に残っている時は、どの文をどこで直すかを返す（承認を止める）', () => {
  const amended = { diffs: [
    { field: 'scope.in', label: '今回やること', before: '一覧、目印', after: '一覧、目印、対策の記録', added: ['対策の記録'] },
    { field: 'headline', label: 'ひとことで言うと', before: '前の文', after: '後の文です。', added: ['後の文です。'] },
    { field: 'scope.out', label: '今回やらないこと', before: '連絡、対策の記録', after: '連絡', added: [] }], issues: ['ISS-01', 'ISS-02', 'ISS-03'] };
  const documents = [{ path: 'docs/product/requirements/00-目的と範囲.md', text: '- 今回やること: 一覧、目印、対策 の記録\n後の文です。\n' }, { path: 'docs/product/requirements/10-x.md', text: '説明: 後の文 です。' }];
  // まだ答えが無い・「後のとおり」: 何も返さない（答えが無い間は、未決が承認を止めている）。
  assert.deepEqual(briefAmendLeftovers({ amended, answers: [], documents }), []);
  assert.deepEqual(briefAmendLeftovers({ amended, answers: [{ id: 'ISS-01', answer: 'A: 後のとおり' }, { id: 'ISS-02', answer: '後のとおり' }], documents }), []);
  // 「前のまま」「書き直す」: 残っている「後」の文を、文書ごとに返す（空白の違いは見ない）。
  const left = briefAmendLeftovers({ amended, answers: [{ id: 'ISS-01', answer: 'B: 前のまま' }, { id: 'ISS-02', answer: '書き直す（補足: 短くして）' }, { id: 'ISS-03', answer: '前のまま' }], documents });
  assert.deepEqual(left.map(entry => [entry.issue, entry.label, entry.answer, entry.text, entry.paths]), [
    ['ISS-01', '今回やること', 'B: 前のまま', '対策の記録', ['docs/product/requirements/00-目的と範囲.md']],
    ['ISS-02', 'ひとことで言うと', '書き直す（補足: 短くして）', '後の文です。', ['docs/product/requirements/00-目的と範囲.md', 'docs/product/requirements/10-x.md']]]);
  // 文書を直した後は返さない。
  assert.deepEqual(briefAmendLeftovers({ amended, answers: [{ id: 'ISS-01', answer: '前のまま' }], documents: [{ path: 'a.md', text: '- 今回やること: 一覧、目印' }] }), []);
});

test('骨子の直しの未決に「前のまま」と答えた時は、直しで消された文が文書に戻っているかも見る。「書き直す」の時は、残っている後の文だけを見る', () => {
  const amended = { diffs: [
    { field: 'scope.out', label: '今回やらないこと', before: '連絡、対策の記録', after: '連絡', added: [], removed: ['対策の記録'] },
    { field: 'scope.in', label: '今回やること', before: '一覧', after: '一覧、対策の記録', added: ['対策の記録'], removed: [] }], issues: ['ISS-01', 'ISS-02'] };
  const kept = [{ path: 'docs/product/requirements/00-目的と範囲.md', text: '| 一覧 | 作る |\n| 対策の記録 | 作る |\n| 連絡 | 作らない |\n' }];
  // 前のまま: やることに足した文が残り、やらないことから消した文は（同じ字が やること の行にあるので）残っているように見える。足した文の方で止まる。
  assert.deepEqual(briefAmendLeftovers({ amended, answers: [{ id: 'ISS-01', answer: '前のまま' }, { id: 'ISS-02', answer: '前のまま' }], documents: kept }).map(entry => [entry.issue, entry.kind, entry.text]),
    [['ISS-02', 'left', '対策の記録']]);
  // 消された文がどの文書にも無い: 戻っていないとして返す。
  const dropped = [{ path: 'docs/product/requirements/00-目的と範囲.md', text: '| 一覧 | 作る |\n| 連絡 | 作らない |\n' }];
  assert.deepEqual(briefAmendLeftovers({ amended, answers: [{ id: 'ISS-01', answer: 'B: 前のまま' }], documents: dropped }),
    [{ issue: 'ISS-01', label: '今回やらないこと', answer: 'B: 前のまま', kind: 'missing', text: '対策の記録', paths: [] }]);
  // 書き直す: 消された文は見ない。後のとおり: 何も見ない。
  assert.deepEqual(briefAmendLeftovers({ amended, answers: [{ id: 'ISS-01', answer: '書き直す' }], documents: dropped }), []);
  assert.deepEqual(briefAmendLeftovers({ amended, answers: [{ id: 'ISS-01', answer: '後のとおり' }], documents: dropped }), []);
  // 戻した後は返さない。
  assert.deepEqual(briefAmendLeftovers({ amended, answers: [{ id: 'ISS-01', answer: '前のまま' }], documents: [{ path: 'a.md', text: '| 対策 の記録 | 作らない |' }] }), []);
});

test('直しのある合意の後に AI が足した登録・変更（writes）では、登録や変更をするかの問いを閉じない。閉じる時は、人が合意した骨子の写しの writes の文で閉じる', async t => {
  // 合意した骨子に writes が無い: AI が直しで足しても、問いは閉じない（足した事は、骨子の直しの未決として人に見せる）。
  {
    const { root, created } = await amendedAgreement(t);
    await recordOutline(root, created.id, { ...OUTLINE_SCOPE_FIXED, writes: ['対策の記録を登録する'] });
    const manifest = await expandIntake(root, { id: created.id });
    const question = manifest.questions.find(item => item.id === 'Q-21') ?? assert.fail('Q-21 がある');
    assert.notEqual(question.status, 'answered', JSON.stringify(question));
    assert.equal(lastLog().closedQuestions.includes('Q-21'), false);
    assert.ok(manifest.brief.amended.diffs.some(entry => entry.field === 'writes'), '足した writes は、違いとして未決になる');
  }
  // 合意した骨子に writes がある: AI が直しで 1 つ足しても、問いの答えは、合意した時の文のまま。
  {
    const made = await sampleIntake(t);
    await recordOutline(made.root, made.created.id, { ...SAMPLE_OUTLINE, writes: ['対策の記録を登録する'] });
    const { dom } = await shownSheet(made.root, made.options);
    await paste(made.root, answerSheet(dom, { notes: { 'B-03': '対策の記録も入れたい' }, how: { 'B-03': 'go' } }).text);
    assert.equal((await fromReply(made.root, made.options)).decision, 'approved');
    await recordOutline(made.root, made.created.id, { ...OUTLINE_SCOPE_FIXED, writes: ['対策の記録を登録する', '対策の記録を取り消す'] });
    const manifest = await expandIntake(made.root, { id: made.created.id });
    const question = manifest.questions.find(item => item.id === 'Q-21');
    assert.deepEqual([question.status, question.answer], ['answered', '登録・変更する: 対策の記録を登録する']);
    assert.ok(manifest.brief.amended.diffs.some(entry => entry.field === 'writes'));
  }
});
