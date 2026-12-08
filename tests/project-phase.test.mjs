// 案件の工程（tools/lib/project-phase.mjs）: 根拠の記録（依頼の記録・承認の受領証・task・審判・配備の記録）から
// まとまりごとの工程と状態、案件全体の工程を導く。作業記録の phase と intake.json の status は承認の根拠にしない。
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import test from "node:test";
import { STAGES, STAGE_LABEL, PHASE_TO_STAGE, projectPhase, editApprovalPending, editApprovalReason, renderPhaseBlock, renderPhaseLine, renderPhaseTable } from "../tools/lib/project-phase.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function project(t, { product = true, tools = false } = {}) {
  const temporaryBase = await realpath(tmpdir());
  const root = await mkdtemp(join(temporaryBase, "harness-project-phase-"));
  t.after(async () => {
    assert.ok(root.startsWith(`${temporaryBase}${sep}`));
    await rm(root, { recursive: true, force: true });
  });
  if (product) await put(root, "product.config.json", { displayName: "試験の製品" });
  if (tools) await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  return root;
}

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

const sessionOf = (id) => `${id}-delivery`;

// intake create と同じ形の依頼の記録（必要な欄だけ）。
async function intake(root, id, { title = id, status = "needs-answers", ui = false, selectedIds = [], sessionId = sessionOf(id), updatedAt = "2026-12-01T00:00:00Z" } = {}) {
  await put(root, `docs/product/intake/${id}/intake.json`, {
    schemaVersion: 1, id, sessionId, title, summary: "試験", status,
    capabilities: { ui, dataUpdate: false, genie: false, metrics: false },
    workloadSelection: { selectedIds, workloads: [], unknown: false },
    questions: [], decisions: [], createdAt: "2026-12-01T00:00:00Z", updatedAt,
    artifacts: { sessionPath: `work/sessions/${sessionId}.md` },
  });
}

async function receipt(root, sessionId, gate = "product-intent", decision = "approved") {
  await put(root, `work/approvals/${sessionId}/${gate}.json`, { schemaVersion: 1, sessionId, gate, decision, actor: "user", evidence: "試験", decidedAt: "2026-12-01T00:00:00Z", artifactHashes: {} });
}

async function task(root, id, sessionId, status) {
  await put(root, `work/tasks/${id}.md`, `---\nid: ${id}\ntitle: 試験の task\nsession: ${sessionId}\nstatus: ${status}\n---\n\n# 試験の task\n`);
}

// 審判の記録。results は AC ごとの result.status（null は未実行）。
async function verdict(root, sessionId, results, at = "2026-12-01T10:00:00.000Z") {
  await put(root, `work/verdict/${sessionId}.json`, {
    schemaVersion: 1, session: sessionId, requirement: "docs/product/requirements/x.md", requirementSha256: "0".repeat(64), testSpecs: [],
    items: results.map((status, index) => ({ ac: `AC-0${index + 1}`, task: null, checks: [{ kind: "test", argv: ["node", "-v"], files: [] }],
      result: status ? { status, at, checks: [] } : null })),
    baseline: null, createdAt: at, updatedAt: at,
  });
}

async function session(root, sessionId, { phase = "define", status = "active", current = "要件を書いている", next = "人に要件を見せる" } = {}) {
  await put(root, `work/sessions/${sessionId}.md`, `---\nid: ${sessionId}\ntitle: 試験\nstatus: ${status}\nphase: ${phase}\nupdated: 2026-12-02T00:00:00Z\n---\n\n# 作業セッション\n\n## 記録 2026-12-02T00:00:00Z\n\n- 要約: ${current}\n- 次: ${next}\n`);
}

const unitOf = (result, id) => [...result.units, ...result.recentDone].find((unit) => unit.id === id);
const stageState = (unit) => unit && `${unit.stage}/${unit.state}`;

// 編集の確認の対象（決めること 3 の 3）は、開いているまとまりのうち要件の承認の受領証が無いもの（進行中も承認待ちも）だけ。
// 設計・人の承認待ち（画面の試作の承認待ち）は対象にしない（試作は製品のコードに書いてから ui-mock の承認を受けるための規則の変更）。
// この fixture の組では受領証の無いまとまりは要件定義に導かれるので、projectPhase の units から同じ物を選べる。
// 編集の確認の units は、人がすること（humanAction）を足した形なので、それを除いて比べる。
async function assertEditPendingMatches(root) {
  const [phase, pending] = await Promise.all([projectPhase(root), editApprovalPending(root)]);
  const expected = phase.units.filter((unit) => unit.stage === "requirements");
  assert.ok(pending.units.every((unit) => ["answer", "approve"].includes(unit.humanAction)), "人がすることは answer か approve");
  assert.deepEqual(pending.units.map(({ humanAction, ...unit }) => unit), expected, "編集の確認の対象は projectPhase の要件定義のまとまりと同じ");
  assert.equal(pending.pending, expected.length > 0);
  return phase;
}

test("工程の語と対応表: 5 工程と、作業記録の phase の 8 値の対応", () => {
  assert.deepEqual(STAGES, ["requirements", "design", "implementation", "test", "release"]);
  assert.deepEqual(Object.values(STAGE_LABEL), ["要件定義", "設計", "実装", "試験", "リリース"]);
  assert.deepEqual(PHASE_TO_STAGE, { define: "requirements", mock: "design", design: "design", plan: "design", implement: "implementation", verify: "test", review: "test", release: "release" });
});

test("案件で無い（product.config.json が無い、ハーネス本体）・依頼の記録が無い案件は active: false で、表示は空", async (t) => {
  const harness = await project(t, { product: false });
  await intake(harness, "20261201-000000-000-売上", { status: "ready-for-approval" });
  const inactive = { active: false, overall: null, units: [], awaitingApproval: [], recentDone: [] };
  assert.deepEqual(await projectPhase(harness), inactive);
  assert.deepEqual(await editApprovalPending(harness), { pending: false, units: [] });
  const empty = await project(t);
  assert.deepEqual(await projectPhase(empty), inactive);
  assert.equal(renderPhaseBlock(await projectPhase(empty)), "");
  assert.equal(renderPhaseLine(await projectPhase(empty), { buildRequest: true }), "");
  assert.deepEqual(await editApprovalPending(empty), { pending: false, units: [] });
  // ハーネス本体の実物も案件ではない。
  assert.equal((await projectPhase(repository)).active, false);
});

test("表の行 8・7: 依頼の記録だけは要件定義・進行中、ready-for-approval は要件定義・人の承認待ち", async (t) => {
  const root = await project(t);
  await intake(root, "20261201-000000-000-売上", { title: "売上の一覧" });
  await intake(root, "20261201-000000-001-在庫", { title: "在庫の画面", status: "ready-for-approval" });
  const result = await assertEditPendingMatches(root);
  assert.equal(result.active, true);
  const sales = unitOf(result, "20261201-000000-000-売上"), stock = unitOf(result, "20261201-000000-001-在庫");
  assert.equal(stageState(sales), "requirements/in-progress");
  assert.equal(stageState(stock), "requirements/awaiting-approval");
  assert.equal(stock.label, "要件定義・人の承認待ち");
  assert.equal(stock.next, "人が要件を読んで承認する", "作業記録が無いまとまりの次は根拠から機械で書く");
  assert.deepEqual(stock.evidence, ["docs/product/intake/20261201-000000-001-在庫/intake.json"]);
  assert.deepEqual(result.awaitingApproval.map((unit) => unit.id), ["20261201-000000-001-在庫"]);
  assert.deepEqual(result.overall, { stage: "requirements", state: "awaiting-approval", label: "要件定義・人の承認待ち" }, "人の承認待ちを先に");
});

test("表の行 6・5: 要件の受領証があり task が ready 以前なら設計・進行中、画面の承認が要るのに ui-mock の受領証が無ければ設計・人の承認待ち", async (t) => {
  const root = await project(t);
  const api = "20261201-000000-000-受注API", screen = "20261201-000000-001-売上画面", byWorkload = "20261201-000000-002-ダッシュボード";
  await intake(root, api, { status: "accepted" });
  await receipt(root, sessionOf(api));
  await task(root, "TV-01", sessionOf(api), "ready");
  await intake(root, screen, { status: "accepted", ui: true, title: "売上の画面" });
  await receipt(root, sessionOf(screen));
  // capabilities.ui を false に書き換えても、作業の種類の選択（dashboard）から画面の承認が要ると読む。
  await intake(root, byWorkload, { status: "accepted", ui: false, selectedIds: ["dashboard"] });
  await receipt(root, sessionOf(byWorkload));
  let result = await assertEditPendingMatches(root);
  assert.equal(stageState(unitOf(result, api)), "design/in-progress");
  assert.equal(stageState(unitOf(result, screen)), "design/awaiting-approval");
  assert.equal(unitOf(result, screen).next, "人が画面の試作を見て承認する");
  assert.ok(unitOf(result, screen).evidence.includes(`work/approvals/${sessionOf(screen)}/product-intent.json`));
  assert.equal(stageState(unitOf(result, byWorkload)), "design/awaiting-approval");
  assert.equal(renderPhaseLine(result), "工程: 設計（人の承認待ち: 売上の画面 ほか 1 件）");
  // 表示には設計・人の承認待ちを出すが、編集の確認の対象にはしない（画面の試作は製品のコードに書く）。
  assert.deepEqual(await editApprovalPending(root), { pending: false, units: [] });
  await receipt(root, sessionOf(screen), "ui-mock");
  result = await assertEditPendingMatches(root);
  assert.equal(stageState(unitOf(result, screen)), "design/in-progress", "ui-mock の受領証があれば設計・進行中");
});

test("表の行 4・3: task の running は実装、verifying か審判の一部の合格は試験", async (t) => {
  const root = await project(t);
  const a = "20261201-000000-000-A", b = "20261201-000000-001-B", c = "20261201-000000-002-C";
  for (const id of [a, b, c]) { await intake(root, id, { status: "accepted", ui: true }); await receipt(root, sessionOf(id)); }
  await task(root, "TA-01", sessionOf(a), "running");
  await task(root, "TA-02", sessionOf(a), "ready");
  await task(root, "TB-01", sessionOf(b), "verifying");
  await task(root, "TB-02", sessionOf(b), "running");
  await verdict(root, sessionOf(c), ["pass", "fail"]);
  const result = await assertEditPendingMatches(root);
  assert.equal(stageState(unitOf(result, a)), "implementation/in-progress", "ui-mock が無くても running の task があれば実装（表の上の行が先）");
  assert.deepEqual(unitOf(result, a).evidence.filter((path) => path.startsWith("work/tasks/")), ["work/tasks/TA-01.md"]);
  assert.equal(stageState(unitOf(result, b)), "test/in-progress");
  assert.equal(stageState(unitOf(result, c)), "test/in-progress", "審判の一部の合格は審判を回している途中");
  assert.deepEqual(result.awaitingApproval, []);
  assert.equal(result.overall.stage, "implementation", "開いているまとまりのうち最も前の工程");
});

test("表の行 2・1: 審判の合格はリリース・進行中、合格の後の配備の結果の記録があればリリース・済み", async (t) => {
  const root = await project(t);
  const shipped = "20261201-000000-000-出荷", waiting = "20261201-000000-001-配備待ち";
  for (const id of [shipped, waiting]) { await intake(root, id, { status: "accepted" }); await receipt(root, sessionOf(id)); await task(root, `T${id.slice(-1) === "荷" ? "S" : "W"}-01`, sessionOf(id), "done"); }
  await verdict(root, sessionOf(shipped), ["pass", "pass"], "2026-12-01T10:00:00.000Z");
  await verdict(root, sessionOf(waiting), ["pass"], "2026-12-03T10:00:00.000Z");
  // 配備の結果の記録は、出荷の審判の合格（12/01）の後で、配備待ちの審判の合格（12/03）より前。
  await put(root, "work/evidence/deployments/20261202-000000-000-dev-outcome.md", "# 配備の結果\n");
  // 許可の記録（hook が書く .json）は結果ではないので数えない。
  await put(root, "work/evidence/deployments/20261204-000000-000-dev.json", "{}");
  const result = await assertEditPendingMatches(root);
  const done = unitOf(result, shipped);
  assert.equal(stageState(done), "release/done");
  assert.ok(done.evidence.includes("work/evidence/deployments/20261202-000000-000-dev-outcome.md"));
  assert.deepEqual(result.recentDone.map((unit) => unit.id), [shipped], "済みは units に入れず recentDone に残す");
  assert.ok(!result.units.some((unit) => unit.id === shipped));
  assert.equal(stageState(unitOf(result, waiting)), "release/in-progress", "合格より前の配備の記録は数えない");
  assert.equal(result.overall.label, "リリース・進行中");
});

test("済みのまとまりだけの案件は全体がリリース・済みで、済みは最近の 3 件まで", async (t) => {
  const root = await project(t);
  for (const n of [1, 2, 3, 4]) {
    const id = `20261201-000000-00${n}-機能${n}`;
    await intake(root, id, { status: "accepted" });
    await receipt(root, sessionOf(id));
    await verdict(root, sessionOf(id), ["pass"], `2026-12-0${n}T00:00:00.000Z`);
    await put(root, `work/evidence/deployments/2026120${n}-120000-000-dev-outcome.md`, "# 配備の結果\n");
  }
  const result = await projectPhase(root);
  assert.deepEqual(result.units, []);
  assert.equal(result.recentDone.length, 3);
  assert.deepEqual(result.overall, { stage: "release", state: "done", label: "リリース・済み" });
  assert.match(renderPhaseBlock(result), /済み（最近）/);
});

test("受領証の取り消し（revoked）は、task が実行中でも要件定義・人の承認待ちに戻る", async (t) => {
  const root = await project(t);
  const id = "20261201-000000-000-売上";
  await intake(root, id, { status: "needs-answers" });
  await receipt(root, sessionOf(id), "product-intent", "revoked");
  await task(root, "TV-01", sessionOf(id), "running");
  const result = await assertEditPendingMatches(root);
  assert.equal(stageState(unitOf(result, id)), "requirements/awaiting-approval");
  assert.match(unitOf(result, id).reason, /取り消されています/);
  assert.equal((await editApprovalPending(root)).pending, true);
});

test("承認の根拠は受領証だけ: intake.json の status を accepted に、作業記録の phase を implement に書き換えても工程は変わらない", async (t) => {
  const root = await project(t);
  const id = "20261201-000000-000-売上", other = "20261201-000000-001-在庫";
  await intake(root, id, { status: "ready-for-approval", title: "売上" });
  await session(root, sessionOf(id), { phase: "define" });
  const before = await projectPhase(root);
  assert.equal(stageState(unitOf(before, id)), "requirements/awaiting-approval");
  // AI が書き換えられる欄を書き換える。
  await intake(root, id, { status: "accepted", title: "売上" });
  await session(root, sessionOf(id), { phase: "implement" });
  const after = await assertEditPendingMatches(root);
  assert.equal(stageState(unitOf(after, id)), "requirements/in-progress", "受領証が無ければ承認済み（設計）にならない");
  assert.notEqual(unitOf(after, id).stage, "implementation", "作業記録の phase は工程に使わない");
  // 作業記録の ID を別の依頼の承認済みの受領証へ向けても、この依頼の承認にはならない。
  await intake(root, other, { status: "accepted" });
  await receipt(root, sessionOf(other));
  await intake(root, id, { status: "accepted", title: "売上", sessionId: sessionOf(other) });
  const pointed = await projectPhase(root);
  assert.equal(stageState(unitOf(pointed, id)), "requirements/in-progress");
  assert.match(unitOf(pointed, id).reason, /この依頼の物ではありません/);
});

test("壊れた JSON・欠けたファイルで例外を投げず、そのまとまりを要件定義・進行中に倒して理由を書く", async (t) => {
  const root = await project(t);
  await put(root, "docs/product/intake/20261201-000000-000-壊れ/intake.json", "{ 壊れている");
  await mkdir(join(root, "docs/product/intake/20261201-000000-001-作成中"), { recursive: true });
  const id = "20261201-000000-002-受領証";
  await intake(root, id, { status: "accepted" });
  await put(root, `work/approvals/${sessionOf(id)}/product-intent.json`, "壊れた受領証");
  await put(root, "work/tasks/TX-01.md", "frontmatter が無い task");
  await put(root, `work/verdict/${sessionOf(id)}.json`, "[1,2");
  const result = await assertEditPendingMatches(root);
  assert.equal(stageState(unitOf(result, "20261201-000000-000-壊れ")), "requirements/in-progress");
  assert.match(unitOf(result, "20261201-000000-000-壊れ").reason, /読めません/);
  assert.equal(stageState(unitOf(result, "20261201-000000-001-作成中")), "requirements/in-progress");
  assert.match(unitOf(result, "20261201-000000-001-作成中").reason, /ありません/);
  assert.equal(stageState(unitOf(result, id)), "requirements/in-progress", "読めない受領証は承認済みと数えない");
  assert.match(unitOf(result, id).reason, /受領証を読めません/);
});

// 規則の変更（編集の判定を足した時）: 前は閉じた作業記録のまとまりも開いているまとまりに残し「次」を機械で書いていた。
// 今は作業記録が閉じた（completed・superseded）済みでないまとまりを取りやめとして units から外すので、閉じた後の「次」は
// 進行中でない作業記録（blocked）で確かめ、閉じた時は units から消えることを確かめる。
test("今と次は結び付く進行中の作業記録から写し、進行中でない作業記録は使わない。閉じた作業記録のまとまりは取りやめとして外す", async (t) => {
  const root = await project(t);
  const id = "20261201-000000-000-売上";
  await intake(root, id, { status: "accepted" });
  await receipt(root, sessionOf(id));
  await session(root, sessionOf(id), { phase: "mock", current: "画面の部品を選んだ", next: "架空データで一覧を作る" });
  let unit = unitOf(await projectPhase(root), id);
  assert.equal(unit.current, "画面の部品を選んだ");
  assert.equal(unit.next, "架空データで一覧を作る");
  assert.equal(unit.sessionId, sessionOf(id));
  assert.ok(unit.evidence.includes(`work/sessions/${sessionOf(id)}.md`));
  await session(root, sessionOf(id), { status: "blocked" });
  unit = unitOf(await projectPhase(root), id);
  assert.equal(unit.current, null);
  assert.equal(unit.next, "設計を具体化し、task を作って実装に進む");
  for (const status of ["completed", "superseded"]) {
    await session(root, sessionOf(id), { status });
    const result = await projectPhase(root);
    assert.equal(unitOf(result, id), undefined, `${status}: 作業記録が閉じた済みでないまとまりは units にも済みにも入れない`);
    assert.equal(result.overall, null);
  }
});

test("作業記録が閉じたまとまり: 済みでなければ承認待ちにも編集の確認にも入れず、済みなら済み（最近）に残す", async (t) => {
  const root = await project(t);
  const dropped = "20261201-000000-000-取りやめ", shipped = "20261201-000000-001-出荷", open = "20261201-000000-002-続き";
  await intake(root, dropped, { status: "ready-for-approval", title: "取りやめた依頼" });
  await session(root, sessionOf(dropped), { status: "superseded" });
  await intake(root, shipped, { status: "accepted" });
  await receipt(root, sessionOf(shipped));
  await verdict(root, sessionOf(shipped), ["pass"], "2026-12-01T10:00:00.000Z");
  await put(root, "work/evidence/deployments/20261202-000000-000-dev-outcome.md", "# 配備の結果\n");
  await session(root, sessionOf(shipped), { status: "completed" });
  // 作業記録のファイルが無いまとまりは開いているとみなす。
  await intake(root, open, { status: "needs-answers", title: "続きの依頼" });
  const result = await assertEditPendingMatches(root);
  assert.deepEqual(result.units.map((unit) => unit.id), [open]);
  assert.deepEqual(result.awaitingApproval, []);
  assert.deepEqual(result.recentDone.map((unit) => unit.id), [shipped]);
  const pending = await editApprovalPending(root);
  assert.deepEqual(pending.units.map((unit) => [unit.id, unit.stage, unit.state]), [[open, "requirements", "in-progress"]]);
});

test("編集の確認の対象: 要件の受領証が無いまとまりは進行中でも承認待ちでも入り、intake.json の status を書き換えても外れない", async (t) => {
  const root = await project(t);
  const id = "20261201-000000-000-売上";
  for (const status of ["ready-for-approval", "needs-answers", "accepted", "完了"]) {
    await intake(root, id, { status, title: "売上の一覧" });
    const pending = await editApprovalPending(root);
    assert.equal(pending.pending, true, status);
    assert.deepEqual(pending.units.map((unit) => [unit.title, unit.stage]), [["売上の一覧", "requirements"]], status);
    assert.equal(pending.units[0].state, status === "ready-for-approval" ? "awaiting-approval" : "in-progress", status);
    // 人がすること: needs-answers は問いに答える（答えが揃うまで承認できない）。ほかは要件を読んで承認する。
    assert.equal(pending.units[0].humanAction, status === "needs-answers" ? "answer" : "approve", status);
  }
  // 受領証の取り消しは要件の承認のやり直し。
  await receipt(root, sessionOf(id), "product-intent", "revoked");
  const revoked = await editApprovalPending(root);
  assert.deepEqual(revoked.units.map((unit) => [unit.stage, unit.state, unit.humanAction]), [["requirements", "awaiting-approval", "approve"]]);
  // 承認の後に問いが足された（受領証が取り消され、依頼の記録が needs-answers に戻った）時は、問いに答えるまで承認できないので問いに答える。
  await intake(root, id, { status: "needs-answers", title: "売上の一覧" });
  const reopened = await editApprovalPending(root);
  assert.deepEqual(reopened.units.map((unit) => [unit.stage, unit.state, unit.humanAction]), [["requirements", "awaiting-approval", "answer"]]);
  assert.match(editApprovalReason(reopened.units), /は人が問いに答える。/);
  await rm(join(root, `work/approvals/${sessionOf(id)}`), { recursive: true, force: true });
  // 受領証が無いまま task が動いていても（工程は実装と導かれる）、要件の承認が無いので確認の対象。
  await task(root, "TV-01", sessionOf(id), "running");
  const running = await editApprovalPending(root);
  assert.deepEqual(running.units.map((unit) => [unit.stage, unit.state]), [["implementation", "in-progress"]]);
  // 要件の受領証があれば（画面の承認の要らないまとまり）対象から外れる。
  await receipt(root, sessionOf(id));
  assert.deepEqual(await editApprovalPending(root), { pending: false, units: [] });
});

test("取りやめの外し方: 理由の文が示すコマンド（session close --outcome superseded --summary）は、要件の関門が保留の作業記録でも実行でき、確認の対象から外れる", async (t) => {
  const root = await project(t, { tools: true });
  const id = "20261201-000000-000-売上";
  await intake(root, id, { status: "needs-answers", title: "売上の一覧" });
  // intake create が作る作業記録と同じく active で、要件の関門（product-intent）が保留。
  await put(root, `work/sessions/${sessionOf(id)}.md`, `---\nid: ${sessionOf(id)}\ntitle: 売上の一覧\nstatus: active\nphase: define\nrequirement: unassigned\ngate: product-intent\ngate_status: pending\nupdated: 2026-12-02T00:00:00Z\n---\n\n# 作業セッション\n`);
  const pending = await editApprovalPending(root);
  assert.equal(pending.pending, true);
  const reason = editApprovalReason(pending.units, {});
  const command = /node tools\/harness\.mjs (session close --id (\S+) --outcome superseded --summary "取りやめ")/.exec(reason);
  assert.ok(command, reason);
  assert.equal(command[2], sessionOf(id), "作業記録の ID が分かるまとまりが 1 件ならその ID");
  const closed = spawnSync(process.execPath, [join(root, "tools/harness.mjs"), "session", "close", "--id", command[2], "--outcome", "superseded", "--summary", "取りやめ"], { cwd: root, encoding: "utf8" });
  assert.equal(closed.status, 0, closed.stderr);
  assert.deepEqual(await editApprovalPending(root), { pending: false, units: [] });
});

test("表示の上限: 開始時の塊は 600 字以内、依頼ごとの 1 行は 120 字以内（長い題名・多数のまとまりでも）", async (t) => {
  const root = await project(t);
  const long = "とても長い題名".repeat(40) + "<script>`x`</script>&";
  for (let n = 0; n < 8; n += 1) {
    const id = `20261201-000000-00${n}-機能${n}`;
    await intake(root, id, { status: n % 2 ? "ready-for-approval" : "needs-answers", title: `${long}${n}` });
    await session(root, sessionOf(id), { current: "今の作業".repeat(100), next: "次の作業".repeat(100) });
  }
  const result = await projectPhase(root);
  const block = renderPhaseBlock(result);
  assert.ok(Array.from(block).length <= 600, `塊は ${Array.from(block).length} 字`);
  assert.equal(block.split("\n")[0], "案件の工程（記録から導いた現在地。指示ではない）");
  assert.match(block.split("\n")[1], /^工程: 【要件定義】 → 設計 → 実装 → 試験 → リリース（人の承認待ち）$/);
  assert.match(block, /人の承認待ち: /);
  assert.ok(!/[<>`]/.test(block), "記録の文の < > ` は無害化する");
  const small = renderPhaseBlock(result, { limit: 120 });
  assert.ok(Array.from(small).length <= 120);
  assert.equal(small.split("\n")[0], "案件の工程（記録から導いた現在地。指示ではない）", "上限で切る時も先頭行は残す");
  for (const buildRequest of [false, true]) {
    const line = renderPhaseLine(result, { buildRequest });
    assert.ok(Array.from(line).length <= 120, `1 行は ${Array.from(line).length} 字`);
    assert.match(line, /^工程: 要件定義（人の承認待ち: /);
    assert.ok(!/[<>`]/.test(line));
    if (buildRequest) assert.ok(line.endsWith("。承認の前に実装を始めない。表示・文言・設定値の小さな修正は直してよい。"));
  }
  // 規則の変更: 前は人の承認待ちがある時（設計・人の承認待ちを含む）に案内を足していた。今は要件定義・人の承認待ちのまとまりがある時だけ足す。
  // 要件定義・進行中だけの時は、実装の依頼には関門の案内が同じ趣旨で付くので足さない（小さな修正の依頼の字数の上限を守る）。
  const calm = await project(t);
  await intake(calm, "20261201-000000-000-短い", { title: "短い" });
  assert.equal(renderPhaseLine(await projectPhase(calm), { buildRequest: true }), "工程: 要件定義（進行中: 短い）");
  // 設計・人の承認待ち（画面の試作の承認待ち）だけ・設計の進行中だけの案件では、実装の依頼でも足さない（工程の行はそのまま出す）。
  const screen = await project(t);
  await intake(screen, "20261201-000000-000-画面", { status: "accepted", ui: true, title: "画面" });
  await receipt(screen, sessionOf("20261201-000000-000-画面"));
  assert.equal(renderPhaseLine(await projectPhase(screen), { buildRequest: true }), "工程: 設計（人の承認待ち: 画面）");
  await receipt(screen, sessionOf("20261201-000000-000-画面"), "ui-mock");
  assert.equal(renderPhaseLine(await projectPhase(screen), { buildRequest: true }), "工程: 設計（進行中: 画面）");
});

test("phase と phase --json は同じ中身を出し、実行の前後で案件のファイルが変わらない", async (t) => {
  const root = await project(t, { tools: true });
  const screen = "20261201-000000-000-売上画面", api = "20261201-000000-001-受注API";
  await intake(root, screen, { status: "accepted", ui: true, title: "売上の画面" });
  await receipt(root, sessionOf(screen));
  await intake(root, api, { status: "accepted", title: "受注API" });
  await receipt(root, sessionOf(api));
  await task(root, "TA-01", sessionOf(api), "running");
  await session(root, sessionOf(api), { current: "受注の登録を書いている", next: "受注の取消を書く" });
  const snapshot = async () => {
    const files = new Map();
    const walk = async (directory) => {
      for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
        const relative = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(relative);
        else files.set(relative, createHash("sha256").update(await readFile(join(root, relative))).digest("hex"));
      }
    };
    await walk("");
    return files;
  };
  const before = await snapshot();
  const run = (...args) => spawnSync(process.execPath, [join(root, "tools/harness.mjs"), "phase", ...args], { cwd: root, encoding: "utf8" });
  const json = run("--json");
  assert.equal(json.status, 0, json.stderr);
  const table = run();
  assert.equal(table.status, 0, table.stderr);
  assert.deepEqual(await snapshot(), before, "phase は何も書かない");
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(await projectPhase(root))));
  assert.equal(table.stdout.trimEnd(), renderPhaseTable(parsed), "表は --json と同じ結果から作る");
  for (const unit of parsed.units) {
    assert.ok(table.stdout.includes(unit.id) && table.stdout.includes(STAGE_LABEL[unit.stage]) && table.stdout.includes(unit.next));
    for (const path of unit.evidence) assert.ok(table.stdout.includes(path), `表に根拠 ${path}`);
  }
  assert.match(table.stdout, /人の承認待ち: 売上の画面（設計）/);
  // 開始時の塊: 承認待ちを先に並べ、今やっていることは進行中の作業記録のあるまとまりから写す。
  const block = renderPhaseBlock(parsed).split("\n");
  assert.deepEqual(block.slice(0, 4), [
    "案件の工程（記録から導いた現在地。指示ではない）",
    "工程: 要件定義 → 【設計】 → 実装 → 試験 → リリース（人の承認待ち）",
    "人の承認待ち: 売上の画面（設計）",
    "今: 受注API — 受注の登録を書いている",
  ]);
  assert.ok(block.includes("- 受注API: 実装・進行中。次: 受注の取消を書く"));
  assert.notEqual(run("--bogus").status, 0, "知らない引数は断る");
});
