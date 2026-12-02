import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, exists, readJson } from "./shared.mjs";

export async function instructionAssets(root, write = false) {
  const source = await readJson(join(root, "harness/instructions.json"));
  const problems = [];
  for (const rule of source.rules) {
    const outputs = [
      [`.github/instructions/${rule.id}.instructions.md`, `---\napplyTo: "${rule.paths.join(",")}"\n---\n\n${rule.body}\n`],
      [`.claude/rules/${rule.id}.md`, `---\npaths:\n${rule.paths.map((p) => `  - "${p}"`).join("\n")}\n---\n\n${rule.body}\n`],
    ];
    for (const [path, content] of outputs) {
      const target = join(root, path);
      if (write) await atomicWrite(target, content);
      else if (!(await exists(target)) || await readFile(target, "utf8") !== content) problems.push(`Generated instruction is stale: ${path}`);
    }
  }
  return problems;
}

// 役割定義の生成物。正本 harness/agents/<id>.md → .claude/agents/<id>.md と .github/agents/<id>.agent.md。
// write=false は差分の検査だけ（指摘の一覧を返す）。正本に無い出力（案件独自の agent）は消さない・指摘しない。
// 正本が読めない・検査に通らない時は例外（呼び出し側が指摘に変える）。harness/agents が無ければ何もしない（必須ファイルの検査が見る）。
// agent-definitions.mjs は使う時に読み込む（更新の実行器 update-harness.mjs が静的に import する lib を増やさない）。
export async function agentAssets(root, write = false) {
  const directory = join(root, "harness/agents");
  if (!(await exists(directory))) return [];
  const { readAgentDefinitions, agentOutputs } = await import("./agent-definitions.mjs");
  const problems = [];
  for (const definition of readAgentDefinitions(directory)) {
    for (const [path, content] of agentOutputs(definition)) {
      const target = join(root, path);
      if (write) await atomicWrite(target, content);
      else if (!(await exists(target))) problems.push(`Generated agent is missing: ${path}`);
      else if (await readFile(target, "utf8") !== content) problems.push(`Generated agent is stale: ${path}`);
    }
  }
  return problems;
}
