// 展開が立てる未決（依頼の問い・重い観点・骨子の直し）の、回答の画面に出る言葉。開発を知らない人が読んで答えられる文にし、
// 骨子の 1 枚で決まった事（成功の姿）をもう一度聞かない。前の題のままの行も、今までどおり数える。
// 一時の案件で行う。会話の記録・答えは合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { createApproval } from '../tools/lib/approval.mjs';
import { writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { BRIEF_GATE } from '../tools/lib/intake-brief.mjs';
import { outlineDifferences } from '../tools/lib/intake-brief-outline.mjs';
import { briefAmendProblems, screenAnsweredQuestions } from '../tools/lib/intake-issues.mjs';
import { expandIntake, setIntakeBrief } from '../tools/lib/intake.mjs';
import { ANSWER_EXPORT_FORMAT, importAnswerExport } from '../tools/lib/requirements-import.mjs';
import { VIEW_RECORD_NAME, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { appendHumanTurn, BRIEF_SHOWN_AT, createBriefIntake, fillRequirementTemplate, readIntakeManifest } from './helpers/intake-human.mjs';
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
});
const SUCCESS = '月末の締めに間に合わない訂正が無くなっている';
const SKETCH_FIX = '取り下げた申請も一覧で見たい';
// 人の直しを入れた骨子（あら絵と、やること）。使われ方の「何を決める」は、頼まれていないのに AI が変えた。
const FIXED = Object.freeze({ ...OUTLINE, flow: { ...OUTLINE.flow, decides: '訂正を申請するか\n承認するか差し戻すか\n取り下げるか' },
  sketch: { ...OUTLINE.sketch, rows: [...OUTLINE.sketch.rows, ['A-1040', '58,000', '85,000', '取り下げ']] },
  scope: { in: ['売上の訂正の申請', '経理課長の承認と差し戻し', '申請した人による取り下げ'], out: OUTLINE.scope.out }, amended: [{ item: 'S-02', fields: ['sketch', 'scope.in'] }] });
const Q_MARK = '（依頼の問い）', AMEND_MARK = '（骨子の直し）';
const USABLE = `どうなったら『使える』と言えますか（例: 月末の締めまでに、訂正が全部済んでいる）${Q_MARK}`;
const UNDECIDED = `数え方や正しい答えが、まだ決まっていない物はありますか（例: 『売上』に返品を含めるか）${Q_MARK}`;
const DEVICE = `主に何で使いますか${Q_MARK}`;

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-issue-words-'));
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-issue-words-/);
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
// 骨子の頁の答えから展開まで。success が null の時は、成功の姿の欄を空のままにする。
async function expanded(t, { success = SUCCESS, fixed = null, sheet = {} } = {}) {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  for (const { quote, ...row } of WORDS) { await appendHumanTurn(root, { quote }); await setIntakeBrief(root, { id: created.id, ...row, via: 'chat', quote }); }
  await recordOutline(root, created.id, OUTLINE);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  const written = await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  const reply = answerSheet(sheetDom(await readFile(join(root, written.path), 'utf8')), { keep: true, ...sheet, notes: { ...(success ? { 'B-05': success } : {}), ...sheet.notes } });
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote: reply.text });
  const receipt = await createApproval(root, { ...options, via: 'chat', from_reply: true });
  assert.equal(receipt.decision, 'approved');
  if (fixed) await recordOutline(root, created.id, fixed);
  const manifest = await expandIntake(root, { id: created.id });
  return { root, created, manifest };
}
const issueCells = async root => (await readFile(join(root, SET, '30-未決.md'), 'utf8')).split('\n').filter(line => /^\| [^|]+ \| ISS-\d+ \|/.test(line)).map(line => line.split('|').map(text => text.trim()));
const TITLE = 1, ID = 2, TROUBLE = 7, CANDIDATES = 8;

test('骨子の 1 枚に成功の姿を書いた依頼: 「何ができれば使えるか」の依頼の問いを骨子の合意で閉じ、同じ事の未決を立てない。依頼の記録・要件の文書・問いと未決の結びが食い違わない', async t => {
  const { root, manifest } = await expanded(t);
  const question = manifest.questions.find(item => item.id === 'Q-04');
  assert.deepEqual([question.status, question.answer, question.answeredVia, question.closedBy?.item], ['answered', SUCCESS, 'brief', 'B-05']);
  const rows = await issueCells(root);
  assert.deepEqual(rows.filter(cells => cells[TITLE].endsWith(Q_MARK)).map(cells => cells[TITLE]), [UNDECIDED, DEVICE], '依頼の問いの未決は、残りの 2 つだけ');
  assert.equal(Object.hasOwn(manifest.questionIssues, 'Q-04'), false);
  // 要件の文書（最初の要求の文書）の成功の姿は、問いの答えと同じ文。
  const requirements = await Promise.all((await readdir(join(root, SET, '要求'))).map(name => readFile(join(root, SET, '要求', name), 'utf8')));
  assert.ok(requirements.some(text => text.includes(`- 成功の姿: ${question.answer}（`)), '要求の文書の成功の姿');
});

test('成功の姿の欄が空の依頼: 「何ができれば使えるか」の問いは開いたままで、普段の言葉の題の未決が立つ', async t => {
  const { root, manifest } = await expanded(t, { success: null });
  assert.notEqual(manifest.questions.find(item => item.id === 'Q-04').status, 'answered');
  const rows = await issueCells(root);
  // 骨子の「まだ決まっていないこと」が同じ事を聞くので、未決は 1 件だけ（問いの未決を別に立てない）。その 1 件に問いを結ぶ。
  const same = rows.filter(cells => /『使える』|うまくいった|成功/.test(cells[TITLE]));
  assert.deepEqual(same.map(cells => cells[TITLE]), ['どうなったら『使える』と言えますか（例: 月末の締めまでに、訂正が全部済んでいる。骨子では、まだ決まっていない。聞く相手: 依頼した人）（骨子の未決）'], rows.map(cells => cells[TITLE]).join('／'));
  assert.deepEqual(manifest.questionIssues['Q-04'], [same[0][ID]]);
  assert.equal(rows.some(cells => cells[TITLE] === USABLE), false);
});

test('依頼の問いの未決: 題と候補が普段の言葉で、画面の状態（空・読込・エラー）は人に聞かない。依頼の記録の問いの文は変えない', async t => {
  const { root, manifest } = await expanded(t);
  const rows = await issueCells(root);
  const by = title => rows.find(cells => cells[TITLE] === title) ?? assert.fail(`${title} の行が無い: ${rows.map(cells => cells[TITLE]).join('／')}`);
  assert.equal(by(UNDECIDED)[CANDIDATES], 'A: 無い。B: ある（下に書く）');
  assert.equal(by(DEVICE)[CANDIDATES], 'A: パソコン。B: スマートフォン。C: 両方');
  for (const cells of rows) assert.doesNotMatch(cells.join(' '), /画面状態|画面の状態|受入シナリオ|Genie|正解が未確定/, cells[TITLE]);
  assert.equal(manifest.questions.find(item => item.id === 'Q-07').question, '正解が未確定な部分（指標の定義・画面の切り口・Genie の答え）はありますか。あれば、どれか。');
});

test('重い観点の未決の「困ること」: 観点ごとに、決まらないと困る事そのものを 1 文で書く', async t => {
  const { root } = await expanded(t);
  const rows = await issueCells(root);
  const trouble = aspect => rows.find(cells => cells[TITLE].startsWith(`非機能の観点「${aspect}」`))?.[TROUBLE];
  assert.deepEqual(['権限', '機密と出力', '監査・法規', '保持と削除', '費用', '配備先と実行の権限'].map(aspect => [aspect, trouble(aspect)]), [
    ['権限', '決まらないと、見せてはいけない人に見せてしまう作りになりうる'],
    ['機密と出力', '決まらないと、外に出してはいけないデータが、ファイルや外のサービスに出てしまう作りになりうる'],
    ['監査・法規', '決まらないと、後から「誰がいつ変えたか」を聞かれた時に、確かめる記録が残っていない'],
    ['保持と削除', '決まらないと、消すべきデータが残り続けるか、残すべき記録が消えてしまう'],
    ['費用', '決まらないと、使い始めてから費用が思ったより増えても止められない'],
    ['配備先と実行の権限', '決まらないと、試している途中の物が本番のデータに触れてしまう作りになりうる'],
  ]);
});

test('骨子の直しの未決: 題は「どこに、どの直しを入れたか。これでよいか」だけにし、前・後・足した物・消した物は「困ること」の列に、決まった印で分けて渡す', async t => {
  const { root } = await expanded(t, { fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' } } });
  const rows = (await issueCells(root)).filter(cells => cells[TITLE].endsWith(AMEND_MARK));
  assert.deepEqual(rows.map(cells => cells[TITLE]), [
    `『使われ方（何を決める）』で、あなたの直しに無い所を AI が変えました。これでよいですか${AMEND_MARK}`,
    `『画面のあら絵』に、あなたの直し『${SKETCH_FIX}』を入れました。これでよいですか${AMEND_MARK}`,
    `『今回やること』に、あなたの直し『${SKETCH_FIX}』を入れました。これでよいですか${AMEND_MARK}`,
  ]);
  for (const cells of rows) assert.equal(cells[CANDIDATES], 'A: 後のとおり。B: 前のまま。C: 書き直す（どう直すかを下に書く）');
  assert.equal(rows[2][TROUBLE], 'あなたが見ていない文のまま作ると、作る物がずれる【前】売上の訂正の申請、経理課長の承認と差し戻し、訂正の履歴の一覧【後】売上の訂正の申請、経理課長の承認と差し戻し、申請した人による取り下げ【足した物】申請した人による取り下げ【消した物】訂正の履歴の一覧');
  assert.match(rows[0][TROUBLE], /【前】.+【後】.+取り下げるか【足した物】取り下げるか【消した物】（なし）$/);
});

// 道具が書いた回答の画面のデータから、問いの全部に pick の答えを付けた書き出しを作って取り込む。
async function answerOnScreen(root, pick) {
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const record = JSON.parse(await readFile(join(root, SET, '表示', VIEW_RECORD_NAME), 'utf8'));
  const sheet = record.answerSheets.find(entry => entry.answerer === '依頼した人');
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(await readFile(join(root, SET, '表示', sheet.page), 'utf8'))[1]);
  const questions = data.qs.map(question => {
    const choice = pick(question) ?? question.cands[0]?.label ?? null;
    return { id: question.id, n: question.n, heavy: question.heavy, choice: choice ?? 'free', text: choice ? '' : '依頼した人の答え（合成）', who: '', firstChoice: choice ?? 'free', sawAi: false, changedAfterAi: false };
  });
  const payload = { format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: '2026-12-08T00:00:01.000Z', questions,
    marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: '○', note: '' })), figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })),
    figureNote: '', walks: [], walkNote: '', other: '', counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [] };
  const file = join(root, 'export.json');
  await writeFile(file, JSON.stringify(payload), 'utf8');
  assert.equal((await importAnswerExport(root, { file, tier: 2 })).status, 'imported');
}

test('前の版で展開した未決の行（前の題のまま）: 画面の答えで依頼の問いを閉じた事と、骨子の直しに「前のまま」と答えた時の承認の守りを、今までどおり数える', async t => {
  const { root, created } = await expanded(t, { fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' } } });
  // 題を前の版の言い方に書き戻す（印は同じ）。
  const path = join(root, SET, '30-未決.md');
  const OLD_UNDECIDED = `正解が未確定な部分（指標の定義・画面の切り口・Genie の答え）はありますか。あれば、どれか。${Q_MARK}`;
  let text = await readFile(path, 'utf8');
  assert.ok(text.includes(`| ${UNDECIDED} |`));
  text = text.replace(`| ${UNDECIDED} |`, `| ${OLD_UNDECIDED} |`)
    .replace(`| 『今回やること』に、あなたの直し『${SKETCH_FIX}』を入れました。これでよいですか${AMEND_MARK} |`, `| 骨子の直し「今回やること」: 前「売上の訂正の申請、経理課長の承認と差し戻し、訂正の履歴の一覧」→ 後「売上の訂正の申請、経理課長の承認と差し戻し、申請した人による取り下げ」（あなたの直し「${SKETCH_FIX}」を入れました）${AMEND_MARK} |`);
  assert.ok(text.includes(OLD_UNDECIDED) && text.includes('骨子の直し「今回やること」: 前「'));
  await writeFile(path, text);
  await answerOnScreen(root, question => (question.amend === true ? question.cands.find(choice => choice.text.startsWith('前のまま'))?.label : null));
  const manifest = await readIntakeManifest(root, created.id);
  assert.ok((await screenAnsweredQuestions(root, manifest)).has('Q-07'), '前の題の行への画面の答えで、依頼の問いが閉じる');
  const problems = await briefAmendProblems(root, manifest);
  assert.ok(problems.some(entry => entry.label === '今回やること' && entry.kind === 'left' && entry.text === '申請した人による取り下げ'), JSON.stringify(problems));
});

// ---- 骨子の直しの違いの、人に見せる「足した物・消した物」 ----
const SHOWN_BASE = Object.freeze({ ...OUTLINE, sketch: { ...OUTLINE.sketch, note: '金額は税抜き' }, items: { ...OUTLINE.items, 'B-06': '「訂正」は、売上の金額を直す事。日付の直しは含まない。' },
  assumptions: [{ text: '申請は 1 件ずつ出す', why: '依頼に、まとめて出す話が無い' }], open: [{ text: '訂正できる期間はどうするか', ask: '経理課長' }] });
const shownOf = changed => {
  const { differences } = outlineDifferences(SHOWN_BASE, { ...SHOWN_BASE, ...changed });
  assert.equal(differences.length, 1, JSON.stringify(differences.map(entry => entry.field)));
  return differences[0];
};

test('骨子の直しの違い: あら絵に行・列を足す・消す、説明を変える時も、足した物・消した物に、行・列・説明の単位で出る（承認の守りが使う文の一覧には入れない）', () => {
  const rowAdded = shownOf({ sketch: { ...SHOWN_BASE.sketch, rows: [...SHOWN_BASE.sketch.rows, ['A-1040', '58,000', '85,000', '取り下げ']] } });
  assert.deepEqual([rowAdded.field, rowAdded.shownAdded, rowAdded.shownRemoved], ['sketch', ['行: A-1040・58,000・85,000・取り下げ'], []]);
  assert.deepEqual([rowAdded.added, rowAdded.removed], [[], []], 'あら絵は要件の文書に入らないので、承認の守りの一覧は空のまま');
  const columnChanged = shownOf({ sketch: { ...SHOWN_BASE.sketch, columns: ['受注番号', '訂正前', '訂正後', '理由'], rows: [['A-1023', '120,000', '102,000', '入力の誤り']] } });
  // 列が替わった時は、列の違いを先に出す。前からある列（受注番号・訂正前・訂正後）の値が全部同じ行は、列の違いだけで変わった行なので並べない。
  assert.deepEqual([columnChanged.shownAdded, columnChanged.shownRemoved], [['足した列: 理由（値: 入力の誤り）'], ['消した列: 状態']]);
  assert.ok(columnChanged.before.includes('行: A-1023・120,000・102,000・承認待ち') && columnChanged.after.includes('行: A-1023・120,000・102,000・入力の誤り'), '前と後の全文には、行が残る');
  // 列が替わり、前からある列の値も変わった行は、今までどおり出す。
  const columnAndRow = shownOf({ sketch: { ...SHOWN_BASE.sketch, columns: ['受注番号', '訂正前', '訂正後', '理由'], rows: [['A-1023', '120,000', '99,000', '入力の誤り']] } });
  assert.deepEqual([columnAndRow.shownAdded, columnAndRow.shownRemoved], [['足した列: 理由（値: 入力の誤り）', '行: A-1023・120,000・99,000・入力の誤り'], ['消した列: 状態', '行: A-1023・120,000・102,000・承認待ち']]);
  const noteChanged = shownOf({ sketch: { ...SHOWN_BASE.sketch, caption: '取り下げも含む訂正の申請', note: undefined } });
  assert.deepEqual([noteChanged.shownAdded, noteChanged.shownRemoved], [['説明: 取り下げも含む訂正の申請'], ['説明: 承認待ちの訂正の申請', '補足: 金額は税抜き']]);
});

test('骨子の直しの違い: 1 つの文の欄は文の単位で比べ、書き換わった文は、消した物に前の文、足した物に後の文が出る', () => {
  const item = shownOf({ items: { ...SHOWN_BASE.items, 'B-06': '「訂正」は、売上の金額を直す事。日付の直しも含む。' } });
  assert.deepEqual([item.field, item.shownAdded, item.shownRemoved], ['items.B-06', ['日付の直しも含む。'], ['日付の直しは含まない。']]);
  const headline = shownOf({ headline: `${SHOWN_BASE.headline}取り下げもできます。` });
  assert.deepEqual([headline.shownAdded, headline.shownRemoved], [['取り下げもできます。'], []]);
});

test('骨子の直しの違い: どの欄の違いでも、足した物か消した物の少なくとも片方に物が出る（違いがあるのに両方「なし」にならない）', () => {
  const changes = {
    headline: { headline: '営業担当が売上の訂正を申請し、経理課長が承認する画面です。請求書の出し直しはしません。' },
    'flow.who': { flow: { ...SHOWN_BASE.flow, who: '営業担当 20 人ほど' } }, 'flow.when': { flow: { ...SHOWN_BASE.flow, when: '訂正に気づいた時\n月末の締めの 3 日前' } },
    'flow.sees': { flow: { ...SHOWN_BASE.flow, sees: '承認待ちの申請\n自分の申請の一覧と状態' } }, 'flow.decides': { flow: { ...SHOWN_BASE.flow, decides: '訂正を申請するか' } },
    sketch: { sketch: { ...SHOWN_BASE.sketch, rows: [] } },
    'scope.in': { scope: { ...SHOWN_BASE.scope, in: [...SHOWN_BASE.scope.in, '取り下げ'] } }, 'scope.out': { scope: { ...SHOWN_BASE.scope, out: [] } },
    writes: { writes: [] }, 'items.B-01': { items: { ...SHOWN_BASE.items, 'B-01': '訂正を 1 か所で済ませる' } }, 'items.B-04': { items: { ...SHOWN_BASE.items, 'B-04': undefined } },
    assumptions: { assumptions: [{ text: '申請は 1 件ずつ出す', why: '画面を簡単にするため' }] }, open: { open: [{ text: '訂正できる期間はどうするか', ask: '依頼した人' }] },
  };
  for (const [field, changed] of Object.entries(changes)) {
    const difference = shownOf(changed);
    assert.equal(difference.field, field);
    assert.ok(difference.shownAdded.length + difference.shownRemoved.length >= 1, `${field}: ${JSON.stringify(difference)}`);
  }
});

test('骨子の直しの未決: あら絵に行を足した違いの「困ること」に、足した行が出る', async t => {
  const { root } = await expanded(t, { fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' } } });
  const row = (await issueCells(root)).find(cells => cells[TITLE].startsWith('『画面のあら絵』'));
  assert.ok(row[TROUBLE].endsWith('【足した物】行: A-1040・58,000・85,000・取り下げ【消した物】（なし）'), row[TROUBLE]);
});
