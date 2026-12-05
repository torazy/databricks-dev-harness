import { readFile, readdir } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { atomicWrite, assertNoSecrets, cleanInline, exists, optionList, parseFrontmatter, pathInside, repoRelative, sha256, timestamp, withFileLock } from "./shared.mjs";
import { findSession } from "./session-state.mjs";
import { fileHash, validateReceipt } from "./evidence.mjs";
import { validateTaskReceipt, validateTaskVerdict, taskReviewContext, sealTaskEvidence, sessionHasVerdict, validateDependencyReceipt } from './task-evidence.mjs';
import { checkIntegration } from './integration-contract.mjs';
import { taskProjectMembership } from './task-project-membership.mjs';
import { acceptanceDefinitions, mentionedAcceptanceIds, taskAcceptanceIds } from './acceptance.mjs';
import { documentFormat } from './document-format.mjs';
import { format3TableIds } from './document-shape.mjs';

const transitions = {
  planned: ["ready", "cancelled"], ready: ["running", "blocked", "cancelled"],
  running: ["verifying", "blocked", "cancelled"], verifying: ["running", "blocked", "done", "cancelled"],
  blocked: ["ready", "cancelled"], done: [], cancelled: []
};
// touches: その task が触る範囲（ファイルの glob・uc:catalog.schema.table など）。重なりの判定は drive が tools/lib/touches.mjs で行い、ここでは保存と表示だけ。
const fields = ["id", "title", "session", "requirement", "architecture", "done_when", "risk", "status", "depends_on", "evidence", "verifier_evidence", "created", "updated", "integration_contract", "integration_release", "integration_environment", "touches"];
const arrayFields = new Set(["depends_on", "evidence", "touches"]);
function validId(id) {
  if (typeof id !== "string" || id.length > 96 || !/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/.test(id)) throw new Error("Task id must be an uppercase stable ID, e.g. TV-01.");
  return id;
}
function inline(value, label, max = 2000) {
  if (typeof value !== "string" || !cleanInline(value) || value.length > max) throw new Error(label + " requires non-empty bounded text.");
  return cleanInline(value);
}
function list(value, label) {
  const values = optionList(value);
  if (values.some(v => !v.trim()) || new Set(values).size !== values.length) throw new Error("Invalid or duplicate " + label);
  return values;
}
// --touches a,b（カンマ区切り）と --touches a --touches b（繰り返し）の両方を受ける。各要素は 1 行の短い文字列。
// どちらの形でも、カンマはブレース `{}` の外だけで割る（`src/{a,b}/**` は 1 件のまま。`--touches apps/a,apps/b --touches screen:none` は 3 件）。
// 0.13.0 は繰り返した値を割らず、`apps/a,apps/b` を 1 つのファイル名として保存して重なりの判定から漏らしていた。
// 形の検査はしない（判定できない形も保存してよく、drive がその task を 1 本だけで走らせる。tools/lib/touches.mjs）。
function splitOutsideBraces(text) {
  const parts = [];
  let depth = 0, start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "{") depth += 1;
    else if (char === "}") depth = Math.max(0, depth - 1);
    else if (char === "," && depth === 0) { parts.push(text.slice(start, index)); start = index + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}
function touchesList(value) {
  if (optionList(value).some(v => v === "true")) throw new Error("--touches requires a value (glob or uc:catalog.schema.table).");
  const parts = optionList(value).flatMap(splitOutsideBraces);
  const values = list(parts.map(v => v.trim()), "touches");
  if (values.length > 100 || values.some(v => v.length > 300 || cleanInline(v) !== v)) throw new Error("Invalid touches: each entry must be a short single-line glob or uc:catalog.schema.table.");
  return values;
}
function validateGraph(records, projectIds = new Set()) {
  const byId = new Map(records.map(t => [t.id, t]));
  if (byId.size !== records.length) throw new Error("Duplicate task id.");
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error("Task dependency cycle: " + id);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id).depends_on) {
      if (!byId.has(dependency)) throw new Error("Missing task dependency: " + dependency);
      if (byId.get(dependency).session !== byId.get(id).session && !(projectIds.has(id) && projectIds.has(dependency))) throw new Error("Task dependency must belong to the same session or indexed project.");
      visit(dependency);
      // updateTask の依存の検査と同じ code を付ける（drive がこの code で止まる）。
      if (["ready", "running", "verifying", "done"].includes(byId.get(id).status) && byId.get(dependency).status !== "done") throw Object.assign(new Error("Unfinished task dependency: " + dependency), { code: "dependency-stale", dependency });
    }
    visiting.delete(id); visited.add(id);
  }
  for (const id of byId.keys()) visit(id);
}

export async function taskRecords(root, { readArtifact } = {}) {
  const directory = pathInside(root, "work/tasks");
  if (!(await exists(directory))) return [];
  const records = [];
  for (const name of (await readdir(directory)).filter(n => n.endsWith(".md") && n.toLowerCase() !== "readme.md")) {
    const path = pathInside(root, join("work/tasks", name));
    const text = readArtifact ? await readArtifact(repoRelative(root, path)) : await readFile(path, "utf8");
    const record = parseFrontmatter(text);
    record.integration_contract ??= 'none'; // Legacy tasks have no declared integration claim.
    record.integration_release ??= 'none';
    record.integration_environment ??= 'none';
    record.touches ??= '[]'; // touches の欄が無い旧 task は「宣言なし」。配列は下の JSON.parse で読むので文字列で既定を入れる。
    // JSON-quoted scalars are valid YAML and safely preserve colons, quotes and hashes.
    for (const field of fields.filter(field => !arrayFields.has(field))) {
      if (record[field]?.startsWith('"')) {
        try { record[field] = JSON.parse(record[field]); } catch { throw new Error("Invalid task scalar: " + field); }
        if (typeof record[field] !== "string") throw new Error("Invalid task scalar: " + field);
      }
    }
    validId(record.id);
    if (name !== record.id + ".md") throw new Error("Task filename/id mismatch: " + name);
    for (const field of fields) if (!Object.hasOwn(record, field)) throw new Error("Missing task field: " + field);
    for (const field of arrayFields) {
      try { record[field] = JSON.parse(record[field]); } catch { throw new Error("Invalid task array: " + field); }
      if (!Array.isArray(record[field]) || record[field].some(v => typeof v !== "string")) throw new Error("Invalid task array: " + field);
      list(record[field], field);
    }
    if (!Object.hasOwn(transitions, record.status)) throw new Error("Invalid task status: " + record.status);
    for (const field of ["title", "session", "requirement", "architecture", "done_when"]) inline(record[field], field);
    for (const dependency of record.depends_on) validId(dependency);
    if (!["low", "medium", "high"].includes(record.risk)) throw new Error("Invalid task risk.");
    for (const field of ["created", "updated"]) if (!Number.isFinite(Date.parse(record[field]))) throw new Error("Invalid task timestamp.");
    for (const ref of [record.requirement, record.architecture, ...record.evidence]) pathInside(root, ref);
    if (record.verifier_evidence !== "none") pathInside(root, record.verifier_evidence);
    if (record.integration_contract !== 'none') pathInside(root, record.integration_contract);
    if(record.integration_release!=='none'&&(!/^[A-Za-z][A-Za-z0-9-]{0,95}$/.test(record.integration_release)||record.integration_contract==='none'))throw new Error('Invalid integration release target.');
    if(!['none','local-persistent','databricks-dev'].includes(record.integration_environment)||(record.integration_environment!=='none'&&record.integration_contract==='none'))throw new Error('Invalid integration environment target.');
    records.push({ ...record, path, revision: sha256(text), text });
  }
  validateGraph(records, (await taskProjectMembership(root)).ids);
  return records.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * task と session の requirement・architecture が同じファイルを指すことを確かめる。文字列が同じなら通す。
 * exact が真（task create）なら文字列の完全一致だけを認める（作る時に表記違いを保存させない）。
 * exact が偽（既にある task を扱う update・note・done の検査・依存の検査・review-context・seal・reverify）では requirementKey の鍵で比べ、
 * ./・.. の回り道（どの platform でも）と \・大文字小文字（win32 だけ）の表記の違いでは拒まない。ただし task の側が絶対パス（win32・posix のどちらの形でも、
 * ドライブ文字付きを含む）か、正規化するとリポジトリの外を通る .. の表記なら、鍵が一致しても拒む（リポジトリを移すと読めなくなる表記を通さない）。
 * 鍵が作れない時（リポジトリの外など）と鍵が違う時も拒む。保存してある表記は変えない。platform は試験で差し替えるための引数（公開の CLI には出さない）。
 */
export function assertTaskSessionScope(root, task, session, platform = process.platform, { exact = false } = {}) {
  for (const field of ["requirement", "architecture"]) {
    if (task[field] === session[field]) continue;
    let same = !exact && portableRelative(task[field], platform);
    if (same) {
      try { same = requirementKey(root, task[field], platform) === requirementKey(root, session[field], platform); } catch { same = false; }
    }
    if (!same) throw new Error("Task requirement/architecture must match its session.");
  }
}

// リポジトリの場所に依らない相対の表記か。絶対パス（win32・posix の両方の形、C: のようなドライブ文字付き）と、
// posix の形に直して正規化した結果が .. で始まる表記（一度リポジトリの外へ出て戻るものを含む）は false。win32 では \ も区切りとして読む。
function portableRelative(value, platform) {
  if (typeof value !== "string" || !value) return false;
  if (win32.isAbsolute(value) || posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  const normalized = posix.normalize(platform === "win32" ? value.replaceAll("\\", "/") : value);
  return normalized !== ".." && !normalized.startsWith("../");
}

async function taskSession(root, task, { active = false, exact = false } = {}) {
  const session = await findSession(root, task.session);
  if (session.id !== task.session) throw new Error("Task requires an exact session id.");
  if (active && session.status !== "active") throw new Error("Task changes require an active session.");
  assertTaskSessionScope(root, task, session, process.platform, { exact });
  await fileHash(root, task.requirement);
  await fileHash(root, task.architecture);
  return session;
}
async function crossProjectRevision(root,task,records) {
  if(!task.depends_on.some(id=>records.find(t=>t.id===id)?.session!==task.session))return null;
  const {inspectProject}=await import('./project-index.mjs');
  return (await inspectProject(root)).revision;
}

export async function validateTaskCompletion(root, task) {
  const session = await taskSession(root, task);
  if (session.gate_status === "pending") throw new Error("Resolve the pending session gate.");
  return validateCompletedEvidence(root, task, session);
}

// Evidence freshness is separate from permission to newly declare a task done.
async function validateCompletedEvidence(root, task, session) {
  if (!task.verifier_evidence || task.verifier_evidence === "none") throw new Error("Task completion requires --verifier-evidence receipt.");
  if (!task.evidence.length) throw new Error("Task completion requires evidence.");
  const kind = JSON.parse(await readFile(pathInside(root, task.verifier_evidence), 'utf8')).kind;
  const receipt = kind === 'task-receipt'
    ? await validateTaskReceipt(root, task, task.verifier_evidence, session.provider)
    : await validateReceipt(root, task.verifier_evidence, { sessionId: session.id, requirement: task.requirement, implementer: session.provider });
  for (const evidence of task.evidence) if (!receipt.artifactHashes[evidence]) throw new Error("Task evidence must be included in the independent receipt: " + evidence);
  if (task.integration_contract && task.integration_contract !== 'none') {
    const result = await checkIntegration(root, task.integration_contract, { requireIntegrated: true, expectedRelease: task.integration_release === 'none' ? undefined : task.integration_release, expectedEnvironment: task.integration_environment === 'none' ? undefined : task.integration_environment });
    if (!result.valid || result.session !== task.session) throw new Error('Integration completion contract failed or belongs to another session.');
    if (receipt.artifactHashes[task.integration_contract] !== result.contractHash) throw new Error('Independent task receipt must bind the integration contract.');
  }
  // 審判（verdict）がある session では「verdict 全 pass → 独立 reviewer の受領証」の順序を要求する。
  await validateTaskVerdict(root, task, receipt);
}

/**
 * 審判のある session での依存先の再検証。依存元を ready 以降へ進める時、依存先の session に work/verdict/<session>.json があれば
 * validateTaskCompletion の代わりにこれを使う。成果物の byte 一致・verdict JSON の sha256・policyHash は見ず、審判の今の pass を根拠にする。
 * 受領証が session 全体の receipt（kind が task-receipt でない）なら従来の validateCompletedEvidence に倒す。依存元自身の done の検査は変えない。
 */
export async function validateDependencyFreshness(root, dependency) {
  if (dependency.status !== "done") throw new Error("Unfinished task dependency: " + dependency.id);
  const session = await taskSession(root, dependency);
  if (session.gate_status === "pending") throw new Error("Resolve the pending session gate.");
  if (!dependency.verifier_evidence || dependency.verifier_evidence === "none") throw new Error("Task completion requires --verifier-evidence receipt.");
  if (!dependency.evidence.length) throw new Error("Task completion requires evidence.");
  const kind = JSON.parse(await readFile(pathInside(root, dependency.verifier_evidence), 'utf8')).kind;
  if (kind !== 'task-receipt') return validateCompletedEvidence(root, dependency, session);
  const receipt = await validateDependencyReceipt(root, dependency, session.provider);
  if (dependency.integration_contract && dependency.integration_contract !== 'none') {
    // 受領証が統合契約を結んでいること（キーがあること）だけを見る。値（sha256）は見ない（成果物の byte 一致と同じ扱い）。
    if (!Object.hasOwn(receipt.artifactHashes, dependency.integration_contract)) throw new Error('Independent task receipt must bind the integration contract.');
    const result = await checkIntegration(root, dependency.integration_contract, { requireIntegrated: true, expectedRelease: dependency.integration_release === 'none' ? undefined : dependency.integration_release, expectedEnvironment: dependency.integration_environment === 'none' ? undefined : dependency.integration_environment });
    if (!result.valid || result.session !== dependency.session) throw new Error('Integration completion contract failed or belongs to another session.');
  }
}

// task 作成時の受入 ID の検査。done_when に受入 ID の形の語が無ければ何もしない（要件に受入条件が無くても作れる）。
// 語があれば、その全部が要件の受入条件に定義されていることを求める。要件の状態（draft / accepted）は見ない。
// 形 3 の要件では、受入 ID として突き合わせる語は `AC-` で始まる語だけ（taskAcceptanceIds）。要求 REQ などだけなら ID の無い done_when と同じ扱い。
// ただし `REQ-` で始まる語は、要件の文書の表の行（受入条件の節の外）にあるかを確かめ、無ければ断る（BR・FN などは共有の正本にあるので見ない）。
async function assertDoneWhenAcceptance(root, task) {
  if (!mentionedAcceptanceIds(task.done_when).length) return;
  const unreadable = error => new Error("要件の受入条件を読めません（" + task.requirement + "）: " + (error?.message ?? String(error)) + "。done_when に受入 ID を書く時は、要件に受入条件を書いてから作り直してください。");
  let text;
  try { text = await readFile(pathInside(root, task.requirement), "utf8"); } catch (error) { throw unreadable(error); }
  if (documentFormat(text) === 3) {
    const requirementIds = mentionedAcceptanceIds(task.done_when).filter(id => id.startsWith("REQ-"));
    const present = requirementIds.length ? format3TableIds(text) : new Set();
    const absent = requirementIds.filter(id => !present.has(id));
    if (absent.length) throw new Error("done_when の要求 ID が要件 " + task.requirement + " にありません: " + absent.join(", ") + "。要求 ID は要件の表（受入条件の節の外）にある番号を書くか、要件に要求を足してから作り直してください。");
  }
  const mentioned = taskAcceptanceIds(task.done_when, text);
  if (!mentioned.length) return;
  let definitions;
  try { definitions = acceptanceDefinitions(text); } catch (error) { throw unreadable(error); }
  const defined = new Set(definitions.map(d => d.id));
  const missing = mentioned.filter(id => !defined.has(id));
  if (missing.length) throw new Error("done_when の受入 ID が要件 " + task.requirement + " にありません: " + missing.join(", ") + "。受入 ID でない語（UTF-8 など）は言い換えるか、要件に受入条件を足してから作り直してください。");
}

/**
 * 受入条件ごとの task の網羅。純関数。definitions は acceptanceDefinitions の結果、tasks は同じ要件を持つ task。
 * withoutTasks: どの task の done_when にも無い ID。onlyCancelled: cancelled の task だけが触れる ID（cancelled 以外の task が 1 つでも触れれば覆われている）。
 * 2 つは重ならない。どちらも、生きている task が無い受入条件。
 */
export function acceptanceCoverage(definitions, tasks) {
  const acceptance = definitions.map(d => d.id);
  const live = new Set(), cancelled = new Set();
  for (const task of tasks) for (const id of mentionedAcceptanceIds(task.done_when)) (task.status === "cancelled" ? cancelled : live).add(id);
  return {
    acceptance,
    withoutTasks: acceptance.filter(id => !live.has(id) && !cancelled.has(id)),
    onlyCancelled: acceptance.filter(id => !live.has(id) && cancelled.has(id)),
    tasks: tasks.map(t => t.id)
  };
}

/**
 * 要件のパスを比べるための鍵。リポジトリからの相対パスで、区切りは /。./ や .. の回り道はそろえる。
 * win32 では \ も区切りとして読み、大文字小文字を区別しない（鍵を小文字にする）。win32 以外では \ はファイル名の文字で、大文字小文字も区別する。
 * platform は試験で差し替えるための引数（公開の CLI には出さない）。リポジトリの外を指す時（symlink の抜けを含む）は pathInside と同じく例外。
 */
export function requirementKey(root, requirement, platform = process.platform) {
  pathInside(root, requirement);
  const path = platform === "win32" ? win32 : posix;
  const base = path.resolve(root);
  const relative = path.relative(base, path.resolve(base, requirement));
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw new Error("path must stay inside the repository: " + requirement);
  return platform === "win32" ? relative.replaceAll("\\", "/").toLowerCase() : relative;
}

// task coverage（読み取りだけ）。対象の要件は session の requirement と、その session の task の requirement（requirementKey の鍵で重複除き。表示は最初に現れた表記で、session の requirement を優先）。
// 数えるのは鍵が同じ requirement を持つ案件内の全 task（session をまたぐ）。要件が読めない時（外を指して鍵が作れない時を含む）はその要素に unreadable を入れて続ける。
// 鍵が作れない要素は元の文字列を鍵にする（正規化した鍵と混ざらないよう印を付ける）。options.platform は試験用で、CLI からは渡らない。
export async function taskCoverage(root, options = {}) {
  if (!options.session || typeof options.session !== "string") throw new Error("task coverage には --session ID が要ります。");
  const session = await findSession(root, options.session);
  const records = await taskRecords(root);
  const keyOf = requirement => {
    try { return { key: "path:" + requirementKey(root, requirement, options.platform), error: null }; }
    catch (error) { return { key: "raw:" + requirement, error }; }
  };
  const recordKeys = new Map(records.map(t => [t.id, keyOf(t.requirement).key]));
  const targets = new Map();
  for (const requirement of [session.requirement, ...records.filter(t => t.session === session.id).map(t => t.requirement)]) {
    const { key, error } = keyOf(requirement);
    if (!targets.has(key)) targets.set(key, { requirement, error });
  }
  const requirements = [];
  for (const [key, { requirement, error }] of targets) {
    const tasks = records.filter(t => recordKeys.get(t.id) === key);
    try {
      if (error) throw error;
      const definitions = acceptanceDefinitions(await readFile(pathInside(root, requirement), "utf8"));
      requirements.push({ requirement, ...acceptanceCoverage(definitions, tasks) });
    } catch (error) {
      requirements.push({ requirement, acceptance: [], withoutTasks: [], onlyCancelled: [], tasks: tasks.map(t => t.id), unreadable: error?.message ?? String(error) });
    }
  }
  return { session: session.id, requirements };
}

function serialize(task, history = "") {
  return "---\n" + fields.map(field => field + ": " + JSON.stringify(arrayFields.has(field) ? task[field] : cleanInline(task[field]))).join("\n") +
    "\n---\n\n# Task " + task.id + ": " + task.title + "\n\n" + history;
}
function publicTask(task) {
  const { text, path, ...record } = task;
  return record;
}

export async function createTask(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const id = validId(options.id);
  const lock = pathInside(root, "work/tasks/.collection");
  return withFileLock(lock, async () => {
    const records = await taskRecords(root);
    const target = pathInside(root, "work/tasks/" + id + ".md");
    if (await exists(target)) throw new Error("Task already exists: " + id);
    const session = await findSession(root, options.session);
    const now = timestamp();
    const task = {
      id, title: inline(options.title, "--title", 200), session: session.id,
      requirement: options.requirement || session.requirement,
      architecture: options.architecture || session.architecture,
      done_when: inline(options.done_when, "--done-when"), risk: options.risk || "low",
      status: "planned", depends_on: list(options.depends_on, "dependencies"), touches: touchesList(options.touches), evidence: [],
      verifier_evidence: "none", created: now, updated: now,
      integration_contract: options.integration_contract === undefined ? 'none' : inline(options.integration_contract, '--integration-contract'),
      integration_release: options.integration_release === undefined ? 'none' : inline(options.integration_release, '--integration-release'),
      integration_environment: options.integration_environment === undefined ? 'none' : inline(options.integration_environment, '--integration-environment')
    };
    if (!["low", "medium", "high"].includes(task.risk)) throw new Error("Invalid task risk.");
    // 作る時は session と文字列の完全一致だけを認める（表記違いを許すのは既にある task を扱う入口だけ）。
    await taskSession(root, task, { active: true, exact: true });
    await assertDoneWhenAcceptance(root, task);
    if (task.integration_contract !== 'none') await fileHash(root, task.integration_contract);
    if(task.integration_release!=='none'&&(!/^[A-Za-z][A-Za-z0-9-]{0,95}$/.test(task.integration_release)||task.integration_contract==='none'))throw new Error('Invalid integration release target.');
    if(!['none','local-persistent','databricks-dev'].includes(task.integration_environment)||(task.integration_environment!=='none'&&task.integration_contract==='none'))throw new Error('Invalid integration environment target.');
    for (const dependency of task.depends_on) validId(dependency);
    validateGraph([...records, task], (await taskProjectMembership(root)).ids);
    if(task.depends_on.some(id=>records.find(t=>t.id===id)?.session!==task.session)) throw new Error('Create the task without cross-session dependencies, register its project link, then update its dependencies.');
    const text = serialize(task, "## History\n\n- " + now + ": created; planned\n");
    await atomicWrite(target, text);
    return publicTask({ ...task, revision: sha256(text) });
  });
}

export async function updateTask(root, options) {
  assertNoSecrets(JSON.stringify(options));
  validId(options.id);
  if (typeof options.expected_revision !== "string" || !/^[a-f0-9]{64}$/.test(options.expected_revision)) throw new Error("Task update requires --expected-revision SHA-256 from task list/show.");
  const summary = inline(options.summary, "--summary");
  // Scope fields are immutable; reject attempted mutation instead of silently ignoring it.
  for (const field of ["title", "session", "requirement", "architecture", "done_when", "risk", "integration_contract", "integration_release", "integration_environment"]) if (options[field] !== undefined) throw new Error("Immutable task field: " + field);
  return withFileLock(pathInside(root, "work/tasks/.collection"), async () => {
    const records = await taskRecords(root), original = records.find(t => t.id === options.id);
    if (!original) throw new Error("Task not found: " + options.id);
    if (original.revision !== options.expected_revision) throw new Error("Task revision changed; re-read before updating.");
    if (!transitions[original.status].includes(options.status)) throw new Error("Invalid task transition (terminal states cannot reopen): " + original.status + " -> " + options.status);
    const session = await taskSession(root, original, { active: true });
    for (const key of ['change_host_key', 'change_turn', 'change_id']) if (options[key] !== undefined) throw new Error('0.9.0で編集前の届け出（--change-*）は廃止しました。指定せずに task update を実行してください。');
    // 画面の承認待ち（ui-mock pending）の間も、画面の試作・修正は進められる。完了（done）にはできない。
    const mockIteration = session.gate === 'ui-mock' && session.gate_status === 'pending' && ["running", "verifying"].includes(options.status);
    if (session.gate_status === "pending" && ["running", "verifying", "done"].includes(options.status) && !mockIteration) throw new Error("人の判断（" + session.gate + "）が保留中のため、この状態には進めません。先に判断を得てください。");
    if (options.depends_on !== undefined && !["planned", "blocked"].includes(original.status)) throw new Error("Dependencies may change only while planned or blocked.");
    if (options.touches !== undefined && !["planned", "blocked"].includes(original.status)) throw new Error("Touches may change only while planned or blocked.");
    const task = { ...original, status: options.status, updated: timestamp(),
      depends_on: options.depends_on === undefined ? original.depends_on : list(options.depends_on, "dependencies"),
      touches: options.touches === undefined ? original.touches : touchesList(options.touches),
      evidence: options.evidence === undefined ? original.evidence : list(options.evidence, "evidence"),
      verifier_evidence: options.verifier_evidence === undefined ? original.verifier_evidence : inline(options.verifier_evidence, "--verifier-evidence")
    };
    for (const dependency of task.depends_on) validId(dependency);
    validateGraph(records.map(t => t.id === task.id ? task : t), (await taskProjectMembership(root)).ids);
    const projectRevision=await crossProjectRevision(root,task,records);
    for (const evidence of task.evidence) await fileHash(root, evidence);
    // Validate the exact serialized reference before any transition can persist it.
    // A draft reference is not a verified receipt; done still requires validateTaskCompletion.
    if (task.verifier_evidence !== "none") pathInside(root, task.verifier_evidence, "Verifier evidence");
    if (["ready", "running", "verifying", "done"].includes(task.status)) {
      for (const id of task.depends_on) {
        // 依存の検査の失敗は code "dependency-stale" を付けて投げる（drive がこの code で止まる）。文言は変えない。
        try {
          const dependency = records.find(t => t.id === id);
          if (dependency.status !== "done") throw new Error("Unfinished task dependency: " + id);
          // 審判のある session の依存先は「今も審判に合格している」で確かめる。審判の無い session は従来どおり。
          if (await sessionHasVerdict(root, dependency.session)) await validateDependencyFreshness(root, dependency);
          else await validateTaskCompletion(root, dependency);
        } catch (error) {
          throw Object.assign(new Error(error?.message ?? String(error), { cause: error }), { code: "dependency-stale", dependency: id });
        }
      }
    }
    if (task.status === "done") await validateTaskCompletion(root, task);
    const normalized = original.text.replaceAll("\r\n", "\n");
    const historyStart = normalized.indexOf("## History\n");
    if (historyStart < 0) throw new Error("Task history is missing; repair explicitly before update.");
    const text = serialize(task, normalized.slice(historyStart) + "\n- " + task.updated + ": " + original.status + " -> " + task.status + "; " + summary + "\n");
    // Catch same-record edits made outside this CLI while validation was running.
    if (sha256(await readFile(original.path, "utf8")) !== original.revision) throw new Error("Task revision changed during update.");
    if(projectRevision!==await crossProjectRevision(root,task,records)) throw new Error('Project changed during cross-session dependency verification.');
    if((await taskSession(root,original,{active:true})).revision!==session.revision)throw new Error('Session changed during task update.');
    await atomicWrite(original.path, text);
    return publicTask({ ...task, revision: sha256(text) });
  });
}

export async function listTasks(root, options = {}) {
  let tasks = await taskRecords(root);
  if (options.session) {
    const session = await findSession(root, options.session);
    tasks = tasks.filter(t => t.session === session.id);
  }
  if (options.id) {
    tasks = tasks.filter(t => t.id === options.id);
    if (tasks.length !== 1) throw new Error("Task not found: " + options.id);
  }
  return tasks.map(task => ({ ...publicTask(task), path: repoRelative(root, task.path) }));
}

// Record actual progress without pretending a running task changed delivery stage.
export async function noteTask(root, options) {
  assertNoSecrets(JSON.stringify(options));
  validId(options.id);
  for (const key of Object.keys(options)) if (!['_', 'id', 'expected_revision', 'summary'].includes(key)) throw new Error('task note cannot change scope/state/evidence: ' + key);
  const summary = inline(options.summary, '--summary');
  return withFileLock(pathInside(root, 'work/tasks/.collection'), async () => {
    const original = (await taskRecords(root)).find(t => t.id === options.id);
    if (!original || original.revision !== options.expected_revision) throw new Error('Task revision changed or task missing; re-read task show.');
    await taskSession(root, original, { active: true });
    if (['done', 'cancelled'].includes(original.status)) throw new Error('Terminal task history cannot be amended with task note.');
    const updated = { ...original, updated: new Date().toISOString() };
    const normalized = original.text.replaceAll('\r\n', '\n'), start = normalized.indexOf('## History\n');
    if (start < 0) throw new Error('Task history missing.');
    const text = serialize(updated, normalized.slice(start) + '\n- ' + updated.updated + ': progress; ' + summary + '\n');
    if (sha256(await readFile(original.path, 'utf8')) !== original.revision) throw new Error('Task revision changed during note.');
    await atomicWrite(original.path, text);
    return publicTask({ ...updated, revision: sha256(text) });
  });
}

async function proofAuthorization(root,task,options) {
  const session=await taskSession(root,task,{active:!options.verification_session});
  if(session.gate_status==='pending') throw new Error('Resolve the pending human gate.');
  if(!options.verification_session)return {session,revision:session.revision};
  if(task.status!=='done')throw new Error('Alternate verification session is only for done tasks.');
  const verification=await findSession(root,options.verification_session);
  const membership=await taskProjectMembership(root);
  if(verification.id!==options.verification_session || verification.status!=='active' || verification.gate_status==='pending' || verification.requirement!==task.requirement || verification.architecture!==task.architecture || !membership.ids.has(task.id)) throw new Error('Verification session must be active, same-scope, gated and in the indexed project.');
  const {inspectProject}=await import('./project-index.mjs');
  const project=await inspectProject(root);
  return {session,verification,revision:sha256(JSON.stringify([session.revision,verification.revision,membership.revision,project.revision]))};
}

export async function taskProofCommand(root, action, options) {
  const task = (await taskRecords(root)).find(t => t.id === options.id);
  if (!task) throw new Error('Task not found.');
  const authorization=await proofAuthorization(root,task,options),session=authorization.session;
  const recheck=async()=>{
    if((await proofAuthorization(root,task,options)).revision!==authorization.revision || (await taskRecords(root)).find(t=>t.id===task.id)?.revision!==task.revision)throw new Error('Task verification context changed; re-read before continuing.');
  };
  if (action === 'review-context') { const result=await taskReviewContext(root,task,options);await recheck();return result; }
  if (action === 'seal') return sealTaskEvidence(root, task, options, session.provider,recheck);
  if (action !== 'reverify') throw new Error('Unknown task proof action.');
  // A terminal task stays terminal. Replace only its independently checked proof,
  // preserving condition, dependencies and prior history. No implicit reopening.
  return withFileLock(pathInside(root, 'work/tasks/.collection'), async () => {
    if (task.status !== 'done' || task.revision !== options.expected_revision) throw new Error('Reverify requires a done task and its current revision.');
    const summary = inline(options.summary, '--summary');
    const updated = { ...task, verifier_evidence: inline(options.verifier_evidence, '--verifier-evidence'), updated: timestamp() };
    const proof=JSON.parse(await readFile(pathInside(root,updated.verifier_evidence),'utf8'));
    if((proof.verificationSession||task.session)!==(options.verification_session||task.session)) throw new Error('Receipt verification session mismatch.');
    await validateTaskCompletion(root, updated);
    if (sha256(await readFile(task.path, 'utf8')) !== task.revision) throw new Error('Task changed during re-verification.');
    const normalized = task.text.replaceAll('\r\n', '\n'), start = normalized.indexOf('## History\n');
    if (start < 0) throw new Error('Task history missing.');
    const text = serialize(updated, normalized.slice(start) + '\n- ' + updated.updated + ': reverified; verification session ' + (options.verification_session||task.session) + '; prior receipt ' + task.verifier_evidence + '; ' + summary + '\n');
    await recheck();
    await atomicWrite(task.path, text);
    return publicTask({ ...updated, revision: sha256(text) });
  });
}
