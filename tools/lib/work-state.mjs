import { realpathSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { atomicWrite, commandResult, exists, parseFrontmatter, pathInside, redact, repoRelative, sha256, timestamp, withFileLock } from "./shared.mjs";
import { sessionRecords, findSession, currentCheckpoint } from "./session-state.mjs";
import { taskRecords, validateTaskCompletion } from "./tasks.mjs";
import { migrationState } from './project-migration.mjs';
import { boundConversation, conversationState, readClaims, seenLabel } from './work-claims.mjs';
import { classifyTouch, parallelVerdict, touchesMeet } from './touches.mjs';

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

// ---- 持ち主・現在地・番------------------------------------
// frontmatter に head（記録の時の HEAD）がある作業記録には、記録の時と今の枝と HEAD、記録の後のこの作業のコミット（台帳でこの作業記録に
// 帰属した物）とそれ以外の件数、この作業の未コミットと誰の物か分からない未コミットの数を出す。範囲は HEAD で数える（時刻で数えないので、
// 記録と同じ秒のコミットも落とさない）。git は 3 回まで・合計 5 秒まで（今の上限）: HEAD と枝、git status、記録の HEAD と今の HEAD からの
// git log（親と変えたファイルつき）を作業記録の間で使い回す。head の無い古い作業記録は、同じ git log から今の数え方（時刻）で数える。
const FULL_SHA = /^[0-9a-f]{40,64}$/;
const POSITION_LOG_LIMIT = 2000;
const POSITION_COMMITS_SHOWN = 5;
const foldName = process.platform === "win32" ? value => value.toLowerCase() : value => value;
const isWorkPath = path => path === "work" || path.startsWith("work/");

// heads: 記録の時の HEAD（40〜64 桁）の一覧。戻り値は { ok, reason, head, branch, dirty: string[] | null, commits: Map, reach(sha), incomplete }。
export function readGitSnapshot(root, heads, options = {}) {
  const run = typeof options.gitRunner === "function" ? options.gitRunner : defaultGitRunner;
  const deadline = Date.now() + GIT_TOTAL_BUDGET;
  const git = args => {
    const timeout = Math.min(GIT_CALL_TIMEOUT, deadline - Date.now());
    if (timeout < 100) return { ok: false, error: "budget ETIMEDOUT", stdout: "", stderr: "" };
    return run(["--no-optional-locks", "-c", "core.quotePath=false", ...args], { cwd: root, timeout, maxBuffer: 8 * 1024 * 1024 });
  };
  const first = git(["rev-parse", "--show-toplevel", "HEAD", "--abbrev-ref", "HEAD"]);
  const lines = String(first.stdout || "").split(/\r?\n/).map(line => line.trim());
  if (!first.ok) {
    const noCommits = /unknown revision|ambiguous argument|does not have any commits/i.test(String(first.stderr));
    if (noCommits && lines[0] && samePath(lines[0], root)) return { ok: false, reason: "no-commits" };
    return { ok: false, reason: gitFailure(first, noCommits ? "outside-project-root" : "not-a-repository") };
  }
  if (!samePath(lines[0], root)) return { ok: false, reason: "outside-project-root" };
  const head = FULL_SHA.test(lines[1] ?? "") ? lines[1] : null;
  if (!head) return { ok: false, reason: "no-commits" };
  const branch = lines[2] && lines[2] !== "HEAD" ? lines[2] : "detached";
  const status = git(["status", "--porcelain=v1", "-z", "-uall", "--no-renames"]);
  const dirty = status.ok ? String(status.stdout).split("\0").filter(token => token.length >= 4).map(token => token.slice(3).replaceAll("\\", "/")).filter(path => !isWorkPath(path)) : null;
  const log = git(["log", "--ignore-missing", "-n", String(POSITION_LOG_LIMIT), "--format=%x00%H%x09%P%x09%ct%x09%s", "--name-only", "HEAD", ...new Set(heads.filter(sha => FULL_SHA.test(sha) && sha !== head)), "--"]);
  if (!log.ok) return { ok: true, reason: gitFailure(log, "git-failed"), head, branch, dirty, commits: null };
  const commits = new Map();
  for (const chunk of String(log.stdout).split("\0").slice(1)) {
    const [line, ...names] = chunk.split(/\r?\n/);
    const [sha, parents, time, ...subject] = line.split("\t");
    if (!FULL_SHA.test(sha ?? "")) continue;
    commits.set(sha, { sha, parents: String(parents ?? "").split(" ").filter(Boolean), time: Number(time), subject: subject.join("\t").trim(),
      files: names.map(name => name.trim()).filter(Boolean) });
  }
  return { ok: true, reason: null, head, branch, dirty, commits, truncated: commits.size >= POSITION_LOG_LIMIT };
}

// start から親をたどって届くコミット（読んだ一覧の中だけ）。一覧の外の親があれば incomplete。
function reachable(commits, start) {
  const seen = new Set();
  let incomplete = false;
  const stack = [start];
  while (stack.length) {
    const sha = stack.pop();
    if (seen.has(sha)) continue;
    const commit = commits.get(sha);
    if (!commit) { incomplete = true; continue; }
    seen.add(sha);
    for (const parent of commit.parents) if (!seen.has(parent)) stack.push(parent);
  }
  return { seen, incomplete };
}
// マージでない、work/ の外を変えたコミット（今の数え方と同じ）。
const isCodeCommit = commit => commit.parents.length <= 1 && commit.files.some(path => !isWorkPath(path));

// 台帳から作業記録ごとの持ち主・この作業の会話を引く。読めない時は空の台帳。
function claimsView(root, now) {
  let ledger;
  try { ledger = readClaims(root); } catch { ledger = { conversations: {}, sessions: {}, unattributedCommits: [] }; }
  const conversations = Object.values(ledger.conversations ?? {});
  // 作業記録の側の未コミット（結び付けの外れた会話から移した物。決めること 2: 帰属は前の作業記録に残る）。
  const sessionDirty = sessionId => (ledger.sessions?.[sessionId]?.dirtyFiles ?? []).map(path => foldName(path));
  const known = new Set([...conversations.flatMap(conversation => conversation.dirtyFiles.map(path => foldName(path))),
    ...Object.keys(ledger.sessions ?? {}).flatMap(sessionDirty)]);
  return {
    ledger,
    known,
    owner(sessionId) {
      const key = ledger.sessions?.[sessionId]?.owner;
      const conversation = key ? ledger.conversations[key] : null;
      return conversation ? { provider: conversation.provider, state: conversationState(conversation, now), lastSeen: conversation.lastSeen } : null;
    },
    // この作業の未コミット: 持ち主と、この作業記録を指す会話の一覧に、作業記録の側の一覧（結び付けの外れた会話から移した物）を足す。
    dirtyFiles(sessionId) {
      const key = ledger.sessions?.[sessionId]?.owner;
      return new Set([...conversations.filter(conversation => conversation.key === key || conversation.workSession === sessionId)
        .flatMap(conversation => conversation.dirtyFiles.map(path => foldName(path))), ...sessionDirty(sessionId)]);
    },
    commits(sessionId) { return ledger.sessions?.[sessionId]?.commits ?? []; },
  };
}

const OWNER_STATE_LABELS = { responding: "応答中", idle: "応答を終えた", stale: "止まっている" };
const TURN_LABELS = { human: "人の番", "handoff-risk": "引継ぎ漏れの恐れ", "ai-responding": "AI の番（応答中）", "ai-owner-idle": "AI の番（持ち主の会話で続けられる）", "ai-no-owner": "AI の番（持ち主なし）" };
const HANDOFF_NEXT = "記録の後の変更を確かめて checkpoint する";

// 番（決めること 5 の表）。最初に当たった行。人の番の根拠は、今のコードで作業記録ごとに読める関門の保留（gate_status: pending）。
export function deriveTurn({ gate, gateStatus, next, owner, changedAfterRecord }) {
  const nextText = next || "未記録";
  if (gateStatus === "pending") return { kind: "human", label: TURN_LABELS.human, next: "人が関門（" + (gate || "未記録") + "）を判断する" };
  if (changedAfterRecord && owner?.state !== "responding") return { kind: "handoff-risk", label: TURN_LABELS["handoff-risk"], next: HANDOFF_NEXT + "。次: " + nextText };
  if (owner?.state === "responding") return { kind: "ai-responding", label: TURN_LABELS["ai-responding"], next: nextText };
  if (owner?.state === "idle") return { kind: "ai-owner-idle", label: TURN_LABELS["ai-owner-idle"], next: nextText };
  return { kind: "ai-no-owner", label: TURN_LABELS["ai-no-owner"], next: nextText };
}

// 作業記録 1 件の現在地。snapshot が無い・読めない時は理由だけを返す。
function positionOf(session, snapshot, claims) {
  const recordHead = FULL_SHA.test(String(session.head ?? "")) ? String(session.head) : null;
  const base = { recordBranch: String(session.branch || "unassigned"), recordHead, currentBranch: snapshot?.branch ?? null, currentHead: snapshot?.head ?? null,
    inBranch: null, thisWorkCommits: [], thisWorkCommitCount: null, otherCommitCount: null, thisWorkDirty: null, unknownDirty: null, reason: null };
  if (!snapshot?.ok) return { ...base, reason: snapshot?.reason ?? "git-failed" };
  if (snapshot.dirty) {
    const mine = claims.dirtyFiles(session.id);
    base.thisWorkDirty = snapshot.dirty.filter(path => mine.has(foldName(path))).length;
    base.unknownDirty = snapshot.dirty.filter(path => !claims.known.has(foldName(path))).length;
  }
  if (!snapshot.commits) return { ...base, reason: snapshot.reason };
  let range;
  if (recordHead === snapshot.head) range = [];
  else {
    const fromHead = reachable(snapshot.commits, snapshot.head);
    if (fromHead.seen.has(recordHead)) {
      const before = reachable(snapshot.commits, recordHead).seen;
      range = [...snapshot.commits.values()].filter(commit => fromHead.seen.has(commit.sha) && !before.has(commit.sha));
    } else return { ...base, inBranch: fromHead.incomplete ? null : false, reason: fromHead.incomplete ? "record-head-out-of-range" : "record-head-not-in-branch" };
  }
  // 範囲（git log の順で新しい物から）のうち、台帳でこの作業記録に帰属したコミット。表示は新しい 5 件を古い順に。
  const code = range.filter(isCodeCommit);
  const owned = claims.commits(session.id);
  const mine = code.filter(commit => owned.some(entry => commit.sha.startsWith(entry.sha)));
  const shown = mine.slice(0, POSITION_COMMITS_SHOWN).reverse().map(commit => ({ sha: commit.sha.slice(0, 7), subject: text(commit.subject || "（件名なし）", 80) }));
  return { ...base, inBranch: true, thisWorkCommits: shown, thisWorkCommitCount: mine.length, otherCommitCount: code.length - mine.length };
}

// git を使わずに、台帳だけで「記録の後のこの作業のコミット」を見積もる（依頼ごとの抜き書きと、HEAD の範囲が使えない時）。
// 台帳の一覧（帰属の順）に記録の時の HEAD があればその後の物、無ければ記録の時刻より後に帰属した物（記録の HEAD 自身は除く）。
export function ledgerCommitsAfter(session, commits) {
  const head = String(session?.head ?? "");
  const list = Array.isArray(commits) ? commits : [];
  const index = FULL_SHA.test(head) ? list.findIndex(commit => head.startsWith(commit.sha)) : -1;
  if (index >= 0) return list.slice(index + 1);
  const checkpointMs = Date.parse(String(session?.last_checkpoint ?? ""));
  if (!Number.isFinite(checkpointMs)) return [];
  return list.filter(commit => Date.parse(commit.at ?? "") > checkpointMs && !(FULL_SHA.test(head) && head.startsWith(commit.sha)));
}

// head の無い古い作業記録を、同じ git log から今の数え方（最終記録の時刻と、その作業記録ファイルを最後に変えたコミットの時刻の遅い方より後）で数える。
function legacyCountFromSnapshot(snapshot, path, checkpointMs) {
  if (!snapshot?.ok) return { count: null, reason: snapshot?.reason ?? "git-failed" };
  if (!snapshot.commits) return { count: null, reason: snapshot.reason };
  const { seen, incomplete } = reachable(snapshot.commits, snapshot.head);
  const listed = [...snapshot.commits.values()].filter(commit => seen.has(commit.sha));
  const recordTime = Math.max(0, ...listed.filter(commit => commit.files.includes(path)).map(commit => commit.time));
  const base = Math.max(Math.floor(checkpointMs / 1000), recordTime);
  if (incomplete && listed.every(commit => commit.time > base)) return { count: null, reason: "too-many-commits" };
  return { count: listed.filter(commit => isCodeCommit(commit) && commit.time > base).length, reason: null };
}

// ---- 触る範囲の重なり --------------------------------------
// 作業記録の task（終わった・取り消した物を除く）の touches の和と、ほかの会話が持つ進行中の作業記録の和を比べる。止めない（touches は
// 計画で AI が書くため）。判定できない値と none（uc:none・screen:none）は和に入れない。touches の無い task は比べない。
const OVERLAP_SESSIONS_SHOWN = 3, OVERLAP_VALUES_SHOWN = 4;
const openTask = task => !["done", "cancelled"].includes(task.status);
function touchUnion(tasks) {
  const values = new Set();
  for (const task of tasks) for (const value of Array.isArray(task.touches) ? task.touches : []) {
    const item = classifyTouch(value);
    if (item.kind !== "undecidable" && !item.none) values.add(String(value));
  }
  return [...values];
}
// 2 つの touches の和の重なった値（両側）。両側にファイルの glob がある時は parallelVerdict で比べる（uc:・screen: の宣言が無い側は
// none を補う。和は依存を持たない）。どちらかにファイルの宣言が無い時は parallelVerdict が「宣言なし」で比べないので、値の組ごとに touchesMeet で比べる。
export function touchesOverlap(mine, theirs) {
  if (!mine.length || !theirs.length) return [];
  const kinds = list => new Set(list.map(value => classifyTouch(value).kind));
  const a = kinds(mine), b = kinds(theirs);
  if (a.has("file") && b.has("file")) {
    const fill = (list, k) => [...list, ...(k.has("uc") ? [] : ["uc:none"]), ...(k.has("screen") ? [] : ["screen:none"])];
    const verdict = parallelVerdict({ id: "this-work", touches: fill(mine, a), depends_on: [] }, { id: "other-work", touches: fill(theirs, b), depends_on: [] });
    return verdict.reason === "overlap" ? verdict.values : [];
  }
  const values = [];
  for (const left of mine) for (const right of theirs) if (touchesMeet(left, right)) values.push(left, right);
  return [...new Set(values)];
}
// sessionId の作業記録と touches が重なる、ほかの会話が持つ（台帳で持ち主がいて、この作業記録の持ち主と違う）進行中の作業記録。
// 戻り値 [{ id, title, values, more }]（最大 3 件、値は 4 件まで）。
export function sessionOverlaps(sessionId, { sessions = [], tasks = [], ledger = null } = {}) {
  const ownerOf = id => ledger?.sessions?.[id]?.owner ?? null;
  const mine = touchUnion(tasks.filter(task => task.session === sessionId && openTask(task)));
  if (!mine.length) return [];
  const self = ownerOf(sessionId);
  const found = [];
  for (const other of sessions) {
    if (other.id === sessionId || other.status !== "active") continue;
    const owner = ownerOf(other.id);
    if (!owner || owner === self) continue;
    const values = touchesOverlap(mine, touchUnion(tasks.filter(task => task.session === other.id && openTask(task))));
    if (values.length) found.push({ id: other.id, title: text(other.title, 80), values: values.slice(0, OVERLAP_VALUES_SHOWN).map(value => text(value, 120)), more: Math.max(0, values.length - OVERLAP_VALUES_SHOWN) });
    if (found.length >= OVERLAP_SESSIONS_SHOWN) break;
  }
  return found;
}
export const overlapLabel = overlap => "重なり: " + overlap.title + "（" + overlap.id + "）と " + overlap.values.join("・") + (overlap.more ? " ほか" + overlap.more + "件" : "");
// CLI（session start・checkpoint・claim）が結んだ後に出す重なりの文。読めない時は空（記録の成否を変えない）。
export async function overlapNotices(root, sessionId) {
  try {
    let ledger;
    try { ledger = readClaims(root); } catch { return []; }
    const sessions = (await sessionRecords(root)).filter(session => session.status === "active");
    return sessionOverlaps(sessionId, { sessions, tasks: await taskRecords(root), ledger }).map(overlapLabel);
  } catch { return []; }
}

// sessionLimit/taskLimit/textLimitはhook用（表示量の上限）。CLIの既定は8件。
// ignoreEnvSession: true なら環境の HARNESS_SESSION_ID を注目に使わない（board のように、どの会話にも属さない読み手）。
// skipTaskVerification: true なら done の task の完了の検証を省き、verification は "not checked" になる（結果を使わない読み手）。
export async function workState(root, options = {}) {
  for (const flag of ["all", "json", "write"]) if (options[flag] !== undefined && options[flag] !== true) throw new Error("--" + flag + " は値を取らない指定です。");
  const all = await sessionRecords(root);
  let active = all.filter(s => s.status === "active");
  const focus = options.session || (options.ignoreEnvSession === true ? null : process.env.HARNESS_SESSION_ID) || null;
  const claims = claimsView(root, Date.now());
  let selected = null, focusSource = null;
  if (focus) {
    selected = await findSession(root, focus);
    if (selected.status !== "active") throw new Error("指定した作業記録は進行中ではありません。別の記録を選ぶ前に、そのファイルを確認してください。");
    focusSource = "explicit";
  } else {
    // 指定が無く、hook から会話（{ provider, id }）が渡った時は、その会話が台帳で持つ進行中の作業記録を注目にする（推測では選ばない）。
    const claimed = ownedWorkSession(claims.ledger, options.conversation);
    selected = claimed ? active.find(s => s.id === claimed) ?? null : null;
    if (selected) focusSource = "conversation";
  }
  if (selected) active = [selected, ...active.filter(s => s.id !== selected.id)];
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
      const skip = options.skipTaskVerification === true;
      let verification = task.status !== "done" ? "not completed" : skip ? "not checked" : "valid";
      if (task.status === "done" && !skip) {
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
    counted.push({ result, session, path: repoRelative(root, session.path), checkpointMs });
  }
  // 記録の時の HEAD を持つ作業記録が 1 件でもあれば、git の 3 回（HEAD と枝・status・log）を使い回して現在地と数を出す。
  // 無ければ今の数え方（rev-parse と log 2 回）のまま。
  const heads = visible.map(session => String(session.head ?? "")).filter(head => FULL_SHA.test(head));
  const snapshot = heads.length ? readGitSnapshot(root, heads, options) : null;
  if (snapshot) {
    for (const [index, session] of visible.entries()) if (FULL_SHA.test(String(session.head ?? ""))) results[index].position = positionOf(session, snapshot, claims);
    for (const item of counted) {
      const position = item.result.position;
      if (position) Object.assign(item.result, position.inBranch === true
        ? { commitsSinceRecord: position.thisWorkCommitCount + position.otherCommitCount, commitCountReason: null }
        : { commitsSinceRecord: null, commitCountReason: position.reason });
      else Object.assign(item.result, (({ count, reason }) => ({ commitsSinceRecord: count, commitCountReason: reason }))(legacyCountFromSnapshot(snapshot, item.path, item.checkpointMs)));
    }
  } else countCommitsSinceRecords(root, counted, options).forEach(({ count, reason }, index) =>
    Object.assign(counted[index].result, { commitsSinceRecord: count, commitCountReason: reason }));
  // 持ち主と番。記録の後の変更は、現在地（HEAD の範囲）があればそれで、無ければ台帳で記録の時刻より後に帰属したコミットで見る。
  for (const [index, session] of visible.entries()) {
    const result = results[index];
    result.position ??= null;
    result.owner = claims.owner(session.id);
    const position = result.position;
    const commitsAfter = position?.inBranch === true ? position.thisWorkCommitCount : ledgerCommitsAfter(session, claims.commits(session.id)).length;
    const changedAfterRecord = commitsAfter > 0 || (position?.thisWorkDirty ?? 0) > 0;
    result.turn = deriveTurn({ gate: session.gate, gateStatus: session.gate_status, next: result.next, owner: result.owner, changedAfterRecord });
    // 触る範囲の重なり（ほかの会話が持つ進行中の作業記録と）と、結び付けの履歴の最後の 1 件。
    result.overlaps = sessionOverlaps(session.id, { sessions: all.filter(s => s.status === "active"), tasks, ledger: claims.ledger });
    result.lastBinding = lastBindingOf(claims.ledger, session.id);
  }
  return { schemaVersion: 1, generatedAt: timestamp(), repository: basename(resolve(root)),
    projectControl:await migrationState(root),
    focusSessionId: selected?.id || null, focusSource, execution: "not observed",
    totalSessions: active.length, omittedSessions: active.length - visible.length, sessions: results };
}

// 結び付けの履歴（持ち主が別の会話から移った時の { at, from, to, via }）の最後の 1 件。会話は provider だけを示す（会話の ID は出さない）。
function lastBindingOf(ledger, sessionId) {
  const last = (ledger?.sessions?.[sessionId]?.history ?? []).at(-1);
  if (!last) return null;
  const provider = key => key ? text(ledger.conversations?.[key]?.provider ?? "不明", 20) : null;
  return { at: typeof last.at === "string" ? last.at : null, from: provider(last.from), to: provider(last.to), via: text(last.via || "claim", 40) };
}
export const bindingLabel = binding => binding ? seenLabel(binding.at, "時刻不明") + " に " + (binding.from ?? "不明") + " の会話から " + (binding.to ?? "不明") + " の会話へ移った（" + binding.via + "）" : "";

// 会話（{ provider, id }）が台帳で持つ作業記録の ID。持っていない・読めない時は null。
// 結び付けは同じ会話の id の別の provider の項目にもありうる（Copilot の 2 か所の hook。boundConversation）。
function ownedWorkSession(ledger, conversation) {
  if (!conversation || typeof conversation !== "object") return null;
  const entry = boundConversation(ledger, conversation.provider, conversation.id);
  const workSession = entry?.workSession ?? null;
  return workSession && ledger.sessions?.[workSession]?.owner === entry.key ? workSession : null;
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
  // 記録の時の HEAD がある作業記録は、注意の代わりに現在地と番（引継ぎ漏れの恐れ）で示す。
  if (session.commitsSinceRecord > 0 && !session.position) lines.push("- 注意: 現在地が古い可能性があります。この作業記録の続きなら、現在地を確かめて session checkpoint で更新してください。");
  return lines;
}

const shortSha = value => FULL_SHA.test(String(value ?? "")) ? String(value).slice(0, 7) : String(value ?? "unassigned");
const POSITION_REASONS = { "record-head-out-of-range": "記録の時の HEAD が遠く、数えられません", "git-unavailable": "git が見つかりません", "git-timeout": "git が時間内に終わりません",
  "not-a-repository": "git の管理外です", "outside-project-root": "案件のフォルダーが git のトップではありません", "no-commits": "コミットがありません", "git-failed": "git を読めません" };
function ownerLabel(owner) {
  if (!owner) return "無し";
  return text(owner.provider, 20) + "・" + (OWNER_STATE_LABELS[owner.state] ?? "不明") + "・最後に見えた " + seenLabel(owner.lastSeen, "未記録");
}
// 番と持ち主の 1 行。次は「次」の欄と違う時（人の番・引継ぎ漏れの恐れ）だけ添える。
function turnLines(session) {
  if (!session.turn) return [];
  const next = ["human", "handoff-risk"].includes(session.turn.kind) ? "（" + markdown(text(session.turn.next, 200)) + "）" : "";
  return ["- 番: " + session.turn.label + next + "／持ち主: " + markdown(ownerLabel(session.owner))];
}
function positionLines(session) {
  const p = session.position;
  if (!p) return [];
  const from = "記録の時 " + markdown(text(p.recordBranch, 60)) + " " + shortSha(p.recordHead);
  if (!p.currentHead) return ["- 現在地: " + from + " → 今は確認できません（" + (POSITION_REASONS[p.reason] ?? "git を読めません") + "）"];
  const to = "今 " + markdown(text(p.currentBranch, 60)) + " " + shortSha(p.currentHead);
  const dirty = p.thisWorkDirty === null ? "未コミットは確認できません" : "未コミット: この作業 " + p.thisWorkDirty + "件・誰の物か分からない " + p.unknownDirty + "件";
  if (p.inBranch === false) return ["- 現在地: " + from + " → " + to + "。記録の時の HEAD が今の枝に無い（rebase・reset など）。" + dirty];
  if (p.inBranch !== true) return ["- 現在地: " + from + " → " + to + "。記録の後のコミットは数えられません（" + (POSITION_REASONS[p.reason] ?? "git を読めません") + "）。" + dirty];
  const listed = p.thisWorkCommits.map(commit => commit.sha + " " + markdown(commit.subject)).join("、");
  const more = p.thisWorkCommitCount > p.thisWorkCommits.length ? " ほか" + (p.thisWorkCommitCount - p.thisWorkCommits.length) + "件" : "";
  return ["- 現在地: " + from + " → " + to + "。記録の後のこの作業のコミット " + p.thisWorkCommitCount + "件" + (listed ? "（" + listed + more + "）" : "") +
    "・それ以外 " + p.otherCommitCount + "件。" + dirty];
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
// 作業記録の ID として読む形。session start の ID（日時 + slugify の題。slugify は Unicode の文字・数字を残す）が作りうる形に合わせ、
// Unicode の文字・数字・「-」「.」「_」だけ、先頭は文字か数字、160 コードポイントまで。パスの区切り・「:」・空白・制御文字は含まず、
// 「..」も含まない（work/sessions/ の外を指さない）。
const SAFE_SESSION_ID = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,159}$/u;
export const isSafeSessionId = value => typeof value === "string" && SAFE_SESSION_ID.test(value) && !value.includes("..");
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
// conversation（{ provider, id }。hook が渡す）があり、session の指定が無い時は、その会話が台帳で持つ進行中の作業記録を選び、
// 番と、記録の時の枝と HEAD・台帳での記録の後のこの作業のコミット数・未コミット数（ownership）を添える。台帳はファイルの読み取りだけで、git は起動しない。
// （頭の行は tests/route-focus.test.mjs の打ち切りの試験が写しを書き換える目印なので変えない。conversation は 2 つ目の引数から読む。）
export async function routeFocus(root, { session } = {}) {
  const conversation = arguments[1]?.conversation ?? null;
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
  const claims = conversation ? claimsView(root, Date.now()) : null;
  const claimed = claims ? ownedWorkSession(claims.ledger, conversation) : null;
  if (requested) {
    const exact = visible.filter(item => item.id === requested);
    if (exact.length !== 1 || exact[0].status !== "active") return { kind: "invalid" };
    selected = exact[0];
  } else {
    const active = visible.filter(item => item.status === "active");
    if (!active.length) return { kind: "none" };
    selected = claimed ? active.find(item => item.id === claimed) : null;
    if (!selected && active.length > 1) return { kind: "multiple", count: active.length };
    selected ??= active[0];
  }
  if (!isSafeSessionId(selected.id)) throw new Error("作業記録の ID を読めません。");
  const task = await focusTaskSummary(root, selected);
  const checkpointMs = typeof selected.last_checkpoint === "string" ? Date.parse(selected.last_checkpoint) : NaN;
  // 「次」は選んだ 1 件だけ全文を読む。
  const next = currentCheckpoint(await readFile(selected.path, "utf8")).next;
  const fields = { id: selected.id, title: selected.title, phase: selected.phase, gate: selected.gate, gateStatus: selected.gate_status,
    next: next === "not recorded" ? null : next,
    elapsedSeconds: Number.isFinite(checkpointMs) ? Math.max(0, Math.floor((Date.now() - checkpointMs) / 1000)) : null };
  let ownership;
  if (claims && claimed === selected.id) {
    // 作業記録の frontmatter と台帳だけから作る（git を起動しない）。未コミットは台帳の一覧の数で、今も未コミットかは確かめていない。
    const owner = claims.owner(selected.id);
    const commitsAfter = ledgerCommitsAfter(selected, claims.commits(selected.id)).length;
    const dirty = claims.dirtyFiles(selected.id).size;
    const turn = deriveTurn({ gate: selected.gate, gateStatus: selected.gate_status, next: fields.next, owner, changedAfterRecord: commitsAfter > 0 || dirty > 0 });
    ownership = { turn: { kind: turn.kind, label: turn.label }, recordBranch: String(selected.branch || "unassigned"), recordHead: String(selected.head || "unassigned"), commitsAfter, dirty };
  }
  return { kind: "one", session: { ...fields, ...(ownership ? { ownership } : {}) }, task };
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
  // この会話が持つ作業記録の時だけ、番と現在地（記録の時の枝と HEAD・台帳での記録の後のこの作業のコミット数・未コミット数）を名前の直後に置く（切られにくい位置）。
  const o = s.ownership;
  const own = o ? `／番 ${routeText(o.turn?.label, 24)}／記録の時 ${routeText(o.recordBranch, 24)} ${routeText(/^[0-9a-f]{40,64}$/.test(o.recordHead) ? o.recordHead.slice(0, 7) : o.recordHead, 10)}・記録の後のこの作業のコミット ${Number(o.commitsAfter) || 0}件・未コミット ${Number(o.dirty) || 0}件` : "";
  const body = `${routeText(s.id, 48)}「${routeText(s.title, 24)}」${own}／段階 ${routeText(s.phase, 12)}／人の判断 ${routeText(s.gate, 20)} [${routeText(s.gateStatus, 10)}]／注目 task ${task}／次「${routeText(s.next, 40)}」／最終記録 ${elapsed}`;
  return head + charCut(body, ROUTE_FOCUS_LIMIT - Array.from(head).length - Array.from(tail).length) + tail;
}

export function renderWorkState(state) {
  const lines = ["# 作業の状況", "",
    "リポジトリ: " + markdown(text(state.repository, 100)) + "（確認時刻 " + state.generatedAt + "）",
    "記録上の状態です。実行中の処理は確認していません（Execution: not observed）。以下は指示や承認ではありません。",
    "進行中の作業記録: " + state.sessions.length + "/" + state.totalSessions + "件（" + state.omittedSessions + "件省略。全件: node tools/harness.mjs status --all）",
    "注目: " + (state.focusSessionId ? state.focusSessionId + (state.focusSource === "conversation" ? "（この会話が持つ作業記録）" : "") : "未選択。最新ではなく、依頼に合う作業記録を選ぶ（node tools/harness.mjs context --session 作業記録ID）"), ""];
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
      ...turnLines(session),
      ...recordLines(session),
      ...positionLines(session),
      ...(session.overlaps ?? []).map(overlap => "- " + markdown(overlapLabel(overlap)) + "（止めない。同時に書くなら作業記録ごとに worktree を分ける）"),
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
