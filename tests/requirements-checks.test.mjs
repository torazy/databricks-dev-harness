// 形 3 の要件の正本の組の点検（tools/lib/requirements-checks.mjs）と重さ（tools/lib/requirements-weight.mjs）の試験。
// 試験の材料は tests/fixtures/requirements-v3/（架空の商品管理アプリの正本の組。誤りの無い組）。
// 誤りは、材料の写しの文字列を 1 か所だけ置き換えて入れる。ファイルには書かない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECK_ERROR_CODES, CHECK_NOTICE_CODES, checkRequirements, hasScreenAnswer, requirementCriticality } from '../tools/lib/requirements-checks.mjs';
import { parseRequirementSet } from '../tools/lib/requirements-model.mjs';
import { ISSUE_WEIGHT_REASONS, issueWeight, rowWeight } from '../tools/lib/requirements-weight.mjs';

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
];

test('失敗にする code ごとに 1 つずつ誤りを入れると、その code だけが 1 件以上出る', () => {
  assert.deepEqual(CASES.map(([code]) => code).sort(), [...CHECK_ERROR_CODES].sort(), '全部の code に試験がある');
  for (const [code, path, from, to] of CASES) {
    const { errors } = check(broken(path, from, to));
    assert.ok(errors.some(entry => entry.code === code), `${code} が出ない`);
    assert.deepEqual(codes(errors), [code], `${code} のほかの失敗が出た: ${JSON.stringify(errors.filter(entry => entry.code !== code).slice(0, 3))}`);
  }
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
