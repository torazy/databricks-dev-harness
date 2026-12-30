// 回答の画面（file の控え。tools/lib/requirements-answer-page.html から tools/lib/requirements-views.mjs が作る HTML 1 枚）の試験。
// 試験の材料（tests/fixtures/requirements-v3/）から画面を作り、画面の script を偽の DOM（tests/helpers/fake-dom.mjs）の上で
// node:vm で動かして、部品の状態（選ばれているか・使えるか）と書き出しの文字を確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { namedAnswerers } from '../tools/lib/requirements-checks.mjs';
import { readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { ANSWER_PAGE_ASSETS, listApprovalSheets, renderAnswerPageData, renderRequirementViews } from '../tools/lib/requirements-views.mjs';
import { runAnswerPage, runAnswerScript } from './helpers/fake-dom.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = await readRequirementSources(join(repository, 'tests/fixtures/requirements-v3'));
const VIEWS = renderRequirementViews(SOURCES, { tier: 3 });
const RECORD = JSON.parse(VIEWS.get('作った記録.json'));
const pageData = page => JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(page)[1]);

// 画面を動かし、節を移る・問いを選ぶ・書き出しを読む小道具を返す。
function open(person, edit = null) {
  const page = edit ? withData(VIEWS.get(`回答-${person}.html`), edit) : VIEWS.get(`回答-${person}.html`);
  const data = pageData(page);
  const dom = runAnswerPage(page);
  const { document, find, findAll, byText } = dom;
  const nav = document.getElementById('nav');
  const go = title => { const button = byText(nav, 'button', title); assert.ok(button, `${title} の節へ移るボタンがある`); button.click(); };
  const questions = document.getElementById('s-qs');
  const card = () => find(questions, node => node.tagName === 'div' && node.classList.contains('card'));
  const openQuestion = n => {
    go('答えてほしいこと');
    const chip = find(questions, node => node.tagName === 'button' && new RegExp(`^問 ${n}(?: |$)`).test(node.textContent));
    assert.ok(chip, `問 ${n} のボタンがある`);
    chip.click();
    return card();
  };
  const radios = () => findAll(card(), node => node.tagName === 'input' && node.type === 'radio');
  const radio = value => radios().find(node => node.value === value);
  const button = text => byText(card(), 'button', text);
  const exported = () => {
    go('書き出す');
    const out = document.getElementById('s-out');
    const area = find(out, node => node.tagName === 'textarea');
    const list = find(out, node => node.getAttribute('id') === 'unconfirmed');
    return { text: area.value, items: list ? list.children.map(item => item.textContent) : [] };
  };
  return { page, data, dom, document, go, openQuestion, card, radios, radio, button, exported };
}

test('回答の画面は外の資源を読まない（CSP の meta があり、http の参照は SVG の xmlns だけ、外の字体・外の script が 0）', () => {
  for (const sheet of RECORD.answerSheets) {
    const page = VIEWS.get(sheet.page);
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(page);
    assert.ok(csp, `${sheet.page} に CSP の meta がある`);
    assert.match(csp[1], /default-src 'none'/);
    assert.ok(!/connect-src|font-src|img-src|https?:/.test(csp[1]), `${sheet.page} の CSP は外を許さない`);
    const references = [...page.matchAll(/https?:\/\/[^\s"'<>)]*/g)].map(match => match[0]).filter(url => url !== 'http://www.w3.org/2000/svg');
    assert.deepEqual(references, [], `${sheet.page} の http の参照は xmlns の値だけ`);
    assert.ok(!/@font-face|@import|<link\b/i.test(page), `${sheet.page} に外の字体・外の読み込みが無い`);
    assert.ok(![...page.matchAll(/<script\b([^>]*)>/g)].some(match => /\bsrc\s*=/.test(match[1])), `${sheet.page} に外の script が無い`);
    assert.equal((page.match(/<script\b/g) ?? []).length, 2, `${sheet.page} の script はデータと画面の 2 つだけ`);
  }
});

test('重い問いは選ばれた状態で始まらず、AI の見立ては答えを選ぶまで使えない。選ぶと使え、最初の答えと同じか違うかが出る', () => {
  // 倉庫担当: 見立てに記号のある重い未決と、記号の無い重い未決（ISS-02）がある。
  const screen = open('倉庫担当');
  const heavy = screen.data.qs.filter(question => question.heavy);
  assert.ok(heavy.length >= 2);
  for (const question of heavy) {
    screen.openQuestion(question.n);
    assert.ok(screen.radios().length >= 3, `問 ${question.n} に選択肢がある`);
    assert.deepEqual(screen.radios().filter(node => node.checked).map(node => node.value), [], `問 ${question.n} は何も選ばれていない`);
    for (const value of ['free', 'unknown', 'ask']) assert.ok(screen.radio(value), `問 ${question.n} に ${value} が同じ並びにある`);
    assert.ok(!screen.radio('rec'), '重い問いに「AI のおすすめでよい」は無い');
    const see = screen.button('AI の見立てを見る');
    assert.ok(see && see.disabled, `問 ${question.n} の見立ては答えを選ぶまで使えない`);
    see.click();
    assert.ok(!/AI の見立て: /.test(screen.card().textContent), '使えない間に押しても見立ては出ない');
  }
  const labelled = heavy.find(question => question.ai && question.ai.label);
  const unlabelled = heavy.find(question => question.id === 'ISS-02');
  assert.ok(labelled, '見立てに記号のある重い問いがある');
  assert.ok(unlabelled && unlabelled.ai && unlabelled.ai.label === null, 'ISS-02 は仮の答えに記号が無い（今の書き方）');
  // 見立てと同じ記号を選ぶ → 同じと出る。
  screen.openQuestion(labelled.n);
  screen.radio(labelled.ai.label).click();
  assert.equal(screen.radio(labelled.ai.label).checked, true);
  assert.equal(screen.button('AI の見立てを見る').disabled, false, '答えを選ぶと見立てが使える');
  screen.button('AI の見立てを見る').click();
  assert.match(screen.card().textContent, /AI の見立て: /);
  assert.match(screen.card().textContent, /最初の答えと同じです。/);
  // 別の記号を選んでから見る → 違うと出る。
  const other = labelled.cands.find(choice => choice.label !== labelled.ai.label);
  const second = open('倉庫担当');
  second.openQuestion(labelled.n);
  second.radio(other.label).click();
  second.button('AI の見立てを見る').click();
  assert.match(second.card().textContent, new RegExp(`最初の答え（${other.label}）と違います。`));
  // 見立てを見た後に変えると、変えたことが書き出しに残る。
  second.radio(labelled.ai.label).click();
  assert.match(second.exported().text, new RegExp(`${labelled.id}: ${labelled.ai.label}.*AI の見立てを見た後に変えた（最初: ${other.label}）`));
});

test('軽い問いの「AI のおすすめでよい」は、おすすめを見るまで選べない', () => {
  const screen = open('IT');
  const light = screen.data.qs.find(question => !question.heavy && question.rec);
  assert.ok(light, 'IT の画面に、おすすめのある軽い問いがある');
  screen.openQuestion(light.n);
  assert.deepEqual(screen.radios().filter(node => node.checked).map(node => node.value), [], '軽い問いも選ばれた状態で始まらない');
  assert.equal(screen.radio('rec').disabled, true, 'おすすめを見る前は選べない');
  screen.radio('rec').click();
  assert.equal(screen.radio('rec').checked, false, '使えない間に押しても選ばれない');
  screen.button('おすすめを見る').click();
  assert.equal(screen.radio('rec').disabled, false, 'おすすめを見た後は選べる');
  assert.match(screen.card().textContent, new RegExp(`AI のおすすめ: ${light.rec.slice(0, 10).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  screen.radio('rec').click();
  assert.equal(screen.radio('rec').checked, true);
});

test('答えの無い問い・書き込みの無い絵・印の無い行・伏せた行は、書き出しに「確かめていない」として並ぶ（伏せた行は ID だけ）', () => {
  const screen = open('倉庫担当');
  const sheet = RECORD.answerSheets.find(entry => entry.answerer === '倉庫担当');
  assert.ok(sheet.hidden.length > 0 && screen.data.figs.length > 0, '倉庫担当の画面に伏せた行と絵がある');
  // 問 1 だけ答える。
  const first = screen.data.qs[0];
  // （重い問いの「分からない」は、続きの問いを選び終えるまで答えた事に数えないので、候補を選んで答える。）
  const picked = first.cands.find(choice => !/下に書く）$/.test(choice.text));
  assert.ok(picked, '問 1 に、選ぶだけで答えになる候補がある');
  screen.openQuestion(first.n);
  screen.radio(picked.label).click();
  const { text, items } = screen.exported();
  assert.match(text, /^【要件の回答】倉庫担当（/);
  assert.match(text, new RegExp(`^問 ${first.n}(?: ◆)? ${first.id}: ${picked.label}$`, 'm'));
  for (const question of screen.data.qs.slice(1)) {
    assert.match(text, new RegExp(`^問 ${question.n}(?: ◆)? ${question.id}: （未回答 = 確かめていない）$`, 'm'), question.id);
    // 一覧の問いは、内輪の番号でなく、問いの番号と短い題で出す。
    assert.ok(items.some(item => item.startsWith(`問 ${question.n} `) && item.includes('確かめていない') && !item.includes(question.id)), `問 ${question.n}（${question.id}）が確かめていないの一覧にある`);
  }
  assert.ok(!items.some(item => item.startsWith(`問 ${first.n} `) || item.startsWith(`問 ${first.n}:`)), '答えた問いは確かめていないに入らない');
  for (const line of screen.data.ai.filter(entry => entry.markable)) {
    assert.match(text, new RegExp(`^${line.id}(?: ◆)?: （印なし = 確かめていない）$`, 'm'), line.id);
  }
  for (const id of sheet.hidden) {
    assert.match(text, new RegExp(`^${id}(?: ◆)?: 確かめていない（答えの後に確かめる）$`, 'm'), id);
    assert.ok(items.some(item => item.startsWith(id) && item.includes('確かめていない（答えの後に確かめる）')), `${id} が確かめていないの一覧にある`);
  }
  for (const figure of screen.data.figs) {
    assert.ok(text.includes(`${figure.title}: （書き込みなし = 確かめていない）`), figure.title);
    assert.ok(items.some(item => item.startsWith(`絵 ${figure.n}:`)), `絵 ${figure.n} が確かめていないの一覧にある`);
  }
  assert.match(text, /^確かめていない \d+ 件: /m);
});

// 開き方の判定（共有の JS の中の純粋な関数）を、文字から取り出して単独で動かす。
function openWayJudge() {
  const source = /^function losesAnswersOnClose\(protocol\) \{[\s\S]*?^\}/m.exec(ANSWER_PAGE_ASSETS.script);
  assert.ok(source, '共有の JS に、開き方の判定の関数 losesAnswersOnClose(protocol) がある');
  return vm.runInNewContext(`(${source[0]})`);
}
const OPEN_WAY_NOTICE = 'この開き方では、閉じると答えが残りません。Edge か Chrome で開いてください';

test('開き方の判定: file:・http:・https: は答えが残る開き方、ほかの番地（アプリの中のブラウザーの claude-preview-page: など）は残らない開き方。番地が読めない時は知らせない', () => {
  const loses = openWayJudge();
  for (const protocol of ['file:', 'http:', 'https:', 'FILE:', 'Https:']) assert.equal(loses(protocol), false, `${protocol} は残る`);
  for (const protocol of ['claude-preview-page:', 'data:', 'blob:', 'about:', 'vscode-webview:', 'content:']) assert.equal(loses(protocol), true, `${protocol} は残らない`);
  for (const protocol of [undefined, null, '', 0, {}]) assert.equal(loses(protocol), false, `${String(protocol)} は判定できないので知らせない`);
});

test('閉じると答えが残らない開き方の時だけ、「はじめに」の一番上に知らせと開くファイルの名前を出す（file・http・https では出さない）', () => {
  const page = VIEWS.get('回答-倉庫担当.html');
  const introOf = protocol => runAnswerPage(page, protocol === undefined ? {} : { location: { protocol } }).document.getElementById('s-intro');
  for (const protocol of ['file:', 'http:', 'https:', undefined]) {
    assert.ok(!introOf(protocol).textContent.includes('閉じると答えが残りません'), `${protocol} では知らせを出さない`);
    assert.match(introOf(protocol).textContent, /同じブラウザーで開き直せば続きから答えられます/, `${protocol} では続きから答えられると言う`);
  }
  for (const protocol of ['claude-preview-page:', 'data:']) {
    const intro = introOf(protocol);
    const first = intro.children[0];
    assert.ok(first.textContent.includes(OPEN_WAY_NOTICE), `${protocol} では節の一番上の部品が知らせ`);
    assert.ok(first.textContent.includes('回答-倉庫担当.html'), '開くファイルの名前を出す');
    assert.doesNotMatch(intro.textContent, /同じブラウザーで開き直せば続きから答えられます/, '残らない開き方では、続きから答えられると言わない');
  }
});

test('残らない開き方の知らせは board の頁（共有の JS を http で動かす形）でも、http・https なら出ない', () => {
  for (const protocol of ['http:', 'https:']) {
    const screen = openBoardLike('倉庫担当', { location: { protocol } });
    assert.ok(!screen.document.getElementById('s-intro').textContent.includes('閉じると答えが残りません'));
  }
});

// 期待を変えた理由: 頁はファイルが届いたかを知れないので、「保存しました」と言い切らず、確かめる所と無い時の手を出す。
test('書き出す頁に、書き出しの JSON をそのまま写せる読み取り専用の欄があり、答えを変えるたびに変わる。保存のボタンは届いたと言い切らず、ファイル名・確かめる場所・無い時の手を出す', () => {
  const screen = open('倉庫担当');
  screen.go('書き出す');
  const out = screen.document.getElementById('s-out');
  const area = screen.document.getElementById('export-json');
  assert.ok(area && area.tagName === 'textarea', '書き出しの JSON の欄がある');
  assert.equal(area.getAttribute('readonly'), 'readonly', '欄は読み取り専用');
  assert.match(out.textContent, /ボタンでファイルを保存できない時/);
  assert.match(out.textContent, /この欄の文字をすべて選んで写し、そのままファイル.*にして AI に渡して/);
  const before = JSON.parse(area.value);
  assert.equal(before.format, 'requirements-answer/1');
  assert.equal(before.person, '倉庫担当');
  assert.equal(before.version, screen.data.version);
  const first = screen.data.qs[0];
  assert.equal(before.questions[0].choice, null);
  // 問いの答えを変えると、書き出す頁を開き直さなくても同じ欄が変わる。
  screen.openQuestion(first.n);
  screen.radio('unknown').click();
  const after = JSON.parse(area.value);
  assert.equal(after.questions[0].id, first.id);
  assert.equal(after.questions[0].choice, 'unknown', '欄の JSON に答えが入る');
  assert.notEqual(area.value, JSON.stringify(before, null, 1));
  // 保存のボタン: ファイル名と確かめる場所、無い時の手（文字を写す）を出す。届いたとは言わない。
  screen.go('書き出す');
  const save = screen.dom.byText(screen.document.getElementById('s-out'), 'button', '答えをファイルに保存する');
  save.click();
  const name = `回答-倉庫担当-${screen.data.version}.json`;
  const shown = screen.document.getElementById('s-out').textContent;
  assert.ok(shown.includes(`書き出しました。ダウンロードの場所に ${name} があるか確かめてください。`), '書き出した事と、確かめる場所・ファイル名が出る');
  assert.match(shown, /無い時は、「文字を写す」を押して/, '無い時の手が同じ所に出る');
  assert.doesNotMatch(shown, /保存しました/, '届いたと言い切らない');
});

test('伏せた重い行（◆）は、書き出しの counts と画面の頭の数で重い側（印の無い ◆ の前提）に数え、確かめていない軽い行に数えない', () => {
  const people = RECORD.answerSheets.map(sheet => sheet.answerer);
  const person = people.find(name => pageData(VIEWS.get(`回答-${name}.html`)).ai.some(line => line.hidden && line.heavy));
  assert.ok(person, '伏せた重い行のある画面がある');
  const screen = open(person);
  const hiddenHeavy = screen.data.ai.filter(line => line.hidden && line.heavy).length;
  const markable = screen.data.reqs.concat(screen.data.ai).filter(line => line.markable);
  const heavyMarkable = markable.filter(line => line.heavy).length;
  const lightMarkable = markable.filter(line => !line.heavy).length;
  screen.go('書き出す');
  const counts = JSON.parse(screen.document.getElementById('export-json').value).counts;
  assert.equal(counts.unmarkedHeavy, heavyMarkable + hiddenHeavy, '印の無い ◆ の前提に伏せた ◆ を含める');
  assert.equal(counts.unconfirmedLight, lightMarkable, '確かめていない軽い行は印の付けられる軽い行だけ');
  const status = screen.document.getElementById('status').textContent;
  assert.ok(status.includes(`答えの後に確かめる ◆ の前提 ${hiddenHeavy}`), status);
  assert.ok(status.includes(`確かめていない軽い行 ${lightMarkable}`), status);
});

test('画面の文字に中の値（ask・free・unknown・rec・start）が単独で出ない（見立ての「最初の答え」・たどった道は人の言葉と画面の名前）', () => {
  const screen = open('倉庫担当');
  // 重い問いで「ほかの人に聞く」を選んでから見立てを見る（見立てに記号がある問い）。
  const labelled = screen.data.qs.find(question => question.heavy && question.ai && question.ai.label);
  screen.openQuestion(labelled.n);
  screen.radio('ask').click();
  screen.button('AI の見立てを見る').click();
  assert.match(screen.card().textContent, /最初の答え（ほかの人に聞く）と違います。/);
  // 別の重い問いで「どれでもない・直して書く」、もう 1 つで「分からない」を選んでから見る。
  const others = screen.data.qs.filter(question => question.heavy && question.ai && question.ai.label && question.id !== labelled.id);
  assert.ok(others.length >= 2, '見立てに記号のある重い問いが 3 つ以上ある');
  for (const [question, value, word] of [[others[0], 'free', 'どれでもない・直して書く'], [others[1], 'unknown', '分からない']]) {
    screen.openQuestion(question.n);
    screen.radio(value).click();
    screen.button('AI の見立てを見る').click();
    assert.ok(screen.card().textContent.includes(`最初の答え（${word}）と違います。`), `${question.id} の最初の答えは「${word}」`);
  }
  // 画面をたどって道を残す。
  screen.go('画面をたどる');
  const walk = screen.document.getElementById('s-walk');
  const step = screen.dom.find(walk, node => node.tagName === 'button' && node.textContent.includes(' → '));
  assert.ok(step, 'たどる操作のボタンがある');
  step.click();
  screen.dom.byText(walk, 'button', 'この道を残して最初から').click();
  assert.match(walk.textContent, /残した道: （はじめ）→/);
  // 書き出す頁と写す文字のたどった道も（はじめ）と画面の名前。
  const { text } = screen.exported();
  const walkLines = text.split('\n').filter(line => line.startsWith('たどった道: '));
  assert.equal(walkLines.length, 1);
  assert.match(walkLines[0], /^たどった道: （はじめ） → (?!UI-)\S/, '始まりは（はじめ）、次は UI の ID ではなく画面の名前');
  const names = walkLines[0].slice('たどった道: '.length).split(' → ');
  assert.ok(walk.textContent.includes(`残した道: ${names.join('→')}`), 'たどる頁と同じ画面の名前');
  // 画面に出る文字（要素の文字。SVG の中・script・JSON の欄・属性・ID は除く）に中の値が単独で出ない。
  const visible = [];
  const collect = node => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) visible.push(child.textContent);
      else if (!['svg', 'script', 'template'].includes(child.tagName) && child.getAttribute('id') !== 'export-json') collect(child);
    }
  };
  for (const id of ['status', 'nav', 's-intro', 's-refs', 's-figs', 's-walk', 's-qs', 's-ai', 's-next', 's-out']) {
    // 節を順に開いて、その時の文字を集める（書き出す頁は開いた時に作る）。
    collect(screen.document.getElementById(id));
  }
  const words = /(?<![A-Za-z_])(?:ask|free|unknown|rec|start)(?![A-Za-z_])/;
  const found = visible.filter(value => words.test(value));
  assert.deepEqual(found, [], '画面の文字に中の値が出ない');
  for (const value of walkLines) assert.doesNotMatch(value, words);
});

test('上の段の「答えてほしいこと」を押すと、まだ答えていない最初の問い（全部答えていれば問 1）を出す', () => {
  const screen = open('倉庫担当');
  const qs = screen.data.qs;
  assert.ok(qs.length >= 3);
  const heading = () => screen.dom.find(screen.card(), node => node.tagName === 'h3').textContent;
  // 問 1 に答え、問 3 を見たまま別の節へ移ってから戻る → 問 2。
  screen.openQuestion(qs[0].n);
  screen.radio('unknown').click();
  screen.openQuestion(qs[2].n);
  assert.match(heading(), new RegExp(`^問 ${qs[2].n}\\. `));
  screen.go('AI が足したこと');
  screen.go('答えてほしいこと');
  assert.match(heading(), new RegExp(`^問 ${qs[1].n}\\. `), 'まだ答えていない最初の問い');
  // 全部答えると問 1。
  for (const question of qs) {
    screen.openQuestion(question.n);
    if (!screen.radios().some(node => node.checked)) screen.radio('unknown').click();
  }
  screen.openQuestion(qs[qs.length - 1].n);
  screen.go('書き出す');
  screen.go('答えてほしいこと');
  assert.match(heading(), new RegExp(`^問 ${qs[0].n}\\. `), '全部答えていれば問 1');
});

test('絵に書き込むと、その絵は確かめていないの一覧から外れる', () => {
  const screen = open('倉庫担当');
  screen.go('絵で確かめる');
  const figures = screen.document.getElementById('s-figs');
  const area = screen.dom.find(figures, node => node.tagName === 'textarea' && /^絵 1 で/.test(node.getAttribute('placeholder') ?? ''));
  assert.ok(area, '絵 1 の書き込み欄がある');
  area.value = '無し';
  area.dispatch('input');
  const { text, items } = screen.exported();
  assert.ok(!items.some(item => item.startsWith('絵 1:')), '書き込んだ絵 1 は確かめていないに入らない');
  assert.ok(text.includes(`${screen.data.figs[0].title}: 無し`));
});

test('控えの画面は共有の JS・CSS（requirements-answer-page.js・.css）から作り、共有の JS は board の画面の JS と同じ禁止に合う。style 属性を使わない', () => {
  const { script, style } = ANSWER_PAGE_ASSETS;
  assert.ok(script.length > 1000 && style.length > 100, '共有の JS と CSS がある');
  for (const sheet of RECORD.answerSheets) {
    const page = VIEWS.get(sheet.page);
    assert.equal(page.split(script).length - 1, 1, `${sheet.page} に共有の JS がそのまま 1 回入る`);
    assert.equal(page.split(style).length - 1, 1, `${sheet.page} に共有の CSS がそのまま 1 回入る`);
    assert.equal((page.match(/<style\b/g) ?? []).length, 1, `${sheet.page} の style は 1 つ`);
    assert.ok(page.indexOf('window.RequirementsAnswerAdapter =') < page.indexOf(script), 'file の出す側は共有の JS の前に置く');
    assert.doesNotMatch(page, /\sstyle\s*=/i, `${sheet.page} に style 属性が無い`);
    assert.doesNotMatch(page, /@@(?:TITLE|FIGS|DATA|STYLE|SCRIPT)@@/, `${sheet.page} に差し込みの印が残らない`);
  }
  // 共有の JS: inline の script の外へ出る札・差し込みの印・HTML として入れる書き方・on 性質への代入・外への URL を書かない。
  for (const pattern of [/<\/?script/i, /@@/, /\bconfirm\(/, /\bprompt\(/, /\balert\(/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\.on[a-z]+\s*=/, /setAttribute\(\s*['"]on/i, /\beval\(/, /new Function/, /https?:\/\//, /\sstyle\s*:/]) {
    assert.ok(!pattern.test(script), String(pattern));
  }
  assert.match(script, /window\[NAME\]/);
  assert.match(script, /'RequirementsAnswerAdapter'/, '出す側のグローバル名は 1 つ');
  assert.doesNotMatch(style, /@import|url\(|<\/?style/i);
});

// 書き出す物は、書き出す時に画面に見えている物と同じ（見えなくなった補足・聞く人を書き出しに残さない）。
test('補足を書いた印 ？ を ○ に変える（補足の欄が消える）と書き出しの note も空。× の補足のまま印を外しても空。もう一度 ？ にすると補足の欄は空', () => {
  const screen = open('倉庫担当');
  const line = screen.data.ai.find(entry => entry.markable);
  assert.ok(line, '印を付けられる行がある');
  screen.go('AI が足したこと');
  const section = screen.document.getElementById('s-ai');
  const rowNode = () => screen.dom.find(section, node => node.tagName === 'div' && node.classList.contains('row') && screen.dom.find(node, child => child.tagName === 'span' && child.textContent === line.id));
  const press = mark => screen.dom.find(rowNode(), node => node.tagName === 'button' && node.textContent === mark).click();
  const noteInput = () => screen.dom.find(rowNode(), node => node.tagName === 'input' && node.type === 'text');
  const exportedMark = () => { screen.go('書き出す'); const value = JSON.parse(screen.document.getElementById('export-json').value).marks.find(entry => entry.id === line.id); screen.go('AI が足したこと'); return value; };
  press('？');
  noteInput().value = '在庫を引き当てる時期が分からない';
  noteInput().dispatch('input');
  assert.equal(exportedMark().note, '在庫を引き当てる時期が分からない', '？ の補足は書き出しに入る');
  press('○');
  assert.equal(noteInput(), null, '○ では補足の欄が消える');
  assert.deepEqual(exportedMark(), { id: line.id, heavy: line.heavy, mark: '○', note: '' }, '○ に変えると書き出しの note も空');
  screen.go('書き出す');
  assert.ok(!screen.document.getElementById('s-out').textContent.includes('在庫を引き当てる時期が分からない') && !screen.dom.find(screen.document.getElementById('s-out'), node => node.tagName === 'textarea').value.includes('在庫を引き当てる時期'), '写す文字にも残らない');
  screen.go('AI が足したこと');
  press('？');
  assert.equal(noteInput().value, '', 'もう一度 ？ にしても前の補足は戻らない（見えない値を持たない）');
  press('×');
  noteInput().value = '違う';
  noteInput().dispatch('input');
  press('×');
  assert.deepEqual(exportedMark(), { id: line.id, heavy: line.heavy, mark: null, note: '' }, '印を外すと note も空');
});

test('「ほかに聞く」の聞く人は、ほかの答えに変える・答えを取り消すと（欄が消えると）書き出しにも残らない', () => {
  const screen = open('倉庫担当');
  const question = screen.data.qs[0];
  const exportedQuestion = () => { const { text } = screen.exported(); const value = JSON.parse(screen.document.getElementById('export-json').value).questions.find(entry => entry.id === question.id); return { text, value }; };
  screen.openQuestion(question.n);
  screen.radio('ask').click();
  const who = screen.dom.find(screen.card(), node => node.tagName === 'input' && node.type === 'text');
  who.value = '倉庫の責任者';
  who.dispatch('input');
  assert.equal(exportedQuestion().value.who, '倉庫の責任者');
  screen.openQuestion(question.n);
  screen.radio('unknown').click();
  assert.equal(screen.dom.find(screen.card(), node => node.tagName === 'input' && node.type === 'text'), null, '聞く人の欄が消える');
  let result = exportedQuestion();
  assert.equal(result.value.who, '', '聞く人は書き出しに残らない');
  assert.ok(!result.text.includes('倉庫の責任者'), '写す文字にも残らない');
  // もう一度「ほかに聞く」にして書き、答えを取り消す。
  screen.openQuestion(question.n);
  screen.radio('ask').click();
  const again = screen.dom.find(screen.card(), node => node.tagName === 'input' && node.type === 'text');
  assert.equal(again.value, '', '前の聞く人は戻らない');
  again.value = '事務所';
  again.dispatch('input');
  screen.openQuestion(question.n);
  screen.button('答えを取り消す').click();
  result = exportedQuestion();
  assert.deepEqual([result.value.choice, result.value.who], [null, ''], '取り消すと聞く人も残らない');
});

// 画面に描いた文字（データの script と絵の template の中は除く）。
function screenText(document) {
  const parts = [];
  const walk = node => { for (const child of node.childNodes) { if (child.nodeType === 3) parts.push(child.textContent); else if (!['script', 'template'].includes(child.tagName)) walk(child); } };
  walk(document.body);
  return parts.join('\n');
}

// 答えの後に出す伏せた行:伏せた行は、結ぶ重い問いのすべてに答えが入るまで画面に文も印も出さず、入ると同じ画面に出す。
test('伏せた行（file の道）: 答える前と、結ぶ重い問いの一部だけに答えた時は文も印のボタンも描かず、全部に答えると出て印を付けられ、書き出しの marks・sawAi・firstChoice に入る。答えを取り消すとまた伏せて印を消す', () => {
  const screen = open('依頼者');
  const row = screen.data.ai.find(entry => entry.id === 'BR-09');
  assert.ok(row && row.hidden && !row.markable && row.heavy, '材料の依頼者の BR-09 は伏せた重い行');
  assert.deepEqual(row.after, ['EX-18', 'ISS-01'], 'BR-09 は EX-18 と ISS-01 の答えの後に出す（材料。変わったら試験の前提を見直す）');
  assert.equal(typeof row.rowText, 'string', 'file の道のデータには答えの後に出す文がある');
  const name = row.rowText.split(' — 出どころ: ')[0];
  const aiSection = () => screen.document.getElementById('s-ai');
  const rowNode = () => screen.dom.find(aiSection(), node => node.tagName === 'div' && node.classList.contains('row') && screen.dom.find(node, child => child.tagName === 'span' && child.textContent === 'BR-09'));
  const markButtons = () => screen.dom.findAll(rowNode(), node => node.tagName === 'button' && ['○', '×', '？'].includes(node.textContent));
  const exportJson = () => { screen.go('書き出す'); return JSON.parse(screen.document.getElementById('export-json').value); };
  const question = id => screen.data.qs.find(entry => entry.id === id);
  const choose = id => { const q = question(id); screen.openQuestion(q.n); const value = q.cands[0]?.label ?? 'unknown'; screen.radio(value).click(); return value; };
  const hiddenHeavyBefore = screen.data.ai.filter(entry => entry.hidden && entry.heavy).length;
  // 答える前: 画面の文字に文が無く、印のボタンも無い。
  screen.go('AI が足したこと');
  assert.ok(!screenText(screen.document).includes(name), '答える前は画面に伏せた文が無い');
  assert.ok(rowNode().textContent.includes('答えの後に書きます'), '答える前は「答えの後に書きます」');
  assert.equal(markButtons().length, 0, '答える前は印のボタンが無い');
  // 一部（EX-18）だけ答えた時も出ない。
  const first18 = choose('EX-18');
  screen.go('AI が足したこと');
  assert.ok(!screenText(screen.document).includes(name), '一部だけ答えた時も画面に伏せた文が無い');
  assert.equal(markButtons().length, 0, '一部だけ答えた時も印のボタンが無い');
  let exported = exportJson();
  assert.ok(!exported.marks.some(mark => mark.id === 'BR-09'), '出す前は書き出しの marks に入らない');
  assert.ok(exported.unconfirmed.some(item => item.kind === 'hidden' && item.id === 'BR-09'));
  assert.ok(!screenText(screen.document).includes(name), '書き出す頁にも伏せた文が無い');
  // 全部（ISS-01）に答えると出て、印を付けられる。
  const first01 = choose('ISS-01');
  assert.ok(screen.button('AI の見立てを見る'), '問いのカードは見立てを押すまで出さない（ボタンを残す）');
  screen.go('AI が足したこと');
  assert.ok(screenText(screen.document).includes(name), '全部に答えると画面に文が出る');
  assert.equal(markButtons().length, 3, '印のボタンが出る');
  markButtons().find(node => node.textContent === '○').click();
  exported = exportJson();
  const mark = exported.marks.find(entry => entry.id === 'BR-09');
  assert.deepEqual(mark, { id: 'BR-09', heavy: true, mark: '○', note: '' }, '出した行の印が書き出しの marks に入る');
  const markableCount = screen.data.ai.filter(entry => entry.markable).length;
  // EX-18 と ISS-01 に答えて出る行（after がその 2 つの中だけの伏せた行。材料では BR-09 と BR-16）。
  const openedRows = screen.data.ai.filter(entry => entry.hidden && Array.isArray(entry.after) && entry.after.every(id => ['EX-18', 'ISS-01'].includes(id)));
  assert.deepEqual(exported.marks.slice(markableCount).map(entry => entry.id), openedRows.map(entry => entry.id), '出した行の印は印の付けられる行の後ろに、データの並びで入る');
  assert.ok(!exported.unconfirmed.some(item => item.id === 'BR-09'), '印を付けた出した行は確かめていないに入らない');
  for (const [id, value] of [['EX-18', first18], ['ISS-01', first01]]) {
    const entry = exported.questions.find(item => item.id === id);
    assert.deepEqual([entry.choice, entry.sawAi, entry.firstChoice, entry.changedAfterAi], [value, true, value, false], `${id} は見立てを見たことになり、最初の答えは出した時の答え`);
  }
  // 頭の数: 出した ◆ は印を付けられる重い行として数え（BR-09 は印あり）、伏せた ◆ の数から外す。
  const openedHeavy = openedRows.filter(entry => entry.heavy).length;
  const heavyMarkable = screen.data.ai.filter(entry => entry.markable && entry.heavy).length;
  assert.equal(exported.counts.unmarkedHeavy, heavyMarkable + openedHeavy - 1 + (hiddenHeavyBefore - openedHeavy), '出した ◆ は印を付けられる重い行として数える');
  const status = screen.document.getElementById('status').textContent;
  assert.ok(status.includes(`答えの後に確かめる ◆ の前提 ${hiddenHeavyBefore - openedHeavy}`), status);
  assert.ok(status.includes(`◆ の前提の印 1 / ${heavyMarkable + openedHeavy}`), status);
  // 答えを取り消す（ISS-01 を未回答に戻す）と、また伏せて印を消す。
  screen.openQuestion(question('ISS-01').n);
  screen.button('答えを取り消す').click();
  screen.go('AI が足したこと');
  assert.ok(!screenText(screen.document).includes(name), '取り消すと画面から文が消える');
  assert.equal(markButtons().length, 0, '取り消すと印のボタンが消える');
  exported = exportJson();
  assert.ok(!exported.marks.some(entry => entry.id === 'BR-09'), '取り消すと書き出しの marks から外れる');
  assert.ok(exported.unconfirmed.some(item => item.kind === 'hidden' && item.id === 'BR-09'));
  // もう一度答えると出るが、前の印は消えている。
  choose('ISS-01');
  exported = exportJson();
  assert.deepEqual(exported.marks.find(entry => entry.id === 'BR-09'), { id: 'BR-09', heavy: true, mark: null, note: '' }, '出し直した行の印は消えている');
});

test('伏せた行の文は、回答用紙の md と、まだ承認できない承認の 1 枚には出ない（答えの後に出す文を持つ行も）', () => {
  const data = pageData(VIEWS.get('回答-依頼者.html'));
  const rows = data.ai.filter(entry => entry.hidden && typeof entry.rowText === 'string');
  assert.ok(rows.length > 0);
  const md = VIEWS.get(RECORD.answerSheets.find(entry => entry.answerer === '依頼者').sheet);
  const approvals = listApprovalSheets(SOURCES, { tier: 3 }).filter(entry => !entry.canApprove).flatMap(entry => [entry.md, entry.html]);
  assert.ok(approvals.length > 0, '材料にまだ承認できない承認の 1 枚がある');
  for (const row of rows) {
    const name = row.rowText.split(' — 出どころ: ')[0];
    assert.ok(!md.includes(name), `回答用紙の md に ${row.id} の文が無い`);
    for (const key of approvals) assert.ok(!VIEWS.get(key).includes(name), `${key} に ${row.id} の文が無い`);
  }
});

// board の回答の頁のように、見立てを埋めないデータと、呼ばれた順を記録する出す側で共有の JS を動かす。
function openBoardLike(person, globals = {}) {
  const board = renderAnswerPageData(SOURCES, { tier: 3, person });
  const calls = { reveal: [], save: [] };
  const dom = runAnswerScript({
    script: ANSWER_PAGE_ASSETS.script,
    adapter: document => ({
      load: done => done(board.data),
      figure: n => { const image = document.createElement('img'); image.setAttribute('src', `/answer/fig/${board.data.figs.find(figure => String(figure.n) === String(n))?.name}`); return image; },
      reveal: (question, choice, done) => { calls.reveal.push({ id: question.id, choice, keys: Object.keys(question) }); done(board.reveals[question.id]); },
      saveLabel: 'board に送る',
      saveNote: 'board が受けて取り込みます。',
      save: (json, name, report) => { calls.save.push({ json, name }); report('　送りました。'); },
    }),
    globals,
  });
  const { document, find, findAll, byText } = dom;
  const nav = document.getElementById('nav');
  const go = title => byText(nav, 'button', title).click();
  const questions = document.getElementById('s-qs');
  const card = () => find(questions, node => node.tagName === 'div' && node.classList.contains('card'));
  const openQuestion = n => { go('答えてほしいこと'); find(questions, node => node.tagName === 'button' && new RegExp(`^問 ${n}(?: |$)`).test(node.textContent)).click(); return card(); };
  const radio = value => findAll(card(), node => node.tagName === 'input' && node.type === 'radio').find(node => node.value === value);
  const button = text => byText(card(), 'button', text);
  return { board, calls, dom, document, go, card, openQuestion, radio, button };
}

test('共有の JS は出す側から見立てを受ける: 重い問いは答えを選ぶまで reveal を呼ばず、選んだ答えを渡して受けた見立てを出す（データに見立ては無い）', () => {
  const screen = openBoardLike('倉庫担当');
  const labelled = screen.board.data.qs.find(question => question.heavy && screen.board.reveals[question.id].ai?.label);
  assert.ok(labelled, '見立てに記号のある重い問いがある');
  assert.ok(!('ai' in labelled) && labelled.hasAi === true, 'board のデータの問いは ai を持たず hasAi だけ');
  screen.openQuestion(labelled.n);
  screen.button('AI の見立てを見る').click();
  assert.deepEqual(screen.calls.reveal, [], '答えを選ぶまで出す側に見立てを求めない');
  const view = screen.board.reveals[labelled.id].ai;
  const other = labelled.cands.find(choice => choice.label !== view.label);
  screen.radio(other.label).click();
  screen.button('AI の見立てを見る').click();
  assert.equal(screen.calls.reveal.length, 1);
  assert.equal(screen.calls.reveal[0].id, labelled.id);
  assert.equal(screen.calls.reveal[0].choice, other.label, '最初の答えを渡す');
  assert.ok(!screen.calls.reveal[0].keys.includes('ai'), '渡す問いに見立ては無い');
  assert.match(screen.card().textContent, /AI の見立て: /);
  if (view.text) assert.ok(screen.card().textContent.includes(view.text), '受けた見立ての理由を出す');
  assert.ok(screen.card().textContent.includes(`最初の答え（${other.label}）と違います。`));
  // 見た後に変えても、出す側にもう一度は求めない。書き出しは save に渡り、最初の答えと見たことが入る。
  screen.radio(view.label).click();
  assert.equal(screen.calls.reveal.length, 1);
  screen.go('書き出す');
  screen.dom.byText(screen.document.getElementById('s-out'), 'button', 'board に送る').click();
  assert.equal(screen.calls.save.length, 1);
  const sent = JSON.parse(screen.calls.save[0].json);
  const item = sent.questions.find(question => question.id === labelled.id);
  assert.deepEqual([item.choice, item.firstChoice, item.sawAi, item.changedAfterAi], [view.label, other.label, true, true]);
  assert.equal(screen.calls.save[0].name, `回答-倉庫担当-${screen.board.version}.json`);
  assert.match(screen.document.getElementById('s-out').textContent, /送りました。/);
  assert.match(screen.document.getElementById('s-out').textContent, /board が受けて取り込みます。/);
});

test('共有の JS: 軽い問いは hasRec で「おすすめでよい」を置き、おすすめを受けるまで選べない。絵は出す側の要素を使う', () => {
  const screen = openBoardLike('IT');
  const light = screen.board.data.qs.find(question => !question.heavy && question.hasRec);
  assert.ok(light && !('rec' in light), 'IT の board のデータに、おすすめのある軽い問いがあり、rec の文は無い');
  screen.openQuestion(light.n);
  assert.equal(screen.radio('rec').disabled, true);
  screen.button('おすすめを見る').click();
  assert.deepEqual(screen.calls.reveal.map(call => call.id), [light.id]);
  assert.equal(screen.radio('rec').disabled, false);
  assert.ok(screen.card().textContent.includes(`AI のおすすめ: ${screen.board.reveals[light.id].rec}`));
  const warehouse = openBoardLike('倉庫担当');
  warehouse.go('絵で確かめる');
  const images = warehouse.dom.findAll(warehouse.document.getElementById('s-figs'), node => node.tagName === 'img');
  assert.ok(images.length >= warehouse.board.data.figs.length, '絵は出す側の img');
  assert.ok(images.every(image => /^\/answer\/fig\/.+\.svg$/.test(image.getAttribute('src'))));
});

// 回答の画面の止め: AI が埋める物が共有の文書に残る時、board の頁のデータは準備中（問い・印の行が無い）で、共有の画面の JS は
// 件数と人が AI に伝える 1 文だけを出し、節の移りのボタン・書き出しの口を作らない。
test('回答の画面の止め: 準備中の頁のデータでは、共有の画面の JS が問い・書き出しの口を作らず、件数と人が AI に伝える 1 文だけを出す', () => {
  const person = RECORD.answerSheets[0].answerer;
  const shared = SOURCES.map(source => {
    if (source.path !== '21-機能と画面.md') return source;
    const line = source.text.split('\n').find(entry => entry.startsWith('| ') && entry.includes('| FN-01 |'));
    return { ...source, text: source.text.replace(line, `${line}\n| ${Array(line.split('|').length - 2).fill('未確定').join(' | ')} |`) };
  });
  const board = renderAnswerPageData(shared, { tier: 3, person });
  assert.ok(board.data.preparing, '準備中のデータ');
  const saved = [];
  const dom = runAnswerScript({
    script: ANSWER_PAGE_ASSETS.script,
    adapter: () => ({ load: done => done(board.data), figure: () => null, reveal: () => {}, saveLabel: '送る', saveNote: '', save: json => saved.push(json) }),
  });
  const { document, findAll } = dom;
  assert.match(document.getElementById('h1').textContent, /（準備中）$/);
  const intro = document.getElementById('s-intro').textContent;
  assert.match(intro, /AI が埋める物が \d+ 件残っている/);
  assert.ok(intro.includes('雛形を埋めて回答の画面を作り直してください'));
  assert.equal(findAll(document.getElementById('nav'), node => node.tagName === 'button').length, 0, '節の移りのボタンを作らない');
  for (const id of ['s-qs', 's-ai', 's-out']) assert.equal(document.getElementById(id).textContent, '', `${id} は空`);
  assert.deepEqual(saved, []);
});

// ---- 図で全体を見る（答えなくてよい） ----

test('図で全体を見る: 上の段に節があり、絵が 0 枚の人にも業務の今とこれから・画面の移り変わりの図が出る。書き込みの欄は無く、書き出しの「確かめていない」と絵の数に入らない', () => {
  const screen = open('IT');
  assert.deepEqual(screen.data.figs, [], '材料の IT は、絵で確かめる絵が 0 枚');
  const shown = screen.data.refs;
  assert.ok(shown.length >= 3);
  const before = screen.exported();
  screen.go('図で全体を見る');
  const section = screen.document.getElementById('s-refs');
  assert.ok(section.classList.contains('on'), '節が開く');
  assert.match(section.textContent, /図で全体を見る（答えなくてよい）/);
  assert.match(section.textContent, /AI の案で、見ても承認にはなりません。ここは答えなくて構いません。/);
  const drawn = screen.dom.findAll(section, node => node.tagName === 'svg').map(node => node.getAttribute('data-source'));
  assert.deepEqual(drawn, shown.map(figure => `fig-${figure.n}`), '参考の図を、頁の中の絵から順に出す');
  for (const title of ['今とこれから', '画面の移り変わり']) assert.ok(screen.dom.byText(section, 'h3', title), `${title} の図の題がある`);
  assert.equal(screen.dom.findAll(section, node => ['textarea', 'input', 'button'].includes(node.tagName)).length, 0, '答える部品を置かない');
  // 書き出しは変わらない（絵の行も、確かめていないの一覧も増えない）。
  const after = screen.exported();
  assert.deepEqual(after, before);
  assert.ok(!after.items.some(item => item.startsWith('絵 ')), '参考の図は「書き込みなし = 確かめていない」に数えない');
  assert.doesNotMatch(after.text, /今とこれから|画面の移り変わり/);
});

test('図で全体を見る: まだ伏せている行の文を写したセルのある図も絵として出し、節の冒頭に、替えた所と見られる時（「答えてほしいこと」に答えて AI が取り込んだ後の画面）を言う 1 文を出す（画面の文字に伏せた文が出ない）。替えた所が無い頁には出さない', () => {
  // 今とこれからの表の関連の列を外し（絵がどのまとまりにも結ばない）、経理に伏せている行の名前をセルに書いた材料。
  const replaceOnce = (sources, path, from, to) => sources.map(source => {
    if (source.path !== path) return source;
    assert.equal(source.text.split(from).length - 1, 1, `${path} に「${from}」がちょうど 1 か所ある`);
    return { path, text: source.text.replace(from, to) };
  });
  const unlinked = replaceOnce(SOURCES, '20-業務フロー.md', '| 業務 | 今（Excel と電話） | これから | 関連 | 未決 |', '| 業務 | 今（Excel と電話） | これから | 理由 | 未決 |');
  const hiddenId = JSON.parse(renderRequirementViews(unlinked, { tier: 3 }).get('作った記録.json')).answerSheets.find(sheet => sheet.answerer === '経理').hidden[0];
  assert.ok(hiddenId, '経理に伏せた行がある');
  // 伏せた行の名前（正本の定義の行の先頭の列）。
  const text = SOURCES.flatMap(source => source.text.split('\n')).find(line => line.startsWith('| ') && line.includes(`| ${hiddenId} |`)).split('|')[1].trim();
  assert.ok([...text].length >= 6, `伏せた行の名前: ${text}`);
  const views = renderRequirementViews(replaceOnce(unlinked, '20-業務フロー.md', '管理者が Excel の商品表を直す（仮定）', text), { tier: 3 });
  const page = views.get('回答-経理.html');
  const data = pageData(page);
  const entry = data.refs.find(figure => figure.name === '業務-今とこれから.svg');
  assert.ok(Number.isInteger(entry.n) && !Object.hasOwn(entry, 'withheld'), '図ごと隠さない');
  const dom = runAnswerPage(page);
  dom.byText(dom.document.getElementById('nav'), 'button', '図で全体を見る').click();
  const section = dom.document.getElementById('s-refs');
  const card = dom.findAll(section, node => node.tagName === 'div' && node.classList.contains('card')).find(node => node.textContent.includes('今とこれから'));
  assert.ok(card, '図のカードがある');
  assert.equal(data.refsNote, '「（答えの後に出ます）」の所は、「答えてほしいこと」に答えて AI が取り込んだ後の画面で見られます');
  assert.ok(section.textContent.includes(data.refsNote), '節の冒頭に 1 文が出る');
  assert.ok(section.textContent.indexOf(data.refsNote) < section.textContent.indexOf('今とこれから'), '図より前に出る');
  assert.ok(dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと'), '文が言う節が上の段にある');
  assert.ok(!card.textContent.includes('上の問い'), '問いは「上」に無い');
  assert.equal(dom.findAll(card, node => node.tagName === 'svg').length, 1, '絵は出す');
  assert.ok(new RegExp(`<template id="fig-${entry.n}">[\\s\\S]*?（答えの後に出ます）[\\s\\S]*?</template>`).test(page), 'セルの文だけが替わった絵');
  assert.equal(dom.findAll(section, node => node.tagName === 'svg').length, data.refs.length, '参考の図は全部、絵として出る');
  assert.ok(!page.replace(/<script id="data" type="application\/json">[\s\S]*?<\/script>/, '').includes(text), '頁の本文と絵に伏せた文が出ない');
  assert.ok(!section.textContent.includes(text), '節の文字に伏せた文が出ない');
});

test('はじめにの最初のボタン: 自分が確かめる絵が 0 枚で全体の図がある人は「全体の図から始める」で「図で全体を見る」に着く。空の「絵で確かめる」には、絵が無い事と全体の図の場所を書き、「2 枚を並べて比べる」は絵が 2 枚以上の時だけ出す', () => {
  // 絵 0 枚・参考の図あり（保存してある実物の組は、答える人の全員がこの形）。
  const none = open('IT');
  assert.deepEqual(none.data.figs, []);
  assert.ok(none.data.refs.some(figure => Number.isInteger(figure.n)));
  const intro = none.document.getElementById('s-intro');
  assert.equal(none.dom.byText(intro, 'button', '絵から始める'), null, '空の節へ行くボタンは出さない');
  none.dom.byText(intro, 'button', '全体の図から始める').click();
  const refs = none.document.getElementById('s-refs');
  assert.ok(refs.classList.contains('on'), '最初のボタンで「図で全体を見る」が開く');
  assert.ok(none.dom.findAll(refs, node => node.tagName === 'svg').length >= 1, '着いた節に図がある');
  assert.ok(!none.document.getElementById('s-figs').classList.contains('on'));
  const empty = none.document.getElementById('s-figs');
  assert.ok(empty.textContent.includes('あなたが主に確かめる絵はありません。全体の図は「図で全体を見る」にあります。'), empty.textContent);
  assert.equal(none.dom.findAll(empty, node => node.tagName === 'details').length, 0, '絵が 0 枚なら「2 枚を並べて比べる」を出さない');
  // 絵が 2 枚以上の人は今までどおり。
  const some = open('倉庫担当');
  assert.ok(some.data.figs.length >= 2);
  const first = some.document.getElementById('s-intro');
  assert.equal(some.dom.byText(first, 'button', '全体の図から始める'), null);
  some.dom.byText(first, 'button', '絵から始める').click();
  const figs = some.document.getElementById('s-figs');
  assert.ok(figs.classList.contains('on'));
  assert.equal(some.dom.findAll(figs, node => node.tagName === 'details').length, 1);
  assert.ok(!figs.textContent.includes('あなたが主に確かめる絵はありません'));
});

// ---- 「分からない」の続きの問い: 選び終えるまで答えた事に数えない。「よくない」の後は、誰に聞けば分かるかを聞く ----
// 軽い問い（止めない）のある人。
const LIGHT_PERSON = [...VIEWS.keys()].filter(name => /^回答-.*\.html$/.test(name)).map(name => name.slice(3, -5)).find(person => pageData(VIEWS.get(`回答-${person}.html`)).qs.some(question => !question.heavy));
function deferScreen(person, pick, edit = null) {
  const screen = open(person, edit);
  const question = pick(screen.data.qs);
  assert.ok(question, '試す問いがある');
  const done = () => Number(/問い (\d+) \/ /.exec(screen.document.getElementById('status').textContent)[1]);
  const show = () => screen.openQuestion(question.n);
  const defer = (group, value) => screen.dom.find(screen.card(), node => node.tagName === 'input' && node.type === 'radio' && node.getAttribute('name') === `d-${group}-${question.id}` && node.value === String(value));
  const out = () => { const { text, items } = screen.exported(); const value = JSON.parse(screen.document.getElementById('export-json').value).questions.find(entry => entry.id === question.id); show(); return { text, items, value }; };
  show();
  return { screen, question, done, show, defer, out };
}

test('重い問いで「分からない」を選んだ時: 「作り始めてよいか」を選ぶまで、「よい」は いつまで・誰が・扱い の 3 つを選ぶまで、答えた事に数えず、足りない物を文で言う。写す文にも、書き出しと同じ続きの答えが入る', () => {
  const { screen, question, done, defer, out } = deferScreen('倉庫担当', qs => qs.find(entry => entry.heavy));
  const before = done();
  screen.radio('unknown').click();
  assert.equal(done(), before, '「分からない」だけでは数えない');
  assert.ok(screen.card().textContent.includes('下の「決まらないまま作り始めてよいですか」も選んでください'), screen.card().textContent);
  defer('ok', true).click();
  assert.equal(done(), before, '「よい」だけでは数えない');
  assert.ok(screen.card().textContent.includes('いつまで・誰が・それまでの扱いの 3 つを選んでください（空のままだと、答えた事に数えません）'), screen.card().textContent);
  let result = out();
  assert.deepEqual([result.value.choice, Object.hasOwn(result.value, 'defer')], ['unknown', false], 'そろうまでは、ただの「分からない」');
  assert.ok(result.items.some(item => item.includes(`問 ${question.n}`)), `確かめていないの一覧に残る: ${result.items.join(' / ')}`);
  const decider = (screen.data.people ?? [screen.data.person])[0];
  defer('when', '使い始める前').click();
  defer('who', decider).click();
  assert.equal(done(), before, '2 つでは数えない');
  for (const text of ['今のまま消さないで残す', '決まるまで見せない', '決まるまで外へ出さない']) assert.ok(defer('until', text), text);
  defer('until', '決まるまで作らない').click();
  assert.equal(done(), before + 1, '3 つそろうと数える');
  result = out();
  assert.deepEqual(result.value.defer, { ok: true, when: '使い始める前', who: decider, until: '決まるまで作らない' });
  assert.ok(result.text.includes(`決まらないまま作り始めてよい（いつまで: 使い始める前。決める人: ${decider}。それまでの扱い: 決まるまで作らない）`), result.text);
  assert.ok(!result.items.some(item => item.includes(`問 ${question.n} `)), '確かめていないの一覧から外れる');
});

test('重い問いで「分からない」→「よくない（先に決めたい）」を選んだ時: 続けて「では、誰に聞けば分かりますか」を出し、選ぶまで答えた事に数えない。名前を選ぶと「ほかの人に聞く」と同じ形で書き出し、「先に決めたい」が文に残る。「自分で調べて」だけ、同じ人の問いのまま残る', () => {
  const { screen, question, done, defer, out } = deferScreen('倉庫担当', qs => qs.find(entry => entry.heavy));
  const others = (screen.data.people ?? []).filter(name => name !== screen.data.person);
  assert.ok(others.length >= 1, '答える人の表に、ほかの人がいる');
  const before = done();
  screen.radio('unknown').click();
  defer('ok', false).click();
  assert.equal(done(), before, '相手を選ぶまで数えない');
  assert.ok(screen.card().textContent.includes('では、誰に聞けば分かりますか'), screen.card().textContent);
  assert.ok(screen.card().textContent.includes('誰に聞けば分かるかを選んでください'), screen.card().textContent);
  for (const name of others) assert.ok(screen.button(name), `名前を押して選べる: ${name}`);
  assert.equal(screen.button(screen.data.person) ?? null, null, '自分の名前は出さない');
  // 自分で調べる: 今までどおり、同じ人の問いのまま（「よくない」の答え）。
  screen.button('自分で調べて、次の画面で答える').click();
  assert.equal(done(), before + 1);
  let result = out();
  assert.deepEqual([result.value.choice, result.value.who, result.value.defer], ['unknown', '', { ok: false, when: '', who: '', until: '' }]);
  assert.ok(result.text.includes('決まらないまま作り始めるのはよくない（先に決めたい）。自分で調べて、次の画面で答える'), result.text);
  // 名前を押す: 「ほかの人に聞く」と同じ形。
  screen.button(others[0]).click();
  assert.equal(done(), before + 1);
  result = out();
  assert.deepEqual([result.value.choice, result.value.who, result.value.text, Object.hasOwn(result.value, 'defer')], ['ask', others[0], '先に決めたい。', false]);
  assert.ok(result.text.includes(`聞く人: ${others[0]}`) && result.text.includes('先に決めたい。'), result.text);
  // 補足を書くと、「先に決めたい。」の後ろに続く。
  const area = screen.dom.find(screen.card(), node => node.tagName === 'textarea');
  area.value = '会社の決まりを知らない';
  area.dispatch('input');
  assert.equal(out().value.text, '先に決めたい。会社の決まりを知らない');
  // 表に無い名前は書ける。消すと、また数えない。
  const who = screen.dom.find(screen.card(), node => node.tagName === 'input' && node.type === 'text');
  who.value = '総務の鈴木さん';
  who.dispatch('input');
  assert.deepEqual([out().value.choice, out().value.who], ['ask', '総務の鈴木さん']);
  const again = screen.dom.find(screen.card(), node => node.tagName === 'input' && node.type === 'text');
  again.value = ' ';
  again.dispatch('input');
  assert.equal(done(), before, '名前を消すと、また数えない');
  assert.deepEqual([out().value.choice, out().value.who], ['unknown', ''], '相手が無い間は、ただの「分からない」');
  // ほかの答えに変えると、聞く人は残らない。
  screen.radio('free').click();
  assert.deepEqual([out().value.choice, out().value.who], ['free', '']);
});

test('軽い問い（止めない）は「分からない」だけで答えた事に数える。「よい」を選んで 3 つがそろわない間だけ数えない', () => {
  assert.ok(LIGHT_PERSON, '材料に、軽い問いのある人がいる');
  const { screen, done, defer } = deferScreen(LIGHT_PERSON, qs => qs.find(entry => !entry.heavy));
  const before = done();
  screen.radio('unknown').click();
  assert.equal(done(), before + 1, '「分からない」だけで数える');
  defer('ok', false).click();
  assert.equal(done(), before + 1, '「よくない」でも数える（相手は選べるが、選ばなくてよい）');
  defer('ok', true).click();
  assert.equal(done(), before, '「よい」は 3 つがそろうまで数えない');
  assert.ok(screen.card().textContent.includes('いつまで・誰が・それまでの扱いの 3 つを選んでください'));
});

test('軽い問いの「分からない」だけの答え: 承認は止まらないが、次の画面でもう一度聞く事を言う（続きを選ぶと消える）', () => {
  const { screen, defer } = deferScreen(LIGHT_PERSON, qs => qs.find(entry => !entry.heavy));
  const NOTE = 'その時は、この問いを、次の画面でもう一度聞きます。';
  screen.radio('unknown').click();
  assert.ok(screen.card().textContent.includes(NOTE), screen.card().textContent);
  defer('ok', false).click();
  assert.ok(!screen.card().textContent.includes(NOTE));
});

test('戻ってきた重い問い（ほかの人にもう回せない）で「分からない」→「よくない」を選んだ時: 聞く相手は出さず、答えた事に数えない。「自分で調べて、次の画面で答える」を押した時だけ数える', () => {
  const { screen, done, defer, out } = deferScreen('倉庫担当', qs => qs.find(entry => entry.heavy), data => { data.qs.find(entry => entry.heavy).noAsk = true; });
  const others = (screen.data.people ?? []).filter(name => name !== screen.data.person);
  const before = done();
  screen.radio('unknown').click();
  defer('ok', false).click();
  assert.equal(done(), before, '選んだだけでは数えない');
  assert.ok(screen.card().textContent.includes('この問いは、もうほかの人には回せません。'), screen.card().textContent);
  for (const name of others) assert.equal(screen.button(name) ?? null, null, `聞く相手は出さない: ${name}`);
  assert.ok(!screen.card().textContent.includes('では、誰に聞けば分かりますか'));
  screen.button('自分で調べて、次の画面で答える').click();
  assert.equal(done(), before + 1);
  assert.ok(screen.card().textContent.includes('この問いは、あなたの次の画面にもう一度出ます。'));
  assert.deepEqual([out().value.choice, out().value.defer.ok], ['unknown', false]);
});

test('印の ？: 知っている人の名前を押すと、道具が名指しとして読む文が、書いた文の後ろに 1 人分だけ付く。もう一度押すと外れる。× には出さない', () => {
  const screen = open('倉庫担当');
  const others = (screen.data.people ?? []).filter(name => name !== screen.data.person);
  assert.ok(others.length >= 2, '材料に、ほかの答える人が 2 人以上いる');
  const line = screen.data.ai.find(entry => entry.markable);
  screen.go('AI が足したこと');
  const section = screen.document.getElementById('s-ai');
  const rowNode = () => screen.dom.find(section, node => node.tagName === 'div' && node.classList.contains('row') && screen.dom.find(node, child => child.tagName === 'span' && child.textContent === line.id));
  const press = label => { const button = screen.dom.find(rowNode(), node => node.tagName === 'button' && node.textContent === label); assert.ok(button, `${label} のボタン`); button.click(); };
  const note = () => { screen.go('書き出す'); const value = JSON.parse(screen.document.getElementById('export-json').value).marks.find(entry => entry.id === line.id).note; screen.go('AI が足したこと'); return value; };
  const named = text => namedAnswerers(text, screen.data.people);
  press('×');
  assert.equal(screen.dom.find(rowNode(), node => node.tagName === 'button' && node.textContent === others[0]) ?? null, null, '× には出さない');
  press('？');
  const input = screen.dom.find(rowNode(), node => node.tagName === 'input' && node.type === 'text');
  input.value = '戻す時期が分からない';
  input.dispatch('input');
  press(others[0]);
  assert.equal(note(), `戻す時期が分からない。${others[0]}に聞いてください。`);
  assert.deepEqual(named(note()), [others[0]], '道具が、その人の名指しと読む');
  assert.ok(rowNode().textContent.includes(`「${others[0]}」の次の画面に、この行が出ます。`), rowNode().textContent);
  press(others[1]);
  assert.deepEqual([note(), named(note())], [`戻す時期が分からない。${others[1]}に聞いてください。`, [others[1]]], '別の人を押すと、入れ替わる');
  press(others[1]);
  assert.deepEqual([note(), named(note())], ['戻す時期が分からない。', []], 'もう一度押すと外れる');
  // 何も書かずに押した時も、そのまま名指しになる。
  press('？'); press('？'); press(others[0]);
  assert.deepEqual(named(note()), [others[0]]);
});

test('ほかの人が書いた文の行: 書いた本人の名前を押すと「本人の次の画面には出ない」、ほかの人の名前を押すと「その人の次の画面に出る」と、起きる事の通りに出す', () => {
  const pick = data => data.ai.find(entry => entry.markable);
  const names = open('倉庫担当').data.people.filter(name => name !== '倉庫担当');
  const screen = open('倉庫担当', data => { pick(data).saidBy = names[0]; });
  const line = pick(screen.data);
  screen.go('AI が足したこと');
  const rowNode = () => screen.dom.find(screen.document.getElementById('s-ai'), node => node.tagName === 'div' && node.classList.contains('row') && screen.dom.find(node, child => child.tagName === 'span' && child.textContent === line.id));
  const press = label => screen.dom.find(rowNode(), node => node.tagName === 'button' && node.textContent === label).click();
  press('？');
  assert.ok(rowNode().textContent.includes(`この行は「${names[0]}」が書いた文です。`), rowNode().textContent);
  press(names[0]);
  assert.ok(rowNode().textContent.includes('本人の次の画面には出ません'), rowNode().textContent);
  assert.ok(!rowNode().textContent.includes('の次の画面に、この行が出ます'), rowNode().textContent);
  press(names[1]);
  assert.ok(rowNode().textContent.includes(`「${names[1]}」の次の画面に、この行が出ます。`), rowNode().textContent);
  assert.ok(!rowNode().textContent.includes('本人の次の画面には出ません'), rowNode().textContent);
});

test('前に決められなかった人の名前のボタンの印: 「分からない」と答えた人と、ほかの人に回した人を分ける。写す文には、中の値（ask・unknown・free）を出さない', () => {
  const { screen, out } = deferScreen('倉庫担当', qs => qs.find(entry => entry.heavy), data => {
    const people = data.people.filter(name => name !== data.person);
    data.qs.find(entry => entry.heavy).before = [{ person: people[0], said: 'ほかの人に聞く（倉庫担当）', note: '', passed: true }, { person: people[1], said: '分からない', note: '' }];
  });
  const others = screen.data.people.filter(name => name !== screen.data.person);
  screen.radio('ask').click();
  assert.ok(screen.button(`${others[0]}（前に、ほかの人に回しました）`), screen.card().textContent);
  assert.ok(screen.button(`${others[1]}（『分からない』と答えています）`), screen.card().textContent);
  screen.button(`${others[0]}（前に、ほかの人に回しました）`).click();
  assert.ok(screen.card().textContent.includes('もう一度聞く事になります。'));
  assert.ok(out().text.includes(`: ほかの人に聞く（聞く人: ${others[0]}）`), out().text);
  screen.radio('unknown').click();
  assert.ok(out().text.includes(': 分からない'), out().text);
  screen.radio('free').click();
  assert.ok(out().text.includes(': どれでもない・直して書く'), out().text);
});

// ---- 見立て・おすすめが「—」の問い: 見立て無しとして扱う ----
const withData = (page, edit) => page.replace(/(<script id="data" type="application\/json">)([\s\S]*?)(<\/script>)/, (_, head, body, tail) => { const data = JSON.parse(body); edit(data); return `${head}${JSON.stringify(data).replace(/</g, '\\u003c')}${tail}`; });

test('見立て・おすすめの欄が「—」の未決は、画面のデータで見立て無し（ai・rec が null）になり、board に渡す hasAi・hasRec も偽になる', async () => {
  const { baseFiles, judge, pageOf } = await import('./helpers/requirements-answer-set.mjs');
  const row = (id, approval, proposal) => `| ${id} の題 | ${id} | ${approval} | 戻せる | 依頼した人 | 作る前 | 決まらないと作れない | A: 消す B: 残す | 経理課長 | ${proposal} | 稼働の 1 か月前 | — | 未決 |`;
  const judged = judge(baseFiles({ issues: [row('ISS-01', '止める（訂正）', '—'), row('ISS-02', '止めない', '—'), row('ISS-03', '止める（訂正）', '残す方がよい'), row('ISS-04', '止めない', '残す方がよい')] }));
  const qs = Object.fromEntries(pageOf(judged, '依頼した人').data.qs.map(question => [question.id, question]));
  assert.deepEqual([qs['ISS-01'].ai, qs['ISS-02'].rec], [null, null], '「—」は見立て無し');
  assert.ok(qs['ISS-03'].ai && qs['ISS-03'].ai.text === '残す方がよい' && qs['ISS-04'].rec === '残す方がよい', '書いてある見立ては今までどおり');
});

test('見立ての無い重い問いには「AI の見立てを見る」を出さず、おすすめの無い軽い問いには「AI のおすすめでよい」も「おすすめを見る」も出さない', () => {
  const persons = [...VIEWS.keys()].filter(name => /^回答-.*\.html$/.test(name)).map(name => name.slice(3, -5));
  const person = persons.find(name => { const qs = pageData(VIEWS.get(`回答-${name}.html`)).qs; return qs.some(question => question.heavy) && qs.some(question => !question.heavy); });
  assert.ok(person, '材料に、重い問いと軽い問いの両方がある人がいる');
  const base = VIEWS.get(`回答-${person}.html`);
  const heavy = pageData(base).qs.find(question => question.heavy);
  const light = pageData(base).qs.find(question => !question.heavy);
  const dom = runAnswerPage(withData(base, data => { for (const question of data.qs) { if (question.id === heavy.id) question.ai = null; if (question.id === light.id) question.rec = null; } }));
  const section = dom.document.getElementById('s-qs');
  const openQuestion = n => { dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと').click(); dom.find(section, node => node.tagName === 'button' && new RegExp(`^問 ${n}(?: |$)`).test(node.textContent)).click(); };
  const radio = (id, value) => dom.find(section, node => node.tagName === 'input' && node.type === 'radio' && node.getAttribute('name') === `q-${id}` && node.value === value);
  openQuestion(heavy.n);
  assert.equal(dom.byText(section, 'button', 'AI の見立てを見る') ?? null, null, '答える前: ボタンを出さない');
  radio(heavy.id, heavy.cands[0]?.label ?? 'free').click();
  assert.equal(dom.byText(section, 'button', 'AI の見立てを見る') ?? null, null, '答えた後も: ボタンを出さない');
  assert.ok(!/AI の見立て: /.test(section.textContent), section.textContent);
  openQuestion(light.n);
  assert.equal(radio(light.id, 'rec') ?? null, null, '「AI のおすすめでよい」は無い');
  assert.equal(dom.byText(section, 'button', 'おすすめを見る') ?? null, null);
});

test('ファイルに保存するボタンを押した後の文に、保存の画面が出た時の手と、できない時の手がある', () => {
  const screen = open('倉庫担当');
  screen.go('書き出す');
  const out = screen.document.getElementById('s-out');
  screen.dom.byText(out, 'button', '答えをファイルに保存する').click();
  assert.ok(out.textContent.includes('保存の画面が出たら、保存を選んでください。'), out.textContent);
  assert.ok(out.textContent.includes('「文字を写す」を押して AI との会話に貼ってください'), out.textContent);
});
