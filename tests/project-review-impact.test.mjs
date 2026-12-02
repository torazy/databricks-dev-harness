import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewImpact } from '../tools/lib/project-review-impact.mjs';
function basis(){return {schemaVersion:3,projectId:'project',definitions:[{id:'FN-01',role:'functions',path:'functions.md'},{id:'FN-02',role:'functions',path:'functions.md'},{id:'DATA-01',role:'data',path:'data.md'},{id:'KNOW-01',role:'knowledge',path:'knowledge.md'},{id:'PLAN-01',role:'plans',path:'plan.md'}],documentHashes:{'functions.md':'fn','data.md':'data','knowledge.md':'knowledge','plan.md':'plan'},relations:[{from:'FN-01',type:'uses',to:'DATA-01',sourceRef:'KNOW-01'}],policy:{path:'AGENTS.md',sha256:'policy'},policyClosure:{same:true},workloads:['api'],taskScopes:[],taskLinks:[],releases:[{id:'dev',featureIds:['FN-01','FN-02']}]};}
test('shared heading or reference-link change invalidates every definition in the document',()=>{const a=basis(),b=structuredClone(a);b.documentHashes['functions.md']='changed common unit';assert.deepEqual(reviewImpact(a,b).affectedIds,['FN-01','FN-02']);});
test('sourceRef text changes propagate to both relation endpoints',()=>{const a=basis(),b=structuredClone(a);b.documentHashes['knowledge.md']='corrected';assert.deepEqual(reviewImpact(a,b).affectedIds,['DATA-01','FN-01','KNOW-01']);});
test('removed edges and reduced releases are not invisible changes',()=>{const a=basis(),b=structuredClone(a);b.relations=[];assert.ok(reviewImpact(a,b).affectedIds.includes('FN-01'));b.releases[0].featureIds=['FN-01'];assert.ok(reviewImpact(a,b).affectedIds.includes('FN-02'));assert.ok(reviewImpact(a,b).affectedIds.includes('PLAN-01'));});
test('policy and legacy changes require fresh review',()=>{const a=basis(),b=structuredClone(a);b.policyClosure={changed:true};assert.equal(reviewImpact(a,b).affectedIds.length,b.definitions.length);a.schemaVersion=2;assert.equal(reviewImpact(a,basis()).affectedIds.length,b.definitions.length);});

for(const key of ['releases','taskLinks'])test(`${key} changes invalidate only changed rows and plans`,()=>{
  const a=basis(),identity=key==='releases'?'id':'taskId',targets=key==='releases'?'featureIds':'designIds';
  a[key]=[{[identity]:'one',[targets]:['FN-01']},{[identity]:'two',[targets]:['FN-02']}];
  const b=structuredClone(a);b[key][0][targets].push('DATA-01');
  assert.deepEqual(reviewImpact(a,b).affectedIds,['DATA-01','FN-01','PLAN-01']);
  b[key].shift();assert.deepEqual(reviewImpact(a,b).affectedIds,['FN-01','PLAN-01']);
});

test('independent file addition and removal in an existing role preserve unrelated review',()=>{
  const a=basis();a.documentDecisions=[{role:'functions',path:'functions.md',reason:''}];
  const b=structuredClone(a);b.documentDecisions.push({role:'functions',path:'independent.md',reason:''});
  b.definitions.push({id:'FN-03',role:'functions',path:'independent.md'});b.documentHashes['independent.md']='new';
  assert.deepEqual(reviewImpact(a,b).affectedIds,['FN-03']);
  assert.deepEqual(reviewImpact(b,a).affectedIds,[]);
  b.relations.push({from:'FN-01',type:'uses',to:'FN-03',sourceRef:'KNOW-01'});
  assert.deepEqual(reviewImpact(a,b).affectedIds,['FN-01','FN-03','KNOW-01','DATA-01'].sort());
});

test('role applicability, omission reason and retained document reason changes remain global',()=>{
  const a=basis();a.documentDecisions=[{role:'functions',path:'functions.md',reason:''},{role:'ui',path:null,reason:'API only'}];
  for(const mutate of [b=>{b.documentDecisions[1].reason='No UI yet';},b=>{b.documentDecisions[1]={role:'ui',path:'ui.md',reason:''};},b=>{b.documentDecisions[0].reason='New shared assumption';}]){
    const b=structuredClone(a);mutate(b);assert.deepEqual(reviewImpact(a,b).affectedIds,b.definitions.map(d=>d.id).sort());
  }
  const b=structuredClone(a);b.documentDecisions.reverse();assert.deepEqual(reviewImpact(a,b).affectedIds,[]);
});
