// 案件の board の待ち受けと画面（tools/lib/project-board-server.mjs）と入口（node tools/harness.mjs board）。
// os.tmpdir に試験用の案件を作り、ハーネスの tools/ と harness.config.json を写す（関門の応答は子のプロセスで本物の CLI を呼ぶ）。
// 待ち受けは空いている番号（0）で始め、試験の終わりに必ず止める。Databricks にも外部のネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import process from 'node:process';
import { exists, readJson } from '../tools/lib/shared.mjs';
import { ANSWER_BOARD_ASSETS, BOARD_ASSETS, BODY_LIMIT, CONTENT_SECURITY_POLICY, parseBoardPort, startProjectBoard } from '../tools/lib/project-board-server.mjs';
import { ANSWER_PAGE_ASSETS, FIGURE_REDACTED_TEXT, answerPageData, renderAnswerPageData, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { readProjectBoardState, REQUIREMENT_VIEWS_WITHHELD_NOTE } from '../tools/lib/project-board-state.mjs';
import { PROTOTYPE_LINKS_PATH, setPrototypeLink } from '../tools/lib/requirements-prototype.mjs';
import { writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { BOARD_DECISIONS_DIRECTORY } from '../tools/lib/intake.mjs';
import { repository } from './helpers/workloads.mjs';
import vm from 'node:vm';
import { bindConversation, touchConversation } from '../tools/lib/work-claims.mjs';

const PREFIX = 'harness-board-server-';
const REQUIREMENT = 'docs/product/requirements/demo-要件定義.md';

async function put(root, name, content) {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

function sessionText(id, { title, gate, gateStatus }) {
  return ['---', `id: ${id}`, `title: ${title}`, 'status: active', 'intent: define', 'provider: claude', 'phase: build', `gate: ${gate}`, `gate_status: ${gateStatus}`,
    'focus_task: unassigned', 'updated: 2026-11-19T00:00:00.000Z', `requirement: ${REQUIREMENT}`, '---', '', `# 作業セッション: ${title}`, ''].join('\n');
}

/** 試験用の案件: 配備の承認が判断待ちの作業記録・駆動役の人の確認待ち・依頼の未回答の質問・Mermaid を含む製品文書。 */
async function project(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, PREFIX));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    assert.ok(root.slice(parent.length + 1).startsWith(PREFIX));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await put(root, REQUIREMENT, '---\nstatus: accepted\n---\n# demo の要件定義\n\n## 受入条件\n\n- AC-01: 合計が出る。\n');
  await put(root, 'docs/product/functions/demo-機能設計.md', '---\ntitle: demo の機能設計\n---\n# demo の機能設計\n\n```mermaid\nflowchart LR\n  A[入力] --> B[集計]\n```\n\n<script>alert(1)</script>\n');
  await put(root, 'work/sessions/deploy.md', sessionText('deploy', { title: '配備の確認', gate: 'production-deploy', gateStatus: 'pending' }));
  await put(root, 'work/sessions/quiet.md', sessionText('quiet', { title: '静かな作業', gate: 'product-intent', gateStatus: 'approved' }));
  await put(root, 'work/drive/quiet.json', { id: 'drive-1', session: 'quiet', status: 'awaiting-human', provider: 'claude', updatedAt: '2026-11-19T00:00:00.000Z', tasks: {}, iterations: [] });
  await put(root, 'docs/product/intake/20261119-在庫/intake.json', { id: '20261119-在庫', title: '在庫', sessionId: 'quiet', questions: [{ id: 'Q-01', question: '在庫の締めはいつか', status: 'open', material: true }] });
  return root;
}

async function board(t, root) {
  const started = await startProjectBoard(root, { port: 0, claudeProjectsDir: join(root, '.no-claude-records') });
  t.after(() => started.close());
  return started;
}

/** node:http で要求を送る（Host・Origin を自由に付けるため fetch を使わない）。 */
function send(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 画面の資源は JSON でない */ }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const api = (b, path, extra = {}) => send(b.port, { path, ...extra, headers: { 'X-Board-Token': b.token, ...(extra.headers ?? {}) } });
const post = (b, body, headers = {}) => send(b.port, { method: 'POST', path: '/api/gates/answer', body, headers: { 'X-Board-Token': b.token, 'Content-Type': 'application/json', ...headers } });

function assertSecurityHeaders(response, label) {
  assert.match(response.headers['content-security-policy'] ?? '', /default-src 'self'/, `${label}: CSP`);
  assert.equal(response.headers['x-content-type-options'], 'nosniff', `${label}: nosniff`);
  assert.equal(response.headers['referrer-policy'], 'no-referrer', `${label}: Referrer-Policy`);
  assert.equal(response.headers['cache-control'], 'no-store', `${label}: Cache-Control`);
}

test('待ち受けは 127.0.0.1 だけで、URL に起動ごとの token が付く。--port の値を確かめる', async t => {
  const root = await project(t);
  const first = await board(t, root), second = await board(t, root);
  assert.equal(first.server.address().address, '127.0.0.1');
  assert.match(first.url, new RegExp(`^http://127\\.0\\.0\\.1:${first.port}/#token=[A-Za-z0-9_-]{32,}$`));
  assert.ok(first.url.endsWith(`#token=${first.token}`));
  assert.notEqual(first.token, second.token, '起動ごとに token が変わる');
  await assert.rejects(startProjectBoard(root, { port: 0, host: '0.0.0.0' }), /127\.0\.0\.1 だけ/);
  assert.equal(parseBoardPort(undefined), 4180);
  assert.equal(parseBoardPort('0'), 0);
  for (const bad of ['', 'abc', '-1', '65536', '1.5']) assert.throws(() => parseBoardPort(bad), /0〜65535/, bad);
});

test('node tools/harness.mjs board --port 0 が URL の行を出して待ち受け、使用中の番号は日本語の理由で終了 2', async t => {
  const root = await project(t);
  const child = spawn(process.execPath, [join(root, 'tools/harness.mjs'), 'board', '--port', '0'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let exited = false;
  const stopped = new Promise(resolve => child.once('exit', () => { exited = true; resolve(); }));
  // 子のプロセスは試験の中で必ず止める（案件のフォルダーを cwd に持ったままだと、後片付けの削除が Windows で失敗する）。
  try {
    let output = '', errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`URL の行が出ない: ${output} ${errors}`)), 30_000);
      child.stdout.on('data', chunk => {
        output += chunk;
        const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)\/#token=([A-Za-z0-9_-]+)\n[^\n]*止めるには Ctrl\+C/);
        if (match) { clearTimeout(timer); resolve({ port: Number(match[1]), token: match[2] }); }
      });
      stopped.then(() => { clearTimeout(timer); reject(new Error(`board が終わった: ${output} ${errors}`)); });
    });
    const state = await send(url.port, { path: '/api/state', headers: { 'X-Board-Token': url.token, Connection: 'close' } });
    assert.equal(state.status, 200);
    assert.ok(state.json.sessions.some(session => session.id === 'deploy'));
  } finally {
    if (!exited) child.kill();
    await stopped;
  }

  const blocker = createNetServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const busy = spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'board', '--port', String(blocker.address().port)], { cwd: root, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(busy.status, 2, busy.stderr);
  assert.match(busy.stderr, /使用中/);
  const wrong = spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'board', '--port', 'abc'], { cwd: root, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(wrong.status, 2, wrong.stderr);
  assert.match(wrong.stderr, /0〜65535/);
});

test('/api/state は正しい token で読みの集約と動作状況を返し、人の判断待ちに関門・駆動役・依頼の質問が出る', async t => {
  const root = await project(t);
  // 前提: 本番への反映の頁の見せる物の指定（AI が approval page --write で作る）。
  await writeDecisionPage(root, { session: 'deploy', gate: 'production-deploy' });
  const b = await board(t, root);
  const response = await api(b, '/api/state');
  assert.equal(response.status, 200);
  assertSecurityHeaders(response, '/api/state');
  const state = response.json;
  for (const key of ['sessions', 'waiting', 'documents', 'tests', 'deployments', 'errors', 'activity', 'gates']) assert.ok(Object.hasOwn(state, key), key);
  assert.deepEqual(Object.keys(state.tests).sort(), ['plans', 'results', 'specs']);
  assert.ok(Array.isArray(state.activity.drive));
  assert.equal(state.activity.claude.available, false, 'Claude Code の記録が無くても誤りにしない');
  assert.ok(state.activity.drive.some(record => record.session === 'quiet' && record.status === 'awaiting-human'));
  const kinds = state.waiting.map(item => `${item.kind}:${item.session}`);
  for (const expected of ['gate:deploy', 'drive:quiet', 'intake:quiet']) assert.ok(kinds.includes(expected), `${expected} が判断待ちにある: ${kinds}`);
  const actions = state.gates.deploy;
  assert.ok(actions, '判断待ちの作業記録に関門のボタンがある');
  assert.equal(state.gates.quiet, undefined, '判断待ちでない作業記録にはボタンを出さない');
  const deploy = actions.buttons.find(item => item.gate === 'production-deploy');
  assert.equal(deploy.available, true, deploy.reason);
  assert.match(deploy.note, /配備はしない/);
  // ほかの関門も欄に出る（判断の頁。開けない時は会話の道の CLI の行）。
  assert.equal(actions.buttons.length, 6, 'approval create の関門 6 つ');
  assert.ok(actions.buttons.every(item => /^node tools\/harness\.mjs approval create .*--via chat --quote /.test(item.command)), 'ほかの関門の CLI の行');
  assert.ok(state.documents.some(doc => doc.path === 'docs/product/functions/demo-機能設計.md'));
});

test('/api/state は 2 MiB を超える駆動役の記録とリンクの駆動役の記録を読まずに上限の内で返す', async t => {
  const root = await project(t);
  const iterations = Array.from({ length: 36000 }, (_, i) => ({ number: i + 1, role: 'implementer', task: 'T-1', attempt: 1 }));
  const big = JSON.stringify({ status: 'running', updatedAt: '2026-11-19T00:00:00.000Z', iterations, tasks: { 'T-1': { attempts: 1 } } });
  assert.ok(Buffer.byteLength(big) > 2 * 1024 * 1024, '試験の記録は上限を超える');
  await put(root, 'work/drive/big.json', big);
  const outside = await mkdtemp(join(await realpath(tmpdir()), `${PREFIX}outside-`));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await put(outside, 'inner.json', { status: 'running', reason: { code: 'outside', text: 'リンクの先の記録' } });
  // フォルダーのリンク（Windows は junction。管理者の権限が要らない）。
  await symlink(outside, join(root, 'work/drive/linked.json'), 'junction');
  const b = await board(t, root);
  const response = await api(b, '/api/state');
  assert.equal(response.status, 200);
  assert.ok(response.text.length < 256 * 1024, `応答が大きい: ${response.text.length}`);
  const bySession = Object.fromEntries(response.json.activity.drive.map(record => [record.session, record]));
  assert.match(bySession.big.error, /大きすぎる/);
  assert.match(bySession.linked.error, /リンク/);
  assert.equal(response.text.includes('リンクの先'), false);
  assert.ok(bySession.quiet.status === 'awaiting-human', 'ほかの記録は返る');
});

test('/api/state は work/drive が案件の外へのリンクなら、その先の記録を読まずに理由を errors に出す', async t => {
  const root = await project(t);
  const outside = await mkdtemp(join(await realpath(tmpdir()), `${PREFIX}outside-`));
  t.after(() => rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await put(outside, 'S-X.json', { status: 'stopped', reason: { code: 'outside', text: 'リンクの先の記録' }, updatedAt: '2026-11-19T00:00:00.000Z' });
  await put(outside, 'S-X.jsonl', JSON.stringify({ at: '2026-11-19T00:00:00.000Z', event: 'outside-event', text: 'リンクの先の出来事' }) + '\n');
  await rm(join(root, 'work/drive'), { recursive: true, force: true });
  await symlink(outside, join(root, 'work/drive'), 'junction');
  const b = await board(t, root);
  const response = await api(b, '/api/state');
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.activity.drive, []);
  assert.ok(response.json.errors.some(error => error.path === 'work/drive'), JSON.stringify(response.json.errors));
  for (const marker of ['リンクの先', 'outside-event']) assert.equal(response.text.includes(marker), false, marker);
});

test('/api/state の動作状況は画面が使う欄だけで、Claude Code の記録の抜粋（文章・説明）を返さない', async t => {
  const root = await project(t);
  const claudeDir = join(root, '.claude-records');
  const sid = '11111111-2222-3333-4444-555555555555';
  const now = Date.now();
  await put(claudeDir, `${sid}.jsonl`, [
    { type: 'user', timestamp: new Date(now - 60000).toISOString(), message: { role: 'user', content: '利用者の発言' } },
    { type: 'assistant', timestamp: new Date(now - 30000).toISOString(), message: { content: [{ type: 'text', text: '回答の抜粋の文章' }] } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  await put(claudeDir, `${sid}/subagents/agent-a1.meta.json`, { agentType: 'implementer', description: 'サブエージェントの説明' });
  await put(claudeDir, `${sid}/subagents/agent-a1.jsonl`, JSON.stringify({ type: 'assistant', timestamp: new Date(now).toISOString(), message: { content: [{ type: 'text', text: '途中' }] } }) + '\n');
  const b = await startProjectBoard(root, { port: 0, claudeProjectsDir: claudeDir });
  t.after(() => b.close());
  const response = await api(b, '/api/state');
  assert.equal(response.status, 200);
  const { claude } = response.json.activity;
  assert.equal(claude.available, true);
  for (const excerpt of ['利用者の発言', '回答の抜粋の文章', 'サブエージェントの説明']) assert.equal(response.text.includes(excerpt), false, excerpt);
  // 画面（renderActivity）が読む欄は今と同じく揃っている。
  const render = BOARD_ASSETS.js.match(/function renderActivity\(activity\) \{[\s\S]*?\n {2}\}\n/);
  assert.ok(render, '画面の JS に renderActivity がある');
  const used = name => [...new Set([...render[0].matchAll(new RegExp(`\\b${name}\\.([A-Za-z]+)`, 'g'))].map(match => match[1]))].filter(key => key !== 'length');
  const session = claude.sessions[0];
  assert.deepEqual(used('session').sort(), ['id', 'state', 'subagents', 'updatedAt']);
  assert.deepEqual(Object.keys(session).sort(), used('session').sort(), '画面が使う欄だけを返す');
  for (const key of used('claude')) assert.ok(Object.hasOwn(claude, key), `claude.${key}`);
  for (const key of used('running')) assert.ok(Object.hasOwn(claude.running, key), `running.${key}`);
  for (const key of used('types')) assert.ok(Object.hasOwn(claude.running.subagents, key), `types.${key}`);
  assert.equal(session.subagents.length, 1);
  assert.equal(claude.running.subagents.implementer, 1);
  // 駆動役の欄（record・task・lastEvent）も今と同じく返る。
  const quiet = response.json.activity.drive.find(record => record.session === 'quiet');
  for (const key of used('record').filter(key => !['error', 'reason', 'lastEvent'].includes(key))) assert.ok(Object.hasOwn(quiet, key), `record.${key}`);
});

test('/api/document は場所の中の文書を Mermaid の囲みに分けて返し、場所の外・.. ・絶対パス・無い文書は 400/404', async t => {
  const root = await project(t);
  const b = await board(t, root);
  const ok = await api(b, `/api/document?path=${encodeURIComponent('docs/product/functions/demo-機能設計.md')}`);
  assert.equal(ok.status, 200);
  assert.ok(ok.json.blocks.some(block => block.kind === 'mermaid' && block.text.includes('A[入力] --> B[集計]')));
  assert.ok(ok.json.blocks.some(block => block.kind === 'markdown' && block.text.includes('<script>alert(1)</script>')), '本文は文字のまま返す（画面が textContent で出す）');
  assert.match(ok.headers['content-type'], /^application\/json/);
  for (const path of ['docs/product/../harness.config.json', '../outside.md', 'work/sessions/deploy.md', 'tools/harness.mjs', join(root, REQUIREMENT), 'C:/Windows/win.ini', '/etc/passwd']) {
    const response = await api(b, `/api/document?path=${encodeURIComponent(path)}`);
    assert.equal(response.status, 400, `${path}: ${response.text}`);
    assert.match(response.json.error, /[ぁ-んァ-ヶ一-龠]/, '日本語の理由');
  }
  assert.equal((await api(b, `/api/document?path=${encodeURIComponent('docs/product/functions/無い文書.md')}`)).status, 404);
  assert.equal((await api(b, '/api/document')).status, 400);
});

test('守り: token・Host・Origin・Content-Type・本文の大きさに外れた要求は 403/413/415 で、何も書かない。全応答に CSP がある', async t => {
  const root = await project(t);
  const b = await board(t, root);
  const body = JSON.stringify({ session: 'deploy', gate: 'production-deploy', actor: '山田', statement: '配備の計画と戻し方を確かめた。' });
  const cases = [
    ['token 無し', () => send(b.port, { method: 'POST', path: '/api/gates/answer', body, headers: { 'Content-Type': 'application/json' } }), 403],
    ['違う token', () => post(b, body, { 'X-Board-Token': `${b.token}x` }), 403],
    ['同じ長さの違う token', () => post(b, body, { 'X-Board-Token': b.token.replace(/^./, c => (c === 'A' ? 'B' : 'A')) }), 403],
    ['違う Host', () => post(b, body, { Host: `evil.example:${b.port}` }), 403],
    ['違う番号の Host', () => post(b, body, { Host: `127.0.0.1:${b.port + 1}` }), 403],
    ['外の Origin', () => post(b, body, { Origin: 'http://evil.example' }), 403],
    ['null の Origin', () => post(b, body, { Origin: 'null' }), 403],
    ['text/plain', () => post(b, body, { 'Content-Type': 'text/plain' }), 415],
    ['form', () => post(b, body, { 'Content-Type': 'application/x-www-form-urlencoded' }), 415],
    ['64 KiB を超える本文', () => post(b, JSON.stringify({ session: 'deploy', gate: 'production-deploy', actor: '山田', statement: 'あ'.repeat(BODY_LIMIT) })), 413],
    ['GET の token 無し', () => send(b.port, { path: '/api/state' }), 403],
    ['GET の違う Host', () => api(b, '/api/state', { headers: { Host: 'localhost.evil.example' } }), 403],
    ['文書の token 無し', () => send(b.port, { path: `/api/document?path=${encodeURIComponent('docs/product/functions/demo-機能設計.md')}` }), 403],
  ];
  for (const [label, run, status] of cases) {
    const response = await run();
    assert.equal(response.status, status, `${label}: ${response.text}`);
    assertSecurityHeaders(response, label);
    assert.doesNotMatch(response.text, /flowchart|sessions/, `${label}: 中身を返さない`);
  }
  assert.equal(await exists(join(root, 'work/evidence/board')), false, 'work/evidence/board/ は書かれない');
  assert.equal(await exists(join(root, 'work/approvals')), false, 'work/approvals/ は書かれない');
  // 自分の origin（127.0.0.1 と localhost）と localhost の Host は通る（読み取りで確かめる）。
  assert.equal((await api(b, '/api/state', { headers: { Origin: `http://127.0.0.1:${b.port}` } })).status, 200);
  assert.equal((await api(b, '/api/state', { headers: { Origin: `http://localhost:${b.port}`, Host: `localhost:${b.port}` } })).status, 200);
  // 未知の経路は 404、使えない方法は 405。
  for (const [label, run, status] of [
    ['未知の経路', () => api(b, '/api/unknown'), 404],
    ['静的でない名前', () => send(b.port, { path: '/package.json' }), 404],
    ['DELETE', () => api(b, '/api/state', { method: 'DELETE' }), 405],
    ['GET の書き込み口', () => api(b, '/api/gates/answer'), 405],
    ['POST の画面', () => send(b.port, { method: 'POST', path: '/', body: '{}', headers: { 'Content-Type': 'application/json' } }), 405],
  ]) {
    const response = await run();
    assert.equal(response.status, status, label);
    assertSecurityHeaders(response, label);
  }
  assert.equal(await exists(join(root, 'work/evidence/board')), false);
  assert.equal(await exists(join(root, 'work/approvals')), false);
});

test('正しい POST で関門の応答（配備の承認）が呼ばれ、証拠のファイルと受領証ができる。結果に「配備はしない」がある', async t => {
  const root = await project(t);
  // 前提: 見せる物の指定を作り、人が判断の頁のデータを開いて全部の項目に ○（選ぶ項目は最初の選択肢）を付けて承認する。
  await writeDecisionPage(root, { session: 'deploy', gate: 'production-deploy' });
  const b = await board(t, root);
  const page = await api(b, `/api/gates/page?${new URLSearchParams({ session: 'deploy', gate: 'production-deploy' })}`);
  assert.equal(page.status, 200, page.text);
  const checks = page.json.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? item.choices[0].value : 'ok' }));
  const response = await post(b, JSON.stringify({ session: 'deploy', gate: 'production-deploy', actor: '山田', note: '配備の計画と戻し方を確かめた。', version: page.json.version, checks, decision: 'approve' }), { Origin: `http://127.0.0.1:${b.port}`, 'Content-Type': 'application/json; charset=utf-8' });
  assert.equal(response.status, 200, response.text);
  assertSecurityHeaders(response, '関門の応答');
  assert.equal(response.json.ok, true, response.json.error);
  assert.equal(response.json.receiptPath, 'work/approvals/deploy/production-deploy.json');
  assert.match(response.json.evidencePath, /^work\/evidence\/board\/\d{8}T\d{9}Z-deploy-production-deploy\.md$/);
  assert.match(response.json.message, /配備はしない/);
  const receipt = await readJson(join(root, response.json.receiptPath));
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.evidence, response.json.evidencePath);
  assert.equal(await exists(join(root, 'work/evidence/deployments')), false, '配備の記録は作らない');
  // 形の違う本文・CLI が拒む答えは日本語の理由で返す。
  const malformed = await post(b, '{"session":');
  assert.equal(malformed.status, 400);
  assert.match(malformed.json.error, /JSON/);
  const again = await post(b, JSON.stringify({ session: 'quiet', gate: 'unknown-gate', actor: '山田', note: '了承した。' }));
  assert.equal(again.status, 422);
  assert.equal(again.json.ok, false);
  assert.match(again.json.error, /board で応答できる関門/);
});

// 試験の git は利用者の設定・hook を持ち込まない。root の上の階層のリポジトリも探さない（board が呼ぶ CLI も同じ環境で読む）。
const GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL'];
async function isolatedGit(t, root) {
  const saved = Object.fromEntries(GIT_ENV_KEYS.map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  for (const key of GIT_ENV_KEYS) delete process.env[key];
  process.env.GIT_CEILING_DIRECTORIES = await realpath(tmpdir());
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  await put(root, '.git-test/gitconfig', '');
  process.env.GIT_CONFIG_GLOBAL = join(root, '.git-test/gitconfig');
  const hooks = join(root, '.git-test/hooks');
  return (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Harness Test', '-c', 'user.email=harness-test@example.invalid', '-c', 'commit.gpgSign=false',
      '-c', `core.hooksPath=${hooks}`, '-c', `init.templateDir=${hooks}`, ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 60_000, env: process.env });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.error?.message}`);
    return result.stdout.trim();
  };
}

/** Git 管理の試験用の案件で、本番への反映の判断の頁を開く（HTTP の GET）。全部の項目に ○（選ぶ項目は最初の選択肢）を付けた答えを返す。 */
async function gitDeployPage(t) {
  const root = await project(t);
  const git = await isolatedGit(t, root);
  await writeDecisionPage(root, { session: 'deploy', gate: 'production-deploy' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', '初回（合成）');
  const head = git('rev-parse', 'HEAD');
  const b = await board(t, root);
  const page = await api(b, `/api/gates/page?${new URLSearchParams({ session: 'deploy', gate: 'production-deploy' })}`);
  assert.equal(page.status, 200, page.text);
  const checks = page.json.items.map(item => ({ id: item.id, answer: item.kind === 'choice' ? item.choices[0].value : 'ok' }));
  // 頁の JS と同じ本文: 頁を開いた時に受け取った gitHead をそのまま送る。
  const body = JSON.stringify({ session: 'deploy', gate: 'production-deploy', actor: '山田', note: '配備の計画と戻し方を確かめた。', version: page.json.version, gitHead: page.json.gitHead, checks, decision: 'approve' });
  return { root, git, head, b, page, body };
}

test('Git 管理の案件: 頁で受け取った gitHead を POST に送ると本番への反映の承認が通り、受領証の gitHead が今の HEAD になる', async t => {
  const { root, head, b, page, body } = await gitDeployPage(t);
  assert.match(head, /^[0-9a-f]{40}$/);
  assert.equal(page.json.gitHead, head, '頁のデータに頁を開いた時の HEAD');
  const response = await post(b, body, { Origin: `http://127.0.0.1:${b.port}` });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.ok, true, response.json.error);
  assert.equal(response.json.receiptPath, 'work/approvals/deploy/production-deploy.json');
  const receipt = await readJson(join(root, response.json.receiptPath));
  assert.equal(receipt.decision, 'approved');
  assert.equal(receipt.gitHead, head, '受領証に今の HEAD');
});

test('Git 管理の案件: 頁を開いた後に commit すると、本番への反映の承認は 422（見た後に変わった）で断られ、何も書かない', async t => {
  const { root, git, head, b, body } = await gitDeployPage(t);
  git('commit', '-q', '--allow-empty', '-m', '見た後の commit（合成）');
  assert.notEqual(git('rev-parse', 'HEAD'), head);
  const response = await post(b, body, { Origin: `http://127.0.0.1:${b.port}` });
  assert.equal(response.status, 422, response.text);
  assert.equal(response.json.ok, false);
  assert.match(response.json.error, /^見た後に変わった（出す版の HEAD が変わった）: .*見た HEAD [0-9a-f]{12}、今の HEAD [0-9a-f]{12}/);
  assert.match(response.json.next, /頁を開き直し/);
  assert.equal(await exists(join(root, 'work/evidence/board')), false, '証拠を書かない');
  assert.equal(await exists(join(root, 'work/approvals')), false, '受領証を作らない');
  assert.deepEqual(await readdir(join(root, BOARD_DECISIONS_DIRECTORY)).catch(() => []), [], '押下の受領を作らない');
  assert.match(await readFile(join(root, 'work/sessions/deploy.md'), 'utf8'), /^gate_status: pending$/m, '作業記録の関門は判断待ちのまま');
});

test('画面の資源: 外部の資源・インラインの script と style・on 属性・確認窓・innerHTML を使わず、token 無しで返す', async t => {
  const root = await project(t);
  const b = await board(t, root);
  const html = await send(b.port, { path: '/' });
  const js = await send(b.port, { path: '/board.js' });
  const css = await send(b.port, { path: '/board.css' });
  for (const [label, response, type] of [['HTML', html, /^text\/html/], ['JS', js, /^text\/javascript/], ['CSS', css, /^text\/css/]]) {
    assert.equal(response.status, 200, label);
    assert.match(response.headers['content-type'], type, label);
    assertSecurityHeaders(response, label);
  }
  assert.equal(html.text, BOARD_ASSETS.html);
  assert.equal(js.text, BOARD_ASSETS.js);
  assert.match(html.text, /<html lang="ja">/);
  // インラインの script は無い（script は src だけで本文が空）。style の要素も style 属性も無い。on 属性も無い。
  for (const match of html.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(match[1], /\ssrc="\/board\.js"/);
    assert.equal(match[2].trim(), '');
  }
  assert.doesNotMatch(html.text, /<style\b|\sstyle\s*=/i);
  assert.doesNotMatch(html.text, /\son[a-z]+\s*=/i);
  // 外部の資源を読まない（src・href は自分の経路だけ）。
  for (const match of html.text.matchAll(/\s(?:src|href)="([^"]+)"/g)) assert.match(match[1], /^\/[a-z.]+$/, match[1]);
  assert.doesNotMatch(css.text, /@import|url\(/i);
  // 画面の JS: 閲覧器の確認窓・HTML として入れる書き方・属性の処理・文字列の実行を使わない。
  for (const pattern of [/\bconfirm\(/, /\bprompt\(/, /\balert\(/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\.on[a-z]+\s*=/, /setAttribute\(\s*['"]on/i, /\beval\(/, /new Function/, /https?:\/\//]) {
    assert.doesNotMatch(js.text, pattern, String(pattern));
  }
  // token は location.hash から読み、/api/* に X-Board-Token で付ける。403 の時の案内がある。
  assert.match(js.text, /location\.hash/);
  assert.match(js.text, /X-Board-Token/);
  assert.match(js.text, /端末に出た URL/);
  assert.match(js.text, /textContent/);
  assert.match(js.text, /図（Mermaid）/);
  assert.match(js.text, /承認を記録します。/);
  assert.match(js.text, /setInterval\(load, REFRESH_MS\)/);
  // 違う Host は画面も返さない。
  assert.equal((await send(b.port, { path: '/', headers: { Host: `evil.example:${b.port}` } })).status, 403);
});

// ---- 要件の回答の頁（形 3 の要件の正本の組がある案件） ----

const SET = 'docs/product/requirements';
const ANSWERS_DOC = `${SET}/01-回答の記録.md`;
const EVIDENCE = 'work/evidence/board/requirements';
// 画面の JS の禁止（board の画面の JS と同じ）。
const FORBIDDEN_JS = [/\bconfirm\(/, /\bprompt\(/, /\balert\(/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\.on[a-z]+\s*=/, /setAttribute\(\s*['"]on/i, /\beval\(/, /new Function/, /https?:\/\//];

/** 形 3 の試験用の案件: 材料の正本の組（tests/fixtures/requirements-v3）と表示、段 3 の依頼の記録、取り込みの CLI が要る tools・harness・package.json。 */
async function requirementsProject(t) {
  const root = await project(t);
  await rm(join(root, REQUIREMENT), { force: true });
  await cp(join(repository, 'tests/fixtures/requirements-v3'), join(root, SET), { recursive: true });
  for (const path of ['harness', 'package.json']) await cp(join(repository, path), join(root, path), { recursive: true });
  await writeRequirementViews(join(root, SET), { tier: 3 });
  await put(root, 'docs/product/intake/20261205-商品/intake.json', { id: '20261205-商品', title: '商品の管理', sessionId: 'quiet', tier: 3, createdAt: '2026-12-05T00:00:00.000Z', questions: [] });
  return root;
}
const requirementsPost = (b, path, body, headers = {}) => send(b.port, { method: 'POST', path, body, headers: { 'X-Board-Token': b.token, 'Content-Type': 'application/json', ...headers } });
async function pageOf(root, person) { return renderAnswerPageData(await readRequirementSources(join(root, SET)), { tier: 3, person }); }

// 画面の payload() と同じ形の書き出し。answers は問いの ID → 答えの欄。
function exportOf(page, answers = {}, version = page.version) {
  const questions = page.data.qs.map(question => ({ id: question.id, n: question.n, heavy: question.heavy, choice: null, text: '', who: '', firstChoice: null, sawAi: false, changedAfterAi: false, ...answers[question.id] }));
  return {
    format: 'requirements-answer/1', sheet: page.data.sheet, person: page.data.person, version, exportedAt: '2026-12-06T00:00:00.000Z',
    questions, marks: page.data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: null, note: '' })),
    figures: page.data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })), figureNote: '', walks: [], walkNote: '', other: '',
    counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 },
    unconfirmed: questions.filter(question => !question.choice).map(question => ({ kind: 'question', id: question.id, n: question.n, heavy: question.heavy })),
  };
}
async function listFiles(root, dir) {
  const found = [];
  const walk = async relative => {
    let entries;
    try { entries = await readdir(join(root, relative), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) { const path = `${relative}/${entry.name}`; if (entry.isDirectory()) await walk(path); else found.push(path); }
  };
  await walk(dir);
  return found.sort();
}

test('回答の頁: /answer の殻に script・style の中身・style 属性・on 属性が無く、CSP は今のまま。/answer.js・/answer.css は共有の部品、/answer-board.js は出す側', async t => {
  const root = await requirementsProject(t);
  const b = await board(t, root);
  const html = await send(b.port, { path: '/answer' });
  assert.equal(html.status, 200);
  assert.match(html.headers['content-type'], /^text\/html/);
  assert.equal(html.headers['content-security-policy'], CONTENT_SECURITY_POLICY);
  assert.equal(CONTENT_SECURITY_POLICY, "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", 'CSP の値を変えない');
  assert.equal(html.text, ANSWER_BOARD_ASSETS.html);
  const scripts = [...html.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.deepEqual(scripts.map(match => /\ssrc="([^"]+)"/.exec(match[1])?.[1]), ['/answer-board.js', '/answer.js'], '出す側を先に読む');
  for (const match of scripts) assert.equal(match[2].trim(), '', 'script の中身が無い');
  assert.doesNotMatch(html.text, /<style\b|\sstyle\s*=/i);
  assert.doesNotMatch(html.text, /\son[a-z]+\s*=/i);
  for (const match of html.text.matchAll(/\s(?:src|href)="([^"]+)"/g)) assert.match(match[1], /^\/[a-z.-]+$/, match[1]);
  for (const id of ['h1', 'status', 'nav', 's-intro', 's-refs', 's-figs', 's-walk', 's-qs', 's-ai', 's-next', 's-out']) assert.match(html.text, new RegExp(`id="${id}"`), id);
  const js = await send(b.port, { path: '/answer.js' });
  const css = await send(b.port, { path: '/answer.css' });
  const adapter = await send(b.port, { path: '/answer-board.js' });
  assert.equal(js.text, ANSWER_PAGE_ASSETS.script);
  assert.equal(css.text, ANSWER_PAGE_ASSETS.style);
  assert.equal(adapter.text, ANSWER_BOARD_ASSETS.js);
  for (const [label, response, type] of [['JS', js, /^text\/javascript/], ['CSS', css, /^text\/css/], ['出す側', adapter, /^text\/javascript/]]) {
    assert.equal(response.status, 200, label);
    assert.match(response.headers['content-type'], type, label);
    assert.equal(response.headers['content-security-policy'], CONTENT_SECURITY_POLICY, label);
  }
  for (const pattern of FORBIDDEN_JS) assert.doesNotMatch(adapter.text, pattern, `出す側: ${pattern}`);
  // 合言葉は fragment から読む（クエリに置かない）。見立ては頁に埋めない。
  assert.match(adapter.text, /location\.hash/);
  assert.match(adapter.text, /X-Board-Token/);
  assert.doesNotMatch(adapter.text, /location\.search/);
  assert.equal((await send(b.port, { path: '/answer', headers: { Host: `evil.example:${b.port}` } })).status, 403);
});

test('回答の頁: /api/state に答える人ごとの頁と承認の 1 枚が出て、書類の一覧は形 3 の正本を出さずに表示の人が読む物を出す。board の画面の JS が回答の頁へのリンクを fragment で作る', async t => {
  const root = await requirementsProject(t);
  const b = await board(t, root);
  const state = (await api(b, '/api/state')).json;
  assert.equal(state.requirements.available, true, JSON.stringify(state.requirements));
  assert.equal(state.requirements.tier, 3);
  assert.ok(state.requirements.people.some(entry => entry.person === '経理'));
  assert.ok(state.requirements.approvals.length > 0);
  for (const entry of state.requirements.approvals) {
    assert.match(entry.md, /^docs\/product\/requirements\/表示\/承認の1枚-.+\.md$/);
    assert.equal(typeof entry.canApprove, 'boolean');
    assert.deepEqual(Object.keys(entry.screenAnswers).sort(), ['board', 'file']);
  }
  const paths = state.documents.map(doc => doc.path);
  assert.equal(paths.some(path => /^docs\/product\/requirements\/[^/]+\.md$/.test(path)), false, `形 3 の正本は一覧に出さない: ${paths}`);
  // 材料には答え待ちで伏せた行があるので、AI の案が読める表示（要求一覧・追跡表・前提の台帳）は一覧に出さない。
  // 伏せた行が無くなった時に一覧に戻ることは、下の「伏せた行が無ければ」の試験で確かめる。
  assert.ok(state.requirements.hiddenRows > 0, '材料に伏せた行がある');
  for (const name of ['点検の結果.md']) assert.ok(paths.includes(`${SET}/表示/${name}`), name);
  for (const name of ['要求一覧.md', '追跡表.md', '前提の台帳.md']) assert.equal(paths.includes(`${SET}/表示/${name}`), false, `${name} は伏せた行がある間は出さない`);
  assert.ok(paths.includes(state.requirements.approvals[0].md));
  assert.equal(paths.some(path => /表示\/(?:回答|回答用紙|取り出し)-/.test(path)), false, '回答の頁・回答用紙・取り出しは一覧に出さない');
  const opened = await api(b, `/api/document?path=${encodeURIComponent(state.requirements.approvals[0].md)}`);
  assert.equal(opened.status, 200);
  assert.match(opened.json.text, /承認/);
  // 正本はパスを指せば今のまま読める（一覧に出さないだけ）。
  assert.equal((await api(b, `/api/document?path=${encodeURIComponent(ANSWERS_DOC)}`)).status, 200);
  assert.match(BOARD_ASSETS.js, /'\/answer#' \+ new URLSearchParams\(\{ token, person: entry\.person \}\)/);
  assert.match(BOARD_ASSETS.js, /回答の頁を開く: /);
});

test('回答の頁: 回答用紙で伏せた行の文は、/api/state の書類の一覧と承認の 1 枚から開ける文書のどれにも無い。一覧には出さない理由の 1 行が出る', async t => {
  const root = await requirementsProject(t);
  const b = await board(t, root);
  const state = (await api(b, '/api/state')).json;
  assert.equal(state.requirements.available, true, JSON.stringify(state.requirements));
  assert.equal(state.requirements.viewsWithheld, true);
  assert.equal(state.requirements.viewsWithheldNote, REQUIREMENT_VIEWS_WITHHELD_NOTE);
  assert.equal(REQUIREMENT_VIEWS_WITHHELD_NOTE, '答え待ちの問いがある間は、前提の台帳・追跡表・要求一覧は出しません（答える前に AI の案が見えるため）。');
  assert.match(BOARD_ASSETS.js, /requirements\.viewsWithheld && requirements\.viewsWithheldNote/, '画面の書類の一覧に理由の 1 行を出す');
  const sources = await readRequirementSources(join(root, SET));
  const model = parseRequirementSet(sources);
  const hidden = [];
  for (const entry of state.requirements.people) {
    const { sheet } = answerPageData(sources, { tier: 3, person: entry.person });
    assert.equal(entry.hidden, sheet.hidden.length, `${entry.person} の伏せた行の数`);
    for (const id of sheet.hidden) hidden.push({ person: entry.person, id, text: model.definitions[id].name });
  }
  assert.equal(state.requirements.hiddenRows, hidden.length);
  assert.ok(hidden.length > 0, '材料に伏せた行がある');
  const paths = [...new Set([...state.documents.map(doc => doc.path), ...state.requirements.approvals.map(entry => entry.md)])];
  assert.ok(paths.length > 0);
  for (const path of paths) {
    const opened = await api(b, `/api/document?path=${encodeURIComponent(path)}`);
    assert.equal(opened.status, 200, `${path}: ${opened.text}`);
    for (const row of hidden) assert.equal(opened.text.includes(JSON.stringify(row.text).slice(1, -1)), false, `${path} に ${row.person} の伏せた行 ${row.id} の文が無い`);
  }
});

test('回答の頁: 伏せた行が無ければ、書類の一覧に前提の台帳・追跡表・要求一覧が戻る（伏せるかは board のサーバーが伏せた行の数で決める）', async t => {
  const root = await requirementsProject(t);
  const shown = (await readProjectBoardState(root)).documents.map(doc => doc.path);
  const withheld = (await readProjectBoardState(root, { withholdRequirementViews: true })).documents.map(doc => doc.path);
  for (const name of ['要求一覧.md', '追跡表.md', '前提の台帳.md']) {
    assert.ok(shown.includes(`${SET}/表示/${name}`), `伏せた行が無い時は ${name} を出す`);
    assert.equal(withheld.includes(`${SET}/表示/${name}`), false, `伏せた行がある時は ${name} を出さない`);
  }
  for (const paths of [shown, withheld]) {
    assert.ok(paths.includes(`${SET}/表示/点検の結果.md`), '点検の結果はいつも出す');
    assert.ok(paths.some(path => /表示\/承認の1枚-.+\.md$/.test(path)), '承認の 1 枚はいつも出す');
    assert.ok(paths.includes(`${SET}/表示/設計一覧.md`), '設計一覧はいつも出す（伏せない）');
    assert.equal(paths.includes(`${SET}/表示/設計一覧.html`), false, '一覧に出すのは md だけ');
  }
  assert.deepEqual(withheld, shown.filter(path => !/表示\/(?:要求一覧|追跡表|前提の台帳)\.md$/.test(path)), '外すのはその 3 つだけ');
  // サーバーの決め方: 伏せた行の合計が 0 より大きい時だけ伏せる（材料は伏せた行がある）。
  const server = await readFile(join(repository, 'tools/lib/project-board-server.mjs'), 'utf8');
  assert.match(server, /const withhold = requirementState\.available === true && requirementState\.hiddenRows > 0;/);
  assert.match(server, /readProjectBoardState\(root, \{ withholdRequirementViews: withhold \}\)/);
});

test('回答の頁の守り: /api/requirements* も token・Host・Origin・JSON・64 KiB・書き込み口 1 本ずつの中にあり、外れた要求は何も書かない', async t => {
  const root = await requirementsProject(t);
  const b = await board(t, root);
  const page = await pageOf(root, '経理');
  const heavy = page.data.qs.find(question => question.heavy);
  const reveal = JSON.stringify({ person: '経理', version: page.version, question: heavy.id, choice: heavy.cands[0]?.label ?? 'unknown' });
  const exported = JSON.stringify(exportOf(page));
  const cases = [
    ['一覧の token 無し', () => send(b.port, { path: '/api/requirements' }), 403],
    ['頁の token 無し', () => send(b.port, { path: `/api/requirements/sheet?person=${encodeURIComponent('経理')}` }), 403],
    ['絵の token 無し', () => send(b.port, { path: `/api/requirements/figure?person=${encodeURIComponent('経理')}&name=${encodeURIComponent(page.figures[0])}` }), 403],
    ['見立ての token 無し', () => send(b.port, { method: 'POST', path: '/api/requirements/reveal', body: reveal, headers: { 'Content-Type': 'application/json' } }), 403],
    ['見立ての違う token', () => requirementsPost(b, '/api/requirements/reveal', reveal, { 'X-Board-Token': `${b.token}x` }), 403],
    ['見立ての違う Host', () => requirementsPost(b, '/api/requirements/reveal', reveal, { Host: `evil.example:${b.port}` }), 403],
    ['見立ての外の Origin', () => requirementsPost(b, '/api/requirements/reveal', reveal, { Origin: 'http://evil.example' }), 403],
    ['見立ての text/plain', () => requirementsPost(b, '/api/requirements/reveal', reveal, { 'Content-Type': 'text/plain' }), 415],
    ['回答の token 無し', () => send(b.port, { method: 'POST', path: '/api/requirements/answer', body: exported, headers: { 'Content-Type': 'application/json' } }), 403],
    ['回答の違う Host', () => requirementsPost(b, '/api/requirements/answer', exported, { Host: `127.0.0.1:${b.port + 1}` }), 403],
    ['回答の null の Origin', () => requirementsPost(b, '/api/requirements/answer', exported, { Origin: 'null' }), 403],
    ['回答の form', () => requirementsPost(b, '/api/requirements/answer', exported, { 'Content-Type': 'application/x-www-form-urlencoded' }), 415],
    ['回答の 64 KiB 超', () => requirementsPost(b, '/api/requirements/answer', JSON.stringify({ ...exportOf(page), other: 'あ'.repeat(BODY_LIMIT) })), 413],
    ['回答の GET', () => api(b, '/api/requirements/answer'), 405],
    ['頁の POST', () => requirementsPost(b, '/api/requirements/sheet', '{}'), 405],
    ['未知の要件の経路', () => api(b, '/api/requirements/unknown'), 404],
  ];
  const before = await readFile(join(root, ANSWERS_DOC));
  for (const [label, run, status] of cases) {
    const response = await run();
    assert.equal(response.status, status, `${label}: ${response.text}`);
    assertSecurityHeaders(response, label);
    assert.equal(response.headers['content-security-policy'], CONTENT_SECURITY_POLICY, label);
  }
  assert.equal(await exists(join(root, EVIDENCE)), false, '外れた要求は受領も最初の答えも書かない');
  assert.ok(before.equals(await readFile(join(root, ANSWERS_DOC))), '回答の記録は変わらない');
  // 書き込み口は 1 本ずつ: 同時の 2 本目の書き出しは 409 か、1 本目の後に通る（同じ書き出しは取り込み済み）。
  const [first, second] = await Promise.all([requirementsPost(b, '/api/requirements/answer', exported), requirementsPost(b, '/api/requirements/answer', exported)]);
  const statuses = [first.status, second.status].sort();
  assert.ok(statuses[0] === 200 && [200, 409].includes(statuses[1]), `${first.text} / ${second.text}`);
  const record = await readJson(join(root, SET, '取り込みの記録.json'));
  assert.equal(record.sections.length, 1, '同じ書き出しは 1 回だけ取り込まれる');
});

test('回答の頁: 頁のデータに見立てが無く、重い問いの見立ては候補にある答えを受けた後だけ返し、最初の答えは 2 回目で変わらない。軽い問いはおすすめを返す', async t => {
  const root = await requirementsProject(t);
  const b = await board(t, root);
  const summary = (await api(b, '/api/requirements')).json;
  const secrets = [];
  for (const { person } of summary.people) {
    const page = await pageOf(root, person);
    const response = await api(b, `/api/requirements/sheet?person=${encodeURIComponent(person)}`);
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(Object.keys(response.json).sort(), ['data', 'figures', 'person', 'sheet', 'version']);
    for (const view of Object.values(page.reveals)) {
      if (view.ai?.text) secrets.push(view.ai.text);
      if (view.rec) secrets.push(view.rec);
    }
    for (const text of secrets) assert.equal(response.text.includes(JSON.stringify(text).slice(1, -1)), false, `${person} の頁に見立て「${text}」が無い`);
    for (const question of response.json.data.qs) assert.ok(!('ai' in question) && !('rec' in question), question.id);
  }
  assert.ok(secrets.length > 0, '材料に見立ての文がある');
  // 絵は一覧にある名前だけ。
  const page = await pageOf(root, '倉庫担当');
  const figureOf = (person, name) => api(b, `/api/requirements/figure?person=${encodeURIComponent(person)}&name=${encodeURIComponent(name)}`);
  const svg = await figureOf('倉庫担当', page.figures[0]);
  assert.equal(svg.status, 200);
  assert.match(svg.headers['content-type'], /^image\/svg\+xml/);
  assert.match(svg.text, /^<svg\b/);
  for (const name of ['../00-製品.md', '無い絵.svg', '']) assert.equal((await figureOf('倉庫担当', name)).status, name ? 404 : 400, name);
  // 絵は人ごとに引く。答える人が無い・居ない要求は断る（ほかの人の絵を返さない）。
  assert.equal((await api(b, `/api/requirements/figure?name=${encodeURIComponent(page.figures[0])}`)).status, 400, '答える人が無い');
  assert.equal((await figureOf('居ない人', page.figures[0])).status, 404, '居ない人');
  // 人ごとの絵: セルの文を替えた人（材料の経理の 画面-UI-04）には替えた絵、替えの無い人には 表示/図/ と同じ絵を返す。
  // どの人のどの絵も、その人の頁のデータ（renderAnswerPageData の svgs）と同じ文字。
  let replacedPeople = 0, plainPeople = 0;
  for (const { person } of summary.people) {
    const own = await pageOf(root, person);
    const sheet = (await api(b, `/api/requirements/sheet?person=${encodeURIComponent(person)}`)).json;
    let marks = 0;
    for (const name of sheet.figures) {
      const served = await figureOf(person, name);
      assert.equal(served.status, 200, `${person} ${name}`);
      assert.equal(served.text, own.svgs[name], `${person} ${name}: その人の絵を返す`);
      const file = await readFile(join(root, SET, '表示', '図', name), 'utf8');
      if (served.text.includes(FIGURE_REDACTED_TEXT)) { marks += 1; assert.notEqual(served.text, file, `${person} ${name}: 替えた絵は 表示/図/ と違う`); }
      else assert.equal(served.text, file, `${person} ${name}: 替えの無い絵は 表示/図/ と同じ`);
    }
    // 断りの 1 文（refsNote）がある頁には替えた絵があり、無い頁には 1 枚も無い（頁の文と絵が合う）。
    assert.equal(marks > 0, typeof sheet.data.refsNote === 'string', `${person}: 断りの文と絵の替えが合う`);
    if (marks) replacedPeople += 1; else plainPeople += 1;
  }
  assert.ok(replacedPeople > 0 && plainPeople > 0, '材料に、替えのある人と無い人の両方が居る');
  // 同じ名前の絵でも、替えのある人（経理）と無い人（依頼者）で返りが違う。
  const [mine, others] = [await figureOf('経理', '画面-UI-04.svg'), await figureOf('IT', '画面-UI-04.svg')];
  assert.ok(mine.text.includes(FIGURE_REDACTED_TEXT) && !mine.text.includes('受け付けた時の単価を出'), '経理には替えた絵');
  assert.ok(!others.text.includes(FIGURE_REDACTED_TEXT) && others.text.includes('受け付けた時の単価を出'), 'IT にはそのままの絵');
  // 図で全体を見る: 参考の図（その人の絵に出ていない図）も頁のデータの refs と絵の名前の一覧にあり、同じ口から受けられる。
  for (const { person } of summary.people) {
    const sheet = (await api(b, `/api/requirements/sheet?person=${encodeURIComponent(person)}`)).json;
    const shown = sheet.data.refs;
    assert.deepEqual(sheet.figures, [...sheet.data.figs.map(figure => figure.name), ...shown.map(figure => figure.name)], `${person} の絵の名前の一覧`);
    assert.ok(shown.every(figure => Number.isInteger(figure.n) && !Object.hasOwn(figure, 'withheld')), `${person}: 参考の図は全部、番号を持つ（図ごと隠さない）`);
  }
  const reference = (await api(b, `/api/requirements/sheet?person=${encodeURIComponent('IT')}`)).json.data.refs.find(figure => figure.name === '画面の移り変わり.svg');
  assert.ok(reference && Number.isInteger(reference.n), '絵が 0 枚の人にも、画面の移り変わりが参考の図にある');
  const flow = await figureOf('IT', reference.name);
  assert.equal(flow.status, 200);
  assert.match(flow.text, /^<svg\b/);
  assert.equal((await api(b, `/api/requirements/sheet?person=${encodeURIComponent('居ない人')}`)).status, 404);
  // 重い問い: 答えが無い・候補に無い・版が違うと断る。
  const heavy = page.data.qs.find(question => question.heavy && page.reveals[question.id].ai?.label);
  const view = page.reveals[heavy.id].ai;
  const other = heavy.cands.find(choice => choice.label !== view.label);
  const ask = body => requirementsPost(b, '/api/requirements/reveal', JSON.stringify({ person: '倉庫担当', version: page.version, question: heavy.id, ...body }));
  for (const [label, body, status] of [['答え無し', { choice: null }, 422], ['候補に無い', { choice: 'Z' }, 422], ['おすすめ（重い問いには無い）', { choice: 'rec' }, 422], ['版が違う', { choice: other.label, version: '0123456789ab' }, 409], ['無い問い', { choice: other.label, question: 'ISS-99' }, 404]]) {
    const response = await ask(body);
    assert.equal(response.status, status, `${label}: ${response.text}`);
    assert.equal(response.text.includes(JSON.stringify(view.text ?? '\u0000').slice(1, -1)), false, `${label}: 見立てを返さない`);
  }
  const folder = (await listFiles(root, EVIDENCE));
  assert.deepEqual(folder, [], '断った見立ては最初の答えを書かない');
  const opened = await ask({ choice: other.label });
  assert.equal(opened.status, 200, opened.text);
  assert.deepEqual(opened.json.ai, view);
  assert.equal(opened.json.first.choice, other.label);
  const again = await ask({ choice: view.label });
  assert.equal(again.status, 200);
  assert.equal(again.json.first.choice, other.label, '2 回目は最初の答えを上書きしない');
  const firstFile = (await listFiles(root, EVIDENCE)).find(path => path.endsWith('/最初の答え.json'));
  assert.ok(firstFile, '最初の答えの記録が置き場にある');
  const firstRecord = await readJson(join(root, firstFile));
  assert.deepEqual(Object.keys(firstRecord).sort(), ['first', 'person', 'schemaVersion', 'sheet', 'version']);
  assert.equal(firstRecord.first[heavy.id].choice, other.label);
  // 軽い問い: choice が null でもおすすめを返し、最初の答えは記録しない。
  const it = await pageOf(root, 'IT');
  const light = it.data.qs.find(question => !question.heavy && question.hasRec);
  const rec = await requirementsPost(b, '/api/requirements/reveal', JSON.stringify({ person: 'IT', version: it.version, question: light.id, choice: null }));
  assert.equal(rec.status, 200, rec.text);
  assert.equal(rec.json.rec, it.reveals[light.id].rec);
  assert.equal((await listFiles(root, EVIDENCE)).filter(path => path.endsWith('/最初の答え.json')).length, 1, '軽い問いは最初の答えを記録しない');
});

test('回答の頁: 伏せた行の文は頁のデータに無く、結ぶ重い問いの最初の答えをすべて受けた後の見立ての返し（rows）にだけ出る', async t => {
  const root = await requirementsProject(t);
  const b = await board(t, root);
  const page = await pageOf(root, '依頼者');
  const hidden = page.hiddenRows.find(row => row.id === 'BR-09');
  assert.ok(hidden, '材料の依頼者の BR-09 は答えの後に出す伏せた行');
  assert.deepEqual(hidden.after, ['EX-18', 'ISS-01']);
  const response = await api(b, `/api/requirements/sheet?person=${encodeURIComponent('依頼者')}`);
  assert.equal(response.status, 200, response.text);
  for (const row of page.hiddenRows) assert.equal(response.text.includes(JSON.stringify(row.text).slice(1, -1)), false, `頁のデータに ${row.id} の文が無い`);
  const ask = question => requirementsPost(b, '/api/requirements/reveal', JSON.stringify({ person: '依頼者', version: page.version, question, choice: page.data.qs.find(entry => entry.id === question).cands[0]?.label ?? 'unknown' }));
  const partial = await ask('EX-18');
  assert.equal(partial.status, 200, partial.text);
  assert.equal(partial.json.rows.some(row => row.id === 'BR-09'), false, '一部の問いの最初の答えだけでは返さない');
  assert.equal(partial.text.includes(JSON.stringify(hidden.text).slice(1, -1)), false);
  const all = await ask('ISS-01');
  assert.equal(all.status, 200, all.text);
  assert.deepEqual(all.json.rows.find(row => row.id === 'BR-09'), { id: 'BR-09', text: hidden.text }, '全部の最初の答えを受けた後に返す');
  // 最初の答えの記録（受領の作り）は今のまま。
  const firstFile = (await listFiles(root, EVIDENCE)).find(path => path.endsWith('/最初の答え.json'));
  assert.deepEqual(Object.keys((await readJson(join(root, firstFile))).first).sort(), ['EX-18', 'ISS-01']);
  // 伏せた行の文を書き換えると版が変わり、前の版の頁からは文を受け取れない（取り込みも版で断る）。
  const rules = join(root, SET, '10-商品の管理.md');
  const before = await readFile(rules, 'utf8');
  await writeFile(rules, before.replace('注文に使われたことがある商品は削除できず、取扱終了にする。', '注文に使われたことがある商品も削除できる。'), 'utf8');
  const changed = await pageOf(root, '依頼者');
  assert.notEqual(changed.version, page.version, '伏せた行の文は版に入る');
  const stale = await ask('ISS-01');
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.text.includes('注文に使われたことがある商品も削除できる'), false, '前の版の頁に書き換えた文を返さない');
});

test('回答の頁: 書き出しを受けると受領と書き出しを置き場に書き、取り込みの CLI が回答の記録に screen（board）の節を足す。版の違う書き出しは断り、回答の記録は変わらない', async t => {
  const root = await requirementsProject(t);
  const b = await board(t, root);
  const page = await pageOf(root, '倉庫担当');
  const before = await readFile(join(root, ANSWERS_DOC));
  // 版の違う書き出し: 409 で何も書かない。
  const stale = await requirementsPost(b, '/api/requirements/answer', JSON.stringify(exportOf(page, {}, '0123456789ab')));
  assert.equal(stale.status, 409, stale.text);
  assert.match(stale.json.error, /版/);
  assert.ok(before.equals(await readFile(join(root, ANSWERS_DOC))), '版の違う書き出しで回答の記録のバイトは変わらない');
  assert.deepEqual(await listFiles(root, EVIDENCE), []);
  // 重い問いの見立てを開いてから答える。
  const heavy = page.data.qs.find(question => question.heavy && page.reveals[question.id].ai?.label);
  const view = page.reveals[heavy.id].ai;
  const other = heavy.cands.find(choice => choice.label !== view.label);
  assert.equal((await requirementsPost(b, '/api/requirements/reveal', JSON.stringify({ person: '倉庫担当', version: page.version, question: heavy.id, choice: other.label }))).status, 200);
  const body = JSON.stringify(exportOf(page, { [heavy.id]: { choice: view.label, firstChoice: other.label, sawAi: true, changedAfterAi: true } }), null, 1);
  const response = await requirementsPost(b, '/api/requirements/answer', body, { Origin: `http://127.0.0.1:${b.port}` });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.ok, true, response.json.error);
  assert.equal(response.json.status, 'imported');
  const files = await listFiles(root, EVIDENCE);
  const exportFile = files.find(path => /\/書き出し-\d{8}T\d{9}Z\.json$/.test(path));
  const receiptFile = files.find(path => /\/受領-\d{8}T\d{9}Z\.json$/.test(path));
  assert.ok(exportFile && receiptFile, files.join('\n'));
  assert.equal(response.json.receiptPath, receiptFile);
  assert.equal(await readFile(join(root, exportFile), 'utf8'), body, '受けた本文のバイトそのまま');
  const receipt = await readJson(join(root, receiptFile));
  assert.deepEqual(Object.keys(receipt).sort(), ['exportSha256', 'first', 'person', 'receivedAt', 'schemaVersion', 'sheet', 'version']);
  assert.equal(receipt.first[heavy.id].choice, other.label);
  const text = await readFile(join(root, ANSWERS_DOC), 'utf8');
  assert.match(text, /screen（board）/);
  const record = await readJson(join(root, SET, '取り込みの記録.json'));
  assert.equal(record.sections.length, 1);
  assert.equal(record.sections[0].receipt, receiptFile);
  assert.equal(record.sections[0].route, 'screen（board）');
  // 同じ書き出しをもう一度: 取り込み済み。節は増えない。
  const again = await requirementsPost(b, '/api/requirements/answer', body);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.status, 'already');
  assert.equal((await readJson(join(root, SET, '取り込みの記録.json'))).sections.length, 1);
  // 承認の 1 枚の一覧に board の答えの数が出る。
  const state = (await api(b, '/api/state')).json;
  assert.ok(state.requirements.approvals.some(entry => entry.screenAnswers.board > 0), JSON.stringify(state.requirements.approvals));
  // 画面の行は、承認の 1 枚と同じ数え方（人の数）で出す。
  assert.ok(state.requirements.approvals.some(entry => entry.screenPeople?.board === 1 && entry.screenPeople.all === 1), JSON.stringify(state.requirements.approvals));
});

test('試作のリンク: /api/requirements/prototypes は合言葉・Host・Origin の守りの中で、規則に合う行だけを正本の画面の名前と記録した時刻と一緒に返し、手で書き換えた規則の外の行は返さずに数を返す', async t => {
  const root = await requirementsProject(t);
  const b = await board(t, root);
  const path = '/api/requirements/prototypes';
  // 記録が無い時は空（頁は欄を出さない）。
  const empty = await api(b, path);
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual([empty.json.links, empty.json.excluded], [[], 0]);
  await setPrototypeLink(root, { screen: 'UI-01', url: 'http://localhost:5173/products', now: new Date('2026-12-07T01:00:00.000Z') });
  await setPrototypeLink(root, { screen: 'UI-03', url: 'http://[::1]:5173/orders', now: new Date('2026-12-07T02:00:00.000Z') });
  const record = await readJson(join(root, PROTOTYPE_LINKS_PATH));
  record.links['UI-02'] = { url: 'http://evil.example/steal', recordedAt: '2026-12-07T03:00:00.000Z' };
  record.links['UI-04'] = { url: 'javascript:alert(document.domain)', recordedAt: '2026-12-07T03:00:00.000Z' };
  record.links['UI-05'] = { url: 'http://someone:secret@localhost:5173/', recordedAt: '2026-12-07T03:00:00.000Z' };
  await put(root, PROTOTYPE_LINKS_PATH, record);
  const response = await api(b, path);
  assert.equal(response.status, 200, response.text);
  assertSecurityHeaders(response, '試作のリンク');
  assert.equal(response.headers['content-security-policy'], CONTENT_SECURITY_POLICY);
  assert.deepEqual(response.json.links, [
    { screen: 'UI-01', name: '商品の一覧', url: 'http://localhost:5173/products', recordedAt: '2026-12-07T01:00:00.000Z' },
    { screen: 'UI-03', name: '注文の一覧', url: 'http://[::1]:5173/orders', recordedAt: '2026-12-07T02:00:00.000Z' },
  ]);
  assert.equal(response.json.excluded, 3);
  assert.deepEqual(response.json.excludedReasons.map(entry => entry.screen).sort(), ['UI-02', 'UI-04', 'UI-05']);
  for (const text of ['evil.example', 'steal', 'alert(document.domain)', 'someone', 'secret']) assert.equal(response.text.includes(text), false, `外した行の中身「${text}」を返さない`);
  // 守り: 今の API と同じ。外れた要求は 403・405。
  for (const [label, run, status] of [
    ['token 無し', () => send(b.port, { path }), 403],
    ['違う token', () => api(b, path, { headers: { 'X-Board-Token': `${b.token}x` } }), 403],
    ['違う Host', () => api(b, path, { headers: { Host: `evil.example:${b.port}` } }), 403],
    ['外の Origin', () => api(b, path, { headers: { Origin: 'http://evil.example' } }), 403],
    ['POST', () => requirementsPost(b, path, '{}'), 405],
  ]) {
    const refused = await run();
    assert.equal(refused.status, status, `${label}: ${refused.text}`);
    assertSecurityHeaders(refused, label);
    assert.equal(refused.text.includes('localhost:5173'), false, `${label}: 試作の URL を返さない`);
  }
  // 記録は読むだけ（board は書かない）。
  assert.deepEqual(await readJson(join(root, PROTOTYPE_LINKS_PATH)), record);
});

test('試作のリンク: 形 3 の要件の正本の組が無い案件では /api/requirements/prototypes は 404', async t => {
  const root = await project(t);
  const b = await board(t, root);
  const response = await api(b, '/api/requirements/prototypes');
  assert.equal(response.status, 404, response.text);
  assert.match(response.json.error, /形 3 の要件の正本の組/);
});

test('静的に: board の回答の頁の処理は取り込みの書き込みの関数を import せず、書く口は work/evidence/board/requirements/ の 1 つだけ', async () => {
  const answers = await readFile(join(repository, 'tools/lib/project-board-answers.mjs'), 'utf8');
  const server = await readFile(join(repository, 'tools/lib/project-board-server.mjs'), 'utf8');
  for (const [label, source] of [['answers', answers], ['server', server]]) {
    assert.doesNotMatch(source, /from '\.\/requirements-import\.mjs'/, `${label}: requirements-import.mjs を import しない`);
    for (const name of ['importAnswerExport', 'writeRequirementViews', 'writeFile(', 'appendFile(', 'rename(', 'copyFile(']) assert.equal(source.includes(name), false, `${label}: ${name}`);
  }
  assert.equal(server.includes('atomicWrite'), false, 'server は書かない');
  const writes = [...answers.matchAll(/atomicWrite\((.+?)\);/g)].map(match => match[1].trim());
  assert.deepEqual(writes, ["pathInside(root, relative, 'board の回答の記録'), content"], '書く口は 1 つ');
  assert.match(answers, /if \(!relative\.startsWith\(`\$\{ANSWER_EVIDENCE_DIRECTORY\}\/`\) \|\| relative\.includes\('\.\.'\)\) throw/);
  assert.match(answers, /export const ANSWER_EVIDENCE_DIRECTORY = 'work\/evidence\/board\/requirements';/);
  const callers = [...answers.matchAll(/await writeEvidenceFile\(root, ([^,]+),/g)].map(match => match[1].trim());
  assert.deepEqual(callers.sort(), ['`${folder}/${FIRST_ANSWERS_NAME}`', 'exportPath', 'receiptPath'].sort());
  assert.match(answers, /\['requirements', 'import', `--tier=\$\{found\.tier\}`, `--file=\$\{exportPath\}`, `--board-receipt=\$\{receiptPath\}`\]/);
});

// ---- 結び付いていない会話と、カードの番・持ち主の描画 ----
// 画面の JS から関数の文字列を取り出し、最小の DOM の代わり（el は { tag, props, children } を返す）で動かして、出る文字を確かめる。
function clientPart(pattern, label) {
  const match = BOARD_ASSETS.js.match(pattern);
  assert.ok(match, `画面の JS に ${label} がある`);
  return match[0];
}
function sandbox() {
  const nodes = {};
  const context = {
    nodes,
    el: (tag, props, children) => ({ tag, props: props || {}, children: [].concat(children === undefined ? [] : children).filter(child => child !== null && child !== undefined && child !== false) }),
    byId: id => (nodes[id] ??= { hidden: undefined, children: [] }),
    fill: (id, list) => { (nodes[id] ??= { hidden: undefined }).children = list; },
    empty: text => ({ tag: 'p', props: { text }, children: [] }),
  };
  vm.createContext(context);
  vm.runInContext([
    clientPart(/const CLAUDE_STATE = [^\n]*\n/, 'CLAUDE_STATE'),
    clientPart(/function row\(label, value\) \{[^\n]*\n/, 'row'),
    clientPart(/function ownershipRows\(own\) \{[\s\S]*?\n {2}\}\n/, 'ownershipRows'),
    clientPart(/function renderUnbound\(activity\) \{[\s\S]*?\n {2}\}\n/, 'renderUnbound'),
    'globalThis.ownershipRows = ownershipRows; globalThis.renderUnbound = renderUnbound;',
  ].join('\n'), context);
  return context;
}
const textOf = node => typeof node === 'string' ? node : [node.props?.text ?? '', ...(node.children ?? []).map(textOf)].join('');

test('/api/state の動作状況に、結び付いていない会話（Claude Code の記録と台帳の Copilot の会話のうち、どの作業記録にも結び付かず最後の 30 分に動いた物）が入り、画面の上部に出る', async t => {
  const root = await project(t);
  const claudeDir = join(root, '.claude-records');
  const now = Date.now();
  const line = JSON.stringify({ type: 'assistant', timestamp: new Date(now - 30000).toISOString(), message: { content: [{ type: 'text', text: '回答' }] } }) + '\n';
  const free = 'aaaaaaaa-1111-2222-3333-444444444444', bound = 'bbbbbbbb-1111-2222-3333-444444444444', old = 'cccccccc-1111-2222-3333-444444444444';
  for (const sid of [free, bound, old]) await put(claudeDir, `${sid}.jsonl`, line);
  const { utimes } = await import('node:fs/promises');
  const past = new Date(now - 40 * 60 * 1000);
  await utimes(join(claudeDir, `${old}.jsonl`), past, past);
  await bindConversation(root, { provider: 'claude', id: bound, workSession: 'quiet', via: 'claim' });
  await touchConversation(root, { provider: 'copilot', id: 'dddddddd-copilot-free', state: 'responding' });
  await bindConversation(root, { provider: 'copilot', id: 'eeeeeeee-copilot-bound', workSession: 'deploy', via: 'claim' });
  const b = await startProjectBoard(root, { port: 0, claudeProjectsDir: claudeDir });
  t.after(() => b.close());
  const response = await api(b, '/api/state');
  assert.equal(response.status, 200);
  const unbound = response.json.activity.unbound;
  assert.deepEqual(unbound.map(item => item.provider + ' ' + item.id).sort(), ['claude aaaaaaaa', 'copilot dddddddd'], JSON.stringify(unbound));
  for (const item of unbound) assert.deepEqual(Object.keys(item).sort(), ['id', 'lastSeen', 'provider', 'state']);
  // 作業記録のカードの番・持ち主（結び付いた quiet は claude の会話が持つ）。
  const quiet = response.json.sessions.find(card => card.id === 'quiet');
  assert.equal(quiet.ownership.owner.provider, 'claude');
  assert.equal(quiet.ownership.turn.kind, 'ai-responding');
  // 画面: 上部の欄に出し、無い時は隠す。
  assert.match(BOARD_ASSETS.html, /<main id="content" hidden>\n<section id="unbound-section"[^>]*hidden>/, '人の判断待ちより上に置く');
  const ui = sandbox();
  ui.renderUnbound(response.json.activity);
  assert.equal(ui.nodes['unbound-section'].hidden, false);
  const shown = ui.nodes.unbound.children.map(textOf).join('\n');
  assert.match(shown, /claude aaaaaaaa: 動作中・最後に動いた /, 'Claude Code の会話は記録の状態（2 分以内の更新は動作中）');
  assert.match(shown, /copilot dddddddd: 応答中・最後に動いた /);
  assert.match(shown, /session claim --id/);
  ui.renderUnbound({ unbound: [] });
  assert.equal(ui.nodes['unbound-section'].hidden, true);
});

test('作業記録のカードの描画: 番・持ち主・記録の時と今の枝・記録の後のコミットと未コミット・重なり・結び付けを出し、持ち主が無い時は「無し」', () => {
  const ui = sandbox();
  const own = {
    turn: { kind: 'handoff-risk', label: '引継ぎ漏れの恐れ', next: '記録の後の変更を確かめて checkpoint する。次: 画面' },
    owner: { provider: 'claude', state: 'idle', stateLabel: '応答を終えた', lastSeen: '2026-12-10T01:23:00.000Z', lastSeenLabel: '2026-12-10 01:23 UTC' },
    position: { recordBranch: 'main', recordHead: 'abc1234', currentBranch: 'main', currentHead: 'def5678', inBranch: true, commits: 2, commitList: [], otherCommits: 1, dirty: 1, unknownDirty: 0, reason: null },
    overlaps: ['重なり: stock screen（S-2）と src/order/**・src/order/stock.js'],
    lastBinding: '2026-12-10 01:00 UTC に claude の会話から copilot の会話へ移った（claim）',
  };
  const text = ui.ownershipRows(own).map(textOf).join('\n');
  for (const expected of ['番', '引継ぎ漏れの恐れ（記録の後の変更を確かめて checkpoint する。次: 画面）', 'claude・応答を終えた・最後に見えた 2026-12-10 01:23 UTC',
    '記録の時の枝', 'main abc1234', '今の枝', 'main def5678', 'この作業のコミット 2 件（それ以外 1 件）・未コミット 1 件（誰の物か分からない 0 件）',
    '重なり', '注意重なり: stock screen（S-2）と src/order/**', '結び付け', 'claude の会話から copilot の会話へ移った（claim）']) assert.ok(text.includes(expected), expected + '\n' + text);
  const none = ui.ownershipRows({ turn: { kind: 'ai-no-owner', label: 'AI の番（持ち主なし）', next: 'n' }, owner: { provider: null, state: 'none', stateLabel: '無し' }, position: { recordBranch: 'main', recordHead: 'abc1234', currentBranch: 'main', currentHead: 'def5678', inBranch: false, dirty: 0, unknownDirty: 0 }, overlaps: [], lastBinding: null }).map(textOf).join('\n');
  assert.ok(none.includes('持ち主\n無し'), none);
  assert.ok(none.includes('記録の時の HEAD が今の枝に無い'), none);
  assert.ok(!none.includes('結び付け'));
  assert.equal(ui.ownershipRows(undefined).length, 0, '閉じた作業記録（ownership が無い）は何も足さない');
});

test('作業記録のカードの描画: 記録の後のこの作業のコミットを最大 5 件、SHA 7 文字と件名で出し、件名は文字として入れる', () => {
  const ui = sandbox();
  const commitList = [
    { sha: '1111111', subject: '注文の検証を足す' }, { sha: '2222222aaaa', subject: '<b>在庫</b> の表示' }, { sha: '3333333', subject: 'c' },
    { sha: '4444444', subject: 'd' }, { sha: '5555555', subject: 'e' }, { sha: '6666666', subject: '6 件目は出さない' },
  ];
  const own = {
    turn: { kind: 'ai-responding', label: 'AI の番（応答中）', next: 'n' }, owner: { provider: 'claude', state: 'responding', stateLabel: '応答中', lastSeenLabel: '2026-12-10 01:23 UTC' },
    position: { recordBranch: 'main', recordHead: 'abc1234', currentBranch: 'main', currentHead: 'def5678', inBranch: true, commits: 7, commitList, otherCommits: 0, dirty: 0, unknownDirty: 0, reason: null },
    overlaps: [], lastBinding: null,
  };
  const rows = ui.ownershipRows(own);
  const text = rows.map(textOf).join('\n');
  assert.ok(text.includes('この作業のコミット 7 件（それ以外 0 件）'), text);
  const index = rows.findIndex(node => node.tag === 'dt' && node.props.text === 'この作業のコミット');
  assert.ok(index >= 0, 'コミットの一覧の欄がある\n' + text);
  const lines = rows[index + 1].children.map(textOf);
  assert.deepEqual(lines, ['1111111 注文の検証を足す', '2222222 <b>在庫</b> の表示', '3333333 c', '4444444 d', '5555555 e']);
  for (const node of rows[index + 1].children) assert.deepEqual(Object.keys(node.props), ['text'], '件名は text（textContent）で入れ、HTML として入れない');
  const without = ui.ownershipRows({ ...own, position: { ...own.position, commits: 0, commitList: [] } }).map(textOf).join('\n');
  assert.ok(!without.includes('この作業のコミット\n'), '一覧が空の時は欄を出さない\n' + without);
});
