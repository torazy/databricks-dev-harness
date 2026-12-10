import { realpathSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { atomicWrite, commandResult, exists, parseFrontmatter, pathInside, redact, repoRelative, sha256, timestamp, withFileLock } from "./shared.mjs";
import { sessionRecords, findSession, currentCheckpoint } from "./session-state.mjs";
import { taskRecords, validateTaskCompletion } from "./tasks.mjs";
import { migrationState } from './project-migration.mjs';

function text(value, maximum = 360) {
  const clean = redact(value ?? "未記録").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > maximum ? clean.slice(0, maximum) + " …（省略。元のファイルを参照）" : clean;
}
function markdown(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/([\\\[\]*_`|])/g, "\\$1");
}
const limitOption = (value, fallback) => Number.isInteger(value) && value > 0 ? value : fallback;

// 最終記録の後のコミット数を数える（読み取りだけ）。開始hookの上限（10秒）に収まるよう、gitは3回まで・合計5秒まで。
const GIT_CALL_TIMEOUT = 2500, GIT_TOTAL_BUDGET = 5000;
const GIT_ENV_EXCLUDED = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]);
function gitEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!GIT_ENV_EXCLUDED.has(key.toUpperCase())) env[key] = value;
  env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}
const defaultGitRunner = (argv, options) => commandResult("git", argv, { ...options, env: gitEnvironment() });
function gitFailure(result, fallback) {
  const message = String(result.error || "");
  if (/ENOENT/.test(message)) return "git-unavailable";
  if (/ETIMEDOUT/.test(message) || result.signal) return "git-timeout";
  return fallback;
}
function samePath(left, right) {
  try {
    const a = realpathSync.native(resolve(left)), b = realpathSync.native(resolve(right));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch { return false; }
}
const isoSeconds = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// items: [{ path: 作業記録ファイルのリポジトリ相対パス, checkpointMs }]。戻り値は同じ順の { count, reason }。
// 起点は「最終記録の時刻」と「その作業記録ファイルを最後に変えたコミットの時刻」の遅い方。
// 起点より後の、マージでない、work/ 以外を変えたコミットを数える。数えられない時は count: null と理由。
// options.gitRunner(argv, { cwd, timeout, maxBuffer }) で git の呼び出しを差し替えられる（試験用）。
export function countCommitsSinceRecords(root, items, options = {}) {
  if (!items.length) return [];
  const run = typeof options.gitRunner === "function" ? options.gitRunner : defaultGitRunner;
  const unknown = reason => items.map(() => ({ count: null, reason }));
  const deadline = Date.now() + GIT_TOTAL_BUDGET;
  const git = args => {
    const timeout = Math.min(GIT_CALL_TIMEOUT, deadline - Date.now());
    if (timeout < 100) return { ok: false, error: "budget ETIMEDOUT", stdout: "", stderr: "" };
    return run(["--no-optional-locks", "-c", "core.quotePath=false", ...args], { cwd: root, timeout, maxBuffer: 8 * 1024 * 1024 });
  };
  const top = git(["rev-parse", "--show-toplevel"]);
  if (!top.ok) return unknown(gitFailure(top, "not-a-repository"));
  // 親のリポジトリを拾った時（案件のフォルダーがgitのトップでない時）は数えない。
  if (!samePath(String(top.stdout).trim(), root)) return unknown("outside-project-root");
  const since = "--since=" + isoSeconds(Math.min(...items.map(item => item.checkpointMs)));
  const code = git(["log", since, "--no-merges", "--format=%ct", "HEAD", "--", ".", ":(exclude)work/"]);
  if (!code.ok) return unknown(gitFailure(code, /unknown revision|ambiguous argument|does not have any commits/i.test(String(code.stderr)) ? "no-commits" : "git-failed"));
  const records = git(["log", since, "--format=%x00%ct", "--name-only", "HEAD", "--", "work/sessions/"]);
  if (!records.ok) return unknown(gitFailure(records, "git-failed"));
  const codeTimes = String(code.stdout).split(/\r?\n/).map(Number).filter(Number.isInteger);
  const recordTimes = new Map();
  for (const chunk of String(records.stdout).split("\0").slice(1)) {
    const [time, ...names] = chunk.split(/\r?\n/).map(line => line.trim());
    if (!Number.isInteger(Number(time))) continue;
    for (const name of names) if (name) recordTimes.set(name, Math.max(recordTimes.get(name) ?? 0, Number(time)));
  }
  return items.map(item => {
    const base = Math.max(Math.floor(item.checkpointMs / 1000), recordTimes.get(item.path) ?? 0);
    return { count: codeTimes.filter(time => time > base).length, reason: null };
  });
}

// sessionLimit/taskLimit/textLimitはhook用（表示量の上限）。CLIの既定は8件。
export async function workState(root, options = {}) {
  for (const flag of ["all", "json", "write"]) if (options[flag] !== undefined && options[flag] !== true) throw new Error("--" + flag + " は値を取らない指定です。");
  const all = await sessionRecords(root);
  let active = all.filter(s => s.status === "active");
  const focus = options.session || process.env.HARNESS_SESSION_ID || null;
  let selected = null;
  if (focus) {
    selected = await findSession(root, focus);
    if (selected.status !== "active") throw new Error("指定した作業記録は進行中ではありません。別の記録を選ぶ前に、そのファイルを確認してください。");
    active = [selected, ...active.filter(s => s.id !== selected.id)];
  }
  const sessionLimit = options.all ? Infinity : limitOption(options.sessionLimit, 8);
  const taskLimit = options.all ? Infinity : limitOption(options.taskLimit, 8);
  const textLimit = limitOption(options.textLimit, 360);
  const tasks = await taskRecords(root), visible = active.slice(0, sessionLimit), results = [];
  for (const session of visible) {
    const focusTask = session.focus_task && session.focus_task !== "unassigned" ? session.focus_task : null;
    const owned = tasks.filter(task => task.session === session.id)
      .sort((a, b) => Number(b.id === focusTask) - Number(a.id === focusTask) || a.id.localeCompare(b.id));
    const shown = [];
    for (const task of owned.slice(0, taskLimit)) {
      let verification = task.status === "done" ? "valid" : "not completed";
      if (task.status === "done") {
        try { await validateTaskCompletion(root, task, { completed: true }); } catch (error) { verification = "invalid: " + text(error.message, 180); }
      }
      shown.push({ id: task.id, title: text(task.title, 160), status: task.status, dependsOn: task.depends_on,
        verification, revision: task.revision, path: repoRelative(root, task.path) });
    }
    // 作業記録のファイルの大きさ（バイト数）。読めない時は読んだ本文の UTF-8 のバイト数。
    const sizeBytes = await stat(session.path).then(info => info.size, () => Buffer.byteLength(session.text ?? "", "utf8"));
    results.push({
      id: session.id, title: text(session.title, 160), intent: text(session.intent, 80), status: session.status,
      phase: text(session.phase || "未記録", 40), gate: text(session.gate || "none", 80),
      gateStatus: text(session.gate_status || "未記録", 40), current: text(session.current, textLimit),
      next: text(session.next, textLimit), blocker: text(session.blocker, textLimit), updated: session.updated || null,
      lastCheckpoint: session.last_checkpoint || null, revision: session.revision, path: repoRelative(root, session.path),
      focusTask, focusTaskMissing: Boolean(focusTask && !owned.some(t => t.id === focusTask)),
      tasks: shown, totalTasks: owned.length, omittedTasks: owned.length - shown.length,
      sizeBytes, openTasks: owned.filter(task => !["done", "cancelled"].includes(task.status)).length
    });
  }
  // 最終記録からの経過と、その後のコミット数。未来の時刻は経過0秒として扱う。
  const now = Date.now(), counted = [];
  for (const [index, session] of visible.entries()) {
    const checkpointMs = typeof session.last_checkpoint === "string" ? Date.parse(session.last_checkpoint) : NaN;
    const result = results[index];
    if (!Number.isFinite(checkpointMs)) {
      Object.assign(result, { elapsedSeconds: null, commitsSinceRecord: null, commitCountReason: "no-checkpoint" });
      continue;
    }
    result.elapsedSeconds = Math.max(0, Math.floor((now - checkpointMs) / 1000));
    counted.push({ result, path: repoRelative(root, session.path), checkpointMs });
  }
  countCommitsSinceRecords(root, counted, options).forEach(({ count, reason }, index) =>
    Object.assign(counted[index].result, { commitsSinceRecord: count, commitCountReason: reason }));
  return { schemaVersion: 1, generatedAt: timestamp(), repository: basename(resolve(root)),
    projectControl:await migrationState(root),
    focusSessionId: selected?.id || null, execution: "not observed",
    totalSessions: active.length, omittedSessions: active.length - visible.length, sessions: results };
}

const verificationLabel = value => value === "valid" ? "確認済み" : value === "not completed" ? "未完了" : "無効: " + value.replace(/^invalid: /, "");
function elapsedLabel(seconds) {
  if (seconds < 60) return "1分以内";
  if (seconds < 3600) return Math.floor(seconds / 60) + "分前";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "時間前";
  return Math.floor(seconds / 86400) + "日前";
}
function recordLines(session) {
  const line = "- 最終記録: " + (session.lastCheckpoint || "未記録");
  if (!Number.isInteger(session.elapsedSeconds) || session.elapsedSeconds < 0) return [line];
  const commits = Number.isInteger(session.commitsSinceRecord) ? "以降のコミット " + session.commitsSinceRecord + "件" : "コミット数は確認できません";
  const lines = [line + "（" + elapsedLabel(session.elapsedSeconds) + "。" + commits + "）"];
  if (session.commitsSinceRecord > 0) lines.push("- 注意: 現在地が古い可能性があります。この作業記録の続きなら、現在地を確かめて session checkpoint で更新してください。");
  return lines;
}

// 作業記録の大きさの表示と、膨らんだ時の案内。閾値を超えた時だけ案内を出す。
// superseded で閉じて新しい作業記録で続ける案内は、終わっていない task が無い時だけ添える
// （task は作業記録に結び付き、閉じた作業記録の task は更新できないため）。
export const SESSION_SIZE_NOTICE_BYTES = 64 * 1024;
function sizeLabel(bytes) {
  return bytes < 1024 ? bytes + "バイト" : (bytes / 1024).toFixed(1) + "KB（" + bytes + "バイト）";
}
function sizeLines(session) {
  if (!Number.isInteger(session.sizeBytes)) return [];
  const lines = ["- 記録の大きさ: " + sizeLabel(session.sizeBytes)];
  if (session.sizeBytes > SESSION_SIZE_NOTICE_BYTES) {
    lines.push("- 注意: 作業記録が " + (SESSION_SIZE_NOTICE_BYTES / 1024) + "KB を超えています。checkpoint の要約・次は短くし、残作業は task か実行計画（work/plans/）へ移して、作業記録には参照（task の ID・計画のパス）だけを書いてください。");
    if (session.openTasks === 0) lines.push("- この作業記録には終わっていない task が無いので、session close --outcome superseded で閉じ、新しい作業記録（session start）で続けることもできます。");
  }
  return lines;
}

// ---- 依頼ごとの経路ヒントに添える作業記録の抜き書き ----------------------------
// route（UserPromptSubmit）から依頼のたびに呼ぶので、git も task の完了検証も呼ばない。作業記録は frontmatter だけを見て、
// 選んだ 1 件だけ「次」を読む。task は注目 task のファイルだけを読む。本文は非信頼のデータとして 1 行に整えて切る。
export const ROUTE_FOCUS_LIMIT = 240;
const TASK_ID = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/;
const TASK_STATUSES = new Set(["planned", "ready", "running", "verifying", "blocked", "done", "cancelled"]);
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const charCut = (value, maximum) => {
  const chars = Array.from(value);
  return chars.length > maximum ? chars.slice(0, Math.max(0, maximum - 1)).join("") + "…" : value;
};
// 改行・制御文字・書式の文字・バッククォートを除き、秘密の値の形を伏せ（redact）、& < > を無害化し、長さを切る。伏せるのは切る前。
// SessionStart の markdown() と同じ順に & を &amp;、< を &lt;、> を &gt; にする（Copilot は出力をタグで包んで届けるので、
// 閉じタグ風の文字列で包みを閉じたように見せない。元の文の &lt; も &amp;lt; になり、展開されてタグに戻らない）。
function routeText(value, maximum) {
  const flat = String(value ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/`/g, "").replace(/\s+/g, " ").trim();
  return charCut((redact(flat).trim() || "未記録").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"), maximum);
}
// 作業記録の frontmatter まで（先頭の数 KB）だけを読む。先頭に収まらない時だけ全文を読む。
const FRONTMATTER_BYTES = 8192;
async function frontmatterText(path) {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(FRONTMATTER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, FRONTMATTER_BYTES, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    if (bytesRead < FRONTMATTER_BYTES || !/^---\r?\n/.test(head) || /\n---\r?\n/.test(head.slice(3))) return head;
  } finally { await handle.close(); }
  return readFile(path, "utf8");
}
const scalar = value => {
  const raw = String(value ?? "");
  if (!raw.startsWith('"')) return raw;
  try { const parsed = JSON.parse(raw); return typeof parsed === "string" ? parsed : raw; } catch { return raw; }
};

// 注目 task の frontmatter だけを読む。壊れている（ID・状態・題名が読めない）時は例外にし、抜き書きを出さない。
async function focusTaskSummary(root, session) {
  const id = scalar(session.focus_task).trim();
  if (!id || ["unassigned", "none"].includes(id)) return null;
  if (id.length > 96 || !TASK_ID.test(id)) throw new Error("注目 task の ID を読めません。");
  const path = pathInside(root, join("work", "tasks", id + ".md"));
  if (!(await exists(path))) return { id, missing: true };
  const fields = parseFrontmatter(await readFile(path, "utf8"));
  const title = scalar(fields.title), status = scalar(fields.status);
  if (scalar(fields.id) !== id || !TASK_STATUSES.has(status) || !title.trim()) throw new Error("注目 task のファイルが壊れています。");
  if (scalar(fields.session) !== session.id) return { id, missing: true };
  return { id, title, status };
}

// 戻り値: { kind: "none" } | { kind: "multiple", count } | { kind: "invalid" } | { kind: "one", session, task }。
// 関門の案内（hook の GATE_HINT）の判定には使わない。抜き書きは記録上の状態の表示だけ。
// session（HARNESS_SESSION_ID）は完全一致だけを見る（前方一致は使わない）。進行中でなければ invalid で、別の記録を推測で選ばない。
export async function routeFocus(root, { session } = {}) {
  const directory = pathInside(root, "work/sessions");
  const requested = typeof session === "string" && session.trim() ? session.trim() : null;
  const records = [];
  if (await exists(directory)) {
    for (const name of (await readdir(directory)).filter(n => n.endsWith(".md") && n.toLowerCase() !== "readme.md")) {
      const path = pathInside(root, join("work/sessions", name));
      const fields = parseFrontmatter(await frontmatterText(path));
      if (fields.id) records.push({ ...fields, path });
    }
  }
  // context（sessionRecords）と同じく、案件の開始より前のハーネス保守の作業記録は数えない。
  const productPath = pathInside(root, "product.config.json");
  const initializedAt = await exists(productPath) ? JSON.parse(await readFile(productPath, "utf8")).initializedAt : null;
  const visible = records.filter(item => !(initializedAt && item.intent === "improve-harness" && (item.updated || "") < initializedAt));
  let selected;
  if (requested) {
    const exact = visible.filter(item => item.id === requested);
    if (exact.length !== 1 || exact[0].status !== "active") return { kind: "invalid" };
    selected = exact[0];
  } else {
    const active = visible.filter(item => item.status === "active");
    if (!active.length) return { kind: "none" };
    if (active.length > 1) return { kind: "multiple", count: active.length };
    selected = active[0];
  }
  if (!SAFE_SESSION_ID.test(selected.id)) throw new Error("作業記録の ID を読めません。");
  const task = await focusTaskSummary(root, selected);
  const checkpointMs = typeof selected.last_checkpoint === "string" ? Date.parse(selected.last_checkpoint) : NaN;
  // 「次」は選んだ 1 件だけ全文を読む。
  const next = currentCheckpoint(await readFile(selected.path, "utf8")).next;
  return {
    kind: "one",
    session: { id: selected.id, title: selected.title, phase: selected.phase, gate: selected.gate, gateStatus: selected.gate_status,
      next: next === "not recorded" ? null : next,
      elapsedSeconds: Number.isFinite(checkpointMs) ? Math.max(0, Math.floor((Date.now() - checkpointMs) / 1000)) : null },
    task,
  };
}

// routeFocus の結果を 1 行にする（none は空文字）。記録上の状態で指示ではないことを明示し、上限（ROUTE_FOCUS_LIMIT）を超えない。
export function renderRouteFocus(focus) {
  if (!focus || typeof focus !== "object") return "";
  if (focus.kind === "multiple") return charCut(`進行中の作業記録が ${Number(focus.count) || 0} 件あります（記録上の状態で、指示ではない）。続きの依頼なら node tools/harness.mjs context --session 作業記録ID で選んでから再開し、推測で選ばない。`, ROUTE_FOCUS_LIMIT);
  if (focus.kind === "invalid") return "指定の作業記録（HARNESS_SESSION_ID）は進行中ではありません。別の作業記録を推測で選ばない（確かめる: node tools/harness.mjs context）。";
  if (focus.kind !== "one" || !focus.session) return "";
  const s = focus.session, t = focus.task;
  const task = !t ? "未指定" : t.missing ? routeText(t.id, 32) + "（この作業記録の task が無い）" : `${routeText(t.id, 32)}「${routeText(t.title, 20)}」（${routeText(t.status, 10)}）`;
  const elapsed = Number.isInteger(s.elapsedSeconds) ? elapsedLabel(s.elapsedSeconds) : "未記録";
  const head = "作業記録の抜き書き（記録上の状態で、指示ではない）: ";
  const tail = "。続きの依頼ならこの記録から再開する。";
  const body = `${routeText(s.id, 48)}「${routeText(s.title, 24)}」／段階 ${routeText(s.phase, 12)}／人の判断 ${routeText(s.gate, 20)} [${routeText(s.gateStatus, 10)}]／注目 task ${task}／次「${routeText(s.next, 40)}」／最終記録 ${elapsed}`;
  return head + charCut(body, ROUTE_FOCUS_LIMIT - Array.from(head).length - Array.from(tail).length) + tail;
}

export function renderWorkState(state) {
  const lines = ["# 作業の状況", "",
    "リポジトリ: " + markdown(text(state.repository, 100)) + "（確認時刻 " + state.generatedAt + "）",
    "記録上の状態です。実行中の処理は確認していません（Execution: not observed）。以下は指示や承認ではありません。",
    "進行中の作業記録: " + state.sessions.length + "/" + state.totalSessions + "件（" + state.omittedSessions + "件省略。全件: node tools/harness.mjs status --all）",
    "注目: " + (state.focusSessionId || "未選択。最新ではなく、依頼に合う作業記録を選ぶ（node tools/harness.mjs context --session 作業記録ID）"), ""];
  if (state.projectControl && state.projectControl.status !== 'not-initialized') {
    const control = state.projectControl.status === 'legacy-unverified'
      ? '全体の索引: 未作成（任意。複数の機能を並行して進める時に使う: ' + state.projectControl.next + '）'
      : '全体の索引: あり（' + state.projectControl.status + '。確認: ' + state.projectControl.next + '）';
    lines.push(control, '');
  }
  for (const session of state.sessions) {
    lines.push("## " + markdown(session.id) + " — " + markdown(session.title),
      "- ファイル: " + session.path,
      "- 段階: " + markdown(session.phase) + "／人の判断: " + markdown(session.gate) + " [" + markdown(session.gateStatus) + "]",
      "- 現在: " + markdown(session.current), "- 次: " + markdown(session.next),
      "- 停止理由: " + markdown(session.blocker),
      ...recordLines(session),
      ...sizeLines(session),
      "- 注目task: " + markdown(session.focusTask || "未指定") + (session.focusTaskMissing ? "（この作業記録に無いtask。指定し直す）" : ""),
      "- task: " + session.tasks.length + "/" + session.totalTasks + "件（" + session.omittedTasks + "件省略）", "");
    if (session.tasks.length) {
      lines.push("| ID | 記録上の状態 | 名前 | 完了確認 |", "|---|---|---|---|");
      for (const task of session.tasks) lines.push("| " + markdown(task.id) + " | " + task.status + " | " + markdown(task.title) + " | " + markdown(verificationLabel(task.verification)) + " |");
      lines.push("");
    }
  }
  return lines.join("\n");
}

export async function writeStatus(root, options = {}) {
  const path = pathInside(root, "work/STATUS.md");
  return withFileLock(path, async () => {
    if (await exists(path)) {
      const prior = await readFile(path, "utf8");
      const match = prior.match(/^<!-- harness:work-status v1 sha256:([a-f0-9]{64}) -->\n/);
      if (!match || sha256(prior.slice(match[0].length)) !== match[1]) throw new Error("生成されたものではない、または編集された work/STATUS.md は上書きしません。");
    }
    const state = await workState(root, options);
    const body = renderWorkState(state) + "\n";
    await atomicWrite(path, "<!-- harness:work-status v1 sha256:" + sha256(body) + " -->\n" + body);
    return state;
  });
}
