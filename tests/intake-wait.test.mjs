// 骨子の合意の後、要件の文書と回答の画面ができるまでの待ちを短くする直しの試験。
// - 展開が非機能の 12 の観点の行に番号・答える人・出どころ・状態を置く（軽い 6 行は値だけ AI が書く。重い 6 行は未決のまま人に聞く）
// - 雛形 22-データ に「機能とデータの対応」の表があり、中身だけを正しく埋めれば 1 回目の点検に落ちない
// - 記録にある 1 回目の点検の失敗の種類ごとに、雛形・道具の置く行・案内の文のどれで防ぐかを確かめる
// - 展開の出力の最後に、埋める所・この段で読まない物・番号の採り方が出る。番号は --kinds で 1 回で採れる
// - 人に伝える文（合意の後の 1 文、回答の画面を渡す文）は、時間を言い切らず、board を起動しない形
// - 既存の案件・前の版で展開した組は変わらない
// 一時の案件で行い、実資源には触れない。実物の AI は起動しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { REQUIREMENTS_SET_FILES, allocateRequirementIds } from '../tools/lib/product-documents.mjs';
import { requirementApprovalStatus } from '../tools/lib/requirements-approval.mjs';
import { readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { AI_FILL_CODES, ANSWER_PAGE_SAVE_LABEL, ANSWER_PAGE_SAVE_SECTION, BRIEF_AGREED_TELL, INTAKE_FILL, INTAKE_IDS, INTAKE_SKIP, NO_SOURCE_NOTE, WRITING_FORMS, answerScreenMessages, briefAgreedLines, requirementsNextSteps } from '../tools/lib/requirements-next-steps.mjs';
import { VIEW_RECORD_NAME, checkRequirementSet, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS, NON_FUNCTIONAL_ASPECTS } from '../tools/lib/requirements-weight.mjs';
import { createThroughBrief, fillRequirementTemplate } from './helpers/intake-human.mjs';
import { createIntake } from '../tools/lib/intake.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const SET = 'docs/product/requirements';
const ASKER = '依頼した人';
const TITLE = '地域別売上の異常検知';
const LIGHT = NON_FUNCTIONAL_ASPECTS.filter(aspect => !HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect));
const temporaryBase = await realpath(tmpdir());

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-intake-wait-'));
  t.after(async () => { assert.ok(root.startsWith(temporaryBase + sep)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: TITLE }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
// 骨子の段 → 合意 → 展開（CLI の入口と同じ道）。返すのは展開の出力（stdout の JSON）。
async function expanded(root, title = TITLE) {
  await createThroughBrief(root, { title, summary: `${title}のアプリを作りたい。`, workload: ['api'], tier: '2' });
  return JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
}
const read = (root, name) => readFile(join(root, SET, name), 'utf8').then(text => text.replace(/\r\n/g, '\n'));
const write = (root, name, text) => writeFile(join(root, SET, name), text);
const errorsOf = async root => (await checkRequirementSet(join(root, SET), { tier: 2 })).errors;
const countBy = errors => errors.reduce((map, entry) => ({ ...map, [entry.code]: (map[entry.code] ?? 0) + 1 }), {});
const unitName = async root => (await readdir(join(root, SET))).find(name => /^10-.*\.md$/.test(name));
const requirementName = async root => `要求/${(await readdir(join(root, SET, '要求'))).find(name => /^REQ-\d+.*\.md$/.test(name))}`;
async function sheetOf(root) {
  const views = renderRequirementViews(await readRequirementSources(join(root, SET)), { tier: 2 });
  const sheet = JSON.parse(views.get(VIEW_RECORD_NAME)).answerSheets.find(entry => entry.answerer === ASKER);
  const script = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(views.get(sheet.page));
  return { sheet, data: script ? JSON.parse(script[1]) : null, html: views.get(sheet.page) };
}

// ---- AI が「中身だけ」を埋めた形（実際の AI が書いた文書の控えと同じ作り。番号・答える人・状態・未決の番号は書かない） ----
// 節の見出しの後ろの、最初の雛形の行（先頭が「未確定」の行）を row に置き換える（row が null なら行を消す）。
function fillRow(text, heading, row) {
  const start = text.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `節「${heading}」がある`);
  const next = text.indexOf('\n## ', start + 1);
  const section = text.slice(start, next < 0 ? undefined : next);
  assert.match(section, /^\| 未確定 \|.*$/m, `節「${heading}」に雛形の行がある`);
  const filled = section.replace(/^\| 未確定 \|.*\n?/m, () => (row === null ? '' : `${row}\n`));
  return text.slice(0, start) + filled + (next < 0 ? '' : text.slice(next));
}
const LIGHT_VALUES = Object.freeze({
  '量': '8 支社 × 月ごとの売上、直近数年分（数千行まで）を一度に扱える', '利用者の数': '営業責任者と営業企画の 3 人が使う', '応答': '一覧の表示は開いてから 5 秒以内',
  '鮮度': '売上の表にある最新の月まで表示し、画面に最終の月を示す', '可用性': '営業会議の前と週 1 回の確認の時間に使えればよい', '運用と障害の知らせ': 'データが読めない時は画面にエラーを表示する。通知は作らない',
});
const FUNCTION_NAME = '支社ごとの売上を前の年の同じ月と比べ、落ちている支社に目印を付ける';
const DATA_NAME = '支社別の前年比較';
// 番号は requirements id --kinds で 1 回で採る（NF と、道具が立てた ISS は採らない）。
const takeIds = async root => (await allocateRequirementIds(root, { kinds: 'G=1,BR=1,FN=1,UI=1,DATA=1,AC=3' })).ids;
async function fillContent(root, ids, { lightValue = aspect => LIGHT_VALUES[aspect], matrix = 'ok' } = {}) {
  const [G] = ids.G, [BR] = ids.BR, [FN] = ids.FN, [UI] = ids.UI, [DATA] = ids.DATA;
  const unit = await unitName(root);
  const requirement = await requirementName(root);
  const REQ = /REQ-\d+/.exec(requirement)[0];
  let text = await read(root, '00-目的と範囲.md');
  text = fillRow(text, '目標と測り方', `| 営業会議の前に、前の年より落ちている支社を見落とさず見つけられる | ${G} | 会議前の確認で、落ちている支社が 1 画面で全部分かる（見落とし 0 件） | AI の提案 | 提案 |`);
  text = fillRow(text, 'まとまりと順番', `| ${TITLE} | [${unit.replace(/\.md$/, '')}](${unit}) | 1 | 要件定義 |`);
  text = fillRow(text, '作らない文書と理由', '| 外部インターフェース設計 | 外部へ公開する API や連携を作らない（画面で見るだけ） |');
  text = text.replace('## 受け入れの方法\n\n未確定', '## 受け入れの方法\n\n営業責任者が、架空の売上データで作った画面を見て、前の年より落ちている支社が分かることを確かめる。');
  await write(root, '00-目的と範囲.md', text);
  // 02: 製品全体の決まりは無いので雛形の行を消す。軽い 6 行は値の欄だけを置き換える。重い 6 行は触らない。
  text = fillRow(await read(root, '02-全体に関わること.md'), '業務の決まり', null);
  for (const aspect of LIGHT) {
    const value = lightValue(aspect);
    if (value === undefined) continue;
    const from = `| ${aspect} | 未確定 | ${ASKER} | AI の提案 | 提案 | — |`;
    assert.ok(text.includes(from), `軽い観点「${aspect}」の行は、値だけが「未確定」で置いてある`);
    text = text.replace(from, `| ${aspect} | ${value} | ${ASKER} | AI の提案 | 提案 | — |`);
  }
  await write(root, '02-全体に関わること.md', text);
  text = fillRow(await read(root, unit), '業務の決まり', `| 売上の落ち込みは、前の年の同じ月との比較で見る | ${BR} | ${REQ} | AI の提案 | 提案 | — |`);
  await write(root, unit, fillRow(text, '状態の移り変わり', null));
  text = fillRow(await read(root, '20-業務フロー.md'), '今とこれからの違い', '| 落ちている支社を見つける | 会議の場で初めて気づく | 会議の前に、落ちている支社を一覧で見つける | 対応の遅れを防ぐ |');
  await write(root, '20-業務フロー.md', fillRow(text, 'これからの業務の流れ', `| 1 | 営業責任者・営業企画 | 営業会議の前と週 1 回、画面を開いて目印を見る | ${FN} |`));
  text = fillRow(await read(root, '21-機能と画面.md'), '機能', `| ${FUNCTION_NAME} | ${FN} | AI の提案 | 提案 |`);
  text = fillRow(text, '画面', `| 支社別売上の比較（一覧） | ${UI} | ${FN} | 営業責任者・営業企画 | 提案 |`);
  await write(root, '21-機能と画面.md', fillRow(text, '画面の移り変わり', `| 画面を開く | （はじめ） | ${UI} | — | — |`));
  text = fillRow(await read(root, '22-データ.md'), 'データの一覧', `| ${DATA_NAME} | ${DATA} | 支社と月ごとの売上から計算する、前の年の同じ月との差。保存はしない | ${FN} | 画面の中で計算 |`);
  const frame = '| 機能 | 未確定 |\n|---|---|\n| 未確定 | 未確定 |';
  assert.ok(text.includes(frame), '雛形 22-データ に「機能とデータの対応」の表の枠がある');
  if (matrix === 'ok') text = text.replace(frame, `| 機能 | ${DATA} ${DATA_NAME} |\n|---|---|\n| ${FUNCTION_NAME}（${FN}） | 作 読 |`);
  else if (matrix === 'delete') text = text.replace(`${frame}\n`, '');
  else if (matrix === 'id-first') text = text.replace(frame, `| 機能 | ${DATA} ${DATA_NAME} |\n|---|---|\n| ${FN} | 作 読 |`);
  else assert.equal(matrix, 'untouched');
  await write(root, '22-データ.md', fillRow(text, 'データの例', `| ${DATA_NAME} | 九州 2026年11月 80 / 2025年11月 100（-20%）（架空） |`));
  await write(root, '23-用語.md', fillRow(await read(root, '23-用語.md'), '用語の一覧', '| 地域 | 支社のこと。全国に 8 支社 | 全体 |'));
  await write(root, '24-確かめる例.md', fillRow(await read(root, '24-確かめる例.md'), '例の一覧', null));
  text = await read(root, requirement);
  const AC = /^- (AC-\d+): 未確定（要求: REQ-\d+）$/m.exec(text)?.[1];
  assert.ok(AC, '要求の文書に雛形の受入条件の行がある');
  text = text.replace('目標: 未確定', `目標: ${G}`).replace('優先度: 未確定', '優先度: 高').replace('機能: 未確定', `機能: ${FN}`)
    .replace('| 未確定 | 未確定 | 未確定 |', '| 毎月の営業会議の前、週 1 回の確認 | 営業責任者・営業企画 | 一覧を開き、落ちている支社の目印を見て、理由を聞く支社を決める |')
    .replace(`- ${AC}: 未確定（要求: ${REQ}）`, [
      `- ${AC}: 8 支社それぞれについて、選んだ月の売上と前の年の同じ月の売上、その差が 1 つの一覧に出る（決まり: ${BR}）（要求: ${REQ}）`,
      `- ${ids.AC[0]}: 前の年の同じ月より落ちている支社が、落ち込みの大きい順に並び、目印が付く（要求: ${REQ}）`,
      `- ${ids.AC[1]}: 前の年の同じ月のデータが無い支社は、比べられないと表示する（要求: ${REQ}）`,
      `- ${ids.AC[2]}: データが読めない時は、画面にそれと分かる表示が出る（要求: ${REQ}）`].join('\n'));
  await write(root, requirement, text);
  return { G, BR, FN, UI, DATA, REQ, AC, unit, requirement };
}
// 組の文書を控えて、崩した後に戻す（1 つの案件で、崩し方を順に試す）。
async function snapshot(root) {
  const names = [...(await readdir(join(root, SET))).filter(name => name.endsWith('.md')), await requirementName(root)];
  const kept = new Map(await Promise.all(names.map(async name => [name, await readFile(join(root, SET, name), 'utf8')])));
  return async () => { for (const [name, text] of kept) await writeFile(join(root, SET, name), text); };
}

test('AC-2: 展開の直後、非機能の 12 の観点の行に番号・答える人・出どころ・状態が置いてある（軽い 6 行は値だけ「未確定」、重い 6 行は値が空で未決）。軽い 6 観点は覆われていないままで、回答の画面は準備中', async t => {
  const root = await project(t);
  await expanded(root);
  const overall = await read(root, '02-全体に関わること.md');
  const rows = overall.split('\n').filter(line => NON_FUNCTIONAL_ASPECTS.some(aspect => line.startsWith(`| ${aspect} | NF-`)));
  assert.equal(rows.length, 12, '観点の行は 12 行のまま');
  NON_FUNCTIONAL_ASPECTS.forEach((aspect, index) => {
    const id = `NF-${String(index + 1).padStart(2, '0')}`;
    if (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect)) assert.match(rows[index], new RegExp(`^\\| ${aspect} \\| ${id} \\| ${aspect} \\|  \\| ${ASKER} \\| AI の提案 \\| 未決 \\| ISS-\\d+ \\|$`), `重い観点 ${aspect}`);
    else assert.equal(rows[index], `| ${aspect} | ${id} | ${aspect} | 未確定 | ${ASKER} | AI の提案 | 提案 | — |`, `軽い観点 ${aspect}`);
  });
  assert.doesNotMatch(overall, /^\| 未確定 \| 未確定 \| (?:量|権限) \|/m, '雛形のままの観点の行は残らない');
  // 重い行の未決の ID は、30-未決 のその観点の行（道具が立てた承認を止める未決）と同じ。
  const issues = await read(root, '30-未決.md');
  for (const aspect of HEAVY_NON_FUNCTIONAL_ASPECTS) {
    const issue = new RegExp(`^\\| ${aspect} \\| NF-\\d+ \\|.*\\| (ISS-\\d+) \\|$`, 'm').exec(overall)[1];
    assert.match(issues, new RegExp(`^\\| 非機能の観点「${aspect}」[^|]*（非機能の観点） \\| ${issue} \\| 止める（`, 'm'), `${aspect} の未決 ${issue} は承認を止める`);
  }
  assert.equal(JSON.parse(await read(root, '番号の記録.json')).highest.NF, 12, '置いた番号は番号の記録に残る');
  // 展開の直後の点検: 覆われていない観点は軽い 6 つだけ（直す前は 12）。重い 6 つは未決の ID で覆われている。
  const errors = await errorsOf(root);
  const uncovered = errors.filter(entry => entry.code === 'non-functional-aspect-uncovered');
  assert.equal(uncovered.length, 6, JSON.stringify(uncovered.map(entry => entry.detail)));
  for (const aspect of LIGHT) assert.ok(uncovered.some(entry => String(entry.detail).includes(`「${aspect}」`) || String(entry.detail).includes(aspect)), `軽い観点「${aspect}」は値を書くまで止まる`);
  assert.ok(errors.some(entry => entry.code === 'template-row-left' && entry.document === '22-データ.md'), '22-データ の雛形の行（対応の表を含む）が残る');
  assert.deepEqual([...new Set(errors.map(entry => entry.code))].filter(code => !AI_FILL_CODES.includes(code) && code !== 'views-differ'), [], '展開の直後の失敗は AI が埋める物だけ');
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const { sheet, data, html } = await sheetOf(root);
  assert.equal(sheet.held?.preparing, true, '回答の画面は準備中');
  assert.equal(data, null, '問いのデータを持たない');
  assert.match(html, /AI が埋める物が \d+ 件残っている/);
});

test('AC-2: 道具が置いた軽い 6 行は、値を書くまで点検が止める（値が「未確定」・「—」のまま、1 行だけ残した時も、回答の画面は準備中のまま）', async t => {
  const root = await project(t);
  await expanded(root);
  const ids = await takeIds(root);
  const restore = await snapshot(root);
  for (const [label, lightValue, count] of [['値を書かない', () => undefined, 6], ['値が「—」', () => '—', 6], ['1 行だけ残す', aspect => (aspect === '鮮度' ? undefined : LIGHT_VALUES[aspect]), 1]]) {
    await restore();
    await fillContent(root, ids, { lightValue });
    await writeRequirementViews(join(root, SET), { tier: 2 });
    const errors = await errorsOf(root);
    assert.equal(errors.filter(entry => entry.code === 'non-functional-aspect-uncovered').length, count, `${label}: ${JSON.stringify(countBy(errors))}`);
    assert.equal((await sheetOf(root)).sheet.held?.preparing, true, `${label}: 回答の画面は準備中のまま`);
  }
});

test('AC-1・AC-2: 展開の直後の組で、中身だけを正しく埋めれば 1 回目の点検に落ちない。重い 6 観点は人の画面に問いとして出て、軽い 6 観点は「AI が足したこと」に出て印を付けられる。承認の止めは残る', async t => {
  const root = await project(t);
  await expanded(root);
  const filled = await fillContent(root, await takeIds(root));
  await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.deepEqual(await errorsOf(root), [], '1 回目の点検の失敗は 0 件');
  const overall = await read(root, '02-全体に関わること.md');
  const { sheet, data } = await sheetOf(root);
  assert.equal(sheet.held ?? null, null, '回答の画面の止めは無い');
  const heavyIssues = HEAVY_NON_FUNCTIONAL_ASPECTS.map(aspect => new RegExp(`^\\| ${aspect} \\| NF-\\d+ \\|.*\\| (ISS-\\d+) \\|$`, 'm').exec(overall)[1]);
  for (const issue of heavyIssues) assert.ok(data.qs.some(question => question.id === issue && question.heavy), `重い観点の未決 ${issue} が重い問いとして出る`);
  const nfOf = aspect => new RegExp(`^\\| [^|\\n]* \\| (NF-\\d+) \\| ${aspect} \\|`, 'm').exec(overall)[1];
  for (const aspect of LIGHT) assert.ok(data.ai.some(row => row.id === nfOf(aspect) && row.markable), `軽い観点「${aspect}」は「AI が足したこと」に出て印を付けられる`);
  for (const aspect of HEAVY_NON_FUNCTIONAL_ASPECTS) assert.ok(!data.ai.some(row => row.id === nfOf(aspect) && row.markable), `重い観点「${aspect}」は AI の値に印を付ける行にならない（人が答える）`);
  // 承認の止め: 重い観点の未決 6 件は承認を止め、印の無い重い行（決まり・重い観点）が残る（直す前と同じ止め）。
  const status = await requirementApprovalStatus(root, `${SET}/${filled.unit}`);
  assert.equal(status.canApprove, false);
  for (const issue of heavyIssues) assert.ok(status.stopping.some(entry => entry.id === issue), `${issue} が承認を止める`);
});

// ---- AC-1: 記録にある 1 回目の点検の失敗の全種類と、それぞれを防ぐ物 ----
// 実物の AI で通した時の記録（案件の控えと会話の記録）で、書いた後の 1 回目（と直した後の 2 回目）の点検に出た code。
// 防ぐ物: 雛形（表の枠・表の上の文）、道具の置く行（展開が置く観点の行）、案内の文（展開の出力の fill・失敗の時の書き方の行）。
const TEMPLATES = join(repository, 'harness/templates/requirements-v3');
const template = name => readFile(join(TEMPLATES, name), 'utf8');
const FIRST_CHECK_FAILURES = [
  { code: 'data-without-function', by: '雛形', template: ['data.md', /## 機能とデータの対応\n[\s\S]*\| 機能 \| 未確定 \|\n\|---\|---\|\n\| 未確定 \| 未確定 \|/], fill: /機能とデータの対応/ },
  { code: 'form3-grammar', by: '雛形', template: ['data.md', /行の先頭は「機能の名前（FN-NN）」にします（行の先頭を ID で始めません）/], fill: /表の先頭の列は名前か文にする（ID で始めない）/ },
  { code: 'rule-without-acceptance', by: '雛形', template: ['requirement.md', /業務の決まりを確かめる条件は、文末に「（決まり: BR-NN）」を足します/], fill: /決まりを確かめる条件は文末に「（決まり: BR-NN）」/ },
  { code: 'ai-proposal-agreed', by: '雛形', template: ['unit.md', /AI が足した行は出どころ「AI の提案」・状態「提案」にします/], fill: /AI が足した行は出どころ「AI の提案」・状態「提案」にする/ },
  { code: 'heavy-mark-not-from-screen', by: '雛形', template: ['overall.md', /AI が足した行は出どころ「AI の提案」・状態「提案」にします/], fill: /人の言葉から来た行は、出どころの括弧の外に依頼・問いの ID/ },
  { code: 'undecided-without-issue', by: '案内の文', fill: /「確認中」「未定」などの語を書く行は、未決の列に開いている未決の ID を書く/ },
  { code: 'duplicate-id', by: '雛形', template: ['unit.md', /どちらか 1 か所に書きます（同じ ID を 2 か所に書きません）/], fill: /決まりは 02 かまとまりの文書のどちらか 1 か所/ },
  { code: 'template-row-left', by: '案内の文', template: ['unit.md', /状態を持たないまとまりでは、雛形の行を消します/], fill: /使わない表の雛形の行（先頭が「未確定」の行）は消す/ },
  { code: 'heavy-aspect-provisional', by: '道具の置く行', template: ['overall.md', /値が空で状態が「未決」の重い観点の行は触りません/], fill: /値が空で状態が「未決」の行（重い 6 観点）は触らない/ },
  { code: 'heavy-answer-not-from-screen', by: '案内の文' },
  { code: 'heavy-issue-not-stopping', by: '案内の文' },
  { code: 'undefined-reference', by: '案内の文' },
];

test('AC-1: 記録にある 1 回目の点検の失敗の全種類に、防ぐ物（雛形の文・道具の置く行・展開の出力の一覧）と、落ちた時の書き方の文がある', async () => {
  for (const entry of FIRST_CHECK_FAILURES) {
    assert.equal(typeof WRITING_FORMS[entry.code], 'string', `${entry.code}: 失敗の時の書き方の文`);
    if (entry.template) assert.match((await template(entry.template[0])).replace(/\r\n/g, '\n'), entry.template[1], `${entry.code}: 雛形 ${entry.template[0]} の文`);
    if (entry.fill) assert.ok(INTAKE_FILL.some(line => entry.fill.test(line)), `${entry.code}: 展開の出力の fill の行`);
    const lines = requirementsNextSteps([entry.code], 2);
    assert.ok(lines.includes(`書き方（${entry.code}）: ${WRITING_FORMS[entry.code]}。`), `${entry.code}: ${lines.join(' / ')}`);
    assert.equal(lines.at(-1), NO_SOURCE_NOTE, 'ソースを読まない、の 1 行は最後に 1 回だけ');
    assert.equal(lines.filter(line => line === NO_SOURCE_NOTE).length, 1);
  }
  // 書く前に点検を先に打って埋める所を探す回（template-row-left・non-functional-aspect-uncovered・views-differ）は、展開の出力の一覧で要らなくなる。
  // 今までの次の手の行は残る（文を変えていない）。
  const before = requirementsNextSteps(['template-row-left', 'non-functional-aspect-uncovered', 'views-differ', 'form3-grammar'], 2);
  assert.match(before[0], /^次の手（template-row-left・non-functional-aspect-uncovered）: AI が雛形の「未確定」の行・節を中身で埋める/);
  assert.ok(before.includes('次の手（form3-grammar）: 表示/点検の結果.md の場所を読み、正本の行を直す。'));
  // 書き方の行は、骨子の合意の前の依頼がある時と、出どころの分からない文書が残る間は出さない（雛形を埋める向きへ進ませない止めを変えない）。
  const noForms = lines => assert.ok(!lines.some(line => line.startsWith('書き方（') || line === NO_SOURCE_NOTE), lines.join(' / '));
  noForms(requirementsNextSteps(['template-row-left', 'form3-grammar'], 2, { unowned: { count: 2, intake: 'I-1' } }));
  noForms(requirementsNextSteps(['written-before-brief', 'template-row-left'], 2, { brief: [{ id: 'I-1', title: '題', next: '骨子の問いを出す' }] }));
  noForms(requirementsNextSteps([], 2));
});

test('AC-1: 書き方を崩すと、記録と同じ種類の失敗で止まり、失敗の文に次に書く物の形が出る（雛形の行が残った時は、どの文書の何行目かも）', async t => {
  const root = await project(t);
  await expanded(root);
  const ids = await takeIds(root);
  const restore = await snapshot(root);
  const broken = async (label, options, change, expected) => {
    await restore();
    const filled = await fillContent(root, ids, options);
    if (change) await change(filled);
    await writeRequirementViews(join(root, SET), { tier: 2 });
    const errors = await errorsOf(root);
    const codes = new Set(errors.map(entry => entry.code));
    for (const code of expected) assert.ok(codes.has(code), `${label}: ${code} で止まる（出た物: ${[...codes].join('、')}）`);
    const lines = requirementsNextSteps([...codes], 2, { errors });
    for (const code of expected) assert.ok(lines.some(line => line.startsWith(`書き方（${code}）: ${WRITING_FORMS[code]}`)), `${label}: ${code} の書き方の行`);
    return { errors, lines, filled };
  };
  const replaceIn = (name, from, to) => async () => { const text = await read(root, name); assert.ok(text.includes(from), `${name}: ${from}`); await write(root, name, text.replace(from, to)); };
  // 対応の表に触らない: 雛形の行が残り、データを作る機能が無い。書き方の行に、残っている文書と行が出る。
  const untouched = await broken('対応の表に触らない', { matrix: 'untouched' }, null, ['template-row-left', 'data-without-function']);
  assert.match(untouched.lines.find(line => line.startsWith('書き方（template-row-left）')), /（残っている所: 22-データ\.md \d+ 行目）。$/);
  await broken('対応の表の雛形の行を消す', { matrix: 'delete' }, null, ['data-without-function']);
  await broken('対応の表の行の先頭を ID にする', { matrix: 'id-first' }, null, ['form3-grammar', 'data-without-function']);
  // 決まりを確かめる受入条件に（決まり: BR-NN）を付けない。
  await broken('受入条件に決まりを結ばない', {}, async filled => replaceIn(filled.requirement, `（決まり: ${filled.BR}）`, '')(), ['rule-without-acceptance']);
  // AI が足した決まりを「合意」にする（出どころは括弧の中だけ）。
  await broken('AI が足した決まりを合意にする', {}, async filled => replaceIn(filled.unit, `| ${filled.REQ} | AI の提案 | 提案 | — |`, `| ${filled.REQ} | 骨子の合意（範囲） | 合意 | — |`)(), ['ai-proposal-agreed']);
  // 「確認中」の語を書いて、未決の列を空にする。
  await broken('確認中と書いて未決を結ばない', {}, async filled => replaceIn('22-データ.md', '保存はしない', '保存するかは確認中')(), ['undecided-without-issue']);
  // 同じ決まりを 02 とまとまりの文書の両方に書く。
  await broken('決まりを 2 か所に書く', {}, async filled => {
    const overall = await read(root, '02-全体に関わること.md');
    await write(root, '02-全体に関わること.md', overall.replace('| 決まり | ID | 要求 | 出どころ | 状態 | 未決 |\n|---|---|---|---|---|---|\n', match => `${match}| 売上の落ち込みは、前の年の同じ月との比較で見る | ${filled.BR} | ${filled.REQ} | AI の提案 | 提案 | — |\n`));
  }, ['duplicate-id']);
  // まとまりの文書の、使わない表の雛形の行を消し忘れる。
  const left = await broken('使わない表の雛形の行を残す', {}, async filled => {
    const text = await read(root, filled.unit);
    await write(root, filled.unit, text.replace('## 状態の移り変わり\n', match => match).replace(/(\| 今の状態 \| 操作 \| 次の状態 \| 決まり \|\n\|---\|---\|---\|---\|\n)/, '$1| 未確定 | 未確定 | 未確定 | 未確定 |\n'));
  }, ['template-row-left']);
  assert.match(left.lines.find(line => line.startsWith('書き方（template-row-left）')), new RegExp(`（残っている所: ${left.filled.unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\d+ 行目）。$`));
  // 重い観点に仮の値を置く（道具が置いた重い行を書き換えた時）。
  await broken('重い観点に仮の値を置く', {}, async () => {
    const overall = await read(root, '02-全体に関わること.md');
    await write(root, '02-全体に関わること.md', overall.replace(/^\| 権限 \| (NF-\d+) \| 権限 \|  \| 依頼した人 \| AI の提案 \| 未決 \| (ISS-\d+) \|$/m, '| 権限 | $1 | 権限 | 営業責任者だけが見られる | 依頼した人 | AI の提案 | 提案 | $2 |'));
  }, ['heavy-aspect-provisional']);
});

test('AC-1: データを持たない製品では、「機能とデータの対応」の表を見出しの行ごと消す（雛形の文・fill の行・試験の助けが同じ形）。正本に「未確定」の見出しは残らず、点検は通る。見出しだけを残して行を書くと止まる', async t => {
  assert.match((await template('data.md')).replace(/\r\n/g, '\n'), /データを持たない製品では、下の表を見出しの行と区切りの行ごと消します。\n\n\| 機能 \| 未確定 \|\n/);
  assert.ok(INTAKE_FILL.some(line => line.includes('データを持たない製品では、22-データ の「機能とデータの対応」の表を、見出しの行（「| 機能 | 未確定 |」）と区切りの行ごと消す')));
  const root = await project(t);
  await expanded(root);
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  const data = await read(root, '22-データ.md');
  assert.ok(!data.includes('未確定'), `22-データ に「未確定」が残らない:\n${data}`);
  assert.ok(data.includes('## 機能とデータの対応\n') && !/^\| 機能 \|/m.test(data),'節は残り、表は見出しの行ごと無い');
  assert.deepEqual(await errorsOf(root), [], '表ごと消した形は点検を通る');
  // 見出しの 2 列目を「未確定」のまま残して行だけを書くと、点検が止める（無い ID の参照）。
  await write(root, '22-データ.md', data.replace('## データの例', '| 機能 | 未確定 |\n|---|---|\n| 一覧を見る（FN-01） | 作 |\n\n## データの例'));
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const errors = await errorsOf(root);
  assert.ok(errors.some(entry => entry.code === 'undefined-reference' && entry.document === '22-データ.md'), JSON.stringify(countBy(errors)));
  assert.ok(requirementsNextSteps(errors.map(entry => entry.code), 2, { errors }).some(line => line.startsWith(`書き方（undefined-reference）: ${WRITING_FORMS['undefined-reference']}`)));
});

test('AC-3: 展開の出力の最後に、埋める所（fill）・この段で読まない物（skip）・番号の採り方（ids）が出る。next は、行を requirements fill で 1 回で渡す順を言う', async t => {
  const root = await project(t);
  const output = await expanded(root);
  assert.deepEqual(Object.keys(output).slice(-4), ['next', 'fill', 'skip', 'ids'], '出力の最後（tail で切っても読める所）に置く');
  assert.match(output.next, /^要件の正本の組の雛形の行を requirements fill --file <依頼の記録のフォルダーの JSON> --tier 2 で 1 回で埋める（道具が番号・表示・点検まで行う）→ 出力の check に残りがあれば、その行だけを編集して requirements views --tier 2 --write → requirements check --tier 2 で、AI が埋める物（[^）]*）を 0 件にする → 出力の tell のとおり、回答の画面を人に渡して止まる$/);
  assert.deepEqual(output.fill, [...INTAKE_FILL]);
  assert.deepEqual(output.skip, [...INTAKE_SKIP]);
  assert.equal(output.ids, INTAKE_IDS);
  const fill = output.fill.join('\n');
  for (const word of ['まとまりの文書', '要求の文書', '値の欄だけを置き換える', '行を丸ごと書き直さない', '触らない', '雛形の行（先頭が「未確定」の行）は消す']) assert.ok(fill.includes(word), `fill に「${word}」`);
  // 文書の名前は、展開が実際に作る組の名前（REQUIREMENTS_SET）と同じ。AI が埋める 8 本は fill に、道具が書く 01-回答の記録 は skip にある。
  const setNames = REQUIREMENTS_SET_FILES.map(path => path.split('/').at(-1).replace(/\.md$/, ''));
  assert.deepEqual(setNames, ['00-目的と範囲', '01-回答の記録', '02-全体に関わること', '20-業務フロー', '21-機能と画面', '22-データ', '23-用語', '24-確かめる例', '30-未決']);
  for (const name of setNames.filter(name => name !== '01-回答の記録')) assert.ok(fill.includes(name), `fill に「${name}」`);
  // fill・skip・ids に出る「NN-名前」の形の語は、どれも実在する文書の名前で始まる（無い文書を言わない）。
  const mentioned = [...output.fill, ...output.skip, output.ids].flatMap(line => line.match(/(?<![A-Z\d-])\d{2}-[^\s・:（）「」、。]+/g) ?? []);
  assert.ok(mentioned.length >= 9);
  for (const word of mentioned) assert.ok(setNames.some(name => word === name || word.startsWith(name)), `「${word}」は組にある文書の名前`);
  for (const wrong of ['20-業務の流れ', '23-例', '24-用語', 'docs/product/design/']) assert.ok(![...output.fill, ...output.skip].join('\n').includes(wrong), `実物に無い名前「${wrong}」を言わない`);
  // 未決: 30-未決 は読まない物に入れない。開いている未決の ID を見る所で、AI が見つけた未決は行を足す（値を書いて済ませない）。
  assert.ok(fill.includes('開いている未決の ID は 30-未決 で見る'));
  assert.ok(output.fill.includes('30-未決: 道具が書いた行は直さない。AI が見つけた未決（人に聞かないと決まらない事）は、値を書いて済ませず、ここに行を足す（requirements fill で渡す時は "add": true と仮の印。後から 1 行ずつ足す時の番号は requirements id --kinds の ISS で採る）'));
  assert.match(output.ids, /道具が立てた未決の ISS は採り直さない。AI が見つけた未決を 30-未決 に足す時は、ISS=数 も一緒に採る/);
  // 前の版で展開した組（観点の行の ID が「未確定」のまま）でも事実と違わない: 行の形で分けて言い、「置いてある」と言い切らない。
  assert.ok(fill.includes('ID が「未確定」のままの行（前の版で展開した組）は、全部の列を書く'));
  assert.match(output.ids, /NF は観点の行に置いてあれば採らない/);
  const skip = output.skip.join('\n');
  for (const word of ['docs/harness/operations/', 'docs/product/standards/', 'vendor/databricks-skills/', '設計の文書', '01-回答の記録', 'tools/ のソース']) assert.ok(skip.includes(word), `skip に「${word}」`);
  assert.ok(!skip.includes('30-未決'), '30-未決 は読まない物に入れない');
  // 設計の文書の置き場は、道具が合意の前の文書を探す場所（intake-brief.mjs の FEATURE_DESIGN_DIRECTORIES）と同じ。
  const designDirectories = /const FEATURE_DESIGN_DIRECTORIES = Object\.freeze\(\[([^\]]+)\]\)/.exec(await readFile(join(repository, 'tools/lib/intake-brief.mjs'), 'utf8'))[1].match(/docs\/product\/[a-z]+/g);
  assert.equal(designDirectories.length, 4);
  for (const directory of designDirectories) assert.ok(skip.includes(`${directory}/`), `skip に「${directory}/」`);
  assert.match(output.ids, /requirements id --kinds G=1,BR=2,/);
});

test('番号: requirements id --kinds で複数の種類を 1 回で採れる（出力は 1 行）。--kind・--count は今までどおり', async t => {
  const root = await project(t);
  await expanded(root);
  const before = JSON.parse(await read(root, '番号の記録.json')).highest;
  const taken = await allocateRequirementIds(root, { kinds: 'G=1,BR=2,FN=3' });
  assert.deepEqual(Object.keys(taken), ['ids', 'record']);
  const next = (kind, count) => Array.from({ length: count }, (_, index) => `${kind}-${String((before[kind] ?? 0) + index + 1).padStart(2, '0')}`);
  assert.deepEqual(taken.ids, { G: next('G', 1), BR: next('BR', 2), FN: next('FN', 3) });
  const after = JSON.parse(await read(root, '番号の記録.json')).highest;
  assert.deepEqual([after.G, after.BR, after.FN], [(before.G ?? 0) + 1, (before.BR ?? 0) + 2, (before.FN ?? 0) + 3], '配った番号を記録に残す');
  for (const kinds of ['', 'G', 'G=0', 'G=51', 'XX=1', 'G=1,G=2', 'G=1;BR=2', 'g=1', true]) await assert.rejects(allocateRequirementIds(root, { kinds }), /requirements id の --kinds は/, JSON.stringify(kinds));
  await assert.rejects(allocateRequirementIds(root, { kinds: 'G=1', kind: 'G' }), /一緒に指定できません/);
  assert.deepEqual(JSON.parse(await read(root, '番号の記録.json')).highest, after, '断った時は番号を進めない');
  // 今の形（--kind・--count）の返り値は変わらない。
  const single = await allocateRequirementIds(root, { kind: 'EX', count: 2 });
  assert.deepEqual(Object.keys(single), ['kind', 'ids', 'record']);
  assert.equal(single.ids.length, 2);
  // CLI: 出力は 1 行。
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  const cli = run('requirements', 'id', '--kinds', 'UI=1,DATA=2');
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim().split('\n').length, 1, cli.stdout);
  assert.deepEqual(Object.keys(JSON.parse(cli.stdout).ids), ['UI', 'DATA']);
  const mixed = run('requirements', 'id', '--kinds', 'UI=1', '--count', '2');
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /--kinds は --kind・--count と一緒に指定できません/);
  assert.equal(run('requirements', 'id', '--kind', 'UI').stdout.trim().split('\n').length > 1, true, '--kind の出力の形は今までどおり（複数行の JSON）');
});

test('AC-3: 人に伝える文。合意の後の 1 文は時間を言い切らず、回答の画面を渡す文は board を起動せずにファイルを開く形で、答えた後の手まで言う', async () => {
  assert.equal(BRIEF_AGREED_TELL, '骨子の合意を記録しました。これから要件の文書と回答の画面を作ります。数分かかります。できたら、開くファイルをお伝えします。');
  assert.doesNotMatch(BRIEF_AGREED_TELL, /\d\s*(?:秒|分)/, '秒や分の幅を言い切らない');
  const absolute = path => `/案件/docs/product/requirements/表示/${path}`;
  const guide = { answerPages: [{ answerer: ASKER, page: '回答-依頼した人.html', asks: true, open: true, preparing: false }], held: [], tier: 2 };
  const told = answerScreenMessages(guide, absolute);
  assert.deepEqual(told.tell.split('\n'), [
    '回答の画面ができました。次のファイルをブラウザーで開いてください: /案件/docs/product/requirements/表示/回答-依頼した人.html',
    '答え終えたら、画面の「書き出す」の所で「答えをファイルに保存する」を押し、保存したファイルの場所をこの会話で伝えてください。',
    'board を開いている時は、board の「要件の回答」から開くと、書き出したファイルの受け渡しが要りません。',
  ]);
  // 文が言う所の名前とボタンの文字は、ファイルで開いた回答の画面の実物と同じ（区切りの名前・見出し・押すボタンの文字）。
  const pageHtml = await readFile(join(repository, 'tools/lib/requirements-answer-page.html'), 'utf8');
  const pageScript = await readFile(join(repository, 'tools/lib/requirements-answer-page.js'), 'utf8');
  assert.equal(/saveLabel: '([^']+)'/.exec(pageHtml)?.[1], ANSWER_PAGE_SAVE_LABEL, '押すボタンの文字（saveLabel）');
  assert.ok(pageScript.includes(`['s-out', '${ANSWER_PAGE_SAVE_SECTION}']`), '区切りの名前');
  assert.ok(pageScript.includes(`el('h3', { text: '${ANSWER_PAGE_SAVE_SECTION}' })`), '保存する所の見出し');
  assert.ok(pageScript.includes('text: AD.saveLabel'), '押すボタンは saveLabel の文字を出す');
  assert.ok(told.tell.includes(`「${ANSWER_PAGE_SAVE_SECTION}」の所で「${ANSWER_PAGE_SAVE_LABEL}」を押し`));
  assert.equal(told.next, '回答の画面を人に渡す時は、tell の文を人に伝えて止まる（文を変えない。渡した後に表示を作り直しただけの時は、伝え直さない）。回答の画面を渡すために、AI は board を起動しない。人が保存したファイルの場所を伝えたら requirements import --tier 2 --file <そのパス> で取り込む。');
  // 答える人が 2 人以上なら、人ごとの頁を並べる。
  const two = answerScreenMessages({ ...guide, answerPages: [...guide.answerPages, { answerer: '経理', page: '回答-経理.html', asks: true, open: true, preparing: false }] }, absolute).tell.split('\n');
  assert.deepEqual(two.slice(0, 3), ['回答の画面ができました。次のファイルをブラウザーで開いてください:', '- 依頼した人: /案件/docs/product/requirements/表示/回答-依頼した人.html', '- 経理: /案件/docs/product/requirements/表示/回答-経理.html']);
  // 準備中（止めがある）・聞く事が残っていない時は出さない（渡してはいけない画面を「開いてください」と言わない）。
  assert.deepEqual(answerScreenMessages({ ...guide, held: [{ answerer: ASKER }] }, absolute), {});
  assert.deepEqual(answerScreenMessages({ ...guide, answerPages: [{ ...guide.answerPages[0], preparing: true }] }, absolute), {});
  assert.deepEqual(answerScreenMessages({ ...guide, answerPages: [{ ...guide.answerPages[0], asks: false, open: false }] }, absolute), {});
  // 絵だけが残る頁（人が答える物は残っていない。全部答え終えた後・承認の後に表示を作り直した時）でも出さない。
  assert.deepEqual(answerScreenMessages({ ...guide, answerPages: [{ ...guide.answerPages[0], asks: true, open: false }] }, absolute), {});
  // 2 人のうち 1 人だけに答える物が残る時は、その人の頁だけを言う。
  const one = answerScreenMessages({ ...guide, answerPages: [{ ...guide.answerPages[0], open: false }, { answerer: '経理', page: '回答-経理.html', asks: true, open: true, preparing: false }] }, absolute).tell.split('\n');
  assert.equal(one[0], '回答の画面ができました。次のファイルをブラウザーで開いてください: /案件/docs/product/requirements/表示/回答-経理.html');
});

test('AC-3: 会話に文で答えた道（approval create --gate brief --via chat --quote）で合意を記録した時も、待つ前に人に伝える 1 文と次の手が出る（stderr。stdout は受領証のパスのまま）', async t => {
  const root = await project(t);
  const errors = t.mock.method(console, 'error', () => {});
  const output = await expanded(root);
  const lines = errors.mock.calls.map(call => String(call.arguments[0]));
  const id = /^intake expand --id (\S+)|--id (\S+)/.exec(lines.find(line => line.startsWith('次の手: tell の文を先に')) ?? '')?.slice(1).find(Boolean);
  assert.ok(id, lines.join(' / '));
  assert.deepEqual(lines.filter(line => line.startsWith('tell（') || line.startsWith('次の手: tell の文を先に')), briefAgreedLines(id));
  assert.deepEqual(briefAgreedLines('I-1'), [`tell（人にそのまま伝える文）: ${BRIEF_AGREED_TELL}`, '次の手: tell の文を先に人に伝えてから（文を変えない）、intake expand --id I-1 で要件の正本の組を作る。']);
  // 合意の記録の stdout は、今までどおり受領証のパスの 1 行（展開の出力より前の console.log）。
  const logs = console.log.mock.calls.map(call => String(call.arguments[0]));
  assert.ok(logs.some(line => /work[\\/]approvals[\\/].*brief.*\.json$/.test(line.trim())), logs.map(line => line.slice(0, 80)).join(' / '));
  assert.equal(typeof output.next, 'string');
});

test('AC-3・AC-4: 人が答える物が残っていない組（未決が全部閉じ、AI が足した行が全部確かめ済み。絵は残る）で表示を作り直しても、「回答の画面ができました」と「伝えて止まる」は出ない。答える物が残る間は出る', async t => {
  const root = await project(t);
  await expanded(root);
  const filled = await fillContent(root, await takeIds(root));
  // 答える人がまとまりを読む製品の形にする（00-目的と範囲 の答える人の表に「主に読むまとまり」の列。その人の頁に「絵で確かめること」の絵が出る）。
  const product = await read(root, '00-目的と範囲.md');
  const answererRow = /^\| 依頼した人 \|.*\| 回答の画面 \|$/m.exec(product)?.[0];
  assert.ok(answererRow && product.includes('| 呼び名 | 答える範囲 | 答え方 |\n|---|---|---|\n'), '答える人の表がある');
  await write(root, '00-目的と範囲.md', product.replace('| 呼び名 | 答える範囲 | 答え方 |\n|---|---|---|\n', '| 呼び名 | 答える範囲 | 答え方 | 主に読むまとまり |\n|---|---|---|---|\n').replace(answererRow, `${answererRow} ${filled.unit.replace(/^10-|\.md$/g, '')} |`));
  const absolute = path => join(root, SET, '表示', path);
  const open = await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.deepEqual(open.guide.answerPages.map(page => [page.asks, page.open, page.preparing]), [[true, true, false]]);
  assert.match(answerScreenMessages({ ...open.guide, tier: 2 }, absolute).tell, /^回答の画面ができました。/);
  // 答え終えた形を手で作る（取り込みを通していないので、点検は見ない。見るのは、表示の道具が渡す「答える物が残るか」だけ）:
  // 未決の行を全部「決定」に、AI が足した行と要求を「合意」にする。
  const names = [...(await readdir(join(root, SET))).filter(name => name.endsWith('.md')), await requirementName(root)];
  for (const name of names) {
    let text = await read(root, name);
    if (name === '30-未決.md') text = text.replace(/\| 未決 \|$/gm, '| 決定 |');
    else text = text.replace(/\| AI の提案 \| (?:提案|未決) \|/g, '| AI の提案 | 合意 |').replace(/^状態: 合意待ち$/m, '状態: 合意');
    await write(root, name, text);
  }
  const closed = await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.ok(closed.guide.figures.length > 0, '絵は残る');
  assert.deepEqual(closed.guide.answerPages.map(page => [page.asks, page.open, page.preparing]), [[true, false, false]], '絵があるので asks は真のまま、人が答える物は無い');
  assert.deepEqual(answerScreenMessages({ ...closed.guide, tier: 2 }, absolute), {});
  // CLI の出力: 図の案内（渡す時に添える、の条件付きの文）は今までどおり出て、回答の画面を渡す文は出ない。
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const views = spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'requirements', 'views', '--tier', '2', '--write'], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  assert.equal(views.status, 0, views.stderr);
  const output = JSON.parse(views.stdout);
  assert.doesNotMatch(output.tell ?? '', /回答の画面ができました/);
  assert.doesNotMatch(output.next ?? '', /伝えて止まる/);
  assert.match(output.tell ?? '', /^図を \d+ 枚作りました/);
});

test('AC-1・AC-3（CLI）: 展開 → 点検（失敗の文に書き方）→ 中身を埋める → views --write の出力の tell が回答の画面のファイルを指し、点検は 1 回目で通る', async t => {
  const root = await project(t);
  await expanded(root);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  // 展開の直後（書く前）の views --write: 準備中なので、回答の画面を開く文は出さない。
  const early = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(early.status, 0, early.stderr);
  assert.equal(JSON.parse(early.stdout).tell, undefined, '準備中の間は tell を出さない');
  assert.match(early.stderr, /回答の画面はまだ人に渡さない/);
  const first = run('requirements', 'check', '--tier', '2');
  assert.equal(first.status, 1);
  assert.match(first.stderr, /書き方（template-row-left）: 残った雛形の行を中身で埋める。使わない表なら、その雛形の行を消す（残っている所: [^）]*22-データ\.md \d+ 行目[^）]*）。/);
  assert.ok(first.stderr.includes(NO_SOURCE_NOTE));
  await fillContent(root, await takeIds(root));
  const views = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(views.status, 0, views.stderr);
  const output = JSON.parse(views.stdout);
  const page = join(root, SET, '表示', '回答-依頼した人.html');
  assert.equal(output.tell.split('\n')[0], `回答の画面ができました。次のファイルをブラウザーで開いてください: ${page}`);
  assert.match(output.tell, /保存したファイルの場所をこの会話で伝えてください。/);
  assert.equal(output.tell.split(page).length - 1, 1, `回答の画面の場所は 1 度だけ言う: ${output.tell}`);
  assert.match(output.tell, /\n図を \d+ 枚作りました（[^）]+）。同じ画面の「図で全体を見る」で見られます。\n/);
  assert.match(output.next, /^回答の画面を人に渡す時は、tell の文を人に伝えて止まる（文を変えない。渡した後に表示を作り直しただけの時は、伝え直さない）。回答の画面を渡すために、AI は board を起動しない。/);
  const check = run('requirements', 'check', '--tier', '2');
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout).errors, []);
  // 画面の行があるのに画面の移り変わりの行が無い間は、「回答の画面ができました」を出さず、表を書く手を next の先頭に出す（図の無い画面を人に渡さない）。
  const functions = join(root, SET, '21-機能と画面.md');
  const full = await readFile(functions, 'utf8');
  const at = full.indexOf('## 画面の移り変わり');
  assert.ok(at > 0, '材料に画面の移り変わりの節がある');
  const rest = full.indexOf('\n## ', at + 1);
  await writeFile(functions, full.slice(0, at) + (rest > 0 ? full.slice(rest + 1) : ''));
  const noFlow = JSON.parse(run('requirements', 'views', '--tier', '2', '--write').stdout);
  assert.match(noFlow.next, /^画面の行が \d+ 件あるのに、画面の移り変わりの図がありません。回答の画面を渡す前に、/);
  assert.equal(noFlow.tell, undefined, '図の無い回答の画面の場所を、人に伝える文に出さない');
  await writeFile(functions, full);
  assert.equal(JSON.parse(run('requirements', 'views', '--tier', '2', '--write').stdout).tell, output.tell, '表を戻して作り直すと、回答の画面を渡す文が出る');
});

// ---- AC-4: 既存の案件は変わらない ----
// 直す前の木（この直しの基の commit）で、同じ材料（tests/fixtures/requirements-v3。埋め終えた組）から作った回答用紙の版。
// 直した後の道具で作り直しても同じ版になる（読む側・表示の道具を変えていない）。値は、直す前の木で同じ台本を回して採った。
const FIXTURE_SHEET_VERSIONS_BEFORE = JSON.parse(await readFile(new URL('./fixtures/intake-wait/回答用紙の版-直す前.json', import.meta.url), 'utf8'));

test('AC-4: 埋め終えた既存の組（fixture）は、直す前の道具と同じ回答用紙の版・同じ点検の結果になる', async () => {
  const dir = join(repository, 'tests/fixtures/requirements-v3');
  for (const tier of [2, 3]) {
    const views = renderRequirementViews(await readRequirementSources(dir), { tier });
    const sheets = JSON.parse(views.get(VIEW_RECORD_NAME)).answerSheets.map(sheet => [sheet.answerer, sheet.version]);
    // 重い観点（配備先と実行の権限）の非機能に結ぶ未決（ISS-09・ISS-58）を重い問いとして聞くようになったので、この 2 件を持つ IT の用紙だけ
    // 版が変わる。ほかの 4 人の用紙の版は、直す前の値のまま。
    const expectedSheets = FIXTURE_SHEET_VERSIONS_BEFORE[`tier${tier}`].sheets.map(([answerer, version]) => [answerer, answerer === 'IT' ? 'a9b094cde3d2' : version]);
    assert.deepEqual(sheets, expectedSheets, `段 ${tier} の回答用紙の版`);
    const result = await checkRequirementSet(dir, { tier });
    // 材料には表示のファイルが無いので、作る表示の数だけ views-differ が出る。その数は図と頁の作りで変わるので比べず、ほかの失敗が無い事を見る。
    const { 'views-differ': missingViews, ...otherErrors } = countBy(result.errors);
    assert.ok(missingViews > 0, `段 ${tier}: 表示の無い材料`);
    assert.deepEqual(otherErrors, FIXTURE_SHEET_VERSIONS_BEFORE[`tier${tier}`].errors, `段 ${tier} の点検の失敗（表示の作り直しを除く）`);
    assert.deepEqual(countBy(result.notices), FIXTURE_SHEET_VERSIONS_BEFORE[`tier${tier}`].notices, `段 ${tier} の点検の知らせ`);
  }
});

// 前の版で展開した組の形に戻す: 観点の行を雛形のまま（重い行は未決の列に ISS だけ）にし、22 の対応の表の節を消す。
async function asExpandedByPreviousVersion(root) {
  const overall = await read(root, '02-全体に関わること.md');
  const reverted = overall.replace(new RegExp(`^\\| (${NON_FUNCTIONAL_ASPECTS.join('|')}) \\| NF-\\d+ \\| \\1 \\| (?:未確定)? *\\| 依頼した人 \\| AI の提案 \\| (?:提案|未決) \\| ([^|\\n]*) \\|$`, 'gm'),
    (_, aspect, issue) => `| 未確定 | 未確定 | ${aspect} | 未確定 | 未確定 | 未確定 | 未確定 | ${issue === '—' ? '未確定' : issue} |`);
  assert.equal((reverted.match(/^\| 未確定 \| 未確定 \| [^|]+ \| 未確定 \| 未確定 \| 未確定 \| 未確定 \|/gm) ?? []).length, 12);
  await write(root, '02-全体に関わること.md', reverted);
  const data = await read(root, '22-データ.md');
  const start = data.indexOf('## 機能とデータの対応'), end = data.indexOf('## データの例');
  assert.ok(start >= 0 && end > start);
  await write(root, '22-データ.md', data.slice(0, start) + data.slice(end));
}

// 比べる力の限り: 手で書く側の 12 行は、道具が置く行と同じ文字列を試験が書き戻した物（実物の AI の書き方そのものではない）。
// 見ているのは「前の版の組に、同じ行を手で書いても同じ結果になる」事。既存の組が変わらない根拠は、上の fixture の版の比べと、読む側を変えていない事。
test('AC-4: 前の版で展開してまだ埋めていない組に、道具が置くのと同じ 12 行と対応の表を手で書いても、道具が行を置いた組と同じ回答用紙の版・同じ承認の止めになる', async t => {
  const status = async (root, unit) => { const { path, ...rest } = await requirementApprovalStatus(root, `${SET}/${unit}`); return rest; };
  // 直した後: 道具が置いた行に、中身だけを書く。
  const rootNew = await project(t);
  await expanded(rootNew);
  const idsNew = await takeIds(rootNew);
  const filledNew = await fillContent(rootNew, idsNew);
  await writeRequirementViews(join(rootNew, SET), { tier: 2 });
  // 直す前: 雛形のままの 12 行を AI が全部の列で書き（実際の AI の文書が点検を通った形）、対応の表を足してから、同じ中身を書く。
  const rootOld = await project(t);
  await expanded(rootOld);
  await asExpandedByPreviousVersion(rootOld);
  // 前の版で展開した組の展開の直後: 12 観点の全部が覆われていない（直す前と同じ止め）。
  assert.equal((await errorsOf(rootOld)).filter(entry => entry.code === 'non-functional-aspect-uncovered').length, 12);
  let number = 0;
  const overall = (await read(rootOld, '02-全体に関わること.md')).replace(/^\| 未確定 \| 未確定 \| ([^|]+) \| 未確定 \| 未確定 \| 未確定 \| 未確定 \| ([^|]+) \|$/gm, (_, aspect, issue) => {
    number += 1;
    const id = `NF-${String(number).padStart(2, '0')}`;
    return HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect) ? `| ${aspect} | ${id} | ${aspect} |  | 依頼した人 | AI の提案 | 未決 | ${issue.trim()} |` : `| ${aspect} | ${id} | ${aspect} | 未確定 | 依頼した人 | AI の提案 | 提案 | — |`;
  });
  assert.equal(number, 12);
  await write(rootOld, '02-全体に関わること.md', overall);
  const data = await read(rootOld, '22-データ.md');
  await write(rootOld, '22-データ.md', data.replace('## データの例', '## 機能とデータの対応\n\n| 機能 | 未確定 |\n|---|---|\n| 未確定 | 未確定 |\n\n## データの例'));
  const filledOld = await fillContent(rootOld, idsNew);
  await writeRequirementViews(join(rootOld, SET), { tier: 2 });
  assert.deepEqual(await errorsOf(rootOld), []);
  assert.deepEqual(await errorsOf(rootNew), []);
  const [sheetNew, sheetOld] = [await sheetOf(rootNew), await sheetOf(rootOld)];
  assert.equal(sheetNew.sheet.version, sheetOld.sheet.version, '回答用紙の版は同じ');
  assert.deepEqual(sheetNew.data.qs.map(question => [question.id, question.heavy]), sheetOld.data.qs.map(question => [question.id, question.heavy]), '人の画面の問いは同じ');
  assert.deepEqual(sheetNew.data.ai.map(row => [row.id, row.markable]), sheetOld.data.ai.map(row => [row.id, row.markable]), '「AI が足したこと」の行と印は同じ');
  assert.deepEqual(await status(rootNew, filledNew.unit), await status(rootOld, filledOld.unit), '承認の止めは同じ');
});

test('AC-4: 前の版で展開してまだ埋めていない組（観点の行が雛形のまま）でも、試験の助けと点検は今までどおり動き、2 件目の依頼の展開は 02-全体に関わること を変えない', async t => {
  const root = await project(t);
  await expanded(root);
  await asExpandedByPreviousVersion(root);
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  const overall = await read(root, '02-全体に関わること.md');
  assert.equal((overall.match(/^\| [^|]+の扱い \| NF-\d+ \|/gm) ?? []).length, 12, '雛形のままの観点の行も、助けが埋める');
  assert.ok(!(await errorsOf(root)).some(entry => AI_FILL_CODES.includes(entry.code)), 'AI が埋める物は残らない');
  // 2 件目の依頼（別の題）の展開: 既に未決の行がある組なので、観点の行・番号の記録の NF に触らない。
  const nf = JSON.parse(await read(root, '番号の記録.json')).highest.NF;
  await expanded(root, '月次の出力');
  assert.equal(await read(root, '02-全体に関わること.md'), overall, '02-全体に関わること は変わらない');
  assert.equal(JSON.parse(await read(root, '番号の記録.json')).highest.NF, nf, 'NF の番号を採り直さない');
});

test('AC-5: 手順書 define-work は 63,338 バイト以下で、番号を 1 回で採る形（--kinds）と、回答の画面を道具の tell で渡す事を言う', async () => {
  const bytes = await readFile(join(repository, 'harness/skills/define-work/SKILL.md'));
  assert.ok(bytes.length <= 63338, `define-work の SKILL.md は ${bytes.length} バイト（上限 63,338）`);
  const text = bytes.toString('utf8');
  assert.match(text, /requirements id --kinds /);
  assert.match(text, /AI は board を起動しない/);
});

// ---- 道具が立てた承認を止める未決は、「止めるにした軽い未決」に数えない ----
// 展開が立てる承認を止める未決（重い非機能の観点・骨子の未決・重い依頼の問い）は、道具が重いと決めて止めにした問いで、AI は行を直さない。
// 知らせ（light-issue-stopping）と承認の 1 枚の「承認を止めるにした軽い未決」は、AI が自分で止めるにした軽い未決だけを数える。
const lightStopOf = async root => {
  const result = await checkRequirementSet(join(root, SET), { tier: 2 });
  const views = renderRequirementViews(await readRequirementSources(join(root, SET)), { tier: 2 });
  const sheetName = [...views.keys()].find(name => /^承認の1枚-.*\.md$/.test(name));
  return {
    notices: result.notices.filter(entry => entry.code === 'light-issue-stopping').map(entry => entry.id),
    lightStopping: result.approval.flatMap(entry => entry.lightStopping),
    stopping: result.approval.flatMap(entry => entry.stopping),
    line: views.get(sheetName).split('\n').find(line => line.includes('承認を止めるにした軽い未決')) ?? null,
  };
};
const issueIdOf = (text, pattern) => new RegExp(`^\\| ${pattern}[^|\\n]* \\| (ISS-\\d+) \\|`, 'm').exec(text)?.[1];
const BRIEF_UNKNOWNS = { answers: { 'B-01': '営業責任者が地域別の売上の落ち込みに早く気づけるようにする', 'B-02': '営業責任者 3 人が毎週月曜の会議の前に使う', 'B-03': '今回は売上を見るだけにする' }, extra: [{ item: 'データ', answer: '分からない', ask: '情報システムの担当' }] };

test('展開の直後の組: 道具が立てた承認を止める未決（重い観点 6 件・骨子の未決）は、知らせ light-issue-stopping と承認の 1 枚の「承認を止めるにした軽い未決」に出ない。承認を止める事は変わらない', async t => {
  const root = await project(t);
  await createThroughBrief(root, { title: TITLE, summary: `${TITLE}のアプリを作りたい。`, workload: ['api'], tier: '2' }, BRIEF_UNKNOWNS);
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const issues = await read(root, '30-未決.md');
  const overall = await read(root, '02-全体に関わること.md');
  const aspectIssues = HEAVY_NON_FUNCTIONAL_ASPECTS.map(aspect => new RegExp(`^\\| ${aspect} \\| NF-\\d+ \\|.*\\| (ISS-\\d+) \\|$`, 'm').exec(overall)[1]);
  const briefIssues = [...issues.matchAll(/^\| [^|\n]*（骨子の未決） \| (ISS-\d+) \| 止める（/gm)].map(match => match[1]);
  assert.equal(aspectIssues.length, 6);
  assert.ok(briefIssues.length >= 1, '骨子の未決の行が立っている（空振りでない）');
  const found = await lightStopOf(root);
  assert.deepEqual(found.notices, [], `知らせ light-issue-stopping は 0 件（出た物: ${found.notices.join('、')}）`);
  assert.deepEqual(found.lightStopping, [], `lightStopping は 0 件（出た物: ${found.lightStopping.join('、')}）`);
  assert.equal(found.line, null, `承認の 1 枚に行が出ない（${found.line}）`);
  // 止める事は変わらない: 道具が立てた未決は全部、承認を止める物に残る。
  for (const id of [...aspectIssues, ...briefIssues]) assert.ok(found.stopping.includes(id), `${id} は承認を止める物に残る`);
});

test('骨子を通らずに作った組の、重い依頼の問い（目的・範囲）の未決も、「承認を止めるにした軽い未決」に出ない', async t => {
  const root = await project(t);
  await createIntake(root, { title: TITLE, summary: `${TITLE}のアプリを作りたい。`, workload: ['api'], tier: '2' });
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const issues = await read(root, '30-未決.md');
  const heavyQuestions = [issueIdOf(issues, '依頼の目的: '), issueIdOf(issues, '依頼の範囲: ')];
  assert.ok(heavyQuestions.every(Boolean), '目的と範囲の未決の行が立っている（空振りでない）');
  const found = await lightStopOf(root);
  assert.deepEqual(found.notices, [], `知らせは 0 件（出た物: ${found.notices.join('、')}）`);
  assert.deepEqual(found.lightStopping, []);
  assert.equal(found.line, null);
  for (const id of heavyQuestions) assert.ok(found.stopping.includes(id), `${id} は承認を止める物に残る`);
  // 道具が「止めない」で立てた軽い依頼の問いを、AI が「止める」に変えた時は出る（依頼の問いの印だけでは外さない）。
  const light = /^\| [^|\n]*（依頼の問い） \| (ISS-\d+) \| 止めない \|/m.exec(issues);
  assert.ok(light, '軽い依頼の問いの行がある');
  await write(root, '30-未決.md', issues.replace(light[0], light[0].replace('| 止めない |', `| 止める（${TITLE}） |`)));
  await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.deepEqual((await lightStopOf(root)).notices, [light[1]]);
});

test('AI が足した軽い未決を「止める（まとまり）」にした時は、今までどおり 1 件と出る。重い観点の行の「未決」の指し先を外した未決と、道具の印の無い行も、軽いなら出る', async t => {
  const root = await project(t);
  await createThroughBrief(root, { title: TITLE, summary: `${TITLE}のアプリを作りたい。`, workload: ['api'], tier: '2' }, BRIEF_UNKNOWNS);
  const issues = await read(root, '30-未決.md');
  const { ids } = await allocateRequirementIds(root, { kinds: 'ISS=1' });
  const [added] = ids.ISS;
  await write(root, '30-未決.md', issues.replace(/(\n\| [^\n]*（骨子の未決）[^\n]*\n)/, `$1| 一覧の並びの順 | ${added} | 止める（${TITLE}） | 戻せる | ${ASKER} | 作る前 | 探しにくい | A: 古い順 B: 新しい順 | ${ASKER} | A。いつもの順 | 作る前 | — | 未決 |\n`));
  assert.ok((await read(root, '30-未決.md')).includes(`| ${added} | 止める（${TITLE}） |`), '軽い未決の行を足せている');
  // 足した未決を、軽い観点「量」の行の「未決」の列から指す（軽い観点の行が指しても、道具の重い問いにはならない）。
  const before = await read(root, '02-全体に関わること.md');
  const volume = /^\| 量 \| NF-\d+ \| 量 \|.*\| — \|$/m.exec(before);
  await write(root, '02-全体に関わること.md', before.replace(volume[0], volume[0].replace(/\| — \|$/, `| ${added} |`)));
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const one = await lightStopOf(root);
  assert.deepEqual(one.notices, [added]);
  assert.deepEqual(one.lightStopping, [added]);
  assert.ok(one.line?.startsWith(`- 承認を止めるにした軽い未決: 1 件（${added}。`) || one.line?.includes(`承認を止めるにした軽い未決: 1 件（${added}。`), one.line);
  // 重い観点「権限」の行の「未決」の指し先を外すと、その未決は道具の重い観点に結ばない軽い未決になり、知らせに出る。
  const overall = await read(root, '02-全体に関わること.md');
  const permission = /^\| 権限 \| NF-\d+ \|.*\| (ISS-\d+) \|$/m.exec(overall);
  // 外した ID を値の欄に書くと、重い観点の行に 1 段で結ぶ未決のままなので重く（permission-privacy）、軽い未決には数えない。
  await write(root, '02-全体に関わること.md', overall.replace(permission[0], permission[0].replace(/\| ISS-\d+ \|$/, '| — |').replace('| 権限 |  |', `| 権限 | ${permission[1]} の答えで決める |`)));
  assert.ok((await read(root, '02-全体に関わること.md')).includes(`| 権限 | ${permission[1]} の答えで決める |`));
  await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.deepEqual((await lightStopOf(root)).notices, [added], '値の欄から指す未決は、重い観点に結ぶので軽いと数えない');
  // 値の欄からも指さない時（どこからも重い観点の行に結ばない時）は、軽い未決になる。
  await write(root, '02-全体に関わること.md', overall.replace(permission[0], permission[0].replace(/\| ISS-\d+ \|$/, '| — |').replace('| 権限 |  |', '| 権限 | 答えで決める |')));
  assert.ok((await read(root, '02-全体に関わること.md')).includes('| 権限 | 答えで決める |'));
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const two = await lightStopOf(root);
  assert.deepEqual(two.notices, [permission[1], added].sort(), '指し先を外した未決が増える');
  assert.deepEqual(two.lightStopping, [permission[1], added].sort());
  // 骨子の未決の行から道具の印を外した行（AI が書き換えた形）も、軽いなら出る。
  const marked = await read(root, '30-未決.md');
  const brief = /^\| [^|\n]*（骨子の未決） \| (ISS-\d+) \|/m.exec(marked);
  await write(root, '30-未決.md', marked.replace(brief[0], brief[0].replace('（骨子の未決）', '')));
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const three = await lightStopOf(root);
  assert.ok(three.notices.includes(brief[1]) && three.notices.length === 3, three.notices.join('、'));
});
