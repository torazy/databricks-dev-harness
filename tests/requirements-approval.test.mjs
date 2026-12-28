// 形 3 の要件の、まとまりごとの承認の止め（approvalBlockers）、取り出しの固定（requirementScopes）、承認の後の要確認、
// 審判の承認の後に共有の正本を凍結しないことの試験。合成の正本と一時の案件だけを使い、Databricks にも npm にも接続しない。
import './helpers/real-node-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import process from 'node:process';
import {
  ANSWER_IMPORT_RECORD_NAME, ANSWER_IMPORT_RECORD_SCHEMA_VERSION, IMPORT_INTEGRITY_CODES, answerImportSections, approvalBlockers, checkAnswerImports, checkRequirements,
  namedAnswerers,
} from '../tools/lib/requirements-checks.mjs';
import { answerPageData, checkRequirementSet, listApprovalSheets, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { compareIds, downstreamOf, parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import {
  approvalScopeStatus, isUnitDocumentPath, requirementApprovalScope, requirementApprovalStatus, requirementScopeDigest, scopeChangeReview, unitRowsDigest,
} from '../tools/lib/requirements-approval.mjs';
import { REQUIREMENTS_SET_FILES } from '../tools/lib/product-documents.mjs';
import { acceptanceIds } from '../tools/lib/acceptance.mjs';
import { readRequirementAcceptance } from '../tools/lib/requirement-acceptance.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS, NON_FUNCTIONAL_ASPECTS, rowWeight, unitsOf } from '../tools/lib/requirements-weight.mjs';
import { addIntakeQuestion, createIntake, undecidedAnswers } from '../tools/lib/intake.mjs';
import { runVerdictCommand, frozenVerdictArtifacts } from '../tools/lib/verdict.mjs';
import { approveViaBoard } from './helpers/approval-route.mjs';
import { buildDecisionPage, writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { createApproval } from '../tools/lib/approval.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { requirementScopePlan, scopeItemId } from '../tools/lib/requirement-scope.mjs';
import { appendHumanTurn } from './helpers/intake-human.mjs';
import { createTask } from '../tools/lib/tasks.mjs';
import { addSessionDesign } from '../tools/lib/session-designs.mjs';
import { validateSchema } from '../tools/lib/schema.mjs';
import { commandGate } from '../tools/lib/hook-policy.mjs';
import { productEditDenial } from '../tools/lib/edit-records.mjs';
import { readJson } from '../tools/lib/shared.mjs';
import { answerAsHuman, approveAsHuman, fillRequirementTemplate, withoutIntakeIssueRows } from './helpers/intake-human.mjs';
import { withMarkPrints } from './helpers/mark-prints.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');

// ---- 合成の正本の組（まとまり 2 つ。初めは承認を止める物が 0 件） ----

const front = part => `---\ndoc_format: 3\npart: ${part}\nstatus: draft\n---\n\n`;
const ISSUE_HEADER = '| 決めること | 未決ID | 承認 | 戻せるか | 答える人 | 決める時 | 困ること | 候補 | 決める人 | 仮の答え（おすすめ）と理由 | いつまでに | 影響 | 状態 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n';
// ISS-01 は在庫の要求に結ぶ軽い未決（戻せる・止めない・試作を見て）。
const ISSUE_ROW = '| 一覧の並び | ISS-01 | 止めない | 戻せる | 受注担当 | 試作を見て | 探しにくい | A: 古い順 B: 新しい順 | 受注担当 | A。いつもの順 | 試作の前 | REQ-01 | 未決 |';
const EXAMPLE_HEADER = '| 場面 | 例ID | 答える人 | 種類 | 起きることの候補 | 人の答え | 出どころ | 決まり | 未決 |\n|---|---|---|---|---|---|---|---|---|\n';
const SCREEN_COLUMNS = '| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 |\n|---|---|---|---|---|---|---|---|---|\n';

// 非機能の 12 の観点を覆う行（観点を覆わない組は承認を止めるので、合成の組は観点ごとに「該当なし（理由）」を人の答えで持つ）。
const ASPECT_TABLE = `| 決めること | 非機能ID | 観点 | 値 | 答える人 | 状態 | 出どころ | 要求 | 未決 |\n|---|---|---|---|---|---|---|---|---|\n${NON_FUNCTIONAL_ASPECTS
  .map((aspect, index) => `| ${aspect}の扱い | NF-${81 + index} | ${aspect} | 該当なし（合成の試験の材料） | 依頼者 | 合意 | 依頼 | — | — |`).join('\n')}\n`;
const aspectsOnly = () => `${front('全体')}# 全体に関わること\n\n## 非機能\n\n${ASPECT_TABLE}`;
function baseFiles() {
  return {
    '02-全体に関わること.md': aspectsOnly(),
    '00-製品.md': `${front('製品')}# 試験の製品 — 製品\n\n## 答える人\n\n| 呼び名 | 誰か | 主に読むまとまり |\n|---|---|---|\n| 依頼者 | 社長 | 在庫 |\n| 受注担当 | 注文を受ける人 | 在庫、出荷 |\n\n## まとまりと順番\n\n| 順番 | まとまり | 先に要るもの | 担当 | 未決 |\n|---|---|---|---|---|\n| 1 | 在庫 | — | 受注担当 | — |\n| 2 | 出荷 | 在庫 | 受注担当 | — |\n`,
    '01-回答の記録.md': `${front('回答の記録')}# 回答の記録\n\n## 答えの原文\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 |\n|---|---|---|---|---|\n| 何を作るか | Q-01 | 在庫の引き当て | 依頼者 | — |\n`,
    '10-在庫.md': `${front('まとまり')}# 在庫\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| 在庫を引き当てる | REQ-01 | 機能 | 必須 | 合意 | 依頼 | — |\n\n## 業務の決まり\n\n| 決まり | 決まりID | 要求 | 出どころ | 状態 | 未決 |\n|---|---|---|---|---|---|\n| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |\n\n## 受入条件\n\n- AC-01: 在庫が足りない注文を断る（要求: REQ-01）（決まり: BR-01）\n`,
    '10-出荷.md': `${front('まとまり')}# 出荷\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| 出荷を登録する | REQ-02 | 機能 | 必須 | 合意 | 依頼 | — |\n\n## 受入条件\n\n- AC-02: 出荷を登録できる（要求: REQ-02）\n`,
    '24-確かめる例.md': `${front('確かめる例')}# 確かめる例\n\n## 例の一覧\n\n${EXAMPLE_HEADER}`,
    '30-未決.md': `${front('未決')}# 未決\n\n## 未決の一覧\n\n${ISSUE_HEADER}${ISSUE_ROW}\n`,
  };
}
const sourcesOf = files => Object.entries(files).map(([path, text]) => ({ path, text }));
const screenSection = (rows, exportSha = 'abcdefabcdef') => `\n## 画面からの取り込み（受注担当、版 0123456789ab、書き出し ${exportSha}）\n\n${SCREEN_COLUMNS}${rows.map(row => `| ${row.join(' | ')} |`).join('\n')}\n`;
const screenRow = (id, answer, { by = '受注担当', mark = '—' } = {}) => ['画面の問い', id, answer, by, '—', '0123456789ab', 'abcdefabcdef', 'screen（file の控え）', mark];
// 取り込みの記録（節ごとの sha256）。tamper で節の sha256 をずらすと照合が通らない。
function importRecord(text, { tamper = false } = {}) {
  return JSON.stringify({
    schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION,
    sections: answerImportSections(text).map(section => ({
      document: '01-回答の記録.md', heading: section.heading, exportSha: 'abcdefabcdef', version: '0123456789ab', answerer: '受注担当', route: 'screen（file の控え）',
      sectionSha256: tamper ? '0'.repeat(64) : section.sha256,
    })),
  });
}
// 正本の組（files）から、まとまりの承認の止めを数える。取り込みの節があれば取り込みの記録で照合する。
function blockersOf(files, unit = '在庫', { tamper = false } = {}) {
  const sources = sourcesOf(files);
  const model = parseRequirementSet(sources);
  const answers = files['01-回答の記録.md'];
  const recordText = answerImportSections(answers).length ? importRecord(answers, { tamper }) : null;
  const { verified } = checkAnswerImports({ files: sources, model, recordText });
  return approvalBlockers({ model, verified, unit });
}
const ids = list => list.map(row => row.id);
const withIssue = (row, files = baseFiles()) => ({ ...files, '30-未決.md': files['30-未決.md'].replace(ISSUE_ROW, row) });
const withScreen = (rows, files) => ({ ...files, '01-回答の記録.md': `${files['01-回答の記録.md']}${screenSection(rows)}` });

test('承認の止め: 止める物が 0 件なら承認できる。軽い未決は止めない', () => {
  const result = blockersOf(baseFiles());
  assert.deepEqual({ stopping: result.stopping, unreadable: result.unreadable, heavy: result.heavyWithoutScreen, unmarked: result.unmarkedHeavy, light: result.lightUnconfirmed },
    { stopping: [], unreadable: [], heavy: [], unmarked: [], light: [] });
  assert.equal(result.canApprove, true);
});

test('承認の止め: 止める（まとまり）の開いた未決はそのまとまりだけを止め、止める（全部）はどのまとまりも止める', () => {
  const unitStop = withIssue(ISSUE_ROW.replace('| 止めない |', '| 止める（在庫） |'));
  assert.deepEqual(ids(blockersOf(unitStop).stopping), ['ISS-01']);
  assert.equal(blockersOf(unitStop).canApprove, false);
  assert.deepEqual(ids(blockersOf(unitStop, '出荷').stopping), [], 'ほかのまとまりは止めない');
  const allStop = withIssue(ISSUE_ROW.replace('| 止めない |', '| 止める（全部） |'));
  assert.deepEqual(ids(blockersOf(allStop, '出荷').stopping), ['ISS-01']);
  // 閉じた未決は止めない（軽い未決）。
  const closed = withIssue(ISSUE_ROW.replace('| 止めない |', '| 止める（在庫） |').replace('| 戻せる |', '| 戻せる |').replace(/\| 未決 \|$/, '| 決定 |'));
  assert.deepEqual(ids(blockersOf(closed).stopping), []);
});

test('承認の止め: 承認の列が読めない開いた未決は止める', () => {
  const files = withIssue(ISSUE_ROW.replace('| 止めない |', '| 止める |'));
  const result = blockersOf(files);
  assert.deepEqual(ids(result.unreadable), ['ISS-01']);
  assert.equal(result.canApprove, false);
});

test('承認の止め: 作る前に決める重い問いを「止めない」にして画面の答えが無ければ止め、答える人の画面の決まった答えで外れる', () => {
  const heavyRow = ISSUE_ROW.replace('| 戻せる |', '| 戻せない |').replace('| 試作を見て |', '| 作る前 |');
  const files = withIssue(heavyRow);
  assert.deepEqual(ids(blockersOf(files).heavyWithoutScreen), ['ISS-01']);
  assert.equal(blockersOf(files).canApprove, false);
  // 照合の通った画面の取り込みに、答える人（受注担当）の決まった答えがあれば外れる。
  const answered = withScreen([screenRow('ISS-01', 'A: 古い順')], files);
  assert.deepEqual(ids(blockersOf(answered).heavyWithoutScreen), []);
  // 取り込みの記録と節が合わなければ（照合が通らなければ）、答えに数えない。
  assert.deepEqual(ids(blockersOf(answered, '在庫', { tamper: true }).heavyWithoutScreen), ['ISS-01']);
  // 決める時が「試作を見て」の開いた重い問いは、今は止めない。
  assert.deepEqual(ids(blockersOf(withIssue(heavyRow.replace('| 作る前 |', '| 試作を見て |'))).heavyWithoutScreen), []);
});

test('承認の止め: 「分からない」は答えに数えない（点検の hasScreenAnswer とは違う）。答えた人が違う画面の答えも数えない', () => {
  const files = withIssue(ISSUE_ROW.replace('| 戻せる |', '| 戻せない |').replace('| 試作を見て |', '| 作る前 |'));
  const unknown = withScreen([screenRow('ISS-01', '分からない')], files);
  assert.deepEqual(ids(blockersOf(unknown).heavyWithoutScreen), ['ISS-01']);
  // 点検（check 7）は「分からない」でも画面からの答えとして止めない（今のまま）。
  const sources = sourcesOf(unknown);
  const model = parseRequirementSet(sources);
  assert.ok(!checkRequirements({ files: sources, model, tier: 2 }).errors.some(entry => entry.code === 'heavy-issue-not-stopping'));
  const otherPerson = withScreen([screenRow('ISS-01', 'A: 古い順', { by: '依頼者' })], files);
  assert.deepEqual(ids(blockersOf(otherPerson).heavyWithoutScreen), ['ISS-01']);
});

test('承認の止め: 候補を選んで補足に「分からない」と書いた画面の答えは決まった答えに数え、「ほかの人に聞く」は数えない（取り込みは「選んだ答え。補足: 文」と書く）', () => {
  const files = withIssue(ISSUE_ROW.replace('| 戻せる |', '| 戻せない |').replace('| 試作を見て |', '| 作る前 |'));
  const chosen = withScreen([screenRow('ISS-01', 'A: 古い順。補足: 範囲のことは私には分からないので A のままにした')], files);
  assert.deepEqual(ids(blockersOf(chosen).heavyWithoutScreen), [], '選んだ答えの側に「分からない」が無ければ決まった答え');
  const asked = withScreen([screenRow('ISS-01', '分からない（ほかの人に聞く: 管理者）。補足: 範囲は管理者が決める')], files);
  assert.deepEqual(ids(blockersOf(asked).heavyWithoutScreen), ['ISS-01'], '「ほかの人に聞く」は選んだ答えの側が「分からない」');
  const undecided = withScreen([screenRow('ISS-01', 'A: 古い順（未定）')], files);
  assert.deepEqual(ids(blockersOf(undecided).heavyWithoutScreen), ['ISS-01'], '選んだ答えの側の「未定」は今のまま数えない');
  const blankFree = withScreen([screenRow('ISS-01', 'どれでもない（書いた文は無い）')], files);
  assert.deepEqual(ids(blockersOf(blankFree).heavyWithoutScreen), ['ISS-01'], '「どれでもない」を選んで文を書かなかった答えは決まった答えに数えない');
  const empty = withScreen([screenRow('ISS-01', '。補足: 未定')], files);
  assert.deepEqual(ids(blockersOf(empty).heavyWithoutScreen), ['ISS-01'], '選んだ答えの側が空なら決まった答えに数えない');
  const notAskedInNote = withScreen([screenRow('ISS-01', 'A: 古い順。補足: まだ聞いていない人にも後で伝える')], files);
  assert.deepEqual(ids(blockersOf(notAskedInNote).heavyWithoutScreen), [], '補足の「まだ聞いていない」は選んだ答えを打ち消さない（点検の screenDecidedAnswers と揃える）');
});

test('承認の止め: 閉じた重い問いは、決める時を見ずに画面の決まった答えを求める', () => {
  const closed = withIssue(ISSUE_ROW.replace('| 戻せる |', '| 戻せない |').replace(/\| 未決 \|$/, '| 決定（古い順） |'));
  assert.deepEqual(ids(blockersOf(closed).heavyWithoutScreen), ['ISS-01'], '決める時が「試作を見て」でも、閉じた重い問いは止める');
  assert.deepEqual(ids(blockersOf(withScreen([screenRow('ISS-01', 'A: 古い順')], closed)).heavyWithoutScreen), []);
});

test('承認の止め: AI が足した重い行は、合意でも照合の通った画面の印 ○ が無ければ止め、○ で外れる。軽い行は数だけ出す', () => {
  const files = baseFiles();
  files['10-在庫.md'] = files['10-在庫.md'].replace('| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |',
    '| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |\n| 取消の在庫は戻す | BR-02 | REQ-01 | AI の提案 | 合意 | — |');
  files['10-在庫.md'] = files['10-在庫.md'].replace('| 在庫を引き当てる | REQ-01 | 機能 | 必須 | 合意 | 依頼 | — |',
    '| 在庫を引き当てる | REQ-01 | 機能 | 必須 | 合意 | 依頼 | — |\n| 一覧が速く出る | REQ-03 | 使いやすさ | 希望 | 提案 | AI の提案 | — |');
  const result = blockersOf(files);
  assert.deepEqual(ids(result.unmarkedHeavy), ['BR-02']);
  assert.deepEqual(result.lightUnconfirmed, ['REQ-03'], '軽い行は止めずに数える');
  assert.equal(result.canApprove, false);
  const marked = withScreen([screenRow('BR-02', '○ そのとおり', { mark: '○' })], files);
  assert.deepEqual(ids(blockersOf(marked).unmarkedHeavy), []);
  assert.equal(blockersOf(marked).canApprove, true);
  assert.deepEqual(ids(blockersOf(marked, '在庫', { tamper: true }).unmarkedHeavy), ['BR-02'], '照合の通らない印は数えない');
  const crossed = withScreen([screenRow('BR-02', '× 違う', { mark: '×' })], files);
  assert.deepEqual(ids(blockersOf(crossed).unmarkedHeavy), ['BR-02']);
});

// 共有の正本（全体）の業務の決まりと非機能。要求の列が — で、どのまとまりにも結ばない。
const OVERALL_RULE = '| 取消は当日だけ受け付ける | BR-09 | — | 合意 | AI の提案 | — |';
const OVERALL_NF = '| 注文を見られる人 | NF-09 | セキュリティ | 受注担当だけ | 依頼者 | 合意 | AI の提案 | — | — | — |';
const overall = (rule = OVERALL_RULE, nf = OVERALL_NF) => `${front('全体')}# 全体に関わること\n\n## 業務の決まり\n\n| 決まり | 決まりID | 要求 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|\n${rule}\n\n## 非機能\n\n`
  + `| 決めること | 非機能ID | 大項目 | 値 | 答える人 | 状態 | 出どころ | 要求 | 確かめ方 | 未決 |\n|---|---|---|---|---|---|---|---|---|---|\n${nf}\n\n${ASPECT_TABLE}`;

test('承認の止め: どのまとまりにも結ばない共有の正本の重い行（AI が足した業務の決まり・非機能）は、全部のまとまりの承認で数え、○ で外れる', () => {
  const files = { ...baseFiles(), '02-全体に関わること.md': overall() };
  const model = parseRequirementSet(sourcesOf(files));
  assert.ok(model.units.length === 2 && model.definitions['BR-09'] && model.definitions['NF-09'], '材料の前提: まとまり 2 つと共有の正本の行');
  for (const unit of ['在庫', '出荷']) {
    const result = blockersOf(files, unit);
    assert.deepEqual(ids(result.unmarkedHeavy), ['BR-09', 'NF-09'], `${unit}: 要求に結ばない重い行も数える`);
    assert.equal(result.canApprove, false, unit);
  }
  const marked = withScreen([screenRow('BR-09', '○ そのとおり', { mark: '○' }), screenRow('NF-09', '○ そのとおり', { mark: '○' })], files);
  for (const unit of ['在庫', '出荷']) assert.equal(blockersOf(marked, unit).canApprove, true, `${unit}: ○ で外れる`);
  // 要求に結ぶ共有の正本の行は、今までどおり結ぶまとまりだけで数える。
  const bound = { ...baseFiles(), '02-全体に関わること.md': overall(OVERALL_RULE.replace('| — | 合意 |', '| REQ-02 | 合意 |'), OVERALL_NF.replace('| AI の提案 | — |', '| AI の提案 | REQ-02 |')) };
  assert.deepEqual(ids(blockersOf(bound, '在庫').unmarkedHeavy), []);
  assert.deepEqual(ids(blockersOf(bound, '出荷').unmarkedHeavy), ['BR-09', 'NF-09']);
  // 軽い行（要求に結ばない AI の提案の非機能で合意でない物）も、全部のまとまりで確かめていない軽い行に数える（止めない）。
  const light = { ...baseFiles(), '02-全体に関わること.md': overall('| 取消は当日だけ受け付ける | BR-09 | — | 合意 | 依頼 | — |', OVERALL_NF.replace('セキュリティ', '可用性').replace('| 合意 |', '| 提案 |')) };
  for (const unit of ['在庫', '出荷']) {
    const result = blockersOf(light, unit);
    assert.deepEqual([ids(result.unmarkedHeavy), result.lightUnconfirmed, result.canApprove], [[], ['NF-09'], true], unit);
  }
});

test('承認の止め: どのまとまりにも結ばない重い例（要求に結ばない共有の業務の決まりに結ぶ例）は、全部のまとまりの承認を止め、答える人の画面の答えで外れる', () => {
  const files = { ...baseFiles(), '02-全体に関わること.md': overall(OVERALL_RULE.replace('| AI の提案 |', '| 依頼 |'), OVERALL_NF.replace('| AI の提案 |', '| 依頼 |')) };
  files['24-確かめる例.md'] += '| 取消を翌日に頼まれた | EX-01 | 受注担当 | 境界 | A: 断る。B: 受け付ける | まだ聞いていない | AI の提案 | BR-09 | — |\n'
    + '| 在庫 3 に数量 2 が 2 件 | EX-02 | 受注担当 | 場合分け | A: 2 件目を断る。B: 入荷待ち | まだ聞いていない | AI の提案 | BR-01 | — |\n';
  const model = parseRequirementSet(sourcesOf(files));
  assert.deepEqual([unitsOf(model, 'EX-01'), unitsOf(model, 'EX-02')], [[], ['在庫']], '材料の前提: EX-01 はどのまとまりにも結ばず、EX-02 は在庫に結ぶ');
  assert.deepEqual([rowWeight(model, 'EX-01').heavy, rowWeight(model, 'EX-02').heavy], [true, true], '材料の前提: どちらも重い例');
  assert.deepEqual(ids(blockersOf(files, '在庫').unmarkedHeavy), ['EX-01', 'EX-02']);
  const shipping = blockersOf(files, '出荷');
  assert.deepEqual([ids(shipping.unmarkedHeavy), shipping.canApprove], [['EX-01'], false], 'どのまとまりにも結ばない重い例は出荷の承認も止める');
  const answered = withScreen([screenRow('EX-01', 'A: 断る')], files);
  assert.deepEqual([ids(blockersOf(answered, '出荷').unmarkedHeavy), blockersOf(answered, '出荷').canApprove], [[], true]);
  assert.deepEqual(ids(blockersOf(answered, '在庫').unmarkedHeavy), ['EX-02']);
});

test('承認の止め: 出どころの括弧の外に依頼・問いの ID が無い行（空・「—」・未確定・なし・無し・不明・調査）は人の言葉と見分けられないので、AI が足した行として確かめを求め、合意なら点検でも失敗する', () => {
  const withSource = source => {
    const files = baseFiles();
    files['10-在庫.md'] = files['10-在庫.md'].replace('| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |', `| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | ${source} | 合意 | — |`);
    assert.ok(files['10-在庫.md'].includes(`| REQ-01 | ${source} | 合意 |`), '材料の前提');
    return files;
  };
  const agreedCodes = files => {
    const sources = sourcesOf(files);
    return checkRequirements({ files: sources, model: parseRequirementSet(sources), tier: 2 }).errors.filter(entry => entry.code === 'ai-proposal-agreed').map(entry => entry.id);
  };
  for (const source of ['', '—', '未確定', 'なし', '無し', '不明', '調査', '調査（依頼の資料）']) {
    const files = withSource(source);
    const result = blockersOf(files);
    assert.deepEqual(ids(result.unmarkedHeavy), ['BR-01'], `出どころ「${source}」`);
    assert.equal(result.canApprove, false, `出どころ「${source}」`);
    assert.deepEqual(agreedCodes(files), ['BR-01'], `出どころ「${source}」で状態が合意なら ai-proposal-agreed`);
    assert.equal(blockersOf(withScreen([screenRow('BR-01', '○ そのとおり', { mark: '○' })], files)).canApprove, true);
  }
  // 括弧の外に「依頼」か問いの ID（Q-NN）がある行は人の言葉と見る（書いた側の申告。確かめない）。
  for (const source of ['依頼', 'Q-01', '依頼（電話）', '依頼、Q-01。件数は AI の提案']) {
    const files = withSource(source);
    assert.deepEqual([ids(blockersOf(files).unmarkedHeavy), blockersOf(files).canApprove, agreedCodes(files)], [[], true, []], `出どころ「${source}」`);
  }
});

test('承認の止め: 会話・依頼から書いた重い例の人の答えは数えず、画面の答える人の決まった答えで外れる。「まだ聞いていない」は答え無し', () => {
  const files = baseFiles();
  files['24-確かめる例.md'] += '| 在庫 3 に数量 2 が 2 件 | EX-01 | 受注担当 | 場合分け | A: 2 件目を断る。B: 入荷待ち | A（Q-01 から） | Q-01 | BR-01 | — |\n'
    + '| 一覧を開く | EX-02 | 受注担当 | 言葉の意味 | A: 古い順。B: 新しい順 | 古い順らしい。並びはまだ聞いていない | AI の提案 | REQ-01 | — |\n';
  const result = blockersOf(files);
  assert.deepEqual(ids(result.unmarkedHeavy), ['EX-01'], '業務の決まりに結ぶ例は重い');
  assert.deepEqual(result.lightUnconfirmed, ['EX-02'], '「まだ聞いていない」を含む答えは答え無し');
  assert.deepEqual(ids(blockersOf(withScreen([screenRow('EX-01', 'A: 2 件目を断る')], files)).unmarkedHeavy), []);
  assert.deepEqual(ids(blockersOf(withScreen([screenRow('EX-01', 'A: 2 件目を断る', { by: '依頼者' })], files)).unmarkedHeavy), ['EX-01']);
});

test('承認の止め: 試験の材料の会話だけの重い例（EX-01・EX-13・EX-19）は承認を止め、材料の点検は変わらない', async () => {
  const sources = await readRequirementSources(FIXTURES);
  const model = parseRequirementSet(sources);
  const { verified } = checkAnswerImports({ files: sources, model, recordText: null });
  const unmarked = model.units.flatMap(unit => ids(approvalBlockers({ model, verified, unit: unit.name }).unmarkedHeavy));
  for (const id of ['EX-01', 'EX-13', 'EX-19']) assert.ok(unmarked.includes(id), id);
  assert.ok(model.units.every(unit => !approvalBlockers({ model, verified, unit: unit.name }).canApprove));
});

// ---- 承認の 1 枚と回答用紙が、承認のコマンドと同じ関数で数える ----

// 承認の 1 枚（md）の「承認できるか」の数の行。
const sheetCounts = (md, blockers, integrity) => {
  const line = (label, count) => new RegExp(`^- ${label}: ${count} 件`, 'm').test(md);
  return {
    approve: md.includes(blockers.canApprove && !integrity ? '\n承認できます。\n' : '\nまだ承認できません。\n'),
    stopping: line('答えの無い「作り始めるのを止める」未決', blockers.stopping.length),
    unreadable: line('承認の列が読めない未決', blockers.unreadable.length),
    heavy: line('画面からの答えが無い重い問い', blockers.heavyWithoutScreen.length),
    unmarked: line('印の無い重い前提（◆）', blockers.unmarkedHeavy.length),
    light: line('確かめていない軽い行', blockers.lightUnconfirmed.length),
    integrity: md.includes(integrity ? '\n- 回答の記録の取り込みの照合: 失敗があります' : '\n- 回答の記録の取り込みの照合: 失敗はありません\n'),
  };
};
const allTrue = counts => Object.fromEntries(Object.keys(counts).map(key => [key, true]));
// 正本の組（files）の承認の 1 枚の一覧と、承認のコマンドと同じ数え方（approvalBlockers と取り込みの照合の失敗）を、まとまりごとに並べる。
function sheetsAndBlockers(files, { tamper = false } = {}) {
  const sources = sourcesOf(files);
  const model = parseRequirementSet(sources);
  const answers = files['01-回答の記録.md'];
  const recordText = answerImportSections(answers).length ? importRecord(answers, { tamper }) : null;
  const imports = checkAnswerImports({ files: sources, model, recordText });
  const integrity = imports.errors.filter(error => IMPORT_INTEGRITY_CODES.includes(error.code)).length;
  const views = renderRequirementViews(sources, { tier: 3, answerImportRecord: recordText });
  return listApprovalSheets(sources, { tier: 3, answerImportRecord: recordText }).map(entry => {
    const blockers = approvalBlockers({ model, verified: imports.verified, unit: entry.unit });
    return { entry, blockers, integrity, md: views.get(entry.md), html: views.get(entry.html) };
  });
}

test('承認の 1 枚: 承認できるかと数（止める未決・画面の答えの無い重い問い・印の無い重い前提・確かめていない軽い行・取り込みの照合の失敗）は承認のコマンドと同じ関数で数える（試験の材料）', async () => {
  const sources = await readRequirementSources(FIXTURES);
  const model = parseRequirementSet(sources);
  const { verified } = checkAnswerImports({ files: sources, model, recordText: null });
  const views = renderRequirementViews(sources, { tier: 3 });
  for (const entry of listApprovalSheets(sources, { tier: 3 })) {
    const blockers = approvalBlockers({ model, verified, unit: entry.unit });
    assert.equal(entry.canApprove, blockers.canApprove, `${entry.unit} の承認できるか`);
    const counts = sheetCounts(views.get(entry.md), blockers, 0);
    assert.deepEqual(counts, allTrue(counts), `${entry.unit} の数の行`);
  }
});

test('承認の 1 枚: 会話で聞いた重い例の答えだけでは承認できず、答える人の画面の答え（照合の通った取り込み）で承認でき、照合が通らなければまた承認できない', () => {
  const files = baseFiles();
  files['24-確かめる例.md'] += '| 在庫 3 に数量 2 が 2 件 | EX-01 | 受注担当 | 場合分け | A: 2 件目を断る。B: 入荷待ち | A（Q-01 から） | Q-01 | BR-01 | — |\n';
  const check = (rows, expected, options) => {
    for (const { entry, blockers, integrity, md, html } of sheetsAndBlockers(rows, options)) {
      assert.equal(entry.canApprove, blockers.canApprove && !integrity, `${entry.unit} の一覧の承認できるか`);
      const counts = sheetCounts(md, blockers, integrity);
      assert.deepEqual(counts, allTrue(counts), `${entry.unit} の数の行`);
      assert.ok(html.includes(entry.canApprove ? '<p>承認できます。</p>' : '<p>まだ承認できません。</p>'), `${entry.unit} の HTML`);
      if (entry.unit === '在庫') assert.equal(entry.canApprove, expected, `在庫の承認できるか（${JSON.stringify(options ?? {})}）`);
    }
  };
  check(files, false);
  const screened = withScreen([screenRow('EX-01', 'A: 2 件目を断る')], files);
  check(screened, true);
  check(screened, false, { tamper: true });
  check(withScreen([screenRow('EX-01', 'A: 2 件目を断る', { by: '依頼者' })], files), false);
});

test('承認の 1 枚: この承認で決まることの表で、状態が合意でも画面の印 ○ の無い重い行は「合意（画面で確かめていない）」と出し、○ で「合意」に戻る', () => {
  const files = baseFiles();
  files['10-在庫.md'] = files['10-在庫.md'].replace('| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |',
    '| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |\n| 取消の在庫は戻す | BR-02 | REQ-01 | AI の提案 | 合意 | — |');
  const sheet = rows => sheetsAndBlockers(rows).find(item => item.entry.unit === '在庫').md;
  const before = sheet(files);
  assert.match(before, /^\| 取消の在庫は戻す \| BR-02 \| 合意（画面で確かめていない） \|$/m);
  assert.match(before, /^\| 在庫が足りなければ受け付けない \| BR-01 \| 合意 \|$/m, '依頼から書いた行は今までどおり');
  const marked = sheet(withScreen([screenRow('BR-02', '○ そのとおり', { mark: '○' })], files));
  assert.match(marked, /^\| 取消の在庫は戻す \| BR-02 \| 合意 \|$/m);
});

test('回答用紙: 会話で聞いた答えのある重い例は、画面の答えが無い間は答える人の問いに戻り、会話の答えは出さない。答える人の画面の答えで外れる', () => {
  const files = baseFiles();
  files['24-確かめる例.md'] += '| 在庫 3 に数量 2 が 2 件 | EX-01 | 受注担当 | 場合分け | A: 2 件目を断る。B: 入荷待ち | A（会話で 2 件目は断ると聞いた） | Q-01 | BR-01 | — |\n'
    + '| 一覧を開く | EX-02 | 受注担当 | 言葉の意味 | A: 古い順。B: 新しい順 | 古い順（会話で聞いた） | AI の提案 | REQ-01 | — |\n';
  const sheetFor = rows => {
    const sources = sourcesOf(rows);
    const answers = rows['01-回答の記録.md'];
    const recordText = answerImportSections(answers).length ? importRecord(answers) : null;
    return answerPageData(sources, { tier: 3, person: '受注担当', answerImportRecord: recordText });
  };
  const before = sheetFor(files);
  assert.ok(before.sheet.questions.includes('EX-01'), `重い例 EX-01 が問いに戻る（${before.sheet.questions.join('、')}）`);
  assert.ok(!before.sheet.questions.includes('EX-02') && !before.sheet.next.includes('EX-02'), '答えのある軽い例は問いに戻さない');
  const question = before.data.qs.find(entry => entry.id === 'EX-01');
  assert.equal(question.heavy, true);
  const md = renderRequirementViews(sourcesOf(files), { tier: 3 }).get(before.sheet.sheet);
  assert.ok(!md.includes('会話で 2 件目は断ると聞いた') && !JSON.stringify(before.data).includes('会話で 2 件目は断ると聞いた'), '会話の答えは回答用紙にも画面のデータにも出さない');
  assert.match(md, /会話で答えをもらった例です。画面で、もう一度選ぶか書いて確かめてください/);
  assert.deepEqual(Object.keys(before.sheet.relabels).includes('EX-01'), true, '重い問いの候補は付け直す');
  // 答える人の画面の答えで外れ、ほかの人の画面の答えでは外れない。
  const after = sheetFor(withScreen([screenRow('EX-01', 'A: 2 件目を断る')], files));
  assert.ok(!after.sheet.questions.includes('EX-01') && !after.sheet.next.includes('EX-01'));
  const other = sheetFor(withScreen([screenRow('EX-01', 'A: 2 件目を断る', { by: '依頼者' })], files));
  assert.ok(other.sheet.questions.includes('EX-01'));
});

test('回答用紙: 試験の材料の会話だけの重い例（EX-01・EX-13・EX-19）は、答える人の回答用紙の問い（今回か次の回）にあり、伏せと 1 枚の上限は今のまま', async () => {
  const sources = await readRequirementSources(FIXTURES);
  const model = parseRequirementSet(sources);
  const record = JSON.parse(renderRequirementViews(sources, { tier: 3 }).get('作った記録.json'));
  for (const id of ['EX-01', 'EX-13', 'EX-19']) {
    const example = model.examples.find(row => row.id === id);
    const sheet = record.answerSheets.find(entry => entry.answerer === example.answerer.name);
    assert.ok([...sheet.questions, ...sheet.next].includes(id), `${id} は ${example.answerer.name} の問い（${sheet.questions.join('、')} / ${sheet.next.join('、')}）`);
  }
  for (const sheet of record.answerSheets) assert.ok(sheet.questions.length <= 10 && sheet.minutes <= 30, `${sheet.answerer}: ${sheet.questions.length} 問・${sheet.minutes} 分`);
});

// ---- 取り出しの指紋 ----

test('取り出しの指紋: ほかのまとまりの行だけを直しても変わらず、結ぶ行を直すと変わった ID が出る', () => {
  const files = baseFiles();
  files['30-未決.md'] += '| 出荷の締め | ISS-02 | 止めない | 戻せる | 受注担当 | 試作を見て | 締めが遅れる | A: 夕方 B: 昼 | 受注担当 | A。いつもの時刻 | 試作の前 | REQ-02 | 未決 |\n';
  const digest = text => requirementScopeDigest(parseRequirementSet(sourcesOf(text)), 'docs/product/requirements/10-在庫.md');
  const before = digest(files);
  assert.equal(before.method, 'requirements-scope/1');
  assert.equal(before.unit, 'docs/product/requirements/10-在庫.md');
  assert.deepEqual(Object.keys(before.rows), ['ISS-01']);
  const other = { ...files, '30-未決.md': files['30-未決.md'].replace('締めが遅れる', '締めが一日遅れる') };
  assert.deepEqual(digest(other), before, 'ほかのまとまりの行');
  // 行を前に足して行番号がずれても変わらない。
  const shifted = { ...files, '30-未決.md': files['30-未決.md'].replace('## 未決の一覧', '前置きの文。\n\n## 未決の一覧') };
  assert.deepEqual(digest(shifted), before);
  const own = { ...files, '30-未決.md': files['30-未決.md'].replace('探しにくい', '探すのに時間がかかる') };
  const after = digest(own);
  assert.notEqual(after.sha256, before.sha256);
  assert.notEqual(after.rows['ISS-01'], before.rows['ISS-01']);
  // まとまりの文書のファイル全体は入れない（受領証の artifactHashes が固定する）。
  const unitOnly = { ...files, '10-在庫.md': files['10-在庫.md'].replace('在庫が足りない注文を断る', '在庫が足りない注文は受け付けない') };
  assert.deepEqual(digest(unitOnly), before);
});

test('まとまりの文書の行の指紋: 要求・決まり・受入条件を ID ごとに持ち、直した行だけが変わり、ほかのまとまりや行番号のずれでは変わらない', () => {
  const files = baseFiles();
  const digest = text => unitRowsDigest(parseRequirementSet(sourcesOf(text)), 'docs/product/requirements/10-在庫.md');
  const before = digest(files);
  for (const id of ['REQ-01', 'BR-01', 'AC-01']) assert.ok(Object.hasOwn(before, id), `${id}: ${Object.keys(before).join(',')}`);
  assert.ok(!Object.hasOwn(before, 'REQ-02') && !Object.hasOwn(before, 'AC-02'), 'ほかのまとまりの行は入れない');
  assert.deepEqual(digest({ ...files, '10-出荷.md': files['10-出荷.md'].replace('出荷を登録する', '出荷を登録して知らせる') }), before);
  assert.deepEqual(digest({ ...files, '10-在庫.md': files['10-在庫.md'].replace('# 在庫\n', '# 在庫\n\n前置きの文。\n') }), before, '行番号のずれ');
  const changedKeys = after => Object.keys(after).filter(key => after[key] !== before[key]);
  assert.deepEqual(changedKeys(digest({ ...files, '10-在庫.md': files['10-在庫.md'].replace('在庫が足りない注文を断る', '在庫が足りない注文は受け付けない') })), ['AC-01']);
  assert.deepEqual(changedKeys(digest({ ...files, '10-在庫.md': files['10-在庫.md'].replace('| 在庫を引き当てる |', '| 在庫を予約して引き当てる |') })), ['REQ-01']);
  // 受領証に書く固定は、共有の正本の取り出し（rows と sha256。意味は変えない）とまとまりの文書の行（unitRows）と、承認の時点の変更の記録の並び（changeRecords）。
  const model = parseRequirementSet(sourcesOf(files));
  const scope = requirementApprovalScope(model, 'docs/product/requirements/10-在庫.md');
  assert.deepEqual({ ...scope, unitRows: undefined, changeRecords: undefined }, { ...requirementScopeDigest(model, 'docs/product/requirements/10-在庫.md'), unitRows: undefined, changeRecords: undefined });
  assert.deepEqual(scope.unitRows, before);
  assert.deepEqual(scope.changeRecords, [], '変更の記録が無い組');
});

// ---- 下流の要確認と変更の記録の照合 ----

test('下流: 要求を直すと下流の受入条件・機能・画面が要確認に出て、未決・問い・データからは広げない', async () => {
  const model = parseRequirementSet(await readRequirementSources(FIXTURES));
  const downstream = downstreamOf(model, ['REQ-04']);
  for (const id of ['AC-07', 'FN-02', 'UI-01']) assert.ok(downstream.includes(id), `${id}: ${downstream.join(',')}`);
  assert.ok(!downstream.some(id => /^(?:ISS|G|Q|DATA)-/.test(id)), downstream.join(','));
  assert.ok(!downstream.includes('REQ-04'), '変わった ID 自身は入れない');
  assert.deepEqual(downstream, [...downstream].sort(compareIds), '決まった順');
  // 未決（ISS）は機能の「未決」の列から指されるが、そこからは広げない。
  assert.ok((model.incoming['ISS-61'] ?? []).some(entry => entry.id === 'FN-02'), '材料の前提: FN-02 が ISS-61 を指す');
  assert.deepEqual(downstreamOf(model, ['ISS-61']), []);
  // 推移的: 機能の下流の画面は、要求から 2 段先でも入る。
  assert.ok(downstreamOf(model, ['FN-02']).includes('UI-01'));
  assert.ok(downstreamOf(model, ['REQ-04', 'FN-02']).every(id => id !== 'FN-02'), 'ほかの変わった ID の下流でも、変わった ID は入れない');
});

test('変更の記録の照合: 触れる ID の表に書いた ID は unrecorded から外れ、書かなければ出る', async () => {
  const model = parseRequirementSet(await readRequirementSources(FIXTURES));
  const review = scopeChangeReview(model, ['REQ-04', 'UI-01', 'BR-20', '30-未決.md#未決の一覧#x']);
  assert.deepEqual(review.unrecorded, ['BR-20'], '変更 0001 は REQ-04・UI-01 に触れる。ID の形でない鍵は数えない');
  assert.ok(review.needsReview.includes('AC-07'));
});

test('下流（合成の正本）: 承認の後に共有の正本の機能の行を直すと、指紋の差から下流の画面が要確認に出る', () => {
  const files = baseFiles();
  files['21-機能と画面.md'] = `${front('機能と画面')}# 機能と画面\n\n## 機能\n\n| 機能 | 機能ID | 要求 | 状態 | 未決 |\n|---|---|---|---|---|\n| 在庫の引き当て | FN-01 | REQ-01 | 合意 | — |\n\n## 画面\n\n| 画面 | 画面ID | 機能 | 状態 | 未決 |\n|---|---|---|---|---|\n| 注文の入力 | UI-01 | FN-01 | 合意 | — |\n`;
  const digest = text => requirementScopeDigest(parseRequirementSet(sourcesOf(text)), 'docs/product/requirements/10-在庫.md');
  const before = digest(files);
  assert.ok(Object.hasOwn(before.rows, 'FN-01') && Object.hasOwn(before.rows, 'UI-01'), Object.keys(before.rows).join(','));
  const after = { ...files, '21-機能と画面.md': files['21-機能と画面.md'].replace('在庫の引き当て', '在庫の引き当て（取消を戻す）') };
  const current = digest(after);
  const changed = Object.keys(current.rows).filter(key => current.rows[key] !== before.rows[key]);
  assert.deepEqual(changed, ['FN-01']);
  const review = scopeChangeReview(parseRequirementSet(sourcesOf(after)), changed);
  assert.deepEqual(review, { needsReview: ['UI-01'], unrecorded: ['FN-01'] });
});

// ---- 画面の印を人ごとに集める（印の集め方・行の文の指紋・× の反映・画面の答えから書いた行・印を取る人に行を見せる） ----
// BR-02 は AI が足した重い業務の決まり（在庫）。答える人は 受注担当 と 依頼者 の 2 人。取り込みの節は人ごと・書き出しごとに作る。

const MARK_COLUMNS = '| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 | 正本の記号 |\n|---|---|---|---|---|---|---|---|---|---|\n';
const RULE_TEXT = '取消の在庫は戻す';
const ruleRow = ({ text = RULE_TEXT, source = 'AI の提案', status = '提案' } = {}) => `| ${text} | BR-02 | REQ-01 | ${source} | ${status} | — |`;
const withRule = (row = ruleRow(), files = baseFiles()) => ({ ...files, '10-在庫.md': files['10-在庫.md'].replace('| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |',
  `| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |\n${row}`) });
// 1 回の取り込みの節（答えた人と書き出しの印）。rows は [ID, 答え, { mark, label }]。
const markSection = (person, exportSha, rows) => `\n## 画面からの取り込み（${person}、版 0123456789ab、書き出し ${exportSha}）\n\n${MARK_COLUMNS}${rows
  .map(([id, answer, { mark = '—', label = '—' } = {}]) => `| 画面の問い | ${id} | ${answer} | ${person} | — | 0123456789ab | ${exportSha} | screen（file の控え） | ${mark} | ${label} |`).join('\n')}\n`;
const withSections = (sections, files) => ({ ...files, '01-回答の記録.md': `${files['01-回答の記録.md']}${sections.join('')}` });
const fingerprintOf = text => createHash('sha256').update(text, 'utf8').digest('hex');
// 取り込みの記録（節ごと。tamper の書き出しの印の節は照合が通らない）。印の行の文の指紋は節の表の列にある（withMarkPrints）。
function markRecord(text, tamper = []) {
  return JSON.stringify({
    schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION,
    sections: answerImportSections(text).map(section => {
      const [, person, exportSha] = /（(.+)、版 [0-9a-f]{12}、書き出し ([0-9a-f]{12})）/.exec(section.heading);
      return {
        document: '01-回答の記録.md', heading: section.heading, exportSha, version: '0123456789ab', answerer: person, route: 'screen（file の控え）',
        sectionSha256: tamper.includes(exportSha) ? '0'.repeat(64) : section.sha256,
      };
    }),
  });
}
// 節に指紋の列を足した組（markedRows は書き出しの印 → { ID: 指紋 }）。
const printed = (files, markedRows = {}) => ({ ...files, '01-回答の記録.md': withMarkPrints(files['01-回答の記録.md'], markedRows) });
const MARK_CODES = ['answer-not-reflected', 'ai-proposal-agreed', 'heavy-mark-not-from-screen'];
// 点検（印に関わる失敗の code と ID）と、在庫の承認の止め（印の無い重い前提の ID と承認できるか）。
// recordPrints を渡すと、取り込みの記録はその指紋の列を足した節から作る（節の指紋の列だけを消した・書き換えた時の照合を見る）。
function judgeMarks(raw, { markedRows = {}, tamper = [], recordPrints = markedRows } = {}) {
  const files = printed(raw, markedRows);
  const sources = sourcesOf(files);
  const model = parseRequirementSet(sources);
  const recordText = markRecord(printed(raw, recordPrints)['01-回答の記録.md'], tamper);
  const imports = checkAnswerImports({ files: sources, model, recordText });
  const checked = checkRequirements({ files: sources, model, tier: 3, answerImportRecord: recordText });
  const blockers = approvalBlockers({ model, verified: imports.verified, unit: '在庫' });
  const errors = [...checked.errors, ...imports.errors].filter(entry => MARK_CODES.includes(entry.code)).map(entry => `${entry.code} ${entry.id}`).sort();
  return { errors, unmarked: ids(blockers.unmarkedHeavy), canApprove: blockers.canApprove, recordText, files, integrity: imports.errors.map(entry => entry.code).filter(code => !MARK_CODES.includes(code)).sort() };
}
// ISS-02: BR-02 に結ぶ未決（業務の決まりに結ぶので重い）。答える人は 依頼者。決める時は試作を見て（承認の列は止めない）。
const issueRow = ({ mark = '', status = '未決', when = '試作を見て', approval = '止めない' } = {}) =>
  `| 取消の在庫を戻すか | ISS-02 | ${approval} | 戻せる | 依頼者 | ${when} | 在庫がずれる | A: 戻す B: 戻さない | 依頼者 | A | 試作の前 | BR-02${mark ? `、画面の印 ${mark}` : ''} | ${status} |`;
const withExtraIssue = (row, files) => ({ ...files, '30-未決.md': `${files['30-未決.md']}${row}\n` });

test('画面の印（AC-1）: 同じ行に 2 人の印 ○ と ？ を、どちらの順で取り込んでも点検と承認の止めが同じ。？ の未決が答える人の画面の答えで閉じると確かめたと数える', () => {
  const base = withRule();
  const yes = markSection('受注担当', 'aaaaaaaaaaaa', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const unsure = markSection('依頼者', 'bbbbbbbbbbbb', [['BR-02', '？ 分からない: 戻す時期', { mark: '？' }]]);
  const both = files => [judgeMarks(withSections([yes, unsure], files)), judgeMarks(withSections([unsure, yes], files))];

  const [first, second] = both(base);
  assert.deepEqual(first.errors, ['answer-not-reflected BR-02'], '？ に結ぶ開いた未決が無い');
  assert.deepEqual(first.unmarked, ['BR-02'], '？ が残る行は確かめていない');
  assert.deepEqual({ ...second, recordText: null, files: null }, { ...first, recordText: null, files: null }, '取り込みの順を入れ替えても同じ（後勝ちにしない）');

  // ？ の書き出しの印を持つ開いた未決で反映する。まだ確かめていない（合意は求めない）。
  const opened = withExtraIssue(issueRow({ mark: 'bbbbbbbbbbbb' }), base);
  for (const result of both(opened)) {
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.unmarked, ['BR-02']);
  }
  // 未決が閉じ、答える人（依頼者）の画面の決まった答えがあると、？ は解けて行を確かめたと数える。合意を求める。
  const answered = markSection('依頼者', 'cccccccccccc', [['ISS-02', 'A: 戻す', { label: 'A' }]]);
  const closed = withExtraIssue(issueRow({ mark: 'bbbbbbbbbbbb', status: '決定（戻す）' }), base);
  for (const sections of [[yes, unsure, answered], [unsure, answered, yes], [answered, unsure, yes]]) {
    const result = judgeMarks(withSections(sections, closed));
    assert.deepEqual(result.unmarked, [], sections.length);
    assert.deepEqual(result.errors, ['answer-not-reflected BR-02'], '確かめた行は合意にする');
  }
  const agreed = withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' }), withExtraIssue(issueRow({ mark: 'bbbbbbbbbbbb', status: '決定（戻す）' }), baseFiles()));
  for (const sections of [[yes, unsure, answered], [answered, unsure, yes]]) {
    const result = judgeMarks(withSections(sections, agreed));
    assert.deepEqual(result.errors, []);
    assert.equal(result.canApprove, true);
  }
  // 答える人でない人の答えでは解けない。
  const wrongPerson = markSection('受注担当', 'cccccccccccc', [['ISS-02', 'A: 戻す', { label: 'A' }]]);
  assert.deepEqual(judgeMarks(withSections([yes, unsure, wrongPerson], agreed)).unmarked, ['BR-02']);
});

test('画面の印（AC-1）: ？ の補足で名指しされた答える人が同じ文に ○ なら、どちらの順でも未決なしで解ける。名指しの人が × なら解けず、名指しの無い ？ は今までどおり', () => {
  const named = (note, person = '受注担当') => markSection(person, 'bbbbbbbbbbbb', [['BR-02', `？ 分からない: ${note}`, { mark: '？' }]]);
  const fromRequester = mark => markSection('依頼者', 'aaaaaaaaaaaa', [['BR-02', mark === '○' ? '○ そのとおり' : '× 違う: 翌日に戻す', { mark }]]);
  const markedRows = { aaaaaaaaaaaa: { 'BR-02': fingerprintOf(RULE_TEXT) }, bbbbbbbbbbbb: { 'BR-02': fingerprintOf(RULE_TEXT) } };
  const both = (sections, files) => [judgeMarks(withSections(sections, files), { markedRows }), judgeMarks(withSections([...sections].reverse(), files), { markedRows })];
  const same = ([first, second]) => { assert.deepEqual({ ...second, recordText: null, files: null }, { ...first, recordText: null, files: null }, '取り込みの順を入れ替えても同じ'); return first; };

  // 名指しの ○: 未決を立てずに確かめたと数える（合意を求める）。合意にして出どころに ○ の書き出しの印を書くと承認できる。
  const proposed = same(both([named('依頼者に聞いて'), fromRequester('○')], withRule()));
  assert.deepEqual(proposed.unmarked, [], '名指しの ○ で ？ が解ける');
  assert.deepEqual(proposed.errors, ['answer-not-reflected BR-02'], '確かめた行は合意にする（？ に未決は求めない）');
  const agreedRule = withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' }));
  const agreed = same(both([named('依頼者に聞いて'), fromRequester('○')], agreedRule));
  assert.deepEqual([agreed.errors, agreed.unmarked, agreed.canApprove], [[], [], true]);
  // 承認の 1 枚も同じ結果（同じ screenMarkState・approvalBlockers で数える）。
  const sheetFiles = printed(withSections([named('依頼者に聞いて'), fromRequester('○')], agreedRule), markedRows);
  const sheet = listApprovalSheets(sourcesOf(sheetFiles), { tier: 3, answerImportRecord: markRecord(sheetFiles['01-回答の記録.md']) }).find(entry => entry.unit === '在庫');
  assert.equal(sheet.canApprove, true, '承認の 1 枚も承認できる');

  // 名指しの人が ×: ？ は解けず、× は × として反映を求める。
  const crossed = same(both([named('依頼者に聞いて'), fromRequester('×')], withRule()));
  assert.deepEqual([crossed.errors, crossed.unmarked, crossed.canApprove], [['answer-not-reflected BR-02', 'answer-not-reflected BR-02'], ['BR-02'], false], '？ と × のそれぞれに反映が要る');
  // ？ に未決を立てても、名指しの人の × は残る（× を反映しないと失敗）。
  const issueForUnsure = withExtraIssue(issueRow({ mark: 'bbbbbbbbbbbb' }), withRule());
  assert.deepEqual(same(both([named('依頼者に聞いて'), fromRequester('×')], issueForUnsure)).errors, ['answer-not-reflected BR-02'], '× は名指しで解けない');

  // 名指しの無い ？・自分の名だけの ？ は、今までどおり未決が要る（○ がほかの人にあっても）。
  for (const note of ['戻す時期', '受注担当として分からない']) {
    const result = same(both([named(note), fromRequester('○')], agreedRule));
    assert.deepEqual([result.errors, result.unmarked, result.canApprove],
      [['ai-proposal-agreed BR-02', 'answer-not-reflected BR-02', 'heavy-mark-not-from-screen BR-02'], ['BR-02'], false], `${note}: 確かめていない行の合意は失敗`);
  }
  // 長い名を先に照らす: 「依頼者の代理」を名指しした ？ は、依頼者の ○ では解けない。
  const withDeputy = files => ({ ...files, '00-製品.md': files['00-製品.md'].replace('| 依頼者 | 社長 | 在庫 |', '| 依頼者 | 社長 | 在庫 |\n| 依頼者の代理 | 社長の代理 | 在庫 |') });
  // 名指しの人の印が ？ なら、ほかの人の ○ があっても解けない（名指しの人の印が無い時も同じ。上の名指しの無い ？ と同じ扱い）。
  const deputyAgreedA = withDeputy(agreedRule);
  const unsureRequester = markSection('依頼者', 'cccccccccccc', [['BR-02', '？ 分からない: 受注担当に聞いて', { mark: '？' }]]);
  const deputyYesA = markSection('依頼者の代理', 'aaaaaaaaaaaa', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const threeRows = { ...markedRows, cccccccccccc: { 'BR-02': fingerprintOf(RULE_TEXT) } };
  for (const sections of [[named('依頼者に聞いて'), unsureRequester, deputyYesA], [deputyYesA, unsureRequester, named('依頼者に聞いて')]]) {
    const result = judgeMarks(withSections(sections, deputyAgreedA), { markedRows: threeRows });
    assert.deepEqual([result.unmarked, result.canApprove], [['BR-02'], false], '名指しの人が ？ なら解けない');
  }
  const deputy = same(both([named('依頼者の代理に聞いて'), fromRequester('○')], withDeputy(agreedRule)));
  assert.deepEqual([deputy.unmarked, deputy.canApprove], [['BR-02'], false], '依頼者の代理の印が無いので解けない');
  const deputyYes = markSection('依頼者の代理', 'dddddddddddd', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const deputyRows = { ...markedRows, dddddddddddd: { 'BR-02': fingerprintOf(RULE_TEXT) } };
  const deputyAgreed = withDeputy(withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 dddddddddddd' })));
  for (const sections of [[named('依頼者の代理に聞いて'), deputyYes], [deputyYes, named('依頼者の代理に聞いて')]]) {
    const result = judgeMarks(withSections(sections, deputyAgreed), { markedRows: deputyRows });
    assert.deepEqual([result.errors, result.unmarked, result.canApprove], [[], [], true], '依頼者の代理の ○ で解ける');
  }
});

test('画面の印（AC-1）: 名指しは聞く相手として書いた名（「〈名〉に」「〈名〉へ」の後に聞く・確かめるなどが続く形と、と・や・、・・でつないだ名の並びの後の同じ形）だけで、名指しされた全員の今の文に合う ○ が要る', () => {
  const named = (note, person = '受注担当') => markSection(person, 'bbbbbbbbbbbb', [['BR-02', `？ 分からない: ${note}`, { mark: '？' }]]);
  const yesFrom = (person, exportSha) => markSection(person, exportSha, [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const withDeputy = files => ({ ...files, '00-製品.md': files['00-製品.md'].replace('| 依頼者 | 社長 | 在庫 |', '| 依頼者 | 社長 | 在庫 |\n| 依頼者の代理 | 社長の代理 | 在庫 |') });
  const agreed = withDeputy(withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' })));
  const markedRows = Object.fromEntries(['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'dddddddddddd'].map(sha => [sha, { 'BR-02': fingerprintOf(RULE_TEXT) }]));
  const judge = sections => {
    const results = [sections, [...sections].reverse()].map(list => judgeMarks(withSections(list, agreed), { markedRows }));
    assert.deepEqual({ ...results[1], recordText: null, files: null }, { ...results[0], recordText: null, files: null }, '取り込みの順を入れ替えても同じ');
    return [results[0].unmarked, results[0].canApprove];
  };
  const requester = yesFrom('依頼者', 'aaaaaaaaaaaa');
  const deputy = yesFrom('依頼者の代理', 'dddddddddddd');
  // 名が中身として出るだけ（「依頼者だけ」「依頼者が」「受注担当なので」）は名指しでない。聞く相手は表に無い「課長」「事務所」。
  for (const note of [
    '取消の電話を受けるのは受注担当なので、依頼者だけだと依頼者がいない時に止められない。依頼者だけでよいかは課長に聞きたい',
    '誰が取り消せるか（依頼者だけか）は事務所が決めること',
    // 「に」「へ」の後が聞く相手と分かる動詞でない物（渡す・知らせる・回す）も名指しでない。
    '数えた紙を依頼者に渡す時に、戻す数が合っているかが分からない',
    '戻した数は依頼者に知らせるが、その時期が分からない',
    '伝票を依頼者へ回すかが分からない',
  ]) assert.deepEqual(judge([named(note), requester]), [['BR-02'], false], `名指しでない: ${note}`);
  // 聞く相手として書いた名（「に」「へ」の後に、聞く・確かめる・相談する・尋ねる・問い合わせるなど）: その人の ○ で解ける。
  for (const note of ['依頼者に確かめてほしい', '依頼者へ聞いて', '依頼者に相談したい', '依頼者へ問い合わせてほしい', '依頼者にも尋ねたい']) {
    assert.deepEqual(judge([named(note), requester]), [[], true], `名指し: ${note}`);
  }
  // 2 人の名指し: 1 人だけ ○ なら解けず、2 人とも ○ なら解ける。
  for (const note of ['依頼者と依頼者の代理に聞いて', '依頼者・依頼者の代理へ確かめてほしい', '依頼者や依頼者の代理に聞きたい', '依頼者、依頼者の代理に聞いて']) {
    assert.deepEqual(judge([named(note), requester]), [['BR-02'], false], `1 人だけ ○ では解けない: ${note}`);
    assert.deepEqual(judge([named(note), deputy]), [['BR-02'], false], `もう 1 人だけ ○ でも解けない: ${note}`);
    assert.deepEqual(judge([named(note), requester, deputy]), [[], true], `全員の ○ で解ける: ${note}`);
  }
});

test('画面の印（AC-2）: ○ の後に行の文を書き換えると、指紋のある ○ は数えず重い行は承認を止める。指紋の無い前の取り込みの ○ は今までどおり数える', () => {
  const yes = markSection('受注担当', 'aaaaaaaaaaaa', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const markedRows = { aaaaaaaaaaaa: { 'BR-02': fingerprintOf(RULE_TEXT) } };
  const agreed = withSections([yes], withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' })));
  const kept = judgeMarks(agreed, { markedRows });
  assert.deepEqual([kept.errors, kept.unmarked, kept.canApprove, kept.integrity], [[], [], true, []]);

  const rewritten = withSections([yes], withRule(ruleRow({ text: '取消の在庫は翌日に戻す', status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' })));
  const changed = judgeMarks(rewritten, { markedRows });
  assert.deepEqual(changed.unmarked, ['BR-02'], '文の変わった ○ は数えない');
  assert.equal(changed.canApprove, false);
  assert.deepEqual(changed.errors, ['ai-proposal-agreed BR-02', 'heavy-mark-not-from-screen BR-02'], '合意のままなら AI の提案だけの合意として失敗');
  // 指紋の無い前の取り込みの ○ は、文を見ずに数える（互換）。
  const legacy = judgeMarks(rewritten);
  assert.deepEqual(legacy.unmarked, []);
  assert.deepEqual(legacy.errors, []);
});

test('画面の印（AC-3）: × を受けた行は、文を直して出どころに書き出しの印を書き、合意でなくすると反映に数え、重い行は次の回の画面に出て ○ まで承認を止める', () => {
  const no = markSection('受注担当', 'aaaaaaaaaaaa', [['BR-02', '× 違う: 翌日に戻す', { mark: '×' }]]);
  const markedRows = { aaaaaaaaaaaa: { 'BR-02': fingerprintOf(RULE_TEXT) } };
  assert.deepEqual(judgeMarks(withSections([no], withRule()), { markedRows }).errors, ['answer-not-reflected BR-02']);

  const fixedRow = ruleRow({ text: '取消の在庫は翌日に戻す', source: 'AI の提案（画面の印 aaaaaaaaaaaa を受けて直した）' });
  const fixed = withSections([no], withRule(fixedRow));
  const result = judgeMarks(fixed, { markedRows });
  assert.deepEqual(result.errors, [], '文を直す道で反映した');
  assert.deepEqual(result.unmarked, ['BR-02'], '直した文には前の印を数えないので、重い行は承認を止める');
  const page = answerPageData(sourcesOf(result.files), { tier: 3, person: '受注担当', answerImportRecord: result.recordText });
  const shown = page.data.ai.find(row => row.id === 'BR-02');
  assert.ok(shown && shown.markable && !shown.hidden && shown.text.startsWith('取消の在庫は翌日に戻す'), '次の回の画面に直した文で出る');

  // 文を直さず出どころに印を書いただけ、文を直しても出どころに印が無い、合意にした、は反映に数えない。
  for (const row of [ruleRow({ source: 'AI の提案（画面の印 aaaaaaaaaaaa を受けて直した）' }), ruleRow({ text: '取消の在庫は翌日に戻す' }),
    ruleRow({ text: '取消の在庫は翌日に戻す', source: 'AI の提案（画面の印 aaaaaaaaaaaa を受けて直した）', status: '合意' })]) {
    assert.ok(judgeMarks(withSections([no], withRule(row)), { markedRows }).errors.includes('answer-not-reflected BR-02'), row);
  }
  // 直した文に、次の回の ○（今の文の指紋）が付くと確かめたと数える。
  const yes = markSection('受注担当', 'dddddddddddd', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const again = judgeMarks(withSections([no, yes], withRule(fixedRow)), { markedRows: { ...markedRows, dddddddddddd: { 'BR-02': fingerprintOf('取消の在庫は翌日に戻す') } } });
  assert.deepEqual(again.unmarked, []);
});

test('画面の印（AC-4）: 出どころの「画面の答え <印> <問いの ID>」は、答える人の照合の通った答えの文と全体が一致する時だけ ○ に数え、1 字違い・答える人違い・照合の通らない節は止める', () => {
  const closedIssue = files => withExtraIssue(issueRow({ status: '決定（戻す）' }), files);
  const answered = (person = '依頼者', answer = `A: ${RULE_TEXT}。補足: 月末は別に数える`, label = 'A') => markSection(person, 'dddddddddddd', [['ISS-02', answer, { label }]]);
  const rule = (text = RULE_TEXT) => ruleRow({ text, status: '合意', source: 'AI の提案（画面の答え dddddddddddd ISS-02）' });
  const judge = (row, section = answered(), options = {}) => judgeMarks(withSections([section], closedIssue(withRule(row))), options);

  const same = judge(rule());
  assert.deepEqual(same.unmarked, [], '補足を除いた答えの文と全体が一致する');
  assert.deepEqual(same.errors, []);
  assert.equal(same.canApprove, true);
  assert.deepEqual(judge(rule('取消の在庫は戻す　')).unmarked, [], '空白の詰めと NFKC の後で比べる');
  assert.deepEqual(judge(rule('取消の在庫は戻す'), answered('依頼者', '取消の在庫は戻す', '—')).unmarked, [], '直して書いた文（記号の無い答え）とも比べる');

  const longer = judge(rule('取消の在庫は必ず戻す'));
  assert.deepEqual(longer.unmarked, ['BR-02'], '1 字でも違えば数えない');
  assert.ok(longer.errors.includes('heavy-mark-not-from-screen BR-02') && longer.errors.includes('ai-proposal-agreed BR-02'));
  assert.deepEqual(judge(rule('取消の在庫は戻す。月末は別に数える')).unmarked, ['BR-02'], '補足を足した文も数えない');
  assert.deepEqual(judge(rule(), answered('受注担当')).unmarked, ['BR-02'], '答えた人が問いの答える人でない');
  assert.deepEqual(judge(rule(), answered(), { tamper: ['dddddddddddd'] }).unmarked, ['BR-02'], '照合の通らない節の答え');
  assert.deepEqual(judge(ruleRow({ status: '合意', source: 'AI の提案（画面の答え dddddddddddd ISS-03）' })).unmarked, ['BR-02'], '問いの ID が違う');
});

test('画面の印（AC-4）: 同じ人の同じ書き出しで、問いの答え（文そのままの ○）より後ろの行に前の文への × があっても、今の文に合う ○ を最新として数える。今の文への × が後なら × が勝つ', () => {
  const OLD_TEXT = '取消の在庫は必ず戻す';
  const closedIssue = files => withExtraIssue(issueRow({ status: '決定（戻す）' }), files);
  // 依頼者が 1 枚の書き出しで、ISS-02 に答え（候補の文 = 今の行の文）、その後ろの行で BR-02（その時の文は OLD_TEXT）に × を付けた。
  const section = markSection('依頼者', 'dddddddddddd', [['ISS-02', `A: ${RULE_TEXT}`, { label: 'A' }], ['BR-02', '× 違う: 必ずではない', { mark: '×' }]]);
  // 反映: BR-02 の文を答えの文に直し、出どころに「画面の答え」を書いて合意にした。
  const rule = ruleRow({ status: '合意', source: 'AI の提案（画面の答え dddddddddddd ISS-02、画面の印 dddddddddddd）' });
  const files = withSections([section], closedIssue(withRule(rule)));
  const fixed = judgeMarks(files, { markedRows: { dddddddddddd: { 'BR-02': fingerprintOf(OLD_TEXT) } } });
  assert.deepEqual([fixed.errors, fixed.unmarked, fixed.canApprove], [[], [], true], '前の文への × は、今の文に合う ○ より優先しない');
  // × が今の文への物（指紋が今の文に合う）なら、後の × が勝つ（今のまま）。
  const crossed = judgeMarks(files, { markedRows: { dddddddddddd: { 'BR-02': fingerprintOf(RULE_TEXT) } } });
  assert.deepEqual([crossed.unmarked, crossed.canApprove], [['BR-02'], false], '今の文への × は × のまま');
  // 別の書き出しでは後の物: 前の書き出しの今の文への ○ の後に、後の書き出しで古い文に × を付けたら、前の ○ は数えない（厳しい側）。
  const earlierYes = markSection('依頼者', 'aaaaaaaaaaaa', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const laterNo = markSection('依頼者', 'bbbbbbbbbbbb', [['BR-02', '× 違う: 必ずではない', { mark: '×' }]]);
  const agreedRule = ruleRow({ status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' });
  const acrossRows = { aaaaaaaaaaaa: { 'BR-02': fingerprintOf(RULE_TEXT) }, bbbbbbbbbbbb: { 'BR-02': fingerprintOf(OLD_TEXT) } };
  const across = judgeMarks(withSections([earlierYes, laterNo], withRule(agreedRule)), { markedRows: acrossRows });
  assert.deepEqual([across.unmarked, across.canApprove], [['BR-02'], false], '後の書き出しの古い文への × が、前の書き出しの ○ を消す');
});

test('画面の印（AC-1）: 人ごとに今の文に合う印の最新を見る。今の文に × を付けた人は、別の文への ○ の後に文が戻っても × のまま止め、今の文への ○ の後の書き出しで別の文に × ？ を付けた人も止める', () => {
  const OTHER_TEXT = '取消の在庫は翌日に戻す';
  const print = text => ({ 'BR-02': fingerprintOf(text) });
  // 受注担当: 書き出し 1 で文 T に ×、書き出し 2 で文 T2 に ○。AI が文を T に戻し、依頼者が書き出し 3 で T に ○。
  const s1 = markSection('受注担当', '111111111111', [['BR-02', '× 違う: 翌日に戻す', { mark: '×' }]]);
  const s2 = markSection('受注担当', '222222222222', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const s3 = markSection('依頼者', '333333333333', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const prints = { '111111111111': print(RULE_TEXT), '222222222222': print(OTHER_TEXT), '333333333333': print(RULE_TEXT) };
  const back = withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 111111111111、画面の印 333333333333' }));
  const reverted = judgeMarks(withSections([s1, s2, s3], back), { markedRows: prints });
  assert.deepEqual([reverted.unmarked, reverted.canApprove], [['BR-02'], false], '今の文への × は、別の文への後の ○ で消えない');
  assert.ok(reverted.errors.includes('answer-not-reflected BR-02'), '今の文への × の反映が要る');
  // 受注担当が戻した文に後の書き出しで ○ を付けると、今の文に合う最新が ○ になり解ける。
  const s4 = markSection('受注担当', '444444444444', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const again = judgeMarks(withSections([s1, s2, s3, s4], withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 333333333333、画面の印 444444444444' }))),
    { markedRows: { ...prints, '444444444444': print(RULE_TEXT) } });
  assert.deepEqual([again.errors, again.unmarked, again.canApprove], [[], [], true]);

  // 依頼者: 書き出し a で今の文 T に ○、後の書き出し b で別の文 T2 に × か ？。文が T に戻っても、前の ○ を数えず止める。
  const agreedRule = withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' }));
  const yesT = markSection('依頼者', 'aaaaaaaaaaaa', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const laterPrints = { aaaaaaaaaaaa: print(RULE_TEXT), bbbbbbbbbbbb: print(OTHER_TEXT) };
  for (const [mark, answer] of [['×', '× 違う: 翌日ではない'], ['？', '？ 分からない: 翌日かどうか']]) {
    const later = markSection('依頼者', 'bbbbbbbbbbbb', [['BR-02', answer, { mark }]]);
    const result = judgeMarks(withSections([yesT, later], agreedRule), { markedRows: laterPrints });
    assert.deepEqual([result.unmarked, result.canApprove], [['BR-02'], false], `後の書き出しの別の文への ${mark} が前の ○ を止める`);
  }
  // 後の書き出しで別の文に ○ を付けただけなら、今の文への ○ はそのまま数える。
  const laterYes = markSection('依頼者', 'bbbbbbbbbbbb', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const kept = judgeMarks(withSections([yesT, laterYes], agreedRule), { markedRows: laterPrints });
  assert.deepEqual([kept.errors, kept.unmarked, kept.canApprove], [[], [], true]);
  // 今の文に合う印が無い人は確かめていない（別の文への ○ だけでは数えない）。
  const onlyOther = judgeMarks(withSections([laterYes], withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 bbbbbbbbbbbb' }))), { markedRows: laterPrints });
  assert.deepEqual([onlyOther.unmarked, onlyOther.canApprove], [['BR-02'], false]);
});

test('画面の印（AC-1）: 名の後に聞く動詞があっても、打ち消し・譲歩の形（聞いても・聞かないで・聞かなくて・確認する必要は無い・確かめなくてよい）は名指しでない', () => {
  const named = note => markSection('受注担当', 'bbbbbbbbbbbb', [['BR-02', `？ 分からない: ${note}`, { mark: '？' }]]);
  const requester = markSection('依頼者', 'aaaaaaaaaaaa', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const agreed = withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' }));
  const markedRows = { aaaaaaaaaaaa: { 'BR-02': fingerprintOf(RULE_TEXT) }, bbbbbbbbbbbb: { 'BR-02': fingerprintOf(RULE_TEXT) } };
  const judge = note => { const result = judgeMarks(withSections([named(note), requester], agreed), { markedRows }); return [result.unmarked, result.canApprove]; };
  for (const note of [
    '依頼者に聞いても分からない。社長の奥さんが決める',
    '依頼者に聞かないでほしい',
    '依頼者に確認する必要は無い。倉庫の人が知っている',
    '依頼者へ聞く必要はない',
    '依頼者に確かめなくてよい',
    '依頼者に聞かなくても倉庫の人が分かる',
    '依頼者に相談せずに決めたい',
  ]) assert.deepEqual(judge(note), [['BR-02'], false], `名指しでない: ${note}`);
  // 打ち消しの無い形と、「聞かないと分からない」（聞く相手として書いた）は名指し。
  for (const note of ['依頼者に聞いて', '依頼者に聞かないと分からない', '依頼者に確かめてもらいたい。倉庫の人に聞いても分からない']) {
    assert.deepEqual(judge(note), [[], true], `名指し: ${note}`);
  }
});

test('画面の印（AC-1）: 聞く動詞の直後の活用（打ち消し・過去）と、同じ文の残り（ではなく・意味が無い・要らない・迷い・譲歩）で名指しを読み、迷う形は名指しと読まない', () => {
  const named = note => markSection('受注担当', 'bbbbbbbbbbbb', [['BR-02', `？ 分からない: ${note}`, { mark: '？' }]]);
  const requester = markSection('依頼者', 'aaaaaaaaaaaa', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const agreed = withRule(ruleRow({ status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' }));
  const markedRows = { aaaaaaaaaaaa: { 'BR-02': fingerprintOf(RULE_TEXT) }, bbbbbbbbbbbb: { 'BR-02': fingerprintOf(RULE_TEXT) } };
  const judge = note => { const result = judgeMarks(withSections([named(note), requester], agreed), { markedRows }); return [result.unmarked, result.canApprove]; };
  // 名指しでない: 聞く相手でない（ではなく・意味が無い・要らない・譲歩）、もう聞いた（過去の形）、動詞自身の打ち消し。読点で区切りの走査を止めない。
  for (const note of [
    '依頼者に聞くのではなく社長が決める',
    '依頼者に聞くのは意味がない',
    '依頼者に聞く、のではなく社長が決める',
    '依頼者に聞いた話では分からない',
    '依頼者に聞いたが分からない',
    '依頼者に聞きません',
    '依頼者に聞く必要はありません',
    '依頼者に聞いても無駄',
    '依頼者に聞くまでもない',
    '依頼者に聞いてもいいか分からない',
    // 打ち消し・済んだ形・比べる形・禁止の言い換え（いずれも止める側に倒す）。
    '依頼者に聞いてない',
    '依頼者に確認できない',
    '依頼者に確かめられない',
    '依頼者に聞きましたが分からない',
    '依頼者に確認済み',
    '依頼者に確認なしで決めたい',
    '依頼者に聞くな、と言われた',
    '依頼者に聞くより社長に聞いた方が早い',
    '依頼者に聞いてはいけない',
    '依頼者に聞くのはやめたい',
    '依頼者に聞くことはない',
    '依頼者に聞いて、倉庫の人に聞いても分からない',
    // 丁寧な打ち消し・助詞をはさむ打ち消し・ないで・ずに・なくて は、聞くことが要る形でなければ名指しでない。
    '依頼者に聞くのではありません',
    '依頼者に聞くのじゃありません',
    '依頼者に確認すべきではありません',
    '依頼者に聞くことはありません',
    '依頼者に聞くことはできません',
    '依頼者に聞く必要はございません',
    '依頼者に聞く必要は全くありません',
    '依頼者に確認をしないで',
    '依頼者に相談はしないで',
    '依頼者に確認をせずに決める',
    '依頼者に確認を取らないで',
    '依頼者に確認はしません',
    '依頼者に聞いてもらわないで',
    '依頼者に聞いてもらわなくていい',
    '依頼者に確認していただかなくて結構です',
    '依頼者に聞いてほしくありません',
    '依頼者に聞いてほしくないです',
    '依頼者に聞くつもりはありません',
    '依頼者に聞こうと思いません',
    '依頼者に聞く時間がありません',
    '依頼者に聞いていいか分かりません',
    '依頼者に聞くべきか分かりません',
    '依頼者に聞くかどうか分かりません',
    '依頼者に聞くかもしれません',
    // 許しを頼む問い・許しの後の「けど」は譲歩。常体の打ち消し・必要なし・聞かないと決めた・迷い。
    '依頼者に聞いてもいいですか',
    '依頼者に聞いてもよいでしょうか',
    '依頼者に聞いてもいい？',
    '依頼者に聞いてもいいけど分からない',
    '依頼者に確認はしない',
    '依頼者に聞く必要は全くない',
    '依頼者に聞く必要なし',
    '依頼者に聞かないと決めた',
    '依頼者に聞かないと言われた',
    '依頼者に聞くべきか分からない',
    '依頼者に聞いてよいのか迷っています',
    '依頼者に聞いて、それでも分からなければ社長',
    // 聞くことが要る形・許し・ませんか を、文全体で打ち消す・問う形は名指しでない。
    '依頼者に聞かなければいけないとは思いません',
    '依頼者に聞かなきゃいけないわけではありません',
    '依頼者に聞かなくてはいけないわけではありません',
    '依頼者に確認しなければならないとは限りません',
    '依頼者に確認しなければならないとは言えません',
    '依頼者に聞かなきゃとは思いません',
    '依頼者に聞かないといけないなんて思わないで',
    '依頼者に聞かないとは決めていません',
    '依頼者に聞いてもよいとは思わない',
    '依頼者に聞いても構わないとは言っていない',
    '依頼者に聞いてもいいとは限らない',
    '依頼者に聞いてもいいが、社長が決める',
    '依頼者に聞くのは違いませんか',
    '依頼者に聞くのはおかしくありませんか',
    '依頼者に聞くのではありませんか',
    '依頼者に聞くべきではありませんか',
    '依頼者に聞くべきか、分からない',
    // 「とても」は譲歩に数えないが、無理・難しいは名指しでない。「とでも」は譲歩。
    '依頼者に聞くのはとても無理',
    '依頼者に聞くのはとても難しい',
    '依頼者に聞くとでも思ったか',
    // 頼む語の無い「ませんか」は打ち消し。許しの直後の逆接の「が」と、「だろう」「かも」は譲歩。
    '依頼者に聞かないといけませんか',
    '依頼者に確認しなければなりませんか',
    '依頼者に聞いてもいいが社長が決める',
    '依頼者に聞いてもいいだろうと思うが自信がない',
    '依頼者に聞いてもいいかもしれない',
    // 動詞の後が 200 字を超える長い 1 文は、字面で読み切れないので名指しと読まない。
    `依頼者に聞いて${'倉庫の数を数える'.repeat(30)}`,
  ]) assert.deepEqual(judge(note), [['BR-02'], false], `名指しでない: ${note}`);
  // 名指し: 聞くことが要る形（ないと・なくては）、頼む形（てもらえませんか）、許し（てみてもいい）、仮定（たら）、勧め（た方がよい）。
  for (const note of [
    '依頼者に聞かないと分かりません',
    '依頼者にも聞いてもらえませんか',
    '依頼者に聞いてみてもいい',
    '依頼者に聞かなくてはいけません',
    '依頼者に確認した方がよい',
    '依頼者に聞いたら分かる',
    // 聞くことが要る形の言い換え・前提の形・直す形。
    '依頼者に確認しなければ決められない',
    '依頼者に聞いたうえで決めたい',
    '依頼者に聞けば分かる',
    '依頼者に聞かないとどうしても分からない',
    '依頼者に確かめなおしてほしい',
    // 助詞をはさんでも、聞くことが要る形は名指し。
    '依頼者に確認をしないと分からない',
    '依頼者に相談はしなければならない',
    // 丁寧に言い切る聞くことが要る形と、頼む形。
    '依頼者に聞かないといけません',
    '依頼者に確認しなければなりません',
    '依頼者に聞かないと決められない',
    '依頼者に聞いてくれませんか',
    '依頼者に確認していただけませんか',
    // 打ち消しと迷いは最初の読点までの句で見るので、読点の後の別の話は名指しを外さない。
    '依頼者に聞いてください、私には分かりません',
    '依頼者に聞いて、どうするか決めてほしい',
    '依頼者に聞いて、どちらか決めて',
    '依頼者に相談して、良いかどうか決めたい',
    // 願いの打ち消しと無理・難しいも句で見る。頼む語の後の「ませんか」は頼む形。
    '依頼者に聞いて、無理なら社長に',
    '依頼者に聞いてください、間違えたくないので',
    '依頼者に確認させてもらえませんか',
    // 長い補足でも、句点で区切った短い文の名指しは読む。
    `依頼者に聞いて。${'倉庫の数を数える'.repeat(30)}`,
  ]) assert.deepEqual(judge(note), [[], true], `名指し: ${note}`);
});

test('画面の印（AC-1）: 句点の無い長い補足でも、名指しの読みは補足の長さに比例する時間で終わる', () => {
  const names = ['依頼者', '受注担当', '管理者'];
  for (const unit of ['依頼者に聞いてもいい', '依頼者に聞いて、', '依頼者と管理者に聞いてもいいか']) {
    const note = unit.repeat(Math.ceil(20000 / unit.length));
    const started = performance.now();
    namedAnswerers(note, names, '受注担当');
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `${unit} を ${note.length} 字: ${elapsed.toFixed(1)} ms`);
  }
});

test('画面の印（AC-2）: 印の行の文の指紋は取り込みの節の表にあり、節の指紋だけを消すと照合が通らない。取り込みの記録に指紋の欄を足しても消しても、文の書き換えを見逃さない', () => {
  const yes = markSection('依頼者', 'aaaaaaaaaaaa', [['BR-02', '○ そのとおり', { mark: '○' }]]);
  const prints = { aaaaaaaaaaaa: { 'BR-02': fingerprintOf(RULE_TEXT) } };
  const rewritten = withSections([yes], withRule(ruleRow({ text: '取消の在庫は戻さない', status: '合意', source: 'AI の提案、画面の印 aaaaaaaaaaaa' })));
  const changed = judgeMarks(rewritten, { markedRows: prints });
  assert.deepEqual([changed.unmarked, changed.canApprove, changed.integrity], [['BR-02'], false, []], '指紋のある ○ は書き換えた文に数えない');
  // 節から指紋の列だけを消す（取り込みの記録はそのまま）: 節が書き換えられたので照合が通らず、○ を数えない。
  const stripped = judgeMarks(rewritten, { markedRows: {}, recordPrints: prints });
  assert.deepEqual([stripped.unmarked, stripped.canApprove, stripped.integrity], [['BR-02'], false, ['answer-import-changed']]);
  // 取り込みの記録の節に、今の文の指紋の欄（markedRows）を足しても、指紋は節の表から読むので数えない。
  const record = JSON.parse(changed.recordText);
  record.sections[0].markedRows = { 'BR-02': fingerprintOf('取消の在庫は戻さない') };
  const sources = sourcesOf(changed.files);
  const model = parseRequirementSet(sources);
  const imports = checkAnswerImports({ files: sources, model, recordText: JSON.stringify(record) });
  assert.deepEqual(imports.errors.map(entry => entry.code), ['heavy-mark-not-from-screen'], '照合は通り、○ を数えない');
  assert.deepEqual(ids(approvalBlockers({ model, verified: imports.verified, unit: '在庫' }).unmarkedHeavy), ['BR-02'], '記録の欄では指紋を変えられない');
});

test('画面の印（AC-5）: 画面の答えから書いた行で文が一致しない物は、答えた人の回答用紙の「AI が足したこと」の先頭に伏せずに出る。印 × ？ を受けて立てた未決に結ぶ行は、その未決の答える人の画面で伏せない', () => {
  // ISS-03: BR-02 に結ぶ、依頼者が答える作る前の重い未決（今回の問い）。これだけなら BR-02 は依頼者の画面で伏せる。
  const heavyIssue = '| 取消を受けるか | ISS-03 | 止める（在庫） | 戻せない | 依頼者 | — | 在庫がずれる | A: 受ける B: 受けない | 依頼者 | — | 作る前 | BR-02 | 未決 |';
  const page = (files, recordText = markRecord(files['01-回答の記録.md'])) => answerPageData(sourcesOf(files), { tier: 3, person: '依頼者', answerImportRecord: recordText }).data;
  const hiddenBase = withExtraIssue(heavyIssue, withRule(ruleRow({ text: '取消の在庫は必ず戻す' })));
  assert.equal(page(hiddenBase).ai.find(row => row.id === 'BR-02')?.hidden, true, '前提: 依頼者が答える重い問いに結ぶ行は伏せる');

  const answered = markSection('依頼者', 'dddddddddddd', [['ISS-02', `A: ${RULE_TEXT}`, { label: 'A' }]]);
  const own = withSections([answered], withExtraIssue(issueRow({ status: '決定（戻す）' }), withExtraIssue(heavyIssue,
    withRule(ruleRow({ text: '取消の在庫は必ず戻す', source: 'AI の提案（画面の答え dddddddddddd ISS-02）' })))));
  const ownData = page(own);
  assert.equal(ownData.ai[0].id, 'BR-02', '先頭に出る');
  assert.equal(ownData.ai[0].group, 'あなたの答えから書いた行');
  assert.equal(ownData.ai[0].own, true);
  assert.equal(ownData.ai[0].hidden, false);
  assert.equal(ownData.ai[0].markable, true);
  // 受注担当の答えから書いた行ではないので、受注担当の画面では先頭の見出しに入らない。
  const other = answerPageData(sourcesOf(own), { tier: 3, person: '受注担当', answerImportRecord: markRecord(own['01-回答の記録.md']) }).data;
  assert.ok(!other.ai.some(row => row.own));

  // 印 ？ を受けて立てた未決（書き出しの印を持つ）に結ぶ行は、その未決の答える人（依頼者）の画面で伏せない。
  const unsure = markSection('依頼者', 'bbbbbbbbbbbb', [['BR-02', '？ 分からない', { mark: '？' }]]);
  const marked = withSections([unsure], withExtraIssue(heavyIssue.replace('| BR-02 | 未決 |', '| BR-02、画面の印 bbbbbbbbbbbb | 未決 |'), withRule()));
  const markedRow = page(marked).ai.find(row => row.id === 'BR-02');
  assert.equal(markedRow.hidden, false);
  assert.equal(markedRow.markable, true);
  // 印を持たない未決なら今までどおり伏せる。
  const unmarkedIssue = withSections([unsure], withExtraIssue(heavyIssue, withRule()));
  assert.equal(page(unmarkedIssue).ai.find(row => row.id === 'BR-02').hidden, true);
});

// ---- 依頼の承認と、承認の後の要確認・凍結（一時の案件） ----

const temporaryBase = await realpath(tmpdir());
async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-req-approval-'));
  t.after(async () => { assert.ok(root.startsWith(temporaryBase + sep)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: '試験の製品' }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  await writeFile(join(root, 'work/evidence/human.md'), '人が検査の十分さを確かめた記録。\n');
  return root;
}
const create = (root, title) => createIntake(root, { title, summary: '合成の依頼。実資源へのアクセスはしない。', workload: ['api'], tier: '2' });
const answerAll = async (root, m) => { for (const q of m.questions) await answerAsHuman(root, { id: m.id, question: q.id, answer: `合成の回答（${q.id}）`, actor: 'fixture' }); };
const approve = (root, m) => approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' });
const ISSUES = 'docs/product/requirements/30-未決.md';
const TEMPLATE_ISSUE_ROW = /^\| 未確定 \| 未確定 \|.*\|$/m;
// 雛形の未決の表の空の行を、在庫の要求（REQ-01）と出荷の要求（REQ-02）に結ぶ軽い未決 2 件に置き換える。
async function writeIssues(root, { first = ISSUE_ROW } = {}) {
  const path = join(root, ISSUES);
  // intake create が依頼の問いから立てた未決の行は、この試験の材料では使わない（依頼の問いは会話の intake answer で答える）ので消し、
  // 合成の未決 2 件を表の先頭に置く（雛形の未決の行は intake create が依頼の問いの行に置き換える）。
  const text = withoutIntakeIssueRows(await readFile(path, 'utf8'));
  const second = '| 出荷の締め | ISS-02 | 止めない | 戻せる | 受注担当 | 試作を見て | 締めが遅れる | A: 夕方 B: 昼 | 受注担当 | A。いつもの時刻 | 試作の前 | REQ-02 | 未決 |';
  const next = TEMPLATE_ISSUE_ROW.test(text) ? text.replace(TEMPLATE_ISSUE_ROW, `${first}\n${second}`)
    : /^\| 一覧の並び \| ISS-01 \|/m.test(text) ? text.replace(/^\| 一覧の並び \| ISS-01 \|.*$/m, first)
    : text.replace(/^(\| 決めること \|[^\n]*\n\|[-|]+\|\n)/m, `$1${first}\n${second}\n`);
  assert.ok(next.includes(first));
  await writeFile(path, next);
}
// 雛形の未決の表の列を、合成の行の列にそろえる（雛形の列の名前は違ってよいが、行の数をそろえる）。
async function useIssueHeader(root) {
  const path = join(root, ISSUES);
  const text = await readFile(path, 'utf8');
  await writeFile(path, text.replace(/^\| 決めること \|[^\n]*\n\|[-|]+\|\n/m, ISSUE_HEADER));
}
async function twoUnits(t, { fill = true } = {}) {
  const root = await project(t);
  const stock = await create(root, '在庫');
  const ship = await create(root, '出荷');
  await useIssueHeader(root);
  await writeIssues(root);
  if (fill) await fillRequirementTemplate(root);
  await answerAll(root, stock);
  return { root, stock, ship };
}

test('intake approve（段 2）: 承認を止める未決が残れば受領証を書かずに断り、0 件なら通って受領証に requirementScopes が入り schema に合う', async t => {
  const { root, stock } = await twoUnits(t);
  assert.equal(stock.artifacts.requirementPath, 'docs/product/requirements/10-在庫.md');
  const receiptPath = join(root, 'work/approvals', stock.sessionId, 'product-intent.json');
  await writeIssues(root, { first: ISSUE_ROW.replace('| 止めない |', '| 止める（全部） |') });
  await assert.rejects(approve(root, stock), /承認を止める物が残っています[\s\S]*ISS-01/);
  await assert.rejects(readFile(receiptPath), { code: 'ENOENT' });
  const status = await requirementApprovalStatus(root, stock.artifacts.requirementPath);
  assert.equal(status.canApprove, false);
  assert.deepEqual(ids(status.stopping), ['ISS-01']);
  // 取り込みの節が記録に無いと（照合の失敗）止める。
  const answersPath = join(root, 'docs/product/requirements/01-回答の記録.md');
  const answersText = await readFile(answersPath, 'utf8');
  await writeIssues(root);
  await writeFile(answersPath, `${answersText}${screenSection([screenRow('ISS-01', 'A: 古い順')])}`);
  const unrecorded = await requirementApprovalStatus(root, stock.artifacts.requirementPath);
  assert.equal(unrecorded.canApprove, false);
  assert.deepEqual([...new Set(unrecorded.importErrors.map(error => error.code))], ['answer-import-unrecorded']);
  await assert.rejects(approve(root, stock), /取り込みの照合の失敗/);
  await writeFile(answersPath, answersText);

  const manifest = await approve(root, stock);
  const receipt = await readJson(receiptPath);
  assert.equal(receipt.requirementScopes.length, 1);
  assert.equal(receipt.requirementScopes[0].unit, 'docs/product/requirements/10-在庫.md');
  assert.deepEqual(Object.keys(receipt.requirementScopes[0].rows), ['ISS-01']);
  assert.deepEqual(manifest.approval.requirementScopes, receipt.requirementScopes);
  assert.deepEqual(validateSchema(await readJson(join(repository, 'harness/schemas/approval.schema.json')), receipt), []);
  // 受領証の今の欄（ファイル全体の sha256）は、まとまりの文書を固定したまま。共有の正本のファイル全体は入れない。
  assert.ok(Object.hasOwn(receipt.artifactHashes, 'docs/product/requirements/10-在庫.md'));
  assert.ok(!Object.keys(receipt.artifactHashes).some(path => /\/(?:0\d|[23]\d)-/.test(path)));
  assert.equal((await approvalScopeStatus(root, stock.sessionId)).state, 'current');
});

test('雛形から作った組: 業務の決まりに結ぶ例は重いと判定されて承認を止め、出どころを「未確定」のまま残した業務の決まりも止める', async t => {
  const { root, stock } = await twoUnits(t, { fill: false });
  const unitPath = join(root, stock.artifacts.requirementPath);
  const examplesPath = join(root, 'docs/product/requirements/24-確かめる例.md');
  const unitText = await readFile(unitPath, 'utf8');
  // 新しく作る組の要求は 1 件 1 文書（要求/REQ-NN-<題>.md）。まとまり「在庫」に結ぶ要求の文書の ID を使う。
  const reqId = (await requirementDocumentOf(root, '在庫'))?.id;
  assert.ok(reqId, '材料の前提: まとまりに結ぶ要求の文書がある');
  // 雛形の業務の決まりの空の行に ID と要求を書き、出どころは雛形の「未確定」のまま残す（ほかの雛形の行は埋める）。
  const templateRule = /^\| 未確定 \| 未確定 \| 未確定 \| 未確定 \| 未確定 \| 未確定 \|$/m;
  assert.ok(templateRule.test(unitText), '材料の前提: 雛形の業務の決まりの空の行');
  await writeFile(unitPath, unitText.replace(templateRule, `| 在庫が足りなければ受け付けない | BR-01 | ${reqId} | 未確定 | 合意待ち | — |`));
  await fillRequirementTemplate(root);
  const leftover = await requirementApprovalStatus(root, stock.artifacts.requirementPath);
  assert.deepEqual([ids(leftover.unmarkedHeavy), leftover.canApprove], [['BR-01'], false], '出どころの初期値「未確定」は AI が足した側');
  await writeFile(unitPath, (await readFile(unitPath, 'utf8')).replace('| BR-01 | ' + reqId + ' | 未確定 |', '| BR-01 | ' + reqId + ' | 依頼 |'));
  assert.equal((await requirementApprovalStatus(root, stock.artifacts.requirementPath)).canApprove, true, '材料の前提: 例を書く前は承認できる');
  // 雛形の例の表（列は道具が読む名前。雛形の空の行は埋める時に消した）に、業務の決まりに結ぶ例を書く。
  const examplesText = await readFile(examplesPath, 'utf8');
  const templateExample = /^(\| 場面（数字の入った例） \| 例ID \|.*\|\n\|[-|]+\|)$/m;
  assert.ok(templateExample.test(examplesText), '材料の前提: 雛形の例の表');
  await writeFile(examplesPath, examplesText.replace(templateExample, '$1\n| 在庫 3 に数量 2 が 2 件続けて来た | EX-01 | 受注担当 | 場合分け | A: 2 件目を断る。B: 入荷待ちにする。（おすすめ A） | まだ聞いていない | 未確定 | BR-01 | — |'));
  const model = parseRequirementSet(await readRequirementSources(join(root, 'docs/product/requirements')));
  assert.deepEqual(model.examples.map(example => [example.id, example.rules, example.columns['出どころ']]), [['EX-01', ['BR-01'], '未確定']], '雛形の列から例・決まり・出どころを読む');
  assert.deepEqual(rowWeight(model, 'EX-01'), { heavy: true, reasons: ['business-rule'] });
  const status = await requirementApprovalStatus(root, stock.artifacts.requirementPath);
  assert.deepEqual([ids(status.unmarkedHeavy), status.canApprove], [['EX-01'], false]);
  await assert.rejects(approve(root, stock), /印の無い重い前提 1 件（EX-01）/);
});

test('雛形のまま（AC-07）: intake create --tier 2 の直後は承認できず、雛形の行と覆っていない非機能の観点を数え、承認の 1 枚も「承認できます」と書かず、intake approve は断る', async t => {
  const root = await project(t);
  const m = await create(root, '在庫');
  await answerAll(root, m);
  const status = await requirementApprovalStatus(root, m.artifacts.requirementPath);
  assert.equal(status.canApprove, false);
  assert.ok(status.templateRows.length > 0, '雛形の行の残りを数える');
  // 展開が重い 6 観点の行に番号と未決の ID を置くので、覆っていない観点は軽い 6 つになった（重い 6 つは、道具が立てた承認を止める未決が今までどおり止める）。
  assert.deepEqual(status.uncoveredAspects.map(row => row.id), NON_FUNCTIONAL_ASPECTS.filter(aspect => !HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect)), '値の無い軽い 6 観点を数える');
  assert.ok(status.stopping.length >= HEAVY_NON_FUNCTIONAL_ASPECTS.length, `重い 6 観点の未決は承認を止める物に残る（${status.stopping.length} 件）`);
  assert.ok(status.reasons.some(reason => /雛形の「未確定」のままの行・節 \d+ 件/.test(reason)));
  assert.ok(status.reasons.some(reason => reason.startsWith('覆っていない非機能の観点 6 件')));
  const views = join(root, 'docs/product/requirements/表示');
  const sheet = await readFile(join(views, '承認の1枚-在庫.md'), 'utf8');
  assert.ok(!sheet.includes('承認できます。') && sheet.includes('まだ承認できません。'));
  assert.match(sheet, /覆っていない非機能の観点: 6 件/);
  await assert.rejects(readFile(join(views, '回答-未確定.html')), { code: 'ENOENT' }, '答える人「未確定」の回答の画面は作らない');
  // 覆っていない観点は軽い 6 つ。重い 6 つは、承認を止める未決と印の無い重い前提として同じ断りの文に出る（止めは残る）。
  await assert.rejects(approve(root, m), /承認を止める未決 \d+ 件（[^）]*）。印の無い重い前提 6 件（NF-07、NF-08、NF-09、NF-10、NF-11、NF-12）。[^\n]*覆っていない非機能の観点 6 件/);
  // 雛形を埋めると、この止めは外れる（ほかの止めは無い組）。
  await fillRequirementTemplate(root);
  const filled = await requirementApprovalStatus(root, m.artifacts.requirementPath);
  assert.deepEqual([filled.templateRows, filled.uncoveredAspects, filled.canApprove], [[], [], true]);
});

test('intake approve（形 2）: tier の無い依頼は要件の承認の止めを通らず、受領証に requirementScopes を書かない', async t => {
  const root = await project(t);
  const m = await createIntake(root, { title: '在庫API', summary: '合成受付。実資源へのアクセスはしない。', workload: ['api'] });
  await answerAll(root, m);
  await approve(root, m);
  const receipt = await readJson(join(root, 'work/approvals', m.sessionId, 'product-intent.json'));
  assert.equal(Object.hasOwn(receipt, 'requirementScopes'), false);
  assert.equal((await approvalScopeStatus(root, m.sessionId)).state, 'none');
});

const fail = [process.execPath, '-e', 'process.exit(1)'];
const verdict = (root, sub, ...rest) => runVerdictCommand(root, sub, rest);
async function readyVerdict(root, session, extraFiles = []) {
  assert.equal((await verdict(root, 'init', '--session', session)).exitCode, 0);
  const items = (await readJson(join(root, 'work/verdict', `${session}.json`))).items;
  for (const [index, { ac }] of items.entries()) {
    const files = index === 0 ? extraFiles.flatMap(file => ['--file', file]) : [];
    await verdict(root, 'check', 'add', '--session', session, '--ac', ac, '--kind', 'bundle-validate', ...files, '--', ...fail);
  }
  const baseline = await verdict(root, 'run', '--session', session, '--expect-fail');
  assert.equal(baseline.exitCode, 0, baseline.text);
}

test('要確認: ほかのまとまりの行だけを直しても current、承認した取り出しの行を直すと needs-review で verdict init・承認・status が止まる', async t => {
  const { root, stock } = await twoUnits(t);
  await approve(root, stock);
  const session = stock.sessionId;
  await readyVerdict(root, session);
  const path = join(root, ISSUES);
  const text = await readFile(path, 'utf8');
  await writeFile(path, text.replace('締めが遅れる', '締めが一日遅れる'));
  assert.equal((await approvalScopeStatus(root, session)).state, 'current', 'ほかのまとまり（出荷）の行');
  const fresh = (await verdict(root, 'status', '--session', session)).report;
  assert.equal(fresh.stale, false);
  assert.equal(Object.hasOwn(fresh, 'requirementScope'), false);

  await writeFile(path, (await readFile(path, 'utf8')).replace('探しにくい', '探すのに時間がかかる'));
  const review = await approvalScopeStatus(root, session);
  assert.equal(review.state, 'needs-review');
  assert.deepEqual(review.changed, ['ISS-01']);
  const stale = (await verdict(root, 'status', '--session', session)).report;
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.requirementScope.changed, ['ISS-01']);
  assert.match(stale.reason, /承認した要件の範囲が変わっています: ISS-01/);
  await assert.rejects(approveViaBoard(root,{ session, gate: 'verdict-contract', actor: 'owner', evidence: 'work/evidence/human.md' }), /承認した要件の範囲が変わっています: ISS-01/);
  await assert.rejects(verdict(root, 'init', '--session', session, '--reset'), /承認した要件の範囲が変わっています: ISS-01/);
  await assert.rejects(readFile(join(root, 'work/approvals', session, 'verdict-contract.json')), { code: 'ENOENT' });
  // 変わった ID を変更の記録に書かずに承認を取り直すと断る（要件 AC-14: 変更の記録に触れた ID が残る）。受領証は書き換えない。
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  const receiptBefore = await readFile(receiptPath, 'utf8');
  await assert.rejects(approve(root, stock), /変更の記録に触れた ID を書いてから承認を取り直してください: ISS-01[\s\S]*次の手: docs\/product\/requirements\/変更\/ の記録の「触れる ID」/);
  assert.equal(await readFile(receiptPath, 'utf8'), receiptBefore);
  // 変更の記録に書いてから要件の承認を取り直すと current に戻る。
  await writeChange(root, '0001-並びの困りごと', 'ISS-01');
  await approve(root, stock);
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
  assert.equal((await verdict(root, 'status', '--session', session)).report.stale, false);
});

test('変更の記録の照合（承認の時点の記録の固定）: 一度記録に書いた ID をもう一度直すと、承認の後に新しい記録を足すまで unrecorded に出る。固定の無い前の受領証は全部の記録と比べる', async t => {
  const { root, stock } = await twoUnits(t);
  const session = stock.sessionId;
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  const path = join(root, ISSUES);
  await approve(root, stock);
  assert.deepEqual((await readJson(receiptPath)).requirementScopes[0].changeRecords, [], '承認の時点の変更の記録の並び（まだ無い）');
  // 1 回目の変更: ISS-01 を直し、変更の記録 0001 に書いて承認を取り直す。
  await writeFile(path, (await readFile(path, 'utf8')).replace('探しにくい', '探すのに時間がかかる'));
  await writeChange(root, '0001-並びの困りごと', 'ISS-01');
  assert.deepEqual((await approvalScopeStatus(root, session)).unrecorded, [], '承認の後に足した記録 0001 に ISS-01 がある');
  await approve(root, stock);
  const receipt = await readJson(receiptPath);
  assert.deepEqual(receipt.requirementScopes[0].changeRecords, ['変更/0001-並びの困りごと.md']);
  assert.deepEqual(validateSchema(await readJson(join(repository, 'harness/schemas/approval.schema.json')), receipt), []);
  // 2 回目の変更: ISS-01 をもう一度直す。記録 0001 は承認の時点に固定済みなので、記録済みと見ない。
  await writeFile(path, (await readFile(path, 'utf8')).replace('探すのに時間がかかる', '探すのに毎回時間がかかる'));
  const again = await approvalScopeStatus(root, session);
  assert.deepEqual([again.state, again.changed, again.unrecorded], ['needs-review', ['ISS-01'], ['ISS-01']]);
  const receiptBefore = await readFile(receiptPath, 'utf8');
  await assert.rejects(approve(root, stock), /変更の記録に触れた ID を書いてから承認を取り直してください: ISS-01/);
  assert.equal(await readFile(receiptPath, 'utf8'), receiptBefore);
  // 前の記録 0001 の表に書き足しても数えない（承認の後に足した記録だけを数える）。新しい記録 0002 を足すと外れる。
  await writeChange(root, '0001-並びの困りごと', 'ISS-01');
  assert.deepEqual((await approvalScopeStatus(root, session)).unrecorded, ['ISS-01']);
  await writeChange(root, '0002-並びの困りごとの言い直し', 'ISS-01');
  assert.deepEqual((await approvalScopeStatus(root, session)).unrecorded, []);
  await approve(root, stock);
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
  // 固定（changeRecords）の無い前の受領証は、今までどおり全部の記録と比べる（0001・0002 に ISS-01 があるので記録済み）。
  const legacy = await readJson(receiptPath);
  delete legacy.requirementScopes[0].changeRecords;
  await writeFile(receiptPath, JSON.stringify(legacy));
  await writeFile(path, (await readFile(path, 'utf8')).replace('探すのに毎回時間がかかる', '探せない'));
  assert.deepEqual([(await approvalScopeStatus(root, session)).state, (await approvalScopeStatus(root, session)).unrecorded], ['needs-review', []]);
});

// 変更の記録（変更/NNNN-題.md）の「触れる ID」の表に ID を書く。
async function writeChange(root, name, id) {
  await mkdir(join(root, 'docs/product/requirements/変更'), { recursive: true });
  await writeFile(join(root, `docs/product/requirements/変更/${name}.md`),
    `${front('変更')}# 変更 ${name}\n\n## 触れる ID\n\n| 中身 | ID | 扱い |\n|---|---|---|\n| 文を直す | ${id} | 変える |\n`);
}

test('承認の取り直し（取り消しの後）: answer で受領証が revoked になっても requirementScopes は残り、変わった ID が変更の記録に無ければ承認を断り、書けば通る', async t => {
  const { root, stock } = await twoUnits(t);
  await approve(root, stock);
  const session = stock.sessionId;
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  const path = join(root, ISSUES);
  await writeFile(path, (await readFile(path, 'utf8')).replace('探しにくい', '探すのに時間がかかる'));
  // 答えを変えると受領証が取り消される（requirementScopes は残る）。
  const first = stock.questions[0];
  await answerAsHuman(root, { id: stock.id, question: first.id, answer: '合成の回答（答え直し）', actor: 'fixture' });
  const revoked = await readJson(receiptPath);
  assert.equal(revoked.decision, 'revoked');
  assert.equal(revoked.requirementScopes?.length, 1, '取り消しても requirementScopes を消さない');
  assert.equal((await approvalScopeStatus(root, session)).state, 'none', '取り消した受領証は工程の前の要確認には数えない（今のまま）');
  await assert.rejects(approve(root, stock), /変更の記録に触れた ID を書いてから承認を取り直してください: ISS-01/);
  assert.equal((await readJson(receiptPath)).decision, 'revoked', '断った時は受領証を書かない');
  await writeChange(root, '0001-並びの困りごと', 'ISS-01');
  await approve(root, stock);
  assert.equal((await readJson(receiptPath)).decision, 'approved');
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
});

test('形 3 の判定: 依頼記録の tier を消す・変える、要件の文書を形 3 のまとまりでなくすると、承認を断って受領証を書かない', async t => {
  const { root, stock } = await twoUnits(t);
  const intakePath = join(root, 'docs/product/intake', stock.id, 'intake.json');
  const receiptPath = join(root, 'work/approvals', stock.sessionId, 'product-intent.json');
  const original = await readJson(intakePath);
  assert.equal(original.tier, 2, '材料の前提: 段 2 の依頼');
  // 承認を止める未決を置き、tier を消しても止めを抜けない（tier が無いと断る）。
  await writeIssues(root, { first: ISSUE_ROW.replace('| 止めない |', '| 止める（全部） |') });
  const { tier, ...withoutTier } = original;
  await writeFile(intakePath, JSON.stringify(withoutTier, null, 2));
  await assert.rejects(approve(root, stock), /形 3 のまとまりの文書ですが、依頼記録（intake\.json）に段（tier: 2 か 3）がありません/);
  await writeFile(intakePath, JSON.stringify({ ...original, tier: 5 }, null, 2));
  await assert.rejects(approve(root, stock), /段（tier: 5）は 2 か 3 だけです/);
  await writeFile(intakePath, JSON.stringify(original, null, 2));
  await writeIssues(root);
  // tier があるのに、要件の文書の front matter が形 3 のまとまりでない。
  const unitPath = join(root, stock.artifacts.requirementPath);
  const unitText = await readFile(unitPath, 'utf8');
  await writeFile(unitPath, unitText.replace(/^part: まとまり$/m, 'part: 全体'));
  await assert.rejects(approve(root, stock), /依頼記録の段は 2（形 3 の要件）ですが、要件の文書 docs\/product\/requirements\/10-在庫\.md が形 3 のまとまりの文書/);
  await writeFile(unitPath, unitText.replace(/^doc_format: 3$/m, 'doc_format: 2'));
  await assert.rejects(approve(root, stock), /形 3 のまとまりの文書[^。]*ではありません/);
  await assert.rejects(readFile(receiptPath), { code: 'ENOENT' });
  await writeFile(unitPath, unitText);
  await approve(root, stock);
  assert.equal((await readJson(receiptPath)).requirementScopes.length, 1);
});

test('承認の断りの次の手: 止める未決・承認の列が読めない未決・取り込みの照合の失敗の理由ごとに、次の手を出す', async t => {
  const { root, stock } = await twoUnits(t);
  await writeIssues(root, { first: ISSUE_ROW.replace('| 止めない |', '| 止める（全部） |') });
  await assert.rejects(approve(root, stock), /承認を止める未決 1 件（ISS-01）[\s\S]*次の手: 回答の画面を作り直して（requirements views --tier 2\|3 --write）答える人に渡し、答えの書き出しを requirements import で取り込んで/);
  await writeIssues(root, { first: ISSUE_ROW.replace('| 止めない |', '| 止める |') });
  const unreadable = await approve(root, stock).then(() => null, error => error.message);
  assert.match(unreadable, /次の手: AI が未決の「承認」の列を「止める（まとまり名）」「止める（全部）」「止めない」のどれかに直す/);
  assert.doesNotMatch(unreadable, /次の手: 回答の画面を作り直して/, '理由に合わない次の手は出さない');
  await writeIssues(root);
  const answersPath = join(root, 'docs/product/requirements/01-回答の記録.md');
  await writeFile(answersPath, `${await readFile(answersPath, 'utf8')}${screenSection([screenRow('ISS-01', 'A: 古い順')])}`);
  await assert.rejects(approve(root, stock), /次の手: 回答の記録の「画面からの取り込み」の節か取り込みの記録（取り込みの記録\.json）の書き換えを git で戻す/);
});

test('後から足した問い: 台帳の material を false・答える側を AI の調査の問いに書き換えても、重要な問いとして答えが無ければ承認しない', async t => {
  const { root, stock } = await twoUnits(t);
  const { question: added } = await addIntakeQuestion(root, { id: stock.id, question: '在庫が足りない時、誰に知らせますか。' });
  const intakePath = join(root, 'docs/product/intake', stock.id, 'intake.json');
  const manifest = await readJson(intakePath);
  const stored = manifest.questions.find(item => item.id === added.id);
  Object.assign(stored, { material: false, resolutionOwner: 'agent-investigation' });
  await writeFile(intakePath, JSON.stringify(manifest, null, 2));
  await assert.rejects(approve(root, stock), new RegExp(`material questions are open: ${added.id}`));
});

test('要確認: product-intent の受領証が在るのに読めない時は、verdict status・run が要確認で止まる（受領証が無い時は止めない）', async t => {
  const { root, stock } = await twoUnits(t);
  await approve(root, stock);
  const session = stock.sessionId;
  await readyVerdict(root, session);
  await writeFile(join(root, 'work/approvals', session, 'product-intent.json'), '{ 壊れた受領証');
  const status = (await verdict(root, 'status', '--session', session)).report;
  assert.equal(status.stale, true);
  assert.equal(status.requirementScope.state, 'needs-review');
  assert.match(status.reason, /要件の承認の受領証（work\/approvals\/[^）]+\/product-intent\.json）が読めない/);
  const run = await verdict(root, 'run', '--session', session);
  assert.equal(run.exitCode, 2);
  assert.equal(run.report.status, 'needs-review');
});

test('要確認: 変わった ID が変更の記録に無ければ断りの文に出し、記録に書けば外れる。verdict run も result を書かずに止まる', async t => {
  const { root, stock } = await twoUnits(t);
  await approve(root, stock);
  const session = stock.sessionId;
  await readyVerdict(root, session);
  const before = await readJson(join(root, 'work/verdict', `${session}.json`));
  const path = join(root, ISSUES);
  await writeFile(path, (await readFile(path, 'utf8')).replace('探しにくい', '探すのに時間がかかる'));
  const review = await approvalScopeStatus(root, session);
  assert.equal(review.state, 'needs-review');
  assert.deepEqual(review.changed, ['ISS-01']);
  assert.deepEqual(review.needsReview, [], '未決からは下流へ広げない');
  assert.deepEqual(review.unrecorded, ['ISS-01']);
  const status = (await verdict(root, 'status', '--session', session)).report;
  assert.deepEqual(status.requirementScope.unrecorded, ['ISS-01']);
  assert.match(status.reason, /変更の記録に触れた ID が書かれていません: ISS-01/);
  const run = await verdict(root, 'run', '--session', session);
  assert.equal(run.exitCode, 2);
  assert.equal(run.report.status, 'needs-review');
  assert.match(run.report.reason, /承認した要件の範囲が変わっています: ISS-01[\s\S]*result は書きません/);
  assert.deepEqual((await readJson(join(root, 'work/verdict', `${session}.json`))).items, before.items, 'result を書かない');

  // 変更の記録の「触れる ID」に書くと unrecorded から外れる（承認を取り直すまで要確認のまま）。
  await mkdir(join(root, 'docs/product/requirements/変更'), { recursive: true });
  await writeFile(join(root, 'docs/product/requirements/変更/0001-並びの困りごと.md'),
    `${front('変更')}# 変更 0001 — 並びの困りごと\n\n## 触れる ID\n\n| 中身 | ID | 扱い |\n|---|---|---|\n| 困ることの文を直す | ISS-01 | 変える |\n`);
  const recorded = await approvalScopeStatus(root, session);
  assert.equal(recorded.state, 'needs-review');
  assert.deepEqual(recorded.unrecorded, []);
  const stillStale = (await verdict(root, 'status', '--session', session)).report;
  assert.equal(stillStale.stale, true);
  assert.doesNotMatch(stillStale.reason, /変更の記録に触れた ID が書かれていません/);
  assert.equal((await verdict(root, 'run', '--session', session)).exitCode, 2);
});

test('intake approve（段 2）: 受領証の artifactHashes に、まとまりに結ぶ要求の文書を固定し、別のまとまりの要求の文書は入れない', async t => {
  const { root, stock } = await twoUnits(t);
  const own = await requirementDocumentOf(root, '在庫'), other = await requirementDocumentOf(root, '出荷');
  assert.ok(own && other, '材料の前提: まとまりごとに要求の文書がある');
  const relative = path => path.slice(root.length + 1).replaceAll('\\', '/');
  const manifest = await approve(root, stock);
  const receipt = await readJson(join(root, 'work/approvals', stock.sessionId, 'product-intent.json'));
  assert.equal(receipt.artifactHashes[relative(own.path)], createHash('sha256').update(await readFile(own.path)).digest('hex'));
  assert.ok(!Object.hasOwn(receipt.artifactHashes, relative(other.path)));
  assert.deepEqual(manifest.approval.artifactHashes, receipt.artifactHashes);
});

const FUNCTIONS = 'docs/product/requirements/21-機能と画面.md';
// 共有の正本の機能と画面に、在庫の要求（REQ-01）に結ぶ機能 FN-01 と、その画面 UI-01 を書く。
// 画面の行があるので、画面の移り変わりの表（入口の 1 行）も書く（画面があるのに移り変わりの行が 0 のまとまりは承認できない）。
// 画面の表は文書の最後に置いたままにする（addScreen が最後の表に画面の行を足す）。
// 承認の 1 枚に画面の移り変わりの絵が足されるので、表示も作り直す（古い承認の 1 枚のままでは intake approve が断る）。
const writeFunctions = async root => { await writeFile(join(root, FUNCTIONS),
  `${front('機能と画面')}# 機能と画面\n\n## 機能\n\n| 機能 | ID | 要求 | 出どころ | 状態 |\n|---|---|---|---|---|\n| 在庫の引き当て | FN-01 | REQ-01 | 依頼 | 合意 |\n\n## 画面の移り変わり\n\n| 操作 | 元の画面 | 行き先の画面 | 条件 | 未決 |\n|---|---|---|---|---|\n| アプリを開く | （はじめ） | UI-01 | — | — |\n\n## 画面\n\n| 画面 | ID | 機能 | 誰が使う | 状態 |\n|---|---|---|---|---|\n| 注文の入力 | UI-01 | FN-01 | 受注担当 | 合意 |\n`);
  await writeRequirementViews(join(root, 'docs/product/requirements'), { tier: 2 });
};
// まとまり（題）に結ぶ要求の文書（要求/REQ-NN-<題>.md の front matter の まとまり が題の物）の { path, id }。無ければ null。
async function requirementDocumentOf(root, unit) {
  const directory = join(root, 'docs/product/requirements/要求');
  for (const name of (await readdir(directory)).sort()) {
    const text = await readFile(join(directory, name), 'utf8');
    if (new RegExp(`^まとまり: ${unit}$`, 'm').test(text)) return { path: join(directory, name), id: /^id: (REQ-\d+)$/m.exec(text)?.[1] ?? null };
  }
  return null;
}
// まとまり「在庫」に結ぶ要求の文書 REQ-01 の、出どころの欄だけを直す（新しい組の要求の定義は要求の文書の front matter）。
async function editUnitRequirement(root) {
  const document = await requirementDocumentOf(root, '在庫');
  assert.equal(document?.id, 'REQ-01', '材料の前提: まとまり「在庫」の要求の文書が REQ-01');
  const text = await readFile(document.path, 'utf8');
  const next = text.replace(/^出どころ: 依頼$/m, '出どころ: 依頼（承認の後に直した）');
  assert.notEqual(next, text, '材料の前提: 要求の文書の出どころが「依頼」');
  await writeFile(document.path, next);
}
// まとまり「在庫」に結ぶ要求の文書の本文（説明の節）だけを直す（front matter と表と受入条件は変えない）。
async function editRequirementBody(root) {
  const document = await requirementDocumentOf(root, '在庫');
  const text = await readFile(document.path, 'utf8');
  const next = text.replace(/^## 説明\n\n/m, '## 説明\n\n承認の後に書き足した説明の文。');
  assert.notEqual(next, text, '材料の前提: 要求の文書に説明の節がある');
  await writeFile(document.path, next);
}

test('要確認（まとまりの文書）: 承認の後にまとまりの文書の要求を直すと、変わった ID・下流の受入条件と共有の正本の機能・画面・変更の記録の照合が出る', async t => {
  const { root, stock } = await twoUnits(t);
  await writeFunctions(root);
  await approve(root, stock);
  const session = stock.sessionId;
  const receipt = await readJson(join(root, 'work/approvals', session, 'product-intent.json'));
  const unitRows = receipt.requirementScopes[0].unitRows;
  for (const id of ['REQ-01', 'AC-01']) assert.ok(Object.hasOwn(unitRows, id), `${id}: ${Object.keys(unitRows).join(',')}`);
  assert.deepEqual(validateSchema(await readJson(join(repository, 'harness/schemas/approval.schema.json')), receipt), []);
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
  await readyVerdict(root, session);

  await editUnitRequirement(root);
  const review = await approvalScopeStatus(root, session);
  assert.equal(review.state, 'needs-review');
  assert.deepEqual(review.changed, ['REQ-01']);
  assert.deepEqual(review.unitDocument, { changed: ['REQ-01'], added: [], removed: [] });
  for (const id of ['AC-01', 'FN-01', 'UI-01']) assert.ok(review.needsReview.includes(id), `${id}: ${review.needsReview.join(',')}`);
  assert.ok(!review.needsReview.includes('REQ-01'), '変わった ID 自身は下流に入れない');
  assert.deepEqual(review.unrecorded, ['REQ-01']);
  const status = (await verdict(root, 'status', '--session', session)).report;
  assert.equal(status.stale, true);
  assert.deepEqual(status.requirementScope.changed, ['REQ-01']);
  assert.deepEqual(status.requirementScope.unitDocument.changed, ['REQ-01']);
  assert.match(status.reason, /承認した要件の範囲が変わっています: REQ-01（そのうちまとまりの文書の行: REQ-01）。 下流の要確認: [^。]*AC-01/);
  assert.match(status.reason, /変更の記録に触れた ID が書かれていません: REQ-01/);

  // 変更の記録の「触れる ID」に書くと unrecorded から外れる（承認を取り直すまで要確認のまま）。
  await mkdir(join(root, 'docs/product/requirements/変更'), { recursive: true });
  await writeFile(join(root, 'docs/product/requirements/変更/0001-引き当ての出どころ.md'),
    `${front('変更')}# 変更 0001 — 引き当ての出どころ\n\n## 触れる ID\n\n| 中身 | ID | 扱い |\n|---|---|---|\n| 出どころを直す | REQ-01 | 変える |\n`);
  const recorded = await approvalScopeStatus(root, session);
  assert.equal(recorded.state, 'needs-review');
  assert.deepEqual(recorded.unrecorded, []);
  assert.doesNotMatch((await verdict(root, 'status', '--session', session)).report.reason, /変更の記録に触れた ID が書かれていません/);
  // 要件の承認を取り直すと current に戻る。
  await approve(root, stock);
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
  // 要求の文書の本文（説明の節）だけを直しても、その要求の ID が変わった行になる（本文の全体を指紋に入れる）。
  await editRequirementBody(root);
  const body = await approvalScopeStatus(root, session);
  assert.equal(body.state, 'needs-review');
  assert.deepEqual(body.unitDocument.changed, ['REQ-01']);
});

test('要確認（unitRows の無い前の受領証）: 例外にならず、まとまりの文書の行は比べずに共有の正本の行だけで比べる', async t => {
  const { root, stock } = await twoUnits(t);
  await approve(root, stock);
  const session = stock.sessionId;
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  const receipt = await readJson(receiptPath);
  const { unitRows, ...older } = receipt.requirementScopes[0];
  assert.ok(unitRows, '材料の前提: 今の受領証には unitRows がある');
  const oldReceipt = { ...receipt, requirementScopes: [older] };
  assert.deepEqual(validateSchema(await readJson(join(repository, 'harness/schemas/approval.schema.json')), oldReceipt), [], 'unitRows は必須でない');
  await writeFile(receiptPath, JSON.stringify(oldReceipt, null, 2));
  await editUnitRequirement(root);
  const unitOnly = await approvalScopeStatus(root, session);
  assert.equal(unitOnly.state, 'current', 'まとまりの文書の行は比べない（ファイル全体の sha256 は受領証の artifactHashes が見る）');
  assert.deepEqual([unitOnly.changed, unitOnly.unitDocument.changed], [[], []]);
  const path = join(root, ISSUES);
  await writeFile(path, (await readFile(path, 'utf8')).replace('探しにくい', '探すのに時間がかかる'));
  const shared = await approvalScopeStatus(root, session);
  assert.equal(shared.state, 'needs-review');
  assert.deepEqual(shared.changed, ['ISS-01']);
  assert.deepEqual(shared.unitDocument, { changed: [], added: [], removed: [] });
  assert.deepEqual(shared.unrecorded, ['ISS-01']);
});

// ---- 問いを後から足す・未定の答えの知らせ ----

test('問いを後から足す: 固定の問いと重ならない番号で台帳と要件の質問台帳に今と同じ形で残り、承認を取り消して答え待ちに戻り、今の answer で答えられる', async t => {
  const { root, stock } = await twoUnits(t);
  await approve(root, stock);
  const receiptPath = join(root, 'work/approvals', stock.sessionId, 'product-intent.json');
  assert.equal((await readJson(receiptPath)).decision, 'approved');
  const { question: added } = await addIntakeQuestion(root, { id: stock.id, question: '在庫が足りない時、誰に知らせますか。' });
  assert.match(added.id, /^Q-\d+$/);
  assert.ok(Number(added.id.slice(2)) > 500, `固定の問いと重ならない番号（${added.id}）`);
  const manifest = await readJson(join(root, 'docs/product/intake', stock.id, 'intake.json'));
  const stored = manifest.questions.find(item => item.id === added.id);
  for (const key of ['id', 'question', 'material', 'category', 'resolutionOwner', 'status', 'answer']) assert.ok(Object.hasOwn(stored, key), key);
  assert.deepEqual({ material: stored.material, category: stored.category, owner: stored.resolutionOwner, status: stored.status, answer: stored.answer },
    { material: true, category: 'follow-up', owner: 'human-decision', status: 'open', answer: null }, '既定は人の判断の問い（弱い側を既定にしない）');
  assert.equal(manifest.status, 'needs-answers');
  assert.equal(Object.hasOwn(manifest, 'approval'), false);
  assert.equal((await readJson(receiptPath)).decision, 'revoked');
  // 要件の文書の質問台帳（### Q-NN category）にも、作成時の問いと同じ形で入り、受入条件の解析器が読める。
  const requirementText = await readFile(join(root, stock.artifacts.requirementPath), 'utf8');
  assert.match(requirementText, new RegExp(`### ${added.id} follow-up\\n\\n質問: 在庫が足りない時、誰に知らせますか。\\n\\n回答: 未回答`));
  await assert.doesNotReject(readRequirementAcceptance(root, stock.artifacts.requirementPath, { text: requirementText }));
  // 答えるまで承認しない。今の answer（--via chat --quote）で、足した問いの ID と文のまま答えられる。
  await assert.rejects(approve(root, stock), new RegExp(added.id));
  await answerAsHuman(root, { id: stock.id, question: added.id, answer: '倉庫の担当に知らせる', actor: 'fixture' });
  const answered = (await readJson(join(root, 'docs/product/intake', stock.id, 'intake.json'))).questions.find(item => item.id === added.id);
  assert.deepEqual([answered.status, answered.answeredVia, answered.answer], ['answered', 'chat', '倉庫の担当に知らせる']);
  await approve(root, stock);
  assert.equal((await readJson(receiptPath)).decision, 'approved');
  // 2 つ目は重ならない次の番号。AI の調査の問いも足せる。未決（ISS）と結べる。
  const { question: second } = await addIntakeQuestion(root, { id: stock.id, question: '在庫の数え方の資料はどこにありますか。', owner: 'agent', issue: 'ISS-01' });
  assert.ok(Number(second.id.slice(2)) > Number(added.id.slice(2)));
  assert.deepEqual([second.resolutionOwner, second.issue], ['agent-investigation', 'ISS-01']);
});

test('問いを後から足す: 答える側・分類・未決の形を確かめ、無い未決と審判の承認の後は断る', async t => {
  const { root, stock } = await twoUnits(t);
  const ledger = async () => (await readJson(join(root, 'docs/product/intake', stock.id, 'intake.json'))).questions.length;
  const count = await ledger();
  await assert.rejects(addIntakeQuestion(root, { id: stock.id, question: '問い', owner: 'someone' }), /human か agent/);
  await assert.rejects(addIntakeQuestion(root, { id: stock.id, question: '問い', category: 'Follow Up' }), /英小文字/);
  await assert.rejects(addIntakeQuestion(root, { id: stock.id, question: '' }), /問いの文/);
  await assert.rejects(addIntakeQuestion(root, { id: stock.id, question: '問い', issue: 'ISS-99' }), /ISS-99 が、正本の未決の一覧/);
  assert.equal(await ledger(), count, '断った時は台帳を変えない');
  await approve(root, stock);
  await readyVerdict(root, stock.sessionId);
  await approveViaBoard(root,{ session: stock.sessionId, gate: 'verdict-contract', actor: 'owner', evidence: 'work/evidence/human.md' });
  await assert.rejects(addIntakeQuestion(root, { id: stock.id, question: '問い' }), /審判（verdict-contract）が承認済み/);
  assert.equal(await ledger(), count);
});

// ---- CLI（子のプロセス） ----

// 一時の案件に道具（tools・package.json）を写し、tools/harness.mjs を子のプロセスで呼ぶ。
async function withCli(root) {
  for (const path of ['tools', 'package.json']) await cp(join(repository, path), join(root, path), { recursive: true });
  return (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env: { ...process.env, HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '' },
  });
}

test('CLI: intake question add は問いを足して足した問いの ID を stdout に出し、知らない引数と add 以外は断る', async t => {
  const { root, stock } = await twoUnits(t);
  const run = await withCli(root);
  const ledger = async () => (await readJson(join(root, 'docs/product/intake', stock.id, 'intake.json'))).questions;
  const count = (await ledger()).length;
  const added = run('intake', 'question', 'add', '--id', stock.id, '--question', '在庫が足りない時、誰に知らせますか。', '--owner', 'agent', '--issue', 'ISS-01', '--category', 'stock-alert');
  assert.equal(added.status, 0, added.stderr);
  const output = JSON.parse(added.stdout);
  assert.match(output.added, /^Q-\d+$/);
  const stored = (await ledger()).find(item => item.id === output.added);
  assert.deepEqual([stored.question, stored.resolutionOwner, stored.issue, stored.category], ['在庫が足りない時、誰に知らせますか。', 'agent-investigation', 'ISS-01', 'stock-alert']);
  assert.equal((await ledger()).length, count + 1);
  const unknown = run('intake', 'question', 'add', '--id', stock.id, '--question', '問い', '--answer', '勝手な答え');
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /知らない引数: --answer/);
  const noAdd = run('intake', 'question', '--id', stock.id, '--question', '問い');
  assert.notEqual(noAdd.status, 0);
  assert.match(noAdd.stderr, /intake question は add だけ/);
  const wrongOwner = run('intake', 'question', 'add', '--id', stock.id, '--question', '問い', '--owner', 'someone');
  assert.notEqual(wrongOwner.status, 0);
  assert.equal((await ledger()).length, count + 1, '断った時は台帳を変えない');
});

test('CLI: requirements check は、承認の後に承認した取り出しが変わると approval-scope-changed で失敗してまとまり・変わった ID・下流・変更の記録に無い ID を出し、変わらなければ出さない', async t => {
  const { root, stock } = await twoUnits(t);
  await writeFunctions(root);
  await approve(root, stock);
  const run = await withCli(root);
  const dir = join(root, 'docs/product/requirements');
  await writeRequirementViews(dir, { tier: 2 });
  const scopeErrors = result => JSON.parse(result.stdout).errors.filter(entry => entry.code === 'approval-scope-changed');
  const fresh = run('requirements', 'check', '--tier', '2');
  assert.deepEqual(scopeErrors(fresh), [], fresh.stderr);
  // ほかのまとまり（出荷）の行だけを直しても要確認にしない。
  const path = join(root, ISSUES);
  await writeFile(path, (await readFile(path, 'utf8')).replace('締めが遅れる', '締めが一日遅れる'));
  await writeRequirementViews(dir, { tier: 2 });
  assert.deepEqual(scopeErrors(run('requirements', 'check', '--tier', '2')), []);
  // 承認したまとまりの文書の要求を直すと失敗にする。
  await editUnitRequirement(root);
  await writeRequirementViews(dir, { tier: 2 });
  const changed = run('requirements', 'check', '--tier', '2');
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /approval-scope-changed/);
  const [entry, ...rest] = scopeErrors(changed);
  assert.deepEqual(rest, []);
  assert.equal(entry.session, stock.sessionId);
  assert.equal(entry.unit, 'docs/product/requirements/10-在庫.md');
  assert.equal(entry.document, '10-在庫.md');
  assert.deepEqual(entry.changed, ['REQ-01']);
  for (const id of ['AC-01', 'FN-01', 'UI-01']) assert.ok(entry.needsReview.includes(id), `${id}: ${entry.needsReview.join(',')}`);
  assert.deepEqual(entry.unrecorded, ['REQ-01']);
  assert.match(entry.detail, /要確認。?[\s\S]*変わった ID: REQ-01[\s\S]*下流の要確認: [^。]*AC-01[\s\S]*変更の記録に触れた ID が書かれていない: REQ-01/);
  // 表示/ と 点検の結果.md には入れない（表示は work/approvals に左右されない）。
  assert.ok(!(await readFile(join(dir, '表示/点検の結果.md'), 'utf8')).includes('approval-scope-changed'));
  assert.equal(JSON.parse(changed.stdout).errors.filter(item => item.code === 'views-differ').length, 0, '表示は作り直したまま');
  // 変わった ID を変更の記録に書かずに承認を取り直すと断り、書いてから取り直すと要確認は消える。
  await assert.rejects(approve(root, stock), /変更の記録に触れた ID を書いてから承認を取り直してください: REQ-01/);
  await writeChange(root, '0001-引き当ての出どころ', 'REQ-01');
  await writeRequirementViews(dir, { tier: 2 });
  await approve(root, stock);
  assert.deepEqual(scopeErrors(run('requirements', 'check', '--tier', '2')), []);
});

test('問いを後から足す（形 2）: 未決と結ぶ問いは断り、結ばない問いは足せる', async t => {
  const root = await project(t);
  const m = await createIntake(root, { title: '在庫API', summary: '合成受付。実資源へのアクセスはしない。', workload: ['api'] });
  await assert.rejects(addIntakeQuestion(root, { id: m.id, question: '問い', issue: 'ISS-01' }), /形 3/);
  const { question } = await addIntakeQuestion(root, { id: m.id, question: '締めの時刻は何時ですか。' });
  assert.ok(Number(question.id.slice(2)) > 500);
  assert.match(await readFile(join(root, m.artifacts.requirementPath), 'utf8'), new RegExp(`### ${question.id} follow-up`));
});

test('未定の答えの知らせ: intake approve の前に「未定」「分からない」「未確認」の問いの数と ID を stderr に出し、止めない。stdout は受領証のパスだけ', async t => {
  assert.deepEqual(undecidedAnswers([
    { id: 'Q-01', status: 'answered', answer: ' 未定。' }, { id: 'Q-02', status: 'answered', answer: '分からない' }, { id: 'Q-03', status: 'answered', answer: '未確認．' },
    { id: 'Q-04', status: 'answered', answer: '未定の部分は後で決める' }, { id: 'Q-05', status: 'open', answer: null },
  ]), ['Q-01', 'Q-02', 'Q-03']);
  const root = await project(t);
  const m = await createIntake(root, { title: '在庫API', summary: '合成受付。実資源へのアクセスはしない。', workload: ['api'] });
  for (const q of m.questions) await answerAsHuman(root, { id: m.id, question: q.id, answer: q.id === 'Q-02' ? '未定' : `合成の回答（${q.id}）`, actor: 'fixture' });
  const errors = [];
  t.mock.method(process.stderr, 'write', chunk => { errors.push(String(chunk)); return true; });
  const logs = [];
  console.log.mock.mockImplementation((...args) => { logs.push(args.join(' ')); });
  await approve(root, m);
  t.mock.restoreAll();
  assert.equal(errors.length, 1, errors.join(''));
  assert.match(errors[0], /「未定」「分からない」「未確認」の問いが 1 件あります（Q-02）/);
  assert.deepEqual(logs, [`work/approvals/${m.sessionId}/product-intent.json`]);
});

test('凍結: 審判の承認の後でも、形 3 の共有の正本と 表示/ は hook で止めず、まとまりの文書と結んだ要求の文書は止める', async t => {
  const { root, stock } = await twoUnits(t);
  await approve(root, stock);
  const session = stock.sessionId;
  const shared = 'docs/product/requirements/02-全体に関わること.md';
  const view = 'docs/product/requirements/表示/要求一覧.md';
  await mkdir(join(root, dirname(view)), { recursive: true });
  await writeFile(join(root, view), '# 要求一覧\n');
  await readyVerdict(root, session, [shared, view]);
  await approveViaBoard(root,{ session, gate: 'verdict-contract', actor: 'owner', evidence: 'work/evidence/human.md' });
  const { paths, unreadable } = await frozenVerdictArtifacts(root);
  assert.deepEqual(unreadable, []);
  assert.ok(paths.includes('docs/product/requirements/10-在庫.md'), 'まとまりの文書は凍結のまま');
  assert.ok(!paths.includes(shared) && !paths.includes(view), JSON.stringify(paths));
  for (const target of [shared, view]) {
    assert.equal(await productEditDenial(root, 'edit', [join(root, target)]), null, target);
    const gate = await commandGate(root, `echo x > ${target}`, ['bash'], false);
    assert.notEqual(gate.action, 'deny', `${target}: ${gate.reason}`);
  }
  assert.match(String(await productEditDenial(root, 'edit', [join(root, 'docs/product/requirements/10-在庫.md')])), /承認済みの審判/);
  const unitGate = await commandGate(root, 'echo x > docs/product/requirements/10-在庫.md', ['bash'], false);
  assert.notEqual(unitGate.action, 'none', '書き込みの関門がまとまりの文書を凍結として扱う');
  // まとまりに結ぶ要求の文書（要求/REQ-NN-<題>.md）も凍結の組に入り、まとまりの文書と同じく hook で止める。
  const requirementDocument = (await requirementDocumentOf(root, '在庫'))?.path;
  assert.ok(requirementDocument, '材料の前提: まとまり「在庫」に結ぶ要求の文書がある');
  const requirementRelative = requirementDocument.slice(root.length + 1).split(sep).join('/');
  assert.match(requirementRelative, /^docs\/product\/requirements\/要求\/REQ-\d+-[^/]+\.md$/);
  assert.ok(paths.includes(requirementRelative), `要求の文書は凍結の組に入る: ${JSON.stringify(paths)}`);
  assert.match(String(await productEditDenial(root, 'edit', [requirementDocument])), /承認済みの審判/);
  const requirementGate = await commandGate(root, `echo x > ${requirementRelative}`, ['bash'], false);
  assert.notEqual(requirementGate.action, 'none', '書き込みの関門が要求の文書を凍結として扱う');
});

test('通し: 要求の文書の組で intake approve → verdict init・check add --ac → task の done_when → 作るものの決定の頁が、要求の文書の受入条件を読んで通る', async t => {
  const { root, stock } = await twoUnits(t);
  const unitPath = stock.artifacts.requirementPath;
  const document = await requirementDocumentOf(root, '在庫');
  const documentPath = document.path.slice(root.length + 1).split(sep).join('/');
  // 材料の前提: 受入条件はまとまりの文書に無く、要求の文書にだけある。
  const unitAtStart = await readFile(join(root, unitPath), 'utf8');
  assert.throws(() => acceptanceIds(unitAtStart), /No acceptance criteria/, 'まとまりの文書だけでは受入条件が読めない');
  const { definitions } = await readRequirementAcceptance(root, unitPath);
  const ac = definitions.find(entry => entry.document === documentPath);
  assert.ok(ac, `要求の文書の受入条件を読む: ${JSON.stringify(definitions)}`);
  assert.equal(ac.id, 'AC-01');
  // 1. intake approve。
  await approve(root, stock);
  const session = stock.sessionId;
  // 形 3 の新しい依頼: 作るものの決定の固定に設計書（依頼ごとの機能設計・全体設計）を入れない。要件と要求の文書だけ。
  const intentReceipt = await readJson(join(root, 'work/approvals', session, 'product-intent.json'));
  assert.deepEqual(Object.keys(intentReceipt.artifactHashes).filter(path => !path.startsWith('docs/product/requirements/')), [], JSON.stringify(intentReceipt.artifactHashes));
  // 2. verdict init は要求の文書の AC-01 を項目にし、要求の文書を凍結の組（requirementDocuments）に入れる。check add --ac AC-01 が通る。
  assert.equal((await verdict(root, 'init', '--session', session)).exitCode, 0);
  const contract = await readJson(join(root, 'work/verdict', `${session}.json`));
  assert.ok(contract.items.some(item => item.ac === 'AC-01'), JSON.stringify(contract.items.map(item => item.ac)));
  assert.ok(contract.requirementDocuments.includes(documentPath), JSON.stringify(contract.requirementDocuments));
  assert.equal((await verdict(root, 'check', 'add', '--session', session, '--ac', 'AC-01', '--kind', 'bundle-validate', '--', ...fail)).exitCode, 0);
  await assert.rejects(verdict(root, 'check', 'add', '--session', session, '--ac', 'AC-99', '--kind', 'bundle-validate', '--', ...fail), /AC-99/, '要求の文書に無い受入 ID は断る');
  // 3. task の done_when の AC-01 は要求の文書の受入条件として通り、無い ID は断る。
  // 形 3 の新しい依頼の作業記録は設計の文書の組（designs:）を持ち、組が空のうちは task を作らずに design new --session を案内する。
  await assert.rejects(createTask(root, { id: 'STOCK-01', title: '在庫の引き当て', session, done_when: 'AC-01 を満たす' }), /designs:）が空[\s\S]*design new --id FN-NN[\s\S]*--session/);
  const functionDesign = 'docs/product/functions/FN-01-在庫の引き当て.md';
  await mkdir(join(root, 'docs/product/functions'), { recursive: true });
  await writeFile(join(root, functionDesign), '---\nid: FN-01\ntitle: 在庫の引き当て\n---\n\n# 在庫の引き当て\n');
  await addSessionDesign(root, session, functionDesign);
  const task = await createTask(root, { id: 'STOCK-01', title: '在庫の引き当て', session, done_when: 'AC-01 を満たす' });
  assert.equal(task.architecture, functionDesign, '組が 1 件なら task の architecture: はその 1 件');
  assert.equal(task.requirement, unitPath);
  await assert.rejects(createTask(root, { id: 'STOCK-02', title: '無い受入条件', session, done_when: 'AC-99 を満たす' }), /done_when の受入 ID が要件[^:]*にありません: AC-99/);
  // 4. 審判の判断の頁は要求の文書の受入条件の本文を出す（「要件に定義がありません」にしない）。頁の前提の全件 fail の確認をとる。
  for (const { ac: other } of contract.items.filter(item => item.ac !== 'AC-01')) await verdict(root, 'check', 'add', '--session', session, '--ac', other, '--kind', 'bundle-validate', '--', ...fail);
  const baseline = await verdict(root, 'run', '--session', session, '--expect-fail');
  assert.equal(baseline.exitCode, 0, baseline.text);
  const verdictPage = await buildDecisionPage(root, { session, gate: 'verdict-contract' });
  const verdictItem = verdictPage.items.find(item => item.id === 'ac-AC-01');
  assert.ok(verdictItem.facts.includes(`AC-01: ${ac.body}`), JSON.stringify(verdictItem.facts));
  // 5. 作るものの決定の頁（product-intent）。依頼から作った要件（front matter に intake）は intake approve で答える経路なので
  // 頁は作らない（今の設計どおり）。頁の経路（approval create）の要件と同じ形にするため intake の欄だけを外すと、頁は要求の文書の AC-01 を項目に出す。
  await assert.rejects(buildDecisionPage(root, { session, gate: 'product-intent' }), /Use intake approve/);
  const unitText = await readFile(join(root, unitPath), 'utf8');
  const withoutIntake = unitText.replace(/^intake: .*\n/m, '');
  assert.notEqual(withoutIntake, unitText, '材料の前提: まとまりの文書の front matter に intake の欄がある');
  await writeFile(join(root, unitPath), withoutIntake);
  const intentPage = await buildDecisionPage(root, { session, gate: 'product-intent' });
  assert.deepEqual(intentPage.items.map(item => item.id), definitions.map(entry => `ac-${entry.id}`));
  const intentItem = intentPage.items.find(item => item.id === 'ac-AC-01');
  assert.deepEqual(intentItem.facts, [`AC-01: ${ac.body}`, `要件: ${unitPath}`]);
});

test('受領証の schema の unit: 10- の名前と、移した元のパスのまとまり（例 受注.md）は通り、共有の正本の名前と直下でない物は通らない。isUnitDocumentPath も同じ形', async () => {
  const schema = await readJson(join(repository, 'harness/schemas/approval.schema.json'));
  const receipt = unit => ({
    schemaVersion: 1, sessionId: '2026-12-06-受注', gate: 'product-intent', decision: 'approved', actor: '依頼者', evidence: '画面で承認', decidedAt: '2026-12-06T00:00:00.000Z',
    requirementScopes: [{ unit, method: 'requirements-scope/1', sha256: 'a'.repeat(64), rows: {} }],
  });
  const passes = ['docs/product/requirements/10-在庫.md', 'docs/product/requirements/10-注文の受付.md', 'docs/product/requirements/受注.md', 'docs/product/requirements/order-requirements.md', 'docs/product/requirements/03-受注.md'];
  for (const unit of passes) {
    assert.deepEqual(validateSchema(schema, receipt(unit)), [], unit);
    assert.equal(isUnitDocumentPath(unit), true, unit);
  }
  assert.equal(REQUIREMENTS_SET_FILES.length, 9, '共有の正本は 9 つ');
  const fails = [...REQUIREMENTS_SET_FILES, 'docs/product/requirements/表示/承認の1枚-在庫.md', 'docs/product/requirements/変更/0001-題.md', 'docs/product/requirements/受注.json', 'docs/product/requirements/.md', 'docs/product/design/受注.md', 'docs/product/requirements/10-在庫.md.bak'];
  for (const unit of fails) {
    assert.deepEqual(validateSchema(schema, receipt(unit)), ['$.requirementScopes[0].unit: pattern mismatch'], unit);
    assert.equal(isUnitDocumentPath(unit), false, unit);
  }
  // 区切りが \ でも、isUnitDocumentPath は同じ答え（受領証の unit は道具が / で書く）。
  assert.equal(isUnitDocumentPath(['docs', 'product', 'requirements', '受注.md'].join('\\')), true);
  assert.equal(isUnitDocumentPath(['docs', 'product', 'requirements', '30-未決.md'].join('\\')), false);
});

// ---- 承認の前の表示の古さ ----

test('表示の古さ（AC-7）: intake answer・question add・approve の後は表示が今の正本と一致し、承認の 1 枚が無いか古ければ intake approve が受領証を書かずに断って次の手を出す', async t => {
  const { root, stock } = await twoUnits(t);
  const dir = join(root, 'docs/product/requirements');
  const viewsDiffer = async () => (await checkRequirementSet(dir, { tier: 2 })).errors.filter(entry => entry.code === 'views-differ').map(entry => entry.document);
  // 旧の実装は answer の後に表示を作らなかった（views-differ が出た）。
  assert.deepEqual(await viewsDiffer(), [], 'answer の後');
  const receiptPath = join(root, 'work/approvals', stock.sessionId, 'product-intent.json');
  const sheetPath = join(dir, '表示/承認の1枚-在庫.md');
  const original = await readFile(sheetPath, 'utf8');
  await writeFile(sheetPath, `${original}\n古い 1 枚\n`);
  await assert.rejects(approve(root, stock), /承認の 1 枚（docs\/product\/requirements\/表示\/承認の1枚-在庫\.md）が今の正本から作った物と違います[\s\S]*次の手: 表示を作り直して（requirements views --tier 2\|3 --write）、作り直した承認の 1 枚を人に見せてから承認し直す/);
  await assert.rejects(readFile(receiptPath), { code: 'ENOENT' });
  await rm(sheetPath);
  await assert.rejects(approve(root, stock), /承認の 1 枚（docs\/product\/requirements\/表示\/承認の1枚-在庫\.md）がありません/);
  await assert.rejects(readFile(receiptPath), { code: 'ENOENT' });
  assert.ok(!(await readFile(sheetPath).catch(() => null)), '黙って作り直さない');
  await writeRequirementViews(dir, { tier: 2 });
  await approve(root, stock);
  assert.equal((await readJson(receiptPath)).decision, 'approved');
  assert.deepEqual(await viewsDiffer(), [], 'approve の後');
  await addIntakeQuestion(root, { id: stock.id, question: '在庫が足りない時、誰に知らせますか。' });
  assert.deepEqual(await viewsDiffer(), [], 'question add の後');
});

// ---- 承認した範囲の確かめ（関門 requirement-scope）----
// 完了した作業記録の作るものの決定が、共有の正本の行（21 の画面の行）の差だけで要確認になった時に、人が差の行だけを見て確かめ直す。

const SCOPE_GATE = 'requirement-scope';
const SCOPE_SHOWN_AT = '2026-12-04T00:00:00.000Z';
const SCOPE_QUOTE = '差の行を確かめました。この範囲で承認します。';
const sessionFile = (root, session) => join(root, 'work/sessions', `${session}.md`);
async function setSessionStatus(root, session, status) {
  const path = sessionFile(root, session);
  const text = await readFile(path, 'utf8');
  assert.match(text, /^status: \S+$/m, '材料の前提: 作業記録に status がある');
  await writeFile(path, text.replace(/^status: \S+$/m, `status: ${status}`));
}
// 21 の画面の表（最後の表）に、機能 FN-01（在庫の要求 REQ-01 に結ぶ）に結ぶ画面の行を足し、表示を作り直す。
async function addScreen(root, id, name) {
  const path = join(root, FUNCTIONS);
  await writeFile(path, `${(await readFile(path, 'utf8')).replace(/\n*$/, '\n')}| ${name} | ${id} | FN-01 | 受注担当 | 合意 |\n`);
  await writeRequirementViews(join(root, 'docs/product/requirements'), { tier: 2 });
}
// 駆動役・ループの環境変数を外す（人の会話から CLI を打つ時の環境）。試験の後に戻す。
function humanEnvironment(t) {
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}
// まとまり「在庫」を承認し、審判の承認と作業記録の完了まで進める（完了は作業記録の front matter を試験の材料として書く）。
async function completedStock(t, { verdictApproved = true } = {}) {
  humanEnvironment(t);
  const { root, stock, ship } = await twoUnits(t);
  await writeFunctions(root);
  await writeRequirementViews(join(root, 'docs/product/requirements'), { tier: 2 });
  await approve(root, stock);
  const session = stock.sessionId;
  if (verdictApproved) {
    await readyVerdict(root, session);
    await approveViaBoard(root, { session, gate: 'verdict-contract', actor: 'owner', evidence: 'work/evidence/human.md' });
  }
  await setSessionStatus(root, session, 'completed');
  return { root, stock, ship, session };
}
// 変更の記録（形 3 の節を全部持つ物）を書き、表示を作り直す。
async function writeScopeChange(root, name, id) {
  await mkdir(join(root, 'docs/product/requirements/変更'), { recursive: true });
  await writeFile(join(root, `docs/product/requirements/変更/${name}.md`),
    `${front('変更')}# 変更 ${name}\n\n## 依頼の原文\n\n画面を足したい。\n\n## 何を変えるか\n\n画面 ${id} を足す。\n\n## 触れる ID\n\n| 中身 | ID | 扱い |\n|---|---|---|\n| 画面を足す | ${id} | 足す |\n\n`
    + '## 承認\n\n| 日付 | 決めたこと | 承認した人 |\n|---|---|---|\n| 2026-12-05 | 採る | 依頼した人 |\n');
  await writeRequirementViews(join(root, 'docs/product/requirements'), { tier: 2 });
}
const confirmations = async (root, session) => (await readdir(join(root, 'work/approvals', session))).filter(name => name.startsWith(`${SCOPE_GATE}-`)).sort();
async function showScopePage(root, session, now = SCOPE_SHOWN_AT) {
  return writeDecisionPage(root, { session, gate: SCOPE_GATE }, { now });
}
const scopeChecks = page => page.items.map(item => `${item.id}=ok`);
async function confirmScope(root, session, { quote = SCOPE_QUOTE, page, speak = true } = {}) {
  if (speak) await appendHumanTurn(root, { shown: '承認した範囲の確かめの頁を作りました。開いて確かめてください。', quote });
  return createApproval(root, { session, gate: SCOPE_GATE, via: 'chat', quote, check: scopeChecks(page) });
}
async function assertScopeRejected(root, session, options, pattern, label) {
  const before = await confirmations(root, session);
  await assert.rejects(createApproval(root, { session, gate: SCOPE_GATE, ...options }), pattern, label);
  assert.deepEqual(await confirmations(root, session), before, `確かめの受領証を書かない: ${label}`);
}

test('承認した範囲の確かめ（AC-01・AC-02・AC-03・AC-08）: 完了した作業記録のまとまりが 21 の画面の行の追加で要確認になり、差の行だけの頁を人が会話で承認すると product-intent と作業記録を変えずに要確認が消える', async t => {
  const { root, session } = await completedStock(t);
  const run = await withCli(root);
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  const scopeErrors = result => JSON.parse(result.stdout).errors.filter(entry => entry.code === 'approval-scope-changed');
  const completed = run('requirements', 'check', '--tier', '2');
  assert.deepEqual(scopeErrors(completed), [], '材料の前提: 完了の時は要確認でない');
  // この試験の材料の組は、範囲と関係しない点検の失敗（答える人の表・決める時）を元から持つ。範囲の点検のほかが完了の時と同じかを比べる。
  const otherCodes = result => [...new Set(JSON.parse(result.stdout).errors.map(item => item.code))].filter(code => code !== 'approval-scope-changed').sort();
  // AC-01: 別の依頼が 21 に在庫の機能に結ぶ画面の行を足すと、requirements check が終了 1 で approval-scope-changed を出す。
  await addScreen(root, 'UI-02', '在庫の一覧');
  const failed = run('requirements', 'check', '--tier', '2');
  assert.equal(failed.status, 1, failed.stderr);
  const [entry, ...rest] = scopeErrors(failed);
  assert.deepEqual(rest, []);
  assert.deepEqual([entry.session, entry.added, entry.changed, entry.removed], [session, ['UI-02'], [], []]);
  // AC-08: 共有の行だけの差なら、確かめの頁を案内し、作るものの決定の取り直しを案内しない。
  assert.match(entry.detail, new RegExp(`approval page --session ${session} --gate requirement-scope --write`));
  assert.doesNotMatch(entry.detail, /intake approve/);
  const stale = (await verdict(root, 'status', '--session', session)).report;
  assert.equal(stale.stale, true);
  assert.match(stale.reason, /approval page --session .* --gate requirement-scope --write/);
  assert.doesNotMatch(stale.reason, /intake approve/);
  // 変更の記録に UI-02 を書く（今の決まり）。
  await writeScopeChange(root, '0001-在庫の一覧の画面', 'UI-02');
  // AC-02: 頁の項目は範囲の差の行とちょうど同じ。
  const shown = await showScopePage(root, session);
  assert.deepEqual(shown.page.items.map(item => item.id), [scopeItemId('UI-02')]);
  assert.match(scopeItemId('UI-02'), /^row-[a-f0-9]{16}$/);
  const facts = shown.page.items[0].facts.join('\n');
  for (const pattern of [/行の鍵: UI-02/, /変わり方: 増えた/, /今の行: .*在庫の一覧/, /下流の要確認: /, /変更の記録 変更\/0001-在庫の一覧の画面\.md: 題/]) assert.match(facts, pattern);
  assert.equal(shown.spec.gate, SCOPE_GATE);
  // AC-03: 作業記録が完了していても通り、product-intent.json と作業記録のファイルの bytes は変わらず、受領証は schema に合う。
  const intentBefore = await readFile(receiptPath);
  const sessionBefore = await readFile(sessionFile(root, session));
  const receipt = await confirmScope(root, session, { page: shown.page });
  assert.deepEqual(await readFile(receiptPath), intentBefore, 'product-intent.json を書き換えない');
  assert.deepEqual(await readFile(sessionFile(root, session)), sessionBefore, '作業記録を書き換えない');
  const [name] = await confirmations(root, session);
  assert.match(name, /^requirement-scope-\d{8}-\d{6}-\d{3}\.json$/);
  const stored = await readJson(join(root, 'work/approvals', session, name));
  assert.deepEqual(validateSchema(await readJson(join(repository, 'harness/schemas/approval.schema.json')), stored), []);
  assert.equal(stored.basedOn, createHash('sha256').update(intentBefore).digest('hex'));
  assert.deepEqual(stored.scopeDiff, [{ id: scopeItemId('UI-02'), key: 'UI-02', change: 'added' }]);
  assert.deepEqual([stored.gate, stored.sessionId, stored.decision, stored.route.via, stored.pageVersion], [SCOPE_GATE, session, 'approved', 'chat', shown.page.version]);
  assert.ok(Object.hasOwn(stored.requirementScopes[0].rows, 'UI-02'));
  assert.equal(receipt.path, `work/approvals/${session}/${name}`);
  // その後 requirements check は終了 0、審判の status は範囲の理由で古くならない。
  const passed = run('requirements', 'check', '--tier', '2');
  assert.deepEqual(scopeErrors(passed), []);
  assert.deepEqual(otherCodes(passed), otherCodes(completed), '範囲の点検のほかは完了の時と同じ');
  assert.equal(passed.status, completed.status, '終了の状態は完了の時と同じ（範囲の点検で失敗しない）');
  const status = await approvalScopeStatus(root, session);
  assert.deepEqual([status.state, status.confirmation], ['current', `work/approvals/${session}/${name}`]);
  const fresh = (await verdict(root, 'status', '--session', session)).report;
  assert.equal(Object.hasOwn(fresh, 'requirementScope'), false);
  // board のボタンの関門には入らない（AC-09 の一部）。
  const { BUTTON_GATES } = await import('../tools/lib/project-board-gates.mjs');
  assert.ok(!BUTTON_GATES.includes(SCOPE_GATE));
});

test('承認した範囲の確かめ（AC-04）: 見た後に変わった・頁より前の発言・発言の使い回し・エージェントの経路・無人の実行・まとまりの文書の差・記録に無い ID・止める未決・範囲の無い決定は断り、何も書かない', async t => {
  const { root, session } = await completedStock(t);
  await addScreen(root, 'UI-02', '在庫の一覧');
  // 変更の記録に無い ID の差は、頁も承認も断る。
  await assert.rejects(requirementScopePlan(root, session), /変更の記録に触れた ID が書かれていない差があります（UI-02）/);
  await writeScopeChange(root, '0001-在庫の一覧の画面', 'UI-02');
  // 頁を見せた後に、正本・変更の記録・未決の行を変えると「見た後に変わった」。
  const issuesPath = join(root, ISSUES);
  const changePath = join(root, 'docs/product/requirements/変更/0001-在庫の一覧の画面.md');
  const editors = [
    ['正本', async () => { const path = join(root, FUNCTIONS); await writeFile(path, (await readFile(path, 'utf8')).replace('| 在庫の一覧 | UI-02 |', '| 在庫の一覧（全部） | UI-02 |')); }],
    ['変更の記録', async () => writeFile(changePath, `${await readFile(changePath, 'utf8')}\n## 何を変えるか\n\n画面を足す。\n`)],
    ['未決の行', async () => writeFile(issuesPath, (await readFile(issuesPath, 'utf8')).replace('締めが遅れる', '締めが一日遅れる'))],
  ];
  for (const [label, edit] of editors) {
    const shown = await showScopePage(root, session);
    await appendHumanTurn(root, { quote: `${SCOPE_QUOTE}（${label}）` });
    const original = await Promise.all([FUNCTIONS, ISSUES, 'docs/product/requirements/変更/0001-在庫の一覧の画面.md'].map(path => readFile(join(root, path), 'utf8')));
    await edit();
    await assertScopeRejected(root, session, { via: 'chat', quote: `${SCOPE_QUOTE}（${label}）`, check: scopeChecks(shown.page) }, /見た後に変わった/, label);
    await Promise.all([FUNCTIONS, ISSUES, 'docs/product/requirements/変更/0001-在庫の一覧の画面.md'].map((path, index) => writeFile(join(root, path), original[index])));
  }
  // 頁より前の発言（頁を発言の後に作った）。
  const later = await showScopePage(root, session, '2099-01-01T00:00:00.000Z');
  await appendHumanTurn(root, { quote: `${SCOPE_QUOTE}（前）` });
  await assertScopeRejected(root, session, { via: 'chat', quote: `${SCOPE_QUOTE}（前）`, check: scopeChecks(later.page) }, /より後の物ではありません/, '頁より前の発言');
  // エージェントの経路・board の経路。
  const shown = await showScopePage(root, session);
  await assertScopeRejected(root, session, { via: 'agent', check: scopeChecks(shown.page) }, /--via agent はありません/, 'エージェント');
  await assertScopeRejected(root, session, { via: 'board', board_receipt: '0'.repeat(32), evidence: 'work/evidence/human.md' }, /会話の道.*だけで記録します/, 'board');
  // 無人の実行（駆動役・ループの環境変数）。
  await appendHumanTurn(root, { quote: `${SCOPE_QUOTE}（無人）` });
  process.env.HARNESS_LOOP_ID = 'loop-1';
  try { await assertScopeRejected(root, session, { via: 'chat', quote: `${SCOPE_QUOTE}（無人）`, check: scopeChecks(shown.page) }, /駆動役・自律ループの中では/, '無人'); }
  finally { delete process.env.HARNESS_LOOP_ID; }
  // 同じ発言の使い回し: 1 回目は通り、同じ作業記録の 2 回目と、別の作業記録の受領証にある発言は断る。
  const first = await confirmScope(root, session, { page: shown.page, quote: `${SCOPE_QUOTE}（1 回目）` });
  await addScreen(root, 'UI-03', '在庫の履歴');
  await writeScopeChange(root, '0002-在庫の履歴の画面', 'UI-03');
  const again = await showScopePage(root, session);
  assert.deepEqual(again.page.items.map(item => item.id), [scopeItemId('UI-03')], '2 回目の差は 1 回目の確かめとの差');
  await assertScopeRejected(root, session, { via: 'chat', quote: `${SCOPE_QUOTE}（1 回目）`, check: scopeChecks(again.page) }, /既に使いました/, '同じ作業記録の 2 回目');
  const otherPath = join(root, 'work/approvals/S-other/requirement-scope-20261205-000000-000.json');
  const spoken = await appendHumanTurn(root, { quote: `${SCOPE_QUOTE}（別の作業記録）` });
  await mkdir(dirname(otherPath), { recursive: true });
  await writeFile(otherPath, JSON.stringify({ ...first, path: undefined, sessionId: 'S-other', route: { ...first.route, entryId: spoken.entryId } }));
  await assertScopeRejected(root, session, { via: 'chat', quote: `${SCOPE_QUOTE}（別の作業記録）`, check: scopeChecks(again.page) }, /既に使いました/, '別の作業記録');
  // 止める未決（どのまとまりも止める）。
  const issuesText = await readFile(issuesPath, 'utf8');
  await writeFile(issuesPath, `${issuesText.replace(/\n*$/, '\n')}| 出荷の箱 | ISS-03 | 止める（全部） | 戻せる | 受注担当 | 試作を見て | 箱が足りない | A: 大 B: 小 | 受注担当 | A | 試作の前 | REQ-02 | 未決 |\n`);
  await assert.rejects(requirementScopePlan(root, session), /承認を止める未決が 1 件あります（ISS-03）/);
  await writeFile(issuesPath, issuesText);
  // まとまりの文書の行の差は intake approve へ。
  await editUnitRequirement(root);
  await assert.rejects(requirementScopePlan(root, session), /まとまりの文書の行が変わっています（REQ-01）[\s\S]*intake approve/);
  // 範囲（requirementScopes）の無い作るものの決定。
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  const intent = await readJson(receiptPath);
  delete intent.requirementScopes;
  await writeFile(receiptPath, JSON.stringify(intent));
  await assert.rejects(requirementScopePlan(root, session), /承認した範囲（requirementScopes）がありません[\s\S]*intake approve/);
  assert.equal((await confirmations(root, session)).length, 1, '1 回目の受領証だけ');
});

test('承認した範囲の確かめ（AC-05・AC-07）: 確かめの後の変更は新しい確かめとの差になり、intake approve の取り直しの後は新しい決定と比べる。形の違う・basedOn の合わない確かめは使わない', async t => {
  const { root, session, stock } = await completedStock(t);
  await addScreen(root, 'UI-02', '在庫の一覧');
  await writeScopeChange(root, '0001-在庫の一覧の画面', 'UI-02');
  const shown = await showScopePage(root, session);
  await confirmScope(root, session, { page: shown.page });
  const [name] = await confirmations(root, session);
  const confirmationPath = join(root, 'work/approvals', session, name);
  const valid = await readFile(confirmationPath, 'utf8');
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
  // AC-07: 手で書き換えた・欄の欠けた・basedOn の合わない確かめの受領証は使わず、要確認のまま。
  const tampered = [
    ['basedOn', value => ({ ...value, basedOn: 'f'.repeat(64) })],
    ['route の欠け', value => { const { route, ...rest } = value; return rest; }],
    ['board の経路', value => ({ ...value, route: { ...value.route, via: 'board' } })],
    ['別の作業記録', value => ({ ...value, sessionId: 'S-other' })],
    ['差に無い行の書き換え', value => ({ ...value, requirementScopes: value.requirementScopes.map(scope => ({ ...scope, rows: { ...scope.rows, 'ISS-01': '0'.repeat(64) } })) })],
    ['まとまりの文書の行の書き換え', value => ({ ...value, requirementScopes: value.requirementScopes.map(scope => ({ ...scope, unitRows: { ...scope.unitRows, 'REQ-01': '0'.repeat(64) } })) })],
  ];
  for (const [label, change] of tampered) {
    await writeFile(confirmationPath, JSON.stringify(change(JSON.parse(valid))));
    const status = await approvalScopeStatus(root, session);
    assert.deepEqual([status.state, status.confirmation, status.added], ['needs-review', null, ['UI-02']], label);
  }
  await writeFile(confirmationPath, valid);
  // AC-05: 確かめの後にもう一度正本を変えると、差は新しい確かめとの差として出る。
  await addScreen(root, 'UI-03', '在庫の履歴');
  const after = await approvalScopeStatus(root, session);
  assert.deepEqual([after.state, after.added, after.unrecorded], ['needs-review', ['UI-03'], ['UI-03']]);
  await writeScopeChange(root, '0002-在庫の履歴の画面', 'UI-03');
  assert.deepEqual((await approvalScopeStatus(root, session)).unrecorded, []);
  // intake approve で取り直した後は、新しい作るものの決定と比べる（古い確かめの受領証は basedOn が合わず使わない）。
  await setSessionStatus(root, session, 'active');
  await approve(root, stock);
  const renewed = await approvalScopeStatus(root, session);
  assert.deepEqual([renewed.state, renewed.confirmation], ['current', null]);
  assert.ok(Object.hasOwn((await readJson(join(root, 'work/approvals', session, 'product-intent.json'))).requirementScopes[0].rows, 'UI-03'));
});

test('承認した範囲の確かめ（AC-05・AC-07）: 2 回目の確かめは 1 回目に続く鎖として使われて要確認が消え、確かめた鍵の累積や前の確かめの指紋を偽った受領証は使わない', async t => {
  const { root, session } = await completedStock(t);
  await addScreen(root, 'UI-02', '在庫の一覧');
  await writeScopeChange(root, '0001-在庫の一覧の画面', 'UI-02');
  const first = await showScopePage(root, session);
  await confirmScope(root, session, { page: first.page, quote: '一回目の承認です。' });
  const [firstName] = await confirmations(root, session);
  const firstPath = `work/approvals/${session}/${firstName}`;
  const firstStored = await readJson(join(root, firstPath));
  assert.deepEqual([firstStored.previousConfirmation, firstStored.confirmedKeys], [null, ['UI-02']]);
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
  // 2 回目: 頁には新しい差（UI-03）だけを出し、受領証は 1 回目に続く（累積は UI-02 と UI-03）。
  await addScreen(root, 'UI-03', '在庫の履歴');
  await writeScopeChange(root, '0002-在庫の履歴の画面', 'UI-03');
  const second = await showScopePage(root, session);
  assert.deepEqual(second.page.items.map(item => item.id), [scopeItemId('UI-03')]);
  await confirmScope(root, session, { page: second.page, quote: '二回目の承認です。' });
  const names = await confirmations(root, session);
  assert.equal(names.length, 2);
  const secondName = names.find(name => name !== firstName);
  const secondPath = join(root, 'work/approvals', session, secondName);
  const secondText = await readFile(secondPath, 'utf8');
  const secondStored = JSON.parse(secondText);
  assert.deepEqual(secondStored.previousConfirmation, { path: firstPath, sha256: createHash('sha256').update(await readFile(join(root, firstPath))).digest('hex') });
  assert.deepEqual([secondStored.confirmedKeys, secondStored.scopeDiff.map(entry => entry.key)], [['UI-02', 'UI-03'], ['UI-03']]);
  assert.deepEqual(validateSchema(await readJson(join(repository, 'harness/schemas/approval.schema.json')), secondStored), []);
  const after = await approvalScopeStatus(root, session);
  assert.deepEqual([after.state, after.confirmation], ['current', `work/approvals/${session}/${secondName}`], '2 回目の確かめの後は要確認でない');
  // 偽った受領証は使わず、使える 1 回目との差（UI-03）で要確認に戻る。
  const forged = [
    ['前の確かめに無い鍵を累積に足す', value => ({ ...value, confirmedKeys: [...value.confirmedKeys, 'ISS-01'] })],
    ['累積から前の鍵を外す', value => ({ ...value, confirmedKeys: ['UI-03'] })],
    ['前の確かめの sha256 が合わない', value => ({ ...value, previousConfirmation: { ...value.previousConfirmation, sha256: 'e'.repeat(64) } })],
    ['前の確かめを外す', value => ({ ...value, previousConfirmation: null })],
  ];
  for (const [label, change] of forged) {
    await writeFile(secondPath, JSON.stringify(change(secondStored)));
    const status = await approvalScopeStatus(root, session);
    assert.deepEqual([status.state, status.confirmation, status.added], ['needs-review', firstPath, ['UI-03']], label);
  }
  // 1 回目を書き換えると、鎖の始まりが崩れ、どちらも使わない（product-intent との差 UI-02・UI-03 で要確認）。
  await writeFile(secondPath, secondText);
  await writeFile(join(root, firstPath), JSON.stringify({ ...firstStored, actor: '書き換えた' }));
  const broken = await approvalScopeStatus(root, session);
  assert.deepEqual([broken.state, broken.confirmation], ['needs-review', firstPath], '1 回目は形が合えば使うが、2 回目は前の sha256 が合わない');
  assert.deepEqual(broken.added, ['UI-03']);
  // 範囲の確かめの受領証は schema の if / then で basedOn などの欄を必須にする。
  const { basedOn, ...missing } = secondStored;
  assert.ok(validateSchema(await readJson(join(repository, 'harness/schemas/approval.schema.json')), missing).includes('$: missing basedOn'));
});

test('承認した範囲の確かめ（AC-06）: 完了した作業記録の決定を intake question add --owner agent で取り消しても要確認は消えない。移行の取り消しと進行中の取り消しは今のまま', async t => {
  // 審判の承認の後は問いを足せない（verdict revise が先）ので、審判を承認せずに完了した作業記録で確かめる。
  const { root, session, stock } = await completedStock(t, { verdictApproved: false });
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  await addScreen(root, 'UI-02', '在庫の一覧');
  assert.equal((await approvalScopeStatus(root, session)).state, 'needs-review');
  await addIntakeQuestion(root, { id: stock.id, question: '在庫の一覧の並びは決まっていますか。', owner: 'agent' });
  const revoked = await readJson(receiptPath);
  assert.equal(revoked.decision, 'revoked', '材料の前提: エージェントの問いで取り消された');
  const status = await approvalScopeStatus(root, session);
  assert.deepEqual([status.state, status.added], ['needs-review', ['UI-02']], '完了した作業記録の取り消しでは要確認は消えない');
  // 取り消した受領証でも、範囲の確かめは受ける（取り消しの bytes を basedOn にする）。
  await writeScopeChange(root, '0001-在庫の一覧の画面', 'UI-02');
  const shown = await showScopePage(root, session);
  await confirmScope(root, session, { page: shown.page });
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
  // 移行が取り消した受領証は比べない（依頼は新しい作業記録へ移っている）。
  await writeFile(receiptPath, JSON.stringify({ ...revoked, reason: 'Requirement migrated to doc_format 3 (round 1); the approval before the migration is not the approval of the migrated document.' }));
  assert.equal((await approvalScopeStatus(root, session)).state, 'none');
  // 進行中の作業記録の取り消しは、今のまま取り直しの時の照合に任せる（工程の前の要確認には数えない）。
  await writeFile(receiptPath, JSON.stringify(revoked));
  await setSessionStatus(root, session, 'active');
  assert.equal((await approvalScopeStatus(root, session)).state, 'none');
  await assert.rejects(requirementScopePlan(root, session), /作業記録が進行中で、作るものの決定は取り消されています[\s\S]*intake approve/);
});

test('承認した範囲の確かめ（AC-08）: まとまりの文書の行の差なら requirements check の詳細と審判の範囲の理由は intake approve を案内する', async t => {
  const { root, session } = await completedStock(t);
  const run = await withCli(root);
  await editUnitRequirement(root);
  await writeRequirementViews(join(root, 'docs/product/requirements'), { tier: 2 });
  const failed = run('requirements', 'check', '--tier', '2');
  const entry = JSON.parse(failed.stdout).errors.find(item => item.code === 'approval-scope-changed');
  assert.match(entry.detail, /intake approve --id <依頼の ID>/);
  assert.doesNotMatch(entry.detail, /--gate requirement-scope/);
  const stale = (await verdict(root, 'status', '--session', session)).report;
  assert.match(stale.reason, /intake approve --id <依頼の ID>/);
  assert.doesNotMatch(stale.reason, /--gate requirement-scope/);
});

// ---- 画面があるのに画面の移り変わりの行が 0 のまとまりは承認できない（回答の画面は止めない） ----

// 合成の 21: 機能 FN-01（在庫の要求 REQ-01 に結ぶ）と、その下の表（画面・帳票）と、画面の移り変わりの表。
// transitions が null なら表ごと無い。rows は画面の表の行、reports は帳票の表の行。
function functionsDoc({ transitions = null, rows = ['| 注文の入力 | UI-01 | FN-01 | 合意 | — |'], reports = [] } = {}) {
  const table = (title, header, body) => (body.length ? `\n## ${title}\n\n${header}\n${body.join('\n')}\n` : '');
  return `${front('機能と画面')}# 機能と画面\n\n## 機能\n\n| 機能 | 機能ID | 要求 | 状態 | 未決 |\n|---|---|---|---|---|\n| 在庫の引き当て | FN-01 | REQ-01 | 合意 | — |\n`
    + table('画面', '| 画面 | 画面ID | 機能 | 状態 | 未決 |\n|---|---|---|---|---|', rows)
    + table('帳票・出力', '| 帳票・出力 | 帳票ID | 機能 | 状態 | 未決 |\n|---|---|---|---|---|', reports)
    + (transitions === null ? '' : `\n## 画面の移り変わり\n\n| 操作 | 元の画面 | 行き先の画面 | 条件 | 未決 |\n|---|---|---|---|---|\n${transitions.map(row => `${row}\n`).join('')}`);
}
const withFunctions = options => ({ ...baseFiles(), '21-機能と画面.md': functionsDoc(options) });
const ENTRY_ROW = '| アプリを開く | （はじめ） | UI-01 | — | — |';

test('承認の止め（画面の移り変わり）: 画面の行があるまとまりは、移り変わりの行が 0 の間は承認できない（表が無い・見出しだけ・該当なしの行だけ）。行が 1 つあれば外れる', () => {
  for (const [label, transitions] of [['表が無い', null], ['見出しだけ', []], ['該当なしの行だけ', ['| 該当なし（理由） | — | — | — | — |']]]) {
    const stock = blockersOf(withFunctions({ transitions }), '在庫');
    assert.deepEqual(ids(stock.screenTransitionsMissing), ['UI-01'], label);
    assert.equal(stock.canApprove, false, label);
    assert.match(stock.screenTransitionsMissing[0].detail, /画面の移り変わりの表に行が無い/);
    // ほかの止めは増やさない（雛形の残り・回答の画面の止めに入れない）。
    assert.deepEqual([stock.templateRows, stock.stopping, stock.unmarkedHeavy], [[], [], []], label);
    // 画面が結ばないまとまり（出荷）は止めない。
    const ship = blockersOf(withFunctions({ transitions }), '出荷');
    assert.deepEqual([ship.screenTransitionsMissing, ship.canApprove], [[], true], label);
  }
  const written = blockersOf(withFunctions({ transitions: [ENTRY_ROW] }), '在庫');
  assert.deepEqual([written.screenTransitionsMissing, written.canApprove], [[], true], '入口の 1 行で外れる（画面が 1 つでも書ける）');
  // 21 が無い組（材料の初め）は今までどおり承認できる。
  assert.deepEqual([blockersOf(baseFiles()).screenTransitionsMissing, blockersOf(baseFiles()).canApprove], [[], true]);
});

test('承認の止め（画面の移り変わり）: 帳票だけの組と、不採用の画面だけの組は止めない。どのまとまりにも結ばない画面は全部のまとまりで数える', () => {
  const reportsOnly = withFunctions({ rows: [], reports: ['| 月次の一覧 | RP-01 | FN-01 | 合意 | — |'] });
  for (const unit of ['在庫', '出荷']) assert.deepEqual([blockersOf(reportsOnly, unit).screenTransitionsMissing, blockersOf(reportsOnly, unit).canApprove], [[], true], `帳票だけ・${unit}`);
  const closed = withFunctions({ rows: ['| 注文の入力 | UI-01 | FN-01 | 不採用 | — |'] });
  assert.deepEqual([blockersOf(closed, '在庫').screenTransitionsMissing, blockersOf(closed, '在庫').canApprove], [[], true], '不採用の画面は数えない');
  const unlinked = withFunctions({ rows: ['| 共通のメニュー | UI-02 | — | 合意 | — |'] });
  for (const unit of ['在庫', '出荷']) assert.deepEqual(ids(blockersOf(unlinked, unit).screenTransitionsMissing), ['UI-02'], `結ばない画面・${unit}`);
});

test('承認の止め（画面の移り変わり）: 承認の 1 枚は「まだ承認できません」と件数・画面の ID・人が AI に伝える文を出す。回答の画面は準備中にならない', () => {
  const missing = renderRequirementViews(sourcesOf(withFunctions({ transitions: null })), { tier: 2 });
  const stock = missing.get('承認の1枚-在庫.md');
  assert.match(stock, /^まだ承認できません。$/m);
  assert.match(stock, /^- 画面の移り変わりの表に行が無い: 画面 1 件（UI-01）（AI が 21-機能と画面 に書くまで、承認できません。次の手: AI に「21-機能と画面 に画面の移り変わりの表を書いて、表示を作り直してください」と伝える）$/m);
  assert.match(missing.get('承認の1枚-出荷.md'), /^承認できます。$/m);
  assert.doesNotMatch(missing.get('承認の1枚-出荷.md'), /画面の移り変わりの表に行が無い/, '止めない まとまり には行を出さない');
  // 回答の画面は止めない（準備中の頁にしない。止めた問いも無い）。
  const record = JSON.parse(missing.get('作った記録.json'));
  assert.ok(record.answerSheets.length > 0);
  for (const sheet of record.answerSheets) {
    assert.equal(sheet.held, undefined, `${sheet.answerer} の問いを止めない`);
    assert.doesNotMatch(missing.get(sheet.sheet), /準備中/);
    assert.match(missing.get(sheet.page), /<script id="data"/, `${sheet.answerer} の回答の画面は動く頁のまま`);
  }
  // 行を書くと、承認の 1 枚は承認できるに変わり、画面の移り変わりの絵が載る。
  const written = renderRequirementViews(sourcesOf(withFunctions({ transitions: [ENTRY_ROW] })), { tier: 2 });
  assert.match(written.get('承認の1枚-在庫.md'), /^承認できます。$/m);
  assert.doesNotMatch(written.get('承認の1枚-在庫.md'), /画面の移り変わりの表に行が無い/);
  assert.match(written.get('承認の1枚-在庫.md'), /!\[絵 1\. 画面の移り変わり\]\(図\/画面の移り変わり\.svg\)/);
  assert.ok(written.has('図/画面の移り変わり.svg') && !missing.has('図/画面の移り変わり.svg'));
});

test('intake approve（画面の移り変わり）: 画面があるのに行が 0 なら断って次の手（表の足し方）を出し、行を書いて表示を作り直すと通る。承認の後に表示だけが古くても承認は古くならない', async t => {
  const { root, stock } = await twoUnits(t);
  const dir = join(root, 'docs/product/requirements');
  await writeFunctions(root);
  const full = await readFile(join(root, FUNCTIONS), 'utf8');
  const stripped = full.replace(/\n## 画面の移り変わり\n\n(?:\|[^\n]*\n)+/, '');
  assert.notEqual(stripped, full, '材料から画面の移り変わりの表を外した');
  await writeFile(join(root, FUNCTIONS), stripped);
  const run = await withCli(root);
  const viewed = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(viewed.status, 0, viewed.stderr);
  // 図が無い（画面の行があるのに移り変わりの図が無い）時の出力: next の先頭に表を書く手。tell に画面の移り変わりは書かない。
  const out = JSON.parse(viewed.stdout);
  assert.match(out.next, /^画面の行が 1 件あるのに、画面の移り変わりの図がありません。回答の画面を渡す前に、21-機能と画面 の「画面」の表の後ろに「画面の移り変わり」の表を足す/);
  assert.match(out.next, /requirements views --tier 2 --write/, '段を入れた文');
  assert.ok(!String(out.tell ?? '').includes('画面の移り変わり'));
  const status = await requirementApprovalStatus(root, stock.artifacts.requirementPath);
  assert.equal(status.canApprove, false);
  assert.deepEqual(ids(status.screenTransitionsMissing), ['UI-01']);
  const refusal = await approve(root, stock).then(() => null, error => error.message);
  assert.match(refusal, /承認を止める物が残っています: 画面の移り変わりの表に行が無い（画面 1 件: UI-01）。/);
  assert.match(refusal, /次の手: AI が 21-機能と画面 の「画面」の表の後ろに「画面の移り変わり」の表を足す（列は 操作・元の画面・行き先の画面。[\s\S]*入口の行の元の画面は「（はじめ）」にする。/);
  assert.doesNotMatch(refusal, /次の手: 回答の画面を作り直して/, '理由に合わない次の手は出さない');
  await assert.rejects(readFile(join(root, 'work/approvals', stock.sessionId, 'product-intent.json')), { code: 'ENOENT' });
  // 行を書いて表示を作り直すと通る。出力の tell は図の場所（絶対パス）を持つ。
  await writeFile(join(root, FUNCTIONS), full);
  const rewritten = JSON.parse(run('requirements', 'views', '--tier', '2', '--write').stdout);
  assert.match(rewritten.tell, /^図を \d+ 枚作りました（[^）]*画面の移り変わり[^）]*）。/);
  assert.match(rewritten.tell, /承認にはなりません/);
  const place = /: (.+\.html)$/m.exec(rewritten.tell.split('\n')[0])?.[1] ?? rewritten.tell.split('\n').find(line => line.startsWith('- '));
  assert.ok(place && place.includes(join(root, 'docs', 'product', 'requirements', '表示')), `tell の場所は絶対パス: ${rewritten.tell}`);
  assert.match(rewritten.next, /tell の文を添える/);
  await approve(root, stock);
  assert.equal((await approvalScopeStatus(root, stock.sessionId)).state, 'current');
  // 承認の後に、表示（承認の 1 枚）だけが前の道具の物でも、失敗は表示の違いだけで、承認した範囲の要確認にはならない。作り直すと消える。
  // （合成の材料が初めから持つ失敗は、表示を古くする前の点検の結果と比べて除く。）
  const codesOf = result => [...new Set(JSON.parse(result.stdout).errors.map(entry => entry.code))].sort();
  const before = codesOf(run('requirements', 'check', '--tier', '2'));
  assert.ok(!before.includes('views-differ') && !before.includes('approval-scope-changed'), before.join(','));
  const sheetPath = join(dir, '表示/承認の1枚-在庫.md');
  await writeFile(sheetPath, (await readFile(sheetPath, 'utf8')).replace(/\n## 絵（[\s\S]*?(?=\n## )/, ''));
  assert.deepEqual(codesOf(run('requirements', 'check', '--tier', '2')), [...before, 'views-differ'].sort(), '増える失敗は表示の違いだけ');
  assert.equal((await approvalScopeStatus(root, stock.sessionId)).state, 'current');
  await writeRequirementViews(dir, { tier: 2 });
  assert.deepEqual(codesOf(run('requirements', 'check', '--tier', '2')), before, '作り直すと、表示の違いが消える');
});
