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
 * @property {string[]} units  この絵が関わるまとまり（目的と範囲の文書の「まとまりと順番」の順）。
 * @property {string[]} screens  この絵が関わる画面の ID（ID の順）。
 * @property {string[]} issues  絵の中の「？n」が指す答えの無い未決の ID。n 番目（1 から）が issues[n-1]。
 * @property {string} svg
 * @property {string[]} sourceTexts  この絵に写した正本のセルの文字（描いた順。重複は除く）。
 * @property {string[]} legendTexts  sourceTexts のうち、「？n」の凡例にだけ出る未決の題（絵の本体のセルには無い文）。
 * @property {string[]} wholeTexts  画面の絵で「・」で切って写す部品（絞り込み・ボタン・入力・表）の、切る前のセル全体（sourceTexts には入れない）。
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
// redact は、図に写す文を受け取って、図に書く文を返す関数（表示の側が、答える前の人に見せない文を替える時に渡す）。
// 当てるのは copy の 1 か所だけ。凡例の未決の題（copyLegend。その人に聞く問いそのもの）には当てない。渡さなければ文はそのまま。
// redactWhole は、「・」で切って写す部品の、切る前のセル全体に当てる関数（copyWhole）。渡さなければ redact を当てる。
function createRecorder(openIssues, redact = null, redactWhole = redact) {
  const numbers = new Map(), texts = [], seen = new Set(), legend = [], redacted = [], whole = [];
  const record = text => {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (value && !seen.has(value)) { seen.add(value); texts.push(value); }
    return value;
  };
  return {
    numbers,
    texts,
    // 凡例にだけ出る未決の題（絵の本体のセルには無い文）。
    legend,
    // redact が替えた、元の文（重複は除く。描いた順）。
    redacted,
    copy(text) {
      const value = record(text);
      if (!redact || !value) return value;
      const shown = String(redact(value) ?? '').replace(/\s+/g, ' ').trim();
      if (shown !== value && !redacted.includes(value)) redacted.push(value);
      return shown;
    },
    // 「・」で切って 1 つずつ写す部品（絞り込み・ボタン・入力・表）の、切る前のセル全体（描いた順。重複は除く）。
    whole,
    // 切る前のセル全体に redactWhole を当てる（切った 1 つずつは短くて、同じ文でも当たらない事があるため）。替わる時は替えた文を返し、
    // 部品はその 1 つだけを描く。替わらない時（redact を渡さない時を含む）は null を返し、今までどおり切って 1 つずつ copy に通す。
    // 表示の側は、全体には「同じ文」の決まりだけの関数を渡す（8 字の連なりは、切った 1 つずつにだけ当てる）。
    copyWhole(text) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim();
      if (value && !whole.includes(value)) whole.push(value);
      if (!redactWhole || !value) return null;
      const shown = String(redactWhole(value) ?? '').replace(/\s+/g, ' ').trim();
      if (shown === value) return null;
      if (!redacted.includes(value)) redacted.push(value);
      return shown;
    },
    // 凡例の未決の題を写す。凡例は絵の最後に描くので、ここで初めて出る文は凡例にだけある。
    copyLegend(text) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim();
      if (value && !seen.has(value)) legend.push(value);
      return record(value);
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
    const title = recorder.copyLegend(issueById.get(id).title);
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
// 普通の遷移図にする: 箱は画面（状態）ごとに 1 つ、操作（出来事）は番号つきの矢印、番号の中身は図の下の一覧。
// 箱は（はじめ）からの近さで上から下へ段に並べ、1 段に GRAPH_PER_ROW 個を超える分は次の行へ送る。
// 画面の移り変わりの図では、同じ 2 画面の間の行きと戻りを、両端に矢じりのある 1 本にまとめる（番号の前に、移る向きを付ける）。
// 線は縦と横だけ。行の間の通り道と、左右の外側だけを通る（箱の上を通らない）。同じ所を 2 本の線が重なって走らない:
//   箱の下の縁の口は 16 の倍数、上の縁の口は 16 の倍数 + 8 に置き（通り道の中の縦の線が重ならない）、
//   通り道の中の横の線と外側の縦の線は、重なる物どうしを別の筋に分ける。

const GRAPH_SLOT = 16, GRAPH_TRACK = 22, GRAPH_PAD = 26, GRAPH_BADGE = 18, GRAPH_PER_ROW = 4, GRAPH_BOX_WIDTH = 160, GRAPH_PAGE = 860;
const snapUp = value => Math.ceil(value / GRAPH_SLOT) * GRAPH_SLOT;
const hitsRect = (a, b, gap) => a.x - gap < b.x + b.width && a.x + a.width + gap > b.x && a.y - gap < b.y + b.height && a.y + a.height + gap > b.y;
// 重なる区間を別の筋に分ける（first の付いた物から、次に始まりの順に、空いている最初の筋へ）。筋の数を返す。
function packTracks(runs, gap) {
  const tracks = [];
  for (const run of runs.slice().sort((a, b) => (b.first ?? 0) - (a.first ?? 0) || (a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : a.order - b.order))) {
    let track = tracks.findIndex(list => list.every(other => other.hi + gap <= run.lo || run.hi + gap <= other.lo));
    if (track < 0) { track = tracks.length; tracks.push([]); }
    tracks[track].push(run);
    run.track = track;
  }
  return tracks.length;
}
// 真ん中から外へ、間隔 step で並べた位置（lo〜hi の中）。
function outward(middle, lo, hi, step) {
  if (lo > hi) return [middle];
  const start = Math.min(hi, Math.max(lo, middle)), found = [start];
  for (let offset = step; start - offset >= lo || start + offset <= hi; offset += step) {
    if (start - offset >= lo) found.push(start - offset);
    if (start + offset <= hi) found.push(start + offset);
  }
  return found;
}

/**
 * 図の配置を決める（座標は左上を 0,0 とした整数）。
 * @param {{ from: string, to: string }[]} edges  表の順。n 番目（1 から）が番号 n。
 * @param {(node: string) => string} labelOf  箱に書く文字。
 * @param {{ mergeReturns?: boolean }} [options]  mergeReturns: 同じ 2 つの箱の間の行きと戻りを、両端に矢じりのある 1 本にまとめる（既定はまとめない）。
 */
function planGraph(edges, labelOf, { mergeReturns = false } = {}) {
  const names = [];
  for (const edge of edges) for (const node of [edge.from, edge.to]) if (!names.includes(node)) names.push(node);
  // 段: はじめ（無ければ表の最初の行の元）からの近さ。そこからたどれない物は、その下にまとめる。
  const start = names.includes(INITIAL) ? INITIAL : names[0];
  const rank = new Map(), order = [];
  const spread = (roots, base) => {
    const queue = [];
    for (const root of roots) if (!rank.has(root)) { rank.set(root, base); queue.push(root); }
    for (let index = 0; index < queue.length; index += 1) {
      order.push(queue[index]);
      for (const edge of edges) if (edge.from === queue[index] && !rank.has(edge.to)) { rank.set(edge.to, rank.get(queue[index]) + 1); queue.push(edge.to); }
    }
  };
  spread([start], 0);
  const reached = new Set(order);
  const entered = node => edges.some(edge => edge.to === node && edge.from !== node);
  const base = Math.max(...rank.values()) + 1;
  spread(names.filter(node => !rank.has(node) && !entered(node)), base);
  for (const node of names) if (!rank.has(node)) spread([node], base);

  const layers = new Map();
  for (const node of order) { if (!layers.has(rank.get(node))) layers.set(rank.get(node), []); layers.get(rank.get(node)).push(node); }
  const rows = [];
  for (const key of [...layers.keys()].sort((a, b) => a - b)) for (let index = 0; index < layers.get(key).length; index += GRAPH_PER_ROW) rows.push(layers.get(key).slice(index, index + GRAPH_PER_ROW));
  const rowOf = new Map();
  rows.forEach((row, index) => row.forEach(node => rowOf.set(node, index)));

  // 同じ元と先の操作は 1 本の矢印にまとめる。
  const groups = [], byPair = new Map();
  edges.forEach((edge, index) => {
    const key = JSON.stringify([edge.from, edge.to]);
    if (!byPair.has(key)) { byPair.set(key, { from: edge.from, to: edge.to, numbers: [], self: edge.from === edge.to, order: groups.length }); groups.push(byPair.get(key)); }
    byPair.get(key).numbers.push(index + 1);
  });
  // 行きと戻りをまとめる時: 表で先に出た向きの矢印に、逆の向きの番号（back）を持たせ、逆の向きの矢印は描かない。
  if (mergeReturns) for (const group of groups.slice()) {
    const back = group.self || !groups.includes(group) ? null : byPair.get(JSON.stringify([group.to, group.from]));
    if (back) { group.back = back.numbers; groups.splice(groups.indexOf(back), 1); }
  }
  for (const group of groups) { group.label = group.numbers.join('・'); group.badgeWidth = Math.round(12 + textUnits(group.label) * 12); }
  const links = groups.filter(group => !group.self), loops = new Map(groups.filter(group => group.self).map(group => [group.from, group]));

  // 矢印が出入りする縁と、通る通り道（通り道 c は行 c の上。行 c の下は c + 1）。
  const demand = new Map(names.map(node => [node, { top: 0, bottom: 0 }]));
  for (const link of links) {
    const a = rowOf.get(link.from), b = rowOf.get(link.to);
    link.sourceSide = a > b ? 'top' : 'bottom'; link.targetSide = a < b ? 'top' : 'bottom';
    link.sourceChannel = a > b ? a : a + 1; link.targetChannel = a < b ? b : b + 1;
    link.direct = link.sourceChannel === link.targetChannel;
    link.adjacent = Math.abs(a - b) === 1;
    demand.get(link.from)[link.sourceSide] += 1; demand.get(link.to)[link.targetSide] += 1;
  }
  const need = node => GRAPH_SLOT * (Math.max(demand.get(node).top, demand.get(node).bottom) + 1);
  // 箱の幅は、矢印の多い箱だけ広げる（はじめは小さい丸い箱）。
  const widthOf = node => Math.max(node === INITIAL ? 96 : GRAPH_BOX_WIDTH, need(node));
  const gap = Math.max(48, snapUp(Math.max(0, ...[...loops.values()].map(loop => loop.badgeWidth)) + 28));

  // 箱の横の位置（どれも 16 の倍数）と高さ。
  const span = row => row.reduce((sum, node) => sum + widthOf(node), 0) + (row.length - 1) * gap;
  const widest = Math.max(...rows.map(span));
  const boxes = new Map(), rowHeight = [];
  rows.forEach((row, index) => {
    let x = Math.floor((widest - span(row)) / 2 / GRAPH_SLOT) * GRAPH_SLOT;
    for (const node of row) {
      const width = widthOf(node);
      boxes.set(node, { node, row: index, x, width, initial: node === INITIAL, detached: !reached.has(node), lines: wrapText(labelOf(node), (width - 16) / 13) });
      x += width + gap;
    }
    rowHeight.push(Math.max(row.some(node => loops.has(node)) ? 44 : 32, ...row.map(node => boxes.get(node).lines.length * lineHeight(13) + 14)));
  });
  const center = node => boxes.get(node).x + boxes.get(node).width / 2;
  // 行きと戻りをまとめた矢印の番号には、その番号で移る向き（箱の並びで見た上下か左右）を前に付ける。
  for (const link of links) if (link.back) {
    const a = rowOf.get(link.from), b = rowOf.get(link.to);
    const [go, come] = a < b ? ['↓', '↑'] : a > b ? ['↑', '↓'] : center(link.from) < center(link.to) ? ['→', '←'] : ['←', '→'];
    link.label = `${go}${link.numbers.join('・')} ${come}${link.back.join('・')}`;
    link.badgeWidth = Math.round(12 + textUnits(link.label) * 12);
  }

  // 同じ画面の中の操作の輪と番号は、箱の右の脇に置く。
  const loopReach = node => (loops.has(node) ? 8 + loops.get(node).badgeWidth + 6 : 0);
  const innerLeft = Math.min(...[...boxes.values()].map(box => box.x));
  const innerRight = Math.max(...[...boxes.values()].map(box => box.x + box.width + loopReach(box.node)));

  // 段を飛ばす矢印が通る縦の道: 通る行の全部で箱の間が空いている所（中の道）か、左右の外側。横に走る長さが短い方を選ぶ。
  // 間の行では箱と輪から 14 離す。元と先の行では箱の縁から 6 離せばよい（その行の帯は通らない。縁の口は箱の端から 8 以上内側）。
  const blocked = rows.map(row => row.map(node => [boxes.get(node).x - 14, boxes.get(node).x + boxes.get(node).width + loopReach(node) + 14]));
  const edged = rows.map(row => row.map(node => [boxes.get(node).x - 6, boxes.get(node).x + boxes.get(node).width + 6]));
  const lanes = [], sides = { left: 0, right: 0 };
  for (const link of links) if (!link.direct) {
    const a = rowOf.get(link.from), b = rowOf.get(link.to), from = center(link.from), to = center(link.to);
    const lo = Math.min(link.sourceChannel, link.targetChannel), hi = Math.max(link.sourceChannel, link.targetChannel);
    const travel = x => Math.abs(from - x) + Math.abs(to - x);
    let best = null;
    for (let x = Math.ceil(innerLeft / 4) * 4; x <= innerRight; x += 4) {
      if ([edged[a], edged[b], ...blocked.slice(Math.min(a, b) + 1, Math.max(a, b))].some(row => row.some(([start, end]) => x > start && x < end))) continue;
      if (lanes.some(lane => Math.abs(lane.x - x) < 12 && lane.lo <= hi && lane.hi >= lo)) continue;
      if (best === null || travel(x) < travel(best)) best = x;
    }
    const leftCost = travel(innerLeft - 20 - 16 * sides.left), rightCost = travel(innerRight + 20 + 16 * sides.right);
    if (best !== null && travel(best) <= Math.min(leftCost, rightCost)) { link.lane = best; lanes.push({ x: best, lo, hi }); continue; }
    link.side = leftCost < rightCost ? 'left' : rightCost < leftCost ? 'right' : sides.right <= sides.left ? 'right' : 'left';
    sides[link.side] += 1;
  }

  // 縁の口。行き先の横の位置の順に、縁の幅に均して割り当てる（1 つなら真ん中）。
  const ends = new Map();
  const addEnd = (node, side, end) => { const key = JSON.stringify([node, side]); if (!ends.has(key)) ends.set(key, []); ends.get(key).push(end); };
  const toward = (link, other) => (link.direct ? center(other) : link.lane ?? (link.side === 'left' ? -Infinity : Infinity));
  for (const link of links) {
    addEnd(link.from, link.sourceSide, { link, at: 'sourceX', toward: toward(link, link.to) });
    addEnd(link.to, link.targetSide, { link, at: 'targetX', toward: toward(link, link.from) });
  }
  const assign = (list, slots) => {
    const chosen = list.map((end, index) => slots[Math.round((index + 1) * (slots.length + 1) / (list.length + 1)) - 1]);
    list.slice().sort((a, b) => (a.toward < b.toward ? -1 : a.toward > b.toward ? 1 : a.link.order - b.link.order)).forEach((end, index) => { end.link[end.at] = chosen[index]; });
  };
  const slotsOf = (box, offset) => { const slots = []; for (let x = box.x + (offset || GRAPH_SLOT); x <= box.x + box.width - (offset || GRAPH_SLOT); x += GRAPH_SLOT) slots.push(x); return slots; };
  for (const node of names) assign(ends.get(JSON.stringify([node, 'bottom'])) ?? [], slotsOf(boxes.get(node), 0));
  // 隣の行へのまっすぐな矢印: 上の箱の下の口の真下が、下の箱の縁に当たる時は、折らずに下ろす。
  const straightAt = new Map(names.map(node => [node, []]));
  for (const link of links) if (link.direct && link.adjacent) {
    const upperAt = link.sourceSide === 'bottom' ? 'sourceX' : 'targetX', lowerAt = upperAt === 'sourceX' ? 'targetX' : 'sourceX';
    const lower = boxes.get(upperAt === 'sourceX' ? link.to : link.from);
    if (link[upperAt] >= lower.x + 12 && link[upperAt] <= lower.x + lower.width - 12) { link.straight = true; link[lowerAt] = link[upperAt]; straightAt.get(lower.node).push(link[upperAt]); }
  }
  for (const node of names) {
    const list = (ends.get(JSON.stringify([node, 'top'])) ?? []).filter(end => !end.link.straight);
    const all = slotsOf(boxes.get(node), GRAPH_SLOT / 2);
    const clear = all.filter(x => straightAt.get(node).every(taken => Math.abs(taken - x) > GRAPH_SLOT / 2));
    assign(list, clear.length >= list.length ? clear : all);
  }

  // 通り道の中の横の線を筋に分け、通り道の高さと、行の縦の位置を決める。
  const runs = rows.map(() => []).concat([[]]);
  for (const link of links) {
    if (link.straight) continue;
    // 同じ行の箱どうしの矢印（両端が上の箱の下の縁）は、上の筋から割り当てる（ほかの矢印と交わりにくい）。
    if (link.direct) { link.sourceRun = link.targetRun = { lo: Math.min(link.sourceX, link.targetX), hi: Math.max(link.sourceX, link.targetX), order: link.order, first: link.sourceSide === link.targetSide ? 1 : 0 }; runs[link.sourceChannel].push(link.sourceRun); continue; }
    const reach = x => (link.lane !== undefined ? { lo: Math.min(x, link.lane), hi: Math.max(x, link.lane), order: link.order } : link.side === 'left' ? { lo: -Infinity, hi: x, order: link.order } : { lo: x, hi: Infinity, order: link.order });
    link.sourceRun = reach(link.sourceX); link.targetRun = reach(link.targetX);
    runs[link.sourceChannel].push(link.sourceRun); runs[link.targetChannel].push(link.targetRun);
  }
  // まっすぐな矢印の番号は、通り道の上の帯と下の帯（横の線を通さない所）に置けるようにする。同じ箱に付く本数だけ上の帯を高くする。
  const straightCount = new Map();
  for (const link of links) if (link.straight) for (const node of [link.from, link.to]) { const key = JSON.stringify([link.sourceChannel, node]); straightCount.set(key, (straightCount.get(key) ?? 0) + 1); }
  const channelTop = [], rowTop = [], band = [];
  let y = 0;
  runs.forEach((list, channel) => {
    const tracks = packTracks(list, 12);
    const stacked = Math.max(0, ...names.map(node => straightCount.get(JSON.stringify([channel, node])) ?? 0));
    band.push(stacked ? 22 + 24 * stacked : GRAPH_PAD);
    channelTop.push(y);
    y += tracks ? band[channel] + (tracks - 1) * GRAPH_TRACK + (stacked ? 38 : GRAPH_PAD) : channel > 0 && channel < rows.length ? Math.max(48, band[channel] + 14) : 0;
    if (channel < rows.length) { rowTop.push(y); y += rowHeight[channel]; }
  });
  const height = y;
  for (const box of boxes.values()) { box.y = rowTop[box.row]; box.height = rowHeight[box.row]; }
  const trackY = (channel, run) => channelTop[channel] + band[channel] + run.track * GRAPH_TRACK;

  // 外側の縦の線を筋に分ける。
  const outer = { left: [], right: [] };
  for (const link of links) if (link.side) {
    const y1 = trackY(link.sourceChannel, link.sourceRun), y2 = trackY(link.targetChannel, link.targetRun);
    link.outer = { lo: Math.min(y1, y2), hi: Math.max(y1, y2), order: link.order };
    outer[link.side].push(link.outer);
  }
  const leftTracks = packTracks(outer.left, 12), rightTracks = packTracks(outer.right, 12);
  const left = leftTracks ? innerLeft - 20 - 16 * (leftTracks - 1) - 28 : innerLeft;
  const right = rightTracks ? innerRight + 20 + 16 * (rightTracks - 1) + 28 : innerRight;

  // 矢印の点。
  const edgeY = (node, side) => boxes.get(node).y + (side === 'top' ? 0 : boxes.get(node).height);
  for (const link of links) {
    const y1 = edgeY(link.from, link.sourceSide), y2 = edgeY(link.to, link.targetSide);
    if (link.straight) link.points = [[link.sourceX, y1], [link.targetX, y2]];
    else if (link.direct) { const at = trackY(link.sourceChannel, link.sourceRun); link.points = [[link.sourceX, y1], [link.sourceX, at], [link.targetX, at], [link.targetX, y2]]; }
    else {
      const x = link.lane ?? (link.side === 'left' ? innerLeft - 20 - 16 * link.outer.track : innerRight + 20 + 16 * link.outer.track);
      const a = trackY(link.sourceChannel, link.sourceRun), b = trackY(link.targetChannel, link.targetRun);
      link.points = [[link.sourceX, y1], [link.sourceX, a], [x, a], [x, b], [link.targetX, b], [link.targetX, y2]];
    }
  }
  for (const [node, loop] of loops) {
    const box = boxes.get(node), edge = box.x + box.width, at = box.y + Math.round(box.height / 2), out = edge + 8 + Math.round(loop.badgeWidth / 2);
    loop.points = [[edge, at - 14], [out, at - 14], [out, at + 14], [edge, at + 14]];
    loop.badge = { x: edge + 8, y: at - GRAPH_BADGE / 2, width: loop.badgeWidth, height: GRAPH_BADGE };
  }
  const segmentsOf = group => group.points.slice(1).map((point, index) => {
    const [x1, y1] = group.points[index], [x2, y2] = point;
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1), flat: y1 === y2, tip: index === group.points.length - 2 ? (y2 > y1 ? 'bottom' : 'top') : null, start: index === 0 && group.back ? (y2 > y1 ? 'top' : 'bottom') : null };
  });
  for (const group of groups) group.segments = segmentsOf(group);

  // 番号の印: 自分の線の上で、箱・ほかの印・ほかの線に当たらない所を探す（横の線の真ん中から。次に縦の線）。
  // 縦の線では、線を印の真ん中に通す置き方のほかに、隣の線を避けて印を左か右へ寄せる置き方も試す。
  const placed = [...loops.values()].map(loop => loop.badge);
  const boxList = [...boxes.values()];
  for (const link of links) {
    const width = link.badgeWidth, others = groups.filter(group => group !== link).flatMap(group => group.segments);
    const ordered = link.segments.slice().sort((a, b) => Number(b.flat) - Number(a.flat) || (b.width + b.height) - (a.width + a.height));
    let best = null, bestCost = Infinity;
    search: for (const segment of ordered) {
      const spots = segment.flat
        ? outward(Math.round(segment.x + segment.width / 2), Math.ceil(segment.x + width / 2 + 4), Math.floor(segment.x + segment.width - width / 2 - 4), 8).map(x => ({ x: Math.round(x - width / 2), y: segment.y - GRAPH_BADGE / 2 }))
        : outward(Math.round(segment.y + segment.height / 2), segment.y + 12 + (segment.tip === 'top' || segment.start === 'top' ? 10 : 0), segment.y + segment.height - 12 - (segment.tip === 'bottom' || segment.start === 'bottom' ? 10 : 0), 6).flatMap(at => [Math.round(segment.x - width / 2), segment.x + 6 - width, segment.x - 6].map(x => ({ x, y: at - GRAPH_BADGE / 2 })));
      for (const spot of spots.slice(0, 240)) {
        const badge = { ...spot, width, height: GRAPH_BADGE };
        if (badge.x < left + 2 || badge.x + width > right - 2 || boxList.some(box => hitsRect(badge, box, 4)) || placed.some(other => hitsRect(badge, other, 4))) continue;
        const cost = others.filter(other => hitsRect(badge, other, 3)).length;
        if (cost < bestCost) { best = badge; bestCost = cost; }
        if (cost === 0) break search;
      }
    }
    // 空きが無い時（箱と印を避けられない事は、通り道の幅から起きない見込み）は、最初の横の線の真ん中に置く。
    link.badge = best ?? { x: Math.round(ordered[0].x + ordered[0].width / 2 - width / 2), y: Math.round(ordered[0].y + ordered[0].height / 2) - GRAPH_BADGE / 2, width, height: GRAPH_BADGE };
    placed.push(link.badge);
  }

  const shift = point => [point[0] - left, point[1]];
  return {
    width: right - left, height, start, reached,
    boxes: boxList.map(box => ({ ...box, x: box.x - left })),
    arrows: groups.map(group => ({ label: group.label, both: Boolean(group.back), points: group.points.map(shift), badge: { ...group.badge, x: group.badge.x - left } })),
  };
}

// openEdges は、元か先の片方がまだ決まっていない行（{ label, note, issues, fromLabel, toLabel }）。箱と矢印にはせず、図の下の一覧の終わりに出す。
// markEdges は、？n の番号を振る順を決める行（{ from, to, issues }。openEdges の行を表の順で混ぜた物。渡さなければ edges）。
// mergeReturns は、同じ 2 つの箱の間の行きと戻りを、両端に矢じりのある 1 本にまとめるか（既定はまとめない。向きが意味を持つ図では渡さない）。
// まとめるのは線だけで、図の下の一覧と ？n の番号は変わらない。
function drawGraph(context, { title, kindName, eventName, noteName, edges, nodeLabel, openEdges = [], markEdges = edges, openTitle = '', mergeReturns = false }) {
  const { recorder, issueById } = context;
  const sheet = createSheet(context.marker);
  const plan = edges.length ? planGraph(edges, nodeLabel, { mergeReturns }) : { boxes: [], arrows: [], width: 0, height: 0, start: INITIAL, reached: new Set() };
  const real = plan.boxes.filter(box => box.node !== INITIAL).map(box => box.node);
  const names = list => list.map(node => nodeLabel(node)).join('・');
  // ？n の番号は、前の描き方と同じ順で振る（元ごとにまとめる。（はじめ）→ そこから表の順にたどった順 → 残りは表に出た順）。
  // 回答用紙の md が「絵 n の ？m」をこの順で写すので、順を変えると回答用紙の版が変わり、書き出し済みの答えが取り込めなくなる。
  const marking = markEdges.some(edge => edge.from === INITIAL || edge.to === INITIAL) ? [INITIAL] : [];
  for (let index = 0; index < marking.length; index += 1) for (const edge of markEdges) if (edge.from === marking[index] && !marking.includes(edge.to)) marking.push(edge.to);
  for (const edge of markEdges) for (const node of [edge.from, edge.to]) if (!marking.includes(node)) marking.push(node);
  for (const source of marking) for (const edge of markEdges) if (edge.from === source) recorder.mark(edge.issues);

  let y = 12;
  y += sheet.lines(16, y, wrapText(title, 64), { size: 15, 'font-weight': 'bold' }) + 4;
  y += sheet.lines(16, y, wrapText(edges.length ? `${kindName}は ${real.length} つ: ${names(real)}。箱が${kindName}、矢印が${eventName}です。矢印の番号は、図の下の一覧の番号です。`
    : `元と先の両方が決まった${eventName}が、正本の表にまだありません（箱と矢印はまだ描けません）。`, 66), { fill: '#4a5568' }) + 14;

  // 図（線 → 箱 → 番号の印の順に描く）。
  const ox = 16 + Math.max(0, Math.floor((GRAPH_PAGE - plan.width) / 2)), oy = y;
  for (const arrow of plan.arrows) {
    sheet.items.push(`<path${attributes({ d: arrow.points.map((point, index) => `${index ? 'L' : 'M'}${ox + point[0]},${oy + point[1]}`).join(''), fill: 'none', stroke: '#4a5568', 'stroke-width': 1.4, 'marker-end': sheet.arrow })}/>`);
    // 戻りの矢じり（線の始まりの側。始まりの線は箱の上か下の縁から縦に出る）。終わりの矢じりの印と同じ大きさの三角を描く。
    if (arrow.both) {
      const x = ox + arrow.points[0][0], edge = oy + arrow.points[0][1], away = Math.sign(arrow.points[1][1] - arrow.points[0][1]);
      sheet.items.push(`<path${attributes({ d: `M${x},${edge - away}L${x - 5},${edge + away * 9}L${x + 5},${edge + away * 9}z`, fill: '#4a5568' })}/>`);
    }
  }
  for (const box of plan.boxes) {
    sheet.rect(ox + box.x, oy + box.y, box.width, box.height, { rx: box.initial ? 16 : 6, fill: box.initial ? '#f1f3f6' : '#e8f0fc', stroke: box.initial ? '#b8c0cc' : '#7aa2e3', 'stroke-dasharray': box.detached ? '4 3' : undefined });
    sheet.lines(ox + box.x + box.width / 2, oy + box.y + (box.height - box.lines.length * lineHeight(13)) / 2 - 2, box.lines, { anchor: 'middle', 'font-weight': 'bold' });
  }
  for (const arrow of plan.arrows) {
    sheet.rect(ox + arrow.badge.x, oy + arrow.badge.y, arrow.badge.width, arrow.badge.height, { rx: 9, fill: '#ffffff', stroke: '#4a5568' });
    sheet.lines(ox + arrow.badge.x + arrow.badge.width / 2, oy + arrow.badge.y + 1, [arrow.label], { size: 12, anchor: 'middle', 'font-weight': 'bold', fill: '#2d3748' });
  }
  sheet.extend(ox + plan.width, oy + plan.height);
  y = oy + plan.height + 18;

  // 図の下の一覧: 番号・操作（出来事）・どこから → どこへ・条件（誰が）・未決の印。表の順。
  const numberX = 16, eventX = 52, eventUnits = 20, moveX = 326, moveUnits = 18, noteX = 556, noteUnits = 17, badgeX = 776, listRight = 876;
  const head = { size: 12, 'font-weight': 'bold', fill: '#4a5568' };
  sheet.lines(numberX, y, ['番号'], head); sheet.lines(eventX, y, [eventName], head); sheet.lines(moveX, y, ['どこから → どこへ'], head); sheet.lines(noteX, y, [noteName], head);
  y += sheet.lines(badgeX, y, ['未決'], head) + 6;
  edges.forEach((edge, index) => {
    sheet.line(numberX, y, listRight, y, { stroke: '#e2e8f0' });
    const top = y + 6;
    const eventLines = wrapText(edge.label, eventUnits);
    const moveLines = [...wrapText(nodeLabel(edge.from), moveUnits), ...wrapText(`→ ${nodeLabel(edge.to)}`, moveUnits)];
    const noteLines = edge.note === null ? [] : wrapText(edge.note, noteUnits);
    sheet.lines(numberX, top, [`${index + 1}.`], { 'font-weight': 'bold' });
    const heights = [
      sheet.lines(eventX, top, eventLines),
      sheet.lines(moveX, top + 1, moveLines, { size: 12, fill: '#2d3748' }),
      sheet.lines(noteX, top + 1, noteLines, { size: 12, fill: '#4a5568' }),
      drawBadges(sheet, badgeX, top - 1, recorder.mark(edge.issues)),
    ];
    y = top + Math.max(...heights) + 6;
  });
  sheet.line(numberX, y, listRight, y, { stroke: '#e2e8f0' });
  y += 6;
  // 元か先の片方がまだ決まっていない行（箱・矢印・番号にしない。文は落とさない）。
  if (openEdges.length) {
    y += sheet.lines(numberX, y + 4, wrapText(openTitle, 66), { size: 12, 'font-weight': 'bold', fill: '#4a5568' }) + 8;
    for (const edge of openEdges) {
      sheet.line(numberX, y, listRight, y, { stroke: '#e2e8f0' });
      const top = y + 6;
      sheet.lines(numberX, top, ['・'], { 'font-weight': 'bold' });
      const heights = [
        sheet.lines(eventX, top, wrapText(edge.label, eventUnits)),
        sheet.lines(moveX, top + 1, [...wrapText(edge.fromLabel, moveUnits), ...wrapText(`→ ${edge.toLabel}`, moveUnits)], { size: 12, fill: '#2d3748' }),
        sheet.lines(noteX, top + 1, edge.note === null ? [] : wrapText(edge.note, noteUnits), { size: 12, fill: '#4a5568' }),
        drawBadges(sheet, badgeX, top - 1, recorder.mark(edge.issues)),
      ];
      y = top + Math.max(...heights) + 6;
    }
    sheet.line(numberX, y, listRight, y, { stroke: '#e2e8f0' });
    y += 6;
  }

  const says = text => { y += sheet.lines(16, y + 4, wrapText(text, 66), { fill: '#4a5568' }) + 6; };
  if (plan.start !== INITIAL) says(`（はじめ）の行が表に無いので、表の最初の行の「${nodeLabel(plan.start)}」を一番上に置いています。`);
  const ends = real.filter(node => !edges.some(edge => edge.from === node));
  if (ends.length) says(`${names(ends)}から先へ移る${eventName}はありません。`);
  const entered = node => edges.some(edge => edge.to === node && edge.from !== node);
  const lonely = real.filter(node => node !== plan.start && !entered(node));
  if (lonely.length) says(`${names(lonely)}へ移る${eventName}は、正本の表にありません（どこからも行けない${kindName}です。点線の箱）。`);
  const detached = real.filter(node => !plan.reached.has(node) && entered(node));
  if (detached.length) says(`${names(detached)}は、${nodeLabel(plan.start)}からたどっても行けません（点線の箱）。`);
  if (edges.some(edge => edge.from === edge.to)) says(`箱の脇の輪の矢印: 移った後も同じ${kindName}のまま（${kindName}は変わりません）。`);
  if (plan.arrows.some(arrow => arrow.label.includes('・'))) says(`番号が 2 つ以上の矢印: 同じ${kindName}から同じ${kindName}へ移る${eventName}を、1 本にまとめています。`);
  if (plan.arrows.some(arrow => arrow.both)) says(`両端に矢じりのある矢印: 2 つの${kindName}の間の行きと戻りの${eventName}を、1 本にまとめています。番号の前の矢印（↓ ↑ → ←）が、その番号の${eventName}で移る向きです。`);
  y += sheet.lines(16, y + 4, ['この絵に無い移り変わりは、正本の表に書かれていない物です（無いと決めたのではありません）。'], { size: 12, fill: '#718096' }) + 4;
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
    // 切る部品は、先にセル全体を redactWhole（無ければ redact）に当てる。当たれば、替えた文 1 つだけを描く（切った物は写さない）。
    const replacedWhole = listed ? recorder.copyWhole(content.content) : null;
    const itemsOf = () => (replacedWhole === null ? splitItems(text).map(value => recorder.copy(value)) : [replacedWhole]);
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
      for (const item of itemsOf()) {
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
      for (const item of itemsOf()) {
        const labelHeight = sheet.lines(left, y + 4, wrapText(item, 12));
        sheet.rect(left + 190, y, 300, 28, { rx: 4, fill: '#ffffff', stroke: '#a0aec0' });
        y += Math.max(34, labelHeight + 10);
      }
      y += 4;
    } else if (part === '表') {
      const columns = itemsOf();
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
 * @param {{ transform?: (svg: string, figure: Omit<RequirementFigure, 'svg'>) => string, redact?: (text: string) => string, redactWhole?: (text: string) => string, mergeReturns?: boolean }} [options]
 *   mergeReturns: false を渡すと、画面の移り変わりの図で行きと戻りを 1 本にまとめない（まとめる前の描き方と見比べる時の口。
 *   渡さなければまとめる。状態の移り変わりの図は、向きが意味を持つので、どちらでもまとめない）。
 *   transform: 描いた SVG に表示の側で手を加える時の関数（安全の検査はその後に当てる）。
 *   redact: 図に写す文（正本のセルの文字）を受け取って、図に書く文を返す関数。凡例の未決の題には当てない。渡した時だけ、絵に
 *   redactedTexts（替えた元の文）が付く。渡さない時の絵は、この口が無い時と同じ（docs/product の下に書く図のファイルは渡さない側）。
 *   redactWhole: 画面の絵で「・」で切って写す部品の、切る前のセル全体に当てる関数（redact と一緒に渡す。渡さなければ redact を当てる）。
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
    const redact = typeof options.redact === 'function' ? options.redact : null;
    const recorder = createRecorder(openIssues, redact, redact && typeof options.redactWhole === 'function' ? options.redactWhole : redact);
    const marker = markerId(name);
    const context = { model, recorder, issueById, marker };
    const drawn = draw(context);
    const { sheet, background = [] } = drawn.sheet ? drawn : { sheet: drawn };
    let svg = svgDocument(sheet, { marker, title, background });
    const figure = { name, kind, title, units, screens, issues: [...recorder.numbers.keys()], sourceTexts: recorder.texts, legendTexts: recorder.legend, wholeTexts: recorder.whole };
    if (typeof options.transform === 'function') svg = String(options.transform(svg, { ...figure }));
    figures.push({ ...figure, svg, ...(typeof options.redact === 'function' ? { redactedTexts: recorder.redacted } : {}) });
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
      title: `状態の移り変わり: ${key}（箱が状態、矢印が出来事。番号は下の一覧）`,
      kindName: '状態', eventName: '出来事', noteName: '誰が',
      edges: rows.map(row => ({
        from: row.from, to: row.to, issues: row.issues,
        label: context.recorder.copy(row.event),
        note: row.actor === null ? null : context.recorder.copy(row.actor),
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
  // 元の画面か行き先の画面の片方だけが空欄の印の行（model.screenTransitionsOpen）は、箱にも矢印にもしない（「未確定」「—」という
  // 名前の箱を描かない）。文は図の下の一覧の終わりに出す。？n の番号を振る順は、その行も表の順に入れて決める（回答用紙の版を変えない）。
  const openRows = model.screenTransitionsOpen ?? [];
  if (model.screenTransitions.length || openRows.length) {
    const nodesOf = row => ({ from: row.initial ? INITIAL : firstId(row.from) ?? row.from, to: firstId(row.to) ?? row.to });
    const allRows = [...model.screenTransitions, ...openRows].sort((a, b) => (a.document === b.document ? a.line - b.line : 0));
    const screens = [...new Set(allRows.flatMap(row => [row.openSide === 'from' ? INITIAL : row.from, row.openSide === 'to' ? INITIAL : row.to]).filter(node => node !== INITIAL).map(node => firstId(node) ?? node))].sort(compareIds);
    const units = sortUnits(screens.flatMap(unitsOf));
    add('screen-flow', '画面の移り変わり', '画面の移り変わり', units, screens, context => drawGraph(context, {
      title: '画面の移り変わり（箱が画面、矢印が操作。番号は下の一覧）',
      kindName: '画面', eventName: '操作', noteName: '条件',
      edges: model.screenTransitions.map(row => ({
        from: row.initial ? INITIAL : firstId(row.from) ?? row.from, to: firstId(row.to) ?? row.to, issues: row.issues,
        label: context.recorder.copy(row.action),
        note: row.condition === null ? null : context.recorder.copy(row.condition),
      })),
      nodeLabel: node => screenLabel(context, node),
      mergeReturns: options.mergeReturns !== false,
      markEdges: allRows.map(row => ({ ...nodesOf(row), issues: row.issues })),
      openTitle: '行き先（または元の画面）がまだ決まっていない操作',
      openEdges: openRows.map(row => {
        const open = text => context.recorder.copy(text) || '—';
        return {
          issues: row.issues, label: context.recorder.copy(row.action), note: row.condition === null ? null : context.recorder.copy(row.condition),
          fromLabel: row.openSide === 'from' ? open(row.from) : screenLabel(context, nodesOf(row).from),
          toLabel: row.openSide === 'to' ? open(row.to) : screenLabel(context, nodesOf(row).to),
        };
      }),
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
