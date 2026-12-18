// 案件の board の動作状況の試験。案件と Claude Code の記録の場所は一時フォルダーに作り、利用者の本物の記録は読まない。
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as activityModule from "../tools/lib/project-board-activity.mjs";
import { BOARD_FILE_LIMIT } from "../tools/lib/project-board-state.mjs";

const { claudeProjectKey, defaultClaudeProjectsDir, maskText, readActivity } = activityModule;
const DRIVE_FILE_LIMIT = BOARD_FILE_LIMIT;

const temporary = [];
after(async () => { for (const dir of temporary) await rm(dir, { recursive: true, force: true }); });

async function tempDir(prefix) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), prefix));
  temporary.push(dir);
  return dir;
}

const NOW = Date.parse("2026-11-19T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const DAPI = `dapi${"0123456789abcdef".repeat(2)}`;
const BEARER = "Bearer abcDEF1234567890xyz";
const PASSWORD = "password=Hunter2Secret";
const SECRET_PARTS = [DAPI, "abcDEF1234567890xyz", "Hunter2Secret"];

const jsonl = (records) => `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

async function setTime(path, ms) {
  const date = new Date(ms);
  await utimes(path, date, date);
}

// 案件の形: work/drive/<S>.json（状態）と .jsonl（出来事）。
async function makeProject() {
  const root = await tempDir("board-activity-project-");
  const drive = join(root, "work", "drive");
  await mkdir(drive, { recursive: true });
  await writeFile(join(drive, "S-RUN.json"), JSON.stringify({
    schemaVersion: 1, session: "S-RUN", id: "drive-1", provider: "claude", status: "running", reason: null,
    startedAt: iso(NOW - 600000), updatedAt: iso(NOW - 1000),
    iterations: [
      { number: 1, role: "implementer", task: "T-1", attempt: 1 },
      { number: 2, role: "reviewer", task: "T-1", attempt: 1 },
      { number: 3, role: "implementer", task: "T-2", attempt: 1 },
    ],
    tasks: {
      "T-1": { attempts: 1, totalAttempts: 1, lastResult: "done", merged: { head: "abc" } },
      "T-2": { attempts: 1, totalAttempts: 1, lastResult: null },
    },
  }));
  await writeFile(join(drive, "S-RUN.jsonl"), jsonl([
    { at: iso(NOW - 600000), event: "start", driveId: "drive-1" },
    { at: iso(NOW - 2000), event: "launch", task: "T-2", attempt: 1, role: "implementer", argv: ["claude", "-p", `--token=${DAPI}`] },
  ]));
  await writeFile(join(drive, "S-WAIT.json"), JSON.stringify({
    schemaVersion: 1, session: "S-WAIT", id: "drive-2", provider: "claude", status: "awaiting-human", reason: null,
    startedAt: iso(NOW - 900000), updatedAt: iso(NOW - 5000), iterations: [{ number: 1, role: "implementer", task: "T-9", attempt: 1 }],
    tasks: { "T-9": { attempts: 1, totalAttempts: 1, lastResult: "done" } },
  }));
  await writeFile(join(drive, "S-WAIT.jsonl"), jsonl([
    { at: iso(NOW - 6000), event: "verdict", scope: "session", status: "pass" },
    { at: iso(NOW - 5000), event: "awaiting-human" },
  ]));
  await writeFile(join(drive, "S-STOP.json"), JSON.stringify({
    schemaVersion: 1, session: "S-STOP", id: "drive-3", status: "stopped", updatedAt: iso(NOW - 9000),
    reason: { code: "retry-limit", text: `試行の上限。${BEARER} と ${PASSWORD} と ${DAPI}` },
    iterations: [], tasks: {},
  }));
  await writeFile(join(drive, "S-STOP.jsonl"), `${JSON.stringify({ at: iso(NOW - 9000), event: "stop", reason: { code: "retry-limit", text: `失敗 ${BEARER} ${PASSWORD}` } })}\n{壊れた行\n`);
  await writeFile(join(drive, "S-BROKEN.json"), "{ 壊れた JSON");
  return root;
}

// 偽の Claude Code の記録の場所: <sid>.jsonl と <sid>/subagents/agent-*.meta.json・.jsonl。
async function makeClaudeDir() {
  const dir = await tempDir("board-activity-claude-");
  const sid = "11111111-2222-3333-4444-555555555555";
  const main = join(dir, `${sid}.jsonl`);
  await writeFile(main, jsonl([
    { type: "user", timestamp: iso(NOW - 120000), message: { role: "user", content: `秘密は ${PASSWORD} です` } },
    { type: "assistant", timestamp: iso(NOW - 60000), message: { content: [{ type: "text", text: `確かめます。${BEARER} と ${DAPI} と ${PASSWORD}` }] } },
    { type: "assistant", timestamp: iso(NOW - 30000), message: { content: [{ type: "tool_use", name: "Agent", input: { prompt: DAPI } }] } },
  ]));
  await setTime(main, NOW - 30000);
  const sub = join(dir, sid, "subagents");
  await mkdir(sub, { recursive: true });
  const agents = [
    ["agent-a1", "investigator", "調べる", false, NOW - 60000],
    ["agent-a2", "implementer", `作る ${DAPI}`, false, NOW - 10000],
    ["agent-a3", "reviewer", "確かめる", true, NOW - 50000],
  ];
  for (const [id, type, description, ended, mtime] of agents) {
    await writeFile(join(sub, `${id}.meta.json`), JSON.stringify({ agentType: type, description }));
    const log = join(sub, `${id}.jsonl`);
    await writeFile(log, jsonl([{ type: "assistant", timestamp: iso(mtime), message: { content: [{ type: "text", text: "途中" }] }, ...(ended ? { toolEndsTurn: true } : {}) }]));
    await setTime(log, mtime);
  }
  // 古い（最近でない）記録は読まない。
  const old = join(dir, "99999999-2222-3333-4444-555555555555.jsonl");
  await writeFile(old, jsonl([{ type: "assistant", timestamp: iso(NOW - 3 * 86400000), message: { content: [{ type: "text", text: "古い" }] } }]));
  await setTime(old, NOW - 3 * 86400000);
  return { dir, sid };
}

// フォルダーの中のファイルの path・大きさ・更新時刻・中身を集める（前後の比較用）。
async function snapshot(dir) {
  const out = {};
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else {
        const st = await stat(path);
        out[path] = { size: st.size, mtimeMs: st.mtimeMs, text: await readFile(path, "utf8") };
      }
    }
  }
  await walk(dir);
  return out;
}

test("駆動役の状態（running・awaiting-human・止まった理由）と最後の出来事を返す", async () => {
  const root = await makeProject();
  const missing = join(await tempDir("board-activity-none-"), "none");
  const activity = readActivity(root, { claudeProjectsDir: missing, now: NOW });
  const bySession = Object.fromEntries(activity.drive.map((d) => [d.session, d]));
  assert.deepEqual(Object.keys(bySession).sort(), ["S-BROKEN", "S-RUN", "S-STOP", "S-WAIT"]);

  const run = bySession["S-RUN"];
  assert.equal(run.status, "running");
  assert.equal(run.provider, "claude");
  assert.deepEqual(run.current, ["T-2"]);
  const t1 = run.tasks.find((t) => t.id === "T-1");
  // 試行ごとの役割の一覧（roles）は画面が使わないので返さない。最後の役割は試行の順の最後（implementer → reviewer）。
  assert.equal(t1.lastRole, "reviewer");
  assert.equal(Object.hasOwn(t1, "roles"), false, "roles を返さない");
  assert.equal(t1.lastResult, "done");
  assert.equal(t1.merged, true);
  assert.equal(run.tasks.find((t) => t.id === "T-2").lastRole, "implementer");
  assert.equal(run.lastEvent.event, "launch");
  assert.equal(run.lastEvent.task, "T-2");
  assert.equal(run.lastEvent.role, "implementer");
  assert.equal(run.lastEvent.argv, undefined, "起動の引数は出さない");

  const wait = bySession["S-WAIT"];
  assert.equal(wait.status, "awaiting-human");
  assert.equal(wait.awaitingHuman, true);
  assert.deepEqual(wait.current, []);
  assert.equal(wait.lastEvent.event, "awaiting-human");

  const stop = bySession["S-STOP"];
  assert.equal(stop.stopped, true);
  assert.equal(stop.reason.code, "retry-limit");
  assert.equal(stop.lastEvent.event, "stop", "末尾の壊れた行は飛ばして最後の読める出来事を返す");
  assert.equal(stop.lastEvent.code, "retry-limit");
});

test("壊れた JSON は error 付きで返り、ほかの作業記録は返る", async () => {
  const root = await makeProject();
  const activity = readActivity(root, { claudeProjectsDir: join(root, "no-claude"), now: NOW });
  const broken = activity.drive.find((d) => d.session === "S-BROKEN");
  assert.ok(broken.error && broken.error.startsWith("読めません"));
  assert.equal(broken.status, "unknown");
  assert.ok(activity.drive.filter((d) => !d.error).length === 3);
});

test("駆動役の記録が無い案件では空の一覧", async () => {
  const root = await tempDir("board-activity-empty-");
  const activity = readActivity(root, { claudeProjectsDir: join(root, "none"), now: NOW });
  assert.deepEqual(activity.drive, []);
});

test("Claude Code の記録の場所が無い・ファイルを指す時は available: false で例外にならない", async () => {
  const root = await makeProject();
  const missing = readActivity(root, { claudeProjectsDir: join(root, "does-not-exist"), now: NOW });
  assert.equal(missing.claude.available, false);
  assert.deepEqual(missing.claude.sessions, []);
  const file = join(root, "work", "drive", "S-RUN.json");
  const notDir = readActivity(root, { claudeProjectsDir: file, now: NOW });
  assert.equal(notDir.claude.available, false);
  assert.ok(missing.drive.length > 0, "Claude Code の記録が無くても駆動役の状態は出る");
});

test("最近のセッションとサブエージェントの種類（investigator・implementer・reviewer）を返す", async () => {
  const root = await makeProject();
  const { dir, sid } = await makeClaudeDir();
  const { claude } = readActivity(root, { claudeProjectsDir: dir, now: NOW });
  assert.equal(claude.available, true);
  assert.deepEqual(claude.sessions.map((s) => s.id), [sid], "最近でない記録は返さない");
  const session = claude.sessions[0];
  assert.equal(session.state, "active");
  const types = Object.fromEntries(session.subagents.map((a) => [a.id, [a.type, a.state]]));
  assert.deepEqual(types, { "agent-a1": ["investigator", "active"], "agent-a2": ["implementer", "active"], "agent-a3": ["reviewer", "ended"] });
  assert.deepEqual(claude.running.subagents, { investigator: 1, implementer: 1, reviewer: 0, other: 0 });
  assert.equal(claude.running.sessions, 1);
});

test("Claude Code の記録の抜粋（最後の文章・その時刻・サブエージェントの説明・読めない理由）は返さず、画面が使う欄だけを返す", async () => {
  const root = await makeProject();
  const { dir } = await makeClaudeDir();
  const { claude } = readActivity(root, { claudeProjectsDir: dir, now: NOW });
  const session = claude.sessions[0];
  assert.deepEqual(Object.keys(session).sort(), ["id", "state", "subagents", "updatedAt"]);
  for (const agent of session.subagents) assert.deepEqual(Object.keys(agent).sort(), ["id", "state", "type", "updatedAt"]);
  const text = JSON.stringify(claude);
  for (const excerpt of ["確かめます", "調べる", "作る", "確かめる"]) assert.equal(text.includes(excerpt), false, `${excerpt} が返り値にある`);
});

// 試験の外のフォルダー（リンクの先）。
async function outsideRecords() {
  const outside = await tempDir("board-activity-outside-");
  await writeFile(join(outside, "secret.json"), JSON.stringify({ status: "running", reason: { code: "outside", text: "リンクの先の記録" }, updatedAt: iso(NOW) }));
  await writeFile(join(outside, "secret.jsonl"), jsonl([{ at: iso(NOW), event: "outside-event", text: "リンクの先の出来事" }]));
  return outside;
}

test("駆動役の記録の大きさの上限は読み取りの集約（project-board-state.mjs）と同じ 2 MiB", () => {
  assert.equal(activityModule.DRIVE_FILE_LIMIT, BOARD_FILE_LIMIT);
  assert.equal(BOARD_FILE_LIMIT, 2 * 1024 * 1024);
});

test("2 MiB を超える駆動役の状態は丸ごと読まず理由を返し、出来事の記録が大きくても末尾だけ読む", async () => {
  const root = await tempDir("board-activity-large-");
  const drive = join(root, "work", "drive");
  await mkdir(drive, { recursive: true });
  const iterations = Array.from({ length: 36000 }, (_, i) => ({ number: i + 1, role: "implementer", task: "T-1", attempt: 1 }));
  const big = JSON.stringify({ status: "running", updatedAt: iso(NOW), iterations, tasks: { "T-1": { attempts: 1 } } });
  assert.ok(Buffer.byteLength(big) > DRIVE_FILE_LIMIT, "試験の記録は上限を超える");
  await writeFile(join(drive, "S-BIG.json"), big);
  await writeFile(join(drive, "S-BIG.jsonl"), `${"x".repeat(DRIVE_FILE_LIMIT + 10)}\n${JSON.stringify({ at: iso(NOW), event: "last" })}\n`);
  const activity = readActivity(root, { claudeProjectsDir: join(root, "none"), now: NOW });
  const record = activity.drive.find((d) => d.session === "S-BIG");
  assert.equal(record.status, "unknown");
  assert.match(record.error, /^読めません: .*大きすぎる/);
  assert.equal(Object.hasOwn(record, "tasks"), false, "大きすぎる記録の中身は返さない");
  assert.equal(record.lastEvent.event, "last", "出来事の記録は末尾だけ読む");
  assert.ok(JSON.stringify(activity).length < 16 * 1024, `返り値が大きい: ${JSON.stringify(activity).length}`);
});

test("リンクの駆動役の記録（フォルダーのリンク）は辿らず理由を返す", async () => {
  const root = await tempDir("board-activity-junction-");
  const drive = join(root, "work", "drive");
  await mkdir(drive, { recursive: true });
  const outside = await outsideRecords();
  // フォルダーのリンク（Windows は junction。管理者の権限が要らない）。
  await symlink(outside, join(drive, "S-J.json"), "junction");
  await writeFile(join(drive, "S-K.json"), JSON.stringify({ status: "running", updatedAt: iso(NOW) }));
  await symlink(outside, join(drive, "S-K.jsonl"), "junction");
  const activity = readActivity(root, { claudeProjectsDir: join(root, "none"), now: NOW });
  const linked = activity.drive.find((d) => d.session === "S-J");
  assert.equal(linked.status, "unknown");
  assert.match(linked.error, /^読めません: .*リンク/);
  const events = activity.drive.find((d) => d.session === "S-K");
  assert.equal(events.status, "running");
  assert.equal(events.lastEvent, null, "リンクの出来事の記録は読まない");
  assert.equal(JSON.stringify(activity).includes("リンクの先"), false);
});

test("work/drive・work そのものが案件の外へのリンク（フォルダーのリンク）なら、その先の記録を読まずに空を返す", async () => {
  const outside = await outsideRecords();
  // work/drive が外を指す。
  const root = await tempDir("board-activity-drive-link-");
  await mkdir(join(root, "work"), { recursive: true });
  await symlink(outside, join(root, "work", "drive"), "junction");
  const viaDrive = readActivity(root, { claudeProjectsDir: join(root, "none"), now: NOW });
  assert.deepEqual(viaDrive.drive, []);
  // work が外を指す（外のフォルダーの drive/ に記録がある）。
  const root2 = await tempDir("board-activity-work-link-");
  const outsideWork = await tempDir("board-activity-outside-work-");
  await mkdir(join(outsideWork, "drive"), { recursive: true });
  await writeFile(join(outsideWork, "drive", "S-Y.json"), await readFile(join(outside, "secret.json"), "utf8"));
  await writeFile(join(outsideWork, "drive", "S-Y.jsonl"), await readFile(join(outside, "secret.jsonl"), "utf8"));
  await symlink(outsideWork, join(root2, "work"), "junction");
  const viaWork = readActivity(root2, { claudeProjectsDir: join(root2, "none"), now: NOW });
  assert.deepEqual(viaWork.drive, []);
  for (const text of [JSON.stringify(viaDrive), JSON.stringify(viaWork)]) assert.equal(text.includes("リンクの先"), false);
});

test("task の試行ごとの役割の一覧（roles）は返さず、画面が使う最後の役割（lastRole）だけを返す。上限の内の大きな記録でも返り値は小さい", async () => {
  const root = await tempDir("board-activity-near-limit-");
  const drive = join(root, "work", "drive");
  await mkdir(drive, { recursive: true });
  const iterations = Array.from({ length: 30000 }, (_, i) => ({ number: i + 1, role: i % 2 ? "reviewer" : "implementer", task: "T-1", attempt: 1 }));
  const near = JSON.stringify({ status: "running", updatedAt: iso(NOW), iterations, tasks: { "T-1": { attempts: 1 } } });
  assert.ok(Buffer.byteLength(near) <= BOARD_FILE_LIMIT && Buffer.byteLength(near) > BOARD_FILE_LIMIT * 0.8, "試験の記録は上限の内で上限に近い");
  await writeFile(join(drive, "S-NEAR.json"), near);
  const activity = readActivity(root, { claudeProjectsDir: join(root, "none"), now: NOW });
  const record = activity.drive.find((d) => d.session === "S-NEAR");
  assert.equal(record.error, undefined);
  assert.equal(record.iterations, 30000);
  assert.deepEqual(record.current, ["T-1"]);
  assert.equal(record.tasks[0].lastRole, "reviewer");
  // 失敗の時に大きな配列の差分を作らないよう、真偽で比べる。
  assert.equal(Object.hasOwn(record.tasks[0], "roles"), false, "roles を返さない");
  const size = JSON.stringify(activity).length;
  assert.ok(size < 16 * 1024, `返り値が大きい: ${size}`);
});

test("リンクの駆動役の記録（ファイルのリンク）は先を読まない（作れない OS・権限では skip）", async (t) => {
  const root = await tempDir("board-activity-link-");
  const drive = join(root, "work", "drive");
  await mkdir(drive, { recursive: true });
  const outside = await outsideRecords();
  try { await symlink(join(outside, "secret.json"), join(drive, "S-L.json"), "file"); }
  catch (error) {
    if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) { t.skip(`ファイルのリンクを作れない: ${error.code}`); return; }
    throw error;
  }
  await symlink(join(outside, "secret.jsonl"), join(drive, "S-L.jsonl"), "file");
  await writeFile(join(drive, "S-M.json"), JSON.stringify({ status: "running", updatedAt: iso(NOW) }));
  await symlink(join(outside, "secret.jsonl"), join(drive, "S-M.jsonl"), "file");
  const activity = readActivity(root, { claudeProjectsDir: join(root, "none"), now: NOW });
  const linked = activity.drive.find((d) => d.session === "S-L");
  assert.equal(linked.status, "unknown");
  assert.match(linked.error, /^読めません: .*リンク/);
  assert.equal(linked.lastEvent, null);
  assert.equal(activity.drive.find((d) => d.session === "S-M").lastEvent, null);
  const text = JSON.stringify(activity);
  for (const marker of ["リンクの先", "outside"]) assert.equal(text.includes(marker), false, marker);
});

test("記録の中の秘密らしい文字列（dapi・Bearer・password=）は返り値に出ない", async () => {
  const root = await makeProject();
  const { dir } = await makeClaudeDir();
  const text = JSON.stringify(readActivity(root, { claudeProjectsDir: dir, now: NOW }));
  for (const secret of SECRET_PARTS) assert.equal(text.includes(secret), false, `${secret.slice(0, 6)}… が伏せられていない`);
  assert.ok(text.includes("retry-limit"));
  const masked = maskText(`${BEARER} ${DAPI} ${PASSWORD} token: "abc12345"`);
  for (const secret of [...SECRET_PARTS, "abc12345"]) assert.equal(masked.includes(secret), false);
  assert.ok(Array.from(maskText("あ".repeat(500), 50)).length <= 50, "抜粋は短く切る");
});

test("読み取りの前後で案件と記録の場所のファイルが変わらない", async () => {
  const root = await makeProject();
  const { dir } = await makeClaudeDir();
  const before = [await snapshot(root), await snapshot(dir)];
  readActivity(root, { claudeProjectsDir: dir, now: NOW });
  readActivity(root, { claudeProjectsDir: dir, now: NOW });
  assert.deepEqual([await snapshot(root), await snapshot(dir)], before);
});

test("記録の場所の名前は root の絶対パスの英数字以外を - にしたもの", () => {
  const root = process.platform === "win32" ? "D:\\projects\\my-app" : "/home/u/projects/my-app";
  const key = claudeProjectKey(root);
  assert.equal(key, process.platform === "win32" ? "D--projects-my-app" : "-home-u-projects-my-app");
  assert.ok(defaultClaudeProjectsDir(root, join("H", "home")).endsWith(join(".claude", "projects", key)));
});

test("結び付いていない会話: 結び付きは会話の id で見て（Copilot の 2 か所の hook の別の provider の項目が持つ時も結び付いている）、30 分より前の会話と、記録の一覧にある会話の台帳の重複は出さない", () => {
  const { unboundConversations, UNBOUND_MS } = activityModule;
  const at = Date.parse("2026-12-10T12:00:00.000Z");
  const iso = (ms) => new Date(at - ms).toISOString();
  const ledger = {
    conversations: {
      k1: { key: "k1", provider: "claude", id: "dual-hook-1", state: "responding", lastSeen: iso(1000), workSession: "S-1" },
      k2: { key: "k2", provider: "copilot", id: "dual-hook-1", state: "responding", lastSeen: iso(1000), workSession: null },
      k3: { key: "k3", provider: "copilot", id: "copilot-old", state: "idle", lastSeen: iso(UNBOUND_MS + 60000), workSession: null },
      k4: { key: "k4", provider: "copilot", id: "copilot-free", state: "idle", lastSeen: iso(5000), workSession: "S-2" },
      k5: { key: "k5", provider: "copilot", id: "claude-listed", state: "idle", lastSeen: iso(5000), workSession: null },
    },
    sessions: { "S-1": { owner: "k1" }, "S-2": { owner: "k9" } },
  };
  const claude = { sessions: [
    { id: "claude-listed", updatedAt: iso(1000), state: "waiting" },
    { id: "dual-hook-1", updatedAt: iso(1000), state: "active" },
    { id: "claude-old-1", updatedAt: iso(UNBOUND_MS + 1000), state: "ended" },
  ] };
  const list = unboundConversations(ledger, claude, at);
  assert.deepEqual(list.map((item) => `${item.provider} ${item.id} ${item.state}`), ["claude claude-l waiting", "copilot copilot- idle"]);
  assert.deepEqual(unboundConversations(null, null, at), [], "台帳と記録が無ければ空");
});
