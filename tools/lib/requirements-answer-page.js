// 要件の回答の画面の中身（file の控えの画面と board の回答の頁で共有する部品）。
// 控えの画面: tools/lib/requirements-views.mjs が、この文字を回答の画面の雛形（requirements-answer-page.html）の inline の script に、
// file の出す側（adapter）の後ろへ差し込む。board の回答の頁: board がこの文字を別のファイルの JS として返す。
// この文字には、script の始まり・終わりの札と、雛形の差し込みの印（アットマーク 2 つ）を書かない（views が確かめて、あれば作らない）。
// HTML の文字として要素に入れる書き方、要素の on 性質への代入、外への URL も書かない（board の CSP と試験に合わせる）。
//
// 出す側（adapter）の約束。グローバル名は window.RequirementsAnswerAdapter の 1 つだけ。
// この JS を読む前に置けば、読んだ時に始まる。後に置く時は DOMContentLoaded までに置く（その時に始まる）。
//   load(done)              画面のデータ D を done(D) で渡す（同期でも非同期でもよい）。D の形は requirements-views.mjs の回答の画面のデータ。
//                           見立てを埋めない出す側（board）は、問いの ai・rec を持たせず、hasAi（重い問いに見立てがあるか）・hasRec（軽い問いにおすすめがあるか）を置く。
//   figure(n)               絵 n（D.figs の n）を出す要素を返す（file は template の写し、board は自分の源から受けた SVG の文字を
//                           DOMParser で読み、動く物・外を指す物を外してから importNode で入れた要素）。無ければ null。
//                           参考の図（D.refs）も同じ口で出す（n は D.figs の続きの番号）。
//   reveal(q, choice, done) 問い q の見立てを出す。choice は見立てを開く前の答え（最初の答え）。done(view) か done(null, 理由の文)。
//                           view は { ai: { label, text }|null, rec: string|null, first?: string }（重い問いは ai、軽い問いは rec を使う）。
//                           first は出す側が受けた順で決めた、その問いの最初の答え（表示の記号か free・unknown・ask）。
//                           first がある時は、画面は手元の答えではなく first で「最初の答え」と「見立てを見た」を決め、「同じ／違う」も first で出す
//                           （board はサーバーが最初に受けた答えを返す。下書きが消えた後に違う答えで開き直しても、書き出しの firstChoice は受領と同じになる）。
//                           first が無い時（file）は、手元で選んだ答えを最初の答えにする。
//                           重い問いは答えを選ぶまで呼ばない。file は埋め込みのデータから同期で返す。board は最初の答えを送り、受けた後に返す。
//                           view.rows（任意）は答えの後に出す伏せた行の文 [{ id, text }]（board。file はデータの rowText を使う）。
//
// 伏せた行（D.ai の hidden の行）: after（この用紙の重い問いの ID）のすべてに答え（null でない）が入るまで、文も印のボタンも描かない。
// 入ると、after の問いの見立てを開いた（sawAi）ことにして、行の文（file はデータの rowText、board は reveal の rows）と印を出す。
// 答えを null に戻すと、また伏せて印を消す。出した行の印は書き出しの marks の後ろ（印の付けられる行の後）に並ぶ。
//   saveLabel               書き出すボタンの文字。
//   saveNote                書き出すボタンの下の説明。
//   save(json, name, report) 書き出しの JSON の文字 json を送る・保存する。name は file の名前の例。report(文) で結果を画面に出す。
(function () {
'use strict';
var NAME = 'RequirementsAnswerAdapter';
function begin(AD) { AD.load(function (D) { run(AD, D); }); }
if (window[NAME]) begin(window[NAME]);
else document.addEventListener('DOMContentLoaded', function () { if (window[NAME]) begin(window[NAME]); });

// 開き方の判定（純粋な関数）: 頁の番地の種類 protocol（location.protocol）から、閉じると答えが残らない開き方かを返す。
// file:・http:・https: は、同じ番地で開き直せば下書きが残る。ほかの種類（アプリの中のブラウザーが毎回ちがう番地で開く時など）は、
// 開き直すと下書きが見つからない。番地の種類が読めない時（文字でない・空）は判定できないので、残らないとは言わない。
function losesAnswersOnClose(protocol) {
  if (typeof protocol !== 'string' || protocol === '') return false;
  var kind = protocol.toLowerCase();
  return kind !== 'file:' && kind !== 'http:' && kind !== 'https:';
}

function run(AD, D) {
// 準備中の画面（AI が埋める物が残る間。requirements-views.mjs の止め）: 問い・書き出しの口を出さず、件数と人が AI に伝える 1 文だけを出す
if (D.preparing) {
  document.getElementById('h1').textContent = D.title + '（準備中）';
  document.title = D.title + '（準備中）';
  var intro = document.getElementById('s-intro');
  intro.classList.add('on');
  intro.appendChild(el('div', { cls: 'card' }, (D.preparing.lines || []).map(function (line) { return el('p', { text: line }); })));
  return;
}
var KEY = 'answer:' + D.person + ':' + D.version;
// 閉じると答えが残らない開き方か（「はじめに」の一番上で知らせる）
var LOSES = losesAnswersOnClose(typeof location !== 'undefined' && location ? location.protocol : undefined);
// 開くファイルの名前（回答用紙の名前から。例: 回答用紙-倉庫担当.md → 回答-倉庫担当.html）
function pageName() { return String(D.sheet || ('回答用紙-' + D.person + '.md')).replace(/^回答用紙-/, '回答-').replace(/\.md$/, '.html'); }
// 答え。未回答は null のまま（お任せにしない）
var A = { qs: {}, marks: {}, figs: {}, walks: [], walkNote: '', figNote: '', other: '' };
try { var saved = localStorage.getItem(KEY); if (saved) A = Object.assign(A, JSON.parse(saved)); } catch (e) { /* file:// で使えない時は下書きを残さない */ }
function save() { syncHidden(); try { localStorage.setItem(KEY, JSON.stringify(A)); } catch (e) {} status(); refreshOut(); }
// 出す側から受けた見立て（問いの ID → view か { error }）。下書きには残さない
var REVEALED = {};
// 問いの節・AI が足したことの節が作った後に置く口（見立てを受ける・行を描き直す）
var HOOKS = { reveal: null, redrawAi: null };
var OPENED = '';
function qById(id) { for (var i = 0; i < D.qs.length; i++) if (D.qs[i].id === id) return D.qs[i]; return null; }
// 伏せた行の after の問いのすべてに答えが入っているか
function afterAnswered(l) {
  return !!l.hidden && Array.isArray(l.after) && l.after.length > 0 && l.after.every(function (id) { var x = A.qs[id]; return !!(x && x.choice); });
}
// 伏せた行の文（file はデータの rowText、board は after の問いの見立てと一緒に受けた rows）。無ければ null
function hiddenText(l) {
  if (typeof l.rowText === 'string' && l.rowText) return l.rowText;
  for (var i = 0; i < (l.after || []).length; i++) {
    var v = REVEALED[l.after[i]];
    var rows = v && Array.isArray(v.rows) ? v.rows : [];
    for (var j = 0; j < rows.length; j++) if (rows[j] && rows[j].id === l.id && typeof rows[j].text === 'string') return rows[j].text;
  }
  return null;
}
// 出した伏せた行: after の問いのすべてに答えがあり、その見立てを見たことになっていて、文が手元にある物
function opened(l) {
  return afterAnswered(l) && l.after.every(function (id) { return !!A.qs[id].sawAi; }) && hiddenText(l) !== null;
}
// 答えが変わるたびに: 出せる伏せた行の問いの見立てを受け（見たことにする）、答えが null に戻った行の印を消し、出した行が変われば描き直す
function syncHidden() {
  var rows = D.ai.filter(function (l) { return l.hidden; });
  rows.forEach(function (l) {
    if (!afterAnswered(l)) { if (A.marks[l.id]) delete A.marks[l.id]; return; }
    if (HOOKS.reveal) l.after.forEach(function (id) { var q = qById(id); if (q && !REVEALED[id]) HOOKS.reveal(q); });
  });
  var key = rows.filter(opened).map(function (l) { return l.id; }).join(',');
  if (key !== OPENED) { OPENED = key; if (HOOKS.redrawAi) HOOKS.redrawAi(); }
}

function el(tag, attrs, kids) {
  var n = document.createElement(tag);
  if (attrs) Object.keys(attrs).forEach(function (k) {
    if (k === 'text') n.textContent = attrs[k];
    else if (k === 'cls') n.className = attrs[k];
    else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), attrs[k]);
    else n.setAttribute(k, attrs[k]);
  });
  (kids || []).forEach(function (c) { if (c != null) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
  return n;
}
function figNode(n) { var t = AD.figure(n); var d = el('div', { cls: 'fig' }); if (t) d.appendChild(t); return d; }
// 軽い問いにおすすめがあるか（見立てを埋めない出す側は hasRec で知らせる）
function hasRec(q) { return q.hasRec === true || !!q.rec; }
// 画面の名前（たどった道の表示。中の値 start と UI の ID は画面に出さない）
function walkLabel(id) { if (id === 'start') return '（はじめ）'; var f = D.figs.find(function (x) { return x.ui === id; }); return f ? f.title.replace(/^絵 \d+\.\s*画面:\s*/, '') : id; }
// 答えの中の値（free・unknown・ask・rec）を人の言葉にする。候補の記号はそのまま（表示の記号）
var CHOICE_NAME = { free: 'どれでもない・直して書く', unknown: '分からない', ask: 'ほかの人に聞く', rec: 'AI のおすすめでよい' };
function choiceName(v) { return v == null ? '—' : (Object.prototype.hasOwnProperty.call(CHOICE_NAME, v) ? CHOICE_NAME[v] : v); }

// 数: 問い（重い・軽い）、AI が足した行の印、絵の問
function counts() {
  var c = { q: D.qs.length, qDone: 0, heavyLeft: 0, lines: 0, heavyLines: 0, heavyMarked: 0, heavyHidden: 0, lightUnconfirmed: 0, figDone: 0 };
  D.qs.forEach(function (q) { var a = A.qs[q.id]; if (a && a.choice) c.qDone++; else if (q.heavy) c.heavyLeft++; });
  D.reqs.concat(D.ai).forEach(function (l) {
    // 伏せた重い行（◆。答えの後に書く行）は、出すまでは印が付けられないまま重い側に数える（軽い行に数えない）。
    // 出した後（opened）は、印を付けられる行として数える。
    if (l.hidden && !opened(l)) { if (l.heavy) c.heavyHidden++; return; }
    if (!l.markable && !l.hidden) return;
    c.lines++;
    var m = A.marks[l.id];
    if (l.heavy) { c.heavyLines++; if (m && m.mark) c.heavyMarked++; }
    else if (!m || m.mark !== '○') c.lightUnconfirmed++;
  });
  c.figDone = Object.keys(A.figs).filter(function (k) { return (A.figs[k] || '').trim(); }).length + ((A.figNote || '').trim() ? 1 : 0);
  return c;
}
function status() {
  var c = counts(), s = document.getElementById('status');
  s.textContent = '';
  s.appendChild(el('span', null, ['問い ', el('b', { text: c.qDone + ' / ' + c.q }), ' 答えた']));
  s.appendChild(el('span', { cls: c.heavyLeft ? 'bad' : '' }, ['◆ の問いの未回答 ', el('b', { text: String(c.heavyLeft) })]));
  s.appendChild(el('span', { cls: c.heavyLines - c.heavyMarked ? 'bad' : '' }, ['◆ の前提の印 ', el('b', { text: c.heavyMarked + ' / ' + c.heavyLines })]));
  if (c.heavyHidden) s.appendChild(el('span', { cls: 'bad' }, ['答えの後に確かめる ◆ の前提 ', el('b', { text: String(c.heavyHidden) })]));
  s.appendChild(el('span', null, ['確かめていない軽い行 ', el('b', { text: String(c.lightUnconfirmed) })]));
  s.appendChild(el('span', null, ['絵への書き込み ', el('b', { text: String(c.figDone) })]));
}

// 図で全体を見る（s-refs）: 答えなくてよい参考の図。この節の要素が無い殻（前の版の殻）では、節も上の段のボタンも作らない
var SECS = [['s-intro', 'はじめに'], ['s-refs', '図で全体を見る'], ['s-figs', '絵で確かめる'], ['s-walk', '画面をたどる'], ['s-qs', '答えてほしいこと'], ['s-ai', 'AI が足したこと'], ['s-next', '次に聞くこと・言葉'], ['s-out', '書き出す']]
  .filter(function (s) { return !!document.getElementById(s[0]); });
function show(id) {
  SECS.forEach(function (s) { document.getElementById(s[0]).classList.toggle('on', s[0] === id); });
  Array.prototype.forEach.call(document.querySelectorAll('nav button'), function (b) { b.setAttribute('aria-current', String(b.dataset.s === id)); });
  if (id === 's-out') renderOut();
  window.scrollTo(0, 0);
}
var nav = document.getElementById('nav');
// 上の段から「答えてほしいこと」を開いた時は、まだ答えていない最初の問い（全部答えていれば問 1）を出す
var openFirstQuestion = null;
SECS.forEach(function (s, i) { var b = el('button', { text: (i + 1) + '. ' + s[1], onclick: function () { if (s[0] === 's-qs' && openFirstQuestion) openFirstQuestion(); show(s[0]); } }); b.dataset.s = s[0]; nav.appendChild(b); });
document.getElementById('h1').textContent = D.title;
document.title = D.title;

// はじめに
// 自分が確かめる絵が 0 枚で、「図で全体を見る」に出せる図が 1 枚以上ある
var FIRST_REFS = !D.figs.length && (Array.isArray(D.refs) ? D.refs : []).some(function (f) { return f.n != null; });
(function () {
  var s = document.getElementById('s-intro');
  if (LOSES) s.appendChild(el('div', { cls: 'card notice', role: 'alert' }, [
    el('p', null, [el('b', { text: 'この開き方では、閉じると答えが残りません。Edge か Chrome で開いてください。' })]),
    el('p', { text: '開くファイル: ' + pageName() }),
    el('p', { cls: 'muted', text: 'このまま答える時は、閉じる前に必ず「書き出す」で答えを渡してください。' })
  ]));
  s.appendChild(el('div', { cls: 'card' }, [
    el('p', { text: 'この画面で答えます。ファイルを書き換える必要はありません。答えは最後の「書き出す」で、AI に渡す形にします。' }),
    el('ul', null, D.head.map(function (h) { return el('li', { text: h.replace(/\(.*?\.md.*?\)/g, '') }); })),
    el('p', { cls: 'muted', text: '◆ は重い問い・重い前提です（戻せない・影響が広い・業務の決まり・範囲・権限と個人情報）。◆ の問いには、おすすめを置いていません。答えた後に「AI の見立てを見る」で AI の考えを出します。答えないまま書き出した所は「確かめていない」と数え、「そのとおり」とは扱いません。' }),
    LOSES ? null : el('p', { cls: 'muted', text: '途中でやめても、同じブラウザーで開き直せば続きから答えられます（このパソコンの中だけに残ります）。' }),
    // 自分が確かめる絵が 0 枚で、全体の図がある人は、「図で全体を見る」から始める（空の「絵で確かめる」に着かせない）
    FIRST_REFS ? el('button', { cls: 'btn main', text: '全体の図から始める', onclick: function () { show('s-refs'); } })
      : el('button', { cls: 'btn main', text: '絵から始める', onclick: function () { show('s-figs'); } })
  ]));
})();

// 図で全体を見る（答えなくてよい）: その人の「絵で確かめる」に出ていない図（業務の今とこれから・画面の移り変わりなど）。
// 書き込みの欄は置かない（答えの数・書き出しに入れない）。図は全部を絵として出す。図の中の文を替えた所がある時（D.refsNote）だけ、
// 節の冒頭にその 1 文を出す
(function () {
  var s = document.getElementById('s-refs');
  if (!s) return;
  var refs = Array.isArray(D.refs) ? D.refs : [];
  s.appendChild(el('h2', { text: D.refsTitle || '図で全体を見る（答えなくてよい）' }));
  s.appendChild(el('p', { cls: 'muted', text: '要件の表から自動で描いた図です。AI の案で、見ても承認にはなりません。ここは答えなくて構いません。違う所や、足りない画面・操作に気づいたら、「絵で確かめる」の「絵全体について」か、問いの補足の欄に書いてください。' }));
  if (D.refsNote) s.appendChild(el('p', { cls: 'muted', text: D.refsNote }));
  if (!refs.length) s.appendChild(el('p', { cls: 'muted', text: 'ここに出す図は、まだありません。' }));
  refs.forEach(function (f) {
    s.appendChild(el('div', { cls: 'card' }, [
      el('h3', { text: f.title }),
      figNode(f.n)
    ]));
  });
})();

// 絵で確かめる: 1 枚ずつ書き込める。2 枚を並べて比べられる
(function () {
  var s = document.getElementById('s-figs');
  s.appendChild(el('p', { cls: 'muted', text: '要件の表から自動で描いた絵です。画面は低い精度の見本で（見た目は試作で決めます）、表の行は架空の例です。違う所・足りない画面や操作・例の数字のおかしな所を、絵ごとに書いてください。' }));
  // 並べて比べる
  var left = el('select'), right = el('select');
  D.figs.forEach(function (f) { left.appendChild(el('option', { value: f.n, text: '絵 ' + f.n + '. ' + f.title.replace(/^絵 \d+\.\s*/, '') })); right.appendChild(el('option', { value: f.n, text: '絵 ' + f.n + '. ' + f.title.replace(/^絵 \d+\.\s*/, '') })); });
  if (D.figs.length > 1) right.value = D.figs[1].n;
  var cmp = el('div', { cls: 'cmp' });
  function drawCmp() { cmp.textContent = ''; cmp.appendChild(el('div', null, [figNode(left.value)])); cmp.appendChild(el('div', null, [figNode(right.value)])); }
  left.addEventListener('change', drawCmp); right.addEventListener('change', drawCmp);
  var cmpCard = el('details', { cls: 'card' }, [el('summary', { text: '2 枚を並べて比べる' }), el('p', null, ['左: ', left, '　右: ', right]), cmp]);
  cmpCard.addEventListener('toggle', function () { if (cmpCard.open) drawCmp(); });
  // 並べて比べるのは、絵が 2 枚以上の時だけ
  if (D.figs.length > 1) s.appendChild(cmpCard);
  if (!D.figs.length) s.appendChild(el('p', { cls: 'card', text: 'あなたが主に確かめる絵はありません。' + ((Array.isArray(D.refs) ? D.refs : []).length ? '全体の図は「図で全体を見る」にあります。' : '') }));
  D.figs.forEach(function (f) {
    var ta = el('textarea', { placeholder: '絵 ' + f.n + ' で違う所・足りない所（無ければ「無し」と書くと、確かめたことになります）' });
    ta.value = A.figs[f.n] || '';
    ta.addEventListener('input', function () { A.figs[f.n] = ta.value; save(); });
    s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: f.title }), figNode(f.n), ta]));
  });
  if (D.notes.length) s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: '絵の中の ？ の意味（まだ決まっていない所）' }), el('ul', null, D.notes.map(function (n) { return el('li', null, [el('b', { text: n.mark }), ' ' + n.text + ' ', el('span', { cls: 'tag id', text: n.id || '' })]); }))]));
  var all = el('textarea', { placeholder: '絵全体について（足りない絵・流れなど）' });
  all.value = A.figNote || '';
  all.addEventListener('input', function () { A.figNote = all.value; save(); });
  s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: '絵全体について' }), all]));
})();

// 画面をたどる: 操作のボタンで次の画面へ。たどった道は答えと一緒に書き出す
(function () {
  var s = document.getElementById('s-walk');
  if (!D.edges.length) { s.appendChild(el('p', { cls: 'muted', text: 'この用紙には、たどる画面がありません。' })); return; }
  s.appendChild(el('p', { cls: 'muted', text: 'いつもの仕事を思い浮かべて、ボタンを押して画面を移ってください。できない操作・足りない画面・行き止まりがあれば下に書いてください。画面の移り変わりは正本の画面の移り変わりの表から作っています。' }));
  var box = el('div', { cls: 'card walk' });
  s.appendChild(box);
  var path = ['start'];
  var label = walkLabel;
  function draw() {
    box.textContent = '';
    var cur = path[path.length - 1];
    box.appendChild(el('div', { cls: 'path', text: 'たどった道: ' + path.map(label).join(' → ') }));
    if (cur !== 'start') box.appendChild(figNode(D.screens[cur]));
    else box.appendChild(el('p', { text: 'ログインした所です。どこへ進みますか。' }));
    var ops = el('div', { cls: 'ops' });
    D.edges.filter(function (e) { return e.from === cur; }).forEach(function (e) {
      ops.appendChild(el('button', { cls: 'btn', text: e.op + ' → ' + label(e.to), onclick: function () { path.push(e.to); draw(); } }));
    });
    if (!ops.childNodes.length) ops.appendChild(el('span', { cls: 'muted', text: 'この画面から先へ移る操作は、表にありません。' }));
    box.appendChild(ops);
    box.appendChild(el('p', null, [
      el('button', { cls: 'btn', text: '1 つ戻る', onclick: function () { if (path.length > 1) { path.pop(); draw(); } } }), ' ',
      el('button', { cls: 'btn', text: 'この道を残して最初から', onclick: function () { if (path.length > 1) { A.walks.push(path.slice()); save(); } path = ['start']; draw(); } })
    ]));
    box.appendChild(el('p', { cls: 'muted', text: '残した道: ' + (A.walks.length ? A.walks.map(function (w) { return w.map(label).join('→'); }).join(' ／ ') : 'まだありません') }));
  }
  draw();
  var ta = el('textarea', { placeholder: 'たどってみて、できない操作・足りない画面・順番の違い・行き止まり' });
  ta.value = A.walkNote || '';
  ta.addEventListener('input', function () { A.walkNote = ta.value; save(); });
  s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: '画面をたどって気づいたこと' }), ta]));
})();

// 答えてほしいこと: 1 問ずつ。◆ は既定の答え無し。AI の見立ては答えた後にだけ出す（出す側の reveal から受ける）
(function () {
  var s = document.getElementById('s-qs');
  if (!D.qs.length) { s.appendChild(el('p', { cls: 'muted', text: '今回の問いはありません。' })); return; }
  var idx = 0;
  var chips = el('p');
  var body = el('div');
  s.appendChild(chips); s.appendChild(body);
  function a(q) { return A.qs[q.id] || (A.qs[q.id] = { choice: null, text: '', who: '', first: null, sawAi: false, changedAfterAi: false }); }
  // 問いのカードに見立てを出すか（「AI の見立てを見る」を押した問い）。下書きで見たことになっている問いは出す。
  // 伏せた行を出すために見たことにした問い（sawAi）は、押すまでカードに見立てを出さない（ボタンを残す）。
  var SHOWN = {};
  D.qs.forEach(function (q) { if (A.qs[q.id] && A.qs[q.id].sawAi) SHOWN[q.id] = true; });
  // 見立てを出す側から受ける。受けたら見たことにして描き直す。下書きで見たことになっている問いは、描く時に受け直す
  function reveal(q, st) {
    if (REVEALED[q.id] && !REVEALED[q.id].error) return;
    REVEALED[q.id] = { pending: true };
    AD.reveal(q, st.first != null ? st.first : st.choice, function (view, error) {
      if (!view) { REVEALED[q.id] = { error: error || 'AI の見立てを受け取れませんでした。' }; draw(); return; }
      REVEALED[q.id] = view;
      var changed = false;
      // 最初の答えがまだ無ければ、見立てを開いた（伏せた行を出した）時の答えにする
      if (!st.sawAi && st.first == null && st.choice) { st.first = st.choice; changed = true; }
      // 出す側が最初の答えを返した時（board）は、それを最初の答えにする（受けた順で決まる。手元の下書きでは決めない）
      if (q.heavy && typeof view.first === 'string' && view.first !== '') {
        if (st.first !== view.first) { st.first = view.first; changed = true; }
        if (st.choice !== view.first && !st.changedAfterAi) { st.changedAfterAi = true; changed = true; }
      }
      if (!st.sawAi) { st.sawAi = true; changed = true; }
      if (changed) save();
      draw();
    });
  }
  function drawChips() {
    chips.textContent = '';
    D.qs.forEach(function (q, i) {
      var done = A.qs[q.id] && A.qs[q.id].choice;
      chips.appendChild(el('button', { cls: 'btn' + (i === idx ? ' main' : ''), text: '問 ' + q.n + (q.heavy ? ' ◆' : '') + (done ? ' ✓' : ''), onclick: function () { idx = i; draw(); } }));
      chips.appendChild(document.createTextNode(' '));
    });
  }
  function draw() {
    drawChips();
    body.textContent = '';
    var q = D.qs[idx], st = a(q);
    var card = el('div', { cls: 'card' + (q.heavy ? ' heavy' : '') });
    card.appendChild(el('div', null, [q.heavy ? el('span', { cls: 'tag heavy', text: '◆ 重い問い' }) : null, el('span', { cls: 'tag id', text: q.id }), st.choice ? el('span', { cls: 'tag done', text: '答えた' }) : el('span', { cls: 'tag todo', text: 'まだ答えていない' })]));
    card.appendChild(el('h3', { text: '問 ' + q.n + '. ' + q.text }));
    if (q.also) card.appendChild(el('p', null, [el('b', { text: 'あわせて答えてください: ' }), q.also]));
    if (q.trouble) card.appendChild(el('p', { cls: 'muted', text: '決めないと困ること: ' + q.trouble }));
    if (q.approval) card.appendChild(el('p', { cls: 'muted', text: '承認: ' + q.approval }));
    var name = 'q-' + q.id;
    var opts = [];
    if (q.cands.length) q.cands.forEach(function (c) { opts.push([c.label, c.label + ': ' + c.text]); });
    if (!q.heavy && hasRec(q)) opts.push(['rec', 'AI のおすすめでよい（下の「おすすめを見る」で中身を見てから選べます）']);
    opts.push(['free', q.cands.length || hasRec(q) ? 'どれでもない・直して書く' : '書いて答える']);
    opts.push(['unknown', '分からない']);
    opts.push(['ask', 'ほかの人に聞く']);
    opts.forEach(function (o) {
      var r = el('input', { type: 'radio', name: name, value: o[0] });
      if (st.choice === o[0]) r.checked = true;
      if (o[0] === 'rec' && !st.sawAi) r.disabled = true;
      r.addEventListener('change', function () {
        if (st.sawAi && st.choice !== o[0]) st.changedAfterAi = true;
        if (!st.sawAi && st.first == null) st.first = o[0];
        if (!st.sawAi) st.first = o[0];
        // 聞く人の欄は「ほかの人に聞く」の時だけ出す。ほかの答えに変えると欄が消えるので、聞く人も消す
        if (o[0] !== 'ask') st.who = '';
        st.choice = o[0]; save(); draw();
      });
      card.appendChild(el('label', { cls: 'opt' }, [r, ' ', o[1]]));
    });
    // 答えを取り消す（未回答に戻す）。この問いの答えの後に出した伏せた行は、また伏せて印を消す。
    if (st.choice) card.appendChild(el('p', null, [el('button', { cls: 'btn', text: '答えを取り消す', onclick: function () { st.choice = null; st.who = ''; if (!st.sawAi) st.first = null; save(); draw(); } })]));
    var ta = el('textarea', { placeholder: '書いて答える・補足（選んだ理由、会社のやり方など）' });
    ta.value = st.text || '';
    ta.addEventListener('input', function () { st.text = ta.value; save(); });
    card.appendChild(ta);
    if (st.choice === 'ask') { var who = el('input', { type: 'text', placeholder: '誰に聞きますか' }); who.value = st.who || ''; who.addEventListener('input', function () { st.who = who.value; save(); }); card.appendChild(who); }
    // AI の見立て: ◆ は答えた後にだけ見られる。軽い問いは、おすすめを見てから「おすすめでよい」を選べる
    var aiBox = el('div');
    var got = REVEALED[q.id];
    // 下書きで見たことになっているのに、まだ受けていない見立ては、描いた後に受け直す
    var fetchAfter = false;
    var retry = function () { return el('button', { cls: 'btn', text: 'もう一度受け取る', onclick: function () { reveal(q, st); } }); };
    if (got && got.error) aiBox.appendChild(el('p', { cls: 'muted', text: got.error }));
    if (q.heavy) {
      var btn = el('button', { cls: 'btn', text: 'AI の見立てを見る', onclick: function () {
        if (!st.choice) return;
        SHOWN[q.id] = true;
        var have = REVEALED[q.id];
        if (have && !have.error && !have.pending) draw(); else reveal(q, st);
      } });
      if (!st.choice) { btn.disabled = true; btn.title = '先に答えを選んでください'; }
      if (!st.sawAi || !SHOWN[q.id]) aiBox.appendChild(el('p', null, [btn, el('span', { cls: 'muted', text: st.choice ? '　答えを選んだので見られます。見た後に答えを変えても構いません（変えたことも記録します）' : '　先に答えを選ぶと見られます' })]));
      else if (!got || got.pending) { fetchAfter = !got; aiBox.appendChild(el('p', { cls: 'muted', text: 'AI の見立てを受け取っています。' })); }
      else if (got.error) aiBox.appendChild(retry());
      else {
        var v = got.ai;
        var same = v && v.label && st.first === v.label;
        aiBox.appendChild(el('div', { cls: 'ai' }, [
          el('b', { text: 'AI の見立て: ' }),
          v ? (v.label ? (function () { var c = q.cands.find(function (x) { return x.label === v.label; }); return v.label + (c ? ': ' + c.text : '') + ' '; })() : '') + (v.text ? '理由: ' + v.text : '') : 'AI の見立てはありません（人しか知らないこと）',
          v && v.label ? el('div', { cls: 'muted', text: same ? '最初の答えと同じです。' : '最初の答え（' + choiceName(st.first) + '）と違います。違う所を確かめてから決めてください。' }) : null
        ]));
      }
    } else if (hasRec(q)) {
      if (!st.sawAi) aiBox.appendChild(el('button', { cls: 'btn', text: 'おすすめを見る', onclick: function () { reveal(q, st); } }));
      else if (!got || got.pending) { fetchAfter = !got; aiBox.appendChild(el('p', { cls: 'muted', text: 'AI のおすすめを受け取っています。' })); }
      else if (got.error) aiBox.appendChild(retry());
      else aiBox.appendChild(el('div', { cls: 'ai' }, [el('b', { text: 'AI のおすすめ: ' }), got.rec || '']));
    }
    card.appendChild(aiBox);
    card.appendChild(el('p', null, [
      el('button', { cls: 'btn', text: '前の問い', onclick: function () { if (idx > 0) { idx--; draw(); } } }), ' ',
      idx < D.qs.length - 1 ? el('button', { cls: 'btn main', text: '次の問い', onclick: function () { idx++; draw(); } }) : el('button', { cls: 'btn main', text: 'AI が足したことへ', onclick: function () { show('s-ai'); } })
    ]));
    body.appendChild(card);
    if (fetchAfter) reveal(q, st);
  }
  HOOKS.reveal = function (q) { reveal(q, a(q)); };
  openFirstQuestion = function () {
    idx = 0;
    for (var i = 0; i < D.qs.length; i++) { var done = A.qs[D.qs[i].id] && A.qs[D.qs[i].id].choice; if (!done) { idx = i; break; } }
    draw();
  };
  draw();
})();

// AI が足したこと: ○ × ？ を押す。押さない行は「確かめていない」
(function () {
  var s = document.getElementById('s-ai');
  s.appendChild(el('div', { cls: 'card' }, D.aiNotes.map(function (t) { return el('p', { cls: 'muted', text: t }); }).concat([el('p', { cls: 'muted', text: '○ そのとおり / × 違う / ？ 分からない。もう一度押すと外れます。× と ？ には、違う所を書いてください。' })])));
  function row(l, head) {
    // 伏せた行は、after の問いのすべてに答えが入って出した後だけ、文と印のボタンを描く（それまでは DOM に文を出さない）
    var shown = !!l.hidden && opened(l);
    var r = el('div', { cls: 'row' + (l.hidden && !shown ? ' hidden' : '') });
    var left = el('div');
    if (l.markable || shown) {
      var m = A.marks[l.id] || {};
      var marks = el('div', { cls: 'marks' });
      ['○', '×', '？'].forEach(function (k) {
        var b = el('button', { text: k, 'aria-pressed': String(m.mark === k), onclick: function () {
          var cur = A.marks[l.id] || {};
          cur.mark = cur.mark === k ? null : k;
          // 補足の欄は × ？ の時だけ出す。欄が消える時（○ か印なし）は補足も消す（見えない値を下書きにも書き出しにも残さない）
          if (cur.mark !== '×' && cur.mark !== '？') cur.note = '';
          A.marks[l.id] = cur; save(); redraw();
        } });
        marks.appendChild(b);
      });
      left.appendChild(marks);
    } else left.appendChild(el('span', { cls: 'muted', text: l.hidden ? '答えの後に書きます' : '印は要りません' }));
    var right = el('div', null, [l.heavy ? el('span', { cls: 'tag heavy', text: '◆' }) : null, el('span', { cls: 'tag id', text: l.id }), head ? el('span', { cls: 'tag id', text: head }) : null,
      shown ? el('span', { cls: 'tag', text: 'あなたの答えの後に出した行' }) : null, shown ? hiddenText(l) : l.text]);
    if ((l.markable || shown) && A.marks[l.id] && (A.marks[l.id].mark === '×' || A.marks[l.id].mark === '？')) {
      var t = el('input', { type: 'text', placeholder: '違う所・分からない所' });
      t.value = A.marks[l.id].note || '';
      t.addEventListener('input', function () { A.marks[l.id].note = t.value; save(); });
      right.appendChild(t);
    }
    r.appendChild(left); r.appendChild(right);
    return r;
  }
  var list = el('div', { cls: 'card' });
  s.appendChild(list);
  function redraw() {
    list.textContent = '';
    var reqs = D.reqs.filter(function (l) { return l.markable; });
    if (reqs.length) { list.appendChild(el('h3', { text: '要求（★ は AI が足した物）' })); reqs.forEach(function (l) { list.appendChild(row(l)); }); }
    // あなたの答えから書いた行（own）を先頭に出す（用紙のデータでも先頭。書き出しの印の並びは D.ai の並びのまま）。
    var g = null;
    D.ai.filter(function (l) { return l.own; }).concat(D.ai.filter(function (l) { return !l.own; })).forEach(function (l) { if (l.group !== g) { g = l.group; list.appendChild(el('h3', { text: g || 'そのほか' })); } list.appendChild(row(l)); });
  }
  redraw();
  HOOKS.redrawAi = redraw;
  var other = el('textarea', { placeholder: 'ほかに AI が勘違いしていそうな所・どこにも書かれていない仕事' });
  other.value = A.other || '';
  other.addEventListener('input', function () { A.other = other.value; save(); });
  s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: '書かれていない仕事・ほかに気づいたこと' }), other]));
})();

// 次に聞くこと・言葉（読むだけ）
(function () {
  var s = document.getElementById('s-next');
  s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: D.nextTitle }), el('pre', { cls: 'raw', text: D.next.replace(/\*\*/g, '') })]));
  if (D.proto) s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: D.protoTitle }), el('pre', { cls: 'raw', text: D.proto })]));
  var t = el('table', null, [el('tr', null, [el('th', { text: '言葉' }), el('th', { text: '意味' })])]);
  D.gloss.forEach(function (g) { t.appendChild(el('tr', null, [el('td', { text: g.term }), el('td', { text: g.text })])); });
  s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: 'この用紙で使う言葉' }), t]));
})();

// 書き出す: 未回答は未回答として書き出す（お任せにしない）
// 確かめていない物: 答えの無い問い、書き込みの無い絵、印の無い行、伏せた行（ID だけ。中身は答えの後に確かめる）
function unconfirmedOf(p) {
  var L = [];
  p.questions.forEach(function (q) { if (!q.choice) L.push({ kind: 'question', id: q.id, n: q.n, heavy: q.heavy }); });
  p.figures.forEach(function (f) { if (!(f.note || '').trim()) L.push({ kind: 'figure', id: '絵 ' + f.n, n: f.n, heavy: false }); });
  p.marks.forEach(function (m) { if (!m.mark) L.push({ kind: 'mark', id: m.id, heavy: m.heavy }); });
  D.ai.filter(function (l) { return l.hidden && !opened(l); }).forEach(function (l) { L.push({ kind: 'hidden', id: l.id, heavy: l.heavy }); });
  return L;
}
// 書き出しの印の行: 印の付けられる行と、その後ろに、出した伏せた行（D.ai の並び）
function markRows() {
  return D.reqs.concat(D.ai).filter(function (l) { return l.markable; }).concat(D.ai.filter(function (l) { return l.hidden && opened(l); }));
}
var UNCONFIRMED_WORD = { question: '未回答 = 確かめていない', figure: '書き込みなし = 確かめていない', mark: '印なし = 確かめていない', hidden: '確かめていない（答えの後に確かめる）' };
function payload() {
  var c = counts();
  var p = {
    format: 'requirements-answer/1', sheet: D.sheet, person: D.person, version: D.version, exportedAt: new Date().toISOString(),
    // changedAfterAi: 見立てを見た（伏せた行を出したを含む）問いで、最終の答えが最初の答えと違うか
    questions: D.qs.map(function (q) { var a = A.qs[q.id] || {}; return { id: q.id, n: q.n, heavy: q.heavy, choice: a.choice || null, text: a.text || '', who: a.choice === 'ask' ? a.who || '' : '', firstChoice: a.first || null, sawAi: !!a.sawAi, changedAfterAi: !!a.sawAi && !!a.choice && a.first != null && a.choice !== a.first }; }),
    // 書き出す物は画面に見えている物と同じ: 補足は欄を出す × ？ の時だけ、聞く人は「ほかの人に聞く」の時だけ（前の下書きに残った値も出さない）
    marks: markRows().map(function (l) { var m = A.marks[l.id] || {}; var mark = m.mark || null; return { id: l.id, heavy: l.heavy, mark: mark, note: mark === '×' || mark === '？' ? m.note || '' : '' }; }),
    figures: D.figs.map(function (f) { return { n: f.n, title: f.title, note: A.figs[f.n] || '' }; }), figureNote: A.figNote || '',
    walks: A.walks, walkNote: A.walkNote || '', other: A.other || '',
    // 印の無い ◆ の前提には、伏せた ◆ の行（答えの後に確かめる物）を含める。
    counts: { unansweredHeavy: c.heavyLeft, unmarkedHeavy: c.heavyLines - c.heavyMarked + c.heavyHidden, unconfirmedLight: c.lightUnconfirmed }
  };
  p.unconfirmed = unconfirmedOf(p);
  return p;
}
function asText(p) {
  var L = ['【要件の回答】' + p.person + '（' + p.sheet + '、版 ' + p.version + '）'];
  p.questions.forEach(function (q) { L.push('問 ' + q.n + (q.heavy ? ' ◆' : '') + ' ' + q.id + ': ' + (q.choice || '（未回答 = 確かめていない）') + (q.who ? '（聞く人: ' + q.who + '）' : '') + (q.text ? ' / ' + q.text : '') + (q.changedAfterAi ? ' / AI の見立てを見た後に変えた（最初: ' + q.firstChoice + '）' : '')); });
  p.marks.forEach(function (m) { L.push(m.id + (m.heavy ? ' ◆' : '') + ': ' + (m.mark || '（印なし = 確かめていない）') + (m.note ? ' / ' + m.note : '')); });
  D.ai.filter(function (l) { return l.hidden && !opened(l); }).forEach(function (l) { L.push(l.id + (l.heavy ? ' ◆' : '') + ': ' + UNCONFIRMED_WORD.hidden); });
  p.figures.forEach(function (f) { L.push(f.title + ': ' + (f.note || '（' + UNCONFIRMED_WORD.figure + '）')); });
  if (p.figureNote) L.push('絵全体: ' + p.figureNote);
  p.walks.forEach(function (w) { L.push('たどった道: ' + w.map(walkLabel).join(' → ')); });
  if (p.walkNote) L.push('画面をたどって: ' + p.walkNote);
  if (p.other) L.push('ほかに: ' + p.other);
  L.push('未回答の ◆ の問い ' + p.counts.unansweredHeavy + '、印の無い ◆ の前提 ' + p.counts.unmarkedHeavy + '、確かめていない軽い行 ' + p.counts.unconfirmedLight);
  L.push('確かめていない ' + p.unconfirmed.length + ' 件: ' + (p.unconfirmed.length ? p.unconfirmed.map(function (u) { return u.id; }).join('、') : '無し'));
  return L.join('\n');
}
function renderOut() {
  var s = document.getElementById('s-out');
  s.textContent = '';
  var p = payload(), c = p.counts;
  var left = D.qs.filter(function (q) { return q.heavy && !(A.qs[q.id] && A.qs[q.id].choice); });
  s.appendChild(el('div', { cls: 'card' }, [
    el('h3', { text: 'まだの所' }),
    el('p', { text: '未回答の ◆ の問い ' + c.unansweredHeavy + ' 件、印の無い ◆ の前提 ' + c.unmarkedHeavy + ' 件、確かめていない軽い行 ' + c.unconfirmedLight + ' 件。' }),
    left.length ? el('ul', null, left.map(function (q) { return el('li', { text: '問 ' + q.n + ' ◆ ' + q.text }); })) : null,
    el('h3', { text: '確かめていない（' + p.unconfirmed.length + ' 件）' }),
    p.unconfirmed.length ? el('ul', { id: 'unconfirmed' }, p.unconfirmed.map(function (u) { return el('li', { text: u.id + (u.heavy ? ' ◆' : '') + ': ' + UNCONFIRMED_WORD[u.kind] }); })) : el('p', { text: '無し' }),
    el('p', { cls: 'muted', text: '途中でも書き出せます。答えていない所は「確かめていない」として AI に渡り、◆ の物が残る間は、そのまとまりを作り始めません。' })
  ]));
  var ta = el('textarea', { readonly: 'readonly', cls: 'out-text' });
  ta.value = asText(p);
  var msg = el('span', { cls: 'muted' });
  // 書き出しの JSON（保存のボタンと同じ物）。ボタンでファイルを保存できない時に、選んで写してファイルにする
  var json = el('textarea', { id: 'export-json', readonly: 'readonly', cls: 'out-json', 'aria-label': '書き出しの文字（ファイルにする物）' });
  json.value = exportJson(p);
  outAreas = { text: ta, json: json };
  s.appendChild(el('div', { cls: 'card' }, [
    el('h3', { text: '書き出す' }),
    el('p', null, [
      el('button', { cls: 'btn main', text: AD.saveLabel, onclick: function () {
        AD.save(exportJson(payload()), exportName(), function (text) { msg.textContent = text; });
      } }), ' ',
      el('button', { cls: 'btn', text: '文字を写す', onclick: function () {
        ta.select();
        var ok = false; try { ok = document.execCommand('copy'); } catch (e) {}
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(ta.value).then(function () { msg.textContent = '　写しました。AI との会話に貼ってください。'; }, function () { msg.textContent = ok ? '　写しました。' : '　下の文字を選んで写してください。'; });
        else msg.textContent = ok ? '　写しました。AI との会話に貼ってください。' : '　下の文字を選んで写してください。';
      } }), msg
    ]),
    el('p', { cls: 'muted', text: AD.saveNote }),
    ta
  ]));
  s.appendChild(el('div', { cls: 'card' }, [
    el('h3', { text: 'ボタンでファイルを保存できない時' }),
    el('p', { cls: 'muted', text: 'この欄の文字をすべて選んで写し、そのままファイル（名前の例: ' + exportName() + '）にして AI に渡してください。保存のボタンが作るファイルと同じ中身です。答えを変えると、この欄も変わります。' }),
    json
  ]));
}
// 書き出しの JSON の文字と、保存するファイルの名前（保存のボタンと控えの欄で同じ物）
function exportJson(p) { return JSON.stringify(p, null, 1); }
function exportName() { return '回答-' + D.person + '-' + D.version + '.json'; }
// 書き出しの頁の欄（作った後、答えが変わるたびに作り直す）
var outAreas = null;
function refreshOut() {
  if (!outAreas) return;
  var p = payload();
  outAreas.text.value = asText(p);
  outAreas.json.value = exportJson(p);
}

// 下書きで答えが入っている伏せた行は、開き直した時に出し直す（board は見立てを受け直す）
syncHidden();
status();
show('s-intro');
}
})();
