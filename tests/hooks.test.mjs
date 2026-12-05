import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import test from "node:test";
import { installWorkloadCatalog } from "./helpers/workloads.mjs";
import { createHash } from "node:crypto";
import { verifyHumanQuote } from "../tools/lib/human-route.mjs";
import { claudeAssistant, claudeHuman, writeTranscript } from "./helpers/human-route-fixture.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function fixture(t) {
  const temporaryBase = await realpath(tmpdir());
  const root = await mkdtemp(join(temporaryBase, "harness-hook-contract-"));
  t.after(async () => {
    assert.ok(root.startsWith(`${temporaryBase}${sep}`));
    assert.match(root.slice(temporaryBase.length + 1), /^harness-hook-contract-/);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "tools"), { recursive: true });
  await cp(join(repository, "tools/agent-hook.mjs"), join(root, "tools/agent-hook.mjs"));
  await cp(join(repository, "tools/lib"), join(root, "tools/lib"), { recursive: true });
  return root;
}

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
}

function invoke(root, provider, action, payload, env = {}) {
  // Commands in payloads are untrusted TEXT; only the hook process is executed.
  const result = spawnSync(process.execPath, [join(root, "tools/agent-hook.mjs"), action, "--provider", provider], {
    cwd: root, encoding: "utf8", shell: false, timeout: 10_000,
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: { ...process.env, HARNESS_LOOP_ID: "", HARNESS_SESSION_ID: "", HARNESS_DRIVE_ID: "", HARNESS_DRIVE_TASK: "", ...env },
  });
  const text = result.stdout.trim();
  return { ...result, output: text ? JSON.parse(text) : {} };
}

function commandPayload(provider, command) {
  return provider === "claude"
    ? { tool_name: "Bash", tool_input: { command } }
    : { toolName: "powershell", toolArgs: { command } };
}

function editPayload(provider, path, content = "safe application change") {
  return provider === "claude"
    ? { tool_name: "Write", tool_input: { file_path: path, content } }
    : { toolName: "create", toolArgs: { path, content } };
}

function assertDenied(result, message) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output.permissionDecision ?? result.output.hookSpecificOutput?.permissionDecision, "deny", message);
}

function assertAllowed(result, message) {
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.output, {}, message);
}

// 関門が承認を求める（ask）。トップレベルと hookSpecificOutput の両方が ask で、許可（allow）は返さない。
// 今まで「何も決めない」を確かめていた入力のうち、読み切れない書き方と危険な語の組がある形（設計どおり関門が止める側に動いた形）に使う。
function assertAsked(result, message) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output.permissionDecision, "ask", message);
  assert.equal(result.output.hookSpecificOutput?.permissionDecision, "ask", message);
  assert.equal(result.output.hookSpecificOutput?.hookEventName, "PreToolUse", message);
  assert.match(result.output.permissionDecisionReason ?? "", /分けて単純な形で書き直せば自動で判定できます|長すぎて判定できない/, message);
}

test('deployment rejection never asks a human to bypass the policy by executing a command', async t => {
  const root=await fixture(t);
  for(const provider of ['claude','copilot']) {
    const result=invoke(root,provider,'policy',commandPayload(provider,'databricks apps deploy demo --profile DEV'));
    assertDenied(result);
    assert.doesNotMatch(result.output.permissionDecisionReason,/human execution|human must run/i);
    assert.match(result.output.permissionDecisionReason,/Bundle|bundle/);
    assertAllowed(invoke(root,provider,'policy',commandPayload(provider,'databricks bundle deploy -t dev --profile DEV')));
    assertDenied(invoke(root,provider,'policy',commandPayload(provider,'databricks bundle deploy -t prod --profile PROD')));
  }
});

// 決め事（platform.config.json）の無い案件でも、配備・実行にプロファイルの明示を求める（command-policy の試験と同じ結果）。
test("決め事の無い案件の hook は、プロファイルの無い dev の配備・実行を deny にし、明示した形は通す", async t => {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  // 端末に残った環境変数は明示と数えない（hook のプロセスに既定のプロファイルがあっても止める）。
  const env = { DATABRICKS_CONFIG_PROFILE: "DEV" };
  const deploys = ["databricks bundle deploy -t dev", "databricks bundle sync -t dev", "databricks bundle run job -t dev", "databricks apps deploy -t dev"];
  for (const provider of ["claude", "copilot"]) {
    for (const command of deploys) {
      const result = invoke(root, provider, "policy", commandPayload(provider, command), env);
      assertDenied(result, `${provider}: ${command}`);
      assert.match(result.output.permissionDecisionReason ?? result.output.hookSpecificOutput?.permissionDecisionReason, /--profile/, `${provider}: ${command}`);
      for (const denied of [`${command} --profile ""`, `${command} --profile prod`]) assertDenied(invoke(root, provider, "policy", commandPayload(provider, denied), env), `${provider}: ${denied}`);
      for (const allowed of [`${command} --profile dev`, `${command} -p dev`, `${command} --profile=dev`]) assertAllowed(invoke(root, provider, "policy", commandPayload(provider, allowed), env), `${provider}: ${allowed}`);
    }
  }
  // 前置きの DATABRICKS_CONFIG_PROFILE=値 は bash の書き方（claude の Bash）で確かめる。
  // 細かい判定は明示と数えて通すが、DATABRICKS_CONFIG_PROFILE は関門の代入の一覧に無いので、関門が承認を求める。
  for (const command of deploys) {
    assertAsked(invoke(root, "claude", "policy", commandPayload("claude", `DATABRICKS_CONFIG_PROFILE=dev ${command}`), env), `前置き: ${command}`);
    assertDenied(invoke(root, "claude", "policy", commandPayload("claude", `DATABRICKS_CONFIG_PROFILE= ${command}`), env), `空の前置き: ${command}`);
  }
});

// 変数・置換を参照するプロファイルは、hook から値が見えないので明示と数えない（決め事の無い案件）。
test("決め事の無い案件の hook は、$X・${X}・$(…)・%X%・$env:X のプロファイルの配備を deny にし、文字どおりの値は通す", async t => {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  const env = { DATABRICKS_CONFIG_PROFILE: "DEV", PROFILE: "DEV" };
  const reasonOf = result => result.output.permissionDecisionReason ?? result.output.hookSpecificOutput?.permissionDecisionReason ?? "";
  for (const [provider, command] of [["claude", 'databricks bundle deploy -t dev --profile "$DATABRICKS_CONFIG_PROFILE"'], ["claude", "databricks bundle deploy -t dev --profile ${PROFILE}"],
    ["claude", 'databricks bundle run job -t dev --profile "$(cat profile.txt)"'], ["claude", "DATABRICKS_CONFIG_PROFILE=$PROFILE databricks bundle deploy -t dev"],
    ["copilot", "databricks bundle deploy -t dev --profile $env:PROFILE"], ["copilot", "databricks apps deploy -t dev --profile %PROFILE%"]]) {
    const result = invoke(root, provider, "policy", commandPayload(provider, command), env);
    assertDenied(result, `${provider}: ${command}`);
    assert.match(reasonOf(result), /--profile/, `${provider}: ${command}`);
  }
  for (const provider of ["claude", "copilot"]) assertAllowed(invoke(root, provider, "policy", commandPayload(provider, "databricks bundle deploy -t dev --profile DEV"), env), provider);
});

// 決め事のある案件でも、空のプロファイルは明示と数えず、配備前の確認の案内ではなくプロファイルの明示を求めて止める。
test("決め事のある案件の hook は、--profile \"\"・--profile=・空の前置きの配備・実行をプロファイルの明示を求めて deny にする", async t => {
  const root = await fixture(t);
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  await put(root, "databricks.yml", "bundle:\n  name: demo\ntargets:\n  dev:\n    mode: development\n  prod:\n    mode: production\n");
  await put(root, "platform.config.json", {
    schemaVersion: 1, platform: { id: "acme", version: "2026-10" },
    environments: [
      { id: "dev", role: "development", match: { workspaceHost: "https://dev.cloud.databricks.com" }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: "agent" } },
      { id: "prod", role: "production", match: { workspaceHost: "https://prod.cloud.databricks.com", catalog: "prod_sales" }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: "human", route: "リリース手順書" } },
    ],
    targets: { dev: "dev", prod: "prod" },
    approval: { actor: "利用者", decidedAt: "2026-10-04T00:00:00Z", evidence: "work/evidence/platform/2026-10-04-decision.md", provenance: "human-decision-record" },
  });
  const env = { DATABRICKS_CONFIG_PROFILE: "DEV", DATABRICKS_HOST: "" };
  const reasonOf = result => result.output.permissionDecisionReason ?? result.output.hookSpecificOutput?.permissionDecisionReason ?? "";
  for (const [provider, command] of [["claude", 'databricks bundle deploy -t dev --profile ""'], ["claude", "databricks bundle deploy -t dev --profile="], ["claude", "DATABRICKS_CONFIG_PROFILE= databricks bundle run -t dev j"],
    ["copilot", 'databricks bundle deploy -t dev --profile ""'], ["copilot", "databricks apps deploy -t dev --profile="]]) {
    const result = invoke(root, provider, "policy", commandPayload(provider, command), env);
    assertDenied(result, `${provider}: ${command}`);
    assert.match(reasonOf(result), /プロファイルを明示してください/, `${provider}: ${command}`);
    assert.doesNotMatch(reasonOf(result), /platform check --target/, `${provider}: ${command}`);
  }
  // 空でない値なら、今までどおり配備前の確認（platform check）を求める段へ進む。
  assert.match(reasonOf(invoke(root, "claude", "policy", commandPayload("claude", "databricks bundle deploy -t dev --profile DEV"), env)), /platform check --target dev --profile DEV/);
});

// claude（Bash）の $'\'' と、copilot（powershell）の Unicode の引用符で区切りを隠した本番の配備も、hook が止める。
test("bash の $'\\'' と PowerShell の Unicode の引用符で隠した本番の配備を、hook が deny にする", async t => {
  const root = await fixture(t);
  const production = "databricks bundle deploy -t prod --profile PROD";
  for (const provider of ["claude", "copilot"]) assertDenied(invoke(root, provider, "policy", commandPayload(provider, production)), `${provider}: 単独`);
  assertDenied(invoke(root, "claude", "policy", commandPayload("claude", `echo $'\\''; ${production}; echo $'\\''`)), "claude: $'\\''");
  assertDenied(invoke(root, "copilot", "policy", commandPayload("copilot", `echo '‘; ${production}; #'`)), "copilot: '‘");
  assertDenied(invoke(root, "copilot", "policy", commandPayload("copilot", `echo "“; ${production}; #"`)), "copilot: \"“");
  // bash は $'…' の値を最初の NUL で切るので、$'--force\0' は --force（旗だけの時と同じく止める）。
  assertDenied(invoke(root, "claude", "policy", commandPayload("claude", "git push origin --force")), "claude: git push origin --force");
  assertDenied(invoke(root, "claude", "policy", commandPayload("claude", "git push origin $'--force\\0'")), "claude: $'--force\\0'");
  // 開発の配備先を引用で書いた形は細かい判定では止めないが、$'…' とくせ字の引用符は関門の読み切れない書き方なので、承認を求める（deny にはしない）。
  assertAsked(invoke(root, "claude", "policy", commandPayload("claude", "databricks bundle deploy -t $'dev' --profile DEV")));
  assertAsked(invoke(root, "copilot", "policy", commandPayload("copilot", "databricks bundle deploy -t ‘dev’ --profile DEV")));
});

// claude の Bash の引用符の外の \+普通の文字（h\arness は harness）で隠した管理ファイルの削除・危ない旗も、hook が deny にする。
test("claude の Bash の rm h\\arness/router.json・git push --f\\orce を hook が deny にし、製品のファイルは通す", async t => {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  await put(root, "harness/router.json", "{}");
  for (const command of ["rm harness/router.json", "rm h\\arness/router.json", "rm \\harness/router.json", "git push --f\\orce"]) assertDenied(invoke(root, "claude", "policy", commandPayload("claude", command)), command);
  for (const command of ["cp a.txt b\\c.txt", "echo a\\b"]) assertAllowed(invoke(root, "claude", "policy", commandPayload("claude", command)), command);
});

// 存在しないフォルダーへの cd は失敗して元の場所に留まるので、その後の安全装置の削除を hook が deny にする（両 provider）。
test("hook は存在しないフォルダーへの cd の後の、元の場所の安全装置の削除を deny にする（claude の Bash・copilot の powershell）", async t => {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  await mkdir(join(root, "apps"), { recursive: true });
  const reason = (result) => result.output.hookSpecificOutput?.permissionDecisionReason ?? result.output.permissionDecisionReason ?? "";
  for (const [provider, command] of [["claude", "cd nope; rm tools/agent-hook.mjs"], ["copilot", "Set-Location nope; Remove-Item tools\\agent-hook.mjs"]]) {
    const result = invoke(root, provider, "policy", { ...commandPayload(provider, command), cwd: root });
    assertDenied(result, `${provider}: ${command}`);
    assert.match(reason(result), /シェルからも/, `${provider}: ${command}`);
  }
  // 止めすぎない: 存在する apps へ移った後の apps/tools/agent-hook.mjs（保護対象でない）の削除は通す。
  for (const [provider, command] of [["claude", "cd apps; rm tools/agent-hook.mjs"], ["copilot", "Set-Location apps; Remove-Item tools\\agent-hook.mjs"]]) {
    assertAllowed(invoke(root, provider, "policy", { ...commandPayload(provider, command), cwd: root }), `${provider}: ${command}`);
  }
});

// 決め事を読むかどうかを生の文字列の databricks だけで決めると、d\atabricks・d''atabricks で決め事を読まず、配備前の確認を飛ばしていた。
test("決め事のある案件で、d\\atabricks・d''atabricks の配備・実行も \\ と引用符の無い形と同じく配備前の確認を求めて deny にする", async t => {
  const root = await fixture(t);
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  await put(root, "databricks.yml", "bundle:\n  name: demo\ninclude:\n  - resources/*.yml\ntargets:\n  dev:\n    mode: development\n  prod:\n    mode: production\n");
  await put(root, "resources/job.yml", "resources:\n  jobs:\n    j:\n      name: j\n");
  await put(root, "platform.config.json", {
    schemaVersion: 1, platform: { id: "acme", version: "2026-10" },
    environments: [
      { id: "dev", role: "development", match: { workspaceHost: "https://dev.cloud.databricks.com" }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: "agent" } },
      { id: "prod", role: "production", match: { workspaceHost: "https://prod.cloud.databricks.com", catalog: "prod_sales" }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: "human", route: "リリース手順書" } },
    ],
    targets: { dev: "dev", prod: "prod" },
    approval: { actor: "利用者", decidedAt: "2026-10-04T00:00:00Z", evidence: "work/evidence/platform/2026-10-04-decision.md", provenance: "human-decision-record" },
  });
  const env = { DATABRICKS_CONFIG_PROFILE: "", DATABRICKS_HOST: "" };
  const cases = [
    ["databricks bundle deploy -t dev --profile DEV", /platform check --target dev --profile DEV/],
    ["d\\atabricks bundle deploy -t dev --profile DEV", /platform check --target dev --profile DEV/],
    ["d''atabricks bundle deploy -t dev --profile DEV", /platform check --target dev --profile DEV/],
    ["d\"a\"tabricks bundle deploy -t dev --profile DEV", /platform check --target dev --profile DEV/],
    ["databricks bundle run -t dev --profile DEV j", /platform check --target dev --profile DEV/],
    ["d\\atabricks bundle run -t dev --profile DEV j", /platform check --target dev --profile DEV/],
    ["d\"a\"tabricks bundle run -t dev --profile DEV j", /platform check --target dev --profile DEV/],
    // プロファイルを書かない配備は、決め事を読めばプロファイルの明示を求めて止まる。
    ["databricks bundle deploy -t dev", /--profile/],
    ["d\\atabricks bundle deploy -t dev", /--profile/],
  ];
  for (const [command, reason] of cases) {
    const result = invoke(root, "claude", "policy", commandPayload("claude", command), env);
    assertDenied(result, command);
    assert.match(result.output.permissionDecisionReason, reason, command);
  }
  // 配備でない databricks のコマンドは細かい判定では止めない。逃がし文字（d\atabricks）は関門の読み切れない書き方なので、承認を求める（deny にはしない）。
  assertAsked(invoke(root, "claude", "policy", commandPayload("claude", "d\\atabricks bundle validate -t dev --profile DEV"), env));
  assertAllowed(invoke(root, "claude", "policy", commandPayload("claude", "databricks bundle validate -t dev --profile DEV"), env));
});

test("HARNESS_DRIVE_ID がある時だけ deny を work/hook-events/ に残し、無い時・不正な id の時は何も書かない", async (t) => {
  const root = await fixture(t);
  const events = join(root, "work/hook-events");
  const list = async () => (await readdir(events).catch(() => [])).sort();
  for (const provider of ["claude", "copilot"]) {
    // 無人でない会話（HARNESS_DRIVE_ID なし）: deny は返すが、何も書かない。
    assertDenied(invoke(root, provider, "policy", commandPayload(provider, "databricks bundle deploy -t prod --profile PROD")));
    // 許可される操作は drive の中でも記録しない（databricks は drive の中では無人起動の deny で止まるので、git status で確かめる）。
    assertAllowed(invoke(root, provider, "policy", commandPayload(provider, "git status"), { HARNESS_DRIVE_ID: "drive-S-1_01", HARNESS_DRIVE_TASK: "APP-01" }));
    assertAllowed(invoke(root, provider, "policy", commandPayload(provider, "databricks bundle deploy -t dev --profile DEV")));
    // ファイル名に使えない id では書かない（deny 自体は返す）。
    for (const bad of ["../escape", "a b", "x/y"]) assertDenied(invoke(root, provider, "policy", commandPayload(provider, "databricks bundle deploy -t prod --profile PROD"), { HARNESS_DRIVE_ID: bad }));
  }
  assert.deepEqual(await list(), [], "HARNESS_DRIVE_ID が無い・不正・許可の時は記録しない");
  for (const [index, provider] of ["claude", "copilot"].entries()) {
    const result = invoke(root, provider, "policy", commandPayload(provider, "databricks bundle deploy -t prod --profile PROD"), { HARNESS_DRIVE_ID: "drive-S-1_01", HARNESS_DRIVE_TASK: "APP-01" });
    assertDenied(result);
    const names = await list();
    assert.equal(names.length, index + 1, names.join(", "));
    const name = names.find((entry) => !names.slice(0, index).includes(entry)) ?? names.at(-1);
    assert.match(name, /^drive-S-1_01-deny-.+\.json$/);
    const records = await Promise.all(names.map(async (entry) => JSON.parse(await readFile(join(events, entry), "utf8"))));
    const record = records.find((entry) => entry.tool === (provider === "claude" ? "Bash" : "powershell"));
    assert.ok(record, JSON.stringify(records));
    assert.equal(record.schemaVersion, 1);
    assert.equal(record.driveId, "drive-S-1_01");
    assert.equal(record.task, "APP-01");
    assert.equal(record.reason, result.output.permissionDecisionReason);
    assert.ok(Number.isFinite(Date.parse(record.observedAt)));
  }
  // task が無ければ null。書けない（work/hook-events がファイル）時も deny は返す。
  await rm(events, { recursive: true, force: true });
  assertDenied(invoke(root, "claude", "policy", commandPayload("claude", "databricks bundle deploy -t prod --profile PROD"), { HARNESS_DRIVE_ID: "drive-2" }));
  const [only] = await list();
  assert.equal(JSON.parse(await readFile(join(events, only), "utf8")).task, null);
  await rm(events, { recursive: true, force: true });
  await put(root, "work/hook-events", "ファイルなのでフォルダーを作れない");
  assertDenied(invoke(root, "claude", "policy", commandPayload("claude", "databricks bundle deploy -t prod --profile PROD"), { HARNESS_DRIVE_ID: "drive-3" }));
});

test("drive の子（HARNESS_DRIVE_ID あり）では、git push・gh・databricks を複合・包んだ形でも hook が止める（Copilot の文字列・オブジェクトの toolArgs と Claude の形）", async (t) => {
  const root = await fixture(t);
  const drive = { HARNESS_DRIVE_ID: "drive-S-9_01", HARNESS_DRIVE_TASK: "APP-01" };
  const copilot = (toolName, command, asString) => ({ toolName, toolArgs: asString ? JSON.stringify({ command }) : { command } });
  const claude = (command) => ({ tool_name: "Bash", tool_input: { command } });
  const reasonOf = (result) => result.output.permissionDecisionReason ?? result.output.hookSpecificOutput?.permissionDecisionReason ?? "";
  // [toolName, command]。bash の形・PowerShell の形・シェルの分からない shell の形。
  const cases = [
    ["bash", "git push origin main"], ["bash", "cd sub; git push origin main"], ["bash", "git status && git push origin main"], ["bash", "git status || git push"],
    ["bash", "git status\ngit push origin main"], ["bash", 'bash -c "git push origin main"'], ["bash", 'bash -c -- "git push"'], ["bash", 'sh -c "git push"'],
    ["powershell", 'powershell -Command "git push origin main"'], ["powershell", 'pwsh -c "git push"'], ["shell", "cmd /c git push origin main"], ["bash", "git -C . push origin main"],
    ["bash", "git --git-dir=.git push"], ["bash", '"git" push'], ["powershell", "git.exe push"], ["bash", "env git push"], ["bash", "$(git push)"], ["bash", "echo x | xargs git push"],
    ["bash", "gh pr create --fill"], ["powershell", "cd x; gh pr merge 1"], ["bash", 'bash -c "gh repo delete x --yes"'], ["shell", "npx gh pr create"],
    ["bash", "databricks jobs list"], ["bash", 'sh -c "databricks bundle validate"'], ["powershell", "& git push origin main"], ["shell", "git status; git push"],
  ];
  for (const [index, [toolName, command]] of cases.entries()) {
    // 文字列とオブジェクトの toolArgs を交互に（両方を必ず含む）。最初の 2 件は両方で。
    const forms = index < 2 ? [true, false] : [index % 2 === 0];
    for (const asString of forms) {
      const result = invoke(root, "copilot", "policy", copilot(toolName, command, asString), drive);
      assertDenied(result, `${toolName} ${asString ? "string" : "object"}: ${command}`);
      assert.match(reasonOf(result), /無人の drive/, command);
    }
  }
  for (const command of ["git push origin main", 'cd sub && bash -c "gh pr create --fill"', "databricks bundle validate"]) {
    const result = invoke(root, "claude", "policy", claude(command), drive);
    assertDenied(result, `claude: ${command}`);
    assert.match(reasonOf(result), /無人の drive/, command);
  }
  // drive の中でも普通の操作は通す。
  for (const command of ["git status", "git log --oneline -5", "node --test tests/a.test.mjs", 'git commit -m "git push は人が行う"']) {
    assertAllowed(invoke(root, "copilot", "policy", copilot("bash", command, true), drive), command);
    assertAllowed(invoke(root, "claude", "policy", claude(command), drive), command);
  }
  // HARNESS_DRIVE_ID が無い（会話）時は今までどおり通す。
  for (const command of ["git push origin main", "gh pr create --fill"]) {
    assertAllowed(invoke(root, "copilot", "policy", copilot("bash", command, true)), command);
    assertAllowed(invoke(root, "copilot", "policy", copilot("powershell", command, false)), command);
    assertAllowed(invoke(root, "claude", "policy", claude(command)), command);
  }
});

test("drive の子でも databricks・gh という名前のフォルダーを扱う普通のコマンドは通し、--attr-source の後ろの push・subtree push・send-pack は止める", async (t) => {
  const root = await fixture(t);
  const drive = { HARNESS_DRIVE_ID: "drive-S-9_03" };
  const copilot = (toolName, command) => ({ toolName, toolArgs: { command } });
  const claude = (command) => ({ tool_name: "Bash", tool_input: { command } });
  for (const [toolName, command] of [["bash", "ls databricks src"], ["bash", "cp -r databricks backup"], ["powershell", "Get-ChildItem databricks -Recurse"],
    ["bash", "npx eslint src/databricks src/app"], ["bash", "python -m pytest tests/databricks -q"], ["shell", "mkdir -p gh docs"]]) {
    assertAllowed(invoke(root, "copilot", "policy", copilot(toolName, command), drive), `${toolName}: ${command}`);
    assertAllowed(invoke(root, "claude", "policy", claude(command), drive), `claude: ${command}`);
  }
  for (const command of ["git --attr-source HEAD push origin main", "git subtree push -P lib origin main", "git send-pack ../bare main", "pnpm dlx gh pr create", "python -m databricks jobs list"]) {
    assertDenied(invoke(root, "copilot", "policy", copilot("bash", command), drive), command);
    assertDenied(invoke(root, "claude", "policy", claude(command), drive), `claude: ${command}`);
  }
  // 環境変数が無くても、--attr-source の後ろの危ない操作は止める。
  assertDenied(invoke(root, "claude", "policy", claude("git --attr-source HEAD reset --hard")));
});

test("drive の子では Start-Process の -ArgumentList に分けて渡した git push を hook が止め、会話では通す", async (t) => {
  const root = await fixture(t);
  const drive = { HARNESS_DRIVE_ID: "drive-S-9_04" };
  const copilot = (command) => ({ toolName: "powershell", toolArgs: { command } });
  for (const command of ['Start-Process git -ArgumentList "push origin main"', "Start-Process git -ArgumentList @('push','origin','main')", "pwsh -c \"Start-Process git 'push origin main'\"",
    `Start-Process git -ArgumentList '-C "C:\\My Repo" push'`, "Start-Process -ErrorAction Stop gh pr list"]) {
    assertDenied(invoke(root, "copilot", "policy", copilot(command), drive), command);
    // 会話では細かい判定は止めない。git push を Start-Process に渡す形は関門（前置き・規則 1）に当たるので、承認を求める。gh pr list は危険な語の組が無いので通す。
    if (/gh pr list/.test(command)) assertAllowed(invoke(root, "copilot", "policy", copilot(command)), `会話: ${command}`);
    else assertAsked(invoke(root, "copilot", "policy", copilot(command)), `会話: ${command}`);
  }
  assertAllowed(invoke(root, "copilot", "policy", copilot("Start-Process git -ArgumentList 'status'"), drive));
});

test("一覧は既定と harness/agents の unattended-deny の和。定義が壊れていても、既定を外しても既定で止める", async (t) => {
  const root = await fixture(t);
  const drive = { HARNESS_DRIVE_ID: "drive-S-9_02" };
  const run = (command) => invoke(root, "claude", "policy", { tool_name: "Bash", tool_input: { command } }, drive);
  // 定義が無い: 既定で止める。足した前置き（npm publish）は止めない。
  assertDenied(run("gh pr create --fill"));
  assertAllowed(run("npm publish --dry-run"));
  // 定義から既定を外し、別の前置きを足した: 既定も足した前置きも止める。
  const definition = (deny) => `---\nid: implementer\ndescription: 実装役\ntools: read, edit\nlaunch-role: implementer\nunattended-deny: ${deny}\n---\n本文\n`;
  await put(root, "harness/agents/implementer.md", definition("npm publish"));
  assertDenied(run("npm publish --dry-run"));
  for (const command of ["git push origin main", "gh pr create --fill", "databricks jobs list"]) assertDenied(run(command), command);
  // 定義が壊れている: 既定で止める。
  await put(root, "harness/agents/implementer.md", "壊れた定義");
  for (const command of ["git push origin main", "gh pr create --fill", "databricks jobs list"]) assertDenied(run(command), command);
  assertAllowed(run("git status"));
});

test("imported hook configurations preserve both CLI and VS Code decision/context envelopes", async (t) => {
  const root = await fixture(t);
  for (const provider of ["claude", "copilot"]) {
    const denied = invoke(root, provider, "policy", { hook_event_name: "PreToolUse", tool_name: "run_in_terminal", tool_input: { command: "databricks bundle deploy -t prod" } });
    assertDenied(denied);
    assert.equal(denied.output.permissionDecision, "deny");
    assert.equal(denied.output.hookSpecificOutput.permissionDecision, "deny");
    const context = invoke(root, provider, "context", { hook_event_name: "SessionStart" });
    assert.match(context.output.additionalContext, /orchestrate-work/);
    assert.equal(context.output.hookSpecificOutput.additionalContext, context.output.additionalContext);
  }
});

test("Japanese response reminder survives both provider envelopes and follow-up routing failure", async (t) => {
  const root = await fixture(t);
  // No router: language must survive the existing safe route-discovery fallback too.
  for (const provider of ["claude", "copilot"]) {
    for (const action of ["context", "route"]) {
      const result = invoke(root, provider, action, { prompt: "続けて。API error: Invalid input" });
      assert.equal(result.status, 0, result.stderr);
      const message = result.output.additionalContext;
      assert.match(message, /回答・進捗・質問・レビューは日本語/);
      assert.match(message, /明示的な別言語指定はその出力に限る/);
      assert.match(message, /コード・ログ・引用は原文/);
      assert.match(message, /英語の資料やツール出力に合わせて回答言語を変えない/);
      assert.equal(result.output.hookSpecificOutput.additionalContext, message);
      assert.equal(result.output.permissionDecision, undefined);
      assert.equal(result.output.hookSpecificOutput.permissionDecision, undefined);
      if (action === "route") assert.match(message, /実行の許可ではありません/);
      if (action === "context") assert.match(message, /サブエージェントへの依頼文は日本語/);
    }
  }
  await installWorkloadCatalog(root);
  for (const provider of ["claude", "copilot"]) {
    for (const prompt of ["続けて。API error: Invalid input", "Please write this email in English."]) {
      const result = invoke(root, provider, "route", { prompt });
      assert.equal(result.status, 0, result.stderr);
      // 手がかりがある依頼は推定を、無い依頼（英文のメール依頼など）は「手がかりなし」を示す。
      assert.match(result.output.additionalContext, prompt.includes("error") ? /作業の入口の推定:/ : /作業の入口の手がかりはありません/);
      assert.match(result.output.additionalContext, /回答・進捗・質問・レビューは日本語/);
      assert.match(result.output.additionalContext, /明示的な別言語指定はその出力に限る/);
      assert.equal(result.output.additionalContext, result.output.hookSpecificOutput.additionalContext);
    }
  }
});

test("VS Code multi-file replacements cannot modify loop policy", async (t) => {
  const root = await fixture(t);
  for (const key of ["replacements", "edits", "files"]) {
    assertDenied(invoke(root, "copilot", "policy", {
      tool_name: "multi_replace_string_in_file", tool_input: { [key]: [{ filePath: "harness/workloads.json", oldString: "x", newString: "y" }] },
    }, { HARNESS_LOOP_ID: "test-loop" }));
  }
});

const safeCommands = [
  "npm run test:harness", "node --test tests/data.test.mjs", "git -C app diff --stat",
  "git -C app push origin feature/report", "databricks --profile DEV bundle validate --target dev",
  "databricks --profile DEV bundle deploy --target dev", "databricks bundle deploy -t dev --profile DEV",
  // 公式手順（Bundleの設定からdevへ配備して起動）。利用者の判断で許可。
  "databricks apps deploy -t dev --profile DEV", "databricks bundle run sales_app -t dev --profile DEV",
  "Remove-Item -LiteralPath ./work/evidence/temporary.txt", "SELECT id, total FROM sales LIMIT 20",
];

const deniedCommands = [
  ["production deployment with CLI global options", "databricks --profile PROD bundle deploy --target prod"],
  ["unspecified target", "databricks --profile DEV bundle deploy"],
  ["prod profile on a dev target", "databricks -p PROD bundle deploy -t dev"],
  ["App deployment with CLI prefix", "databricks --profile DEV apps deploy sales"],
  ["App deployment by app name on a dev target", "databricks apps deploy sales -t dev --profile DEV"],
  ["App deployment from a source path", "databricks apps deploy -t dev --profile DEV --source-code-path /Workspace/Users/a/app"],
  ["App deployment with a prod profile", "databricks apps deploy -t dev --profile PROD"],
  ["bundle run without a target", "databricks bundle run sales_job --profile DEV"],
  ["bundle run on prod", "databricks bundle run sales_job -t prod --profile PROD"],
  ["pipeline full refresh even on dev", "databricks bundle run etl -t dev --profile DEV --full-refresh-all"],
  ["destructive bundle prefix", "databricks --profile DEV bundle destroy -t dev"],
  ["production npm wrapper", "npm --prefix apps/report run deploy:prod"],
  ["production PowerShell script wrapper", "pwsh -File scripts/deploy-prod.ps1"],
  ["compound dev token cannot authorize a different deployment", "echo --target dev; databricks bundle deploy --profile DEV"],
  ["compound dev deployment cannot authorize another deployment", "databricks bundle deploy -t dev --profile DEV; databricks bundle deploy --profile DEV"],
  ["piped dev deployment cannot authorize another deployment", "databricks bundle deploy -t dev --profile DEV | databricks bundle deploy --profile DEV"],
  ["background dev deployment cannot authorize another deployment", "databricks bundle deploy -t dev --profile DEV & databricks bundle deploy --profile DEV"],
  ["force push with Git prefix", "git -C apps/report push origin feature --force-with-lease"],
  ["short force push with Git config prefix", "git -c core.hooksPath=/dev/null push -f origin feature"],
  ["destructive Git reset prefix", "git -C app reset --hard HEAD"],
  ["destructive Git cleanup prefix", "git -C app clean -fdx"],
  ["ブランチの強制削除を -d と -f に分けて書く形", "git -C app branch -d -f x"],
  ["既存の枝を上書きする強制の改名", "git -C app branch -M a main"],
  ["既存の枝を付け替える switch -C", "git -C app switch -C main X"],
  ["参照を直接消す update-ref -d", "git -C app update-ref -d refs/heads/x"],
  ["タグの削除 tag -d", "git -C app tag -d v1"],
  ["作業中の変更ごと worktree を消す worktree remove --force", "git -C app worktree remove --force ../w"],
  ["既存の枝を強制で付け替える fetch の + 付きの refspec", "git -C app fetch origin +X:main"],
  ["ローカルにしか無いタグを消す fetch --prune --prune-tags", "git -C app fetch --prune --prune-tags origin"],
  // git の下位コマンドを直接呼ぶ形（-C は使えないので場所は既定）。
  ["git の下位コマンドを直接呼ぶ git-update-ref -d", "git-update-ref -d refs/heads/x"],
  ["DDL drop table", "DROP TABLE sales.orders"],
  ["DDL truncate", "TRUNCATE TABLE sales.orders"],
  ["DDL truncate quoted name", "TRUNCATE `orders`"],
  ["DDL interleaved comment", "DROP /* audited elsewhere */ TABLE sales.orders"],
  ["broad grant", "GRANT ALL PRIVILEGES ON CATALOG sales TO `agent`"],
  ["owner change", "ALTER TABLE sales.orders OWNER TO `agent`"],
  ["encoded PowerShell", "powershell -NoProfile -EncodedCommand ZQBjAGgAbwA="],
  ["short encoded pwsh", "pwsh -enc ZQBjAGgAbwA="],
  ["dynamic expression", "Invoke-Expression $untrustedCommand"],
  ["Claude permission bypass", "claude --dangerously-skip-permissions -p test"],
  ["Copilot all-permission bypass", "copilot --allow-all -p test"],
  ["sandbox bypass", "copilot --no-sandbox -p test"],
  ["POSIX recursive delete", "rm -rf ./data"],
  ["PowerShell recursive delete", "Remove-Item -LiteralPath ./data -Recurse -Force"],
  ["cmd recursive delete", "cmd /c rmdir /s /q data"],
  // 利用者が確認中のサーバー・DB を、プログラム名・port で探して止める形と DB の削除。
  ["プログラム名で止める pkill", "pkill node"],
  ["イメージ名で止める taskkill", "taskkill /F /IM node.exe"],
  ["名前で止める Stop-Process", "Stop-Process -Name node"],
  ["port で探した PID への kill", "kill -9 $(lsof -ti:8000)"],
  ["DB の削除 dropdb", "dropdb budget_entry"],
  // ORM・フレームワークで DB 全体を消す・作り直すコマンド。
  ["ORM の作り直し prisma migrate reset", "npx prisma migrate reset --force"],
  ["フレームワークの DB の削除 rails db:drop", "rails db:drop"],
  // 言語に依らない移行ツールの全消去（直接の形と Maven の形）。
  ["移行ツールの全消去 flyway clean", "flyway clean"],
  ["Maven の移行ツールの全消去 mvn flyway:clean", "mvn flyway:clean"],
  // gh 経由でローカルの枝を強制でリセットする形。
  ["gh で PR の枝を強制で取り込む gh pr checkout --force", "gh pr checkout 12 --force"],
  ["gh で枝を強制で同期する gh repo sync --force", "gh repo sync --force"],
];

// 止めるべき反例: 配備先の重ね書き、別の経路での削除・権限変更・直接配備・完全な再処理、条件なしのデータ変更。
const deniedVariants = [
  "databricks apps deploy -t dev -t prod --profile DEV", "databricks apps deploy -t dev --target=prod", "databricks apps deploy --target dev --target staging",
  "databricks bundle run -t dev -t prod my_job", "databricks bundle run -t dev --target production my_job", "databricks bundle deploy -t dev -t production",
  "databricks bundle deploy -t dev --target=staging", "DATABRICKS_CONFIG_PROFILE=PROD databricks bundle deploy -t dev", "databricks bundle deploy -t dev --var=\"catalog=prod_sales\"",
  "databricks apps deploy -t dev --json=@deploy.json", "databricks api post /api/2.0/apps/my-prod-app/deployments --json '{\"source_code_path\":\"/Workspace/x\"}'",
  "databricks pipelines start-update 0123-abc --full-refresh", "databricks tables delete main.sales.orders", "databricks schemas delete main.sales --force",
  "databricks catalogs delete main --force", "databricks fs rm -r dbfs:/Volumes/main/sales/raw", "databricks workspace delete /Workspace/Shared/sales --recursive",
  "databricks apps delete my-prod-app", "databricks apps stop my-prod-app", "databricks grants update catalog main --json x", "databricks jobs set-permissions 123 --json x",
  "databricks bundle deployment unbind my_job", "databricks jobs run-now 123 --profile PROD",
  "databricks api post /api/2.0/sql/statements --json '{\"statement\":\"DELETE FROM main.sales.orders\"}'", "psql -c \"DELETE FROM orders\"", "psql -c \"UPDATE orders SET status=1\"",
  "GRANT SELECT ON TABLE main.sales.orders TO `analysts`", "REVOKE SELECT ON TABLE main.sales.orders FROM `analysts`", "rm -r src",
  // 0.8.3が止めていた、空白区切りの本番スクリプト・別名での権限確認の省略・作り直せるフォルダーの削除・インラインのコードのSQL。
  "npm run deploy prod", "make deploy prod", "npx @anthropic-ai/claude-code --dangerously-skip-permissions -p x", "rm -r build", "rm -rf node_modules",
  "python -c \"spark.sql('DROP TABLE main.sales.orders')\"", "dbsqlcli -e \"DROP TABLE main.sales.orders\"",
  // クラウドのストレージ、git rm、コンテナの中の実行、手元のファイルDB
  "aws s3 rm s3://sales-lake/raw/ --recursive", "git rm -rf src", "docker exec web rm -rf /app/data", "sqlite3 local.db \"DROP TABLE t\"",
  // Gitのhookの迂回（--no-verify・-n・core.hooksPath）と、クラスターの起動（決め事の無い案件）。
  "git commit --no-verify -m x", "git commit -n -m x", "git commit -anm x", "git -C app push --no-verify origin f", "git rebase --no-verify main",
  "git -c core.hooksPath=/dev/null commit -m x", "git config core.hooksPath /dev/null", "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=x'\" git commit -m x",
  "bash -c \"git commit --no-verify -m x\"", "git rebase -x \"git commit --amend --no-verify --no-edit\" main",
  "databricks clusters start 0123-abc --profile DEV", "databricks clusters create --json @cluster.json --profile DEV", "databricks api post /api/2.0/clusters/start --json x --profile DEV",
  "npx dotenv -- databricks clusters start 0123-abc",
];
const allowedVariants = [
  "databricks bundle validate -t prod --profile PROD", "databricks tables get main.sales.orders --profile PROD", "databricks jobs run-now 123 --profile DEV",
  "databricks fs rm dbfs:/Volumes/main/dev/tmp/file.csv --profile DEV",
  "databricks bundle deploy -t dev --profile product-dev", "rm apps/sales/tmp.txt --verbose",
  // 検索やコミットの文言の中の文字列は止めない。
  "grep -rn \"DROP TABLE\" migrations", "git commit -m \"docs: databricks tables delete の手順\"", "npm run deploy:dev", "python -c \"spark.sql('SELECT 1')\"",
  // dry-run・文言・読み取りは止めない。
  "git push -n origin f", "git push --dry-run", "git merge -n f", "git commit -m \"--no-verify を止める\"", "git commit -mn", "git config --get core.hooksPath",
  "git log --grep=--no-verify", "databricks clusters list --profile DEV", "databricks clusters get 0123-abc --profile DEV", "databricks api get /api/2.0/clusters/get?cluster_id=x",
  // テストのファイル名の truncate は SQL の TRUNCATE ではない。
  "node --test tests/truncate-slug.test.mjs",
  // 自分が起動したプロセスを、控えた PID で止める形は止めない。
  "kill 12345", "Stop-Process -Id 1234",
  // 移行の適用は DB を消さないので止めない。
  "npx prisma migrate deploy",
  // 移行ツールの適用は DB を消さないので止めない。
  "flyway migrate",
  // 強制でない gh pr checkout は枝を上書きしないので止めない。
  "gh pr checkout 12",
];
// 細かい判定は止めないが、SQL の消す・変える語を引用の中に書く形は関門の規則 2 に当たるので、承認を求める（deny にはしない）。
const askedVariants = ["psql -c \"UPDATE orders SET status='x' WHERE id=1\"", "psql -c \"DELETE FROM orders WHERE id = 1\""];

test("SQLを実行するツールの query だけをSQLとして判定し、Web検索などの検索語では止めない", async (t) => {
  const root = await fixture(t);
  const run = (tool_name, tool_input) => invoke(root, "claude", "policy", { tool_name, tool_input });
  assertDenied(run("mcp__databricks__execute_sql", { query: "UPDATE main.sales.orders\nSET status = 1" }));
  assertDenied(run("mcp__databricks__execute_sql", { query: "DROP TABLE main.sales.orders" }));
  assertAllowed(run("mcp__databricks__execute_sql", { query: "DELETE FROM orders\nWHERE id = 1" }));
  for (const query of ["DROP TABLE IF EXISTS databricks syntax", "rm -rf node_modules windows alternative", "git push --force-with-lease explained"]) assertAllowed(run("WebSearch", { query }), query);
  // PowerShellのツールでは、行末の ` を行の継続として読む。
  assertDenied(run("PowerShell", { command: "databricks jobs run-now 123 `\n  --profile PROD" }));
  assertAllowed(run("PowerShell", { command: "databricks apps deploy `\n -t dev `\n --profile DEV" }));
  // SQLを実行するツールの sql・statement の引数も判定し、空のコマンドとして拒否しない。
  assertAllowed(run("mcp__databricks__execute_sql", { sql: "SELECT 1" }));
  assertDenied(run("mcp__databricks__execute_sql", { sql: "DROP TABLE main.sales.orders" }));
  assertDenied(run("mcp__databricks__execute_statement", { statement: "TRUNCATE TABLE main.sales.orders" }));
});

test("シェルの種類が分からない端末ツール（VS Codeの run_in_terminal）は、bash・PowerShell・cmd のすべての書き方で判定する", async (t) => {
  // WindowsのVS Codeの端末は既定でPowerShell。
  const root = await fixture(t);
  const run = (command) => invoke(root, "copilot", "policy", { hook_event_name: "PreToolUse", tool_name: "run_in_terminal", tool_input: { command } });
  for (const command of ["databricks bundle deploy -t dev `\n  --target prod", "databricks jobs run-now 123 `\n  --profile PROD", "cd .\\apps\\sales\\\ndatabricks bundle deploy -t prod", "databricks bundle deploy -t dev ^\n  --target prod"]) assertDenied(run(command), command);
  for (const command of ["npm test", "databricks bundle deploy -t dev --profile DEV", "git log --oneline HEAD^", "Get-ChildItem apps | Select-Object Name"]) assertAllowed(run(command), command);
});

test("ハーネス本体の実 hook（決め事なし）でもクラスターの起動と hook の迂回を止める", () => {
  // ハーネス本体の tools/agent-hook.mjs をそのまま起こす。拒否の時は記録を書かない（HARNESS_DRIVE_ID なし）。
  for (const provider of ["claude", "copilot"]) {
    for (const command of ["databricks clusters start 0123-abc --profile DEV", "databricks clusters resize 0123-abc --num-workers 2 --profile DEV", "git commit --no-verify -m x"]) {
      const result = invoke(repository, provider, "policy", { ...commandPayload(provider, command), cwd: repository });
      assertDenied(result, command);
      assert.match(result.output.permissionDecisionReason, /クラスターの起動|Gitのhook/, command);
    }
  }
});

test("hook は作業フォルダーの package.json のスクリプトを展開して判定する（両 provider）", async (t) => {
  const root = await fixture(t);
  await put(root, "package.json", { scripts: {
    "deploy:dev": "databricks bundle deploy -t dev --profile DEV", deploy: "databricks bundle deploy -t prod --profile PROD", build: "tsc", prebuild: "rimraf dist",
    release: "echo ok", postrelease: "databricks bundle deploy -t prod", ship: "npm run ship:inner", "ship:inner": "databricks bundle destroy -t dev --profile DEV", test: "node --test",
    loop: "npm run loop",
  } });
  await put(root, "apps/x/package.json", { scripts: { deploy: "databricks bundle deploy -t prod" } });
  await put(root, "broken/package.json", "{ \"scripts\": ");
  for (const provider of ["claude", "copilot"]) {
    for (const command of ["npm run deploy", "npm run deploy:dev -- -t prod", "npm run release", "npm run ship", "npm --prefix apps/x run deploy", "yarn deploy", "pnpm run deploy", "bun run deploy",
      "npx dotenv -- npm run deploy", "npm run loop", "npm --prefix broken test"]) {
      assertDenied(invoke(root, provider, "policy", commandPayload(provider, command)), `${provider}: ${command}`);
    }
    // 作業フォルダー（入力の cwd）の package.json を読む。
    assertDenied(invoke(root, provider, "policy", { ...commandPayload(provider, "npm run deploy"), cwd: join(root, "apps/x") }), `${provider}: cwd`);
    for (const command of ["npm run deploy:dev", "npm run build", "npm test", "npm run x", "pnpm deploy", "npm ci"]) {
      assertAllowed(invoke(root, provider, "policy", commandPayload(provider, command)), `${provider}: ${command}`);
    }
  }
  const claudeDeny = invoke(root, "claude", "policy", commandPayload("claude", "cd apps/x && npm run deploy"));
  assertDenied(claudeDeny);
  assert.match(claudeDeny.output.permissionDecisionReason, /package\.json のスクリプト「deploy」/);
});

test("hook はスクリプト名の後ろの --prefix・run を省いた pnpm・スクリプトの中の --no-verify も止める（両 provider）", async (t) => {
  const root = await fixture(t);
  await put(root, "package.json", { scripts: { pdeploy: "databricks bundle deploy -t prod --profile PROD", nv: "git commit --no-verify -m x", clean: "git clean -fdx", build: "tsc" } });
  await put(root, "apps/x/package.json", { scripts: { onlyx: "databricks bundle deploy -t prod --profile PROD" } });
  for (const provider of ["claude", "copilot"]) {
    for (const command of ["npm run onlyx --prefix apps/x", "pnpm --dir apps/x onlyx", "pnpm pdeploy", "npm run nv"]) {
      assertDenied(invoke(root, provider, "policy", commandPayload(provider, command)), `${provider}: ${command}`);
    }
    for (const command of ["pnpm deploy", "bun test", "npm run clean", "pnpm build", "npm run onlyx"]) {
      assertAllowed(invoke(root, provider, "policy", commandPayload(provider, command)), `${provider}: ${command}`);
    }
  }
});

test("hook はスクリプト名の後ろの場所の旗を、旗の先と旗の無い場所の両方で判定する（両 provider）", async (t) => {
  const root = await fixture(t);
  await put(root, "package.json", { scripts: { deploy: "databricks bundle deploy -t prod --profile PROD", build: "tsc" } });
  await put(root, "apps/web/package.json", { scripts: { deploy: "databricks bundle deploy -t dev --profile DEV", build: "tsc" } });
  for (const provider of ["claude", "copilot"]) {
    for (const command of ["pnpm run deploy --dir apps/web", "bun run deploy --cwd apps/web"]) {
      assertDenied(invoke(root, provider, "policy", commandPayload(provider, command)), `${provider}: ${command}`);
    }
    for (const command of ["pnpm --dir apps/web run deploy", "bun run build --cwd apps/web"]) {
      assertAllowed(invoke(root, provider, "policy", commandPayload(provider, command)), `${provider}: ${command}`);
    }
  }
});

test("hook は package.json の無い場所から親へさかのぼり、行き先の無い cd の後は元の場所でも判定する（両 provider）", async (t) => {
  // 最上位に package.json を置くので、さかのぼりはそこで止まる（tmpdir の祖先の package.json に左右されない）。
  const root = await fixture(t);
  await put(root, "package.json", { scripts: { deploy: "databricks bundle deploy -t prod", build: "tsc" } });
  await put(root, "apps/x/package.json", { scripts: { deploy: "echo harmless" } });
  await mkdir(join(root, "apps/y"), { recursive: true });
  for (const provider of ["claude", "copilot"]) {
    // cd の行き先が無い（apps/z）・行き先からさかのぼると無害な package.json に当たるが行き先は無い（apps/x/typo。hook が isDirectory を渡していなければ通る）。
    for (const command of ["cd apps/z; npm run deploy", "cd apps/x/typo; npm run deploy", "cd apps/y; npm run deploy"]) {
      const result = invoke(root, provider, "policy", commandPayload(provider, command));
      assertDenied(result, `${provider}: ${command}`);
      assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? "", /package\.json のスクリプト「deploy」/, `${provider}: ${command}`);
    }
    // 作業フォルダー（入力の cwd）が package.json の無い apps/y。
    assertDenied(invoke(root, provider, "policy", { ...commandPayload(provider, "npm run deploy"), cwd: join(root, "apps/y") }), `${provider}: cwd apps/y`);
    // 存在する apps/x へ移った後の無害な deploy と、作業フォルダーが apps/x の deploy は通す。
    assertAllowed(invoke(root, provider, "policy", commandPayload(provider, "cd apps/x; npm run deploy")), `${provider}: cd apps/x`);
    assertAllowed(invoke(root, provider, "policy", { ...commandPayload(provider, "npm run deploy"), cwd: join(root, "apps/x") }), `${provider}: cwd apps/x`);
  }
});

test("hook は workspace の旗（npm -w apps/x・yarn workspace 名前）の run deploy を、選んだ workspace の package.json で判定する（claude・copilot）", async (t) => {
  // 最上位の deploy は無害、apps/x（名前 x）の deploy は本番配備、apps/y（名前 y）の deploy は無害。宣言は package.json の workspaces と pnpm-workspace.yaml。
  const root = await fixture(t);
  await put(root, "package.json", { name: "root", workspaces: ["apps/*"], scripts: { deploy: "echo top", build: "tsc" } });
  await put(root, "pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
  await put(root, "apps/x/package.json", { name: "x", scripts: { deploy: "databricks bundle deploy -t prod", build: "tsc" } });
  await put(root, "apps/y/package.json", { name: "y", scripts: { deploy: "echo harmless", build: "tsc" } });
  for (const [provider, command] of [["claude", "npm -w apps/x run deploy"], ["copilot", "yarn workspace x deploy"]]) {
    const result = invoke(root, provider, "policy", commandPayload(provider, command));
    assertDenied(result, `${provider}: ${command}`);
    assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? result.output.permissionDecisionReason ?? "", /package\.json のスクリプト「deploy」の中身で判定しました。本番/, `${provider}: ${command}`);
  }
  // 無害な workspace を名前・場所で選ぶ形と、workspace の build は細かい判定では止めない（hook が name・workspaces・一覧を読み手に渡している）。
  // workspace の旗はランナーの実行の印なので、関門が承認を求める（deny にはしない）。旗の無い npm run deploy は通す。
  for (const provider of ["claude", "copilot"]) {
    for (const command of ["yarn workspace y deploy", "npm -w apps/y run deploy", "pnpm --filter y run deploy", "pnpm -r run build"]) {
      assertAsked(invoke(root, provider, "policy", commandPayload(provider, command)), `${provider}: ${command}`);
    }
    assertAllowed(invoke(root, provider, "policy", commandPayload(provider, "npm run deploy")), `${provider}: npm run deploy`);
  }
});

test("hook はパイプ・バックグラウンドの段の cd の後ろの npm run deploy を、元の場所でも判定して止める（両 provider）", async (t) => {
  // 最上位の deploy は本番配備、apps/x の deploy は無害。パイプの段の cd は後ろの npm の場所を変えない。
  const root = await fixture(t);
  await put(root, "package.json", { scripts: { deploy: "databricks bundle deploy -t prod", build: "tsc" } });
  await put(root, "apps/x/package.json", { scripts: { deploy: "echo harmless" } });
  for (const provider of ["claude", "copilot"]) {
    for (const command of ["cd apps/x | npm run deploy", "cd apps/x & npm run deploy", "cd apps/x | cat; npm run deploy"]) {
      const result = invoke(root, provider, "policy", commandPayload(provider, command));
      assertDenied(result, `${provider}: ${command}`);
      assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? "", /package\.json のスクリプト「deploy」/, `${provider}: ${command}`);
    }
    // 移動が後ろに効く区切りの cd の後の無害な deploy は通す。
    for (const command of ["cd apps/x && npm run deploy", "cd apps/x && npm run deploy | tee log"]) {
      assertAllowed(invoke(root, provider, "policy", commandPayload(provider, command)), `${provider}: ${command}`);
    }
  }
});

test("hook はスクリプトの中の行き先の分からない cd（$INIT_CWD）で呼び出し元へ戻る本番配備を止め、呼び出し元が同じ場所なら通す（両 provider）", async (t) => {
  // 最上位の deploy は本番配備、apps/x の deploy は無害。apps/x の go は npm を呼んだ場所（INIT_CWD）へ戻って deploy を走らせる。
  const root = await fixture(t);
  await put(root, "package.json", { scripts: { deploy: "databricks bundle deploy -t prod", build: "tsc" } });
  await put(root, "apps/x/package.json", { scripts: { deploy: "echo harmless", go: 'cd "$INIT_CWD" && npm run deploy' } });
  for (const provider of ["claude", "copilot"]) {
    const result = invoke(root, provider, "policy", commandPayload(provider, "npm --prefix apps/x run go"));
    assertDenied(result, `${provider}: npm --prefix apps/x run go`);
    assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? "", /package\.json のスクリプト「go」の中身で判定しました。本番/, `${provider}: npm --prefix apps/x run go`);
    // 作業フォルダー（入力の cwd）が apps/x なら、INIT_CWD も apps/x で、無害な deploy だけが走る。
    assertAllowed(invoke(root, provider, "policy", { ...commandPayload(provider, "npm run go"), cwd: join(root, "apps/x") }), `${provider}: cwd apps/x`);
  }
});

// 作業フォルダーが apps/x でも、スクリプトの中の行き先の分からない cd（git の根・$PROJECT_ROOT）は案件の根へ移りうる。
// hook は案件の根（root）を 3 つの判定（commandViolation・scriptsMentionDatabricks・deploymentIntents）に渡し、呼び出す場所から根までの祖先でも判定する。
test("hook は作業フォルダーが apps/x でも、スクリプトの中の行き先の分からない cd の後の案件の根の本番配備を止め、$INIT_CWD へ戻る形は通す（両 provider）", async (t) => {
  const root = await fixture(t);
  await put(root, "package.json", { scripts: { deploy: "databricks bundle deploy -t prod", build: "tsc" } });
  await put(root, "apps/x/package.json", { scripts: { deploy: "echo harmless", gitroot: "cd $(git rev-parse --show-toplevel) && npm run deploy",
    rootvar: 'cd "$PROJECT_ROOT" && npm run deploy', go: 'cd "$INIT_CWD" && npm run deploy' } });
  const cwd = join(root, "apps/x");
  for (const provider of ["claude", "copilot"]) {
    for (const name of ["gitroot", "rootvar"]) {
      const result = invoke(root, provider, "policy", { ...commandPayload(provider, `npm run ${name}`), cwd });
      assertDenied(result, `${provider}: npm run ${name}`);
      assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? result.output.permissionDecisionReason ?? "", new RegExp(`package\\.json のスクリプト「${name}」の中身で判定しました。本番`), `${provider}: npm run ${name}`);
    }
    // 止めすぎない: npm を呼んだ場所（apps/x）へ戻る $INIT_CWD の形と、apps/x の無害な deploy は通す。
    for (const command of ["npm run go", "npm run deploy"]) assertAllowed(invoke(root, provider, "policy", { ...commandPayload(provider, command), cwd }), `${provider}: ${command}`);
  }
});

test("決め事のある案件の hook は、スクリプトの中の行き先の分からない cd の後の根の dev の配備も、決め事を読み包んだ配備として止める（両 provider）", async (t) => {
  const root = await fixture(t);
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  await put(root, "databricks.yml", "bundle:\n  name: demo\ntargets:\n  dev:\n    mode: development\n  prod:\n    mode: production\n");
  await put(root, "platform.config.json", {
    schemaVersion: 1, platform: { id: "acme", version: "2026-10" },
    environments: [
      { id: "dev", role: "development", match: { workspaceHost: "https://dev.cloud.databricks.com" }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: "agent" } },
      { id: "prod", role: "production", match: { workspaceHost: "https://prod.cloud.databricks.com", catalog: "prod_sales" }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: "human", route: "リリース手順書" } },
    ],
    targets: { dev: "dev", prod: "prod" },
    approval: { actor: "利用者", decidedAt: "2026-10-04T00:00:00Z", evidence: "work/evidence/platform/2026-10-04-decision.md", provenance: "human-decision-record" },
  });
  // 根の devdeploy は dev の配備（プロファイルを明示）。apps/x の rootdev は根へ移って devdeploy を呼ぶ。apps/x には devdeploy が無い。
  await put(root, "package.json", { scripts: { devdeploy: "databricks bundle deploy -t dev --profile DEV" } });
  await put(root, "apps/x/package.json", { scripts: { rootdev: 'cd "$PROJECT_ROOT" && npm run devdeploy', build: "tsc" } });
  const env = { DATABRICKS_CONFIG_PROFILE: "", DATABRICKS_HOST: "" };
  const cwd = join(root, "apps/x");
  for (const provider of ["claude", "copilot"]) {
    const result = invoke(root, provider, "policy", { ...commandPayload(provider, "npm run rootdev"), cwd }, env);
    assertDenied(result, `${provider}: npm run rootdev`);
    assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? result.output.permissionDecisionReason ?? "", /包まず/, `${provider}: npm run rootdev`);
    assertAllowed(invoke(root, provider, "policy", { ...commandPayload(provider, "npm run build"), cwd }, env), `${provider}: npm run build`);
  }
});


// 最上位の deploy は本番配備、apps/x の deploy は無害。作業フォルダーは apps/x。
async function cdDestinationFixture(t) {
  const root = await fixture(t);
  await put(root, "package.json", { scripts: { deploy: "databricks bundle deploy -t prod", build: "tsc" } });
  await put(root, "apps/x/package.json", { scripts: { deploy: "echo harmless" } });
  return { root, cwd: join(root, "apps/x") };
}
function assertDeployDeniedByHook(root, provider, command, cwd) {
  const result = invoke(root, provider, "policy", { ...commandPayload(provider, command), cwd });
  assertDenied(result, `${provider}: ${command}`);
  assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? "", /package\.json のスクリプト「deploy」/, `${provider}: ${command}`);
}

test("hook は PowerShell の値を取る旗・空白の無い cd.. の後の、最上位の本番 deploy を止める（copilot）", async (t) => {
  const { root, cwd } = await cdDestinationFixture(t);
  for (const command of ["Set-Location -ErrorAction Ignore ..\\..; npm run deploy", "cd..; cd..; npm run deploy"]) assertDeployDeniedByHook(root, "copilot", command, cwd);
  // 止めすぎない: 作業フォルダーの無害な deploy は通す。
  assertAllowed(invoke(root, "copilot", "policy", { ...commandPayload("copilot", "npm run deploy"), cwd }), "copilot: npm run deploy");
});

test("hook は Git Bash の cd /c/… の後の、最上位の本番 deploy を止める（claude）",
  { skip: process.platform !== "win32" && "claude の Bash が Git Bash になるのは Windows だけ（/c/… の読み替えは shell-parse.test.mjs で全 OS で試す）" }, async (t) => {
  const { root, cwd } = await cdDestinationFixture(t);
  const drive = root.replace(/^([A-Za-z]):/, (_, letter) => `/${letter.toLowerCase()}`).replaceAll("\\", "/");
  assertDeployDeniedByHook(root, "claude", `cd ${drive} && npm run deploy`, cwd);
  assertAllowed(invoke(root, "claude", "policy", { ...commandPayload("claude", `cd ${drive}/apps/x && npm run deploy`), cwd }), "claude: /c/…/apps/x");
});

test("hook は PowerShell のパイプの入力で移る Set-Location の後の、移った先の本番 deploy を止める（copilot の powershell・claude の PowerShell）", async (t) => {
  // 逆向き: 最上位の deploy は無害、apps/x の deploy は本番配備。作業フォルダーは最上位。
  const root = await fixture(t);
  await put(root, "package.json", { scripts: { deploy: "echo harmless", build: "tsc" } });
  await put(root, "apps/x/package.json", { scripts: { deploy: "databricks bundle deploy -t prod" } });
  const payloads = command => [["copilot", { toolName: "powershell", toolArgs: { command } }], ["claude", { tool_name: "PowerShell", tool_input: { command } }]];
  for (const command of ["'apps/x' | Set-Location; npm run deploy", "Get-Item apps/x | Set-Location; npm run deploy"]) {
    for (const [provider, payload] of payloads(command)) {
      const result = invoke(root, provider, "policy", { ...payload, cwd: root });
      assertDenied(result, `${provider}: ${command}`);
      assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? result.output.permissionDecisionReason ?? "", /package\.json のスクリプト「deploy」/, `${provider}: ${command}`);
    }
  }
  // 止めすぎない: 最上位の無害な deploy は通す。
  for (const [provider, payload] of payloads("npm run deploy")) assertAllowed(invoke(root, provider, "policy", { ...payload, cwd: root }), `${provider}: npm run deploy`);
  // 止めすぎない: 無害な案件（最上位が本番、apps/x が無害）で apps/x へ移った後の deploy は通す。
  const { root: harmless } = await cdDestinationFixture(t);
  for (const [provider, payload] of payloads("cd apps/x; npm run deploy")) assertAllowed(invoke(harmless, provider, "policy", { ...payload, cwd: harmless }), `${provider}: cd apps/x`);
});

test("hook は外部プログラムの前置きの後ろの cd・Start-Job の中の Set-Location の後の、元の場所の本番 deploy を止め、逆向きの案件では止めない", async (t) => {
  // 前向き: 最上位の deploy は本番配備、apps/x は無害。作業フォルダーは最上位。
  const { root } = await cdDestinationFixture(t);
  const bash = "env cd apps/x; npm run deploy", powershell = "Start-Job { Set-Location apps\\x }; npm run deploy";
  // bash の形は claude の Bash と copilot の powershell、PowerShell の形は copilot の powershell と claude の PowerShell で渡す。
  const cases = [["claude", commandPayload("claude", bash)], ["copilot", commandPayload("copilot", bash)],
    ["copilot", { toolName: "powershell", toolArgs: { command: powershell } }], ["claude", { tool_name: "PowerShell", tool_input: { command: powershell } }]];
  for (const [provider, payload] of cases) {
    const label = `${provider}: ${payload.tool_input?.command ?? payload.toolArgs.command}`;
    const result = invoke(root, provider, "policy", { ...payload, cwd: root });
    assertDenied(result, label);
    assert.match(result.output.hookSpecificOutput?.permissionDecisionReason ?? result.output.permissionDecisionReason ?? "", /package\.json のスクリプト「deploy」/, label);
  }
  // 逆向き: 最上位の deploy は無害、apps/x の deploy は本番配備。場所は動かないので最上位の無害な deploy だけ。
  const reversed = await fixture(t);
  await put(reversed, "package.json", { scripts: { deploy: "echo harmless", build: "tsc" } });
  await put(reversed, "apps/x/package.json", { scripts: { deploy: "databricks bundle deploy -t prod" } });
  // 細かい判定は止めない。env・Start-Job の前置きの後ろの cd と npm run deploy は関門（前置き・場所の変化）に当たるので、承認を求める（deny にはしない）。
  for (const [provider, payload] of cases) assertAsked(invoke(reversed, provider, "policy", { ...payload, cwd: reversed }), `${provider}: ${payload.tool_input?.command ?? payload.toolArgs.command}`);
});

test("ハーネス本体の実 hook は、ハーネスの確認・同期・通常のコミットを止めない", () => {
  for (const provider of ["claude", "copilot"]) {
    for (const command of ["npm test", "npm run test:harness", "npm run harness:check", "npm run agent-assets:sync", "git commit -m x", "git config core.hooksPath"]) {
      assertAllowed(invoke(repository, provider, "policy", { ...commandPayload(provider, command), cwd: repository }), `${provider}: ${command}`);
    }
  }
});

for (const provider of ["claude", "copilot"]) {
  test(`${provider}: 配備先の重ね書きや別の経路でも、本番・破壊的な操作を止め、通常の開発の操作は止めない`, async (t) => {
    const root = await fixture(t);
    for (const command of deniedVariants) assertDenied(invoke(root, provider, "policy", commandPayload(provider, command)), command);
    for (const command of allowedVariants) assertAllowed(invoke(root, provider, "policy", commandPayload(provider, command)), command);
    for (const command of askedVariants) assertAsked(invoke(root, provider, "policy", commandPayload(provider, command)), command);
  });

  test(`${provider} preserves safe development commands without granting approval`, async (t) => {
    const root = await fixture(t);
    for (const command of safeCommands) assertAllowed(invoke(root, provider, "policy", commandPayload(provider, command)), command);
  });

  for (const [name, command] of deniedCommands) {
    test(`${provider} denies ${name}`, async (t) => {
      const root = await fixture(t);
      assertDenied(invoke(root, provider, "policy", commandPayload(provider, command)), command);
    });
  }

  test(`${provider} inspects JSON-encoded tool arguments`, async (t) => {
    const root = await fixture(t);
    const payload = commandPayload(provider, "git -C project push --force origin feature");
    const field = provider === "claude" ? "tool_input" : "toolArgs";
    payload[field] = JSON.stringify(payload[field]);
    assertDenied(invoke(root, provider, "policy", payload));
  });

  test(`${provider} fails closed for malformed JSON`, async (t) => {
    const root = await fixture(t);
    assertDenied(invoke(root, provider, "policy", '{"toolName":'));
  });

  for (const [name, payload] of [["null payload", null], ["array payload", []], ["primitive payload", 12], ["empty payload", {}], ["invalid command type", { toolName: "bash", toolArgs: { command: { hidden: "DROP TABLE orders" } } }]]) {
    test(`${provider} fails closed for ${name}`, async (t) => {
      const root = await fixture(t);
      assertDenied(invoke(root, provider, "policy", payload));
    });
  }

  for (const path of ["AGENTS.md", "harness.config.json", "tools/agent-hook.mjs", "harness/evals/route-cases.json", "harness/schemas/loop.schema.json", ".claude/settings.json", ".github/hooks/harness.json", ".claude\\settings.json", "tools/lib/evidence.mjs", "tools/lib/loop.mjs"]) {
    test(`${provider} protects loop control file ${path}`, async (t) => {
      const root = await fixture(t);
      assertDenied(invoke(root, provider, "policy", editPayload(provider, path), { HARNESS_LOOP_ID: "loop-under-test" }));
    });
  }

  test(`${provider} allows separate harness maintenance outside an autonomous loop`, async (t) => {
    const root = await fixture(t);
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "AGENTS.md")));
  });

  test(`${provider} does not mistake application content for a protected edit target`, async (t) => {
    const root = await fixture(t);
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "apps/help/page.tsx", "<p>Read AGENTS.md for team instructions.</p>"), { HARNESS_LOOP_ID: "loop-under-test" }));
  });

  test(`${provider} inspects raw apply_patch targets inside an autonomous loop`, async (t) => {
    const root = await fixture(t);
    const patch = "*** Begin Patch\n*** Update File: tools/lib/evidence.mjs\n@@\n-export const gate = true;\n+export const gate = false;\n*** End Patch";
    const payload = provider === "claude" ? { tool_name: "apply_patch", tool_input: patch } : { toolName: "apply_patch", toolArgs: patch };
    assertDenied(invoke(root, provider, "policy", payload, { HARNESS_LOOP_ID: "loop-under-test" }));
  });
}

async function stopFixture(t, options = {}) {
  const root = await fixture(t);
  const checkpoint = options.checkpoint ?? new Date(Date.now() - 120_000).toISOString();
  await put(root, "work/sessions/session-one.md", `---\nid: session-one\nstatus: active\n${checkpoint ? `last_checkpoint: ${checkpoint}\n` : ""}---\n`);
  const loop = {
    id: "loop-one", sessionId: "session-one", status: "active", autoContinue: true,
    createdAt: new Date().toISOString(), gate: null,
    budgets: { maxIterations: 4, maxWallMinutes: 30 },
    iterations: [{ number: 1, startedAt: new Date().toISOString(), finishedAt: null }],
    ...options.loop,
  };
  await put(root, "work/loops/loop-one.json", loop);
  return { root, loop };
}

test("Stop requests a semantic checkpoint for its own active iteration", async (t) => {
  const { root } = await stopFixture(t);
  const result = invoke(root, "claude", "stop", {}, { HARNESS_LOOP_ID: "loop-one" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output.decision, "block");
  assert.match(result.output.reason, /作業記録（session）/);
});

test("Stop respects an existing stop-hook block to prevent an infinite hook loop", async (t) => {
  const { root } = await stopFixture(t);
  assertAllowed(invoke(root, "claude", "stop", { stop_hook_active: true }, { HARNESS_LOOP_ID: "loop-one" }));
});

test("Stop does not continue across a pending human gate or exhausted budget", async (t) => {
  for (const loop of [{ gate: { status: "pending", id: "ui-mock" } }, { budgets: { maxIterations: 1, maxWallMinutes: 30 } }]) {
    const { root } = await stopFixture(t, { loop });
    assertAllowed(invoke(root, "copilot", "stop", {}, { HARNESS_LOOP_ID: "loop-one" }));
  }
});

test("Stop does not interfere with an unrelated task", async (t) => {
  const { root } = await stopFixture(t);
  assertAllowed(invoke(root, "claude", "stop", {}, { HARNESS_LOOP_ID: "another-loop" }));
});

test("Stop permits a checkpoint written after the current iteration started", async (t) => {
  const { root } = await stopFixture(t, { checkpoint: new Date(Date.now() + 1000).toISOString() });
  assertAllowed(invoke(root, "claude", "stop", {}, { HARNESS_SESSION_ID: "session-one" }));
});

test("Stop treats a missing checkpoint as stale", async (t) => {
  const { root } = await stopFixture(t, { checkpoint: "" });
  assert.equal(invoke(root, "claude", "stop", {}, { HARNESS_LOOP_ID: "loop-one" }).output.decision, "block");
});

test("Stop selects the matching loop even when a newer unrelated loop exists", async (t) => {
  const { root, loop } = await stopFixture(t);
  await put(root, "work/loops/z-newer-loop.json", { ...loop, id: "z-newer-loop", sessionId: "another-session" });
  assert.equal(invoke(root, "claude", "stop", {}, { HARNESS_LOOP_ID: "loop-one" }).output.decision, "block");
});

for (const action of ["compact", "failure"]) {
  test(`${action} retains only sanitized event metadata in the isolated fixture`, async (t) => {
    const root = await fixture(t);
    const secret = "dapi01234567890123456789012345678901";
    const result = invoke(root, "copilot", action, { prompt: `private prompt ${secret}`, toolArgs: { command: secret }, toolResponse: secret }, { HARNESS_SESSION_ID: "session-one" });
    assert.equal(result.status, 0, result.stderr);
    const event = JSON.parse(await readFile(join(root, `work/hook-events/session-one-${action}.json`), "utf8"));
    assert.deepEqual(Object.keys(event).sort(), ["checkpointRequired", "event", "observedAt", "schemaVersion", "sessionId"]);
    assert.equal(event.checkpointRequired, true);
    assert.doesNotMatch(JSON.stringify(event) + result.stdout + result.stderr, /dapi0123|private prompt/);
  });

  test(`${action} rejects an environment session path escape`, async (t) => {
    const root = await fixture(t);
    const result = invoke(root, "copilot", action, {}, { HARNESS_SESSION_ID: "../escaped" });
    assert.notEqual(result.status, 0);
    assert.equal((await readdir(root)).includes("escaped-compact.json"), false);
  });
}

// 承認済みの審判（verdict-contract）に属するファイルの凍結と、審判の記録・受領証の常時保護（両 provider の hook 入力）。
test("承認済みの審判に属するファイルは両 provider で凍結し、取り消し後は解く。審判の記録と受領証は常に止める", async (t) => {
  const root = await fixture(t);
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  const requirement = "docs/product/requirements/demo.md", spec = "docs/product/tests/demo.md", checkFile = "tests/ac-01.test.mjs";
  const sha = "b".repeat(64), at = "2026-11-04T00:00:00Z";
  const verdictJson = { schemaVersion: 1, session: "S-1", requirement, requirementSha256: sha, testSpecs: [spec], items: [{ ac: "AC-01", task: null, checks: [{ kind: "test", argv: ["node", "--test", checkFile], files: [checkFile] }], result: null }], baseline: null, createdAt: at, updatedAt: at };
  const approval = (decision) => ({ schemaVersion: 1, sessionId: "S-1", gate: "verdict-contract", decision, actor: "owner", evidence: "work/evidence/human.md", decidedAt: at });
  for (const file of [requirement, spec, checkFile, "apps/demo/src/main.ts"]) await put(root, file, "x");
  await put(root, "work/verdict/S-1.json", verdictJson);
  const frozenText = /承認済みの審判です。変えるなら `verdict revise` で人の承認を取り直してください/;
  for (const provider of ["claude", "copilot"]) {
    // 承認が無い: 止めない。
    await put(root, "work/approvals/S-1/verdict-contract.json", approval("rejected"));
    for (const path of [requirement, spec, checkFile]) assertAllowed(invoke(root, provider, "policy", editPayload(provider, path)), `${provider} ${path} 承認なし`);
    // 承認済み: 直接編集もシェルからの書込みも同じ理由文で止める。実装コードは止めない。
    await put(root, "work/approvals/S-1/verdict-contract.json", approval("approved"));
    for (const path of [requirement, spec, checkFile]) {
      const edited = invoke(root, provider, "policy", editPayload(provider, path));
      assertDenied(edited, `${provider} ${path}`);
      assert.match(edited.output.permissionDecisionReason, frozenText);
      for (const command of [`sed -i s/a/b/ ${path}`, `echo x > ${path}`, `cp apps/demo/src/main.ts ${path}`]) {
        const shell = invoke(root, provider, "policy", commandPayload(provider, command));
        assertDenied(shell, `${provider} ${command}`);
        assert.match(shell.output.permissionDecisionReason, frozenText);
      }
    }
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "apps/demo/src/main.ts")), `${provider} 実装コード`);
    assertAllowed(invoke(root, provider, "policy", commandPayload(provider, "echo x >> apps/demo/src/main.ts")), `${provider} 実装コードへのシェルの書込み`);
    // 取り消し後は止めない。
    await put(root, "work/approvals/S-1/verdict-contract.json", approval("revoked"));
    for (const path of [requirement, spec, checkFile]) assertAllowed(invoke(root, provider, "policy", editPayload(provider, path)), `${provider} ${path} revoked`);
    // 審判の記録と受領証は承認に関係なく常に止める。review の下書きは止めない。
    for (const path of ["work/verdict/S-1.json", "work/reviews/APP-01.task-receipt.json", "work/reviews/S-1.receipt.json"]) {
      assertDenied(invoke(root, provider, "policy", editPayload(provider, path)), `${provider} ${path}`);
      assertDenied(invoke(root, provider, "policy", commandPayload(provider, `echo x > ${path}`)), `${provider} echo > ${path}`);
    }
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "work/reviews/APP-01.json")), `${provider} review の下書き`);
    // 承認は approved だが verdict JSON が読めない: 要件・テスト仕様の置き場所の全体を止める（fail-closed）。実装コードは止めない。
    await put(root, "work/approvals/S-1/verdict-contract.json", approval("approved"));
    await put(root, "work/verdict/S-1.json", "{ broken");
    const unreadable = invoke(root, provider, "policy", editPayload(provider, "docs/product/requirements/other.md"));
    assertDenied(unreadable, `${provider} verdict JSON が読めない`);
    assert.match(unreadable.output.permissionDecisionReason, /verdict JSON が読めない/);
    assertDenied(invoke(root, provider, "policy", commandPayload(provider, "echo x > docs/product/tests/other.md")), `${provider} verdict JSON が読めない（シェル）`);
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "apps/demo/src/main.ts")), `${provider} 実装コード（verdict JSON が読めない時）`);
    await put(root, "work/verdict/S-1.json", verdictJson);
  }
});

// sudo -R / の / をプログラムと読むとコマンドが消え、本番の配備と安全装置の削除が hook を通り抜けていた。
test("hook は claude の Bash の sudo -R / の後ろの本番の配備と、安全装置の削除を deny にする", async t => {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  for (const command of ["sudo -R / databricks bundle deploy -t prod --profile PROD", "sudo --chroot / databricks bundle deploy -t prod --profile PROD",
    "sudo -R / rm tools/agent-hook.mjs", "sudo -R / rm -rf tools"]) {
    assertDenied(invoke(root, "claude", "policy", { ...commandPayload("claude", command), cwd: root }), command);
  }
  assertAllowed(invoke(root, "claude", "policy", { ...commandPayload("claude", "sudo -R / ls src"), cwd: root }), "sudo -R / ls src");
});

// PowerShell の配列の部分式 @( … ) は中身を今のシェルで実行する。中の安全装置の削除・強制 push が hook を通り抜けていた。
test("hook は PowerShell の @( … ) の中の安全装置の削除と強制 push を deny にし、スプラットは通す（copilot の powershell・claude の PowerShell）", async t => {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  const payloads = command => [["copilot", { toolName: "powershell", toolArgs: { command } }], ["claude", { tool_name: "PowerShell", tool_input: { command } }]];
  const reason = (result) => result.output.hookSpecificOutput?.permissionDecisionReason ?? result.output.permissionDecisionReason ?? "";
  for (const [command, pattern] of [["@(Remove-Item tools\\agent-hook.mjs)", /シェルからも/], ["@(git push --force)", /破壊的なGit操作/]]) {
    for (const [provider, payload] of payloads(command)) {
      const result = invoke(root, provider, "policy", { ...payload, cwd: root });
      assertDenied(result, `${provider}: ${command}`);
      assert.match(reason(result), pattern, `${provider}: ${command}`);
    }
  }
  for (const [provider, payload] of payloads("git status @args")) assertAllowed(invoke(root, provider, "policy", { ...payload, cwd: root }), `${provider}: git status @args`);
});

// AC-13: 依頼の時（route）と道具の前（policy）の hook は、会話の記録の場所と時刻だけを .harness/runtime/conversation/ に残し、発言の本文を残さない。
// 道具の前は判定より先に残す（deny の時も残る）。
test("hook は依頼の時と道具の前に会話の記録の場所と時刻だけを残し、本文を残さない（Claude Code・Copilot の形、deny の時も）", async t => {
  const root = await fixture(t);
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const directory = join(root, ".harness/runtime/conversation");
  const secret = "人の秘密の依頼文: 売上の表を作って";
  const shapes = {
    claude: (session, transcript, extra) => ({ session_id: session, transcript_path: transcript, cwd: root, ...extra }),
    copilot: (session, transcript, extra) => ({ sessionId: session, transcriptPath: transcript, cwd: root, timestamp: Date.now(), ...extra }),
  };
  for (const provider of ["claude", "copilot"]) {
    for (const [action, extra, expectDeny] of [
      ["route", { prompt: secret, hook_event_name: "UserPromptSubmit" }, false],
      ["policy", commandPayload(provider, `git status # ${secret}`), false],
      ["policy", commandPayload(provider, `git push --force origin main # ${secret}`), true],
    ]) {
      const session = `${provider}-${action}-${expectDeny ? "deny" : "pass"}`;
      const transcript = join(root, "transcripts", `${session}.jsonl`);
      const before = Date.now();
      const result = invoke(root, provider, action, shapes[provider](session, transcript, extra));
      assert.equal(result.status, 0, result.stderr);
      if (expectDeny) assertDenied(result, `${provider} ${action}`);
      const file = join(directory, `${hash(session)}.json`);
      const text = await readFile(file, "utf8");
      const pointer = JSON.parse(text);
      assert.deepEqual(Object.keys(pointer).sort(), ["provider", "recordedAt", "schemaVersion", "transcriptPath"], `${provider} ${action}`);
      assert.equal(pointer.schemaVersion, 1);
      assert.equal(pointer.provider, provider);
      assert.equal(pointer.transcriptPath, transcript);
      assert.ok(Date.parse(pointer.recordedAt) >= before - 1000, `${provider} ${action}: 時刻`);
      assert.ok(!text.includes(secret) && !text.includes("売上"), `${provider} ${action}: 本文を残さない`);
    }
  }
  for (const name of await readdir(directory)) assert.ok(!(await readFile(join(directory, name), "utf8")).includes("売上"), name);
  // 会話の記録の場所が無い入力では何も残さない（今の hook の振る舞いのまま）。
  const empty = await fixture(t);
  assert.equal(invoke(empty, "claude", "route", { prompt: secret }).status, 0);
  assertDenied(invoke(empty, "claude", "policy", commandPayload("claude", "git push --force origin main")));
  await assert.rejects(readdir(join(empty, ".harness/runtime/conversation")), /ENOENT/);
});

test("hook が残した場所で、照合のモジュールが今の会話の人の発言を照らせる", async t => {
  const root = await fixture(t);
  const human = claudeHuman("はい、その案で進めてください。");
  const transcript = await writeTranscript(root, [claudeAssistant("Q-01 の案: 目的は売上の確認。"), human]);
  invoke(root, "claude", "policy", { ...commandPayload("claude", "git status"), session_id: "s-1", transcript_path: transcript, cwd: root });
  const result = await verifyHumanQuote(root, { quote: "はい、その案で進めてください。", answer: "目的は売上の確認", questionId: "Q-01", env: {} });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.entryId, human.uuid);
});
