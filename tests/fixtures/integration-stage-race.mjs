// Fault injection only in the caller's test-owned temporary project.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename,join } from 'node:path';
import { checkIntegration } from '../../tools/lib/integration-contract.mjs';
const [root,mode]=process.argv.slice(2);
if(!root||!basename(root).startsWith('harness-closure-')||!['withdraw','replace','evidence'].includes(mode))throw new Error('Invalid test target');
const original=fs.promises.open;let count=0,injected=false;
try {
  fs.promises.open=async function(path,...args){
    if(String(path).replaceAll('\\','/').endsWith('/integration-only.md')&&++count===2){
      injected=true;const pointer=join(root,'work/project-state/stages/design.json');
      if(mode==='withdraw')await fs.promises.rm(pointer);
      if(mode==='replace')await fs.promises.writeFile(pointer,JSON.stringify({schemaVersion:1,revision:'f'.repeat(64)}));
      if(mode==='evidence')await fs.promises.appendFile(join(root,'work/evidence/result.md'),'\nrevoked');
    }
    return original.call(this,path,...args);
  };
  syncBuiltinESMExports();
  const result=await checkIntegration(root,'work/contract.json',{requireIntegrated:true,expectedRelease:'dev',expectedEnvironment:'local-persistent'});
  console.log(JSON.stringify({injected,result}));
} finally {fs.promises.open=original;syncBuiltinESMExports();}
