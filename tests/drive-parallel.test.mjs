// 駆動役（drive）の並行の試験。provider は run の注入で真似し、実 provider・Databricks には接続しない。
// git は実物を一時フォルダーの中だけで起こす（利用者の git 設定・GIT_* の環境変数を持ち込まない。tests/drive.test.mjs と同じ作り方）。
// 同時に動いたことは、偽の implementer の開始・終了の記録と待ち合わせ（相手の到着を期限付きで待つ）で確かめる。期限切れは試験を止めず、記録で判定する。
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { readJson, sha256 } from "../tools/lib/shared.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { runDrive, runDriveCommand, selectTasks, verdictRun } from "../tools/lib/drive.mjs";
import { runVerdictCommand } from "../tools/lib/verdict.mjs";
import { approveViaBoard } from "./helpers/approval-route.mjs";
import { createTask, taskRecords } from "../tools/lib/tasks.mjs";
import { validateSchema } from "../tools/lib/schema.mjs";
import { NON_FUNCTIONAL_ASPECTS } from "../tools/lib/requirements-weight.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporaryBase = await realpath(tmpdir());

// drive の git は process.env を使う。このファイルの process の中だけ、利用者の git 設定と GIT_* を外す。
const gitHome = await mkdtemp(join(temporaryBase, "harness-drive-parallel-git-"));
await mkdir(join(gitHome, "empty-hooks"), { recursive: true });
await writeFile(join(gitHome, "gitconfig"), "");
for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(gitHome, "gitconfig") });
after(async () => { assert.ok(gitHome.startsWith(`${temporaryBase}${sep}`)); await rm(gitHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const node = process.execPath;
const IDS = ["APP-01", "APP-02", "APP-03"];
// 受入条件は task の数だけ（局面 F の全件の審判に、task の無い AC を残さない）。
const CONDITIONS = ["- AC-01: 商品を保存する", "- AC-02: 日別集計する", "- AC-03: 帳票を出す"];
const requirement = (count) => `---\nstatus: accepted\n---\n# 売上\n\n## 受入条件\n\n${CONDITIONS.slice(0, count).join("\n")}\n`;
// 形 3（doc_format: 3）のまとまりの文書。要求 REQ-05 を表に置き（ID は先頭の列にしない）、受入条件の本文から指す。
const requirement3 = (count) => `---\ndoc_format: 3\npart: まとまり\nstatus: accepted\n---\n# 売上\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| 売上を扱う | REQ-05 | 機能 | 必須 | 合意 | 依頼 | — |\n\n## 受入条件\n\n${CONDITIONS.slice(0, count).map((line) => `${line}（要求: REQ-05）`).join("\n")}\n`;
// 形 3 の組の、全体に関わること（非機能の観点を全部「該当なし」で覆う。承認を止める物の残る組は、作るものの決定を承認できない）。
const shared3 = () => `---\ndoc_format: 3\npart: 全体\nstatus: draft\n---\n\n# 全体に関わること\n\n## 非機能\n\n| 決めること | 非機能ID | 観点 | 値 | 答える人 | 状態 | 出どころ | 要求 | 未決 |\n|---|---|---|---|---|---|---|---|---|\n${NON_FUNCTIONAL_ASPECTS.map((aspect, index) => `| ${aspect}の扱い | NF-${81 + index} | ${aspect} | 該当なし（合成） | 依頼者 | 合意 | 依頼 | — | — |`).join("\n")}\n`;
const product3 = () => "---\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n\n# 試験の製品 — 製品\n\n## 目標と測り方\n\n| 目標 | ID | 測り方 | 出どころ | 状態 |\n|---|---|---|---|---|\n| 依頼の業務を画面で行えるようにする | G-01 | 依頼者が画面で確かめる | 依頼 | 合意 |\n";
const ARCHITECTURE = "# 設計\n\n全体の説明。\n\n## 保存（APP-01）\n\nAC-01 の保存。\n\n## 集計（APP-02）\n\nAC-02 の日別集計。\n\n## 帳票（APP-03）\n\nAC-03 の帳票。\n";
const SESSION = `---\nid: S-1\ntitle: demo\nstatus: active\nintent: build\nprovider: claude\nphase: implement\ngate: product-intent\ngate_status: approved\nrequirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\ncheckpoint_format: 2\n---\n\n# 作業セッション: demo\n\n## Objective\n\n- 売上\n\n## Verified current state\n\n- 未確認\n\n## Next actions\n\n- 未定\n\n## Blockers and human gates\n\n- none\n`;
// 検査: 案件の cwd に実装ファイルがあれば 0。argv に `/` を含めない（案件内のファイルと見なされない）。
const checkArgv = (file) => [node, "-e", `process.exit(require("fs").existsSync("${file}")?0:1)`];
const fileOf = (task) => `${task.toLowerCase()}.txt`;
// 並行にしてよい宣言（ファイル・UC・画面の 3 種類）。ファイルは task ごとに別。
const declared = (task) => [fileOf(task), "uc:none", "screen:none"];

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function git(cwd, args, { allowFail = false } = {}) {
  const result = spawnSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", shell: false, timeout: 60_000, env: process.env });
  if (!allowFail) assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr || result.error?.message}`);
  return result;
}

/**
 * 依存の無い task を count 個（APP-01〜）。touches は task ID → 配列（無い task は宣言なし）。
 * usdMicros を渡すと、その上限の予算の方針（work/budgets/headless-policy.json）を最初の commit の前に置く。
 */
async function fixture(t, { count = 2, touches = {}, usdMicros = null, format3 = false } = {}) {
  const scratch = await mkdtemp(join(temporaryBase, "harness-drive-parallel-"));
  t.after(async () => { assert.ok(scratch.startsWith(`${temporaryBase}${sep}`)); assert.match(scratch.slice(temporaryBase.length + 1), /^harness-drive-parallel-/); await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const root = join(scratch, "project");
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  for (const path of ["harness/router.json", "harness/workloads.json", "AGENTS.md", "harness.config.json"]) await put(root, path, await readFile(join(repository, path), "utf8"));
  await put(root, ".gitignore", "tmp/\n.harness/runtime/\n");
  await put(root, "docs/product/requirements/demo.md", format3 ? requirement3(count) : requirement(count));
  if (format3) await put(root, "docs/product/requirements/02-全体に関わること.md", shared3());
  if (format3) await put(root, "docs/product/requirements/00-製品.md", product3());
  await put(root, "docs/product/architecture/demo.md", ARCHITECTURE);
  for (const name of ["ac-01", "ac-02", "ac-03"]) await put(root, `tests/${name}.test.mjs`, `// 案件のテスト ${name}\n`);
  await put(root, "work/evidence/human.md", "人が決めた記録。\n");
  await put(root, "work/sessions/S-1.md", SESSION);
  await approveViaBoard(root,{ session: "S-1", gate: "product-intent", actor: "owner", evidence: "work/evidence/human.md" });
  for (const [index, id] of IDS.slice(0, count).entries()) {
    await createTask(root, { id, title: `実装 ${id}`, session: "S-1", done_when: `${format3 ? "REQ-05 と " : ""}AC-0${index + 1} を確かめる`, ...(touches[id] ? { touches: touches[id] } : {}) });
  }
  const verdict = (...rest) => runVerdictCommand(root, rest[0], rest.slice(1));
  assert.equal((await verdict("init", "--session", "S-1")).exitCode, 0);
  for (const [index, id] of IDS.slice(0, count).entries()) {
    assert.equal((await verdict("check", "add", "--session", "S-1", "--ac", `AC-0${index + 1}`, "--kind", "test", "--file", `tests/ac-0${index + 1}.test.mjs`, "--", ...checkArgv(fileOf(id)))).exitCode, 0);
  }
  const baseline = await verdict("run", "--session", "S-1", "--expect-fail");
  assert.equal(baseline.exitCode, 0, baseline.text);
  await approveViaBoard(root,{ session: "S-1", gate: "verdict-contract", actor: "owner", evidence: "work/evidence/human.md" });
  if (usdMicros !== null) {
    await put(root, "work/evidence/budget.md", "予算の承認\n");
    await put(root, "work/budgets/headless-policy.json", { schemaVersion: 1, kind: "headless-budget", status: "approved", actor: "fixture-operator", limits: { usdMicros, creditMicros: 0 }, evidence: [{ path: "work/evidence/budget.md", sha256: sha256(await readFile(join(root, "work/evidence/budget.md"))) }] });
  }
  git(root, ["init", "-q", "-b", "main"]);
  for (const [key, value] of [["user.name", "Harness Test"], ["user.email", "harness-test@example.invalid"], ["commit.gpgSign", "false"], ["tag.gpgSign", "false"], ["core.autocrlf", "false"], ["core.hooksPath", join(gitHome, "empty-hooks")]]) git(root, ["config", key, value]);
  await put(root, ".git/info/exclude", "/tools/\n/harness/\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  git(root, ["checkout", "-q", "-b", "feature/x"]);
  return root;
}

const detect = () => ({ provider: "claude", executable: "claude-mock", source: "option" });

async function until(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((done) => setTimeout(done, 25));
  }
}

async function events(root) {
  let text = "";
  try { text = await readFile(join(root, "work/drive/S-1.jsonl"), "utf8"); } catch { return []; }
  return text.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
}

/**
 * provider の真似。implementer は開始・終了を記録し、相手の到着（arrivals が wait 以上）を期限 waitMs まで待ってから、
 * behaviour（既定は cwd に実装ファイルを書くだけ。commit は drive がする）を行う。reviewer は雛形を読んで pass の JSON を出す。
 * reviewer（task ID → 関数）を渡すと、その task の reviewer は pass の JSON を出す前にその関数を待つ。
 */
function mockProvider(root, { wait = 2, waitMs = 300, implementer = {}, reviewer = {} } = {}) {
  const calls = [];
  const track = { active: 0, max: 0, arrivals: 0, log: [] };
  const run = async (command, args, options) => {
    const role = args.includes("--agent") ? "reviewer" : "implementer";
    const task = options.env.HARNESS_DRIVE_TASK;
    calls.push({ role, task, options });
    if (role === "reviewer") {
      if (reviewer[task]) await reviewer[task]({ task, options, root });
      return { ok: true, status: 0, signal: null, stdout: await reviewPass(options), stderr: "", error: null };
    }
    track.active += 1;
    track.max = Math.max(track.max, track.active);
    track.arrivals += 1;
    track.log.push(`start:${task}`);
    await until(() => track.arrivals >= wait, waitMs);
    let result;
    try {
      result = await (implementer[task] ?? implementDefault)({ task, options, root, track });
    } finally {
      track.active -= 1;
      track.log.push(`end:${task}`);
    }
    return { ok: (result?.status ?? 0) === 0, status: 0, signal: null, stdout: "{}", stderr: "", error: null, ...result };
  };
  return { run, calls, track };
}

async function implementDefault({ task, options }) {
  await put(options.cwd, fileOf(task), `実装 ${task}\n`);
}

async function reviewPass(options) {
  const review = JSON.parse(await readFile(join(options.cwd, options.env.HARNESS_DRIVE_REVIEW), "utf8"));
  const evidence = Object.keys(review.artifactHashes).find((key) => !key.startsWith("work/")) ?? Object.keys(review.artifactHashes)[0];
  const verdict = { status: "pass", results: review.results.map((result) => ({ id: result.id, status: "pass", evidence: [evidence] })) };
  const text = `## 独立レビューの結果\n\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\`\n`;
  return JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0.1, permission_denials: [] });
}

const state = (root) => readJson(join(root, "work/drive/S-1.json"));
const taskStatus = async (root, id) => (await taskRecords(root)).find((task) => task.id === id).status;
const drive = (root, mock, options = {}) => runDrive(root, { session: "S-1", maxUsd: 1, maxIterations: 32, ...options }, { run: mock.run, detect });
const driveSchema = () => readJson(join(repository, "harness/schemas/drive.schema.json"));

/** 開始・終了の記録から、同時に動いていた implementer の最大数を数え直す（track.max と食い違わないことも見る）。 */
function overlapOf(log) {
  let active = 0, max = 0;
  for (const entry of log) { active += entry.startsWith("start:") ? 1 : -1; max = Math.max(max, active); }
  return max;
}

// ---- 重なり判定 -----------------------------------------------------------

test("touches が交わる 2 つの task は同時に起きず hold に理由と相手が出て、宣言の欠けた task は 1 本だけで走り、全部 done", async (t) => {
  // APP-02 は APP-01 のファイルを大文字で宣言する（リテラル同士は大文字小文字を区別せずに交わる。`/` を含まないワイルドカードは判定できない形なので使わない）。
  // APP-02 は自分の実装ファイル app-02.txt も宣言する（変更 ⊆ 宣言の検査に掛からないように。交わるのは APP-01.TXT だけ）
  const root = await fixture(t, { count: 3, touches: { "APP-01": declared("APP-01"), "APP-02": ["APP-01.TXT", fileOf("APP-02"), "uc:none", "screen:none"] } });
  const mock = mockProvider(root, { waitMs: 300 });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  for (const id of IDS) assert.equal(await taskStatus(root, id), "done", id);
  assert.equal(mock.track.max, 1, `同時に動いた implementer: ${mock.track.log.join(" ")}`);
  assert.equal(overlapOf(mock.track.log), 1);
  assert.deepEqual(mock.track.log, ["start:APP-01", "end:APP-01", "start:APP-02", "end:APP-02", "start:APP-03", "end:APP-03"]);
  const all = await events(root);
  const holds = all.filter((entry) => entry.event === "hold");
  const overlap = holds.find((entry) => entry.task === "APP-02");
  assert.ok(overlap, JSON.stringify(holds));
  assert.equal(overlap.reason, "overlap");
  assert.equal(overlap.with, "APP-01");
  assert.deepEqual(overlap.values, ["APP-01.TXT", "app-01.txt"]);
  const undeclared = holds.filter((entry) => entry.task === "APP-03");
  assert.ok(undeclared.length >= 1, JSON.stringify(holds));
  assert.ok(undeclared.every((entry) => entry.reason === "undeclared" && entry.owner === "APP-03"), JSON.stringify(undeclared));
  assert.deepEqual(undeclared[0].values, ["file", "uc", "screen"]);
  assert.equal(holds.filter((entry) => entry.task === "APP-02").length, 1, "同じ理由の hold は 1 回だけ");
  // select の concurrent は、起こした時に動いていた task（ここでは常に無し）
  assert.deepEqual(all.filter((entry) => entry.event === "select").map((entry) => `${entry.task}:${entry.concurrent.join(",")}`), ["APP-01:", "APP-02:", "APP-03:"]);
  const saved = await state(root);
  assert.equal(saved.budgets.maxParallel, 2);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

// ---- 上限 -------------------------------------------------------------------

test("交わらない 3 つの task を --max-parallel 2 で走らせると同時に動く implementer は最大 2 で、3 つとも done（--dry-run は組と上限の理由を出す）", async (t) => {
  const root = await fixture(t, { count: 3, touches: Object.fromEntries(IDS.map((id) => [id, declared(id)])) });
  const mock = mockProvider(root, { wait: 2, waitMs: 30_000 });
  const dry = await runDriveCommand(root, ["--session", "S-1", "--max-usd", "1", "--max-parallel", "2", "--dry-run"], { run: mock.run, detect });
  assert.equal(dry.exitCode, 0, dry.text);
  assert.equal(dry.report.next, "APP-01");
  assert.deepEqual(dry.report.parallel, ["APP-01", "APP-02"]);
  assert.deepEqual(dry.report.holds, [{ task: "APP-03", reason: "limit" }]);
  assert.equal(dry.report.maxParallel, 2);
  assert.equal(existsSync(join(root, "work/drive")), false, "dry-run は何も書かない");
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  for (const id of IDS) assert.equal(await taskStatus(root, id), "done", id);
  assert.equal(mock.track.max, 2, `同時に動いた implementer: ${mock.track.log.join(" ")}`);
  assert.equal(overlapOf(mock.track.log), 2);
  assert.deepEqual(mock.track.log.slice(0, 2).sort(), ["start:APP-01", "start:APP-02"], "片方の起動の間にもう片方が起動した");
  const all = await events(root);
  const selects = all.filter((entry) => entry.event === "select");
  assert.deepEqual(selects.slice(0, 2).map((entry) => `${entry.task}:${entry.concurrent.join(",")}`), ["APP-01:", "APP-02:APP-01"]);
  assert.equal(all.filter((entry) => entry.event === "hold").length, 0, "上限で待つだけの task は hold に書かない");
  const saved = await state(root);
  assert.deepEqual(saved.iterations.map((iteration) => iteration.number), saved.iterations.map((_, index) => index + 1), "反復の番号は重ならない");
  const launches = all.filter((entry) => entry.event === "launch");
  assert.equal(launches.length, saved.iterations.length);
  for (const id of IDS) assert.ok(existsSync(join(root, fileOf(id))), `${id} の実装が依頼の枝に入った`);
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "", "drive/ の枝は片付けた");
  assert.equal(git(root, ["status", "--porcelain"]).stdout.trim(), "", "記録も commit 済み（一時ファイルを含めない）");
  assert.equal(git(root, ["log", "--name-only", "--format=", "feature/x", "--", "work"]).stdout.split("\n").some((path) => /\.tmp-/.test(path)), false, "書き込みの途中の一時ファイルを commit しない");
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
  // 引数の検査（1〜4 の整数）
  for (const bad of ["0", "5", "1.5", "x"]) await assert.rejects(runDriveCommand(root, ["--session", "S-1", "--max-parallel", bad, "--dry-run"]), /--max-parallel/, bad);
  await assert.rejects(runDriveCommand(root, ["--session", "S-1", "--max-parallel", "--dry-run"]), /--max-parallel には値が要ります/);
});

test("--max-parallel 1 と --once では交わらない task でも同時に動かない", async (t) => {
  const touches = Object.fromEntries(IDS.map((id) => [id, declared(id)]));
  const serial = await fixture(t, { count: 3, touches });
  const one = mockProvider(serial, { wait: 2, waitMs: 300 });
  const result = await drive(serial, one, { maxParallel: 1 });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  for (const id of IDS) assert.equal(await taskStatus(serial, id), "done", id);
  assert.equal(one.track.max, 1, one.track.log.join(" "));
  assert.deepEqual(one.track.log, ["start:APP-01", "end:APP-01", "start:APP-02", "end:APP-02", "start:APP-03", "end:APP-03"]);
  assert.equal((await state(serial)).budgets.maxParallel, 1);

  const once = await fixture(t, { count: 3, touches });
  const mock = mockProvider(once, { wait: 2, waitMs: 300 });
  const stopped = await drive(once, mock, { once: true, maxParallel: 4 });
  assert.equal(stopped.exitCode, 0, JSON.stringify(stopped.report));
  assert.equal(stopped.report.reason.code, "once");
  assert.equal(mock.track.max, 1);
  assert.deepEqual(mock.calls.map((call) => `${call.task}/${call.role}`), ["APP-01/implementer", "APP-01/reviewer"]);
  assert.equal(await taskStatus(once, "APP-02"), "planned");
  const saved = await state(once);
  assert.equal(saved.budgets.maxParallel, 1, "--once は 1");
  assert.deepEqual(saved.stops, [{ code: "once", text: "--once: task APP-01 を done にしたので止まります。" }]);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

// ---- 片方が失敗した時 -----------------------------------------------------------

test("同時に動く 2 つのうち片方の implementer が失敗すると、もう片方は done まで進み、3 つ目は起こさず、失敗した task の理由・終了 1 で止まる", async (t) => {
  const root = await fixture(t, { count: 3, touches: Object.fromEntries(IDS.map((id) => [id, declared(id)])) });
  let sawFailure = null;
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      "APP-01": async () => ({ status: 1 }),
      "APP-02": async (call) => {
        // 相手の失敗（exit の出来事）が記録されてから進む（相手の停止の後も動き続けることを確かめる）
        sawFailure = await until(async () => (await events(root)).some((entry) => entry.event === "exit" && entry.task === "APP-01" && entry.exitCode === 1), 30_000);
        await new Promise((done) => setTimeout(done, 200));
        await implementDefault(call);
      },
    },
  });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(sawFailure, true, "APP-01 の失敗の後に APP-02 が進んだ");
  assert.equal(mock.track.max, 2, mock.track.log.join(" "));
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.status, "stopped");
  assert.equal(result.report.reason.code, "provider-exit");
  assert.match(result.report.reason.text, /implementer が終了コード 1/);
  assert.equal(await taskStatus(root, "APP-02"), "done", "もう片方は done まで進む");
  assert.equal(await taskStatus(root, "APP-03"), "planned", "3 つ目は起こさない");
  assert.ok(!mock.calls.some((call) => call.task === "APP-03"), "APP-03 の provider は起こさない");
  assert.ok(!(await events(root)).some((entry) => entry.event === "select" && entry.task === "APP-03"));
  const saved = await state(root);
  assert.equal(saved.status, "stopped");
  assert.equal(saved.stops.length, 1);
  assert.equal(saved.stops[0].task, "APP-01");
  assert.equal(saved.stops[0].code, "provider-exit");
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
  assert.equal((await events(root)).filter((entry) => entry.event === "stop").length, 1, "drive の停止は 1 回だけ");
  assert.match(await readFile(join(root, "work/sessions/S-1.md"), "utf8"), /駆動役が止まりました（provider-exit） task APP-01/);
  assert.equal(git(root, ["status", "--porcelain", "--", "work"]).stdout.trim(), "", "記録は commit 済み");
});

const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const BAD_TASK = "---\nid: BAD-01\n---\n"; // title などの欠けた task の記録（taskRecords が Missing task field で例外にする）

test("片方の task が終わる間際（受領証の後）にもう片方が止まっても、3 つ目の task は起こさない（選び直しの間に積まれた停止を見直す）", async (t) => {
  const root = await fixture(t, { count: 3, touches: Object.fromEntries(IDS.map((id) => [id, declared(id)])) });
  let sawDone = null;
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      // APP-02 の受領証（seal）の後に失敗する。APP-02 の lane は done・記録の commit・片付けを残しているので、
      // その lane が終わって選び直す前に APP-01 の停止が積まれる（時間の幅に頼らない）。
      "APP-01": async () => {
        sawDone = await until(async () => (await events(root)).some((entry) => entry.event === "seal" && entry.task === "APP-02"), 60_000);
        return { status: 1 };
      },
    },
  });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(sawDone, true, "APP-02 の seal の後に APP-01 が失敗した");
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "provider-exit");
  assert.equal(await taskStatus(root, "APP-02"), "done");
  assert.equal(await taskStatus(root, "APP-03"), "planned", "3 つ目は起こさない");
  assert.deepEqual(mock.calls.filter((call) => call.task === "APP-03").map((call) => call.role), [], "APP-03 の implementer・reviewer は起こさない");
  const all = await events(root);
  assert.deepEqual(all.filter((entry) => entry.event === "select").map((entry) => entry.task), ["APP-01", "APP-02"], "APP-03 の select は無い");
  const saved = await state(root);
  assert.deepEqual(saved.stops.map((item) => `${item.task}:${item.code}`), ["APP-01:provider-exit"]);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

test("選び直しの途中で例外が出ても、動いている lane が終わるのを待ってから例外を返し、返った後に記録が増えない", async (t) => {
  const root = await fixture(t, { count: 2, touches: { "APP-01": declared("APP-01"), "APP-02": declared("APP-02") } });
  let wrote = false;
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      // APP-01 が done になったら壊れた task の記録を本線に置き（drive の選び直しが読む）、しばらく動き続ける
      "APP-02": async (call) => {
        wrote = await until(async () => (await events(root)).some((entry) => entry.event === "done" && entry.task === "APP-01"), 60_000);
        if (wrote) await writeFile(join(root, "work/tasks/BAD-01.md"), BAD_TASK);
        await delay(1500);
        await implementDefault(call);
      },
    },
  });
  await assert.rejects(drive(root, mock, { maxParallel: 2 }), /Missing task field/);
  assert.equal(wrote, true);
  assert.equal(mock.track.active, 0, `drive が返った時に動いている implementer: ${mock.track.log.join(" ")}`);
  assert.deepEqual(mock.track.log.slice(-1), ["end:APP-02"]);
  assert.equal(existsSync(join(root, "work/drive/S-1.json.lock")), false, "状態の lock は外れている");
  const before = (await events(root)).length;
  const savedBefore = await readFile(join(root, "work/drive/S-1.json"), "utf8");
  await delay(1000);
  assert.equal((await events(root)).length, before, "返った後に出来事が増えない");
  assert.equal(await readFile(join(root, "work/drive/S-1.json"), "utf8"), savedBefore, "返った後に状態が変わらない");
  const saved = JSON.parse(savedBefore);
  assert.equal(saved.status, "stopped");
  assert.equal(saved.reason.code, "error");
  assert.match(saved.reason.text, /Missing task field/);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

test("lane の例外と他の lane の停止が重なると例外で返り、他の lane の停止は状態の stops に残る", async (t) => {
  const root = await fixture(t, { count: 2, touches: { "APP-01": declared("APP-01"), "APP-02": declared("APP-02") } });
  let sawFailure = null;
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      "APP-01": async () => ({ status: 1 }),
      // APP-01 の停止の後に壊れた task の記録を置く（APP-02 の lane はこの後の taskRecords で例外になる）
      "APP-02": async (call) => {
        sawFailure = await until(async () => (await events(root)).some((entry) => entry.event === "exit" && entry.task === "APP-01" && entry.exitCode === 1), 30_000);
        await delay(200);
        await writeFile(join(root, "work/tasks/BAD-01.md"), BAD_TASK);
        await implementDefault(call);
      },
    },
  });
  await assert.rejects(drive(root, mock, { maxParallel: 2 }), /Missing task field/);
  assert.equal(sawFailure, true);
  assert.equal(mock.track.active, 0);
  const saved = await state(root);
  assert.equal(saved.status, "stopped");
  assert.equal(saved.reason.code, "error");
  assert.deepEqual(saved.stops.map((item) => `${item.task}:${item.code}`), ["APP-01:provider-exit"], "他の lane の停止が消えない");
  assert.match(saved.stops[0].text, /implementer が終了コード 1/);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
  assert.equal((await events(root)).filter((entry) => entry.event === "stop").length, 1, "drive の停止は 1 回だけ");
});

test("審判の順番待ちの中で verdictRun を呼ぶと、自分を待って止まらずに例外になる", async (t) => {
  const scratch = await mkdtemp(join(temporaryBase, "harness-drive-parallel-"));
  t.after(async () => { assert.ok(scratch.startsWith(`${temporaryBase}${sep}`)); await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  let tail = Promise.resolve();
  const verdictQueue = (action) => { const result = tail.then(() => action()); tail = result.catch(() => {}); return result; };
  const verdictHeld = new AsyncLocalStorage();
  const ctx = { root: scratch, verdictHeld, serial: { verdict: verdictQueue } };
  const timeout = (promise) => Promise.race([promise, delay(5000).then(() => { throw new Error("待ったまま止まった"); })]);
  // drive の merge から done までと同じ握り方（順番待ちの中で印を付ける）
  const nested = verdictQueue(() => verdictHeld.run(true, () => verdictRun(ctx, ["--session", "S-1"])));
  await assert.rejects(timeout(nested), /審判の順番待ちの中で verdictRun/);
  // 印の外からは順番待ちを通って審判に届く（ここでは記録が無いので、審判の側の結果か失敗）
  const outside = await timeout(verdictRun(ctx, ["--session", "S-1"])).then(() => null, (error) => error);
  assert.ok(!outside || !/審判の順番待ちの中|待ったまま/.test(outside.message), outside?.message);
});

// ---- merge の順序と衝突 ----------------------------------------------------------

test("後に起きた task が先に審判を終えると先に merge され、後の枝は squash で入り、両方が本線の審判を経て done、審判の記録に両方の結果が残る", async (t) => {
  const root = await fixture(t, { count: 2, touches: { "APP-01": declared("APP-01"), "APP-02": declared("APP-02") } });
  let waited = null;
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      "APP-01": async (call) => {
        waited = await until(async () => (await events(root)).some((entry) => entry.event === "merge" && entry.task === "APP-02"), 60_000);
        await implementDefault(call);
      },
    },
  });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(waited, true, "APP-02 の merge を待ってから APP-01 が実装した");
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  const all = await events(root);
  assert.deepEqual(all.filter((entry) => entry.event === "merge").map((entry) => `${entry.task}:${entry.mode}`), ["APP-02:ff", "APP-01:squash"]);
  // ff で入れた枝は -d で消え（forced: false）、squash で入れた枝だけ drive が -D で消す（forced: true。実際に消えた時だけ）。
  assert.deepEqual(all.filter((entry) => entry.event === "cleanup").map((entry) => `${entry.task}:${entry.forced}:${entry.branchDeleted}`), ["APP-02:false:true", "APP-01:true:true"]);
  // 1 回目の順番待ちの中の本線の審判（記録する）。reviewer は順番待ちの外なので、APP-01 の merge が APP-02 の done の前か後かは時間に依る。
  // 後なら APP-01 の本線の審判が done 済みの APP-02 も回し（APP-01:APP-02）、前なら APP-02 の seal の前の再確認（APP-02、印 recheck。記録しない）が
  // APP-01 の merge の後の本線で APP-02 の AC を回す。どちらでも、APP-01 の merge の後の本線で APP-02 の AC が合格していることを見る。
  const confirms = all.filter((entry) => entry.event === "post-merge-verdict" && !entry.recheck).map((entry) => `${entry.task}:${entry.target}:${entry.status}`);
  assert.deepEqual(confirms.slice(0, 2), ["APP-02:APP-02:pass", "APP-01:APP-01:pass"]);
  assert.ok(confirms.length === 2 || (confirms.length === 3 && confirms[2] === "APP-01:APP-02:pass"), JSON.stringify(confirms));
  const merge01 = all.findIndex((entry) => entry.event === "merge" && entry.task === "APP-01");
  const after01 = all.slice(merge01).filter((entry) => entry.event === "post-merge-verdict" && entry.target === "APP-02");
  assert.ok(after01.length >= 1 && after01.every((entry) => entry.status === "pass"), `APP-01 の merge の後の本線で APP-02 の AC が合格: ${JSON.stringify(after01)}`);
  assert.ok(all.filter((entry) => entry.event === "post-merge-verdict" && entry.recheck).every((entry) => entry.status === "pass" && entry.target === entry.task), "再確認は自分の AC だけで、合格");
  // worktree の回帰は worktree を切った時に done だった task だけ（APP-01 の worktree に APP-02 の実装は無いので、APP-02 を回さない）
  assert.deepEqual(all.filter((entry) => entry.event === "regression"), []);
  for (const id of ["APP-01", "APP-02"]) assert.equal(await taskStatus(root, id), "done", id);
  const verdict = await readJson(join(root, "work/verdict/S-1.json"));
  for (const ac of ["AC-01", "AC-02"]) {
    const item = verdict.items.find((entry) => entry.ac === ac);
    assert.equal(item.result.status, "pass", ac);
    assert.equal(item.result.cwd, undefined, `${ac}: 本線の結果`);
  }
  assert.match(git(root, ["show", "feature/x:app-01.txt"]).stdout, /実装 APP-01/);
  assert.match(git(root, ["show", "feature/x:app-02.txt"]).stdout, /実装 APP-02/);
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("先に merge した task の reviewer の間に、後の task の worktree の審判が待たずに終わり、審判の記録は変わらず、両方 done・merge は 1 本ずつ", async (t) => {
  const root = await fixture(t, { count: 2, touches: { "APP-01": declared("APP-01"), "APP-02": declared("APP-02") } });
  const verdictPath = join(root, "work/verdict/S-1.json");
  let waited = null;
  let implementerWaited = null;
  let launchWaited = null;
  const hashes = {};
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      "APP-01": async (call) => {
        implementerWaited = await until(async () => (await events(root)).some((entry) => entry.event === "merge" && entry.task === "APP-02"), 60_000);
        // merge の後の本線の確認・review-context の間に審判が終わると「reviewer の間」を示せないので、APP-02 の reviewer の起動も待つ。
        launchWaited = await until(async () => (await events(root)).some((entry) => entry.event === "launch" && entry.task === "APP-02" && entry.role === "reviewer"), 60_000);
        await implementDefault(call);
      },
    },
    reviewer: {
      // APP-02 の reviewer（merge から done の間）の中で、APP-01 の worktree の審判（出来事 verdict）を期限 15 秒で待つ。
      "APP-02": async () => {
        hashes.before = sha256(await readFile(verdictPath));
        waited = await until(async () => (await events(root)).some((entry) => entry.event === "verdict" && entry.task === "APP-01"), 15_000);
        hashes.after = sha256(await readFile(verdictPath));
      },
    },
  });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(implementerWaited, true, "APP-02 の merge を待ってから APP-01 が実装した");
  assert.equal(launchWaited, true, "APP-02 の reviewer の起動を待ってから APP-01 が実装した");
  assert.equal(waited, true, "APP-02 の reviewer の間に APP-01 の worktree の審判が終わった");
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  const all = await events(root);
  const indexOf = (predicate, label) => { const index = all.findIndex(predicate); assert.ok(index >= 0, label); return index; };
  const launchReviewer = indexOf((entry) => entry.event === "launch" && entry.task === "APP-02" && entry.role === "reviewer", "APP-02 の reviewer の launch");
  const judged = indexOf((entry) => entry.event === "verdict" && entry.task === "APP-01", "APP-01 の worktree の審判");
  const reviewed = indexOf((entry) => entry.event === "review" && entry.task === "APP-02", "APP-02 の review");
  assert.ok(launchReviewer < judged && judged < reviewed, `launch(APP-02 reviewer)=${launchReviewer} < verdict(APP-01)=${judged} < review(APP-02)=${reviewed}`);
  assert.equal(all[judged].status, "pass");
  assert.equal(hashes.before, hashes.after, "reviewer の前後で審判の記録が変わらない（worktree の審判は記録を書かない）");
  assert.deepEqual(all.filter((entry) => entry.event === "seal" && entry.ok === false), [], "seal-failed が無い");
  for (const id of ["APP-01", "APP-02"]) assert.equal(await taskStatus(root, id), "done", id);
  // 本線を触る所は 1 本ずつ。順番待ちは 2 回（merge から review worktree を切るまで・review worktree を消してから片付けまで）に
  // 分かれ、APP-01 の merge は APP-02 の片付けの後とは限らない（APP-02 の reviewer の間に進んでよい）ので、区間が重ならないことで見る。
  const sections = assertSerialSections(all, "reviewer の間の worktree の審判");
  assert.deepEqual(sections.map((section) => `${section.task}:${section.phase}`).sort(), ["APP-01:1", "APP-01:2", "APP-02:1", "APP-02:2"]);
  // 本線の審判の結果だけが記録に残る（cwd 付きの result は書かない）
  const verdict = await readJson(verdictPath);
  for (const ac of ["AC-01", "AC-02"]) assert.equal(verdict.items.find((entry) => entry.ac === ac).result.cwd, undefined, ac);
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

/**
 * 順番待ちの中（本線 → 審判）で書く出来事の区間。1 回目: merge（再開なら最初の post-merge-verdict）から review worktree を切る（review-worktree の add）まで。
 * 2 回目: review worktree を消す（review-worktree の remove）から cleanup まで。戻り値 [{ task, phase, start, end }]（出来事の添字）。
 */
function heldSections(all) {
  const sections = [];
  const open = new Map();
  all.forEach((entry, index) => {
    if (entry.event === "merge" && entry.mode !== "conflict") open.set(`${entry.task}:1`, index);
    if (entry.event === "review-worktree" && entry.step === "add" && open.has(`${entry.task}:1`)) {
      sections.push({ task: entry.task, phase: 1, start: open.get(`${entry.task}:1`), end: index });
      open.delete(`${entry.task}:1`);
    }
    if (entry.event === "review-worktree" && entry.step === "remove") open.set(`${entry.task}:2`, index);
    if (entry.event === "cleanup" && open.has(`${entry.task}:2`)) {
      sections.push({ task: entry.task, phase: 2, start: open.get(`${entry.task}:2`), end: index });
      open.delete(`${entry.task}:2`);
    }
  });
  return sections;
}

/** 順番待ちの区間が重ならない（1 本ずつ）。 */
function assertSerialSections(all, label) {
  const sections = heldSections(all).sort((a, b) => a.start - b.start);
  assert.ok(sections.length > 0, `${label}: 順番待ちの区間が見つからない`);
  for (let index = 1; index < sections.length; index += 1) {
    const [before, after] = [sections[index - 1], sections[index]];
    assert.ok(before.end < after.start, `${label}: ${before.task} の ${before.phase} 回目（${before.start}〜${before.end}）と ${after.task} の ${after.phase} 回目（${after.start}〜${after.end}）が重なる`);
  }
  return sections;
}

test("先に merge した task の reviewer の間に、並行の lane が drive/ の枝を消し（APP-02 の片付け）・作る（APP-03 の worktree）ても reviewer-modified にならず、全部 done", async (t) => {
  const root = await fixture(t, { count: 3, touches: { "APP-01": declared("APP-01"), "APP-02": declared("APP-02"), "APP-03": declared("APP-03") } });
  let waited = null;
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      "APP-02": async (call) => {
        await until(async () => (await events(root)).some((entry) => entry.event === "launch" && entry.task === "APP-01" && entry.role === "reviewer"), 60_000);
        await implementDefault(call);
      },
    },
    reviewer: {
      // APP-01 の reviewer の中で、APP-02 が done になって drive/APP-02 を消し、空いた lane で APP-03 が drive/APP-03 を作るまで待つ。
      "APP-01": async () => {
        waited = await until(async () => {
          const all = await events(root);
          return all.some((entry) => entry.event === "cleanup" && entry.task === "APP-02" && entry.branchDeleted)
            && all.some((entry) => entry.event === "worktree" && entry.task === "APP-03");
        }, 60_000);
      },
    },
  });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(waited, true, "APP-01 の reviewer の間に drive/APP-02 が消え、drive/APP-03 ができた");
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  const all = await events(root);
  assert.deepEqual(all.filter((entry) => entry.event === "stop" && entry.reason?.code === "reviewer-modified"), []);
  for (const id of ["APP-01", "APP-02", "APP-03"]) assert.equal(await taskStatus(root, id), "done", id);
  assert.equal(git(root, ["branch", "--list", "drive/*"]).stdout.trim(), "", "drive/ の枝は drive が片付けた");
});

test("先に merge した task の reviewer の間に後の task の merge と本線の審判が進み、審判の記録の bytes が変わっても seal-failed が無く両方 done、reviewer は review worktree で動き、終わった後に review worktree が残らない", async (t) => {
  const root = await fixture(t, { count: 2, touches: { "APP-01": declared("APP-01"), "APP-02": declared("APP-02") } });
  const verdictPath = join(root, "work/verdict/S-1.json");
  let launchWaited = null;
  let waited = null;
  const bytes = {};
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      // APP-02 は APP-01 の reviewer の起動を待ってから実装する（APP-01 が先に merge する）。
      "APP-02": async (call) => {
        launchWaited = await until(async () => (await events(root)).some((entry) => entry.event === "launch" && entry.task === "APP-01" && entry.role === "reviewer"), 60_000);
        await implementDefault(call);
      },
    },
    reviewer: {
      // APP-01 の reviewer の中で、APP-02 の merge と本線の審判（post-merge-verdict）を期限 15 秒で待つ。順番待ちの中で reviewer が動くと待ちきれない。
      "APP-01": async () => {
        bytes.before = await readFile(verdictPath, "utf8");
        waited = await until(async () => {
          const all = await events(root);
          return all.some((entry) => entry.event === "merge" && entry.task === "APP-02") && all.some((entry) => entry.event === "post-merge-verdict" && entry.task === "APP-02" && !entry.recheck);
        }, 15_000);
        bytes.after = await readFile(verdictPath, "utf8");
      },
    },
  });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(launchWaited, true, "APP-01 の reviewer の起動を待ってから APP-02 が実装した");
  assert.equal(waited, true, "APP-01 の reviewer の間に APP-02 の merge と本線の審判が終わった");
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  const all = await events(root);
  const indexOf = (predicate, label) => { const index = all.findIndex(predicate); assert.ok(index >= 0, label); return index; };
  const launch01 = indexOf((entry) => entry.event === "launch" && entry.task === "APP-01" && entry.role === "reviewer", "APP-01 の reviewer の launch");
  const merge02 = indexOf((entry) => entry.event === "merge" && entry.task === "APP-02", "APP-02 の merge");
  const confirm02 = indexOf((entry) => entry.event === "post-merge-verdict" && entry.task === "APP-02" && !entry.recheck, "APP-02 の本線の審判");
  const review01 = indexOf((entry) => entry.event === "review" && entry.task === "APP-01", "APP-01 の review");
  assert.ok(launch01 < merge02 && merge02 < confirm02 && confirm02 < review01, `launch(APP-01 reviewer)=${launch01} < merge(APP-02)=${merge02} < post-merge-verdict(APP-02)=${confirm02} < review(APP-01)=${review01}`);
  assert.notEqual(bytes.before, bytes.after, "APP-01 の reviewer の間に本線の審判（APP-02）が審判の記録を書いた");
  assert.deepEqual(all.filter((entry) => entry.event === "seal" && entry.ok === false), [], "seal-failed が無い");
  for (const id of ["APP-01", "APP-02"]) assert.equal(await taskStatus(root, id), "done", id);
  // reviewer の間に本線が進んだ APP-01 は、seal の前にその task の AC を本線で記録せずに回し直した（印 recheck）。
  const recheck01 = all.filter((entry) => entry.event === "post-merge-verdict" && entry.task === "APP-01" && entry.recheck === true);
  assert.equal(recheck01.length, 1, JSON.stringify(recheck01));
  assert.deepEqual([recheck01[0].target, recheck01[0].status, recheck01[0].exitCode], ["APP-01", "pass", 0]);
  const seal01 = indexOf((entry) => entry.event === "seal" && entry.task === "APP-01", "APP-01 の seal");
  assert.ok(all.indexOf(recheck01[0]) < seal01, "再確認は seal の前");
  // reviewer の cwd は review worktree（両方の task とも）
  for (const id of ["APP-01", "APP-02"]) {
    const call = mock.calls.find((entry) => entry.role === "reviewer" && entry.task === id);
    assert.equal(call.options.cwd, join(root, "tmp", "worktrees", `${id}.review`), id);
    const launch = all.find((entry) => entry.event === "launch" && entry.task === id && entry.role === "reviewer");
    assert.equal(launch.cwd, `tmp/worktrees/${id}.review`, id);
    const steps = all.filter((entry) => entry.event === "review-worktree" && entry.task === id);
    assert.deepEqual(steps.map((entry) => `${entry.step}:${entry.worktree}:${entry.step === "remove" ? entry.removed : ""}`), [`add:tmp/worktrees/${id}.review:`, `remove:tmp/worktrees/${id}.review:true`], id);
    assert.equal(existsSync(join(root, "tmp", "worktrees", `${id}.review`)), false, `${id} の review worktree は残らない`);
  }
  assert.deepEqual(git(root, ["worktree", "list", "--porcelain"]).stdout.split("\n").filter((line) => line.startsWith("worktree ")).length, 1, "本線の worktree だけが残る");
  // 順番待ちの区間（merge から review worktree を切るまで・review worktree を消してから片付けまで）は 1 本ずつ
  assertSerialSections(all, "reviewer の間の merge と本線の審判");
  const saved = await state(root);
  for (const id of ["APP-01", "APP-02"]) assert.match(saved.tasks[id].reviewHead ?? "", /^[a-f0-9]{40,64}$/, `${id} の reviewHead`);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

// ---- 同じ AC を書いた task は並行にしない ----------------------------------------------

test("同じ AC を done_when に書いた 2 つの task は、touches が交わらなくても並行に選ばれず hold（shared-ac）に共有した AC が出る", async (t) => {
  const record = (id, done_when, status = "planned") => ({ id, status, touches: declared(id), depends_on: [], session: "S-1", done_when });
  const records = [record("APP-01", "AC-01 を確かめる"), record("APP-02", "AC-01 と AC-02 を確かめる"), record("APP-03", "AC-03 を確かめる")];
  const picked = selectTasks(records, "S-1", { limit: 3 });
  assert.deepEqual(picked.start.map((task) => task.id), ["APP-01", "APP-03"]);
  assert.deepEqual(picked.holds, [{ task: "APP-02", reason: "shared-ac", with: "APP-01", values: ["AC-01"] }]);
  // 動いている task と AC を共有する task も同じ
  const running = selectTasks([record("APP-01", "AC-01 を確かめる", "running"), record("APP-02", "AC-01 と AC-02 を確かめる")], "S-1", { running: ["APP-01"], limit: 2 });
  assert.deepEqual(running.start, []);
  assert.deepEqual(running.holds, [{ task: "APP-02", reason: "shared-ac", with: "APP-01", values: ["AC-01"] }]);
  // 試運転（--dry-run）でも組に入らず holds に出る
  const root = await fixture(t, { count: 2, touches: { "APP-01": declared("APP-01"), "APP-02": declared("APP-02") } });
  const task = (await taskRecords(root)).find((entry) => entry.id === "APP-02");
  const text = await readFile(task.path, "utf8");
  const changed = text.replace(`done_when: ${JSON.stringify(task.done_when)}`, `done_when: ${JSON.stringify("AC-01 と AC-02 を確かめる")}`);
  assert.notEqual(changed, text, "done_when の行を書き換えた");
  await writeFile(task.path, changed);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "APP-02 も AC-01 を書く"]);
  const dry = await runDriveCommand(root, ["--session", "S-1", "--max-usd", "1", "--max-parallel", "2", "--dry-run"], { detect });
  assert.equal(dry.exitCode, 0, dry.text);
  assert.deepEqual(dry.report.parallel, ["APP-01"]);
  assert.deepEqual(dry.report.holds, [{ task: "APP-02", reason: "shared-ac", with: "APP-01", values: ["AC-01"] }]);
});

test("形 3 の要件では done_when の要求の ID（REQ-05）を受入 ID と数えず、試運転の前提検査を通り、同じ REQ を書いた task 同士を shared-ac で止めない", async (t) => {
  const record = (id, done_when, status = "planned") => ({ id, status, touches: declared(id), depends_on: [], session: "S-1", done_when });
  const records = [record("APP-01", "REQ-05 と AC-01 を確かめる"), record("APP-02", "REQ-05 と AC-02 を確かめる")];
  // 形 2（format3 の指定なし）は今と同じく、ID の形の語を全部比べる
  assert.deepEqual(selectTasks(records, "S-1", { limit: 2 }).holds, [{ task: "APP-02", reason: "shared-ac", with: "APP-01", values: ["REQ-05"] }]);
  const picked = selectTasks(records, "S-1", { limit: 2, format3: true });
  assert.deepEqual([picked.start.map((task) => task.id), picked.holds], [["APP-01", "APP-02"], []]);
  // 形 3 でも同じ AC を書いた task 同士は止める
  const sharedAc = selectTasks([record("APP-01", "REQ-05 と AC-01 を確かめる"), record("APP-02", "REQ-06 と AC-01 を確かめる")], "S-1", { limit: 2, format3: true });
  assert.deepEqual(sharedAc.holds, [{ task: "APP-02", reason: "shared-ac", with: "APP-01", values: ["AC-01"] }]);
  // 試運転（--dry-run）: 要件が形 3 のまとまりの文書で、両方の task の done_when に REQ-05 がある
  const root = await fixture(t, { count: 2, format3: true, touches: { "APP-01": declared("APP-01"), "APP-02": declared("APP-02") } });
  const dry = await runDriveCommand(root, ["--session", "S-1", "--max-usd", "1", "--max-parallel", "2", "--dry-run"], { detect });
  assert.equal(dry.exitCode, 0, dry.text);
  assert.deepEqual(dry.report.parallel, ["APP-01", "APP-02"]);
  assert.deepEqual(dry.report.holds, []);
});

// done 済みの task と AC を共有する task は、自分の本線の審判（confirmOnMainline は done 済みの task の AC も記録付きで回す）が
// 他の task の受領証の digest を変えうる。また他の task の本線の審判が done 済みの task の AC を回すと、その task の digest も変わる。
// そのため 1 本だけで走らせる（動いている task があれば hold、無ければ alone）。
test("done 済みの task と AC を共有する task は 1 本だけで走る（動いている task があれば hold shared-ac、無ければ alone で他を起こさない）", async (t) => {
  const record = (id, done_when, status = "planned") => ({ id, status, touches: declared(id), depends_on: [], session: "S-1", done_when });
  // 例: APP-01 done（AC-01）、APP-02 planned（AC-01, AC-02）、APP-03 planned（AC-03）、上限 2
  const records = [record("APP-01", "AC-01 を確かめる", "done"), record("APP-02", "AC-01 と AC-02 を確かめる"), record("APP-03", "AC-03 を確かめる")];
  const picked = selectTasks(records, "S-1", { limit: 2 });
  assert.deepEqual(picked.start.map((task) => task.id), ["APP-02"], "APP-02 だけを起こす");
  assert.equal(picked.alone, true, "APP-02 は 1 本だけで走る");
  assert.deepEqual(picked.holds, [{ task: "APP-03", reason: "alone", with: "APP-02" }]);
  // 動いている task（APP-03）がある時は、APP-02 を起こさず shared-ac で hold（with は共有する done 済みの task）
  const running = selectTasks([record("APP-01", "AC-01 を確かめる", "done"), record("APP-02", "AC-01 と AC-02 を確かめる"), record("APP-03", "AC-03 を確かめる", "running")], "S-1", { running: ["APP-03"], limit: 2 });
  assert.deepEqual(running.start, []);
  assert.deepEqual(running.holds, [{ task: "APP-02", reason: "shared-ac", with: "APP-01", values: ["AC-01"] }]);
  // done 済みの task と共有しない task は今までどおり並行に選ぶ
  const plain = selectTasks([record("APP-01", "AC-01 を確かめる", "done"), record("APP-02", "AC-02 を確かめる"), record("APP-03", "AC-03 を確かめる")], "S-1", { limit: 2 });
  assert.deepEqual([plain.start.map((task) => task.id), plain.alone, plain.holds], [["APP-02", "APP-03"], false, []]);
  // 試運転（--dry-run）でも同じ: APP-01 を done にしてから、APP-02 の done_when に AC-01 を足す
  const root = await fixture(t, { count: 3, touches: Object.fromEntries(IDS.map((id) => [id, declared(id)])) });
  const once = await drive(root, mockProvider(root, { wait: 1 }), { once: true });
  assert.equal(once.exitCode, 0, JSON.stringify(once.report));
  assert.equal(await taskStatus(root, "APP-01"), "done");
  const task = (await taskRecords(root)).find((entry) => entry.id === "APP-02");
  const text = await readFile(task.path, "utf8");
  const changed = text.replace(`done_when: ${JSON.stringify(task.done_when)}`, `done_when: ${JSON.stringify("AC-01 と AC-02 を確かめる")}`);
  assert.notEqual(changed, text, "done_when の行を書き換えた");
  await writeFile(task.path, changed);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "APP-02 も AC-01 を書く"]);
  const dry = await runDriveCommand(root, ["--session", "S-1", "--max-usd", "1", "--max-parallel", "2", "--dry-run"], { detect });
  assert.equal(dry.exitCode, 0, dry.text);
  assert.deepEqual(dry.report.parallel, ["APP-02"]);
  assert.deepEqual(dry.report.holds, [{ task: "APP-03", reason: "alone", with: "APP-02" }]);
});

// 宣言の外のファイルを変えた枝は merge の前に touches-outside で止まるので、宣言どおりの APP-01 は done、
// 宣言の外（shared.txt）を変えた APP-02 は merge に進まない（merge-conflict の道は tests/drive.test.mjs の merge-conflict の試験が直列で見る）。
test("touches は交わらないと宣言したのに宣言の外の同じファイルを変えた task は、merge の前に touches-outside で止まり、宣言どおりの先の方は done、依頼の枝は衝突の途中で残らない", async (t) => {
  const root = await fixture(t, { count: 2, touches: { "APP-01": [...declared("APP-01"), "shared.txt"], "APP-02": declared("APP-02") } });
  let waited = null;
  const mock = mockProvider(root, {
    wait: 2, waitMs: 30_000,
    implementer: {
      "APP-01": async (call) => {
        await implementDefault(call);
        await put(call.options.cwd, "shared.txt", "APP-01 の内容\n");
      },
      "APP-02": async (call) => {
        waited = await until(async () => (await events(root)).some((entry) => entry.event === "merge" && entry.task === "APP-01"), 60_000);
        await implementDefault(call);
        await put(call.options.cwd, "shared.txt", "APP-02 の別の内容\n");
      },
    },
  });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(waited, true);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "touches-outside");
  assert.match(result.report.reason.text, /task APP-02 の枝が宣言した touches の外のファイルを変えています: shared\.txt（/);
  assert.ok(!(await events(root)).some((entry) => entry.event === "merge" && entry.task === "APP-02"), "APP-02 は merge に進まない");
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.equal(await taskStatus(root, "APP-02"), "blocked");
  assert.equal(await readFile(join(root, "shared.txt"), "utf8"), "APP-01 の内容\n", "先に merge した方の内容");
  const status = git(root, ["status", "--porcelain"]).stdout;
  assert.ok(!/^(?:UU|AA|DU|UD) /m.test(status), status);
  assert.equal(existsSync(join(root, ".git/MERGE_HEAD")), false);
  assert.equal(git(root, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim(), "");
  const saved = await state(root);
  assert.deepEqual(saved.stops.map((item) => `${item.task}:${item.code}`), ["APP-02:touches-outside"]);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

// ---- 起動の見込み（台帳・反復の上限）で同時数を減らす ----------------------------------

const budgetHolds = (all) => all.filter((entry) => entry.event === "hold" && entry.reason === "budget");
const callsOf = (mock) => mock.calls.map((call) => `${call.task}/${call.role}`);
const disjoint = () => Object.fromEntries(IDS.map((id) => [id, declared(id)]));

test("台帳が 2 起動分しか無い時、--max-parallel 2 でも 2 本目は起こさず hold（budget）を書き、1 本目は reviewer の予約まで通って done、2 本目は implementer の予約で budget-ledger", async (t) => {
  const root = await fixture(t, { count: 2, touches: disjoint(), usdMicros: 2_000_000 });
  const mock = mockProvider(root, { wait: 2, waitMs: 300 });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "budget-ledger");
  assert.equal(await taskStatus(root, "APP-01"), "done");
  assert.notEqual(await taskStatus(root, "APP-02"), "done");
  assert.deepEqual(callsOf(mock), ["APP-01/implementer", "APP-01/reviewer"]);
  assert.equal(mock.track.max, 1, mock.track.log.join(" "));
  const all = await events(root);
  assert.deepEqual(budgetHolds(all).map(({ at, event, ...hold }) => hold), [{ task: "APP-02", reason: "budget", room: 2, needed: 2, reserved: 2 }], "budget の hold は 1 回だけ");
  assert.deepEqual(all.filter((entry) => entry.event === "select").map((entry) => `${entry.task}:${entry.concurrent.join(",")}`), ["APP-01:", "APP-02:"], "2 本目は 1 本目が終わってから起こす");
  const saved = await state(root);
  assert.deepEqual(saved.stops.map((item) => `${item.task}:${item.code}`), ["APP-02:budget-ledger"]);
  const ledger = await readJson(join(root, "work/budgets/headless-reservations.json"));
  assert.equal(ledger.reservations.length, 2);
  assert.ok(ledger.reservations.every((reservation) => reservation.loopId === saved.id && reservation.usdMicros === 1_000_000));
  assert.deepEqual(saved.iterations.map((iteration) => `${iteration.task}/${iteration.role}`), ["APP-01/implementer", "APP-01/reviewer"]);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
});

test("台帳が 4 起動分ある時は今までどおり 2 本が同時に起き、budget の hold は出ない", async (t) => {
  const root = await fixture(t, { count: 2, touches: disjoint(), usdMicros: 4_000_000 });
  const mock = mockProvider(root, { wait: 2, waitMs: 30_000 });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  for (const id of ["APP-01", "APP-02"]) assert.equal(await taskStatus(root, id), "done", id);
  assert.equal(mock.track.max, 2, mock.track.log.join(" "));
  const all = await events(root);
  assert.deepEqual(budgetHolds(all), []);
  assert.deepEqual(all.filter((entry) => entry.event === "select").map((entry) => `${entry.task}:${entry.concurrent.join(",")}`), ["APP-01:", "APP-02:APP-01"]);
  const ledger = await readJson(join(root, "work/budgets/headless-reservations.json"));
  assert.equal(ledger.reservations.length, 4);
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("台帳が 3 起動分の時と反復の上限が 3 の時は、2 本目を 1 本目が終わるまで起こさない（同時に動かない）", async (t) => {
  for (const [label, setup, options, code] of [
    ["台帳 3 起動分", { usdMicros: 3_000_000 }, {}, "budget-ledger"],
    ["反復の上限 3（台帳なし）", {}, { maxIterations: 3 }, "budget-iterations"],
  ]) {
    const root = await fixture(t, { count: 2, touches: disjoint(), ...setup });
    const mock = mockProvider(root, { wait: 2, waitMs: 300 });
    const result = await drive(root, mock, { maxParallel: 2, ...options });
    assert.equal(mock.track.max, 1, `${label}: ${mock.track.log.join(" ")}`);
    assert.deepEqual(mock.track.log, ["start:APP-01", "end:APP-01", "start:APP-02", "end:APP-02"], label);
    assert.equal(await taskStatus(root, "APP-01"), "done", label);
    // 2 本目は直列に戻って implementer まで起き、reviewer の前で止まる（見込みは予約の代わりにならない）
    assert.deepEqual(callsOf(mock), ["APP-01/implementer", "APP-01/reviewer", "APP-02/implementer"], label);
    assert.equal(result.exitCode, 1, `${label}: ${JSON.stringify(result.report)}`);
    assert.equal(result.report.reason.code, code, label);
    const holds = budgetHolds(await events(root)).map(({ at, event, ...hold }) => hold);
    assert.deepEqual(holds, [{ task: "APP-02", reason: "budget", room: 3, needed: 2, reserved: 2 }], label);
    assert.equal(existsSync(join(root, "work/budgets/headless-reservations.json")), setup.usdMicros !== undefined, label);
    assert.deepEqual(validateSchema(await driveSchema(), await state(root)), [], label);
  }
});

test("--dry-run の parallel も同じ見込みで減り、holds に budget が出て、台帳を作らない", async (t) => {
  const dry = (root, ...extra) => runDriveCommand(root, ["--session", "S-1", "--max-usd", "1", "--max-parallel", "2", ...extra, "--dry-run"], { detect });
  // 台帳 2 起動分: 最初の 1 本だけ
  const tight = await fixture(t, { count: 3, touches: disjoint(), usdMicros: 2_000_000 });
  const narrowed = await dry(tight);
  assert.equal(narrowed.exitCode, 0, narrowed.text);
  assert.equal(narrowed.report.next, "APP-01");
  assert.deepEqual(narrowed.report.parallel, ["APP-01"]);
  assert.deepEqual(narrowed.report.holds, [{ task: "APP-03", reason: "limit" }, { task: "APP-02", reason: "budget", room: 2, needed: 2, reserved: 2 }]);
  assert.equal(existsSync(join(tight, "work/budgets/headless-reservations.json")), false, "dry-run は台帳を作らない");
  assert.equal(existsSync(join(tight, "work/drive")), false, "dry-run は何も書かない");
  // 反復の上限 3（台帳なし）でも同じ
  const iterations = await fixture(t, { count: 2, touches: disjoint() });
  const limited = await dry(iterations, "--max-iterations", "3");
  assert.equal(limited.exitCode, 0, limited.text);
  assert.deepEqual(limited.report.parallel, ["APP-01"]);
  assert.deepEqual(limited.report.holds, [{ task: "APP-02", reason: "budget", room: 3, needed: 2, reserved: 2 }]);
  // 台帳 4 起動分: 今までどおり 2 本
  const roomy = await fixture(t, { count: 3, touches: disjoint(), usdMicros: 4_000_000 });
  const wide = await dry(roomy);
  assert.equal(wide.exitCode, 0, wide.text);
  assert.deepEqual(wide.report.parallel, ["APP-01", "APP-02"]);
  assert.deepEqual(wide.report.holds, [{ task: "APP-03", reason: "limit" }]);
  assert.equal(existsSync(join(roomy, "work/budgets/headless-reservations.json")), false, "dry-run は台帳を作らない");
});

// ---- 選び方の純関数 ------------------------------------------------------------------

test("selectTasks は再開の task を 1 本だけ、宣言の欠けた最初の task を 1 本だけ（alone）、交わる task を hold、上限を limit にする", () => {
  const record = (id, status, touches = [], depends_on = []) => ({ id, status, touches, depends_on, session: "S-1" });
  const ok = (id) => declared(id);
  // 再開（running）は動いている task が無い時に 1 本だけ
  const resumed = selectTasks([record("APP-01", "planned", ok("APP-01")), record("APP-02", "running", ok("APP-02"))], "S-1", { limit: 2 });
  assert.deepEqual([resumed.start.map((task) => task.id), resumed.alone], [["APP-02"], true]);
  // 宣言の欠けた最初の task は 1 本だけ
  const alone = selectTasks([record("APP-01", "planned"), record("APP-02", "planned", ok("APP-02"))], "S-1", { limit: 2 });
  assert.deepEqual([alone.start.map((task) => task.id), alone.alone, alone.holds], [["APP-01"], true, [{ task: "APP-02", reason: "alone", with: "APP-01" }]]);
  // 動いている task と交わる task は hold、後ろの task が先に起きてよい
  const records = [record("APP-01", "running", ok("APP-01")), record("APP-02", "planned", ["app-01.txt", "uc:none", "screen:none"]), record("APP-03", "planned", ok("APP-03"))];
  const picked = selectTasks(records, "S-1", { running: ["APP-01"], limit: 2 });
  assert.deepEqual(picked.start.map((task) => task.id), ["APP-03"]);
  assert.deepEqual(picked.holds, [{ task: "APP-02", reason: "overlap", with: "APP-01", values: ["app-01.txt"] }]);
  // 上限
  assert.deepEqual(selectTasks(records, "S-1", { running: ["APP-01"], limit: 1 }).holds.map((hold) => hold.reason), ["limit", "limit"]);
});

// ---- 変更 ⊆ 宣言 ------------------------------------------------------------------

const BEFORE_MERGE = ["verdict", "regression", "merge", "post-merge-verdict", "review", "seal", "done"];

test("ファイルの glob を宣言した task の implementer が宣言の外のファイルを変えると、審判と merge の前に touches-outside・終了 1 で止まり、外れたパスが文言に出て（多い時は先頭 20 件とほか N 件）、task は blocked、依頼の枝に実装が入らない", async (t) => {
  const root = await fixture(t, { count: 1, touches: { "APP-01": declared("APP-01") } });
  const extras = Array.from({ length: 22 }, (_, index) => `extra/f-${String(index).padStart(2, "0")}.txt`);
  const mock = mockProvider(root, {
    wait: 1,
    implementer: {
      "APP-01": async (call) => {
        await implementDefault(call);
        for (const path of extras) await put(call.options.cwd, path, "宣言の外\n");
        await put(call.options.cwd, "work/notes/scratch.md", "work/ は検査しない\n");
      },
    },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.status, "stopped");
  assert.equal(result.report.reason.code, "touches-outside");
  assert.match(result.report.reason.text, /task APP-01 の枝が宣言した touches の外のファイルを変えています: extra\/f-00\.txt, extra\/f-01\.txt/);
  assert.match(result.report.reason.text, /extra\/f-19\.txt ほか 2 件/);
  assert.doesNotMatch(result.report.reason.text.split("（宣言:")[0], /extra\/f-2[01]\.txt|work\/notes|app-01\.txt/, "21 件目以降・work/・宣言の中のファイルは並べない");
  assert.match(result.report.reason.text, /宣言: app-01\.txt, uc:none, screen:none/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.deepEqual(callsOf(mock), ["APP-01/implementer"], "再試行も reviewer も起こさない");
  const all = await events(root);
  assert.deepEqual(all.filter((entry) => entry.task === "APP-01" && BEFORE_MERGE.includes(entry.event)).map((entry) => entry.event), [], "審判・merge に進まない");
  const outside = all.filter((entry) => entry.event === "touches-outside");
  assert.equal(outside.length, 1);
  assert.equal(outside[0].count, 22);
  assert.equal(outside[0].outside.length, 20);
  assert.equal(existsSync(join(root, "app-01.txt")), false, "依頼の枝に実装が入らない");
  assert.equal(existsSync(join(root, "extra")), false);
  assert.equal(git(root, ["log", "--name-only", "--format=", "feature/x", "--", "app-01.txt", "extra"]).stdout.trim(), "");
  const saved = await state(root);
  assert.equal(saved.tasks["APP-01"].lastResult, "touches-outside");
  assert.deepEqual(saved.stops.map((item) => `${item.task}:${item.code}`), ["APP-01:touches-outside"]);
  assert.deepEqual(validateSchema(await driveSchema(), saved), []);
  assert.match(await readFile(join(root, "work/sessions/S-1.md"), "utf8"), /task update --touches/);
});

test("宣言の中だけを変えた task は done まで進み、ファイルの宣言が無い task と判定できない値を持つ task は検査されずに今どおり done まで進む", async (t) => {
  const root = await fixture(t, {
    count: 3,
    touches: {
      "APP-01": ["app-01.txt", "lib/**", "uc:none", "screen:none"],
      "APP-03": ["app-03.txt", "src/{a,b}/**", "uc:none", "screen:none"],
    },
  });
  const extra = async (call, path) => { await implementDefault(call); await put(call.options.cwd, path, `${call.task} の追加\n`); };
  const mock = mockProvider(root, {
    wait: 1,
    implementer: {
      "APP-01": async (call) => { await extra(call, "LIB/deep/x.js"); await put(call.options.cwd, "work/notes/scratch.md", "work/ は検査しない\n"); },
      "APP-02": (call) => extra(call, "anywhere/app-02.md"),
      "APP-03": (call) => extra(call, "elsewhere/app-03.md"),
    },
  });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, "awaiting-human");
  for (const id of IDS) assert.equal(await taskStatus(root, id), "done", id);
  for (const path of ["app-01.txt", "LIB/deep/x.js", "anywhere/app-02.md", "elsewhere/app-03.md"]) assert.ok(existsSync(join(root, path)), path);
  assert.deepEqual((await events(root)).filter((entry) => entry.event === "touches-outside"), []);
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("implementer が宣言の外のファイルを宣言の中へ rename すると、元のパスが外れて touches-outside で止まる", async (t) => {
  const root = await fixture(t, { count: 1, touches: { "APP-01": declared("APP-01") } });
  // 中身が同じなので git の rename の検出に当たる（--no-renames が無いと差分は app-01.txt だけになる）
  await put(root, "legacy.txt", "実装 APP-01\n");
  git(root, ["add", "legacy.txt"]);
  git(root, ["commit", "-q", "-m", "legacy"]);
  const mock = mockProvider(root, {
    wait: 1,
    implementer: { "APP-01": async ({ options }) => { git(options.cwd, ["mv", "legacy.txt", "app-01.txt"]); } },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "touches-outside");
  assert.match(result.report.reason.text, /外のファイルを変えています: legacy\.txt（宣言: app-01\.txt, uc:none, screen:none）/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.equal(existsSync(join(root, "legacy.txt")), true, "依頼の枝は元のまま");
  assert.equal(existsSync(join(root, "app-01.txt")), false);
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("ファイルの glob だけを宣言し uc:・screen: が無い task（1 本だけで走る）でも、宣言の外を変えると touches-outside で止まり blocked になる", async (t) => {
  const root = await fixture(t, { count: 1, touches: { "APP-01": ["app-01.txt"] } });
  const mock = mockProvider(root, {
    wait: 1,
    implementer: { "APP-01": async (call) => { await implementDefault(call); await put(call.options.cwd, "extra/outside.txt", "宣言の外\n"); } },
  });
  const result = await drive(root, mock);
  assert.equal(result.exitCode, 1, JSON.stringify(result.report));
  assert.equal(result.report.reason.code, "touches-outside");
  assert.match(result.report.reason.text, /外のファイルを変えています: extra\/outside\.txt（宣言: app-01\.txt）/);
  assert.equal(await taskStatus(root, "APP-01"), "blocked");
  assert.deepEqual(callsOf(mock), ["APP-01/implementer"], "再試行も reviewer も起こさない");
  assert.equal(existsSync(join(root, "app-01.txt")), false, "依頼の枝に実装が入らない");
  assert.deepEqual(validateSchema(await driveSchema(), await state(root)), []);
});

test("implementer の prompt に、ファイルの glob を宣言した task だけ「変えてよいファイルは touches の宣言の中だけ」の行と宣言の値が入り、宣言が無い task・判定できない値を持つ task には入らない", async (t) => {
  const root = await fixture(t, {
    count: 3,
    touches: {
      "APP-01": ["app-01.txt", "lib/**", "uc:none", "screen:none"],
      "APP-03": ["app-03.txt", "src/{a,b}/**", "uc:none", "screen:none"],
    },
  });
  const mock = mockProvider(root, { wait: 1 });
  const result = await drive(root, mock, { maxParallel: 2 });
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  const prompt = (id) => readFile(join(root, `work/evidence/drive/s-1/${id}-1/implementer.prompt.md`), "utf8");
  const LINE = "変えてよいファイルは touches の宣言";
  const declaredPrompt = await prompt("APP-01");
  assert.ok(declaredPrompt.includes("- 変えてよいファイルは touches の宣言（`app-01.txt`, `lib/**`, `uc:none`, `screen:none`）の中だけ。外を変えると駆動役が merge の前に止める（`work/` は除く）。"), declaredPrompt);
  for (const id of ["APP-02", "APP-03"]) {
    const text = await prompt(id);
    assert.ok(text.includes("`work/` は触らない"), `${id} の prompt が読めている`);
    assert.ok(!text.includes(LINE), `${id}: ファイルの宣言が無い・判定できない値がある task には書かない\n${text}`);
  }
});
