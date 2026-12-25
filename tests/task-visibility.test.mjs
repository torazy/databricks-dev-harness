import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import test from "node:test";
import { checkpointSession } from "../tools/lib/memory.mjs";
import { currentCheckpoint, sectionBody, replaceSection } from "../tools/lib/session-state.mjs";
import { parseFrontmatter, sha256, withFileLock } from "../tools/lib/shared.mjs";
import { sealEvidence } from "../tools/lib/evidence.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function put(root, name, content) {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), typeof content === "string" ? content : JSON.stringify(content));
}
async function fixture(t, count = 1) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "harness-visibility-"));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    assert.match(root.slice(parent.length + 1), /^harness-visibility-/);
    await rm(root, { recursive: true, force: true });
  });
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  for (const file of ["AGENTS.md", "harness.config.json", "harness/router.json"]) await put(root, file, await readFile(join(repository, file), "utf8"));
  await put(root, "docs/harness/requirements/work.md", "---\nstatus: accepted\n---\n- AC-01: Fixture work is correct.\n");
  await put(root, "docs/harness/design/work.md", "# Fixture design\n");
  await put(root, "work/evidence/result.md", "# Observed fixture result\n");
  for (let index = 1; index <= count; index++) {
    const id = "S-" + index;
    await put(root, "work/sessions/" + id + ".md", [
      "---", "id: " + id, "title: Session " + index, "status: active", "intent: investigate",
      "provider: codex", "phase: define", "gate: product-intent", "gate_status: approved",
      "updated: 2026-09-" + String(index).padStart(2, "0") + "T00:00:00Z",
      "last_checkpoint: 2026-09-01T00:00:00Z",
      "requirement: docs/harness/requirements/work.md", "architecture: docs/harness/design/work.md",
      "---", "", "# Session " + index, "", "## Verified current state", "", "- Initial state " + index,
      "", "## Next actions", "", "- Initial next " + index, "", "## Blockers and human gates", "", "- none", ""
    ].join("\n"));
  }
  return root;
}
function cli(root, args, env = {}) {
  return spawnSync(process.execPath, [join(root, "tools/harness.mjs"), ...args], {
    cwd: root, shell: false, encoding: "utf8", timeout: 15000,
    env: { ...process.env, HARNESS_SESSION_ID: "", HARNESS_LOOP_ID: "", ...env }
  });
}
function hook(root, provider, session) {
  return spawnSync(process.execPath, [join(root, "tools/agent-hook.mjs"), "context", "--provider", provider], {
    cwd: root, shell: false, encoding: "utf8", input: "{}", timeout: 15000,
    env: { ...process.env, HARNESS_SESSION_ID: session || "", HARNESS_LOOP_ID: "" }
  });
}
const taskOptions = { id: "TV-01", title: "Verify visible work", session: "S-1", done_when: "Observable fixture matches AC-01" };
async function api() { return import("../tools/lib/tasks.mjs"); }

// 最終記録以降のコミット数の試験用。外側の GIT_DIR などを持ち込まない。
const GIT_LOCATION_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"];
function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!GIT_LOCATION_KEYS.includes(key.toUpperCase())) env[key] = value;
  return { ...env, ...extra };
}
function git(cwd, args, date) {
  const result = spawnSync("git", args, { cwd, shell: false, encoding: "utf8", timeout: 15000,
    env: cleanEnv(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
function gitInit(cwd) {
  git(cwd, ["init", "-q"]);
  for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) git(cwd, ["config", key, value]);
}
async function commitAt(cwd, seconds, files, message = "fixture commit") {
  for (const [name, content] of Object.entries(files)) await put(cwd, name, content);
  git(cwd, ["add", "--all", "--", ...(Object.keys(files).length ? Object.keys(files) : ["."])]);
  git(cwd, ["commit", "-q", "-m", message], isoAt(seconds));
}
const isoAt = seconds => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
async function setCheckpoint(root, id, value) {
  const p = join(root, "work/sessions/" + id + ".md");
  await writeFile(p, (await readFile(p, "utf8")).replace(/^last_checkpoint: .*$/m, value === null ? "" : "last_checkpoint: " + value));
}
async function tempDir(t, prefix) {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, prefix));
  t.after(async () => {
    assert.ok(dir.startsWith(parent + sep));
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}
// PATH を置き換えて起動する（Windows の Path も含めて大文字小文字を区別せずに消す）。
function runWithoutGit(root, file, args, emptyDir, input) {
  const env = {};
  for (const [key, value] of Object.entries(cleanEnv({ HARNESS_SESSION_ID: "", HARNESS_LOOP_ID: "" }))) if (key.toUpperCase() !== "PATH") env[key] = value;
  env.PATH = emptyDir;
  return spawnSync(process.execPath, [join(root, file), ...args], { cwd: root, shell: false, encoding: "utf8", input, timeout: 15000, env });
}
function sessionSection(output, id) {
  const start = output.indexOf("## " + id + " ");
  assert.ok(start >= 0, id + " の節が無い");
  const end = output.indexOf("\n## ", start + 1);
  return output.slice(start, end < 0 ? undefined : end);
}
const STALE_NOTE = "現在地が古い可能性があります";

test("nine-session CLI and both hooks include newest, gate/current/next and explicit truncation", async t => {
  const root = await fixture(t, 9);
  await put(root, "work/sessions/S-9.md", (await readFile(join(root, "work/sessions/S-9.md"), "utf8")).replace("gate_status: approved", "gate_status: pending"));
  const result = cli(root, ["context"]);
  assert.equal(result.status, 0, result.stderr);
  // CLIは8件、hookは表示量の上限（additionalContext）に合わせて5件まで表示する。
  for (const [output, omitted] of [[result.stdout, 1], ...["claude", "copilot"].map(p => {
    const r = hook(root, p); assert.equal(r.status, 0, r.stderr);
    const payload = JSON.parse(r.stdout);
    assert.equal(payload.additionalContext, payload.hookSpecificOutput.additionalContext);
    assert.ok(Buffer.byteLength(payload.additionalContext) < 10000);
    return [payload.additionalContext, 4];
  })]) {
    assert.match(output, /S-9/);
    assert.match(output, /pending/);
    assert.match(output, /Initial state 9/);
    assert.match(output, /Initial next 9/);
    assert.match(output, new RegExp(`${omitted}件省略`));
    assert.match(output, /--all/);
    assert.match(output, /Execution: not observed/);
  }
});

test("explicit focus wins over recency and environment; bad focus never falls back", async t => {
  const root = await fixture(t, 9);
  const r = cli(root, ["context", "--session", "S-1", "--json"], { HARNESS_SESSION_ID: "S-9" });
  assert.equal(r.status, 0, r.stderr);
  const state = JSON.parse(r.stdout);
  assert.equal(state.focusSessionId, "S-1");
  assert.equal(state.sessions[0].id, "S-1");
  assert.equal(state.omittedSessions, 1);
  const all = cli(root, ["context", "--all", "--json"]);
  assert.equal(JSON.parse(all.stdout).sessions.length, 9);
  assert.notEqual(cli(root, ["context", "--session", "missing"]).status, 0);
  assert.notEqual(hook(root, "claude", "missing").status, 0);
  const focused = JSON.parse(hook(root, "copilot", "S-1").stdout).additionalContext;
  assert.ok(focused.indexOf("S-1.md") < focused.indexOf("S-9.md"));
});

test("legacy latest checkpoint overrides stale initial summary in read-only context", async t => {
  const root = await fixture(t);
  const p = join(root, "work/sessions/S-1.md");
  await writeFile(p, (await readFile(p, "utf8")) + "\n## Checkpoint 2026-09-10T00:00:00Z\n\n- summary: Latest proven state\n- next: Exact next action\n");
  const before = await readFile(p, "utf8");
  const result = cli(root, ["context", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const s = JSON.parse(result.stdout).sessions[0];
  assert.equal(s.current, "Latest proven state");
  assert.equal(s.next, "Exact next action");
  assert.equal(await readFile(p, "utf8"), before);
});

test("checkpoint refreshes current sections, preserves initial history, checks revision and gate", async t => {
  const root = await fixture(t);
  const p = join(root, "work/sessions/S-1.md");
  const before = await readFile(p, "utf8");
  await assert.rejects(checkpointSession(root, { id: "S-1", summary: "New", next: "Next", expected_revision: "0".repeat(64) }), /revision/i);
  assert.equal(await readFile(p, "utf8"), before);
  await checkpointSession(root, { id: "S-1", summary: "New proven state", next: "New next", expected_revision: sha256(before) });
  const after = await readFile(p, "utf8");
  assert.match(after, /## Verified current state\s+- New proven state/);
  assert.match(after, /## Next actions\s+- New next/);
  assert.match(after, /Initial state 1/);
  await checkpointSession(root, { id: "S-1", summary: "Second state", next: "Second next" });
  assert.match(await readFile(p, "utf8"), /summary: New proven state/);
  await writeFile(p, (await readFile(p, "utf8")).replace("gate_status: approved", "gate_status: pending"));
  const pending = await readFile(p, "utf8");
  await assert.rejects(checkpointSession(root, { id: "S-1", summary: "Cannot skip", next: "None", phase: "implement" }), /pending/);
  assert.equal(await readFile(p, "utf8"), pending);
});

test("task persists linked scope and appears in context; checkpoint focus must belong to session", async t => {
  const root = await fixture(t, 2);
  const { createTask, updateTask } = await api();
  const created = await createTask(root, taskOptions);
  assert.equal(created.status, "planned");
  assert.equal(created.requirement, "docs/harness/requirements/work.md");
  const before = await readFile(join(root, "work/tasks/TV-01.md"), "utf8");
  assert.match(before, /done_when:/);
  const ready = await updateTask(root, { id: created.id, status: "ready", expected_revision: created.revision, summary: "Scope checked" });
  await updateTask(root, { id: ready.id, status: "running", expected_revision: ready.revision, summary: "Testing locally" });
  await checkpointSession(root, { id: "S-1", summary: "Testing", next: "Verify", task: "TV-01" });
  const state = JSON.parse(cli(root, ["status", "--session", "S-1", "--json"]).stdout);
  assert.equal(state.sessions[0].focusTask, "TV-01");
  assert.equal(state.sessions[0].tasks[0].status, "running");
  await assert.rejects(checkpointSession(root, { id: "S-2", summary: "Wrong", next: "Wrong", task: "TV-01" }), /session/i);
});

test("task writes reject duplicate, unknown session, secrets, outside paths, stale revisions and active locks", async t => {
  const root = await fixture(t);
  const { createTask, updateTask } = await api();
  const one = await createTask(root, taskOptions);
  const p = join(root, "work/tasks/TV-01.md"), before = await readFile(p, "utf8");
  await assert.rejects(createTask(root, taskOptions), /exists|duplicate/i);
  await assert.rejects(createTask(root, { ...taskOptions, id: "../outside" }), /id/i);
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-02", session: "missing" }), /session/i);
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-02", requirement: "../outside.md" }), /inside|requirement|session/i);
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-02", title: "dapi" + "1".repeat(32) }), /secret/i);
  await assert.rejects(updateTask(root, { id: one.id, status: "ready", expected_revision: "0".repeat(64), summary: "stale" }), /revision/i);
  await assert.rejects(updateTask(root, { id: one.id, status: "ready", summary: "no revision" }), /revision/i);
  await withFileLock(join(root, "work/tasks/.collection"), async () => {
    await assert.rejects(updateTask(root, { id: one.id, status: "ready", expected_revision: one.revision, summary: "locked" }), /locked/i);
  });
  assert.equal(await readFile(p, "utf8"), before);
});

test("dependencies and transitions are checked, including hand-edited cycles and missing IDs", async t => {
  const root = await fixture(t);
  const { createTask, updateTask, taskRecords } = await api();
  const a = await createTask(root, taskOptions);
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-02", depends_on: ["MISSING-01"] }), /dependency/i);
  const b = await createTask(root, { ...taskOptions, id: "TV-02", depends_on: [a.id] });
  await assert.rejects(updateTask(root, { id: b.id, status: "ready", expected_revision: b.revision, summary: "Too early" }), /dependency/i);
  await assert.rejects(updateTask(root, { id: a.id, status: "done", expected_revision: a.revision, summary: "Skip" }), /transition/i);
  const p = join(root, "work/tasks/TV-01.md");
  await writeFile(p, (await readFile(p, "utf8")).replace("depends_on: []", 'depends_on: ["TV-02"]'));
  await assert.rejects(taskRecords(root), /cycle/i);
});

test("done requires current independent receipt and evidence and never approves session", async t => {
  const root = await fixture(t);
  const { createTask, updateTask } = await api();
  let task = await createTask(root, taskOptions);
  for (const status of ["ready", "running", "verifying"]) task = await updateTask(root, { id: task.id, status, expected_revision: task.revision, summary: status });
  const options = { id: task.id, status: "done", expected_revision: task.revision, summary: "Reviewed", evidence: ["work/evidence/result.md"] };
  await assert.rejects(updateTask(root, options), /receipt|verifier/i);
  await put(root, "work/reviews/review.json", { reviewer: "fixture-independent-reviewer", provider: "manual", independent: true, acceptance: [{ id: "AC-01", status: "pass", evidence: ["work/evidence/result.md"] }] });
  await sealEvidence(root, { review: "work/reviews/review.json", session: "S-1", requirement: task.requirement, output: "work/reviews/receipt.json" });
  const receipt = "work/reviews/receipt.json";
  const sessionBefore = await readFile(join(root, "work/sessions/S-1.md"), "utf8");
  task = await updateTask(root, { ...options, verifier_evidence: receipt });
  assert.equal(task.status, "done");
  assert.equal(await readFile(join(root, "work/sessions/S-1.md"), "utf8"), sessionBefore);
  await assert.rejects(updateTask(root, { id: task.id, status: "running", expected_revision: task.revision, summary: "Reopen" }), /terminal|transition/i);
  await put(root, "work/evidence/result.md", "Changed after verification");
  const dependent = await createTask(root, { ...taskOptions, id: "TV-02", depends_on: [task.id] });
  await assert.rejects(updateTask(root, { id: dependent.id, status: "ready", expected_revision: dependent.revision, summary: "Stale proof" }), /changed|stale/i);
});

test("status reads do not write; explicit snapshot generation protects existing non-generated file", async t => {
  const root = await fixture(t);
  const first = cli(root, ["status"]);
  assert.equal(first.status, 0, first.stderr);
  await assert.rejects(readFile(join(root, "work/STATUS.md")), /ENOENT/);
  await put(root, "work/STATUS.md", "# User-owned document\n");
  const refusal = cli(root, ["status", "--write"]);
  assert.notEqual(refusal.status, 0);
  assert.equal(await readFile(join(root, "work/STATUS.md"), "utf8"), "# User-owned document\n");
});

test("context remains bounded and treats markdown/terminal content as data", async t => {
  const root = await fixture(t);
  const p = join(root, "work/sessions/S-1.md");
  await writeFile(p, (await readFile(p, "utf8")).replace("Initial state 1", "x".repeat(20000) + "\u001b[31m"));
  const r = cli(root, ["context"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length < 12000);
  assert.doesNotMatch(r.stdout, /\u001b/);
  assert.match(r.stdout, /省略。元のファイルを参照/);
});

test("task focus survives task truncation, can be cleared, and status snapshot resists edits", async t => {
  const root = await fixture(t);
  const { createTask } = await api();
  for (let i = 1; i <= 9; i++) await createTask(root, { ...taskOptions, id: "TV-" + String(i).padStart(2, "0"), title: "Slice " + i });
  await checkpointSession(root, { id: "S-1", summary: "Nine tasks", next: "Review ninth", task: "TV-09" });
  let state = JSON.parse(cli(root, ["status", "--json"]).stdout);
  assert.equal(state.sessions[0].tasks[0].id, "TV-09");
  assert.equal(state.sessions[0].omittedTasks, 1);
  assert.equal(JSON.parse(cli(root, ["status", "--all", "--json"]).stdout).sessions[0].tasks.length, 9);
  const generated = cli(root, ["status", "--write", "--json"]);
  assert.equal(generated.status, 0, generated.stderr);
  assert.equal(JSON.parse(generated.stdout).sessions[0].focusTask, "TV-09");
  const p = join(root, "work/STATUS.md");
  assert.match(await readFile(p, "utf8"), /harness:work-status v1 sha256:/);
  assert.equal(cli(root, ["status", "--write"]).status, 0);
  const edited = (await readFile(p, "utf8")) + "\nManual edit\n";
  await writeFile(p, edited);
  assert.notEqual(cli(root, ["status", "--write"]).status, 0);
  assert.equal(await readFile(p, "utf8"), edited);
  await checkpointSession(root, { id: "S-1", summary: "Focus cleared", next: "Choose again", task: "none" });
  state = JSON.parse(cli(root, ["context", "--json"]).stdout);
  assert.equal(state.sessions[0].focusTask, null);
  assert.equal(state.sessions[0].focusTaskMissing, false);
});

test("inherited old harness sessions stay excluded after template initialization", async t => {
  const root = await fixture(t, 2);
  const { createTask } = await api();
  await createTask(root, taskOptions);
  const p = join(root, "work/sessions/S-1.md");
  await writeFile(p, (await readFile(p, "utf8")).replace("intent: investigate", "intent: improve-harness"));
  await put(root, "product.config.json", { name: "new-product", displayName: "New product", initializedAt: "2026-09-10T00:00:00Z" });
  const state = JSON.parse(cli(root, ["context", "--json"]).stdout);
  assert.deepEqual(state.sessions.map(s => s.id), ["S-2"]);
  assert.doesNotMatch(hook(root, "claude").stdout, /TV-01|S-1.md/);
  assert.notEqual(cli(root, ["context", "--session", "S-1"]).status, 0);
});

test("pending gates block task execution and terminal sessions cannot be used as focus", async t => {
  const root = await fixture(t);
  const { createTask, updateTask } = await api();
  let task = await createTask(root, taskOptions);
  task = await updateTask(root, { id: task.id, status: "ready", expected_revision: task.revision, summary: "Ready for decision" });
  const p = join(root, "work/sessions/S-1.md");
  await writeFile(p, (await readFile(p, "utf8")).replace("gate_status: approved", "gate_status: pending"));
  const before = await readFile(join(root, "work/tasks/TV-01.md"), "utf8");
  await assert.rejects(updateTask(root, { id: task.id, status: "running", expected_revision: task.revision, summary: "Too early" }), /product-intent）が保留中/);
  assert.equal(await readFile(join(root, "work/tasks/TV-01.md"), "utf8"), before);
  await writeFile(p, (await readFile(p, "utf8")).replace("status: active", "status: superseded"));
  assert.notEqual(cli(root, ["context", "--session", "S-1"]).status, 0);
});

test("task CRUD works through the public CLI and supports CRLF histories", async t => {
  const root = await fixture(t);
  const created = cli(root, ["task", "create", "--id", "CLI-01", "--title", "CLI slice", "--session", "S-1", "--done-when", "Matches AC-01"]);
  assert.equal(created.status, 0, created.stderr);
  const p = join(root, "work/tasks/CLI-01.md");
  await writeFile(p, (await readFile(p, "utf8")).replaceAll("\n", "\r\n"));
  const listed = cli(root, ["task", "show", "--id", "CLI-01"]);
  const task = JSON.parse(listed.stdout)[0];
  assert.equal(task.revision, sha256(await readFile(p, "utf8")));
  // 設計中の --handoff は、黙って無視せずに止める（0.9.0には入っていない）。
  const handoff = cli(root, ["task", "show", "--id", "CLI-01", "--handoff"]);
  assert.notEqual(handoff.status, 0);
  assert.match(handoff.stderr, /設計中/);
  const updated = cli(root, ["task", "update", "--id", task.id, "--status", "ready", "--expected-revision", task.revision, "--summary", "Ready"]);
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(JSON.parse(updated.stdout).status, "ready");
  assert.match(await readFile(p, "utf8"), /created; planned/);
  assert.notEqual(cli(root, ["context", "--write"]).status, 0);
});

test("task reader refuses duplicate dependencies and cross-session references", async t => {
  const root = await fixture(t, 2);
  const { createTask, taskRecords } = await api();
  const a = await createTask(root, taskOptions);
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-02", session: "S-2", depends_on: [a.id] }), /same session/);
  const b = await createTask(root, { ...taskOptions, id: "TV-02", depends_on: [a.id] });
  const p = join(root, "work/tasks/" + b.id + ".md");
  await writeFile(p, (await readFile(p, "utf8")).replace('depends_on: ["TV-01"]', 'depends_on: ["TV-01","TV-01"]'));
  await assert.rejects(taskRecords(root), /duplicate/);
});

test("touches は task create --touches で保存・表示され、planned / blocked 以外では変えられず、欄の無い旧 task は [] で読める", async t => {
  const root = await fixture(t);
  const { createTask, updateTask, taskRecords, listTasks } = await api();
  // CLI: カンマ区切りで保存し、task show に出る。
  const created = cli(root, ["task", "create", "--id", "CLI-01", "--title", "CLI slice", "--session", "S-1", "--done-when", "Matches AC-01", "--touches", "apps/sales/**,uc:main.sales.orders"]);
  assert.equal(created.status, 0, created.stderr);
  assert.deepEqual(JSON.parse(created.stdout).touches, ["apps/sales/**", "uc:main.sales.orders"]);
  const shown = JSON.parse(cli(root, ["task", "show", "--id", "CLI-01"]).stdout)[0];
  assert.deepEqual(shown.touches, ["apps/sales/**", "uc:main.sales.orders"]);
  assert.match(await readFile(join(root, "work/tasks/CLI-01.md"), "utf8"), /^touches: \["apps\/sales\/\*\*","uc:main\.sales\.orders"\]$/m);
  // 省略時は空、重複・空・値なしは拒否する。
  assert.deepEqual((await createTask(root, { ...taskOptions, id: "TV-01" })).touches, []);
  for (const touches of ["a/**,a/**", "a/**,", true]) await assert.rejects(createTask(root, { ...taskOptions, id: "TV-09", touches }), /touches/i, String(touches));
  // planned → ready の遷移と一緒に変えられる。ready → running では拒否、running → blocked でも拒否、blocked → ready では変えられる。
  let task = await createTask(root, { ...taskOptions, id: "TV-02", touches: ["apps/a/**"] });
  task = await updateTask(root, { id: task.id, status: "ready", touches: "apps/b/**", expected_revision: task.revision, summary: "範囲を決めた" });
  assert.deepEqual(task.touches, ["apps/b/**"]);
  await assert.rejects(updateTask(root, { id: task.id, status: "running", touches: "apps/c/**", expected_revision: task.revision, summary: "x" }), /Touches may change only while planned or blocked/);
  task = await updateTask(root, { id: task.id, status: "running", expected_revision: task.revision, summary: "開始" });
  assert.deepEqual(task.touches, ["apps/b/**"], "指定しなければ前の値を引き継ぐ");
  await assert.rejects(updateTask(root, { id: task.id, status: "blocked", touches: "apps/c/**", expected_revision: task.revision, summary: "x" }), /Touches may change only while planned or blocked/);
  task = await updateTask(root, { id: task.id, status: "blocked", expected_revision: task.revision, summary: "待ち" });
  task = await updateTask(root, { id: task.id, status: "ready", touches: ["apps/c/**", "uc:main.sales.daily"], expected_revision: task.revision, summary: "範囲を直した" });
  assert.deepEqual((await listTasks(root, { id: "TV-02" }))[0].touches, ["apps/c/**", "uc:main.sales.daily"]);
  // 欄の無い旧 task は [] で読め、次の更新で欄が書かれる。
  const p = join(root, "work/tasks/TV-01.md");
  await writeFile(p, (await readFile(p, "utf8")).replace(/^touches: .*\n/m, ""));
  assert.doesNotMatch(await readFile(p, "utf8"), /^touches:/m);
  const legacy = (await taskRecords(root)).find(record => record.id === "TV-01");
  assert.deepEqual(legacy.touches, []);
  assert.deepEqual(JSON.parse(cli(root, ["task", "show", "--id", "TV-01"]).stdout)[0].touches, []);
  await updateTask(root, { id: "TV-01", status: "ready", expected_revision: legacy.revision, summary: "旧 task を進める" });
  assert.match(await readFile(p, "utf8"), /^touches: \[\]$/m);
  // 手で壊した touches は読めない。
  await writeFile(p, (await readFile(p, "utf8")).replace("touches: []", 'touches: "apps/**"'));
  await assert.rejects(taskRecords(root), /Invalid task array: touches/);
});

test("--touches を繰り返して渡した値もブレースの中のカンマは割らず、1 回で渡した値はカンマで割る", async t => {
  const root = await fixture(t);
  // 繰り返し: ブレースの中のカンマを保つ。判定できない形（ブレース）も保存してよい（drive が 1 本だけで走らせる）。
  const repeated = cli(root, ["task", "create", "--id", "CLI-02", "--title", "CLI slice", "--session", "S-1", "--done-when", "Matches AC-01", "--touches", "src/{a,b}/**", "--touches", "uc:main.sales.orders", "--touches", "screen:UI-01"]);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout).touches, ["src/{a,b}/**", "uc:main.sales.orders", "screen:UI-01"]);
  assert.deepEqual(JSON.parse(cli(root, ["task", "show", "--id", "CLI-02"]).stdout)[0].touches, ["src/{a,b}/**", "uc:main.sales.orders", "screen:UI-01"]);
  // 1 回: 今どおりカンマで割る。
  const once = cli(root, ["task", "create", "--id", "CLI-03", "--title", "CLI slice", "--session", "S-1", "--done-when", "Matches AC-01", "--touches", "src/a/**,uc:none,screen:none"]);
  assert.equal(once.status, 0, once.stderr);
  assert.deepEqual(JSON.parse(once.stdout).touches, ["src/a/**", "uc:none", "screen:none"]);
  // 繰り返しでも重複・空は拒否する。
  const duplicate = cli(root, ["task", "create", "--id", "CLI-04", "--title", "CLI slice", "--session", "S-1", "--done-when", "Matches AC-01", "--touches", "src/a/**", "--touches", "src/a/**"]);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /touches/i);
});

test("--touches は 1 回でも繰り返しでもブレースの外のカンマで割り、ブレースの中は 1 件のまま（task update も同じ）", async t => {
  const root = await fixture(t);
  const create = (id, ...touches) => cli(root, ["task", "create", "--id", id, "--title", "CLI slice", "--session", "S-1", "--done-when", "Matches AC-01", ...touches.flatMap(v => ["--touches", v])]);
  // 繰り返した値の中のカンマも割る（0.13.0 は "apps/a,apps/b" を 1 つのファイル名として保存し、重なりの判定から漏らしていた）。
  const repeated = create("CLI-05", "apps/a,apps/b", "screen:none");
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(JSON.parse(repeated.stdout).touches, ["apps/a", "apps/b", "screen:none"]);
  // カンマの前後の空白は落とす。
  const spaced = create("CLI-06", "apps/c , uc:none", "screen:none");
  assert.equal(spaced.status, 0, spaced.stderr);
  assert.deepEqual(JSON.parse(spaced.stdout).touches, ["apps/c", "uc:none", "screen:none"]);
  // ブレースの中のカンマは、1 回で渡しても繰り返しても割らない。外のカンマは割る。
  const onceBrace = create("CLI-07", "src/{a,b}/**,uc:none,screen:none");
  assert.equal(onceBrace.status, 0, onceBrace.stderr);
  assert.deepEqual(JSON.parse(onceBrace.stdout).touches, ["src/{a,b}/**", "uc:none", "screen:none"]);
  const nested = create("CLI-08", "src/{a,{b,c}}/x,apps/d", "uc:none");
  assert.equal(nested.status, 0, nested.stderr);
  assert.deepEqual(JSON.parse(nested.stdout).touches, ["src/{a,{b,c}}/x", "apps/d", "uc:none"]);
  // 割った結果の空・重複は今どおり拒否する。
  for (const touches of [["apps/a,"], ["apps/a,,apps/b"], ["apps/a,apps/b", "apps/b"]]) {
    const bad = create("CLI-09", ...touches);
    assert.notEqual(bad.status, 0, JSON.stringify(touches));
    assert.match(bad.stderr, /touches/i);
  }
  // task update --touches も同じ規則で入れ直せる（0.13.0 で保存した値を直す道）。
  const shown = JSON.parse(cli(root, ["task", "show", "--id", "CLI-05"]).stdout)[0];
  const updated = cli(root, ["task", "update", "--id", "CLI-05", "--status", "ready", "--expected-revision", shown.revision, "--summary", "touches を入れ直す", "--touches", "apps/a,apps/e", "--touches", "uc:none,screen:none"]);
  assert.equal(updated.status, 0, updated.stderr);
  assert.deepEqual(JSON.parse(cli(root, ["task", "show", "--id", "CLI-05"]).stdout)[0].touches, ["apps/a", "apps/e", "uc:none", "screen:none"]);
});

test("manual current-state edits are archived on a later checkpoint rather than discarded", async t => {
  const root = await fixture(t);
  await checkpointSession(root, { id: "S-1", summary: "First verified state", next: "First next" });
  const p = join(root, "work/sessions/S-1.md");
  await writeFile(p, (await readFile(p, "utf8")).replace("## Verified current state\n\n- First verified state", "## Verified current state\n\n- Human added an important observation"));
  await checkpointSession(root, { id: "S-1", summary: "Second verified state", next: "Second next" });
  const body = await readFile(p, "utf8");
  assert.match(body, /## Verified current state\s+- Second verified state/);
  assert.match(body, /### Previous verified current state\s+- Human added an important observation/);
  assert.match(body, /summary: First verified state/);
});

test("task scalars round-trip YAML-sensitive punctuation as data", async t => {
  const root = await fixture(t);
  const { createTask, taskRecords } = await api();
  const title = '登録: "分類" #チェック';
  await createTask(root, { ...taskOptions, title, done_when: "AC-01: 保存と再読込" });
  const [task] = await taskRecords(root);
  assert.equal(task.title, title);
  const fields = parseFrontmatter(task.text);
  assert.equal(JSON.parse(fields.title), title);
  assert.equal(JSON.parse(fields.done_when), "AC-01: 保存と再読込");
});

test("boolean flags with values refuse instead of silently changing read/write intent", async t => {
  const root = await fixture(t);
  for (const flag of ["--all", "--json", "--write"]) {
    assert.notEqual(cli(root, ["status", flag, "false"]).status, 0);
  }
  await assert.rejects(readFile(join(root, "work/STATUS.md")), /ENOENT/);
});

test("rejects outside verifier references before every writable transition", async t => {
  const { createTask, updateTask } = await api();
  const paths = [[], ["ready"], ["ready", "running"], ["ready", "running", "verifying"], ["ready"], ["ready", "blocked"], [], ["ready", "running", "verifying"]];
  const targets = ["ready", "running", "verifying", "running", "blocked", "ready", "cancelled", "done"];
  for (let i = 0; i < paths.length; i++) {
    const root = await fixture(t);
    let task = await createTask(root, taskOptions);
    for (const status of paths[i]) task = await updateTask(root, { id: task.id, status, expected_revision: task.revision, summary: "Prepare transition" });
    const taskPath = join(root, "work/tasks/TV-01.md"), sessionPath = join(root, "work/sessions/S-1.md");
    const before = await readFile(taskPath, "utf8"), sessionBefore = await readFile(sessionPath, "utf8");
    for (const verifier_evidence of ["../outside-receipt.json", resolve(root, "../outside-receipt.json"), "  ../outside-receipt.json  "]) {
      await assert.rejects(updateTask(root, { id: task.id, status: targets[i], expected_revision: task.revision, summary: "Must reject before save", verifier_evidence }), /inside the repository/);
      assert.equal(await readFile(taskPath, "utf8"), before);
      assert.equal(await readFile(sessionPath, "utf8"), sessionBefore);
    }
    assert.equal(cli(root, ["task", "show", "--id", task.id]).status, 0);
    assert.equal(cli(root, ["status", "--json"]).status, 0);
  }
});

test("public CLI rejects bad verifier input and leaves both start hooks usable", async t => {
  const root = await fixture(t);
  const { createTask, updateTask } = await api();
  const task = await createTask(root, taskOptions);
  const taskPath = join(root, "work/tasks/TV-01.md"), before = await readFile(taskPath, "utf8");
  const args = ["task", "update", "--id", task.id, "--status", "ready", "--expected-revision", task.revision, "--summary", "Reject invalid reference"];
  for (const extra of [["--verifier-evidence", "../outside.json"], ["--verifier-evidence"], ["--verifier-evidence", ""], ["--verifier-evidence", "work/a.json", "--verifier-evidence", "work/b.json"]]) {
    const result = cli(root, [...args, ...extra]);
    assert.notEqual(result.status, 0, result.stdout);
    assert.equal(await readFile(taskPath, "utf8"), before);
    for (const provider of ["claude", "copilot"]) {
      const result = hook(root, provider, "S-1");
      assert.equal(result.status, 0, result.stderr);
      assert.match(JSON.parse(result.stdout).additionalContext, /TV-01/);
    }
  }
  // An in-repository draft reference is not a verified receipt or an approval.
  const sessionPath = join(root, "work/sessions/S-1.md"), sessionBefore = await readFile(sessionPath, "utf8");
  const ready = await updateTask(root, { id: task.id, status: "ready", expected_revision: task.revision, summary: "Draft receipt reference only", verifier_evidence: " work/reviews/not-yet-sealed.json " });
  assert.equal(ready.verifier_evidence, "work/reviews/not-yet-sealed.json");
  assert.equal(JSON.parse(cli(root, ["task", "show", "--id", task.id]).stdout)[0].verifier_evidence, ready.verifier_evidence);
  assert.equal(await readFile(sessionPath, "utf8"), sessionBefore);
});

test("legacy omitted blockers inherit the last explicit value, including none, without writes", async t => {
  for (const eol of ["\n", "\r\n"]) {
    const root = await fixture(t), p = join(root, "work/sessions/S-1.md");
    // Checkpoint layout emitted by memory.mjs at 2ee3e7514f6cc937a75cb667065b9eeb0bc1ebe7.
    let text = replaceSection(await readFile(p, "utf8"), "Blockers and human gates", "- Initial blocker");
    const checkpoint = (summary, blocker) => `\n## Checkpoint 2026-09-10T00:00:00Z\n\n- summary: ${summary}\n- next: Latest next\n${blocker === undefined ? "" : "- blocker: " + blocker + "\n"}`;
    text += checkpoint("First state", "Waiting for existing user decision") + checkpoint("Latest state");
    for (const expected of ["Waiting for existing user decision", "none"]) {
      if (expected === "none") text += checkpoint("Clear blocker", "none") + checkpoint("Latest state");
      // Blank optional fields are not an explicit clearance either.
      text += checkpoint("Latest state", "");
      const before = text.replaceAll("\n", eol);
      await writeFile(p, before);
      for (const command of ["context", "status"]) {
        const result = cli(root, [command, "--json"]);
        assert.equal(result.status, 0, result.stderr);
        const state = JSON.parse(result.stdout).sessions[0];
        assert.equal(state.current, "Latest state");
        assert.equal(state.blocker, expected);
      }
      for (const provider of ["claude", "copilot"]) {
        const result = hook(root, provider, "S-1");
        assert.equal(result.status, 0, result.stderr);
        assert.ok(JSON.parse(result.stdout).additionalContext.includes("- 停止理由: " + expected));
      }
      assert.equal(await readFile(p, "utf8"), before);
      assert.equal(parseFrontmatter(before).gate_status, "approved");
    }
  }
});

test("initial blocker content is archived before replacement", async t => {
  const root = await fixture(t), p = join(root, "work/sessions/S-1.md");
  const oldBody = "- Initial important blocker\n- Owner decision still required";
  await writeFile(p, replaceSection(await readFile(p, "utf8"), "Blockers and human gates", oldBody).replaceAll("\n", "\r\n"));
  await checkpointSession(root, { id: "S-1", summary: "New state", next: "New next", blocker: "none" });
  const after = await readFile(p, "utf8");
  assert.equal(sectionBody(after, "Blockers and human gates"), "- none");
  assert.ok(after.includes("### Previous blockers and human gates\n\n" + oldBody));
  assert.equal(currentCheckpoint(after).blocker, "none");
});

test("manually added blockers survive later checkpoints and unchanged bodies are not rearchived", async t => {
  const root = await fixture(t), p = join(root, "work/sessions/S-1.md");
  await checkpointSession(root, { id: "S-1", summary: "First", next: "Next", blocker: "Waiting" });
  const manual = "- Waiting\n- Human added a critical dependency";
  await writeFile(p, replaceSection(await readFile(p, "utf8"), "Blockers and human gates", manual));
  // Omission does not overwrite the human's section.
  await checkpointSession(root, { id: "S-1", summary: "Second", next: "Next" });
  assert.equal(sectionBody(await readFile(p, "utf8"), "Blockers and human gates"), manual);
  await checkpointSession(root, { id: "S-1", summary: "Third", next: "Next", blocker: "none" });
  const after = await readFile(p, "utf8");
  assert.ok(after.includes("### Previous blockers and human gates\n\n" + manual));
  const archives = text => [...text.matchAll(/^## Previous state archived /gm)].length;
  await checkpointSession(root, { id: "S-1", summary: "Fourth", next: "Next", blocker: "none" });
  assert.equal(archives(await readFile(p, "utf8")), archives(after));
});

test("older format-2 sessions archive a blocker not present in earlier checkpoints", async t => {
  const root = await fixture(t), p = join(root, "work/sessions/S-1.md");
  let text = await readFile(p, "utf8");
  text = text.replace("status: active", "status: active\ncheckpoint_format: 2");
  text = replaceSection(text, "Blockers and human gates", "- Unarchived legacy blocker");
  text += "\n## Checkpoint 2026-09-10T00:00:00Z\n\n- summary: Initial state 1\n- next: Initial next 1\n";
  await writeFile(p, text);
  await checkpointSession(root, { id: "S-1", summary: "New state", next: "New next", blocker: "none" });
  const after = await readFile(p, "utf8");
  assert.match(after, /### Previous blockers and human gates\s+- Unarchived legacy blocker/);
  assert.equal(sectionBody(after, "Blockers and human gates"), "- none");
});

test("counts code commits after the last record in CLI and both hooks, ignoring record-only commits", async t => {
  const root = await fixture(t, 9);
  const t0 = Math.floor(Date.now() / 1000) - 3 * 86400;
  for (let index = 1; index <= 9; index++) await setCheckpoint(root, "S-" + index, isoAt(t0));
  gitInit(root);
  await commitAt(root, t0 - 3600, {}, "initial");
  // 最終記録の後に、作業記録とアプリを一緒にコミットし、その後アプリだけを2回コミットする。
  const s1 = join(root, "work/sessions/S-1.md");
  await commitAt(root, t0 + 600, { "work/sessions/S-1.md": (await readFile(s1, "utf8")) + "\n- 記録とコードを一緒にコミット\n", "app/main.py": "print(1)\n" });
  await commitAt(root, t0 + 1200, { "app/main.py": "print(2)\n" });
  await commitAt(root, t0 + 1800, { "app/main.py": "print(3)\n" });
  // 外側から渡された GIT_DIR / GIT_INDEX_FILE を数えに持ち込まない（別のリポジトリのコミットを数えない）。
  const decoy = await tempDir(t, "harness-visibility-decoy-");
  gitInit(decoy);
  for (let index = 0; index < 5; index++) await commitAt(decoy, t0 + 100 + index, { ["d" + index + ".txt"]: String(index) });
  const outsideGit = { GIT_DIR: join(decoy, ".git"), GIT_INDEX_FILE: join(decoy, ".git", "index") };
  const indexBefore = await readFile(join(root, ".git/index"));
  const sessionsBefore = await Promise.all([1, 2].map(i => readFile(join(root, "work/sessions/S-" + i + ".md"), "utf8")));

  const json = cli(root, ["context", "--all", "--json"], outsideGit);
  assert.equal(json.status, 0, json.stderr);
  const sessions = JSON.parse(json.stdout).sessions;
  const one = sessions.find(s => s.id === "S-1"), two = sessions.find(s => s.id === "S-2");
  assert.equal(one.commitsSinceRecord, 2);
  assert.equal(one.commitCountReason, null);
  assert.ok(Number.isInteger(one.elapsedSeconds) && one.elapsedSeconds >= 3 * 86400, String(one.elapsedSeconds));
  // S-2 は作業記録をコミットしていないので、起点は最終記録の時刻。一緒のコミットも数える。
  assert.equal(two.commitsSinceRecord, 3);
  const text = cli(root, ["context", "--session", "S-1"], outsideGit);
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.length < 12000);
  const section = sessionSection(text.stdout, "S-1");
  assert.ok(section.includes("- 最終記録: " + isoAt(t0) + "（3日前。以降のコミット 2件）"), section);
  assert.match(section, new RegExp(STALE_NOTE + ".*session checkpoint"));
  for (const provider of ["claude", "copilot"]) {
    const result = spawnSync(process.execPath, [join(root, "tools/agent-hook.mjs"), "context", "--provider", provider], {
      cwd: root, shell: false, encoding: "utf8", input: "{}", timeout: 15000,
      env: { ...process.env, HARNESS_SESSION_ID: "S-1", HARNESS_LOOP_ID: "", ...outsideGit } });
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).additionalContext;
    assert.ok(Buffer.byteLength(context) < 10000, String(Buffer.byteLength(context)));
    const hookSection = sessionSection(context, "S-1");
    assert.match(hookSection, /\d+日前。以降のコミット 2件/);
    assert.ok(hookSection.includes(STALE_NOTE), hookSection);
  }
  // 表示はファイル（作業記録・git の index）を書き換えない。
  assert.deepEqual(await readFile(join(root, ".git/index")), indexBefore);
  assert.deepEqual(await Promise.all([1, 2].map(i => readFile(join(root, "work/sessions/S-" + i + ".md"), "utf8"))), sessionsBefore);
  assert.equal(git(root, ["status", "--porcelain"]), "");

  // work/ だけを変えたコミットは数えない。
  await commitAt(root, t0 + 2400, { "work/evidence/extra.md": "# 追加の証拠\n" });
  let state = JSON.parse(cli(root, ["context", "--all", "--json"]).stdout).sessions;
  assert.equal(state.find(s => s.id === "S-1").commitsSinceRecord, 2);
  assert.equal(state.find(s => s.id === "S-2").commitsSinceRecord, 3);
  // checkpoint で現在地を更新すると 0 件になり、注意文は出ない。checkpoint だけのコミットも数えない。
  await checkpointSession(root, { id: "S-1", summary: "現在地を確かめた", next: "続きを進める" });
  const checkpointAt = Math.floor(Date.now() / 1000);
  await commitAt(root, checkpointAt, { "work/sessions/S-1.md": await readFile(s1, "utf8") });
  state = JSON.parse(cli(root, ["context", "--all", "--json"]).stdout).sessions;
  assert.equal(state.find(s => s.id === "S-1").commitsSinceRecord, 0);
  assert.equal(state.find(s => s.id === "S-2").commitsSinceRecord, 3);
  const after = sessionSection(cli(root, ["context", "--session", "S-1"]).stdout, "S-1");
  assert.match(after, /- 最終記録: \S+（1分以内。以降のコミット 0件）/);
  assert.ok(!after.includes(STALE_NOTE), after);
  for (const provider of ["claude", "copilot"]) {
    const hookSection = sessionSection(JSON.parse(hook(root, provider, "S-1").stdout).additionalContext, "S-1");
    assert.match(hookSection, /以降のコミット 0件/);
    assert.ok(!hookSection.includes(STALE_NOTE), hookSection);
  }
  // その後のアプリのコミットはまた数える。
  await commitAt(root, checkpointAt + 60, { "app/main.py": "print(4)\n" });
  assert.equal(JSON.parse(cli(root, ["context", "--all", "--json"]).stdout).sessions.find(s => s.id === "S-1").commitsSinceRecord, 1);
});

test("reports unknown commit counts without failing outside git, under a parent repository, and without git", async t => {
  // git の管理外（今の fixture）。過去の最終記録は日数で出す。
  const root = await fixture(t);
  const plain = cli(root, ["context", "--json"]);
  assert.equal(plain.status, 0, plain.stderr);
  const s = JSON.parse(plain.stdout).sessions[0];
  assert.equal(s.commitsSinceRecord, null);
  assert.equal(s.commitCountReason, "not-a-repository");
  assert.ok(s.elapsedSeconds > 0);
  const text = cli(root, ["context"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /- 最終記録: 2026-09-01T00:00:00Z（\d+日前。コミット数は確認できません）/);
  assert.ok(!text.stdout.includes(STALE_NOTE));
  for (const provider of ["claude", "copilot"]) {
    const result = hook(root, provider, "S-1");
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).additionalContext, /\d+日前。コミット数は確認できません/);
  }

  // 親のリポジトリの中にあり、自分の .git を持たない案件。親のコミットを数えない。
  const outer = await tempDir(t, "harness-visibility-parent-");
  const nested = join(outer, "project");
  await cp(root, nested, { recursive: true });
  gitInit(outer);
  const day = Date.parse("2026-09-02T00:00:00Z") / 1000;
  await commitAt(outer, day, {}, "parent initial");
  for (let index = 0; index < 3; index++) await commitAt(outer, day + 3600 * (index + 1), { ["project/app/p" + index + ".py"]: String(index) });
  const nestedJson = cli(nested, ["context", "--json"]);
  assert.equal(nestedJson.status, 0, nestedJson.stderr);
  assert.equal(JSON.parse(nestedJson.stdout).sessions[0].commitsSinceRecord, null);
  assert.equal(JSON.parse(nestedJson.stdout).sessions[0].commitCountReason, "outside-project-root");
  assert.match(cli(nested, ["context"]).stdout, /コミット数は確認できません/);
  assert.match(JSON.parse(hook(nested, "claude", "S-1").stdout).additionalContext, /コミット数は確認できません/);

  // git が無い（PATH から外す）。表示は止めない。
  const repo = await fixture(t);
  gitInit(repo);
  await commitAt(repo, day, {}, "initial");
  await commitAt(repo, day + 60, { "app/main.py": "print(1)\n" });
  assert.equal(JSON.parse(cli(repo, ["context", "--json"]).stdout).sessions[0].commitsSinceRecord, 1);
  const emptyDir = await tempDir(t, "harness-visibility-nogit-");
  const missingJson = runWithoutGit(repo, "tools/harness.mjs", ["context", "--json"], emptyDir);
  assert.equal(missingJson.status, 0, missingJson.stderr);
  assert.equal(JSON.parse(missingJson.stdout).sessions[0].commitsSinceRecord, null);
  assert.equal(JSON.parse(missingJson.stdout).sessions[0].commitCountReason, "git-unavailable");
  const missingText = runWithoutGit(repo, "tools/harness.mjs", ["context"], emptyDir);
  assert.equal(missingText.status, 0, missingText.stderr);
  assert.match(missingText.stdout, /\d+日前。コミット数は確認できません/);
  for (const provider of ["claude", "copilot"]) {
    const result = runWithoutGit(repo, "tools/agent-hook.mjs", ["context", "--provider", provider], emptyDir, "{}");
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).additionalContext, /コミット数は確認できません/);
  }
});

test("elapsed time never goes negative and missing or unreadable checkpoints keep the old line", async t => {
  const root = await fixture(t, 3);
  await setCheckpoint(root, "S-1", "2099-01-01T00:00:00Z");
  await setCheckpoint(root, "S-2", null);
  await setCheckpoint(root, "S-3", "someday");
  const json = cli(root, ["context", "--all", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const sessions = Object.fromEntries(JSON.parse(json.stdout).sessions.map(s => [s.id, s]));
  assert.equal(sessions["S-1"].elapsedSeconds, 0);
  for (const id of ["S-2", "S-3"]) {
    assert.equal(sessions[id].elapsedSeconds, null);
    assert.equal(sessions[id].commitsSinceRecord, null);
    assert.equal(sessions[id].commitCountReason, "no-checkpoint");
  }
  const text = cli(root, ["context", "--all"]).stdout;
  assert.ok(sessionSection(text, "S-1").includes("- 最終記録: 2099-01-01T00:00:00Z（1分以内。コミット数は確認できません）"));
  assert.doesNotMatch(text, /-\d+(分|時間|日)前/);
  assert.match(sessionSection(text, "S-2"), /^- 最終記録: 未記録$/m);
  assert.match(sessionSection(text, "S-3"), /^- 最終記録: someday$/m);
});

test("counting uses at most three read-only git calls and treats a timeout as unknown", async t => {
  const root = await fixture(t, 9);
  gitInit(root);
  await commitAt(root, Date.parse("2026-09-02T00:00:00Z") / 1000, {}, "initial");
  await commitAt(root, Date.parse("2026-09-03T00:00:00Z") / 1000, { "app/main.py": "print(1)\n" });
  const { workState } = await import("../tools/lib/work-state.mjs");
  const { commandResult } = await import("../tools/lib/shared.mjs");
  const calls = [];
  const state = await workState(root, { all: true, gitRunner: (argv, options) => { calls.push(argv); return commandResult("git", argv, options); } });
  assert.ok(calls.length > 0 && calls.length <= 3, String(calls.length));
  for (const argv of calls) {
    assert.equal(argv[0], "--no-optional-locks");
    assert.ok(["rev-parse", "log"].includes(argv.find(arg => !arg.startsWith("-") && arg !== "core.quotePath=false")), argv.join(" "));
  }
  assert.equal(state.sessions.length, 9);
  assert.ok(state.sessions.every(s => s.commitsSinceRecord === 1), JSON.stringify(state.sessions.map(s => s.commitsSinceRecord)));
  const timedOut = await workState(root, { gitRunner: () => ({ ok: false, status: null, signal: "SIGTERM", stdout: "", stderr: "", error: "spawnSync git ETIMEDOUT" }) });
  assert.ok(timedOut.sessions.every(s => s.commitsSinceRecord === null && s.commitCountReason === "git-timeout"));
});

// task 作成時の受入 ID の検査と、受入条件ごとの task の網羅（task coverage）。
const REQUIREMENT = "docs/harness/requirements/work.md";
async function taskFileExists(root, id) {
  return readFile(join(root, "work/tasks/" + id + ".md"), "utf8").then(() => true, () => false);
}

test("done_when の要件に無い受入 ID は全部並べて拒否し、要件にある ID だけなら draft の要件でも作れる", async t => {
  const root = await fixture(t);
  await put(root, REQUIREMENT, "---\nstatus: draft\n---\n# 要件\n\n## 受入条件\n\n- AC-01: 保存できる。\n- AC-02: 再読込できる。\n");
  const { createTask } = await api();
  const rejected = createTask(root, { ...taskOptions, done_when: "AC-01 と FN-09 と AC-03 を確かめる（FN-09 は再掲）" });
  await assert.rejects(rejected, error => {
    assert.match(error.message, /done_when の受入 ID が要件 docs\/harness\/requirements\/work\.md にありません: FN-09, AC-03。/);
    assert.doesNotMatch(error.message, /AC-01/);
    return true;
  });
  assert.equal(await taskFileExists(root, "TV-01"), false, "拒否した時は task のファイルを作らない");
  const created = await createTask(root, { ...taskOptions, done_when: "AC-01 と AC-02 を確かめる" });
  assert.equal(created.done_when, "AC-01 と AC-02 を確かめる");
  assert.equal(await taskFileExists(root, "TV-01"), true);
  // 公開の CLI でも同じく拒否し、文言に無い ID が並ぶ。
  const cliRejected = cli(root, ["task", "create", "--id", "CLI-01", "--title", "CLI slice", "--session", "S-1", "--done-when", "AC-04 を確かめる"]);
  assert.notEqual(cliRejected.status, 0);
  assert.match(cliRejected.stderr, /にありません: AC-04/);
  assert.equal(await taskFileExists(root, "CLI-01"), false);
});

test("受入 ID の形の語が無ければ受入条件の無い要件でも作れ、受入条件の読めない要件に ID を書くと拒否し、UTF-8 のような語も拒否する", async t => {
  const root = await fixture(t);
  const { createTask } = await api();
  await put(root, REQUIREMENT, "---\nstatus: draft\n---\n# 要件\n\n本文だけで、受入条件はまだ無い。\n");
  const plain = await createTask(root, { ...taskOptions, done_when: "一覧の配置を相談できる" });
  assert.equal(plain.status, "planned");
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-02", done_when: "AC-01 を確かめる" }),
    /要件の受入条件を読めません（docs\/harness\/requirements\/work\.md）: No acceptance criteria[^\n]*要件に受入条件を書いてから作り直してください/);
  assert.equal(await taskFileExists(root, "TV-02"), false);
  await put(root, REQUIREMENT, "---\nstatus: accepted\n---\n- AC-01: 保存できる。\n");
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-03", done_when: "AC-01 の保存を UTF-8 で確かめる" }),
    /にありません: UTF-8。受入 ID でない語（UTF-8 など）は言い換えるか/);
  assert.equal(await taskFileExists(root, "TV-03"), false);
  await createTask(root, { ...taskOptions, id: "TV-04", done_when: "AC-01 の保存を文字コード utf8 で確かめる" });
});

test("acceptanceCoverage は task の無い ID と cancelled の task だけの ID を分け、生きた task が 1 つでも触れれば覆われている", async () => {
  const { acceptanceCoverage } = await api();
  const definitions = ["AC-01", "AC-02", "AC-03", "AC-04"].map(id => ({ id, body: "本文" }));
  const result = acceptanceCoverage(definitions, [
    { id: "T-01", status: "done", done_when: "AC-01" },
    { id: "T-02", status: "cancelled", done_when: "AC-01 と AC-02" },
    { id: "T-03", status: "cancelled", done_when: "AC-03" },
    { id: "T-04", status: "planned", done_when: "受入 ID の無い作業" }
  ]);
  assert.deepEqual(result, { acceptance: ["AC-01", "AC-02", "AC-03", "AC-04"], withoutTasks: ["AC-04"], onlyCancelled: ["AC-02", "AC-03"], tasks: ["T-01", "T-02", "T-03", "T-04"] });
  assert.deepEqual(acceptanceCoverage(definitions.slice(0, 1), []), { acceptance: ["AC-01"], withoutTasks: ["AC-01"], onlyCancelled: [], tasks: [] });
});

test("task coverage（CLI）は要件ごとに withoutTasks と onlyCancelled を返し、別 session の同じ要件の task も数え、読めない要件は終了 0 で unreadable", async t => {
  const root = await fixture(t, 2);
  await put(root, REQUIREMENT, "---\nstatus: accepted\n---\n# 要件\n\n## 受入条件\n\n- AC-01: 保存できる。\n- AC-02: 再読込できる。\n- AC-03: 削除できる。\n- AC-04: 一覧に出る。\n");
  const { createTask, updateTask } = await api();
  await createTask(root, { ...taskOptions, id: "TV-01", session: "S-1", done_when: "AC-01 を確かめる" });
  await createTask(root, { ...taskOptions, id: "TV-02", session: "S-2", done_when: "AC-02 を確かめる" });
  const dropped = await createTask(root, { ...taskOptions, id: "TV-03", session: "S-1", done_when: "AC-03 を確かめる" });
  await updateTask(root, { id: dropped.id, status: "cancelled", expected_revision: dropped.revision, summary: "やめた" });
  const result = cli(root, ["task", "coverage", "--session", "S-1"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { session: "S-1", requirements: [
    { requirement: REQUIREMENT, acceptance: ["AC-01", "AC-02", "AC-03", "AC-04"], withoutTasks: ["AC-04"], onlyCancelled: ["AC-03"], tasks: ["TV-01", "TV-02", "TV-03"] }
  ] });
  // 読めない要件: 受入条件の無い要件を持つ session。終了 0 で、その要素に unreadable が入り、acceptance 等は空。
  await put(root, "docs/harness/requirements/broken.md", "# 受入条件の無い要件\n");
  const sessionText = await readFile(join(root, "work/sessions/S-2.md"), "utf8");
  await put(root, "work/sessions/S-3.md", sessionText.replace("id: S-2", "id: S-3").replace("requirement: " + REQUIREMENT, "requirement: docs/harness/requirements/broken.md"));
  const unreadable = cli(root, ["task", "coverage", "--session", "S-3"]);
  assert.equal(unreadable.status, 0, unreadable.stderr);
  const report = JSON.parse(unreadable.stdout);
  assert.equal(report.session, "S-3");
  assert.equal(report.requirements.length, 1);
  assert.equal(report.requirements[0].requirement, "docs/harness/requirements/broken.md");
  assert.match(report.requirements[0].unreadable, /No acceptance criteria/);
  assert.deepEqual([report.requirements[0].acceptance, report.requirements[0].withoutTasks, report.requirements[0].onlyCancelled, report.requirements[0].tasks], [[], [], [], []]);
  // --session は必須。知らない引数は止める。読み取りだけなので task のファイルは変わらない。
  const before = await readFile(join(root, "work/tasks/TV-01.md"), "utf8");
  const missing = cli(root, ["task", "coverage"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--session ID が要ります/);
  assert.notEqual(cli(root, ["task", "coverage", "--session", "S-1", "--all"]).status, 0);
  assert.equal(await readFile(join(root, "work/tasks/TV-01.md"), "utf8"), before);
});

// task coverage は要件のパスを正規化した鍵で比べる（./・.. の回り道、win32 では \ と大文字小文字）。
// 手で書いた（または古い）task は session と違う表記の requirement を持ちうるので、task のファイルを直接置く。
async function putTask(root, { id, session, requirement, architecture = "docs/harness/design/work.md", done_when, status = "planned" }) {
  const now = "2026-11-08T00:00:00Z";
  const task = { id, title: "Task " + id, session, requirement, architecture, done_when, risk: "low", status,
    depends_on: [], evidence: [], verifier_evidence: "none", created: now, updated: now,
    integration_contract: "none", integration_release: "none", integration_environment: "none", touches: [] };
  await put(root, "work/tasks/" + id + ".md", "---\n" + Object.entries(task).map(([key, value]) => key + ": " + JSON.stringify(value)).join("\n") +
    "\n---\n\n# Task " + id + ": " + task.title + "\n\n## History\n\n- " + now + ": created; planned\n");
}
async function setSessionRequirement(root, id, requirement) {
  const path = "work/sessions/" + id + ".md";
  await put(root, path, (await readFile(join(root, path), "utf8")).replace("requirement: " + REQUIREMENT, "requirement: " + requirement));
}
const FOUR_ACCEPTANCE = "---\nstatus: accepted\n---\n# 要件\n\n## 受入条件\n\n- AC-01: 保存できる。\n- AC-02: 再読込できる。\n- AC-03: 削除できる。\n- AC-04: 一覧に出る。\n";

test("./ や .. の回り道で同じ要件を指す task を同じ要件として数え、要件を重複して並べない", async t => {
  const root = await fixture(t, 3);
  await put(root, REQUIREMENT, FOUR_ACCEPTANCE);
  await setSessionRequirement(root, "S-2", "./" + REQUIREMENT);
  await setSessionRequirement(root, "S-3", "docs/harness/requirements/../requirements/work.md");
  const { createTask, taskCoverage } = await api();
  await createTask(root, { ...taskOptions, id: "TV-01", session: "S-1", done_when: "AC-01 を確かめる" });
  await createTask(root, { ...taskOptions, id: "TV-02", session: "S-2", done_when: "AC-02 を確かめる" });
  await createTask(root, { ...taskOptions, id: "TV-03", session: "S-3", done_when: "AC-03 を確かめる" });
  // S-1 の task なのに ./ 付きで書かれた requirement（手書き）。対象の要件の重複除きも同じ鍵で行う。
  await putTask(root, { id: "TV-04", session: "S-1", requirement: "./" + REQUIREMENT, done_when: "AC-04 を確かめる" });
  const expected = { session: "S-1", requirements: [
    { requirement: REQUIREMENT, acceptance: ["AC-01", "AC-02", "AC-03", "AC-04"], withoutTasks: [], onlyCancelled: [], tasks: ["TV-01", "TV-02", "TV-03", "TV-04"] }
  ] };
  for (const platform of ["win32", "linux"]) assert.deepEqual(await taskCoverage(root, { session: "S-1", platform }), expected, platform);
  const result = cli(root, ["task", "coverage", "--session", "S-1"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), expected);
  // 表示する requirement は最初に現れた表記（session の requirement を優先）。
  const fromS2 = await taskCoverage(root, { session: "S-2", platform: "linux" });
  assert.deepEqual(fromS2.requirements.map(r => [r.requirement, r.tasks]), [["./" + REQUIREMENT, ["TV-01", "TV-02", "TV-03", "TV-04"]]]);
  // 公開の CLI に platform の引数は増やさない。
  assert.notEqual(cli(root, ["task", "coverage", "--session", "S-1", "--platform", "linux"]).status, 0);
});

test("win32 では \\ と大文字小文字だけの違いを同じ要件とし、win32 以外では別の要件として扱う", async t => {
  const root = await fixture(t);
  await put(root, REQUIREMENT, FOUR_ACCEPTANCE);
  const { createTask, taskCoverage, requirementKey } = await api();
  await createTask(root, { ...taskOptions, id: "TV-01", session: "S-1", done_when: "AC-01 を確かめる" });
  const backslash = REQUIREMENT.replaceAll("/", "\\"), upper = "Docs/Harness/Requirements/WORK.md";
  await putTask(root, { id: "TV-02", session: "S-1", requirement: backslash, done_when: "AC-02 を確かめる" });
  await putTask(root, { id: "TV-03", session: "S-1", requirement: upper, done_when: "AC-03 を確かめる" });
  assert.deepEqual(await taskCoverage(root, { session: "S-1", platform: "win32" }), { session: "S-1", requirements: [
    { requirement: REQUIREMENT, acceptance: ["AC-01", "AC-02", "AC-03", "AC-04"], withoutTasks: ["AC-04"], onlyCancelled: [], tasks: ["TV-01", "TV-02", "TV-03"] }
  ] });
  // win32 以外: \ はファイル名の文字、大文字小文字は別のファイル。3 つの要件として並び、互いの task を数えない。
  for (const platform of ["linux", "darwin"]) {
    const other = await taskCoverage(root, { session: "S-1", platform });
    assert.deepEqual(other.requirements.map(r => [r.requirement, r.tasks]), [[REQUIREMENT, ["TV-01"]], [backslash, ["TV-02"]], [upper, ["TV-03"]]], platform);
    assert.deepEqual(other.requirements[0].withoutTasks, ["AC-02", "AC-03", "AC-04"], platform);
  }
  // 鍵そのもの: ./・.. はどの platform でもそろい、\ と大文字小文字は win32 だけでそろう。
  for (const platform of ["win32", "linux"]) {
    assert.equal(requirementKey(root, "./" + REQUIREMENT, platform), REQUIREMENT, platform);
    assert.equal(requirementKey(root, "docs/x/../harness/requirements/work.md", platform), REQUIREMENT, platform);
  }
  assert.equal(requirementKey(root, backslash, "win32"), REQUIREMENT);
  assert.equal(requirementKey(root, upper, "win32"), REQUIREMENT);
  assert.equal(requirementKey(root, backslash, "linux"), backslash);
  assert.equal(requirementKey(root, upper, "linux"), upper);
});

test("リポジトリの外を指す requirement はその要素が unreadable になるだけで、他の要件の網羅は返る", async t => {
  const root = await fixture(t, 2);
  await put(root, REQUIREMENT, FOUR_ACCEPTANCE);
  await setSessionRequirement(root, "S-2", "../outside.md");
  const { createTask, taskCoverage, requirementKey } = await api();
  await createTask(root, { ...taskOptions, id: "TV-01", session: "S-1", done_when: "AC-01 を確かめる" });
  // S-2 の task（手書き）は中の要件を持つ。session の要件は外を指す。
  await putTask(root, { id: "TV-02", session: "S-2", requirement: "./" + REQUIREMENT, done_when: "AC-02 を確かめる" });
  for (const platform of ["win32", "linux"]) {
    const report = await taskCoverage(root, { session: "S-2", platform });
    assert.equal(report.session, "S-2");
    assert.deepEqual(report.requirements.map(r => r.requirement), ["../outside.md", "./" + REQUIREMENT], platform);
    const [outside, inside] = report.requirements;
    assert.match(outside.unreadable, /must stay inside the repository: \.\.\/outside\.md/);
    assert.deepEqual([outside.acceptance, outside.withoutTasks, outside.onlyCancelled, outside.tasks], [[], [], [], []]);
    assert.deepEqual(inside, { requirement: "./" + REQUIREMENT, acceptance: ["AC-01", "AC-02", "AC-03", "AC-04"], withoutTasks: ["AC-03", "AC-04"], onlyCancelled: [], tasks: ["TV-01", "TV-02"] });
    assert.throws(() => requirementKey(root, "../outside.md", platform), /inside the repository/);
  }
  const result = cli(root, ["task", "coverage", "--session", "S-2"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).requirements[0].unreadable, /inside the repository/);
});

// task と session の requirement・architecture は requirementKey の鍵で比べる（表記だけの違いでは拒まない）。
const DESIGN = "docs/harness/design/work.md";
function showTask(root, id) {
  const result = cli(root, ["task", "show", "--id", id]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout)[0];
}

test("表記だけが session と違う手書きの task も task note・task update（CLI）で拒まれず、保存した表記は変わらない", async t => {
  const root = await fixture(t);
  const requirement = "./" + REQUIREMENT, architecture = "docs/harness/requirements/../design/work.md";
  await putTask(root, { id: "TV-01", session: "S-1", requirement, architecture, done_when: "AC-01 を確かめる" });
  const noted = cli(root, ["task", "note", "--id", "TV-01", "--expected-revision", showTask(root, "TV-01").revision, "--summary", "表記違いでも書ける"]);
  assert.equal(noted.status, 0, noted.stderr);
  const updated = cli(root, ["task", "update", "--id", "TV-01", "--status", "ready", "--expected-revision", showTask(root, "TV-01").revision, "--summary", "Ready"]);
  assert.equal(updated.status, 0, updated.stderr);
  const after = showTask(root, "TV-01");
  assert.deepEqual([after.status, after.requirement, after.architecture], ["ready", requirement, architecture]);
  const text = await readFile(join(root, "work/tasks/TV-01.md"), "utf8");
  assert.match(text, /progress; 表記違いでも書ける/);
  assert.match(text, /planned -> ready; Ready/);
  // 今の platform での \ と大文字小文字: win32 では同じファイルとして通り、win32 以外では別のファイルとして拒む。
  await putTask(root, { id: "TV-02", session: "S-1", requirement: "Docs\\Harness\\Requirements\\WORK.md", architecture: DESIGN.replaceAll("/", "\\"), done_when: "AC-01 を確かめる" });
  const before = await readFile(join(root, "work/tasks/TV-02.md"), "utf8");
  const result = cli(root, ["task", "note", "--id", "TV-02", "--expected-revision", showTask(root, "TV-02").revision, "--summary", "大文字と区切り"]);
  if (process.platform === "win32") assert.equal(result.status, 0, result.stderr);
  else {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must match its session/);
    assert.equal(await readFile(join(root, "work/tasks/TV-02.md"), "utf8"), before);
  }
});

test("別のファイルを指す requirement・architecture と、外を指す session の要件は今と同じく task note・task update で拒み、task を書き換えない", async t => {
  const root = await fixture(t, 2);
  await put(root, "docs/harness/requirements/other.md", "---\nstatus: accepted\n---\n- AC-01: Other.\n");
  await put(root, "docs/harness/design/other.md", "# Other design\n");
  await putTask(root, { id: "TV-01", session: "S-1", requirement: "docs/harness/requirements/other.md", done_when: "AC-01 を確かめる" });
  await putTask(root, { id: "TV-02", session: "S-1", requirement: REQUIREMENT, architecture: "./docs/harness/design/other.md", done_when: "AC-01 を確かめる" });
  await setSessionRequirement(root, "S-2", "../outside.md");
  await putTask(root, { id: "TV-03", session: "S-2", requirement: REQUIREMENT, done_when: "AC-01 を確かめる" });
  for (const id of ["TV-01", "TV-02", "TV-03"]) {
    const path = join(root, "work/tasks/" + id + ".md"), before = await readFile(path, "utf8");
    const revision = showTask(root, id).revision;
    for (const args of [["note", "--summary", "拒まれる"], ["update", "--status", "ready", "--summary", "拒まれる"]]) {
      const [action, ...rest] = args;
      const result = cli(root, ["task", action, "--id", id, "--expected-revision", revision, ...rest]);
      assert.notEqual(result.status, 0, id + " " + action);
      assert.match(result.stderr, /must match its session/, id + " " + action);
    }
    assert.equal(await readFile(path, "utf8"), before, id);
  }
});

test("assertTaskSessionScope は ./・.. をどの platform でもそろえ、\\ と大文字小文字は win32 だけでそろえ、別のファイルと外は拒む", async t => {
  const root = await fixture(t);
  const { assertTaskSessionScope } = await api();
  const session = { requirement: REQUIREMENT, architecture: DESIGN };
  const scope = (requirement, architecture = DESIGN) => ({ requirement, architecture });
  for (const platform of ["win32", "linux", "darwin"]) {
    for (const task of [scope(REQUIREMENT), scope("./" + REQUIREMENT, "./" + DESIGN), scope("docs/x/../harness/requirements/work.md", "docs/harness/requirements/../design/work.md")]) {
      assert.doesNotThrow(() => assertTaskSessionScope(root, task, session, platform), platform + " " + task.requirement);
    }
    for (const task of [scope("docs/harness/requirements/other.md"), scope(REQUIREMENT, "docs/harness/design/other.md"), scope("../outside.md"), scope(REQUIREMENT, "../outside.md")]) {
      assert.throws(() => assertTaskSessionScope(root, task, session, platform), /must match its session/, platform + " " + task.requirement + " " + task.architecture);
    }
    // session の側が外を指す時も鍵が作れないので拒む。
    assert.throws(() => assertTaskSessionScope(root, scope(REQUIREMENT), scope("../outside.md"), platform), /must match its session/, platform);
  }
  const backslash = scope(REQUIREMENT.replaceAll("/", "\\"), DESIGN.replaceAll("/", "\\"));
  const upper = scope("Docs/Harness/Requirements/WORK.md", "DOCS/harness/design/Work.md");
  for (const task of [backslash, upper]) {
    assert.doesNotThrow(() => assertTaskSessionScope(root, task, session, "win32"), task.requirement);
    for (const platform of ["linux", "darwin"]) assert.throws(() => assertTaskSessionScope(root, task, session, platform), /must match its session/, platform + " " + task.requirement);
  }
  // requirement だけ、architecture だけの違いでも win32 以外では拒む。
  assert.throws(() => assertTaskSessionScope(root, scope(REQUIREMENT, DESIGN.toUpperCase()), session, "linux"), /must match its session/);
  assert.throws(() => assertTaskSessionScope(root, scope(REQUIREMENT.toUpperCase(), DESIGN), session, "linux"), /must match its session/);
});

// task create は完全一致だけ。表記違いを許す入口でも、絶対パスと外を回る .. は鍵が一致しても拒む。
const repositoryName = root => root.split(/[\\/]/).pop();

test("task create は絶対パス・外を回る ..・./ の表記違いを今までどおり拒み、task を作らない", async t => {
  const root = await fixture(t);
  const absolute = join(root, REQUIREMENT), roundTrip = "../" + repositoryName(root) + "/" + REQUIREMENT;
  const cases = [
    ["--requirement", absolute], ["--requirement", roundTrip], ["--requirement", "./" + REQUIREMENT],
    ["--architecture", join(root, DESIGN)], ["--architecture", "../" + repositoryName(root) + "/" + DESIGN], ["--architecture", "./" + DESIGN]
  ];
  if (process.platform === "win32") cases.push(["--requirement", REQUIREMENT.replaceAll("/", "\\")], ["--requirement", REQUIREMENT.toUpperCase()]);
  for (const [flag, value] of cases) {
    const result = cli(root, ["task", "create", "--id", "TV-01", "--title", "表記違い", "--session", "S-1", "--done-when", "AC-01 を確かめる", flag, value]);
    assert.notEqual(result.status, 0, flag + " " + value);
    assert.match(result.stderr, /must match its session/, flag + " " + value);
    assert.equal(await taskFileExists(root, "TV-01"), false, flag + " " + value);
  }
  // ライブラリから呼んでも同じ。session と同じ文字列なら今までどおり作れる。
  const { createTask } = await api();
  await assert.rejects(createTask(root, { ...taskOptions, requirement: absolute }), /must match its session/);
  await assert.rejects(createTask(root, { ...taskOptions, requirement: roundTrip }), /must match its session/);
  const created = await createTask(root, { ...taskOptions, requirement: REQUIREMENT, architecture: DESIGN });
  assert.deepEqual([created.requirement, created.architecture], [REQUIREMENT, DESIGN]);
});

test("絶対パスと外を回る .. の手書きの task は鍵が一致しても task note・task update で拒み、task を書き換えない", async t => {
  const root = await fixture(t);
  const name = repositoryName(root);
  const tasks = [
    { id: "TV-01", requirement: join(root, REQUIREMENT) },
    { id: "TV-02", requirement: "../" + name + "/" + REQUIREMENT },
    { id: "TV-03", requirement: "docs/../../" + name + "/" + REQUIREMENT },
    { id: "TV-04", requirement: REQUIREMENT, architecture: join(root, DESIGN) },
    { id: "TV-05", requirement: REQUIREMENT, architecture: "../" + name + "/" + DESIGN }
  ];
  for (const task of tasks) await putTask(root, { ...task, session: "S-1", done_when: "AC-01 を確かめる" });
  for (const { id } of tasks) {
    const path = join(root, "work/tasks/" + id + ".md"), before = await readFile(path, "utf8");
    const revision = showTask(root, id).revision;
    for (const args of [["note", "--summary", "拒まれる"], ["update", "--status", "ready", "--summary", "拒まれる"]]) {
      const [action, ...rest] = args;
      const result = cli(root, ["task", action, "--id", id, "--expected-revision", revision, ...rest]);
      assert.notEqual(result.status, 0, id + " " + action);
      assert.match(result.stderr, /must match its session/, id + " " + action);
    }
    assert.equal(await readFile(path, "utf8"), before, id);
  }
});

test("assertTaskSessionScope は絶対パス（win32・posix の形）と外を回る .. を鍵が一致しても拒み、exact では表記違いを全部拒む", async t => {
  const root = await fixture(t);
  const { assertTaskSessionScope, requirementKey } = await api();
  const session = { requirement: REQUIREMENT, architecture: DESIGN };
  const name = repositoryName(root);
  const native = join(root, REQUIREMENT);
  // 前提: 鍵だけなら一致してしまう（絶対パスも外を回る .. も同じ相対の鍵になる）。
  assert.equal(requirementKey(root, native), requirementKey(root, REQUIREMENT));
  assert.equal(requirementKey(root, "../" + name + "/" + REQUIREMENT), requirementKey(root, REQUIREMENT));
  const rejected = [
    native, "../" + name + "/" + REQUIREMENT, "docs/../../" + name + "/" + REQUIREMENT, "/" + REQUIREMENT,
    "C:/" + REQUIREMENT, "C:" + REQUIREMENT, "\\\\server\\share\\" + REQUIREMENT.replaceAll("/", "\\")
  ];
  for (const platform of ["win32", "linux", "darwin"]) {
    for (const value of rejected) {
      assert.throws(() => assertTaskSessionScope(root, { requirement: value, architecture: DESIGN }, session, platform), /must match its session/, platform + " " + value);
      assert.throws(() => assertTaskSessionScope(root, { requirement: REQUIREMENT, architecture: value.replace(REQUIREMENT, DESIGN).replace(REQUIREMENT.replaceAll("/", "\\"), DESIGN.replaceAll("/", "\\")) }, session, platform), /must match its session/, platform + " architecture " + value);
    }
    // exact（task create）では ./・.. の回り道も拒み、同じ文字列だけ通す。
    for (const value of ["./" + REQUIREMENT, "docs/x/../harness/requirements/work.md"]) {
      assert.throws(() => assertTaskSessionScope(root, { requirement: value, architecture: DESIGN }, session, platform, { exact: true }), /must match its session/, platform + " exact " + value);
      assert.doesNotThrow(() => assertTaskSessionScope(root, { requirement: value, architecture: DESIGN }, session, platform), platform + " " + value);
    }
    assert.doesNotThrow(() => assertTaskSessionScope(root, session, session, platform, { exact: true }), platform);
  }
  // win32 では外を回る .. を \ で書いても拒む。
  assert.throws(() => assertTaskSessionScope(root, { requirement: "..\\" + name + "\\" + REQUIREMENT.replaceAll("/", "\\"), architecture: DESIGN }, session, "win32"), /must match its session/);
});

// 形 3（doc_format: 3）のまとまりの文書を要件にした時の task 作成。受入 ID として突き合わせるのは AC- で始まる語だけ。
const FORMAT3_REQUIREMENT = [
  "---", "doc_format: 3", "part: まとまり", "status: draft", "---", "# 注文の受付", "",
  "## 要求", "", "| 名前 | ID | 状態 |", "|---|---|---|", "| 注文を保存できる | REQ-05 | 合意 |", "",
  "## 受入条件", "", "- AC-01: 注文を保存すると一覧に出る（要求: REQ-05）。", ""
].join("\n");

test("形 3 の要件では done_when に要求の ID（REQ-05）を書いても task を作れ、定義に無い AC は今と同じく拒否する", async t => {
  const root = await fixture(t);
  await put(root, REQUIREMENT, FORMAT3_REQUIREMENT);
  const { createTask } = await api();
  const both = await createTask(root, { ...taskOptions, id: "TV-01", done_when: "REQ-05 と AC-01 を確かめる" });
  assert.equal(both.done_when, "REQ-05 と AC-01 を確かめる");
  const only = await createTask(root, { ...taskOptions, id: "TV-02", done_when: "REQ-05 を満たす（BR-02・ISS-01 も見る）" });
  assert.equal(only.status, "planned");
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-03", done_when: "REQ-05 と AC-01 と AC-07 を確かめる" }),
    /done_when の受入 ID が要件 docs\/harness\/requirements\/work\.md にありません: AC-07。/);
  assert.equal(await taskFileExists(root, "TV-03"), false);
  // 同じ done_when でも、形 2 の要件（doc_format の無い文書）では REQ-05 を今と同じく拒否する
  await put(root, REQUIREMENT, "---\nstatus: draft\n---\n# 要件\n\n## 受入条件\n\n- AC-01: 保存できる。\n");
  await assert.rejects(createTask(root, { ...taskOptions, id: "TV-04", done_when: "REQ-05 と AC-01 を確かめる" }), /にありません: REQ-05。/);
  assert.equal(await taskFileExists(root, "TV-04"), false);
});

test("形 3 の要件では done_when の REQ- を要件の表の行（受入条件の節の外）と突き合わせ、無い REQ-99 は断る。BR などは見ない", async t => {
  const root = await fixture(t);
  // REQ-07 は受入条件の行と地の文にだけあり、表の行には無い。
  await put(root, REQUIREMENT, FORMAT3_REQUIREMENT.replace("## 受入条件", "要求 REQ-07 は次の版で足す。\n\n## 受入条件") + "- AC-02: 取り消せる（要求: REQ-07）。\n");
  const { createTask } = await api();
  const present = await createTask(root, { ...taskOptions, id: "TV-11", done_when: "REQ-05 を満たす" });
  assert.equal(present.status, "planned");
  for (const [id, doneWhen, missing] of [["TV-12", "REQ-99 を満たす", "REQ-99"], ["TV-13", "REQ-05 と REQ-99 と AC-01 を確かめる", "REQ-99"], ["TV-14", "REQ-07 と AC-02 を確かめる", "REQ-07"]]) {
    await assert.rejects(createTask(root, { ...taskOptions, id, done_when: doneWhen }),
      new RegExp("done_when の要求 ID が要件 docs/harness/requirements/work\\.md にありません: " + missing + "。"), doneWhen);
    assert.equal(await taskFileExists(root, id), false, id);
  }
  // 業務の決まり・未決などの ID は共有の正本にあるので、ここでは突き合わせない。
  assert.equal((await createTask(root, { ...taskOptions, id: "TV-15", done_when: "REQ-05 を満たす（BR-99・ISS-99 も見る）" })).status, "planned");
});
