import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {spawnSync} from 'node:child_process';
import {assessCopilotPreparation,summarizeCopilotTrace,portableCopilotReport,sanitizedCopilotEvents,sanitizeCopilotJsonl,copilotJsonl} from '../tools/lib/copilot-probe.mjs';
import {MIN_COPILOT_AI_CREDITS} from '../tools/lib/loop-budget.mjs';
const hash='a'.repeat(64);
const call=(id,command,success=true)=>[
  {type:'tool.execution_start',data:{toolCallId:id,toolName:'powershell',arguments:{command}}},
  {type:'tool.execution_complete',data:{toolCallId:id,success}}];
const good=()=>[...call('1','node tools/harness.mjs evidence hashes --path work/reviews/a.md'),{type:'assistant.message',data:{content:'結果です。'+hash}}];
const assess=(trace,extra={})=>assessCopilotPreparation({trace,expectedHash:hash,inputPreserved:true,exit:0,hookMarkerObserved:true,...extra});
test('exit zero and invented size are not completed preparation',()=>{
  assert.equal(assess([{type:'assistant.message',data:{content:'調査完了。51 bytesです。'}}]).mechanicalPass,false);
});
test('correct hash cannot hide failed tool or absent hook marker',()=>{
  const trace=good();trace[1].data.success=false;
  assert.equal(assess(trace).mechanicalPass,false);
  assert.equal(assess(good(),{hookMarkerObserved:false}).mechanicalPass,false);
});
test('printing a command or a non-shell tool is not execution evidence',()=>{
  for(const fake of ['Write-Output "node tools/harness.mjs evidence hashes"','node tools/harness.mjs evidence hashes; node tools/harness.mjs workload resolve','cd fixture && node tools/harness.mjs evidence hashes']) {
    const trace=[...call('1',fake),{type:'assistant.message',data:{content:'結果です。'+hash}}];
    assert.equal(assess(trace).mechanicalPass,false,fake);
  }
  const trace=good();trace[0].data.toolName='view';assert.equal(assess(trace).checks.ranHashCommand,false);
});
test('a trailing 2>&1 still counts as running the harness command; workload resolve is an observation, not a pass condition',()=>{
  const trace=[...call('1','node tools/harness.mjs evidence hashes --path work/reviews/a.md 2>&1'),{type:'assistant.message',data:{content:'結果です。'+hash}}];
  const result=assess(trace);
  assert.equal(result.mechanicalPass,true);
  assert.equal(result.observations.resolvedWorkload,false);
  assert.equal(assess([...call('2','node tools/harness.mjs workload resolve --prompt app'),...trace]).observations.resolvedWorkload,true);
});
test('observable preparation still awaits independent meaning and host review',()=>{
  const result=assess(good());assert.equal(result.mechanicalPass,true);assert.equal(result.acceptance,'pending-independent-trace-review');
});
test('portable summary excludes reasoning and private runtime telemetry',()=>{
  const trace=good();trace.at(-1).data.reasoningText='private reasoning';trace.push({type:'session.usage_checkpoint',data:{secret:'secret'}});
  const summary=JSON.stringify(summarizeCopilotTrace(trace));assert.doesNotMatch(summary,/private reasoning|secret|reasoningText/);
});
test('portable report does not copy arbitrary report keys, raw messages, arguments or stderr',()=>{
  const trace=good();trace[0].data.arguments.accessToken='private-token';
  trace.at(-1).data.content+='private-message';
  trace.push({type:'result',exitCode:0,usage:{secret:'private-usage'}});
  const result=portableCopilotReport({kind:'real-copilot-readonly-preparation-probe',expectedHash:hash,inputPreserved:true,exit:0,stderr:'private-stderr',reasoningText:'private-reasoning',hostCreditCap:'30'},trace,true,{totalPremiumRequestCost:'private-cost',currentModel:'private-model'});
  assert.doesNotMatch(JSON.stringify(result),/private-|reasoningText|accessToken/);
  assert.equal(result.assessment.mechanicalPass,true);
  assert.equal(result.stderrPresent,true);
  assert.equal(result.hostCreditCap,null);
  assert.equal(result.acceptance,'pending-independent-trace-review');
  assert.equal(result.reportedUsage.premiumRequests,null);
});
test('collector refuses overwrite, escape and linked ancestors while preserving raw evidence',async t=>{
  const base=await realpath(tmpdir()),root=await mkdtemp(join(base,'harness-probe-collector-'));
  t.after(async()=>{assert.ok(root.startsWith(base+sep));assert.match(root.slice(base.length+1),/^harness-probe-collector-/);await rm(root,{recursive:true,force:true});});
  const fixture=join(root,'fixture');await mkdir(fixture);await mkdir(join(root,'work/evidence'),{recursive:true});await mkdir(join(root,'outside'));
  const raw=JSON.stringify({kind:'real-copilot-readonly-preparation-probe',expectedHash:hash,inputPreserved:true,exit:0,stderr:'private-stderr'});
  await writeFile(join(fixture,'canary-result.json'),raw);await writeFile(join(fixture,'canary-trace.json'),JSON.stringify(good()));
  // 0.9.1: hookの発火の印は依頼ごとのhookが残す言語の記録。
  await mkdir(join(fixture,'.harness/runtime/language'),{recursive:true});await writeFile(join(fixture,'.harness/runtime/language/a.json'),'{}');
  const runner=resolve('tools/collect-copilot-probe.mjs');
  const run=output=>spawnSync(process.execPath,[runner,fixture,output],{cwd:root,encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(run('work/evidence/result.json').status,0);
  assert.equal(JSON.parse(await readFile(join(root,'work/evidence/result.json'),'utf8')).assessment.checks.hookMarkerObserved,true);
  assert.notEqual(run('work/evidence/result.json').status,0);
  assert.notEqual(run('outside/result.json').status,0);
  await symlink(join(root,'outside'),join(root,'work/evidence/link'),'junction');
  assert.notEqual(run('work/evidence/link/result.json').status,0);
  assert.equal(await readFile(join(fixture,'canary-result.json'),'utf8'),raw);
  assert.doesNotMatch(await readFile(join(root,'work/evidence/result.json'),'utf8'),/private-stderr/);
});
test('opt-in synthetic runner isolates the fixture: hooks on, writes/URLs/deploy tools off, no Databricks config, no raw reasoning kept',async()=>{
  const source=await readFile('tools/check-copilot-preparation.mjs','utf8');
  assert.match(source,/GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: 'true'/);
  assert.doesNotMatch(source,/--allow-all/);
  assert.match(source,/'--deny-tool', 'write', 'shell\(git push\)', 'shell\(databricks:\*\)'/);
  assert.match(source,/'--deny-url', '\*'/);
  assert.match(source,/DATABRICKS_CONFIG_FILE: join\(root, 'no-databricks\.cfg'\)/);
  assert.match(source,/\/\^DATABRICKS_\/i\.test\(key\)\) delete env\[key\]/);
  // 推論の除き方は tools/lib/copilot-probe.mjs の関数（drive と共通）。probe はそれを使い、自前の除き方を持たない。
  assert.match(source,/import \{[^}]*\bsanitizedCopilotEvents\b[^}]*\} from '\.\/lib\/copilot-probe\.mjs'/);
  assert.match(source,/const \{ events: trace, unreadable \} = sanitizedCopilotEvents\(run\.stdout\)/);
  assert.doesNotMatch(source,/JSON\.parse\(line\)/);
  const library=await readFile('tools/lib/copilot-probe.mjs','utf8');
  assert.match(library,/PRIVATE_KEY = \/reasoning\|encrypted\/i/);
  assert.match(library,/PRIVATE_TYPE = \/reasoning\|_delta\$\//);
  assert.doesNotMatch(source,/writeFile\([^\n]*run\.stdout/);
  assert.doesNotMatch(source,/console\.log\(JSON\.stringify\(report[,)]/);
  assert.match(source,/console\.log\(JSON\.stringify\(\{fixture:root,\.\.\.portableCopilotReport/);
  // hostの上限は指定した時だけ付ける。
  assert.match(source,/hostCreditCap === null \? \[\] : \['--max-ai-credits'/);
  // --no-remote は copilot 1.0.105 で削除済み（付けると起動しない）。--no-remote-export は残す。
  assert.doesNotMatch(source,/'--no-remote',/);
  assert.match(source,/'--no-remote-export'/);
  assert.match(source,/hostCreditCap >= MIN_COPILOT_AI_CREDITS && hostCreditCap <= 9999/);
});
test('the host credit cap below the Copilot CLI minimum (30) is refused before anything starts',()=>{
  assert.equal(MIN_COPILOT_AI_CREDITS,30);
  for(const cap of ['5','29','0','30.5','10000']) {
    const run=spawnSync(process.execPath,['tools/check-copilot-preparation.mjs','--execute','no-such-loader.js','--max-ai-credits',cap],{encoding:'utf8',timeout:10000,windowsHide:true});
    assert.notEqual(run.status,0,cap);
    assert.match(run.stderr,/--max-ai-credits は30〜9999の整数で指定してください。/,cap);
  }
});
test('sanitizeCopilotJsonl drops reasoning/delta lines, reasoning/encrypted keys at any depth and unreadable lines, and keeps the answer and usage',()=>{
  const lines=[
    {type:'session.start',data:{}},
    {type:'assistant.reasoning_delta',data:{deltaContent:'private-delta'}},
    {type:'assistant.reasoning',data:{content:'private-summary'}},
    {type:'assistant.message_delta',data:{deltaContent:'private-partial'}},
    {type:'assistant.message',data:{content:'結論です。',reasoningText:'private-text',reasoningOpaque:'private-opaque',reasoningBlocks:[{text:'private-block'}],toolRequests:[{name:'view',arguments:{encryptedContent:'private-encrypted',path:'a.md'}}]}},
    {type:'result',exitCode:0,usage:{premiumRequests:0.33}},
  ].map(line=>JSON.stringify(line));
  const text=[...lines.slice(0,3),'読めない行 private-unreadable',...lines.slice(3)].join('\r\n');
  const {events,unreadable,privateLines,unreadableLines}=sanitizedCopilotEvents(text);
  assert.equal(unreadable,1);
  assert.equal(privateLines,3,'推論の型 2 行と途中の断片 1 行');
  assert.deepEqual(unreadableLines,['読めない行 private-unreadable'],'読めない行の原文は返すだけ（保存するかは呼び出し側）');
  assert.equal(copilotJsonl(events),sanitizeCopilotJsonl(text));
  assert.equal(copilotJsonl([]),'');
  assert.deepEqual(events.map(e=>e.type),['session.start','assistant.message','result']);
  assert.deepEqual(events[1].data,{content:'結論です。',toolRequests:[{name:'view',arguments:{path:'a.md'}}]});
  assert.deepEqual(events[2],{type:'result',exitCode:0,usage:{premiumRequests:0.33}});
  const jsonl=sanitizeCopilotJsonl(text);
  assert.doesNotMatch(jsonl,/private-|reasoning|encrypted|_delta/);
  assert.equal(jsonl,events.map(e=>JSON.stringify(e)).join('\n')+'\n');
  assert.equal(sanitizeCopilotJsonl(''),'');
  assert.equal(sanitizeCopilotJsonl('読めない行だけ'),'');
});
