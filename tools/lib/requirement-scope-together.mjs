// 承認した範囲の確かめを、要確認の依頼の全部について 1 枚の頁・人の 1 回の返事で行う道（approval page / create --gate requirement-scope --all）。
// 製品全体の決まり（権限・費用など）を 1 行直すと、承認済みの依頼の数だけ同じ差の頁と返事が要るのを、1 回にまとめる。
// - 単位は今までどおり作業記録 1 つ。計画（requirement-scope.mjs の requirementScopePlan）も、確かめの受領証の形・置き場・錠も、1 件の道と同じ。
// - 束の版は、含める作業記録の計画の版を束ねた指紋。書く直前に、全部の錠の中で全部の計画を作り直し、1 つでも変われば何も書かずに断る。
// - 人の 1 つの発言は、同じ束の版（受領証の pageVersion が束の版）の受領証どうしだけで共有する。別の頁・別の束・1 件の道では使えない。
// - 束に入れない物: 1 件の道の計画が断る物（まとまりの文書の差・止める未決・変更の記録の無い差など）と、元の承認の人が違う物。頁に理由と別の手を書く。
// - 受領証に欄は足さない（束の版は pageVersion に、束で確かめた事は証拠のファイルに残す）。前の版の道具も今までどおり読める。
import { createHash } from "node:crypto";
import { readdir, readFile, unlink } from "node:fs/promises";
import process from "node:process";
import {
  assertBoardChecks, assertSpokenAfterShown, CHAT_EVIDENCE_DIRECTORY, changedAfterShown, chatEvidenceText, DECISION_PAGE_DIRECTORY, REQUIREMENT_SCOPE_GATE, routeInput, shownSpec,
} from "./approval.mjs";
import { ANSWER_GUIDE, escapeHtml, shownFiles, STATIC_PAGE_CSP } from "./decision-page.mjs";
import { verifyHumanQuote } from "./human-route.mjs";
import { requirementScopePlan, SCOPE_ITEM_LIMIT } from "./requirement-scope.mjs";
import { saveScopeRows } from "./requirement-scope-rows.mjs";
import { approvalScopeStatus, readScopeConfirmations, SCOPE_CONFIRMATION_FILE, SCOPE_TOGETHER_CREATE_COMMAND, SCOPE_TOGETHER_PAGE_COMMAND, scopeApproverName, splitByApprover } from "./requirements-approval.mjs";
import { compareCodePoints } from "./requirements-model.mjs";
import { assertNoSecrets, atomicWrite, cleanInline, compactTimestamp, exists, pathInside, redact, SESSION_ID, timestamp, withFileLock, writeJson } from "./shared.mjs";
import { fileHash } from "./evidence.mjs";

export const SCOPE_TOGETHER_METHOD = "requirement-scope-together-page/1";
export const SCOPE_TOGETHER_LABEL = "承認した範囲の確かめ（まとめて）";
// 控えの頁の名前の頭（作業記録ごとの頁は「<作業記録>-<関門>-<版>」。こちらは作業記録を持たない）。
const PAGE_PREFIX = `${REQUIREMENT_SCOPE_GATE}-together-`;
const DEFAULT_HUMAN_LABEL = "user";
const REFUSAL_HEAD = "承認した範囲の確かめを受けません: ";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const singlePageCommand = (session) => `node tools/harness.mjs approval page --session ${session} --gate ${REQUIREMENT_SCOPE_GATE} --write`;
const singleCreateCommand = (session) => `node tools/harness.mjs approval create --session ${session} --gate ${REQUIREMENT_SCOPE_GATE} --via chat --quote "人の承認の言葉そのまま" --check 項目ID=ok`;
const refuse = (reason, next) => new Error(`承認した範囲の確かめを、まとめては受けません: ${reason}。\n次の手: ${next}`);

/** 控えの頁のパス（根からの相対）。見せる物の指定は同じ名前で拡張子が .json。 */
export const scopeTogetherPagePath = (version) => `${DECISION_PAGE_DIRECTORY}/${PAGE_PREFIX}${String(version).slice(0, 16)}.html`;

// まとまりの文書の名前から、人に見せる依頼の名前を作る（先頭の番号と拡張子を外す）。
const unitTitle = (unit) => String(unit ?? "").replace(/^.*\//, "").replace(/\.md$/i, "").replace(/^\d+-/, "");
const requestName = (plan) => (plan.receipt.requirementScopes ?? []).map((scope) => unitTitle(scope?.unit)).filter(Boolean).join("・") || plan.session;
const approverOf = (plan) => scopeApproverName(plan.receipt);

// 1 件の道の計画が断った理由を、人が読む普段の言葉にする（くわしい理由は別の欄に原文で出す）。
function plainReason(message) {
  if (/まとまりの文書の行が変わっています/.test(message)) return "この依頼そのものの要件が変わっています。差だけの確かめでは済まないので、この依頼の承認を取り直します";
  if (/変更の記録に触れた ID が書かれていない差があります/.test(message)) return "変えた行について、変更の記録がまだ書かれていません。記録を書いてから確かめます";
  if (/承認を止める未決/.test(message)) return "この依頼には、まだ決まっていない事が残っています。決まってから確かめます";
  return "この依頼は、差だけの確かめでは受けられません";
}

// 断りの文（「…を受けません: 理由。\n次の手: 手」）を、理由と次の手に分ける。
function refusalParts(error) {
  const message = redact(String(error?.message ?? error ?? "理由不明"));
  const [head, ...rest] = message.split("\n次の手: ");
  return { detail: head.startsWith(REFUSAL_HEAD) ? head.slice(REFUSAL_HEAD.length) : head, next: rest.join("\n次の手: ") || null };
}

// 元の承認の人ごとの分け方は、点検の知らせのまとめ（requirements-approval.mjs）と同じ関数を使う（頁が選ぶ組と、知らせが数える組をそろえる）。
export { splitByApprover };

// 差の行の元の指紋（差の元の範囲が、その行の鍵で固定している指紋の集合。まとまりの名前は入れない）。
// 元の指紋が無い行（承認の後に増えた行・行の固定を持たない前の版の受領証）は空で、無い事どうしは同じと見る。
function rowOrigin(plan, key) {
  const found = new Set();
  for (const scope of plan.baseline ?? []) {
    for (const field of ["rows", "productRows"]) {
      const value = scope?.[field]?.[key];
      if (typeof value === "string") found.add(value);
    }
  }
  return [...found].sort(compareCodePoints);
}

/**
 * まとめて確かめる計画。頁と承認が同じ物を見る。
 * @returns {Promise<{ members: { session: string, name: string, approver: string, approvedAt: string|null, plan: object, itemIds: Map<string, string> }[],
 *   excluded: { session: string, name: string, reason: string, detail: string, next: string }[], approver: string|null,
 *   version: string, items: object[], shown: Record<string, string> }>}
 *   members が 2 件に満たない時は、理由と次の手（1 件なら今の 1 件の道）の文で投げる。
 */
export async function requirementScopeTogetherPlan(root) {
  let sessions = [];
  try { sessions = (await readdir(pathInside(root, "work/approvals"), { withFileTypes: true })).filter((entry) => entry.isDirectory() && SESSION_ID.test(entry.name)).map((entry) => entry.name).sort(compareCodePoints); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  const candidates = [], excluded = [];
  for (const session of sessions) {
    const status = await approvalScopeStatus(root, session);
    if (status.state !== "needs-review") continue;
    let plan;
    try { plan = await requirementScopePlan(root, session); }
    catch (error) {
      const { detail, next } = refusalParts(error);
      excluded.push({ session, name: session, reason: plainReason(detail), detail, next: next ?? singlePageCommand(session) });
      continue;
    }
    candidates.push({ session, name: requestName(plan), approver: approverOf(plan), approvedAt: typeof plan.receipt.decidedAt === "string" ? plan.receipt.decidedAt : null, plan });
  }
  // 元の承認の人が違う依頼は、同じ頁にまとめない（だれの承認を確かめ直すのかが混ざらないようにする）。
  const { members, approver, others } = splitByApprover(candidates);
  for (const other of others) {
    excluded.push({ session: other.session, name: other.name,
      reason: `元の承認をした人（${other.approver}）が、この頁でまとめて確かめる依頼の人（${approver}）と違います。別の頁で確かめます`,
      detail: `元の承認の人が違う（${other.approver}）`, next: `${singlePageCommand(other.session)} で頁を作って人に見せ、${singleCreateCommand(other.session)}（元の承認の人が同じ依頼が 2 件以上残っていれば、この頁の確かめの後に ${SCOPE_TOGETHER_PAGE_COMMAND}）` });
  }
  excluded.sort((a, b) => compareCodePoints(a.session, b.session));
  const apart = excluded.length ? `まとめて確かめられない依頼 ${excluded.length} 件: ${excluded.map((entry) => `${entry.session}（${entry.detail}。次の手: ${entry.next}）`).join("／")}` : "";
  if (!members.length) throw refuse(excluded.length ? `まとめて確かめられる依頼がありません。${apart}` : "承認の後の変更で要確認になっている依頼がありません", excluded.length ? "依頼ごとの次の手のとおりに、別に確かめてください" : "要確認でなければ、この関門は要りません");
  if (members.length === 1) {
    throw refuse(`まとめて確かめられる依頼が 1 件だけです（${members[0].session}）${apart ? `。${apart}` : ""}`,
      `1 件の時は今までの道を使います。${singlePageCommand(members[0].session)} で頁を作って人に見せ、人の承認の言葉で ${singleCreateCommand(members[0].session)}`);
  }
  // 項目: 差の行ごと。どの依頼でも中身が同じ差は 1 つにまとめ、関わる依頼を並べる。依頼によって中身が違う差は、別の項目に分ける。
  // 「中身が同じ」は、今の中身と変わり方に加えて、元の中身（依頼を承認した時の行の指紋）も同じ事。今の中身が同じでも、
  // 元の中身が違えば差（何から何へ変わったか）が違うので、1 つにまとめない。
  // 比べるのは、控え（前の中身）を使わずに作った題と事実（計画の itemsWithoutSaved）。控えは受領証の外にあり、頁を見せた後に
  // 無くなる・合わなくなる事があるので、控えから作った事実を比べに入れると、項目の組と項目 ID が頁の後で変わってしまう。
  // 元の指紋が同じなら前の中身も同じなので、頁には、組の中で控えのある依頼の題と事実を出す（組のどの依頼にも無い時だけ、控えの無い形）。
  const withoutUnits = (facts) => facts.filter((fact) => !fact.startsWith("まとまり: "));
  const variants = new Map();
  for (const member of members) {
    member.itemIds = new Map();
    const keyOf = new Map(member.plan.diff.map((entry) => [entry.id, entry.key]));
    member.plan.items.forEach((item, index) => {
      const plain = member.plan.itemsWithoutSaved[index];
      const origin = JSON.stringify(rowOrigin(member.plan, keyOf.get(item.id)));
      const signature = JSON.stringify([plain.label, withoutUnits(plain.facts), origin]);
      const list = variants.get(item.id) ?? [];
      let variant = list.find((entry) => entry.signature === signature);
      if (!variant) { variant = { signature, origin, row: item.id, label: plain.label, facts: withoutUnits(plain.facts), saved: false, members: [] }; list.push(variant); variants.set(item.id, list); }
      if (plain.saved && !variant.saved) Object.assign(variant, { label: item.label, facts: withoutUnits(item.facts), saved: true });
      variant.members.push(member);
    });
  }
  const items = [];
  for (const [row, list] of variants) {
    const originsDiffer = new Set(list.map((variant) => variant.origin)).size > 1;
    list.forEach((variant, index) => {
      const id = index === 0 ? row : `${row}-${index + 1}`;
      for (const member of variant.members) member.itemIds.set(row, id);
      const common = variant.members.length === members.length;
      const names = variant.members.map((member) => `${member.name}（${member.session}）`).join("、");
      items.push({ id, kind: "check", label: variant.label, common, sessions: variant.members.map((member) => member.session),
        facts: [...variant.facts,
          ...(originsDiffer ? [`承認した時の中身: この行は、依頼を承認した時の中身が、ほかの依頼とは違います（今の中身が同じでも、何から変わったかが違います）。この項目は、${names} を承認した時の中身からの差です`] : []),
          `関わる依頼: ${common ? `まとめて確かめる ${members.length} 件の全部` : names}`] });
    });
  }
  // 並び: どの依頼にも共通の差が先、依頼ごとに違う差が後（それぞれ項目 ID の順）。
  items.sort((a, b) => Number(b.common) - Number(a.common) || compareCodePoints(a.id, b.id));
  if (items.length > SCOPE_ITEM_LIMIT) throw refuse(`確かめる項目が ${items.length} 件あり、上限 ${SCOPE_ITEM_LIMIT} 件を超えます`, "依頼ごとに、今までの道（--session で作業記録を 1 つ指定）で確かめてください");
  const version = sha256(JSON.stringify({ method: SCOPE_TOGETHER_METHOD, members: members.map((member) => ({ session: member.session, version: member.plan.version })) }));
  const shown = Object.assign({}, ...members.map((member) => member.plan.shown));
  return { members, excluded, approver, version, items, shown };
}

/** まとめて確かめる頁の中身（判断の頁と同じ形に、まとめる依頼と入れない依頼を足した物）。 */
export async function buildScopeTogetherPage(root) {
  const plan = await requirementScopeTogetherPlan(root);
  return {
    gate: REQUIREMENT_SCOPE_GATE, together: true, label: SCOPE_TOGETHER_LABEL, version: plan.version, items: plan.items, files: await shownFiles(root, plan.shown), approver: plan.approver,
    members: plan.members.map(({ session, name, approver, approvedAt, plan: memberPlan }) => ({ session, name, approver, approvedAt, version: memberPlan.version })),
    excluded: plan.excluded,
    note: `同じ変更が、承認済みの依頼 ${plan.members.length} 件に関わるので、1 枚にまとめています。1 回の答えで、下の「まとめて確かめる依頼」の全部について確かめたことになります。`
      + "どの依頼にも共通の差は 1 回だけ出し、依頼によって違う差は「依頼ごとに違う差」に分けて出しています。"
      + "この頁を作った後に、依頼・要件・変更の記録・未決のどれか 1 つでも変わると、答えは記録されません。その時は頁を作り直します。元の承認の記録は書き換えません。",
  };
}

const itemRows = (items) => items.map((item) => {
  const facts = (item.facts ?? []).length ? `<ul>${item.facts.map((fact) => `<li>${escapeHtml(fact)}</li>`).join("")}</ul>` : "";
  return `<tr><td><code>${escapeHtml(item.id)}</code></td><td>${escapeHtml(item.label)}</td><td>${facts}</td><td>${escapeHtml("会話で ○・×・？ を答えてください")}</td></tr>`;
});

/** まとめて確かめる頁を、読むだけの静的な HTML にする（script・外のリソース・答えの欄を持たない）。 */
export function renderScopeTogetherPageHtml(page) {
  const omitted = page.files.filter((file) => file.text === null);
  const omittedBytes = omitted.reduce((sum, file) => sum + file.bytes, 0);
  const common = page.items.filter((item) => item.common), apart = page.items.filter((item) => !item.common);
  const title = `判断の頁（控え）: ${page.label}`;
  const itemHead = "<table><thead><tr><th>ID</th><th>項目</th><th>事実</th><th>答え</th></tr></thead><tbody>";
  const body = [];
  body.push(`<h1>${escapeHtml(title)}</h1>`);
  body.push(`<p class="notice">${escapeHtml("この頁は読むだけの控えです。この頁では答えを受け付けません。")}${escapeHtml(ANSWER_GUIDE)}</p>`);
  body.push(`<p class="notice">${escapeHtml(page.note)}</p>`);
  body.push(`<table><tbody><tr><th>確かめる依頼</th><td>${escapeHtml(`${page.members.length} 件（元の承認をした人: ${page.approver}）`)}</td></tr><tr><th>関門</th><td>${escapeHtml(`${page.label}（${page.gate}）`)}</td></tr></tbody></table>`);
  body.push(`<h2>${escapeHtml(`まとめて確かめる依頼（${page.members.length} 件）`)}</h2>`);
  body.push("<table><thead><tr><th>依頼</th><th>依頼の記録の名前</th><th>元の承認をした人</th><th>元の承認の日時</th></tr></thead><tbody>");
  for (const member of page.members) body.push(`<tr><td>${escapeHtml(member.name)}</td><td>${escapeHtml(member.session)}</td><td>${escapeHtml(member.approver)}</td><td>${escapeHtml(member.approvedAt ?? "記録なし")}</td></tr>`);
  body.push("</tbody></table>");
  body.push(`<h2>${escapeHtml(`どの依頼にも共通の差（${common.length} 件。1 回だけ出しています）`)}</h2>`);
  if (common.length) body.push(itemHead, ...itemRows(common), "</tbody></table>");
  else body.push(`<p>${escapeHtml("ありません。")}</p>`);
  body.push(`<h2>${escapeHtml(`依頼ごとに違う差（${apart.length} 件）`)}</h2>`);
  if (apart.length) body.push(`<p>${escapeHtml("一部の依頼だけに関わる差と、依頼によって中身が違う差（承認した時の中身が依頼によって違う行を含む）です。どの依頼の差かは、事実の「関わる依頼」にあります。")}</p>`, itemHead, ...itemRows(apart), "</tbody></table>");
  else body.push(`<p>${escapeHtml("ありません（どの依頼も、上の共通の差だけです）。")}</p>`);
  body.push(`<h2>${escapeHtml(`この頁でまとめて確かめない依頼（${page.excluded.length} 件）`)}</h2>`);
  if (page.excluded.length) {
    body.push(`<p>${escapeHtml("下の依頼は、この頁の答えでは確かめたことになりません。AI が別に確かめの用意をします。")}</p>`);
    body.push("<table><thead><tr><th>依頼</th><th>理由</th></tr></thead><tbody>");
    for (const entry of page.excluded) body.push(`<tr><td>${escapeHtml(entry.name === entry.session ? entry.session : `${entry.name}（${entry.session}）`)}</td><td>${escapeHtml(entry.reason)}</td></tr>`);
    body.push("</tbody></table>");
    // くわしい理由と AI が打つ命令は、人の目に付く表に出さず、折りたたみの中に置く（同じ物は頁の作成の出力の excluded にもある）。
    body.push(`<details><summary>${escapeHtml("AI 向けの控え（くわしい理由と、別に確かめる命令）")}</summary><ul>`);
    for (const entry of page.excluded) body.push(`<li>${escapeHtml(`${entry.session}: ${entry.detail}。次の手: ${entry.next}`)}</li>`);
    body.push("</ul></details>");
  } else body.push(`<p>${escapeHtml("ありません（要確認の依頼は、全部この頁に入っています）。")}</p>`);
  body.push(`<h2>${escapeHtml("この確かめの元になる記録")}</h2>`);
  body.push(`<p>${escapeHtml(`ファイル ${page.files.length} 件。頁に中身を出していないファイル: ${omitted.length} 件・計 ${omittedBytes} バイト。秘密らしい文字列は [REDACTED] に伏せています。`)}</p>`);
  body.push("<table><thead><tr><th>パス</th><th>バイト</th><th>sha256</th><th>中身</th></tr></thead><tbody>");
  for (const file of page.files) body.push(`<tr><td>${escapeHtml(file.path)}</td><td>${file.bytes}</td><td><code>${escapeHtml(file.sha256)}</code></td><td>${escapeHtml(file.text === null ? file.omitted ?? "頁に出していません" : file.redacted ? "下に出しています（秘密らしい文字列を伏せました）" : "下に出しています")}</td></tr>`);
  body.push("</tbody></table>");
  for (const file of page.files) {
    if (file.text === null) continue;
    body.push(`<details><summary>${escapeHtml(file.path)}</summary><pre>${escapeHtml(file.text)}</pre></details>`);
  }
  // 頁を見分ける番号（束の版）は、人が判断に使う物ではないので、表に出さず終わりの小さな注記に置く（照合は頁の名前と同じ名前の .json で行う）。
  body.push(`<p class="footnote" data-page-version="${escapeHtml(page.version)}">${escapeHtml("この頁を見分ける番号（AI が照らし合わせに使います。読まなくてかまいません）: ")}<code>${escapeHtml(page.version)}</code></p>`);
  return [
    "<!DOCTYPE html>", '<html lang="ja">', "<head>", '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_PAGE_CSP}">`, `<title>${escapeHtml(title)}</title>`,
    '<style>body{margin:0 auto;max-width:1100px;padding:16px 20px;font-family:"Yu Gothic UI","Meiryo","Hiragino Sans",system-ui,sans-serif;color:#1f2933;line-height:1.7}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #d9e2ec;padding:4px 8px;text-align:left;vertical-align:top}.notice{background:#fff8e1;padding:8px 12px}pre{white-space:pre-wrap;word-break:break-all;background:#f5f7fa;padding:8px}code{word-break:break-all}.footnote{margin-top:24px;color:#627d98;font-size:12px}</style>',
    "</head>", "<body>", "<main>", ...body, "</main>", "</body>", "</html>", "",
  ].join("\n");
}

/** 控えの頁と、見せる物の指定（同じ名前の .json。頁を作った時刻を持つ）を書く。 */
export async function writeScopeTogetherPage(root, deps = {}) {
  const page = await buildScopeTogetherPage(root);
  const path = scopeTogetherPagePath(page.version);
  const specPath = path.replace(/\.html$/, ".json");
  const spec = { schemaVersion: 1, gate: page.gate, together: true, version: page.version, sessions: page.members.map((member) => ({ session: member.session, version: member.version })),
    excluded: page.excluded.map((entry) => entry.session), artifact: [], createdAt: deps.now ?? timestamp() };
  await atomicWrite(pathInside(root, path), renderScopeTogetherPageHtml(page));
  await atomicWrite(pathInside(root, specPath), `${JSON.stringify(spec, null, 2)}\n`);
  return { path, specPath, spec, page };
}

// 今の束の版の控えの頁があるか。無ければ、別の版の頁があるか（見た後に変わった）で理由を分ける。
async function assertTogetherPageShown(root, options, version) {
  const page = scopeTogetherPagePath(version);
  if (await exists(pathInside(root, page))) return page;
  let older = [];
  try { older = (await readdir(pathInside(root, DECISION_PAGE_DIRECTORY))).filter((name) => name.startsWith(PAGE_PREFIX) && /^[a-f0-9]{16}\.html$/.test(name.slice(PAGE_PREFIX.length))); } catch { /* 置き場が無い */ }
  if (older.length) throw changedAfterShown(options, "chat", older.sort().at(-1).slice(PAGE_PREFIX.length, PAGE_PREFIX.length + 16), version);
  throw new Error(`今の版の控えの頁がありません（${page}）。人に見せていない版の承認は、会話の言葉で記録しません。\n次の手: ${SCOPE_TOGETHER_PAGE_COMMAND} で頁を作り、人に開いてもらってから、人の承認の言葉で記録してください。`);
}

// 同じ人の発言を、ほかの確かめの受領証で使っていないか。同じ束の版（pageVersion が束の版）の受領証どうしだけは、同じ発言を共有する。
async function assertEntryUnusedElsewhere(root, version, verified) {
  let sessions = [];
  try { sessions = (await readdir(pathInside(root, "work/approvals"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name); } catch { sessions = []; }
  for (const name of sessions) {
    if (!SESSION_ID.test(name)) continue;
    for (const entry of await readScopeConfirmations(root, name)) {
      if (entry.value?.route?.entryId !== verified.entryId) continue;
      if (entry.value.pageVersion === version) continue;
      throw new Error(`照合した人の発言（${verified.entryId}）は、承認した範囲の確かめ（${entry.path}）で既に使いました。同じ発言で 2 度記録しません（1 つの発言を使えるのは、1 枚の頁で見せた依頼の 1 回だけです）。\n次の手: ${SCOPE_TOGETHER_PAGE_COMMAND} で控えの頁を人に見せ直し、その後の人の承認の言葉で記録してください。`);
    }
  }
}

// 含める作業記録の専用の錠を、名前の順に全部取ってから action を行う（1 件の道と同じ錠。取れない錠があれば何もしない）。
async function withMemberLocks(root, sessions, action) {
  const [session, ...rest] = sessions;
  if (session === undefined) return action();
  return withFileLock(pathInside(root, `work/approvals/${session}/${REQUIREMENT_SCOPE_GATE}`), () => withMemberLocks(root, rest, action));
}

/**
 * 承認した範囲の確かめを、人の 1 回の会話の言葉で、まとめて記録する（approval create --gate requirement-scope --all --via chat）。
 * 受領証は作業記録ごとに、1 件の道と同じ形・同じ置き場に書く。途中で書けなくなった時は、書けた受領証は有効のまま残し、残りを断りの文に書く。
 * @param {{ writeJson?: Function, onLocked?: Function }} [deps]  試験用の差し替え（受領証の書き込みと、錠を取った直後の割り込み）
 */
export async function createRequirementScopeTogetherApproval(root, options, deps = {}) {
  assertNoSecrets(JSON.stringify(options));
  const input = routeInput(options);
  if (input.via !== "chat") throw new Error(`承認した範囲の確かめは会話の道（--via chat --quote "人の承認の言葉そのまま" --check 項目ID=ok）だけで記録します。board のボタンでは受けません。`);
  if (options.all !== true) throw new Error("approval create の --all は値を取りません。");
  if (options.session !== undefined) throw new Error(`approval create の --all（要確認の依頼をまとめて確かめる）と --session（作業記録を 1 つ指定する）は、一緒に指定できません。`);
  for (const [key, flag] of [["artifact", "--artifact"], ["ui_contract", "--ui-contract"], ["evidence", "--evidence"]]) {
    if (options[key] !== undefined) throw new Error(`承認した範囲の確かめの承認では ${flag} を指定できません（見せる物と証拠は道具が決めます）。`);
  }
  const pageOptions = { gate: REQUIREMENT_SCOPE_GATE, all: true };
  const plan = await requirementScopeTogetherPlan(root);
  const page = await assertTogetherPageShown(root, pageOptions, plan.version);
  const spec = await shownSpec(root, pageOptions, page);
  const verified = await verifyHumanQuote(root, { quote: input.quote, env: process.env });
  if (!verified.ok) throw new Error(`approval create --via chat の承認の言葉を照合できません: ${verified.reason}\n次の手: ${verified.next}`);
  assertSpokenAfterShown(pageOptions, verified, spec);
  await assertEntryUnusedElsewhere(root, plan.version, verified);
  const route = { via: "chat", quote: input.quote, entryId: verified.entryId, entryAt: verified.entryAt ?? null, quoteSha256: verified.quoteSha256, verifiedAt: timestamp() };
  const write = deps.writeJson ?? writeJson;
  const written = [];
  await withMemberLocks(root, plan.members.map((member) => member.session), async () => {
    if (deps.onLocked) await deps.onLocked();
    // 全部の錠の中で全部の計画を作り直し、人が見た頁の版と比べる（1 つでも変わっていれば、何も書かずに断る）。
    const current = await currentPlanOrChanged(root, pageOptions, plan.version);
    if (current.version !== plan.version) throw changedAfterShown(pageOptions, "chat", plan.version, current.version);
    assertBoardChecks(REQUIREMENT_SCOPE_GATE, current.items, input.checks, "chat");
    await assertEntryUnusedElsewhere(root, current.version, verified);
    const stamp = compactTimestamp();
    const targets = [];
    for (const member of current.members) {
      let name = `${REQUIREMENT_SCOPE_GATE}-${stamp}.json`;
      for (let count = 2; await exists(pathInside(root, `work/approvals/${member.session}/${name}`)); count += 1) name = `${REQUIREMENT_SCOPE_GATE}-${stamp}-${count}.json`;
      if (!SCOPE_CONFIRMATION_FILE.test(name)) throw new Error(`確かめの受領証の名前が作れません: ${name}`);
      targets.push({ member, path: `work/approvals/${member.session}/${name}` });
    }
    let evidencePath = `${CHAT_EVIDENCE_DIRECTORY}/together-${REQUIREMENT_SCOPE_GATE}-${stamp}.md`;
    for (let count = 2; await exists(pathInside(root, evidencePath)); count += 1) evidencePath = `${CHAT_EVIDENCE_DIRECTORY}/together-${REQUIREMENT_SCOPE_GATE}-${stamp}-${count}.md`;
    const text = [
      chatEvidenceText({ session: `まとめて ${current.members.length} 件（下の一覧）`, gate: REQUIREMENT_SCOPE_GATE }, route, current.version, page, input.checks),
      // この一覧は受領証より先に書く。途中で書けなくなると、ここにあっても受領証が無い依頼が出るので、書けたと読めない言い方にする。
      "## まとめて確かめる依頼（作業記録ごとの版と、書く予定の記録）", "",
      "下の受領証は、このファイルを書いた時点では、これから書く予定の物です。途中で書けなくなった時は、一部しかありません。実際にあるかは work/approvals/ で確かめてください。", "",
      ...targets.map(({ member, path }) => `- ${member.session}（${member.name}）: 版 ${member.plan.version}、書く予定の受領証 ${path}`), "",
    ].join("\n");
    assertNoSecrets(text);
    await atomicWrite(pathInside(root, evidencePath), text);
    const evidenceHash = await fileHash(root, evidencePath);
    for (const { member, path } of targets) {
      const memberPlan = member.plan;
      const receipt = {
        schemaVersion: 1, sessionId: member.session, gate: REQUIREMENT_SCOPE_GATE, decision: "approved", actor: cleanInline(options.actor) || DEFAULT_HUMAN_LABEL, evidence: evidencePath,
        artifactHashes: { [evidencePath]: evidenceHash, ...memberPlan.shown }, decidedAt: timestamp(),
        provenance: "human-decision-record; actor is not authenticated by this local command",
        basedOn: memberPlan.basedOn, previousConfirmation: memberPlan.previousConfirmation, confirmedKeys: memberPlan.confirmedKeys,
        requirementScopes: memberPlan.scopes, scopeDiff: memberPlan.diff.map(({ id, key, change }) => ({ id, key, change })),
        // 頁の版は、人が見た 1 枚の頁の版（束の版）。項目ごとの答えは、この作業記録の差の行に当たる物を、1 件の道と同じ項目 ID で残す。
        route, pageVersion: current.version, checks: memberPlan.items.map((item) => ({ id: item.id, answer: "ok" })),
      };
      try { await write(pathInside(root, path), receipt); }
      catch (error) {
        if (!written.length) { await unlink(pathInside(root, evidencePath)).catch(() => {}); throw error; }
        // 途中で書けなくなった: 書けた受領証は 1 枚ずつで成り立つので、有効のまま残す。残りは新しい頁と新しい返事で確かめる。
        const left = targets.slice(written.length).map((target) => target.member.session);
        const next = left.length === 1
          ? `残りは 1 件なので、${singlePageCommand(left[0])} で頁を作って人に見せ、その後の人の承認の言葉で ${singleCreateCommand(left[0])}`
          : `${SCOPE_TOGETHER_PAGE_COMMAND} で残りの頁を作り直して人に見せ、その後の人の新しい承認の言葉で ${SCOPE_TOGETHER_CREATE_COMMAND}（今の発言は使えません）`;
        throw new Error(`まとめての記録が途中で止まりました（${redact(String(error?.message ?? error)).split(/\r?\n/)[0]}）。書けた ${written.length} 件（${written.map((entry) => entry.sessionId).join("、")}）の確かめは有効です。残り ${left.length} 件（${left.join("、")}）は、まだ確かめていません。\n次の手: ${next}`);
      }
      written.push({ ...receipt, path });
      // 固定した行の中身の控え（次の確かめの頁が「前の中身」を見せる）。受領証を書けた依頼の分だけ書く。書けなくても失敗にしない。
      await saveScopeRows(root, member.session, REQUIREMENT_SCOPE_GATE, memberPlan.scopes);
    }
  });
  for (const receipt of written) console.log(pathInside(root, receipt.path));
  return { version: plan.version, evidence: written[0]?.evidence ?? null, receipts: written };
}

// 錠の中の計画の作り直し。束が成り立たなくなった時（依頼が減って 1 件以下になった等）も、見た後に変わったとして断る。
async function currentPlanOrChanged(root, pageOptions, shownVersion) {
  try { return await requirementScopeTogetherPlan(root); }
  catch (error) {
    const changed = changedAfterShown(pageOptions, "chat", shownVersion, "（まとめられなくなった）");
    throw new Error(`${changed.message}\n理由: ${redact(String(error?.message ?? error))}`);
  }
}
