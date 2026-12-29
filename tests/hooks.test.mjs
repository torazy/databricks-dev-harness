import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import test from "node:test";
import { installWorkloadCatalog } from "./helpers/workloads.mjs";
import { fillRequirementTemplate } from "./helpers/intake-human.mjs";
import { createIntake } from "../tools/lib/intake.mjs";
import { createHash } from "node:crypto";
import { verifyHumanQuote } from "../tools/lib/human-route.mjs";
import { claudeAssistant, claudeHuman, writeTranscript } from "./helpers/human-route-fixture.mjs";
import { writeRequirementViews } from "../tools/lib/requirements-views.mjs";
import { hasFormat3Set, requirementsCheckWithin, requirementsStopReason } from "../tools/lib/requirements-stop.mjs";
import { requirementsFingerprint } from "../tools/lib/edit-records.mjs";
import { BEFORE_BRIEF_REMOVE, UNOWNED_LATER_NOTE } from "../tools/lib/requirements-next-steps.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function fixture(t) {
  const temporaryBase = await realpath(tmpdir());
  const root = await mkdtemp(join(temporaryBase, "harness-hook-contract-0"));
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
  // 配備の確認を飛ばす旗は、dev でも止める。
  ["bundle deploy with auto-approve even on dev", "databricks bundle deploy -t dev --profile DEV --auto-approve"],
  ["bundle deploy with force even on dev", "databricks bundle deploy -t dev --profile DEV --force"],
  ["apps deploy with auto-approve", "databricks apps deploy -t dev --profile DEV --auto-approve"],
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
  // 配備の確認を飛ばす旗を、検索とコミットの文言に書いただけの形は止めない。
  "grep -rn \"bundle deploy --auto-approve\" vendor", "git commit -m \"hook: databricks bundle deploy --auto-approve と --force を止める\"",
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

// PowerShell のパイプの値は受け手の -Path・-LiteralPath に束縛される。引数に対象の無い Remove-Item へ前の段から保護したパスを渡す形を、
// 引数の形と同じく対話でも無人でも deny にする（copilot の powershell・claude の PowerShell）。
test("hook は PowerShell のパイプの入力で渡す安全装置の削除を対話でも無人でも deny にし、保護していないフォルダーの一覧の削除は通す", async (t) => {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  const payloads = command => [["copilot", { toolName: "powershell", toolArgs: { command } }], ["claude", { tool_name: "PowerShell", tool_input: { command } }]];
  const reason = (result) => result.output.hookSpecificOutput?.permissionDecisionReason ?? result.output.permissionDecisionReason ?? "";
  for (const command of ["Get-Item tools/agent-hook.mjs | Remove-Item", "'.claude/settings.json' | Remove-Item", "gci .. -Recurse | ri", "gci .. -Recurse -Filter agent-hook.mjs | ri"]) {
    for (const [provider, payload] of payloads(command)) {
      for (const env of [{}, { HARNESS_LOOP_ID: "loop-under-test" }]) {
        const result = invoke(root, provider, "policy", { ...payload, cwd: root }, env);
        assertDenied(result, `${provider}: ${command} ${JSON.stringify(env)}`);
        // 再帰の一覧を削除へ渡す形は、フォルダーごとの削除の判定が先に止める（理由はその文）。ほかは守る場所の文。
        assert.match(reason(result), /-Recurse/.test(command) ? /フォルダーごとの削除/ : /シェルからも|案件のフォルダー自身/, `${provider}: ${command}`);
      }
    }
  }
  // 止めすぎない: 保護していないフォルダーの、再帰の無い一覧の削除は通す。
  await put(root, "dist/x.js", "x");
  for (const command of ["gci tmp | Remove-Item", "gci dist | ri"]) {
    for (const [provider, payload] of payloads(command)) {
      for (const env of [{}, { HARNESS_LOOP_ID: "loop-under-test" }]) assertAllowed(invoke(root, provider, "policy", { ...payload, cwd: root }, env), `${provider}: ${command} ${JSON.stringify(env)}`);
    }
  }
  // 保護していないフォルダーでも、再帰の一覧を削除へ渡す形はフォルダーごとの削除として deny（find … -delete と同じ扱い）。
  for (const [provider, payload] of payloads("gci dist -Recurse | ri")) {
    for (const env of [{}, { HARNESS_LOOP_ID: "loop-under-test" }]) {
      const result = invoke(root, provider, "policy", { ...payload, cwd: root }, env);
      assertDenied(result, `${provider}: gci dist -Recurse | ri ${JSON.stringify(env)}`);
      assert.match(reason(result), /フォルダーごとの削除/, `${provider}: gci dist -Recurse | ri`);
    }
  }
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

  // 自律ループの保護は、書かれた文字列に加えて、実体の場所に直した根からの相対の名前でも見る（案件でない根でも効く）。
  // 下の書き方はどれも、書かれた文字列のままでは保護対象の型に当たらない。
  test(`${provider}: 実体の場所 AC-05: 案件でない根の loop で、./ を挟んで書いた保護対象（tools/./agent-hook.mjs など）も deny`, async (t) => {
    const root = await fixture(t);
    const loop = { HARNESS_LOOP_ID: "loop-under-test" };
    for (const path of ["tools/./agent-hook.mjs", "tools/./lib/evidence.mjs", "apps/../harness/./router.json", ".claude/./settings.json"]) {
      const result = invoke(root, provider, "policy", editPayload(provider, path), loop);
      assertDenied(result, path);
      assert.match(result.output.permissionDecisionReason, /^自律ループは、自身の方針・評価・承認の仕組みを変更できません/, path);
    }
    // 保護対象でない場所は、同じ書き方でも止めない。loop の外（別途レビューするハーネス保守）は今までどおり通す。
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "apps/./help/page.tsx"), loop), "apps/./help/page.tsx");
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "tools/./agent-hook.mjs")), "loop の外");
  });

  test(`${provider}: 実体の場所 AC-05: 案件でない根の loop で、NTFS のストリームの指定（tools::$INDEX_ALLOCATION/agent-hook.mjs）と実在の 8.3 形式の短い名前（CLAUDE~1/settings.json）で書いた保護対象も deny`, { skip: process.platform !== "win32" && "NTFS のストリームの指定と 8.3 形式の短い名前は Windows だけの書き方。ほかの OS では別の名前の普通のファイル" }, async (t) => {
    const root = await fixture(t);
    await put(root, ".claude/settings.json", "{}");
    const loop = { HARNESS_LOOP_ID: "loop-under-test" };
    // 実在のフォルダー（tools）と、まだ無いフォルダー（harness・.github）へのストリームの指定。
    for (const path of ["tools::$INDEX_ALLOCATION/agent-hook.mjs", "tools:$I30:$INDEX_ALLOCATION/lib/evidence.mjs", "tools\\.\\agent-hook.mjs::$DATA", "harness::$INDEX_ALLOCATION/router.json", ".github::$INDEX_ALLOCATION/hooks/harness.json"]) {
      const result = invoke(root, provider, "policy", editPayload(provider, path), loop);
      assertDenied(result, path);
      assert.match(result.output.permissionDecisionReason, /^自律ループは、自身の方針・評価・承認の仕組みを変更できません/, path);
    }
    // 保護対象でない場所は、ストリームの指定があっても止めない。
    for (const path of ["apps/help/page.tsx::$DATA", "apps::$INDEX_ALLOCATION/help/page.tsx"]) assertAllowed(invoke(root, provider, "policy", editPayload(provider, path), loop), path);
    // 実在の 8.3 形式の短い名前（.claude の別名。番号は実体の場所で確かめて選ぶ）。ボリュームの設定で作られない環境では読み飛ばす。
    const alias = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((number) => `CLAUDE~${number}`).find((name) => {
      try { return realpathSync.native(join(root, name)).toLowerCase() === join(root, ".claude").toLowerCase(); } catch { return false; }
    });
    if (!alias) { t.diagnostic("このボリュームでは 8.3 形式の短い名前が作られないので、短い名前の形は読み飛ばした"); return; }
    for (const path of [`${alias}/settings.json`, `${alias}\\settings.local.json`]) {
      const result = invoke(root, provider, "policy", editPayload(provider, path), loop);
      assertDenied(result, path);
      assert.match(result.output.permissionDecisionReason, /^自律ループは、自身の方針・評価・承認の仕組みを変更できません/, path);
    }
    t.diagnostic(`確かめた短い名前: ${alias}`);
  });

  test(`${provider}: 実体の場所: 案件でない根の loop で、junction を通る保護対象（行き先が実在・まだ無い）と、辿りきれないリンクを通る書き込み先は deny`, { skip: process.platform !== "win32" && "junction は Windows の物（権限なしで作れるリンク）" }, async (t) => {
    const root = await fixture(t);
    const loop = { HARNESS_LOOP_ID: "loop-under-test" };
    // リンクも行き先も、試験の一時フォルダーの中だけ。jt は実在の tools、jn はまだ無い harness、la と lb は互いを指す輪。
    for (const [name, target] of [["jt", "tools"], ["jn", "harness"], ["la", "lb"], ["lb", "la"]]) {
      const made = spawnSync("cmd", ["/c", "mklink", "/J", join(root, name), join(root, target)], { encoding: "utf8" });
      assert.equal(made.status, 0, `${name}: ${made.stderr}`);
    }
    for (const path of ["jt/agent-hook.mjs", "jt/lib/evidence.mjs", "jn/router.json"]) {
      const result = invoke(root, provider, "policy", editPayload(provider, path), loop);
      assertDenied(result, path);
      assert.match(result.output.permissionDecisionReason, /^自律ループは、自身の方針・評価・承認の仕組みを変更できません/, path);
    }
    const circular = invoke(root, provider, "policy", editPayload(provider, "la/x.ts"), loop);
    assertDenied(circular, "輪になったリンク");
    assert.match(circular.output.permissionDecisionReason, /リンクの行き先を辿りきれない.*自律ループの保護対象/, "輪になったリンク");
    // 保護対象でない行き先は止めない。loop の外（別途レビューするハーネス保守）は今までどおり通す。
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "jn/notes.md"), loop), "jn/notes.md");
    assertAllowed(invoke(root, provider, "policy", editPayload(provider, "jt/agent-hook.mjs")), "loop の外");
  });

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
  const { root } = await stopFixture(t, { checkpoint: new Date(Date.now() + 60_000).toISOString() });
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

// 会話の終わりの、形 3 の要件の正本の組の点検（組がこの応答で変わった時だけ 1 回）。
const REQUIREMENTS_DIR = "docs/product/requirements";
const REQUIREMENT_SOURCE = `${REQUIREMENTS_DIR}/10-商品の管理.md`;

// 形 3 の正本の組（表示まで揃って点検に通る）と段 2 の依頼の記録がある案件。
async function requirementsProject(t) {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  await cp(join(repository, "tests/fixtures/requirements-v3"), join(root, REQUIREMENTS_DIR), { recursive: true });
  await writeRequirementViews(join(root, REQUIREMENTS_DIR), { tier: 2 });
  await put(root, "docs/product/intake/R-001/intake.json", { id: "R-001", tier: 2, createdAt: "2026-12-01T00:00:00Z" });
  return root;
}
const hostInput = (provider, payload = {}) => provider === "claude" ? { session_id: "host-req", ...payload } : { sessionId: "host-req", ...payload };
// PreToolUse を通してから書く（実際の編集ツールと同じ順）。表示を作り直さずに正本だけを直すと、表示が正本と食い違う。
async function editThroughHook(root, provider, path, append) {
  const result = invoke(root, provider, "policy", hostInput(provider, editPayload(provider, path)));
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(result.output.permissionDecision ?? result.output.hookSpecificOutput?.permissionDecision, "deny", path);
  const previous = await readFile(join(root, path), "utf8").catch(() => "");
  await put(root, path, previous + append);
}
const stopWith = (root, provider, payload = {}) => invoke(root, provider, "stop", hostInput(provider, payload));

for (const provider of ["claude", "copilot"]) {
  test(`${provider}: 正本を編集ツールで直して表示と食い違ったまま止まると、点検の失敗を 1 回だけ知らせる`, async (t) => {
    const root = await requirementsProject(t);
    await editThroughHook(root, provider, REQUIREMENT_SOURCE, "\n追記した一文。\n");
    const blocked = stopWith(root, provider);
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.equal(blocked.output.decision, "block");
    assert.match(blocked.output.reason, /要件の正本の組（docs\/product\/requirements）がこの応答で変わり、点検に失敗が \d+ 件/);
    assert.match(blocked.output.reason, /views-differ/);
    assert.match(blocked.output.reason, /node tools\/harness\.mjs requirements check --tier 2/);
    assert.match(blocked.output.reason, /利用者にコマンドの実行を頼まないでください/);
    // 知らせた後の停止では、もう点検しない（書くたびには走らせない）。
    assertAllowed(stopWith(root, provider));
  });

  test(`${provider}: 続きの停止（stop_hook_active）では、正本が変わっていても点検しない`, async (t) => {
    const root = await requirementsProject(t);
    await editThroughHook(root, provider, REQUIREMENT_SOURCE, "\n追記した一文。\n");
    assertAllowed(stopWith(root, provider, provider === "claude" ? { stop_hook_active: true } : { stopHookActive: true }));
  });

  test(`${provider}: 正本の組が変わらない応答・製品のファイルだけ・形 2 の文書だけの変更では、組が点検に落ちる状態でも点検しない`, async (t) => {
    const root = await requirementsProject(t);
    // 応答の前から表示が正本と食い違っている（点検すれば落ちる）。
    await put(root, REQUIREMENT_SOURCE, (await readFile(join(root, REQUIREMENT_SOURCE), "utf8")) + "\n前の応答の追記。\n");
    assert.ok(await requirementsStopReason(root), "前提: 点検すれば失敗する");
    // ツールを使わない応答。
    assertAllowed(stopWith(root, provider));
    // 製品のファイルだけ（小さな変更は作業ログへ自動で残る）。
    await editThroughHook(root, provider, "apps/sales/src/table.tsx", "export const width = 160;\n");
    assertAllowed(stopWith(root, provider));
    // 形 2 の文書だけ（同じフォルダーの直下でも doc_format が 3 でない物は組に数えない）。
    await put(root, `${REQUIREMENTS_DIR}/sales.md`, "---\ndoc_format: 2\nstatus: draft\n---\n# 売上表\n");
    await editThroughHook(root, provider, `${REQUIREMENTS_DIR}/sales.md`, "- 列幅を広げる\n");
    assertAllowed(stopWith(root, provider));
  });

  test(`${provider}: 編集ツールを通らない変更（シェルでの写し）で組が変わっても、終了時に点検する`, async (t) => {
    const root = await requirementsProject(t);
    const result = invoke(root, provider, "policy", hostInput(provider, commandPayload(provider, `cp notes.md ${REQUIREMENTS_DIR}/表示/余分.md`)));
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(result.output.permissionDecision ?? result.output.hookSpecificOutput?.permissionDecision, "deny");
    await put(root, `${REQUIREMENTS_DIR}/表示/余分.md`, "# 余分\n");
    const blocked = stopWith(root, provider);
    assert.equal(blocked.output.decision, "block", JSON.stringify(blocked.output));
    assert.match(blocked.output.reason, /views-differ/);
  });

  test(`${provider}: 正本と表示を揃えて直した応答は止めず、作業ログの自動記録は今までどおり残る`, async (t) => {
    const root = await requirementsProject(t);
    await editThroughHook(root, provider, REQUIREMENT_SOURCE, "\n追記した一文。\n");
    await writeRequirementViews(join(root, REQUIREMENTS_DIR), { tier: 2 });
    await editThroughHook(root, provider, "apps/sales/src/table.tsx", "export const width = 160;\n");
    assertAllowed(stopWith(root, provider));
    const logs = await readdir(join(root, "work/log"));
    assert.equal(logs.length, 1);
    const text = await readFile(join(root, "work/log", logs[0]), "utf8");
    assert.match(text, /apps\/sales\/src\/table\.tsx/);
    assert.doesNotMatch(text, /docs\/product\/requirements/);
  });
}

test("要件の点検は締め切りを過ぎると worker を止め、止めずに null を返す（stderr への 1 行は次の試験で確かめる）", async (t) => {
  const root = await requirementsProject(t);
  await put(root, REQUIREMENT_SOURCE, (await readFile(join(root, REQUIREMENT_SOURCE), "utf8")) + "\n追記した一文。\n");
  assert.deepEqual(await requirementsCheckWithin(root, 2, 1), { timedOut: true });
  assert.equal(await requirementsStopReason(root, { deadline: 1 }), null);
  assert.equal(await requirementsStopReason(root, { deadline: 0 }), null);
  // 締め切りに余裕があれば同じ組で失敗を返す（上の null が時間切れによることを確かめる）。
  assert.match(await requirementsStopReason(root, { deadline: 30_000 }), /views-differ/);
});

test("要件の点検が時間切れの時は、止めずに stderr へ確かめ方を 1 行だけ出し、stdout には何も足さない", async (t) => {
  const root = await requirementsProject(t);
  await put(root, REQUIREMENT_SOURCE, (await readFile(join(root, REQUIREMENT_SOURCE), "utf8")) + "\n追記した一文。\n");
  // 既定の知らせ先（process.stderr）を別のプロセスで確かめる。持ち時間 1 ミリ秒（点検の途中で時間切れ。段を書く）と
  // 0（残りが無い。何も読まないので段を書かない）の 2 通り。
  const module = pathToFileURL(join(repository, "tools/lib/requirements-stop.mjs")).href;
  const expected = {
    1: "要件の点検が時間内に終わらなかった。node tools/harness.mjs requirements check --tier 2 で確かめてください。",
    0: "要件の点検の時間が残っていなかった。node tools/harness.mjs requirements check --tier 2|3 で確かめてください。",
  };
  for (const deadline of [1, 0]) {
    const code = `const { requirementsStopReason } = await import(process.argv[1]); const reason = await requirementsStopReason(process.argv[2], { deadline: ${deadline} }); process.stdout.write(JSON.stringify(reason));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code, module, root], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "null", `deadline ${deadline}: 止めない`);
    const lines = result.stderr.split(/\r?\n/).filter(Boolean);
    assert.deepEqual(lines, [expected[deadline]], `deadline ${deadline}`);
  }
  // 持ち時間が 0 以下の時は何も読まない（案件でない・組の無い場所でも、読まずに同じ 1 行だけを出す）。
  const missing = join(root, "まだ無いフォルダー");
  for (const deadline of [0, -5]) {
    const told = [];
    assert.equal(await requirementsStopReason(missing, { deadline, notify: line => told.push(line) }), null);
    assert.deepEqual(told, [expected[0]], `deadline ${deadline}`);
  }
  // 失敗を返す時・点検しない時（段が決まらない）は、知らせを出さない。
  const notices = [];
  assert.match(await requirementsStopReason(root, { deadline: 30_000, notify: line => notices.push(line) }), /views-differ/);
  await rm(join(root, "docs/product/intake"), { recursive: true, force: true });
  assert.equal(await requirementsStopReason(root, { deadline: 30_000, notify: line => notices.push(line) }), null);
  assert.deepEqual(notices, []);
});

test("終了時の点検の要否（形 3 の組があるか）は、形 2 の文書が多くても直下の .md の先頭だけを読んで決める", async (t) => {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo" });
  await Promise.all(Array.from({ length: 201 }, (_, index) => put(root, `${REQUIREMENTS_DIR}/a${String(index).padStart(3, "0")}.md`, "---\ndoc_format: 2\n---\n# 形 2\n")));
  assert.equal(await hasFormat3Set(root), false, "形 2 だけなら点検しない");
  // 形 2 の後ろに並ぶ、本文が先頭の読み取りの量（4KB）より長い形 3 の文書も見つける。
  await put(root, `${REQUIREMENTS_DIR}/z-製品.md`, `---\ndoc_format: 3\npart: 製品\n---\n# 製品\n\n${"あ".repeat(20_000)}\n`);
  assert.equal(await hasFormat3Set(root), true);
});

// 直下に形 2 の .md を読む上限（2000 件）近くまで置いた案件。
async function manyFormat2Project(t, count = 1990) {
  const root = await fixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo" });
  for (let start = 0; start < count; start += 100) {
    await Promise.all(Array.from({ length: Math.min(100, count - start) }, (_, offset) => put(root, `${REQUIREMENTS_DIR}/a${String(start + offset).padStart(4, "0")}.md`, "---\ndoc_format: 2\n---\n# 形 2\n")));
  }
  return root;
}

test("終了時の点検の要否は、直下に形 2 の文書が 2000 件近くあっても stop hook の持ち時間を食わない時間で決まる", async (t) => {
  const root = await manyFormat2Project(t);
  // 作った直後の 1 回目はウイルス対策の走査などで揺れるので、時間は 2 回目で測る（終了時の hook が読むのは前からある文書）。
  assert.equal(await hasFormat3Set(root), false);
  const started = performance.now();
  assert.equal(await hasFormat3Set(root), false);
  const elapsed = performance.now() - started;
  assert.ok(elapsed <= 2500, `1990 件の判定に ${Math.round(elapsed)} ms かかった（点検の締め切り 3 秒より前に使い切らないこと）`);
});

test("組の指紋は、直下に形 2 の文書が 2000 件近くあっても stop のたびの取り直しが stop hook の持ち時間を食わない時間で取れる", async (t) => {
  const root = await manyFormat2Project(t);
  // 作った直後の 1 回目はウイルス対策の走査などで揺れるので、時間は 2 回目で測る（終了時の hook が読むのは前からある文書）。
  const first = await requirementsFingerprint(root);
  assert.match(first ?? "", /^[0-9a-f]{64}$/, "上限 2000 の内なので指紋を取る");
  const started = performance.now();
  assert.equal(await requirementsFingerprint(root), first, "読み直しても同じ指紋");
  const elapsed = performance.now() - started;
  assert.ok(elapsed <= 2500, `1990 件の指紋に ${Math.round(elapsed)} ms かかった（stop の後に作業の記録の確認と点検が続くので、持ち時間を使い切らないこと）`);
});

test("形 3 の組があるかを読む途中で締め切りを過ぎたら、読み切らずに null を返し、終了時の点検は止めずに stderr へ 1 行だけ出す", async (t) => {
  const root = await manyFormat2Project(t);
  await put(root, `${REQUIREMENTS_DIR}/z-製品.md`, "---\ndoc_format: 3\npart: 製品\n---\n# 製品\n");
  assert.equal(await hasFormat3Set(root), true, "前提: 読み切れば形 3 の文書が見つかる");
  // 締め切りを過ぎていれば、末尾の形 3 の文書まで読まずに null（決まらない）を返す。
  assert.equal(await hasFormat3Set(root, { until: performance.now() }), null);
  // 終了時の点検の持ち時間は、組を読む時間と worker の合計に効く。読み切る前に使い切れば点検せず、時間切れの 1 行を出す。
  await put(root, `${REQUIREMENTS_DIR}/z-製品.md`, "---\ndoc_format: 2\n---\n# 形 2\n");
  await put(root, "docs/product/intake/R-001/intake.json", { id: "R-001", tier: 2, createdAt: "2026-12-01T00:00:00Z" });
  const told = [];
  assert.equal(await requirementsStopReason(root, { deadline: 1, notify: line => told.push(line) }), null);
  assert.deepEqual(told, ["要件の点検が時間内に終わらなかった。node tools/harness.mjs requirements check --tier 2 で確かめてください。"]);
  // 時間が足りれば読み切って形 3 の文書が無いと決め、点検しない（知らせも出さない）。上の 1 行が時間切れによることを確かめる。
  const quiet = [];
  assert.equal(await requirementsStopReason(root, { deadline: 30_000, notify: line => quiet.push(line) }), null);
  assert.deepEqual(quiet, []);
});

test("intake create --tier 2 の直後（雛形のまま・表示がまだ無い）の停止は、表示の無さで止めて requirements views --write へ導き、表示を作った雛形は点検に通る", async (t) => {
  const root = await fixture(t);
  await installWorkloadCatalog(root);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  const provider = "claude";
  // 応答の最初のツール（intake create のコマンド）の前に、hook が基準と組の指紋を取る。
  const policy = invoke(root, provider, "policy", hostInput(provider, commandPayload(provider, "node tools/harness.mjs intake create --tier 2 --title 商品の管理 --summary 合成の依頼")));
  assert.equal(policy.status, 0, policy.stderr);
  assert.notEqual(policy.output.permissionDecision ?? policy.output.hookSpecificOutput?.permissionDecision, "deny");
  t.mock.method(console, "log", () => {});
  const created = await createIntake(root, { title: "商品の管理", summary: "合成の依頼。実資源へのアクセスはしない。", workload: ["api"], tier: "2" });
  assert.equal(created.tier, 2);
  const blocked = stopWith(root, provider);
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(blocked.output.decision, "block", JSON.stringify(blocked.output));
  // 雛形のままの組は、表示の無さ（views-differ）に加えて、雛形の行の残りと覆っていない非機能の観点でも点検に失敗する。
  assert.match(blocked.output.reason, /要件の正本の組（docs\/product\/requirements）がこの応答で変わり、点検に失敗が \d+ 件あります（template-row-left、non-functional-aspect-uncovered、views-differ）/);
  // 失敗が表示の無さだけでないので、案内は正本を直すことと、表示だけが古い時の作り直しの両方（requirements-stop.mjs の一般の文）。
  assert.match(blocked.output.reason, /- template-row-left（00-目的と範囲\.md \d+ 行）/);
  assert.match(blocked.output.reason, /表示だけが古い時は requirements views --tier 2 --write で作り直す/);
  assert.match(blocked.output.reason, /node tools\/harness\.mjs requirements check --tier 2/);
  // AI が埋める物の次の手（requirements check の stderr と同じ文）と「回答の画面はまだ渡さない」。
  assert.match(blocked.output.reason, /次の手（template-row-left・non-functional-aspect-uncovered）: AI が雛形の「未確定」の行・節を中身で埋める[^\n]*requirements views --tier 2 --write/);
  assert.match(blocked.output.reason, /回答の画面はまだ人に渡さない[^\n]*承認を止める重い問い（人に聞く問い）は残ってよく/);
  // 表示を作っても、雛形のままなら点検は通らない（表示の無さは消え、雛形の止めだけが残る）。
  await writeRequirementViews(join(root, REQUIREMENTS_DIR), { tier: 2 });
  const templateOnly = await requirementsStopReason(root, { deadline: 30_000 });
  assert.match(templateOnly ?? "", /template-row-left/);
  assert.doesNotMatch(templateOnly ?? "", /views-differ/);
  assert.match(templateOnly ?? "", /回答の画面はまだ人に渡さない/);
  // AI が雛形を埋め（要求の文書を含む）表示を作り直せば、点検に通る（次の停止で止めない）。
  await fillRequirementTemplate(root, { tier: 2 });
  assert.equal(await requirementsStopReason(root, { deadline: 30_000 }), null);
  const policyAgain = invoke(root, provider, "policy", hostInput(provider, commandPayload(provider, "node tools/harness.mjs requirements views --tier 2 --write")));
  assert.equal(policyAgain.status, 0, policyAgain.stderr);
  const after = stopWith(root, provider);
  assert.equal(after.status, 0, after.stderr);
  assert.doesNotMatch(after.output.reason ?? "", /要件の正本の組/);
});

// 骨子の合意の前に書かれた文書（written-before-brief。要件 2026-12-10 の決めること 8）。
// 骨子の段を通る依頼（CLI の intake create --tier 2|3 が作る物。依頼の記録と作業記録だけで、骨子の台帳は空）がある案件。
const BRIEF_PRODUCT = "---\nid: PRODUCT\ntitle: 製品\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n\n# 製品\n\n## 背景と目的\n\n想像で書いた目的。\n";
const briefUnit = title => `---\nid: UNIT\ntitle: ${title}\ndoc_format: 3\npart: まとまり\nstatus: draft\n---\n\n# ${title}\n\n依頼の要約: 想像で書いた要約。\n`;
async function createBriefStageIntake(t, root, title) {
  await installWorkloadCatalog(root);
  if (!console.log.mock) t.mock.method(console, "log", () => {});
  return createIntake(root, { title, summary: "合成の依頼。実資源へのアクセスはしない。", workload: ["api"], tier: "2", briefStage: true });
}

for (const provider of ["claude", "copilot"]) {
  test(`${provider}: 骨子の合意の前の依頼がある案件で、要件の正本の組に文書を手で書いて止まると、written-before-brief で 1 回だけ止め、「骨子の問いを人に出して止まる」を出す`, async (t) => {
    const root = await fixture(t);
    await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
    const created = await createBriefStageIntake(t, root, "商品の管理");
    assert.deepEqual(created.createdDocuments, [], "前提: 骨子の段の依頼は要件の文書を作らない");
    // AI が骨子の合意の前に、製品の文書とまとまりの文書を編集ツールで書く。
    await editThroughHook(root, provider, `${REQUIREMENTS_DIR}/00-製品.md`, BRIEF_PRODUCT);
    await editThroughHook(root, provider, REQUIREMENT_SOURCE, briefUnit("商品の管理"));
    const blocked = stopWith(root, provider);
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.equal(blocked.output.decision, "block", JSON.stringify(blocked.output));
    assert.match(blocked.output.reason, /要件の正本の組（docs\/product\/requirements）がこの応答で変わり、点検に失敗が 2 件あります（written-before-brief）。/);
    assert.match(blocked.output.reason, /- written-before-brief（00-製品\.md）: 骨子の合意の前に書かれた文書/);
    assert.match(blocked.output.reason, /- written-before-brief（10-商品の管理\.md）: 骨子の合意の前に書かれた文書/);
    // 次の手は「骨子の問いを人に出して止まる」と、依頼ごとの骨子の段の手（台帳が空なので、依頼の言い直しと最初の問い）。
    assert.match(blocked.output.reason, /次の手（written-before-brief）: 骨子の問いを人に出して止まる。骨子の合意と展開（intake expand）の前は、要件の正本の組・設計の文書・実行計画を書かない。/);
    assert.ok(blocked.output.reason.includes(`- 依頼 ${created.id}「商品の管理」: 依頼の言い直しと最初の問いを会話に出して止まる（問いは 3〜5 問`), blocked.output.reason);
    assert.match(blocked.output.reason, /要件の文書はまだ書かない/);
    assert.match(blocked.output.reason, /骨子の問い（依頼の言い直しと、出どころの無い項目の問い）を会話に出してこの応答を終えてください/);
    assert.match(blocked.output.reason, /利用者にコマンドの実行を頼まないでください/);
    // 雛形を埋めて点検を通す向きの文（展開の後の手）は出さない。製品の 1 件目なので、組の点検（worker）の失敗も混ぜない。
    assert.doesNotMatch(blocked.output.reason, /AI が雛形の「未確定」の行・節を中身で埋める|失敗が 0 件になったことを確かめてください|views-differ|template-row-left/);
    // 知らせた後の停止では、文書が残っていても、もう止めない（1 連の停止で 1 回。止め続けて会話が終わらない形にしない）。
    assertAllowed(stopWith(root, provider));
  });

  test(`${provider}: 骨子の合意の前に書かれた文書があっても、続きの停止（stop_hook_active）と、組を変えていない応答では止めない`, async (t) => {
    const root = await fixture(t);
    await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
    await createBriefStageIntake(t, root, "商品の管理");
    // 前の応答までに書かれていた文書（この応答では組を変えていない）: 点検すれば失敗するが、止めない。
    await put(root, `${REQUIREMENTS_DIR}/00-製品.md`, BRIEF_PRODUCT);
    assert.match(await requirementsStopReason(root, { deadline: 30_000 }) ?? "", /written-before-brief/, "前提: 点検すれば失敗する");
    assertAllowed(stopWith(root, provider));
    // この応答で書いても、続きの停止では点検しない。
    await editThroughHook(root, provider, REQUIREMENT_SOURCE, briefUnit("商品の管理"));
    assertAllowed(stopWith(root, provider, provider === "claude" ? { stop_hook_active: true } : { stopHookActive: true }));
  });

  test(`${provider}: 製品の 2 件目の依頼が骨子の合意の前でも、前からある組の文書の変更は今までの点検だけで、既にある 00-製品 を written-before-brief にしない。2 件目のまとまりの文書を書いた時だけ足す`, async (t) => {
    const root = await requirementsProject(t);
    const second = await createBriefStageIntake(t, root, "在庫の照会");
    // 前からあるまとまりの文書を直して表示と食い違う: 今までどおり views-differ だけ。
    await editThroughHook(root, provider, REQUIREMENT_SOURCE, "\n追記した一文。\n");
    const blocked = stopWith(root, provider);
    assert.equal(blocked.output.decision, "block", JSON.stringify(blocked.output));
    assert.match(blocked.output.reason, /views-differ/);
    assert.doesNotMatch(blocked.output.reason, /written-before-brief|骨子の問いを人に出して止まる/);
    assertAllowed(stopWith(root, provider));
    // 2 件目のまとまりの文書を手で書くと、その文書だけが written-before-brief になり、今の点検の失敗と一緒に知らせる。
    await editThroughHook(root, provider, `${REQUIREMENTS_DIR}/10-在庫の照会.md`, briefUnit("在庫の照会"));
    const again = stopWith(root, provider);
    assert.equal(again.output.decision, "block", JSON.stringify(again.output));
    assert.match(again.output.reason, /- written-before-brief（10-在庫の照会\.md）/);
    assert.doesNotMatch(again.output.reason, /written-before-brief（(?:00-目的と範囲|00-製品|10-商品の管理)\.md）/);
    assert.ok(again.output.reason.includes(`- 依頼 ${second.id}「在庫の照会」: 依頼の言い直しと最初の問いを会話に出して止まる`), again.output.reason);
    assert.match(again.output.reason, /点検に失敗が \d+ 件あります（written-before-brief、[^）]*views-differ/);
    assertAllowed(stopWith(root, provider));
  });

  test(`${provider}: 前からある形 3 の組（組を作った依頼の記録が無い案件）に骨子の段の依頼を足した後、既存のまとまりの文書を編集して止まっても、骨子の止め（written-before-brief・文書を消す案内）を出さず、今までの点検だけを知らせる`, async (t) => {
    const root = await requirementsProject(t);
    // 手で作った組・見本から写した組・依頼の記録が消えた案件: 組はあるが、組を作った依頼の記録が無い。
    await rm(join(root, "docs/product/intake"), { recursive: true, force: true });
    const created = await createBriefStageIntake(t, root, "在庫の照会");
    assert.equal(created.briefStage.existing.format3Set, true, "前提: 作成の時に形 3 の組が既にあった");
    await editThroughHook(root, provider, REQUIREMENT_SOURCE, "\n追記した一文。\n");
    const blocked = stopWith(root, provider);
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.equal(blocked.output.decision, "block", JSON.stringify(blocked.output));
    assert.match(blocked.output.reason, /点検に失敗が \d+ 件あります（views-differ）。/);
    // 無条件の消す案内（BEFORE_BRIEF_REMOVE の全文）と骨子の止めは出さない。条件つきの文（人に聞く前に書いた物なら…前からある正本なら…）は下で確かめる。
    assert.doesNotMatch(blocked.output.reason, /written-before-brief|骨子の問いを人に出して止まる/);
    assert.ok(!blocked.output.reason.includes(BEFORE_BRIEF_REMOVE), blocked.output.reason);
    assert.ok(!blocked.output.reason.includes("骨子の合意の前に書いた文書は、消すか置き場の外へ移す"), blocked.output.reason);
    assert.ok(BEFORE_BRIEF_REMOVE.startsWith("骨子の合意の前に書いた文書は、消すか置き場の外へ移す（"), "前提: 無条件の消す案内の文");
    // 組を作った依頼の記録も承認の受領証も無い組なので、理由の先頭に知らせの次の手（前からある正本なら、そのままにして人に確かめる）が出る。
    assert.match(blocked.output.reason, /^次の手（set-without-intake）: 依頼の記録の無い要件の文書が \d+ 本あります。この会話で人に聞く前に書いた物なら、消すか置き場の外へ移してから、[^\n]*前からある正本なら、そのままにして人に確かめる。[^\n]*\n要件の正本の組（docs\/product\/requirements）がこの応答で変わり、/);
    // 前からある正本への編集かもしれないので、直し方（表示の作り直し）を但し書きつきで出し、締めの文は条件つきにする（無条件の「書き足さない」は出さない）。
    const viewsStep = blocked.output.reason.split("\n").find((line) => line.startsWith("次の手（views-differ）: "));
    assert.match(viewsStep ?? "", /^次の手（views-differ）: 表示は正本から道具が作る物なので、requirements views --tier \d --write で作り直す（表示を手で直さない）。/);
    assert.ok(viewsStep.endsWith(`（表示を手で直さない）。ハーネスを更新した後にも出る（その時は作り直すだけでよく、承認は変わらない）。${UNOWNED_LATER_NOTE}。`), viewsStep);
    assert.match(blocked.output.reason, /前からある正本への編集は、今までどおり点検の失敗を直してかまいません（表示だけが古い時は node tools\/harness\.mjs requirements views --tier \d --write で作り直す。雛形の行を AI の案で埋めることは、骨子の合意の前にはしない）。この会話で人に聞く前に書いた文書には、書き足したり、雛形を埋めて点検を通そうとしたりしないでください。利用者にコマンドの実行を頼まないでください。$/);
    assert.ok(!blocked.output.reason.includes("要件の文書を書き足したり"), blocked.output.reason);
    assert.doesNotMatch(blocked.output.reason, /AI が雛形の「未確定」の行・節を中身で埋める/);
    assertAllowed(stopWith(root, provider));
    // その依頼の名前のまとまりの文書を合意の前に書いた時は、その文書だけを骨子の止めにする（前からある文書は入れない）。
    await editThroughHook(root, provider, `${REQUIREMENTS_DIR}/10-在庫の照会.md`, briefUnit("在庫の照会"));
    const again = stopWith(root, provider);
    assert.equal(again.output.decision, "block", JSON.stringify(again.output));
    assert.match(again.output.reason, /- written-before-brief（10-在庫の照会\.md）/);
    assert.doesNotMatch(again.output.reason, /written-before-brief（(?:00-目的と範囲|00-製品|10-商品の管理)\.md）/);
    assert.match(again.output.reason, /点検に失敗が \d+ 件あります（written-before-brief、[^）]*views-differ/);
  });

  test(`${provider}: 依頼を作る前に手で書いた形 3 の文書（組を作った依頼の記録も承認も無い）を、骨子の合意の前に編集して止まると、理由の先頭に「依頼の記録の無い要件の文書」の次の手を出し、雛形を埋める手と「失敗が 0 件になったことを確かめて」の締めの文を出さない（止めるのは 1 連の停止で 1 回）`, async (t) => {
    const root = await fixture(t);
    await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
    // 依頼を作る前に書かれた文書（この時点では依頼の記録も組も無い）。
    await put(root, `${REQUIREMENTS_DIR}/00-製品.md`, BRIEF_PRODUCT);
    await put(root, `${REQUIREMENTS_DIR}/10-売上の見える化.md`, briefUnit("売上の見える化"));
    const created = await createBriefStageIntake(t, root, "商品の管理");
    assert.equal(created.briefStage.existing.unowned, true, "前提: 出どころの分からない組の印が付く");
    // この応答で組を変えていなければ止めない（止める条件は変えない）。
    assertAllowed(stopWith(root, provider));
    await editThroughHook(root, provider, `${REQUIREMENTS_DIR}/00-製品.md`, "\n想像で書き足した文。\n");
    const blocked = stopWith(root, provider);
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.equal(blocked.output.decision, "block", JSON.stringify(blocked.output));
    assert.ok(blocked.output.reason.startsWith("次の手（set-without-intake）: 依頼の記録の無い要件の文書が 2 本あります。この会話で人に聞く前に書いた物なら、消すか置き場の外へ移してから、依頼の言い直しと最初の問いを会話に出して止まる。前からある正本なら、そのままにして人に確かめる。骨子の合意の前に、これらの文書の雛形の行を AI の案で埋めない。\n要件の正本の組（docs/product/requirements）がこの応答で変わり、点検に失敗が "), blocked.output.reason);
    assert.doesNotMatch(blocked.output.reason, /AI が雛形の「未確定」の行・節を中身で埋める|回答の画面はまだ人に渡さない|失敗が 0 件になったことを確かめてください/);
    assert.match(blocked.output.reason, /終了する前に、先頭の次の手のとおりにしてこの応答を終えてください[^\n]*雛形を埋めて点検を通そうとしたりしないでください。利用者にコマンドの実行を頼まないでください。$/);
    // 知らせた後の停止では、もう止めない（1 連の停止で 1 回）。
    assertAllowed(stopWith(root, provider));
  });
}

test("要件の点検は、段が決まらない・形 3 の文書が無い・案件でない時は走らない", async (t) => {
  const root = await requirementsProject(t);
  await put(root, REQUIREMENT_SOURCE, (await readFile(join(root, REQUIREMENT_SOURCE), "utf8")) + "\n追記した一文。\n");
  assert.ok(await requirementsStopReason(root, { deadline: 30_000 }));
  await rm(join(root, "docs/product/intake"), { recursive: true, force: true });
  assert.equal(await requirementsStopReason(root, { deadline: 30_000 }), null);
  const plain = await fixture(t);
  await put(plain, "product.config.json", { schemaVersion: 1, name: "demo" });
  await put(plain, `${REQUIREMENTS_DIR}/sales.md`, "---\ndoc_format: 2\n---\n# 売上表\n");
  await put(plain, "docs/product/intake/R-001/intake.json", { id: "R-001", tier: 2, createdAt: "2026-12-01T00:00:00Z" });
  assert.equal(await requirementsStopReason(plain, { deadline: 30_000 }), null);
  const notProject = await requirementsProject(t);
  await rm(join(notProject, "product.config.json"));
  await put(notProject, REQUIREMENT_SOURCE, "壊した\n");
  assert.equal(await requirementsStopReason(notProject, { deadline: 30_000 }), null);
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

// Copilot の hook の入力は、停止（agentStop）だけが会話の記録の場所を持つ（依頼の時・道具の前は持たない）。
test("Copilot の停止の入力で会話の記録の場所が残り、場所の無い道具の前の入力では、同じ会話の場所の記録の時刻だけが新しくなる", async t => {
  const root = await fixture(t);
  const session = "3f2a9c1e-0000-4000-8000-00000000c0de";
  const env = { COPILOT_HOME: join(root, "copilot-home") };
  const transcript = join(root, "copilot-home", "session-state", session, "events.jsonl");
  const file = join(root, ".harness/runtime/conversation", `${createHash("sha256").update(session).digest("hex")}.json`);
  // 依頼の時の入力（場所を持たない）: 場所の記録も events.jsonl も無い間は、何も残さない。
  assert.equal(invoke(root, "copilot", "route", { sessionId: session, timestamp: Date.now(), cwd: root, prompt: "売上の表を作って" }, env).status, 0);
  await assert.rejects(readFile(file, "utf8"), /ENOENT/);
  // 停止の入力（実物の形: cwd・sessionId・stopReason・stop_hook_active・timestamp・transcriptPath）で場所が残る。
  const before = Date.now();
  const stopped = invoke(root, "copilot", "stop", { cwd: root, sessionId: session, stopReason: "end_turn", stop_hook_active: false, timestamp: Date.now(), transcriptPath: transcript }, env);
  assert.equal(stopped.status, 0, stopped.stderr);
  const text = await readFile(file, "utf8");
  const pointer = JSON.parse(text);
  assert.deepEqual(Object.keys(pointer).sort(), ["provider", "recordedAt", "schemaVersion", "transcriptPath"]);
  assert.deepEqual({ provider: pointer.provider, transcriptPath: pointer.transcriptPath }, { provider: "copilot", transcriptPath: transcript });
  assert.ok(Date.parse(pointer.recordedAt) >= before - 1000);
  // 道具の前の入力（場所を持たない）: 同じ会話の場所はそのままで、時刻だけが新しくなる。
  await writeFile(file, `${JSON.stringify({ ...pointer, recordedAt: "2026-12-01T00:00:00.000Z" }, null, 2)}\n`);
  const tool = invoke(root, "copilot", "policy", { sessionId: session, timestamp: Date.now(), cwd: root, toolCallId: "call-1", toolName: "powershell", toolArgs: { command: "git status" } }, env);
  assert.equal(tool.status, 0, tool.stderr);
  const renewed = JSON.parse(await readFile(file, "utf8"));
  assert.equal(renewed.transcriptPath, transcript);
  assert.ok(Date.parse(renewed.recordedAt) >= before - 1000, renewed.recordedAt);
  // Claude Code の hook（provider が claude）は、場所の無い入力で何も書かない（今までどおり）。
  await writeFile(file, `${JSON.stringify({ ...pointer, recordedAt: "2026-12-01T00:00:00.000Z" }, null, 2)}\n`);
  assert.equal(invoke(root, "claude", "policy", { ...commandPayload("claude", "git status"), session_id: session, cwd: root }, env).status, 0);
  assert.equal(JSON.parse(await readFile(file, "utf8")).recordedAt, "2026-12-01T00:00:00.000Z");
});

// ---- Copilot が読んだ .claude/settings.json の側（2 つの置き場の hook が両方走る時の後の置き場） ----
// Copilot（CLI・VS Code）は .github/hooks/harness.json（--provider copilot）とリポジトリの .claude/settings.json（--provider claude）の
// hook を両方走らせる。後の置き場は、環境の COPILOT_CLI・入力の timestamp・transcript_path が無いか events.jsonl・
// .github/hooks/harness.json に同じ動きの hook がある、の 4 つが揃う時に見分け、記録・文脈・停止時の確認をしない（道具の前の判定は返す）。
const MIRROR_SESSION = "c0b1a2d3-0000-4000-8000-000000000001";
const MIRROR_ENV = { COPILOT_CLI: "1" };
const MIRROR_EVENTS = { context: "SessionStart", route: "UserPromptSubmit", policy: "PreToolUse", stop: "Stop", compact: "PreCompact", failure: "PostToolUseFailure" };

async function mirrorFixture(t, base) {
  const root = base ?? await fixture(t);
  await put(root, ".github/hooks/harness.json", await readFile(join(repository, ".github/hooks/harness.json"), "utf8"));
  return root;
}
// Copilot が .claude/settings.json の hook に渡す入力の形（2026-12-05 の実測の欄。本文は架空）。
function mirrorInput(root, action, extra = {}) {
  const byAction = {
    context: { initial_prompt: "売上の画面を直して", source: "new" },
    route: { prompt: "売上の画面を直して" },
    policy: {},
    stop: { stop_hook_active: false, stop_reason: "end_turn" },
    compact: {},
    failure: { tool_name: "Bash" },
  };
  return { cwd: root, hook_event_name: MIRROR_EVENTS[action], session_id: MIRROR_SESSION, timestamp: 1_765_000_000_000, ...byAction[action], ...extra };
}
const copilotTranscript = (root) => join(root, "copilot-state", MIRROR_SESSION, "events.jsonl");
// 案件の中のファイルの一覧（tools/ を除く）。見分けた hook が何も書かないことを確かめる。
async function projectFiles(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((path) => !path.startsWith("tools/")).sort();
}
function assertEmptyObject(result, message) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "{}\n", message);
}
const usageReceipt = (root, session = MIRROR_SESSION) => join(root, ".harness/runtime/usage", `${session}.json`);

test("Copilot の .claude 側の停止は、block の理由がある場面でも {} を返し、会話の長さの受領・作業の記録を書かない", async (t) => {
  const root = await mirrorFixture(t, await requirementsProject(t));
  // 先の置き場（.github 側）の道具の前を通して、要件の正本と製品のファイルを直す（停止で block と作業ログになる状態）。
  await editThroughHook(root, "copilot", REQUIREMENT_SOURCE, "\n追記した一文。\n");
  await editThroughHook(root, "copilot", "apps/sales/src/table.tsx", "export const width = 160;\n");
  const before = await projectFiles(root);
  const transcript = copilotTranscript(root);
  for (const extra of [{ transcript_path: transcript }, {}]) {
    const result = invoke(root, "claude", "stop", mirrorInput(root, "stop", { session_id: "host-req", ...extra }), MIRROR_ENV);
    assertEmptyObject(result, `transcript_path: ${extra.transcript_path ? "events.jsonl" : "なし"}`);
    assert.deepEqual(await projectFiles(root), before, "受領・作業ログ・印を書かず、記録も消さない");
  }
  await assert.rejects(readFile(usageReceipt(root, "host-req")), /ENOENT/);
  // 先の置き場の停止は、今のとおり block の理由を返す（後の置き場が状態を使い切っていない）。
  const blocked = invoke(root, "copilot", "stop", { sessionId: "host-req", timestamp: 1_765_000_000_000, stopReason: "end_turn", stop_hook_active: false, transcriptPath: transcript, cwd: root });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(blocked.output.decision, "block");
  assert.match(blocked.output.reason, /views-differ/);
  assert.ok(JSON.parse(await readFile(usageReceipt(root, "host-req"), "utf8")), "先の置き場は受領を書く");
});

test("Copilot の .claude 側の起動・依頼は {} を返し、文脈を足さず、会話の記録の場所・言語を書かない。要約の前・失敗の後は見分けず今のとおり動く", async (t) => {
  const root = await mirrorFixture(t);
  // 要約の前・失敗の後は、HARNESS_SESSION_ID がある時に work/hook-events/ へ印を書く（起動の時は作業記録の選択に使うので付けない）。
  const envOf = (action, extra = {}) => ({ ...MIRROR_ENV, ...(["compact", "failure"].includes(action) ? { HARNESS_SESSION_ID: "S-mirror" } : {}), ...extra });
  const transcript = copilotTranscript(root);
  for (const action of ["context", "route"]) {
    for (const extra of [{}, { transcript_path: transcript }]) {
      const label = `${action}（transcript_path: ${extra.transcript_path ? "events.jsonl" : "なし"}）`;
      const before = await projectFiles(root);
      const result = invoke(root, "claude", action, mirrorInput(root, action, extra), envOf(action));
      assertEmptyObject(result, label);
      assert.deepEqual(await projectFiles(root), before, `${label}: 何も書かない`);
    }
  }
  // 比べるため、同じ入力で COPILOT_CLI だけを外すと、今のとおり文脈を足し、場所・言語を書く。
  const context = invoke(root, "claude", "context", mirrorInput(root, "context"), envOf("context", { COPILOT_CLI: "" }));
  assert.match(context.output.additionalContext, /orchestrate-work/);
  for (const action of ["route"]) {
    const result = invoke(root, "claude", action, mirrorInput(root, action, { transcript_path: transcript }), envOf(action, { COPILOT_CLI: "" }));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.output.additionalContext, action);
  }
  // 要約の前・失敗の後は、両方の置き場から走るかを確かめていないので見分けない。Copilot の .claude 側の形のままでも、今のとおり文脈を返し印と記録を書く（compact の印は次の起動の時の hook が読んで消すので、起動の後に呼ぶ）。
  for (const action of ["compact", "failure"]) {
    const result = invoke(root, "claude", action, mirrorInput(root, action, { transcript_path: transcript }), envOf(action));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.output.additionalContext, action);
  }
  const files = await projectFiles(root);
  for (const [label, found] of [
    ["会話の記録の場所", files.some((path) => path.startsWith(".harness/runtime/conversation/"))],
    ["言語", files.some((path) => path.startsWith(".harness/runtime/language/"))],
    ["compact の印", files.some((path) => path.endsWith(`/compact/${MIRROR_SESSION}.json`))],
    ["compact の hook-events", files.includes("work/hook-events/S-mirror-compact.json")],
    ["失敗の hook-events", files.includes("work/hook-events/S-mirror-failure.json")],
  ]) assert.ok(found, `${label}: ${files.join(", ")}`);
});

test("Copilot の .claude 側の道具の前は、deny と ask を今のとおり返し、会話の記録の場所・コマンドの記録は書かない", async (t) => {
  const root = await mirrorFixture(t);
  const transcript = copilotTranscript(root);
  const cases = [
    ["git push --force origin main", (result) => assertDenied(result)],
    [askedVariants[0], (result) => assertAsked(result)],
    ["git status", (result) => assertAllowed(result)],
  ];
  for (const [command, check] of cases) {
    const input = mirrorInput(root, "policy", { ...commandPayload("claude", command), tool_use_id: "toolu_mirror", transcript_path: transcript });
    const before = await projectFiles(root);
    const mirrored = invoke(root, "claude", "policy", input, MIRROR_ENV);
    check(mirrored);
    assert.deepEqual(await projectFiles(root), before, `${command}: 記録の補助を書かない`);
    // 判定は見分けない時と同じ（止める力を変えない）。見分けない時は場所を書く。
    const plain = invoke(root, "claude", "policy", input, { COPILOT_CLI: "" });
    assert.deepEqual(mirrored.output, plain.output, command);
    assert.ok((await projectFiles(root)).some((path) => path.startsWith(".harness/runtime/conversation/")), `${command}: 見分けない時は場所を書く`);
    await rm(join(root, ".harness"), { recursive: true, force: true });
    await rm(join(root, "work"), { recursive: true, force: true });
  }
});

// ---- 案件（product.config.json がある）での Copilot の .claude 側 ----
// 会話の持ち主の台帳（.harness/runtime/claims/）は案件でだけ書く。上の試験の土台（mirrorFixture だけ）は案件でないので、台帳まで進まない。
const CLAIMS_LEDGER = ".harness/runtime/claims/ledger.json";
const mirrorProject = async (t) => mirrorFixture(t, await requirementsProject(t));
const ledgerConversations = async (root) => Object.values(JSON.parse(await readFile(join(root, CLAIMS_LEDGER), "utf8")).conversations);
const decisionOfOutput = (result) => result.output.permissionDecision ?? result.output.hookSpecificOutput?.permissionDecision ?? "none";

test("案件で、Copilot の .claude 側の道具の前（deny・ask・通す。シェルと編集ツール）は、会話の持ち主の台帳を含めて何も書かず、判定は見分けない時と同じ", async (t) => {
  const root = await mirrorProject(t);
  const transcript = copilotTranscript(root);
  const cases = [
    ["シェル: deny", commandPayload("claude", "git push --force origin main"), "deny"],
    ["シェル: ask", commandPayload("claude", askedVariants[0]), "ask"],
    ["シェル: 通す", commandPayload("claude", "git status"), "none"],
    // 記録の CLI は、見分けない時に結ぶ予定（claims/pending/）も残す形。
    ["シェル: 記録の CLI（通す）", commandPayload("claude", "node tools/harness.mjs session checkpoint --id S-mirror --summary x"), "none"],
    // 要件の承認の前の依頼（R-001）がある案件なので、製品のファイルの編集は ask、文書の編集は通す。
    ["編集ツール: ask", editPayload("claude", "apps/sales/src/table.tsx"), "ask"],
    ["編集ツール: 通す", editPayload("claude", "docs/product/notes.md"), "none"],
    ["編集ツール: deny", editPayload("claude", "tools/agent-hook.mjs"), "deny"],
  ];
  const initial = await projectFiles(root);
  for (const [label, payload, expected] of cases) {
    const input = mirrorInput(root, "policy", { ...payload, tool_use_id: "toolu_mirror", transcript_path: transcript });
    const mirrored = invoke(root, "claude", "policy", input, MIRROR_ENV);
    assert.equal(mirrored.status, 0, mirrored.stderr);
    assert.equal(decisionOfOutput(mirrored), expected, label);
    if (expected === "deny") assertDenied(mirrored, label);
    if (expected === "ask" && payload.tool_input.command === askedVariants[0]) assertAsked(mirrored, label);
    if (expected === "none") assertAllowed(mirrored, label);
    assert.deepEqual(await projectFiles(root), initial, `${label}: 台帳・結ぶ予定・記録の補助を書かない`);
    // 判定と出力は見分けない時と同じ（止める力を変えない）。見分けない時は、この土台で台帳を書く（土台が台帳まで進むことの確かめ）。
    const plain = invoke(root, "claude", "policy", input, { COPILOT_CLI: "" });
    assert.deepEqual(mirrored.output, plain.output, label);
    assert.equal(mirrored.stdout, plain.stdout, label);
    assert.ok((await projectFiles(root)).includes(CLAIMS_LEDGER), `${label}: 見分けない時は台帳を書く`);
    await rm(join(root, ".harness"), { recursive: true, force: true });
    assert.deepEqual(await projectFiles(root), initial, `${label}: 次の場合の前に元の状態へ戻る`);
  }
});

test("案件で、Copilot の .claude 側の起動・依頼・停止は {} を返し、会話の持ち主の台帳を書かない", async (t) => {
  const root = await mirrorProject(t);
  const transcript = copilotTranscript(root);
  const initial = await projectFiles(root);
  for (const action of ["context", "route", "stop"]) {
    for (const extra of [{}, { transcript_path: transcript }]) {
      const label = `${action}（transcript_path: ${extra.transcript_path ? "events.jsonl" : "なし"}）`;
      assertEmptyObject(invoke(root, "claude", action, mirrorInput(root, action, extra), MIRROR_ENV), label);
      assert.deepEqual(await projectFiles(root), initial, `${label}: 何も書かない`);
    }
    // 同じ入力で COPILOT_CLI だけを外すと、この土台では台帳に provider claude で載る（土台が台帳まで進むことの確かめ）。
    const plain = invoke(root, "claude", action, mirrorInput(root, action), { COPILOT_CLI: "" });
    assert.equal(plain.status, 0, plain.stderr);
    assert.deepEqual((await ledgerConversations(root)).map((entry) => `${entry.provider}:${entry.id}`), [`claude:${MIRROR_SESSION}`], `${action}: 見分けない時は台帳を書く`);
    await rm(join(root, ".harness"), { recursive: true, force: true });
    await rm(join(root, "work"), { recursive: true, force: true });
    assert.deepEqual(await projectFiles(root), initial, `${action}: 次の場合の前に元の状態へ戻る`);
  }
});

test("案件で、Copilot の 1 つの会話が同じ製品のファイルを 2 回編集しても、台帳には provider copilot の 1 件だけが載り、重なりの理由は出ない", async (t) => {
  // 承認待ちの依頼の無い案件（製品のファイルの編集が、重なりが無ければ通る土台）。
  const root = await mirrorFixture(t);
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  const path = "apps/sales/src/table.tsx";
  await put(root, ".gitignore", ".harness/runtime/\n");
  await put(root, path, "export const width = 120;\n");
  const git = (...args) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "test");
  git("config", "core.autocrlf", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const transcript = copilotTranscript(root);
  // 先の置き場（.github 側。Copilot の形の入力）と後の置き場（.claude 側。Claude の形の入力・COPILOT_CLI・timestamp）を、同じ会話の id で走らせる。
  const github = (action, payload = {}) => invoke(root, "copilot", action, { sessionId: MIRROR_SESSION, timestamp: 1_765_000_000_000, cwd: root, ...payload });
  const claudeSide = (action, payload = {}) => invoke(root, "claude", action, mirrorInput(root, action, { transcript_path: transcript, ...payload }), MIRROR_ENV);
  const editOnce = async (label, content) => {
    const outputs = [github("policy", editPayload("copilot", path, content)), claudeSide("policy", editPayload("claude", path, content))];
    for (const [index, result] of outputs.entries()) {
      const side = `${label}・${index === 0 ? ".github 側" : ".claude 側"}`;
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /別の会話が未コミットで編集中/, side);
      assert.equal(decisionOfOutput(result), "none", `${side}: ${result.stdout}`);
    }
    await put(root, path, content);
  };
  await editOnce("1 回目", "export const width = 160;\n");
  assert.match(git("status", "--porcelain"), /table\.tsx/, "1 回目の編集が未コミットで残っている");
  // 応答の終わり（両方の置き場）。先の置き場が、この会話の未コミットの一覧に編集したファイルを残す。
  assert.equal(github("stop", { stopReason: "end_turn", stop_hook_active: false, transcriptPath: transcript }).status, 0);
  assertEmptyObject(claudeSide("stop"), "後の置き場の停止");
  const afterStop = await ledgerConversations(root);
  assert.deepEqual(afterStop.map((entry) => `${entry.provider}:${entry.id}`), [`copilot:${MIRROR_SESSION}`], "停止の後も 1 件");
  assert.deepEqual(afterStop[0].dirtyFiles, [path], "未コミットの一覧に編集したファイルが載る（重なりの確認が見る物）");
  await editOnce("2 回目", "export const width = 200;\n");
  const conversations = await ledgerConversations(root);
  assert.deepEqual(conversations.map((entry) => `${entry.provider}:${entry.id}`), [`copilot:${MIRROR_SESSION}`], "1 つの会話は台帳に 1 件（provider copilot）だけ");
  // 土台が重なりを見つけられることの確かめ: 別の会話（id が違う）が同じファイルを書こうとすると、重なりの理由で ask になる。
  const other = invoke(root, "claude", "policy", { session_id: "another-conversation", cwd: root, ...editPayload("claude", path) }, { COPILOT_CLI: "" });
  assert.equal(decisionOfOutput(other), "ask");
  assert.match(other.output.permissionDecisionReason, /^別の会話が未コミットで編集中のファイルです（apps\/sales\/src\/table\.tsx）/);
});

test("4 つの条件のどれかが欠ける時と --provider copilot の時は、Copilot の .claude 側と見なさず今のとおり動く", async (t) => {
  const transcript = (root) => copilotTranscript(root);
  const variants = [
    ["COPILOT_CLI が無い", { env: { COPILOT_CLI: "" } }],
    ["timestamp が無い", { drop: "timestamp" }],
    ["transcript_path が <会話の ID>.jsonl", { transcriptName: `${MIRROR_SESSION}.jsonl` }],
    [".github/hooks/harness.json が無い", { hooks: null }],
    [".github/hooks/harness.json が壊れている", { hooks: "{" }],
    ["同じ動きの hook が無い（別の動きと --provider の無い hook）", { hooks: JSON.stringify({ version: 1, hooks: Object.fromEntries(
      ["sessionStart", "userPromptSubmitted", "preToolUse", "agentStop"].map((event, index) => [event, [
        { type: "command", bash: `node tools/agent-hook.mjs ${["stop", "context", "route", "policy"][index]} --provider copilot`, powershell: `node tools/agent-hook.mjs ${["context", "route", "policy", "stop"][index]}` },
      ]])) }) }],
    ["--provider copilot", { provider: "copilot" }],
  ];
  for (const [label, variant] of variants) {
    const root = await fixture(t);
    if (variant.hooks === undefined) await mirrorFixture(t, root);
    else if (variant.hooks !== null) await put(root, ".github/hooks/harness.json", variant.hooks);
    const provider = variant.provider ?? "claude";
    const env = { ...MIRROR_ENV, ...variant.env };
    const path = variant.transcriptName ? join(root, "claude-state", variant.transcriptName) : transcript(root);
    const shape = (action, extra = {}) => {
      const input = mirrorInput(root, action, { transcript_path: path, ...extra });
      if (variant.drop) delete input[variant.drop];
      return input;
    };
    const context = invoke(root, provider, "context", shape("context"), env);
    assert.equal(context.status, 0, context.stderr);
    assert.match(context.output.additionalContext ?? "", /orchestrate-work/, `${label}: 起動の時の文脈`);
    const route = invoke(root, provider, "route", shape("route"), env);
    assert.match(route.output.additionalContext ?? "", /実行の許可ではありません/, `${label}: 依頼の時の文脈`);
    assert.ok((await projectFiles(root)).some((file) => file.startsWith(".harness/runtime/conversation/")), `${label}: 依頼の時に場所を書く`);
    await rm(join(root, ".harness/runtime/conversation"), { recursive: true, force: true });
    assertDenied(invoke(root, provider, "policy", shape("policy", commandPayload("claude", "git push --force origin main")), env), `${label}: deny`);
    assert.ok((await projectFiles(root)).some((file) => file.startsWith(".harness/runtime/conversation/")), `${label}: 道具の前に場所を書く`);
    const stop = invoke(root, provider, "stop", shape("stop"), env);
    assert.equal(stop.status, 0, stop.stderr);
    const receipt = JSON.parse(await readFile(usageReceipt(root), "utf8"));
    assert.equal(receipt.sessionId, MIRROR_SESSION, `${label}: 停止で受領を書く`);
  }
});
