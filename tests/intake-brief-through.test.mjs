// 骨子の 1 枚の答えから、展開・回答の画面・書き出しの取り込み・承認の守りまでを、道具の本物の道で通す試験。
// 一時の案件で行う。会話の記録は合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { createApproval } from '../tools/lib/approval.mjs';
import { writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { BRIEF_GATE } from '../tools/lib/intake-brief.mjs';
import { briefAmendProblems } from '../tools/lib/intake-issues.mjs';
import { approveIntake, expandIntake, setIntakeBrief } from '../tools/lib/intake.mjs';
import { ANSWER_EXPORT_FORMAT, importAnswerExport } from '../tools/lib/requirements-import.mjs';
import { VIEW_RECORD_NAME, checkRequirementSet, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { appendHumanTurn, BRIEF_SHOWN_AT, createBriefIntake, fillRequirementTemplate, humanApprovalOptions } from './helpers/intake-human.mjs';
import { answerSheet, recordOutline, sheetDom } from './helpers/intake-brief-sample.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const temporaryBase = await realpath(tmpdir());
const SET = 'docs/product/requirements';
const REQUEST = Object.freeze({ title: '売上の訂正を申請して承認するアプリ', summary: '営業担当が売上の訂正を申請し、経理が承認するアプリを作って', workload: ['rich-app'], tier: '2' });
const WORDS = Object.freeze([
  { item: 'B-01', quote: '売上の訂正を、今はメールと Excel でやり取りしていて、月末の締めに間に合わない訂正が毎月 10 件ほど出ます。申請から承認までを 1 か所で済ませたいです。' },
  { item: 'B-02', quote: '申請するのは営業担当の 20 人ほどで、気づいた時にその都度出します。承認するのは経理課長です。' },
  { item: 'B-03', quote: '訂正の申請と承認、それと訂正の履歴が見られれば足ります。請求書の出し直しは今回は要りません。' },
  { item: 'B-04', quote: '売上は Databricks の sales.orders というテーブルにあります。管理は情報システムの田中さんです。' },
]);
const OUTLINE = Object.freeze({
  headline: '営業担当が売上の訂正を申請し、経理課長が承認する画面です。メールと Excel のやり取りをやめて、月末の締めまでに訂正を済ませます。請求書の出し直しはしません。',
  flow: { who: '営業担当 20 人ほど\n経理課長', when: '訂正に気づいた時\n月末の締めの前', sees: '自分の申請の一覧と状態\n承認待ちの申請', decides: '訂正を申請するか\n承認するか差し戻すか' },
  sketch: { caption: '承認待ちの訂正の申請', columns: ['受注番号', '訂正前', '訂正後', '状態'], rows: [['A-1023', '120,000', '102,000', '承認待ち']] },
  scope: { in: ['売上の訂正の申請', '経理課長の承認と差し戻し', '訂正の履歴の一覧'], out: ['請求書の出し直し'] },
  writes: ['訂正の申請を登録する', '申請を承認する・差し戻す'],
  items: { 'B-01': 'メールと Excel でやり取りしている売上の訂正を 1 か所で申請・承認できるようにして、月末の締めに間に合わない訂正を無くす', 'B-04': '売上の元は sales.orders というテーブル（Databricks）。管理は情報システムの田中さん' },
  open: [{ text: 'どうなっていれば、うまくいったと言えるか', item: 'B-05', ask: '依頼した人' }],
  // 名前は会話に出た 2 人。AI は割り当てを書かない（人が頁で選ぶ）。
  askTo: { people: ['情報システムの田中さん', '経理課長'] },
});
// 人の直し（あら絵に「取り下げた申請も見たい」）を入れた骨子。あら絵と、やることを変えた（直しの入れ先を書く）。
const SKETCH_FIX = '取り下げた申請も一覧で見たい';
const ADDED = '申請した人による取り下げ';
const OUTLINE_FIXED = Object.freeze({ ...OUTLINE, sketch: { ...OUTLINE.sketch, rows: [...OUTLINE.sketch.rows, ['A-1040', '58,000', '85,000', '取り下げ']] },
  scope: { in: [...OUTLINE.scope.in, ADDED], out: OUTLINE.scope.out }, amended: [{ item: 'S-02', fields: ['sketch', 'scope.in'] }] });
const PEOPLE = ['依頼した人', '経理課長', '情報システムの田中さん'];
const SUCCESS = '月末の締めに間に合わない訂正が無くなっている';

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-brief-through-'));
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-brief-through-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: REQUEST.title }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
// 道具が書いた回答の画面（人が開く物）と、その画面のデータ。
async function screenOf(root, person) {
  const record = JSON.parse(await readFile(join(root, SET, '表示', VIEW_RECORD_NAME), 'utf8'));
  const sheet = record.answerSheets.find(entry => entry.answerer === person);
  assert.ok(sheet, `${person} の回答の画面の記録`);
  const html = await readFile(join(root, SET, '表示', sheet.page), 'utf8');
  const found = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(found, `${person} の回答の画面に、答える口がある（準備中ではない）`);
  return { sheet, data: JSON.parse(found[1]) };
}
// 画面の書き出しと同じ形: 問いは、候補があれば pick が選んだ候補、無ければ書いて答える。AI が書いた行には ○。
async function answerOnScreen(root, person, pick, at) {
  const { sheet, data } = await screenOf(root, person);
  const questions = data.qs.map(question => {
    const choice = pick(question);
    return { id: question.id, n: question.n, heavy: question.heavy, choice: choice ?? 'free', text: choice ? '' : `${person}の答え（合成）`, who: '', firstChoice: choice ?? 'free', sawAi: false, changedAfterAi: false };
  });
  const payload = { format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: at, questions,
    marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: '○', note: '' })), figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })),
    figureNote: '', walks: [], walkNote: '', other: '', counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [] };
  const file = join(root, `export-${at.slice(11, 19).replaceAll(':', '')}.json`);
  await writeFile(file, JSON.stringify(payload), 'utf8');
  return importAnswerExport(root, { file, tier: 2 });
}
const amendChoice = label => question => (question.amend === true ? question.cands.find(choice => choice.text.startsWith(label))?.label ?? null : null);

// 骨子の頁の答え（あら絵に直しを書いて「この直しを入れて進める」・誰に確かめるか・成功の姿）から、展開と回答の画面まで。
async function throughScreens(t) {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  for (const { quote, ...row } of WORDS) { await appendHumanTurn(root, { quote }); await setIntakeBrief(root, { id: created.id, ...row, via: 'chat', quote }); }
  await recordOutline(root, created.id, OUTLINE);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  const written = await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  const dom = sheetDom(await readFile(join(root, written.path), 'utf8'));
  // 誰に確かめるか: 選択肢は 依頼した人・田中さん・経理課長・ほかの人・分からない の順。
  const reply = answerSheet(dom, { keep: true, notes: { 'S-02': SKETCH_FIX, 'B-05': SUCCESS }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } });
  assert.ok(reply.text.includes('W-01 細かい業務の決まり: 経理課長') && reply.text.includes('W-03 データの中身と、アプリを動かす場所: 情報システムの田中さん'), reply.text);
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote: reply.text });
  const receipt = await createApproval(root, { ...options, via: 'chat', from_reply: true });
  assert.deepEqual([receipt.decision, receipt.amendments.map(entry => entry.id), receipt.briefSheet.success.text], ['approved', ['S-02'], SUCCESS]);
  // AI が直しを骨子に入れて、展開する。
  await recordOutline(root, created.id, OUTLINE_FIXED);
  const manifest = await expandIntake(root, { id: created.id });
  // AI が雛形の残りを埋め（人に聞く未決は残す）、回答の画面を作る。
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  await writeRequirementViews(join(root, SET), { tier: 2 });
  return { root, created, manifest };
}

test('骨子の頁の答えから: 選ばれた 3 人の回答の画面ができ、選ばれた人の画面には、その人に割り当てた事の問いだけが出る。骨子の直しの未決は、依頼した人の画面に前と後つきで出る', async t => {
  const { root } = await throughScreens(t);
  for (const person of PEOPLE) assert.ok(existsSync(join(root, SET, '表示', `回答-${person}.html`)), `回答-${person}.html`);
  const texts = async person => (await screenOf(root, person)).data.qs.map(question => question.text);
  const tanaka = await texts('情報システムの田中さん');
  assert.equal(tanaka.length, 1, tanaka.join('／'));
  // 画面では、題の頭の「非機能の観点「配備先と実行の権限」: 」を見せない（問いの文だけ）。
  assert.match(tanaka[0], /どの環境で動かしますか/);
  const keiri = await texts('経理課長');
  assert.equal(keiri.length, 1, keiri.join('／'));
  assert.equal(keiri[0], '「訂正の申請を登録する」「申請を承認する・差し戻す」の決まりを教えてください。① 誰ができますか ② いつまで直せますか ③ 取り消す時はどうしますか（例: ① 担当した本人 ② 承認されるまで ③ 本人が取り下げ、記録は残す）');
  const own = await texts('依頼した人');
  // 骨子の直しの問いは、画面のデータの amend で見分ける（印「（骨子の直し）」は画面の文に出ない）。
  const shown = (await screenOf(root, '依頼した人')).data.qs.filter(question => question.amend === true);
  const amended = shown.map(question => question.text);
  assert.equal(amended.length, 2, own.join('／'));
  const scope = shown.find(question => question.text === `『今回やること』に、あなたの直し『${SKETCH_FIX}』を入れました。これでよいですか`);
  assert.ok(scope, amended.join('／'));
  assert.ok(scope.trouble.endsWith(`【前】${OUTLINE.scope.in.join('、')}【後】${OUTLINE_FIXED.scope.in.join('、')}【足した物】${ADDED}【消した物】（なし）`), scope.trouble);
  const sketch = shown.find(question => question.text === `『画面のあら絵』に、あなたの直し『${SKETCH_FIX}』を入れました。これでよいですか`);
  assert.ok(sketch && /【前】.+【後】.+取り下げ.*【足した物】/.test(sketch.trouble), amended.join('／'));
  // ほかの人に渡した事の問い・成功の姿の問いは、依頼した人の画面に出ない。
  assert.deepEqual(own.filter(text => /配備先と実行の権限|どの環境で動かしますか|細かい決まり|の決まりを教えてください|うまくいったと言えるか/.test(text)), []);
});

test('骨子の頁の答えから: 3 人がそれぞれの画面で答えた書き出しを取り込める。骨子の直しに「後のとおり」と答えた時は承認の守りを通り、「前のまま」と答えた時は、直した後の文が残っているので承認を断る', async t => {
  for (const [label, refused] of [['後のとおり', false], ['前のまま', true]]) {
    const { root, created } = await throughScreens(t);
    let second = 0;
    const guides = [];
    for (const person of PEOPLE) {
      const result = await answerOnScreen(root, person, amendChoice(label), `2026-12-08T00:00:0${second += 1}.000Z`);
      assert.equal(result.status, 'imported', `${label}: ${person}`);
      guides.push(...(result.reflect ?? []).filter(item => item.kind === 'brief-amend'));
    }
    const manifest = JSON.parse(await readFile(join(root, 'docs/product/intake', created.id, 'intake.json'), 'utf8'));
    const problems = await briefAmendProblems(root, manifest);
    if (!refused) { assert.deepEqual([problems, guides], [[], []], label); continue; }
    assert.deepEqual(problems.map(entry => [entry.label, entry.kind, entry.text]), [['今回やること', 'left', ADDED]], label);
    await assert.rejects(approveIntake(root, await humanApprovalOptions(root, { id: created.id, actor: 'owner', evidence: '合成の判断' })),
      new RegExp(`要件の文書が、その答えのとおりに直っていません[\\s\\S]*「今回やること」: 人の答え「[^」]*前のまま[^」]*」。残っている文「${ADDED}」`));
    // 取り込みの出力の reflect に、残っている文を消す案内が出る。そのとおりに、挙げられた文書からその文を消すと、承認の守りを通る。
    const guide = guides.find(item => item.text === ADDED);
    assert.ok(guide && guide.table, JSON.stringify(guides));
    // 文書の名前に読点が入る事があるので、案内の文書の一覧は、パスの始まりで分ける。
    for (const path of guide.table.split(/、(?=docs\/)/)) {
      const text = await readFile(join(root, path), 'utf8');
      assert.ok(text.includes(ADDED), `${path} に残っている文がある`);
      await writeFile(join(root, path), text.replaceAll(`、${ADDED}`, '').replaceAll(ADDED, ''));
    }
    assert.deepEqual(await briefAmendProblems(root, manifest), [], '案内のとおりに消した後');
    const after = await approveIntake(root, await humanApprovalOptions(root, { id: created.id, actor: 'owner', evidence: '合成の判断' })).then(() => '', error => error.message);
    assert.doesNotMatch(after, /その答えのとおりに直っていません/, '骨子の直しの守りでは断らない');
  }
});

// ---- 骨子の直しの問いは、消しても・書き換えても・依頼の記録から外しても、承認で必ず止まる ----
const ISSUES = join(SET, '30-未決.md');
const AMEND_ROW = /^\| [^|\n]*（骨子の直し） \|/;
const approving = async (root, created) => approveIntake(root, await humanApprovalOptions(root, { id: created.id, actor: 'owner', evidence: '合成の判断' })).then(() => '', error => error.message);
const manifestFile = (root, created) => join(root, 'docs/product/intake', created.id, 'intake.json');
const amendRows = async root => (await readFile(join(root, ISSUES), 'utf8')).split('\n').filter(line => AMEND_ROW.test(line));
const rewriteIssues = async (root, edit) => { const path = join(root, ISSUES); await writeFile(path, edit((await readFile(path, 'utf8')).split('\n')).join('\n')); await writeRequirementViews(join(root, SET), { tier: 2 }); };

test('骨子の直しの問いの行を未決の一覧から消すと、依頼の承認が断り、足し直す行をそのまま貼れる形で出す。貼り直すと、その断りは消え、答えの無い事で止まる', async t => {
  const { root, created } = await throughScreens(t);
  const rows = await amendRows(root);
  assert.equal(rows.length, 2);
  await rewriteIssues(root, lines => lines.filter(line => !AMEND_ROW.test(line)));
  assert.deepEqual(await amendRows(root), []);
  const refused = await approving(root, created);
  assert.match(refused, /骨子の直しの問いが、未決の一覧にありません/);
  // 断りの文の行は、展開が書いた行と 1 字も違わない（そのまま貼れる）。
  assert.deepEqual(refused.split('\n').filter(line => AMEND_ROW.test(line)), rows);
  await rewriteIssues(root, lines => { const at = lines.findLastIndex(line => /^\| [^|\n]* \| ISS-\d+ \|/.test(line)); return [...lines.slice(0, at + 1), ...refused.split('\n').filter(line => AMEND_ROW.test(line)), ...lines.slice(at + 1)]; });
  const after = await approving(root, created);
  assert.doesNotMatch(after, /未決の一覧にありません/);
  assert.match(after, /骨子の直しの問いに、依頼した人の回答の画面の決まった答えがありません/);
});

test('骨子の直しの問いの題か困ること（前と後の文）を書き換えると、依頼の承認が断り、展開が書いた行を出す', async t => {
  for (const edit of [line => line.replace('【後】', '【後】（書き換えた文）'), line => line.replace('これでよいですか', 'このまま進めます')]) {
    const { root, created } = await throughScreens(t);
    const rows = await amendRows(root);
    await rewriteIssues(root, lines => lines.map(line => (line === rows[0] ? edit(line) : line)));
    assert.notDeepEqual(await amendRows(root), rows);
    for (const person of PEOPLE) await answerOnScreen(root, person, amendChoice('後のとおり'), `2026-12-08T00:00:1${PEOPLE.indexOf(person)}.000Z`);
    const refused = await approving(root, created);
    assert.match(refused, /骨子の直しの問いの文が、展開が書いた物と違います/);
    assert.ok(refused.split('\n').includes(rows[0]), refused);
  }
});

test('依頼の記録から骨子の直しの記録（brief.amended）を消す・未決の ID を抜く形でも、合意した骨子と今の骨子の違いを数え直して、依頼の承認が断る', async t => {
  for (const strip of [brief => { delete brief.amended; }, brief => { brief.amended.issues = brief.amended.issues.slice(1); }, brief => { brief.amended.diffs = []; brief.amended.issues = []; }]) {
    const { root, created } = await throughScreens(t);
    const manifest = JSON.parse(await readFile(manifestFile(root, created), 'utf8'));
    assert.equal(manifest.brief.amended.issues.length, 2);
    strip(manifest.brief);
    await writeFile(manifestFile(root, created), JSON.stringify(manifest, null, 2));
    await rewriteIssues(root, lines => lines.filter(line => !AMEND_ROW.test(line)));
    assert.match(await approving(root, created), /骨子の直しの問いが、未決の一覧にありません/);
  }
});

test('依頼の記録から骨子の直しの記録を消しても、「前のまま」と答えた後に直した後の文が残っていれば、依頼の承認が断る', async t => {
  const { root, created } = await throughScreens(t);
  let second = 0;
  for (const person of PEOPLE) await answerOnScreen(root, person, amendChoice('前のまま'), `2026-12-08T00:00:2${second += 1}.000Z`);
  const manifest = JSON.parse(await readFile(manifestFile(root, created), 'utf8'));
  delete manifest.brief.amended;
  await writeFile(manifestFile(root, created), JSON.stringify(manifest, null, 2));
  assert.match(await approving(root, created), new RegExp(`要件の文書が、その答えのとおりに直っていません[\\s\\S]*残っている文「${ADDED}」`));
});

test('骨子の直しに 3 人が画面で答えた正直な形では、骨子の直しの問いの確かめで断らない', async t => {
  const { root, created } = await throughScreens(t);
  let second = 0;
  for (const person of PEOPLE) await answerOnScreen(root, person, amendChoice('後のとおり'), `2026-12-08T00:00:3${second += 1}.000Z`);
  assert.doesNotMatch(await approving(root, created), /骨子の直しの問い|骨子の未決の行/);
});

test('骨子の未決の行（依頼の記録の briefIssues の未決）を未決の一覧から消すと、依頼の承認が断る', async t => {
  const { root, created } = await throughScreens(t);
  const manifest = JSON.parse(await readFile(manifestFile(root, created), 'utf8'));
  const amended = new Set(manifest.brief.amended.issues);
  const gone = manifest.briefIssues.find(id => !amended.has(id));
  assert.ok(gone, JSON.stringify(manifest.briefIssues));
  await rewriteIssues(root, lines => lines.filter(line => !new RegExp(`^\\| [^|\\n]* \\| ${gone} \\|`).test(line)));
  let second = 0;
  for (const person of PEOPLE) { const screen = await screenOf(root, person).catch(() => null); if (screen) await answerOnScreen(root, person, amendChoice('後のとおり'), `2026-12-08T00:00:4${second += 1}.000Z`); }
  assert.match(await approving(root, created), new RegExp(`骨子の未決の行が、未決の一覧にありません[\\s\\S]*${gone}`));
});

test('前の版で展開が済んだ依頼（展開の印が無い記録）では、骨子の未決の行が未決の一覧に無くても、骨子の未決の行の確かめで断らない', async t => {
  const { root, created } = await throughScreens(t);
  const manifest = JSON.parse(await readFile(manifestFile(root, created), 'utf8'));
  const amended = new Set(manifest.brief.amended.issues);
  const gone = manifest.briefIssues.find(id => !amended.has(id));
  await rewriteIssues(root, lines => lines.filter(line => !new RegExp(`^\\| [^|\\n]* \\| ${gone} \\|`).test(line)));
  let second = 0;
  for (const person of PEOPLE) { const screen = await screenOf(root, person).catch(() => null); if (screen) await answerOnScreen(root, person, amendChoice('後のとおり'), `2026-12-08T00:00:5${second += 1}.000Z`); }
  assert.match(await approving(root, created), /骨子の未決の行が、未決の一覧にありません/, '印のある記録では断る');
  assert.equal(manifest.heavyProvenance, true);
  // 本物の前の版の形: 展開の印がどちらにも無く（依頼の記録・取り込みの記録の expandedBy）、骨子の合意の受領証に「誰に確かめるか」（askTo）が無い。
  delete manifest.heavyProvenance;
  await writeFile(manifestFile(root, created), JSON.stringify(manifest, null, 2));
  await dropRecordMark(root);
  const receiptPath = join(root, 'work/approvals', manifest.sessionId, 'brief.json');
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  assert.ok(Array.isArray(receipt.briefSheet.askTo), '材料の確かめ: 今の版の受領証には、誰に確かめるかがある');
  delete receipt.briefSheet.askTo;
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
  const old = await approving(root, created);
  assert.doesNotMatch(old, /骨子の未決の行|展開した組の印|expandedBy/);
});

const RECORD_FILE = 'docs/product/requirements/取り込みの記録.json';
async function dropRecordMark(root) {
  const record = JSON.parse(await readFile(join(root, RECORD_FILE), 'utf8'));
  assert.deepEqual(record.expandedBy?.length, 1, '材料の確かめ: 展開が、取り込みの記録に印を書いている');
  delete record.expandedBy;
  await writeFile(join(root, RECORD_FILE), JSON.stringify(record, null, 2));
}

// ---- 骨子の直しに「前のまま」と答えた後: 文書が直るまで、後の案内にも、まとまりの承認の判定にも出る ----
test('骨子の直しに「前のまま」と答えて取り込んだ後、文書を直す前: requirements reflect にも同じ案内が出て、まとまりの承認の判定と承認の 1 枚が「AI が直す事」として止める。直すと消える。承認が済んだ依頼では止めない', async t => {
  const { pendingReflect } = await import('../tools/lib/requirements-reflect.mjs');
  const { requirementApprovalStatus } = await import('../tools/lib/requirements-approval.mjs');
  const { root, created } = await throughScreens(t);
  const dir = join(root, SET);
  const manifestPath = join(root, 'docs/product/intake', created.id, 'intake.json');
  const unitPath = JSON.parse(await readFile(manifestPath, 'utf8')).artifacts.requirementPath;
  const STOP = /AI が直す事（人には聞き直しません）: 骨子の直し ISS-\d+「今回やること」に、人は「[^」]*前のまま[^」]*」と答えましたが、要件の文書がそのとおりに直っていません（残っている文「申請した人による取り下げ」/;
  const sheets = async () => {
    await writeRequirementViews(dir, { tier: 2 });
    const names = (await readdir(join(dir, '表示'))).filter(name => /^承認の1枚-.*\.md$/.test(name));
    return Promise.all(names.map(name => readFile(join(dir, '表示', name), 'utf8')));
  };
  const stops = async () => (await requirementApprovalStatus(root, unitPath)).reasons.filter(reason => STOP.test(reason)).length;
  assert.equal(await stops(), 0, '答える前は、この理由は出ない');
  let second = 0;
  // 取り込みのたびに、その時に残っている物が出る。最後の取り込みの出力を見る。
  let guides = [];
  for (const person of PEOPLE) guides = ((await answerOnScreen(root, person, amendChoice('前のまま'), `2026-12-08T00:00:0${second += 1}.000Z`)).reflect ?? []).filter(item => item.kind === 'brief-amend');
  assert.equal(guides.length, 1, JSON.stringify(guides));
  // 会話が切れた後でも、同じ案内が出る。
  assert.deepEqual((await pendingReflect(root, { tier: 2 })).filter(item => item.kind === 'brief-amend'), guides, 'requirements reflect にも、取り込みの出力と同じ案内');
  const status = await requirementApprovalStatus(root, unitPath);
  assert.equal(await stops(), 1, status.reasons.join('／'));
  assert.equal(status.canApprove, false);
  for (const text of await sheets()) assert.ok(text.includes('まだ承認できません。') && text.split('\n').some(line => STOP.test(line)), '承認の 1 枚にも同じ理由');
  assert.deepEqual((await checkRequirementSet(dir, { tier: 2 })).errors.filter(entry => entry.code === 'views-differ'), [], '表示は、点検が作り直す物と同じ');
  // 承認が済んだ依頼では、止めない（依頼の記録の状態だけを替えて確かめる）。
  const saved = await readFile(manifestPath, 'utf8');
  await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(saved), status: 'accepted' }, null, 2));
  assert.equal(await stops(), 0, '承認が済んだ依頼');
  await writeFile(manifestPath, saved);
  // 案内のとおりに、残っている文を消すと、理由が消える。
  for (const path of guides[0].paths) { const text = await readFile(join(root, path), 'utf8'); await writeFile(join(root, path), text.replaceAll(`、${ADDED}`, '').replaceAll(ADDED, '')); }
  assert.equal(await stops(), 0, '直した後');
  for (const text of await sheets()) assert.ok(!text.split('\n').some(line => STOP.test(line)), '承認の 1 枚からも消える');
  assert.deepEqual((await pendingReflect(root, { tier: 2 })).filter(item => item.kind === 'brief-amend'), [], '案内も消える');
});
