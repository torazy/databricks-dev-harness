// 要件の正本のモデル（requirements-model.mjs）から絵（SVG）を作る。
// renderRequirementFigures は純粋な関数（ファイルを書かない・日時や乱数を使わない）。同じモデルからは同じ絵を返す。
// 絵の中の文字は正本のセルから写し、切り詰めない（幅を見積もって折り返し、箱の大きさは行の数から決める）。
// 返す前に全部の絵に assertSafeSvg を当て、外への参照か script を含む絵が 1 枚でもあれば例外にする（表示を作らない）。
import { createHash } from 'node:crypto';
import { compareIds, parseRelationCell } from './requirements-model.mjs';
import { isOpenIssue } from './requirements-weight.mjs';

// 答えの無い未決の判定は重さの判定と同じ物を使う（ここから export するのは今までの呼び出し口のため）。
export { isOpenIssue };

/**
 * @typedef {'business-flow'|'state'|'screen-flow'|'screen'} FigureKind
 *   business-flow: 今とこれからの業務。state: 状態の移り変わり（まとまりごと）。
 *   screen-flow: 画面の移り変わり。screen: 画面の絵（画面ごと。低い精度）。
 *
 * @typedef {object} RequirementFigure
 * @property {string} name  表示の `図/` の下に置くファイル名（.svg）。正本の ID とまとまりの名前から決まる。
 * @property {FigureKind} kind
 * @property {string} title  絵の題（画面の見出しなどに使う）。
 * @property {string[]} units  この絵が関わるまとまり（00-製品 の「まとまりと順番」の順）。
 * @property {string[]} screens  この絵が関わる画面の ID（ID の順）。
 * @property {string[]} issues  絵の中の「？n」が指す答えの無い未決の ID。n 番目（1 から）が issues[n-1]。
 * @property {string} svg
 * @property {string[]} sourceTexts  この絵に写した正本のセルの文字（描いた順。重複は除く）。
 */

export const FIGURE_KINDS = Object.freeze(['business-flow', 'state', 'screen-flow', 'screen']);
// 画面の絵の表に、データの例から入れる行の上限。超えた分は「ほか n 行」と書く（セルの途中では切らない）。
export const SCREEN_TABLE_ROW_LIMIT = 5;
const INITIAL = '（はじめ）';
const FONT = 'Yu Gothic UI, Meiryo, Hiragino Sans, sans-serif';

// ---- 文字 ----

const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
// XML の文字の逃がし。XML に置けない制御文字は U+FFFD にする。
export const escapeXml = value => String(value).replace(XML_INVALID, '�').replace(/[&<>"']/g, character => ESCAPES[character]);

// 1 字の幅（全角を 1 とした見積もり）。
function charUnits(character) {
  const code = character.codePointAt(0);
  if (code < 0x80 || (code >= 0xFF61 && code <= 0xFF9F)) return 0.55;
  if (code < 0x1100) return 0.6;
  return 1;
}
export const textUnits = text => [...String(text)].reduce((sum, character) => sum + charUnits(character), 0);

// 行頭に置かない字・行末に置かない字（禁則）と、途中で切らない半角の語の字。
const NO_LINE_START = new Set([...'、。，．）」』】〕］〉》・：；！？ー々ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ,.)]}!?:;%']);
const NO_LINE_END = new Set([...'（「『【〔［〈《([{']);
const WORD = /[A-Za-z0-9_\-./:%#@&=+?~,'"]/;
const SPACE = /\s/;
function canBreakBetween(before, after) {
  if (SPACE.test(after)) return false;
  if (SPACE.test(before)) return true;
  if (NO_LINE_END.has(before) || NO_LINE_START.has(after)) return false;
  return !(WORD.test(before) && WORD.test(after));
}

/**
 * 文を幅 maxUnits（全角の字数）で折り返す。字を落とさない（行の境目の空白だけは詰める）。
 * 区切れる所（日本語の字の間、空白の後）で切り、半角の語の途中と禁則の字の前後では切らない。
 * 1 語が幅を超える時だけ語の途中で切る。行末の閉じ括弧・句読点は 1 字だけはみ出してよい。
 * @param {string} text
 * @param {number} maxUnits
 * @returns {string[]}
 */
export function wrapText(text, maxUnits) {
  const max = Math.max(2, maxUnits);
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) return [''];
  const lines = [];
  let line = [], width = 0, breakAt = -1;
  const widthOf = characters => characters.reduce((sum, character) => sum + charUnits(character), 0);
  const flush = cut => {
    lines.push(line.slice(0, cut).join('').trimEnd());
    line = line.slice(cut);
    while (line.length && SPACE.test(line[0])) line.shift();
    width = widthOf(line);
    breakAt = -1;
    for (let index = 1; index < line.length; index += 1) if (canBreakBetween(line[index - 1], line[index])) breakAt = index;
  };
  for (const character of value) {
    const units = charUnits(character);
    if (line.length && width + units > max && NO_LINE_START.has(character) && width + units <= max + 1) {
      line.push(character); width += units; breakAt = line.length;
      continue;
    }
    while (line.length && width + units > max) flush(breakAt > 0 ? breakAt : line.length);
    if (line.length && canBreakBetween(line[line.length - 1], character)) breakAt = line.length;
    if (!line.length && SPACE.test(character)) continue;
    line.push(character); width += units;
  }
  if (line.length) lines.push(line.join('').trimEnd());
  return lines.length ? lines : [''];
}

// 「・」で区切った並び（括弧の中の「・」では切らない）。
function splitItems(text) {
  const items = [];
  let depth = 0, current = '';
  for (const character of String(text)) {
    if ('（(「『【['.includes(character)) depth += 1;
    if ('）)」』】]'.includes(character)) depth = Math.max(0, depth - 1);
    if (character === '・' && depth === 0) { if (current.trim()) items.push(current.trim()); current = ''; continue; }
    current += character;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

// ---- 描画の部品 ----

const round = value => Math.round(value);
const lineHeight = size => Math.round(size * 1.4);
const attributes = values => Object.entries(values).filter(([, value]) => value !== undefined && value !== null)
  .map(([name, value]) => ` ${name}="${escapeXml(value)}"`).join('');

// 描いた物と大きさを持つ紙。最後に svgDocument で 1 枚の SVG にする。
function createSheet(marker) {
  const items = [];
  const sheet = {
    right: 0, bottom: 0, items, arrow: `url(#${marker})`,
    extend(x, y) { sheet.right = Math.max(sheet.right, x); sheet.bottom = Math.max(sheet.bottom, y); },
    rect(x, y, width, height, style = {}) {
      items.push(`<rect${attributes({ x: round(x), y: round(y), width: round(width), height: round(height), ...style })}/>`);
      sheet.extend(x + width, y + height);
    },
    line(x1, y1, x2, y2, style = {}) {
      items.push(`<line${attributes({ x1: round(x1), y1: round(y1), x2: round(x2), y2: round(y2), ...style })}/>`);
      sheet.extend(Math.max(x1, x2), Math.max(y1, y2));
    },
    // 行の束を描く。y は 1 行目の上端。高さを返す。
    lines(x, y, lines, { size = 13, anchor = 'start', ...style } = {}) {
      const height = lineHeight(size);
      lines.forEach((text, index) => {
        items.push(`<text${attributes({ x: round(x), y: round(y + size + index * height), 'font-size': size, 'text-anchor': anchor === 'start' ? undefined : anchor, ...style })}>${escapeXml(text)}</text>`);
      });
      const widest = Math.max(0, ...lines.map(text => textUnits(text) * size));
      sheet.extend(anchor === 'middle' ? x + widest / 2 : anchor === 'end' ? x : x + widest, y + lines.length * height);
      return lines.length * height;
    },
  };
  return sheet;
}

// 矢印の印の id。絵の名前から決める（1 枚の HTML に何枚埋めても重ならない）。
const markerId = name => `m${createHash('sha256').update(name).digest('hex').slice(0, 10)}`;

function svgDocument(sheet, { marker, title, background = [] }) {
  const width = round(sheet.right + 16);
  const height = round(sheet.bottom + 16);
  const body = [...background, ...sheet.items].join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${escapeXml(FONT)}" font-size="13">\n`
    + `<title>${escapeXml(title)}</title>\n`
    + `<rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff"/>\n`
    + `<defs><marker id="${marker}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="#4a5568"/></marker></defs>\n`
    + `${body}\n</svg>\n`;
}

// 絵ごとの「？n」の番号と、写した文字の記録。
function createRecorder(openIssues) {
  const numbers = new Map(), texts = [], seen = new Set();
  return {
    numbers,
    texts,
    copy(text) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim();
      if (value && !seen.has(value)) { seen.add(value); texts.push(value); }
      return value;
    },
    mark(ids) {
      return ids.filter(id => openIssues.has(id)).map(id => {
        if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
        return numbers.get(id);
      });
    },
  };
}

// 「？1 ？2」の印（4 つごとに 1 本）。左上が (x, y)。高さを返す。
function drawBadges(sheet, x, y, numbers) {
  let top = y;
  for (let index = 0; index < numbers.length; index += 4) {
    const label = numbers.slice(index, index + 4).map(number => `？${number}`).join(' ');
    const width = 14 + textUnits(label) * 11;
    sheet.items.push(`<rect${attributes({ x: round(x), y: round(top), width: round(width), height: 20, rx: 10, fill: '#e07b00' })}/>`);
    sheet.items.push(`<text${attributes({ x: round(x + width / 2), y: round(top + 14), 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 'bold', fill: '#ffffff' })}>${escapeXml(label)}</text>`);
    sheet.extend(x + width, top + 20);
    top += 24;
  }
  return top - y;
}

// 「？n」の凡例。y は上端。
function drawLegend(sheet, recorder, issueById, x, y, maxUnits) {
  if (!recorder.numbers.size) return y;
  let top = y + 8;
  top += sheet.lines(x, top, ['？n は、まだ答えの無い未決に結ばれた所です。'], { size: 12, fill: '#4a5568' });
  for (const [id, number] of recorder.numbers) {
    const title = recorder.copy(issueById.get(id).title);
    top += sheet.lines(x, top, wrapText(`？${number} ${id}: ${title}`, maxUnits), { size: 12, fill: '#2d3748' }) + 2;
  }
  return top;
}

// ---- まとまりと画面の結び付き ----

function createUnitResolver(model) {
  const unitOrder = new Map(model.units.map((unit, index) => [unit.name, index]));
  const upstream = new Map();
  for (const relation of model.relations) {
    if (!upstream.has(relation.from)) upstream.set(relation.from, []);
    upstream.get(relation.from).push(relation.to);
  }
  const sortUnits = names => [...new Set(names)].sort((a, b) => (unitOrder.get(a) ?? Infinity) - (unitOrder.get(b) ?? Infinity) || (a < b ? -1 : a > b ? 1 : 0));
  const cache = new Map();
  // ID から関係を上流へたどり、まとまりの文書にある定義のまとまりを集める（未決は通らない）。
  const unitsOf = id => {
    if (cache.has(id)) return cache.get(id);
    const found = [], seen = new Set([id]), queue = [id];
    while (queue.length) {
      const current = queue.shift();
      const unit = model.definitions[current]?.unit;
      if (unit) found.push(unit);
      for (const next of upstream.get(current) ?? []) {
        if (seen.has(next) || next.startsWith('ISS-')) continue;
        seen.add(next); queue.push(next);
      }
    }
    const result = sortUnits(found);
    cache.set(id, result);
    return result;
  };
  return { unitsOf, sortUnits };
}

const firstId = text => parseRelationCell(text)[0]?.id ?? null;
const screenIdsOf = text => { const ids = parseRelationCell(text).map(reference => reference.id); return ids.length ? ids : [String(text).trim()]; };

// ---- 今とこれから ----

function drawBusinessFlow(context) {
  const { model, recorder, issueById } = context;
  const rows = model.businessFlow;
  const sheet = createSheet(context.marker);
  const taskX = 40, taskUnits = 8.5, nowX = 170, boxWidth = 330, futureX = nowX + boxWidth + 50, boxUnits = 23, badgeX = futureX + boxWidth + 10;
  let y = 12;
  y += sheet.lines(16, y, wrapText('今とこれから（左が今のやり方、右がアプリを使ったこれからのやり方）', 62), { size: 15, 'font-weight': 'bold' }) + 6;
  const nowLabel = rows.find(row => row.nowLabel)?.nowLabel ?? '今';
  const headerHeight = Math.max(
    sheet.lines(nowX, y, wrapText(recorder.copy(nowLabel), boxUnits), { 'font-weight': 'bold', fill: '#4a5568' }),
    sheet.lines(futureX, y, ['これから'], { 'font-weight': 'bold', fill: '#1f5fbf' }),
  );
  y += headerHeight + 6;
  rows.forEach((row, index) => {
    const task = wrapText(recorder.copy(row.task), taskUnits);
    const now = wrapText(row.now === null ? '—' : recorder.copy(row.now), boxUnits);
    const future = wrapText(row.future === null ? '—' : recorder.copy(row.future), boxUnits);
    const numbers = recorder.mark(row.issues);
    const height = Math.max(task.length, now.length, future.length) * lineHeight(13) + 16;
    sheet.lines(16, y + 8, [`${index + 1}.`], { 'font-weight': 'bold' });
    sheet.lines(taskX, y + 8, task, { 'font-weight': 'bold' });
    sheet.rect(nowX, y, boxWidth, height, { rx: 6, fill: '#f1f3f6', stroke: '#b8c0cc' });
    sheet.lines(nowX + 10, y + 8, now);
    sheet.line(nowX + boxWidth + 4, y + height / 2, futureX - 4, y + height / 2, { stroke: '#4a5568', 'stroke-width': 1.5, 'marker-end': sheet.arrow });
    sheet.rect(futureX, y, boxWidth, height, { rx: 6, fill: '#e8f0fc', stroke: '#7aa2e3' });
    sheet.lines(futureX + 10, y + 8, future);
    const badgeHeight = drawBadges(sheet, badgeX, y + 2, numbers);
    y += Math.max(height, badgeHeight) + 10;
  });
  y = drawLegend(sheet, recorder, issueById, 16, y, 66);
  return sheet;
}

// ---- 状態・画面の移り変わり ----
// 「元 ─ 出来事・操作 → 行き先」を、元ごとにまとめて上から並べる（線が重ならず、1 行ずつ読める）。

function drawGraph(context, { title, kindName, edges, nodeLabel }) {
  const { recorder, issueById } = context;
  const sheet = createSheet(context.marker);
  const leftX = 16, leftWidth = 190, nodeUnits = 12.5, arrowX1 = leftX + leftWidth + 10, arrowX2 = 566, labelUnits = 26, rightX = arrowX2 + 8, rightWidth = 190, badgeX = rightX + rightWidth + 10;
  const nodes = [];
  for (const edge of edges) for (const node of [edge.from, edge.to]) if (!nodes.includes(node)) nodes.push(node);
  // 並び: はじめ → そこから表の順にたどった順 → 残りは表に出た順。
  const order = nodes.includes(INITIAL) ? [INITIAL] : [];
  for (let index = 0; index < order.length; index += 1) for (const edge of edges) if (edge.from === order[index] && !order.includes(edge.to)) order.push(edge.to);
  for (const node of nodes) if (!order.includes(node)) order.push(node);
  const real = order.filter(node => node !== INITIAL);

  let y = 12;
  y += sheet.lines(16, y, wrapText(title, 64), { size: 15, 'font-weight': 'bold' }) + 4;
  const realLabels = real.map(node => nodeLabel(node));
  y += sheet.lines(16, y, wrapText(`${kindName}は ${real.length} つ: ${realLabels.join('・')}。左の${kindName}から、矢印の上の${kindName === '状態' ? '出来事' : '操作'}で、右の${kindName}へ移ります。`, 66), { fill: '#4a5568' }) + 10;

  for (const source of order) {
    const outgoing = edges.filter(edge => edge.from === source);
    if (!outgoing.length) continue;
    const groupTop = y;
    for (const edge of outgoing) {
      const labelLines = wrapText(edge.label, labelUnits);
      const noteLines = edge.note === null ? [] : wrapText(edge.note, labelUnits + 2);
      const labelHeight = labelLines.length * lineHeight(12) + noteLines.length * lineHeight(11);
      const targetLines = wrapText(nodeLabel(edge.to), nodeUnits);
      const targetHeight = Math.max(32, targetLines.length * lineHeight(13) + 12);
      const arrowY = y + Math.max(labelHeight + 14, targetHeight / 2 + 6);
      let labelTop = arrowY - 8 - labelHeight;
      labelTop += sheet.lines((arrowX1 + arrowX2) / 2, labelTop, labelLines, { size: 12, anchor: 'middle', fill: '#2d3748' });
      if (noteLines.length) sheet.lines((arrowX1 + arrowX2) / 2, labelTop, noteLines, { size: 11, anchor: 'middle', fill: '#718096' });
      sheet.line(arrowX1, arrowY, arrowX2, arrowY, { stroke: '#4a5568', 'stroke-width': 1.4, 'marker-end': sheet.arrow });
      const self = edge.to === edge.from;
      sheet.rect(rightX, arrowY - targetHeight / 2, rightWidth, targetHeight, { rx: edge.to === INITIAL ? 16 : 6, fill: self ? '#ffffff' : '#e8f0fc', stroke: '#7aa2e3', 'stroke-dasharray': self ? '4 3' : undefined });
      sheet.lines(rightX + 10, arrowY - targetLines.length * lineHeight(13) / 2 - 3, targetLines);
      const badgeHeight = drawBadges(sheet, badgeX, arrowY - 10, recorder.mark(edge.issues));
      y = Math.max(arrowY + targetHeight / 2, arrowY - 10 + badgeHeight) + 12;
    }
    const sourceLines = wrapText(nodeLabel(source), nodeUnits);
    const sourceTextHeight = sourceLines.length * lineHeight(13);
    if (y - groupTop - 12 < sourceTextHeight + 16) y = groupTop + sourceTextHeight + 28;
    const initial = source === INITIAL;
    sheet.rect(leftX, groupTop + 4, leftWidth, y - groupTop - 12, { rx: initial ? 16 : 6, fill: initial ? '#f1f3f6' : '#e8f0fc', stroke: initial ? '#b8c0cc' : '#7aa2e3' });
    sheet.lines(leftX + 12, groupTop + 4 + (y - groupTop - 12 - sourceTextHeight) / 2 - 3, sourceLines, { 'font-weight': 'bold' });
    y += 6;
  }
  const ends = real.filter(node => !edges.some(edge => edge.from === node));
  if (ends.length) y += sheet.lines(16, y + 4, wrapText(`${ends.map(node => nodeLabel(node)).join('・')}から先へ移る${kindName === '状態' ? '出来事' : '操作'}はありません。`, 66), { fill: '#4a5568' }) + 6;
  if (edges.some(edge => edge.from === edge.to)) y += sheet.lines(16, y + 4, [`点線の箱: 移った後も同じ${kindName}のまま（${kindName}は変わりません）。`], { fill: '#4a5568' }) + 6;
  y += sheet.lines(16, y + 4, [`この絵に無い移り変わりは、正本の表に書かれていない物です（無いと決めたのではありません）。`], { size: 12, fill: '#718096' }) + 4;
  drawLegend(sheet, recorder, issueById, 16, y, 66);
  return sheet;
}

// ---- 画面の絵 ----

function matchExample(model, columns) {
  let best = null, score = 0;
  for (const example of model.dataExamples) {
    const value = columns.filter(column => example.header.includes(column)).length;
    if (value > score) { best = example; score = value; }
  }
  return best && score >= Math.min(2, columns.length) ? best : null;
}

function drawScreen(context, screenId, contents) {
  const { model, recorder, issueById } = context;
  const sheet = createSheet(context.marker);
  const width = 760, left = 26, contentRight = 640, badgeX = contentRight + 12;
  const contentWidth = contentRight - left;
  const name = model.definitions[screenId]?.name ? recorder.copy(model.definitions[screenId].name) : null;
  let y = 16;
  const titleTop = y;
  const titleLines = wrapText(`画面: ${name === null ? screenId : `${name}（${screenId}）`}`, (width - 2 * left) / 14);
  const titleHeight = titleLines.length * lineHeight(14) + 12;
  const background = [
    null, // 枠（高さが決まってから入れる）
    `<rect${attributes({ x: 10, y: titleTop - 8, width: width - 20, height: titleHeight + 8, rx: 8, fill: '#e2e8f0' })}/>`,
  ];
  sheet.lines(left - 4, y, titleLines, { size: 14, 'font-weight': 'bold' });
  y += titleHeight;
  y += sheet.lines(left, y, ['低い精度の見本です（見た目は試作で決めます）。'], { size: 11, fill: '#5b6675' }) + 8;

  for (const content of contents) {
    const part = content.part ?? '';
    // 「・」で並べる部品（絞り込み・ボタン・入力・表）は 1 つずつを写す。ほかはセル全体を写す。
    const listed = ['絞り込み', 'ボタン', '入力', '表'].includes(part);
    const text = listed ? content.content : recorder.copy(content.content);
    const top = y;
    const numbers = recorder.mark(content.issues);
    if (part === '見出し') {
      y += sheet.lines(left, y, wrapText(text, contentWidth / 17), { size: 17, 'font-weight': 'bold' }) + 10;
    } else if (part === '絞り込み' || part === 'ボタン') {
      const button = part === 'ボタン';
      let x = left;
      if (!button) { sheet.lines(x, y + 5, ['絞り込み:'], { fill: '#4a5568' }); x += 72; }
      const startX = x, pillMax = 240;
      let rowHeight = 0;
      for (const item of splitItems(text).map(value => recorder.copy(value))) {
        const lines = wrapText(item, (pillMax - 28) / 13);
        const pillWidth = Math.min(pillMax, Math.max(...lines.map(line => textUnits(line))) * 13 + 28);
        const pillHeight = lines.length * lineHeight(13) + 10;
        if (x > startX && x + pillWidth > contentRight) { x = startX; y += rowHeight + 6; rowHeight = 0; }
        sheet.rect(x, y, pillWidth, pillHeight, button ? { rx: 14, fill: '#1f5fbf' } : { rx: 4, fill: '#ffffff', stroke: '#a0aec0' });
        sheet.lines(x + 12, y + 3, lines, button ? { fill: '#ffffff' } : { fill: '#4a5568' });
        if (!button) sheet.lines(x + pillWidth - 14, y + 3, ['▾'], { size: 11, fill: '#718096' });
        x += pillWidth + 10;
        rowHeight = Math.max(rowHeight, pillHeight);
      }
      y += rowHeight + 12;
    } else if (part === '入力') {
      for (const item of splitItems(text).map(value => recorder.copy(value))) {
        const labelHeight = sheet.lines(left, y + 4, wrapText(item, 12));
        sheet.rect(left + 190, y, 300, 28, { rx: 4, fill: '#ffffff', stroke: '#a0aec0' });
        y += Math.max(34, labelHeight + 10);
      }
      y += 4;
    } else if (part === '表') {
      const columns = splitItems(text).map(value => recorder.copy(value));
      const example = matchExample(model, columns);
      const cellWidth = Math.floor(contentWidth / Math.max(1, columns.length));
      const cellUnits = (cellWidth - 12) / 12;
      const headLines = columns.map(column => wrapText(column, cellUnits));
      const headHeight = Math.max(...headLines.map(lines => lines.length)) * lineHeight(12) + 12;
      sheet.rect(left, y, cellWidth * columns.length, headHeight, { fill: '#eef2f7', stroke: '#cbd5e0' });
      headLines.forEach((lines, index) => sheet.lines(left + 6 + index * cellWidth, y + 4, lines, { size: 12, 'font-weight': 'bold' }));
      y += headHeight;
      const shown = example ? example.rows.slice(0, SCREEN_TABLE_ROW_LIMIT) : [];
      const rows = shown.length
        ? shown.map(row => columns.map(column => { const index = example.header.indexOf(column); return index < 0 ? null : recorder.copy(row.cells[index]); }))
        : [columns.map(() => null)];
      for (const cells of rows) {
        const cellLines = cells.map(cell => (cell === null || cell === '' ? ['…'] : wrapText(cell, cellUnits)));
        const rowHeight = Math.max(...cellLines.map(lines => lines.length)) * lineHeight(12) + 10;
        sheet.rect(left, y, cellWidth * columns.length, rowHeight, { fill: '#ffffff', stroke: '#e2e8f0' });
        cellLines.forEach((lines, index) => sheet.lines(left + 6 + index * cellWidth, y + 3, lines, { size: 12 }));
        y += rowHeight;
      }
      const rest = example ? example.rows.length - shown.length : 0;
      const caption = example
        ? `行は架空の例です（データの例「${example.name}」から）。${rest > 0 ? `ほか ${rest} 行` : ''}`
        : '例の行はまだありません（データの例に、この列の名前の表がありません）。';
      y += sheet.lines(left, y + 4, wrapText(caption, contentWidth / 11), { size: 11, fill: '#718096' }) + 14;
    } else if (part === '合計') {
      const boxX = left + Math.round(contentWidth * 0.4), boxWidth = contentRight - boxX;
      const lines = wrapText(text, (boxWidth - 20) / 13);
      const boxHeight = lines.length * lineHeight(13) + 12;
      sheet.rect(boxX, y, boxWidth, boxHeight, { rx: 4, fill: '#f7fafc', stroke: '#cbd5e0' });
      sheet.lines(boxX + 10, y + 3, lines);
      y += boxHeight + 10;
    } else {
      const lines = wrapText(text, (contentWidth - 20) / 13);
      const labelLines = part && part !== '知らせ' ? wrapText(`（${recorder.copy(part)}）`, (contentWidth - 20) / 11) : [];
      const boxHeight = lines.length * lineHeight(13) + labelLines.length * lineHeight(11) + 12;
      sheet.rect(left, y, contentWidth, boxHeight, { rx: 4, fill: '#fff8e1', stroke: '#f0c36d' });
      const labelHeight = labelLines.length ? sheet.lines(left + 10, y + 3, labelLines, { size: 11, fill: '#8a6d1f' }) : 0;
      sheet.lines(left + 10, y + 3 + labelHeight, lines);
      y += boxHeight + 10;
    }
    const badgeHeight = drawBadges(sheet, badgeX, top + 2, numbers);
    y = Math.max(y, top + badgeHeight + 4);
  }
  y = drawLegend(sheet, recorder, issueById, left, y + 4, (width - 2 * left) / 12);
  sheet.extend(width - 10, y);
  background[0] = `<rect${attributes({ x: 10, y: titleTop - 8, width: width - 20, height: round(sheet.bottom + 8 - (titleTop - 8)), rx: 8, fill: '#ffffff', stroke: '#8a94a3', 'stroke-width': 1.5 })}/>`;
  return { sheet, background };
}

// ---- ファイル名 ----

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
// ファイル名に使えない文字を _ にし、80 字までにする（表示のファイル名も同じ規則）。
export function safeFileBase(text) {
  let value = String(text).replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/g, '_').replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '');
  value = [...value].slice(0, 80).join('');
  if (!value) value = '_';
  if (WINDOWS_RESERVED.test(value)) value = `_${value}`;
  return value;
}

// ---- 安全の検査 ----

const ALLOWED_NAMESPACE = 'http://www.w3.org/2000/svg';
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = value => String(value).replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, decimal, hex, named) => {
  if (decimal) return String.fromCodePoint(Math.min(Number(decimal), 0x10FFFF));
  if (hex) return String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10FFFF));
  return NAMED_ENTITIES[named.toLowerCase()] ?? match;
});
const EXTERNAL_URL = /url\(\s*(?!['"]?\s*#)/i;
const SCHEME = /(?:https?|ftp|file|data|javascript|vbscript)\s*:/i;
const FORBIDDEN_ELEMENTS = new Set(['script', 'foreignobject', 'iframe', 'image', 'object', 'embed', 'audio', 'video', 'feimage', 'set', 'animate', 'animatemotion', 'animatetransform']);
// 許す要素と属性（この道具が描く物と、# で中を指す use だけ）。ほかは外への参照を作れるかによらず例外にする。
const ALLOWED_ELEMENTS = new Set(['svg', 'title', 'defs', 'marker', 'path', 'rect', 'line', 'text', 'use']);
const ALLOWED_ATTRIBUTES = new Set([
  'xmlns', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'rx', 'd', 'id', 'fill', 'stroke', 'stroke-width', 'stroke-dasharray',
  'font-family', 'font-size', 'font-weight', 'text-anchor', 'marker-end', 'markerWidth', 'markerHeight', 'refX', 'refY', 'orient', 'href',
]);

// 文字列を、タグ（引用符の中の > では閉じない）と文字に分ける。
function scanMarkup(svg, found) {
  const tokens = [];
  let index = 0;
  while (index < svg.length) {
    const start = svg.indexOf('<', index);
    if (start < 0) { tokens.push({ text: svg.slice(index) }); break; }
    if (start > index) tokens.push({ text: svg.slice(index, start) });
    if (svg.startsWith('<!--', start)) {
      const end = svg.indexOf('-->', start + 4);
      index = end < 0 ? svg.length : end + 3;
      continue;
    }
    if (svg.startsWith('<!', start)) { found.push('<! で始まる宣言（DOCTYPE・ENTITY・CDATA）'); }
    if (svg.startsWith('<?', start) && !(start === 0 && /^<\?xml\s[^>]*\?>/.test(svg))) found.push('<? で始まる処理命令');
    let quote = null, end = -1;
    for (let cursor = start + 1; cursor < svg.length; cursor += 1) {
      const character = svg[cursor];
      if (quote) { if (character === quote) quote = null; continue; }
      if (character === '"' || character === "'") { quote = character; continue; }
      if (character === '>') { end = cursor; break; }
    }
    if (end < 0) { found.push('閉じていないタグ'); break; }
    tokens.push({ tag: svg.slice(start + 1, end) });
    index = end + 1;
  }
  return tokens;
}

/**
 * 絵に外への参照か script があれば例外を投げる（何が当たったかを文に入れる）。
 * 見る物: <script・<foreignObject・<iframe・<image など外を読む要素、on… の属性、# で始まらない href・xlink:href・src、
 * # で始まらない url(、http: などの参照（SVG の名前空間の xmlns="http://www.w3.org/2000/svg" だけは許す）、@import、
 * <style> の中の同じ物、DOCTYPE・ENTITY。属性の値は文字参照を戻してから見る。絵の中の文字（<text> の中身）は参照ではないので見ない。
 * あわせて、許す要素・属性（ALLOWED_ELEMENTS・ALLOWED_ATTRIBUTES）の外の物と、属性の値と <style> の中の \（CSS の逃がしで
 * url( や @import を隠せる）を例外にする。set・animate など、属性を後から書き換える要素も許さない。
 * @param {string} svg
 * @param {string} [label]  文に入れる絵の名前。
 */
export function assertSafeSvg(svg, label = '絵') {
  if (typeof svg !== 'string') throw new TypeError('assertSafeSvg には SVG の文字列を渡します。');
  const found = [];
  const tokens = scanMarkup(svg, found);
  let inStyle = false;
  for (const token of tokens) {
    if (token.text !== undefined) {
      if (!inStyle) continue;
      const value = decodeEntities(token.text);
      if (value.includes('\\')) found.push('<style> の中の \\');
      if (/@import/i.test(value)) found.push('<style> の @import');
      if (EXTERNAL_URL.test(value)) found.push('<style> の # で始まらない url(');
      if (SCHEME.test(value)) found.push('<style> の外への参照');
      continue;
    }
    const tag = token.tag;
    if (/^[!?]/.test(tag)) continue;
    const nameMatch = /^\/?\s*([^\s/>]+)/.exec(tag);
    if (!nameMatch) { found.push(`読めないタグ <${tag.slice(0, 40)}>`); continue; }
    const closing = tag.trimStart().startsWith('/');
    const element = nameMatch[1];
    const local = element.slice(element.lastIndexOf(':') + 1).toLowerCase();
    if (local === 'style') { inStyle = !closing && !/\/\s*$/.test(tag); }
    if (closing) continue;
    if (FORBIDDEN_ELEMENTS.has(local)) found.push(`<${element}>`);
    else if (!ALLOWED_ELEMENTS.has(element)) found.push(`許さない要素 <${element}>`);
    const rest = tag.slice(nameMatch[0].length);
    for (const match of rest.matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      const name = match[1], lower = name.toLowerCase();
      const raw = match[2] ?? match[3] ?? match[4] ?? '';
      const value = decodeEntities(raw);
      if (!ALLOWED_ATTRIBUTES.has(name) && !lower.startsWith('on')) found.push(`許さない属性 ${name}`);
      if (raw.includes('\\') || value.includes('\\')) found.push(`属性の値の \\（${name}）`);
      if (lower.startsWith('on')) found.push(`on… の属性（${name}）`);
      if ((lower === 'href' || lower.endsWith(':href') || lower === 'src') && !value.trim().startsWith('#')) {
        found.push(local === 'use' ? `<use> が外を指す ${name}="${raw.slice(0, 60)}"` : `# で始まらない ${name}="${raw.slice(0, 60)}"`);
      }
      if (EXTERNAL_URL.test(value)) found.push(`# で始まらない url(（${name}）`);
      if (/@import/i.test(value)) found.push(`@import（${name}）`);
      if (SCHEME.test(value) && !(lower === 'xmlns' && value === ALLOWED_NAMESPACE)) found.push(`外への参照 ${name}="${raw.slice(0, 60)}"`);
    }
  }
  if (found.length) throw new Error(`${label} に外への参照か script があるため、作りません: ${[...new Set(found)].join('、')}`);
}

// 絵の組の全部に assertSafeSvg を当てる。1 枚でも当たれば例外。
export function assertSafeFigures(figures) {
  for (const figure of figures) assertSafeSvg(figure.svg, `絵 ${figure.name}`);
  return figures;
}

// ---- 全体 ----

/**
 * 正本のモデルから絵を作る（純粋な関数）。並びは 今とこれから → 状態（まとまりの順）→ 画面の移り変わり → 画面（ID の順）。
 * @param {import('./requirements-model.mjs').RequirementModel} model
 * @param {{ transform?: (svg: string, figure: Omit<RequirementFigure, 'svg'>) => string }} [options]
 *   transform: 描いた SVG に表示の側で手を加える時の関数（安全の検査はその後に当てる）。
 * @returns {RequirementFigure[]}
 */
export function renderRequirementFigures(model, options = {}) {
  if (!model || !Array.isArray(model.units)) throw new TypeError('renderRequirementFigures には readRequirementSet・parseRequirementSet のモデルを渡します。');
  const issueById = new Map(model.issues.map(issue => [issue.id, issue]));
  const openIssues = new Set(model.issues.filter(isOpenIssue).map(issue => issue.id));
  const { unitsOf, sortUnits } = createUnitResolver(model);
  const figures = [];
  const usedNames = new Set();
  const nameFor = base => {
    const safe = safeFileBase(base);
    let name = `${safe}.svg`;
    for (let index = 2; usedNames.has(name.toLowerCase()); index += 1) name = `${safe}-${index}.svg`;
    usedNames.add(name.toLowerCase());
    return name;
  };
  const add = (kind, base, title, units, screens, draw) => {
    const name = nameFor(base);
    const recorder = createRecorder(openIssues);
    const marker = markerId(name);
    const context = { model, recorder, issueById, marker };
    const drawn = draw(context);
    const { sheet, background = [] } = drawn.sheet ? drawn : { sheet: drawn };
    let svg = svgDocument(sheet, { marker, title, background });
    const figure = { name, kind, title, units, screens, issues: [...recorder.numbers.keys()], sourceTexts: recorder.texts };
    if (typeof options.transform === 'function') svg = String(options.transform(svg, { ...figure }));
    figures.push({ ...figure, svg });
  };

  // 今とこれから（製品で 1 枚）。
  if (model.businessFlow.length) {
    const units = sortUnits(model.businessFlow.flatMap(row => row.related.flatMap(unitsOf)));
    add('business-flow', '業務-今とこれから', '今とこれから', units, [], drawBusinessFlow);
  }

  // 状態の移り変わり（まとまりごと。まとまりの外の文書の表は文書ごと）。
  const stateGroups = new Map();
  for (const transition of model.stateTransitions) {
    const key = transition.unit ?? transition.document.replace(/\.md$/i, '');
    if (!stateGroups.has(key)) stateGroups.set(key, { unit: transition.unit, rows: [] });
    stateGroups.get(key).rows.push(transition);
  }
  const unitIndex = new Map(model.units.map((unit, index) => [unit.name, index]));
  const stateKeys = [...stateGroups.keys()].sort((a, b) => (unitIndex.get(a) ?? Infinity) - (unitIndex.get(b) ?? Infinity) || (a < b ? -1 : a > b ? 1 : 0));
  for (const key of stateKeys) {
    const { unit, rows } = stateGroups.get(key);
    const units = sortUnits([...(unit ? [unit] : []), ...rows.flatMap(row => row.rules.flatMap(unitsOf))]);
    add('state', `状態-${key}`, `状態の移り変わり: ${key}`, units, [], context => drawGraph(context, {
      title: `状態の移り変わり: ${key}（矢印の上が出来事と、それをする人）`,
      kindName: '状態',
      edges: rows.map(row => ({
        from: row.from, to: row.to, issues: row.issues,
        label: context.recorder.copy(row.event),
        note: row.actor === null ? null : `誰が: ${context.recorder.copy(row.actor)}`,
      })),
      nodeLabel: node => context.recorder.copy(node),
    }));
  }

  // 画面の名前（ID を残す）。
  const screenLabel = (context, node) => {
    if (node === INITIAL) return context.recorder.copy(node);
    const name = model.definitions[node]?.name;
    return name ? `${context.recorder.copy(name)}（${node}）` : context.recorder.copy(node);
  };

  // 画面の移り変わり（製品で 1 枚）。
  if (model.screenTransitions.length) {
    const screens = [...new Set(model.screenTransitions.flatMap(row => [row.from, row.to]).filter(node => node !== INITIAL).map(node => firstId(node) ?? node))].sort(compareIds);
    const units = sortUnits(screens.flatMap(unitsOf));
    add('screen-flow', '画面の移り変わり', '画面の移り変わり', units, screens, context => drawGraph(context, {
      title: '画面の移り変わり（矢印の上が操作、その下が条件）',
      kindName: '画面',
      edges: model.screenTransitions.map(row => ({
        from: row.initial ? INITIAL : firstId(row.from) ?? row.from, to: firstId(row.to) ?? row.to, issues: row.issues,
        label: context.recorder.copy(row.action),
        note: row.condition === null ? null : `条件: ${context.recorder.copy(row.condition)}`,
      })),
      nodeLabel: node => screenLabel(context, node),
    }));
  }

  // 画面の絵（画面の中身の表がある画面ごと）。
  const contentsByScreen = new Map();
  for (const content of model.screenContents) {
    for (const screen of screenIdsOf(content.screen)) {
      if (!contentsByScreen.has(screen)) contentsByScreen.set(screen, []);
      contentsByScreen.get(screen).push(content);
    }
  }
  for (const screen of [...contentsByScreen.keys()].sort(compareIds)) {
    const contents = contentsByScreen.get(screen).slice().sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.line - b.line);
    const name = model.definitions[screen]?.name;
    add('screen', `画面-${screen}`, name ? `画面: ${name}（${screen}）` : `画面: ${screen}`, unitsOf(screen), [screen], context => drawScreen(context, screen, contents));
  }

  return assertSafeFigures(figures);
}
