// 審判（verdict）: 受入条件（AC）ごとに検査コマンド（argv）を登録し、合否を検査の終了コードだけで決める。
// 正本は work/verdict/<session>.json。`result` は `verdict run` だけが書き（走らせた AC の分だけ）、`baseline`（全件 fail の確認。AC ごとの記録を含む）は `verdict run --expect-fail` だけが書く（revise と init --reset は残し、reset は無くなった AC の記録だけ捨てる）。
// 承認（人の関門 verdict-contract）の後は check add / remove を拒否し、変えるなら `verdict revise` で承認を取り消す。
// 結果は JSON を標準出力に返す。`run` の fail ありは終了 1、拒否・失敗は終了 2（例外は呼び出し側で 2 にする）。
import { realpathSync } from "node:fs";
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { atomicWrite, cleanInline, commandResult, compactTimestamp, exists, optionList, parseFrontmatter, parseOptions, pathInside, readJson, redact, replaceFrontmatterField, repoRelative, sha256, timestamp, withFileLock, withWaitingLock, writeJson, SESSION_ID } from "./shared.mjs";
import { validateSchema } from "./schema.mjs";
import { fileHash } from "./evidence.mjs";
import { parseTestSpec } from "./test-spec.mjs";
import { taskRecords } from "./tasks.mjs";
import { documentFormat, frontMatterValue } from "./document-format.mjs";
import { readRequirementAcceptance } from "./requirement-acceptance.mjs";
import { idDocumentKind } from "./id-documents.mjs";

export const CHECK_KINDS = Object.freeze(["test", "e2e", "benchmark", "expect", "bundle-validate", "manual"]);
const GATE = "verdict-contract";
const SPEC_DIRECTORY = "docs/product/tests";
const BENCHMARK_DIRECTORY = "docs/product/requirements";
const BENCHMARK_SUFFIX = "-ベンチマーク.md";
const AC_PATTERN = /\b[A-Z]+(?:-[A-Z]+)*-[A-Z]*\d+\b/g; // task-evidence.mjs と同じ抽出
// 検査ファイルが必須の種類（`files` が空のままでは --expect-fail も承認も通さない。expect / bundle-validate の対象は配備済みの pipeline / bundle なので空でもよい）。
const FILE_REQUIRED_KINDS = Object.freeze(["test", "e2e", "benchmark"]);
// argv の要素を「案件内のファイルの path」と見なす拡張子（`/` を含まない要素の判定に使う。`catalog.schema.table` のような名前を path と誤認しないため）。
const FILE_EXTENSIONS = /\.(?:m?[cj]s|[cm]?ts|[jt]sx|py|sql|md|json|ya?ml|toml|sh|ps1|ipynb|csv|txt|html|css)$/i;
// 形 3 の要件の正本の組の中の、表示の置き場と、まとまりの文書の part（requirements-model.mjs・document-shape.mjs と同じ語）。
const VIEW_DIRECTORY = "表示";
const UNIT_PART = "まとまり";
const RESET_HINT = "verdict init --reset で作り直してください（承認済みなら先に verdict revise）。";
const OPTIONS = {
  init: { allowed: ["session", "reset"], required: ["session"] },
  "check add": { allowed: ["session", "ac", "kind", "file", "note"], required: ["session", "ac", "kind"] },
  "check remove": { allowed: ["session", "ac", "index"], required: ["session", "ac", "index"] },
  run: { allowed: ["session", "task", "ac", "expect_fail", "cwd"], required: ["session"] },
  status: { allowed: ["session"], required: ["session"] },
  revise: { allowed: ["session", "reason"], required: ["session", "reason"] },
};
const USAGE = {
  init: "verdict init --session ID [--reset]",
  "check add": "verdict check add --session ID --ac AC-01 --kind test|e2e|benchmark|expect|bundle-validate|manual [--file PATH]... [--note TEXT] -- ARGV...",
  "check remove": "verdict check remove --session ID --ac AC-01 --index N",
  run: "verdict run --session ID [--task ID] [--ac AC-01] [--expect-fail] [--cwd DIR]",
  status: "verdict status --session ID",
  revise: "verdict revise --session ID --reason TEXT",
};

// ---- 読み取り API（凍結・task done・文書が使う） --------------------------------

export function verdictFile(session) {
  assertSession(session);
  return `work/verdict/${session}.json`;
}

/** verdict JSON を schema 検証付きで読む。無ければ null。壊れていれば例外。 */
export async function readVerdict(root, session) {
  const relative = verdictFile(session);
  const path = pathInside(root, relative, "verdict");
  if (!(await exists(path))) return null;
  let verdict;
  try { verdict = JSON.parse(await readFile(path, "utf8")); }
  catch { throw new Error(`審判の記録を読めません: ${relative}`); }
  const errors = validateSchema(await readJson(join(root, "harness/schemas/verdict.schema.json")), verdict);
  if (errors.length) throw new Error(`審判の記録が schema に合いません: ${relative}: ${errors.slice(0, 3).join("; ")}`);
  return verdict;
}

/** 検査が manual だけの項目（機械では pass にならない）。 */
export function manualOnly(item) {
  return item.checks.length > 0 && item.checks.every((check) => check.kind === "manual");
}

/** result が本線の外（`verdict run --cwd` で root 以外のフォルダー）で出たものか。`cwd` を持つ result は本線で未確認。 */
export function outsideMainline(result) {
  return typeof result?.cwd === "string";
}

/**
 * AC の集合に対し、対応する項目が全部 pass か（manual だけの項目は除く）。
 * 本線の外で出た pass（result.cwd あり）は pass と数えず notPassed に入れる（done・依存の根拠にしない）。
 */
export function verdictAcStatus(verdict, acIds) {
  const ids = [...new Set(acIds)];
  const items = verdict?.items ?? [];
  const missing = ids.filter((id) => !items.some((item) => item.ac === id));
  const notPassed = items.filter((item) => ids.includes(item.ac) && !manualOnly(item) && (item.result?.status !== "pass" || outsideMainline(item.result))).map((item) => item.ac);
  return { ok: !missing.length && !notPassed.length, missing, notPassed };
}

/**
 * task 単位の審判の digest。受領証 v2 が審判の記録のキー（work/verdict/<S>.json）に `task-verdict:<digest>` として結ぶ。
 * 入れるもの: session・requirement・requirementSha256 と、acIds の AC ごとの task・checks（acChecksSha256 と同じ正規化）・result 全部
 * （status・at・cwd・各検査の index・kind・exitCode・durationMs・outputSha256・log・error）。記録に無い AC は「無い」の印。
 * 入れないもの: 他の AC・updatedAt・createdAt・baseline・hints・testSpecs・benchmarks（他の task の verdict run や整形で変わらないように）。
 * 欄の順は明示して組み直すので、記録の欄の順・空白に依らない。
 */
export function taskVerdictDigest(verdict, acIds) {
  const items = Array.isArray(verdict?.items) ? verdict.items : [];
  const acs = [...new Set(acIds)].sort().map((ac) => {
    const item = items.find((entry) => entry.ac === ac);
    if (!item) return { ac, missing: true };
    return { ac, task: item.task ?? null, checks: canonicalItem(item).checks, result: canonicalResult(item.result) };
  });
  return sha256(JSON.stringify({ kind: "task-verdict", session: verdict?.session, requirement: verdict?.requirement, requirementSha256: verdict?.requirementSha256, acs }));
}

function canonicalResult(result) {
  if (!isPlainObject(result)) return null;
  const checks = Array.isArray(result.checks) ? result.checks : [];
  return {
    status: result.status,
    at: result.at,
    ...(result.cwd !== undefined ? { cwd: result.cwd } : {}),
    checks: checks.map((check) => ({ index: check.index, kind: check.kind, exitCode: check.exitCode, durationMs: check.durationMs, outputSha256: check.outputSha256, log: check.log, ...(check.error !== undefined ? { error: check.error } : {}) })),
  };
}

/** AC の集合のうち、result が本線の外で出た pass のもの（理由文で「本線で未確認」と示すため）。 */
export function verdictOutsideMainline(verdict, acIds) {
  const ids = [...new Set(acIds)];
  return (verdict?.items ?? []).filter((item) => ids.includes(item.ac) && item.result?.status === "pass" && outsideMainline(item.result)).map((item) => ({ ac: item.ac, cwd: item.result.cwd }));
}

/** 凍結・固定の対象: 要件、要件のまとまりに結ぶ要求の文書（任意の欄 requirementDocuments。旧い記録には無い）、テスト仕様、ベンチマーク（任意の欄 benchmarks。旧い記録には無い）、全 checks[].files（check add で argv 中の案件内ファイルも files に加えてある）。重複なし。 */
export function verdictArtifacts(verdict) {
  const paths = [verdict.requirement, ...(verdict.requirementDocuments ?? []), ...verdict.testSpecs, ...(verdict.benchmarks ?? [])];
  for (const item of verdict.items) for (const check of item.checks) paths.push(...check.files);
  return [...new Set(paths.filter((path) => typeof path === "string" && path))];
}

function canonicalItem(item) {
  return {
    ac: item.ac,
    checks: item.checks.map((check) => ({ kind: check.kind, argv: [...check.argv], files: [...check.files], ...(check.note !== undefined ? { note: check.note } : {}) })),
  };
}

/** items[].checks の正規化 JSON の sha256。baseline と承認が「今の検査集合」を比べるのに使う。 */
export function checksSha256(verdict) {
  return sha256(JSON.stringify(verdict.items.map(canonicalItem)));
}

/** AC 1 件の checks の正規化 JSON の sha256（checksSha256 と同じ正規化を AC 1 件に適用）。baseline の AC ごとの記録が使う。 */
export function acChecksSha256(item) {
  return sha256(JSON.stringify(canonicalItem(item)));
}

/** AC の全 checks の files（重複なし・並べ替え済み）。 */
function acFiles(item) {
  return [...new Set(item.checks.flatMap((check) => check.files))].sort();
}

/**
 * baseline の AC ごとの記録: その AC の checks の sha256 と、全 checks の files の今の中身の sha256。
 * 検査ファイルが無い・空なら例外（記録できない検査は fail の確認にならない）。
 */
export async function baselineRecord(root, item, at = timestamp()) {
  const files = {};
  for (const path of acFiles(item)) {
    try { files[path] = await fileHash(root, path); }
    catch { throw new Error(`検査ファイルを読めません: ${path}（${item.ac}）。ファイルを置いてから verdict run --expect-fail をやり直してください。`); }
  }
  return { ac: item.ac, checksSha256: acChecksSha256(item), files, at };
}

/**
 * AC ごとの記録が今も有効か（計算で決め、欄としては持たない）。
 * valid: 今の checks の sha と記録が一致し、files の集合が記録のキーの集合と一致し、各ファイルの今の sha が記録と一致する。
 * それ以外は missing（記録が無い）/ checks-changed（検査を足した・外した）/ files-changed（検査ファイルの集合か中身が変わった）。
 */
export async function baselineRecordState(root, item, record) {
  if (!isPlainObject(record) || record.ac !== item.ac) return "missing";
  if (record.checksSha256 !== acChecksSha256(item)) return "checks-changed";
  const paths = acFiles(item);
  const keys = Object.keys(isPlainObject(record.files) ? record.files : {}).sort();
  if (paths.length !== keys.length || paths.some((path, index) => path !== keys[index])) return "files-changed";
  for (const path of paths) {
    let current = null;
    try { current = await fileHash(root, path); } catch { current = null; }
    if (current !== record.files[path]) return "files-changed";
  }
  return "valid";
}

/** 機械で確かめる AC（manual だけでない AC）ごとの記録の状態。baseline に items が無い（旧い形）なら全部 missing。 */
async function baselineRecordStates(root, verdict) {
  const records = Array.isArray(verdict.baseline?.items) ? verdict.baseline.items : [];
  const states = [];
  for (const item of verdict.items) {
    if (manualOnly(item)) continue;
    const record = records.find((entry) => entry.ac === item.ac);
    states.push({ ac: item.ac, state: await baselineRecordState(root, item, record), record });
  }
  return states;
}

const RECORD_STATE_LABEL = Object.freeze({ missing: "記録なし", "checks-changed": "検査が変わった", "files-changed": "検査ファイルが変わった" });

export function approvalFile(session) {
  assertSession(session);
  return `work/approvals/${session}/${GATE}.json`;
}

/** 承認済みの verdict-contract の受領証。無い・approved でない時は null。 */
export async function approvedVerdictContract(root, session) {
  const path = pathInside(root, approvalFile(session), "approval");
  if (!(await exists(path))) return null;
  let receipt;
  try { receipt = JSON.parse(await readFile(path, "utf8")); }
  catch { throw new Error(`承認の記録を読めません: ${approvalFile(session)}`); }
  if (!isPlainObject(receipt)) throw new Error(`承認の記録を読めません（JSON オブジェクトではありません）: ${approvalFile(session)}`);
  return receipt.decision === "approved" && receipt.gate === GATE ? receipt : null;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 承認で固定したファイルのうち、承認後に変わった・無くなったものの一覧（案件内の相対 path）。承認が無い・revoked なら []。
 * verdict JSON 自身は除く（`result` を `verdict run` が書き換えるので）。hook を通らない経路（他のツール・別の clone）で変わった場合の再検証に使う。
 */
export async function contractDrift(root, session) {
  const receipt = await approvedVerdictContract(root, session);
  if (!receipt) return [];
  const self = verdictFile(session);
  const drift = [];
  for (const [path, expected] of Object.entries(isPlainObject(receipt.artifactHashes) ? receipt.artifactHashes : {})) {
    if (path === self) continue;
    let current = null;
    try { current = await fileHash(root, path); } catch { current = null; }
    if (current !== expected) drift.push(path);
  }
  return drift;
}

function driftMessage(drift) {
  return `承認で固定したファイルが変わっています: ${drift.join(", ")}。verdict revise で承認を取り直してください。`;
}

/**
 * 形 3 の要件の承認（product-intent の受領証の requirementScopes）が固定した共有の正本の取り出しが、今と違うか。
 * 違えば { state: 'needs-review', changed, added, removed, needsReview, unrecorded, unitDocument, message }、同じか固定が無ければ null。
 * changed・added・removed は共有の正本の行とまとまりの文書の行（受領証の unitRows がある時）の両方、unitDocument はそのうちまとまりの文書の行。
 * needsReview は変わった ID の下流（変わった ID 自身は除く）、unrecorded は変わった ID のうち変更の記録の「触れる ID」に無い物。
 * requirements-approval.mjs は表示の道具（読み込みの時に HTML の雛形を読む）を読むので、受領証に requirementScopes がある時だけ
 * 関数の中で読む（このモジュールは hook から静的に読まれる）。
 */
export async function requirementScopeReview(root, session) {
  assertSession(session);
  const receiptPath = pathInside(root, `work/approvals/${session}/product-intent.json`, "approval");
  let receipt = null;
  // 受領証が無い（形 2 の依頼・承認の前）時は止めない。在るのに読めない時は、approvalScopeStatus と同じく要確認で止める。
  try { receipt = JSON.parse(await readFile(receiptPath, "utf8")); }
  catch (error) {
    if (error?.code === "ENOENT") return null;
    const relative = `work/approvals/${session}/product-intent.json`;
    return {
      state: "needs-review", changed: [], added: [], removed: [], needsReview: [], unrecorded: [], unitDocument: { changed: [], added: [], removed: [] },
      message: `要件の承認の受領証（${relative}）が読めないため、承認した要件の範囲を確かめられません。受領証を git で戻すか、要件の承認を取り直してください（node tools/harness.mjs intake approve --id <依頼の ID> を人の承認の言葉で）。`,
    };
  }
  if (!isPlainObject(receipt) || !Array.isArray(receipt.requirementScopes) || !receipt.requirementScopes.length) return null;
  const { approvalScopeStatus } = await import("./requirements-approval.mjs");
  const status = await approvalScopeStatus(root, session);
  if (status.state !== "needs-review") return null;
  const ids = [...new Set([...status.changed, ...status.added, ...status.removed])];
  const needsReview = status.needsReview ?? [], unrecorded = status.unrecorded ?? [];
  const unitDocument = status.unitDocument ?? { changed: [], added: [], removed: [] };
  const documentIds = [...new Set([...unitDocument.changed, ...unitDocument.added, ...unitDocument.removed])];
  const fromDocument = documentIds.length ? `（そのうちまとまりの文書の行: ${documentIds.join("、")}）` : "";
  // 製品全体の決まりの行（承認の時に人が頁で見ていない行）の差は、共有の正本の行の差と言い分ける。
  const product = status.product ?? { changed: [], removed: [] };
  const productIds = [...new Set([...product.changed, ...product.removed])];
  const productLabel = "製品全体の決まり（非機能の値、範囲の作る・作らない、目標と測り方、利用者、背景と目的、要求に結ばない全体の業務の決まり）";
  // 重い観点の非機能の行は、足しただけでも変わった行に数える（承認した値を打ち消しうる）。足された行だと言い分ける。
  const heavyIds = [...new Set((status.units ?? []).flatMap((unit) => Object.keys(unit.product?.heavy ?? {})))];
  const fromHeavy = heavyIds.length ? `。そのうち ${heavyIds.join("、")} は、承認の後に足された重い観点（権限・費用など）の非機能の行で、足しただけでも確かめます` : "";
  const fromProduct = productIds.length ? `（そのうち${productLabel}の行: ${productIds.join("、")}${fromHeavy}）` : "";
  const onlyProduct = productIds.length === ids.length;
  const productWhat = productIds.every((id) => heavyIds.includes(id)) ? `${productLabel}に、承認の後に重い観点の非機能の行が足された` : `${productLabel}が、承認の後に変わったか消えたか、重い観点の非機能の行が足された`;
  const what = !productIds.length ? "共有の正本の行だけが変わったので"
    : heavyIds.length ? (onlyProduct ? `${productWhat}ので` : `${productWhat}うえ、共有の正本の行も変わったので`)
      : onlyProduct ? `${productLabel}が、承認の後に変わったか消えたので` : `${productLabel}と、共有の正本の行が変わったので`;
  const downstream = needsReview.length ? ` 下流の要確認: ${needsReview.join("、")}。` : "";
  const missingRecord = unrecorded.length ? ` 変更の記録に触れた ID が書かれていません: ${unrecorded.join("、")}（docs/product/requirements/変更/ の記録の「触れる ID」の表に書いてください）。` : "";
  // まとまりの文書の行の差か読めない時は作るものの決定の取り直し、共有の正本の行だけの差なら承認した範囲の確かめを案内する。
  const next = documentIds.length || status.error || !ids.length
    ? "変わった行を人に見せ、要件の承認を取り直してください（node tools/harness.mjs intake approve --id <依頼の ID> を人の承認の言葉で）。"
    : `${what}、差の行を人に見せて承認した範囲を確かめてください（node tools/harness.mjs approval page --session ${session} --gate requirement-scope --write で頁を作って人に見せ、人の承認の言葉で approval create --session ${session} --gate requirement-scope --via chat）。`;
  const message = `承認した要件の範囲が変わっています: ${ids.length ? ids.join("、") : (status.error ?? "取り出しの指紋が違う")}${fromDocument}${fromProduct}。${downstream}${missingRecord}${next}`;
  return { state: status.state, changed: status.changed, added: status.added, removed: status.removed, needsReview, unrecorded, unitDocument, message };
}

/** `files` が必須の種類なのに空の検査。--expect-fail と承認はこれがあれば通さない（何も凍結されない検査を防ぐ）。 */
function checksWithoutFiles(verdict) {
  const problems = [];
  for (const item of verdict.items) for (const check of item.checks) {
    if (FILE_REQUIRED_KINDS.includes(check.kind) && !check.files.length) problems.push(`検査 ${item.ac} の ${check.kind} に検査ファイルがありません。--file で明示してください`);
  }
  return problems;
}

// hook（凍結）が読むファイルの上限。hook の 10 秒の中で承認 JSON と verdict JSON を数件読むだけに留める。
const FROZEN_READ_LIMIT = 1024 * 1024;

/**
 * hook の凍結用（読むだけ、lock を取らない）: work/approvals/<session>/verdict-contract.json のうち decision: approved のものを全部走査し、
 * 各 verdict JSON の凍結対象（verdictArtifacts）を集める。hook は会話の session を特定できないので session で絞らない。
 * 返り値: { paths: 凍結する案件内の相対 path（重複なし）, unreadable: 承認はあるが verdict JSON が無い・読めない・schema に合わない（承認 JSON 自体が読めない時も含む）session }。
 * 例外を外に出さない（読めないものは unreadable に入れ、呼び出し側が fail-closed にする）。
 */
export async function frozenVerdictArtifacts(root) {
  const paths = new Set(), unreadable = [];
  let entries;
  try { entries = await readdir(join(root, "work/approvals"), { withFileTypes: true }); }
  catch { return { paths: [], unreadable }; }
  const readable = async (path) => (await exists(path)) && (await stat(path)).size <= FROZEN_READ_LIMIT;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const session = entry.name;
    const approval = join(root, "work/approvals", session, `${GATE}.json`);
    let receipt;
    try {
      if (!(await exists(approval))) continue;
      if (!(await readable(approval))) throw new Error("too large");
      receipt = JSON.parse(await readFile(approval, "utf8"));
      if (!isPlainObject(receipt)) throw new Error("not an object");
    } catch { unreadable.push(session); continue; }
    if (receipt.decision !== "approved" || receipt.gate !== GATE) continue;
    try {
      const verdictPath = pathInside(root, verdictFile(session), "verdict");
      const verdict = (await readable(verdictPath)) ? await readVerdict(root, session) : null;
      if (!verdict) throw new Error("unreadable");
      for (const path of verdictArtifacts(verdict)) paths.add(path);
    } catch { unreadable.push(session); }
  }
  const kept = [];
  for (const path of paths) if (!(await sharedRequirementDocument(root, path))) kept.push(path);
  return { paths: kept, unreadable };
}

// 審判の承認の後でも凍結しない、形 3 の要件の正本: docs/product/requirements/ の下の 表示/（道具が作る物）と、
// front matter が doc_format: 3 で part が まとまり でも 1 件 1 文書（要求 など）でもない共有の正本。共有の正本は、まとまりの要件の承認が固定した取り出しの
// 変化を、次の工程（verdict init・run・承認・status）の前で止める（requirementScopeReview）。まとまりの文書と形 2 の文書は凍結のまま。
// 読めない・大きすぎるファイルは凍結のままにする。
const REQUIREMENT_SET_PREFIX = "docs/product/requirements/";
async function sharedRequirementDocument(root, path) {
  const normalized = String(path).replaceAll("\\", "/");
  if (!normalized.toLowerCase().startsWith(REQUIREMENT_SET_PREFIX)) return false;
  const rest = normalized.slice(REQUIREMENT_SET_PREFIX.length);
  if (rest.startsWith(`${VIEW_DIRECTORY}/`)) return true;
  if (!/\.md$/i.test(rest)) return false;
  try {
    const full = pathInside(root, normalized);
    if ((await stat(full)).size > FROZEN_READ_LIMIT) return false;
    const text = await readFile(full, "utf8");
    // 1 件 1 文書（要求の文書など）は、まとまりの文書と同じく凍結のまま（共有の正本に数えない）。
    const part = frontMatterValue(text, "part");
    return documentFormat(text) === 3 && part !== UNIT_PART && !idDocumentKind(part);
  } catch { return false; }
}

/**
 * 承認（approval create --gate verdict-contract）の前提を確かめ、固定する sha256 を返す。
 * 要求: verdict が schema に合う、要件が今と一致、項目が 1 件以上、全項目に検査が 1 つ以上、baseline が今の検査集合と一致、
 * 機械の全 AC に有効な AC ごとの記録がある（検査ファイルの中身も baseline の時と同じ）。
 */
export async function validateVerdictContract(root, session) {
  const verdict = await readVerdict(root, session);
  const path = verdictFile(session);
  if (!verdict) throw new Error(`審判の記録がありません: ${path}。先に verdict init を実行してください。`);
  if (verdict.session !== session) throw new Error("審判の記録の session が一致しません。");
  const current = await requirementHash(root, verdict.requirement);
  if (current.sha256 !== verdict.requirementSha256) throw new Error(`要件が審判の作成後に変わっています。${RESET_HINT}`);
  const review = await requirementScopeReview(root, session);
  if (review) throw new Error(review.message);
  if (!verdict.items.length) throw new Error("審判に項目がありません。");
  const empty = verdict.items.filter((item) => !item.checks.length).map((item) => item.ac);
  if (empty.length) throw new Error(`検査の無い項目があります: ${empty.join(", ")}。verdict check add で検査を登録してください。`);
  const withoutFiles = checksWithoutFiles(verdict);
  if (withoutFiles.length) throw new Error(withoutFiles.join("; "));
  if (!verdict.baseline || verdict.baseline.allFailed !== true) throw new Error("全件 fail の確認（verdict run --expect-fail）がありません。");
  if (verdict.baseline.checksSha256 !== checksSha256(verdict)) throw new Error("全件 fail の確認の後に検査集合が変わっています。verdict run --expect-fail をやり直してください。");
  // AC ごとの記録: 機械の全 AC に有効な記録を要求する。baseline の後に検査ファイルの中身を変えた場合もここで拒否する。
  if (!Array.isArray(verdict.baseline.items)) throw new Error("AC ごとの全件 fail の確認がありません（旧い形の baseline）。verdict run --expect-fail をやり直してください。");
  const invalid = (await baselineRecordStates(root, verdict)).filter((entry) => entry.state !== "valid");
  if (invalid.length) throw new Error(`全件 fail の確認の後に検査または検査ファイルが変わっています: ${invalid.map((entry) => `${entry.ac}（${RECORD_STATE_LABEL[entry.state]}）`).join(", ")}。verdict run --expect-fail をやり直してください。`);
  const artifactHashes = { [path]: await fileHash(root, path) };
  for (const artifact of verdictArtifacts(verdict)) artifactHashes[artifact] = await fileHash(root, artifact);
  return { verdict, path, artifactHashes };
}

// ---- コマンド ------------------------------------------------------------------

/** 引数の失敗・読取の失敗は例外（呼び出し側で終了コード 2）。 */
export async function runVerdictCommand(root, subcommand, rest = []) {
  const [action, args] = subcommand === "check" ? [`check ${rest[0] ?? ""}`, rest.slice(1)] : [subcommand, rest];
  if (!OPTIONS[action]) throw new Error(`verdict init|check add|check remove|run|status|revise のどれかを指定してください。`);
  const { options, argv } = parseArguments(action, args);
  if (action === "init") return report(await initVerdict(root, options));
  if (action === "check add") return report(await addCheck(root, options, argv));
  if (action === "check remove") return report(await removeCheck(root, options));
  if (action === "run") { const result = await runVerdict(root, options); return report(result.report, result.exitCode); }
  if (action === "status") return report(await verdictStatus(root, options.session));
  return report(await reviseVerdict(root, options));
}

/**
 * 記録しない verdict run（drive の worktree の審判と回帰）。引数は `verdict run` と同じ（--expect-fail は拒否）。
 * 審判の記録（work/verdict/<S>.json）を書かずに、CLI と同じ形の { report, text, exitCode } を返す。検査のログは書く。
 * 受領証（review-context・seal・done）は審判の記録全体の sha256 を結ぶので、merge から done の間に記録を書くのは本線の確認だけにするため。
 */
export async function runVerdictWithoutRecord(root, rest = []) {
  const { options } = parseArguments("run", rest);
  const result = await runVerdict(root, options, { record: false });
  return report(result.report, result.exitCode);
}

function report(value, exitCode = 0) { return { report: value, text: JSON.stringify(value, null, 2), exitCode }; }

function parseArguments(action, args) {
  const dash = args.indexOf("--");
  const before = dash < 0 ? args : args.slice(0, dash);
  const argv = dash < 0 ? [] : args.slice(dash + 1);
  const options = parseOptions(before);
  const spec = OPTIONS[action], usage = `使い方: ${USAGE[action]}`;
  if (options._.length) throw new Error(`${usage}（余分な引数: ${options._.join(" ")}）`);
  for (const key of Object.keys(options)) if (key !== "_" && !spec.allowed.includes(key)) throw new Error(`${usage}（--${key.replaceAll("_", "-")} は使えません）`);
  for (const key of spec.required) if (options[key] === undefined || options[key] === true || options[key] === "") throw new Error(usage);
  if (argv.length && action !== "check add") throw new Error(`${usage}（-- 以降の引数は check add だけが受け取ります）`);
  for (const key of ["session", "ac", "kind", "task", "index", "reason", "note", "cwd"]) if (Array.isArray(options[key])) throw new Error(`--${key} は 1 つだけ指定してください。`);
  if (options.reset !== undefined && options.reset !== true) throw new Error("--reset は値を取りません。");
  assertSession(options.session);
  return { options, argv };
}

function assertSession(session) {
  if (typeof session !== "string" || !SESSION_ID.test(session)) throw new Error(`session の形式が不正です: ${session}`);
}

async function requirementHash(root, relative) {
  const bytes = await readFile(pathInside(root, relative, "requirement"));
  return { text: bytes.toString("utf8"), sha256: sha256(bytes) };
}

async function readSessionFields(root, session) {
  const path = pathInside(root, `work/sessions/${session}.md`, "session");
  if (!(await exists(path))) throw new Error(`作業記録がありません: work/sessions/${session}.md`);
  const fields = parseFrontmatter(await readFile(path, "utf8"));
  if (fields.id !== session) throw new Error("作業記録の id が一致しません。");
  return { path, fields };
}

async function loadVerdictOrFail(root, session) {
  const verdict = await readVerdict(root, session);
  if (!verdict) throw new Error(`審判の記録がありません: ${verdictFile(session)}。先に verdict init を実行してください。`);
  return verdict;
}

async function assertNotApproved(root, session) {
  if (await approvedVerdictContract(root, session)) throw new Error("承認済みの審判です。変えるなら verdict revise で人の承認を取り直してください。");
}

/** 案件内の相対 path に正規化する。案件の外・絶対 path・.. は拒否。 */
function insideRelative(root, value, label) {
  const text = String(value ?? "").trim().replaceAll("\\", "/");
  if (!text || text.includes("\0")) throw new Error(`${label} が空です。`);
  const resolved = pathInside(root, text, label);
  const relative = repoRelative(root, resolved);
  if (!relative || relative === "." || relative.startsWith("../")) throw new Error(`${label} must stay inside the repository: ${value}`);
  return posix.normalize(relative);
}

/** 存在するファイルの相対 path を、ディスク上の実際の表記（Windows の大文字小文字）に正規化する。実体が案件の外なら元の表記のまま。 */
function actualCase(root, relative) {
  try {
    const real = repoRelative(realpathSync.native(root), realpathSync.native(join(root, relative)));
    return real && real !== "." && !real.startsWith("../") ? posix.normalize(real) : relative;
  } catch { return relative; }
}

/** argv の要素が「案件内のファイルの path の形」か。オプション（- 始まり）、URL、数値、glob、`/` も既知の拡張子も無い語は path と見なさない。 */
function looksLikeProjectFile(token) {
  if (typeof token !== "string" || !token || token.startsWith("-") || /^[a-z]+:\/\//i.test(token) || /^\d+(?:\.\d+)?$/.test(token) || /[*?{}\0]/.test(token)) return false;
  return /[\\/]/.test(token) || FILE_EXTENSIONS.test(token);
}

/** argv の要素が案件内に存在するファイルなら相対 path、無ければ null。path の形をしているのに存在しなければ "missing"。案件の外・読めない時は null。 */
async function fileInside(root, token) {
  if (!looksLikeProjectFile(token)) return null;
  let relative;
  try { relative = insideRelative(root, token, "argv"); } catch { return null; }
  try { return (await lstat(pathInside(root, relative))).isFile() ? actualCase(root, relative) : null; }
  catch (error) { return error?.code === "ENOENT" ? "missing" : null; }
}

function findItem(verdict, ac) {
  const item = verdict.items.find((entry) => entry.ac === ac);
  if (!item) throw new Error(`審判に無い受入条件です: ${ac}（${verdict.items.map((entry) => entry.ac).join(", ")}）`);
  return item;
}

/**
 * 審判の記録を lock の中で書く。expectChecks があれば、lock の中で読み直した今の記録の checksSha256 が読んだ時と同じことを確かめる（違えば拒否）。
 * apply があれば、読み直した今の記録に apply(current) で変更だけを当てて書く（verdict run。検査の間に別の書き手が書いた他の AC の result・baseline を消さない）。
 */
async function saveVerdict(root, verdict, { expectChecks, apply } = {}) {
  const path = pathInside(root, verdictFile(verdict.session), "verdict");
  return withWaitingLock(path, async () => {
    let next = verdict;
    if (expectChecks !== undefined || apply) {
      const current = await readVerdict(root, verdict.session);
      if (!current || (expectChecks !== undefined && checksSha256(current) !== expectChecks)) throw new Error("検査の実行中に審判の記録が変わりました。verdict run をやり直してください。");
      if (apply) next = apply(current) ?? current;
    }
    next.updatedAt = timestamp();
    await writeJson(path, next);
    return next;
  }, { label: "審判の記録" });
}

// init: accepted 要件の AC 一覧・テスト仕様・task から、全 AC が result: null・checks: [] の雛形を書く。
// --reset: 既存の記録を今の要件で作り直す（承認済みなら拒否）。今も存在する AC の checks は引き継ぎ、無くなった AC は捨て、新しい AC は checks: []。result は null に戻す。
// baseline は残し、無くなった AC の記録だけ捨てる（次の --expect-fail が変わっていない AC を引き継ぐ）。
async function initVerdict(root, options) {
  const session = options.session;
  const reset = options.reset === true;
  const relative = verdictFile(session);
  const path = pathInside(root, relative, "verdict");
  let previous = null;
  if (await exists(path)) {
    if (!reset) throw new Error(`既に審判の記録があります: ${relative}。${RESET_HINT}`);
    if (await approvedVerdictContract(root, session)) throw new Error("承認済みの審判は作り直せません。先に verdict revise で人の承認を取り消してください。");
    previous = await readVerdict(root, session);
  }
  const { fields } = await readSessionFields(root, session);
  if (!fields.requirement || fields.requirement === "unassigned") throw new Error("作業記録に requirement がありません。");
  const review = await requirementScopeReview(root, session);
  if (review) throw new Error(review.message);
  const requirement = insideRelative(root, fields.requirement, "requirement");
  const { text, sha256: requirementSha256 } = await requirementHash(root, requirement);
  if (parseFrontmatter(text).status !== "accepted") throw new Error(`要件が accepted ではありません: ${requirement}`);
  let definitions, requirementDocuments;
  try { ({ definitions, documents: requirementDocuments } = await readRequirementAcceptance(root, requirement, { text })); }
  catch (error) { throw new Error(`要件の受入条件を読めません: ${error.message}`); }
  if (!definitions.length) throw new Error("要件に受入条件がありません。");
  const specs = await relatedTestSpecs(root, requirement, text);
  const benchmarks = await relatedBenchmarks(root, requirement);
  const tasks = (await taskRecords(root)).filter((task) => task.session === session);
  const items = definitions.map(({ id }) => {
    const task = tasks.find((candidate) => (candidate.done_when.match(AC_PATTERN) || []).includes(id));
    const carried = previous?.items.find((item) => item.ac === id);
    return { ac: id, task: task ? task.id : null, checks: carried ? structuredClone(carried.checks) : [], result: null };
  });
  const dropped = previous ? previous.items.map((item) => item.ac).filter((ac) => !definitions.some((definition) => definition.id === ac)) : [];
  const hints = [];
  for (const spec of specs) for (const testCase of spec.cases) {
    for (const ac of testCase.acceptance) {
      if (!definitions.some((definition) => definition.id === ac) || !testCase.automationPaths.length) continue;
      const hint = hints.find((entry) => entry.ac === ac && entry.source === spec.path) ?? (hints.push({ ac, files: [], source: spec.path }), hints.at(-1));
      for (const file of testCase.automationPaths) if (!hint.files.includes(file)) hint.files.push(file);
    }
  }
  const now = timestamp();
  // baseline は消さない。無くなった AC の記録だけ捨てる。全体の checksSha256 は今と合わなくなれば承認が通らず、--expect-fail のやり直しが要る。
  const baseline = previous?.baseline ? { ...structuredClone(previous.baseline), ...(Array.isArray(previous.baseline.items) ? { items: previous.baseline.items.filter((record) => definitions.some((definition) => definition.id === record.ac)) } : {}) } : null;
  const verdict = { schemaVersion: 1, session, requirement, requirementSha256, ...(requirementDocuments.length ? { requirementDocuments } : {}), testSpecs: specs.map((spec) => spec.path), benchmarks, hints, items, baseline, createdAt: previous?.createdAt ?? now, updatedAt: now };
  const errors = validateSchema(await readJson(join(root, "harness/schemas/verdict.schema.json")), verdict);
  if (errors.length) throw new Error(`審判の雛形が schema に合いません: ${errors.slice(0, 3).join("; ")}`);
  await withWaitingLock(path, async () => {
    if (!previous && await exists(path)) throw new Error(`既に審判の記録があります: ${relative}`);
    if (previous && await approvedVerdictContract(root, session)) throw new Error("承認済みの審判は作り直せません。先に verdict revise で人の承認を取り消してください。");
    await writeJson(path, verdict);
  }, { label: "審判の記録" });
  const summary = { status: previous ? "reset" : "created", path: relative, items: items.length, testSpecs: verdict.testSpecs, benchmarks: verdict.benchmarks, hints };
  if (previous) Object.assign(summary, { carried: items.filter((item) => item.checks.length).map((item) => item.ac), dropped, next: "検査を見直し、verdict run --expect-fail から承認をやり直してください。" });
  return summary;
}

// この要件のテスト仕様（docs/product/tests/*.md。パスの順）。
// - frontmatter の requirement がこの要件を指す物（形 2 の機能ごとの仕様書と、旧い形 3 の依頼ごとの仕様書）
// - 要件が形 3 のまとまりの文書なら、そのまとまりに属する要求の要求ごとのテスト仕様（REQ-NN-<題>-テスト仕様.md。ファイル名の ID の
//   要求の文書の まとまり がこのまとまりの題の物）。別のまとまりの要求のテスト仕様は入れない。
async function relatedTestSpecs(root, requirement, requirementText) {
  const directory = pathInside(root, SPEC_DIRECTORY);
  if (!(await exists(directory))) return [];
  const specs = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.toLowerCase() === "readme.md") continue;
    const path = `${SPEC_DIRECTORY}/${entry.name}`;
    const text = await readFile(join(directory, entry.name), "utf8");
    const declared = parseFrontmatter(text).requirement;
    if (!declared || declared.replace(/^\.\//, "").replaceAll("\\", "/") !== requirement) continue;
    specs.push(parseTestSpec(text, path));
  }
  for (const spec of await unitRequirementSpecs(root, requirement, requirementText)) if (!specs.some((entry) => entry.path === spec.path)) specs.push(spec);
  return specs.sort((a, b) => a.path.localeCompare(b.path, "en"));
}

// 形 3 のまとまりの文書に属する要求ごとのテスト仕様（読んだ仕様書）。まとまりの文書でなければ空。
// 要件の正本の組を読めなければ止める（読めないまま凍結の対象を減らさない）。表示の道具は hook から読まないよう、関数の中で読む。
async function unitRequirementSpecs(root, requirement, text) {
  if (documentFormat(text) !== 3 || frontMatterValue(text, "part") !== UNIT_PART) return [];
  const { parseRequirementSet, readRequirementSources } = await import("./requirements-model.mjs");
  const { readDesignSources, unitRequirementTestSpecs } = await import("./design-documents.mjs");
  const setDirectory = posix.dirname(requirement);
  let model, testSpecs;
  try {
    model = parseRequirementSet(await readRequirementSources(pathInside(root, setDirectory, "requirement")));
    ({ testSpecs } = await readDesignSources(root));
  } catch (error) { throw new Error(`要件の正本の組（${setDirectory}）か要求ごとのテスト仕様を読めません: ${error.message}`); }
  const unit = model.units.find((entry) => entry.path !== null && `${setDirectory}/${entry.path}` === requirement);
  if (!unit) return [];
  const byPath = new Map(testSpecs.map((source) => [source.path, source]));
  return unitRequirementTestSpecs(model, unit.name, testSpecs).map(({ path }) => parseTestSpec(byPath.get(path).text, path));
}

// frontmatter の requirement がこの要件を指すベンチマーク（docs/product/requirements/*-ベンチマーク.md）。テスト仕様と同じ規則。
// path だけを返す。表の中身は審判の benchmark run が見るので、ここでは読まない。
async function relatedBenchmarks(root, requirement) {
  const directory = pathInside(root, BENCHMARK_DIRECTORY);
  if (!(await exists(directory))) return [];
  const paths = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (!entry.isFile() || !entry.name.endsWith(BENCHMARK_SUFFIX)) continue;
    const path = `${BENCHMARK_DIRECTORY}/${entry.name}`;
    if (path === requirement) continue;
    const declared = parseFrontmatter(await readFile(join(directory, entry.name), "utf8")).requirement;
    if (!declared || declared.replace(/^\.\//, "").replaceAll("\\", "/") !== requirement) continue;
    paths.push(path);
  }
  return paths;
}

// check add: 検査を 1 つ登録する。承認済みなら拒否。
async function addCheck(root, options, argv) {
  const session = options.session;
  await assertNotApproved(root, session);
  const verdict = await loadVerdictOrFail(root, session);
  const item = findItem(verdict, options.ac);
  if (!CHECK_KINDS.includes(options.kind)) throw new Error(`--kind は ${CHECK_KINDS.join(" | ")} のどれかです: ${options.kind}`);
  const check = { kind: options.kind, argv: argv.map(String), files: [] };
  if (options.kind === "manual") {
    if (argv.length) throw new Error("manual の検査に argv は書けません。");
    if (!options.note || options.note === true) throw new Error("manual の検査には --note（人が何を確かめるか）が要ります。");
    check.note = cleanInline(options.note);
  } else {
    if (!argv.length) throw new Error("検査のコマンドを -- の後ろに書いてください（manual 以外は argv が 1 要素以上）。");
    if (options.note !== undefined) check.note = cleanInline(options.note);
  }
  for (const file of optionList(options.file)) {
    const relative = actualCase(root, insideRelative(root, file, "--file"));
    if (!check.files.includes(relative)) check.files.push(relative);
  }
  // argv 中の案件内ファイルは files に加える。path の形なのに存在しないものは拒否する（files に入らないファイルは凍結も承認の固定も受けないので、後から置いた検査が通ってしまう）。
  const missing = [];
  for (const token of argv) {
    const relative = await fileInside(root, token);
    if (relative === "missing") missing.push(token);
    else if (relative && !check.files.includes(relative)) check.files.push(relative);
  }
  if (missing.length) throw new Error(`検査ファイル ${missing.map((token) => `\`${token}\``).join(", ")} が無い。先にファイルを置いてから登録してください。`);
  item.checks.push(check);
  await saveVerdict(root, verdict);
  return { status: "added", ac: item.ac, index: item.checks.length - 1, check, checksSha256: checksSha256(verdict) };
}

// check remove: 検査を外す。承認済みなら拒否。
async function removeCheck(root, options) {
  const session = options.session;
  await assertNotApproved(root, session);
  const verdict = await loadVerdictOrFail(root, session);
  const item = findItem(verdict, options.ac);
  const index = Number(options.index);
  if (!Number.isInteger(index) || index < 0 || index >= item.checks.length) throw new Error(`--index は 0〜${Math.max(0, item.checks.length - 1)} の整数です: ${options.index}`);
  const [removed] = item.checks.splice(index, 1);
  await saveVerdict(root, verdict);
  return { status: "removed", ac: item.ac, index, check: removed, checksSha256: checksSha256(verdict) };
}

async function processTimeoutMs(root) {
  const configPath = join(root, "harness.config.json");
  let minutes = 30;
  if (await exists(configPath)) { try { minutes = Number((await readJson(configPath)).loop?.maxProcessMinutes) || 30; } catch { minutes = 30; } }
  return Math.max(1, minutes) * 60_000;
}

/**
 * run: 対象の項目の検査を順に起動し result を書く。合否は終了コードだけ。
 * 書き戻しは走らせた AC の result だけ（--expect-fail の時は baseline も）。lock の中で読み直した記録に当てるので、
 * 検査の間に別の書き手が書いた他の AC の result・baseline・hints は残る。
 * record: false（drive の worktree の審判。CLI からは選べない）は記録を書かずに report だけ返す。検査のログ（work/evidence/verdict/）は書く。
 * stale・drift の終了 2 は record に関わらず検査の前に返る。
 */
export async function runVerdict(root, options, { record = true } = {}) {
  const session = options.session;
  const expectFail = options.expect_fail === true;
  if (options.expect_fail !== undefined && options.expect_fail !== true) throw new Error("--expect-fail は値を取りません。");
  // baseline は記録に書くことが目的なので、記録しない run では行わない。
  if (expectFail && !record) throw new Error("--expect-fail は記録しない run では行えません。");
  if (expectFail && (options.task || options.ac)) throw new Error("--expect-fail は全項目に対して行います。--task / --ac と一緒には使えません。");
  // baseline（全件 fail の確認）は承認の前提なので、本線（root）の今の状態で行う。--cwd とは併用させない。
  if (expectFail && options.cwd !== undefined) throw new Error("--expect-fail は root で行います。--cwd と一緒には使えません。");
  const cwd = await checkCwd(root, options.cwd);
  const verdict = await loadVerdictOrFail(root, session);
  const current = await requirementHash(root, verdict.requirement);
  if (current.sha256 !== verdict.requirementSha256) {
    return { exitCode: 2, report: { status: "stale", session, reason: `要件が審判の作成後に変わっています。result は書きません。${RESET_HINT}`, requirement: verdict.requirement } };
  }
  // 承認で固定したファイルが hook を通らない経路で変わっていれば、result を書かずに止める（承認の前提が崩れている）。
  const drift = await contractDrift(root, session);
  if (drift.length) return { exitCode: 2, report: { status: "drift", session, reason: `${driftMessage(drift)} result は書きません。`, drift } };
  // 形 3 の要件の承認が固定した取り出しが変わっていれば（要確認）、result を書かずに止める。
  const review = await requirementScopeReview(root, session);
  if (review) {
    return { exitCode: 2, report: { status: "needs-review", session, reason: `${review.message} result は書きません。`, requirementScope: { state: review.state, changed: review.changed, added: review.added, removed: review.removed, needsReview: review.needsReview, unrecorded: review.unrecorded, unitDocument: review.unitDocument } } };
  }
  if (expectFail) {
    const withoutFiles = checksWithoutFiles(verdict);
    if (withoutFiles.length) throw new Error(withoutFiles.join("; "));
  }
  let selected = verdict.items;
  // --expect-fail: 有効な AC ごとの記録がある機械の AC は走らせずに引き継ぐ（result にも触れない）。旧い形の baseline（items なし）からは引き継がない。
  const carriedRecords = [];
  const newRecords = [];
  if (expectFail) {
    for (const entry of await baselineRecordStates(root, verdict)) if (entry.state === "valid") carriedRecords.push(entry.record);
    selected = verdict.items.filter((item) => !carriedRecords.some((record) => record.ac === item.ac));
    // 走らせる AC の記録は、走らせる前のファイルの中身で作る（検査ファイルが無い・空なら何も書かずに拒否）。
    const at = timestamp();
    for (const item of selected) if (!manualOnly(item)) newRecords.push(await baselineRecord(root, item, at));
  }
  if (options.task) {
    const task = (await taskRecords(root)).find((candidate) => candidate.id === options.task);
    if (!task) throw new Error(`task がありません: ${options.task}`);
    if (task.session !== session) throw new Error(`task ${task.id} はこの session のものではありません。`);
    const ids = [...new Set(task.done_when.match(AC_PATTERN) || [])];
    selected = selected.filter((item) => ids.includes(item.ac));
    if (!selected.length) throw new Error(`task ${task.id} の done_when に審判の受入条件がありません。`);
  }
  if (options.ac) {
    const item = findItem(verdict, options.ac);
    // --task と --ac は交差。task の done_when に無い AC は拒否する（--ac で絞り込みを広げない）。
    if (!selected.includes(item)) throw new Error(`${options.ac} は task ${options.task} の done_when にありません（${selected.map((entry) => entry.ac).join(", ")}）。`);
    selected = [item];
  }
  const before = checksSha256(verdict);
  const timeout = await processTimeoutMs(root);
  // --cwd が root 以外なら、result に root からの相対 path を残す（本線の外で出た結果として見分け、done・依存の根拠にしない）。
  const outside = cwd === root ? null : repoRelative(root, cwd) || null;
  const results = [];
  for (const item of selected) results.push({ ac: item.ac, result: await runItem(root, session, item, timeout, cwd, outside) });
  for (const { ac, result } of results) verdict.items.find((item) => item.ac === ac).result = result;
  const machine = selected.filter((item) => !manualOnly(item));
  const failed = machine.filter((item) => item.result.status === "fail").map((item) => item.ac);
  const passed = machine.filter((item) => item.result.status === "pass").map((item) => item.ac);
  let baselineRejected = null;
  if (expectFail) {
    if (!machine.length && !carriedRecords.length) baselineRejected = "機械で確かめる検査が 1 つもありません（manual だけ）。";
    else if (passed.length) baselineRejected = `既に pass する検査があります（何も検査していない検査です）: ${passed.join(", ")}。baseline は書きません。`;
    else {
      const records = [...carriedRecords, ...newRecords];
      const order = verdict.items.map((item) => item.ac);
      records.sort((a, b) => order.indexOf(a.ac) - order.indexOf(b.ac));
      verdict.baseline = { at: timestamp(), checksSha256: before, allFailed: true, items: records };
    }
  }
  // 書き戻し: lock の中で読み直した今の記録に、走らせた AC の result（と書いた baseline）だけを当てる。
  // 検査集合（checksSha256）が読んだ時と違えば拒否する（AC が無くなった時もここで拒否される）。
  const wroteBaseline = expectFail && !baselineRejected;
  const saved = record ? await saveVerdict(root, verdict, {
    expectChecks: before,
    apply: (current) => {
      for (const { ac, result } of results) {
        const target = current.items.find((item) => item.ac === ac);
        if (!target) throw new Error(`検査の実行中に審判の記録から受入条件が無くなりました: ${ac}。verdict run をやり直してください。`);
        target.result = result;
      }
      if (wroteBaseline) current.baseline = verdict.baseline;
      return current;
    },
  }) : verdict;
  // --expect-fail は「全件 fail」が期待どおりなので終了 0（baseline を書いた）。通常の run は fail があれば 1。
  const outsideNote = record
    ? `検査は本線の外（${outside}）で起こしました。result は cwd 付きで記録し、task の done と依存の確認では pass と数えません。本線（--cwd なし）で回し直してください。`
    : `検査は本線の外（${outside}）で起こしました。result は記録していません（task の done と依存の確認の根拠になりません）。本線（--cwd なし）で回し直してください。`;
  const summary = {
    status: baselineRejected ? "rejected" : expectFail ? "baseline" : failed.length ? "fail" : "pass",
    session,
    expectFail,
    ...(options.cwd !== undefined ? { cwd: repoRelative(root, cwd) || "." } : {}),
    ...(outside ? { mainline: false, note: outsideNote } : {}),
    ...(baselineRejected ? { reason: baselineRejected } : {}),
    ...(expectFail ? { ran: machine.map((item) => item.ac), carried: carriedRecords.map((record) => record.ac) } : {}),
    baseline: saved.baseline,
    items: results.map(({ ac, result }) => ({ ac, status: result.status, checks: result.checks.map((check) => ({ index: check.index, kind: check.kind, exitCode: check.exitCode, log: check.log })) })),
    failed,
  };
  return { exitCode: baselineRejected ? 2 : expectFail ? 0 : failed.length ? 1 : 0, report: summary };
}

/**
 * --cwd: 検査の argv を起こすフォルダー。root の中の既存のフォルダーに限る（root の外・symlink で外へ出る・無い・ファイルは拒否）。
 * 省略時は root。verdict JSON・承認・drift・result・ログは常に root を使う。
 */
async function checkCwd(root, value) {
  if (value === undefined) return root;
  if (value === true || typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error("--cwd にはフォルダーの path を指定してください。");
  const path = pathInside(root, value, "--cwd");
  let info;
  try { info = await stat(path); } catch { throw new Error(`--cwd のフォルダーがありません: ${value}`); }
  if (!info.isDirectory()) throw new Error(`--cwd はフォルダーを指定してください: ${value}`);
  return path;
}

async function runItem(root, session, item, timeout, cwd = root, outside = null) {
  const at = timestamp();
  const where = outside ? { cwd: outside } : {};
  if (!item.checks.length) return { status: "fail", at, checks: [], ...where };
  if (manualOnly(item)) return { status: "manual", at, checks: [], ...where };
  const checks = [];
  for (const [index, check] of item.checks.entries()) {
    if (check.kind === "manual") continue;
    const started = Date.now();
    const result = commandResult(check.argv[0], check.argv.slice(1), { cwd, timeout, maxBuffer: 32 * 1024 * 1024 });
    const durationMs = Math.max(0, Date.now() - started);
    // 起動の失敗・時間切れ（signal）は終了コード -1 の fail として記録し、次の検査へ続く。
    const exitCode = Number.isInteger(result.status) ? result.status : -1;
    const error = result.error ?? (result.signal ? `signal ${result.signal}` : null);
    const log = `work/evidence/verdict/${session}/${item.ac}-${check.kind}-${compactTimestamp()}-${index}.log`;
    const content = redact([`# ${check.argv.join(" ")}`, `# exit ${exitCode} (${durationMs}ms)${error ? ` error: ${error}` : ""}`, "--- stdout ---", result.stdout, "--- stderr ---", result.stderr, ""].join("\n"));
    await atomicWrite(pathInside(root, log, "log"), content);
    checks.push({ index, kind: check.kind, exitCode, durationMs, outputSha256: sha256(content), log, error });
  }
  return { status: checks.every((check) => check.exitCode === 0) ? "pass" : "fail", at, checks, ...where };
}

// status: 読み取り専用。
async function verdictStatus(root, session) {
  const verdict = await readVerdict(root, session);
  if (!verdict) return { status: "missing", session, path: verdictFile(session) };
  let requirementChanged = true;
  try { requirementChanged = (await requirementHash(root, verdict.requirement)).sha256 !== verdict.requirementSha256; } catch { requirementChanged = true; }
  const approval = await approvedVerdictContract(root, session);
  const drift = await contractDrift(root, session);
  const current = checksSha256(verdict);
  const review = await requirementScopeReview(root, session);
  const reasons = [];
  if (requirementChanged) reasons.push(`要件が審判の作成後に変わっています。${RESET_HINT}`);
  if (drift.length) reasons.push(driftMessage(drift));
  if (review) reasons.push(review.message);
  const outside = verdict.items.filter((item) => item.result?.status === "pass" && outsideMainline(item.result)).map((item) => item.ac);
  return {
    status: "ok", session, path: verdictFile(session), requirement: verdict.requirement,
    stale: requirementChanged || drift.length > 0 || Boolean(review), requirementChanged, drift, ...(reasons.length ? { reason: reasons.join(" ") } : {}),
    // 形 3 の要件の承認が固定した取り出しが変わった時だけ（要確認）。
    ...(review ? { requirementScope: { state: review.state, changed: review.changed, added: review.added, removed: review.removed, needsReview: review.needsReview, unrecorded: review.unrecorded, unitDocument: review.unitDocument } } : {}),
    approved: Boolean(approval), approvedAt: approval?.decidedAt ?? null,
    // records: 機械の AC ごとの記録の状態（valid / missing / checks-changed / files-changed）。valid でない AC は次の --expect-fail で走る。
    baseline: verdict.baseline ? { ...verdict.baseline, current: verdict.baseline.checksSha256 === current, records: (await baselineRecordStates(root, verdict)).map(({ ac, state }) => ({ ac, state })) } : null,
    outsideMainline: outside,
    ...(outside.length ? { note: `本線の外で出た pass があります（${outside.join(", ")}）。task の done と依存の確認では pass と数えません。本線（--cwd なし）で verdict run を回し直してください。` } : {}),
    items: verdict.items.map((item) => ({
      ac: item.ac, task: item.task, checks: item.checks.length, manualOnly: manualOnly(item),
      result: item.result ? { status: item.result.status, at: item.result.at, ...(outsideMainline(item.result) ? { cwd: item.result.cwd, mainline: false } : {}) } : null,
    })),
  };
}

// revise: 承認を取り消す。承認を revoked に、session の gate を pending に戻す。
// baseline は消さない。AC ごとの記録を残し、次の --expect-fail が検査と検査ファイルの変わっていない AC を引き継ぐ。
async function reviseVerdict(root, options) {
  const session = options.session;
  const reason = cleanInline(options.reason);
  if (!reason) throw new Error("--reason に取り消しの理由を書いてください。");
  const receipt = await approvedVerdictContract(root, session);
  if (!receipt) throw new Error(`承認済みの verdict-contract がありません: ${approvalFile(session)}`);
  const verdict = await loadVerdictOrFail(root, session);
  const { path: sessionPath } = await readSessionFields(root, session);
  const revokedAt = timestamp();
  await writeJson(pathInside(root, approvalFile(session), "approval"), { ...receipt, decision: "revoked", revokedAt, reason });
  await saveVerdict(root, verdict);
  await withFileLock(sessionPath, async () => {
    let text = await readFile(sessionPath, "utf8");
    for (const [key, value] of Object.entries({ gate: GATE, gate_status: "pending", updated: revokedAt })) text = replaceFrontmatterField(text, key, value);
    await atomicWrite(sessionPath, text);
  });
  return { status: "revoked", session, approval: approvalFile(session), revokedAt, reason, next: "検査を直した後、verdict run --expect-fail から再承認をやり直してください。" };
}

export const _internal = { parseArguments, runItem, processTimeoutMs, looksLikeProjectFile };
