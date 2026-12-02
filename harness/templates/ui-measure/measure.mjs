// 正式な画面承認の実測を判定する純関数。依存なし、ESM。
// ブラウザーで集めた数値（要素の矩形・scrollWidth・clientWidth）を受け取り、3 項目それぞれの合否と理由を返す。
//   1. 見出しと入力欄の整列（alignment）: 同じ組の要素の左端の差が許容差以内か。
//   2. 入力文字の見切れ（clipping）: 入力欄の scrollWidth が clientWidth を許容差より超えないか。
//   3. 表の収まり（tableFit）: 表が容器をはみ出さず、容器が表示幅（viewport）の中に収まるか。
// 画面幅・倍率・許容差の値は案件の画面設計で決め、引数で渡す。ここでは値を固定しない。
// ブラウザーを動かす処理は ui-measure.spec.ts（雛形）にあり、この関数はブラウザー無しで試験できる。

/**
 * @typedef {{ left: number, right: number, top?: number, bottom?: number, width?: number, height?: number }} Rect
 * @typedef {{ name: string, elements: { selector: string, rect: Rect | null }[] }} AlignmentGroup
 * @typedef {{ name: string, selector: string, found: boolean, scrollWidth?: number, clientWidth?: number }} InputSample
 * @typedef {{ name: string, allowHorizontalScroll?: boolean,
 *   container: { selector: string, rect: Rect | null, scrollWidth?: number, clientWidth?: number },
 *   table: { selector: string, rect: Rect | null } }} TableSample
 * @typedef {{ viewportWidth: number, alignment?: AlignmentGroup[], inputs?: InputSample[], tables?: TableSample[] }} Measurements
 * @typedef {{ status: "pass" | "fail" | "none", reasons: string[] }} CheckResult
 */

export const CHECKS = Object.freeze({
  alignment: "見出しと入力欄の整列",
  clipping: "入力文字の見切れ",
  tableFit: "表の収まり",
});

function finite(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function tolerance(value, name) {
  if (!finite(value) || value < 0) throw new TypeError(`${name} は 0 以上の数で渡してください: ${JSON.stringify(value)}`);
  return value;
}

function validRect(rect) {
  return Boolean(rect) && finite(rect.left) && finite(rect.right);
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function result(reasons, count) {
  if (count === 0) return { status: "none", reasons: ["対象なし（設定に測る要素が無い）"] };
  return { status: reasons.length ? "fail" : "pass", reasons };
}

/** 見出しと入力欄の整列: 組ごとに、要素の左端の最大と最小の差が許容差以内か。 */
export function judgeAlignment(groups = [], { alignTolerancePx }) {
  const limit = tolerance(alignTolerancePx, "alignTolerancePx");
  const reasons = [];
  for (const group of groups) {
    const elements = group?.elements ?? [];
    if (elements.length < 2) { reasons.push(`${group?.name}: 比べる要素が 2 つ未満`); continue; }
    const missing = elements.filter((element) => !validRect(element?.rect));
    if (missing.length) { reasons.push(`${group.name}: 要素が見つからないか矩形が無い（${missing.map((element) => element?.selector).join("、")}）`); continue; }
    const lefts = elements.map((element) => element.rect.left);
    const gap = Math.max(...lefts) - Math.min(...lefts);
    if (gap > limit) reasons.push(`${group.name}: 左端が ${round(gap)}px ずれている（許容差 ${limit}px）`);
  }
  return result(reasons, groups.length);
}

/** 入力文字の見切れ: 入力欄ごとに、scrollWidth が clientWidth を許容差より超えないか。 */
export function judgeClipping(inputs = [], { overflowTolerancePx }) {
  const limit = tolerance(overflowTolerancePx, "overflowTolerancePx");
  const reasons = [];
  for (const input of inputs) {
    if (!input?.found) { reasons.push(`${input?.name}: 要素が見つからない（${input?.selector}）`); continue; }
    if (!finite(input.scrollWidth) || !finite(input.clientWidth)) { reasons.push(`${input.name}: scrollWidth・clientWidth が無い`); continue; }
    const over = input.scrollWidth - input.clientWidth;
    if (over > limit) reasons.push(`${input.name}: 入力文字が ${round(over)}px 見切れている（scrollWidth ${input.scrollWidth} > clientWidth ${input.clientWidth}、許容差 ${limit}px）`);
  }
  return result(reasons, inputs.length);
}

/** 表の収まり: 表が容器をはみ出さないか（横スクロールを設計で認めた表は除く）、容器が表示幅の中にあるか。 */
export function judgeTableFit(tables = [], viewportWidth, { overflowTolerancePx }) {
  const limit = tolerance(overflowTolerancePx, "overflowTolerancePx");
  const reasons = [];
  for (const table of tables) {
    const container = table?.container;
    if (!validRect(container?.rect)) { reasons.push(`${table?.name}: 容器が見つからない（${container?.selector}）`); continue; }
    if (!validRect(table.table?.rect)) { reasons.push(`${table.name}: 表が見つからない（${table.table?.selector}）`); continue; }
    if (!finite(viewportWidth)) { reasons.push(`${table.name}: 表示幅（viewportWidth）が無い`); continue; }
    if (container.rect.right - viewportWidth > limit || -container.rect.left > limit) reasons.push(`${table.name}: 容器が表示幅 ${viewportWidth}px をはみ出している（左 ${round(container.rect.left)}、右 ${round(container.rect.right)}）`);
    if (table.allowHorizontalScroll) continue;
    const rightOver = table.table.rect.right - container.rect.right;
    const leftOver = container.rect.left - table.table.rect.left;
    if (rightOver > limit || leftOver > limit) reasons.push(`${table.name}: 表が容器を ${round(Math.max(rightOver, leftOver))}px はみ出している（許容差 ${limit}px）`);
    else if (finite(container.scrollWidth) && finite(container.clientWidth) && container.scrollWidth - container.clientWidth > limit) reasons.push(`${table.name}: 容器に横スクロールが出ている（scrollWidth ${container.scrollWidth} > clientWidth ${container.clientWidth}）`);
  }
  return result(reasons, tables.length);
}

/**
 * 3 項目をまとめて判定する。どれかが fail なら全体も不合格。3 項目とも対象なしなら、測っていないので不合格にする。
 * @param {Measurements} measurements
 * @param {{ alignTolerancePx: number, overflowTolerancePx: number }} tolerances 許容差（px、CSS の画素）。案件の画面設計で決める。
 * @returns {{ pass: boolean, checks: { alignment: CheckResult, clipping: CheckResult, tableFit: CheckResult }, reasons: string[] }}
 */
export function judgeMeasurements(measurements, tolerances) {
  if (!measurements || typeof measurements !== "object") throw new TypeError("measurements が無い");
  if (!tolerances || typeof tolerances !== "object") throw new TypeError("許容差（alignTolerancePx・overflowTolerancePx）を渡してください");
  const checks = {
    alignment: judgeAlignment(measurements.alignment ?? [], tolerances),
    clipping: judgeClipping(measurements.inputs ?? [], tolerances),
    tableFit: judgeTableFit(measurements.tables ?? [], measurements.viewportWidth, tolerances),
  };
  const reasons = [];
  for (const [key, check] of Object.entries(checks)) if (check.status === "fail") for (const reason of check.reasons) reasons.push(`${CHECKS[key]}: ${reason}`);
  const measured = Object.values(checks).some((check) => check.status !== "none");
  if (!measured) reasons.push("3 項目とも測る対象が無い（設定を確かめる）");
  return { pass: reasons.length === 0, checks, reasons };
}
