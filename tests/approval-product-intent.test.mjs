// 作るものの決定を approval create --gate product-intent で承認する道（依頼の承認 intake approve でない道）の点検。
// 形 3 の組のまとまりの文書は、依頼の承認と同じ点検（承認を止める物）を通り、通る時は同じ固定（requirementScopes）を受領証に持つ。
// 依頼の記録（docs/product/intake/ の台帳）が作業記録か要件の場所に結ぶ要件は、文書の intake: の欄が無くても、承認の前の依頼が 1 つでもあれば intake approve へ案内する。
// 要件の場所は実際の場所で比べる（書き方の違いで外れない）。依頼の承認が済んだ要件を別の作業記録で扱う場面・読めない依頼の記録・読めない欄も見る。
// 依頼の記録の無い形 1・形 2 の文書（前からある案件の取り込み）は、今までどおり通る。材料は合成で、OS の一時フォルダーに作って消す。
import "./helpers/real-node-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { createApproval } from "../tools/lib/approval.mjs";
import { buildDecisionPage, writeDecisionPage } from "../tools/lib/decision-page.mjs";
import { createIntake, isUnitRequirementFile } from "../tools/lib/intake.mjs";
import { intakeForSession, requirementLocations, sameRequirementLocation, unitRequirementPath } from "../tools/lib/intake-brief.mjs";
import { AUTONOMOUS_ENV_KEYS } from "../tools/lib/human-route.mjs";
import { answerGate, decisionPageData, gateActions } from "../tools/lib/project-board-gates.mjs";
import { approvalScopeStatus, requirementApprovalStatus } from "../tools/lib/requirements-approval.mjs";
import { requirementScopePlan } from "../tools/lib/requirement-scope.mjs";
import { NON_FUNCTIONAL_ASPECTS } from "../tools/lib/requirements-weight.mjs";
import { validateSchema } from "../tools/lib/schema.mjs";
import { exists, readJson } from "../tools/lib/shared.mjs";
import { answersFor, approveViaBoard } from "./helpers/approval-route.mjs";
import { answerAsHuman, appendHumanTurn, approveAsHuman } from "./helpers/intake-human.mjs";
import { installWorkloadCatalog, repository } from "./helpers/workloads.mjs";

for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];

const SESSION = "S-1";
const UNIT = "docs/product/requirements/10-在庫.md";
const RECEIPT = `work/approvals/${SESSION}/product-intent.json`;
const EVIDENCE = "work/evidence/human.md";
const SHOWN_AT = "2026-12-04T00:00:00.000Z";
const BOARD = { session: SESSION, gate: "product-intent", actor: "owner", evidence: EVIDENCE };
const BLOCKED = /承認を止める物が残っています/;
const USE_INTAKE = /依頼（intake）から作った物なので、approval create では承認しません/;

// ---- 形 3 の組（依頼の記録の無い、手で置いた・取り込んだ組） ----
const front = (part, status = "draft") => `---\ndoc_format: 3\npart: ${part}\nstatus: ${status}\n---\n\n`;
const ISSUE_HEADER = "| 決めること | 未決ID | 承認 | 戻せるか | 答える人 | 決める時 | 困ること | 候補 | 決める人 | 仮の答え（おすすめ）と理由 | いつまでに | 影響 | 状態 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n";
const ISSUE_OK = "| 一覧の並び | ISS-01 | 止めない | 戻せる | 受注担当 | 試作を見て | 探しにくい | A: 古い順 B: 新しい順 | 受注担当 | A。いつもの順 | 試作の前 | REQ-01 | 未決 |";
const ISSUE_STOP = ISSUE_OK.replace("| 止めない |", "| 止める（全部） |");
const ASPECT_VALUE = "該当なし（合成）";
const aspectRow = (aspect, index, value = ASPECT_VALUE) => `| ${aspect}の扱い | NF-${81 + index} | ${aspect} | ${value} | 依頼者 | 合意 | 依頼 | — | — |`;
const ASPECT_TABLE = `| 決めること | 非機能ID | 観点 | 値 | 答える人 | 状態 | 出どころ | 要求 | 未決 |\n|---|---|---|---|---|---|---|---|---|\n${NON_FUNCTIONAL_ASPECTS.map((aspect, index) => aspectRow(aspect, index)).join("\n")}\n`;
const REQ_TABLE = "| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n";
const REQ_ROW = "| 在庫を引き当てる | REQ-01 | 機能 | 必須 | 合意 | 依頼 | — |\n";
const unitDoc = ({ ac = "- AC-01: 在庫が足りない注文を断る（要求: REQ-01）\n", templateRow = "", reqRows = REQ_ROW } = {}) =>
  `${front("まとまり", "accepted")}# 在庫\n\n## 要求\n\n${REQ_TABLE}${reqRows}${templateRow}\n## 受入条件\n\n${ac}`;
const setFiles = ({ issue = ISSUE_OK, unit = unitDoc() } = {}) => ({
  "02-全体に関わること.md": `${front("全体")}# 全体に関わること\n\n## 非機能\n\n${ASPECT_TABLE}`,
  "00-製品.md": `${front("製品")}# 試験の製品 — 製品\n\n## 目標と測り方\n\n| 目標 | ID | 測り方 | 出どころ | 状態 |\n|---|---|---|---|---|\n| 在庫をその場で答えられる | G-01 | 問い合わせに答えるまでの時間 | 依頼 | 合意 |\n\n## 答える人\n\n| 呼び名 | 誰か | 主に読むまとまり |\n|---|---|---|\n| 依頼者 | 社長 | 在庫 |\n| 受注担当 | 注文を受ける人 | 在庫 |\n\n## まとまりと順番\n\n| 順番 | まとまり | 先に要るもの | 担当 | 未決 |\n|---|---|---|---|---|\n| 1 | 在庫 | — | 受注担当 | — |\n`,
  "01-回答の記録.md": `${front("回答の記録")}# 回答の記録\n\n## 答えの原文\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 |\n|---|---|---|---|---|\n| 何を作るか | Q-01 | 在庫の引き当て | 依頼者 | — |\n`,
  "10-在庫.md": unit,
  "24-確かめる例.md": `${front("確かめる例")}# 確かめる例\n\n## 例の一覧\n\n| 場面 | 例ID | 答える人 | 種類 | 起きることの候補 | 人の答え | 出どころ | 決まり | 未決 |\n|---|---|---|---|---|---|---|---|---|\n`,
  "30-未決.md": `${front("未決")}# 未決\n\n## 未決の一覧\n\n${ISSUE_HEADER}${issue}\n`,
});

async function emptyProject(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, "approval-intent-"));
  t.after(async () => {
    assert.ok(root.startsWith(base + sep));
    assert.match(root.slice(base.length + 1), /^approval-intent-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, "log", () => {});
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  await writeFile(join(root, "harness.config.json"), await readFile(join(repository, "harness.config.json"), "utf8"));
  await writeFile(join(root, "product.config.json"), JSON.stringify({ displayName: "試験の製品" }));
  await mkdir(join(root, "work/sessions"), { recursive: true });
  await mkdir(join(root, "work/evidence"), { recursive: true });
  await writeFile(join(root, EVIDENCE), "人の判断の記録（合成）。\n");
  return root;
}

const sessionText = (id, requirement) => `---\nid: ${id}\ntitle: 在庫\nstatus: active\nintent: define\nphase: define\ngate: product-intent\ngate_status: pending\nrequirement: ${requirement}\n---\n作業記録\n`;

async function unitSet(t, set = setFiles(), requirement = UNIT) {
  const root = await emptyProject(t);
  await mkdir(join(root, "docs/product/requirements"), { recursive: true });
  for (const [name, text] of Object.entries(set)) await writeFile(join(root, "docs/product/requirements", name), text);
  await writeFile(join(root, `work/sessions/${SESSION}.md`), sessionText(SESSION, requirement));
  return root;
}

// 会話の道で承認する（控えの頁を作り、その後の人の発言で記録する）。頁を作れない時は、頁の用意の失敗がそのまま出る。
async function approveViaChat(root, session = SESSION) {
  const options = { session, gate: "product-intent" };
  await writeDecisionPage(root, options, { now: SHOWN_AT });
  const page = await buildDecisionPage(root, options);
  const quote = `この頁の内容で承認します（合成の発言 ${session}）。`;
  await appendHumanTurn(root, { shown: "判断の頁を作りました。", quote });
  return createApproval(root, { ...options, via: "chat", quote, check: answersFor(page.items).map((check) => `${check.id}=${check.answer}`) });
}

// 頁の用意・承認（board の道と会話の道）・board の欄と頁と答えの全部が、同じ理由で断り、受領証を作らない。
async function assertRefusedEverywhere(root, pattern, label, { session = SESSION, boardRoute = "decision page" } = {}) {
  const options = { session, gate: "product-intent" };
  await assert.rejects(buildDecisionPage(root, options), pattern, `${label}: 頁の用意`);
  await assert.rejects(writeDecisionPage(root, options, { now: SHOWN_AT }), pattern, `${label}: 控えの頁`);
  await assert.rejects(approveViaBoard(root, { ...BOARD, session }), pattern, `${label}: board の道の承認`);
  await assert.rejects(approveViaChat(root, session), pattern, `${label}: 会話の道の承認`);
  const button = (await gateActions(root, session)).buttons.find((entry) => entry.gate === "product-intent");
  assert.equal(button.route, boardRoute, `${label}: board の欄の経路`);
  const page = await decisionPageData(root, session, "product-intent");
  assert.equal(page.ok, false, `${label}: board の判断の頁`);
  if (boardRoute === "decision page") {
    assert.equal(button.available, false, `${label}: 押せるのに断られる形にしない`);
    assert.match(button.reason, pattern, `${label}: board の欄の理由`);
    assert.match(page.error, pattern, `${label}: board の判断の頁の理由`);
    const answered = await answerGate(root, { session, gate: "product-intent", actor: "owner", decision: "approve", version: "0".repeat(64), checks: [] });
    assert.equal(answered.ok, false, `${label}: board の答え`);
    assert.match(answered.error, pattern, `${label}: board の答えの理由`);
  }
  assert.equal(await exists(join(root, `work/approvals/${session}/product-intent.json`)), false, `${label}: 受領証を作らない`);
  assert.equal(await exists(join(root, "work/evidence/decision-pages")), false, `${label}: 控えの頁を作らない`);
}

test("形 3 の組（依頼の記録なし）: 承認を止める未決・雛形の「未確定」の行・受入条件の「未確定」・受入条件 0 件・要求 0 件が残る組は、頁の用意でも承認でも、会話の道でも board の道でも断る", async (t) => {
  const cases = [
    ["承認を止める未決が開いたまま", setFiles({ issue: ISSUE_STOP }), /承認を止める未決 1 件（ISS-01）/],
    ["雛形の行（未確定）が残ったまま", setFiles({ unit: unitDoc({ templateRow: "| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |\n" }) }), /雛形の「未確定」のままの行・節 1 件/],
    ["受入条件の本文が「未確定」", setFiles({ unit: unitDoc({ ac: "- AC-01: 未確定（要求: REQ-01）\n" }) }), /雛形の「未確定」のままの行・節 1 件/],
    ["受入条件が空", setFiles({ unit: unitDoc({ ac: "" }) }), /受入条件が 0 件/],
    ["要求の行が 0 件で受入条件だけある", setFiles({ issue: ISSUE_OK.replace("REQ-01", "—"), unit: unitDoc({ reqRows: "", ac: "- AC-01: 何かできる\n" }) }), /要求が 0 件/],
  ];
  for (const [label, set, reason] of cases) {
    const root = await unitSet(t, set);
    assert.equal((await requirementApprovalStatus(root, UNIT)).canApprove, false, `材料の前提（${label}）: 依頼の承認と同じ点検が止める`);
    await assertRefusedEverywhere(root, BLOCKED, label);
    // 断りの文は、依頼の承認（intake approve）と同じ形（理由・次の手・承認の 1 枚の案内）。
    await assert.rejects(buildDecisionPage(root, { session: SESSION, gate: "product-intent" }), (error) => {
      assert.match(error.message, reason, label);
      assert.match(error.message, /\n次の手: /, label);
      assert.match(error.message, /承認の 1 枚（docs\/product\/requirements\/表示\/承認の1枚-\*\.md）に中身があります。$/, label);
      return true;
    });
  }
});

test("形 3 の組（依頼の記録なし）: 止める物の無い組は board の道で通り、受領証に承認した範囲（requirementScopes。製品全体の決まりの行の固定つき）が付き、承認の後に権限の値を変えると要確認になる", async (t) => {
  const root = await unitSet(t);
  const button = (await gateActions(root, SESSION)).buttons.find((entry) => entry.gate === "product-intent");
  assert.deepEqual([button.route, button.available, button.reason], ["decision page", true, null]);
  const receipt = await approveViaBoard(root, BOARD);
  const saved = await readJson(join(root, RECEIPT));
  assert.deepEqual(saved.requirementScopes, receipt.requirementScopes);
  assert.equal(saved.requirementScopes.length, 1);
  const [scope] = saved.requirementScopes;
  assert.equal(scope.unit, UNIT);
  assert.match(scope.sha256, /^[a-f0-9]{64}$/);
  assert.ok(scope.productRows && typeof scope.productRows === "object", "製品全体の決まりの行の固定がある");
  assert.ok(Object.keys(scope.productRows.rows ?? scope.productRows).length > 0, "製品全体の決まりの行の固定に中身がある");
  assert.deepEqual(validateSchema(await readJson(join(repository, "harness/schemas/approval.schema.json")), saved), []);
  assert.ok(saved.artifactHashes[UNIT], "まとまりの文書の固定は今までどおり");
  assert.equal((await approvalScopeStatus(root, SESSION)).state, "current");
  // 承認の後に、製品全体の決まり（権限の値）を書き換える。まとまりの文書は変えていない。
  const shared = join(root, "docs/product/requirements/02-全体に関わること.md");
  const index = NON_FUNCTIONAL_ASPECTS.indexOf("権限");
  assert.notEqual(index, -1, "材料の前提: 非機能の観点に権限がある");
  const before = await readFile(shared, "utf8");
  const after = before.replace(aspectRow("権限", index), aspectRow("権限", index, "全員が全部の注文を見られる"));
  assert.notEqual(after, before, "材料の前提: 権限の行を書き換えた");
  await writeFile(shared, after);
  const changed = await approvalScopeStatus(root, SESSION);
  assert.equal(changed.state, "needs-review", JSON.stringify(changed));
  // この道の承認（approval create --gate product-intent）も、固定した行の中身の控えを受領証の外に書く。
  // 承認した範囲の確かめの頁は、その控えから、変わった行の「前 → 今」を出す。
  const rowFiles = (await readdir(join(root, "work/evidence/approvals"))).filter((name) => name.startsWith(`${SESSION}-rows-`));
  assert.equal(rowFiles.length, 1);
  assert.equal((await readJson(join(root, "work/evidence/approvals", rowFiles[0]))).gate, "product-intent");
  assert.ok(!Object.keys(saved.artifactHashes).some((path) => path.includes("-rows-")), "受領証の artifactHashes には入れない");
  const id = `NF-${81 + index}`;
  await mkdir(join(root, "docs/product/requirements/変更"), { recursive: true });
  await writeFile(join(root, "docs/product/requirements/変更/0001-権限の扱い.md"),
    `${front("変更")}# 変更 0001-権限の扱い\n\n## 依頼の原文\n\n権限を直したい。\n\n## 何を変えるか\n\n${id} を直す。\n\n## 触れる ID\n\n| 中身 | ID | 扱い |\n|---|---|---|\n| 値を直す | ${id} | 直す |\n\n`
    + "## 承認\n\n| 日付 | 決めたこと | 承認した人 |\n|---|---|---|\n| 2026-12-05 | 採る | 依頼した人 |\n");
  const plan = await requirementScopePlan(root, SESSION);
  assert.equal(plan.items.length, 1, JSON.stringify(plan.diff));
  const [{ facts }] = plan.items;
  assert.ok(facts.includes(`前 → 今（違う列）: 値: ${ASPECT_VALUE} → 全員が全部の注文を見られる`), JSON.stringify(facts));
});

test("形 3 の組（依頼の記録なし）: 止める物の無い組は会話の道でも通り、受領証に承認した範囲が付く。頁の後に止める未決が開くと、承認の時に断る", async (t) => {
  const root = await unitSet(t);
  const receipt = await approveViaChat(root);
  assert.equal(receipt.route.via, "chat");
  assert.equal(receipt.requirementScopes?.[0]?.unit, UNIT);
  assert.equal((await approvalScopeStatus(root, SESSION)).state, "current");
  // 別の組: 頁を見せた後に、共有の正本（未決）で承認を止める未決が開いた時は、承認の時の点検で断る（まとまりの文書は同じでも通さない）。
  const late = await unitSet(t);
  const options = { session: SESSION, gate: "product-intent" };
  await writeDecisionPage(late, options, { now: SHOWN_AT });
  const page = await buildDecisionPage(late, options);
  const issues = join(late, "docs/product/requirements/30-未決.md");
  await writeFile(issues, (await readFile(issues, "utf8")).replace(ISSUE_OK, ISSUE_STOP));
  const quote = "この頁の内容で承認します（合成の発言。後から未決が開いた組）。";
  await appendHumanTurn(late, { shown: "判断の頁を作りました。", quote });
  await assert.rejects(createApproval(late, { ...options, via: "chat", quote, check: answersFor(page.items).map((check) => `${check.id}=${check.answer}`) }), BLOCKED);
  assert.equal(await exists(join(late, RECEIPT)), false);
});

// ---- 依頼から作った要件（依頼の記録がある） ----
async function intakeProject(t, intake) {
  const root = await emptyProject(t);
  await installWorkloadCatalog(root);
  const manifest = await createIntake(root, { title: "在庫", summary: "合成の依頼。実資源へのアクセスはしない。", workload: ["api"], ...intake });
  return { root, manifest, session: manifest.sessionId, requirement: manifest.artifacts.requirementPath };
}

// AI が front matter を書き換えた想定: intake: の行を消し、status を accepted にする。
async function stripIntakeField(root, requirement) {
  const path = join(root, requirement);
  const before = await readFile(path, "utf8");
  assert.match(before, /^intake: /m, "材料の前提: 要件の文書の front matter に intake の欄がある");
  await writeFile(path, before.replace(/^intake:.*\n/m, "").replace(/^status:.*$/m, "status: accepted"));
}

async function assertSentToIntakeApprove(root, { session, id }, label) {
  await assertRefusedEverywhere(root, USE_INTAKE, label, { session, boardRoute: "intake approve" });
  await assert.rejects(buildDecisionPage(root, { session, gate: "product-intent" }), (error) => {
    assert.match(error.message, new RegExp(`\\n次の手: [^\\n]*node tools/harness\\.mjs intake approve --id ${id} --via chat --quote `), label);
    return true;
  });
  const button = (await gateActions(root, session)).buttons.find((entry) => entry.gate === "product-intent");
  assert.match(button.command, new RegExp(`intake approve --id ${id} `), `${label}: board の欄は依頼の承認の行を出す`);
  const page = await decisionPageData(root, session, "product-intent");
  assert.match(page.error, /intake approve/, `${label}: board の判断の頁は依頼の承認のボタンへ案内する`);
}

test("依頼から作った形 3 のまとまりの文書: intake: の欄を消して status を accepted にしても、依頼の記録があるので intake approve へ案内して断る（止める未決・雛形の残りを通さない）", async (t) => {
  const { root, manifest, session, requirement } = await intakeProject(t, { tier: "2" });
  assert.equal((await requirementApprovalStatus(root, requirement)).canApprove, false, "材料の前提: 作った直後の組は承認を止める物が残る");
  await assertSentToIntakeApprove(root, { session, id: manifest.id }, "欄がある");
  await stripIntakeField(root, requirement);
  await assertSentToIntakeApprove(root, { session, id: manifest.id }, "欄を消した");
});

test("依頼から作った形 2 の文書: intake: の欄を消しても intake approve へ案内して断る。別の作業記録に同じ要件のパスを結んでも同じ", async (t) => {
  const { root, manifest, session, requirement } = await intakeProject(t, {});
  // 欄があり、依頼の承認がまだの要件を別の作業記録に結んだ時も、依頼の承認へ案内する（承認が済んだ時の案内にしない）。
  await writeFile(join(root, "work/sessions/S-0.md"), sessionText("S-0", requirement));
  await assertSentToIntakeApprove(root, { session: "S-0", id: manifest.id }, "欄あり・承認の前・別の作業記録");
  await stripIntakeField(root, requirement);
  await assertSentToIntakeApprove(root, { session, id: manifest.id }, "欄を消した形 2");
  // 依頼の作業記録でない作業記録に、同じ要件のパスを結ぶ（台帳の要件のパスから逆に引く）。
  await writeFile(join(root, "work/sessions/S-2.md"), sessionText("S-2", requirement));
  await assertSentToIntakeApprove(root, { session: "S-2", id: manifest.id }, "別の作業記録");
});

// ---- 依頼の記録の無い形 1・形 2 の文書（前からある案件の取り込み） ----
test("依頼の記録の無い形 1・形 2 の文書は今までどおり通り、受領証に承認した範囲は付かない。accepted でない文書は、日本語の理由と次の手で断る", async (t) => {
  const documents = {
    "形 1": "---\nstatus: accepted\n---\n# 在庫\n\n## 受入条件\n\n- AC-01: 在庫が足りない注文を断る\n",
    "形 2": "---\ndoc_format: 2\nstatus: accepted\n---\n# 在庫\n\n## 受入条件\n\n- AC-01: 在庫が足りない注文を断る\n",
  };
  for (const [label, text] of Object.entries(documents)) {
    const root = await emptyProject(t);
    const requirement = "docs/product/requirements/demo.md";
    await mkdir(join(root, "docs/product/requirements"), { recursive: true });
    await writeFile(join(root, requirement), text);
    await writeFile(join(root, `work/sessions/${SESSION}.md`), sessionText(SESSION, requirement));
    const button = (await gateActions(root, SESSION)).buttons.find((entry) => entry.gate === "product-intent");
    assert.deepEqual([button.route, button.available], ["decision page", true], label);
    const receipt = await approveViaBoard(root, BOARD);
    assert.ok(receipt.artifactHashes[requirement], label);
    assert.equal("requirementScopes" in receipt, false, label);
    assert.equal("requirementScopes" in await readJson(join(root, RECEIPT)), false, label);
  }
  const root = await emptyProject(t);
  const requirement = "docs/product/requirements/demo.md";
  await mkdir(join(root, "docs/product/requirements"), { recursive: true });
  await writeFile(join(root, requirement), documents["形 1"].replace("status: accepted", "status: draft"));
  await writeFile(join(root, `work/sessions/${SESSION}.md`), sessionText(SESSION, requirement));
  await assertRefusedEverywhere(root, /status が accepted になっていません（今は draft）/, "draft の文書");
  await assert.rejects(buildDecisionPage(root, { session: SESSION, gate: "product-intent" }), /\n次の手: [^\n]*intake create[^\n]*intake approve/);
});

// ---- 場所の書き方（実際の場所で比べる） ----
// 大文字と小文字を区別しないファイルの置き場か（その案件の中で確かめる。置き場の種類を決めつけない）。
const caseInsensitive = (root) => exists(join(root, "docs/product/Requirements"));
const DOTTED = "docs/product/requirements/../requirements/10-在庫.md";
const DOUBLED = "docs//product/requirements/10-在庫.md";
const UPPER = "docs/product/Requirements/10-在庫.md";

test("要件の文書の場所は実際の場所で比べる: ..・重なる区切り・./・区切りの向きは同じ場所、案件の外は場所なし。大文字と小文字だけ違う書き方は、区別しない置き場でだけ同じ場所", async (t) => {
  const root = await unitSet(t);
  for (const spelled of [DOTTED, DOUBLED, `./${UNIT}`, UNIT.replaceAll("/", "\\"), "docs/product/requirements/./10-在庫.md"]) {
    assert.equal(sameRequirementLocation(root, spelled, UNIT), true, spelled);
    assert.equal(unitRequirementPath(root, spelled), UNIT, spelled);
    assert.equal(await isUnitRequirementFile(root, spelled), true, spelled);
  }
  assert.deepEqual(requirementLocations(root, UNIT), [UNIT]);
  for (const outside of ["../outside.md", "", "unassigned", null]) assert.deepEqual(requirementLocations(root, outside), [], String(outside));
  // 無いファイルは、ある所までを実際の名前にして、残りを書いたとおりに足す。
  assert.deepEqual(requirementLocations(root, "docs/product/requirements/../requirements/無い.md"), ["docs/product/requirements/無い.md"]);
  assert.equal(unitRequirementPath(root, "docs/product/requirements/sub/10-在庫.md"), null);
  assert.equal(unitRequirementPath(root, "docs/product/10-在庫.md"), null);
  if (await caseInsensitive(root)) {
    assert.equal(sameRequirementLocation(root, UPPER, UNIT), true, "区別しない置き場: 同じ文書");
    assert.equal(sameRequirementLocation(root, UNIT.replace("10-在庫.md", "10-在庫.MD"), UNIT), true, "区別しない置き場: ファイルの名前の大文字と小文字");
    assert.equal(await isUnitRequirementFile(root, UPPER), true);
  } else {
    // 区別する置き場: 大文字と小文字だけ違うフォルダーは別の場所。そこへ置いた別の文書を、正本の組の文書と同じと言わない。
    await mkdir(join(root, "docs/product/Requirements"), { recursive: true });
    await writeFile(join(root, UPPER), "---\nstatus: accepted\n---\n# 別の文書\n");
    assert.equal(sameRequirementLocation(root, UPPER, UNIT), false, "区別する置き場: 別の文書");
    assert.equal(await isUnitRequirementFile(root, UPPER), false);
  }
});

test("形 3 の組（依頼の記録なし）: 作業記録の requirement を .. 入り・重なる区切り・大文字と小文字違いで書いても、止める物が残る組は断り、止める物の無い組は承認した範囲を固定する", async (t) => {
  const probe = await unitSet(t);
  const spellings = [DOTTED, DOUBLED, ...(await caseInsensitive(probe) ? [UPPER] : [])];
  for (const spelled of spellings) {
    const stopped = await unitSet(t, setFiles({ issue: ISSUE_STOP }), spelled);
    await assertRefusedEverywhere(stopped, BLOCKED, spelled);
    const clean = await unitSet(t, setFiles(), spelled);
    const receipt = await approveViaBoard(clean, BOARD);
    assert.equal(receipt.requirementScopes?.[0]?.unit, UNIT, spelled);
    assert.equal((await approvalScopeStatus(clean, SESSION)).state, "current", spelled);
  }
});

test("依頼から作った形 2 の文書: 欄を消し、別の作業記録から .. 入り・重なる区切り・大文字と小文字違いの書き方で指しても、依頼の記録を逆に引いて intake approve へ案内する", async (t) => {
  const { root, manifest, requirement } = await intakeProject(t, {});
  await stripIntakeField(root, requirement);
  const spellings = [requirement.replace("docs/product/", "docs/product/../product/"), requirement.replace("docs/", "docs//"),
    // 区別しない置き場では、フォルダーの名前・ファイルの名前の大文字と小文字だけ違う書き方も同じ文書。
    ...(await caseInsensitive(root) ? [requirement.replace("docs/product/requirements", "docs/product/Requirements"), requirement.replace(/\.md$/, ".MD")] : [])];
  for (const [index, spelled] of spellings.entries()) {
    const session = `S-${index + 2}`;
    await writeFile(join(root, `work/sessions/${session}.md`), sessionText(session, spelled));
    await assertSentToIntakeApprove(root, { session, id: manifest.id }, spelled);
  }
});

// ---- 依頼の承認が済んだ要件を、別の作業記録で扱う ----
const APPROVED_ELSEWHERE = /の承認は済んでいます。別の作業記録（S-2）からは承認しません/;

// 手で置く依頼の記録（合成。台帳の要件の場所と状態だけを使う場面用）。
async function putManifest(root, id, { status, requirementPath, sessionId = `${id}-delivery` }) {
  await mkdir(join(root, "docs/product/intake", id), { recursive: true });
  await writeFile(join(root, "docs/product/intake", id, "intake.json"), JSON.stringify({ id, sessionId, status, artifacts: { requirementPath } }));
}

async function approvedIntake(t) {
  const made = await intakeProject(t, {});
  for (const question of made.manifest.questions) await answerAsHuman(made.root, { id: made.manifest.id, question: question.id, answer: "合成の答え。試験の値", actor: "owner" });
  const approved = await approveAsHuman(made.root, { id: made.manifest.id, actor: "owner" });
  assert.equal(approved.status, "accepted", "材料の前提: 依頼の承認が済んだ");
  await writeFile(join(made.root, "work/sessions/S-2.md"), sessionText("S-2", made.requirement));
  return made;
}

const NEW_INTAKE_LINE = 'node tools/harness.mjs intake create --title "題" --summary "変える事"';

test("依頼の承認が済んだ要件を別の作業記録で扱う（依頼の作業記録が進行中）: 文書に intake: の欄がある時は断り、進めない intake approve の行は出さず、依頼の作業記録へ案内する（案内の行は打てる）", async (t) => {
  const { root, manifest, session, requirement } = await approvedIntake(t);
  assert.match(await readFile(join(root, requirement), "utf8"), /^intake: /m, "材料の前提: 欄がある");
  assert.match(await readFile(join(root, `work/sessions/${session}.md`), "utf8"), /^status: active$/m, "材料の前提: 依頼の作業記録が進行中");
  await assertRefusedEverywhere(root, APPROVED_ELSEWHERE, "欄あり・承認済み・別の作業記録", { session: "S-2" });
  const contextLine = `node tools/harness.mjs context --session ${session}`;
  await assert.rejects(buildDecisionPage(root, { session: "S-2", gate: "product-intent" }), (error) => {
    assert.ok(error.message.includes(`\n次の手: 続きは依頼の作業記録（${session}）で進める: ${contextLine}。`), error.message);
    assert.ok(error.message.includes(`\n次の手: 中身を変える時は、新しい依頼にする: ${NEW_INTAKE_LINE}。`), error.message);
    assert.doesNotMatch(error.message, /intake approve|approval create --session/, "進めない行を出さない");
    return true;
  });
  const button = (await gateActions(root, "S-2")).buttons.find((entry) => entry.gate === "product-intent");
  assert.equal(button.command, contextLine, "board の欄も、打てば進む行だけ");
  assert.equal(manifest.sessionId, session);
  // 案内の 2 行を、案件の中の道具で実際に打つ（1 行目は読むだけで、依頼の作業記録の今の場所が出る。2 行目は新しい依頼ができる）。
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await cp(join(repository, "harness/templates"), join(root, "harness/templates"), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, ["tools/harness.mjs", ...args], { cwd: root, encoding: "utf8" });
  const shown = run("context", "--session", session);
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes(session), "依頼の作業記録が出る");
  const created = run("intake", "create", "--title", "題", "--summary", "変える事");
  assert.equal(created.status, 0, created.stderr);
});

test("依頼の承認が済んだ要件を別の作業記録で扱う（依頼の作業記録が終わっている・読めない）: 依頼の作業記録へは案内せず、新しい依頼の行だけを出す（board の欄の行も同じ）", async (t) => {
  const scenes = [
    ["終わっている", async (root, session) => { const path = join(root, `work/sessions/${session}.md`); await writeFile(path, (await readFile(path, "utf8")).replace(/^status: active$/m, "status: completed")); }],
    ["読めない", async (root, session) => { await rm(join(root, `work/sessions/${session}.md`)); }],
  ];
  for (const [label, close] of scenes) {
    const { root, session } = await approvedIntake(t);
    await close(root, session);
    await assertRefusedEverywhere(root, APPROVED_ELSEWHERE, label, { session: "S-2" });
    await assert.rejects(buildDecisionPage(root, { session: "S-2", gate: "product-intent" }), (error) => {
      assert.ok(error.message.endsWith(`\n次の手: 依頼の作業記録（${session}）は進行中でないので、続きも中身の変更も、新しい依頼にする: ${NEW_INTAKE_LINE}。`), `${label}: ${error.message}`);
      assert.doesNotMatch(error.message, /context --session|intake approve|approval create --session/, `${label}: 進めない行を出さない`);
      return true;
    });
    const button = (await gateActions(root, "S-2")).buttons.find((entry) => entry.gate === "product-intent");
    assert.equal(button.command, NEW_INTAKE_LINE, `${label}: board の欄の行`);
  }
});

test("依頼の承認が済んだ要件を別の作業記録で扱う: 文書に intake: の欄が無く、結ぶ依頼が全部 accepted なら approval create を通す（形 3 の組なら、止めの点検と固定は掛かる）", async (t) => {
  const { root, requirement } = await approvedIntake(t);
  // 人が後から、同じ場所に要件を置き直した（欄なし・受け入れ済み）。
  await writeFile(join(root, requirement), "---\nstatus: accepted\n---\n# 在庫（置き直した）\n\n## 受入条件\n\n- AC-01: 在庫が足りない注文を断る\n");
  const button = (await gateActions(root, "S-2")).buttons.find((entry) => entry.gate === "product-intent");
  assert.deepEqual([button.route, button.available, button.reason], ["decision page", true, null]);
  const receipt = await approveViaBoard(root, { ...BOARD, session: "S-2" });
  assert.ok(receipt.artifactHashes[requirement]);
  assert.equal("requirementScopes" in receipt, false);
  // 形 3 の組: 承認が済んだ依頼の記録が結んでいても、止める物が残れば断り、無ければ承認した範囲を固定する。
  const stopped = await unitSet(t, setFiles({ issue: ISSUE_STOP }));
  await putManifest(stopped, "I-1", { status: "accepted", requirementPath: UNIT });
  await assertRefusedEverywhere(stopped, BLOCKED, "形 3・承認済みの依頼・止める未決");
  const clean = await unitSet(t);
  await putManifest(clean, "I-1", { status: "accepted", requirementPath: UNIT });
  assert.equal((await approveViaBoard(clean, BOARD)).requirementScopes?.[0]?.unit, UNIT);
});

test("結ぶ依頼に accepted でない物が 1 つでもあれば、欄が無くても intake approve へ案内して断る（承認の前の依頼の ID を出す）", async (t) => {
  const root = await emptyProject(t);
  const requirement = "docs/product/requirements/demo.md";
  await mkdir(join(root, "docs/product/requirements"), { recursive: true });
  await writeFile(join(root, requirement), "---\nstatus: accepted\n---\n# 在庫\n\n## 受入条件\n\n- AC-01: 在庫が足りない注文を断る\n");
  await writeFile(join(root, `work/sessions/${SESSION}.md`), sessionText(SESSION, requirement));
  await putManifest(root, "I-1", { status: "accepted", requirementPath: requirement });
  await putManifest(root, "I-2", { status: "needs-answers", requirementPath: "docs/product/requirements/../requirements/demo.md" });
  await assertSentToIntakeApprove(root, { session: SESSION, id: "I-2" }, "承認の前の依頼が 1 つある");
});

// ---- 読めない依頼の記録・読めない欄 ----
async function plainProject(t, frontMatter = "status: accepted") {
  const root = await emptyProject(t);
  const requirement = "docs/product/requirements/demo.md";
  await mkdir(join(root, "docs/product/requirements"), { recursive: true });
  await writeFile(join(root, requirement), `---\n${frontMatter}\n---\n# 在庫\n\n## 受入条件\n\n- AC-01: 在庫が足りない注文を断る\n`);
  await writeFile(join(root, `work/sessions/${SESSION}.md`), sessionText(SESSION, requirement));
  return { root, requirement };
}

test("読めない依頼の記録がある時は、作るものの決定を approval create で承認しない（どの記録かと、git で戻す手を言う）。ほかの読み手は今までどおり読み飛ばす", async (t) => {
  const { root } = await plainProject(t);
  for (const [id, broken] of [["I-1", "{"], ["I-2", "[1]"]]) {
    await mkdir(join(root, "docs/product/intake", id), { recursive: true });
    await writeFile(join(root, "docs/product/intake", id, "intake.json"), broken);
  }
  // 依頼の記録の無いフォルダーは、読めない記録に数えない。
  await mkdir(join(root, "docs/product/intake/空のフォルダー"), { recursive: true });
  await assertRefusedEverywhere(root, /依頼の記録を読めません: docs\/product\/intake\/I-1\/intake\.json、docs\/product\/intake\/I-2\/intake\.json。/, "読めない依頼の記録");
  await assert.rejects(buildDecisionPage(root, { session: SESSION, gate: "product-intent" }), /\n次の手: 読めない依頼の記録を git で戻す: git checkout -- docs\/product\/intake\/I-1\/intake\.json docs\/product\/intake\/I-2\/intake\.json/);
  await assert.rejects(buildDecisionPage(root, { session: SESSION, gate: "product-intent" }), /\n次の手: git に無い・戻せない時は、記録を消さずに、どの依頼の記録が読めないかを人に伝えて、直し方を決めてもらう。$/);
  assert.equal(await intakeForSession(root, SESSION), null, "作業記録から依頼を探す読み手は、読めない記録を読み飛ばす");
  // 直すと通る。
  await rm(join(root, "docs/product/intake/I-1"), { recursive: true });
  await rm(join(root, "docs/product/intake/I-2"), { recursive: true });
  assert.ok((await approveViaBoard(root, BOARD)).artifactHashes);
});

test("intake: の欄が読めない形で、結ぶ依頼の記録も無い時は、欄の値と直し方を言って断る（打てない --id <依頼の ID> の行を出さない）", async (t) => {
  const { root, requirement } = await plainProject(t, "status: accepted\nintake: どこかの依頼");
  await assertRefusedEverywhere(root, /front matter の intake: の欄を読めません（今の値: どこかの依頼）/, "読めない欄");
  await assert.rejects(buildDecisionPage(root, { session: SESSION, gate: "product-intent" }), (error) => {
    assert.ok(error.message.includes(`\n次の手: 欄を git で前の値に戻す（前の値は git log -p -- ${requirement} で確かめる）`), error.message);
    assert.doesNotMatch(error.message, /--id /, "打てない行を出さない");
    return true;
  });
});
