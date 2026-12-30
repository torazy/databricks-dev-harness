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
function hasRec(q) { return q.hasRec === true || (!!q.rec && !noText(q.rec)); }
// 重い問いに AI の見立てがあるか（同じく hasAi）。「—」だけの見立て・おすすめは、無い物として扱う（ボタンも選択肢も出さない）
function noText(v) { return /^(?:|—|-|–|―)$/.test(String(v == null ? '' : v).trim()); }
function hasAi(q) { if (typeof q.hasAi === 'boolean') return q.hasAi; var v = q.ai; return !!v && (!!v.label || !noText(v.text)); }
// 画面の名前（たどった道の表示。中の値 start と UI の ID は画面に出さない）
function walkLabel(id) { if (id === 'start') return '（はじめ）'; var f = D.figs.find(function (x) { return x.ui === id; }); return f ? f.title.replace(/^絵 \d+\.\s*画面:\s*/, '') : id; }
// 答えの中の値（free・unknown・ask・rec）を人の言葉にする。候補の記号はそのまま（表示の記号）
// 「分からない」の続きの選択肢（いつまで・それまでの扱い）
var DEFER_WHENS = ['試作を見て', '使い始める前'];
var DEFER_UNTILS = ['今のまま消さないで残す', '決まるまで作らない', '決まるまで見せない', '決まるまで外へ出さない'];
var CHOICE_NAME = { free: 'どれでもない・直して書く', unknown: '分からない', ask: 'ほかの人に聞く', rec: 'AI のおすすめでよい' };
function choiceName(v) { return v == null ? '—' : (Object.prototype.hasOwnProperty.call(CHOICE_NAME, v) ? CHOICE_NAME[v] : v); }

// 選んだだけでは答えにならない物の、足りない物（空の間は、答えた事に数えない。取り込みでも決まっていない扱いになる）:
// 「（…下に書く）」の候補・「どれでもない・直して書く」は下の欄の文、「ほかの人に聞く」は名前。足りていれば空の文字列
function lacking(q, a) {
  if (!a || !a.choice) return '';
  // 「分からない」の続き: 「よい」は 3 つがそろうまで。重い問いは、続きを選ぶまで・「よくない」は聞く相手（か、自分で調べる）を選ぶまで
  if (a.choice === 'unknown') {
    var d = a.defer || {};
    if (q.amend) return d.self ? '' : AMEND_PICK + '（このままだと、答えた事に数えません）';
    if (d.ok === true) return deferOf(a) ? '' : 'いつまで・誰が・それまでの扱いの 3 つを選んでください（空のままだと、答えた事に数えません）';
    if (!q.heavy && !q.needed) return '';
    if (d.ok == null) return '下の「決まらないまま作り始めてよいですか」も選んでください';
    if (q.noAsk) return d.self ? '' : 'この問いは、もうほかの人には回せません。「自分で調べて、次の画面で答える」を押すか、決めるか、「よい（後で決める）」を選んでください（このままだと、答えた事に数えません）';
    return d.self || askNext(a) ? '' : '誰に聞けば分かるかを選んでください';
  }
  if (a.choice === 'ask') return (a.who || '').trim() ? '' : '誰に聞くかを、下で選ぶか、書いてください（空のままだと、答えた事に数えません）';
  var below = a.choice === 'free';
  for (var i = 0; i < q.cands.length; i++) if (q.cands[i].label === a.choice) below = /下に書く）$/.test(q.cands[i].text);
  return below && !(a.text || '').trim() ? '書く欄に書いてください（この答えは、候補のすぐ下の欄に書いた文が答えになります。空のままだと、答えた事に数えません）' : '';
}
function needsText(q, a) { return lacking(q, a) !== ''; }
// 「分からない」→「よくない（先に決めたい）」の後に選んだ、聞く相手（選んでいなければ空）。
// 選んだ時は「ほかの人に聞く」と同じ形で書き出し、補足の頭に「先に決めたい。」を置く（問いは、その人の次の画面に出る）
// 骨子の直しの問い（自分が頼んだ直しの、前と後）は、頼んだ本人だけが決める。ほかの人には回さず、後で決めるにもしない（作る物の文が決まらないため）
var AMEND_PICK = '前と後のどちらの文で作るかを選んでください。迷う時は「前のまま」を選ぶか、「自分で調べて、次の画面で答える」を押してください';
var ASK_NEXT_NOTE = '先に決めたい。', SELF_LABEL = '自分で調べて、次の画面で答える', SELF_NOTE = 'この問いは、あなたの次の画面にもう一度出ます。';
function askNext(a) { var d = a && a.choice === 'unknown' ? a.defer : null; return d && d.ok === false && !d.self ? (d.ask || '').trim() : ''; }
// 書き出す答え（選んだ物。聞く相手を選んだ「分からない」は「ほかの人に聞く」）
function sentChoice(a) { return askNext(a) ? 'ask' : (a && a.choice) || null; }
function answeredQ(q) { var a = A.qs[q.id]; return !!(a && a.choice) && !needsText(q, a); }
// 数: 問い（重い・軽い）、AI が足した行の印、絵の問
function counts() {
  var c = { q: D.qs.length, qDone: 0, heavyLeft: 0, lines: 0, heavyLines: 0, heavyMarked: 0, heavyHidden: 0, lightUnconfirmed: 0, figDone: 0 };
  D.qs.forEach(function (q) { if (answeredQ(q)) c.qDone++; else if (q.heavy) c.heavyLeft++; });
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
// この人に見せる物が無い段は、段の並びに出さない（番号を詰める）。書く欄（絵全体について・ほかに気づいたこと）は、「書き出す」の前の段に移す。
// 次に聞くことの件数（D.nextCount）の無いデータ（前の版）では、その段を今までどおり出す。
var NO_NEXT = D.nextCount === 0;
var EMPTY = {
  's-refs': !(Array.isArray(D.refs) && D.refs.length),
  's-figs': !D.figs.length,
  's-walk': !D.edges.length,
  's-ai': !(D.reqs.length + D.ai.length),
  's-next': NO_NEXT && !(D.words && D.words.rows.length) && !D.proto && !D.gloss.length
};
var ALL_SECS = [['s-intro', 'はじめに'], ['s-refs', '図で全体を見る'], ['s-figs', '絵で確かめる'], ['s-walk', '画面をたどる'], ['s-qs', '答えてほしいこと'], ['s-ai', 'AI が足したこと'], ['s-next', '次に聞くこと・言葉'], ['s-out', '書き出す']]
  .filter(function (s) { return !!document.getElementById(s[0]); });
var SECS = ALL_SECS.filter(function (s) { return !EMPTY[s[0]]; });
// 出さない段へ移ろうとした時は、その後ろの、出している最初の段へ移る
function shownSection(id) {
  var at = ALL_SECS.map(function (s) { return s[0]; }).indexOf(id);
  for (var i = Math.max(at, 0); i < ALL_SECS.length; i++) if (!EMPTY[ALL_SECS[i][0]]) return ALL_SECS[i];
  return ALL_SECS[ALL_SECS.length - 1];
}
// 無くなった段から移す、書く欄
var CARRY = [];
function show(id) {
  id = shownSection(id)[0];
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
      : el('button', { cls: 'btn main', text: EMPTY['s-figs'] ? '「' + shownSection('s-figs')[1] + '」から始める' : '絵から始める', onclick: function () { show('s-figs'); } })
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
  var allCard = el('div', { cls: 'card' }, [el('h3', { text: '絵全体について' }), all]);
  if (EMPTY['s-figs']) CARRY.push(allCard); else s.appendChild(allCard);
})();

// 画面をたどる: 操作のボタンで次の画面へ。たどった道は答えと一緒に書き出す
(function () {
  var s = document.getElementById('s-walk');
  if (!D.edges.length) { s.appendChild(el('p', { cls: 'muted', text: 'この用紙には、たどる画面がありません。' })); return; }
  s.appendChild(el('p', { cls: 'muted', text: 'いつもの仕事を思い浮かべて、ボタンを押して画面を移ってください。できない操作・足りない画面・行き止まりがあれば下に書いてください。この画面の並びは、要件の「画面の移り変わり」の表から作っています。' }));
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
    AD.reveal(q, st.first != null ? st.first : sentChoice(st), function (view, error) {
      if (!view) { REVEALED[q.id] = { error: error || 'AI の見立てを受け取れませんでした。' }; draw(); return; }
      REVEALED[q.id] = view;
      var changed = false;
      // 最初の答えがまだ無ければ、見立てを開いた（伏せた行を出した）時の答えにする
      if (!st.sawAi && st.first == null && st.choice) { st.first = sentChoice(st); changed = true; }
      // 出す側が最初の答えを返した時（board）は、それを最初の答えにする（受けた順で決まる。手元の下書きでは決めない）
      if (q.heavy && typeof view.first === 'string' && view.first !== '') {
        if (st.first !== view.first) { st.first = view.first; changed = true; }
        if (sentChoice(st) !== view.first && !st.changedAfterAi) { st.changedAfterAi = true; changed = true; }
      }
      if (!st.sawAi) { st.sawAi = true; changed = true; }
      if (changed) save();
      draw();
    });
  }
  function drawChips() {
    chips.textContent = '';
    D.qs.forEach(function (q, i) {
      var done = answeredQ(q);
      chips.appendChild(el('button', { cls: 'btn' + (i === idx ? ' main' : ''), text: '問 ' + q.n + (q.heavy ? ' ◆' : '') + (done ? ' ✓' : ''), onclick: function () { idx = i; draw(); } }));
      chips.appendChild(document.createTextNode(' '));
    });
  }
  function draw() {
    drawChips();
    body.textContent = '';
    var q = D.qs[idx], st = a(q);
    var card = el('div', { cls: 'card' + (q.heavy ? ' heavy' : '') });
    // 答えた・まだの札と「書く欄に書いてください」は、下の欄に書くたびに、描き直さずに書き換える（欄から手が離れないように）
    var tag = el('span'), need = el('p', { cls: 'bad' });
    var mark = function () {
      var done = answeredQ(q);
      tag.className = done ? 'tag done' : 'tag todo'; tag.textContent = done ? '答えた' : 'まだ答えていない';
      need.textContent = lacking(q, st);
    };
    mark();
    card.appendChild(el('div', null, [q.heavy ? el('span', { cls: 'tag heavy', text: '◆ 重い問い' }) : null, el('span', { cls: 'tag id', text: q.id }), tag]));
    card.appendChild(el('h3', { text: '問 ' + q.n + '. ' + q.text }));
    if (q.also) card.appendChild(el('p', null, [el('b', { text: 'あわせて答えてください: ' }), q.also]));
    if (q.troubleParts && q.troubleParts.length) {
      // 前・後・足した物・消した物を、別の行に並べる（名前は決めず、渡された並びのまま。足した物・消した物は字と記号で分かるようにし、色に頼らない）
      card.appendChild(el('p', { cls: 'muted', text: '決めないと困ること: ' + (q.troubleLead || '') }));
      q.troubleParts.forEach(function (part) {
        var sign = part.name === '足した物' ? '＋ ' : part.name === '消した物' ? '− ' : '';
        card.appendChild(el('p', { cls: 'part' }, [el('b', { text: sign + part.name + ': ' }), part.value]));
      });
    } else if (q.trouble) card.appendChild(el('p', { cls: 'muted', text: '決めないと困ること: ' + q.trouble }));
    if (q.approval) card.appendChild(el('p', { cls: 'muted', text: '承認: ' + q.approval }));
    // 前に回した人へ戻ってきた問い: 戻ってきた事を見せる（「ほかの人に聞く」は出さない）
    if (q.returnedText) card.appendChild(el('p', { cls: 'muted', text: q.returnedText }));
    // これまでの答え: ほかの人の「分からない」・「ほかの人に聞く」と、その補足（決まった答えは出さない）。長い補足は切って「続きを見る」で開く
    if (q.before && q.before.length) {
      card.appendChild(el('p', { cls: 'muted', text: 'これまでの答え（「分からない」と「ほかの人に聞く」だけを出しています）:' }));
      q.before.forEach(function (b) {
        var note = b.note || '', long = note.length > 80, open = false, span = el('span');
        var more = long ? el('button', { cls: 'btn', text: '続きを見る', onclick: function () { open = !open; show(); } }) : null;
        var show = function () { span.textContent = b.person + ': ' + b.said + (note ? '。「' + (long && !open ? note.slice(0, 80) + '…' : note) + '」' : ''); if (more) more.textContent = open ? '閉じる' : '続きを見る'; };
        show();
        card.appendChild(el('p', { cls: 'muted' }, [span, more ? ' ' : null, more]));
      });
    }
    // 出口の文（前に誰かが「分からない」と答えた問いで、決める人に出す）
    if (q.exit) card.appendChild(el('p', null, [el('b', { text: q.exit })]));
    // 前に決められなかった人（「分からない」か、ほかの人に回した人）の名前のボタンには、印を付ける
    var said = function (name) { return (q.before || []).filter(function (b) { return b.person === name; })[0]; };
    var dontKnow = function (name) { return !!said(name); };
    var nameText = function (name) { var b = said(name); return !b ? name : name + (b.passed ? '（前に、ほかの人に回しました）' : '（『分からない』と答えています）'); };
    var AGAIN = 'この人は、前にこの問いを決めていません。もう一度聞く事になります。';
    var name = 'q-' + q.id;
    var opts = [];
    if (q.cands.length) q.cands.forEach(function (c) { opts.push([c.label, c.label + ': ' + c.text]); });
    if (!q.heavy && hasRec(q)) opts.push(['rec', 'AI のおすすめでよい（下の「おすすめを見る」で中身を見てから選べます）']);
    opts.push(['free', q.cands.length || hasRec(q) ? 'どれでもない・直して書く' : '書いて答える']);
    opts.push(['unknown', '分からない']);
    if (!q.noAsk && !q.amend) opts.push(['ask', 'ほかの人に聞く']);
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
    ta.addEventListener('input', function () { st.text = ta.value; save(); mark(); drawChips(); });
    card.appendChild(ta);
    card.appendChild(need);
    // 2 つの事を聞く問い（「…は、使い始める前までに決める」の候補がある問い）で「直して書く」を選んだ時: 片方だけ決まっている時の答え方
    var later = q.cands.filter(function (c) { return /は、使い始める前までに決める(?:（それまでは[^（）]*）)?$/.test(c.text); })[0];
    if (later && (st.choice === 'free' || st.choice === later.label)) {
      var rest = later.text.slice(later.text.indexOf('。') + 1);
      var kept = st.choice === 'free' && (st.text || '').indexOf(rest) >= 0;
      card.appendChild(el('p', { cls: 'muted', text: kept ? '「' + rest + '」は、そのまま残してください（残りは、使い始める前までに決める問いとして残ります）。その前の文を、決まっている内容に直してください。'
        : st.choice === 'free' ? '2 つの事を聞いています。片方だけが決まっている時は、下のボタンで文を写して、決まっている方だけを直してください。' : 'この文のとおりの時だけ、選んでください。決まっている方が違う時（年数など）は、下のボタンで文を写して、そこだけを直してください（補足に書いただけでは、答えは上の文のままです）。' }));
      if (!kept) card.appendChild(el('p', null, [el('button', { cls: 'btn', text: 'この文を写して、決まっている方だけを直す', onclick: function () {
        var written = (st.text || '').trim();
        if (st.sawAi && st.choice !== 'free') st.changedAfterAi = true;
        if (!st.sawAi) st.first = 'free';
        st.choice = 'free'; st.text = later.text + (written ? '\n' + written : ''); save(); draw();
      } })]));
    }
    // 「ほかの人に聞く」: 答える人の表の名前は押して選べる（書き違いで別の人にならないように）。表に無い人は書く
    if (st.choice === 'ask') {
      var others = (D.people || []).filter(function (name) { return name !== D.person; });
      if (others.length) card.appendChild(el('p', null, others.reduce(function (list, name) { return list.concat([el('button', { cls: 'btn' + ((st.who || '').trim() === name ? ' main' : ''), text: nameText(name), onclick: function () { st.who = name; save(); draw(); } }), ' ']); }, [])));
      var who = el('input', { type: 'text', placeholder: others.length ? 'ほかの人の時は、名前を書く' : '誰に聞きますか' });
      who.value = st.who || '';
      who.addEventListener('input', function () { st.who = who.value; save(); mark(); drawChips(); });
      card.appendChild(who);
      if (dontKnow((st.who || '').trim())) card.appendChild(el('p', { cls: 'bad', text: AGAIN }));
    }
    // 「分からない」の続き: 決まらないまま作り始めてよいか。「よい」は、いつまで・誰が決めるか・それまでの扱いを選ぶ（扱いだけ書ける）
    if (st.choice === 'unknown') {
      var df = st.defer || (st.defer = { ok: null, when: '', who: '', until: '', untilText: '' });
      // 続きの答えで、書き出す答えが変わる時（聞く相手を選ぶ・外す）: 見立てを見る前なら最初の答えに、見た後なら「変えた」に残す
      var settle = function (change) { var was = sentChoice(st); change(); var now = sentChoice(st); if (st.sawAi) { if (now !== was) st.changedAfterAi = true; } else st.first = now; save(); };
      var pick = function (group, key, value, label) {
        var input = el('input', { type: 'radio', name: 'd-' + group + '-' + q.id, value: String(value) });
        if (df[key] === value) input.checked = true;
        input.addEventListener('change', function () { settle(function () { df[key] = value; }); draw(); });
        return el('label', { cls: 'opt' }, [input, ' ', label]);
      };
      var box = el('div', { cls: 'card' }, q.amend ? [el('p', null, [el('b', { text: 'これは、あなたが骨子で頼んだ直しの確かめです。ほかの人には回さず、作り始める前に決めます。' })])]
        : [el('p', null, [el('b', { text: '決まらないまま作り始めてよいですか' })]),
          pick('ok', 'ok', true, 'よい（後で決める）'), pick('ok', 'ok', false, 'よくない（先に決めたい。決まるまで作り始めません）')]);
      if (q.amend) {
        box.appendChild(el('p', null, [el('button', { cls: 'btn' + (df.self ? ' main' : ''), text: SELF_LABEL, onclick: function () { settle(function () { df.ok = false; df.self = true; df.ask = ''; }); draw(); } })]));
        if (df.self) box.appendChild(el('p', { cls: 'muted', text: SELF_NOTE }));
      }
      if (df.ok === true && !q.amend) {
        box.appendChild(el('p', { cls: 'muted', text: 'いつまでに決めますか' }));
        DEFER_WHENS.forEach(function (w) { box.appendChild(pick('when', 'when', w, w === '試作を見て' ? '試作を見て決める' : '使い始める前までに決める')); });
        box.appendChild(el('p', { cls: 'muted', text: '誰が決めますか' }));
        (D.people || [D.person]).forEach(function (name) { box.appendChild(pick('who', 'who', name, name === D.person ? name + '（あなた）' : name)); });
        box.appendChild(el('p', { cls: 'muted', text: '決まるまで、どう扱いますか' }));
        DEFER_UNTILS.forEach(function (u) { box.appendChild(pick('until', 'until', u, u)); });
        box.appendChild(pick('until', 'until', 'free', 'ほかの扱いを書く'));
        if (df.until === 'free') { var ut = el('input', { type: 'text', placeholder: '決まるまでの扱い（1 文で）' }); ut.value = df.untilText || ''; ut.addEventListener('input', function () { df.untilText = ut.value; save(); }); box.appendChild(ut); }
        if (!deferOf(st)) box.appendChild(el('p', { cls: 'bad', text: '3 つとも選ぶと、「よい」として書き出します（そろうまでは「分からない」だけを書き出します）。' }));
      }
      // もうほかの人に回せない問い（戻ってきた問い）の「よくない」: 聞く相手は選べない。自分で調べる時だけ、同じ人の問いのまま残る
      if (df.ok === false && q.noAsk && !q.amend) {
        box.appendChild(el('p', null, [el('button', { cls: 'btn' + (df.self ? ' main' : ''), text: SELF_LABEL, onclick: function () { settle(function () { df.self = true; df.ask = ''; }); draw(); } })]));
        if (df.self) box.appendChild(el('p', { cls: 'muted', text: SELF_NOTE }));
      }
      // 軽い問いの「分からない」だけの答え: 承認は止めないが、同じ問いがもう一度出る（依頼から立てた軽い問い needed は、答えるまで承認できないので、続きを選んでもらう）
      if (!q.heavy && !q.needed && !q.amend && df.ok == null) box.appendChild(el('p', { cls: 'muted', text: '選ばなくても進めます（承認は止まりません）。その時は、この問いを、次の画面でもう一度聞きます。' }));
      // 「よくない」の続き: 誰に聞けば分かるか。名前を選ぶ（書く）と、この問いはその人の次の画面に出る。自分で調べる時だけ、同じ人の問いのまま残る
      if (df.ok === false && !q.noAsk && !q.amend) {
        box.appendChild(el('p', null, [el('b', { text: 'では、誰に聞けば分かりますか' })]));
        var nexts = (D.people || []).filter(function (name) { return name !== D.person; });
        var chosen = askNext(st);
        box.appendChild(el('p', null, nexts.reduce(function (list, name) { return list.concat([el('button', { cls: 'btn' + (chosen === name ? ' main' : ''), text: nameText(name), onclick: function () { settle(function () { df.self = false; df.ask = name; }); draw(); } }), ' ']); }, []).concat([
          el('button', { cls: 'btn' + (df.self ? ' main' : ''), text: SELF_LABEL, onclick: function () { settle(function () { df.self = true; df.ask = ''; }); draw(); } })])));
        var next = el('input', { type: 'text', placeholder: nexts.length ? 'ほかの人の時は、名前を書く' : '誰に聞けば分かりますか（名前を書く）' });
        next.value = df.self ? '' : df.ask || '';
        next.addEventListener('input', function () { settle(function () { df.self = false; df.ask = next.value; }); mark(); drawChips(); });
        box.appendChild(next);
        if (chosen && dontKnow(chosen)) box.appendChild(el('p', { cls: 'bad', text: AGAIN }));
        box.appendChild(el('p', { cls: 'muted', text: chosen ? '「' + chosen + '」に聞きます。この問いは、その人の次の画面に出ます（あなたが「先に決めたい」と答えた事も残ります）。' : df.self ? SELF_NOTE : '名前を選ぶと、この問いは、その人の次の画面に出ます。' }));
      }
      card.appendChild(box);
    }
    // AI の見立て: ◆ は答えた後にだけ見られる。軽い問いは、おすすめを見てから「おすすめでよい」を選べる
    var aiBox = el('div');
    var got = REVEALED[q.id];
    // 下書きで見たことになっているのに、まだ受けていない見立ては、描いた後に受け直す
    var fetchAfter = false;
    var retry = function () { return el('button', { cls: 'btn', text: 'もう一度受け取る', onclick: function () { reveal(q, st); } }); };
    if (got && got.error) aiBox.appendChild(el('p', { cls: 'muted', text: got.error }));
    if (q.heavy && !hasAi(q)) {
      aiBox.appendChild(el('p', { cls: 'muted', text: 'この問いに、AI の見立てはありません（人しか知らないことです）。' }));
    } else if (q.heavy) {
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
      idx < D.qs.length - 1 ? el('button', { cls: 'btn main', text: '次の問い', onclick: function () { idx++; draw(); } }) : el('button', { cls: 'btn main', text: shownSection('s-ai')[1] + 'へ', onclick: function () { show('s-ai'); } })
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
  // ？ の行の「知っている人」: 名前を押すと、道具が名指しとして読む決まった 1 文を、書いた文の後ろに足す（1 人だけ。もう一度押すと外れる）
  var asking = function (name) { return name + 'に聞いてください。'; };
  function askButtons(l, box) {
    var others = (D.people || []).filter(function (name) { return name !== D.person; });
    if (!others.length) return;
    var m = A.marks[l.id], ends = function (name) { return (m.note || '').slice(-asking(name).length) === asking(name); };
    // 名前の終わりが重なる時は、長い名前を採る（「田中さん」と「情報システムの田中さん」）
    var now = others.filter(ends).sort(function (a, b) { return b.length - a.length; })[0] || null;
    // 書いた本人を選んだ行は、本人の次の画面に出ない（本人の文を、本人の ○ と数える）。ほかの人を選んだ行は、その人の次の画面に出る。
    box.appendChild(el('p', { cls: 'muted', text: now && now === l.saidBy ? '確かめは、書いた本人の「' + now + '」に任せ、この文のまま使います（本人の次の画面には出ません）。違うと思う時は × を押してください。'
      : now ? '「' + now + '」の次の画面に、この行が出ます。'
        : l.saidBy ? 'この行は「' + l.saidBy + '」が書いた文です。分からない時は「' + l.saidBy + '」を押すと、書いた本人に任せて、この文のまま使います。ほかの人が知っている時は、その人の名前を押してください。その人の次の画面に、この行が出ます。'
          : 'ほかの人が知っている時は、名前を押してください。その人の次の画面に、この行が出ます。' }));
    box.appendChild(el('p', null, others.reduce(function (list, name) { return list.concat([el('button', { cls: 'btn' + (now === name ? ' main' : ''), text: name, onclick: function () {
      var own = now ? m.note.slice(0, -asking(now).length) : (m.note || '');
      m.note = now === name ? own : own + (own && !/[。．！？!?\s]$/.test(own) ? '。' : '') + asking(name);
      save(); redraw();
    } }), ' ']); }, [])));
  }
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
      if (A.marks[l.id].mark === '？') askButtons(l, right);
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
  var otherCard = el('div', { cls: 'card' }, [el('h3', { text: '書かれていない仕事・ほかに気づいたこと' }), other]);
  if (EMPTY['s-ai']) CARRY.push(otherCard); else s.appendChild(otherCard);
})();

// 次に聞くこと・言葉（読むだけ）
(function () {
  var s = document.getElementById('s-next');
  // あなたが書いた文をそのまま使った行（読むだけ。行の下で、書いた全文を開ける）
  if (D.words && D.words.rows.length) {
    s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: D.words.title }), el('p', { cls: 'muted', text: D.words.note })].concat(D.words.rows.map(function (w) {
      return el('div', null, [el('p', null, [el('b', { text: '本人の言葉 ' }), w.text + '〔' + w.id + '〕']), el('details', null, [el('summary', { text: '書いた全文を開く（' + w.place + '）' }), el('pre', { cls: 'raw', text: w.full })])]);
    }))));
  }
  if (!NO_NEXT) s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: D.nextTitle }), el('pre', { cls: 'raw', text: D.next.replace(/\*\*/g, '') })]));
  if (D.proto) s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: D.protoTitle }), el('pre', { cls: 'raw', text: D.proto })]));
  var t = el('table', null, [el('tr', null, [el('th', { text: '言葉' }), el('th', { text: '意味' })])]);
  D.gloss.forEach(function (g) { t.appendChild(el('tr', null, [el('td', { text: g.term }), el('td', { text: g.text })])); });
  if (D.gloss.length) s.appendChild(el('div', { cls: 'card' }, [el('h3', { text: 'この用紙で使う言葉' }), t]));
})();

// 書き出す: 未回答は未回答として書き出す（お任せにしない）
// 確かめていない物: 答えの無い問い、書き込みの無い絵、印の無い行、伏せた行（ID だけ。中身は答えの後に確かめる）
function unconfirmedOf(p) {
  var L = [];
  p.questions.forEach(function (q) { var asked = qById(q.id); if (!q.choice || (asked && needsText(asked, A.qs[q.id] || q))) L.push({ kind: 'question', id: q.id, n: q.n, heavy: q.heavy }); });
  p.figures.forEach(function (f) { if (!(f.note || '').trim()) L.push({ kind: 'figure', id: '絵 ' + f.n, n: f.n, heavy: false }); });
  p.marks.forEach(function (m) { if (!m.mark) L.push({ kind: 'mark', id: m.id, heavy: m.heavy }); });
  D.ai.filter(function (l) { return l.hidden && !opened(l); }).forEach(function (l) { L.push({ kind: 'hidden', id: l.id, heavy: l.heavy }); });
  return L;
}
// 書き出しの印の行: 印の付けられる行と、その後ろに、出した伏せた行（D.ai の並び）
function markRows() {
  return D.reqs.concat(D.ai).filter(function (l) { return l.markable; }).concat(D.ai.filter(function (l) { return l.hidden && opened(l); }));
}
// 「確かめていない」の一覧の 1 件の名前。問いは、番号と短い題（内輪の番号を出さない）。ほかは今までどおり。
function unconfirmedName(u) {
  if (u.kind !== 'question') return u.id;
  var q = D.qs.filter(function (x) { return x.id === u.id; })[0];
  var title = q ? String(q.text || '') : '';
  return '問 ' + u.n + (title ? ' ' + (title.length > 30 ? title.slice(0, 30) + '…' : title) : '');
}
var UNCONFIRMED_WORD = { question: '未回答 = 確かめていない', figure: '書き込みなし = 確かめていない', mark: '印なし = 確かめていない', hidden: '確かめていない（答えの後に確かめる）' };
// 書き出す続きの答え（「分からない」の時だけ。「よい」は 3 つがそろった時だけ。そろわない間は null = ただの「分からない」）
function deferOf(a) {
  var d = a && a.choice === 'unknown' ? a.defer : null;
  if (!d || d.ok == null) return null;
  if (d.ok === false) return askNext(a) ? null : { ok: false, when: '', who: '', until: '' };
  var until = (d.until === 'free' ? d.untilText || '' : d.until || '').replace(/[\r\n|]/g, ' ').trim();
  var who = (d.who || '').trim();
  if (DEFER_WHENS.indexOf(d.when) < 0 || !who || !until) return null;
  return { ok: true, when: d.when, who: who, until: until };
}
function payload() {
  var c = counts();
  var p = {
    format: 'requirements-answer/1', sheet: D.sheet, person: D.person, version: D.version, exportedAt: new Date().toISOString(),
    // changedAfterAi: 見立てを見た（伏せた行を出したを含む）問いで、最終の答えが最初の答えと違うか
    questions: D.qs.map(function (q) { var a = A.qs[q.id] || {}; var next = askNext(a); return { id: q.id, n: q.n, heavy: q.heavy, choice: sentChoice(a), text: (next ? ASK_NEXT_NOTE : '') + (a.text || ''), who: a.choice === 'ask' ? a.who || '' : next, firstChoice: a.first || null, sawAi: !!a.sawAi, changedAfterAi: !!a.sawAi && !!a.choice && a.first != null && sentChoice(a) !== a.first }; }),
    // 書き出す物は画面に見えている物と同じ: 補足は欄を出す × ？ の時だけ、聞く人は「ほかの人に聞く」の時だけ（前の下書きに残った値も出さない）
    marks: markRows().map(function (l) { var m = A.marks[l.id] || {}; var mark = m.mark || null; return { id: l.id, heavy: l.heavy, mark: mark, note: mark === '×' || mark === '？' ? m.note || '' : '' }; }),
    figures: D.figs.map(function (f) { return { n: f.n, title: f.title, note: A.figs[f.n] || '' }; }), figureNote: A.figNote || '',
    walks: A.walks, walkNote: A.walkNote || '', other: A.other || '',
    // 印の無い ◆ の前提には、伏せた ◆ の行（答えの後に確かめる物）を含める。
    counts: { unansweredHeavy: c.heavyLeft, unmarkedHeavy: c.heavyLines - c.heavyMarked + c.heavyHidden, unconfirmedLight: c.lightUnconfirmed }
  };
  // 「分からない」の続きの答え（ある問いにだけ欄を足す）
  p.questions.forEach(function (x) { var d = deferOf(A.qs[x.id]); if (d) x.defer = d; });
  // 問い・行・絵ごとの指紋（この画面に出した物の指紋の写し。取り込みが、今の正本と 1 件ずつ照らす）
  if (D.prints) p.prints = D.prints;
  p.unconfirmed = unconfirmedOf(p);
  return p;
}
// 写す文に入れる、「分からない」の続きの答え（書き出しのファイルの defer と同じ中身。取り込みが書く答えの文と同じ言い方）
function deferText(q) {
  var d = q.defer;
  if (!d) return '';
  if (d.ok) return ' / 決まらないまま作り始めてよい（いつまで: ' + d.when + '。決める人: ' + d.who + '。それまでの扱い: ' + d.until + '）';
  var st = A.qs[q.id];
  return ' / 決まらないまま作り始めるのはよくない（先に決めたい）' + (st && st.defer && st.defer.self ? '。自分で調べて、次の画面で答える' : '');
}
function asText(p) {
  var L = ['【要件の回答】' + p.person + '（' + p.sheet + '、版 ' + p.version + '）'];
  p.questions.forEach(function (q) { L.push('問 ' + q.n + (q.heavy ? ' ◆' : '') + ' ' + q.id + ': ' + (q.choice ? choiceName(q.choice) : '（未回答 = 確かめていない）') + (q.who ? '（聞く人: ' + q.who + '）' : '') + deferText(q) + (q.text ? ' / ' + q.text : '') + (q.changedAfterAi ? ' / AI の見立てを見た後に変えた（最初: ' + choiceName(q.firstChoice) + '）' : '')); });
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
  var left = D.qs.filter(function (q) { return (q.heavy || q.needed) && !answeredQ(q); });
  s.appendChild(el('div', { cls: 'card' }, [
    el('h3', { text: 'まだの所' }),
    el('p', { text: '未回答の ◆ の問い ' + c.unansweredHeavy + ' 件、印の無い ◆ の前提 ' + c.unmarkedHeavy + ' 件、○ の付いていない軽い行 ' + c.unconfirmedLight + ' 件（× や ？ を付けた行も数えます）。' }),
    left.length ? el('ul', null, left.map(function (q) { return el('li', { text: '問 ' + q.n + (q.heavy ? ' ◆ ' + q.text : ' ' + q.text + '（答えるまで、承認できません）') }); })) : null,
    el('h3', { text: '確かめていない（' + p.unconfirmed.length + ' 件）' }),
    p.unconfirmed.length ? el('ul', { id: 'unconfirmed' }, p.unconfirmed.map(function (u) { return el('li', { text: unconfirmedName(u) + (u.heavy ? ' ◆' : '') + ': ' + UNCONFIRMED_WORD[u.kind] }); })) : el('p', { text: '無し' }),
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
// 無くなった段の書く欄を、「書き出す」の前の段の終わりに置く
if (CARRY.length) {
  var carryTo = document.getElementById(SECS[Math.max(SECS.length - 2, 0)][0]);
  CARRY.forEach(function (card) { carryTo.appendChild(card); });
}
show('s-intro');
}
})();
