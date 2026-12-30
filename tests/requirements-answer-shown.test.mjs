// 画面の言葉: 答える人が読む所（頁・回答用紙の md）に、道具の内輪の印・英字の「file」・内輪の言葉を出さない。
// 正本の行・指紋・書き出し・照合に使う文は変えない（見せる時だけ外す）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as weight from '../tools/lib/requirements-weight.mjs';
import { ANSWER_PAGE_SAVE_LABEL } from '../tools/lib/requirements-next-steps.mjs';
import { renderRequirementViews } from '../tools/lib/requirements-views.mjs';
import { baseFiles, issueRow, judge, pageOf } from './helpers/requirements-answer-set.mjs';

const lib = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'lib');
const { INTAKE_QUESTION_MARK, INTAKE_ASPECT_MARK, BRIEF_UNKNOWN_MARK, BRIEF_AMEND_MARK } = weight;
const shown = weight.shownQuestionTitle ?? (text => text);
const TITLES = [
  [`非機能の観点「費用」: 月の費用の上限はいくらですか${INTAKE_ASPECT_MARK}`, '月の費用の上限はいくらですか'],
  [`依頼の目的: 何のために作りますか${INTAKE_QUESTION_MARK}`, '依頼の目的: 何のために作りますか'],
  [`どうなっていれば、うまくいったと言えるか${BRIEF_UNKNOWN_MARK}`, 'どうなっていれば、うまくいったと言えるか'],
  [`「今回やること」に、あなたの直しを入れました。これでよいですか${BRIEF_AMEND_MARK}`, '「今回やること」に、あなたの直しを入れました。これでよいですか'],
  ['印の無い、ふつうの問い（補足つき）', '印の無い、ふつうの問い（補足つき）'],
];

test('見せる時の題: 先頭の「非機能の観点「X」: 」と、終わりの道具の印を外す。印の無い題と、途中の括弧は変えない', () => {
  for (const [title, expected] of TITLES) assert.equal(shown(title), expected);
  assert.equal(shown(`途中に${INTAKE_ASPECT_MARK}がある題`), `途中に${INTAKE_ASPECT_MARK}がある題`);
});

test('回答の画面のデータと回答用紙の md は、問いの題を印を外して見せる。正本の行の題は変えない', () => {
  const issues = TITLES.map(([title], index) => issueRow({ id: `ISS-0${index + 1}`, title }));
  const judged = judge(baseFiles({ issues }));
  const page = pageOf(judged, '依頼した人');
  assert.deepEqual(page.data.qs.map(question => question.text), TITLES.map(([, expected]) => expected));
  const sheet = renderRequirementViews(judged.sources, judged.options).get(page.sheet.sheet);
  for (const mark of [INTAKE_QUESTION_MARK, INTAKE_ASPECT_MARK, BRIEF_UNKNOWN_MARK, BRIEF_AMEND_MARK, '非機能の観点「費用」: ']) assert.ok(!sheet.includes(mark), `回答用紙の md に「${mark}」が出ない`);
  assert.deepEqual(judged.model.issues.map(issue => issue.title), TITLES.map(([title]) => title));
});

test('画面に出る文に、英字の「file」と、内輪の言葉（正本）を出さない', async () => {
  assert.equal(ANSWER_PAGE_SAVE_LABEL, '答えをファイルに保存する');
  const html = await readFile(join(lib, 'requirements-answer-page.html'), 'utf8');
  const board = await readFile(join(lib, 'requirements-answer-board.js'), 'utf8');
  const page = await readFile(join(lib, 'requirements-answer-page.js'), 'utf8');
  // 画面に出る文 = 注釈でない行の、かな・漢字を含む文字の定数。
  const literals = source => source.split('\n').filter(line => !/^\s*(\/\/|\*|<!--)/.test(line)).flatMap(line => line.match(/'[^'\n]*[ぁ-んァ-ヶ一-龥][^'\n]*'/g) ?? []);
  for (const [name, source] of [['頁の雛形', html], ['board の出す側', board], ['頁の中身', page]]) {
    for (const literal of literals(source)) {
      assert.doesNotMatch(literal, /file/i, `${name}: ${literal}`);
      assert.doesNotMatch(literal, /正本/, `${name}: ${literal}`);
    }
  }
  assert.match(html, new RegExp(`saveLabel: '${ANSWER_PAGE_SAVE_LABEL}'`));
  assert.match(html, /saveNote: 'ファイルの方が確実です/);
});

// ---- 見せる物の無い段は、段の並びに出さない ----
const { runAnswerPage } = await import('./helpers/fake-dom.mjs');
function opened(judged, person) {
  const page = pageOf(judged, person);
  const html = renderRequirementViews(judged.sources, judged.options).get(page.sheet.page);
  const dom = runAnswerPage(html);
  const nav = dom.findAll(dom.document.getElementById('nav'), node => node.tagName === 'button').map(node => node.textContent);
  return { data: page.data, dom, nav, names: nav.map(text => text.replace(/^\d+\. /, '')) };
}

test('見せる物の無い段（絵・たどる画面・AI が足したこと・図・次に聞くこと）は段の並びに出さず、番号を詰める。出す物のある段は今までどおり', () => {
  const judged = judge(baseFiles({ issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか' })] }));
  const { data, nav, names } = opened(judged, '依頼した人');
  // 材料の確かめ: この人には、絵・たどる画面・印の行が無い。
  assert.deepEqual([data.figs.length, data.edges.length, data.reqs.length + data.ai.length], [0, 0, 0]);
  for (const name of ['絵で確かめる', '画面をたどる', 'AI が足したこと']) assert.ok(!names.includes(name), `${name} を出さない（${names.join('／')}）`);
  assert.equal(names.includes('図で全体を見る'), (data.refs ?? []).length > 0);
  assert.ok(names.includes('はじめに') && names.includes('答えてほしいこと') && names.includes('書き出す'));
  assert.deepEqual(nav.map(text => Number(/^(\d+)\. /.exec(text)[1])), nav.map((_, index) => index + 1), '番号は 1 から詰める');
  // 印の行のある人には「AI が足したこと」が出る。
  const withRows = judge(baseFiles({ issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか' })], rules: [['訂正には理由を書く', 'BR-01', 'AI の提案', '提案']] }));
  assert.ok(opened(withRows, '依頼した人').names.includes('AI が足したこと'));
});

test('段が無くなっても、書く欄（絵全体について・ほかに気づいたこと）は残り、「書き出す」の前の段に移る。書いた文は今までどおり書き出される', () => {
  const judged = judge(baseFiles({ issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか' })] }));
  const { dom, names } = opened(judged, '依頼した人');
  const areas = dom.findAll(dom.document.body, node => node.tagName === 'textarea');
  const figure = areas.find(node => /絵全体について/.test(node.getAttribute('placeholder') ?? ''));
  const other = areas.find(node => /どこにも書かれていない仕事/.test(node.getAttribute('placeholder') ?? ''));
  assert.ok(figure && other, '2 つの欄がある');
  // 欄のある段は、段の並びに出ている段（「書き出す」の 1 つ前）。
  const sectionOf = node => { let current = node; while (current && current.tagName !== 'section') current = current.parentNode; return current; };
  const before = names[names.indexOf('書き出す') - 1];
  const SECTION_IDS = { はじめに: 's-intro', 図で全体を見る: 's-refs', 絵で確かめる: 's-figs', 画面をたどる: 's-walk', 答えてほしいこと: 's-qs', 'AI が足したこと': 's-ai', '次に聞くこと・言葉': 's-next' };
  assert.equal(sectionOf(figure).getAttribute('id'), SECTION_IDS[before]);
  assert.equal(sectionOf(other).getAttribute('id'), SECTION_IDS[before]);
  figure.value = '承認の流れの絵が足りない'; figure.dispatch('input');
  other.value = '月末は締めの後に直せない'; other.dispatch('input');
  dom.byText(dom.document.getElementById('nav'), 'button', '書き出す').click();
  const json = dom.findAll(dom.document.getElementById('s-out'), node => node.tagName === 'textarea').map(node => node.value).find(value => /^\s*\{/.test(value));
  const exported = JSON.parse(json);
  assert.deepEqual([exported.figureNote, exported.other], ['承認の流れの絵が足りない', '月末は締めの後に直せない']);
});

// ---- 骨子の直しの問い: 困ることを、前・後・足した物・消した物に分けて見せる ----
const markedParts = weight.markedParts ?? (() => ({ lead: '', parts: [] }));
const AMEND_TITLE = `「今回やること」に、あなたの直しを入れました。これでよいですか${BRIEF_AMEND_MARK}`;
const amendTrouble = (before, after) => `あなたが見ていない文のまま作ると、作る物がずれる【前】${before}【後】${after}【足した物】週次の集計【消した物】（なし）`;
const withTrouble = (row, trouble) => row.replace('決まらないと作れない', trouble);
function amendSet({ before = '月次の集計を出す', after = '月次と週次の集計を出す' } = {}) {
  return judge(baseFiles({ issues: [
    withTrouble(issueRow({ id: 'ISS-01', title: AMEND_TITLE, candidates: 'A: 後のとおり B: 前のまま' }), amendTrouble(before, after)),
    withTrouble(issueRow({ id: 'ISS-02', title: '誰が承認しますか' }), amendTrouble(before, after)),
    withTrouble(issueRow({ id: 'ISS-03', title: '今の決まりのままでよいですか' }), '決まりがずれる【今の決まり】訂正には理由を書く【足した決まり】（なし）'),
    issueRow({ id: 'ISS-04', title: 'いつまでに要りますか' }),
  ] }));
}

test('【名前】値 の並びの文を、前置きと、名前と値の並びに分ける（印の名前は決め打ちにしない）', () => {
  assert.deepEqual(markedParts('前置き【前】A【後】B【別の名前】（なし）'), { lead: '前置き', parts: [{ name: '前', value: 'A' }, { name: '後', value: 'B' }, { name: '別の名前', value: '（なし）' }] });
  assert.deepEqual(markedParts('印の無い文'), { lead: '印の無い文', parts: [] });
});

test('困ることに【名前】値の並びがある問いは、その順に、別の行で見せる（頁・回答用紙の md。題の印には頼らない）。足した物・消した物は字と記号で分かる。並びの無い問いは 1 行のまま', () => {
  const judged = amendSet();
  const page = pageOf(judged, '依頼した人');
  const [amend, plain, other, none] = ['ISS-01', 'ISS-02', 'ISS-03', 'ISS-04'].map(id => page.data.qs.find(question => question.id === id));
  assert.deepEqual((amend.troubleParts ?? []).map(part => [part.name, part.value]), [['前', '月次の集計を出す'], ['後', '月次と週次の集計を出す'], ['足した物', '週次の集計'], ['消した物', '（なし）']]);
  assert.deepEqual((plain.troubleParts ?? []).map(part => part.name), ['前', '後', '足した物', '消した物'], '題に印の無い問いも、並びがあれば分ける');
  assert.deepEqual((other.troubleParts ?? []).map(part => [part.name, part.value]), [['今の決まり', '訂正には理由を書く'], ['足した決まり', '（なし）']], '名前は決め打ちにしない');
  assert.equal(none.troubleParts, undefined, '並びの無い問いは分けない');
  const views = renderRequirementViews(judged.sources, judged.options);
  const lines = views.get(page.sheet.sheet).split('\n');
  const at = lines.findIndex(line => /^\s+- 前: 月次の集計を出す$/.test(line));
  assert.ok(at > 0, '回答用紙の md に「前」の行がある');
  assert.deepEqual(lines.slice(at, at + 4).map(line => line.trim()), ['- 前: 月次の集計を出す', '- 後: 月次と週次の集計を出す', '- 足した物: 週次の集計', '- 消した物: （なし）']);
  assert.equal(lines.filter(line => /^\s+- 前: /.test(line)).length, 2);
  assert.ok(lines.some(line => line.trim() === '- 今の決まり: 訂正には理由を書く'));
  assert.ok(lines.includes('- 決めないと困ること: 決まらないと作れない'), '並びの無い問いの md は 1 行のまま');
  const dom = runAnswerPage(views.get(page.sheet.page));
  dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと').click();
  const rows = dom.findAll(dom.document.getElementById('s-qs'), node => node.className === 'part').map(node => node.textContent);
  assert.equal(rows.length, 4, `4 つの行に分かれる（${rows.join('／')}）`);
  assert.deepEqual(rows.map(text => /^[＋−]? ?([^:]+): /.exec(text)?.[1]), ['前', '後', '足した物', '消した物']);
  assert.match(rows[2], /^＋ 足した物: 週次の集計$/);
  assert.match(rows[3], /^− 消した物: （なし）$/);
  // 記号を付けるのは、名前が「足した物」「消した物」の時だけ（「足した決まり」には付けない）。
  const draw = id => { while (!dom.find(dom.document.getElementById('s-qs'), node => node.className === 'tag id' && node.textContent === id)) dom.byText(dom.document.getElementById('s-qs'), 'button', '次の問い').click(); return dom.findAll(dom.document.getElementById('s-qs'), node => node.className === 'part').map(node => node.textContent); };
  assert.deepEqual(draw('ISS-03'), ['今の決まり: 訂正には理由を書く', '足した決まり: （なし）']);
  assert.deepEqual(draw('ISS-04'), []);
});

test('困ることを分けて見せる問い（【名前】値の並びがある問い）と骨子の直しの問いは、問いごとの指紋に困ることの文が入る（値を書き換えると指紋が変わる）。ふつうの問いの指紋は、困ることを変えても変わらない', () => {
  const prints = (value, plain) => pageOf(judge(baseFiles({ issues: [
    withTrouble(issueRow({ id: 'ISS-01', title: AMEND_TITLE, candidates: 'A: 後のとおり B: 前のまま' }), amendTrouble('月次の集計を出す', value)),
    withTrouble(issueRow({ id: 'ISS-02', title: '今の決まりは今回もこのままでよいですか' }), `前の決まりのまま作ってしまう【権限】${value}`),
    withTrouble(issueRow({ id: 'ISS-03', title: '誰が承認しますか' }), plain),
    withTrouble(issueRow({ id: 'ISS-04', title: `印だけがあり、並びの無い問い${BRIEF_AMEND_MARK}` }), plain),
  ] })), '依頼した人').data.prints.qs;
  const first = prints('経理だけが見る', '決まらないと作れない');
  const second = prints('全員が見る', '決まらないと、後で作り直す');
  assert.notEqual(first['ISS-01'], second['ISS-01'], '骨子の直しの問い');
  assert.notEqual(first['ISS-02'], second['ISS-02'], '題に印が無く、並びのある問い');
  assert.equal(first['ISS-03'], second['ISS-03'], 'ふつうの問いの指紋は変わらない');
  assert.notEqual(first['ISS-04'], second['ISS-04'], '骨子の直しの問いは、並びが無くても入る（今までどおり）');
});

test('長い英数字が続く値でも、分けた行・問いの見出し・候補がはみ出さないよう、頁の CSS が折り返しを決めている', async () => {
  const css = await readFile(join(lib, 'requirements-answer-page.css'), 'utf8');
  // 折り返しを決めている全部の決まりの、掛かる相手（名前のボタンの .btn も、長い名前で切れないように入る）。
  const covered = [...css.matchAll(/([^{}]*)\{[^{}]*overflow-wrap:\s*anywhere[^{}]*\}/g)].map(rule => rule[1]).join(',');
  for (const selector of ['.part', 'h3', 'label.opt', '.btn']) assert.ok(covered.includes(selector), `${selector} に掛かる`);
});

test('2 件目からの依頼の「今の決まり」の問い（題に印が無く、困ることが【観点】値の並び）も、観点ごとの行に分けて見せる。記号は付けない', () => {
  const trouble = '今回だけ違う決まりにしたい時に、前の決まりのまま作ってしまう【権限】経理だけが見る【機密と出力】社外に出さない【保持と削除】まだ決まっていない（ISS-07）';
  const judged = judge(baseFiles({ issues: [withTrouble(issueRow({ id: 'ISS-01', title: '今の決まり（権限は「経理だけが見る」など）のままでよいですか' }), trouble)] }));
  const page = pageOf(judged, '依頼した人');
  assert.equal(page.data.qs[0].troubleLead, '今回だけ違う決まりにしたい時に、前の決まりのまま作ってしまう');
  assert.deepEqual(page.data.qs[0].troubleParts, [{ name: '権限', value: '経理だけが見る' }, { name: '機密と出力', value: '社外に出さない' }, { name: '保持と削除', value: 'まだ決まっていない（ISS-07）' }]);
  const views = renderRequirementViews(judged.sources, judged.options);
  const dom = runAnswerPage(views.get(page.sheet.page));
  dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと').click();
  assert.deepEqual(dom.findAll(dom.document.getElementById('s-qs'), node => node.className === 'part').map(node => node.textContent),
    ['権限: 経理だけが見る', '機密と出力: 社外に出さない', '保持と削除: まだ決まっていない（ISS-07）']);
  const lines = views.get(page.sheet.sheet).split('\n').map(line => line.trim());
  const at = lines.indexOf('- 権限: 経理だけが見る');
  assert.deepEqual(lines.slice(at, at + 3), ['- 権限: 経理だけが見る', '- 機密と出力: 社外に出さない', '- 保持と削除: まだ決まっていない（ISS-07）']);
});

test('承認の 1 枚（md・html）の「まだ答えの無い問い」の表は、題を印を外して見せる。ID は残す', () => {
  const judged = judge(baseFiles({ issues: [
    issueRow({ id: 'ISS-01', title: `非機能の観点「費用」: 月の費用の上限はいくらですか${INTAKE_ASPECT_MARK}` }),
    issueRow({ id: 'ISS-02', title: `どうなっていれば、うまくいったと言えるか${BRIEF_UNKNOWN_MARK}` }),
    issueRow({ id: 'ISS-03', title: AMEND_TITLE }),
    issueRow({ id: 'ISS-04', title: `依頼の目的: 何のために作りますか${INTAKE_QUESTION_MARK}` })] }));
  const views = renderRequirementViews(judged.sources, judged.options);
  const names = [...views.keys()].filter(name => name.startsWith('承認の1枚-'));
  assert.ok(names.some(name => name.endsWith('.md')) && names.some(name => name.endsWith('.html')), names.join('、'));
  for (const name of names) {
    const text = views.get(name);
    for (const mark of [INTAKE_QUESTION_MARK, INTAKE_ASPECT_MARK, BRIEF_UNKNOWN_MARK, BRIEF_AMEND_MARK, '非機能の観点「費用」: ']) assert.ok(!text.includes(mark), `${name} に「${mark}」が出ない`);
    for (const shownText of ['月の費用の上限はいくらですか', 'どうなっていれば、うまくいったと言えるか', 'ISS-01', 'ISS-04']) assert.ok(text.includes(shownText), `${name} に「${shownText}」がある`);
  }
});

test('まとまりの割り当ても注記も無い人の「はじめに」には、「主に読むまとまり」の行を出さない。割り当てか注記のある人には今までどおり出す', () => {
  const people = [['依頼した人', '依頼した本人', '訂正'], ['情報システムの田中さん', 'データの中身を答える人', '—']];
  const judged = judge(baseFiles({ answerers: people, issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか' }), issueRow({ id: 'ISS-02', title: 'どの表を読みますか', answerer: '情報システムの田中さん' })] }));
  const views = renderRequirementViews(judged.sources, judged.options);
  const none = pageOf(judged, '情報システムの田中さん');
  const some = pageOf(judged, '依頼した人');
  assert.ok(!views.get(none.sheet.sheet).includes('主に読むまとまり'), '回答用紙の md');
  assert.ok(!views.get(none.sheet.page).includes('主に読むまとまり'), '頁');
  assert.ok(views.get(some.sheet.sheet).includes('主に読むまとまり: 訂正'));
  assert.ok(views.get(some.sheet.page).includes('主に読むまとまり: 訂正'));
});
