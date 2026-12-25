import './helpers/real-node-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, readFile, writeFile, rm, readdir, symlink, cp } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '../tools/lib/delivery-assurance.mjs';
import { captureProject, projectBaseline, recordStageReview, checkProjectStage,reviewReuse } from '../tools/lib/project-stages.mjs';
import { policyFixture } from './fixtures/project-policy.mjs';

async function fixture(t) {
  const parent=await realpath(tmpdir()), root=await mkdtemp(join(parent,'harness-stages-'));
  t.after(async()=>{ assert.ok(root.startsWith(parent+sep)); assert.match(root.slice(parent.length+1),/^harness-stages-/); await rm(root,{recursive:true,force:true}); });
  for (const dir of ['docs/product','work/evidence']) await mkdir(join(root,dir),{recursive:true});
  const roles={ requirements:['REQ-01','AC-01'], architecture:['ARC-01'], functions:['FN-01'], data:['DATA-01'] };
  const index={schemaVersion:1,projectId:'test-project',workloads:['api'],documents:
    ['requirements','architecture','functions','ui','data','interfaces','environments','runbooks','decisions','knowledge'].map(role=>({role,path:roles[role]?`docs/product/${role}.md`:null,reason:roles[role]?'':'合成試験の対象外'})),
    releases:[{id:'dev',featureIds:['FN-01']}],relations:[{from:'FN-01',type:'uses',to:'DATA-01',sourceRef:'FN-01'}],taskLinks:[]};
  for(const [role,ids] of Object.entries(roles)) await writeFile(join(root,`docs/product/${role}.md`),ids.map(id=>`<!-- harness:item ${id} -->\n## ${id}\n仕様`).join('\n'));
  await writeFile(join(root,'work/project.json'),JSON.stringify(index));
  await writeFile(join(root,'docs/policy.md'),'合成試験の適用方針。独立review必須。');
  await writeFile(join(root,'work/evidence/review.md'),'別contextの合成レビュー記録。実環境未検証。');
  await policyFixture(root);
  const capture=(expected='none')=>captureProject(root,{policy:'docs/policy.md',actor:'author',context:'author-context',expected_current:expected});
  return {root,index,capture};
}

test('an unrelated selected policy cannot hide installed configuration changes',async t=>{
  const {root,capture}=await fixture(t); await capture();
  await writeFile(join(root,'harness.config.json'),'{"schemaVersion":2}\n');
  assert.equal((await projectBaseline(root)).status,'stale');
});
test('default snapshot policy is automatic and includes fixed installed inputs',async t=>{
  const {root}=await fixture(t);
  const s=await captureProject(root,{actor:'author',context:'author-context',expected_current:'none'});
  assert.equal(s.basis.schemaVersion,3); assert.equal(s.basis.policy.path,'AGENTS.md');
  assert.ok(s.basis.policyClosure.files.some(f=>f.path==='tools/agent-hook.mjs'));
});
test('installed implementation bytes changing at the same size invalidate a review',async t=>{
  const {root,capture}=await fixture(t),s=await capture(); await record(root,await input(root,s.revision));
  const p=join(root,'tools/agent-hook.mjs'),before=await readFile(p,'utf8');
  await writeFile(p,before.replace('Synthetic','synthetic'));
  assert.equal((await checkProjectStage(root,'requirements')).status,'stale');
});
async function input(root,snapshot,stage='requirements') {
  const source=JSON.parse(await readFile(join(root,`work/project-state/snapshots/${snapshot}.json`),'utf8'));
  const ids=source.basis.definitions.filter(d=>stage!=='requirements'||d.role==='requirements').map(d=>d.id);
  const data={schemaVersion:1,kind:'project-stage-review',stage,snapshot,
    producer:{actor:'author',context:'author-context'},reviewer:{actor:'reviewer',context:'independent-context'},
    results:ids.map(id=>({id,verdict:'pass',reason:'合成fixtureの条件と照合'})),
    evidence:[{path:'work/evidence/review.md',sha256:digest(await readFile(join(root,'work/evidence/review.md')))}]};
  return data;
}
async function record(root,data,expectedReview='none') {
  await writeFile(join(root,'work/review-input.json'),JSON.stringify(data));
  return recordStageReview(root,{input:'work/review-input.json',expected_current:data.snapshot,expected_review:expectedReview});
}

test('path-only review capture computes evidence without human hash entry and retains freshness',async t=>{
  const {root,capture}=await fixture(t),s=await capture(),data=await input(root,s.revision);
  delete data.evidence[0].sha256;
  await writeFile(join(root,'work/review-input.json'),JSON.stringify(data));
  const options={input:'work/review-input.json',expected_current:s.revision,expected_review:'none',capture_evidence:true};
  const saved=await recordStageReview(root,options);
  assert.equal(saved.review.evidence[0].sha256,digest(await readFile(join(root,data.evidence[0].path))));
  assert.deepEqual(JSON.parse(await readFile(join(root,'work/review-input.json'),'utf8')),data);
  assert.equal((await checkProjectStage(root,'requirements')).status,'current');
  await writeFile(join(root,data.evidence[0].path),'根拠変更');
  assert.equal((await checkProjectStage(root,'requirements')).status,'stale');
});

for(const [label,mutate] of [
  ['explicit mismatched hash',d=>d.evidence[0].sha256='f'.repeat(64)],
  ['explicit invalid hash',d=>d.evidence[0].sha256=null],
  ['same reviewer',d=>d.reviewer.actor=d.producer.actor],
  ['same context',d=>d.reviewer.context=d.producer.context],
  ['missing result',d=>d.results.pop()],
  ['unexpected evidence field',d=>d.evidence[0].approved=true],
  ['outside evidence',d=>d.evidence[0].path='../outside.md'],
  ['hidden evidence',d=>d.evidence[0].path='.env'],
  ['duplicate evidence',d=>d.evidence.push({...d.evidence[0]})],
  ['empty evidence',d=>d.evidence=[]],
]) test('capture mode still rejects '+label,async t=>{
  const {root,capture}=await fixture(t),s=await capture(),data=await input(root,s.revision);
  delete data.evidence[0].sha256;mutate(data);
  await writeFile(join(root,'work/review-input.json'),JSON.stringify(data));
  await assert.rejects(recordStageReview(root,{input:'work/review-input.json',expected_current:s.revision,expected_review:'none',capture_evidence:true}));
  assert.equal((await checkProjectStage(root,'requirements')).status,'needs-review');
});

test('capture mode preserves CAS, failed verdict and strict legacy evidence',async t=>{
  const {root,capture}=await fixture(t),s=await capture(),data=await input(root,s.revision);
  delete data.evidence[0].sha256;
  const path=join(root,'work/review-input.json');await writeFile(path,JSON.stringify(data));
  const options={input:'work/review-input.json',expected_current:s.revision,expected_review:'none'};
  await assert.rejects(recordStageReview(root,options),/artifact/);
  await assert.rejects(recordStageReview(root,{...options,capture_evidence:'false'}),/capture-evidence/);
  await assert.rejects(recordStageReview(root,{...options,capture_evidence:true,expected_current:'f'.repeat(64)}),/revision/);
  const saved=await recordStageReview(root,{...options,capture_evidence:true});
  await assert.rejects(recordStageReview(root,{...options,capture_evidence:true}),/revision/);
  data.results[0].verdict='fail';await writeFile(path,JSON.stringify(data));
  await recordStageReview(root,{...options,capture_evidence:true,expected_review:saved.revision});
  assert.equal((await checkProjectStage(root,'requirements')).status,'blocked');
});

test('capture is immutable and is not approval; current manifest has exact parent chain',async t=>{
  const {root,capture}=await fixture(t), first=await capture();
  assert.equal((await projectBaseline(root)).status,'current');
  assert.equal((await checkProjectStage(root,'requirements')).status,'needs-review');
  const saved=await readFile(join(root,first.path),'utf8');
  await writeFile(join(root,'docs/product/functions.md'),'<!-- harness:item FN-01 -->\n変更');
  assert.equal((await projectBaseline(root)).status,'stale');
  const second=await capture(first.revision);
  assert.deepEqual(second.parents,[first.revision]);
  assert.notEqual(second.revision,first.revision);
  assert.equal(await readFile(join(root,first.path),'utf8'),saved);
  assert.equal((await capture(second.revision)).revision,second.revision);
});

test('current revision CAS rejects stale writers and omitting the precondition',async t=>{
  const {root,capture}=await fixture(t), s=await capture();
  await assert.rejects(capture(),/revision/i);
  await assert.rejects(captureProject(root,{policy:'docs/policy.md'}),/expected/i);
  const before=await readFile(join(root,'work/project-state/current.json'),'utf8');
  await assert.rejects(capture('f'.repeat(64)),/revision/i);
  assert.equal(await readFile(join(root,'work/project-state/current.json'),'utf8'),before);
  assert.equal((await projectBaseline(root)).snapshot.revision,s.revision);
});

test('requirement and design review are separate; design cannot outrun upstream',async t=>{
  const {root,capture}=await fixture(t), s=await capture();
  await record(root,await input(root,s.revision,'design'));
  assert.equal((await checkProjectStage(root,'design')).status,'needs-review');
  await record(root,await input(root,s.revision));
  const checked=await checkProjectStage(root,'design');
  assert.equal(checked.status,'current'); assert.equal(checked.executionAuthorized,false);
  assert.equal(checked.identityAuthenticated,false); assert.equal(checked.certifiesCompletion,false);
});

for(const [name,mutate] of [
  ['same actor',d=>d.reviewer.actor=d.producer.actor],
  ['same context',d=>d.reviewer.context=d.producer.context],
  ['producer replaced after capture',d=>d.producer.actor='other-author'],
  ['incomplete coverage',d=>d.results.pop()],
  ['duplicate coverage',d=>d.results.push(d.results[0])],
  ['unknown ID',d=>d.results[0].id='REQ-99'],
  ['unsupported kind',d=>d.kind='task-receipt'],
  ['forged approval field',d=>d.approved=true],
  ['unhashed evidence',d=>d.evidence[0].sha256='wrong'],
  ['no evidence',d=>d.evidence=[]],
  ['escaping evidence',d=>d.evidence[0].path='../outside.md'],
]) test(name+' cannot be recorded as current',async t=>{
  const {root,capture}=await fixture(t),s=await capture(),d=await input(root,s.revision); mutate(d);
  await assert.rejects(record(root,d)); assert.equal((await checkProjectStage(root,'requirements')).status,'needs-review');
});

test('failed review is retained and takes precedence; later independent repair can restore',async t=>{
  const {root,capture}=await fixture(t),s=await capture(),d=await input(root,s.revision);
  const pass=await record(root,d); d.results[0].verdict='fail';
  const failed=await record(root,d,pass.revision);
  assert.equal((await checkProjectStage(root,'requirements')).status,'blocked');
  await assert.rejects(record(root,await input(root,s.revision),pass.revision),/revision/i);
  await record(root,await input(root,s.revision),failed.revision);
  assert.equal((await checkProjectStage(root,'requirements')).status,'current');
  assert.ok(await readFile(join(root,failed.path)));
});

for(const target of ['docs/product/requirements.md','docs/product/data.md','docs/policy.md','work/project.json'])
test(target+' change makes previously current review stale',async t=>{
  const {root,capture}=await fixture(t),s=await capture();
  await record(root,await input(root,s.revision));
  await writeFile(join(root,target),(await readFile(join(root,target),'utf8'))+'\n');
  assert.equal((await checkProjectStage(root,'requirements')).status,'stale');
  await assert.rejects(record(root,await input(root,s.revision)),/stale/i);
});

test('new snapshot does not inherit old stage pass; source rollback also needs current snapshot match',async t=>{
  const {root,capture}=await fixture(t),s=await capture(); await record(root,await input(root,s.revision));
  const old=await readFile(join(root,'docs/product/data.md'));
  await writeFile(join(root,'docs/product/data.md'),'<!-- harness:item DATA-01 -->\nnew');
  const next=await capture(s.revision);
  assert.equal((await checkProjectStage(root,'requirements')).status,'stale');
  await writeFile(join(root,'docs/product/data.md'),old);
  assert.equal((await projectBaseline(root)).status,'stale');
  assert.equal((await projectBaseline(root)).snapshot.revision,next.revision);
});

test('changed or missing evidence never retains current review',async t=>{
  const {root,capture}=await fixture(t),s=await capture(); await record(root,await input(root,s.revision));
  await writeFile(join(root,'work/evidence/review.md'),'changed');
  assert.equal((await checkProjectStage(root,'requirements')).status,'stale');
  await rm(join(root,'work/evidence/review.md'));
  assert.equal((await checkProjectStage(root,'requirements')).status,'stale');
});

test('missing/corrupt source and immutable record cannot pass',async t=>{
  const {root,capture}=await fixture(t),s=await capture();
  await writeFile(join(root,'docs/product/requirements.md'),'broken');
  assert.equal((await projectBaseline(root)).status,'blocked');
  await writeFile(join(root,s.path),'{}');
  await assert.rejects(projectBaseline(root));
});

test('concurrent first writers do not overwrite; crash lock requires explicit recovery',async t=>{
  const {root,capture}=await fixture(t);
  const results=await Promise.allSettled([capture(),capture()]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const current=await projectBaseline(root);
  await writeFile(join(root,'work/project-state/writer.lock'),'crashed writer');
  await assert.rejects(capture(current.snapshot.revision),/lock/i);
  assert.equal((await projectBaseline(root)).snapshot.revision,current.snapshot.revision);
});

test('state directory junction is refused without touching target',async t=>{
  const {root,capture}=await fixture(t); await mkdir(join(root,'elsewhere'));
  await symlink(join(root,'elsewhere'),join(root,'work/project-state'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(capture(),/link|directory/i); assert.deepEqual(await readdir(join(root,'elsewhere')),[]);
});

test('progress-only task bytes do not invalidate design review',async t=>{
  const {root,capture,index}=await fixture(t);
  await mkdir(join(root,'work/tasks'));
  const task={id:'TASK-01',title:'test',session:'session-1',requirement:'docs/product/requirements.md',architecture:'docs/product/architecture.md',done_when:'test',risk:'low',status:'planned',depends_on:[],evidence:[],verifier_evidence:'none',created:'2026-09-27T00:00:00Z',updated:'2026-09-27T00:00:00Z'};
  const content='---\n'+Object.entries(task).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n';
  await writeFile(join(root,'work/tasks/TASK-01.md'),content);
  index.taskLinks=[{taskId:'TASK-01',designIds:['FN-01']}]; await writeFile(join(root,'work/project.json'),JSON.stringify(index));
  const s=await capture(); await record(root,await input(root,s.revision));
  await writeFile(join(root,'work/tasks/TASK-01.md'),content+'\n進捗追記');
  assert.equal((await checkProjectStage(root,'requirements')).status,'current');
});

test('unrelated requirements review can carry forward while changed data and consumers require new review',async t=>{
  const {root,capture}=await fixture(t),first=await capture();
  const req=await record(root,await input(root,first.revision)),design=await record(root,await input(root,first.revision,'design'));
  await writeFile(join(root,'docs/product/data.md'),'<!-- harness:item DATA-01 -->\n分類FKを修正');
  const next=await capture(first.revision);
  const impact=await reviewReuse(root,{stage:'design',from_review:design.revision});
  assert.deepEqual(impact.requiredIds,['DATA-01','FN-01']);assert.ok(impact.reusableIds.includes('REQ-01'));
  const fresh=await input(root,next.revision,'design');for(const r of fresh.results)if(impact.reusableIds.includes(r.id))r.reusedFrom=design.revision;
  const bad=structuredClone(fresh);bad.results.find(r=>r.id==='DATA-01').reusedFrom=design.revision;
  await assert.rejects(record(root,bad,design.revision),/changed, revoked/);
  const request=await input(root,next.revision);request.results.forEach(r=>r.reusedFrom=req.revision);
  await record(root,request,req.revision);await record(root,fresh,design.revision);
  assert.equal((await checkProjectStage(root,'design')).status,'current');
});

test('later fail correction cannot be bypassed by selecting a historic pass',async t=>{
  const {root,capture}=await fixture(t),first=await capture(),passed=await record(root,await input(root,first.revision));
  const bad=await input(root,first.revision);bad.results[0].verdict='fail';const failed=await record(root,bad,passed.revision);
  const retry=await input(root,first.revision);retry.results.forEach(r=>r.reusedFrom=passed.revision);
  await assert.rejects(record(root,retry,failed.revision),/changed, revoked/);
  assert.equal((await checkProjectStage(root,'requirements')).status,'blocked');
});

test('changed omission rationale cannot carry forward an old environmental decision',async t=>{
  const {root,capture,index}=await fixture(t),first=await capture(),review=await record(root,await input(root,first.revision,'design'));
  index.documents.find(d=>d.role==='environments').reason='環境について別の適用外判断へ変更';await writeFile(join(root,'work/project.json'),JSON.stringify(index));
  await capture(first.revision);const impact=await reviewReuse(root,{stage:'design',from_review:review.revision});assert.deepEqual(impact.reusableIds,[]);
});

test('repeated unchanged carry references the direct original, not an unlimited reuse chain',async t=>{
  const {root,capture}=await fixture(t);let snapshot=await capture(),head=await record(root,await input(root,snapshot.revision));const original=head.revision;
  for(let i=0;i<3;i++){
    await writeFile(join(root,'docs/product/data.md'),'<!-- harness:item DATA-01 -->\n変更'+i);snapshot=await capture(snapshot.revision);
    const d=await input(root,snapshot.revision);d.results.forEach(r=>r.reusedFrom=original);
    const old=head;head=await record(root,d,head.revision);
    assert.equal((await checkProjectStage(root,'requirements')).status,'current');
    if(i>0){const chain=await input(root,snapshot.revision);chain.results.forEach(r=>r.reusedFrom=old.revision);await assert.rejects(record(root,chain,head.revision),/changed, revoked/);}
  }
  await writeFile(join(root,'work/evidence/review.md'),'revoked original evidence');
  assert.equal((await checkProjectStage(root,'requirements')).status,'stale');
});

test('task cancellation changes planning scope but ordinary progress does not',async t=>{
  const {root,capture,index}=await fixture(t);await mkdir(join(root,'work/tasks'));await mkdir(join(root,'work/plans'));
  index.documents.push({role:'plans',path:'work/plans/project.md',reason:''});await writeFile(join(root,'work/plans/project.md'),'<!-- harness:item PLAN-01 -->\n実装して検証する');await writeFile(join(root,'work/project.json'),JSON.stringify(index));
  const task={id:'TASK-01',title:'test',session:'session-1',requirement:'docs/product/requirements.md',architecture:'docs/product/architecture.md',done_when:'test',risk:'low',status:'planned',depends_on:[],evidence:[],verifier_evidence:'none',created:'2026-09-27T00:00:00Z',updated:'2026-09-27T00:00:00Z'};
  const put=()=>writeFile(join(root,'work/tasks/TASK-01.md'),'---\n'+Object.entries(task).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n');
  await put();const s=await capture(),r=await record(root,await input(root,s.revision,'design'));
  task.status='running';await put();assert.equal((await projectBaseline(root)).status,'current');
  task.status='cancelled';await put();assert.equal((await projectBaseline(root)).status,'stale');
  await capture(s.revision);const impact=await reviewReuse(root,{stage:'design',from_review:r.revision});assert.ok(impact.requiredIds.includes('PLAN-01'));
});

test('CLI offers capture/read/record/check; needs-review is nonzero and not permission',async t=>{
  const {root}=await fixture(t);
  await cp(fileURLToPath(new URL('../tools',import.meta.url)),join(root,'tools'),{recursive:true});
  const run=(...args)=>spawnSync(process.execPath,[join(root,'tools/harness.mjs'),'project',...args],{cwd:root,encoding:'utf8'});
  assert.equal(run('stage-check','--stage','requirements').status,1);
  assert.notEqual(run('snapshot','--policy','docs/policy.md').status,0);
  assert.notEqual(run('stage-check','--stage','requirements','--force').status,0);
  const created=run('snapshot','--policy','docs/policy.md','--actor','author','--context','author-context','--expected-current','none'); assert.equal(created.status,0,created.stderr);
  const s=JSON.parse(created.stdout); await writeFile(join(root,'work/review-input.json'),JSON.stringify(await input(root,s.revision)));
  const recorded=run('review-record','--input','work/review-input.json','--expected-current',s.revision,'--expected-review','none'); assert.equal(recorded.status,0,recorded.stderr);
  const checked=run('stage-check','--stage','requirements'); assert.equal(checked.status,0,checked.stderr);
  assert.equal(JSON.parse(checked.stdout).executionAuthorized,false);
  assert.equal(run('stage-check','--stage','design').status,1);
  assert.equal(run('baseline').status,0);
});

for(const [stage,mode] of [['requirements','evidence'],['requirements','source'],['design','evidence']])
test(stage+' '+mode+' changed during final baseline read cannot return current',async t=>{
  const {root,capture}=await fixture(t),s=await capture();
  await record(root,await input(root,s.revision));
  if(stage==='design') {
    const d=await input(root,s.revision,'design');
    await writeFile(join(root,'work/evidence/design.md'),'Independent design evidence');
    d.evidence=[{path:'work/evidence/design.md',sha256:digest('Independent design evidence')}];
    await record(root,d);
  }
  assert.equal((await checkProjectStage(root,stage)).status,'current');
  const run=spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/project-stage-race.mjs',import.meta.url)),root,stage,mode],{encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  const result=JSON.parse(run.stdout); assert.equal(result.injected,true);
  assert.equal(result.first,'stale'); assert.equal(result.next,'stale');
});
