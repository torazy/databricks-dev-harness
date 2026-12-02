// Fault injection only within a test-owned temporary root.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, basename } from 'node:path';
import { freshPolicyClosure } from '../../tools/lib/project-policy.mjs';
const [root]=process.argv.slice(2);
if(!root||!basename(root).startsWith('harness-policy-')) throw new Error('Invalid fault fixture');
const original=fs.promises.open; let count=0,injected=false,rejected=false;
try {
  fs.promises.open=async function(path,...args) {
    if(String(path).replaceAll('\\','/').endsWith('/AGENTS.md')&&++count===2) {
      injected=true; await fs.promises.writeFile(join(root,'harness.config.json'),'{"changed":true}');
    }
    return original.call(this,path,...args);
  };
  syncBuiltinESMExports();
  try { await freshPolicyClosure(root); } catch(e) { if(!/changed during capture/.test(e.message)) throw e; rejected=true; }
  console.log(JSON.stringify({injected,rejected}));
} finally { fs.promises.open=original; syncBuiltinESMExports(); }
