#!/usr/bin/env node

import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { startJudge } from "./lib/hook-judge-spawn.mjs";

// policy（ツールを呼ぶ前）の判定の子プロセスは、ほかのモジュールを読む前に起こす。子の node の起動と判定のモジュールの読み込みが、
// 下の読み込みと入力の読み取りに重なり、普段の hook の時間の増え方が小さくなる。そのため、ほかの lib は静的な import ではなく
// ここで読む（静的な import はこの行より前に全部読み込まれる）。
const judge = process.argv[2] === "policy" ? startJudge() : null;
const [
  { activeAutoLoop },
  { writeJson, timestamp, parseFrontmatter },
  { resolveRoute },
  { workState, renderWorkState, routeFocus, renderRouteFocus },
  { trackBaseline, trackEdits, trackCommand, stopRecordCheck, requirementsChanged, REQUIREMENTS_CHANGED_STOP_MS },
  { rememberPromptLanguage, languageStopReason },
  { platformStatusLine },
  { RECORD_DEADLINE_MS, policyWithinBudget },
  { SHELL_TOOL },
  { recordConversationPointer },
  { STOP_HOOK_BUDGET_MS },
] = await Promise.all([
  import("./lib/loop.mjs"),
  import("./lib/shared.mjs"),
  import("./lib/workloads.mjs"),
  import("./lib/work-state.mjs"),
  import("./lib/edit-records.mjs"),
  import("./lib/language-guard.mjs"),
  import("./lib/platform.mjs"),
  import("./lib/hook-policy.mjs"),
  import("./lib/hook-detailed.mjs"),
  import("./lib/human-route.mjs"),
  import("./lib/document-format.mjs"),
]);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const responseLanguage = "回答・進捗・質問・レビューは日本語。明示的な別言語指定はその出力に限る。コード・ログ・引用は原文。英語の資料やツール出力に合わせて回答言語を変えない。";
// 依頼の種類ごとの最初の関門（人の判断）。推定だけでは実装の手順書から入って承認を飛ばすことがあるため、短く添える。
const GATE_HINT = {
  // 小さな修正の依頼にも付くので短く保つ（段 1 の依頼の差し込みの字数を増やさない。tests/route-focus.test.mjs が上限を確かめる）。
  // 承認の基準は intake approve（会話の「いいよ」を承認と読まない）。
  "product-intent": "最初の関門は「作るもの（要件）の決定」。intake approve まで新機能・API・データ・権限を雛形も含めて実装を始めず、define-work の案で人の判断を待つ。intake answer --via chat --quote は人の言葉か了承された案だけ、資料・推測は --via agent で承認前に示す。表示・文言・設定値の小さな修正は要件が無くても直してよい。",
  "ui-mock": "最初の関門は「画面の承認」。実際の部品と架空データの試作で承認を得るまで、本番のデータにつながない。",
  "production-deploy": "本番への反映は人が行う。エージェントは dev 環境までを確かめる。",
  "harness-policy-review": "ハーネス本体の変更は、要件・証拠・独立レビューを揃えてから行う。",
};

async function stdinJson() {
  let raw = "";
  // UTF-8 として読む（塊の境目で多バイト文字を割らない。塊ごとに文字列にすると 64KB の境目の文字が U+FFFD になる）。
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("hookの入力JSONを読めません。安全のため実行を事前許可しません。");
  }
}

function parseArgs(args) {
  const result = {};
  for (let index = 0; index < args.length; index += 1) {
    if (!args[index].startsWith("--")) continue;
    result[args[index].slice(2)] = args[index + 1]?.startsWith("--") ? true : args[++index] ?? true;
  }
  return result;
}

async function contextMessage() {
  // additionalContextには上限があるため、状況表示は件数と文字数を絞る。
  const state = await workState(root, { session: options.session || process.env.HARNESS_SESSION_ID, sessionLimit: 5, taskLimit: 5, textLimit: 200 });
  return [
    "Databricks開発ハーネス:",
    responseLanguage,
    "- 変更を伴う依頼では AGENTS.md と harness/skills/orchestrate-work/SKILL.md を読み、修正の大きさ（小・中・大）で進め方と確認量を決める。相談・調査だけなら読むだけでよく、作業記録も不要。",
    "- 会話は記憶ではない。まとまった作業は work/sessions/ の作業記録に残す。3件以下の小さな変更の作業ログ（work/log/）は終了時にhookが自動で残すため、記録コマンドは不要（説明を足す時だけ log）。3件を超える変更（シェルでの改名・移動・一括置換も数える）は、開いている作業記録があれば終了前にその作業記録へ session checkpoint で残す（log では済まない）。作業記録が無ければ log でよい。記録や確認のコマンドを利用者に頼まない。編集前の届け出は不要。",
    "- サブエージェントへの依頼文は日本語で書き、報告も日本語で求める。利用者への説明は普段使う言葉で書き、内部用語やhashを判断材料にしない。",
    "- ハーネス自体の設計は docs/harness/、開発中アプリの要件・設計は docs/product/。画面は Databricks Apps と実際の部品で作り、見た目だけ似せたHTMLで承認を取らない（詳細: docs/harness/operations/UI_RUNTIME_FIDELITY.md）。",
    await platformStatusLine(root).catch(() => "基盤の決め事: 確認できません"),
    renderWorkState(state),
  ].join("\n");
}
// policy（ツールを呼ぶ前）の判定は tools/lib/hook-policy.mjs（関門と今の細かい判定の厳しい方）。ここは結果を JSON で返し、記録の補助を残すだけ。

function deny(provider, reason) {
  // VS Code imports Copilot CLI and Claude hook configurations. Copilot CLI also
  // imports Claude settings. Emit one JSON object with both documented envelopes;
  // every envelope denies, and none can grant approval. Do not infer host from
  // the configured --provider or snake_case payload alone.
  decide("deny", reason);
}
// 承認を求める（ask）。deny と同じく、トップレベル（Copilot）と hookSpecificOutput（Claude Code）の両方の形で返す。許可（allow）は返さない。
function ask(provider, reason) {
  decide("ask", reason);
}
function decide(permissionDecision, reason) {
  const decision = { permissionDecision, permissionDecisionReason: reason };
  console.log(JSON.stringify({ ...decision, hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } }));
  if (permissionDecision === "deny") recordDriveDeny(reason);
}

// 駆動役（drive）が無人で起こした provider の中だけ、deny を work/hook-events/ に残す。drive はこのファイルを見て止まる。
// HARNESS_DRIVE_ID が無い（会話での利用）時は何も書かない。id はファイル名に使うので [A-Za-z0-9_-] 以外を含めば書かない。
// 書けなくても deny は既に返してあるので、例外はここで止める。
function recordDriveDeny(reason) {
  try {
    const driveId = process.env.HARNESS_DRIVE_ID;
    if (!driveId || !/^[A-Za-z0-9_-]{1,128}$/.test(driveId)) return;
    const payload = typeof input === "object" && input ? input : {};
    const tool = payload.tool_name ?? payload.toolName ?? null;
    const observedAt = new Date().toISOString();
    const directory = join(root, "work/hook-events");
    mkdirSync(directory, { recursive: true });
    const name = `${driveId}-deny-${observedAt.replace(/[:.]/g, "-")}-${process.pid}.json`;
    writeFileSync(join(directory, name), JSON.stringify({ schemaVersion: 1, driveId, task: process.env.HARNESS_DRIVE_TASK || null, tool: typeof tool === "string" ? tool : null, reason: String(reason), observedAt }, null, 2) + "\n", { flag: "wx" });
  } catch { /* 記録の失敗で deny を変えない */ }
}

// written を渡すと、stdout へ書き終えた後に呼ぶ（route の時間切れで、出力を書き終えてから終わるため）。
function emitContext(event, message, written) {
  const text = JSON.stringify({ additionalContext: message,
    hookSpecificOutput: { hookEventName: event, additionalContext: message } });
  if (typeof written === "function") process.stdout.write(text + "\n", written);
  else console.log(text);
}

const [action = "context", ...rawArgs] = process.argv.slice(2);
const options = parseArgs(rawArgs);
const provider = options.provider || "claude";
let input;
try { input = await stdinJson(); }
catch (error) { deny(provider, error.message); process.exit(0); }

if (action === "context") {
  const message = await contextMessage();
  emitContext("SessionStart", message);
} else if (action === "route") {
  const prompt = String(input.prompt ?? input.initialPrompt ?? input.initial_prompt ?? "");
  // 言語指定の有無だけを残す（発言本文は保存しない）。失敗しても案内は続ける。
  try { await rememberPromptLanguage(root, input); } catch { /* 補助記録のため無視 */ }
  // 人の言葉の照合のため、会話の記録の場所と時刻だけを残す（本文は残さない。失敗は中で握りつぶす）。
  await recordConversationPointer(root, input);
  // 注目する作業記録の抜き書き。上限 2 秒。失敗・時間切れ・例外の時は何も足さない。
  let focusTimer, focusTimedOut = false;
  const focus = await Promise.race([routeFocus(root, { session: options.session || process.env.HARNESS_SESSION_ID }),
    new Promise((resolve) => { focusTimer = setTimeout(() => { focusTimedOut = true; resolve(null); }, 2000); })]).catch(() => null).finally(() => clearTimeout(focusTimer));
  let focusLine = "";
  try { focusLine = renderRouteFocus(focus); } catch { focusLine = ""; }
  let hint;
  try {
    const selected = await resolveRoute(root, prompt);
    hint = selected.reason === "no-keyword-default"
      ? `作業の入口の手がかりはありません。続きの依頼なら該当する作業記録から再開し、新しい依頼なら ${selected.skill} から始める。`
      : `作業の入口の推定: ${selected.id}（skill: ${selected.skill}）。${selected.workload.selectedIds.length ? `対象の種類: ${selected.workload.selectedIds.join(", ")}。` : ""}`;
    // 最初の関門を明示する（推定だけを渡すと、実装の手順書から入って承認を飛ばす）。手がかりの無い続きの依頼には足さない。
    if (selected.reason !== "no-keyword-default") hint += GATE_HINT[selected.firstGate] ?? "";
    // 配備に関わる依頼では、基盤の決め事の有無を知らせる。
    if (selected.id === "release") hint += `${await platformStatusLine(root).catch(() => "")}。`;
  } catch { hint = "作業の入口を推定できませんでした。harness/router.json と skill を確認してください。"; }
  emitContext("UserPromptSubmit", `${responseLanguage}\n${hint}推定は実行の許可ではありません。続きの依頼なら該当する作業記録と今の段階から再開し、やり直さない。確認は修正の大きさに合わせる。${focusLine ? "\n" + focusLine : ""}`,
    // 時間切れの時は読み取りが残るので、出力を書き終えてから終わる（hook の timeout で出力ごと捨てられないように。書き終えの合図が来なければ 3 秒で終わる）。
    focusTimedOut ? () => process.exit(0) : undefined);
  if (focusTimedOut) setTimeout(() => process.exit(0), 3000).unref();
} else if (action === "policy") {
  // 判定は tools/lib/hook-policy.mjs（関門と今の細かい判定を両方かけて厳しい方。大きさの上限の外は締め切り付き。配備の記録は最終が通す時だけ）。
  // 判定の全体を子プロセスで走らせ、hook の起動から時間の予算（POLICY_BUDGET_MS）を過ぎたら子を kill して deny。
  // 判定より先に、会話の記録の場所と時刻だけを残す（deny の時も残る。本文は残さない。失敗は中で握りつぶす）。
  await recordConversationPointer(root, input);
  const decision = await policyWithinBudget(root, input, { judge });
  for (const warning of decision.warnings) console.error(warning);
  if (decision.action === "deny") deny(provider, decision.reason);
  else {
    if (decision.action === "ask") ask(provider, decision.reason);
    // 承認を求めた（ask）操作も、人が許可すれば走るので、作業の記録の補助は通す時と同じく残す。
    // 記録の補助は予算の外なので、hook の起動から RECORD_DEADLINE_MS を締め切りにする（過ぎたら始めず、Git・lock の待ち・ループも打ち切る）。
    const records = { deadline: Date.now() + RECORD_DEADLINE_MS - performance.now() };
    try {
      // 応答の最初のツールの前に、Gitの差分の基準を覚える（シェルでの改名・移動・一括置換も終了時に数えるため）。
      await trackBaseline(root, input, records);
      await trackEdits(root, input, decision.tool, decision.targets, records);
      if (SHELL_TOOL.test(decision.tool)) await trackCommand(root, input, decision.command, records);
    } catch { /* 記録の補助。失敗しても操作は止めない */ }
    if (provider === "copilot" && decision.action !== "ask") console.log("{}");
  }
  // 予算を過ぎて止めた判定の子は kill して待たない。出力を書き終えたら終わる（書き終えの合図が来なければ 1 秒で終わる）。
  if (decision.timedOut || decision.budgetExceeded) { process.stdout.write("", () => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref(); }
} else if (action === "stop") {
  const continuing = Boolean(input.stop_hook_active || input.stopHookActive);
  const reasons = [];
  // この応答で形 3 の要件の正本の組が変わったか。記録は下の stopRecordCheck が消すので先に読む。続きの停止では点検しない。
  // 今の指紋を取り直す時間は、REQUIREMENTS_CHANGED_STOP_MS と stop の持ち時間（hook の起動から STOP_HOOK_BUDGET_MS）の残りの短い方（過ぎたら編集の印だけで判定する）。
  let requirementsTouched = false;
  const fingerprintDeadline = Date.now() + Math.min(REQUIREMENTS_CHANGED_STOP_MS, STOP_HOOK_BUDGET_MS - performance.now());
  if (!continuing) try { requirementsTouched = await requirementsChanged(root, input, { deadline: fingerprintDeadline }); } catch { /* 判定できない時は点検しない */ }
  try { const reason = await languageStopReason(root, input); if (reason) reasons.push(reason); } catch { /* 判定できない時は止めない */ }
  try { const reason = await stopRecordCheck(root, input); if (reason) reasons.push(reason); } catch { /* 記録の補助。失敗しても停止は妨げない */ }
  // 組が変わった時だけ、点検を 1 回走らせて失敗を同じ理由にまとめる（点検のモジュールはこの時だけ読む。時間切れ・例外・段が決まらない時は止めない）。
  if (requirementsTouched) {
    try {
      const { requirementsStopReason, REQUIREMENTS_STOP_DEADLINE_MS, REQUIREMENTS_STOP_HOOK_BUDGET_MS } = await import("./lib/requirements-stop.mjs");
      const reason = await requirementsStopReason(root, { deadline: Math.min(REQUIREMENTS_STOP_DEADLINE_MS, REQUIREMENTS_STOP_HOOK_BUDGET_MS - performance.now()) });
      if (reason) reasons.push(reason);
    } catch { /* 点検の補助。失敗しても停止は妨げない */ }
  }
  // 自律ループの作業記録の要求も同じ理由にまとめる（先に別の理由で止めると、次の停止では飛ばされるため）。
  const loop = await activeAutoLoop(root);
  const matching = loop && (process.env.HARNESS_LOOP_ID === loop.state.id || process.env.HARNESS_SESSION_ID === loop.state.sessionId);
  if (matching && !loop.budget.exhausted && loop.state.gate?.status !== "pending") {
    const session = await readFile(join(root, "work/sessions", `${loop.state.sessionId}.md`), "utf8");
    const fields = parseFrontmatter(session);
    const latest = loop.state.iterations.at(-1);
    const checkpointTime = Date.parse(fields.last_checkpoint || "");
    const stale = !Number.isFinite(checkpointTime) || (latest && checkpointTime < Date.parse(latest.startedAt));
    if (stale) reasons.push("停止する前に、作業記録（session）へ確認済みの状態・証拠・停止理由・次の作業を記録してください（session checkpoint）。別のproviderを起動したり、人の判断を飛ばしたりしないでください。");
  }
  console.log(reasons.length && !continuing ? JSON.stringify({ decision: "block", reason: reasons.join("\n\n") }) : "{}");
} else if (action === "compact" || action === "failure") {
  // Metadata only: never store prompts, tool arguments, tool output, or credentials.
  if (process.env.HARNESS_SESSION_ID) {
    const id = process.env.HARNESS_SESSION_ID;
    if (!/^[\p{L}\p{N}_.-]+$/u.test(id)) throw new Error("Invalid session id in hook environment.");
    await writeJson(join(root, "work/hook-events", `${id}-${action}.json`), { schemaVersion: 1, sessionId: id, event: action, observedAt: timestamp(), checkpointRequired: true });
  }
  emitContext(action === "compact" ? "PreCompact" : "PostToolUseFailure", action === "compact"
    ? "要約の前に、作業記録（session）へ確認済みの事実・証拠の場所・停止理由・次の作業だけを日本語で残してください。要約後も回答は日本語で続けます。hookのメタデータは内容の記録ではありません。"
    : "失敗した操作は、原因と次の対応が分かる形で作業記録に残してください。同じ条件での再試行を繰り返さないでください。");
} else {
  console.log(provider === "copilot" ? "{}" : "");
}
