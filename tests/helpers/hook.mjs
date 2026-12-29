// hook（tools/agent-hook.mjs）を一時のコピーで起動する試験の補助。tests/hooks.test.mjs の fixture・invoke と同じ作り。
// 一時フォルダーに tools/agent-hook.mjs と tools/lib だけを写し、そこで hook を起こす（ハーネス本体の hook は動かさない）。
import "./real-node-env.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

export const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const PRODUCT_CONFIG = { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" };

// 一時フォルダーの名前の頭（prefix）は、最後のハイフンの直後を数字にする（乱数の英字が続くと、名前の一部が旗の束 -…r…f に見えて、拒否の理由の文が変わる事がある）。
// product: 真なら product.config.json を置く（案件）。schemas: 真なら harness/schemas も写す（基盤の決め事を読む時）。
export async function hookFixture(t, { product = false, schemas = false, prefix = "harness-hook-gate-0" } = {}) {
  const temporaryBase = await realpath(tmpdir());
  const root = await mkdtemp(join(temporaryBase, prefix));
  t.after(async () => {
    assert.ok(root.startsWith(`${temporaryBase}${sep}`));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "tools"), { recursive: true });
  await cp(join(repository, "tools/agent-hook.mjs"), join(root, "tools/agent-hook.mjs"));
  await cp(join(repository, "tools/lib"), join(root, "tools/lib"), { recursive: true });
  if (schemas) await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  if (product) await put(root, "product.config.json", PRODUCT_CONFIG);
  return root;
}

export async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
}

// 無人の印（HARNESS_LOOP_ID・HARNESS_DRIVE_ID）は既定で空にし、env で渡した時だけ付ける。stdout は raw に残し、JSON は output（空なら {}）。
export function invoke(root, provider, payload, env = {}) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [join(root, "tools/agent-hook.mjs"), "policy", "--provider", provider], {
    cwd: root, encoding: "utf8", shell: false, timeout: 60_000,
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: { ...process.env, HARNESS_LOOP_ID: "", HARNESS_SESSION_ID: "", HARNESS_DRIVE_ID: "", HARNESS_DRIVE_TASK: "", ...env },
  });
  const elapsed = performance.now() - started;
  const raw = (result.stdout ?? "").trim();
  return { ...result, raw, elapsed, output: raw ? JSON.parse(raw) : {} };
}

// invoke と同じ起こし方を、同時にいくつも走らせる形（時間の予算の試験で、予算まで待つ hook を並べて待つ）。
export function invokeAsync(root, provider, payload, env = {}) {
  return new Promise((resolvePromise) => {
    const started = performance.now();
    const child = spawn(process.execPath, [join(root, "tools/agent-hook.mjs"), "policy", "--provider", provider], {
      cwd: root, shell: false,
      env: { ...process.env, HARNESS_LOOP_ID: "", HARNESS_SESSION_ID: "", HARNESS_DRIVE_ID: "", HARNESS_DRIVE_TASK: "", ...env },
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const killer = setTimeout(() => child.kill(), 60_000);
    child.on("close", (status) => {
      clearTimeout(killer);
      const elapsed = performance.now() - started;
      const raw = stdout.trim();
      resolvePromise({ status, stdout, stderr, raw, elapsed, output: raw ? JSON.parse(raw) : {} });
    });
    child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
}

// シェルのツールの入力。claude は Bash（bash）か PowerShell、copilot は powershell。shell で cmd・分からないツールも選べる。
export function shellPayload(provider, shell, command, extra = {}) {
  const tool = shell === "powershell" ? (provider === "claude" ? "PowerShell" : "powershell") : shell === "cmd" ? "cmd" : shell === "unknown" ? "run_in_terminal" : provider === "claude" ? "Bash" : "bash";
  return provider === "claude" ? { tool_name: tool, tool_input: { command }, ...extra } : { toolName: tool, toolArgs: { command }, ...extra };
}

export const decisionOf = result => result.output.permissionDecision ?? result.output.hookSpecificOutput?.permissionDecision ?? "none";
export const reasonOf = result => result.output.permissionDecisionReason ?? result.output.hookSpecificOutput?.permissionDecisionReason ?? "";

// 両方の形（トップレベルと hookSpecificOutput）が同じ判定と理由を持つ。
export function assertDecision(result, decision, message) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output.permissionDecision, decision, `${message}: ${result.raw.slice(0, 300)}`);
  assert.equal(result.output.hookSpecificOutput?.permissionDecision, decision, message);
  assert.equal(result.output.hookSpecificOutput?.hookEventName, "PreToolUse", message);
  assert.equal(result.output.hookSpecificOutput?.permissionDecisionReason, result.output.permissionDecisionReason, message);
  assert.ok(result.output.permissionDecisionReason, message);
}
export const assertDenied = (result, message) => assertDecision(result, "deny", message);
export const assertAsked = (result, message) => assertDecision(result, "ask", message);
// 関門に当たらない時は今どおり何も出さない（Claude Code は空、Copilot は {}）。
export function assertNothing(result, provider, message) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.raw, provider === "copilot" ? "{}" : "", `${message}: ${result.raw.slice(0, 300)}`);
}
