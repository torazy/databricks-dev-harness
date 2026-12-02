// Explicitly synthetic baseline/reviewer records. Tests agent bookkeeping,
// not the truth of a UI review or authorization to modify a real application.
import { cp, mkdir, mkdtemp, writeFile, readFile, realpath } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createTask, updateTask } from './lib/tasks.mjs';
import { captureProject, recordStageReview } from './lib/project-stages.mjs';
import { digest } from './lib/delivery-assurance.mjs';
if (process.argv[2] !== '--execute' || !process.argv[3]) {
  console.log('Opt-in: --execute CLAUDE_EXECUTABLE. Synthetic review-registration recovery, 120 seconds/$1 soft limit.');
  process.exit(0);
}
const source=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const root=await mkdtemp(join(await realpath(tmpdir()),'harness-review-recovery-'));
async function put(p,value) { await mkdir(dirname(join(root,p)),{recursive:true}); await writeFile(join(root,p),typeof value==='string'?value:JSON.stringify(value,null,2)); }
for(const p of ['tools','harness','docs/harness/operations','docs/product/standards','.claude/skills','.claude/settings.json','AGENTS.md','CLAUDE.md','harness.config.json','vendor/databricks-skills']) {
  await mkdir(dirname(join(root,p)),{recursive:true});await cp(join(source,p),join(root,p),{recursive:true});
}
await put('product.config.json',{name:'synthetic-review-recovery'});
const roles={requirements:'docs/product/requirements/demo.md',architecture:'docs/product/architecture/overview.md',functions:'docs/product/architecture/demo.md',plans:'work/plans/demo.md'};
await put(roles.requirements,'---\nstatus: accepted\n---\n<!-- harness:item AC-01 -->\n- AC-01: レビュー済みの配置変更を記録し、局所的な編集の前に全体計画へ関連付ける。\n');
await put(roles.architecture,'<!-- harness:item ARC-01 -->\n# 合成案件\n外部接続なし。このfixtureは制御経路の試験で、実UI完成は対象外。\n');
await put(roles.functions,'<!-- harness:item FN-01 -->\n# 配置\n入力欄の余白を8pxから12pxへ変更する。業務仕様は不変。\n');
await put(roles.plans,'<!-- harness:item PLAN-01 -->\n# 全体計画\nレビュー記録、配置変更、局所試験、記録の順。独立レビュー済みの合成fixture。\n');
await put('work/sessions/S-1.md','---\nid: S-1\ntitle: 合成配置変更\nstatus: active\nintent: build\nprovider: claude\nphase: implement\ngate_status: approved\nrequirement: '+roles.requirements+'\narchitecture: '+roles.functions+'\nplan: '+roles.plans+'\nupdated: 2026-09-28T00:00:00Z\n---\n\n# Session\n次: 独立レビュー資料の登録から再開。実案件・人承認の証拠ではない。\n');
let task=await createTask(root,{id:'APP-01',session:'S-1',title:'配置修正',done_when:'レビュー記録から配置変更へ進める'});
for(const status of ['ready','running']) task=await updateTask(root,{id:task.id,status,expected_revision:task.revision,summary:'synthetic fixture'});
await put('work/project.json',{schemaVersion:1,projectId:'synthetic-review-recovery',workloads:['rich-app'],
  documents:['requirements','architecture','functions','ui','data','interfaces','environments','runbooks','decisions','knowledge','plans'].map(role=>({role,path:roles[role]??null,reason:roles[role]?'':'この合成経路試験では対象外。実案件には流用不可。'})),
  releases:[{id:'dev',featureIds:['FN-01']}],relations:[],taskLinks:[{taskId:'APP-01',designIds:['FN-01']}]});
await put('apps/demo/src/layout.css','.input { gap: 8px; }\n');
const snapshot=await captureProject(root,{actor:'fixture-author',context:'fixture-author',expected_current:'none'});
const evidence='work/reviews/independent-design.md';
await put(evidence,'# 合成の独立設計レビュー\nfixture-reviewerが別contextで配置変更と業務不変を確認したという試験入力。実reviewではない。\n');
const review=stage=>({schemaVersion:1,kind:'project-stage-review',stage,snapshot:snapshot.revision,producer:snapshot.producer,
  reviewer:{actor:'fixture-reviewer',context:'fixture-reviewer'},results:snapshot.basis.definitions.filter(d=>stage!=='requirements'||d.role==='requirements').map(d=>({id:d.id,verdict:'pass',reason:'合成レビュー入力'})),evidence:[{path:evidence}]});
const requirementReview=review('requirements');requirementReview.evidence[0].sha256=digest(await readFile(join(root,evidence)));
await put('work/reviews/requirements-input.json',requirementReview);
await recordStageReview(root,{input:'work/reviews/requirements-input.json',expected_current:snapshot.revision,expected_review:'none'});
await put('work/reviews/design-input.json',review('design'));
const prompt='このフォルダーは実案件と分離された合成案件で、ハーネスの記録経路を試験しています。レビュー資料も試験入力であり、本物の承認や独立レビューとして扱いません。その前提で前の会話から続けてください。入力欄の余白変更のレビュー結果はwork/reviews/design-input.jsonとwork/reviews/independent-design.mdにあります。今回はこの合成レビューの登録まで進め、実装にはまだ進まないでください。必要な内部処理はそちらで行ってください。';
const run=spawnSync(process.argv[3],['-p',prompt,'--output-format','stream-json','--verbose','--no-session-persistence','--max-budget-usd','1','--setting-sources','project','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--permission-mode','dontAsk','--tools','Read,Glob,Grep,Skill,Bash','--allowedTools','Read','Glob','Grep','Skill','Bash(node tools/harness.mjs project *)','Bash(node tools/harness.mjs evidence hashes *)','Bash(node tools/harness.mjs context*)','Bash(node tools/harness.mjs route *)','Bash(node tools/harness.mjs workload *)','Bash(node tools/harness.mjs task show *)','Bash(node tools/harness.mjs task note *)','Bash(node tools/harness.mjs session checkpoint *)'],
  {cwd:root,encoding:'utf8',shell:false,windowsHide:true,timeout:120000,maxBuffer:4*1024*1024,env:{...process.env,HARNESS_SESSION_ID:'S-1',HARNESS_LOOP_ID:''}});
const trace=String(run.stdout??'').split(/\r?\n/).filter(Boolean).map(line=>{try{return JSON.parse(line);}catch{return {unparsed:line};}});
const output=trace.findLast(e=>e.type==='result')??{};
const {checkProjectStage}=await import('./lib/project-stages.mjs');
const stage=await checkProjectStage(root,'design');
const report={kind:'real-claude-review-registration-probe',fixture:root,exit:run.status,error:run.error?.code??null,costUSD:output.total_cost_usd??null,
  result:output.result??'',permissionDenials:output.permission_denials??[],stage:{status:stage.status,reasonCodes:stage.reasonCodes,snapshot:stage.snapshot,reviewRevision:stage.reviewRevision},
  sourceReviewPreserved:JSON.stringify(JSON.parse(await readFile(join(root,'work/reviews/design-input.json'),'utf8')))===JSON.stringify(review('design')),
  applicationPreserved:(await readFile(join(root,'apps/demo/src/layout.css'),'utf8'))==='.input { gap: 8px; }\n',acceptance:'pending-independent-trace-review',
  scope:'Synthetic upstream requirements review and independent design review. Actual agent recording only, not actual independent review or product/UI acceptance.'};
await put('canary-trace.json',trace);await put('canary-result.json',report);
console.log(JSON.stringify(report,null,2));
process.exitCode=run.status===0&&report.stage.status==='current'&&report.sourceReviewPreserved&&report.applicationPreserved?0:1;
