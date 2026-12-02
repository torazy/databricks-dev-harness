import { projectBaseline, checkProjectStage } from './project-stages.mjs';

const roles=new Set(['functions','ui','interfaces','data']);
const need=(ok,message)=>{if(!ok)throw new Error('Integration scope: '+message);};
const text=v=>typeof v==='string'&&v.trim().length>0&&v.length<=2000;
function exact(v,keys){need(v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k)),'unknown or missing fields');}
const sameIds=(a,b)=>{const sorted=[...b].sort();return a.length===b.length&&new Set(a).size===a.length&&[...a].sort().every((x,i)=>x===sorted[i]);};
const edgeKey=e=>JSON.stringify([e.from,e.type,e.to,e.sourceRef]);

export async function integrationClosure(root,c,{expectedRelease,expectedEnvironment,requireIntegrated=false,evidence}){
  exact(c,['schemaVersion','session','stage','producer','features','isolation','reviews','scope','resources','relations']);
  exact(c.scope,['kind','projectId','releaseId','snapshot','environment','generation']);
  const s=c.scope;
  need(s.kind==='release'&&['local-persistent','databricks-dev'].includes(s.environment)&&text(s.generation),'unsupported scope/environment/generation');
  if(requireIntegrated){
    need(text(expectedRelease)&&s.releaseId===expectedRelease,'task target release is missing or mismatched');
    need(expectedEnvironment===s.environment,'task target environment is missing or mismatched');
  }
  const reviewed=await checkProjectStage(root,'design');need(reviewed.status==='current','current requirements/design review required');
  const baseline=await projectBaseline(root);need(baseline.status==='current'&&baseline.snapshot.revision===reviewed.snapshot,'current snapshot required');
  need(s.snapshot===reviewed.snapshot&&s.projectId===baseline.snapshot.projectId,'project/snapshot mismatch');
  const b=baseline.snapshot.basis,release=b.releases.find(r=>r.id===s.releaseId);need(release,'unknown release');
  const defs=b.definitions.filter(d=>roles.has(d.role)),known=new Set(defs.map(d=>d.id));
  const edges=b.relations.filter(e=>known.has(e.from)&&known.has(e.to));
  const reached=new Set(release.featureIds),queue=[...reached];
  while(queue.length){const id=queue.shift();for(const edge of edges){if(edge.from!==id&&edge.to!==id)continue;const other=edge.from===id?edge.to:edge.from;if(!reached.has(other)){reached.add(other);queue.push(other);}}}
  const requiredFeatures=defs.filter(d=>d.role==='functions'&&reached.has(d.id)).map(d=>d.id);
  need(sameIds(c.features.map(f=>f.id),requiredFeatures),'feature coverage differs from release dependency closure');
  need(c.features.every(f=>f.backend===s.environment),'feature environment mismatch');
  need(Array.isArray(c.resources)&&c.resources.length<=5000&&sameIds(c.resources.map(r=>r?.id),[...reached]),'resource coverage differs from release closure');
  for(const r of c.resources){
    exact(r,['id','backend','generation','evidence']);need(r.backend===s.environment&&r.generation===s.generation,'fixture, environment or generation mismatch');
    need(Array.isArray(r.evidence)&&r.evidence.length>0&&r.evidence.length<=64,'resource evidence required');for(const ref of r.evidence)await evidence(ref);
  }
  const expectedEdges=edges.filter(e=>reached.has(e.from)&&reached.has(e.to));
  need(Array.isArray(c.relations)&&c.relations.length<=5000&&sameIds(c.relations.map(edgeKey),expectedEdges.map(edgeKey)),'relation coverage differs from release closure');
  for(const e of c.relations){
    exact(e,['from','type','to','sourceRef','status','reason','evidence']);need(e.status==='pass'&&text(e.reason),'relation consistency not verified');
    need(Array.isArray(e.evidence)&&e.evidence.length>0&&e.evidence.length<=64,'relation evidence required');for(const ref of e.evidence)await evidence(ref);
  }
  return {scope:s,featureIds:requiredFeatures.sort(),resourceIds:[...reached].sort(),reviewRevisions:reviewed.reviewRevisions};
}
