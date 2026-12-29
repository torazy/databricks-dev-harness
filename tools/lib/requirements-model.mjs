// 形 3 の要件の正本の組（docs/product/requirements/ の md）を読んで、表示・絵・点検が使うモデルにする。
// parseRequirementSet は純粋な関数（ファイルを読まない・書かない・日時や乱数を使わない）。同じ入力からは同じモデルを返す。
// readRequirementSet はフォルダーから md を集めて parseRequirementSet に渡す（表示/ は読まない。変更/ は読む）。
// 表の列は名前で引き、雛形と書き込み済みの正本の両方の名前を認める（例: 未決の承認の列は「承認」か「承認を止めるか」）。
// 期待した表が見つからない時は黙って空にせず、モデルの warnings に入れる（点検がこれを使う）。
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { acceptanceDefinitions } from './acceptance.mjs';
import { documentFormat, frontMatterValue } from './document-format.mjs';
import { DOCUMENT_TREE_LIMIT, FORMAT3_CHANGE_PART, FORMAT3_UNIT_PART, QUESTION_LEDGER_HEADING, markdownLines, markdownTableCells } from './document-shape.mjs';
import { REQUIREMENT_ID_KINDS } from './product-documents.mjs';
import { idDocumentKind, readIdDocument } from './id-documents.mjs';

/**
 * @typedef {{ path: string, text: string }} SourceFile  正本の組のフォルダーからの相対パス（/ 区切り）と中身。
 *
 * @typedef {{ h2: string|null, h3: string|null }} Section  表の直前の ## と ### の見出し（無ければ null）。
 *
 * @typedef {{ id: string, note: string|null }} CellReference
 *   関係のセルから読んだ 1 件。note は ID の直後の括弧（例: `FN-12（判定だけ）` の「判定だけ」）。
 *
 * @typedef {{ id: string, column: string, note: string|null }} Reference  定義の行が指す ID と、書かれていた列の名前。
 *
 * @typedef {object} Definition  ID を持つ 1 件の定義（表の行か、まとまりの文書の受入条件の 1 行）。
 * @property {string} id
 * @property {string} kind  ID の接頭辞（REQ・AC・FN …）。
 * @property {string} document  定義のある文書のパス。
 * @property {number} line  1 から数えた行の番号。
 * @property {string|null} unit  まとまりの文書の定義ならまとまりの名前。共有の正本なら null。
 * @property {Section} section
 * @property {Record<string, string>} columns  列の名前 → セルの文（受入条件は {}）。
 * @property {string} name  先頭の列の文（受入条件は本文）。
 * @property {string|null} source  出どころの列の文。
 * @property {string|null} status  状態の列の文。
 * @property {Reference[]} references  ID の列を除く全部の列（受入条件は本文）に書かれた、知っている種類の ID。
 * @property {string} [body]  受入条件だけ: 本文。
 * @property {string[]} [requirements]  受入条件だけ: 本文の「（要求: …）」の ID。
 * @property {string[]} [rules]  受入条件だけ: 本文の「（決まり: …）」の ID。
 *
 * @typedef {{ path: string, part: string, title: string|null, unit: string|null, id?: string|null, owner?: string|null, fieldLines?: Record<string, number> }} ModelDocument
 *   unit は、まとまりの文書（front matter の part: まとまり）なら題（# 見出し）、それ以外は null。
 *   1 件 1 文書（要求の文書 part: 要求 など。id-documents.mjs）は id（front matter の id）と owner（属する先。要求はまとまりの名前）と
 *   fieldLines（front matter の欄 → 行の番号）を持つ。
 *
 * @typedef {object} Unit  まとまり。並びは 目的と範囲の文書の「まとまりと順番」の表の順（表に無い文書はその後ろにパスの順）。
 * @property {string} name
 * @property {string|null} path  まとまりの文書のパス（表にあるが文書が無ければ null）。
 * @property {number|null} order  表の中の位置（0 から）。表に無ければ null。
 * @property {Record<string, string>} columns  表の行（先に要るもの・担当・未決など）。表に無ければ {}。
 * @property {string[]} definitions  文書の中で定義した ID（文書の順）。
 * @property {string[]} requirements  そのうち要求 REQ（文書の順）。
 * @property {string[]} acceptance  そのうち受入条件 AC（文書の順）。
 *
 * @typedef {{ from: string, to: string, column: string, note: string|null }} Relation
 *   下流（from。関係を書いた側）→ 上流（to）。to は定義のある ID だけ。
 *
 * @typedef {{ id: string, column: string }} Incoming  逆向き（上流から見た下流）の 1 件。
 *
 * @typedef {{ document: string, line: number }} Place
 * @typedef {{ id: string, places: Place[] }} Duplicate  同じ ID の定義が 2 か所以上。places は定義の順（先頭が definitions に入った物）。
 * @typedef {{ id: string, document: string, line: number, column: string|null }} UndefinedReference
 *   定義の無い ID への参照。column は表の列の名前（表の外の行は null）。変更/ の記録は数えない。
 *
 * @typedef {{ name: string, who: string|null, units: string[], note: string|null, line: number, columns: Record<string, string> }} Answerer
 *   目的と範囲の文書の「答える人」の 1 行。units は「主に読むまとまり」を区切った物（「—（…）」は [] と note）。
 *
 * @typedef {{ stops: boolean|null, scope: 'none'|'units'|'all'|'unknown', units: string[], text: string }} Approval
 *   未決の承認の列。止めない → scope none、止める（全部）→ all、止める（まとまり名, …）→ units。読めない文は unknown。
 *
 * @typedef {{ name: string|null, consult: string[], note: string|null, text: string }} Respondent
 *   答える人の列。「倉庫担当（依頼者とも）」は name 倉庫担当、consult [依頼者]。とも で終わらない括弧は note。
 *
 * @typedef {{ label: string, text: string }} Choice  候補の 1 つ（記号 A・B … と文）。
 * @typedef {{ kind: 'choices'|'free'|'text'|'none', choices: Choice[], example: string|null, text: string }} Candidates
 *   choices は「A: … B: …」、free は「書いて答える（例: …）」、text はほかの文、none は空・—・未確定。
 *
 * @typedef {object} Issue  未決の 1 行（定義は definitions にもある）。
 * @property {string} id
 * @property {string} document
 * @property {number} line
 * @property {string} title  決めること。
 * @property {Approval} approval
 * @property {string|null} reversible  戻せるか。
 * @property {Respondent} answerer
 * @property {string|null} when  決める時。
 * @property {string|null} trouble  困ること。
 * @property {Candidates} candidates
 * @property {string|null} recommendation  仮の答え（おすすめ）。先頭の候補の記号（「C。…」の C。）は外した文。
 * @property {string|null} recommendationLabel  仮の答えの先頭に書いた候補の記号（候補にある記号の時だけ。無ければ null）。
 * @property {string|null} reason  理由の列（雛形のように別の列にある時だけ）。
 * @property {string|null} decider  決める人。
 * @property {string|null} deadline  いつまでに。
 * @property {string[]} impact  影響の列の ID。
 * @property {string|null} status
 * @property {Record<string, string>} columns
 *
 * @typedef {object} Example  確かめる例の 1 行。
 * @property {string} id
 * @property {string} document
 * @property {number} line
 * @property {string} scene  場面。
 * @property {Respondent} answerer
 * @property {string|null} kind  種類。
 * @property {Candidates} candidates  末尾の「（おすすめ X…）」を除いた候補。
 * @property {{ label: string, note: string|null }|null} recommendation  候補の末尾の「（おすすめ X。…）」。
 * @property {{ text: string|null, label: string|null, answered: boolean }} answer  人の答え。label は先頭の記号。
 * @property {string[]} rules  決まりの列の ID。
 * @property {string[]} issues  未決の列の ID。
 * @property {Record<string, string>} columns
 *
 * @typedef {{ question: string, id: string, answer: string|null, answeredBy: string|null, issues: string[], document: string, line: number, section: Section, columns: Record<string, string> }} AnswerRecord
 *   01-回答の記録 の答えの 1 行。document と section は行のある文書と節（画面からの取り込みの節の照合に使う）。
 *
 * @typedef {{ task: string, now: string|null, nowLabel: string|null, future: string|null, related: string[], issues: string[], document: string, line: number, columns: Record<string, string> }} FlowRow
 *   業務の今とこれからの 1 行。related は「関連」の列の ID（範囲は展開済み）。
 *
 * @typedef {{ unit: string|null, document: string, line: number, from: string, event: string, to: string, initial: boolean, actor: string|null, rules: string[], issues: string[], columns: Record<string, string> }} StateTransition
 *   状態の移り変わりの 1 行。initial は元の状態が「（はじめ）」の時。
 *
 * @typedef {{ action: string, from: string, to: string, initial: boolean, condition: string|null, issues: string[], document: string, line: number, columns: Record<string, string> }} ScreenTransition
 *   画面の移り変わりの 1 行。from・to は画面の ID（元が「（はじめ）」なら from は「（はじめ）」で initial: true）。
 *
 * @typedef {{ content: string, screen: string, order: number|null, part: string|null, issues: string[], document: string, line: number, columns: Record<string, string> }} ScreenContent
 *   画面の中身の 1 行（並びは表の順。order は並びの列の数）。
 *
 * @typedef {{ name: string, document: string, line: number, header: string[], rows: { line: number, cells: string[] }[] }} DataExample
 *   22-データ の「データの例」の ### ごとの表（### が無ければ ## の名前）。
 *
 * @typedef {object} DataMatrix  機能とデータの対応の表。
 * @property {string} document
 * @property {number} line
 * @property {{ id: string, label: string, header: string }[]} columns  見出しのセル「DATA-01 商品」を ID と名前に分けた物。
 * @property {{ function: string|null, label: string, line: number, cells: Record<string, string[]> }[]} rows
 *   行の先頭「商品の登録（FN-01）」の機能の ID と名前。cells はデータの ID → 印（作・読・直・消）。
 *
 * @typedef {{ content: string, id: string, action: string|null, defined: boolean, line: number }} ChangeTouch
 * @typedef {{ path: string, title: string|null, touches: ChangeTouch[] }} Change  変更/ の記録と「触れる ID」の表。
 *
 * @typedef {{ document: string, line: number, section: Section, header: string[], rows: { line: number, cells: string[] }[] }} Table
 *   形 3 の文書（変更/ を除く）の全部の表。見出しの行の次が区切りの行の物だけ。cells は見出しの数にそろえる。
 *
 * @typedef {{ document: string|null, code: string, missing: string }} Warning  期待した表・文書が無い時の知らせ。
 *
 * @typedef {object} RequirementModel
 * @property {1} schemaVersion
 * @property {ModelDocument[]} documents  形 3 の文書（パスの符号位置順）。
 * @property {string[]} ignored  形 3 でない md のパス（形 2 の要件定義・ベンチマークなど）。
 * @property {Unit[]} units
 * @property {Record<string, Definition>} definitions  ID → 定義（キーは種類の符号位置と番号の順）。重複は先の物だけ。
 * @property {Relation[]} relations
 * @property {Record<string, Incoming[]>} incoming  上流の ID → 関係を書いた下流の一覧。
 * @property {Duplicate[]} duplicates
 * @property {UndefinedReference[]} undefinedReferences
 * @property {Answerer[]} answerers
 * @property {Issue[]} issues
 * @property {Example[]} examples
 * @property {AnswerRecord[]} answers
 * @property {FlowRow[]} businessFlow
 * @property {StateTransition[]} stateTransitions
 * @property {ScreenTransition[]} screenTransitions
 * @property {(ScreenTransition & { openSide: 'from'|'to' })[]} screenTransitionsOpen
 *   元の画面か行き先の画面の片方だけが空欄の印（未確定・— など）の行。移り変わりの行の数に数えない（openSide は空欄の側）。
 * @property {ScreenContent[]} screenContents
 * @property {DataExample[]} dataExamples
 * @property {DataMatrix|null} dataMatrix
 * @property {Change[]} changes
 * @property {Table[]} tables
 * @property {Warning[]} warnings
 * @property {Record<string, { document: string[], table: string[], documentPath: string|null, line: number|null }>} functionLinks
 *   要求 → 結ぶ機能の組の出どころ。document は要求の文書の front matter の 機能、table は 21 の機能の行の 要求 の列（旧い組）。
 *   モデルは両方を 機能 → 要求 の参照（列 要求）に揃えて relations・incoming に入れる。
 */

export const MODEL_SCHEMA_VERSION = 1;
// 表示の置き場（正本の組のフォルダーの中）。readRequirementSet は読まない。
export const VIEW_DIRECTORY_NAME = '表示';
// 22-データ の「機能とデータの対応」の表の見出し 2 の名前（雛形の名前。表そのものは parseRequirementSet の dataMatrix が見出しの行の形で見分ける）。
export const DATA_MATRIX_HEADING = '機能とデータの対応';
const INITIAL = '（はじめ）';
const ID_CELL = /^[A-Z]+-\d+$/;
const ID_SCAN = /(?<![A-Za-z0-9])([A-Z]+)-(\d+)(?![A-Za-z0-9])(?:\s*[〜～~]\s*([A-Z]+)-(\d+)(?![A-Za-z0-9]))?(?:[（(]([^（）()]*)[）)])?/g;
const RANGE_LIMIT = 500;
const EMPTY_CELL = /^(?:|—|-|–|―|未確定|なし|無し)$/;

// 符号位置の順（localeCompare は使わない）。
/**
 * 文に出す文書の名前（拡張子を落とす。例 00-製品.md → 00-製品）。表示/ に保存される文の字面なので、前の版と同じ形を保つ。
 */
export const documentLabel = path => String(path).replace(/\.md$/i, '');

export function compareCodePoints(a, b) {
  const left = [...String(a)], right = [...String(b)];
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const difference = left[index].codePointAt(0) - right[index].codePointAt(0);
    if (difference) return difference;
  }
  return left.length - right.length;
}
// ID の順: 種類（接頭辞）の符号位置、番号、ID の文字列。
export function compareIds(a, b) {
  const left = /^([A-Z]+)-(\d+)$/.exec(a), right = /^([A-Z]+)-(\d+)$/.exec(b);
  if (!left || !right) return compareCodePoints(a, b);
  return compareCodePoints(left[1], right[1]) || Number(left[2]) - Number(right[2]) || compareCodePoints(a, b);
}
const kindOf = id => id.slice(0, id.indexOf('-'));

/**
 * 関係のセル（と文）から ID を読む。区切りは「, 」「、」。範囲「REQ-01〜REQ-03」は展開する。
 * 直後の括弧は注記（`FN-12（判定だけ）`）。「—」・空は []。kinds を渡すと、その種類の ID だけを返す。
 * @param {string} text
 * @param {Set<string>|string[]} [kinds]
 * @returns {CellReference[]}
 */
export function parseRelationCell(text, kinds) {
  const value = String(text ?? '').trim();
  if (EMPTY_CELL.test(value)) return [];
  const allowed = kinds ? new Set(kinds) : null;
  const found = [];
  const push = (id, note) => { if (!allowed || allowed.has(kindOf(id))) found.push({ id, note }); };
  for (const match of value.matchAll(ID_SCAN)) {
    const [, kind, number, endKind, endNumber, rawNote] = match;
    const note = rawNote === undefined ? null : rawNote.trim() || null;
    const start = `${kind}-${number}`;
    if (endKind === undefined) { push(start, note); continue; }
    const end = `${endKind}-${endNumber}`;
    const from = Number(number), to = Number(endNumber);
    if (endKind !== kind || to < from || to - from > RANGE_LIMIT) { push(start, null); push(end, note); continue; }
    for (let current = from; current <= to; current += 1) push(`${kind}-${String(current).padStart(number.length, '0')}`, note);
  }
  return found;
}

const uniqueIds = references => [...new Set(references.map(reference => reference.id))];
const separatorRow = cells => cells.length > 0 && cells.every(cell => /^:?-{1,}:?$/.test(cell));
const textOrNull = value => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());

// 列の名前で引く。names は完全一致の候補、prefixes は前方一致の候補。最初に見つかった列の名前を返す。
function findColumn(header, { names = [], prefixes = [], exclude = [] } = {}) {
  for (const name of names) if (header.includes(name)) return name;
  for (const prefix of prefixes) {
    const found = header.find(cell => cell.startsWith(prefix) && !exclude.includes(cell));
    if (found !== undefined) return found;
  }
  return null;
}
const idColumnOf = header => header.find(cell => cell === 'ID' || cell.endsWith('ID')) ?? null;
const rowColumns = (header, cells) => {
  const columns = {};
  header.forEach((name, index) => { if (!Object.hasOwn(columns, name)) columns[name] = cells[index] ?? ''; });
  return columns;
};

// 文書に受入条件の節（深さ 2）があるか。
function hasAcceptanceSection(body) {
  return body.prose.some(entry => entry.section.h2 !== null && entry.section.h3 === null && /^(?:acceptance criteria|受入条件|受け入れ条件)$/i.test(entry.section.h2) && entry.text === entry.section.h2);
}

// 文書を行・表・見出しに分ける。質問台帳の節（intake が書く部分）は読まない。
function readDocument(text) {
  const { lines } = markdownLines(text);
  let title = null, h2 = null, h3 = null, ledger = false;
  const tables = [], prose = [], ledgerIds = [];
  let current = null;
  for (const line of lines) {
    if (line.frontMatter) continue;
    if (line.heading) {
      current = null;
      const { depth, title: heading } = line.heading;
      if (depth === 1 && title === null) title = heading;
      if (depth <= 2) { ledger = depth === 2 && heading === QUESTION_LEDGER_HEADING; h2 = depth === 2 ? heading : null; h3 = null; }
      else if (depth === 3) h3 = heading;
      if (!ledger) prose.push({ text: heading, line: line.number, section: { h2, h3 } });
      // 質問台帳の問い（### Q-NN category）。定義にはしないが、参照の点検で台帳の問いとして認める（台帳の問いの参照）。
      else if (depth === 3) { const match = /^(Q-\d+)(?!\d)/.exec(heading); if (match) ledgerIds.push(match[1]); }
      continue;
    }
    if (ledger) { current = null; continue; }
    if (line.fence) { current = null; continue; }
    const cells = markdownTableCells(line.text);
    if (!cells) { current = null; if (line.text.trim()) prose.push({ text: line.text, line: line.number, section: { h2, h3 } }); continue; }
    if (!current) { current = { line: line.number, section: { h2, h3 }, raw: [] }; tables.push(current); }
    current.raw.push({ cells, line: line.number });
  }
  const parsed = [];
  for (const table of tables) {
    if (table.raw.length < 2 || !separatorRow(table.raw[1].cells)) {
      // 区切りの行の無い | の行は表として読まない（文として見る）。
      for (const row of table.raw) prose.push({ text: row.cells.join(' '), line: row.line, section: table.section });
      continue;
    }
    const header = table.raw[0].cells;
    const rows = table.raw.slice(2).filter(row => !separatorRow(row.cells))
      .map(row => ({ line: row.line, cells: header.map((_, index) => row.cells[index] ?? '') }));
    parsed.push({ line: table.line, section: table.section, header, rows });
  }
  prose.sort((a, b) => a.line - b.line);
  return { title, tables: parsed, prose, ledger: ledgerIds };
}

function parseApproval(text) {
  const value = String(text ?? '').trim();
  if (value === '止めない') return { stops: false, scope: 'none', units: [], text: value };
  const match = /^止める\s*[（(](.*)[）)]$/.exec(value);
  if (match) {
    const inner = match[1].trim();
    if (inner === '全部') return { stops: true, scope: 'all', units: [], text: value };
    const units = inner.split(/、|,\s*|，/).map(part => part.trim()).filter(Boolean);
    if (units.length) return { stops: true, scope: 'units', units, text: value };
  }
  return { stops: value === '止める' ? true : null, scope: 'unknown', units: [], text: value };
}

// 答える人の列の文を Respondent にする（点検が、未決・例のほかに非機能の行の答える人を見るのにも使う）。
export function parseRespondent(text) {
  const value = String(text ?? '').trim();
  if (EMPTY_CELL.test(value)) return { name: null, consult: [], note: null, text: value };
  const group = trailingBracket(value);
  if (!group) return { name: value, consult: [], note: null, text: value };
  const inner = group.inner.trim();
  if (inner.endsWith('とも')) {
    const consult = inner.slice(0, -2).split(/、|,\s*|，/).map(part => part.trim()).filter(Boolean);
    return { name: group.before.trim() || null, consult, note: null, text: value };
  }
  return { name: group.before.trim() || null, consult: [], note: inner || null, text: value };
}
// 文の終わりの括弧（全角・半角）を、中の括弧の入れ子を数えて外す（例: 「倉庫の人（管理者が「倉庫の人（在庫の担当）に聞いて」）」）。
// 終わりが閉じ括弧でない・対になる開き括弧が無い時は null。
function trailingBracket(value) {
  if (!/[）)]$/.test(value)) return null;
  let depth = 0;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    const char = value[index];
    if (char === '）' || char === ')') depth += 1;
    else if (char === '（' || char === '(') {
      depth -= 1;
      if (depth === 0) return { before: value.slice(0, index), inner: value.slice(index + 1, -1) };
    }
  }
  return null;
}

const CHOICE_LABEL = /(?:^|(?<=[。．.\s]))([A-Z])[:：]\s*/g;
function parseCandidates(text) {
  const value = String(text ?? '').trim();
  if (EMPTY_CELL.test(value)) return { kind: 'none', choices: [], example: null, text: value };
  if (value.startsWith('書いて答える')) {
    const example = /[（(]例[:：]\s*(.*)[）)]\s*$/.exec(value);
    return { kind: 'free', choices: [], example: example ? example[1].trim() : null, text: value };
  }
  const labels = [...value.matchAll(CHOICE_LABEL)];
  if (!labels.length || labels[0].index !== 0) return { kind: 'text', choices: [], example: null, text: value };
  const choices = labels.map((match, index) => {
    const end = index + 1 < labels.length ? labels[index + 1].index : value.length;
    return { label: match[1], text: value.slice(match.index + match[0].length, end).trim().replace(/。$/, '') };
  });
  return { kind: 'choices', choices, example: null, text: value };
}

// 例の候補の末尾の「（おすすめ A）」「（おすすめ A。理由）」を外す。
function splitRecommendation(text) {
  const value = String(text ?? '').trim();
  const match = /[（(]おすすめ\s*([A-Z])(?![A-Za-z0-9])\s*[。、]?\s*([^（）()]*)[）)]\s*$/.exec(value);
  if (!match) return { rest: value, recommendation: null };
  return { rest: value.slice(0, match.index).trim(), recommendation: { label: match[1], note: match[2].trim() || null } };
}

// 未決の仮の答えの先頭の「C。」「C: 」を外す。記号は候補にある物だけ読む（無い記号や、記号の無い今の書き方は文のまま）。
function splitIssueRecommendation(text, candidates) {
  if (text === null || text === undefined) return { recommendation: text ?? null, recommendationLabel: null };
  const match = /^([A-Z])(?:[。．.:：]\s*|\s*$)/.exec(text);
  if (!match || candidates.kind !== 'choices' || !candidates.choices.some(choice => choice.label === match[1])) return { recommendation: text, recommendationLabel: null };
  const rest = text.slice(match[0].length).trim();
  return { recommendation: rest === '' ? null : rest, recommendationLabel: match[1] };
}

function parseAnswer(text) {
  const value = textOrNull(text);
  if (value === null || EMPTY_CELL.test(value)) return { text: value, label: null, answered: false };
  const answered = !value.startsWith('まだ聞いていない');
  const label = answered ? (/^([A-Z])(?![A-Za-z0-9])/.exec(value)?.[1] ?? null) : null;
  return { text: value, label, answered };
}

const pick = (columns, header, options) => { const name = findColumn(header, options); return name === null ? null : textOrNull(columns[name]); };
const refsOf = (columns, header, options, kinds) => { const name = findColumn(header, options); return name === null ? [] : uniqueIds(parseRelationCell(columns[name], kinds)); };

/**
 * 正本の組の md を読んでモデルにする（純粋な関数）。
 * @param {SourceFile[]} files  正本の組のフォルダーからの相対パス（/ 区切り）と中身。番号の記録.json と 表示/ は渡さない。
 * @returns {RequirementModel}
 */
export function parseRequirementSet(files) {
  if (!Array.isArray(files)) throw new TypeError('parseRequirementSet には [{ path, text }] の配列を渡します。');
  const sources = files.map(file => {
    if (!file || typeof file.path !== 'string' || typeof file.text !== 'string') throw new TypeError('parseRequirementSet の各要素は { path: string, text: string } です。');
    return { path: file.path.replaceAll('\\', '/'), text: file.text };
  }).sort((a, b) => compareCodePoints(a.path, b.path));

  const warnings = [];
  const warn = (document, code, missing) => warnings.push({ document, code, missing });
  const documents = [], ignored = [], parsed = [];
  for (const source of sources) {
    if (documentFormat(source.text) !== 3) { ignored.push(source.path); continue; }
    const part = frontMatterValue(source.text, 'part');
    if (!part) { warn(source.path, 'part-missing', 'front matter の part'); ignored.push(source.path); continue; }
    const body = readDocument(source.text);
    const idKind = idDocumentKind(part);
    if (idKind) {
      // 1 件 1 文書: front matter の欄を表の行と同じ列にして読む。定義は属する先（要求はまとまり）のものとして扱う。
      const record = readIdDocument(idKind, source.path, source.text, body.title);
      if (!record.id || !ID_CELL.test(record.id) || kindOf(record.id) !== idKind.kind) warn(source.path, 'id-document-id-missing', `front matter の id（${idKind.kind}-NN）`);
      else if (record.fileId !== record.id) warn(source.path, 'id-document-name-mismatch', `ファイル名の ID（${record.fileId ?? '無し'}）と同じ front matter の id（${record.id}）`);
      if (idKind.owner && !record.owner) warn(source.path, 'id-document-owner-missing', `front matter の ${idKind.owner}`);
      documents.push({ path: source.path, part, title: body.title, unit: null, id: record.id, owner: record.owner, fieldLines: record.fieldLines });
      parsed.push({ ...source, part, unit: record.owner, body, idKind, record });
      continue;
    }
    const unit = part === FORMAT3_UNIT_PART ? body.title : null;
    if (part === FORMAT3_UNIT_PART && !body.title) warn(source.path, 'unit-title-missing', 'まとまりの文書の題（# 見出し）');
    documents.push({ path: source.path, part, title: body.title, unit });
    parsed.push({ ...source, part, unit, body });
  }
  const ofPart = part => parsed.filter(document => document.part === part);
  const product = ofPart('製品');
  if (!product.length) warn(null, 'product-missing', '製品の文書（part: 製品）');
  // 2 つ以上ある時は、パスの順で先の 1 つだけを読む（後ろの文書の答える人・まとまりの順番は使われない）。点検はこれを失敗にする。
  else if (product.length > 1) warn(product[1].path, 'product-duplicate', `目的と範囲の文書（part: 製品）が ${product.length} つある: ${product.map(document => document.path).join(' と ')}。中身を 1 つに合わせ、残りを消す（今は先の ${product[0].path} だけを読んでいる）`);
  const canonical = parsed.filter(document => document.part !== FORMAT3_CHANGE_PART);

  // 知っている種類: 採番できる種類と、ID の列に定義された種類（帳票 RP・処理 BT・連携 IF など）。
  const kinds = new Set(REQUIREMENT_ID_KINDS);
  for (const document of canonical) for (const table of document.body.tables) {
    const idColumn = idColumnOf(table.header);
    if (idColumn === null) continue;
    const index = table.header.indexOf(idColumn);
    for (const row of table.rows) if (ID_CELL.test(row.cells[index])) kinds.add(kindOf(row.cells[index]));
  }

  // 定義（表の行）と受入条件。
  const all = [];
  const tables = [];
  for (const document of canonical) {
    if (document.idKind && document.record.id && ID_CELL.test(document.record.id) && kindOf(document.record.id) === document.idKind.kind) {
      const { record, idKind } = document;
      const references = [];
      for (const [name, text] of Object.entries(record.columns)) {
        // 逆向きに読む欄（要求の文書の 機能）は、この文書の参照にせず、下で指された側（機能）の参照に揃える。
        if (name === 'ID' || Object.hasOwn(idKind.reverse ?? {}, name)) continue;
        for (const reference of parseRelationCell(text, kinds)) if (reference.id !== record.id) references.push({ id: reference.id, column: name, note: reference.note });
      }
      all.push({
        id: record.id, kind: idKind.kind, document: document.path, line: record.idLine, unit: document.unit, section: { h2: idKind.heading, h3: null },
        columns: record.columns, name: record.name, source: textOrNull(record.fields['出どころ']), status: textOrNull(record.fields['状態']), references,
      });
    }
    for (const table of document.body.tables) {
      tables.push({ document: document.path, line: table.line, section: table.section, header: table.header, rows: table.rows });
      const idColumn = idColumnOf(table.header);
      if (idColumn === null) continue;
      const idIndex = table.header.indexOf(idColumn);
      const sourceColumn = findColumn(table.header, { names: ['出どころ'] });
      const statusColumn = findColumn(table.header, { names: ['状態'] });
      for (const row of table.rows) {
        const id = row.cells[idIndex];
        if (!ID_CELL.test(id)) continue;
        // 回答の記録の ID の列が定義するのは問い Q だけ。ほかの ID（画面から取り込んだ未決・例・前提の行の答え）は、答えた先への参照で、
        // 定義にも関係にも数えない（同じ ID を 2 か所で定義したことにせず、答えの行が重さやまとまりを変えないため）。
        if (document.part === '回答の記録' && kindOf(id) !== 'Q') continue;
        const columns = rowColumns(table.header, row.cells);
        const references = [];
        table.header.forEach((name, index) => {
          if (index === idIndex) return;
          for (const reference of parseRelationCell(row.cells[index], kinds)) if (reference.id !== id) references.push({ id: reference.id, column: name, note: reference.note });
        });
        all.push({
          id, kind: kindOf(id), document: document.path, line: row.line, unit: document.unit, section: table.section, columns,
          name: row.cells[0] ?? '', source: sourceColumn === null ? null : textOrNull(columns[sourceColumn]),
          status: statusColumn === null ? null : textOrNull(columns[statusColumn]), references,
        });
      }
    }
    if (document.part !== FORMAT3_UNIT_PART && !document.idKind?.acceptance) continue;
    // 受入条件の節の無いまとまりの文書（要求を 要求/ の文書に書く組）は、まとまりの文書からは受入条件を読まない。
    if (document.part === FORMAT3_UNIT_PART && !hasAcceptanceSection(document.body)) continue;
    let criteria;
    try { criteria = acceptanceDefinitions(document.text); }
    catch (error) { warn(document.path, 'acceptance-unreadable', `受入条件（読めない: ${error.message}）`); continue; }
    const { lines } = markdownLines(document.text);
    for (const { id, body } of criteria) {
      const escaped = id.replace(/[-]/g, '\\-');
      const line = lines.find(entry => !entry.fence && !entry.frontMatter && new RegExp(`^\\s*[-*+]\\s+(?:\\[[ xX]\\]\\s+)?${escaped}:`).test(entry.text))?.number ?? 0;
      const inside = label => [...body.matchAll(new RegExp(`[（(]${label}[:：]\\s*([^（）()]*)[）)]`, 'g'))].flatMap(match => uniqueIds(parseRelationCell(match[1], kinds)));
      const requirements = [...new Set(inside('要求'))], rules = [...new Set(inside('決まり'))];
      const references = parseRelationCell(body, kinds).filter(reference => reference.id !== id).map(reference => ({
        id: reference.id, column: requirements.includes(reference.id) ? '要求' : rules.includes(reference.id) ? '決まり' : '本文', note: reference.note,
      }));
      all.push({ id, kind: kindOf(id), document: document.path, line, unit: document.unit, section: { h2: '受入条件', h3: null }, columns: {}, name: body, source: null, status: null, references, body, requirements, rules });
    }
  }

  // 重複（先に出た物を定義にする。順は文書のパスの順、文書の中は行の順）。
  const documentOrder = new Map(documents.map((document, index) => [document.path, index]));
  const placeOrder = (a, b) => documentOrder.get(a.document) - documentOrder.get(b.document) || a.line - b.line;
  all.sort((a, b) => compareIds(a.id, b.id) || placeOrder(a, b));
  const definitions = {}, duplicates = [];
  for (const definition of all) {
    if (!Object.hasOwn(definitions, definition.id)) { definitions[definition.id] = definition; continue; }
    let duplicate = duplicates.find(entry => entry.id === definition.id);
    if (!duplicate) { duplicate = { id: definition.id, places: [{ document: definitions[definition.id].document, line: definitions[definition.id].line }] }; duplicates.push(duplicate); }
    duplicate.places.push({ document: definition.document, line: definition.line });
  }

  // 要求の文書の 機能 の欄（逆向きに読む欄）を、21 の機能の行の 要求 の列と同じ向き（機能 → 要求）の参照に揃える。
  // functionLinks は要求ごとの機能の組の出どころ（document: 要求の文書の欄、table: 21 の表の行が指す物）。両方にある要求だけを点検が比べる。
  const functionLinks = {};
  const linkOf = id => (functionLinks[id] ??= { document: [], table: [], documentPath: null, line: null });
  for (const definition of Object.values(definitions)) {
    if (definition.kind !== 'FN') continue;
    for (const reference of definition.references) if (kindOf(reference.id) === 'REQ' && reference.column === '要求') linkOf(reference.id).table.push(definition.id);
  }
  const reverseUndefined = [];
  for (const document of canonical) {
    const { idKind, record } = document;
    if (!idKind || !record?.id || definitions[record.id]?.document !== document.path) continue;
    for (const [field, column] of Object.entries(idKind.reverse ?? {})) {
      const listed = uniqueIds(parseRelationCell(record.fields[field], ['FN']));
      if (!listed.length) continue;
      const link = linkOf(record.id);
      link.documentPath = document.path; link.line = record.fieldLines[field] ?? record.idLine;
      for (const id of listed) {
        link.document.push(id);
        if (!Object.hasOwn(definitions, id)) { reverseUndefined.push({ id, document: document.path, line: link.line, column: field }); continue; }
        const target = definitions[id];
        if (!target.references.some(reference => reference.id === record.id && reference.column === column)) target.references.push({ id: record.id, column, note: null });
      }
    }
  }
  for (const link of Object.values(functionLinks)) { link.document = [...new Set(link.document)].sort(compareIds); link.table = [...new Set(link.table)].sort(compareIds); }

  // 関係と逆向き。
  const relations = [], incomingLists = new Map();
  for (const definition of Object.values(definitions)) {
    const seen = new Set();
    for (const reference of definition.references) {
      if (!Object.hasOwn(definitions, reference.id)) continue;
      const key = `${reference.id}\u0000${reference.column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      relations.push({ from: definition.id, to: reference.id, column: reference.column, note: reference.note });
      if (!incomingLists.has(reference.id)) incomingLists.set(reference.id, []);
      incomingLists.get(reference.id).push({ id: definition.id, column: reference.column });
    }
  }
  const incoming = {};
  for (const id of [...incomingLists.keys()].sort(compareIds)) {
    incoming[id] = incomingLists.get(id).sort((a, b) => compareIds(a.id, b.id) || compareCodePoints(a.column, b.column));
  }

  // 定義の無い ID への参照（表の行と表の外の行。変更/ の記録は、これから足す ID を書くので数えない）。
  const undefinedReferences = [];
  const undefinedSeen = new Set();
  // まとまりの文書の質問台帳の問い（Q-NN）。正本の文と出どころの括弧の中では参照として認める。出どころの括弧の外は
  // 人の言葉の印になるので認めない（台帳の問いは AI の調査の答え --via agent を含む。括弧の外の判定は isAiAdded と同じ置き換え）。
  const ledgerQuestions = new Set(canonical.filter(document => document.part === FORMAT3_UNIT_PART).flatMap(document => document.body.ledger));
  const outsideParentheses = text => String(text ?? '').replace(/[（(][^（）()]*[）)]/g, ' ');
  const noteUndefined = (id, document, line, column, cellText = null) => {
    if (Object.hasOwn(definitions, id)) return;
    if (ledgerQuestions.has(id) && (column !== '出どころ' || !parseRelationCell(outsideParentheses(cellText), kinds).some(reference => reference.id === id))) return;
    const key = `${document}\u0000${line}\u0000${id}\u0000${column ?? ''}`;
    if (undefinedSeen.has(key)) return;
    undefinedSeen.add(key);
    undefinedReferences.push({ id, document, line, column });
  };
  for (const document of canonical) {
    for (const table of document.body.tables) {
      for (const row of table.rows) table.header.forEach((name, index) => {
        for (const reference of parseRelationCell(row.cells[index], kinds)) noteUndefined(reference.id, document.path, row.line, name, row.cells[index]);
      });
    }
    for (const line of document.body.prose) for (const reference of parseRelationCell(line.text, kinds)) noteUndefined(reference.id, document.path, line.line, null);
  }
  for (const reference of reverseUndefined) noteUndefined(reference.id, reference.document, reference.line, reference.column);
  undefinedReferences.sort((a, b) => placeOrder(a, b) || compareIds(a.id, b.id) || compareCodePoints(a.column ?? '', b.column ?? ''));

  // まとまりと順番、答える人（目的と範囲の文書）。
  const units = [];
  const unitDocuments = ofPart(FORMAT3_UNIT_PART);
  const productDocument = product[0];
  const productTable = (heading, column) => productDocument?.body.tables.find(table => table.section.h2 === heading && table.header.includes(column));
  const answerers = [];
  if (productDocument) {
    const order = productTable('まとまりと順番', 'まとまり');
    if (!order) warn(productDocument.path, 'unit-order-missing', '「まとまりと順番」の表（列: まとまり）');
    else {
      const index = order.header.indexOf('まとまり');
      order.rows.forEach((row, position) => {
        const name = row.cells[index].trim();
        if (EMPTY_CELL.test(name) || units.some(unit => unit.name === name)) return;
        const document = unitDocuments.find(candidate => candidate.unit === name);
        if (!document) warn(productDocument.path, 'unit-document-missing', `まとまり「${name}」の文書（part: まとまり、題: ${name}）`);
        units.push({ name, path: document?.path ?? null, order: position, columns: rowColumns(order.header, row.cells) });
      });
    }
    const respondents = productTable('答える人', '呼び名');
    if (!respondents) warn(productDocument.path, 'answerers-missing', '「答える人」の表（列: 呼び名）');
    else {
      for (const row of respondents.rows) {
        const columns = rowColumns(respondents.header, row.cells);
        const name = textOrNull(columns['呼び名']);
        // 雛形の空欄の印（未確定・—）は人でない（回答の画面を作らない）。
        if (name === null || EMPTY_CELL.test(name)) continue;
        const unitsText = pick(columns, respondents.header, { names: ['主に読むまとまり'] });
        let note = null, names = [];
        if (unitsText !== null) {
          const dash = /^[—\-–―]\s*(?:[（(](.*)[）)])?$/.exec(unitsText);
          if (dash) note = dash[1]?.trim() || null;
          else names = unitsText.split(/、|,\s*|，/).map(part => part.trim()).filter(Boolean);
        }
        answerers.push({ name, who: pick(columns, respondents.header, { names: ['誰か', '答える範囲'] }), units: names, note, line: row.line, columns });
      }
    }
  }
  for (const document of unitDocuments) {
    if (document.unit === null || units.some(unit => unit.name === document.unit)) continue;
    if (productDocument) warn(document.path, 'unit-not-ordered', `${documentLabel(productDocument.path)} の「まとまりと順番」の表に、まとまり「${document.unit}」の行`);
    units.push({ name: document.unit, path: document.path, order: null, columns: {} });
  }
  // まとまりに結ぶ 1 件 1 文書（front matter の まとまり がまとまりの名前の物）。パスの順。
  const linkedDocuments = name => parsed.filter(document => document.idKind && document.part !== FORMAT3_CHANGE_PART && document.unit === name);
  for (const document of parsed) {
    if (document.idKind && document.unit !== null && !units.some(unit => unit.name === document.unit)) warn(document.path, 'id-document-unit-unknown', `${document.idKind.owner}「${document.unit}」のまとまりの文書`);
  }
  for (const unit of units) {
    const linked = linkedDocuments(unit.name).map(document => document.path);
    const order = path => path === unit.path ? -1 : linked.indexOf(path);
    const own = Object.values(definitions).filter(definition => (unit.path !== null && definition.document === unit.path) || linked.includes(definition.document))
      .sort((a, b) => order(a.document) - order(b.document) || a.line - b.line || compareIds(a.id, b.id)).map(definition => definition.id);
    unit.definitions = own;
    unit.requirements = own.filter(id => kindOf(id) === 'REQ');
    unit.acceptance = own.filter(id => kindOf(id) === 'AC');
    unit.documents = linked;
    const document = unit.path === null ? null : unitDocuments.find(candidate => candidate.path === unit.path);
    if (document && !linked.length && !document.body.tables.some(table => table.section.h2 === '要求' && idColumnOf(table.header) !== null)) {
      warn(unit.path, 'requirements-table-missing', '「要求」の表（ID の列）か、要求/ の文書');
    }
    if (document && !unit.acceptance.length) warn(unit.path, 'acceptance-missing', 'まとまりの受入条件（まとまりの文書の「受入条件」の節か、結ぶ要求の文書の「受入条件」の節）');
  }

  // 未決。
  const issues = [];
  for (const document of ofPart('未決')) {
    const issueTables = document.body.tables.filter(table => table.section.h2 === '未決の一覧' && idColumnOf(table.header) !== null);
    if (!issueTables.length) warn(document.path, 'issues-table-missing', '「未決の一覧」の表（ID の列）');
    for (const table of issueTables) {
      const idIndex = table.header.indexOf(idColumnOf(table.header));
      for (const row of table.rows) {
        const id = row.cells[idIndex];
        if (!ID_CELL.test(id)) continue;
        const columns = rowColumns(table.header, row.cells), header = table.header;
        const candidates = parseCandidates(pick(columns, header, { names: ['候補'] }) ?? '');
        issues.push({
          id, document: document.path, line: row.line, title: row.cells[0] ?? '',
          approval: parseApproval(pick(columns, header, { names: ['承認', '承認を止めるか'] }) ?? ''),
          reversible: pick(columns, header, { names: ['戻せるか'] }),
          answerer: parseRespondent(pick(columns, header, { names: ['答える人'] }) ?? ''),
          when: pick(columns, header, { names: ['決める時'] }),
          trouble: pick(columns, header, { names: ['困ること'] }),
          candidates,
          ...splitIssueRecommendation(pick(columns, header, { prefixes: ['仮の答え'] }), candidates),
          reason: pick(columns, header, { names: ['理由'] }),
          decider: pick(columns, header, { names: ['決める人'] }),
          deadline: pick(columns, header, { names: ['いつまでに'] }),
          impact: refsOf(columns, header, { names: ['影響'] }, kinds),
          status: pick(columns, header, { names: ['状態'] }),
          columns,
        });
      }
    }
  }

  // 確かめる例。
  const examples = [];
  for (const document of ofPart('確かめる例')) {
    const exampleTables = document.body.tables.filter(table => table.section.h2 === '例の一覧' && idColumnOf(table.header) !== null);
    if (!exampleTables.length) warn(document.path, 'examples-table-missing', '「例の一覧」の表（ID の列）');
    for (const table of exampleTables) {
      const idIndex = table.header.indexOf(idColumnOf(table.header));
      for (const row of table.rows) {
        const id = row.cells[idIndex];
        if (!ID_CELL.test(id)) continue;
        const columns = rowColumns(table.header, row.cells), header = table.header;
        const { rest, recommendation } = splitRecommendation(pick(columns, header, { names: ['起きることの候補', '候補'] }) ?? '');
        examples.push({
          id, document: document.path, line: row.line, scene: row.cells[0] ?? '',
          answerer: parseRespondent(pick(columns, header, { names: ['答える人'] }) ?? ''),
          kind: pick(columns, header, { names: ['種類'] }),
          candidates: parseCandidates(rest), recommendation,
          answer: parseAnswer(pick(columns, header, { names: ['人の答え'] })),
          rules: refsOf(columns, header, { names: ['決まり'] }, kinds),
          issues: refsOf(columns, header, { names: ['未決'] }, kinds),
          columns,
        });
      }
    }
  }

  // 回答の記録。
  const answers = [];
  for (const document of ofPart('回答の記録')) {
    const answerTables = document.body.tables.filter(table => idColumnOf(table.header) !== null && findColumn(table.header, { prefixes: ['答え'], exclude: ['答えた人'] }) !== null);
    if (!answerTables.length) warn(document.path, 'answers-table-missing', '「答えの原文」の表（列: ID・答え）');
    for (const table of answerTables) {
      const idIndex = table.header.indexOf(idColumnOf(table.header));
      for (const row of table.rows) {
        const id = row.cells[idIndex];
        if (!ID_CELL.test(id)) continue;
        const columns = rowColumns(table.header, row.cells), header = table.header;
        answers.push({
          question: row.cells[0] ?? '', id,
          answer: pick(columns, header, { prefixes: ['答え'], exclude: ['答えた人'] }),
          answeredBy: pick(columns, header, { names: ['答えた人'] }),
          issues: refsOf(columns, header, { names: ['未決'] }, kinds), document: document.path, line: row.line, section: table.section, columns,
        });
      }
    }
  }

  // 業務の今とこれから。
  const businessFlow = [];
  for (const document of ofPart('業務フロー')) {
    const flowTables = document.body.tables.filter(table => table.header.includes('業務') && table.header.includes('これから') && findColumn(table.header, { names: ['今'], prefixes: ['今（', '今('] }) !== null);
    if (!flowTables.length) warn(document.path, 'business-flow-missing', '今とこれからの表（列: 業務・今・これから）');
    for (const table of flowTables) {
      const nowLabel = findColumn(table.header, { names: ['今'], prefixes: ['今（', '今('] });
      for (const row of table.rows) {
        const columns = rowColumns(table.header, row.cells);
        const task = textOrNull(columns['業務']);
        // 「業務」が空欄の印（空・—・未確定・なし）の行は、雛形の行か書きかけなので、今とこれからの行に入れない（図にしない）。
        if (task === null || EMPTY_CELL.test(task)) continue;
        businessFlow.push({
          task, now: textOrNull(columns[nowLabel]), nowLabel, future: textOrNull(columns['これから']),
          related: refsOf(columns, table.header, { names: ['関連', '要求'] }, kinds), issues: refsOf(columns, table.header, { names: ['未決'] }, kinds),
          document: document.path, line: row.line, columns,
        });
      }
    }
  }

  // 状態の移り変わり（まとまりごと。無いまとまりもある）。
  const stateTransitions = [];
  for (const document of canonical) {
    for (const table of document.body.tables) {
      const from = findColumn(table.header, { names: ['元の状態', '今の状態'] }), event = findColumn(table.header, { names: ['出来事', '操作'] });
      if (from === null || event === null || !table.header.includes('次の状態')) continue;
      for (const row of table.rows) {
        const columns = rowColumns(table.header, row.cells);
        const fromText = String(columns[from]).trim();
        // 元の状態と次の状態の両方が空欄の印の行（雛形の「未確定」の行）は、移り変わりでない（図にしない）。
        if (EMPTY_CELL.test(fromText) && EMPTY_CELL.test(String(columns['次の状態']).trim())) continue;
        stateTransitions.push({
          unit: document.unit, document: document.path, line: row.line, from: fromText, event: String(columns[event]).trim(), to: String(columns['次の状態']).trim(),
          initial: fromText === INITIAL, actor: pick(columns, table.header, { names: ['誰が'] }),
          rules: refsOf(columns, table.header, { names: ['決まり'] }, kinds), issues: refsOf(columns, table.header, { names: ['未決'] }, kinds), columns,
        });
      }
    }
  }

  // 画面の移り変わりと画面の中身（21-機能と画面）。
  const screenTransitions = [], screenTransitionsOpen = [], screenContents = [];
  for (const document of ofPart('機能と画面')) {
    const transitionTables = document.body.tables.filter(table => ['操作', '元の画面', '行き先の画面'].every(name => table.header.includes(name)));
    if (!transitionTables.length) warn(document.path, 'screen-transitions-missing', '画面の移り変わりの表（列: 操作・元の画面・行き先の画面）');
    for (const table of transitionTables) {
      for (const row of table.rows) {
        const columns = rowColumns(table.header, row.cells);
        const from = String(columns['元の画面']).trim(), to = String(columns['行き先の画面']).trim();
        // 雛形の空欄の印だけの行（未確定）と「該当なし（理由）| — | —」の行は、移り変わりでない（図にしない）。
        if (EMPTY_CELL.test(from) && EMPTY_CELL.test(to)) continue;
        // 元の画面か行き先の画面の片方だけが空欄の印の行は、まだ移り変わりになっていない（行の数に数えず、図の箱にもしない）。
        // 文は落とさず、screenTransitionsOpen に入れて、図の下の一覧の終わりに出す。
        const openSide = EMPTY_CELL.test(from) ? 'from' : EMPTY_CELL.test(to) ? 'to' : null;
        (openSide ? screenTransitionsOpen : screenTransitions).push({
          action: String(columns['操作']).trim(), from, to, initial: from === INITIAL,
          condition: pick(columns, table.header, { names: ['条件'] }), issues: refsOf(columns, table.header, { names: ['未決'] }, kinds),
          document: document.path, line: row.line, columns, ...(openSide ? { openSide } : {}),
        });
      }
    }
    const contentTables = document.body.tables.filter(table => ['中身', '画面', '並び'].every(name => table.header.includes(name)));
    if (!contentTables.length) warn(document.path, 'screen-contents-missing', '画面の中身の表（列: 中身・画面・並び・部品）');
    for (const table of contentTables) {
      for (const row of table.rows) {
        const columns = rowColumns(table.header, row.cells);
        const order = String(columns['並び']).trim();
        screenContents.push({
          content: String(columns['中身']).trim(), screen: String(columns['画面']).trim(), order: /^\d+$/.test(order) ? Number(order) : null,
          part: pick(columns, table.header, { names: ['部品'] }), issues: refsOf(columns, table.header, { names: ['未決'] }, kinds),
          document: document.path, line: row.line, columns,
        });
      }
    }
  }

  // データの例と、機能とデータの対応（22-データ）。
  const dataExamples = [];
  let dataMatrix = null;
  for (const document of ofPart('データ')) {
    const exampleTables = document.body.tables.filter(table => table.section.h2 === 'データの例');
    if (!exampleTables.length) warn(document.path, 'data-examples-missing', '「データの例」の表');
    for (const table of exampleTables) dataExamples.push({ name: table.section.h3 ?? table.section.h2, document: document.path, line: table.line, header: table.header, rows: table.rows });
    const matrix = document.body.tables.find(table => table.header.length > 1 && table.header.slice(1).every(cell => /^[A-Z]+-\d+(?:\s|$)/.test(cell)));
    if (!matrix) { warn(document.path, 'data-matrix-missing', '機能とデータの対応の表（見出しが「DATA-NN 名前」）'); continue; }
    if (dataMatrix) { warn(document.path, 'data-matrix-duplicate', `機能とデータの対応の表は 1 つ（先の ${dataMatrix.document} を使う）`); continue; }
    const columns = matrix.header.slice(1).map(header => { const match = /^([A-Z]+-\d+)\s*(.*)$/.exec(header); return { id: match[1], label: match[2].trim(), header }; });
    dataMatrix = {
      document: document.path, line: matrix.line, columns,
      rows: matrix.rows.map(row => {
        const head = row.cells[0].trim();
        const match = /^(.*?)\s*[（(]([A-Z]+-\d+)[）)]\s*$/.exec(head);
        const cells = {};
        columns.forEach((column, index) => { cells[column.id] = row.cells[index + 1].split(/\s+/).filter(Boolean); });
        return { function: match ? match[2] : null, label: match ? match[1] : head, line: row.line, cells };
      }),
    };
  }

  // 変更の記録（変更/）の「触れる ID」。
  const changes = [];
  for (const document of ofPart(FORMAT3_CHANGE_PART)) {
    const touchTables = document.body.tables.filter(table => ['中身', 'ID', '扱い'].every(name => table.header.includes(name)));
    if (!touchTables.length) warn(document.path, 'change-touches-missing', '「触れる ID」の表（列: 中身・ID・扱い）');
    const touches = [];
    for (const table of touchTables) {
      for (const row of table.rows) {
        const columns = rowColumns(table.header, row.cells);
        const id = String(columns.ID).trim();
        if (!ID_CELL.test(id)) continue;
        touches.push({ content: String(columns['中身']).trim(), id, action: textOrNull(columns['扱い']), defined: Object.hasOwn(definitions, id), line: row.line });
      }
    }
    changes.push({ path: document.path, title: document.body.title, touches });
  }

  return {
    schemaVersion: MODEL_SCHEMA_VERSION, documents, ignored, units, definitions, relations, incoming, duplicates, undefinedReferences,
    answerers, issues, examples, answers, businessFlow, stateTransitions, screenTransitions, screenTransitionsOpen, screenContents, dataExamples, dataMatrix, changes,
    tables, warnings, functionLinks,
    // 表の外の行（見出しを含む）。雛形の節が「未確定」のまま残っていないかの点検（requirements-checks.mjs の templateGaps）が読む。
    prose: canonical.flatMap(document => document.body.prose.map(entry => ({ document: document.path, part: document.part, line: entry.line, section: entry.section, text: entry.text }))),
  };
}

// 下流の要確認でたどる種類（要求・業務の決まり・非機能・機能・画面・受入条件・例）。未決・目標・問い・データからは広げない
// （未決の「影響」の列や出どころの問いは from → to の向きに書かれるので、素朴にたどると未決が受入条件の下流に入る）。
export const DOWNSTREAM_KINDS = Object.freeze(['REQ', 'BR', 'NF', 'FN', 'UI', 'AC', 'EX']);

/**
 * ids の下流（関係を書いた側。model.incoming を 1 段ずつ推移的にたどる）。たどるのも結果に入れるのも DOWNSTREAM_KINDS の ID だけ。
 * ids 自身は結果に入れない（ほかの ids の下流でも入れない）。並びは ID の順。純粋な関数。
 * @param {RequirementModel} model
 * @param {string[]} ids
 * @returns {string[]}
 */
export function downstreamOf(model, ids) {
  if (!model || !model.incoming) throw new TypeError('downstreamOf には parseRequirementSet のモデルを渡します。');
  const traced = id => DOWNSTREAM_KINDS.includes(kindOf(id));
  const starts = new Set(ids);
  const found = new Set();
  let frontier = [...starts].filter(id => /^[A-Z]+-\d+$/.test(id) && traced(id));
  const seen = new Set(frontier);
  while (frontier.length) {
    const next = [];
    for (const id of frontier) {
      for (const entry of model.incoming[id] ?? []) {
        if (!traced(entry.id) || seen.has(entry.id)) continue;
        seen.add(entry.id);
        next.push(entry.id);
        if (!starts.has(entry.id)) found.add(entry.id);
      }
    }
    frontier = next;
  }
  return [...found].sort(compareIds);
}

/**
 * 正本の組のフォルダーから md を集めて parseRequirementSet に渡す。表示/ は読まない。変更/ は読む。リンクは辿らない。
 * 並びはパスの符号位置順。
 * @param {string} dir  正本の組のフォルダー（例: <案件>/docs/product/requirements）。
 * @returns {Promise<RequirementModel>}
 */
export async function readRequirementSet(dir) {
  return parseRequirementSet(await readRequirementSources(dir));
}

/**
 * 正本の組のフォルダーから md を [{ path, text }] で集める（readRequirementSet と同じ範囲。表示/ は読まない）。
 * 点検と表示の道具は、モデルのほかに文書の中身（形の検査・節の写し）も使うので、こちらを読んで parseRequirementSet に渡す。
 * @param {string} dir
 * @returns {Promise<SourceFile[]>}
 */
export async function readRequirementSources(dir) {
  const files = [];
  const walk = async (relative, depth) => {
    if (depth > DOCUMENT_TREE_LIMIT.depth) throw new Error(`${dir} の階層が深すぎる（上限 ${DOCUMENT_TREE_LIMIT.depth}）。`);
    const entries = await readdir(relative ? join(dir, relative) : dir, { withFileTypes: true });
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (path !== VIEW_DIRECTORY_NAME) await walk(path, depth + 1); continue; }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      if (files.length >= DOCUMENT_TREE_LIMIT.files) throw new Error(`${dir} の文書の数が多すぎる（上限 ${DOCUMENT_TREE_LIMIT.files} 件）。`);
      files.push(path);
    }
  };
  if ((await lstat(dir)).isSymbolicLink()) throw new Error(`${dir} はリンクです。正本の組のフォルダーを直接指定してください。`);
  await walk('', 0);
  files.sort(compareCodePoints);
  const sources = [];
  for (const path of files) sources.push({ path, text: await readFile(join(dir, path), 'utf8') });
  return sources;
}
