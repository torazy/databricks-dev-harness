// Candidate lifecycle records. Never an execution permission or product receipt.
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { inspectProject } from './project-index.mjs';
import { reader, digest } from './delivery-assurance.mjs';
import { atomicWrite, assertNoSecrets, unlinkWithRetry } from './shared.mjs';
import { capturePolicyClosure, validatePolicyClosure } from './project-policy.mjs';
import { reviewImpact } from './project-review-impact.mjs';
import { hashArtifacts } from './artifact-hashes.mjs';

const BASE='work/project-state';
const POINTER=BASE+'/current.json';
const STAGES=['requirements','design'];
const HASH=/^[a-f0-9]{64}$/;
const json=value=>JSON.stringify(value,null,2)+'\n';
function need(value,message) { if(!value) throw new Error(message); }
function exact(value,keys,label) { need(value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k)),label+': unknown or missing fields'); }
function revision(value,label='revision') { need(typeof value==='string' && HASH.test(value),'Invalid '+label); }
function expected(value,label) { need(value==='none'||typeof value==='string'&&HASH.test(value),'Explicit '+label+' required (hash or none)'); }
function stageName(stage) { need(STAGES.includes(stage),'Unsupported stage'); }
function same(a,b) { return JSON.stringify(a)===JSON.stringify(b); }
function identity(value) {
  exact(value,['actor','context'],'identity');
  for(const v of Object.values(value)) need(typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,191}$/.test(v),'Invalid actor/context');
}
function artifact(ref) { exact(ref,['path','sha256'],'artifact'); need(typeof ref.path==='string','Invalid artifact path'); revision(ref.sha256,'artifact hash'); }
async function stateReader(root) { return reader(root,{fileLimit:8*1024*1024,totalLimit:32*1024*1024,maxFiles:512}); }
async function optional(root,path) {
  try { return JSON.parse((await (await stateReader(root))(path)).toString('utf8')); }
  catch(error) { if(error.code==='ENOENT') return null; throw error; }
}
async function pointer(root,path) {
  const p=await optional(root,path); if(p===null) return null;
  exact(p,['schemaVersion','revision'],'pointer'); need(p.schemaVersion===1,'Unsupported pointer schema'); revision(p.revision); return p.revision;
}
function unpack(record,kind) {
  need(record && typeof record==='object','Invalid immutable record');
  const {revision:hash,...payload}=record; revision(hash);
  need(payload.kind===kind && payload.schemaVersion===1,'Unsupported immutable record kind/schema');
  need(digest(JSON.stringify(payload))===hash,'Immutable record hash mismatch'); return payload;
}
async function snapshotAt(root,id) {
  revision(id); const record=await optional(root,BASE+'/snapshots/'+id+'.json');
  need(record,'Missing immutable snapshot');
  const payload=unpack(record,'project-snapshot');
  exact(payload,['schemaVersion','kind','projectId','producer','parents','basis','createdAt'],'snapshot');
  identity(record.producer);
  need(record.revision===id,'Snapshot path/hash mismatch');
  need(Array.isArray(record.parents)&&record.parents.length<=1,'Invalid snapshot parents'); record.parents.forEach(p=>revision(p));
  const b=record.basis;
  exact(b,['schemaVersion','projectId','indexPath','indexHash','documentHashes','definitions','relations','releases','workloads','policy','capabilityRef',...(b.schemaVersion>=2?['policyClosure']:[]),...(b.schemaVersion===3?['taskScopes','taskLinks','documentDecisions']:[])],'snapshot basis');
  need([1,2,3].includes(b.schemaVersion)&&record.projectId===b.projectId,'Snapshot project/schema mismatch');
  if(b.schemaVersion>=2) validatePolicyClosure(b.policyClosure);
  if(b.schemaVersion===3)need(Array.isArray(b.taskScopes)&&Array.isArray(b.taskLinks)&&Array.isArray(b.documentDecisions),'Invalid task planning scope');
  need(Array.isArray(b.definitions)&&Array.isArray(b.relations)&&Array.isArray(b.releases)&&Array.isArray(b.workloads),'Invalid snapshot inventory');
  need(b.documentHashes&&typeof b.documentHashes==='object'&&!Array.isArray(b.documentHashes),'Invalid document hashes');
  revision(b.indexHash); Object.values(b.documentHashes).forEach(h=>revision(h)); artifact(b.policy);
  need(b.capabilityRef===null,'Unsupported capability reference');
  return record;
}
async function currentSnapshot(root) { const id=await pointer(root,POINTER); return id? snapshotAt(root,id):null; }

async function sourceBasis(root,indexPath,policyPath,version=3) {
  const report=await inspectProject(root,{indexPath});
  const policyBytes=await (await reader(root))(policyPath);
  const documentHashes=Object.fromEntries(report.documents.filter(d=>d.path!==null).map(d=>[d.path,report.artifactHashes[d.path]]).sort(([a],[b])=>a.localeCompare(b)));
  return {schemaVersion:version,projectId:report.projectId,indexPath,indexHash:report.artifactHashes[indexPath],documentHashes,
    definitions:report.inventory.definitions,relations:report.relations,releases:report.releases,workloads:report.workloads,
    policy:{path:policyPath,sha256:digest(policyBytes)},capabilityRef:null,
    ...(version>=2?{policyClosure:await capturePolicyClosure(root)}:{}),
    ...(version===3?{taskScopes:report.taskScopes,taskLinks:report.taskLinks,documentDecisions:report.documents}:{})};
}
async function freshBasis(root,indexPath,policyPath,version=3) {
  const first=await sourceBasis(root,indexPath,policyPath,version), second=await sourceBasis(root,indexPath,policyPath,version);
  need(same(first,second),'Source changed during capture'); return first;
}

// Local cooperative-writer lock only. An unexpected leftover lock is never removed.
async function withWriter(root,action) {
  await reader(root); // validates root ancestry before creating anything
  for(const relative of ['work',BASE,BASE+'/snapshots',BASE+'/reviews',BASE+'/stages']) {
    const path=join(root,relative);
    try { await mkdir(path); } catch(error) { if(error.code!=='EEXIST') throw error; }
    const stat=await lstat(path); need(stat.isDirectory()&&!stat.isSymbolicLink(),'Unsafe state directory/link');
  }
  const lock=join(root,BASE,'writer.lock'); let handle;
  try { handle=await open(lock,'wx'); }
  catch(error) { if(error.code==='EEXIST') throw new Error('Project writer lock exists; inspect owner before recovery'); throw error; }
  try { await handle.writeFile(json({pid:process.pid,createdAt:new Date().toISOString()})); return await action(); }
  // lock の後片付けは Windows の一時的な使用中を待つ。既に無ければ成功。
  finally { await handle.close(); try { await unlinkWithRetry(lock); } catch(error) { if(error.code!=='ENOENT') throw error; } }
}
async function immutable(root,folder,payload) {
  const hash=digest(JSON.stringify(payload)), record={...payload,revision:hash};
  const path=BASE+'/'+folder+'/'+hash+'.json', bytes=json(record);
  need(Buffer.byteLength(bytes)<=8*1024*1024,'Immutable record exceeds byte limit'); assertNoSecrets(bytes);
  let handle;
  try { handle=await open(join(root,path),'wx'); }
  catch(error) {
    if(error.code!=='EEXIST') throw error;
    need(same(await optional(root,path),record),'Existing immutable record differs');
    return {record,path};
  }
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  return {record,path};
}

export async function captureProject(root,options={}) {
  options={...options,policy:options.policy??'AGENTS.md'};
  expected(options.expected_current,'expected-current'); need(typeof options.policy==='string','Policy path required');
  const producer={actor:options.actor,context:options.context}; identity(producer);
  const indexPath=options.index??'work/project.json';
  // Validate all input before creating the record store.
  await freshBasis(root,indexPath,options.policy);
  return withWriter(root,async()=>{
    const current=await currentSnapshot(root);
    need((current?.revision??'none')===options.expected_current,'Current revision mismatch');
    const basis=await freshBasis(root,indexPath,options.policy);
    if(current) need(current.projectId===basis.projectId && current.basis.indexPath===indexPath,'Project identity/index cannot change in existing store');
    if(current&&same(current.basis,basis)&&same(current.producer,producer)) return {...current,path:BASE+'/snapshots/'+current.revision+'.json'};
    const saved=await immutable(root,'snapshots',{schemaVersion:1,kind:'project-snapshot',projectId:basis.projectId,
      producer,parents:current?[current.revision]:[],basis,createdAt:new Date().toISOString()});
    need(same(basis,await freshBasis(root,indexPath,options.policy)),'Source changed before promotion; previous pointer retained');
    need((await pointer(root,POINTER)??'none')===options.expected_current,'Current revision changed before promotion');
    await atomicWrite(join(root,POINTER),json({schemaVersion:1,revision:saved.record.revision}));
    return {...saved.record,path:saved.path};
  });
}

export async function projectBaseline(root) {
  const snapshot=await currentSnapshot(root);
  if(!snapshot) return {status:'needs-review',reasonCodes:['snapshot-missing'],snapshot:null,executionAuthorized:false};
  try {
    const basis=await freshBasis(root,snapshot.basis.indexPath,snapshot.basis.policy.path,snapshot.basis.schemaVersion);
    need(await pointer(root,POINTER)===snapshot.revision,'Snapshot pointer changed while reading');
    return {status:same(snapshot.basis,basis)?'current':'stale',reasonCodes:same(snapshot.basis,basis)?[]:['source-changed'],snapshot,executionAuthorized:false};
  } catch {
    return {status:'blocked',reasonCodes:['source-unreadable-or-invalid'],snapshot,executionAuthorized:false};
  }
}

function coverage(snapshot,stage) {
  return snapshot.basis.definitions.filter(d=>stage!=='requirements'||d.role==='requirements').map(d=>d.id).sort();
}
function reviewShape(input,snapshot) {
  exact(input,['schemaVersion','kind','stage','snapshot','producer','reviewer','results','evidence'],'stage review');
  need(input.schemaVersion===1&&input.kind==='project-stage-review','Unsupported stage review kind/schema'); stageName(input.stage); revision(input.snapshot);
  need(input.snapshot===snapshot.revision,'Review snapshot mismatch'); identity(input.producer); identity(input.reviewer);
  need(same(input.producer,snapshot.producer),'Review producer must match snapshot producer');
  need(input.producer.actor!==input.reviewer.actor&&input.producer.context!==input.reviewer.context,'Independent actor and context required');
  need(Array.isArray(input.results)&&input.results.length>0&&input.results.length<=5000,'Bounded nonempty results required');
  for(const result of input.results) {
    exact(result,['id','verdict','reason',...(Object.hasOwn(result,'reusedFrom')?['reusedFrom']:[])],'stage result'); need(['pass','fail','not-run'].includes(result.verdict),'Invalid verdict');
    if(Object.hasOwn(result,'reusedFrom')){revision(result.reusedFrom,'reusedFrom');need(result.verdict==='pass','Only passing results can be reused');}
    need(typeof result.id==='string'&&typeof result.reason==='string'&&result.reason.trim().length>0&&result.reason.length<=4000,'Result ID/reason required');
  }
  need(same(input.results.map(r=>r.id).sort(),coverage(snapshot,input.stage)),'Review coverage must match all stage definitions exactly');
  need(Array.isArray(input.evidence)&&input.evidence.length>0&&input.evidence.length<=64,'Bounded nonempty evidence required');
  input.evidence.forEach(artifact); need(new Set(input.evidence.map(e=>e.path.toLowerCase())).size===input.evidence.length,'Duplicate evidence path');
  assertNoSecrets(JSON.stringify(input));
}
async function checkEvidence(root,evidence) {
  const read=await reader(root);
  for(const ref of evidence) need(digest(await read(ref.path))===ref.sha256,'Review evidence changed');
}
async function reviewAt(root,id) {
  revision(id); const record=await optional(root,BASE+'/reviews/'+id+'.json'); need(record,'Missing immutable review');
  const payload=unpack(record,'project-review-record'); exact(payload,['schemaVersion','kind','review','createdAt',...(Object.hasOwn(payload,'previousReview')?['previousReview']:[])],'review record');
  if(payload.previousReview!==undefined&&payload.previousReview!==null)revision(payload.previousReview,'previous review');
  need(record.revision===id,'Review path/hash mismatch'); return record;
}

async function reuseEligibility(root,snapshot,stage,fromReview,previousReview){
  need(previousReview,'No current review head to carry forward');
  const original=await reviewAt(root,fromReview),head=await reviewAt(root,previousReview);
  const originalSnapshot=await snapshotAt(root,original.review.snapshot),headSnapshot=await snapshotAt(root,head.review.snapshot);
  reviewShape(original.review,originalSnapshot);reviewShape(head.review,headSnapshot);
  need(originalSnapshot.projectId===snapshot.projectId&&headSnapshot.projectId===snapshot.projectId&&original.review.stage===stage&&head.review.stage===stage,'Reuse project/stage mismatch');
  await checkEvidence(root,original.review.evidence);await checkEvidence(root,head.review.evidence);
  const impact=reviewImpact(originalSnapshot.basis,snapshot.basis),affected=new Set(impact.affectedIds);
  const reusableIds=coverage(snapshot,stage).filter(id=>{
    const old=original.review.results.find(r=>r.id===id),latest=head.review.results.find(r=>r.id===id);
    return !affected.has(id)&&old?.verdict==='pass'&&!old.reusedFrom&&latest?.verdict==='pass'&&(previousReview===fromReview||latest.reusedFrom===fromReview);
  });
  return {fromReview,previousReview,snapshot:snapshot.revision,stage,reusableIds,requiredIds:coverage(snapshot,stage).filter(id=>!reusableIds.includes(id)),reason:impact.reason,executionAuthorized:false};
}
async function checkReuse(root,input,snapshot,previousReview){
  const grouped=new Map();
  for(const r of input.results.filter(r=>r.reusedFrom)){if(!grouped.has(r.reusedFrom))grouped.set(r.reusedFrom,[]);grouped.get(r.reusedFrom).push(r.id);}
  for(const [from,ids]of grouped){const possible=await reuseEligibility(root,snapshot,input.stage,from,previousReview);need(ids.every(id=>possible.reusableIds.includes(id)),'Reused result is changed, revoked, failed or not directly reviewed');}
}
export async function reviewReuse(root,options={}){
  stageName(options.stage);revision(options.from_review,'from-review');
  const baseline=await projectBaseline(root);need(baseline.status==='current','Current snapshot required');
  return reuseEligibility(root,baseline.snapshot,options.stage,options.from_review,await pointer(root,BASE+'/stages/'+options.stage+'.json'));
}
export async function recordStageReview(root,options={}) {
  expected(options.expected_current,'expected-current'); expected(options.expected_review,'expected-review');
  need(options.capture_evidence===undefined||options.capture_evidence===true,'--capture-evidence is a flag without a value; do not repeat it');
  let input=JSON.parse((await (await reader(root))(options.input)).toString('utf8'));
  const initial=await projectBaseline(root); need(initial.status==='current','Snapshot missing, stale or blocked');
  if(options.capture_evidence===true) {
    need(Array.isArray(input?.evidence)&&input.evidence.length>0&&input.evidence.length<=64,'Bounded nonempty evidence required');
    for(const ref of input.evidence) {
      exact(ref,Object.hasOwn(ref??{},'sha256')?['path','sha256']:['path'],'artifact');
      if(Object.hasOwn(ref,'sha256')) artifact(ref); // Never replace malformed or already pinned hashes.
    }
    const captured=await hashArtifacts(root,input.evidence.map(ref=>ref.path));
    input={...input,evidence:input.evidence.map((ref,i)=>Object.hasOwn(ref,'sha256')?ref:captured.artifacts[i])};
  }
  reviewShape(input,initial.snapshot); await checkEvidence(root,input.evidence);
  return withWriter(root,async()=>{
    const current=await projectBaseline(root); need(current.status==='current','Snapshot stale or blocked');
    need(current.snapshot.revision===options.expected_current,'Current revision mismatch'); reviewShape(input,current.snapshot);
    const stagePath=BASE+'/stages/'+input.stage+'.json';
    need((await pointer(root,stagePath)??'none')===options.expected_review,'Stage review revision mismatch');
    await checkEvidence(root,input.evidence);
    const previousReview=options.expected_review==='none'?null:options.expected_review;
    await checkReuse(root,input,current.snapshot,previousReview);
    const saved=await immutable(root,'reviews',{schemaVersion:1,kind:'project-review-record',review:input,previousReview,createdAt:new Date().toISOString()});
    const final=await projectBaseline(root);
    need(final.status==='current'&&final.snapshot.revision===options.expected_current,'Snapshot stale before review promotion');
    await checkEvidence(root,input.evidence);
    await checkReuse(root,input,final.snapshot,previousReview);
    need((await pointer(root,stagePath)??'none')===options.expected_review,'Stage review revision changed before promotion');
    await atomicWrite(join(root,stagePath),json({schemaVersion:1,revision:saved.record.revision}));
    return {...saved.record,path:saved.path};
  });
}

async function stageState(root,stage,snapshot) {
  const id=await pointer(root,BASE+'/stages/'+stage+'.json');
  if(!id) return {status:'needs-review',reasonCodes:[stage+'-review-missing'],reviewRevision:null};
  const record=await reviewAt(root,id);
  need(record.review.stage===stage,'Stage pointer references wrong stage');
  if(record.review.snapshot!==snapshot.revision) return {status:'stale',reasonCodes:[stage+'-snapshot-changed'],reviewRevision:id};
  reviewShape(record.review,snapshot);
  try { await checkEvidence(root,record.review.evidence);await checkReuse(root,record.review,snapshot,record.previousReview); }
  catch { return {status:'stale',reasonCodes:[stage+'-evidence-changed-or-missing'],reviewRevision:id}; }
  const failed=record.review.results.filter(r=>r.verdict!=='pass').map(r=>r.id);
  return {status:failed.length?'blocked':'current',reasonCodes:failed.length?[stage+'-review-not-passed']:[],reviewRevision:id,unresolvedIds:failed};
}
export async function checkProjectStage(root,stage) {
  stageName(stage);
  const limits={executionAuthorized:false,certifiesCompletion:false,identityAuthenticated:false,enforcement:'record-validation-only'};
  const baseline=await projectBaseline(root);
  if(baseline.status!=='current') return {...limits,stage,status:baseline.status,reasonCodes:baseline.reasonCodes,snapshot:baseline.snapshot?.revision??null};
  const own=await stageState(root,stage,baseline.snapshot);
  let upstream = null;
  if(stage==='design') {
    upstream=await stageState(root,'requirements',baseline.snapshot);
    if(upstream.status!=='current') return {...limits,stage,...upstream,reasonCodes:['upstream-requirements',...upstream.reasonCodes],snapshot:baseline.snapshot.revision};
  }
  const final=await projectBaseline(root);
  if(final.status!=='current'||final.snapshot?.revision!==baseline.snapshot.revision ||
    (await pointer(root,BASE+'/stages/'+stage+'.json'))!==own.reviewRevision ||
    upstream && (await pointer(root,BASE+'/stages/requirements.json'))!==upstream.reviewRevision)
    return {...limits,stage,status:'stale',reasonCodes:['records-changed-during-check'],snapshot:baseline.snapshot.revision};
  // Evidence is outside the design basis: check it again after the final source read.
  const refreshedOwn=await stageState(root,stage,baseline.snapshot);
  const refreshedUpstream=stage==='design'?await stageState(root,'requirements',baseline.snapshot):null;
  if(!same(own,refreshedOwn)||!same(upstream,refreshedUpstream)||
    (await pointer(root,POINTER))!==baseline.snapshot.revision||
    (await pointer(root,BASE+'/stages/'+stage+'.json'))!==own.reviewRevision||
    upstream && (await pointer(root,BASE+'/stages/requirements.json'))!==upstream.reviewRevision)
    return {...limits,stage,status:'stale',reasonCodes:['records-or-evidence-changed-during-check'],snapshot:baseline.snapshot.revision};
  return {...limits,stage,...own,snapshot:baseline.snapshot.revision,
    basisVersion:baseline.snapshot.basis.schemaVersion,
    policyClosure:baseline.snapshot.basis.policyClosure??null,
    reviewRevisions:stage==='design'?{requirements:upstream.reviewRevision,design:own.reviewRevision}:{requirements:own.reviewRevision}};
}
