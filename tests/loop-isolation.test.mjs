import './helpers/real-node-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, readFile, writeFile, rm, readdir, symlink, cp } from 'node:fs/promises';
import { join, dirname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { initLoop, runLoopIteration, recordLoop } from '../tools/lib/loop.mjs';
import { sha256 } from '../tools/lib/shared.mjs';
import { captureLoopIsolation, verifyLoopIsolation } from '../tools/lib/loop-isolation.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const success=()=>({ok:true,status:0,stdout:'synthetic result',stderr:''});
const fakeGit=(_command,args)=>({...success(),stdout:{
  'rev-parse --is-inside-work-tree':'true','rev-parse --verify HEAD':'a'.repeat(40),
  'branch --show-current':'isolation-fixture','status --porcelain':'',
}[args.join(' ')]});
async function fixture(t,provider='claude') {
  const parent=await realpath(tmpdir()),root=await mkdtemp(join(parent,'harness-isolation-'));
  t.mock.method(console,'log',()=>{});
  t.after(async()=>{assert.ok(root.startsWith(parent+sep));assert.match(root.slice(parent.length+1),/^harness-isolation-/);await rm(root,{recursive:true,force:true});});
  const put=async(path,value)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),typeof value==='string'?value:JSON.stringify(value));};
  await put('AGENTS.md','# Synthetic policy\n'); await put('tools/agent-hook.mjs','// synthetic\n');
  await put('harness.config.json',{loop:{maxIterations:3,maxWallMinutes:10,maxProcessMinutes:1,checks:[['fixture-check']]}});
  await put('work/sessions/S-1.md','---\nid: S-1\nstatus: active\ngate_status: approved\nrequirement: docs/product/req.md\n---\n');
  await put('docs/product/req.md','---\nstatus: accepted\n---\n- AC-01: Synthetic behavior\n');
  await put('work/evidence/environment.md','Synthetic development isolation assessment. No live environment claimed.');
  const ref='work/evidence/isolation.json', now=Date.now();
  const proof={schemaVersion:1,kind:'loop-isolation',sessionId:'S-1',provider,branch:'isolation-fixture',status:'approved',credentialScope:'development-only',sandbox:'synthetic isolated sandbox',actor:'independent-operator',issuedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+3600000).toISOString(),evidence:[{path:'work/evidence/environment.md',sha256:sha256(await readFile(join(root,'work/evidence/environment.md')))}]};
  await put(ref,proof);
  const init=(options={})=>initLoop(root,{session:'S-1',provider,verifier_provider:provider==='claude'?'copilot':'claude',isolation_evidence:ref,...options},{run:fakeGit});
  return {root,put,ref,proof,init};
}
test('changing approved isolation bytes after init starts no provider',async t=>{
  const c=await fixture(t),s=await c.init(); c.proof.sandbox='different isolated sandbox';await c.put(c.ref,c.proof);
  let calls=0;
  await assert.rejects(runLoopIteration(c.root,{id:s.id,execute:true},{run:()=>{calls++;return success();}}),/Isolation/i);
  assert.equal(calls,0);
});
const load=(c,s)=>readFile(join(c.root,`work/loops/${s.id}.json`),'utf8').then(JSON.parse);
for(const provider of ['claude','copilot']) {
  test(`${provider}: bound isolation executes synthetic provider and checks with unchanged evidence`,async t=>{
    const c=await fixture(t,provider),s=await c.init(),calls=[];
    assert.equal(s.isolationBinding.sha256,sha256(await readFile(join(c.root,c.ref))));
    await runLoopIteration(c.root,{id:s.id,execute:true},{git:()=>s.isolation.branch,run:(command)=>{calls.push(command);return success();}});
    assert.deepEqual(calls,[provider,'fixture-check']); assert.equal((await load(c,s)).status,'active');
  });
  for(const change of ['evidence','branch','expiry']) test(`${provider}: ${change} changes during provider execution prevent checks and preserve unfinished attempt`,async t=>{
    const c=await fixture(t,provider),s=await c.init(); let calls=0,branch=s.isolation.branch;
    const now=Date.now; let shifted=0;t.mock.method(Date,'now',()=>now()+shifted);
    const run=async()=>{calls++;
      if(change==='evidence') await c.put('work/evidence/environment.md','changed evidence');
      else if(change==='branch') branch='different-branch';
      else shifted=3600001;
      return success();
    };
    await assert.rejects(runLoopIteration(c.root,{id:s.id,execute:true},{run,git:()=>branch}),/Isolation/);
    assert.equal(calls,1);const saved=await load(c,s);assert.equal(saved.status,'blocked');assert.equal(saved.iterations[0].finishedAt,null);
    assert.equal(saved.iterations[0].checks.length,0);
  });
  test(`${provider}: remaining isolation lifetime bounds every child-process timeout`,async t=>{
    const c=await fixture(t,provider);c.proof.expiresAt=new Date(Date.now()+5000).toISOString();await c.put(c.ref,c.proof);
    const s=await c.init(),timeouts=[];
    await runLoopIteration(c.root,{id:s.id,execute:true},{run:(_command,_args,options)=>{timeouts.push(options.timeout);return success();}});
    assert.equal(timeouts.length,2);timeouts.forEach(n=>assert.ok(n>0&&n<=5000));
  });
}
for(const [label,change] of [
  ['other session',p=>p.sessionId='S-2'],['other provider',p=>p.provider='copilot'],['other branch',p=>p.branch='main'],
  ['unapproved',p=>p.status='pending'],['production',p=>p.credentialScope='production'],['empty actor',p=>p.actor=''],
  ['unknown field',p=>p.force=true],['old schema',p=>delete p.kind],['no evidence',p=>p.evidence=[]],
  ['duplicate evidence',p=>p.evidence.push({...p.evidence[0]})],['self evidence',p=>p.evidence[0].path='work/evidence/isolation.json'],
  ['escape',p=>p.evidence[0].path='../outside.md'],['hash mismatch',p=>p.evidence[0].sha256='0'.repeat(64)],
  ['invalid calendar',p=>p.expiresAt='2026-02-30T00:00:00Z'],['invalid zone',p=>p.expiresAt='2026-10-01T00:00:00+09:00'],
  ['excessive window',p=>p.expiresAt=new Date(Date.now()+31*86400000).toISOString()],
  ['future',p=>{p.issuedAt=new Date(Date.now()+100000).toISOString();}],
  ['expired',p=>{p.issuedAt=new Date(Date.now()-20000).toISOString();p.expiresAt=new Date(Date.now()-10000).toISOString();}],
]) test('invalid isolation cannot initialize a loop: '+label,async t=>{
  const c=await fixture(t);change(c.proof);await c.put(c.ref,c.proof);await assert.rejects(c.init());
  await assert.rejects(readdir(join(c.root,'work/loops')),e=>e.code==='ENOENT');
});
test('manual cannot advertise headless isolation; no-proof manual still works',async t=>{
  const c=await fixture(t);await assert.rejects(c.init({provider:'manual'}),/manual/);
  const s=await c.init({provider:'manual',isolation_evidence:undefined});assert.equal(s.isolationEvidence,null);
});
test('path substitution and old unbound evidence cannot start a provider',async t=>{
  for(const change of ['path','legacy']) {
    const c=await fixture(t),s=await c.init();
    if(change==='path') {await c.put('work/evidence/copied.json',c.proof);s.isolationEvidence='work/evidence/copied.json';}
    else delete s.isolationBinding;
    await c.put(`work/loops/${s.id}.json`,s);let calls=0;
    await assert.rejects(runLoopIteration(c.root,{id:s.id,execute:true},{run:()=>{calls++;return success();}}),/Isolation/);
    assert.equal(calls,0);
  }
});
test('expiry is checked after evidence reads, including the second uncached pass',async t=>{
  const c=await fixture(t),s=await c.init();let reads=0;
  await assert.rejects(verifyLoopIsolation(c.root,s,{now:()=>++reads===1?Date.parse(c.proof.issuedAt)+1:Date.parse(c.proof.expiresAt)}),/expired/);
  assert.equal(reads,2);
  reads=0;
  await assert.rejects(captureLoopIsolation(c.root,s,{now:()=>++reads===1?Date.parse(c.proof.issuedAt)+1:Date.parse(c.proof.expiresAt)}),/expired/);
});
test('changed evidence before the first provider call is blocked',async t=>{
  const c=await fixture(t),s=await c.init();await c.put('work/evidence/environment.md','not the original proof');let calls=0;
  await assert.rejects(runLoopIteration(c.root,{id:s.id,execute:true},{run:()=>{calls++;return success();}}),/Isolation/);assert.equal(calls,0);
});
test('linked evidence directory is refused',async t=>{
  const c=await fixture(t);await c.put('external/proof.md','external');
  try {await symlink(join(c.root,'external'),join(c.root,'work/linked'),process.platform==='win32'?'junction':'dir');}
  catch(e){if(['EPERM','EACCES'].includes(e.code)){t.skip('symlink privilege unavailable');return;}throw e;}
  c.proof.evidence[0]={path:'work/linked/proof.md',sha256:sha256('external')};await c.put(c.ref,c.proof);
  await assert.rejects(c.init(),/link/);
});
test('oversized evidence is not read as valid isolation',async t=>{
  const c=await fixture(t),data='x'.repeat(1024*1024+1);await c.put('work/evidence/environment.md',data);
  c.proof.evidence[0].sha256=sha256(data);await c.put(c.ref,c.proof);await assert.rejects(c.init(),/byte limit/);
});
test('real CLI rejects old unbound headless state before provider dispatch',async t=>{
  const c=await fixture(t),s=await c.init();delete s.isolationBinding;await c.put(`work/loops/${s.id}.json`,s);
  await cp(fileURLToPath(new URL('../tools',import.meta.url)),join(c.root,'tools'),{recursive:true});
  // CLI copy changes policy: refresh the test-owned fixture policy, not a real loop.
  const {policyHash}=await import('../tools/lib/policy.mjs');s.policyHash=await policyHash(c.root);await c.put(`work/loops/${s.id}.json`,s);
  const run=spawnSync(process.execPath,[join(c.root,'tools/harness.mjs'),'loop','run','--id',s.id,'--execute'],{cwd:c.root,encoding:'utf8'});
  assert.notEqual(run.status,0);assert.match(run.stderr,/Isolation/);assert.equal((await load(c,s)).iterations.length,0);
});
async function completionFixture(t) {
  const c=await fixture(t),s=await c.init();
  const git=spawnSync('git',['init','--initial-branch=isolation-fixture'],{cwd:c.root,encoding:'utf8'});assert.equal(git.status,0,git.stderr);
  await c.put('work/evidence/result.md','Synthetic AC-01 verification');
  const proof='work/reviews/result.json';
  await c.put(proof,{schemaVersion:1,sessionId:s.sessionId,requirement:s.requirement.path,status:'pass',policyHash:s.policyHash,
    reviewer:'independent-fixture-reviewer',independent:true,provider:'copilot',acceptance:[{id:'AC-01',status:'pass',evidence:['work/evidence/result.md']}],
    artifactHashes:{'work/evidence/result.md':sha256(await readFile(join(c.root,'work/evidence/result.md'))),[s.requirement.path]:s.requirement.sha256}});
  await runLoopIteration(c.root,{id:s.id,execute:true},{run:success});
  const complete=()=>recordLoop(c.root,{id:s.id,outcome:'achieved',summary:'Synthetic acceptance',evidence:['work/evidence/result.md'],verifier_evidence:proof});
  return {...c,s,complete,receipt:proof};
}
test('current isolation and independent receipt permit completion without changing evidence',async t=>{
  const c=await completionFixture(t);await c.complete();assert.equal((await load(c,c.s)).status,'achieved');
});
test('expiry during acceptance receipt read cannot save achieved or mark the attempt finished',async t=>{
  const c=await completionFixture(t),original=fs.promises.readFile,now=Date.now;let expired=false;
  const expiry=Date.parse(c.proof.expiresAt);
  t.mock.method(Date,'now',()=>expired?expiry:now());
  try {
    fs.promises.readFile=async function(path,...args) {
      const result=await original.call(this,path,...args);
      if(String(path).replaceAll('\\','/').endsWith('/work/reviews/result.json')) expired=true;
      return result;
    };
    syncBuiltinESMExports();await assert.rejects(c.complete(),/Isolation/);
  } finally {fs.promises.readFile=original;syncBuiltinESMExports();}
  assert.equal(expired,true);const saved=await load(c,c.s);assert.equal(saved.status,'blocked');
  assert.equal(saved.iterations[0].finishedAt,null);assert.notEqual(saved.iterations[0].outcome,'achieved');
});
test('same-length record replacement between uncached capture passes is rejected',async t=>{
  const c=await fixture(t),s=await c.init(),original=fs.promises.open;let reads=0;
  try {
    fs.promises.open=async function(path,...args) {
      if(String(path).replaceAll('\\','/').endsWith('/work/evidence/isolation.json')&&++reads===2) {
        c.proof.sandbox=c.proof.sandbox.replace('synthetic','Synthetic');await c.put(c.ref,c.proof);
      }
      return original.call(this,path,...args);
    };
    syncBuiltinESMExports();await assert.rejects(captureLoopIsolation(c.root,s),/changed during capture/);
  } finally {fs.promises.open=original;syncBuiltinESMExports();}
  assert.equal(reads,2);
});
test('evidence change during a check prevents the next check',async t=>{
  const c=await fixture(t);await c.put('harness.config.json',{loop:{maxIterations:3,maxWallMinutes:10,maxProcessMinutes:1,checks:[['fixture-check-one'],['fixture-check-two']]}});
  const s=await c.init(),calls=[];
  await assert.rejects(runLoopIteration(c.root,{id:s.id,execute:true},{run:async(command)=>{
    calls.push(command);if(command==='fixture-check-one') await c.put('work/evidence/environment.md','changed');return success();
  }}),/Isolation/);
  assert.deepEqual(calls,['claude','fixture-check-one']);const saved=await load(c,s);
  assert.equal(saved.status,'blocked');assert.equal(saved.iterations[0].finishedAt,null);assert.equal(saved.iterations[0].checks.length,1);
});
