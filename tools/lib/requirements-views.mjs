// 形 3 の要件の正本の組から、人と AI が読む表示（表示/ の下の md・HTML・SVG・JSON）を作り、正本と表示の一致を点検する。
// renderRequirementViews は純粋な関数（ファイルを読まない・書かない。日時・乱数・localeCompare・toLocaleString を使わない）。
// 同じ正本からは、入力の並びによらず、バイト単位で同じ表示を返す。改行は LF、ファイルの末尾に改行を 1 つ。
// md の表示は正本のセルを切り詰めない（表のセルの | と改行だけを逃がす）。
// HTML は外の資源を読まない（CSP の meta を入れ、絵は SVG をそのまま埋める）。埋める絵には assertSafeSvg を当て、
// 外への参照か script を含む絵が 1 枚でもあれば例外にして、表示を作らない。
//
// 作る物（キーは 表示/ からの相対パス）:
//   回答用紙-<呼び名>.md        答える人ごと（00-製品 の答える人の表）。回答の画面の入力と控え
//   回答-<呼び名>.html          回答の画面（答える人ごと。雛形は requirements-answer-page.html）
//   承認の1枚-<まとまり>.md・.html  まとまりごと（HTML は script を持たない静的な頁）
//   要求一覧.md・追跡表.md・前提の台帳.md・点検の結果.md
//   取り出し-<まとまり>.md      まとまりの文書の全文と、共有の正本のうち関係をたどった行
//   図/<name>.svg               renderRequirementFigures の全部
//   作った記録.json             答える人ごとの版・候補の付け直し・伏せた行（日時は入れない）
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECK_ERROR_CODES, CHECK_NOTICE_CODES, acceptancePending, approvalUnreadable, checkRequirements } from './requirements-checks.mjs';
import { assertSafeSvg, escapeXml, renderRequirementFigures, safeFileBase } from './requirements-figures.mjs';
import { atomicWrite } from './shared.mjs';
import { VIEW_DIRECTORY_NAME, compareCodePoints, compareIds, parseRelationCell, parseRequirementSet, parseRespondent, readRequirementSources } from './requirements-model.mjs';
import { isAiAdded, isOpenIssue, issueUnits, issueWeight, rowWeight, unitsOf } from './requirements-weight.mjs';

// 回答の画面 1 枚の上限と目安の式。目安の分 = 字数 ÷ 字/分 ＋ （問い ＋ 絵の問）× 問い 1 件の分 ＋ 絵の枚数 × 絵 1 枚の分。
// 絵の問は、絵が 1 枚以上ある時の「絵のとおりに仕事が進むか」の 1 問。字数は回答用紙の md の文字（符号位置）の数。
export const ANSWER_SHEET_LIMITS = Object.freeze({ questions: 10, minutes: 30, charsPerMinute: 400, minutesPerQuestion: 1.5, minutesPerFigure: 1 });
// 取り出しで、まとまりの ID から関係をたどる深さ（例: 要求 → それを指す機能 → その機能を指す画面 で 2）。
export const SCOPE_DEPTH = 2;
// たどった先として入れるが、そこからは広げない種類（多くの行に結ぶので、広げると関係の無い行まで入る）。
const SCOPE_LEAF_KINDS = Object.freeze(['ISS', 'G', 'Q', 'DATA']);
// 正本と表示が違う時の失敗の code と、回答の画面の量の知らせの code（点検の 9 行目と、知らせの 3 つ目）。
export const VIEW_ERROR_CODE = 'views-differ';
export const VIEW_NOTICE_CODE = 'answer-sheet-size';
// 正本の組の点検（checkRequirementSet）が返す code の全部。
export const SET_CHECK_ERROR_CODES = Object.freeze([...CHECK_ERROR_CODES, VIEW_ERROR_CODE]);
export const SET_CHECK_NOTICE_CODES = Object.freeze([...CHECK_NOTICE_CODES, VIEW_NOTICE_CODE]);
export const VIEW_RECORD_NAME = '作った記録.json';
const RECORD_SCHEMA_VERSION = 1;
// 候補の記号は正本では A〜Z（26 個まで）なので、付け直しの記号も 26 個を置く（落とさない）。
const KANA = Object.freeze([
  'ア', 'イ', 'ウ', 'エ', 'オ', 'カ', 'キ', 'ク', 'ケ', 'コ', 'サ', 'シ', 'ス', 'セ', 'ソ',
  'タ', 'チ', 'ツ', 'テ', 'ト', 'ナ', 'ニ', 'ヌ', 'ネ', 'ノ', 'ハ',
]);
const HIDDEN_TEXT = '答えの後に書きます';
const CONFIRMED = '合意';
const CLOSED_ROW = /^(?:不採用|取り下げ)/;
const EMPTY = /^(?:|—|-|–|―|未確定|なし|無し)$/;
const SHARED_EXCLUDED_PARTS = Object.freeze(['回答の記録', '変更']);
const AFTER_APPROVAL_HEADING = /^##\s+承認(?:した|の)後の変更/;
const ANSWER_PAGE_TEMPLATE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'requirements-answer-page.html'), 'utf8').replaceAll('\r\n', '\n');
const ANSWER_PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'";
const STATIC_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

const kindOf = id => id.slice(0, id.indexOf('-'));
const textOf = value => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
const blank = value => { const text = textOf(value); return text === null || EMPTY.test(text); };
const uniqueSorted = (values, compare = compareCodePoints) => [...new Set(values)].sort(compare);
const characters = text => [...text].length;
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const round1 = value => Math.round(value * 10) / 10;
const finish = text => `${String(text).replaceAll('\r\n', '\n').replace(/\n+$/, '')}\n`;
const join_ = (values, separator = '、') => (values.length ? values.join(separator) : '—');

// ---- md と HTML の部品 ----

// 表のセル: | と改行だけを逃がす（切り詰めない）。
const cell = value => { const text = textOf(value); return text === null ? '—' : text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r?\n/g, ' '); };
const mdTable = (header, rows) => [`| ${header.map(cell).join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map(row => `| ${row.map(cell).join(' | ')} |`)].join('\n');

// 承認の 1 枚は、同じ組み立て（blocks）から md と HTML を作る。
// block: { h: 1|2|3, text } / { p: text } / { copied: 正本から写した md の文 } / { ul: text[] } / { table: { header, rows } } / { figure: RequirementFigure, n }
function blocksToMarkdown(blocks) {
  const parts = [];
  for (const block of blocks) {
    if (block.h) parts.push(`${'#'.repeat(block.h)} ${block.text}`);
    else if (block.p !== undefined) parts.push(block.p);
    else if (block.copied !== undefined) parts.push(block.copied);
    else if (block.ul) parts.push(block.ul.length ? block.ul.map(item => `- ${item}`).join('\n') : '- 無し');
    else if (block.table) parts.push(block.table.rows.length ? mdTable(block.table.header, block.table.rows) : '- 無し');
    else if (block.figure) parts.push(`![絵 ${block.n}. ${block.figure.title}](図/${block.figure.name})`);
  }
  return finish(parts.join('\n\n'));
}
const html = value => escapeXml(value);
const inlineSvg = (figure, label) => {
  assertSafeSvg(figure.svg, label);
  return figure.svg.replace(/^<\?xml[^>]*\?>\s*/, '');
};
function blocksToHtml(title, blocks) {
  const body = [];
  for (const block of blocks) {
    if (block.h) body.push(`<h${block.h}>${html(block.text)}</h${block.h}>`);
    else if (block.p !== undefined) body.push(`<p>${html(block.p)}</p>`);
    else if (block.copied !== undefined) body.push(`<div class="copied">${html(block.copied)}</div>`);
    else if (block.ul) body.push(block.ul.length ? `<ul>${block.ul.map(item => `<li>${html(item)}</li>`).join('')}</ul>` : '<p>無し</p>');
    else if (block.table) {
      body.push(block.table.rows.length
        ? `<table><thead><tr>${block.table.header.map(name => `<th>${html(name)}</th>`).join('')}</tr></thead><tbody>${block.table.rows.map(row => `<tr>${row.map(value => `<td>${html(textOf(value) ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody></table>`
        : '<p>無し</p>');
    } else if (block.figure) {
      body.push(`<figure><figcaption>${html(`絵 ${block.n}. ${block.figure.title}`)}</figcaption>${inlineSvg(block.figure, `絵 ${block.figure.name}`)}</figure>`);
    }
  }
  return finish([
    '<!DOCTYPE html>', '<html lang="ja">', '<head>', '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_PAGE_CSP}">`, `<title>${html(title)}</title>`,
    '<style>body{margin:0 auto;max-width:1100px;padding:16px 20px;font-family:"Yu Gothic UI","Meiryo","Hiragino Sans",system-ui,sans-serif;color:#1f2933;line-height:1.7}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #d9e2ec;padding:4px 8px;text-align:left;vertical-align:top}.copied{white-space:pre-wrap}figure{margin:12px 0}figure svg{max-width:100%;height:auto;display:block}</style>',
    '</head>', '<body>', '<main>', ...body, '</main>', '</body>', '</html>',
  ].join('\n'));
}

// JSON を <script type="application/json"> に入れる。< > & と行区切りの文字を逃がし、</script> で頁が壊れないようにする。
const SCRIPT_UNSAFE = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
const scriptJson = value => JSON.stringify(value).replace(SCRIPT_UNSAFE, character => `\\u${character.codePointAt(0).toString(16).padStart(4, '0')}`);

// ---- 正本の読み方の小道具 ----

const isUnconfirmed = definition => definition.status !== CONFIRMED && !CLOSED_ROW.test(definition.status ?? '');
const linkedIssueIds = (model, id) => {
  const ids = new Set();
  for (const reference of model.definitions[id]?.references ?? []) if (kindOf(reference.id) === 'ISS') ids.add(reference.id);
  for (const entry of model.incoming[id] ?? []) if (kindOf(entry.id) === 'ISS') ids.add(entry.id);
  const example = model.examples.find(row => row.id === id);
  if (example) for (const issueId of example.issues) ids.add(issueId);
  return [...ids].sort(compareIds);
};
const issueOf = (model, id) => model.issues.find(issue => issue.id === id) ?? null;
const openHeavyIssues = (model, id) => linkedIssueIds(model, id).map(issueId => issueOf(model, issueId)).filter(issue => issue && isOpenIssue(issue) && issueWeight(model, issue.id).heavy);

// AI が足した、まだ人の印の無い行（要求・業務の決まり・非機能）。
function aiRows(model) {
  return Object.values(model.definitions)
    .filter(definition => ['REQ', 'BR', 'NF'].includes(definition.kind) && isAiAdded(definition.source) && isUnconfirmed(definition))
    .sort((a, b) => compareIds(a.id, b.id));
}

// 候補の付け直し: ID と記号から決まる順（おすすめと関係の無い順）に並べ替え、ア・イ・ウ… を付ける。
function hashOf(text) {
  let hash = 2166136261;
  for (const character of text) { hash ^= character.codePointAt(0); hash = Math.imul(hash, 16777619) >>> 0; }
  return hash;
}
function relabelChoices(id, choices) {
  if (choices.length > KANA.length) throw new RangeError(`${id} の候補が ${choices.length} 個あり、付け直しの記号（${KANA.length} 個）より多いため、表示を作りません。`);
  const order = choices.map(choice => ({ ...choice, key: hashOf(`${id}${choice.label}`) }))
    .sort((a, b) => a.key - b.key || compareCodePoints(a.label, b.label));
  const shown = order.map((choice, index) => ({ label: KANA[index], text: choice.text, source: choice.label }));
  return { shown, map: Object.fromEntries(shown.map(choice => [choice.label, choice.source])) };
}

// 承認の列の言い方。
// 承認の列が読めない物（空・括弧の無い 止める・止めない（…） など）は「止めない」と書かず、読めないと書く。
const unreadableApprovalText = issue => `承認の列が読めません（${issue.approval.text === '' ? '空' : `「${issue.approval.text}」`}）。「止める（まとまり名）」「止める（全部）」「止めない」のどれかに直すまで、承認できません`;
function approvalText(issue) {
  if (approvalUnreadable(issue)) return unreadableApprovalText(issue);
  if (issue.approval.stops !== true) return '止めない（答えを待たずに作り始めます）';
  if (issue.approval.scope === 'all') return '答えるまで、どのまとまりも作り始めません';
  return `答えるまで、${issue.approval.units.join('・')}を作り始めません`;
}

// ---- 取り出し ----

/**
 * 変更の時に AI が読む範囲を出す。ids から関係（relations と incoming）を両向きに depth 段までたどる。
 * 未決・目標・問い・データはたどった先に入れるが、そこからは広げない。ids の属するまとまり（と共有の正本）の外のまとまりの定義は入れない。
 * rows は、たどった ID の定義の行と、共有の正本の ID の無い表の行のうち、たどった ID（未決・目標・問いを除く）を書いた行。
 * @param {import('./requirements-model.mjs').RequirementModel} model
 * @param {string[]} ids
 * @param {{ depth?: number }} [options]
 * @returns {{ ids: string[], units: string[], rows: { document: string, line: number, section: { h2: string|null, h3: string|null }, header: string[], cells: string[], id: string|null }[] }}
 */
export function extractRequirementScope(model, ids, { depth = SCOPE_DEPTH } = {}) {
  if (!model || !model.definitions) throw new TypeError('extractRequirementScope には parseRequirementSet のモデルを渡します。');
  if (!Number.isInteger(depth) || depth < 0) throw new RangeError(`たどる深さは 0 以上の整数（受け取った値: ${String(depth)}）。`);
  const starts = [...new Set(ids)].filter(id => Object.hasOwn(model.definitions, id));
  const allowedUnits = new Set(starts.map(id => model.definitions[id].unit).filter(Boolean));
  const allowed = id => { const definition = model.definitions[id]; return Boolean(definition) && (definition.unit === null || allowedUnits.has(definition.unit)); };
  const found = new Set(starts);
  let frontier = starts.filter(id => !SCOPE_LEAF_KINDS.includes(kindOf(id)));
  for (let step = 0; step < depth && frontier.length; step += 1) {
    const next = [];
    for (const id of frontier) {
      const neighbours = [
        ...model.relations.filter(relation => relation.from === id).map(relation => relation.to),
        ...(model.incoming[id] ?? []).map(entry => entry.id),
      ];
      for (const neighbour of neighbours) {
        if (found.has(neighbour) || !allowed(neighbour)) continue;
        found.add(neighbour);
        if (!SCOPE_LEAF_KINDS.includes(kindOf(neighbour))) next.push(neighbour);
      }
    }
    frontier = next;
  }
  const sorted = [...found].sort(compareIds);
  const mentionable = new Set(sorted.filter(id => !['ISS', 'G', 'Q'].includes(kindOf(id))));
  const rows = [];
  for (const table of model.tables) {
    const idIndex = table.header.findIndex(name => name === 'ID' || name.endsWith('ID'));
    for (const row of table.rows) {
      const id = idIndex >= 0 && /^[A-Z]+-\d+$/.test(row.cells[idIndex]) ? row.cells[idIndex] : null;
      const include = id !== null
        ? found.has(id) && model.definitions[id]?.document === table.document && model.definitions[id]?.line === row.line
        : row.cells.some(value => parseRelationCell(value).some(reference => mentionable.has(reference.id)));
      if (include) rows.push({ document: table.document, line: row.line, section: table.section, header: table.header, cells: row.cells, id });
    }
  }
  rows.sort((a, b) => compareCodePoints(a.document, b.document) || a.line - b.line);
  return { ids: sorted, units: [...allowedUnits].sort(compareCodePoints), rows };
}

// ---- 回答用紙 ----

function questionUnits(model, answerer) {
  const items = [];
  for (const issue of model.issues) {
    if (!isOpenIssue(issue) || issue.answerer.name !== answerer.name) continue;
    items.push({ kind: 'ISS', id: issue.id, issue, heavy: issueWeight(model, issue.id).heavy, stops: issue.approval.stops === true, when: issue.when });
  }
  for (const example of model.examples) {
    if (example.answer.answered || example.answerer.name !== answerer.name) continue;
    const linked = example.issues.map(id => issueOf(model, id)).filter(issue => issue && isOpenIssue(issue));
    const when = linked.some(issue => issue.when === '作る前') || !linked.length ? '作る前' : linked[0].when;
    items.push({ kind: 'EX', id: example.id, example, heavy: rowWeight(model, example.id).heavy, stops: linked.some(issue => issue.approval.stops === true), when });
  }
  // 並び: 作り始めるのを止める物 → 重い物 → ID の順。
  items.sort((a, b) => Number(b.stops) - Number(a.stops) || Number(b.heavy) - Number(a.heavy) || compareIds(a.id, b.id));
  return items;
}

const glossaryRows = model => model.tables
  .filter(table => table.header[0] === '用語' && table.header.includes('意味'))
  .flatMap(table => table.rows.map(row => ({ term: textOf(row.cells[0]), meaning: textOf(row.cells[table.header.indexOf('意味')]), cells: row.cells, document: table.document, line: row.line })))
  .filter(row => row.term !== null);

function buildAnswerSheet(model, answerer, figures, state) {
  const mine = questionUnits(model, answerer);
  const now = mine.filter(item => item.when === '作る前');
  const later = mine.filter(item => item.when !== '作る前');
  const unitSet = new Set(answerer.units);
  const myFigures = figures.filter(figure => figure.units.some(unit => unitSet.has(unit)));
  const heavyMine = new Set(model.issues.filter(issue => isOpenIssue(issue) && issue.answerer.name === answerer.name && issueWeight(model, issue.id).heavy).map(issue => issue.id));
  const waitsHeavy = id => linkedIssueIds(model, id).some(issueId => heavyMine.has(issueId));
  // AI が足したこと: このまとまりの行と、答える人がこの人の非機能。
  const rows = aiRows(model).filter(definition => {
    if (definition.kind === 'NF' && Object.hasOwn(definition.columns, '答える人')) return parseRespondent(definition.columns['答える人']).name === answerer.name;
    return unitsOf(model, definition.id).some(unit => unitSet.has(unit));
  });
  const relabels = {}, hidden = [];
  const render = count => {
    const asked = now.slice(0, count);
    const deferred = [...now.slice(count), ...later];
    const lines = [];
    const data = { qs: [], ai: [], notes: [], gloss: [] };
    lines.push(`# 回答用紙 — ${answerer.name}`, '');
    const head = [
      `読む人: ${answerer.name}（${answerer.who ?? '—'}）`,
      `主に読むまとまり: ${answerer.units.length ? answerer.units.join('、') : `—${answerer.note ? `（${answerer.note}）` : ''}`}`,
      '答え方: 候補から選ぶ、直して書く、違う所を番号で指す、のどれでも構いません。「分からない」「ほかの人に聞く（誰に）」も答えです。',
      '何も書かない所は「確かめていない」と数えます。「そのとおり」とは扱いません。',
    ];
    lines.push(...head.map(item => `- ${item}`), '');
    // 絵
    const figureQuestions = myFigures.length ? 1 : 0;
    if (myFigures.length) {
      lines.push(`## 絵で確かめること（絵 ${myFigures.length} 枚）`, '', '正本から道具が描いた絵です。画面は低い精度の見本で、表の行は架空の例です。', '',
        '**絵の問.** 絵のとおりに仕事が進みますか。違う所、足りない画面・状態・操作、例の数字のおかしな所があれば、絵の番号と一緒に書いてください。何も書かないと「確かめていない」と数えます。', '', '- 答え:', '');
      const marks = new Map();
      myFigures.forEach((figure, index) => {
        lines.push(`### 絵 ${index + 1}. ${figure.title}`, '', `![絵 ${index + 1}. ${figure.title}](図/${figure.name})`, '');
        figure.issues.forEach((issueId, position) => { const key = `絵 ${index + 1} の ？${position + 1}`; marks.set(key, issueId); });
      });
      if (marks.size) {
        lines.push('### 絵の中の ？ の意味（まだ決まっていない所）', '');
        for (const [key, issueId] of marks) {
          const text = issueOf(model, issueId)?.title ?? issueId;
          lines.push(`- ${key}: ${text}〔${issueId}〕`);
          data.notes.push({ mark: key, text, id: issueId });
        }
        lines.push('');
      }
    }
    // 問い
    lines.push(`## 答えてほしいこと（${asked.length} 件。答えるまで作り始めない物から順に）`, '',
      '◆ の問いは重い問い（戻せない・影響が広い・業務の決まり・権限と個人情報・範囲・作り始めるのを止める）なので、おすすめを置いていません。候補から選ぶか、書いて答えてください。AI の見立ては、答えた後に開けます。', '');
    asked.forEach((item, index) => {
      const n = index + 1;
      const question = { n, id: item.id, kind: item.kind, heavy: item.heavy, text: '', cands: [], rec: null, ai: null, also: '', trouble: '', approval: '' };
      if (item.kind === 'ISS') {
        const issue = item.issue;
        question.text = issue.title;
        question.trouble = issue.trouble ?? '';
        question.approval = approvalText(issue);
        lines.push(`**問 ${n}.** ${item.heavy ? '◆ ' : ''}${issue.title}〔${issue.id}〕`, '');
        if (item.heavy) {
          if (issue.candidates.kind === 'choices') {
            const { shown, map } = relabelChoices(issue.id, issue.candidates.choices);
            relabels[issue.id] = map;
            question.cands = shown.map(choice => ({ label: choice.label, text: choice.text }));
            lines.push(`- 候補: ${shown.map(choice => `${choice.label}: ${choice.text}`).join(' ')}（どれでもない時は書いてください）`);
          } else {
            lines.push(`- 候補: 書いて答えてください${issue.candidates.example ? `（例: ${issue.candidates.example}）` : ''}`);
          }
          const recommendation = textOf(issue.recommendation);
          question.ai = recommendation && !/^おすすめは置かない/.test(recommendation) ? { label: null, text: recommendation } : null;
        } else {
          if (issue.candidates.kind === 'choices') {
            question.cands = issue.candidates.choices.map(choice => ({ label: choice.label, text: choice.text }));
            lines.push(`- 候補: ${issue.candidates.choices.map(choice => `${choice.label}: ${choice.text}`).join(' ')}`);
          }
          const recommendation = textOf(issue.recommendation);
          question.rec = recommendation && !/^おすすめは置かない/.test(recommendation) ? recommendation : null;
          lines.push(`- おすすめ: ${question.rec ?? '無し。答えを書いてください'}`);
        }
        lines.push(`- 決めないと困ること: ${issue.trouble ?? '—'}`, `- 承認: ${question.approval}`, '- 答え:', '');
      } else {
        const example = item.example;
        const linked = example.issues.map(id => issueOf(model, id)).filter(issue => issue && isOpenIssue(issue));
        question.text = example.scene;
        question.trouble = linked.map(issue => issue.trouble).find(text => !blank(text)) ?? '';
        question.approval = linked.length ? [...new Set(linked.map(approvalText))].join('。') : '止めない（答えを待たずに作り始めます）';
        question.also = linked.filter(issue => issue.answerer.name === answerer.name).map(issue => `${issue.title}〔${issue.id}〕`).join('。');
        lines.push(`**問 ${n}.** ${item.heavy ? '◆ ' : ''}${example.scene}〔${example.id}〕`, '');
        if (example.candidates.kind === 'choices') {
          if (item.heavy) {
            const { shown, map } = relabelChoices(example.id, example.candidates.choices);
            relabels[example.id] = map;
            question.cands = shown.map(choice => ({ label: choice.label, text: choice.text }));
            lines.push(`- 候補: ${shown.map(choice => `${choice.label}: ${choice.text}`).join(' ')}（どれでもない時は書いてください）`);
            if (example.recommendation) {
              const label = shown.find(choice => choice.source === example.recommendation.label)?.label ?? null;
              question.ai = { label, text: example.recommendation.note ?? linked.map(issue => issue.recommendation).find(text => !blank(text)) ?? '' };
            }
          } else {
            question.cands = example.candidates.choices.map(choice => ({ label: choice.label, text: choice.text }));
            lines.push(`- 候補: ${example.candidates.choices.map(choice => `${choice.label}: ${choice.text}`).join(' ')}`);
            if (example.recommendation) {
              question.rec = `${example.recommendation.label}${example.recommendation.note ? `。${example.recommendation.note}` : ''}`;
              lines.push(`- おすすめ: ${question.rec}`);
            }
          }
        } else {
          lines.push(`- 候補: ${example.candidates.text || '書いて答えてください'}`);
        }
        if (question.also) lines.push(`- あわせて答えてください: ${question.also}`);
        lines.push(`- 決めないと困ること: ${question.trouble || '—'}`, `- 承認: ${question.approval}`, '- 答え:', '');
      }
      data.qs.push(question);
    });
    if (!asked.length) lines.push('- 無し', '');
    // AI が足したこと
    lines.push('## AI が足したこと（1 行ずつ印を付けてください）', '',
      '答えた人の言葉に無く、AI が足したことです。○ そのとおり / × 違う / ？ 分からない を［ ］に書いてください。', '',
      '- ◆ の行は重い前提です。印が付くまで、その行に関わるまとまりを作り始めません。',
      '- ◆ の無い行は、印が無ければ「確かめていない」と数えます。',
      `- 「${HIDDEN_TEXT}」の行は、この人が答える ◆ の問いの答えで中身が決まる行です。AI の案を先に見せないように、答えが出てから中身を書きます。`, '');
    const groups = [['REQ', '要求'], ['BR', '業務の決まり'], ['NF', '使い方・速さ・守りなど（非機能）']];
    let anyAi = false;
    for (const [kind, label] of groups) {
      const list = rows.filter(definition => definition.kind === kind);
      if (!list.length) continue;
      anyAi = true;
      lines.push(`**${label}**`, '');
      for (const definition of list) {
        const heavy = rowWeight(model, definition.id).heavy;
        if (waitsHeavy(definition.id)) {
          if (!hidden.includes(definition.id)) hidden.push(definition.id);
          lines.push(`- ${heavy ? '◆' : ''}（${HIDDEN_TEXT}）${label} 1 件〔${definition.id}〕`);
          data.ai.push({ group: label, id: definition.id, markable: false, heavy, hidden: true, text: `${label} 1 件（${HIDDEN_TEXT}）` });
          continue;
        }
        const value = kind === 'NF' && !blank(definition.columns['値']) ? `: ${definition.columns['値']}` : '';
        const text = `${definition.name}${value} — 出どころ: ${definition.source}`;
        lines.push(`- ［ ］${heavy ? '◆ ' : ''}${text}〔${definition.id}〕`);
        data.ai.push({ group: label, id: definition.id, markable: true, heavy, hidden: false, text });
      }
      lines.push('');
    }
    if (!anyAi) lines.push('- 無し', '');
    // 次に聞くこと
    lines.push(`## 次に聞くこと（${deferred.length} 件。今は答えなくてよい）`, '');
    const nextLines = deferred.map(item => `- ${item.heavy ? '◆ ' : ''}${item.kind === 'ISS' ? item.issue.title : item.example.scene}（決める時: ${item.when ?? '—'}）〔${item.id}〕`);
    lines.push(...(nextLines.length ? nextLines : ['- 無し']), '');
    // 言葉
    const bodyText = lines.join('\n');
    const words = glossaryRows(model).filter(row => bodyText.includes(row.term));
    lines.push('## 言葉', '');
    for (const word of words) {
      const issues = word.cells.flatMap(value => parseRelationCell(value, ['ISS']).map(reference => reference.id));
      const hide = issues.some(issueId => heavyMine.has(issueId));
      const meaning = hide ? `（${HIDDEN_TEXT}）` : word.meaning ?? '—';
      lines.push(`- ${word.term}: ${meaning}`);
      data.gloss.push({ term: word.term, text: meaning });
    }
    if (!words.length) lines.push('- 無し');
    const text = finish(lines.join('\n'));
    const chars = characters(text);
    const minutes = chars / ANSWER_SHEET_LIMITS.charsPerMinute + (asked.length + figureQuestions) * ANSWER_SHEET_LIMITS.minutesPerQuestion + myFigures.length * ANSWER_SHEET_LIMITS.minutesPerFigure;
    return { text, chars, minutes, asked, deferred, data, head, nextText: nextLines.join('\n') };
  };
  // 問いは 10 件まで。目安が 30 分を超える間は、後ろの問いを次の回へ回す（1 件は残す）。
  let count = Math.min(ANSWER_SHEET_LIMITS.questions, now.length);
  let sheet;
  for (;;) {
    for (const key of Object.keys(relabels)) delete relabels[key];
    hidden.length = 0;
    sheet = render(count);
    if (sheet.minutes <= ANSWER_SHEET_LIMITS.minutes || count <= 1) break;
    count -= 1;
  }
  state.relabels = { ...relabels };
  state.hidden = [...hidden].sort(compareIds);
  return { ...sheet, figures: myFigures };
}

function answerPage(answerer, sheet, version, model) {
  const figures = sheet.figures.map((figure, index) => ({ n: index + 1, name: figure.name, title: `絵 ${index + 1}. ${figure.title}`, ui: figure.kind === 'screen' ? figure.screens[0] ?? null : null, svg: inlineSvg(figure, `絵 ${figure.name}`) }));
  const screens = Object.fromEntries(figures.filter(figure => figure.ui).map(figure => [figure.ui, figure.n]));
  const firstUi = value => (/[A-Z]+-\d+/.exec(String(value)) ?? [null])[0];
  const edges = model.screenTransitions
    .map(row => ({ from: row.initial ? 'start' : firstUi(row.from) ?? 'start', to: firstUi(row.to) ?? 'start', op: row.action }))
    .filter(edge => (edge.from === 'start' || screens[edge.from]) && (edge.to === 'start' || screens[edge.to]));
  const data = {
    person: answerer.name, version, sheet: `回答用紙-${safeFileBase(answerer.name)}.md`, title: `回答 — ${answerer.name}`, head: sheet.head,
    figs: figures.map(({ svg, ...rest }) => rest), notes: sheet.data.notes, screens, edges, reqs: [], qs: sheet.data.qs, ai: sheet.data.ai,
    aiNotes: ['◆ の行は重い前提です。印が付くまで、その行に関わるまとまりを作り始めません。', '◆ の無い行は、印が無ければ「確かめていない」と数えます。'],
    next: sheet.nextText || '無し', nextTitle: `次に聞くこと（${sheet.deferred.length} 件。今は答えなくてよい）`, proto: '', protoTitle: '', gloss: sheet.data.gloss,
  };
  const templates = figures.map(figure => `<template id="fig-${figure.n}">${figure.svg}</template>`).join('\n');
  // 雛形の差し込みは 1 回で置き換える（差し込んだ中身に @@DATA@@ などがあっても、もう一度置き換えない）。
  const slots = { TITLE: () => html(data.title), FIGS: () => templates, DATA: () => scriptJson(data) };
  const page = ANSWER_PAGE_TEMPLATE.replace(/@@(TITLE|FIGS|DATA)@@/g, (match, name) => slots[name]());
  if (!page.includes(`content="${ANSWER_PAGE_CSP}"`)) throw new Error('回答の画面の雛形に CSP の meta が無い。');
  return finish(page);
}

// ---- 承認の 1 枚 ----

function afterApprovalSection(files, model) {
  const product = model.documents.find(document => document.part === '製品');
  const source = product && files.find(file => file.path === product.path);
  if (!source) return null;
  const lines = source.text.replaceAll('\r\n', '\n').split('\n');
  const start = lines.findIndex(line => AFTER_APPROVAL_HEADING.test(line));
  if (start < 0) return null;
  let end = lines.findIndex((line, index) => index > start && /^#{1,2}\s/.test(line));
  if (end < 0) end = lines.length;
  return { heading: lines[start].replace(/^##\s+/, ''), body: lines.slice(start + 1, end).join('\n').trim(), document: product.path };
}

function approvalBlocks(model, unit, figures, files) {
  const unitFigures = figures.filter(figure => figure.units.includes(unit.name));
  const stopping = model.issues.filter(issue => isOpenIssue(issue) && issue.approval.stops === true && (issue.approval.scope === 'all' || issue.approval.units.includes(unit.name)));
  // 承認の列が読めない未決（このまとまりに及ぶ物と、どのまとまりにも及ばない物）。止めない とは数えず、承認を止める。
  const unreadable = model.issues.filter(issue => {
    if (!isOpenIssue(issue) || !approvalUnreadable(issue)) return false;
    const units = issueUnits(model, issue.id);
    return !units.length || units.includes(unit.name);
  });
  const ai = aiRows(model).filter(definition => unitsOf(model, definition.id).includes(unit.name));
  const aiExamples = model.examples.filter(example => !example.answer.answered && isAiAdded(example.columns['出どころ']) && unitsOf(model, example.id).includes(unit.name));
  const unconfirmed = [...ai.map(definition => ({ id: definition.id, kind: definition.kind, text: definition.name, source: definition.source })),
    ...aiExamples.map(example => ({ id: example.id, kind: 'EX', text: example.scene, source: example.columns['出どころ'] }))];
  const heavy = unconfirmed.filter(row => rowWeight(model, row.id).heavy);
  const light = unconfirmed.filter(row => !rowWeight(model, row.id).heavy);
  const openIssues = model.issues.filter(issue => isOpenIssue(issue) && (stopping.includes(issue) || issueUnits(model, issue.id).includes(unit.name)));
  const openExamples = model.examples.filter(example => !example.answer.answered && unitsOf(model, example.id).includes(unit.name));
  const requirements = unit.requirements.map(id => model.definitions[id]).filter(definition => definition && !CLOSED_ROW.test(definition.status ?? ''));
  const rules = unit.definitions.filter(id => kindOf(id) === 'BR').map(id => model.definitions[id]).filter(Boolean);
  // 受入条件がまだ無い要求・業務の決まり（点検が「まだ書けない」として失敗にしなかった物）。
  const pendingRows = [...requirements.filter(definition => !(model.incoming[definition.id] ?? []).some(entry => kindOf(entry.id) === 'AC' && entry.column === '要求')),
    ...rules.filter(definition => !CLOSED_ROW.test(definition.status ?? '') && !(model.incoming[definition.id] ?? []).some(entry => kindOf(entry.id) === 'AC' && entry.column === '決まり'))]
    .map(definition => ({ id: definition.id, pending: acceptancePending(model, definition.id) })).filter(row => row.pending);
  const pendingNotStopping = pendingRows.filter(row => !row.pending.stopping.length);
  const canApprove = stopping.length === 0 && unreadable.length === 0 && heavy.length === 0;
  const hiddenRow = id => openHeavyIssues(model, id).length > 0;
  const after = afterApprovalSection(files, model);
  const blocks = [
    { h: 1, text: `承認の 1 枚 — ${unit.name}` },
    { p: `承認する人が、回答の画面の答えが揃った後に読む 1 枚です。詳しくは正本の ${unit.path ?? '—'} にあります。` },
    { h: 2, text: '承認できるか' },
    { p: canApprove ? '承認できます。' : 'まだ承認できません。' },
    { ul: [
      `答えの無い「作り始めるのを止める」未決: ${stopping.length} 件${stopping.length ? `（${stopping.map(issue => issue.id).join('、')}）` : ''}`,
      `承認の列が読めない未決: ${unreadable.length} 件${unreadable.length ? `（${unreadable.map(issue => `${issue.id}「${issue.approval.text || '空'}」`).join('、')}。「止める（まとまり名）」「止める（全部）」「止めない」のどれかに直すまで、承認できません）` : ''}`,
      `印の無い重い前提（◆）: ${heavy.length} 件`,
      `確かめていない軽い行: ${light.length} 件（承認を止めませんが、AI の案のまま進みます）`,
      `受入条件がまだ無い要求・業務の決まり: ${pendingRows.length} 件${pendingRows.length ? `（${pendingRows.map(row => row.id).join('、')}）` : ''}${pendingNotStopping.length ? `。うち ${pendingNotStopping.length} 件（${pendingNotStopping.map(row => row.id).join('、')}）は承認を止めない未決を待つので、受入条件が無いまま承認になります` : ''}`,
    ] },
    { h: 2, text: `この承認で決まること（要求 ${requirements.length} 件・業務の決まり ${rules.length} 件）` },
    { table: { header: ['要求', 'ID', '状態', '受入条件'], rows: requirements.map(definition => [definition.name, definition.id, definition.status ?? '—', join_((model.incoming[definition.id] ?? []).filter(entry => kindOf(entry.id) === 'AC').map(entry => entry.id))]) } },
    { table: { header: ['業務の決まり', 'ID', '状態'], rows: rules.map(definition => [hiddenRow(definition.id) ? `（${HIDDEN_TEXT}）` : definition.name, definition.id, definition.status ?? '—']) } },
  ];
  if (unitFigures.length) {
    blocks.push({ h: 2, text: `絵（${unitFigures.length} 枚）` });
    unitFigures.forEach((figure, index) => blocks.push({ figure, n: index + 1 }));
  }
  blocks.push({ h: 2, text: `AI が足したことのうち、確かめていないこと（${unconfirmed.length} 件。確かめた物は出しません）` },
    { p: '承認すると、これも「決まったこと」になります。◆ は重い前提です。' },
    { table: { header: ['行', 'ID', '重さ', '出どころ'], rows: unconfirmed.map(row => [hiddenRow(row.id) ? `（${HIDDEN_TEXT}）` : row.text, row.id, rowWeight(model, row.id).heavy ? '◆ 重い' : '軽い', row.source ?? '—']) } },
    { h: 2, text: `まだ答えの無い問い（${openIssues.length + openExamples.length} 件）` },
    { ul: [`未決: ${openIssues.length} 件（うち承認を止める物 ${stopping.length} 件）`, `確かめる例: ${openExamples.length} 件`] },
    { h: 2, text: '承認の後に変える時' });
  if (after) blocks.push({ p: `${after.document} の「${after.heading}」から写しました。` }, { copied: after.body });
  else blocks.push({ p: '製品の文書に「承認した後の変更の扱い」の節がありません。' });
  return blocks;
}

// ---- 一覧の表示 ----

function requirementList(model) {
  const lines = ['# 要求一覧', ''];
  const groups = new Map();
  for (const definition of Object.values(model.definitions)) {
    if (definition.kind !== 'REQ') continue;
    const key = definition.unit ?? definition.document;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(definition);
  }
  const order = new Map(model.units.map((unit, index) => [unit.name, index]));
  const keys = [...groups.keys()].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity) || compareCodePoints(a, b));
  const header = ['要求', 'ID', '種類', '優先度', '段階', '状態', '出どころ', '目標', '未決', '機能', '受入条件'];
  const counts = new Map();
  for (const key of keys) {
    lines.push(`## ${key}`, '');
    const rows = groups.get(key).sort((a, b) => compareIds(a.id, b.id)).map(definition => {
      counts.set(definition.status ?? '—', (counts.get(definition.status ?? '—') ?? 0) + 1);
      const refs = kind => join_(definition.references.filter(reference => kindOf(reference.id) === kind).map(reference => reference.id));
      const incoming = (kind, column) => join_((model.incoming[definition.id] ?? []).filter(entry => kindOf(entry.id) === kind && (column === undefined || entry.column === column)).map(entry => entry.id));
      return [definition.name, definition.id, definition.columns['種類'], definition.columns['優先度'], definition.columns['段階'], definition.status, definition.source, refs('G'), refs('ISS'), incoming('FN'), incoming('AC')];
    });
    lines.push(mdTable(header, rows), '');
  }
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
  lines.push('## 数', '', `要求 ${total} 件（${[...counts].sort((a, b) => compareCodePoints(a[0], b[0])).map(([status, count]) => `${status} ${count}`).join('、') || '—'}）。`);
  return finish(lines.join('\n'));
}

function traceTable(model, testRefs) {
  const incoming = (id, kinds, column) => (model.incoming[id] ?? []).filter(entry => kinds.includes(kindOf(entry.id)) && (column === undefined || entry.column === column)).map(entry => entry.id);
  const unique = values => uniqueSorted(values, compareIds);
  const testsOf = acceptance => unique(acceptance).flatMap(id => (testRefs && Array.isArray(testRefs[id]) ? testRefs[id].map(String) : []));
  const lines = ['# 追跡表', '', '要求 → 機能 → 画面（帳票・処理・連携を含む）→ 受入条件 → テスト の順にたどります。テストの列は、受入条件を指すテストの名前です。', ''];
  lines.push('## 要求から先へ', '');
  const header = ['要求', 'ID', '状態', '機能', '画面・帳票・処理・連携', '受入条件', 'テスト'];
  const rows = Object.values(model.definitions).filter(definition => definition.kind === 'REQ').sort((a, b) => compareIds(a.id, b.id)).map(definition => {
    const functions = unique(incoming(definition.id, ['FN']));
    const screens = unique(functions.flatMap(id => incoming(id, ['UI', 'RP', 'BT', 'IF'])));
    const acceptance = unique(incoming(definition.id, ['AC'], '要求'));
    const tests = testsOf(acceptance);
    return [definition.name, definition.id, definition.status, join_(functions), join_(screens), join_(acceptance), tests.length ? tests.join('、') : '—'];
  });
  lines.push(mdTable(header, rows), '');
  lines.push('## 業務の決まりから受入条件へ', '');
  const ruleRows = Object.values(model.definitions).filter(definition => definition.kind === 'BR').sort((a, b) => compareIds(a.id, b.id)).map(definition => {
    const acceptance = unique(incoming(definition.id, ['AC'], '決まり'));
    const tests = testsOf(acceptance);
    return [definition.name, definition.id, join_(definition.references.filter(reference => kindOf(reference.id) === 'REQ').map(reference => reference.id)), join_(acceptance), tests.length ? tests.join('、') : '—'];
  });
  lines.push(mdTable(['業務の決まり', 'ID', '要求', '受入条件', 'テスト'], ruleRows), '');
  lines.push('## 機能から', '');
  const functionRows = Object.values(model.definitions).filter(definition => definition.kind === 'FN').sort((a, b) => compareIds(a.id, b.id)).map(definition => [
    definition.name, definition.id, join_(definition.references.filter(reference => kindOf(reference.id) === 'REQ').map(reference => reference.id)), join_(unique(incoming(definition.id, ['UI', 'RP', 'BT', 'IF']))),
  ]);
  lines.push(mdTable(['機能', 'ID', '要求', '画面・帳票・処理・連携'], functionRows));
  return finish(lines.join('\n'));
}

function sourceCategory(source) {
  const text = textOf(source) ?? '';
  const outside = text.replace(/[（(][^（）()]*[）)]/g, ' ');
  if (isAiAdded(text)) return /仮定/.test(outside) ? '仮定' : 'AI の提案';
  return '人の言葉に AI が足した部分がある';
}
function assumptionLedger(model) {
  const lines = ['# 前提の台帳', '', 'AI が足したこと（出どころが AI の提案か仮定の行と、人の言葉に AI が足した部分がある行）です。印は、要求・業務の決まり・非機能は状態が合意か、例は人の答えがあるかです。', ''];
  const entries = [];
  for (const definition of Object.values(model.definitions)) {
    const source = definition.source ?? (definition.kind === 'EX' ? model.examples.find(row => row.id === definition.id)?.columns['出どころ'] : null);
    if (!textOf(source) || !/AI|仮定/.test(source)) continue;
    const example = definition.kind === 'EX' ? model.examples.find(row => row.id === definition.id) : null;
    const mark = example ? (example.answer.answered ? `確かめた（${example.answer.text}）` : '印なし') : definition.status === CONFIRMED ? '確かめた（合意）' : CLOSED_ROW.test(definition.status ?? '') ? `外した（${definition.status}）` : `印なし（${definition.status ?? '—'}）`;
    const weight = rowWeight(model, definition.id);
    entries.push({ category: sourceCategory(source), row: [example ? example.scene : definition.name, definition.id, weight.heavy ? '◆ 重い' : '軽い', join_(weight.reasons), mark, source, join_(linkedIssueIds(model, definition.id))] });
  }
  const categories = ['AI の提案', '仮定', '人の言葉に AI が足した部分がある'];
  for (const category of categories) {
    const rows = entries.filter(entry => entry.category === category).map(entry => entry.row).sort((a, b) => compareIds(a[1], b[1]));
    lines.push(`## ${category}（${rows.length} 件）`, '');
    lines.push(rows.length ? mdTable(['行', 'ID', '重さ', '重さの理由', '印', '出どころ', '未決'], rows) : '- 無し', '');
  }
  return finish(lines.join('\n'));
}

function checkReport(result, sheets) {
  const lines = ['# 点検の結果', '', `失敗 ${result.errors.length} 件、知らせ ${result.notices.length} 件。表示が正本と同じかの点検は、表示を作り直して比べる時にだけ行うので、ここには入れません。`, ''];
  const table = entries => mdTable(['code', '文書', '行', 'ID', '中身'], entries.map(entry => [entry.code, entry.document, entry.line === null ? '—' : String(entry.line), entry.id, entry.detail]));
  lines.push('## 失敗', '', result.errors.length ? table(result.errors) : '- 無し', '');
  lines.push('## 知らせ', '', result.notices.length ? table(result.notices) : '- 無し', '');
  lines.push('## 回答の画面の量', '', `上限は 1 枚 問い ${ANSWER_SHEET_LIMITS.questions} 件・目安 ${ANSWER_SHEET_LIMITS.minutes} 分です。目安の分 = 字数 ÷ ${ANSWER_SHEET_LIMITS.charsPerMinute} ＋（問い ＋ 絵の問）× ${ANSWER_SHEET_LIMITS.minutesPerQuestion} ＋ 絵の枚数 × ${ANSWER_SHEET_LIMITS.minutesPerFigure}。`, '');
  lines.push(sheets.length ? mdTable(['回答の画面', '字数', '問い', '絵', '目安の分', '次に聞く'], sheets.map(sheet => [sheet.page, String(sheet.characters), String(sheet.questions.length), String(sheet.figures), String(sheet.minutes), String(sheet.next.length)])) : '- 無し');
  return finish(lines.join('\n'));
}

function scopeExtract(model, unit, files) {
  const scope = extractRequirementScope(model, unit.definitions);
  const source = unit.path ? files.find(file => file.path === unit.path) : null;
  const unitPaths = new Set(model.units.map(entry => entry.path).filter(Boolean));
  const shared = new Set(model.documents.filter(document => !unitPaths.has(document.path) && document.unit === null && !SHARED_EXCLUDED_PARTS.includes(document.part)).map(document => document.path));
  const lines = [`# 取り出し — ${unit.name}`, '', `変更の時に読む範囲です。まとまりの文書の全文と、共有の正本のうち、このまとまりの ID から関係を ${SCOPE_DEPTH} 段までたどった行だけを写します。`, '',
    `- たどった ID: ${scope.ids.length} 件`, ''];
  lines.push(`## まとまりの文書（${unit.path ?? '—'}）`, '');
  if (source) lines.push('````markdown', source.text.replaceAll('\r\n', '\n').replace(/\n+$/, ''), '````', '');
  else lines.push('- まとまりの文書がありません', '');
  lines.push('## 共有の正本の行', '');
  const rows = scope.rows.filter(row => shared.has(row.document));
  if (!rows.length) lines.push('- 無し');
  let current = null;
  for (const row of rows) {
    const key = `${row.document}\u0000${row.section.h2 ?? ''}\u0000${row.section.h3 ?? ''}\u0000${row.header.join('|')}`;
    if (key !== current) {
      if (current !== null) lines.push('');
      current = key;
      lines.push(`### ${row.document} — ${[row.section.h2, row.section.h3].filter(Boolean).join(' / ') || '（見出し無し）'}`, '', `| ${row.header.map(cell).join(' | ')} |`, `|${row.header.map(() => '---').join('|')}|`);
    }
    lines.push(`| ${row.cells.map(cell).join(' | ')} |`);
  }
  return finish(lines.join('\n'));
}

// ---- 全体 ----

const sortViews = map => new Map([...map.entries()].sort((a, b) => compareCodePoints(a[0], b[0])));

function buildViews(files, { tier, testRefs = null, transform } = {}) {
  if (!Array.isArray(files)) throw new TypeError('renderRequirementViews には [{ path, text }] の配列を渡します。');
  const sources = files.map(file => ({ path: String(file.path).replaceAll('\\', '/'), text: String(file.text) })).sort((a, b) => compareCodePoints(a.path, b.path));
  const model = parseRequirementSet(sources);
  const result = checkRequirements({ files: sources, model, tier });
  const figures = renderRequirementFigures(model, transform ? { transform } : {});
  const views = new Map();
  for (const figure of figures) views.set(`図/${figure.name}`, finish(figure.svg));
  const usedNames = new Set();
  const nameFor = base => { let name = safeFileBase(base); for (let index = 2; usedNames.has(name.toLowerCase()); index += 1) name = `${safeFileBase(base)}-${index}`; usedNames.add(name.toLowerCase()); return name; };
  const sheets = [];
  for (const answerer of model.answerers) {
    const name = nameFor(answerer.name);
    const state = {};
    const sheet = buildAnswerSheet(model, answerer, figures, state);
    const version = sha256(sheet.text).slice(0, 12);
    const sheetPath = `回答用紙-${name}.md`, pagePath = `回答-${name}.html`;
    views.set(sheetPath, sheet.text);
    views.set(pagePath, answerPage(answerer, sheet, version, model));
    sheets.push({
      answerer: answerer.name, sheet: sheetPath, page: pagePath, version, characters: sheet.chars, minutes: round1(sheet.minutes), figures: sheet.figures.length,
      questions: sheet.asked.map(item => item.id), next: sheet.deferred.map(item => item.id), relabels: state.relabels, hidden: state.hidden,
    });
  }
  const approvals = [], extracts = [];
  const unitNames = new Set();
  for (const unit of model.units) {
    let base = safeFileBase(unit.name);
    for (let index = 2; unitNames.has(base.toLowerCase()); index += 1) base = `${safeFileBase(unit.name)}-${index}`;
    unitNames.add(base.toLowerCase());
    const blocks = approvalBlocks(model, unit, figures, sources);
    views.set(`承認の1枚-${base}.md`, blocksToMarkdown(blocks));
    views.set(`承認の1枚-${base}.html`, blocksToHtml(`承認の 1 枚 — ${unit.name}`, blocks));
    views.set(`取り出し-${base}.md`, scopeExtract(model, unit, sources));
    approvals.push(`承認の1枚-${base}.md`);
    extracts.push(`取り出し-${base}.md`);
  }
  views.set('要求一覧.md', requirementList(model));
  views.set('追跡表.md', traceTable(model, testRefs));
  views.set('前提の台帳.md', assumptionLedger(model));
  views.set('点検の結果.md', checkReport(result, sheets));
  const record = {
    schemaVersion: RECORD_SCHEMA_VERSION,
    answerSheets: sheets,
    approvalSheets: approvals,
    extracts,
    figures: figures.map(figure => figure.name),
  };
  views.set(VIEW_RECORD_NAME, finish(JSON.stringify(record, null, 2)));
  return { views: sortViews(views), model, result, sheets };
}

/**
 * 正本の組から表示を作る（純粋な関数）。
 * @param {{ path: string, text: string }[]} files  正本の組のフォルダーからの相対パスと中身（表示/ は渡さない）。
 * @param {{ tier?: 2|3, testRefs?: Record<string, string[]>|null, transform?: Function }} [options]
 *   tier は点検の段（点検の結果に使う）。testRefs は受入条件 ID → テストの名前（無ければ追跡表のテストの列は —）。
 *   transform は renderRequirementFigures にそのまま渡す（絵に手を加える経路。安全の検査はその後に当たる）。
 * @returns {Map<string, string>}  表示/ からの相対パス（/ 区切り）→ 中身。キーは符号位置の順。
 */
export function renderRequirementViews(files, options = {}) {
  return buildViews(files, options).views;
}

// 表示/ の下のファイルを、表示/ からの相対パスで集める（リンクは辿らず、ファイルとして数える）。
async function listViewFiles(viewDir) {
  const found = [];
  const walk = async relative => {
    let entries;
    try { entries = await readdir(relative ? join(viewDir, relative) : viewDir, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(path);
      else found.push(path);
    }
  };
  await walk('');
  return found.sort(compareCodePoints);
}
async function assertViewDirectory(viewDir) {
  try { if ((await lstat(viewDir)).isSymbolicLink()) throw new Error(`${viewDir} はリンクです。表示のフォルダーはリンクにしません。`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

/**
 * 正本の組のフォルダーを読み、表示/ の下に表示を書く。作る物に無いファイルは 表示/ の下から消す。表示/ の外は触らない
 * （表示/ の下のリンクは、リンクだけを外してから書く。リンクの先には書かない。ハードリンクも、一時ファイルからの置き換えで切る）。
 * @param {string} dir  正本の組のフォルダー（例: <案件>/docs/product/requirements）。
 * @returns {Promise<{ written: string[], removed: string[] }>}
 */
export async function writeRequirementViews(dir, options = {}) {
  const views = renderRequirementViews(await readRequirementSources(dir), options);
  const viewDir = join(dir, VIEW_DIRECTORY_NAME);
  await assertViewDirectory(viewDir);
  const removed = [];
  for (const path of await listViewFiles(viewDir)) {
    if (views.has(path)) continue;
    const full = join(viewDir, path);
    // リンクはリンクだけを外す（先の実体は消さない）。
    const stats = await lstat(full).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (stats?.isSymbolicLink()) await unlink(full);
    else await rm(full, { force: true });
    removed.push(path);
  }
  const written = [];
  for (const [path, text] of views) {
    const target = join(viewDir, path);
    await unlinkLinksOnPath(viewDir, path);
    await mkdir(dirname(target), { recursive: true });
    // 同じフォルダーの一時ファイルに書いてから置き換える（ハードリンクは切れ、表示/ の外の実体は変わらない）。失敗したら一時ファイルを消す。
    await atomicWrite(target, text);
    written.push(path);
  }
  return { written, removed };
}

// 表示/ の下の、書く先までのフォルダーとファイルのうちリンク（シンボリックリンク・ジャンクション）を外す。
// リンクの先（表示/ の外かもしれない実体）には書かない。
async function unlinkLinksOnPath(viewDir, path) {
  const parts = path.split('/');
  for (let index = 1; index <= parts.length; index += 1) {
    const current = join(viewDir, ...parts.slice(0, index));
    let stats;
    try { stats = await lstat(current); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stats.isSymbolicLink()) { await unlink(current); return; }
  }
}

/**
 * 表示/ の下を、正本から作り直した物とバイトで比べる。
 * @returns {Promise<{ missing: string[], stale: string[], extra: string[] }>}  どれも 表示/ からの相対パス（符号位置の順）。
 */
export async function compareRequirementViews(dir, options = {}) {
  const views = renderRequirementViews(await readRequirementSources(dir), options);
  return compareViewMap(dir, views);
}
async function compareViewMap(dir, views) {
  const viewDir = join(dir, VIEW_DIRECTORY_NAME);
  await assertViewDirectory(viewDir);
  const actual = await listViewFiles(viewDir);
  const actualSet = new Set(actual);
  const missing = [], stale = [];
  for (const [path, text] of views) {
    if (!actualSet.has(path)) { missing.push(path); continue; }
    const bytes = await readFile(join(viewDir, path));
    if (!bytes.equals(Buffer.from(text, 'utf8'))) stale.push(path);
  }
  const extra = actual.filter(path => !views.has(path));
  return { missing, stale, extra };
}

/**
 * 正本の組を点検する（checkRequirements に、表示が正本と違うことの失敗と、回答の画面の量の知らせを足す）。
 * @param {string} dir
 * @param {{ tier: 2|3, testRefs?: Record<string, string[]>|null }} options
 * @returns {Promise<{ errors: object[], notices: object[] }>}
 */
export async function checkRequirementSet(dir, options = {}) {
  const sources = await readRequirementSources(dir);
  const { views, result, sheets } = buildViews(sources, options);
  const difference = await compareViewMap(dir, views);
  const entry = (code, document, detail) => ({ code, document, line: null, id: null, detail });
  const errors = [...result.errors];
  const viewPath = path => `${VIEW_DIRECTORY_NAME}/${path}`;
  for (const path of difference.missing) errors.push(entry(VIEW_ERROR_CODE, viewPath(path), '表示が無い（正本から作り直すとできる）'));
  for (const path of difference.stale) errors.push(entry(VIEW_ERROR_CODE, viewPath(path), '表示が正本から作り直した物と違う（手で直したか、正本だけを直した）'));
  for (const path of difference.extra) errors.push(entry(VIEW_ERROR_CODE, viewPath(path), '作る物に無いファイルが表示にある'));
  const notices = [...result.notices];
  for (const sheet of sheets) {
    const over = sheet.minutes > ANSWER_SHEET_LIMITS.minutes ? `。目安が ${ANSWER_SHEET_LIMITS.minutes} 分を超える` : '';
    notices.push(entry(VIEW_NOTICE_CODE, viewPath(sheet.page), `字数 ${sheet.characters}、問い ${sheet.questions.length} 件、絵 ${sheet.figures} 枚、目安 ${sheet.minutes} 分${over}`));
  }
  return { errors, notices };
}
