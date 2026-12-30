// 形 3 の要件の正本の組の点検（tools/lib/requirements-checks.mjs）と重さ（tools/lib/requirements-weight.mjs）の試験。
// 試験の材料は tests/fixtures/requirements-v3/（架空の商品管理アプリの正本の組。誤りの無い組）。
// 誤りは、材料の写しの文字列を 1 か所だけ置き換えて入れる。ファイルには書かない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECK_ERROR_CODES, CHECK_NOTICE_CODES, checkRequirements, hasScreenAnswer, requirementCriticality, templateGaps } from '../tools/lib/requirements-checks.mjs';
import { EXISTING_DATA_PLACE_EXAMPLE, existingDataPlace } from '../tools/lib/requirements-checks.mjs';
import { INTAKE_FILL, WRITING_FORMS } from '../tools/lib/requirements-next-steps.mjs';
import { ANSWER_IMPORT_ERROR_CODES, ANSWER_IMPORT_RECORD_SCHEMA_VERSION, answerImportSections, checkAnswerImports } from '../tools/lib/requirements-checks.mjs';
import { parseRequirementSet, parseRespondent } from '../tools/lib/requirements-model.mjs';
import { ISSUE_WEIGHT_REASONS, ROW_WEIGHT_REASONS, isAiAdded, isMigrationSource, issueWeight, rowWeight } from '../tools/lib/requirements-weight.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');

// 材料の md を [{ path, text }] で読む（番号の記録.json は渡さない）。
async function fixtureSources(directory = FIXTURES, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await fixtureSources(join(directory, entry.name), path));
    else if (entry.name.endsWith('.md')) found.push({ path, text: await readFile(join(directory, entry.name), 'utf8') });
  }
  return found;
}
const SOURCES = await fixtureSources();
// 1 つの文書の文字列を 1 か所だけ置き換えた写し。置き換え元が無いか 2 か所以上あれば止める（試験が黙って空振りしないため）。
function broken(path, from, to, sources = SOURCES) {
  return sources.map(source => {
    if (source.path !== path) return source;
    assert.equal(source.text.split(from).length - 1, 1, `${path} に「${from}」がちょうど 1 か所ある`);
    return { path, text: source.text.replace(from, to) };
  });
}
const check = (sources, tier = 3) => checkRequirements({ files: sources, model: parseRequirementSet(sources), tier });
const codes = entries => [...new Set(entries.map(entry => entry.code))].sort();

test('誤りの無い材料: 段 2 と段 3 のどちらでも失敗 0 件。知らせの 3 つのうち、試作を見ての未決と確かめていない軽い前提は出る', () => {
  for (const tier of [2, 3]) {
    const { errors, notices } = check(SOURCES, tier);
    assert.deepEqual(errors, [], `段 ${tier}: ${JSON.stringify(errors.slice(0, 5), null, 1)}`);
    assert.ok(notices.some(entry => entry.code === 'issue-after-prototype' && entry.id === 'ISS-24'));
    assert.ok(notices.some(entry => entry.code === 'unconfirmed-light-assumption'));
    for (const entry of notices) assert.ok(CHECK_NOTICE_CODES.includes(entry.code), entry.code);
  }
});

test('点検の結果の要素は { code, document, line, id, detail } の形で、段は 2 か 3 だけを受ける', () => {
  const { notices } = check(SOURCES);
  for (const entry of notices) assert.deepEqual(Object.keys(entry), ['code', 'document', 'line', 'id', 'detail']);
  const model = parseRequirementSet(SOURCES);
  for (const tier of [1, 4, '3', undefined, null]) assert.throws(() => checkRequirements({ files: SOURCES, model, tier }), RangeError, String(tier));
});

// 失敗にする行ごとに、1 か所だけ誤りを入れる（段 3 で点検する）。
const CASES = [
  ['duplicate-id', '10-商品の管理.md', '| 単価は 0 以上。税抜で持つ | BR-11 |', '| 商品コードは英数字だけ | BR-08 | REQ-01 | 提案 | AI の提案 | — | 理由 |\n| 単価は 0 以上。税抜で持つ | BR-11 |'],
  ['undefined-reference', '23-用語.md', '| 商品（DATA-01） |', '| 商品（DATA-99） |'],
  ['form3-grammar', '23-用語.md', '- 新しい言葉が出たら、', '- REQ-01 新しい言葉が出たら、'],
  ['undecided-without-issue', '21-機能と画面.md', '| FN-07 | REQ-11 | × | × | ○ |', '| FN-07 | REQ-11 | × | 確認中 | ○ |'],
  ['ai-proposal-agreed', '10-商品の管理.md', '| BR-08 | REQ-01 | 提案 | AI の提案 |', '| BR-08 | REQ-01 | 合意 | AI の提案 |'],
  ['issue-without-decider', '30-未決.md', '| 管理者 | 管理者と倉庫担当が在庫数を修正でき', '| — | 管理者と倉庫担当が在庫数を修正でき'],
  ['requirement-without-function', '21-機能と画面.md', '| FN-02 | REQ-04 |', '| FN-02 | REQ-01 |'],
  ['function-without-requirement', '21-機能と画面.md', '| FN-14 | REQ-05, REQ-07 |', '| FN-14 | — |'],
  ['screen-without-function', '21-機能と画面.md', '| UI-09 | FN-11 |', '| UI-09 | — |'],
  ['data-without-function', '22-データ.md', '| 発送の登録（FN-06） | 直 |  | 直 | 読 | 作 |', '| 発送の登録（FN-06） | 直 |  | 直 | 読 | 読 |'],
  ['requirement-without-acceptance', '10-商品の管理.md', '計測。（要求: REQ-04）', '計測。（要求: REQ-01）'],
  ['rule-without-acceptance', '10-月次の売上一覧.md', '（要求: REQ-12）（決まり: BR-15）', '（要求: REQ-12）'],
  ['heavy-issue-not-stopping', '30-未決.md', '| ISS-01 | 止める（商品の管理） |', '| ISS-01 | 止めない |'],
  ['answer-not-reflected', '01-回答の記録.md', 'あり。月次の売上の「売上」をいつ計上するか（受付日か発送日か）は未定。', '発送日の月で入れる。'],
  ['unknown-unit-in-approval', '30-未決.md', '| ISS-10 | 止める（発送の登録） |', '| ISS-10 | 止める（発送） |'],
  ['unknown-answerer', '30-未決.md', '| ISS-03 | 止める（注文の受付） | 戻せる | 受注担当 |', '| ISS-03 | 止める（注文の受付） | 戻せる | 受注担当（営業とも） |'],
  ['template-row-left', '02-全体に関わること.md', '| 操作の記録は管理者だけが見られ、どの役割も変更・削除できない | BR-21 |', '| 未確定 | BR-21 |'],
  ['non-functional-aspect-uncovered', '02-全体に関わること.md', '| AC-42 | — | 鮮度 |', '| AC-42 | — | — |'],
  ['heavy-aspect-provisional', '02-全体に関わること.md', '| 未定（ISS-13 で決める。候補は 1 年・3 年・7 年） |', '| 3 年 |'],
  // 要求の文書の組（REQ-10 を表の行から要求の文書へ移した組）で 1 か所だけ誤りを入れる。
  ['requirement-unit-invalid', () => movedRequirement({ unit: '発送' })],
  ['requirement-function-mismatch', () => movedRequirement({ functions: 'FN-06' })],
  // 目的と範囲の文書（part: 製品）を、前の名前でもう 1 本置く（ID の定義が重ならないよう、ID の行を持たない写し）。
  ['product-duplicate', () => [...SOURCES, { path: '00-製品.md', text: SOURCES.find(source => source.path === '00-目的と範囲.md').text.split('\n').filter(line => !/\b[A-Z]+-\d+\b/.test(line)).join('\n') }]],
];

// まとまり「発送の登録」の要求 REQ-10 と受入条件 AC-20 を、表の行から要求の文書（要求/REQ-10-….md）へ移した組。
// unit は要求の文書の まとまり の欄、functions は 機能 の欄（21 の FN-05 の行は REQ-10 を指したまま）。
const MOVED_UNIT = '10-発送の登録.md';
const MOVED_ROW = '| 受付から日数がたっても発送されていない注文が目立つ | REQ-10 | 機能 | 重要 | 1 | 提案 | AI の提案 | G-02 | ISS-48 | 発送漏れに気づけるようにする |\n';
function movedRequirement({ unit = '発送の登録', functions = 'FN-05', sources = SOURCES } = {}) {
  const acLine = sources.find(source => source.path === MOVED_UNIT).text.split('\n').find(line => line.startsWith('- AC-20: '));
  const moved = sources.map(source => (source.path === MOVED_UNIT ? { path: MOVED_UNIT, text: source.text.replace(MOVED_ROW, '').replace(`${acLine}\n`, '') } : source));
  assert.notEqual(moved.find(source => source.path === MOVED_UNIT).text, sources.find(source => source.path === MOVED_UNIT).text);
  const fields = ['doc_format: 3', 'part: 要求', 'id: REQ-10', `まとまり: ${unit}`, '種類: 機能', '目標: G-02', '出どころ: AI の提案', '状態: 提案', '優先度: 重要', '未決: ISS-48', '答える人: 倉庫担当', ...(functions === null ? [] : [`機能: ${functions}`])];
  const text = ['---', ...fields, '---', '', '# 受付から日数がたっても発送されていない注文が目立つ', '', '## 説明', '', '発送漏れに気づけるようにする。', '',
    '## 業務での使われ方', '', '| 場面 | 誰が | 何をする |', '|---|---|---|', '| 発送漏れに気づく | 倉庫担当 | 受付から 3 営業日を過ぎた注文の印を見て、先に確かめる |', '', '## 受入条件', '', acLine, ''].join('\n');
  return [...moved, { path: '要求/REQ-10-発送されていない注文が目立つ.md', text }];
}

test('非機能の観点（AC-08）: 「該当なし」に理由が無い・値が未確定・行が無い観点は覆っていない。理由つきの「該当なし」と未決の ID は覆う', () => {
  const NF28 = '| 注文を保存するとすぐ月次の売上に入る（注文と同じデータを読む） |';
  const uncovered = sources => check(sources).errors.filter(entry => entry.code === 'non-functional-aspect-uncovered').map(entry => entry.detail.match(/観点「(.+?)」/)[1]);
  assert.deepEqual(uncovered(SOURCES), []);
  assert.deepEqual(uncovered(broken('02-全体に関わること.md', NF28, '| 該当なし |')), ['鮮度'], '理由の無い「該当なし」');
  assert.deepEqual(uncovered(broken('02-全体に関わること.md', NF28, '| 該当なし（） |')), ['鮮度'], '括弧の中が空の「該当なし」');
  assert.deepEqual(uncovered(broken('02-全体に関わること.md', NF28, '| 未確定 |')), ['鮮度'], '値が雛形の印のまま');
  assert.deepEqual(uncovered(broken('02-全体に関わること.md', NF28, '| 該当なし（売上は月次でしか見ない） |')), [], '理由つきの「該当なし」');
  assert.deepEqual(uncovered(broken('02-全体に関わること.md', '| AC-42 | — | 鮮度 |', '| AC-42 | ISS-13 | 鮮度 |', broken('02-全体に関わること.md', NF28, '| 未定 |'))), [], '値が未定でも未決の ID を持てば覆う');
  // 重い観点の未決の行（値が空）は仮の答えにならない。値を置くと失敗し、合意（人の答え）なら通る。
  const heavy = sources => check(sources).errors.filter(entry => entry.code === 'heavy-aspect-provisional').map(entry => entry.id);
  const provisional = broken('02-全体に関わること.md', '| 未定（ISS-13 で決める。候補は 1 年・3 年・7 年） |', '| 3 年 |');
  assert.deepEqual(heavy(provisional), ['NF-14']);
  assert.deepEqual(heavy(broken('02-全体に関わること.md', '| 3 年 | 依頼者 | 提案 | AI の提案 |', '| 3 年 | 依頼者 | 合意 | Q-03 |', provisional)), [], '人の答えの値は仮の答えでない');
  // 重い観点（権限）の行を AI が「該当なし（理由）」にしたのも仮の答え。人が答えた「該当なし（理由）」は止めない。
  const NF19 = '| 使える人 | NF-19 | セキュリティ | 社内の 8 人だけ。会社のアカウントでログインする | IT | 合意待ち | Q-03。ログインの形は AI の提案 | REQ-17 | AC-30 | ISS-32 | 権限 |';
  const aiNotApplicable = broken('02-全体に関わること.md', NF19, '| 使える人 | NF-19 | セキュリティ | 該当なし（社内向けなので全員が見てよい） | IT | 提案 | AI の提案 | REQ-17 | AC-30 | — | 権限 |');
  assert.deepEqual(heavy(aiNotApplicable), ['NF-19'], 'AI の「該当なし」は重い観点の仮の答え');
  assert.deepEqual(uncovered(aiNotApplicable), [], '覆ってはいる（覆っていない観点には数えない）');
  assert.deepEqual(templateGaps(parseRequirementSet(aiNotApplicable)).heavyAspectProvisional.map(entry => entry.id), ['NF-19'], '承認の止めにも数える');
  const humanNotApplicable = broken('02-全体に関わること.md', NF19, '| 使える人 | NF-19 | セキュリティ | 該当なし（社内向けなので全員が見てよい） | IT | 合意 | Q-03 | REQ-17 | AC-30 | — | 権限 |');
  assert.deepEqual(heavy(humanNotApplicable), [], '人が答えた「該当なし」は止めない');
  // 軽い観点（鮮度）の AI の「該当なし（理由）」は仮の答えに数えない（重い観点だけ）。
  assert.deepEqual(heavy(broken('02-全体に関わること.md', '| 注文を保存するとすぐ月次の売上に入る（注文と同じデータを読む） |', '| 該当なし（売上は月次でしか見ない） |')), []);
  // 観点の列の無い非機能の表（0.22.0 までの組）は、12 の観点の全部を覆っていないと数える。
  const old = SOURCES.map(source => (source.path === '02-全体に関わること.md' ? { ...source, text: source.text.replace(/ 観点 \|\n/, ' 備考 |\n') } : source));
  assert.equal(uncovered(old).length, 12);
});

test('失敗にする code ごとに 1 つずつ誤りを入れると、その code だけが 1 件以上出る', () => {
  assert.deepEqual(CASES.map(([code]) => code).sort(), [...CHECK_ERROR_CODES].sort(), '全部の code に試験がある');
  for (const [code, path, from, to] of CASES) {
    const { errors } = check(typeof path === 'function' ? path() : broken(path, from, to));
    assert.ok(errors.some(entry => entry.code === code), `${code} が出ない`);
    assert.deepEqual(codes(errors), [code], `${code} のほかの失敗が出た: ${JSON.stringify(errors.filter(entry => entry.code !== code).slice(0, 3))}`);
  }
});

test('answer-not-reflected の未決・例の側の失敗は、文書と行が組になって直す行（未決・例の行）を指し、答えの行は文に添える', () => {
  const lineOf = (sources, path, needle) => sources.find(source => source.path === path).text.split(/\r?\n/).findIndex(text => text.includes(needle)) + 1;
  // 未決の側: Q-07 の決まった答えがあるのに、ISS-04 が開いたまま。
  const issueCase = broken('01-回答の記録.md', 'あり。月次の売上の「売上」をいつ計上するか（受付日か発送日か）は未定。', '発送日の月で入れる。');
  const [issueEntry] = check(issueCase).errors.filter(entry => entry.code === 'answer-not-reflected');
  assert.deepEqual([issueEntry.document, issueEntry.line, issueEntry.id], ['30-未決.md', lineOf(issueCase, '30-未決.md', '| ISS-04 |'), 'Q-07'], '未決の文書と未決の行');
  assert.ok(issueEntry.detail.includes(`回答の記録 01-回答の記録.md の ${lineOf(issueCase, '01-回答の記録.md', '| Q-07 |')} 行目の答え`), issueEntry.detail);
  // 例の側: EX-03 の決まった答えがあるのに、例の人の答えが空。
  const qRow = '| 正解が未確定な部分（指標の定義・画面の切り口・Genie の答え）はありますか。あれば、どれか。 | Q-07 |';
  const exampleCase = broken('01-回答の記録.md', qRow, `| 発送日はどちらか | EX-03 | A: 発送日は 12 月 31 日 | 倉庫担当 | — |\n${qRow}`);
  const exampleEntries = check(exampleCase).errors.filter(entry => entry.code === 'answer-not-reflected' && /例 EX-03/.test(entry.detail));
  assert.equal(exampleEntries.length, 1);
  const [exampleEntry] = exampleEntries;
  assert.deepEqual([exampleEntry.document, exampleEntry.line, exampleEntry.id], ['24-確かめる例.md', lineOf(exampleCase, '24-確かめる例.md', '| EX-03 |'), 'EX-03'], '例の文書と例の行');
  assert.ok(exampleEntry.detail.includes(`回答の記録 01-回答の記録.md の ${lineOf(exampleCase, '01-回答の記録.md', '| EX-03 |')} 行目の答え`), exampleEntry.detail);
});

test('答える人の列の括弧の中に括弧があっても、終わりの括弧を入れ子で外して名前を読む（unknown-answerer にしない）', () => {
  const from = '| ISS-03 | 止める（注文の受付） | 戻せる | 受注担当 |';
  const nested = '受注担当（管理者が書き出し 23dd1033651e で「受注担当（注文の入力の人）に聞いて」）';
  const sources = broken('30-未決.md', from, `| ISS-03 | 止める（注文の受付） | 戻せる | ${nested} |`);
  assert.deepEqual(check(sources).errors, []);
  const issue = parseRequirementSet(sources).issues.find(row => row.id === 'ISS-03');
  assert.deepEqual([issue.answerer.name, issue.answerer.note, issue.answerer.consult], ['受注担当', '管理者が書き出し 23dd1033651e で「受注担当（注文の入力の人）に聞いて」', []]);
  // 雛形の注記の例（括弧の中に括弧の無い形）と、半角の括弧の入れ子も同じに読む。
  for (const [text, name] of [['部長（総務担当が書き出し 23dd1033651e で「ほかの人に聞く」）', '部長'], ['受注担当(管理者が「受注担当(入力)に聞いて」)', '受注担当']]) {
    assert.equal(parseRespondent(text).name, name, text);
  }
  // 相談先の形（「…とも」）と、閉じていない括弧は今までどおり。
  assert.deepEqual(parseRespondent('倉庫担当（経理とも）').consult, ['経理']);
  assert.equal(parseRespondent('受注担当）').name, '受注担当）');
});

test('決まっていない語: 出どころの列の「仮定」と、未決の文書の中は見ない。開いている未決を指す行は通る', () => {
  // 出どころの列（業務の決まり BR-03 の行。未決の列は —）。
  assert.deepEqual(check(broken('10-発送の登録.md', '| BR-03 | REQ-09 | 提案 | AI の提案 |', '| BR-03 | REQ-09 | 提案 | 仮定 |')).errors.map(entry => entry.code), []);
  // 決まった未決だけを指す行は通らない。
  const decided = broken('30-未決.md', '| 商品の管理の承認の前 | AC-02 | 未決 |', '| 商品の管理の承認の前 | AC-02 | 決定 |');
  const { errors } = check(broken('22-データ.md', '| 取扱終了の後も残す |', '| 未定 |', decided));
  assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['undecided-without-issue', 'DATA-01']]);
});

test('段 2 では、重要・高リスク・データ・権限に結ばない要求の追跡の抜けを失敗にせず、同じ写しを段 3 では失敗にする', () => {
  const row = '| 管理者が売上の一覧を印刷できる | REQ-32 | 機能 | 希望 | 2 | 合意待ち | 依頼 | G-03 | — | 紙で見たい |\n';
  const sources = broken('10-月次の売上一覧.md', '\n## 業務での使われ方', `${row}\n## 業務での使われ方`);
  const model = parseRequirementSet(sources);
  assert.deepEqual(requirementCriticality(model, 'REQ-32'), { critical: false, reasons: [] });
  assert.deepEqual(check(sources, 2).errors, []);
  assert.deepEqual(check(sources, 3).errors.map(entry => [entry.code, entry.id]), [
    ['requirement-without-function', 'REQ-32'], ['requirement-without-acceptance', 'REQ-32'],
  ]);
  // 同じ要求でも、優先度が必須なら段 2 で失敗にする。
  const must = broken('10-月次の売上一覧.md', '\n## 業務での使われ方', `${row.replace('| 希望 |', '| 必須 |')}\n## 業務での使われ方`);
  assert.deepEqual(codes(check(must, 2).errors), ['requirement-without-acceptance', 'requirement-without-function']);
});

test('重要な要求の判定: 必須、重い未決に結ぶ、データを作・直・消する機能に結ぶ、種類が権限・記録・移行など', () => {
  const model = parseRequirementSet(SOURCES);
  assert.deepEqual(requirementCriticality(model, 'REQ-01').reasons, ['must', 'data-write']);
  assert.ok(requirementCriticality(model, 'REQ-15').reasons.includes('sensitive-kind'));
  assert.ok(requirementCriticality(model, 'REQ-28').reasons.length === 0, '希望・拡張性・軽い未決だけの要求は重要でない');
  assert.ok(requirementCriticality(model, 'REQ-10').reasons.includes('heavy-issue'), 'REQ-10 は止める未決 ISS-48 に結ぶ');
});

test('重い未決を「止めない」にすると失敗し、版の列の付いた画面からの答えが回答の記録にあれば通る。重さは承認の列から取らない', () => {
  const stopping = broken('30-未決.md', '| ISS-01 | 止める（商品の管理） |', '| ISS-01 | 止めない |');
  assert.deepEqual(check(stopping).errors.map(entry => [entry.code, entry.id]), [['heavy-issue-not-stopping', 'ISS-01']]);
  // 承認の列を変えても、blocks-start のほかの理由は変わらない。
  const before = issueWeight(parseRequirementSet(SOURCES), 'ISS-01').reasons;
  const after = issueWeight(parseRequirementSet(stopping), 'ISS-01').reasons;
  assert.ok(before.includes('blocks-start') && !after.includes('blocks-start'));
  assert.deepEqual(after, before.filter(reason => reason !== 'blocks-start'));
  assert.ok(after.includes('irreversible'));

  // 画面からの答え（版の列がある回答の記録の行）。答えが「分からない」なら未決は開いたままでよい。
  const screen = '\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 |\n|---|---|---|---|---|---|\n| 注文に使われた商品を削除したい時、どうするか | Q-71 | 分からない | 依頼者 | ISS-01 | 0123456789ab |\n';
  const answered = broken('01-回答の記録.md', '\n## この記録の使い方', `${screen}\n## この記録の使い方`, stopping);
  assert.ok(hasScreenAnswer(parseRequirementSet(answered), 'ISS-01'));
  assert.deepEqual(check(answered).errors, []);
  // 版の列が空の行は、画面からの答えに数えない。
  const unversioned = broken('01-回答の記録.md', '\n## この記録の使い方', `${screen.replace('0123456789ab', '')}\n## この記録の使い方`, stopping);
  assert.deepEqual(codes(check(unversioned).errors), ['heavy-issue-not-stopping']);
  // 今の材料の答え（版の列が無い）は、画面からの答えに数えない。
  assert.equal(hasScreenAnswer(parseRequirementSet(SOURCES), 'ISS-04'), false);
});

test('作る前に決める重い未決の承認の列が「止める（…）」として読めなければ、止めない（…）・空・括弧の無い 止める・決める時が — でも失敗する', () => {
  const heavyRow = '| ISS-01 | 止める（商品の管理） | 戻せない | 依頼者 | 作る前 |';
  const variants = [
    ['止めない', heavyRow.replace('止める（商品の管理）', '止めない')],
    ['止めない（作った後で決める）', heavyRow.replace('止める（商品の管理）', '止めない（作った後で決める）')],
    ['空', heavyRow.replace('止める（商品の管理）', ' ')],
    ['括弧の無い 止める', heavyRow.replace('止める（商品の管理）', '止める')],
    ['決める時が — で止めない', heavyRow.replace('止める（商品の管理）', '止めない').replace('| 作る前 |', '| — |')],
  ];
  for (const [label, row] of variants) {
    const { errors } = check(broken('30-未決.md', heavyRow, row));
    assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['heavy-issue-not-stopping', 'ISS-01']], label);
    assert.match(errors[0].detail, /止める（まとまり名）か止める（全部）として読めない/, label);
  }
  // 軽い未決（ISS-05。作る前・止めない）に同じ置き換えをしても失敗にしない。
  const lightRow = '| ISS-05 | 止めない | 戻せる | 依頼者 | 作る前 |';
  assert.deepEqual(issueWeight(parseRequirementSet(SOURCES), 'ISS-05'), { heavy: false, reasons: [] });
  for (const value of ['止めない（作った後で決める）', ' ', '止める']) {
    assert.deepEqual(check(broken('30-未決.md', lightRow, lightRow.replace('止めない', value))).errors, [], value);
  }
  assert.deepEqual(check(broken('30-未決.md', lightRow, lightRow.replace('| 作る前 |', '| — |'))).errors, [], '決める時が —');
  // 決める時が「試作を見て」「使い始める前」の重い未決は、止めないでも失敗にしない。
  for (const when of ['試作を見て', '使い始める前']) {
    const row = heavyRow.replace('止める（商品の管理）', '止めない').replace('| 作る前 |', `| ${when} |`);
    assert.deepEqual(check(broken('30-未決.md', heavyRow, row)).errors, [], when);
  }
});

test('受入条件の無い要求は、関係の無い軽い未決を指しても除かず、まとまりの承認を止める未決に結ぶ時だけ除いて知らせに出す', () => {
  const withoutAcceptance = broken('10-商品の管理.md', '確かめ方: 自動。（要求: REQ-02）（決まり: BR-06）', '確かめ方: 自動。（決まり: BR-06）');
  const requirementRow = '| 依頼、Q-02、Q-03 | G-03 | — | 名前や単価';
  // 発送の登録の軽い未決（ISS-24。止めない・試作を見て）を指しても、まだ書けないとは数えない。
  const unrelated = broken('10-商品の管理.md', requirementRow, requirementRow.replace('| — |', '| ISS-24 |'), withoutAcceptance);
  assert.deepEqual(check(unrelated).errors.map(entry => [entry.code, entry.id]), [['requirement-without-acceptance', 'REQ-02']]);
  assert.ok(!check(unrelated).notices.some(entry => entry.code === 'acceptance-pending' && entry.id === 'REQ-02'));
  // 同じまとまり（商品の管理）の、行と関係の無い軽い未決（ISS-55。結ぶのは目標 G-03 と REQ-24）を指しても除かない。
  // REQ-02 の直接の隣で未決に結ぶのは目標 G-03 だけで、目標は隣に数えない。
  const sameUnitUnrelated = broken('10-商品の管理.md', requirementRow, requirementRow.replace('| — |', '| ISS-55 |'), withoutAcceptance);
  for (const tier of [2, 3]) {
    const { errors, notices } = check(sameUnitUnrelated, tier);
    assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['requirement-without-acceptance', 'REQ-02']], `段 ${tier}`);
    assert.ok(!notices.some(entry => entry.code === 'acceptance-pending' && entry.id === 'REQ-02'), `段 ${tier}`);
  }
  // 商品の管理の承認を止める未決（ISS-01）を指せば除き、知らせに出す。
  const stopping = broken('10-商品の管理.md', requirementRow, requirementRow.replace('| — |', '| ISS-01 |'), withoutAcceptance);
  for (const tier of [2, 3]) {
    const { errors, notices } = check(stopping, tier);
    assert.deepEqual(errors, [], `段 ${tier}`);
    const pending = notices.filter(entry => entry.code === 'acceptance-pending' && entry.id === 'REQ-02');
    assert.equal(pending.length, 1, `段 ${tier}`);
    assert.match(pending[0].detail, /承認を止める未決: ISS-01/);
  }
  // ほかのまとまりだけを止める未決（ISS-04。止める（月次の売上一覧））では除かない。
  const otherUnit = broken('10-商品の管理.md', requirementRow, requirementRow.replace('| — |', '| ISS-04 |'), withoutAcceptance);
  assert.deepEqual(codes(check(otherUnit).errors), ['requirement-without-acceptance']);
  // 業務の決まりも同じ（BR-15 の受入条件を外し、未決の列に関係の無い軽い未決 ISS-24 を書く）。止める未決 ISS-04 なら除く。
  const ruleRow = '| BR-15 | REQ-11, REQ-12 | 提案 | AI の提案（Q-04 の「合計が一致する」から） | — |';
  const rule = broken('10-月次の売上一覧.md', '（要求: REQ-12）（決まり: BR-15）', '（要求: REQ-12）');
  const ruleUnrelated = broken('10-月次の売上一覧.md', ruleRow, ruleRow.replace('| — |', '| ISS-24 |'), rule);
  assert.deepEqual(check(ruleUnrelated).errors.map(entry => [entry.code, entry.id]), [['rule-without-acceptance', 'BR-15']]);
  const ruleStopping = broken('10-月次の売上一覧.md', ruleRow, ruleRow.replace('| — |', '| ISS-04 |'), rule);
  assert.deepEqual(check(ruleStopping).errors, []);
  assert.ok(check(ruleStopping).notices.some(entry => entry.code === 'acceptance-pending' && entry.id === 'BR-15'));
});

test('誤りの無い材料で除いた受入条件の無い行は、承認を止める未決と、まとまりに結ぶ止めない未決とを分けて知らせに出る', () => {
  const pending = check(SOURCES).notices.filter(entry => entry.code === 'acceptance-pending');
  const byId = Object.fromEntries(pending.map(entry => [entry.id, entry.detail]));
  assert.match(byId['REQ-13'], /承認を止める未決: ISS-02/);
  assert.match(byId['REQ-20'], /承認を止めない未決: ISS-05。この行の受入条件が無いまま、まとまりを承認できる/);
  assert.ok(!Object.hasOwn(byId, 'REQ-01'), '受入条件のある要求は出さない');
});

test('作る前に決める重い未決の 止める（…）が、未決の結ぶまとまりと 1 つも重ならなければ失敗し、重なるか 止める（全部）なら通る', () => {
  // ISS-01 は商品の管理の BR-09・BR-16 に結ぶ、戻せない未決。
  const heavyRow = '| ISS-01 | 止める（商品の管理） |';
  const other = check(broken('30-未決.md', heavyRow, '| ISS-01 | 止める（安全と運用） |'));
  assert.deepEqual(other.errors.map(entry => [entry.code, entry.id]), [['heavy-issue-not-stopping', 'ISS-01']]);
  assert.match(other.errors[0].detail, /止めるまとまり（安全と運用）が、未決が結ぶまとまり（商品の管理）と重ならない/);
  for (const value of ['止める（商品の管理、安全と運用）', '止める（全部）']) {
    assert.deepEqual(check(broken('30-未決.md', heavyRow, `| ISS-01 | ${value} |`)).errors, [], value);
  }
  // まとまりに無い名だけの 止める（…）は unknown-unit-in-approval だけにする（重ならないの失敗を重ねない）。
  assert.deepEqual(codes(check(broken('30-未決.md', heavyRow, '| ISS-01 | 止める（全て） |')).errors), ['unknown-unit-in-approval']);
  // 決める時が「試作を見て」なら、重ならなくても失敗にしない。
  const deferred = broken('30-未決.md', '| ISS-01 | 止める（商品の管理） | 戻せない | 依頼者 | 作る前 |', '| ISS-01 | 止める（安全と運用） | 戻せない | 依頼者 | 試作を見て |');
  assert.deepEqual(check(deferred).errors, []);
});

test('承認の列が読めない開いた未決は、重さによらず知らせに出す（軽い未決は失敗にしないが、承認の 1 枚は止まる）', () => {
  const lightRow = '| ISS-55 | 止めない | 戻せる | 受注担当 | 作る前 |';
  assert.ok(!check(SOURCES).notices.some(entry => entry.code === 'approval-unreadable'), '誤りの無い材料では出ない');
  for (const value of [' ', '止める', '止めない（試作で決める）']) {
    const { errors, notices } = check(broken('30-未決.md', lightRow, lightRow.replace('止めない', value)));
    assert.deepEqual(errors, [], value);
    const unreadable = notices.filter(entry => entry.code === 'approval-unreadable');
    assert.deepEqual(unreadable.map(entry => entry.id), ['ISS-55'], value);
    assert.match(unreadable[0].detail, /まとまり（商品の管理）の承認の 1 枚は承認できない/, value);
  }
  // 重い未決（ISS-01）は失敗と知らせの両方に出る。
  const heavy = check(broken('30-未決.md', '| ISS-01 | 止める（商品の管理） |', '| ISS-01 | 止める |'));
  assert.deepEqual(codes(heavy.errors), ['heavy-issue-not-stopping']);
  assert.ok(heavy.notices.some(entry => entry.code === 'approval-unreadable' && entry.id === 'ISS-01'));
});

test('重さの理由が承認を止めることだけの未決は、「止めない」にしても失敗にしない', () => {
  const model = parseRequirementSet(SOURCES);
  assert.deepEqual(issueWeight(model, 'ISS-36').reasons, ['blocks-start']);
  const sources = broken('30-未決.md', '| ISS-36 | 止める（全部） |', '| ISS-36 | 止めない |');
  assert.deepEqual(issueWeight(parseRequirementSet(sources), 'ISS-36'), { heavy: false, reasons: [] });
  assert.deepEqual(check(sources).errors, []);
});

test('未決の重さ: 理由の code ごとに材料の未決が 1 件以上当たる', () => {
  const model = parseRequirementSet(SOURCES);
  const expected = {
    'irreversible': 'ISS-01', 'multi-unit': 'ISS-18', 'business-rule': 'ISS-15',
    'permission-privacy': 'ISS-19', 'scope': 'ISS-02', 'blocks-start': 'ISS-01',
  };
  assert.deepEqual(Object.keys(expected).sort(), [...ISSUE_WEIGHT_REASONS].sort());
  for (const [reason, id] of Object.entries(expected)) assert.ok(issueWeight(model, id).reasons.includes(reason), `${id}: ${reason}`);
  // 共有の正本の行（全体に関わること）はまとまりに数えない。軽い未決もある。
  assert.deepEqual(issueWeight(model, 'ISS-05'), { heavy: false, reasons: [] });
  assert.throws(() => issueWeight(model, 'ISS-99'), RangeError);
});

test('行の重さ: 業務の決まりは重く、要求は種類と AI が足した機能で、例は決まりと重い未決で決まる', () => {
  const model = parseRequirementSet(SOURCES);
  assert.deepEqual(rowWeight(model, 'BR-01').reasons, ['business-rule']);
  assert.deepEqual(rowWeight(model, 'REQ-13').reasons, ['scope']);
  assert.deepEqual(rowWeight(model, 'REQ-24').reasons, ['irreversible']);
  assert.deepEqual(rowWeight(model, 'REQ-15').reasons, ['permission-privacy']);
  assert.deepEqual(rowWeight(model, 'REQ-05'), { heavy: false, reasons: [] });
  assert.deepEqual(rowWeight(model, 'NF-19').reasons, ['permission-privacy']);
  assert.deepEqual(rowWeight(model, 'NF-01'), { heavy: false, reasons: [] });
  assert.deepEqual(rowWeight(model, 'EX-02').reasons, ['business-rule', 'heavy-issue']);
});

test('行の重さ: 出どころが移行の機能の要求は理由「移行」で重く、範囲・戻せないと混ざらない。業務の決まりは今どおり重く、非機能は出どころだけでは重くならない', () => {
  assert.ok(ROW_WEIGHT_REASONS.includes('migration') && !ISSUE_WEIGHT_REASONS.includes('migration'), '移行は行の重さの理由');
  for (const source of ['移行（第 1 回の 3 行目）', '移行(第 2 回の 10 行目)', '移行']) {
    assert.equal(isMigrationSource(source), true, source);
    assert.equal(isAiAdded(source), true, `${source} は AI の側`);
  }
  for (const source of ['AI の提案', '依頼、移行（第 1 回の 3 行目）', '移行の要求', '仮定', null, '']) assert.equal(isMigrationSource(source), false, String(source));
  // 先頭が「移行（…）」なら、画面の印を書き足した後も移行（半角の括弧も）。括弧の外に人の言葉があれば移行と見ない。
  for (const source of ['移行（第 1 回の 9 行目）。画面の印 0123456789ab', '移行(第 1 回の 9 行目)。画面の印 0123456789ab']) assert.equal(isMigrationSource(source), true, source);
  for (const source of ['移行（第 1 回の 9 行目）。依頼の言葉', '移行（第 1 回の 9 行目）、Q-02', '移行する（第 1 回の 9 行目）']) assert.equal(isMigrationSource(source), false, source);
  let sources = broken('10-注文の受付.md', '| REQ-05 | 機能 | 必須 | 1 | 合意待ち | 依頼、Q-02、Q-03 |', '| REQ-05 | 機能 | 必須 | 1 | 合意待ち | 移行（第 1 回の 3 行目） |');
  sources = broken('10-注文の受付.md', '| REQ-14 | 機能 | 必須 | 1 | 提案 | AI の提案 |', '| REQ-14 | 機能 | 必須 | 1 | 合意待ち | 移行（第 1 回の 4 行目） |', sources);
  sources = broken('10-注文の受付.md', '| BR-06 | REQ-05 | 提案 | AI の提案 |', '| BR-06 | REQ-05 | 合意待ち | 移行（第 1 回の 8 行目） |', sources);
  sources = broken('10-商品の管理.md', '| REQ-24 | 移行 | 必須 | 1 | 提案 | AI の提案（Q-01 の「Excel」と Q-20 の件数から） |', '| REQ-24 | 移行 | 必須 | 1 | 合意待ち | 移行（第 1 回の 2 行目） |', sources);
  sources = broken('02-全体に関わること.md', '| NF-01 | 可用性 | 平日 8 時〜19 時 | 依頼者 | 提案 | AI の提案 |', '| NF-01 | 可用性 | 平日 8 時〜19 時 | 依頼者 | 合意待ち | 移行（第 1 回の 20 行目） |', sources);
  const model = parseRequirementSet(sources);
  // 人の言葉の要求（前は軽い）が、移した後は移行の理由で重い。AI の提案の機能の要求（前は範囲）も、移した後は移行だけ。
  assert.deepEqual(rowWeight(model, 'REQ-05'), { heavy: true, reasons: ['migration'] });
  assert.deepEqual(rowWeight(model, 'REQ-14'), { heavy: true, reasons: ['migration'] });
  // 種類が移行の要求（機能でない）は、今どおり戻せないだけ（出どころの移行と混ざらない）。
  assert.deepEqual(rowWeight(model, 'REQ-24'), { heavy: true, reasons: ['irreversible'] });
  assert.deepEqual(rowWeight(model, 'BR-06'), { heavy: true, reasons: ['business-rule', 'migration'] });
  assert.deepEqual(rowWeight(model, 'NF-01'), { heavy: false, reasons: [] });
  // 移していない行は今どおり。
  assert.deepEqual(rowWeight(model, 'REQ-13').reasons, ['scope']);
  assert.deepEqual(rowWeight(model, 'BR-01').reasons, ['business-rule']);
  // 画面の印を出どころに書き足した後も、重さの理由は移行のまま（範囲に変わらない）。
  sources = broken('10-注文の受付.md', '| 合意待ち | 移行（第 1 回の 3 行目） |', '| 合意待ち | 移行（第 1 回の 3 行目）。画面の印 0123456789ab |', sources);
  sources = broken('10-注文の受付.md', '| 合意待ち | 移行（第 1 回の 8 行目） |', '| 合意待ち | 移行（第 1 回の 8 行目）。画面の印 0123456789ab |', sources);
  const marked = parseRequirementSet(sources);
  assert.equal(marked.definitions['REQ-05'].source, '移行（第 1 回の 3 行目）。画面の印 0123456789ab', '材料の前提: 出どころの後ろに画面の印');
  assert.deepEqual(rowWeight(marked, 'REQ-05'), { heavy: true, reasons: ['migration'] });
  assert.deepEqual(rowWeight(marked, 'BR-06'), { heavy: true, reasons: ['business-rule', 'migration'] });
});

test('知らせ（確かめていない軽い前提・試作を見ての未決・モデルの知らせ・受入条件をまだ書けない行・承認の列が読めない未決）は出ても失敗に入らない', () => {
  // モデルの知らせ: 画面の移り変わりの表の列の名前を変えると、モデルがその表を見つけられない。
  // 承認の列が読めない未決: 軽い未決 ISS-55 の承認の列を括弧の無い 止める にする。
  const sources = broken('30-未決.md', '| ISS-55 | 止めない |', '| ISS-55 | 止める |',
    broken('21-機能と画面.md', '| 操作 | 元の画面 | 行き先の画面 | 条件 | 未決 |', '| 操作 | 元の画面 | 行き先 | 条件 | 未決 |'));
  const { errors, notices } = check(sources);
  assert.deepEqual(errors, []);
  assert.deepEqual(codes(notices), [...CHECK_NOTICE_CODES].sort());
  assert.ok(notices.some(entry => entry.code === 'model-warning' && entry.document === '21-機能と画面.md' && /^screen-transitions-missing/.test(entry.detail)));
  assert.ok(notices.some(entry => entry.code === 'unconfirmed-light-assumption' && entry.id === 'NF-01'));
  assert.ok(!notices.some(entry => entry.code === 'unconfirmed-light-assumption' && entry.id === 'BR-01'), '重い行は軽い前提の知らせに入れない');
  assert.ok(!notices.some(entry => entry.code === 'unconfirmed-light-assumption' && entry.id === 'REQ-05'), '人の言葉の行は入れない');
});

test('同じ入力から 2 回点検すると、結果が JSON で一致する（入力の並びにもよらない）', () => {
  const sources = broken('30-未決.md', '| ISS-01 | 止める（商品の管理） |', '| ISS-01 | 止めない |');
  const first = JSON.stringify(check(sources));
  assert.equal(JSON.stringify(check(sources)), first);
  assert.equal(JSON.stringify(check([...sources].reverse())), first);
});

test('未決の重さ: 6 つの条件ごとに、その条件の元の列を外すと、その理由だけが消える（重さは正本の列から見分ける）', () => {
  // [理由, 未決, 文書, 置き換え元, 置き換え先] … 置き換えは、その理由の元の列だけを変える。
  const cases = [
    ['irreversible', 'ISS-01', [['30-未決.md', '| ISS-01 | 止める（商品の管理） | 戻せない |', '| ISS-01 | 止める（商品の管理） | 戻せる |']]],
    ['multi-unit', 'ISS-45', [['30-未決.md', '| 移行の手順を書く前 | AC-32 | 未決 |', '| 移行の手順を書く前 | — | 未決 |']]],
    ['business-rule', 'ISS-15', [['10-注文の受付.md', '| AI の提案 | ISS-15 | 足りる分だけ受けると', '| AI の提案 | — | 足りる分だけ受けると']]],
    ['permission-privacy', 'ISS-19', [
      ['02-全体に関わること.md', '| NF-18 | セキュリティ |', '| NF-18 | 運用・保守性 |'],
      // NF-18 は観点も重い観点（監査・法規）なので、観点の列も外す（大項目か観点のどちらかが残れば、理由は残る）。
      ['02-全体に関わること.md', '| ISS-19 | 監査・法規 |', '| ISS-19 | — |'],
      ['10-安全と運用.md', '| REQ-18 | セキュリティ |', '| REQ-18 | 機能 |'],
    ]],
    // 観点だけで重くなる場合: ISS-58 が結ぶ NF-24 は大項目がシステム環境で、観点が重い観点（配備先と実行の権限）。
    ['permission-privacy', 'ISS-58', [['02-全体に関わること.md', '| ISS-09, ISS-58, ISS-59 | 配備先と実行の権限 |', '| ISS-09, ISS-58, ISS-59 | — |']]],
    ['scope', 'ISS-02', [['10-注文の受付.md', '| REQ-13 | 機能 | 必須 | 1 | 提案 | AI の提案 |', '| REQ-13 | 機能 | 必須 | 1 | 提案 | 依頼 |']]],
    ['blocks-start', 'ISS-01', [['30-未決.md', '| ISS-01 | 止める（商品の管理） |', '| ISS-01 | 止めない |']]],
  ];
  assert.deepEqual([...new Set(cases.map(([reason]) => reason))].sort(), [...ISSUE_WEIGHT_REASONS].sort(), '6 つの条件の全部に試験がある');
  // 大項目だけを外しても、観点が重い観点のままなら理由は残る（観点の列も重さの元）。
  assert.ok(issueWeight(parseRequirementSet(broken('02-全体に関わること.md', '| NF-18 | セキュリティ |', '| NF-18 | 運用・保守性 |', broken('10-安全と運用.md', '| REQ-18 | セキュリティ |', '| REQ-18 | 機能 |'))), 'ISS-19').reasons.includes('permission-privacy'), '観点が残れば理由は残る');
  const model = parseRequirementSet(SOURCES);
  for (const [reason, id, replacements] of cases) {
    const before = issueWeight(model, id);
    assert.ok(before.reasons.includes(reason), `${id} は元の材料で ${reason}`);
    let sources = SOURCES;
    for (const [path, from, to] of replacements) sources = broken(path, from, to, sources);
    const after = issueWeight(parseRequirementSet(sources), id);
    assert.deepEqual(after.reasons, before.reasons.filter(code => code !== reason), `${id} の ${reason} だけが消える`);
  }
});

// 画面からの取り込みの節（取り込みの CLI が回答の記録に足す節の形）と、その取り込みの記録。
const IMPORT_HEADING = '画面からの取り込み（経理、版 aab16fbe860c、書き出し 0123456789ab）';
const IMPORT_SECTION = [
  `## ${IMPORT_HEADING}`, '', '道具が足した節です。', '',
  '| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 | 正本の記号 | 最初の答え | 見立てを見た | 見た後に変えた |',
  '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  '| 売上をいつの月に入れるか | ISS-04 | 分からない | 経理 | — | aab16fbe860c | 0123456789ab | screen（file の控え） | — | — | 分からない | いいえ | いいえ |',
  '| AI が足したこと: 画面と CSV は同じ決まりで集計する | BR-15 | ○ そのとおり | 経理 | — | aab16fbe860c | 0123456789ab | screen（file の控え） | ○ | — | — | — | — |',
  '',
].join('\n');
const withImport = (sources = SOURCES) => sources.map(source => (source.path === '01-回答の記録.md' ? { ...source, text: `${source.text}\n${IMPORT_SECTION}` } : source));
const importRecord = (sources, change = entry => entry) => {
  const [section] = answerImportSections(sources.find(source => source.path === '01-回答の記録.md').text);
  return JSON.stringify({ schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION, sections: [change({
    document: '01-回答の記録.md', heading: section.heading, exportSha: '0123456789ab', version: 'aab16fbe860c', answerer: '経理', route: 'screen（file の控え）', sectionSha256: section.sha256,
  })] });
};
const importCodes = (sources, recordText) => [...new Set(checkAnswerImports({ files: sources, model: parseRequirementSet(sources), recordText }).errors.map(entry => entry.code))].sort();

test('回答の記録の取り込みの節の照合: 取り込みの点検の code ごとに 1 つずつ誤りを入れると、その code だけが出る', () => {
  const sources = withImport();
  const record = importRecord(sources);
  assert.deepEqual(importCodes(sources, record), [], '記録と節が合えば失敗 0 件');
  assert.deepEqual(importCodes(SOURCES, null), [], '取り込みが無ければ失敗 0 件');
  const agreed = broken('10-月次の売上一覧.md', '| BR-15 | REQ-11, REQ-12 | 提案 | AI の提案（Q-04 の「合計が一致する」から） |', '| BR-15 | REQ-11, REQ-12 | 合意 | AI の提案、画面の印 0123456789ab |', sources);
  // 作る前に決める重い問い ISS-04 を、画面の答えが「分からない」のまま決定にする。
  const closedIssue04 = broken('30-未決.md', '| 月次の売上一覧の承認の前 | AC-21, AC-22, AC-46 | 未決 |', '| 月次の売上一覧の承認の前 | AC-21, AC-22, AC-46 | 決定 |', sources);
  const cases = [
    ['answer-import-changed', broken('01-回答の記録.md', '| ISS-04 | 分からない | 経理 |', '| ISS-04 | B: 発送日の月 | 経理 |', sources), record],
    ['answer-import-unrecorded', sources, null],
    ['answer-import-missing', SOURCES, record],
    ['heavy-mark-not-from-screen', broken('01-回答の記録.md', '| ○ そのとおり | 経理 |', '| ○ そのとおり。 | 経理 |', agreed), importRecord(agreed, entry => entry)],
    ['heavy-answer-not-from-screen', closedIssue04, importRecord(closedIssue04)],
  ];
  assert.deepEqual(cases.map(([code]) => code).sort(), [...ANSWER_IMPORT_ERROR_CODES].sort(), '全部の code に試験がある');
  for (const [code, input, recordText] of cases.slice(0, 3)) assert.deepEqual(importCodes(input, recordText), [code], code);
  // heavy-mark-not-from-screen: 照合の通らない節の ○ は数えない（節の書き換えで changed も一緒に出る）。照合が通れば出ない。
  const [, tampered, tamperedRecord] = cases[3];
  assert.deepEqual(importCodes(tampered, importRecord(agreed)), ['answer-import-changed', 'heavy-mark-not-from-screen']);
  assert.deepEqual(importCodes(agreed, tamperedRecord), []);
  assert.deepEqual(checkRequirements({ files: agreed, model: parseRequirementSet(agreed), tier: 3 }).errors, [], '画面の印の参照と ○ の行があれば ai-proposal-agreed にならない');
  // heavy-answer-not-from-screen: 決まっていない画面の答え（分からない）では閉じられない。照合の通った節に決まった答えがあれば出ない。
  assert.deepEqual(importCodes(closedIssue04, importRecord(closedIssue04)), ['heavy-answer-not-from-screen']);
  assert.deepEqual(importCodes(broken('30-未決.md', '| AC-21, AC-22, AC-46 | 決定 |', '| AC-21, AC-22, AC-46 | 取り下げ |', closedIssue04), importRecord(closedIssue04)), ['heavy-answer-not-from-screen'], '取り下げも人の答えが要る');
  const decided = broken('01-回答の記録.md', '| ISS-04 | 分からない | 経理 |', '| ISS-04 | B: 発送日の月 | 経理 |', closedIssue04);
  assert.deepEqual(importCodes(decided, importRecord(decided)), [], '照合の通った節の決まった答えがあれば通る');
  assert.deepEqual(importCodes(decided, importRecord(closedIssue04)), ['answer-import-changed', 'heavy-answer-not-from-screen'], '照合の通らない節の答えは数えない');
  assert.deepEqual(importCodes(broken('30-未決.md', '| AC-21, AC-22, AC-46 | 未決 |', '| AC-21, AC-22, AC-46 | 決定 |'), null), ['heavy-answer-not-from-screen'], '取り込みが無いまま閉じても失敗');
  // 取り込みの記録が読めない時は changed。
  assert.deepEqual(importCodes(sources, '{'), ['answer-import-changed', 'answer-import-unrecorded']);
});

test('回答の記録の ID の列は問い Q だけを定義し、取り込んだ答えの行は参照として読む（文書と節も持つ）。前提の印は反映を点検する', () => {
  const sources = withImport();
  const model = parseRequirementSet(sources);
  assert.equal(model.definitions['ISS-04'].document, '30-未決.md', '答えの行が ISS-04 の定義にならない');
  assert.deepEqual(model.duplicates, []);
  const row = model.answers.find(answer => answer.id === 'BR-15');
  assert.deepEqual([row.document, row.section.h2, row.columns['印']], ['01-回答の記録.md', IMPORT_HEADING, '○']);
  // ○ の印は、行が合意になるまで反映の漏れ。
  assert.deepEqual(check(sources).errors.map(entry => [entry.code, entry.id]), [['answer-not-reflected', 'BR-15']]);
  // 前提の印の行の答えは「分からない」でも、版の列で画面からの答えに数える（今の hasScreenAnswer の決まりのまま）。
  assert.ok(hasScreenAnswer(model, 'ISS-04'));
});

// ---- 画面の移り変わりの知らせ（次の手つき）と入口の語の知らせ ----

// 画面の移り変わりの表の行を rows に置き換えた材料（rows が空なら見出しだけの表）。
function withTransitionRows(rows, sources = SOURCES) {
  const pattern = /(\| 操作 \| 元の画面 \| 行き先の画面 \| 条件 \| 未決 \|\n\|---\|---\|---\|---\|---\|\n)(?:\|[^\n]*\n)+/;
  return sources.map(source => {
    if (source.path !== '21-機能と画面.md') return source;
    assert.ok(pattern.test(source.text), '材料に画面の移り変わりの表がある');
    return { path: source.path, text: source.text.replace(pattern, (_, header) => `${header}${rows.map(row => `${row}\n`).join('')}`) };
  });
}
// 画面の行（種類 UI）を全部 不採用 にした材料（画面の無い製品の代わり）。
function withoutScreens(sources = SOURCES) {
  const pattern = /^(\| [^|\n]+ \| UI-\d+ \| [^|\n]+ \| [^|\n]+ \| )(?:合意待ち|提案)( \|)/gm;
  return sources.map(source => {
    if (source.path !== '21-機能と画面.md') return source;
    assert.equal((source.text.match(pattern) ?? []).length, 10, '材料の画面の行は 10 件');
    return { path: source.path, text: source.text.replace(pattern, '$1不採用$2') };
  });
}
const flowNotices = sources => check(sources).notices.filter(entry => entry.code === 'model-warning' && /^screen-transitions-missing/.test(entry.detail));

test('画面の移り変わりの知らせ: 表が無い時も、表はあるのに行が 0 で画面の行がある時も、次の手（列の名前・入口の書き方・作り直すコマンド）を付けて 1 件出す。画面の行が無ければ出さない', async () => {
  const { screenFlowState } = await import('../tools/lib/requirements-checks.mjs');
  assert.deepEqual(flowNotices(SOURCES), [], '行のある材料では出ない');
  const noTable = broken('21-機能と画面.md', '| 操作 | 元の画面 | 行き先の画面 | 条件 | 未決 |', '| 動き | 元 | 先 | 条件 | 未決 |');
  const cases = [
    ['表が無い', noTable],
    ['見出しだけの表', withTransitionRows([])],
    ['雛形の行だけ', withTransitionRows(['| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |'])],
    ['該当なしの行だけ', withTransitionRows(['| 該当なし（理由） | — | — | — | — |'])],
  ];
  for (const [label, sources] of cases) {
    const found = flowNotices(sources);
    assert.equal(found.length, 1, `${label}: 知らせは 1 件`);
    assert.equal(found[0].document, '21-機能と画面.md', label);
    for (const word of ['次の手:', '操作・元の画面・行き先の画面', '（はじめ）', '画面が 1 つでも', 'requirements views --tier 2|3 --write']) assert.ok(found[0].detail.includes(word), `${label}: 「${word}」がある（${found[0].detail}）`);
    assert.equal(screenFlowState(parseRequirementSet(sources)).transitions, 0, label);
    // 知らせは失敗にしない（雛形の行だけの時の失敗は、今ある雛形の残りの点検 template-row-left だけ）。
    assert.deepEqual(codes(check(sources).errors), label === '雛形の行だけ' ? ['template-row-left'] : [], label);
  }
  // 画面の行が無い（全部 不採用）なら、行が 0 でも出さない。
  assert.deepEqual(flowNotices(withTransitionRows([], withoutScreens())), []);
  assert.deepEqual(screenFlowState(parseRequirementSet(withoutScreens())).screens, []);
});

test('入口の語の知らせ: 移り変わりの行の画面が、画面の表の ID でも「（はじめ）」でもない時は、行ごとに知らせる（失敗にしない）。ID と「（はじめ）」だけの材料では出ない', () => {
  const unknownOf = sources => check(sources).notices.filter(entry => entry.code === 'model-warning' && /^screen-transition-unknown-screen/.test(entry.detail));
  assert.deepEqual(unknownOf(SOURCES), []);
  const sources = withTransitionRows([
    '| アプリを開く | 開始 | UI-03 注文の一覧 | — | — |',
    '| 月を選ぶ | UI-06 | UI-06 | — | — |',
    '| メニューで選ぶ | （はじめ） | 売上の画面 | — | — |',
    '| 帳票を出す | UI-06 | RP-01 | — | — |',
  ]);
  const found = unknownOf(sources);
  assert.equal(found.length, 3, JSON.stringify(found));
  assert.match(found[0].detail, /（開始）。図では別の画面として描かれる。入口は「（はじめ）」、画面は ID で書く$/);
  assert.match(found[1].detail, /（売上の画面）/);
  assert.match(found[2].detail, /（RP-01）/, '画面の表の ID でない ID（帳票）も知らせる');
  for (const entry of found) assert.equal(entry.document, '21-機能と画面.md');
  assert.ok(!check(sources).errors.some(entry => /screen-transition/.test(`${entry.code}${entry.detail}`)), '失敗にはしない');
});

// ---- 既にあるデータ（この製品で作らないデータ）: 置き場所が「既存（名前）」のデータには「作」を求めない ----
// 材料の 22-データ の一覧には「置き場所」の列が無いので、列を足した写しで確かめる（places に無いデータは「設計で決める」）。
function withPlaces(places, sources = SOURCES) {
  return sources.map(source => {
    if (source.path !== '22-データ.md') return source;
    let rows = 0;
    const lines = source.text.split('\n').map(line => {
      if (line.startsWith('| データ | データID |')) return `${line} 置き場所 |`;
      if (/^\|---\|---\|---\|---\|---\|---\|---\|---\|$/.test(line) && rows === 0) { rows = -1; return `${line}---|`; }
      const match = /^\| [^|]+ \| (DATA-\d+) \|/.exec(line);
      if (!match) return line;
      rows = rows < 0 ? 1 : rows + 1;
      return `${line} ${places[match[1]] ?? '設計で決める'} |`;
    });
    assert.equal(rows, 7, '一覧の 7 行に置き場所を足した');
    return { path: source.path, text: lines.join('\n') };
  });
}
// 機能とデータの対応の表で、データ 1 つの列の欄を行ごとに書き換えた写し（change は今の印の配列を受けて、新しい印の配列を返す）。
function withMarks(dataId, change, sources = SOURCES) {
  return sources.map(source => {
    if (source.path !== '22-データ.md') return source;
    const lines = source.text.split('\n');
    const header = lines.findIndex(line => line.startsWith('| 機能 | DATA-01 '));
    const index = lines[header].split('|').findIndex(cell => cell.trim().startsWith(`${dataId} `));
    assert.ok(header >= 0 && index > 0, `${dataId} の列がある`);
    for (let at = header + 2; lines[at]?.startsWith('|'); at += 1) {
      const cells = lines[at].split('|');
      cells[index] = ` ${change(cells[index].split(/\s+/).filter(Boolean)).join(' ')} `;
      lines[at] = cells.join('|');
    }
    return { path: source.path, text: lines.join('\n') };
  });
}
const dataErrors = (sources, tier = 3) => check(sources, tier).errors.filter(entry => entry.code === 'data-without-function');
const OLD_DATA_DETAIL = id => `どの機能もデータ ${id} を作らない（機能とデータの対応の表に「作」が無い）`;
const without = mark => marks => marks.filter(item => item !== mark);

test('既にあるデータ: 置き場所が「既存（名前）」で「読」か「直」が 1 つあれば、「作」が無くても失敗にしない（段 2・段 3。括弧は全角・半角）', () => {
  for (const place of ['既存（sales.customers）', '既存(sales.customers)', '既存 （ sales.customers ）', '既存（外部の顧客 API（v2））']) {
    assert.deepEqual(existingDataPlace(place).existing, true, place);
    // 取引先（DATA-02）: 作る機能を無くす（FN-10 は「直」だけ。ほかの機能は「読」）。
    const sources = withMarks('DATA-02', without('作'), withPlaces({ 'DATA-02': place }));
    for (const tier of [2, 3]) assert.deepEqual(check(sources, tier).errors, [], `${place} 段 ${tier}`);
    // 「読」だけ（「直」も無い）でも、「直」だけ（「読」が無い）でも通る。
    assert.deepEqual(dataErrors(withMarks('DATA-02', marks => marks.filter(item => item === '読'), withPlaces({ 'DATA-02': place }))), [], `${place}: 読だけ`);
    assert.deepEqual(dataErrors(withMarks('DATA-02', marks => marks.filter(item => item === '直'), withPlaces({ 'DATA-02': place }))), [], `${place}: 直だけ`);
  }
  assert.deepEqual(existingDataPlace('既存（sales.daily_sales）'), { existing: true, name: 'sales.daily_sales' });
  assert.equal(existingDataPlace(EXISTING_DATA_PLACE_EXAMPLE).name, 'sales.daily_sales', '案内の見本は、既存として読める形');
});

test('既にあるデータ: 「作」が無く、どの機能も使わない時・名前が無い時は失敗にし、文が直し方を 1 回で言う', () => {
  // どの機能も読まない・直さない（「消」だけでも使っているとは見ない）。
  for (const [label, change] of [['印が無い', () => []], ['消だけ', () => ['消']]]) {
    const unused = dataErrors(withMarks('DATA-02', change, withPlaces({ 'DATA-02': '既存（sales.customers）' })));
    assert.equal(unused.length, 1, label);
    assert.equal(unused[0].id, 'DATA-02');
    assert.equal(unused[0].document, '22-データ.md');
    assert.match(unused[0].detail, /^既存のデータ DATA-02（sales\.customers）を読む機能が無い（機能とデータの対応の表で、使う機能の行に「読」か「直」を書く。/, label);
    assert.match(unused[0].detail, /この製品で作るデータなら、置き場所を「既存」でない字に直して、作る機能の行に「作」を書く/);
  }
  // 名前の無い「既存」で「作」も無い時は、書き忘れとして失敗（正しい形の見本を文に出す。「読」があっても通さない）。
  for (const place of ['既存', '既存（）', '既存()', '既存（ ）']) {
    assert.deepEqual(existingDataPlace(place), { existing: true, name: null }, place);
    const nameless = dataErrors(withMarks('DATA-02', without('作'), withPlaces({ 'DATA-02': place })));
    assert.equal(nameless.length, 1, place);
    assert.match(nameless[0].detail, /^データ DATA-02 の置き場所が「既存」だけで、名前が無い（既にあるデータは「既存（名前）」と書く。例: 既存（sales\.daily_sales）。/, place);
    assert.deepEqual(codes(check(withMarks('DATA-02', without('作'), withPlaces({ 'DATA-02': place }))).errors), ['data-without-function'], place);
  }
});

test('既にあるデータ: 名前が仮置きの語だけ・記号だけの時は、名前なしと同じ失敗にする（作り忘れを「既存（何か）」で隠せない）。名前の一部に含むだけなら名前として通す', () => {
  for (const place of ['既存（未確定）', '既存（未定）', '既存（設計で決める）', '既存（後で決める）', '既存（不明）', '既存（なし）', '既存（TBD）', '既存（tbd）', '既存（—）', '既存（-）', '既存(?)', '既存（？）', '既存（…）', '既存（ ― ― ）', '既存（未確認）', '既存（確認中）', '既存（名前）']) {
    assert.deepEqual(existingDataPlace(place), { existing: true, name: null }, place);
    const found = dataErrors(withMarks('DATA-02', without('作'), withPlaces({ 'DATA-02': place })));
    assert.equal(found.length, 1, `${place}: 「読」があっても通さない`);
    assert.match(found[0].detail, /名前が無い（既にあるデータは「既存（名前）」と書く。例: 既存（sales\.daily_sales）。「未確定」「設計で決める」などの仮置きの語や記号だけは名前に数えない。/, place);
    assert.deepEqual(dataErrors(withPlaces({ 'DATA-02': place })), [], `${place}: 「作」があれば今までどおり通る`);
  }
  for (const [place, name] of [['既存（未確定売上テーブル）', '未確定売上テーブル'], ['既存（tbd_sales）', 'tbd_sales'], ['既存（なしの台帳）', 'なしの台帳'], ['既存（a-b）', 'a-b']]) {
    assert.deepEqual(existingDataPlace(place), { existing: true, name }, place);
    assert.deepEqual(dataErrors(withMarks('DATA-02', without('作'), withPlaces({ 'DATA-02': place }))), [], place);
  }
});

test('既にあるデータの書き方の切り出し: 入れ子の括弧・全角と半角の混ざり・空白入り・括弧が 2 組の形の結果と、空白の長い欄でも遅くならない事', () => {
  const cases = [
    ['既存（sales.daily_sales）', true, 'sales.daily_sales'], ['既存(sales.daily_sales)', true, 'sales.daily_sales'], ['既存（sales.daily_sales)', true, 'sales.daily_sales'],
    ['  既存 　（ sales.daily_sales 　）  ', true, 'sales.daily_sales'], ['既存（外部の顧客 API（v2））', true, '外部の顧客 API(v2)'], ['既存（a）（b）', true, 'a)(b'],
    ['既存', true, null], ['既存 ', true, null], ['既存（）', true, null], ['既存（', false, null], ['既存）', false, null], ['既存（a', false, null], ['既存a）', false, null],
    ['既存（x）。', false, null], ['既存（x） ※確認中', false, null], ['**既存（x）**', false, null], ['既存のテーブル x', false, null], ['新規', false, null], ['', false, null],
  ];
  for (const [place, existing, name] of cases) assert.deepEqual(existingDataPlace(place), { existing, name }, JSON.stringify(place));
  // 空白の長い欄（正規表現で切り出すと、字数の 3 乗で遅くなった形）。上限は余裕を持たせる。
  const space = ' '.repeat(200_000);
  const started = performance.now();
  assert.equal(existingDataPlace(`既存${space}（${space}x${space}`).existing, false);
  assert.equal(existingDataPlace(`既存${space}（${space}x${space}）${space}`).name, 'x');
  assert.equal(existingDataPlace(`既存${space}（${space}）${space}y`).existing, false);
  assert.ok(performance.now() - started < 5_000, `空白 20 万字の欄を 5 秒以内に読む（${Math.round(performance.now() - started)} ms）`);
});

test('前の版で合格していた形は、全部合格のまま: 置き場所の字（既存の形を含む）×「作」の有無 × 段で、「作」があれば失敗 0 件。「作」が無い時に通るのは、名前つきの既存で「読」か「直」がある時だけ', () => {
  const places = [undefined, '', '未確定', '設計で決める', 'Databricks の sales.daily_sales', '既存のテーブル sales.customers', '既存（sales.customers）を写した新しいテーブル',
    '既存', '既存（）', '既存()', '既存（未確定）', '既存（設計で決める）', '既存（—）', '既存（sales.customers）', '既存(sales.customers)', '既存（外部の顧客 API（v2））'];
  // 印の形: 材料のまま（FN-10 が 作 直、ほかは 読）、「作」だけ、「作」を消す、「読」だけ、印なし。
  const shapes = [['材料のまま', marks => marks], ['作だけ', marks => marks.filter(item => item === '作')], ['作を消す', without('作')], ['読だけ', marks => marks.filter(item => item === '読')], ['印なし', () => []]];
  // 直す前の判定の式: どの機能の行にも「作」が 1 つも無ければ失敗。
  const failedBefore = sources => !parseRequirementSet(sources).dataMatrix.rows.some(row => row.function !== null && (row.cells['DATA-02'] ?? []).includes('作'));
  let passedBefore = 0;
  for (const place of places) {
    for (const [label, change] of shapes) {
      const sources = withMarks('DATA-02', change, place === undefined ? SOURCES : withPlaces({ 'DATA-02': place }));
      for (const tier of [2, 3]) {
        const found = dataErrors(sources, tier);
        const name = `置き場所「${place}」・${label}・段 ${tier}`;
        if (!failedBefore(sources)) {
          passedBefore += 1;
          assert.deepEqual(found, [], `${name}: 前の版で通っていた形は通る`);
          continue;
        }
        // 前の版で失敗していた形: 通るように変わるのは、名前つきの既存で「読」か「直」がある時だけ。ほかは失敗のまま。
        const existing = existingDataPlace(place);
        const used = label === '作を消す' || label === '読だけ';
        assert.equal(found.length, existing.existing && existing.name !== null && used ? 0 : 1, name);
        if (found.length && !existing.existing) assert.equal(found[0].detail, OLD_DATA_DETAIL('DATA-02'), `${name}: 文も前の版と同じ`);
      }
    }
  }
  assert.equal(passedBefore, places.length * 2 * 2, '「作」のある形を全部見た');
});

test('既存と書かないデータ: 置き場所がほかの字（列が無い・空・未確定・「既存」で始まる文）の時は、今までどおり「作」を求め、文も変わらない', () => {
  const others = ['', '未確定', '設計で決める', 'Databricks の sales.daily_sales', '既存のテーブル sales.customers', '既存テーブル（sales.customers）', '既存（sales.customers）を写した新しいテーブル', '新規（既存（sales.customers）から作る）'];
  for (const place of others) {
    assert.deepEqual(existingDataPlace(place), { existing: false, name: null }, place);
    assert.deepEqual(dataErrors(withPlaces({ 'DATA-02': place })), [], `${place}: 「作」があれば通る`);
    const missing = dataErrors(withMarks('DATA-02', without('作'), withPlaces({ 'DATA-02': place })));
    assert.deepEqual(missing.map(entry => [entry.id, entry.detail]), [['DATA-02', OLD_DATA_DETAIL('DATA-02')]], place);
  }
  for (const place of [undefined, null]) assert.deepEqual(existingDataPlace(place), { existing: false, name: null });
  // 置き場所の列が無い材料のまま。
  assert.deepEqual(dataErrors(withMarks('DATA-02', without('作'))).map(entry => entry.detail), [OLD_DATA_DETAIL('DATA-02')]);
});

test('前からある材料: どの組にも既存の書き方のデータが無く（新しい分かれ道に入らない）、データの失敗は「作」が無いデータだけで、文が今までと同じ', async () => {
  const sets = [['requirements-v3', SOURCES], ['document-migrate/migrated', await fixtureSources(join(repository, 'tests/fixtures/document-migrate/migrated/docs/product/requirements'))]];
  for (const [label, sources] of sets) {
    const model = parseRequirementSet(sources);
    const data = Object.values(model.definitions).filter(definition => definition.id.startsWith('DATA-'));
    // 移した組の材料にはデータの行が無い（データの失敗が 0 件のままであることだけを見る）。
    assert.equal(data.length, label === 'requirements-v3' ? 7 : 0, `${label}: データの行の数`);
    if (!data.length) for (const tier of [2, 3]) assert.deepEqual(checkRequirements({ files: sources, model, tier }).errors.filter(entry => entry.code === 'data-without-function'), [], label);
    for (const definition of data) assert.equal(existingDataPlace(definition.columns['置き場所']).existing, false, `${label} ${definition.id}`);
    const created = id => Boolean(model.dataMatrix?.rows.some(row => row.function !== null && (row.cells[id] ?? []).includes('作')));
    for (const tier of [2, 3]) {
      const found = checkRequirements({ files: sources, model, tier }).errors.filter(entry => entry.code === 'data-without-function');
      for (const entry of found) {
        assert.equal(entry.detail, OLD_DATA_DETAIL(entry.id), `${label} 段 ${tier}`);
        assert.equal(created(entry.id), false, `${label} ${entry.id}`);
      }
      for (const definition of data) if (created(definition.id)) assert.ok(!found.some(entry => entry.id === definition.id), `${label} ${definition.id}`);
    }
  }
});

test('既にあるデータの書き方の見本（既存（sales.daily_sales））が、雛形・展開の出力の埋める所・失敗の時の次の手にあり、「どのデータにも作が要る」と言い切らない', async () => {
  const template = await readFile(join(repository, 'harness/templates/requirements-v3/data.md'), 'utf8');
  const fill = INTAKE_FILL.find(line => line.startsWith('22-データ の「機能とデータの対応」'));
  for (const [label, text] of [['雛形', template], ['埋める所', fill], ['次の手', WRITING_FORMS['data-without-function']]]) {
    assert.ok(text.includes(`「既存（名前）」`) && text.includes(EXISTING_DATA_PLACE_EXAMPLE), `${label}: 形と見本`);
    assert.match(text, /「読」か「直」/, label);
    assert.match(text, /作る機能を足(?:さ|しません)/, `${label}: 作る機能を足さない`);
    assert.doesNotMatch(text, /どのデータにも「作」/, label);
  }
  assert.match(WRITING_FORMS['data-without-function'], /置き場所の欄には「既存（名前）」だけを書く（後ろに字や印を付けない。/);
  assert.match(template, /\| データ \| ID \| 中身 \| 機能 \| 置き場所 \|/, '雛形の一覧に置き場所の列がある');
});
