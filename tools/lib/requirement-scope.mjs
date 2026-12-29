// 承認した範囲の確かめ（関門 requirement-scope）。形 3 の作るものの決定（product-intent）の受領証が、共有の正本の行の差か、
// 製品全体の決まりの行（受領証の productRows が固定した行）の差だけで要確認になったまとまりを、人が差の行だけを見て確かめ直す。
// 作業記録が完了していても受ける。
// - requirementScopePlan: 頁と承認が同じ物を見る計画（受ける条件・差の行の項目・頁の版）。断る時は理由と次の手の文で投げる。
// - createRequirementScopeApproval: 会話の道（--via chat）だけの承認。product-intent.json と作業記録のファイルは書き換えず、
//   work/approvals/<作業記録>/requirement-scope-<時刻>.json に確かめの受領証を書く。錠は作業記録ごとの専用の錠。
// 範囲の点検（requirements-approval.mjs の approvalScopeStatus）は、使える最新の確かめの受領証があればその範囲と比べる。
import { createHash } from "node:crypto";
import { readdir, readFile, unlink } from "node:fs/promises";
import process from "node:process";
import {
  assertBoardChecks, assertShownPage, assertSpokenAfterShown, CHAT_EVIDENCE_DIRECTORY, changedAfterShown, chatEvidenceText, REQUIREMENT_SCOPE_GATE, routeInput, shownSpec,
} from "./approval.mjs";
import { verifyHumanQuote } from "./human-route.mjs";
import {
  comparedReceipt, cumulativeConfirmedKeys, isProductProseKey, latestScopeConfirmation, NEXT_STEPS, readScopeConfirmations, REQUIREMENT_SET_DIRECTORY, requirementApprovalStatus, requirementConfirmationScope,
  requirementProductRows, requirementScopeRows, requirementScopesStatus, SCOPE_CONFIRMATION_FILE, sessionStatusOf,
} from "./requirements-approval.mjs";
import { compareCodePoints, downstreamOf, parseRequirementSet, readRequirementSources } from "./requirements-model.mjs";
import { assertNoSecrets, atomicWrite, cleanInline, compactTimestamp, exists, pathInside, redact, SESSION_ID, timestamp, withFileLock, writeJson } from "./shared.mjs";
import { fileHash } from "./evidence.mjs";

export { REQUIREMENT_SCOPE_GATE };
// 頁の項目（差の行）の上限。超える時は頁を作らず、作るものの決定の取り直しへ案内する。
export const SCOPE_ITEM_LIMIT = 200;
export const SCOPE_PAGE_METHOD = "requirement-scope-page/1";
const CHANGE_LABEL = Object.freeze({ added: "増えた", changed: "変わった", removed: "消えた" });
const TEXT_LIMIT = 400;
const DEFAULT_HUMAN_LABEL = "user";
const INTAKE_APPROVE = "node tools/harness.mjs intake approve --id <依頼の ID> を人の承認の言葉で打ち、作るものの決定を取り直してください";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const short = (value) => { const text = redact(String(value ?? "")).replace(/\s+/g, " ").trim(); return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text; };
const refuse = (reason, next) => new Error(`承認した範囲の確かめを受けません: ${reason}。\n次の手: ${next}`);

/** 差の行の項目 ID（行の鍵の sha256 の先頭 16 桁）。 */
export const scopeItemId = (key) => `row-${sha256(String(key)).slice(0, 16)}`;

// 変更の記録の本文から、見出し 2 の節の中身を取り出す（無ければ null）。
function sectionText(text, name) {
  const lines = String(text).replaceAll("\r\n", "\n").split("\n");
  const start = lines.findIndex((line) => new RegExp(`^##\\s+${name}\\s*$`).test(line));
  if (start < 0) return null;
  const body = [];
  for (const line of lines.slice(start + 1)) { if (/^#{1,2}\s/.test(line)) break; body.push(line); }
  return body.join("\n").trim();
}

// 変更の記録の「承認」の節の表の最後の行（人が決めるまでは「まだ承認していない」の 1 行）。
function approvalState(text) {
  const section = sectionText(text, "承認");
  if (section === null) return "承認の節がありません";
  const rows = section.split("\n").filter((line) => line.trim().startsWith("|")).map((line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim()));
  const data = rows.slice(1).filter((cells) => !cells.every((cell) => /^:?-+:?$/.test(cell)));
  return data.length ? data.at(-1).join("・") : (section.trim() ? section.trim() : "表がありません");
}

// 行の今の中身（列の名前と値の組）。
function rowText(row) {
  if (!row) return "ありません（消えた行）";
  const place = [row.document, row.h2, row.h3].filter(Boolean).join(" / ");
  const cells = row.cells.map((cell, index) => (row.header[index] ? `${row.header[index]}=${cell}` : cell)).join("、");
  return short(`${place}: ${cells}`);
}

/**
 * 頁と承認が同じ物を見る計画。受けない時は理由と次の手の文で投げる。
 * @returns {Promise<{ session: string, receipt: object, basedOn: string, base: null|{ path: string, sha256: string }, scopes: object[],
 *   diff: { id: string, key: string, change: string, units: string[] }[], items: object[], version: string, shown: Record<string, string> }>}
 */
export async function requirementScopePlan(root, session) {
  if (typeof session !== "string" || !SESSION_ID.test(session)) throw new Error("承認した範囲の確かめには --session に作業記録の ID を 1 つ指定してください。");
  const receiptPath = `work/approvals/${session}/product-intent.json`;
  let bytes, receipt;
  try { bytes = await readFile(pathInside(root, receiptPath)); }
  catch { throw refuse(`作業記録 ${session} に作るものの決定の受領証（${receiptPath}）がありません`, INTAKE_APPROVE); }
  try { receipt = JSON.parse(bytes.toString("utf8")); }
  catch { throw refuse(`作るものの決定の受領証（${receiptPath}）が読めません`, `受領証を git で戻すか、${INTAKE_APPROVE}`); }
  if (!receipt || typeof receipt !== "object" || receipt.gate !== "product-intent" || receipt.sessionId !== session) throw refuse(`作るものの決定の受領証（${receiptPath}）の形が違います`, INTAKE_APPROVE);
  if (!Array.isArray(receipt.requirementScopes) || !receipt.requirementScopes.length) {
    throw refuse("作るものの決定の受領証に承認した範囲（requirementScopes）がありません（形 3 の要件の組の承認でない）", INTAKE_APPROVE);
  }
  if (!await comparedReceipt(root, session, receipt)) {
    const reason = receipt.decision === "revoked"
      ? (await sessionStatusOf(root, session)) === "active" ? "作業記録が進行中で、作るものの決定は取り消されています（答えを変えた後は取り直しで確かめます）" : "作るものの決定は移行で取り消され、依頼は新しい作業記録へ移っています"
      : `作るものの決定の受領証の decision が ${String(receipt.decision).slice(0, 20)} です`;
    throw refuse(reason, INTAKE_APPROVE);
  }
  const dir = pathInside(root, REQUIREMENT_SET_DIRECTORY);
  if (!await exists(dir)) throw refuse(`要件の正本の組（${REQUIREMENT_SET_DIRECTORY}）がありません`, INTAKE_APPROVE);
  const sources = await readRequirementSources(dir);
  const model = parseRequirementSet(sources);
  const basedOn = sha256(bytes);
  const base = await latestScopeConfirmation(root, session, receipt, bytes);
  const baseline = base ? base.receipt.requirementScopes : receipt.requirementScopes;
  const status = requirementScopesStatus(model, baseline);
  if (status.state === "current") throw refuse("承認した範囲は今の正本と同じで、確かめる差がありません", "要確認でなければ、この関門は要りません");
  const unreadable = status.units.find((unit) => unit.error);
  if (unreadable) throw refuse(`承認したまとまり ${unreadable.unit} が読めません（${short(unreadable.error)}）`, INTAKE_APPROVE);
  const documentIds = [...new Set([...status.unitDocument.changed, ...status.unitDocument.added, ...status.unitDocument.removed])];
  if (documentIds.length) throw refuse(`まとまりの文書の行が変わっています（${documentIds.slice(0, 20).join("、")}）。まとまりの中身が変わった時は範囲の確かめでは受けません`, INTAKE_APPROVE);
  if (status.unrecorded.length) throw refuse(`変更の記録に触れた ID が書かれていない差があります（${status.unrecorded.slice(0, 20).join("、")}）`, NEXT_STEPS.unrecorded);
  for (const scope of baseline) {
    const blockers = await requirementApprovalStatus(root, scope.unit);
    if (blockers.stopping.length) throw refuse(`まとまり ${scope.unit} の承認を止める未決が ${blockers.stopping.length} 件あります（${blockers.stopping.map((row) => row.id).slice(0, 20).join("、")}）`, `${NEXT_STEPS.screen}。未決が閉じたら頁を作り直してください`);
  }
  // 差の行（共有の正本の行だけ。鍵ごとに 1 つ。まとまりをまたいで同じ鍵は 1 つにまとめる）。
  const byKey = new Map();
  const heavyAdded = new Map();
  for (const unit of status.units) {
    if (unit.state === "current") continue;
    for (const change of ["added", "changed", "removed"]) {
      for (const key of unit.shared[change]) {
        const entry = byKey.get(key) ?? { id: scopeItemId(key), key, change, units: [] };
        if (!entry.units.includes(unit.unit)) entry.units.push(unit.unit);
        byKey.set(key, entry);
      }
    }
    // 製品全体の決まりの行: 承認の時に固定した行が変わった・消えた物と、変わった行に数える追加（同じ名前の行・重い観点の非機能の行）。
    // 行が変わった・消えた表に承認の後に足された行（shown）も、今の中身つきで出す（消して別の名前で足す書き換えを人が見られるようにし、
    // 確かめの受領証でその行を固定する）。ほかの表に足されただけの行は止めないので、頁に出さない。
    for (const [change, keys] of [["changed", unit.product?.changed ?? []], ["removed", unit.product?.removed ?? []], ["added", unit.product?.shown ?? []]]) {
      for (const key of keys) {
        const entry = byKey.get(key) ?? { id: scopeItemId(key), key, change, units: [], product: true };
        if (!entry.units.includes(unit.unit)) entry.units.push(unit.unit);
        byKey.set(key, entry);
      }
    }
    for (const [key, same] of Object.entries(unit.product?.heavy ?? {})) heavyAdded.set(key, [...new Set([...(heavyAdded.get(key) ?? []), ...same])]);
  }
  const productKeys = new Set([...byKey.values()].filter((entry) => entry.product).map((entry) => entry.key));
  // 製品全体の決まりの行の、頁での変わり方の言い方（足された行は、どの表に足されたかが分かる言い方にする）。
  const tableOf = (key) => currentRows.get(key)?.h2 ?? "同じ表";
  const changeLabel = (entry) => (!productKeys.has(entry.key) ? CHANGE_LABEL[entry.change]
    : heavyAdded.has(entry.key) ? "承認の後に足された重い観点の行"
      : entry.change === "added" ? `「${tableOf(entry.key)}」の表に承認の後に足された行` : CHANGE_LABEL[entry.change]);
  const diff = [...byKey.values()].map(({ product, ...entry }) => entry).sort((a, b) => compareCodePoints(a.key, b.key));
  if (!diff.length) throw refuse("承認した範囲の指紋が違いますが、差の行を出せません", INTAKE_APPROVE);
  if (diff.length > SCOPE_ITEM_LIMIT) throw refuse(`差の行が ${diff.length} 件あり、上限 ${SCOPE_ITEM_LIMIT} 件を超えます`, INTAKE_APPROVE);
  // 固定する範囲は、確かめの元から見た形（元と変わっていないと見た行は、元の指紋のまま。差の行だけが新しい指紋になる）。
  const scopes = baseline.map((scope) => requirementConfirmationScope(model, scope));
  // 断る条件の入力（変更の記録の全文と、未決の文書の全文）の指紋。頁を見せた後に変わると版が変わる。
  const changeSources = sources.filter((source) => source.path.startsWith("変更/")).sort((a, b) => compareCodePoints(a.path, b.path));
  const issueDocuments = new Set(model.documents.filter((document) => document.part === "未決").map((document) => document.path));
  const inputs = {
    changes: changeSources.map((source) => ({ path: source.path, sha256: sha256(source.text) })),
    issues: sources.filter((source) => issueDocuments.has(source.path)).sort((a, b) => compareCodePoints(a.path, b.path)).map((source) => ({ path: source.path, sha256: sha256(source.text) })),
  };
  const version = sha256(JSON.stringify({ method: SCOPE_PAGE_METHOD, session, basedOn, base: base?.sha256 ?? null, scopes, diff, inputs }));
  // 項目（差の行ごと）。事実は道具が埋める。
  const currentRows = new Map();
  for (const scope of baseline) for (const [key, row] of Object.entries(requirementScopeRows(model, scope.unit))) if (!currentRows.has(key)) currentRows.set(key, row);
  // 製品全体の決まりの行の今の中身（固定した鍵は、今の結び方に関わらず番号で引く）と、背景と目的の今の文。
  let productProse = [];
  for (const scope of baseline) {
    if (!productKeys.size) break;
    const product = requirementProductRows(model, scope.unit, [...productKeys]);
    productProse = product.prose;
    for (const [key, row] of Object.entries(product.rows)) if (productKeys.has(key) && !currentRows.has(key)) currentRows.set(key, row);
  }
  const items = diff.map((entry) => {
    const id = /^[A-Z]+-\d+$/.test(entry.key) ? entry.key : null;
    const downstream = id ? downstreamOf(model, [id]) : [];
    const records = id ? changeSources.filter((source) => (model.changes ?? []).some((change) => change.path === source.path && change.touches.some((touch) => touch.id === id))) : [];
    const facts = [
      `行の鍵: ${short(entry.key)}`,
      `まとまり: ${entry.units.join("、")}`,
      `変わり方: ${changeLabel(entry)}`,
      ...(!productKeys.has(entry.key) ? []
        : heavyAdded.has(entry.key) ? [`どの行か: 製品全体の決まりの非機能の表に、承認の後に足された重い観点の行（承認の時には無かった）。同じ観点の承認済みの行: ${heavyAdded.get(entry.key).length ? heavyAdded.get(entry.key).join("、") : "ありません（消したか、承認の時から無い）"}。承認済みの値を打ち消していないかを見る。確かめると、この行を今の中身で固定する`]
          : entry.change === "added" ? [`どの行か: 製品全体の決まりの「${tableOf(entry.key)}」の表に、承認の後に足された行（承認の時には無かった）。同じ表の行が変わったか消えたので、代わりに入った行でないかを見る。確かめると、この行を今の中身で固定する`]
            : ["どの行か: 製品全体の決まり（承認の時に固定した行。承認の頁には出ていない）。前の中身は受領証に残らないので、git の差分で見る"]),
      `今の行: ${rowText(currentRows.get(entry.key))}`,
      ...(productKeys.has(entry.key) && isProductProseKey(entry.key) && !currentRows.has(entry.key) ? [`今の「背景と目的」の文: ${productProse.length ? short(productProse.join(" ／ ")) : "ありません"}`] : []),
      `下流の要確認: ${downstream.length ? downstream.join("、") : "無し"}`,
      ...(records.length ? records.map((source) => {
        const change = model.changes.find((candidate) => candidate.path === source.path);
        return `変更の記録 ${source.path}: 題 ${short(change?.title ?? "無し")}。何を変えるか: ${short(sectionText(source.text, "何を変えるか") ?? "節がありません")}。承認の表: ${short(approvalState(source.text))}`;
      }) : ["変更の記録: この行に触れた記録はありません"]),
    ];
    return { id: entry.id, kind: "check", label: `${productKeys.has(entry.key) ? "製品全体の決まりの行" : "共有の正本の行"} ${short(entry.key)}（${changeLabel(entry)}）を確かめた`, facts };
  });
  const shown = { [receiptPath]: basedOn, ...(base ? { [base.path]: base.sha256 } : {}) };
  // 確かめた鍵の累積（前の確かめの累積と今回の差の鍵の和）と、前の確かめ（鎖）。照合は requirements-approval.mjs の validScopeConfirmation。
  const confirmedKeys = cumulativeConfirmedKeys(base?.receipt?.confirmedKeys, diff);
  const previousConfirmation = base ? { path: base.path, sha256: base.sha256 } : null;
  return { session, receipt, basedOn, base: previousConfirmation, previousConfirmation, confirmedKeys, scopes, diff, items, version, shown };
}

// 同じ人の発言を、どの作業記録の確かめの受領証でも使っていないか（1 つの発言で記録できるのは 1 つの作業記録の 1 回だけ）。
async function assertEntryUnused(root, session, verified) {
  let sessions = [];
  try { sessions = (await readdir(pathInside(root, "work/approvals"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { sessions = []; }
  for (const name of sessions) {
    if (!SESSION_ID.test(name)) continue;
    for (const entry of await readScopeConfirmations(root, name)) {
      if (entry.value?.route?.entryId === verified.entryId) {
        throw new Error(`照合した人の発言（${verified.entryId}）は、承認した範囲の確かめ（${entry.path}）で既に使いました。同じ発言で 2 度記録しません。\n次の手: node tools/harness.mjs approval page --session ${session} --gate ${REQUIREMENT_SCOPE_GATE} --write で控えの頁を人に見せ直し、その後の人の承認の言葉で記録してください。`);
      }
    }
  }
}

/** 承認した範囲の確かめを、人の会話の言葉で記録する（approval create --gate requirement-scope --via chat）。 */
export async function createRequirementScopeApproval(root, options) {
  assertNoSecrets(JSON.stringify(options));
  const input = routeInput(options);
  if (input.via !== "chat") throw new Error(`承認した範囲の確かめは会話の道（--via chat --quote "人の承認の言葉そのまま" --check 項目ID=ok）だけで記録します。board のボタンでは受けません。`);
  const session = cleanInline(options.session);
  if (!session || !SESSION_ID.test(session)) throw new Error("approval create requires --session.");
  for (const [key, flag] of [["artifact", "--artifact"], ["ui_contract", "--ui-contract"], ["evidence", "--evidence"]]) {
    if (options[key] !== undefined) throw new Error(`承認した範囲の確かめの承認では ${flag} を指定できません（見せる物と証拠は道具が決めます）。`);
  }
  const pageOptions = { session, gate: REQUIREMENT_SCOPE_GATE };
  const plan = await requirementScopePlan(root, session);
  const page = await assertShownPage(root, pageOptions, plan.version);
  const spec = await shownSpec(root, pageOptions, page);
  const verified = await verifyHumanQuote(root, { quote: input.quote, env: process.env });
  if (!verified.ok) throw new Error(`approval create --via chat の承認の言葉を照合できません: ${verified.reason}\n次の手: ${verified.next}`);
  assertSpokenAfterShown(pageOptions, verified, spec);
  await assertEntryUnused(root, session, verified);
  const route = { via: "chat", quote: input.quote, entryId: verified.entryId, entryAt: verified.entryAt ?? null, quoteSha256: verified.quoteSha256, verifiedAt: timestamp() };
  // 錠は作業記録ごとの専用の錠（作業記録のファイルの錠は使わない）。
  const lockPath = pathInside(root, `work/approvals/${session}/${REQUIREMENT_SCOPE_GATE}`);
  let receipt;
  await withFileLock(lockPath, async () => {
    // 錠の中で計画を作り直し、人が見た頁の版と比べる（見せた物 = 固定する物）。
    const current = await requirementScopePlan(root, session);
    if (current.version !== plan.version) throw changedAfterShown(pageOptions, "chat", plan.version, current.version);
    assertBoardChecks(REQUIREMENT_SCOPE_GATE, current.items, input.checks, "chat");
    await assertEntryUnused(root, session, verified);
    const stamp = compactTimestamp();
    let name = `${REQUIREMENT_SCOPE_GATE}-${stamp}.json`;
    for (let count = 2; await exists(pathInside(root, `work/approvals/${session}/${name}`)); count += 1) name = `${REQUIREMENT_SCOPE_GATE}-${stamp}-${count}.json`;
    if (!SCOPE_CONFIRMATION_FILE.test(name)) throw new Error(`確かめの受領証の名前が作れません: ${name}`);
    const evidencePath = `${CHAT_EVIDENCE_DIRECTORY}/${session}-${REQUIREMENT_SCOPE_GATE}-${stamp}.md`;
    const text = chatEvidenceText(pageOptions, route, plan.version, page, input.checks);
    assertNoSecrets(text);
    await atomicWrite(pathInside(root, evidencePath), text);
    try {
      receipt = {
        schemaVersion: 1, sessionId: session, gate: REQUIREMENT_SCOPE_GATE, decision: "approved", actor: cleanInline(options.actor) || DEFAULT_HUMAN_LABEL, evidence: evidencePath,
        artifactHashes: { [evidencePath]: await fileHash(root, evidencePath), ...current.shown }, decidedAt: timestamp(),
        provenance: "human-decision-record; actor is not authenticated by this local command",
        basedOn: current.basedOn, previousConfirmation: current.previousConfirmation, confirmedKeys: current.confirmedKeys,
        requirementScopes: current.scopes, scopeDiff: current.diff.map(({ id, key, change }) => ({ id, key, change })),
        route, pageVersion: current.version, checks: input.checks,
      };
      await writeJson(pathInside(root, `work/approvals/${session}/${name}`), receipt);
    } catch (error) {
      await unlink(pathInside(root, evidencePath)).catch(() => {});
      throw error;
    }
    receipt.path = `work/approvals/${session}/${name}`;
  });
  console.log(pathInside(root, receipt.path));
  const { path, ...stored } = receipt;
  return { ...stored, path };
}
