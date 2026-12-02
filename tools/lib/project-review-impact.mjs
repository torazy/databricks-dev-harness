// Conservative, deterministic reuse selection. Does not certify semantic graph completeness.
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const signature=e=>JSON.stringify([e.from,e.type,e.to,e.sourceRef]);
function decisionChanged(before=[],after=[]){
  // Role applicability/omission is shared policy. Adding a file to an already
  // applicable role is instead handled by definition/document dependency closure.
  const roles=docs=>[...new Set(docs.map(d=>d.role))].sort().map(role=>({role,
    applied:docs.some(d=>d.role===role&&d.path),
    reasons:docs.filter(d=>d.role===role&&!d.path).map(d=>d.reason).sort()}));
  if(!same(roles(before),roles(after)))return true;
  const old=new Map(before.filter(d=>d.path).map(d=>[JSON.stringify([d.role,d.path]),d.reason]));
  return after.some(d=>d.path&&old.has(JSON.stringify([d.role,d.path]))&&old.get(JSON.stringify([d.role,d.path]))!==d.reason);
}
export function reviewImpact(previous,current){
  const all=current.definitions.map(d=>d.id),changed=new Set(),old=new Map(previous.definitions.map(d=>[d.id,d])),now=new Map(current.definitions.map(d=>[d.id,d]));
  if(previous.schemaVersion!==3||current.schemaVersion!==3||previous.projectId!==current.projectId||!same(previous.policyClosure,current.policyClosure)||!same(previous.policy,current.policy)||!same(previous.workloads,current.workloads)||decisionChanged(previous.documentDecisions,current.documentDecisions))return {affectedIds:all.sort(),reason:'global-or-legacy-basis'};
  for(const id of new Set([...old.keys(),...now.keys()])){
    const a=old.get(id),b=now.get(id);
    if(!same(a,b)||!a||!b||previous.documentHashes[a.path]!==current.documentHashes[b.path])changed.add(id);
  }
  if([...changed].some(id=>['architecture','environments'].includes((now.get(id)||old.get(id))?.role)))return {affectedIds:all.sort(),reason:'shared-architecture-or-environment'};
  const edges=[...previous.relations,...current.relations],before=new Set(previous.relations.map(signature)),after=new Set(current.relations.map(signature));
  for(const e of edges)if(!before.has(signature(e))||!after.has(signature(e)))for(const id of [e.from,e.to,e.sourceRef])changed.add(id);
  const plans=current.definitions.filter(d=>d.role==='plans').map(d=>d.id);
  if(!same(previous.taskScopes,current.taskScopes))plans.forEach(id=>changed.add(id));
  for(const key of ['releases','taskLinks'])if(!same(previous[key],current[key])){
    const identity=key==='releases'?'id':'taskId';
    const beforeRows=new Map(previous[key].map(row=>[row[identity],row])),afterRows=new Map(current[key].map(row=>[row[identity],row]));
    for(const id of new Set([...beforeRows.keys(),...afterRows.keys()])){
      const a=beforeRows.get(id),b=afterRows.get(id);
      if(!same(a,b))for(const row of [a,b])if(row)for(const target of row.featureIds||row.designIds)changed.add(target);
    }
    plans.forEach(id=>changed.add(id));
  }
  let grew=true;
  while(grew){grew=false;for(const edge of edges){
    const targets=changed.has(edge.sourceRef)?[edge.from,edge.to]:changed.has(edge.to)?[edge.from]:[];
    for(const id of targets)if(!changed.has(id)){changed.add(id);grew=true;}
  }}
  return {affectedIds:all.filter(id=>changed.has(id)).sort(),reason:'document-and-relation-closure'};
}
