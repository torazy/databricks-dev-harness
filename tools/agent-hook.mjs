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
// statusLine（会話の長さと推定の費用の表示）。頻繁に呼ばれるので、ほかのモジュールを読む前に分けて終わる。
// 入力が壊れていても、書けなくても、終了コード 0 で 1 行（空でもよい）を返す。
if (process.argv[2] === "statusline") {
  let text = "";
  try {
    let raw = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
    const statusArgs = process.argv.slice(3);
    const named = statusArgs[statusArgs.indexOf("--provider") + 1];
    const statusProvider = statusArgs.includes("--provider") && /^[a-z]{1,20}$/.test(named ?? "") ? named : "claude";
    const { statusLine } = await import("./lib/session-usage.mjs");
    text = await statusLine(resolve(dirname(fileURLToPath(import.meta.url)), ".."), raw, { provider: statusProvider });
  } catch { text = ""; }
  await new Promise((done) => process.stdout.write(text ? `${text}\n` : "", done));
  process.exit(0);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [action = "context", ...rawArgs] = process.argv.slice(2);
const options = parseArgs(rawArgs);
const provider = options.provider || "claude";
// 入力は、ほかのモジュールを読む前に読む（下の Copilot の後の置き場の見分けで、読み込みより前に抜けるため）。
let input;
try { input = await stdinJson(); }
catch (error) { deny(provider, error.message); process.exit(0); }

// Copilot（CLI・VS Code）は .github/hooks/harness.json（--provider copilot）と .claude/settings.json（--provider claude）の hook を両方走らせる。
// 後の置き場（.claude 側）と見分けた時（tools/lib/session-usage.mjs の copilotMirroredHook）は、先の置き場が同じ入力で済ませているので、
// 起動の時・依頼の時・停止は何もせず {} を返して抜ける（文脈・記録・停止時の確認をしない）。道具の前は判定を今のとおり返し、記録の補助と会話の持ち主の台帳を書かない。
// 要約の前・失敗の後は見分けず、今のとおり動く。
let copilotMirrored = false;
if (provider === "claude" && process.env.COPILOT_CLI) {
  try { copilotMirrored = await (await import("./lib/session-usage.mjs")).copilotMirroredHook(root, action, input, { provider }); }
  catch { copilotMirrored = false; }
}
if (copilotMirrored && action !== "policy") {
  await new Promise((done) => process.stdout.write("{}\n", done));
  process.exit(0);
}

const [
  { activeAutoLoop },
  { writeJson, timestamp, parseFrontmatter },
  { resolveRoute },
  { workState, renderWorkState, routeFocus, renderRouteFocus },
  { trackBaseline, trackEdits, trackCommand, stopRecordCheck, requirementsChanged, REQUIREMENTS_CHANGED_STOP_MS },
  { rememberPromptLanguage, languageStopReason },
  { platformStatusLine },
  { RECORD_DEADLINE_MS, policyWithinBudget, touchHookConversation, bindFromPrompt, noteBindingPlan, confirmBindingPlan },
  { SHELL_TOOL },
  { recordConversationPointer },
  { STOP_HOOK_BUDGET_MS },
  { conversationFromHookInput },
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
  import("./lib/work-claims.mjs"),
]);

const responseLanguage = "回答・進捗・質問・レビューは日本語。明示的な別言語指定はその出力に限る。コード・ログ・引用は原文。英語の資料やツール出力に合わせて回答言語を変えない。";
// 依頼の種類ごとの最初の関門（人の判断）。推定だけでは実装の手順書から入って承認を飛ばすことがあるため、短く添える。
const GATE_HINT = {
  // 小さな修正の依頼にも付くので短く保つ（段 1 の依頼の差し込みの字数を増やさない。tests/route-focus.test.mjs が上限を確かめる）。
  // 承認の基準は intake approve（会話の「いいよ」を承認と読まない）。
  // 新しい製品の依頼の順（言い直しと問いで止まる → 答えを記録 → 骨子の合意 → 展開 → 残りを埋めて回答の画面）の入口だけを言う。順の全体は define-work が持つ。
  // --via chat --quote の決まりは intake answer と intake brief set の両方に当たるので、コマンドの名前を付けない。
  "product-intent": "最初の関門は「作るもの（要件）の決定」。intake approve まで新機能・API・データ・権限を雛形も含めて実装を始めず、define-work で言い直しと問いで止まり、要件は骨子の合意の後。--via chat --quote は人の言葉か了承された案だけ、資料・推測は --via agent で承認前に示す。表示・文言・設定値の小さな修正は要件が無くても直してよい。",
  "ui-mock": "最初の関門は「画面の承認」。実際の部品と架空データの試作で承認を得るまで、本番のデータにつながない。",
  "production-deploy": "本番への反映は人が行う。エージェントは dev 環境までを確かめる。",
  "harness-policy-review": "ハーネス本体の変更は、要件・証拠・独立レビューを揃えてから行う。",
};
// 案件の工程の 1 行（依頼ごとの抜き書き）が出る時の product-intent の案内。工程の行が案件の現在地（工程と人の承認待ち）を示すので、
// 関門の名前の最初の 1 文を除く。要件定義・人の承認待ちのまとまりがあり実装・配備の依頼の時は、工程の行の後ろの文（承認の前に実装を始めない。
// 表示・文言・設定値の小さな修正は直してよい）と重なる最後の 1 文も除く。工程の行が出ない時は GATE_HINT のまま（今の文を変えない）。
const PHASE_GATE_HINT = {
  plain: "intake approve まで新機能・API・データ・権限は雛形も含めて実装せず、define-work で言い直しと問いで止まり、要件は骨子の合意の後。--via chat --quote は人の言葉か了承された案だけ、資料・推測は --via agent で承認前に示す。表示・文言・設定値の小さな修正は要件が無くても直してよい。",
  pending: "intake approve まで新機能・API・データ・権限は雛形も含めて実装せず、define-work で言い直しと問いで止まり、要件は骨子の合意の後。--via chat --quote は人の言葉か了承された案だけ、資料・推測は --via agent で承認前に示す。",
};
// 実装・配備に当たる経路（要件定義・人の承認待ちのまとまりがある時、工程の 1 行に「承認の前に実装を始めない」を付ける。project-phase.mjs の buildNoticeNeeded）。
// define（要件の相談）と調査・レビューは含めない。mock-ui（画面の試作）も含めない（試作は要件の承認の後に製品のコードに書いてよい）。
const BUILD_ROUTES = new Set(["build", "release"]);
// 案件の工程を読む上限（ミリ秒）。開始時の文・依頼ごとの抜き書きとも、時間切れ・失敗・例外の時は何も足さない。
const PHASE_TIMEOUT_MS = 2000;
// 案件の工程（tools/lib/project-phase.mjs）を上限の中で読む。戻り値 { phase: { module, result } | null, timedOut }。
async function readPhase() {
  let timer, timedOut = false;
  const phase = await Promise.race([
    import("./lib/project-phase.mjs").then(async (module) => ({ module, result: await module.projectPhase(root) })),
    new Promise((done) => { timer = setTimeout(() => { timedOut = true; done(null); }, PHASE_TIMEOUT_MS); }),
  ]).catch(() => null).finally(() => clearTimeout(timer));
  return { phase: phase?.result?.active ? phase : null, timedOut };
}

// 要件の番号の重なり（tools/lib/requirements-duplicates.mjs）。番号の記録がある案件で、重なりがある時だけ開始時の文に 1 行足す
// （人が画面で合わせた後の最初の会話で気づくため）。番号の記録が無い案件では何も読まない。時間切れ・失敗の時は何も足さない。
const DUPLICATE_TIMEOUT_MS = 1500;
async function readDuplicateNotice() {
  let timer;
  return Promise.race([
    import("./lib/requirements-duplicates.mjs").then((module) => module.duplicateIdNotice(root)),
    new Promise((done) => { timer = setTimeout(() => done(null), DUPLICATE_TIMEOUT_MS); }),
  ]).catch(() => null).finally(() => clearTimeout(timer));
}

// 最初の応答の型（tools/lib/first-response.mjs）。案件が空で、会話の最初の依頼の時に、依頼の時の文へ型を渡す
// （振り分けが新しい製品かつ define と読んだ時は文を型に替え、ほかは今の文の後ろに条件つきで足す）。
// 読み込めない・案件が空かを読めない・上限の時間を過ぎた時は null（何も変えない）。読みは readdir と stat だけ。
const FIRST_RESPONSE_TIMEOUT_MS = 1500;
// 戻り値 { module, state } | null と、時間切れかどうか。
async function readFirstResponse() {
  let timer, timedOut = false;
  const loaded = await Promise.race([
    import("./lib/first-response.mjs").then(async (module) => ({ module, state: await module.firstResponseState(root) })),
    new Promise((done) => { timer = setTimeout(() => { timedOut = true; done(null); }, FIRST_RESPONSE_TIMEOUT_MS); }),
  ]).catch(() => null).finally(() => clearTimeout(timer));
  return { first: loaded, timedOut };
}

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

// 開始時の文の全体の上限（字）。順は 決まりの文（末尾に案件の工程の塊。省かない）→ 作業の状況（注目の作業記録の現在・次・停止理由）→ 判断の台帳 → 未整理の候補・compact の後。
// 越えたら先に判断の台帳の行を後ろから省き（注目の作業記録の現在・次を先に落とさない）、それでも越えたら作業の状況の後ろ（詳細）から省く。
// どちらも省いた旨と全文の場所を出す。未整理の候補の件数と compact の後の行は省かない。
const CONTEXT_LIMIT = 4000;
const CONTEXT_OMITTED = "…（開始時の文の上限 4,000 字を越えたため、ここから後を省きました。全文: node tools/harness.mjs context、判断の台帳の全件: node tools/harness.mjs decision list）";
const length = (text) => Array.from(text).length;
function cutToChars(text, room) {
  const kept = Array.from(text).slice(0, Math.max(0, room)).join("");
  const line = kept.lastIndexOf("\n");
  return line > room / 2 ? kept.slice(0, line) : kept;
}
function limitContext(text) {
  if (length(text) <= CONTEXT_LIMIT) return text;
  return cutToChars(text, CONTEXT_LIMIT - length(CONTEXT_OMITTED) - 1) + "\n" + CONTEXT_OMITTED;
}
// head: 決まりの文の行。work: 作業の状況の文。ledger: 判断の台帳の行（先頭は見出し）。tail: 未整理の候補・compact の後の行。
function assembleContext(head, work, ledger, tail) {
  const compose = (workText, ledgerLines) => [...head, workText, ...ledgerLines, ...tail].join("\n");
  if (length(compose(work, ledger)) <= CONTEXT_LIMIT) return compose(work, ledger);
  // 台帳の判断の行（見出しの後）を後ろ（古い・優先の低い物）から省き、省いた件数の 1 行を足す。
  const [heading, ...rows] = ledger;
  const note = (count) => `- （開始時の文の上限 4,000 字を越えたため、判断の台帳の ${count} 件を省きました。全件: node tools/harness.mjs decision list）`;
  for (let keep = rows.length - 1; keep > 0; keep -= 1) {
    const lines = [heading, ...rows.slice(0, keep), note(rows.length - keep)];
    if (length(compose(work, lines)) <= CONTEXT_LIMIT) return compose(work, lines);
  }
  const shortened = rows.length ? [heading, note(rows.length)] : ledger;
  if (length(compose(work, shortened)) <= CONTEXT_LIMIT) return compose(work, shortened);
  // 台帳を見出しだけにしても越える時は、作業の状況の後ろ（詳細）から省く。
  const room = CONTEXT_LIMIT - length(compose("", shortened)) - length(CONTEXT_OMITTED) - 1;
  if (room < 200) return limitContext(compose(work, shortened));
  return compose(cutToChars(work, room) + "\n" + CONTEXT_OMITTED, shortened);
}

async function contextMessage() {
  // 案件の工程は作業の状況と並べて読む（上限 PHASE_TIMEOUT_MS。時間切れ・失敗の時は塊を足さない）。
  const phasing = readPhase();
  const duplicating = readDuplicateNotice();
  // Copilot の控え: 依頼の時の文がモデルに届かない版のため、案件が空の時だけ決まりの文に 1 行足す（ほかの provider と、空でない案件・案件でない根には足さない）。
  const firsting = provider === "copilot" ? readFirstResponse() : null;
  // additionalContextには上限があるため、状況表示は件数と文字数を絞る。
  const state = await workState(root, { session: options.session || process.env.HARNESS_SESSION_ID, sessionLimit: 5, taskLimit: 5, textLimit: 200, conversation: hookConversation });
  // 判断の台帳（有効な判断）・未整理の候補・compact の後の 1 行。読めない時は足さない（開始を妨げない）。
  // 前の会話（Stop が来なかった・記録が新しくなかった）の見直しは、持ち時間の上限（1.5 秒か、hook の起動から 6 秒までの短い方）で打ち切る。
  let decisions = { ledger: [], tail: [] };
  try {
    const { decisionContextParts, SWEEP_TIMEOUT_MS } = await import("./lib/decision-ledger.mjs");
    const deadline = Date.now() + Math.max(0, Math.min(SWEEP_TIMEOUT_MS, 6000 - performance.now()));
    decisions = await decisionContextParts(root, input, { deadline });
  } catch { decisions = { ledger: [], tail: [] }; }
  // 案件の工程の塊（600 字以内）。決まりの文の直後に置き、決まりの文と同じく省かない（上限を越えた時は台帳・作業の状況から省く）。
  // 依頼の記録の無い案件・ハーネス本体では空で、何も足さない。
  const { phase, timedOut } = await phasing;
  let phaseBlock = "";
  try { phaseBlock = phase ? phase.module.renderPhaseBlock(phase.result) : ""; } catch { phaseBlock = ""; }
  let fallback = "", firstTimedOut = false;
  if (firsting) try {
    const { first, timedOut: late } = await firsting;
    firstTimedOut = late;
    if (first && first.module.projectIsEmpty(first.state)) fallback = first.module.copilotFallbackLine(first.state.materials.length);
  } catch { fallback = ""; }
  const duplicateNotice = await duplicating;
  const message = assembleContext([
    "Databricks開発ハーネス:",
    responseLanguage,
    "- 変更を伴う依頼では harness/skills/orchestrate-work/SKILL.md を読み（新しく作る依頼で、依頼の時の案内に「最初の応答の型」がある時は型が先。AGENTS.md は文脈にあれば読み直さない）、修正の大きさ（小・中・大）で進め方と確認量を決める。相談・調査だけなら作業記録は不要。ただし会話で決まったこと（判断・人の答え・訂正・やらないこと）は判断の台帳に残す（node tools/harness.mjs decision add）。",
    "- 会話は記憶ではない。まとまった作業は work/sessions/ の作業記録に残す。3件以下の小さな変更の作業ログ（work/log/）は終了時にhookが自動で残すため、記録コマンドは不要（説明を足す時だけ log）。3件を超える変更（シェルでの改名・移動・一括置換も数える）は、開いている作業記録があれば終了前にその作業記録へ session checkpoint で残す（log では済まない）。作業記録が無ければ log でよい。記録や確認のコマンドを利用者に頼まない。編集前の届け出は不要。",
    "- サブエージェントへの依頼文は日本語で書き、報告も日本語で求める。利用者への説明は普段使う言葉で書き、内部用語やhashを判断材料にしない。",
    "- ハーネス自体の設計は docs/harness/、開発中アプリの要件・設計は docs/product/。画面は Databricks Apps と実際の部品で作り、見た目だけ似せたHTMLで承認を取らない（詳細: docs/harness/operations/UI_RUNTIME_FIDELITY.md）。",
    ...(fallback ? [fallback] : []),
    await platformStatusLine(root).catch(() => "基盤の決め事: 確認できません"),
    ...(phaseBlock ? [phaseBlock] : []),
    ...(duplicateNotice ? [duplicateNotice] : []),
  ], renderWorkState(state), decisions.ledger, decisions.tail);
  return { message, phaseTimedOut: timedOut || firstTimedOut };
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

// 会話（provider と id。hook の入力の session_id / sessionId）。開始時の文・依頼ごとの抜き書き・区切りの案内へ options.conversation として渡す。
let hookConversation = null;
try { hookConversation = conversationFromHookInput(input); } catch { hookConversation = null; }

if (action === "context") {
  // 会話を「応答を終えた」で台帳に登録する（失敗しても開始時の文は変えない）。
  await touchHookConversation(root, input, "idle");
  const { message, phaseTimedOut } = await contextMessage();
  // 工程の読み取りが時間切れの時は読み取りが残るので、出力を書き終えてから終わる（書き終えの合図が来なければ 3 秒で終わる）。
  emitContext("SessionStart", message, phaseTimedOut ? () => process.exit(0) : undefined);
  if (phaseTimedOut) setTimeout(() => process.exit(0), 3000).unref();
} else if (action === "route") {
  const prompt = String(input.prompt ?? input.initialPrompt ?? input.initial_prompt ?? "");
  // 言語指定の有無だけを残す（発言本文は保存しない）。失敗しても案内は続ける。
  try { await rememberPromptLanguage(root, input); } catch { /* 補助記録のため無視 */ }
  // 人の言葉の照合のため、会話の記録の場所と時刻だけを残す（本文は残さない。失敗は中で握りつぶす）。
  await recordConversationPointer(root, input, { provider });
  // 会話の持ち主の台帳: 前の応答の結ぶ予定を確かめ、依頼の文の作業記録の ID で結び、会話を「応答中」にする。
  // 抜き書きがこの会話の持つ作業記録を見るので、抜き書きより前に行う。git は起動しない。失敗しても案内は変えない（中で握りつぶす）。
  await confirmBindingPlan(root, input, { event: "route" });
  await bindFromPrompt(root, input, prompt);
  await touchHookConversation(root, input, "responding");
  // 案件の工程（上限 PHASE_TIMEOUT_MS。抜き書きと並べて読む）。失敗・時間切れ・例外の時は何も足さない。
  const phasing = readPhase();
  // 最初の応答の型のための、案件が空かの読み（抜き書き・工程と並べて読む。上限 FIRST_RESPONSE_TIMEOUT_MS）。
  const firsting = readFirstResponse();
  // 注目する作業記録の抜き書き。上限 2 秒。失敗・時間切れ・例外の時は何も足さない。
  let focusTimer, focusTimedOut = false;
  const focus = await Promise.race([routeFocus(root, { session: options.session || process.env.HARNESS_SESSION_ID, conversation: hookConversation }),
    new Promise((resolve) => { focusTimer = setTimeout(() => { focusTimedOut = true; resolve(null); }, 2000); })]).catch(() => null).finally(() => clearTimeout(focusTimer));
  let focusLine = "";
  try { focusLine = renderRouteFocus(focus); } catch { focusLine = ""; }
  const { phase, timedOut: phaseTimedOut } = await phasing;
  // 工程の 1 行（120 字以内）。作業記録の選択に依らないので、進行中の作業記録が 2 件以上でも出る。
  const renderLine = (lineOptions) => { try { return phase ? phase.module.renderPhaseLine(phase.result, lineOptions) : ""; } catch { return ""; } };
  let phaseLine = renderLine({ buildRequest: false });
  let hint, selected = null;
  try {
    selected = await resolveRoute(root, prompt);
    const hinted = selected.reason !== "no-keyword-default";
    hint = !hinted
      ? `作業の入口の手がかりはありません。続きの依頼なら該当する作業記録から再開し、新しい依頼なら ${selected.skill} から始める。`
      : `作業の入口の推定: ${selected.id}（skill: ${selected.skill}）。${selected.workload.selectedIds.length ? `対象の種類: ${selected.workload.selectedIds.join(", ")}。` : ""}`;
    // 実装・配備の依頼（関門の案内を付ける依頼のうち BUILD_ROUTES）で要件定義・人の承認待ちのまとまりがある時は、工程の行に「承認の前に実装を始めない」を付ける。
    // 実装か配備かは言い方で選んだ id（承認された要件の無い案件で要件定義へ回す前の id）で決める（回した後も実装の依頼として止めの文を付ける）。
    const requestedId = selected.heuristicId ?? selected.id;
    const buildRequest = hinted && BUILD_ROUTES.has(requestedId);
    if (buildRequest) phaseLine = renderLine({ buildRequest });
    // 最初の関門を明示する（推定だけを渡すと、実装の手順書から入って承認を飛ばす）。手がかりの無い続きの依頼には足さない。
    if (hinted && phaseLine && selected.firstGate === "product-intent") {
      // 工程の行が出る時は、行と重なる文を除いた案内にする（PHASE_GATE_HINT）。行の後ろの文を付けるかは renderPhaseLine と同じ判定。
      let pending = false;
      try { pending = buildRequest && Boolean(phase.module.buildNoticeNeeded?.(phase.result)); } catch { pending = false; }
      hint += pending ? PHASE_GATE_HINT.pending : PHASE_GATE_HINT.plain;
      // 小さな修正の依頼（build の経路）の差し込みの字数を、工程の行が無い時より増やさない（tests/route-focus.test.mjs の上限）。
      // 工程の行の上限を、案内を詰めて空いた字数（改行の 1 字を除く）にする。要件定義・人の承認待ちのまとまりがある時は実装を止める文が要るので 120 字のまま。
      // 実装の依頼を要件定義へ回した時は、入口の推定の文が build の時より長い分も詰める（差し込みの字数を build の時より増やさない）。
      const longerHead = requestedId === selected.id ? 0
        : Math.max(0, length(`${selected.id}${selected.skill}`) - length(`${requestedId}${selected.heuristicSkill ?? ""}`));
      if (!pending && requestedId === "build") phaseLine = renderLine({ buildRequest, limit: length(GATE_HINT["product-intent"]) - length(PHASE_GATE_HINT.plain) - 1 - longerHead });
    } else if (hinted) hint += GATE_HINT[selected.firstGate] ?? "";
    // 配備に関わる依頼では、基盤の決め事の有無を知らせる。
    if (selected.id === "release") hint += `${await platformStatusLine(root).catch(() => "")}。`;
  } catch { hint = "作業の入口を推定できませんでした。harness/router.json と skill を確認してください。"; }
  let routeMessage = `${responseLanguage}\n${hint}推定は実行の許可ではありません。続きの依頼なら該当する作業記録と今の段階から再開し、やり直さない。確認は修正の大きさに合わせる。${phaseLine ? "\n" + phaseLine : ""}${focusLine ? "\n" + focusLine : ""}`;
  // 最初の応答の型: 案件が空（依頼の記録・製品の文書・作業記録が 0 件）で、進行中の作業記録の読みが時間内に「無い」と済み、この会話でまだ型を渡していない時。
  // - 振り分けが新しい製品（newProduct）かつ入口が define と読んだ依頼だけ、入口の推定・関門の案内・終わりの文の代わりに型を置く
  //   （「define-work で言い直しと問いで止まり」は、型の「skill を読まず」と逆を向くため）。
  // - ほかの依頼は、上の文を 1 字も変えずに残し、その後ろに前置きの 1 文と型を足す（新しく作る依頼かは AI が意味で決める。配備・レビュー・障害の案内を消さない）。
  // 明示の intent・作業記録の指定・無人の起動（自律ループ・駆動役）では型も促しも足さない。型を渡した会話の次の依頼で、依頼の記録・製品の文書・作業記録がまだ無ければ、促しの 1 行を後ろへ足す。
  // 読めない・時間切れ・例外の時は上の文のまま（関門・承認・policy の判定には関わらない）。
  let firstTimedOut = false;
  try {
    const { first, timedOut: late } = await firsting;
    firstTimedOut = late;
    if (first) {
      const blocked = Boolean(options.intent || options.session || process.env.HARNESS_SESSION_ID || process.env.HARNESS_LOOP_ID || process.env.HARNESS_DRIVE_ID);
      const plan = await first.module.firstResponsePlan(root, input, { prompt, state: first.state, selected, blocked,
        focusNone: !focusTimedOut && !phaseTimedOut && focus?.kind === "none" && !phase });
      if (plan.kind === "template") routeMessage = `${responseLanguage}\n${plan.text}`;
      else if (plan.kind === "append" || plan.kind === "nudge") routeMessage += `\n${plan.text}`;
    }
  } catch { /* 型の補助。失敗しても今の文を出す */ }
  const timedOut = focusTimedOut || phaseTimedOut || firstTimedOut;
  emitContext("UserPromptSubmit", routeMessage,
    // 時間切れの時は読み取りが残るので、出力を書き終えてから終わる（hook の timeout で出力ごと捨てられないように。書き終えの合図が来なければ 3 秒で終わる）。
    timedOut ? () => process.exit(0) : undefined);
  if (timedOut) setTimeout(() => process.exit(0), 3000).unref();
} else if (action === "policy") {
  // 判定は tools/lib/hook-policy.mjs（関門と今の細かい判定を両方かけて厳しい方。大きさの上限の外は締め切り付き。配備の記録は最終が通す時だけ）。
  // 判定の全体を子プロセスで走らせ、hook の起動から時間の予算（POLICY_BUDGET_MS）を過ぎたら子を kill して deny。
  // 判定より先に、会話の記録の場所と時刻だけを残す（deny の時も残る。本文は残さない。失敗は中で握りつぶす）。
  // Copilot の後の置き場（.claude 側）では、場所と下の記録の補助と会話の持ち主の台帳を書かない（先の置き場が同じ操作を記録済み）。判定は今のとおり返す。
  if (!copilotMirrored) await recordConversationPointer(root, input, { provider });
  const decision = await policyWithinBudget(root, input, { judge });
  for (const warning of decision.warnings) console.error(warning);
  if (decision.action === "deny") deny(provider, decision.reason);
  else {
    if (decision.action === "ask") ask(provider, decision.reason);
    // 承認を求めた（ask）操作も、人が許可すれば走るので、作業の記録の補助は通す時と同じく残す。
    // 記録の補助は予算の外なので、hook の起動から RECORD_DEADLINE_MS を締め切りにする（過ぎたら始めず、Git・lock の待ち・ループも打ち切る）。
    const records = { deadline: Date.now() + RECORD_DEADLINE_MS - performance.now() };
    if (!copilotMirrored) try {
      // 応答の最初のツールの前に、Gitの差分の基準を覚える（シェルでの改名・移動・一括置換も終了時に数えるため）。
      await trackBaseline(root, input, records);
      await trackEdits(root, input, decision.tool, decision.targets, records);
      if (SHELL_TOOL.test(decision.tool)) await trackCommand(root, input, decision.command, records);
    } catch { /* 記録の補助。失敗しても操作は止めない */ }
    if (provider === "copilot" && decision.action !== "ask") console.log("{}");
  }
  // 会話の持ち主の台帳。判定と出力の後、記録の補助と同じ締め切りの内で行う（予算を過ぎて止めた時は行わない）。
  // 前の結ぶ予定を確かめ、記録の CLI を実行するシェルのコマンドなら結ぶ予定を残し（止める時は残さない）、会話を「応答中」にする。失敗しても判定は変えない。
  // Copilot の後の置き場（.claude 側）では行わない。先の置き場が同じ会話を provider copilot で台帳に載せているので、
  // ここで書くと 1 つの会話が provider claude と copilot の 2 件で台帳に載る（入力の session_id を provider claude と読むため）。
  if (!copilotMirrored && !decision.timedOut && !decision.budgetExceeded && performance.now() < RECORD_DEADLINE_MS) {
    await confirmBindingPlan(root, input, { event: "policy" });
    if (decision.action !== "deny" && decision.tool && SHELL_TOOL.test(decision.tool)) await noteBindingPlan(root, input, decision.command);
    await touchHookConversation(root, input, "responding");
  }
  // 予算を過ぎて止めた判定の子は kill して待たない。出力を書き終えたら終わる（書き終えの合図が来なければ 1 秒で終わる）。
  if (decision.timedOut || decision.budgetExceeded) { process.stdout.write("", () => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref(); }
} else if (action === "stop") {
  const continuing = Boolean(input.stop_hook_active || input.stopHookActive);
  const reasons = [];
  // 人の言葉の照合のため、停止の時にも会話の記録の場所と時刻だけを残す（Copilot の入力は、停止の時だけ場所を持つ。本文は残さない。失敗は中で握りつぶす）。
  // Copilot の後の置き場（.claude 側）では書かない（道具の前と同じ扱い）。止める条件と理由は変えない。
  if (!copilotMirrored) await recordConversationPointer(root, input, { provider });
  // この応答で形 3 の要件の正本の組が変わったか。記録は下の stopRecordCheck が消すので先に読む。続きの停止では点検しない。
  // 今の指紋を取り直す時間は、REQUIREMENTS_CHANGED_STOP_MS と stop の持ち時間（hook の起動から STOP_HOOK_BUDGET_MS）の残りの短い方（過ぎたら編集の印だけで判定する）。
  let requirementsTouched = false;
  const fingerprintDeadline = Date.now() + Math.min(REQUIREMENTS_CHANGED_STOP_MS, STOP_HOOK_BUDGET_MS - performance.now());
  if (!continuing) try { requirementsTouched = await requirementsChanged(root, input, { deadline: fingerprintDeadline }); } catch { /* 判定できない時は点検しない */ }
  try { const reason = await languageStopReason(root, input); if (reason) reasons.push(reason); } catch { /* 判定できない時は止めない */ }
  // 会話の持ち主の台帳: この応答の結ぶ予定を、応答の終わりの帰属（stopRecordCheck）より前に確かめる（結んだ作業記録にこの応答のコミットを帰属させるため）。
  await confirmBindingPlan(root, input, { event: "stop" });
  try { const reason = await stopRecordCheck(root, input); if (reason) reasons.push(reason); } catch { /* 記録の補助。失敗しても停止は妨げない */ }
  // 編集の追跡のファイルが無い応答（stopRecordCheck が台帳を更新しない応答）でも、会話を「応答を終えた」にする。失敗しても停止は妨げない。
  await touchHookConversation(root, input, "idle");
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
  // 会話で決まったことの書き漏れ。印のある人の発言で台帳への書き込みが無ければ候補を残し（止めない）、
  // 候補が 3 件以上か区切りで 1 件以上の時だけ理由を足す。持ち時間（hook の起動から STOP_HOOK_BUDGET_MS）の残りで読む。失敗しても止めない。
  // 新しい人の発言が来るまでは同じ会話で再び止めない（2 回目の Stop の欄が無い provider でも止め続けない）。
  const decisionStats = {};
  if (!continuing) try {
    const { decisionStopReason } = await import("./lib/decision-ledger.mjs");
    const reason = await decisionStopReason(root, input, { deadline: Date.now() + STOP_HOOK_BUDGET_MS - performance.now() - 500, stats: decisionStats });
    if (reason) reasons.push(reason);
  } catch { /* 記録の補助。失敗しても停止は妨げない */ }
  // 区切りで新しい会話を勧める案内。閾値を越えた区切りでだけ、止めずに systemMessage で 2 行を出す。block の時は block を優先する。
  // 受領の更新と案内の計算は軽く保ち、時間の上限（stop の持ち時間の残り）を渡す。失敗しても停止は妨げない。
  const blocking = Boolean(reasons.length && !continuing);
  let guidance = null;
  try {
    const { stopGuidance } = await import("./lib/session-usage.mjs");
    const remaining = STOP_HOOK_BUDGET_MS - performance.now() - 500;
    guidance = await stopGuidance(root, input, { blocking, blockReason: blocking ? reasons.join("\n\n") : null, provider, decisionStats, conversation: hookConversation, deadline: Date.now() + Math.max(0, Math.min(1500, remaining)) });
  } catch { guidance = null; }
  console.log(blocking ? JSON.stringify({ decision: "block", reason: reasons.join("\n\n") })
    : guidance ? JSON.stringify({ systemMessage: guidance }) : "{}");
} else if (action === "compact" || action === "failure") {
  // Metadata only: never store prompts, tool arguments, tool output, or credentials.
  if (process.env.HARNESS_SESSION_ID) {
    const id = process.env.HARNESS_SESSION_ID;
    if (!/^[\p{L}\p{N}_.-]+$/u.test(id)) throw new Error("Invalid session id in hook environment.");
    await writeJson(join(root, "work/hook-events", `${id}-${action}.json`), { schemaVersion: 1, sessionId: id, event: action, observedAt: timestamp(), checkpointRequired: true });
  }
  // compact の印を会話の ID（入力の session_id / sessionId）ごとに書く。次の開始時の文が読んで消し、台帳を確かめる 1 行を出す。
  if (action === "compact") try { await (await import("./lib/decision-ledger.mjs")).recordCompactMark(root, input); } catch { /* 印の失敗で要約を妨げない */ }
  // 会話の長さの計測。要約が起きたことを会話の使用量の記録に残す。失敗しても要約を妨げない。
  if (action === "compact") try { const { markCompacted } = await import("./lib/session-usage.mjs"); await markCompacted(root, input, { provider }); } catch { /* 計測の補助 */ }
  emitContext(action === "compact" ? "PreCompact" : "PostToolUseFailure", action === "compact"
    ? "要約の前に、作業記録（session）へ確認済みの事実・証拠の場所・停止理由・次の作業だけを日本語で残してください。要約後も回答は日本語で続けます。hookのメタデータは内容の記録ではありません。"
    : "失敗した操作は、原因と次の対応が分かる形で作業記録に残してください。同じ条件での再試行を繰り返さないでください。");
} else {
  console.log(provider === "copilot" ? "{}" : "");
}
