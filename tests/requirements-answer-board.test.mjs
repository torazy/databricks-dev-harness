// board の回答の頁の出す側（tools/lib/requirements-answer-board.js。board が /answer-board.js で返す）を、
// 共有の画面の JS（requirements-answer-page.js）と一緒に偽の DOM と偽の fetch で動かす試験。
// 材料は tests/fixtures/requirements-v3/（読むだけ）。ネットワークにも Databricks にも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSWER_PAGE_ASSETS, renderAnswerPageData } from '../tools/lib/requirements-views.mjs';
import { readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { ANSWER_BOARD_ASSETS } from '../tools/lib/project-board-server.mjs';
import { runAnswerScript } from './helpers/fake-dom.mjs';
import { ACCEPTED_PROTOTYPE_URLS, REFUSED_PROTOTYPE_URLS } from './helpers/prototype-urls.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = await readRequirementSources(join(repository, 'tests/fixtures/requirements-v3'));
const TOKEN = 'board-token-for-test-0123456789';
const settle = () => new Promise(done => setImmediate(done));
async function settleAll() { for (let index = 0; index < 10; index += 1) await settle(); }

// board の API をまねる偽の fetch。見立ては reveal の POST を受けた後だけ返す。
// recorded は board が前に受けた最初の答え（問いの ID → 表示の記号）。ある問いは、送った答えではなくそれを first で返す（board は最初に受けた物を返す）。
// prototypes は /api/requirements/prototypes の応答の本文（無ければ 404 を返す）。
function openBoardPage(person, { recorded = {}, prototypes } = {}) {
  const board = renderAnswerPageData(SOURCES, { tier: 3, person });
  const calls = [];
  const reply = (status, body, type = 'application/json') => Promise.resolve({
    status, headers: { get: name => (String(name).toLowerCase() === 'content-type' ? type : null) },
    json: () => Promise.resolve(body), text: () => Promise.resolve(body),
  });
  const fetch = (path, options = {}) => {
    calls.push({ path, method: options.method, headers: { ...options.headers }, body: options.body });
    const url = new URL(path, 'http://127.0.0.1');
    if (url.pathname === '/api/requirements/sheet') return reply(200, { person: board.person, version: board.version, sheet: board.sheet, figures: board.figures, data: board.data });
    // board と同じく、絵は答える人ごとに引く（person が違えば返さない）。
    if (url.pathname === '/api/requirements/figure') return url.searchParams.get('person') === person ? reply(200, board.svgs[url.searchParams.get('name')], 'image/svg+xml') : reply(400, { error: '答える人（person）を指定してください。' });
    if (url.pathname === '/api/requirements/reveal') {
      const input = JSON.parse(options.body);
      // board と同じく、受けた最初の答えを覚え、after の問いの最初の答えをすべて受けた伏せた行の文を rows で返す。
      if (!Object.hasOwn(recorded, input.question)) recorded[input.question] = input.choice;
      const rows = board.hiddenRows.filter(row => row.after.includes(input.question) && row.after.every(id => Object.hasOwn(recorded, id))).map(row => ({ id: row.id, text: row.text }));
      return reply(200, { ...board.reveals[input.question], first: { choice: recorded[input.question], receivedAt: '2026-12-06T00:00:00.000Z' }, rows });
    }
    if (url.pathname === '/api/requirements/answer') return reply(200, { ok: true, status: 'imported', message: '回答の記録に取り込みました。', receiptPath: 'work/evidence/board/requirements/x/受領.json' });
    if (url.pathname === '/api/requirements/prototypes' && prototypes !== undefined) return reply(200, prototypes);
    return reply(404, { error: '見つかりません。' });
  };
  const dom = runAnswerScript({
    script: ANSWER_PAGE_ASSETS.script,
    before: [ANSWER_BOARD_ASSETS.js],
    globals: document => ({
      fetch, URLSearchParams, URL,
      location: { hash: `#${new URLSearchParams({ token: TOKEN, person })}`, reload() {} },
      // 絵の SVG を読む偽の DOMParser（script を 1 つ含めて返し、出す側が外すことを確かめる）。
      DOMParser: class { parseFromString(text) { const svg = document.createElement('svg'); svg.setAttribute('data-length', String(text.length)); svg.appendChild(document.createElement('script')); return { documentElement: svg }; } },
    }),
  });
  const { document, find, findAll, byText } = dom;
  const nav = () => document.getElementById('nav');
  const go = title => byText(nav(), 'button', title).click();
  const questions = () => document.getElementById('s-qs');
  const card = () => find(questions(), node => node.tagName === 'div' && node.classList.contains('card'));
  const openQuestion = n => { go('答えてほしいこと'); find(questions(), node => node.tagName === 'button' && new RegExp(`^問 ${n}(?: |$)`).test(node.textContent)).click(); return card(); };
  const radio = value => findAll(card(), node => node.tagName === 'input' && node.type === 'radio').find(node => node.value === value);
  const button = text => byText(card(), 'button', text);
  const posts = path => calls.filter(call => call.path === path);
  return { board, calls, posts, dom, document, go, card, openQuestion, radio, button, findAll };
}

test('board の出す側: 合言葉と答える人は fragment から読み、すべての API に X-Board-Token を付ける。頁のデータに見立ては無い', async () => {
  const page = openBoardPage('倉庫担当');
  await settleAll();
  assert.equal(page.document.getElementById('h1').textContent, page.board.data.title, '頁のデータを受けて画面を作った');
  const sheet = page.calls.find(call => call.path.startsWith('/api/requirements/sheet?'));
  assert.ok(sheet, '頁のデータを API で読む');
  assert.equal(new URL(sheet.path, 'http://127.0.0.1').searchParams.get('person'), '倉庫担当');
  for (const call of page.calls) assert.equal(call.headers['X-Board-Token'], TOKEN, call.path);
  assert.equal(page.calls.some(call => call.path.includes(TOKEN)), false, '合言葉を URL に載せない');
  assert.equal(page.posts('/api/requirements/reveal').length, 0, '開いただけでは見立てを求めない');
});

test('board の出す側: 重い問いの見立ては答えを選ぶ前に出ず、選んだ答えを送って受けた後に出る', async () => {
  const page = openBoardPage('倉庫担当');
  await settleAll();
  const heavy = page.board.data.qs.find(question => question.heavy && page.board.reveals[question.id].ai?.label);
  const view = page.board.reveals[heavy.id].ai;
  const other = heavy.cands.find(choice => choice.label !== view.label);
  page.openQuestion(heavy.n);
  page.button('AI の見立てを見る').click();
  await settleAll();
  assert.equal(page.posts('/api/requirements/reveal').length, 0, '答えを選ぶまで見立てを求めない');
  if (view.text) assert.equal(page.card().textContent.includes(view.text), false, '答えの前に見立ての理由が出ない');
  assert.doesNotMatch(page.card().textContent, /AI の見立て: /);
  page.radio(other.label).click();
  page.button('AI の見立てを見る').click();
  await settleAll();
  const sent = page.posts('/api/requirements/reveal');
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].body), { person: '倉庫担当', version: page.board.version, question: heavy.id, choice: other.label });
  assert.equal(sent[0].headers['Content-Type'], 'application/json');
  assert.match(page.card().textContent, /AI の見立て: /);
  if (view.text) assert.ok(page.card().textContent.includes(view.text), '受けた後に見立ての理由が出る');
});

test('board の出す側: 書き出しは /api/requirements/answer に JSON で送り、結果を画面に出す。絵は API の SVG を script を外して入れる', async () => {
  const page = openBoardPage('倉庫担当');
  await settleAll();
  page.go('書き出す');
  const out = page.document.getElementById('s-out');
  page.dom.byText(out, 'button', 'board に送って取り込む').click();
  await settleAll();
  const sent = page.posts('/api/requirements/answer');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].headers['Content-Type'], 'application/json');
  const body = JSON.parse(sent[0].body);
  assert.equal(body.person, '倉庫担当');
  assert.equal(body.version, page.board.version);
  assert.match(out.textContent, /回答の記録に取り込みました。/);
  page.go('絵で確かめる');
  await settleAll();
  const figs = page.document.getElementById('s-figs');
  const svgs = page.findAll(figs, node => node.tagName === 'svg');
  assert.ok(svgs.length >= page.board.data.figs.length, `絵の数 ${svgs.length}`);
  assert.equal(page.findAll(figs, node => node.tagName === 'script').length, 0, '絵の script は外す');
  assert.ok(page.calls.some(call => call.path.startsWith('/api/requirements/figure?person=')));
});

test('board の出す側: board が返した最初の答えで、画面の「最初の答え」と書き出しの firstChoice・sawAi を決める（下書きが空で、前と違う答えで見立てを開き直しても）', async () => {
  const probe = renderAnswerPageData(SOURCES, { tier: 3, person: '倉庫担当' });
  const heavy = probe.data.qs.find(question => question.heavy && probe.reveals[question.id].ai?.label);
  const view = probe.reveals[heavy.id].ai;
  const earlier = heavy.cands.find(choice => choice.label !== view.label);
  // board は前に earlier を最初の答えとして受けている。下書き（localStorage）は空。今回は view.label を選んで開く。
  const page = openBoardPage('倉庫担当', { recorded: { [heavy.id]: earlier.label } });
  await settleAll();
  assert.equal(page.dom.storage.size, 0, '下書きは空');
  page.openQuestion(heavy.n);
  page.radio(view.label).click();
  page.button('AI の見立てを見る').click();
  await settleAll();
  assert.deepEqual(JSON.parse(page.posts('/api/requirements/reveal')[0].body).choice, view.label, '送るのは今選んだ答え');
  const text = page.card().textContent;
  assert.match(text, /AI の見立て: /);
  assert.ok(text.includes(`最初の答え（${earlier.label}）と違います。`), `board の最初の答えで「違う」を出す: ${text}`);
  assert.equal(text.includes('最初の答えと同じです。'), false, '手元の答えで「同じ」を出さない');
  page.go('書き出す');
  const exported = JSON.parse(page.document.getElementById('export-json').value);
  const question = exported.questions.find(entry => entry.id === heavy.id);
  assert.equal(question.choice, view.label);
  assert.equal(question.firstChoice, earlier.label, '書き出しの firstChoice は board の最初の答え');
  assert.equal(question.sawAi, true);
  assert.equal(question.changedAfterAi, true, '最終の答えが最初の答えと違う');
  // 下書きにも board の最初の答えが残る（開き直しても同じ）。
  const draft = JSON.parse([...page.dom.storage.values()][0]);
  assert.equal(draft.qs[heavy.id].first, earlier.label);
});

test('board の出す側: board が返した最初の答えが今の答えと同じなら「同じ」を出し、見た後に変えたにしない', async () => {
  const probe = renderAnswerPageData(SOURCES, { tier: 3, person: '倉庫担当' });
  const heavy = probe.data.qs.find(question => question.heavy && probe.reveals[question.id].ai?.label);
  const view = probe.reveals[heavy.id].ai;
  const page = openBoardPage('倉庫担当', { recorded: { [heavy.id]: view.label } });
  await settleAll();
  page.openQuestion(heavy.n);
  page.radio(view.label).click();
  page.button('AI の見立てを見る').click();
  await settleAll();
  assert.ok(page.card().textContent.includes('最初の答えと同じです。'));
  page.go('書き出す');
  const question = JSON.parse(page.document.getElementById('export-json').value).questions.find(entry => entry.id === heavy.id);
  assert.deepEqual([question.choice, question.firstChoice, question.sawAi, question.changedAfterAi], [view.label, view.label, true, false]);
});

// 頁が出す手元の時刻の形（例 2026-12-07 07:53）。試験を動かす PC の時刻帯で作る。
function localTime(iso) {
  const at = new Date(iso);
  const two = number => String(number).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}
// 「試作の画面を開く」の欄（id="prototypes"）と、その中の a 要素。
const prototypeBox = page => page.document.getElementById('prototypes');
const anchors = page => page.findAll(prototypeBox(page), node => node.tagName === 'a');

test('試作の画面を開く: 記録の行ごとに、新しいタブで開くリンク（target="_blank"・rel="noopener noreferrer"）と URL の全文の文字を出す。欄は最初の節の前に置く', async () => {
  const links = [
    { screen: 'UI-01', name: '商品の一覧', url: 'http://localhost:5173/products', recordedAt: '2026-12-07T01:00:00.000Z' },
    { screen: 'UI-03', name: '注文の一覧', url: 'http://[::1]:5173/orders', recordedAt: '2026-12-07T02:00:00.000Z' },
  ];
  const page = openBoardPage('倉庫担当', { prototypes: { links, excluded: 0, excludedReasons: [], problem: null } });
  await settleAll();
  const box = prototypeBox(page);
  assert.ok(box, '欄がある');
  assert.match(box.textContent, /試作の画面を開く/);
  assert.match(box.textContent, /開けない時/);
  const intro = page.document.getElementById('s-intro');
  assert.equal(box.parentNode, intro.parentNode);
  assert.equal(box.parentNode.childNodes.indexOf(box) + 1, box.parentNode.childNodes.indexOf(intro), '最初の節の直前（どの節を開いても見える）');
  const found = anchors(page);
  assert.equal(found.length, 2);
  links.forEach((entry, index) => {
    const a = found[index];
    assert.equal(a.getAttribute('href'), entry.url);
    assert.equal(a.getAttribute('target'), '_blank');
    assert.equal(a.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(a.textContent, entry.url, 'URL の全文を文字で見せる');
    assert.ok(a.parentNode.textContent.includes(`${entry.name}（${entry.screen}）`), '画面の名前と ID');
    assert.ok(a.parentNode.textContent.includes(`記録した時刻: ${localTime(entry.recordedAt)}`), `記録した時刻は手元の時刻で出す: ${a.parentNode.textContent}`);
    assert.equal(a.parentNode.textContent.includes(entry.recordedAt), false, 'UTC の ISO の文字のまま出さない');
  });
  const call = page.calls.find(entry => entry.path === '/api/requirements/prototypes');
  assert.ok(call, '試作のリンクを API で読む');
  assert.equal(call.headers['X-Board-Token'], TOKEN);
  assert.equal(call.method, 'GET');
});

test('試作の画面を開く: 頁の JS も scheme と host を確かめ、規則に外れる値には href を付けない（CLI と同じ例で確かめる）。外した記録の数と理由を出す', async () => {
  const links = [
    ...ACCEPTED_PROTOTYPE_URLS.map((url, index) => ({ screen: `UI-${index + 1}`, name: `通す ${index + 1}`, url, recordedAt: '2026-12-07T00:00:00.000Z' })),
    ...REFUSED_PROTOTYPE_URLS.map(([label, url], index) => ({ screen: `UI-${index + 50}`, name: label, url, recordedAt: '2026-12-07T00:00:00.000Z' })),
  ];
  const page = openBoardPage('倉庫担当', { prototypes: { links, excluded: 2, excludedReasons: [{ screen: 'UI-08', reason: 'host が手元（localhost・127.0.0.1・[::1]）ではありません。' }, { screen: 'UI-09', reason: 'URL に利用者名かパスワード（@ の前）があります。' }], problem: null } });
  await settleAll();
  const withHref = anchors(page).filter(a => a.hasAttribute('href')).map(a => a.getAttribute('href'));
  assert.deepEqual(withHref, [...ACCEPTED_PROTOTYPE_URLS], '規則に合う値だけに href を付ける');
  for (const [label, url] of REFUSED_PROTOTYPE_URLS) {
    assert.equal(withHref.includes(url), false, `${label}: href を付けない`);
    const row = page.findAll(prototypeBox(page), node => node.tagName === 'li').find(li => li.textContent.includes(`${label}（`));
    assert.ok(row, label);
    assert.equal(page.findAll(row, node => node.tagName === 'a').length, 0, `${label}: a 要素を作らない`);
    assert.match(row.textContent, /手元の宛先ではないので開きません/);
  }
  assert.match(prototypeBox(page).textContent, /規則に外れる記録 2 件は出していません。/);
  assert.match(prototypeBox(page).textContent, /UI-08: host が手元/);
});

test('試作の画面を開く: 記録が壊れている時（応答の problem）は、記録が無い時と分かるよう欄に理由を 1 行出し、リンクは作らない', async () => {
  const problem = '試作のリンクの記録を JSON として読めません。';
  const page = openBoardPage('倉庫担当', { prototypes: { links: [], excluded: 0, excludedReasons: [], problem } });
  await settleAll();
  const box = prototypeBox(page);
  assert.ok(box, '理由のために欄を出す');
  const line = page.findAll(box, node => node.tagName === 'p').find(p => p.textContent.includes(problem));
  assert.ok(line, `理由の 1 行: ${box.textContent}`);
  assert.match(line.textContent, /^試作のリンクの記録を使えません: /);
  assert.match(line.textContent, /requirements prototype clear/);
  assert.equal(anchors(page).length, 0, 'リンクは作らない');
  // 行がある時も、理由の行と一緒に出す（記録の行と壊れの理由は別々に出す）。
  const both = openBoardPage('倉庫担当', { prototypes: { links: [{ screen: 'UI-01', name: '商品の一覧', url: 'http://localhost:5173/products', recordedAt: '2026-12-07T01:00:00.000Z' }], excluded: 0, excludedReasons: [], problem } });
  await settleAll();
  assert.equal(anchors(both).length, 1);
  assert.ok(prototypeBox(both).textContent.includes(problem));
});

test('試作の画面を開く: 記録が無い時（行 0 件）と API が使えない時は欄を出さない', async () => {
  for (const prototypes of [{ links: [], excluded: 0, excludedReasons: [], problem: null }, undefined]) {
    const page = openBoardPage('倉庫担当', { prototypes });
    await settleAll();
    assert.equal(prototypeBox(page), null, JSON.stringify(prototypes ?? '404'));
    assert.equal(page.findAll(page.document.body, node => node.tagName === 'a' && node.getAttribute('target') === '_blank').length, 0);
    assert.equal(page.document.getElementById('h1').textContent, page.board.data.title, '答える頁は使える');
  }
});

// 答えの後に出す伏せた行（board の道）:伏せた行の文は頁のデータに埋めず、結ぶ重い問いの最初の答えを board がすべて受けた後の返しで出す。
test('board の出す側: 伏せた行の文は頁のデータに無く、結ぶ重い問いの一部だけ答えても出ず、全部に答えて board が最初の答えを受けた後の返し（rows）で出て印を付けられる', async () => {
  const page = openBoardPage('依頼者');
  await settleAll();
  const hidden = page.board.hiddenRows.find(row => row.id === 'BR-09');
  assert.ok(hidden, 'board の hiddenRows に BR-09 がある');
  assert.deepEqual(hidden.after, ['EX-18', 'ISS-01']);
  const name = hidden.text.split(' — 出どころ: ')[0];
  const row = page.board.data.ai.find(entry => entry.id === 'BR-09');
  assert.ok(row.hidden && !('rowText' in row) && Array.isArray(row.after), '頁のデータの伏せた行は文を持たず after だけ');
  for (const entry of page.board.hiddenRows) assert.equal(JSON.stringify(page.board.data).includes(entry.text.split(' — 出どころ: ')[0]), false, `頁のデータに ${entry.id} の文が無い`);
  const sheet = page.calls.find(call => call.path.startsWith('/api/requirements/sheet?'));
  assert.ok(sheet, '頁のデータを API で読んだ');
  const shown = () => page.dom.find(page.document.getElementById('s-ai'), node => node.tagName === 'div' && node.classList.contains('row') && page.dom.find(node, child => child.tagName === 'span' && child.textContent === 'BR-09'));
  const choose = async id => { const question = page.board.data.qs.find(entry => entry.id === id); page.openQuestion(question.n); page.radio(question.cands[0]?.label ?? 'unknown').click(); await settleAll(); };
  await choose('EX-18');
  page.go('AI が足したこと');
  assert.ok(!page.document.getElementById('s-ai').textContent.includes(name), '一部だけ答えた時は文が出ない');
  const sent = page.posts('/api/requirements/reveal').map(call => JSON.parse(call.body).question);
  assert.deepEqual(sent, [], '一部だけ答えた時は見立ても求めない');
  await choose('ISS-01');
  assert.deepEqual(page.posts('/api/requirements/reveal').map(call => JSON.parse(call.body).question).sort(), ['EX-18', 'ISS-01'], '全部に答えると結ぶ問いの最初の答えを送る');
  page.go('AI が足したこと');
  assert.ok(shown().textContent.includes(name), '受けた後に文が出る');
  const buttons = page.findAll(shown(), node => node.tagName === 'button' && ['○', '×', '？'].includes(node.textContent));
  assert.equal(buttons.length, 3);
  buttons.find(node => node.textContent === '×').click();
  page.go('書き出す');
  const exported = JSON.parse(page.document.getElementById('export-json').value);
  assert.deepEqual(exported.marks.find(entry => entry.id === 'BR-09'), { id: 'BR-09', heavy: true, mark: '×', note: '' });
  for (const id of ['EX-18', 'ISS-01']) assert.equal(exported.questions.find(entry => entry.id === id).sawAi, true, `${id} は見立てを見たことになる`);
});

test('board の出す側の JS は、HTML の文字として入れる書き方・on 性質への代入・外への URL・閲覧器の確認窓を使わない', async () => {
  const text = await readFile(join(repository, 'tools/lib/requirements-answer-board.js'), 'utf8');
  assert.equal(text.replaceAll('\r\n', '\n'), ANSWER_BOARD_ASSETS.js);
  for (const pattern of [/\bconfirm\(/, /\bprompt\(/, /\balert\(/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\.on[a-z]+\s*=/, /setAttribute\(\s*['"]on/i, /\beval\(/, /new Function/, /https?:\/\//, /location\.search/]) {
    assert.doesNotMatch(text, pattern, String(pattern));
  }
});

// 回答の画面の止め: AI が埋める物が共有の文書に残る時、答える人の一覧（listAnswerPages）は準備中を持ち、board の頁の一覧は
// 「問い 0 件」ではなく「準備中」と出す。
test('board の出す側: 答える人の一覧は、準備中の人を「準備中」と出し、問いの数を出さない', async () => {
  const { listAnswerPages } = await import('../tools/lib/requirements-views.mjs');
  const shared = SOURCES.map(source => {
    if (source.path !== '21-機能と画面.md') return source;
    const line = source.text.split('\n').find(entry => entry.startsWith('| ') && entry.includes('| FN-01 |'));
    return { ...source, text: source.text.replace(line, `${line}\n| ${Array(line.split('|').length - 2).fill('未確定').join(' | ')} |`) };
  });
  assert.ok(listAnswerPages(SOURCES, { tier: 3 }).every(entry => entry.preparing === false), '埋めた組は準備中でない');
  const people = listAnswerPages(shared, { tier: 3 });
  assert.ok(people.length > 0 && people.every(entry => entry.preparing === true && entry.questions === 0), '共有の文書に残る時は全員が準備中');
  const reply = body => Promise.resolve({ status: 200, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(body) });
  const dom = runAnswerScript({
    script: ANSWER_PAGE_ASSETS.script,
    before: [ANSWER_BOARD_ASSETS.js],
    globals: () => ({
      fetch: path => (new URL(path, 'http://127.0.0.1').pathname === '/api/requirements'
        ? reply({ available: true, tier: 3, hiddenRows: 0, people: people.map(({ person, version, questions, heavyQuestions, figures, hidden, preparing }) => ({ person, version, questions, heavyQuestions, figures, hidden, preparing })), approvals: [] })
        : reply({})),
      URLSearchParams, URL,
      location: { hash: `#${new URLSearchParams({ token: TOKEN })}`, reload() {} },
    }),
  });
  await settleAll();
  const items = dom.findAll(dom.document.getElementById('s-intro'), node => node.tagName === 'li');
  assert.equal(items.length, people.length);
  for (const item of items) {
    assert.match(item.textContent, /準備中: AI が雛形を埋めて回答の画面を作り直すまで答えられません/);
    assert.doesNotMatch(item.textContent, /問い 0 件/);
  }
});

// ---- 図で全体を見る（board の頁） ----

test('board の出す側: 「図で全体を見る」の図も、自分の源の API（/api/requirements/figure）から名前で受け、script を外して入れる。絵が 0 枚の人にも出る', async () => {
  const page = openBoardPage('IT');
  await settleAll();
  assert.deepEqual(page.board.data.figs, []);
  const shown = page.board.data.refs;
  assert.ok(shown.some(figure => figure.name === '業務-今とこれから.svg') && shown.some(figure => figure.name === '画面の移り変わり.svg'));
  page.go('図で全体を見る');
  await settleAll();
  const section = page.document.getElementById('s-refs');
  assert.match(section.textContent, /図で全体を見る（答えなくてよい）/);
  assert.equal(page.findAll(section, node => node.tagName === 'svg').length, shown.length, '参考の図を全部入れる');
  assert.equal(page.findAll(section, node => node.tagName === 'script').length, 0, '絵の script は外す');
  const figureCalls = page.calls.filter(call => call.path.startsWith('/api/requirements/figure?')).map(call => new URL(call.path, 'http://127.0.0.1').searchParams);
  const asked = figureCalls.map(params => params.get('name'));
  assert.deepEqual([...asked].sort(), shown.map(figure => figure.name).sort(), '頁の絵の一覧にある名前だけを聞く');
  assert.ok(figureCalls.length > 0 && figureCalls.every(params => params.get('person') === 'IT'), '絵は、答える人を付けて聞く（人ごとに絵が違う事がある）');
  for (const call of page.calls) assert.equal(call.headers['X-Board-Token'], TOKEN);
});
