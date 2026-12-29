// 関門の判断の頁の中身（見せる物・版・確かめる項目）を作り、読むだけの控えの頁（script を持たない静的な HTML）を書く。
// 見せる物は approvalTargets（approval create が受領証の artifactHashes に固定する組と同じ関数。証拠のファイルは除く）で決め、
// 版は pageVersion で決める（見せる物 = 固定する物）。board の頁と控えの頁は、どちらも buildDecisionPage の結果を描く。
// 項目の事実は道具が埋める。AI の見立て（おすすめ）は入れない。読めない物は「読めない（理由）」と事実に書き、頁は作る。
// 控えの頁は答えの欄を持たない（答えは会話で受け、approval create --via chat で記録する）。
// 骨子の合意の頁（骨子の 1 枚）だけは、頁の中で選んで答える（決まった script を 1 つ持ち、「答えをまとめる」でできた文を人が会話に貼る）。
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { approvalTargets, decisionPagePath, DECISION_PAGE_DIRECTORY, GIT_HEAD, gitHeadOf, PAGE_GATES, pageVersion, REQUIREMENT_SCOPE_GATE, RUNBOOK_PATH } from "./approval.mjs";
import { BRIEF_GATE, BRIEF_GATE_LABEL, briefPagePlan } from "./intake-brief.mjs";
import { OUTLINE_FLOW_KEYS, OUTLINE_FLOW_LABELS } from "./intake-brief-outline.mjs";
import { BRIEF_REPLY_AGREE, BRIEF_REPLY_BAR_REPLACEMENT, BRIEF_REPLY_ITEM_BAR, BRIEF_REPLY_ITEM_SEPARATOR, BRIEF_REPLY_MARKS, BRIEF_REPLY_NOTE_SEPARATOR, BRIEF_REPLY_UNANSWERED, briefReplyChoice, briefReplyName } from "./intake-brief-reply.mjs";
import { assertBriefRowsVerified } from "./intake.mjs";
import { readRequirementAcceptance } from "./requirement-acceptance.mjs";
import { readGitState } from "./git-state.mjs";
import { loadPlatformRules, PLATFORM_FILE } from "./platform.mjs";
import { prototypeUrlProblem, readPrototypeLinks } from "./requirements-prototype.mjs";
import { atomicWrite, optionList, parseFrontmatter, pathInside, redact, SESSION_ID, timestamp } from "./shared.mjs";
import { baselineRecordState, manualOnly } from "./verdict.mjs";

// 頁に中身を出す上限。1 ファイル 200 KB、頁全体 2 MB。超えた分は中身を出さず、件数と大きさだけを出す。
export const DECISION_PAGE_LIMITS = Object.freeze({ fileBytes: 200 * 1024, pageBytes: 2 * 1024 * 1024 });
// 運用手順書の既定の場所（release-work の手順 2 と同じ）。approval.mjs が本番への反映の固定する組に入れる物と同じ定数。
export { RUNBOOK_PATH };
export const DECISION_SPEC_SCHEMA_VERSION = 1;
export const GATE_LABELS = Object.freeze({
  "product-intent": "作るものの決定",
  "ui-mock": "画面の承認",
  "verdict-contract": "審判の承認",
  "sensitive-data-or-permission-change": "機密データ・権限の変更",
  "destructive-migration": "戻せない移行",
  "production-deploy": "本番への反映",
  "requirement-scope": "承認した範囲の確かめ",
  [BRIEF_GATE]: BRIEF_GATE_LABEL,
});
// 見せる物を --artifact だけで決める関門（証拠のファイルに書いた中身を人に見せる）。
const ARTIFACT_GATES = Object.freeze(["sensitive-data-or-permission-change", "destructive-migration"]);
const VERSION = /^[a-f0-9]{64}$/;
const STATE_LABEL = Object.freeze({ valid: "記録あり（今の検査・検査ファイルと一致）", missing: "記録なし", "checks-changed": "記録の後に検査が変わった", "files-changed": "記録の後に検査ファイルが変わった" });

const reasonOf = (error) => redact(String(error?.message ?? error ?? "理由不明").split(/\r?\n/)[0]);
const unreadable = (what, error) => `${what}: 読めない（${reasonOf(error)}）`;

function assertInput(options) {
  if (typeof options?.session !== "string" || !SESSION_ID.test(options.session)) throw new Error("判断の頁には --session に作業記録の ID を 1 つ指定してください。");
  if (!PAGE_GATES.includes(options.gate)) throw new Error(`判断の頁を作れる関門は ${PAGE_GATES.join("・")} のどれかです。`);
  if ((options.gate === REQUIREMENT_SCOPE_GATE || options.gate === BRIEF_GATE) && (optionList(options.artifact).length || options.ui_contract !== undefined)) {
    throw new Error(`${GATE_LABELS[options.gate]}の頁は、見せる物を道具が決めます（--artifact・--ui-contract は指定できません）。`);
  }
  if (options.ui_contract !== undefined && typeof options.ui_contract !== "string") throw new Error("--ui-contract には画面契約のパスを 1 つ指定してください。");
  if (ARTIFACT_GATES.includes(options.gate) && !optionList(options.artifact).length) {
    throw new Error(`${GATE_LABELS[options.gate]}の頁は、見せる物（変わる権限・データ・戻し方などを書いたファイル）を --artifact で指定してください。`);
  }
}

// ファイルの中身を、秘密を伏せて上限まで出す。バイナリと上限を超えた物は text を null にし、理由を書く。
export async function shownFiles(root, artifactHashes) {
  const files = [];
  let total = 0;
  for (const path of Object.keys(artifactHashes).sort()) {
    const entry = { path, sha256: artifactHashes[path], bytes: 0, text: null };
    let bytes;
    try { bytes = await readFile(pathInside(root, path)); }
    catch (error) { files.push({ ...entry, omitted: unreadable("中身", error) }); continue; }
    entry.bytes = bytes.length;
    let text = null;
    if (!bytes.includes(0)) {
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { text = null; }
    }
    if (text === null) files.push({ ...entry, omitted: "バイナリのため中身を頁に出していません" });
    else if (bytes.length > DECISION_PAGE_LIMITS.fileBytes) files.push({ ...entry, omitted: `1 ファイルの上限（200 KB）を超えるため中身を頁に出していません（${bytes.length} バイト）` });
    else if (total + bytes.length > DECISION_PAGE_LIMITS.pageBytes) files.push({ ...entry, omitted: `頁全体の上限（2 MB）を超えるため中身を頁に出していません（${bytes.length} バイト）` });
    else {
      total += bytes.length;
      const redacted = redact(text);
      files.push({ ...entry, text: redacted, ...(redacted !== text ? { redacted: true } : {}) });
    }
  }
  return files;
}

const shownList = (files) => (files.length ? files.map((file) => `見せる物: ${file.path}`) : ["見せる物: ありません（--artifact で見せる物のファイルを指定してください）"]);

async function requirementAcceptance(root, path) {
  const text = await readFile(pathInside(root, path), "utf8");
  return (await readRequirementAcceptance(root, path, { text })).definitions;
}

async function productIntentItems(root, targets) {
  const definitions = await requirementAcceptance(root, targets.requirementPath);
  return definitions.map((definition) => ({
    id: `ac-${definition.id}`, kind: "check",
    label: `受入条件 ${definition.id} のとおりに作ってよい`,
    facts: [`${definition.id}: ${redact(definition.body)}`, `要件: ${targets.requirementPath}`],
  }));
}

async function uiMockItems(root, targets, deps) {
  const contract = JSON.parse(await readFile(pathInside(root, targets.uiContract), "utf8"));
  let links = new Map();
  let linkProblem = null;
  try {
    const result = await (deps.readPrototypeLinks ?? readPrototypeLinks)(root);
    links = new Map(result.links.map((link) => [link.screen, link.url]));
  } catch (error) { linkProblem = unreadable("試作の URL の記録", error); }
  const items = [];
  for (const screen of contract.screens) {
    for (const state of screen.states) {
      const preview = screen.previews.find((entry) => entry.state === state);
      const facts = [`画面契約: ${targets.uiContract}`, `画面の源: ${screen.source.path}`, `部品: ${screen.components.join("、")}`];
      if (preview) facts.push(`試作の表示: ${preview.mode}（${preview.source?.path ?? "源の記録なし"}）`);
      const url = links.get(screen.id);
      const usable = typeof url === "string" && prototypeUrlProblem(url) === null;
      if (!usable) facts.push(linkProblem ?? "試作の URL の記録: ありません（requirements prototype set で記録できます）");
      items.push({ id: `screen-${screen.id}-${state}`, kind: "check", label: `画面 ${screen.id} の状態「${state}」を試作で見た`, facts, ...(usable ? { link: url } : {}) });
    }
  }
  return items;
}

async function verdictItems(root, targets) {
  const { verdict } = targets.verdictContract;
  let definitions = [];
  let requirementProblem = null;
  try { definitions = await requirementAcceptance(root, verdict.requirement); }
  catch (error) { requirementProblem = unreadable("要件の受入条件", error); }
  const ids = [...definitions.map((definition) => definition.id)];
  for (const item of verdict.items) if (!ids.includes(item.ac)) ids.push(item.ac);
  const records = Array.isArray(verdict.baseline?.items) ? verdict.baseline.items : [];
  const entries = [];
  for (const [order, ac] of ids.entries()) {
    const item = verdict.items.find((entry) => entry.ac === ac);
    const definition = definitions.find((entry) => entry.id === ac);
    const checks = item?.checks ?? [];
    const facts = [definition ? `${ac}: ${redact(definition.body)}` : `${ac}: 要件に定義がありません`];
    if (requirementProblem) facts.push(requirementProblem);
    if (!checks.length) facts.push("検査: ありません");
    for (const [index, check] of checks.entries()) {
      facts.push(`検査 ${index + 1}: ${check.kind} ${redact(check.argv.join(" "))}${check.files.length ? `（検査ファイル: ${check.files.join("、")}）` : ""}${check.note ? `。注: ${redact(check.note)}` : ""}`);
    }
    if (item && manualOnly(item)) facts.push("全件 fail の確認: 人の確認だけの検査のため対象外（機械では pass になりません）");
    else if (item && checks.length) {
      const record = records.find((entry) => entry.ac === ac);
      const state = await baselineRecordState(root, item, record).catch(() => "missing");
      facts.push(`全件 fail の確認: ${STATE_LABEL[state]}${record?.at ? `（${record.at}）` : ""}`);
    }
    entries.push({ order, noCheck: !checks.length, item: { id: `ac-${ac}`, kind: "check", label: `この検査で受入条件 ${ac} を確かめられる`, facts } });
  }
  // 検査の無い受入条件を先頭に出す（その中と残りは要件の順）。
  entries.sort((a, b) => Number(b.noCheck) - Number(a.noCheck) || a.order - b.order);
  return entries.map((entry) => entry.item);
}

function sensitiveItems(files) {
  const facts = shownList(files);
  return [
    { id: "access-change", kind: "check", label: "誰が何を読める・書けるようになるか", facts },
    { id: "rollback", kind: "check", label: "戻し方", facts },
  ];
}

function destructiveItems(files) {
  const facts = shownList(files);
  return [
    { id: "data-loss", kind: "check", label: "消える・変わるデータ", facts },
    { id: "backup", kind: "check", label: "事前の写し", facts },
    { id: "rollback", kind: "check", label: "戻し方（戻せないならその了承）", facts },
  ];
}

// 出す版の事実（HEAD・未コミット・未 push）。git の状態を読めない時は読めない理由を書く。
function versionFacts(state) {
  if (!state || state.git === "missing") return ["出す版: 読めない（git が見つかりません）"];
  if (state.git === "error") return [`出す版: 読めない（${redact(state.error ?? "理由不明")}）`];
  if (state.repository === false) return ["出す版: 読めない（Git の管理外です）"];
  const facts = [];
  const place = state.detached ? "detached HEAD・ブランチなし" : (state.branch ?? "ブランチ不明");
  facts.push(state.hasCommits ? `HEAD: ${state.head}（${place}）` : `HEAD: コミットがありません（${place}）`);
  facts.push(state.uncommitted.total ? `未コミット: 計 ${state.uncommitted.total} 件（うち work/ の記録 ${state.uncommitted.work} 件。変更 ${state.changes.total} 件・未追跡 ${state.untracked.total} 件）` : "未コミット: なし");
  const upstream = state.upstream;
  if (!upstream) facts.push(state.remotes === null ? `未 push: 読めない（${redact(state.error ?? "リモートを確かめられません")}）` : "未 push: 読めない（このブランチの push 先（upstream）が未設定）");
  else if (upstream.ahead === null) facts.push(`未 push: 読めない（upstream ${upstream.name} が見つかりません）`);
  else facts.push(`未 push: ${upstream.ahead} 件（upstream ${upstream.name}${upstream.behind ? `・${upstream.behind} 件遅れ` : ""}）`);
  return facts;
}

const ROLE_LABEL = Object.freeze({ development: "開発", test: "試験", production: "本番" });
async function platformFacts(root, deps) {
  let loaded;
  try { loaded = await (deps.loadPlatformRules ?? loadPlatformRules)(root); }
  catch (error) { return [unreadable(`配備先（${PLATFORM_FILE}）`, error)]; }
  if (loaded.status === "absent") return [`配備先: 基盤の決め事（${PLATFORM_FILE}）がありません`];
  if (loaded.status !== "ok") return [`配備先: 読めない（${PLATFORM_FILE}: ${redact((loaded.errors ?? []).slice(0, 2).join("; ") || "形が違います")}）`];
  const facts = [];
  for (const environment of loaded.rules.environments) {
    const targets = Object.entries(loaded.rules.targets).filter(([, id]) => id === environment.id).map(([target]) => target);
    const rules = environment.rules ?? {};
    facts.push(`環境 ${environment.id}（役割: ${ROLE_LABEL[environment.role] ?? environment.role}）: 配備先 ${targets.length ? targets.join("、") : "なし"}・配備する人 ${rules.deployBy === "human" ? "人" : rules.deployBy === "agent" ? "AI" : (rules.deployBy ?? "未設定")}${rules.route ? `・経路 ${redact(rules.route)}` : ""}`);
  }
  return facts.length ? facts : ["配備先: 決め事に環境がありません"];
}

const splitRow = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
// 運用手順書の「リリース手順」の表の段と、未確認の段。表が無い・読めない時は理由を書く。
export function runbookSteps(text) {
  const lines = String(text).replaceAll("\r\n", "\n").split("\n");
  const start = lines.findIndex((line) => /^##\s+リリース手順\s*$/.test(line));
  if (start < 0) return { problem: "「リリース手順」の節がありません" };
  let header = null;
  const rows = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^#{1,2}\s/.test(line)) break;
    if (!line.trim().startsWith("|")) { if (header && rows.length) break; continue; }
    const cells = splitRow(line);
    if (!header) { header = cells; continue; }
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
    rows.push(cells);
  }
  if (!header || !rows.length) return { problem: "「リリース手順」の表がありません" };
  const column = (name) => header.findIndex((cell) => cell.startsWith(name));
  const [step, environment, owner, confirmed] = [column("段"), column("環境"), column("担当"), column("確認済み")];
  if (step < 0 || confirmed < 0) return { problem: "「リリース手順」の表に「段」か「確認済み」の列がありません" };
  const steps = rows.map((cells) => ({
    step: cells[step] ?? "", environment: environment < 0 ? "" : cells[environment] ?? "", owner: owner < 0 ? "" : cells[owner] ?? "", confirmed: cells[confirmed] ?? "",
  }));
  const unconfirmed = steps.filter((row) => !row.confirmed || /未確認|未確定/.test(row.confirmed)).map((row) => row.step);
  return { steps, unconfirmed };
}

async function runbookFacts(root, deps) {
  const path = deps.runbookPath ?? RUNBOOK_PATH;
  let text;
  try { text = await readFile(pathInside(root, path), "utf8"); }
  catch (error) { return [error?.code === "ENOENT" ? `運用手順書（${path}）: 読めない（ファイルがありません）` : unreadable(`運用手順書（${path}）`, error)]; }
  const parsed = runbookSteps(text);
  if (parsed.problem) return [`運用手順書（${path}）: 読めない（${parsed.problem}）`];
  const facts = parsed.steps.map((row) => redact(`段 ${row.step}: 環境 ${row.environment || "—"}・担当 ${row.owner || "—"}・確認済み ${row.confirmed || "—"}`));
  facts.push(parsed.unconfirmed.length ? `未確認の段: ${parsed.unconfirmed.join("、")}` : "未確認の段: ありません");
  return [`運用手順書: ${path}`, ...facts];
}

// 本番への反映の項目と、頁を作った時の HEAD の commit（読めなければ null。承認の時の HEAD と比べる）。
async function productionItems(root, files, deps) {
  let state;
  try { state = (deps.readGitState ?? readGitState)(root); } catch (error) { state = { git: "error", error: reasonOf(error) }; }
  const shortHead = state?.git === "available" && state.repository && state.headShort ? state.headShort : null;
  const shown = shownList(files);
  const items = [
    { id: "deploy-version", kind: "choice", label: "出す版", facts: versionFacts(state),
      choices: [
        { value: "head", label: shortHead ? `HEAD（${shortHead}）を出す` : "HEAD を出す" },
        { value: "include-uncommitted", label: "未コミットの差分を含める（含める範囲を書き添えに書く）" },
        { value: "skip", label: "見送る" },
      ] },
    { id: "full-refresh", kind: "choice", label: "パイプラインの完全な再処理（--full-refresh）",
      facts: ["--full-refresh はパイプラインのデータを作り直し、データを失うことがあります"],
      choices: [
        { value: "no", label: "使わない" },
        { value: "yes", label: "使う（失うデータを確かめた）" },
      ] },
    { id: "deploy-target", kind: "check", label: "配備先（基盤の決め事の役割）", facts: await platformFacts(root, deps) },
    { id: "runbook-steps", kind: "check", label: "運用手順書のリリース手順の段と、未確認の段", facts: await runbookFacts(root, deps) },
    { id: "changes", kind: "check", label: "差分（リソース・設定・データ移行・権限）", facts: shown },
    { id: "rollback-and-verify", kind: "check", label: "戻し方と配備後の確認", facts: shown },
  ];
  return { items, gitHead: gitHeadOf(state) };
}

/**
 * 関門の判断の頁の中身。ファイルの組は approvalTargets（証拠を含めない）、版は pageVersion。
 * gitHead は本番への反映の時だけ、頁を作った時の HEAD の commit（読めなければ null）。ほかの関門は null。
 * @param {string} root
 * @param {{ session: string, gate: string, artifact?: string|string[], ui_contract?: string }} options
 * @param {{ readGitState?: Function, loadPlatformRules?: Function, readPrototypeLinks?: Function, runbookPath?: string }} [deps]  試験用の差し替え
 */
export async function buildDecisionPage(root, options, deps = {}) {
  assertInput(options);
  // 承認した範囲の確かめ: 項目は範囲の差の行ごと、版は requirement-scope.mjs の計画（作業記録のファイルは読まない。完了した作業記録でも作る）。
  if (options.gate === REQUIREMENT_SCOPE_GATE) {
    // requirement-scope.mjs は要件の正本の道具（表示の雛形を読む）を読むので、関数の中で読む。
    const { requirementScopePlan } = await import("./requirement-scope.mjs");
    const plan = await requirementScopePlan(root, options.session);
    return { session: options.session, gate: options.gate, label: GATE_LABELS[options.gate], version: plan.version, files: await shownFiles(root, plan.shown), items: plan.items,
      note: "承認は、この頁の版（作るものの決定の受領証・今の取り出し・差・変更の記録・未決）を固定して記録します。頁を作った後にどれかが変わると、承認は断られます。作るものの決定と作業記録のファイルは書き換えません。",
      gitHead: null };
  }
  // 骨子の合意: 骨子の 1 枚。AI の整理（整理した骨子。outline）と根拠（骨子の台帳の人の言葉・資料）は、道具が依頼の記録から組む（AI が HTML を書かない）。
  // 版は台帳と整理した骨子の中身の sha256。必須の項目（目的・使う人と場面・範囲）に人の言葉も資料の出どころも無い時と、整理した骨子が無い・足りない時は、
  // 頁を作らずに断る（briefPagePlan。人の言葉の写しだけの頁は作らない）。
  // 台帳の「あなたの言葉」の行は、頁を作るたびに、答えを記録した会話の記録で照らし直す（依頼の記録は hook の保護の外なので、台帳の行を手で
  // 人の言葉の形に書き換えても、会話の記録に無い引用の行があれば頁を作らずに断る）。deps.reverifyBrief が false の時だけ省く
  // （board が欄の一覧を描くたびの下見。人が頁を開く時と、合意を記録する時は必ず照らす）。
  if (options.gate === BRIEF_GATE) {
    const plan = await briefPagePlan(root, options.session, { verify: deps.reverifyBrief !== false ? (manifest) => assertBriefRowsVerified(root, manifest) : null });
    return { session: options.session, gate: options.gate, label: GATE_LABELS[options.gate], version: plan.version, files: [], items: plan.items,
      note: "あなたの答えから、AI が「こう受け取りました」をまとめた 1 枚です。「AI の整理」「AI の受け取り」は AI の文で、「根拠」があなたの言葉と資料です。合意は、この頁の版（骨子の台帳と整理した骨子の中身）を固定して記録します。頁を作った後に中身が変わると、合意は断られます。× か ？ の項目があれば合意にならず、AI が直して見せ直します。合意の後に、要件の文書（要件の正本の組）を作ります。",
      gitHead: null, brief: { intakeId: plan.intakeId, request: plan.request, replyHead: plan.replyHead, sheet: plan.sheet, ledger: plan.ledger } };
  }
  const input = { session: options.session, gate: options.gate, artifact: optionList(options.artifact), ...(options.ui_contract ? { ui_contract: options.ui_contract } : {}) };
  const fields = parseFrontmatter(await readFile(pathInside(root, `work/sessions/${options.session}.md`), "utf8"));
  const targets = await approvalTargets(root, input, fields);
  const version = pageVersion(targets.artifactHashes);
  const files = await shownFiles(root, targets.artifactHashes);
  let items;
  // 出す版の HEAD は本番への反映の時だけ（ほかの関門は null）。
  let gitHead = null;
  if (options.gate === "product-intent") items = await productIntentItems(root, targets);
  else if (options.gate === "ui-mock") items = await uiMockItems(root, targets, deps);
  else if (options.gate === "verdict-contract") items = await verdictItems(root, targets);
  else if (options.gate === "sensitive-data-or-permission-change") items = sensitiveItems(files);
  else if (options.gate === "destructive-migration") items = destructiveItems(files);
  else ({ items, gitHead } = await productionItems(root, files, deps));
  const note = options.gate === "production-deploy"
    ? "承認は記録だけで、配備はしません。配備は運用手順書の人の段で人が行います。頁を作った後に出す版の HEAD が変わると、承認は断られます。"
    : "承認は、この頁の版のファイルの組を固定して記録します。頁を作った後にファイルが変わると、承認は断られます。";
  return { session: options.session, gate: options.gate, label: GATE_LABELS[options.gate], version, files, items, note, gitHead };
}

// ---- 控えの頁（script を持たない静的な HTML） ----

export const STATIC_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";
export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
export const ANSWER_GUIDE = "答えは会話で伝えてください。項目ごとに ○（確かめた）・×（違う）・？（分からない）を、選ぶ項目は選択肢から 1 つを、項目の ID と一緒に書いてください（例:「rollback は ○」「deploy-version は head」）。"
  + "全部の項目が ○ か選んだ値の時だけ、AI がその答えを項目 ID ごとに「ID=ok」か「ID=選んだ値」の形で承認に書き残します（× か ？ があれば承認しません）。この頁を作った後の言葉だけを使います。";
/** 判断の頁を、読むだけの静的な HTML にする。script・外のリソース・答えの欄を持たない（骨子の合意の頁だけは、選んで答える骨子の 1 枚）。 */
export function renderDecisionPageHtml(page) {
  if (page.gate === BRIEF_GATE) return renderBriefPageHtml(page);
  const omitted = page.files.filter((file) => file.text === null);
  const omittedBytes = omitted.reduce((sum, file) => sum + file.bytes, 0);
  const body = [];
  body.push(`<h1>${escapeHtml(`判断の頁（控え）: ${page.label}`)}</h1>`);
  body.push(`<p class="notice">${escapeHtml("この頁は読むだけの控えです。この頁では答えを受け付けません。")}${escapeHtml(ANSWER_GUIDE)}</p>`);
  body.push(`<p class="notice">${escapeHtml(page.note)}</p>`);
  body.push(`<table><tbody><tr><th>作業記録</th><td>${escapeHtml(page.session)}</td></tr><tr><th>関門</th><td>${escapeHtml(`${page.label}（${page.gate}）`)}</td></tr><tr><th>頁の版</th><td><code>${escapeHtml(page.version)}</code></td></tr></tbody></table>`);
  body.push("<h2>確かめる項目</h2>");
  body.push("<table><thead><tr><th>ID</th><th>項目</th><th>事実</th><th>答え</th></tr></thead><tbody>");
  for (const item of page.items) {
    const facts = (item.facts ?? []).length ? `<ul>${item.facts.map((fact) => `<li>${escapeHtml(fact)}</li>`).join("")}</ul>` : "";
    const link = item.link && prototypeUrlProblem(item.link) === null ? `<p>試作の画面: <a href="${escapeHtml(item.link)}" rel="noreferrer">${escapeHtml(item.link)}</a></p>` : "";
    const choices = item.kind === "choice" ? `<p>選択肢: ${item.choices.map((choice) => `${escapeHtml(choice.label)}（<code>${escapeHtml(choice.value)}</code>）`).join("／")}</p>` : "";
    const answer = item.kind === "choice" ? "会話で選択肢を 1 つ答えてください" : "会話で ○・×・？ を答えてください";
    body.push(`<tr><td><code>${escapeHtml(item.id)}</code></td><td>${escapeHtml(item.label)}${choices}${link}</td><td>${facts}</td><td>${escapeHtml(answer)}</td></tr>`);
  }
  body.push("</tbody></table>");
  body.push("<h2>見せる物（承認が固定するファイル）</h2>");
  body.push(`<p>${escapeHtml(`ファイル ${page.files.length} 件。頁に中身を出していないファイル: ${omitted.length} 件・計 ${omittedBytes} バイト。秘密らしい文字列は [REDACTED] に伏せています。`)}</p>`);
  body.push("<table><thead><tr><th>パス</th><th>バイト</th><th>sha256</th><th>中身</th></tr></thead><tbody>");
  for (const file of page.files) body.push(`<tr><td>${escapeHtml(file.path)}</td><td>${file.bytes}</td><td><code>${escapeHtml(file.sha256)}</code></td><td>${escapeHtml(file.text === null ? file.omitted ?? "頁に出していません" : file.redacted ? "下に出しています（秘密らしい文字列を伏せました）" : "下に出しています")}</td></tr>`);
  body.push("</tbody></table>");
  for (const file of page.files) {
    if (file.text === null) continue;
    body.push(`<details><summary>${escapeHtml(file.path)}</summary><pre>${escapeHtml(file.text)}</pre></details>`);
  }
  return [
    "<!DOCTYPE html>", '<html lang="ja">', "<head>", '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_PAGE_CSP}">`, `<title>${escapeHtml(`判断の頁（控え）: ${page.label}`)}</title>`,
    '<style>body{margin:0 auto;max-width:1100px;padding:16px 20px;font-family:"Yu Gothic UI","Meiryo","Hiragino Sans",system-ui,sans-serif;color:#1f2933;line-height:1.7}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #d9e2ec;padding:4px 8px;text-align:left;vertical-align:top}.notice{background:#fff8e1;padding:8px 12px}pre{white-space:pre-wrap;word-break:break-all;background:#f5f7fa;padding:8px}code{word-break:break-all}</style>',
    "</head>", "<body>", "<main>", ...body, "</main>", "</body>", "</html>", "",
  ].join("\n");
}

// ---- 骨子の 1 枚（骨子の合意の頁。頁の中で選んで答える） ----
// AI の整理（ひとこと・使われ方・あら絵・範囲・項目ごとの受け取り）と、その根拠（あなたの言葉・資料）を見た目で分けて出す（整理した文が主、根拠は小さく引用）。
// AI が置いた仮定と気になった点は、人の言葉の根拠とは別の節に出す。人は頁の中で ○・×・？ と選択肢を選び、「答えをまとめる」でできた文を会話に 1 回貼る。
// 頁は 1 ファイルで開ける（サーバー不要・外のリソース無し）。script は下の決まった 1 つだけで、Content-Security-Policy にその sha256 を書いて、ほかの script を通さない。
// 人の言葉・AI の文は必ず escape して要素と data 属性に置き、script の中へは埋め込まない（script は DOM から読む）。
// script が作る文の形は intake-brief-reply.mjs（読み取りと同じ定数）。
const BRIEF_PAGE_SCRIPT = [
  "(function () {",
  "  'use strict';",
  `  var MARK_NG = ${JSON.stringify(BRIEF_REPLY_MARKS.ng)}, MARK_UNKNOWN = ${JSON.stringify(BRIEF_REPLY_MARKS.unknown)}, UNANSWERED = ${JSON.stringify(BRIEF_REPLY_UNANSWERED)};`,
  `  var SEPARATOR = ${JSON.stringify(BRIEF_REPLY_NOTE_SEPARATOR)}, AGREE = ${JSON.stringify(BRIEF_REPLY_AGREE)};`,
  // 項目の区切り（全角の縦棒と前後の空白）と、区切りに読まれない置き換えの字（半角の縦棒）。
  `  var BAR = ${JSON.stringify(BRIEF_REPLY_ITEM_BAR)}, ITEM = ${JSON.stringify(BRIEF_REPLY_ITEM_SEPARATOR)}, PLAIN_BAR = ${JSON.stringify(BRIEF_REPLY_BAR_REPLACEMENT)};`,
  "  var root = document.getElementById('brief');",
  "  var out = document.getElementById('briefOut');",
  "  var state = document.getElementById('briefState');",
  // 人が書いた文（直し・補足）を 1 行の文に入れられる形にする: 項目の区切りの字を置き換え、改行と続く空白を 1 つの空白にする。
  "  function flat(text) { return String(text == null ? '' : text).split(BAR).join(PLAIN_BAR).replace(/\\s+/g, ' ').trim(); }",
  "  function build() {",
  "    var parts = [flat(root.getAttribute('data-head'))], open = [], bad = 0, fixed = 0;",
  "    root.querySelectorAll('[data-b]').forEach(function (b) {",
  "      var picked = b.querySelector('input[type=radio]:checked');",
  "      var fix = b.querySelector('input.fix');",
  "      var note = fix ? flat(fix.value) : '';",
  "      var name = b.getAttribute('data-b');",
  "      if (!picked) open.push(name);",
  "      else if (!b.hasAttribute('data-choice') && (picked.value === MARK_NG || picked.value === MARK_UNKNOWN)) bad += 1;",
  "      else if (!b.hasAttribute('data-choice') && note) fixed += 1;",
  "      parts.push(name + ': ' + (picked ? picked.value : UNANSWERED) + (note ? SEPARATOR + note : ''));",
  "    });",
  "    if (!open.length && !bad && !fixed) parts.push(AGREE);",
  // できる文は、改行の無い 1 行（端末によっては、貼った文の最初の改行で送信され、1 行目しか届かないため）。
  "    out.value = parts.join(ITEM);",
  "    state.className = open.length ? 'missing' : 'small';",
  "    state.textContent = open.length ? '未回答: ' + open.join('、')",
  "      : bad ? '× か ？ が ' + bad + ' 件あります。AI が直して見せ直します。'",
  "      : fixed ? '直しを書いた項目が ' + fixed + ' 件あるので、AI が反映して見せ直します（○ のままでよければ、直しの欄を空にしてください）。'",
  "      : '全部 ○ です。合意の文を足しました。';",
  "  }",
  "  function copy() {",
  "    if (!out.value) build();",
  "    var done = function () { state.className = 'small'; state.textContent = 'コピーしました。できた文（1 行）を、そのまま会話に貼って送ってください。'; };",
  "    var fallback = function () { out.select(); document.execCommand('copy'); done(); };",
  "    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(out.value).then(done, fallback); else fallback();",
  "  }",
  "  document.getElementById('briefBuild').addEventListener('click', build);",
  "  document.getElementById('briefCopy').addEventListener('click', copy);",
  "})();",
].join("\n");
if (/<\/?script/i.test(BRIEF_PAGE_SCRIPT)) throw new Error("骨子の 1 枚の script に script の札がある。");
/** 骨子の 1 枚の決まった script と、その sha256（base64。CSP に書く）。試験が、頁の script がこの 1 つだけかを確かめる。 */
export const BRIEF_PAGE_SCRIPT_TEXT = BRIEF_PAGE_SCRIPT;
export const BRIEF_PAGE_SCRIPT_SHA256 = createHash("sha256").update(BRIEF_PAGE_SCRIPT, "utf8").digest("base64");
export const BRIEF_PAGE_CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${BRIEF_PAGE_SCRIPT_SHA256}'; base-uri 'none'; form-action 'none'`;

const BRIEF_PAGE_STYLE = [
  ":root{--ink:#1f2933;--sub:#52606d;--line:#d9e2ec;--bg:#f7f9fb;--ok:#1f7a4d;--okbg:#e3f6ec;--warn:#9a5b00;--warnbg:#fff4de;--ng:#a61b1b;--ngbg:#fde8e8;--acc:#2457a6;--accbg:#e8effb}",
  "*{box-sizing:border-box}",
  "body{margin:0;font-family:\"Yu Gothic UI\",\"Hiragino Sans\",\"Meiryo\",sans-serif;color:var(--ink);background:var(--bg);line-height:1.7;font-size:15px}",
  "main{max-width:1080px;margin:0 auto;padding:20px 24px 60px}",
  ".sheet{border:2px solid #16324f;border-radius:8px;background:#fff;padding:16px 20px}",
  "h1{font-size:19px;margin:0 0 6px}",
  "h2{font-size:16px;margin:22px 0 6px;border-left:5px solid var(--acc);padding-left:10px}",
  "table{border-collapse:collapse;width:100%;font-size:14px;margin:6px 0}",
  "th,td{border:1px solid var(--line);padding:7px 9px;vertical-align:top;text-align:left}",
  "th{background:#eef2f7;font-weight:600}",
  ".small{font-size:13px;color:var(--sub)}",
  ".lead{font-size:17px;line-height:1.8;border-left:5px solid #16324f;padding:6px 14px;background:#fbfcfd;margin:8px 0}",
  ".flow{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:6px 0}",
  ".flow div{border:1px solid var(--acc);background:var(--accbg);border-radius:6px;padding:3px 10px;font-size:14px}",
  ".flow .arrow{color:var(--sub);font-weight:700}",
  ".wire{border:1px dashed #9aa5b1;border-radius:8px;padding:10px 12px;background:#fff}",
  ".wire .down{color:var(--ng);font-weight:700}",
  ".two{display:grid;grid-template-columns:1fr 1fr;gap:14px}",
  ".two ul{margin:4px 0;padding-left:20px}",
  ".src{font-size:12.5px;color:var(--sub);margin:2px 0}",
  ".src.h{border-left:3px solid var(--acc);padding-left:8px}",
  ".src.s{border-left:3px solid #9aa5b1;padding-left:8px}",
  ".tag{display:inline-block;padding:0 7px;border-radius:10px;font-size:11.5px;font-weight:600;white-space:nowrap;background:var(--accbg);color:var(--acc);margin-right:4px}",
  ".tag.ai{background:var(--warnbg);color:var(--warn)}",
  ".ans{margin-top:6px}",
  ".pick{display:inline-flex;gap:4px;flex-wrap:wrap}",
  ".pick label{border:1px solid var(--line);border-radius:6px;padding:2px 10px;cursor:pointer;background:#fff;font-size:13px;white-space:nowrap}",
  ".pick input{position:absolute;opacity:0;width:0;height:0}",
  ".pick label:focus-within{outline:2px solid var(--acc)}",
  ".pick label:has(input:checked){font-weight:700}",
  ".pick label.o:has(input:checked){background:var(--okbg);border-color:var(--ok);color:var(--ok)}",
  ".pick label.x:has(input:checked){background:var(--ngbg);border-color:var(--ng);color:var(--ng)}",
  ".pick label.u:has(input:checked){background:var(--warnbg);border-color:var(--warn);color:var(--warn)}",
  "input.fix{width:100%;font:inherit;font-size:13px;padding:4px 6px;border:1px solid var(--line);border-radius:4px;margin-top:4px}",
  ".q{border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:8px 0;background:#fcfdfe}",
  ".opt{display:block;border:1px solid var(--line);border-radius:6px;padding:8px 12px;margin:6px 0;cursor:pointer;background:#fff}",
  ".opt:hover{border-color:var(--acc)}",
  ".opt:has(input:checked){border-color:var(--acc);background:var(--accbg)}",
  ".opt input{margin-right:8px}",
  ".opt .why{display:block;margin-left:26px;color:var(--sub);font-size:13px}",
  "ol.steps{margin:6px 0;padding-left:22px}",
  // できた文は改行の無い 1 行の長い文なので、欄の幅で折り返して全部見えるようにする。
  "textarea{width:100%;min-height:130px;font:inherit;padding:8px;border:1px solid var(--line);border-radius:6px;background:#f4f6f8;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-all;resize:vertical}",
  "button{font:inherit;background:var(--acc);color:#fff;border:0;border-radius:6px;padding:9px 18px;cursor:pointer}",
  "button.sub{background:#fff;color:var(--acc);border:1px solid var(--acc)}",
  ".missing{color:var(--ng);font-weight:600}",
  ".meta{margin-top:18px;border-top:1px solid var(--line);padding-top:8px;word-break:break-all}",
  "@media (max-width:900px){.two{grid-template-columns:1fr}}",
].join("");

// 直しの欄の置き文字。書くとどうなるかを言う（○ を選んでも、直しの欄に書くと合意にならず、AI が反映して見せ直す）。
// 気になった点の補足は合意を止めず、選んだ答えと一緒に記録する。
const BRIEF_FIX_HINT = "（書くと、AI が反映して見せ直します）";
const BRIEF_FIX_SHORT = "直し（書くと、見せ直します）";
const BRIEF_NOTE_HINT = "補足（任意。選んだ答えと一緒に記録します）";
const BRIEF_CHECK_LABELS = Object.freeze({ long: ["○ 合っている", "× 違う", "？ まだ決められない"], sketch: ["○ こういう物", "× 思っていた物と違う", "？ まだ決められない"], short: ["○", "×", "？"] });
// 見てよい範囲をこの頁の「気になった点」で聞く時（印 aspect: 権限）は、後で聞く物の例に「見てよい人の範囲」を入れない（同じ事を 2 回聞くように読める）。
const BRIEF_AFTER_STEPS = (ui, permissionAsked) => [
  "AI が、この骨子から要件の文書を作ります（数分）。",
  `残りの細かい決め事（${permissionAsked ? "" : "見てよい人の範囲、"}データの持ち出し、費用、使う環境など 10 問ほど）を、同じように選んで答える画面で聞きます。`,
  ui ? "その後、架空のデータで動く画面の試作を見せます。実データにつなぐのは、あなたの承認の後です。" : "その後、架空のデータで動きを確かめる試作を見せます。実データにつなぐのは、あなたの承認の後です。",
];

/**
 * 骨子の 1 枚の HTML。page は buildDecisionPage（関門 brief）の結果。節の並びと言い回しは、人が了承した見本に合わせる。
 * 項目の順（data-b の並び）は page.items の順と同じ（頁の script がこの順に答えの文を作り、読み取りが page.items で照らす）。
 */
function renderBriefPageHtml(page) {
  const brief = page.brief ?? {};
  const sheet = brief.sheet ?? {};
  const e = escapeHtml;
  const itemById = new Map(page.items.map((item, index) => [item.id, { item, index }]));
  // ○・×・？ の答えの欄（tag は div か td）。値は答えの文の印そのもの（script は値をそのまま文にする）。
  const check = (id, labels, placeholder, tag = "div") => {
    const { item, index } = itemById.get(id);
    const marks = [BRIEF_REPLY_MARKS.ok, BRIEF_REPLY_MARKS.ng, BRIEF_REPLY_MARKS.unknown];
    const classes = ["o", "x", "u"];
    return `<${tag} data-b="${e(briefReplyName(item))}" class="ans"><span class="pick">${marks.map((mark, at) => `<label class="${classes[at]}"><input type="radio" name="b${index}" value="${e(mark)}">${e(labels[at])}</label>`).join("")}</span>`
      + `<input class="fix" type="text" placeholder="${e(placeholder)}" aria-label="${e(`${item.name}: ${placeholder}`)}"></${tag}>`;
  };
  // 根拠の見出し（資料の根拠がある時だけ「・資料」を足す）。
  const evidenceTitle = (list) => ((list ?? []).some((entry) => entry.kind !== "human") ? "根拠（あなたの言葉・資料）" : "根拠（あなたの言葉）");
  const evidence = (list) => (list ?? []).map((entry) => `<div class="src ${entry.kind === "human" ? "h" : "s"}">${e(entry.text)}</div>`).join("");
  const body = [];
  body.push(`<h1>${e(`骨子の確認: ${sheet.title ?? ""}`)}</h1>`);
  body.push(`<p class="small">${e("あなたの答えから、AI が「こう受け取りました」をまとめた 1 枚です。合っていれば ○、違えば × と直し、まだ決められなければ ？ を選んでください。全部選んだら、一番下の「答えをまとめる」を押します。目安 3 分。")}</p>`);

  body.push("<h2>ひとことで言うと</h2>");
  body.push(`<div class="lead">${e(sheet.headline)}</div>`);
  body.push(check("S-01", BRIEF_CHECK_LABELS.long, `違う所・足したい事${BRIEF_FIX_HINT}`));

  body.push("<h2>使われ方</h2>");
  body.push(`<div class="flow">${OUTLINE_FLOW_KEYS.map((key) => `<div><b>${e(OUTLINE_FLOW_LABELS[key])}</b><br>${String(sheet.flow?.[key] ?? "").split("\n").map(e).join("<br>")}</div>`).join('<span class="arrow">→</span>')}</div>`);
  if ((sheet.flowEvidence ?? []).length) body.push(`<p class="small">${e(evidenceTitle(sheet.flowEvidence))}</p>${evidence(sheet.flowEvidence)}`);
  body.push(check("B-02", BRIEF_CHECK_LABELS.long, `違う所${BRIEF_FIX_HINT}`));

  if (sheet.sketch) {
    body.push(`<h2>${e("画面のあら絵（話を合わせるための絵で、画面の設計ではありません）")}</h2>`);
    const cell = (value) => `<td${String(value).startsWith("▼") ? ' class="down"' : ""}>${e(value)}</td>`;
    body.push(`<div class="wire"><div class="small">${e(`${sheet.sketch.caption ? `${sheet.sketch.caption}　` : ""}※数字は架空`)}</div><table><thead><tr>${sheet.sketch.columns.map((name) => `<th>${e(name)}</th>`).join("")}</tr></thead><tbody>`
      + `${sheet.sketch.rows.map((row) => `<tr>${row.map(cell).join("")}</tr>`).join("")}${sheet.sketch.note ? `<tr><td colspan="${sheet.sketch.columns.length}" class="small">${e(sheet.sketch.note)}</td></tr>` : ""}</tbody></table></div>`);
    body.push(check("S-02", BRIEF_CHECK_LABELS.sketch, `違う所（例: グラフで見たい、月の推移も見たい。${BRIEF_FIX_HINT.slice(1)}`));
  }

  body.push(`<h2>${e("今回やること・やらないこと")}</h2>`);
  const bullets = (list) => ((list ?? []).length ? `<ul>${list.map((entry) => `<li>${e(entry)}</li>`).join("")}</ul>` : `<p class="small">${e("（書かれていません）")}</p>`);
  body.push(`<div class="two"><div><b>${e("やること")}</b>${bullets(sheet.scope?.in)}</div><div><b>${e("やらないこと")}</b>${bullets(sheet.scope?.out)}</div></div>`);
  if ((sheet.scopeEvidence ?? []).length) body.push(`<p class="small">${e(evidenceTitle(sheet.scopeEvidence))}</p>${evidence(sheet.scopeEvidence)}`);
  body.push(check("B-03", BRIEF_CHECK_LABELS.long, `足す物・外す物${BRIEF_FIX_HINT}`));

  body.push(`<h2>${e("AI の受け取りと、その根拠")}</h2>`);
  if ((sheet.received ?? []).length) {
    body.push(`<table><thead><tr><th style="width:13%">${e("項目")}</th><th>${e("AI の受け取り（整理した文）")}</th><th style="width:32%">${e(evidenceTitle(sheet.received.flatMap((entry) => entry.evidence)))}</th><th style="width:22%">${e("答え")}</th></tr></thead><tbody>`
      + sheet.received.map((entry) => `<tr><td>${e(entry.label)}</td><td>${e(entry.text)}</td><td>${evidence(entry.evidence)}</td>${check(entry.id, BRIEF_CHECK_LABELS.short, BRIEF_FIX_SHORT, "td")}</tr>`).join("")
      + "</tbody></table>");
  } else body.push(`<p class="small">${e("ここに出す項目はありません（目的・成功の姿・言葉の意味・データの根拠が、まだ記録されていません）。")}</p>`);

  body.push(`<h2>${e("AI が置いた仮定（あなたは言っていません。違えば × を）")}</h2>`);
  if ((sheet.assumptions ?? []).length) {
    body.push(`<table><thead><tr><th>${e("仮定")}</th><th style="width:38%">${e("なぜ置いたか")}</th><th style="width:22%">${e("答え")}</th></tr></thead><tbody>`
      + sheet.assumptions.map((entry) => `<tr><td><span class="tag ai">${e("AI の仮定")}</span>${e(entry.text)}</td><td class="small">${e(entry.why)}</td>${check(entry.id, BRIEF_CHECK_LABELS.short, BRIEF_FIX_SHORT, "td")}</tr>`).join("")
      + "</tbody></table>");
  } else body.push(`<p class="small">${e("AI が置いた仮定はありません。")}</p>`);

  body.push(`<h2>${e("AI が気になった点（ここを決めると、作る物が変わります）")}</h2>`);
  if ((sheet.concerns ?? []).length) {
    for (const entry of sheet.concerns) {
      const { item, index } = itemById.get(entry.id);
      body.push(`<div class="q" data-b="${e(briefReplyName(item))}" data-choice="1"><b>${e(entry.question)}</b>${entry.note ? `<p class="small">${e(entry.note)}</p>` : ""}`
        + entry.choices.map((choice) => `<label class="opt"><input type="radio" name="b${index}" value="${e(briefReplyChoice(choice))}">${e(choice.label)}${choice.effect ? `<span class="why">${e(choice.effect)}</span>` : ""}</label>`).join("")
        + `<input class="fix" type="text" placeholder="${e(BRIEF_NOTE_HINT)}" aria-label="${e(`${item.name}: ${BRIEF_NOTE_HINT}`)}"></div>`);
    }
  } else body.push(`<p class="small">${e("AI が気になった点はありません。")}</p>`);

  body.push(`<h2>${e("まだ決まっていないこと（合意しても、これが決まるまで承認は止まります）")}</h2>`);
  if ((sheet.open ?? []).length) {
    body.push(`<table><thead><tr><th>${e("決まっていないこと")}</th><th style="width:26%">${e("誰に聞くか")}</th></tr></thead><tbody>`
      + sheet.open.map((entry) => `<tr><td>${e(entry.text)}</td><td>${e(entry.ask ?? "未定")}</td></tr>`).join("") + "</tbody></table>");
  } else body.push(`<p class="small">${e("まだ決まっていないことはありません。")}</p>`);

  body.push(`<h2>${e("合意の後に起きること")}</h2>`);
  body.push(`<ol class="steps">${BRIEF_AFTER_STEPS(sheet.ui !== false, (sheet.concerns ?? []).some((entry) => entry.aspect === "権限")).map((step) => `<li>${e(step)}</li>`).join("")}</ol>`);

  body.push(`<h2>${e("答えを渡す")}</h2>`);
  body.push(`<p class="small">${e("× か ？ が 1 つでもあれば合意にはならず、AI が直してもう一度見せます。全部 ○（と選んだ答え）なら、この骨子で進みます。")}${e("○ を選んでも、直しの欄に何か書くと合意にはならず、AI が反映してもう一度見せます（○ のままでよければ、直しの欄を空にしてください）。気になった点の補足は、選んだ答えと一緒に記録します。")}</p>`);
  body.push(`<p><button type="button" id="briefBuild">${e("答えをまとめる")}</button> <button type="button" class="sub" id="briefCopy">${e("コピー")}</button> <span id="briefState" class="small" role="status"></span></p>`);
  body.push(`<textarea id="briefOut" readonly wrap="soft" aria-label="${e("まとめた答えの文（1 行）")}"></textarea>`);
  body.push(`<p class="small">${e("できた文（改行の無い 1 行）を、書き換えずにそのまま AI との会話に貼って送ります（board を開いている時は、board の同じ頁でそのまま送れます）。")}</p>`);
  body.push(`<p class="small meta">${e(`依頼の文: ${brief.request?.summary ?? ""}`)}<br>${e(`作業記録: ${page.session}`)}<br>${e("頁の版: ")}<code>${e(page.version)}</code></p>`);
  const title = `骨子の確認: ${sheet.title ?? ""}`;
  return [
    "<!DOCTYPE html>", '<html lang="ja">', "<head>", '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${BRIEF_PAGE_CSP}">`, `<title>${e(title)}</title>`,
    `<style>${BRIEF_PAGE_STYLE}</style>`,
    "</head>", "<body>", "<main>", `<div class="sheet" id="brief" data-head="${e(brief.replyHead ?? "")}">`, ...body, "</div>", "</main>", `<script>${BRIEF_PAGE_SCRIPT}</script>`, "</body>", "</html>", "",
  ].join("\n");
}

// ---- 控えの頁と見せる物の指定の書き出し・読み込み ----

const specPathOf = (pagePath) => pagePath.replace(/\.html$/, ".json");

/** 控えの頁と、見せる物の指定（同じ名前の .json）を書く。指定は頁の後に書く（指定があれば頁もある）。 */
export async function writeDecisionPage(root, options, deps = {}) {
  const page = await buildDecisionPage(root, options, deps);
  const path = decisionPagePath(page.session, page.gate, page.version);
  const specPath = specPathOf(path);
  const now = deps.now ?? timestamp();
  // 骨子の 1 枚: 同じ版の頁の指定が既にある時は、最初に作った時刻（createdAt）を保つ（版が同じなら頁の中身も同じ）。
  // 人が × を貼った後に、AI が中身を変えずに頁を作り直しても、前に貼られた答えが「頁を作る前の発言」にならない（貼られた × を読めなくしない）。
  // 作り直した時刻は remadeAt に残す（会話の言葉の道は、今までどおり、一番新しく作った時より後の発言だけを通す: approval.mjs の shownSpec の lastShownAt）。
  // ほかの関門の頁は今までどおり、作るたびに時刻を新しくする。
  let first = null;
  if (page.gate === BRIEF_GATE) {
    try {
      const previous = JSON.parse(await readFile(pathInside(root, specPath), "utf8"));
      if (validSpec(previous, page.session, page.gate, basename(specPath)) && previous.version === page.version) first = previous.createdAt;
    } catch { /* 指定が無い・読めない時は、今の時刻で作る */ }
  }
  const spec = { schemaVersion: DECISION_SPEC_SCHEMA_VERSION, session: page.session, gate: page.gate, version: page.version, artifact: optionList(options.artifact),
    ...(options.ui_contract ? { uiContract: options.ui_contract } : {}),
    // 本番への反映は、頁を作った時の HEAD を残す（会話の道の承認が、承認の時の HEAD と比べる）。
    ...(page.gate === "production-deploy" ? { gitHead: page.gitHead } : {}), createdAt: first ?? now, ...(first !== null && first !== now ? { remadeAt: now } : {}) };
  await atomicWrite(pathInside(root, path), renderDecisionPageHtml(page));
  await atomicWrite(pathInside(root, specPath), `${JSON.stringify(spec, null, 2)}\n`);
  return { path, specPath, spec, page };
}

function validSpec(spec, session, gate, name) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return false;
  if (spec.schemaVersion !== DECISION_SPEC_SCHEMA_VERSION || spec.session !== session || spec.gate !== gate || !VERSION.test(spec.version ?? "")) return false;
  if (!Array.isArray(spec.artifact) || spec.artifact.some((path) => typeof path !== "string" || !path)) return false;
  if (spec.uiContract !== undefined && typeof spec.uiContract !== "string") return false;
  if (spec.gitHead !== undefined && spec.gitHead !== null && !(typeof spec.gitHead === "string" && GIT_HEAD.test(spec.gitHead))) return false;
  if (typeof spec.createdAt !== "string" || Number.isNaN(Date.parse(spec.createdAt))) return false;
  return basename(specPathOf(decisionPagePath(session, gate, spec.version))) === name;
}

/** 作業記録と関門の、最も新しい見せる物の指定。無ければ null。形の合わない指定は読み飛ばす。 */
export async function readLatestDecisionSpec(root, session, gate) {
  if (typeof session !== "string" || !SESSION_ID.test(session) || !PAGE_GATES.includes(gate)) return null;
  const directory = pathInside(root, DECISION_PAGE_DIRECTORY);
  let names;
  try { names = await readdir(directory); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  const prefix = `${session}-${gate}-`;
  const candidates = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^[0-9a-f]{16}\.json$/.test(name.slice(prefix.length))) continue;
    const path = `${DECISION_PAGE_DIRECTORY}/${name}`;
    let spec;
    let modified;
    try {
      spec = JSON.parse(await readFile(pathInside(root, path), "utf8"));
      modified = (await stat(pathInside(root, path))).mtimeMs;
    } catch { continue; }
    if (!validSpec(spec, session, gate, name)) continue;
    candidates.push({ spec, path, created: Date.parse(spec.createdAt), modified });
  }
  candidates.sort((a, b) => b.created - a.created || b.modified - a.modified || (a.path < b.path ? 1 : -1));
  return candidates.length ? { ...candidates[0].spec, path: candidates[0].path, pagePath: candidates[0].path.replace(/\.json$/, ".html") } : null;
}
