// 設計書の形の検査。案件の docs/product/ の役割のフォルダーにある設計書が、新しい形（front matter の doc_format: 2）の
// 決まり（末尾の「変更の履歴」の表・役割ごとの図と表の節）を守っているかを見る。Mermaid の文法の正しさは見ない（囲みが閉じていることと 1 行目の種類だけ）。
// productDocumentShape は純関数。tools/harness.mjs check と docs reformat-check（document-reformat.mjs）が使う。
// 形 3（製品に 1 組の要件の正本。front matter の doc_format: 3）は docs/product/requirements/ の中だけに置き、part ごとの節の表
// （FORMAT3_SECTIONS）と文法（表の先頭の列・表の外の行頭に ID を置かない、受入条件はまとまりの文書と 1 件 1 文書だけ）で検査する。
// 1 件 1 文書（要求 REQ など。id-documents.mjs の ID_DOCUMENT_KINDS）は、種類の決まりの置き場・ファイル名の ID・必須の節で検査する。
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { acceptanceDefinitions } from './acceptance.mjs';
import { documentFormat, frontMatterValue } from './document-format.mjs';
import { ID_DOCUMENT_KINDS, idDesignDocumentErrors, idDocumentKind, idDocumentPlacementError } from './id-documents.mjs';

// 役割のフォルダー。README.md・standards/・intake/・decisions/ は対象外（update-verification.mjs の checkProductDocuments と同じ規則）。
export const DOCUMENT_ROLES = Object.freeze(['requirements', 'functions', 'ui', 'interfaces', 'tests', 'architecture', 'data', 'environments', 'runbooks']);
export const DOCUMENT_TREE_LIMIT = Object.freeze({ depth: 24, files: 20000 });
export const REFORMAT_GUIDE = 'docs/harness/operations/DOCUMENT_REFORMAT.md';
// 要件定義を形 3 の正本の組へ移す手順（docs migrate-plan・migrate-check・migrate-apply）。更新や check の中では移さず、別の作業として提案する。
export const REQUIREMENTS_MIGRATION_GUIDE = 'docs/harness/operations/REQUIREMENTS_MIGRATION.md';
const MIGRATION_NOTE = `要件定義は、形 2 への作り直しの代わりに形 3 の正本の組へ移す道もある（別の作業として提案する。手順: ${REQUIREMENTS_MIGRATION_GUIDE}）`;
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

// front matter（先頭の --- から次の --- まで）に doc_format: 2 か 3 があれば今の形。BOM と CRLF は受け付ける。
// 形 2 の判定は形 3 を足す前の正規表現のまま（引用符の食い違い・次の行の値も今までどおり形 2 と読む）。形 3 は documentFormat の厳しい判定だけ。
export function isCurrentDocumentFormat(text) {
  const normalized = normalizeText(text);
  if (!normalized.startsWith('---\n')) return false;
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return false;
  return /^doc_format:\s*["']?2["']?\s*$/m.test(normalized.slice(4, end + 1)) || documentFormat(text) === 3;
}

// 形 3 の正本の種類（front matter の part）ごとの必須の節（深さ 2 の見出し）。種類はファイル名でなく part で決める。
export const FORMAT3_UNIT_PART = 'まとまり';
// まとまりの文書の要求の表と受入条件の節は、要求を 1 件 1 文書（要求/REQ-NN-<題>.md）にした組では持たない。
// 持つ時は 2 つをそろえて持つ（format3DocumentShape の unit-requirements-pair）。業務での使われ方も要求の文書へ移る。
export const FORMAT3_SECTIONS = Object.freeze({
  [FORMAT3_UNIT_PART]: Object.freeze(['業務の決まり']),
  製品: Object.freeze(['背景と目的', '目標と測り方', '利用者と関係者', '答える人', '範囲', 'まとまりと順番', '作らない文書と理由', '受け入れの方法', '承認した後の変更の扱い']),
  回答の記録: Object.freeze(['答えの原文']),
  全体: Object.freeze(['業務の決まり', '非機能']),
  業務フロー: Object.freeze(['今とこれからの違い', 'これからの業務の流れ']),
  機能と画面: Object.freeze(['機能', '画面']),
  データ: Object.freeze(['データの一覧', 'データの例']),
  用語: Object.freeze(['用語の一覧']),
  確かめる例: Object.freeze(['例の一覧']),
  未決: Object.freeze(['未決の一覧']),
  変更: Object.freeze(['依頼の原文', '何を変えるか', '触れる ID']),
});
// 形 3 の表示（道具が正本から作る物）の置き場。形の検査・更新の検証・作り直しの対象にしない（ちょうどこのフォルダーだけ）。
export const FORMAT3_VIEW_DIRECTORY = 'docs/product/requirements/表示';
// 形 3 の文書の置き場。part: 変更 は 変更/ の直下だけ、それ以外の part は requirements/ の直下だけ（ベンチマークの名前を除く）。
export const FORMAT3_DIRECTORY = 'docs/product/requirements';
export const FORMAT3_CHANGE_PART = '変更';
export const FORMAT3_CHANGE_DIRECTORY = `${FORMAT3_DIRECTORY}/${FORMAT3_CHANGE_PART}`;
// intake answer がまとまりの文書の末尾に書く質問台帳の印（intake.mjs の台帳と同じ）。
const LEDGER_START = '<!-- intake-answers:start -->';
const LEDGER_END = '<!-- intake-answers:end -->';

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

// path（案件の根からの / 区切りの相対パス）を渡すと、形 3 の文書の置き場所も見る。渡さなければ役割だけで見る。
export function productDocumentShape(text, role, path) {
  if (!Object.hasOwn(SHAPE_SECTIONS, role)) throw new Error(`設計書の役割が不明です: ${role}`);
  if (!isCurrentDocumentFormat(text)) return [finding('warning', 'legacy', `旧形式の設計書（front matter に doc_format: 2 が無い）。作り直しの手順: ${REFORMAT_GUIDE}${role === 'requirements' ? `。${MIGRATION_NOTE}` : ''}`)];
  if (documentFormat(text) === 3) return format3DocumentShape(text, role, path);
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
  // ID ごとの設計の文書（FN・UI・RP・BT・IF）と要求ごとのテスト仕様: 置き場・ファイル名の ID・結び付きの欄（id-documents.mjs）。
  if (path !== undefined) for (const error of idDesignDocumentErrors(String(path), text)) results.push(finding('error', error.code, error.message));
  return results;
}

// 形 3 の文法で見る「ID の形の語」（受入 ID と同じ形: 大文字の語と - と数字。A-100 のような番号も含む）。
const FORMAT3_ID_WORD = /^[A-Z]+(?:-[A-Z]+)*-[A-Z]*\d+(?![A-Za-z0-9])/;
const FORMAT3_ID_ANYWHERE = /(?<![A-Za-z0-9])[A-Z]+(?:-[A-Z]+)*-[A-Z]*\d+(?![A-Za-z0-9])/;
const ACCEPTANCE_TITLE = /^(?:acceptance criteria|受入条件|受け入れ条件)$/i;
const FORMAT3_ACCEPTANCE_LINE = /^- AC-\d+: \S/;
// 行の先頭の語（引用・箇条・番号・チェックボックス・記号を外す）。
function leadingWord(text) {
  return String(text).replace(/\p{Cf}/gu, '').trim().replace(/^#{1,6}[ \t]+/, '')
    .replace(/^(?:>\s*|[-*+]\s+|\d+[.)]\s+)*/, '').replace(/^\[[ xX]\]\s*/, '').replace(/^[^\p{L}\p{N}]+/u, '');
}

// 形 3 の文書の置き場所の誤り（無ければ null）。path は案件の根からの / 区切りの相対パス。
function format3Placement(path, part) {
  const slash = path.lastIndexOf('/');
  const directory = path.slice(0, Math.max(slash, 0)), name = path.slice(slash + 1);
  if (part === FORMAT3_CHANGE_PART) {
    return directory === FORMAT3_CHANGE_DIRECTORY ? null : `形 3 の文書（part: ${FORMAT3_CHANGE_PART}）は ${FORMAT3_CHANGE_DIRECTORY}/ の直下だけに置く（場所: ${path}）`;
  }
  if (directory !== FORMAT3_DIRECTORY) return `形 3 の文書（part: ${part}）は ${FORMAT3_DIRECTORY}/ の直下だけに置く（${FORMAT3_CHANGE_DIRECTORY}/ には part: ${FORMAT3_CHANGE_PART} だけ。場所: ${path}）`;
  if (/-ベンチマーク\.md$/i.test(name)) return `ベンチマーク（*-ベンチマーク.md）は形 3 にしない。形 2 のまま置く（場所: ${path}）`;
  return null;
}

// intake answer がまとまりの文書に書く質問台帳の範囲（開始の印の行から終わりの印の行まで）。無ければ null。
// まとまりの文書で、開始の印の次の行が台帳の見出しで、後ろに終わりの印がある時だけ。終わりの印は最後のもの（intake.mjs の置き換えと同じ範囲）。
function intakeLedgerRegion(lines, part) {
  if (part !== FORMAT3_UNIT_PART) return null;
  const plain = line => !line.frontMatter && !line.fence;
  const start = lines.findIndex(line => plain(line) && line.text.trim() === LEDGER_START);
  if (start < 0 || lines[start + 1]?.heading?.depth !== 2 || lines[start + 1].heading.title !== QUESTION_LEDGER_HEADING) return null;
  for (let index = lines.length - 1; index > start + 1; index -= 1) {
    if (plain(lines[index]) && lines[index].text.trim() === LEDGER_END) return { start, end: index + 1 };
  }
  return null;
}

// 形 3 の文書の検査。part ごとの節（FORMAT3_SECTIONS）と文法を見る。変更の履歴の節は求めない（経緯は 変更/ の記録と Git の履歴が持つ）。
// intake answer がまとまりの文書の末尾に書く質問台帳（開始の印から終わりの印まで）は道具が書く部分なので、文法の検査から外す。
function format3DocumentShape(text, role, path) {
  const results = [];
  if (role !== 'requirements' && role !== 'benchmark') {
    return [finding('error', 'format3-location', `形 3（doc_format: 3）の文書は docs/product/requirements/ の中だけに置く（役割: ${role}）`)];
  }
  const part = frontMatterValue(text, 'part');
  const idKind = idDocumentKind(part);
  if (!part || (!Object.hasOwn(FORMAT3_SECTIONS, part) && !idKind)) {
    const known = [...Object.keys(FORMAT3_SECTIONS), ...Object.values(ID_DOCUMENT_KINDS).filter(spec => spec.format === 3).map(spec => spec.part)];
    return [finding('error', 'format3-part', `形 3 の文書の front matter の part が無いか不明（${part ?? '無し'}）。${known.join('・')} のどれかを書く`)];
  }
  if (idKind && path !== undefined) {
    const error = idDocumentPlacementError(idKind, String(path), text, FORMAT3_DIRECTORY);
    if (error) return [finding('error', /ファイル名の ID/.test(error) ? 'id-document-name-mismatch' : 'format3-location', error)];
  }
  const misplaced = path === undefined || idKind ? null : format3Placement(String(path), part);
  if (misplaced) return [finding('error', 'format3-location', misplaced)];
  const withAcceptance = part === FORMAT3_UNIT_PART || Boolean(idKind?.acceptance);
  const { lines, unclosed } = markdownLines(text);
  if (unclosed) results.push(finding('error', 'unclosed-fence', '囲み（``` / ~~~）が閉じていない', unclosed.line));
  const parts = sections(lines);
  const hasSection = heading => parts.some(candidate => candidate.depth === 2 && candidate.title === heading);
  for (const heading of idKind ? idKind.sections : FORMAT3_SECTIONS[part]) {
    if (!hasSection(heading)) results.push(finding('error', 'missing-section', `形 3 の文書（part: ${part}）の節「## ${heading}」が無い`));
  }
  if (part === FORMAT3_UNIT_PART && hasSection('要求') !== hasSection('受入条件')) {
    results.push(finding('error', 'unit-requirements-pair', `まとまりの文書は「## 要求」の表と「## 受入条件」の節をそろえて持つ（要求を 要求/ の文書に書く組ではどちらも持たない）`));
  }
  const ledger = intakeLedgerRegion(lines, part);
  const acceptance = withAcceptance ? parts.find(candidate => candidate.depth === 2 && ACCEPTANCE_TITLE.test(candidate.title)) : null;
  const inside = (region, index) => region && index >= region.start && index < region.end;
  const tableRows = new Set();
  for (const table of tablesIn(lines, 0, lines.length)) {
    for (const row of table.rows) {
      const index = row.number - 1;
      tableRows.add(index);
      if (inside(ledger, index) || inside(acceptance, index) || separatorRow(row.cells)) continue;
      if (FORMAT3_ID_WORD.test(leadingWord(row.cells[0] ?? ''))) results.push(finding('error', 'format3-id-first-column', `表の先頭の列が ID の形の語で始まる。先頭の列は名前か文にし、ID は 2 列目以降に置く: ${row.cells[0]}`, row.number));
    }
  }
  lines.forEach((line, index) => {
    if (line.frontMatter || inside(ledger, index)) return;
    if (inside(acceptance, index)) {
      if (index === acceptance.start || !line.text.trim()) return;
      if (line.fence || !FORMAT3_ACCEPTANCE_LINE.test(line.text)) results.push(finding('error', 'format3-acceptance-line', `「## ${acceptance.title}」の節には「- AC-NN: 本文」の行だけを書く（説明の文・見出し・表・囲みは節の前へ）: ${line.text.trim().slice(0, 80)}`, line.number));
      return;
    }
    if (line.fence || tableRows.has(index)) return;
    if (line.heading && ACCEPTANCE_TITLE.test(line.heading.title) && !withAcceptance) {
      results.push(finding('error', 'format3-acceptance-outside-unit', `「${line.heading.title}」の節を持てるのは、まとまりの文書（part: ${FORMAT3_UNIT_PART}）と要求の文書（part: 要求）だけ`, line.number));
      return;
    }
    const start = leadingWord(line.text);
    // 行頭の語か、行頭の「語:」（受入条件の解析器が定義の候補と見る形。例: 「作る（Q-02）: …」）に ID の形の語がある行。
    if (FORMAT3_ID_WORD.test(start) || FORMAT3_ID_ANYWHERE.test(start.match(/^([^ \t:：]+)[ \t]*[:：]/)?.[1] ?? '')) results.push(finding('error', 'format3-id-line-start', `表の外の行の行頭が ID の形の語。定義は表の行（ID は 2 列目以降）に置き、文の中で ID に触れる: ${line.text.trim().slice(0, 80)}`, line.number));
  });
  if (withAcceptance && acceptance) {
    try { acceptanceDefinitions(text); }
    catch (error) { results.push(finding('error', 'format3-acceptance', `受入条件を読めない: ${error.message}`)); }
  }
  return results;
}

// 形 3 の文書の表の行（受入条件の節と質問台帳の外）に出る ID の形の語の集まり。task の done_when の要求 ID を確かめるのに使う。
export function format3TableIds(text) {
  const { lines } = markdownLines(text);
  const part = frontMatterValue(text, 'part');
  const ledger = intakeLedgerRegion(lines, part);
  const acceptance = sections(lines).find(candidate => candidate.depth === 2 && ACCEPTANCE_TITLE.test(candidate.title));
  const inside = (region, index) => region && index >= region.start && index < region.end;
  const ids = new Set();
  for (const table of tablesIn(lines, 0, lines.length)) {
    for (const row of table.rows) {
      const index = row.number - 1;
      if (inside(ledger, index) || inside(acceptance, index) || separatorRow(row.cells)) continue;
      for (const cell of row.cells) for (const match of cell.matchAll(new RegExp(FORMAT3_ID_ANYWHERE.source, 'g'))) ids.add(match[0]);
    }
  }
  return ids;
}

// 形の検査に使う役割。requirements の中のベンチマーク（<機能名>-ベンチマーク.md）は要件定義の図の節を求めない。
export function documentShapeRole(path, role) {
  return role === 'requirements' && /-ベンチマーク\.md$/i.test(path) ? 'benchmark' : role;
}
// 要件定義（要件の役割のフォルダーの文書で、ベンチマークを除く）か。形 3 への移行の案内を出す対象。
const isRequirementDefinitionPath = path => path.startsWith('docs/product/requirements/') && documentShapeRole(path, 'requirements') === 'requirements';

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
      if (entry.isDirectory()) { if (path !== FORMAT3_VIEW_DIRECTORY) await walk(path, role, depth + 1); }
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

// 案件のすべての設計書を検査する（check 用）。errors は形 2・3 の error、legacy は旧形式の path、warnings は形 2 の warning。
export async function inspectProductDocuments(root) {
  const { files, skipped } = await productDocumentFiles(root);
  const report = { total: files.length, current: 0, legacy: [], errors: [], warnings: [], skipped };
  for (const { path, role } of files) {
    let text;
    try { text = await readFile(join(root, path), 'utf8'); }
    catch (error) { report.errors.push({ path, code: 'unreadable', message: `読めない: ${error.message}` }); continue; }
    const findings = productDocumentShape(text, documentShapeRole(path, role), path);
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
  if (report.legacy.length) {
    const lines = [`警告: 旧形式の設計書 ${report.legacy.length} 件（作り直しの手順: ${REFORMAT_GUIDE}）`, ...listed(report.legacy)];
    if (report.legacy.some(isRequirementDefinitionPath)) lines.push(`${MIGRATION_NOTE}。`);
    blocks.push(lines.join('\n'));
  }
  if (report.warnings.length) blocks.push([`警告: 設計書の本文に経緯らしき記述 ${report.warnings.length} 件（本文は今の設計だけにし、経緯は末尾の「${HISTORY_HEADING}」の表へ）`, ...listed(report.warnings.map(item => `${item.path}: ${item.message}`))].join('\n'));
  if (report.skipped.length) blocks.push([`警告: 設計書の形を確かめていないリンク ${report.skipped.length} 件（symlink・junction は辿らない）`, ...listed(report.skipped)].join('\n'));
  return blocks.length ? blocks.join('\n') : null;
}
