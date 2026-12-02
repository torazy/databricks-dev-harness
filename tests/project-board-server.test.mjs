// 案件の board の待ち受けと画面（tools/lib/project-board-server.mjs）と入口（node tools/harness.mjs board）。
// os.tmpdir に試験用の案件を作り、ハーネスの tools/ と harness.config.json を写す（関門の応答は子のプロセスで本物の CLI を呼ぶ）。
// 待ち受けは空いている番号（0）で始め、試験の終わりに必ず止める。Databricks にも外部のネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import process from 'node:process';
import { exists, readJson } from '../tools/lib/shared.mjs';
import { BOARD_ASSETS, BODY_LIMIT, parseBoardPort, startProjectBoard } from '../tools/lib/project-board-server.mjs';
import { repository } from './helpers/workloads.mjs';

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
  assert.ok(actions.commands.length > 0, 'ほかの関門の CLI の行');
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
  const b = await board(t, root);
  const response = await post(b, JSON.stringify({ session: 'deploy', gate: 'production-deploy', actor: '山田', statement: '配備の計画と戻し方を確かめた。' }), { Origin: `http://127.0.0.1:${b.port}`, 'Content-Type': 'application/json; charset=utf-8' });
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
  const again = await post(b, JSON.stringify({ session: 'quiet', gate: 'verdict-contract', actor: '山田', statement: '了承した。' }));
  assert.equal(again.status, 422);
  assert.equal(again.json.ok, false);
  assert.match(again.json.error, /board で応答できる関門/);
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
