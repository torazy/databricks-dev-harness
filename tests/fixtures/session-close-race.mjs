// Test-owned isolated process: attempt a normal task writer during completion.
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {basename} from 'node:path';
import {createTask,taskRecords} from '../../tools/lib/tasks.mjs';
import {closeSession} from '../../tools/lib/memory.mjs';
const [root,id]=process.argv.slice(2);
if(!root||!basename(root).startsWith('harness-memory-contract-')||!id)throw new Error('Invalid race fixture');
const original=fs.readFile;let injected=false,error='';
try{
  fs.readFile=async(path,...args)=>{
    if(!injected&&String(path).replaceAll('\\','/').endsWith('/work/reviews/sealed.json')){
      injected=true;
      try{await createTask(root,{id:'NEW-01',session:id,title:'Concurrent unfinished task',done_when:'AC-01'});}catch(e){error=e.message;}
    }
    return original(path,...args);
  };
  syncBuiltinESMExports();
  await closeSession(root,{id,outcome:'completed',summary:'independent completion',verifier_evidence:'work/reviews/sealed.json'});
  console.log(JSON.stringify({injected,error,tasks:(await taskRecords(root)).length}));
}finally{fs.readFile=original;syncBuiltinESMExports();}
