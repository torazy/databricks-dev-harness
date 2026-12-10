// 駆動役（drive）: session の task を依存順に（touches が交わらない task は上限まで同時に）、worktree を切って implementer を起こし、
// merge から done・片付けまでのうち本線を触る所は 1 本ずつ（reviewer は順番待ちの外の review worktree で動く）。
// 審判（verdict run --task --cwd）に合格した枝だけを依頼の枝へ merge し、本線で審判を回し直してから（--cwd の pass は done・依存の根拠にならない）、
// 独立 reviewer → 受領証 → done と進める。reviewer はファイルを書かず結論を最後の出力に JSON で出し、drive が検査して review JSON に写す。
// 全 task が done になれば局面 F（審判の全件・統合契約）を行い、人の確認待ち（awaiting-human）で止まる。
// 記録は work/drive/<S>.json（状態。drive の間は withFileLock で握る）と work/drive/<S>.jsonl（出来事。追記のみ）。
// 終了コード: 0 = awaiting-human・--once・--dry-run、1 = 止まって人へ（reason.code）、2 = 引数・読み取りの失敗（例外）。
// dependencies.run を注入した時は実 provider を起こさない（試験用）。git は実物を起こす。
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { cleanInline, commandResult, compactTimestamp, exists, parseOptions, pathInside, readJson, redact, repoRelative, sha256, slugify, timestamp, withFileLock, withWaitingLock, writeJson, SESSION_ID } from "./shared.mjs";
import { commandResultAsync } from "./command-async.mjs";
import { detectProvider, launchArgs, launchProfiles } from "./provider-launch.mjs";
import { frozenVerdictArtifacts, readVerdict, runVerdictCommand, runVerdictWithoutRecord, verdictFile } from "./verdict.mjs";
import { taskProofCommand, taskRecords, updateTask } from "./tasks.mjs";
import { assertCopilotAiCredits, captureLoopBudget, loopBudgetRoom, reserveLoopBudget } from "./loop-budget.mjs";
import { copilotJsonl, sanitizedCopilotEvents } from "./copilot-probe.mjs";
import { readGitState } from "./git-state.mjs";
import { checkpointSession } from "./memory.mjs";
import { findSession } from "./session-state.mjs";
import { sessionDesignSet } from "./session-designs.mjs";
import { checkIntegration } from "./integration-contract.mjs";
import { validateUiApproval } from "./ui-contract.mjs";
import { HISTORY_HEADING, QUESTION_LEDGER_HEADING } from "./document-shape.mjs";
import { PARALLEL_REASONS, outsideTouches, parallelReady, parallelVerdict } from "./touches.mjs";
import { isFormat3AcceptanceId } from "./acceptance.mjs";
import { documentFormat } from "./document-format.mjs";
import { createStepRouter, isClearTask, modelMatch, modelsUsed, readEconomySteps } from "./model-routing.mjs";

export const DRIVE_USAGE = "drive --session ID [--provider claude|copilot|vscode] [--max-usd N] [--max-ai-credits N] [--max-iterations N] [--max-wall-minutes N] [--max-parallel N] [--once] [--dry-run]";
export const REASON_CODES = Object.freeze([
  "prerequisite", "nothing-runnable", "provider-missing", "provider-exit", "hook-deny", "frozen-changed", "touches-outside", "verdict-stale",
  "merge-conflict", "retry-limit", "budget-iterations", "budget-wall", "budget-ledger", "design-heading-missing",
  "too-many-artifacts", "post-merge-verdict", "review-unusable", "seal-failed", "reviewer-modified",
  "phase-f-verdict", "phase-f-integration", "vscode-handoff", "dependency-stale", "once", "error",
]);
const MAX_ATTEMPTS = 3; // 同じ task は 2 回まで再試行。3 回目の fail で blocked。
const MAX_REVIEW_ATTEMPTS = 3; // 同じ implementer の試行の中で、出力が使えない reviewer を起こし直す上限。
const MAX_ARTIFACTS = 100;
const OUTSIDE_SHOWN = 20; // touches-outside の文言・出来事に並べる外れたパスの数
const OUTPUT_LIMIT = 10 * 1024 * 1024;
const UNREADABLE_SAMPLE_LINES = 5; // copilot の stdout の読めない行（平文）を証拠に残す行数
const UNREADABLE_SAMPLE_CHARS = 300; // その 1 行あたりの文字数の上限
const WINDOWS_PATH_LIMIT = 259; // MAX_PATH（260）から終端の NUL を除いた長さ。core.longpaths が無い Windows の git はこれを超える path を checkout できない。
// フォルダーは MAX_PATH − 12（8.3 のファイル名の分）未満でないと作れない。ファイルの上限との差（12）で決め、試験で上限を下げた時も同じ差を保つ。
// 実機（git 2.53.0.windows.1・core.longpaths なし）: 親フォルダーの絶対 path 247 文字は通り、248 文字はファイルが 255 文字でも失敗した。
const WINDOWS_FOLDER_MARGIN = 12; // 既定のフォルダーの上限は 259 − 12 = 247
const AC_PATTERN = /\b[A-Z]+(?:-[A-Z]+)*-[A-Z]*\d+\b/g; // verdict.mjs・task-evidence.mjs と同じ抽出
const TERMINAL_TASK = new Set(["done", "cancelled"]);
const OPTION_KEYS = ["session", "provider", "max_usd", "max_ai_credits", "max_iterations", "max_wall_minutes", "max_parallel", "once", "dry_run"];
const DEFAULT_MAX_PARALLEL = 2; // 同時に起こす task の上限の既定
const MAX_PARALLEL_LIMIT = 4;
const LAUNCHES_PER_TASK = 2; // 1 つの task が done までに使う起動の見込み（implementer と reviewer。再試行は数えない）
// 出来事 hold に書く並行の理由。touches の判定（PARALLEL_REASONS）と、同じ AC を書いた task 同士（shared-ac）。
const HOLD_REASONS = Object.freeze([...PARALLEL_REASONS, "shared-ac"]);

// ---- CLI -----------------------------------------------------------------------

/** `node tools/harness.mjs drive ...`。引数の誤りは例外（呼び出し側で終了 2）。 */
export async function runDriveCommand(root, rest = [], dependencies = {}) {
  const options = parseOptions(rest);
  const usage = `使い方: ${DRIVE_USAGE}`;
  if (options._.length) throw new Error(`${usage}（余分な引数: ${options._.join(" ")}）`);
  for (const key of Object.keys(options)) if (key !== "_" && !OPTION_KEYS.includes(key)) throw new Error(`${usage}（--${key.replaceAll("_", "-")} は使えません）`);
  for (const key of OPTION_KEYS) if (Array.isArray(options[key])) throw new Error(`--${key.replaceAll("_", "-")} は 1 つだけ指定してください。`);
  for (const key of ["once", "dry_run"]) if (options[key] !== undefined && options[key] !== true) throw new Error(`--${key.replaceAll("_", "-")} は値を取りません。`);
  for (const key of ["session", "provider", "max_usd", "max_ai_credits", "max_iterations", "max_wall_minutes", "max_parallel"]) {
    if (options[key] === true) throw new Error(`--${key.replaceAll("_", "-")} には値が要ります。${usage}`);
  }
  if (options.session === undefined) throw new Error(usage);
  const result = await runDrive(root, {
    session: options.session, provider: options.provider,
    maxUsd: options.max_usd, maxAiCredits: options.max_ai_credits,
    maxIterations: options.max_iterations, maxWallMinutes: options.max_wall_minutes, maxParallel: options.max_parallel,
    once: options.once === true, dryRun: options.dry_run === true,
  }, dependencies);
  return { ...result, text: JSON.stringify(result.report, null, 2) };
}

// ---- 本体 ----------------------------------------------------------------------

/**
 * 駆動役の本体。戻り値 { exitCode, report }。引数・設定の読み取りの失敗は例外。
 * dependencies: run（provider の起動。既定 commandResultAsync）、detect（provider の検知。既定 detectProvider）、now（壁時計の ms。既定 Date.now）、platform、
 * pathLimit（worktree のファイルの絶対 path の長さの上限。既定 259。親フォルダーの上限はこれ − 12。試験で実際に checkout できる深さに収めるため）。
 */
export async function runDrive(root, options = {}, dependencies = {}) {
  const config = await readJson(join(root, "harness.config.json"));
  const opts = normalizeOptions(options, config.loop ?? {});
  const ctx = {
    root, opts,
    run: dependencies.run ?? commandResultAsync,
    detect: dependencies.detect ?? detectProvider,
    now: dependencies.now ?? Date.now,
    platform: dependencies.platform ?? process.platform,
    pathLimit: dependencies.pathLimit ?? WINDOWS_PATH_LIMIT,
    statePath: pathInside(root, `work/drive/${opts.session}.json`, "drive"),
    eventsPath: pathInside(root, `work/drive/${opts.session}.jsonl`, "drive"),
    // 順番待ち。並行に動く task の間で、1 つずつしか通さない処理。
    // mainline と verdict は 2 回に分けて握る（heldOnMainline）: 1 回目は merge から本線の審判・記録の commit・review-context・
    // review worktree を切るまで、2 回目は reviewer の後の本線の再確認・seal・done・片付けまで。reviewer は順番待ちの外（review worktree）で動く。
    // verdict: 記録する verdict run（局面 F）と、上の 2 回の間（mainline の中で握る）。
    // worktree の審判と回帰、2 回目の本線の再確認は記録しない run なので、記録の順番待ちに頼らない。
    // task: task の遷移と taskProofCommand（work/tasks/.collection を待たない lock のため）。budget: 反復の番号と予算の予約。
    // state・events: 状態ファイルと出来事の書き込み。同じ順番待ちを入れ子にしない（入れ子にすると止まる）。
    serial: { mainline: serialQueue(), verdict: serialQueue(), task: serialQueue(), budget: serialQueue(), state: serialQueue(), events: serialQueue() },
    // 審判の順番待ちを握っている間（1 回目と 2 回目のどちらも）の印。verdictRun が入れ子を検知する（同じ lane の続きにだけ見える）。
    verdictHeld: new AsyncLocalStorage(),
    stops: [],
  };
  if (opts.dryRun) return dryRun(ctx);
  try {
    return await withFileLock(ctx.statePath, () => driveLocked(ctx));
  } catch (error) {
    if (error.message === `Record is locked: ${ctx.statePath}`) {
      return { exitCode: 1, report: { status: "stopped", session: opts.session, reason: { code: "prerequisite", text: `同じ作業記録の drive が動いています（${repoRelative(root, ctx.statePath)}.lock）。終わるのを待つか、残った lock を確かめてください。` } } };
    }
    throw error;
  }
}

function positiveNumber(value, label, { integer = false, max } = {}) {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number <= 0 || (integer && !Number.isInteger(number)) || (max !== undefined && number > max)) {
    throw new Error(`${label} は${integer ? "正の整数" : "正の数"}${max !== undefined ? `（${max} 以下）` : ""}で指定してください: ${value}`);
  }
  return number;
}

function normalizeOptions(options, loop) {
  const session = options.session;
  if (typeof session !== "string" || !SESSION_ID.test(session)) throw new Error(`--session の形式が不正です: ${session}`);
  const provider = options.provider === undefined || options.provider === null || options.provider === "" ? undefined : String(options.provider);
  const optional = (value, label) => value === undefined || value === null ? null : positiveNumber(value, label);
  const maxAiCredits = optional(options.maxAiCredits, "--max-ai-credits");
  // Copilot CLI の最小値（30）の検査は copilot の時だけ。--provider copilot ならここで、それ以外は provider が決まる前提検査で見る。
  if (provider === "copilot" && maxAiCredits !== null) assertCopilotAiCredits(maxAiCredits);
  return {
    session, provider,
    maxUsd: optional(options.maxUsd, "--max-usd"),
    maxAiCredits,
    maxIterations: positiveNumber(options.maxIterations ?? loop.maxIterations ?? 8, "--max-iterations", { integer: true, max: 32 }),
    maxWallMinutes: positiveNumber(options.maxWallMinutes ?? loop.maxWallMinutes ?? 120, "--max-wall-minutes", { max: 1440 }),
    maxProcessMinutes: positiveNumber(loop.maxProcessMinutes ?? 30, "loop.maxProcessMinutes", { max: 240 }),
    // --once は 1 本だけ（task を 1 つ done にして止まる）。
    maxParallel: Math.min(options.once === true ? 1 : MAX_PARALLEL_LIMIT, positiveNumber(options.maxParallel ?? DEFAULT_MAX_PARALLEL, "--max-parallel", { integer: true, max: MAX_PARALLEL_LIMIT })),
    once: options.once === true,
    dryRun: options.dryRun === true,
  };
}

async function driveLocked(ctx) {
  const { root, opts } = ctx;
  ctx.startMs = ctx.now();
  ctx.previous = await readPrevious(ctx);
  // 前の drive までに implementer を起こした task（モデルの段の 1 回目の判定）と、主モデルが要求と違う・読めない起動の数。
  ctx.priorLaunches = await priorLaunches(ctx, ctx.previous);
  ctx.modelWarnings = { mismatch: 0, unknown: 0 };
  const now = timestamp();
  ctx.state = {
    schemaVersion: 1, session: opts.session, id: `drive-${compactTimestamp()}`, provider: null, status: "running", reason: null, branch: null,
    budgets: {
      maxIterations: opts.maxIterations, maxWallMinutes: opts.maxWallMinutes, maxProcessMinutes: opts.maxProcessMinutes, maxParallel: opts.maxParallel,
      ...(opts.maxUsd !== null ? { maxUsd: opts.maxUsd } : {}), ...(opts.maxAiCredits !== null ? { maxAiCredits: opts.maxAiCredits } : {}),
    },
    budgetBinding: null, startedAt: now, updatedAt: now, iterations: [], tasks: carriedTasks(ctx.previous),
  };
  await save(ctx);
  await event(ctx, "start", { driveId: ctx.state.id, budgets: ctx.state.budgets, once: opts.once });
  try {
    const pre = await prerequisites(ctx, { dryRun: false });
    if (!pre.ok) {
      await event(ctx, "prerequisite", { ok: false, code: pre.code, text: pre.text });
      return stop(ctx, pre.code, pre.text, { commit: false });
    }
    await event(ctx, "prerequisite", { ok: true, provider: ctx.provider, source: ctx.providerSource, branch: ctx.state.branch });
    const routing = await modelRouting(ctx);
    if (routing.error) {
      await event(ctx, "model-routing", { ok: false, error: routing.error });
      return stop(ctx, "prerequisite", routing.error, { commit: false });
    }
    ctx.routing = routing.router;
    if (routing.router.steps.length) await event(ctx, "model-routing", { ok: true, provider: ctx.provider, steps: routing.router.steps });
    return await driveLanes(ctx);
  } catch (error) {
    // 想定外の失敗（git・記録の読み書き）。状態を残してから例外を返す（CLI は終了 2）。
    // 他の lane が積んだ停止（task は blocked 済みのことがある）も状態の stops に残す。理由は error。
    try {
      ctx.state.status = "stopped";
      ctx.state.reason = { code: "error", text: cleanInline(redact(error.message)).slice(0, 2000) || "不明な失敗" };
      if (ctx.stops.length) ctx.state.stops = stopsRecord(ctx.stops);
      await save(ctx);
      await event(ctx, "stop", { reason: ctx.state.reason });
    } catch { /* 元の失敗を優先する */ }
    throw error;
  }
}

/**
 * task を起こして終わりを待つ本体。上限（budgets.maxParallel）まで、動いている task の全部と並行にしてよい task を起こす。
 * 1 つの task の流れ（driveTask）を「lane」と呼ぶ。lane は止まっても drive を終えず、停止を ctx.stops に積む（stopTask）。
 * どれかの lane が止まる（か例外を出す）と新しい task を起こさず、動いている lane が全部終わってから、最初の停止の理由で 1 回だけ止まる。
 * 止まったかは、終わった lane の結果だけでなく ctx.stops（他の lane が積んだ停止）でも見て、選び直しの await の後と各 task を起こす直前に見直す。
 * 例外（lane の中でも、選び直しの途中でも）は他の lane が終わるのを待ってから返す（呼び出し側の catch が状態に error と積んだ停止を残す）。
 * 上限 1 では今までの直列と同じ順番・結果。
 */
async function driveLanes(ctx) {
  const { root, opts } = ctx;
  const lanes = new Map(); // task ID → Promise<{ id, stopped?, error? }>（拒否しない）
  const holds = new Set(); // 書いた hold（同じ理由は 1 回だけ）
  const laneStarts = new Map(); // task ID → lane を起こした時の state.iterations.length（その lane がまだ使う起動の見込みに使う）
  let alone = false; // 1 本だけで走る task（再開・touches の宣言が欠ける・判定できない）が動いている
  let stopping = false;
  let failure = null;
  let onceTask = null;
  const halted = () => stopping || failure !== null || ctx.stops.length > 0;
  for (;;) {
    if (!halted() && !alone && lanes.size < opts.maxParallel) {
      try {
        const records = await taskRecords(root);
        const picked = selectTasks(records, opts.session, { running: [...lanes.keys()], limit: opts.maxParallel, format3: ctx.format3 });
        for (const hold of picked.holds.filter((item) => HOLD_REASONS.includes(item.reason))) {
          const key = JSON.stringify([hold.task, hold.reason, hold.with, hold.owner ?? null, hold.values]);
          if (holds.has(key)) continue;
          holds.add(key);
          await event(ctx, "hold", hold);
        }
        for (const task of picked.start) {
          if (halted()) break;
          // 動いている lane があれば、起動の見込み（反復の上限と台帳の残り）に、動いている lane がまだ使う分とこの task の分が入るかを見る。
          // 入らなければ起こさず hold（reason budget）を 1 回だけ書く。動いている lane が無ければ今までどおり必ず起こす（尽きれば予約で止まる）。
          if (lanes.size) {
            const room = await laneRoom(ctx, laneStarts);
            if (room.room === null || room.room - room.reserved < LAUNCHES_PER_TASK) {
              const key = JSON.stringify([task.id, "budget"]);
              if (!holds.has(key)) {
                holds.add(key);
                await event(ctx, "hold", { task: task.id, reason: "budget", room: room.room, needed: LAUNCHES_PER_TASK, reserved: room.reserved, ...(room.error ? { error: room.error } : {}) });
              }
              continue;
            }
          }
          // 起こす直前に見直す（上の await の間に他の lane が止まったかもしれない）。select の出来事は lane の出来事より先に並ぶよう、
          // await せずに順番待ちへ入れてから lane を起こす（見直しから起こすまでの間に await を挟まない）。
          if (halted()) break;
          const selected = event(ctx, "select", { task: task.id, status: task.status, concurrent: [...lanes.keys()] });
          laneStarts.set(task.id, ctx.state.iterations.length);
          lanes.set(task.id, driveTask(ctx, task).then((stopped) => ({ id: task.id, stopped: Boolean(stopped) }), (error) => ({ id: task.id, error })));
          if (picked.alone) alone = true;
          await selected;
        }
        if (!lanes.size && !halted()) {
          const mine = records.filter((record) => record.session === opts.session);
          if (mine.length && mine.every((record) => TERMINAL_TASK.has(record.status))) return await phaseF(ctx, mine);
          const waiting = mine.filter((record) => !TERMINAL_TASK.has(record.status)).map((record) => `${record.id}（${record.status}）`);
          return await stop(ctx, "nothing-runnable", `進められる task がありません。blocked か依存待ち: ${waiting.join(", ") || "なし"}`);
        }
      } catch (error) {
        // 選び直しの途中の失敗。動いている lane を置き去りにしない（lane が終わるのを待ってから throw する）。
        failure ??= error;
        stopping = true;
      }
    }
    if (!lanes.size) break;
    const finished = await Promise.race(lanes.values());
    lanes.delete(finished.id);
    laneStarts.delete(finished.id);
    if (!lanes.size) alone = false;
    if (finished.error) { failure ??= finished.error; stopping = true; }
    else if (finished.stopped) stopping = true;
    else if (opts.once) { onceTask = finished.id; stopping = true; }
  }
  if (failure) throw failure;
  if (ctx.stops.length) return finishStops(ctx);
  return stop(ctx, "once", `--once: task ${onceTask} を done にしたので止まります。`);
}

/**
 * implementer のモデルの段（案件の設定 product.config.json の models.economy.<provider>）を読み、drive の中の段の選び方を作る。
 * 役割定義の implementer が model-class: economy でなければ、設定があっても段を使わない（継承）。
 * 戻り値 { router } か { error }（設定の誤り。黙って継承にせず、前提で止める）。
 */
async function modelRouting(ctx) {
  let steps;
  try { steps = await readEconomySteps(ctx.root, ctx.provider); } catch (error) {
    return { error: `${cleanInline(error.message).slice(0, 1000)}。product.config.json の models.economy を直してから起こし直してください。` };
  }
  let modelClass = "inherit";
  try { modelClass = launchProfiles().implementer.modelClass; } catch { /* 正本を読めなければ起動の組み立てで止まる */ }
  return { router: createStepRouter(modelClass === "economy" ? steps : []) };
}

/** 1 つずつ通す順番待ち。戻り値の関数に渡した処理は、前に渡した処理が終わって（失敗しても）から始まる。 */
function serialQueue() {
  let tail = Promise.resolve();
  return (action) => {
    const result = tail.then(() => action());
    tail = result.catch(() => {});
    return result;
  };
}

async function readPrevious(ctx) {
  try { return (await exists(ctx.statePath)) ? JSON.parse(await readFile(ctx.statePath, "utf8")) : null; } catch { return null; }
}

/**
 * drive をまたいで残る記録から、implementer を過去に 1 回でも起こした task を集める（モデルの段の「1 回目」の判定に使う）。
 * 出来事（work/drive/<S>.jsonl）の implementer の launch・exit と、前回の状態の totalAttempts を見る。
 * 戻り値 Map<task, { step }>。step はその task の最初の implementer の exit の段（1 から。継承・読めなければ null）。
 */
async function priorLaunches(ctx, previous) {
  const prior = new Map();
  let text = "";
  try { text = await readFile(ctx.eventsPath, "utf8"); } catch { text = ""; }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== "object" || entry.role !== "implementer" || typeof entry.task !== "string" || !entry.task) continue;
    if (entry.event !== "launch" && entry.event !== "exit") continue;
    if (!prior.has(entry.task)) prior.set(entry.task, { step: null, exited: false });
    const record = prior.get(entry.task);
    if (entry.event === "exit" && !record.exited) {
      record.exited = true;
      record.step = Number.isInteger(entry.step) && entry.step >= 1 ? entry.step : null;
    }
  }
  for (const [id, old] of Object.entries(previous?.tasks ?? {})) {
    if (old && Number.isInteger(old.totalAttempts) && old.totalAttempts > 0 && !prior.has(id)) prior.set(id, { step: null, exited: false });
  }
  return new Map([...prior].map(([id, record]) => [id, Object.freeze({ step: record.step })]));
}

const SHA = /^[a-f0-9]{40,64}$/;

/**
 * 前回の状態の tasks[<id>] から、再開に使う欄（totalAttempts・merged・artifacts・reviewRound）を新しい状態へ写す。
 * 前提検査の前に写すので、前提検査で止まっても消えない。attempts（この起動の implementer の回数）は 0 から数える。
 */
function carriedTasks(previous) {
  const tasks = {};
  for (const [id, old] of Object.entries(previous?.tasks ?? {})) {
    if (!old || typeof old !== "object" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) continue;
    const entry = { attempts: 0, totalAttempts: Number.isInteger(old.totalAttempts) && old.totalAttempts >= 0 ? old.totalAttempts : 0, branch: branchOf(id), worktree: worktreeOf(id), lastResult: null };
    const merged = old.merged;
    if (merged && SHA.test(merged.head ?? "") && ["ff", "squash"].includes(merged.mode) && Number.isInteger(merged.attempt) && merged.attempt >= 1) entry.merged = { head: merged.head, mode: merged.mode, attempt: merged.attempt };
    if (Array.isArray(old.artifacts)) entry.artifacts = [...new Set(old.artifacts.filter((path) => typeof path === "string" && path && !path.startsWith("work/")))].sort();
    if (Number.isInteger(old.reviewRound) && old.reviewRound >= 0) entry.reviewRound = old.reviewRound;
    tasks[id] = entry;
  }
  return tasks;
}

// ---- 前提検査 -------------------------------------------------------------------

function failed(text, code = "prerequisite") { return { ok: false, code, text }; }

// 組を持つ作業記録の task の受入条件と、task の機能（architecture: の FN-NN）に結ぶ要求の受入条件の食い違い（task ごとの文）。
export async function functionAcceptanceMismatch(root, tasks, format3) {
  if (!tasks.length) return [];
  const { functionRequirementsOf } = await import("./design-documents.mjs");
  let functions;
  try { functions = await functionRequirementsOf(root); } catch (error) { return [`要件の正本の組を読めません（${cleanInline(error.message)}）`]; }
  const result = [];
  for (const task of tasks) {
    const fn = /^(FN-\d+)(?:-|\.md$)/.exec(String(task.architecture ?? "").split("/").pop() ?? "")?.[1];
    const allowed = new Set(functions[fn]?.acceptance ?? []);
    const outside = acIds(task, format3).filter((id) => !allowed.has(id));
    if (!fn) result.push(`${task.id}（architecture: ${task.architecture} が機能の文書 FN-NN-<題>.md ではありません）`);
    else if (outside.length) result.push(`${task.id}（${fn} に結ぶ要求の受入条件に無い: ${outside.join(", ")}）`);
  }
  return result;
}

async function prerequisites(ctx, { dryRun }) {
  const { root, opts } = ctx;
  const S = opts.session;
  let session;
  try { session = await findSession(root, S); } catch { return failed(`作業記録がありません: work/sessions/${S}.md`); }
  if (session.id !== S) return failed(`作業記録の id が一致しません: ${S}`);
  if (session.status !== "active") return failed(`作業記録が active ではありません（${session.status}）。`);
  if (session.gate_status === "pending") return failed(`人の判断（${session.gate}）が保留中です。先に判断を得てください。`);
  // provider。不正な --provider は引数の誤り（例外）。見つからなければ provider-missing。
  let detected;
  try { detected = ctx.detect({ provider: opts.provider, sessionProvider: session.provider, env: process.env, platform: ctx.platform }); }
  catch (error) {
    if (error.code === "provider-missing") return failed(error.message, "provider-missing");
    throw error;
  }
  if (detected.provider === "claude" && opts.maxUsd === null) throw new Error("claude で起こす時は --max-usd が必須です（provider 1 起動あたりの費用の上限）。");
  // Copilot CLI は --max-ai-credits が 30 未満だと終了 126 になるので、起こす前に止める。claude はこの値を使わないので見ない。
  if (detected.provider === "copilot" && opts.maxAiCredits !== null) assertCopilotAiCredits(opts.maxAiCredits);
  ctx.provider = detected.provider;
  ctx.executable = detected.executable;
  ctx.providerSource = detected.source;
  if (ctx.state) ctx.state.provider = detected.provider;
  // 承認（product-intent・ui-mock・verdict-contract）
  const intent = await readApproval(root, S, "product-intent");
  if (!intent || intent.decision !== "approved" || intent.gate !== "product-intent") return failed(`作るものの決定（product-intent）が承認されていません: work/approvals/${S}/product-intent.json`);
  const uiPath = `work/approvals/${S}/ui-mock.json`;
  if (await exists(pathInside(root, uiPath))) {
    try { await validateUiApproval(root, await readJson(pathInside(root, uiPath)), { sessionId: S }); }
    catch (error) { return failed(`画面の承認（ui-mock）が有効ではありません: ${uiPath}（${cleanInline(error.message)}）`); }
  } else if (session.gate === "ui-mock" && session.gate_status === "approved") {
    return failed("作業記録は ui-mock を承認済みとしていますが、受領証がありません。画面を見直して承認し直してください。");
  }
  let status;
  try { status = (await runVerdictCommand(root, "status", ["--session", S])).report; }
  catch (error) { return failed(`審判の記録を読めません: ${cleanInline(error.message)}`); }
  if (status.status === "missing") return failed(`審判の記録がありません: ${verdictFile(S)}`);
  if (!status.approved) return failed(`審判の契約（verdict-contract）が承認されていません: work/approvals/${S}/verdict-contract.json`);
  if (status.stale) return failed(`審判が古くなっています（stale）: ${status.reason ?? "要件か固定したファイルが変わりました"}`);
  // git。work/ は駆動役が記録として commit するので、未 commit の数は work/ の外だけを数える。
  const git = readGitState(root);
  if (git.git !== "available" || !git.repository) return failed("Git の作業ツリーの中で実行してください。");
  if (!git.hasCommits || !git.head) return failed("commit が 1 つもありません。");
  if (git.detached || !git.branch) return failed("detached HEAD です。依頼の枝（feature/...）に切り替えてください。");
  if (["main", "master"].includes(git.branch.toLowerCase())) return failed(`依頼の枝で実行してください（今は ${git.branch}）。main / master では動きません。`);
  const outside = git.uncommitted.total - git.uncommitted.work;
  if (outside > 0) return failed(`work/ の外に未 commit のファイルが ${outside} 件あります。commit してから実行してください。`);
  if (ctx.state) ctx.state.branch = git.branch;
  ctx.branch = git.branch;
  // task
  let records;
  try { records = await taskRecords(root); } catch (error) { return failed(`task を読めません: ${cleanInline(error.message)}`); }
  const mine = records.filter((record) => record.session === S);
  if (!mine.length) return failed(`この作業記録の task がありません（task create --session ${S}）。`);
  const verdict = await readVerdict(root, S);
  // 審判の要件が形 3 なら、done_when の受入 ID は `AC-` で始まる語だけ（要求 REQ などは拾わない）。読めない要件は形 3 と数えない。
  ctx.format3 = await requirementIsFormat3(root, verdict?.requirement);
  const items = new Set((verdict?.items ?? []).map((item) => item.ac));
  for (const task of mine.filter((record) => !TERMINAL_TASK.has(record.status))) {
    const ids = acIds(task, ctx.format3);
    if (!ids.length || ids.some((id) => !items.has(id))) return failed(`task ${task.id} の done_when に審判の受入条件がありません（または審判に無い AC）: ${task.done_when}`);
  }
  // 設計の文書の組（designs:）を持つ作業記録は、設計書の見出しを求めず、task の受入条件が task の機能に結ぶ要求の受入条件であることを
  // 結び付きの正本（要求の文書の 機能 の欄、旧い組は 21 の要求の列）から確かめる。
  let designSet;
  try { designSet = sessionDesignSet(session); } catch (error) { return failed(cleanInline(error.message)); }
  ctx.designSet = designSet;
  if (designSet.perId) {
    const mismatch = await functionAcceptanceMismatch(root, mine.filter((record) => !TERMINAL_TASK.has(record.status)), ctx.format3);
    if (mismatch.length) return failed(`task の受入条件が、task の機能に結ぶ要求（要求の文書の 機能 の欄）の受入条件にありません: ${mismatch.join("、")}。task の architecture: の機能の文書か done_when の受入条件を直すか、要求の文書の 機能 の欄で結んで要件の承認を取り直してください。`);
  }
  // 設計書の見出し。merge の後に分かると merge 済みで止まるので、終わっていない全 task を起動の前に見る（人が 1 回で全部直せる）。
  const missing = [];
  for (const task of designSet.perId ? [] : mine.filter((record) => !TERMINAL_TASK.has(record.status))) {
    let text = null;
    try { text = await readFile(pathInside(root, task.architecture), "utf8"); } catch { text = null; }
    const ids = acIds(task, ctx.format3);
    if (text === null) missing.push(`${task.id}（${ids.join(", ")}。設計書 ${task.architecture} を読めません）`);
    else if (!designHeadings(text, [task.id, ...ids]).length) missing.push(`${task.id}（${ids.join(", ")}。設計書 ${task.architecture}）`);
  }
  if (missing.length) return failed(`設計書に task ID か AC を本文に含む見出しがありません: ${missing.join("、")}。設計書の節に task ID か AC を書いてください。`, "design-heading-missing");
  // 残った worktree・枝。人が片付ける（--force・-D で消さない）。
  for (const task of mine.filter((record) => !TERMINAL_TASK.has(record.status))) {
    if (await exists(join(root, worktreeOf(task.id)))) return failed(`前回の worktree が残っています: ${worktreeOf(task.id)}。中身を確かめ、片付けてから打ち直してください（${cleanupSteps(task.id, git.branch)}）。`);
    if (gitRun(root, ["rev-parse", "--verify", "-q", `refs/heads/${branchOf(task.id)}`], { allowFail: true }).ok) return failed(`前回の枝が残っています: ${branchOf(task.id)}。中身を確かめ、片付けてから打ち直してください（${cleanupSteps(task.id, git.branch)}）。`);
  }
  // reviewer の作業場所。drive が切った detached の worktree で、本線の枝は持たない。done の道で消せなかったものも拾うため、
  // 終わった task（done・cancelled）を含む全 task を見る。
  for (const task of mine) {
    if (await exists(join(root, reviewWorktreeOf(task.id)))) return failed(`前回の review worktree が残っています: ${reviewWorktreeOf(task.id)}。中身（reviewer が書いたもの）を確かめ、片付けてから打ち直してください（${reviewCleanupSteps(task.id)}）。`);
  }
  if (dryRun && await exists(`${ctx.statePath}.lock`)) return failed(`同じ作業記録の drive が動いています（${repoRelative(root, ctx.statePath)}.lock）。`);
  // 予算。dry-run は台帳を作らない。
  if (!dryRun && ctx.provider !== "vscode") {
    try { ctx.state.budgetBinding = await captureLoopBudget(root, budgetState(ctx)); }
    catch (error) { return failed(`予算の方針・台帳を確かめられません: ${cleanInline(error.message)}`); }
  }
  return { ok: true, records };
}

async function readApproval(root, session, gate) {
  const path = pathInside(root, `work/approvals/${session}/${gate}.json`);
  if (!(await exists(path))) return null;
  try { const value = JSON.parse(await readFile(path, "utf8")); return value && typeof value === "object" && value.sessionId === session ? value : null; }
  catch { return null; }
}

// ---- 選択 ---------------------------------------------------------------------

/** 前回の drive が running / verifying のまま残した task を先に、次に planned / ready で依存が全部 done のものを ID 順に 1 つ。 */
export function selectTask(records, session) {
  return selectTasks(records, session).start[0] ?? null;
}

/**
 * 次に起こす task の組。running は今動いている task の ID、limit は同時数の上限。
 * 前回の drive が running / verifying のまま残した task（再開）は、動いている task が無い時に 1 本だけで起こす。
 * それが無ければ、依存が全部 done の planned / ready を ID 順に見て、動いている task と先に選んだ task の全部と並行にしてよいもの（parallelVerdict）を上限まで選ぶ。
 * 動いている task が無い時の最初の 1 つは必ず選び、それが並行にできない形（touches の宣言が欠ける・判定できない・done 済みの task と AC を共有する）なら、
 * それ 1 本だけにする（alone）。done 済みの task と AC を共有する task は、動いている task があれば hold（shared-ac、with は done 済みの task）。
 * 戻り値 { start: [task], holds: [{ task, reason, with?, owner?, values? }], alone }。
 * holds の reason は parallelVerdict の理由（undeclared・undecidable・depends・overlap）か、shared-ac（同じ AC を done_when に書いた task）、
 * resume（再開の task は 1 本だけ）・alone（1 本だけで走る task を選んだ）・limit（上限）。
 * format3（審判の要件が形 3）の時、shared-ac で比べる受入 ID は `AC-` で始まる語だけ（同じ要求 REQ を書いた task 同士は止めない）。
 */
export function selectTasks(records, session, { running = [], limit = 1, format3 = false } = {}) {
  const mine = records.filter((record) => record.session === session).sort((a, b) => a.id.localeCompare(b.id));
  const runningIds = new Set(running);
  const byId = new Map(records.map((record) => [record.id, record]));
  const active = running.map((id) => byId.get(id)).filter(Boolean);
  const resumed = mine.filter((record) => ["running", "verifying"].includes(record.status) && !runningIds.has(record.id));
  if (resumed.length) {
    if (running.length) return { start: [], holds: resumed.map((record) => ({ task: record.id, reason: "resume" })), alone: false };
    return { start: [resumed[0]], holds: resumed.slice(1).map((record) => ({ task: record.id, reason: "resume" })), alone: true };
  }
  const candidates = mine.filter((record) => ["planned", "ready"].includes(record.status) && !runningIds.has(record.id) && (record.depends_on ?? []).every((id) => byId.get(id)?.status === "done"));
  const start = [];
  const holds = [];
  let alone = false;
  // done 済みの task と AC を共有する task は 1 本だけで走る。その task の本線の審判は done 済みの task の AC も記録付きで回すので、
  // 他の task の受領証が結ぶ digest を変えうる（逆に他の task の本線の審判がその AC を回すと、この task の digest が変わる）。
  const done = mine.filter((record) => record.status === "done");
  const sharedWithDone = (task) => done.map((other) => sharedAcVerdict(task, other, format3)).find((verdict) => !verdict.ok) ?? null;
  for (const task of candidates) {
    const group = [...active, ...start];
    const shared = sharedWithDone(task);
    if (!group.length) {
      start.push(task);
      alone = Boolean(shared) || !parallelReady(task).ok;
      continue;
    }
    if (alone) { holds.push({ task: task.id, reason: "alone", with: start[0].id }); continue; }
    if (shared) {
      const { ok, ...reason } = shared;
      holds.push({ task: task.id, ...reason });
      continue;
    }
    if (group.length >= limit) { holds.push({ task: task.id, reason: "limit" }); continue; }
    const blocked = group.map((other) => {
      const verdict = parallelVerdict(task, other, records);
      return verdict.ok ? sharedAcVerdict(task, other, format3) : verdict;
    }).find((verdict) => !verdict.ok);
    if (blocked) {
      const { ok, ...reason } = blocked;
      holds.push({ task: task.id, ...reason });
      continue;
    }
    start.push(task);
  }
  return { start, holds, alone };
}

/**
 * 同じ AC ID を done_when に書いた task 同士は並行にしない。後の task の本線の審判がその AC の result を書くと、
 * 先の task の受領証が結ぶ task 単位の digest が変わり、seal が通らないため。戻り値 { ok } か { ok: false, reason: "shared-ac", with, values }。
 */
function sharedAcVerdict(task, other, format3 = false) {
  const mine = new Set(acIds(task, format3));
  const shared = acIds(other, format3).filter((id) => mine.has(id)).sort();
  return shared.length ? { ok: false, reason: "shared-ac", with: other.id, values: shared } : { ok: true };
}

// done_when の受入 ID。format3（審判の要件が形 3）の時は `AC-` で始まる語だけ（acceptance.mjs の taskAcceptanceIds と同じ判定）。
function acIds(task, format3 = false) {
  const ids = [...new Set(String(task.done_when ?? "").match(AC_PATTERN) || [])];
  return format3 ? ids.filter(isFormat3AcceptanceId) : ids;
}
async function requirementIsFormat3(root, requirement) {
  if (typeof requirement !== "string" || !requirement) return false;
  try { return documentFormat(await readFile(pathInside(root, requirement), "utf8")) === 3; } catch { return false; }
}
function worktreeOf(id) { return `tmp/worktrees/${id}`; }
function reviewWorktreeOf(id) { return `${worktreeOf(id)}.review`; } // reviewer の作業場所
function reviewCleanupSteps(id) { return `片付け: git worktree remove ${reviewWorktreeOf(id)}。reviewer が書いた変更で拒まれたら、git -C ${reviewWorktreeOf(id)} status で中身を確かめてから消す`; }
function branchOf(id) { return `drive/${id}`; }

/**
 * 残った worktree と drive/ の枝の片付けの手順。強制削除（branch -D・worktree remove --force）は案内しない。
 * -d が拒むのは、依頼の枝に入っていない実装が枝に残っている時だけ（drive は枝を work/ を含まない形に整えるので、正味 0 の枝は -d で消える）。
 */
export function cleanupSteps(id, requestBranch) {
  const branch = branchOf(id);
  const base = requestBranch || "<依頼の枝>";
  return `片付け: git worktree remove ${worktreeOf(id)} → git branch -d ${branch}。-d が拒んだら依頼の枝に入っていない実装が残っているので git log ${base}..${branch} で中身を確かめ、残すなら git branch -m ${branch} keep/${id}（捨てるかは人が決める）`;
}

/**
 * worktree に置いた時に Windows（core.longpaths なし）で checkout できない path を返す。
 * 長さは `resolve(root, worktree, path)`（ファイル）と、その `dirname`（親フォルダー）の UTF-16 の長さ。
 * ファイルは limit（既定 259）、親フォルダーは limit − 12（既定 247）を超えると問題。
 * 戻り値 [{ path, length, folderLength, over: [{ kind: "file" | "folder", length, limit }] }]。path は木の中の相対 path（`/` 区切り）、
 * length はファイルの絶対 path の長さ、over は超えたもの（両方のこともある）。上限を超えた幅の大きい順（同じなら length の長い順、path 順）。
 */
export function longPathProblems({ root, worktree, paths, limit = WINDOWS_PATH_LIMIT }) {
  const folderLimit = limit - WINDOWS_FOLDER_MARGIN;
  const excess = (problem) => Math.max(...problem.over.map((item) => item.length - item.limit));
  return paths
    .flatMap((path) => {
      const absolute = resolve(root, worktree, path);
      const length = absolute.length;
      const folderLength = dirname(absolute).length;
      const over = [
        ...(length > limit ? [{ kind: "file", length, limit }] : []),
        ...(folderLength > folderLimit ? [{ kind: "folder", length: folderLength, limit: folderLimit }] : []),
      ];
      return over.length ? [{ path, length, folderLength, over }] : [];
    })
    .sort((a, b) => excess(b) - excess(a) || b.length - a.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** longPathProblems の 1 件を停止の文の言葉にする。 */
function describeOver(problem) {
  return problem.over.map((item) => item.kind === "file"
    ? `ファイルの絶対 path で ${item.length} 文字、上限 ${item.limit}`
    : `親フォルダーの絶対 path で ${item.length} 文字、上限 ${item.limit}`).join("。");
}

/**
 * Windows で core.longpaths が true でない時だけ、依頼の枝の木を worktree（`tmp/worktrees/<TASK>`）に置いた path の長さを調べる。
 * 問題があれば停止の文、無ければ null。drive の本番（worktree を作る直前）と --dry-run の両方で使う。
 */
function worktreePathProblem(ctx, worktree) {
  if (ctx.platform !== "win32") return null;
  const longpaths = gitRun(ctx.root, ["config", "--bool", "--get", "core.longpaths"], { allowFail: true });
  if (longpaths.ok && longpaths.stdout.trim() === "true") return null;
  const paths = gitRun(ctx.root, ["ls-tree", "-r", "--name-only", "-z", ctx.branch]).stdout.split("\0").filter(Boolean);
  const limit = ctx.pathLimit;
  const problems = longPathProblems({ root: ctx.root, worktree, paths, limit });
  if (!problems.length) return null;
  const [worst] = problems;
  const files = problems.filter((problem) => problem.over.some((item) => item.kind === "file")).length;
  const folders = problems.filter((problem) => problem.over.some((item) => item.kind === "folder")).length;
  return `${worktree} に checkout すると Windows の上限（ファイルの絶対 path ${limit} 文字・親フォルダーの絶対 path ${limit - WINDOWS_FOLDER_MARGIN} 文字）を超える path が ${problems.length} 件（ファイルが長すぎる ${files} 件・親フォルダーが長すぎる ${folders} 件）あり、Windows の git が worktree を作れません（core.longpaths が無効）。最も超えたもの: ${worst.path}（${describeOver(worst)}）。worktree は作っていません。直し方: 案件をもっと浅いフォルダーに置く、その path を短くする、または git config core.longpaths true。`;
}

// ---- 1 task の流れ ------------------------------------------------------------

async function driveTask(ctx, task) {
  const { root } = ctx;
  const id = task.id;
  // 前回の状態から写した欄（carriedTasks）があればそれを使う。
  const entry = ctx.state.tasks[id] ??= { attempts: 0, totalAttempts: 0, branch: branchOf(id), worktree: worktreeOf(id), lastResult: null };
  // 再開: 前回 merge 済みで止まり、その merge が今の HEAD の祖先なら implementer と merge を飛ばす。
  // 祖先でなければ（人が履歴を戻した）merge の記録と積み上げた成果物を捨てて implementer から。
  let resuming = false;
  if (entry.merged) {
    if (gitRun(root, ["merge-base", "--is-ancestor", entry.merged.head, "HEAD"], { allowFail: true }).ok) resuming = true;
    else {
      await event(ctx, "resume", { task: id, ok: false, head: entry.merged.head, reason: "前回の merge が今の HEAD の祖先にない" });
      delete entry.merged;
      delete entry.artifacts;
    }
  }
  try {
    if (task.status === "planned") await transition(ctx, id, "ready", "駆動役が選択");
    if (task.status !== "running") await transition(ctx, id, "running", resuming ? "駆動役が merge 済みの実装の本線の審判と独立レビューから再開する" : task.status === "verifying" ? "駆動役が前回の確認の途中から実装をやり直す" : "駆動役が実装を開始");
  } catch (error) {
    if (error?.code === "dependency-stale") return stopTask(ctx, "dependency-stale", `task ${id} を running にできません（依存先の検査）: ${cleanInline(error.message)}`, { task: id });
    return stopTask(ctx, "nothing-runnable", `task ${id} を running にできません: ${cleanInline(error.message)}`, { task: id });
  }
  if (resuming) await event(ctx, "resume", { task: id, ok: true, head: entry.merged.head, attempt: entry.merged.attempt, artifacts: entry.artifacts ?? [] });
  await save(ctx);
  // base: worktree の基点（凍結の検査の差分の起点）。doneAtBase: worktree を切った時に done だった task（worktree の回帰の対象）。
  const loop = { feedback: null, fresh: true, base: null, doneAtBase: [] };
  for (;;) {
    let attempt = null;
    if (!resuming) {
      const implemented = await implementAndJudge(ctx, task, entry, loop);
      if (implemented.stopped) return implemented.stopped;
      if (implemented.retry) continue;
      attempt = implemented.attempt;
    }
    // merge から done・片付けまで（reviewMerged）。本線を触る所は順番待ちを 2 回に分けて 1 本ずつ握り、reviewer はその外で動く。
    // 再開（resuming）は implementer と merge を飛ばし、本線の審判から（試行の番号は merge した試行のまま。レビューの回は前回の続き）。
    const resumed = resuming;
    resuming = false;
    const reviewed = await reviewMerged(ctx, task, entry, resumed ? entry.merged.attempt : attempt, { merge: !resumed });
    if (reviewed.stopped) return reviewed.stopped;
    if (reviewed.retry) {
      loop.feedback = reviewed.retry;
      loop.fresh = true;
      continue;
    }
    return null;
  }
}

/**
 * 1 回の implementer の試行と審判。並行に動く task の間で重なってよい所（本線を触らない）。
 * 戻り値: { stopped }（止まった）、{ retry: true }（審判の fail。同じ worktree で起こし直す）、{ attempt }（審判に合格。merge は mergeJudged）。
 */
async function implementAndJudge(ctx, task, entry, loop) {
  const { root } = ctx;
  const id = task.id;
  const worktree = join(root, entry.worktree);
  const stopped = async (...args) => ({ stopped: await stopTask(ctx, ...args) });
  if (entry.attempts >= MAX_ATTEMPTS) {
    return stopped("retry-limit", `task ${id} は ${MAX_ATTEMPTS} 回の試行で合格しませんでした。最後の失敗: ${loop.feedback?.summary ?? "不明"}`, { task: id, block: true });
  }
  if (loop.fresh) {
    // Windows の path の長さ。drive の途中で依頼の枝が進むので worktree を作るたびに見る。
    const tooLong = worktreePathProblem(ctx, entry.worktree);
    // worktree も枝も作っていないので、next に片付けの案内（worktreeHint）を付けない。
    if (tooLong) return stopped("prerequisite", tooLong, { task: id, worktreeHint: false });
    loop.base = gitRun(root, ["rev-parse", "HEAD"]).stdout.trim();
    gitRun(root, ["worktree", "add", "-q", entry.worktree, "-b", entry.branch, ctx.branch]);
    entry.base = loop.base;
    loop.fresh = false;
    // worktree の回帰は、この worktree を切った時に done だった task だけ（後から done になった task の実装はこの worktree に無い）。
    loop.doneAtBase = (await taskRecords(root)).filter((record) => record.session === ctx.opts.session && record.status === "done" && record.id !== id).map((record) => record.id);
    await event(ctx, "worktree", { task: id, worktree: entry.worktree, branch: entry.branch, base: loop.base });
    await save(ctx);
  }
  const base = loop.base;
  const attempt = entry.totalAttempts + 1;
  const dir = evidenceDir(ctx, id, attempt);
  const promptPath = join(worktree, ".harness", "runtime", "drive", `${id}-${attempt}.implementer.prompt.md`);
  const prompt = await implementerPrompt(ctx, task, attempt, loop.feedback);
  await writeText(promptPath, prompt);
  await writeText(join(root, dir, "implementer.prompt.md"), prompt);
  if (ctx.provider === "vscode") {
    return stopped("vscode-handoff", `VS Code の Agents window で ${entry.worktree} を開き、${repoRelative(worktree, promptPath)} の指示で実装してください。審判の合格・merge・独立レビューは人が進めます。`, { task: id });
  }
  // implementer（1 起動 = 1 反復）
  const gate = await budgetGate(ctx, "implementer", id, attempt);
  if (gate.code) return stopped(gate.code, gate.text, { task: id });
  // モデルの段: task の 1 回目は、明確なタスクだけ今の開始の段で起こす。2 回目以降は継承（利用者のモデル）で起こす。
  // 1 回目かは drive をまたいで判定する（前の drive で起こした task は、この drive の最初の試行でも 1 回目ではない）。
  const prior = ctx.priorLaunches?.get(id) ?? null;
  const first = entry.totalAttempts === 0 && prior === null;
  const routing = (ctx.routing ?? createStepRouter()).plan(task, { first, clear: isClearTask(task), priorStep: prior?.step ?? null });
  entry.attempts += 1;
  entry.totalAttempts = attempt;
  entry.reviewAttempts = 0;
  entry.reviewRound = 0; // 新しい試行はレビューの回を 1 から（review の path は試行の番号ごと）
  await save(ctx);
  const launched = await launch(ctx, "implementer", { task: id, attempt, promptPath, cwd: worktree, timeoutMs: gate.timeoutMs, dir, iteration: gate.iteration, routing });
  // 段のモデルを要求したのに、主モデルが要求と違う（mismatch）か読めない（unknown）: 黙って成功に数えず、出来事と報告の数に残す。
  const modelWarning = !launched.code && ["mismatch", "unknown"].includes(launched.modelMatch) ? launched.modelMatch : null;
  if (modelWarning) {
    ctx.modelWarnings[modelWarning] += 1;
    await event(ctx, "model-mismatch", { task: id, attempt, requestedModel: routing.model, primaryModel: launched.primaryModel, resolvedModels: launched.resolvedModels, modelMatch: modelWarning });
  }
  await collectWorktreeRecords(ctx, worktree, base, dir);
  // deny の記録は worktree の work/ にあるので、枝を整える（work/ を基点に戻す）前に読む。
  const denies = launched.code || launched.exitCode !== 0 ? [] : await denyRecords(ctx, worktree);
  // 止まる時も含め、証拠を写した後に枝を整える。implementer が commit した work/ を枝に残さない。
  // 止まる道（launched.code・provider-exit・hook-deny）では、整えの失敗（implementer が merge の途中や index.lock を残したなど）で
  // 停止理由を error に変えない。元の理由で止め、文言に整えの失敗を足す。審判に進む道では今どおり例外にする。
  const stopping = Boolean(launched.code) || launched.exitCode !== 0 || denies.length > 0;
  let unfinalized = "";
  if (stopping) {
    try { await finalizeWorktree(ctx, worktree, base, id, attempt); }
    catch (error) { unfinalized = `（worktree の整えに失敗しました: ${cleanInline(error.message).slice(0, 300)}。${entry.branch} に work/ の commit が残っていることがあります）`; }
  } else {
    await finalizeWorktree(ctx, worktree, base, id, attempt);
  }
  if (launched.code) return stopped(launched.code, `${launched.text}${unfinalized}`, { task: id });
  if (launched.exitCode !== 0) {
    entry.lastResult = "provider-exit";
    // 段のモデル・effort で起こして、終了コードが 0 でなく実際のモデルも読めない: 指定が使えなかったとみなす。
    // 別のモデルや継承で起こし直さず（--fallback-model も使わない）、理由を残して止まる。
    if (routing.step !== null && launched.resolvedModels === null) {
      await event(ctx, "model-unavailable", { task: id, attempt, step: routing.step, requestedModel: routing.model, requestedEffort: routing.effort, exitCode: launched.exitCode });
      return stopped("provider-exit", `implementer を段 ${routing.step}（モデル ${routing.model ?? "継承"}・effort ${routing.effort ?? "継承"}）で起こしましたが、終了コード ${launched.exitCode} で終わり、実際に動いたモデルを読めませんでした${launched.error ? `（${cleanInline(launched.error)}）` : ""}。指定したモデルが使えない（組織の制限・名前の誤り）ことがあります。別のモデルや継承で起こし直しません。product.config.json の models.economy を見直してください。この task は次の drive では継承（利用者のモデル）で起こします（前の起動の記録があるため）。出力: ${dir}${unfinalized}`, { task: id });
    }
    return stopped("provider-exit", `implementer が終了コード ${launched.exitCode} で終わりました${launched.error ? `（${cleanInline(launched.error)}）` : ""}。出力: ${dir}${unfinalized}`, { task: id });
  }
  if (denies.length) {
    entry.lastResult = "hook-deny";
    return stopped("hook-deny", `implementer の操作を hook が ${denies.length} 回止めました（例: ${cleanInline(denies[0].reason ?? "").slice(0, 300)}）。証拠: ${dir}${unfinalized}`, { task: id, block: true });
  }
  // 凍結ファイルの検査。審判の承認で固定したファイルに、この session の task の設計書を足す。
  const frozen = await frozenVerdictArtifacts(root);
  if (frozen.unreadable.length) return stopped("verdict-stale", `審判の記録か承認を読めません: ${frozen.unreadable.join(", ")}`, { task: id });
  const designs = (await taskRecords(root)).filter((record) => record.session === ctx.opts.session).map((record) => record.architecture).filter(Boolean);
  // 設計の文書の組（designs:）を持つ作業記録は、組の全部を凍結に足す（今の作業記録を読み直す。読めなければ起動の時の組）。
  let set = ctx.designSet?.paths ?? [];
  try { set = sessionDesignSet(await findSession(root, ctx.opts.session)).paths; } catch { /* 起動の時の組を使う */ }
  const frozenPaths = [...new Set([...frozen.paths, ...designs, ...set])];
  // 差分は worktree の基点から（並行で他の task の merge が本線を進めても、その差分を混ぜない）。
  const changed = diffNames(root, base, entry.branch);
  const touched = changed.filter((path) => frozenPaths.some((frozenPath) => frozenPath.toLowerCase() === path.toLowerCase()));
  if (touched.length) {
    entry.lastResult = "frozen-changed";
    return stopped("frozen-changed", `task ${id} の枝が承認で凍結したファイル（審判の固定・設計書）を変えています: ${touched.join(", ")}`, { task: id });
  }
  // 変更 ⊆ 宣言の検査。ファイルの glob を宣言した task の枝が、宣言の外のファイル（work/ を除く）を変えていれば、
  // 審判の前に止める（再試行しない＝provider の費用を使わない）。blocked にするのは、人が task update --touches で宣言を広げられるように。
  const scope = outsideTouches(changed.filter((path) => !path.startsWith("work/")), task.touches);
  if (scope.outside.length) {
    entry.lastResult = "touches-outside";
    const shown = scope.outside.slice(0, OUTSIDE_SHOWN).join(", ");
    const more = scope.outside.length > OUTSIDE_SHOWN ? ` ほか ${scope.outside.length - OUTSIDE_SHOWN} 件` : "";
    await event(ctx, "touches-outside", { task: id, attempt, count: scope.outside.length, outside: scope.outside.slice(0, OUTSIDE_SHOWN), touches: task.touches });
    return stopped("touches-outside", `task ${id} の枝が宣言した touches の外のファイルを変えています: ${shown}${more}（宣言: ${task.touches.join(", ")}）`, { task: id, block: true });
  }
  // 審判と回帰
  const judged = await judge(ctx, task, entry, attempt, loop.doneAtBase);
  if (judged.code) return stopped(judged.code, judged.text, { task: id });
  // 開始の段で始めた task の 1 回目の審判の結果を数える（続けて落ちたら次の task から開始の段を上げる）。
  // 主モデルが要求と違う・読めない 1 回目は、段のモデルの結果と言えないので中立（通っても落ちても数えない）。
  if (first && ctx.routing) {
    const promoted = ctx.routing.firstResult(task, { failed: Boolean(judged.fail), neutral: modelWarning !== null });
    if (promoted) await event(ctx, "model-step", { task: id, attempt, stepPromoted: promoted });
  }
  if (judged.fail) {
    loop.feedback = judged.fail;
    entry.lastResult = "verdict-fail";
    await event(ctx, "retry", { task: id, attempt, cause: judged.fail.kind, summary: judged.fail.summary });
    await save(ctx);
    return { retry: true };
  }
  return { attempt };
}

/**
 * 審判に合格した枝の merge。本線の順番待ちの中で呼ぶ。
 * 戻り値: { stopped }（衝突で止まった）、{ attempt }（merge 済み）。
 */
async function mergeJudged(ctx, task, entry, attempt) {
  const { root } = ctx;
  const id = task.id;
  const stopped = async (...args) => ({ stopped: await stopTask(ctx, ...args) });
  const merged = mergeTask(ctx, entry, task);
  if (merged.conflict) {
    entry.lastResult = "merge-conflict";
    await event(ctx, "merge", { task: id, attempt, mode: "conflict", detail: merged.detail });
    return stopped("merge-conflict", `task ${id} の枝を ${ctx.branch} へ merge できません（衝突）。merge は取り消しました。${entry.worktree} の中身と ${ctx.branch} を見比べて直してください。`, { task: id, block: true });
  }
  const head = gitRun(root, ["rev-parse", "HEAD"]).stdout.trim();
  // 成果物の積み上げ: この merge で入ったファイル（work/ を除く）を task の成果物の和に足す。
  const added = diffNames(root, merged.before, head).filter((path) => !path.startsWith("work/"));
  entry.artifacts = [...new Set([...(entry.artifacts ?? []), ...added])].sort();
  entry.merge = { mode: merged.mode, before: merged.before };
  entry.merged = { head, mode: merged.mode, attempt };
  await event(ctx, "merge", { task: id, attempt, mode: merged.mode, before: merged.before, head });
  await save(ctx);
  return { attempt };
}

/**
 * 本線の順番待ち → 審判の順番待ちを握り、印（verdictHeld）を付けて action を行う。順番待ちを握る順は常に本線 → 審判。
 * verdictHeld: この中で審判の順番待ちを取り直す（verdictRun）と自分を待って止まるので、印を付けて verdictRun が例外にする。
 */
function heldOnMainline(ctx, action) {
  return ctx.serial.mainline(() => ctx.serial.verdict(() => ctx.verdictHeld.run(true, action)));
}

/** 依存の検査の失敗（dependency-stale）は決まった理由で止まる遷移。それ以外の例外は今どおり（error）。戻り値は止まった印か null。 */
function mergedMove(ctx, id, stopped) {
  return async (status, summary, extra) => {
    try { await transition(ctx, id, status, summary, extra); return null; }
    catch (error) {
      if (error?.code !== "dependency-stale") throw error;
      return stopped("dependency-stale", `task ${id} を ${status} にできません（依存先の検査）: ${cleanInline(error.message)}`);
    }
  };
}

/**
 * merge（merge が true の時）→ 本線の審判（confirmOnMainline）→ reviewContext → reviewer → 本線の再確認 → seal → done。
 * 順番待ちを 2 回に分ける。1 回目（prepareReview）: merge から review worktree（tmp/worktrees/<T>.review）を切るまで。
 * 外: reviewer（review worktree で。他の task の merge と本線の審判はこの間に進む）。2 回目（finishReview）: review worktree の片付け・
 * 本線の再確認・seal・done・片付け。受領証は審判の記録を task 単位の digest で結ぶので、他の task の本線の審判が他の AC の result を
 * 書いても seal は通る（同じ AC を書いた task は並行にしない。shared-ac）。
 * 再開は merge を飛ばして同じ道を通る。merge の後に止まる時は記録を commit してから worktree と枝を片付ける（stopMerged）。
 * 戻り値: { stopped }（止まった）、{ retry: feedback }（reviewer の fail。新しい worktree で implementer から）、{}（done）。
 */
async function reviewMerged(ctx, task, entry, attempt, { merge }) {
  const prepared = await heldOnMainline(ctx, async () => {
    if (merge) {
      const merged = await mergeJudged(ctx, task, entry, attempt);
      if (merged.stopped) return merged;
    }
    return prepareReview(ctx, task, entry, attempt);
  });
  if (prepared.stopped) return prepared;
  // reviewer は順番待ちの外。出力が無い・読めない・不正なら reviewer だけを起こし直す。
  let reviewed;
  try {
    reviewed = await runReviewer(ctx, task, entry, attempt, prepared.review);
  } catch (error) {
    // 想定外の失敗でも review worktree を残さない（消せなくても元の例外を返す）。
    await heldOnMainline(ctx, () => removeReviewWorktree(ctx, task.id, entry, { attempt, dir: null })).catch(() => {});
    throw error;
  }
  return heldOnMainline(ctx, () => finishReview(ctx, task, entry, attempt, prepared, reviewed));
}

/**
 * 本線の work/ の外が reviewer の間（1 回目の順番待ちを放してから 2 回目を握るまで）に変わったかを見る。
 * 他の task の merge と記録の commit は commit 済みで git status に出ないので数えない。前から同じ中身で残るものも数えない。
 * 他の task の本線の審判の副産物と区別できないが、迷ったら止まる。変わっていれば reviewer-modified の結果に置き換える（review worktree の検査の結果には足す）。
 * 置き換える結果が他の停止（provider-exit・予算・review-unusable など）か reviewer の fail なら、元のコードと文言（fail は要約と所見）を
 * 停止の文言と出来事 mainline-modified の replaced に残す（止まる側に倒しても元の理由を失わない）。
 */
async function mainlineModified(ctx, task, before, reviewed) {
  const changed = changedOutsideWorkStates(before, await outsideWorkStates(ctx.root, before.keys()));
  if (!changed.length) return reviewed;
  const text = `独立レビューの間に本線（${ctx.branch}）の work/ の外が ${changed.length} 件変わりました: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? " ほか" : ""}。reviewer が本線に直接書いた可能性があります（他の task の副産物の可能性もありますが、迷ったら止まります）。証拠: ${reviewed.dir ?? "work/evidence/drive/"}`;
  const replaced = reviewed.code && reviewed.code !== "reviewer-modified"
    ? { code: reviewed.code, text: cleanInline(reviewed.text ?? "").slice(0, 1000) }
    : reviewed.fail ? { fail: cleanInline(reviewed.fail.summary ?? "").slice(0, 500), findings: (reviewed.fail.findings ?? []).slice(0, 10).map((value) => cleanInline(value).slice(0, 500)) } : null;
  await event(ctx, "mainline-modified", { task: task.id, count: changed.length, paths: changed.slice(0, 20), ...(replaced ? { replaced } : {}) });
  if (reviewed.code === "reviewer-modified") return { ...reviewed, text: `${reviewed.text}。また、${text}` };
  const original = !replaced ? ""
    : replaced.code ? `。元の停止（${replaced.code}）: ${replaced.text}`
      : `。元の結果（reviewer の fail）: ${replaced.fail}${replaced.findings.length ? `（所見: ${replaced.findings.slice(0, 3).join(" / ")}${replaced.findings.length > 3 ? " ほか" : ""}）` : ""}`;
  return { code: "reviewer-modified", block: true, dir: reviewed.dir ?? null, text: `${text}${original}` };
}

/**
 * 1 回目の順番待ちの残り: 本線の審判 → 記録の commit → review-context → verifying → review worktree を切る。
 * review worktree は記録の commit の後の本線の HEAD（reviewHead）を detached で切る。reviewer はそこで動き、書いても本線に入らない。
 * 戻り値: { stopped } か { review }。
 */
async function prepareReview(ctx, task, entry, attempt) {
  const { root } = ctx;
  const id = task.id;
  const stopped = async (code, text, options = {}) => ({ stopped: await stopMerged(ctx, entry, code, text, { task: id, ...options }) });
  const move = mergedMove(ctx, id, stopped);
  // 本線での審判の回し直し（worktree の --cwd の審判は記録しないので、done・依存の根拠は本線のこの結果だけ）
  const confirmed = await confirmOnMainline(ctx, task, attempt);
  if (confirmed.code) {
    entry.lastResult = confirmed.code;
    return stopped(confirmed.code, confirmed.text, { block: true });
  }
  commitRecords(ctx, `drive(${id}): 記録`);
  // review-context
  const review = await reviewContext(ctx, task, entry);
  if (review.code) return stopped(review.code, review.text);
  const verifying = await move("verifying", "審判に合格し依頼の枝へ merge した。独立レビューへ");
  if (verifying) return verifying;
  // review worktree。Windows の path の長さは implementer の worktree と同じ判定。
  const reviewWorktree = reviewWorktreeOf(id);
  if (await exists(join(root, reviewWorktree))) return stopped("prerequisite", `review worktree が残っています: ${reviewWorktree}。中身を確かめ、片付けてから打ち直してください（${reviewCleanupSteps(id)}）。`);
  const tooLong = worktreePathProblem(ctx, reviewWorktree);
  if (tooLong) return stopped("prerequisite", tooLong);
  entry.reviewHead = gitRun(root, ["rev-parse", "HEAD"]).stdout.trim();
  gitRun(root, ["worktree", "add", "-q", "--detach", reviewWorktree, entry.reviewHead]);
  await event(ctx, "review-worktree", { task: id, attempt, step: "add", worktree: reviewWorktree, head: entry.reviewHead });
  await save(ctx);
  // 順番待ちを放す直前の本線の work/ の外の状態。reviewer が本線に直接（../ や絶対 path で）書いたことを 2 回目の始めに比べて見る。
  const mainBefore = await outsideWorkStates(root);
  return { review, mainBefore };
}

/**
 * 2 回目の順番待ち: review worktree を片付け、reviewer の結果で止まる・やり直す・本線の再確認 → seal → done → 片付け。
 * reviewer の間に本線の HEAD が reviewHead から進んでいれば、seal の前にその task の AC を本線で記録せずに回し直す（recheckOnMainline）。
 */
async function finishReview(ctx, task, entry, attempt, { review, mainBefore }, result) {
  const { root } = ctx;
  const id = task.id;
  // 本線の検査（F2）は review worktree の片付けより先に（片付けは本線を触らないが、順を固定して読みやすくする）。
  const reviewed = await mainlineModified(ctx, task, mainBefore, result);
  const removed = await removeReviewWorktree(ctx, id, entry, { attempt, dir: reviewed.dir ?? null, modified: reviewed.code === "reviewer-modified", createdBranches: reviewed.createdBranches ?? [], refChanges: reviewed.refChanges ?? null });
  const leftover = removed.removed ? "" : `（review worktree ${reviewWorktreeOf(id)} を消せませんでした。人が中身を確かめて片付けてください。${reviewCleanupSteps(id)}）`;
  const stopped = async (code, text, options = {}) => ({ stopped: await stopMerged(ctx, entry, code, `${text}${leftover}`, { task: id, ...options }) });
  const move = mergedMove(ctx, id, stopped);
  if (reviewed.code) return stopped(reviewed.code, reviewed.text, { block: reviewed.block === true });
  if (reviewed.fail) {
    // reviewer が fail と判断した時は今どおり: 所見を入れて新しい worktree で implementer からやり直す。
    // merge の記録は捨てる（再開で同じ実装を審査し直さない）。積み上げた成果物は残す。
    entry.lastResult = "review-fail";
    delete entry.merged;
    await event(ctx, "retry", { task: id, attempt, cause: reviewed.fail.kind, summary: reviewed.fail.summary });
    const running = await move("running", `独立レビューが合格でない（${reviewed.fail.summary.slice(0, 200)}）。新しい worktree でやり直す`);
    if (running) return running;
    await cleanup(ctx, entry);
    await save(ctx);
    return { retry: reviewed.fail };
  }
  // reviewer の間に本線が進んだ（他の task の merge・記録の commit）時は、その task の AC を本線で記録せずに回し直す。
  // 記録を書かないので受領証が結ぶ digest は変わらない。fail・stale・例外は merge 済みなので再試行せず止まる（post-merge-verdict）。
  const head = gitRun(root, ["rev-parse", "HEAD"]).stdout.trim();
  if (entry.reviewHead && head !== entry.reviewHead) {
    const rechecked = await recheckOnMainline(ctx, task, attempt, entry.reviewHead, head);
    if (rechecked.code) {
      entry.lastResult = "post-merge-verdict";
      return stopped(rechecked.code, rechecked.text, { block: true });
    }
  }
  // seal。出力の事前検査を通った後の失敗は、scope・policy・成果物が reviewer の間に変わったことを意味し、
  // reviewer を起こし直しても implementer に戻しても直らないので止まる。
  let receipt;
  try {
    receipt = await ctx.serial.task(() => taskProofCommand(root, "seal", { id, review: reviewed.path, output: reviewed.path.replace(/\.review\.json$/, ".task-receipt.json") }));
  } catch (error) {
    const cause = cleanInline(error.message).slice(0, 500);
    await event(ctx, "seal", { task: id, attempt, ok: false, review: reviewed.path, error: cause });
    return stopped("seal-failed", `task ${id} の受領証を作れません（${reviewed.path}）: ${cause}`, { block: true });
  }
  await event(ctx, "seal", { task: id, attempt, receipt: receipt.path });
  // done と片付け
  const done = await move("done", `駆動役: 審判 pass・独立レビューの受領証 ${receipt.path}`, { evidence: review.artifacts, verifier_evidence: receipt.path });
  if (done) return done;
  entry.lastResult = "done";
  await event(ctx, "done", { task: id, attempt, receipt: receipt.path });
  await save(ctx);
  commitRecords(ctx, `drive(${id}): 完了の記録`);
  await cleanup(ctx, entry);
  await save(ctx);
  commitRecords(ctx, `drive(${id}): 片付けの記録`);
  return {};
}

/**
 * merge の後に止まる。記録を commit してから worktree と drive/ の枝を消し（squash の枝は -D）、止まる。
 * 消せなければその旨を停止の文言に足す（次の前提検査が人に片付けを求める）。打ち直すと本線の審判と独立レビューから再開する。
 */
async function stopMerged(ctx, entry, code, text, options) {
  await save(ctx);
  commitRecords(ctx, `drive(${options.task}): 記録`);
  const removed = await cleanup(ctx, entry);
  const leftover = removed.worktreeRemoved && removed.branchDeleted ? "" : `（${entry.worktree}・${entry.branch} を消せませんでした。人が中身を確かめて片付けてください。${cleanupSteps(options.task, ctx.branch)}）`;
  return stopTask(ctx, code, `${text}${leftover}`, { ...options, merged: true, cleaned: !leftover });
}

// task の遷移は 1 つずつ（updateTask の lock は待たないので、並行の task の遷移が重なると片方が例外になる）。
async function transition(ctx, id, status, summary, extra = {}) {
  return ctx.serial.task(async () => {
    const current = (await taskRecords(ctx.root)).find((record) => record.id === id);
    if (!current) throw new Error(`task がありません: ${id}`);
    if (current.status === status) return current;
    return updateTask(ctx.root, { id, status, expected_revision: current.revision, summary, ...extra });
  });
}

// 記録する verdict run（局面 F の全件）は審判の順番待ちを通す。task の流れの中で記録を書くのは、1 回目の順番待ちの中の
// 本線の確認（confirmOnMainline）だけにする（受領証が結ぶのは task 単位の digest）。
// 審判の順番待ちの中（heldOnMainline の 1 回目・2 回目）から呼ぶと自分を待って止まるので、その時は待たずに例外にする。
export function verdictRun(ctx, args) {
  if (ctx.verdictHeld?.getStore()) return Promise.reject(new Error("審判の順番待ちの中で verdictRun を呼びました（自分を待って止まります）。その中では runVerdictCommand を直接呼んでください。"));
  return ctx.serial.verdict(() => runVerdictCommand(ctx.root, "run", args));
}

// 審判（その task の AC を worktree で）と回帰（worktree を切った時に done だった task の AC を同じ worktree で）。
// 記録しない run（runVerdictWithoutRecord）を順番待ち無しで呼ぶ。審判の記録を書かないので、他の task の順番待ちの区間や
// reviewer の間にも重なってよい。根拠は出来事（verdict / regression）と work/evidence/verdict/ のログに残る。
async function judge(ctx, task, entry, attempt, doneAtBase) {
  const { opts } = ctx;
  const run = async (target, scope) => {
    let result;
    try { result = await runVerdictWithoutRecord(ctx.root, ["--session", opts.session, "--task", target, "--cwd", entry.worktree]); }
    catch (error) { return { code: "verdict-stale", text: `審判を実行できません（task ${target}）: ${cleanInline(error.message)}` }; }
    const failedAcs = result.report.failed ?? [];
    await event(ctx, scope, { task: task.id, attempt, target, status: result.report.status, exitCode: result.exitCode, failed: failedAcs });
    if (result.exitCode === 2) return { code: "verdict-stale", text: `審判が古くなっています（${result.report.status}）: ${cleanInline(result.report.reason ?? "")}` };
    if (result.exitCode !== 0) {
      const logs = (result.report.items ?? []).filter((item) => item.status === "fail").flatMap((item) => item.checks.filter((check) => check.exitCode !== 0).map((check) => ({ ac: item.ac, exitCode: check.exitCode, log: check.log })));
      return { fail: { kind: scope === "verdict" ? "verdict" : "regression", failed: failedAcs, logs, summary: `${scope === "verdict" ? "審判" : `回帰（done 済みの ${target}）`}で fail: ${failedAcs.join(", ")}` } };
    }
    return {};
  };
  const own = await run(task.id, "verdict");
  if (own.code || own.fail) return own;
  for (const target of doneAtBase) {
    const regression = await run(target, "regression");
    if (regression.code || regression.fail) return regression;
  }
  return {};
}

/**
 * merge の後、本線（--cwd なし）で今の task の AC と、done 済みの各 task の AC を回し直す。
 * worktree の審判・回帰は記録を書かないので、審判の記録の result を書くのはここ（done の検査と後の task の依存の確認は本線の pass だけを数える）。
 * merge 済みなので、fail・stale・例外は再試行せず止まる（post-merge-verdict）。
 */
async function confirmOnMainline(ctx, task, attempt) {
  const { root, opts } = ctx;
  const done = (await taskRecords(root)).filter((record) => record.session === opts.session && record.status === "done" && record.id !== task.id).map((record) => record.id);
  for (const target of [task.id, ...done]) {
    let result;
    // 本線の順番待ちと審判の順番待ちの中（heldOnMainline の 1 回目）で呼ぶので、ここで審判の順番待ちを取り直さない（入れ子にすると止まる）。
    try { result = await runVerdictCommand(root, "run", ["--session", opts.session, "--task", target]); }
    catch (error) {
      await event(ctx, "post-merge-verdict", { task: task.id, attempt, target, status: "error", error: cleanInline(error.message).slice(0, 500) });
      return { code: "post-merge-verdict", text: `merge の後の本線の審判を実行できません（task ${target}）: ${cleanInline(error.message)}` };
    }
    const failedAcs = result.report.failed ?? [];
    await event(ctx, "post-merge-verdict", { task: task.id, attempt, target, status: result.report.status, exitCode: result.exitCode, failed: failedAcs });
    if (result.exitCode !== 0) {
      const detail = result.exitCode === 2 ? `審判が古くなっています（${result.report.status}）: ${cleanInline(result.report.reason ?? "")}` : `fail: ${failedAcs.join(", ")}`;
      return { code: "post-merge-verdict", text: `task ${task.id} を ${ctx.branch} へ merge した後、本線の審判（task ${target}）が合格しません。${detail}。merge 済みなので再試行しません。` };
    }
  }
  return {};
}

/**
 * reviewer の間に本線の HEAD が reviewHead から進んだ時の、本線での再確認。2 回目の順番待ちの中で、その task の AC だけを
 * 記録しない run で回す（審判の記録の bytes を変えない＝受領証が結ぶ digest を変えない）。出来事は post-merge-verdict に印 recheck: true。
 * 戻り値: {}（合格）か { code: "post-merge-verdict", text }（fail・stale・例外）。
 */
async function recheckOnMainline(ctx, task, attempt, reviewHead, head) {
  const { root, opts } = ctx;
  const marks = { task: task.id, attempt, target: task.id, recheck: true, reviewHead, head };
  let result;
  try { result = await runVerdictWithoutRecord(root, ["--session", opts.session, "--task", task.id]); }
  catch (error) {
    await event(ctx, "post-merge-verdict", { ...marks, status: "error", error: cleanInline(error.message).slice(0, 500) });
    return { code: "post-merge-verdict", text: `独立レビューの間に ${ctx.branch} が進んだので本線で回し直す審判（task ${task.id}。記録しない）を実行できません: ${cleanInline(error.message)}` };
  }
  const failedAcs = result.report.failed ?? [];
  await event(ctx, "post-merge-verdict", { ...marks, status: result.report.status, exitCode: result.exitCode, failed: failedAcs });
  if (result.exitCode !== 0) {
    const detail = result.exitCode === 2 ? `審判が古くなっています（${result.report.status}）: ${cleanInline(result.report.reason ?? "")}` : `fail: ${failedAcs.join(", ")}`;
    return { code: "post-merge-verdict", text: `task ${task.id} の独立レビューの間に ${ctx.branch} が進み（${reviewHead.slice(0, 12)} → ${head.slice(0, 12)}）、本線で回し直した審判（task ${task.id}。記録しない）が合格しません。${detail}。merge 済みなので再試行しません。` };
  }
  return {};
}

function mergeTask(ctx, entry, task) {
  const { root } = ctx;
  const before = gitRun(root, ["rev-parse", "HEAD"]).stdout.trim();
  // 枝は finalizeWorktree で work/ を含まない形に整えてあるので、逐次なら ff で入る。
  // 念のため、履歴に work/ を含む枝（整える前の形）は今までどおり squash にして、依頼の枝の履歴で work/ を記録の commit だけにする。
  const touchedWork = gitRun(root, ["log", "--format=", "--name-only", `${before}..${entry.branch}`, "--", "work"]).stdout.trim() !== "";
  if (!touchedWork && gitRun(root, ["merge", "--ff-only", "-q", entry.branch], { allowFail: true }).ok) return { mode: "ff", before };
  const squash = gitRun(root, ["merge", "--squash", "-q", entry.branch], { allowFail: true });
  const unmerged = gitRun(root, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true }).stdout.trim();
  if (!squash.ok || unmerged) {
    gitRun(root, ["merge", "--abort"], { allowFail: true });
    gitRun(root, ["reset", "--merge"], { allowFail: true });
    return { conflict: true, before, detail: cleanInline(squash.stderr || squash.stdout || unmerged).slice(0, 1000) };
  }
  if (stagedNames(root).length) gitRun(root, ["commit", "-q", "-m", `drive(${task.id}): ${cleanInline(task.title)}`]);
  return { mode: "squash", before };
}

// review JSON の雛形（template）を作るだけ。ファイルには reviewer の起動ごとに runReviewer が書く。
// 成果物は、この task の merge ごとに入ったファイルの和（entry.artifacts）のうち今の HEAD にあるもの。
async function reviewContext(ctx, task, entry) {
  const { root } = ctx;
  const artifacts = (entry.artifacts ?? []).filter((path) => !path.startsWith("work/") && inHead(root, path));
  const bound = (await exists(pathInside(root, verdictFile(task.session)))) ? 1 : 0;
  if (artifacts.length + bound > MAX_ARTIFACTS) return { code: "too-many-artifacts", text: `task ${task.id} の変更ファイルが多すぎます（${artifacts.length} 件。上限 ${MAX_ARTIFACTS - bound}）。task を分けてください。` };
  // 組を持つ作業記録の task は見出しを使わず、task の証拠が機能の文書の全体の hash を固定する。
  const headings = ctx.designSet?.perId ? [] : designHeadings(await readFile(pathInside(root, task.architecture), "utf8"), [task.id, ...acIds(task, ctx.format3)]);
  if (!ctx.designSet?.perId && !headings.length) return { code: "design-heading-missing", text: `設計書 ${task.architecture} に task ${task.id} か ${acIds(task, ctx.format3).join(", ")} を本文に含む見出しがありません。設計書の節に task ID か AC を書いてください。` };
  const evidence = artifacts.length ? artifacts : [verdictFile(task.session)];
  let template;
  try { template = await ctx.serial.task(() => taskProofCommand(root, "review-context", { id: task.id, ...(headings.length ? { design_heading: headings } : {}), artifact: artifacts })); }
  catch (error) { return { code: "design-heading-missing", text: `review-context を作れません: ${cleanInline(error.message)}` }; }
  return { template, artifacts: evidence, headings };
}

// 削除したファイルは成果物にしない（受領証は今あるファイルの sha256 を結ぶ）。
function inHead(root, path) {
  try { return Boolean(pathInside(root, path)) && gitRun(root, ["cat-file", "-e", `HEAD:${path}`], { allowFail: true }).ok; } catch { return false; }
}

// 設計の見出しに選ばない 2 階層の節。形 2 の末尾の変更の履歴（関連ID 列に AC・task ID が並ぶ）と、要件定義の末尾の質問台帳は経緯の記録で、設計の本文ではない。
const NON_DESIGN_SECTIONS = new Set([HISTORY_HEADING, QUESTION_LEDGER_HEADING]);

/** 設計書の見出しのうち、その見出しの直下の本文（次の見出しまで）に ids のどれかを含み、見出しの文字列が 1 つだけのもの（最大 20）。
 * 「## 変更の履歴」「## 確認済みの回答 — 正本の質問台帳」の節は、その下の小見出しも含めて選ばない。 */
export function designHeadings(text, ids) {
  const lines = String(text).replaceAll("\r\n", "\n").split("\n");
  const headings = [];
  let fenced = false;
  let excludedDepth = 0;
  lines.forEach((line, index) => {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return; }
    if (fenced) return;
    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (!match) return;
    const depth = match[1].length;
    if (excludedDepth && depth > excludedDepth) { headings.push({ index, title: match[2], excluded: true }); return; }
    excludedDepth = depth === 2 && NON_DESIGN_SECTIONS.has(match[2]) ? depth : 0;
    headings.push({ index, title: match[2], excluded: excludedDepth > 0 });
  });
  const count = new Map();
  for (const heading of headings) count.set(heading.title, (count.get(heading.title) ?? 0) + 1);
  const patterns = ids.map((id) => new RegExp(`(?<![A-Za-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`));
  const selected = [];
  headings.forEach((heading, position) => {
    if (heading.excluded) return;
    const end = headings[position + 1]?.index ?? lines.length;
    const body = lines.slice(heading.index, end).join("\n");
    if (count.get(heading.title) === 1 && patterns.some((pattern) => pattern.test(body)) && !selected.includes(heading.title)) selected.push(heading.title);
  });
  return selected.slice(0, 20);
}

// ---- reviewer が作る・切り替える枝 ------------------------------------------------

/** review worktree に付いている枝の名前（detached なら ""。drive は --detach で切るので、枝があれば reviewer が作るか切り替えた）。 */
function reviewWorktreeBranch(worktree) {
  return gitRun(worktree, ["branch", "--show-current"], { allowFail: true }).stdout.trim();
}

/**
 * repo の枝（refs/heads）とタグ（refs/tags）の名前 → 値（枝は commit、タグは注釈つきならタグの object）。worktree の間で共有する ref だけで、
 * refs/remotes は見ない。戻り値 { heads, tags }（どちらも Map）。読めなければ null。
 */
function repoRefs(root) {
  const listed = gitRun(root, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"], { allowFail: true });
  if (!listed.ok) return null;
  const heads = new Map();
  const tags = new Map();
  for (const line of listed.stdout.split(/\r?\n/)) {
    const at = line.indexOf(" ");
    const ref = at > 0 ? line.slice(at + 1) : "";
    if (ref.startsWith("refs/heads/")) heads.set(ref.slice("refs/heads/".length), line.slice(0, at));
    else if (ref.startsWith("refs/tags/")) tags.set(ref.slice("refs/tags/".length), line.slice(0, at));
  }
  return { heads, tags };
}

/**
 * reviewer の間に drive 自身が作る・動かす・消す可能性のある枝（数えない枝）: 本線の枝（他の task の merge で動く）と、状態の各 task の drive/<T>
 * （並行の lane が worktree を切る・commit する・片付ける）。finished（起動の時点で終わっていた task）を渡すと、その drive/<T> を除外から外す
 * （drive がもう作らないので、新しくできていれば数える。移動・削除には渡さない: done にしてから片付けるので、
 * 起動の時点で done でも reviewer の間に drive が消すことがある）。self（reviewer の対象の task）の drive/<T> も除外から外す
 * （reviewer の間はその lane が reviewer を待っていて、drive は作らない・動かさない・消さない）。
 */
function ownBranches(ctx, { finished = new Set(), self = null } = {}) {
  const tasks = Object.entries(ctx.state.tasks ?? {}).filter(([id]) => id !== self && !finished.has(id)).flatMap(([id, entry]) => [branchOf(id), entry?.branch]);
  return new Set([ctx.branch, ...tasks].filter(Boolean));
}

/**
 * reviewer の間に新しくできた枝（名前順）。数えない枝は ownBranches（finished と self を渡す）。
 * review worktree の今の枝が起動の前に無かったものなら、名前を問わず数える。
 * 起動の前か後の一覧が読めなければ数えない（今の枝は reviewerBranchText が「既にある枝」として扱い、削除を案内しない）。
 */
function newBranches(ctx, before, after, current, finished = new Set(), self = null) {
  if (!before || !after) return [];
  const own = ownBranches(ctx, { finished, self });
  const created = [...after.keys()].filter((name) => !before.has(name) && !own.has(name));
  if (current && !before.has(current) && !created.includes(current)) created.push(current);
  return created.sort();
}

/**
 * reviewer の間の ref の変化。枝の作成は newBranches（createdBranches。今までのキー）、枝の移動（同じ名前で commit が変わった）・削除
 * （前にだけある）は ownBranches（self だけを渡す）を除いて数える。タグ（refs/tags）は drive が作らないので、作成・移動・削除をすべて数える。
 * 起動の前か後の一覧が読めなければ、どれも数えない（createdBranches は今の枝だけを見る newBranches の扱いのまま）。
 * 戻り値 { createdBranches: [名前], movedBranches: [{ name, from, to }], deletedBranches: [{ name, from }],
 * createdTags: [{ name, to }], movedTags: [{ name, from, to }], deletedTags: [{ name, from }] }（どれも名前順）。
 */
function refChanges(ctx, before, after, current, finished = new Set(), self = null) {
  const createdBranches = newBranches(ctx, before?.heads ?? null, after?.heads ?? null, current, finished, self);
  const empty = { createdBranches, movedBranches: [], deletedBranches: [], createdTags: [], movedTags: [], deletedTags: [] };
  if (!before || !after) return empty;
  const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const own = ownBranches(ctx, { self });
  const moved = (from, to, skip = new Set()) => [...from].filter(([name, value]) => !skip.has(name) && to.has(name) && to.get(name) !== value).map(([name, value]) => ({ name, from: value, to: to.get(name) })).sort(byName);
  const deleted = (from, to, skip = new Set()) => [...from].filter(([name]) => !skip.has(name) && !to.has(name)).map(([name, value]) => ({ name, from: value })).sort(byName);
  return {
    createdBranches,
    movedBranches: moved(before.heads, after.heads, own),
    deletedBranches: deleted(before.heads, after.heads, own),
    createdTags: [...after.tags].filter(([name]) => !before.tags.has(name)).map(([name, value]) => ({ name, to: value })).sort(byName),
    movedTags: moved(before.tags, after.tags),
    deletedTags: deleted(before.tags, after.tags),
  };
}

// 案内のコマンドに埋め込んでよい枝の名前（英数字と /._- だけ。頭は英数字）。それ以外は JSON 文字列で示し、コマンドの形にしない。
const PLAIN_BRANCH = /^[A-Za-z0-9][A-Za-z0-9/._-]*$/;
function branchLabel(name) { return PLAIN_BRANCH.test(name) ? name : JSON.stringify(name); }

/**
 * reviewer が作った・切り替えた枝の停止の文言（無ければ ""）。新しくできた枝は消し方を cleanupStepsと同じ形で案内する:
 * git log で中身を確かめ、要らなければ git branch -d。-d が拒めば消さずに残して人が決める（強制削除 -D は案内しない）。
 * 既にある枝への切り替えは、消さないよう書き分ける（削除を案内しない）。
 */
function reviewerBranchText(id, current, created, changes = {}) {
  const where = `review worktree（${reviewWorktreeOf(id)}）`;
  const parts = [];
  if (created.length) {
    const now = current && created.includes(current) ? `（review worktree の今の枝は ${branchLabel(current)}）` : "";
    const plain = created.filter((name) => PLAIN_BRANCH.test(name));
    const odd = created.filter((name) => !PLAIN_BRANCH.test(name));
    const steps = [
      ...plain.map((name) => `git log ${name} で中身を確かめ、要らなければ git branch -d ${name}`),
      ...(odd.length ? [`枝 ${odd.map(branchLabel).join("・")} は名前に英数字と /._- 以外の記号を含むので、コマンドの形では示しません（名前を確かめて中身を見て、要らなければ -d で消す）`] : []),
    ];
    parts.push(`reviewer が ${where}で新しい枝 ${created.map(branchLabel).join("・")} を作りました${now}。この枝は review worktree を消しても repo に残ります（本線には入りません）。drive は消さないので、${steps.join("。")}。-d が拒む（本線に無い commit がある）時は消さずに残し、捨てるかは人が決めてください`);
  }
  if (current && !created.includes(current)) parts.push(`reviewer が ${where}で既にある枝 ${branchLabel(current)} に切り替えました（前からある枝なので消さないでください）`);
  // 既にある枝の移動・削除とタグの変化。drive は戻さない・消さない。元の commit を示し、どうするかは人が決める（強制の操作は案内しない）。
  const { movedBranches = [], deletedBranches = [], createdTags = [], movedTags = [], deletedTags = [] } = changes;
  if (movedBranches.length) {
    parts.push(`reviewer が ${where}で既にある枝を動かしました: ${movedBranches.map(({ name, from, to }) => `${branchLabel(name)}（元の commit ${from}、今 ${to}）`).join("・")}。drive は戻さないので、元の commit に戻すかは人が決めてください`);
  }
  if (deletedBranches.length) {
    const plain = deletedBranches.filter(({ name }) => PLAIN_BRANCH.test(name));
    const odd = deletedBranches.filter(({ name }) => !PLAIN_BRANCH.test(name));
    const steps = [
      ...plain.map(({ name, from }) => `git branch ${name} ${from}`),
      ...(odd.length ? [`枝 ${odd.map(({ name }) => branchLabel(name)).join("・")} は名前に英数字と /._- 以外の記号を含むので、コマンドの形では示しません（git branch で同じ名前を元の commit に作り直せます）`] : []),
    ];
    parts.push(`reviewer が ${where}で既にある枝を消しました: ${deletedBranches.map(({ name, from }) => `${branchLabel(name)}（元の commit ${from}）`).join("・")}。drive は戻さないので、戻すかは人が決めてください（戻すなら ${steps.join("。")}）`);
  }
  if (createdTags.length || movedTags.length || deletedTags.length) {
    const tags = [
      ...createdTags.map(({ name, to }) => `作った ${branchLabel(name)}（${to}）`),
      ...movedTags.map(({ name, from, to }) => `動かした ${branchLabel(name)}（元 ${from}、今 ${to}）`),
      ...deletedTags.map(({ name, from }) => `消した ${branchLabel(name)}（元 ${from}）`),
    ];
    parts.push(`reviewer が ${where}でタグを変えました: ${tags.join("・")}。タグは review worktree を消しても repo に残ります。drive は消さない・戻さないので、どうするかは人が決めてください`);
  }
  return parts.join("。");
}

/**
 * reviewer を起こし、最後の出力の JSON を検査して review JSON に写す。reviewer はファイルを書かない。
 * reviewer は review worktree（tmp/worktrees/<T>.review）を cwd に起こす。試行 k（1 から）ごとに雛形を
 * work/reviews/<T>.drive-<n>-r<k>.review.json（本線と review worktree の同じ相対 path の両方）に書き直し、prompt は review worktree の
 * .harness/runtime/drive/ に置いて証拠 work/evidence/drive/<S>/<T>-<n>-r<k>/ にも写す。drive が出力を写すのは本線の review JSON。
 * 出力が無い・読めない・不正なら reviewer だけを起こし直し、MAX_REVIEW_ATTEMPTS 回とも使えなければ review-unusable で止まる。
 * reviewer の起動の前後で review worktree の HEAD が動いた・reviewer の間に新しい枝ができたか既にある枝に切り替えた・
 * work/・.harness/runtime/ の外に新しく現れた・中身が変わったファイルがあれば reviewer-modified で止まる（本線の work/ の外は finishReview の
 * mainlineModified が見る）。reviewer が非 0 で終わった時も先にこれらを見て、変化があれば reviewer-modified にして元の停止（provider-exit）を文言に残す。
 * 既にある枝を動かした・消した、タグを作った・動かした・消した時も同じく止まる（refChanges）。
 * 戻り値（どれも dir = 最後の回の証拠のフォルダー）: { path }（pass）、{ path, fail }（reviewer の fail）、{ code, text, block?, createdBranches?, refChanges? }（止まる）。
 */
async function runReviewer(ctx, task, entry, attempt, review) {
  const { root } = ctx;
  const worktree = join(root, reviewWorktreeOf(task.id));
  let problems = [];
  let dir = null;
  // レビューの回の番号は、同じ試行の前回の続きから（再開で work/reviews/ と work/evidence/drive/ の既存のファイルを上書きしない）。
  const first = (Number.isInteger(entry.reviewRound) ? entry.reviewRound : 0) + 1;
  for (let k = first; k < first + MAX_REVIEW_ATTEMPTS; k += 1) {
    dir = `${evidenceDir(ctx, task.id, attempt)}-r${k}`;
    const path = `work/reviews/${task.id}.drive-${attempt}-r${k}.review.json`;
    const reviewerContext = `${ctx.state.id}-${attempt}-r${k}`;
    await writeJson(pathInside(root, path), review.template);
    await writeJson(pathInside(worktree, path, "review worktree"), review.template);
    const prompt = reviewerPrompt(ctx, task, { attempt, k, path, review, problems });
    const promptPath = join(worktree, ".harness", "runtime", "drive", `${task.id}-${attempt}-r${k}.reviewer.prompt.md`);
    await writeText(promptPath, prompt);
    await writeText(join(root, dir, "reviewer.prompt.md"), prompt);
    const gate = await budgetGate(ctx, "reviewer", task.id, attempt);
    if (gate.code) return { ...gate, dir };
    entry.reviewAttempts = k - first + 1;
    entry.reviewRound = k;
    await save(ctx);
    // 起動の直前の review worktree の work/ の外の状態（drive が置いた prompt・雛形は数えない）と、repo の枝の一覧。
    // 枝の一覧より先に、起動の時点で終わっている task（done・cancelled）を読む（その drive/<T> は reviewer の間に drive が作らないので、できていれば数える）。
    // task を読めなければ今の状態の task の枝をすべて除く（見逃す側に倒れるが、止まる理由を誤って作らない）。
    let finished = new Set();
    try {
      finished = new Set((await taskRecords(root)).filter((record) => TERMINAL_TASK.has(record.status)).map((record) => record.id));
    } catch { /* 読めなければ除外を絞らない */ }
    const before = await outsideWorkStates(worktree);
    const refsBefore = repoRefs(root);
    const launched = await launch(ctx, "reviewer", {
      task: task.id, attempt, promptPath, cwd: worktree, launchRoot: worktree, timeoutMs: gate.timeoutMs, dir, iteration: gate.iteration,
      extraEnv: { HARNESS_DRIVE_REVIEW: path, HARNESS_DRIVE_REVIEWER_CONTEXT: reviewerContext },
    });
    if (launched.code) return { ...launched, dir };
    // 非 0 で終わっても、reviewer が変えたもの（HEAD・枝・work/ の外）を先に見る。変化があれば reviewer-modified（block）にして、
    // 元の停止（provider-exit）を文言に残す（本線の変化の mainlineModified と同じ形）。変化が無ければ今どおり provider-exit。
    const exited = launched.exitCode !== 0 ? { code: "provider-exit", dir, text: `reviewer が終了コード ${launched.exitCode} で終わりました${launched.error ? `（${cleanInline(launched.error)}）` : ""}。出力: ${dir}` } : null;
    // reviewer が review worktree で commit・checkout すると git status はきれいになるので、HEAD が reviewHead のままかを先に見る。
    // 枝は review worktree を消しても repo に残るので、reviewer の間に新しくできた枝（切り替えない git branch・作ってから detach に戻したものも）と
    // 既にある枝への切り替えを文言に入れる（commit が同じでも止まる）。drive は枝を消さない（人が確かめてから消す）。
    const headAfter = gitRun(worktree, ["rev-parse", "HEAD"], { allowFail: true }).stdout.trim();
    const current = reviewWorktreeBranch(worktree);
    // 既にある枝の移動・削除とタグの作成・移動・削除も同じく止まる。
    const refs = refChanges(ctx, refsBefore, repoRefs(root), current, finished, task.id);
    const { createdBranches } = refs;
    const branchText = reviewerBranchText(task.id, current, createdBranches, refs);
    let text = null;
    if (headAfter !== entry.reviewHead) {
      text = `reviewer の起動の前後で review worktree（${reviewWorktreeOf(task.id)}）の HEAD が ${String(entry.reviewHead).slice(0, 12)} から ${headAfter.slice(0, 12) || "（読めない）"} に変わっています（reviewer が commit・checkout した）${branchText ? `。${branchText}` : ""}`;
    } else if (branchText) {
      text = branchText;
    } else {
      const modified = changedOutsideWorkStates(before, await outsideWorkStates(worktree, before.keys()));
      if (modified.length) text = `reviewer の起動の前後で review worktree（${reviewWorktreeOf(task.id)}）の work/ の外が ${modified.length} 件変わっています: ${modified.slice(0, 10).join(", ")}${modified.length > 10 ? " ほか" : ""}`;
    }
    if (text) {
      return { code: "reviewer-modified", block: true, dir, createdBranches, refChanges: refs, text:`${text}。reviewer はファイルを書かない約束です。証拠: ${dir}${exited ? `。元の停止（${exited.code}）: ${exited.text}` : ""}` };
    }
    if (exited) return exited;
    const output = reviewerOutputJson(launched.stdout);
    if (output.error === undefined) await writeJson(pathInside(root, `${dir}/reviewer.verdict.json`), output.json);
    problems = output.error !== undefined ? [output.error] : reviewVerdictProblems(output.json, review.template);
    if (problems.length) {
      entry.lastResult = "review-retry";
      await event(ctx, "review-output-invalid", { task: task.id, attempt, reviewAttempt: k, review: path, reasons: problems.slice(0, 20).map((problem) => cleanInline(problem).slice(0, 500)) });
      await save(ctx);
      continue;
    }
    const written = reviewRecord(review.template, output.json, { reviewer: launchProfiles().reviewer.agent, provider: ctx.provider, reviewerContext });
    await writeJson(pathInside(root, path), written);
    await event(ctx, "review", { task: task.id, attempt, reviewAttempt: k, status: written.status, review: path });
    if (written.status !== "pass") {
      const findings = [...(written.findings ?? []), ...written.results.filter((result) => result.status !== "pass").map((result) => `${result.id}: ${result.status}${result.note ? ` ${result.note}` : ""}`)].map((value) => cleanInline(value));
      return { path, dir, fail: { kind: "review", summary: `独立レビューが ${written.status}`, findings } };
    }
    return { path, dir };
  }
  return {
    code: "review-unusable", block: true, dir,
    text: `reviewer の出力が ${MAX_REVIEW_ATTEMPTS} 回とも使えませんでした（最後: ${problems.slice(0, 3).map((problem) => cleanInline(problem)).join(" / ").slice(0, 600)}）。証拠: ${evidenceDir(ctx, task.id, attempt)}-r${first}〜r${first + MAX_REVIEW_ATTEMPTS - 1}`,
  };
}

// git status（未追跡も 1 件ずつ）のうち work/ と .harness/runtime/（drive が prompt を置く所）の外の path。git が ignore するものは出ない。
function changedOutsideWork(root) {
  return pathsOutsideWork(gitRun(root, ["status", "--porcelain", "-z", "--untracked-files=all"]).stdout).filter((path) => !RUNTIME_PATH.test(path));
}
const RUNTIME_PATH = /^\.harness\/runtime(?:\/|$)/;

/**
 * root（reviewer の作業場所。review worktree）の git status に出る work/ の外の path（と extraPaths）ごとの状態の Map。
 * 状態はファイルの中身の sha256。無ければ "deleted"、ディレクトリなら "directory"、読めなければ "unreadable:<code>"。
 * extraPaths は起動前に出ていた path を渡す（reviewer が元に戻した・消した path も比べるため）。
 */
async function outsideWorkStates(root, extraPaths = []) {
  const states = new Map();
  for (const path of new Set([...changedOutsideWork(root), ...extraPaths])) states.set(path, await pathState(join(root, path)));
  return states;
}

async function pathState(absolute) {
  try {
    if ((await stat(absolute)).isDirectory()) return "directory";
    return sha256(await readFile(absolute));
  } catch (error) {
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "deleted" : `unreadable:${error?.code ?? "error"}`;
  }
}

/**
 * reviewer の起動の前後の状態（path → 状態の Map）を比べ、新しく現れた path・状態が変わった path・前にあって後に無い path を返す。
 * 前後で同じ状態の path（drive 自身が前から残したものなど）は返さない。
 */
export function changedOutsideWorkStates(before, after) {
  const changed = [];
  for (const [path, state] of after) if (!before.has(path) || before.get(path) !== state) changed.push(path);
  for (const path of before.keys()) if (!after.has(path)) changed.push(path);
  return changed;
}

/** `git status --porcelain -z` の出力から、work/ の外の path を返す（rename・copy は元の path も数える）。 */
export function pathsOutsideWork(porcelain) {
  const parts = String(porcelain ?? "").split("\0");
  const paths = [];
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && parts[index + 1]) paths.push(parts[(index += 1)]);
  }
  return [...new Set(paths)].filter((path) => path !== "work" && !path.startsWith("work/"));
}

/**
 * reviewer の stdout から最後の出力の JSON を取り出す。
 * Claude（`-p --output-format json`）は 1 つの JSON の `result`、Copilot（`--output-format json`）は jsonl の最後の
 * `type: "assistant.message"` の `data.content`（空でないもの）を最後の出力とし、その中の最後の ```json の囲み（無ければ最後の JSON の object）を読む。
 * 戻り値: { json }、読めなければ { error: 理由 }。
 */
export function reviewerOutputJson(stdout) {
  const message = lastMessage(stdout);
  if (message === null) return { error: "reviewer の最後の出力が見つからない（Claude の result も Copilot の assistant.message も無い）" };
  const fences = [...message.matchAll(/```json[^\n]*\n([\s\S]*?)```/g)];
  if (fences.length) {
    try { return { json: JSON.parse(fences.at(-1)[1]) }; }
    catch (error) { return { error: `最後の \`\`\`json の囲みを JSON として読めない: ${cleanInline(error.message).slice(0, 200)}` }; }
  }
  const objects = jsonObjects(message);
  if (!objects.length) return { error: "reviewer の最後の出力に JSON（```json の囲みか JSON の object）が無い" };
  return { json: objects.at(-1) };
}

function lastMessage(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && typeof value.result === "string" ? value.result : null;
  } catch { /* 1 つの JSON でなければ jsonl として読む */ }
  let content = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value?.type === "assistant.message" && typeof value.data?.content === "string" && value.data.content.trim()) content = value.data.content;
    } catch { /* 読めない行は飛ばす */ }
  }
  return content;
}

// 文章の中の、入れ子の外側にある JSON の object（読めたものだけ）を先頭から順に返す。
function jsonObjects(text) {
  const found = [];
  let index = 0;
  while ((index = text.indexOf("{", index)) !== -1) {
    let depth = 0, inString = false, escaped = false, end = -1;
    for (let cursor = index; cursor < text.length; cursor += 1) {
      const char = text[cursor];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === "\"") inString = false;
      } else if (char === "\"") inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}" && (depth -= 1) === 0) { end = cursor; break; }
    }
    if (end === -1) { index += 1; continue; }
    try {
      const value = JSON.parse(text.slice(index, end + 1));
      if (value && typeof value === "object" && !Array.isArray(value)) { found.push(value); index = end + 1; continue; }
    } catch { /* 読めなければ次の { から */ }
    index += 1;
  }
  return found;
}

/**
 * reviewer の出力の JSON の不正を日本語の文の配列で返す（空なら使える）。review は雛形（受入条件と artifactHashes）。
 * status が pass の時は、各 result が pass で、evidence が空でない配列で、全ての path が artifactHashes のキーにあることを求める
 * （受領証の検査 task-evidence.mjs と同じ条件を先に見る。drive は evidence を補ったり置き換えたりしない）。
 */
export function reviewVerdictProblems(verdict, review) {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) return ["出力の JSON が object ではない"];
  const problems = [];
  const show = (value) => (value === undefined ? "なし" : JSON.stringify(value));
  if (!["pass", "fail"].includes(verdict.status)) problems.push(`status が pass / fail ではない（${show(verdict.status)}）`);
  const ids = (review?.results ?? []).map((result) => result.id);
  const allowed = new Set(Object.keys(review?.artifactHashes ?? {}));
  if (!Array.isArray(verdict.results)) return [...problems, `results が配列ではない（受入条件 ${ids.join(", ")} ごとに 1 件ずつ要る）`];
  const counts = new Map();
  for (const result of verdict.results) {
    const id = result && typeof result === "object" ? result.id : undefined;
    if (!ids.includes(id)) { problems.push(`results に受入条件でない id がある（${show(id)}）。使える id: ${ids.join(", ")}`); continue; }
    counts.set(id, (counts.get(id) ?? 0) + 1);
    if (!["pass", "fail"].includes(result.status)) problems.push(`${id} の status が pass / fail ではない（${show(result.status)}）`);
    if (result.note !== undefined && typeof result.note !== "string") problems.push(`${id} の note が文字列ではない`);
    if (verdict.status === "pass") {
      if (result.status === "fail") problems.push(`status が pass なのに ${id} が fail`);
      if (!Array.isArray(result.evidence) || !result.evidence.length) problems.push(`${id} の evidence が空（status が pass の時は 1 つ以上の path が要る）`);
      else for (const path of result.evidence) if (typeof path !== "string" || !allowed.has(path)) problems.push(`${id} の evidence に使えない path がある: ${show(path)}（artifactHashes のキーではない）`);
    } else if (result.evidence !== undefined && (!Array.isArray(result.evidence) || result.evidence.some((path) => typeof path !== "string"))) {
      problems.push(`${id} の evidence が文字列の配列ではない`);
    }
  }
  for (const id of ids) {
    const count = counts.get(id) ?? 0;
    if (count !== 1) problems.push(count ? `${id} の result が ${count} 件ある（1 件だけにする）` : `${id} の result が無い`);
  }
  if (verdict.findings !== undefined && !(Array.isArray(verdict.findings) && verdict.findings.every((finding) => typeof finding === "string"))) problems.push("findings が文字列の配列ではない");
  return problems;
}

/**
 * 雛形に reviewer の結論を写した review JSON。出力から採るのは status・results[].status・evidence・note・findings だけ。
 * independent・reviewer・provider・reviewerContext は drive が起動の事実から入れる。scope・artifactHashes などの雛形の欄は出力から採らない。
 * verdict は reviewVerdictProblems が空を返したものに限る。
 */
export function reviewRecord(template, verdict, { reviewer, provider, reviewerContext }) {
  const byId = new Map(verdict.results.map((result) => [result.id, result]));
  const results = template.results.map(({ id }) => {
    const result = byId.get(id);
    return { id, status: result.status, evidence: Array.isArray(result.evidence) ? [...result.evidence] : [], ...(typeof result.note === "string" && result.note.trim() ? { note: result.note } : {}) };
  });
  const findings = Array.isArray(verdict.findings) ? verdict.findings.filter((finding) => finding.trim()) : [];
  return { ...template, status: verdict.status, independent: true, reviewer, provider, reviewerContext, results, ...(findings.length ? { findings } : {}) };
}

async function cleanup(ctx, entry) {
  const { root } = ctx;
  const worktree = join(root, entry.worktree);
  await rm(join(worktree, ".harness", "runtime", "drive"), { recursive: true, force: true }).catch(() => {});
  let removed = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    removed = gitRun(root, ["worktree", "remove", entry.worktree], { allowFail: true });
    if (removed.ok || !/EPERM|EBUSY|Permission denied|busy|being used|resource/i.test(`${removed.stderr} ${removed.error ?? ""}`)) break;
    await new Promise((done) => setTimeout(done, 250 * attempt));
  }
  // 枝は finalizeWorktree で「基点＋ work/ を含まない 0〜1 個の commit」に整えてあるので、ff で入れた枝は -d で消える。
  // squash で入れた枝（並行の task の merge で依頼の枝が進み ff できなかった時）だけは git から見て未 merge なので -d が通らない。
  // 内容は依頼の枝に入っている（本線の審判に合格した後）ので、その時に限って -D で消す。
  // forced は -D で実際に消した時だけ true（-D も失敗したら forced は false で、branchDeleted が消せたかを表す）。
  let branch = gitRun(root, ["branch", "-d", entry.branch], { allowFail: true });
  let forced = false;
  if (!branch.ok && (entry.merge?.mode === "squash" || entry.merged?.mode === "squash")) {
    branch = gitRun(root, ["branch", "-D", entry.branch], { allowFail: true });
    forced = branch.ok;
  }
  // 初めから無いもの（再開の後など）は消えたものとする。
  const worktreeRemoved = Boolean(removed?.ok) || !(await exists(worktree));
  const branchDeleted = branch.ok || !gitRun(root, ["rev-parse", "--verify", "-q", `refs/heads/${entry.branch}`], { allowFail: true }).ok;
  await event(ctx, "cleanup", { task: entry.branch.slice("drive/".length), worktreeRemoved, branchDeleted, forced, ...(worktreeRemoved ? {} : { detail: cleanInline(removed?.stderr ?? "").slice(0, 500) }) });
  return { worktreeRemoved, branchDeleted };
}

/**
 * review worktree（tmp/worktrees/<T>.review）を片付ける。2 回目の順番待ちの中で、reviewer の結果（pass・fail・止まる）を問わず呼ぶ。
 * 1) work/hook-events・work/log の差分を証拠（dir）の worktree-records.json へ写す。2) reviewer が work/ の外を変えていれば（reviewer-modified。
 * reviewer が commit して HEAD が動いた時・枝を作るか切り替えた時も）、reviewHead からの path と差分と、review worktree の今の枝の名前
 * （branch。detached なら null）と reviewer の間に新しくできた枝（createdBranches。runReviewer が数えたもの）、動いた枝（movedBranches: name・from・to）、
 * 消えた枝（deletedBranches: name・from）、タグの変化（createdTags: name・to、movedTags: name・from・to、deletedTags: name・from）を
 * 証拠の review-worktree-changes.json に残す。枝・タグは消さない・戻さない（worktree を消しても repo に残る。人が確かめて決める）。
 * 3) drive が切った使い捨ての detached の worktree なので、追跡済みの変更を今の HEAD に戻し（git restore --source=HEAD。reviewer の commit は
 * worktree と一緒に捨てる。差分は 2 に残る）、ignore されない未追跡のファイル（雛形・hook の記録・reviewer が足したもの）と .harness/runtime/drive を消す。
 * 4) git worktree remove（--force は使わない。cleanup と同じ再試行）。戻り値 { removed, detail? }。出来事 review-worktree（step: remove）に残す。
 */
async function removeReviewWorktree(ctx, id, entry, { attempt, dir, modified = false, createdBranches = [], refChanges: refs = null }) {
  const { root } = ctx;
  const relative = reviewWorktreeOf(id);
  const worktree = join(root, relative);
  if (!(await exists(worktree))) {
    gitRun(root, ["worktree", "prune"], { allowFail: true });
    await event(ctx, "review-worktree", { task: id, attempt, step: "remove", worktree: relative, removed: true });
    return { removed: true };
  }
  let records = [];
  let changes = null;
  try {
    if (dir && entry.reviewHead) records = await collectWorktreeRecords(ctx, worktree, entry.reviewHead, dir);
    // 比べる起点は reviewHead（reviewer が commit した分も入る）。読めなければ今の HEAD。
    const base = entry.reviewHead && gitRun(worktree, ["cat-file", "-e", `${entry.reviewHead}^{commit}`], { allowFail: true }).ok ? entry.reviewHead : "HEAD";
    const head = gitRun(worktree, ["rev-parse", "HEAD"], { allowFail: true }).stdout.trim();
    const pathspec = ["--", ".", ":(exclude)work", ":(exclude).harness/runtime"];
    const committed = base === "HEAD" ? [] : gitRun(worktree, ["diff", "--no-renames", "--name-only", "-z", base, ...pathspec], { allowFail: true }).stdout.split("\0").filter(Boolean);
    const outside = [...new Set([...committed, ...changedOutsideWork(worktree)])].sort();
    // review worktree の今の枝と、reviewer の間に新しくできた枝。worktree を消しても repo に残るので、名前を証拠に残す（drive は消さない）。
    const branch = reviewWorktreeBranch(worktree);
    // 既にある枝の移動・削除とタグの変化。キーを足すだけで、今までのキー（createdBranches など）は変えない。
    const refKeys = ["movedBranches", "deletedBranches", "createdTags", "movedTags", "deletedTags"];
    const refFields = Object.fromEntries(refKeys.map((key) => [key, Array.isArray(refs?.[key]) ? refs[key].map((item) => ({ ...item })) : []]));
    const refChanged = refKeys.some((key) => refFields[key].length);
    if (dir && (modified || outside.length || branch || createdBranches.length || refChanged || (entry.reviewHead && head !== entry.reviewHead))) {
      const diff = gitRun(worktree, ["diff", "--no-renames", base, ...pathspec], { allowFail: true }).stdout;
      changes = `${dir}/review-worktree-changes.json`;
      await writeJson(pathInside(root, changes), { schemaVersion: 1, reviewHead: entry.reviewHead ?? null, head: head || null, branch: branch || null, createdBranches: [...createdBranches], ...refFields, paths: outside, diff: redact(diff).slice(0, OUTPUT_LIMIT) });
    }
    gitRun(worktree, ["restore", "--source=HEAD", "--staged", "--worktree", "--", "."], { allowFail: true });
    const others = gitRun(worktree, ["ls-files", "--others", "--exclude-standard", "-z"], { allowFail: true }).stdout.split("\0").filter(Boolean);
    for (const path of others) await rm(pathInside(worktree, path, "review worktree"), { force: true });
    await rm(join(worktree, ".harness", "runtime", "drive"), { recursive: true, force: true });
  } catch { /* 片付けの途中の失敗は worktree remove の結果に任せる */ }
  let removed = null;
  for (let tries = 1; tries <= 3; tries += 1) {
    removed = gitRun(root, ["worktree", "remove", relative], { allowFail: true });
    if (removed.ok || !/EPERM|EBUSY|Permission denied|busy|being used|resource/i.test(`${removed.stderr} ${removed.error ?? ""}`)) break;
    await new Promise((done) => setTimeout(done, 250 * tries));
  }
  const ok = Boolean(removed?.ok) || !(await exists(worktree));
  const detail = ok ? undefined : cleanInline(removed?.stderr ?? removed?.error ?? "").slice(0, 500);
  await event(ctx, "review-worktree", { task: id, attempt, step: "remove", worktree: relative, removed: ok, records: records.length, ...(changes ? { changes } : {}), ...(detail ? { detail } : {}) });
  return ok ? { removed: true } : { removed: false, detail };
}

// ---- worktree の記録の扱い ------------------------------------------------------

// worktree の work/hook-events/・work/log/ の差分（追跡済みの変更と未追跡）を、証拠のフォルダーの worktree-records.json 1 つにまとめる。
// 元の path のまま写すと、hook の長いファイル名で証拠の path が Windows の 259 文字を超え、次の task の worktree add が落ちる。
// 合計 10 MiB（OUTPUT_LIMIT）を超える分は content を入れず omitted: "too-large" と書く。消えたファイル・ファイルでないものは飛ばす。
// 戻り値は content を入れた path の配列。対象が 0 件ならファイルを作らない。
async function collectWorktreeRecords(ctx, worktree, base, dir) {
  const paths = new Set();
  const tracked = gitRun(worktree, ["diff", "--name-only", "-z", base, "--", "work/hook-events", "work/log"], { allowFail: true });
  const untracked = gitRun(worktree, ["ls-files", "--others", "--exclude-standard", "-z", "--", "work/hook-events", "work/log"], { allowFail: true });
  for (const output of [tracked, untracked]) for (const path of output.stdout.split("\0").filter(Boolean)) paths.add(path);
  const files = [];
  let total = 0;
  for (const path of [...paths].sort()) {
    const source = join(worktree, path);
    let info;
    try { info = await stat(source); } catch { continue; } // 消えたファイルは写さない
    if (!info.isFile()) continue;
    if (info.size > OUTPUT_LIMIT - total) { files.push({ path, size: info.size, omitted: "too-large" }); continue; }
    let buffer;
    try { buffer = await readFile(source); } catch { continue; }
    if (buffer.length > OUTPUT_LIMIT - total) { files.push({ path, size: buffer.length, omitted: "too-large" }); continue; }
    total += buffer.length;
    files.push({ path, size: buffer.length, content: buffer.toString("utf8") });
  }
  if (!files.length) return [];
  await writeJson(pathInside(ctx.root, `${dir}/worktree-records.json`), { schemaVersion: 1, base, files });
  return files.filter((file) => "content" in file).map((file) => file.path);
}

async function denyRecords(ctx, worktree) {
  const directory = join(worktree, "work", "hook-events");
  let names = [];
  try { names = await readdir(directory); } catch { return []; }
  const records = [];
  for (const name of names.filter((value) => value.startsWith(`${ctx.state.id}-deny-`) && value.endsWith(".json")).sort()) {
    try { records.push(JSON.parse(await readFile(join(directory, name), "utf8"))); } catch { records.push({ reason: `読めない deny の記録: ${name}` }); }
  }
  return records;
}

/**
 * task の枝を「基点（base）＋ work/ を含まない 0〜1 個の commit」に整える。
 * implementer の commit（work/ を含むことがある）を reset --soft で基点まで畳み、work/ を基点に戻し、残りの変更を 1 つの commit にする。
 * 変更が無ければ commit しない（枝は基点のまま）。こうすると merge の前に止まっても、正味 0 の枝は `git branch -d` で消せ、
 * 実装が残る枝は -d が拒んで人に知らせる。凍結の検査（diffNames(base..branch)）の正味の差分は変わらない。
 */
async function finalizeWorktree(ctx, worktree, base, id, attempt) {
  gitRun(worktree, ["reset", "-q", "--soft", base]);
  // index の work/ を基点に戻す（基点に work/ が無い案件でも、implementer が commit した work/ を index から外す）。
  gitRun(worktree, ["reset", "-q", base, "--", "work"], { allowFail: true });
  gitRun(worktree, ["restore", `--source=${base}`, "--staged", "--worktree", "--", "work"], { allowFail: true });
  // 未追跡の work/ のファイル（hook の記録など。証拠へ写した後）は worktree から消す（残すと worktree remove が通らない）。
  const others = gitRun(worktree, ["ls-files", "--others", "--exclude-standard", "-z", "--", "work"], { allowFail: true }).stdout.split("\0").filter(Boolean);
  for (const path of others) await rm(pathInside(worktree, path, "worktree の記録"), { force: true });
  gitRun(worktree, ["add", "-A", "--", ".", ":(exclude)work"]);
  // prompt の置き場（.harness/runtime/）は案件の .gitignore にあるはず。無い案件でも commit に入れない。
  gitRun(worktree, ["reset", "-q", "--", ".harness/runtime"], { allowFail: true });
  if (stagedNames(worktree).length) gitRun(worktree, ["commit", "-q", "-m", `drive(${id}): attempt ${attempt}`]);
}

// ---- 局面 F（審判の全件・統合契約） --------------------------------------------

async function phaseF(ctx, tasks) {
  const { root, opts } = ctx;
  await event(ctx, "phase-f", { step: "start", tasks: tasks.map((task) => task.id) });
  let result;
  try { result = await verdictRun(ctx, ["--session", opts.session]); }
  catch (error) { return stop(ctx, "phase-f-verdict", `局面 F の審判を実行できません: ${cleanInline(error.message)}`); }
  const failedAcs = result.report.failed ?? [];
  await event(ctx, "verdict", { scope: "session", status: result.report.status, exitCode: result.exitCode, failed: failedAcs });
  if (result.exitCode !== 0) return stop(ctx, "phase-f-verdict", `局面 F: 審判の全件で合格しませんでした（${result.report.status}）。fail: ${failedAcs.join(", ") || cleanInline(result.report.reason ?? "")}`);
  const contracts = tasks.filter((task) => task.status === "done" && task.integration_contract && task.integration_contract !== "none");
  for (const task of contracts) {
    let checked;
    try {
      checked = await checkIntegration(root, task.integration_contract, { requireIntegrated: true, expectedRelease: task.integration_release === "none" ? undefined : task.integration_release, expectedEnvironment: task.integration_environment === "none" ? undefined : task.integration_environment });
    } catch (error) { checked = { valid: false, error: error.message }; }
    if (!checked.valid) return stop(ctx, "phase-f-integration", `局面 F: task ${task.id} の統合契約 ${task.integration_contract} が合格しません${checked.error ? `（${cleanInline(checked.error)}）` : ""}。`);
  }
  const integration = contracts.length ? `統合契約 ${contracts.length} 件 合格` : "統合契約なし";
  await event(ctx, "phase-f", { step: "pass", verdict: "pass", integration });
  ctx.state.status = "awaiting-human";
  ctx.state.reason = null;
  await save(ctx);
  await event(ctx, "awaiting-human", {});
  await checkpoint(ctx, { summary: `局面 F: 審判 全件 pass・${integration}`, next: "あなたの番: 統合を確認し、release-work へ進む", blocker: "人の確認待ち（局面 F の後。release-work の前）" });
  commitRecords(ctx, "drive: 局面 F の記録");
  return { exitCode: 0, report: report(ctx) };
}

// ---- 止まる ----------------------------------------------------------------------

// merge 済みで止まった時の、人が直す原因。打ち直しは本線の審判と独立レビューから再開する（mergedNext）。
// post-merge-verdict・review-unusable・seal-failed・reviewer-modified は merge の後にしか起きないので、ここだけに持つ（NEXT には無い）。
const MERGED_CAUSE = {
  "post-merge-verdict": "本線の審判で合格しなかった検査のログ（work/evidence/verdict/）を確かめて依頼の枝で直して commit し",
  "design-heading-missing": "設計書の節に task ID か AC を書いて commit し",
  "too-many-artifacts": "変更ファイルの数を確かめて task を分けるか減らし",
  "dependency-stale": "依存先の task の受領証が古くなった理由（task reverify、done_when・受入条件・要件の変更）を確かめて直し",
  "provider-exit": "reviewer の出力（work/evidence/drive/）を確かめ",
  "budget-iterations": "結果を確かめ（上限は打ち直しで取り直し）",
  "budget-wall": "結果を確かめ（上限は打ち直しで取り直し）",
  "budget-ledger": "予算の方針（work/budgets/headless-policy.json）を見直し",
  "review-unusable": "reviewer の出力（work/evidence/drive/ の reviewer.stdout.txt）と jsonl の review-output-invalid の理由を確かめ",
  "reviewer-modified": "reviewer が変えたファイル（停止理由の文言。review worktree の分は証拠の review-worktree-changes.json、本線の分は git status）を確かめて本線に残ったものは戻し、review worktree で作られた枝があれば停止理由の文言のとおりに中身を確かめて要らなければ -d で消し（-d が拒めば残して捨てるかは人が決める。reviewer が切り替えただけの前からある枝は消さない）、reviewer が動かした・消した前からある枝とタグの変化は停止理由の文言の元の commit を見て戻すかを人が決め（消えた枝は git branch <名前> <元の commit> で戻せる。強制の操作は使わない）",
  "seal-failed": "受領証を作れなかった理由（停止理由の文言）を確かめ、reviewer の間に変わった要件・設計・成果物・方針を戻すか直し",
};
function mergedNext(code, cleaned) {
  const cause = MERGED_CAUSE[code] ?? "停止理由を確かめて直し";
  return `人が${cause}、task が blocked なら ready に戻して同じ drive を打つと、本線の審判と独立レビューから再開する（実装は merge 済み。${cleaned ? "worktree と drive/ の枝は drive が片付けた" : "drive が消せなかった worktree と drive/ の枝は人が片付ける"}）`;
}

// merge の前に止まった時の次にやること。merge の前後どちらでも起きる理由（design-heading-missing・dependency-stale）は、原因の文を MERGED_CAUSE と共有する。
const NEXT = {
  prerequisite: "停止理由の前提（承認・審判・git の状態・task・Windows の path の長さ）を整えてから、同じ drive を打ち直す",
  "nothing-runnable": "blocked の task か依存待ちを解き（task update --status ready）、同じ drive を打ち直す",
  "provider-missing": "claude か copilot を入れるか --provider を指定して打ち直す",
  "provider-exit": "provider の出力（work/evidence/drive/）を確かめ、worktree と drive/ の枝を片付けてから打ち直す",
  "hook-deny": "hook が止めた操作（work/evidence/drive/ の worktree-records.json の work/hook-events/ の記録）を確かめ、task を直して ready に戻し、worktree と drive/ の枝を片付けてから打ち直す",
  "frozen-changed": "凍結したファイルを変えた実装を確かめ、worktree と drive/ の枝を片付けてから打ち直す（検査を変えるなら verdict revise）",
  "touches-outside": "宣言の外のファイルを変えた実装を確かめ、宣言を広げるなら task update --touches（blocked の間）で直し、どちらの場合も worktree と drive/ の枝を片付けてから task を ready に戻して打ち直す（implementer から作り直す）",
  "verdict-stale": "verdict status で要件・固定したファイルの変化を確かめ、verdict revise から承認を取り直す",
  "merge-conflict": "衝突したファイルを直し、task を ready に戻し、worktree と drive/ の枝を片付けてから打ち直す",
  "retry-limit": "失敗の記録（work/drive/ と work/evidence/drive/）を確かめて原因を直し、task を ready に戻し、worktree と drive/ の枝を片付けてから打ち直す",
  "budget-iterations": "結果を確かめ、続けるなら worktree と drive/ の枝を片付けてから同じ drive を打ち直す（上限は取り直し）",
  "budget-wall": "結果を確かめ、続けるなら worktree と drive/ の枝を片付けてから同じ drive を打ち直す（上限は取り直し）",
  "budget-ledger": "予算の方針（work/budgets/headless-policy.json）を見直してから打ち直す",
  "design-heading-missing": `人が${MERGED_CAUSE["design-heading-missing"]}てから、同じ drive を打ち直す`,
  "dependency-stale": `人が${MERGED_CAUSE["dependency-stale"]}てから、同じ drive を打ち直す`,
  "too-many-artifacts": "task を小さく分けてから打ち直す",
  "phase-f-verdict": "局面 F で落ちた AC を確かめ、直す task を足してから打ち直す",
  "phase-f-integration": "統合契約を確かめて直してから打ち直す",
  "vscode-handoff": "VS Code の Agents window で worktree を開いて実装する",
  once: "結果を確かめ、続けるなら同じ drive を打つ",
  error: "停止理由を確かめてから打ち直す",
};

/**
 * 1 つの task の停止。task を blocked にする（block の時）のはここで今どおり行い、停止を ctx.stops に積むだけで drive は終えない。
 * drive は動いている task が全部終わってから finishStops で 1 回だけ止まる。戻り値は lane の停止の印（truthy）。
 */
async function stopTask(ctx, code, text, options = {}) {
  const { task, block = false } = options;
  // blocked にする await の間に選び直しが重ならないよう、先に積む（文言は後から足す）。
  const entry = { code, text, options: { ...options, block: false } };
  ctx.stops.push(entry);
  if (block && task) {
    try { await transition(ctx, task, "blocked", `駆動役が止めた（${code}）: ${cleanInline(text).slice(0, 300)}`); }
    catch (error) { entry.text = `${text}（task を blocked にできません: ${cleanInline(error.message)}）`; }
  }
  return { code };
}

/** 積んだ停止のうち最初の理由・文言で drive を止める。他の停止は文言に並べ、状態の stops に全部を残す。 */
function finishStops(ctx) {
  const [first, ...others] = ctx.stops;
  const rest = others.length ? `（同時に動いていた task も止まりました: ${others.map((item) => `${item.options.task ?? "-"}（${item.code}）: ${cleanInline(item.text).slice(0, 300)}`).join(" / ")}）` : "";
  return stop(ctx, first.code, `${first.text}${rest}`, first.options);
}

/** 積んだ停止（{ code, text, options: { task } }）を状態の stops の形にする。 */
function stopsRecord(stops) {
  return stops.map((item) => ({ ...(item.options?.task ? { task: item.options.task } : {}), code: item.code, text: cleanInline(redact(item.text)).slice(0, 2000) }));
}

async function stop(ctx, code, text, { task, block = false, commit = true, merged = false, cleaned = false, worktreeHint: withHint = true } = {}) {
  if (block && task) {
    try { await transition(ctx, task, "blocked", `駆動役が止めた（${code}）: ${cleanInline(text).slice(0, 300)}`); }
    catch (error) { text = `${text}（task を blocked にできません: ${cleanInline(error.message)}）`; }
  }
  ctx.state.status = "stopped";
  ctx.state.reason = { code, text: cleanInline(redact(text)).slice(0, 2000) };
  // 停止の一覧。task の停止を積んだ時はその全部、それ以外（前提・局面 F・--once など）はこの停止 1 つ。
  ctx.state.stops = stopsRecord(ctx.stops.length ? ctx.stops : [{ code, text, options: { task } }]);
  await save(ctx);
  await event(ctx, "stop", { reason: ctx.state.reason, ...(task ? { task } : {}), ...(ctx.state.stops.length > 1 ? { stops: ctx.state.stops } : {}) });
  const worktreeHint = withHint && task && ctx.state.tasks[task] && code !== "once" && !cleaned ? `（${ctx.state.tasks[task].worktree}・${ctx.state.tasks[task].branch}。${cleanupSteps(task, ctx.branch)}）` : "";
  await checkpoint(ctx, {
    summary: `駆動役が止まりました（${code}）${task ? ` task ${task}` : ""}: ${ctx.state.reason.text}`.slice(0, 1800),
    next: `あなたの番: ${merged ? mergedNext(code, cleaned) : NEXT[code] ?? NEXT.error}${worktreeHint}`,
    blocker: `駆動役の停止（${code}）: ${ctx.state.reason.text}`.slice(0, 1800),
  });
  if (commit) commitRecords(ctx, `drive: 停止の記録（${code}）`);
  return { exitCode: code === "once" ? 0 : 1, report: report(ctx) };
}

async function checkpoint(ctx, { summary, next, blocker }) {
  const original = console.log;
  console.log = () => {}; // checkpointSession は path を標準出力に出す。drive の標準出力は JSON だけにする。
  try { await checkpointSession(ctx.root, { id: ctx.opts.session, summary: redact(summary), next: redact(next), ...(blocker ? { blocker: redact(blocker) } : {}) }); }
  catch (error) { await event(ctx, "checkpoint", { ok: false, error: cleanInline(error.message).slice(0, 500) }).catch(() => {}); }
  finally { console.log = original; }
}

function report(ctx) {
  const state = ctx.state;
  return {
    status: state.status, session: state.session, driveId: state.id, provider: state.provider, branch: state.branch, reason: state.reason,
    iterations: state.iterations.length, tasks: state.tasks, ...(state.stops ? { stops: state.stops } : {}),
    // モデルの段を使う drive だけ、主モデルが要求と違う（mismatch）・読めない（unknown）implementer の起動の数を出す。
    ...(ctx.routing?.steps.length ? { modelWarnings: { ...ctx.modelWarnings } } : {}),
    state: repoRelative(ctx.root, ctx.statePath), events: repoRelative(ctx.root, ctx.eventsPath),
  };
}

// ---- 上限と起動 ------------------------------------------------------------------

function budgetState(ctx) {
  const state = ctx.state;
  return {
    provider: ctx.provider, id: state.id, sessionId: state.session,
    budgets: { maxUsd: state.budgets.maxUsd ?? null, maxAiCredits: state.budgets.maxAiCredits ?? null },
    budgetBinding: state.budgetBinding ?? undefined,
    iterations: state.iterations.map((iteration) => ({ number: iteration.number, budgetReservation: iteration.budgetReservation })),
  };
}

/**
 * あと何回 provider を起こせるかの見込み。反復の上限の残り（iterationsLeft）と台帳の残り（loopBudgetRoom。制限が無ければ Infinity）の小さい方。
 * 読むだけで予約しない（予約は budgetGate が正本）。vscode は provider を起こさない（実装を人へ渡して止まる）ので制限なし。
 */
async function launchRoom(root, budget, iterationsLeft) {
  if (budget.provider === "vscode") return Infinity;
  const ledger = await loopBudgetRoom(root, budget);
  return Math.max(0, Math.min(iterationsLeft, ledger ?? Infinity));
}

/**
 * 動いている lane があるときに、もう 1 つ task を起こせるかの材料。戻り値 { room, reserved, error? }。
 * reserved は動いている lane がまだ使う起動の見込み（lane ごとに implementer と reviewer のうち、起こしてからまだ 1 回も起こしていない役の数）。
 * 予約と同じ順番待ち（budget）の中で読むので、状態の iterations と台帳が食い違わない（他の drive の予約が割り込んでも、予約が正本で安全側）。
 * 見込みを読めない時は room を null で返す（呼び出し側は起こさない。動いている task を done まで通すことを優先する）。
 */
function laneRoom(ctx, laneStarts) {
  return ctx.serial.budget(async () => {
    const state = ctx.state;
    let reserved = 0;
    for (const [id, start] of laneStarts) {
      // 役ごとに 1 回でも起こしていれば済みとする（implementer の打ち直しで reviewer の分を食わない）。
      const roles = new Set(state.iterations.slice(start).filter((iteration) => iteration.task === id).map((iteration) => iteration.role));
      reserved += ["implementer", "reviewer"].filter((role) => !roles.has(role)).length;
    }
    try {
      return { room: await launchRoom(ctx.root, budgetState(ctx), state.budgets.maxIterations - state.iterations.length), reserved };
    } catch (error) {
      return { room: null, reserved, error: cleanInline(error.message).slice(0, 500) };
    }
  });
}

// 反復の番号の決定と予約は 1 つずつ（並行の task が同じ番号を使わない）。戻り値の iteration を launch が記録する。
function budgetGate(ctx, role, task, attempt) {
  return ctx.serial.budget(() => budgetGateLocked(ctx, role, task, attempt));
}

async function budgetGateLocked(ctx, role, task, attempt) {
  const state = ctx.state;
  if (state.iterations.length >= state.budgets.maxIterations) {
    await event(ctx, "budget", { kind: "iterations", used: state.iterations.length, limit: state.budgets.maxIterations });
    return { code: "budget-iterations", text: `反復の上限（${state.budgets.maxIterations}）に達しました。次の起動（task ${task} の ${role}）はしません。` };
  }
  const remaining = state.budgets.maxWallMinutes * 60_000 - (ctx.now() - ctx.startMs);
  if (remaining <= 0) {
    await event(ctx, "budget", { kind: "wall", limitMinutes: state.budgets.maxWallMinutes });
    return { code: "budget-wall", text: `壁時計の上限（${state.budgets.maxWallMinutes} 分）に達しました。次の起動（task ${task} の ${role}）はしません。` };
  }
  const number = state.iterations.length + 1;
  let reservation;
  try { reservation = await reserveLoopBudget(ctx.root, budgetState(ctx), number); }
  catch (error) {
    await event(ctx, "budget", { kind: "ledger", error: cleanInline(error.message) });
    return { code: "budget-ledger", text: `予算の台帳に予約できません: ${cleanInline(error.message)}` };
  }
  const iteration = { number, role, task, attempt, budgetReservation: reservation ?? null };
  state.iterations.push(iteration);
  await save(ctx);
  if (reservation) await event(ctx, "budget", { kind: "reservation", iteration: number, reservation });
  return { timeoutMs: Math.max(1000, Math.min(state.budgets.maxProcessMinutes * 60_000, remaining)), iteration };
}

// launchRoot: reviewer の起動の表（LAUNCH_TABLE の cwd: "root"）が cwd にする場所。reviewer は review worktree、既定は本線。
// routing: implementer の段（model-routing の plan の戻り値）。reviewer は渡さない（継承）。
// copilot は --usage-output-file を証拠のフォルダー（本線の work/evidence/drive/…/<role>.usage.json）に書かせ、実際のモデルと費用を読む。
async function launch(ctx, role, { task, attempt, promptPath, cwd, timeoutMs, dir, iteration = null, extraEnv = {}, launchRoot = ctx.root, routing = null }) {
  const { root, state } = ctx;
  const plan = routing ?? { step: null, model: null, effort: null, fallbackToInherit: false };
  const usageFile = ctx.provider === "copilot" ? join(root, dir, `${role}.usage.json`) : undefined;
  let launched;
  try {
    launched = launchArgs({
      provider: ctx.provider, role, executable: ctx.executable, promptPath, cwd, root: launchRoot,
      maxUsd: state.budgets.maxUsd, maxAiCredits: state.budgets.maxAiCredits,
      env: process.env, driveId: state.id, sessionId: state.session, task, platform: ctx.platform,
      model: plan.model, effort: plan.effort, usageFile,
    });
  } catch (error) {
    return { code: error.code === "vscode-handoff" ? "vscode-handoff" : "provider-exit", text: `${role} を起こせません: ${cleanInline(error.message)}` };
  }
  Object.assign(launched.env, extraEnv);
  // 前の起動の usage のファイルを読み違えないよう、起動の前に消す（同じ path は同じ試行・同じ回だけ）。
  if (usageFile) {
    await mkdir(dirname(usageFile), { recursive: true });
    await rm(usageFile, { force: true });
  }
  // 予約は budgetGate が返したもの（iterations.at(-1) は並行の他の task の予約のことがある）。
  await event(ctx, "launch", { task, attempt, role, argv: launched.display, cwd: repoRelative(root, launched.cwd) || ".", reservation: iteration?.budgetReservation ?? null });
  const started = Date.now();
  const result = await ctx.run(launched.command, launched.args, {
    cwd: launched.cwd, env: launched.env, timeout: timeoutMs, maxBuffer: OUTPUT_LIMIT, windowsVerbatimArguments: launched.windowsVerbatimArguments,
  });
  const durationMs = Math.max(0, Date.now() - started);
  // copilot の JSONL は、推論の行・推論の鍵・読めない行を除いてから保存する（probe と同じ関数）。
  // 後で読む結論（assistant.message の data.content）と費用（result の usage.premiumRequests）は除いた後にも残る。claude の出力は変えない。
  const raw = String(result?.stdout ?? "");
  const cleaned = ctx.provider === "copilot" ? sanitizedCopilotEvents(raw) : null;
  const stdout = redact(cleaned ? copilotJsonl(cleaned.events) : raw).slice(0, OUTPUT_LIMIT), stderr = redact(String(result?.stderr ?? "")).slice(0, OUTPUT_LIMIT);
  await writeText(join(root, dir, `${role}.stdout.txt`), stdout);
  await writeText(join(root, dir, `${role}.stderr.txt`), stderr);
  // copilot で捨てた行は数を出来事に残す。読めない行のうち JSON の形でないもの（CLI の平文のエラーなど）は、
  // 先頭の UNREADABLE_SAMPLE_LINES 行を redact して UNREADABLE_SAMPLE_CHARS 文字で切り、別のファイルに残す。
  // `{`・`[` で始まる行は途中で切れた JSON（推論を含みうる）なので数だけにする。
  let dropped = {};
  if (cleaned) {
    dropped = { droppedUnreadableLines: cleaned.unreadable, droppedReasoningLines: cleaned.privateLines };
    const sample = cleaned.unreadableLines.filter((line) => !/^\s*[{[]/.test(line)).slice(0, UNREADABLE_SAMPLE_LINES).map((line) => redact(line).slice(0, UNREADABLE_SAMPLE_CHARS));
    if (sample.length) {
      const samplePath = `${dir}/${role}.stdout-unreadable.txt`;
      await writeText(join(root, samplePath), `${sample.join("\n")}\n`);
      dropped.unreadableSample = samplePath;
    }
  }
  const exitCode = Number.isInteger(result?.status) ? result.status : -1;
  const used = await modelRecord(ctx.provider, stdout, usageFile, plan);
  await event(ctx, "exit", { task, attempt, role, exitCode, durationMs, outputSha256: sha256(`${stdout}\n${stderr}`), ...dropped, ...costOf(stdout), ...used });
  return {
    exitCode, stdout, resolvedModels: used.resolvedModels, primaryModel: used.primaryModel, modelMatch: used.modelMatch,
    error: result?.error ?? (result?.signal ? `signal ${result.signal}` : null),
  };
}

// exit の記録に足す、要求したモデルと実際に動いたモデル。読めなければ null と unknown（0 や推測で埋めない）。
// requestedModel・requestedEffort は付けた旗の値（付けなければ null = 継承）。step は使った段（1 から。継承なら null）。
// primaryModel は主モデル（claude は init の model か費用が最大のモデル、copilot は usage の nano AIU が最大のモデル）。照合は主モデルで行う。
async function modelRecord(provider, stdout, usageFile, plan) {
  let usage = null;
  if (usageFile) {
    try { usage = await readFile(usageFile, "utf8"); } catch { usage = null; }
  }
  const { resolvedModels, primaryModel, costByModel } = modelsUsed(provider, { stdout, usage });
  return {
    requestedModel: plan.model ?? null, requestedEffort: plan.effort ?? null, step: plan.step ?? null, fallbackToInherit: plan.fallbackToInherit === true,
    resolvedModels, primaryModel, costByModel, modelMatch: modelMatch(plan.model ?? null, resolvedModels, primaryModel),
  };
}

// provider の stdout から費用を拾う。claude の `--output-format json` は 1 つの JSON（total_cost_usd は USD）。
// copilot の `--output-format json` は JSONL（1 行 1 JSON）で、最後の `type: "result"` 行の usage.premiumRequests に回数が出る
//。premiumRequests は USD でも AI credits でもないので、costUsd・credits と混ぜず別の欄に置く。
export function costOf(stdout) {
  const text = String(stdout ?? "");
  try {
    const value = JSON.parse(text);
    const out = {};
    if (typeof value?.total_cost_usd === "number") out.costUsd = value.total_cost_usd;
    if (typeof value?.credits === "number") out.credits = value.credits;
    return out;
  } catch { /* 1 つの JSON でなければ JSONL として読む */ }
  let result = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value?.type === "result") result = value;
    } catch { /* 読めない行は飛ばす */ }
  }
  const premiumRequests = result?.usage?.premiumRequests;
  return typeof premiumRequests === "number" && Number.isFinite(premiumRequests) ? { premiumRequests } : {};
}

// ---- prompt -----------------------------------------------------------------------

// シェルの打ち方の約束。claude は許可（--allowedTools）を ; && || | で分けた部分ごとに照合し、
// 一覧に無い部分が 1 つでもあると全体を断るので、1 回の呼び出しに 1 本だけ打たせる。両役割・両 provider で共通。
function shellRules(place) {
  return [
    `- シェル（Bash）の 1 回の呼び出しに打つコマンドは 1 本だけ。\`;\`・\`&&\`・\`||\`・\`|\` でつながず、\`cd\` もしない（作業フォルダーは既に${place}）。許可はつないだ部分ごとに照合され、一覧に無い部分（\`echo\` など）が 1 つでも入ると全体が断られる。`,
    "- 終了コードと出力は結果に出るので、`echo $?` や `2>&1 | tail` を足さない。",
  ];
}

async function implementerPrompt(ctx, task, attempt, feedback) {
  const S = ctx.opts.session;
  const verdict = await readVerdict(ctx.root, S);
  const checks = (verdict?.items ?? []).filter((item) => acIds(task, ctx.format3).includes(item.ac))
    .flatMap((item) => item.checks.map((check) => `- ${item.ac}（${check.kind}）: ${check.kind === "manual" ? `人が確かめる: ${check.note ?? ""}` : `\`${check.argv.join(" ")}\``}`));
  const lines = [
    `# 駆動役（drive）の実装役への指示 — task ${task.id}（試行 ${attempt}）`,
    "",
    "あなたは駆動役が起こした実装役です。この worktree（今の作業フォルダー）の中だけで実装します。",
    "",
    `- 作業記録: ${S}`,
    `- task: ${task.id} — ${task.title}`,
    `- 完了の条件（done_when）: ${task.done_when}`,
    `- 要件: ${task.requirement}`,
    `- 設計: ${task.architecture}`,
    "",
    "## 審判の検査（この task の受入条件）",
    "",
    ...(checks.length ? checks : ["- （検査の登録がありません）"]),
    "",
    "## 約束",
    "",
    `- \`node tools/harness.mjs verdict run --session ${S} --task ${task.id}\` を worktree の中で実行し、終了 0 になるまで直す。`,
    "- `work/` は触らない（記録は本線の駆動役が持つ）。受入条件・審判の検査ファイル・方針・予算を変えない。",
    `- 要件（${task.requirement}）・設計書（${task.architecture}）を変えない。足りなければ変えずに止まり、足りない点を最後の出力で報告する（変えると駆動役が merge の前に止める）。`,
    // ファイルの glob を宣言した task だけ（touches-outside の検査と同じ条件）
    ...(outsideTouches([], task.touches).checked
      ? [`- 変えてよいファイルは touches の宣言（${task.touches.map((value) => `\`${value}\``).join(", ")}）の中だけ。外を変えると駆動役が merge の前に止める（\`work/\` は除く）。`]
      : []),
    ...shellRules(" worktree"),
    "- ファイルを見る・探すのは Read / Grep / Glob、書くのは Edit / Write（フォルダーは Write が作るので `mkdir`・`cat >` は使わない）。",
    "- 終わったら変更を commit する。`git add -A` と `git commit -m \"…\"` は別々の呼び出しで打つ。push はしない。",
    "- commit に `work/` を入れなくてよい（`verdict run` や hook が worktree の `work/` に書いた記録は、駆動役が基点へ戻して 1 つの commit に整える）。",
    "- 本番への接続・配備・権限の変更はしない。",
  ];
  if (feedback) {
    lines.push("", "## 前回の失敗（再試行）", "", `- ${feedback.summary}`);
    if (feedback.failed?.length) lines.push(`- fail の受入条件: ${feedback.failed.join(", ")}`);
    for (const log of feedback.logs ?? []) {
      let tail = "";
      try { tail = (await readFile(pathInside(ctx.root, log.log), "utf8")).split(/\r?\n/).slice(-20).join("\n"); } catch { tail = "（ログを読めません）"; }
      lines.push(`- ${log.ac} の検査の終了コード ${log.exitCode}（ログ ${log.log} の末尾）:`, "", "```text", tail, "```");
    }
    for (const finding of feedback.findings ?? []) lines.push(`- 独立レビューの所見: ${finding}`);
  }
  return `${lines.join("\n")}\n`;
}

// reviewer の prompt。ファイルを書かせず、最後の出力に JSON を出させる。evidence に使える path を列挙する。
// problems は前回（k - 1 回目）の出力の不正。空でなければ再試行の節を足す。
function reviewerPrompt(ctx, task, { attempt, k, path, review, problems }) {
  const S = ctx.opts.session;
  const ids = review.template.results.map((result) => result.id);
  const allowed = Object.keys(review.template.artifactHashes);
  const verdict = verdictFile(S);
  const example = { status: "pass", results: ids.map((id) => ({ id, status: "pass", evidence: [allowed[0] ?? "<下の一覧の path>"], note: "確かめたこと" })), findings: [] };
  const lines = [
    `# 駆動役（drive）の独立レビューの指示 — task ${task.id}（試行 ${attempt}・レビュー ${k} 回目）`,
    "",
    "あなたは実装に関わっていない独立の確認役です。ファイルを書かない・コードを変えない。review JSON にも書き込まず、結論は最後の出力に JSON で出してください。review JSON へ写すのは駆動役です。",
    "",
    `- review JSON（読むだけ）: ${path}（環境変数 HARNESS_DRIVE_REVIEW にも同じ path）`,
    `- task: ${task.id} — ${task.title}`,
    `- 完了の条件（done_when）: ${task.done_when}`,
    `- 受入条件: ${ids.join(", ")}`,
    review.headings.length ? `- 設計の見出し: ${review.headings.join(" / ")}` : `- 設計: ${task.architecture}（機能の文書の全体。受領証が文書の hash を固定する）`,
    `- 成果物: ${review.artifacts.join(", ")}`,
    `- 審判の記録: ${verdict}（検査のログは work/evidence/verdict/${S}/。ログは読んでよいが evidence には書かない）`,
    `- 審判の記録のキー（${verdict}）の artifactHashes の値は \`task-verdict:\` で始まる、この task の受入条件の部分の digest で、\`evidence hashes\` の sha256 とは一致しない。審判の記録は中身（この task の受入条件の result）で確かめる。`,
    `- 作業フォルダー: review worktree（今の cwd。${reviewWorktreeOf(task.id)}）。merge と本線の審判の後の本線の状態を切ったもので、ここに書いても本線には入らないが、書かない約束は同じ（書くと駆動役が止める）。検査を回し直す時は \`cd\` を付けずに、そのままコマンドを打つ（例: \`node --test tests/x.test.mjs\`）。`,
    "- git の枝・タグを作る・動かす・消す・切り替える操作と、commit・checkout をしない（すると駆動役が止める）。枝とタグは review worktree を消しても repo に残る。",
    "",
    "## コマンドの打ち方",
    "",
    ...shellRules(" review worktree"),
    "- ファイルを見る・探すのは Read / Grep / Glob（`cat`・`head`・`grep` は使わない）。",
    "- sha256 を確かめる時は `node tools/harness.mjs evidence hashes --path <相対 path>` を単独で打つ（読み取り専用。`--path` は繰り返せる。`sha256sum` は使わない）。",
    "- 境界値などを実行で確かめる時は `node -e \"…\"` を単独で打つ。",
    "",
    "## やること",
    "",
    "1. review JSON を読み、scope（受入条件と設計）と成果物・検査の証拠を突き合わせる。",
    "2. 受入条件ごとに pass か fail を決める。",
    "3. 最後のメッセージの末尾に、次の形の JSON を ```json の囲みで 1 つだけ置く:",
    "",
    "```json",
    JSON.stringify(example, null, 2),
    "```",
    "",
    "- `status`: `pass` か `fail`。1 つでも fail なら `fail`。",
    `- \`results\`: 受入条件（${ids.join(", ")}）ごとにちょうど 1 件。各 \`status\` は \`pass\` か \`fail\`。\`note\` は任意。`,
    "- `evidence`: `pass` の根拠にした path。使ってよいのは次の一覧（review JSON の `artifactHashes` のキー）だけ:",
    ...allowed.map((key) => `  - ${key}`),
    `- 審判のログを根拠にした時は、ログの path ではなく審判の記録（${verdict}）を挙げる。`,
    "- 不合格の時は `findings` に理由を書く（文字列の配列）。",
    "- `scope`・`artifactHashes`・`reviewer`・`provider`・`reviewerContext` などの欄は出さない（駆動役が入れる）。",
  ];
  if (problems.length) {
    lines.push("", `## 前回（${k - 1} 回目）の出力の不正`, "", "前回の出力は次の理由で使えませんでした。上の形と一覧に合わせて出し直してください。", "", ...problems.slice(0, 20).map((problem) => `- ${cleanInline(problem)}`));
  }
  return `${lines.join("\n")}\n`;
}

// ---- 試運転（--dry-run） ------------------------------------------------------------

async function dryRun(ctx) {
  const { root, opts } = ctx;
  const pre = await prerequisites(ctx, { dryRun: true });
  if (!pre.ok) return { exitCode: 1, report: { status: "dry-run", session: opts.session, ok: false, reason: { code: pre.code, text: pre.text } } };
  // 次に起こす task の組（上限まで）と、起こせない task の理由。next は組の最初の task（起動引数はその task のもの）。
  const selected = selectTasks(pre.records, opts.session, { limit: opts.maxParallel, format3: ctx.format3 });
  const picked = await dryRunRoom(ctx, selected);
  const task = picked.start[0] ?? null;
  // Windows の path の長さ（前提検査の 1 つ）。本番と同じ判定で、選ばれた task の worktree が作れなければ prerequisite で止まる（provider を問わない。vscode も worktree を作る）。
  for (const record of picked.start) {
    const tooLong = worktreePathProblem(ctx, worktreeOf(record.id));
    if (tooLong) return { exitCode: 1, report: { status: "dry-run", session: opts.session, ok: false, next: record.id, reason: { code: "prerequisite", text: tooLong } } };
  }
  const out = {
    status: "dry-run", session: opts.session, ok: true, provider: ctx.provider, branch: ctx.branch, next: task ? task.id : null, phase: task ? "task" : "phase-f",
    maxParallel: opts.maxParallel, parallel: picked.start.map((record) => record.id), holds: picked.holds,
  };
  // モデルの段の設定は試運転でも検査する（誤りは本番と同じく前提で止まる）。
  const routing = await modelRouting(ctx);
  if (routing.error) return { exitCode: 1, report: { status: "dry-run", session: opts.session, ok: false, reason: { code: "prerequisite", text: routing.error } } };
  if (task && ctx.provider !== "vscode") {
    const worktree = join(root, worktreeOf(task.id));
    // 1 回目かは本番と同じく drive をまたいで判定する（前に起こした task は継承）。
    const prior = (await priorLaunches(ctx, await readPrevious(ctx))).get(task.id) ?? null;
    const plan = routing.router.plan(task, { first: prior === null, clear: isClearTask(task), priorStep: prior?.step ?? null });
    const launched = launchArgs({
      provider: ctx.provider, role: "implementer", executable: ctx.executable,
      promptPath: join(worktree, ".harness", "runtime", "drive", `${task.id}-1.implementer.prompt.md`), cwd: worktree, root,
      maxUsd: opts.maxUsd, maxAiCredits: opts.maxAiCredits, env: process.env, driveId: "drive-dry-run", sessionId: opts.session, task: task.id, platform: ctx.platform,
      model: plan.model, effort: plan.effort, usageFile: ctx.provider === "copilot" ? join(root, evidenceDir(ctx, task.id, 1), "implementer.usage.json") : undefined,
    });
    Object.assign(out, { worktree: worktreeOf(task.id), launch: launched.display, cwd: repoRelative(root, launched.cwd) });
    if (routing.router.steps.length) out.model = { step: plan.step, requestedModel: plan.model, requestedEffort: plan.effort };
  }
  return { exitCode: 0, report: out };
}

/**
 * 試運転の組を、本番と同じ起動の見込みで減らす。最初の 1 本は必ず残し、2 本目からは
 * 先に残した task の分（1 本につき LAUNCHES_PER_TASK）とこの task の分が見込みに入らなければ holds に reason budget で出す。
 * 状態が無いので反復は 0 から、予算の束縛は無し（方針があれば今の方針を読む）。台帳は読むだけで作らない。
 */
async function dryRunRoom(ctx, picked) {
  if (picked.start.length < 2) return picked;
  const { root, opts } = ctx;
  let room = null, error = null;
  try {
    room = await launchRoom(root, {
      provider: ctx.provider, id: "drive-dry-run", sessionId: opts.session,
      budgets: { maxUsd: opts.maxUsd, maxAiCredits: opts.maxAiCredits }, budgetBinding: undefined, iterations: [],
    }, opts.maxIterations);
  } catch (caught) {
    error = cleanInline(caught.message).slice(0, 500);
  }
  const start = [picked.start[0]];
  const holds = [];
  for (const record of picked.start.slice(1)) {
    const reserved = start.length * LAUNCHES_PER_TASK;
    if (room === null || room - reserved < LAUNCHES_PER_TASK) {
      holds.push({ task: record.id, reason: "budget", room, needed: LAUNCHES_PER_TASK, reserved, ...(error ? { error } : {}) });
      continue;
    }
    start.push(record);
  }
  return { ...picked, start, holds: [...picked.holds, ...holds] };
}

// ---- 記録・git の小道具 -------------------------------------------------------------

function evidenceDir(ctx, id, attempt) { return `work/evidence/drive/${slugify(ctx.opts.session, 80)}/${id}-${attempt}`; }

async function writeText(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

// 状態ファイルと出来事の書き込みは 1 つずつ（同じファイルへの一時ファイル経由の書き込み・追記が重ならない）。
function save(ctx) {
  return ctx.serial.state(async () => {
    ctx.state.updatedAt = timestamp();
    await writeJson(ctx.statePath, ctx.state);
  });
}

function event(ctx, name, fields = {}) {
  const line = `${JSON.stringify({ at: timestamp(), event: name, ...fields })}\n`;
  return ctx.serial.events(() => withWaitingLock(ctx.eventsPath, async () => {
    await mkdir(dirname(ctx.eventsPath), { recursive: true });
    await appendFile(ctx.eventsPath, redact(line));
  }, { label: "駆動役の出来事の記録" }));
}

function gitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(name)));
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no", LC_ALL: "C" };
}

function gitRun(cwd, args, { allowFail = false } = {}) {
  const result = commandResult("git", args, { cwd, env: gitEnvironment(), timeout: 120_000 });
  if (!result.ok && !allowFail) throw new Error(`git ${args.join(" ")} が失敗しました: ${cleanInline(result.stderr || result.stdout || result.error || `exit ${result.status}`).slice(0, 500)}`);
  return result;
}

// --no-renames: rename の元のパスも差分に出す（凍結・touches の検査で、宣言の外・凍結したファイルを移した時も見える）。
// 成果物の積み上げ（mergeJudged）では消えた元のパスも入るが、reviewContext は今の HEAD にあるもの（inHead）だけを使う。
function diffNames(cwd, from, to) {
  return gitRun(cwd, ["diff", "--no-renames", "--name-only", "-z", from, to]).stdout.split("\0").filter(Boolean);
}

function stagedNames(cwd) {
  return gitRun(cwd, ["diff", "--cached", "--name-only", "-z"]).stdout.split("\0").filter(Boolean);
}

/**
 * 本線で work/ だけを commit する（lock と、lock の解放・除去の間だけできる引継ぎ用の lock（`<path>.lock.takeover`）と、
 * 古い引継ぎ用の lock の削除の間だけできる固定名の lock（`<path>.lock.takeover.lock`。`*.lock` で除かれる）と、
 * 書き込みの途中の一時ファイル（atomicWrite の `<path>.tmp-<pid>-<uuid>`）は除く）。
 * 一時ファイルは、並行に動く他の task が状態・審判の記録を書いている途中に見えることがある。work/ の外が staged なら commit しない（例外）。
 */
function commitRecords(ctx, message) {
  const { root } = ctx;
  gitRun(root, ["add", "-A", "--", "work", ":(exclude)*.lock", ":(exclude)*.lock.takeover", ":(exclude)*.tmp-*"]);
  const staged = stagedNames(root);
  if (!staged.length) return false;
  const outside = staged.filter((path) => !path.startsWith("work/"));
  if (outside.length) throw new Error(`記録の commit に work/ の外のファイルが staged されています: ${outside.slice(0, 5).join(", ")}`);
  gitRun(root, ["commit", "-q", "-m", message]);
  return true;
}
