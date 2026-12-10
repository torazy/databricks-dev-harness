// 関門の判断の頁（board が /decision.js で返す）。殻は decision-page-board.html、見た目は decision-page-board.css。
// 合言葉・作業記録・関門は URL の fragment（#token=…&session=…&gate=…）から読む（クエリには置かない）。/api/gates/* に X-Board-Token で付ける。
// 頁の中身（見せる物・頁の版・確かめる項目）は /api/gates/page のデータで、控えの頁（approval page --write）と同じ buildDecisionPage の結果。
// 人は項目ごとに ○（確かめた）・×（違う）・？（分からない）を付け、選ぶ項目は選択肢から 1 つを選ぶ。全部 ○ と選択がそろうまで承認のボタンは押せず、
// × か ？（本番に出す版の「見送る」を含む）がある時は差し戻しだけが押せる。AI の見立て（おすすめ）は出さない。
// 要素は createElement と textContent で作る。HTML の文字として要素に入れる書き方、要素の on 性質への代入、外への URL は書かない（board の CSP と試験に合わせる）。
(function () {
'use strict';
var params = new URLSearchParams(location.hash.slice(1));
var token = params.get('token') || '';
var session = params.get('session') || '';
var gate = params.get('gate') || '';
var main = document.getElementById('decision');
var ui = null;

function api(path, body) {
  var headers = { 'X-Board-Token': token };
  var opts = { method: body === undefined ? 'GET' : 'POST', headers: headers, cache: 'no-store', credentials: 'same-origin' };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = body; }
  return fetch(path, opts).then(function (response) {
    return response.json().then(function (data) { return { status: response.status, data: data }; }, function () { return { status: response.status, data: null }; });
  });
}
function reason(reply, fallback) { return (reply && reply.data && reply.data.error) || (fallback + '（' + (reply ? reply.status : '不明') + '）'); }
function node(tag, text, cls) { var n = document.createElement(tag); if (text !== undefined && text !== null && text !== '') n.textContent = String(text); if (cls) n.className = cls; return n; }
function boardLink() { var a = node('a', 'board に戻る'); a.setAttribute('href', '/#' + new URLSearchParams({ token: token }).toString()); return a; }
function textButton(text, action, cls) { var b = node('button', text, cls); b.setAttribute('type', 'button'); b.addEventListener('click', action); return b; }

// 試作の URL が規則に合うか（requirements-prototype.mjs の prototypeUrlProblem と同じ規則。手元の loopback の http か https だけ）。合わない値には href を付けない。
var PROTOTYPE_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
function prototypeUrlOk(value) {
  if (typeof value !== 'string' || value === '' || value.length > 2048) return false;
  if (/[\u0000- \u007f\\?#]/.test(value)) return false;
  var url;
  try { url = new URL(value); } catch (e) { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (PROTOTYPE_HOSTS.indexOf(url.hostname) < 0) return false;
  var head = url.protocol + '//' + url.hostname;
  if (value.slice(0, head.length).toLowerCase() !== head) return false;
  return /^(?::\d{1,5})?(?:\/|$)/.test(value.slice(head.length));
}

function problem(text, next) {
  main.textContent = '';
  main.appendChild(node('h1', '関門の判断の頁'));
  var box = node('section');
  box.appendChild(node('p', text, 'error'));
  if (next) box.appendChild(node('p', '次の手: ' + next));
  box.appendChild(boardLink());
  main.appendChild(box);
}

function load() {
  if (!token || !session || !gate) { problem('board の「確かめて答える」のリンク（端末に出た URL から開いた board の #token= の付いたもの）から開き直してください。'); return undefined; }
  main.textContent = '';
  main.appendChild(node('p', '読み込み中…', 'muted'));
  return api('/api/gates/page?' + new URLSearchParams({ session: session, gate: gate }).toString()).then(function (reply) {
    if (reply.status !== 200 || !reply.data || reply.data.ok !== true) { problem(reason(reply, '頁を開けません'), reply.data && reply.data.next); return; }
    render(reply.data);
  }, function (error) { problem('読めませんでした: ' + error.message); });
}

// 選べる答え。check の項目は ○・×・？、choice の項目は選択肢と ？。
function optionsOf(item) {
  if (item.kind === 'choice') return item.choices.map(function (choice) { return { value: choice.value, text: choice.label }; }).concat([{ value: 'unknown', text: '？ 分からない' }]);
  return [{ value: 'ok', text: '○ 確かめた' }, { value: 'ng', text: '× 違う' }, { value: 'unknown', text: '？ 分からない' }];
}
function isSkip(item, answer) { return item.id === 'deploy-version' && answer === 'skip'; }

function itemNode(item) {
  var box = node('div', null, 'item');
  box.setAttribute('data-item', item.id);
  box.appendChild(node('h3', item.label + '（' + item.id + '）'));
  var facts = node('ul');
  (item.facts || []).forEach(function (fact) { facts.appendChild(node('li', fact)); });
  box.appendChild(facts);
  if (item.link && prototypeUrlOk(item.link)) {
    var line = node('p');
    var a = node('a', '試作の画面を開く: ' + item.link);
    a.setAttribute('href', item.link);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    line.appendChild(a);
    box.appendChild(line);
  }
  var row = node('div', null, 'answers');
  ui.buttons[item.id] = optionsOf(item).map(function (option) {
    var b = textButton(option.text, function () { ui.answers[item.id] = option.value; refresh(); });
    b.setAttribute('data-answer', option.value);
    b.setAttribute('aria-pressed', 'false');
    row.appendChild(b);
    return b;
  });
  box.appendChild(row);
  var note = node('textarea', null, 'item-note');
  note.setAttribute('maxlength', '1000');
  note.setAttribute('rows', '1');
  note.setAttribute('aria-label', item.id + ' の書き添え（任意）');
  note.setAttribute('placeholder', '書き添え（任意）');
  note.setAttribute('data-note', item.id);
  note.addEventListener('input', function () { ui.notes[item.id] = note.value; });
  box.appendChild(note);
  return box;
}

function filesNode(files) {
  var box = node('section');
  box.appendChild(node('h2', '見せる物（承認が固定するファイル）'));
  var omitted = files.filter(function (file) { return file.text === null; });
  var bytes = omitted.reduce(function (sum, file) { return sum + (file.bytes || 0); }, 0);
  box.appendChild(node('p', 'ファイル ' + files.length + ' 件。頁に中身を出していないファイル: ' + omitted.length + ' 件・計 ' + bytes + ' バイト。秘密らしい文字列は [REDACTED] に伏せています。', 'muted'));
  files.forEach(function (file) {
    var details = node('details');
    details.appendChild(node('summary', file.path + '（' + file.bytes + ' バイト）'));
    details.appendChild(node('p', 'sha256: ' + file.sha256, 'muted'));
    if (file.text === null) details.appendChild(node('p', file.omitted || '頁に中身を出していません', 'error'));
    else {
      if (file.redacted) details.appendChild(node('p', '秘密らしい文字列を伏せました。', 'muted'));
      details.appendChild(node('pre', file.text));
    }
    box.appendChild(details);
  });
  return box;
}

function render(page) {
  ui = { page: page, answers: {}, notes: {}, buttons: {}, sending: false, finished: false };
  main.textContent = '';
  main.appendChild(node('h1', '判断の頁: ' + page.label));
  var head = node('section');
  head.appendChild(node('p', page.note, 'notice'));
  if (page.deployNote) head.appendChild(node('p', page.deployNote, 'notice'));
  head.appendChild(node('p', '見せる物と事実を確かめ、項目ごとに ○（確かめた）・×（違う）・？（分からない）を付けてください。選ぶ項目は選択肢から 1 つを選びます。全部 ○ と選択がそろうと承認でき、× か ？ がある時は差し戻しだけができます。'));
  var table = node('table');
  [['作業記録', page.session], ['関門', page.label + '（' + page.gate + '）'], ['頁の版', page.version]].forEach(function (pair) {
    var tr = node('tr');
    tr.appendChild(node('th', pair[0]));
    tr.appendChild(node('td', pair[1]));
    table.appendChild(tr);
  });
  head.appendChild(table);
  head.appendChild(boardLink());
  main.appendChild(head);

  var items = node('section');
  items.appendChild(node('h2', '確かめる項目'));
  if (!page.items.length) items.appendChild(node('p', '確かめる項目がありません。', 'muted'));
  page.items.forEach(function (item) { items.appendChild(itemNode(item)); });
  main.appendChild(items);
  main.appendChild(filesNode(page.files || []));

  var answer = node('section');
  answer.appendChild(node('h2', '答える'));
  var actorLabel = node('label', '名前（記録に残す表示の名。本人確認はしません）');
  actorLabel.setAttribute('for', 'decision-actor');
  ui.actorField = node('input');
  ui.actorField.setAttribute('id', 'decision-actor');
  ui.actorField.setAttribute('type', 'text');
  ui.actorField.setAttribute('maxlength', '100');
  ui.actorField.setAttribute('autocomplete', 'name');
  var noteLabel = node('label', '書き添え（任意。承認でも差し戻しでも証拠のファイルに残ります）');
  noteLabel.setAttribute('for', 'decision-note');
  ui.noteField = node('textarea');
  ui.noteField.setAttribute('id', 'decision-note');
  ui.noteField.setAttribute('rows', '3');
  ui.noteField.setAttribute('maxlength', '4000');
  ui.state = node('p', '', 'muted');
  ui.state.setAttribute('id', 'decision-state');
  ui.approve = textButton('承認を記録する', function () { submit('approve'); }, 'primary');
  ui.approve.setAttribute('id', 'decision-approve');
  ui.giveBack = textButton('差し戻す', function () { submit('return'); }, 'danger');
  ui.giveBack.setAttribute('id', 'decision-return');
  var actions = node('div', null, 'actions');
  actions.appendChild(ui.approve);
  actions.appendChild(ui.giveBack);
  ui.resultBox = node('div');
  ui.resultBox.setAttribute('id', 'decision-result');
  [actorLabel, ui.actorField, noteLabel, ui.noteField, ui.state, actions, ui.resultBox].forEach(function (child) { answer.appendChild(child); });
  main.appendChild(answer);
  refresh();
}

// 答えのそろい方。承認は全部の項目が ○ か選択肢（見送る・？ を除く）の時だけ、差し戻しは × か ？ か見送るがある時だけ。
function summary() {
  var missing = 0, concerns = 0, skip = false;
  ui.page.items.forEach(function (item) {
    var answer = ui.answers[item.id];
    if (!answer) missing += 1;
    else if (isSkip(item, answer)) skip = true;
    else if (answer === 'ng' || answer === 'unknown') concerns += 1;
  });
  return { missing: missing, concerns: concerns, skip: skip, canApprove: missing === 0 && concerns === 0 && !skip, canReturn: concerns > 0 || skip };
}

function refresh() {
  var locked = ui.sending || ui.finished;
  ui.page.items.forEach(function (item) {
    ui.buttons[item.id].forEach(function (b) {
      var on = b.getAttribute('data-answer') === ui.answers[item.id];
      b.className = on ? 'chosen' : '';
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.disabled = locked;
    });
  });
  var s = summary();
  ui.approve.disabled = locked || !s.canApprove;
  ui.giveBack.disabled = locked || !s.canReturn;
  if (ui.finished) ui.state.textContent = '記録しました。この頁ではもう答えられません。';
  else if (s.canApprove) ui.state.textContent = '全部の項目が ○ と選択でそろいました。承認できます。';
  else ui.state.textContent = '答えていない項目 ' + s.missing + ' 件・× か ？ ' + s.concerns + ' 件' + (s.skip ? '・本番に出す版は「見送る」' : '') + '。'
    + (s.canReturn ? '承認はできません。差し戻しだけができます。' : '全部の項目に ○ と選択がそろうまで、承認のボタンは押せません。');
}

function show(ok, text, data) {
  ui.resultBox.textContent = '';
  var box = node('div', null, 'result ' + (ok ? 'ok' : 'ng'));
  box.appendChild(node('p', text));
  if (data && data.next) box.appendChild(node('p', '次の手: ' + data.next));
  if (data && data.receiptPath) box.appendChild(node('p', '受領証: ' + data.receiptPath, 'muted'));
  if (data && data.evidencePath) box.appendChild(node('p', '証拠のファイル: ' + data.evidencePath, 'muted'));
  if (!ok && /見た後に変わった/.test(text)) box.appendChild(textButton('頁を読み直す', function () { load(); }));
  box.appendChild(boardLink());
  ui.resultBox.appendChild(box);
}

function submit(decision) {
  if (ui.sending || ui.finished) return;
  var s = summary();
  if (decision === 'approve' ? !s.canApprove : !s.canReturn) return;
  var actor = String(ui.actorField.value || '').trim();
  if (!actor) { show(false, '名前を書いてください。'); return; }
  var checks = ui.page.items.filter(function (item) { return ui.answers[item.id]; }).map(function (item) {
    var entry = { id: item.id, answer: ui.answers[item.id] };
    var note = String(ui.notes[item.id] || '').trim();
    if (note) entry.note = note;
    return entry;
  });
  ui.sending = true;
  refresh();
  // 頁を開いた時に受け取った版と出す版の HEAD を送り、サーバーが押した時の物と比べる（見た後に変わった物を記録しない）。
  var body = JSON.stringify({ session: session, gate: gate, actor: actor, version: ui.page.version, gitHead: ui.page.gitHead || null, checks: checks, note: String(ui.noteField.value || ''), decision: decision });
  api('/api/gates/answer', body).then(function (reply) {
    ui.sending = false;
    var data = reply.data || {};
    if (reply.status === 200 && data.ok === true) { ui.finished = true; show(true, data.message || '記録しました。', data); }
    else show(false, data.error || ('記録できません（' + reply.status + '）'), data);
    refresh();
  }, function (error) {
    ui.sending = false;
    show(false, '送れませんでした: ' + error.message);
    refresh();
  });
}

window.addEventListener('hashchange', function () { location.reload(); });
load();
})();
