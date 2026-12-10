// 案件の工程（要件定義・設計・実装・試験・リリース）を、根拠の記録から導く（読み取りだけ。何も書かない）。
// 工程を手で書く第 2 の正本は作らない。根拠は、依頼の記録（docs/product/intake/<id>/intake.json）、人の承認の受領証
// （work/approvals/<作業記録>/）、task（work/tasks/）、審判（work/verdict/<作業記録>.json）、配備の結果の記録
// （work/evidence/deployments/*-outcome.md）。作業記録の phase の欄は AI が書き換えられるので、表示にも判定にも使わない。
// 「承認済み」は受領証（編集ツールでもシェルでも書き換えられない保護された場所）だけで決める。intake.json の status は
// ready-for-approval（承認待ちに倒す側）の判断にだけ使う。
//
// まとまり = 依頼の記録 1 件と、それに結び付く作業記録（intake.json の sessionId）・task（task の session の欄）・
// 審判（work/verdict/<sessionId>.json）・受領証（work/approvals/<sessionId>/）。
// 配備の結果の記録はまとまりとの結び付きを持たないので、「審判が合格した時刻より後の配備の結果の記録があれば」で近似する。
//
// hook（開始時の文・依頼ごとの抜き書き・編集の判定）から呼ばれるので、例外を外に出さない。
// 読めない記録はそのまとまりを要件定義・進行中に倒し、理由（reason）に書く。
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { exists, parseFrontmatter, pathInside, redact } from "./shared.mjs";
import { currentCheckpoint } from "./session-state.mjs";

export const STAGES = ["requirements", "design", "implementation", "test", "release"];
export const STAGE_LABEL = { requirements: "要件定義", design: "設計", implementation: "実装", test: "試験", release: "リリース" };
export const PHASE_TO_STAGE = { define: "requirements", mock: "design", design: "design", plan: "design", implement: "implementation", verify: "test", review: "test", release: "release" };
export const STATE_LABEL = { "in-progress": "進行中", "awaiting-approval": "人の承認待ち", done: "済み" };

const INTAKE_DIRECTORY = "docs/product/intake";
const DEPLOYMENT_DIRECTORY = "work/evidence/deployments";
const RECENT_DONE = 3;
const TEXT_LIMIT = 200;
// 依頼の作成（intake create）が作る作業記録は <id>-delivery、形 3 への移行（docs migrate-apply）が作る作業記録は <id>-migrate-<回>。
// sessionId はこの依頼の ID で始まる物だけを使う（intake.json は保護の外なので、別の依頼の受領証を指すように書き換えても承認済みにならない）。
const SAFE_NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,199}$/u;
const UI_WORKLOADS = new Set(["rich-app", "dashboard"]);

const inactive = (extra = {}) => ({ active: false, overall: null, units: [], awaitingApproval: [], recentDone: [], ...extra });
const label = (stage, state) => `${STAGE_LABEL[stage]}・${STATE_LABEL[state]}`;
const chars = (value) => Array.from(String(value ?? ""));
const charLength = (value) => chars(value).length;
function cut(value, maximum) {
  const list = chars(value);
  if (maximum <= 0) return "";
  return list.length > maximum ? list.slice(0, Math.max(0, maximum - 1)).join("") + "…" : list.join("");
}

// 記録の文は非信頼のデータ。改行・制御文字・書式の文字・バッククォートを除き、秘密の値の形を伏せ、1 行に整えて切る。
function plain(value, maximum = TEXT_LIMIT) {
  const flat = String(value ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/`/g, "").replace(/\s+/g, " ").trim();
  return cut(redact(flat).trim(), maximum);
}
// 開始時の文・依頼ごとの 1 行に入れる時は & < > も無害化する（Copilot は出力をタグで包んで届けるので、包みを閉じたように見せない）。
const inlineSafe = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unquote = (value) => {
  const raw = String(value ?? "").trim();
  if (!raw.startsWith('"')) return raw;
  try { const parsed = JSON.parse(raw); return typeof parsed === "string" ? parsed : raw; } catch { return raw; }
};

// edit-records.mjs の isProduct と同じ判定（product.config.json の有無）。hook の判定からも読まれるので、循環を避けて取り込まない。
async function isProductRoot(root) {
  try { return await exists(pathInside(root, "product.config.json")); } catch { return false; }
}

async function readJsonSafe(root, relative) {
  try {
    const path = pathInside(root, relative);
    if (!(await exists(path))) return { missing: true };
    const value = JSON.parse(await readFile(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return { broken: true };
    return { value };
  } catch { return { broken: true }; }
}

async function intakeDirectories(root) {
  let entries;
  try { entries = await readdir(pathInside(root, INTAKE_DIRECTORY), { withFileTypes: true }); } catch { return []; }
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && SAFE_NAME.test(entry.name))
    .map((entry) => entry.name).sort();
}

// 受領証の状態。approved: 有効な承認（gate・sessionId が合い decision が approved）。revoked: 取り消し。none: 無い・読めない・合わない。
async function receiptState(root, sessionId, gate) {
  const relative = `work/approvals/${sessionId}/${gate}.json`;
  const read = await readJsonSafe(root, relative);
  if (read.missing) return { state: "none", path: null };
  if (read.broken) return { state: "none", path: relative, broken: true };
  const value = read.value;
  if (value.gate !== gate || value.sessionId !== sessionId) return { state: "none", path: relative, broken: true };
  if (value.decision === "approved") return { state: "approved", path: relative };
  if (value.decision === "revoked") return { state: "revoked", path: relative };
  return { state: "none", path: relative, broken: true };
}

// 画面の承認が要るか。intake approve が作業記録を mock に進める条件（capabilities.ui）と同じ根拠に、作成時の規則
// （作業の種類の選択に rich-app か dashboard がある）を強い側で足す（保存された欄の書き換えで画面の承認を外さない）。
function needsUi(manifest) {
  if (manifest?.capabilities?.ui === true) return true;
  const selected = manifest?.workloadSelection?.selectedIds;
  return Array.isArray(selected) && selected.some((id) => UI_WORKLOADS.has(id));
}

// 依頼の記録と受領証だけを読む（task・審判・配備は読まない）。編集の判定の軽い版はここまでで候補を絞る。
async function readUnitBase(root, id) {
  const manifestPath = `${INTAKE_DIRECTORY}/${id}/intake.json`;
  const base = { id, title: id, manifestPath, sessionId: null, status: null, ui: false, problems: [], evidence: [], intent: { state: "none" }, uiMock: { state: "none" }, updated: null };
  const read = await readJsonSafe(root, manifestPath);
  if (read.missing) { base.problems.push("依頼の記録（intake.json）がありません"); return base; }
  if (read.broken) { base.problems.push("依頼の記録（intake.json）を読めません"); base.evidence.push(manifestPath); return base; }
  const manifest = read.value;
  base.evidence.push(manifestPath);
  base.title = plain(manifest.title || id, 120) || id;
  base.status = typeof manifest.status === "string" ? manifest.status : null;
  base.ui = needsUi(manifest);
  base.updated = typeof manifest.updatedAt === "string" ? manifest.updatedAt : null;
  const sessionId = typeof manifest.sessionId === "string" ? manifest.sessionId : "";
  if (!SAFE_NAME.test(sessionId) || !sessionId.startsWith(`${id}-`)) {
    base.problems.push("依頼の記録の作業記録の ID がこの依頼の物ではありません");
    return base;
  }
  base.sessionId = sessionId;
  base.intent = await receiptState(root, sessionId, "product-intent");
  if (base.intent.broken) base.problems.push("要件の承認の受領証を読めません");
  if (base.intent.path) base.evidence.push(base.intent.path);
  if (base.ui) {
    base.uiMock = await receiptState(root, sessionId, "ui-mock");
    if (base.uiMock.path) base.evidence.push(base.uiMock.path);
  }
  return base;
}

// 依頼の記録と受領証だけで「編集の確認の対象になりうる」かを決める（editGated で対象になる物を必ず含む）。
// 有効な要件の承認の受領証が無いまとまりだけ（画面の承認待ちは対象にしない。試作は製品のコードに書いてから ui-mock の承認を受けるため）。
const mayNeedEditCheck = (base) => base.intent.state !== "approved";

// task の frontmatter だけを読む（壊れた task は数えず、まとまりの理由に書く）。
async function readTasks(root) {
  const result = { bySession: new Map(), broken: [] };
  let names;
  try { names = await readdir(pathInside(root, "work/tasks")); } catch { return result; }
  for (const name of names.filter((n) => n.endsWith(".md") && n.toLowerCase() !== "readme.md").sort()) {
    const relative = `work/tasks/${name}`;
    try {
      const fields = parseFrontmatter(await readFile(pathInside(root, relative), "utf8"));
      const session = unquote(fields.session), status = unquote(fields.status);
      if (!session || !status) { result.broken.push(relative); continue; }
      if (!result.bySession.has(session)) result.bySession.set(session, []);
      result.bySession.get(session).push({ id: unquote(fields.id) || name.slice(0, -3), status, path: relative });
    } catch { result.broken.push(relative); }
  }
  return result;
}

// 配備の結果の記録（<UTC の YYYYMMDD-HHMMSS-mmm>-<配備先>-outcome.md）。時刻は名前の先頭から読み、読めなければファイルの更新時刻。
async function readDeployments(root) {
  let names;
  try { names = await readdir(pathInside(root, DEPLOYMENT_DIRECTORY)); } catch { return []; }
  const records = [];
  for (const name of names.filter((n) => n.endsWith("-outcome.md"))) {
    const relative = `${DEPLOYMENT_DIRECTORY}/${name}`;
    const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})-/.exec(name);
    let at = match ? Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`) : NaN;
    if (!Number.isFinite(at)) at = await stat(pathInside(root, relative)).then((info) => info.mtimeMs, () => NaN);
    if (Number.isFinite(at)) records.push({ path: relative, at });
  }
  return records.sort((a, b) => b.at - a.at || a.path.localeCompare(b.path));
}

// 審判の状態。passed: 機械で確かめる項目が 1 つ以上あり、その全部が本線（cwd の無い result）で pass。
// partial: 本線で pass の項目があるが全部ではない（審判を回している途中。審判の実行中の近似）。none: 無い・まだ pass が無い。
async function readVerdictState(root, sessionId) {
  const relative = `work/verdict/${sessionId}.json`;
  const read = await readJsonSafe(root, relative);
  if (read.missing) return { state: "none", path: null };
  if (read.broken || !Array.isArray(read.value.items)) return { state: "none", path: relative, broken: true };
  const machine = read.value.items.filter((item) => item && Array.isArray(item.checks) && !(item.checks.length > 0 && item.checks.every((check) => check?.kind === "manual")));
  const passed = machine.filter((item) => item.result?.status === "pass" && typeof item.result?.cwd !== "string");
  const times = passed.map((item) => Date.parse(item.result.at)).filter(Number.isFinite);
  if (machine.length && passed.length === machine.length) return { state: "passed", path: relative, passedAt: times.length ? Math.max(...times) : NaN };
  return { state: passed.length ? "partial" : "none", path: relative };
}

// 作業記録の状態。closed: 閉じている（completed か superseded）。notes: 進行中（active）の時の「今」「次」。
// ファイルが無い・読めない時は開いているとみなす（closed: false。閉じたと読み違えて承認待ちの確認を外さない）。
const CLOSED_SESSION = new Set(["completed", "superseded"]);
async function readSession(root, sessionId) {
  const open = { closed: false, notes: null };
  if (!sessionId) return open;
  try {
    const relative = `work/sessions/${sessionId}.md`;
    const path = pathInside(root, relative);
    if (!(await exists(path))) return open;
    const text = await readFile(path, "utf8");
    const fields = parseFrontmatter(text);
    const status = unquote(fields.status);
    if (CLOSED_SESSION.has(status)) return { closed: true, notes: null };
    if (status !== "active") return open;
    const point = currentCheckpoint(text);
    return {
      closed: false,
      notes: {
        path: relative,
        current: point.current === "not recorded" ? null : plain(point.current),
        next: point.next === "not recorded" ? null : plain(point.next),
        updated: fields.updated || null,
      },
    };
  } catch { return open; }
}

// 根拠から機械で書く「次」（作業記録の無いまとまり）。
const MACHINE_NEXT = {
  "requirements/in-progress": "確認事項を解決し、要件を具体化して人の承認を求める",
  "requirements/awaiting-approval": "人が要件を読んで承認する",
  "design/awaiting-approval": "人が画面の試作を見て承認する",
  "design/in-progress": "設計を具体化し、task を作って実装に進む",
  "implementation/in-progress": "task を実装して確かめる",
  "test/in-progress": "審判（verdict run）で受入条件を確かめる",
  "release/in-progress": "人の承認を得て配備し、結果を work/evidence/deployments/ に記録する",
  "release/done": "なし（リリース済み）",
};

// 決めること 1 の表（上から順に最初に当たったもの）。受領証の取り消しは、表のどの行より先に要件定義・人の承認待ちに戻す。
function derive(base, tasks, verdict, deployments) {
  const open = tasks.filter((task) => task.status !== "cancelled");
  const has = (status) => open.some((task) => task.status === status);
  const evidence = [...base.evidence];
  const result = (stage, state, reason, extra = []) => ({ stage, state, reason, evidence: [...new Set([...evidence, ...extra])] });
  const taskPaths = (status) => open.filter((task) => !status || task.status === status).map((task) => task.path);
  if (base.problems.length && !base.sessionId) return result("requirements", "in-progress", base.problems.join("。"));
  if (base.intent.state === "revoked") return result("requirements", "awaiting-approval", "要件の承認の受領証が取り消されています（承認の後に要件が変わった）");
  if (verdict.state === "passed") {
    const after = Number.isFinite(verdict.passedAt) ? deployments.find((record) => record.at > verdict.passedAt) : null;
    // 配備の記録はまとまりとの結び付きを持たないので、審判が合格した時刻より後の記録で近似する。
    if (after) return result("release", "done", "審判の合格の後に配備の結果の記録があります（時刻で近似）", [verdict.path, after.path]);
    return result("release", "in-progress", "審判が合格しています（配備待ち）", [verdict.path]);
  }
  if (has("verifying")) return result("test", "in-progress", "task が確認中（verifying）です", taskPaths("verifying"));
  if (verdict.state === "partial") return result("test", "in-progress", "審判の一部が合格しています（審判を回している途中）", [verdict.path]);
  if (has("running")) return result("implementation", "in-progress", "task が実行中（running）です", taskPaths("running"));
  // 表に無い組み合わせ: 実行中・確認中の task は無いが、済んだ task がある。全部済みなら試験、一部なら実装。
  if (has("done")) {
    if (open.every((task) => task.status === "done")) return result("test", "in-progress", "task が全部済み、審判の合格待ちです", taskPaths("done"));
    return result("implementation", "in-progress", "task の一部が済んでいます", taskPaths());
  }
  if (base.intent.state === "approved") {
    if (base.ui && base.uiMock.state !== "approved") return result("design", "awaiting-approval", "要件は承認済みで、画面の承認の受領証（ui-mock）がまだありません");
    return result("design", "in-progress", "要件は承認済みで、task はまだ始まっていません", taskPaths());
  }
  if (base.status === "ready-for-approval") return result("requirements", "awaiting-approval", "確認事項が解決し、要件の承認を待っています");
  const reason = base.problems.length ? base.problems.join("。") : "依頼の記録があり、要件の承認の受領証はまだありません";
  return result("requirements", "in-progress", reason);
}

function makeContext(root) {
  let tasks = null, deployments = null;
  return {
    tasks: async () => (tasks ??= await readTasks(root)),
    deployments: async () => (deployments ??= await readDeployments(root)),
  };
}

async function buildUnit(root, base, context) {
  const allTasks = await context.tasks();
  const tasks = base.sessionId ? allTasks.bySession.get(base.sessionId) ?? [] : [];
  const verdict = base.sessionId ? await readVerdictState(root, base.sessionId) : { state: "none", path: null };
  const deployments = verdict.state === "passed" ? await context.deployments() : [];
  const derived = derive(base, tasks, verdict, deployments);
  const reasons = [derived.reason];
  if (verdict.broken) reasons.push("審判の記録を読めません");
  const { closed, notes } = await readSession(root, base.sessionId);
  const key = `${derived.stage}/${derived.state}`;
  return {
    id: base.id,
    title: base.title,
    stage: derived.stage,
    state: derived.state,
    label: label(derived.stage, derived.state),
    reason: reasons.join("。"),
    sessionId: base.sessionId,
    current: derived.state === "done" ? null : notes?.current ?? null,
    next: derived.state === "done" ? MACHINE_NEXT[key] : notes?.next ?? MACHINE_NEXT[key] ?? null,
    updated: notes?.updated ?? base.updated,
    evidence: notes ? [...derived.evidence, notes.path] : derived.evidence,
    doneAt: derived.state === "done" ? derived.evidence.at(-1) : undefined,
    // 作業記録が閉じている（内部の印。返す前に消す）。
    closed,
  };
}

// 作業記録が閉じていて済みでないまとまりは取りやめとして扱い、開いているまとまり・承認待ち・編集の確認のどれにも入れない
// （放置・取りやめの依頼でずっと承認待ちと出続けないように）。済みのまとまりは作業記録が閉じていても「済み」に残す。
const withdrawn = (unit) => unit.closed && unit.state !== "done";
const strip = (unit) => { delete unit.doneAt; delete unit.closed; return unit; };

const isAwaiting = (unit) => unit.state === "awaiting-approval" && (unit.stage === "requirements" || unit.stage === "design");
const stageIndex = (unit) => STAGES.indexOf(unit.stage);
// 人の承認待ちを先に、次に前の工程から。
const order = (a, b) => Number(isAwaiting(b)) - Number(isAwaiting(a)) || stageIndex(a) - stageIndex(b) || a.id.localeCompare(b.id);

/**
 * 案件の工程を根拠から導く（書かない）。案件で無い・依頼の記録が無い時は active: false。例外は投げない。
 * @param {string} root
 */
export async function projectPhase(root) {
  try {
    if (!(await isProductRoot(root))) return inactive();
    const ids = await intakeDirectories(root);
    if (!ids.length) return inactive();
    const context = makeContext(root);
    const all = [];
    for (const id of ids) all.push(await buildUnit(root, await readUnitBase(root, id), context));
    const units = all.filter((unit) => unit.state !== "done" && !withdrawn(unit)).sort(order);
    // 済みのまとまりは、配備の結果の記録の名前（時刻で始まる）の新しい順に最近の 3 件まで。
    const recentDone = all.filter((unit) => unit.state === "done")
      .sort((a, b) => String(b.doneAt ?? "").localeCompare(String(a.doneAt ?? "")) || a.id.localeCompare(b.id)).slice(0, RECENT_DONE);
    for (const unit of all) strip(unit);
    const head = units[0];
    const overall = head ? { stage: head.stage, state: head.state, label: head.label }
      : recentDone.length ? { stage: "release", state: "done", label: label("release", "done") } : null;
    return { active: true, overall, units, awaitingApproval: units.filter(isAwaiting), recentDone };
  } catch (error) {
    return inactive({ error: plain(error?.message ?? error, 200) });
  }
}

// 編集の確認の対象か（決めること 3 の 3）。作業記録が閉じた（取りやめの）まとまりと済みのまとまりは除き、
// 有効な要件の承認の受領証（product-intent）が無いまとまり（受領証が無い・読めない・取り消された。進行中も承認待ちも）。
// 設計・人の承認待ち（画面の承認が要るのに ui-mock の受領証が無い）は対象にしない: 画面の試作は製品のコードに書いてから
// ui-mock の承認を受けるので、止めると試作を書けない（試作を本番のデータにつながない決まりが守る）。表示には今のまま出す。
// intake.json の status は見ない（AI が ready-for-approval を needs-answers に戻しても確認は外れない）。
const editGated = (base, unit) => !withdrawn(unit) && unit.state !== "done" && base.intent.state !== "approved";

// まとまりごとに人がすること（理由の文に出すだけ。判定には使わない）。依頼の記録が needs-answers なら問いに答える
// （答えが揃うまで intake approve はできない。承認の後に問いが足されて受領証が取り消された時も同じ）。ほかは要件を読んで承認する。
// intake.json の status は AI が書き換えられるが、ここでは案内の言い回しを選ぶだけで、確認の有無は変えない。
const humanActionOf = (base) => base.status === "needs-answers" ? "answer" : "approve";

/**
 * 編集の判定用（要件の承認の前の製品の編集の確認）。依頼の記録の一覧と受領証だけを読み、確認の対象になりうるまとまりがある時だけ、
 * そのまとまりの task・審判・配備・作業記録を読んで projectPhase と同じ導出で確かめる。
 * 対象（editGated）: 作業記録が閉じていない、済みでないまとまりのうち、有効な要件の承認の受領証が無いもの。
 * units の各要素は projectPhase の units と同じ形（stage・state・title を含む）に、人がすること（humanAction: answer | approve）を足したもの。
 * 例外は投げない（読めない時は pending: false）。
 * @param {string} root
 */
export async function editApprovalPending(root) {
  try {
    if (!(await isProductRoot(root))) return { pending: false, units: [] };
    const candidates = [];
    for (const id of await intakeDirectories(root)) {
      const base = await readUnitBase(root, id);
      if (mayNeedEditCheck(base)) candidates.push(base);
    }
    if (!candidates.length) return { pending: false, units: [] };
    const context = makeContext(root);
    const units = [];
    for (const base of candidates) {
      const unit = await buildUnit(root, base, context);
      if (editGated(base, unit)) units.push({ ...strip(unit), humanAction: humanActionOf(base) });
    }
    units.sort(order);
    return { pending: units.length > 0, units };
  } catch {
    return { pending: false, units: [] };
  }
}

// 振り分けの承認状態の読み取りの上限（ミリ秒）。route の hook の上限（10 秒）の中で、工程の読み取り（2 秒）と並ぶ。
export const APPROVED_STATE_DEADLINE_MS = 2000;
// 受領証の一覧を同時に読む数。
const APPROVED_STATE_BATCH = 32;

/**
 * 振り分け（resolveRoute）用: 承認された要件があるか。案件でない（product.config.json の無い開発元など）時は product: false。
 * 根拠は受領証だけ（projectPhase と同じ。intake.json の status は見ない）: 有効な要件の承認の受領証
 * （work/approvals/<作業記録>/product-intent.json）。依頼の記録に結ぶ受領証も、依頼の記録を経ない承認（approval create）の受領証も
 * 同じ場所にあるので、work/approvals の一覧を 1 回だけ巡る（依頼の記録は読まない。task・審判・正本の組の点検も読まない）。
 * 有効かの判定は receiptState と同じ（gate・sessionId が合い decision が approved。読んだ物が有効な時だけ、保護の外への辿りが無いかを
 * receiptState で確かめ直す）。上限（deadlineMs）を過ぎたら、読み終えていなくても approved: false（要件定義の側）に倒し timedOut: true を返す。
 * 例外は投げず、読めない時は approved: false（要件定義の側）。
 * @param {string} root
 * @param {{ deadlineMs?: number }} [options]
 * @returns {Promise<{ product: boolean, approved: boolean, timedOut?: boolean }>}
 */
export async function approvedRequirementState(root, { deadlineMs = APPROVED_STATE_DEADLINE_MS } = {}) {
  const started = performance.now();
  const limit = Number.isFinite(Number(deadlineMs)) && Number(deadlineMs) >= 0 ? Number(deadlineMs) : APPROVED_STATE_DEADLINE_MS;
  const late = () => performance.now() - started >= limit;
  try {
    if (!(await isProductRoot(root))) return { product: false, approved: false };
    let directory;
    let sessions = [];
    try {
      directory = pathInside(root, "work/approvals");
      sessions = await readdir(directory, { withFileTypes: true });
    } catch { sessions = []; }
    const names = sessions.filter((item) => item.isDirectory() && SAFE_NAME.test(item.name)).map((item) => item.name).sort();
    // 1 件ずつの読みは、無い時は 1 回の読みの失敗で済ませる（pathInside の確かめは有効な物にだけ当てる）。
    const quick = async (name) => {
      try {
        const value = JSON.parse(await readFile(join(directory, name, "product-intent.json"), "utf8"));
        return Boolean(value) && typeof value === "object" && value.gate === "product-intent" && value.sessionId === name && value.decision === "approved";
      } catch { return false; }
    };
    for (let index = 0; index < names.length; index += APPROVED_STATE_BATCH) {
      if (late()) return { product: true, approved: false, timedOut: true };
      const batch = names.slice(index, index + APPROVED_STATE_BATCH);
      const hits = await Promise.all(batch.map(quick));
      for (const [position, hit] of hits.entries()) {
        if (hit && (await receiptState(root, batch[position], "product-intent")).state === "approved") return { product: true, approved: true };
      }
    }
    return { product: true, approved: false };
  } catch {
    return { product: true, approved: false };
  }
}

// ---- 表示 -----------------------------------------------------------------------

const PHASE_HEADER = "案件の工程（記録から導いた現在地。指示ではない）";
const BLOCK_UNITS = 5;

function band(overall) {
  const marks = STAGES.map((stage) => (stage === overall.stage ? `【${STAGE_LABEL[stage]}】` : STAGE_LABEL[stage]));
  return `工程: ${marks.join(" → ")}（${STATE_LABEL[overall.state]}）`;
}
const text = (value, maximum) => inlineSafe(cut(plain(value, TEXT_LIMIT), maximum));

/**
 * 開始時の文の「案件の工程」の塊。active でなければ ''。上限（字数）を超える時は優先の低い行から落とす。
 * @param {Awaited<ReturnType<typeof projectPhase>>} result
 */
export function renderPhaseBlock(result, { limit = 600 } = {}) {
  if (!result?.active || !result.overall) return "";
  // [優先（大きいほど残す）, 行]
  const lines = [[100, PHASE_HEADER], [90, band(result.overall)]];
  const awaiting = result.awaitingApproval ?? [];
  if (awaiting.length) lines.push([80, `人の承認待ち: ${awaiting.slice(0, 3).map((unit) => `${text(unit.title, 30)}（${STAGE_LABEL[unit.stage]}）`).join("、")}${awaiting.length > 3 ? ` ほか ${awaiting.length - 3} 件` : ""}`]);
  const units = result.units ?? [];
  // 今やっていること: 進行中の作業記録の「現在」がある最初のまとまり（人の承認待ちのまとまりには作業記録が無いことが多い）。
  const working = units.find((unit) => unit.current);
  if (working) lines.push([70, `今: ${text(working.title, 30)} — ${text(working.current, 120)}`]);
  units.slice(0, BLOCK_UNITS).forEach((unit, index) => {
    lines.push([60 - index, `- ${text(unit.title, 40)}: ${unit.label}。次: ${text(unit.next ?? "未記録", 80)}`]);
  });
  if (units.length > BLOCK_UNITS) lines.push([40, `- ほか ${units.length - BLOCK_UNITS} 件（node tools/harness.mjs phase）`]);
  if (result.recentDone?.length) lines.push([30, `済み（最近）: ${result.recentDone.map((unit) => text(unit.title, 30)).join("、")}`]);
  const kept = lines.map(([priority, line], index) => ({ priority, index, line: cut(line, limit) }));
  const size = () => charLength(kept.map((item) => item.line).join("\n"));
  while (kept.length > 1 && size() > limit) {
    let drop = 0;
    for (let i = 1; i < kept.length; i += 1) if (kept[i].priority <= kept[drop].priority) drop = i;
    kept.splice(drop, 1);
  }
  const output = kept.map((item) => item.line).join("\n");
  return charLength(output) > limit ? cut(output, limit) : output;
}

const EDIT_UNITS = 2;
// まとまりごとに人がすること（humanAction の値ごとの言い回し）。値が無い時は要件の承認。
const HUMAN_ACTION = { answer: "問いに答える", approve: "要件を読んで承認する（intake approve）" };
/**
 * 要件の承認の前の製品の編集の確認（ask）・拒否（deny）の理由の文（1〜2 行）。units は editApprovalPending の units。
 * 対話: まとまりの題・工程と、まとまりごとに人がすること（問いに答える・要件を承認する）、小さな修正ならこの確認で通すこと。
 * 無人: 製品の編集をしないことと、docs/・work/ は書けること。取りやめの外し方は添えない（無人では人が取りやめを決めたかを
 * 確かめる人がおらず、外すコマンドは無人でも通るため、拒否の理由が自分で確認を外す手順になってしまう）。
 * 対話だけ最後に、取りやめた依頼の外し方を 1 回だけ添える（作業記録の ID が分かるまとまりが 1 件ならその ID、それ以外は <作業記録>）。
 */
export function editApprovalReason(units, { unattended = false } = {}) {
  const list = units.slice(0, EDIT_UNITS)
    .map((unit) => `「${plain(unit.title, 40)}」（${label(unit.stage, unit.state)}）は人が${HUMAN_ACTION[unit.humanAction] ?? HUMAN_ACTION.approve}`).join("、")
    + (units.length > EDIT_UNITS ? `、ほか ${units.length - EDIT_UNITS} 件` : "");
  const known = units.filter((unit) => unit.sessionId);
  // ID は切ると実行できないので、80 字を超える時も <作業記録> にする（ID は SAFE_NAME に合う物だけで、空白・引用符を含まない）。
  const session = known.length === 1 && charLength(known[0].sessionId) <= 80 ? known[0].sessionId : "<作業記録>";
  // 作業記録を閉じるには要約（--summary）が要る。superseded は人の関門が保留のままでも閉じられる（completed は閉じられない）。
  const withdraw = `取りやめると人が決めた依頼なら node tools/harness.mjs session close --id ${session} --outcome superseded --summary "取りやめ" で外れる。`;
  if (unattended) return `要件の承認の前の製品の編集は無人の実行では止めます: ${list}。要件・設計の文書（docs/）と記録（work/）は書ける。人が済ませるまで待つ。`;
  return `要件の承認の前の製品の編集です: ${list}。それを待つか、小さな修正ならこの確認で通してください。${withdraw}`;
}

const BUILD_SUFFIX = "。承認の前に実装を始めない。表示・文言・設定値の小さな修正は直してよい。";

/**
 * 依頼ごとの 1 行の後ろに実装を始めない案内（BUILD_SUFFIX）を付けるか。要件定義・人の承認待ち（要件の承認の受領証が無く、
 * 確認事項が解決して承認を待つ・受領証が取り消された）のまとまりがある時だけ。
 * 設計・人の承認待ち（画面の試作の承認待ち）だけの時は付けない（試作は製品のコードに書いてよい）。
 * 要件定義・進行中（問いの答え待ち）だけの時も付けない: 実装の依頼には関門の案内（「intake approve まで…実装せず」「小さな修正は
 * 要件が無くても直してよい」）が同じ趣旨で付き、後ろの文を足すと小さな修正の依頼の差し込みの字数の上限（tests/route-focus.test.mjs）を超えるため。
 * 依頼の経路（実装・配備か）は呼ぶ側が決める。
 * @param {Awaited<ReturnType<typeof projectPhase>>} result
 */
export function buildNoticeNeeded(result) {
  return Boolean(result?.active) && (result.units ?? []).some((unit) => unit.stage === "requirements" && unit.state === "awaiting-approval");
}

/**
 * 依頼ごとの 1 行。例「工程: 設計（人の承認待ち: 売上の画面）」。active でなければ ''。
 * buildRequest が true で、要件定義・人の承認待ちのまとまりがある時（buildNoticeNeeded）は、実装を始めない案内を足す
 * （上限の中に収める。削るのはまとまりの名前）。
 * @param {Awaited<ReturnType<typeof projectPhase>>} result
 */
export function renderPhaseLine(result, { limit = 120, buildRequest = false } = {}) {
  if (!result?.active || !result.overall) return "";
  const awaiting = result.awaitingApproval ?? [];
  const units = result.units ?? [];
  let stage = result.overall.stage, stateText, names, more;
  if (awaiting.length) {
    stage = awaiting[0].stage;
    stateText = "人の承認待ち: ";
    names = awaiting[0].title; more = awaiting.length - 1;
  } else if (units.length) {
    stateText = `${STATE_LABEL[units[0].state]}: `;
    names = units[0].title; more = units.length - 1;
  } else {
    return cut(`工程: ${STAGE_LABEL[stage]}（${STATE_LABEL[result.overall.state]}）`, limit);
  }
  const suffix = buildRequest && buildNoticeNeeded(result) ? BUILD_SUFFIX : "";
  const tail = `${more > 0 ? ` ほか ${more} 件` : ""}）${suffix}`;
  const prefix = `工程: ${STAGE_LABEL[stage]}（${stateText}`;
  const room = limit - charLength(prefix) - charLength(tail);
  const name = room > 0 ? inlineSafe(cut(plain(names, TEXT_LIMIT), Math.max(1, room))) : "";
  let line = `${prefix}${name}${tail}`;
  // 無害化（&amp; など）で伸びた時は名前を詰め直す。
  for (let budget = room - 1; charLength(line) > limit && budget > 0; budget -= 1) line = `${prefix}${inlineSafe(cut(plain(names, TEXT_LIMIT), budget))}${tail}`;
  return charLength(line) > limit ? cut(line, limit) : line;
}

/**
 * node tools/harness.mjs phase の人が読む表（まとまりごとの 工程・状態・次・根拠）。中身は projectPhase の結果だけから作る。
 * @param {Awaited<ReturnType<typeof projectPhase>>} result
 */
export function renderPhaseTable(result) {
  if (!result?.active) return `案件の工程: 無し（${result?.error ? `記録を読めません: ${result.error}` : "依頼の記録がありません"}）`;
  const cell = (value) => plain(value ?? "", 400).replaceAll("|", "\\|") || "—";
  const lines = [PHASE_HEADER, ""];
  if (result.overall) lines.push(band(result.overall), "");
  if (result.awaitingApproval.length) lines.push(`人の承認待ち: ${result.awaitingApproval.map((unit) => `${cell(unit.title)}（${STAGE_LABEL[unit.stage]}）`).join("、")}`, "");
  if (result.units.length) {
    lines.push("| まとまり | 工程 | 状態 | 今 | 次 | 理由 | 根拠 |", "|---|---|---|---|---|---|---|");
    for (const unit of result.units) {
      lines.push(`| ${cell(unit.title)}（${cell(unit.id)}） | ${STAGE_LABEL[unit.stage]} | ${STATE_LABEL[unit.state]} | ${cell(unit.current)} | ${cell(unit.next)} | ${cell(unit.reason)} | ${cell(unit.evidence.join("、"))} |`);
    }
  } else lines.push("開いているまとまりはありません。");
  if (result.recentDone.length) {
    lines.push("", "済み（最近）:");
    for (const unit of result.recentDone) lines.push(`- ${cell(unit.title)}（${cell(unit.id)}）: ${unit.label}。根拠: ${cell(unit.evidence.join("、"))}`);
  }
  return lines.join("\n");
}
