// ID ごとの設計の文書（機能 FN・画面 UI・帳票 RP・処理 BT・連携 IF）と、要求ごとのテスト仕様（REQ-NN-<題>-テスト仕様.md）。
// 種類の決まり（置き場・ファイル名・雛形）は id-documents.mjs の ID_DOCUMENT_KINDS にあり、ここはそれを使って
// - 文書の組を読む（readDesignSources）
// - 組をまたぐ点検（designSetErrors: 同じ ID の 2 本・21 に無い ID・要求の文書の無いテスト仕様・1 件の形）
// - 結び付きを引く（functionRequirements: 機能 → 要求と受入条件、unitRequirementTestSpecs: まとまりの要求のテスト仕様）
// - 追跡表のテストの列の入力（testRefsFromSpecs: テスト仕様の試験の行の 対象ID の受入 ID）と設計一覧の行（designIndex）
// - 作る（createDesignDocument・createRequirementTestSpec。承認済みで要確認でない作るものの決定の取り出しにある ID だけ）
// を行う。結び付きの正本は要件の層（21 と要求の文書の 機能 の欄）で、設計の文書は結び付きを持たない。
// 純粋な関数（readDesignSources・作る関数・承認の確かめを除く）はファイルを読まない・書かない。
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { frontMatterValue } from './document-format.mjs';
import {
  DESIGN_DOCUMENT_KINDS, ID_DOCUMENT_KINDS, designDocumentKind, idDesignDocumentErrors, idDesignDocumentKind, idDocumentDirectory,
  idDocumentFileName, idDocumentSlug, idFromDocumentName,
} from './id-documents.mjs';
import { compareCodePoints, compareIds, parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { atomicWrite, exists, pathInside } from './shared.mjs';
import { parseTestSpec } from './test-spec.mjs';
import { findSession } from './session-state.mjs';
import { addSessionDesign, hasDesignSet, parseDesignList } from './session-designs.mjs';

export const REQUIREMENT_SET_DIRECTORY = 'docs/product/requirements';
// 21 の part（設計の文書の ID の定義のある文書）。
const FUNCTIONS_SCREENS_PART = '機能と画面';
// 読む役割のフォルダー（直下だけ。置き場の違う文書は形の検査が見つける）。
const DESIGN_ROOTS = Object.freeze([...new Set(Object.values(ID_DOCUMENT_KINDS).filter(spec => spec.format === 2).map(spec => spec.root))].sort(compareCodePoints));
const READ_LIMIT = 4096;
const kindOf = id => String(id).slice(0, String(id).indexOf('-'));

/**
 * @typedef {object} DesignSource  ID ごとの設計の文書かテスト仕様の 1 本。
 * @property {string} path  案件の根からの / 区切りの相対パス
 * @property {string} text
 * @property {'design'|'test'} role
 * @property {string} kind  ID の接頭辞（テスト仕様は REQ）
 * @property {string|null} id  front matter の id
 * @property {string|null} fileId  ファイル名の ID
 * @property {string} title  front matter の title か # 見出し（無ければ空）
 */

const headingOf = text => /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(String(text).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''))?.[1]?.trim() ?? '';

/**
 * 文書 1 本を DesignSource にする（純粋な関数）。ID ごとの設計の文書・要求ごとのテスト仕様でなければ null。
 * @param {string} path  案件の根からの相対パス
 * @param {string} text
 * @returns {DesignSource|null}
 */
export function designSource(path, text) {
  const normalized = String(path).replaceAll('\\', '/');
  const spec = idDesignDocumentKind(normalized, text);
  if (!spec) return null;
  return {
    path: normalized, text: String(text), role: spec === ID_DOCUMENT_KINDS.TEST ? 'test' : 'design', kind: spec.kind,
    id: frontMatterValue(text, 'id'), fileId: idFromDocumentName(spec, normalized), title: frontMatterValue(text, 'title') || headingOf(text),
  };
}

/**
 * 案件の役割のフォルダー（functions・ui・interfaces・tests）の直下の .md から、ID ごとの設計の文書と要求ごとのテスト仕様を集める。
 * リンクは辿らない。並びはパスの符号位置の順。
 * @param {string} root  案件の根
 * @returns {Promise<{ designs: DesignSource[], testSpecs: DesignSource[] }>}
 */
export async function readDesignSources(root) {
  const designs = [], testSpecs = [];
  let count = 0;
  for (const directory of DESIGN_ROOTS) {
    let entries;
    try {
      if ((await lstat(join(root, directory))).isSymbolicLink()) continue;
      entries = await readdir(join(root, directory), { withFileTypes: true });
    } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
    for (const entry of entries.sort((a, b) => compareCodePoints(a.name, b.name))) {
      if (!entry.isFile() || !/\.md$/i.test(entry.name) || entry.name.toLowerCase() === 'readme.md') continue;
      if (!/^[A-Z]+-\d+/.test(entry.name) && !(await mayCarryId(join(root, directory, entry.name)))) continue;
      if ((count += 1) > READ_LIMIT) throw new Error(`設計の文書の数が多すぎる（上限 ${READ_LIMIT} 件）。`);
      const path = `${directory}/${entry.name}`;
      const source = designSource(path, await readFile(join(root, directory, entry.name), 'utf8'));
      if (source) (source.role === 'test' ? testSpecs : designs).push(source);
    }
  }
  const byPath = (a, b) => compareCodePoints(a.path, b.path);
  return { designs: designs.sort(byPath), testSpecs: testSpecs.sort(byPath) };
}
// ファイル名が ID で始まらない文書も、front matter の id が ID の形なら読む（名前の誤りを点検で見つけるため）。先頭だけ読む。
async function mayCarryId(full) {
  const text = (await readFile(full, 'utf8')).slice(0, 4096);
  return /^id:[ \t]*["']?(?:FN|UI|RP|BT|IF|REQ)-\d+["']?[ \t]*$/m.test(text);
}

/**
 * 機能 → 結ぶ要求と、その要求の受入条件（純粋な関数）。要求の文書の 機能 の欄と、21 の機能の行の 要求 の列（旧い組）の両方を読む
 * （モデルが両方を 機能 → 要求 の参照に揃えてある）。受入条件は要求を（要求: …）で指す物（まとまりの文書・要求の文書の受入条件）。
 * @param {object} model  parseRequirementSet の結果
 * @returns {Record<string, { requirements: string[], acceptance: string[] }>}  機能の ID の順
 */
export function functionRequirements(model) {
  const result = {};
  for (const definition of Object.values(model.definitions).filter(item => item.kind === 'FN').sort((a, b) => compareIds(a.id, b.id))) {
    const requirements = [...new Set(definition.references.filter(reference => kindOf(reference.id) === 'REQ' && Object.hasOwn(model.definitions, reference.id)).map(reference => reference.id))].sort(compareIds);
    const acceptance = [...new Set(requirements.flatMap(id => (model.incoming[id] ?? []).filter(entry => kindOf(entry.id) === 'AC' && entry.column === '要求').map(entry => entry.id)))].sort(compareIds);
    result[definition.id] = { requirements, acceptance };
  }
  return result;
}

// 要求の文書（1 件 1 文書）で定義した要求か。属するまとまりの名前（無ければ null）も返す。
function requirementDocumentOf(model, id) {
  const definition = model.definitions[id];
  if (!definition || definition.kind !== 'REQ') return null;
  const document = model.documents.find(entry => entry.path === definition.document);
  if (!document?.fieldLines || document.id !== id) return null;
  const unit = model.units.find(entry => entry.name === document.owner) ? document.owner : null;
  return { path: document.path, unit };
}

/**
 * まとまりに属する要求ごとのテスト仕様（純粋な関数）。「属する」は受入条件の読み手と同じ規則で、ファイル名の ID の要求の文書の
 * まとまり の欄が、まとまりの文書の題と同じこと。
 * @param {object} model  parseRequirementSet の結果
 * @param {string} unitName  まとまりの名前（model.units の name）
 * @param {DesignSource[]} testSpecs  readDesignSources の testSpecs
 * @returns {{ path: string, id: string, requirementDocument: string }[]}  パスの順。requirementDocument は正本の組のフォルダーからのパス
 */
export function unitRequirementTestSpecs(model, unitName, testSpecs) {
  const found = [];
  for (const spec of testSpecs) {
    const id = spec.fileId;
    if (!id || spec.id !== id) continue;
    const owner = requirementDocumentOf(model, id);
    if (owner && owner.unit === unitName) found.push({ path: spec.path, id, requirementDocument: owner.path });
  }
  return found.sort((a, b) => compareCodePoints(a.path, b.path));
}

/**
 * ID の種類から、設計の文書の置き場とパスを決める（純粋な関数。採番はしない）。
 * @param {string} id  FN-NN・UI-NN・RP-NN・BT-NN・IF-NN（テスト仕様は REQ-NN と test: true）
 * @param {string} title
 * @param {{ test?: boolean }} [options]
 * @returns {{ spec: object, directory: string, path: string }}
 */
export function designDocumentPath(id, title, { test = false } = {}) {
  const spec = test ? ID_DOCUMENT_KINDS.TEST : designDocumentKind(id);
  if (!spec || !new RegExp(`^${spec.kind}-\\d+$`).test(String(id))) throw new Error(test ? `テスト仕様の --id は要求の ID（REQ-NN）にしてください: ${id}` : `設計の文書の --id は ${DESIGN_DOCUMENT_KINDS.map(kind => `${kind}-NN`).join('・')} のどれかにしてください: ${id}`);
  const directory = idDocumentDirectory(spec);
  return { spec, directory, path: `${directory}/${idDocumentFileName(spec, id, title)}` };
}

const entry = (code, document, id, detail) => ({ code, document, line: null, id, detail });
export const DESIGN_SET_ERROR_CODES = Object.freeze(['design-document-invalid', 'design-document-duplicate', 'design-document-undefined-id', 'test-spec-without-requirement']);

/**
 * 設計の文書とテスト仕様の組をまたぐ点検（純粋な関数）。requirements check が正本の組の点検に足す。
 * - design-document-invalid  1 件の形（置き場・ファイル名の ID と front matter の id・結び付きの欄・テスト仕様の requirement）
 * - design-document-duplicate  同じ ID の設計の文書（かテスト仕様）が 2 本以上
 * - design-document-undefined-id  設計の文書の ID が 21（part: 機能と画面）の表の行に無い
 * - test-spec-without-requirement  要求ごとのテスト仕様の ID の要求の文書が無い（要求の文書の まとまり が無い・知らない物も）
 * @param {{ model: object, designs: DesignSource[], testSpecs: DesignSource[] }} input
 * @returns {{ code: string, document: string, line: null, id: string|null, detail: string }[]}
 */
export function designSetErrors({ model, designs = [], testSpecs = [] }) {
  const errors = [];
  const partOf = new Map(model.documents.map(document => [document.path, document.part]));
  for (const source of [...designs, ...testSpecs]) {
    for (const error of idDesignDocumentErrors(source.path, source.text)) errors.push(entry('design-document-invalid', source.path, source.id ?? source.fileId, `${error.code}: ${error.message}`));
  }
  for (const [label, list] of [['設計の文書', designs], ['テスト仕様', testSpecs]]) {
    const byId = new Map();
    for (const source of list) {
      const id = source.fileId ?? source.id;
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(source.path);
    }
    for (const [id, paths] of byId) {
      if (paths.length > 1) for (const path of paths.slice(1)) errors.push(entry('design-document-duplicate', path, id, `${id} の${label}が 2 本以上ある（${paths.join('、')}）。1 つの ID に 1 本にする`));
    }
  }
  for (const source of designs) {
    const id = source.fileId ?? source.id;
    if (!id) continue;
    const definition = model.definitions[id];
    if (!definition || partOf.get(definition.document) !== FUNCTIONS_SCREENS_PART) {
      errors.push(entry('design-document-undefined-id', source.path, id, `設計の文書の ID ${id} が 21（part: ${FUNCTIONS_SCREENS_PART}）の表の行に無い。ID は要件の段で 21 に足し、承認を経てから design new で作る`));
    }
  }
  for (const source of testSpecs) {
    const id = source.fileId ?? source.id;
    if (!id) continue;
    const owner = requirementDocumentOf(model, id);
    if (!owner) errors.push(entry('test-spec-without-requirement', source.path, id, `要求ごとのテスト仕様の要求 ${id} の要求の文書（${REQUIREMENT_SET_DIRECTORY}/要求/${id}-<題>.md）が無い`));
    else if (!owner.unit) errors.push(entry('test-spec-without-requirement', source.path, id, `要求 ${id} の要求の文書のまとまりの欄が無いか、まとまりの文書の題に無い（テスト仕様の属するまとまりが決まらない）`));
  }
  return errors.sort((a, b) => compareCodePoints(a.code, b.code) || compareCodePoints(a.document, b.document) || compareCodePoints(a.id ?? '', b.id ?? ''));
}

/**
 * 追跡表のテストの列の入力（純粋な関数）。要求ごとのテスト仕様の試験の行（テスト一覧の表）の 対象ID の受入 ID → 試験。
 * requirements views（表示を作る）と requirements check（表示と正本を比べる）は、どちらもこの関数で読む。
 * @param {DesignSource[]} testSpecs
 * @returns {Record<string, { name: string, path: string }[]>}  受入条件の ID → 試験（テストの ID と、テスト仕様のパス）。ID の順
 */
export function testRefsFromSpecs(testSpecs) {
  const refs = {};
  for (const spec of [...testSpecs].sort((a, b) => compareCodePoints(a.path, b.path))) {
    for (const testCase of parseTestSpec(spec.text, spec.path).cases) {
      for (const id of testCase.acceptance) (refs[id] ??= []).push({ name: testCase.id, path: spec.path });
    }
  }
  return Object.fromEntries(Object.keys(refs).sort(compareIds).map(id => [id, refs[id]]));
}

/**
 * 設計一覧の行（純粋な関数）。21 の機能・画面・帳票・処理・連携の行ごとに、設計の文書（あれば）と結ぶ ID を返し、
 * 要求ごとにテスト仕様（あれば）を返す。
 * @returns {{ designs: { id: string, kind: string, name: string, links: string[], document: string|null, title: string|null }[],
 *   tests: { id: string, name: string, unit: string|null, document: string|null, cases: number }[] }}
 */
export function designIndex(model, { designs = [], testSpecs = [] } = {}) {
  const partOf = new Map(model.documents.map(document => [document.path, document.part]));
  const designById = new Map();
  for (const source of designs) { const id = source.fileId ?? source.id; if (id && !designById.has(id)) designById.set(id, source); }
  const functions = functionRequirements(model);
  const rows = Object.values(model.definitions)
    .filter(definition => DESIGN_DOCUMENT_KINDS.includes(definition.kind) && partOf.get(definition.document) === FUNCTIONS_SCREENS_PART)
    .sort((a, b) => compareIds(a.id, b.id))
    .map(definition => {
      const source = designById.get(definition.id) ?? null;
      const links = definition.kind === 'FN' ? functions[definition.id]?.requirements ?? []
        : [...new Set(definition.references.filter(reference => kindOf(reference.id) === 'FN').map(reference => reference.id))].sort(compareIds);
      return { id: definition.id, kind: definition.kind, name: definition.name, links, document: source?.path ?? null, title: source?.title ?? null };
    });
  const specById = new Map();
  for (const spec of testSpecs) { const id = spec.fileId ?? spec.id; if (id && !specById.has(id)) specById.set(id, spec); }
  const tests = Object.values(model.definitions).filter(definition => definition.kind === 'REQ' && requirementDocumentOf(model, definition.id))
    .sort((a, b) => compareIds(a.id, b.id))
    .map(definition => {
      const spec = specById.get(definition.id) ?? null;
      return { id: definition.id, name: definition.name, unit: requirementDocumentOf(model, definition.id).unit, document: spec?.path ?? null, cases: spec ? parseTestSpec(spec.text, spec.path).cases.length : 0 };
    });
  return { designs: rows, tests };
}

// ---- 作る（承認の確かめ） ----

// 作業記録のフォルダー名（点で始まる物と、パスの区切りを含む物は読まない）。
const SESSION_NAME = /^[^./\\][^/\\]*$/;

/**
 * 承認済みの作るものの決定（work/approvals/<作業記録>/product-intent.json）のうち、requirementScopes を持つ物の、取り出しの行の ID と
 * 要確認かどうか。取り消された受領証と requirementScopes の無い旧い受領証は数えない。
 * @param {string} root
 * @returns {Promise<{ session: string, current: boolean, units: string[], ids: string[] }[]>}  作業記録の名前の順
 */
export async function approvedRequirementScopes(root) {
  let sessions;
  try { sessions = (await readdir(pathInside(root, 'work/approvals'), { withFileTypes: true })).filter(item => item.isDirectory() && SESSION_NAME.test(item.name)).map(item => item.name).sort(compareCodePoints); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const { approvalScopeStatus } = await import('./requirements-approval.mjs');
  const found = [];
  for (const session of sessions) {
    const relative = `work/approvals/${session}/product-intent.json`;
    if (!await exists(pathInside(root, relative))) continue;
    let receipt;
    try { receipt = JSON.parse(await readFile(pathInside(root, relative), 'utf8')); } catch { continue; }
    if (receipt?.decision !== 'approved' || !Array.isArray(receipt.requirementScopes) || !receipt.requirementScopes.length) continue;
    const status = await approvalScopeStatus(root, session);
    let scopes = receipt.requirementScopes;
    if (status.confirmation) {
      try { scopes = JSON.parse(await readFile(pathInside(root, status.confirmation), 'utf8')).requirementScopes ?? scopes; } catch { /* 受領証の行で数える */ }
    }
    const ids = new Set();
    for (const scope of scopes) for (const key of [...Object.keys(scope?.rows ?? {}), ...Object.keys(scope?.unitRows ?? {})]) if (/^[A-Z]+-\d+$/.test(key)) ids.add(key);
    found.push({ session, current: status.state === 'current', units: scopes.map(scope => scope?.unit).filter(unit => typeof unit === 'string'), ids: [...ids].sort(compareIds) });
  }
  return found;
}

async function readModel(root) {
  const dir = pathInside(root, REQUIREMENT_SET_DIRECTORY);
  if (!await exists(dir)) throw new Error(`要件の正本の組（${REQUIREMENT_SET_DIRECTORY}）がありません。ID ごとの設計の文書は形 3 の正本の組がある案件だけで作れます（形 2 の案件は依頼ごとの設計書のまま）。`);
  return parseRequirementSet(await readRequirementSources(dir));
}
/** 案件の要件の正本の組から読んだ functionRequirements（drive が task の受入条件を task の機能に結ぶ要求と照らす）。 */
export async function functionRequirementsOf(root) {
  return functionRequirements(await readModel(root));
}
const today = () => new Date().toISOString().slice(0, 10);
async function fill(name, values) {
  const source = await readFile(new URL(`../../harness/templates/${name}`, import.meta.url), 'utf8');
  return source.replace(/\{\{([a-zA-Z0-9]+)\}\}/g, (_, key) => {
    if (!Object.hasOwn(values, key)) throw new Error(`雛形の知らない欄: ${key}`);
    return values[key];
  });
}
const oneLine = text => [...String(text ?? '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('');

// 同じ ID の文書が、置き場に既にあるか（ファイル名の ID で見る）。
async function existingWithId(root, spec, id) {
  let names;
  try { names = await readdir(pathInside(root, idDocumentDirectory(spec))); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const found = names.filter(name => idFromDocumentName(spec, name) === id).sort(compareCodePoints);
  return found.length ? `${idDocumentDirectory(spec)}/${found[0]}` : null;
}

/**
 * design new: 21 にある ID の設計の文書を、承認済みで要確認でない作るものの決定の取り出しにある時だけ作る（採番しない・上書きしない）。
 * @param {string} root
 * session を渡すと、その作業記録の設計の文書の組（designs:）に文書を足す。同じ ID の文書が既にあれば作らずに、その文書を組に足す
 * （後の依頼が同じ機能の今の文書を書き換える時）。作業記録は先に確かめ、断る時は文書を作らない。
 * @param {{ id: string, title: string, session?: string }} options
 * @returns {Promise<{ id: string, path: string, sessions: string[], created: boolean, session?: string, designs?: string[] }>}  sessions は ID を取り出しに持つ、要確認でない承認の作業記録
 */
export async function createDesignDocument(root, { id, title, session } = {}) {
  if (typeof title !== 'string' || !oneLine(title) || !idDocumentSlug(title)) throw new Error('design new には --title "<題>" を指定してください。');
  const { spec, path } = designDocumentPath(id, oneLine(title));
  // 骨子の合意の無い依頼では作らない（設計の文書は、骨子の合意・展開・要件の承認の後）。作業記録の依頼と、製品の 1 件目を先に見る。
  const { beforeBriefNextStep, intakeBeforeBriefForDesign } = await import('./intake-brief.mjs');
  const refuseBeforeBrief = (entry) => {
    if (!entry) return;
    throw new Error([`design new を実行できません: ${id} は、骨子の合意の前の依頼（${entry.id}「${entry.title}」）の設計の文書です。設計の文書は、骨子の合意と展開（intake expand）と要件の承認の後に作ります。文書は作っていません。`,
      `次の手: ${beforeBriefNextStep(entry)}`].join('\n'));
  };
  refuseBeforeBrief(await intakeBeforeBriefForDesign(root, { session }));
  const model = await readModel(root);
  const definition = model.definitions[id];
  // ID のまとまりが全部、骨子の合意の前の依頼のまとまりの時も作らない（承認済みのほかのまとまりにも結ぶ ID は、今までどおり下の承認の確かめへ進む）。
  if (definition) {
    const { unitsOf } = await import('./requirements-weight.mjs');
    const units = definition.unit ? [definition.unit] : unitsOf(model, id);
    if (units.length) refuseBeforeBrief(await intakeBeforeBriefForDesign(root, { units }));
  }
  const partOf = new Map(model.documents.map(document => [document.path, document.part]));
  if (!definition || partOf.get(definition.document) !== FUNCTIONS_SCREENS_PART) {
    throw new Error(`${id} が 21（part: ${FUNCTIONS_SCREENS_PART}）の表の行にありません。設計の文書は採番せず、要件の段で 21 に書いて承認を経た ID だけを受けて作ります。`);
  }
  const scopes = await approvedRequirementScopes(root);
  const holding = scopes.filter(scope => scope.ids.includes(id));
  const current = holding.filter(scope => scope.current);
  if (!current.length) {
    throw new Error(holding.length
      ? `${id} を持つ作るものの決定（${holding.map(scope => scope.session).join('、')}）が承認の後に変わって要確認です。requirements check の要確認を直して承認を取り直してから作ります。`
      : `${id} が、承認済みの作るものの決定の取り出しにありません。要件の承認（intake approve）を経てから作ります。承認の後に足した ID は、変更の記録と承認の取り直しを経てから作ります。`);
  }
  if (session !== undefined) {
    await assertDesignSession(root, session);
    // 組に足せるのは、その作業記録の作るものの決定（承認の取り出し）にある ID だけ。ほかの依頼の承認の ID は足さない。
    const own = holding.filter(scope => scope.session === session);
    if (!own.length) {
      throw new Error(`${id} が、作業記録 ${session} の承認済みの作るものの決定の取り出しにありません（取り出しに持つ作業記録: ${holding.map(scope => scope.session).join('、')}）。`
        + `作業記録の組には、その作業記録で承認したまとまりの ID だけを足します。この依頼で扱うなら、要件の変更の記録と承認の取り直しを経て取り出しに入れてから足します。`);
    }
    if (!own.some(scope => scope.current)) {
      throw new Error(`作業記録 ${session} の作るものの決定が承認の後に変わって要確認です。requirements check の要確認を直して承認を取り直してから足します。`);
    }
  }
  const existing = await existingWithId(root, spec, id);
  if (existing && session === undefined) throw new Error(`${id} の設計の文書が既にあります（${existing}）。ID ごとに 1 本なので、今の文書に書き足してください。作業記録の組に足すなら --session を付けます。`);
  if (existing) return { id, path: existing, sessions: current.map(scope => scope.session), created: false, ...await addSessionDesign(root, session, existing) };
  if (await exists(pathInside(root, path))) throw new Error(`同じ名前の文書が既にあるため、上書きせずに止めました: ${path}`);
  const date = today();
  const text = await fill(spec.template, { id, title: oneLine(title), updated: date, createdDate: date });
  await atomicWrite(pathInside(root, path), text);
  const added = session === undefined ? {} : await addSessionDesign(root, session, path);
  return { id, path, sessions: current.map(scope => scope.session), created: true, ...added };
}

// --session の作業記録が、進行中で設計の文書の組（designs:）を持つことを、文書を作る前に確かめる。
async function assertDesignSession(root, session) {
  if (typeof session !== 'string' || !session.trim()) throw new Error('design new の --session には作業記録の ID を 1 つ指定してください。');
  const found = await findSession(root, session);
  if (found.id !== session) throw new Error(`--session には作業記録の ID を正確に指定してください（見つかった物: ${found.id}）。`);
  if (found.status !== 'active') throw new Error(`作業記録 ${session} は進行中ではありません（status: ${found.status}）。`);
  if (!hasDesignSet(found)) throw new Error(`作業記録 ${session} は設計の文書の組（designs:）を持たない旧い形です（設計の参照は architecture: の 1 本）。--session は形 3 の新しい依頼の作業記録だけに使えます。`);
  parseDesignList(found.designs);
}

/**
 * testspec draft --id REQ-NN: 要求ごとのテスト仕様を作る。要求の文書が無い・まとまりが決まらない・そのまとまりに承認済みで要確認でない
 * 作るものの決定が無い時は断る。試験の行は要求の受入条件ごとに 1 行（TC は今の最大の次から）。上書きしない。
 * @param {string} root
 * @param {{ id: string, highestTestCase: (root: string) => Promise<number> }} options
 * @returns {Promise<{ id: string, path: string, unit: string, acceptance: string[], cases: string[] }>}
 */
export async function createRequirementTestSpec(root, { id, highestTestCase } = {}) {
  if (!/^REQ-\d+$/.test(String(id ?? ''))) throw new Error(`testspec draft の --id は要求の ID（REQ-NN）にしてください: ${id}`);
  const model = await readModel(root);
  const owner = requirementDocumentOf(model, id);
  if (!owner) throw new Error(`要求 ${id} の要求の文書（${REQUIREMENT_SET_DIRECTORY}/要求/${id}-<題>.md）がありません。要求ごとのテスト仕様は要求の文書のある要求だけに作ります。`);
  if (!owner.unit) throw new Error(`要求 ${id} の要求の文書のまとまりの欄が無いか、まとまりの文書の題に無いため、属するまとまりが決まりません。`);
  const unit = model.units.find(item => item.name === owner.unit);
  const unitPath = `${REQUIREMENT_SET_DIRECTORY}/${unit.path}`;
  const scopes = (await approvedRequirementScopes(root)).filter(scope => scope.units.includes(unitPath));
  if (!scopes.some(scope => scope.current)) {
    throw new Error(scopes.length
      ? `まとまり「${owner.unit}」の作るものの決定（${scopes.map(scope => scope.session).join('、')}）が承認の後に変わって要確認です。承認を取り直してから作ります。`
      : `まとまり「${owner.unit}」の作るものの決定が承認されていません。要件の承認（intake approve）を経てからテスト仕様を作ります。`);
  }
  const definition = model.definitions[id];
  const { spec, path } = designDocumentPath(id, definition.name, { test: true });
  const existing = await existingWithId(root, spec, id);
  if (existing) throw new Error(`${id} のテスト仕様が既にあります（${existing}）。要求ごとに 1 本なので、今の仕様書に書き足してください。`);
  const acceptance = (model.incoming[id] ?? []).filter(item => kindOf(item.id) === 'AC' && item.column === '要求').map(item => item.id).sort(compareIds);
  let next = await highestTestCase(root);
  const cases = acceptance.map(() => `TC-${String(++next).padStart(2, '0')}`);
  const rows = acceptance.length
    ? acceptance.map((ac, index) => `| ${cases[index]} | 2 | ${ac} | local | 未確定 | 未確定 | 未確定 | 未確定 | 未作成 |`)
    : [`| TC-${String(++next).padStart(2, '0')} | 2 | 未確定 | local | 未確定 | 未確定 | 未確定 | 未確定 | 未作成 |`];
  if (!acceptance.length) cases.push(`TC-${String(next).padStart(2, '0')}`);
  const date = today();
  const text = await fill(spec.template, { id, title: oneLine(definition.name), updated: date, createdDate: date, rows: rows.join('\n') });
  await atomicWrite(pathInside(root, path), text);
  return { id, path, unit: owner.unit, acceptance, cases };
}
