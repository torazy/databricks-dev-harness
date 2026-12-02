// Local declaration freshness only; not authenticated approval or a sandbox probe.
import { reader, digest } from './delivery-assurance.mjs';
import { assertNoSecrets } from './shared.mjs';

const need=(ok,reason)=>{if(!ok) throw new Error('Isolation: '+reason);};
function exact(value,keys) {need(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k)),'invalid record fields');}
function text(value) {need(typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=1000&&!/[\p{Cc}\p{Cf}]/u.test(value),'invalid text');}
function date(value) {
  need(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value),'invalid UTC time');
  const result=Date.parse(value),normalized=value.includes('.')?value:value.replace('Z','.000Z');
  need(Number.isFinite(result)&&new Date(result).toISOString()===normalized,'invalid calendar time');return result;
}
function shape(record,state) {
  exact(record,['schemaVersion','kind','sessionId','provider','branch','status','credentialScope','sandbox','actor','issuedAt','expiresAt','evidence']);
  need(record.schemaVersion===1&&record.kind==='loop-isolation','unsupported isolation schema');
  for(const key of ['sessionId','provider','branch','sandbox','actor']) text(record[key]);
  need(['claude','copilot'].includes(state.provider)&&record.provider===state.provider&&record.sessionId===state.sessionId&&record.branch===state.isolation.branch,'session/provider/branch mismatch');
  need(record.status==='approved'&&record.credentialScope==='development-only','approved development-only declaration required');
  const issued=date(record.issuedAt),expires=date(record.expiresAt);
  need(expires>issued&&expires-issued<=30*24*3600*1000,'invalid validity window');
  need(Array.isArray(record.evidence)&&record.evidence.length>=1&&record.evidence.length<=16,'one to sixteen evidence files required');
  const seen=new Set();
  for(const ref of record.evidence) {
    exact(ref,['path','sha256']);text(ref.path);
    need(/^[a-f0-9]{64}$/.test(ref.sha256),'invalid evidence hash');
    const lower=ref.path.toLowerCase();need(lower!==state.isolationEvidence.toLowerCase()&&!seen.has(lower),'duplicate or self evidence');seen.add(lower);
  }
  return {issued,expires};
}
async function inspect(root,state,now) {
  // A fresh reader per pass/boundary: reusing its cache would conceal changes.
  const read=await reader(root,{maxFiles:17,totalLimit:16*1024*1024});
  const raw=await read(state.isolationEvidence);
  let source;try {source=new TextDecoder('utf8',{fatal:true}).decode(raw);}catch {throw new Error('Isolation: invalid UTF-8');}
  assertNoSecrets(source);
  const record=JSON.parse(source),window=shape(record,state);
  for(const ref of record.evidence) need(digest(await read(ref.path))===ref.sha256,'evidence changed');
  const time=now();need(Number.isSafeInteger(time)&&time>=window.issued&&time<window.expires,'not yet valid or expired');
  return {path:state.isolationEvidence,sha256:digest(raw),expiresAt:window.expires};
}
export async function captureLoopIsolation(root,state,{now=Date.now}={}) {
  need(typeof state.isolationEvidence==='string','isolation record required');
  const first=await inspect(root,state,now),second=await inspect(root,state,now);
  need(JSON.stringify(first)===JSON.stringify(second),'record changed during capture');
  return {path:first.path,sha256:first.sha256};
}
export async function verifyLoopIsolation(root,state,{now=Date.now}={}) {
  exact(state.isolationBinding,['path','sha256']);
  need(state.isolationBinding.path===state.isolationEvidence&&/^[a-f0-9]{64}$/.test(state.isolationBinding.sha256),'invalid or changed binding');
  const first=await inspect(root,state,now),second=await inspect(root,state,now);
  need(JSON.stringify(first)===JSON.stringify(second)&&second.sha256===state.isolationBinding.sha256,'record changed after initialization');
  return second.expiresAt;
}
