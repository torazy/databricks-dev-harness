// 旧形式の設計書を新しい形（doc_format: 2）に作り直す時の計画と照合。
// 作り直しそのもの（意味の判断）はエージェントが行い、この道具は「項目が抜けていない」ことだけを機械で照合する。
// 手順は docs/harness/operations/DOCUMENT_REFORMAT.md。plan は docs/product/ を変えず、work/evidence/ の新しいフォルダーにだけ書く（既存の証拠を上書きしない）。
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { acceptanceDefinitions } from './acceptance.mjs';
import { DOCUMENT_ROLES, HISTORY_HEADING, QUESTION_LEDGER_HEADING, REFORMAT_GUIDE, isCurrentDocumentFormat, markdownLines, markdownTableCells, normalizeText, documentShapeRole, productDocumentFiles, productDocumentShape } from './document-shape.mjs';
import { isFormat3Document } from './document-format.mjs';
import { sessionRecords } from './session-state.mjs';
import { pathInside, sha256 } from './shared.mjs';

export const PLAN_FORMAT = 'harness-document-reformat-plan/1';
export const PLAN_DIRECTORY_SUFFIX = '設計書の作り直し';
export const MAPPING_FILE = '対応表.md';
export const INVENTORY_FILE = 'inventory.json';
export const BEFORE_DIRECTORY = 'before';
export const MAPPING_COLUMNS = Object.freeze(['旧の項目', '種類', '移した先', '扱い', '理由・備考']);
export const UNFILLED = '未記入';
export const DISPOSITIONS = Object.freeze(['移した', '削除']);
// 種類（inventory の kind）と対応表の「種類」の列の日本語。
export const KIND_LABELS = Object.freeze({ heading: '見出し', id: 'ID', acceptance: '受入条件', question: '質問', 'item-marker': '目印', 'table-key': '表のキー' });
// 移した先に同じ文字列が要る種類（ID・受入条件の ID・質問・目印）。受入条件はさらに本文が旧と同じであること、
// 表のキーはキーの文字列があること、見出しは path#節 で節を指し、節の見出しの文字が違う（改名・統合）なら理由・備考が要る。
// ただし最初の ## より前の見出し（文書の題）は path だけでもよく、その時は移した先の冒頭に同じ文字の見出しが無ければ理由・備考が要る。
export const LITERAL_KINDS = Object.freeze(['id', 'acceptance', 'question', 'item-marker']);
// path だけの移した先で探さない節（## の深さ）。履歴の行の関連ID・台帳の回答だけでは本文に移したことにならない。
export const EXCLUDED_SECTIONS = Object.freeze([HISTORY_HEADING, QUESTION_LEDGER_HEADING]);
// 承認待ちを数えない作業記録の状態（終わった・置き換えられた記録）。
const CLOSED_SESSION_STATUSES = ['completed', 'superseded'];
// product-documents.mjs の ID の接頭辞と同じ規則（TC を含む）。
const ID_PREFIXES = ['REQ', 'AC', 'FN', 'TC', 'UI', 'IF', 'DATA', 'ARC', 'ENV', 'OPS', 'PLAN'];
const ID_PATTERN = new RegExp(`\\b(?:${ID_PREFIXES.join('|')})-\\d+\\b`, 'g');
const QUESTION_PATTERN = /\bQ-\d+\b/g;
const MARKER_PATTERN = /^\s*<!--\s*harness:item\s+([A-Za-z0-9][A-Za-z0-9-]*)\s*-->\s*$/;
const KIND_ORDER = ['heading', 'item-marker', 'acceptance', 'id', 'question', 'table-key'];
const LABEL_LIMIT = 60;

const shorten = (text, limit = LABEL_LIMIT) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);
export const squash = text => String(text).replace(/\s+/g, ' ').trim();
export const markerText = key => `<!-- harness:item ${key} -->`;

// 旧形式の文書から、照合する項目（見出し・ID・受入条件・質問・目印・表の 1 列目のキー）を文書の順に取り出す。同じ kind と key は 1 件にまとめる。
export function documentInventory(text, role) {
  const found = scanItems(text, role).found;
  const seen = new Set();
  const ordered = found.sort((a, b) => a.number - b.number || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  const items = [];
  for (const item of ordered) {
    const identity = itemIdentity(item);
    if (seen.has(identity)) continue;
    seen.add(identity);
    items.push({ id: `I-${String(items.length + 1).padStart(4, '0')}`, kind: item.kind, key: item.key, text: item.text });
  }
  return items;
}

const itemIdentity = item => `${item.kind}\u0000${item.key}`;

// 旧文書での項目の位置。照合で before/ の写しから求める（inventory.json の形は変えない）。
// preamble: 最初の ## より前にだけある見出し（文書の題など）。節が無いので path だけで移した先にできる。
// ledger: すべての出現が質問台帳の節（## 確認済みの回答 — 正本の質問台帳 とその中の ### Q-xx）の中にある項目。台帳は道具が管理し、作り直しでも位置と中身を変えないので、台帳の節を移した先にできる。
// 台帳の外にも出てくる項目は ledger に入れない（本文の出現を本文へ移したかを確かめるため）。
export function itemPlacements(text, role) {
  const { lines, found } = scanItems(text, role);
  const firstSection = lines.find(line => line.heading?.depth === 2);
  const preambleEnd = firstSection ? firstSection.number : Infinity;
  const ledgerLines = new Set(excludedRanges(lines).filter(range => range.title === QUESTION_LEDGER_HEADING).flatMap(range => lines.slice(range.start, range.end).map(line => line.number)));
  const every = predicate => {
    const result = new Map();
    for (const item of found) {
      const identity = itemIdentity(item);
      result.set(identity, (result.get(identity) ?? true) && predicate(item));
    }
    return new Set([...result].filter(([, value]) => value).map(([identity]) => identity));
  };
  return { preamble: every(item => item.kind === 'heading' && item.number < preambleEnd), ledger: every(item => ledgerLines.has(item.number)) };
}

// 最初の ## より前の見出しの文字（文書の題など）。
export function preambleTitles(text) {
  const titles = [];
  for (const line of markdownLines(text).lines) {
    if (!line.heading) continue;
    if (line.heading.depth === 2) break;
    titles.push(line.heading.title);
  }
  return titles;
}

// 項目の出現をすべて（まとめる前）、行番号つきで取り出す。
function scanItems(text, role) {
  const { lines } = markdownLines(text);
  const found = [];
  const add = (kind, key, value, number) => { if (key) found.push({ kind, key, text: value, number }); };
  let acceptance = [];
  if (role === 'requirements') {
    // 受入条件の解析（acceptance.mjs）が通る文書だけ受入条件として数える。通らない時も AC-xx は ID として残る。
    try { acceptance = acceptanceDefinitions(normalizeText(text)); } catch { acceptance = []; }
  }
  const acceptanceKeys = new Set(acceptance.map(entry => entry.id));
  const markerKeys = new Set();
  lines.forEach(line => {
    if (line.frontMatter || line.fence) return;
    const marker = line.text.match(MARKER_PATTERN);
    if (marker) { markerKeys.add(marker[1]); add('item-marker', marker[1], markerText(marker[1]), line.number); }
  });
  for (const entry of acceptance) {
    const line = lines.find(candidate => !candidate.fence && !candidate.frontMatter && new RegExp(`(?:^|[\\s*+-])${entry.id.replace(/[-]/g, '\\-')}\\s*:`).test(candidate.text));
    // 受入条件の本文は全文（空白を 1 つにまとめる）。照合で移した先の本文と比べる。対応表の「旧の項目」は itemLabel で短くする。
    add('acceptance', entry.id, squash(entry.body), line?.number ?? 0);
  }
  let table = null;
  lines.forEach((line, index) => {
    if (line.frontMatter || line.fence) { table = null; return; }
    if (MARKER_PATTERN.test(line.text)) return;
    if (line.heading) add('heading', `${'#'.repeat(line.heading.depth)} ${line.heading.title}`, line.heading.title, line.number);
    for (const match of line.text.matchAll(ID_PATTERN)) if (!acceptanceKeys.has(match[0]) && !markerKeys.has(match[0])) add('id', match[0], shorten(line.text.trim()), line.number);
    for (const match of line.text.matchAll(QUESTION_PATTERN)) add('question', match[0], shorten(line.text.trim()), line.number);
    if (line.heading) { table = null; return; }
    const cells = markdownTableCells(line.text);
    if (!cells) { table = null; return; }
    if (!table) {
      const next = lines[index + 1] && !lines[index + 1].fence ? markdownTableCells(lines[index + 1].text) : null;
      table = { header: true, valid: Boolean(next && next.length && next.every(cell => /^:?-+:?$/.test(cell))), row: 0 };
      return;
    }
    table.row += 1;
    if (!table.valid || table.row === 1) return;
    const key = cells[0]?.trim();
    if (key && key !== '未確定') add('table-key', key, shorten(cells.join(' | ')), line.number);
  });
  return { lines, found };
}

// 対応表の「旧の項目」の文字。受入条件は ID と本文の頭、それ以外は key。照合は label か key のどちらかと一致すればよい。
export function itemLabel(item) {
  return item.kind === 'acceptance' && item.text ? shorten(`${item.key} ${item.text}`) : item.key;
}

function codeSpan(text) {
  const runs = text.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(0, ...runs.map(run => run.length)) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}
const escapeCell = text => text.replaceAll('|', '\\|');
export function cellText(text) { return text ? escapeCell(codeSpan(text)) : ''; }
export function uncode(text) {
  const match = /^(`+)([\s\S]*?)\1$/.exec(text.trim());
  if (!match) return text.trim();
  const inner = match[2];
  return inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') ? inner.slice(1, -1) : inner;
}

export function localDate(now) {
  const pad = value => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function relativePath(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} に repo 相対の path を指定してください。`);
  const path = value.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!path || isAbsolute(value) || /^[A-Za-z]:/.test(path) || path.startsWith('/') || path.split('/').some(part => part === '..' || part === '.' || part === '')) {
    throw new Error(`${label} は repo 相対の path にしてください（絶対パス・".."は不可）: ${value}`);
  }
  return path;
}

export async function lstatOrNull(path) {
  try { return await lstat(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function renderMapping({ planPath, createdAt, documents }) {
  const lines = ['# 設計書の作り直しの対応表', '',
    `計画のフォルダー: \`${planPath}\`（作成 ${createdAt}）。手順は \`${REFORMAT_GUIDE}\`。`, '',
    `各行の「移した先」（\`path\` か \`path#節\`。見出しは \`path#節\`。最初の \`##\` より前の見出し（文書の題）だけは \`path\` でもよい）・「扱い」（${DISPOSITIONS.join(' / ')}）・「理由・備考」（削除と、見出しの文字を変えた時は必須）を埋める。「旧の項目」と「種類」は書き換えない。`, ''];
  for (const document of documents) {
    lines.push(`## ${codeSpan(document.path)}`, '', `| ${MAPPING_COLUMNS.join(' | ')} |`, `|${MAPPING_COLUMNS.map(() => '---').join('|')}|`);
    for (const item of document.items) lines.push(`| ${cellText(itemLabel(item))} | ${KIND_LABELS[item.kind]} | ${UNFILLED} | ${UNFILLED} | ${UNFILLED} |`);
    lines.push('');
  }
  return lines.join('\n');
}

// 旧形式の設計書の作り直しの計画を新しいフォルダーに書く。docs/product/ は読むだけ。
export async function planReformat(root, { out, docs = [], now = new Date() } = {}) {
  const { files } = await productDocumentFiles(root);
  const roles = new Map(files.map(file => [file.path, file.role]));
  let targets;
  if (docs.length) {
    targets = [];
    for (const value of docs) {
      const path = relativePath(value, '--doc');
      if (!roles.has(path)) throw new Error(`--doc ${value} は役割のフォルダー（docs/product/ の ${DOCUMENT_ROLES.join('・')}）の設計書ではありません。README.md・standards/・intake/・decisions/ は対象外です。`);
      if (targets.includes(path)) continue;
      const text = await readFile(join(root, path), 'utf8');
      if (isFormat3Document(text)) throw new Error(`--doc ${path} は形 3（doc_format: 3。製品に 1 組の要件の正本）です。作り直しの対象は旧形式の設計書だけで、形 3 の文書は作り直しません。`);
      if (isCurrentDocumentFormat(text)) throw new Error(`--doc ${path} は既に新しい形（doc_format: 2）です。作り直しの対象は旧形式の設計書だけです。`);
      targets.push(path);
    }
  } else {
    targets = [];
    for (const { path } of files) if (!isCurrentDocumentFormat(await readFile(join(root, path), 'utf8'))) targets.push(path);
    if (!targets.length) throw new Error('旧形式の設計書がありません（役割のフォルダーの設計書はすべて新しい形です）。作り直しは不要です。');
  }
  const planPath = relativePath(out ?? `work/evidence/${localDate(now)}-${PLAN_DIRECTORY_SUFFIX}`, '--out');
  if (!planPath.startsWith('work/evidence/') || planPath.split('/').length < 3) throw new Error(`--out は work/evidence/ の下の新しいフォルダーにしてください（証拠の置き場所。既存の証拠を上書きしない）: ${planPath}`);
  const absolute = pathInside(root, planPath, '--out');
  if (await lstatOrNull(absolute)) throw new Error(`${planPath} は既にあります。上書きしません。--out で別の新しいフォルダーを指定してください。`);
  await mkdir(dirname(absolute), { recursive: true });
  try { await mkdir(absolute); }
  catch (error) { if (error.code === 'EEXIST') throw new Error(`${planPath} は既にあります。上書きしません。--out で別の新しいフォルダーを指定してください。`); throw error; }
  const createdAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const documents = [];
  for (const path of targets) {
    const bytes = await readFile(join(root, path));
    const copy = join(absolute, BEFORE_DIRECTORY, ...path.split('/'));
    await mkdir(dirname(copy), { recursive: true });
    await writeFile(copy, bytes, { flag: 'wx' });
    const role = roles.get(path);
    documents.push({ path, role, sha256: sha256(bytes), items: documentInventory(bytes.toString('utf8'), role) });
  }
  const inventory = { format: PLAN_FORMAT, createdAt, guide: REFORMAT_GUIDE, plan: planPath, documents };
  await writeFile(join(absolute, INVENTORY_FILE), `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx' });
  await writeFile(join(absolute, MAPPING_FILE), renderMapping({ planPath, createdAt, documents }), { flag: 'wx' });
  const count = documents.reduce((sum, document) => sum + document.items.length, 0);
  const pendingGates = await pendingGateSessions(root);
  const warning = renderPendingGates(pendingGates);
  return { plan: planPath, documents: documents.map(({ path, role, items }) => ({ path, role, items: items.length })), items: count, pendingGates,
    summary: `${planPath} に作り直しの計画を書きました（設計書 ${documents.length} 件・項目 ${count} 件）。docs/product/ は変えていません。文書を新しい形で書き直し、${MAPPING_FILE} を埋めてから node tools/harness.mjs docs reformat-check --plan ${planPath} で照合してください（手順: ${REFORMAT_GUIDE}）。${warning ? `\n${warning}` : ''}` };
}

// 承認待ち（gate_status: pending）の作業記録の一覧（終わった・置き換えられた記録は除く）。どの機能の文書かの対応付けはしない（人とエージェントが作業記録の requirement などで確かめる）。
export async function pendingGateSessions(root) {
  let records;
  try { records = await sessionRecords(root); }
  catch (error) { return [{ path: 'work/sessions', gate: null, error: error.message }]; }
  return records
    .filter(record => record.gate_status === 'pending' && !CLOSED_SESSION_STATUSES.includes(record.status))
    .map(record => ({ path: relative(root, record.path).replaceAll('\\', '/'), gate: record.gate || '未記録', status: record.status || '未記録', requirement: record.requirement || null }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

// 承認待ちの警告（失敗にはしない）。無ければ空文字。
export function renderPendingGates(list) {
  if (!list?.length) return '';
  const lines = list.map(entry => (entry.error ? `- ${entry.path}: 作業記録を読めなかった（${entry.error}）` : `- ${entry.path}（承認待ちの工程: ${entry.gate}${entry.requirement ? `、要件: ${entry.requirement}` : ''}）`));
  const count = list.filter(entry => !entry.error).length;
  return [`警告: 承認待ち（gate_status: pending）の作業記録が ${count} 件ある${count === list.length ? '' : '（読めない作業記録あり）'}。承認待ちの工程がある機能の文書は、その承認が済んでから作り直す（${REFORMAT_GUIDE}「前提」）。作り直す文書がその機能のものでないか確かめる。`, ...lines].join('\n');
}

// 対応表.md を読む。節（## `path`）ごとの行。
export function parseMapping(text) {
  const { lines } = markdownLines(text);
  const documents = new Map(), problems = [];
  let current = null, table = null;
  for (const line of lines) {
    if (line.fence || line.frontMatter) continue;
    if (line.heading) {
      table = null;
      if (line.heading.depth !== 2) continue;
      const path = uncode(line.heading.title);
      if (documents.has(path)) problems.push(`${MAPPING_FILE}: 文書 ${path} の節が 2 つある（${line.number} 行目）`);
      current = { path, rows: [], line: line.number };
      documents.set(path, current);
      continue;
    }
    const cells = markdownTableCells(line.text);
    if (!cells) { table = null; continue; }
    if (!current) { problems.push(`${MAPPING_FILE}: 文書の節の外に表の行がある（${line.number} 行目）`); continue; }
    if (!table) {
      table = { header: cells };
      if (cells.join('\u0000') !== MAPPING_COLUMNS.join('\u0000')) problems.push(`${MAPPING_FILE}: ${current.path} の表の見出しが | ${MAPPING_COLUMNS.join(' | ')} | でない（${line.number} 行目）`);
      continue;
    }
    if (cells.every(cell => /^:?-+:?$/.test(cell))) continue;
    if (cells.length !== MAPPING_COLUMNS.length) { problems.push(`${MAPPING_FILE}: ${current.path} の行の列の数が ${MAPPING_COLUMNS.length} でない（${line.number} 行目）`); continue; }
    const [label, kind, target, disposition, reason] = cells.map(uncode);
    current.rows.push({ label, kind, target, disposition, reason, line: line.number });
  }
  return { documents, problems };
}

// 見出しの行（start）から、同じか浅い見出しの手前まで。
function sectionEnd(lines, start) {
  const depth = lines[start].heading.depth;
  let end = start + 1;
  while (end < lines.length && !(lines[end].heading && lines[end].heading.depth <= depth)) end += 1;
  return end;
}
// ## の深さの除く節（履歴・質問台帳）の範囲。
function excludedRanges(lines) {
  return lines.flatMap((line, index) => (line.heading && line.heading.depth === 2 && EXCLUDED_SECTIONS.includes(line.heading.title)
    ? [{ title: line.heading.title, start: index, end: sectionEnd(lines, index) }] : []));
}
// path#節 の節。見つからなければ missing、同じ文字の見出しが複数あれば ambiguous（どれを指すか決まらないので、一意な上位の節を指してもらう）。
export function findSection(text, title) {
  const { lines } = markdownLines(text);
  const starts = lines.flatMap((line, index) => (line.heading && line.heading.title === title ? [index] : []));
  if (!starts.length) return { missing: true };
  if (starts.length > 1) return { ambiguous: starts.map(index => lines[index].number) };
  const [start] = starts;
  const ledger = excludedRanges(lines).find(range => range.title === QUESTION_LEDGER_HEADING && start >= range.start && start < range.end);
  return { text: lines.slice(start, sectionEnd(lines, start)).map(line => line.text).join('\n'), inLedger: Boolean(ledger) };
}
// path だけの時に探す本文（front matter・変更の履歴・質問台帳の節を除く）。
export function bodyText(text) {
  const { lines } = markdownLines(text);
  const ranges = excludedRanges(lines);
  return lines.filter((line, index) => !line.frontMatter && !ranges.some(range => index >= range.start && index < range.end)).map(line => line.text).join('\n');
}
export function containsLiteral(text, item) {
  if (item.kind === 'item-marker') return text.split('\n').some(line => line.trim() === markerText(item.key));
  const escaped = item.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9])`).test(text);
}
// 表のキー: 文字列そのものか、表のセルの書き方（| を \| にしたもの）が移した先にあるか。
export function containsTableKey(text, key) {
  return text.includes(key) || text.includes(escapeCell(key));
}
const headingTitle = item => item.key.replace(/^#{1,6}\s+/, '');
// 受入条件の本文が旧と同じか（空白は 1 つにまとめて比べる）。移した先を受入条件として読めればその ID の本文と一致を、読めなければ「ID: 本文」の並びを探す。
function acceptanceKept(text, item) {
  const body = squash(item.text);
  let definitions = null;
  try { definitions = acceptanceDefinitions(text); } catch { definitions = null; }
  const entry = definitions?.find(definition => definition.id === item.key);
  if (entry) return squash(entry.body) === body;
  return squash(text).includes(`${item.key}: ${body}`);
}
const unfilledReason = row => !row.reason || row.reason === UNFILLED;

async function readInventory(root, planPath) {
  const raw = JSON.parse(await readFile(join(pathInside(root, planPath, '--plan'), INVENTORY_FILE), 'utf8'));
  if (raw?.format !== PLAN_FORMAT || !Array.isArray(raw.documents)) throw new Error(`${planPath}/${INVENTORY_FILE} の形式が ${PLAN_FORMAT} でない。`);
  for (const document of raw.documents) {
    if (typeof document?.path !== 'string' || !DOCUMENT_ROLES.includes(document.role) || !document.path.startsWith(`docs/product/${document.role}/`) || relativePath(document.path, 'inventory の path') !== document.path
      || !/^[0-9a-f]{64}$/.test(document.sha256 ?? '') || !Array.isArray(document.items)) throw new Error(`${planPath}/${INVENTORY_FILE} の文書の記載が不正: ${JSON.stringify(document?.path)}`);
    for (const item of document.items) if (!Object.hasOwn(KIND_LABELS, item?.kind) || typeof item.key !== 'string' || !item.key
      || (item.kind === 'acceptance' && (typeof item.text !== 'string' || !item.text.trim()))) throw new Error(`${planPath}/${INVENTORY_FILE} の項目の記載が不正: ${document.path}`);
  }
  return raw;
}

// 計画と作り直した文書を照合する。満たさない項目を problems に集める（1 件でもあれば失敗）。
export async function checkReformat(root, { plan } = {}) {
  const planPath = relativePath(plan, '--plan');
  const planRoot = pathInside(root, planPath, '--plan');
  const problems = [];
  const inventory = await readInventory(root, planPath);
  let mapping;
  try { mapping = parseMapping(await readFile(join(planRoot, MAPPING_FILE), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') throw new Error(`${planPath}/${MAPPING_FILE} がありません。`); throw error; }
  problems.push(...mapping.problems);
  const counts = { documents: inventory.documents.length, items: 0, moved: 0, deleted: 0 };
  const targets = new Map();
  const readTarget = async path => {
    if (targets.has(path)) return targets.get(path);
    let value = null;
    try {
      const absolute = pathInside(root, path, '移した先');
      const info = await lstatOrNull(absolute);
      if (info?.isFile()) value = normalizeText(await readFile(absolute, 'utf8'));
    } catch { value = null; }
    targets.set(path, value);
    return value;
  };
  const inventoried = new Set(inventory.documents.map(document => document.path));
  for (const path of mapping.documents.keys()) if (!inventoried.has(path)) problems.push(`${MAPPING_FILE}: inventory に無い文書の節 ${path}`);
  for (const document of inventory.documents) {
    counts.items += document.items.length;
    // before/ の写しが計画の時のままか。
    let before = null;
    try { before = await readFile(join(planRoot, BEFORE_DIRECTORY, ...document.path.split('/'))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    // 旧文書での項目の位置（冒頭の見出し・台帳の中の項目）。写しが無い・書き換えられている時は使わない（どの項目も冒頭・台帳の扱いにしない）。
    let placements = { preamble: new Set(), ledger: new Set() };
    if (!before) problems.push(`${document.path}: before/ の写しが無い`);
    else if (sha256(before) !== document.sha256) problems.push(`${document.path}: before/ の写しの hash が inventory.json と違う（写しが書き換えられている）`);
    else placements = itemPlacements(before.toString('utf8'), document.role);
    // 作り直した文書（元の path）が新しい形で error 0 か。
    const rewritten = await readTarget(document.path);
    if (rewritten === null) problems.push(`${document.path}: 作り直した文書が無い（元の path に新しい形で書く）`);
    else {
      for (const item of productDocumentShape(rewritten, documentShapeRole(document.path, document.role), document.path)) {
        if (item.code === 'legacy') problems.push(`${document.path}: 旧形式のまま（front matter に doc_format: 2 が無い）`);
        else if (item.level === 'error') problems.push(`${document.path}: ${item.message}`);
      }
    }
    // 対応表の行。
    const section = mapping.documents.get(document.path);
    if (!section) { problems.push(`${document.path}: ${MAPPING_FILE} に文書の節が無い（項目 ${document.items.length} 件が未対応）`); continue; }
    const used = new Set();
    for (const item of document.items) {
      const kindLabel = KIND_LABELS[item.kind];
      const label = itemLabel(item);
      const rows = section.rows.filter(row => row.kind === kindLabel && (row.label === label || row.label === item.key));
      rows.forEach(row => used.add(row));
      const name = `${document.path}: ${kindLabel}「${label}」`;
      if (!rows.length) { problems.push(`${name}の行が対応表に無い`); continue; }
      if (rows.length > 1) { problems.push(`${name}の行が対応表に ${rows.length} 行ある（${rows.map(row => `${row.line} 行目`).join('・')}）`); continue; }
      const [row] = rows;
      if (!DISPOSITIONS.includes(row.disposition)) { problems.push(`${name}: 扱いが「${row.disposition}」（${DISPOSITIONS.join(' か ')}にする）`); continue; }
      if (row.disposition === '削除') {
        if (unfilledReason(row)) problems.push(`${name}: 削除の理由が無い`);
        else counts.deleted += 1;
        continue;
      }
      const target = /^(.+?\.md)(?:#(.+))?$/i.exec(row.target ?? '');
      if (!row.target || row.target === UNFILLED || !target) { problems.push(`${name}: 移した先が無い（path か path#節 で書く）`); continue; }
      let targetPath;
      try { targetPath = relativePath(target[1], '移した先'); } catch (error) { problems.push(`${name}: ${error.message}`); continue; }
      if (targetPath === planPath || targetPath.startsWith(`${planPath}/`)) { problems.push(`${name}: 移した先が計画のフォルダーの中（${targetPath}）。作り直した文書を指す`); continue; }
      const text = await readTarget(targetPath);
      if (text === null) { problems.push(`${name}: 移した先の文書 ${targetPath} が無い`); continue; }
      const heading = target[2]?.trim();
      const where = heading ? '' : '（変更の履歴・質問台帳の節の外を探す）';
      const identity = itemIdentity(item);
      if (item.kind === 'heading' && !heading) {
        // 最初の ## より前の見出し（文書の題など）は節が無いので path だけでよい。移した先の冒頭に同じ文字の見出しが無ければ改名なので理由・備考が要る。
        if (!placements.preamble.has(identity)) { problems.push(`${name}: 見出しの移した先は path#節 で書く（path だけでは移した先の節が分からない。path だけで書けるのは最初の ## より前の見出し（文書の題など）だけ）`); continue; }
        if (!preambleTitles(text).includes(headingTitle(item)) && unfilledReason(row)) { problems.push(`${name}: 移した先の文書 ${targetPath} の冒頭（最初の ## より前）に見出し「${headingTitle(item)}」が無い。題の改名の理由を「理由・備考」に書く`); continue; }
        counts.moved += 1;
        continue;
      }
      let scope;
      if (heading) {
        const section = findSection(text, heading);
        if (section.missing) { problems.push(`${name}: 移した先の文書 ${targetPath} に節「${heading}」が無い`); continue; }
        if (section.ambiguous) { problems.push(`${name}: 移した先の文書 ${targetPath} に節「${heading}」の見出しが ${section.ambiguous.length} 個ある（${section.ambiguous.map(number => `${number} 行目`).join('・')}）。一意な上位の節を指す`); continue; }
        // 台帳の節を指せるのは、質問と、旧文書でも台帳の中にだけあった項目（台帳の見出しなど）。
        if (section.inLedger && item.kind !== 'question' && !placements.ledger.has(identity)) { problems.push(`${name}: 移した先が質問台帳の節（${heading}）。台帳を移した先にできるのは質問と、旧文書でも台帳の中にだけあった項目（台帳の見出しなど）。本文の節を指す`); continue; }
        if (item.kind === 'heading' && heading !== headingTitle(item) && unfilledReason(row)) { problems.push(`${name}: 移した先の節「${heading}」の文字が旧の見出しと違う。改名・統合の理由を「理由・備考」に書く`); continue; }
        scope = section.text;
      } else scope = bodyText(text);
      if (LITERAL_KINDS.includes(item.kind) && !containsLiteral(scope, item)) {
        const needle = item.kind === 'item-marker' ? markerText(item.key) : item.key;
        problems.push(`${name}: 移した先 ${row.target} に ${needle} が無い${where}`);
        continue;
      }
      if (item.kind === 'acceptance' && !acceptanceKept(scope, item)) {
        problems.push(`${name}: 移した先 ${row.target} の ${item.key} の本文が旧と違う（作り直しは形だけを変える。受入条件の文の変更は別の変更にする）${where}`);
        continue;
      }
      if (item.kind === 'table-key' && !containsTableKey(scope, item.key)) {
        problems.push(`${name}: 移した先 ${row.target} にキー「${item.key}」が無い${where}`);
        continue;
      }
      counts.moved += 1;
    }
    for (const row of section.rows) if (!used.has(row)) problems.push(`${document.path}: 対応表の ${row.line} 行目（${row.kind}「${row.label}」）が inventory の項目に無い`);
  }
  const pendingGates = await pendingGateSessions(root);
  const warning = renderPendingGates(pendingGates);
  return { ok: problems.length === 0, plan: planPath, ...counts, problems, pendingGates, warnings: warning ? [warning] : [] };
}

export function renderCheck(report) {
  const warnings = report.warnings?.length ? `\n${report.warnings.join('\n')}` : '';
  if (report.ok) return `設計書の作り直しの照合: 合格（設計書 ${report.documents} 件・項目 ${report.items} 件。移した ${report.moved} 件・削除 ${report.deleted} 件）。機械の照合は inventory の項目の抜けまで。箇条書き・説明文など台帳に無い中身、意味が保たれているか・削除と改名の理由・履歴の要約は独立レビューで確かめ、結び付いた承認をやり直す（${REFORMAT_GUIDE}）。${warnings}`;
  return [`設計書の作り直しの照合: 不合格（満たさない項目 ${report.problems.length} 件。設計書 ${report.documents} 件・項目 ${report.items} 件）。`, ...report.problems.map(problem => `- ${problem}`)].join('\n') + warnings;
}

const USAGE = {
  'reformat-plan': 'docs reformat-plan [--out work/evidence/NEW_DIR] [--doc docs/product/ROLE/FILE.md (repeat)]',
  'reformat-check': 'docs reformat-check --plan work/evidence/DIR [--json]',
};
function parseArguments(subcommand, args) {
  const allowed = subcommand === 'reformat-plan' ? { valued: ['--out', '--doc'], flags: [] } : { valued: ['--plan'], flags: ['--json'] };
  const options = { doc: [] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (allowed.flags.includes(token)) { options[token.slice(2)] = true; continue; }
    if (!allowed.valued.includes(token)) throw new Error(`docs ${subcommand} に指定できない引数: ${token}。使い方: ${USAGE[subcommand]}`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} に値がありません。使い方: ${USAGE[subcommand]}`);
    index += 1;
    if (token === '--doc') options.doc.push(value);
    else if (options[token.slice(2)] !== undefined) throw new Error(`${token} は 1 回だけ指定してください。`);
    else options[token.slice(2)] = value;
  }
  return options;
}

// tools/harness.mjs の docs 分岐。引数の誤り・計画の拒否は例外（Harness error・終了コード 1）。照合の不合格は終了コード 1。
export async function documentReformatCommand(root, subcommand, args = []) {
  if (!Object.hasOwn(USAGE, subcommand)) throw new Error(`docs のサブコマンドは reformat-plan か reformat-check です。使い方: ${Object.values(USAGE).join(' / ')}`);
  const options = parseArguments(subcommand, args);
  if (subcommand === 'reformat-plan') {
    const report = await planReformat(root, { out: options.out, docs: options.doc });
    return { stdout: report.summary, exitCode: 0, report };
  }
  if (!options.plan) throw new Error(`--plan を指定してください。使い方: ${USAGE[subcommand]}`);
  const report = await checkReformat(root, { plan: options.plan });
  return { stdout: options.json ? JSON.stringify(report, null, 2) : renderCheck(report), exitCode: report.ok ? 0 : 1, report };
}
