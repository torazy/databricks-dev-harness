import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIntake, answerIntake, intakeWork } from '../tools/lib/intake.mjs';
import { answerAsHuman, approveAsHuman } from './helpers/intake-human.mjs';
import { acceptanceIds } from '../tools/lib/acceptance.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';
import { documentedWorkloads } from '../tools/lib/product-documents.mjs';
import { currentCheckpoint, sectionBody, replaceSection, localizeNewSession } from '../tools/lib/session-state.mjs';
import { startSession, checkpointSession } from '../tools/lib/memory.mjs';
import { digest, basisHash, reviewHash, OPERATIONS } from '../tools/lib/delivery-assurance.mjs';
import { isHarnessSource } from '../tools/lib/project-presence.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const repository = fileURLToPath(new URL('..', import.meta.url));

test('current release entry points and copyable update request do not direct users to an older release', async () => {
  const { harnessVersion: version } = JSON.parse(await readFile(join(repository, 'harness.config.json'), 'utf8'));
  // README.md は案件の持ち物（setup 前の案件も含む）。開発元のときだけ確かめる。
  if (await isHarnessSource(repository)) {
    const readme = await readFile(join(repository, 'README.md'), 'utf8');
    assert.ok(readme.includes(`[${version}リリース案内](docs/harness/releases/${version}.md)`));
  }
  const update = await readFile(join(repository, 'docs/harness/operations/SAFE_LOCAL_UPDATE.md'), 'utf8');
  assert.ok(update.includes(`## 現行${version}を別PCへ取得して更新する`));
  // 0.9.0から、旧版の案件の更新は取得したハーネスのフォルダーの会話で、案件のpathを指定して頼む（案件の古いhookが更新を止めるため）。
  const request = [...update.matchAll(/```text\s*\n([\s\S]*?)```/g)].map(m => m[1]).find(text => text.includes('SAFE_LOCAL_UPDATE.md'));
  assert.ok(request?.includes(`このフォルダーの${version}で`), request);
  assert.doesNotMatch(update, /本PCの固定配布物/);
  // These are static-document checks, not a claim about remote publication or CI.
});

test('validation entry separates current published scope from historical evidence and unpublished source edits', async () => {
  const { harnessVersion: version } = JSON.parse(await readFile(join(repository, 'harness.config.json'), 'utf8'));
  const status = await readFile(join(repository, 'docs/harness/operations/VALIDATION_STATUS.md'), 'utf8');
  const current = status.split('## 過去の検証記録')[0];
  assert.ok(current.startsWith(`# 検証状況 — 現行配布版 ${version}`));
  assert.ok(current.includes(`../releases/${version}.md`));
  assert.match(current, /未公開/);
  assert.match(current, /CI.*未検証/);
  // Copilotは0.9.0の検証で一部を確認したが、対話モード・VS Code・実案件などは未検証のまま。全面の受入を書かない。
  assert.match(current, /Copilot[^\n]*(?:対話モード|VS Code)[^\n]*未検証/);
  assert.doesNotMatch(current, /Copilot[^\n]*(?:受入済み|全面的に検証|すべて検証済み|全経路で確認)/);
  assert.doesNotMatch(current, /\]\([^)]*work\//);
  assert.match(status, /## 過去の検証記録[\s\S]*2026-09-15: 0\.6\.1/);
});

test('PowerShell setup completion does not require a particular editor', async () => {
  const script = await readFile(join(repository, 'scripts/setup.ps1'), 'utf8');
  const completion = script.trim().split(/\r?\n/).at(-1);
  assert.match(completion, /CLI.*IDE/);
  assert.match(completion, /Claude Code.*GitHub Copilot/);
  assert.doesNotMatch(completion, /Open VS Code/);
});

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-human-docs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  return root;
}

test('intake distinguishes business decisions from agent investigation without waiving unresolved risks',async t=>{
  const root=await fixture(t);
  const m=await createIntake(root,{name:'商品',title:'商品登録',summary:'商品の登録と訂正をするアプリ',workload:['rich-app','lakebase']});
  const work=intakeWork(m);
  assert.equal(work.humanDecisionTopics.find(q=>q.id==='Q-21').resolutionOwner,'human-decision');
  assert.doesNotMatch(work.humanDecisionTopics.find(q=>q.id==='Q-21').question,/Analytics|synced|CRUD/);
  assert.ok(work.agentInvestigations.some(q=>q.id==='Q-22'));
  assert.ok(work.agentInvestigations.some(q=>q.id==='Q-70'));
  assert.ok(work.humanDecisionTopics.some(q=>q.id==='Q-03'));
  assert.ok(work.humanDecisionTopics.some(q=>q.id==='Q-05'));
  assert.equal(work.executionAuthorized,false);
  await assert.rejects(approveAsHuman(root,{id:m.id,actor:'owner',evidence:'fixture decision'}),/大事な問いが \d+ 件、答えの無いまま開いています/);
  // Resolve technical investigations, but never infer permission/budget decisions from them.
  // AI が調べる問いは AI の案（経路 agent）で答える。
  for (const q of work.agentInvestigations) await answerIntake(root,{id:m.id,question:q.id,answer:'合成試験: ローカル資料で方式を調査。人の権限・予算の承認を含まない。',via:'agent'});
  await assert.rejects(approveAsHuman(root,{id:m.id,actor:'owner',evidence:'fixture decision'}),/Q-03.*Q-05/);
  const old={questions:[{id:'Q-40',material:true,status:'open',question:'mixed technical and authority'}]};
  assert.equal(intakeWork(old).humanDecisionTopics.length,0);
  assert.equal(intakeWork(old).agentInvestigations.length,1);
  const requirement=await readFile(join(root,m.artifacts.requirementPath),'utf8');
  assert.match(requirement,/\[AIが調査\]/);
  assert.match(requirement,/\[業務の判断\]/);
  // 人が読む要件書に、資料のhashや作業手順の注意書きを出さない。
  assert.doesNotMatch(requirement,/SHA-256|この文書の読み方|実行指示ではない|そのまま利用者には質問しない/);
});

test('new Japanese UI intake exposes business, data and interaction definitions without inventing decisions', async t => {
  const root = await fixture(t);
  const m = await createIntake(root, { name: '売上', title: '売上管理', summary: '商品を登録し売上を集計する', workload: ['rich-app', 'lakebase'] });
  const req = await readFile(join(root, m.artifacts.requirementPath), 'utf8');
  const design = await readFile(join(root, m.artifacts.architecturePath), 'utf8');
  const plan = await readFile(join(root, m.artifacts.planPath), 'utf8');
  assert.match(req, /## 目的と利用者/);
  assert.match(req, /## 業務利用/);
  assert.match(req, /未確定/);
  assert.deepEqual(acceptanceIds(req), ['AC-01','AC-02']);
  // 定義の表は、案内の表ではなくそれぞれの文書にある。
  const read = key => readFile(join(root, m.artifacts[key]), 'utf8');
  const [functions, data, ui, runbooks] = await Promise.all(['functionsPath', 'dataPath', 'uiPath', 'runbooksPath'].map(read));
  assert.match(design, /## 用語集\n/); assert.match(design, /## 機能の一覧\n[\s\S]*\| 売上管理 \| rich-app、lakebase \|/);
  assert.match(functions, /\| 機能ID \| 名前・目的 \|/); assert.match(functions, /## 試験の観点/);
  assert.match(data, /## データ一覧\n[\s\S]*\| データID \|/); assert.match(data, /## データ項目と制約\n[\s\S]*\| 項目ID \|/);
  assert.match(ui, /\| 画面ID \| 画面名・目的 \|/); assert.match(ui, /\| 遷移元→遷移先 \|/);
  assert.match(runbooks, /監視・障害/);
  assert.match(design, /未確定/);
  // 全体設計に、最初の機能の画面の説明を書き込まない（機能ごとの内容は機能の文書へ）。
  assert.doesNotMatch(design, /画面があります/);
  assert.match(plan, /delivery check/);
  assert.match(plan, /Databricks Apps/);
  assert.match(plan, /実部品からの描画/);
  assert.match(plan, /同じapp/);
  assert.equal(m.status, 'needs-answers');
  assert.equal(m.approval, undefined);
  await assert.rejects(approveAsHuman(root, { id:m.id, actor:'human', evidence:'synthetic' }), /大事な問いが \d+ 件、答えの無いまま開いています/);
  await assert.rejects(createIntake(root, { name:'売上', title:'別物', summary:'上書き', workload:['api'] }), /上書き/);
  assert.equal(await readFile(join(root,m.artifacts.requirementPath),'utf8'), req);
});

test('テスト仕様書の雛形は既存の約束に従い、対象と層・テスト一覧の 2 節と 9 列の表を持つ', async t => {
  const root = await fixture(t);
  const m = await createIntake(root, { name: '売上', title: '売上管理', summary: '商品を登録し売上を集計する', workload: ['rich-app', 'lakebase'] });
  const tests = await readFile(join(root, m.artifacts.testsPath), 'utf8');
  // frontmatter・H1・状態の行・関連する文書は、機能ごとの他の文書と同じ形。
  assert.match(tests, new RegExp(`^---\\nid: ${m.id}-tests\\nstatus: proposed\\nrequirement: ${m.artifacts.requirementPath}\\nupdated: `));
  assert.match(tests, /^# 売上管理 — テスト仕様書$/m);
  assert.match(tests, /^> 状態: たたき台。/m);
  assert.match(tests, /^## 関連する文書\n\n- 要件定義: \[売上-要件定義\]\(\.\.\/requirements\/売上-要件定義\.md\)\n- ベンチマーク: \[売上-ベンチマーク\]\(\.\.\/requirements\/売上-ベンチマーク\.md\)\n- 機能設計: \[売上-機能設計\]\(\.\.\/functions\/売上-機能設計\.md\)\n- 画面設計: \[売上-画面設計\]\(\.\.\/ui\/売上-画面設計\.md\)\n- 全体設計: \[全体設計\]\(\.\.\/architecture\/全体設計\.md\)\n/m);
  assert.doesNotMatch(tests, /- テスト仕様: /);
  // 対象と層: 層 1〜5 だけ。適用は既定で未確定。層 6（独立レビュー）・7（人の判断）は仕様書に書かない。
  assert.match(tests, /^## 対象と層\n\n[\s\S]*?\| 層 \| 確かめること \| 適用 \| 理由 \|\n\|---\|---\|---\|---\|\n\| 1 \| [^|]*lint[^|]* \| 未確定 \| 未確定 \|\n\| 2 \| [^|]*unit[^|]*contract[^|]* \| 未確定 \| 未確定 \|\n\| 3 \| [^|]*冪等性[^|]* \| 未確定 \| 未確定 \|\n\| 4 \| [^|]*dev[^|]* \| 未確定 \| 未確定 \|\n\| 5 \| [^|]*E2E[^|]* \| 未確定 \| 未確定 \|\n/m);
  assert.doesNotMatch(tests, /^\| [67] \|/m);
  assert.match(tests, /適用する／しない/);
  // テスト一覧: 列はこの順で 9 列。1 行目は TC と最初の受入 ID。表の直前に目印の行。
  assert.match(tests, /^## テスト一覧\n\n<!-- harness:item TC-01 -->\n\n\| テストID \| 層 \| 対象ID \| 環境 \| 前提 \| 手順 \| 期待する結果 \| 自動化 \| 状態 \|\n\|---\|---\|---\|---\|---\|---\|---\|---\|---\|\n\| TC-01 \| 2 \| AC-01 \| local \| 未確定 \| 未確定 \| 未確定 \| 未確定 \| 未作成 \|\n/m);
  // 書き方の説明: 対象ID・手順・環境・自動化・状態・層の上書き。
  for (const phrase of ['カンマ区切り', '「→」区切り', 'local / dev / prod', '「手動」', '未作成 / 作成済み', '`2 contract`']) assert.ok(tests.includes(phrase), phrase);
  // 雛形は work/ へのリンクを張らない（path はコード表記）。生成物の「関連する文書」の実行計画へのリンクは、他の機能の文書と同じ案件内の相対リンク。
  const template = await readFile(join(repository, 'harness/templates/product-tests.md'), 'utf8');
  assert.doesNotMatch(template, /\]\((?:\.\/|(?:\.\.\/)+)?work\/|\]:\s*(?:\.\/|(?:\.\.\/)+)?work\//);
  assert.match(tests, /^- 実行計画: \[売上-実行計画\]\(\.\.\/\.\.\/\.\.\/work\/plans\/売上-実行計画\.md\)$/m);
  // 機能設計の「試験の観点」はテスト仕様書を正本として参照し、表は残す。全体設計の案内にテスト仕様の行がある。
  const functions = await readFile(join(root, m.artifacts.functionsPath), 'utf8');
  assert.match(functions, /## 試験の観点\n[\s\S]*テスト仕様書[\s\S]*`docs\/product\/tests\/<機能名>-テスト仕様\.md`[\s\S]*\| 観点 \| 対象（受入ID・機能ID） \| 確かめ方 \| 環境 \| 結果・証拠 \|/);
  assert.match(await readFile(join(root, m.artifacts.architecturePath), 'utf8'), /^\| [^|]*テスト[^|]* \| `docs\/product\/tests\/<機能名>-テスト仕様\.md` \|$/m);
});

test('API-only Japanese intake skips UI design and keeps interface, test and operations definitions', async t => {
  const root = await fixture(t);
  const m = await createIntake(root, { name:'受注API', title:'受注API', summary:'UIなしの受注API', workload:['api','lakebase'] });
  const design = await readFile(join(root,m.artifacts.architecturePath),'utf8');
  const plan = await readFile(join(root,m.artifacts.planPath),'utf8');
  assert.match(await readFile(join(root,m.artifacts.requirementPath),'utf8'), /画面は適用外/);
  assert.equal(m.artifacts.uiPath, undefined);
  assert.doesNotMatch(design, /\| 画面ID/);
  assert.match(await readFile(join(root,m.artifacts.interfacesPath),'utf8'), /operationId/);
  assert.match(plan, /UI承認は不要/);
  assert.ok(!m.questions.some(q=>q.id==='Q-20'));
});

test('Japanese intake answers remain parseable and approval retains exact artifact hashes', async t => {
  const root = await fixture(t);
  const m = await createIntake(root, { name:'分析', title:'分析', summary:'売上の探索分析', workload:['analysis'] });
  for (const q of m.questions) await answerAsHuman(root, {id:m.id,question:q.id,answer:'合成fixtureでの確認用回答',actor:'test-user'});
  const req = await readFile(join(root,m.artifacts.requirementPath),'utf8');
  assert.match(req, /確認済みの回答/);
  assert.deepEqual(acceptanceIds(req), ['AC-01','AC-02']);
  const approved = await approveAsHuman(root,{id:m.id,actor:'test-user',evidence:'合成試験内の承認記録'});
  assert.equal(approved.status,'accepted');
  // 要件定義・機能設計・ベンチマーク（要件定義の一部）の 3 件。
  assert.equal(Object.keys(approved.approval.artifactHashes).length,3);
  assert.deepEqual(Object.keys(approved.approval.artifactHashes).sort(), [m.artifacts.benchmarkPath, m.designPath, m.artifacts.requirementPath].sort());
  const changed = await answerAsHuman(root,{id:m.id,question:'Q-01',answer:'目的を変更',actor:'test-user'});
  assert.equal(changed.approval,undefined);
});

test('要件定義の変更の履歴に AC を含む行を足しても、受入条件の解析・回答・承認・ID の割り当ては今までどおり動き、質問台帳は履歴の後ろに来る', async t => {
  const root = await fixture(t);
  const m = await createIntake(root, { name: '売上', title: '売上管理', summary: '商品を登録し売上を集計する', workload: ['rich-app', 'lakebase'] });
  const path = join(root, m.artifacts.requirementPath);
  const generated = await readFile(path, 'utf8');
  // 履歴の表の最後に、受入条件の ID を含む行を足す（設計を書き換えた時の 1 行）。
  const row = '| 2026-10-22 | AC-01 の判定の基準を書き換えた | 利用者の回答（Q-04） | AC-01 |';
  const edited = generated.replace(/(## 変更の履歴\n\n(?:\|[^\n]*\n)+)/, `$1${row}\n`);
  assert.notEqual(edited, generated);
  assert.ok(edited.trimEnd().endsWith(row));
  await writeFile(path, edited);
  assert.deepEqual(acceptanceIds(edited), ['AC-01', 'AC-02']);
  // 回答の記録は、質問台帳を末尾（履歴の後ろ）に足し、履歴の行と front matter の doc_format は残す。
  for (const q of m.questions) await answerAsHuman(root, { id: m.id, question: q.id, answer: '合成fixtureでの確認用回答', actor: 'test-user' });
  const answered = await readFile(path, 'utf8');
  assert.match(answered, /^doc_format: 2$/m);
  const history = answered.indexOf('## 変更の履歴'), ledger = answered.indexOf('<!-- intake-answers:start -->');
  assert.ok(history > 0 && ledger > history && answered.indexOf(row) > history && answered.indexOf(row) < ledger);
  // 質問台帳より前は、front matter の updated と確認事項のチェックの印を除いて、編集した文書のまま。
  const normalize = text => text.replace(/^updated: .*$/m, 'updated: X').replace(/^- \[[ x]\] \*\*/gm, '- [?] **').trimEnd();
  assert.equal(normalize(answered.slice(0, ledger)), normalize(edited));
  // 履歴の後ろの「##」は質問台帳だけ。
  assert.deepEqual(answered.slice(history).match(/^## .+$/gm), ['## 変更の履歴', '## 確認済みの回答 — 正本の質問台帳']);
  assert.deepEqual(acceptanceIds(answered), ['AC-01', 'AC-02']);
  const approved = await approveAsHuman(root, { id: m.id, actor: 'test-user', evidence: '合成試験内の承認記録' });
  assert.equal(approved.status, 'accepted');
  assert.deepEqual(acceptanceIds(await readFile(path, 'utf8')), ['AC-01', 'AC-02']);
  // 次の依頼の ID は、履歴の行の ID と重ならず今までどおり続く。
  const next = await createIntake(root, { name: '在庫', title: '在庫分析', summary: '在庫の探索分析', workload: ['analysis'] });
  assert.deepEqual(next.documentIds.AC, ['AC-03', 'AC-04']);
  assert.deepEqual(next.documentIds.REQ, ['REQ-02']);
});

test('all pinned workloads have human-facing descriptions and source text is not recursively templated', async t => {
  const root=await fixture(t);
  const catalog=JSON.parse(await readFile(join(root,'harness/workloads.json'),'utf8'));
  assert.deepEqual(documentedWorkloads.sort(),catalog.workloads.map(w=>w.id).sort());
  const m=await createIntake(root,{name:'原文',title:'日本語の題名',summary:'資料の文字列 {{title}} は原文で残す',workload:['analysis']});
  const req=await readFile(join(root,m.artifacts.requirementPath),'utf8');
  assert.match(req,/資料の文字列 \{\{title\}\} は原文で残す/);
  assert.doesNotMatch(req,/資料の文字列 日本語の題名/);
});

test('new Japanese sessions and legacy English sessions retain current state on checkpoint', async t => {
  const root=await fixture(t);
  const s=await startSession(root,{title:'再開確認',intent:'improve-harness',objective:'日本語で再開する'});
  let body=await readFile(s.path,'utf8');
  assert.match(body,/## 確認済みの状態/);
  assert.equal(currentCheckpoint(body).current,'リポジトリの現状確認は未実施。');
  await checkpointSession(root,{id:s.id,summary:'確認を実施',next:'独立レビュー',blocker:'none'});
  body=await readFile(s.path,'utf8');
  assert.equal(currentCheckpoint(body).current,'確認を実施');
  assert.equal(sectionBody(body,'Next actions'),'- 独立レビュー');
  assert.equal(body.match(/^## 確認済みの状態$/gm).length,1);
  assert.doesNotMatch(body,/^## Verified current state$/m);
  const legacy='# Session\n\n## Verified current state\n\n- old\n\n## Next actions\n\n- review\n';
  assert.equal(sectionBody(replaceSection(legacy,'Verified current state','- updated'),'Verified current state'),'- updated');
  assert.deepEqual(currentCheckpoint(localizeNewSession(legacy)),currentCheckpoint(legacy));
});

test('installed harness delivery CLI is read-only and distinguishes findings from invalid input', async t => {
  const root=await fixture(t);
  await cp(join(repository,'tools'),join(root,'tools'),{recursive:true});
  const put=async (path,text) => {await mkdir(join(root,path,'..'),{recursive:true});await writeFile(join(root,path),text);return {path,sha256:digest(text)};};
  const requirement=await put('docs/requirement.md','# 要件\n\n## 受入条件\n\n- AC-01: 合成データを読める。\n');
  const artifact=await put('docs/design.md','合成設計と試験定義');
  const evidence=await put('work/evidence.md','合成の記録。本物の実環境試験ではない。');
  const c={schemaVersion:1,producer:{actor:'author',context:'first'},requirement,artifacts:[artifact],requirements:['AC-01'],risks:[],interfaces:[],
    testCases:[{id:'TC-01',requirements:['AC-01'],level:'unit',environment:'local',preconditions:'合成データ',steps:['読み取る'],expected:'一致する',result:null}],
    operations:OPERATIONS.map(id=>({id,status:'not-applicable',reason:'合成のCLI試験のみ',testIds:[],document:null})),reviews:[]};
  await put('work/contract.json',JSON.stringify(c));
  const before=await readFile(join(root,'work/contract.json'));
  const run=(...args)=>spawnSync(process.execPath,[join(root,'tools/harness.mjs'),'delivery',...args],{cwd:root,encoding:'utf8'});
  let output=run('check','--contract','work/contract.json','--phase','design');
  assert.equal(output.status,0,output.stderr);
  assert.equal(JSON.parse(output.stdout).certifiesAcceptance,false);
  assert.equal(JSON.parse(output.stdout).recordedExecutions,0);
  assert.equal(run('check','--contract','work/contract.json','--phase','verify').status,1);
  output=run('hashes','--contract','work/contract.json');
  assert.equal(output.status,0,output.stderr);
  assert.equal(JSON.parse(output.stdout).basisSha256,basisHash(c));
  assert.deepEqual(await readFile(join(root,'work/contract.json')),before);
  c.testCases[0].result={status:'pass',environment:'local',basisSha256:basisHash(c),evidence:[evidence],command:'synthetic; never executed',versions:'fixture'};
  c.reviews=[{actor:'reviewer',context:'fresh',independent:true,status:'pass',reviewedSha256:reviewHash(c),coverage:{requirements:['AC-01'],risks:[],interfaces:[],operations:[...OPERATIONS]},evidence:[evidence]}];
  await put('work/contract.json',JSON.stringify(c));
  assert.equal(run('check','--contract','work/contract.json','--phase','verify').status,0);
  assert.equal(run('check','--contract','work/contract.json','--phase','oops').status,2);
  for(const args of [['check'],['unknown'],['check','--contract','../secret'],['hashes','--contract','work/contract.json','--phase','verify'],['check','--contract','work/contract.json','--contract','other.json']]) assert.equal(run(...args).status,2,args.join(' '));
  await put('work/contract.json','{');
  assert.equal(run('check','--contract','work/contract.json').status,2);
});

test('tracked Markdown does not link to work/ records, which stay on the development PC and the private records repository', async t => {
  // 配布元の work/（作業記録・証拠）は2026-09-29から公開していないので、管理文書から work/ へリンクを張っても GitHub 上でも配布先の案件でも開けない。
  // パスはコード表記（`work/...`）で残し、リンク（`](work/`・`](../work/`・参照形式・HTML の href）は張らない。
  if (!await isHarnessSource(repository)) return t.skip('案件では work/ を追跡し Markdown も案件の持ち物なので、この検査は開発元だけで行う');
  const excluded = ['work', 'vendor', 'node_modules', '.git', '.harness', 'tmp', '.claude/skills', '.github/skills'];
  const isExcluded = path => excluded.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
  // 追跡下の Markdown を列挙する。日本語名のファイルを取りこぼさないよう -z を使い、git が使えなければ readdir の再帰に切り替える（相対パスは `/` 区切りで組む）。
  const git = spawnSync('git', ['-C', repository, 'ls-files', '-z', '--', '*.md'], { encoding: 'utf8' });
  let files;
  if (git.status === 0) {
    files = git.stdout.split('\0').filter(Boolean);
  } else {
    files = [];
    const walk = async prefix => {
      for (const entry of await readdir(join(repository, prefix), { withFileTypes: true })) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (isExcluded(relative)) continue;
        if (entry.isDirectory()) await walk(relative);
        else if (entry.isFile() && entry.name.endsWith('.md')) files.push(relative);
      }
    };
    await walk('');
  }
  files = files.filter(path => path.endsWith('.md') && !isExcluded(path)).sort();
  assert.ok(files.length > 0, 'Markdown を 1 件も列挙できなかった');
  // `](work/`・`](./work/`・`](../work/`（深さ任意）・参照形式 `]: work/`（空白の有無と `./`・`../` の接頭辞は `](` と同じ）・`href="…/work/`。`network/`・`framework/` やインラインコードの `work/plans/<名前>` には一致しない。
  const link = /\]\((?:\.\/|(?:\.\.\/)+)?work\/|\]:\s*(?:\.\/|(?:\.\.\/)+)?work\/|href="(?:[^"]*\/)?work\//g;
  const offending = [];
  let occurrences = 0;
  for (const path of files) {
    const text = await readFile(join(repository, path), 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    text.split(/\r?\n/).forEach((line, index) => {
      const hits = line.match(link);
      if (!hits) return;
      occurrences += hits.length;
      offending.push(`${path}:${index + 1}`);
    });
  }
  assert.deepEqual(offending, [], `work/ へのリンクが ${offending.length} 行・${occurrences} 箇所に残っている（${files.length} 文書を走査）。パスはコード表記で残し、リンクは張らない`);
});
