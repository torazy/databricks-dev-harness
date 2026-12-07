// 形 3 の要件の、まとまりごとの承認（止める物の確かめと、共有の正本の取り出しの固定と、承認の後の要確認）。ファイルを読む薄い層。
// 止める物の数え方は requirements-checks.mjs の approvalBlockers（純粋な関数）にある。ここは正本の組と取り込みの記録を読んで渡す。
//
// - requirementApprovalStatus: 案件の根とまとまりの文書のパスから、承認を止める物を返す。回答の記録の画面からの取り込みの節が
//   取り込みの記録と合わない（answer-import-changed・answer-import-unrecorded・answer-import-missing）時も止める。
//   表示/ の一致など、点検の全件は求めない（点検は harness check と requirements check の仕事）。
// - requirementScopeDigest: まとまりの ID から関係をたどった共有の正本の行（extractRequirementScope。回答の記録と変更は除く）を
//   決まった形の JSON にして sha256 を取る。まとまりの文書のファイル全体は受領証の artifactHashes に入るので、ここには入れない。
//   共有の正本のファイル全体は固定しない（ほかのまとまりの行を直しても、この承認は古くならない）。
// - unitRowsDigest: まとまりの文書の中の行（表の行と受入条件）の ID ごとの指紋。承認の受領証の requirementScopes の unitRows に書き、
//   承認の後にまとまりの文書の要求・決まり・受入条件を直した時も、変わった ID・下流・変更の記録の照合を出せるようにする。
// - approvalScopeStatus: product-intent の受領証の requirementScopes を今の正本から作り直して比べ、要確認かを返す。
//   変わった ID の下流（scopeChangeReview の needsReview）と、変更の記録に書かれていない変わった ID（unrecorded）も返す。
//   unitRows の無い受領証（まとまりの文書の行を固定する前の物）は、共有の正本の行だけで比べる。
// - previousApprovalScopeStatus: 承認を取り直す時に、前の受領証（取り消された物も）の requirementScopes と今の正本を同じ比べ方で比べる
//   （intake approve が、変更の記録に無い変わった ID が残れば断る）。
// - approvalScopeErrors: 案件の work/approvals の承認ごとに approvalScopeStatus を呼び、要確認を requirements check の失敗
//   （approval-scope-changed）の形で返す。表示/ と 点検の結果.md には入れない。
// 承認の 1 枚（requirements-views.mjs）も、承認できるかと数を同じ approvalBlockers と IMPORT_INTEGRITY_CODES で数える。
//
// このモジュールは requirements-views.mjs（読み込みの時に HTML の雛形を読む）を静的に読む。hook から静的に読まれるモジュール
// （verdict.mjs）は、このモジュールを関数の中で import() する。
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ANSWER_IMPORT_RECORD_NAME, IMPORT_INTEGRITY_CODES, approvalBlockers, checkAnswerImports } from './requirements-checks.mjs';
import { REQUIREMENTS_SET_FILES } from './product-documents.mjs';
import { compareCodePoints, compareIds, downstreamOf, parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { APPROVAL_SCOPE_ERROR_CODE, compareApprovalSheet, extractRequirementScope, writeRequirementViews } from './requirements-views.mjs';
import { VIEW_DIRECTORY_NAME } from './requirements-model.mjs';
import { exists, pathInside } from './shared.mjs';

export const REQUIREMENT_SET_DIRECTORY = 'docs/product/requirements';
export const SCOPE_METHOD = 'requirements-scope/1';
// 承認を止める、取り込みの照合の失敗（正本は requirements-checks.mjs。承認の 1 枚も同じ物を数える）。
export { IMPORT_INTEGRITY_CODES };
// 取り出しに入れない共有の正本の部分（追記だけの回答の記録と、変更の記録）。
const EXCLUDED_PARTS = Object.freeze(['回答の記録', '変更']);
// まとまりの文書の置き場所: docs/product/requirements/ の直下の .md のうち、共有の正本（REQUIREMENTS_SET_FILES）でない物。
// 新しく作るまとまりは 10-<機能名>.md、既存の要件定義を形 3 へ移した物は元のパスのまま（例 受注.md）。
// 承認の受領証の schema（harness/schemas/approval.schema.json の requirementScopes の unit）も同じ形にそろえる。
const UNIT_DOCUMENT_PLACE = /^docs\/product\/requirements\/[^/]+\.md$/;
const SHARED_DOCUMENTS = new Set(REQUIREMENTS_SET_FILES);
const ID_KEY = /^[A-Z]+-\d+$/;

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const normalizePath = path => String(path ?? '').replaceAll('\\', '/').replace(/^\.\//, '');

/** 案件の根からのパスが、形 3 のまとまりの文書の置き場所（docs/product/requirements/ の直下の .md で、共有の正本の名前でない物）か。 */
export const isUnitDocumentPath = path => { const normalized = normalizePath(path); return UNIT_DOCUMENT_PLACE.test(normalized) && !SHARED_DOCUMENTS.has(normalized); };

// 正本の組のフォルダーからの相対パス（docs/product/requirements/ を外す）。
function setRelative(unitPath) {
  const path = normalizePath(unitPath);
  const prefix = `${REQUIREMENT_SET_DIRECTORY}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function unitOf(model, unitPath) {
  const relative = setRelative(unitPath);
  const unit = model.units.find(entry => entry.path === relative);
  if (!unit) throw new Error(`まとまりの文書 ${REQUIREMENT_SET_DIRECTORY}/${relative} が、正本の組のまとまり（front matter の part: まとまり）に無い。`);
  return unit;
}

async function readImportRecordText(dir) {
  try { return await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function readSet(root) {
  const dir = pathInside(root, REQUIREMENT_SET_DIRECTORY);
  if (!await exists(dir)) throw new Error(`要件の正本の組（${REQUIREMENT_SET_DIRECTORY}）がありません。`);
  const sources = await readRequirementSources(dir);
  return { dir, sources, model: parseRequirementSet(sources) };
}

/**
 * まとまり 1 つの承認を止める物。
 * @param {string} root  案件の根
 * @param {string} unitPath  まとまりの文書のパス（案件の根から。正本の組のフォルダーからでもよい）
 * @returns {Promise<{ unit: string, path: string, canApprove: boolean, stopping: object[], unreadable: object[], heavyWithoutScreen: object[],
 *   unmarkedHeavy: object[], lightUnconfirmed: string[], importErrors: object[], reasons: string[] }>}
 */
export async function requirementApprovalStatus(root, unitPath) {
  const { dir, sources, model } = await readSet(root);
  const unit = unitOf(model, unitPath);
  const imports = checkAnswerImports({ files: sources, model, recordText: await readImportRecordText(dir) });
  const importErrors = imports.errors.filter(error => IMPORT_INTEGRITY_CODES.includes(error.code));
  const blockers = approvalBlockers({ model, verified: imports.verified, unit: unit.name });
  const list = rows => rows.map(row => row.id).join('、');
  const reasons = [
    blockers.stopping.length ? `承認を止める未決 ${blockers.stopping.length} 件（${list(blockers.stopping)}）` : null,
    blockers.unreadable.length ? `承認の列が読めない未決 ${blockers.unreadable.length} 件（${list(blockers.unreadable)}）` : null,
    blockers.heavyWithoutScreen.length ? `画面からの答えが無い重い問い ${blockers.heavyWithoutScreen.length} 件（${list(blockers.heavyWithoutScreen)}）` : null,
    blockers.unmarkedHeavy.length ? `印の無い重い前提 ${blockers.unmarkedHeavy.length} 件（${list(blockers.unmarkedHeavy)}）` : null,
    blockers.laterUnconfirmed.length ? `後で決めてよいかを確かめていない重い問い ${blockers.laterUnconfirmed.length} 件（${list(blockers.laterUnconfirmed)}）` : null,
    importErrors.length ? `回答の記録の取り込みの照合の失敗 ${importErrors.length} 件（${[...new Set(importErrors.map(error => error.code))].join('、')}）` : null,
  ].filter(Boolean);
  // 理由ごとの次の手（同じ手は 1 回だけ）。
  const nextSteps = [...new Set([
    blockers.stopping.length || blockers.heavyWithoutScreen.length || blockers.unmarkedHeavy.length ? NEXT_STEPS.screen : null,
    blockers.laterUnconfirmed.length ? NEXT_STEPS.deferral : null,
    blockers.unreadable.length ? NEXT_STEPS.unreadable : null,
    importErrors.length ? NEXT_STEPS.importIntegrity : null,
  ].filter(Boolean))];
  return {
    ...blockers, path: `${REQUIREMENT_SET_DIRECTORY}/${unit.path}`, importErrors, reasons, nextSteps,
    canApprove: blockers.canApprove && !importErrors.length,
  };
}

/**
 * まとまり 1 つの承認の 1 枚が、今の正本から作った物と同じか（無いか違えば intake approve は断る）。
 * @returns {Promise<{ unit: string, path: string, state: 'same'|'missing'|'stale' }>}  path は案件の根からの相対パス。
 */
export async function approvalSheetFreshness(root, unitPath, { tier } = {}) {
  const { dir, model } = await readSet(root);
  const unit = unitOf(model, unitPath);
  const result = await compareApprovalSheet(dir, unit.name, { tier });
  return { unit: unit.name, path: `${REQUIREMENT_SET_DIRECTORY}/${VIEW_DIRECTORY_NAME}/${result.path ?? `承認の1枚-${unit.name}.md`}`, state: result.state === 'no-unit' ? 'missing' : result.state };
}

/** 正本の組の表示/ を作り直す（intake の answer・question add・approve がまとまりの文書を書いた後に呼ぶ。取り込みと同じ）。 */
export async function refreshRequirementViews(root, { tier } = {}) {
  const dir = pathInside(root, REQUIREMENT_SET_DIRECTORY);
  if (!await exists(dir)) return null;
  return writeRequirementViews(dir, { tier });
}

// 承認が止まった時の、理由ごとの次の手（承認のコマンドの断りの文に出す）。
export const NEXT_STEPS = Object.freeze({
  // 止める未決・画面の答えの無い重い問い・印の無い重い前提
  screen: '回答の画面を作り直して（requirements views --tier 2|3 --write）答える人に渡し、答えの書き出しを requirements import で取り込んで正本に反映する',
  // 後で決めてよいかを確かめていない重い問い
  deferral: '回答の画面を作り直して（requirements views --tier 2|3 --write）その問いに答える人に渡し、「〈ID〉は〈決める時〉に決めてよい」の印をもらって requirements import で取り込む（× ？ なら AI が決める時を作る前に直す）',
  // 承認の 1 枚が無いか古い
  staleSheet: '表示を作り直して（requirements views --tier 2|3 --write）、作り直した承認の 1 枚を人に見せてから承認し直す',
  unreadable: 'AI が未決の「承認」の列を「止める（まとまり名）」「止める（全部）」「止めない」のどれかに直す',
  importIntegrity: '回答の記録の「画面からの取り込み」の節か取り込みの記録（取り込みの記録.json）の書き換えを git で戻す（requirements check の answer-import-* の行に場所がある）',
  unrecorded: 'docs/product/requirements/変更/ の記録の「触れる ID」の表に、変わった ID を書く',
});

// 取り出しの行を決まった形にする（行番号は入れない。前後の行を足しても指紋は変わらない）。
const normalizedRow = row => ({ document: row.document, h2: row.section?.h2 ?? null, h3: row.section?.h3 ?? null, header: [...row.header], cells: [...row.cells] });

// 行（文書と行番号の順に並べた物）の指紋。鍵は行の ID（ID の無い行は「文書#見出し#先頭のセル」。同じ鍵が続けば #2 …）。
function rowFingerprints(rows) {
  const fingerprints = {};
  for (const row of rows) {
    const base = row.id ?? `${row.document}#${[row.section?.h2, row.section?.h3].filter(Boolean).join('/')}#${row.cells[0] ?? ''}`;
    let key = base;
    for (let count = 2; Object.hasOwn(fingerprints, key); count += 1) key = `${base}#${count}`;
    fingerprints[key] = sha256(JSON.stringify(normalizedRow(row)));
  }
  return fingerprints;
}

/**
 * まとまりの承認で固定する、共有の正本の取り出しの指紋（純粋な関数）。
 * rows の鍵は行の ID（ID の無い行は「文書#見出し#先頭のセル」。同じ鍵が続けば #2 …）。値はその行の決まった形の JSON の sha256。
 * @param {object} model  parseRequirementSet の結果
 * @param {string} unitPath  まとまりの文書のパス
 * @returns {{ unit: string, method: string, sha256: string, rows: Record<string, string> }}  unit は案件の根からのまとまりの文書のパス。
 */
export function requirementScopeDigest(model, unitPath) {
  const unit = unitOf(model, unitPath);
  const unitPaths = new Set(model.units.map(entry => entry.path).filter(Boolean));
  const shared = new Set(model.documents.filter(document => document.unit === null && !unitPaths.has(document.path) && !EXCLUDED_PARTS.includes(document.part)).map(document => document.path));
  const scope = extractRequirementScope(model, unit.definitions);
  const rows = scope.rows.filter(row => shared.has(row.document))
    .sort((a, b) => compareCodePoints(a.document, b.document) || a.line - b.line);
  const normalized = rows.map(normalizedRow);
  return { unit: `${REQUIREMENT_SET_DIRECTORY}/${unit.path}`, method: SCOPE_METHOD, sha256: sha256(JSON.stringify(normalized)), rows: rowFingerprints(rows) };
}

/**
 * まとまりの文書の中の行（全部の表の行と、受入条件の「- AC-NN: 本文」の行）の指紋（純粋な関数）。
 * 鍵の作り方と決まった形は requirementScopeDigest の rows と同じ（受入条件は見出し「受入条件」・見出しの行なし・セル [ID, 本文] の行と見る）。
 * 表と受入条件の外の文（依頼の要約・質問台帳など）は入れない（受領証の artifactHashes のファイル全体の sha256 が見る）。
 * @param {object} model  parseRequirementSet の結果
 * @param {string} unitPath  まとまりの文書のパス
 * @returns {Record<string, string>}
 */
export function unitRowsDigest(model, unitPath) {
  const unit = unitOf(model, unitPath);
  const rows = [];
  for (const table of model.tables) {
    if (table.document !== unit.path) continue;
    const idIndex = table.header.findIndex(name => name === 'ID' || name.endsWith('ID'));
    for (const row of table.rows) {
      const id = idIndex >= 0 && ID_KEY.test(row.cells[idIndex]) ? row.cells[idIndex] : null;
      rows.push({ document: table.document, line: row.line, section: table.section, header: table.header, cells: row.cells, id });
    }
  }
  for (const definition of Object.values(model.definitions)) {
    if (definition.document !== unit.path || typeof definition.body !== 'string') continue;
    rows.push({ document: definition.document, line: definition.line, section: { h2: '受入条件', h3: null }, header: [], cells: [definition.id, definition.body], id: definition.id });
  }
  rows.sort((a, b) => a.line - b.line || compareIds(a.id ?? '', b.id ?? ''));
  return rowFingerprints(rows);
}

// 変更の記録（変更/）のファイルの並び（正本の組のフォルダーからの相対パス。符号位置の順）。
const changeRecordPaths = model => [...new Set((model.changes ?? []).map(change => change.path))].sort(compareCodePoints);

/**
 * 承認で受領証に書く、まとまり 1 つの固定（共有の正本の取り出しの指紋、まとまりの文書の行の指紋 unitRows、
 * 承認の時点の変更の記録のファイルの並び changeRecords）。changeRecords は、承認の後に変わった ID を、承認の後に足した
 * 変更の記録とだけ照らし合わせるために使う（scopeChangeReview の since）。
 */
export function requirementApprovalScope(model, unitPath) {
  return { ...requirementScopeDigest(model, unitPath), unitRows: unitRowsDigest(model, unitPath), changeRecords: changeRecordPaths(model) };
}

// 前と今の指紋の差（鍵の符号位置の順）。
function fingerprintDiff(before, after) {
  const changed = [], added = [], removed = [];
  for (const [key, value] of Object.entries(after)) {
    if (!Object.hasOwn(before, key)) added.push(key);
    else if (before[key] !== value) changed.push(key);
  }
  for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) removed.push(key);
  const sorted = list => list.sort(compareCodePoints);
  return { changed: sorted(changed), added: sorted(added), removed: sorted(removed) };
}

/**
 * 承認の後に変わった ID（changed・added・removed）から、下流の要確認と、変更の記録に書かれていない ID を出す（純粋な関数）。
 * needsReview: 変わった ID から downstreamOf でたどった下流（変わった ID 自身は除く）。
 * unrecorded: 変わった ID（ID の形の鍵だけ）のうち、変更/ のどの記録の「触れる ID」の表（model.changes）にも無い物。
 *   since（承認の時点の変更の記録のファイルの並び）を渡すと、その並びに無い記録（承認の後に足した記録）だけと照らし合わせる。
 *   since が無ければ（固定の無い前の受領証）、全部の記録と照らし合わせる。
 * @param {object} model  parseRequirementSet の結果
 * @param {string[]} changedIds
 * @param {{ since?: string[] }} [options]
 * @returns {{ needsReview: string[], unrecorded: string[] }}
 */
export function scopeChangeReview(model, changedIds, { since } = {}) {
  const ids = [...new Set(changedIds)].filter(id => ID_KEY.test(id));
  const fixed = Array.isArray(since) ? new Set(since) : null;
  const touched = new Set((model.changes ?? []).filter(change => !fixed || !fixed.has(change.path)).flatMap(change => change.touches.map(touch => touch.id)));
  return { needsReview: downstreamOf(model, ids), unrecorded: ids.filter(id => !touched.has(id)).sort(compareIds) };
}

/** 案件の正本の組を読んで、承認で受領証に書くまとまりの固定（requirementApprovalScope）を作る。 */
export async function readRequirementScopeDigest(root, unitPath) {
  const { model } = await readSet(root);
  return requirementApprovalScope(model, unitPath);
}

/**
 * 作業記録（session）の product-intent の受領証が固定した取り出しと、まとまりの文書の行（unitRows）が、今の正本と同じか。
 * @returns {Promise<{ state: 'current'|'needs-review'|'none', changed: string[], added: string[], removed: string[], needsReview?: string[], unrecorded?: string[],
 *   unitDocument: { changed: string[], added: string[], removed: string[] }, units: object[], error?: string }>}
 *   none: 受領証が無い・承認でない・requirementScopes が無い。needs-review: 1 つでも指紋が違う（正本が読めない時も）。
 *   changed・added・removed は共有の正本の行とまとまりの文書の行の両方。unitDocument はそのうちまとまりの文書の行の差（由来を分けて見せる）。
 *   unitRows の無い受領証（まとまりの文書の行を固定する前に書いた物）は、共有の正本の行だけで比べる。
 *   needsReview・unrecorded は scopeChangeReview の結果（正本が読めた時だけ）。
 */
export async function approvalScopeStatus(root, session) {
  const none = noScopeStatus();
  const path = pathInside(root, `work/approvals/${session}/product-intent.json`);
  if (!await exists(path)) return none;
  let receipt;
  try { receipt = JSON.parse(await readFile(path, 'utf8')); } catch { return { ...none, state: 'needs-review', error: `product-intent の受領証が読めない: work/approvals/${session}/product-intent.json` }; }
  if (!receipt || receipt.decision !== 'approved' || !Array.isArray(receipt.requirementScopes) || !receipt.requirementScopes.length) return none;
  let model;
  try { ({ model } = await readSet(root)); }
  catch (error) { return { ...none, state: 'needs-review', error: `要件の正本の組が読めない: ${error.message}` }; }
  return requirementScopesStatus(model, receipt.requirementScopes);
}

const noScopeStatus = () => ({ state: 'none', changed: [], added: [], removed: [], needsReview: [], unrecorded: [], unitDocument: { changed: [], added: [], removed: [] }, units: [] });

/**
 * 前の product-intent の受領証（decision が approved でも revoked でも）が固定した requirementScopes と、今の正本を比べる
 * （承認を取り直す時に、変更の記録の照合が消えないようにする）。比べ方は approvalScopeStatus と同じ。
 * @returns {Promise<null | ReturnType<typeof requirementScopesStatus>>}  受領証が無いか、requirementScopes が無ければ null。
 *   受領証が読めない時は例外（承認を取り直す前に直す）。
 */
export async function previousApprovalScopeStatus(root, session) {
  const relative = `work/approvals/${session}/product-intent.json`;
  const path = pathInside(root, relative);
  if (!await exists(path)) return null;
  let receipt;
  try { receipt = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new Error(`前の承認の受領証（${relative}）が読めないため、承認の後に変わった ID を確かめられません。受領証を git で戻してください。`); }
  if (!receipt || !Array.isArray(receipt.requirementScopes) || !receipt.requirementScopes.length) return null;
  const { model } = await readSet(root);
  return requirementScopesStatus(model, receipt.requirementScopes);
}

/**
 * 受領証の requirementScopes と今の正本（parseRequirementSet の結果）を比べる（純粋な関数）。返す形は approvalScopeStatus と同じ。
 * @param {object} model
 * @param {object[]} requirementScopes
 */
export function requirementScopesStatus(model, requirementScopes) {
  const changed = new Set(), added = new Set(), removed = new Set(), units = [], unrecordedIds = new Set();
  const documentChanged = new Set(), documentAdded = new Set(), documentRemoved = new Set();
  const isFingerprints = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  // 変更の記録との照らし合わせは、まとまりの固定ごとに、承認の時点の記録の並び（changeRecords）の後に足した記録とだけ行う。
  const recordUnrecorded = (approved, keys) => {
    const since = Array.isArray(approved.changeRecords) ? approved.changeRecords : undefined;
    for (const id of scopeChangeReview(model, keys, { since }).unrecorded) unrecordedIds.add(id);
  };
  for (const approved of requirementScopes) {
    const approvedUnitRows = isFingerprints(approved.unitRows) ? approved.unitRows : null;
    let current, currentUnitRows;
    try { current = requirementScopeDigest(model, approved.unit); currentUnitRows = approvedUnitRows ? unitRowsDigest(model, approved.unit) : null; }
    catch (error) {
      units.push({ unit: approved.unit, state: 'needs-review', error: error.message });
      for (const key of Object.keys(approved.rows ?? {})) removed.add(key);
      for (const key of Object.keys(approvedUnitRows ?? {})) { removed.add(key); documentRemoved.add(key); }
      recordUnrecorded(approved, [...Object.keys(approved.rows ?? {}), ...Object.keys(approvedUnitRows ?? {})]);
      continue;
    }
    const shared = fingerprintDiff(approved.rows ?? {}, current.rows);
    // unitRows の無い前の受領証は、まとまりの文書の行を比べない（document: null）。
    const document = approvedUnitRows ? fingerprintDiff(approvedUnitRows, currentUnitRows) : null;
    const sharedSame = approved.method === current.method && approved.sha256 === current.sha256;
    const documentSame = !document || (!document.changed.length && !document.added.length && !document.removed.length);
    const union = key => [...new Set([...shared[key], ...(document?.[key] ?? [])])].sort(compareCodePoints);
    units.push({ unit: approved.unit, state: sharedSame && documentSame ? 'current' : 'needs-review', changed: union('changed'), added: union('added'), removed: union('removed'), shared, document });
    for (const diff of [shared, document].filter(Boolean)) {
      diff.changed.forEach(key => changed.add(key)); diff.added.forEach(key => added.add(key)); diff.removed.forEach(key => removed.add(key));
    }
    if (document) { document.changed.forEach(key => documentChanged.add(key)); document.added.forEach(key => documentAdded.add(key)); document.removed.forEach(key => documentRemoved.add(key)); }
    const last = units[units.length - 1];
    recordUnrecorded(approved, [...last.changed, ...last.added, ...last.removed]);
  }
  const sorted = set => [...set].sort(compareCodePoints);
  const state = units.some(unit => unit.state !== 'current') ? 'needs-review' : 'current';
  const { needsReview } = scopeChangeReview(model, [...changed, ...added, ...removed]);
  const unrecorded = [...unrecordedIds].sort(compareIds);
  return {
    state, changed: sorted(changed), added: sorted(added), removed: sorted(removed), needsReview, unrecorded,
    unitDocument: { changed: sorted(documentChanged), added: sorted(documentAdded), removed: sorted(documentRemoved) }, units,
    ...(units.find(unit => unit.error) ? { error: units.find(unit => unit.error).error } : {}),
  };
}

// 作業記録のフォルダー名（点で始まる物と、パスの区切りを含む物は読まない。名前は日本語を含みうる）。
const SESSION_NAME = /^[^./\\][^/\\]*$/;

/**
 * 案件の承認の要確認を、要件の正本の点検（requirements check）の失敗の形で返す。
 * work/approvals/<作業記録>/product-intent.json のうち requirementScopes を持つ承認ごとに approvalScopeStatus を呼び、
 * needs-review のまとまりごとに 1 件（code: approval-scope-changed）にする。表示/ と 点検の結果.md には入れない
 * （表示が work/approvals に左右されないようにする。点検のコマンドの枝で足す）。
 * @param {string} root  案件の根
 * @returns {Promise<{ code: string, document: string|null, line: null, id: null, detail: string, session: string, unit: string|null,
 *   changed: string[], added: string[], removed: string[], needsReview: string[], unrecorded: string[] }[]>}
 *   document はまとまりの文書の正本の組のフォルダーからの相対パス。並びは作業記録の名前、まとまりの順。
 */
export async function approvalScopeErrors(root) {
  const approvals = pathInside(root, 'work/approvals');
  let sessions;
  try { sessions = (await readdir(approvals, { withFileTypes: true })).filter(entry => entry.isDirectory() && SESSION_NAME.test(entry.name)).map(entry => entry.name).sort(compareCodePoints); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  let model = null;
  try { ({ model } = await readSet(root)); } catch { model = null; }
  const errors = [];
  const list = values => (values.length ? values.join('、') : '無し');
  for (const session of sessions) {
    const status = await approvalScopeStatus(root, session);
    if (status.state !== 'needs-review') continue;
    const units = status.units.filter(unit => unit.state !== 'current');
    if (!units.length) {
      errors.push({ code: APPROVAL_SCOPE_ERROR_CODE, document: null, line: null, id: null, session, unit: null, changed: [], added: [], removed: [], needsReview: [], unrecorded: [],
        detail: `作業記録 ${session} の要件の承認を確かめられない（${status.error ?? '理由が分からない'}）。承認を取り直すまで、設計・審判へ進まない` });
      continue;
    }
    for (const unit of units) {
      const changedIds = [...(unit.changed ?? []), ...(unit.added ?? []), ...(unit.removed ?? [])];
      const review = model ? scopeChangeReview(model, changedIds) : { needsReview: [], unrecorded: [] };
      errors.push({
        code: APPROVAL_SCOPE_ERROR_CODE, document: setRelative(unit.unit), line: null, id: null, session, unit: unit.unit,
        changed: unit.changed ?? [], added: unit.added ?? [], removed: unit.removed ?? [], needsReview: review.needsReview, unrecorded: review.unrecorded,
        detail: unit.error
          ? `作業記録 ${session} で承認したまとまり ${unit.unit} が読めない（${unit.error}）。要確認。承認を取り直すまで、設計・審判へ進まない`
          : `作業記録 ${session} で承認したまとまり ${unit.unit} が、承認の後に変わった（要確認）。変わった ID: ${list(unit.changed ?? [])}。足した ID: ${list(unit.added ?? [])}。消した ID: ${list(unit.removed ?? [])}。`
            + `下流の要確認: ${list(review.needsReview)}。変更の記録に触れた ID が書かれていない: ${list(review.unrecorded)}。承認を取り直すまで、設計・審判へ進まない`,
      });
    }
  }
  return errors;
}
