import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join,basename } from 'node:path';
import { initializeProject } from '../../tools/lib/project-migration.mjs';
const [root,hash,mode]=process.argv.slice(2);
if(!root||!basename(root).startsWith('harness-migration-')||!['destination','candidate','write'].includes(mode))throw new Error('Invalid fault target');
const original=fs.promises.open;let injected=false;
try {
  fs.promises.open=async function(path,...args){
    const p=String(path).replaceAll('\\','/');
    if(!injected&&(mode==='candidate'?p.endsWith('/project-initialize.lock'):/\/\.project-[^/]+\.tmp$/.test(p))){
      injected=true;
      if(mode==='candidate')await fs.promises.writeFile(join(root,'work/candidate.json'),'{}');
      if(mode==='destination')await fs.promises.writeFile(join(root,'work/project.json'),'concurrent writer bytes');
      if(mode==='write'){
        const h=await original.call(this,path,...args),write=h.writeFile.bind(h);h.writeFile=async bytes=>{await write(bytes.subarray(0,5));throw new Error('injected partial write');};return h;
      }
    }
    return original.call(this,path,...args);
  };syncBuiltinESMExports();
  try{await initializeProject(root,{index:'work/candidate.json',expected_hash:hash});console.log(JSON.stringify({injected,accepted:true}));}
  catch(e){console.log(JSON.stringify({injected,accepted:false,error:e.message}));}
}finally{fs.promises.open=original;syncBuiltinESMExports();}
