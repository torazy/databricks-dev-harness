// hook の判定の子プロセス（tools/lib/hook-judge.mjs）を起こす。node の組込みだけを読む小さなモジュールにしてある。
// tools/agent-hook.mjs は policy の時、判定のモジュールを読む前にこれで子を起こし、子の起動とモジュールの読み込みを、main のモジュールの読み込み・
// 入力の読み取りと重ねる（普段の hook の時間の増え方を抑えるため）。子は標準入力で判定の依頼を待つ。
// 起こした子は tools/lib/hook-policy.mjs の policyWithinBudget に渡し、そこが依頼を書き、結果を受け、kill する。
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const JUDGE_ENTRY = fileURLToPath(new URL("./hook-judge.mjs", import.meta.url));
// 子の作業フォルダーは案件の外（node の置き場所。走っている node の置き場所なので必ずある）にする。子は main より後まで残ることがあり
// （kill は非同期）、案件の中を作業フォルダーにしていると、Windows ではその間、案件のフォルダーを消せない・移せない（EBUSY）。
// 判定は root と入力の cwd（main が絶対パスにして渡す）だけを使い、子の process.cwd() に頼らない。
export const JUDGE_CWD = dirname(process.execPath);

// 返す値: 子（ChildProcess。後から起きた起動の失敗は startFailures に貯める）か、起動が同期の例外で失敗した時は { failure: 例外 }。
// 例外を投げない（モジュールの頭で呼ぶので、投げると hook が終了コード 1 で落ちて判定を返さない）。
// 失敗は policyWithinBudget が内部エラーとして扱う（案件では deny、ハーネス本体では警告して続ける）。
export function startJudge() {
  let child;
  try {
    child = spawn(process.execPath, [JUDGE_ENTRY], { cwd: JUDGE_CWD, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } catch (error) {
    return { failure: error instanceof Error ? error : new Error(String(error)) };
  }
  const failures = [];
  child.on("error", (error) => failures.push(error));
  child.startFailures = failures;
  return child;
}
