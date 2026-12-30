// 形 3 の要件の正本のモデル（requirements-model.mjs）から、未決と行の重さを見分ける（最小の判定）。
// 重さは正本の列だけから決める。AI の自己申告（重さの列など）は読まない。純粋な関数で、同じモデルからは同じ答えを返す。
//
// 未決の重さの理由（issueWeight）:
//   irreversible        戻せるかの列が「戻せない」
//   multi-unit          結ぶ行が 2 つ以上のまとまりに及ぶ（共有の正本はまとまりに数えない）
//   business-rule       業務の決まり BR に結ぶ
//   permission-privacy  種類が権限・セキュリティ・個人情報の要求か非機能に結ぶ。重い観点（HEAVY_NON_FUNCTIONAL_ASPECTS）の非機能の行に結ぶ
//                       （行の重さ rowWeight と同じ見方。承認の列を「止めない」に書き換えても、この理由は消えない）
//   scope               AI が足した機能の要求に結ぶ（出どころが移行の要求も、AI の側なのでここに入る。行の重さでは移行を別の理由にする）
//   blocks-start        承認の列が止める（ほかの理由と違い、AI が書く列から来る。点検は「止めない」の検査でこの理由を使わない）
// 「結ぶ」は 1 段だけ: 未決の行が指す ID と、未決を指す定義の行（表の行と受入条件）。まとまりの文書の、ID の無い表の行
// （状態の移り変わり・業務での使われ方など）が未決を指していれば、そのまとまりにも及ぶと数える。
import { compareCodePoints, compareIds, parseRelationCell } from './requirements-model.mjs';

export const ISSUE_WEIGHT_REASONS = Object.freeze(['irreversible', 'multi-unit', 'business-rule', 'permission-privacy', 'scope', 'blocks-start']);
// 行の重さの理由（rowWeight）。heavy-issue は、例が重い未決（開いている物）に結ぶ時。
// migration は、出どころが移行（前の文書から AI が書き直した行。isMigrationSource）の機能の要求と業務の決まり。
// 種類の列が移行の要求・非機能（irreversible）や、AI が足した機能の要求（scope）とは別の理由にする。
export const ROW_WEIGHT_REASONS = Object.freeze(['irreversible', 'business-rule', 'permission-privacy', 'scope', 'migration', 'heavy-issue']);

const kindOf = id => id.slice(0, id.indexOf('-'));
const textOf = value => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
// 閉じた未決の状態（絵・点検・表示が同じ判定を使う）。
const CLOSED_ISSUE = /^(?:決定|決まった|解決|取り下げ|不採用|対象外)/;
const PERMISSION_KIND = /権限|セキュリティ|個人情報/;
const MIGRATION_KIND = /移行/;
const SCOPE_KIND = /範囲/;
// 出どころの括弧の外にあれば人の言葉と見る語（依頼か、台帳・回答の記録の問いの ID）。
const HUMAN_SOURCE = /依頼|(?<![A-Za-z0-9])Q-\d+/;

/** 未決が開いているか（状態の列が 決定・決まった・解決・取り下げ・不採用・対象外 で始まらない。状態の列が無ければ開いている）。 */
export function isOpenIssue(issue) {
  return Boolean(issue) && !CLOSED_ISSUE.test(String(issue.status ?? '').trim());
}

/**
 * 出どころが人の言葉を含まないか（AI が足した側か）。括弧の中は根拠の注記として見ない（「AI の提案（件数は Q-20）」は AI だけ）。
 * 括弧の外に 依頼 か問い（Q-NN）がある時だけ人の言葉が入っていると見る（「依頼、Q-02。項目は AI の提案」は AI だけではない）。
 * それ以外（空・「—」・未確定・なし・不明・調査・AI の提案・仮定など）は、人の言葉と見分けられないので AI が足した側
 * （確かめが要る側）に倒す。雛形の初期値「未確定」を書き換え忘れても、確かめの外に出ない。
 * 「依頼」「Q-NN」と書けば人の言葉と見るのは書いた側の申告で、ここでは確かめない（限界）。
 */
export function isAiAdded(source) {
  const text = textOf(source);
  if (text === null) return true;
  const outside = text.replace(/[（(][^（）()]*[）)]/g, ' ');
  return !HUMAN_SOURCE.test(outside);
}

// 移行の道具が書く出どころ「移行（第 N 回の M 行目）」（半角の括弧と、括弧の無い「移行」も含める）。
// 先頭がこの形なら、後ろに続く物（画面の印を反映した時の「。画面の印 0123456789ab」など）があっても移行と見る。
// MIGRATION_SOURCE_PREFIX は先頭の部分だけに当たる（表示の言い換えが、後ろを残すのに使う）。
export const MIGRATION_SOURCE_PREFIX = /^移行(?:[（(][^（）()]*[）)]|(?=$))/;
/**
 * 出どころが移行（既存の要件の文書から形 3 へ移す時に、AI が書き直した行）か。先頭が「移行（…）」か、全体が「移行」で、
 * 括弧の外に人の言葉が無い（isAiAdded が真）時だけ真。
 * 形を見るだけで、書いた側の申告を確かめない（isAiAdded と同じ限界）。
 */
export function isMigrationSource(source) {
  const text = textOf(source);
  return text !== null && MIGRATION_SOURCE_PREFIX.test(text) && isAiAdded(text);
}

// 非機能の観点。雛形（harness/templates/requirements-v3/overall.md の非機能の表の「観点」の列）と
// 点検（requirements-checks.mjs の templateGaps）が同じ一覧を使う。製品に要らない観点も行を消さず「該当なし（理由）」と書く。
export const NON_FUNCTIONAL_ASPECTS = Object.freeze([
  '量', '利用者の数', '応答', '鮮度', '可用性', '運用と障害の知らせ', '権限', '機密と出力', '監査・法規', '保持と削除', '費用', '配備先と実行の権限',
]);
// 重い観点（仮の答えを置かず、未決にして答える人の画面で聞く。AI が足した行は承認の前に画面の印 ○ が要る）。
export const HEAVY_NON_FUNCTIONAL_ASPECTS = Object.freeze(['権限', '機密と出力', '監査・法規', '保持と削除', '費用', '配備先と実行の権限']);
/** 非機能の行の観点（「観点」の列。無ければ null）。 */
export const nonFunctionalAspect = definition => textOf(definition?.columns?.['観点']);

// 要求の種類（列が無ければ null）と、非機能の大項目（無ければ種類）。
export const requirementKind = definition => textOf(definition?.columns?.['種類']);
const nonFunctionalKind = definition => textOf(definition?.columns?.['大項目']) ?? textOf(definition?.columns?.['種類']);
// 非機能の行が重い観点か（権限・セキュリティ・個人情報と同じ permission-privacy の理由で重くする）。
const heavyAspect = definition => HEAVY_NON_FUNCTIONAL_ASPECTS.includes(nonFunctionalAspect(definition) ?? '');
/** 機能の要求か（種類の列が無い時は機能として扱う。「非機能」は機能でない）。 */
export const isFunctionalRequirement = definition => { const kind = requirementKind(definition); return kind === null || /^機能/.test(kind); };

// 権限・セキュリティ・個人情報の要求か非機能の行か。非機能は、種類・大項目の列に加えて、観点の列が重い観点の行も数える
// （今の雛形の非機能の表は種類・大項目の列を持たず、観点の列だけを持つ。行の重さ rowWeight と同じ見方にする）。
function isPermissionRow(definition) {
  if (!definition) return false;
  if (definition.kind === 'REQ') return PERMISSION_KIND.test(requirementKind(definition) ?? '');
  if (definition.kind === 'NF') return PERMISSION_KIND.test(nonFunctionalKind(definition) ?? '') || heavyAspect(definition);
  return false;
}
// AI が足した機能の要求か。
const isAiFunctionalRequirement = definition => definition?.kind === 'REQ' && isAiAdded(definition.source) && isFunctionalRequirement(definition);

// まとまりを持たない（共有の正本の）定義から、まとまりをたどる向き。
const UPSTREAM = Object.freeze({ BR: ['REQ'], NF: ['REQ'], FN: ['REQ'], UI: ['FN'], RP: ['FN'], BT: ['FN'], IF: ['FN'], EX: ['BR', 'REQ', 'NF'] });
const UNIT_DEPTH = 4;

function orderUnits(model, names) {
  const order = new Map(model.units.map((unit, index) => [unit.name, index]));
  return [...names].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity) || compareCodePoints(a, b));
}

/**
 * ID の行が属するまとまり（まとまりの文書の定義ならそのまとまり。共有の正本の定義は、要求・機能を上流へたどる）。
 * 目標・データ・未決・問いは、どのまとまりにも数えない。並びはまとまりの順。
 */
export function unitsOf(model, id) {
  const found = new Set(), seen = new Set();
  const visit = (current, depth) => {
    if (seen.has(current) || depth > UNIT_DEPTH) return;
    seen.add(current);
    const definition = model.definitions[current];
    if (!definition) return;
    if (definition.unit) { found.add(definition.unit); return; }
    const upstream = UPSTREAM[definition.kind];
    if (!upstream) return;
    for (const reference of definition.references) if (upstream.includes(kindOf(reference.id))) visit(reference.id, depth + 1);
  };
  visit(id, 0);
  return orderUnits(model, found);
}

/** 未決に 1 段で結ぶ定義の ID（未決の行が指す ID と、未決を指す定義。未決どうしは除く）。ID の順。 */
export function issueLinks(model, issueId) {
  const ids = new Set();
  const own = model.definitions[issueId];
  if (own) for (const reference of own.references) if (kindOf(reference.id) !== 'ISS' && Object.hasOwn(model.definitions, reference.id)) ids.add(reference.id);
  for (const entry of model.incoming[issueId] ?? []) if (kindOf(entry.id) !== 'ISS') ids.add(entry.id);
  return [...ids].sort(compareIds);
}

/** 未決が及ぶまとまり（結ぶ定義のまとまりと、未決を指す、まとまりの文書の表の行のまとまり）。並びはまとまりの順。 */
export function issueUnits(model, issueId) {
  const found = new Set();
  for (const id of issueLinks(model, issueId)) for (const unit of unitsOf(model, id)) found.add(unit);
  const unitByDocument = new Map(model.documents.filter(document => document.unit).map(document => [document.path, document.unit]));
  for (const table of model.tables) {
    const unit = unitByDocument.get(table.document);
    if (!unit || found.has(unit)) continue;
    if (table.rows.some(row => row.cells.some(cell => parseRelationCell(cell, ['ISS']).some(reference => reference.id === issueId)))) found.add(unit);
  }
  return orderUnits(model, found);
}

// 依頼の作成・展開の道具が立てる未決の行の文の印（行を立てるのは intake-issues.mjs）。依頼の問いの行は「（依頼の問い）」、
// 非機能の観点の行は「（非機能の観点）」、骨子の合意で「分からない」とした項目の行は「（骨子の未決）」を文の末尾に持つ。
export const INTAKE_QUESTION_MARK = '（依頼の問い）';
export const INTAKE_ASPECT_MARK = '（非機能の観点）';
export const BRIEF_UNKNOWN_MARK = '（骨子の未決）';
/** 直しのある骨子の合意の後に、展開（intake expand）が、合意した骨子と直した骨子の違い 1 つずつに立てた未決の行の文の末尾の印。 */
export const BRIEF_AMEND_MARK = '（骨子の直し）';
/** 展開が立てる、非機能の観点の問いの題の頭（「非機能の観点「X」: 」）。 */
export const intakeAspectTitlePrefix = aspect => `非機能の観点「${aspect}」: `;
const ASPECT_TITLE_PREFIX = new RegExp(`^${intakeAspectTitlePrefix('[^」]*')}`);
const ASPECT_TITLE_NAME = new RegExp(`^${intakeAspectTitlePrefix('([^」]*)')}`);
/** 題の頭が言う非機能の観点の名前（「非機能の観点「X」: 」で始まる題の X。その形でなければ null）。 */
export const intakeTitleAspect = title => ASPECT_TITLE_NAME.exec(String(title ?? '').trim())?.[1] ?? null;
/** 道具が題の終わりに付ける印（画面では見せない）。 */
// 新しく聞く人の問い（答える人の表に、依頼した人の知らない名前が足された時に、その人に聞いてよいかを依頼した人に聞く未決）の題の終わりの印。
export const NEW_ANSWERER_MARK = '（新しく聞く人）';
export const TOOL_TITLE_MARKS = Object.freeze([INTAKE_QUESTION_MARK, INTAKE_ASPECT_MARK, BRIEF_UNKNOWN_MARK, BRIEF_AMEND_MARK, NEW_ANSWERER_MARK]);
const REQUEST_TITLE_MARKS = Object.freeze([INTAKE_QUESTION_MARK, INTAKE_ASPECT_MARK, BRIEF_UNKNOWN_MARK, BRIEF_AMEND_MARK]);
/** 道具が依頼から立てた、人に聞く問いの未決か（依頼の問い・非機能の観点・骨子の未決・骨子の直し。題の終わりの印で見分ける）。 */
export const isRequestRaisedIssue = issue => REQUEST_TITLE_MARKS.some(mark => String(issue?.title ?? '').trim().endsWith(mark));
/** 骨子の直しの問い（題の終わりが骨子の直しの印）か。 */
export const isBriefAmendTitle = title => String(title ?? '').trim().endsWith(BRIEF_AMEND_MARK);
/**
 * `前置き【名前】値【名前】値…` の形の文を、前置きと、名前と値の並びに分ける（印の名前は決めない）。印が無ければ parts は空。
 * @param {string} text
 * @returns {{ lead: string, parts: { name: string, value: string }[] }}
 */
export function markedParts(text) {
  const value = String(text ?? '');
  const first = value.indexOf('【');
  if (first < 0) return { lead: value.trim(), parts: [] };
  const parts = [...value.slice(first).matchAll(/【([^【】]+)】([^【]*)/g)].map(match => ({ name: match[1].trim(), value: match[2].trim() }));
  return { lead: value.slice(0, first).trim(), parts };
}
/**
 * 答える人に見せる時の、問いの題。道具の内輪の印（終わりの印と、非機能の観点の問いの頭）を外す。正本の行・指紋・照合に使う文は変えない
 * （見せる時だけ、この関数を通す）。頭を外すのは、終わりが非機能の観点の印の題だけ。
 */
export function shownQuestionTitle(title) {
  const text = String(title ?? '').trim();
  const mark = TOOL_TITLE_MARKS.find(entry => text.endsWith(entry));
  if (!mark) return text;
  const body = text.slice(0, -mark.length).trim();
  return mark === INTAKE_ASPECT_MARK ? body.replace(ASPECT_TITLE_PREFIX, '') : body;
}
// 骨子の 1 枚の気になった点に付けられる印（非機能の重い観点の名前。今は「権限」だけ）。印の付いた点に人が選んだ答えは、展開が
// 02-全体に関わること のその観点の行に入れる（同じ問いを、展開の後の未決でもう 1 回聞かない）。
export const BRIEF_CONCERN_ASPECTS = Object.freeze(['権限']);
// 展開が、骨子の合意で人が選んだ答えを観点の行に入れた時の、出どころの文の印。この印を持つ重い観点の行は、点検が骨子の合意の記録
// （取り込みの記録の briefAgreements。展開が書く）と照らし、合わなければ承認を止める（出どころにこう書いただけの行は通らない）。
export const BRIEF_CHOICE_SOURCE_MARK = '骨子の 1 枚で選んだ答え';
/** 骨子の合意で人が選んだ答えの行の出どころ（版は骨子の合意の版の先頭 16 字）。 */
export const briefChoiceSource = ({ date, version }) => `依頼した人が${BRIEF_CHOICE_SOURCE_MARK}（骨子の合意 ${date}。版 ${String(version).slice(0, 16)}）`;
/**
 * 骨子の 1 枚で人が選んだ答えを、観点の行の値にする文。人が補足を書いた時は「選んだ文（補足: 人の言葉）」にする（補足を落とさない）。
 * 展開（行と記録に書く）と依頼の承認（受領証の答えと照らす）が同じこの形を使う。表を壊す字（改行・縦棒）は 1 行の文に直す。
 */
export function briefChoiceValue(label, note = null) {
  const line = text => String(text ?? '').replace(/\r\n|[\r\n]/g, ' ').replaceAll('|', '／').replace(/\s+/g, ' ').trim();
  const extra = line(note);
  return extra ? `${line(label)}（補足: ${extra}）` : line(label);
}
// 重い依頼の問い（仮の答えを置かず、道具が承認を止める未決にする）と、その行の文の先頭の名前。
export const INTAKE_HEAVY_QUESTION_LABELS = Object.freeze({ 'Q-01': '依頼の目的', 'Q-02': '依頼の範囲' });

/**
 * 道具が重い問いとして立てた未決か（承認を止めるのは道具の決まりで、AI が止めを増やした物ではない）。次のどれか:
 * - 非機能の重い観点（HEAVY_NON_FUNCTIONAL_ASPECTS）の行が「未決」の列で指している（この形は、重さ issueWeight でも
 *   permission-privacy の理由で重い。重さの側は、未決の行が影響の列などで観点の行を指す向きも数える）
 * - 行の文が骨子の未決の印か、骨子の直しの印で終わる
 * - 行の文が重い依頼の問いの名前で始まり、依頼の問いの印で終わる
 * 重さ（issueWeight）と、止める・止めないの判定には使わない。「止めるにした軽い未決」の数からこの未決を除く時だけ使う
 * （骨子の未決と重い依頼の問いは、結ぶ行からは重さが出ないので、行の文の印で見分ける）。
 * @param {import('./requirements-model.mjs').RequirementModel} model
 * @param {{ id: string, title?: string|null }} issue
 */
export function isToolRaisedHeavyIssue(model, issue) {
  if ((model.incoming[issue.id] ?? []).some(entry => entry.column === '未決' && model.definitions[entry.id]?.kind === 'NF' && heavyAspect(model.definitions[entry.id]))) return true;
  const title = String(issue.title ?? '').trim();
  if (title.endsWith(BRIEF_UNKNOWN_MARK) || title.endsWith(BRIEF_AMEND_MARK)) return true;
  return title.endsWith(INTAKE_QUESTION_MARK) && Object.values(INTAKE_HEAVY_QUESTION_LABELS).some(label => title.startsWith(`${label}: `));
}

const issueCache = new WeakMap();
const result = (reasons, order) => {
  const sorted = order.filter(code => reasons.has(code));
  return { heavy: sorted.length > 0, reasons: sorted };
};

/**
 * 未決の重さ。理由の code は ISSUE_WEIGHT_REASONS の順。
 * @param {import('./requirements-model.mjs').RequirementModel} model
 * @param {string} issueId
 * @returns {{ heavy: boolean, reasons: string[] }}
 */
export function issueWeight(model, issueId) {
  if (!issueCache.has(model)) issueCache.set(model, new Map());
  const cache = issueCache.get(model);
  if (cache.has(issueId)) return structuredClone(cache.get(issueId));
  const issue = model.issues.find(row => row.id === issueId);
  if (!issue) throw new RangeError(`未決の一覧に ${issueId} が無い。`);
  const reasons = new Set();
  if (/^戻せない/.test(issue.reversible ?? '')) reasons.add('irreversible');
  if (issueUnits(model, issueId).length >= 2) reasons.add('multi-unit');
  const links = issueLinks(model, issueId).map(id => model.definitions[id]);
  if (links.some(definition => definition.kind === 'BR')) reasons.add('business-rule');
  if (links.some(isPermissionRow)) reasons.add('permission-privacy');
  if (links.some(isAiFunctionalRequirement)) reasons.add('scope');
  // 骨子の直しの問い（頼んだ直しの前と後のどちらで作るか）は、何を作るかを決めるので、承認の列に何が書いてあっても重い
  // （列を「止めない」に書き換えただけで軽い問いになり、AI のおすすめで済ませられる形を作らない）。
  if (isBriefAmendTitle(issue.title)) reasons.add('scope');
  if (issue.approval?.stops === true) reasons.add('blocks-start');
  const weight = result(reasons, ISSUE_WEIGHT_REASONS);
  cache.set(issueId, weight);
  return structuredClone(weight);
}

/**
 * 要求・業務の決まり・非機能・例の行の重さ（前提の台帳と承認の 1 枚で、AI が足した行を重い・軽いに分ける）。
 * 業務の決まりはいつも重い。要求は種類が範囲・権限（セキュリティ・個人情報）・移行なら重く、AI が足した機能の要求も重い（範囲）。
 * 出どころが移行の機能の要求は、範囲ではなく移行（migration）の理由で重い。出どころが移行の業務の決まりは、業務の決まりに移行の理由を添える。
 * 非機能は大項目がセキュリティ（権限・個人情報）か移行なら重い（出どころが移行でも、それだけでは重くしない）。観点が重い観点
 * （HEAVY_NON_FUNCTIONAL_ASPECTS）の非機能も permission-privacy の理由で重い。
 * 例は業務の決まりに結ぶか、開いている重い未決に結べば重い。ほかの種類の ID は軽い（理由 0）。
 * @param {import('./requirements-model.mjs').RequirementModel} model
 * @param {string} id
 * @returns {{ heavy: boolean, reasons: string[] }}
 */
export function rowWeight(model, id) {
  const definition = model.definitions[id];
  if (!definition) throw new RangeError(`定義の無い ID: ${id}`);
  const reasons = new Set();
  const migrated = isMigrationSource(definition.source);
  if (definition.kind === 'BR') {
    reasons.add('business-rule');
    if (migrated) reasons.add('migration');
  }
  if (definition.kind === 'REQ') {
    const kind = requirementKind(definition) ?? '';
    if (PERMISSION_KIND.test(kind)) reasons.add('permission-privacy');
    if (MIGRATION_KIND.test(kind)) reasons.add('irreversible');
    if (SCOPE_KIND.test(kind) || (isAiFunctionalRequirement(definition) && !migrated)) reasons.add('scope');
    if (migrated && isFunctionalRequirement(definition)) reasons.add('migration');
  }
  if (definition.kind === 'NF') {
    const kind = nonFunctionalKind(definition) ?? '';
    if (PERMISSION_KIND.test(kind) || heavyAspect(definition)) reasons.add('permission-privacy');
    if (MIGRATION_KIND.test(kind)) reasons.add('irreversible');
  }
  if (definition.kind === 'EX') {
    const example = model.examples.find(row => row.id === id);
    const rules = example ? example.rules : definition.references.map(reference => reference.id);
    if (rules.some(rule => kindOf(rule) === 'BR')) reasons.add('business-rule');
    const issues = example ? example.issues : [];
    if (issues.some(issueId => {
      const issue = model.issues.find(row => row.id === issueId);
      return isOpenIssue(issue) && issueWeight(model, issueId).heavy;
    })) reasons.add('heavy-issue');
  }
  return result(reasons, ROW_WEIGHT_REASONS);
}
