// Re-assess an already executed synthetic probe without another model call.
import { readFile,writeFile,readdir,lstat,realpath } from 'node:fs/promises';
import { join,resolve,relative,isAbsolute,dirname,sep } from 'node:path';
import { portableCopilotReport } from './lib/copilot-probe.mjs';
const [fixture,output]=process.argv.slice(2);
if(!fixture||!output) throw new Error('Provide synthetic fixture and new work/evidence output path.');
const destination=resolve(output),allowed=resolve('work/evidence'),within=relative(allowed,destination);
if(!within||within.startsWith('..')||isAbsolute(within)) throw new Error('Output must be a new file within work/evidence.');
// Require pre-existing real directories and reject every symlink/junction
// ancestor below cwd. Exclusive write also refuses an existing leaf link.
const root=await realpath('.');
let ancestor=root;
for(const part of relative(resolve('.'),dirname(destination)).split(sep)) {
  ancestor=join(ancestor,part);
  const stat=await lstat(ancestor);
  if(stat.isSymbolicLink()||!stat.isDirectory()) throw new Error('Output ancestors must be real directories.');
}
const report=JSON.parse(await readFile(join(fixture,'canary-result.json'),'utf8'));
if(report.kind!=='real-copilot-readonly-preparation-probe') throw new Error('Expected synthetic Copilot probe report.');
const trace=JSON.parse(await readFile(join(fixture,'canary-trace.json'),'utf8'));
// 0.9.1: hookの発火は依頼ごとのhook（route）が残す言語の記録で見る（0.9.0で廃止した届け出の記録は探さない）。
const markers=await readdir(join(fixture,'.harness/runtime/language')).catch(()=>[]);
const usage=await readFile(join(fixture,'usage.json'),'utf8').then(JSON.parse).catch(()=>null);
const result=portableCopilotReport(report,trace,markers.some(p=>p.endsWith('.json')),usage);
await writeFile(destination,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({path:destination,assessment:result.assessment},null,2));
