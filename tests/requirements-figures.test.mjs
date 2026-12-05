// 要件の正本から絵（SVG）を作る道具（tools/lib/requirements-figures.mjs）の試験。
// 試験の材料は tests/fixtures/requirements-v3/（架空の商品管理アプリの正本の組）。材料は読むだけで、書き換えは写しの文字列で行う。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIGURE_KINDS, SCREEN_TABLE_ROW_LIMIT, assertSafeFigures, assertSafeSvg, isOpenIssue, renderRequirementFigures, textUnits, wrapText } from '../tools/lib/requirements-figures.mjs';
import { parseRequirementSet, readRequirementSet } from '../tools/lib/requirements-model.mjs';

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
