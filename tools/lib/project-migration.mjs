// Non-destructive index adoption. Never converts old receipts into current acceptance.
import { lstat,readdir,open,link } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reader,digest } from './delivery-assurance.mjs';
import { inspectProject,PROJECT_ROLES } from './project-index.mjs';
import { indexedProject } from './project-presence.mjs';
import { withFileLock,assertNoSecrets,unlinkWithRetry } from './shared.mjs';
const need=(ok,message)=>{if(!ok)throw new Error('Project migration: '+message);};
async function info(root,p){
  let target=root,st;
  for(const part of p.split('/')){
    target=join(target,part);
    try{st=await lstat(target);}catch(e){if(e.code==='ENOENT')return null;throw e;}
    need(!st.isSymbolicLink(),'links are forbidden: '+p);
  }
  return st;
}
export async function migrationState(root){
  await reader(root);
  const required=await indexedProject(root),index=await info(root,'work/project.json');
  return {status:!required?'not-initialized':index?'index-present-review-not-assessed':'legacy-unverified',executionAuthorized:false,
    next:!required?'setup/intake':!index?'node tools/harness.mjs project migration-status':'node tools/harness.mjs project stage-check --stage design'};
}
export async function migrationStatus(root){
  const state=await migrationState(root),read=await reader(root,{maxFiles:512,totalLimit:32*1024*1024});
  const files=[];let entries=0;
  async function visit(p,depth=0){
    need(depth<=12,'directory depth exceeded');const st=await info(root,p);if(!st)return;
    need(!st.isSymbolicLink(),'links are forbidden: '+p);need(++entries<=2048,'entry limit exceeded');
    if(st.isDirectory()){for(const name of (await readdir(join(root,p))).sort())await visit(p+'/'+name,depth+1);}
    else if(st.isFile()&&p.endsWith('.md')){need(files.length<512,'file limit exceeded');files.push({path:p,sha256:digest(await read(p))});}
  }
  for(const p of ['docs/product','work/tasks','work/plans','work/sessions'])await visit(p);
  return {...state,files,roles:Object.keys(PROJECT_ROLES),writes:[],
    recovery:['既存の正本を読み、意味別のrole/path・ID・release・task関連をcandidate indexへ整理する。自動移動や旧証拠の書換えは不要。',
      'project check --index work/CANDIDATE.json で診断し、そのartifactHashesのcandidate hashを確認する。',
      'project initialize --index work/CANDIDATE.json --expected-hash HASH で索引のみ導入する。',
      'snapshot・独立工程reviewへ進む。索引があるだけでは本実装の条件を満たさない。']};
}
export async function initializeProject(root,options={}){
  need(Object.keys(options).every(k=>['_','index','expected_hash'].includes(k))&&(!options._||options._.length===0),'unsupported argument');
  need(typeof options.index==='string'&&options.index.startsWith('work/')&&options.index!=='work/project.json'&&options.index.endsWith('.json'),'candidate JSON under work/ required');
  need(/^[a-f0-9]{64}$/.test(options.expected_hash||''),'expected-hash required');
  const read=await reader(root),bytes=await read(options.index);need(digest(bytes)===options.expected_hash,'candidate hash changed');assertNoSecrets(bytes.toString('utf8'));
  const report=await inspectProject(root,{indexPath:options.index});need(report.artifactHashes[options.index]===options.expected_hash,'candidate changed during validation');
  // The candidate already requires work/, but verify again before creating the lock.
  const dir=await info(root,'work');need(dir?.isDirectory()&&!dir.isSymbolicLink(),'unsafe work directory');
  return withFileLock(join(root,'work/project-initialize'),async()=>{
    need(!await info(root,'work/project.json'),'index already exists; preserve it and review a new snapshot');
    const fresh=await reader(root,{maxFiles:512,totalLimit:32*1024*1024});
    for(const [p,h] of Object.entries(report.artifactHashes))need(digest(await fresh(p))===h,'input changed: '+p);
    const temporary=join(root,'work',`.project-${randomUUID()}.tmp`);let created=false;
    try {
      const handle=await open(temporary,'wx');created=true;
      try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
      await link(temporary,join(root,'work/project.json')); // atomic no-replace publication
    }finally{
      // 一時ファイルの後片付けは Windows の一時的な使用中を待つ。既に無ければ成功。
      if(created){try{await unlinkWithRetry(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}}
    }
    return {status:'index-created-needs-review',projectId:report.projectId,index:'work/project.json',sha256:options.expected_hash,
      preserved:'Existing documents, tasks, sessions and receipts unchanged.',executionAuthorized:false,next:'project snapshot, then independent requirements/design review'};
  });
}
