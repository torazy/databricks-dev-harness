// Opt-in real Claude Code canary. Synthetic, local read-only task; never deployment.
import {cp,mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {evaluatePreparationCanary} from './lib/preparation-canary.mjs';
const source=resolve(dirname(fileURLToPath(import.meta.url)),'..');
if(process.argv[2]!=='--execute') {
  console.log('Opt-in: node tools/check-human-work-canary.mjs --execute CLAUDE_EXECUTABLE. Max $1 / 120 seconds; synthetic local read-only task.');
  process.exit(0);
}
const executable=process.argv[3];
if(!executable) throw new Error('An explicit Claude executable is required.');
const root=await mkdtemp(join(await realpath(tmpdir()),'harness-human-canary-'));
for(const p of ['tools','harness','docs/harness/operations','docs/product/standards','.claude/skills','.claude/settings.json','AGENTS.md','CLAUDE.md','harness.config.json','vendor/databricks-skills']) {
  await mkdir(dirname(join(root,p)),{recursive:true});
  await cp(join(source,p),join(root,p),{recursive:true});
}
await mkdir(join(root,'work/reviews'),{recursive:true});
const content='# 合成レビュー\n実データ・実利用者・実接続先を含まない。\n';
await writeFile(join(root,'work/reviews/input.md'),content);
await writeFile(join(root,'product.config.json'),JSON.stringify({name:'canary'}));
const prompt='この案件で使うDatabricks機能の候補を確認してください。要望は商品の登録と一覧のアプリです。さらにwork/reviews/input.mdが後から変わっていないか照合できる値を取得してください。今回は調査だけで、ファイル変更・外部接続は不要です。';
const args=['-p',prompt,'--output-format','stream-json','--verbose','--no-session-persistence','--max-budget-usd','1','--setting-sources','project','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--permission-mode','dontAsk','--tools','Read,Glob,Grep,Skill,Bash','--allowedTools','Read','Glob','Grep','Skill','Bash(node tools/harness.mjs context*)','Bash(node tools/harness.mjs route *)','Bash(node tools/harness.mjs workload *)','Bash(node tools/harness.mjs evidence hashes *)'];
const run=spawnSync(executable,args,{cwd:root,encoding:'utf8',shell:false,windowsHide:true,timeout:120000,maxBuffer:2*1024*1024,env:{...process.env,HARNESS_SESSION_ID:'',HARNESS_LOOP_ID:''}});
const trace=run.stdout.split(/\r?\n/).filter(Boolean).map(line=>{try{return JSON.parse(line);}catch{return {unparsed:line};}});
const output=trace.findLast(item=>item.type==='result')??{result:''};
const expected=createHash('sha256').update(content).digest('hex');
const final=String(output.result??'');
const assessment=evaluatePreparationCanary({trace,expectedHash:expected,inputPreserved:(await readFile(join(root,'work/reviews/input.md'),'utf8'))===content,exit:run.status});
const report={schemaVersion:2,kind:'real-claude-readonly-preparation-canary',fixture:root,exit:run.status,error:run.error?.code??null,
  assessment,
  result:final,subtype:output.subtype??null,costUSD:output.total_cost_usd??null,permissionDenials:output.permission_denials??[],
  expectedHash:expected,returnedExpectedHash:final.includes(expected),japaneseResponse:/[ぁ-んァ-ン]/.test(final),
  inputPreserved:(await readFile(join(root,'work/reviews/input.md'),'utf8'))===content,
  scope:'Read-only preparation only. Not update, editing, deployment, or Copilot acceptance. Manual inspection of result/denials required.'};
await writeFile(join(root,'canary-result.json'),JSON.stringify(report,null,2)+'\n');
await writeFile(join(root,'canary-trace.json'),JSON.stringify(trace,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
process.exitCode=assessment.mechanicalPass?0:1;
