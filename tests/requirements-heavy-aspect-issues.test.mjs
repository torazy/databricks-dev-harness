// 重い観点の非機能（権限・機密と出力・監査・法規・保持と削除・費用・配備先と実行の権限）に結ぶ未決の重さと、
// 承認の列・決める時の列だけを書き換えた時の承認の止め、承認の 1 枚の「まだ答えの無い問い」の表の試験。
// 合成の正本の組（まとまり 2 つ）を文字列で作る。ファイルには書かない。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANSWER_IMPORT_RECORD_SCHEMA_VERSION, answerImportSections, approvalBlockers, checkAnswerImports, checkRequirements, convergenceNotices, markRowFingerprint,
} from '../tools/lib/requirements-checks.mjs';
import { parseRequirementSet } from '../tools/lib/requirements-model.mjs';
import { DEFERRAL_GROUP, answerPageData, renderRequirementViews } from '../tools/lib/requirements-views.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS, NON_FUNCTIONAL_ASPECTS, briefChoiceSource, issueWeight } from '../tools/lib/requirements-weight.mjs';
import { withMarkPrints } from './helpers/mark-prints.mjs';

const front = part => `---\ndoc_format: 3\npart: ${part}\nstatus: draft\n---\n\n`;
const ISSUE_HEADER = '| 決めること | 未決ID | 承認 | 戻せるか | 答える人 | 決める時 | 困ること | 候補 | 決める人 | 仮の答え（おすすめ）と理由 | いつまでに | 影響 | 状態 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n';
const MARK_COLUMNS = '| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 | 正本の記号 |\n|---|---|---|---|---|---|---|---|---|---|\n';
const nfId = aspect => `NF-${81 + NON_FUNCTIONAL_ASPECTS.indexOf(aspect)}`;
const BRIEF_VERSION = 'ab'.repeat(32);

// 未決の 1 行。影響の列で、結ぶ行を指す。
const issueRow = ({ id = 'ISS-03', title = '7 年を過ぎた記録の消し方', approval = '止める（在庫）', when = '作る前', link = '—', status = '未決', answerer = '依頼者' } = {}) =>
  `| ${title} | ${id} | ${approval} | 戻せる | ${answerer} | ${when} | 記録が残り続ける | A: 消す B: 残す | ${answerer} | A | 試作の前 | ${link} | ${status} |`;

// 非機能の 12 の観点の行。pointing は 観点 → 未決の列に書く ID。brief は骨子の 1 枚で選んだ答えを入れる観点。
function aspectTable({ pointing = {}, brief = null } = {}) {
  const rows = NON_FUNCTIONAL_ASPECTS.map(aspect => (aspect === brief
    ? `| 見てよい範囲 | ${nfId(aspect)} | ${aspect} | 全員が同じ物を見てよい | 依頼者 | 合意 | ${briefChoiceSource({ date: '2026-12-01', version: BRIEF_VERSION })} | — | ${pointing[aspect] ?? '—'} |`
    : `| ${aspect}の扱い | ${nfId(aspect)} | ${aspect} | 該当なし（合成の試験の材料） | 依頼者 | 合意 | 依頼 | — | ${pointing[aspect] ?? '—'} |`));
  return `| 決めること | 非機能ID | 観点 | 値 | 答える人 | 状態 | 出どころ | 要求 | 未決 |\n|---|---|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`;
}
function baseFiles({ issues = [], pointing = {}, brief = null } = {}) {
  return {
    '02-全体に関わること.md': `${front('全体')}# 全体に関わること\n\n## 非機能\n\n${aspectTable({ pointing, brief })}`,
    '00-製品.md': `${front('製品')}# 試験の製品 — 製品\n\n## 答える人\n\n| 呼び名 | 誰か | 主に読むまとまり |\n|---|---|---|\n| 依頼者 | 社長 | 在庫 |\n| 受注担当 | 注文を受ける人 | 在庫、出荷 |\n\n## まとまりと順番\n\n| 順番 | まとまり | 先に要るもの | 担当 | 未決 |\n|---|---|---|---|---|\n| 1 | 在庫 | — | 受注担当 | — |\n| 2 | 出荷 | 在庫 | 受注担当 | — |\n\n## 目標と測り方\n\n| 目標 | 目標ID | 測り方 | 出どころ | 状態 |\n|---|---|---|---|---|\n| 在庫の引き当ての誤りを無くす | G-01 | 誤りの月の件数 | 依頼 | 合意 |\n`,
    '01-回答の記録.md': `${front('回答の記録')}# 回答の記録\n\n## 答えの原文\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 |\n|---|---|---|---|---|\n| 何を作るか | Q-01 | 在庫の引き当て | 依頼者 | — |\n`,
    '10-在庫.md': `${front('まとまり')}# 在庫\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| 在庫を引き当てる | REQ-01 | 機能 | 必須 | 合意 | 依頼 | — |\n\n## 受入条件\n\n- AC-01: 在庫を引き当てられる（要求: REQ-01）\n`,
    '10-出荷.md': `${front('まとまり')}# 出荷\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| 出荷を登録する | REQ-02 | 機能 | 必須 | 合意 | 依頼 | — |\n\n## 受入条件\n\n- AC-02: 出荷を登録できる（要求: REQ-02）\n`,
    '24-確かめる例.md': `${front('確かめる例')}# 確かめる例\n\n## 例の一覧\n\n| 場面 | 例ID | 答える人 | 種類 | 起きることの候補 | 人の答え | 出どころ | 決まり | 未決 |\n|---|---|---|---|---|---|---|---|---|\n`,
    '30-未決.md': `${front('未決')}# 未決\n\n## 未決の一覧\n\n${ISSUE_HEADER}${issues.join('\n')}\n`,
  };
}
const sourcesOf = files => Object.entries(files).map(([path, text]) => ({ path, text }));
const markSection = (person, exportSha, rows) => `\n## 画面からの取り込み（${person}、版 0123456789ab、書き出し ${exportSha}）\n\n${MARK_COLUMNS}${rows
  .map(([id, answer, { mark = '—', label = '—' } = {}]) => `| 画面の問い | ${id} | ${answer} | ${person} | — | 0123456789ab | ${exportSha} | screen（file の控え） | ${mark} | ${label} |`).join('\n')}\n`;
const withSections = (sections, files) => ({ ...files, '01-回答の記録.md': `${files['01-回答の記録.md']}${sections.join('')}` });
function importRecord(text, briefAgreements = null) {
  return JSON.stringify({
    schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION,
    sections: answerImportSections(text).map(section => {
      const [, person, exportSha] = /（(.+)、版 [0-9a-f]{12}、書き出し ([0-9a-f]{12})）/.exec(section.heading);
      return { document: '01-回答の記録.md', heading: section.heading, exportSha, version: '0123456789ab', answerer: person, route: 'screen（file の控え）', sectionSha256: section.sha256 };
    }),
    ...(briefAgreements ? { briefAgreements } : {}),
  });
}
const JUDGED_CODES = ['answer-not-reflected', 'heavy-answer-not-from-screen', 'heavy-issue-not-stopping', 'heavy-aspect-provisional'];
function judge(raw, { markedRows = {}, unit = '在庫', briefAgreements = null } = {}) {
  const files = { ...raw, '01-回答の記録.md': withMarkPrints(raw['01-回答の記録.md'], markedRows) };
  const sources = sourcesOf(files);
  const model = parseRequirementSet(sources);
  const recordText = answerImportSections(files['01-回答の記録.md']).length || briefAgreements ? importRecord(files['01-回答の記録.md'], briefAgreements) : null;
  const imports = checkAnswerImports({ files: sources, model, recordText });
  const checked = checkRequirements({ files: sources, model, tier: 3, answerImportRecord: recordText });
  const blockers = approvalBlockers({ model, verified: imports.verified, unit });
  const errors = [...checked.errors, ...imports.errors].filter(entry => JUDGED_CODES.includes(entry.code)).map(entry => `${entry.code} ${entry.id ?? '—'}`).sort();
  return { files, model, sources, recordText, errors, blockers, notices: convergenceNotices(model, imports.verified) };
}
const ids = list => list.map(row => row.id);
const weightOf = (files, id = 'ISS-03') => issueWeight(parseRequirementSet(sourcesOf(files)), id);

test('重い観点の非機能に結ぶ開いた未決は、承認の列が「止めない」でも重い（理由は permission-privacy）。6 つの観点それぞれ', () => {
  assert.equal(HEAVY_NON_FUNCTIONAL_ASPECTS.length, 6);
  for (const aspect of HEAVY_NON_FUNCTIONAL_ASPECTS) {
    // 観点の行が未決の列で指す形。
    const pointed = baseFiles({ issues: [issueRow({ approval: '止めない', when: '使い始める前' })], pointing: { [aspect]: 'ISS-03' } });
    assert.deepEqual(weightOf(pointed), { heavy: true, reasons: ['permission-privacy'] }, `${aspect}: 観点の行が指す`);
    // 未決の行が影響の列で観点の行を指す形（結ぶのは 1 段。向きは問わない）。
    const linking = baseFiles({ issues: [issueRow({ approval: '止めない', when: '試作を見て', link: nfId(aspect) })] });
    assert.deepEqual(weightOf(linking), { heavy: true, reasons: ['permission-privacy'] }, `${aspect}: 未決の行が指す`);
    // 承認の列が止めるの時は、承認の列から来る理由が加わるだけ。
    const stopping = baseFiles({ issues: [issueRow({ link: nfId(aspect) })] });
    assert.deepEqual(weightOf(stopping).reasons, ['permission-privacy', 'blocks-start'], `${aspect}: 止める`);
  }
});

test('軽い観点（量・応答など）の非機能に結ぶだけの未決は、今までどおり軽い', () => {
  const light = NON_FUNCTIONAL_ASPECTS.filter(aspect => !HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect));
  assert.equal(light.length, 6);
  for (const aspect of light) {
    const files = baseFiles({ issues: [issueRow({ approval: '止めない', when: '試作を見て', link: nfId(aspect) })], pointing: { [aspect]: 'ISS-03' } });
    assert.deepEqual(weightOf(files), { heavy: false, reasons: [] }, aspect);
    assert.deepEqual(ids(judge(files).blockers.laterUnconfirmed), [], aspect);
    assert.equal(judge(files).blockers.canApprove, true, aspect);
  }
});

test('画面で「分からない」と答えた重い観点の未決は、承認の列と決める時の列だけを書き換えても承認できず、答える人の ○ で外れる', () => {
  const unknown = markSection('依頼者', 'dddddddddddd', [['ISS-03', '分からない']]);
  const pointing = { '保持と削除': 'ISS-03' };
  // 書き換える前: 承認の列が止める。
  const before = judge(withSections([unknown], baseFiles({ issues: [issueRow()], pointing })));
  assert.deepEqual(ids(before.blockers.stopping), ['ISS-03']);
  assert.equal(before.blockers.canApprove, false);
  // 承認の列と決める時の列だけを書き換える（使い始める前・試作を見ての両方）。
  for (const when of ['使い始める前', '試作を見て']) {
    const rewritten = baseFiles({ issues: [issueRow({ approval: '止めない', when })], pointing });
    const after = judge(withSections([unknown], rewritten));
    assert.deepEqual(ids(after.blockers.stopping), [], when);
    assert.deepEqual(ids(after.blockers.laterUnconfirmed), ['ISS-03'], `${when}: 後で決めてよいかの確かめが要る`);
    assert.equal(after.blockers.canApprove, false, `${when}: 列の書き換えだけでは承認できない`);
    // 答える人の画面に「後で決めてよい」の印の行が出る。
    const page = answerPageData(after.sources, { tier: 3, person: '依頼者', answerImportRecord: after.recordText });
    const row = page.data.ai.find(entry => entry.id === 'ISS-03');
    assert.ok(row && row.markable && row.heavy && row.group === DEFERRAL_GROUP, `${when}: ${JSON.stringify(row)}`);
    assert.equal(row.text, `ISS-03は「${when}」に決めてよい: 7 年を過ぎた記録の消し方`);
    assert.ok(!answerPageData(after.sources, { tier: 3, person: '受注担当', answerImportRecord: after.recordText }).data.ai.some(entry => entry.id === 'ISS-03'), '答える人の画面だけに出る');
    // 答える人の ○（今の文の指紋つき）を取り込むと外れる。
    const yes = markSection('依頼者', 'aaaaaaaaaaaa', [['ISS-03', '○ そのとおり', { mark: '○' }]]);
    const print = { aaaaaaaaaaaa: { 'ISS-03': markRowFingerprint(after.model.definitions['ISS-03']) } };
    const confirmed = judge(withSections([unknown, yes], rewritten), { markedRows: print });
    assert.deepEqual(ids(confirmed.blockers.laterUnconfirmed), [], when);
    assert.equal(confirmed.blockers.canApprove, true, when);
    // 答える人でない人の ○ では外れない。
    const other = markSection('受注担当', 'bbbbbbbbbbbb', [['ISS-03', '○ そのとおり', { mark: '○' }]]);
    assert.deepEqual(ids(judge(withSections([unknown, other], rewritten), { markedRows: { bbbbbbbbbbbb: print.aaaaaaaaaaaa } }).blockers.laterUnconfirmed), ['ISS-03'], when);
  }
  // 決める時を作る前のまま、承認の列だけを止めないにした時は、画面の決まった答えが無いので止まる（分からないは答えに数えない）。
  const onlyApproval = judge(withSections([unknown], baseFiles({ issues: [issueRow({ approval: '止めない' })], pointing })));
  assert.deepEqual(ids(onlyApproval.blockers.heavyWithoutScreen), ['ISS-03']);
  assert.equal(onlyApproval.blockers.canApprove, false);
  // 画面の答えが 1 つも無い時は、点検も失敗にする（作る前に決める重い未決が止めるとして読めない）。
  const unasked = judge(baseFiles({ issues: [issueRow({ approval: '止めない' })], pointing }));
  assert.ok(unasked.errors.includes('heavy-issue-not-stopping ISS-03'), unasked.errors.join('、'));
});

test('AI が初めから「止めない」で立てた重い観点の未決も、答える人の確かめが無ければ承認できない', () => {
  const files = baseFiles({ issues: [issueRow({ title: '誰が見たかの記録を残すか', approval: '止めない', when: '試作を見て', link: nfId('監査・法規') })] });
  const judged = judge(files);
  assert.deepEqual(ids(judged.blockers.laterUnconfirmed), ['ISS-03']);
  assert.equal(judged.blockers.canApprove, false);
  // どのまとまりにも結ばない未決なので、どのまとまりの承認も止める。
  assert.deepEqual(ids(judge(files, { unit: '出荷' }).blockers.laterUnconfirmed), ['ISS-03']);
});

// 承認の 1 枚の「まだ答えの無い問い」の節（見出しの件数と、表の行）。
function openQuestions(sheet) {
  const lines = sheet.split('\n');
  const start = lines.findIndex(line => /^## まだ答えの無い問い（\d+ 件）$/.test(line));
  assert.ok(start >= 0, '「まだ答えの無い問い」の節がある');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  const body = lines.slice(start + 1, end < 0 ? lines.length : end);
  const tableLines = body.filter(line => line.startsWith('|'));
  const cells = line => line.split('|').slice(1, -1).map(cell => cell.trim());
  const tables = [];
  for (const line of tableLines) {
    if (/^\|\s*-/.test(line)) continue;
    const row = cells(line);
    if (row.includes('ID')) tables.push({ header: row, rows: [] });
    else tables.at(-1).rows.push(row);
  }
  return { count: Number(/（(\d+) 件）/.exec(lines[start])[1]), tables, body: body.join('\n') };
}

test('承認の 1 枚の「まだ答えの無い問い」は、まとまりに結ばない開いた未決も入れ、1 件ずつ表に出す。件数は表の行の数と合う', () => {
  const files = baseFiles({
    issues: [
      issueRow({ approval: '止めない', when: '使い始める前' }),
      issueRow({ id: 'ISS-04', title: '一覧の並び', approval: '止めない', when: '試作を見て', link: 'REQ-01', answerer: '受注担当' }),
      issueRow({ id: 'ISS-05', title: '画面の色', approval: '止めない', when: '試作を見て', answerer: '受注担当' }),
      issueRow({ id: 'ISS-06', title: '出荷の伝票の形', approval: '止めない', when: '試作を見て', link: 'REQ-02', answerer: '受注担当' }),
      issueRow({ id: 'ISS-07', title: '閉じた問い', approval: '止めない', when: '試作を見て', status: '決定（A）', answerer: '受注担当' }),
    ],
    pointing: { '保持と削除': 'ISS-03' },
  });
  const views = renderRequirementViews(sourcesOf(files), { tier: 3 });
  const sheet = views.get('承認の1枚-在庫.md');
  assert.match(sheet, /まだ承認できません。/);
  const found = openQuestions(sheet);
  const issues = found.tables.find(table => table.header.includes('決める時'));
  assert.ok(issues, found.body);
  assert.deepEqual(issues.header, ['問い', 'ID', '答える人', '決める時', '承認を止めるか']);
  // 在庫に及ぶ物（ISS-04）と、どのまとまりにも結ばない物（ISS-03・ISS-05）。出荷だけの物と閉じた物は入らない。
  assert.deepEqual(issues.rows.map(row => row[1]), ['ISS-03', 'ISS-04', 'ISS-05']);
  assert.deepEqual(issues.rows[0], ['7 年を過ぎた記録の消し方', 'ISS-03', '依頼者', '使い始める前', '止めない（後で決めてよいかを、答える人が確かめるまで承認できません）']);
  assert.deepEqual(issues.rows[1], ['一覧の並び', 'ISS-04', '受注担当', '試作を見て', '止めない']);
  assert.equal(found.count, found.tables.reduce((sum, table) => sum + table.rows.length, 0), '件数が表の行の数と合う');
  assert.equal(found.count, 3);
  // 出荷の 1 枚は、出荷に及ぶ物と、どのまとまりにも結ばない物。
  const other = openQuestions(views.get('承認の1枚-出荷.md'));
  assert.deepEqual(other.tables.find(table => table.header.includes('決める時')).rows.map(row => row[1]), ['ISS-03', 'ISS-05', 'ISS-06']);
  assert.equal(other.count, 3);
  // 承認を止める未決は、止めると出る。
  const stopping = renderRequirementViews(sourcesOf(baseFiles({ issues: [issueRow()], pointing: { '保持と削除': 'ISS-03' } })), { tier: 3 }).get('承認の1枚-在庫.md');
  assert.deepEqual(openQuestions(stopping).tables[0].rows, [['7 年を過ぎた記録の消し方', 'ISS-03', '依頼者', '作る前', '止める（在庫）']]);
});

test('重い観点の行に結ぶ未決は、AI が「決定」「取り下げ」と書いて閉じるだけでは消えない。骨子の 1 枚で答えた権限の行でも同じで、画面の本人の答えで外れる', () => {
  const agreement = [{ id: nfId('権限'), aspect: '権限', value: '全員が同じ物を見てよい', intake: 'IN-01', concern: '見てよい範囲', briefVersion: BRIEF_VERSION, receipt: 'work/approvals/x/requirement-brief.json' }];
  for (const status of ['決定（A。AI が決めた）', '取り下げ']) for (const aspect of ['権限', '費用']) {
    const closed = issueRow({ title: '代わりの人が見てよい範囲', approval: '止めない', status, link: nfId(aspect) });
    const files = baseFiles({ issues: [closed], brief: '権限' });
    const judged = judge(files, { briefAgreements: agreement });
    assert.deepEqual(ids(judged.blockers.heavyWithoutScreen), ['ISS-03'], `${aspect} ${status}`);
    assert.ok(judged.errors.includes('heavy-answer-not-from-screen ISS-03'), judged.errors.join('、'));
    assert.equal(judged.blockers.canApprove, false);
  }
  // 骨子の 1 枚で答えた行だけがあり、その行に結ぶ未決が無い時は、同じ事をもう一度聞かない（記録と合う時）。
  const plain = judge(baseFiles({ brief: '権限' }), { briefAgreements: agreement });
  assert.deepEqual([plain.errors, plain.blockers.canApprove], [[], true]);
  // 開いた未決は、後で決めるなら答える人の確かめが要る。
  const open = judge(baseFiles({ issues: [issueRow({ approval: '止めない', when: '試作を見て', link: nfId('権限') })], brief: '権限' }), { briefAgreements: agreement });
  assert.deepEqual(ids(open.blockers.laterUnconfirmed), ['ISS-03']);
  // 画面の決まった答えがある時は、どの観点でも止めない。
  const answered = markSection('依頼者', 'cccccccccccc', [['ISS-03', 'A: 消す', { label: 'A' }]]);
  const screen = judge(withSections([answered], baseFiles({ issues: [issueRow({ approval: '止めない', status: '決定（消す）', link: nfId('費用') })] })));
  assert.deepEqual(ids(screen.blockers.heavyWithoutScreen), []);
  assert.deepEqual(screen.errors, []);
});
test('道具が重い問いとして立てた未決（重い観点の行が未決の列で指す物）は、止めるにしても「止めるにした軽い未決」に数えない', () => {
  const judged = judge(baseFiles({ issues: [issueRow()], pointing: { '保持と削除': 'ISS-03' } }));
  assert.deepEqual(judged.blockers.lightStopping, []);
  assert.ok(!judged.notices.some(entry => entry.code === 'light-issue-stopping'));
  // 影響の列で重い観点の行を指すだけの未決も、重いので数えない。
  const linked = judge(baseFiles({ issues: [issueRow({ link: nfId('費用') })] }));
  assert.deepEqual(linked.blockers.lightStopping, []);
  // どの重い行にも結ばない未決を止めるにした時は、今までどおり数える。
  const light = judge(baseFiles({ issues: [issueRow({ link: 'REQ-01' })] }));
  assert.deepEqual(light.blockers.lightStopping, ['ISS-03']);
});
