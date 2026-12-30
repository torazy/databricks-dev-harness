// 要件の承認を往復で収束させる所（後で決める重い問いの印、承認の前の表示の古さ、承認の 1 枚の伏せ、台帳の問いの参照、決まっていない答えの文言、
// 答える人を変えた時の知らせ、止めるにした軽い未決、承認を止める物の ID）の試験。
// 合成の正本の組（まとまり 2 つ）を文字列で作り、取り込みの節と取り込みの記録を足して数える。ファイルに書く試験は一時のフォルダーで行う。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  ANSWER_IMPORT_RECORD_NAME, ANSWER_IMPORT_RECORD_SCHEMA_VERSION, NO_TEXT_ANSWER, answerImportSections, approvalBlockers, checkAnswerImports, checkRequirements,
  convergenceNotices, markRowFingerprint,
} from '../tools/lib/requirements-checks.mjs';
import { NO_TEXT_ANSWER as IMPORT_WORD } from '../tools/lib/requirements-answer-words.mjs';
import { parseRequirementSet } from '../tools/lib/requirements-model.mjs';
import { DEFERRAL_GROUP, answerPageData, checkRequirementSet, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { requirementApprovalStatus } from '../tools/lib/requirements-approval.mjs';
import { renderImportSection } from '../tools/lib/requirements-import.mjs';
import { undecidedAnswers } from '../tools/lib/intake.mjs';
import { repository } from './helpers/workloads.mjs';
import { NON_FUNCTIONAL_ASPECTS } from '../tools/lib/requirements-weight.mjs';
import { withMarkPrints } from './helpers/mark-prints.mjs';

const front = part => `---\ndoc_format: 3\npart: ${part}\nstatus: draft\n---\n\n`;
const ISSUE_HEADER = '| 決めること | 未決ID | 承認 | 戻せるか | 答える人 | 決める時 | 困ること | 候補 | 決める人 | 仮の答え（おすすめ）と理由 | いつまでに | 影響 | 状態 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n';
const LIGHT_ISSUE = '| 一覧の並び | ISS-01 | 止めない | 戻せる | 受注担当 | 試作を見て | 探しにくい | A: 古い順 B: 新しい順 | 受注担当 | A。いつもの順 | 試作の前 | REQ-01 | 未決 |';
// ISS-02: 業務の決まり BR-01 に結ぶ重い未決。決める時は試作を見て、承認の列は止めない（後で決める重い問い）。答える人は依頼者。
const deferredIssue = ({ when = '試作を見て', status = '未決', approval = '止めない' } = {}) =>
  `| 取消の在庫を戻すか | ISS-02 | ${approval} | 戻せる | 依頼者 | ${when} | 在庫がずれる | A: 戻す B: 戻さない | 依頼者 | A | 試作の前 | BR-01 | ${status} |`;
const MARK_COLUMNS = '| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 | 正本の記号 |\n|---|---|---|---|---|---|---|---|---|---|\n';

// 非機能の 12 の観点を覆う行（観点を覆わない組は承認を止めるので、合成の組は観点ごとに「該当なし（理由）」を人の答えで持つ）。
const ASPECT_TABLE = `| 決めること | 非機能ID | 観点 | 値 | 答える人 | 状態 | 出どころ | 要求 | 未決 |\n|---|---|---|---|---|---|---|---|---|\n${NON_FUNCTIONAL_ASPECTS
  .map((aspect, index) => `| ${aspect}の扱い | NF-${81 + index} | ${aspect} | 該当なし（合成の試験の材料） | 依頼者 | 合意 | 依頼 | — | — |`).join('\n')}\n`;
function baseFiles({ issues = [LIGHT_ISSUE, deferredIssue()], unitExtra = '' } = {}) {
  return {
    '02-全体に関わること.md': `${front('全体')}# 全体に関わること\n\n## 非機能\n\n${ASPECT_TABLE}`,
    '00-製品.md': `${front('製品')}# 試験の製品 — 製品\n\n## 答える人\n\n| 呼び名 | 誰か | 主に読むまとまり |\n|---|---|---|\n| 依頼者 | 社長 | 在庫 |\n| 受注担当 | 注文を受ける人 | 在庫、出荷 |\n\n## まとまりと順番\n\n| 順番 | まとまり | 先に要るもの | 担当 | 未決 |\n|---|---|---|---|---|\n| 1 | 在庫 | — | 受注担当 | — |\n| 2 | 出荷 | 在庫 | 受注担当 | — |\n\n## 目標と測り方\n\n| 目標 | 目標ID | 測り方 | 出どころ | 状態 |\n|---|---|---|---|---|\n| 在庫の引き当ての誤りを無くす | G-01 | 誤りの月の件数 | 依頼 | 合意 |\n`,
    '01-回答の記録.md': `${front('回答の記録')}# 回答の記録\n\n## 答えの原文\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 |\n|---|---|---|---|---|\n| 何を作るか | Q-01 | 在庫の引き当て | 依頼者 | — |\n`,
    '10-在庫.md': `${front('まとまり')}# 在庫\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| 在庫を引き当てる | REQ-01 | 機能 | 必須 | 合意 | 依頼 | — |\n${unitExtra}\n## 業務の決まり\n\n| 決まり | 決まりID | 要求 | 出どころ | 状態 | 未決 |\n|---|---|---|---|---|---|\n| 在庫が足りなければ受け付けない | BR-01 | REQ-01 | 依頼 | 合意 | — |\n\n## 受入条件\n\n- AC-01: 在庫が足りない注文を断る（要求: REQ-01）（決まり: BR-01）\n`,
    '10-出荷.md': `${front('まとまり')}# 出荷\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| 出荷を登録する | REQ-02 | 機能 | 必須 | 合意 | 依頼 | — |\n\n## 受入条件\n\n- AC-02: 出荷を登録できる（要求: REQ-02）\n`,
    '24-確かめる例.md': `${front('確かめる例')}# 確かめる例\n\n## 例の一覧\n\n| 場面 | 例ID | 答える人 | 種類 | 起きることの候補 | 人の答え | 出どころ | 決まり | 未決 |\n|---|---|---|---|---|---|---|---|---|\n`,
    '30-未決.md': `${front('未決')}# 未決\n\n## 未決の一覧\n\n${ISSUE_HEADER}${issues.join('\n')}\n`,
  };
}
const sourcesOf = files => Object.entries(files).map(([path, text]) => ({ path, text }));
// 1 回の取り込みの節（答えた人と書き出しの印）。rows は [ID, 答え, { mark, label }]。
const markSection = (person, exportSha, rows) => `\n## 画面からの取り込み（${person}、版 0123456789ab、書き出し ${exportSha}）\n\n${MARK_COLUMNS}${rows
  .map(([id, answer, { mark = '—', label = '—' } = {}]) => `| 画面の問い | ${id} | ${answer} | ${person} | — | 0123456789ab | ${exportSha} | screen（file の控え） | ${mark} | ${label} |`).join('\n')}\n`;
const withSections = (sections, files) => ({ ...files, '01-回答の記録.md': `${files['01-回答の記録.md']}${sections.join('')}` });
// 取り込みの記録。印の行の文の指紋は節の表の列にある（withMarkPrints。markedRows は書き出しの印 → { ID: 指紋 }）。
function markRecord(text) {
  return JSON.stringify({
    schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION,
    sections: answerImportSections(text).map(section => {
      const [, person, exportSha] = /（(.+)、版 [0-9a-f]{12}、書き出し ([0-9a-f]{12})）/.exec(section.heading);
      return { document: '01-回答の記録.md', heading: section.heading, exportSha, version: '0123456789ab', answerer: person, route: 'screen（file の控え）',
        sectionSha256: section.sha256 };
    }),
  });
}
const JUDGED_CODES = ['undefined-reference', 'answer-not-reflected', 'ai-proposal-agreed', 'heavy-mark-not-from-screen', 'heavy-answer-not-from-screen', 'heavy-issue-not-stopping'];
// 点検（失敗と知らせ）と、まとまりの承認の止め。
function judge(raw, { markedRows = {}, unit = '在庫' } = {}) {
  const files = { ...raw, '01-回答の記録.md': withMarkPrints(raw['01-回答の記録.md'], markedRows) };
  const sources = sourcesOf(files);
  const model = parseRequirementSet(sources);
  const recordText = answerImportSections(files['01-回答の記録.md']).length ? markRecord(files['01-回答の記録.md']) : null;
  const imports = checkAnswerImports({ files: sources, model, recordText });
  const checked = checkRequirements({ files: sources, model, tier: 3, answerImportRecord: recordText });
  const blockers = approvalBlockers({ model, verified: imports.verified, unit });
  // 合成の組は追跡・形の検査の失敗を持つので、この試験が見る code だけを並べる。
  const errors = [...checked.errors, ...imports.errors].filter(entry => JUDGED_CODES.includes(entry.code)).map(entry => `${entry.code} ${entry.id ?? '—'}`).sort();
  return { model, sources, recordText, errors, blockers, notices: convergenceNotices(model, imports.verified) };
}
const ids = list => list.map(row => row.id);
// ISS-02 の今の印の行の文の指紋。
const deferralPrint = files => markRowFingerprint(parseRequirementSet(sourcesOf(files)).definitions['ISS-02']);

const temporaryBase = await realpath(tmpdir());
async function setDirectory(t, files) {
  const root = await mkdtemp(join(temporaryBase, 'harness-req-convergence-'));
  t.after(async () => { assert.ok(root.startsWith(temporaryBase + sep)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  const dir = join(root, 'docs/product/requirements');
  await mkdir(dir, { recursive: true });
  for (const [path, text] of Object.entries(files)) await writeFile(join(dir, path), text);
  return { root, dir };
}

test('AC-6: 後で決める重い未決は、答える人の照合の通った「決めてよい」の ○ が無ければ承認を止め、理由と ID が断りの文に出る', async t => {
  const base = baseFiles();
  const before = judge(base);
  assert.deepEqual(ids(before.blockers.laterUnconfirmed), ['ISS-02']);
  assert.equal(before.blockers.canApprove, false, '旧の実装は後で決める重い未決を数えず承認できた');
  const { root } = await setDirectory(t, base);
  const status = await requirementApprovalStatus(root, 'docs/product/requirements/10-在庫.md');
  assert.equal(status.canApprove, false);
  assert.ok(status.reasons.some(reason => reason.includes('後で決めてよいかを確かめていない重い問い 1 件（ISS-02）')), status.reasons.join('。'));
  assert.ok(status.nextSteps.some(step => step.includes('決めてよい')), status.nextSteps.join('。'));

  // 答える人（依頼者）の ○（今の文の指紋つき）で外れる。
  const yes = markSection('依頼者', 'aaaaaaaaaaaa', [['ISS-02', '○ そのとおり', { mark: '○' }]]);
  const print = { aaaaaaaaaaaa: { 'ISS-02': deferralPrint(base) } };
  const confirmed = judge(withSections([yes], base), { markedRows: print });
  assert.deepEqual(ids(confirmed.blockers.laterUnconfirmed), []);
  assert.equal(confirmed.blockers.canApprove, true);
  assert.deepEqual(confirmed.errors, [], '○ は合意を求めず、問いの答えにも数えない');
  // 答える人でない人の ○、指紋の無い ○ は数えない。
  const other = markSection('受注担当', 'bbbbbbbbbbbb', [['ISS-02', '○ そのとおり', { mark: '○' }]]);
  assert.deepEqual(ids(judge(withSections([other], base), { markedRows: { bbbbbbbbbbbb: print.aaaaaaaaaaaa } }).blockers.laterUnconfirmed), ['ISS-02']);
  assert.deepEqual(ids(judge(withSections([yes], base)).blockers.laterUnconfirmed), ['ISS-02'], '指紋の無い印は数えない');
  // ○ の後に決める時を変えると、前の ○ は今の文に合わない。
  const moved = baseFiles({ issues: [LIGHT_ISSUE, deferredIssue({ when: '使い始める前' })] });
  assert.deepEqual(ids(judge(withSections([yes], moved), { markedRows: print }).blockers.laterUnconfirmed), ['ISS-02']);
});

test('AC-6: 後で決める重い未決は答える人の回答の画面に印の行として出て、取り込みが指紋を残し、× ？ は決める時を作る前に直すまで反映の失敗', () => {
  const base = baseFiles();
  const page = raw => {
    const files = { ...raw, '01-回答の記録.md': withMarkPrints(raw['01-回答の記録.md'], { aaaaaaaaaaaa: { 'ISS-02': deferralPrint(base) } }) };
    return answerPageData(sourcesOf(files), { tier: 3, person: '依頼者', answerImportRecord: answerImportSections(files['01-回答の記録.md']).length ? markRecord(files['01-回答の記録.md']) : null });
  };
  const row = page(base).data.ai.find(entry => entry.id === 'ISS-02');
  assert.ok(row && row.markable && row.heavy && !row.hidden && row.group === DEFERRAL_GROUP, JSON.stringify(row));
  assert.equal(row.text, 'ISS-02は「試作を見て」に決めてよい: 取消の在庫を戻すか');
  assert.ok(!answerPageData(sourcesOf(base), { tier: 3, person: '受注担当' }).data.ai.some(entry => entry.id === 'ISS-02'), '答える人の画面だけに出る');
  // 取り込みの節の印の行（renderImportSection）は ISS-02 を印の行として書く。
  const found = page(base);
  const model = parseRequirementSet(sourcesOf(base));
  const markable = [...found.data.ai].filter(entry => entry.markable);
  const exported = { person: '依頼者', questions: [], marks: markable.map(entry => ({ id: entry.id, heavy: entry.heavy, mark: entry.id === 'ISS-02' ? '○' : null, note: '' })), figures: [], figureNote: '', walks: [], walkNote: '', other: '' };
  const section = renderImportSection({ model, exported, exportSha: 'aaaaaaaaaaaa', sheet: found.sheet, data: { ...found.data, qs: [] }, markable, road: 'file の控え' });
  assert.match(section.text, /\| ISS-02 \| ○ そのとおり \| 依頼者 \|/);
  // ○ の後は画面に出ない。
  const yes = markSection('依頼者', 'aaaaaaaaaaaa', [['ISS-02', '○ そのとおり', { mark: '○' }]]);
  assert.ok(!page(withSections([yes], base)).data.ai.some(entry => entry.id === 'ISS-02'));
  // × は、決める時を作る前に直すまで answer-not-reflected。
  const no = markSection('依頼者', 'aaaaaaaaaaaa', [['ISS-02', '× 違う: 先に決めたい', { mark: '×' }]]);
  const print = { aaaaaaaaaaaa: { 'ISS-02': deferralPrint(base) } };
  assert.ok(judge(withSections([no], base), { markedRows: print }).errors.includes('answer-not-reflected ISS-02'));
  const fixed = baseFiles({ issues: [LIGHT_ISSUE, deferredIssue({ when: '作る前', approval: '止める（在庫）' })] });
  assert.ok(!judge(withSections([no], fixed), { markedRows: print }).errors.includes('answer-not-reflected ISS-02'), '決める時を作る前に直すと反映に数える');
});

test('AC-6: heavy-answer-not-from-screen は閉じた重い未決の決める時を見ない。「決めてよい」の ○ は問いの答えに数えない', () => {
  const closed = baseFiles({ issues: [LIGHT_ISSUE, deferredIssue({ status: '決定（戻す）' })] });
  assert.ok(judge(closed).errors.includes('heavy-answer-not-from-screen ISS-02'), '旧の実装は決める時が試作を見ての閉じた重い未決を見なかった');
  const yes = markSection('依頼者', 'aaaaaaaaaaaa', [['ISS-02', '○ そのとおり', { mark: '○' }]]);
  assert.ok(judge(withSections([yes], closed), { markedRows: { aaaaaaaaaaaa: { 'ISS-02': deferralPrint(closed) } } }).errors.includes('heavy-answer-not-from-screen ISS-02'));
  const answered = markSection('依頼者', 'cccccccccccc', [['ISS-02', 'A: 戻す', { label: 'A' }]]);
  assert.ok(!judge(withSections([answered], closed)).errors.includes('heavy-answer-not-from-screen ISS-02'));
});

test('AC-8: 承認の 1 枚は、回答用紙で伏せていない行の文を、まだ承認できない間も読める。止める数は変わらない', () => {
  // REQ-03 は ISS-03（受注担当が答える、作る前の重い未決。在庫を止める）に結ぶ。依頼者の画面では伏せない（答える人でない）。
  const issue = '| 引当の順 | ISS-03 | 止める（在庫） | 戻せない | 受注担当 | 作る前 | 在庫がずれる | A: 先着 B: 大口 | 受注担当 | — | 作る前 | REQ-03 | 未決 |';
  const files = baseFiles({ issues: [LIGHT_ISSUE, issue], unitExtra: '| 引当の順を決めて引き当てる | REQ-03 | 機能 | 必須 | 合意 | 依頼 | ISS-03 |\n' });
  const views = renderRequirementViews(sourcesOf(files), { tier: 3 });
  const record = JSON.parse(views.get('作った記録.json'));
  const hidden = new Set(record.answerSheets.flatMap(sheet => sheet.hidden));
  const sheet = views.get('承認の1枚-在庫.md');
  assert.match(sheet, /^まだ承認できません。$/m);
  const { blockers } = judge(files);
  assert.ok(sheet.includes(`答えの無い「作り始めるのを止める」未決: ${blockers.stopping.length} 件`));
  // REQ-03 は依頼の行（AI が足した行でない）なので回答用紙に出ず、伏せない。旧の実装は開いた重い未決に結ぶ行をすべて伏せた。
  assert.ok(!hidden.has('REQ-03'));
  assert.ok(sheet.includes('| 引当の順を決めて引き当てる（ISS-03 の答え待ち・AI の仮） | REQ-03 |'), sheet);
  // 回答用紙で伏せた行（受注担当が答える ISS-03 に結ぶ AI の行）は、承認の 1 枚でも伏せる。
  const aiRow = baseFiles({ issues: [LIGHT_ISSUE, issue], unitExtra: '| 引当の順を決めて引き当てる | REQ-03 | 機能 | 必須 | 提案 | AI の提案 | ISS-03 |\n' });
  const aiViews = renderRequirementViews(sourcesOf(aiRow), { tier: 3 });
  assert.ok(JSON.parse(aiViews.get('作った記録.json')).answerSheets.some(entry => entry.hidden.includes('REQ-03')), '前提: 受注担当の用紙で伏せる');
  assert.ok(aiViews.get('承認の1枚-在庫.md').includes('| （答えの後に書きます） | REQ-03 |'));
});

test('AC-9: 質問台帳の Q-NN は、正本の文と出どころの括弧の中では undefined-reference にならず、出どころの括弧の外では今のまま失敗する', () => {
  const ledger = '\n## 確認済みの回答 — 正本の質問台帳\n\n<!-- intake-answers:start -->\n### Q-501 follow-up\n\n質問: 引当の順は\n\n回答: 先着\n<!-- intake-answers:end -->\n';
  const withRow = row => {
    const files = baseFiles({ unitExtra: `${row}\n` });
    return { ...files, '10-在庫.md': `${files['10-在庫.md']}${ledger}` };
  };
  const undefinedOf = files => judge(files).errors.filter(entry => entry.startsWith('undefined-reference'));
  assert.deepEqual(undefinedOf(withRow('| 先着で引き当てる（Q-501） | REQ-03 | 機能 | 必須 | 提案 | AI の提案（Q-501 の答えから） | — |')), [], '文と括弧の中は認める');
  assert.deepEqual(undefinedOf(withRow('| 先着で引き当てる | REQ-03 | 機能 | 必須 | 提案 | Q-501 | — |')), ['undefined-reference Q-501'], '括弧の外は失敗');
  // 台帳に無い Q-NN は今のまま失敗。
  assert.deepEqual(undefinedOf(withRow('| 先着で引き当てる（Q-777） | REQ-03 | 機能 | 必須 | 提案 | AI の提案 | — |')), ['undefined-reference Q-777']);
});

test('AC-10: 「どれでもない（書いた文は無い）」は 1 つの定数で、自由文に「書いた文は無い」を含む答えは未定と見ない', () => {
  assert.equal(NO_TEXT_ANSWER, 'どれでもない（書いた文は無い）');
  assert.equal(IMPORT_WORD, NO_TEXT_ANSWER, '取り込み・点検・intake が同じ定数');
  const open = baseFiles({ issues: [LIGHT_ISSUE, '| 締め | ISS-03 | 止めない | 戻せる | 受注担当 | 作る前 | 遅れる | A: 夕方 B: 昼 | 受注担当 | A | 作る前 | REQ-01 | 未決 |'] });
  const answered = text => judge(withSections([markSection('受注担当', 'cccccccccccc', [['ISS-03', text]])], open)).errors;
  assert.ok(!answered(NO_TEXT_ANSWER).includes('answer-not-reflected ISS-03'), '「どれでもない」は未定');
  assert.ok(answered('前の書いた文は無いので、夕方に締める').includes('answer-not-reflected ISS-03'), '旧の実装は自由文の中の語で未定と見た');
  assert.deepEqual(undecidedAnswers([{ id: 'Q-01', status: 'answered', answer: '分からない' }, { id: 'Q-02', status: 'answered', answer: '先着' }]), ['Q-01']);
});

test('AC-11: 「ほかの人に聞く: X」と答える人が食い違う問いと、止めるにした軽い未決の数が知らせと承認の 1 枚に出る。雛形に注記の書き方がある', async () => {
  const ask = markSection('受注担当', 'cccccccccccc', [['ISS-01', '分からない（ほかの人に聞く: 依頼者）']]);
  const notices = judge(withSections([ask], baseFiles())).notices.filter(entry => entry.code === 'ask-answerer-mismatch');
  assert.deepEqual(notices.map(entry => entry.id), ['ISS-01']);
  const moved = baseFiles({ issues: [LIGHT_ISSUE.replace('| 受注担当 | 試作を見て |', '| 依頼者（受注担当が書き出し cccccccccccc で「ほかの人に聞く」） | 試作を見て |'), deferredIssue()] });
  assert.deepEqual(judge(withSections([ask], moved)).notices.filter(entry => entry.code === 'ask-answerer-mismatch'), [], '答える人を変えれば出ない');

  const lightStop = baseFiles({ issues: [LIGHT_ISSUE.replace('| 止めない |', '| 止める（在庫） |'), deferredIssue()] });
  const judged = judge(lightStop);
  assert.deepEqual(judged.blockers.lightStopping, ['ISS-01']);
  assert.ok(judged.notices.some(entry => entry.code === 'light-issue-stopping' && entry.id === 'ISS-01'));
  assert.ok(renderRequirementViews(sourcesOf(lightStop), { tier: 3 }).get('承認の1枚-在庫.md').includes('承認を止めるにした軽い未決: 1 件（ISS-01。'));
  for (const name of ['open-issues.md', 'examples.md']) {
    const text = await readFile(join(repository, 'harness/templates/requirements-v3', name), 'utf8');
    assert.ok(text.includes('部長（総務担当が書き出し 23dd1033651e で「ほかの人に聞く」）'), name);
  }
  for (const name of ['open-issues.md', 'answers.md']) {
    const text = await readFile(join(repository, 'harness/templates/requirements-v3', name), 'utf8');
    assert.match(text, /道具が重いと判定する物.*か、答えた人が作る前に決めたいと書いた物だけ/, name);
  }
});

test('AC-12: requirements check の結果に、まとまりごとの承認を止める物の ID が一覧ごとに出る（指紋などの内部の値は出さない）', async t => {
  const files = baseFiles({ issues: [LIGHT_ISSUE.replace('| 止めない |', '| 止める（在庫） |'), deferredIssue()] });
  const { dir } = await setDirectory(t, files);
  await writeRequirementViews(dir, { tier: 3 });
  const result = await checkRequirementSet(dir, { tier: 3 });
  const stock = result.approval.find(entry => entry.unit === '在庫');
  assert.deepEqual(stock.stopping, ['ISS-01']);
  assert.deepEqual(stock.laterUnconfirmed, ['ISS-02']);
  assert.deepEqual(stock.lightStopping, ['ISS-01']);
  assert.equal(stock.canApprove, false);
  assert.deepEqual(Object.keys(stock), ['unit', 'canApprove', 'stopping', 'unreadable', 'heavyWithoutScreen', 'unmarkedHeavy', 'laterUnconfirmed', 'importIntegrity', 'lightUnconfirmed', 'lightStopping', 'screenTransitionsMissing', 'emptyScope']);
  // screenTransitionsMissing: 画面があるのに画面の移り変わりの行が 0 の時の画面の ID。この材料に画面は無いので空。
  assert.deepEqual(stock.screenTransitionsMissing, []);
  assert.ok(!JSON.stringify(result.approval).match(/[0-9a-f]{64}/), '指紋を出さない');
  assert.ok(result.approval.some(entry => entry.unit === '出荷'));
  assert.ok(!(await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME)).catch(() => null)), '取り込みの記録は作らない');
  assert.ok(dirname(dir));
});

test('道具が依頼から立てた問いは、前の版の画面の「決めてよい」の ○ だけでは、後で決めてよいと数えない。問いそのものを画面で聞く', () => {
  const issue = deferredIssue().replace('| 取消の在庫を戻すか |', '| 依頼の範囲: 取消の在庫を戻すか（依頼の問い） |');
  const base = baseFiles({ issues: [LIGHT_ISSUE, issue] });
  const files = withSections([markSection('依頼者', 'aaaaaaaaaaaa', [['ISS-02', '○ そのとおり', { mark: '○' }]])], base);
  const judged = judge(files, { markedRows: { aaaaaaaaaaaa: { 'ISS-02': deferralPrint(base) } } });
  assert.deepEqual(ids(judged.blockers.laterUnconfirmed), ['ISS-02']);
  const { data } = answerPageData(judged.sources, { tier: 3, person: '依頼者', answerImportRecord: judged.recordText });
  assert.ok(data.qs.some(question => question.id === 'ISS-02'), '問いそのものが出る');
  assert.ok(!data.ai.some(row => row.id === 'ISS-02'), '印の行は出さない');
});
