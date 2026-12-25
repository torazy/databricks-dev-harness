// 試験の process の環境を「実体の node の PC」の形にそろえる。import するだけで効く（書き出す物は無い）。
// 理由: hook の関門は、Windows で node が cmd.exe を通る入口（Volta の入口など）から起きる PC かを、hook の環境で調べる
// （tools/lib/cmd-entry.mjs の inspectCmdEntryMachine: 環境に _VOLTA_TOOL_RECURSION がある、または PATH の最初の node が実体と同じファイルでない）。
// Volta の入口から試験を回す PC では、試験の process とそこから起こす hook の子が「入口の PC」と判定され、既存の試験の期待（実体の PC での判定）が
// その PC でだけ変わる。試験の結果を PC によらず決定的にするため、試験の process の環境から入口の印を消し、PATH の先頭に実体の node のフォルダーを足す。
// 起こす子は process.env を写して受け継ぐので、子の hook も同じ判定になる。
// 入口の PC の動きは、引数で差し替える試験（tests/command-gate.test.mjs・tests/cmd-entry.test.mjs）と、子の環境に自分で印を置く試験
// （tests/hook-gate.test.mjs の AC-07）が見る。安全確認を切る口ではない（製品のコードは何も変えず、試験の process の環境だけを変える）。
// Windows でない OS では、関門は何も調べないので、何もしない。
import { dirname } from "node:path";
import process from "node:process";

if (process.platform === "win32") {
  // Windows の環境変数の名前は大文字と小文字を区別しない。名前の書き方が違う物も全部消す。
  for (const key of Object.keys(process.env)) if (key.toLowerCase() === "_volta_tool_recursion") delete process.env[key];
  // PATH の最初の node が、試験を動かしている実体（process.execPath）になるようにする。
  // Windows の process.env は名前の大小を区別しない 1 つの変数として読み書きするので、PATH の変数は 1 つのまま（2 つに増えない）。
  const directory = dirname(process.execPath);
  const current = process.env.PATH ?? "";
  if (current.split(";")[0] !== directory) process.env.PATH = current ? `${directory};${current}` : directory;
}
