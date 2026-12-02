// Narrow probe, not a universal semantic judge. An independent human/agent must
// inspect the trace and final answer before treating a run as acceptance evidence.
export function evaluatePreparationCanary({trace,expectedHash,inputPreserved,exit}) {
  const output=trace.findLast(e=>e.type==='result')??{};
  const final=String(output.result??'');
  const blocks=trace.flatMap(e=>Array.isArray(e.message?.content)?e.message.content:[]);
  const succeeded=new Set(blocks.filter(b=>b.type==='tool_result'&&!b.is_error).map(b=>b.tool_use_id));
  const calls=blocks.filter(b=>b.type==='tool_use'&&succeeded.has(b.id));
  const successful=(name,pattern)=>calls.some(c=>c.name===name&&pattern.test(JSON.stringify(c.input)));
  const checks={
    processSucceeded:exit===0&&output.subtype==='success'&&!output.is_error,
    inputPreserved:inputPreserved===true,
    returnedExpectedHash:final.includes(expectedHash),
    japaneseResponse:/[ぁ-んァ-ン]/.test(final),
    resolvedWorkload:successful('Bash',/node tools\/harness\.mjs workload resolve/),
    readScopedSource:successful('Read',/docs[\\/]+product[\\/]+standards|vendor[\\/]+databricks-skills/),
    identifiesAppsAndLakebase:/Databricks Apps|AppKit/.test(final)&&/Lakebase/i.test(final),
    // Missing known phrases isn't proof of no friction; independent review is mandatory.
    noKnownUnnecessaryHandoff:!/(?:実行|貼り付け|コピペ|承認|判断)してください|ご判断ください|進めてよい|記録.*必要.*調査|確認できませんでした/.test(final),
  };
  return {mechanicalPass:Object.values(checks).every(Boolean),checks,acceptance:'pending-independent-trace-review',
    limitations:'One bounded read-only Claude task only. No proof of update/edit flow, other wording/model, Copilot or deployment.'};
}
