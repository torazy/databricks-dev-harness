// 通しの試験: create-project で新しく作った案件で、道具（tools/harness.mjs）の流れだけで
// 依頼 A（要件の承認 → ID ごとの設計の文書 → 要求ごとのテスト仕様 → 追跡表・設計一覧 → 審判）を通し、
// A の完了の後に依頼 B が要求の文書の「機能」の欄で同じ機能に新しい要求を結び（21 の行は足さない）、
// 機能の文書を直し、B のテスト仕様と審判を通しても、A の承認が要確認にならず requirements check が通ることを確かめる。
// 人の答え・承認は試験の助け（合成の会話の記録・board の受領）で人の経路にする。実 provider と Databricks は使わない。
// 試験の材料として手で書くのは、雛形を埋める所（AI が埋める役）、21 の行・要求の文書の「機能」の欄（AI が要件を書く役）、
// 機能の文書の本文・実装の印のファイル（実装役）、作業記録の完了（session close の独立検証の代わり）だけ。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { createRelease } from '../tools/lib/distribution.mjs';
import { createProject } from '../tools/lib/project-creation.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { approvalScopeStatus } from '../tools/lib/requirements-approval.mjs';
import { parseFrontmatter } from '../tools/lib/shared.mjs';
import { freshTemplateFixture } from './helpers/initialization.mjs';
import { expandBriefIntake, fillRequirementTemplate, humanAnswerOptions, humanApprovalOptions } from './helpers/intake-human.mjs';
import { boardRouteArgs } from './helpers/approval-route.mjs';
import { repository } from './helpers/workloads.mjs';

const SET = 'docs/product/requirements';
const FUNCTIONS = `${SET}/21-機能と画面.md`;
const VIEWS = `${SET}/表示`;
// setup は全回帰と並行の負荷の下で 60 秒を超えうる（tests/project-creation.test.mjs と同じ上限）。
const CLI_TIMEOUT_MS = 300_000;

// 人の会話から CLI を打つ時の環境（駆動役・ループ・会話の識別子の環境変数を外す）。
function humanEnv() {
  const env = { ...process.env, HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '' };
  for (const key of AUTONOMOUS_ENV_KEYS) delete env[key];
  return env;
}

// 開発元の写しから版を作り、create-project で新しい案件を作って setup する。
async function freshProject(t) {
  const base = await realpath(tmpdir());
  const parent = await mkdtemp(join(base, 'harness-design-flow-'));
  t.after(async () => { assert.ok(parent.startsWith(base + sep)); await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  const source = join(parent, 'source'), target = join(parent, 'product');
  await freshTemplateFixture(repository, source);
  await cp(join(repository, 'scripts'), join(source, 'scripts'), { recursive: true });
  await cp(join(repository, 'docs/site'), join(source, 'docs/site'), { recursive: true });
  t.mock.method(console, 'log', () => {});
  const release = await createRelease(source, {});
  await writeFile(join(source, 'harness/base-release.json'), `${JSON.stringify(release.manifest, null, 2)}\n`);
  await createProject({ source, target, name: 'design-flow' });
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(target, 'tools/harness.mjs'), ...args], { cwd: target, encoding: 'utf8', shell: false, timeout: CLI_TIMEOUT_MS, env: humanEnv() });
    result.describe = `${args.join(' ')}\nstatus=${result.status} error=${result.error?.code ?? 'none'}\n${result.stderr ?? ''}${result.stdout ?? ''}`;
    return result;
  };
  const ok = (...args) => { const result = cli(...args); assert.equal(result.status, 0, result.describe); return result; };
  ok('setup', '--project-name', 'design-flow', '--skip-agent-skills');
  return { root: target, cli, ok };
}

const json = result => JSON.parse(result.stdout);
const read = (root, path) => readFile(join(root, path), 'utf8');
async function edit(root, path, change) {
  const before = (await read(root, path)).replace(/\r\n/g, '\n');
  const after = change(before);
  assert.notEqual(after, before, `材料の前提: ${path} を書き換える`);
  await writeFile(join(root, path), after);
}

// intake create（形 3。骨子の段）→ 骨子を記録 → 骨子の合意 → intake expand → 人の答え（会話）→ 雛形を埋める。
// 依頼の記録と、最初の要求の文書（要求/REQ-NN-<題>.md）を返す。CLI の intake create（段 2・3）は依頼の記録と作業記録だけを作り、
// 要件の正本の組は骨子の合意の後の展開が作る。
async function requestOf(root, ok, title, summary) {
  const created = json(ok('intake', 'create', '--title', title, '--summary', summary, '--workload', 'api', '--tier', '2'));
  assert.equal(created.stage, 'brief', 'CLI の intake create --tier 2 は骨子の段で作る');
  assert.equal(JSON.parse(await read(root, created.intake)).documentLayout, 'per-id', '形 3 の新しい依頼の印');
  const manifest = await expandBriefIntake(root, JSON.parse(await read(root, created.intake)));
  assert.equal(manifest.documentLayout, 'per-id', '形 3 の新しい依頼の印');
  for (const question of manifest.questions) {
    const options = await humanAnswerOptions(root, { id: manifest.id, question: question.id, answer: `合成の回答（${question.id}）` });
    ok('intake', 'answer', '--id', manifest.id, '--question', question.id, '--answer', options.answer, '--via', 'chat', '--quote', options.quote);
  }
  await fillRequirementTemplate(root);
  const unit = manifest.artifacts.requirementPath;
  const requirement = manifest.createdDocuments.find(path => path.startsWith(`${SET}/要求/REQ-`));
  assert.ok(requirement, `最初の要求の文書: ${manifest.createdDocuments.join(', ')}`);
  return { manifest, session: manifest.sessionId, unit, requirement, reqId: /REQ-\d+/.exec(requirement)[0] };
}

const errorCodes = result => [...new Set(json(result).errors.map(entry => entry.code))].sort();

async function approveRequest(root, ok, request) {
  const options = await humanApprovalOptions(root, { id: request.manifest.id });
  ok('intake', 'approve', '--id', request.manifest.id, '--via', 'chat', '--quote', options.quote);
  const receipt = JSON.parse(await read(root, `work/approvals/${request.session}/product-intent.json`));
  assert.equal(receipt.decision, 'approved');
  assert.deepEqual(Object.keys(receipt.artifactHashes).filter(path => !path.startsWith(`${SET}/`)), [], '作るものの決定は設計の文書を固定しない');
  return receipt;
}

// 審判: init → 受入条件ごとに試験のファイル（実装の印のファイルがあれば 0）を登録 → 全件 fail の確認 → board の承認 → 実装 → run が通る。
async function passVerdict(root, ok, cli, session, name) {
  ok('verdict', 'init', '--session', session);
  const contract = JSON.parse(await read(root, `work/verdict/${session}.json`));
  const marker = `src/${name}.txt`, check = `tests/${name}.check.mjs`;
  await mkdir(join(root, 'tests'), { recursive: true });
  await writeFile(join(root, check), `import { existsSync } from 'node:fs';\nprocess.exit(existsSync(${JSON.stringify(marker)}) ? 0 : 1);\n`);
  for (const { ac } of contract.items) ok('verdict', 'check', 'add', '--session', session, '--ac', ac, '--kind', 'test', '--file', check, '--', process.execPath, check);
  ok('verdict', 'run', '--session', session, '--expect-fail');
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  await writeFile(join(root, 'work/evidence/human.md'), '人が検査の十分さを確かめた記録（試験）。\n');
  ok('approval', 'create', '--session', session, '--gate', 'verdict-contract', '--actor', 'owner', '--evidence', 'work/evidence/human.md',
    ...await boardRouteArgs(root, { session, gate: 'verdict-contract' }));
  const before = cli('verdict', 'run', '--session', session);
  assert.equal(before.status, 1, `実装の前は通らない: ${before.describe}`);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, marker), '実装の印\n');
  ok('verdict', 'run', '--session', session);
  return contract;
}

test('通し: 依頼 A を要件の承認から ID ごとの設計の文書・要求ごとのテスト仕様・追跡表・審判まで通し、完了の後の依頼 B が同じ機能を要求の文書の「機能」で結んでも A の承認が要確認にならない', { timeout: 900_000 }, async t => {
  const { root, cli, ok } = await freshProject(t);

  // ---- 依頼 A ----
  const a = await requestOf(root, ok, '在庫', '在庫を引き当てる。実資源へのアクセスはしない。');
  // 21 に機能と画面の行を足す（番号は requirements id で採る）。要求の文書の「機能」はまだ書かない。
  // 画面があるのに画面の移り変わりの行が 0 の組は承認できないので、入口の 1 行も書く。
  const fn = json(ok('requirements', 'id', '--kind', 'FN')).ids?.[0] ?? null;
  const ui = json(ok('requirements', 'id', '--kind', 'UI')).ids?.[0] ?? null;
  assert.match(`${fn} ${ui}`, /^FN-\d+ UI-\d+$/);
  await edit(root, FUNCTIONS, text => `${text.replace(/\n*$/, '\n')}`
    .replace(/(## 機能\n\n\| 機能 \| ID \| 出どころ \| 状態 \|\n\|---\|---\|---\|---\|\n)/, `$1| 在庫の引き当て | ${fn} | 依頼 | 合意 |\n`)
    .replace(/(## 画面\n\n\| 画面 \| ID \| 機能 \| 誰が使う \| 状態 \|\n\|---\|---\|---\|---\|---\|\n)/, `$1| 在庫の一覧 | ${ui} | ${fn} | 依頼した人 | 合意 |\n`)
    .replace(/(## 画面の移り変わり\n[^]*?\| 操作 \| 元の画面 \| 行き先の画面 \| 条件 \| 未決 \|\n\|---\|---\|---\|---\|---\|\n)/, `$1| アプリを開く | （はじめ） | ${ui} | — | — |\n`));
  assert.match(await read(root, FUNCTIONS), new RegExp(`\\| アプリを開く \\| （はじめ） \\| ${ui} \\|`), '材料の前提: 入口の 1 行が入った');
  ok('requirements', 'views', '--tier', '2', '--write');
  // 新しい形の要求の点検: 要求の文書の「機能」が空なら、要求の無い機能で失敗する（段 2 の機能の無い要求の点検は、
  // 重い要求だけを見るので、この要求では出ない）。
  const unbound = cli('requirements', 'check', '--tier', '2');
  assert.equal(unbound.status, 1, unbound.describe);
  assert.deepEqual(errorCodes(unbound), ['function-without-requirement'], unbound.describe);
  await edit(root, a.requirement, text => text.replace(/^機能: .*$/m, `機能: ${fn}`));
  ok('requirements', 'views', '--tier', '2', '--write');
  ok('requirements', 'check', '--tier', '2');
  // 要件の承認の前は設計の文書もテスト仕様も作れない。
  const earlyDesign = cli('design', 'new', '--id', fn, '--title', '在庫の引き当て', '--session', a.session);
  assert.equal(earlyDesign.status, 1, `承認の前の design new は断る: ${earlyDesign.describe}`);
  assert.ok(!existsSync(join(root, 'docs/product/functions', `${fn}-在庫の引き当て.md`)), '断る時は文書を作らない');
  const earlySpec = cli('testspec', 'draft', '--id', a.reqId);
  assert.equal(earlySpec.status, 2, `承認の前の testspec draft は断る: ${earlySpec.describe}`);
  const receiptA = await approveRequest(root, ok, a);
  // 機能・画面の ID ごとの文書を作り、作業記録の組（designs:）に足す。
  ok('design', 'new', '--id', fn, '--title', '在庫の引き当て', '--session', a.session);
  ok('design', 'new', '--id', ui, '--title', '在庫の一覧', '--session', a.session);
  const fnPath = `docs/product/functions/${fn}-在庫の引き当て.md`, uiPath = `docs/product/ui/${ui}-在庫の一覧.md`;
  for (const path of [fnPath, uiPath]) assert.ok(existsSync(join(root, path)), path);
  assert.deepEqual(JSON.parse(parseFrontmatter(await read(root, `work/sessions/${a.session}.md`)).designs), [fnPath, uiPath]);
  // task は組の中の機能の文書を指す（組が 2 件なので --architecture で選ぶ。画面の文書は断る）。
  const acA = /^- (AC-\d+): /m.exec(await read(root, a.requirement))[1];
  const screenTask = cli('task', 'create', '--id', 'STOCK-00', '--title', '画面', '--session', a.session, '--done-when', `${acA} を満たす`, '--architecture', uiPath);
  assert.notEqual(screenTask.status, 0, screenTask.describe);
  assert.match(screenTask.stderr, /機能の文書/, '画面の文書を指す task は断る');
  ok('task', 'create', '--id', 'STOCK-01', '--title', '在庫の引き当て', '--session', a.session, '--done-when', `${acA} を満たす`, '--architecture', fnPath);
  // 要求ごとのテスト仕様。
  ok('testspec', 'draft', '--id', a.reqId);
  const specA = `docs/product/tests/${a.reqId}-${/^# (.+)$/m.exec(await read(root, a.requirement))[1].trim()}-テスト仕様.md`;
  assert.ok(existsSync(join(root, specA)), specA);
  // 追跡表・設計一覧は ID の文書とテスト仕様を指す。作り直すまで check は通らない。
  assert.equal(cli('requirements', 'check', '--tier', '2').status, 1, 'テスト仕様を作った後は表示の作り直しを求める');
  ok('requirements', 'views', '--tier', '2', '--write');
  ok('requirements', 'check', '--tier', '2');
  const trace = await read(root, `${VIEWS}/追跡表.md`);
  for (const path of [fnPath, uiPath, specA]) assert.ok(trace.includes(path.split('/').at(-1)), `追跡表が ${path} を指す:\n${trace}`);
  const index = await read(root, `${VIEWS}/設計一覧.md`);
  for (const path of [fnPath, uiPath, specA]) assert.ok(index.includes(path.split('/').at(-1)), `設計一覧が ${path} を指す:\n${index}`);
  assert.ok(existsSync(join(root, `${VIEWS}/設計一覧.html`)));
  // A の審判が通る。
  const contractA = await passVerdict(root, ok, cli, a.session, 'stock');
  assert.ok(contractA.testSpecs.includes(specA), JSON.stringify(contractA.testSpecs));
  // A を完了する（session close の独立検証の代わりに、試験の材料として作業記録の状態を書く）。
  await edit(root, `work/sessions/${a.session}.md`, text => text.replace(/^status: \S+$/m, 'status: completed'));

  // ---- 依頼 B（A と同じ機能に新しい要求を結ぶ。21 の行は足さない） ----
  const functionsBefore = await read(root, FUNCTIONS);
  const b = await requestOf(root, ok, '在庫の通知', '在庫が減ったら知らせる。実資源へのアクセスはしない。');
  assert.notEqual(b.reqId, a.reqId);
  await edit(root, b.requirement, text => text.replace(/^機能: .*$/m, `機能: ${fn}`));
  ok('requirements', 'views', '--tier', '2', '--write');
  ok('requirements', 'check', '--tier', '2');
  assert.equal(await read(root, FUNCTIONS), functionsBefore, 'B は 21 の行を足さない');
  await approveRequest(root, ok, b);
  // 既にある機能の文書を B の組へ足し（作らない）、直す。
  const reused = json(ok('design', 'new', '--id', fn, '--title', '在庫の引き当て', '--session', b.session));
  assert.equal(reused.created, false, JSON.stringify(reused));
  assert.deepEqual(JSON.parse(parseFrontmatter(await read(root, `work/sessions/${b.session}.md`)).designs), [fnPath]);
  await edit(root, fnPath, text => `${text.replace(/\n*$/, '\n')}\n## 在庫が減った時の通知\n\n引き当ての後に残りが閾値を下回れば知らせる。\n`);
  const acB = /^- (AC-\d+): /m.exec(await read(root, b.requirement))[1];
  assert.notEqual(acB, acA);
  ok('task', 'create', '--id', 'NOTICE-01', '--title', '在庫の通知', '--session', b.session, '--done-when', `${acB} を満たす`, '--architecture', fnPath);
  ok('testspec', 'draft', '--id', b.reqId);
  ok('requirements', 'views', '--tier', '2', '--write');
  const contractB = await passVerdict(root, ok, cli, b.session, 'notice');
  assert.ok(!contractB.testSpecs.includes(specA), `B の審判は A のテスト仕様を読まない: ${JSON.stringify(contractB.testSpecs)}`);

  // ---- A の承認は要確認にならず、点検が通る ----
  assert.equal((await approvalScopeStatus(root, a.session)).state, 'current', 'A の作るものの決定は要確認にならない');
  assert.deepEqual(JSON.parse(await read(root, `work/approvals/${a.session}/product-intent.json`)), receiptA, 'A の受領証は変わらない');
  const finalCheck = ok('requirements', 'check', '--tier', '2');
  assert.deepEqual(json(finalCheck).errors, []);
  // A の審判は B の後も古くならず（凍結したテスト仕様・検査のファイルは変わらない）、回し直しても通る。
  const statusA = json(ok('verdict', 'status', '--session', a.session));
  assert.equal(statusA.stale, false, JSON.stringify(statusA));
  ok('verdict', 'run', '--session', a.session);
  for (const { result } of JSON.parse(await read(root, `work/verdict/${a.session}.json`)).items) assert.equal(result?.status, 'pass');
  const traceAfter = await read(root, `${VIEWS}/追跡表.md`);
  assert.ok(traceAfter.includes(b.reqId) && traceAfter.includes(fnPath.split('/').at(-1)), traceAfter);
});
