// provider の起動引数。実 provider は起動しない。PATH は一時フォルダーの空ファイルか exists の注入で作る。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { profileEnvironment } from "../tools/lib/databricks.mjs";
import {
  CANARY_COPILOT_DENY_TOOLS, CLAUDE_ALLOWED_TOOLS, LAUNCH_TABLE, LAUNCH_TABLE_SLOTS, childEnvironment, detectProvider, launchArgs, launchProfiles, promptLine, resolveExecutable,
} from "../tools/lib/provider-launch.mjs";
import { DEFAULT_COPILOT_AI_CREDITS } from "../tools/lib/loop-budget.mjs";
import { existsSync } from "node:fs";
import { readAgentDefinitions } from "../tools/lib/agent-definitions.mjs";

// drive の copilot の常時 deny（役割ごと）。正本 harness/agents の unattended-deny で導く。
const COPILOT_DENY_TOOLS = Object.freeze(Object.fromEntries(Object.entries(launchProfiles()).map(([role, profile]) => [role, profile.copilotDenyTools])));

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const posixLookup = (files) => ({ env: { PATH: "/opt/a:/opt/b" }, platform: "linux", exists: (path) => files.includes(path) });
const ids = { driveId: "drive-20261104-0001", sessionId: "S-0001", task: "T-01" };
// usageFile は copilot の 2 行の --usage-output-file（drive が証拠のフォルダーの path を渡す）。claude の行は使わない。
const USAGE_FILE = "/repo/work/evidence/drive/s/T-01-1/implementer.usage.json";
const base = (overrides = {}) => ({
  executable: "/opt/bin/claude", promptPath: "/repo/work/evidence/drive/s/T-01-1.implementer.prompt.md",
  cwd: "/repo/tmp/worktrees/T-01", root: "/repo", maxUsd: 2, env: { PATH: "/usr/bin" }, platform: "linux", usageFile: USAGE_FILE, ...ids, ...overrides,
});
const after = (args, flag) => args[args.indexOf(flag) + 1];

test("検知の順: --provider が作業記録と PATH より先", () => {
  const found = detectProvider({ provider: "copilot", sessionProvider: "claude", ...posixLookup(["/opt/a/claude", "/opt/b/copilot"]) });
  assert.deepEqual(found, { provider: "copilot", executable: "/opt/b/copilot", source: "option" });
});

test("検知の順: 作業記録の provider（claude / copilot）が PATH の順より先", () => {
  const found = detectProvider({ sessionProvider: "copilot", ...posixLookup(["/opt/a/claude", "/opt/a/copilot"]) });
  assert.deepEqual(found, { provider: "copilot", executable: "/opt/a/copilot", source: "session" });
});

test("検知の順: 作業記録が claude / copilot 以外なら無視して PATH の claude、次に copilot", () => {
  for (const sessionProvider of ["unspecified", "codex", "manual", "vscode", undefined]) {
    assert.deepEqual(detectProvider({ sessionProvider, ...posixLookup(["/opt/b/claude", "/opt/a/copilot"]) }),
      { provider: "claude", executable: "/opt/b/claude", source: "path" }, String(sessionProvider));
  }
  assert.deepEqual(detectProvider({ sessionProvider: "codex", ...posixLookup(["/opt/b/copilot"]) }),
    { provider: "copilot", executable: "/opt/b/copilot", source: "path" });
});

test("不正な --provider は拒否する", () => {
  for (const provider of ["codex", "manual", "Claude", "claude "]) {
    assert.throws(() => detectProvider({ provider, ...posixLookup(["/opt/a/claude"]) }), (error) => error.code === "provider-invalid", provider);
  }
});

test("見つからない時は provider-missing の例外（理由は日本語）", () => {
  assert.throws(() => detectProvider({ ...posixLookup([]) }), (error) => error.code === "provider-missing" && /見つかりません/.test(error.message));
  assert.throws(() => detectProvider({ provider: "claude", ...posixLookup(["/opt/a/copilot"]) }), (error) => error.code === "provider-missing");
  assert.throws(() => detectProvider({ sessionProvider: "claude", ...posixLookup(["/opt/a/copilot"]) }), (error) => error.code === "provider-missing");
});

test("vscode は実行ファイルが要らない", () => {
  assert.deepEqual(detectProvider({ provider: "vscode", ...posixLookup([]) }), { provider: "vscode", executable: null, source: "option" });
});

test("実際のフォルダーの空ファイルを PATH から見つける（既定の exists）", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "provider-launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const windows = process.platform === "win32";
  const file = join(root, windows ? "copilot.cmd" : "copilot");
  await writeFile(file, "");
  // 同じ名前のフォルダーはファイルではないので候補にしない。
  await mkdir(join(root, windows ? "claude.cmd" : "claude"));
  const env = windows ? { Path: root, PATHEXT: ".EXE;.CMD" } : { PATH: root };
  assert.equal(resolveExecutable("claude", { env }), null);
  assert.deepEqual(detectProvider({ env }), { provider: "copilot", executable: file, source: "path" });
});

test("Windows は PATHEXT の順で拡張子を試し、PATH の順を先にする", () => {
  const env = { Path: 'C:\\a;relative\\bin;"C:\\b c";C:\\d', PATHEXT: ".EXE;.CMD" };
  const lookup = (files) => ({ env, platform: "win32", exists: (path) => files.includes(path) });
  assert.equal(resolveExecutable("claude", lookup(["C:\\b c\\claude.cmd"])), "C:\\b c\\claude.cmd");
  assert.equal(resolveExecutable("claude", lookup(["C:\\a\\claude.cmd", "C:\\d\\claude.exe"])), "C:\\a\\claude.cmd");
  assert.equal(resolveExecutable("claude", lookup(["C:\\d\\claude.cmd", "C:\\d\\claude.exe"])), "C:\\d\\claude.exe");
  assert.equal(resolveExecutable("claude", lookup(["relative\\bin\\claude.exe"])), null, "相対の PATH 要素は使わない");
  assert.equal(resolveExecutable("claude", lookup(["C:\\a\\claude.bat"])), null, "PATHEXT に無い拡張子は試さない");
  // PATHEXT が無ければ既定（.COM;.EXE;.BAT;.CMD）。
  assert.equal(resolveExecutable("claude", { env: { PATH: "C:\\a" }, platform: "win32", exists: (path) => path === "C:\\a\\claude.bat" }), "C:\\a\\claude.bat");
  assert.deepEqual(detectProvider({ platform: "win32", env, exists: (path) => path === "C:\\d\\copilot.cmd" }),
    { provider: "copilot", executable: "C:\\d\\copilot.cmd", source: "path" });
});

test("Windows で .cmd / .bat は ComSpec /d /s /c の 1 本の文字列で包む", () => {
  const executable = "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd";
  const promptPath = "C:\\repo\\work\\evidence\\drive\\s\\T-01-1.implementer.prompt.md";
  const launched = launchArgs(base({ provider: "claude", role: "implementer", platform: "win32", executable, promptPath,
    cwd: "C:\\repo\\tmp\\worktrees\\T-01", env: { ComSpec: "C:\\Windows\\system32\\cmd.exe", Path: "C:\\Windows" } }));
  assert.equal(launched.command, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(launched.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(launched.args.length, 4);
  assert.equal(launched.windowsVerbatimArguments, true);
  const line = launched.args[3];
  assert.ok(line.startsWith(`""${executable}" "-p" "${promptPath} の指示を`), line);
  assert.ok(line.endsWith(`"--max-budget-usd" "2""`), line);
  assert.deepEqual(launched.display, [launched.command, ...launched.args]);
  const bat = launchArgs(base({ provider: "copilot", role: "reviewer", platform: "win32", executable: "C:\\x\\copilot.BAT", env: {} }));
  assert.equal(bat.command, "cmd.exe", "ComSpec が無ければ cmd.exe");
  const exe = launchArgs(base({ provider: "claude", role: "implementer", platform: "win32", executable: "C:\\x\\claude.exe" }));
  assert.equal(exe.command, "C:\\x\\claude.exe");
  assert.equal(exe.windowsVerbatimArguments, false);
  assert.equal(after(exe.args, "-p"), promptLine(base().promptPath));
});

test("cmd.exe 経由では引用を壊すメタ文字を含む引数を拒否する（.exe はそのまま）", () => {
  for (const mark of ['"', "%", "!", "^", "&", "|", "<", ">"]) {
    const promptPath = `C:\\repo\\a${mark}b.prompt.md`;
    assert.throws(() => launchArgs(base({ provider: "claude", role: "implementer", platform: "win32", executable: "C:\\x\\claude.cmd", promptPath })),
      (error) => error.code === "provider-launch-unsafe", mark);
    assert.doesNotThrow(() => launchArgs(base({ provider: "claude", role: "implementer", platform: "win32", executable: "C:\\x\\claude.exe", promptPath })), mark);
  }
  assert.throws(() => launchArgs(base({ provider: "claude", role: "implementer", platform: "win32", executable: "C:\\x%PATH%\\claude.cmd" })),
    (error) => error.code === "provider-launch-unsafe");
  assert.throws(() => launchArgs(base({ provider: "claude", role: "implementer", promptPath: "a\nb" })), (error) => error.code === "provider-launch-invalid");
});

test("起動引数の表は provider × role の 4 行で 1 か所", () => {
  assert.deepEqual(Object.keys(LAUNCH_TABLE).sort(), ["claude/implementer", "claude/reviewer", "copilot/implementer", "copilot/reviewer"]);
  assert.ok(Object.isFrozen(LAUNCH_TABLE));
  for (const [key, row] of Object.entries(LAUNCH_TABLE)) assert.equal(row.cwd, key.endsWith("/implementer") ? "worktree" : "root", key);
});

test("表の形: cwd・--agent・費用の上限・deny・prompt の 1 行", () => {
  const promptPath = base().promptPath;
  for (const provider of ["claude", "copilot"]) {
    for (const role of ["implementer", "reviewer"]) {
      const label = `${provider}/${role}`;
      const launched = launchArgs(base({ provider, role, executable: `/opt/bin/${provider}` }));
      const expectedCwd = role === "implementer" ? "/repo/tmp/worktrees/T-01" : "/repo";
      assert.equal(launched.cwd, expectedCwd, label);
      assert.equal(launched.command, `/opt/bin/${provider}`, label);
      assert.equal(after(launched.args, "-p"), promptLine(promptPath), label);
      assert.ok(promptLine(promptPath).includes(promptPath));
      assert.equal(after(launched.args, "--output-format"), "json", label);
      assert.equal(launched.args.includes("--agent"), role === "reviewer", label);
      if (role === "reviewer") assert.equal(after(launched.args, "--agent"), "independent-verifier", label);
      assert.deepEqual(launched.display, [launched.command, ...launched.args], label);
      if (provider === "claude") {
        assert.equal(after(launched.args, "--max-budget-usd"), "2", label);
        // default では allow の無い案件で Write も Bash も断られる。dontAsk と役割ごとの allowedTools にする。
        assert.equal(after(launched.args, "--permission-mode"), "dontAsk", label);
        assert.ok(!launched.args.includes("default"), `${label}: --permission-mode default を含まない`);
        const allowedAt = launched.args.indexOf("--allowedTools");
        assert.ok(allowedAt > 0, `${label}: --allowedTools がある`);
        assert.deepEqual(launched.args.slice(allowedAt + 1, allowedAt + 1 + CLAUDE_ALLOWED_TOOLS[role].length), [...CLAUDE_ALLOWED_TOOLS[role]], label);
        assert.equal(launched.args[allowedAt + 1 + CLAUDE_ALLOWED_TOOLS[role].length], "--disallowedTools", `${label}: allowedTools の後ろは --disallowedTools`);
        assert.ok(launched.args.includes("--no-session-persistence"), label);
        assert.ok(!launched.args.includes("--max-ai-credits") && !launched.args.includes("-C"), label);
        // claude にも copilot と同じものを止める --disallowedTools を付ける（両役割）。
        const at = launched.args.indexOf("--disallowedTools");
        assert.ok(at > 0, `${label}: --disallowedTools がある`);
        assert.deepEqual(launched.args.slice(at + 1, at + 4), ["Bash(git push:*)", "Bash(databricks:*)", "Bash(gh:*)"], label);
        assert.equal(launched.args[at + 4]?.startsWith("--"), true, `${label}: deny の後ろは次の旗`);
        assert.ok(!launched.args.includes("--deny-tool"), label);
      } else {
        assert.equal(after(launched.args, "-C"), expectedCwd, label);
        assert.equal(after(launched.args, "--max-ai-credits"), "30", `${label}: 既定 30（copilot の最小値）`);
        assert.equal(after(launched.args, "--max-ai-credits"), String(DEFAULT_COPILOT_AI_CREDITS), label);
        // --no-remote は copilot 1.0.105 で削除済み。--no-remote-export は残す。
        assert.ok(launched.args.includes("--allow-all-tools") && launched.args.includes("--no-remote-export"), label);
        assert.ok(!launched.args.includes("--no-remote"), `${label}: --no-remote を含まない`);
        assert.ok(!launched.args.includes("--allowedTools") && !launched.args.includes("--permission-mode"), label);
        const at = launched.args.indexOf("--deny-tool");
        assert.deepEqual(launched.args.slice(at + 1, at + 1 + COPILOT_DENY_TOOLS[role].length), [...COPILOT_DENY_TOOLS[role]], label);
        assert.equal(launched.args[at + 1 + COPILOT_DENY_TOOLS[role].length]?.startsWith("--"), true, `${label}: deny の後ろは次の旗`);
        assert.equal(launched.args.includes("--autopilot"), role === "implementer", label);
        assert.ok(!launched.args.includes("--max-budget-usd"), label);
        assert.ok(!launched.args.includes("--disallowedTools"), label);
      }
    }
  }
  const credits = launchArgs(base({ provider: "copilot", role: "implementer", maxAiCredits: 45 }));
  assert.equal(after(credits.args, "--max-ai-credits"), "45");
});

test("claude の 2 行は dontAsk と役割ごとの allowedTools を持ち、default を含まない。copilot の 2 行は --no-remote を含まない", () => {
  for (const [key, row] of Object.entries(LAUNCH_TABLE)) {
    const [provider, role] = key.split("/");
    if (provider === "claude") {
      assert.equal(row.argv[row.argv.indexOf("--permission-mode") + 1], "dontAsk", key);
      assert.ok(!row.argv.includes("default"), `${key}: --permission-mode default を含まない`);
      const at = row.argv.indexOf("--allowedTools");
      assert.ok(at > 0, key);
      assert.deepEqual(row.argv.slice(at + 1, at + 1 + CLAUDE_ALLOWED_TOOLS[role].length), [...CLAUDE_ALLOWED_TOOLS[role]], key);
    } else {
      assert.ok(!row.argv.includes("--no-remote"), `${key}: --no-remote を含まない`);
      assert.ok(row.argv.includes("--no-remote-export"), key);
      assert.ok(!row.argv.includes("--allowedTools"), key);
    }
  }
  assert.ok(Object.isFrozen(CLAUDE_ALLOWED_TOOLS));
  assert.deepEqual(Object.keys(CLAUDE_ALLOWED_TOOLS).sort(), ["implementer", "reviewer"]);
  for (const tools of Object.values(CLAUDE_ALLOWED_TOOLS)) assert.ok(Object.isFrozen(tools));
  assert.deepEqual([...CLAUDE_ALLOWED_TOOLS.implementer], [
    "Read", "Glob", "Grep", "Edit", "Write", "Bash(node:*)", "Bash(npm:*)",
    "Bash(git add:*)", "Bash(git commit:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)",
  ]);
  assert.deepEqual([...CLAUDE_ALLOWED_TOOLS.reviewer], [
    "Read", "Glob", "Grep", "Bash(node:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)",
  ]);
  // reviewer は編集・commit・npm を許さない。どちらの役割も push・databricks・gh を allow に入れない（deny が常に止める）。
  for (const tool of ["Edit", "Write", "Bash(npm:*)", "Bash(git add:*)", "Bash(git commit:*)"]) assert.ok(!CLAUDE_ALLOWED_TOOLS.reviewer.includes(tool), `reviewer: ${tool}`);
  for (const [role, tools] of Object.entries(CLAUDE_ALLOWED_TOOLS)) {
    for (const tool of tools) assert.ok(!/git push|databricks|gh:|^Bash\(\*?\)$|^Bash$/.test(tool), `${role}: ${tool} は allow に入れない`);
  }
});

test("copilot の子の環境にだけ GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true を足し、claude には足さない", () => {
  const env = { PATH: "/usr/bin", DATABRICKS_TOKEN: "dapi-secret", github_copilot_prompt_mode_repo_hooks: "false" };
  for (const role of ["implementer", "reviewer"]) {
    const copilot = launchArgs(base({ provider: "copilot", role, executable: "/opt/bin/copilot", env }));
    assert.equal(copilot.env.GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS, "true", role);
    assert.equal(Object.keys(copilot.env).filter((name) => name.toUpperCase() === "GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS").length, 1, `${role}: 大文字小文字違いを残さない`);
    assert.ok(!("DATABRICKS_TOKEN" in copilot.env), `${role}: 資格情報の除去は変わらない`);
    assert.equal(copilot.env.HARNESS_DRIVE_TASK, ids.task, role);
    const claude = launchArgs(base({ provider: "claude", role, env: { PATH: "/usr/bin" } }));
    assert.ok(!Object.keys(claude.env).some((name) => name.toUpperCase() === "GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS"), `${role}: claude には足さない`);
  }
  assert.equal(env.github_copilot_prompt_mode_repo_hooks, "false", "渡した env は変えない");
});

test("canary の deny 一覧は check-copilot-preparation.mjs の --deny-tool の並びと同じで、drive の役割ごとの一覧はその部分集合（write・npm・npx を含まない）", async () => {
  const source = await readFile(join(repository, "tools", "check-copilot-preparation.mjs"), "utf8");
  const match = source.match(/'--deny-tool',((?:\s*'[^']*',)+?)\s*'--deny-url'/);
  assert.ok(match, "--deny-tool の並びが見つからない");
  assert.deepEqual([...match[1].matchAll(/'([^']*)'/g)].map((item) => item[1]), [...CANARY_COPILOT_DENY_TOOLS]);
  assert.deepEqual(Object.keys(COPILOT_DENY_TOOLS).sort(), ["implementer", "reviewer"]);
  assert.ok(Object.isFrozen(COPILOT_DENY_TOOLS));
  for (const [role, tools] of Object.entries(COPILOT_DENY_TOOLS)) {
    assert.ok(Object.isFrozen(tools), role);
    assert.ok(tools.length > 0, role);
    for (const tool of tools) assert.ok(CANARY_COPILOT_DENY_TOOLS.includes(tool), `${role}: ${tool} は canary の一覧に無い`);
    for (const tool of ["write", "shell(npm:*)", "shell(npx:*)"]) assert.ok(!tools.includes(tool), `${role}: ${tool} を止めると実装・テスト・検査の回し直しができない`);
    for (const tool of ["shell(git push)", "shell(databricks:*)", "shell(gh:*)"]) assert.ok(tools.includes(tool), `${role}: ${tool} は常に止める`);
  }
});

test("無人起動の deny は正本 harness/agents の unattended-deny から導き、今の 3 つと文字列が一致する", () => {
  const profiles = launchProfiles();
  assert.deepEqual(Object.keys(profiles).sort(), ["implementer", "reviewer"]);
  const definitions = readAgentDefinitions();
  for (const role of ["implementer", "reviewer"]) {
    const owner = definitions.find((item) => item.launchRole === role);
    assert.ok(owner, `${role}: launch-role の定義がある`);
    assert.equal(profiles[role].agent, owner.id, role);
    assert.deepEqual([...owner.unattendedDeny], ["git push", "databricks", "gh"], `${role}: 正本の unattended-deny`);
    assert.deepEqual([...profiles[role].copilotDenyTools], ["shell(git push)", "shell(databricks:*)", "shell(gh:*)"], role);
    assert.deepEqual([...profiles[role].claudeDisallowedTools], ["Bash(git push:*)", "Bash(databricks:*)", "Bash(gh:*)"], role);
    assert.ok(Object.isFrozen(profiles[role].copilotDenyTools) && Object.isFrozen(profiles[role].claudeDisallowedTools), role);
  }
  assert.equal(profiles.reviewer.agent, "independent-verifier");
  assert.equal(profiles.implementer.agent, "implementer");
});

test("LAUNCH_TABLE の --agent は reviewer の行だけで、値（launch-role: reviewer の id）は harness/agents/<値>.md がある", () => {
  const profiles = launchProfiles();
  for (const [key, row] of Object.entries(LAUNCH_TABLE)) {
    const at = row.argv.indexOf("--agent");
    assert.equal(at >= 0, key.endsWith("/reviewer"), `${key}: --agent は reviewer だけ`);
    if (at < 0) continue;
    const slot = row.argv[at + 1];
    assert.equal(slot, LAUNCH_TABLE_SLOTS.AGENT, `${key}: --agent の値は正本から差し込む`);
    const value = profiles[key.split("/")[1]].agent;
    assert.ok(existsSync(join(repository, "harness", "agents", `${value}.md`)), `${key}: harness/agents/${value}.md がある`);
  }
  for (const provider of ["claude", "copilot"]) {
    const launched = launchArgs(base({ provider, role: "reviewer", executable: `/opt/bin/${provider}` }));
    assert.ok(existsSync(join(repository, "harness", "agents", `${after(launched.args, "--agent")}.md`)), provider);
  }
});

test("deny は正本から導く（定義を変えると起動引数が変わる）。役割ごとに自分の定義を使い、空の unattended-deny や読めない正本は起動を拒否する", async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "provider-launch-agents-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const agent = (id, role, deny) => `---\nid: ${id}\ndescription: 試験の定義。報告は日本語。\ntools: read, search, execute\nlaunch-role: ${role}\n${deny === undefined ? "" : `unattended-deny: ${deny}\n`}---\n\n本文\n`;
  await writeFile(join(directory, "builder.md"), agent("builder", "implementer", "git push, terraform"));
  await writeFile(join(directory, "checker.md"), agent("checker", "reviewer", "rm -rf, gh"));
  const options = { agentsDirectory: directory };
  const copilotImpl = launchArgs(base({ provider: "copilot", role: "implementer", executable: "/opt/bin/copilot", ...options }));
  const at = copilotImpl.args.indexOf("--deny-tool");
  assert.deepEqual(copilotImpl.args.slice(at + 1, at + 3), ["shell(git push)", "shell(terraform:*)"]);
  assert.equal(copilotImpl.args[at + 3], "--autopilot");
  const claudeReviewer = launchArgs(base({ provider: "claude", role: "reviewer", ...options }));
  assert.equal(after(claudeReviewer.args, "--agent"), "checker");
  const dt = claudeReviewer.args.indexOf("--disallowedTools");
  assert.deepEqual(claudeReviewer.args.slice(dt + 1, dt + 3), ["Bash(rm -rf:*)", "Bash(gh:*)"]);
  const claudeImpl = launchArgs(base({ provider: "claude", role: "implementer", ...options }));
  assert.ok(!claudeImpl.args.includes("--agent"));
  // 既定の正本（キャッシュ）は試験用のフォルダーで変わらない
  assert.deepEqual([...launchProfiles().implementer.copilotDenyTools], ["shell(git push)", "shell(databricks:*)", "shell(gh:*)"]);
  await writeFile(join(directory, "checker.md"), agent("checker", "reviewer"));
  assert.throws(() => launchArgs(base({ provider: "claude", role: "reviewer", ...options })), (error) => error.code === "provider-launch-invalid" && /unattended-deny が空/.test(error.message));
  await writeFile(join(directory, "checker.md"), agent("checker", "implementer", "gh"));
  assert.throws(() => launchArgs(base({ provider: "copilot", role: "implementer", executable: "/opt/bin/copilot", ...options })), (error) => error.code === "provider-launch-invalid" && /launch-role: implementer が複数/.test(error.message));
  await writeFile(join(directory, "checker.md"), agent("checker", "none", "gh"));
  assert.throws(() => launchArgs(base({ provider: "claude", role: "reviewer", ...options })), (error) => error.code === "provider-launch-invalid" && /launch-role: reviewer の定義が harness\/agents に無い/.test(error.message));
});

test("claude は maxUsd が必須（正の有限数）、copilot の費用も正の数", () => {
  for (const maxUsd of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "", "abc"]) {
    assert.throws(() => launchArgs(base({ provider: "claude", role: "implementer", maxUsd })), (error) => error.code === "provider-launch-invalid", String(maxUsd));
  }
  assert.throws(() => launchArgs(base({ provider: "copilot", role: "reviewer", maxAiCredits: 0 })), (error) => error.code === "provider-launch-invalid");
  assert.doesNotThrow(() => launchArgs(base({ provider: "copilot", role: "reviewer", maxUsd: undefined })));
});

test("copilot の --max-ai-credits は 30 未満を provider-launch-invalid で拒み、30 以上は今どおり渡す", () => {
  for (const role of ["implementer", "reviewer"]) {
    for (const maxAiCredits of [12, "29", 29.99, 0.000075, 1]) {
      assert.throws(() => launchArgs(base({ provider: "copilot", role, maxAiCredits })), (error) => error.code === "provider-launch-invalid" && /--max-ai-credits は 30 以上で指定してください（Copilot CLI の最小値）/.test(error.message), `${role}: ${maxAiCredits}`);
    }
    for (const [maxAiCredits, sent] of [[30, "30"], ["30", "30"], [30.5, "30.5"], [9999, "9999"], [10000, "10000"]]) {
      assert.equal(after(launchArgs(base({ provider: "copilot", role, maxAiCredits })).args, "--max-ai-credits"), sent, `${role}: ${maxAiCredits}`);
    }
  }
  // claude は --max-ai-credits を使わないので、値があっても見ない（--max-usd だけ）。
  assert.doesNotThrow(() => launchArgs(base({ provider: "claude", role: "implementer", maxAiCredits: 12 })));
});

test("vscode・不正な role・cwd の欠落は起動の組み立てを拒否する", () => {
  assert.throws(() => launchArgs(base({ provider: "vscode", role: "implementer" })), (error) => error.code === "vscode-handoff");
  assert.throws(() => launchArgs(base({ provider: "codex", role: "implementer" })), (error) => error.code === "provider-invalid");
  assert.throws(() => launchArgs(base({ provider: "claude", role: "planner" })), (error) => error.code === "provider-launch-invalid");
  assert.throws(() => launchArgs(base({ provider: "claude", role: "implementer", cwd: undefined })), (error) => error.code === "provider-launch-invalid");
  assert.throws(() => launchArgs(base({ provider: "claude", role: "reviewer", root: "" })), (error) => error.code === "provider-launch-invalid");
  assert.throws(() => launchArgs(base({ provider: "claude", role: "implementer", driveId: undefined })), (error) => error.code === "provider-launch-invalid");
});

// ---- モデルと effort の差し込み ------------------------------------------------------

const MODEL_FLAGS = ["--model", "--effort", "--reasoning-effort", "--fallback-model"];
// 段の差し込みが入る前の 4 行の引数（canary で確かめた形）。copilot の 2 行の --usage-output-file だけが足された。
const BEFORE = {
  "claude/implementer": ["-p", "P", "--permission-mode", "dontAsk", "--allowedTools", ...CLAUDE_ALLOWED_TOOLS.implementer, "--disallowedTools", "Bash(git push:*)", "Bash(databricks:*)", "Bash(gh:*)", "--output-format", "json", "--no-session-persistence", "--max-budget-usd", "2"],
  "claude/reviewer": ["-p", "P", "--agent", "independent-verifier", "--permission-mode", "dontAsk", "--allowedTools", ...CLAUDE_ALLOWED_TOOLS.reviewer, "--disallowedTools", "Bash(git push:*)", "Bash(databricks:*)", "Bash(gh:*)", "--output-format", "json", "--no-session-persistence", "--max-budget-usd", "2"],
  "copilot/implementer": ["-p", "P", "-C", "/repo/tmp/worktrees/T-01", "--allow-all-tools", "--deny-tool", "shell(git push)", "shell(databricks:*)", "shell(gh:*)", "--autopilot", "--max-ai-credits", "30", "--output-format", "json", "--no-remote-export"],
  "copilot/reviewer": ["-p", "P", "-C", "/repo", "--agent", "independent-verifier", "--allow-all-tools", "--deny-tool", "shell(git push)", "shell(databricks:*)", "shell(gh:*)", "--max-ai-credits", "30", "--output-format", "json", "--no-remote-export"],
};
const withoutPrompt = (args) => args.map((arg, index) => args[index - 1] === "-p" ? "P" : arg);

test("段の設定が無い時、4 行ともモデルと effort の旗が付かず、今の引数からの違いは copilot の 2 行の --usage-output-file だけ", () => {
  for (const provider of ["claude", "copilot"]) {
    for (const role of ["implementer", "reviewer"]) {
      const key = `${provider}/${role}`;
      for (const options of [{}, { model: null, effort: null }, { model: undefined, effort: undefined }]) {
        const launched = launchArgs(base({ provider, role, executable: `/opt/bin/${provider}`, ...options }));
        for (const flag of MODEL_FLAGS) assert.ok(!launched.args.includes(flag), `${key}: ${flag} が付かない`);
        const expected = provider === "copilot" ? [...BEFORE[key], "--usage-output-file", USAGE_FILE] : BEFORE[key];
        assert.deepEqual(withoutPrompt(launched.args), expected, key);
      }
    }
  }
  // copilot は usage のファイルが無いと起こさない（実際のモデルを記録できないため）。claude は要らない。
  for (const role of ["implementer", "reviewer"]) {
    assert.throws(() => launchArgs(base({ provider: "copilot", role, usageFile: undefined })), (error) => error.code === "provider-launch-invalid", role);
    assert.doesNotThrow(() => launchArgs(base({ provider: "claude", role, usageFile: undefined })), role);
  }
});

test("段の設定がある時、implementer の行だけに --model と effort の旗が設定した分だけ付き、reviewer の行は拒否し、--fallback-model はどこにも付かない", () => {
  const cases = [
    [{ model: "haiku", effort: "medium" }, { claude: ["--model", "haiku", "--effort", "medium"], copilot: ["--model", "haiku", "--reasoning-effort", "medium"] }],
    [{ model: "claude-sonnet-5-5" }, { claude: ["--model", "claude-sonnet-5-5"], copilot: ["--model", "claude-sonnet-5-5"] }],
    [{ effort: "high" }, { claude: ["--effort", "high"], copilot: ["--reasoning-effort", "high"] }],
  ];
  for (const [options, expected] of cases) {
    for (const provider of ["claude", "copilot"]) {
      const label = `${provider} ${JSON.stringify(options)}`;
      const launched = launchArgs(base({ provider, role: "implementer", executable: `/opt/bin/${provider}`, ...options }));
      const flags = launched.args.filter((arg, index) => MODEL_FLAGS.includes(arg) || MODEL_FLAGS.includes(launched.args[index - 1]));
      assert.deepEqual(flags, expected[provider], label);
      assert.ok(!launched.args.includes("--fallback-model"), label);
      // 差し込みを除けば、設定の無い時と同じ引数。
      const rest = launched.args.filter((arg, index) => !MODEL_FLAGS.includes(arg) && !MODEL_FLAGS.includes(launched.args[index - 1]));
      assert.deepEqual(withoutPrompt(rest), provider === "copilot" ? [...BEFORE[`${provider}/implementer`], "--usage-output-file", USAGE_FILE] : BEFORE[`${provider}/implementer`], label);
      // reviewer に渡すと起こさない（独立レビューは継承のまま）。
      assert.throws(() => launchArgs(base({ provider, role: "reviewer", executable: `/opt/bin/${provider}`, ...options })), (error) => error.code === "provider-launch-invalid" && /独立レビュー/.test(error.message), label);
    }
  }
  // 表の上でも、モデルの差し込み先は implementer の行だけ。
  for (const [key, row] of Object.entries(LAUNCH_TABLE)) {
    assert.equal(row.argv.includes(LAUNCH_TABLE_SLOTS.MODEL_ARGS), key.endsWith("/implementer"), key);
    assert.equal(row.argv.includes(LAUNCH_TABLE_SLOTS.USAGE_FILE), key.startsWith("copilot/"), key);
    assert.ok(!row.argv.includes("--fallback-model"), key);
  }
});

test("モデルと effort の値は 1 語の名前と provider の旗が受ける値だけを受け、cmd.exe で壊れる文字を通さない", () => {
  for (const model of ["haiku&calc", "a b", "\"x\"", "100%", "", "-x", "a\nb", 3]) {
    assert.throws(() => launchArgs(base({ provider: "claude", role: "implementer", model })), (error) => error.code === "provider-launch-invalid", JSON.stringify(model));
  }
  assert.throws(() => launchArgs(base({ provider: "claude", role: "implementer", effort: "minimal" })), (error) => error.code === "provider-launch-invalid", "claude は minimal を受けない");
  assert.doesNotThrow(() => launchArgs(base({ provider: "copilot", role: "implementer", effort: "minimal" })));
  assert.throws(() => launchArgs(base({ provider: "copilot", role: "implementer", effort: "huge" })), (error) => error.code === "provider-launch-invalid");
  // .cmd で包んでも通る（モデル名と effort は cmd.exe の検査に当たらない文字だけ）。
  const wrapped = launchArgs(base({ provider: "claude", role: "implementer", platform: "win32", executable: "C:\\x\\claude.cmd", promptPath: "C:\\repo\\p.md", cwd: "C:\\repo\\tmp\\worktrees\\T-01", model: "claude-haiku-5-5", effort: "high" }));
  assert.ok(wrapped.args[3].includes(`"--model" "claude-haiku-5-5" "--effort" "high"`), wrapped.args[3]);
  assert.throws(() => launchArgs(base({ provider: "copilot", role: "implementer", platform: "win32", executable: "C:\\x\\copilot.cmd", usageFile: "C:\\repo\\a%b.json" })), (error) => error.code === "provider-launch-unsafe");
});

test("env: HARNESS_LOOP_ID などを足し、Databricks とクラウドの資格情報を落とす", () => {
  const env = {
    PATH: "/usr/bin", DATABRICKS_TOKEN: "dapi-secret", DATABRICKS_HOST: "https://example.invalid", databricks_client_secret: "s",
    DATABRICKS_CONFIG_FILE: "/home/u/.databrickscfg", AZURE_CLIENT_SECRET: "a", AWS_SESSION_TOKEN: "b", HARNESS_LOOP_ID: "outer", harness_session_id: "outer",
  };
  const launched = launchArgs(base({ provider: "claude", role: "implementer", env }));
  assert.equal(launched.env.HARNESS_LOOP_ID, ids.driveId);
  assert.equal(launched.env.HARNESS_DRIVE_ID, ids.driveId);
  assert.equal(launched.env.HARNESS_SESSION_ID, ids.sessionId);
  assert.equal(launched.env.HARNESS_DRIVE_TASK, ids.task);
  assert.equal(launched.env.PATH, "/usr/bin");
  assert.equal(launched.env.DATABRICKS_CONFIG_FILE, "/home/u/.databrickscfg");
  for (const name of ["DATABRICKS_TOKEN", "DATABRICKS_HOST", "databricks_client_secret", "AZURE_CLIENT_SECRET", "AWS_SESSION_TOKEN", "harness_session_id"]) {
    assert.ok(!(name in launched.env), name);
  }
  assert.equal(env.DATABRICKS_TOKEN, "dapi-secret", "渡した env は変えない");
  assert.ok(!JSON.stringify(launched.display).includes("dapi-secret"), "display に秘密を含まない");
});

test("資格情報を落とす規則は databricks.mjs の profileEnvironment() と同じ", (t) => {
  const sample = {
    DATABRICKS_TOKEN: "x", DATABRICKS_HOST: "x", DATABRICKS_CLIENT_SECRET: "x", DATABRICKS_PASSWORD: "x", DATABRICKS_CONFIG_FILE: "x",
    DATABRICKS_CONFIG_PROFILE: "x", ARM_CLIENT_SECRET: "x", AZURE_FEDERATED_TOKEN_FILE: "x", GOOGLE_CREDENTIALS: "x",
    AWS_ACCESS_KEY_ID: "x", SYSTEM_ACCESSTOKEN: "x", CI_JOB_JWT_V2: "x", PROVIDER_LAUNCH_PROBE_KEEP: "x",
    DATABRICKS_AITOOLS_AUTO_INSTALL: "false", DATABRICKS_CLI_DISABLE_AGENT_FEATURES: "1", DATABRICKS_NOT_AN_AGENT: "1",
  };
  const saved = Object.fromEntries(Object.keys(sample).map((name) => [name, process.env[name]]));
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  Object.assign(process.env, sample);
  const profile = profileEnvironment();
  const child = childEnvironment(sample, ids);
  for (const name of Object.keys(sample)) assert.equal(name in child, name in profile, name);
  assert.ok("PROVIDER_LAUNCH_PROBE_KEEP" in child && !("DATABRICKS_TOKEN" in child));
  // 自動導入を止める変数は資格情報ではないので、両方で残る。資格情報は両方で落ちたまま。
  for (const name of ["DATABRICKS_AITOOLS_AUTO_INSTALL", "DATABRICKS_CLI_DISABLE_AGENT_FEATURES", "DATABRICKS_NOT_AN_AGENT"]) {
    assert.equal(child[name], sample[name], `child: ${name} は残る`);
    assert.equal(profile[name], sample[name], `profile: ${name} は残る`);
  }
  for (const name of ["DATABRICKS_TOKEN", "DATABRICKS_HOST", "DATABRICKS_CLIENT_SECRET", "DATABRICKS_PASSWORD", "DATABRICKS_CONFIG_PROFILE"]) {
    assert.ok(!(name in child) && !(name in profile), `${name} は落ちる`);
  }
});
