// 案件の board の読み取りの集約の試験。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test from 'node:test';
import { readProductDocument, readProjectBoardState, splitMermaidBlocks } from '../tools/lib/project-board-state.mjs';
import { spawnSync } from 'node:child_process';
import { startSession } from '../tools/lib/memory.mjs';
import { workState } from '../tools/lib/work-state.mjs';
import { bindConversation, recordResponseEnd } from '../tools/lib/work-claims.mjs';

const PREFIX = 'harness-board-state-';

async function put(root, name, content) {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

async function temporary(t, prefix = PREFIX) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, prefix));
  t.after(async () => {
    // 後片付けは tmp の中の、この試験が作ったフォルダーだけ。
    assert.ok(root.startsWith(parent + sep));
    assert.ok(root.slice(parent.length + 1).startsWith(prefix));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function session(id, { title, gate = 'product-intent', gateStatus = 'approved', focus = 'unassigned', updated }) {
  return ['---', `id: ${id}`, `title: ${title}`, 'status: active', 'intent: define', 'provider: claude', 'phase: build', `gate: ${gate}`, `gate_status: ${gateStatus}`,
    `focus_task: ${focus}`, `updated: ${updated}`, 'requirement: docs/product/requirements/demo-要件定義.md', 'architecture: docs/product/functions/demo-機能設計.md',
    '---', '', `# 作業セッション: ${title}`, '', '## 確認済みの状態', '', `- ${title} の現在地`, '', '## 次の作業', '', '- 次にやること', '', '## 停止理由と人の判断', '', '- none', ''].join('\n');
}

function task(id, { sessionId, status, risk, touches }) {
  const record = {
    id, title: `${id} の作業`, session: sessionId, requirement: 'docs/product/requirements/demo-要件定義.md', architecture: 'docs/product/functions/demo-機能設計.md',
    done_when: 'AC-01 を満たす', risk, status, depends_on: [], evidence: [], verifier_evidence: 'none', created: '2026-11-19T00:00:00.000Z', updated: '2026-11-19T00:00:00.000Z',
    integration_contract: 'none', integration_release: 'none', integration_environment: 'none', touches,
  };
  return '---\n' + Object.entries(record).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n') + `\n---\n\n# Task ${id}\n`;
}

const FUNCTIONS_DOC = [
  '---', 'title: demo の機能設計', '---', '', '# demo の機能設計', '', '## 処理の流れ', '', '```mermaid', 'flowchart LR', '  A[入力] --> B[集計]', '```', '',
  '## 例', '', '```js', 'const x = 1;', '```', '', '<script>alert(1)</script>', '',
].join('\n');

const TEST_SPEC = [
  '---', 'requirement: docs/product/requirements/demo-要件定義.md', '---', '# demo テスト仕様', '', '## 対象と層', '',
  '| 層 | 確かめること | 適用 | 理由 |', '|---|---|---|---|', '| 2 | 計算 | 適用する | 中心の処理 |', '', '## テスト一覧', '',
  '| テストID | 層 | 対象ID | 環境 | 前提 | 手順 | 期待する結果 | 自動化 | 状態 |', '|---|---|---|---|---|---|---|---|---|',
  '| TC-01 | 2 unit | AC-01 | local | なし | 開く → 押す | 合計が出る | tests/demo.test.mjs | 作成済み |', '',
].join('\n');

/** 試験用の案件の形を作る。作業記録 2 件（S-1 は関門の判断待ち）・task 3 件・駆動役の状態・依頼・製品文書・テストの計画と結果・配備の記録。 */
async function project(t) {
  const root = await temporary(t);
  await put(root, 'docs/product/requirements/demo-要件定義.md', '---\nstatus: draft\n---\n# demo の要件定義\n\n## 受入条件\n\n- AC-01: 合計が出る。\n');
  await put(root, 'docs/product/functions/demo-機能設計.md', FUNCTIONS_DOC);
  await put(root, 'docs/product/tests/demo-テスト仕様.md', TEST_SPEC);
  await put(root, 'work/sessions/S-1.md', session('S-1', { title: '集計の画面', gateStatus: 'pending', focus: 'TV-01', updated: '2026-11-19T02:00:00Z' }));
  await put(root, 'work/sessions/S-2.md', session('S-2', { title: '取り込みの処理', gate: 'ui-mock', updated: '2026-11-19T01:00:00Z' }));
  await put(root, 'work/sessions/README.md', '# 作業記録\n');
  await put(root, 'work/tasks/TV-01.md', task('TV-01', { sessionId: 'S-1', status: 'running', risk: 'high', touches: ['apps/a/**', 'uc:main.demo.sales'] }));
  await put(root, 'work/tasks/TV-02.md', task('TV-02', { sessionId: 'S-1', status: 'done', risk: 'low', touches: ['apps/a/**', 'apps/b/**'] }));
  await put(root, 'work/tasks/TV-03.md', task('TV-03', { sessionId: 'S-2', status: 'planned', risk: 'medium', touches: [] }));
  await put(root, 'work/drive/S-2.json', { schemaVersion: 1, session: 'S-2', status: 'awaiting-human', reason: null, tasks: {} });
  await put(root, 'work/drive/S-2.jsonl', '{"type":"start"}\n');
  await put(root, 'work/drive/S-3.json', { schemaVersion: 1, session: 'S-3', status: 'stopped', reason: { code: 'retry-limit', text: 'task TV-09 は 3 回の試行で合格しませんでした。' } });
  await put(root, 'work/drive/S-4.json', { schemaVersion: 1, session: 'S-4', status: 'running', reason: null });
  await put(root, 'docs/product/intake/20261119-000000-000-demo/intake.json', {
    schemaVersion: 1, id: '20261119-000000-000-demo', sessionId: 'S-1', title: '売上の集計', status: 'needs-answers',
    questions: [
      { id: 'Q-01', question: '誰の業務を改善しますか。', material: true, category: 'product-outcome', resolutionOwner: 'human-decision', status: 'answered', answer: '営業' },
      { id: 'Q-02', question: '対象外の範囲は何ですか。', material: true, category: 'scope', resolutionOwner: 'human-decision', status: 'open', answer: null },
    ],
  });
  await put(root, 'docs/product/intake/20261119-000000-001-done/intake.json', {
    schemaVersion: 1, id: '20261119-000000-001-done', sessionId: 'S-2', title: '回答済み', status: 'ready-for-approval',
    questions: [{ id: 'Q-01', question: '誰の業務ですか。', material: true, status: 'answered', answer: '経理' }],
  });
  await put(root, 'work/quality/demo-テスト計画-20261118.json', {
    schemaVersion: 1, feature: 'demo', spec: { path: 'docs/product/tests/demo-テスト仕様.md', sha256: 'x' }, size: '小',
    selected: [], skipped: [{ id: 'TC-01', reason: '小: 触った箇所に関係しない' }], gaps: [{ kind: 'selection', message: '一致する TC がありません。' }], createdAt: '2026-11-18T00:00:00.000Z',
  });
  await put(root, 'work/quality/demo-テスト計画-20261119.json', {
    schemaVersion: 1, feature: 'demo', spec: { path: 'docs/product/tests/demo-テスト仕様.md', sha256: 'x' }, size: '中',
    selected: [{ id: 'TC-01', level: 'unit', reason: '中: 機能の一式' }], skipped: [], gaps: [], createdAt: '2026-11-19T00:00:00.000Z',
  });
  await put(root, 'work/evidence/2026-11-19-demo-テスト結果.json', {
    schemaVersion: 1, feature: 'demo', date: '2026-11-19', plan: { path: 'work/quality/demo-テスト計画-20261119.json', size: '中' }, overall: 'incomplete',
    counts: { pass: 0, fail: 0, 'not-run': 1, blocked: 0, missing: 0 }, results: [{ id: 'TC-01', status: 'not-run', summaryLine: '開発環境が無い' }],
    notRun: [{ id: 'TC-01', status: 'not-run', reason: '開発環境が無い' }], createdAt: '2026-11-19T03:00:00.000Z',
  });
  await put(root, 'work/evidence/deployments/20261118-090000-000-dev-check.json', { schemaVersion: 1, kind: 'platform-check', target: 'dev' });
  await put(root, 'work/evidence/deployments/20261119-100000-000-dev.json', { schemaVersion: 1, kind: 'deployment-allowance', allowedAt: '2026-11-19T10:00:00.000Z', action: 'deploy', target: 'dev', profile: 'DEV', result: 'allowed-by-hook; deployment outcome not observed' });
  await put(root, 'work/evidence/deployments/20261119-100000-000-dev-outcome.md', '# dev への配備の結果\n\n- 成功\n');
  return root;
}

async function snapshot(root) {
  const files = {};
  const walk = async (directory, prefix) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name), name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) files[name] = 'link';
      else if (entry.isDirectory()) { files[name + '/'] = 'dir'; await walk(path, name); }
      else files[name] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
  };
  await walk(root, '');
  return files;
}

test('読み取りの集約: 作業記録ごとのカードに題名・状態・段階・関門・要件・注目の task・更新・task の数・最大の risk・touches の和が入る', async (t) => {
  const root = await project(t);
  const state = await readProjectBoardState(root);
  assert.deepEqual(state.errors, []);
  assert.deepEqual(state.sessions.map(item => item.id), ['S-1', 'S-2'], '更新の新しい順');
  const [first, second] = state.sessions;
  assert.equal(first.title, '集計の画面');
  assert.equal(first.status, 'active');
  assert.equal(first.phase, 'build');
  assert.equal(first.gate, 'product-intent');
  assert.equal(first.gate_status, 'pending');
  assert.equal(first.requirement, 'docs/product/requirements/demo-要件定義.md');
  assert.equal(first.focus_task, 'TV-01');
  assert.equal(first.updated, '2026-11-19T02:00:00Z');
  assert.equal(first.path, 'work/sessions/S-1.md');
  assert.equal(first.current, '集計の画面 の現在地');
  assert.equal(first.tasks.total, 2);
  assert.equal(first.tasks.counts.running, 1);
  assert.equal(first.tasks.counts.done, 1);
  assert.equal(first.tasks.counts.planned, 0);
  assert.equal(first.tasks.maxRisk, 'high');
  assert.deepEqual(first.tasks.touches, ['apps/a/**', 'apps/b/**', 'uc:main.demo.sales']);
  assert.deepEqual(first.tasks.ids, ['TV-01', 'TV-02']);
  assert.equal(first.tasks.checked, true);
  assert.equal(second.focus_task, null, 'unassigned は null');
  assert.equal(second.tasks.total, 1);
  assert.equal(second.tasks.maxRisk, 'medium');
  assert.ok(!('text' in first), '作業記録の本文は返さない');
});

test('人の判断待ち: 関門が pending の作業記録・駆動役の awaiting-human と止まって人へ・依頼の未回答の質問が出る', async (t) => {
  const root = await project(t);
  const { waiting } = await readProjectBoardState(root);
  const gate = waiting.filter(item => item.kind === 'gate');
  assert.deepEqual(gate.map(item => [item.session, item.gate]), [['S-1', 'product-intent']]);
  assert.match(gate[0].summary, /人の判断待ち/);
  const drive = waiting.filter(item => item.kind === 'drive');
  assert.deepEqual(drive.map(item => [item.session, item.status, item.code]), [['S-2', 'awaiting-human', null], ['S-3', 'stopped', 'retry-limit']]);
  assert.match(drive[1].summary, /retry-limit/);
  assert.match(drive[1].summary, /合格しませんでした/);
  assert.ok(!drive.some(item => item.session === 'S-4'), '動いている駆動役は判断待ちに入れない');
  const intake = waiting.filter(item => item.kind === 'intake');
  assert.equal(intake.length, 1, '全部回答済みの依頼は出さない');
  assert.equal(intake[0].session, 'S-1');
  assert.equal(intake[0].intake, '20261119-000000-000-demo');
  assert.equal(intake[0].path, 'docs/product/intake/20261119-000000-000-demo/intake.json');
  assert.deepEqual(intake[0].questions.map(item => item.id), ['Q-02']);
  assert.equal(intake[0].questions[0].resolutionOwner, 'human-decision');
  for (const item of waiting) {
    assert.equal(typeof item.kind, 'string');
    assert.equal(typeof item.summary, 'string');
    assert.ok(item.summary.length > 0);
  }
});

test('製品文書・テスト・配備の記録: 役割ごとの一覧、テスト仕様・計画・結果、配備の許可と結果が新しい順で返る', async (t) => {
  const root = await project(t);
  const state = await readProjectBoardState(root);
  assert.deepEqual(state.documents.map(item => [item.path, item.role]), [
    ['docs/product/functions/demo-機能設計.md', 'functions'],
    ['docs/product/requirements/demo-要件定義.md', 'requirements'],
    ['docs/product/tests/demo-テスト仕様.md', 'tests'],
  ]);
  assert.equal(state.documents[0].title, 'demo の機能設計');
  assert.equal(state.documents[1].title, 'demo の要件定義');
  assert.equal(state.tests.specs.length, 1);
  assert.equal(state.tests.specs[0].feature, 'demo');
  assert.equal(state.tests.specs[0].problems, 0);
  assert.deepEqual(state.tests.specs[0].cases.map(item => [item.id, item.level, item.status]), [['TC-01', 'unit', '作成済み']]);
  assert.deepEqual(state.tests.plans.map(item => item.path), ['work/quality/demo-テスト計画-20261119.json', 'work/quality/demo-テスト計画-20261118.json']);
  assert.equal(state.tests.plans[0].size, '中');
  assert.equal(state.tests.plans[0].selected[0].id, 'TC-01');
  assert.equal(state.tests.plans[1].skipped[0].reason, '小: 触った箇所に関係しない');
  assert.equal(state.tests.plans[1].gaps[0].kind, 'selection');
  assert.equal(state.tests.results.length, 1);
  assert.equal(state.tests.results[0].overall, 'incomplete');
  assert.equal(state.tests.results[0].results[0].id, 'TC-01');
  assert.equal(state.tests.results[0].notRun[0].reason, '開発環境が無い');
  assert.deepEqual(state.deployments.map(item => [item.path, item.kind]), [
    ['work/evidence/deployments/20261119-100000-000-dev.json', 'allowance'],
    ['work/evidence/deployments/20261119-100000-000-dev-outcome.md', 'outcome'],
    ['work/evidence/deployments/20261118-090000-000-dev-check.json', 'check'],
  ]);
  assert.equal(state.deployments[0].target, 'dev');
  assert.equal(state.deployments[0].action, 'deploy');
  assert.equal(state.deployments[0].profile, 'DEV');
  assert.equal(state.deployments[1].title, 'dev への配備の結果');
});

test('壊れたファイルは errors に入り、ほかは返る', async (t) => {
  const root = await project(t);
  await put(root, 'work/sessions/BROKEN.md', 'frontmatter の無い作業記録\n');
  await put(root, 'work/drive/S-9.json', '{ 壊れた JSON');
  await put(root, 'work/quality/demo-テスト計画-20261117.json', '{"selected": ');
  await put(root, 'work/evidence/2026-11-17-demo-テスト結果.json', '[1, 2]');
  await put(root, 'docs/product/intake/20261119-000000-002-bad/intake.json', 'null x');
  await put(root, 'work/evidence/deployments/20261117-000000-000-dev.json', '{');
  await put(root, 'work/tasks/BAD-01.md', task('BAD-01', { sessionId: 'S-2', status: 'unknown-status', risk: 'low', touches: ['apps/c/**'] }));
  const state = await readProjectBoardState(root);
  const paths = state.errors.map(item => item.path);
  for (const path of ['work/sessions/BROKEN.md', 'work/drive/S-9.json', 'work/quality/demo-テスト計画-20261117.json', 'work/evidence/2026-11-17-demo-テスト結果.json',
    'docs/product/intake/20261119-000000-002-bad/intake.json', 'work/evidence/deployments/20261117-000000-000-dev.json', 'work/tasks']) {
    assert.ok(paths.includes(path), `errors に ${path} が入る: ${JSON.stringify(state.errors)}`);
  }
  for (const item of state.errors) assert.ok(typeof item.reason === 'string' && item.reason.length > 0);
  assert.match(state.errors.find(item => item.path === 'work/tasks').reason, /task の検査に失敗/);
  // ほかは返る。task は検査なしで読んだ件数（checked: false）。
  assert.deepEqual(state.sessions.map(item => item.id), ['S-1', 'S-2']);
  assert.equal(state.sessions[0].tasks.checked, false);
  assert.equal(state.sessions[0].tasks.total, 2);
  assert.equal(state.sessions[1].tasks.total, 2);
  assert.equal(state.sessions[1].tasks.counts['unknown-status'], 1);
  assert.deepEqual(state.sessions[1].tasks.touches, ['apps/c/**']);
  assert.equal(state.waiting.filter(item => item.kind === 'drive').length, 2);
  assert.equal(state.waiting.filter(item => item.kind === 'intake').length, 1);
  assert.equal(state.documents.length, 3);
  assert.equal(state.tests.plans.length, 2);
  assert.equal(state.tests.results.length, 1);
  const unreadable = state.deployments.find(item => item.path === 'work/evidence/deployments/20261117-000000-000-dev.json');
  assert.equal(unreadable.unreadable, true, '読めない配備の記録は印を付けて一覧に残す');
});

test('案件が空でも例外にならず空の集約を返す', async (t) => {
  const root = await temporary(t);
  const state = await readProjectBoardState(root);
  assert.deepEqual(state, { sessions: [], waiting: [], documents: [], tests: { specs: [], plans: [], results: [] }, deployments: [], errors: [] });
});

test('集約と文書の読み取りの前後で案件のファイルの一覧と中身が変わらない', async (t) => {
  const root = await project(t);
  await put(root, 'work/sessions/BROKEN.md', 'frontmatter の無い作業記録\n');
  await put(root, 'work/drive/S-9.json', '{ 壊れた JSON');
  const before = await snapshot(root);
  await readProjectBoardState(root);
  await readProductDocument(root, 'docs/product/functions/demo-機能設計.md');
  await readProductDocument(root, 'work/quality/demo-テスト計画-20261119.json');
  await assert.rejects(readProductDocument(root, '../outside.md'));
  assert.deepEqual(await snapshot(root), before);
});

test('readProductDocument: 本文は文字のまま返し、Mermaid の囲みを分ける', async (t) => {
  const root = await project(t);
  const document = await readProductDocument(root, 'docs/product/functions/demo-機能設計.md');
  assert.equal(document.path, 'docs/product/functions/demo-機能設計.md');
  assert.equal(document.text, FUNCTIONS_DOC);
  assert.deepEqual(document.blocks.map(block => block.kind), ['markdown', 'mermaid', 'markdown']);
  assert.equal(document.blocks[1].text, 'flowchart LR\n  A[入力] --> B[集計]');
  assert.match(document.blocks[2].text, /```js\nconst x = 1;\n```/, 'mermaid でない囲みは本文に残る');
  assert.match(document.blocks[2].text, /<script>alert\(1\)<\/script>/, '本文は HTML として解釈せず文字のまま返す');
  const plan = await readProductDocument(root, 'work/quality/demo-テスト計画-20261119.json');
  assert.deepEqual(plan.blocks.map(block => block.kind), ['json']);
  assert.equal(JSON.parse(plan.text).size, '中');
  const result = await readProductDocument(root, 'work/evidence/2026-11-19-demo-テスト結果.json');
  assert.equal(JSON.parse(result.text).overall, 'incomplete');
  const outcome = await readProductDocument(root, 'work/evidence/deployments/20261119-100000-000-dev-outcome.md');
  assert.match(outcome.text, /配備の結果/);
});

test('splitMermaidBlocks: CRLF・チルダの囲み・長い囲み・閉じない囲みを扱う', () => {
  assert.deepEqual(splitMermaidBlocks('前\r\n~~~mermaid\r\ngraph TD\r\n~~~\r\n後'), [
    { kind: 'markdown', text: '前' }, { kind: 'mermaid', text: 'graph TD' }, { kind: 'markdown', text: '後' },
  ]);
  assert.deepEqual(splitMermaidBlocks('````md\n```mermaid\nx\n```\n````'), [{ kind: 'markdown', text: '````md\n```mermaid\nx\n```\n````' }], '外の囲みの中の mermaid は本文');
  assert.deepEqual(splitMermaidBlocks('```mermaid\ngraph LR'), [{ kind: 'mermaid', text: 'graph LR' }]);
  assert.deepEqual(splitMermaidBlocks('```Mermaid\n```'), [{ kind: 'mermaid', text: '' }]);
});

test('readProductDocument: ..・絶対パス・場所の外・\\ を拒む', async (t) => {
  const root = await project(t);
  await put(root, 'docs/product/notes.txt', 'md でない\n');
  const rejected = [
    '../outside.md', 'docs/product/../../outside.md', 'docs/product/functions/../../../work/sessions/S-1.md', join(root, 'docs/product/functions/demo-機能設計.md'),
    '/etc/passwd', 'C:/Windows/win.ini', 'C:\\Windows\\win.ini', '\\\\server\\share\\x.md', 'docs\\product\\functions\\demo-機能設計.md',
    'work/sessions/S-1.md', 'work/tasks/TV-01.md', 'work/drive/S-2.json', 'docs/product/notes.txt', 'docs/product/intake/20261119-000000-000-demo/intake.json',
    'work/evidence/other.json', 'docs/product/functions/missing.md', 'docs/product/functions', '', './docs/product/functions/demo-機能設計.md',
  ];
  for (const path of rejected) await assert.rejects(readProductDocument(root, path), Error, `拒む: ${path}`);
  await assert.rejects(readProductDocument(root, null));
});

test('readProductDocument: フォルダーのリンクで案件の外・許可の外を指す文書を拒み、集約もリンクを辿らない', async (t) => {
  const root = await project(t);
  const outside = await temporary(t, 'harness-board-outside-');
  await put(outside, 'docs/x.md', '# 外のフォルダー\n');
  // フォルダーのリンク（Windows は junction。管理者の権限が要らない）。
  await symlink(join(outside, 'docs'), join(root, 'docs/product/functions/linked'), 'junction');
  assert.ok((await lstat(join(root, 'docs/product/functions/linked'))).isSymbolicLink());
  await assert.rejects(readProductDocument(root, 'docs/product/functions/linked/x.md'), /リンク/);
  // 案件の中でも許可の外（作業記録）を指すフォルダーのリンクは拒む。
  await mkdir(join(root, 'work/sessions/notes.md'));
  await symlink(join(root, 'work/sessions'), join(root, 'docs/product/functions/inner'), 'junction');
  await assert.rejects(readProductDocument(root, 'docs/product/functions/inner/S-1.md'), /リンク/);
  // 集約はリンクを辿らず errors に入れ、外のファイルを一覧に出さない。
  const state = await readProjectBoardState(root);
  assert.ok(state.errors.some(item => item.path === 'docs/product/functions/linked'), JSON.stringify(state.errors));
  assert.ok(state.errors.some(item => item.path === 'docs/product/functions/inner'), JSON.stringify(state.errors));
  assert.ok(!state.documents.some(item => item.path.includes('linked') || item.path.includes('inner')));
  // .md の名前のフォルダーで sessionRecords が止まっても、読める作業記録は出し、errors に理由を残す。
  assert.ok(state.errors.some(item => item.path === 'work/sessions'), JSON.stringify(state.errors));
  assert.deepEqual(state.sessions.map(item => item.id), ['S-1', 'S-2']);
  assert.equal(state.sessions[0].gate_status, 'pending');
  assert.equal(state.sessions[0].tasks.total, 2);
});

test('readProductDocument: ファイルのリンクで外・許可の外を指す文書を拒む（作れない OS・権限では skip）', async (t) => {
  const root = await project(t);
  const outside = await temporary(t, 'harness-board-outside-');
  await put(outside, 'secret.md', '# 外のファイル\n');
  try { await symlink(join(outside, 'secret.md'), join(root, 'docs/product/functions/secret.md'), 'file'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip(`ファイルのリンクを作れない: ${error.code}`); return; }
    throw error;
  }
  await assert.rejects(readProductDocument(root, 'docs/product/functions/secret.md'), /リンク/);
  // 案件の中の許可の外（作業記録）を指すリンクも拒む。
  await symlink(join(root, 'work/sessions/S-1.md'), join(root, 'docs/product/functions/session.md'), 'file');
  await assert.rejects(readProductDocument(root, 'docs/product/functions/session.md'), /リンク/);
});

test('形 3 の要求ごとのテスト仕様: 要求と属するまとまりを添え、別のまとまりの仕様書と分けて見せる。旧い名前の仕様書はまとまりを添えない', async (t) => {
  const root = await temporary(t);
  const set = 'docs/product/requirements';
  const { cp } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  await cp(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/requirements-v3'), join(root, set), { recursive: true });
  const requirementDoc = (id, unit, ac) => ['---', 'doc_format: 3', 'part: 要求', `id: ${id}`, `まとまり: ${unit}`, '種類: 機能', '状態: 提案', '---', '', `# ${id} の要求`, '', '## 受入条件', '', ac, ''].join('\n');
  // 表の行の REQ-10・REQ-14 を、要求の文書へ移す（同じ ID を 2 か所で定義しない）。
  for (const [path, id] of [['10-発送の登録.md', 'REQ-10'], ['10-注文の受付.md', 'REQ-14']]) {
    const text = await readFile(join(root, set, path), 'utf8');
    await put(root, `${set}/${path}`, text.split('\n').filter(line => !line.includes(`| ${id} |`)).join('\n'));
  }
  await put(root, `${set}/要求/REQ-10-発送.md`, requirementDoc('REQ-10', '発送の登録', '- AC-91: 印が付く。（要求: REQ-10）'));
  await put(root, `${set}/要求/REQ-14-取引先.md`, requirementDoc('REQ-14', '注文の受付', '- AC-92: 取引先が出る。（要求: REQ-14）'));
  const spec = id => TEST_SPEC.replace('requirement: docs/product/requirements/demo-要件定義.md', `doc_format: 2\nid: ${id}\ntitle: ${id}`);
  await put(root, 'docs/product/tests/REQ-10-発送-テスト仕様.md', spec('REQ-10'));
  await put(root, 'docs/product/tests/REQ-14-取引先-テスト仕様.md', spec('REQ-14'));
  await put(root, 'docs/product/tests/REQ-99-無い-テスト仕様.md', spec('REQ-99'));
  await put(root, 'docs/product/tests/demo-テスト仕様.md', TEST_SPEC);
  const state = await readProjectBoardState(root);
  assert.deepEqual(Object.fromEntries(state.tests.specs.map(item => [item.path, [item.requirement ?? null, item.unit ?? null]])), {
    'docs/product/tests/REQ-10-発送-テスト仕様.md': ['REQ-10', '発送の登録'],
    'docs/product/tests/REQ-14-取引先-テスト仕様.md': ['REQ-14', '注文の受付'],
    'docs/product/tests/REQ-99-無い-テスト仕様.md': ['REQ-99', null],
    'docs/product/tests/demo-テスト仕様.md': [null, null],
  });
  assert.ok(state.tests.specs.every(item => !('text' in item)), '本文は渡さない');
});

// ---- 番・持ち主・現在地・重なり・結び付けの履歴（進行中の作業記録のカード） ----
const gitAvailable = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const gitEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(key))), ...extra });
function git(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnv() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function withConversation(t, id) {
  const keys = ['HARNESS_CONVERSATION_ID', 'HARNESS_CONVERSATION_PROVIDER', 'CLAUDE_CODE_SESSION_ID', 'HARNESS_SESSION_ID'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  return value => { if (value) process.env.HARNESS_CONVERSATION_ID = value; else delete process.env.HARNESS_CONVERSATION_ID; };
}

// 進行中の作業記録 2 件（会話 A の S1・会話 B の後に Copilot の会話 C へ移った S2）と、S1 の記録の後のコミット 1 件・未コミット 1 件。
async function ownershipProject(t) {
  const asConversation = withConversation(t);
  const root = await temporary(t);
  await put(root, 'harness/router.json', { routes: [{ id: 'build' }, { id: 'define' }, { id: 'mock-ui' }, { id: 'improve-harness' }] });
  await put(root, 'product.config.json', { schemaVersion: 1, name: 'demo', displayName: 'demo', initializedAt: '2026-01-01T00:00:00Z' });
  await put(root, '.gitignore', '.harness/runtime/\n');
  await put(root, 'src/app.js', 'export const a = 1;\n');
  git(root, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'harness-test'], ['user.email', 'harness-test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(root, 'config', key, value);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  asConversation('conv-a');
  const s1 = await startSession(root, { title: 'order update', intent: 'improve-harness', objective: '注文' });
  asConversation('conv-b');
  const s2 = await startSession(root, { title: 'stock screen', intent: 'improve-harness', objective: '在庫' });
  asConversation(null);
  await put(root, `work/tasks/TV-11.md`, task('TV-11', { sessionId: s1.id, status: 'planned', risk: 'low', touches: ['src/order/**'] }));
  await put(root, `work/tasks/TV-12.md`, task('TV-12', { sessionId: s2.id, status: 'planned', risk: 'low', touches: ['src/order/stock.js'] }));
  const recordHead = git(root, 'rev-parse', 'HEAD');
  await put(root, 'src/order.js', 'v1\n');
  git(root, 'add', '--', 'src/order.js');
  git(root, 'commit', '-q', '-m', '注文の検証を足す');
  const sha = git(root, 'rev-parse', 'HEAD');
  await put(root, 'src/draft.js', 'draft\n');
  const later = new Date(Date.now() + 2000);
  await recordResponseEnd(root, { provider: 'claude', id: 'conv-a', commits: [{ sha, subject: '注文の検証を足す' }], dirtyFiles: ['src/draft.js'], now: later });
  // 会話 C（Copilot）が S2 を引き継ぐ（結び付けの履歴に 1 行）。
  await bindConversation(root, { provider: 'copilot', id: 'conv-c', workSession: s2.id, via: 'claim', now: later });
  return { root, s1, s2, recordHead, sha };
}

test('進行中の作業記録のカードに、番・持ち主の会話・記録の時と今の枝と HEAD・記録の後のこの作業のコミットと未コミット・重なり・結び付けの履歴の最後の 1 行が入る', { skip: gitAvailable ? false : 'git がありません' }, async t => {
  t.mock.method(console, 'log', () => {});
  const { root, s1, s2, recordHead, sha } = await ownershipProject(t);
  const state = await readProjectBoardState(root);
  assert.deepEqual(state.errors, []);
  const one = state.sessions.find(card => card.id === s1.id).ownership;
  assert.equal(one.turn.kind, 'handoff-risk');
  assert.equal(one.turn.label, '引継ぎ漏れの恐れ');
  assert.equal(one.owner.provider, 'claude');
  assert.equal(one.owner.stateLabel, '応答を終えた');
  assert.match(one.owner.lastSeenLabel, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/, 'seenLabel の形');
  assert.equal(one.position.recordBranch, 'main');
  assert.equal(one.position.recordHead, recordHead.slice(0, 7));
  assert.equal(one.position.currentHead, sha.slice(0, 7));
  assert.equal(one.position.inBranch, true);
  assert.equal(one.position.commits, 1);
  assert.equal(one.position.commitList[0].sha, sha.slice(0, 7));
  assert.equal(one.position.dirty, 1);
  assert.deepEqual(one.overlaps.length, 1);
  assert.ok(one.overlaps[0].startsWith('重なり: stock screen（' + s2.id + '）と '), one.overlaps[0]);
  assert.equal(one.lastBinding, null, '持ち主が移っていない作業記録は履歴なし');
  const two = state.sessions.find(card => card.id === s2.id).ownership;
  assert.equal(two.owner.provider, 'copilot');
  assert.equal(two.owner.stateLabel, '応答中');
  assert.match(two.lastBinding, /claude の会話から copilot の会話へ移った（claim）/);
  assert.equal(JSON.stringify(state).includes('conv-a'), false, '会話の ID はカードに出さない');
});

test('board のプロセスの環境に進行中でない HARNESS_SESSION_ID があっても、カードの番・持ち主・現在地の欄は消えない', { skip: gitAvailable ? false : 'git がありません' }, async t => {
  t.mock.method(console, 'log', () => {});
  const { root, s1, s2 } = await ownershipProject(t);
  // 環境は ownershipProject の中の withConversation が試験の後で戻す。
  process.env.HARNESS_SESSION_ID = 'S-20991231-000000-000-no-such-record';
  await assert.rejects(workState(root, { all: true }), '既定の workState は環境の注目を読む（今の振る舞いのまま）');
  const state = await readProjectBoardState(root);
  assert.deepEqual(state.errors, []);
  for (const id of [s1.id, s2.id]) {
    const own = state.sessions.find(card => card.id === id).ownership;
    assert.ok(own && own.turn && own.owner && own.position, id + ' の欄が出る');
  }
  assert.equal(state.sessions.find(card => card.id === s1.id).ownership.position.commits, 1);
});

test('board の読み直しは done の task の完了の検証を省き、省いてもカードの番・持ち主・位置・重なり・結び付けは変わらない', { skip: gitAvailable ? false : 'git がありません' }, async t => {
  t.mock.method(console, 'log', () => {});
  const { root, s1, s2 } = await ownershipProject(t);
  await put(root, 'work/tasks/TV-13.md', task('TV-13', { sessionId: s1.id, status: 'done', risk: 'low', touches: [] }));
  const checked = await workState(root, { all: true, ignoreEnvSession: true });
  const skipped = await workState(root, { all: true, ignoreEnvSession: true, skipTaskVerification: true });
  const doneOf = state => state.sessions.find(session => session.id === s1.id).tasks.find(entry => entry.id === 'TV-13');
  assert.notEqual(doneOf(checked).verification, 'not checked', '既定では検証する');
  assert.equal(doneOf(skipped).verification, 'not checked', '省いた時は検証の結果を作らない');
  const cardFields = session => ({ turn: session.turn, owner: session.owner, position: session.position, overlaps: session.overlaps, lastBinding: session.lastBinding });
  for (const id of [s1.id, s2.id]) {
    const a = checked.sessions.find(session => session.id === id), b = skipped.sessions.find(session => session.id === id);
    assert.deepEqual(cardFields(b), cardFields(a), id + ' のカードの値は同じ');
  }
  const state = await readProjectBoardState(root);
  assert.deepEqual(state.errors, []);
  const one = state.sessions.find(card => card.id === s1.id).ownership;
  assert.equal(one.turn.kind, 'handoff-risk');
  assert.equal(one.position.commits, 1);
  assert.equal(one.overlaps.length, 1);
});
