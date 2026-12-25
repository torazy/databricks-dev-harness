import './helpers/real-node-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, readFile, writeFile, rm, rmdir, symlink } from 'node:fs/promises';
import { join, dirname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { initLoop, runLoopIteration, recordLoop } from '../tools/lib/loop.mjs';
import { sha256 } from '../tools/lib/shared.mjs';
import { reserveLoopBudget, verifyLoopBudget, DEFAULT_COPILOT_AI_CREDITS, MIN_COPILOT_AI_CREDITS } from '../tools/lib/loop-budget.mjs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const policyPath='work/budgets/headless-policy.json',ledgerPath='work/budgets/headless-reservations.json';
const success=()=>({ok:true,status:0,stdout:'synthetic',stderr:''});
const git=(_command,args)=>({...success(),stdout:{'rev-parse --is-inside-work-tree':'true','rev-parse --verify HEAD':'a'.repeat(40),'branch --show-current':'budget-test','status --porcelain':''}[args.join(' ')]});
async function fixture(t) {
  const parent=await realpath(tmpdir()),root=await mkdtemp(join(parent,'harness-budget-'));
  t.mock.method(console,'log',()=>{});
  t.after(async()=>{assert.ok(root.startsWith(parent+sep)&&root.slice(parent.length+1).startsWith('harness-budget-'));await rm(root,{recursive:true,force:true});});
  const put=async(path,value)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),typeof value==='string'?value:JSON.stringify(value));};
  const get=path=>readFile(join(root,path),'utf8').then(JSON.parse);
  await put('AGENTS.md','# Synthetic policy');await put('tools/agent-hook.mjs','// test');
  await put('harness.config.json',{loop:{maxIterations:3,maxWallMinutes:10,maxProcessMinutes:1,checks:[['fixture-check']]}});
  await put('work/evidence/budget.md','Synthetic human decision; no real spending approval.');
  const policy={schemaVersion:1,kind:'headless-budget',status:'approved',actor:'fixture-operator',limits:{usdMicros:1000000,creditMicros:30000000},evidence:[{path:'work/evidence/budget.md',sha256:sha256(await readFile(join(root,'work/evidence/budget.md')))}]};
  await put(policyPath,policy);
  let serial=0;
  const init=async(provider='claude',options={})=>{
    const session='S-'+ ++serial;await put(`work/sessions/${session}.md`,`---\nid: ${session}\nstatus: active\ngate_status: approved\nrequirement: unassigned\n---\n`);
    return initLoop(root,{session,provider,max_usd:1,...options},{run:git});
  };
  const run=(s,fn=success)=>runLoopIteration(root,{id:s.id,execute:true},{run:fn});
  return {root,put,get,policy,init,run};
}
test('separate sessions share the headless USD budget instead of resetting it',async t=>{
  const c=await fixture(t),first=await c.init();await c.run(first);
  const second=await c.init();let calls=0;
  await assert.rejects(c.run(second,()=>{calls++;return success();}),/Budget/);
  assert.equal(calls,0);
});
for(const provider of ['claude','copilot']) {
  test(`${provider}: reserve before invocation and keep full reservation after success`,async t=>{
    const c=await fixture(t),s=await c.init(provider);let observed;
    await c.run(s,async(command)=>{if(command===provider)observed=await c.get(ledgerPath);return success();});
    assert.equal(observed.reservations.length,1);assert.equal(observed.reservations[0].sessionId,s.sessionId);
    assert.deepEqual(await c.get(ledgerPath),observed);
  });
  test(`${provider}: failed or thrown calls never refund the reservation`,async t=>{
    for(const thrown of [false,true]) {
      const c=await fixture(t),s=await c.init(provider);
      await assert.rejects(c.run(s,()=>{if(thrown)throw new Error('synthetic crash');return {...success(),ok:false,status:1};}));
      const second=await c.init(provider);let calls=0;
      await assert.rejects(c.run(second,()=>{calls++;return success();}),/Budget/);assert.equal(calls,0);
      assert.equal((await c.get(ledgerPath)).reservations.length,1);
    }
  });
}
test('USD and credits have independent limits and are not converted',async t=>{
  const c=await fixture(t),a=await c.init('claude'),b=await c.init('copilot');await c.run(a);await c.run(b);
  const rows=(await c.get(ledgerPath)).reservations;assert.equal(rows.length,2);
  assert.equal(rows.reduce((n,r)=>n+r.usdMicros,0),1000000);assert.equal(rows.reduce((n,r)=>n+r.creditMicros,0),30000000);
});
test('copilot without an explicit cap reserves and sends the same default (30, the CLI minimum) and omits removed --no-remote',async t=>{
  assert.equal(DEFAULT_COPILOT_AI_CREDITS,30);assert.equal(MIN_COPILOT_AI_CREDITS,30);
  const c=await fixture(t),s=await c.init('copilot');let seen;
  await c.run(s,(command,args)=>{if(command==='copilot')seen=args;return success();});
  assert.ok(seen.includes(`--max-ai-credits=${DEFAULT_COPILOT_AI_CREDITS}`),seen.join(' '));
  assert.ok(!seen.includes('--no-remote')&&seen.includes('--no-remote-export'),seen.join(' '));
  const [row]=(await c.get(ledgerPath)).reservations;
  assert.equal(row.creditMicros,DEFAULT_COPILOT_AI_CREDITS*1000000);assert.equal(row.usdMicros,0);
});
// copilot の `-p` は GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true が無いと案件の hook を動かさない。loop も drive と同じく copilot の子にだけ足す。
const hooksEnvName='GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS';
const hooksEnvKeys=env=>Object.keys(env).filter(key=>key.toUpperCase()===hooksEnvName);
function isolateHooksEnv(t,seed){
  const saved=hooksEnvKeys(process.env).map(key=>[key,process.env[key]]);
  for(const [key] of saved)delete process.env[key];
  if(seed)process.env[seed.key]=seed.value;
  t.after(()=>{for(const key of hooksEnvKeys(process.env))delete process.env[key];for(const [key,value] of saved)process.env[key]=value;});
}
test('loop の copilot の子の環境に GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true が入り、大文字小文字違いの既存の値は置き換える',async t=>{
  isolateHooksEnv(t,{key:'github_copilot_prompt_mode_repo_hooks',value:'false'});
  const c=await fixture(t),s=await c.init('copilot');let seen;
  await c.run(s,(command,_args,options)=>{if(command==='copilot')seen=options.env;return success();});
  assert.ok(seen,'copilot が起動されていない');
  assert.deepEqual(hooksEnvKeys(seen),[hooksEnvName],'大文字小文字違いを残さない');
  assert.equal(seen[hooksEnvName],'true');
  assert.equal(seen.HARNESS_LOOP_ID,s.id);assert.equal(seen.HARNESS_SESSION_ID,s.sessionId);
});
test('loop の claude の子の環境には GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS を足さない',async t=>{
  isolateHooksEnv(t);
  const c=await fixture(t),s=await c.init('claude');let seen;
  await c.run(s,(command,_args,options)=>{if(command==='claude')seen=options.env;return success();});
  assert.ok(seen,'claude が起動されていない');
  assert.deepEqual(hooksEnvKeys(seen),[]);
  assert.equal(seen.HARNESS_LOOP_ID,s.id);assert.equal(seen.HARNESS_SESSION_ID,s.sessionId);
});
test('a second iteration uses the same reserved budget',async t=>{
  const c=await fixture(t),s=await c.init();await c.run(s);await recordLoop(c.root,{id:s.id,outcome:'progress',summary:'synthetic'});
  let calls=0;await assert.rejects(c.run(s,()=>{calls++;return success();}),/Budget/);assert.equal(calls,0);
});
test('simultaneous sessions cannot both spend the last available reservation',async t=>{
  const c=await fixture(t),a=await c.init(),b=await c.init();let calls=0;
  const run=command=>{if(command==='claude')calls++;return success();};
  const results=await Promise.allSettled([c.run(a,run),c.run(b,run)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(calls,1);
  assert.equal((await c.get(ledgerPath)).reservations.length,1);
});
for(const change of ['policy','evidence','delete-ledger','bad-ledger','missing-binding']) test('budget drift is refused before invocation: '+change,async t=>{
  const c=await fixture(t),s=await c.init();
  if(change==='policy'){c.policy.limits.usdMicros++;await c.put(policyPath,c.policy);}
  if(change==='evidence')await c.put('work/evidence/budget.md','changed');
  if(change==='delete-ledger')await rm(join(c.root,ledgerPath));
  if(change==='bad-ledger')await c.put(ledgerPath,'not json');
  if(change==='missing-binding'){delete s.budgetBinding;await c.put(`work/loops/${s.id}.json`,s);}
  let calls=0;await assert.rejects(c.run(s,()=>{calls++;return success();}),/Budget/);assert.equal(calls,0);
});
test('new initialization cannot silently recreate a lost ledger or replace its policy',async t=>{
  for(const change of ['delete','policy']) {
    const c=await fixture(t),s=await c.init();await c.run(s);
    if(change==='delete')await rm(join(c.root,ledgerPath));else {c.policy.limits.usdMicros++;await c.put(policyPath,c.policy);}
    await assert.rejects(c.init(),/Budget/);
  }
});
test('missing explicit Claude cap refuses invocation; no reservation is charged',async t=>{
  const c=await fixture(t),s=await c.init('claude',{max_usd:undefined});let calls=0;
  await assert.rejects(c.run(s,()=>{calls++;return success();}),/Budget/);assert.equal(calls,0);assert.equal((await c.get(ledgerPath)).reservations.length,0);
});
test('fractional reservation rounds up, never down',async t=>{
  const c=await fixture(t),s=await c.init('claude',{max_usd:0.0000001});await c.run(s);
  assert.equal((await c.get(ledgerPath)).reservations[0].usdMicros,1);
});
test('changing policy during provider invocation stops subsequent checks and retains reservation',async t=>{
  const c=await fixture(t),s=await c.init();let calls=0;
  await assert.rejects(c.run(s,async()=>{calls++;c.policy.actor='changed';await c.put(policyPath,c.policy);return success();}),/Budget/);
  assert.equal(calls,1);assert.equal((await c.get(ledgerPath)).reservations.length,1);
});
test('dry-run reserves nothing',async t=>{
  const c=await fixture(t),s=await c.init();await runLoopIteration(c.root,{id:s.id},{run:success});
  assert.equal((await c.get(ledgerPath)).reservations.length,0);
});
for(const [name,edit] of [
  ['negative',p=>p.limits.usdMicros=-1],['fractional',p=>p.limits.creditMicros=0.1],
  ['unsafe integer',p=>p.limits.usdMicros=Number.MAX_SAFE_INTEGER+1],['zero limits',p=>{p.limits.usdMicros=0;p.limits.creditMicros=0;}],
  ['unknown field',p=>p.skip=true],['no evidence',p=>p.evidence=[]],['empty actor',p=>p.actor=''],['unapproved',p=>p.status='pending'],
  ['duplicate evidence',p=>p.evidence.push({...p.evidence[0]})],['self reference',p=>p.evidence[0].path=policyPath],
  ['wrong hash',p=>p.evidence[0].sha256='0'.repeat(64)],['escape',p=>p.evidence[0].path='../outside.md'],
])test('invalid policy refuses initialization: '+name,async t=>{
  const c=await fixture(t);edit(c.policy);await c.put(policyPath,c.policy);await assert.rejects(c.init());
  await assert.rejects(readFile(join(c.root,ledgerPath)),e=>e.code==='ENOENT');
});
for(const kind of ['duplicate','over-limit','negative','wrong-provider','wrong-id','unknown'])test('invalid existing reservation refuses subsequent invocation: '+kind,async t=>{
  const c=await fixture(t),s=await c.init();await c.run(s);const next=await c.init(),ledger=await c.get(ledgerPath),r=ledger.reservations[0];
  if(kind==='duplicate')ledger.reservations.push({...r});if(kind==='over-limit')r.usdMicros=Number.MAX_SAFE_INTEGER;
  if(kind==='negative')r.usdMicros=-1;if(kind==='wrong-provider')r.provider='copilot';if(kind==='wrong-id')r.id='other';if(kind==='unknown')ledger.allow=true;
  await c.put(ledgerPath,ledger);let calls=0;await assert.rejects(c.run(next,()=>{calls++;return success();}),/Budget/);assert.equal(calls,0);
});
test('ledger loss during provider prevents checks; cancellation does not recreate it',async t=>{
  const c=await fixture(t),s=await c.init();let calls=0;
  await assert.rejects(c.run(s,async()=>{calls++;await rm(join(c.root,ledgerPath));return success();}),/Budget/);assert.equal(calls,1);
  await assert.rejects(c.init(),/Budget/);
});
test('deleting current reservation during a check prevents the next check',async t=>{
  const c=await fixture(t),s=await c.init();s.checks=[['one'],['two']];await c.put(`work/loops/${s.id}.json`,s);const calls=[];
  await assert.rejects(c.run(s,async command=>{calls.push(command);if(command==='one'){const l=await c.get(ledgerPath);l.reservations=[];await c.put(ledgerPath,l);}return success();}),/Budget/);
  assert.deepEqual(calls,['claude','one']);
});
test('same operation reservation cannot be reused for a second dispatch',async t=>{
  const c=await fixture(t),s=await c.init();const r=await reserveLoopBudget(c.root,s,1);
  await assert.rejects(reserveLoopBudget(c.root,s,1),/already reserved/);assert.equal((await c.get(ledgerPath)).reservations[0].id,r.id);
});
test('reservation missing on an already started iteration is not accepted',async t=>{
  const c=await fixture(t),s=await c.init();s.iterations=[{number:1}];await assert.rejects(verifyLoopBudget(c.root,s),/no reservation/);
});
test('a lock conflict does not dispatch or delete another writer lock',async t=>{
  const c=await fixture(t),s=await c.init();await c.put(ledgerPath+'.lock','fixture owner');let calls=0;
  await assert.rejects(c.run(s,()=>{calls++;return success();}),/Budget/);assert.equal(calls,0);
  assert.equal(await readFile(join(c.root,ledgerPath+'.lock'),'utf8'),'fixture owner');
});
test('failed reservation persistence prevents provider invocation and preserves ledger',async t=>{
  const c=await fixture(t),s=await c.init(),old=await readFile(join(c.root,ledgerPath),'utf8'),rename=fs.promises.rename;let calls=0;
  fs.promises.rename=async(from,to)=>{if(to===join(c.root,ledgerPath))throw new Error('synthetic write failure');return rename(from,to);};syncBuiltinESMExports();
  try{await assert.rejects(c.run(s,()=>{calls++;return success();}),/Budget/);}finally{fs.promises.rename=rename;syncBuiltinESMExports();}
  assert.equal(calls,0);assert.equal(await readFile(join(c.root,ledgerPath),'utf8'),old);
});
test('oversized and linked ledgers cannot be used for dispatch',async t=>{
  for(const mode of ['oversized','link']) {
    const c=await fixture(t),s=await c.init();
    if(mode==='oversized')await c.put(ledgerPath,' '.repeat(1024*1024+1));
    else {
      const raw=await readFile(join(c.root,ledgerPath),'utf8');await rm(join(c.root,ledgerPath));await rm(join(c.root,policyPath));
      await rmdir(join(c.root,'work/budgets'));await c.put('linked-budget/headless-policy.json',c.policy);await c.put('linked-budget/headless-reservations.json',raw);
      await symlink(join(c.root,'linked-budget'),join(c.root,'work/budgets'),process.platform==='win32'?'junction':'dir');
    }
    let calls=0;await assert.rejects(c.run(s,()=>{calls++;return success();}),/Budget/);assert.equal(calls,0);
  }
});
test('real execution prerequisite cannot omit budget even without a policy file',async t=>{
  const c=await fixture(t);await rm(join(c.root,policyPath));const s=await c.init();
  await assert.rejects(verifyLoopBudget(c.root,s,{required:true}),/bound shared budget/);
});
test('manual checks do not consume headless budget',async t=>{
  const c=await fixture(t),s=await c.init('manual');await c.run(s);assert.equal(s.budgetBinding,undefined);
  await assert.rejects(readFile(join(c.root,ledgerPath)),e=>e.code==='ENOENT');
});
// copilot は 30 未満を init で拒むので、30 の直上の 2 進の値（30.000000000000004）で同じ丸めを確かめる。
for(const [provider,limits,options] of [['claude',{usdMicros:75,creditMicros:75},{max_usd:0.00007500000000000001}],['copilot',{usdMicros:75,creditMicros:30000000},{max_ai_credits:30.000000000000004}]])test(`${provider}: decimal text sent to the provider is rounded conservatively despite binary multiplication`,async t=>{
  const c=await fixture(t);Object.assign(c.policy.limits,limits);await c.put(policyPath,c.policy);
  if(provider==='copilot')assert.equal(String(options.max_ai_credits),'30.000000000000004');
  const s=await c.init(provider,options);let calls=0;
  await assert.rejects(c.run(s,()=>{calls++;return success();}),/Budget/);assert.equal(calls,0);
});
test('loop init refuses --max-ai-credits below the Copilot CLI minimum (30) for copilot only and keeps 30 or more as given',async t=>{
  const c=await fixture(t);c.policy.limits.creditMicros=100000000;await c.put(policyPath,c.policy);
  for(const value of [12,'29',29.99,0.000075])await assert.rejects(c.init('copilot',{max_ai_credits:value}),/--max-ai-credits は 30 以上で指定してください（Copilot CLI の最小値）/,String(value));
  // claude はこの値を使わないので、30 未満でも今までどおり受け付ける。
  for(const value of [12,'29'])assert.equal((await c.init('claude',{max_ai_credits:value})).budgets.maxAiCredits,Number(value),`claude: ${value}`);
  for(const value of [30,'30',30.5,100]){const s=await c.init('copilot',{max_ai_credits:value});assert.equal(s.budgets.maxAiCredits,Number(value));}
  const s=await c.init('copilot',{max_ai_credits:45});let seen;
  await c.run(s,(command,args)=>{if(command==='copilot')seen=args;return success();});
  assert.ok(seen.includes('--max-ai-credits=45'),seen.join(' '));
});
for(const [cap,expected] of [[1e-7,1],[Number.MIN_VALUE,1],[0.000076,76],[1.25,1250000]])test(`exact decimal reservation ${cap}`,async t=>{
  const c=await fixture(t);c.policy.limits.usdMicros=2000000;await c.put(policyPath,c.policy);
  const s=await c.init('claude',{max_usd:cap});const r=await reserveLoopBudget(c.root,s,1);assert.equal(r.usdMicros,expected);
});
test('too large a provider cap is rejected without overflowing the ledger',async t=>{
  const c=await fixture(t);c.policy.limits.usdMicros=Number.MAX_SAFE_INTEGER;await c.put(policyPath,c.policy);
  const s=await c.init('claude',{max_usd:1e300});await assert.rejects(c.run(s),/Budget/);assert.equal((await c.get(ledgerPath)).reservations.length,0);
});
// loop の checks は config → 審判（work/verdict/<S>.json）→ 従来の既定 の順で決まり、出どころを checksSource に残す。
const noConfigChecks={loop:{maxIterations:3,maxWallMinutes:10,maxProcessMinutes:1}};
test('審判のある session の loop は checks が verdict run の 1 本で checksSource が verdict になる',async t=>{
  const c=await fixture(t);await c.put('harness.config.json',noConfigChecks);await c.put('work/verdict/S-1.json',{schemaVersion:1,sessionId:'S-1'});
  const s=await c.init('manual');
  assert.equal(s.sessionId,'S-1');
  assert.deepEqual(s.checks,[['node','tools/harness.mjs','verdict','run','--session','S-1']]);assert.equal(s.checksSource,'verdict');
  const saved=await c.get(`work/loops/${s.id}.json`);assert.deepEqual(saved.checks,s.checks);assert.equal(saved.checksSource,'verdict');
});
test('審判の無い session の loop は従来の既定の checks で checksSource が default になる',async t=>{
  const c=await fixture(t);await c.put('harness.config.json',noConfigChecks);await c.put('work/verdict/S-other.json',{schemaVersion:1,sessionId:'S-other'});
  const s=await c.init('manual');
  assert.deepEqual(s.checks,[['npm','run','harness:check'],['npm','run','test:harness']]);assert.equal(s.checksSource,'default');
  assert.equal((await c.get(`work/loops/${s.id}.json`)).checksSource,'default');
});
test('config に loop.checks があれば審判のある session でも config が優先され checksSource が config になる',async t=>{
  const c=await fixture(t);await c.put('work/verdict/S-1.json',{schemaVersion:1,sessionId:'S-1'});
  const s=await c.init('manual');
  assert.deepEqual(s.checks,[['fixture-check']]);assert.equal(s.checksSource,'config');
});
test('checksSource の無い旧い loop の記録も schema を通り、未知の checksSource は拒否される',async()=>{
  const {validateSchema}=await import('../tools/lib/schema.mjs');
  const schema=JSON.parse(await readFile(new URL('../harness/schemas/loop.schema.json',import.meta.url),'utf8'));
  const now=new Date().toISOString();
  const legacy={schemaVersion:1,id:'L-1',sessionId:'S-1',status:'active',phase:'implement',budgets:{maxIterations:1,maxWallMinutes:1,maxProcessMinutes:1},iterations:[],createdAt:now,updatedAt:now};
  assert.deepEqual(validateSchema(schema,legacy),[]);
  for(const source of ['verdict','config','default'])assert.deepEqual(validateSchema(schema,{...legacy,checksSource:source}),[]);
  assert.notDeepEqual(validateSchema(schema,{...legacy,checksSource:'other'}),[]);
});
async function completion(t){
  const c=await fixture(t);await c.put('docs/product/requirement.md','---\nstatus: accepted\n---\n- AC-01: synthetic result\n');
  const s=await c.init();s.requirement={path:'docs/product/requirement.md',sha256:sha256(await readFile(join(c.root,'docs/product/requirement.md')))};
  await c.put(`work/sessions/${s.sessionId}.md`,`---\nid: ${s.sessionId}\nstatus: active\ngate_status: approved\nrequirement: ${s.requirement.path}\n---\n`);
  await c.put(`work/loops/${s.id}.json`,s);await c.put('work/evidence/result.md','Synthetic result');
  const proof='work/reviews/receipt.json';await c.put(proof,{schemaVersion:1,sessionId:s.sessionId,requirement:s.requirement.path,status:'pass',policyHash:s.policyHash,reviewer:'fixture-reviewer',independent:true,provider:'copilot',acceptance:[{id:'AC-01',status:'pass',evidence:['work/evidence/result.md']}],artifactHashes:{'work/evidence/result.md':sha256(await readFile(join(c.root,'work/evidence/result.md'))),[s.requirement.path]:s.requirement.sha256}});
  await c.run(s);return {...c,s,proof,complete:()=>recordLoop(c.root,{id:s.id,outcome:'achieved',evidence:['work/evidence/result.md'],verifier_evidence:proof})};
}
test('valid reservation and independent evidence allow completion without releasing the reservation',async t=>{
  const c=await completion(t),before=await c.get(ledgerPath);await c.complete();assert.deepEqual(await c.get(ledgerPath),before);
  assert.equal((await c.get(`work/loops/${c.s.id}.json`)).status,'achieved');
});
test('reservation removal during receipt validation cannot save achieved',async t=>{
  const c=await completion(t),original=fs.promises.readFile;
  fs.promises.readFile=async(path,...args)=>{const result=await original(path,...args);if(path===join(c.root,c.proof)){const l=await c.get(ledgerPath);l.reservations=[];await c.put(ledgerPath,l);}return result;};syncBuiltinESMExports();
  try{await assert.rejects(c.complete(),/Budget/);}finally{fs.promises.readFile=original;syncBuiltinESMExports();}
  const state=await c.get(`work/loops/${c.s.id}.json`);assert.equal(state.status,'blocked');assert.equal(state.iterations[0].finishedAt,null);
});
