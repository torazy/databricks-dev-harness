// 案件の board の関門の応答。
// board は承認のファイル（work/approvals/）を直接書かない。人の判断の文を証拠のファイルに書き、既存の CLI
// （intake approve か approval create）を子のプロセスで呼んで、CLI に受領証を作らせる。受領証の形は CLI で作ったものと同じ。
// actor は本人確認しない（受領証の provenance と同じ）。シェルは使わず、引数は配列で渡す。
import { execFile } from "node:child_process";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { assertNoSecrets, atomicWrite, cleanInline, exists, parseFrontmatter, pathInside, readJson, redact, SESSION_ID } from "./shared.mjs";
import { validateUiContract } from "./ui-contract.mjs";
import { BOARD_DECISIONS_DIRECTORY, writeBoardDecision } from "./intake.mjs";

// ボタンを出す関門。ほかの関門は CLI の行だけを出す。
export const BUTTON_GATES = Object.freeze(["product-intent", "ui-mock", "production-deploy"]);
const DEFAULT_HUMAN_GATES = ["product-intent", "ui-mock", "verdict-contract", "sensitive-data-or-permission-change", "destructive-migration", "production-deploy"];
const GATE_LABELS = Object.freeze({
  "product-intent": "作るものの決定",
  "ui-mock": "画面の承認",
  "production-deploy": "配備の承認",
  "verdict-contract": "審判の承認",
  "sensitive-data-or-permission-change": "機密データ・権限の変更",
  "destructive-migration": "戻せない移行",
});
export const DEPLOY_NOTE = "承認を記録するだけで、配備はしない";
export const ACTOR_LIMIT = 100;
export const STATEMENT_LIMIT = 4000;
const CLI_TIMEOUT = 120_000;
const INTAKE_REF = /^docs\/product\/intake\/([^/]+)\/intake\.json$/;
const ACTOR_PLACEHOLDER = '"<名前>"';
const EVIDENCE_PLACEHOLDER = "<判断を書いた証拠のファイル>";
const QUOTE_PLACEHOLDER = '"<人の承認の言葉そのまま>"';

const label = (gate) => GATE_LABELS[gate] ?? gate;
const gateRelative = (session, gate) => `work/approvals/${session}/${gate}.json`;

function checkSessionId(session) {
  if (typeof session !== "string" || !SESSION_ID.test(session)) throw new Error("作業記録の id の形が正しくありません。");
  return session;
}

// 作業記録を読み、frontmatter の id が要求の session と完全に一致することを確かめる。
// 大文字小文字を区別しないファイル名（Windows・macOS の既定）で s2 と要求して S2.md が開く時などを拒む。
async function readSession(root, session) {
  checkSessionId(session);
  const path = pathInside(root, `work/sessions/${session}.md`, "session");
  if (!(await exists(path))) throw new Error(`作業記録が見つかりません: work/sessions/${session}.md`);
  const fields = parseFrontmatter(await readFile(path, "utf8"));
  if (fields.id !== session) throw new Error(`作業記録の id が一致しません（要求は ${session}、作業記録は ${redact(cleanInline(fields.id ?? "未記入")).slice(0, 128)}）。大文字小文字も同じに書いてください。`);
  return { path, fields };
}

const inactiveReason = (fields) => `作業記録が進行中（active）ではありません（今は ${fields.status || "未記入"}）。`;

async function humanGates(root) {
  try {
    const config = await readJson(join(root, "harness.config.json"));
    if (Array.isArray(config.humanGates) && config.humanGates.every((gate) => typeof gate === "string")) return config.humanGates;
  } catch { /* 読めない時は既定の一覧で CLI の行だけを出す。承認の可否は CLI が決める。 */ }
  return DEFAULT_HUMAN_GATES;
}

// 作るものの決定の経路。要件の frontmatter に intake があれば intake approve（質問台帳を検査する）、無ければ approval create。
async function productIntentRoute(root, fields) {
  const requirement = fields.requirement;
  if (!requirement || requirement === "unassigned") return { kind: "approval", reason: "作業記録に要件が結び付いていません。" };
  let requirementFields;
  try { requirementFields = parseFrontmatter(await readFile(pathInside(root, requirement, "requirement"), "utf8")); }
  catch { return { kind: "approval", reason: `要件のファイルを読めません: ${requirement}` }; }
  if (requirementFields.intake) {
    const match = String(requirementFields.intake).match(INTAKE_REF);
    if (!match || !SESSION_ID.test(match[1])) return { kind: "intake", id: null, reason: `要件の intake の欄を読めません: ${requirementFields.intake}` };
    return { kind: "intake", id: match[1] };
  }
  if (requirementFields.status !== "accepted") return { kind: "approval", reason: `要件が accepted になっていません（今は ${requirementFields.status || "未記入"}）。` };
  return { kind: "approval" };
}

// 画面の承認の --ui-contract と --artifact を作業記録の画面契約から決める。
// docs/product/ui/*.json のうち sessionId がこの作業記録のものがちょうど 1 つあり、検証器（validateUiContract）を通る時だけ決める。
// --artifact は画面契約の画面のソースと架空データ（runtime.fixtures）。どちらも検証器が hash を確かめた実在のファイル。
async function uiMockTarget(root, session) {
  let entries;
  try { entries = await readdir(pathInside(root, "docs/product/ui"), { withFileTypes: true }); }
  catch { return { reason: "画面契約（docs/product/ui/*.json）がありません。" }; }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const path = `docs/product/ui/${entry.name}`;
    try { if ((await readJson(pathInside(root, path))).sessionId === session) candidates.push(path); }
    catch { /* 読めない画面契約はこの作業記録のものと決められないので数えない。 */ }
  }
  if (!candidates.length) return { reason: "この作業記録の画面契約（docs/product/ui/*.json）がありません。" };
  if (candidates.length > 1) return { reason: `この作業記録の画面契約が複数あり、1 つに決められません: ${candidates.join("、")}` };
  const uiContract = candidates[0];
  let checked;
  try { checked = await validateUiContract(root, uiContract, { sessionId: session }); }
  catch (error) { return { uiContract, reason: `画面契約が検査を通りません: ${redact(error.message)}` }; }
  const artifacts = [...new Set([...checked.contract.screens.map((screen) => screen.source.path), ...checked.contract.runtime.fixtures.map((ref) => ref.path)])];
  if (!artifacts.length) return { uiContract, reason: "画面契約から試作のファイルを決められません。" };
  return { uiContract, artifacts };
}

function approvalArgs({ session, gate, actor, evidence, artifacts = [], uiContract }) {
  return ["approval", "create", `--session=${session}`, `--gate=${gate}`, `--actor=${actor}`, `--evidence=${evidence}`,
    ...artifacts.map((path) => `--artifact=${path}`), ...(uiContract ? [`--ui-contract=${uiContract}`] : [])];
}

// 写して打てる形の行（人が読む表示用。board はこの文字列を実行しない）。
function commandLine({ session, gate, intakeId, artifacts, uiContract }) {
  // 依頼の承認は、ボタンでない時は人が会話で言った承認の言葉で記録する（--via board はボタンの押下だけが使う）。
  if (gate === "product-intent" && intakeId) return `node tools/harness.mjs intake approve --id ${intakeId} --via chat --quote ${QUOTE_PLACEHOLDER}`;
  const parts = ["node tools/harness.mjs approval create", `--session ${session}`, `--gate ${gate}`, `--actor ${ACTOR_PLACEHOLDER}`, `--evidence ${EVIDENCE_PLACEHOLDER}`];
  if (gate === "ui-mock") {
    parts.push(...(artifacts?.length ? artifacts.map((path) => `--artifact ${path}`) : ["--artifact <画面の試作のファイル>"]));
    parts.push(`--ui-contract ${uiContract ?? "docs/product/ui/<画面契約>.json"}`);
  }
  return parts.join(" ");
}

// その作業記録で出せるボタン（3 つの関門）と、ほかの関門の CLI の行を返す。ファイルは書かない。
// 返り値: { session, gate, gateStatus, buttons: [{ gate, label, available, reason, command, note? }], commands: [{ gate, label, command }] }
export async function gateActions(root, session) {
  const { fields } = await readSession(root, session);
  const active = fields.status === "active";
  const pendingOther = (gate) => fields.gate_status === "pending" && fields.gate && fields.gate !== gate;
  const common = (gate) => !active ? inactiveReason(fields)
    : pendingOther(gate) ? `先に関門 ${fields.gate}（${label(fields.gate)}）を解いてください。` : null;
  const buttons = [];
  const product = await productIntentRoute(root, fields);
  buttons.push({ gate: "product-intent", label: label("product-intent"), route: product.kind === "intake" ? "intake approve" : "approval create",
    available: !common("product-intent") && !product.reason, reason: common("product-intent") ?? product.reason ?? null,
    command: commandLine({ session, gate: "product-intent", intakeId: product.id }) });
  const ui = await uiMockTarget(root, session);
  buttons.push({ gate: "ui-mock", label: label("ui-mock"), route: "approval create",
    available: !common("ui-mock") && !ui.reason, reason: common("ui-mock") ?? ui.reason ?? null,
    command: commandLine({ session, gate: "ui-mock", artifacts: ui.artifacts, uiContract: ui.uiContract }) });
  buttons.push({ gate: "production-deploy", label: label("production-deploy"), route: "approval create",
    available: !common("production-deploy"), reason: common("production-deploy"),
    command: commandLine({ session, gate: "production-deploy" }),
    note: `${label("production-deploy")}は${DEPLOY_NOTE}。配備は別の手順で人が行う。` });
  const commands = (await humanGates(root)).filter((gate) => !BUTTON_GATES.includes(gate))
    .map((gate) => ({ gate, label: label(gate), command: commandLine({ session, gate }) }));
  return { session, gate: fields.gate ?? null, gateStatus: fields.gate_status ?? null, buttons, commands };
}

function validateAnswer({ session, gate, actor, statement, now }) {
  if (!BUTTON_GATES.includes(gate)) throw new Error(`board で応答できる関門は ${BUTTON_GATES.join("・")} だけです。`);
  checkSessionId(session);
  if (typeof actor !== "string" || typeof statement !== "string") throw new Error("名前と判断の文を書いてください。");
  const cleanActor = cleanInline(actor);
  const cleanStatement = String(statement).replaceAll("\r\n", "\n").trim();
  if (!cleanActor) throw new Error("名前を書いてください。");
  if (!cleanStatement) throw new Error("判断の文（何を確かめて了承したか）を書いてください。");
  if (cleanActor.length > ACTOR_LIMIT) throw new Error(`名前は ${ACTOR_LIMIT} 文字までです。`);
  if (cleanStatement.length > STATEMENT_LIMIT) throw new Error(`判断の文は ${STATEMENT_LIMIT} 文字までです。`);
  if (/[\x00-\x1f\x7f]/.test(cleanActor)) throw new Error("名前に制御文字があります。");
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(cleanStatement)) throw new Error("判断の文に制御文字があります。");
  const at = now === undefined ? new Date() : new Date(now);
  if (Number.isNaN(at.getTime())) throw new Error("時刻が正しくありません。");
  try { assertNoSecrets(JSON.stringify({ session, gate, actor: cleanActor, statement: cleanStatement })); }
  catch { throw new Error("秘密らしい文字列（token・password など）が含まれています。消してから書いてください。"); }
  return { actor: cleanActor, statement: cleanStatement, at };
}

function evidenceText({ session, gate, actor, statement, decidedAt, command }) {
  const quoted = statement.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
  return [
    `# 関門の判断の記録（board 経由）`,
    "",
    `- 作業記録: ${session}`,
    `- 関門: ${gate}（${label(gate)}）`,
    `- 判断した人: ${actor}（board の画面で入力された名前。本人確認はしていない）`,
    `- 時刻: ${decidedAt}`,
    `- 経路: board 経由（node tools/harness.mjs board の画面のボタン）`,
    `- 記録に使う CLI: ${command}`,
    ...(gate === "production-deploy" ? [`- 注意: この${label(gate)}は${DEPLOY_NOTE}。`] : []),
    "",
    "## 判断の文",
    "",
    quoted,
    "",
  ].join("\n");
}

async function writeEvidence(root, { session, gate, at, content }) {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(".", "");
  for (let n = 1; n <= 20; n += 1) {
    const relative = `work/evidence/board/${stamp}-${session}-${gate}${n === 1 ? "" : `-${n}`}.md`;
    const path = pathInside(root, relative, "evidence");
    if (await exists(path)) continue;
    await atomicWrite(path, content);
    return relative;
  }
  throw new Error("同じ時刻の証拠のファイルが多すぎます。少し待ってからやり直してください。");
}

export function runCli(root, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(root, "tools/harness.mjs"), ...args],
      { cwd: root, encoding: "utf8", timeout: CLI_TIMEOUT, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), spawnError: error && typeof error.code !== "number" ? error.message : null }));
  });
}

// CLI の英語の理由に日本語の説明を付ける。原文は添える（伏せ字を通す）。
const KNOWN_REASONS = [
  [/requires an active session/i, "作業記録が進行中（active）ではありません。"],
  [/Session state changed before approval/i, "承認の途中で作業記録の状態が変わりました。確かめてからやり直してください。"],
  [/requires a linked requirement/i, "作業記録に要件が結び付いていません。"],
  [/requires an accepted requirement/i, "要件が accepted になっていません。"],
  [/Use intake approve/i, "この要件は依頼（intake）から作られているので、intake approve で承認します。"],
  [/Resolve the existing gate first/i, "別の関門が判断待ちです。先にその関門を解いてください。"],
  [/material questions are open/i, "依頼の重要な質問に未回答のものがあります。"],
  [/人に聞く問い:/, "人の判断の問いに、人が会話で答えた記録がありません。問いを人に見せ、人の言葉で記録してから押してください。"],
  [/人に聞き直す問い:/, "記録した人の答えを、答えを記録した会話の記録で照らし直せません（会話の記録が消えた・別の PC など）。前の答えを人に見せ、人の了承で記録し直してから押してください。"],
  [/board の受領を使えません/, "ボタンの押下の受領を使えません。もう一度押してください。"],
  [/Intake not found/i, "依頼の記録が見つかりません。"],
  [/Unknown human gate/i, "この案件の設定（harness.config.json）に無い関門です。"],
  [/UI contract/i, "画面契約が検査を通りません。"],
  [/ENOENT/i, "必要なファイルが見つかりません。"],
];

function rejection(result) {
  const raw = redact((result.stderr || result.spawnError || "").trim()).replace(/^Harness error:\s*/m, "").slice(0, 2000);
  const explained = KNOWN_REASONS.find(([pattern]) => pattern.test(raw))?.[1];
  return `CLI が関門の記録を拒みました（終了コード ${result.code}）。${explained ?? ""}${raw ? `原文: ${raw}` : ""}`.trim();
}

// 関門に答える: 入力を検査 → 作業記録が active かを確かめる → 証拠のファイルを書く → 既存の CLI を子のプロセスで呼ぶ → 結果を返す。
// 返り値: { ok: true, receiptPath, evidencePath, message } か { ok: false, error, evidencePath? }（error は日本語）。
// 作業記録が active でない時は証拠のファイルを書かずに拒む。approval create の経路は CLI（approval.mjs）も確かめる
// （書く間に状態が変わった時の守り）が、intake approve の経路は作業記録の status を見ないので、この検査だけが守る。
// CLI が拒んだ時、証拠のファイルは残るが受領証はできない（CLI が書かない）。
export async function answerGate(root, { session, gate, actor, statement, now } = {}) {
  let input, fields;
  try {
    input = validateAnswer({ session, gate, actor, statement, now });
    ({ fields } = await readSession(root, session));
  } catch (error) { return { ok: false, error: error.message }; }
  if (fields.status !== "active") return { ok: false, error: inactiveReason(fields) };
  let args, command, boardIntake = null;
  if (gate === "ui-mock") {
    const ui = await uiMockTarget(root, session);
    if (ui.reason) return { ok: false, error: `画面の承認のボタンは使えません。${ui.reason}` };
    command = commandLine({ session, gate, artifacts: ui.artifacts, uiContract: ui.uiContract });
    args = (evidence) => approvalArgs({ session, gate, actor: input.actor, evidence, artifacts: ui.artifacts, uiContract: ui.uiContract });
  } else if (gate === "product-intent") {
    const route = await productIntentRoute(root, fields);
    if (route.kind === "intake") {
      if (!route.id) return { ok: false, error: route.reason };
      // 証拠に残す CLI の行は、board が実際に打つ経路（--via board）で書く。
      command = `node tools/harness.mjs intake approve --id ${route.id} --via board --board-receipt <ボタンの押下の受領> --actor ${ACTOR_PLACEHOLDER} --evidence ${EVIDENCE_PLACEHOLDER}`;
      boardIntake = route.id;
      args = (evidence, receipt) => ["intake", "approve", `--id=${route.id}`, "--via=board", `--board-receipt=${receipt}`, `--actor=${input.actor}`, `--evidence=${evidence}`];
    } else {
      // 要件が accepted でない等の拒否は CLI に任せる（正本の検査は CLI にある）。
      command = commandLine({ session, gate });
      args = (evidence) => approvalArgs({ session, gate, actor: input.actor, evidence });
    }
  } else {
    command = commandLine({ session, gate });
    args = (evidence) => approvalArgs({ session, gate, actor: input.actor, evidence });
  }
  let evidencePath;
  try {
    evidencePath = await writeEvidence(root, { session, gate, at: input.at,
      content: evidenceText({ session, gate, actor: input.actor, statement: input.statement, decidedAt: input.at.toISOString(), command }) });
  } catch (error) { return { ok: false, error: `証拠のファイルを書けません: ${redact(error.message)}` }; }
  // 依頼の承認は、人の押下ごとに使い捨ての受領を書き、CLI（intake approve --via board）がそれを確かめて消す。
  // この関数は board のサーバーが token・Host・Origin の検査を通った POST の時だけ呼ぶ。
  let decision = null;
  if (boardIntake) {
    try { decision = await writeBoardDecision(root, { intakeId: boardIntake, session }); }
    catch (error) { return { ok: false, error: `ボタンの押下の受領を書けません: ${redact(error.message)}`, evidencePath }; }
  }
  const result = await runCli(root, args(evidencePath, decision));
  // CLI が使わずに断った時は、残った受領を消す（使った時は CLI が消している）。
  if (decision) await rm(pathInside(root, `${BOARD_DECISIONS_DIRECTORY}/${decision}.json`, "board decision"), { force: true }).catch(() => {});
  if (result.code !== 0) return { ok: false, error: rejection(result), evidencePath };
  const receiptPath = gateRelative(session, gate);
  let receipt;
  try { receipt = await readJson(pathInside(root, receiptPath, "receipt")); }
  catch { return { ok: false, error: `CLI は成功を返しましたが、受領証（${receiptPath}）を読めません。`, evidencePath }; }
  if (receipt.decision !== "approved" || receipt.evidence !== evidencePath) {
    return { ok: false, error: `CLI は成功を返しましたが、受領証（${receiptPath}）がこの判断の証拠を指していません。`, evidencePath };
  }
  const message = gate === "production-deploy"
    ? `${label(gate)}を記録しました。${DEPLOY_NOTE}。配備は別の手順で人が行ってください。`
    : `${label(gate)}を記録しました。`;
  return { ok: true, receiptPath, evidencePath, message };
}
