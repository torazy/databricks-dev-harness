// 駆動役（drive）の試験。provider は run の注入で真似し、実 provider・Databricks には接続しない。
// git は実物を一時フォルダーの中だけで起こす（利用者の git 設定・GIT_* の環境変数を持ち込まない）。
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { readJson, sha256 } from "../tools/lib/shared.mjs";
import { runDrive, runDriveCommand, designHeadings, selectTask, costOf, cleanupSteps, DRIVE_USAGE, REASON_CODES, reviewerOutputJson, reviewVerdictProblems, reviewRecord, pathsOutsideWork, changedOutsideWorkStates, longPathProblems } from "../tools/lib/drive.mjs";
import { DEFAULT_COPILOT_AI_CREDITS } from "../tools/lib/loop-budget.mjs";
import { runVerdictCommand } from "../tools/lib/verdict.mjs";
import { approveViaBoard } from "./helpers/approval-route.mjs";
import { createTask, taskRecords, updateTask } from "../tools/lib/tasks.mjs";
import { validateSchema, validateDurableArtifacts } from "../tools/lib/schema.mjs";
import { FLOW_CHECKS } from "../tools/lib/integration-contract.mjs";
import { digest } from "../tools/lib/delivery-assurance.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporaryBase = await realpath(tmpdir());

// drive の git は process.env を使う。このファイルの process の中だけ、利用者の git 設定と GIT_* を外す。
const gitHome = await mkdtemp(join(temporaryBase, "harness-drive-git-"));
await mkdir(join(gitHome, "empty-hooks"), { recursive: true });
await writeFile(join(gitHome, "gitconfig"), "");
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(gitHome, "gitconfig") });
after(async () => { assert.ok(gitHome.startsWith(`${temporaryBase}${sep}`)); await rm(gitHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const node = process.execPath;
const REQUIREMENT = "---\nstatus: accepted\n---\n# 売上\n\n## 受入条件\n\n- AC-01: 商品を保存する\n- AC-02: 日別集計する\n";
const ARCHITECTURE = "# 設計\n\n全体の説明。\n\n## 保存（APP-01）\n\n商品を保存して再取得する。\n\n## 日別の集計\n\nAC-02 の日別集計を SUM で行う。\n\n## 運用\n\nどの task も触れない節。\n";
// 検査: 案件の cwd に実装ファイルがあれば 0。局面 F の不合格の試験用に phase-f.flag があれば 1。argv に `/` を含めない（案件内のファイルと見なされない）。
const checkArgv = (file) => [node, "-e", `process.exit(require("fs").existsSync("${file}")&&!require("fs").existsSync("phase-f.flag")?0:1)`];
const SESSION = `---\nid: S-1\ntitle: demo\nstatus: active\nintent: build\nprovider: claude\nphase: implement\ngate: product-intent\ngate_status: approved\nrequirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\ncheckpoint_format: 2\n---\n\n# 作業セッション: demo\n\n## Objective\n\n- 売上\n\n## Verified current state\n\n- 未確認\n\n## Next actions\n\n- 未定\n\n## Blockers and human gates\n\n- none\n`;

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function git(cwd, args, { allowFail = false } = {}) {
  const result = spawnSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", shell: false, timeout: 60_000, env: process.env });
  if (!allowFail) assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr || result.error?.message}`);
  return result;
}

// 統合契約（integration-contract.test.mjs の contract() と同じ作り方。統合済みで requireIntegrated に合格する）。
const INTEGRATION_PATH = "work/quality/app-01.integration.json";
const INTEGRATION_EVIDENCE = "work/evidence/integration.md";
const INTEGRATION_TEXT = "合成の統合結果。実際の DB では実行していない。\n";
function integratedContract() {
  const evidence = { path: INTEGRATION_EVIDENCE, sha256: digest(INTEGRATION_TEXT) };
  const c = { schemaVersion: 1, session: "S-1", stage: "integration", producer: { actor: "implementer", context: "first" },
    features: [{ id: "FN-01", consumer: "ui", writes: true, backend: "local-persistent",
      checks: [...FLOW_CHECKS, "write", "persisted-readback"].map((id) => ({ id, status: "pass", reason: "合成fixtureによる契約試験", evidence: [evidence] })) }],
    isolation: { testTarget: "test-db:8100", previewTarget: "preview-db:8101", processOwnership: "fixture専用process", dataOwnership: "fixture専用DB", evidence }, reviews: [] };
  const { reviews, ...basis } = c;
  c.reviews = [{ actor: "verifier", context: "second", independent: true, status: "pass", reviewedSha256: digest(JSON.stringify(basis)), features: ["FN-01"], evidence }];
  return c;
}

// integration: APP-01 に統合契約を持たせ、APP-02 は APP-01 に依存させない（局面 F の統合契約だけを落とす試験のため）。
// touches: 各 task の touches を宣言する（明確なタスクの判定に使う）。models: product.config.json の models（implementer の段）。
async function fixture(t, { integration = false, touches = false, models } = {}) {
  const scratch = await mkdtemp(join(temporaryBase, "harness-drive-"));
  t.after(async () => { assert.ok(scratch.startsWith(`${temporaryBase}${sep}`)); assert.match(scratch.slice(temporaryBase.length + 1), /^harness-drive-/); await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const root = join(scratch, "project");
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  for (const path of ["harness/router.json", "harness/workloads.json", "AGENTS.md", "harness.config.json"]) await put(root, path, await readFile(join(repository, path), "utf8"));
  await put(root, ".gitignore", "tmp/\n.harness/runtime/\n");
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT);
  await put(root, "docs/product/architecture/demo.md", ARCHITECTURE);
  for (const name of ["ac-01", "ac-02"]) await put(root, `tests/${name}.test.mjs`, `// 案件のテスト ${name}\n`);
  await put(root, "work/evidence/human.md", "人が決めた記録。\n");
  await put(root, "work/sessions/S-1.md", SESSION);
  await approveViaBoard(root,{ session: "S-1", gate: "product-intent", actor: "owner", evidence: "work/evidence/human.md" });
  if (integration) {
    await put(root, INTEGRATION_EVIDENCE, INTEGRATION_TEXT);
    await put(root, INTEGRATION_PATH, integratedContract());
  }
  if (models !== undefined) await put(root, "product.config.json", { displayName: "試験の案件", models });
  await createTask(root, { id: "APP-01", title: "保存を実装", session: "S-1", done_when: "AC-01 の保存を確かめる", ...(integration ? { integration_contract: INTEGRATION_PATH } : {}), ...(touches ? { touches: "app-01.txt" } : {}) });
  await createTask(root, { id: "APP-02", title: "集計を実装", session: "S-1", done_when: "AC-02 の集計を確かめる", ...(integration ? {} : { depends_on: "APP-01" }), ...(touches ? { touches: "app-02.txt" } : {}) });
  const verdict = (...rest) => runVerdictCommand(root, rest[0], rest.slice(1));
  assert.equal((await verdict("init", "--session", "S-1")).exitCode, 0);
  assert.equal((await verdict("check", "add", "--session", "S-1", "--ac", "AC-01", "--kind", "test", "--file", "tests/ac-01.test.mjs", "--", ...checkArgv("app-01.txt"))).exitCode, 0);
  assert.equal((await verdict("check", "add", "--session", "S-1", "--ac", "AC-02", "--kind", "test", "--file", "tests/ac-02.test.mjs", "--", ...checkArgv("app-02.txt"))).exitCode, 0);
  const baseline = await verdict("run", "--session", "S-1", "--expect-fail");
  assert.equal(baseline.exitCode, 0, baseline.text);
  await approveViaBoard(root,{ session: "S-1", gate: "verdict-contract", actor: "owner", evidence: "work/evidence/human.md" });
  git(root, ["init", "-q", "-b", "main"]);
  for (const [key, value] of [["user.name", "Harness Test"], ["user.email", "harness-test@example.invalid"], ["commit.gpgSign", "false"], ["tag.gpgSign", "false"], ["core.autocrlf", "false"], ["core.hooksPath", join(gitHome, "empty-hooks")]]) git(root, ["config", key, value]);
  await put(root, ".git/info/exclude", "/tools/\n/harness/\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  git(root, ["checkout", "-q", "-b", "feature/x"]);
  return root;
}

const detect = () => ({ provider: "claude", executable: "claude-mock", source: "option" });
const implementerFile = (task) => `${task.toLowerCase()}.txt`;

/** provider の真似。implementer は cwd に実装ファイルを書き（APP-01 は commit・work/ も commit、APP-02 は commit しない）、reviewer は review JSON を pass で埋める。 */
function mockProvider(root, overrides = {}) {
  const calls = [];
  const run = async (command, args, options) => {
    const role = args.includes("--agent") ? "reviewer" : "implementer";
    const task = options.env.HARNESS_DRIVE_TASK;
    const call = { command, args, options, role, task, number: calls.length + 1 };
    calls.push(call);
    const behaviour = overrides[role] ?? (role === "implementer" ? implementDefault : reviewPass);
    const result = await behaviour({ ...call, root, calls });
    return { ok: (result?.status ?? 0) === 0, status: 0, signal: null, stdout: "{}", stderr: "", error: null, ...result };
  };
  return { run, calls };
}

async function implementDefault({ options, task, number }) {
  await put(options.cwd, implementerFile(task), `実装 ${task} ${number}\n`);
  await put(options.cwd, "work/log/2026-11-04.md", `hook の作業ログ ${number}\n`);
  if (task === "APP-01") {
    git(options.cwd, ["add", "-A"]);
    git(options.cwd, ["commit", "-q", "-m", `impl ${task}`]);
  }
}

// reviewer の真似。reviewer はファイルを書かず、雛形（HARNESS_DRIVE_REVIEW の review JSON）を読むだけで、結論を最後の出力に JSON で出す。
async function verdictOf({ options }, status) {
  const review = JSON.parse(await readFile(join(options.cwd, options.env.HARNESS_DRIVE_REVIEW), "utf8"));
  const evidence = Object.keys(review.artifactHashes).find((key) => !key.startsWith("work/")) ?? Object.keys(review.artifactHashes)[0];
  return {
    status, results: review.results.map((result) => ({ id: result.id, status, evidence: [evidence] })),
    ...(status === "pass" ? {} : { findings: ["保存の後の再取得を確かめていない"] }),
  };
}
const fenced = (verdict) => `## 独立レビューの結果\n\n受入条件を確かめました。\n\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\`\n`;
// Claude の `-p --output-format json` の形: stdout は 1 つの JSON で、result が最後の文章（canary の reviewer.stdout.txt）。
const claudeOutput = (text) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0.1, permission_denials: [] });
// Copilot の `--output-format json` の形: jsonl で、最後の assistant.message の data.content が最後の文章。
// 推論の型の行（assistant.reasoning_delta・assistant.reasoning）と、assistant.message の data の推論の鍵（reasoningText など）も入る。
const copilotOutput = (text) => [
  { type: "session.start", data: {} },
  { type: "assistant.reasoning_delta", data: { deltaContent: "内部の推論の断片" } },
  { type: "assistant.reasoning", data: { content: "内部の推論のまとめ" } },
  { type: "assistant.message", data: { content: "review JSON と成果物を読みます。", toolRequests: [{ name: "view" }], reasoningText: "内部の推論の本文", reasoningOpaque: "opaque-推論", encryptedContent: "暗号化された推論" } },
  { type: "assistant.message_delta", data: { deltaContent: "途中" } },
  { type: "assistant.message", data: { content: text, toolRequests: [], reasoningBlocks: [{ text: "内部の推論の塊" }] } },
  { type: "result", exitCode: 0, usage: { premiumRequests: 0.33 } },
].map((line) => JSON.stringify(line)).join("\n");
async function reviewOutput(call, status, { format = claudeOutput, edit = (verdict) => verdict } = {}) {
  return { stdout: format(fenced(edit(await verdictOf(call, status)))) };
}
const reviewPass = (call) => reviewOutput(call, "pass");

async function events(root) {
  return (await readFile(join(root, "work/drive/S-1.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}
const state = (root) => readJson(join(root, "work/drive/S-1.json"));
const taskStatus = async (root, id) => (await taskRecords(root)).find((task) => task.id === id).status;
const drive = (root, mock, options = {}, dependencies = {}) => runDrive(root, { session: "S-1", maxUsd: 1, ...options }, { run: mock.run, detect, ...dependencies });

// ---- 2 task の連鎖と局面 F ---------------------------------------

test("2 task（APP-02 は APP-01 に依存）が worktree→implementer→審判→merge→reviewer→seal→done と進み、局面 F に合格して awaiting-human・終了 0", async (t) => {
  const root = await fixture(t);
  const base = git(root, ["rev-parse", "HEAD"]).stdout.trim();
  // reviewer の起動時（merge と本線での回し直しの後、done の前）の verdict の result を控える。
  const seen = {};
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      seen[call.task] = Object.fromEntries((await readJson(join(root, "work/verdict/S-1.json"))).items.map((item) => [item.ac, item.result]));
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  // 本線での回し直し: worktree の審判・回帰は記録を書かず、done の前の記録の result は本線の result（cwd なし）。
  assert.equal(seen["APP-01"]["AC-01"].status, "pass");
  assert.equal(seen["APP-01"]["AC-01"].cwd, undefined, "APP-01 の AC は本線で回し直された");
  for (const ac of ["AC-01", "AC-02"]) {
    assert.equal(seen["APP-02"][ac].status, "pass", ac);
    assert.equal(seen["APP-02"][ac].cwd, undefined, `${ac}: APP-02 の回帰は cwd 付きの result を残さず、記録は本線の結果`);
  }
  const confirmations = (await events(root)).filter((entry) => entry.event === "post-merge-verdict").map((entry) => `${entry.task}:${entry.target}:${entry.status}`);
  assert.deepEqual(confirmations, ["APP-01:APP-01:pass", "APP-02:APP-02:pass", "APP-02:APP-01:pass"]);
  const worktreeRuns = (await events(root)).filter((entry) => ["verdict", "regression"].includes(entry.event) && entry.task).map((entry) => `${entry.event}:${entry.task}:${entry.target}`);
  assert.deepEqual(worktreeRuns, ["verdict:APP-01:APP-01", "verdict:APP-02:APP-02", "regression:APP-02:APP-01"]);
  const final = await readJson(join(root, "work/verdict/S-1.json"));
  assert.ok(final.items.every((item) => item.result?.status === "pass" && item.result.cwd === undefined), "done になった task の verdict の result に cwd が無い");
  const saved = await state(root);
  assert.equal(saved.status, "awaiting-human");
  assert.equal(saved.reason, null);
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.equal(await taskStatus(root, "APP-02"), "done");
  // 起動: implementer は worktree、reviewer は review worktree（tmp/worktrees/<T>.review）で --agent independent-verifier
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-01/implementer", "APP-01/reviewer", "APP-02/implementer", "APP-02/reviewer"]);
  for (const call of mock.calls) {
    assert.equal(call.options.env.HARNESS_LOOP_ID, saved.id);
    assert.equal(call.options.env.HARNESS_DRIVE_ID, saved.id);
    assert.equal(call.options.env.HARNESS_SESSION_ID, "S-1");
    // claude の無人起動は両役割とも、正本 harness/agents の unattended-deny を --disallowedTools で止める
    const denied = call.args.indexOf("--disallowedTools");
    assert.ok(denied > 0, `${call.task}/${call.role}: --disallowedTools がある`);
    assert.deepEqual(call.args.slice(denied + 1, denied + 4), ["Bash(git push:*)", "Bash(databricks:*)", "Bash(gh:*)"], `${call.task}/${call.role}`);
    if (call.role === "implementer") {
      assert.equal(call.options.cwd, join(root, "tmp", "worktrees", call.task));
      assert.ok(!call.args.includes("--agent"));
      const promptPath = call.args[call.args.indexOf("-p") + 1].split(" の指示を")[0];
      assert.ok(promptPath.startsWith(join(root, "tmp", "worktrees", call.task, ".harness", "runtime", "drive")), promptPath);
    } else {
      assert.equal(call.options.cwd, join(root, "tmp", "worktrees", `${call.task}.review`));
      assert.equal(call.args[call.args.indexOf("--agent") + 1], "independent-verifier");
      const promptPath = call.args[call.args.indexOf("-p") + 1].split(" の指示を")[0];
      assert.equal(promptPath, join(root, "tmp", "worktrees", `${call.task}.review`, ".harness", "runtime", "drive", `${call.task}-1-r1.reviewer.prompt.md`));
    }
  }
  // review worktree は reviewer の後に消える
  for (const id of ["APP-01", "APP-02"]) assert.equal(existsSync(join(root, "tmp", "worktrees", `${id}.review`)), false, `${id} の review worktree`);
  assert.deepEqual((await events(root)).filter((entry) => entry.event === "review-worktree").map((entry) => `${entry.task}:${entry.step}:${entry.removed ?? ""}`), ["APP-01:add:", "APP-01:remove:true", "APP-02:add:", "APP-02:remove:true"]);
  // prompt: 審判の検査・verdict run・work/ を触らない・commit
  const prompt = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1/implementer.prompt.md"), "utf8");
  for (const text of ["verdict run --session S-1 --task APP-01", "`work/` は触らない", "commit", "AC-01（test）", "1 回の呼び出しに打つコマンドは 1 本だけ"]) assert.ok(prompt.includes(text), text);
  assert.ok(existsSync(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.prompt.md")), "reviewer の証拠は試行ごと・レビューごと（-r1）のフォルダー");
  const records = await readJson(join(root, "work/evidence/drive/s-1/APP-01-1/worktree-records.json"));
  assert.ok(records.files.some((file) => file.path === "work/log/2026-11-04.md" && file.content === "hook の作業ログ 1\n"), "worktree の work/log の差分を証拠の worktree-records.json にまとめる");
  assert.equal(existsSync(join(root, "work/evidence/drive/s-1/APP-01-1/worktree")), false, "元の path のままの写しは作らない");
  // jsonl の出来事
  const names = (await events(root)).map((entry) => entry.event);
  for (const name of ["start", "select", "worktree", "launch", "exit", "verdict", "regression", "merge", "review", "seal", "done", "cleanup", "phase-f", "awaiting-human"]) assert.ok(names.includes(name), name);
  // APP-01 は provider がコードと work/ を commit した枝でも、drive が基点＋ work/ を含まない 1 つの commit に整えるので ff。
  // APP-02 は drive が work/ を除いて commit したので ff。逐次では片付けで強制削除（-D）を使わない。
  assert.deepEqual((await events(root)).filter((entry) => entry.event === "merge").map((entry) => `${entry.task}:${entry.mode}`), ["APP-01:ff", "APP-02:ff"]);
  const cleanups = (await events(root)).filter((entry) => entry.event === "cleanup");
  assert.equal(cleanups.length, 2);
  assert.ok(cleanups.every((entry) => entry.forced === false && entry.branchDeleted === true && entry.worktreeRemoved === true), JSON.stringify(cleanups));
  const launch = (await events(root)).find((entry) => entry.event === "launch");
  assert.equal(launch.cwd, "tmp/worktrees/APP-01");
  assert.ok(Array.isArray(launch.argv) && launch.argv.includes("--max-budget-usd"));
  // 依頼の枝: 実装ファイルが入り、work/ は記録の commit にだけ入る
  assert.match(git(root, ["show", "feature/x:app-01.txt"]).stdout, /実装 APP-01/);
  assert.match(git(root, ["show", "feature/x:app-02.txt"]).stdout, /実装 APP-02/);
  const log = git(root, ["log", "--format=%x01%s", "--name-only", `${base}..feature/x`]).stdout.split("\x01").filter(Boolean);
  assert.ok(log.length >= 4, log.join("|"));
  for (const entry of log) {
    const [subject, ...files] = entry.trim().split("\n").map((line) => line.trim()).filter(Boolean);
    const work = files.filter((file) => file.startsWith("work/"));
    if (work.length) {
      assert.equal(work.length, files.length, `記録の commit に work/ の外: ${subject}`);
      assert.match(subject, /^drive(?:\(APP-0\d\))?: /, subject);
    }
  }
  assert.equal(git(root, ["show", "feature/x:work/log/2026-11-04.md"], { allowFail: true }).status === 0, false, "worktree の work/log は依頼の枝に入らない");
  // 片付け: worktree と drive/ の枝が消えている
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), false);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-02")), false);
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "");
  assert.equal(git(root, ["status", "--porcelain"]).stdout.trim(), "", "記録も commit 済み");
  // 受領証
  assert.ok(existsSync(join(root, "work/reviews/APP-01.drive-1-r1.task-receipt.json")));
  // checkpoint
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("あなたの番: 統合を確認し、release-work へ進む"));
  // 状態は schema を通り、harness check の durable 検査に合格する（.jsonl は対象外）
  const schema = await readJson(join(repository, "harness/schemas/drive.schema.json"));
  assert.deepEqual(validateSchema(schema, saved), []);
  assert.deepEqual(await validateDurableArtifacts(root), []);
});

test("drive の状態の schema は不正な状態を拒否し、harness check の durable 検査が work/drive/*.json を検査する", async (t) => {
  const root = await fixture(t);
  const schema = await readJson(join(repository, "harness/schemas/drive.schema.json"));
  const valid = { schemaVersion: 1, session: "S-1", id: "drive-20261104-000000-000", provider: "claude", status: "stopped", reason: { code: "once", text: "x" }, branch: "feature/x", budgets: { maxIterations: 8, maxWallMinutes: 120, maxProcessMinutes: 30, maxUsd: 1 }, budgetBinding: null, startedAt: "2026-11-04T00:00:00Z", updatedAt: "2026-11-04T00:00:00Z", iterations: [{ number: 1, role: "implementer", task: "APP-01", attempt: 1, budgetReservation: null }], tasks: { "APP-01": { attempts: 1, totalAttempts: 1, branch: "drive/APP-01", worktree: "tmp/worktrees/APP-01", lastResult: null } } };
  assert.deepEqual(validateSchema(schema, valid), []);
  for (const broken of [{ ...valid, status: "bogus" }, { ...valid, reason: { code: "made-up", text: "x" } }, { ...valid, budgets: { ...valid.budgets, maxIterations: 33 } }, { ...valid, extra: true }]) {
    assert.notDeepEqual(validateSchema(schema, broken), []);
  }
  await put(root, "work/drive/S-1.json", { ...valid, status: "bogus" });
  await put(root, "work/drive/S-1.jsonl", "これは JSON ではない行\n");
  const errors = await validateDurableArtifacts(root);
  assert.equal(errors.length, 1, errors.join("\n"));
  assert.match(errors[0], /^work\/drive\/S-1\.json/);
});

// ---- 再試行 ------------------------------------------------------------------

test("審判 fail は同じ worktree で起こし直し（prompt に fail の AC）、3 回目の fail で task を blocked・終了 1・retry-limit", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, { implementer: async () => {} });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "retry-limit");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal(mock.calls.length, 3);
  assert.ok(mock.calls.every((call) => call.role === "implementer" && call.options.cwd === join(root, "tmp", "worktrees", "APP-01")));
  const first = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1/implementer.prompt.md"), "utf8");
  assert.ok(!first.includes("前回の失敗"));
  for (const attempt of [2, 3]) {
    const prompt = await readFile(join(root, `work/evidence/drive/s-1/APP-01-${attempt}/implementer.prompt.md`), "utf8");
    assert.ok(prompt.includes("fail の受入条件: AC-01"), prompt);
    assert.ok(prompt.includes("終了コード 1"), prompt);
  }
  const retries = (await events(root)).filter((entry) => entry.event === "retry");
  assert.equal(retries.length, 3);
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("あなたの番"), "checkpoint の next に「あなたの番」");
  assert.ok(session.includes("retry-limit"));
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), true, "止まった時の worktree は人が確かめるため残す");
});

test("reviewer が pass でない時は worktree と枝を消し、新しい worktree で所見を prompt に入れてやり直す", async (t) => {
  const root = await fixture(t);
  let reviews = 0;
  const mock = mockProvider(root, { reviewer: async (call) => reviewOutput(call, ++reviews === 1 ? "fail" : "pass") });
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "once");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer", "implementer", "reviewer"]);
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const prompt = await readFile(join(root, "work/evidence/drive/s-1/APP-01-2/implementer.prompt.md"), "utf8");
  assert.ok(prompt.includes("独立レビューの所見: 保存の後の再取得を確かめていない"), prompt);
  const names = (await events(root)).map((entry) => entry.event);
  assert.equal(names.filter((name) => name === "worktree").length, 2, "reviewer の fail の後は worktree を作り直す");
  assert.equal(names.filter((name) => name === "cleanup").length, 2);
  assert.ok(existsSync(join(root, "work/reviews/APP-01.drive-2-r1.task-receipt.json")));
  assert.equal(await taskStatus(root, "APP-02"), "planned", "--once は 1 task で止まる");
});

// ---- reviewer は書かず、結論を出力し、drive が検査して写す -------------------------

const copilotDetect = () => ({ provider: "copilot", executable: "copilot-mock", source: "option" });
const driveSchema = () => readJson(join(repository, "harness/schemas/drive.schema.json"));
const LOG_PATH = "work/evidence/verdict/S-1/AC-01-test-1.log";

for (const [label, format, detectProvider] of [["Claude", claudeOutput, detect], ["Copilot", copilotOutput, copilotDetect]]) {
  test(`reviewer が何も書かず最後の出力（${label} の形）に JSON を出すと、drive が review JSON を書き、seal が通って done（implementer 1・reviewer 1）`, async (t) => {
    const root = await fixture(t);
    let template = null;
    let raw = null;
    const mock = mockProvider(root, {
      reviewer: async (call) => {
        template = await readFile(join(root, call.options.env.HARNESS_DRIVE_REVIEW), "utf8");
        const output = await reviewOutput(call, "pass", { format, edit: (verdict) => ({ ...verdict, results: verdict.results.map((result) => ({ ...result, note: "保存して読み戻せる" })) }) });
        raw = output.stdout;
        return output;
      },
    });
    const result = await drive(root, mock, { once: true }, { detect: detectProvider });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(result.report.reason.code, "once");
    assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"]);
    assert.equal(await taskStatus(root, "APP-01"), "done");
    const saved = await state(root);
    const path = "work/reviews/APP-01.drive-1-r1.review.json";
    assert.equal(mock.calls[1].options.env.HARNESS_DRIVE_REVIEW, path);
    assert.equal(JSON.parse(template).status, "not-run", "reviewer が読んだ時は雛形のまま");
    const review = await readJson(join(root, path));
    assert.equal(review.status, "pass");
    assert.equal(review.independent, true);
    assert.equal(review.reviewer, "independent-verifier");
    assert.equal(review.provider, label.toLowerCase());
    assert.equal(review.reviewerContext, `${saved.id}-1-r1`);
    assert.deepEqual(review.results, [{ id: "AC-01", status: "pass", evidence: ["app-01.txt"], note: "保存して読み戻せる" }]);
    const receipt = await readJson(join(root, "work/reviews/APP-01.drive-1-r1.task-receipt.json"));
    assert.equal(receipt.reviewPath, path);
    const verdict = await readJson(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.verdict.json"));
    assert.equal(verdict.status, "pass", "取り出した JSON を証拠に残す");
    assert.ok(existsSync(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.stdout.txt")), "stdout の原文も残す");
    if (label === "Copilot") {
      // 保存した stdout に推論の型の行と推論の鍵が無く、結論と premiumRequests は今までどおり取れる。
      const stdoutPath = join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.stdout.txt");
      const saved = await readFile(stdoutPath, "utf8");
      assert.match(raw, /"assistant\.reasoning_delta"/);
      assert.match(raw, /"reasoningText"/);
      assert.doesNotMatch(saved, /reasoning|encrypted|内部の推論|暗号化された推論|_delta/, saved);
      const lines = saved.trim().split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(lines.map((line) => line.type), ["session.start", "assistant.message", "assistant.message", "result"]);
      assert.equal(reviewerOutputJson(saved).json.status, "pass", "保存した stdout から結論が取れる");
      assert.deepEqual(costOf(saved), { premiumRequests: 0.33 });
      const exit = (await events(root)).find((entry) => entry.event === "exit" && entry.role === "reviewer");
      assert.equal(exit.premiumRequests, 0.33, "出来事の費用は除いた後の stdout から");
      const stderr = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.stderr.txt"), "utf8");
      assert.equal(exit.outputSha256, sha256(`${saved}\n${stderr}`), "outputSha256 は保存した内容から");
    } else {
      // Claude の出力（1 つの JSON）は今までどおりそのまま残す。
      const saved = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.stdout.txt"), "utf8");
      assert.equal(saved, raw);
    }
    assert.equal(saved.tasks["APP-01"].reviewAttempts, 1);
    assert.equal(saved.tasks["APP-01"].lastResult, "done");
    assert.deepEqual(validateSchema(await driveSchema(), saved), []);
    assert.equal((await events(root)).filter((entry) => entry.event === "review-output-invalid").length, 0);
  });
}

test("reviewer の prompt に、ファイルを書かないこと・出力の JSON の形・evidence に使える path の一覧・cd を付けないことが入る", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root);
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  const prompt = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.prompt.md"), "utf8");
  for (const text of [
    "ファイルを書かない・コードを変えない",
    "review JSON へ写すのは駆動役です",
    "review JSON（読むだけ）: work/reviews/APP-01.drive-1-r1.review.json",
    "最後のメッセージの末尾に、次の形の JSON を ```json の囲みで 1 つだけ置く",
    "```json\n{\n  \"status\": \"pass\",\n  \"results\": [\n    {\n      \"id\": \"AC-01\"",
    "受入条件（AC-01）ごとにちょうど 1 件",
    "使ってよいのは次の一覧（review JSON の `artifactHashes` のキー）だけ:\n  - app-01.txt\n  - work/verdict/S-1.json\n",
    "ログの path ではなく審判の記録（work/verdict/S-1.json）を挙げる",
    "ログは読んでよいが evidence には書かない",
    "`cd` を付けずに",
    "`reviewer`・`provider`・`reviewerContext` などの欄は出さない",
    "1 回の呼び出しに打つコマンドは 1 本だけ",
    "evidence hashes",
    // 作業フォルダーは review worktree。審判のキーの値は task-verdict: の digest で sha256 と一致しない
    "作業フォルダー: review worktree（今の cwd。tmp/worktrees/APP-01.review）",
    "ここに書いても本線には入らないが、書かない約束は同じ",
    "`task-verdict:` で始まる",
    "`evidence hashes` の sha256 とは一致しない",
    // git の枝・タグを作る・動かす・消す・切り替える操作と commit・checkout をしない（すると駆動役が止める）
    "git の枝・タグを作る・動かす・消す・切り替える操作と、commit・checkout をしない（すると駆動役が止める）",
  ]) assert.ok(prompt.includes(text), `${text}\n---\n${prompt}`);
  assert.ok(!prompt.includes("作業フォルダー: 本線"), "作業フォルダーを本線と書かない");
  // review worktree に置いた prompt と証拠の写しは同じ
  const call = mock.calls.find((entry) => entry.role === "reviewer");
  assert.equal(call.args[call.args.indexOf("-p") + 1].split(" の指示を")[0], join(root, "tmp", "worktrees", "APP-01.review", ".harness", "runtime", "drive", "APP-01-1-r1.reviewer.prompt.md"));
  assert.ok(!prompt.includes("書き戻す"), "書き戻しの指示は無い");
  assert.ok(!prompt.includes("前回"), "1 回目に再試行の節は無い");
});

test("implementer と reviewer の prompt に、シェルは 1 回の呼び出しに 1 本だけ打ち、つながず echo $? を足さない約束が入る（reviewer には evidence hashes と node -e の打ち方も）", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root);
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  const common = [
    "1 回の呼び出しに打つコマンドは 1 本だけ",
    "`;`・`&&`・`||`・`|` でつながず",
    "一覧に無い部分（`echo` など）が 1 つでも入ると全体が断られる",
    "`echo $?` や `2>&1 | tail` を足さない",
  ];
  const implementer = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1/implementer.prompt.md"), "utf8");
  for (const text of [
    ...common,
    "`cd` もしない（作業フォルダーは既に worktree）",
    "書くのは Edit / Write（フォルダーは Write が作るので `mkdir`・`cat >` は使わない）",
    "`git add -A` と `git commit -m \"…\"` は別々の呼び出しで打つ",
  ]) assert.ok(implementer.includes(text), `${text}\n---\n${implementer}`);
  assert.ok(!implementer.includes("`git add -A` と `git commit`）"), "commit を 1 本につなげて読める古い文面は無い");
  const reviewer = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.prompt.md"), "utf8");
  for (const text of [
    ...common,
    "`cd` を付けずに",
    "`cd` もしない（作業フォルダーは既に review worktree）", // reviewer の作業フォルダーは review worktree
    "ファイルを見る・探すのは Read / Grep / Glob（`cat`・`head`・`grep` は使わない）",
    "`node tools/harness.mjs evidence hashes --path <相対 path>` を単独で打つ",
    "`sha256sum` は使わない",
    "`node -e \"…\"` を単独で打つ",
  ]) assert.ok(reviewer.includes(text), `${text}\n---\n${reviewer}`);
});

test("1 回目の evidence に許されない path があると、seal も implementer も起こさず（worktree も作り直さず）、reviewer だけを起こし直し、2 回目が正しければ done", async (t) => {
  const root = await fixture(t);
  let reviews = 0;
  const mock = mockProvider(root, {
    reviewer: async (call) => reviewOutput(call, "pass", {
      edit: (verdict) => (++reviews === 1 ? { ...verdict, results: verdict.results.map((result) => ({ ...result, evidence: [LOG_PATH] })) } : verdict),
    }),
  });
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer", "reviewer"]);
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const all = await events(root);
  const names = all.map((entry) => entry.event);
  assert.equal(names.filter((name) => name === "worktree").length, 1, "worktree を作り直さない");
  assert.equal(names.filter((name) => name === "retry").length, 0, "implementer の再試行にしない");
  const invalid = all.filter((entry) => entry.event === "review-output-invalid");
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].reviewAttempt, 1);
  assert.ok(invalid[0].reasons.some((reason) => reason.includes(LOG_PATH) && reason.includes("artifactHashes のキーではない")), JSON.stringify(invalid[0]));
  const seals = all.filter((entry) => entry.event === "seal");
  assert.equal(seals.length, 1, "1 回目の後に seal を呼ばない");
  assert.ok(names.indexOf("seal") > names.indexOf("review-output-invalid"));
  assert.equal(seals[0].receipt, "work/reviews/APP-01.drive-1-r2.task-receipt.json");
  assert.equal(existsSync(join(root, "work/reviews/APP-01.drive-1-r1.task-receipt.json")), false);
  assert.equal((await readJson(join(root, "work/reviews/APP-01.drive-1-r1.review.json"))).status, "not-run", "不正な出力は review JSON に写さない");
  assert.equal(mock.calls[2].options.env.HARNESS_DRIVE_REVIEWER_CONTEXT, `${(await state(root)).id}-1-r2`);
  const second = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1-r2/reviewer.prompt.md"), "utf8");
  assert.ok(second.includes("## 前回（1 回目）の出力の不正"), second);
  assert.ok(second.includes(LOG_PATH), "前回の不正の中身（使えない path）が入る");
  assert.ok(second.includes("  - app-01.txt\n  - work/verdict/S-1.json\n"), "許される path の一覧が入る");
  const saved = await state(root);
  assert.equal(saved.tasks["APP-01"].reviewAttempts, 2);
  assert.equal(saved.tasks["APP-01"].attempts, 1);
  assert.equal(saved.iterations.length, 3, "reviewer の起こし直しも 1 反復");
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

test("reviewer の出力が 3 回とも無い・読めないと review-unusable で止まり、task は blocked、implementer は 1 回だけ", async (t) => {
  const root = await fixture(t);
  const outputs = ["", "これは JSON ではない", claudeOutput("所見だけを書き、JSON を出していない。")];
  let reviews = 0;
  const mock = mockProvider(root, { reviewer: async () => ({ stdout: outputs[reviews++] }) });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "review-unusable");
  assert.match(result.report.reason.text, /3 回とも使えませんでした/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer", "reviewer", "reviewer"]);
  const all = await events(root);
  assert.deepEqual(all.filter((entry) => entry.event === "review-output-invalid").map((entry) => entry.reviewAttempt), [1, 2, 3]);
  assert.equal(all.filter((entry) => entry.event === "seal").length, 0);
  assert.equal(existsSync(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.verdict.json")), false, "取り出せなければ verdict を残さない");
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("駆動役の停止（review-unusable）"), "作業記録の停止理由");
  assert.ok(session.includes("あなたの番"), "next");
  const saved = await state(root);
  assert.equal(saved.reason.code, "review-unusable");
  assert.equal(saved.tasks["APP-01"].reviewAttempts, 3);
  assert.equal(saved.tasks["APP-01"].lastResult, "review-retry");
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
  // merge 済みで止まる時は drive が worktree と枝を片付ける（打ち直しは本線の審判と独立レビューから再開する）。
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), false, "merge 済みで止まった時は drive が worktree を片付ける");
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "", "drive/ の枝も片付ける");
  assert.ok(session.includes("本線の審判と独立レビューから再開する"), "次にやることに再開の形");
  // 止まる道でも review worktree は残らない
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "review-unusable でも review worktree を片付ける");
  assert.equal(worktreeCount(root), 1, "本線の worktree だけ");
});

const worktreeCount = (root) => git(root, ["worktree", "list", "--porcelain"]).stdout.split("\n").filter((line) => line.startsWith("worktree ")).length;

test("reviewer の出力の scope・artifactHashes・reviewer・provider などの欄は review JSON に写らず、drive の値になる", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => reviewOutput(call, "pass", {
      edit: (verdict) => ({
        ...verdict, kind: "task-receipt", scope: { taskId: "APP-99" }, scopeHash: "0", policyHash: "0", artifactHashes: { "evil.txt": "0" },
        independent: false, reviewer: "self", provider: "codex", reviewerContext: "S-1", implementationContext: "other",
        results: verdict.results.map((result) => ({ ...result, extra: "捨てる" })),
      }),
    }),
  });
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const review = await readJson(join(root, "work/reviews/APP-01.drive-1-r1.review.json"));
  assert.equal(review.kind, "task-review");
  assert.equal(review.scope.taskId, "APP-01");
  assert.notEqual(review.scopeHash, "0");
  assert.notEqual(review.policyHash, "0");
  assert.deepEqual(Object.keys(review.artifactHashes).sort(), ["app-01.txt", "work/verdict/S-1.json"]);
  assert.equal(review.independent, true);
  assert.equal(review.reviewer, "independent-verifier");
  assert.equal(review.provider, "claude");
  assert.equal(review.reviewerContext, `${(await state(root)).id}-1-r1`);
  assert.equal(review.implementationContext, "S-1");
  assert.deepEqual(review.results, [{ id: "AC-01", status: "pass", evidence: ["app-01.txt"] }]);
});

// reviewer の作業場所は review worktree（options.cwd）。reviewer-modified はその worktree の git status で見る（本線は見ない）。
test("reviewer が review worktree の work/ の外のファイルを書くと reviewer-modified で止まり、task は blocked、seal しない。変更は証拠に残り、本線に入らず、review worktree は残らない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      await put(call.options.cwd, "src/hack.js", "// reviewer が書いた\n");
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /review worktree（tmp\/worktrees\/APP-01\.review）の work\/ の外が 1 件変わっています: src\/hack\.js/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"]);
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.equal(existsSync(join(root, "work/reviews/APP-01.drive-1-r1.task-receipt.json")), false);
  assert.ok((await readFile(join(root, "work/sessions/S-1.md"), "utf8")).includes("駆動役の停止（reviewer-modified）"));
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
  assert.equal(existsSync(join(root, "src/hack.js")), false, "本線には入らない");
  // 止まる道でも review worktree は残らず、reviewer が書いたものは証拠に残る
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "reviewer-modified でも review worktree を片付ける");
  assert.equal(worktreeCount(root), 1, "本線の worktree だけ");
  const removed = (await events(root)).find((entry) => entry.event === "review-worktree" && entry.step === "remove");
  assert.equal(removed.removed, true);
  assert.equal(removed.changes, "work/evidence/drive/s-1/APP-01-1-r1/review-worktree-changes.json");
  const changes = await readJson(join(root, removed.changes));
  assert.deepEqual(changes.paths, ["src/hack.js"]);
  assert.match(await readFile(join(root, "work/sessions/S-1.md"), "utf8"), /review-worktree-changes\.json/, "次にやることに証拠の場所");
});

// 本線の work/ の外の変化も、reviewer の間に起きたものは止める。ただし、reviewer の起動の前から本線にあって中身が変わらないもの・
// commit 済みの変化（他の task の merge）は reviewer のせいにしない。
// commit 済みの変化は「reviewer の間に本線の HEAD が進むと…合格なら done」のケースが見る。
test("reviewer の起動の前から本線の work/ の外にあって中身が変わらないファイルは reviewer-modified にせず done になる", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    // implementer の間（1 回目の順番待ちより前）に本線に置いておく。他の lane の前からの副産物の代わり。
    implementer: async (call) => { await put(root, "src/other-lane.js", "// 本線で他の lane が残した\n"); return implementDefault(call); },
    reviewer: async (call) => reviewPass(call),
  });
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "once");
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"]);
  assert.equal((await events(root)).filter((entry) => entry.event === "stop" && entry.reason.code === "reviewer-modified").length, 0);
  assert.equal((await events(root)).filter((entry) => entry.event === "mainline-modified").length, 0);
  assert.equal(await readFile(join(root, "src/other-lane.js"), "utf8"), "// 本線で他の lane が残した\n", "本線のファイルに触れない");
});

test("reviewer が本線（review worktree の外）の work/ の外に直接ファイルを書くと、本線の検査で reviewer-modified で止まり、task は blocked、seal しない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      // review worktree から ../../../ で本線へ書いた状況（本線の絶対 path に書く）
      await put(join(call.options.cwd, "..", "..", ".."), "src/escape.js", "// reviewer が本線に書いた\n");
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /独立レビューの間に本線（feature\/x）の work\/ の外が 1 件変わりました: src\/escape\.js/);
  assert.match(result.report.reason.text, /迷ったら止まります/);
  assert.doesNotMatch(result.report.reason.text, /review worktree（/, "review worktree の検査とは別の文言");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.deepEqual((await events(root)).filter((entry) => entry.event === "mainline-modified").map((entry) => entry.paths), [["src/escape.js"]]);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "review worktree は片付ける");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("reviewer が review worktree で commit すると（git status はきれいでも）HEAD の検査で reviewer-modified で止まり、commit の差分を証拠に残し、review worktree は残らない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      await put(call.options.cwd, "src/committed.js", "// reviewer が commit した\n");
      git(call.options.cwd, ["add", "src/committed.js"]);
      git(call.options.cwd, ["commit", "-q", "-m", "reviewer の commit"]);
      assert.equal(git(call.options.cwd, ["status", "--porcelain", "--", "src"]).stdout.trim(), "", "status はきれい");
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /review worktree（tmp\/worktrees\/APP-01\.review）の HEAD が [a-f0-9]{12} から [a-f0-9]{12} に変わっています/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.equal(existsSync(join(root, "src/committed.js")), false, "本線には入らない");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "review worktree は残らない（--force を使わずに）");
  assert.equal(worktreeCount(root), 1);
  const removed = (await events(root)).find((entry) => entry.event === "review-worktree" && entry.step === "remove");
  const changes = await readJson(join(root, removed.changes));
  assert.deepEqual(changes.paths, ["src/committed.js"]);
  assert.notEqual(changes.head, changes.reviewHead);
  assert.match(changes.diff, /reviewer が commit した/);
  assert.equal(changes.branch, null, "detached のまま commit した時は枝が無い");
});

// ---- 本線の変化が他の停止・fail と重なった時の元の結果、review worktree で作られた枝 ------------------------------

test("reviewer の provider-exit と本線の work/ の外の変化が重なると reviewer-modified（block）で止まり、停止の文言と出来事 mainline-modified に元の停止（provider-exit）が残る", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      await put(join(call.options.cwd, "..", "..", ".."), "src/escape.js", "// reviewer が本線に書いた\n");
      return { status: 3, stderr: "reviewer が落ちた" };
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /独立レビューの間に本線（feature\/x）の work\/ の外が 1 件変わりました: src\/escape\.js/);
  assert.match(result.report.reason.text, /元の停止（provider-exit）: reviewer が終了コード 3 で終わりました/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked", "provider-exit だけなら blocked にしないが、本線の変化が重なれば blocked");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"]);
  const all = await events(root);
  assert.equal(all.filter((entry) => entry.event === "seal").length, 0);
  const mainline = all.filter((entry) => entry.event === "mainline-modified");
  assert.equal(mainline.length, 1);
  assert.deepEqual(mainline[0].paths, ["src/escape.js"]);
  assert.equal(mainline[0].replaced.code, "provider-exit");
  assert.match(mainline[0].replaced.text, /reviewer が終了コード 3 で終わりました/);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "review worktree は片付ける");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("reviewer の fail と本線の work/ の外の変化が重なると、やり直さずに reviewer-modified（block）で止まり、停止の文言と出来事 mainline-modified に fail の要約が残る", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      await put(join(call.options.cwd, "..", "..", ".."), "src/escape.js", "// reviewer が本線に書いた\n");
      return reviewOutput(call, "fail");
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /独立レビューの間に本線（feature\/x）の work\/ の外が 1 件変わりました: src\/escape\.js/);
  assert.match(result.report.reason.text, /元の結果（reviewer の fail）: 独立レビューが fail/);
  assert.match(result.report.reason.text, /保存の後の再取得を確かめていない/, "所見も残る");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"], "fail でもやり直さない");
  const all = await events(root);
  assert.equal(all.filter((entry) => entry.event === "seal").length, 0);
  assert.equal(all.filter((entry) => entry.event === "retry").length, 0);
  const mainline = all.filter((entry) => entry.event === "mainline-modified");
  assert.equal(mainline.length, 1);
  assert.equal(mainline[0].replaced.fail, "独立レビューが fail");
  assert.ok(mainline[0].replaced.findings.includes("保存の後の再取得を確かめていない"));
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("reviewer の pass と本線の変化が重なった時は、元の結果を出来事に足さない（F2 の今の動き）", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      await put(join(call.options.cwd, "..", "..", ".."), "src/escape.js", "// reviewer が本線に書いた\n");
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.doesNotMatch(result.report.reason.text, /元の(停止|結果)/);
  const mainline = (await events(root)).filter((entry) => entry.event === "mainline-modified");
  assert.equal(mainline.length, 1);
  assert.equal(Object.hasOwn(mainline[0], "replaced"), false);
});

test("reviewer が review worktree で git switch -c だけをすると（HEAD の commit も status も同じでも）reviewer-modified で止まり、文言に枝の名前と消し方、changes.json に branch が残る。枝は repo に残り、review worktree は残らない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      const head = git(call.options.cwd, ["rev-parse", "HEAD"]).stdout.trim();
      git(call.options.cwd, ["switch", "-q", "-c", "reviewer/topic"]);
      assert.equal(git(call.options.cwd, ["rev-parse", "HEAD"]).stdout.trim(), head, "HEAD の commit は同じ");
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /review worktree（tmp\/worktrees\/APP-01\.review）で新しい枝 reviewer\/topic を作りました（review worktree の今の枝は reviewer\/topic）/);
  assert.match(result.report.reason.text, /review worktree を消しても repo に残ります（本線には入りません）/);
  assert.match(result.report.reason.text, /git branch -d reviewer\/topic/);
  // 強制削除（-D）は案内しない（cleanupSteps と揃える）。-d が拒めば残して人が決める。
  assert.doesNotMatch(result.report.reason.text, /branch -D/);
  assert.match(result.report.reason.text, /-d が拒む（本線に無い commit がある）時は消さずに残し、捨てるかは人が決めてください/);
  assert.doesNotMatch(result.report.reason.text, /HEAD が [a-f0-9]{12} から/, "HEAD の commit は変わっていない");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.equal(existsSync(join(root, "work/reviews/APP-01.drive-1-r1.task-receipt.json")), false);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "review worktree は残らない");
  assert.equal(worktreeCount(root), 1);
  assert.equal(git(root, ["branch", "--list", "reviewer/topic"]).stdout.trim(), "reviewer/topic", "drive は枝を消さない（人が確かめてから消す）");
  const removed = (await events(root)).find((entry) => entry.event === "review-worktree" && entry.step === "remove");
  assert.equal(removed.removed, true);
  const changes = await readJson(join(root, removed.changes));
  assert.equal(changes.branch, "reviewer/topic");
  assert.equal(changes.head, changes.reviewHead);
  assert.deepEqual(changes.paths, []);
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("駆動役の停止（reviewer-modified）"));
  assert.match(session, /review worktree で作られた枝があれば/, "次にやることに枝の片付け");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
  // commit の無い枝は本線に入っている commit を指すので、案内どおり -d で消せる（-D は要らない）
  git(root, ["branch", "-d", "reviewer/topic"]);
  assert.equal(git(root, ["branch", "--list", "reviewer/topic"]).stdout.trim(), "");
});

test("reviewer が review worktree で枝を作って commit すると、HEAD の検査の文言にも枝の名前が残り、changes.json に branch と commit の差分が残る", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      git(call.options.cwd, ["switch", "-q", "-c", "reviewer/committed"]);
      await put(call.options.cwd, "src/committed.js", "// reviewer が枝で commit した\n");
      git(call.options.cwd, ["add", "src/committed.js"]);
      git(call.options.cwd, ["commit", "-q", "-m", "reviewer の commit"]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /HEAD が [a-f0-9]{12} から [a-f0-9]{12} に変わっています/);
  assert.match(result.report.reason.text, /新しい枝 reviewer\/committed を作りました/);
  assert.match(result.report.reason.text, /git branch -d reviewer\/committed/);
  assert.doesNotMatch(result.report.reason.text, /branch -D/, "強制削除を案内しない");
  assert.match(result.report.reason.text, /消さずに残し、捨てるかは人が決めてください/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal(existsSync(join(root, "src/committed.js")), false, "本線には入らない");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false);
  assert.equal(git(root, ["branch", "--list", "reviewer/committed"]).stdout.trim(), "reviewer/committed", "枝は repo に残る");
  const removed = (await events(root)).find((entry) => entry.event === "review-worktree" && entry.step === "remove");
  const changes = await readJson(join(root, removed.changes));
  assert.equal(changes.branch, "reviewer/committed");
  assert.deepEqual(changes.paths, ["src/committed.js"]);
  assert.notEqual(changes.head, changes.reviewHead);
});

test("reviewer が review worktree で既にある枝（main）に切り替えると reviewer-modified で止まるが、文言と作業記録にその枝の削除の案内を出さず、枝は残る", async (t) => {
  const root = await fixture(t);
  const mainHead = git(root, ["rev-parse", "main"]).stdout.trim();
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      git(call.options.cwd, ["switch", "-q", "main"]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /review worktree（tmp\/worktrees\/APP-01\.review）で既にある枝 main に切り替えました（前からある枝なので消さないでください）/);
  assert.doesNotMatch(result.report.reason.text, /branch -[dD] main/, "前からある枝の削除を案内しない");
  assert.doesNotMatch(result.report.reason.text, /新しい枝/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("駆動役の停止（reviewer-modified）"));
  assert.doesNotMatch(session, /branch -[dD] main/, "作業記録の次にやることにも削除の案内を出さない");
  assert.equal(git(root, ["rev-parse", "main"]).stdout.trim(), mainHead, "main は残り、動かない");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false);
  const removed = (await events(root)).find((entry) => entry.event === "review-worktree" && entry.step === "remove");
  const changes = await readJson(join(root, removed.changes));
  assert.equal(changes.branch, "main");
  assert.deepEqual(changes.createdBranches, []);
});

test("試験で前もって作った枝 keep/x に reviewer が切り替えても、削除の案内を出さずに止まり、枝は残る", async (t) => {
  const root = await fixture(t);
  git(root, ["branch", "keep/x", "main"]);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      git(call.options.cwd, ["switch", "-q", "keep/x"]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /既にある枝 keep\/x に切り替えました（前からある枝なので消さないでください）/);
  assert.doesNotMatch(result.report.reason.text, /branch -[dD] keep\/x/);
  assert.doesNotMatch(await readFile(join(root, "work/sessions/S-1.md"), "utf8"), /branch -[dD] keep\/x/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal(git(root, ["branch", "--list", "keep/x"]).stdout.trim(), "keep/x");
});

test("reviewer が切り替えずに git branch で枝を作ると（HEAD も status も枝の付き方も同じでも）reviewer-modified で止まり、新しい枝として消し方を案内する", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      git(call.options.cwd, ["branch", "reviewer/side"]);
      assert.equal(git(call.options.cwd, ["branch", "--show-current"]).stdout.trim(), "", "detached のまま");
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /review worktree（tmp\/worktrees\/APP-01\.review）で新しい枝 reviewer\/side を作りました/);
  assert.match(result.report.reason.text, /git log reviewer\/side で中身を確かめ、要らなければ git branch -d reviewer\/side/);
  assert.match(result.report.reason.text, /-d が拒む（本線に無い commit がある）時は消さずに残し、捨てるかは人が決めてください/);
  assert.doesNotMatch(result.report.reason.text, /branch -D/, "強制削除を案内しない");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal(git(root, ["branch", "--list", "reviewer/side"]).stdout.trim(), "reviewer/side", "drive は枝を消さない");
  const removed = (await events(root)).find((entry) => entry.event === "review-worktree" && entry.step === "remove");
  const changes = await readJson(join(root, removed.changes));
  assert.equal(changes.branch, null);
  assert.deepEqual(changes.createdBranches, ["reviewer/side"]);
});

test("reviewer が git switch -c で枝を作ってから元の HEAD へ switch --detach で戻っても reviewer-modified で止まる", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      const head = git(call.options.cwd, ["rev-parse", "HEAD"]).stdout.trim();
      git(call.options.cwd, ["switch", "-q", "-c", "reviewer/back"]);
      git(call.options.cwd, ["switch", "-q", "--detach", head]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /新しい枝 reviewer\/back を作りました/);
  assert.match(result.report.reason.text, /git branch -d reviewer\/back/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.equal(git(root, ["branch", "--list", "reviewer/back"]).stdout.trim(), "reviewer/back");
});

test("reviewer が枝を作ってから非 0 で終わると、provider-exit ではなく reviewer-modified（block）で止まり、文言に元の停止（provider-exit）が残る", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      git(call.options.cwd, ["switch", "-q", "-c", "reviewer/crash"]);
      return { status: 3, stderr: "reviewer が落ちた" };
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /新しい枝 reviewer\/crash を作りました/);
  assert.match(result.report.reason.text, /元の停止（provider-exit）: reviewer が終了コード 3 で終わりました/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked", "provider-exit だけなら blocked にしないが、reviewer の変化があれば blocked");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"]);
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false);
});

test("reviewer が work/ の外を書いてから非 0 で終わっても reviewer-modified（block）で止まり、元の停止を残す", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      await put(call.options.cwd, "src/hack.js", "// reviewer が書いた\n");
      return { status: 3, stderr: "reviewer が落ちた" };
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /work\/ の外が 1 件変わっています: src\/hack\.js/);
  assert.match(result.report.reason.text, /元の停止（provider-exit）: reviewer が終了コード 3 で終わりました/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
});

test("後の task（APP-02）の reviewer が、done 済みで片付けた task の名前の枝 drive/APP-01 を git branch で作ると reviewer-modified で止まり、新しい枝として案内し、枝は残る", async (t) => {
  const root = await fixture(t);
  let cleaned = null;
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      if (call.task === "APP-02") {
        cleaned = git(call.options.cwd, ["branch", "--list", "drive/APP-01"]).stdout.trim();
        git(call.options.cwd, ["branch", "drive/APP-01"]);
      }
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(cleaned, "", "APP-02 の reviewer の起動の時点で drive/APP-01 は片付けられている");
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /review worktree（tmp\/worktrees\/APP-02\.review）で新しい枝 drive\/APP-01 を作りました/);
  assert.match(result.report.reason.text, /git log drive\/APP-01 で中身を確かめ、要らなければ git branch -d drive\/APP-01/);
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.equal(await taskStatus(root, "APP-02"), "blocked");
  assert.equal(git(root, ["branch", "--list", "drive/APP-01"]).stdout.trim(), "drive/APP-01", "drive は枝を消さない");
  const removed = (await events(root)).find((entry) => entry.event === "review-worktree" && entry.step === "remove" && entry.task === "APP-02");
  assert.deepEqual((await readJson(join(root, removed.changes))).createdBranches, ["drive/APP-01"]);
});

test("シェルの記号を含む枝名（r/x;y）はコマンドに埋め込まず、名前を JSON 文字列で示す", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      git(call.options.cwd, ["branch", "r/x;y"]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.ok(result.report.reason.text.includes("新しい枝 \"r/x;y\" を作りました"), result.report.reason.text);
  assert.doesNotMatch(result.report.reason.text, /git (branch -d|log) "?r\/x;y/, "コマンドの形にしない");
  assert.match(result.report.reason.text, /コマンドの形では示しません/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal(git(root, ["branch", "--list", "r/x;y"]).stdout.trim(), "r/x;y");
});

// ---- reviewer が既にある枝を動かす・消す、タグを作る・動かす・消す ----------------

const reviewChanges = async (root, task = "APP-01") => {
  const removed = (await events(root)).find((entry) => entry.event === "review-worktree" && entry.step === "remove" && entry.task === task);
  assert.ok(removed?.changes, "review-worktree-changes.json が残る");
  return readJson(join(root, removed.changes));
};

test("reviewer が既にある枝 keep/x を git branch -f で動かすと reviewer-modified（block・終了 1）で止まり、changes.json に名前と元・後の commit が残り、文言は元の commit を示して強制の操作を案内しない", async (t) => {
  const root = await fixture(t);
  git(root, ["branch", "keep/x", "main"]);
  const mainHead = git(root, ["rev-parse", "main"]).stdout.trim();
  let reviewHead = null;
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      reviewHead = git(call.options.cwd, ["rev-parse", "HEAD"]).stdout.trim();
      git(call.options.cwd, ["branch", "-f", "keep/x", "HEAD"]);
      assert.equal(git(call.options.cwd, ["branch", "--show-current"]).stdout.trim(), "", "detached のまま");
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.notEqual(reviewHead, mainHead, "動かす先は元と違う commit");
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.ok(result.report.reason.text.includes(`review worktree（tmp/worktrees/APP-01.review）で既にある枝を動かしました: keep/x（元の commit ${mainHead}、今 ${reviewHead}）`), result.report.reason.text);
  assert.match(result.report.reason.text, /元の commit に戻すかは人が決めてください/);
  assert.doesNotMatch(result.report.reason.text, /branch -[fD]|update-ref|--force/, "強制の操作を案内しない");
  assert.doesNotMatch(result.report.reason.text, /新しい枝/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false);
  assert.equal(git(root, ["rev-parse", "keep/x"]).stdout.trim(), reviewHead, "drive は枝を戻さない（人が決める）");
  const changes = await reviewChanges(root);
  assert.deepEqual(changes.movedBranches, [{ name: "keep/x", from: mainHead, to: reviewHead }]);
  assert.deepEqual(changes.deletedBranches, []);
  assert.deepEqual(changes.createdBranches, [], "今までのキーは残る");
  assert.equal(changes.branch, null);
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("駆動役の停止（reviewer-modified）"));
  assert.match(session, /動かした・消した前からある枝とタグの変化は停止理由の文言の元の commit を見て戻すかを人が決め/);
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("reviewer が既にある枝 keep/y を git branch -D で消すと reviewer-modified（block・終了 1）で止まり、文言に名前と元の commit と戻し方（git branch keep/y <元の commit>）が出て、その手順で戻せる", async (t) => {
  const root = await fixture(t);
  git(root, ["branch", "keep/y", "main"]);
  const mainHead = git(root, ["rev-parse", "main"]).stdout.trim();
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      git(call.options.cwd, ["branch", "-D", "keep/y"]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.ok(result.report.reason.text.includes(`review worktree（tmp/worktrees/APP-01.review）で既にある枝を消しました: keep/y（元の commit ${mainHead}）`), result.report.reason.text);
  assert.ok(result.report.reason.text.includes(`戻すかは人が決めてください（戻すなら git branch keep/y ${mainHead}）`), result.report.reason.text);
  assert.doesNotMatch(result.report.reason.text, /branch -[fD]|update-ref|--force/, "強制の操作を案内しない");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.equal(git(root, ["branch", "--list", "keep/y"]).stdout.trim(), "", "drive は枝を戻さない（人が決める）");
  const changes = await reviewChanges(root);
  assert.deepEqual(changes.deletedBranches, [{ name: "keep/y", from: mainHead }]);
  assert.deepEqual(changes.movedBranches, []);
  assert.deepEqual(changes.createdBranches, []);
  assert.match(await readFile(join(root, "work/sessions/S-1.md"), "utf8"), /消えた枝は git branch <名前> <元の commit> で戻せる/);
  // 案内どおりに戻せる
  git(root, ["branch", "keep/y", mainHead]);
  assert.equal(git(root, ["rev-parse", "keep/y"]).stdout.trim(), mainHead);
});

test("消えた枝の名前にシェルの記号があれば（k/x;y）戻し方をコマンドの形にせず、名前を JSON 文字列で示す", async (t) => {
  const root = await fixture(t);
  git(root, ["branch", "k/x;y", "main"]);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      git(call.options.cwd, ["branch", "-D", "k/x;y"]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.ok(result.report.reason.text.includes("既にある枝を消しました: \"k/x;y\"（元の commit "), result.report.reason.text);
  assert.doesNotMatch(result.report.reason.text, /git branch "?k\/x;y/, "コマンドの形にしない");
  assert.match(result.report.reason.text, /コマンドの形では示しません/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
});

test("reviewer が軽量のタグと注釈つきのタグを作ると reviewer-modified（block・終了 1）で止まり、changes.json の createdTags に残り、タグは消さない", async (t) => {
  const root = await fixture(t);
  let reviewHead = null;
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      reviewHead = git(call.options.cwd, ["rev-parse", "HEAD"]).stdout.trim();
      git(call.options.cwd, ["tag", "v-light"]);
      git(call.options.cwd, ["tag", "-a", "v-note", "-m", "reviewer の注釈つきのタグ"]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /review worktree（tmp\/worktrees\/APP-01\.review）でタグを変えました: 作った v-light（[a-f0-9]{40}）・作った v-note（[a-f0-9]{40}）/);
  assert.match(result.report.reason.text, /タグは review worktree を消しても repo に残ります/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  const noteObject = git(root, ["rev-parse", "refs/tags/v-note"]).stdout.trim();
  assert.notEqual(noteObject, reviewHead, "注釈つきのタグはタグの object を指す");
  const changes = await reviewChanges(root);
  assert.deepEqual(changes.createdTags, [{ name: "v-light", to: reviewHead }, { name: "v-note", to: noteObject }]);
  assert.deepEqual(changes.movedTags, []);
  assert.deepEqual(changes.deletedTags, []);
  assert.equal(git(root, ["tag", "--list", "v-*"]).stdout.trim().split(/\r?\n/).join(","), "v-light,v-note", "drive はタグを消さない");
});

test("reviewer が既にあるタグを動かす（git tag -f）・消す（git tag -d）と reviewer-modified（block・終了 1）で止まり、changes.json に元・後が残る", async (t) => {
  const root = await fixture(t);
  git(root, ["tag", "t-move", "main"]);
  git(root, ["tag", "-a", "t-del", "-m", "前からある注釈つきのタグ", "main"]);
  const moveFrom = git(root, ["rev-parse", "refs/tags/t-move"]).stdout.trim();
  const delFrom = git(root, ["rev-parse", "refs/tags/t-del"]).stdout.trim();
  let reviewHead = null;
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      reviewHead = git(call.options.cwd, ["rev-parse", "HEAD"]).stdout.trim();
      git(call.options.cwd, ["tag", "-f", "t-move", "HEAD"]);
      git(call.options.cwd, ["tag", "-d", "t-del"]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.notEqual(reviewHead, moveFrom);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.ok(result.report.reason.text.includes(`でタグを変えました: 動かした t-move（元 ${moveFrom}、今 ${reviewHead}）・消した t-del（元 ${delFrom}）`), result.report.reason.text);
  assert.doesNotMatch(result.report.reason.text, /tag -[fd]|--force/, "強制の操作を案内しない");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  const changes = await reviewChanges(root);
  assert.deepEqual(changes.movedTags, [{ name: "t-move", from: moveFrom, to: reviewHead }]);
  assert.deepEqual(changes.deletedTags, [{ name: "t-del", from: delFrom }]);
  assert.deepEqual(changes.createdTags, []);
});

test("reviewer が自分の task の枝 drive/APP-01 を update-ref で動かすと（drive は reviewer の間にその枝を触らない）reviewer-modified で止まる", async (t) => {
  const root = await fixture(t);
  const mainHead = git(root, ["rev-parse", "main"]).stdout.trim();
  let from = null;
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      from = git(call.options.cwd, ["rev-parse", "refs/heads/drive/APP-01"]).stdout.trim();
      git(call.options.cwd, ["update-ref", "refs/heads/drive/APP-01", mainHead]);
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.notEqual(from, mainHead);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.ok(result.report.reason.text.includes(`既にある枝を動かしました: drive/APP-01（元の commit ${from}、今 ${mainHead}）`), result.report.reason.text);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.deepEqual((await reviewChanges(root)).movedBranches, [{ name: "drive/APP-01", from, to: mainHead }]);
});

test("前からある枝・軽量と注釈つきのタグがあっても reviewer が触らなければ止まらず、本線と drive/<T> の動きも数えず、2 task とも done・終了 0", async (t) => {
  const root = await fixture(t);
  git(root, ["branch", "keep/x", "main"]);
  git(root, ["tag", "t-light", "main"]);
  git(root, ["tag", "-a", "t-note", "-m", "前からある注釈つきのタグ", "main"]);
  const refsBefore = git(root, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/keep", "refs/tags"]).stdout;
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.equal(await taskStatus(root, "APP-02"), "done");
  assert.deepEqual((await events(root)).filter((entry) => entry.event === "stop" && entry.reason?.code === "reviewer-modified"), []);
  assert.equal(git(root, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/keep", "refs/tags"]).stdout, refsBefore, "前からある枝・タグは動かない");
});

test("done 済みの task の review worktree が残っていても、前提検査が見つけて prerequisite で止まる", async (t) => {
  const root = await fixture(t);
  const once = await drive(root, mockProvider(root), { once: true });
  assert.equal(once.exitCode, 0, JSON.stringify(once.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  // done の道で消せなかった状況
  git(root, ["worktree", "add", "-q", "--detach", "tmp/worktrees/APP-01.review", "HEAD"]);
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "prerequisite");
  assert.match(result.report.reason.text, /前回の review worktree が残っています: tmp\/worktrees\/APP-01\.review/);
  assert.equal(mock.calls.length, 0);
});

test("reviewer の前から本線の work/ の外に ignore されないファイルがあっても、reviewer が変えなければ止まらず done になる", async (t) => {
  const root = await fixture(t);
  // 本線の審判などが残す ignore されないファイル（例: .coverage）を、reviewer の起動の前から本線に置いておく
  // （drive の開始の前に置くと prerequisite で止まるので、開始の後・reviewer の前の implementer の間に置く）。
  const mock = mockProvider(root, { implementer: async (call) => { await put(root, ".coverage", "drive の審判が残した\n"); return implementDefault(call); } });
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"]);
  assert.equal(await readFile(join(root, ".coverage"), "utf8"), "drive の審判が残した\n");
});

// review worktree は reviewHead を切ったもので、本線の未追跡のファイル（.coverage）は無い。「前からあったファイル」は
// reviewHead にある追跡済みのファイル（実装 app-01.txt）にし、その中身を reviewer が変えると止まることを見る。
test("reviewer の前からあったファイル（review worktree の追跡済みのファイル）の中身を reviewer が変えると reviewer-modified で止まる", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      assert.ok(existsSync(join(call.options.cwd, "app-01.txt")), "review worktree に merge した実装がある");
      await put(call.options.cwd, "app-01.txt", "reviewer が書き換えた\n");
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "reviewer-modified");
  assert.match(result.report.reason.text, /app-01\.txt/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal((await events(root)).filter((entry) => entry.event === "seal").length, 0);
  assert.match(await readFile(join(root, "app-01.txt"), "utf8"), /^実装 APP-01/, "本線の実装は変わらない");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "書き換えた review worktree も片付ける（--force を使わずに）");
});

// 受領証 v2 は審判の記録を task 単位の digest で結ぶので、記録の整形し直しでは失効しない。
// reviewer の間に「この task の AC の result」が変わった状況（result.at の書き換え）で seal-failed を起こす。
test("出力の事前検査を通った後に seal が失敗すると seal-failed で止まり、implementer を起こさない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      const output = await reviewPass(call);
      // reviewer の間にこの task の AC（AC-01）の result が本線の審判の記録で変わった状況を作る。
      const verdictPath = join(root, "work/verdict/S-1.json");
      const verdict = JSON.parse(await readFile(verdictPath, "utf8"));
      verdict.items.find((item) => item.ac === "AC-01").result.at = "2000-01-01T00:00:00.000Z";
      await writeFile(verdictPath, `${JSON.stringify(verdict, null, 2)}\n`);
      return output;
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "seal-failed");
  assert.match(result.report.reason.text, /Task artifact changed: work\/verdict\/S-1\.json/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"], "implementer にも reviewer にも戻さない");
  const seal = (await events(root)).find((entry) => entry.event === "seal");
  assert.equal(seal.ok, false);
  assert.match(seal.error, /Task artifact changed/);
  assert.equal(existsSync(join(root, "work/reviews/APP-01.drive-1-r1.task-receipt.json")), false);
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

// ---- reviewer の間に本線が進んだ時の再確認・残った review worktree ------------------------------

/** 本線に work/ の外の commit を 1 つ足す（並行の他の task の merge の代わり）。change は本線のフォルダーでファイルを変える関数。 */
async function advanceMainline(root, change, message) {
  await change();
  git(root, ["add", "-A", "--", ".", ":(exclude)work"]);
  git(root, ["commit", "-q", "-m", message]);
}

test("reviewer の間に本線の HEAD が進むと、seal の前にその task の AC を本線で記録せずに回し直し（審判の記録の bytes は変わらない）、合格なら done", async (t) => {
  const root = await fixture(t);
  const verdictPath = join(root, "work/verdict/S-1.json");
  const seen = {};
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      const output = await reviewPass(call);
      seen.reviewHead = git(call.options.cwd, ["rev-parse", "HEAD"]).stdout.trim();
      await advanceMainline(root, () => put(root, "other-lane.txt", "他の task の merge\n"), "他の task の merge");
      seen.head = git(root, ["rev-parse", "HEAD"]).stdout.trim();
      seen.bytes = await readFile(verdictPath, "utf8");
      return output;
    },
  });
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const all = await events(root);
  const rechecks = all.filter((entry) => entry.event === "post-merge-verdict" && entry.recheck === true);
  assert.equal(rechecks.length, 1, JSON.stringify(rechecks));
  assert.deepEqual([rechecks[0].task, rechecks[0].target, rechecks[0].status, rechecks[0].exitCode, rechecks[0].reviewHead, rechecks[0].head], ["APP-01", "APP-01", "pass", 0, seen.reviewHead, seen.head]);
  assert.ok(all.indexOf(rechecks[0]) < all.findIndex((entry) => entry.event === "seal"), "再確認は seal の前");
  assert.equal(await readFile(verdictPath, "utf8"), seen.bytes, "再確認は審判の記録を書かない（受領証が結ぶ digest が変わらない）");
  assert.equal((await state(root)).tasks["APP-01"].reviewHead, seen.reviewHead);
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("reviewer の間に HEAD が動かなければ本線の再確認をしない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root);
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.deepEqual((await events(root)).filter((entry) => entry.event === "post-merge-verdict" && entry.recheck), []);
});

test("reviewer の間に進んだ本線でその task の AC が落ちると、再確認（記録しない）が fail で post-merge-verdict・終了 1 で止まり、task は blocked、seal しない", async (t) => {
  const root = await fixture(t);
  const verdictPath = join(root, "work/verdict/S-1.json");
  let bytes = null;
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      const output = await reviewPass(call);
      // 並行の他の task の merge が、この task の実装（app-01.txt）を消した状況
      await advanceMainline(root, () => rm(join(root, "app-01.txt")), "他の task の merge が実装を消した");
      bytes = await readFile(verdictPath, "utf8");
      return output;
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "post-merge-verdict");
  assert.match(result.report.reason.text, /task APP-01 の独立レビューの間に feature\/x が進み（[a-f0-9]{12} → [a-f0-9]{12}）、本線で回し直した審判（task APP-01。記録しない）が合格しません。fail: AC-01/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer"]);
  const all = await events(root);
  assert.equal(all.filter((entry) => entry.event === "seal").length, 0, "seal しない");
  const recheck = all.find((entry) => entry.event === "post-merge-verdict" && entry.recheck === true);
  assert.deepEqual([recheck.target, recheck.status, recheck.exitCode, recheck.failed], ["APP-01", "fail", 1, ["AC-01"]]);
  assert.equal(await readFile(verdictPath, "utf8"), bytes, "fail でも審判の記録を書かない（AC-01 の記録は merge の後の本線の pass のまま）");
  assert.equal((await readJson(verdictPath)).items.find((item) => item.ac === "AC-01").result.status, "pass");
  const saved = await state(root);
  assert.equal(saved.tasks["APP-01"].lastResult, "post-merge-verdict");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "review worktree は片付けた");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), false, "merge 済みなので worktree も片付けた");
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

test("前回の review worktree（tmp/worktrees/<T>.review）が残っていると、前提検査が見つけて provider を起こさず prerequisite で止まり、片付けの手順を示す", async (t) => {
  const root = await fixture(t);
  git(root, ["worktree", "add", "-q", "--detach", "tmp/worktrees/APP-01.review", "HEAD"]);
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "prerequisite");
  assert.match(result.report.reason.text, /前回の review worktree が残っています: tmp\/worktrees\/APP-01\.review/);
  assert.match(result.report.reason.text, /git worktree remove tmp\/worktrees\/APP-01\.review/);
  assert.doesNotMatch(result.report.reason.text, /--force/);
  assert.equal(mock.calls.length, 0);
  // 試運転も同じ判定
  const dry = await runDriveCommand(root, ["--session", "S-1", "--max-usd", "1", "--dry-run"], { detect });
  assert.equal(dry.exitCode, 1, dry.text);
  assert.match(dry.report.reason.text, /前回の review worktree が残っています/);
  // 案内どおり片付けると動く
  git(root, ["worktree", "remove", "tmp/worktrees/APP-01.review"]);
  const resumed = await drive(root, mockProvider(root), { once: true });
  assert.equal(resumed.exitCode, 0, JSON.stringify(resumed.report));
});

test("止まる理由のコード review-unusable・seal-failed・reviewer-modified は REASON_CODES と状態の schema の両方にある", async () => {
  const schema = await driveSchema();
  for (const code of ["review-unusable", "seal-failed", "reviewer-modified", "dependency-stale"]) {
    assert.ok(REASON_CODES.includes(code), code);
    assert.ok(schema.properties.reason.properties.code.enum.includes(code), code);
  }
  assert.deepEqual([...schema.properties.reason.properties.code.enum].sort(), [...REASON_CODES].sort(), "コードの一覧が一致する");
});

test("reviewerOutputJson は Claude の result・Copilot の最後の assistant.message から、最後の ```json の囲み（無ければ最後の JSON の object）を読む", () => {
  const verdict = { status: "pass", results: [{ id: "AC-01", status: "pass", evidence: ["a.txt"] }] };
  assert.deepEqual(reviewerOutputJson(claudeOutput(fenced(verdict))), { json: verdict });
  assert.deepEqual(reviewerOutputJson(copilotOutput(fenced(verdict))), { json: verdict });
  assert.deepEqual(reviewerOutputJson(copilotOutput(fenced(verdict)).replace(/\n/g, "\r\n")), { json: verdict }, "CRLF でも読む");
  // 囲みが複数なら最後。
  assert.deepEqual(reviewerOutputJson(claudeOutput(`${fenced({ status: "fail" })}\n訂正します。\n${fenced(verdict)}`)), { json: verdict });
  // 囲みが無ければ最後の JSON の object（入れ子の内側ではなく外側）。
  assert.deepEqual(reviewerOutputJson(claudeOutput(`まず {"x": 1} を見た。結論: ${JSON.stringify(verdict)} 以上。`)), { json: verdict });
  // Copilot は空でない最後の assistant.message を最後の出力とする。
  const trailing = `${copilotOutput(fenced(verdict))}\n${JSON.stringify({ type: "assistant.message", data: { content: "", toolRequests: [] } })}`;
  assert.deepEqual(reviewerOutputJson(trailing), { json: verdict });
  for (const [label, stdout, pattern] of [
    ["空", "", /最後の出力が見つからない/],
    ["JSON でない stdout", "これは JSON ではない", /最後の出力が見つからない/],
    ["Claude の result が無い", JSON.stringify({ type: "result", is_error: true }), /最後の出力が見つからない/],
    ["JSON の無い文章", claudeOutput("結論だけ書いた。"), /JSON（```json の囲みか JSON の object）が無い/],
    ["壊れた囲み", claudeOutput("```json\n{\"status\": \n```"), /```json の囲みを JSON として読めない/],
  ]) {
    const output = reviewerOutputJson(stdout);
    assert.equal(output.json, undefined, label);
    assert.match(output.error, pattern, label);
  }
});

test("reviewVerdictProblems は status・AC ごとに 1 件・pass の evidence が artifactHashes のキーであることを見る", () => {
  const template = { results: [{ id: "AC-01" }, { id: "AC-02" }], artifactHashes: { "a.txt": "1", "work/verdict/S-1.json": "2" } };
  const good = { status: "pass", results: [{ id: "AC-01", status: "pass", evidence: ["a.txt"] }, { id: "AC-02", status: "pass", evidence: ["work/verdict/S-1.json"], note: "審判" }], findings: [] };
  assert.deepEqual(reviewVerdictProblems(good, template), []);
  assert.deepEqual(reviewVerdictProblems({ status: "fail", results: [{ id: "AC-01", status: "fail" }, { id: "AC-02", status: "pass", evidence: [LOG_PATH] }], findings: ["再取得が無い"] }, template), [], "fail の時は evidence の path を問わない");
  const cases = [
    ["object でない", [good], /object ではない/],
    ["status が無い", { ...good, status: undefined }, /status が pass \/ fail ではない（なし）/],
    ["status が not-run", { ...good, status: "not-run" }, /status が pass \/ fail ではない/],
    ["results が無い", { status: "pass" }, /results が配列ではない/],
    ["AC が足りない", { ...good, results: [good.results[0]] }, /AC-02 の result が無い/],
    ["AC が重複", { ...good, results: [...good.results, good.results[0]] }, /AC-01 の result が 2 件ある/],
    ["知らない AC", { ...good, results: [...good.results, { id: "AC-09", status: "pass", evidence: ["a.txt"] }] }, /受入条件でない id がある（"AC-09"）/],
    ["result の status", { ...good, results: [{ ...good.results[0], status: "ok" }, good.results[1]] }, /AC-01 の status が pass \/ fail ではない/],
    ["pass なのに fail", { ...good, results: [{ ...good.results[0], status: "fail" }, good.results[1]] }, /status が pass なのに AC-01 が fail/],
    ["evidence が空", { ...good, results: [{ ...good.results[0], evidence: [] }, good.results[1]] }, /AC-01 の evidence が空/],
    ["evidence が無い", { ...good, results: [{ id: "AC-01", status: "pass" }, good.results[1]] }, /AC-01 の evidence が空/],
    ["許されない path", { ...good, results: [{ ...good.results[0], evidence: ["a.txt", LOG_PATH] }, good.results[1]] }, /AC-01 の evidence に使えない path がある: "work\/evidence\/verdict\/S-1\/AC-01-test-1\.log"/],
    ["findings が文字列", { ...good, findings: "所見" }, /findings が文字列の配列ではない/],
    ["note が数", { ...good, results: [{ ...good.results[0], note: 1 }, good.results[1]] }, /AC-01 の note が文字列ではない/],
  ];
  for (const [label, verdict, pattern] of cases) {
    const problems = reviewVerdictProblems(verdict, template);
    assert.ok(problems.some((problem) => pattern.test(problem)), `${label}: ${problems.join(" / ")}`);
  }
});

test("reviewRecord は status・results の status・evidence・note・findings だけを写し、身元の欄は drive の値、雛形の欄は雛形のまま", () => {
  const template = { kind: "task-review", scope: { taskId: "APP-01" }, scopeHash: "s", artifactHashes: { "a.txt": "1" }, policyHash: "p", status: "not-run", independent: false, reviewer: "", provider: "", reviewerContext: "", implementationContext: "S-1", results: [{ id: "AC-01", status: "not-run", evidence: [] }] };
  const verdict = { status: "pass", scope: { taskId: "X" }, artifactHashes: { "b.txt": "9" }, reviewer: "self", provider: "codex", reviewerContext: "S-1", results: [{ id: "AC-01", status: "pass", evidence: ["a.txt"], note: "確かめた", extra: 1 }], findings: ["", "軽微な所見"] };
  const record = reviewRecord(template, verdict, { reviewer: "independent-verifier", provider: "copilot", reviewerContext: "drive-1-1-r1" });
  assert.deepEqual(record, { ...template, status: "pass", independent: true, reviewer: "independent-verifier", provider: "copilot", reviewerContext: "drive-1-1-r1", results: [{ id: "AC-01", status: "pass", evidence: ["a.txt"], note: "確かめた" }], findings: ["軽微な所見"] });
  assert.equal(template.status, "not-run", "雛形は変えない");
});

test("pathsOutsideWork は git status --porcelain -z から work/ の外の path（rename の元も）を返す", () => {
  const porcelain = [" M src/a.js", "?? work/drive/S-1.json", "?? notes/x.md", "R  src/new.js", "src/old.js", " M work/verdict/S-1.json", ""].join("\0");
  assert.deepEqual(pathsOutsideWork(porcelain), ["src/a.js", "notes/x.md", "src/new.js", "src/old.js"]);
  assert.deepEqual(pathsOutsideWork(""), []);
  assert.deepEqual(pathsOutsideWork(["?? work/log/2026-11-06.md", ""].join("\0")), []);
});

test("changedOutsideWorkStates は起動の前後で新しく現れた・状態が変わった・消えた path だけを返し、前後で同じものは返さない", () => {
  const before = new Map([[".coverage", "h1"], ["src/a.js", "h2"], ["src/gone.txt", "h3"], ["src/back.js", "h4"]]);
  const after = new Map([
    [".coverage", "h1"], // 前から同じ中身 → 返さない
    ["src/a.js", "h2-changed"], // 中身が変わった
    ["src/gone.txt", "deleted"], // reviewer が消した
    ["src/back.js", "h4"], // 同じ
    ["src/new.js", "h5"], // 新しく現れた
  ]);
  assert.deepEqual(changedOutsideWorkStates(before, after), ["src/a.js", "src/gone.txt", "src/new.js"]);
  assert.deepEqual(changedOutsideWorkStates(new Map([["x", "h"]]), new Map()), ["x"], "後の Map に無い path も変わったものとする");
  assert.deepEqual(changedOutsideWorkStates(new Map(), new Map()), []);
  assert.deepEqual(changedOutsideWorkStates(new Map([[".coverage", "h1"]]), new Map([[".coverage", "h1"]])), []);
});

// ---- 上限 --------------------------------------------------------------------

test("--max-iterations 1 は 2 回目の起動の前に止まる（budget-iterations）", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root);
  const result = await drive(root, mock, { maxIterations: 1 });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "budget-iterations");
  assert.equal(mock.calls.length, 1);
  assert.equal((await state(root)).iterations.length, 1);
});

test("壁時計の上限で起動せずに止まる（budget-wall。now の注入）", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root);
  let calls = 0;
  const result = await drive(root, mock, {}, { now: () => (calls++ === 0 ? 0 : 121 * 60_000) });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "budget-wall");
  assert.equal(mock.calls.length, 0);
});

test("headless-policy.json がある時は 1 起動 1 予約を台帳に残し、尽きれば budget-ledger で止まる", async (t) => {
  const root = await fixture(t);
  await put(root, "work/evidence/budget.md", "予算の承認\n");
  await put(root, "work/budgets/headless-policy.json", { schemaVersion: 1, kind: "headless-budget", status: "approved", actor: "fixture-operator", limits: { usdMicros: 1_000_000, creditMicros: 0 }, evidence: [{ path: "work/evidence/budget.md", sha256: sha256(await readFile(join(root, "work/evidence/budget.md"))) }] });
  const mock = mockProvider(root);
  const result = await drive(root, mock, { maxUsd: 1 });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "budget-ledger");
  assert.equal(mock.calls.length, 1, "implementer の 1 起動だけ");
  const saved = await state(root);
  const ledger = await readJson(join(root, "work/budgets/headless-reservations.json"));
  assert.equal(ledger.reservations.length, 1);
  assert.equal(ledger.reservations[0].loopId, saved.id);
  assert.equal(ledger.reservations[0].usdMicros, 1_000_000);
  assert.deepEqual(saved.iterations[0].budgetReservation, ledger.reservations[0]);
  assert.deepEqual(saved.budgetBinding.path, "work/budgets/headless-policy.json");
});

test("copilot で --max-ai-credits を省くと、台帳の予約額と provider に渡す値が同じ既定（30）になる", async (t) => {
  const root = await fixture(t);
  await put(root, "work/evidence/budget.md", "予算の承認\n");
  await put(root, "work/budgets/headless-policy.json", { schemaVersion: 1, kind: "headless-budget", status: "approved", actor: "fixture-operator", limits: { usdMicros: 0, creditMicros: 30_000_000 }, evidence: [{ path: "work/evidence/budget.md", sha256: sha256(await readFile(join(root, "work/evidence/budget.md"))) }] });
  const mock = mockProvider(root);
  const copilot = () => ({ provider: "copilot", executable: "copilot-mock", source: "option" });
  const result = await runDrive(root, { session: "S-1" }, { run: mock.run, detect: copilot });
  assert.equal(result.report.reason.code, "budget-ledger", "30 credits の方針は 1 起動で尽きる");
  assert.equal(mock.calls.length, 1, "implementer の 1 起動だけ");
  const [call] = mock.calls;
  assert.equal(call.args[call.args.indexOf("--max-ai-credits") + 1], String(DEFAULT_COPILOT_AI_CREDITS));
  assert.equal(DEFAULT_COPILOT_AI_CREDITS, 30);
  assert.ok(!call.args.includes("--no-remote"));
  assert.equal(call.options.env.GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS, "true");
  const ledger = await readJson(join(root, "work/budgets/headless-reservations.json"));
  assert.equal(ledger.reservations.length, 1);
  assert.equal(ledger.reservations[0].provider, "copilot");
  assert.equal(ledger.reservations[0].creditMicros, DEFAULT_COPILOT_AI_CREDITS * 1_000_000, "予約 30 と起動 30 が一致する");
  assert.equal(ledger.reservations[0].usdMicros, 0);
});

test("costOf は claude の JSON から costUsd、copilot の JSONL の最後の result 行から premiumRequests を返し、混ぜない", () => {
  assert.deepEqual(costOf(JSON.stringify({ type: "result", total_cost_usd: 0.42, permission_denials: [] })), { costUsd: 0.42 });
  const jsonl = [
    JSON.stringify({ type: "session.start", data: {} }),
    JSON.stringify({ type: "assistant.message", data: { content: "完了" } }),
    "読めない行",
    JSON.stringify({ type: "result", exitCode: 0, usage: { premiumRequests: 0.33, totalApiDurationMs: 1200 } }),
    "",
  ].join("\n");
  assert.deepEqual(costOf(jsonl), { premiumRequests: 0.33 });
  assert.deepEqual(costOf(jsonl.replace(/\n/g, "\r\n")), { premiumRequests: 0.33 }, "CRLF でも読む");
  // result 行が複数なら最後の行。premiumRequests が数でなければ何も返さない。
  const twice = [JSON.stringify({ type: "result", usage: { premiumRequests: 1 } }), JSON.stringify({ type: "result", usage: { premiumRequests: 2 } })].join("\n");
  assert.deepEqual(costOf(twice), { premiumRequests: 2 });
  assert.deepEqual(costOf([JSON.stringify({ type: "x" }), JSON.stringify({ type: "result", usage: { premiumRequests: "0.33" } })].join("\n")), {});
  assert.deepEqual(costOf([JSON.stringify({ type: "x" }), JSON.stringify({ type: "result" })].join("\n")), {});
  assert.deepEqual(costOf(""), {});
  assert.deepEqual(costOf("{}"), {});
  // premiumRequests は USD でも credits でもない。
  const copilot = costOf(jsonl);
  assert.ok(!("costUsd" in copilot) && !("credits" in copilot));
});

// ---- 前提検査 ------------------------------------------------------------------

test("前提が欠けると何も起こさず終了 1・prerequisite・checkpoint の停止理由に書く", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root);
  const check = async (label, pattern) => {
    const result = await drive(root, mock);
    assert.equal(result.exitCode, 1, label);
    assert.equal(result.report.reason.code, "prerequisite", label);
    assert.match(result.report.reason.text, pattern, label);
    assert.equal((await state(root)).reason.code, "prerequisite", label);
    assert.equal(mock.calls.length, 0, `${label}: provider を起こさない`);
    assert.equal(existsSync(join(root, "tmp/worktrees")), false, `${label}: worktree を作らない`);
    assert.equal(await taskStatus(root, "APP-01"), "planned", label);
    const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
    assert.ok(session.includes("駆動役の停止（prerequisite）"), `${label}: 停止理由`);
    assert.ok(session.includes("あなたの番"), label);
  };
  const intentPath = join(root, "work/approvals/S-1/product-intent.json");
  const intent = await readFile(intentPath, "utf8");
  await writeFile(intentPath, JSON.stringify({ ...JSON.parse(intent), decision: "revoked" }));
  await check("product-intent 未承認", /product-intent/);
  await writeFile(intentPath, intent);
  const contractPath = join(root, "work/approvals/S-1/verdict-contract.json");
  const contract = await readFile(contractPath, "utf8");
  await writeFile(contractPath, JSON.stringify({ ...JSON.parse(contract), decision: "revoked" }));
  await check("verdict-contract 未承認", /verdict-contract/);
  await writeFile(contractPath, contract);
  await put(root, "work/approvals/S-1/ui-mock.json", { schemaVersion: 1, sessionId: "S-1", gate: "ui-mock", decision: "rejected", actor: "owner", evidence: "work/evidence/human.md", artifactHashes: {}, decidedAt: "2026-11-04T00:00:00Z" });
  await check("ui-mock rejected", /ui-mock/);
  await rm(join(root, "work/approvals/S-1/ui-mock.json"));
  await put(root, "src/draft.txt", "未 commit\n");
  await check("未 commit", /未 commit/);
  await rm(join(root, "src"), { recursive: true });
  git(root, ["checkout", "-q", "main"]);
  await check("main 枝", /main/);
  git(root, ["checkout", "-q", "feature/x"]);
  const requirement = join(root, "docs/product/requirements/demo.md");
  await writeFile(requirement, `${REQUIREMENT}- AC-03: 追加\n`);
  await check("verdict stale", /stale/);
  await writeFile(requirement, REQUIREMENT);
  // 前提が揃えば進む（ここでは --dry-run で確かめる）
  const ready = await runDrive(root, { session: "S-1", maxUsd: 1, dryRun: true }, { run: mock.run, detect });
  assert.equal(ready.exitCode, 0, JSON.stringify(ready.report));
});

// ---- 止まる条件 ------------------------------------------------------------------

test("provider の終了コードが 0 以外なら provider-exit で止まる（task は blocked にしない）", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, { implementer: async () => ({ status: 3, stderr: "boom" }) });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "provider-exit");
  assert.equal(await taskStatus(root, "APP-01"), "running");
  assert.match(await readFile(join(root, "work/evidence/drive/s-1/APP-01-1/implementer.stderr.txt"), "utf8"), /boom/);
});

test("worktree に drive の id を持つ deny の記録があれば hook-deny で止まり task を blocked にする", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async ({ options }) => {
      await put(options.cwd, `work/hook-events/${options.env.HARNESS_DRIVE_ID}-deny-20261104T000000Z-1.json`, { schemaVersion: 1, driveId: options.env.HARNESS_DRIVE_ID, task: "APP-01", tool: "Bash", reason: "git push は止める", observedAt: "2026-11-04T00:00:00Z" });
      await put(options.cwd, "work/hook-events/other-deny-1.json", { reason: "別の drive" });
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "hook-deny");
  assert.match(result.report.reason.text, /git push は止める/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  const saved = await state(root);
  const records = await readJson(join(root, "work/evidence/drive/s-1/APP-01-1/worktree-records.json"));
  const deny = records.files.find((file) => file.path === `work/hook-events/${saved.id}-deny-20261104T000000Z-1.json`);
  assert.ok(deny, "deny の記録を証拠の worktree-records.json にまとめる");
  assert.match(deny.content, /git push は止める/);
});

// ---- worktree の記録を 1 ファイルにまとめる・Windows の長い path ------------------------

test("worktree の hook-events（長い failure の名前・deny）と work/log（追跡済みの変更・未追跡）は worktree-records.json 1 つにまとまり、証拠の path は短い", async (t) => {
  const root = await fixture(t);
  // 追跡済み: base にある work/log のファイルを worktree で変える
  await put(root, "work/log/2026-11-03.md", "base の作業ログ\n");
  git(root, ["add", "work/log/2026-11-03.md"]);
  git(root, ["commit", "-q", "-m", "base の作業ログ"]);
  const failureName = `work/hook-events/${"x".repeat(128)}-failure.json`;
  let denyName = null, denyContent = null;
  const mock = mockProvider(root, {
    implementer: async ({ options }) => {
      denyName = `work/hook-events/${options.env.HARNESS_DRIVE_ID}-deny-20261104T000000Z-1.json`;
      denyContent = JSON.stringify({ schemaVersion: 1, driveId: options.env.HARNESS_DRIVE_ID, task: "APP-01", tool: "Bash", reason: "git push は止める", observedAt: "2026-11-04T00:00:00Z" }, null, 2);
      await put(options.cwd, denyName, denyContent);
      await put(options.cwd, failureName, { schemaVersion: 1, tool: "Bash", error: "失敗の記録" });
      await put(options.cwd, "work/log/2026-11-03.md", "base の作業ログ\nworktree で足した行\n");
      await put(options.cwd, "work/log/2026-11-04.md", "worktree の新しい作業ログ\n");
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.report.reason.code, "hook-deny", JSON.stringify(result.report));
  // 証拠の path に /worktree/ が無く、長さは「work/evidence/drive/ + slug + / + <TASK>-<n> + / + 32 文字」以下
  const tracked = git(root, ["ls-files", "work/evidence/drive"]).stdout.split("\n").filter(Boolean);
  assert.ok(tracked.length > 0, "証拠は commit されている");
  const limit = "work/evidence/drive/".length + "s-1".length + 1 + "APP-01-1".length + 1 + 32;
  for (const path of tracked) {
    assert.ok(!path.includes("/worktree/"), path);
    assert.ok(path.length <= limit, `${path}（${path.length} > ${limit}）`);
  }
  assert.ok(tracked.includes("work/evidence/drive/s-1/APP-01-1/worktree-records.json"), tracked.join("\n"));
  // 元の path と中身がすべて入っている（未追跡と追跡済みの両方）
  const records = await readJson(join(root, "work/evidence/drive/s-1/APP-01-1/worktree-records.json"));
  assert.equal(records.schemaVersion, 1);
  assert.match(records.base, /^[0-9a-f]{40}$/);
  const byPath = new Map(records.files.map((file) => [file.path, file]));
  const expected = {
    [denyName]: denyContent,
    [failureName]: JSON.stringify({ schemaVersion: 1, tool: "Bash", error: "失敗の記録" }, null, 2),
    "work/log/2026-11-03.md": "base の作業ログ\nworktree で足した行\n",
    "work/log/2026-11-04.md": "worktree の新しい作業ログ\n",
  };
  for (const [path, content] of Object.entries(expected)) {
    const file = byPath.get(path);
    assert.ok(file, `${path} が入っている`);
    assert.equal(file.content, content, path);
    assert.equal(file.size, Buffer.byteLength(file.content), path);
  }
  assert.match(byPath.get(denyName).content, /git push は止める/);
  assert.deepEqual(records.files.map((file) => file.path), [...records.files.map((file) => file.path)].sort(), "files は path の順");
});

test("longPathProblems は worktree に置いた絶対 path が上限を超えるものだけを長い順に返す", () => {
  const root = resolve(temporaryBase, "project");
  const worktree = "tmp/worktrees/APP-01";
  const prefix = resolve(root, worktree, "a").length - 1; // 区切りを含む worktree の部分の長さ
  const ok = "a".repeat(259 - prefix);
  const over = "b".repeat(260 - prefix);
  const longer = `c/${"c".repeat(262 - prefix - 2)}`;
  const problems = longPathProblems({ root, worktree, paths: [ok, over, longer] });
  assert.deepEqual(problems.map((problem) => problem.path), [longer, over]);
  assert.deepEqual(problems.map((problem) => problem.length), [262, 260]);
  assert.deepEqual(problems.map((problem) => problem.over), [[{ kind: "file", length: 262, limit: 259 }], [{ kind: "file", length: 260, limit: 259 }]]);
  assert.deepEqual(longPathProblems({ root, worktree, paths: [ok, over], limit: 260 }), []);
  assert.deepEqual(longPathProblems({ root, worktree, paths: [] }), []);
});

test("longPathProblems は親フォルダーの絶対 path が 247 文字（ファイルの上限 − 12）を超えると、ファイルが 259 文字以内でも返す", () => {
  const root = resolve(temporaryBase, "project");
  const worktree = "tmp/worktrees/APP-01";
  const prefix = resolve(root, worktree).length + 1; // worktree の絶対 path と区切り
  const folderAt = (length) => "h".repeat(length - prefix); // 親フォルダーの絶対 path がちょうど length 文字になる木の中のフォルダー
  const atLimit = `${folderAt(247)}/f.txt`; // フォルダー 247・ファイル 253 → 通る
  const overByOne = `${folderAt(248)}/f.txt`; // フォルダー 248・ファイル 254 → 止まる（実機ではファイル 255 文字でも失敗した）
  assert.equal(resolve(root, worktree, atLimit).length, 253);
  assert.equal(dirname(resolve(root, worktree, overByOne)).length, 248);
  const problems = longPathProblems({ root, worktree, paths: [atLimit, overByOne] });
  assert.deepEqual(problems, [{ path: overByOne, length: 254, folderLength: 248, over: [{ kind: "folder", length: 248, limit: 247 }] }]);
  // ファイルの境界は変わらない: 親フォルダーが短ければファイル 259 は通り、260 は止まる
  const shortFolder = `${folderAt(200)}/`;
  const file259 = `${shortFolder}${"i".repeat(259 - 201)}`;
  const file260 = `${shortFolder}${"j".repeat(260 - 201)}`;
  assert.deepEqual(longPathProblems({ root, worktree, paths: [file259, file260] }).map((problem) => [problem.path, problem.over.map((item) => item.kind)]), [[file260, ["file"]]]);
  // 両方超えると over に両方を入れ、超えた幅の大きい順に並べる
  const both = `${folderAt(250)}/${"k".repeat(260 - 251)}`;
  const mixed = longPathProblems({ root, worktree, paths: [file260, both, overByOne] });
  assert.deepEqual(mixed.map((problem) => problem.path), [both, file260, overByOne]);
  assert.deepEqual(mixed[0].over, [{ kind: "file", length: 260, limit: 259 }, { kind: "folder", length: 250, limit: 247 }]);
  // 試験用に上限を下げると、フォルダーの上限も同じ差（12）で下がる
  assert.deepEqual(longPathProblems({ root, worktree, paths: [atLimit], limit: 258 }).map((problem) => problem.over), [[{ kind: "folder", length: 247, limit: 246 }]]);
});

test("Windows で core.longpaths が無く、依頼の枝に worktree で 259 文字を超える path があると、worktree を作らず prerequisite で止まる", async (t) => {
  const root = await fixture(t);
  const worktreeRoot = resolve(root, "tmp/worktrees/APP-01");
  // worktree の中で 265 文字になる path を、深いフォルダーを重ねて作る（本線では 22 文字ほど短く、checkout できる）
  const segments = [];
  let remaining = 265 - worktreeRoot.length - 1 - "long.txt".length; // フォルダーの部分（末尾の / を含む）に使う文字数
  while (remaining > 60) { segments.push("d".repeat(40)); remaining -= 41; }
  segments.push("e".repeat(remaining - 1));
  const deep = [...segments, "long.txt"].join("/");
  assert.equal(resolve(worktreeRoot, deep).length, 265);
  await put(root, deep, "深いファイル\n");
  git(root, ["add", "--", deep]);
  git(root, ["commit", "-q", "-m", "深い path"]);
  const mock = mockProvider(root);
  const result = await drive(root, mock, {}, { platform: "win32" });
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "prerequisite");
  assert.ok(result.report.reason.text.includes(deep), result.report.reason.text);
  assert.match(result.report.reason.text, /265 文字/);
  assert.match(result.report.reason.text, /core\.longpaths true/);
  assert.equal(mock.calls.length, 0, "provider を起こさない");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), false, "worktree を作らない");
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "", "枝も作らない");
  assert.equal(await taskStatus(root, "APP-01"), "running", "task は running のまま（予算の停止と同じ。打ち直すと続きから選ばれる）");
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("駆動役の停止（prerequisite）"));
  assert.ok(session.includes("あなたの番: 停止理由の前提（承認・審判・git の状態・task・Windows の path の長さ）を整えてから、同じ drive を打ち直す"), "next は前提を整える案内");
  assert.equal(session.includes("tmp/worktrees/APP-01・drive/APP-01"), false, "worktree を作っていないので、next に worktree と枝の片付けの案内を付けない");
  assert.match(result.report.reason.text, /ファイルの絶対 path で 265 文字、上限 259/);
});

test("上限を下げた同じ判定で、win32 で core.longpaths が無いと止まり、core.longpaths true か linux なら止まらず worktree を作る", async (t) => {
  // 実際に checkout できる深さに収め、上限（pathLimit）をその path の長さ - 1 に下げる。OS と git の long path の対応に頼らない。
  const root = await fixture(t);
  const deep = `${"f".repeat(40)}/${"g".repeat(40)}/longest-file.txt`;
  await put(root, deep, "深いファイル\n");
  git(root, ["add", "--", deep]);
  git(root, ["commit", "-q", "-m", "深い path"]);
  const tree = git(root, ["ls-tree", "-r", "--name-only", "feature/x"]).stdout.split("\n").filter(Boolean);
  assert.ok(tree.every((path) => path === deep || path.length < deep.length), "試験の前提: deep が木の中で一番長い");
  const pathLimit = resolve(root, "tmp/worktrees/APP-01", deep).length - 1;
  // win32・core.longpaths なし → 止まる
  const blocked = mockProvider(root);
  const stopped = await drive(root, blocked, { once: true }, { platform: "win32", pathLimit });
  assert.equal(stopped.report.reason.code, "prerequisite", JSON.stringify(stopped.report));
  assert.ok(stopped.report.reason.text.includes(deep), stopped.report.reason.text);
  assert.equal(blocked.calls.length, 0);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), false);
  // win32・core.longpaths true → 止まらず worktree を作り、APP-01 を done まで進める
  git(root, ["config", "core.longpaths", "true"]);
  const allowed = mockProvider(root);
  const passed = await drive(root, allowed, { once: true }, { platform: "win32", pathLimit });
  assert.equal(passed.report.reason.code, "once", JSON.stringify(passed.report));
  assert.ok((await events(root)).some((entry) => entry.event === "worktree" && entry.task === "APP-01"), "worktree を作った");
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.ok(allowed.calls.length > 0);
  // linux（core.longpaths を外す）→ 判定しないので止まらず、APP-02 の worktree を作る
  git(root, ["config", "--unset", "core.longpaths"]);
  const linux = mockProvider(root);
  const other = await drive(root, linux, { once: true }, { platform: "linux", pathLimit });
  assert.equal(other.report.reason.code, "once", JSON.stringify(other.report));
  assert.ok((await events(root)).some((entry) => entry.event === "worktree" && entry.task === "APP-02"), "worktree を作った");
  assert.equal(await taskStatus(root, "APP-02"), "done");
});

test("本線と task の枝で同じファイルを別の内容にすると merge-conflict で止まり、merge を戻して task を blocked にする", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await implementDefault(call);
      await put(root, "app-01.txt", "本線の別の内容\n");
      git(root, ["add", "app-01.txt"]);
      git(root, ["commit", "-q", "-m", "main side", "--", "app-01.txt"]);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "merge-conflict");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal(await readFile(join(root, "app-01.txt"), "utf8"), "本線の別の内容\n");
  const status = git(root, ["status", "--porcelain"]).stdout;
  assert.ok(!/^(?:UU|AA|DU|UD) /m.test(status), status);
  assert.equal(existsSync(join(root, ".git/MERGE_HEAD")), false);
});

test("task の枝が凍結したファイル（審判の検査ファイル）を変えると frozen-changed で止まる", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await implementDefault(call);
      await put(call.options.cwd, "tests/ac-01.test.mjs", "// 書き換えた検査\n");
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "frozen-changed");
  assert.match(result.report.reason.text, /tests\/ac-01\.test\.mjs/);
  assert.equal(await readFile(join(root, "tests/ac-01.test.mjs"), "utf8"), "// 案件のテスト ac-01\n", "依頼の枝には入らない");
});

test("implementer の実行中に本線の要件か凍結した検査ファイルが変わると、審判が stale / drift で verdict-stale・終了 1 で止まり、task は blocked にしない", async (t) => {
  for (const [label, path, content, status] of [
    ["要件（stale）", "docs/product/requirements/demo.md", `${REQUIREMENT}- AC-03: 実行中に足した条件\n`, "stale"],
    ["凍結した検査ファイル（drift）", "tests/ac-01.test.mjs", "// 本線で書き換えた検査\n", "drift"],
  ]) {
    const root = await fixture(t);
    const baseline = (await readJson(join(root, "work/verdict/S-1.json"))).items[0].result; // --expect-fail の結果
    const mock = mockProvider(root, {
      implementer: async (call) => {
        await implementDefault(call);
        await put(root, path, content);
      },
    });
    const result = await drive(root, mock);
    assert.equal(result.exitCode, 1, `${label}: ${JSON.stringify(result.report)}`);
    assert.equal(result.report.reason.code, "verdict-stale", label);
    assert.match(result.report.reason.text, new RegExp(`審判が古くなっています（${status}）`), label);
    assert.equal(await taskStatus(root, "APP-01"), "running", `${label}: task の責任ではないので blocked にしない`);
    assert.equal(mock.calls.length, 1, `${label}: 再試行しない`);
    const verdictEvent = (await events(root)).find((entry) => entry.event === "verdict");
    assert.equal(verdictEvent.exitCode, 2, label);
    assert.equal(verdictEvent.status, status, label);
    assert.deepEqual((await readJson(join(root, "work/verdict/S-1.json"))).items[0].result, baseline, `${label}: result は書かない（--expect-fail の結果のまま）`);
    assert.equal(git(root, ["show", "feature/x:app-01.txt"], { allowFail: true }).status === 0, false, `${label}: merge しない`);
  }
});

test("回帰（done 済み task の AC を worktree で回す）が fail なら今の task の fail として同じ worktree で再試行し、prompt に「回帰（done 済みの X）」が入る", async (t) => {
  const root = await fixture(t);
  let regressed = false;
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await implementDefault(call);
      if (call.task !== "APP-02") return;
      if (!regressed) {
        // 1 回目: APP-01 の実装を消す（APP-02 の審判は通るが、APP-01 の AC が退行する）
        regressed = true;
        await rm(join(call.options.cwd, "app-01.txt"));
      } else {
        await writeFile(join(call.options.cwd, "app-01.txt"), await readFile(join(root, "app-01.txt")));
      }
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-01/implementer", "APP-01/reviewer", "APP-02/implementer", "APP-02/implementer", "APP-02/reviewer"]);
  const retry = (await events(root)).find((entry) => entry.event === "retry");
  assert.equal(retry.task, "APP-02");
  assert.equal(retry.cause, "regression");
  const prompt = await readFile(join(root, "work/evidence/drive/s-1/APP-02-2/implementer.prompt.md"), "utf8");
  assert.ok(prompt.includes("回帰（done 済みの APP-01）で fail: AC-01"), prompt);
  assert.ok(prompt.includes("fail の受入条件: AC-01"), prompt);
  assert.ok(prompt.includes("終了コード 1"), prompt);
  assert.match(git(root, ["show", "feature/x:app-01.txt"]).stdout, /実装 APP-01/, "退行した実装は依頼の枝に入らない");
});

test("merge の後に本線で回し直した審判が fail なら、再試行せず post-merge-verdict・終了 1 で止まり、task を blocked にする", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await implementDefault(call);
      await put(root, "phase-f.flag", "本線だけ落とす\n"); // worktree の審判は通り、本線の審判だけが落ちる
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "post-merge-verdict");
  assert.match(result.report.reason.text, /本線の審判（task APP-01）が合格しません。fail: AC-01/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer"], "reviewer を起こさない");
  const confirmation = (await events(root)).find((entry) => entry.event === "post-merge-verdict");
  assert.deepEqual([confirmation.target, confirmation.status, confirmation.exitCode, confirmation.failed], ["APP-01", "fail", 1, ["AC-01"]]);
  const result01 = (await readJson(join(root, "work/verdict/S-1.json"))).items[0].result;
  assert.equal(result01.status, "fail");
  assert.equal(result01.cwd, undefined, "本線の結果が残る");
  assert.match(git(root, ["show", "feature/x:app-01.txt"]).stdout, /実装 APP-01/, "merge は済んでいる");
  assert.equal(git(root, ["status", "--porcelain", "--", "work"]).stdout.trim(), "", "記録は commit 済み");
  const saved = await state(root);
  assert.equal(saved.tasks["APP-01"].lastResult, "post-merge-verdict");
  const schema = await readJson(join(repository, "harness/schemas/drive.schema.json"));
  assert.deepEqual(validateSchema(schema, saved), []);
});

test("想定外の失敗（implementer が worktree を消して git が失敗）は状態に reason.code error を残して例外を返す（CLI は終了 2）", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async ({ options }) => { await rm(options.cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); },
  });
  // 枝を整える最初の git（reset --soft）が失敗する。
  await assert.rejects(drive(root, mock), /git reset -q --soft .* が失敗しました/);
  const saved = await state(root);
  assert.equal(saved.status, "stopped");
  assert.equal(saved.reason.code, "error");
  assert.match(saved.reason.text, /git reset/);
  const stop = (await events(root)).filter((entry) => entry.event === "stop").at(-1);
  assert.equal(stop.reason.code, "error");
  const schema = await readJson(join(repository, "harness/schemas/drive.schema.json"));
  assert.deepEqual(validateSchema(schema, saved), []);
  assert.equal(existsSync(join(root, "work/drive/S-1.json.lock")), false, "lock は残さない");
});

test("進められる task が無ければ nothing-runnable で止まる", async (t) => {
  const root = await fixture(t);
  let task = (await taskRecords(root)).find((record) => record.id === "APP-01");
  task = await updateTask(root, { id: "APP-01", status: "ready", expected_revision: task.revision, summary: "ready" });
  await updateTask(root, { id: "APP-01", status: "blocked", expected_revision: task.revision, summary: "人が止めた" });
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "nothing-runnable");
  assert.match(result.report.reason.text, /APP-01（blocked）/);
  assert.equal(mock.calls.length, 0);
});

// lock の解放のたびに引継ぎ用の lock（`<path>.lock.takeover`）が一瞬できる。並行に動く処理のものが見えても、記録の commit に入れない。
test("記録の commit は、work/ の下の引継ぎ用の lock（*.lock.takeover）を lock・一時ファイルと同じく含めない", async (t) => {
  const root = await fixture(t);
  let task = (await taskRecords(root)).find((record) => record.id === "APP-01");
  task = await updateTask(root, { id: "APP-01", status: "ready", expected_revision: task.revision, summary: "ready" });
  await updateTask(root, { id: "APP-01", status: "blocked", expected_revision: task.revision, summary: "人が止めた" });
  // 並行に動く別の処理が、今まさに持っている lock・引継ぎ用の lock・書き込みの途中の一時ファイル。
  // 古い引継ぎ用の lock の削除の間だけできる固定名の lock（`<path>.lock.takeover.lock`）も含めない（`*.lock` で除く）。
  const stray = ["work/drive/other.jsonl.lock", "work/drive/other.jsonl.lock.takeover", "work/drive/other.jsonl.lock.takeover.lock", "work/drive/other.jsonl.tmp-1-x"];
  for (const path of stray) await put(root, path, "");
  const result = await drive(root, mockProvider(root));
  assert.equal(result.report.reason.code, "nothing-runnable");
  const committed = git(root, ["ls-files", "--", "work/drive"]).stdout.split("\n").filter(Boolean);
  assert.ok(committed.includes("work/drive/S-1.json"), `停止の記録は commit した: ${committed.join(" ")}`);
  assert.deepEqual(committed.filter((path) => stray.includes(path)), [], "lock・引継ぎ用の lock・一時ファイルは commit しない");
});

// ---- 局面 F ------------------------------------------------------------------------

test("局面 F の審判（全件、本線）が fail なら phase-f-verdict で止まる", async (t) => {
  const root = await fixture(t);
  // 落とすための目印のファイルは git が ignore するものにする（reviewer が work/ の外を変えると reviewer-modified で止まるため）。
  await writeFile(join(root, ".git/info/exclude"), `${await readFile(join(root, ".git/info/exclude"), "utf8")}/phase-f.flag\n`);
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      const output = await reviewPass(call);
      // reviewer の cwd は review worktree（本線に入らない）なので、局面 F（本線）を落とす目印は本線に置く。
      if (call.task === "APP-02") await put(root, "phase-f.flag", "局面 F だけ落とす\n");
      return output;
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "phase-f-verdict");
  assert.match(result.report.reason.text, /AC-01/);
  assert.equal(await taskStatus(root, "APP-02"), "done");
  assert.ok((await events(root)).some((entry) => entry.event === "phase-f"));
});

test("統合契約を持つ task は、局面 F で統合契約に合格すれば awaiting-human・終了 0（統合契約 1 件 合格）", async (t) => {
  const root = await fixture(t, { integration: true });
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  const receipt = await readJson(join(root, "work/reviews/APP-01.drive-1-r1.task-receipt.json"));
  assert.ok(Object.hasOwn(receipt.artifactHashes, INTEGRATION_PATH), "受領証が統合契約を結ぶ");
  const pass = (await events(root)).find((entry) => entry.event === "phase-f" && entry.step === "pass");
  assert.equal(pass.integration, "統合契約 1 件 合格");
  assert.match(await readFile(join(root, "work/sessions/S-1.md"), "utf8"), /統合契約 1 件 合格/);
});

test("局面 F で統合契約が合格しなければ phase-f-integration・終了 1 で止まる", async (t) => {
  const root = await fixture(t, { integration: true });
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      const output = await reviewPass(call);
      // APP-01 が done になった後（APP-02 の確認中）に統合契約の証拠を変える。APP-02 は APP-01 に依存しないので局面 F まで進む。
      if (call.task === "APP-02") await put(root, INTEGRATION_EVIDENCE, "後で変わった統合結果\n");
      return output;
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "phase-f-integration");
  assert.match(result.report.reason.text, new RegExp(`task APP-01 の統合契約 ${INTEGRATION_PATH.replaceAll(".", "\\.")} が合格しません`));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.equal(await taskStatus(root, "APP-02"), "done");
  assert.equal((await state(root)).status, "stopped");
});

// ---- 選択・dry-run・vscode・help ------------------------------------------------------

test("依存が未完の task を選ばず、依存が全部 done の task を ID 順に 1 つ選ぶ", () => {
  const record = (id, status, depends_on = [], session = "S-1") => ({ id, status, depends_on, session });
  assert.equal(selectTask([record("B-01", "planned", ["A-01"]), record("A-01", "ready")], "S-1").id, "A-01");
  assert.equal(selectTask([record("B-01", "planned", ["A-01"]), record("A-01", "blocked")], "S-1"), null);
  assert.equal(selectTask([record("C-01", "planned"), record("B-01", "planned", ["A-01"]), record("A-01", "done")], "S-1").id, "B-01");
  assert.equal(selectTask([record("A-01", "planned", [], "S-2")], "S-1"), null, "別の作業記録の task は選ばない");
  assert.equal(selectTask([record("A-01", "planned"), record("B-01", "running")], "S-1").id, "B-01", "前回の drive が残した running を先に");
});

test("--dry-run は次の task と起動引数を出して何も書かない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root);
  const before = git(root, ["status", "--porcelain", "--untracked-files=all", "--ignored"]).stdout;
  const result = await runDriveCommand(root, ["--session", "S-1", "--max-usd", "1", "--dry-run"], { run: mock.run, detect });
  assert.equal(result.exitCode, 0, result.text);
  assert.equal(result.report.next, "APP-01");
  assert.equal(result.report.worktree, "tmp/worktrees/APP-01");
  assert.ok(result.report.launch.includes("--max-budget-usd"));
  assert.deepEqual(JSON.parse(result.text), result.report);
  assert.equal(mock.calls.length, 0);
  assert.equal(existsSync(join(root, "work/drive")), false);
  assert.equal(git(root, ["status", "--porcelain", "--untracked-files=all", "--ignored"]).stdout, before);
});

test("--dry-run も本番と同じ path の長さの判定をし、win32・core.longpaths なしで親フォルダーが上限を超えると prerequisite で止まって何も書かない", async (t) => {
  const root = await fixture(t);
  // 親フォルダーだけが上限を超える形にする: ファイル名を短くし、pathLimit を「親フォルダーの長さ + 11」に下げる（フォルダーの上限 = pathLimit − 12 = 親フォルダーの長さ − 1）。
  const deep = `${"p".repeat(40)}/${"q".repeat(40)}/${"r".repeat(40)}/a.txt`;
  await put(root, deep, "深いファイル\n");
  git(root, ["add", "--", deep]);
  git(root, ["commit", "-q", "-m", "深いフォルダー"]);
  const folderLength = dirname(resolve(root, "tmp/worktrees/APP-01", deep)).length;
  const pathLimit = folderLength + 11;
  const tree = git(root, ["ls-tree", "-r", "--name-only", "feature/x"]).stdout.split("\n").filter(Boolean);
  const expected = longPathProblems({ root, worktree: "tmp/worktrees/APP-01", paths: tree, limit: pathLimit });
  assert.deepEqual(expected.map((problem) => [problem.path, problem.over.map((item) => item.kind)]), [[deep, ["folder"]]], "試験の前提: 親フォルダーだけが超える path は deep だけ");
  const mock = mockProvider(root);
  const before = git(root, ["status", "--porcelain", "--untracked-files=all", "--ignored"]).stdout;
  const stopped = await runDrive(root, { session: "S-1", maxUsd: 1, dryRun: true }, { run: mock.run, detect, platform: "win32", pathLimit });
  assert.equal(stopped.exitCode, 1, JSON.stringify(stopped.report));
  assert.equal(stopped.report.status, "dry-run");
  assert.equal(stopped.report.ok, false);
  assert.equal(stopped.report.reason.code, "prerequisite");
  assert.ok(stopped.report.reason.text.includes(deep), stopped.report.reason.text);
  assert.ok(stopped.report.reason.text.includes(`親フォルダーの絶対 path で ${folderLength} 文字、上限 ${pathLimit - 12}`), stopped.report.reason.text);
  assert.equal(mock.calls.length, 0);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), false);
  assert.equal(existsSync(join(root, "work/drive")), false);
  assert.equal(git(root, ["status", "--porcelain", "--untracked-files=all", "--ignored"]).stdout, before, "dry-run は何も書かない");
  // win32 以外では判定しないので、同じ上限でも次の task を出す
  const other = await runDrive(root, { session: "S-1", maxUsd: 1, dryRun: true }, { run: mock.run, detect, platform: "linux", pathLimit });
  assert.equal(other.exitCode, 0, JSON.stringify(other.report));
  assert.equal(other.report.next, "APP-01");
});

test("--provider vscode は worktree と prompt を用意して vscode-handoff で止まり、provider を起こさない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root);
  const result = await runDrive(root, { session: "S-1", provider: "vscode" }, { run: mock.run });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "vscode-handoff");
  assert.equal(mock.calls.length, 0);
  assert.ok(existsSync(join(root, "tmp/worktrees/APP-01/.harness/runtime/drive/APP-01-1.implementer.prompt.md")));
  assert.equal(await taskStatus(root, "APP-01"), "running");
  assert.match(await readFile(join(root, "work/sessions/S-1.md"), "utf8"), /VS Code の Agents window/);
});

test("CLI の引数の誤りは例外（終了 2）、help の行は固定の形", async (t) => {
  const root = await fixture(t);
  await assert.rejects(runDriveCommand(root, []), /使い方: drive --session ID/);
  await assert.rejects(runDriveCommand(root, ["--session", "S-1", "--bogus"]), /--bogus は使えません/);
  await assert.rejects(runDriveCommand(root, ["--session", "S-1", "--max-iterations", "33", "--dry-run"]), /32 以下/);
  await assert.rejects(runDriveCommand(root, ["--session", "S-1", "--provider", "codex", "--dry-run"]), (error) => error.code === "provider-invalid");
  const cli = spawnSync(node, [join(root, "tools", "harness.mjs"), "drive", "--session", "S-1", "--provider", "vscode", "--dry-run"], { cwd: root, encoding: "utf8", env: process.env, timeout: 60_000 });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).status, "dry-run");
  const bad = spawnSync(node, [join(root, "tools", "harness.mjs"), "drive", "--session"], { cwd: root, encoding: "utf8", env: process.env, timeout: 60_000 });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^駆動役: /);
  const harness = await readFile(join(repository, "tools", "harness.mjs"), "utf8");
  assert.ok(harness.split("\n").includes(`  ${DRIVE_USAGE}`), "help の drive 行");
  assert.match(harness, /^ {2}verdict run --session ID \[--task ID\] \[--ac AC-01\] \[--expect-fail\] \[--cwd DIR\]/m);
});

test("設計の見出し: 直下の本文に task ID か AC を含む見出しだけを選ぶ（全体の見出し・重複する見出しは選ばない）", () => {
  assert.deepEqual(designHeadings(ARCHITECTURE, ["APP-01", "AC-01"]), ["保存（APP-01）"]);
  assert.deepEqual(designHeadings(ARCHITECTURE, ["APP-02", "AC-02"]), ["日別の集計"]);
  assert.deepEqual(designHeadings(ARCHITECTURE, ["APP-09", "AC-09"]), []);
  assert.deepEqual(designHeadings("# A\n## X\nAC-010\n## Y\nAC-01\n## Y\nAC-01\n```\n## Z\nAC-01\n```\n", ["AC-01"]), []);
});

test("設計の見出し: 変更の履歴・質問台帳の節は（その下の小見出しも）選ばない。ID が履歴の行にだけある設計書は空になる（design-heading-missing）", () => {
  const history = [
    "## 変更の履歴",
    "",
    "| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |",
    "|---|---|---|---|",
    "| 2026-11-01 | 保存を追加 | 利用者の依頼 | AC-03, T-001 |",
    "",
    "### 補足",
    "",
    "AC-03 と T-001 の経緯。",
    "",
  ].join("\n");
  const ledger = "## 確認済みの回答 — 正本の質問台帳\n\n| 質問 | 回答 | 関連ID |\n|---|---|---|\n| 保存先は | Delta | AC-03 |\n";
  const onlyHistory = `---\ndoc_format: 2\n---\n# 設計\n\n## 構成\n\nアプリと Delta テーブル。\n\n${history}\n${ledger}`;
  assert.deepEqual(designHeadings(onlyHistory, ["T-001", "AC-03"]), []);
  const withBody = `---\ndoc_format: 2\n---\n# 設計\n\n## 構成\n\nアプリと Delta テーブル。\n\n## 保存\n\nAC-03 の保存は Delta へ書く。\n\n${history}\n${ledger}`;
  assert.deepEqual(designHeadings(withBody, ["T-001", "AC-03"]), ["保存"]);
  // 3 階層の同名の見出しは外さない（外すのは 2 階層の節だけ）。
  assert.deepEqual(designHeadings("# 設計\n## 機能\n### 変更の履歴\nAC-03 の設計。\n", ["AC-03"]), ["変更の履歴"]);
});

// ---- 見出しの前提検査・設計書の凍結・merge 済みの再開・成果物の積み上げ ----------------

// work/reviews/ と work/evidence/drive/ の全ファイルの中身（path → sha256）。再開で既存のファイルを上書きしないことを確かめる。
async function recordFiles(root) {
  const files = new Map();
  for (const directory of ["work/reviews", "work/evidence/drive"]) {
    if (!existsSync(join(root, directory))) continue;
    for (const name of await readdir(join(root, directory), { recursive: true })) {
      const path = `${directory}/${String(name).replaceAll("\\", "/")}`;
      try { files.set(path, sha256(await readFile(join(root, path)))); } catch { /* ディレクトリ */ }
    }
  }
  return files;
}
function assertKept(before, after, label) {
  assert.ok(before.size > 0, `${label}: 前の起動の記録がある`);
  for (const [path, hash] of before) assert.equal(after.get(path), hash, `${label}: ${path} を上書き・削除しない`);
}

test("終わっていない task の設計書に task ID・AC を含む見出しが無いと、provider を起こさず worktree も作らず design-heading-missing・終了 1 で止まり、該当する task と AC を全部並べる", async (t) => {
  const root = await fixture(t);
  await put(root, "docs/product/architecture/demo.md", "# 設計\n\n全体の説明。\n\n## 運用\n\nどの task も触れない節。\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "設計書から task の節を外す"]);
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "design-heading-missing");
  for (const text of ["APP-01", "AC-01", "APP-02", "AC-02", "docs/product/architecture/demo.md"]) assert.ok(result.report.reason.text.includes(text), `${text}: ${result.report.reason.text}`);
  assert.deepEqual(mock.calls, [], "provider を 1 回も起こさない");
  assert.equal(existsSync(join(root, "tmp/worktrees")), false, "worktree を作らない");
  assert.equal(await taskStatus(root, "APP-01"), "planned");
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("人が設計書の節に task ID か AC を書いて commit してから"), "次にやることの主語は人");
  // --dry-run も同じ理由で止まる
  const dry = await runDrive(root, { session: "S-1", maxUsd: 1, dryRun: true }, { run: mock.run, detect });
  assert.equal(dry.exitCode, 1);
  assert.equal(dry.report.reason.code, "design-heading-missing");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("implementer が task の設計書を変えると merge の前に frozen-changed で止まり、依頼の枝に実装も設計書の変更も入らない", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await put(call.options.cwd, "docs/product/architecture/demo.md", `${ARCHITECTURE}\n## 実装役が足した節\n\nAPP-01 の補足。\n`);
      await implementDefault(call); // APP-01 は git add -A と commit
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "frozen-changed");
  assert.match(result.report.reason.text, /docs\/product\/architecture\/demo\.md/);
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer"]);
  assert.equal(git(root, ["show", "feature/x:app-01.txt"], { allowFail: true }).status === 0, false, "merge しない");
  assert.equal(git(root, ["show", "feature/x:docs/product/architecture/demo.md"]).stdout, ARCHITECTURE, "依頼の枝の設計書は変わらない");
  assert.equal((await events(root)).filter((entry) => entry.event === "merge").length, 0);
  const prompt = await readFile(join(root, "work/evidence/drive/s-1/APP-01-1/implementer.prompt.md"), "utf8");
  assert.ok(prompt.includes("設計書（docs/product/architecture/demo.md）を変えない。足りなければ変えずに止まり"), prompt);
});

test("reviewer の fail で implementer をやり直し、2 回目が 1 回目のファイルの一部を変えない時、2 回目の review の artifactHashes に 1 回目に merge したファイルが入り、2 回目に消したファイルは入らない", async (t) => {
  const root = await fixture(t);
  let reviews = 0;
  const mock = mockProvider(root, {
    implementer: async (call) => {
      if (!existsSync(join(call.options.cwd, "app-01-helper.txt"))) {
        await put(call.options.cwd, "app-01-helper.txt", "1 回目の補助\n");
        await put(call.options.cwd, "app-01-old.txt", "2 回目で消す\n");
      } else {
        await rm(join(call.options.cwd, "app-01-old.txt"));
      }
      await implementDefault(call); // app-01.txt を書き（毎回中身が変わる）、git add -A と commit
    },
    reviewer: async (call) => reviewOutput(call, ++reviews === 1 ? "fail" : "pass"),
  });
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer", "reviewer", "implementer", "reviewer"]);
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const first = await readJson(join(root, "work/reviews/APP-01.drive-1-r1.review.json"));
  assert.deepEqual(Object.keys(first.artifactHashes).sort(), ["app-01-helper.txt", "app-01-old.txt", "app-01.txt", "work/verdict/S-1.json"]);
  const second = await readJson(join(root, "work/reviews/APP-01.drive-2-r1.review.json"));
  const keys = Object.keys(second.artifactHashes).sort();
  assert.ok(keys.includes("app-01-helper.txt"), `2 回目に変えなかった 1 回目のファイルが入る: ${keys}`);
  assert.ok(keys.includes("app-01.txt"), keys.join(","));
  assert.ok(!keys.includes("app-01-old.txt"), "2 回目に消したファイルは入らない");
  assert.ok(existsSync(join(root, "work/reviews/APP-01.drive-2-r1.task-receipt.json")));
  const saved = await state(root);
  assert.deepEqual(saved.tasks["APP-01"].artifacts, ["app-01-helper.txt", "app-01-old.txt", "app-01.txt"], "状態には merge ごとの和（消したものも）を残し、review は HEAD にあるものだけ");
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

test("reviewer の provider-exit で merge 済みのまま止まると drive が worktree と枝を消し、打ち直しは implementer を起こさず本線の審判と独立レビューから done にし、既存の記録を上書きしない", async (t) => {
  const root = await fixture(t);
  const failing = mockProvider(root, { reviewer: async () => ({ status: 3, stderr: "reviewer が落ちた" }) });
  const stopped = await drive(root, failing);
  assert.equal(stopped.exitCode, 1, JSON.stringify(stopped.report));
  assert.equal(stopped.report.reason.code, "provider-exit");
  assert.deepEqual(failing.calls.map((call) => call.role), ["implementer", "reviewer"]);
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), false, "drive が worktree を片付けた");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false, "drive が review worktree を片付けた");
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "", "drive が枝を片付けた");
  assert.equal(await taskStatus(root, "APP-01"), "verifying");
  const first = await state(root);
  assert.equal(first.tasks["APP-01"].merged.attempt, 1);
  assert.deepEqual(first.tasks["APP-01"].artifacts, ["app-01.txt"]);
  assert.deepEqual(validateSchema(await driveSchema(), first), []);
  assert.ok((await readFile(join(root, "work/sessions/S-1.md"), "utf8")).includes("本線の審判と独立レビューから再開する（実装は merge 済み。worktree と drive/ の枝は drive が片付けた）"));
  assert.equal(git(root, ["status", "--porcelain", "--", "work"]).stdout.trim(), "", "記録は commit 済み");
  const before = await recordFiles(root);
  const mock = mockProvider(root);
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-01/reviewer"], "implementer を起こさない");
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const names = (await events(root)).map((entry) => entry.event);
  assert.ok(names.includes("resume"));
  assert.equal(mock.calls[0].options.env.HARNESS_DRIVE_REVIEW, "work/reviews/APP-01.drive-1-r2.review.json", "レビューの回は前回の続き");
  const review = await readJson(join(root, "work/reviews/APP-01.drive-1-r2.review.json"));
  assert.ok(Object.hasOwn(review.artifactHashes, "app-01.txt"), "1 回目の成果物が入る");
  assert.ok(existsSync(join(root, "work/reviews/APP-01.drive-1-r2.task-receipt.json")));
  // 再開は review worktree を作り直し、その中で reviewer を起こす
  assert.equal(mock.calls[0].options.cwd, join(root, "tmp", "worktrees", "APP-01.review"));
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01.review")), false);
  assertKept(before, await recordFiles(root), "provider-exit からの再開");
  const saved = await state(root);
  assert.equal(saved.tasks["APP-01"].totalAttempts, 1);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

test("post-merge-verdict で止まると drive が worktree と枝を消し、人が直して ready に戻した後の打ち直しは implementer を起こさず done にし、既存の記録を上書きしない", async (t) => {
  const root = await fixture(t);
  const failing = mockProvider(root, {
    implementer: async (call) => {
      await implementDefault(call);
      await put(root, "phase-f.flag", "本線だけ落とす\n");
    },
  });
  const stopped = await drive(root, failing);
  assert.equal(stopped.exitCode, 1, JSON.stringify(stopped.report));
  assert.equal(stopped.report.reason.code, "post-merge-verdict");
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-01")), false, "drive が worktree を片付けた");
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "", "squash の枝も片付けた");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
  // 人が原因を直し（本線だけを落としていた目印を消す）、task を ready に戻す。
  await rm(join(root, "phase-f.flag"));
  const blocked = (await taskRecords(root)).find((record) => record.id === "APP-01");
  await updateTask(root, { id: "APP-01", status: "ready", expected_revision: blocked.revision, summary: "人が直した" });
  const before = await recordFiles(root);
  const mock = mockProvider(root);
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-01/reviewer"], "implementer を起こさない");
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const review = await readJson(join(root, "work/reviews/APP-01.drive-1-r1.review.json"));
  assert.ok(Object.hasOwn(review.artifactHashes, "app-01.txt"), "1 回目の成果物が入る");
  assertKept(before, await recordFiles(root), "post-merge-verdict からの再開");
  const confirmations = (await events(root)).filter((entry) => entry.event === "post-merge-verdict").map((entry) => entry.status);
  assert.deepEqual(confirmations, ["fail", "pass"], "再開は本線の審判から");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("前提検査で止まった起動の後も前回の tasks[<id>] の再開用の欄が残り、次の起動の試行の番号は続きから", async (t) => {
  const root = await fixture(t);
  const failing = mockProvider(root, { implementer: async () => ({ status: 3, stderr: "boom" }) });
  assert.equal((await drive(root, failing)).report.reason.code, "provider-exit");
  assert.equal((await state(root)).tasks["APP-01"].totalAttempts, 1);
  // 前回の worktree が残っているので前提検査で止まる。
  const blocked = await drive(root, mockProvider(root));
  assert.equal(blocked.report.reason.code, "prerequisite");
  assert.match(blocked.report.reason.text, /前回の worktree が残っています/);
  const kept = await state(root);
  assert.equal(kept.tasks["APP-01"].totalAttempts, 1, "前提検査で止まっても消えない");
  assert.equal(kept.tasks["APP-01"].attempts, 0, "この起動の回数は 0 から");
  assert.deepEqual(validateSchema(await driveSchema(), kept), []);
  // 人が片付けて打ち直す（強制せずに消せる。implementer が何も残さなかった枝は基点のまま）。
  git(root, ["worktree", "remove", "tmp/worktrees/APP-01"]);
  git(root, ["branch", "-d", "drive/APP-01"]);
  const before = await recordFiles(root);
  const mock = mockProvider(root);
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.ok(existsSync(join(root, "work/evidence/drive/s-1/APP-01-2/implementer.prompt.md")), "試行 2 から");
  assert.ok(existsSync(join(root, "work/reviews/APP-01.drive-2-r1.task-receipt.json")));
  assertKept(before, await recordFiles(root), "前提検査の後の打ち直し");
  assert.equal((await state(root)).tasks["APP-01"].totalAttempts, 2);
});

// 依存先（done 済み）の task の done_when を、task の記録のファイルで直接書き換える（受領証の scope の doneWhen と食い違わせる）。
// done_when は task update では変えられないので、人が記録を手で直した状況として作る。AC の ID は変えない（審判の対応は保つ）。
async function changeDoneWhen(root, id) {
  const record = (await taskRecords(root)).find((task) => task.id === id);
  const text = await readFile(record.path, "utf8");
  const changed = text.replace(`done_when: ${JSON.stringify(record.done_when)}`, `done_when: ${JSON.stringify(`${record.done_when}（再取得も）`)}`);
  assert.notEqual(changed, text, "done_when の行を書き換えた");
  await writeFile(record.path, changed);
}

test("merge の後の verifying への遷移で依存の検査が失敗すると、dependency-stale・終了 1 で止まり（error・終了 2 ではない）、記録を commit し、worktree と枝を片付ける", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await implementDefault(call);
      // APP-02 の実装中に、依存先 APP-01（done 済み）の done_when が変わる。
      if (call.task === "APP-02") await changeDoneWhen(root, "APP-01");
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "dependency-stale");
  assert.match(result.report.reason.text, /task APP-02 を verifying にできません（依存先の検査）: Task review scope is stale/);
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-01/implementer", "APP-01/reviewer", "APP-02/implementer"], "APP-02 の reviewer を起こさない");
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.equal(await taskStatus(root, "APP-02"), "running", "遷移できなかったので running のまま");
  assert.match(git(root, ["show", "feature/x:app-02.txt"]).stdout, /実装 APP-02/, "merge は済んでいる");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-02")), false, "merge 済みなので drive が worktree を片付けた");
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "", "drive/ の枝も片付けた");
  assert.equal(git(root, ["status", "--porcelain", "--", "work"]).stdout.trim(), "", "記録は commit 済み");
  const saved = await state(root);
  assert.equal(saved.status, "stopped");
  assert.equal(saved.reason.code, "dependency-stale");
  assert.equal(saved.tasks["APP-02"].merged.attempt, 1, "再開のための merge の記録を残す");
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes("駆動役の停止（dependency-stale）"));
  assert.ok(session.includes("人が依存先の task の受領証が古くなった理由"), "次にやることの主語は人");
  assert.ok(session.includes("本線の審判と独立レビューから再開する"), "merge 済みの停止の形");
});

test("最初の遷移（planned → ready）で依存の検査が失敗すると、provider を起こさず dependency-stale・終了 1 で止まり、記録を commit する", async (t) => {
  const root = await fixture(t);
  const first = await drive(root, mockProvider(root), { once: true });
  assert.equal(first.exitCode, 0, JSON.stringify(first.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  await changeDoneWhen(root, "APP-01");
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "dependency-stale");
  assert.match(result.report.reason.text, /task APP-02 を running にできません（依存先の検査）/);
  assert.deepEqual(mock.calls, [], "provider を起こさない");
  assert.equal(await taskStatus(root, "APP-02"), "planned");
  assert.equal(existsSync(join(root, "tmp/worktrees/APP-02")), false);
  assert.equal(git(root, ["status", "--porcelain", "--", "work"]).stdout.trim(), "", "記録は commit 済み");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
  assert.ok((await readFile(join(root, "work/sessions/S-1.md"), "utf8")).includes("人が依存先の task の受領証が古くなった理由（task reverify、done_when・受入条件・要件の変更）を確かめて直してから、同じ drive を打ち直す"));
});

test("依存先が done の後で、人が後の task のために設計書の依存先の節の本文と見出しを変えても、依存元の drive は止まらず done まで進む（canary の再現）", async (t) => {
  const root = await fixture(t);
  const first = await drive(root, mockProvider(root), { once: true });
  assert.equal(first.exitCode, 0, JSON.stringify(first.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  // APP-01 の受領証が結んだ節（「保存（APP-01）」）の見出しと本文を、APP-02 のために書き換える。
  const changed = ARCHITECTURE.replace("## 保存（APP-01）\n\n商品を保存して再取得する。\n", "## 保存と読み出し（APP-01）\n\n商品を保存して再取得する。APP-02 の日別集計もこの保存を読む。\n");
  assert.notEqual(changed, ARCHITECTURE);
  await put(root, "docs/product/architecture/demo.md", changed);
  git(root, ["add", "docs/product/architecture/demo.md"]);
  git(root, ["commit", "-q", "-m", "APP-02 のために設計書の節を直す", "--", "docs/product/architecture/demo.md"]);
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-02/implementer", "APP-02/reviewer"]);
  assert.equal(await taskStatus(root, "APP-02"), "done");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

// ---- 止まった task の枝の後始末・証拠の推論の除去・--max-ai-credits の下限 ----------------

test("implementer が work/ だけを commit して審判に 3 回落ちても、枝 drive/<T> は work/ を含まず、案内どおり worktree remove → branch -d で強制せずに片付く（案内に branch -D が無い）", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async ({ options, number }) => {
      // verdict run や hook が worktree の work/ に書いた記録（新しいファイルと、基点にあるファイルの変更）を implementer が commit してしまう。
      await put(options.cwd, "work/log/2026-11-07.md", `hook の作業ログ ${number}\n`);
      await put(options.cwd, "work/evidence/human.md", `書き換えた記録 ${number}\n`);
      git(options.cwd, ["add", "-A"]);
      git(options.cwd, ["commit", "-q", "-m", `記録だけ ${number}`]);
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "retry-limit");
  assert.equal(mock.calls.length, 3);
  const base = (await state(root)).tasks["APP-01"].base;
  assert.equal(git(root, ["log", "--format=%H", "feature/x..drive/APP-01", "--", "work"]).stdout.trim(), "", "依頼の枝に無い work/ の commit が枝に残らない");
  assert.equal(git(root, ["rev-parse", "drive/APP-01"]).stdout.trim(), base, "正味 0 の枝は基点のまま（commit を作らない）");
  assert.equal(git(root, ["merge-base", "--is-ancestor", "drive/APP-01", "feature/x"], { allowFail: true }).status, 0, "枝は依頼の枝の祖先");
  // 作業記録の next（停止の文）に片付けの手順があり、branch -D が無い。
  const steps = cleanupSteps("APP-01", "feature/x");
  for (const text of ["git worktree remove tmp/worktrees/APP-01 → git branch -d drive/APP-01", "-d が拒んだら", "git log feature/x..drive/APP-01", "git branch -m drive/APP-01 keep/APP-01", "捨てるかは人が決める"]) assert.ok(steps.includes(text), text);
  assert.ok(!/branch -D|--force/.test(steps), steps);
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes(steps), "停止の next に片付けの手順");
  assert.ok(!session.includes("branch -D"), "作業記録に branch -D の案内が無い");
  // 打ち直すと前提検査で止まり、その文にも同じ手順がある（worktree が残っている時と、枝だけが残っている時）。
  const worktreeLeft = await drive(root, mockProvider(root));
  assert.equal(worktreeLeft.report.reason.code, "prerequisite");
  assert.match(worktreeLeft.report.reason.text, /前回の worktree が残っています/);
  assert.ok(worktreeLeft.report.reason.text.includes(steps), worktreeLeft.report.reason.text);
  assert.ok(!worktreeLeft.report.reason.text.includes("branch -D"));
  // 案内どおり強制せずに片付ける。
  git(root, ["worktree", "remove", "tmp/worktrees/APP-01"]);
  const branchLeft = await drive(root, mockProvider(root));
  assert.equal(branchLeft.report.reason.code, "prerequisite");
  assert.match(branchLeft.report.reason.text, /前回の枝が残っています: drive\/APP-01/);
  assert.ok(branchLeft.report.reason.text.includes(steps), branchLeft.report.reason.text);
  assert.ok(!branchLeft.report.reason.text.includes("branch -D"));
  git(root, ["branch", "-d", "drive/APP-01"]);
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "");
});

test("実装を commit した後に provider-exit で止まると、枝は work/ を含まない 1 つの commit に整い、branch -d が拒むので、案内どおり git log で中身を確かめて keep/ へ退避できる", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async ({ options }) => {
      await put(options.cwd, "app-01.txt", "途中の実装\n");
      await put(options.cwd, "work/log/2026-11-07.md", "hook の作業ログ\n");
      git(options.cwd, ["add", "-A"]);
      git(options.cwd, ["commit", "-q", "-m", "途中"]);
      await put(options.cwd, "app-01-extra.txt", "commit していない実装\n");
      return { status: 3, stderr: "落ちた" };
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "provider-exit");
  const base = (await state(root)).tasks["APP-01"].base;
  assert.equal(git(root, ["rev-list", "--count", `${base}..drive/APP-01`]).stdout.trim(), "1", "基点＋ 1 つの commit");
  assert.deepEqual(git(root, ["log", "--format=", "--name-only", "feature/x..drive/APP-01"]).stdout.trim().split("\n").sort(), ["app-01-extra.txt", "app-01.txt"], "work/ を含まず、実装（commit していなかった分も）は残す");
  const records = await readJson(join(root, "work/evidence/drive/s-1/APP-01-1/worktree-records.json"));
  assert.ok(records.files.some((file) => file.path === "work/log/2026-11-07.md"), "work/ は整える前に証拠へ写した");
  const session = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  assert.ok(session.includes(cleanupSteps("APP-01", "feature/x")), "停止の next に片付けの手順");
  assert.ok(!session.includes("branch -D"));
  // 案内どおり: worktree remove は強制せずに通り、-d は未統合の実装があるので拒む。中身を確かめて keep/ へ退避する。
  git(root, ["worktree", "remove", "tmp/worktrees/APP-01"]);
  const refused = git(root, ["branch", "-d", "drive/APP-01"], { allowFail: true });
  assert.notEqual(refused.status, 0, "未統合の実装が残る枝は -d が拒む");
  assert.match(git(root, ["log", "--format=%s", "feature/x..drive/APP-01"]).stdout, /drive\(APP-01\): attempt 1/);
  git(root, ["branch", "-m", "drive/APP-01", "keep/APP-01"]);
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "");
  assert.match(git(root, ["show", "keep/APP-01:app-01.txt"]).stdout, /途中の実装/);
});

test("implementer がコードと work/ を commit した枝は、merge の時に基点＋ work/ を含まない 1 つの commit で、ff で入り、片付けは -d で通る（強制削除しない）", async (t) => {
  const root = await fixture(t);
  let seen = null;
  const mock = mockProvider(root, {
    reviewer: async (call) => {
      // merge の後・片付けの前（reviewer の起動時）に枝の形を見る。
      const base = (await state(root)).tasks["APP-01"].base;
      seen = {
        count: git(root, ["rev-list", "--count", `${base}..drive/APP-01`]).stdout.trim(),
        work: git(root, ["log", "--format=%H", `${base}..drive/APP-01`, "--", "work"]).stdout.trim(),
        files: git(root, ["diff", "--name-only", base, "drive/APP-01"]).stdout.trim(),
        merged: git(root, ["merge-base", "--is-ancestor", "drive/APP-01", "feature/x"], { allowFail: true }).status,
      };
      return reviewPass(call);
    },
  });
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.deepEqual(seen, { count: "1", work: "", files: "app-01.txt", merged: 0 });
  const all = await events(root);
  assert.deepEqual(all.filter((entry) => entry.event === "merge").map((entry) => entry.mode), ["ff"]);
  assert.deepEqual(all.filter((entry) => entry.event === "cleanup").map((entry) => [entry.forced, entry.branchDeleted]), [[false, true]]);
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "");
  assert.equal(git(root, ["show", "feature/x:work/log/2026-11-04.md"], { allowFail: true }).status === 0, false, "worktree の work/ は依頼の枝に入らない");
});

test("drive は copilot の時に --max-ai-credits に 30 未満を渡すと入口で例外（CLI は終了 2）、30 以上は今どおり。claude はこの値を使わないので拒まない", async (t) => {
  const root = await fixture(t);
  for (const value of [12, "29", 29.99, 0.000075]) {
    await assert.rejects(runDrive(root, { session: "S-1", maxAiCredits: value, dryRun: true }, { detect: copilotDetect }), /--max-ai-credits は 30 以上で指定してください（Copilot CLI の最小値）/, String(value));
    await assert.rejects(runDrive(root, { session: "S-1", provider: "copilot", maxAiCredits: value, dryRun: true }, { detect: copilotDetect }), /--max-ai-credits は 30 以上で指定してください（Copilot CLI の最小値）/, `--provider copilot: ${value}`);
    // claude（作業記録の provider から検知）では --max-ai-credits を使わないので、今までどおり受け付ける。
    const claude = await runDrive(root, { session: "S-1", maxUsd: 1, maxAiCredits: value, dryRun: true }, { detect });
    assert.equal(claude.exitCode, 0, `claude: ${value}: ${JSON.stringify(claude.report)}`);
    assert.equal(claude.report.provider, "claude");
  }
  const claudeRun = await drive(root, mockProvider(root), { maxAiCredits: 12, once: true });
  assert.equal(claudeRun.exitCode, 0, JSON.stringify(claudeRun.report));
  assert.equal((await state(root)).budgets.maxAiCredits, 12, "claude の drive は値をそのまま状態に残す");
  await assert.rejects(runDriveCommand(root, ["--session", "S-1", "--max-ai-credits", "12", "--dry-run"], { detect: copilotDetect }), /--max-ai-credits は 30 以上で指定してください（Copilot CLI の最小値）: 12/);
  for (const value of [30, "30", 30.5, 100]) {
    const ready = await runDrive(root, { session: "S-1", maxAiCredits: value, dryRun: true }, { detect: copilotDetect });
    assert.equal(ready.exitCode, 0, `${value}: ${JSON.stringify(ready.report)}`);
    assert.equal(ready.report.launch[ready.report.launch.indexOf("--max-ai-credits") + 1], String(Number(value)), String(value));
  }
  const cli = spawnSync(node, [join(root, "tools", "harness.mjs"), "drive", "--session", "S-1", "--provider", "copilot", "--max-ai-credits", "12", "--dry-run"], { cwd: root, encoding: "utf8", env: process.env, timeout: 60_000 });
  assert.equal(cli.status, 2, cli.stderr);
  assert.match(cli.stderr, /^駆動役: --max-ai-credits は 30 以上で指定してください（Copilot CLI の最小値）: 12/);
});

test("implementer が index.lock を残して非 0 で終わると、worktree を整えられなくても停止理由は provider-exit のままで、文言に整えの失敗が出る", async (t) => {
  const root = await fixture(t);
  const mock = mockProvider(root, {
    implementer: async ({ options }) => {
      await put(options.cwd, "app-01.txt", "途中の実装\n");
      // 実装役の git が途中で落ちて lock を残した形（worktree の index は .git/worktrees/<名前>/index）。
      const gitDir = git(options.cwd, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
      await writeFile(join(gitDir, "index.lock"), "");
      return { status: 3, stderr: "落ちた" };
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "provider-exit", "整えの失敗で error に変えない");
  assert.match(result.report.reason.text, /implementer が終了コード 3 で終わりました。出力: work\/evidence\/drive\/s-1\/APP-01-1/);
  assert.match(result.report.reason.text, /worktree の整えに失敗しました: git [^\n]*が失敗しました/);
  assert.match(result.report.reason.text, /drive\/APP-01 に work\/ の commit が残っていることがあります/);
  const saved = await state(root);
  assert.equal(saved.reason.code, "provider-exit");
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
  assert.ok((await readFile(join(root, "work/sessions/S-1.md"), "utf8")).includes("駆動役の停止（provider-exit）"));
});

test("copilot の reviewer が平文のエラーで終了 126 になると、exit の出来事に捨てた読めない行と推論の行の数が残り、平文の行だけを redact・切り詰めて別ファイルに残す（途中で切れた JSON は数だけ）", async (t) => {
  const root = await fixture(t);
  const plain = `Error: Use at least 30 AI credits. ${"x".repeat(400)}`;
  const mock = mockProvider(root, {
    reviewer: async () => ({
      status: 126,
      stdout: [
        plain,
        JSON.stringify({ type: "assistant.reasoning_delta", data: { deltaContent: "内部の推論の断片" } }),
        "{\"type\":\"assistant.message\",\"data\":{\"reasoningText\":\"途中で切れた推論",
        "",
      ].join("\n"),
    }),
  });
  const result = await drive(root, mock, {}, { detect: copilotDetect });
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "provider-exit");
  const exits = (await events(root)).filter((entry) => entry.event === "exit");
  const implementer = exits.find((entry) => entry.role === "implementer");
  assert.equal(implementer.droppedUnreadableLines, 0, "implementer の stdout（モックの {} 1 行）は読める行");
  assert.equal(implementer.droppedReasoningLines, 0);
  assert.equal(implementer.unreadableSample, undefined, "読めない行が無ければ別ファイルを作らない");
  const reviewer = exits.find((entry) => entry.role === "reviewer");
  assert.equal(reviewer.exitCode, 126);
  assert.equal(reviewer.droppedUnreadableLines, 2);
  assert.equal(reviewer.droppedReasoningLines, 1);
  assert.equal(reviewer.unreadableSample, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.stdout-unreadable.txt");
  const sample = await readFile(join(root, reviewer.unreadableSample), "utf8");
  assert.ok(sample.startsWith("Error: Use at least 30 AI credits."), sample);
  assert.equal(sample, `${plain.slice(0, 300)}\n`, "1 行は 300 文字で切る");
  assert.doesNotMatch(sample, /推論/, "途中で切れた JSON の行は残さない");
  assert.equal(await readFile(join(root, "work/evidence/drive/s-1/APP-01-1-r1/reviewer.stdout.txt"), "utf8"), "", "読める行が残らなければ stdout の保存は空");
});

// ---- implementer のモデルの段と、要求したモデル・実際のモデルの記録 -----------------------------

const STEPS_CLAUDE = [{ model: "haiku", effort: "medium" }, { model: "haiku", effort: "high" }];
const MODEL_FLAGS = ["--model", "--effort", "--reasoning-effort", "--fallback-model"];
const modelFlags = (args) => args.filter((arg, index) => MODEL_FLAGS.includes(arg) || MODEL_FLAGS.includes(args[index - 1]));
const claudeUsage = (models) => JSON.stringify({ type: "result", total_cost_usd: 0.4, modelUsage: Object.fromEntries(models.map(([name, cost]) => [name, { inputTokens: 1, outputTokens: 1, costUSD: cost }])) });
const exits = async (root, role) => (await events(root)).filter((entry) => entry.event === "exit" && (!role || entry.role === role));

test("明確な task の implementer は段 1 のモデルと effort で起こし、reviewer には付けない。exit に要求・実際・モデルごとの費用・照合（match と mismatch）が入る", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { claude: STEPS_CLAUDE } } });
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await implementDefault(call);
      // APP-01 は要求どおり haiku（補助の別のモデルも混ざる）、APP-02 は要求と違う opus で動いた。
      return { stdout: call.task === "APP-01" ? claudeUsage([["claude-haiku-5-5", 0.3], ["claude-haiku-4-5-20251001", 0.01]]) : claudeUsage([["claude-opus-5-5", 1.5]]) };
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-01/implementer", "APP-01/reviewer", "APP-02/implementer", "APP-02/reviewer"]);
  for (const call of mock.calls) {
    assert.deepEqual(modelFlags(call.args), call.role === "implementer" ? ["--model", "haiku", "--effort", "medium"] : [], `${call.task}/${call.role}`);
  }
  const [first, second] = await exits(root, "implementer");
  assert.deepEqual({ ...first, at: undefined, durationMs: undefined, outputSha256: undefined }, {
    at: undefined, event: "exit", task: "APP-01", attempt: 1, role: "implementer", exitCode: 0, durationMs: undefined, outputSha256: undefined, costUsd: 0.4,
    requestedModel: "haiku", requestedEffort: "medium", step: 1, fallbackToInherit: false,
    resolvedModels: ["claude-haiku-4-5-20251001", "claude-haiku-5-5"], primaryModel: "claude-haiku-5-5", costByModel: { "claude-haiku-4-5-20251001": { costUsd: 0.01 }, "claude-haiku-5-5": { costUsd: 0.3 } }, modelMatch: "match",
  });
  assert.equal(second.modelMatch, "mismatch", "要求と違うモデルで動いた");
  assert.deepEqual(second.resolvedModels, ["claude-opus-5-5"]);
  assert.equal(second.primaryModel, "claude-opus-5-5");
  assert.equal(second.costUsd, 0.4, "今の costOf の値は残る");
  // mismatch は出来事と報告の数に残る（黙って成功に数えない）。
  const mismatches = (await events(root)).filter((entry) => entry.event === "model-mismatch");
  assert.deepEqual(mismatches.map(({ at, event, ...rest }) => rest), [
    { task: "APP-02", attempt: 1, requestedModel: "haiku", primaryModel: "claude-opus-5-5", resolvedModels: ["claude-opus-5-5"], modelMatch: "mismatch" },
  ]);
  assert.deepEqual(result.report.modelWarnings, { mismatch: 1, unknown: 0 });
  // reviewer は継承。出力に modelUsage が無ければ実際は null。
  for (const exit of await exits(root, "reviewer")) {
    assert.equal(exit.requestedModel, null);
    assert.equal(exit.requestedEffort, null);
    assert.equal(exit.step, null);
    assert.equal(exit.resolvedModels, null);
    assert.equal(exit.costByModel, null);
    assert.equal(exit.modelMatch, "inherit");
    assert.equal(exit.costUsd, 0.1);
  }
  assert.ok((await events(root)).some((entry) => entry.event === "model-routing" && entry.ok === true && entry.steps.length === 2));
  // 状態ファイルは今の schema のまま通る。
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("段の設定があっても明確でない task（touches の宣言なし）は継承で起こし、記録は requestedModel null・inherit", async (t) => {
  const root = await fixture(t, { models: { economy: { claude: STEPS_CLAUDE } } });
  const mock = mockProvider(root);
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  for (const call of mock.calls) assert.deepEqual(modelFlags(call.args), [], call.role);
  const [exit] = await exits(root, "implementer");
  assert.equal(exit.requestedModel, null);
  assert.equal(exit.step, null);
  assert.equal(exit.fallbackToInherit, false);
  assert.equal(exit.modelMatch, "inherit");
  assert.deepEqual(result.report.modelWarnings, { mismatch: 0, unknown: 0 }, "継承の起動は数えない");
});

test("段の設定が無い drive の報告には modelWarnings を足さない（今の報告の形のまま）", async (t) => {
  const root = await fixture(t, { touches: true });
  const mock = mockProvider(root);
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal("modelWarnings" in result.report, false);
  assert.equal((await events(root)).some((entry) => entry.event === "model-mismatch"), false);
});

test("主モデルが要求と違う（補助の haiku が混ざる主 opus）1 回目は、審判に通っても段の成功に数えず、続けての失敗の数を 0 に戻さない", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { claude: STEPS_CLAUDE } } });
  // 3 つ目の task（APP-02 の後）。1 回目は phase-f.flag を置いて審判に落ち、2 回目で消して実装する。
  await createTask(root, { id: "APP-03", title: "表示を実装", session: "S-1", done_when: "AC-02 の表示を確かめる", depends_on: "APP-02", touches: "app-03.txt,phase-f.flag" });
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "APP-03"]);
  // APP-01: 段 1 の haiku で動き、審判に落ちる（失敗 1 件目）→ 2 回目は継承で通る。
  // APP-02: 段 1 を要求したが主は opus（補助で haiku）で、審判に通る。中立なので、APP-01 の失敗の数は 0 に戻らない。
  // APP-03: 段 1 の haiku で動き、審判に落ちる。APP-01 と続けての 2 件目になり、開始の段が上がる。
  const tries = {};
  const mock = mockProvider(root, {
    implementer: async (call) => {
      tries[call.task] = (tries[call.task] ?? 0) + 1;
      if (call.task === "APP-01" && tries[call.task] === 1) return { stdout: claudeUsage([["claude-haiku-5-5", 0.1]]) };
      if (call.task === "APP-03" && tries[call.task] === 1) {
        await put(call.options.cwd, "phase-f.flag", "審判を落とす\n");
        return { stdout: claudeUsage([["claude-haiku-5-5", 0.1]]) };
      }
      if (call.task === "APP-03") await rm(join(call.options.cwd, "phase-f.flag"), { force: true });
      await implementDefault(call);
      return { stdout: call.task === "APP-02" ? claudeUsage([["claude-opus-5-5", 1.2], ["claude-haiku-4-5-20251001", 0.01]]) : claudeUsage([["claude-opus-5-5", 0.9]]) };
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  const records = await exits(root, "implementer");
  assert.deepEqual(records.map((entry) => [entry.task, entry.attempt, entry.step, entry.primaryModel, entry.modelMatch]), [
    ["APP-01", 1, 1, "claude-haiku-5-5", "match"], ["APP-01", 2, null, "claude-opus-5-5", "inherit"], ["APP-02", 1, 1, "claude-opus-5-5", "mismatch"],
    ["APP-03", 1, 1, "claude-haiku-5-5", "match"], ["APP-03", 2, null, "claude-opus-5-5", "inherit"],
  ]);
  const mismatches = (await events(root)).filter((entry) => entry.event === "model-mismatch");
  assert.deepEqual(mismatches.map((entry) => [entry.task, entry.attempt, entry.requestedModel, entry.primaryModel, entry.resolvedModels, entry.modelMatch]), [
    ["APP-02", 1, "haiku", "claude-opus-5-5", ["claude-haiku-4-5-20251001", "claude-opus-5-5"], "mismatch"],
  ]);
  assert.deepEqual(result.report.modelWarnings, { mismatch: 1, unknown: 0 });
  // APP-02 の合格で数えが 0 に戻っていれば、APP-03 の失敗は 1 件目で上がらない。中立なので APP-01 と APP-03 の 2 件で上がる。
  const steps = (await events(root)).filter((entry) => entry.event === "model-step");
  assert.deepEqual(steps.map((entry) => [entry.task, entry.stepPromoted]), [["APP-03", { from: 1, to: 2, failures: 2 }]]);
});

test("段を要求して実際のモデルが読めない 1 回目は unknown として出来事と報告の数に残り、段の成功に数えない", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { claude: STEPS_CLAUDE } } });
  const mock = mockProvider(root); // implementer の出力は "{}"（modelUsage が無い）
  const result = await drive(root, mock, { once: true });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  const [exit] = await exits(root, "implementer");
  assert.deepEqual([exit.step, exit.resolvedModels, exit.primaryModel, exit.modelMatch], [1, null, null, "unknown"]);
  const mismatches = (await events(root)).filter((entry) => entry.event === "model-mismatch");
  assert.deepEqual(mismatches.map((entry) => [entry.task, entry.attempt, entry.requestedModel, entry.primaryModel, entry.resolvedModels, entry.modelMatch]), [["APP-01", 1, "haiku", null, null, "unknown"]]);
  assert.deepEqual(result.report.modelWarnings, { mismatch: 0, unknown: 1 });
});

test("drive をまたぐ: 段 1 の 1 回目が審判に落ちて上限で止まると、次の drive の同じ task は継承（旗なし・fallbackToInherit true）で起こし、段の数えに入れない", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { claude: STEPS_CLAUDE } } });
  const tries = {};
  const mock = mockProvider(root, {
    implementer: async (call) => {
      tries[call.task] = (tries[call.task] ?? 0) + 1;
      if (call.task === "APP-01" && tries[call.task] === 1) return { stdout: claudeUsage([["claude-haiku-5-5", 0.1]]) }; // 何も実装しない → 審判に落ちる
      await implementDefault(call);
      return { stdout: claudeUsage([["claude-opus-5-5", 0.9]]) };
    },
  });
  const stopped = await drive(root, mock, { maxIterations: 1 });
  assert.equal(stopped.exitCode, 1);
  assert.equal(stopped.report.reason.code, "budget-iterations");
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}:${modelFlags(call.args).join(" ")}`), ["APP-01/implementer:--model haiku --effort medium"]);
  // 人が片付けて打ち直す（implementer が何も残さなかった枝は基点のまま）。
  git(root, ["worktree", "remove", "tmp/worktrees/APP-01"]);
  git(root, ["branch", "-d", "drive/APP-01"]);
  // 試運転も同じく、前に起こした task には段を付けない。
  const dry = await runDrive(root, { session: "S-1", maxUsd: 1, dryRun: true }, { detect });
  assert.equal(dry.exitCode, 0, JSON.stringify(dry.report));
  assert.equal(dry.report.next, "APP-01");
  assert.deepEqual(modelFlags(dry.report.launch), []);
  assert.deepEqual(dry.report.model, { step: null, requestedModel: null, requestedEffort: null });
  const resumed = await drive(root, mock, { once: true });
  assert.equal(resumed.exitCode, 0, JSON.stringify(resumed.report));
  const implementers = mock.calls.filter((call) => call.role === "implementer");
  assert.deepEqual(implementers.map((call) => `${call.task}:${modelFlags(call.args).join(" ")}`), ["APP-01:--model haiku --effort medium", "APP-01:"], "次の drive は段 1 で起こし直さない");
  const records = await exits(root, "implementer");
  assert.deepEqual(records.map((entry) => [entry.task, entry.attempt, entry.step, entry.requestedModel, entry.fallbackToInherit, entry.modelMatch]), [
    ["APP-01", 1, 1, "haiku", false, "match"], ["APP-01", 2, null, null, true, "inherit"],
  ]);
  assert.deepEqual((await events(root)).filter((entry) => entry.event === "model-step"), []);
  assert.deepEqual(resumed.report.modelWarnings, { mismatch: 0, unknown: 0 });
});

test("審判に落ちた後の 2 回目は継承（--model も effort の旗も無し）で起こして fallbackToInherit を残し、段で始めた 1 回目が続けて 2 件落ちると stepPromoted を残す", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { claude: STEPS_CLAUDE } } });
  const tries = {};
  const mock = mockProvider(root, {
    implementer: async (call) => {
      tries[call.task] = (tries[call.task] ?? 0) + 1;
      if (tries[call.task] === 1) return { stdout: claudeUsage([["claude-haiku-5-5", 0.1]]) }; // 何も実装しない → 審判に落ちる
      await implementDefault(call);
      return { stdout: claudeUsage([["claude-opus-5-5", 0.9]]) };
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  const implementers = mock.calls.filter((call) => call.role === "implementer");
  assert.deepEqual(implementers.map((call) => `${call.task}:${modelFlags(call.args).join(" ")}`), [
    "APP-01:--model haiku --effort medium", "APP-01:", "APP-02:--model haiku --effort medium", "APP-02:",
  ]);
  const records = await exits(root, "implementer");
  assert.deepEqual(records.map((entry) => [entry.task, entry.attempt, entry.step, entry.requestedModel, entry.fallbackToInherit, entry.modelMatch]), [
    ["APP-01", 1, 1, "haiku", false, "match"], ["APP-01", 2, null, null, true, "inherit"],
    ["APP-02", 1, 1, "haiku", false, "match"], ["APP-02", 2, null, null, true, "inherit"],
  ]);
  // 2 回目（継承）の合格は数えに入らない: APP-01 の 1 回目と APP-02 の 1 回目が続けて落ちたので上がる。
  const steps = (await events(root)).filter((entry) => entry.event === "model-step");
  assert.deepEqual(steps.map((entry) => [entry.task, entry.stepPromoted]), [["APP-02", { from: 1, to: 2, failures: 2 }]]);
});

test("指定したモデルで起動が失敗し実際のモデルも読めない時は、別のモデルや継承で起こし直さず、理由を残して止まる", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { claude: [{ model: "claude-nonexistent-1" }] } } });
  const mock = mockProvider(root, { implementer: async () => ({ status: 1, stdout: "", stderr: "model not available" }) });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "provider-exit");
  assert.match(result.report.reason.text, /段 1（モデル claude-nonexistent-1/);
  assert.match(result.report.reason.text, /起こし直しません/);
  assert.match(result.report.reason.text, /この task は次の drive では継承（利用者のモデル）で起こします（前の起動の記録があるため）/, "次の drive での扱いを知らせる");
  assert.equal(mock.calls.length, 1, "起こし直さない");
  assert.deepEqual(modelFlags(mock.calls[0].args), ["--model", "claude-nonexistent-1"]);
  const unavailable = (await events(root)).filter((entry) => entry.event === "model-unavailable");
  assert.deepEqual(unavailable.map((entry) => [entry.task, entry.step, entry.requestedModel, entry.exitCode]), [["APP-01", 1, "claude-nonexistent-1", 1]]);
  const [exit] = await exits(root, "implementer");
  assert.equal(exit.resolvedModels, null);
  assert.equal(exit.modelMatch, "unknown");
});

test("copilot は 2 行とも --usage-output-file を付け、usage の JSON から実際のモデルと AI credits を記録する（書かれなければ null）", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { copilot: [{ model: "gpt-5.4-mini", effort: "low" }] } } });
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await implementDefault(call);
      const file = call.args[call.args.indexOf("--usage-output-file") + 1];
      await writeFile(file, JSON.stringify({ agents: [{ agent: "main", model: "gpt-5.4-mini", aiCredits: 11 }] }));
    },
    reviewer: (call) => reviewOutput(call, "pass", { format: copilotOutput }),
  });
  const result = await drive(root, mock, { once: true }, { detect: copilotDetect });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  const [implementer, reviewer] = mock.calls;
  assert.deepEqual(modelFlags(implementer.args), ["--model", "gpt-5.4-mini", "--reasoning-effort", "low"]);
  assert.deepEqual(modelFlags(reviewer.args), []);
  for (const call of mock.calls) {
    const file = call.args[call.args.indexOf("--usage-output-file") + 1];
    assert.equal(file, join(root, "work/evidence/drive/s-1", call.role === "implementer" ? "APP-01-1" : "APP-01-1-r1", `${call.role}.usage.json`), call.role);
  }
  const [implementerExit] = await exits(root, "implementer");
  assert.deepEqual([implementerExit.requestedModel, implementerExit.requestedEffort, implementerExit.resolvedModels, implementerExit.costByModel, implementerExit.modelMatch],
    ["gpt-5.4-mini", "low", ["gpt-5.4-mini"], { "gpt-5.4-mini": { aiCredits: 11 } }, "match"]);
  const [reviewerExit] = await exits(root, "reviewer");
  assert.deepEqual([reviewerExit.requestedModel, reviewerExit.resolvedModels, reviewerExit.costByModel, reviewerExit.modelMatch, reviewerExit.premiumRequests], [null, null, null, "inherit", 0.33]);
});

test("段の設定の誤りは起こす前に prerequisite で止まり、試運転でも同じく断る（黙って継承にしない）", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { claude: [{ model: "haiku", effort: "high" }, { model: "haiku", effort: "low" }] } } });
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.reason.code, "prerequisite");
  assert.match(result.report.reason.text, /models\.economy\.claude\[1\] の effort が前の段より上がっていません/);
  assert.equal(mock.calls.length, 0);
  const dry = await runDrive(root, { session: "S-1", maxUsd: 1, dryRun: true }, { detect });
  assert.equal(dry.report.ok, false);
  assert.match(dry.report.reason.text, /effort が前の段より上がっていません/);
});

test("試運転は次の task の implementer の起動に段のモデルと effort を出す", async (t) => {
  const root = await fixture(t, { touches: true, models: { economy: { claude: STEPS_CLAUDE } } });
  const dry = await runDrive(root, { session: "S-1", maxUsd: 1, dryRun: true }, { detect });
  assert.equal(dry.exitCode, 0, JSON.stringify(dry.report));
  assert.deepEqual(modelFlags(dry.report.launch), ["--model", "haiku", "--effort", "medium"]);
  assert.deepEqual(dry.report.model, { step: 1, requestedModel: "haiku", requestedEffort: "medium" });
});

// ---- 設計の文書の組（designs:）を持つ作業記録の通し ---------------------------------
// 形 3 の正本の組（tests/fixtures/requirements-v3）の写しで、REQ-10 を要求の文書（機能: FN-05）へ移した案件。
// 作業記録は designs: に機能の文書 FN-05 を 1 件持ち、architecture: を持たない。FN-05 に結ぶ要求は REQ-08（AC-17）と REQ-10（AC-20）。
const PER_ID_SET = "docs/product/requirements";
const PER_ID_UNIT = `${PER_ID_SET}/10-発送の登録.md`;
const PER_ID_FN = "docs/product/functions/FN-05-発送待ちの一覧.md";
const PER_ID_FN_TEXT = "---\ndoc_format: 3\nid: FN-05\n---\n# 発送待ちの一覧\n\n受付済みの注文を古い順に出し、日数がたった注文に印を付ける。\n";
const PER_ID_REQ_ROW = "| 受付から日数がたっても発送されていない注文が目立つ | REQ-10 | 機能 | 重要 | 1 | 提案 | AI の提案 | G-02 | ISS-48 | 発送漏れに気づけるようにする |\n";

async function designSetFixture(t, { doneWhen = "AC-17 と AC-20 を確かめる" } = {}) {
  const scratch = await mkdtemp(join(temporaryBase, "harness-drive-"));
  t.after(async () => { assert.ok(scratch.startsWith(`${temporaryBase}${sep}`)); await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const root = join(scratch, "project");
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  for (const path of ["harness/router.json", "harness/workloads.json", "AGENTS.md", "harness.config.json"]) await put(root, path, await readFile(join(repository, path), "utf8"));
  await put(root, ".gitignore", "tmp/\n.harness/runtime/\n");
  await cp(join(repository, "tests/fixtures/requirements-v3"), join(root, PER_ID_SET), { recursive: true });
  const unitText = await readFile(join(root, PER_ID_UNIT), "utf8");
  const acLine = unitText.split("\n").find((line) => line.startsWith("- AC-20: "));
  assert.ok(acLine && unitText.includes(PER_ID_REQ_ROW));
  // まとまりは合意済み（accepted）にする（審判は合意した要件だけを読む）。
  await put(root, PER_ID_UNIT, unitText.replace("status: draft\n", "status: accepted\n").replace(PER_ID_REQ_ROW, "").replace(`${acLine}\n`, ""));
  const fields = ["doc_format: 3", "part: 要求", "id: REQ-10", "まとまり: 発送の登録", "種類: 機能", "目標: G-02", "出どころ: AI の提案", "状態: 提案",
    "優先度: 重要", "未決: ISS-48", "答える人: 倉庫担当", "機能: FN-05"];
  await put(root, `${PER_ID_SET}/要求/REQ-10-発送されていない注文が目立つ.md`, ["---", ...fields, "---", "", "# 受付から日数がたっても発送されていない注文が目立つ", "", "## 説明", "", "発送漏れに気づけるようにする。", "", "## 受入条件", "", acLine, ""].join("\n"));
  await put(root, PER_ID_FN, PER_ID_FN_TEXT);
  await put(root, "work/evidence/human.md", "人が決めた記録。\n");
  await put(root, "work/sessions/S-1.md", SESSION.replace("requirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\n", `requirement: ${PER_ID_UNIT}\ndesigns: ${JSON.stringify([PER_ID_FN])}\n`));
  // 作るものの決定（形 3 はまとまりの取り出しを固定する。drive は決定の有無だけを見るので、受領を直に置く）。
  const { parseRequirementSet, readRequirementSources } = await import("../tools/lib/requirements-model.mjs");
  const { requirementApprovalScope } = await import("../tools/lib/requirements-approval.mjs");
  const model = parseRequirementSet(await readRequirementSources(join(root, PER_ID_SET)));
  await put(root, "work/approvals/S-1/product-intent.json", { schemaVersion: 1, gate: "product-intent", sessionId: "S-1", decision: "approved", requirementScopes: [requirementApprovalScope(model, PER_ID_UNIT)] });
  await createTask(root, { id: "APP-01", title: "発送待ちの一覧を実装", session: "S-1", architecture: PER_ID_FN, done_when: doneWhen });
  const verdict = (...rest) => runVerdictCommand(root, rest[0], rest.slice(1));
  const init = await verdict("init", "--session", "S-1");
  assert.equal(init.exitCode, 0, init.text);
  for (const ac of (await readJson(join(root, "work/verdict/S-1.json"))).items.map((item) => item.ac)) {
    const file = `tests/${ac.toLowerCase()}.test.mjs`;
    await put(root, file, `// 案件のテスト ${ac}\n`);
    const added = await verdict("check", "add", "--session", "S-1", "--ac", ac, "--kind", "test", "--file", file, "--", ...checkArgv("app-01.txt"));
    assert.equal(added.exitCode, 0, added.text);
  }
  const baseline = await verdict("run", "--session", "S-1", "--expect-fail");
  assert.equal(baseline.exitCode, 0, baseline.text);
  await approveViaBoard(root, { session: "S-1", gate: "verdict-contract", actor: "owner", evidence: "work/evidence/human.md" });
  git(root, ["init", "-q", "-b", "main"]);
  for (const [key, value] of [["user.name", "Harness Test"], ["user.email", "harness-test@example.invalid"], ["commit.gpgSign", "false"], ["tag.gpgSign", "false"], ["core.autocrlf", "false"], ["core.hooksPath", join(gitHome, "empty-hooks")]]) git(root, ["config", key, value]);
  await put(root, ".git/info/exclude", "/tools/\n/harness/\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  git(root, ["checkout", "-q", "-b", "feature/x"]);
  return root;
}

test("組（designs:）を持つ作業記録: task の受入条件が task の機能に結ぶ要求の物なら、設計書の見出しを求めずに worktree→implementer→審判→merge→reviewer→done と通る", async (t) => {
  const root = await designSetFixture(t);
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-01/implementer", "APP-01/reviewer"]);
  assert.equal(git(root, ["show", "feature/x:app-01.txt"]).status, 0, "実装が依頼の枝に入る");
});

test("組（designs:）を持つ作業記録: done の後に本線で機能の文書に節を足しても done の確かめ直しと現在地は確認済みのまま、成果物のバイトが変わると無効になる", async (t) => {
  const root = await designSetFixture(t);
  const result = await drive(root, mockProvider(root));
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const { validateTaskCompletion } = await import("../tools/lib/tasks.mjs");
  const { workState } = await import("../tools/lib/work-state.mjs");
  const doneTask = async () => (await taskRecords(root)).find((task) => task.id === "APP-01");
  const verificationOf = async () => (await workState(root, { session: "S-1" })).sessions.find((session) => session.id === "S-1").tasks.find((task) => task.id === "APP-01").verification;
  // 局面 F の全件の審判は審判の記録（各 AC の result の at）を書き直し、受領証の審判の値と合わなくなる（組の有無に依らない今の振る舞い）。
  // 機能の文書の変更だけを見るため、審判の記録を done の時（局面 F の記録の 1 つ前の commit）の内容に戻してから確かめる。
  const verdictPath = "work/verdict/S-1.json";
  assert.match(git(root, ["log", "-1", "--format=%s"]).stdout, /局面 F の記録/);
  await writeFile(join(root, verdictPath), git(root, ["show", `HEAD^:${verdictPath}`]).stdout);
  assert.equal(await verificationOf(), "valid", "done の時の審判の記録なら確認済み");
  // 本線（依頼の枝）で機能の文書に節を足す（後の依頼が同じ機能を直した形。見出しが変わっても終わった task は無効にならない）。
  await put(root, PER_ID_FN, `${PER_ID_FN_TEXT}\n## 後の依頼で足した節\n\n発送待ちの一覧に担当者の列を足す。\n`);
  git(root, ["add", "--", PER_ID_FN]);
  git(root, ["commit", "-q", "-m", "機能の文書に節を足す"]);
  // 新しく done にする時の検査（completed なし）は今のとおり機能の文書の変更を見て断る。終わった task の確かめ直しは受領証の固定を使う。
  await assert.rejects(validateTaskCompletion(root, await doneTask()), /Task review scope is stale/);
  await validateTaskCompletion(root, await doneTask(), { completed: true });
  assert.equal(await verificationOf(), "valid", "機能の文書の変更では現在地の確認は無効にならない");
  // 成果物のバイトを変えると、今のとおり無効になる。
  const artifact = join(root, "app-01.txt");
  await writeFile(artifact, `${await readFile(artifact, "utf8")}変えた行。\n`);
  await assert.rejects(validateTaskCompletion(root, await doneTask(), { completed: true }), /Task artifact changed: app-01\.txt/);
  assert.match(await verificationOf(), /^invalid: /, "成果物が変わると現在地の確認は無効");
});

test("組（designs:）を持つ作業記録: task の枝が組の機能の文書を変えると、merge の前に frozen-changed で止まり、依頼の枝の文書は変わらない", async (t) => {
  const root = await designSetFixture(t);
  const mock = mockProvider(root, {
    implementer: async (call) => {
      await put(call.options.cwd, PER_ID_FN, `${PER_ID_FN_TEXT}\n実装役が足した行。\n`);
      await implementDefault(call); // APP-01 は git add -A と commit
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "frozen-changed");
  assert.match(result.report.reason.text, /docs\/product\/functions\/FN-05-発送待ちの一覧\.md/);
  assert.deepEqual(mock.calls.map((call) => call.role), ["implementer"]);
  assert.equal(git(root, ["show", "feature/x:app-01.txt"], { allowFail: true }).status === 0, false, "merge しない");
  assert.equal(git(root, ["show", `feature/x:${PER_ID_FN}`]).stdout, PER_ID_FN_TEXT, "依頼の枝の機能の文書は変わらない");
});

test("組（designs:）を持つ作業記録: task の受入条件が task の機能に結ぶ要求の物でないと、provider を起こさず prerequisite で止まる", async (t) => {
  // AC-18 は REQ-09（FN-06 に結ぶ）の受入条件で、task の機能 FN-05 に結ぶ要求の物ではない。
  const root = await designSetFixture(t, { doneWhen: "AC-17 と AC-18 を確かめる" });
  const mock = mockProvider(root);
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "prerequisite");
  assert.match(result.report.reason.text, /task の受入条件が、task の機能に結ぶ要求（要求の文書の 機能 の欄）の受入条件にありません: APP-01（FN-05 に結ぶ要求の受入条件に無い: AC-18）/);
  assert.deepEqual(mock.calls, [], "provider を起こさない");
  assert.equal(git(root, ["rev-parse", "--verify", "-q", "refs/heads/drive/APP-01"], { allowFail: true }).status === 0, false, "task の枝を作らない");
});
