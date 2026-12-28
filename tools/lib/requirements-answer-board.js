// board の回答の頁の出す側（adapter）。board が /answer-board.js で返し、頁は /answer.js（共有の画面の JS）の前に読む。
// 合言葉と答える人は URL の fragment（#token=…&person=…）から読む（クエリには置かない）。/api/requirements/* に X-Board-Token で付ける。
// AI の見立ては頁に埋めない。問いごとに最初の答えを送り、board が受けた後に返す見立てだけを出す。
// 重い問いは board が記録した最初の答え（応答の first.choice）も done({ ai, rec, first }) で共有の画面に渡す（最初の答えは board が受けた順で決まる）。
// 絵は /api/requirements/figure の SVG の文字を DOMParser で読み、script・foreignObject・on 属性・外への参照を外してから importNode で入れる。
// HTML の文字として要素に入れる書き方、要素の on 性質への代入、外への URL は書かない（board の CSP と試験に合わせる）。
// 試作の画面へのリンクだけは、手元（loopback）の URL を /api/requirements/prototypes からデータとして受け、
// ここでも同じ規則（requirements-prototype.mjs の prototypeUrlProblem）で確かめてから、新しいタブで開く a 要素の href に付ける。
(function () {
'use strict';
var params = new URLSearchParams(location.hash.slice(1));
var token = params.get('token') || '';
var person = params.get('person') || '';
var version = null;
var svgs = {};
var names = [];

function api(path, body) {
  var headers = { 'X-Board-Token': token };
  var opts = { method: body === undefined ? 'GET' : 'POST', headers: headers, cache: 'no-store', credentials: 'same-origin' };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = body; }
  return fetch(path, opts).then(function (response) {
    var read = /json/.test(String(response.headers && response.headers.get ? response.headers.get('Content-Type') : 'application/json')) ? response.json() : response.text();
    return read.then(function (data) { return { status: response.status, data: data }; }, function () { return { status: response.status, data: null }; });
  });
}
function reason(reply, fallback) { return (reply && reply.data && reply.data.error) || (fallback + '（' + (reply ? reply.status : '不明') + '）'); }
function node(tag, text, cls) { var n = document.createElement(tag); if (text) n.textContent = text; if (cls) n.className = cls; return n; }
function notice(text) {
  var s = document.getElementById('s-intro');
  s.classList.add('on');
  s.appendChild(node('p', text, 'muted'));
}
function link(href, text) { var a = node('a', text); a.setAttribute('href', href); return a; }
function hashFor(name) { return '#' + new URLSearchParams({ token: token, person: name }).toString(); }

// 答える人を選ぶ（fragment に person が無い時）。選ぶと fragment が変わり、頁を読み直す。
function chooser() {
  document.getElementById('h1').textContent = '要件の回答';
  if (!token) { notice('端末に出た board の URL（#token= の付いたもの）から開き直してください。'); return; }
  api('/api/requirements').then(function (reply) {
    if (reply.status !== 200 || !reply.data) { notice(reason(reply, '要件を読めません')); return; }
    if (!reply.data.available) { notice(reply.data.reason || '形 3 の要件の正本の組がありません。'); return; }
    var s = document.getElementById('s-intro');
    s.classList.add('on');
    s.appendChild(node('p', '答える人を選んでください。'));
    var list = node('ul');
    reply.data.people.forEach(function (entry) {
      var li = node('li');
      li.appendChild(link('/answer' + hashFor(entry.person), entry.person));
      li.appendChild(document.createTextNode(entry.preparing ? '（準備中: AI が雛形を埋めて回答の画面を作り直すまで答えられません）' : '（問い ' + entry.questions + ' 件、うち重い問い ' + entry.heavyQuestions + ' 件、絵 ' + entry.figures + ' 枚）'));
      list.appendChild(li);
    });
    s.appendChild(list);
  }, function (error) { notice('読めませんでした: ' + error.message); });
}

// 試作の URL が規則に合うか（http か https、host は localhost・127.0.0.1・[::1]、ポートと経路は任意。
// 利用者名とパスワード・? ・#・空白と制御文字・\・2,048 字を超える物は外す）。合わない値には href を付けない。
var PROTOTYPE_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
function prototypeUrlOk(value) {
  if (typeof value !== 'string' || value === '' || value.length > 2048) return false;
  if (/[\u0000- \u007f\\?#]/.test(value)) return false;
  var url;
  try { url = new URL(value); } catch (e) { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (PROTOTYPE_HOSTS.indexOf(url.hostname) < 0) return false;
  // 書いた文字のまま href にするので、書いた形も「scheme//host」で始まり、その後がポートか経路か終わりであることを確かめる。
  var head = url.protocol + '//' + url.hostname;
  if (value.slice(0, head.length).toLowerCase() !== head) return false;
  return /^(?::\d{1,5})?(?:\/|$)/.test(value.slice(head.length));
}

// 記録した時刻（UTC の ISO の文字）を、表示の時だけ手元の時刻（例 2026-12-07 07:53）にする。読めなければ「不明」。
function localTime(value) {
  var at = new Date(String(value));
  if (!value || isNaN(at.getTime())) return '不明';
  function two(n) { return (n < 10 ? '0' : '') + n; }
  return at.getFullYear() + '-' + two(at.getMonth() + 1) + '-' + two(at.getDate()) + ' ' + two(at.getHours()) + ':' + two(at.getMinutes());
}

// 「試作の画面を開く」の欄。記録が無ければ出さない。どの節を開いていても見えるよう、最初の節の前に置く。
// 記録が壊れている時（応答の problem）は、記録が無い時と分かるよう、欄に理由を 1 行出す（URL の中身は出さない）。
function showPrototypes() {
  api('/api/requirements/prototypes').then(function (reply) {
    if (reply.status !== 200 || !reply.data) return;
    var links = Array.isArray(reply.data.links) ? reply.data.links : [];
    var excluded = Number(reply.data.excluded) || 0;
    var problem = typeof reply.data.problem === 'string' && reply.data.problem ? reply.data.problem : '';
    if (!links.length && !excluded && !problem) return;
    var box = node('div', null, 'card');
    box.setAttribute('id', 'prototypes');
    box.appendChild(node('h3', '試作の画面を開く'));
    box.appendChild(node('p', '手元で動かしている試作の画面です。押すと新しいタブで開きます。開けない時（試作が止まっている時など）は、AI に試作の起動を頼んでください。', 'muted'));
    if (links.length) {
      var list = node('ul');
      links.forEach(function (entry) {
        var li = node('li');
        var url = String(entry.url);
        li.appendChild(node('b', String(entry.name) + '（' + String(entry.screen) + '）'));
        li.appendChild(document.createTextNode(' '));
        if (prototypeUrlOk(url)) {
          var a = node('a', url);
          a.setAttribute('href', url);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          li.appendChild(a);
        } else li.appendChild(node('span', url + '（手元の宛先ではないので開きません）', 'muted'));
        li.appendChild(node('span', '　記録した時刻: ' + localTime(entry.recordedAt), 'muted'));
        list.appendChild(li);
      });
      box.appendChild(list);
    }
    if (problem) box.appendChild(node('p', '試作のリンクの記録を使えません: ' + problem + '（AI に requirements prototype clear で空にしてから記録し直すよう頼んでください）', 'muted'));
    if (excluded) {
      var reasons = (Array.isArray(reply.data.excludedReasons) ? reply.data.excludedReasons : []).map(function (entry) { return String(entry.screen) + ': ' + String(entry.reason); });
      box.appendChild(node('p', '規則に外れる記録 ' + excluded + ' 件は出していません。' + (reasons.length ? '理由: ' + reasons.join(' ／ ') : ''), 'muted'));
    }
    var first = document.getElementById('s-intro');
    first.parentNode.insertBefore(box, first);
  }, function () { /* 欄を出さないだけ。答える頁は使える */ });
}

// 絵の SVG から、動く物・外を指す物を外す（CSP でも止まるが、頁に入れる前に外す）。
function clean(root) {
  var all = [root].concat(Array.prototype.slice.call(root.getElementsByTagName('*')));
  all.forEach(function (el) {
    var tag = String(el.localName || el.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'foreignobject') { if (el.parentNode) el.parentNode.removeChild(el); return; }
    Array.prototype.slice.call(el.attributes || []).forEach(function (attr) {
      var name = String(attr.name).toLowerCase();
      if (name.slice(0, 2) === 'on' || ((name === 'href' || name === 'xlink:href') && String(attr.value).charAt(0) !== '#')) el.removeAttribute(attr.name);
    });
  });
  return root;
}
function placeSvg(box, text) {
  var parsed = new DOMParser().parseFromString(text, 'image/svg+xml');
  var root = parsed.documentElement;
  if (!root || String(root.localName || root.tagName).toLowerCase() !== 'svg') { box.textContent = '絵を読めませんでした。'; return; }
  box.appendChild(document.importNode(clean(root), true));
}

var adapter = {
  load: function (done) {
    if (!token || !person) { chooser(); return; }
    api('/api/requirements/sheet?person=' + encodeURIComponent(person)).then(function (reply) {
      if (reply.status !== 200 || !reply.data || !reply.data.data) { document.getElementById('h1').textContent = '要件の回答'; notice(reason(reply, '回答の頁を読めません')); return; }
      version = reply.data.version;
      names = reply.data.figures || [];
      done(reply.data.data);
      showPrototypes();
    }, function (error) { notice('読めませんでした: ' + error.message); });
  },
  figure: function (n) {
    var name = names[Number(n) - 1];
    if (!name) return null;
    var box = node('div', null, 'fig-svg');
    if (Object.prototype.hasOwnProperty.call(svgs, name)) { placeSvg(box, svgs[name]); return box; }
    box.textContent = '絵を読み込んでいます。';
    api('/api/requirements/figure?person=' + encodeURIComponent(person) + '&name=' + encodeURIComponent(name)).then(function (reply) {
      box.textContent = '';
      if (reply.status !== 200 || typeof reply.data !== 'string') { box.textContent = reason(reply, '絵を読めません'); return; }
      svgs[name] = reply.data;
      placeSvg(box, reply.data);
    }, function (error) { box.textContent = '絵を読めませんでした: ' + error.message; });
    return box;
  },
  reveal: function (q, choice, done) {
    var body = JSON.stringify({ person: person, version: version, question: q.id, choice: choice == null ? null : choice });
    api('/api/requirements/reveal', body).then(function (reply) {
      if (reply.status !== 200 || !reply.data) { done(null, reason(reply, 'AI の見立てを受け取れませんでした')); return; }
      // first: board が受けた順で決めた最初の答え（重い問いだけ）。画面はこれで「最初の答え」と「見立てを見た」を決める。
      var first = reply.data.first && typeof reply.data.first.choice === 'string' ? reply.data.first.choice : null;
      var view = { ai: reply.data.ai || null, rec: reply.data.rec || null };
      if (first) view.first = first;
      // rows: 結ぶ問いの最初の答えをすべて board が受けた、伏せた行の文（{ id, text }）。画面はこれで行の文と印を出す。
      if (Array.isArray(reply.data.rows)) view.rows = reply.data.rows;
      done(view);
    }, function (error) { done(null, 'AI の見立てを受け取れませんでした: ' + error.message); });
  },
  saveLabel: '答えを board に送って取り込む',
  saveNote: '送ると board が受け取りの記録を残し、取り込みの道具（requirements import）が正本の「回答の記録」に足します。版が変わっていれば取り込みません。途中で送っても、答えていない所は「確かめていない」として渡ります。',
  save: function (json, name, report) {
    report('　送っています…');
    api('/api/requirements/answer', json).then(function (reply) {
      var data = reply.data || {};
      if (reply.status === 200 && data.ok) report('　' + (data.message || '取り込みました。') + ' 受け取りの記録: ' + (data.receiptPath || ''));
      else report('　取り込めませんでした: ' + (data.error || ('理由不明（' + reply.status + '）')));
    }, function (error) { report('　送れませんでした: ' + error.message); });
  }
};
window.RequirementsAnswerAdapter = adapter;
window.addEventListener('hashchange', function () { location.reload(); });
})();
