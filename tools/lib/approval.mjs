import { join } from "node:path";
import { readFile, readdir, unlink } from "node:fs/promises";
import process from "node:process";
import { cleanInline, compactTimestamp, exists, optionList, pathInside, readJson, sha256, timestamp, writeJson, parseFrontmatter, replaceFrontmatterField, atomicWrite, withFileLock, assertNoSecrets } from "./shared.mjs";
import { fileHash } from "./evidence.mjs";
import { verifyHumanQuote } from "./human-route.mjs";
import { readGateBoardDecision, removeGateBoardDecision } from "./intake.mjs";
import { readRequirementAcceptance } from "./requirement-acceptance.mjs";
import { validateUiContract, validateUiApproval } from "./ui-contract.mjs";
import { validateVerdictContract } from "./verdict.mjs";
import { readGitState } from "./git-state.mjs";

// 判断の頁（decision-page.mjs）を作れる関門のうち、固定する組を approvalTargets で決め、approval create が <gate>.json に記録する 6 つ
// （案件の harness.config.json の humanGates の関門。board のボタンの関門と同じ）。
export const DECISION_GATES = Object.freeze(["product-intent", "ui-mock", "verdict-contract", "sensitive-data-or-permission-change", "destructive-migration", "production-deploy"]);
// 承認した範囲の確かめ（作るものの決定の受領証が要確認のまとまりの、共有の正本の行の差だけを人が確かめる関門）。
// 会話だけで答え、完了した作業記録でも受ける。受領証は work/approvals/<作業記録>/requirement-scope-<時刻>.json（requirement-scope.mjs）。
// humanGates（案件の設定）には無く、いつも人の関門として扱う。board のボタンの関門には入れない。
export const REQUIREMENT_SCOPE_GATE = "requirement-scope";
// 判断の頁（approval page）を作れる関門の全部（DECISION_GATES と承認した範囲の確かめ）。
export const PAGE_GATES = Object.freeze([...DECISION_GATES, REQUIREMENT_SCOPE_GATE]);
// 控えの頁（読むだけの静的な HTML）と、見せる物の指定（同じ名前の .json）の置き場。
export const DECISION_PAGE_DIRECTORY = "work/evidence/decision-pages";
// 本番への反映で、あれば固定する組に入れるファイル。運用手順書（release-work の手順 2 と同じ既定の場所）と基盤の決め事（platform.mjs の PLATFORM_FILE と同じ）。
// 頁の版に入るので、人が見た後に変わると承認は断られる。
export const RUNBOOK_PATH = "docs/product/runbooks/運用手順.md";
export const PLATFORM_CONFIG_PATH = "platform.config.json";
// 出す版の HEAD の commit（SHA-1 の 40 桁か、SHA-256 の repo の 64 桁）。
export const GIT_HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// git の状態（git-state.mjs の readGitState の結果）から HEAD の commit を取り出す。読めない・Git 管理外・コミットが無い時は null。
export function gitHeadOf(state) {
  return state?.git === "available" && state.repository === true && state.hasCommits && typeof state.head === "string" && GIT_HEAD.test(state.head) ? state.head : null;
}

// 今の HEAD の commit。git が無い・読めない時は null（投げない）。
export function readGitHead(root, read = readGitState) {
  try { return gitHeadOf(read(root)); } catch { return null; }
}

// 承認が固定する組のうち、証拠のファイル（--evidence）を除いた物を計算する。ファイルは書かない。
// 判断の頁と createApproval が同じこの関数を使う（見せる物 = 固定する物）。証拠のファイルは頁を作った後にできるので含めない。
// 返り値: { artifactHashes, requirementPath?, uiContract?, verdictContract? }。検査に通らない時は投げる（createApproval と同じ理由の文）。
export async function approvalTargets(root, options, sessionFields, { includeEvidence = false } = {}) {
  const fields = sessionFields ?? parseFrontmatter(await readFile(pathInside(root, `work/sessions/${options.session}.md`), "utf8"));
  const artifactHashes = {};
  const result = { artifactHashes };
  if (options.gate === "product-intent") {
    if (!fields.requirement || fields.requirement === "unassigned") throw new Error("Product intent approval requires a linked requirement.");
    const requirementBytes = await readFile(pathInside(root, fields.requirement));
    const requirementText = requirementBytes.toString("utf8");
    const requirement = parseFrontmatter(requirementText);
    if (requirement.intake) throw new Error("Use intake approve to enforce the material question ledger.");
    if (requirement.status !== "accepted") throw new Error("Existing product intent requires an accepted requirement and a human decision record.");
    // 受入条件は、まとまりの文書と結ぶ要求の文書を 1 つの読み手で読む。どちらにも無ければ今までどおり断る。
    // 結ぶ要求の文書は、受入条件を読んだ bytes の sha256 で固定の組に入れる（承認の後に書き換えると承認が古くなる）。
    const documentHashes = new Map();
    const { documents } = await readRequirementAcceptance(root, fields.requirement, { text: requirementText,
      read: async (path) => { const bytes = await readFile(pathInside(root, path, "requirement")); documentHashes.set(path, sha256(bytes)); return bytes.toString("utf8"); } });
    result.requirementPath = fields.requirement;
    result.requirementHash = sha256(requirementBytes);
    result.requirementDocuments = Object.fromEntries(documents.map((path) => [path, documentHashes.get(path)]));
  }
  // includeEvidence は createApproval だけが使う（証拠のファイルを、今までどおり要件の検査の後・試作の検査の前に読む）。頁の版には含めない。
  for (const path of [...(includeEvidence ? [options.evidence] : []), ...optionList(options.artifact)]) artifactHashes[path] = await fileHash(root, path);
  if (options.gate === "product-intent") Object.assign(artifactHashes, result.requirementDocuments, { [result.requirementPath]: result.requirementHash });
  if (options.gate === "ui-mock" && !optionList(options.artifact).length) throw new Error("Mock approval requires --artifact for executable mock/fixture/test files.");
  if (options.gate === "ui-mock") {
    const checked = await validateUiContract(root, options.ui_contract, { sessionId: options.session });
    Object.assign(artifactHashes, checked.artifactHashes);
    result.uiContract = options.ui_contract;
  }
  // 審判: verdict JSON・要件・テスト仕様・全 files の sha256 を固定する。baseline（全件 fail の確認）が今の検査集合と一致することを要求する。
  if (options.gate === "verdict-contract") {
    result.verdictContract = await validateVerdictContract(root, options.session);
    Object.assign(artifactHashes, result.verdictContract.artifactHashes);
  }
  // 本番への反映: 頁が見せる運用手順書と基盤の決め事を、あれば固定する（見た後に変わったら断る）。無ければ入れない。
  if (options.gate === "production-deploy") {
    for (const path of [RUNBOOK_PATH, PLATFORM_CONFIG_PATH]) {
      if (Object.hasOwn(artifactHashes, path)) continue;
      let bytes;
      try { bytes = await readFile(pathInside(root, path)); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
      artifactHashes[path] = sha256(bytes);
    }
  }
  return result;
}

// 頁の版: 固定する組のパスと sha256 を、パスの順に「パス<TAB>sha256<LF>」で並べた物の sha256（64 桁）。
export function pageVersion(artifactHashes) {
  return sha256(Object.keys(artifactHashes).sort().map((path) => `${path}\t${artifactHashes[path]}\n`).join(""));
}

// 控えの頁のパス（根からの相対）。見せる物の指定は同じ名前で拡張子が .json。
export function decisionPagePath(session, gate, version) {
  return `${DECISION_PAGE_DIRECTORY}/${session}-${gate}-${String(version).slice(0, 16)}.html`;
}

// 人が答えた経路（board のボタンか会話の言葉）。agent は無い（関門は人の判断）。
export const APPROVAL_VIAS = Object.freeze(["board", "chat"]);
// 表示の名の既定（intake.mjs の DEFAULT_HUMAN_LABEL と同じ）。actor は表示の名で、本人確認ではない。
const DEFAULT_HUMAN_LABEL = "user";
// 会話の道で CLI が書く証拠のファイルの置き場。
export const CHAT_EVIDENCE_DIRECTORY = "work/evidence/approvals";
const APPROVAL_USAGE = '使い方: approval create --session ID --gate 関門 --via chat --quote "人の承認の言葉そのまま" --check 項目ID=答え（頁の項目ごとに繰り返す） [--actor 表示の名] [--evidence 補足] [--artifact パス] [--ui-contract パス]。--via board --board-receipt ID は board のボタンだけが使います。';
// 会話の道の項目ごとの答え（--check ID=答え）の上限。頁の項目の数より十分に多い。
const CHAT_CHECK_LIMIT = 200;
const CHAT_CHECK_TEXT_LIMIT = 200;

// 会話の道の --check 項目ID=答え（繰り返し）を { id, answer } の並びにする。形が違えば断る（網羅・値は頁の項目と照らす時に確かめる）。
function chatChecks(options) {
  const raw = options?.check;
  if (raw === undefined || raw === null) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  if (values.length > CHAT_CHECK_LIMIT) throw new Error(`approval create の --check が多すぎます（${values.length} 件。上限 ${CHAT_CHECK_LIMIT} 件）。`);
  return values.map((value) => {
    if (typeof value !== "string" || !value.includes("=")) {
      throw new Error(`approval create の --check は「項目ID=答え」の形で渡してください（例: --check rollback=ok、選ぶ項目は --check deploy-version=head）。${APPROVAL_USAGE}`);
    }
    const at = value.indexOf("=");
    const id = cleanInline(value.slice(0, at));
    const answer = cleanInline(value.slice(at + 1));
    if (!id || !answer || id.length > CHAT_CHECK_TEXT_LIMIT || answer.length > CHAT_CHECK_TEXT_LIMIT) {
      throw new Error(`approval create の --check は「項目ID=答え」の形で、項目 ID と答えの両方が要ります（指定: ${value.slice(0, 80)}）。${APPROVAL_USAGE}`);
    }
    return { id, answer };
  });
}

function singleOption(options, key, flag) {
  const value = options?.[key];
  if (value === undefined || value === null || value === true || value === false) return "";
  if (Array.isArray(value)) throw new Error(`approval create の ${flag} は 1 つだけ指定してください。`);
  return String(value);
}

// 経路の引数を確かめる。作業記録・受領を読む前に断るので、どの失敗でも受領証と作業記録は変わらない。
export function routeInput(options) {
  const via = cleanInline(singleOption(options, "via", "--via")).toLowerCase();
  const quote = singleOption(options, "quote", "--quote").trim();
  const receipt = cleanInline(singleOption(options, "board_receipt", "--board-receipt"));
  if (!via) throw new Error(`approval create には人が答えた経路 --via（board か chat）が要ります。${APPROVAL_USAGE}`);
  if (via === "agent") throw new Error(`approval create に --via agent はありません。関門は人の判断です。人に判断の頁を見せ、人の答えを board のボタンか会話の言葉（--via chat --quote）で記録してください。${APPROVAL_USAGE}`);
  if (!APPROVAL_VIAS.includes(via)) throw new Error(`approval create の --via は board か chat です（指定: ${via.slice(0, 40)}）。${APPROVAL_USAGE}`);
  if (via === "chat" && !quote) throw new Error(`--via chat には、人が会話で言った承認の言葉そのままの --quote が要ります。人がまだ承認していなければ、判断の頁を人に見せて承認の言葉をもらってください。${APPROVAL_USAGE}`);
  if (via === "board" && !receipt) throw new Error("--via board は board のボタンの押下だけが使う経路で、board の受領（--board-receipt）がありません。人が会話で承認した時は --via chat --quote \"人の承認の言葉そのまま\" で記録してください。");
  if (via === "board" && !/^[a-f0-9]{32}$/.test(receipt)) throw new Error("board の受領（--board-receipt）の形が正しくありません。board の判断の頁からやり直してください。");
  if (via === "board" && !options.evidence) throw new Error("--via board には board が書いた証拠のファイル（--evidence）が要ります。board の判断の頁からやり直してください。");
  if (via === "board" && options.check !== undefined) throw new Error("--check は会話の道（--via chat）だけが使います。board の道の項目ごとの答えは board の受領にあります。");
  const checks = via === "chat" ? chatChecks(options) : null;
  return { via, quote, receipt, checks };
}

// 頁を作り直す次の手（見せる物の指定は approval create と同じ引数）。
function pageCommand(options) {
  return [`node tools/harness.mjs approval page --session ${options.session} --gate ${options.gate}`,
    ...optionList(options.artifact).map((path) => `--artifact ${path}`),
    ...(options.ui_contract ? [`--ui-contract ${options.ui_contract}`] : []), "--write"].join(" ");
}
export function changedAfterShown(options, via, shown, current) {
  const next = via === "board"
    ? "board の判断の頁を開き直し、今の物で確かめ直してから承認のボタンを押し直してください。"
    : `${pageCommand(options)} で頁を作り直し、人に見せ直してから、人の承認の言葉で記録し直してください。`;
  return new Error(`見た後に変わった: 人に見せた頁の後に、承認が固定するファイルが変わりました（見せた版 ${String(shown).slice(0, 16)}、今の版 ${String(current).slice(0, 16)}）。承認しません。\n次の手: ${next}`);
}

// 出す版の HEAD が、人が見た頁の時と承認の時で違う（片方だけ読める時を含む）。
function headChangedAfterShown(options, via, shown, current) {
  const next = via === "board"
    ? "board の判断の頁を開き直し、今の版で確かめ直してから承認のボタンを押し直してください。"
    : `${pageCommand(options)} で頁を作り直し、人に見せ直してから、人の承認の言葉で記録し直してください。`;
  const label = (head) => (head ? String(head).slice(0, 12) : "読めない");
  return new Error(`見た後に変わった（出す版の HEAD が変わった）: 人に見せた頁の時の HEAD ${label(shown)}、今の HEAD ${label(current)}。承認しません。\n次の手: ${next}`);
}

// 項目ごとの答え（board の受領か、会話の道の --check）を、今の頁の項目と照らす。項目を過不足なく 1 つずつ持ち、
// 確かめる項目は ok、選ぶ項目は選択肢の値のどれか。本番への反映で出す版が skip（見送る）なら承認しない（見送りは承認ではない）。
// via は断る文と次の手だけを変える（board か chat。照らし方は同じ）。
export function assertBoardChecks(gate, items, checks, via = "board") {
  const chat = via === "chat";
  const next = chat
    ? "\n次の手: 控えの頁の項目 ID ごとに人の答えをもらい、全部の項目を --check 項目ID=答え で渡してください（確かめた項目は ok、選ぶ項目は選んだ選択肢の値）。× か ？ の項目があれば承認を記録せず、直して頁を見せ直してください。"
    : "\n次の手: board の判断の頁を開き直し、全部の項目を確かめて答えてから、承認のボタンを押し直してください。";
  const fail = (reason) => new Error(`${chat ? "会話の答え（--check）" : "board の受領の答え"}が頁の項目と合いません: ${reason}。承認しません。${next}`);
  const byId = new Map(items.map((item) => [item.id, item]));
  const seen = new Set();
  const duplicated = [], unknown = [], unchecked = [], invalid = [];
  for (const check of checks ?? []) {
    if (seen.has(check.id)) { duplicated.push(check.id); continue; }
    seen.add(check.id);
    const item = byId.get(check.id);
    if (!item) { unknown.push(check.id); continue; }
    if (item.kind === "choice") { if (!item.choices.some((choice) => choice.value === check.answer)) invalid.push(`${check.id}=${check.answer}`); }
    else if (check.answer !== "ok") unchecked.push(`${check.id}=${check.answer}`);
  }
  const missing = items.map((item) => item.id).filter((id) => !seen.has(id));
  const short = (list) => list.slice(0, 10).map((value) => String(value).slice(0, 80)).join("、");
  const reasons = [];
  if (missing.length) reasons.push(`答えの無い項目 ${short(missing)}`);
  if (unknown.length) reasons.push(`頁に無い項目 ${short(unknown)}`);
  if (duplicated.length) reasons.push(`2 度答えた項目 ${short(duplicated)}`);
  if (unchecked.length) reasons.push(`確かめた（ok）でない項目 ${short(unchecked)}`);
  if (invalid.length) reasons.push(`選択肢に無い答え ${short(invalid)}`);
  if (reasons.length) throw fail(reasons.join("。"));
  if (gate === "production-deploy" && checks.some((check) => check.id === "deploy-version" && check.answer === "skip")) {
    const skipNext = chat
      ? "\n次の手: 見送る時は承認を記録しません。出すと決めた時だけ、その答えをもらって --check deploy-version=head などで記録してください。"
      : next.replace("承認のボタンを押し直してください", "出すと決めた時だけ承認のボタンを押してください");
    throw new Error(`出す版で「見送る」が選ばれています。見送りは承認ではないので、承認を記録しません。${skipNext}`);
  }
}

// 会話の道: 今の版の見せる物の指定（控えの頁と同じ名前の .json）。頁を作った時刻（createdAt）と、本番への反映なら頁を作った時の HEAD を持つ。
export async function shownSpec(root, options, page) {
  const specPath = page.replace(/\.html$/, ".json");
  const remake = `\n次の手: ${pageCommand(options)} で頁を作り直し、人に見せ直してから、人の承認の言葉で記録し直してください。`;
  let spec;
  try { spec = JSON.parse(await readFile(pathInside(root, specPath), "utf8")); }
  catch { throw new Error(`今の版の見せる物の指定（${specPath}）が読めないため、人に見せた頁の時刻と出す版の HEAD を確かめられません。承認しません。${remake}`); }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error(`今の版の見せる物の指定（${specPath}）の形が正しくありません。承認しません。${remake}`);
  const createdAt = typeof spec.createdAt === "string" ? Date.parse(spec.createdAt) : Number.NaN;
  if (Number.isNaN(createdAt)) throw new Error(`今の版の見せる物の指定（${specPath}）に、頁を作った時刻（createdAt）がありません。承認しません。${remake}`);
  if (options.gate === "production-deploy" && (!Object.hasOwn(spec, "gitHead") || (spec.gitHead !== null && !GIT_HEAD.test(String(spec.gitHead))))) {
    throw new Error(`今の版の見せる物の指定（${specPath}）に、出す版の HEAD（gitHead）がありません。承認しません。${remake}`);
  }
  return { specPath, createdAt, createdAtText: spec.createdAt, gitHead: spec.gitHead ?? null };
}

// 会話の道: 照合した人の発言が、今の版の控えの頁を作った後の物か。時刻が分からない時も断る（頁を見る前の言葉を使い回さない）。
export function assertSpokenAfterShown(options, verified, spec) {
  const remake = `\n次の手: ${pageCommand(options)} で控えの頁を作り直して人に見せ、その後に人が会話で言った承認の言葉と項目ごとの答えで記録してください。`;
  const spoken = typeof verified.entryAt === "string" ? Date.parse(verified.entryAt) : Number.NaN;
  if (Number.isNaN(spoken)) {
    throw new Error(`照合した人の発言（${verified.entryId}）に時刻がないため、今の版の控えの頁を見た後の言葉か確かめられません。承認しません。${remake}`);
  }
  if (!(spoken > spec.createdAt)) {
    throw new Error(`照合した人の発言（${verified.entryAt}）は、今の版の控えの頁を作った時（${spec.createdAtText}）より後の物ではありません。頁を見る前の言葉では承認しません。${remake}`);
  }
}

// 会話の道: 同じ作業記録・関門の今の受領証が、同じ人の発言で記録されていれば断る（1 つの発言で 2 度承認しない）。
async function assertEntryNotReused(root, options, verified) {
  let previous;
  try { previous = JSON.parse(await readFile(pathInside(root, `work/approvals/${cleanInline(options.session)}/${options.gate}.json`), "utf8")); }
  catch { return; }
  if (previous?.route?.via === "chat" && previous.route.entryId === verified.entryId) {
    throw new Error(`照合した人の発言（${verified.entryId}）は、この作業記録・関門の承認で既に使いました。同じ発言で 2 度承認しません。\n次の手: ${pageCommand(options)} で控えの頁を人に見せ直し、その後の人の承認の言葉で記録してください。`);
  }
}

// 会話の道: 今の版の控えの頁があるか。無ければ、同じ作業記録・関門の別の版の頁があるか（見た後に変わった）で理由を分ける。
export async function assertShownPage(root, options, version) {
  const page = decisionPagePath(options.session, options.gate, version);
  if (await exists(pathInside(root, page))) return page;
  const prefix = `${options.session}-${options.gate}-`;
  let older = [];
  try {
    older = (await readdir(pathInside(root, DECISION_PAGE_DIRECTORY))).filter((name) => name.startsWith(prefix) && /^[a-f0-9]{16}\.html$/.test(name.slice(prefix.length)));
  } catch { /* 置き場が無い */ }
  if (older.length) throw changedAfterShown(options, "chat", older.sort().at(-1).slice(prefix.length, prefix.length + 16), version);
  throw new Error(`今の版の控えの頁がありません（${page}）。人に見せていない版の承認は、会話の言葉で記録しません。\n次の手: ${pageCommand(options)} で頁を作り、人に開いてもらってから、人の承認の言葉で記録してください。`);
}

// 会話の道で CLI が書く証拠（人の原文と照合の結果）。秘密らしい文字列があれば書かない。
export function chatEvidenceText(options, route, version, page, checks = []) {
  return [
    `# 関門の承認の会話の記録（${options.gate}）`, "",
    `- 作業記録: ${options.session}`,
    `- 関門: ${options.gate}`,
    `- 経路: chat（今の会話の記録の人の発言と字面で照らした。本人確認ではない）`,
    `- 照合した発言: ${route.entryId}（${route.entryAt ?? "時刻なし"}）`,
    `- 原文の sha256: ${route.quoteSha256}`,
    `- 照合の時刻: ${route.verifiedAt}`,
    `- 人に見せた頁: ${page}（版 ${version}）`, "",
    "## 人の言葉（原文）", "",
    ...String(route.quote).split(/\r?\n/).map((line) => `> ${line}`), "",
    "## 項目ごとの答え（--check）", "",
    ...checks.map((check) => `- ${check.id}: ${check.answer}`), "",
  ].join("\n");
}

export async function createApproval(root, options) {
  assertNoSecrets(JSON.stringify(options));
  // 承認した範囲の確かめは専用の枝（humanGates・進行中だけ・判断待ちの別の関門・<gate>.json・作業記録の front matter を通らない）。
  if (options?.gate === REQUIREMENT_SCOPE_GATE) {
    const { createRequirementScopeApproval } = await import("./requirement-scope.mjs");
    return createRequirementScopeApproval(root, options);
  }
  const input = routeInput(options);
  for (const key of ["session", "gate"]) if (!options[key]) throw new Error(`approval create requires --${key}.`);
  const config = await readJson(join(root, "harness.config.json"));
  if (!config.humanGates.includes(options.gate)) throw new Error("Unknown human gate.");
  const sessionPath = pathInside(root, `work/sessions/${options.session}.md`);
  const initialSession = parseFrontmatter(await readFile(sessionPath, "utf8"));
  if (initialSession.status !== "active") throw new Error("Approval requires an active session.");
  if (initialSession.gate_status === "pending" && initialSession.gate !== options.gate) throw new Error(`Resolve the existing gate first: ${initialSession.gate}`);
  const targets = await approvalTargets(root, options, initialSession, { includeEvidence: Boolean(options.evidence) });
  const validatedRequirementHash = targets.requirementHash;
  const verdictContract = targets.verdictContract;
  const artifactHashes = targets.artifactHashes;
  // 頁の版は証拠のファイルを除いた組で計算する（証拠のファイルが --artifact にも無い時だけ外す）。錠の中で計算し直した版が正本。
  const shownHashes = { ...artifactHashes };
  if (options.evidence && !optionList(options.artifact).includes(options.evidence)) delete shownHashes[options.evidence];
  const version = pageVersion(shownHashes);
  // 経路の照合。board は受領を確かめ（消すのは書く直前）、chat は今の版の控えの頁と人の原文を確かめる。
  const production = options.gate === "production-deploy";
  let route, shown, checks, page, shownHead = null;
  if (input.via === "board") {
    const decision = await readGateBoardDecision(root, input.receipt, { gate: options.gate, session: options.session });
    shown = decision.pageVersion;
    checks = decision.checks;
    shownHead = decision.gitHead;
    route = { via: "board", boardReceipt: input.receipt, boardReceiptCreatedAt: decision.createdAt };
  } else {
    page = await assertShownPage(root, options, version);
    const spec = await shownSpec(root, options, page);
    if (production) shownHead = spec.gitHead;
    shown = version;
    checks = input.checks;
    const verified = await verifyHumanQuote(root, { quote: input.quote, env: process.env });
    if (!verified.ok) throw new Error(`approval create --via chat の承認の言葉を照合できません: ${verified.reason}\n次の手: ${verified.next}`);
    // 人の言葉は、今の版の控えの頁を作った後の物で、この関門の承認でまだ使っていない物に限る。
    assertSpokenAfterShown(options, verified, spec);
    await assertEntryNotReused(root, options, verified);
    route = { via: "chat", quote: input.quote, entryId: verified.entryId, entryAt: verified.entryAt ?? null, quoteSha256: verified.quoteSha256, verifiedAt: timestamp() };
  }
  const receipt = { schemaVersion: 1, sessionId: cleanInline(options.session), gate: options.gate, decision: "approved", actor: cleanInline(options.actor) || DEFAULT_HUMAN_LABEL, evidence: options.evidence, artifactHashes, decidedAt: timestamp(), provenance: "human-decision-record; actor is not authenticated by this local command" };
  if (options.gate === "ui-mock") receipt.uiContract = options.ui_contract;
  if (options.gate === "verdict-contract") receipt.verdictPath = verdictContract.path;
  receipt.route = route;
  receipt.pageVersion = shown;
  if (checks) receipt.checks = checks;
  const output = pathInside(root, `work/approvals/${receipt.sessionId}/${receipt.gate}.json`);
  await withFileLock(sessionPath, async () => {
    let session = await readFile(sessionPath, "utf8");
    const fields = parseFrontmatter(session);
    if (fields.status !== "active" || (fields.gate_status === "pending" && fields.gate !== options.gate)) throw new Error("Session state changed before approval; retry after review.");
    if (options.gate === "product-intent" && (fields.requirement !== initialSession.requirement ||
        await fileHash(root, fields.requirement) !== validatedRequirementHash)) {
      throw new Error("Approval requirement changed after validation; review the current requirement and retry.");
    }
    // 承認の直前に固定する組を計算し直し、人が見た頁の版と比べる（見た後に変わった物を承認しない）。
    const current = pageVersion((await approvalTargets(root, options, fields)).artifactHashes);
    if (current !== shown || current !== version) throw changedAfterShown(options, input.via, shown, current);
    // 本番への反映: 承認の時の HEAD が、人が見た頁の時の HEAD と同じ（どちらも読めない時を含む）でなければ断る。受領証に残す。
    if (production) {
      const head = readGitHead(root);
      if (head !== shownHead) throw headChangedAfterShown(options, input.via, shownHead, head);
      receipt.gitHead = head;
    }
    // 項目ごとの答え（board は受領の答え、chat は --check）を、今の頁の項目（作り直した物）と照らす。
    // 頁の部品は動的に読む（decision-page.mjs が approval.mjs を読むため）。
    {
      const { buildDecisionPage } = await import("./decision-page.mjs");
      const built = await buildDecisionPage(root, { session: options.session, gate: options.gate, artifact: optionList(options.artifact), ...(options.ui_contract ? { ui_contract: options.ui_contract } : {}) });
      assertBoardChecks(options.gate, built.items, checks, input.via);
    }
    // 会話の道で --evidence が無い時は、人の原文と照合の結果を証拠のファイルに書き、それを固定する。
    let written = null;
    if (!receipt.evidence) {
      const evidencePath = `${CHAT_EVIDENCE_DIRECTORY}/${receipt.sessionId}-${receipt.gate}-${compactTimestamp()}.md`;
      const text = chatEvidenceText(options, route, shown, page, checks);
      assertNoSecrets(text);
      await atomicWrite(pathInside(root, evidencePath), text);
      written = evidencePath;
      receipt.evidence = evidencePath;
      receipt.artifactHashes = { [evidencePath]: await fileHash(root, evidencePath), ...artifactHashes };
    }
    try {
      for (const [key, value] of Object.entries({ gate: options.gate, gate_status: "approved", updated: receipt.decidedAt })) session = replaceFrontmatterField(session, key, value);
      if (options.gate === "ui-mock") await validateUiApproval(root, receipt, { sessionId: options.session });
      if (options.gate === "verdict-contract" && await fileHash(root, verdictContract.path) !== verdictContract.artifactHashes[verdictContract.path]) throw new Error("審判の記録が検証の後に変わりました。verdict status を確かめてやり直してください。");
      // board の受領は書く直前に消す（同じ受領で 2 度目は通らない）。
      if (input.via === "board") await removeGateBoardDecision(root, input.receipt);
    } catch (error) {
      if (written) await unlink(pathInside(root, written)).catch(() => {});
      throw error;
    }
    await writeJson(output, receipt);
    await atomicWrite(sessionPath, session);
  });
  console.log(output);
  return receipt;
}
