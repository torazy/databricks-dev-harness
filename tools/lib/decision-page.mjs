// 関門の判断の頁の中身（見せる物・版・確かめる項目）を作り、読むだけの控えの頁（script を持たない静的な HTML）を書く。
// 見せる物は approvalTargets（approval create が受領証の artifactHashes に固定する組と同じ関数。証拠のファイルは除く）で決め、
// 版は pageVersion で決める（見せる物 = 固定する物）。board の頁と控えの頁は、どちらも buildDecisionPage の結果を描く。
// 項目の事実は道具が埋める。AI の見立て（おすすめ）は入れない。読めない物は「読めない（理由）」と事実に書き、頁は作る。
// 控えの頁は答えの欄を持たない（答えは会話で受け、approval create --via chat で記録する）。
import { readdir, readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { approvalTargets, decisionPagePath, DECISION_PAGE_DIRECTORY, GIT_HEAD, gitHeadOf, PAGE_GATES, pageVersion, REQUIREMENT_SCOPE_GATE, RUNBOOK_PATH } from "./approval.mjs";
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
  if (options.gate === REQUIREMENT_SCOPE_GATE && (optionList(options.artifact).length || options.ui_contract !== undefined)) {
    throw new Error(`${GATE_LABELS[options.gate]}の頁は、見せる物を道具が決めます（--artifact・--ui-contract は指定できません）。`);
  }
  if (options.ui_contract !== undefined && typeof options.ui_contract !== "string") throw new Error("--ui-contract には画面契約のパスを 1 つ指定してください。");
  if (ARTIFACT_GATES.includes(options.gate) && !optionList(options.artifact).length) {
    throw new Error(`${GATE_LABELS[options.gate]}の頁は、見せる物（変わる権限・データ・戻し方などを書いたファイル）を --artifact で指定してください。`);
  }
}

// ファイルの中身を、秘密を伏せて上限まで出す。バイナリと上限を超えた物は text を null にし、理由を書く。
async function shownFiles(root, artifactHashes) {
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

const STATIC_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const ANSWER_GUIDE = "答えは会話で伝えてください。項目ごとに ○（確かめた）・×（違う）・？（分からない）を、選ぶ項目は選択肢から 1 つを、項目の ID と一緒に書いてください（例:「rollback は ○」「deploy-version は head」）。"
  + "全部の項目が ○ か選んだ値の時だけ、AI がその答えを項目 ID ごとに「ID=ok」か「ID=選んだ値」の形で承認に書き残します（× か ？ があれば承認しません）。この頁を作った後の言葉だけを使います。";

/** 判断の頁を、読むだけの静的な HTML にする。script・外のリソース・答えの欄を持たない。 */
export function renderDecisionPageHtml(page) {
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

// ---- 控えの頁と見せる物の指定の書き出し・読み込み ----

const specPathOf = (pagePath) => pagePath.replace(/\.html$/, ".json");

/** 控えの頁と、見せる物の指定（同じ名前の .json）を書く。指定は頁の後に書く（指定があれば頁もある）。 */
export async function writeDecisionPage(root, options, deps = {}) {
  const page = await buildDecisionPage(root, options, deps);
  const path = decisionPagePath(page.session, page.gate, page.version);
  const specPath = specPathOf(path);
  const spec = { schemaVersion: DECISION_SPEC_SCHEMA_VERSION, session: page.session, gate: page.gate, version: page.version, artifact: optionList(options.artifact),
    ...(options.ui_contract ? { uiContract: options.ui_contract } : {}),
    // 本番への反映は、頁を作った時の HEAD を残す（会話の道の承認が、承認の時の HEAD と比べる）。
    ...(page.gate === "production-deploy" ? { gitHead: page.gitHead } : {}), createdAt: deps.now ?? timestamp() };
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
