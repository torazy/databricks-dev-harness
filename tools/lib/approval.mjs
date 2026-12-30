import { join } from "node:path";
import { readFile, readdir, unlink } from "node:fs/promises";
import process from "node:process";
import { cleanInline, compactTimestamp, exists, optionList, pathInside, readJson, sha256, timestamp, writeJson, parseFrontmatter, replaceFrontmatterField, atomicWrite, withFileLock, assertNoSecrets, SESSION_ID } from "./shared.mjs";
import { fileHash } from "./evidence.mjs";
import { ACCEPTED_QUOTE_KINDS, findHumanMessage, humanQuoteKind, verifyHumanQuote } from "./human-route.mjs";
import { isUnitRequirementFile, readGateBoardDecision, removeGateBoardDecision, requirementBlockedMessage } from "./intake.mjs";
import { readRequirementAcceptance } from "./requirement-acceptance.mjs";
import { validateUiContract, validateUiApproval } from "./ui-contract.mjs";
import { validateVerdictContract } from "./verdict.mjs";
import { readGitState } from "./git-state.mjs";
import { BRIEF_GATE, BRIEF_SUCCESS_LIMIT, BRIEF_SUCCESS_WRITTEN, briefAskAnswers, briefAskOmittable, briefReceiptPath, intakeById, intakeForSession, intakesForRequirement, unitRequirementPath } from "./intake-brief.mjs";
import { BRIEF_AGREED_TELL, BRIEF_AGREED_TELL_STEP, briefAgreedLines } from "./requirements-next-steps.mjs";
import { BRIEF_REPLY_HEAD, BRIEF_REPLY_VERSION_LENGTH, briefReplyVersions, judgeBriefReply, looksLikeBriefReply, parseBriefReply } from "./intake-brief-reply.mjs";

// 判断の頁（decision-page.mjs）を作れる関門のうち、固定する組を approvalTargets で決め、approval create が <gate>.json に記録する 6 つ
// （案件の harness.config.json の humanGates の関門。board のボタンの関門と同じ）。
export const DECISION_GATES = Object.freeze(["product-intent", "ui-mock", "verdict-contract", "sensitive-data-or-permission-change", "destructive-migration", "production-deploy"]);
// 承認した範囲の確かめ（作るものの決定の受領証が要確認のまとまりの、共有の正本の行の差だけを人が確かめる関門）。
// 会話だけで答え、完了した作業記録でも受ける。受領証は work/approvals/<作業記録>/requirement-scope-<時刻>.json（requirement-scope.mjs）。
// humanGates（案件の設定）には無く、いつも人の関門として扱う。board のボタンの関門には入れない。
export const REQUIREMENT_SCOPE_GATE = "requirement-scope";
// 骨子の合意（要件定義の骨子の 1 枚を人が確かめる関門）。骨子の台帳を持つ依頼の作業記録だけにある。
// humanGates（案件の設定）には無く、いつも人の関門として扱う（前からある案件の設定を変えなくても働く）。board のボタンと会話の両方で答える。
// 受領証は work/approvals/<作業記録>/brief.json で、作業記録の関門の欄（gate / gate_status）は書き換えない（作るものの決定の判断待ちのまま）。
export { BRIEF_GATE };
// 判断の頁（approval page）を作れる関門の全部（DECISION_GATES と承認した範囲の確かめと骨子の合意）。
export const PAGE_GATES = Object.freeze([...DECISION_GATES, REQUIREMENT_SCOPE_GATE, BRIEF_GATE]);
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

// 要件の文書の front matter の intake: の欄（docs/product/intake/<依頼の ID>/intake.json）から依頼の ID を読む。読めなければ null。
const INTAKE_FIELD = /^docs\/product\/intake\/([^/]+)\/intake\.json$/;

/**
 * 作るものの決定を approval create で承認してよい要件かを、依頼の記録から決める（断る時は理由の種類を返し、通す時は null）。
 * approval create と board の振り分けが同じこの関数を使う。
 * - unreadable: 読めない依頼の記録がある（この要件に結ぶかどうかを決められないので、通さない）。
 * - 要件の文書の front matter に intake: の欄がある: 通さない。欄の依頼の承認が済んでいて、今の作業記録がその依頼の物でなければ approved-elsewhere、
 *   欄が読めない形で結ぶ依頼の記録も無ければ unreadable-field、ほかは use-intake（intake approve へ）。
 * - 欄が無い: 作業記録か要件の場所（実際の場所で比べる）に結ぶ依頼の記録が 1 つでも承認の前なら use-intake（欄を消しただけでは外れない）。
 *   結ぶ依頼が無い・全部の承認が済んでいる（問いの台帳は依頼の承認の時に片付いている）時は null。
 * @returns {Promise<null | { kind: "use-intake"|"approved-elsewhere"|"unreadable"|"unreadable-field", id?: string, sessionId?: string|null, active?: boolean, ids?: string[], field?: string|null }>}
 *   active は approved-elsewhere の時だけ: 依頼の作業記録が進行中か。
 */
export async function productIntentIntake(root, { session, requirementPath, requirementFields }) {
  const field = requirementFields?.intake ? String(requirementFields.intake) : null;
  const { manifests, unreadable } = await intakesForRequirement(root, { session, requirementPath });
  // 読めない依頼の記録は、ほかの理由で断る時（依頼の承認へ案内する時）は出さず、それが無ければ通る・欄の依頼そのものが読めない時に断る。
  const broken = { kind: "unreadable", ids: unreadable };
  const open = manifests.find((manifest) => manifest.status !== "accepted");
  if (!field) return open ? { kind: "use-intake", id: open.id, field } : unreadable.length ? broken : null;
  const named = INTAKE_FIELD.exec(field)?.[1] ?? null;
  const fromField = named && SESSION_ID.test(named) ? named : null;
  if (!fromField) return manifests.length ? { kind: "use-intake", id: (open ?? manifests[0]).id, field } : unreadable.length ? broken : { kind: "unreadable-field", field };
  if (unreadable.includes(fromField)) return broken;
  const manifest = await intakeById(root, fromField);
  if (manifest?.id === fromField && manifest.status === "accepted" && manifest.sessionId !== session) {
    const sessionId = typeof manifest.sessionId === "string" && SESSION_ID.test(manifest.sessionId) ? manifest.sessionId : null;
    // 依頼の作業記録が進行中（status: active）の時だけ、そこで続ける案内を出す（終わっている・読めない時は出さない）。
    let active = false;
    if (sessionId) {
      try { active = parseFrontmatter(await readFile(pathInside(root, `work/sessions/${sessionId}.md`), "utf8")).status === "active"; } catch { active = false; }
    }
    return { kind: "approved-elsewhere", id: fromField, sessionId, active, field };
  }
  return { kind: "use-intake", id: fromField, field };
}

// 承認が済んだ依頼の要件を別の作業記録で扱う時に、打てば進む行（依頼の作業記録が進行中ならそこの今の場所、ほかは新しい依頼）。
const NEW_INTAKE_LINE = 'node tools/harness.mjs intake create --title "題" --summary "変える事"';
export function approvedElsewhereCommand(intake) {
  return intake.active && intake.sessionId ? `node tools/harness.mjs context --session ${intake.sessionId}` : NEW_INTAKE_LINE;
}

// 依頼の記録から approval create を断る時の文（次の手つき。次の手には、打てば進む行だけを書く）。
export function productIntentIntakeMessage(intake, { session, requirementPath } = {}) {
  if (intake.kind === "unreadable") {
    const paths = intake.ids.map((id) => `docs/product/intake/${id}/intake.json`);
    return `依頼の記録を読めません: ${paths.join("、")}。この要件が依頼から作った物かを確かめられないので、approval create では承認しません。`
      + `\n次の手: 読めない依頼の記録を git で戻す: git checkout -- ${paths.join(" ")}（前の中身は git log -p -- ${paths[0]} で確かめる）。戻してから approval page で頁を作り直す。`
      + "\n次の手: git に無い・戻せない時は、記録を消さずに、どの依頼の記録が読めないかを人に伝えて、直し方を決めてもらう。";
  }
  if (intake.kind === "unreadable-field") {
    return `要件の文書（${requirementPath}）の front matter の intake: の欄を読めません（今の値: ${cleanInline(String(intake.field)).slice(0, 200)}）。欄は docs/product/intake/<依頼の ID>/intake.json の形で、依頼の ID は docs/product/intake/ のフォルダーの名前です。この欄がある要件は依頼の承認（intake approve）だけで承認するので、approval create では承認しません。`
      + `\n次の手: 欄を git で前の値に戻す（前の値は git log -p -- ${requirementPath} で確かめる）。戻してから、依頼の承認（intake approve）で承認する。`;
  }
  if (intake.kind === "approved-elsewhere") {
    const head = `この要件の依頼（${intake.id}）の承認は済んでいます。別の作業記録（${session}）からは承認しません（要件の文書の intake: の欄が、依頼の記録 docs/product/intake/${intake.id}/intake.json を指しています）。`;
    // 依頼の作業記録が進行中の時だけ、そこで続ける行を出す。終わっている・読めない時は、新しい依頼の行だけ。
    if (intake.active && intake.sessionId) {
      return `${head}\n次の手: 続きは依頼の作業記録（${intake.sessionId}）で進める: ${approvedElsewhereCommand(intake)}。`
        + `\n次の手: 中身を変える時は、新しい依頼にする: ${NEW_INTAKE_LINE}。`;
    }
    return `${head}\n次の手: 依頼の作業記録${intake.sessionId ? `（${intake.sessionId}）` : ""}は進行中でないので、続きも中身の変更も、新しい依頼にする: ${NEW_INTAKE_LINE}。`;
  }
  return `この要件は依頼（intake）から作った物なので、approval create では承認しません（依頼の記録 docs/product/intake/${intake.id}/intake.json。要件の文書の intake: の欄が無くても同じ）。`
    + `\n次の手: 大事な問いの台帳と要件の止めを確かめる intake approve で承認する: node tools/harness.mjs intake approve --id ${intake.id} --via chat --quote "人の承認の言葉そのまま"（board では「作るものの決定を記録する」のボタン）。`;
}

// 要件の文書が受け入れ済み（status: accepted）でない時の断りの文（次の手つき）。
export function requirementNotAcceptedMessage(path, status) {
  return `要件の文書（${path}）の status が accepted になっていません（今は ${cleanInline(String(status ?? "")).slice(0, 40) || "未記入"}）。approval create --gate product-intent は、既にある受け入れ済みの要件と、人の判断の記録だけを承認します。`
    + "\n次の手: 新しく作る要件は、依頼（intake create）から始めて intake approve で承認する。前からある受け入れ済みの要件を取り込んだ時は、人が中身を受け入れた事を確かめてから front matter の status を accepted にして、approval page で頁を作り直す（人に確かめずに status を書き換えない）。";
}

// 承認が固定する組のうち、証拠のファイル（--evidence）を除いた物を計算する。ファイルは書かない。
// 判断の頁と createApproval が同じこの関数を使う（見せる物 = 固定する物）。証拠のファイルは頁を作った後にできるので含めない。
// 返り値: { artifactHashes, requirementPath?, uiContract?, verdictContract? }。検査に通らない時は投げる（createApproval と同じ理由の文）。
export async function approvalTargets(root, options, sessionFields, { includeEvidence = false } = {}) {
  const fields = sessionFields ?? parseFrontmatter(await readFile(pathInside(root, `work/sessions/${options.session}.md`), "utf8"));
  const artifactHashes = {};
  const result = { artifactHashes };
  // 期限の関門: 「決まらないまま作り始めてよい」で後回しにした未決が、期限を過ぎても開いたままなら断る（要件の正本の組が無い案件では何もしない）。
  if (options.gate === "ui-mock" || options.gate === "production-deploy") await (await import("./requirements-approval.mjs")).assertDeferredIssuesDecided(root, options.gate);
  if (options.gate === "product-intent") {
    if (!fields.requirement || fields.requirement === "unassigned") throw new Error("Product intent approval requires a linked requirement.");
    const requirementBytes = await readFile(pathInside(root, fields.requirement));
    const requirementText = requirementBytes.toString("utf8");
    const requirement = parseFrontmatter(requirementText);
    // 依頼から作った要件（front matter の intake: の欄か、作業記録・要件のパスに結ぶ依頼の記録がある）は、intake approve だけで承認する。
    const intake = await productIntentIntake(root, { session: fields.id ?? options.session, requirementPath: fields.requirement, requirementFields: requirement });
    if (intake) throw new Error(productIntentIntakeMessage(intake, { session: fields.id ?? options.session, requirementPath: fields.requirement }));
    if (requirement.status !== "accepted") throw new Error(requirementNotAcceptedMessage(fields.requirement, requirement.status));
    // 形 3 の組のまとまりの文書（依頼の記録の無い、手で置いた・取り込んだ組）は、依頼の承認と同じ点検で、承認を止める物が残っていれば断る。
    // 通る時は、依頼の承認と同じ固定（共有の正本の行とまとまりの文書の行の取り出し。製品全体の決まりの行を含む）を受領証に書く。
    // requirements-approval.mjs は表示の道具を読むので、形 3 の時だけ読む。
    // 形 3 かは実際の場所で決め、点検と固定には、そろえた書き方のパス（docs/product/requirements/<名前>.md）を渡す。
    if (await isUnitRequirementFile(root, fields.requirement)) {
      const unitPath = unitRequirementPath(root, fields.requirement);
      const requirementsApproval = await import("./requirements-approval.mjs");
      const status = await requirementsApproval.requirementApprovalStatus(root, unitPath);
      if (!status.canApprove) throw new Error(requirementBlockedMessage(status));
      result.requirementScopes = [await requirementsApproval.readRequirementScopeDigest(root, unitPath)];
    }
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
  // 承認した範囲の確かめを、まとめて行う道（--all。作業記録を指定しない）。
  if (options.all === true) return `node tools/harness.mjs approval page --gate ${options.gate} --all --write`;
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
    ? `\n次の手: 控えの頁の項目 ID ごとに人の答えをもらい、全部の項目を --check 項目ID=答え で渡してください（確かめた項目は ok、選ぶ項目は選んだ選択肢の値）。× か ？ の項目があれば承認を記録せず、直して頁を見せ直してください。${gate === BRIEF_GATE ? "骨子の 1 枚の気になった点（C-01 など）の値は、選んだ選択肢の番号です（1 から。最後の番号が「分からない・ほかの人に聞く」。例: --check C-01=2）。人が頁の「答えをまとめる」でできた文を会話に貼った時は、--quote・--check を書かずに --from-reply で取り込みます。" : ""}`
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
  // 骨子の 1 枚は、同じ版の頁を作り直しても createdAt（最初に作った時刻）を保ち、作り直した時刻を remadeAt に残す（decision-page.mjs の writeDecisionPage）。
  // lastShownAt は、一番新しく頁を作った時刻（作り直していなければ createdAt と同じ）。
  const remadeAt = typeof spec.remadeAt === "string" ? Date.parse(spec.remadeAt) : Number.NaN;
  const remade = !Number.isNaN(remadeAt) && remadeAt > createdAt;
  return { specPath, createdAt, createdAtText: spec.createdAt, lastShownAt: remade ? remadeAt : createdAt, lastShownAtText: remade ? spec.remadeAt : spec.createdAt, gitHead: spec.gitHead ?? null };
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
  // 会話に貼られた答えを道具が読む旗（--from-reply）は、骨子の合意だけにある。
  if (options?.from_reply !== undefined && options?.gate !== BRIEF_GATE) throw new Error(`approval create の --from-reply は、骨子の合意（--gate ${BRIEF_GATE}）だけで使います。ほかの関門は --via chat --quote "人の承認の言葉そのまま" --check 項目ID=答え で記録します。`);
  // 承認した範囲の確かめは専用の枝（humanGates・進行中だけ・判断待ちの別の関門・<gate>.json・作業記録の front matter を通らない）。
  // まとめて確かめる旗（--all）は、承認した範囲の確かめだけにある。
  if (options?.all !== undefined && options?.gate !== REQUIREMENT_SCOPE_GATE) throw new Error(`approval create の --all は、承認した範囲の確かめ（--gate ${REQUIREMENT_SCOPE_GATE}）だけで使います。ほかの関門は --session で作業記録を 1 つ指定します。`);
  if (options?.gate === REQUIREMENT_SCOPE_GATE && options.all !== undefined) {
    const { createRequirementScopeTogetherApproval } = await import("./requirement-scope-together.mjs");
    return createRequirementScopeTogetherApproval(root, options);
  }
  if (options?.gate === REQUIREMENT_SCOPE_GATE) {
    const { createRequirementScopeApproval } = await import("./requirement-scope.mjs");
    return createRequirementScopeApproval(root, options);
  }
  // 骨子の合意も専用の枝（humanGates・作業記録の関門の欄を通らない。人が答えた経路の検査は同じ）。
  if (options?.gate === BRIEF_GATE) return createBriefApproval(root, options);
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
    const currentTargets = await approvalTargets(root, options, fields);
    const current = pageVersion(currentTargets.artifactHashes);
    if (current !== shown || current !== version) throw changedAfterShown(options, input.via, shown, current);
    // 形 3 の組のまとまりの文書: 承認の後に共有の正本の行が変わったら要確認にする固定を、受領証に書く（錠の中で読み直した物）。
    if (currentTargets.requirementScopes) receipt.requirementScopes = currentTargets.requirementScopes;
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
  // 形 3 の組: 固定した行の中身の控えを書く（承認した範囲の確かめの頁が「前の中身」を見せる）。受領証を書けた後に書き、書けなくても失敗にしない。
  if (receipt.requirementScopes) await (await import("./requirement-scope-rows.mjs")).saveScopeRows(root, receipt.sessionId, receipt.gate, receipt.requirementScopes);
  console.log(output);
  return receipt;
}

// ---- 骨子の合意（approval create --gate brief） ----

function briefChangedAfterShown(options, via, shown, current) {
  const next = via === "board"
    ? "board の骨子の 1 枚を開き直し、今の台帳で確かめ直してから合意のボタンを押し直してください。"
    : `${pageCommand(options)} で頁を作り直し、人に見せ直してから、人の合意の言葉で記録し直してください。`;
  return new Error(`見た後に変わった: 人に見せた骨子の 1 枚の後に、骨子の台帳が変わりました（見せた版 ${String(shown).slice(0, 16)}、今の版 ${String(current).slice(0, 16)}）。合意を記録しません。\n次の手: ${next}`);
}

const FROM_REPLY_USAGE = "使い方: approval create --session ID --gate brief --via chat --from-reply（人が頁の「答えをまとめる」でできた文を会話に貼った後に打つ。道具が会話の記録の人の発言から読むので、--quote・--check は書かない。AI は ○× を書き写さない）。";
// 依頼の記録の台帳に残す、貼られた答えの記録の数の上限（古い物から捨てる）。
const BRIEF_REPLY_RECORD_LIMIT = 20;
// 人が答えの前後に足した文を、出力と台帳に残す上限（行の数と、1 行の字数）。
const BRIEF_REPLY_ADDED_LIMIT = 20;
const BRIEF_REPLY_ADDED_LENGTH = 400;

// --from-reply の引数を確かめる。作業記録・会話の記録を読む前に断る。
function fromReplyInput(options) {
  if (options.from_reply !== true) throw new Error(`approval create の --from-reply は値を取りません。${FROM_REPLY_USAGE}`);
  const via = cleanInline(singleOption(options, "via", "--via")).toLowerCase();
  if (via !== "chat") throw new Error(`--from-reply は --via chat と一緒に使います（人が会話に貼った答えを読みます）。${FROM_REPLY_USAGE}`);
  for (const [key, flag] of [["quote", "--quote"], ["check", "--check"], ["board_receipt", "--board-receipt"]]) {
    if (options[key] !== undefined) throw new Error(`--from-reply の時は ${flag} を指定しません（道具が会話の記録の人の発言から答えを読みます。AI は ○× を書き写しません）。${FROM_REPLY_USAGE}`);
  }
  return { via: "chat", fromReply: true };
}

// board の判断の頁の差し戻しの証拠のファイル（project-board-gates.mjs が書く。名前は <時刻>-<作業記録>-<関門>-return[-連番].md で、
// 本文に「- 作業記録: …」「- 時刻: …」「- 頁の版: …」の行を持つ）。
const BOARD_EVIDENCE_DIRECTORY = "work/evidence/board";
const BOARD_RETURN_NAME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-(.+)-return(?:-\d+)?\.md$/;

/**
 * 今の版の骨子の 1 枚への、一番新しい board の差し戻し（人が board の同じ版の頁で × か ？ を付けて差し戻した時刻と、証拠のファイル）。無ければ null。
 * 差し戻しは「人の一番新しい × の答え」として扱う（合意の受領証が無い時の差し戻しも数える）。前の版の頁への差し戻しは数えない
 * （整理した骨子を直して版が変われば、前の版の差し戻しは効かない）。時刻は証拠の本文の行で読み、読めない時はファイルの名前の時刻で読む。
 * @returns {Promise<null | { at: number, atText: string, evidence: string }>}
 */
export async function latestBriefReturn(root, session, version) {
  let names;
  try { names = await readdir(pathInside(root, BOARD_EVIDENCE_DIRECTORY)); } catch { return null; }
  let latest = null;
  for (const name of names) {
    const named = BOARD_RETURN_NAME.exec(name);
    if (!named || named[8] !== `${session}-${BRIEF_GATE}`) continue;
    const evidence = `${BOARD_EVIDENCE_DIRECTORY}/${name}`;
    let text;
    try { text = await readFile(pathInside(root, evidence), "utf8"); } catch { continue; }
    if (/^- 頁の版: ([a-f0-9]{64})[ \t]*$/m.exec(text)?.[1] !== version) continue;
    const written = /^- 時刻: (\S+)[ \t]*$/m.exec(text)?.[1] ?? "";
    const stamped = `${named[1]}-${named[2]}-${named[3]}T${named[4]}:${named[5]}:${named[6]}.${named[7]}Z`;
    const atText = Number.isNaN(Date.parse(written)) ? stamped : written;
    const at = Date.parse(atText);
    if (Number.isNaN(at)) continue;
    if (!latest || at > latest.at) latest = { at, atText, evidence };
  }
  return latest;
}

// 発言の時刻（ISO の文）が、決まった時刻より後か。時刻の無い・読めない発言は、後とは数えない（断る側に倒す）。
const spokenAfter = (entryAt, at) => { const spoken = typeof entryAt === "string" ? Date.parse(entryAt) : Number.NaN; return !Number.isNaN(spoken) && spoken > at; };

// board の差し戻しの後の次の手（言葉の道・貼られた答えの道が同じ文を使う）。
const afterReturnNext = (session, returned) => `\n次の手: 差し戻しの証拠のファイル（${returned.evidence}）の、項目ごとの答えと書き添えに合わせて整理した骨子を直して、${pageCommand({ session, gate: BRIEF_GATE })} で頁を作り直し、見せ直す。全部 ○ にするなら、人に、頁で選び直して「答えをまとめる」でできた文を貼り直してもらうか、board で答え直してもらう（AI が、差し戻しより前の答えや、後の言葉を、合意として使ってはいけません）。`;

// 会話の言葉の道（--quote・--check）: 人が頁の「答えをまとめる」でできた文を会話に貼っている時は、その文を道具が読む道（--from-reply）へ回す。
// 人の一番新しい答え（会話に貼られた答えの文と、board の差し戻し）が合意でない間は、言葉の道を断る。断るのは次の時。
// (1) 照合した発言そのものが、答えの文の貼り付けらしい時（見出しの字。行頭でなくても。見出しの欠けた貼り付けも）。
// (2) 今の頁を作った後の人の発言のうち、一番新しい貼り付けが、今の版の答えとして読めない時（見出しの版の字が読めない・欠けている・別の版の物）。
//     人に、今の頁でまとめた文を貼り直してもらう。今の頁を作る前に貼られた、前の版の頁への答えは、今までどおり数えない。
// (3) 照合した発言より新しい人の発言に、今の版の答えの文がある時（一番新しい人の答えは、貼られた文）。
// (4) 今の版の頁へ人が貼った答えの文のうち、一番新しい物が合意でない時（× か ？・○ の項目の直しの文・未回答・足した文・読めない行・合意の行なし）。
//     照合した発言がその後ろにあっても断る（貼られた × を、後の「お願いします。」「はい、直してください。」のような言葉で合意に替えない。
//     全部 ○ にするなら、人が頁で選び直して貼り直す）。
// (5) 人が board の同じ版の頁で差し戻していて（returned）、その後に、合意の答え（会話に貼られた全部 ○ の答えか、board での承認のし直し）が無い時。
//     照合した発言が差し戻しより前の時も断る（差し戻しを、その前後の言葉で合意に替えない）。
// 貼られた答えの文が無い時（頁で選ばずに、会話の文だけで答えた人）、前の版の頁への答えしか貼られていない時、今の版へ貼られた一番新しい答えが合意で、
// その後に人が言葉で合意を言った時は通す。照合の決まり（verifyHumanQuote）は変えない。items は今の頁の項目（貼られた答えを読むのに使う）。
async function assertWordsNotPastedReply(root, { session, quote, version, items, spec, verified, returned, receiptRelative }) {
  const prefix = String(version).slice(0, BRIEF_REPLY_VERSION_LENGTH);
  let index = 0, quoteAt = -1, quoteHasReply = false, pasted = null;
  // 会話の記録の人の発言を、古い順に 1 回読む（読み方は verifyHumanQuote・findHumanMessage と同じ。AI の文・道具の結果・差し込みの文は数えない）。
  const scanned = await findHumanMessage(root, { env: process.env, test: (text, entry) => {
    index += 1;
    const looksPasted = looksLikeBriefReply(text);
    if (ACCEPTED_QUOTE_KINDS.includes(humanQuoteKind(quote, text))) { quoteAt = index; quoteHasReply = looksPasted; }
    if (briefReplyVersions(text).includes(prefix)) pasted = { index, text, at: entry?.at ?? null, current: true };
    // 今の版の答えとして読めない貼り付け: 今の頁を作った後の物だけを数える（時刻の無い発言は、後の物として数える）。
    else if (looksPasted && (typeof entry?.at !== "string" || Number.isNaN(Date.parse(entry.at)) || Date.parse(entry.at) > spec.createdAt)) pasted = { index, text, at: entry?.at ?? null, current: false };
    return false;
  } });
  const command = `approval create --session ${session} --gate ${BRIEF_GATE} --via chat --from-reply`;
  const next = `\n次の手: ${command}（--quote・--check は書かない。道具が人の発言から答えを読み、× か ？ か直しの文があれば合意にせず、直す所を出す）。AI が、貼られた答えの 1 行や、その前の言葉を、合意の言葉として引いてはいけません。`;
  if (!scanned.ok && scanned.code !== "reply-not-found") throw new Error(`approval create --via chat --quote の前に、会話の記録の人の発言（貼られた答えの文が無いか）を確かめられません: ${scanned.reason}\n次の手: ${scanned.next}`);
  if (quoteHasReply) throw new Error(`会話の言葉（--quote）では合意を記録しません: 照合した人の発言に、頁の「答えをまとめる」でできた文（${BRIEF_REPLY_HEAD}…）があります。貼られた答えは、道具が読みます。${next}`);
  if (pasted && !pasted.current) {
    throw new Error(`会話の言葉（--quote）では合意を記録しません: 今の骨子の 1 枚を作った後に人が会話に貼った一番新しい答えの文を、今の版の答えとして読めません（見出し「${BRIEF_REPLY_HEAD}題・版 ${BRIEF_REPLY_VERSION_LENGTH} 桁）」の字が欠けている・版の字が読めない・別の版の頁の答え、のどれか）。読めない貼り付けを、その後の人の言葉で合意に替えません。`
      + `\n次の手: 人に、今の頁（${pageCommand({ session, gate: BRIEF_GATE })} の出力の tell の場所）で選び直して、「答えをまとめる」でできた文を、書き換えずにそのまま貼り直してもらう → ${command}（AI が、後の言葉を合意の言葉として引いてはいけません）。`);
  }
  if (pasted && pasted.index > quoteAt) throw new Error(`会話の言葉（--quote）では合意を記録しません: 照合した人の発言より後に、人が今の版の骨子の 1 枚の答え（${BRIEF_REPLY_HEAD}…）を会話に貼っています。一番新しい人の答えは、貼られた文です。${next}`);
  if (pasted) {
    // 今の版への一番新しい貼られた答えを読む（--from-reply と同じ読み方）。最後の見出しが別の版・読めない形の時も、合意とは数えない。
    const reply = parseBriefReply(pasted.text, items);
    const agreed = Boolean(reply) && reply.versionPrefix === prefix && judgeBriefReply(reply, items).agreed;
    if (!agreed) {
      throw new Error(`会話の言葉（--quote）では合意を記録しません: 人が今の版の骨子の 1 枚に貼った一番新しい答え（${BRIEF_REPLY_HEAD}…）が、合意ではありません（× か ？・○ の項目の直しの文・未回答・足した文・読めない行のどれかがある）。貼られた答えを、その後の人の言葉で合意に替えません。`
        + `\n次の手: ${command} で貼られた答えを読み（まだなら）、出力の直す所に合わせて整理した骨子を直して、頁を作り直し、見せ直す。全部 ○ にするなら、人に、頁で選び直して「答えをまとめる」でできた文を貼り直してもらう（AI が、後の言葉を合意の言葉として引いてはいけません）。`);
    }
  }
  if (returned) {
    // 差し戻しより後の合意の答え: 会話に貼られた全部 ○ の答え（上で合意と確かめた物）か、board での承認のし直し（差し戻しより後にできた、今の版への有効な受領証）。
    const receipt = await validBriefReceipt(root, receiptRelative, version);
    const agreedAfter = (pasted !== null && spokenAfter(pasted.at, returned.at)) || (receipt !== null && spokenAfter(receipt.decidedAt, returned.at));
    if (!agreedAfter || !spokenAfter(verified.entryAt, returned.at)) {
      throw new Error(`会話の言葉（--quote）では合意を記録しません: 人が board の同じ版の骨子の 1 枚で、× か ？ を付けて差し戻しています（${returned.atText}）。${agreedAfter ? "照合した人の発言は、差し戻しより後の物ではありません。" : "人の一番新しい答えは差し戻しで、その後に、合意の答え（頁でまとめて貼られた全部 ○ の答えか、board での承認のし直し）がありません。"}差し戻しを、その前後の人の言葉で合意に替えません。${afterReturnNext(session, returned)}`);
    }
  }
}

// 今の版への有効な合意の受領証（decision が approved で、版が同じ）を読む。無ければ null。
async function validBriefReceipt(root, receiptRelative, version) {
  let previous;
  try { previous = JSON.parse(await readFile(pathInside(root, receiptRelative), "utf8")); } catch { return null; }
  if (!previous || typeof previous !== "object" || Array.isArray(previous) || previous.gate !== BRIEF_GATE || previous.decision !== "approved" || previous.briefVersion !== version) return null;
  return previous;
}

// 合意の後に、人が同じ版の骨子の 1 枚に、合意でない答えを伝えた時（会話に貼った・board で差し戻した）: 今の版への受領証を取り消す
// （decision を revoked にする。ほかの欄は残す）。reason は、何で取り消したかの文（会話の道は発言の ID、board の道は証拠のファイルを言う）。
// 取り消したら true。今の版への有効な受領証が無ければ何もしない（false）。台帳の brief.confirmed（控え）も消す。依頼の記録の錠の中で呼ぶ。
async function revokeBriefAgreement(root, { receiptRelative, intakePath, version, now, reason }) {
  const previous = await validBriefReceipt(root, receiptRelative, version);
  if (!previous) return false;
  await writeJson(pathInside(root, receiptRelative), { ...previous, decision: "revoked", revokedAt: now, reason });
  const ledger = await readJson(intakePath);
  if (ledger.brief && typeof ledger.brief === "object" && !Array.isArray(ledger.brief) && ledger.brief.confirmed?.version === version) {
    delete ledger.brief.confirmed;
    await writeJson(intakePath, ledger);
  }
  return true;
}
const pastedRevokeReason = (entryId) => `骨子の合意の後に、人が同じ版の骨子の 1 枚に、合意でない答え（× か ？・○ の項目の直しの文・未回答・足した文・読めない行のどれか）を会話に貼った（発言 ${entryId}）。approval create --from-reply が取り消した。`;

/**
 * board の骨子の 1 枚の差し戻し（人が、同じ版の頁の項目に × か ？ を付けて差し戻した）で、今の版への有効な合意の受領証を取り消す。
 * 会話に × を貼った時と同じ扱い（一番新しい人の答えが合意でない時は、同じ版の前の合意を使えなくする。board の合意でも会話の合意でも）。
 * board のサーバーが、差し戻しの証拠のファイルを書いた後に呼ぶ（board は承認を作らない。取り消しは、止める側の動きだけ）。
 * @param {string} root
 * @param {{ session: string, version: string, evidencePath: string }} input  version は人が見た頁の版、evidencePath は差し戻しの証拠のファイル
 * @returns {Promise<string|null>}  取り消した受領証のパス（根からの相対）。今の版への有効な合意が無ければ null（何も書かない）
 */
export async function revokeBriefAgreementByReturn(root, { session, version, evidencePath }) {
  const manifest = await intakeForSession(root, session);
  if (!manifest) return null;
  const intakePath = pathInside(root, `docs/product/intake/${manifest.id}/intake.json`, "intake manifest");
  const receiptRelative = briefReceiptPath(session);
  let revoked = false;
  await withFileLock(intakePath, async () => {
    revoked = await revokeBriefAgreement(root, { receiptRelative, intakePath, version, now: timestamp(),
      reason: `骨子の合意の後に、人が board の同じ版の骨子の 1 枚で、× か ？ の項目を付けて差し戻した（証拠 ${cleanInline(evidencePath)}）。board の差し戻しが取り消した。` });
  });
  return revoked ? receiptRelative : null;
}

// 頁の項目と項目ごとの答えから、合意した整理の中身（受領証と台帳に残す）を作る。仮定は「人が骨子で確かめた」、気になった点は「人が選んだ」。
function agreedSheet(sheet, checks) {
  const byId = new Map(checks.map((check) => [check.id, check]));
  return {
    headline: sheet.headline, flow: sheet.flow, ...(sheet.sketch ? { sketch: sheet.sketch } : {}), scope: sheet.scope,
    received: sheet.received.map((entry) => ({ id: entry.id, text: entry.text })),
    assumptions: sheet.assumptions.map((entry) => ({ id: entry.id, text: entry.text, why: entry.why, from: entry.from, confirmed: "人が骨子で確かめた" })),
    concerns: sheet.concerns.map((entry) => {
      const check = byId.get(entry.id);
      const choice = entry.choices.find((item) => item.value === check?.answer);
      return { id: entry.id, question: entry.question, answer: choice.value, label: choice.label, ask: choice.ask === true, ...(check.note ? { note: check.note } : {}), chosen: "人が選んだ" };
    }),
    open: sheet.open.map((entry) => ({ text: entry.text, ask: entry.ask })),
    // 誰に確かめるか（4 つの事ごとの答える人。人が選んだ物と、答えを省いた時の道具の既定を見分けて残す）。
    ...((sheet.ask ?? []).length ? { askTo: briefAskAnswers(sheet, checks) } : {}),
  };
}

/**
 * 骨子の合意を記録する（approval create --gate brief）。経路は 3 つ。
 * - board のボタン（--via board。board が書く使い捨ての受領が要る）
 * - 会話に貼られた答え（--via chat --from-reply）。人が骨子の 1 枚で選んで「答えをまとめる」でできた文を、道具が今の会話の記録の人の発言から自分で読む
 *   （AI は ○× を書き写さない。AI の出力の中の同じ形の文は数えない）。版が今の版と違えば断る。頁を作る前の発言は使わない。
 *   全部 ○・選ぶ項目が全部選ばれている・合意の行がある時だけ合意を記録する。× か ？ か未回答がある時、○ の項目に直しの文がある時、
 *   人が答えの前後や項目の行の間に文を足した時は合意にせず、読んだ答えを台帳（brief.replies）に残して、どの項目が何で、直しの文・足された文が何かと、
 *   次の手を出す（受領証は作らない）。気になった点の補足の文は合意を止めず、選んだ答えと一緒に記録する。
 *   今の版への前の合意がある時（合意の後に、同じ頁へ合意でない答えが貼られた）は、その受領証を取り消す（decision: revoked。展開は断る。
 *   board の道で合意した後に会話で貼られた時も同じ。board の同じ版の頁で差し戻した時は、revokeBriefAgreementByReturn が取り消す）。
 *   全部 ○・合意の行つきの答えに文を足して貼り直した時も、同じく取り消す（足した文があいさつか直しかを、道具は見分けられない。足した文を出力に出し、
 *   人に伝える事を next に出す）。
 *   人が board の同じ版の頁で差し戻した後は、差し戻しより後に貼られた答えだけを読む（差し戻しより前に貼られた答えは断る）。
 *   見出しの字が欠けた・版の字が読めない貼り付けが一番新しい時は、見出しを読めないとして断る（それより前の貼り付けを読まない）。
 * - 会話の言葉（--via chat --quote … --check 項目ID=答え。今の版の頁を作った後の人の発言だけ）。項目は全部 ok（選ぶ項目は選んだ値）の時だけ合意になる。
 *   照合した発言か、それより新しい人の発言に、貼られた答えの文がある時は断り、--from-reply へ回す（貼られた × を言葉の道で通さない）。
 *   今の版の頁へ貼られた一番新しい答えが合意でない間も断る（後ろに人の別の発言があっても。直して見せ直すか、頁で選び直して貼り直してもらう）。
 *   今の頁を作った後の一番新しい貼り付けが、今の版の答えとして読めない時（見出しの字が欠けている・版の字が読めない・別の版）も断る（貼り直してもらう）。
 *   人が board の同じ版の頁で差し戻した後は、その後に合意の答え（貼られた全部 ○ か、board での承認のし直し）があるまで断る（差し戻しより前の言葉も断る）。
 * 受領証（work/approvals/<作業記録>/brief.json）に、見せた版（台帳と整理した骨子の中身の sha256）を固定する。作業記録のファイルは書き換えない。
 * ○ の仮定は「人が骨子で確かめた」、気になった点の答えは「人が選んだ」として、受領証と台帳（brief.confirmed）に、発言の ID と一緒に残す。
 */
export async function createBriefApproval(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const input = options.from_reply !== undefined ? fromReplyInput(options) : routeInput(options);
  const session = cleanInline(options.session);
  if (!session) throw new Error("approval create requires --session.");
  for (const [key, flag] of [["artifact", "--artifact"], ["ui_contract", "--ui-contract"]]) {
    if (options[key] !== undefined) throw new Error(`骨子の合意では ${flag} を指定できません（見せる物は道具が骨子の台帳から決めます）。`);
  }
  const pageOptions = { session, gate: BRIEF_GATE };
  const sessionPath = pathInside(root, `work/sessions/${session}.md`);
  const sessionFields = parseFrontmatter(await readFile(sessionPath, "utf8"));
  if (sessionFields.status !== "active") throw new Error("Approval requires an active session.");
  // 頁の部品は動的に読む（decision-page.mjs が approval.mjs を読むため）。必須の項目に出どころが無い・整理した骨子が無い時は、ここで断る。
  // 台帳の人の言葉の行の照らし直しは、錠の中で頁を作り直す時に 1 回行う（下）。ここでは版と項目だけを見る。
  const { buildDecisionPage } = await import("./decision-page.mjs");
  const built = await buildDecisionPage(root, pageOptions, { reverifyBrief: false });
  const version = built.version;
  let route, shown, checks, page = null, reply = null, judged = null, pasted = null, evicted = [], successText = "";
  if (input.via === "board") {
    const decision = await readGateBoardDecision(root, input.receipt, { gate: BRIEF_GATE, session });
    shown = decision.pageVersion;
    checks = decision.checks;
    route = { via: "board", boardReceipt: input.receipt, boardReceiptCreatedAt: decision.createdAt };
  } else if (input.fromReply) {
    page = await assertShownPage(root, pageOptions, version);
    const spec = await shownSpec(root, pageOptions, page);
    shown = version;
    // 人が貼った答えを、今の会話の記録の人の発言から読む（答えの文の貼り付けらしい、最も新しい発言。AI の文は数えない）。
    // 見出しの字が欠けた貼り付け（見出しの無い、項目の行だけの貼り付けも）が一番新しい時は、それより前の貼り付けを読まずに、見出しを読めないとして断る。
    const found = await findHumanMessage(root, { test: looksLikeBriefReply, env: process.env });
    if (!found.ok) throw new Error(`approval create --from-reply で人の答えを読めません: ${found.reason}\n次の手: ${found.next}`);
    pasted = found;
    // 成功の姿をまだ聞いていない骨子では、書いて答える欄の行（B-05 成功の姿: 文）も読む（答える項目には数えない。空でも合意を止めない）。
    reply = parseBriefReply(found.text, [...built.items, ...(built.brief.sheet.success ? [built.brief.sheet.success] : [])]);
    successText = cleanInline(reply?.answers.find((entry) => entry.answer === "text")?.note ?? "");
    if ([...successText].length > BRIEF_SUCCESS_LIMIT) throw new Error(`成功の姿の文が長すぎます（${[...successText].length} 字。${BRIEF_SUCCESS_LIMIT} 字まで）。合意を記録しません。\n次の手: 人に、頁の成功の姿の欄を短くして「答えをまとめる」を押し直し、できた文を貼り直してもらってください。`);
    const again = `\n次の手: approval page --session ${session} --gate ${BRIEF_GATE} --write で骨子の 1 枚を作り直し、出力の tell の文を人に伝えて、頁で選び直して「答えをまとめる」でできた文を会話に貼り直してもらってください。`;
    if (!reply?.versionPrefix) throw new Error(`貼られた答えの先頭の見出し（骨子の確認の答え（題・版））を読めません。合意を記録しません。頁の「答えをまとめる」でできた文を、そのまま貼ってもらってください。${again}`);
    if (reply.versionPrefix !== version.slice(0, BRIEF_REPLY_VERSION_LENGTH)) {
      throw new Error(`版が違う: 一番新しい貼られた答えは、今の骨子の 1 枚の物ではありません（答えの版 ${reply.versionPrefix}、今の版 ${version.slice(0, BRIEF_REPLY_VERSION_LENGTH)}）。前の頁への答えでは合意を記録しません。${again}`);
    }
    // 人の発言は、今の版の頁を作った後の物で、この関門の合意でまだ使っていない物に限る（頁を作る前の発言は使わない）。
    assertSpokenAfterShown(pageOptions, found, spec);
    // 人が board の同じ版の頁で差し戻した後は、差し戻しより後に貼られた答えだけを読む（差し戻しより前の全部 ○ を、合意に使わない）。
    const returned = await latestBriefReturn(root, session, version);
    if (returned && !spokenAfter(found.entryAt, returned.at)) {
      throw new Error(`board の差し戻しより前に貼られた答えです: 一番新しい貼られた答え（${found.entryAt}）は、人が board の同じ版の骨子の 1 枚で × か ？ を付けて差し戻した時（${returned.atText}）より後の物ではありません。人の一番新しい答えは差し戻しなので、その前の答えは読みません。合意を記録しません。${afterReturnNext(session, returned)}`);
    }
    await assertEntryNotReused(root, pageOptions, found);
    // 読めない行のある答えは、錠の中で断る（今の版への前の合意があれば、取り消してから断る。一番新しい人の答えが合意でないため）。
    assertNoSecrets(found.text);
    // 「誰に確かめるか」の項目の字が発言のどこにも無い答え（前の版の頁でまとめた文）は、AI の仮の割り当てが無い骨子の時だけ、その 4 つを省いた答えとして読む
    // （省いた事は、依頼した人に確かめる。道具の既定として受領証に残す）。
    const askIds = built.items.filter((item) => item.ask === true).map((item) => item.id);
    const askLeftOut = askIds.length > 0 && briefAskOmittable(built.brief.sheet) && !askIds.some((id) => found.text.includes(id));
    judged = judgeBriefReply(reply, askLeftOut ? built.items.filter((item) => item.ask !== true) : built.items);
    // 受領証の項目ごとの答え。「○（直しを入れて進める） / 文」の項目は、answer: ok と直しの文（note）で残る（どの項目かは judged.amended が持つ）。
    checks = reply.answers.filter((entry) => entry.answer !== null && entry.answer !== "text").map((entry) => ({ id: entry.id, answer: entry.answer, ...(entry.note ? { note: entry.note } : {}) }));
    route = { via: "chat", fromReply: true, quote: reply.block, entryId: found.entryId, entryAt: found.entryAt ?? null, quoteSha256: sha256(reply.block), verifiedAt: timestamp() };
  } else {
    page = await assertShownPage(root, pageOptions, version);
    const spec = await shownSpec(root, pageOptions, page);
    shown = version;
    checks = input.checks;
    const verified = await verifyHumanQuote(root, { quote: input.quote, env: process.env });
    if (!verified.ok) throw new Error(`approval create --via chat の合意の言葉を照合できません: ${verified.reason}\n次の手: ${verified.next}`);
    // 言葉の道は、一番新しく頁を作った時より後の発言に限る（同じ版の頁を作り直した時も、今までどおり、作り直した後の言葉だけ。
    // 言葉には版の字が無いので、最初に作った時刻では足りない。貼られた答えの道は、文に版の字があるので、最初に作った時刻で見る）。
    assertSpokenAfterShown(pageOptions, verified, { ...spec, createdAt: spec.lastShownAt, createdAtText: spec.lastShownAtText });
    await assertEntryNotReused(root, pageOptions, verified);
    // 人が頁の答えの文を会話に貼っている時は、言葉の道では記録せず、道具が読む道（--from-reply）へ回す。
    // 人の一番新しい答え（貼られた答え・board の差し戻し）が合意でない間も、言葉の道では記録しない。
    await assertWordsNotPastedReply(root, { session, quote: input.quote, version, items: built.items, spec, verified,
      returned: await latestBriefReturn(root, session, version), receiptRelative: briefReceiptPath(session) });
    route = { via: "chat", quote: input.quote, entryId: verified.entryId, entryAt: verified.entryAt ?? null, quoteSha256: verified.quoteSha256, verifiedAt: timestamp() };
  }
  const manifest = await intakeForSession(root, session);
  const intakeRelative = `docs/product/intake/${manifest.id}/intake.json`;
  const intakePath = pathInside(root, intakeRelative, "intake manifest");
  const receiptRelative = briefReceiptPath(session);
  const output = pathInside(root, receiptRelative);
  let receipt = null, result = null;
  // 錠は依頼の記録の錠（intake brief set と同じ錠。合意を書く間に台帳を変えさせない）。
  await withFileLock(intakePath, async () => {
    // 錠の中で頁を作り直し、人が見た版と比べる（見せた物 = 固定する物）。作り直す時に、台帳の「あなたの言葉」の行を、答えを記録した
    // 会話の記録で照らし直す（会話の記録に無い引用の行があれば、合意を記録せずに断る。board の道も会話の道も同じ）。
    const current = await buildDecisionPage(root, pageOptions);
    if (current.version !== shown || current.version !== version) throw briefChangedAfterShown(pageOptions, input.via, shown, current.version);
    const now = timestamp();
    // 貼られた答えに読めない行がある時: 何も記録せずに断る。ただし、今の版への前の合意があれば取り消してから断る
    // （今の版への一番新しい人の答えが合意でない時は、同じ版の前の合意を使えなくする）。
    if (input.fromReply && reply.problems.length) {
      const revoked = await revokeBriefAgreement(root, { receiptRelative, intakePath, version: current.version, now, reason: pastedRevokeReason(route.entryId) });
      throw new Error(`貼られた答えに読めない行があります: ${reply.problems.slice(0, 10).join("。")}。合意を記録しません。${revoked ? `前の骨子の合意（同じ版。${receiptRelative}）は取り消しました。` : ""}\n次の手: 頁の「答えをまとめる」でできた文を、書き換えずにそのまま貼ってもらってください（直しは頁の「直し」の欄に書きます）。AI が答えの文を書き直してはいけません。`);
    }
    // 貼られた答えが合意でない時（× か ？ か未回答がある・○ の項目に直しの文がある・人が文を足した・合意の行が無い）:
    // 合意にせず、読んだ答えを台帳に残す（受領証は作らない）。今の版への前の合意があれば取り消す（受領証の decision を revoked にする）。
    if (input.fromReply && !judged.agreed) {
      // 全部 ○・合意の行つきの答えに、人が文を足して貼り直した時も、同じく取り消す（道具は、足した文があいさつか直しかを見分けられない。
      // 足した文を出力に出し、反映が要るなら直して見せ直す、要らなければ頁でまとめた文だけを貼り直してもらえば合意に戻る、と人に伝えさせる）。
      const onlyAdded = reply.agreeLine && !judged.unanswered.length && !judged.revise.length && judged.added.length > 0;
      const revoked = await revokeBriefAgreement(root, { receiptRelative, intakePath, version: current.version, now, reason: pastedRevokeReason(route.entryId) });
      const ledger = await readJson(intakePath);
      const brief = ledger.brief && typeof ledger.brief === "object" && !Array.isArray(ledger.brief) ? ledger.brief : (ledger.brief = {});
      const added = judged.added.slice(0, BRIEF_REPLY_ADDED_LIMIT).map((line) => ([...line].length > BRIEF_REPLY_ADDED_LENGTH ? `${[...line].slice(0, BRIEF_REPLY_ADDED_LENGTH).join("")}…` : line));
      const record = { at: now, version: current.version, agreed: false, entryId: route.entryId, entryAt: route.entryAt, quoteSha256: route.quoteSha256,
        ...(pasted?.transcriptSha256 ? { transcriptSha256: pasted.transcriptSha256 } : {}), agreeLine: reply.agreeLine,
        // 見せ直す時の引き継ぎに使う: 人の発言の全文（次の頁を作る時に、会話の記録の同じ発言と照らし直す）と、この頁の項目ごとの中身の指紋。
        text: pasted.text, fingerprints: current.brief.itemFingerprints,
        // その時の整理した骨子の写し（見せ直しの頁が、直した骨子と比べて、足した物・消した物を出すのに使う）。
        ...(ledger.brief?.outline ? { outline: ledger.brief.outline } : {}),
        answers: reply.answers.map((entry) => ({ id: entry.id, answer: entry.answer, ...(entry.note ? { note: entry.note } : {}), ...(entry.proceed ? { proceed: true } : {}) })), ...(added.length ? { otherLines: added } : {}) };
      // 同じ発言を読み直した時は、記録を重ねない。
      const previous = (Array.isArray(brief.replies) ? brief.replies : []).filter((entry) => !(entry?.entryId === record.entryId && entry?.version === record.version));
      brief.replies = [...previous, record].slice(-BRIEF_REPLY_RECORD_LIMIT);
      // 上限で台帳から消える古い答え（合意でない答え。× の差し戻しの直しの文を含む）は、下で未整理の判断の候補に戻す。
      evicted = [...previous, record].slice(0, -BRIEF_REPLY_RECORD_LIMIT);
      await writeJson(intakePath, ledger);
      const nameOf = (id) => current.items.find((item) => item.id === id)?.name ?? id;
      const fix = `整理した骨子を直す（JSON のファイルを直して intake brief outline --id ${manifest.id} --file <そのパス>。人の言葉が増えた時は intake brief set で根拠も記録する）→ approval page --session ${session} --gate ${BRIEF_GATE} --write で頁を作り直す → 出力の tell の文を人に伝えて止まる → 貼られたら approval create --session ${session} --gate ${BRIEF_GATE} --via chat --from-reply`;
      const marked = judged.revise.some((entry) => entry.answer !== "ok");
      const fixedOk = judged.revise.some((entry) => entry.answer === "ok");
      const next = marked && !fixedOk && !added.length ? `× か ？ の項目を、人の直しの文に合わせて直して見せ直す: ${fix}。`
        : marked ? `× か ？ の項目と、○ の項目に書かれた直しの文・答えの前後に足された文（otherLines）を、人の文に合わせて反映して見せ直す: ${fix}。`
          // 項目の行を読めず（未回答になり）、足した文として読まれた行がある時: 行の頭に引用の印（> など）や字が付いた貼り付け・書き換えた貼り付け。
          : !fixedOk && added.length && judged.unanswered.length ? `未回答の項目があり、答えの前後に、項目の答えとして読めない行（otherLines）があります（項目の行の頭に引用の印「>」などの字が付いている時・行を書き換えた時も、その行は読めず、未回答になります）。人に、頁の「答えをまとめる」でできた文（1 行）を、書き換えずにそのまま貼り直してもらってください（AI が代わりに選ぶ・文を直して貼ることはしません）。otherLines が人の足した文で、骨子へ反映が要る事があれば、整理した骨子を直して見せ直す: ${fix}。`
          : fixedOk || added.length ? `全部 ○ ですが、${[fixedOk ? "○ の項目に直しの文があり" : "", added.length ? "答えの前後に人が足した文（otherLines）があり" : ""].filter(Boolean).join("、")}、合意にしていません（○ に添えた文や足した文は、合意の後どこにも入らないため）。その文を整理した骨子に反映して見せ直す: ${fix}。直しではない文（あいさつなど）で、○ のままでよい時は、人に、頁の直しの欄を空にして「答えをまとめる」でできた文だけを貼り直してもらう（AI が文を削って合意にしてはいけません）。`
            : judged.unanswered.length ? "未回答の項目があります。人に、同じ頁で全部の項目を選んでから「答えをまとめる」を押し直し、できた文を貼り直してもらってください（AI が代わりに選んではいけません）。"
              : "全部 ○ ですが、合意の行（この骨子で合意します。）がありません。人に、頁の「答えをまとめる」でできた文をそのまま貼ってもらってください（AI が合意の行を足してはいけません）。";
      result = { agreed: false, session, gate: BRIEF_GATE, version: current.version, entryId: route.entryId, recorded: `${intakeRelative}（brief.replies）`,
        // revise は直して見せ直す項目（× か ？ の項目と、○ なのに直しの文がある項目）。notes は気になった点の補足（合意を止めない。選んだ答えと一緒に記録する物）。
        revise: judged.revise.map((entry) => ({ id: entry.id, name: entry.name, answer: entry.mark, note: entry.note })),
        unanswered: judged.unanswered.map((id) => ({ id, name: nameOf(id) })),
        notes: reply.answers.filter((entry) => entry.note && !judged.revise.some((item) => item.id === entry.id)).map((entry) => ({ id: entry.id, name: nameOf(entry.id), note: entry.note })),
        // otherLines は人が足した文（同じ発言の見出しより前の行と、項目の行の間・合意の行の後の行）。
        ...(added.length ? { otherLines: added } : {}),
        ...(revoked ? { revoked: receiptRelative } : {}),
        // 全部 ○ の答えに足した文だけで取り消した時は、人に伝える事を先に言う（道具は、足した文があいさつか直しかを見分けられない）。
        next: `${!revoked ? "" : onlyAdded
          ? "足した文があるので、前の骨子の合意（同じ版）は取り消しました（intake expand は通りません）。人に、こう伝える:「足した文があるので、前の合意は取り消しました。足した文に反映が要るなら、直して見せ直します。要らなければ、頁でまとめた文だけを書き換えずに貼り直してもらえば、合意に戻ります」。"
          : "前の骨子の合意（同じ版）は取り消しました（一番新しい人の答えが合意でないため。intake expand は通りません）。"}${next}` };
      return;
    }
    // 誰に確かめるか（4 つの事）: 答えを省ける（省いた事は依頼した人に確かめる。道具の既定。会話の道も board の道も同じで、前の版の board が出した
    // 受領もそのまま通る）。AI の仮の割り当てがある骨子では省けない（AI が選んだ人を、人が見ないまま決まった事にしない。頁で答えてもらう）。
    const answeredIds = new Set((checks ?? []).map((check) => check.id));
    const askOmitted = current.items.filter((item) => item.ask === true && !answeredIds.has(item.id)).map((item) => item.id);
    if (askOmitted.length && !briefAskOmittable(current.brief.sheet)) {
      throw new Error(`誰に確かめるか（${askOmitted.join("・")}）の答えがありません。この骨子には、AI が仮に割り当てた人がいるので、省けません（AI が選んだ人を、人が見ないまま決まった事にしないため）。合意を記録しません。\n次の手: 骨子の 1 枚（HTML の頁）で答えてもらい、「答えをまとめる」でできた文を会話に貼ってもらって、approval create --session ${session} --gate ${BRIEF_GATE} --via chat --from-reply で記録してください。`);
    }
    assertBoardChecks(BRIEF_GATE, current.items.filter((item) => !askOmitted.includes(item.id)), checks, input.via);
    const nameless = (checks ?? []).filter((check) => !check.note && current.items.some((item) => item.ask === true && item.id === check.id && item.choices.some((choice) => choice.other === true && choice.value === check.answer))).map((check) => check.id);
    if (nameless.length) {
      throw new Error(`誰に確かめるか（${nameless.join("・")}）で「ほかの人」が選ばれていますが、名前がありません。合意を記録しません。\n次の手: 骨子の 1 枚（HTML の頁）で、その人の名前を書いてもらい、「答えをまとめる」でできた文を会話に貼ってもらって、approval create --session ${session} --gate ${BRIEF_GATE} --via chat --from-reply で記録してください。`);
    }
    // ○ の項目に添えた文（board の書き添え）は、合意の後どこにも入らないので、合意にしない（気になった点の補足は、選んだ答えと一緒に記録する）。
    // 人が頁で「この直しを入れて進める」を選んで貼った項目（○（直しを入れて進める） / 文）だけは、直しの文つきで合意にする
    // （道具が人の発言から読んだ時だけ。board の書き添えと、会話の言葉の道の --check には、この形が無い）。
    const amendedIds = new Set(input.fromReply ? judged.amended.map((entry) => entry.id) : []);
    const noted = (checks ?? []).filter((check) => check.note && !amendedIds.has(check.id) && current.items.find((item) => item.id === check.id)?.kind !== "choice").map((check) => check.id);
    if (noted.length) {
      throw new Error(`○ の項目に直しの文（書き添え）があります: ${noted.slice(0, 10).join("、")}。添えた文は合意の後どこにも入らないので、合意を記録しません。\n次の手: ${input.via === "board"
        ? "board の骨子の 1 枚で、直しのある項目を × にして差し戻すか、○ のままでよければ書き添えを空にして合意のボタンを押し直してください。直しを入れてそのまま進める時は、骨子の 1 枚（HTML の頁）で「この直しを入れて進める」を選び、「答えをまとめる」でできた文を会話に貼ってください。"
        : `整理した骨子に反映して、${pageCommand(pageOptions)} で頁を作り直し、人に見せ直してください。`}`);
    }
    // 引き継いだ項目: 見せ直しの頁が先に選んでおいた答え（前の答え）のまま、人が貼った項目（人が開いて変えた項目は数えない）。
    const carriedIds = !input.fromReply ? [] : (current.brief.carried ?? []).filter((entry) => {
      const check = checks.find((item) => item.id === entry.id);
      return Boolean(check) && check.answer === entry.answer && (current.items.find((item) => item.id === entry.id)?.kind === "choice" || !check.note);
    }).map((entry) => entry.id);
    const amendments = amendedIds.size ? judged.amended.map((entry) => ({ id: entry.id, name: entry.name, note: entry.note })) : [];
    const sheet = { ...agreedSheet(current.brief.sheet, checks),
      // 人が骨子の 1 枚の成功の姿の欄に書いた文（道具が人の発言から読んだ時だけ）。展開が成功の姿として使い、同じ問いの未決を立てない。
      ...(input.fromReply && successText && current.brief.sheet.success ? { success: { text: successText, written: BRIEF_SUCCESS_WRITTEN } } : {}) };
    receipt = { schemaVersion: 1, sessionId: session, gate: BRIEF_GATE, decision: "approved", actor: cleanInline(options.actor) || DEFAULT_HUMAN_LABEL, evidence: options.evidence,
      artifactHashes: {}, decidedAt: now, provenance: "human-decision-record; actor is not authenticated by this local command",
      intakeId: manifest.id, briefVersion: current.version,
      // 合意した骨子の中身。brief は台帳の項目ごとの根拠の行、briefSheet は人が確かめた整理（ひとこと・使われ方・範囲・項目ごとの受け取り・
      // ○ の仮定・気になった点の答え）。展開（intake expand）は依頼の記録の台帳を版で照らして使う。
      brief: current.brief.ledger, briefSheet: sheet,
      route, pageVersion: shown, checks,
      // amendments は、人が頁で「この直しを入れて進める」を選んだ項目と直しの文。carried は、見せ直しの頁で前の答えを引き継いだ項目の ID。
      ...(amendments.length ? { amendments } : {}), ...(carriedIds.length ? { carried: carriedIds } : {}) };
    let written = null;
    if (receipt.evidence) receipt.artifactHashes[receipt.evidence] = await fileHash(root, receipt.evidence);
    else {
      const evidencePath = `${CHAT_EVIDENCE_DIRECTORY}/${session}-${BRIEF_GATE}-${compactTimestamp()}.md`;
      const text = chatEvidenceText(pageOptions, route, shown, page, checks);
      assertNoSecrets(text);
      await atomicWrite(pathInside(root, evidencePath), text);
      written = evidencePath;
      receipt.evidence = evidencePath;
      receipt.artifactHashes[evidencePath] = await fileHash(root, evidencePath);
    }
    try {
      // board の受領は書く直前に消す（同じ受領で 2 度目は通らない）。
      if (input.via === "board") await removeGateBoardDecision(root, input.receipt);
    } catch (error) {
      if (written) await unlink(pathInside(root, written)).catch(() => {});
      throw error;
    }
    await writeJson(output, receipt);
    // 台帳にも、人が確かめた仮定と選んだ答えを、発言の ID（会話の道）と一緒に残す（版には入らない。正は受領証）。
    const ledger = await readJson(intakePath);
    if (ledger.brief && typeof ledger.brief === "object" && !Array.isArray(ledger.brief)) {
      ledger.brief.confirmed = { version: current.version, decidedAt: now, via: route.via, ...(route.entryId ? { entryId: route.entryId, entryAt: route.entryAt } : {}), receipt: receiptRelative,
        assumptions: sheet.assumptions.map((entry) => ({ id: entry.id, text: entry.text, confirmed: entry.confirmed })),
        concerns: sheet.concerns.map((entry) => ({ id: entry.id, question: entry.question, answer: entry.label, ask: entry.ask, ...(entry.note ? { note: entry.note } : {}), chosen: entry.chosen })),
        // 直しを入れて進める項目と直しの文（人が頁で選んで貼った物。正は受領証の route.quote と checks の note）。
        ...(amendments.length ? { amendments } : {}), ...(carriedIds.length ? { carried: carriedIds } : {}) };
      // 直しのある合意: 合意した整理した骨子の写しを残す（この後に AI が整理した骨子を直す。展開が、写しと直した骨子の違いを全部、人に確かめる）。
      // 直しの無い合意では、前の合意の写しを残さない。
      if (amendments.length) ledger.brief.agreed = { version: current.version, outline: ledger.brief.outline };
      else delete ledger.brief.agreed;
      await writeJson(intakePath, ledger);
    }
    if (input.fromReply) {
      result = { agreed: true, session, gate: BRIEF_GATE, version: current.version, entryId: route.entryId, receipt: receiptRelative,
        confirmedAssumptions: sheet.assumptions.map((entry) => ({ id: entry.id, text: entry.text })),
        // 気になった点の補足（note）は、選んだ答えと一緒に残す。○ の項目の直しの文・足された文のある答えは、ここへ来ない（合意にしない）。
        chosen: sheet.concerns.map((entry) => ({ id: entry.id, question: entry.question, answer: entry.label, ...(entry.note ? { note: entry.note } : {}) })),
        // amendments は、人が「この直しを入れて進める」を選んだ項目と直しの文（合意の後に、AI が整理した骨子へ入れる）。
        ...(amendments.length ? { amendments } : {}),
        // carried は、見せ直しの頁で前の答えを引き継いだ項目の ID（人が変えなかった物）。
        ...(carriedIds.length ? { carried: carriedIds } : {}),
        // tell は、待つ前に人にそのまま伝える 1 文（これから何を作り、どれくらい待つか）。
        tell: BRIEF_AGREED_TELL,
        next: amendedIds.size
          ? `${BRIEF_AGREED_TELL_STEP}直しの文（amendments）を、書かれた事だけ整理した骨子に入れて記録し直す（JSON のファイルを直して intake brief outline --id ${manifest.id} --file <そのパス>。頼まれていない所は変えない。人の言葉が増えた時も、台帳の行は変えない）→ intake expand --id ${manifest.id} で要件の正本の組を作る（展開が、合意した骨子と直した骨子の違いを全部、人に確かめる問いにする）。`
          : `${BRIEF_AGREED_TELL_STEP}intake expand --id ${manifest.id} で要件の正本の組を作る。` };
    }
  });
  if (result) {
    // 貼られた答えを記録できた時（合意の受領証か、合意でない答えの記録）は、その発言に「記録済み」の印を付ける（会話の終わりの点検が、
    // 同じ答えを判断の台帳へもう一度求めないため）。人が答えの前後に足した文に、会話で決まったことの印がある時は付けない。
    if (pasted && judged) {
      const { markRecordedAnswers, reopenRecordedAnswers } = await import("./decision-ledger.mjs");
      const note = await markRecordedAnswers(root, [{ transcriptSha256: pasted.transcriptSha256, entryId: pasted.entryId, entryAt: pasted.entryAt, text: pasted.text,
        leftover: judged.added, by: "approval" }]).catch(() => null);
      if (note) result = { ...result, decisionNote: note };
      // 合意でない答えの記録が上限で消えた時: その発言の印を外し、未整理の候補に戻す（合意の受領証に入った答えは、この記録に無いので対象外）。
      const gone = evicted.filter((entry) => typeof entry?.entryId === "string" && typeof entry?.transcriptSha256 === "string");
      if (gone.length) {
        const reopened = await reopenRecordedAnswers(root, gone.map((entry) => ({ transcriptSha256: entry.transcriptSha256, entryId: entry.entryId, entryAt: entry.entryAt ?? null, gone: true })))
          .catch(() => gone.map(() => ({ lost: true, candidate: null, decision: null, failed: true })));
        // 候補に戻せなかった時は、記録は書いた後なので、出力で知らせて終了コードを 1 にする。
        const stuck = gone.filter((entry, at) => reopened[at]?.failed).map((entry) => entry.entryId);
        if (stuck.length) {
          process.exitCode = 1;
          result = { ...result, droppedRepliesFailed: `古い頁の答え（合意でない答え）の記録が上限で消えたが、候補に戻せなかった（発言 ${stuck.join(", ")}）。直しの文で、まだ反映していない物があれば decision add で残す。` };
        }
        const dropped = gone.map((entry, at) => ({ entryId: entry.entryId, candidate: reopened[at]?.candidate ?? null })).filter((entry) => entry.candidate);
        if (dropped.length) result = { ...result, droppedReplies: dropped,
          droppedRepliesNote: `古い頁の答え（合意でない答え）の記録が上限で消えた。判断の台帳に残す（decision add --candidate <番号>）か、残さない理由を書く（decision skip --candidate <番号> --reason "…"）。候補: ${dropped.map((entry) => entry.candidate).join(", ")}` };
      }
    }
    console.log(JSON.stringify(result, null, 2));
    return receipt ?? result;
  }
  console.log(output);
  // 会話に文で答えた道（--via chat --quote）: stdout は受領証のパスのまま、待つ前に人に伝える 1 文と次の手を stderr に出す。
  // board の道は board のボタンが打つので出さない（AI が読む出力ではない）。
  if (receipt && input.via === "chat") for (const line of briefAgreedLines(receipt.intakeId)) console.error(line);
  return receipt;
}
