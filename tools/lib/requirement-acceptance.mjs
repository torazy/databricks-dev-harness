// 要件の受入条件の読み手（1 つの関数）。intake approve・審判（verdict init）・task の done_when（tasks・task-evidence）・
// 作るものの決定の頁（decision-page）・独立レビューの受領証（evidence）・テスト仕様の照合（test-spec）・範囲の承認（scoped-approval）・
// 品質契約（delivery-assurance）・配備の模擬（deployment-simulation）は、ここで受入条件を集めて読む（読み手ごとに別の読み方を持たない）。
// bytes を固定する読み手は、結ぶ文書（返り値の documents）も固定の組に入れる。
// 形 3 のまとまりの文書なら、まとまりの文書の受入条件の節と、front matter の属する先（要求は まとまり）でそのまとまりに結ぶ
// 1 件 1 文書（id-documents.mjs の ID_DOCUMENT_KINDS。置き場は 要求/ など）の受入条件の節を、まとまりの文書・文書のパスの順に集める。
// それ以外（形 2・旧形式・ベンチマーク）は今までどおりその文書の受入条件だけ（acceptanceDefinitions）。
import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { acceptanceDefinitions } from './acceptance.mjs';
import { documentFormat, frontMatterValue } from './document-format.mjs';
import { ID_DOCUMENT_KINDS, idFromDocumentName } from './id-documents.mjs';

const UNIT_PART = 'まとまり';
const ACCEPTANCE_HEADING = /^ {0,3}##[ \t]+(?:acceptance criteria|受入条件|受け入れ条件)[ \t]*#*[ \t]*$/im;

// まとまりの文書の題（最初の # 見出し）。
function unitTitle(text) {
  const body = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');
  return /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(body)?.[1]?.trim() ?? null;
}

/**
 * 純粋な部分: まとまりの文書と、結ぶ文書の候補 [{ path, text }] から、受入条件を集める。
 * 返り値: { definitions: [{ id, body, document }], documents: 結んだ文書のパス }。受入条件の重複（同じ AC が 2 か所）は例外。
 */
// 候補のうち、まとまりの文書（ownerText）に結ぶ物（front matter の part と属する先の欄で決まる）。パスの順。
function linkedCandidates(ownerText, candidates) {
  const title = unitTitle(ownerText);
  return candidates.filter(candidate => {
    if (documentFormat(candidate.text) !== 3) return false;
    const spec = Object.values(ID_DOCUMENT_KINDS).find(kind => kind.acceptance && kind.owner && frontMatterValue(candidate.text, 'part') === kind.part);
    return Boolean(spec) && title !== null && frontMatterValue(candidate.text, spec.owner) === title;
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
const isUnitText = text => documentFormat(text) === 3 && frontMatterValue(text, 'part') === UNIT_PART;

export function collectAcceptance(owner, candidates = []) {
  const ownerText = String(owner.text);
  if (!isUnitText(ownerText)) return { definitions: acceptanceDefinitions(ownerText).map(entry => ({ ...entry, document: owner.path })), documents: [] };
  const linked = linkedCandidates(ownerText, candidates);
  const definitions = [];
  // まとまりの文書の受入条件の節は、要求を文書に書く組では無い。結ぶ文書も無ければ今までどおり読んで「受入条件が無い」で断る。
  if (ACCEPTANCE_HEADING.test(ownerText.replace(/^---\n[\s\S]*?\n---\n/, '')) || !linked.length) {
    definitions.push(...acceptanceDefinitions(ownerText).map(entry => ({ ...entry, document: owner.path })));
  }
  for (const document of linked) definitions.push(...acceptanceDefinitions(document.text).map(entry => ({ ...entry, document: document.path })));
  const seen = new Map();
  for (const definition of definitions) {
    if (seen.has(definition.id)) throw new Error(`Duplicate acceptance criterion ${definition.id}: ${seen.get(definition.id)} と ${definition.document}`);
    seen.set(definition.id, definition.document);
  }
  return { definitions, documents: linked.map(document => document.path) };
}

// まとまりの文書（案件の根からの相対パス）の隣の、1 件 1 文書の置き場（要求/ など）。
function documentDirectories(relativePath) {
  const base = dirname(String(relativePath).replaceAll('\\', '/'));
  return Object.values(ID_DOCUMENT_KINDS).filter(spec => spec.acceptance && spec.owner)
    .map(spec => ({ spec, directory: base === '.' ? spec.directory : `${base}/${spec.directory}` }));
}

/**
 * path が、まとまりの文書 requirementPath に結び得る 1 件 1 文書の置き場とファイル名か（読まない）。
 * 固定の組（範囲の承認の binding など）に結ぶ文書として載せてよいパスかの形の点検に使う。
 */
export function isRequirementDocumentPath(requirementPath, path) {
  const normalized = String(path).replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  return documentDirectories(requirementPath).some(({ spec, directory }) => normalized.slice(0, Math.max(slash, 0)) === directory && Boolean(idFromDocumentName(spec, normalized.slice(slash + 1))));
}

// 結ぶかどうかを決めるために読む 1 件の文書の大きさの上限（要求の文書としては十分に大きい）。
const CANDIDATE_LIMIT = 1024 * 1024;
const tooLarge = path => new Error(`要求の文書が大きすぎて、まとまりに結ぶかを決められません（上限 ${CANDIDATE_LIMIT} bytes）: ${path}`);

// まとまりの文書の隣の 1 件 1 文書の置き場（要求/ など）から候補を読む。置き場が無ければ空。
// 結ぶかどうかを決めるためだけの読み（front matter を見る）。symlink の項目は readdir の isFile が偽なので読まない。
// 通常のファイルだけを読み、上限より大きい文書は結ぶか分からないので断る（読まずに結ばないとすると固定の抜けになるため）。
async function candidateDocuments(root, relativePath) {
  const found = [];
  for (const { spec, directory } of documentDirectories(relativePath)) {
    let entries;
    try { entries = await readdir(join(root, directory), { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
    for (const entry of entries) {
      if (!entry.isFile() || !idFromDocumentName(spec, entry.name)) continue;
      const path = `${directory}/${entry.name}`;
      const info = await lstat(join(root, path));
      if (!info.isFile()) continue;
      if (info.size > CANDIDATE_LIMIT) throw tooLarge(path);
      const bytes = await readFile(join(root, path));
      if (bytes.length > CANDIDATE_LIMIT) throw tooLarge(path);
      found.push({ path, text: bytes.toString('utf8') });
    }
  }
  return found;
}

// まとまりの文書に結ぶ文書の候補。read を渡すと、結ぶと決まった文書だけをその関数（案件の根からの相対パス → 文）で読み直す
// （読み手ごとの安全な読み方・上限・固定する bytes で読むため。結ばない別のまとまりの文書は read で読まない）。
// 読み直した文で結び付きをもう一度決めるので、受入条件は read が返した文だけから読む。
async function linkedDocuments(root, relativePath, ownerText, read) {
  const linked = linkedCandidates(ownerText, await candidateDocuments(root, relativePath));
  if (!read) return linked;
  const reread = [];
  for (const { path } of linked) reread.push({ path, text: String(await read(path)) });
  return reread;
}

/**
 * まとまりの文書（案件の根からの相対パス。text を渡すとその文）に今結ぶ 1 件 1 文書のパス（パスの順）。受入条件は読まない。
 * まとまりの文書でなければ空。承認の受領証が結ぶ文書を全部固定しているかを確かめる時に使う。
 */
export async function linkedRequirementDocuments(root, relativePath, { text } = {}) {
  const ownerText = text ?? await readFile(join(root, relativePath), 'utf8');
  if (!isUnitText(ownerText)) return [];
  return (await linkedDocuments(root, relativePath, ownerText)).map(document => document.path);
}

/**
 * 要件の文書（案件の根からの相対パス）の受入条件を読む。text を渡すとその文で読む（intake approve の描き直した台帳など）。
 * read を渡すと、要件の文書（text が無い時）と結ぶ文書をその関数で読む（無ければ readFile）。
 * 返り値: { text, definitions: [{ id, body, document }], documents: 結んだ 1 件 1 文書のパス（案件の根から） }。
 */
export async function readRequirementAcceptance(root, relativePath, { text, read } = {}) {
  const ownerText = text ?? (read ? String(await read(relativePath)) : await readFile(join(root, relativePath), 'utf8'));
  const candidates = isUnitText(ownerText) ? await linkedDocuments(root, relativePath, ownerText, read) : [];
  return { text: ownerText, ...collectAcceptance({ path: String(relativePath).replaceAll('\\', '/'), text: ownerText }, candidates) };
}
