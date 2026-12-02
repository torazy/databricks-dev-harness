import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,realpath,mkdir,writeFile,readFile,rm } from 'node:fs/promises';
import { join,dirname,sep } from 'node:path';
import { tmpdir } from 'node:os';
import { checkIntegration,FLOW_CHECKS } from '../tools/lib/integration-contract.mjs';
import { digest } from '../tools/lib/delivery-assurance.mjs';
import { captureProject,recordStageReview } from '../tools/lib/project-stages.mjs';
import { policyFixture } from './fixtures/project-policy.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTask,updateTask,taskProofCommand,validateTaskCompletion } from '../tools/lib/tasks.mjs';

async function fixture(t) {
  const parent=await realpath(tmpdir()),root=await mkdtemp(join(parent,'harness-closure-'));
  t.after(async()=>{assert.ok(root.startsWith(parent+sep)&&root.slice(parent.length+1).startsWith('harness-closure-'));await rm(root,{recursive:true,force:true});});
  const put=async(path,value)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),typeof value==='string'?value:JSON.stringify(value));};
  const roles={requirements:['REQ-01','AC-01'],architecture:['ARC-01'],functions:['FN-01','FN-02'],ui:['UI-01'],interfaces:['IF-01'],data:['DATA-01','DATA-02']};
  const index={schemaVersion:1,projectId:'sales',workloads:['rich-app'],documents:['requirements','architecture','functions','ui','interfaces','data','environments','runbooks','decisions','knowledge'].map(role=>({role,path:roles[role]?`docs/product/${role}.md`:null,reason:roles[role]?'':'synthetic out of scope'})),releases:[{id:'dev',featureIds:['FN-01','FN-02']}],relations:[{from:'UI-01',type:'uses',to:'FN-01',sourceRef:'UI-01'},{from:'FN-01',type:'uses',to:'IF-01',sourceRef:'FN-01'},{from:'IF-01',type:'uses',to:'DATA-01',sourceRef:'IF-01'},{from:'DATA-01',type:'refersTo',to:'DATA-02',sourceRef:'DATA-01'},{from:'FN-02',type:'uses',to:'DATA-02',sourceRef:'FN-02'}],taskLinks:[]};
  for(const [role,ids]of Object.entries(roles))await put(`docs/product/${role}.md`,ids.map(id=>`<!-- harness:item ${id} -->\n${id}: synthetic specification`).join('\n'));
  await put('work/project.json',index);await put('work/evidence/result.md','Synthetic evidence. NOT a real DB test.');await policyFixture(root);
  const evidence={path:'work/evidence/result.md',sha256:digest(await readFile(join(root,'work/evidence/result.md')))};
  const feature=id=>({id,consumer:'ui',writes:true,backend:'local-persistent',checks:[...FLOW_CHECKS,'write','persisted-readback'].map(id=>({id,status:'pass',reason:'synthetic observation',evidence:[evidence]}))});
  const c={schemaVersion:1,session:'S-1',stage:'integration',producer:{actor:'implementer',context:'implementation'},features:[feature('FN-01')],isolation:{testTarget:'test:8100',previewTarget:'preview:8101',processOwnership:'test only',dataOwnership:'test only',evidence},reviews:[]};
  const seal=()=>{const {reviews,...basis}=c;c.reviews=[{actor:'reviewer',context:'independent',independent:true,status:'pass',reviewedSha256:digest(JSON.stringify(basis)),features:c.features.map(f=>f.id),evidence}];};
  const check=async()=>{seal();await put('work/contract.json',c);return checkIntegration(root,'work/contract.json',{requireIntegrated:true,expectedRelease:'dev',expectedEnvironment:'local-persistent'});};
  const baseline=async(expected='none')=>{
    await put('work/project.json',index);
    const s=await captureProject(root,{actor:'designer',context:'design',expected_current:expected});
    for(const stage of ['requirements','design']){
      const ids=s.basis.definitions.filter(d=>stage!=='requirements'||d.role==='requirements').map(d=>d.id);
      const review={schemaVersion:1,kind:'project-stage-review',stage,snapshot:s.revision,producer:s.producer,reviewer:{actor:'design-reviewer',context:'design-review'},results:ids.map(id=>({id,verdict:'pass',reason:'synthetic independent check'})),evidence:[evidence]};
      let old='none';try{old=JSON.parse(await readFile(join(root,`work/project-state/stages/${stage}.json`),'utf8')).revision;}catch(e){if(e.code!=='ENOENT')throw e;}
      await put('work/review-input.json',review);await recordStageReview(root,{input:'work/review-input.json',expected_current:s.revision,expected_review:old});
    }
    return s;
  };
  const v2=async()=>{
    const s=await baseline();c.schemaVersion=2;c.scope={kind:'release',projectId:'sales',releaseId:'dev',snapshot:s.revision,environment:'local-persistent',generation:'seed-v1'};
    c.features.push(feature('FN-02'));
    c.resources=Object.entries(roles).filter(([r])=>['functions','ui','interfaces','data'].includes(r)).flatMap(([,ids])=>ids).map(id=>({id,backend:'local-persistent',generation:'seed-v1',evidence:[evidence]}));
    c.relations=index.relations.map(e=>({...e,status:'pass',reason:'synthetic referential consistency',evidence:[evidence]}));return s;
  };
  return {root,put,index,c,evidence,check,seal,v2,baseline};
}
test('an indexed project cannot certify a partial v1 feature list as integrated',async t=>{
  const c=await fixture(t);assert.equal((await c.check()).valid,false);
});
test('complete reviewed closure passes as records, not as live DB certification',async t=>{
  const c=await fixture(t);await c.v2();const r=await c.check();assert.equal(r.valid,true,JSON.stringify(r.findings));assert.equal(r.certifiesLiveExecution,false);
});
for(const [name,change]of [
  ['feature omitted',c=>c.features.pop()],['resource omitted',c=>c.resources.pop()],['extra resource',c=>c.resources.push({...c.resources[0],id:'DATA-99'})],
  ['duplicate resource',c=>c.resources.push({...c.resources[0]})],['fixture master',c=>c.resources.find(r=>r.id==='DATA-02').backend='fixture'],
  ['local evidence relabeled dev',c=>c.scope.environment='databricks-dev'],['data generation mismatch',c=>c.resources.at(-1).generation='old-seed'],
  ['feature environment mismatch',c=>c.features[0].backend='databricks-dev'],['missing relation',c=>c.relations.pop()],
  ['failed relation',c=>c.relations[0].status='fail'],['missing relation evidence',c=>c.relations[0].evidence=[]],
  ['missing resource evidence',c=>c.resources[0].evidence=[]],['unknown release',c=>c.scope.releaseId='unknown'],
  ['wrong project',c=>c.scope.projectId='other'],['wrong snapshot',c=>c.scope.snapshot='0'.repeat(64)],
  ['partial scope kind',c=>c.scope.kind='slice'],['unknown scope field',c=>c.scope.skip=true],
])test('closure refuses '+name+' even with a newly matching integration review',async t=>{
  const c=await fixture(t);await c.v2();change(c.c);assert.equal((await c.check()).valid,false);
});
test('design or release changes invalidate the old integrated claim',async t=>{
  const c=await fixture(t);await c.v2();c.index.releases[0].featureIds=['FN-01'];await c.put('work/project.json',c.index);assert.equal((await c.check()).valid,false);
});
test('no current independent design review cannot pass',async t=>{
  const c=await fixture(t);await c.v2();await rm(join(c.root,'work/project-state/stages/design.json'));assert.equal((await c.check()).valid,false);
});
test('cyclic data references and reverse UI usage are included without infinite traversal',async t=>{
  const c=await fixture(t);c.index.relations.push({from:'DATA-02',type:'refersTo',to:'DATA-01',sourceRef:'DATA-02'});await c.v2();assert.equal((await c.check()).valid,true);
});
test('indexed mock stays lightweight and cannot be promoted into integrated acceptance',async t=>{
  const c=await fixture(t);c.c.stage='mock';c.c.features[0].backend='fixture';c.c.features[0].checks=[];c.c.reviews=[];await c.put('work/mock.json',c.c);
  assert.equal((await checkIntegration(c.root,'work/mock.json')).valid,true);assert.equal((await checkIntegration(c.root,'work/mock.json',{requireIntegrated:true})).valid,false);
});
test('deleting index after migration cannot return to the v1 path',async t=>{
  const c=await fixture(t);await c.baseline();await rm(join(c.root,'work/project.json'));assert.equal((await c.check()).valid,false);
});
test('a small release cannot replace the release assigned to the task',async t=>{
  const c=await fixture(t);c.index.releases.push({id:'small',featureIds:['FN-01']});await c.v2();c.c.scope.releaseId='small';assert.equal((await c.check()).valid,false);
});
test('diagnostic scope does not supply an unspecified task target',async t=>{
  const c=await fixture(t);await c.v2();c.seal();await c.put('work/contract.json',c.c);
  const diagnostic=await checkIntegration(c.root,'work/contract.json');assert.equal(diagnostic.valid,true);assert.equal(diagnostic.coverage.scope.releaseId,'dev');
  assert.equal((await checkIntegration(c.root,'work/contract.json',{requireIntegrated:true})).valid,false);
});
test('even consistently relabeled dev evidence cannot fulfill a local task',async t=>{
  const c=await fixture(t);await c.v2();c.c.scope.environment='databricks-dev';c.c.features.forEach(f=>f.backend='databricks-dev');c.c.resources.forEach(r=>r.backend='databricks-dev');assert.equal((await c.check()).valid,false);
});

for(const mode of ['withdraw','replace','evidence'])test('rejects stage '+mode+' during final integration evidence read',async t=>{
  const c=await fixture(t);await c.v2();await c.put('work/evidence/integration-only.md','Synthetic integration-specific evidence.');
  const ref={path:'work/evidence/integration-only.md',sha256:digest(await readFile(join(c.root,'work/evidence/integration-only.md')))};
  for(const r of [...c.c.resources,...c.c.relations])r.evidence=[ref];c.seal();await c.put('work/contract.json',c.c);
  const result=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('./fixtures/integration-stage-race.mjs',import.meta.url)),c.root,mode],{encoding:'utf8'}));
  assert.equal(result.injected,true);assert.equal(result.result.valid,false);
});

test('v2 task receipt binds the release and environment through completion',async t=>{
  const c=await fixture(t);
  await c.put('docs/product/requirements.md','---\nstatus: accepted\n---\n<!-- harness:item REQ-01 -->\n商品保存の要件\n<!-- harness:item AC-01 -->\n## 受入条件\n- AC-01: 商品保存と再取得\n');
  await c.put('docs/product/architecture.md','<!-- harness:item ARC-01 -->\n## 保存設計\nAPI経由で永続化し別の読取で確認する\n');
  await c.put('work/sessions/S-1.md','---\nid: S-1\ntitle: synthetic\nstatus: active\nintent: build\nprovider: codex\nphase: verify\ngate_status: approved\nrequirement: docs/product/requirements.md\narchitecture: docs/product/architecture.md\n---\n');
  await c.v2();await c.check();
  let task=await createTask(c.root,{id:'APP-01',title:'保存の統合確認',session:'S-1',done_when:'AC-01 の保存と再取得',integration_contract:'work/contract.json',integration_release:'dev',integration_environment:'local-persistent'});
  for(const status of ['ready','running','verifying'])task=await updateTask(c.root,{id:task.id,status,expected_revision:task.revision,summary:status});
  const updated=await c.baseline(c.c.scope.snapshot);c.c.scope.snapshot=updated.revision;await c.check();
  for(const field of ['integration_release','integration_environment'])await assert.rejects(updateTask(c.root,{id:task.id,status:'running',expected_revision:task.revision,summary:'changed',[field]:field==='integration_release'?'small':'databricks-dev'}),/immutable|cannot|not allowed/i);
  const review=await taskProofCommand(c.root,'review-context',{id:task.id,design_heading:'保存設計',artifact:['work/evidence/result.md']});
  Object.assign(review,{status:'pass',independent:true,reviewer:'separate-reviewer',provider:'codex',reviewerContext:'task-review',results:[{id:'AC-01',status:'pass',evidence:['work/evidence/result.md']}]});
  assert.equal(review.scope.integrationRelease,'dev');assert.equal(review.scope.integrationEnvironment,'local-persistent');
  await c.put('work/reviews/task.json',review);
  const receipt=await taskProofCommand(c.root,'seal',{id:task.id,review:'work/reviews/task.json'});
  const done=await updateTask(c.root,{id:task.id,status:'done',expected_revision:task.revision,summary:'synthetic reviewed',evidence:'work/evidence/result.md',verifier_evidence:receipt.path});
  assert.equal(done.status,'done');
  await assert.rejects(validateTaskCompletion(c.root,{...done,integration_release:'small'}),/scope is stale/);
  await assert.rejects(validateTaskCompletion(c.root,{...done,integration_environment:'databricks-dev'}),/scope is stale/);
});
