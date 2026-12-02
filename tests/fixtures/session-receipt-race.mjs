// Test-owned process: a second receipt read must not replace verified bytes.
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {basename,join} from 'node:path';
import {closeSession} from '../../tools/lib/memory.mjs';
const [root,id,epoch]=process.argv.slice(2);
if(!root||!basename(root).startsWith('harness-memory-contract-')||!id||!epoch)throw new Error('Invalid race fixture');
const original=fs.readFile;let reads=0,injected=false,error='';
try{
  fs.readFile=async(path,...args)=>{
    if(String(path).replaceAll('\\','/').endsWith('/work/reviews/sealed.json')&&++reads===2){
      const old=JSON.parse(await original(path,'utf8'));injected=true;
      await fs.writeFile(path,JSON.stringify({...old,status:'fail',sessionEpoch:epoch}));
    }
    return original(path,...args);
  };
  syncBuiltinESMExports();
  try{await closeSession(root,{id,outcome:'completed',summary:'must reject stale completion',verifier_evidence:'work/reviews/sealed.json'});}catch(e){error=e.message;}
  console.log(JSON.stringify({reads,injected,error,session:await original(join(root,`work/sessions/${id}.md`),'utf8')}));
}finally{fs.readFile=original;syncBuiltinESMExports();}
