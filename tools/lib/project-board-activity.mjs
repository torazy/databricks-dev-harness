// 案件の board の動作状況。読むだけで、ファイルを書かない。
// 主: 駆動役の記録 work/drive/<作業記録>.json（状態）と work/drive/<作業記録>.jsonl（出来事。末尾だけ読む）。
//   リンクは辿らない（lstat で確かめる）。状態は DRIVE_FILE_LIMIT を超えたら丸ごと読まずに理由を返す。
// 補助: Claude Code のセッション記録（既定は <ホーム>/.claude/projects/<案件の root の名前>/）。無い・読めない時は available: false で、誤りにしない。
//   返すのは画面が使う欄（セッションの id・状態・更新・サブエージェントの種類と状態）だけ。記録の文章・説明の抜粋は返さない。
// 記録から出す文字列は秘密らしい文字列を伏せてから短く切る。利用者の発言・ツールの入力と結果・思考は出さない。
// 依存は Node 標準と tools/lib/shared.mjs だけ。
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathInside, redact as redactShared } from "./shared.mjs";

// 末尾の上限: 駆動役の出来事は 64 KB、メインのセッションの記録は 1 MB、サブエージェントの記録は 64 KB。
export const DRIVE_TAIL_BYTES = 64 * 1024;
export const MAIN_TAIL_BYTES = 1024 * 1024;
export const SUBAGENT_TAIL_BYTES = 64 * 1024;
// 駆動役の状態（.json）を 1 つのファイルとして読む大きさの上限。読み取りの集約（project-board-state.mjs の BOARD_FILE_LIMIT）と同じ。
// 依存を増やさないため値を写す。揃っていることは tests/project-board-activity.test.mjs で確かめる。
export const DRIVE_FILE_LIMIT = 2 * 1024 * 1024;
// 抜粋の上限（文字数。伏せた後に切る）。
export const EXCERPT_LIMIT = 120;
export const REASON_LIMIT = 300;
// 伏せる前に入力を切る上限（1 行が大きい時に正規表現が長引かないように）。
const REDACT_INPUT_LIMIT = 20000;
// セッションの判定: 2 分以内の更新は動作中、30 分を超えて更新が無ければ終わり。裏の実行は開始から 60 分まで動作中に数える。
export const ACTIVE_MS = 2 * 60 * 1000;
export const ENDED_MS = 30 * 60 * 1000;
export const BACKGROUND_MAX_MS = 60 * 60 * 1000;
// 「最近更新された」セッションの範囲と、読む数の上限（新しい順）。
export const RECENT_MS = 24 * 60 * 60 * 1000;
export const MAX_SESSIONS = 20;
export const MAX_SUBAGENTS = 20;
const SUBAGENT_TYPES = ["investigator", "implementer", "reviewer"];
const FINISHED_GRACE_MS = 2000;
const MASK = "***";

/**
 * 動作状況を読む。
 * @param {string} root 案件の root
 * @param {{ claudeProjectsDir?: string, now?: number|Date, home?: string }} [options]
 *   claudeProjectsDir: Claude Code の記録の場所（既定は defaultClaudeProjectsDir(root)）。now: 判定の時刻（既定は今）。
 * @returns {{ drive: object[], claude: { available: boolean, sessions: object[], running: object } }}
 */
export function readActivity(root, { claudeProjectsDir, now, home } = {}) {
  const at = now instanceof Date ? now.getTime() : Number.isFinite(now) ? now : Date.now();
  const dir = claudeProjectsDir ?? defaultClaudeProjectsDir(root, home);
  return { drive: readDriveActivity(root), claude: readClaudeActivity(dir, at) };
}

// ---- 秘密の伏せ字 ----

/** 秘密らしい文字列を伏せてから limit 文字に切る。ハーネスの redact（shared.mjs）に、Bearer・JWT・鍵・URL の認証情報・メールアドレス・ホームフォルダーを足したもの。 */
export function maskText(value, limit = EXCERPT_LIMIT, { home = homedir() } = {}) {
  let s = String(value ?? "");
  const clipped = s.length > REDACT_INPUT_LIMIT;
  if (clipped) s = s.slice(0, REDACT_INPUT_LIMIT);
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, MASK);
  s = s.replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, MASK);
  s = s.replace(/\bgh[pousr]_[A-Za-z0-9]{16,}/g, MASK);
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}/g, MASK);
  s = s.replace(/\bdapi[0-9a-zA-Z]{16,}(?:-\d+)?/g, MASK);
  s = s.replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{10,}/g, MASK);
  s = s.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, MASK);
  s = s.replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK);
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${MASK}`);
  s = s.replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${MASK}@`);
  s = s.replace(/\b([A-Za-z0-9_.-]{0,64}(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key)[A-Za-z0-9_.-]{0,64})(["']?\s*[:=]\s*["']?)([^\s"',;&、。，）)」]+)/gi, `$1$2${MASK}`);
  s = s.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, MASK);
  s = redactShared(s);
  if (home) {
    const parts = String(home).split(/[\\/]+/).filter(Boolean);
    if (parts.length) {
      const lead = /^[\\/]/.test(home) ? "[\\\\/]+" : "";
      s = s.replace(new RegExp(lead + parts.map(escapeRe).join("[\\\\/]+") + "(?![A-Za-z0-9_.-])", "gi"), "~");
    }
  }
  s = s.replace(/(^|[\\/])(Users[\\/]+)([^\\/\s"'`<>:|*?]+)/gi, "$1$2<user>");
  s = s.replace(/\s+/g, " ").trim();
  const chars = Array.from(s);
  return chars.length > limit || clipped ? `${chars.slice(0, Math.max(0, limit - 1)).join("")}…` : s;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---- 末尾の読み取り ----

/**
 * 末尾 bytes を読んで文字列で返す。上限より大きい時は、読み始めで切れた 1 行を捨てる。
 * noFollow: true の時は、リンク・通常のファイルでないものを読まずに例外にする（openRegular）。
 */
export function readTail(path, bytes, { noFollow = false } = {}) {
  const fd = noFollow ? openRegular(path) : openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, size - len + got);
      if (n <= 0) break;
      got += n;
    }
    let text = buf.subarray(0, got).toString("utf8");
    if (len < size) { const nl = text.indexOf("\n"); text = nl < 0 ? "" : text.slice(nl + 1); }
    return text;
  } finally { closeSync(fd); }
}

// リンクを辿らずに通常のファイルを開く。lstat で確かめてから開き、開いたものが同じファイル（dev・ino）かを fstat で確かめる。
function openRegular(path) {
  const link = lstatSync(path);
  if (link.isSymbolicLink()) throw new Error("リンクは辿らない");
  if (!link.isFile()) throw new Error("通常のファイルではない");
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== link.dev || st.ino !== link.ino) throw new Error("読む間にファイルが入れ替わった");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

// リンクを辿らずに、limit バイトまでの通常のファイルを丸ごと読む。超える時は読まずに例外にする（読む間に伸びた分も数える）。
function readRegularText(path, limit) {
  const fd = openRegular(path);
  try {
    const size = fstatSync(fd).size;
    if (size > limit) throw new Error(`大きすぎる（上限 ${limit} バイト）`);
    const buf = Buffer.alloc(size + 1);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n <= 0) break;
      got += n;
    }
    if (got > limit) throw new Error(`大きすぎる（上限 ${limit} バイト）`);
    return buf.subarray(0, got).toString("utf8").replace(/^﻿/, "");
  } finally { closeSync(fd); }
}

// ---- 駆動役（主） ----

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v : null);
const num = (v) => (Number.isFinite(v) ? v : null);

/**
 * work/drive/*.json を作業記録ごとに読む（新しい更新の順）。読めないファイルは error を付けて返し、ほかを止めない。
 * work・work/drive がリンクで案件の外を指す時は読まずに空を返す（pathInside が祖先を realpath で確かめる）。
 * 理由は読み取りの集約（project-board-state.mjs の readDriveWaiting）が同じ検査で errors に出す。
 */
export function readDriveActivity(root) {
  let dir;
  try { dir = pathInside(root, "work/drive", "work/drive"); } catch { return []; }
  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { return []; }
  const list = names.map((name) => readDriveRecord(dir, name.slice(0, -".json".length)));
  list.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.session.localeCompare(b.session));
  return list;
}

function readDriveRecord(dir, session) {
  const base = { session, path: `work/drive/${session}.json`, events: `work/drive/${session}.jsonl` };
  let state;
  try {
    state = JSON.parse(readRegularText(join(dir, `${session}.json`), DRIVE_FILE_LIMIT));
    if (!isObject(state)) throw new Error("JSON のオブジェクトではありません");
  } catch (error) {
    return { ...base, status: "unknown", updatedAt: null, error: `読めません: ${maskText(error.message, REASON_LIMIT)}`, lastEvent: lastDriveEvent(join(dir, `${session}.jsonl`)) };
  }
  const status = str(state.status) ?? "unknown";
  const iterations = Array.isArray(state.iterations) ? state.iterations.filter(isObject) : [];
  const taskEntries = isObject(state.tasks) ? Object.entries(state.tasks).filter(([, t]) => isObject(t)) : [];
  const ids = new Set(taskEntries.map(([id]) => id));
  // task ごとの最後の役割（試行の順の最後）。試行ごとの役割の一覧は画面が使わないので返さない（記録の大きさに比例して応答が膨らむ）。
  const lastRoles = new Map();
  for (const it of iterations) {
    if (typeof it.task !== "string") continue;
    ids.add(it.task);
    lastRoles.set(it.task, str(it.role) ?? "unknown");
  }
  const tasks = [...ids].map((id) => {
    const t = isObject(state.tasks?.[id]) ? state.tasks[id] : {};
    return {
      id,
      attempts: num(t.attempts) ?? 0,
      totalAttempts: num(t.totalAttempts) ?? 0,
      lastResult: str(t.lastResult),
      merged: Boolean(t.merged),
      lastRole: lastRoles.get(id) ?? null,
    };
  });
  // 今の task: 動いている間（running）に、終わっていない（done でない）task のうち起動の記録があるもの（並行なら複数）。
  const current = status === "running" ? tasks.filter((t) => t.lastResult !== "done" && lastRoles.has(t.id)).map((t) => t.id) : [];
  const reason = isObject(state.reason) ? { code: str(state.reason.code) ?? "unknown", text: maskText(state.reason.text, REASON_LIMIT) } : null;
  const stops = Array.isArray(state.stops) ? state.stops.filter(isObject).map((s) => ({ ...(typeof s.task === "string" ? { task: s.task } : {}), code: str(s.code) ?? "unknown", text: maskText(s.text, REASON_LIMIT) })) : [];
  return {
    ...base,
    driveId: str(state.id),
    status,
    awaitingHuman: status === "awaiting-human",
    stopped: status === "stopped",
    reason,
    stops,
    provider: str(state.provider),
    startedAt: str(state.startedAt),
    updatedAt: str(state.updatedAt),
    iterations: iterations.length,
    current,
    tasks,
    lastEvent: lastDriveEvent(join(dir, `${session}.jsonl`)),
  };
}

// 出来事の末尾の最後の 1 件（読める行）。出すのは時刻・出来事の名前・task・役割・試行・結果・理由の短い文だけ（argv などは出さない）。
// 末尾 DRIVE_TAIL_BYTES だけを読むので、記録が大きくても読む量は変わらない。リンク・通常のファイルでないものは読まない（null）。
function lastDriveEvent(path) {
  let text;
  try { text = readTail(path, DRIVE_TAIL_BYTES, { noFollow: true }); } catch { return null; }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    if (!isObject(rec)) continue;
    const out = { at: str(rec.at), event: maskText(rec.event ?? "unknown", 40) };
    if (typeof rec.task === "string") out.task = maskText(rec.task, 80);
    if (typeof rec.role === "string") out.role = maskText(rec.role, 40);
    if (Number.isFinite(rec.attempt)) out.attempt = rec.attempt;
    if (typeof rec.status === "string") out.status = maskText(rec.status, 40);
    if (Number.isFinite(rec.exitCode)) out.exitCode = rec.exitCode;
    const reason = isObject(rec.reason) ? rec.reason : null;
    if (reason?.code) out.code = maskText(reason.code, 40);
    else if (typeof rec.code === "string") out.code = maskText(rec.code, 40);
    const detail = reason?.text ?? rec.text ?? rec.error;
    if (typeof detail === "string" && detail.trim()) out.text = maskText(detail, EXCERPT_LIMIT);
    return out;
  }
  return null;
}

// ---- Claude Code の記録（補助） ----

/** Claude Code がプロジェクトの記録の場所に使う名前（root の絶対パスの英数字以外を - にしたもの。例: D:\projects\x → D--projects-x）。 */
export function claudeProjectKey(root) {
  return resolve(root).replace(/[\\/]+$/, "").replace(/[^A-Za-z0-9]/g, "-");
}

export function defaultClaudeProjectsDir(root, home = homedir()) {
  return join(home ?? homedir(), ".claude", "projects", claudeProjectKey(root));
}

/**
 * 記録の場所から、最近更新されたセッションとそのサブエージェントを読む。場所が無い・読めない時は available: false。
 * セッションは { id, updatedAt, state, subagents }、サブエージェントは { id, type, state, updatedAt } だけを返す（画面が使う欄。
 * 記録の文章・説明・読めない理由の抜粋は返さない。読めないセッションは state: "unknown"）。
 */
export function readClaudeActivity(dir, now = Date.now()) {
  const empty = { available: false, sessions: [], running: runningOf([]) };
  if (typeof dir !== "string" || !dir) return empty;
  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")); } catch { return empty; }
  const files = [];
  for (const name of names) {
    try {
      const st = statSync(join(dir, name));
      if (st.isFile() && now - st.mtimeMs <= RECENT_MS) files.push({ name, mtimeMs: st.mtimeMs });
    } catch { /* 消えた・読めない */ }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  const sessions = files.slice(0, MAX_SESSIONS).map(({ name, mtimeMs }) => {
    const id = name.slice(0, -".jsonl".length);
    const updatedAt = new Date(mtimeMs).toISOString();
    try {
      const info = sessionInfo(readTail(join(dir, name), MAIN_TAIL_BYTES));
      const subagents = readSubagents(dir, id, now);
      return { id, updatedAt, state: sessionState({ ...info, mtimeMs }, now, subagents), subagents };
    } catch {
      return { id, updatedAt, state: "unknown", subagents: [] };
    }
  });
  return { available: true, sessions, running: runningOf(sessions) };
}

// 会話の行（type が user / assistant）だけを parse する。会話でない大きな行（api-request など）は飛ばす。
function isConversationLine(line) {
  if (!line || line[0] !== "{") return false;
  if (line.startsWith('{"type":"')) return line.startsWith('{"type":"user"') || line.startsWith('{"type":"assistant"');
  return true;
}

function conversationRecords(text) {
  const out = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!isConversationLine(line)) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec && (rec.type === "user" || rec.type === "assistant")) out.push(rec);
  }
  return out;
}

const blocksOf = (rec) => (Array.isArray(rec?.message?.content) ? rec.message.content : []);

// 末尾から: 最後の会話の行が回答かツール呼出しか、終わっていない裏の実行。文章の中身は読まない（状態の判定に使う構造だけ）。
function sessionInfo(text) {
  const info = { lastKind: "unknown", background: backgroundFrom(text) };
  for (const rec of conversationRecords(text)) {
    if (rec.type === "assistant") info.lastKind = blocksOf(rec).some((b) => b?.type === "tool_use") ? "assistant-tool" : "assistant-text";
    else info.lastKind = "user";
  }
  return info;
}

// 終わっていない裏の実行（toolUseResult.backgroundTaskId で始まり、task-notification・TaskStop で終わる）。構造のキーと時刻だけで決める。
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID_TAG_RE = /<task-id>([^<]{1,200})<\/task-id>/;
const taskIdsIn = (s) => {
  if (Array.isArray(s)) s = s.map((c) => (typeof c === "string" ? c : typeof c?.text === "string" ? c.text : "")).join("\n");
  if (typeof s !== "string") return [];
  s = s.trim();
  if (!s.startsWith("<task-notification>")) return [];
  const m = s.match(TASK_ID_TAG_RE);
  const id = m ? m[1].trim() : "";
  return TASK_ID_RE.test(id) ? [id] : [];
};

function backgroundFrom(text) {
  const started = new Map();
  const ended = new Set();
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line || line[0] !== "{") continue;
    if (!line.includes("backgroundTaskId") && !line.includes("task-notification") && !line.includes('"TaskStop"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!isObject(rec)) continue;
    if (rec.type === "user") {
      const id = isObject(rec.toolUseResult) ? rec.toolUseResult.backgroundTaskId : undefined;
      if (typeof id === "string" && TASK_ID_RE.test(id)) {
        const at = Date.parse(rec.timestamp);
        if (Number.isFinite(at) && !started.has(id)) started.set(id, at);
      }
      if (isObject(rec.origin) && rec.origin.kind === "task-notification") for (const t of taskIdsIn(rec.message?.content)) ended.add(t);
    } else if (rec.type === "queue-operation") {
      if (rec.operation === "enqueue") for (const t of taskIdsIn(rec.content)) ended.add(t);
    } else if (rec.type === "attachment") {
      const a = rec.attachment;
      if (isObject(a) && a.commandMode === "task-notification") for (const t of taskIdsIn(a.prompt)) ended.add(t);
    } else if (rec.type === "assistant") {
      for (const b of blocksOf(rec)) if (b?.type === "tool_use" && b.name === "TaskStop" && typeof b.input?.task_id === "string" && TASK_ID_RE.test(b.input.task_id)) ended.add(b.input.task_id);
    }
  }
  return [...started].filter(([id]) => !ended.has(id)).map(([id, startedAt]) => ({ id, startedAt }));
}

// サブエージェントの終了の印: 末尾の最後の会話の行が toolEndsTurn。
function endedFrom(text) {
  const recs = conversationRecords(text);
  return recs.length > 0 && recs[recs.length - 1].toolEndsTurn === true;
}

function readSubagentMeta(path) {
  let st = null;
  try { st = statSync(path); } catch { /* 無い */ }
  try {
    const m = JSON.parse(readFileSync(path, "utf8"));
    return { type: SUBAGENT_TYPES.includes(m?.agentType) ? m.agentType : "other", finished: m?.finished === true, mtimeMs: st ? st.mtimeMs : null };
  } catch {
    return { type: "other", finished: false, mtimeMs: st ? st.mtimeMs : null }; // 壊れた・書きかけの JSON
  }
}

// <セッション>/subagents/agent-<id>.meta.json と agent-<id>.jsonl。戻り値: [{ id, type, state, updatedAt }]（state は active / ended / stalled / unknown）。
function readSubagents(dir, sid, now) {
  const sub = join(dir, sid, "subagents");
  let names;
  try { names = readdirSync(sub).filter((n) => n.startsWith("agent-") && n.endsWith(".meta.json")); } catch { return []; }
  const list = [];
  for (const n of names) {
    const id = n.slice(0, -".meta.json".length);
    const meta = readSubagentMeta(join(sub, n));
    const jsonl = join(sub, `${id}.jsonl`);
    let st = null;
    try { st = statSync(jsonl); } catch { /* 記録がまだ無い */ }
    let state = "unknown";
    if (st) {
      try {
        const finishedStill = meta.finished && (meta.mtimeMs == null || st.mtimeMs <= meta.mtimeMs + FINISHED_GRACE_MS);
        state = endedFrom(readTail(jsonl, SUBAGENT_TAIL_BYTES)) || finishedStill ? "ended" : now - st.mtimeMs > ENDED_MS ? "stalled" : "active";
      } catch { state = "unknown"; }
    }
    list.push({ id, type: meta.type, state, updatedAt: st ? new Date(st.mtimeMs).toISOString() : null });
  }
  list.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.id.localeCompare(b.id));
  return list.slice(0, MAX_SUBAGENTS);
}

// メインの状態: active（2 分以内の更新か、動作中のサブエージェントがある）・background（裏の実行を待つ）・waiting（回答で終わって返事待ち）・stalled・ended。
function sessionState(s, now, subagents) {
  const idle = now - s.mtimeMs;
  if (idle < ACTIVE_MS) return "active";
  if (subagents.some((a) => a.state === "active")) return "active";
  if ((s.background ?? []).some((b) => now - b.startedAt < BACKGROUND_MAX_MS)) return "background";
  if (s.lastKind === "assistant-text") return "waiting";
  if (idle > ENDED_MS) return "ended";
  return "stalled";
}

// ---- 結び付いていない会話 ----
// board の会話の一覧（Claude Code の記録）と、会話の持ち主の台帳（work-claims.mjs の readClaims の形。呼び手が渡す）に載った Claude Code 以外の
// 会話（Copilot。ハーネスの CLI か hook を通った物）のうち、どの作業記録にも結び付いていない会話で、最後の UNBOUND_MS に動いた物。
// 結び付きは会話の id で見る（Copilot は 2 か所の hook を同じ id で走らせ、どちらの provider の項目が持ってもよい）。
// 返すのは { provider, id（先頭 8 文字）, state, lastSeen } だけ（新しい順、MAX_SESSIONS 件まで）。
export const UNBOUND_MS = 30 * 60 * 1000;
export function unboundConversations(ledger, claude, now = Date.now()) {
  const conversations = isObject(ledger?.conversations) ? Object.values(ledger.conversations).filter(isObject) : [];
  const holds = (c) => typeof c.workSession === "string" && c.workSession && ledger.sessions?.[c.workSession]?.owner === c.key;
  const bound = new Set(conversations.filter(holds).map((c) => c.id));
  const recent = (iso) => { const at = Date.parse(iso ?? ""); return Number.isFinite(at) && now - at <= UNBOUND_MS && at - now <= UNBOUND_MS; };
  const shortId = (id) => String(id).slice(0, 8);
  const list = [];
  const listed = new Set();
  for (const s of Array.isArray(claude?.sessions) ? claude.sessions : []) {
    listed.add(s.id);
    if (!recent(s.updatedAt) || bound.has(s.id)) continue;
    list.push({ provider: "claude", id: shortId(s.id), state: typeof s.state === "string" ? s.state : "unknown", lastSeen: s.updatedAt });
  }
  for (const c of conversations) {
    if (typeof c.id !== "string" || c.provider === "claude" || listed.has(c.id) || bound.has(c.id) || !recent(c.lastSeen)) continue;
    listed.add(c.id);
    list.push({ provider: String(c.provider || "unknown").slice(0, 40), id: shortId(c.id), state: c.state === "responding" ? "responding" : "idle", lastSeen: c.lastSeen });
  }
  return list.sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen))).slice(0, MAX_SESSIONS);
}

// 動作中の数: セッション（active・background）、そのうち裏の実行の数、動作中のサブエージェントの種類ごとの数。
function runningOf(list) {
  const subagents = { investigator: 0, implementer: 0, reviewer: 0, other: 0 };
  for (const s of list) for (const a of s.subagents ?? []) if (a.state === "active") subagents[a.type in subagents ? a.type : "other"] += 1;
  return { sessions: list.filter((s) => s.state === "active" || s.state === "background").length, background: list.filter((s) => s.state === "background").length, subagents };
}
