// 形 3 の要件の正本の組の点検（機械が確かめる物）。失敗（errors）と、止めない知らせ（notices）を分けて返す。
// 純粋な関数: ファイルを読まない・書かない。日時・乱数・localeCompare を使わず、並びは決定的。
// 表示が正本と違うこと（表示の作り直しとの比較）と、回答の画面の字数・問いの数は、ここでは見ない（表示を作る道具の側で足す）。
//
// 失敗にする code と判定:
//   duplicate-id               同じ ID の定義が 2 か所以上（モデルの duplicates）
//   undefined-reference        定義の無い ID への参照（モデルの undefinedReferences。変更/ の記録は数えない）
//   form3-grammar              形 3 の文書の形の検査（document-shape.mjs）の error。受入条件の節の外の行頭の ID など
//   undecided-without-issue    表の行のセル（出どころの列を除く）に未定・未確認・確認中・仮の答え・仮定・TBD があるのに、
//                              その行が開いている未決を指していない（未決の文書は見ない）
//   ai-proposal-agreed         要求・業務の決まり・非機能の行で、出どころが AI の提案（か仮定）だけなのに状態が「合意」
//   issue-without-decider      開いている未決に決める人が無い（決める人の列が無い表は答える人で見る）
//   requirement-without-function  機能の要求（種類が機能か、種類の列が無い）を指す機能が無い
//   function-without-requirement  機能が要求を指していない
//   screen-without-function    画面（と帳票・処理・連携）が機能を指していない
//   data-without-function      機能とデータの対応の表で、どの機能も「作」をしないデータ
//   requirement-without-acceptance  要求を指す受入条件が無い（除く物は下の「受入条件をまだ書けない行」）
//   rule-without-acceptance    業務の決まりを（決まり: …）で指す受入条件が無い（除き方は要求と同じ）
//   heavy-issue-not-stopping   開いている未決で、決める時が「試作を見て」「使い始める前」でなく（空・— は作る前と見る）、
//                              重さの理由が blocks-start のほかに 1 つ以上、画面からの答えが無く、承認の列が
//                              「止める（まとまり名…）」か「止める（全部）」として読めない（止めない・空・括弧の無い 止める など）。
//                              または 止める（まとまり名…）が、未決が結ぶまとまりと 1 つも重ならない（影響先を止めない）
//   answer-not-reflected       回答の記録の人の答え（答えた人が AI でない）が決まった答えなのに、結ぶ未決が開いたまま、
//                              または結ぶ例の人の答えが空のまま（下の「反映の点検の範囲」）
//   unknown-unit-in-approval   未決の承認の列のまとまり名が、まとまりに無い
//   unknown-answerer           未決・例・非機能の答える人（と相談先の括弧）が、00-製品 の答える人の表に無い
// 追跡（requirement-* ・ function-* ・ screen-* ・ data-* ・ rule-*）は、段 3 は全部を見る。段 2 は、要求の 2 つと業務の決まりを
// 「重要な要求」（requirementCriticality）とそれにつながる行だけ見る。機能・画面・データの 3 つは、つながる先が無いこと自体が
// 抜けなので、段 2 でも全部を見る。
//
// 知らせ（止めない）の code:
//   unconfirmed-light-assumption  AI が足した軽い行（要求・業務の決まり・非機能は状態が合意・不採用・取り下げでない物、例は人の答えが無い物）
//   issue-after-prototype         開いている未決で、決める時が「試作を見て」
//   model-warning                 モデルの warnings（期待した表・文書が無い）
//   acceptance-pending            受入条件が無いが、下の「受入条件をまだ書けない行」として失敗にしなかった要求・業務の決まり
//   approval-unreadable           開いている未決の承認の列が読めない（重さに関係なく。承認の 1 枚はその未決が及ぶまとまりを止める）
//
// 受入条件をまだ書けない行（acceptancePending）: 状態が合意でなく、行に結ぶ（行が指すか、行を指す）開いている未決のうち、
// (1) 行のまとまりの承認を止める物（承認の列が 止める（全部）か、行のまとまりを含む 止める（…））があるか、
// (2) 未決が結ぶ別の定義が行の直接の隣（行が指す定義か、行を指す定義。目標 G・問い Q は除く）で、その隣が行のまとまりに
//     ある物（行の未決の列だけでつながる、同じまとまりでも行と関係の無い未決は数えない）がある行。
// 行のまとまりは、まとまりの文書の行ならそのまとまり、共有の正本の行は結ぶ要求をたどったまとまり（unitsOf）。
// まとまりが無い行は (1) の 止める（全部）だけで除く。(2) は承認を止めないので、知らせとまとまりの承認の 1 枚に数を出す。
//
// 反映の点検の範囲（answer-not-reflected）: 回答の記録の 1 行が「決まった答え」（空でなく、未定・分からない・未確認を含まない）で、
// 答えた人が AI でない時、(1) 行の未決の列と、ID の列が ISS の時のその未決が、決定（か取り下げ・不採用）になっていること、
// (2) 行のどこかが指す例 EX と、ID の列が EX の時のその例の、人の答えが空・「まだ聞いていない」でないこと、を確かめる。
// 前提の印（○ × ？）の反映は、回答の記録に印の列ができてから足す（今の材料には無い）。答えの中身と正本の文の一致は確かめない。
import { documentFormat } from './document-format.mjs';
import { FORMAT3_DIRECTORY, productDocumentShape } from './document-shape.mjs';
import { compareCodePoints, compareIds, parseRelationCell, parseRespondent } from './requirements-model.mjs';
import { isAiAdded, isFunctionalRequirement, isOpenIssue, issueLinks, issueUnits, issueWeight, requirementKind, rowWeight, unitsOf } from './requirements-weight.mjs';

export const CHECK_ERROR_CODES = Object.freeze([
  'duplicate-id', 'undefined-reference', 'form3-grammar', 'undecided-without-issue', 'ai-proposal-agreed', 'issue-without-decider',
  'requirement-without-function', 'function-without-requirement', 'screen-without-function', 'data-without-function',
  'requirement-without-acceptance', 'rule-without-acceptance', 'heavy-issue-not-stopping', 'answer-not-reflected',
  'unknown-unit-in-approval', 'unknown-answerer',
]);
export const CHECK_NOTICE_CODES = Object.freeze(['unconfirmed-light-assumption', 'issue-after-prototype', 'model-warning', 'acceptance-pending', 'approval-unreadable']);
export const REQUIREMENT_TIERS = Object.freeze([2, 3]);
// 決まっていないことを表す語（表の行のセルで探す）。「未確定」は雛形の空欄の印なので入れない。
export const UNDECIDED_WORDS = /未定|未確認|確認中|仮の答え|仮定|(?<![A-Za-z])TBD(?![A-Za-z])/i;
// 回答の記録の答えが「決まっていない」ことを表す語。
const UNDECIDED_ANSWER = /未定|分からない|わからない|未確認/;
const EMPTY = /^(?:|—|-|–|―|未確定|なし|無し)$/;
const SOURCE_COLUMN = '出どころ';
const SCREEN_ANSWER_COLUMN = '版';
const CLOSED_ROW = /^(?:不採用|取り下げ)/;
const AGREED = '合意';
const SENSITIVE_REQUIREMENT_KIND = /権限|セキュリティ|個人情報|記録|移行/;
const DATA_WRITE = /^(?:作|直|消)$/;
const SCREEN_KINDS = Object.freeze(['UI', 'RP', 'BT', 'IF']);
// 受入条件をまだ書けない行の (2) で、行の直接の隣に数えない種類。
const NOT_NEIGHBOR_KINDS = Object.freeze(['G', 'Q', 'ISS']);

const kindOf = id => id.slice(0, id.indexOf('-'));
const textOf = value => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
const blank = value => { const text = textOf(value); return text === null || EMPTY.test(text); };
const adopted = definition => !CLOSED_ROW.test(definition.status ?? '');

/** 未決に画面からの答えがあるか（回答の記録の行で、版の列が空でなく、答えがあり、未決の列か ID の列がその未決）。 */
export function hasScreenAnswer(model, issueId) {
  return model.answers.some(answer => !blank(answer.columns[SCREEN_ANSWER_COLUMN]) && !blank(answer.answer)
    && (answer.issues.includes(issueId) || answer.id === issueId));
}

// 要求に結ぶ未決（要求の行が指す未決と、要求を指す未決の行）。
function requirementIssues(model, id) {
  const ids = new Set();
  for (const reference of model.definitions[id]?.references ?? []) if (kindOf(reference.id) === 'ISS') ids.add(reference.id);
  for (const entry of model.incoming[id] ?? []) if (kindOf(entry.id) === 'ISS') ids.add(entry.id);
  return [...ids].sort(compareIds).map(issueId => model.issues.find(issue => issue.id === issueId)).filter(Boolean);
}
// 機能がデータを作・直・消するか（機能とデータの対応の表）。
function functionWritesData(model, functionId) {
  return Boolean(model.dataMatrix?.rows.some(row => row.function === functionId && Object.values(row.cells).some(marks => marks.some(mark => DATA_WRITE.test(mark)))));
}

/**
 * 段 2 の追跡で見る「重要な要求」か。理由: must（優先度が必須）、heavy-issue（開いている重い未決か戻せない未決に結ぶ）、
 * data-write（機能とデータの対応で作・直・消をする機能に結ぶ）、sensitive-kind（種類が権限・セキュリティ・個人情報・記録・移行）。
 * @returns {{ critical: boolean, reasons: string[] }}
 */
export function requirementCriticality(model, id) {
  const definition = model.definitions[id];
  if (!definition || definition.kind !== 'REQ') throw new RangeError(`要求の定義が無い: ${id}`);
  const reasons = [];
  if (/^必須/.test(textOf(definition.columns['優先度']) ?? '')) reasons.push('must');
  if (requirementIssues(model, id).some(issue => isOpenIssue(issue) && issueWeight(model, issue.id).heavy)) reasons.push('heavy-issue');
  if ((model.incoming[id] ?? []).some(entry => kindOf(entry.id) === 'FN' && functionWritesData(model, entry.id))) reasons.push('data-write');
  if (SENSITIVE_REQUIREMENT_KIND.test(requirementKind(definition) ?? '')) reasons.push('sensitive-kind');
  return { critical: reasons.length > 0, reasons };
}

/** 未決の承認の列が「止める（全部）」か「止める（まとまり名…）」として読めるか。 */
export const approvalReadable = issue => issue.approval.stops === true && (issue.approval.scope === 'all' || issue.approval.scope === 'units');
/** 未決の承認の列が読めない（止めない でなく、止める（全部）・止める（まとまり名…）でもない。空・括弧の無い 止める など）。 */
export const approvalUnreadable = issue => issue.approval.stops !== false && !approvalReadable(issue);
// 決める時が明示して後回しの物（ほかは、空・— を含めて作る前と見る）。
const DEFERRED_WHEN = /^(?:試作を見て|使い始める前)/;
/** 未決の決める時が作る前か（「試作を見て」「使い始める前」と明示された物だけが後回し。空・— は作る前）。 */
export const decidedBeforeBuild = issue => !DEFERRED_WHEN.test(String(issue.when ?? '').trim());

/**
 * 受入条件を「まだ書けない」と数える行か（先頭のコメントの「受入条件をまだ書けない行」）。
 * @returns {{ stopping: string[], sameUnit: string[] }|null}  除く時は、承認を止める未決と、まとまりに結ぶ止めない未決の ID。除かない時は null。
 */
export function acceptancePending(model, id) {
  const definition = model.definitions[id];
  if (!definition || definition.status === AGREED) return null;
  const rowUnits = definition.unit ? [definition.unit] : unitsOf(model, id);
  // 行の直接の隣（行が指す定義と、行を指す定義。目標・問い・未決は除く）。
  const neighbors = new Set([...definition.references.map(reference => reference.id), ...(model.incoming[id] ?? []).map(entry => entry.id)]
    .filter(other => other !== id && !NOT_NEIGHBOR_KINDS.includes(kindOf(other))));
  const stopping = [], sameUnit = [];
  for (const issue of requirementIssues(model, id)) {
    if (!isOpenIssue(issue)) continue;
    if (approvalReadable(issue) && (issue.approval.scope === 'all' || issue.approval.units.some(unit => rowUnits.includes(unit)))) { stopping.push(issue.id); continue; }
    if (!rowUnits.length) continue;
    // (2) 未決が結ぶ別の定義が行の直接の隣で、その隣が行のまとまりにある時だけ（同じまとまりの、行と関係の無い定義は数えない）。
    const others = issueLinks(model, issue.id).filter(other => other !== id && neighbors.has(other));
    if (others.some(other => unitsOf(model, other).some(unit => rowUnits.includes(unit)))) sameUnit.push(issue.id);
  }
  return stopping.length || sameUnit.length ? { stopping, sameUnit } : null;
}
const pendingDetail = (label, id, pending) => `${label} ${id} の受入条件はまだ無い（未決が決まった時に書く。${[
  pending.stopping.length ? `承認を止める未決: ${pending.stopping.join('、')}` : null,
  pending.sameUnit.length ? `承認を止めない未決: ${pending.sameUnit.join('、')}。この行の受入条件が無いまま、まとまりを承認できる` : null,
].filter(Boolean).join('。')}）`;

function compareEntries(order) {
  const rank = new Map(order.map((code, index) => [code, index]));
  return (a, b) => (rank.get(a.code) - rank.get(b.code))
    || (a.document === b.document ? 0 : a.document === null ? -1 : b.document === null ? 1 : compareCodePoints(a.document, b.document))
    || ((a.line ?? -1) - (b.line ?? -1))
    || (a.id === b.id ? 0 : a.id === null ? -1 : b.id === null ? 1 : compareIds(a.id, b.id))
    || compareCodePoints(a.detail ?? '', b.detail ?? '');
}

/**
 * 正本の組を点検する。
 * @param {{ files: { path: string, text: string }[], model: import('./requirements-model.mjs').RequirementModel, tier: 2|3 }} input
 *   files は正本の組のフォルダーからの相対パスと中身（形の検査に使う）。model は parseRequirementSet(files) の結果。
 * @returns {{ errors: Entry[], notices: Entry[] }}  Entry は { code, document, line, id, detail }（無い物は null）。
 */
export function checkRequirements({ files, model, tier } = {}) {
  if (!REQUIREMENT_TIERS.includes(tier)) throw new RangeError(`点検の段は 2 か 3（受け取った値: ${String(tier)}）。`);
  if (!Array.isArray(files)) throw new TypeError('checkRequirements の files は [{ path, text }] の配列です。');
  if (!model || typeof model !== 'object' || !model.definitions) throw new TypeError('checkRequirements の model は parseRequirementSet の結果です。');
  const errors = [], notices = [];
  const entry = (code, document = null, line = null, id = null, detail = null) => ({ code, document, line, id, detail });
  const fail = (...args) => errors.push(entry(...args));
  const notice = (...args) => notices.push(entry(...args));
  const definitions = Object.values(model.definitions);
  const issueById = new Map(model.issues.map(issue => [issue.id, issue]));
  const partByDocument = new Map(model.documents.map(document => [document.path, document.part]));
  const unitNames = new Set(model.units.map(unit => unit.name));
  const answererNames = new Set(model.answerers.map(answerer => answerer.name));

  // 1. ID の重複と、定義の無い ID への参照。
  for (const duplicate of model.duplicates) {
    const [first, ...rest] = duplicate.places;
    for (const place of rest) fail('duplicate-id', place.document, place.line, duplicate.id, `${duplicate.id} の定義が 2 か所以上（先の定義: ${first.document} の ${first.line} 行目）`);
  }
  for (const reference of model.undefinedReferences) {
    fail('undefined-reference', reference.document, reference.line, reference.id, `定義の無い ID ${reference.id} を指している${reference.column ? `（列: ${reference.column}）` : ''}`);
  }

  // 2. 形 3 の文法（形の検査の error）。
  for (const file of [...files].sort((a, b) => compareCodePoints(String(a.path), String(b.path)))) {
    const path = String(file.path).replaceAll('\\', '/');
    if (documentFormat(file.text) !== 3) continue;
    for (const finding of productDocumentShape(file.text, 'requirements', `${FORMAT3_DIRECTORY}/${path}`)) {
      if (finding.level === 'error') fail('form3-grammar', path, finding.line ?? null, null, `${finding.code}: ${finding.message}`);
    }
  }

  // 3. 決まっていない語があるのに、開いている未決を指していない表の行。
  for (const table of model.tables) {
    if (partByDocument.get(table.document) === '未決') continue;
    for (const row of table.rows) {
      const words = [];
      row.cells.forEach((cell, index) => {
        if (table.header[index] === SOURCE_COLUMN) return;
        const match = UNDECIDED_WORDS.exec(cell);
        if (match) words.push(match[0]);
      });
      if (!words.length) continue;
      const pointsOpenIssue = row.cells.some(cell => parseRelationCell(cell, ['ISS']).some(reference => isOpenIssue(issueById.get(reference.id))));
      if (pointsOpenIssue) continue;
      const idIndex = table.header.findIndex(cell => cell === 'ID' || cell.endsWith('ID'));
      const id = idIndex >= 0 && /^[A-Z]+-\d+$/.test(row.cells[idIndex]) ? row.cells[idIndex] : null;
      fail('undecided-without-issue', table.document, row.line, id, `「${[...new Set(words)].join('」「')}」があるのに、開いている未決（ISS）を指していない: ${row.cells[0]}`);
    }
  }

  // 4. AI の提案だけなのに合意。
  for (const definition of definitions) {
    if (!['REQ', 'BR', 'NF'].includes(definition.kind)) continue;
    if (definition.status === AGREED && isAiAdded(definition.source)) {
      fail('ai-proposal-agreed', definition.document, definition.line, definition.id, `出どころが「${definition.source}」（AI の提案だけ）なのに状態が合意`);
    }
  }

  // 5. 決める人の無い未決。承認の列のまとまり名。
  for (const issue of model.issues) {
    if (isOpenIssue(issue)) {
      const hasDeciderColumn = Object.hasOwn(issue.columns, '決める人');
      const decider = hasDeciderColumn ? issue.decider : issue.answerer.name;
      if (blank(decider)) fail('issue-without-decider', issue.document, issue.line, issue.id, hasDeciderColumn ? '決める人の列が空' : '決める人の列が無く、答える人も空');
    }
    if (issue.approval.scope === 'units') {
      for (const name of issue.approval.units) if (!unitNames.has(name)) fail('unknown-unit-in-approval', issue.document, issue.line, issue.id, `承認の列のまとまり「${name}」が、まとまりと順番の表に無い`);
    }
  }

  // 答える人（未決・例・非機能の行）。
  const respondents = [
    ...model.issues.map(row => ({ id: row.id, document: row.document, line: row.line, respondent: row.answerer })),
    ...model.examples.map(row => ({ id: row.id, document: row.document, line: row.line, respondent: row.answerer })),
    ...definitions.filter(definition => definition.kind === 'NF' && Object.hasOwn(definition.columns, '答える人'))
      .map(definition => ({ id: definition.id, document: definition.document, line: definition.line, respondent: parseRespondent(definition.columns['答える人']) })),
  ];
  for (const { id, document, line, respondent } of respondents) {
    if (respondent.name === null) fail('unknown-answerer', document, line, id, '答える人が空');
    else if (!answererNames.has(respondent.name)) fail('unknown-answerer', document, line, id, `答える人「${respondent.name}」が、答える人の表に無い`);
    for (const name of respondent.consult) if (!answererNames.has(name)) fail('unknown-answerer', document, line, id, `相談先「${name}」が、答える人の表に無い`);
  }

  // 6. 追跡。
  const critical = new Map();
  const isCritical = id => { if (!critical.has(id)) critical.set(id, requirementCriticality(model, id).critical); return critical.get(id); };
  const incomingOf = (id, kind, column) => (model.incoming[id] ?? []).filter(item => kindOf(item.id) === kind && (column === undefined || item.column === column));
  const referencesOf = (definition, kinds) => definition.references.filter(reference => kinds.includes(kindOf(reference.id)) && Object.hasOwn(model.definitions, reference.id));
  for (const definition of definitions) {
    if (definition.kind === 'REQ' && adopted(definition)) {
      if (tier === 2 && !isCritical(definition.id)) continue;
      if (isFunctionalRequirement(definition) && !incomingOf(definition.id, 'FN').length) {
        fail('requirement-without-function', definition.document, definition.line, definition.id, `機能の要求 ${definition.id} を指す機能（FN）が無い`);
      }
      if (!incomingOf(definition.id, 'AC', '要求').length) {
        const pending = acceptancePending(model, definition.id);
        if (pending) notice('acceptance-pending', definition.document, definition.line, definition.id, pendingDetail('要求', definition.id, pending));
        else fail('requirement-without-acceptance', definition.document, definition.line, definition.id, `要求 ${definition.id} を（要求: …）で指す受入条件が無い`);
      }
    }
    if (definition.kind === 'FN' && adopted(definition) && !referencesOf(definition, ['REQ']).length) {
      fail('function-without-requirement', definition.document, definition.line, definition.id, `機能 ${definition.id} が要求（REQ）を指していない`);
    }
    if (SCREEN_KINDS.includes(definition.kind) && adopted(definition) && !referencesOf(definition, ['FN']).length) {
      fail('screen-without-function', definition.document, definition.line, definition.id, `${definition.id} が機能（FN）を指していない`);
    }
    if (definition.kind === 'DATA' && adopted(definition)) {
      const created = model.dataMatrix?.rows.some(row => row.function !== null && (row.cells[definition.id] ?? []).includes('作'));
      if (!created) fail('data-without-function', definition.document, definition.line, definition.id, `どの機能もデータ ${definition.id} を作らない（機能とデータの対応の表に「作」が無い）`);
    }
    if (definition.kind === 'BR' && adopted(definition)) {
      if (tier === 2) {
        const requirements = referencesOf(definition, ['REQ']).map(reference => reference.id);
        if (requirements.length && !requirements.some(isCritical)) continue;
      }
      if (!incomingOf(definition.id, 'AC', '決まり').length) {
        const pending = acceptancePending(model, definition.id);
        if (pending) notice('acceptance-pending', definition.document, definition.line, definition.id, pendingDetail('業務の決まり', definition.id, pending));
        else fail('rule-without-acceptance', definition.document, definition.line, definition.id, `業務の決まり ${definition.id} を（決まり: …）で指す受入条件が無い`);
      }
    }
  }

  // 7. 作る前に決める重い未決が、画面からの答えの無いまま、承認の列が「止める（…）」として読めない。重さの理由のうち
  //    blocks-start は数えない（承認の列から来るので、「止めない」にすると重さが消えて検査をすり抜けるため）。
  //    まとまり名がまとまりに無い 止める（…）は unknown-unit-in-approval で失敗にするので、ここでは数えない。
  //    止める（まとまり名…）と読めても、止めるまとまり（まとまりに有る名だけ）が、未決が結ぶまとまりと 1 つも重ならない時は
  //    影響先を止めないので失敗にする（止める（全部）は重なると見る。未決がどのまとまりにも結ばない時は数えない）。
  for (const issue of model.issues) {
    if (!isOpenIssue(issue) || !decidedBeforeBuild(issue)) continue;
    const reasons = issueWeight(model, issue.id).reasons.filter(reason => reason !== 'blocks-start');
    if (!reasons.length || hasScreenAnswer(model, issue.id)) continue;
    const label = `作る前に決める重い未決（${reasons.join(', ')}。決める時: ${issue.when ?? '空'}）に画面からの答えが無いのに、`;
    if (approvalReadable(issue)) {
      if (issue.approval.scope !== 'units') continue;
      const stoppedUnits = issue.approval.units.filter(name => unitNames.has(name));
      const linkedUnits = issueUnits(model, issue.id);
      if (!stoppedUnits.length || !linkedUnits.length || stoppedUnits.some(name => linkedUnits.includes(name))) continue;
      fail('heavy-issue-not-stopping', issue.document, issue.line, issue.id,
        `${label}承認の列が止めるまとまり（${stoppedUnits.join('、')}）が、未決が結ぶまとまり（${linkedUnits.join('、')}）と重ならない`);
      continue;
    }
    const value = issue.approval.text === '' ? '（空）' : `「${issue.approval.text}」`;
    fail('heavy-issue-not-stopping', issue.document, issue.line, issue.id,
      `${label}承認の列が ${value} で、止める（まとまり名）か止める（全部）として読めない`);
  }

  // 8. 回答の記録の答えの反映（範囲は先頭のコメント）。
  for (const answer of model.answers) {
    if (blank(answer.answer) || /^AI/.test(answer.answeredBy ?? '') || UNDECIDED_ANSWER.test(answer.answer)) continue;
    const document = model.definitions[answer.id]?.document ?? null;
    const issueIds = [...new Set([...answer.issues, ...(kindOf(answer.id) === 'ISS' ? [answer.id] : [])])].sort(compareIds);
    for (const issueId of issueIds) {
      const issue = issueById.get(issueId);
      if (issue && isOpenIssue(issue)) fail('answer-not-reflected', document, answer.line, answer.id, `${answer.id} の決まった答えがあるのに、未決 ${issueId} が開いたまま（状態: ${issue.status ?? '—'}）`);
    }
    const exampleIds = new Set(kindOf(answer.id) === 'EX' ? [answer.id] : []);
    for (const [column, value] of Object.entries(answer.columns)) {
      if (column === 'ID') continue;
      for (const reference of parseRelationCell(value, ['EX'])) exampleIds.add(reference.id);
    }
    for (const exampleId of [...exampleIds].sort(compareIds)) {
      const example = model.examples.find(row => row.id === exampleId);
      if (example && !example.answer.answered) fail('answer-not-reflected', document, answer.line, answer.id, `${answer.id} の決まった答えがあるのに、例 ${exampleId} の人の答えが空のまま`);
    }
  }

  // 知らせ。
  for (const definition of definitions) {
    if (!['REQ', 'BR', 'NF'].includes(definition.kind) || !adopted(definition) || definition.status === AGREED || !isAiAdded(definition.source)) continue;
    if (!rowWeight(model, definition.id).heavy) notice('unconfirmed-light-assumption', definition.document, definition.line, definition.id, `AI が足した軽い行で、人の印が無い（状態: ${definition.status ?? '—'}）`);
  }
  for (const example of model.examples) {
    if (example.answer.answered || !isAiAdded(example.columns[SOURCE_COLUMN])) continue;
    if (!rowWeight(model, example.id).heavy) notice('unconfirmed-light-assumption', example.document, example.line, example.id, 'AI が足した軽い例で、人の答えが無い');
  }
  for (const issue of model.issues) {
    if (isOpenIssue(issue) && issue.when === '試作を見て') notice('issue-after-prototype', issue.document, issue.line, issue.id, `決める時が「試作を見て」: ${issue.title}`);
    if (isOpenIssue(issue) && approvalUnreadable(issue)) {
      const units = issueUnits(model, issue.id);
      notice('approval-unreadable', issue.document, issue.line, issue.id,
        `承認の列が${issue.approval.text === '' ? '空' : `「${issue.approval.text}」`}で、止める（まとまり名）・止める（全部）・止めない のどれとしても読めない。直すまで、${units.length ? `まとまり（${units.join('、')}）` : 'すべてのまとまり'}の承認の 1 枚は承認できない`);
    }
  }
  for (const warning of model.warnings) notice('model-warning', warning.document, null, null, `${warning.code}: ${warning.missing}`);

  errors.sort(compareEntries(CHECK_ERROR_CODES));
  notices.sort(compareEntries(CHECK_NOTICE_CODES));
  return { errors, notices };
}
