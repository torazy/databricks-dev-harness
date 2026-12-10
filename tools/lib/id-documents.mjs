// ID を持つ 1 件 1 文書（形 3 の要求 REQ と、形 2 の設計の文書 FN・UI・RP・BT・IF、要求ごとのテスト仕様）の汎用の部品。
// 種類ごとの決まり（part・置き場・必須の節・front matter の欄・属する先の欄・雛形）は ID_DOCUMENT_KINDS の 1 か所に持ち、
// 置き場とファイル名の ID の点検・front matter からの定義の読み取り・ファイル名の作り方は、この決まりを引数にした関数で行う。
// 種類を足す時は ID_DOCUMENT_KINDS に 1 件足す（要求の固有の決め打ちを呼ぶ側に散らさない）。
// 純粋な関数だけ（ファイルを読まない・書かない）。
import { frontMatterValue } from './document-format.mjs';

/**
 * @typedef {object} IdDocumentKind
 * @property {string} kind  ID の接頭辞（REQ など）。ファイル名は `<kind>-NN-<題><suffix>.md`。
 * @property {string} part  front matter の part（形 3 の種類）か、種類の呼び名（形 2 の設計の文書・テスト仕様）。
 * @property {2|3} format  文書の形（front matter の doc_format）。形 3 は要件の層（正本の組の中）、形 2 は設計の層。
 * @property {string} root  置き場の根（案件の根からの役割のフォルダー）。
 * @property {string} directory  根からの置き場（直下だけ。空なら根の直下）。
 * @property {string} suffix  ファイル名の題の後ろに付ける決まった語（テスト仕様の「-テスト仕様」。無ければ空）。
 * @property {string} heading  定義の節の名前（表の行の定義と同じに読ませる時の section.h2）。
 * @property {string} nameColumn  表の行の先頭の列の名前（定義の name。文書の # 見出し）。
 * @property {readonly string[]} sections  本文の必須の節（深さ 2 の見出し）。
 * @property {readonly string[]} fields  front matter の欄（id の後ろ。表の行の列と同じ名前）。
 * @property {Readonly<Record<string, string>>} reverse  欄に書いた ID を、その ID の側から指す関係として読む欄（欄 → 列の名前）。
 *   要求の文書の 機能 は、21 の機能の行の 要求 の列と同じ向き（機能 → 要求）に揃えて読む。
 * @property {string|null} owner  属する先を書く front matter の欄（要求はまとまり）。無ければ null。
 * @property {boolean} acceptance  本文に受入条件の節（「- AC-NN: 本文」）を持つか。
 * @property {string} template  雛形のファイル名（形 3 は harness/templates/requirements-v3/、形 2 は harness/templates/ から）。
 * @property {string|null} defined  ID の定義のある所（21 の表の節。要求の文書は null）。
 */

const REQUIREMENT_ROOT = 'docs/product/requirements';
const designKind = (kind, part, root, template, defined) => Object.freeze({
  kind, part, format: 2, root, directory: '', suffix: '', heading: part, nameColumn: part, sections: Object.freeze([]), fields: Object.freeze([]),
  reverse: Object.freeze({}), owner: null, acceptance: false, template, defined,
});

/** @type {Readonly<Record<string, IdDocumentKind>>} */
export const ID_DOCUMENT_KINDS = Object.freeze({
  REQ: Object.freeze({
    kind: 'REQ', part: '要求', format: 3, root: REQUIREMENT_ROOT, directory: '要求', suffix: '', heading: '要求', nameColumn: '要求',
    sections: Object.freeze(['説明', '業務での使われ方', '受入条件']),
    fields: Object.freeze(['まとまり', '種類', '目標', '出どころ', '状態', '優先度', '未決', '答える人', '機能']),
    reverse: Object.freeze({ 機能: '要求' }),
    owner: 'まとまり', acceptance: true, template: 'requirement.md', defined: null,
  }),
  // 設計の文書（形 2）。ID は要件の層の 21 の表の行で定義し、ここでは採番しない。帳票・処理・連携は 21 の画面の表の行。
  FN: designKind('FN', '機能設計', 'docs/product/functions', 'design-function.md', '機能'),
  UI: designKind('UI', '画面設計', 'docs/product/ui', 'design-screen.md', '画面'),
  RP: designKind('RP', '帳票設計', 'docs/product/ui', 'design-screen.md', '画面'),
  BT: designKind('BT', '処理設計', 'docs/product/functions', 'design-function.md', '画面'),
  IF: designKind('IF', '外部インターフェース設計', 'docs/product/interfaces', 'design-interface.md', '画面'),
  // 要求ごとのテスト仕様（形 2）。ID は要求の ID で、ファイル名は REQ-NN-<題>-テスト仕様.md。
  TEST: Object.freeze({
    kind: 'REQ', part: 'テスト仕様', format: 2, root: 'docs/product/tests', directory: '', suffix: '-テスト仕様', heading: 'テスト仕様', nameColumn: 'テスト仕様',
    sections: Object.freeze(['対象と層', 'テスト一覧']), fields: Object.freeze([]), reverse: Object.freeze({}), owner: null, acceptance: false,
    template: 'requirement-tests.md', defined: null,
  }),
});
/** 設計の文書の種類（21 で定義する ID の接頭辞）。 */
export const DESIGN_DOCUMENT_KINDS = Object.freeze(['FN', 'UI', 'RP', 'BT', 'IF']);
/** 設計の文書の front matter に置いてよい欄（結び付きの欄を持たない。結び付きの正本は要件の層）。 */
export const DESIGN_FRONT_MATTER_KEYS = Object.freeze(['doc_format', 'id', 'title', 'status', 'created', 'updated']);

// 形 3 の part か ID の接頭辞から、要件の層の種類の決まりを引く（無ければ null）。設計の層（形 2）の種類は designDocumentKind で引く。
export function idDocumentKind(partOrKind) {
  const value = String(partOrKind ?? '');
  return Object.values(ID_DOCUMENT_KINDS).find(spec => spec.format === 3 && (spec.part === value || spec.kind === value)) ?? null;
}
// 設計の文書の種類の決まり（ID か接頭辞から。FN-01 も FN も引ける）。無ければ null。
export function designDocumentKind(idOrKind) {
  const kind = String(idOrKind ?? '').replace(/-\d+$/, '');
  return DESIGN_DOCUMENT_KINDS.includes(kind) ? ID_DOCUMENT_KINDS[kind] : null;
}

const escapeRegExp = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fileNamePattern = spec => (spec.suffix
  ? new RegExp(`^(${escapeRegExp(spec.kind)}-\\d+)(?:-[^/]+)?${escapeRegExp(spec.suffix)}\\.md$`)
  : new RegExp(`^(${escapeRegExp(spec.kind)}-\\d+)(?:-[^/]+)?\\.md$`));

// ファイル名（パスの最後）の ID。形に合わなければ null。
export function idFromDocumentName(spec, name) {
  const base = String(name).replaceAll('\\', '/').split('/').pop();
  return fileNamePattern(spec).exec(base)?.[1] ?? null;
}
// 種類の置き場のフォルダー（案件の根から）。
export const idDocumentDirectory = spec => [spec.root, spec.directory].filter(Boolean).join('/');

// ファイル名の題の部分（ファイル名に使えない文字を - にし、長さを詰める）。
export function idDocumentSlug(title, limit = 40) {
  const slug = String(title ?? '').normalize('NFKC').replace(/[\\/:*?"<>|#\s\p{Cc}]+/gu, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return [...slug].slice(0, limit).join('').replace(/[-.]+$/, '');
}

// 文書のファイル名（`REQ-01-<題>.md`。題が空なら `REQ-01.md`。テスト仕様は `REQ-01-<題>-テスト仕様.md`）。
export function idDocumentFileName(spec, id, title) {
  if (!new RegExp(`^${escapeRegExp(spec.kind)}-\\d+$`).test(String(id))) throw new Error(`${spec.kind} の ID でない: ${id}`);
  const slug = idDocumentSlug(title);
  return slug ? `${id}-${slug}${spec.suffix ?? ''}.md` : `${id}${spec.suffix ?? ''}.md`;
}

// 置き場の誤り（無ければ null）。root は置き場の根の前に付くフォルダー（形 3 は正本の組のフォルダー docs/product/requirements）。
// 置き場は root/<directory>/ の直下だけで、ファイル名は `<kind>-NN-<題>.md`、front matter の id はファイル名の ID と同じ。
// root を省くと、種類の決まりの置き場（idDocumentDirectory）と比べる（設計の文書・テスト仕様）。
export function idDocumentPlacementError(spec, path, text, root) {
  const normalized = String(path).replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  const directory = normalized.slice(0, Math.max(slash, 0)), name = normalized.slice(slash + 1);
  const expected = root === undefined ? idDocumentDirectory(spec) : root ? `${root}/${spec.directory}` : spec.directory;
  const label = spec.format === 3 ? `形 3 の文書（part: ${spec.part}）` : `${spec.part}の文書（${spec.kind}）`;
  if (directory !== expected) return `${label}は ${expected}/ の直下だけに置く（場所: ${normalized}）`;
  const fileId = idFromDocumentName(spec, name);
  if (!fileId) return `${label}のファイル名は ${spec.kind}-NN-<題>${spec.suffix ?? ''}.md にする（場所: ${normalized}）`;
  const id = frontMatterValue(text, 'id');
  if (id !== fileId) return `ファイル名の ID（${fileId}）と front matter の id（${id ?? '無し'}）が違う（場所: ${normalized}）`;
  return null;
}

// 役割のフォルダー（docs/product/<role>/）の形 2 の文書が、ID ごとの設計の文書かテスト仕様として扱う物なら、その種類の決まりを返す。
// 見分け方: ファイル名が `<FN|UI|RP|BT|IF>-NN…` で始まるか、front matter の id がその形（設計の文書）。tests/ では、ファイル名が
// `REQ-NN…-テスト仕様.md` か front matter の id が REQ-NN（要求ごとのテスト仕様）。依頼ごとの旧い設計書（<機能名>-機能設計.md）は null。
export function idDesignDocumentKind(path, text) {
  const normalized = String(path).replaceAll('\\', '/');
  const name = normalized.split('/').pop();
  const id = frontMatterValue(text, 'id') ?? '';
  const byName = /^([A-Z]+)-\d+(?![0-9])/.exec(name)?.[1];
  if (normalized.startsWith(`${ID_DOCUMENT_KINDS.TEST.root}/`) && (byName === 'REQ' || /^REQ-\d+$/.test(id))) return ID_DOCUMENT_KINDS.TEST;
  const kind = DESIGN_DOCUMENT_KINDS.includes(byName) ? byName : DESIGN_DOCUMENT_KINDS.find(candidate => new RegExp(`^${candidate}-\\d+$`).test(id));
  return kind ? ID_DOCUMENT_KINDS[kind] : null;
}

// front matter の欄の名前（出てきた順）。
function frontMatterKeys(text) {
  const lines = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0] !== '---') return [];
  const keys = [];
  for (let index = 1; index < lines.length && lines[index] !== '---'; index += 1) {
    const match = /^([^\s:#][^:]*):/.exec(lines[index]);
    if (match) keys.push(match[1].trim());
  }
  return keys;
}

/**
 * ID ごとの設計の文書・要求ごとのテスト仕様の、1 件の形の誤り（純粋な関数。文書の組をまたぐ誤り（同じ ID の 2 本・21 に無い ID・
 * 要求の文書の無いテスト仕様）は design-documents.mjs の designSetErrors が見る）。
 * - 置き場（種類の役割のフォルダーの直下）・ファイル名の形・ファイル名の ID と front matter の id の一致
 * - 設計の文書の front matter は DESIGN_FRONT_MATTER_KEYS だけ（結び付きの欄を持たない）
 * - テスト仕様は front matter に requirement を持たない（要求は id と要求の文書から決まる）
 * @param {string} path  案件の根からの / 区切りの相対パス
 * @param {string} text
 * @returns {{ code: string, message: string }[]}  idDesignDocumentKind が null なら []
 */
export function idDesignDocumentErrors(path, text) {
  const spec = idDesignDocumentKind(path, text);
  if (!spec) return [];
  const errors = [];
  const placement = idDocumentPlacementError(spec, path, text);
  if (placement) errors.push({ code: /ファイル名の ID/.test(placement) ? 'id-document-name-mismatch' : 'id-document-location', message: placement });
  const keys = frontMatterKeys(text);
  if (spec === ID_DOCUMENT_KINDS.TEST) {
    if (keys.includes('requirement')) errors.push({ code: 'id-document-link-field', message: `要求ごとのテスト仕様は front matter に requirement を書かない（要求は id ${frontMatterValue(text, 'id') ?? '—'} の要求の文書から決まる）` });
  } else {
    const extra = keys.filter(key => !DESIGN_FRONT_MATTER_KEYS.includes(key));
    if (extra.length) errors.push({ code: 'id-document-link-field', message: `設計の文書の front matter は ${DESIGN_FRONT_MATTER_KEYS.join('・')} だけにする（結び付きは要件の層の 21 と要求の文書が正本。余分な欄: ${extra.join('、')}）` });
  }
  return errors;
}

// 1 件の文書を、表の行と同じ形の定義の材料にする。fields は front matter の欄（無い欄は空の文字列）。
// columns は表の行と同じ列の名前（nameColumn・ID・fields）→ 文。owner は属する先（要求ならまとまりの名前）。
export function readIdDocument(spec, path, text, title) {
  const id = frontMatterValue(text, 'id');
  const fields = {};
  for (const field of spec.fields) fields[field] = frontMatterValue(text, field) ?? '';
  const name = String(title ?? '').trim();
  const columns = { [spec.nameColumn]: name, ID: id ?? '', ...fields };
  const lines = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const idLine = lines.findIndex((line, index) => index > 0 && /^id:/.test(line)) + 1;
  // front matter の欄ごとの行（1 から。無い欄は id の行）。点検が欄の場所を示すのに使う。
  const close = lines[0]?.trim() === '---' ? lines.findIndex((line, index) => index > 0 && line.trim() === '---') : -1;
  const fieldLines = {};
  for (const field of spec.fields) {
    const index = close > 0 ? lines.slice(1, close).findIndex(line => line.startsWith(`${field}:`)) : -1;
    fieldLines[field] = index >= 0 ? index + 2 : (idLine > 0 ? idLine : 1);
  }
  return {
    id, fileId: idFromDocumentName(spec, path), name, fields, columns, fieldLines, idLine: idLine > 0 ? idLine : 1,
    owner: spec.owner ? (fields[spec.owner].trim() || null) : null,
  };
}
