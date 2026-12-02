// hook の判定の子プロセスの入口（tools/lib/hook-policy.mjs の policyWithinBudget が起こす。ほかからは起こさない）。
// 標準入力で { root, input, env } の JSON を受け、判定の全体（policyJudgment。work/ に書かない）を走らせ、結果を 1 行の JSON で標準出力に返す。
// 記録（配備の記録・drive の deny・作業の記録の補助）は hook の main の側で書く（予算で kill されても記録が書きかけにならないため）。
// 例外は { judgeError: 理由 } で返す。結果を書いた後の終わり（細かい判定の worker の終わりを待つことがある）は main が待たない。
import { policyJudgment } from "./hook-policy.mjs";

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
let result;
try {
  const { root, input, env } = JSON.parse(raw);
  // ツールの名前・コマンド・対象は返さない（main が入力から求める。結果を小さく保ち、受け渡しの時間を入力の大きさに比例させない）。
  const { tool, targets, command, ...judged } = await policyJudgment(root, input, { env });
  result = judged;
} catch (error) {
  result = { judgeError: error?.message ?? String(error) };
}
process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(0));
