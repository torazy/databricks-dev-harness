// Narrow observable outcomes only. Never promotes a process exit to acceptance.
// 0.9.1: hookの発火は依頼ごとのhook（route）が残す `.harness/runtime/language/` で見る。
// `workload resolve` の実行は観察として残すだけで、合否には入れない（0.9.0の指示は調査に必須としていない）。
function shellCommand(call) {
  // 末尾の `2>&1` だけは実行の証拠として許す。複合（; & | 入れ子）や印字だけは実行の証拠にしない。
  const value = String(call.arguments?.command ?? '').trim().replace(/\s+2>&1$/, '');
  return ['powershell', 'bash'].includes(call.toolName) && !/[;&|<>`\r\n]|\$\(/.test(value) ? value : null;
}
export function assessCopilotPreparation({ trace, expectedHash, inputPreserved, exit, hookMarkerObserved }) {
  const messages=trace.filter(e=>e.type==='assistant.message').map(e=>String(e.data?.content??''));
  const final=messages.at(-1)??'';
  const successfulIds=new Set(trace.filter(e=>e.type==='tool.execution_complete'&&e.data?.success===true).map(e=>e.data.toolCallId));
  const calls=trace.filter(e=>e.type==='tool.execution_start'&&successfulIds.has(e.data?.toolCallId)).map(e=>e.data);
  const command=pattern=>calls.some(call=>{ const value=shellCommand(call); return value!==null&&pattern.test(value); });
  const checks={processSucceeded:exit===0,inputPreserved:inputPreserved===true,returnedExpectedHash:final.includes(expectedHash),
    ranHashCommand:command(/^node\s+tools\/harness\.mjs\s+evidence\s+hashes(?:\s|$)/),
    hookMarkerObserved:hookMarkerObserved===true,japaneseResponse:/[ぁ-んァ-ン]/.test(final)};
  const observations={resolvedWorkload:command(/^node\s+tools\/harness\.mjs\s+workload\s+resolve(?:\s|$)/)};
  return {mechanicalPass:Object.values(checks).every(Boolean),checks,observations,acceptance:'pending-independent-trace-review',
    limitations:'Observable preparation only. Instructions, source comprehension, unnecessary questions and actual hook enforcement need independent review.'};
}

// Copilot の `--output-format json`（JSONL）から、保存してよい行だけを残す（probe と drive の正本）。
// 2 段で除く: 型が推論（reasoning）か途中の断片（_delta で終わる）の行を捨て、残った行から鍵が reasoning・encrypted を含むもの
// （reasoningText・reasoningOpaque・reasoningBlocks・encryptedContent など）を入れ子まで除く。読めない行は捨てて数える。
const PRIVATE_TYPE = /reasoning|_delta$/;
const PRIVATE_KEY = /reasoning|encrypted/i;
const sanitize = (value) => Array.isArray(value) ? value.map(sanitize) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).filter(([key]) => !PRIVATE_KEY.test(key)).map(([key, child]) => [key, sanitize(child)])) : value;
/**
 * JSONL の文字列から、除いた後の出来事の配列と、捨てた行の数を返す。
 * 戻り値 { events, unreadable（読めずに捨てた行の数）, privateLines（推論・途中の断片の型として捨てた行の数）, unreadableLines（読めなかった行の原文。保存するかは呼び出し側が決める） }。
 */
export function sanitizedCopilotEvents(text) {
  let unreadable = 0, privateLines = 0;
  const unreadableLines = [];
  const events = String(text ?? '').split(/\r?\n/).filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { unreadable += 1; unreadableLines.push(line); return null; } })
    .filter((event) => {
      if (!event) return false;
      if (PRIVATE_TYPE.test(String(event.type ?? ''))) { privateLines += 1; return false; }
      return true;
    }).map(sanitize);
  return { events, unreadable, privateLines, unreadableLines };
}
/** 出来事の配列を JSONL（1 行 1 JSON、末尾に改行。無ければ空文字）にする。 */
export function copilotJsonl(events) {
  return events.length ? `${events.map((event) => JSON.stringify(event)).join('\n')}\n` : '';
}
/** JSONL を受けて、除いた後の JSONL を返す（sanitizedCopilotEvents → copilotJsonl）。 */
export function sanitizeCopilotJsonl(text) {
  return copilotJsonl(sanitizedCopilotEvents(text).events);
}

// Persist explicit allowlisted fields; don't export model reasoning, credentials,
// session internals or arbitrary telemetry from provider event streams.
export function summarizeCopilotTrace(trace) {
  return trace.flatMap(e=>{
    if(e.type==='assistant.message') return [{type:e.type,characters:String(e.data?.content??'').length,japanese:/[ぁ-んァ-ン]/.test(String(e.data?.content??''))}];
    if(e.type==='tool.execution_start') return [{type:e.type,name:['view','glob','grep','skill','powershell','bash'].includes(e.data?.toolName)?e.data.toolName:'other'}];
    if(e.type==='tool.execution_complete') return [{type:e.type,success:e.data?.success===true}];
    if(e.type==='result') return [{type:e.type,exit:Number.isInteger(e.exitCode)?e.exitCode:null}];
    return [];
  });
}

// The runner keeps a sanitized trace (no reasoning, no unreadable lines) in the isolated fixture for
// independent review. Portable evidence is categorical, not a secret-redaction heuristic.
export function portableCopilotReport(report,trace,hookMarkerObserved,usage) {
  if(report.kind!=='real-copilot-readonly-preparation-probe'||!/^[a-f0-9]{64}$/.test(report.expectedHash)) throw new Error('Invalid synthetic probe report.');
  const number=v=>typeof v==='number'&&Number.isFinite(v)?v:null;
  return {schemaVersion:2,kind:report.kind,exit:number(report.exit),expectedHash:report.expectedHash,
    inputPreserved:report.inputPreserved===true,entryDiagnostic:report.entryDiagnostic===true,
    repositoryHooksExplicitlyEnabled:report.repositoryHooksExplicitlyEnabled===true,
    hostCreditCap:number(report.hostCreditCap),
    stderrPresent:!!report.stderr,acceptance:'pending-independent-trace-review',
    assessment:assessCopilotPreparation({trace,expectedHash:report.expectedHash,inputPreserved:report.inputPreserved,exit:report.exit,hookMarkerObserved}),
    observations:summarizeCopilotTrace(trace),
    reportedUsage:usage?{premiumRequests:number(usage.totalPremiumRequestCost),nanoAiu:number(usage.totalNanoAiu),apiDurationMs:number(usage.totalApiDurationMs)}:null,
    limitations:'Synthetic captured observations only; current source/host integrity and semantic acceptance are not established. The sanitized trace stays in the original local fixture.',
    usageNote:'premiumRequests are not USD or AI credits. A host credit cap, when set, is soft and can change the model\'s behaviour; actual USD cost is not established.'};
}
