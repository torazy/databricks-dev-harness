// 設計書の形の検査。案件の docs/product/ の役割のフォルダーにある設計書が、新しい形（front matter の doc_format: 2）の
// 決まり（末尾の「変更の履歴」の表・役割ごとの図と表の節）を守っているかを見る。Mermaid の文法の正しさは見ない（囲みが閉じていることと 1 行目の種類だけ）。
// productDocumentShape は純関数。tools/harness.mjs check と docs reformat-check（document-reformat.mjs）が使う。
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// 役割のフォルダー。README.md・standards/・intake/・decisions/ は対象外（update-verification.mjs の checkProductDocuments と同じ規則）。
export const DOCUMENT_ROLES = Object.freeze(['requirements', 'functions', 'ui', 'interfaces', 'tests', 'architecture', 'data', 'environments', 'runbooks']);
export const DOCUMENT_TREE_LIMIT = Object.freeze({ depth: 24, files: 20000 });
export const REFORMAT_GUIDE = 'docs/harness/operations/DOCUMENT_REFORMAT.md';
export const HISTORY_HEADING = '変更の履歴';
export const HISTORY_COLUMNS = Object.freeze(['日付', '変更の要点', '理由・判断記録', '関連ID']);
// 要件定義の末尾に道具（intake.mjs）が置く質問台帳の見出し。位置と形は intake.mjs が決める。
export const QUESTION_LEDGER_HEADING = '確認済みの回答 — 正本の質問台帳';

// 役割ごとの図・表の節（要件の表と同じ）。kind は Mermaid の 1 行目の種類か、ディシジョンテーブル（decision-table）。
export const DIAGRAM_SECTIONS = Object.freeze({
  requirements: Object.freeze([{ heading: '業務の流れ', kind: 'flowchart' }]),
  functions: Object.freeze([
    { heading: '処理フロー', kind: 'flowchart' },
    { heading: '状態遷移図', kind: 'stateDiagram-v2' },
    { heading: 'ディシジョンテーブル', kind: 'decision-table' },
  ]),
  ui: Object.freeze([{ heading: '画面遷移図', kind: 'flowchart' }]),
  interfaces: Object.freeze([{ heading: 'やりとりの流れ', kind: 'sequenceDiagram' }]),
  architecture: Object.freeze([{ heading: '構成図', kind: 'flowchart' }]),
  data: Object.freeze([{ heading: 'ER図', kind: 'erDiagram' }]),
  tests: Object.freeze([]),
  environments: Object.freeze([]),
  runbooks: Object.freeze([]),
});
// 形の検査の役割。役割のフォルダーの表（DIAGRAM_SECTIONS）に、要件定義に添えるベンチマーク（requirements の中の <機能名>-ベンチマーク.md）を足す。
// ベンチマークは正解付きの問いの表が本体で、図の節は求めない（形 2 の印と末尾の変更の履歴は求める）。
const SHAPE_SECTIONS = Object.freeze({ ...DIAGRAM_SECTIONS, benchmark: Object.freeze([]) });
// flowchart は旧い書き方の graph も受け付ける（Mermaid では同じ図。描画の差は検査しない）。
const DIAGRAM_START = {
  flowchart: /^(?:flowchart|graph)(?:\s|$)/,
  'stateDiagram-v2': /^stateDiagram-v2(?:\s|$)/,
  sequenceDiagram: /^sequenceDiagram(?:\s|$)/,
  erDiagram: /^erDiagram(?:\s|$)/,
};

export function normalizeText(text) {
  return String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

// front matter（先頭の --- から次の --- まで）に doc_format: 2 があれば新しい形。BOM と CRLF は受け付ける。
export function isCurrentDocumentFormat(text) {
  const normalized = normalizeText(text);
  if (!normalized.startsWith('---\n')) return false;
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return false;
  return /^doc_format:\s*["']?2["']?\s*$/m.test(normalized.slice(4, end + 1));
}

// 行ごとに、front matter・囲み（``` / ~~~）の中かどうか、見出しを付ける。閉じていない囲みは unclosed に入れる。
export function markdownLines(text) {
  const raw = normalizeText(text).split('\n');
  let start = 0;
  if (raw[0] === '---') {
    const end = raw.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
    if (end > 0) start = end + 1;
  }
  const lines = [];
  let fence = null, unclosed = null;
  raw.forEach((source, index) => {
    const entry = { text: source, number: index + 1, frontMatter: index < start, fence: null, heading: null };
    if (entry.frontMatter) { lines.push(entry); return; }
    if (fence) {
      if (new RegExp(`^ {0,3}${fence.char === '`' ? '`' : '~'}{${fence.size},}[ \\t]*$`).test(source)) { entry.fence = { ...fence, edge: 'close' }; fence = null; }
      else entry.fence = { ...fence, edge: 'inside' };
      lines.push(entry); return;
    }
    const opening = source.match(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)/);
    if (opening) {
      fence = { char: opening[1][0], size: opening[1].length, info: opening[2], line: index + 1 };
      entry.fence = { ...fence, edge: 'open' };
      lines.push(entry); return;
    }
    const atx = source.match(/^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
    if (atx) entry.heading = { depth: atx[1].length, title: atx[2].trim() };
    lines.push(entry);
  });
  if (fence) unclosed = fence;
  return { lines, unclosed };
}

// 深さ 2 以下の見出しで区切った節。end は次の深さ 2 以下の見出しの位置（無ければ末尾）。
function sections(lines) {
  const heads = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.heading && line.heading.depth <= 2);
  return heads.map(({ line, index }, order) => ({ depth: line.heading.depth, title: line.heading.title, start: index, end: order + 1 < heads.length ? heads[order + 1].index : lines.length }));
}

function tableCells(line) {
  let body = line.trim();
  if (!body.startsWith('|')) return null;
  body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const cells = [];
  let current = '';
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === '\\' && body[index + 1] === '|') { current += '|'; index += 1; continue; }
    if (body[index] === '|') { cells.push(current.trim()); current = ''; continue; }
    current += body[index];
  }
  cells.push(current.trim());
  return cells;
}
export { tableCells as markdownTableCells };
const separatorRow = cells => cells.length > 0 && cells.every(cell => /^:?-{1,}:?$/.test(cell));

// 節の中の表（囲みの外で | から始まる連続した行）。
function tablesIn(lines, start, end) {
  const tables = [];
  let current = null;
  for (let index = start; index < end; index += 1) {
    const line = lines[index];
    const cells = !line.fence && !line.heading ? tableCells(line.text) : null;
    if (cells) {
      if (!current) { current = { start: index, rows: [] }; tables.push(current); }
      current.rows.push({ cells, number: line.number });
    } else current = null;
  }
  return tables;
}

function validDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

// 「該当なし（理由）」の 1 行。箇条書きの記号と強調は外して見る。理由は空でない括弧の中身。
function notApplicable(text) {
  const body = text.trim().replace(/^(?:[-*+]\s+)/, '').replace(/^\*\*(.*)\*\*$/, '$1').trim();
  if (!body.startsWith('該当なし')) return null;
  return { reasoned: /^該当なし\s*[（(]\s*[^\s）)][^）)]*[）)]/.test(body) };
}

// Mermaid の囲みの 1 行目（%% の注釈行・空行・先頭の --- の設定ブロックは飛ばす）。
function diagramStart(lines, openIndex) {
  let index = openIndex + 1;
  const inside = i => i < lines.length && lines[i].fence?.edge === 'inside';
  while (inside(index) && (!lines[index].text.trim() || lines[index].text.trim().startsWith('%%'))) index += 1;
  if (inside(index) && lines[index].text.trim() === '---') {
    index += 1;
    while (inside(index) && lines[index].text.trim() !== '---') index += 1;
    index += 1;
    while (inside(index) && (!lines[index].text.trim() || lines[index].text.trim().startsWith('%%'))) index += 1;
  }
  return inside(index) ? lines[index].text.trim() : '';
}

const finding = (level, code, message, line) => ({ level, code, message: line ? `${message}（${line} 行目）` : message, ...(line ? { line } : {}) });

// 本文の経緯らしき記述。誤検知を減らすため、表の行・引用・インラインコード・囲み・HTML コメントは見ない。
// 日付は箇条書きの先頭にある時だけ、語は「〜から…に変更した」「〜から変更（した）」「変更前は／変更前の設計」の形だけを拾う
// （「一覧から変更できる」「変更前の値」のような今の設計の説明は拾わない）。
const DATED_BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(?:\*\*|\[)?[（(]?\d{4}[-/年.]\d{1,2}[-/月.]\d{1,2}/;
const CHANGE_WORDS = /から[^。、\n]{0,30}?に変更(?:した|しました|された|済み|。|$)|から変更(?:した|しました|された|済み|[（(。]|$)|変更前(?:は|：|:|の(?:設計|仕様|内容|案|版))/;
function historyInBody(lines, excluded) {
  const found = [];
  let comment = false;
  lines.forEach((line, index) => {
    if (line.frontMatter || line.fence || line.heading || excluded(index)) return;
    let text = line.text;
    if (comment) { const close = text.indexOf('-->'); if (close < 0) return; text = text.slice(close + 3); comment = false; }
    text = text.replace(/<!--[\s\S]*?-->/g, ' ');
    const open = text.indexOf('<!--');
    if (open >= 0) { text = text.slice(0, open); comment = true; }
    if (/^\s*\|/.test(text) || /^\s*>/.test(text)) return;
    const plain = text.replace(/(`+)[\s\S]*?\1/g, ' ');
    if (DATED_BULLET.test(plain) || CHANGE_WORDS.test(plain)) found.push({ number: line.number, text: line.text.trim() });
  });
  return found;
}

export function productDocumentShape(text, role) {
  if (!Object.hasOwn(SHAPE_SECTIONS, role)) throw new Error(`設計書の役割が不明です: ${role}`);
  if (!isCurrentDocumentFormat(text)) return [finding('warning', 'legacy', `旧形式の設計書（front matter に doc_format: 2 が無い）。作り直しの手順: ${REFORMAT_GUIDE}`)];
  const results = [];
  const { lines, unclosed } = markdownLines(text);
  if (unclosed) results.push(finding('error', 'unclosed-fence', '囲み（``` / ~~~）が閉じていない', unclosed.line));
  const parts = sections(lines);
  const historyIndex = parts.findIndex(part => part.depth === 2 && part.title === HISTORY_HEADING);
  const ledgerIndex = parts.findIndex(part => part.depth === 2 && part.title === QUESTION_LEDGER_HEADING);
  if (historyIndex < 0) results.push(finding('error', 'missing-history', `末尾の「## ${HISTORY_HEADING}」の節が無い`));
  else {
    const history = parts[historyIndex];
    const after = parts.slice(historyIndex + 1);
    const allowed = role === 'requirements' && after.length === 1 && after[0].depth === 2 && after[0].title === QUESTION_LEDGER_HEADING;
    if (after.length && !allowed) results.push(finding('error', 'history-not-last', `「## ${HISTORY_HEADING}」の後ろに別の節（${after.map(part => part.title).join('、')}）がある。履歴は末尾の節にする${role === 'requirements' ? '（後ろに置けるのは質問台帳だけ）' : ''}`, lines[after[0].start].number));
    const [table] = tablesIn(lines, history.start + 1, history.end);
    const header = table?.rows[0];
    const expected = `| ${HISTORY_COLUMNS.join(' | ')} |`;
    if (!table || header.cells.join('\u0000') !== HISTORY_COLUMNS.join('\u0000') || !table.rows[1] || !separatorRow(table.rows[1].cells)) {
      results.push(finding('error', 'history-header', `「## ${HISTORY_HEADING}」の表の見出しが ${expected} でない`, header?.number ?? lines[history.start].number));
    } else {
      for (const row of table.rows.slice(2)) {
        if (!validDate(row.cells[0] ?? '')) results.push(finding('error', 'history-date', `変更の履歴の日付「${row.cells[0] ?? ''}」が YYYY-MM-DD の実在する日付でない`, row.number));
      }
    }
  }
  for (const { heading, kind } of SHAPE_SECTIONS[role]) {
    const part = parts.find(candidate => candidate.depth === 2 && candidate.title === heading);
    if (!part) { results.push(finding('error', 'missing-section', `役割（${role}）の節「## ${heading}」が無い`)); continue; }
    const where = lines[part.start].number;
    let accepted = false;
    for (let index = part.start + 1; index < part.end; index += 1) {
      const line = lines[index];
      if (line.fence || line.heading) continue;
      const marker = notApplicable(line.text);
      if (!marker) continue;
      if (marker.reasoned) accepted = true;
      else results.push(finding('error', 'not-applicable-reason', `「## ${heading}」の「該当なし」に理由が無い。「該当なし（理由）」と書く`, line.number));
    }
    if (kind === 'decision-table') {
      const tables = tablesIn(lines, part.start + 1, part.end);
      if (!tables.length) { if (!accepted) results.push(finding('error', 'decision-table', `「## ${heading}」に表も「該当なし（理由）」も無い`, where)); continue; }
      for (const table of tables) {
        const cells = table.rows[0].cells;
        if (!cells.some(cell => cell.startsWith('条件')) || !cells.some(cell => cell.startsWith('結果'))) {
          results.push(finding('error', 'decision-table', `「## ${heading}」の表の見出しに「条件」で始まる列と「結果」で始まる列が要る`, table.rows[0].number));
        }
      }
      continue;
    }
    const diagrams = [];
    for (let index = part.start + 1; index < part.end; index += 1) {
      if (lines[index].fence?.edge === 'open' && lines[index].fence.info.toLowerCase() === 'mermaid') diagrams.push(index);
    }
    if (!diagrams.length) { if (!accepted) results.push(finding('error', 'diagram-kind', `「## ${heading}」に \`\`\`mermaid の ${kind} の図も「該当なし（理由）」も無い`, where)); continue; }
    for (const index of diagrams) {
      const first = diagramStart(lines, index);
      if (!DIAGRAM_START[kind].test(first)) results.push(finding('error', 'diagram-kind', `「## ${heading}」の図の種類が ${kind} でない（1 行目: ${first || '空'}）`, lines[index].number));
    }
  }
  const history = historyIndex >= 0 ? parts[historyIndex] : null;
  const ledger = ledgerIndex >= 0 ? parts[ledgerIndex] : null;
  const excluded = index => (history && index >= history.start && index < history.end) || (ledger && index >= ledger.start && index < ledger.end);
  for (const hit of historyInBody(lines, excluded)) {
    results.push(finding('warning', 'history-in-body', `本文に経緯らしき記述（日付付きの箇条書き・「から変更」「変更前」）がある。本文は今の設計だけにし、経緯は「${HISTORY_HEADING}」の表へ: ${hit.text.slice(0, 80)}`, hit.number));
  }
  return results;
}

// 形の検査に使う役割。requirements の中のベンチマーク（<機能名>-ベンチマーク.md）は要件定義の図の節を求めない。
export function documentShapeRole(path, role) {
  return role === 'requirements' && /-ベンチマーク\.md$/i.test(path) ? 'benchmark' : role;
}

// 役割のフォルダーの .md を集める。リンク（symlink・junction）は外を指すことがあるため辿らず、件数と階層に上限を置く。
export async function productDocumentFiles(root) {
  const files = [], skipped = [];
  const walk = async (directory, role, depth) => {
    if (depth > DOCUMENT_TREE_LIMIT.depth) throw new Error(`${directory} の階層が深すぎる（上限 ${DOCUMENT_TREE_LIMIT.depth}）。`);
    let entries;
    try { entries = await readdir(join(root, directory), { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return; throw error; }
    for (const entry of entries) {
      const path = `${directory}/${entry.name}`;
      if (entry.isSymbolicLink()) { skipped.push(path); continue; }
      if (entry.isDirectory()) await walk(path, role, depth + 1);
      else if (entry.isFile() && /\.md$/i.test(entry.name) && entry.name.toLowerCase() !== 'readme.md') {
        if (files.length >= DOCUMENT_TREE_LIMIT.files) throw new Error(`設計書の数が多すぎる（上限 ${DOCUMENT_TREE_LIMIT.files} 件）。`);
        files.push({ path, role });
      }
    }
  };
  for (const ancestor of ['docs', 'docs/product']) {
    try { if ((await lstat(join(root, ancestor))).isSymbolicLink()) return { files: [], skipped: [ancestor] }; }
    catch (error) { if (error.code === 'ENOENT') return { files: [], skipped: [] }; throw error; }
  }
  for (const role of DOCUMENT_ROLES) {
    const directory = `docs/product/${role}`;
    let info;
    try { info = await lstat(join(root, directory)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (info.isSymbolicLink()) { skipped.push(directory); continue; }
    if (info.isDirectory()) await walk(directory, role, 0);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, skipped: skipped.sort() };
}

// 案件のすべての設計書を検査する（check 用）。errors は形 2 の error、legacy は旧形式の path、warnings は形 2 の warning。
export async function inspectProductDocuments(root) {
  const { files, skipped } = await productDocumentFiles(root);
  const report = { total: files.length, current: 0, legacy: [], errors: [], warnings: [], skipped };
  for (const { path, role } of files) {
    let text;
    try { text = await readFile(join(root, path), 'utf8'); }
    catch (error) { report.errors.push({ path, code: 'unreadable', message: `読めない: ${error.message}` }); continue; }
    const findings = productDocumentShape(text, documentShapeRole(path, role));
    if (findings.some(item => item.code === 'legacy')) { report.legacy.push(path); continue; }
    report.current += 1;
    for (const item of findings) (item.level === 'error' ? report.errors : report.warnings).push({ path, ...item });
  }
  return report;
}

const LIST_LIMIT = 6;
function listed(paths) {
  const shown = paths.slice(0, LIST_LIMIT).map(path => `  ${path}`);
  if (paths.length > LIST_LIMIT) shown.push(`  ほか ${paths.length - LIST_LIMIT} 件`);
  return shown;
}
// check の stdout の警告（"- " で始めない。更新後の検査は stderr の "- " 行を指摘として拾う）。無ければ null。
export function renderDocumentWarnings(report) {
  const blocks = [];
  if (report.legacy.length) blocks.push([`警告: 旧形式の設計書 ${report.legacy.length} 件（作り直しの手順: ${REFORMAT_GUIDE}）`, ...listed(report.legacy)].join('\n'));
  if (report.warnings.length) blocks.push([`警告: 設計書の本文に経緯らしき記述 ${report.warnings.length} 件（本文は今の設計だけにし、経緯は末尾の「${HISTORY_HEADING}」の表へ）`, ...listed(report.warnings.map(item => `${item.path}: ${item.message}`))].join('\n'));
  if (report.skipped.length) blocks.push([`警告: 設計書の形を確かめていないリンク ${report.skipped.length} 件（symlink・junction は辿らない）`, ...listed(report.skipped)].join('\n'));
  return blocks.length ? blocks.join('\n') : null;
}
