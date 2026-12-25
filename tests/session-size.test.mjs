import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import test from "node:test";
import { CHECKPOINT_TEXT_LIMITS, checkpointTextOverruns, checkpointSession } from "../tools/lib/memory.mjs";
import { SESSION_SIZE_NOTICE_BYTES, renderWorkState, workState } from "../tools/lib/work-state.mjs";
import { sha256 } from "../tools/lib/shared.mjs";

// 作業記録の膨らみを防ぐ。
// CLI（session checkpoint）は一時フォルダーに写したハーネスで子プロセスとして起こす。

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SESSION = "S-1";

async function put(root, name, content) {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), content);
}

// 日本語の見出しの作業記録を 1 件持つ案件。extra は作業記録の末尾に足す本文（既存の長い記録を作る時に使う）。
function sessionText({ current = "初めの状態", next = "初めの次", extra = "" } = {}) {
  return [
    "---", "id: " + SESSION, "title: 大きさの試験", "status: active", "intent: investigate",
    "provider: codex", "phase: define", "gate: product-intent", "gate_status: approved",
    "started: 2026-11-01T00:00:00Z", "updated: 2026-11-01T00:00:00Z", "last_checkpoint: 2026-11-01T00:00:00Z",
    "requirement: docs/harness/requirements/work.md", "architecture: docs/harness/design/work.md",
    "checkpoint_format: 2", "---", "", "# 作業セッション: 大きさの試験", "",
    "## 確認済みの状態", "", "- " + current, "", "## 次の作業", "", "- " + next, "",
    "## 停止理由と人の判断", "", "- none", ""
  ].join("\n") + extra;
}

async function fixture(t, options = {}) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "harness-session-size-"));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep));
    assert.match(root.slice(parent.length + 1), /^harness-session-size-/);
    await rm(root, { recursive: true, force: true });
  });
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  for (const file of ["AGENTS.md", "harness.config.json", "harness/router.json"]) await put(root, file, await readFile(join(repository, file), "utf8"));
  await put(root, "docs/harness/requirements/work.md", "---\nstatus: accepted\n---\n\n## 受入条件\n\n- AC-01: 試験の作業が正しい。\n");
  await put(root, "docs/harness/design/work.md", "# 試験の設計\n");
  await put(root, "work/sessions/" + SESSION + ".md", sessionText(options));
  return root;
}

const sessionPath = root => join(root, "work/sessions", SESSION + ".md");
const fileHash = async root => sha256(await readFile(sessionPath(root), "utf8"));

function cli(root, args) {
  return spawnSync(process.execPath, [join(root, "tools/harness.mjs"), ...args], {
    cwd: root, shell: false, encoding: "utf8", timeout: 15000,
    env: { ...process.env, HARNESS_SESSION_ID: "", HARNESS_LOOP_ID: "" }
  });
}
function checkpoint(root, fields) {
  const base = { summary: "短い要約", next: "短い次", ...fields };
  const args = ["session", "checkpoint", "--id", SESSION];
  for (const [key, value] of Object.entries(base)) args.push("--" + key, value);
  return cli(root, args);
}
function hook(root, provider) {
  return spawnSync(process.execPath, [join(root, "tools/agent-hook.mjs"), "context", "--provider", provider], {
    cwd: root, shell: false, encoding: "utf8", timeout: 15000, input: JSON.stringify({ hook_event_name: "SessionStart" }),
    env: { ...process.env, HARNESS_SESSION_ID: "", HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "", HARNESS_DRIVE_TASK: "" }
  });
}

// 拒まれた時の共通の確かめ: 終了コードが 0 でない、欄の名前・実際の字数・上限が文に入る、案内がある、ファイルが変わらない。
async function assertRejected(root, field, length, limit, value) {
  const before = await fileHash(root);
  const result = checkpoint(root, { [field]: value });
  assert.notEqual(result.status, 0, result.stdout);
  assert.ok(result.stderr.includes("--" + field), result.stderr);
  assert.ok(result.stderr.includes(length + " 字"), result.stderr);
  assert.ok(result.stderr.includes("上限 " + limit + " 字"), result.stderr);
  assert.match(result.stderr, /作業記録は書いていません/);
  assert.match(result.stderr, /task.*work\/evidence\/.*実行計画/);
  assert.match(result.stderr, /参照/);
  assert.equal(await fileHash(root), before, "拒まれた時は作業記録が変わらない");
}
async function assertAccepted(root, field, value) {
  const result = checkpoint(root, { [field]: value });
  assert.equal(result.status, 0, result.stderr);
  const text = await readFile(sessionPath(root), "utf8");
  assert.ok(text.includes(value), field + " の値が作業記録にそのまま残る");
}

test("--summary が 501 字なら拒まれ、欄・字数・上限 500 が文に入り、作業記録の sha256 は変わらない", async t => {
  const root = await fixture(t);
  await assertRejected(root, "summary", 501, 500, "あ".repeat(501));
  await assertRejected(root, "summary", 501, 500, "a".repeat(501));
  // 数えるのは空白を詰めた後。詰めても 501 字なら拒む。
  await assertRejected(root, "summary", 501, 500, "a".repeat(250) + "\n\n   " + "b".repeat(250));
});

test("--summary が 500 字ちょうど（日本語 500 字・サロゲートペア 500 字を含む）なら通る", async t => {
  const root = await fixture(t);
  await assertAccepted(root, "summary", "あ".repeat(500));
  await assertAccepted(root, "summary", "x".repeat(500));
  // 日本語 1 字を 1 と数える（UTF-16 の長さではなく文字数）。
  await assertAccepted(root, "summary", "𠮷".repeat(500));
  // 前後の空白・改行は数えない（cleanInline の後で数える）。
  const padded = cli(root, ["session", "checkpoint", "--id", SESSION, "--summary", "  " + "い".repeat(500) + "\n\n", "--next", "短い次"]);
  assert.equal(padded.status, 0, padded.stderr);
});

test("--next・--decision・--blocker（500 字）と --evidence（1000 字）も上限 +1 で拒まれ、上限ちょうどなら通る", async t => {
  const root = await fixture(t);
  assert.deepEqual({ ...CHECKPOINT_TEXT_LIMITS }, { summary: 500, next: 500, decision: 500, blocker: 500, evidence: 1000 });
  for (const [field, limit] of [["next", 500], ["decision", 500], ["blocker", 500], ["evidence", 1000]]) {
    await assertRejected(root, field, limit + 1, limit, "う".repeat(limit + 1));
    await assertAccepted(root, field, "え".repeat(limit));
  }
  // 複数の欄が超えた時は全部を伝える。
  const before = await fileHash(root);
  const both = checkpoint(root, { summary: "お".repeat(600), evidence: "か".repeat(1200) });
  assert.notEqual(both.status, 0);
  assert.ok(both.stderr.includes("--summary が 600 字です（上限 500 字）"), both.stderr);
  assert.ok(both.stderr.includes("--evidence が 1200 字です（上限 1000 字）"), both.stderr);
  assert.equal(await fileHash(root), before);
  // 検査の関数は値の無い欄を数えない。
  assert.deepEqual(checkpointTextOverruns({ summary: "a", next: "b" }), []);
  assert.deepEqual(checkpointTextOverruns({ next: "b".repeat(501) }), [{ field: "next", length: 501, limit: 500 }]);
  // 数えるのはコードポイント単位。濁点が分かれた仮名（NFD の「が」= か + 結合用の濁点）は 1 字を 2 と数える。
  assert.deepEqual(checkpointTextOverruns({ blocker: "が".repeat(250) }), []);
  assert.deepEqual(checkpointTextOverruns({ blocker: "が".repeat(250) + "x" }), [{ field: "blocker", length: 501, limit: 500 }]);
});

test("上限を超える古い要約を持つ既存の作業記録にも短い checkpoint を書け、既存の記録は書き換わらない", async t => {
  const oldSummary = "古".repeat(2000), oldNext = "前".repeat(900);
  const oldBlock = "\n## 記録 2026-11-01T00:00:00Z\n\n- 要約: " + oldSummary + "\n- 次: " + oldNext + "\n";
  const root = await fixture(t, { current: oldSummary, next: oldNext, extra: oldBlock });
  const before = await readFile(sessionPath(root), "utf8");
  const result = checkpoint(root, { summary: "短い要約に直した", next: "task TV-01 を進める" });
  assert.equal(result.status, 0, result.stderr);
  const after = await readFile(sessionPath(root), "utf8");
  assert.ok(after.includes(oldBlock), "既存の記録の節はそのまま残る");
  assert.ok(before.includes(oldBlock));
  // 既存の記録の節は新しい記録より前に、1 回だけ残る（書き換えも重複もしない）。
  assert.equal(after.split(oldBlock).length, 2);
  assert.ok(after.indexOf(oldBlock) < after.lastIndexOf("\n## 記録 "));
  assert.match(after, /## 記録 \S+\n\n- 要約: 短い要約に直した\n- 次: task TV-01 を進める\n$/);
});

test("checkpointSession を直接呼ぶ道（駆動役と同じ形）では、500 字を超える要約・次も今までどおり書ける", async t => {
  const root = await fixture(t);
  const summary = "駆動役の停止の要約。" + "止".repeat(1790), next = "人が直す手順。" + "次".repeat(700);
  const blocker = "retry-limit: " + "理".repeat(1700);
  const log = console.log;
  console.log = () => {};
  try { await checkpointSession(root, { id: SESSION, summary, next, blocker }); } finally { console.log = log; }
  const text = await readFile(sessionPath(root), "utf8");
  assert.ok(text.includes("- 要約: " + summary));
  assert.ok(text.includes("- 次: " + next));
  assert.ok(text.includes("- 停止理由: " + blocker));
});

test("workState の大きさはファイルのバイト数と等しく、記録の大きさの行が出て、閾値を超えた時だけ案内が出る", async t => {
  const root = await fixture(t);
  const small = await workState(root);
  assert.equal(small.sessions[0].sizeBytes, (await stat(sessionPath(root))).size);
  assert.equal(small.sessions[0].sizeBytes, Buffer.byteLength(await readFile(sessionPath(root), "utf8"), "utf8"));
  const smallText = renderWorkState(small);
  assert.match(smallText, /^- 記録の大きさ: \d+(?:\.\d)?(?:バイト|KB（\d+バイト）)$/m);
  assert.doesNotMatch(smallText, /KB を超えています/);
  assert.doesNotMatch(smallText, /superseded/);
  // 既存の行の順は変えない（最終記録の後、注目 task の前）。
  assert.match(smallText, /^- 最終記録: [^\n]*\n- 記録の大きさ: [^\n]*\n- 注目task: /m);

  // 64KB を超える作業記録（終わっていない task は無い）。案内と superseded の案内が出る。
  const big = "\n## 記録 2026-11-01T00:00:00Z\n\n" + Array.from({ length: 800 }, (_, index) => "- 証拠: " + "大".repeat(30) + index).join("\n") + "\n";
  await put(root, "work/sessions/" + SESSION + ".md", sessionText({ extra: big }));
  const large = await workState(root);
  const bytes = (await stat(sessionPath(root))).size;
  assert.ok(bytes > SESSION_SIZE_NOTICE_BYTES, String(bytes));
  assert.equal(large.sessions[0].sizeBytes, bytes);
  assert.equal(large.sessions[0].openTasks, 0);
  const largeText = renderWorkState(large);
  assert.ok(largeText.includes("- 記録の大きさ: " + (bytes / 1024).toFixed(1) + "KB（" + bytes + "バイト）"), largeText);
  assert.match(largeText, /64KB を超えています。checkpoint の要約・次は短くし、残作業は task か実行計画/);
  assert.match(largeText, /session close --outcome superseded/);

  // 終わっていない task がある時は superseded の案内を出さない（閉じると task を更新できないため）。
  const { createTask } = await import("../tools/lib/tasks.mjs");
  await createTask(root, { id: "TV-01", title: "残りの作業", session: SESSION, done_when: "試験の結果が AC-01 を満たす" });
  const withTask = await workState(root);
  assert.equal(withTask.sessions[0].openTasks, 1);
  const withTaskText = renderWorkState(withTask);
  assert.match(withTaskText, /64KB を超えています/);
  assert.doesNotMatch(withTaskText, /superseded/);

  // 閾値ちょうどは案内を出さず、1 バイト超えたら出す。
  const synthetic = { ...large, sessions: [{ ...large.sessions[0], sizeBytes: SESSION_SIZE_NOTICE_BYTES, openTasks: 0 }] };
  assert.doesNotMatch(renderWorkState(synthetic), /KB を超えています/);
  synthetic.sessions[0].sizeBytes = SESSION_SIZE_NOTICE_BYTES + 1;
  assert.match(renderWorkState(synthetic), /KB を超えています/);
});

test("会話の開始時の hook（SessionStart）の出力に記録の大きさの行が出る（Claude Code と Copilot）", async t => {
  const root = await fixture(t);
  const bytes = (await stat(sessionPath(root))).size;
  for (const provider of ["claude", "copilot"]) {
    const result = hook(root, provider);
    assert.equal(result.status, 0, result.stderr);
    const message = JSON.parse(result.stdout.trim()).additionalContext;
    assert.match(message, /^- 記録の大きさ: /m);
    assert.ok(message.includes(bytes + "バイト"), message);
  }
  // context（CLI）にも同じ行が出る。
  const context = cli(root, ["context"]);
  assert.equal(context.status, 0, context.stderr);
  assert.match(context.stdout, /^- 記録の大きさ: /m);
});

test("orchestrate-work と FOLLOWUP_CONTROL は残作業を task か実行計画に置き、作業記録には参照だけを書くと言う", async () => {
  const skill = await readFile(join(repository, "harness/skills/orchestrate-work/SKILL.md"), "utf8");
  const followup = await readFile(join(repository, "docs/harness/operations/FOLLOWUP_CONTROL.md"), "utf8");
  for (const [name, text] of [["orchestrate-work", skill], ["FOLLOWUP_CONTROL", followup]]) {
    assert.match(text, /task か実行計画（`work\/plans\/`）に[^。]*残し/, name);
    assert.match(text, /作業記録の「次の作業」には参照（task の ID・計画のパス）だけを書く/, name);
    assert.doesNotMatch(text, /「次の作業」か ?task ?に/, name);
  }
  assert.match(skill, /要約・次・判断・停止理由が各 500 字、証拠が 1000 字/);
  const usage = cli(repository, ["--help"]);
  assert.match(usage.stdout, /--summary・--next・--decision・--blocker は各 500 字、--evidence は 1000 字/);
});
