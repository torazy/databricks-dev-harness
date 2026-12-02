// Checkout-local admission accounting, not authenticated approval or actual billing.
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { reader, digest } from './delivery-assurance.mjs';
import { assertNoSecrets, withFileLock, writeJson } from './shared.mjs';

export const BUDGET_POLICY='work/budgets/headless-policy.json';
export const BUDGET_LEDGER='work/budgets/headless-reservations.json';
// Copilot CLI の --max-ai-credits の最小値（copilot 1.0.105 の canary: 30 未満は "Use at least 30 AI credits." で終了 126）。
// 上限を省いた時の予約額と provider に渡す値はこの 1 つの定数を使う（loop.mjs・provider-launch.mjs・check-copilot-preparation.mjs）。
export const MIN_COPILOT_AI_CREDITS=30;
export const DEFAULT_COPILOT_AI_CREDITS=MIN_COPILOT_AI_CREDITS;
/**
 * --max-ai-credits の値の検査。drive・loop の入口と provider の起動の組み立てで使う。
 * 正の数で、かつ Copilot CLI の最小値（MIN_COPILOT_AI_CREDITS）以上でなければ例外。整数か・上限は見ない。戻り値は数。
 */
export function assertCopilotAiCredits(value,label='--max-ai-credits'){
  const number=typeof value==='string'&&value.trim()?Number(value):value;
  if(typeof number!=='number'||!Number.isFinite(number)||number<=0)throw new Error(`${label} は正の数で指定してください: ${value}`);
  if(number<MIN_COPILOT_AI_CREDITS)throw new Error(`${label} は ${MIN_COPILOT_AI_CREDITS} 以上で指定してください（Copilot CLI の最小値）: ${value}`);
  return number;
}
const need=(ok,message)=>{if(!ok)throw new Error('Budget: '+message);};
const hash=value=>digest(Buffer.from(JSON.stringify(value)));
function exact(value,keys){need(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k)),'invalid record fields');}
function text(value){need(typeof value==='string'&&value.length>0&&value.length<=1000&&value.trim()===value&&!/[\p{Cc}\p{Cf}]/u.test(value),'invalid text');}
function integer(value){need(Number.isSafeInteger(value)&&value>=0,'invalid nonnegative integer amount');}
function reference(ref){exact(ref,['path','sha256']);text(ref.path);need(typeof ref.sha256==='string'&&/^[a-f0-9]{64}$/.test(ref.sha256),'invalid reference hash');}
async function present(path){try{await lstat(path);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
async function json(root,path){const read=await reader(root),raw=await read(path);return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(raw));}
async function policy(root){
  const read=await reader(root,{maxFiles:17}),raw=await read(BUDGET_POLICY);
  const source=new TextDecoder('utf8',{fatal:true}).decode(raw);assertNoSecrets(source);const p=JSON.parse(source);
  exact(p,['schemaVersion','kind','status','actor','limits','evidence']);
  need(p.schemaVersion===1&&p.kind==='headless-budget'&&p.status==='approved','approved budget declaration required');text(p.actor);
  exact(p.limits,['usdMicros','creditMicros']);Object.values(p.limits).forEach(integer);need(p.limits.usdMicros>0||p.limits.creditMicros>0,'at least one positive limit required');
  need(Array.isArray(p.evidence)&&p.evidence.length>=1&&p.evidence.length<=16,'one to sixteen evidence files required');const seen=new Set();
  for(const ref of p.evidence){reference(ref);const path=ref.path.toLowerCase();need(!path.startsWith('work/budgets/')&&!seen.has(path),'duplicate or budget self-reference');seen.add(path);need(digest(await read(ref.path))===ref.sha256,'budget evidence changed');}
  return {binding:{path:BUDGET_POLICY,sha256:digest(raw)},limits:p.limits};
}
async function currentPolicy(root,binding){
  const a=await policy(root),b=await policy(root);
  need(JSON.stringify(a)===JSON.stringify(b),'policy changed during read');
  if(binding){reference(binding);need(binding.path===BUDGET_POLICY&&binding.sha256===b.binding.sha256,'policy changed after initialization');}
  return b;
}
function validateLedger(ledger,p){
  exact(ledger,['schemaVersion','kind','policy','reservations']);
  need(ledger.schemaVersion===1&&ledger.kind==='headless-reservations','unsupported ledger');reference(ledger.policy);
  need(ledger.policy.path===BUDGET_POLICY&&ledger.policy.sha256===p.binding.sha256,'ledger policy mismatch');
  need(Array.isArray(ledger.reservations)&&ledger.reservations.length<=1000,'reservation count exceeded');
  const used={usdMicros:0,creditMicros:0},seen=new Set();
  for(const r of ledger.reservations){
    exact(r,['id','loopId','iteration','sessionId','provider','usdMicros','creditMicros']);
    for(const k of ['id','loopId','sessionId'])text(r[k]);
    need(Number.isSafeInteger(r.iteration)&&r.iteration>=1&&r.iteration<=32,'invalid iteration');
    need(['claude','copilot'].includes(r.provider),'invalid provider');
    need(r.id===hash([r.loopId,r.iteration])&&!seen.has(r.id),'duplicate or invalid reservation identity');seen.add(r.id);
    integer(r.usdMicros);integer(r.creditMicros);
    need(r.provider==='claude'?r.usdMicros>0&&r.creditMicros===0:r.creditMicros>0&&r.usdMicros===0,'invalid provider amount');
    for(const k of Object.keys(used)){need(r[k]<=p.limits[k]-used[k],'reservation total exceeds limit');used[k]+=r[k];}
  }
  return used;
}
export async function captureLoopBudget(root,state){
  if(state.provider==='manual')return null;
  if(!await present(join(root,BUDGET_POLICY)))return null;
  const p=await currentPolicy(root);
  await withFileLock(join(root,BUDGET_LEDGER),async()=>{
    const fresh=await currentPolicy(root,p.binding);
    if(await present(join(root,BUDGET_LEDGER))){validateLedger(await json(root,BUDGET_LEDGER),fresh);return;}
    // Never recreate a lost ledger after any prior loop. Legacy migration is explicit.
    let files=[];try{files=await readdir(join(root,'work/loops'));}catch(e){if(e.code!=='ENOENT')throw e;}
    need(!files.some(f=>f.endsWith('.json')),'missing ledger with existing loop history; explicit migration required');
    await writeJson(join(root,BUDGET_LEDGER),{schemaVersion:1,kind:'headless-reservations',policy:fresh.binding,reservations:[]});
  });
  return p.binding;
}
function amount(state,iteration){
  const cap=state.provider==='claude'?state.budgets.maxUsd:state.budgets.maxAiCredits??DEFAULT_COPILOT_AI_CREDITS;
  need(typeof cap==='number'&&Number.isFinite(cap)&&cap>0,'explicit positive provider cap required');
  // Match the exact decimal string sent to the provider, not rounded binary multiplication.
  const [mantissa,exponent='0']=String(cap).toLowerCase().split('e');
  const [whole,fraction='']=mantissa.split('.'),digits=BigInt(whole+fraction);
  const shift=6+Number(exponent)-fraction.length;
  const divisor=shift<0?10n**BigInt(-shift):1n;
  const micros=shift<0?(digits+divisor-1n)/divisor:digits*10n**BigInt(shift);
  need(micros>0n&&micros<=BigInt(Number.MAX_SAFE_INTEGER),'invalid reservation');
  const units=Number(micros);
  return {id:hash([state.id,iteration]),loopId:state.id,iteration,sessionId:state.sessionId,provider:state.provider,usdMicros:state.provider==='claude'?units:0,creditMicros:state.provider==='copilot'?units:0};
}
function verifyOwn(ledger,state,pendingIteration=null){
  for(const it of state.iterations){
    if(!it.budgetReservation){need(it.number===pendingIteration,'iteration has no reservation');continue;}
    const expected=amount(state,it.number),stored=ledger.reservations.find(r=>r.id===expected.id);
    need(JSON.stringify(it.budgetReservation)===JSON.stringify(expected)&&stored&&hash(stored)===hash(expected),'iteration reservation missing or changed');
  }
}
export async function verifyLoopBudget(root,state,{required=false}={}){
  if(state.provider==='manual')return;
  const hasPolicy=await present(join(root,BUDGET_POLICY));
  if(!required&&!state.budgetBinding&&!hasPolicy)return;
  need(state.budgetBinding,'bound shared budget required; initialize with approved policy');
  const p=await currentPolicy(root,state.budgetBinding),ledger=await json(root,BUDGET_LEDGER);
  validateLedger(ledger,p);verifyOwn(ledger,state);
}
// 台帳にあと何起動ぶんの予約が入るかの見込み。読むだけで予約も書き込みもしない（台帳はロックせずに読む。writeJson は atomic）。
// 台帳の制限が無い時（manual、または方針も state.budgetBinding も無い）は null。台帳が無ければ使用は 0。読めない・壊れている時は例外。
// 予約（reserveLoopBudget）が正本で、見込みは並行の起こし方を決めるためだけに使う。
export async function loopBudgetRoom(root,state){
  if(state.provider==='manual')return null;
  if(!state.budgetBinding&&!await present(join(root,BUDGET_POLICY)))return null;
  const p=await currentPolicy(root,state.budgetBinding);
  const ledger=await present(join(root,BUDGET_LEDGER))?await json(root,BUDGET_LEDGER):null;
  const used=ledger?validateLedger(ledger,p):{usdMicros:0,creditMicros:0};
  const entry=amount(state,1);let room=null;
  for(const k of Object.keys(used)){if(entry[k]>0){const fit=Math.max(0,Math.floor((p.limits[k]-used[k])/entry[k]));room=room===null?fit:Math.min(room,fit);}}
  return room===null?null:Math.min(room,1000-(ledger?.reservations.length??0));
}
export async function reserveLoopBudget(root,state,iteration,{required=false}={}){
  if(state.provider==='manual')return null;
  if(!required&&!state.budgetBinding&&!await present(join(root,BUDGET_POLICY)))return null;
  need(state.budgetBinding,'bound shared budget required');
  // Read policy before locking: confirms bounded, link-free parent directories.
  await currentPolicy(root,state.budgetBinding);
  return withFileLock(join(root,BUDGET_LEDGER),async()=>{
    const p=await currentPolicy(root,state.budgetBinding),ledger=await json(root,BUDGET_LEDGER),used=validateLedger(ledger,p);verifyOwn(ledger,state,iteration);
    const entry=amount(state,iteration);
    need(!ledger.reservations.some(r=>r.id===entry.id),'operation already reserved; do not resend');
    need(ledger.reservations.length<1000,'reservation count exceeded');
    for(const k of Object.keys(used))need(entry[k]<=p.limits[k]-used[k],'shared budget exhausted');
    ledger.reservations.push(entry);need(Buffer.byteLength(JSON.stringify(ledger,null,2)+'\n')<=1024*1024,'ledger byte limit exceeded');
    await writeJson(join(root,BUDGET_LEDGER),ledger);
    return entry;
  });
}
