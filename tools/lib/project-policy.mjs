// Fixed local policy inputs. Freshness, not supplier authentication or host authority.
import { lstat, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { reader, digest } from './delivery-assurance.mjs';

const REQUIRED=['AGENTS.md','harness.config.json','tools/agent-hook.mjs','tools/harness.mjs'];
const OPTIONAL=['CLAUDE.md','package.json','package-lock.json','harness/router.json','harness/workloads.json',
  '.claude/settings.json','.claude/settings.local.json','.github/copilot-instructions.md'];
const TREES=['tools/lib','harness/skills','harness/schemas','harness/evals','docs/harness/operations','docs/product/standards',
  '.claude/rules','.claude/agents','.github/instructions','.github/agents','.github/hooks'];
const MAX_FILES=1024, MAX_ENTRIES=4096, MAX_FILE=1024*1024, MAX_BYTES=16*MAX_FILE;
const need=(ok,message)=>{if(!ok) throw new Error('Installed policy: '+message);};
function safeRelative(path) {
  need(typeof path==='string'&&path.length<=1024&&!/[\\:\x00-\x1f]/.test(path),'invalid path');
  const parts=path.split('/');
  need(parts.length<=16&&parts.every((p,i)=>p&&p!=='.'&&p!=='..'&&!/[. ]$/.test(p)&&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)&&
    (!p.startsWith('.') || i===0&&['.claude','.github'].includes(p))&&
    !['node_modules','vendor'].includes(p)),'unsafe path or depth limit');
  return parts;
}
function exact(value,keys) { need(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k)),'invalid closure fields'); }
export function validatePolicyClosure(value) {
  exact(value,['schemaVersion','selection','files','directories','absent']);
  need(value.schemaVersion===1&&value.selection==='installed-harness-v1','unsupported selection');
  need(Array.isArray(value.files)&&value.files.length>=REQUIRED.length&&value.files.length<=MAX_FILES,'file count limit');
  let bytes=0;
  for(const item of value.files) {
    exact(item,['path','bytes','sha256']); safeRelative(item.path);
    need(Number.isSafeInteger(item.bytes)&&item.bytes>=0&&item.bytes<=MAX_FILE&&/^[a-f0-9]{64}$/.test(item.sha256),'invalid file record'); bytes+=item.bytes;
  }
  need(bytes<=MAX_BYTES,'byte limit');
  for(const paths of [value.files.map(f=>f.path),value.directories,value.absent]) {
    need(Array.isArray(paths)&&paths.length<=MAX_ENTRIES,'entry count limit'); paths.forEach(safeRelative);
    need(new Set(paths.map(p=>p.toLowerCase())).size===paths.length,'duplicate path');
    need(JSON.stringify(paths)===JSON.stringify([...paths].sort()),'unsorted paths');
  }
  need(REQUIRED.every(p=>value.files.some(f=>f.path===p)),'required input missing');
}

export async function capturePolicyClosure(root) {
  await reader(root); // Validate root ancestry; do not relax the shared artifact reader.
  const files=new Map(),directories=new Set(),absent=new Set(),seen=new Map(); let entries=0,total=0;
  async function stat(path,optional=false) {
    let target=root;
    for(const part of safeRelative(path)) {
      target=join(target,part);
      try { const info=await lstat(target); need(!info.isSymbolicLink(),'links are forbidden: '+path); }
      catch(error) { if(error.code==='ENOENT'&&optional) { absent.add(path); return null; } throw error; }
    }
    return lstat(target);
  }
  function count(path) {
    const lower=path.toLowerCase(); need(!seen.has(lower)||seen.get(lower)===path,'case-ambiguous path');
    if(!seen.has(lower)) { seen.set(lower,path); need(++entries<=MAX_ENTRIES,'entry count limit'); }
  }
  async function file(path,optional=false) {
    if(files.has(path)) return;
    count(path); const info=await stat(path,optional); if(!info) return;
    need(info.isFile()&&info.size<=MAX_FILE,'invalid file or file byte limit: '+path);
    need(files.size<MAX_FILES,'file count limit');
    const handle=await open(join(root,path),'r'); let bytes;
    try {
      const before=await handle.stat(); need(before.isFile()&&before.dev===info.dev&&before.ino===info.ino,'file changed during open');
      const buffer=Buffer.alloc(MAX_FILE+1); let offset=0;
      while(offset<buffer.length) { const result=await handle.read(buffer,offset,buffer.length-offset,null); if(!result.bytesRead) break; offset+=result.bytesRead; }
      const after=await handle.stat();
      need(offset<=MAX_FILE&&offset===after.size&&before.size===after.size&&before.mtimeMs===after.mtimeMs,'file changed during read or file byte limit');
      bytes=buffer.subarray(0,offset);
    } finally { await handle.close(); }
    total+=bytes.length; need(total<=MAX_BYTES,'total byte limit');
    files.set(path,{path,bytes:bytes.length,sha256:digest(bytes)});
  }
  async function tree(path,recursive=true,optional=true) {
    count(path); const info=await stat(path,optional); if(!info) return;
    need(info.isDirectory(),'expected directory: '+path); directories.add(path);
    const names=[];
    for await(const entry of await opendir(join(root,path))) {
      const child=path+'/'+entry.name; count(child); names.push(child);
    }
    for(const child of names.sort()) {
      const info=await stat(child);
      if(info.isDirectory()) { if(recursive) await tree(child,true,false); }
      else await file(child);
    }
  }
  for(const path of REQUIRED) await file(path);
  for(const path of OPTIONAL) await file(path,true);
  await tree('tools',false,false);
  for(const path of TREES) await tree(path);
  // Only canonical harness copies; third-party skills are explicitly not attested here.
  for(const directory of [...directories].filter(p=>/^harness\/skills\/[^/]+$/.test(p)).sort()) {
    const name=directory.split('/').at(-1);
    for(const provider of ['.claude','.github']) await tree(provider+'/skills/'+name);
  }
  const result={schemaVersion:1,selection:'installed-harness-v1',files:[...files.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0),directories:[...directories].sort(),absent:[...absent].sort()};
  validatePolicyClosure(result); return result;
}

export async function freshPolicyClosure(root) {
  const first=await capturePolicyClosure(root),second=await capturePolicyClosure(root);
  need(JSON.stringify(first)===JSON.stringify(second),'inputs changed during capture'); return first;
}
