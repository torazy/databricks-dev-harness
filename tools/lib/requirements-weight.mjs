// 形 3 の要件の正本のモデル（requirements-model.mjs）から、未決と行の重さを見分ける（最小の判定）。
// 重さは正本の列だけから決める。AI の自己申告（重さの列など）は読まない。純粋な関数で、同じモデルからは同じ答えを返す。
//
// 未決の重さの理由（issueWeight）:
//   irreversible        戻せるかの列が「戻せない」
//   multi-unit          結ぶ行が 2 つ以上のまとまりに及ぶ（共有の正本はまとまりに数えない）
//   business-rule       業務の決まり BR に結ぶ
//   permission-privacy  種類が権限・セキュリティ・個人情報の要求か非機能に結ぶ
//   scope               AI が足した機能の要求に結ぶ
//   blocks-start        承認の列が止める（ほかの理由と違い、AI が書く列から来る。点検は「止めない」の検査でこの理由を使わない）
// 「結ぶ」は 1 段だけ: 未決の行が指す ID と、未決を指す定義の行（表の行と受入条件）。まとまりの文書の、ID の無い表の行
// （状態の移り変わり・業務での使われ方など）が未決を指していれば、そのまとまりにも及ぶと数える。
import { compareCodePoints, compareIds, parseRelationCell } from './requirements-model.mjs';

export const ISSUE_WEIGHT_REASONS = Object.freeze(['irreversible', 'multi-unit', 'business-rule', 'permission-privacy', 'scope', 'blocks-start']);
// 行の重さの理由（rowWeight）。heavy-issue は、例が重い未決（開いている物）に結ぶ時。
export const ROW_WEIGHT_REASONS = Object.freeze(['irreversible', 'business-rule', 'permission-privacy', 'scope', 'heavy-issue']);

const kindOf = id => id.slice(0, id.indexOf('-'));
const textOf = value => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
// 閉じた未決の状態（絵・点検・表示が同じ判定を使う）。
const CLOSED_ISSUE = /^(?:決定|決まった|解決|取り下げ|不採用|対象外)/;
const PERMISSION_KIND = /権限|セキュリティ|個人情報/;
const MIGRATION_KIND = /移行/;
const SCOPE_KIND = /範囲/;

/** 未決が開いているか（状態の列が 決定・決まった・解決・取り下げ・不採用・対象外 で始まらない。状態の列が無ければ開いている）。 */
export function isOpenIssue(issue) {
  return Boolean(issue) && !CLOSED_ISSUE.test(String(issue.status ?? '').trim());
}

/**
 * 出どころが AI の提案か仮定だけか。括弧の中は根拠の注記として見ない（「AI の提案（件数は Q-20）」は AI だけ）。
 * 括弧の外に 依頼 か問い（Q-NN）があれば人の言葉が入っている（「依頼、Q-02。項目は AI の提案」は AI だけではない）。
 */
export function isAiAdded(source) {
  const text = textOf(source);
  if (text === null) return false;
  const outside = text.replace(/[（(][^（）()]*[）)]/g, ' ');
  if (/依頼|(?<![A-Za-z0-9])Q-\d+/.test(outside)) return false;
  return /AI|仮定/.test(outside);
}

// 要求の種類（列が無ければ null）と、非機能の大項目（無ければ種類）。
export const requirementKind = definition => textOf(definition?.columns?.['種類']);
const nonFunctionalKind = definition => textOf(definition?.columns?.['大項目']) ?? textOf(definition?.columns?.['種類']);
/** 機能の要求か（種類の列が無い時は機能として扱う。「非機能」は機能でない）。 */
export const isFunctionalRequirement = definition => { const kind = requirementKind(definition); return kind === null || /^機能/.test(kind); };

// 権限・セキュリティ・個人情報の要求か非機能の行か。
function isPermissionRow(definition) {
  if (!definition) return false;
  if (definition.kind === 'REQ') return PERMISSION_KIND.test(requirementKind(definition) ?? '');
  if (definition.kind === 'NF') return PERMISSION_KIND.test(nonFunctionalKind(definition) ?? '');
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
  if (issue.approval?.stops === true) reasons.add('blocks-start');
  const weight = result(reasons, ISSUE_WEIGHT_REASONS);
  cache.set(issueId, weight);
  return structuredClone(weight);
}

/**
 * 要求・業務の決まり・非機能・例の行の重さ（前提の台帳と承認の 1 枚で、AI が足した行を重い・軽いに分ける）。
 * 業務の決まりはいつも重い。要求は種類が範囲・権限（セキュリティ・個人情報）・移行なら重く、AI が足した機能の要求も重い（範囲）。
 * 非機能は大項目がセキュリティ（権限・個人情報）か移行なら重い。例は業務の決まりに結ぶか、開いている重い未決に結べば重い。
 * ほかの種類の ID は軽い（理由 0）。
 * @param {import('./requirements-model.mjs').RequirementModel} model
 * @param {string} id
 * @returns {{ heavy: boolean, reasons: string[] }}
 */
export function rowWeight(model, id) {
  const definition = model.definitions[id];
  if (!definition) throw new RangeError(`定義の無い ID: ${id}`);
  const reasons = new Set();
  if (definition.kind === 'BR') reasons.add('business-rule');
  if (definition.kind === 'REQ') {
    const kind = requirementKind(definition) ?? '';
    if (PERMISSION_KIND.test(kind)) reasons.add('permission-privacy');
    if (MIGRATION_KIND.test(kind)) reasons.add('irreversible');
    if (SCOPE_KIND.test(kind) || isAiFunctionalRequirement(definition)) reasons.add('scope');
  }
  if (definition.kind === 'NF') {
    const kind = nonFunctionalKind(definition) ?? '';
    if (PERMISSION_KIND.test(kind)) reasons.add('permission-privacy');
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
