// 案件の board の関門の応答。
// board は承認のファイル（work/approvals/）を直接書かない。人の答えを証拠のファイルに書き、既存の CLI
// （intake approve か approval create）を子のプロセスで呼んで、CLI に受領証を作らせる。受領証の形は CLI で作ったものと同じ。
// approval create の関門 6 つは、判断の頁（buildDecisionPage。控えの頁と同じ中身）で人が項目ごとに答える。
// 依頼（intake）から作った要件の作るものの決定だけは、今までどおり intake approve のボタンと判断の文で答える。
// 骨子の合意の差し戻しだけは、今の版への有効な合意の受領証があれば、approval.mjs の関数で取り消す（承認は作らない。止める側の動きだけ）。
// actor は本人確認しない（受領証の provenance と同じ）。シェルは使わず、引数は配列で渡す。
import { execFile } from "node:child_process";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { assertNoSecrets, atomicWrite, cleanInline, exists, parseFrontmatter, pathInside, readJson, redact, SESSION_ID } from "./shared.mjs";
import { validateUiContract } from "./ui-contract.mjs";
import { BOARD_DECISIONS_DIRECTORY, writeBoardDecision } from "./intake.mjs";
import { approvedElsewhereCommand, BRIEF_GATE, DECISION_GATES, GIT_HEAD, productIntentIntake, productIntentIntakeMessage, requirementNotAcceptedMessage, revokeBriefAgreementByReturn } from "./approval.mjs";
import { BRIEF_OUTLINE_MISSING_CODE, hasBriefLedger, intakeForSession } from "./intake-brief.mjs";
import { buildDecisionPage, GATE_LABELS, readLatestDecisionSpec } from "./decision-page.mjs";

// 「確かめて答える」を出す関門（approval create の関門 6 つ全部）。
export const BUTTON_GATES = DECISION_GATES;
// 見せる物の指定（approval page --write）が無いと頁を作れない関門。見せる物は AI が書いた証拠のファイルと --artifact で決まる。
export const SPEC_GATES = Object.freeze(["sensitive-data-or-permission-change", "destructive-migration", "production-deploy"]);
const DEFAULT_HUMAN_GATES = ["product-intent", "ui-mock", "verdict-contract", "sensitive-data-or-permission-change", "destructive-migration", "production-deploy"];
export const DEPLOY_NOTE = "承認を記録するだけで、配備はしない";
export const ACTOR_LIMIT = 100;
export const STATEMENT_LIMIT = 4000;
export const ITEM_NOTE_LIMIT = 1000;
export const CHECKS_LIMIT = 500;
// 項目の答え。check の項目は ○（ok）・×（ng）・？（unknown）。choice の項目は選択肢の値か ？（unknown）。
export const CHECK_ANSWERS = Object.freeze(["ok", "ng", "unknown"]);
const ANSWER_LABEL = Object.freeze({ ok: "○（確かめた）", ng: "×（違う）", unknown: "？（分からない）" });
const DECISIONS = Object.freeze(["approve", "return"]);
const VERSION = /^[a-f0-9]{64}$/;
const CLI_TIMEOUT = 120_000;
const ACTOR_PLACEHOLDER = '"<名前>"';
const EVIDENCE_PLACEHOLDER = "<判断を書いた証拠のファイル>";
const QUOTE_PLACEHOLDER = '"<人の承認の言葉そのまま>"';
const RECEIPT_PLACEHOLDER = "<押下の受領>";

const label = (gate) => GATE_LABELS[gate] ?? gate;
const gateRelative = (session, gate) => `work/approvals/${session}/${gate}.json`;

function checkSessionId(session) {
  if (typeof session !== "string" || !SESSION_ID.test(session)) throw new Error("作業記録の id の形が正しくありません。");
  return session;
}

// 骨子の合意（brief）は、骨子の台帳を持つ依頼の作業記録だけで「確かめて答える」を出す（BUTTON_GATES には入れない。ほかの作業記録の欄は今までどおり）。
function checkGate(gate) {
  if (gate !== BRIEF_GATE && !BUTTON_GATES.includes(gate)) throw new Error(`board で応答できる関門は ${[...BUTTON_GATES, BRIEF_GATE].join("・")} だけです。`);
  return gate;
}

// その作業記録の依頼が骨子の段を通る依頼か（骨子の台帳を持つ）。
async function briefIntake(root, session) {
  const manifest = await intakeForSession(root, session);
  return manifest && hasBriefLedger(manifest) ? manifest : null;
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
const pendingOther = (fields, gate) => fields.gate_status === "pending" && fields.gate && fields.gate !== gate;
const pendingReason = (fields) => `別の関門が判断待ちです。先に関門 ${fields.gate}（${label(fields.gate)}）を解いてください。`;

async function humanGates(root) {
  try {
    const config = await readJson(join(root, "harness.config.json"));
    if (Array.isArray(config.humanGates) && config.humanGates.every((gate) => typeof gate === "string")) return config.humanGates;
  } catch { /* 読めない時は既定の一覧で CLI の行だけを出す。承認の可否は CLI が決める。 */ }
  return DEFAULT_HUMAN_GATES;
}

// 作るものの決定の経路。依頼から作った要件（要件の frontmatter に intake があるか、作業記録・要件のパスに結ぶ依頼の記録がある）は
// intake approve（質問台帳を検査する）、ほかは判断の頁（approval create）。振り分けは approval create と同じ関数（productIntentIntake）で決める。
async function productIntentRoute(root, fields) {
  const requirement = fields.requirement;
  if (!requirement || requirement === "unassigned") return { kind: "approval", reason: "作業記録に要件が結び付いていません。" };
  let requirementFields;
  try { requirementFields = parseFrontmatter(await readFile(pathInside(root, requirement, "requirement"), "utf8")); }
  catch { return { kind: "approval", reason: `要件のファイルを読めません: ${requirement}` }; }
  const intake = await productIntentIntake(root, { session: fields.id, requirementPath: requirement, requirementFields });
  if (intake?.kind === "use-intake") return { kind: "intake", id: intake.id };
  // 依頼の承認のボタンでは進めない断り（読めない依頼の記録・読めない欄・承認が済んだ依頼の要件を別の作業記録で扱う）は、理由と次の手を出して、頁も開かない。
  if (intake) {
    const command = intake.kind === "approved-elsewhere" ? approvedElsewhereCommand(intake) : null;
    return { kind: "approval", reason: productIntentIntakeMessage(intake, { session: fields.id, requirementPath: requirement }), ...(command ? { command } : {}) };
  }
  if (requirementFields.status !== "accepted") return { kind: "approval", reason: requirementNotAcceptedMessage(requirement, requirementFields.status) };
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

const pageCommand = (session, gate) => `node tools/harness.mjs approval page --session ${session} --gate ${gate} --artifact <見せる物のファイル> --write`;

// 写して打てる形の行（人が読む表示用。board はこの文字列を実行しない）。
// 判断の頁の関門は、頁を開けない時の会話の道（控えの頁を見せてから、人の承認の言葉で記録する）。
function commandLine({ session, gate, intakeId, artifacts, uiContract }) {
  // 依頼の承認は、ボタンでない時は人が会話で言った承認の言葉で記録する（--via board はボタンの押下だけが使う）。
  if (gate === "product-intent" && intakeId) return `node tools/harness.mjs intake approve --id ${intakeId} --via chat --quote ${QUOTE_PLACEHOLDER}`;
  const parts = ["node tools/harness.mjs approval create", `--session ${session}`, `--gate ${gate}`, "--via chat", `--quote ${QUOTE_PLACEHOLDER}`];
  if (artifacts?.length) parts.push(...artifacts.map((path) => `--artifact ${path}`));
  else if (gate === "ui-mock") parts.push("--artifact <画面の試作のファイル>");
  else if (SPEC_GATES.includes(gate)) parts.push("--artifact <見せる物のファイル>");
  if (gate === "ui-mock") parts.push(`--ui-contract ${uiContract ?? "docs/product/ui/<画面契約>.json"}`);
  return parts.join(" ");
}

// 頁を作る時の見せる物（approval page --write の指定があればそれ、無ければ作業記録から決める）。
// 返り値: { artifact, uiContract? } か { reason, next? }。ファイルは書かない。
async function pageTargets(root, session, gate) {
  let spec;
  try { spec = await readLatestDecisionSpec(root, session, gate); }
  catch (error) { return { reason: `見せる物の指定（work/evidence/decision-pages/）を読めません: ${redact(error.message)}` }; }
  if (spec) return { artifact: spec.artifact, ...(spec.uiContract ? { uiContract: spec.uiContract } : {}), specPath: spec.path };
  if (SPEC_GATES.includes(gate)) {
    return { reason: `${label(gate)}の頁は、見せる物の指定（AI が approval page --write で作る）が無いと開けません。`,
      next: `AI が ${pageCommand(session, gate)} を打ってから、頁を開き直してください。` };
  }
  if (gate === "ui-mock") {
    const ui = await uiMockTarget(root, session);
    if (ui.reason) return { reason: ui.reason, next: `画面契約を確かめるか、AI が node tools/harness.mjs approval page --session ${session} --gate ui-mock --artifact <画面の試作のファイル> --ui-contract <画面契約> --write を打ってから、頁を開き直してください。`, uiContract: ui.uiContract };
    return { artifact: ui.artifacts, uiContract: ui.uiContract };
  }
  return { artifact: [] };
}

// CLI・頁の部品の英語の理由に日本語の説明を付ける。原文は添える（伏せ字を通す）。
const KNOWN_REASONS = [
  [/requires an active session/i, "作業記録が進行中（active）ではありません。"],
  [/Session state changed before approval/i, "承認の途中で作業記録の状態が変わりました。確かめてからやり直してください。"],
  [/requires a linked requirement/i, "作業記録に要件が結び付いていません。"],
  [/status が accepted になっていません/, "要件が accepted になっていません。"],
  [/依頼（intake）から作った物なので/, "この要件は依頼（intake）から作られているので、intake approve で承認します。"],
  [/の承認は済んでいます。別の作業記録/, "この要件の依頼の承認は済んでいます。別の作業記録からは承認しません。"],
  [/依頼の記録を読めません/, "読めない依頼の記録があります。git で戻してから頁を開き直してください。"],
  [/intake: の欄を読めません/, "要件の文書の intake: の欄を読めません。git で前の値に戻してください。"],
  [/承認を止める物が残っています/, "要件のまとまりに、承認を止める物（未決・雛形の残り・要求や受入条件の不足など）が残っています。片付けてから頁を開き直してください。"],
  [/Resolve the existing gate first/i, "別の関門が判断待ちです。先にその関門を解いてください。"],
  [/大事な問いが \d+ 件、答えの無いまま開いています/, "依頼の重要な質問に未回答のものがあります。"],
  [/人に聞く問い:/, "人の判断の問いに、人が会話で答えた記録がありません。問いを人に見せ、人の言葉で記録してから押してください。"],
  [/人に聞き直す問い:/, "記録した人の答えを、答えを記録した会話の記録で照らし直せません（会話の記録が消えた・別の PC など）。前の答えを人に見せ、人の了承で記録し直してから押してください。"],
  [/人に確かめ直す問い:/, "骨子の合意で閉じた目的・範囲の問いを、骨子の合意の受領証と版で確かめられません。骨子の合意を取り直すか、その問いを人の言葉で記録し直してから押してください。"],
  [/骨子の台帳の「あなたの言葉」の行を/, "骨子の台帳の人の言葉の行を、答えを記録した会話の記録で確かめられません。AI がその項目を聞き直して記録し直してから、頁を開き直してください。"],
  [/見た後に変わった/, "頁を開いた後に、承認が固定するファイルが変わりました。頁を開き直して確かめ直してください。"],
  [/board の受領を使えません/, "ボタンの押下の受領を使えません。もう一度押してください。"],
  [/Intake not found/i, "依頼の記録が見つかりません。"],
  [/Unknown human gate/i, "この案件の設定（harness.config.json）に無い関門です。"],
  [/UI contract/i, "画面契約が検査を通りません。"],
  [/ENOENT/i, "必要なファイルが見つかりません。"],
];
const explain = (raw) => KNOWN_REASONS.find(([pattern]) => pattern.test(raw))?.[1];

function rejection(result) {
  const raw = redact((result.stderr || result.spawnError || "").trim()).replace(/^Harness error:\s*/m, "").slice(0, 2000);
  return `CLI が関門の記録を拒みました（終了コード ${result.code}）。${explain(raw) ?? ""}${raw ? `原文: ${raw}` : ""}`.trim();
}

function pageFailure(error) {
  const raw = redact(String(error?.message ?? error ?? "理由不明")).slice(0, 2000);
  return `判断の頁を作れません。${explain(raw) ?? ""}原文: ${raw}`;
}

// 頁を開けるか（開ける時は頁も返す）。作業記録の状態 → 経路 → 見せる物 → 頁の順に確かめる。ファイルは書かない。
// 返り値: { ok: true, page, artifact, uiContract? } か { ok: false, error, next? }。
async function openPage(root, session, gate, fields, { listing = false, productRoute = null } = {}) {
  if (fields.status !== "active") return { ok: false, error: inactiveReason(fields) };
  // 骨子の合意: 見せる物は道具が骨子の台帳から決める。作業記録の関門の欄（作るものの決定の判断待ち）は見ない。
  // 台帳の人の言葉の行の照らし直し（会話の記録を読む）は、人が頁を開く時と答える時に行う。欄の一覧（listing。board が状態を描くたびに呼ぶ）では省く。
  if (gate === BRIEF_GATE) {
    if (!await briefIntake(root, session)) return { ok: false, error: "この作業記録の依頼に骨子の台帳がありません（骨子の合意は、骨子の段を通る依頼だけにあります）。" };
    try { return { ok: true, page: await buildDecisionPage(root, { session, gate }, listing ? { reverifyBrief: false } : {}), artifact: [] }; }
    catch (error) {
      // 整理した骨子（outline）が無い・足りない時は、AI が整理を書くのが次の手（人の言葉の写しだけの頁は作らない）。
      const next = error?.code === BRIEF_OUTLINE_MISSING_CODE ? "AI が整理した骨子（intake brief outline）を書いて記録してから、頁を開き直してください。" : "AI が出どころの無い項目を会話で聞いて記録し直してから、頁を開き直してください。";
      return { ok: false, error: pageFailure(error), next };
    }
  }
  if (pendingOther(fields, gate)) return { ok: false, error: pendingReason(fields) };
  if (gate === "product-intent") {
    // 欄の一覧（gateActions）は、先に決めた経路を渡す（依頼の記録を 2 度読まない）。
    const route = productRoute ?? await productIntentRoute(root, fields);
    if (route.kind === "intake") return { ok: false, error: "この要件は依頼（intake）から作られているので、判断の頁ではなく board の「作るものの決定を記録する」のボタン（intake approve）で答えます。" };
    if (route.reason) return { ok: false, error: route.reason };
  }
  const targets = await pageTargets(root, session, gate);
  if (targets.reason) return { ok: false, error: targets.reason, ...(targets.next ? { next: targets.next } : {}) };
  let page;
  try { page = await buildDecisionPage(root, { session, gate, artifact: targets.artifact, ...(targets.uiContract ? { ui_contract: targets.uiContract } : {}) }); }
  catch (error) { return { ok: false, error: pageFailure(error), next: `直してから頁を開き直してください。見せる物の指定を作り直す時は ${pageCommand(session, gate)}。` }; }
  return { ok: true, page, artifact: targets.artifact, ...(targets.uiContract ? { uiContract: targets.uiContract } : {}) };
}

// その作業記録の関門の欄。approval create の関門 6 つに「確かめて答える」（判断の頁）を出し、依頼の要件の作るものの決定だけ intake approve のボタンを出す。
// 頁を開けない時は理由と次の手を出す。ファイルは書かない（頁を開けるかを確かめるため、判断待ちでない関門以外の頁を作って読む）。
// 返り値: { session, gate, gateStatus, buttons: [{ gate, label, route, available, reason, next?, command, note? }], commands: [{ gate, label, command }] }
export async function gateActions(root, session) {
  const { fields } = await readSession(root, session);
  const buttons = [];
  for (const gate of BUTTON_GATES) {
    const note = gate === "production-deploy" ? `${label(gate)}の承認は${DEPLOY_NOTE}。配備は別の手順で人が行う。` : undefined;
    let product = null;
    if (gate === "product-intent") {
      product = await productIntentRoute(root, fields);
      if (product.kind === "intake") {
        const blocked = fields.status !== "active" ? inactiveReason(fields) : pendingOther(fields, gate) ? pendingReason(fields) : product.reason ?? null;
        buttons.push({ gate, label: label(gate), route: "intake approve", available: !blocked, reason: blocked, command: commandLine({ session, gate, intakeId: product.id }) });
        continue;
      }
    }
    const opened = await openPage(root, session, gate, fields, { productRoute: product });
    let artifacts = opened.artifact, uiContract = opened.uiContract;
    if (!opened.ok && gate === "ui-mock") ({ artifacts, uiContract } = await uiMockTarget(root, session));
    buttons.push({ gate, label: label(gate), route: "decision page", available: opened.ok, reason: opened.ok ? null : opened.error,
      ...(opened.ok ? { version: opened.page.version } : opened.next ? { next: opened.next } : {}),
      // 承認の行を打っても進めない断り（承認が済んだ依頼の要件を別の作業記録で扱う）は、打てば進む行に替える。
      command: product?.command ?? commandLine({ session, gate, artifacts, uiContract }), ...(note ? { note } : {}) });
  }
  // 骨子の段を通る依頼の作業記録には、骨子の合意の「確かめて答える」を先頭に足す。
  if (await briefIntake(root, session)) {
    const opened = await openPage(root, session, BRIEF_GATE, fields, { listing: true });
    buttons.unshift({ gate: BRIEF_GATE, label: label(BRIEF_GATE), route: "decision page", available: opened.ok, reason: opened.ok ? null : opened.error,
      ...(opened.ok ? { version: opened.page.version } : opened.next ? { next: opened.next } : {}),
      // 会話の道は、人が頁の「答えをまとめる」でできた文を会話に貼り、道具がその発言を読む（--from-reply）。会話に文で答えた時は --quote と --check（確かめる項目は ok、選ぶ項目は選択肢の番号）。
      command: `node tools/harness.mjs approval create --session ${session} --gate ${BRIEF_GATE} --via chat --from-reply`,
      commandByWords: `node tools/harness.mjs approval create --session ${session} --gate ${BRIEF_GATE} --via chat --quote ${QUOTE_PLACEHOLDER} --check <項目ID>=ok（選ぶ項目は --check <項目ID>=<選択肢の番号>）` });
  }
  const commands = (await humanGates(root)).filter((gate) => !BUTTON_GATES.includes(gate) && gate !== BRIEF_GATE)
    .map((gate) => ({ gate, label: label(gate), command: `node tools/harness.mjs approval create --session ${session} --gate ${gate} --via chat --quote ${QUOTE_PLACEHOLDER}` }));
  return { session, gate: fields.gate ?? null, gateStatus: fields.gate_status ?? null, buttons, commands };
}

/**
 * 判断の頁のデータ（board の /decision が描く）。中身は控えの頁と同じ buildDecisionPage の結果。ファイルは書かない。
 * 返り値: { ok: true, session, gate, label, version, files, items, note, gitHead } か { ok: false, error, next? }（error は日本語）。
 */
export async function decisionPageData(root, session, gate) {
  let fields;
  try {
    checkGate(gate);
    ({ fields } = await readSession(root, session));
  } catch (error) { return { ok: false, error: error.message }; }
  const opened = await openPage(root, session, gate, fields);
  if (!opened.ok) return opened;
  const { page } = opened;
  return { ok: true, session: page.session, gate: page.gate, label: page.label, version: page.version, files: page.files, items: page.items, note: page.note, ...(page.brief ? { brief: { intakeId: page.brief.intakeId, request: page.brief.request } } : {}),
    gitHead: page.gitHead ?? null, ...(gate === "production-deploy" ? { deployNote: `${label(gate)}の承認は${DEPLOY_NOTE}。配備は別の手順で人が行う。` } : {}) };
}

// ---- 入力の検査 ----

function validTime(now) {
  const at = now === undefined ? new Date() : new Date(now);
  if (Number.isNaN(at.getTime())) throw new Error("時刻が正しくありません。");
  return at;
}

function validActor(actor) {
  if (typeof actor !== "string") throw new Error("名前を書いてください。");
  const clean = cleanInline(actor);
  if (!clean) throw new Error("名前を書いてください。");
  if (clean.length > ACTOR_LIMIT) throw new Error(`名前は ${ACTOR_LIMIT} 文字までです。`);
  if (/[\x00-\x1f\x7f]/.test(clean)) throw new Error("名前に制御文字があります。");
  return clean;
}

function validText(value, what, limit) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error(`${what}は文字で送ってください。`);
  const clean = value.replaceAll("\r\n", "\n").trim();
  if (clean.length > limit) throw new Error(`${what}は ${limit} 文字までです。`);
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(clean)) throw new Error(`${what}に制御文字があります。`);
  return clean;
}

function noSecrets(value) {
  try { assertNoSecrets(JSON.stringify(value)); }
  catch { throw new Error("秘密らしい文字列（token・password など）が含まれています。消してから書いてください。"); }
}

// 項目ごとの答えの形（頁と突き合わせる前）。[{ id, answer, note? }]。
function validChecks(checks) {
  if (!Array.isArray(checks)) throw new Error("項目ごとの答え（checks）を配列で送ってください。");
  if (checks.length > CHECKS_LIMIT) throw new Error(`項目ごとの答えは ${CHECKS_LIMIT} 件までです。`);
  return checks.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.id !== "string" || typeof entry.answer !== "string") throw new Error("項目ごとの答えは { id, answer, note? } の形で送ってください。");
    const note = validText(entry.note, `項目 ${entry.id.slice(0, 40)} の書き添え`, ITEM_NOTE_LIMIT);
    return { id: entry.id, answer: entry.answer, ...(note ? { note } : {}) };
  });
}

// 答えを頁の項目と突き合わせる。知らない項目・重なり・形の外れた答えは断る。答えの無い項目は answer: null。
function matchAnswers(page, checks) {
  const byId = new Map();
  for (const entry of checks) {
    if (byId.has(entry.id)) throw new Error(`項目 ${entry.id} の答えが 2 つあります。`);
    byId.set(entry.id, entry);
  }
  const known = new Set(page.items.map((item) => item.id));
  for (const id of byId.keys()) if (!known.has(id)) throw new Error(`頁に無い項目の答えがあります: ${id.slice(0, 80)}。頁を開き直してください。`);
  return page.items.map((item) => {
    const entry = byId.get(item.id);
    if (!entry) return { item, answer: null };
    const allowed = item.kind === "choice" ? [...item.choices.map((choice) => choice.value), "unknown"] : CHECK_ANSWERS;
    if (!allowed.includes(entry.answer)) throw new Error(`項目 ${item.id} の答え（${entry.answer.slice(0, 40)}）は選べる値ではありません。`);
    return { item, answer: entry.answer, ...(entry.note ? { note: entry.note } : {}) };
  });
}

const isSkip = (entry) => entry.item.id === "deploy-version" && entry.answer === "skip";
const isOk = (entry) => entry.answer !== null && entry.answer !== "unknown" && (entry.item.kind === "choice" ? !isSkip(entry) : entry.answer === "ok");
const isConcern = (entry) => entry.answer === "ng" || entry.answer === "unknown" || isSkip(entry);

function answerText(entry) {
  if (entry.answer === null) return "答えなし";
  if (entry.item.kind === "choice") {
    if (entry.answer === "unknown") return ANSWER_LABEL.unknown;
    const choice = entry.item.choices.find((item) => item.value === entry.answer);
    return `${choice?.label ?? entry.answer}（${entry.answer}）`;
  }
  return ANSWER_LABEL[entry.answer] ?? entry.answer;
}

const quote = (text) => text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");

function decisionEvidenceText({ session, gate, actor, decision, decidedAt, page, entries, note, command }) {
  return [
    "# 関門の判断の記録（board 経由）",
    "",
    `- 作業記録: ${session}`,
    `- 関門: ${gate}（${label(gate)}）`,
    `- 判断: ${decision === "approve" ? "承認" : "差し戻し（受領証は作らない）"}`,
    `- 判断した人: ${actor}（board の画面で入力された名前。本人確認はしていない）`,
    `- 時刻: ${decidedAt}`,
    "- 経路: board 経由（node tools/harness.mjs board の判断の頁で、人が項目ごとに答えた）",
    `- 頁の版: ${page.version}`,
    ...(page.gitHead ? [`- 頁を作った時の HEAD: ${page.gitHead}`] : []),
    ...(command ? [`- 記録に使う CLI: ${command}`] : []),
    ...(gate === "production-deploy" ? [`- 注意: この${label(gate)}の承認は${DEPLOY_NOTE}。`] : []),
    "",
    "## 項目ごとの答え",
    "",
    ...entries.flatMap((entry) => [
      `- ${entry.item.id}（${cleanInline(entry.item.label)}）: ${answerText(entry)}`,
      ...(entry.note ? [`  - 書き添え: ${cleanInline(entry.note)}`] : []),
    ]),
    "",
    "## 書き添え",
    "",
    note ? quote(note) : "（なし）",
    "",
  ].join("\n");
}

async function writeEvidence(root, { session, gate, at, content, suffix = "" }) {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(".", "");
  for (let n = 1; n <= 20; n += 1) {
    const relative = `work/evidence/board/${stamp}-${session}-${gate}${suffix}${n === 1 ? "" : `-${n}`}.md`;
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

async function removeDecision(root, id) {
  await rm(pathInside(root, `${BOARD_DECISIONS_DIRECTORY}/${id}.json`, "board decision"), { force: true }).catch(() => {});
}

// CLI が作った受領証が、この判断の証拠を指していることを確かめる。
async function checkReceipt(root, session, gate, evidencePath) {
  const receiptPath = gateRelative(session, gate);
  let receipt;
  try { receipt = await readJson(pathInside(root, receiptPath, "receipt")); }
  catch { return { ok: false, error: `CLI は成功を返しましたが、受領証（${receiptPath}）を読めません。`, evidencePath }; }
  if (receipt.decision !== "approved" || receipt.evidence !== evidencePath) {
    return { ok: false, error: `CLI は成功を返しましたが、受領証（${receiptPath}）がこの判断の証拠を指していません。`, evidencePath };
  }
  const message = gate === "production-deploy"
    ? `${label(gate)}の承認を記録しました。${DEPLOY_NOTE}。配備は別の手順で人が行ってください。`
    : `${label(gate)}を記録しました。`;
  return { ok: true, decision: "approve", receiptPath, evidencePath, message };
}

// 依頼の要件の作るものの決定（intake approve のボタン）。判断の文を証拠に書き、押下ごとの使い捨ての受領を書いて CLI を呼ぶ（今までどおり）。
async function answerIntake(root, { session, gate, statement, at, actor }, route) {
  if (!route.id) return { ok: false, error: route.reason };
  let cleanStatement;
  try {
    if (typeof statement !== "string") throw new Error("判断の文（何を確かめて了承したか）を書いてください。");
    cleanStatement = validText(statement, "判断の文", STATEMENT_LIMIT);
    if (!cleanStatement) throw new Error("判断の文（何を確かめて了承したか）を書いてください。");
    noSecrets({ statement: cleanStatement });
  } catch (error) { return { ok: false, error: error.message }; }
  // 証拠に残す CLI の行は、board が実際に打つ経路（--via board）で書く。
  const command = `node tools/harness.mjs intake approve --id ${route.id} --via board --board-receipt <ボタンの押下の受領> --actor ${ACTOR_PLACEHOLDER} --evidence ${EVIDENCE_PLACEHOLDER}`;
  let evidencePath;
  try {
    evidencePath = await writeEvidence(root, { session, gate, at, content: [
      "# 関門の判断の記録（board 経由）", "",
      `- 作業記録: ${session}`,
      `- 関門: ${gate}（${label(gate)}）`,
      `- 判断した人: ${actor}（board の画面で入力された名前。本人確認はしていない）`,
      `- 時刻: ${at.toISOString()}`,
      "- 経路: board 経由（node tools/harness.mjs board の画面のボタン）",
      `- 記録に使う CLI: ${command}`, "",
      "## 判断の文", "",
      quote(cleanStatement), "",
    ].join("\n") });
  } catch (error) { return { ok: false, error: `証拠のファイルを書けません: ${redact(error.message)}` }; }
  // 依頼の承認は、人の押下ごとに使い捨ての受領を書き、CLI（intake approve --via board）がそれを確かめて消す。
  let decision;
  try { decision = await writeBoardDecision(root, { intakeId: route.id, session }); }
  catch (error) { return { ok: false, error: `ボタンの押下の受領を書けません: ${redact(error.message)}`, evidencePath }; }
  const result = await runCli(root, ["intake", "approve", `--id=${route.id}`, "--via=board", `--board-receipt=${decision}`, `--actor=${actor}`, `--evidence=${evidencePath}`]);
  // CLI が使わずに断った時は、残った受領を消す（使った時は CLI が消している）。
  await removeDecision(root, decision);
  if (result.code !== 0) return { ok: false, error: rejection(result), evidencePath };
  return checkReceipt(root, session, gate, evidencePath);
}

// 判断の頁の答え。頁を作り直して見た版と比べ、項目ごとの答えを確かめてから書く。
async function answerDecision(root, input, fields, at, actor) {
  const { session, gate } = input;
  let decision, version, shownHead, checks, note;
  try {
    decision = input.decision;
    if (!DECISIONS.includes(decision)) throw new Error("判断（decision）は approve（承認）か return（差し戻し）で送ってください。");
    version = input.version;
    if (typeof version !== "string" || !VERSION.test(version)) throw new Error("見た頁の版（version）がありません。頁を開き直してください。");
    // 頁を開いた時に受け取った出す版の HEAD（本番への反映だけ。ほかの関門と git の読めない案件は null）。送られない時は null と同じに扱う
    // （頁の HEAD が読めれば違うので断られる）。
    shownHead = input.gitHead ?? null;
    if (shownHead !== null && (typeof shownHead !== "string" || !GIT_HEAD.test(shownHead))) throw new Error("見た頁の出す版の HEAD（gitHead）の形が正しくありません。頁を開き直してください。");
    checks = validChecks(input.checks);
    note = validText(input.note, "書き添え", STATEMENT_LIMIT);
    noSecrets({ actor, checks, note });
  } catch (error) { return { ok: false, error: error.message }; }
  const opened = await openPage(root, session, gate, fields);
  if (!opened.ok) return { ok: false, error: opened.error, ...(opened.next ? { next: opened.next } : {}) };
  const { page } = opened;
  if (page.version !== version) {
    return { ok: false, error: `見た後に変わった: 頁を開いた後に、承認が固定するファイルが変わりました（見た版 ${version.slice(0, 16)}、今の版 ${page.version.slice(0, 16)}）。何も記録していません。`, next: "頁を開き直し、今の物で確かめ直してから答えてください。" };
  }
  // 頁を開いた後に出す版の HEAD が変わった（片方だけ読める時を含む）。版と同じく、承認も差し戻しも書かずに断る。
  const currentHead = page.gitHead ?? null;
  if (currentHead !== shownHead) {
    const short = (head) => (head ? head.slice(0, 12) : "読めない");
    return { ok: false, error: `見た後に変わった（出す版の HEAD が変わった）: 頁を開いた後に、出す版（HEAD）が変わりました（見た HEAD ${short(shownHead)}、今の HEAD ${short(currentHead)}）。何も記録していません。`, next: "頁を開き直し、今の出す版で確かめ直してから答えてください。" };
  }
  let entries;
  try { entries = matchAnswers(page, checks); } catch (error) { return { ok: false, error: error.message }; }
  if (decision === "approve") {
    const missing = entries.filter((entry) => entry.answer === null).map((entry) => entry.item.id);
    if (missing.length) return { ok: false, error: `答えていない項目があります: ${missing.join("、")}。全部の項目に答えてから承認してください。` };
    if (entries.some(isSkip)) return { ok: false, error: "本番に出す版で「見送る」を選んだので、承認しません。見送る時は差し戻してください。" };
    const concerns = entries.filter((entry) => !isOk(entry)).map((entry) => entry.item.id);
    if (concerns.length) return { ok: false, error: `○ でない項目があります: ${concerns.join("、")}。× か ？ がある時は差し戻してください。` };
    // 骨子の合意: ○ の項目の書き添えと、全体の書き添えは、合意の後どこにも入らない（要件の文書に入るのは、確かめた整理の文と選んだ答えだけ）。
    // 書き添えがある時は合意にしない（会話に貼る答えの文と同じ扱い。気になった点の補足は、選んだ答えと一緒に記録するので止めない）。
    if (gate === BRIEF_GATE) {
      const noted = entries.filter((entry) => entry.note && entry.item.kind !== "choice").map((entry) => entry.item.id);
      if (noted.length || note) {
        return { ok: false, error: `${noted.length ? `○ の項目に書き添えがあります: ${noted.join("、")}。` : "全体の書き添えがあります。"}書き添えた事は合意の後どこにも入らないので、合意を記録しません。何も記録していません。`,
          next: "直しがある項目は × を選んで（直しの文を書き添えて）差し戻してください。AI が直して見せ直します。○ のままでよければ、書き添えを空にして承認してください（気になった点の補足は、そのままで構いません）。直しを入れてそのまま進める時は、骨子の 1 枚（HTML の頁）で「この直しを入れて進める」を選び、「答えをまとめる」でできた文を会話に貼ってください。" };
      }
    }
  } else if (!entries.some(isConcern)) {
    return { ok: false, error: "差し戻す項目（× か ？、または本番に出す版の「見送る」）がありません。全部 ○ なら承認してください。" };
  }
  const artifacts = opened.artifact ?? [];
  const command = decision === "approve" ? ["node tools/harness.mjs approval create", `--session ${session}`, `--gate ${gate}`, "--via board", `--board-receipt ${RECEIPT_PLACEHOLDER}`,
    `--actor ${ACTOR_PLACEHOLDER}`, `--evidence ${EVIDENCE_PLACEHOLDER}`, ...artifacts.map((path) => `--artifact ${path}`), ...(opened.uiContract ? [`--ui-contract ${opened.uiContract}`] : [])].join(" ") : null;
  let evidencePath;
  try {
    const content = decisionEvidenceText({ session, gate, actor, decision, decidedAt: at.toISOString(), page, entries, note, command });
    noSecrets(content);
    evidencePath = await writeEvidence(root, { session, gate, at, content, suffix: decision === "return" ? "-return" : "" });
  } catch (error) { return { ok: false, error: `証拠のファイルを書けません: ${redact(error.message)}` }; }
  if (decision === "return") {
    // 骨子の合意: 今の版への有効な合意（board の合意でも会話の合意でも）がある時の差し戻しは、会話に × を貼った時と同じく、その受領証を取り消す
    // （一番新しい人の答えが合意でない時は、同じ版の前の合意を使えなくする。取り消した後、intake expand は断る）。
    let revoked = null;
    if (gate === BRIEF_GATE) {
      try { revoked = await revokeBriefAgreementByReturn(root, { session, version: page.version, evidencePath }); }
      catch (error) { return { ok: false, error: `差し戻しの証拠は残しましたが、前の骨子の合意の受領証を取り消せません: ${redact(error.message)}`, next: "もう一度差し戻してください。直らない時は、AI に、会話でこの頁の「答えをまとめる」でできた文を貼って伝えてください。", evidencePath }; }
    }
    return { ok: true, decision: "return", evidencePath, ...(revoked ? { revoked } : {}),
      message: `${label(gate)}を差し戻しました。答えと書き添えを証拠のファイルに残しました（受領証は作っていません）。${revoked ? `前の合意は取り消しました（同じ版の前の${label(gate)}の受領証 ${revoked}。AI が直して見せ直すまで、要件の文書は作られません）。` : ""}` };
  }
  // 承認は、人の押下ごとに使い捨ての受領（頁の版・項目ごとの答え）を書き、CLI（approval create --via board）がそれを確かめて消す。
  const answered = entries.map((entry) => ({ id: entry.item.id, answer: entry.answer, ...(entry.note ? { note: entry.note } : {}) }));
  let receipt;
  try { receipt = await writeBoardDecision(root, { gate, session, pageVersion: page.version, checks: answered, gitHead: currentHead }); }
  catch (error) { return { ok: false, error: `承認の押下の受領を書けません: ${redact(error.message)}`, evidencePath }; }
  const args = ["approval", "create", `--session=${session}`, `--gate=${gate}`, "--via=board", `--board-receipt=${receipt}`, `--actor=${actor}`, `--evidence=${evidencePath}`,
    ...artifacts.map((path) => `--artifact=${path}`), ...(opened.uiContract ? [`--ui-contract=${opened.uiContract}`] : [])];
  const result = await runCli(root, args);
  // CLI が使わずに断った時は、残った受領を消す（使った時は CLI が消している）。
  await removeDecision(root, receipt);
  if (result.code !== 0) return { ok: false, error: rejection(result), evidencePath };
  return checkReceipt(root, session, gate, evidencePath);
}

/**
 * 関門に答える。入力を検査 → 作業記録が active かを確かめる → 経路で分ける。
 * - 依頼の要件の作るものの決定: { session, gate, actor, statement }。判断の文を証拠に書き、intake approve --via board を呼ぶ。
 * - ほかの関門（判断の頁）: { session, gate, actor, version, gitHead?, checks: [{ id, answer, note? }], note?, decision: "approve" | "return" }。
 *   頁を作り直して版か出す版の HEAD（gitHead。頁を開いた時に受け取った物。本番への反映以外は null）が違えば「見た後に変わった」で断る。approve は全部 ○ と選択がそろった時だけで、証拠と使い捨ての受領を書いて
 *   approval create --via board を呼ぶ（CLI が断ったら受領を消す）。return は証拠のファイルだけを書き、受領証を作らない。
 * 返り値: { ok: true, decision, evidencePath, receiptPath?, message } か { ok: false, error, next?, evidencePath? }（error は日本語）。
 * 作業記録が active でない時・入力が外れた時・頁を開けない時・版が違う時は、何も書かずに断る。この関数は board のサーバーが
 * token・Host・Origin の検査を通った POST の時だけ呼ぶ。
 */
export async function answerGate(root, input = {}) {
  const { session, gate } = input;
  let fields, at, actor;
  try {
    checkGate(gate);
    checkSessionId(session);
    actor = validActor(input.actor);
    at = validTime(input.now);
    noSecrets({ session, gate, actor });
    ({ fields } = await readSession(root, session));
  } catch (error) { return { ok: false, error: error.message }; }
  if (fields.status !== "active") return { ok: false, error: inactiveReason(fields) };
  if (gate === "product-intent") {
    const route = await productIntentRoute(root, fields);
    if (route.kind === "intake") return answerIntake(root, { session, gate, statement: input.statement, at, actor }, route);
  }
  return answerDecision(root, input, fields, at, actor);
}
