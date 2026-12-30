// 案件の board の待ち受けと画面。
// 読むのは部分 A（readProjectBoardState・readProductDocument）と部分 C（readActivity）、関門の応答は部分 B（gateActions・decisionPageData・answerGate）。
// この部品はファイルを書かない。書くのは answerGate（証拠のファイル、承認の押下ごとの使い捨ての受領、既存の CLI が作る受領証）だけで、守りをすべて通った POST の時だけ呼ぶ。
// 関門の判断の頁（/decision と /api/gates/page・/api/gates/answer）も、要件の回答の頁と同じ守り（token・Host・Origin・JSON・64 KiB・書き込み口 1 本ずつ）と同じ CSP の中に置く。
// 待ち受けは 127.0.0.1 だけ。/api/* は起動ごとの token（X-Board-Token）・Host・Origin を確かめる。画面は外部の資源を読まず、
// インラインの script・style・on 属性を使わない（CSP が default-src 'self'）。import は node: と相対パスだけ。
// 要件の回答の頁（/answer と /api/requirements/*）は形 3 の要件の正本の組がある時だけ中身を返す。処理は project-board-answers.mjs。
// 回答の頁も同じ守り（token・Host・Origin・JSON・64 KiB・書き込み口 1 本ずつ）と同じ CSP の中に置く。
// 試作の画面へのリンク（/api/requirements/prototypes）も同じ守りの中で、手元（loopback）の URL だけをデータとして返す。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from './shared.mjs';
import { readProductDocument, readProjectBoardState, REQUIREMENT_VIEWS_WITHHELD_NOTE } from './project-board-state.mjs';
import { answerGate, decisionPageData, gateActions } from './project-board-gates.mjs';
import { readActivity, unboundConversations } from './project-board-activity.mjs';
import { readClaims } from './work-claims.mjs';
import { BoardAnswerError, createRequirementAnswers } from './project-board-answers.mjs';
import { ANSWER_PAGE_ASSETS } from './requirements-views.mjs';

export const DEFAULT_BOARD_PORT = 4180;
export const BODY_LIMIT = 64 * 1024;
// 大きすぎる本文は、ここまでは読み捨ててから 413 を返す（それを超えたら接続を切る）。
const DRAIN_LIMIT = 1024 * 1024;
// Claude Code の記録は大きいので、続けて読まないよう覚えておく時間。
export const ACTIVITY_CACHE_MS = 5000;
export const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
});
const ROUTES = Object.freeze({
  '/': ['GET'], '/board.js': ['GET'], '/board.css': ['GET'],
  '/api/state': ['GET'], '/api/document': ['GET'], '/api/gates/page': ['GET'], '/api/gates/answer': ['POST'],
  '/decision': ['GET'], '/decision.js': ['GET'], '/decision.css': ['GET'],
  '/answer': ['GET'], '/answer.js': ['GET'], '/answer.css': ['GET'], '/answer-board.js': ['GET'],
  '/api/requirements': ['GET'], '/api/requirements/sheet': ['GET'], '/api/requirements/figure': ['GET'],
  '/api/requirements/reveal': ['POST'], '/api/requirements/answer': ['POST'], '/api/requirements/prototypes': ['GET'],
});
// token なしで返す静的な画面の資源（Host は確かめる）。
const STATIC_ROUTES = new Set(['/', '/board.js', '/board.css', '/answer', '/answer.js', '/answer.css', '/answer-board.js', '/decision', '/decision.js', '/decision.css']);

/** --port の値を番号にする。既定 4180、0 は空いている番号。数でない・範囲の外は日本語の例外。 */
export function parseBoardPort(value) {
  if (value === undefined) return DEFAULT_BOARD_PORT;
  if (typeof value !== 'string' || !/^\d{1,5}$/.test(value) || Number(value) > 65535) throw new Error(`--port には 0〜65535 の番号を指定してください（0 は空いている番号）: ${String(value)}`);
  return Number(value);
}

function listenError(error, port) {
  if (error?.code === 'EADDRINUSE') return new Error(`番号 ${port} は使用中です。別の番号を --port で指定するか、--port 0 で空いている番号を使ってください。`);
  if (error?.code === 'EACCES') return new Error(`番号 ${port} で待ち受ける権限がありません。1024 以上の番号か --port 0 を使ってください。`);
  return new Error(`待ち受けを始められません（${error?.code ?? '理由不明'}）: ${redact(error?.message ?? '')}`);
}

const digest = value => createHash('sha256').update(String(value)).digest();
function tokenMatches(given, expected) {
  if (typeof given !== 'string' || !given) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

function send(response, status, body, type, extra = {}) {
  const buffer = Buffer.from(body, 'utf8');
  response.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': buffer.length, ...extra });
  response.end(buffer);
}
const sendJson = (response, status, value, extra) => send(response, status, JSON.stringify(value), 'application/json; charset=utf-8', extra);
const refuse = (response, status, error, extra) => sendJson(response, status, { error }, extra);

/** 本文を上限まで読む。上限を超えた分は読み捨て、DRAIN_LIMIT を超えたら接続を切る。 */
function readBody(request, limit) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0, over = false, done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    request.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        if (size > DRAIN_LIMIT) { finish({ over: true, aborted: true }); request.destroy(); }
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => finish(over ? { over: true } : { over: false, body: Buffer.concat(chunks) }));
    request.on('error', () => finish({ over, aborted: true }));
    request.on('close', () => finish({ over, aborted: true }));
  });
}

const message = error => redact(String(error?.message ?? error ?? '理由不明')).slice(0, 1000);

/**
 * 案件の board を起動する。root は案件の根。
 * @param {string} root
 * @param {{ port?: number, host?: string, token?: string, claudeProjectsDir?: string }} [options]
 * @returns {Promise<{ server: import('node:http').Server, port: number, url: string, token: string, close: () => Promise<void> }>}
 */
export async function startProjectBoard(root, { port = DEFAULT_BOARD_PORT, host = '127.0.0.1', token, claudeProjectsDir } = {}) {
  if (host !== '127.0.0.1') throw new Error('board は 127.0.0.1 だけで待ち受けます。');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`番号は 0〜65535 で指定してください: ${String(port)}`);
  if (token !== undefined && (typeof token !== 'string' || token.length < 16 || !/^[A-Za-z0-9_-]+$/.test(token))) throw new Error('token は 16 文字以上の英数字（- と _ を含む）にしてください。');
  const secret = token ?? randomBytes(32).toString('base64url');
  let actualPort = port;
  let answering = false;
  let receiving = false;
  let activityCache = null;
  const requirements = createRequirementAnswers(root);

  const allowedHosts = () => new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);

  function activity() {
    const now = Date.now();
    if (activityCache && now - activityCache.at < ACTIVITY_CACHE_MS) return activityCache.value;
    const read = readActivity(root, { claudeProjectsDir, now });
    // 結び付いていない会話（board の会話の一覧と台帳の Copilot の会話のうち、どの作業記録にも結び付かず最後の 30 分に動いた物）。
    let unbound = [];
    try { unbound = unboundConversations(readClaims(root), read.claude, now); } catch { /* 台帳を読めなければ出さない */ }
    const value = { ...read, unbound };
    activityCache = { at: now, value };
    return value;
  }

  async function state() {
    // 要件の回答の頁を先に決める。どれかの回答用紙に答え待ちで伏せた行がある間は、AI の案が読める表示（前提の台帳・追跡表・要求一覧）を書類の一覧に出さない。
    let requirementState = { available: false, reason: null };
    let requirementError = null;
    try { requirementState = await requirements.summary(); }
    catch (error) { requirementError = { path: 'docs/product/requirements', reason: `要件の回答の頁を決められない: ${message(error)}` }; }
    const withhold = requirementState.available === true && requirementState.hiddenRows > 0;
    if (withhold) requirementState = { ...requirementState, viewsWithheld: true, viewsWithheldNote: REQUIREMENT_VIEWS_WITHHELD_NOTE };
    const board = await readProjectBoardState(root, { withholdRequirementViews: withhold });
    if (requirementError) board.errors.push(requirementError);
    let current = null;
    try { current = activity(); }
    catch (error) { board.errors.push({ path: 'work/drive', reason: `動作状況を読めない: ${message(error)}` }); }
    const gates = {};
    for (const session of board.sessions) {
      if (session.gate_status !== 'pending') continue;
      try { gates[session.id] = await gateActions(root, session.id); }
      catch (error) { board.errors.push({ path: session.path, reason: `関門のボタンを決められない: ${message(error)}` }); }
    }
    return { generatedAt: new Date().toISOString(), ...board, activity: current, gates, requirements: requirementState };
  }

  async function documentRoute(response, url) {
    const path = url.searchParams.get('path');
    if (!path) return refuse(response, 400, '文書のパス（path）を指定してください。');
    try { return sendJson(response, 200, await readProductDocument(root, path)); }
    catch (error) {
      const text = message(error);
      return refuse(response, /見つかりません/.test(text) ? 404 : 400, text);
    }
  }

  // POST の本文を読む（JSON だけ・64 KiB まで）。断った時は応答を返して null。
  async function readJsonBody(request, response) {
    const type = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') { request.resume(); refuse(response, 415, '本文は application/json で送ってください。'); return null; }
    const declared = Number(request.headers['content-length']);
    if (Number.isFinite(declared) && declared > DRAIN_LIMIT) { refuse(response, 413, `本文が大きすぎます（上限 ${BODY_LIMIT} バイト）。`, { Connection: 'close' }); return null; }
    const read = await readBody(request, BODY_LIMIT);
    if (read.aborted && !read.over) return null;
    if (read.over) { refuse(response, 413, `本文が大きすぎます（上限 ${BODY_LIMIT} バイト）。`, read.aborted ? { Connection: 'close' } : undefined); return null; }
    return read.body;
  }

  async function answerRoute(request, response) {
    const body = await readJsonBody(request, response);
    if (!body) return undefined;
    let input;
    try { input = JSON.parse(body.toString('utf8')); } catch { return refuse(response, 400, '本文を JSON として読めません。'); }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return refuse(response, 400, '本文は { session, gate, actor, ... } の形で送ってください。');
    for (const key of ['session', 'gate', 'actor']) if (typeof input[key] !== 'string') return refuse(response, 400, `${key} を文字で送ってください。`);
    if (answering) return refuse(response, 409, '別の関門の記録の途中です。終わってからやり直してください。');
    answering = true;
    try {
      // 判断の頁の答え（version・gitHead・checks・note・decision）と、依頼の承認のボタンの判断の文（statement）。形の検査は answerGate がする。
      // gitHead は頁を開いた時に受け取った出す版の HEAD。渡さないと、Git 管理の案件の本番への反映は必ず「見た後に変わった」で断られる。
      const result = await answerGate(root, { session: input.session, gate: input.gate, actor: input.actor, statement: input.statement,
        version: input.version, gitHead: input.gitHead, checks: input.checks, note: input.note, decision: input.decision, now: new Date() });
      return sendJson(response, result.ok ? 200 : 422, result);
    } finally { answering = false; }
  }

  // 判断の頁のデータ（控えの頁と同じ中身）。開けない時は 422 と日本語の理由・次の手。
  async function pageRoute(response, url) {
    const session = url.searchParams.get('session'), gate = url.searchParams.get('gate');
    if (!session || !gate) return refuse(response, 400, '作業記録（session）と関門（gate）を指定してください。');
    const result = await decisionPageData(root, session, gate);
    return sendJson(response, result.ok ? 200 : 422, result);
  }

  // 要件の回答の頁の API。断りは BoardAnswerError（番号と日本語の理由）。
  async function requirementsRoute(request, response, url) {
    try {
      if (url.pathname === '/api/requirements') return sendJson(response, 200, await requirements.summary());
      if (url.pathname === '/api/requirements/sheet') return sendJson(response, 200, await requirements.sheet(url.searchParams.get('person')));
      if (url.pathname === '/api/requirements/figure') return send(response, 200, await requirements.figure(url.searchParams.get('name'), url.searchParams.get('person')), 'image/svg+xml; charset=utf-8');
      // 試作の画面へのリンク（手元の loopback の URL だけ。規則に外れる記録の行は返さず数を返す）。
      if (url.pathname === '/api/requirements/prototypes') return sendJson(response, 200, await requirements.prototypes());
      const body = await readJsonBody(request, response);
      if (!body) return undefined;
      if (url.pathname === '/api/requirements/reveal') {
        let input;
        try { input = JSON.parse(body.toString('utf8')); } catch { return refuse(response, 400, '本文を JSON として読めません。'); }
        return sendJson(response, 200, await requirements.reveal(input));
      }
      // 書き出しの受け取りは 1 本ずつ（関門の応答と同じ）。
      if (receiving) return refuse(response, 409, '別の回答の取り込みの途中です。終わってからやり直してください。');
      receiving = true;
      try {
        const result = await requirements.answer(body);
        return sendJson(response, result.ok ? 200 : 422, result);
      } finally { receiving = false; }
    } catch (error) {
      if (error instanceof BoardAnswerError) return refuse(response, error.status, error.message);
      throw error;
    }
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const methods = ROUTES[url.pathname];
    if (!methods) { request.resume(); return refuse(response, 404, '見つかりません。'); }
    if (!methods.includes(request.method)) { request.resume(); return refuse(response, 405, 'この経路では使えない方法です。', { Allow: methods.join(', ') }); }
    // Host は画面にも確かめる（DNS の付け替えで別の名前から読ませない）。
    if (!allowedHosts().has(String(request.headers.host ?? '').toLowerCase())) { request.resume(); return refuse(response, 403, 'Host が違います。端末に出た URL で開いてください。'); }
    if (url.pathname === '/') return send(response, 200, BOARD_HTML, 'text/html; charset=utf-8');
    if (url.pathname === '/board.js') return send(response, 200, BOARD_JS, 'text/javascript; charset=utf-8');
    if (url.pathname === '/board.css') return send(response, 200, BOARD_CSS, 'text/css; charset=utf-8');
    if (url.pathname === '/answer') return send(response, 200, ANSWER_HTML, 'text/html; charset=utf-8');
    if (url.pathname === '/answer.js') return send(response, 200, ANSWER_PAGE_ASSETS.script, 'text/javascript; charset=utf-8');
    if (url.pathname === '/answer.css') return send(response, 200, ANSWER_PAGE_ASSETS.style, 'text/css; charset=utf-8');
    if (url.pathname === '/answer-board.js') return send(response, 200, ANSWER_BOARD_JS, 'text/javascript; charset=utf-8');
    if (url.pathname === '/decision') return send(response, 200, DECISION_HTML, 'text/html; charset=utf-8');
    if (url.pathname === '/decision.js') return send(response, 200, DECISION_JS, 'text/javascript; charset=utf-8');
    if (url.pathname === '/decision.css') return send(response, 200, DECISION_CSS, 'text/css; charset=utf-8');
    if (STATIC_ROUTES.has(url.pathname)) { request.resume(); return refuse(response, 404, '見つかりません。'); }
    // ここから /api/*。Origin があれば自分の origin だけ。token が合わなければ 403。
    const origin = request.headers.origin;
    if (origin !== undefined && !allowedOrigins().has(String(origin).toLowerCase())) { request.resume(); return refuse(response, 403, 'Origin が違います。'); }
    if (!tokenMatches(request.headers['x-board-token'], secret)) { request.resume(); return refuse(response, 403, 'token が無いか違います。端末に出た URL で開いてください。'); }
    if (url.pathname === '/api/state') return sendJson(response, 200, await state());
    if (url.pathname === '/api/document') return documentRoute(response, url);
    if (url.pathname === '/api/gates/page') return pageRoute(response, url);
    if (url.pathname === '/api/requirements' || url.pathname.startsWith('/api/requirements/')) return requirementsRoute(request, response, url);
    return answerRoute(request, response);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(error => {
      if (!response.headersSent) refuse(response, 500, `処理に失敗しました: ${message(error)}`);
      else response.destroy();
    });
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 180_000;
  await new Promise((resolve, reject) => {
    const failed = error => { server.removeListener('listening', listening); reject(listenError(error, port)); };
    const listening = () => { server.removeListener('error', failed); resolve(); };
    server.once('error', failed);
    server.once('listening', listening);
    server.listen(port, '127.0.0.1');
  });
  actualPort = server.address().port;
  const url = `http://127.0.0.1:${actualPort}/#token=${secret}`;
  let closing;
  const close = () => {
    closing ??= new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
    return closing;
  };
  return { server, port: actualPort, url, token: secret, close };
}

// ---- 画面 ---------------------------------------------------------------------
// HTML・CSS・JS は文字列で持ち、別の経路で返す。データ由来の文字列は画面の JS が textContent で入れる。

const BOARD_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>案件の board</title>
<link rel="stylesheet" href="/board.css">
<script src="/board.js" defer></script>
</head>
<body>
<header class="top">
<h1>案件の board</h1>
<p id="updated" class="muted">読み込み中…</p>
</header>
<p id="notice" class="notice" hidden></p>
<main id="content" hidden>
<section id="unbound-section" class="band" aria-labelledby="unbound-title" hidden>
<h2 id="unbound-title">結び付いていない会話</h2>
<div id="unbound"></div>
</section>
<section id="waiting" class="band" aria-labelledby="waiting-title">
<h2 id="waiting-title">人の判断待ち</h2>
<div id="answer-results"></div>
<div id="waiting-list"></div>
</section>
<section aria-labelledby="sessions-title">
<h2 id="sessions-title">作業記録</h2>
<div id="sessions" class="cards"></div>
</section>
<section aria-labelledby="activity-title">
<h2 id="activity-title">動作状況</h2>
<div id="activity"></div>
</section>
<section aria-labelledby="documents-title">
<h2 id="documents-title">設計の閲覧</h2>
<div class="docs">
<nav id="documents" aria-label="製品文書の一覧"></nav>
<article id="document-view" class="viewer"><p class="muted">一覧から文書を選ぶと、本文をここに出します。</p></article>
</div>
</section>
<section aria-labelledby="tests-title">
<h2 id="tests-title">テストの閲覧</h2>
<div id="tests"></div>
</section>
<section aria-labelledby="deployments-title">
<h2 id="deployments-title">配備の記録</h2>
<div id="deployments"></div>
</section>
<section aria-labelledby="errors-title">
<h2 id="errors-title">読めないファイル</h2>
<div id="errors"></div>
</section>
</main>
<footer class="muted">この画面は案件の記録を読むことと、人の関門の答えを既存の CLI で記録することだけをします。エージェントの起動や配備はしません。10 秒ごとに読み直します。</footer>
</body>
</html>
`;

// 要件の回答の頁の殻。中身は共有の画面の JS（/answer.js）と見た目（/answer.css）、出す側は /answer-board.js（先に読む）。
// 本文の要素は requirements-answer-page.html の本文と同じ。script と style の要素の中身・style 属性・on 属性は書かない。
const ANSWER_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>要件の回答</title>
<link rel="stylesheet" href="/answer.css">
<script src="/answer-board.js" defer></script>
<script src="/answer.js" defer></script>
</head>
<body>
<header>
  <h1 id="h1"></h1>
  <div class="status" id="status"></div>
  <nav id="nav"></nav>
</header>
<main>
  <section id="s-intro"></section>
  <section id="s-refs"></section>
  <section id="s-figs"></section>
  <section id="s-walk"></section>
  <section id="s-qs"></section>
  <section id="s-ai"></section>
  <section id="s-next"></section>
  <section id="s-out"></section>
</main>
</body>
</html>
`;
const ANSWER_BOARD_JS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'requirements-answer-board.js'), 'utf8').replaceAll('\r\n', '\n');
// 関門の判断の頁の殻・JS・見た目。中身は /api/gates/page のデータ（控えの頁と同じ buildDecisionPage の結果）を JS が textContent で描く。
const libraryFile = name => readFileSync(join(dirname(fileURLToPath(import.meta.url)), name), 'utf8').replaceAll('\r\n', '\n');
const DECISION_HTML = libraryFile('decision-page-board.html');
const DECISION_JS = libraryFile('decision-page-board.js');
const DECISION_CSS = libraryFile('decision-page-board.css');

const BOARD_CSS = `
:root { color-scheme: light; --line: #d0d7de; --muted: #57606a; --accent: #0969da; --warn: #9a6700; --bad: #cf222e; --good: #1a7f37; --band: #fff8c5; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; font-family: system-ui, "Segoe UI", "Hiragino Sans", "Yu Gothic UI", sans-serif; font-size: 14px; line-height: 1.5; color: #1f2328; background: #f6f8fa; }
header.top { display: flex; gap: 16px; align-items: baseline; padding: 12px 20px; background: #fff; border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 1; }
h1 { font-size: 18px; margin: 0; }
h2 { font-size: 16px; margin: 0 0 8px; }
h3 { font-size: 15px; margin: 0 0 6px; }
h4 { font-size: 14px; margin: 10px 0 4px; }
main { padding: 12px 20px; display: grid; gap: 16px; }
section { background: #fff; border: 1px solid var(--line); border-radius: 6px; padding: 12px 16px; }
section.band { background: var(--band); border-color: #d4a72c; }
footer { padding: 8px 20px 24px; }
.muted { color: var(--muted); }
.notice { margin: 16px 20px; padding: 12px 16px; background: #ffebe9; border: 1px solid var(--bad); border-radius: 6px; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
.card { border: 1px solid var(--line); border-radius: 6px; padding: 10px 12px; background: #fff; }
.card dl { display: grid; grid-template-columns: 7em 1fr; gap: 2px 8px; margin: 0; }
.card dt { color: var(--muted); }
.card dd { margin: 0; overflow-wrap: anywhere; }
.badge { display: inline-block; padding: 0 6px; margin-right: 6px; border-radius: 10px; border: 1px solid var(--line); background: #f6f8fa; font-size: 12px; }
.badge.warn { border-color: var(--warn); color: var(--warn); }
.badge.bad { border-color: var(--bad); color: var(--bad); }
.waiting-item { border-top: 1px solid #e6d28a; padding: 8px 0; }
.waiting-item:first-child { border-top: 0; }
.path { color: var(--muted); font-family: ui-monospace, Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; }
.gate-panel { margin-top: 6px; display: grid; gap: 8px; }
.gate-row { background: #fff; border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; }
.note { color: var(--warn); font-weight: 600; margin: 4px 0; }
.reason { margin: 4px 0; }
code.cli { display: block; padding: 4px 6px; background: #f6f8fa; border: 1px solid var(--line); border-radius: 4px; font-family: ui-monospace, Consolas, monospace; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
button { font: inherit; padding: 4px 12px; border-radius: 6px; border: 1px solid var(--line); background: #f6f8fa; cursor: pointer; }
button.primary { background: var(--good); color: #fff; border-color: var(--good); }
button:disabled { cursor: not-allowed; opacity: 0.6; }
button.link { border: 0; background: none; color: var(--accent); padding: 0; text-align: left; }
button.link.selected { font-weight: 700; }
a.decision-link { display: inline-block; padding: 4px 12px; border-radius: 6px; background: var(--good); color: #fff; text-decoration: none; }
.answer-form { margin-top: 8px; display: grid; gap: 6px; max-width: 760px; }
.answer-form textarea, .answer-form input { font: inherit; width: 100%; padding: 4px 6px; border: 1px solid var(--line); border-radius: 4px; }
.answer-form .actions { display: flex; gap: 8px; }
.answer-form blockquote { margin: 0; padding: 4px 10px; border-left: 3px solid var(--line); white-space: pre-wrap; }
.confirm { font-weight: 600; }
.result { padding: 8px 10px; border-radius: 6px; margin-bottom: 8px; }
.result.ok { background: #dafbe1; border: 1px solid var(--good); }
.result.ng { background: #ffebe9; border: 1px solid var(--bad); }
.docs { display: grid; grid-template-columns: minmax(220px, 1fr) 3fr; gap: 12px; }
.docs ul { list-style: none; padding: 0; margin: 0 0 8px; }
.viewer { border: 1px solid var(--line); border-radius: 6px; padding: 8px 12px; min-height: 120px; overflow: auto; max-height: 70vh; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font-family: ui-monospace, Consolas, monospace; font-size: 12px; margin: 4px 0; }
pre.mermaid-text { background: #f6f8fa; border: 1px dashed var(--line); padding: 6px 8px; }
table { border-collapse: collapse; margin: 4px 0 8px; }
th, td { border: 1px solid var(--line); padding: 2px 6px; text-align: left; vertical-align: top; }
th { background: #f6f8fa; }
.error { color: var(--bad); }
@media (max-width: 760px) { .docs { grid-template-columns: 1fr; } }
`;

/* 画面の JS。ブラウザーで動く。Node では呼ばない（関数の文字列を /board.js で返す）。
   データ由来の文字列は textContent か文字の節で入れる。innerHTML・on 属性・閲覧器の確認窓は使わない。 */
function boardClient() {
  'use strict';
  const token = new URLSearchParams(location.hash.slice(1)).get('token') || '';
  const REFRESH_MS = 10000;
  const ui = { data: null, form: null, results: [], docPath: null, docRequest: 0, loading: false };
  const KIND = { gate: '関門', drive: '駆動役', intake: '依頼の質問' };
  const DRIVE_STATUS = { running: '動作中', 'awaiting-human': '人の確認待ち', stopped: '止まった', done: '終わった', unknown: '不明' };
  const CLAUDE_STATE = { active: '動作中', background: '裏の処理を実行中', waiting: '返事待ち', stalled: '止まっている', ended: '終わった', unknown: '不明' };
  const DEPLOY_KIND = { allowance: '許可', check: '確認', outcome: '結果', other: 'その他' };
  const byId = id => document.getElementById(id);

  function el(tag, props, children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (/^on/i.test(key)) throw new Error('属性で処理を結び付けない');
      if (key === 'text') node.textContent = String(value);
      else if (key === 'className') node.className = String(value);
      else if (key === 'disabled' || key === 'hidden') node[key] = true;
      else node.setAttribute(key, String(value));
    }
    for (const child of [].concat(children === undefined ? [] : children)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }
  const button = (text, action, props) => { const node = el('button', Object.assign({ type: 'button', text }, props || {})); node.addEventListener('click', action); return node; };
  const fill = (id, nodes) => byId(id).replaceChildren(...nodes);
  const empty = text => el('p', { className: 'muted', text });
  const cli = command => el('code', { className: 'cli', text: command || '' });
  const kindClass = value => String(value || '').replace(/[^a-z-]/g, '');

  async function api(path, options) {
    const opts = options || {};
    const headers = { 'X-Board-Token': token };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body, cache: 'no-store', credentials: 'same-origin' });
    let data = null;
    try { data = await response.json(); } catch (error) { data = null; }
    if (response.status === 403) { const error = new Error((data && data.error) || 'token が合いません'); error.auth = true; throw error; }
    return { status: response.status, data };
  }

  function showAuth() {
    const notice = byId('notice');
    notice.textContent = '端末に出た URL（#token= の付いたもの）で開いてください。board を起動し直した時は、新しく出た URL を使います。';
    notice.hidden = false;
    byId('content').hidden = true;
    byId('updated').textContent = '';
  }

  async function load() {
    if (!token) { showAuth(); return; }
    if (ui.loading) return;
    ui.loading = true;
    try {
      const { status, data } = await api('/api/state');
      if (status !== 200 || !data) throw new Error((data && data.error) || ('状態を読めません（' + status + '）'));
      byId('notice').hidden = true;
      byId('content').hidden = false;
      const x = window.scrollX, y = window.scrollY;
      ui.data = data;
      render(data);
      window.scrollTo(x, y);
      byId('updated').textContent = '最終の読み込み: ' + new Date().toLocaleTimeString('ja-JP') + (ui.form ? '（入力中は人の判断待ちの欄を更新しません）' : '');
    } catch (error) {
      if (error.auth) showAuth();
      else byId('updated').textContent = '読み込みに失敗しました: ' + error.message;
    } finally { ui.loading = false; }
  }

  function render(data) {
    if (!ui.form) renderWaiting(data);
    renderResults();
    renderUnbound(data.activity);
    renderSessions(data);
    renderActivity(data.activity);
    renderDocuments(data.documents || [], data.requirements);
    renderTests(data.tests || {});
    renderDeployments(data.deployments || []);
    renderErrors(data.errors || []);
  }

  // ---- 人の判断待ち ----
  function renderWaiting(data) {
    const list = data.waiting || [];
    const nodes = list.length ? [] : [empty('人の判断を待っているものはありません。')];
    for (const item of list) {
      const box = el('div', { className: 'waiting-item kind-' + kindClass(item.kind) }, [
        el('div', null, [el('span', { className: 'badge warn', text: KIND[item.kind] || item.kind }), el('span', { text: item.summary || '' })]),
        item.path ? el('div', { className: 'path', text: item.path }) : null,
      ]);
      if (item.kind === 'intake' && Array.isArray(item.questions)) {
        box.append(el('ul', null, item.questions.map(q => el('li', { text: q.id + ': ' + q.question + (q.material ? '（重要）' : '') }))));
        box.append(el('p', { className: 'muted', text: '質問への回答は、エージェントとの会話で答えてください。人が言った言葉を、エージェントが intake answer --via chat で記録します。資料・推測で埋めた案（--via agent）は人の答えにならず、承認の前にまとめて見せます。' }));
        if (data.requirements && data.requirements.available) box.append(el('p', { className: 'muted', text: '形 3 の要件の問い（回答用紙の問い）は、会話ではなく下の「要件の回答」の頁で答えます。' }));
      }
      if (item.kind === 'gate') box.append(gatePanel(item.session, (data.gates || {})[item.session]));
      nodes.push(box);
    }
    const requirementsBox = requirementsPanel(data.requirements);
    if (requirementsBox) {
      if (!list.length) nodes.length = 0;
      nodes.push(requirementsBox);
    }
    fill('waiting-list', nodes);
  }

  // 形 3 の要件の回答の頁（答える人ごと）と承認の 1 枚。リンクは fragment に token と答える人を置く（クエリにしない）。
  function requirementsPanel(requirements) {
    if (!requirements || !requirements.available) return null;
    const box = el('div', { className: 'waiting-item kind-requirements' }, [
      el('div', null, [el('span', { className: 'badge warn', text: '要件の回答' }), el('span', { text: '形 3 の要件（段 ' + requirements.tier + '）の問いは、答える人ごとの回答の頁で答えます。会話では答えません。' })]),
    ]);
    const people = requirements.people || [];
    if (!people.length) box.append(empty('答える人がいません（正本の答える人の表を確かめてください）。'));
    else box.append(el('ul', null, people.map(entry => el('li', null, [
      el('a', { href: '/answer#' + new URLSearchParams({ token, person: entry.person }).toString(), text: '回答の頁を開く: ' + entry.person }),
      entry.preparing ? ' （準備中: AI が雛形を埋めて回答の画面を作り直すまで答えられません）' : ' （問い ' + entry.questions + ' 件、うち重い問い ' + entry.heavyQuestions + ' 件、絵 ' + entry.figures + ' 枚）',
    ]))));
    box.append(el('p', { className: 'muted', text: 'AI の見立ては、頁で答えを選んで board が受けた後にだけ出ます。答えは頁の「書き出す」から board に送り、取り込みの道具が回答の記録に足します。' }));
    const approvals = requirements.approvals || [];
    if (approvals.length) {
      box.append(el('h4', { text: '承認の 1 枚（まとまりごと）' }));
      box.append(el('ul', null, approvals.map(entry => el('li', null, [
        el('span', { className: 'badge' + (entry.canApprove ? '' : ' bad'), text: entry.canApprove ? '承認できる' : 'まだ承認できない' }),
        entry.unit + '（取り込んだ答え: ' + ((entry.screenPeople || {}).all || 0) + ' 人分。ファイルで ' + ((entry.screenPeople || {}).file || 0) + '・board で ' + ((entry.screenPeople || {}).board || 0) + '） ',
        viewButton(entry.md),
      ]))));
    }
    return box;
  }

  function gatePanel(session, actions) {
    if (!actions) return empty('関門のボタンを決められませんでした（「読めないファイル」の欄を見てください）。');
    const panel = el('div', { className: 'gate-panel' });
    for (const item of actions.buttons || []) {
      const key = session + '\n' + item.gate;
      const row = el('div', { className: 'gate-row' });
      if (item.route === 'intake approve') {
        // 依頼の要件の作るものの決定は、今までどおりボタンと判断の文で intake approve を呼ぶ。
        row.append(button(item.label + 'を記録する', () => openForm(session, item), { className: 'primary', disabled: !item.available }));
      } else if (item.available) {
        // 判断の頁（/decision）へのリンク。token・作業記録・関門は fragment に置く（クエリにしない）。
        row.append(el('a', { className: 'decision-link', href: '/decision#' + new URLSearchParams({ token, session, gate: item.gate }).toString(), text: '確かめて答える: ' + item.label }));
        row.append(el('p', { className: 'muted', text: '頁で見せる物と項目を確かめ、項目ごとに ○・×・？ を付けて、承認か差し戻しを記録します。承認の受領証は既存の CLI が作ります。' }));
      } else {
        row.append(el('span', { className: 'badge bad', text: '確かめて答える: ' + item.label + '（開けない）' }));
      }
      if (item.note) row.append(el('p', { className: 'note', text: item.note }));
      if (!item.available) {
        row.append(el('p', { className: 'reason', text: (item.route === 'intake approve' ? '押せない理由: ' : '開けない理由: ') + (item.reason || '不明') }));
        if (item.next) row.append(el('p', { className: 'reason', text: '次の手: ' + item.next }));
        row.append(el('p', { className: 'muted', text: item.route === 'intake approve' ? '条件が整わない時は、CLI で記録します:' : 'board を開けない時は、控えの頁を人に見せてから、人の承認の言葉で記録します:' }), cli(item.command));
      }
      if (ui.form && ui.form.key === key) row.append(formNode(ui.form));
      panel.append(row);
    }
    if ((actions.commands || []).length) {
      panel.append(el('p', { className: 'muted', text: 'ほかの関門は判断の頁を出しません。CLI の行を写して使います:' }));
      for (const command of actions.commands) panel.append(el('div', null, [el('div', { text: command.label + '（' + command.gate + '）' }), cli(command.command)]));
    }
    return panel;
  }

  function openForm(session, item) {
    ui.form = { key: session + '\n' + item.gate, session, gate: item.gate, label: item.label, note: item.note || '', statement: '', actor: '', step: 'edit', problem: '' };
    renderWaiting(ui.data);
    const field = byId('answer-statement');
    if (field) field.focus();
  }
  function closeForm() { ui.form = null; renderWaiting(ui.data); }

  function formNode(form) {
    const box = el('div', { className: 'answer-form' });
    if (form.note) box.append(el('p', { className: 'note', text: form.note }));
    if (form.step === 'edit') {
      const statement = el('textarea', { id: 'answer-statement', rows: 4, maxlength: 4000 });
      statement.value = form.statement;
      statement.addEventListener('input', () => { form.statement = statement.value; });
      const actor = el('input', { id: 'answer-actor', type: 'text', maxlength: 100, autocomplete: 'name' });
      actor.value = form.actor;
      actor.addEventListener('input', () => { form.actor = actor.value; });
      box.append(
        el('label', { for: 'answer-statement', text: '判断の文（何を確かめて了承したか）' }), statement,
        el('label', { for: 'answer-actor', text: '名前' }), actor,
        form.problem ? el('p', { className: 'error', text: form.problem }) : null,
        el('div', { className: 'actions' }, [
          button('確認へ進む', () => {
            if (!form.statement.trim() || !form.actor.trim()) { form.problem = '判断の文と名前の両方を書いてください。'; renderWaiting(ui.data); return; }
            form.problem = ''; form.step = 'confirm'; renderWaiting(ui.data);
          }, { className: 'primary' }),
          button('やめる', closeForm),
        ]),
      );
    } else {
      const sending = form.step === 'sending';
      box.append(
        el('p', { className: 'confirm', text: '承認を記録します。作業記録「' + form.session + '」の関門「' + form.label + '」（' + form.gate + '）を、名前「' + form.actor.trim() + '」で記録します。よいですか。' }),
        el('blockquote', { text: form.statement.trim() }),
        el('p', { className: 'muted', text: '記録は、判断の文を証拠のファイルに書いてから、既存の CLI で受領証を作ります。' }),
        el('div', { className: 'actions' }, [
          button(sending ? '記録しています…' : '記録する', () => submit(form), { className: 'primary', disabled: sending }),
          button('戻って直す', () => { form.step = 'edit'; renderWaiting(ui.data); }, { disabled: sending }),
        ]),
      );
    }
    return box;
  }

  async function submit(form) {
    if (form.step === 'sending') return;
    form.step = 'sending';
    renderWaiting(ui.data);
    let result;
    try {
      const { status, data } = await api('/api/gates/answer', { method: 'POST', body: JSON.stringify({ session: form.session, gate: form.gate, actor: form.actor, statement: form.statement }) });
      result = data && typeof data === 'object' ? data : { ok: false, error: '応答を読めません（' + status + '）' };
      if (result.ok === undefined) result = { ok: false, error: result.error || ('記録できません（' + status + '）') };
    } catch (error) {
      result = { ok: false, error: error.auth ? 'token が合いません。端末に出た URL で開き直してください。' : '送れませんでした: ' + error.message };
    }
    ui.results.unshift(Object.assign({ session: form.session, gate: form.gate, label: form.label, note: form.note }, result));
    ui.results = ui.results.slice(0, 5);
    ui.form = null;
    renderResults();
    if (ui.data) renderWaiting(ui.data);
    await load();
  }

  function renderResults() {
    const nodes = ui.results.map((result, index) => el('div', { className: 'result ' + (result.ok ? 'ok' : 'ng') }, [
      el('div', { text: (result.ok ? '記録しました: ' : '記録できませんでした: ') + '「' + result.label + '」（作業記録 ' + result.session + '）' }),
      el('div', { text: result.ok ? (result.message || '') : (result.error || '理由不明') }),
      result.gate === 'production-deploy' && result.note ? el('div', { className: 'note', text: result.note }) : null,
      result.receiptPath ? el('div', { className: 'path', text: '受領証: ' + result.receiptPath }) : null,
      result.evidencePath ? el('div', { className: 'path', text: '証拠のファイル: ' + result.evidencePath }) : null,
      button('閉じる', () => { ui.results.splice(index, 1); renderResults(); }),
    ]));
    fill('answer-results', nodes);
  }

  // ---- 作業記録 ----
  function row(label, value) { return [el('dt', { text: label }), el('dd', { text: value === null || value === undefined || value === '' ? '—' : value })]; }
  function renderSessions(data) {
    const sessions = data.sessions || [];
    const nodes = sessions.length ? [] : [empty('作業記録はまだありません。')];
    for (const session of sessions) {
      const tasks = session.tasks || {};
      const counts = Object.entries(tasks.counts || {}).filter(([, n]) => n > 0).map(([status, n]) => status + ' ' + n).join('・');
      const head = el('h3', null, [session.title || session.id]);
      if (tasks.checked === false) head.append(' ', el('span', { className: 'badge bad', title: 'task の検査に失敗したので、検査なしで読んだ値です', text: '検査なし' }));
      if (session.gate_status === 'pending') head.append(' ', el('span', { className: 'badge warn', text: '判断待ち' }));
      nodes.push(el('div', { className: 'card' }, [
        head,
        el('dl', null, [
          ...row('作業記録', session.id), ...row('状態', session.status), ...row('段階', session.phase),
          ...row('関門', (session.gate || '—') + '（' + (session.gate_status || '—') + '）'),
          ...row('要件', session.requirement), ...row('注目の task', session.focus_task), ...row('更新', session.updated),
          ...row('task', (tasks.total || 0) + ' 件' + (counts ? '（' + counts + '）' : '')),
          ...row('最大の risk', tasks.maxRisk), ...row('触る範囲', (tasks.touches || []).join('、')),
          ...row('今', session.current), ...row('次', session.next), ...row('止まっている理由', session.blocker),
          ...ownershipRows(session.ownership),
        ]),
      ]));
    }
    fill('sessions', nodes);
  }

  // 番・持ち主の会話・記録の時と今の枝と HEAD・記録の後のこの作業のコミット（数と、最大 5 件の SHA と件名）と未コミット・重なり・結び付けの履歴の最後の 1 行。
  function ownershipRows(own) {
    if (!own) return [];
    const p = own.position;
    const owner = own.owner || {};
    const turn = own.turn ? own.turn.label + (['human', 'handoff-risk'].includes(own.turn.kind) ? '（' + own.turn.next + '）' : '') : null;
    const rows = [...row('番', turn),
      ...row('持ち主', owner.provider ? owner.provider + '・' + owner.stateLabel + '・最後に見えた ' + owner.lastSeenLabel : owner.stateLabel || '無し')];
    if (p) {
      rows.push(...row('記録の時の枝', p.recordBranch + ' ' + (p.recordHead || '—')), ...row('今の枝', p.currentHead ? p.currentBranch + ' ' + p.currentHead : '確認できません'));
      const dirty = p.dirty === null || p.dirty === undefined ? '未コミットは確認できません' : '未コミット ' + p.dirty + ' 件（誰の物か分からない ' + p.unknownDirty + ' 件）';
      const after = p.inBranch === true ? 'この作業のコミット ' + p.commits + ' 件（それ以外 ' + p.otherCommits + ' 件）・' + dirty
        : p.inBranch === false ? '記録の時の HEAD が今の枝に無い・' + dirty : 'コミットは数えられません・' + dirty;
      rows.push(...row('記録の後', after));
      const listed = Array.isArray(p.commitList) ? p.commitList.slice(0, 5) : [];
      if (listed.length) rows.push(el('dt', { text: 'この作業のコミット' }),
        el('dd', null, listed.map(commit => el('div', { text: String(commit.sha || '').slice(0, 7) + ' ' + (commit.subject || '（件名なし）') }))));
    }
    for (const overlap of own.overlaps || []) rows.push(el('dt', { text: '重なり' }), el('dd', null, [el('span', { className: 'badge warn', text: '注意' }), overlap]));
    if (own.lastBinding) rows.push(...row('結び付け', own.lastBinding));
    return rows;
  }

  // ---- 結び付いていない会話 ----
  function renderUnbound(activity) {
    const list = (activity && activity.unbound) || [];
    byId('unbound-section').hidden = !list.length;
    const STATE = { responding: '応答中', idle: '応答を終えた' };
    fill('unbound', list.length ? [
      el('p', { className: 'muted', text: 'どの作業記録にも結び付いていない会話です（最後の 30 分に動いた物）。続きの作業なら、その会話で session claim --id で作業記録を結びます。' }),
      el('ul', null, list.map(item => el('li', { text: item.provider + ' ' + item.id + ': ' + (CLAUDE_STATE[item.state] || STATE[item.state] || item.state) + '・最後に動いた ' + item.lastSeen }))),
    ] : []);
  }

  // ---- 動作状況 ----
  function renderActivity(activity) {
    if (!activity) { fill('activity', [empty('動作状況を読めませんでした。')]); return; }
    const nodes = [el('h3', { text: '駆動役（drive）' })];
    const drive = activity.drive || [];
    if (!drive.length) nodes.push(empty('駆動役の記録はありません。'));
    for (const record of drive) {
      const lines = [el('div', null, [el('span', { className: 'badge', text: DRIVE_STATUS[record.status] || record.status }), '作業記録 ' + record.session])];
      if (record.error) lines.push(el('p', { className: 'error', text: record.error }));
      if ((record.current || []).length) lines.push(el('div', { text: '今の task: ' + record.current.join('、') }));
      if (record.reason) lines.push(el('div', { text: '理由（' + record.reason.code + '）: ' + record.reason.text }));
      if ((record.tasks || []).length) lines.push(el('ul', null, record.tasks.map(task => el('li', { text: task.id + ': 試行 ' + task.attempts + ' 回' + (task.lastRole ? '・最後の役割 ' + task.lastRole : '') + (task.lastResult ? '・結果 ' + task.lastResult : '') + (task.merged ? '・統合済み' : '') }))));
      if (record.lastEvent) lines.push(el('div', { className: 'muted', text: '最後の出来事: ' + [record.lastEvent.at, record.lastEvent.event, record.lastEvent.task, record.lastEvent.role, record.lastEvent.text].filter(Boolean).join(' ') }));
      if (record.updatedAt) lines.push(el('div', { className: 'muted', text: '更新: ' + record.updatedAt }));
      nodes.push(el('div', { className: 'card' }, lines));
    }
    const claude = activity.claude;
    if (claude && claude.available) {
      const running = claude.running || {};
      const types = running.subagents || {};
      nodes.push(el('h3', { text: 'Claude Code のセッション（補助）' }));
      nodes.push(el('p', { text: '動作中のセッション ' + (running.sessions || 0) + '（うち裏の処理 ' + (running.background || 0) + '）・動作中のサブエージェント: 調査 ' + (types.investigator || 0) + '・実装 ' + (types.implementer || 0) + '・レビュー ' + (types.reviewer || 0) + '・ほか ' + (types.other || 0) }));
      const list = (claude.sessions || []).filter(session => session.state !== 'ended');
      if (list.length) nodes.push(el('ul', null, list.map(session => el('li', { text: session.id.slice(0, 8) + ': ' + (CLAUDE_STATE[session.state] || session.state) + '・更新 ' + session.updatedAt + ((session.subagents || []).length ? '・サブエージェント ' + session.subagents.length : '') }))));
    }
    fill('activity', nodes);
  }

  // ---- 設計の閲覧 ----
  function renderDocuments(documents, requirements) {
    const groups = new Map();
    for (const doc of documents) {
      const role = doc.role || 'その他';
      if (!groups.has(role)) groups.set(role, []);
      groups.get(role).push(doc);
    }
    const nodes = documents.length ? [] : [empty('製品文書（docs/product/）はまだありません。')];
    for (const [role, list] of groups) {
      nodes.push(el('h4', { text: role }));
      nodes.push(el('ul', null, list.map(doc => el('li', null, [
        button(doc.title || doc.path, () => openDocument(doc.path), { className: 'link' + (doc.path === ui.docPath ? ' selected' : ''), title: doc.path }),
        doc.unreadable ? el('span', { className: 'badge bad', text: '読めない' }) : null,
      ]))));
    }
    // 答え待ちで伏せた行がある間は、前提の台帳・追跡表・要求一覧を出さない（サーバーが一覧から外す）。その理由の 1 行。
    if (requirements && requirements.viewsWithheld && requirements.viewsWithheldNote) nodes.push(el('p', { className: 'muted', text: requirements.viewsWithheldNote }));
    fill('documents', nodes);
  }

  async function openDocument(path) {
    ui.docPath = path;
    const request = ++ui.docRequest;
    const viewer = byId('document-view');
    viewer.replaceChildren(el('p', { className: 'muted', text: '読み込み中: ' + path }));
    if (ui.data) renderDocuments(ui.data.documents || [], ui.data.requirements);
    let reply;
    try { reply = await api('/api/document?path=' + encodeURIComponent(path)); }
    catch (error) { if (error.auth) { showAuth(); return; } reply = { status: 0, data: { error: error.message } }; }
    if (request !== ui.docRequest) return;
    if (reply.status !== 200 || !reply.data) { viewer.replaceChildren(el('h3', { text: path }), el('p', { className: 'error', text: (reply.data && reply.data.error) || ('読めません（' + reply.status + '）') })); return; }
    const nodes = [el('h3', { text: reply.data.path })];
    for (const block of reply.data.blocks || []) {
      if (block.kind === 'mermaid') nodes.push(el('h4', { text: '図（Mermaid）' }), el('pre', { className: 'mermaid-text', text: block.text }));
      else nodes.push(el('pre', { className: 'doc-text', text: block.text }));
    }
    if ((reply.data.blocks || []).some(block => block.kind === 'mermaid')) nodes.push(el('p', { className: 'muted', text: '図は描画せず、Mermaid の文のまま出しています。' }));
    viewer.replaceChildren(...nodes);
    viewer.scrollTop = 0;
  }
  const viewButton = path => button('本文を見る', () => { openDocument(path); byId('document-view').scrollIntoView({ block: 'nearest' }); });

  // ---- テストの閲覧 ----
  function table(headers, rows) {
    return el('table', null, [
      el('thead', null, el('tr', null, headers.map(text => el('th', { scope: 'col', text })))),
      el('tbody', null, rows.map(cells => el('tr', null, cells.map(cell => el('td', { text: Array.isArray(cell) ? cell.join('、') : (cell === null || cell === undefined ? '' : String(cell)) }))))),
    ]);
  }
  function renderTests(tests) {
    const nodes = [el('h3', { text: 'テスト仕様' })];
    const specs = tests.specs || [];
    if (!specs.length) nodes.push(empty('テスト仕様（docs/product/tests/）はまだありません。'));
    for (const spec of specs) {
      const unit = spec.requirement ? '・まとまり ' + (spec.unit || '不明（requirements check で直す）') : '';
      nodes.push(el('h4', { text: spec.feature + '（' + spec.path + unit + '）' + (spec.problems ? '・形の問題 ' + spec.problems + ' 件' : '') }));
      nodes.push(table(['テスト', '層', '水準', '対象', '期待する結果', '自動化', '状態'], (spec.cases || []).map(c => [c.id, c.layer, c.level, c.targets, c.expected, c.automation, c.status])));
    }
    nodes.push(el('h3', { text: 'テストの計画' }));
    const plans = tests.plans || [];
    if (!plans.length) nodes.push(empty('テストの計画（work/quality/）はまだありません。'));
    for (const plan of plans) {
      nodes.push(el('h4', null, [plan.feature + '・大きさ ' + (plan.size || '—') + '・' + (plan.createdAt || ''), ' ', viewButton(plan.path)]));
      nodes.push(el('div', { text: '選んだテスト' }), table(['テスト', '水準', '理由'], (plan.selected || []).map(item => [item.id, item.level, item.reason])));
      nodes.push(el('div', { text: '選ばなかったテスト' }), (plan.skipped || []).length ? table(['テスト', '理由'], plan.skipped.map(item => [item.id, item.reason])) : empty('なし'));
      nodes.push(el('div', { text: '足りない所' }), (plan.gaps || []).length ? el('ul', null, plan.gaps.map(gap => el('li', { text: gap.message || gap.kind }))) : empty('なし'));
    }
    nodes.push(el('h3', { text: 'テストの結果' }));
    const results = tests.results || [];
    if (!results.length) nodes.push(empty('テストの結果（work/evidence/）はまだありません。'));
    for (const report of results) {
      const counts = report.counts ? Object.entries(report.counts).map(([key, n]) => key + ' ' + n).join('・') : '';
      nodes.push(el('h4', null, [(report.feature || '') + '・' + (report.date || '') + '・結果 ' + (report.overall || '—') + (counts ? '（' + counts + '）' : ''), ' ', viewButton(report.path)]));
      nodes.push(table(['テスト', '結果', '要約'], (report.results || []).map(item => [item.id, item.status, item.summaryLine])));
      nodes.push(el('div', { text: '未実行の理由' }), (report.notRun || []).length ? el('ul', null, report.notRun.map(item => el('li', { text: item.id + ': ' + item.reason }))) : empty('なし'));
    }
    fill('tests', nodes);
  }

  // ---- 配備の記録・読めないファイル ----
  function renderDeployments(deployments) {
    if (!deployments.length) { fill('deployments', [empty('配備の記録（work/evidence/deployments/）はありません。')]); return; }
    fill('deployments', [table(['時刻', '種類', '対象', '内容', 'ファイル'], deployments.map(item => [
      item.time, DEPLOY_KIND[item.kind] || item.kind, item.target,
      [item.action, item.profile, item.result, item.title, item.unreadable ? '読めない' : null].filter(Boolean).join('・'), item.path,
    ]))]);
  }
  function renderErrors(errors) {
    fill('errors', errors.length ? [el('ul', null, errors.map(item => el('li', null, [el('span', { className: 'badge bad', text: '読めない' }), item.path + ': ' + item.reason])))] : [empty('ありません。')]);
  }

  window.addEventListener('hashchange', () => location.reload());
  load();
  setInterval(load, REFRESH_MS);
}

const BOARD_JS = `// 案件の board の画面（node tools/harness.mjs board が返す）。\n(${boardClient.toString()})();\n`;

/** 試験と確かめのための、画面の資源の文字列。 */
export const BOARD_ASSETS = Object.freeze({ html: BOARD_HTML, css: BOARD_CSS, js: BOARD_JS });
/** 試験と確かめのための、要件の回答の頁の殻と出す側の JS の文字列（中身の JS・CSS は requirements-views.mjs の ANSWER_PAGE_ASSETS）。 */
export const ANSWER_BOARD_ASSETS = Object.freeze({ html: ANSWER_HTML, js: ANSWER_BOARD_JS });
/** 試験と確かめのための、関門の判断の頁の殻・JS・見た目の文字列。 */
export const DECISION_BOARD_ASSETS = Object.freeze({ html: DECISION_HTML, js: DECISION_JS, css: DECISION_CSS });
