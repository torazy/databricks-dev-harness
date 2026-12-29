// 要件の正本から絵（SVG）を作る道具（tools/lib/requirements-figures.mjs）の試験。
// 試験の材料は tests/fixtures/requirements-v3/（架空の商品管理アプリの正本の組）。材料は読むだけで、書き換えは写しの文字列で行う。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIGURE_KINDS, SCREEN_TABLE_ROW_LIMIT, assertSafeFigures, assertSafeSvg, isOpenIssue, renderRequirementFigures, textUnits, wrapText } from '../tools/lib/requirements-figures.mjs';
import { parseRequirementSet, readRequirementSet } from '../tools/lib/requirements-model.mjs';
import { approvalBlockers, checkRequirements, screenFlowState } from '../tools/lib/requirements-checks.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');

async function fixtureSources(directory = FIXTURES, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await fixtureSources(join(directory, entry.name), path));
    else if (entry.name.endsWith('.md')) found.push({ path, text: await readFile(join(directory, entry.name), 'utf8') });
  }
  return found;
}
// 1 つの文書の文字列を置き換えた写し。置き換え元が無ければ止める（試験が黙って空振りしないため）。
function replaced(sources, path, from, to) {
  return sources.map(source => {
    if (source.path !== path) return source;
    assert.ok(source.text.includes(from), `${path} に「${from}」が無い`);
    return { ...source, text: source.text.replace(from, to) };
  });
}

const squeeze = text => String(text).replace(/\s+/g, '');
const unescapeXml = text => text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (match, decimal, hex, named) => {
  if (decimal) return String.fromCodePoint(Number(decimal));
  if (hex) return String.fromCodePoint(parseInt(hex, 16));
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[named.toLowerCase()];
});
// SVG の <text>・<tspan> の中身を、逃がしを戻して順に繋いだ物（空白は詰める）。
function svgText(svg) {
  const parts = [];
  for (const match of svg.matchAll(/<(text|tspan)\b[^>]*>([^<]*)/g)) parts.push(unescapeXml(match[2]));
  return squeeze(parts.join(''));
}
function assertNoTruncation(figures) {
  for (const figure of figures) {
    assert.ok(figure.sourceTexts.length > 0, `${figure.name} の sourceTexts が空`);
    const drawn = svgText(figure.svg);
    for (const source of figure.sourceTexts) assert.ok(drawn.includes(squeeze(source)), `${figure.name} に「${source}」が全部は入っていない`);
  }
}

const baseModel = await readRequirementSet(FIXTURES);
const baseFigures = renderRequirementFigures(baseModel);

test('材料から 4 種類の絵がそれぞれ 1 枚以上でき、画面の絵は中身の表がある画面ごとにできる', () => {
  for (const kind of FIGURE_KINDS) assert.ok(baseFigures.some(figure => figure.kind === kind), `${kind} の絵が無い`);
  const screensWithContents = [...new Set(baseModel.screenContents.map(content => content.screen))].sort();
  const screenFigures = baseFigures.filter(figure => figure.kind === 'screen');
  assert.deepEqual(screenFigures.map(figure => figure.screens[0]).sort(), screensWithContents);
  for (const figure of screenFigures) {
    const parts = baseModel.screenContents.filter(content => content.screen === figure.screens[0]);
    assert.ok(parts.length > 0);
    for (const part of parts) {
      assert.ok(part.content.split('・').every(piece => svgText(figure.svg).includes(squeeze(piece))), `${figure.name} に中身「${part.content}」が無い`);
    }
    assert.ok(!/まだ書いていません/.test(svgText(figure.svg)), `${figure.name} が空の絵`);
  }
  // 状態の絵はまとまりごと、名前は正本の ID とまとまりの名前から決まる。
  const state = baseFigures.find(figure => figure.kind === 'state');
  assert.equal(state.name, '状態-注文の受付.svg');
  assert.deepEqual(state.units.slice(0, 1), ['注文の受付']);
  assert.ok(baseFigures.some(figure => figure.name === '画面-UI-01.svg' && figure.units.includes('商品の管理')));
  assert.equal(new Set(baseFigures.map(figure => figure.name)).size, baseFigures.length, '名前が重なっている');
  for (const figure of baseFigures) {
    assert.match(figure.name, /^[^\\/:*?"<>|]+\.svg$/);
    assert.ok(!figure.svg.includes('\r'), `${figure.name} に CR がある`);
  }
});

test('切り詰めが無い: 写したセルの文字が全部の絵に全部入り、ID も消えない', () => {
  assertNoTruncation(baseFigures);
  const flow = baseFigures.find(figure => figure.kind === 'screen-flow');
  // 画面の名前に ID が残り、条件の 2 文目以降も落ちない。
  assert.ok(svgText(flow.svg).includes(squeeze('注文の一覧（UI-03）')));
  assert.ok(svgText(flow.svg).includes(squeeze('保存できた時。保存できない時はこの画面のまま理由を出す')));
  // 見出し・合計・ボタンも切らずに写す。
  const monthly = baseFigures.find(figure => figure.name === '画面-UI-10.svg');
  assert.ok(svgText(monthly.svg).includes(squeeze('在庫数の合計: 取り込めた在庫数の合計（CSV の合計と比べる）')));
});

test('材料のセルを 200 字の文に置き換えても、その文が全部の絵に全部入る', async () => {
  const long = `長い文の始まり、${'受注担当が電話で聞いた注文を、在庫表と照らして確かめ、取引先に折り返す。'.repeat(6)}ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789の終わり`;
  assert.ok([...long].length >= 200);
  let sources = await fixtureSources();
  sources = replaced(sources, '20-業務フロー.md', '管理者がアプリで登録・変更・取扱終了にする', long);
  sources = replaced(sources, '21-機能と画面.md', '| 保存・やめる | UI-02 | 4 | ボタン |', `| ${long} | UI-02 | 4 | ボタン |`);
  sources = replaced(sources, '21-機能と画面.md', '| 注文の金額: 明細の金額の合計 | UI-04 | 4 | 合計 |', `| ${long} | UI-04 | 4 | 合計 |`);
  sources = replaced(sources, '21-機能と画面.md', '| 商品の一覧 | UI-01 | 1 | 見出し |', `| ${long} | UI-01 | 1 | 見出し |`);
  sources = replaced(sources, '10-注文の受付.md', '| 取消にする | 取消 |', `| ${long} | 取消 |`);
  const figures = renderRequirementFigures(parseRequirementSet(sources));
  assertNoTruncation(figures);
  for (const name of ['業務-今とこれから.svg', '画面-UI-02.svg', '画面-UI-04.svg', '画面-UI-01.svg', '状態-注文の受付.svg']) {
    const figure = figures.find(entry => entry.name === name);
    assert.ok(figure.sourceTexts.includes(long), `${name} の sourceTexts に長い文が無い`);
    assert.ok(svgText(figure.svg).includes(squeeze(long)), `${name} に長い文が全部は入っていない`);
  }
});

test('折り返しは字を落とさず、幅を超えない（閉じ括弧・句読点の 1 字のはみ出しだけ許す）', () => {
  const text = '保存できない時は、最初に当たった理由を 1 つ出します（例: 布の袋（B200）の在庫が足りません。引き当てできる数は 17 です）https://example.com/very/long/path';
  for (const width of [3, 7, 12, 23]) {
    const lines = wrapText(text, width);
    assert.equal(squeeze(lines.join('')), squeeze(text));
    for (const line of lines) assert.ok(textUnits(line) <= width + 1, `幅 ${width} を超えた行「${line}」`);
  }
  assert.deepEqual(wrapText('', 10), ['']);
});

test('画面の表の行はデータの例から入れ、上限を超えた分は「ほか n 行」と書いて写した行だけを記録する', async () => {
  const screen = baseFigures.find(figure => figure.name === '画面-UI-03.svg');
  for (const text of ['1010', '佐藤商会', '12 月 21 日', '2,100']) assert.ok(screen.sourceTexts.includes(text), `UI-03 の表に「${text}」が無い`);
  let sources = await fixtureSources();
  const extra = Array.from({ length: SCREEN_TABLE_ROW_LIMIT + 2 }, (_, index) => `| ${2000 + index} | 追加の取引先${index} | 12 月 ${index + 1} 日 | 受付済み | ${index + 1},000 |`).join('\n');
  sources = replaced(sources, '22-データ.md', '| 1001 | 山田商店 | 12 月 1 日 | 発送済み | 1,000 |', `| 1001 | 山田商店 | 12 月 1 日 | 発送済み | 1,000 |\n${extra}`);
  const figures = renderRequirementFigures(parseRequirementSet(sources));
  const many = figures.find(figure => figure.name === '画面-UI-03.svg');
  const total = 3 + SCREEN_TABLE_ROW_LIMIT + 2;
  assert.ok(svgText(many.svg).includes(squeeze(`ほか ${total - SCREEN_TABLE_ROW_LIMIT} 行`)));
  assert.ok(many.sourceTexts.includes('追加の取引先1'));
  assert.ok(!many.sourceTexts.includes(`追加の取引先${SCREEN_TABLE_ROW_LIMIT + 1}`), '絵に入れていない行の文字を sourceTexts に入れている');
  assertNoTruncation(figures);
});

test('assertSafeSvg は外への参照と script を見つけて、何が当たったかを例外の文に入れる', () => {
  const wrap = inner => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">${inner}</svg>`;
  assert.doesNotThrow(() => assertSafeSvg(wrap('<text x="1" y="1">https://example.com は文字です &lt;script&gt;</text>')));
  assert.doesNotThrow(() => assertSafeSvg(wrap('<defs><marker id="a"/></defs><line marker-end="url(#a)"/><use href="#a"/>')));
  const cases = [
    ['<script>alert(1)</script>', /<script>/],
    ['<rect onload="alert(1)"/>', /onload/],
    ['<rect title="a>b" onclick="x"/>', /onclick/],
    ['<a href="https://example.com"><text>x</text></a>', /href/],
    ['<use xlink:href="other.svg#a"/>', /<use> が外を指す/],
    ['<rect fill="url(http://example.com/p.svg#g)"/>', /url\(/],
    ['<rect fill="url(&#104;ttp://example.com)"/>', /url\(/],
    ['<foreignObject><div>x</div></foreignObject>', /foreignObject/],
    ['<image href="#a"/>', /<image>/],
    ['<iframe/>', /iframe/],
    ['<style>@import "https://example.com/a.css";</style>', /@import/],
    ['<rect style="fill: red" data-x="http://example.com"/>', /外への参照/],
  ];
  for (const [inner, pattern] of cases) {
    assert.throws(() => assertSafeSvg(wrap(inner), '試しの絵'), error => /試しの絵/.test(error.message) && pattern.test(error.message), inner);
  }
  assert.throws(() => assertSafeSvg('<svg xmlns="http://example.com/other"></svg>'), /外への参照/);
  assert.throws(() => assertSafeSvg('<!DOCTYPE svg [<!ENTITY x SYSTEM "http://example.com">]><svg xmlns="http://www.w3.org/2000/svg"/>'), /DOCTYPE/);
  for (const figure of baseFigures) assert.doesNotThrow(() => assertSafeSvg(figure.svg), figure.name);
});

test('正本のセルに script や属性を入れても、絵では文字として残り、安全の検査を通る', async () => {
  const attack = '<script>alert(1)</script>';
  const attribute = '" onload="x';
  let sources = await fixtureSources();
  sources = replaced(sources, '10-注文の受付.md', '| 取消にする | 取消 |', `| ${attack} | 取消 |`);
  sources = replaced(sources, '21-機能と画面.md', '| 保存・やめる | UI-02 | 4 | ボタン |', `| ${attribute} https://example.com/x.svg url(http://example.com) | UI-02 | 4 | ボタン |`);
  sources = replaced(sources, '20-業務フロー.md', '管理者がアプリで登録・変更・取扱終了にする', `${attack}${attribute}`);
  const figures = renderRequirementFigures(parseRequirementSet(sources));
  const state = figures.find(figure => figure.name === '状態-注文の受付.svg');
  assert.ok(!state.svg.includes('<script'));
  assert.ok(svgText(state.svg).includes(squeeze(attack)));
  const screen = figures.find(figure => figure.name === '画面-UI-02.svg');
  assert.ok(svgText(screen.svg).includes(squeeze(attribute)));
  assert.ok(!screen.svg.includes('onload="'), '属性として入っている');
  assert.ok(screen.svg.includes('&quot; onload=&quot;x'), '文字として逃がしていない');
  const flow = figures.find(figure => figure.kind === 'business-flow');
  assert.ok(svgText(flow.svg).includes(squeeze(`${attack}${attribute}`)));
  for (const figure of figures) assert.doesNotThrow(() => assertSafeSvg(figure.svg), figure.name);
});

test('assertSafeSvg は CSS の逃がし（\\）・set・animate と、許す一覧の外の要素・属性も例外にする', () => {
  const wrap = inner => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">${inner}</svg>`;
  const cases = [
    ['<rect style="fill:\\75rl(//evil.example/x.svg#a)"/>', /属性の値の \\/],
    ['<style>rect{fill:\\75rl(//evil.example/x.svg#a)}</style>', /<style> の中の \\/],
    ['<style>@\\69mport "//evil.example/a.css";</style>', /<style> の中の \\/],
    ['<a><set attributeName="href" to="//evil.example/"/><text>x</text></a>', /<set>/],
    ['<a><animate attributeName="href" values="//evil.example/"/><text>x</text></a>', /<animate>/],
    ['<animateMotion/>', /<animateMotion>/],
    ['<animateTransform/>', /<animateTransform>/],
    ['<g><rect/></g>', /許さない要素 <g>/],
    ['<rect class="a"/>', /許さない属性 class/],
    ['<rect fill="&#92;75rl(x)"/>', /属性の値の \\/],
  ];
  for (const [inner, pattern] of cases) {
    assert.throws(() => assertSafeSvg(wrap(inner), '試しの絵'), error => /試しの絵/.test(error.message) && /外への参照か script/.test(error.message) && pattern.test(error.message), inner);
  }
});

test('正本のセルに \\ や url( を入れても、絵では文字のまま残り、安全の検査を通る', async () => {
  const text = 'C:\\data\\75rl(//evil.example/x.svg) @\\69mport';
  const sources = replaced(await fixtureSources(), '10-注文の受付.md', '| 取消にする | 取消 |', `| ${text} | 取消 |`);
  const figures = renderRequirementFigures(parseRequirementSet(sources));
  const state = figures.find(figure => figure.name === '状態-注文の受付.svg');
  assert.ok(svgText(state.svg).includes(squeeze(text)));
  for (const figure of figures) assert.doesNotThrow(() => assertSafeSvg(figure.svg), figure.name);
});

test('外への参照を含む絵ができた時は、表示を作らずに例外にする', () => {
  const inject = svg => svg.replace('</svg>', '<image href="https://example.com/a.png"/></svg>');
  assert.throws(
    () => renderRequirementFigures(baseModel, { transform: (svg, figure) => (figure.kind === 'screen' && figure.screens[0] === 'UI-05' ? inject(svg) : svg) }),
    error => /画面-UI-05\.svg/.test(error.message) && /<image>/.test(error.message),
  );
  assert.throws(() => assertSafeFigures([{ name: '試し.svg', svg: inject(baseFigures[0].svg) }]), /試し\.svg/);
  // 手を加えない transform なら、同じ絵ができる。
  assert.deepEqual(renderRequirementFigures(baseModel, { transform: svg => svg }), baseFigures);
});

test('同じ正本から 2 回作った絵は同じ', async () => {
  const again = renderRequirementFigures(await readRequirementSet(FIXTURES));
  assert.equal(JSON.stringify(again), JSON.stringify(baseFigures));
  const shuffled = renderRequirementFigures(parseRequirementSet((await fixtureSources()).reverse()));
  assert.equal(JSON.stringify(shuffled), JSON.stringify(baseFigures));
});

test('？n の凡例は、答えの無い未決だけを指す', async () => {
  const open = new Set(baseModel.issues.filter(isOpenIssue).map(issue => issue.id));
  let marked = 0;
  for (const figure of baseFigures) {
    figure.issues.forEach((id, index) => {
      assert.ok(open.has(id), `${figure.name} の ？${index + 1} が答えの無い未決でない ${id}`);
      assert.ok(svgText(figure.svg).includes(squeeze(`？${index + 1} ${id}:`)), `${figure.name} に ？${index + 1} の凡例が無い`);
    });
    marked += figure.issues.length;
  }
  assert.ok(marked > 0);
  const state = baseFigures.find(figure => figure.name === '状態-注文の受付.svg');
  assert.ok(state.issues.includes('ISS-15'));
  // 決まった未決は ？n にしない。
  const sources = (await fixtureSources()).map(source => {
    if (source.path !== '30-未決.md') return source;
    const lines = source.text.split('\n');
    const index = lines.findIndex(line => line.includes('| ISS-15 |'));
    assert.ok(index >= 0 && lines[index].endsWith('| 未決 |'));
    lines[index] = `${lines[index].slice(0, -'| 未決 |'.length)}| 決定 |`;
    return { ...source, text: lines.join('\n') };
  });
  const decided = renderRequirementFigures(parseRequirementSet(sources));
  for (const figure of decided) assert.ok(!figure.issues.includes('ISS-15'), `${figure.name} が決まった未決を指す`);
  assert.ok(!svgText(decided.find(figure => figure.name === '状態-注文の受付.svg').svg).includes('ISS-15:'));
});

// ---- 画面・状態の移り変わりの図の形 ----
// 図を SVG の座標から読み直して確かめる。箱は縁が #7aa2e3（画面・状態）か #b8c0cc（はじめ）の rect、
// 矢印は marker-end を持つ path（M と L だけ）、番号の印は白地に縁 #4a5568 の rect と、その中の文字。
// 行きと戻りを 1 本にまとめた矢印は、線の始まりの側にも矢じり（marker-end の無い、塗った三角の path）を持ち、
// 番号の印は「↓2・3 ↑5」のように、向きごとの番号の前に、その番号で移る向き（箱の並びで見た上下か左右）を付ける。

const HEAD = '| 操作 | 元の画面 | 行き先の画面 | 条件 | 未決 |';
// 21-機能と画面 の「画面の移り変わり」の表の行を、渡した行に置き換えた写し。
function withScreenRows(sources, rows) {
  return sources.map(source => {
    if (source.path !== '21-機能と画面.md') return source;
    const lines = source.text.split('\n');
    const head = lines.indexOf(HEAD);
    assert.ok(head >= 0, '画面の移り変わりの表が無い');
    let end = head + 2;
    while (end < lines.length && lines[end].startsWith('|')) end += 1;
    lines.splice(head + 2, end - head - 2, ...rows.map(row => `| ${row.join(' | ')} |`));
    return { ...source, text: lines.join('\n') };
  });
}
const STATE_HEAD = '| 元の状態 | 出来事 | 次の状態 | 誰が | 決まり | 未決 |';
function withStateRows(sources, rows) {
  return sources.map(source => {
    if (source.path !== '10-注文の受付.md') return source;
    const lines = source.text.split('\n');
    const head = lines.indexOf(STATE_HEAD);
    assert.ok(head >= 0, '状態の移り変わりの表が無い');
    let end = head + 2;
    while (end < lines.length && lines[end].startsWith('|')) end += 1;
    lines.splice(head + 2, end - head - 2, ...rows.map(row => `| ${row.join(' | ')} |`));
    return { ...source, text: lines.join('\n') };
  });
}

const LONG_SCREEN = '取引先ごとの月次の売上と請求の明細を見比べて確かめる画面（名前は試作の後で決める）';
const LONG_ACTION = '一覧で行を選び、「明細を見る」を押す。行を選んでいない時は押せない（押せない理由を、ボタンの下に小さく出す。文は試作で決める）https://example.com/help/orders#detail';
// 行: 操作・元の画面・行き先の画面・条件・未決。
const SCREEN_MATERIALS = {
  // 画面 1 つ: 入口と、同じ画面の中の操作 2 つ（同じ 2 つの箱の間の同じ向きの操作）。
  1: [
    ['アプリを開く', '（はじめ）', 'UI-06', '管理者だけ', '—'],
    ['見る月を選ぶ', 'UI-06', 'UI-06', '月を選んだ時', '—'],
    ['「CSV を出す」を押す', 'UI-06', 'UI-06', '明細が 1 行以上ある時', 'ISS-43'],
  ],
  // 画面 3 つ: 同じ 2 画面の間の 2 つの操作、互いに行き来、戻る操作、同じ画面の中の操作。
  3: [
    ['ログインした後、メニューで選ぶ', '（はじめ）', 'UI-01', '管理者は、ログインした後にここが出る', '—'],
    ['「登録」を押す', 'UI-01', 'UI-02', '管理者だけ', '—'],
    ['行の「変更」を押す', 'UI-01', 'UI-02', '管理者だけ', '—'],
    ['行の「削除」を押し、確かめる', 'UI-01', 'UI-01', '注文に使われた商品は削除できない', 'ISS-01, ISS-39'],
    ['「保存」を押す', 'UI-02', 'UI-01', '保存できた時。保存できない時はこの画面のまま理由を出す', 'ISS-51'],
    ['「やめる」を押す', 'UI-02', 'UI-01', '入れた内容は保存しない', '—'],
    ['「在庫数を直す」を押す', 'UI-02', 'UI-07', '在庫数の修正を採る時', 'ISS-02'],
    ['「保存」を押す', 'UI-07', 'UI-01', '直した後の在庫数と理由が入っている時', 'ISS-02'],
  ],
  // 画面 8 つ: 段を飛ばして戻る操作、どこからも行けない画面（UI-08）、長い画面名と長い操作の文。
  8: [
    ['ログインした後、メニューで選ぶ', '（はじめ）', 'UI-03', '受注担当', 'ISS-44'],
    ['ログインした後、メニューで選ぶ', '（はじめ）', 'UI-05', '倉庫担当', 'ISS-18'],
    ['「新しい注文」を押す', 'UI-03', 'UI-04', '受注担当', 'ISS-18'],
    ['行の「変更」を押す', 'UI-03', 'UI-04', '受付済みの注文だけ', 'ISS-18, ISS-37'],
    ['行の「取消」を押し、確かめる', 'UI-03', 'UI-03', '受付済みの注文だけ', 'ISS-21'],
    ['新しい注文で「保存」を押す', 'UI-04', 'UI-04', '保存できた時', 'ISS-15'],
    ['変更で「保存」を押す', 'UI-04', 'UI-03', '保存できた時', 'ISS-37'],
    [LONG_ACTION, 'UI-04', LONG_SCREEN, '明細が 1 行以上ある時', '—'],
    ['「在庫を見る」を押す', LONG_SCREEN, 'UI-07', '在庫数の修正を採る時', 'ISS-02'],
    ['「保存」を押す', 'UI-07', 'UI-03', '直した後の在庫数と理由が入っている時', 'ISS-02'],
    ['「商品を見る」を押す', 'UI-07', 'UI-01', '管理者だけ', '—'],
    ['「注文の一覧へ」を押す', 'UI-01', 'UI-03', '—', '—'],
    ['行を押す', 'UI-05', 'UI-06', '倉庫担当', '—'],
    ['「発送待ちへ」を押す', 'UI-06', 'UI-05', '—', '—'],
    ['「月次を見る」を押す', 'UI-03', 'UI-06', '管理者だけ', '—'],
    ['「保存」を押す', 'UI-08', 'UI-08', '名前と住所が入っている時', 'ISS-03'],
    ['「注文の一覧へ」を押す', 'UI-08', 'UI-03', '—', '—'],
  ],
  // 画面 15: 1 段に 5 つ以上（次の行へ送る）、戻る操作が多い、ID の無い画面名。
  15: [
    ['ログインする', '（はじめ）', 'UI-01', '—', '—'],
    ...['UI-02', 'UI-03', 'UI-04', 'UI-05', 'UI-06', 'UI-07'].map(screen => ['メニューで選ぶ', 'UI-01', screen, 'その役割で使える画面だけ', '—']),
    ...['UI-02', 'UI-03', 'UI-04', 'UI-05', 'UI-06', 'UI-07'].map(screen => ['「メニューへ」を押す', screen, 'UI-01', '—', '—']),
    ['行を押す', 'UI-02', 'UI-08', '—', '—'],
    ['「変更」を押す', 'UI-08', 'UI-09', '管理者だけ', 'ISS-43'],
    ['「保存」を押す', 'UI-09', 'UI-02', '保存できた時', '—'],
    ['「やめる」を押す', 'UI-09', 'UI-08', '入れた内容は保存しない', '—'],
    ['行を押す', 'UI-03', 'UI-10', '—', 'ISS-52'],
    ['「取り込み直す」を押す', 'UI-10', 'UI-10', '入らなかった行がある時', 'ISS-52'],
    ['行を押す', 'UI-04', 'お知らせの明細', '—', '—'],
    ['「お知らせの一覧へ」を押す', 'お知らせの明細', 'UI-04', '—', '—'],
    ['行を押す', 'UI-05', '設定', '管理者だけ', '—'],
    ['「メニューへ」を押す', '設定', 'UI-01', '—', '—'],
    ['行を押す', 'UI-06', LONG_SCREEN, '—', '—'],
    [LONG_ACTION, LONG_SCREEN, 'UI-06', '—', '—'],
    ['「月を選ぶ」を押す', 'UI-06', 'UI-06', '—', '—'],
    ['「絞り込む」を押す', 'UI-06', 'UI-06', '—', '—'],
    ['「使い方」を押す', '使い方', '使い方の明細', 'どの画面にも入口がまだ無い', '—'],
  ],
};
// 状態 4 つ（はじめを除く）: 戻る出来事、同じ状態のままの出来事、同じ 2 つの状態の間の 2 つの出来事。
const STATE_ROWS = [
  ['（はじめ）', '注文を下書きに置く', '下書き', '受注担当', 'BR-01', 'ISS-15'],
  ['下書き', '確かめて受け付ける（全部の商品で在庫が足りる）', '受付済み', '受注担当', 'BR-01, BR-02', 'ISS-18'],
  ['受付済み', '変更して保存する（増やした分が足りる）', '受付済み', '受注担当', 'BR-04', 'ISS-37'],
  ['受付済み', '下書きに戻す', '下書き', '受注担当', 'BR-04', '—'],
  ['受付済み', '取消にする', '取消', '受注担当', 'BR-05', 'ISS-21'],
  ['受付済み', '取引先の都合で取消にする', '取消', '管理者', 'BR-05', 'ISS-20'],
  ['受付済み', '発送を登録する', '発送済み', '倉庫担当', 'BR-03', 'ISS-22'],
  ['下書き', '捨てる', '取消', '受注担当', 'BR-05', '—'],
];

const attribute = (tag, name) => { const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag); return match ? unescapeXml(match[1]) : null; };
function readGraph(svg) {
  const rects = [...svg.matchAll(/<rect\b[^>]*\/>/g)].map(match => ({
    x: Number(attribute(match[0], 'x')), y: Number(attribute(match[0], 'y')), width: Number(attribute(match[0], 'width')), height: Number(attribute(match[0], 'height')),
    stroke: attribute(match[0], 'stroke'), fill: attribute(match[0], 'fill'),
  }));
  const texts = [...svg.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)].map(match => ({ x: Number(attribute(match[1], 'x')), y: Number(attribute(match[1], 'y')), size: Number(attribute(match[1], 'font-size') ?? 13), text: unescapeXml(match[2]) }));
  const inside = (rect, point) => point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
  const textIn = rect => texts.filter(text => inside(rect, text));
  const boxes = rects.filter(rect => rect.stroke === '#7aa2e3' || rect.stroke === '#b8c0cc').map(rect => ({ ...rect, lines: textIn(rect), label: squeeze(textIn(rect).map(text => text.text).join('')) }));
  const badges = rects.filter(rect => rect.stroke === '#4a5568' && rect.fill === '#ffffff').map(rect => {
    const label = textIn(rect).map(text => text.text).join('');
    const parts = label.split(' ').map(part => { const match = /^([↓↑→←]?)(\d+(?:・\d+)*)$/.exec(part); assert.ok(match, `番号の印の文字が読めない: ${label}`); return { mark: match[1], numbers: match[2].split('・').map(Number) }; });
    return { ...rect, label, parts, numbers: parts.flatMap(part => part.numbers) };
  });
  const arrows = [...svg.matchAll(/<path\b[^>]*\smarker-end="[^"]*"[^>]*\/>/g)].map(match => {
    const d = attribute(match[0], 'd');
    assert.match(d, /^M-?\d+,-?\d+(?:L-?\d+,-?\d+)+$/, `矢印の d が M と L だけでない: ${d}`);
    return { points: [...d.matchAll(/(-?\d+),(-?\d+)/g)].map(point => ({ x: Number(point[1]), y: Number(point[2]) })) };
  });
  // 戻りの矢じり（矢じりの印の定義より後ろにある、marker-end の無い塗った三角）。tip が先、base が根元の 2 点。
  const heads = [...svg.slice(svg.indexOf('</defs>')).matchAll(/<path\b[^>]*\/>/g)].filter(match => !/\smarker-end=/.test(match[0])).map(match => {
    const d = attribute(match[0], 'd');
    const found = /^M(-?\d+),(-?\d+)L(-?\d+),(-?\d+)L(-?\d+),(-?\d+)z$/.exec(d);
    assert.ok(found && attribute(match[0], 'fill') === '#4a5568', `矢印でも戻りの矢じりでもない path: ${match[0]}`);
    const [tipX, tipY, ax, ay, bx, by] = found.slice(1).map(Number);
    return { tip: { x: tipX, y: tipY }, base: [{ x: ax, y: ay }, { x: bx, y: by }] };
  });
  const size = /<svg\b[^>]*\swidth="(\d+)"[^>]*\sheight="(\d+)"/.exec(svg);
  return { boxes, badges, arrows, heads, texts, width: Number(size[1]), height: Number(size[2]) };
}
const overlaps = (a, b, gap = 0) => a.x - gap < b.x + b.width && a.x + a.width + gap > b.x && a.y - gap < b.y + b.height && a.y + a.height + gap > b.y;
const onBorder = (rect, point) => point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height
  && (point.x === rect.x || point.x === rect.x + rect.width || point.y === rect.y || point.y === rect.y + rect.height);
const segmentsOf = points => points.slice(1).map((point, index) => ({ x1: Math.min(points[index].x, point.x), x2: Math.max(points[index].x, point.x), y1: Math.min(points[index].y, point.y), y2: Math.max(points[index].y, point.y) }));
const segmentRect = segment => ({ x: segment.x1, y: segment.y1, width: segment.x2 - segment.x1, height: segment.y2 - segment.y1 });
// 閉じた四角どうしが触れるか重なる。
const touches = (a, b) => a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;

/**
 * 図の形を確かめる。edges は表の順の { from, to }（箱に書く文字）。
 * (1) 箱が画面ごとに 1 つ (2) 箱が重ならない (3) 線が元と先でない箱の上を通らない (4) 番号の印が箱・ほかの番号と重ならない
 * (5) 矢印の両端が元と先の箱の縁に付く。あわせて、番号が表の行と合う事、違う矢印の線が同じ所を重なって走らない事を見る。
 * 番号の印の下を、ほかの矢印の線が通らない事も見る（crowded: 乱数で作った込み入った図では、自分の矢印の上にある事だけを見る）。
 * merged: 行きと戻りを 1 本にまとめる図（画面の移り変わり）。同じ 2 つの箱の間に両方の向きがある組は、表で先に出た向きの 1 本だけがあり、
 * その線の始まりの側にも矢じりがあり、番号の印は向きごとの番号に、箱の並びと合う向きの印を付ける。まとめない図（merged: false）と、
 * 片方の向きだけの組の矢印には、戻りの矢じりも向きの印も無い。
 */
function assertGraphShape(figure, edges, label, { crowded = false, merged = false } = {}) {
  const graph = readGraph(figure.svg);
  const nodes = [...new Set(edges.flatMap(edge => [edge.from, edge.to]))].map(squeeze);
  // (1)
  assert.deepEqual(graph.boxes.map(box => box.label).sort(), [...nodes].sort(), `${label}: 箱が画面（状態）ごとに 1 つでない（箱 ${graph.boxes.length}、画面 ${nodes.length}）`);
  // (2) 箱は 8px 以上離れ、紙の中にあり、文字は箱の幅に収まる。
  graph.boxes.forEach((box, index) => {
    for (const other of graph.boxes.slice(index + 1)) assert.ok(!overlaps(box, other, 8), `${label}: 箱「${box.label}」と「${other.label}」が重なる`);
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= graph.width && box.y + box.height <= graph.height, `${label}: 箱「${box.label}」が紙の外`);
    for (const line of box.lines) assert.ok(textUnits(line.text) * line.size <= box.width - 4, `${label}: 箱「${box.label}」の行「${line.text}」が箱の幅を超える`);
  });
  // (5) と (3)
  const pairs = new Map();
  edges.forEach((edge, index) => { const key = `${squeeze(edge.from)}\n${squeeze(edge.to)}`; pairs.set(key, [...(pairs.get(key) ?? []), index + 1]); });
  // 行きと戻りをまとめる図では、逆の向きの組（後に出た方）は、先に出た向きの矢印の戻り（back）になる。
  const returns = new Map();
  if (merged) for (const key of [...pairs.keys()]) {
    const [from, to] = key.split('\n'), reverse = `${to}\n${from}`;
    if (from !== to && pairs.has(key) && pairs.has(reverse)) { returns.set(key, pairs.get(reverse)); pairs.delete(reverse); }
  }
  assert.equal(graph.arrows.length, pairs.size, `${label}: 矢印の数が、元と先の組の数と違う`);
  assert.equal(graph.heads.length, returns.size, `${label}: 戻りの矢じりの数が、行きと戻りの両方がある組の数と違う`);
  const seen = new Set();
  for (const arrow of graph.arrows) {
    const first = arrow.points[0], last = arrow.points[arrow.points.length - 1];
    const sources = graph.boxes.filter(box => onBorder(box, first)), targets = graph.boxes.filter(box => onBorder(box, last));
    assert.equal(sources.length, 1, `${label}: 矢印の始まり (${first.x},${first.y}) が 1 つの箱の縁に付いていない`);
    assert.equal(targets.length, 1, `${label}: 矢印の終わり (${last.x},${last.y}) が 1 つの箱の縁に付いていない`);
    arrow.from = sources[0]; arrow.to = targets[0];
    const key = `${arrow.from.label}\n${arrow.to.label}`;
    assert.ok(pairs.has(key) && !seen.has(key), `${label}: 表に無いか、2 本目の矢印 ${arrow.from.label} → ${arrow.to.label}`);
    seen.add(key);
    arrow.expected = pairs.get(key);
    arrow.back = returns.get(key) ?? null;
    // 戻りの矢じり: まとめた矢印だけが、線の始まり（元の箱の縁）に先を向けた三角を 1 つ持つ。根元は箱の外の、線の上にある。
    const starts = graph.heads.filter(head => head.tip.x === first.x && Math.abs(head.tip.y - first.y) <= 1);
    assert.equal(starts.length, arrow.back ? 1 : 0, `${label}: 矢印 ${arrow.from.label} → ${arrow.to.label} の始まりの矢じりの数`);
    if (arrow.back) {
      const [a, b] = starts[0].base, away = Math.sign(arrow.points[1].y - first.y);
      assert.ok(arrow.points[1].x === first.x && away !== 0, `${label}: まとめた矢印の始まりの線が縦でない`);
      assert.ok(a.y === b.y && Math.sign(a.y - first.y) === away && Math.abs(a.y - first.y) >= 6 && a.x < first.x && b.x > first.x, `${label}: 戻りの矢じりが元の箱「${arrow.from.label}」を向いていない`);
    }
    arrow.segments = segmentsOf(arrow.points);
    for (const segment of arrow.segments) {
      assert.ok(segment.x1 === segment.x2 || segment.y1 === segment.y2, `${label}: 斜めの線がある`);
      assert.ok(segment.x1 >= 0 && segment.y1 >= 0 && segment.x2 <= graph.width && segment.y2 <= graph.height, `${label}: 線が紙の外`);
    }
    // 端の 1px を除いた線は、どの箱にも触れない（元と先の箱の中も通らない）。
    const inner = arrow.points.map(point => ({ ...point }));
    const pull = (point, toward) => { point.x += Math.sign(toward.x - point.x); point.y += Math.sign(toward.y - point.y); };
    pull(inner[0], arrow.points[1]); pull(inner[inner.length - 1], arrow.points[arrow.points.length - 2]);
    for (const segment of segmentsOf(inner)) for (const box of graph.boxes) {
      assert.ok(!touches(segmentRect(segment), box), `${label}: 矢印 ${arrow.from.label} → ${arrow.to.label} の線が箱「${box.label}」の上を通る`);
    }
  }
  // 違う矢印の線が、同じ所を重なって走らない（交わるのはよい）。
  graph.arrows.forEach((arrow, index) => {
    for (const other of graph.arrows.slice(index + 1)) for (const a of arrow.segments) for (const b of other.segments) {
      const sameRow = a.y1 === a.y2 && b.y1 === b.y2 && a.y1 === b.y1 && Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1) >= 0;
      const sameColumn = a.x1 === a.x2 && b.x1 === b.x2 && a.x1 === b.x1 && Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) >= 0;
      assert.ok(!sameRow && !sameColumn, `${label}: 矢印 ${arrow.from.label} → ${arrow.to.label} と ${other.from.label} → ${other.to.label} の線が重なって走る`);
    }
  });
  // (4) 番号の印
  let crossed = 0;
  assert.equal(graph.badges.length, graph.arrows.length, `${label}: 番号の印の数が矢印の数と違う`);
  graph.badges.forEach((badge, index) => {
    for (const box of graph.boxes) assert.ok(!overlaps(badge, box, 1), `${label}: 番号 ${badge.numbers.join('・')} が箱「${box.label}」と重なる`);
    for (const other of graph.badges.slice(index + 1)) assert.ok(!overlaps(badge, other, 1), `${label}: 番号 ${badge.numbers.join('・')} と ${other.numbers.join('・')} が重なる`);
    assert.ok(badge.x >= 0 && badge.y >= 0 && badge.x + badge.width <= graph.width && badge.y + badge.height <= graph.height, `${label}: 番号 ${badge.numbers.join('・')} が紙の外`);
    // 印は自分の矢印の線の上にあり、ほかの矢印の線は印の下を通らない。
    const under = graph.arrows.filter(arrow => arrow.segments.some(segment => touches(segmentRect(segment), badge)));
    if (!crowded) assert.equal(under.length, 1, `${label}: 番号 ${badge.numbers.join('・')} の下を通る矢印が ${under.length} 本`);
    // 向きの印は、箱の並びから決まる（下の段へ ↓、上の段へ ↑、同じ段は左右）。まとめていない矢印の印には付かない。
    const wanted = arrow => {
      if (!arrow.back) return [{ mark: '', numbers: arrow.expected }];
      const go = arrow.from.y < arrow.to.y ? '↓' : arrow.from.y > arrow.to.y ? '↑' : arrow.from.x < arrow.to.x ? '→' : '←';
      return [{ mark: go, numbers: arrow.expected }, { mark: { '↓': '↑', '↑': '↓', '→': '←', '←': '→' }[go], numbers: arrow.back }];
    };
    const own = under.filter(arrow => JSON.stringify(wanted(arrow)) === JSON.stringify(badge.parts));
    assert.equal(own.length, 1, `${label}: 番号「${badge.label}」が、その番号と向きの矢印の線の上に無い`);
    crossed += under.length - 1;
  });
  assert.deepEqual(graph.badges.flatMap(badge => badge.numbers).sort((a, b) => a - b), edges.map((edge, index) => index + 1), `${label}: 番号が表の行に 1 つずつでない`);
  return { ...graph, crossed, returns: returns.size };
}

// 画面の材料の行から、箱に書く文字（名前と ID）を作る。
function screenEdges(model, rows) {
  const name = node => (node === '（はじめ）' ? node : model.definitions[node]?.name ? `${model.definitions[node].name}（${node}）` : node);
  return rows.map(row => ({ from: name(row[1]), to: name(row[2]) }));
}

for (const [count, rows] of Object.entries(SCREEN_MATERIALS)) {
  test(`画面の移り変わりの図（画面 ${count}）: 箱は画面ごとに 1 つで重ならず、線は関係の無い箱を通らず、番号は表の行と合い、正本の文が全部ある`, async () => {
    const model = parseRequirementSet(withScreenRows(await fixtureSources(), rows));
    const screens = new Set(rows.flatMap(row => [row[1], row[2]]).filter(node => node !== '（はじめ）'));
    assert.equal(screens.size, Number(count), '材料の画面の数');
    const figures = renderRequirementFigures(model);
    const figure = figures.find(entry => entry.kind === 'screen-flow');
    assertGraphShape(figure, screenEdges(model, rows), `画面 ${count}`, { merged: true });
    // (6) 正本の文（操作・条件・画面の名前）が全部ある。表の順に、番号・操作・どこから → どこへ・条件が並ぶ。
    assertNoTruncation([figure]);
    const drawn = svgText(figure.svg);
    let from = 0;
    screenEdges(model, rows).forEach((edge, index) => {
      const entry = squeeze(`${index + 1}.${rows[index][0]}${edge.from}→${edge.to}${rows[index][3] === '—' ? '' : rows[index][3]}`);
      const at = drawn.indexOf(entry, from);
      assert.ok(at >= 0, `画面 ${count}: 図の下の ${index + 1} 行目「${entry}」が無いか、順が違う`);
      from = at + entry.length;
    });
    assert.doesNotThrow(() => assertSafeSvg(figure.svg));
    assert.equal(JSON.stringify(renderRequirementFigures(parseRequirementSet(withScreenRows(await fixtureSources(), rows)))), JSON.stringify(figures), '同じ入力で同じ出力でない');
  });
}

test('画面の移り変わりの図: どこからも行けない画面と、先へ移る操作が無い画面を、図の下の文で言う', async () => {
  const model = parseRequirementSet(withScreenRows(await fixtureSources(), SCREEN_MATERIALS[15]));
  const drawn = svgText(renderRequirementFigures(model).find(entry => entry.kind === 'screen-flow').svg);
  assert.ok(drawn.includes(squeeze('使い方へ移る操作は、正本の表にありません（どこからも行けない画面です')), 'どこからも行けない画面の文が無い');
  assert.ok(drawn.includes(squeeze('使い方の明細は、（はじめ）からたどっても行けません')), 'はじめからたどれない画面の文が無い');
  assert.ok(drawn.includes(squeeze('使い方の明細から先へ移る操作はありません。')), '先へ移る操作が無い画面の文が無い');
  assert.ok(drawn.includes(squeeze('この絵に無い移り変わりは、正本の表に書かれていない物です（無いと決めたのではありません）。')));
  assert.ok(drawn.includes(squeeze('移った後も同じ画面のまま（画面は変わりません）')), '同じ画面の中の操作の説明が無い');
  assert.ok(drawn.includes(squeeze('画面は 15 つ:')));
});

test('材料の画面の移り変わり（画面 10）と状態の移り変わりの図も、同じ形の決まりを守る', async () => {
  const flow = baseFigures.find(figure => figure.kind === 'screen-flow');
  assertGraphShape(flow, screenEdges(baseModel, baseModel.screenTransitions.map(row => [row.action, row.from, row.to])), '材料の画面', { merged: true });
  const state = baseFigures.find(figure => figure.name === '状態-注文の受付.svg');
  const rows = baseModel.stateTransitions.filter(row => row.unit === '注文の受付');
  assertGraphShape(state, rows.map(row => ({ from: row.from, to: row.to })), '材料の状態');
  for (const row of rows) assert.ok(svgText(state.svg).includes(squeeze(`${row.event}${row.from}→${row.to}${row.actor}`)), `状態の図の下に「${row.event}」の行が無い`);
});

test('状態の移り変わりの図（状態 4 つ。（はじめ）の行が無い表も）: 箱は状態ごとに 1 つで、番号は表の行と合う', async () => {
  const model = parseRequirementSet(withStateRows(await fixtureSources(), STATE_ROWS));
  const figure = renderRequirementFigures(model).find(entry => entry.name === '状態-注文の受付.svg');
  const graph = assertGraphShape(figure, STATE_ROWS.map(row => ({ from: row[0], to: row[2] })), '状態 4');
  assert.equal(graph.boxes.length, 5);
  assertNoTruncation([figure]);
  assert.ok(svgText(figure.svg).includes(squeeze('状態は 4 つ: 下書き・受付済み・取消・発送済み')));
  // （はじめ）の行が無い表は、表の最初の行の元の状態を一番上に置く。
  const headless = STATE_ROWS.slice(1);
  const second = renderRequirementFigures(parseRequirementSet(withStateRows(await fixtureSources(), headless))).find(entry => entry.name === '状態-注文の受付.svg');
  const plain = assertGraphShape(second, headless.map(row => ({ from: row[0], to: row[2] })), '状態 4（はじめ無し）');
  const top = plain.boxes.reduce((best, box) => (box.y < best.y ? box : best));
  assert.equal(top.label, '下書き');
  assert.ok(plain.boxes.every(box => box === top || box.y > top.y), '一番上の段に、最初の状態のほかの箱がある');
});

test('乱数で作った 150 枚の図（画面 1〜14、操作 1〜30）でも、箱・線・番号の決まりを守る', async () => {
  const sources = await fixtureSources();
  let seed = 20261225;
  const random = limit => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * limit); };
  let badges = 0, crossed = 0, mergedBadges = 0, mergedCrossed = 0, returns = 0;
  for (let round = 0; round < 150; round += 1) {
    const screens = Array.from({ length: 1 + random(14) }, (_, index) => `画面${String.fromCharCode(65 + index)}`);
    const rows = [];
    if (random(4) > 0) rows.push(['開く', '（はじめ）', screens[0], '—', '—']);
    const count = 1 + random(Math.min(30, screens.length * 3));
    for (let index = 0; index < count; index += 1) rows.push([`操作 ${index + 1}`, screens[random(screens.length)], screens[random(screens.length)], '—', '—']);
    const model = parseRequirementSet(withScreenRows(sources, rows));
    const figure = renderRequirementFigures(model).find(entry => entry.kind === 'screen-flow');
    const graph = assertGraphShape(figure, rows.map(row => ({ from: row[1], to: row[2] })), `乱数 ${round}`, { crowded: true, merged: true });
    mergedBadges += graph.badges.length; mergedCrossed += graph.crossed; returns += graph.returns;
    // 行きと戻りをまとめない描き方（状態の移り変わりの図と同じ）も、同じ入力で確かめる。
    const plain = assertGraphShape(renderRequirementFigures(model, { mergeReturns: false }).find(entry => entry.kind === 'screen-flow'), rows.map(row => ({ from: row[1], to: row[2] })), `乱数 ${round}（まとめない）`, { crowded: true });
    badges += plain.badges.length; crossed += plain.crossed;
    assert.equal(graph.arrows.length, plain.arrows.length - graph.returns, `乱数 ${round}: まとめた図の線は、行きと戻りの両方がある組の数だけ少ない`);
  }
  // 込み入った図でも、番号の印の下をほかの線が通る所は 1% までに抑える（2026-12-25 の実測は 2,131 個のうち 1 本）。
  assert.ok(badges > 1500 && crossed <= badges * 0.01, `番号の印 ${badges} 個のうち、ほかの線が下を通る物が ${crossed} 本`);
  // まとめた図でも同じ基準（行きと戻りの両方がある組が、乱数の図の中に十分ある事も見る）。
  assert.ok(returns > 100 && mergedBadges > 1300 && mergedCrossed <= mergedBadges * 0.01, `まとめた図: 行きと戻りの組 ${returns}、番号の印 ${mergedBadges} 個のうち、ほかの線が下を通る物が ${mergedCrossed} 本`);
});

test('？n の番号は、前の描き方と同じ順（元の画面ごとにまとめ、（はじめ）からたどった順）で振る。回答用紙の md がこの順を写すので、図の下の一覧が表の順でも変えない', async () => {
  // 表の順は 1・2・3 行目。元の画面でまとめると（はじめ）→ UI-01 の 2 つの行（1・3 行目）→ UI-02 の行（2 行目）。
  const rows = [
    ['一覧を開く', '（はじめ）', 'UI-01', '—', '—'],
    ['一覧へ戻る', 'UI-02', 'UI-01', '—', 'ISS-02'],
    ['行を選ぶ', 'UI-01', 'UI-02', '—', 'ISS-01'],
    ['並べ替える', 'UI-01', 'UI-01', '—', 'ISS-03, ISS-02'],
  ];
  const figure = renderRequirementFigures(parseRequirementSet(withScreenRows(await fixtureSources(), rows))).find(entry => entry.kind === 'screen-flow');
  assert.deepEqual(figure.issues, ['ISS-01', 'ISS-03', 'ISS-02']);
  const drawn = svgText(figure.svg);
  figure.issues.forEach((id, index) => assert.ok(drawn.includes(squeeze(`？${index + 1} ${id}:`)), `凡例の ？${index + 1} が ${id} を指す`));
  // 一覧は表の順のまま（2 行目の印は ？3）。
  assert.ok(drawn.indexOf(squeeze('2.一覧へ戻る')) < drawn.indexOf(squeeze('3.行を選ぶ')));
});

// ---- 行きと戻りを 1 本にまとめる（画面の移り変わりの図だけ） ----

const flowOf = async (rows, options) => renderRequirementFigures(parseRequirementSet(withScreenRows(await fixtureSources(), rows)), options).find(entry => entry.kind === 'screen-flow');
const plainEdges = rows => rows.map(row => ({ from: row[1], to: row[2] }));
const RETURN_NOTE = squeeze('両端に矢じりのある矢印: 2 つの画面の間の行きと戻りの操作を、1 本にまとめています。番号の前の矢印（↓ ↑ → ←）が、その番号の操作で移る向きです。');

test('画面の移り変わりの図: 同じ 2 画面の間の行きと戻りは、両端に矢じりのある 1 本にまとめ、番号は向きの印を付けて両方出す。対が無い図・同じ向きだけの 2 つ・自分に戻る操作は、今までどおり', async () => {
  const scenes = [
    { name: '対が無い', lines: 3, plainLines: 3, returns: 0, labels: ['1', '2', '3'], rows: [
      ['開く', '（はじめ）', '画面A', '—', '—'], ['進む', '画面A', '画面B', '—', '—'], ['進む', '画面B', '画面C', '—', '—'],
    ] },
    { name: '対がある', lines: 2, plainLines: 3, returns: 1, labels: ['1', '↓2 ↑3'], rows: [
      ['開く', '（はじめ）', '画面A', '—', '—'], ['行を選ぶ', '画面A', '画面B', '—', '—'], ['一覧へ戻る', '画面B', '画面A', '—', '—'],
    ] },
    { name: '戻りが表で先', lines: 2, plainLines: 3, returns: 1, labels: ['1', '↑2 ↓3'], rows: [
      ['開く', '（はじめ）', '画面A', '—', '—'], ['一覧へ戻る', '画面B', '画面A', '—', '—'], ['行を選ぶ', '画面A', '画面B', '—', '—'],
    ] },
    { name: '同じ向きに 2 つと戻り', lines: 2, plainLines: 3, returns: 1, labels: ['1', '↓2・3 ↑4・5'], rows: [
      ['開く', '（はじめ）', '画面A', '—', '—'], ['「登録」を押す', '画面A', '画面B', '—', '—'], ['行の「変更」を押す', '画面A', '画面B', '—', '—'],
      ['「保存」を押す', '画面B', '画面A', '—', '—'], ['「やめる」を押す', '画面B', '画面A', '—', '—'],
    ] },
    { name: '同じ向きに 2 つだけ', lines: 2, plainLines: 2, returns: 0, labels: ['1', '2・3'], rows: [
      ['開く', '（はじめ）', '画面A', '—', '—'], ['「登録」を押す', '画面A', '画面B', '—', '—'], ['行の「変更」を押す', '画面A', '画面B', '—', '—'],
    ] },
    { name: '自分に戻る操作と対', lines: 4, plainLines: 5, returns: 1, labels: ['1', '2', '5', '↓3 ↑4'], rows: [
      ['開く', '（はじめ）', '画面A', '—', '—'], ['並べ替える', '画面A', '画面A', '—', '—'], ['行を選ぶ', '画面A', '画面B', '—', '—'],
      ['一覧へ戻る', '画面B', '画面A', '—', '—'], ['計算し直す', '画面B', '画面B', '—', '—'],
    ] },
    { name: '同じ段の 2 画面の対', lines: 3, plainLines: 4, returns: 1, labels: ['1', '2', '→3 ←4'], rows: [
      ['一覧を開く', '（はじめ）', '画面A', '—', '—'], ['集計を開く', '（はじめ）', '画面B', '—', '—'], ['集計へ', '画面A', '画面B', '—', '—'], ['一覧へ', '画面B', '画面A', '—', '—'],
    ] },
  ];
  for (const scene of scenes) {
    const figure = await flowOf(scene.rows);
    const graph = assertGraphShape(figure, plainEdges(scene.rows), scene.name, { merged: true });
    assert.equal(graph.arrows.length, scene.lines, `${scene.name}: 線の本数`);
    assert.equal(graph.returns, scene.returns, `${scene.name}: まとめた組の数`);
    assert.deepEqual(graph.badges.map(badge => badge.label).sort(), [...scene.labels].sort(), `${scene.name}: 番号の印`);
    const drawn = svgText(figure.svg);
    assert.equal(drawn.includes(RETURN_NOTE), scene.returns > 0, `${scene.name}: 両端に矢じりのある矢印の説明は、まとめた矢印がある図にだけ出す`);
    assert.equal(drawn.includes(squeeze('番号が 2 つ以上の矢印: 同じ画面から同じ画面へ移る操作を、1 本にまとめています。')), scene.labels.some(text => text.includes('・')), `${scene.name}: 同じ向きをまとめた説明`);
    // 図の下の一覧は表の順のまま（全部の操作が、番号・操作・どこから → どこへ の形で 1 回ずつ）。
    scene.rows.forEach((row, index) => {
      const entry = squeeze(`${index + 1}.${row[0]}${row[1]}→${row[2]}`);
      assert.equal(drawn.split(entry).length - 1, 1, `${scene.name}: 図の下の ${index + 1} 行目「${entry}」が 1 回でない`);
    });
    // まとめない描き方では、向きごとに 1 本（戻りの矢じりも、向きの印も、説明も無い）。
    const plain = await flowOf(scene.rows, { mergeReturns: false });
    const before = assertGraphShape(plain, plainEdges(scene.rows), `${scene.name}（まとめない）`);
    assert.equal(before.arrows.length, scene.plainLines, `${scene.name}: まとめない時の線の本数`);
    assert.ok(!svgText(plain.svg).includes(RETURN_NOTE) && before.badges.every(badge => badge.parts.every(part => part.mark === '')));
  }
});

test('画面の移り変わりの図: 片方の向きだけに未決がある対をまとめても、？n は図の下の一覧のその行にだけ付き、？n の番号と凡例はまとめない時と同じ', async () => {
  const rows = [
    ['一覧を開く', '（はじめ）', 'UI-01', '—', '—'],
    ['行を選ぶ', 'UI-01', 'UI-02', '—', '—'],
    ['一覧へ戻る', 'UI-02', 'UI-01', '—', 'ISS-01'],
  ];
  const figure = await flowOf(rows), plain = await flowOf(rows, { mergeReturns: false });
  const model = parseRequirementSet(withScreenRows(await fixtureSources(), rows));
  const graph = assertGraphShape(figure, screenEdges(model, rows), '片方が未決', { merged: true });
  assert.equal(graph.arrows.length, 2);
  assert.deepEqual(graph.badges.map(badge => badge.label).sort(), ['1', '↓2 ↑3']);
  assert.deepEqual(figure.issues, ['ISS-01']);
  assert.deepEqual(figure.issues, plain.issues);
  assert.deepEqual(figure.sourceTexts, plain.sourceTexts);
  assert.deepEqual(figure.legendTexts, plain.legendTexts);
  // ？1 の印は 1 つで、一覧の 3 行目（「3.」の行）の高さにある。2 行目には無い。
  const marks = graph.texts.filter(text => text.text === '？1');
  assert.equal(marks.length, 1);
  const rowY = number => graph.texts.find(text => text.text === `${number}.`).y;
  assert.ok(Math.abs(marks[0].y - rowY(3)) <= 3 && Math.abs(marks[0].y - rowY(2)) > 10, '？1 が一覧の 3 行目に無い');
});

// 画面 15・操作 40: 画面 15 の材料に、戻る操作と、同じ向きの 2 つ目の操作を足した物。
const SCREEN_15_WITH_40 = [
  ...SCREEN_MATERIALS[15],
  ['「一覧へ」を押す', 'UI-08', 'UI-02', '—', '—'],
  ['「一覧へ」を押す', 'UI-10', 'UI-03', '—', '—'],
  ['「戻る」を押す', '設定', 'UI-05', '—', '—'],
  ['「使い方」を押す', 'UI-01', '使い方', '—', '—'],
  ['「メニューへ」を押す', '使い方', 'UI-01', '—', '—'],
  ['「戻る」を押す', '使い方の明細', '使い方', '—', '—'],
  ['「設定」を押す', 'UI-07', '設定', '管理者だけ', '—'],
  ['「戻る」を押す', '設定', 'UI-07', '—', '—'],
  ['「複製」を押す', 'UI-08', 'UI-09', '管理者だけ', 'ISS-43'],
  ['「お知らせ」を押す', 'UI-02', 'UI-04', '—', '—'],
  ['「注文へ」を押す', 'UI-04', 'UI-02', '—', '—'],
  ['「メニューへ」を押す', 'UI-08', 'UI-01', '—', '—'],
];

test('画面の移り変わりの図の線の本数: 行きと戻りをまとめると、画面 3 は 6 → 5 本、材料の画面 10 は 19 → 15 本、画面 15 は 27 → 18 本、画面 15・操作 40 は 38 → 22 本になり、箱・線・番号の決まりは守る', async () => {
  const cases = [
    { name: '画面 3', rows: SCREEN_MATERIALS[3], operations: 8, before: 6, after: 5 },
    { name: '画面 15', rows: SCREEN_MATERIALS[15], operations: 28, before: 27, after: 18 },
    { name: '画面 15・操作 40', rows: SCREEN_15_WITH_40, operations: 40, before: 38, after: 22 },
  ];
  for (const entry of cases) {
    assert.equal(entry.rows.length, entry.operations, `${entry.name}: 材料の操作の数`);
    const model = parseRequirementSet(withScreenRows(await fixtureSources(), entry.rows));
    const edges = screenEdges(model, entry.rows);
    const after = assertGraphShape(renderRequirementFigures(model).find(figure => figure.kind === 'screen-flow'), edges, entry.name, { merged: true });
    const before = assertGraphShape(renderRequirementFigures(model, { mergeReturns: false }).find(figure => figure.kind === 'screen-flow'), edges, `${entry.name}（まとめない）`);
    assert.deepEqual([before.arrows.length, after.arrows.length], [entry.before, entry.after], `${entry.name}: 線の本数（まとめない時、まとめた時）`);
    assert.equal(after.boxes.length, before.boxes.length);
  }
  const edges = screenEdges(baseModel, baseModel.screenTransitions.map(row => [row.action, row.from, row.to]));
  const after = assertGraphShape(baseFigures.find(figure => figure.kind === 'screen-flow'), edges, '材料の画面 10', { merged: true });
  const before = assertGraphShape(renderRequirementFigures(baseModel, { mergeReturns: false }).find(figure => figure.kind === 'screen-flow'), edges, '材料の画面 10（まとめない）');
  assert.deepEqual([before.arrows.length, after.arrows.length], [19, 15]);
});

test('状態の移り変わりの図は、行きと戻りがあってもまとめない（向きごとに 1 本。戻りの矢じりも向きの印も無い）', async () => {
  // 下書き → 受付済み と 受付済み → 下書き の両方がある。
  const figure = renderRequirementFigures(parseRequirementSet(withStateRows(await fixtureSources(), STATE_ROWS))).find(entry => entry.name === '状態-注文の受付.svg');
  const graph = assertGraphShape(figure, STATE_ROWS.map(row => ({ from: row[0], to: row[2] })), '状態 4');
  assert.equal(graph.arrows.length, 7);
  assert.equal(graph.heads.length, 0);
  assert.ok(graph.badges.every(badge => badge.parts.length === 1 && badge.parts[0].mark === ''));
  assert.ok(!svgText(figure.svg).includes(squeeze('両端に矢じりのある矢印')));
});

// ---- 図に写す文を替える口（redact）と、元か先の片方が空欄の印の行 ----

test('redact を渡さない絵は、この口を足す前と同じ（材料の 13 枚の sha256 を固定）。何も替えない redact を渡した絵も同じ SVG', () => {
  const digest = figures => createHash('sha256').update(figures.map(figure => `${figure.name}\n${figure.svg}`).join('\n')).digest('hex');
  // 固定の値は、口を足す前の道具（e2b1f2f4）で同じ材料から作った値。
  assert.equal(baseFigures.length, 13);
  // 画面の移り変わりの図は、その後、行きと戻りを 1 本にまとめる描き方に変わった。まとめない描き方（mergeReturns: false）は、今も同じ値。
  assert.equal(digest(renderRequirementFigures(baseModel, { mergeReturns: false })), 'dcec54e62fa05adb1de332648614a75f4ca916d852ce3974c7a5e1bc05ea48fe');
  const changed = baseFigures.filter((figure, index) => figure.svg !== renderRequirementFigures(baseModel, { mergeReturns: false })[index].svg).map(figure => figure.kind);
  assert.deepEqual(changed, ['screen-flow'], 'まとめる描き方で変わるのは、画面の移り変わりの図だけ');
  for (const figure of baseFigures) assert.ok(!Object.hasOwn(figure, 'redactedTexts'), `${figure.name}: 渡さない時は redactedTexts を持たない`);
  const same = renderRequirementFigures(baseModel, { redact: text => text });
  assert.equal(digest(same), digest(baseFigures));
  for (const figure of same) assert.deepEqual(figure.redactedTexts, []);
});

test('redact: 図に写すセルの文だけが替わる（箱の数・矢印の数・番号は同じ）。凡例の未決の題には当てない。替えた元の文は redactedTexts に残り、sourceTexts は元の文のまま', () => {
  const flow = baseFigures.find(figure => figure.kind === 'screen-flow');
  const target = flow.sourceTexts.find(text => !flow.legendTexts.includes(text) && [...text].length >= 6 && !/（はじめ）/.test(text));
  const drawn = renderRequirementFigures(baseModel, { redact: text => (text === target ? '（答えの後に出ます）' : text) });
  const again = drawn.find(figure => figure.kind === 'screen-flow');
  assert.deepEqual(again.redactedTexts, [target]);
  assert.deepEqual(again.sourceTexts, flow.sourceTexts);
  assert.ok(!svgText(again.svg).includes(squeeze(target)) && svgText(again.svg).includes(squeeze('（答えの後に出ます）')));
  const before = readGraph(flow.svg), after = readGraph(again.svg);
  assert.deepEqual([after.boxes.length, after.arrows.length, after.badges.map(badge => badge.numbers)], [before.boxes.length, before.arrows.length, before.badges.map(badge => badge.numbers)]);
  // 全部のセルを替えても、凡例の題（その人に聞く問いそのもの）は絵に残る。
  const all = renderRequirementFigures(baseModel, { redact: () => '（答えの後に出ます）' });
  let legends = 0;
  for (const figure of all) for (const title of figure.legendTexts) { legends += 1; assert.ok(svgText(figure.svg).includes(squeeze(title)), `${figure.name}: 凡例の題「${title}」`); assert.ok(!figure.redactedTexts.includes(title)); }
  assert.ok(legends > 0, '材料に凡例の題がある');
  assertSafeFigures(all);
});

test('redact: 画面の絵の「・」で切る部品（絞り込み・ボタン・入力・表）は、切る前のセル全体を先に redact に当てる。当たれば部品はその 1 つだけを描き、切った物は写さない。当たらなければ、今までどおり切った 1 つずつを当てる', () => {
  const screens = baseFigures.filter(figure => figure.kind === 'screen' && figure.wholeTexts.some(text => /・/.test(text)));
  assert.ok(screens.length > 0, '材料に、・で切る部品を持つ画面の絵がある');
  for (const figure of baseFigures) assert.ok(Array.isArray(figure.wholeTexts) && figure.wholeTexts.every(text => !figure.legendTexts.includes(text)), figure.name);
  const screen = screens[0];
  const whole = screen.wholeTexts.find(text => /・/.test(text));
  const items = whole.split('・').map(text => text.trim()).filter(Boolean);
  // セル全体に当たる redact: 部品は替えた文 1 つになり、redactedTexts には切る前の全体が入る。
  const drawn = renderRequirementFigures(baseModel, { redact: text => (text === whole ? '（答えの後に出ます）' : text) }).find(figure => figure.name === screen.name);
  assert.ok(drawn.redactedTexts.includes(whole));
  assert.ok(svgText(drawn.svg).includes(squeeze('（答えの後に出ます）')));
  const before = svgText(screen.svg), after = svgText(drawn.svg);
  const gone = items.filter(item => before.split(squeeze(item)).length > after.split(squeeze(item)).length);
  assert.ok(gone.length > 0, `切った物（${items.join('、')}）が絵から減る`);
  assertSafeFigures([drawn]);
  // 切った 1 つにだけ当たる redact: その 1 つだけが替わり、ほかの物は残る（今までどおり）。
  const one = renderRequirementFigures(baseModel, { redact: text => (text === items[0] ? '（答えの後に出ます）' : text) }).find(figure => figure.name === screen.name);
  assert.ok(one.redactedTexts.includes(items[0]) && !one.redactedTexts.includes(whole));
  if (items.length > 1) assert.ok(svgText(one.svg).includes(squeeze(items[1])), '当たらない物は残る');
  // redactWhole を渡すと、切る前のセル全体にはそれだけを当てる（redact は切った 1 つずつに当てる）。
  const split = renderRequirementFigures(baseModel, { redact: text => (text === whole || text === items[0] ? '（答えの後に出ます）' : text), redactWhole: text => text }).find(figure => figure.name === screen.name);
  assert.ok(split.redactedTexts.includes(items[0]) && !split.redactedTexts.includes(whole), '全体は替えず、切った 1 つだけが替わる');
  if (items.length > 1) assert.ok(svgText(split.svg).includes(squeeze(items[1])), '当たらない物は残る');
  const byWhole = renderRequirementFigures(baseModel, { redact: text => text, redactWhole: text => (text === whole ? '（答えの後に出ます）' : text) }).find(figure => figure.name === screen.name);
  assert.ok(byWhole.redactedTexts.includes(whole) && svgText(byWhole.svg).includes(squeeze('（答えの後に出ます）')), 'redactWhole に当たれば部品は 1 つになる');
});

test('元の画面か行き先の画面の片方だけが空欄の印の行: 移り変わりの行に数えず、「未確定」「—」という名前の箱を描かない。操作の文は図の下の一覧の終わりに残り、知らせは出る。その行だけの組は承認が止まる', async () => {
  const sources = await fixtureSources();
  const base = parseRequirementSet(sources);
  const normal = base.screenTransitions.map(row => [row.action, row.from, row.to, row.condition ?? '—', row.columns['未決'] || '—']);
  // ふつうの行の間に、片方だけが空欄の印の行を 2 つ（行き先が「未確定」、元が「—」）。
  const half = [['書きかけの操作を押す', 'UI-06', '未確定', '月を選んだ後だけ', '—'], ['どこかから戻る', '—', 'UI-03', '—', '—']];
  const mixed = parseRequirementSet(withScreenRows(sources, [normal[0], half[0], ...normal.slice(1), half[1]]));
  assert.deepEqual(mixed.screenTransitions.map(row => row.action), base.screenTransitions.map(row => row.action), '移り変わりの行は、足す前と同じ');
  assert.deepEqual(mixed.screenTransitionsOpen.map(row => [row.action, row.openSide]), [['書きかけの操作を押す', 'to'], ['どこかから戻る', 'from']]);
  assert.equal(screenFlowState(mixed).transitions, base.screenTransitions.length);
  assert.equal(screenFlowState(mixed).unknown.length, 2, '知らせ（画面の表の ID でも「（はじめ）」でもない）は今のまま出る');
  const before = readGraph(renderRequirementFigures(base).find(figure => figure.kind === 'screen-flow').svg);
  const figure = renderRequirementFigures(mixed).find(entry => entry.kind === 'screen-flow');
  const graph = readGraph(figure.svg);
  assert.deepEqual(graph.boxes.map(box => box.label).sort(), before.boxes.map(box => box.label).sort(), '箱は、片方が空欄の行を足す前と同じ');
  assert.ok(!graph.boxes.some(box => /未確定|^[—\-–―]$/.test(box.label)), '「未確定」「—」という名前の箱が無い');
  assert.equal(graph.arrows.length, before.arrows.length, '矢印も増えない');
  const drawn = svgText(figure.svg);
  for (const text of ['行き先（または元の画面）がまだ決まっていない操作', '書きかけの操作を押す', 'どこかから戻る', '月を選んだ後だけ', '未確定']) assert.ok(drawn.includes(squeeze(text)), `図の下の一覧に「${text}」が残る`);
  assert.ok(drawn.indexOf(squeeze('行き先（または元の画面）がまだ決まっていない操作')) > drawn.indexOf(squeeze(normal.at(-1)[0])), '一覧の終わりに出す');
  assertSafeFigures([figure]);
  assertNoTruncation(renderRequirementFigures(mixed));

  // その行だけの組: 行の数は 0、図は箱なしで一覧だけ、承認は全部のまとまりで止まる。
  for (const row of [['書きかけ', 'UI-01', '未確定', '—', '—'], ['該当なし（理由）', 'UI-01', '—', '—', '—'], ['入口', '（はじめ）', '未確定', '—', '—']]) {
    const onlySources = withScreenRows(sources, [row]);
    const only = parseRequirementSet(onlySources);
    assert.deepEqual(only.screenTransitions, [], row.join(' | '));
    assert.equal(only.screenTransitionsOpen.length, 1);
    const state = screenFlowState(only);
    assert.deepEqual([state.transitions, state.unknown.length], [0, 1]);
    const flow = renderRequirementFigures(only).find(entry => entry.kind === 'screen-flow');
    assert.ok(flow, '図は出る（操作の文を落とさない）');
    const shape = readGraph(flow.svg);
    assert.deepEqual([shape.boxes.length, shape.arrows.length], [0, 0], '箱も矢印も描かない');
    assert.ok(svgText(flow.svg).includes(squeeze(row[0])) && svgText(flow.svg).includes(squeeze('行き先（または元の画面）がまだ決まっていない操作')));
    for (const unit of only.units) {
      const blockers = approvalBlockers({ model: only, unit: unit.name });
      const screens = state.screens.filter(screen => blockers.screenTransitionsMissing.some(entry => entry.id === screen.id));
      if (blockers.screenTransitionsMissing.length) assert.equal(blockers.canApprove, false, `${unit.name}: 承認は止まる`);
      assert.equal(screens.length, blockers.screenTransitionsMissing.length);
    }
    assert.ok(only.units.some(unit => approvalBlockers({ model: only, unit: unit.name }).screenTransitionsMissing.length > 0), '画面のあるまとまりは止まる');
    const notices = checkRequirements({ files: onlySources, model: only, tier: 3 }).notices.filter(entry => entry.code === 'model-warning');
    assert.ok(notices.some(entry => /^screen-transitions-missing: 画面の移り変わりの表に行が無い/.test(entry.detail)), '行が無い知らせ');
    // 知らせは出る。文は今の動き（箱にせず一覧の終わりに出る・数えない）を言い、「別の画面として描かれる」とは言わない。
    const open = notices.filter(entry => /^screen-transition-unknown-screen/.test(entry.detail));
    assert.equal(open.length, 1, '片方が空欄の行の知らせは出る');
    assert.match(open[0].detail, /片方が空欄の印の行は、移り変わりの行に数えず、図では箱にせずに一覧の終わりに出る。元の画面と行き先の画面を、画面の ID か「（はじめ）」で書く$/);
    assert.ok(!open[0].detail.includes('別の画面として描かれる'));
  }
});
