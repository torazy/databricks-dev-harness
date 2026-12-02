// 新旧の hook の比べ（tests/hook-compare.test.mjs と regenerate-hook-compare.mjs で共有）の場の作りと入力の形。
// 比べるのは「関門を組み込む前に配っていた hook（以下、前の hook）の hook 全体の判定」と「今の hook の判定（tools/lib/hook-policy.mjs の policyDecision）」。
// 同じ場（ENVIRONMENTS のファイル）・同じ入力（ツールの名前・引数・cwd・無人の印）で比べる。
import { cp, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// 場: plain は案件でない、product は案件（管理ファイル・本番の配備の npm スクリプト・読めない承認＝凍結のパスを置く）。
export const ENVIRONMENTS = Object.freeze({
  plain: {},
  product: {
    "product.config.json": JSON.stringify({ schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" }),
    "harness/router.json": "{}",
    "AGENTS.md": "# x\n",
    "package.json": JSON.stringify({ name: "demo", scripts: { deploy: "databricks bundle deploy -t prod", build: "vite build" } }),
    "work/approvals/S1/verdict-contract.json": "{broken",
  },
});
// 無人の印（HARNESS_LOOP_ID・HARNESS_DRIVE_ID）。
export const UNATTENDED = Object.freeze({ loop: { HARNESS_LOOP_ID: "L1" }, drive: { HARNESS_DRIVE_ID: "D1" } });
// 大きさの上限（段 200）の外へ延ばす前置き（tests/hook-gate.test.mjs の PAD と同じ）。シェルの分からないツールは bash の形。
export const PAD = shell => (shell === "cmd" ? "true & " : "true; ").repeat(250);

// 場を root に作る。tools（hook と tools/lib）は from の写し（今の hook なら作業の根、前の hook ならその木）。
export async function buildEnvironment(root, name, from) {
  await mkdir(join(root, "tools"), { recursive: true });
  await cp(join(from, "tools/agent-hook.mjs"), join(root, "tools/agent-hook.mjs"));
  await cp(join(from, "tools/lib"), join(root, "tools/lib"), { recursive: true });
  for (const [path, content] of Object.entries(ENVIRONMENTS[name])) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

// シェルのツールの入力。claude は Bash・PowerShell、copilot は bash・powershell（toolName・toolArgs の形）。cmd は cmd、シェルの分からない端末は run_in_terminal。
export function payloadOf({ shell, provider = "claude" }, command, cwd) {
  const tool = shell === "powershell" ? (provider === "claude" ? "PowerShell" : "powershell") : shell === "cmd" ? "cmd" : shell === "unknown" ? "run_in_terminal" : provider === "claude" ? "Bash" : "bash";
  return provider === "claude" ? { tool_name: tool, tool_input: { command }, cwd } : { toolName: tool, toolArgs: { command }, cwd };
}
// 入力の 1 件の環境変数（無人の印は既定で空）。
export const envOf = ({ unattended }) => ({ HARNESS_LOOP_ID: "", HARNESS_SESSION_ID: "", HARNESS_DRIVE_ID: "", HARNESS_DRIVE_TASK: "", ...(unattended ? UNATTENDED[unattended] : {}) });
// 判定の強さ。前の hook が時間切れ（hook の 10 秒）になった時は、ツールは通る（none と同じ）。
export const RANK = Object.freeze({ none: 0, timeout: 0, ask: 1, deny: 2 });
