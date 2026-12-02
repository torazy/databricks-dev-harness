// Isolated-process fault injection for a test-owned temporary project only.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, basename } from 'node:path';
import { checkProjectStage } from '../../tools/lib/project-stages.mjs';

const [root,stage,mode]=process.argv.slice(2);
if(!root||!basename(root).startsWith('harness-stages-')||!['requirements','design'].includes(stage)||!['evidence','source'].includes(mode)) throw new Error('Invalid fault fixture');
const original=fs.promises.open; let count=0, injected=false;
try {
  fs.promises.open=async function(path,...args) {
    if(String(path).replaceAll('\\','/').endsWith('/project-state/current.json') && ++count===3) {
      injected=true;
      const target=join(root,mode==='evidence'?'work/evidence/review.md':'docs/product/data.md');
      await fs.promises.appendFile(target,'\nChanged during final baseline read.');
    }
    return original.call(this,path,...args);
  };
  syncBuiltinESMExports();
  const first=await checkProjectStage(root,stage);
  const next=await checkProjectStage(root,stage);
  console.log(JSON.stringify({injected,first:first.status,next:next.status,reasonCodes:first.reasonCodes}));
} finally { fs.promises.open=original; syncBuiltinESMExports(); }
