// requirements fill --file: 展開（intake expand）の直後の雛形の組に、AI が 1 つのファイルで渡した行を入れる入口。
// - 入力は依頼の記録のフォルダー（docs/product/intake/<依頼>/）の JSON。表ごとに列の名前を 1 回書き、行を配列で並べる。
// - 番号は仮の印（@名前）で書く。道具が、全部の検査の後に、依頼の作成と同じロックの中で採って置き換える。
// - 置き換えるのは雛形の行（先頭の列か ID の列が「未確定」）だけ。AI や人が書いた行・人の答え・道具が立てた未決・重い観点の行は変えない。
// - 形の誤りは 1 回で全部返し、文書も番号の記録も変えない。検査が通ったら、新しい文をメモリで点検し、書いて、表示を作り直し、
//   点検の結果と次の手を 1 回で返す。書き込みの途中で失敗したら、元の文に戻す。
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ANSWER_JSON_HINT, readIntakeJsonFile, removeAnswerFile } from './answer-input.mjs';
import { briefExpanded, briefNextStep, readBriefAgreement } from './intake-brief.mjs';
import { allocateIds, ID_RECORD_PATH, REQUIREMENTS_DIRECTORY } from './product-documents.mjs';
import { approvalScopeStatus, PRODUCT_ROWS_LABEL, requirementScopesStatus } from './requirements-approval.mjs';
import { checkRequirements } from './requirements-checks.mjs';
import { DATA_MATRIX_HEADING, parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { AI_FILL_CODES, answerScreenMessages, intakeFillExampleWords, requirementsNextSteps } from './requirements-next-steps.mjs';
import { answerHoldNotice, checkRequirementSet, figureGuideMessages, readAnswerImportRecordText, screenFlowMissing, writeRequirementViews } from './requirements-views.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS, NON_FUNCTIONAL_ASPECTS, isAiAdded } from './requirements-weight.mjs';
import { atomicWrite, cleanInline, exists, pathInside, repoRelative, sha256, withWaitingLock } from './shared.mjs';

// 上限: 実測の 1 回分は約 65 行・約 4,000 字（UTF-8 で約 12 KB）。まとまりが大きい時の 5 倍ほどの余裕を見て 64 KB・400 行
// （人の答えのファイルと同じ大きさの上限。これを超える量は、1 回で人が見られる量でもないので、まとまりを分ける）。
export const FILL_FILE_MAX_BYTES = 64 * 1024;
export const FILL_ROWS_MAX = 400;
export const FILL_FILE_EXAMPLE = 'docs/product/intake/<依頼>/fill.json';
export const FILL_RECORD_NAME = 'fill-record.json';
export const FILL_USAGE = `requirements fill --file ${FILL_FILE_EXAMPLE} [--tier 2|3]`;
// 状態の列に書ける値（合意・決定は人の印と答えで決まるので、この入口では受けない）。
export const FILL_STATES = Object.freeze(['提案', '合意待ち']);
const ISSUE_STATE = '未決';
const NOT_ASKED = 'まだ聞いていない';
const TEMPLATE = '未確定';
const AI_SOURCE = 'AI の提案';
// 書き込みの前に止める点検の失敗（入力の形から来る物。新しく増えた時だけ）。中身の抜け（追跡の抜けなど）は、書いた上で場所つきで返す。
export const FILL_BLOCKING_CODES = Object.freeze(['duplicate-id', 'form3-grammar', 'undefined-reference', 'ai-proposal-agreed', 'heavy-mark-not-from-screen', 'heavy-answer-not-from-screen', 'requirement-unit-invalid']);

const LOCK_PATH = 'docs/product/intake/.create';
// ID の列を持つ表の、節の見出し → 番号の種類。
const KIND_BY_TABLE = Object.freeze({ '目標と測り方': 'G', '業務の決まり': 'BR', '機能': 'FN', '画面': 'UI', 'データの一覧': 'DATA', '例の一覧': 'EX', '未決の一覧': 'ISS' });
const ID_COLUMNS = ['ID', '例ID', '未決ID'];
const MARK_COLUMN = '印';
const ASPECT_TABLE = '非機能';
const MATRIX_TABLE = DATA_MATRIX_HEADING;
const ACCEPTANCE_TABLE = '受入条件';
const FIELD_NAMES = Object.freeze(['目標', '優先度', '機能']);
// 行を 0 件にできない表（目標・機能・受入条件が 0 件の要件は無い）。
export const FILL_REQUIRED_TABLES = Object.freeze(['目標と測り方', '機能', ACCEPTANCE_TABLE]);
// 展開の出力の見本の字（中身に書き替える所）。そのまま残っている入力は断る（残っている所を、表ごとに 1 回で全部返す）。
const EXAMPLE_WORDS = intakeFillExampleWords();
const isExampleWord = value => typeof value === 'string' && EXAMPLE_WORDS.has(value.trim());
const exampleLeftText = places => `見本の字が ${places.length} か所に残っています（${places.join('、')}）。中身に書き替えるか、当てはまらない行を消します`;
// その文書の、表のある節の見出し（要求の文書は「受入条件」も）。
const tableNames = lines => lines.filter(line => /^## /.test(line)).map(line => line.slice(3).trim()).filter(heading => findTable(lines, heading) || heading === ACCEPTANCE_TABLE);
// 前に入れた行を入れ直す時の注意（番号が毎回新しく付くので、同じ行がもう 1 回入る）。
const ADD_NOTE = '。前に requirements fill で入れた行を入れ直す時は、add を付けません（同じ行が新しい番号でもう 1 回入ります。直す時は、その行を編集します）';
const REDO_STEP = 'その行を 1 つずつ編集する（その依頼のフォルダーのファイルで requirements fill を使ってもよい）';
const CHANGE_STEP = '承認の後の変更は、変更/ に 1 件 1 ファイルで記録して、変更の承認を得てから正本の行を直す';
const REAL_ID = /^[A-Z]+-\d+$/;
const MARK_NAME = /^@([\p{L}\p{N}_]+)$/u;
// 文の中の印。前がメールの名前に使う字（英数字と . _ % + -）の @ は印と読まない。@@ は字の @。
const MARK_IN_TEXT = /@@|(?<![A-Za-z0-9._%+-])@([\p{L}\p{N}_]+)/gu;
const INTAKE_MARK = '依頼';

class FillRefused extends Error {}
export const isFillRefused = error => error instanceof FillRefused;
const refuse = (reason, next) => new FillRefused(`requirements fill を実行できません: ${reason}。文書も番号の記録も変えていません。\n次の手: ${next}`);
const refuseAll = (problems, kept) => new FillRefused([`requirements fill を実行できません（誤り ${problems.length} 件。文書も番号の記録も変えていません）:`,
  ...problems.map(problem => `- ${problem}`), `次の手: ファイル（${kept}。消していません）を直して、同じコマンドをもう一度実行する。`].join('\n'));

// 表のセルに入れる文（表を壊さない）: 改行は空白に、| は全角の ／ に替える。引用符とバックスラッシュはそのまま。空は「—」。
const cell = value => String(value ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '／').trim() || '—';
const cellsOf = line => line.trim().replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(part => part.trim());
const rowLine = cells => `| ${cells.join(' | ')} |`;
const short = value => cleanInline(String(value ?? '')).slice(0, 60);

// 雛形の行（置き換えてよい行）: 先頭の列か ID の列が「未確定」。
const isTemplateRow = (cells, idIndex) => cells[0] === TEMPLATE || (idIndex >= 0 && cells[idIndex] === TEMPLATE);

function findSection(lines, heading) {
  const start = lines.findIndex(line => line.trim() === `## ${heading}`);
  if (start < 0) return null;
  let end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  if (end < 0) end = lines.length;
  return { start, end };
}
function findTable(lines, heading) {
  const section = findSection(lines, heading);
  if (!section) return null;
  for (let index = section.start + 1; index < section.end - 1; index += 1) {
    if (!lines[index].startsWith('|') || !/^\|[-| :]+\|\s*$/.test(lines[index + 1])) continue;
    let last = index + 1;
    while (last + 1 < section.end && lines[last + 1].startsWith('|')) last += 1;
    return { ...section, header: index, first: index + 2, last, columns: cellsOf(lines[index]) };
  }
  return null;
}
const frontMatterValue = (lines, name) => {
  if (lines[0]?.trim() !== '---') return null;
  for (let index = 1; index < lines.length && lines[index].trim() !== '---'; index += 1) {
    const match = /^([^:]+):\s*(.*)$/.exec(lines[index]);
    if (match && match[1].trim() === name) return { index, value: match[2].trim() };
  }
  return null;
};

async function readManifest(root, intakeId) {
  const path = pathInside(root, `docs/product/intake/${intakeId}/intake.json`);
  if (!await exists(path)) throw refuse(`依頼の記録（docs/product/intake/${intakeId}/intake.json）がありません`, `${FILL_USAGE} の形で、依頼の記録のフォルダーに置いたファイルを指定する。`);
  return JSON.parse(await readFile(path, 'utf8'));
}

// 文の中の印を集める（知らない印の検査）・置き換える。
const marksIn = text => [...String(text).matchAll(MARK_IN_TEXT)].map(match => match[1]).filter(Boolean);
const substitute = (text, ids) => String(text).replace(MARK_IN_TEXT, (whole, name) => (name === undefined ? '@' : ids.get(name) ?? whole));

/**
 * 入力の形の検査と、文書ごとの書き換えの計画を作る（文書は変えない）。
 * @returns {{ problems: string[], operations: Function[], marks: Map<string, string>, defaults: Map<string, number>, links: Map<string, string[]>, touched: Set<string> }}
 */
function plan(parsed, context) {
  const { documents, unitPath, unitRequirements, answerers, unitOf, approvedUnits } = context;
  const problems = [], operations = [], defaults = new Map(), references = [];
  const marks = new Map(); // 印の名前 → 番号の種類（書いた順）
  const links = new Map(); // 要求の文書のパス → 機能の印・ID
  const touched = new Set();
  let anonymous = 0, rowCount = 0;
  // 書き換えの計画（どの文書の物かを持つ。文書は、番号が決まった後にメモリで書き換える）。
  const push = (path, operation) => { operation.path = path; operations.push(operation); touched.add(path); };
  const seenTargets = new Set();
  const fromRequest = [];
  let matrixWritten = false;
  const noteDefault = (label, column, value) => { const key = `${label}: ${column}=${value}`; defaults.set(key, (defaults.get(key) ?? 0) + 1); };
  const define = (name, kind, where) => {
    if (name === INTAKE_MARK) { problems.push(`${where}: 印 @${INTAKE_MARK} は道具が「依頼 <依頼の ID>」に替える印なので、番号の印には使えません`); return; }
    if (marks.has(name)) { problems.push(`${where}: 印 @${name} が 2 回定義されています（印は 1 行に 1 つ。別の行は別の名前にします）`); return; }
    marks.set(name, kind);
  };
  const newMark = kind => { anonymous += 1; const name = `__${anonymous}`; marks.set(name, kind); return `@${name}`; };
  const refer = (text, where) => { for (const name of marksIn(text)) references.push({ name, where }); };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { problems: ['上の階は { "tables": [ … ], "texts": [ … ], "fields": [ … ] } の形にします'], operations, marks, defaults, links, touched };
  const extra = Object.keys(parsed).filter(key => !['tables', 'texts', 'fields'].includes(key));
  if (extra.length) problems.push(`上の階に書けるのは tables・texts・fields だけです（知らない欄: ${extra.map(short).join('、')}）`);
  for (const key of ['tables', 'texts', 'fields']) if (parsed[key] !== undefined && !Array.isArray(parsed[key])) problems.push(`${key} は配列にします`);
  const list = key => (Array.isArray(parsed[key]) ? parsed[key] : []);
  if (!list('tables').length && !list('texts').length && !list('fields').length) problems.push('tables・texts・fields のどれにも中身がありません');

  // 文書の指し方: 番号の頭（00・02・20〜24・30。10 はこの依頼のまとまり）、実際の名前、「まとまり」「要求」（この依頼のまとまりと、その要求が 1 つの時）、
  // REQ-NN（要求の文書）。省いた時は、その見出しの節を持つ文書が 1 つに決まる時だけ。
  const names = [...documents.keys()];
  // この入口で書けるまとまりの文書と要求の文書は、この依頼の物だけ（ほかの依頼のフォルダーから、ほかのまとまりの行を足さない）。
  const foreign = path => { const unit = unitOf.get(path); return unit !== undefined && (path.startsWith('要求/') ? !unitRequirements.includes(path) : path !== unitPath) ? { unit } : null; };
  const foreignText = (path, other) => `${path.replace(/\.md$/, '')} は、ほかのまとまりの文書です（この入口で書けるまとまりの文書と要求の文書は、この依頼の物だけ）。次の手: ${other.unit && approvedUnits.has(other.unit) ? `承認済みのまとまりなので、${CHANGE_STEP}` : REDO_STEP}`;
  const resolveDocument = (doc, heading, where) => {
    const path = locateDocument(doc, heading, where);
    if (!path) return null;
    const other = foreign(path);
    if (other) { problems.push(`${where}: ${foreignText(path, other)}`); return null; }
    return path;
  };
  const locateDocument = (doc, heading, where) => {
    const fail = text => { problems.push(`${where}: ${text}`); return null; };
    const requirement = () => (unitRequirements.length === 1 ? unitRequirements[0]
      : fail(unitRequirements.length ? `要求の文書が ${unitRequirements.length} つあります。doc に要求の ID（${unitRequirements.map(path => /REQ-\d+/.exec(path)?.[0]).join('・')}）を書きます` : 'この依頼のまとまりの要求の文書がありません（requirements new で作ります）'));
    if (doc === undefined) {
      const scope = names.filter(name => !name.includes('/') ? (!/^1\d-/.test(name) || name === unitPath) : unitRequirements.includes(name));
      const found = scope.filter(name => findSection(documents.get(name).lines, heading));
      if (found.length === 1) return found[0];
      return fail(found.length ? `「${short(heading)}」の節は ${found.map(name => name.replace(/\.md$/, '')).join('・')} にあります。doc で文書を指します` : `「${short(heading)}」の節を持つ文書がありません`);
    }
    if (typeof doc !== 'string' || !doc.trim()) return fail('doc は文字列にします');
    const wanted = doc.trim().replaceAll('\\', '/').replace(/\.md$/i, '');
    if (wanted === 'まとまり') return unitPath ?? fail('この依頼のまとまりの文書がありません');
    if (wanted === '要求') return requirement();
    const exact = names.find(name => name.replace(/\.md$/i, '') === wanted);
    if (exact) return exact;
    if (/^REQ-\d+$/.test(wanted)) {
      const found = names.filter(name => name.startsWith(`要求/${wanted}-`) || name === `要求/${wanted}.md`);
      return found.length === 1 ? found[0] : fail(`要求の文書 ${wanted} がありません`);
    }
    if (/^\d\d$/.test(wanted)) {
      const found = names.filter(name => !name.includes('/') && name.startsWith(`${wanted}-`));
      if (found.length === 1) return found[0];
      if (found.length > 1) return found.includes(unitPath) ? unitPath : fail(`${wanted} で始まる文書が ${found.length} つあります。名前で指します（${found.map(name => name.replace(/\.md$/, '')).join('・')}）`);
    }
    return fail(`文書「${short(doc)}」がありません（ある文書: ${names.filter(name => !name.includes('/')).map(name => name.replace(/\.md$/, '')).join('・')}。要求の文書は「要求」か REQ-NN）`);
  };
  const stringRows = (entry, width, where) => {
    if (!Array.isArray(entry.rows)) { problems.push(`${where}: rows（行の配列）がありません（使わない表の雛形の行を消す時は "rows": []）`); return null; }
    let fine = true;
    const left = [];
    if (Array.isArray(entry.columns)) for (const column of entry.columns) if (isExampleWord(column)) left.push(`columns「${column.trim()}」`);
    entry.rows.forEach((row, at) => { if (Array.isArray(row)) for (const value of row) if (isExampleWord(value)) left.push(`行 ${at + 1}「${value.trim()}」`); });
    if (left.length) problems.push(`${where}: ${exampleLeftText(left)}`);
    entry.rows.forEach((row, at) => {
      if (!Array.isArray(row) || row.length !== width || row.some(value => typeof value !== 'string')) { fine = false; problems.push(`${where} 行 ${at + 1}: 行は columns と同じ数（${width}）の文字列の配列にします`); }
    });
    rowCount += entry.rows.length;
    return fine ? entry.rows : null;
  };
  const target = (path, heading, where) => {
    const key = `${path}#${heading}`;
    if (seenTargets.has(key)) { problems.push(`${where}: 同じ表・節（${path.replace(/\.md$/, '')} の ${short(heading)}）が 2 回あります。1 つにまとめます`); return false; }
    seenTargets.add(key);
    return true;
  };
  const soleRequirementId = () => (unitRequirements.length === 1 ? /REQ-\d+/.exec(unitRequirements[0])?.[0] ?? null : null);

  const fillTable = (entry, where) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { problems.push(`${where}: { "doc": …, "table": …, "columns": […], "rows": [[…]] } の形にします`); return; }
    const unknownKeys = Object.keys(entry).filter(key => !['doc', 'table', 'columns', 'rows', 'add'].includes(key));
    if (unknownKeys.length) problems.push(`${where}: 知らない欄があります（${unknownKeys.map(short).join('、')}）。書ける欄は doc・table・columns・rows・add です`);
    if (typeof entry.table !== 'string' || !entry.table.trim()) { problems.push(`${where}: table（節の見出し）がありません`); return; }
    if (entry.add !== undefined && typeof entry.add !== 'boolean') problems.push(`${where}: add は true か false にします`);
    let heading = entry.table.trim().replace(/^##\s*/, '');
    const label = `${where}（${short(heading)}）`;
    if (Array.isArray(entry.rows) && !entry.rows.length && FILL_REQUIRED_TABLES.includes(heading)) { problems.push(`${label}: この表の行は 0 件にできません（${FILL_REQUIRED_TABLES.join('・')} が 0 件の要件はありません。rows に行を書きます）`); return; }
    const path = resolveDocument(entry.doc, heading, label);
    if (!path) return;
    const document = documents.get(path);
    const name = path.replace(/\.md$/, '');
    // 表の名前が頭だけ合う時（「用語」→「用語の一覧」）は、その文書で 1 つに決まる時だけ受ける（受けた事は defaults に出す）。
    const headings = tableNames(document.lines);
    if (!headings.includes(heading) && !(heading === MATRIX_TABLE && findSection(document.lines, heading))) {
      // 渡した名前が、ほかの文書の表の名前そのものの時は受けない（文書の指し違いを、別の表に入れない）。
      const elsewhere = [...documents].filter(([other, item]) => other !== path && tableNames(item.lines).includes(heading)).map(([other]) => other.replace(/\.md$/, ''));
      const near = elsewhere.length ? [] : headings.filter(item => item.startsWith(heading));
      if (near.length !== 1) { problems.push(`${label}: ${name} に「${short(heading)}」の表がありません（この文書の表: ${headings.join('・') || '無し'}${elsewhere.length ? `。「${short(heading)}」の表は ${elsewhere.join('・')} にあります` : ''}）`); return; }
      noteDefault(name, `表「${heading}」`, near[0]);
      heading = near[0];
      if (Array.isArray(entry.rows) && !entry.rows.length && FILL_REQUIRED_TABLES.includes(heading)) { problems.push(`${label}: この表の行は 0 件にできません（${FILL_REQUIRED_TABLES.join('・')} が 0 件の要件はありません。rows に行を書きます）`); return; }
    }
    // 使わない表の雛形の行を消す時（rows が空）は、columns を省ける。
    const columns = Array.isArray(entry.columns) ? entry.columns : (entry.columns === undefined && Array.isArray(entry.rows) && !entry.rows.length ? [] : null);
    if (entry.columns !== undefined && (!columns || columns.some(column => typeof column !== 'string' || !column.trim()))) { problems.push(`${label}: columns は列の名前（文字列）の配列にします`); return; }
    if (columns && new Set(columns).size !== columns.length) { problems.push(`${label}: columns に同じ列が 2 回あります`); return; }
    if (!target(path, heading, label)) return;

    // ---- 受入条件（要求の文書の箇条書き） ----
    if (heading === ACCEPTANCE_TABLE) {
      const requirementId = frontMatterValue(document.lines, 'id')?.value;
      const section = findSection(document.lines, heading);
      if (!section || !/^REQ-\d+$/.test(requirementId ?? '')) { problems.push(`${label}: ${name} は要求の文書ではないか、「受入条件」の節がありません`); return; }
      const allowed = [ACCEPTANCE_TABLE, '決まり'];
      const used = columns ?? [ACCEPTANCE_TABLE];
      const unknown = used.filter(column => !allowed.includes(column));
      if (unknown.length || !used.includes(ACCEPTANCE_TABLE)) { problems.push(`${label}: 列は ${allowed.join('・')} です（「受入条件」は必ず書く${unknown.length ? `。知らない列: ${unknown.map(short).join('、')}` : ''}）`); return; }
      const rows = stringRows(entry, used.length, label);
      if (!rows) return;
      const bullets = [];
      for (let index = section.start + 1; index < section.end; index += 1) { const match = /^- (AC-\d+): (.*)$/.exec(document.lines[index]); if (match) bullets.push({ id: match[1], template: match[2].trim().startsWith(TEMPLATE) }); }
      const templates = bullets.filter(bullet => bullet.template);
      if (!templates.length && rows.length && entry.add !== true) { problems.push(`${label}: 雛形の受入条件（「未確定」の行）がありません。今ある受入条件に足す時は "add": true を書きます${ADD_NOTE}`); return; }
      const built = rows.map((row, index) => {
        const text = cell(row[used.indexOf(ACCEPTANCE_TABLE)]);
        const rule = used.includes('決まり') ? cell(row[used.indexOf('決まり')]) : '—';
        if (text === '—') problems.push(`${label} 行 ${index + 1}: 受入条件の文が空です`);
        refer(text, `${label} 行 ${index + 1}`); refer(rule, `${label} 行 ${index + 1}`);
        // 末尾の「（要求: REQ-NN）」は道具が付ける（この文書の要求に決まる）。
        const body = `${text}${text.includes('（要求:') ? '' : `（要求: ${requirementId}）`}${rule !== '—' ? `（決まり: ${rule}）` : ''}`;
        return { id: index < templates.length ? templates[index].id : newMark('AC'), body };
      });
      if (rows.length) noteDefault(name, '受入条件の末尾', `（要求: ${requirementId}）`);
      push(path, (lines, ids) => {
        const now = findSection(lines, heading);
        const made = built.map(item => `- ${substitute(item.id, ids)}: ${substitute(item.body, ids)}`);
        const indexes = [];
        for (let index = now.start + 1; index < now.end; index += 1) if (/^- AC-\d+: 未確定/.test(lines[index])) indexes.push(index);
        if (indexes.length) { for (const index of [...indexes].reverse()) lines.splice(index, 1); lines.splice(indexes[0], 0, ...made); return; }
        let last = now.end; while (last > now.start + 1 && !lines[last - 1].trim()) last -= 1;
        lines.splice(last, 0, ...made);
      });
      return;
    }

    // 「機能とデータの対応」の表を消した組（データを持たなかった製品）に、後からデータを足す時: 節の終わりに表を作る（雛形の見出しと同じ扱い）。
    const matrixGone = heading === MATRIX_TABLE && !findTable(document.lines, heading) && Boolean(findSection(document.lines, heading)) && Array.isArray(entry.rows) && entry.rows.length > 0;
    const table = matrixGone ? { columns: ['機能', TEMPLATE] } : findTable(document.lines, heading);
    if (!table) { problems.push(`${label}: ${name} に「${short(heading)}」の表がありません`); return; }
    if (!columns) { problems.push(`${label}: columns（列の名前の配列）がありません。この表の列は ${table.columns.join('・')} です`); return; }
    const rows = stringRows(entry, columns.length, label);

    // ---- 機能とデータの対応（列がデータで変わる表） ----
    if (heading === MATRIX_TABLE) {
      const templateHeader = table.columns.length === 2 && table.columns[1] === TEMPLATE;
      // データを持たない製品: 雛形の表を、見出しの行と区切りの行ごと消す（rows が空で、columns を書かない時）。
      if (templateHeader && !columns.length && rows && !rows.length) { push(path, lines => { const now = findTable(lines, heading); lines.splice(now.header, now.last - now.header + 1); if (!lines[now.header - 1]?.trim() && !lines[now.header]?.trim()) lines.splice(now.header, 1); }); noteDefault(name, `表「${heading}」`, '雛形の行を消した（"rows": []）'); return; }
      if (columns[0] !== '機能' || columns.length < 2) { problems.push(`${label}: columns は「機能」で始め、2 列目からはデータ（例: "@売上 売上"。DATA の印か ID と名前）にします`); return; }
      if (!rows) return;
      if (!templateHeader && entry.add !== true) { problems.push(`${label}: 雛形の表（見出しが「機能・未確定」）ではありません。今ある表に行を足す時は "add": true を書きます（columns は、使う今のデータの列と、新しいデータの "@印 名前" だけでよい）${ADD_NOTE}`); return; }
      // 雛形の見出しを書き換える前に、2 列目からがデータの列（印か DATA の ID で始まる）かを確かめる（ほかの表の列を、見出しに書き込まない）。
      const dataColumn = column => /^(?:@[\p{L}\p{N}_]+|DATA-\d+)(?:\s|$)/u.test(column.trim());
      // 今ある表に足す時: 今のデータの列は見出しの字・ID・名前のどれかで当て、新しいデータ（印で始まる列）は見出しの右に足す。書かなかった今の列は空欄。
      const existing = table.columns.slice(1).map(header => ({ header, id: /^([A-Z]+-\d+)/.exec(header)?.[1] ?? null, name: header.replace(/^[A-Z]+-\d+\s*/, '').trim() }));
      const added = [];
      const places = columns.slice(1).map(column => {
        const text = cell(column);
        if (templateHeader) return dataColumn(column) ? 0 : -1;
        const at = existing.findIndex(item => item.header === text || item.id === text || (item.name && item.name === text));
        if (at >= 0) return at + 1;
        if (!/^@[\p{L}\p{N}_]+(?:\s|$)/u.test(column.trim())) return -1;
        added.push(column);
        return table.columns.length + added.length - 1;
      });
      const wrong = columns.slice(1).filter((column, at) => places[at] < 0);
      if (wrong.length) { problems.push(`${label}: データの列ではない列があります（${wrong.map(short).join('、')}）。${templateHeader ? '2 列目からは "@印 データの名前"（同じファイルのデータの印）か "DATA-NN 名前" にします' : `今の見出しのデータの列は ${existing.map(item => item.header).join('・') || '無し'} です。新しいデータの列は "@印 データの名前" と書きます`}`); return; }
      if (!templateHeader && new Set(places).size !== places.length) { problems.push(`${label}: columns に、今の見出しの同じ列を指す列が 2 つあります`); return; }
      columns.forEach(column => refer(column, label));
      rows.forEach((row, index) => {
        if (cell(row[0]) === '—') problems.push(`${label} 行 ${index + 1}: 機能の名前が空です（「機能の名前（@印）」の形）`);
        refer(row[0], `${label} 行 ${index + 1}`);
        row.slice(1).forEach(value => { if (!/^[作読直消\s]*$/.test(value)) problems.push(`${label} 行 ${index + 1}: データの欄に書けるのは 作・読・直・消 と空欄だけです（「${short(value)}」）`); });
      });
      const marksOf = value => value.trim().split(/\s+/).filter(Boolean).join(' ');
      if (rows.length) matrixWritten = true;
      push(path, (lines, ids) => {
        const now = findTable(lines, heading);
        if (templateHeader) {
          const header = columns.map(column => substitute(cell(column), ids));
          const made = [rowLine(header), `|${header.map(() => '---').join('|')}|`, ...rows.map(row => rowLine([substitute(cell(row[0]), ids), ...row.slice(1).map(marksOf)]))];
          if (now) { lines.splice(now.header, now.last - now.header + 1, ...made); return; }
          const section = findSection(lines, heading);
          let at = section.end;
          while (at > section.start + 1 && !lines[at - 1].trim()) at -= 1;
          lines.splice(at, 0, '', ...made);
          return;
        }
        // 今ある行の字は変えない（新しい列の分の空欄を、行の終わりに足すだけ）。
        if (added.length) {
          lines[now.header] = `${lines[now.header].trimEnd()}${added.map(column => ` ${substitute(cell(column), ids)} |`).join('')}`;
          lines[now.header + 1] = `${lines[now.header + 1].trimEnd()}${added.map(() => '---|').join('')}`;
          for (let line = now.first; line <= now.last; line += 1) lines[line] = `${lines[line].trimEnd()}${added.map(() => '  |').join('')}`;
        }
        const width = table.columns.length + added.length;
        lines.splice(now.last + 1, 0, ...rows.map(row => { const cells = Array(width).fill(''); cells[0] = substitute(cell(row[0]), ids); places.forEach((at, index) => { cells[at] = marksOf(row[index + 1]); }); return rowLine(cells); }));
      });
      return;
    }

    // ---- 非機能（軽い観点の値だけ） ----
    if (heading === ASPECT_TABLE) {
      const allowed = ['観点', '値', '決めること'];
      const unknown = columns.filter(column => !allowed.includes(column));
      if (unknown.length || !columns.includes('観点') || !columns.includes('値')) { problems.push(`${label}: 非機能の表に書ける列は 観点・値（と 決めること）だけです（番号・答える人・出どころ・状態は展開が置いた行のまま${unknown.length ? `。知らない列: ${unknown.map(short).join('、')}` : ''}）`); return; }
      if (!rows) return;
      const at = column => table.columns.indexOf(column);
      const plans = [];
      rows.forEach((row, index) => {
        const spot = `${label} 行 ${index + 1}`;
        const aspect = row[columns.indexOf('観点')].trim(), value = cell(row[columns.indexOf('値')]);
        const title = columns.includes('決めること') ? cell(row[columns.indexOf('決めること')]) : null;
        if (!NON_FUNCTIONAL_ASPECTS.includes(aspect)) { problems.push(`${spot}: 知らない観点「${short(aspect)}」です（${NON_FUNCTIONAL_ASPECTS.join('・')}）`); return; }
        if (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect)) { problems.push(`${spot}: 「${aspect}」は重い観点です。値を書かず、回答の画面で人に聞きます（行はそのまま）`); return; }
        if (value === '—' || value === TEMPLATE) { problems.push(`${spot}: 値が空です（測れる文か「該当なし（理由）」を書きます）`); return; }
        const found = [];
        for (let line = table.first; line <= table.last; line += 1) { const cells = cellsOf(document.lines[line]); if (cells[at('観点')] === aspect) found.push(cells); }
        const open = found.filter(cells => /^NF-\d+$/.test(cells[at('ID')]) && cells[at('値')] === TEMPLATE);
        if (open.length !== 1) { problems.push(`${spot}: 観点「${aspect}」の、値が「未確定」で番号のある行が ${open.length} 行です（値を書いた行は、この入口では変えません。直す時はその行を編集します）`); return; }
        refer(value, spot);
        plans.push({ aspect, value, title });
      });
      push(path, (lines, ids) => {
        const now = findTable(lines, heading);
        for (const item of plans) {
          for (let line = now.first; line <= now.last; line += 1) {
            const cells = cellsOf(lines[line]);
            if (cells[at('観点')] !== item.aspect || cells[at('値')] !== TEMPLATE || !/^NF-\d+$/.test(cells[at('ID')])) continue;
            cells[at('値')] = substitute(item.value, ids);
            if (item.title && item.title !== '—') cells[at('決めること')] = substitute(item.title, ids);
            lines[line] = rowLine(cells);
            break;
          }
        }
      });
      return;
    }

    // ---- ふつうの表 ----
    const idColumn = table.columns.find(column => ID_COLUMNS.includes(column)) ?? null;
    const idIndex = idColumn ? table.columns.indexOf(idColumn) : -1;
    const kind = KIND_BY_TABLE[heading] ?? null;
    const linkColumn = heading === '機能' && !table.columns.includes('要求') ? '要求' : null;
    const virtual = [...(idColumn ? [MARK_COLUMN] : []), ...(linkColumn ? [linkColumn] : [])];
    const unknown = columns.filter(column => !table.columns.includes(column) && !virtual.includes(column));
    if (unknown.length) { problems.push(`${label}: 知らない列「${unknown.map(short).join('」「')}」があります。この表の列は ${table.columns.join('・')}${virtual.length ? `（ほかに ${virtual.join('・')} を書ける）` : ''} です`); return; }
    if (idColumn && columns.includes(MARK_COLUMN) && columns.includes(idColumn)) { problems.push(`${label}: 印と ${idColumn} は同じ列です。どちらか 1 つにします`); return; }
    if (!rows) return;
    const existing = [];
    for (let line = table.first; line <= table.last; line += 1) existing.push(cellsOf(document.lines[line]));
    const templates = existing.filter(cells => isTemplateRow(cells, idIndex));
    if (!templates.length && rows.length && entry.add !== true) { problems.push(`${label}: 雛形の行がありません（AI か人が書いた行がある表です。その行は変えません）。表の終わりに足す時は "add": true を書きます${ADD_NOTE}`); return; }
    if (!templates.length && !rows.length) return;
    if (!rows.length) noteDefault(name, `表「${heading}」`, '雛形の行を消した（"rows": []）');
    const stateWords = heading === '未決の一覧' ? [ISSUE_STATE] : FILL_STATES;
    const built = rows.map((row, index) => {
      const spot = `${label} 行 ${index + 1}`;
      const given = column => (columns.includes(column) ? row[columns.indexOf(column)] : undefined);
      const values = {};
      for (const column of table.columns) {
        let value = given(column);
        if (column === idColumn) {
          value ??= given(MARK_COLUMN);
          const text = String(value ?? '').trim();
          if (!text) {
            if (!kind) problems.push(`${spot}: この表の番号の種類を道具が決められません。${idColumn} に番号（requirements id で採る）を書きます`);
            values[column] = kind ? newMark(kind) : '';
          } else if (MARK_NAME.test(text)) {
            if (!kind) problems.push(`${spot}: この表の番号の種類を道具が決められないので、印は使えません。${idColumn} に番号を書きます`);
            else define(MARK_NAME.exec(text)[1], kind, spot);
            values[column] = text;
          } else if (REAL_ID.test(text)) values[column] = text;
          else problems.push(`${spot}: ${idColumn} は仮の印（@名前。名前は字と数字だけ）か、既にある番号にします（「${short(text)}」）`);
          continue;
        }
        if (value === undefined || !String(value).trim()) {
          // 書かなかった列に道具が入れる決まった値（雛形と点検の決まりどおり）。決められない列は誤りにする（推測で足さない）。
          let fallback = null;
          if (column === '出どころ') fallback = AI_SOURCE;
          else if (column === '状態') fallback = stateWords[0];
          else if (['未決', '条件', '候補', '影響', '仮の答え（おすすめ）と理由'].includes(column)) fallback = '—';
          else if (column === '人の答え') fallback = NOT_ASKED;
          else if (column === '決める時' || column === 'いつまでに') fallback = '作る前';
          else if (column === '答える人') fallback = answerers.length === 1 ? answerers[0] : null;
          else if (column === '決める人') fallback = values['答える人'] ?? null;
          else if (column === '要求' && heading === '業務の決まり') fallback = soleRequirementId();
          if (fallback === null) { problems.push(`${spot}: 列「${column}」がありません（道具が決められない列です。columns に足して値を書きます）`); continue; }
          noteDefault(`${name} ${heading}`, column, fallback);
          values[column] = fallback;
          continue;
        }
        values[column] = cell(value);
        refer(values[column], spot);
        if (column === '状態' && !stateWords.includes(values[column])) problems.push(`${spot}: 状態「${short(values[column])}」は書けません（この入口で書ける状態は ${stateWords.join('・')}。合意・決定は、人の印と答えで決まります）`);
        if (column === '人の答え' && values[column] !== NOT_ASKED) problems.push(`${spot}: 人の答えは「${NOT_ASKED}」だけです（人の答えは、回答の画面からの取り込みで入ります）`);
      }
      if (linkColumn) {
        // 機能と要求のつながりは、要求の文書の「機能」の欄に書く（機能の行には要求を書かない）。
        const wanted = given(linkColumn)?.trim();
        const requirementPath = wanted ? (/^REQ-\d+$/.test(wanted) ? names.find(file => file.startsWith(`要求/${wanted}-`) || file === `要求/${wanted}.md`) : null) : (unitRequirements.length === 1 ? unitRequirements[0] : null);
        if (requirementPath && !unitRequirements.includes(requirementPath)) { problems.push(`${spot}: ${foreignText(requirementPath, foreign(requirementPath) ?? {})}`); return table.columns.map(() => ''); }
        if (wanted && !requirementPath) problems.push(`${spot}: 要求「${short(wanted)}」の文書がありません（要求の ID を REQ-NN で書きます）`);
        if (requirementPath && values[idColumn]) {
          links.set(requirementPath, [...(links.get(requirementPath) ?? []), values[idColumn]]);
          if (!wanted) noteDefault(`${name} ${heading}`, '要求（要求の文書の 機能 の欄に書く）', /REQ-\d+/.exec(requirementPath)[0]);
        }
      }
      // 出どころに人の言葉がある形（点検と同じ見方）で入れた行は、出力に並べる（AI が見直せる）。入れた後の値で見るので、ここでは出どころを持つ行を全部控える。
      if (table.columns.includes('出どころ')) fromRequest.push({ document: name, table: heading, id: values[idColumn] ?? '', text: values[table.columns[0]] ?? '', source: values['出どころ'] ?? '' });
      return table.columns.map(column => values[column] ?? '');
    });
    push(path, (lines, ids) => {
      const now = findTable(lines, heading);
      const made = built.map(cells => rowLine(cells.map(value => substitute(value, ids))));
      const indexes = [];
      for (let line = now.first; line <= now.last; line += 1) if (isTemplateRow(cellsOf(lines[line]), idIndex)) indexes.push(line);
      if (indexes.length) { for (const index of [...indexes].reverse()) lines.splice(index, 1); lines.splice(indexes[0], 0, ...made); return; }
      lines.splice(now.last + 1, 0, ...made);
    });
  };
  list('tables').forEach((entry, at) => fillTable(entry, `tables[${at + 1}]`));
  // 入力に無い表は触らない（雛形の行が残っていれば、点検が template-row-left で言う。黙って消すと、書き忘れが通る）。

  // ---- 節の文（表でない節。「未確定」のままの節だけ） ----
  list('texts').forEach((entry, at) => {
    const where = `texts[${at + 1}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.section !== 'string' || typeof entry.text !== 'string' || Object.keys(entry).some(key => !['doc', 'section', 'text'].includes(key))) { problems.push(`${where}: { "doc": …, "section": "節の見出し", "text": "文" } の形にします`); return; }
    const heading = entry.section.trim().replace(/^##\s*/, '');
    const path = resolveDocument(entry.doc, heading, where);
    if (!path || !target(path, heading, where)) return;
    const lines = documents.get(path).lines;
    const section = findSection(lines, heading);
    if (!section) { problems.push(`${where}: ${path.replace(/\.md$/, '')} に「${short(heading)}」の節がありません`); return; }
    const text = entry.text.replace(/\r\n?/g, '\n').trim();
    if (isExampleWord(text)) problems.push(`${where}: ${exampleLeftText([`「${text}」`])}`);
    if (!text || text.split('\n').some(line => /^\s*(#|\||---|```)/.test(line))) { problems.push(`${where}: 文が空か、行の頭が # ・ | ・ --- ・ \`\`\` の行があります（節の文は地の文だけにします）`); return; }
    const body = lines.slice(section.start + 1, section.end).filter(line => line.trim());
    if (body.length !== 1 || body[0].trim() !== TEMPLATE) { problems.push(`${where}: 「${short(heading)}」の節は「未確定」のままではありません（書いてある文は、この入口では変えません）`); return; }
    refer(text, where);
    push(path, (now, ids) => {
      const found = findSection(now, heading);
      const index = now.findIndex((line, position) => position > found.start && position < found.end && line.trim() === TEMPLATE);
      now.splice(index, 1, ...substitute(text, ids).split('\n'));
    });
  });

  // ---- 要求の文書の欄（front matter の 目標・優先度・機能。「未確定」のままの欄だけ） ----
  const fieldPlans = new Map();
  list('fields').forEach((entry, at) => {
    const where = `fields[${at + 1}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { problems.push(`${where}: { "doc": "要求", "目標": "@印", "優先度": "高" } の形にします`); return; }
    const keys = Object.keys(entry).filter(key => key !== 'doc');
    const unknown = keys.filter(key => !FIELD_NAMES.includes(key) || typeof entry[key] !== 'string' || !entry[key].trim());
    if (unknown.length || !keys.length) { problems.push(`${where}: 書ける欄は ${FIELD_NAMES.join('・')}（値は文字列）です${unknown.length ? `（合わない欄: ${unknown.map(short).join('、')}）` : ''}`); return; }
    const path = resolveDocument(entry.doc ?? '要求', '説明', where);
    if (!path) return;
    if (!path.startsWith('要求/')) { problems.push(`${where}: 欄を書けるのは要求の文書だけです`); return; }
    if (!target(path, '欄', where)) return;
    const leftFields = keys.filter(key => isExampleWord(entry[key])).map(key => `${key}「${entry[key].trim()}」`);
    if (leftFields.length) problems.push(`${where}: ${exampleLeftText(leftFields)}`);
    for (const key of keys) {
      const value = cell(entry[key]);
      refer(value, where);
      if (key === '機能') { links.set(path, [...(links.get(path) ?? []), ...value.split(/[,、]\s*/).map(part => part.trim()).filter(Boolean)]); continue; }
      const current = frontMatterValue(documents.get(path).lines, key);
      if (!current || current.value !== TEMPLATE) { problems.push(`${where}: ${path.replace(/\.md$/, '')} の欄「${key}」は「未確定」のままではありません（書いてある値は、この入口では変えません）`); continue; }
      fieldPlans.set(`${path}#${key}`, { path, key, value });
    }
  });
  for (const { path, key, value } of fieldPlans.values()) {
    push(path, (lines, ids) => { const found = frontMatterValue(lines, key); lines[found.index] = `${key}: ${substitute(value, ids)}`; });
  }
  for (const [path, functions] of links) {
    const current = frontMatterValue(documents.get(path).lines, '機能');
    if (!current) { problems.push(`${path.replace(/\.md$/, '')}: front matter に「機能」の欄がありません`); continue; }
    push(path, (lines, ids) => {
      const found = frontMatterValue(lines, '機能');
      const before = found.value === TEMPLATE || found.value === '—' ? [] : found.value.split(/,\s*/).map(part => part.trim()).filter(Boolean);
      lines[found.index] = `機能: ${[...new Set([...before, ...functions.map(value => substitute(value, ids))])].join(', ')}`;
    });
  }
  if (rowCount > FILL_ROWS_MAX) problems.push(`行が ${rowCount} 行あります（上限 ${FILL_ROWS_MAX} 行。まとまりを分けて渡します）`);
  // 印の定義は、表のほかの誤りで計画に入らなかった行の物も数える（1 つの誤りで、その印を指す行が全部「知らない印」にならない）。
  const declared = new Set();
  for (const entry of list('tables')) {
    if (!Array.isArray(entry?.columns) || !Array.isArray(entry?.rows)) continue;
    const at = entry.columns.findIndex(column => column === MARK_COLUMN || ID_COLUMNS.includes(column));
    if (at >= 0) for (const row of entry.rows) { const match = MARK_NAME.exec(String(row?.[at] ?? '').trim()); if (match) declared.add(match[1]); }
  }
  const unknownMarks = new Set();
  for (const { name, where } of references) {
    if (name === INTAKE_MARK || marks.has(name) || declared.has(name) || unknownMarks.has(name)) continue;
    unknownMarks.add(name);
    problems.push(`${where}: 知らない印 @${name} があります（印は、同じファイルの ID の列か 印 の列に書いた名前だけ。字の @ は @@ と書きます）`);
  }
  return { problems, operations, marks, defaults, links, touched, fromRequest, matrixWritten };
}

const errorKey = entry => `${entry.code}|${entry.document ?? ''}|${entry.id ?? ''}|${entry.detail ?? ''}`;
const brief = entry => ({ code: entry.code, document: entry.document ?? null, line: entry.line ?? null, id: entry.id ?? null, detail: String(entry.detail ?? '').slice(0, 200) });

/**
 * 依頼の記録のフォルダーの JSON から、要件の正本の組の雛形の行を埋める。
 * @param {string} root
 * @param {{ file: string, tier?: 2|3, write?: (path: string, text: string) => Promise<void> }} options  write は書き込みの口（試験が途中の失敗を作る時だけ渡す）
 * @returns {Promise<object>}  status は filled（書いた）か already（同じ入力を前に入れた。何も変えない）
 */
export async function fillRequirements(root, { file, tier, write = atomicWrite, writeViews = writeRequirementViews } = {}) {
  if (typeof file !== 'string' || !file) throw new Error(`requirements fill には --file <依頼の記録のフォルダーの JSON> を 1 つ指定してください（${FILL_USAGE}）。`);
  const relative = repoRelative(root, pathInside(root, file, 'fill file'));
  const intakeId = /^docs\/product\/intake\/([^/]+)\/[^/]+$/.exec(relative)?.[1];
  if (!intakeId) throw refuse(`ファイルは依頼の記録のフォルダーの直下の .json に書きます（指定: ${short(relative)}）`, `${FILL_USAGE} の形で指定する。`);
  const dir = pathInside(root, REQUIREMENTS_DIRECTORY);
  const manifest = await readManifest(root, intakeId);
  // 使えない組: 次の手を 1 つ示して断る。
  if (manifest.tier !== 2 && manifest.tier !== 3) throw refuse('この依頼は段 2・3（形 3 の要件の正本の組）ではありません', '要件の文書は、今までどおり 1 つずつ編集する。');
  if (manifest.briefStage && !briefExpanded(manifest)) throw refuse('この依頼は、骨子の合意と展開（intake expand）の前です（要件の正本の組はまだ書きません）', briefNextStep(manifest, undefined, await readBriefAgreement(root, manifest)));
  if (!await exists(dir) || !await exists(pathInside(root, ID_RECORD_PATH))) throw refuse(`要件の正本の組（${REQUIREMENTS_DIRECTORY}）がありません`, `intake expand --id ${intakeId} で要件の正本の組を作る。`);
  if (manifest.approval || manifest.status === 'accepted') throw refuse('この依頼のまとまりは承認済みです（承認した行は、この入口では変えません）', `${CHANGE_STEP}。`);
  const usedTier = tier ?? manifest.tier;
  if (usedTier !== 2 && usedTier !== 3) throw new Error('requirements fill の --tier は 2 か 3 です。');
  const recordPath = `docs/product/intake/${intakeId}/${FILL_RECORD_NAME}`;
  const read = await readIntakeJsonFile(root, file, { intakeId, label: '埋める行のファイル', pathLabel: 'fill file', refuse: reason => refuse(reason, `${FILL_USAGE} の形で、依頼の記録のフォルダーに置いたファイルを指定する。`),
    direct: true, noLinks: true, reserved: { [recordPath]: `${FILL_RECORD_NAME} は道具が書く記録です（埋める行のファイルは別の名前にします）` }, maxBytes: FILL_FILE_MAX_BYTES,
    sizeHint: '。まとまりを分けて渡します', jsonHint: `。${ANSWER_JSON_HINT}` });
  const inputSha = sha256(JSON.stringify(read.parsed));

  return withWaitingLock(pathInside(root, LOCK_PATH), async () => {
    // 同じ入力の 2 回目は「済み」（文書も番号も変えない）。
    const recordFile = pathInside(root, recordPath);
    let record = { schemaVersion: 1, fills: [] };
    if (await exists(recordFile)) {
      try { record = JSON.parse(await readFile(recordFile, 'utf8')); } catch { record = null; }
      if (!record || typeof record !== 'object' || record.schemaVersion !== 1 || !Array.isArray(record.fills) || record.fills.some(entry => !entry || typeof entry.sha256 !== 'string')) {
        throw refuse(`入れた入力の記録（${recordPath}）を読めないか、形が違います（同じ入力を前に入れたかを確かめられません）`, `${recordPath} を git で戻してから（commit に無い時は消してから）、同じコマンドをもう一度実行する。`);
      }
    }
    // 点検の結果の出し方（入れた後と、「済み」の時で同じ）。
    const summary = (final, held = []) => {
      const codes = [...new Set(final.errors.map(entry => entry.code))];
      const aiFill = final.errors.filter(entry => AI_FILL_CODES.includes(entry.code));
      const steps = final.errors.length ? [...requirementsNextSteps(codes, usedTier, { errors: final.errors }), ...answerHoldNotice(held, usedTier),
        ...(codes.includes('template-row-left') ? ['雛形の行が残る表（書き忘れた表）は、その表だけを書いた入力を、もう 1 回 requirements fill で渡せる（"add" は付けない）。使わない表は "rows": [] と書く。'] : []),
        '残りは、その行だけを編集して直す（同じ行を requirements fill でもう一度渡さない）。直したら requirements views --write と requirements check。'] : [];
      return { aiFill, steps, check: { errors: final.errors.length, aiFill: aiFill.length, codes, remaining: final.errors.slice(0, 30).map(brief), ...(final.errors.length > 30 ? { more: `ほか ${final.errors.length - 30} 件は 表示/点検の結果.md` } : {}) } };
    };
    const done = record.fills.find(entry => entry.sha256 === inputSha);
    if (done) {
      // 前に入れた入力でも、今の文書の点検に抜けがあれば、残りと次の手を一緒に返す（入れ直さない）。
      const now = summary(await checkRequirementSet(dir, { tier: usedTier }));
      return { status: 'already', intake: intakeId, filledAt: done.at, note: '同じ入力を前に入れています。文書も番号の記録も変えていません（行を入れ直していません）。', check: now.check,
        file: await removeAnswerFile(read), ...(now.steps.length ? { next: now.steps.join('\n') } : {}) };
    }

    const sources = await readRequirementSources(dir);
    const documents = new Map(sources.map(source => [source.path, { text: source.text, newline: source.text.includes('\r\n') ? '\r\n' : '\n', lines: source.text.split(/\r?\n/) }]));
    const names = [...documents.keys()];
    const artifact = String(manifest.artifacts?.requirementPath ?? '').replace(`${REQUIREMENTS_DIRECTORY}/`, '');
    const unitPath = documents.has(artifact) && frontMatterValue(documents.get(artifact).lines, 'part')?.value === 'まとまり' ? artifact : null;
    const unitTitle = unitPath ? frontMatterValue(documents.get(unitPath).lines, 'title')?.value : null;
    const unitRequirements = names.filter(name => name.startsWith('要求/') && unitTitle && frontMatterValue(documents.get(name).lines, 'まとまり')?.value === unitTitle);
    const productPath = names.find(name => !name.includes('/') && frontMatterValue(documents.get(name).lines, 'part')?.value === '製品');
    const answererTable = productPath ? findTable(documents.get(productPath).lines, '答える人') : null;
    const answerers = answererTable ? documents.get(productPath).lines.slice(answererTable.first, answererTable.last + 1).map(line => cellsOf(line)[0]).filter(name => name && name !== TEMPLATE) : [];

    // まとまりの文書・要求の文書が、どのまとまりの物か（文書 → まとまりの文書）と、承認済みのまとまり。
    const unitByTitle = new Map(names.filter(name => !name.includes('/') && frontMatterValue(documents.get(name).lines, 'part')?.value === 'まとまり').map(name => [frontMatterValue(documents.get(name).lines, 'title')?.value, name]));
    const unitOf = new Map([...unitByTitle.values()].map(name => [name, name]));
    for (const name of names.filter(file => file.startsWith('要求/'))) unitOf.set(name, unitByTitle.get(frontMatterValue(documents.get(name).lines, 'まとまり')?.value) ?? null);
    const approvedUnits = new Set();
    for (const entry of await readdir(pathInside(root, 'docs/product/intake'), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      try {
        const other = JSON.parse(await readFile(pathInside(root, `docs/product/intake/${entry.name}/intake.json`), 'utf8'));
        if (other.approval || other.status === 'accepted') approvedUnits.add(String(other.artifacts?.requirementPath ?? '').replace(`${REQUIREMENTS_DIRECTORY}/`, ''));
      } catch { /* 読めない依頼の記録は、承認済みと数えない（書けるかどうかは、下の承認の範囲の点検が止める） */ }
    }
    const planned = plan(read.parsed, { documents, unitPath, unitRequirements, answerers, unitOf, approvedUnits });
    if (planned.problems.length) throw refuseAll(planned.problems, read.relativePath);

    // 番号を採る（まず数えるだけ。書くのは、メモリの点検の後）。
    const needs = {};
    for (const kind of planned.marks.values()) needs[kind] = (needs[kind] ?? 0) + 1;
    const assign = allocated => {
      const ids = new Map([[INTAKE_MARK, `依頼 ${intakeId}`]]), cursor = {};
      for (const [name, kind] of planned.marks) { cursor[kind] = (cursor[kind] ?? 0) + 1; ids.set(name, allocated[kind][cursor[kind] - 1]); }
      return ids;
    };
    const peeked = await allocateIds(root, needs, { peek: true });
    const ids = assign(peeked);

    // 新しい文をメモリで作る。
    const working = new Map([...documents].map(([path, document]) => [path, [...document.lines]]));
    for (const operation of planned.operations) operation(working.get(operation.path), ids);
    const changed = [];
    for (const [path, document] of documents) {
      const text = working.get(path).join(document.newline);
      if (text !== document.text) changed.push({ path, before: document.text, after: text });
    }
    const importRecord = await readAnswerImportRecordText(dir);
    const check = files => { const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)); return checkRequirements({ files: sorted, model: parseRequirementSet(sorted), tier: usedTier, answerImportRecord: importRecord }); };
    const beforeKeys = new Set(check(sources).errors.map(errorKey));
    const after = check(sources.map(source => ({ path: source.path, text: changed.find(item => item.path === source.path)?.after ?? source.text })));
    const blocking = after.errors.filter(entry => FILL_BLOCKING_CODES.includes(entry.code) && !beforeKeys.has(errorKey(entry)));
    if (blocking.length) {
      const back = new Map([...ids].map(([name, id]) => [id, `@${name}`]));
      const named = text => String(text ?? '').replace(/\b[A-Z]+-\d+\b/g, id => (back.has(id) && !back.get(id).startsWith('@__') ? `${id}（${back.get(id)}）` : id));
      throw refuseAll(blocking.map(entry => `点検（${entry.code}）: ${entry.document ?? ''}${entry.id ? ` ${named(entry.id)}` : ''} ${named(String(entry.detail ?? '').slice(0, 200))}（番号は、入れた時に付く見込みの物）`), read.relativePath);
    }

    // 承認済みの範囲: 今は承認のまま（current）のまとまりが、この入力を入れると要確認になる時は、書かずに断る。
    if (changed.length && await exists(pathInside(root, 'work/approvals'))) {
      const afterModel = parseRequirementSet([...sources.map(source => ({ path: source.path, text: changed.find(item => item.path === source.path)?.after ?? source.text }))].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
      for (const entry of await readdir(pathInside(root, 'work/approvals'), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const status = await approvalScopeStatus(root, entry.name);
        if (status.state !== 'current') continue;
        const receipt = JSON.parse(await readFile(pathInside(root, status.confirmation ?? `work/approvals/${entry.name}/product-intent.json`), 'utf8'));
        const next = requirementScopesStatus(afterModel, receipt.requirementScopes);
        if (next.state === 'current') continue;
        const units = next.units.filter(unit => unit.state !== 'current');
        const idsOf = [...new Set(units.flatMap(unit => [...(unit.changed ?? []), ...(unit.added ?? []), ...(unit.removed ?? [])]))];
        throw refuse(`この入力を入れると、承認済みのまとまり（${units.map(unit => String(unit.unit).split('/').pop().replace(/\.md$/, '')).join('・') || entry.name}）の承認が要確認になります（承認した範囲に掛かる ID: ${idsOf.slice(0, 20).join('、') || '—'}。番号は、入れた時に付く見込みの物）`, `承認した範囲に掛かる行を入力から外して、同じコマンドをもう一度実行する（その行を入れる時は、${CHANGE_STEP}）。${planned.matrixWritten ? '「機能とデータの対応」は、新しいデータの列を足すだけ（前からの行は空欄のまま）なら承認はそのままで入る。承認済みの機能を書いた行を足す時だけ、承認した範囲に掛かる。' : ''}${units.some(unit => unit.product?.changed.length || unit.product?.removed.length) ? `${PRODUCT_ROWS_LABEL}は、新しい行を足すだけなら承認はそのままで入る。承認した行を書き換える・消す入力と、承認した行と同じ名前の行（範囲・利用者）を足す入力は、承認した範囲に掛かる。` : ''}`);
      }
    }

    // 書く。途中で失敗したら、元の文と番号の記録に戻す。
    const idRecordFile = pathInside(root, ID_RECORD_PATH);
    const idRecordBefore = await readFile(idRecordFile, 'utf8');
    const written = [];
    let views, final, viewsStarted = false;
    try {
      const allocated = await allocateIds(root, needs);
      if (JSON.stringify(allocated) !== JSON.stringify(peeked)) throw new Error('番号の記録が、検査の後に変わりました。');
      for (const item of changed) { await write(join(dir, item.path), item.after); written.push(item); }
      viewsStarted = true;
      views = await writeViews(dir, { tier: usedTier });
      final = await checkRequirementSet(dir, { tier: usedTier });
      record.fills = [...record.fills, { sha256: inputSha, at: new Date().toISOString(), documents: changed.map(item => item.path) }];
      await write(recordFile, `${JSON.stringify(record, null, 2)}\n`);
    } catch (error) {
      const failed = [];
      for (const item of written) await atomicWrite(join(dir, item.path), item.before).catch(() => failed.push(item.path));
      await atomicWrite(idRecordFile, idRecordBefore).catch(() => failed.push(ID_RECORD_PATH));
      // 表示は正本から作る物なので、戻した正本から作り直す（作り直せなくても、requirements views --write で作れる）。
      let viewsLeft = false;
      if (viewsStarted) await writeViews(dir, { tier: usedTier }).catch(() => { viewsLeft = true; });
      throw new FillRefused(`requirements fill の書き込みの途中で失敗しました（${cleanInline(String(error?.message ?? error)).slice(0, 200)}）。${failed.length ? `元に戻せなかった物: ${failed.join('、')}（git で戻してください）。` : '文書と番号の記録は元に戻しました。'}${viewsLeft ? '表示（表示/）は作りかけで残っています。' : ''}\n次の手: ${viewsLeft ? `原因を直して requirements views --tier ${usedTier} --write で表示を作り直してから、` : '原因を直して、'}同じコマンドをもう一度実行する（ファイルは消していません）。`);
    }

    // 出力: 入れた番号・道具が入れた決まった値・点検の結果・次の手（回答の画面を渡す文は requirements views --write と同じ）。
    const absolute = path => resolve(dir, '表示', path);
    const screen = screenFlowMissing(views.guide) ? {} : answerScreenMessages({ ...views.guide, tier: usedTier }, absolute);
    const figure = figureGuideMessages(views.guide, absolute, { screenTold: Boolean(screen.tell) });
    const joined = (key, separator) => [screen[key], figure[key]].filter(Boolean).join(separator);
    const { aiFill, steps, check: checked } = summary(final, views.held);
    // 人の言葉が入っていると点検が見る出どころ（括弧の外に 依頼 か問いの ID）の行。印でも字でも、入れた後の値で同じ関数に聞く。
    const humanSourced = (planned.fromRequest ?? []).filter(row => !isAiAdded(substitute(row.source, ids)));
    return {
      status: 'filled', intake: intakeId, tier: usedTier,
      documents: changed.map(item => item.path),
      ids: Object.fromEntries([...ids].filter(([name]) => name !== INTAKE_MARK && !name.startsWith('__')).map(([name, id]) => [`@${name}`, id])),
      defaults: [...planned.defaults].map(([text, count]) => `${text}（${count} 行）`),
      ...(humanSourced.length ? { fromRequest: { note: '出どころを人の言葉（依頼・問いの ID）で入れた行。依頼か骨子に人の言葉が無い行は、出どころを「AI の提案」、状態を「提案」に直す（人の印を待つ）。', rows: humanSourced.map(row => ({ document: row.document, table: row.table, id: substitute(row.id, ids), text: substitute(row.text, ids) })) } } : {}),
      views: { written: views.written.length, removed: views.removed.length },
      check: checked,
      file: await removeAnswerFile(read),
      ...(joined('tell', '\n') && !aiFill.length ? { tell: joined('tell', '\n') } : {}),
      next: steps.length ? steps.join('\n') : (joined('next', ' ') || '要件の正本の点検に失敗はありません。'),
    };
  }, { label: '依頼の作成' });
}
