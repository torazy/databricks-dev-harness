// 既存の案件の要件の文書（旧形式・形 2 の要件定義）を、形 3 の正本の組へ移す時の計画・照合・確定。
// 手順の正本は運用の文書（MIGRATE_GUIDE）。照合の決まり（出どころ・重さ・承認・関係の注記）はこのファイルの各関数の注記に書く。
// 書き直し（意味の判断・地の文を要求の行に割ること）は AI が行い、この道具は次の 3 つだけを行う。
// - 計画（migrate-plan）: docs/product/ を変えず、work/evidence/ の新しいフォルダーに写し・台帳・対応表・ID の対応の表・了承の一覧を書く。
// - 照合（migrate-check）: 書かない。抜け・形・出どころ・穴・段・点検（checkRequirements・checkAnswerImports を直接呼ぶ）を確かめる。
// - 確定（migrate-apply）: 照合が成功した時だけ、依頼の記録の段・受領証の取り消し・状態・作業記録と計画の結び直しを書く。
// 今の作り直しの道具（document-reformat.mjs。形 2 が目的）の動きは変えず、写し・台帳・対応表の解析と照合の部品を使い回す。
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { acceptanceDefinitions } from './acceptance.mjs';
import { documentFormat, frontMatterValue, isFormat3Document } from './document-format.mjs';
import {
  BEFORE_DIRECTORY, DISPOSITIONS, INVENTORY_FILE, KIND_LABELS, LITERAL_KINDS, UNFILLED,
  bodyText, cellText, containsLiteral, containsTableKey, documentInventory, findSection, itemLabel, itemPlacements, localDate, lstatOrNull,
  markerText, pendingGateSessions, preambleTitles, relativePath, renderPendingGates, squash, uncode,
} from './document-reformat.mjs';
import { DOCUMENT_ROLES, FORMAT3_DIRECTORY, FORMAT3_UNIT_PART, REQUIREMENTS_MIGRATION_GUIDE, documentShapeRole, markdownLines, markdownTableCells, normalizeText, productDocumentFiles } from './document-shape.mjs';
import { intakeWork } from './intake.mjs';
import { ID_RECORD_LIMIT, ID_RECORD_PATH, REQUIREMENT_ID_KINDS, REQUIREMENTS_SET_TEMPLATES, productDocumentPath, requirementsSetDocuments, manifestDesignPath } from './product-documents.mjs';
import { ANSWER_IMPORT_RECORD_NAME, approvalReadable, checkAnswerImports, checkRequirements } from './requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { isOpenIssue, issueLinks, unitsOf } from './requirements-weight.mjs';
import { localizeNewSession, sessionRecords } from './session-state.mjs';
import { atomicWrite, exists, parseFrontmatter, pathInside, readJson, sha256, timestamp, withFileLock, writeJson } from './shared.mjs';
import { frozenVerdictArtifacts } from './verdict.mjs';

export const MIGRATE_PLAN_FORMAT = 'harness-document-migrate-plan/1';
export const MIGRATE_DIRECTORY_SUFFIX = '要件の形3への移行';
export const MIGRATE_MAPPING_FILE = '対応表.md';
export const ID_MAP_FILE = 'ID の対応.md';
export const CONSENT_FILE = '了承の一覧.md';
export const APPLY_RECORD_FILE = '確定の記録.json';
export const MIGRATE_MAPPING_COLUMNS = Object.freeze(['行', '旧の項目', '種類', '移した先', '扱い', '理由・備考']);
// 運用の文書は部分 F の統合の後に書く（要件「実装の順番」）。それまでは要件の文書を手順の正本として案内する。
export const MIGRATE_GUIDE = REQUIREMENTS_MIGRATION_GUIDE;
// 移した要求・業務の決まり・非機能の行の出どころ（N は移行の回の番号、M は対応表の行の番号）。
export const MIGRATION_SOURCE = /^移行[（(]\s*第\s*(\d+)\s*回の\s*(\d+)\s*行目\s*[）)]$/;
// 点検の失敗のうち、移行で書いた穴（承認を止める未決）が指していれば許す追跡の失敗（要件「照合」）。
export const ALLOWED_HOLE_CODES = Object.freeze(['requirement-without-function', 'function-without-requirement', 'screen-without-function', 'data-without-function']);
// 移行の照合では数えない点検の code。移した組の雛形の残り・非機能の観点の被覆は、移行の後、まとまりの承認の前に AI が埋め、
// それまでは承認の止め（approvalBlockers の templateRows・uncoveredAspects・heavyAspectProvisional）が承認を止める。
export const APPROVAL_TIME_CODES = Object.freeze(['template-row-left', 'non-functional-aspect-uncovered', 'heavy-aspect-provisional']);
// 決まった理由で削除する旧の項目（計画が対応表に先に書く。書き手が変えてもよい）。
const FIXED_DELETIONS = Object.freeze({
  'item-marker': '旧の目印（<!-- harness:item … -->）は形 3 の文法に合わない。中身は計画のフォルダーの写しに残る',
  question: '旧の質問の番号は形 3 の回答の記録に定義されない。答えの原文は依頼の記録に残り、ID の対応の表が依頼と質問を指す',
});
const HISTORY_DELETION = '形 2 の「変更の履歴」の表は形 3 に無い（経緯は変更/ の記録と Git の履歴が持つ）。中身は計画のフォルダーの写しに残る';
const CLOSED_SESSION_STATUSES = ['completed', 'superseded'];
// 写す機能・画面・データの番号（設計書の一覧の行）。
const COPIED_KINDS = Object.freeze(['FN', 'UI', 'DATA']);
const ID_WORD = /(?<![A-Za-z0-9])[A-Z]+-\d+(?![A-Za-z0-9])/;
const ANY_ID = /(?<![A-Za-z0-9])([A-Z]+)-(\d+)(?![A-Za-z0-9])/g;
// 受入条件の本文に書かれると、形 3 で定義の無くなる ID（旧の質問の番号と、形 2 の文書の ID の種類）。
const VANISHING_KINDS = Object.freeze(['Q', 'REQ', 'TC', 'ARC', 'ENV', 'OPS', 'PLAN']);
const EMPTY_CELL = /^(?:|—|-|–|―|未確定|なし|無し)$/;
const SHARED_KINDS_TO_UNIT = Object.freeze(['BR', 'NF', 'FN', 'UI', 'RP', 'BT', 'IF', 'EX']);
const MIGRATED_ROW_KINDS = Object.freeze(['REQ', 'BR', 'NF']);
const kindOf = id => id.slice(0, id.indexOf('-'));
const textOf = value => (value === undefined || value === null ? '' : String(value).trim());
const outsideParens = text => String(text).replace(/[（(][^（）()]*[）)]/g, ' ');
// 受入条件の本文の末尾の関係の注記（「（要求: …）」「（決まり: …）」）。
const TRAILING_NOTE = /\s*[（(]\s*(?:要求|決まり)\s*[:：]([^（）()]*)[）)]\s*$/;
// 注記の中身として外してよいのは、形 3 の文法（requirements-model.mjs の parseRelationCell）が読む ID の並びだけ。
// ID は形 3 の正本の組の ID の種類（REQUIREMENT_ID_KINDS）、区切りは「、」「,」「，」、範囲は「REQ-01〜REQ-03」。
// ID でない文を含む注記は外さない（受入条件の本文の変更を注記に見せかけて照合を通さないため）。
const NOTE_ID = `(?:${REQUIREMENT_ID_KINDS.join('|')})-\\d+`;
const NOTE_ITEM = `${NOTE_ID}(?:\\s*[〜～~]\\s*${NOTE_ID})?`;
const NOTE_ID_LIST = new RegExp(`^\\s*${NOTE_ITEM}(?:\\s*[、,，]\\s*${NOTE_ITEM})*\\s*$`);
export function stripRelationNotes(body) {
  let text = squash(body);
  for (;;) {
    const match = TRAILING_NOTE.exec(text);
    if (!match || !NOTE_ID_LIST.test(match[1])) return text;
    text = text.slice(0, match.index).trim();
  }
}

// ---- 案件の読み取り ----

async function readText(root, path) { return normalizeText(await readFile(pathInside(root, path), 'utf8')); }

// docs/product/intake/*/intake.json を読む（読めない物は数えない）。
async function intakeRecords(root) {
  const directory = pathInside(root, 'docs/product/intake');
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const records = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const path = `docs/product/intake/${entry.name}/intake.json`;
    try { records.push({ path, manifest: await readJson(pathInside(root, path)) }); } catch { /* 読めない依頼の記録は数えない */ }
  }
  return records.sort((a, b) => a.path.localeCompare(b.path));
}

/** 段のある依頼の記録のうち、作った時刻が最も新しい物の段（board の requirementTier と同じ規則）。無ければ null。 */
export function latestTier(intakes) {
  let best = null;
  for (const { manifest } of intakes) {
    if (![2, 3].includes(manifest?.tier)) continue;
    const key = [String(manifest.createdAt ?? ''), String(manifest.id ?? '')];
    if (!best || key[0] > best.key[0] || (key[0] === best.key[0] && key[1] > best.key[1])) best = { key, tier: manifest.tier };
  }
  return best?.tier ?? null;
}

const SUGGESTED_DESIGN_ROLES = new Set(['functions', 'ui', 'interfaces', 'data']);
// per-id の依頼（documentLayout: "per-id"）は設計の参照を持たないので null（全体設計へ後退しない）。
const designPathOf = manifest => manifestDesignPath(manifest);

// 文書の ID（旧の目印・「文書ID:」の行にある REQ-NN）。
function documentIds(text) {
  const ids = new Set();
  for (const match of text.matchAll(/<!--\s*harness:item\s+(REQ-\d+)\s*-->/g)) ids.add(match[1]);
  for (const match of text.matchAll(/文書ID\s*[:：]\s*(REQ-\d+)/g)) ids.add(match[1]);
  return [...ids].sort();
}

// 文書に出てくる ID（種類を絞る）。
const idsIn = (text, kinds) => new Set([...String(text).matchAll(ANY_ID)].filter(match => kinds.includes(match[1])).map(match => match[0]));

// 了承の一覧に出す、機能ごとの重い行と軽い行の見込み。旧の文書から、要求・業務の決まり・非機能の候補の数を数える（近似。書き直した後の行の数は AI の割り方で変わる）。
// - 業務利用の表（旧形式と形 2 の雛形）: 場面の行ごとに、「通常の流れと結果」の文の区切り（。、；）の数を要求、「例外・取消・やり直し」の区切りの数を業務の決まりとして重く数える。列が無ければ行を要求 1 件。
// - 業務の決まり・要求の節: 箇条書きと表の行を 1 件ずつ重く数える（「使う機能の候補」は数えない）。
// - 非機能の節（「データ・権限・品質・費用」を含む）: 答えのある箇条書きと表の行を 1 件ずつ数え、機密・権限・個人情報・セキュリティ・移行に触れる物を重く、ほかを軽くする（移した非機能の重さの決まりと同じ考え方）。
// 「未確定」だけの行は数えない。
const ESTIMATE_SECTIONS = Object.freeze([
  ['light', /非機能|品質|性能/],
  ['use', /業務利用|利用場面/],
  ['rule', /決まり|ルール/],
  ['requirement', /要求|要件|機能|権限/],
]);
const HEAVY_NONFUNCTIONAL = /機密|権限|個人情報|セキュリティ|移行/;
const clauseCount = text => String(text ?? '').split(/[。、；;]/).map(part => part.trim()).filter(part => part && !EMPTY_CELL.test(part) && !/^未確定/.test(part)).length;
const unanswered = text => { const value = String(text ?? '').trim(); return EMPTY_CELL.test(value) || /^未確定/.test(value); };
export function migrationWeightEstimate(text) {
  const { lines } = markdownLines(text);
  let section = null, heavy = 0, light = 0, header = null, table = 0;
  const count = (body, label = '') => {
    if (section === 'light') { if (HEAVY_NONFUNCTIONAL.test(`${label} ${body}`)) heavy += 1; else light += 1; } else heavy += 1;
  };
  for (const line of lines) {
    if (line.frontMatter || line.fence) continue;
    if (line.heading) {
      if (line.heading.depth <= 3) {
        const title = line.heading.title;
        section = /候補/.test(title) ? null : ESTIMATE_SECTIONS.find(([, pattern]) => pattern.test(title))?.[0] ?? null;
      }
      header = null; table = 0;
      continue;
    }
    const cells = markdownTableCells(line.text);
    if (!cells) {
      header = null; table = 0;
      if (!section || section === 'use') continue;
      const bullet = /^[-*+]\s+(?!\[[ xX]\])(.*)$/.exec(line.text);
      if (!bullet) continue;
      // 「見出し: 答え」の箇条書きは答えだけを見る（雛形の「未確定」は数えない）。
      const split = /^([^:：]*)[:：]\s*(.*)$/.exec(bullet[1]);
      const [label, body] = split ? [split[1], split[2]] : ['', bullet[1]];
      if (unanswered(body)) continue;
      count(body, label);
      continue;
    }
    table += 1;
    if (table === 1) { header = cells.map(cell => cell.trim()); continue; }
    if (cells.every(cell => /^:?-+:?$/.test(cell.trim()))) continue;
    if (!section || unanswered(cells[0]) || cells.every(cell => unanswered(cell))) continue;
    if (section === 'use') {
      const column = pattern => { const index = header?.findIndex(cell => pattern.test(cell)) ?? -1; return index >= 0 ? cells[index] : null; };
      const flow = column(/通常の流れ/), exception = column(/例外/);
      heavy += flow === null || unanswered(flow) ? 1 : Math.max(1, clauseCount(flow));
      if (exception !== null && !unanswered(exception)) heavy += clauseCount(exception);
      continue;
    }
    count(cells.join(' '));
  }
  let acceptance = 0;
  try { acceptance = acceptanceDefinitions(text).length; } catch { acceptance = 0; }
  return { heavy, light, acceptance };
}

// 承認した範囲の確かめの受領証の名前（requirements-approval.mjs の SCOPE_CONFIRMATION_FILE と同じ形。表示の道具を読まないよう写す）。
const SCOPE_CONFIRMATION_FILE = /^requirement-scope-[0-9]{8}-[0-9]{6}-[0-9]{3}(?:-[0-9]+)?\.json$/;

async function approvalsOf(root, session) {
  const list = [];
  let names = [];
  try { names = await readdir(pathInside(root, `work/approvals/${session}`)); } catch { names = []; }
  // 承認した範囲の確かめの受領証（requirement-scope-*.json）は作るものの決定に従う記録なので、移行の計画に並べない。
  for (const name of names.filter(name => name.endsWith('.json') && !SCOPE_CONFIRMATION_FILE.test(name)).sort()) {
    const path = `work/approvals/${session}/${name}`;
    try {
      const receipt = await readJson(pathInside(root, path));
      if (receipt?.decision === 'approved') list.push({ path, gate: receipt.gate ?? name.replace(/\.json$/, ''), decidedAt: receipt.decidedAt ?? null });
    } catch { list.push({ path, gate: '読めない受領証', decidedAt: null }); }
  }
  if (await exists(pathInside(root, `work/verdict/${session}.json`))) list.push({ path: `work/verdict/${session}.json`, gate: '審判の記録（承認前）', decidedAt: null });
  let tasks = [];
  try { tasks = await readdir(pathInside(root, 'work/tasks')); } catch { tasks = []; }
  for (const name of tasks.filter(name => name.endsWith('.md') && name.toLowerCase() !== 'readme.md').sort()) {
    try {
      const fields = parseFrontmatter(await readFile(pathInside(root, `work/tasks/${name}`), 'utf8'));
      if (fields.session === session) list.push({ path: `work/tasks/${name}`, gate: 'task（独立レビューの受領証を含む）', decidedAt: null });
    } catch { /* 読めない task は数えない */ }
  }
  return list;
}

// ---- 計画 ----

/**
 * 移行の計画を新しいフォルダーに書く。docs/product/ は読むだけ。
 * @param {string} root
 * @param {{ out?: string, docs?: string[], designs?: string[], now?: Date }} options
 */
export async function planMigration(root, { out, docs = [], designs = [], now = new Date() } = {}) {
  // 表示/ は道具が正本から作る物なので、移行の対象にも一覧にも入れない。
  const files = (await productDocumentFiles(root)).files.filter(file => !file.path.startsWith(`${FORMAT3_DIRECTORY}/表示/`));
  const roles = new Map(files.map(file => [file.path, file.role]));
  const frozen = await frozenVerdictArtifacts(root);
  if (frozen.unreadable.length) {
    throw new Error(`審判の記録が読めない作業記録があります（${frozen.unreadable.join('、')}）。読めない間は要件の役割のフォルダー全体が凍結されるので、移行の計画を作りません。node tools/harness.mjs verdict status --session <作業記録> で確かめてください。`);
  }
  const frozenPaths = new Set(frozen.paths);
  const intakes = await intakeRecords(root);
  let sessions;
  try { sessions = await sessionRecords(root); } catch (error) { throw new Error(`作業記録を読めません（${error.message}）。進行中の機能を見分けられないので、移行の計画を作りません。`); }

  // 1 件の要件定義が移せるか。移せなければ外す理由の文。
  const exclusion = async (path, depth = 0) => {
    const role = roles.get(path);
    if (role !== 'requirements') return `役割の外（docs/product/requirements/ の要件定義でない${role ? `。役割: ${role}` : ''}）`;
    const text = await readText(root, path);
    if (isFormat3Document(text)) return '形 3 の文書（移行の対象は旧形式と形 2 の要件定義だけ）';
    // ベンチマーク（<機能名>-ベンチマーク.md）は要件定義に添える正解付きの問いで、形 3 にせず形 2 のまま置く。
    // 依頼の記録は要件定義のパスで結ぶので、添える要件定義（依頼の記録の benchmarkPath か front matter の requirement:）とその扱いを理由に書く。
    if (documentShapeRole(path, role) === 'benchmark') {
      const owner = intakes.find(record => record.manifest?.artifacts?.benchmarkPath === path)?.manifest.artifacts.requirementPath ?? frontMatterValue(text, 'requirement');
      const requirement = typeof owner === 'string' && owner && owner !== path && roles.get(owner) === 'requirements' ? owner : null;
      const head = `ベンチマーク（${requirement ? `${requirement} に添える正解付きの問い` : '要件定義に添える正解付きの問い'}。形 3 にせず形 2 のまま置くので移さない）`;
      if (!requirement || depth > 0) return head;
      const ownerReason = await exclusion(requirement, depth + 1);
      return `${head}。添える要件定義は${ownerReason ? `外す: ${ownerReason}` : '移せる'}`;
    }
    if (frozenPaths.has(path)) return '凍結中（承認済みの審判に属する。次の改修の verdict revise の後に移す）';
    const owners = intakes.filter(record => record.manifest?.artifacts?.requirementPath === path);
    if (!owners.length) return '依頼の記録が無い（承認を依頼の記録に結べないので移さない）';
    if (owners.length > 1) return `依頼の記録が ${owners.length} 件ある（${owners.map(record => record.manifest.id).join('、')}。どの承認に結ぶか決まらない）`;
    const active = sessions.filter(record => record.requirement === path && !CLOSED_SESSION_STATUSES.includes(record.status));
    if (active.length) return `進行中（作業記録 ${active.map(record => record.id).join('、')} が終わっていない。終わってから移す）`;
    return null;
  };

  const excluded = [], targets = [];
  if (docs.length) {
    for (const value of docs) {
      const path = relativePath(value, '--doc');
      if (targets.includes(path)) continue;
      if (!roles.has(path)) throw new Error(`--doc ${value} は役割の外です（docs/product/requirements/ の要件定義でない。README.md・standards/・intake/・decisions/ も対象外）。`);
      const reason = await exclusion(path);
      if (reason) throw new Error(`--doc ${path} は移せません: ${reason}。`);
      targets.push(path);
    }
  } else {
    for (const { path, role } of files) {
      if (role !== 'requirements') continue;
      const reason = await exclusion(path);
      if (reason) excluded.push({ path, reason }); else targets.push(path);
    }
    if (!targets.length) throw new Error(`移せる要件定義がありません。外した理由: ${excluded.map(entry => `${entry.path}（${entry.reason}）`).join('、') || '要件定義が無い'}`);
  }
  const designTargets = [];
  for (const value of designs) {
    const path = relativePath(value, '--design');
    if (designTargets.includes(path)) continue;
    const role = roles.get(path);
    if (!role || role === 'requirements') throw new Error(`--design ${value} は役割のフォルダーの設計書（要件の役割の外）ではありません。`);
    if (isFormat3Document(await readText(root, path))) throw new Error(`--design ${path} は形 3 の文書です。`);
    if (frozenPaths.has(path)) throw new Error(`--design ${path} は凍結中（承認済みの審判に属する）です。`);
    designTargets.push(path);
  }
  // --design を省いた時に、了承の一覧で勧める設計書の候補（移す要件定義と同じ依頼の設計書と、同じ名前の機能の設計書）。
  // 設計書を渡さないと機能・画面・データの一覧の行が計画に入らず、形 3 の機能と画面・データへ写せないため。
  // 候補は、一覧の行（機能・画面・外部 IF・データ）を持つ役割の設計書に限る（テスト仕様・全体設計・環境・手順書は形 3 の機能と画面・データへ写す物を持たない）。
  const suggestedDesigns = [];
  if (!designs.length) {
    const offer = async (path, why) => {
      if (typeof path !== 'string' || !SUGGESTED_DESIGN_ROLES.has(roles.get(path)) || frozenPaths.has(path)) return;
      const found = suggestedDesigns.find(entry => entry.path === path);
      if (found) { if (!found.reasons.includes(why)) found.reasons.push(why); return; }
      if (isFormat3Document(await readText(root, path))) return;
      suggestedDesigns.push({ path, reasons: [why] });
    };
    for (const target of targets) {
      const manifest = intakes.find(record => record.manifest?.artifacts?.requirementPath === target)?.manifest;
      if (manifest) {
        for (const key of ['functionsPath', 'uiPath', 'interfacesPath', 'dataPath']) await offer(manifest.artifacts?.[key], `依頼 ${manifest.id} の設計書`);
        await offer(designPathOf(manifest), `依頼 ${manifest.id} の設計書`);
      }
      const name = posix.basename(target).replace(/-要件定義\.md$/i, '').replace(/\.md$/i, '');
      for (const { path, role } of files) if (role !== 'requirements' && posix.basename(path).startsWith(`${name}-`)) await offer(path, `同じ名前の機能（${name}）の設計書`);
    }
    suggestedDesigns.sort((a, b) => a.path.localeCompare(b.path));
  }

  // 形 3 の正本の組（あれば写しを置き、無ければ雛形から作る物を一覧にする）。
  const setFiles = [];
  for (const { path } of files) if (path.startsWith(`${FORMAT3_DIRECTORY}/`) && isFormat3Document(await readText(root, path))) setFiles.push(path);
  let setModel = parseRequirementSet([]);
  if (setFiles.length) setModel = parseRequirementSet(await readRequirementSources(pathInside(root, FORMAT3_DIRECTORY)));
  const setIds = new Set(Object.keys(setModel.definitions));

  // 番号の重なり（受入条件・機能・画面・データ）と、受入条件の本文の定義の無くなる ID。
  const problems = [];
  const plannedAcceptance = new Map();
  const otherRequirementAcceptance = new Map();
  for (const { path, role } of files) {
    if (role !== 'requirements' || targets.includes(path) || setFiles.includes(path)) continue;
    let definitions = [];
    try { definitions = acceptanceDefinitions(await readText(root, path)); } catch { definitions = []; }
    for (const { id } of definitions) otherRequirementAcceptance.set(id, [...(otherRequirementAcceptance.get(id) ?? []), path]);
  }
  const otherFeatureDocs = new Map();
  for (const record of intakes) {
    if (targets.includes(record.manifest?.artifacts?.requirementPath)) continue;
    const artifacts = record.manifest?.artifacts ?? {};
    for (const key of ['requirementPath', 'functionsPath', 'uiPath', 'interfacesPath']) {
      const path = artifacts[key];
      if (typeof path === 'string' && roles.has(path) && !designTargets.includes(path)) otherFeatureDocs.set(path, true);
    }
  }
  const otherIds = new Map();
  for (const path of otherFeatureDocs.keys()) {
    try { for (const id of idsIn(await readText(root, path), COPIED_KINDS)) otherIds.set(id, [...(otherIds.get(id) ?? []), path]); } catch { /* 読めない文書は数えない */ }
  }

  const documents = [];
  let row = 0;
  const copied = new Map();
  for (const path of [...targets, ...designTargets]) {
    const bytes = await readFile(pathInside(root, path));
    const text = normalizeText(bytes.toString('utf8'));
    const role = roles.get(path);
    const kind = role === 'requirements' ? 'requirement' : 'design';
    let items = documentInventory(text, role);
    // 設計書は、要件の段の一覧に当たる機能・画面・データの ID だけを照合する（目印の ID も、形 3 では表の ID として写すので ID として数える）。
    if (kind === 'design') {
      const seen = new Set();
      items = items.filter(item => ['id', 'item-marker'].includes(item.kind) && COPIED_KINDS.includes(kindOf(item.key)) && !seen.has(item.key) && seen.add(item.key))
        .map(item => ({ ...item, kind: 'id', text: item.kind === 'item-marker' ? markerText(item.key) : item.text }));
    }
    items = items.map(item => ({ ...item, row: (row += 1) }));
    const record = kind === 'requirement' ? intakes.find(entry => entry.manifest?.artifacts?.requirementPath === path) : null;
    documents.push({ path, role, kind, sha256: sha256(bytes), intake: record?.manifest.id ?? null, docIds: kind === 'requirement' ? documentIds(text) : [], estimate: kind === 'requirement' ? migrationWeightEstimate(text) : null, items });
    if (kind === 'requirement') {
      let definitions = [];
      try { definitions = acceptanceDefinitions(text); } catch { definitions = []; }
      const own = new Set(documentIds(text));
      for (const { id, body } of definitions) {
        if (plannedAcceptance.has(id)) problems.push(`受入条件の番号の重なり: ${id}（${plannedAcceptance.get(id)} と ${path}）`);
        plannedAcceptance.set(id, path);
        for (const other of otherRequirementAcceptance.get(id) ?? []) problems.push(`受入条件の番号の重なり: ${id}（${path} と ${other}）`);
        if (setIds.has(id)) problems.push(`受入条件の番号の重なり: ${id}（${path} と形 3 の正本の組）`);
        const vanishing = [...body.matchAll(ANY_ID)].filter(match => VANISHING_KINDS.includes(match[1]) || own.has(match[0])).map(match => match[0]);
        if (vanishing.length) problems.push(`受入条件の本文に定義の無くなる ID: ${path} の ${id} に ${[...new Set(vanishing)].join('、')}（受入条件の本文は変えないので、形 3 で定義の無い ID になる）`);
      }
    }
    for (const id of idsIn(text, COPIED_KINDS)) {
      if (setIds.has(id)) problems.push(`写す番号の重なり: ${id}（${path} と形 3 の正本の組）`);
      for (const other of otherIds.get(id) ?? []) problems.push(`写す番号の重なり: ${id}（${path} と ${other}）`);
      copied.set(id, path);
    }
  }
  if (problems.length) throw new Error(['移行の計画を作りません（番号を付け直すと内容の変更になるので、移行の外で人と決めてください）。', ...[...new Set(problems)].map(problem => `- ${problem}`)].join('\n'));

  // 計画のフォルダー（新しいフォルダーだけ）と移行の回の番号。
  const planPath = relativePath(out ?? `work/evidence/${localDate(now)}-${MIGRATE_DIRECTORY_SUFFIX}`, '--out');
  // 直下の 1 段に限る（移行の回の番号は work/evidence/ の直下の計画だけを数えるので、深い所に置くと同じ番号が振られる）。
  if (!planPath.startsWith('work/evidence/') || planPath.split('/').length !== 3) throw new Error(`--out は work/evidence/ の直下の新しいフォルダー（work/evidence/NEW_DIR。深いフォルダーは不可）にしてください（既存の証拠を上書きしない）: ${planPath}`);
  const absolute = pathInside(root, planPath, '--out');
  if (await lstatOrNull(absolute)) throw new Error(`${planPath} は既にあります。上書きしません。--out で別の新しいフォルダーを指定してください。`);
  const round = (await previousRounds(root)).reduce((max, value) => Math.max(max, value), 0) + 1;
  const createdAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  // 番号の記録の上限を超える番号は、形 3 の組の有無にかかわらず、フォルダーを作る前に止めて一覧にする
  // （組がある案件でも、移した後に requirements id が記録を読めずに止まるため）。
  const numbers = await recordedNumbers(root, files);
  if (numbers.overLimit.length) throw new Error(['移行の計画を作りません（番号を付け直すと内容の変更になるので、移行の外で人と決めてください）。', ...[...new Set(numbers.overLimit)].map(problem => `- ${problem}`)].join('\n'));
  // 形 3 の組が無ければ、組の下書きの中身をフォルダーを作る前に用意する（雛形が読めない時に半端な計画を残さない）。
  const draft = setFiles.length ? null : await prepareSetDraft(root, { createdAt, highest: numbers.highest, title: intakes.find(entry => entry.manifest?.artifacts?.requirementPath === targets[0])?.manifest.title });
  await mkdir(dirname(absolute), { recursive: true });
  try { await mkdir(absolute); } catch (error) { if (error.code === 'EEXIST') throw new Error(`${planPath} は既にあります。上書きしません。`); throw error; }
  const copy = async (path, bytes) => {
    const target = join(absolute, BEFORE_DIRECTORY, ...path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx' });
  };
  for (const document of documents) await copy(document.path, await readFile(pathInside(root, document.path)));
  const set = { exists: setFiles.length > 0, files: [], create: [] };
  for (const path of setFiles) { const bytes = await readFile(pathInside(root, path)); await copy(path, bytes); set.files.push({ path, sha256: sha256(bytes) }); }
  if (!set.exists) {
    set.create = draft.set.map(entry => entry.path);
    set.draft = await writeSetDraft(absolute, planPath, draft);
  }
  const record = path => intakes.find(entry => entry.manifest?.artifacts?.requirementPath === path);
  const intakeList = [];
  for (const document of documents.filter(entry => entry.kind === 'requirement')) {
    const { path: manifestPath, manifest } = record(document.path);
    intakeList.push({
      id: manifest.id, manifest: manifestPath, requirementPath: document.path, sessionId: manifest.sessionId, sessionPath: manifest.artifacts.sessionPath,
      planPath: manifest.artifacts.planPath, designPath: designPathOf(manifest), createdAt: manifest.createdAt ?? null, tier: manifest.tier ?? null,
      approval: manifest.approval ? { decidedAt: manifest.approval.decidedAt ?? null, via: manifest.approval.via ?? null } : null,
      approvals: await approvalsOf(root, manifest.sessionId),
      reanswer: reanswerQuestions(manifest),
      questions: (manifest.questions ?? []).map(question => ({ id: question.id, status: question.status ?? null, answeredVia: question.answeredVia ?? null })),
    });
  }
  const tier = latestTier(intakes);
  const inventory = { format: MIGRATE_PLAN_FORMAT, round, createdAt, plan: planPath, guide: MIGRATE_GUIDE, tier: { latest: tier }, set, documents, intakes: intakeList, excluded, suggestedDesigns };
  await writeFile(join(absolute, INVENTORY_FILE), `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx' });
  await writeFile(join(absolute, MIGRATE_MAPPING_FILE), renderMigrationMapping(inventory), { flag: 'wx' });
  await writeFile(join(absolute, ID_MAP_FILE), renderIdMap(inventory), { flag: 'wx' });
  await writeFile(join(absolute, CONSENT_FILE), renderConsent(inventory, await productDocumentPath(root)), { flag: 'wx' });
  const pendingGates = await pendingGateSessions(root);
  const warning = renderPendingGates(pendingGates);
  const count = documents.reduce((sum, document) => sum + document.items.length, 0);
  return {
    plan: planPath, round, documents: documents.map(({ path, kind, items }) => ({ path, kind, items: items.length })), excluded, items: count, pendingGates, tier,
    suggestedDesigns: suggestedDesigns.map(entry => entry.path), draft: set.draft?.directory ?? null,
    summary: `${planPath} に形 3 への移行の計画（第 ${round} 回）を書きました（要件定義 ${targets.length} 件・設計書 ${designTargets.length} 件・項目 ${count} 件。外した要件定義 ${excluded.length} 件）。docs/product/ は変えていません。${CONSENT_FILE} を利用者に見せて了承を得てから、要件定義を元のパスのまま形 3 のまとまりの文書に書き直し、${MIGRATE_MAPPING_FILE} を埋めて node tools/harness.mjs docs migrate-check --plan ${planPath} で照合してください。${set.draft ? `形 3 の組が無いので、${set.draft.directory}/ に組の下書きと番号の記録を作りました（${FORMAT3_DIRECTORY}/ へ写してから書き直す）。` : ''}${suggestedDesigns.length ? `設計書を指定していません。機能・画面・データを移すなら --design に足す候補: ${suggestedDesigns.map(entry => entry.path).join('、')}（新しい計画を作り直す）。` : ''}${warning ? `\n${warning}` : ''}`,
  };
}

// 形 3 の組が無い案件で、計画のフォルダーの中に組の下書きを作る（docs/product/ は変えない）。
// - 雛形（harness/templates/requirements-v3/）の置き換え（製品の名前・作った時刻）を済ませた共有の正本 9 本。
// - 「答える人」の表は、読み取り（requirements-model.mjs の productTable('答える人', '呼び名') と列「主に読むまとまり」）が読める列にする。
//   列「主に読むまとまり」が無いと、まとまりの行が誰の回答の画面にも出ず、重い行に印を付ける道が無くなるため。
// - 番号の記録.json（requirements id が読む形）。製品の文書に書かれた要求・受入条件・機能・画面・データなどの番号を使用済みとして載せる
//   （旧の文書の番号を新しい行に使い回さないため。問い Q は採番の下限があるので載せない）。
export const DRAFT_DIRECTORY = '下書き';
const ANSWERERS_TABLE = /(##\s+答える人\s*\n\n)\|[^\n]*\|\n\|[^\n]*\|\n\|[^\n]*\|/;
const READABLE_ANSWERERS = '| 呼び名 | 誰か | 主に読むまとまり |\n|---|---|---|\n| 未確定 | 未確定 | 未確定 |';
const RECORDED_KINDS = Object.freeze(REQUIREMENT_ID_KINDS.filter(kind => kind !== 'Q'));
// 製品の文書に書かれた番号（種類ごとの最大）と、番号の記録の上限を超える番号の一覧（読むだけ）。
async function recordedNumbers(root, files) {
  const highest = {};
  const overLimit = [];
  for (const { path } of files) {
    let text = '';
    try { text = await readText(root, path); } catch { continue; }
    for (const match of text.matchAll(ANY_ID)) {
      if (!RECORDED_KINDS.includes(match[1])) continue;
      const value = Number(match[2]);
      // 上限を超える番号は記録に載せられない（requirements id が記録を読めずに止まる）。番号の重なりと同じく、計画を止めて一覧にする。
      if (!Number.isSafeInteger(value) || value > ID_RECORD_LIMIT) { overLimit.push(`番号の記録の上限（${ID_RECORD_LIMIT}）を超える番号: ${match[0]}（${path}）`); continue; }
      highest[match[1]] = Math.max(highest[match[1]] ?? 0, value);
    }
  }
  return { highest, overLimit };
}
// 下書きの中身を作る（書かない）。計画のフォルダーを作る前に呼び、雛形が読めない時は何も書かずに失敗する。
async function prepareSetDraft(root, { createdAt, highest, title }) {
  let product = '';
  try { product = String(JSON.parse(await readFile(pathInside(root, 'product.config.json'), 'utf8'))?.displayName ?? ''); } catch { product = ''; }
  product = squash(product.replace(/[|\r\n]/g, ' ')) || squash(String(title ?? '').replace(/[|\r\n]/g, ' ')) || '製品';
  // 目的と範囲の文書の名前は決めつけない（案件に今ある名前、無ければ新しい名前）。
  const productPath = await productDocumentPath(root);
  const set = REQUIREMENTS_SET_TEMPLATES.map(entry => (entry.template === 'product' ? { ...entry, path: productPath } : entry));
  const documents = await requirementsSetDocuments({ createdAt, updatedAt: createdAt }, { requirementsSet: set }, { product });
  const contents = Object.entries(documents).map(([path, content]) => [path, path === productPath ? content.replace(ANSWERERS_TABLE, `$1${READABLE_ANSWERERS}`) : content]);
  const idRecord = Object.fromEntries(Object.keys(highest).sort().map(kind => [kind, highest[kind]]));
  contents.push([ID_RECORD_PATH, `${JSON.stringify({ schemaVersion: 1, highest: idRecord }, null, 2)}\n`]);
  return { contents, idRecord, set };
}
async function writeSetDraft(absolute, planPath, { contents, idRecord }) {
  for (const [path, text] of contents) {
    const target = join(absolute, DRAFT_DIRECTORY, ...path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, { flag: 'wx' });
  }
  return { directory: `${planPath}/${DRAFT_DIRECTORY}/${FORMAT3_DIRECTORY}`, files: contents.map(([path]) => path), idRecord };
}

// 会話で記録し直す人の判断の問い（経路の無い答えと、--via chat の答え）。
function reanswerQuestions(manifest) {
  let unrouted = [];
  try { unrouted = intakeWork(manifest).humanRouteReanswers.map(question => question.id); } catch { unrouted = []; }
  const chat = (manifest.questions ?? []).filter(question => question.status === 'answered' && question.answeredVia === 'chat').map(question => question.id);
  return { unrouted, chat };
}

async function previousRounds(root) {
  const rounds = [];
  let entries = [];
  try { entries = await readdir(pathInside(root, 'work/evidence'), { withFileTypes: true }); } catch { entries = []; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const value = JSON.parse(await readFile(pathInside(root, `work/evidence/${entry.name}/${INVENTORY_FILE}`), 'utf8'));
      if (value?.format === MIGRATE_PLAN_FORMAT && Number.isSafeInteger(value.round)) rounds.push(value.round);
    } catch { /* 移行の計画でないフォルダー */ }
  }
  return rounds;
}

const code = text => `\`${text}\``;

export function renderMigrationMapping(inventory) {
  const lines = ['# 形 3 への移行の対応表', '',
    `計画のフォルダー: ${code(inventory.plan)}（移行の第 ${inventory.round} 回。作成 ${inventory.createdAt}）。`, '',
    `移した要求・業務の決まり・非機能の行の出どころは「移行（第 ${inventory.round} 回の M 行目）」と書く（M はこの表の「行」の番号。括弧の中にも外にも ID の形の語を書かない）。`,
    `各行の「移した先」（${code('path')} か ${code('path#節')}。形 3 の正本の組か形 2 の設計書）・「扱い」（${DISPOSITIONS.join(' / ')}）・「理由・備考」（削除は必須）を埋める。「行」「旧の項目」「種類」は書き換えない。目印と旧の質問の番号は決まった理由で削除として先に書いてある。`, ''];
  for (const document of inventory.documents) {
    lines.push(`## ${code(document.path)}`, '', `| ${MIGRATE_MAPPING_COLUMNS.join(' | ')} |`, `|${MIGRATE_MAPPING_COLUMNS.map(() => '---').join('|')}|`);
    for (const item of document.items) {
      const fixed = FIXED_DELETIONS[item.kind] ?? (item.kind === 'heading' && /^##\s+変更の履歴$/.test(item.key) ? HISTORY_DELETION : null);
      lines.push(`| ${item.row} | ${cellText(itemLabel(item))} | ${KIND_LABELS[item.kind]} | ${fixed ? '—' : UNFILLED} | ${fixed ? '削除' : UNFILLED} | ${fixed ?? UNFILLED} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function renderIdMap(inventory) {
  const lines = ['# ID の対応の表', '', `移行の第 ${inventory.round} 回。旧の文書の ID・旧の質問の番号・依頼の ID・受領証の日付は、ここに置く（移した行の出どころには書かない）。「新しい要求の ID」は書き直しの時に埋める。`, '',
    '## 文書', '', '| 旧の文書 | 旧の文書の ID | 依頼の ID | 受領証の日付 | 新しい要求の ID |', '|---|---|---|---|---|'];
  for (const document of inventory.documents.filter(entry => entry.kind === 'requirement')) {
    const intake = inventory.intakes.find(entry => entry.requirementPath === document.path);
    const receipt = intake?.approvals.find(entry => entry.gate === 'product-intent');
    lines.push(`| ${cellText(document.path)} | ${document.docIds.join('、') || '—'} | ${cellText(intake?.id ?? '—')} | ${receipt?.decidedAt ?? intake?.approval?.decidedAt ?? '—'} | ${UNFILLED} |`);
  }
  lines.push('', '## 旧の質問', '', '| 依頼の ID | 旧の質問の番号 | 状態 | 答えの経路 |', '|---|---|---|---|');
  for (const intake of inventory.intakes) for (const question of intake.questions) lines.push(`| ${cellText(intake.id)} | ${question.id} | ${question.status ?? '—'} | ${question.answeredVia ?? '経路なし'} |`);
  lines.push('');
  return lines.join('\n');
}

function renderConsent(inventory, productPath) {
  const requirementDocs = inventory.documents.filter(entry => entry.kind === 'requirement');
  const lines = ['# 移行の了承の一覧', '', `移行の第 ${inventory.round} 回（計画のフォルダー ${code(inventory.plan)}）。移行の了承の時に利用者に見せる。`, '',
    '## 移せる件数と外した理由', '', `移す要件定義: ${requirementDocs.length} 件。外した要件定義: ${inventory.excluded.length} 件。`, ''];
  for (const document of requirementDocs) lines.push(`- 移す: ${code(document.path)}`);
  for (const entry of inventory.excluded) lines.push(`- 外す: ${code(entry.path)} — ${entry.reason}`);
  lines.push('', '## 移す機能と段の見立て', '',
    inventory.tier.latest ? `段: ${inventory.tier.latest}（段のある依頼の記録のうち作った時刻が最も新しい物の段。照合はこれと同じ段を求める）。` : '段: 段のある依頼の記録が無い。2 か 3 を了承の時に決め、照合と確定に --tier で渡す。',
    `答える人とまとまりの順番は、了承の時に利用者が決めた値を ${code(productPath)} に書く。`, '');
  lines.push(inventory.set.exists ? `形 3 の正本の組: あり（${inventory.set.files.length} 件。写しを ${code(BEFORE_DIRECTORY)} に置いた）。` : `形 3 の正本の組: 無い。雛形から作る物: ${inventory.set.create.map(code).join('、')}。`, '');
  if (inventory.set.draft) {
    lines.push(`- 下書き: 書き直しの前に、${code(`${inventory.set.draft.directory}/`)} の組の下書き（雛形の置き換え済み。「答える人」の表は列「主に読むまとまり」付き）と ${code(ID_RECORD_PATH.split('/').pop())}（旧の文書の番号を使用済みとして載せた）を ${code(`${FORMAT3_DIRECTORY}/`)} へ写してから書き直す（新しい番号は node tools/harness.mjs requirements id で採る）。`, '');
  }
  if (inventory.suggestedDesigns?.length) {
    lines.push('## --design に足すとよい物', '',
      '設計書を指定していないので、機能・画面・データの一覧の行が計画に入っていない（形 3 の機能と画面・データへ写せない）。移す要件定義と同じ依頼か同じ名前の機能の設計書の候補を、--design に足して計画を作り直すとよい。', '');
    for (const entry of inventory.suggestedDesigns) lines.push(`- ${code(entry.path)} — ${entry.reasons.join('、')}`);
    lines.push('');
  }
  lines.push('## 古くなる承認と受領証', '', '移す前の承認は、移した文書の承認として扱わない。確定のコマンドが作るものの承認の受領証を取り消す。受入条件に関係の注記を足すと、受入条件の本文を範囲に含むほかの承認と受領証も古くなる。', '');
  for (const intake of inventory.intakes) {
    if (!intake.approvals.length) lines.push(`- ${intake.id}: 承認・受領証なし`);
    for (const entry of intake.approvals) lines.push(`- ${intake.id}: ${code(entry.path)}（${entry.gate}${entry.decidedAt ? `、${entry.decidedAt}` : ''}）`);
  }
  lines.push('', '## 会話で記録し直す人の判断の問い', '', '前の答えをまとめて案として人に見せ、人の 1 回の了承で intake answer --via chat --quote で記録し直す（経路の無い答えは承認を通らない。--via chat の答えも会話の記録が消えていれば承認の時に断られる）。', '');
  for (const intake of inventory.intakes) {
    lines.push(`- ${intake.id}: 経路の無い答え ${intake.reanswer.unrouted.join('、') || 'なし'}。--via chat の答え ${intake.reanswer.chat.join('、') || 'なし'}。`);
  }
  lines.push('', '## 機能ごとの重い行と軽い行の見込み', '', '移した機能の要求と業務の決まりは全部が重い行（業務の人が回答の画面の印で確かめるまで承認を通さない）。非機能は機密・権限・個人情報・移行に触れる物が重く、ほかは軽い。見込みは旧の文書の要求・業務の決まり・非機能の候補の数（業務利用の表の「通常の流れと結果」「例外・取消・やり直し」の文の区切り、業務の決まりと要求の箇条書きと表の行、非機能の節の答えのある箇条書きと表の行）で、書き直した後の行の数は割り方で変わる。', '',
    '| 文書 | 重い行の見込み | 軽い行の見込み | 受入条件 |', '|---|---|---|---|');
  for (const document of requirementDocs) lines.push(`| ${cellText(document.path)} | ${document.estimate.heavy} | ${document.estimate.light} | ${document.estimate.acceptance} |`);
  lines.push('');
  return lines.join('\n');
}

// ---- 照合 ----

async function readMigrationInventory(root, planPath) {
  let raw;
  try { raw = JSON.parse(await readFile(join(pathInside(root, planPath, '--plan'), INVENTORY_FILE), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') throw new Error(`${planPath}/${INVENTORY_FILE} がありません。`); throw error; }
  if (raw?.format !== MIGRATE_PLAN_FORMAT || !Number.isSafeInteger(raw.round) || !Array.isArray(raw.documents) || !Array.isArray(raw.intakes) || !raw.set) throw new Error(`${planPath}/${INVENTORY_FILE} の形式が ${MIGRATE_PLAN_FORMAT} でない。`);
  for (const document of raw.documents) {
    if (typeof document?.path !== 'string' || relativePath(document.path, 'inventory の path') !== document.path || !DOCUMENT_ROLES.includes(document.role)
      || !/^[0-9a-f]{64}$/.test(document.sha256 ?? '') || !Array.isArray(document.items)) throw new Error(`${planPath}/${INVENTORY_FILE} の文書の記載が不正: ${JSON.stringify(document?.path)}`);
    for (const item of document.items) if (!Object.hasOwn(KIND_LABELS, item?.kind) || typeof item.key !== 'string' || !item.key || !Number.isSafeInteger(item.row)) throw new Error(`${planPath}/${INVENTORY_FILE} の項目の記載が不正: ${document.path}`);
  }
  return raw;
}

/** 移行の対応表を読む（節（## `path`）ごとの行）。 */
export function parseMigrationMapping(text) {
  const { lines } = markdownLines(text);
  const documents = new Map(), problems = [];
  let current = null, table = null;
  for (const line of lines) {
    if (line.fence || line.frontMatter) continue;
    if (line.heading) {
      table = null;
      if (line.heading.depth !== 2) continue;
      const path = uncode(line.heading.title);
      if (documents.has(path)) problems.push(`${MIGRATE_MAPPING_FILE}: 文書 ${path} の節が 2 つある（${line.number} 行目）`);
      current = { path, rows: [] };
      documents.set(path, current);
      continue;
    }
    const cells = markdownTableCells(line.text);
    if (!cells) { table = null; continue; }
    if (!current) { problems.push(`${MIGRATE_MAPPING_FILE}: 文書の節の外に表の行がある（${line.number} 行目）`); continue; }
    if (!table) {
      table = true;
      if (cells.join('\u0000') !== MIGRATE_MAPPING_COLUMNS.join('\u0000')) problems.push(`${MIGRATE_MAPPING_FILE}: ${current.path} の表の見出しが | ${MIGRATE_MAPPING_COLUMNS.join(' | ')} | でない（${line.number} 行目）`);
      continue;
    }
    if (cells.every(cell => /^:?-+:?$/.test(cell))) continue;
    if (cells.length !== MIGRATE_MAPPING_COLUMNS.length) { problems.push(`${MIGRATE_MAPPING_FILE}: ${current.path} の行の列の数が ${MIGRATE_MAPPING_COLUMNS.length} でない（${line.number} 行目）`); continue; }
    const [number, label, kind, target, disposition, reason] = cells.map(uncode);
    current.rows.push({ number: /^\d+$/.test(number) ? Number(number) : null, label, kind, target, disposition, reason, line: line.number });
  }
  return { documents, problems };
}

/** 移した行の出どころの問題（無ければ null）。round は計画の回、rows は対応表の行の番号 → 扱い。 */
export function migrationSourceProblem(source, { round, movedRows }) {
  const text = textOf(source);
  if (ID_WORD.test(text)) return `出どころ「${text}」に ID の形の語がある（旧の質問の番号・文書の ID は ID の対応の表に置く）`;
  if (/依頼/.test(outsideParens(text))) return `出どころ「${text}」の括弧の外に「依頼」がある（承認の止めが人の言葉と読むため、移した行には書かない）`;
  const match = MIGRATION_SOURCE.exec(text);
  if (!match) return `出どころ「${text || '（空）'}」が「移行（第 ${round} 回の M 行目）」の形でない`;
  if (Number(match[1]) !== round) return `出どころ「${text}」の回の番号が計画の第 ${round} 回と違う`;
  if (!movedRows.has(Number(match[2]))) return `出どころ「${text}」の行 ${match[2]} が、対応表の「移した」の行に無い`;
  return null;
}

function acceptanceMigrated(scope, item) {
  const body = squash(item.text);
  let definitions = null;
  try { definitions = acceptanceDefinitions(scope); } catch { definitions = null; }
  const entry = definitions?.find(definition => definition.id === item.key);
  if (entry) return stripRelationNotes(entry.body) === body;
  return squash(scope).includes(`${item.key}: ${body}`);
}

const setRelative = path => path.slice(FORMAT3_DIRECTORY.length + 1);

/**
 * 計画と書き直した文書を照合する（書かない）。満たさない物を problems に集める（1 件でもあれば失敗）。
 * @param {string} root
 * @param {{ plan: string, tier?: number|string }} options
 */
export async function checkMigration(root, { plan, tier: tierOption } = {}) {
  const planPath = relativePath(plan, '--plan');
  const planRoot = pathInside(root, planPath, '--plan');
  const inventory = await readMigrationInventory(root, planPath);
  const problems = [];
  let mapping;
  try { mapping = parseMigrationMapping(await readFile(join(planRoot, MIGRATE_MAPPING_FILE), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') throw new Error(`${planPath}/${MIGRATE_MAPPING_FILE} がありません。`); throw error; }
  problems.push(...mapping.problems);
  const counts = { documents: inventory.documents.length, items: 0, moved: 0, deleted: 0 };
  const readTarget = async path => {
    try {
      const info = await lstatOrNull(pathInside(root, path, '移した先'));
      return info?.isFile() ? normalizeText(await readFile(pathInside(root, path), 'utf8')) : null;
    } catch { return null; }
  };
  const inventoried = new Set(inventory.documents.map(document => document.path));
  for (const path of mapping.documents.keys()) if (!inventoried.has(path)) problems.push(`${MIGRATE_MAPPING_FILE}: 計画に無い文書の節 ${path}`);
  const movedRows = new Set();
  const oldAcceptance = new Set();

  // 1. 写しと台帳と対応表。
  for (const document of inventory.documents) {
    counts.items += document.items.length;
    let before = null;
    try { before = await readFile(join(planRoot, BEFORE_DIRECTORY, ...document.path.split('/'))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let placements = { preamble: new Set(), ledger: new Set() };
    if (!before) problems.push(`${document.path}: ${BEFORE_DIRECTORY}/ の写しが無い`);
    else if (sha256(before) !== document.sha256) problems.push(`${document.path}: ${BEFORE_DIRECTORY}/ の写しの hash が台帳（${INVENTORY_FILE}）と違う（写しが書き換えられている）`);
    else placements = itemPlacements(normalizeText(before.toString('utf8')), document.role);
    const section = mapping.documents.get(document.path);
    if (!section) { problems.push(`${document.path}: ${MIGRATE_MAPPING_FILE} に文書の節が無い（項目 ${document.items.length} 件が未対応）`); continue; }
    const used = new Set();
    for (const item of document.items) {
      if (item.kind === 'acceptance') oldAcceptance.add(item.key);
      const kindLabel = KIND_LABELS[item.kind];
      const label = itemLabel(item);
      const name = `${document.path}: ${item.row} 行目の${kindLabel}「${label}」`;
      const rows = section.rows.filter(row => row.number === item.row);
      rows.forEach(row => used.add(row));
      if (!rows.length) { problems.push(`${name}の行が対応表に無い`); continue; }
      if (rows.length > 1) { problems.push(`${name}の行が対応表に ${rows.length} 行ある`); continue; }
      const [row] = rows;
      if (row.kind !== kindLabel || (row.label !== label && row.label !== item.key)) { problems.push(`${name}: 対応表の ${row.line} 行目の「旧の項目」「種類」が台帳と違う（書き換えない）`); continue; }
      if (!DISPOSITIONS.includes(row.disposition)) { problems.push(`${name}: 扱いが「${row.disposition}」（${DISPOSITIONS.join(' か ')}にする）`); continue; }
      if (row.disposition === '削除') {
        if (item.kind === 'acceptance') { problems.push(`${name}: 受入条件は削除できない（ID と本文を変えずに、移した文書の受入条件の節へ移す）`); continue; }
        if (!row.reason || row.reason === UNFILLED) problems.push(`${name}: 削除の理由が無い`);
        else counts.deleted += 1;
        continue;
      }
      const target = /^(.+?\.md)(?:#(.+))?$/i.exec(row.target ?? '');
      if (!row.target || row.target === UNFILLED || !target) { problems.push(`${name}: 移した先が無い（path か path#節 で書く）`); continue; }
      let targetPath;
      try { targetPath = relativePath(target[1], '移した先'); } catch (error) { problems.push(`${name}: ${error.message}`); continue; }
      const text = await readTarget(targetPath);
      if (text === null) { problems.push(`${name}: 移した先の文書 ${targetPath} が無い`); continue; }
      const format = documentFormat(text);
      const inSet = targetPath.startsWith(`${FORMAT3_DIRECTORY}/`) && format === 3;
      const inDesign = format === 2 && /^docs\/product\/[^/]+\//.test(targetPath) && !targetPath.startsWith(`${FORMAT3_DIRECTORY}/`);
      if (!inSet && !inDesign) { problems.push(`${name}: 移した先 ${targetPath} が形 3 の正本の組（${FORMAT3_DIRECTORY}/ の doc_format: 3）か形 2 の設計書でない`); continue; }
      if (item.kind === 'acceptance' && targetPath !== document.path) { problems.push(`${name}: 受入条件の移した先は、元のパスのまとまりの文書（${document.path}）`); continue; }
      const heading = target[2]?.trim();
      if (item.kind === 'heading' && !heading) {
        if (!placements.preamble.has(`heading\u0000${item.key}`)) { problems.push(`${name}: 見出しの移した先は path#節 で書く（path だけで書けるのは最初の ## より前の見出しだけ）`); continue; }
        if (!preambleTitles(text).includes(item.key.replace(/^#{1,6}\s+/, '')) && (!row.reason || row.reason === UNFILLED)) { problems.push(`${name}: 移した先の冒頭に同じ見出しが無い。改名の理由を「理由・備考」に書く`); continue; }
        counts.moved += 1; movedRows.add(item.row);
        continue;
      }
      let scope;
      if (heading) {
        const found = findSection(text, heading);
        if (found.missing) { problems.push(`${name}: 移した先の文書 ${targetPath} に節「${heading}」が無い`); continue; }
        if (found.ambiguous) { problems.push(`${name}: 移した先の文書 ${targetPath} に節「${heading}」の見出しが ${found.ambiguous.length} 個ある。一意な上位の節を指す`); continue; }
        if (item.kind === 'heading' && heading !== item.key.replace(/^#{1,6}\s+/, '') && (!row.reason || row.reason === UNFILLED)) { problems.push(`${name}: 移した先の節「${heading}」の文字が旧の見出しと違う。改名・統合の理由を「理由・備考」に書く`); continue; }
        scope = item.kind === 'acceptance' ? text : found.text;
      } else scope = bodyText(text);
      if (LITERAL_KINDS.includes(item.kind) && !containsLiteral(scope, item)) { problems.push(`${name}: 移した先 ${row.target} に ${item.kind === 'item-marker' ? markerText(item.key) : item.key} が無い`); continue; }
      if (item.kind === 'acceptance' && !acceptanceMigrated(scope, item)) { problems.push(`${name}: 移した先 ${row.target} の ${item.key} の本文が旧と違う（末尾の関係の注記を除き、空白をまとめて比べる。外す注記は「（要求: REQ-NN、…）」「（決まり: BR-NN、…）」のような ID の並びだけで、ID でない文を含む注記は本文として比べる。受入条件の文の変更は移行とは別の変更にする）`); continue; }
      if (item.kind === 'table-key' && !containsTableKey(scope, item.key)) { problems.push(`${name}: 移した先 ${row.target} にキー「${item.key}」が無い`); continue; }
      counts.moved += 1; movedRows.add(item.row);
    }
    for (const row of section.rows) if (!used.has(row)) problems.push(`${document.path}: 対応表の ${row.line} 行目（${row.kind}「${row.label}」）が台帳の項目に無い`);
  }

  // 2. 移す前の形 3 の組の写し。
  const beforeSources = [];
  for (const entry of inventory.set.files ?? []) {
    let bytes = null;
    try { bytes = await readFile(join(planRoot, BEFORE_DIRECTORY, ...entry.path.split('/'))); } catch { bytes = null; }
    if (!bytes) { problems.push(`${entry.path}: 移す前の形 3 の組の写しが無い`); continue; }
    if (sha256(bytes) !== entry.sha256) { problems.push(`${entry.path}: 移す前の形 3 の組の写しの hash が台帳と違う`); continue; }
    beforeSources.push({ path: setRelative(entry.path), text: bytes.toString('utf8') });
  }
  const beforeModel = parseRequirementSet(beforeSources);
  const beforeIds = new Set(Object.keys(beforeModel.definitions));

  // 3. 段。
  const intakes = await intakeRecords(root);
  const planIntakeIds = new Set(inventory.intakes.map(intake => intake.id));
  const latest = latestTier(intakes.filter(record => !planIntakeIds.has(record.manifest?.id)));
  let tier = null;
  if (tierOption !== undefined && tierOption !== null && tierOption !== '') {
    tier = Number(tierOption);
    if (![2, 3].includes(tier)) throw new Error(`--tier は 2 か 3 です（指定: ${tierOption}）。`);
  }
  if (latest !== null && tier !== null && tier !== latest) problems.push(`段: 指定の段 ${tier} が、段のある依頼の記録のうち作った時刻が最も新しい物の段 ${latest} と違う（board はこの規則で製品の段を決める）`);
  tier ??= latest;
  if (tier === null) problems.push('段: 段のある依頼の記録が無い。了承の時に決めた段を --tier 2 か 3 で渡す');

  // 4. 形 3 の組の読み取り。
  const dir = pathInside(root, FORMAT3_DIRECTORY);
  const sources = await readRequirementSources(dir);
  const model = parseRequirementSet(sources);
  const migratedUnits = [];
  for (const document of inventory.documents.filter(entry => entry.kind === 'requirement')) {
    const intake = inventory.intakes.find(entry => entry.requirementPath === document.path);
    const text = await readTarget(document.path);
    if (text === null) { problems.push(`${document.path}: 書き直した要件定義が無い（元のパスのまま形 3 のまとまりの文書に書く）`); continue; }
    const field = key => frontMatterValue(text, key);
    if (documentFormat(text) !== 3) problems.push(`${document.path}: front matter が doc_format: 3 でない`);
    if (field('part') !== FORMAT3_UNIT_PART) problems.push(`${document.path}: front matter が part: ${FORMAT3_UNIT_PART} でない`);
    if (field('status') !== 'draft') problems.push(`${document.path}: front matter が status: draft でない（移す前の承認は移した文書の承認として扱わない）`);
    const from = field('migrated_from') ?? '';
    const missing = [...document.docIds, document.path].filter(value => !from.includes(value));
    if (missing.length) problems.push(`${document.path}: front matter の migrated_from に旧の文書の ID とパスが無い（${missing.join('、')}）`);
    const expected = intake ? `docs/product/intake/${intake.id}/intake.json` : null;
    if (field('intake') !== expected) problems.push(`${document.path}: front matter の intake: が計画の依頼の記録（${expected ?? '無し'}）と違う`);
    const unit = model.documents.find(entry => entry.path === setRelative(document.path))?.unit;
    if (unit) migratedUnits.push(unit);
    else if (document.path.startsWith(`${FORMAT3_DIRECTORY}/`) && !document.path.slice(FORMAT3_DIRECTORY.length + 1).includes('/')) problems.push(`${document.path}: 形 3 のまとまりの文書として読めない（# の題が要る）`);
    else problems.push(`${document.path}: ${FORMAT3_DIRECTORY}/ の直下に無い（形 3 のまとまりの文書にならない）`);
  }

  // 5. 移行で足した行（移す前の組に無い ID の定義）。
  const added = Object.values(model.definitions).filter(definition => !beforeIds.has(definition.id));
  for (const definition of added.filter(entry => entry.kind === 'AC')) {
    if (!oldAcceptance.has(definition.id)) problems.push(`受入条件 ${definition.id}（${definition.document}）: 旧の一覧と移す前の形 3 の組に無い受入条件の ID（新しい受入条件は移行とは別の変更にする）`);
  }
  const holes = model.issues.filter(issue => !beforeIds.has(issue.id));
  const holeLinked = new Set();
  for (const issue of holes) {
    const stops = isOpenIssue(issue) && approvalReadable(issue) && (issue.approval.scope === 'all' || issue.approval.units.some(unit => migratedUnits.includes(unit)));
    if (!stops) problems.push(`未決 ${issue.id}（${issue.document}）: 移行で書いた穴が、移したまとまりの承認を止めていない（開いた未決で、承認の列を「止める（まとまり名）」か「止める（全部）」にする）`);
    if (Object.hasOwn(issue.columns, '出どころ')) {
      const problem = migrationSourceProblem(issue.columns['出どころ'], { round: inventory.round, movedRows });
      if (problem) problems.push(`未決 ${issue.id}: ${problem}`);
    }
    if (stops) for (const id of issueLinks(model, issue.id)) holeLinked.add(id);
  }
  for (const definition of added) {
    if (MIGRATED_ROW_KINDS.includes(definition.kind)) {
      const problem = migrationSourceProblem(definition.source, { round: inventory.round, movedRows });
      if (problem) problems.push(`${definition.id}（${definition.document}）: ${problem}`);
      // 状態は「合意待ち」だけ。合意は人の確かめを飛ばし、不採用・取り下げは承認の止め（approvalBlockers）から外れる。
      // 旧の文書で閉じていた行は移さず、対応表で削除にして理由を書く。
      const status = textOf(definition.status);
      if (status !== '合意待ち') problems.push(`${definition.id}（${definition.document}）: 移した行の状態が「${status || '（空）'}」（「合意待ち」にする。人の確かめは回答の画面で行う。旧の文書で閉じていた行は移さず、対応表で削除にして理由を書く）`);
    }
    if (definition.kind === 'EX') {
      const example = model.examples.find(entry => entry.id === definition.id);
      const answer = textOf(example?.columns?.['人の答え']);
      if (!EMPTY_CELL.test(answer) && !/^まだ聞いていない/.test(answer)) problems.push(`${definition.id}（${definition.document}）: 移した例の「人の答え」が空でない（写すと軽い例が確かめ済みに見える）`);
    }
    if (definition.unit === null && SHARED_KINDS_TO_UNIT.includes(definition.kind) && !holeLinked.has(definition.id)) {
      if (!unitsOf(model, definition.id).some(unit => migratedUnits.includes(unit))) problems.push(`${definition.id}（${definition.document}）: 移した共有の行が、移したまとまり（${migratedUnits.join('、') || '無し'}）の要求を指していない`);
    }
  }

  // 6. 点検（正本の点検の関数と回答の取り込みの照合を直接呼ぶ）。点検にも取り込みの記録を渡す（渡さないと、印の指紋・× ？ の解け・
  //    画面の答えを見ず、承認の止めと数え方がずれる）。
  let recordText = null;
  try { recordText = await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (tier !== null) {
    const { errors } = checkRequirements({ files: sources, model, tier, answerImportRecord: recordText });
    for (const error of errors) {
      if (ALLOWED_HOLE_CODES.includes(error.code) && error.id && holeLinked.has(error.id)) continue;
      // 雛形の残りと非機能の観点は、移した文書の写しの忠実さではなく、承認の前に埋めること（承認の止め approvalBlockers が止める）。
      if (APPROVAL_TIME_CODES.includes(error.code)) continue;
      const allowedHint = ALLOWED_HOLE_CODES.includes(error.code) ? '（移行で書いた穴の未決が指していない）' : '';
      problems.push(`点検 ${error.code}: ${error.document ?? ''}${error.line ? ` の ${error.line} 行目` : ''} ${error.detail ?? ''}${allowedHint}`.replace(/\s+/g, ' ').trim());
    }
  }
  for (const error of checkAnswerImports({ files: sources, model, recordText }).errors) problems.push(`取り込みの照合 ${error.code}: ${error.document ?? ''} ${error.detail ?? ''}`.replace(/\s+/g, ' ').trim());

  const pendingGates = await pendingGateSessions(root);
  const warning = renderPendingGates(pendingGates);
  return { ok: problems.length === 0, plan: planPath, round: inventory.round, tier, units: migratedUnits, holes: holes.map(issue => issue.id), ...counts, problems, pendingGates, warnings: warning ? [warning] : [] };
}

export function renderMigrationCheck(report) {
  const warnings = report.warnings?.length ? `\n${report.warnings.join('\n')}` : '';
  if (report.ok) return `形 3 への移行の照合: 合格（第 ${report.round} 回。段 ${report.tier}。文書 ${report.documents} 件・項目 ${report.items} 件。移した ${report.moved} 件・削除 ${report.deleted} 件。穴 ${report.holes.length} 件）。機械の照合は抜けと形まで。意味が保たれているか・出どころと穴の付け方は独立レビューで確かめ、docs migrate-apply で確定する。${warnings}`;
  return [`形 3 への移行の照合: 不合格（満たさない物 ${report.problems.length} 件）。`, ...report.problems.map(problem => `- ${problem}`)].join('\n') + warnings;
}

// ---- 確定 ----

function migrationSession(manifest, { sessionId, requirementPath, designPath, planPath, at, round }) {
  return localizeNewSession(`---
id: ${sessionId}
title: ${manifest.title}（形 3 への移行 第 ${round} 回）
status: active
intent: define
provider: unspecified
phase: define
gate: product-intent
gate_status: pending
iteration: 0
started: ${at}
updated: ${at}
last_checkpoint: ${at}
requirement: ${requirementPath}
architecture: ${designPath}
plan: ${planPath}
worktree: unassigned
branch: unassigned
resources: none
---

# 作業セッション: ${manifest.title}（形 3 への移行 第 ${round} 回）

## Objective

要件定義を形 3 のまとまりの文書へ移し、まとまりごとの承認をやり直す。

## Verified current state

- 移行の照合と確定が済んだ（\`docs/product/intake/${manifest.id}/intake.json\`）。移す前の承認は取り消した。要件はたたき台で、作るものはまだ承認されていない。

## Next actions

- 表示を作り、人の判断の問いを会話で記録し直し、業務の人が回答の画面で重い行の印と穴の問いに答える。取り込み・反映・点検の後に承認をやり直す。

## Blockers and human gates

- 作るものについての利用者の承認待ち（まとまりごとの承認）。
`);
}

function migrationPlan(manifest, { requirementPath, designPath, at, round, planPath }) {
  return `---
id: ${manifest.id}-migrate-${round}-plan
status: blocked-on-intent
requirement: ${requirementPath}
architecture: ${designPath}
updated: ${at}
---

# ${manifest.title} — 形 3 への移行の実行計画（第 ${round} 回）

移行の計画のフォルダー: \`${planPath}\`。前の作業記録と計画は書き換えない（依頼の記録の履歴の欄が指す）。

## 進め方

1. 表示を作る（requirements views --write）。
2. 人の判断の問いを、前の答えをまとめて案として見せ、人の 1 回の了承で会話で記録し直す。
3. 業務の人が回答の画面で答える（重い行の印と、穴の問い）。書き出しを取り込み、AI が穴の答えを反映する。
4. 点検の後に、まとまりごとの承認をやり直す（intake approve か board のボタン）。
`;
}

/**
 * 照合が成功した時だけ確定する。失敗の時は何も書かない。
 * @param {string} root
 * @param {{ plan: string, tier?: number|string, now?: Date }} options
 */
export async function applyMigration(root, { plan, tier, now = new Date() } = {}) {
  const report = await checkMigration(root, { plan, tier });
  if (!report.ok) return { ok: false, report };
  const planRoot = pathInside(root, report.plan, '--plan');
  const recordPath = join(planRoot, APPLY_RECORD_FILE);
  if (await exists(recordPath)) throw new Error(`${report.plan}/${APPLY_RECORD_FILE} があります（この計画は確定済み）。もう一度移すなら新しい計画を作ってください。`);
  const inventory = await readMigrationInventory(root, report.plan);
  const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  // 書く前に、作る作業記録と計画が無いことと、依頼の記録が計画の時と同じ結びであることを確かめる。
  const steps = [];
  for (const intake of inventory.intakes) {
    const manifestPath = pathInside(root, intake.manifest);
    const manifest = await readJson(manifestPath);
    if (manifest.artifacts?.requirementPath !== intake.requirementPath || manifest.sessionId !== intake.sessionId) throw new Error(`依頼の記録 ${intake.manifest} の要件のパスか作業記録が計画の時と違います。新しい計画を作ってください。`);
    const sessionId = `${manifest.id}-migrate-${inventory.round}`;
    const sessionPath = `work/sessions/${sessionId}.md`;
    const planPath = `work/plans/${manifest.id}-移行${inventory.round}-実行計画.md`;
    for (const path of [sessionPath, planPath]) if (await exists(pathInside(root, path))) throw new Error(`${path} は既にあります。上書きしません。`);
    steps.push({ intake, manifestPath, manifest, sessionId, sessionPath, planPath });
  }
  const done = [];
  for (const step of steps) {
    await withFileLock(step.manifestPath, async () => {
      const manifest = await readJson(step.manifestPath);
      const designPath = designPathOf(manifest) ?? 'unassigned';
      await writeFile(pathInside(root, step.planPath), migrationPlan(manifest, { requirementPath: step.intake.requirementPath, designPath, at, round: inventory.round, planPath: report.plan }), { flag: 'wx' });
      await writeFile(pathInside(root, step.sessionPath), migrationSession(manifest, { sessionId: step.sessionId, requirementPath: step.intake.requirementPath, designPath, planPath: step.planPath, at, round: inventory.round }), { flag: 'wx' });
      const receiptPath = `work/approvals/${manifest.sessionId}/product-intent.json`;
      let revoked = null;
      if (await exists(pathInside(root, receiptPath))) {
        const previous = await readJson(pathInside(root, receiptPath));
        if (previous?.decision === 'approved') {
          await writeJson(pathInside(root, receiptPath), { ...previous, decision: 'revoked', revokedAt: at, reason: `Requirement migrated to doc_format 3 (round ${inventory.round}); the approval before the migration is not the approval of the migrated document.` });
          revoked = receiptPath;
        }
      }
      const history = { round: inventory.round, plan: report.plan, migratedAt: at, sessionId: manifest.sessionId, sessionPath: manifest.artifacts.sessionPath, planPath: manifest.artifacts.planPath, tier: manifest.tier ?? null, status: manifest.status ?? null, revokedReceipt: revoked };
      if (manifest.approval) { manifest.approvalHistory = [...(manifest.approvalHistory ?? []), manifest.approval]; delete manifest.approval; }
      manifest.migrationHistory = [...(manifest.migrationHistory ?? []), history];
      manifest.tier = report.tier;
      manifest.sessionId = step.sessionId;
      manifest.artifacts = { ...manifest.artifacts, sessionPath: step.sessionPath, planPath: step.planPath };
      const work = intakeWork(manifest);
      manifest.status = work.agentInvestigations.length || work.humanDecisionTopics.length ? 'needs-answers' : 'ready-for-approval';
      manifest.updatedAt = at;
      await writeJson(step.manifestPath, manifest);
      done.push({ intake: manifest.id, manifest: step.intake.manifest, tier: report.tier, status: manifest.status, session: step.sessionPath, plan: step.planPath, previous: { sessionId: history.sessionId, sessionPath: history.sessionPath, planPath: history.planPath }, revokedReceipt: revoked });
    });
  }
  const record = { format: 'harness-document-migrate-apply/1', round: inventory.round, plan: report.plan, appliedAt: at, tier: report.tier, intakes: done };
  await atomicWrite(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return { ok: true, report, record };
}

// ---- CLI ----

const USAGE = {
  'migrate-plan': 'docs migrate-plan [--out work/evidence/NEW_DIR] [--doc docs/product/requirements/FILE.md (repeat)] [--design docs/product/ROLE/FILE.md (repeat)]',
  'migrate-check': 'docs migrate-check --plan work/evidence/DIR [--tier 2|3] [--json]',
  'migrate-apply': 'docs migrate-apply --plan work/evidence/DIR [--tier 2|3] [--json]',
};
export const MIGRATE_SUBCOMMANDS = Object.freeze(Object.keys(USAGE));
export const MIGRATE_USAGE = USAGE;

function parseArguments(subcommand, args) {
  const allowed = subcommand === 'migrate-plan' ? { valued: ['--out', '--doc', '--design'], flags: [] } : { valued: ['--plan', '--tier'], flags: ['--json'] };
  const options = { doc: [], design: [] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (allowed.flags.includes(token)) { options[token.slice(2)] = true; continue; }
    if (!allowed.valued.includes(token)) throw new Error(`docs ${subcommand} に指定できない引数: ${token}。使い方: ${USAGE[subcommand]}`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} に値がありません。使い方: ${USAGE[subcommand]}`);
    index += 1;
    if (token === '--doc' || token === '--design') options[token.slice(2)].push(value);
    else if (options[token.slice(2)] !== undefined) throw new Error(`${token} は 1 回だけ指定してください。`);
    else options[token.slice(2)] = value;
  }
  return options;
}

// tools/harness.mjs の docs 分岐（migrate-*）。引数の誤り・計画の拒否は例外（終了コード 1）。照合の不合格・確定の拒否は終了コード 1。
export async function documentMigrateCommand(root, subcommand, args = []) {
  if (!Object.hasOwn(USAGE, subcommand)) throw new Error(`docs の移行のサブコマンドは ${Object.keys(USAGE).join('・')} です。`);
  const options = parseArguments(subcommand, args);
  if (subcommand === 'migrate-plan') {
    const report = await planMigration(root, { out: options.out, docs: options.doc, designs: options.design });
    return { stdout: report.summary, exitCode: 0, report };
  }
  if (!options.plan) throw new Error(`--plan を指定してください。使い方: ${USAGE[subcommand]}`);
  if (subcommand === 'migrate-check') {
    const report = await checkMigration(root, { plan: options.plan, tier: options.tier });
    return { stdout: options.json ? JSON.stringify(report, null, 2) : renderMigrationCheck(report), exitCode: report.ok ? 0 : 1, report };
  }
  const result = await applyMigration(root, { plan: options.plan, tier: options.tier });
  if (!result.ok) {
    const text = `${renderMigrationCheck(result.report)}\n照合が不合格なので確定しませんでした（何も書いていません）。`;
    return { stdout: options.json ? JSON.stringify(result, null, 2) : text, exitCode: 1, report: result.report };
  }
  const lines = [`形 3 への移行を確定しました（第 ${result.record.round} 回。段 ${result.record.tier}）。記録: ${result.report.plan}/${APPLY_RECORD_FILE}。`,
    ...result.record.intakes.map(entry => `- ${entry.intake}: 状態 ${entry.status}。新しい作業記録 ${entry.session}・計画 ${entry.plan}${entry.revokedReceipt ? `。取り消した受領証 ${entry.revokedReceipt}` : ''}`),
    '次: requirements views --write で表示を作り、人の判断の問いを会話で記録し直し、回答の画面の答えを取り込んでから、まとまりごとの承認をやり直してください。'];
  return { stdout: options.json ? JSON.stringify(result, null, 2) : lines.join('\n'), exitCode: 0, report: result };
}
