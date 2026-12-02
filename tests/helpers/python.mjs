// 試験で使う Python 3.10+ の探索。探索順は doctor（tools/lib/databricks.mjs の
// pythonCandidates）と同じにする:
//   - HARNESS_TEST_PYTHON が設定されていれば、それだけを試す。動かなければ fail（設定ミスを隠さない）。
//   - 未設定なら python → python3 → py -3 の順に試す。
//   - 見つからなければ、HARNESS_REQUIRE_PYTHON が有効なら fail、そうでなければ理由付きで skip。
// 判定（resolvePython）は環境変数と「コマンドを試す関数」を引数で受け取り、spawn せずに検査できる。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { pythonCandidates } from "../../tools/lib/databricks.mjs";

export const PYTHON_PROBE = ["-c", "import sys; assert sys.version_info >= (3, 10)"];
export const PYTHON_SKIP_REASON = "Python 3.10+ not found; install python or set HARNESS_TEST_PYTHON (HARNESS_REQUIRE_PYTHON=1 to fail instead)";

export function requirePythonEnabled(value) {
  return !["", "0", "false", "no", "off"].includes(String(value ?? "").trim().toLowerCase());
}

export function probePython(command, prefix) {
  const result = spawnSync(command, [...prefix, ...PYTHON_PROBE], { encoding: "utf8", timeout: 10_000, shell: false });
  return !result.error && result.status === 0;
}

// 戻り値: { outcome: "use", command, prefix } | { outcome: "fail", message } | { outcome: "skip", message }
export function resolvePython(env = process.env, probe = probePython) {
  for (const [command, prefix] of pythonCandidates(env)) {
    if (probe(command, prefix)) return { outcome: "use", command, prefix };
  }
  const configured = String(env.HARNESS_TEST_PYTHON ?? "").trim();
  if (configured) {
    return { outcome: "fail", message: `HARNESS_TEST_PYTHON=${configured} does not run Python 3.10+; fix or unset it (fallback candidates are not tried).` };
  }
  if (requirePythonEnabled(env.HARNESS_REQUIRE_PYTHON)) {
    return { outcome: "fail", message: `${PYTHON_SKIP_REASON}; HARNESS_REQUIRE_PYTHON=${String(env.HARNESS_REQUIRE_PYTHON).trim()} forbids skipping.` };
  }
  return { outcome: "skip", message: PYTHON_SKIP_REASON };
}

// テストの冒頭で呼ぶ。使える Python があれば { command, prefix } を返す。
// 無ければ理由付きで t.skip して null を返す（呼び出し側は return する）。fail の時は assert.fail で落とす。
// 既定（process.env と実際の spawn）の判定は 1 プロセスに 1 回だけ行う。
let cached = null;
export function requirePython(t, options = {}) {
  const resolution = options.env || options.probe
    ? resolvePython(options.env ?? process.env, options.probe ?? probePython)
    : (cached ??= resolvePython());
  if (resolution.outcome === "use") return { command: resolution.command, prefix: resolution.prefix };
  if (resolution.outcome === "skip") { t.skip(resolution.message); return null; }
  assert.fail(resolution.message);
}

export function runPython(python, args, options = {}) {
  return spawnSync(python.command, [...python.prefix, ...args], {
    encoding: "utf8", timeout: 30_000, shell: false, ...options,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...(options.env ?? {}) },
  });
}
