import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, symlink, cp, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { inspectProject, projectImpact, documentItems, renderProject } from '../tools/lib/project-index.mjs';

async function fixture(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, 'harness-project-'));
  t.after(async () => { assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-project-/); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, 'docs/product'), { recursive: true });
  await mkdir(join(root, 'work/tasks'), { recursive: true });
  const docs = { requirements: ['REQ-01'], architecture: ['ARC-01'], functions: ['FN-01', 'FN-02'], data: ['DATA-01', 'DATA-02'] };
  for (const [role, ids] of Object.entries(docs)) await writeFile(join(root, `docs/product/${role}.md`), ids.map(id => `<!-- harness:item ${id} -->\n## ${id}\n日本語の仕様本文。`).join('\n'));
  const index = { schemaVersion: 1, projectId: 'sample', workloads: ['app'],
    documents: ['requirements', 'architecture', 'functions', 'ui', 'data', 'interfaces', 'environments', 'runbooks', 'decisions', 'knowledge'].map(role => ({ role, path: docs[role] ? `docs/product/${role}.md` : null, reason: docs[role] ? '' : '合成試験では対象外' })),
    releases: [{ id: 'dev', featureIds: ['FN-01', 'FN-02'] }],
    relations: [{ from: 'FN-01', type: 'uses', to: 'DATA-01', sourceRef: 'FN-01' }, { from: 'DATA-01', type: 'refersTo', to: 'DATA-02', sourceRef: 'DATA-01' }],
    taskLinks: [{ taskId: 'TASK-01', designIds: ['FN-01'] }] };
  const task = { id: 'TASK-01', title: '終了sessionの未完タスク', session: 'closed-session', requirement: 'docs/product/requirements.md', architecture: 'docs/product/architecture.md', done_when: '保存確認', risk: 'low', status: 'planned', depends_on: [], evidence: [], verifier_evidence: 'none', created: '2026-09-27T00:00:00Z', updated: '2026-09-27T00:00:00Z' };
  const taskText = '---\n' + Object.entries(task).map(([k,v]) => `${k}: ${JSON.stringify(v)}`).join('\n') + '\n---\n';
  await writeFile(join(root, 'work/tasks/TASK-01.md'), taskText);
  const save = () => writeFile(join(root, 'work/project.json'), JSON.stringify(index));
  await save(); return { root, index, save, taskText };
}

test('all-session view is read-only; recorded status is not completion or live execution', async t => {
  const {root, taskText} = await fixture(t), result = await inspectProject(root);
  assert.deepEqual(result.inventory.features, ['FN-01', 'FN-02']);
  assert.equal(result.tasks[0].session, 'closed-session');
  assert.equal(result.tasks[0].recordedStatus, 'planned');
  assert.equal(result.execution, 'not-observed'); assert.equal(result.enforcement, 'diagnostic-only');
  assert.equal(result.certifiesCompletion, false);
  assert.equal(await readFile(join(root, 'work/tasks/TASK-01.md'), 'utf8'), taskText);
  assert.deepEqual(result.coverage.featuresWithoutTasks, ['FN-02']);
});

test('human project status shows canonical paths and identifiers even for work with no task', async t => {
  const { root, index, save } = await fixture(t);
  index.releases[0].featureIds = ['FN-01']; await save();
  const report = await inspectProject(root), before = JSON.stringify(report);
  const rendered = renderProject(report);
  assert.match(rendered, /\| FN-02 \| docs\/product\/functions\.md \| 未割当 \| 未割当 \|/);
  assert.match(rendered, /タスク未割当: FN-02/);
  assert.match(rendered, /リリース未割当: FN-02/);
  assert.match(rendered, /TASK-01.*planned/);
  assert.match(rendered, /closed-session/);
  assert.equal(JSON.stringify(report), before, 'rendering cannot change canonical diagnostic state');
});

test('human project rendering treats markdown, HTML and terminal escapes as untrusted data', async t => {
  const { root } = await fixture(t), report = await inspectProject(root);
  const untrusted = '[click](https://untrusted.invalid) ![image](https://untrusted.invalid) <img src=x> | fake\nrow \u001b[31mred \u009b31m \u202e <&> `code` \\';
  report.tasks[0].title = untrusted;
  report.inventory.definitions.find(d=>d.id==='FN-01').path = untrusted;
  report.warnings.push(untrusted);
  report.warnings.push('# 擬似見出し');
  report.tasks[0].title += ' ~~未完~~';
  report.inventory.definitions.find(d=>d.id==='FN-02').path = 'docs/product/functions/~~取消~~.md';
  const rendered = renderProject(report);
  assert.doesNotMatch(rendered, /\[click\]\(https:\/\/untrusted\.invalid\)/);
  assert.doesNotMatch(rendered, /<img|\u001b|\u009b|\u202e|fake\nrow/);
  assert.match(rendered, /\\`code\\`/);
  assert.match(rendered, /\\\| fake/);
  assert.match(rendered, /未信頼/);
  assert.match(rendered, /\\~\\~未完\\~\\~/);
  assert.match(rendered, /functions\/\\~\\~取消\\~\\~\.md/);
  assert.match(rendered, /- \\# 擬似見出し/);
});

test('human project rendering preserves multiple assignments and separates cancelled-only work', async t => {
  const { root, index, taskText, save } = await fixture(t);
  index.releases.push({ id: 'next', featureIds: ['FN-01'] });
  index.taskLinks.push({ taskId: 'TASK-02', designIds: ['FN-01','FN-02'] });
  await writeFile(join(root,'work/tasks/TASK-02.md'), taskText.replaceAll('TASK-01','TASK-02').replace('"planned"','"cancelled"'));
  await writeFile(join(root,'work/tasks/TASK-03.md'), taskText.replaceAll('TASK-01','TASK-03'));
  await save();
  const report = await inspectProject(root), text = renderProject(report);
  assert.match(text, /\| FN-01 \| docs\/product\/functions\.md \| dev, next \| TASK-01 \(planned\), TASK-02 \(cancelled\) \|/);
  assert.match(text, /取消タスクのみ: FN-02/);
  assert.match(text, /設計未関連のタスク: TASK-03/);
  assert.match(text, /完了証拠の再検証はしていません/);
  const empty = structuredClone(report);
  empty.inventory = { features: [], definitions: [] }; empty.tasks = []; empty.releases = [];
  for (const key of Object.keys(empty.coverage)) empty.coverage[key] = [];
  const rendered = renderProject(empty);
  assert.match(rendered, /機能: 0件 \/ タスク: 0件/);
  assert.match(rendered, /タスク未割当: なし/);
  assert.doesNotMatch(rendered, /\| FN-01|\| TASK-01/);
});

test('revision binds index, document bytes and all task bytes', async t => {
  const {root,index,save} = await fixture(t), first = await inspectProject(root);
  await writeFile(join(root, 'docs/product/functions.md'), '<!-- harness:item FN-01 -->\n変更\n<!-- harness:item FN-02 -->');
  const second = await inspectProject(root); assert.notEqual(first.revision, second.revision);
  index.releases[0].featureIds.pop(); await save();
  const third = await inspectProject(root); assert.notEqual(second.revision, third.revision);
  assert.deepEqual(third.coverage.featuresWithoutRelease, ['FN-02']);
  await writeFile(join(root, 'work/tasks/TASK-01.md'), (await readFile(join(root, 'work/tasks/TASK-01.md'), 'utf8')) + '\n追記');
  assert.notEqual(third.revision, (await inspectProject(root)).revision);
});

test('reverse closure includes consumers; cyclic data references are legal; no unreviewed scope narrowing', async t => {
  const {root,index,save} = await fixture(t);
  index.relations.push({ from:'DATA-02', type:'refersTo', to:'DATA-01', sourceRef:'DATA-02' }); await save();
  const result = await projectImpact(root, ['DATA-02']);
  assert.deepEqual(result.tracedIds, ['DATA-01','DATA-02','FN-01']);
  assert.ok(result.reviewScope.includes('FN-02'));
  assert.equal(result.scopeConfidence, 'unreviewed-conservative');
  await assert.rejects(projectImpact(root, ['FN-99']), /unknown/i);
});

for (const [label, mutate] of [
  ['unknown schema', c => c.schemaVersion = 2],
  ['unknown role', c => c.documents[0].role = 'anything'],
  ['missing role decision', c => c.documents.pop()],
  ['unsupported relation', c => c.relations[0].type = 'guess'],
  ['dangling edge', c => c.relations[0].to = 'DATA-99'],
  ['missing source definition', c => c.relations[0].sourceRef = 'FN-99'],
  ['release has nonexistent feature', c => c.releases[0].featureIds.push('FN-99')],
  ['duplicate release member', c => c.releases[0].featureIds.push('FN-01')],
  ['missing linked task', c => c.taskLinks[0].taskId = 'TASK-99'],
  ['missing linked design', c => c.taskLinks[0].designIds = ['FN-99']],
  ['path traversal', c => c.documents[0].path = '../outside.md'],
  ['path alias', c => c.documents[0].path = 'docs/product/../product/requirements.md'],
  ['duplicate case-folded path', c => c.documents[1].path = 'docs/product/REQUIREMENTS.md'],
  ['reasonless omission', c => c.documents.find(d=>d.role==='ui').reason = ''],
  ['unknown state field', c => c.done = true],
]) test(label + ' rejects rather than returning an empty success', async t => {
  const {root,index,save} = await fixture(t); mutate(index); await save();
  await assert.rejects(inspectProject(root));
});

for (const [label, content] of [
  ['duplicate ID', '<!-- harness:item FN-01 -->\n<!-- harness:item FN-01 -->'],
  ['wrong role prefix', '<!-- harness:item DATA-01 -->'],
  ['malformed marker', '<!-- harness:item FN-01,FN-02 -->'],
  ['only fenced example', '```html\n<!-- harness:item FN-01 -->\n```'],
  ['only prose', 'FN-01とFN-02は本文で参照しているだけ'],
]) test(label + ' is not a canonical definition', async t => {
  const {root} = await fixture(t); await writeFile(join(root,'docs/product/functions.md'), content);
  await assert.rejects(inspectProject(root));
});

test('extra unlinked task remains visible; not filtered by session or index membership', async t => {
  const {root,taskText} = await fixture(t);
  await writeFile(join(root, 'work/tasks/TASK-02.md'), taskText.replaceAll('TASK-01','TASK-02'));
  const result = await inspectProject(root);
  assert.equal(result.tasks.length, 2); assert.deepEqual(result.coverage.unlinkedTaskIds, ['TASK-02']);
});

test('symlink document is refused', async t => {
  const {root,index,save} = await fixture(t);
  try { await symlink(join(root,'docs/product/functions.md'),join(root,'docs/product/link.md')); }
  catch (error) { if(error.code==='EPERM') return t.skip('Windows file symlink privilege unavailable'); throw error; }
  index.documents.find(d=>d.role==='functions').path = 'docs/product/link.md'; await save();
  await assert.rejects(inspectProject(root), /link/i);
});

test('ordinary prose and inline examples are not malformed declarations', () => {
  assert.deepEqual(documentItems('本文では harness:item を定義マーカーとして使う。\n`<!-- harness:item FN-02 -->`\n<!-- harness:item FN-01 -->','functions'), ['FN-01']);
  assert.throws(()=>documentItems('<!-- harness:item FN-01,FN-02 -->','functions'), /Malformed/);
});

test('cancelled task does not silently cover outstanding work', async t => {
  const {root,taskText} = await fixture(t);
  await writeFile(join(root,'work/tasks/TASK-01.md'),taskText.replace('"planned"','"cancelled"'));
  const result = await inspectProject(root);
  assert.deepEqual(result.coverage.featuresWithOnlyCancelledTasks,['FN-01']);
  assert.equal(result.tasks[0].recordedStatus,'cancelled');
});

test('directory link is refused even when it points inside the repo', async t => {
  const {root,index,save} = await fixture(t);
  await symlink(join(root,'docs/product'),join(root,'docs/alias'), process.platform==='win32'?'junction':'dir');
  index.documents.find(d=>d.role==='functions').path='docs/alias/functions.md'; await save();
  await assert.rejects(inspectProject(root), /link/i);
});

test('oversized design fails instead of truncating', async t => {
  const {root} = await fixture(t);
  await writeFile(join(root,'docs/product/functions.md'),'<!-- harness:item FN-01 -->\n'+'x'.repeat(1024*1024));
  await assert.rejects(inspectProject(root), /limit/i);
});

test('task count beyond limit is rejected before parsing or truncating', async t => {
  const {root} = await fixture(t);
  await Promise.all(Array.from({length:512},(_,i)=>writeFile(join(root,`work/tasks/EXTRA-${i}.md`),'not a task')));
  await assert.rejects(inspectProject(root), /Task inventory exceeds limit/);
});

test('CLI status/check/impact work without setup and leave no generated state', async t => {
  const {root} = await fixture(t);
  await cp(fileURLToPath(new URL('../tools',import.meta.url)),join(root,'tools'),{recursive:true});
  const before=(await readdir(root,{recursive:true})).sort();
  const run=(...args)=>spawnSync(process.execPath,[join(root,'tools/harness.mjs'),'project',...args],{cwd:root,encoding:'utf8'});
  const status=run('status'); assert.equal(status.status,0,status.stderr);
  assert.match(status.stdout,/全セッション・省略なし/); assert.match(status.stdout,/closed-session/);
  const json=run('check'); assert.equal(json.status,0,json.stderr); assert.equal(JSON.parse(json.stdout).certifiesCompletion,false);
  const impact=run('impact','--id','DATA-02'); assert.equal(impact.status,0,impact.stderr);
  assert.ok(JSON.parse(impact.stdout).tracedIds.includes('FN-01'));
  assert.notEqual(run('impact','--id','FN-99').status,0);
  assert.deepEqual((await readdir(root,{recursive:true})).sort(),before);
});
