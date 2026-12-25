import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { freshTemplateFixture } from "./helpers/initialization.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args, input = "") {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", input, shell: false });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

// route の CLI は tools/harness.mjs の置き場所を根に読む。案件の中（product.config.json のある根）で配る試験を回すと、承認された要件の無い
// 案件では作る系（build・mock-ui）を要件定義へ回す。言い方の振り分けの試験は、開発元と同じ状態の一時の根（freshTemplateFixture は
// 案件の印の product.config.json・.harness/ を写さない）に写した CLI で呼ぶ。案件の状態による振り分けは tests/workloads.test.mjs。
let routeParent = null, routeProject = null;
after(async () => { if (routeParent) await rm(routeParent, { recursive: true, force: true }); });
async function routeInSourceLikeRoot(prompt) {
  if (!routeProject) {
    const base = await realpath(tmpdir());
    routeParent = await mkdtemp(join(base, "harness-route-cli-"));
    assert.ok(routeParent.startsWith(base + sep));
    const project = join(routeParent, "route-project");
    await freshTemplateFixture(root, project);
    routeProject = project;
  }
  const result = spawnSync(process.execPath, ["tools/harness.mjs", "route", "--prompt", prompt], { cwd: routeProject, encoding: "utf8", shell: false });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim());
}

test("routes Japanese UI work to the mock-first workflow", async () => {
  const route = await routeInSourceLikeRoot("売上訂正を登録するダッシュボード画面を作って");
  assert.equal(route.route, "mock-ui");
  assert.equal(route.firstGate, "ui-mock");
});

test("新しい製品を作る依頼は route の CLI で define-work に振り分け、理由は先回り（new-product）", async () => {
  for (const prompt of ["地域別の売り上げ分析アプリを作りたい", "売り上げ分析のアプリを作って"]) {
    const route = await routeInSourceLikeRoot(prompt);
    assert.equal(route.route, "define", prompt);
    assert.equal(route.skill, "define-work", prompt);
    assert.equal(route.firstGate, "product-intent", prompt);
    assert.equal(route.reason, "new-product", prompt);
    assert.ok(!["keyword-hint", "no-keyword-default"].includes(route.reason), prompt);
  }
});

test("Copilot session hook injects durable-context guidance", () => {
  const output = run("node", ["tools/agent-hook.mjs", "context", "--provider", "copilot"], "{}");
  const hook = JSON.parse(output);
  assert.match(hook.additionalContext, /work\/sessions/);
  assert.match(hook.additionalContext, /docs\/product/);
});

test("Copilot policy hook denies production deploy", () => {
  const output = run(
    "node",
    ["tools/agent-hook.mjs", "policy", "--provider", "copilot"],
    JSON.stringify({
      toolName: "powershell",
      toolArgs: { command: "databricks bundle deploy -t prod --profile PROD" },
    }),
  );
  const decision = JSON.parse(output);
  assert.equal(decision.permissionDecision, "deny");
  assert.match(decision.permissionDecisionReason, /本番/);
});

test("Copilot policy hook does not pre-approve a development deploy", () => {
  const output = run(
    "node",
    ["tools/agent-hook.mjs", "policy", "--provider", "copilot"],
    JSON.stringify({
      toolName: "powershell",
      toolArgs: { command: "databricks bundle deploy -t dev --profile DEV" },
    }),
  );
  assert.deepEqual(JSON.parse(output), {});
});

test("Claude and Copilot wire policy, stop, compaction, and failure lifecycle hooks", async () => {
  const claude = JSON.parse(await readFile(resolve(root, ".claude/settings.json"), "utf8"));
  const copilot = JSON.parse(await readFile(resolve(root, ".github/hooks/harness.json"), "utf8"));
  for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop", "PreCompact", "PostToolUseFailure"]) assert.ok(claude.hooks[event]?.length, `Claude ${event}`);
  const claudeMatchers = claude.hooks.PreToolUse.map((group) => group.matcher).join("|");
  for (const tool of ["Bash", "PowerShell", "Write", "Edit", "MultiEdit"]) assert.ok(new RegExp(claudeMatchers).test(tool), `Claude policy hook covers ${tool}`);
  for (const groups of Object.values(claude.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) {
        assert.doesNotMatch(hook.command, /CLAUDE_PROJECT_DIR/);
      }
    }
  }
  assert.equal(copilot.version, 1);
  for (const event of ["sessionStart", "preToolUse", "agentStop", "preCompact", "postToolUseFailure"]) assert.ok(copilot.hooks[event]?.length, `Copilot ${event}`);
  const copilotMatchers = copilot.hooks.preToolUse.map((group) => group.matcher).join("|");
  for (const tool of ["bash", "powershell", "edit", "create", "apply_patch"]) assert.ok(new RegExp(copilotMatchers).test(tool), `Copilot policy hook covers ${tool}`);
});

test("fresh template setup and gated durable session lifecycle work end to end", async () => {
  const temporaryBase = await realpath(tmpdir()), temporaryParent = await mkdtemp(join(temporaryBase, "databricks-harness-"));
  const project = join(temporaryParent, "smoke-project");
  try {
    await freshTemplateFixture(root, project);
    const originalInstructions = await readFile(join(project, "AGENTS.md"));
    const originalHash = createHash("sha256").update(originalInstructions).digest("hex");
    const upstreamManifest = {
      schemaVersion: 1, version: "0.3.0", releasedAt: "2026-09-04T00:00:00Z",
      managedFiles: [{ path: "AGENTS.md", sha256: originalHash, strategy: "replace" }], migrations: [],
    };
    await writeFile(join(project, "harness/base-release.json"), JSON.stringify(upstreamManifest));
    await writeFile(join(project, "AGENTS.md"), originalInstructions + "\n<!-- downstream customization -->\n");
    const setup = spawnSync(
      "node",
      ["tools/harness.mjs", "setup", "--project-name", "smoke-project", "--skip-agent-skills"],
      { cwd: project, encoding: "utf8", shell: false },
    );
    assert.equal(setup.status, 0, setup.stderr || setup.stdout);
    assert.match(setup.stdout, /CLI.*IDE/);
    assert.doesNotMatch(setup.stdout, /Open this folder in VS Code/);
    const product = JSON.parse(await readFile(join(project, "product.config.json"), "utf8"));
    assert.equal(product.name, "smoke-project");
    const baselinePath = join(project, ".harness/installed-release.json");
    const installed = JSON.parse(await readFile(baselinePath, "utf8"));
    assert.equal(installed.manifest.managedFiles[0].sha256, originalHash, "Setup registers original upstream hashes, not edited downstream bytes.");
    const baselineBefore = await readFile(baselinePath, "utf8");
    assert.match(await readFile(join(project, "databricks.yml"), "utf8"), /name: smoke-project/);
    const productBefore = await readFile(join(project, "product.config.json"), "utf8");
    const bundleWithUserChange = (await readFile(join(project, "databricks.yml"), "utf8")) + "\n# user-owned bundle customization\n";
    await writeFile(join(project, "databricks.yml"), bundleWithUserChange);
    const repeatedSetup = spawnSync(process.execPath,
      ["tools/harness.mjs", "setup", "--project-name", "smoke-project", "--skip-agent-skills"],
      { cwd: project, encoding: "utf8", shell: false });
    assert.equal(repeatedSetup.status, 0, repeatedSetup.stderr || repeatedSetup.stdout);
    assert.equal(await readFile(join(project, "product.config.json"), "utf8"), productBefore);
    assert.equal(await readFile(join(project, "databricks.yml"), "utf8"), bundleWithUserChange);
    assert.equal(await readFile(baselinePath, "utf8"), baselineBefore);
    const newerManifest = { ...upstreamManifest, version: "0.4.0" };
    const newerInstalled = JSON.stringify({ manifest: newerManifest, manifestSha256: createHash("sha256").update(JSON.stringify(newerManifest)).digest("hex") });
    await writeFile(baselinePath, newerInstalled);
    const afterUpdateSetup = spawnSync(process.execPath, ["tools/harness.mjs", "setup", "--project-name", "smoke-project", "--skip-agent-skills"], { cwd: project, encoding: "utf8", shell: false });
    assert.equal(afterUpdateSetup.status, 0, afterUpdateSetup.stderr || afterUpdateSetup.stdout);
    assert.equal(await readFile(baselinePath, "utf8"), newerInstalled, "Rerun must not restore the older embedded baseline after a reviewed update.");

    const renameAttempt = spawnSync(process.execPath, ["tools/harness.mjs", "setup", "--project-name", "different-product", "--skip-agent-skills"], { cwd: project, encoding: "utf8", shell: false });
    assert.notEqual(renameAttempt.status, 0);
    assert.match(renameAttempt.stderr + renameAttempt.stdout, /will not rename an existing product/);
    assert.equal(await readFile(join(project, "product.config.json"), "utf8"), productBefore);
    assert.equal(await readFile(join(project, "databricks.yml"), "utf8"), bundleWithUserChange);
    assert.equal(await readFile(baselinePath, "utf8"), newerInstalled);

    const started = spawnSync(
      "node",
      [
        "tools/harness.mjs",
        "session",
        "start",
        "--title",
        "smoke work",
        "--intent",
        "build",
        "--objective",
        "prove durable state",
      ],
      { cwd: project, encoding: "utf8", shell: false },
    );
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const sessionPath = started.stdout.trim();
    const sessionId = sessionPath.split(/[\\/]/).at(-1).replace(/\.md$/, "");
    const premature = spawnSync(
      "node",
      [
        "tools/harness.mjs",
        "session",
        "close",
        "--id",
        sessionId,
        "--outcome",
        "completed",
        "--summary",
        "smoke passed",
      ],
      { cwd: project, encoding: "utf8", shell: false },
    );
    assert.notEqual(premature.status, 0, "A pending intent gate and absent receipt must not count as completed.");
    assert.match(premature.stderr + premature.stdout, /pending|verifier-evidence/i);
    assert.match(await readFile(join(project, sessionPath), "utf8"), /^status: active$/m);
    const checkpoint = spawnSync(process.execPath, [
      "tools/harness.mjs", "session", "checkpoint", "--id", sessionId,
      "--summary", "Local setup verified; intent approval is outstanding",
      "--next", "Wait for the product owner to approve scope", "--phase", "define",
    ], { cwd: project, encoding: "utf8", shell: false });
    assert.equal(checkpoint.status, 0, checkpoint.stderr || checkpoint.stdout);
    const blocked = spawnSync(process.execPath, [
      "tools/harness.mjs", "session", "close", "--id", sessionId,
      "--outcome", "blocked", "--summary", "Waiting for product intent approval",
    ], { cwd: project, encoding: "utf8", shell: false });
    assert.equal(blocked.status, 0, blocked.stderr || blocked.stdout);
    const final = await readFile(join(project, sessionPath), "utf8");
    assert.match(final, /^status: blocked$/m);
    assert.match(final, /Wait for the product owner to approve scope/);
  } finally {
    assert.ok(resolve(temporaryParent).startsWith(`${temporaryBase}${sep}`));
    assert.match(temporaryParent.slice(temporaryBase.length + 1), /^databricks-harness-/);
    await rm(temporaryParent, { recursive: true, force: true });
  }
});

test("setup が生成する databricks.yml の targets は dev が既定の development、test・prod が production で、host を固定しない", async () => {
  const temporaryBase = await realpath(tmpdir()), temporaryParent = await mkdtemp(join(temporaryBase, "databricks-harness-"));
  const project = join(temporaryParent, "targets-project");
  try {
    await freshTemplateFixture(root, project);
    // Databricks には接続しない（--profile・--host を渡さない）。
    const setup = spawnSync(process.execPath, ["tools/harness.mjs", "setup", "--project-name", "targets-project", "--skip-agent-skills"], { cwd: project, encoding: "utf8", shell: false });
    assert.equal(setup.status, 0, setup.stderr || setup.stdout);
    const bundle = (await readFile(join(project, "databricks.yml"), "utf8")).replace(/\r\n/g, "\n");
    const lines = bundle.split("\n");
    const start = lines.indexOf("targets:");
    assert.ok(start >= 0, "targets: の節がある");
    // targets の節（次の最上位の鍵まで）を、配備先（2 字下げの鍵）ごとに切り出す。
    const section = [];
    for (let index = start + 1; index < lines.length && !/^\S/.test(lines[index]); index++) section.push(lines[index]);
    const targets = {};
    let current = null;
    for (const line of section) {
      const key = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
      if (key) { current = key[1]; targets[current] = []; } else if (current) targets[current].push(line);
    }
    assert.deepEqual(Object.keys(targets), ["dev", "test", "prod"]);
    assert.ok(targets.dev.some(line => /^ {4}mode: development$/.test(line)), "dev は mode: development");
    assert.ok(targets.dev.some(line => /^ {4}default: true$/.test(line)), "dev は default: true");
    for (const name of ["test", "prod"]) assert.ok(targets[name].some(line => /^ {4}mode: production$/.test(line)), `${name} は mode: production`);
    assert.equal(section.filter(line => /^\s*default: true\s*$/.test(line)).length, 1, "default: true はちょうど 1 回");
    assert.equal(lines.filter(line => /^\s*host:/.test(line)).length, 0, "host: の行が無い");
  } finally {
    assert.ok(resolve(temporaryParent).startsWith(`${temporaryBase}${sep}`));
    assert.match(temporaryParent.slice(temporaryBase.length + 1), /^databricks-harness-/);
    await rm(temporaryParent, { recursive: true, force: true });
  }
});
