// 要件の承認の前の製品の編集の確認（案件の工程の要件の決めること 3 の 3）。
// hook は一時のコピーで起動する（tests/helpers/hook.mjs）。確かめること:
// - 要件の承認の受領証が無いまとまり（進行中・承認待ち）がある案件で、編集ツールで製品の変更（docs/・work/ の外）を
//   書くと、対話では ask、無人（HARNESS_LOOP_ID・HARNESS_DRIVE_ID）では deny。理由にまとまりの題・工程・人がすること・取りやめの外し方。
//   Claude Code と Copilot の両方の形。
// - drive の子（HARNESS_DRIVE_ID と HARNESS_SESSION_ID）は判定しない（drive の前提の検査が受領証を確かめ済み）。作業記録の ID の無い無人・loop は今のまま deny。
// - docs/・work/・一時フォルダーへの書き込み、承認待ちの無い案件、設計・人の承認待ち（画面の試作）だけの案件、依頼の記録の無い案件、ハーネス本体では止めない。
// - intake.json の status の書き換えでは確認は外れない。作業記録が閉じたまとまりは対象にしない。保護パスの deny が先に効く。
import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { editApprovalCheck, policyDecision } from "../tools/lib/hook-policy.mjs";
import { assertAsked, assertDenied, assertNothing, decisionOf, hookFixture, invoke, put, reasonOf } from "./helpers/hook.mjs";

const LOOP = { HARNESS_LOOP_ID: "loop-under-test" };
const DRIVE = { HARNESS_DRIVE_ID: "drive-S-1_01", HARNESS_DRIVE_TASK: "APP-01" };
// drive が起こす子の env（provider-launch.mjs の childEnvironment と同じ組: HARNESS_LOOP_ID・HARNESS_DRIVE_ID・HARNESS_SESSION_ID・HARNESS_DRIVE_TASK）。
const driveOf = (sessionId) => ({ HARNESS_LOOP_ID: "drive-S-1_01", HARNESS_DRIVE_ID: "drive-S-1_01", HARNESS_SESSION_ID: sessionId, HARNESS_DRIVE_TASK: "APP-01" });
// loop が起こす子の env（loop.mjs の childEnv と同じ組: HARNESS_LOOP_ID・HARNESS_SESSION_ID）。
const loopOf = (sessionId) => ({ HARNESS_LOOP_ID: "loop-under-test", HARNESS_SESSION_ID: sessionId });
// 時間の試験の上限（tests/hook-gate.test.mjs の HOOK_GUARD_MS と同じ値。host の時間切れ 10 秒より 2 秒下）。
const HOOK_GUARD_MS = 8000;
const PROVIDERS = ["claude", "copilot"];

const sessionOf = (id) => `${id}-delivery`;
async function intake(root, id, { title = id, status = "needs-answers", ui = false } = {}) {
  await put(root, `docs/product/intake/${id}/intake.json`, {
    schemaVersion: 1, id, sessionId: sessionOf(id), title, summary: "試験", status,
    capabilities: { ui, dataUpdate: false, genie: false, metrics: false },
    workloadSelection: { selectedIds: [], workloads: [], unknown: false },
    questions: [], decisions: [], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
    artifacts: { sessionPath: `work/sessions/${sessionOf(id)}.md` },
  });
}
async function receipt(root, id, gate = "product-intent") {
  await put(root, `work/approvals/${sessionOf(id)}/${gate}.json`, { schemaVersion: 1, sessionId: sessionOf(id), gate, decision: "approved", actor: "user", evidence: "試験", decidedAt: "2026-12-01T00:00:00Z", artifactHashes: {} });
}
async function session(root, id, status) {
  await put(root, `work/sessions/${sessionOf(id)}.md`, `---\nid: ${sessionOf(id)}\ntitle: 試験\nstatus: ${status}\nphase: define\nupdated: 2026-12-02T00:00:00Z\n---\n\n# 作業セッション\n`);
}

// 編集ツールの入力（tests/hooks.test.mjs の editPayload と同じ形）。
const write = (provider, path) => provider === "claude"
  ? { tool_name: "Write", tool_input: { file_path: path, content: "safe application change" } }
  : { toolName: "create", toolArgs: { path, content: "safe application change" } };

const SALES = "20261201-000000-000-売上";
const STOCK = "20261201-000000-001-在庫";

async function pendingProject(t) {
  const root = await hookFixture(t, { product: true, prefix: "harness-phase-gate-0" });
  await intake(root, SALES, { title: "売上の一覧", status: "needs-answers" });
  await intake(root, STOCK, { title: "在庫の画面", status: "ready-for-approval" });
  return root;
}

for (const provider of PROVIDERS) {
  test(`${provider}: 要件の受領証の無いまとまりがある間の製品の編集は、対話で ask、無人（drive・loop）で deny。理由に題・工程・人がすること`, async (t) => {
    const root = await pendingProject(t);
    const talk = invoke(root, provider, write(provider, "src/app.ts"));
    assertAsked(talk, `${provider} 対話`);
    const asked = reasonOf(talk);
    assert.match(asked, /^要件の承認の前の製品の編集です: /);
    // 承認待ちを先に。needs-answers の依頼は問いに答える、ready-for-approval の依頼は要件を読んで承認する。
    assert.match(asked, /「在庫の画面」（要件定義・人の承認待ち）は人が要件を読んで承認する（intake approve）、「売上の一覧」（要件定義・進行中）は人が問いに答える。/);
    assert.match(asked, /それを待つか、小さな修正ならこの確認で通してください。/);
    // 作業記録の ID が分かるまとまりが 2 件なので、ID は <作業記録> の形で 1 回だけ。
    assert.match(asked, /取りやめると人が決めた依頼なら node tools\/harness\.mjs session close --id <作業記録> --outcome superseded --summary "取りやめ" で外れる。$/);
    assert.equal(asked.split("session close").length, 2, "取りやめの外し方は 1 回だけ");
    assert.ok(Array.from(asked).length <= 300, `理由は 1〜2 行（${Array.from(asked).length} 字）`);
    t.diagnostic(`ask の理由: ${asked}`);
    for (const [name, env] of [["drive", DRIVE], ["loop", LOOP]]) {
      const unattended = invoke(root, provider, write(provider, "src/app.ts"), env);
      assertDenied(unattended, `${provider} ${name}`);
      assert.match(reasonOf(unattended), /^要件の承認の前の製品の編集は無人の実行では止めます: .*「在庫の画面」/);
      assert.match(reasonOf(unattended), /要件・設計の文書（docs\/）と記録（work\/）は書ける/);
      // 無人の拒否の理由には取りやめの外し方を出さない（外すコマンドは無人でも通り、人が決めたかを確かめる人がいないため）。
      assert.match(reasonOf(unattended), /人が済ませるまで待つ。$/);
      assert.ok(!reasonOf(unattended).includes("session close"), `${provider} ${name}: 無人の理由に外し方が無い`);
      if (name === "drive") t.diagnostic(`deny の理由: ${reasonOf(unattended)}`);
    }
    // 要件・設計の文書と記録、一時フォルダーへの書き込みは止めない。
    const temporary = join(await realpath(tmpdir()), "harness-phase-gate-scratch.txt");
    for (const path of ["docs/product/requirements/x.md", "work/sessions/x.md", "docs/product/ui/sales.md", temporary]) {
      assertNothing(invoke(root, provider, write(provider, path)), provider, path);
      assertNothing(invoke(root, provider, write(provider, path), DRIVE), provider, `${path}（drive）`);
    }
  });
}

test("編集ツールの形の違い: MultiEdit・NotebookEdit・Copilot の edit・apply_patch も同じ判定で、書き込み先の 1 つでも製品の変更なら対象", async (t) => {
  const root = await pendingProject(t);
  const forms = [
    ["MultiEdit", "claude", { tool_name: "MultiEdit", tool_input: { file_path: "src/app.ts", edits: [{ old_string: "a", new_string: "b" }] } }, "ask"],
    ["NotebookEdit", "claude", { tool_name: "NotebookEdit", tool_input: { notebook_path: "notebooks/load.ipynb", new_source: "x" } }, "ask"],
    ["Edit・docs", "claude", { tool_name: "Edit", tool_input: { file_path: "docs/product/architecture/a.md", old_string: "a", new_string: "b" } }, "none"],
    ["Copilot edit", "copilot", { toolName: "edit", toolArgs: { path: "apps/sales/src/App.tsx", old_str: "a", new_str: "b" } }, "ask"],
    ["apply_patch・docs と製品の混在", "copilot", { toolName: "apply_patch", toolArgs: { input: "*** Begin Patch\n*** Update File: docs/product/requirements/x.md\n@@\n-a\n+b\n*** Add File: src/new.ts\n+x\n*** End Patch" } }, "ask"],
    ["apply_patch・docs と work だけ", "copilot", { toolName: "apply_patch", toolArgs: { input: "*** Begin Patch\n*** Update File: docs/product/requirements/x.md\n@@\n-a\n+b\n*** Add File: work/sessions/n.md\n+x\n*** End Patch" } }, "none"],
    // Copilot の apply_patch は本文を JSON でない 1 つの文字列で渡す。本文はコマンドとして読まず、書き込み先だけで同じ判定をする。
    ["apply_patch・文字列の引数・docs と製品の混在", "copilot", { toolName: "apply_patch", toolArgs: "*** Begin Patch\n*** Update File: docs/product/requirements/x.md\n@@\n-a\n+b\n*** Add File: src/new.ts\n+x\n*** End Patch" }, "ask"],
    ["apply_patch・文字列の引数・docs だけ（本文に Databricks）", "copilot", { toolName: "apply_patch", toolArgs: "*** Begin Patch\n*** Add File: docs/product/intake/x/outline.json\n+{ \"B-04\": \"Databricks の sales.monthly_sales テーブルを参照する\" }\n*** End Patch" }, "none"],
  ];
  for (const [name, provider, payload, expected] of forms) {
    const result = invoke(root, provider, payload);
    if (expected === "ask") assertAsked(result, name);
    else assertNothing(result, provider, name);
  }
});

// 規則の変更: 前は設計・人の承認待ち（画面の承認が要るのに ui-mock の受領証が無い）も ask・deny にしていた。
// 画面の試作は製品のコード（apps/…）に書いてから ui-mock の承認を受ける（AGENTS.md の 5、approval create --gate ui-mock --artifact apps/…）ので、
// 止めると試作を書けず、無人では試作を作れない。編集の確認の対象は要件の承認の受領証が無いまとまりだけにし、ここでは止めないことを確かめる。
test("設計・人の承認待ち（画面の承認が要るのに ui-mock の受領証が無い）では止めない。試作のコードは対話でも無人でも書ける。要件の受領証の無いまとまりが加わると止める", async (t) => {
  const root = await hookFixture(t, { product: true, prefix: "harness-phase-gate-0" });
  const screen = "20261201-000000-000-売上画面", api = "20261201-000000-001-受注API", next = "20261201-000000-002-在庫";
  await intake(root, api, { title: "受注API", status: "accepted" });
  await receipt(root, api);
  for (const provider of PROVIDERS) assertNothing(invoke(root, provider, write(provider, "src/app.ts")), provider, "設計・進行中だけ");
  await intake(root, screen, { title: "売上の画面", status: "accepted", ui: true });
  await receipt(root, screen);
  for (const provider of PROVIDERS) {
    for (const [name, env] of [["対話", {}], ["drive", DRIVE], ["loop", LOOP]]) {
      assertNothing(invoke(root, provider, write(provider, "apps/sales/src/App.tsx"), env), provider, `設計・人の承認待ち（${name}）`);
    }
  }
  assert.equal(await editApprovalCheck(root, "write", ["apps/sales/src/App.tsx"], {}, true), null, "判定の関数も理由を返さない");
  // 要件の受領証の無いまとまりが加わると止め、理由には設計・人の承認待ちのまとまりを出さず、人がすることは要件の承認だけ。
  // 作業記録の ID が分かるまとまりが 1 件なので、取りやめの外し方にはその ID を書く。
  await intake(root, next, { title: "在庫の一覧", status: "ready-for-approval" });
  for (const provider of PROVIDERS) {
    const result = invoke(root, provider, write(provider, "apps/sales/src/App.tsx"));
    assertAsked(result, provider);
    assert.match(reasonOf(result), /「在庫の一覧」（要件定義・人の承認待ち）は人が要件を読んで承認する（intake approve）。/);
    assert.match(reasonOf(result), new RegExp(`session close --id ${sessionOf(next)} --outcome superseded --summary "取りやめ" で外れる。$`));
    assert.doesNotMatch(reasonOf(result), /売上の画面|ui-mock/);
    // 作業記録の ID の無い無人（drive の印だけ）と、loop は今のまま案件全体を見て deny。
    assertDenied(invoke(root, provider, write(provider, "apps/sales/src/App.tsx"), DRIVE), `${provider} drive（作業記録の ID 無し）`);
    assertDenied(invoke(root, provider, write(provider, "apps/sales/src/App.tsx"), LOOP), `${provider} loop（作業記録の ID 無し）`);
  }
});

// 規則の変更: 前は無人の実行のすべてで、案件の中の別のまとまりの要件が未承認なら製品の編集を deny にしていた（この試験の前の形は
// 「要件の受領証の無いまとまりが加わると drive でも deny」）。drive は起動の前提の検査でその作業記録の要件の受領証を本線で確かめてから
// 子を起こし、子の worktree は work/ の記録を commit する前に切るので未 commit の受領証が見えない。そのため drive の子
// （HARNESS_DRIVE_ID と HARNESS_SESSION_ID）では判定しない形にし、ここで確かめる。loop は前提の検査で受領証を確かめないので今のまま。
test("drive の子（HARNESS_DRIVE_ID と HARNESS_SESSION_ID）は、別のまとまりの要件が未承認でも、自分のまとまりの受領証が worktree に見えなくても止まらない。作業記録の ID の無い無人・loop は今のまま deny", async (t) => {
  const root = await hookFixture(t, { product: true, prefix: "harness-phase-gate-0" });
  const mine = "20261201-000000-000-受注API", other = "20261201-000000-001-在庫";
  await intake(root, mine, { title: "受注API", status: "accepted" });
  await receipt(root, mine);
  await intake(root, other, { title: "在庫の一覧", status: "needs-answers" });
  for (const provider of PROVIDERS) {
    assertNothing(invoke(root, provider, write(provider, "src/orders.ts"), driveOf(sessionOf(mine))), provider, "承認済みの作業記録の drive");
    assertDenied(invoke(root, provider, write(provider, "src/orders.ts"), DRIVE), `${provider} drive（作業記録の ID 無し）`);
    // loop は作業記録の ID があっても、前提の検査で受領証を確かめないので案件全体を見て deny（緩めない）。
    const loop = invoke(root, provider, write(provider, "src/orders.ts"), loopOf(sessionOf(mine)));
    assertDenied(loop, `${provider} loop（作業記録の ID あり）`);
    assert.match(reasonOf(loop), /「在庫の一覧」（要件定義・進行中）は人が問いに答える/);
    assertAsked(invoke(root, provider, write(provider, "src/orders.ts")), `${provider} 対話`);
  }
  // drive の worktree の形: 自分のまとまりの受領証が見えない（未 commit）。それでも drive の子は止まらない。
  const worktree = await hookFixture(t, { product: true, prefix: "harness-phase-gate-0" });
  await intake(worktree, mine, { title: "受注API", status: "ready-for-approval" });
  for (const provider of PROVIDERS) {
    assertNothing(invoke(worktree, provider, write(provider, "src/orders.ts"), driveOf(sessionOf(mine))), provider, "受領証の見えない worktree の drive");
  }
  // 子プロセスを使わない判定（policyDecision）も同じ。HARNESS_SESSION_ID が空なら判定する。
  assert.equal((await policyDecision(root, write("claude", "src/orders.ts"), { env: driveOf(sessionOf(mine)) })).action, "none");
  assert.equal((await policyDecision(root, write("claude", "src/orders.ts"), { env: driveOf("") })).action, "deny");
  assert.equal(await editApprovalCheck(root, "write", ["src/orders.ts"], {}, true, { driveSession: true }), null);
});

test("intake.json の status を書き換えても（ready-for-approval → needs-answers → accepted）確認は外れない", async (t) => {
  const root = await hookFixture(t, { product: true, prefix: "harness-phase-gate-0" });
  for (const status of ["ready-for-approval", "needs-answers", "accepted"]) {
    await intake(root, SALES, { title: "売上の一覧", status });
    for (const provider of PROVIDERS) assertAsked(invoke(root, provider, write(provider, "src/app.ts")), `${provider} ${status}`);
  }
});

test("作業記録が閉じた（completed・superseded）まとまりだけなら止めない。作業記録が開いている・無いまとまりがあれば止める", async (t) => {
  const root = await hookFixture(t, { product: true, prefix: "harness-phase-gate-0" });
  await intake(root, SALES, { title: "売上の一覧", status: "ready-for-approval" });
  await session(root, SALES, "blocked-on-intent");
  assertAsked(invoke(root, "claude", write("claude", "src/app.ts")), "開いている作業記録");
  for (const status of ["completed", "superseded"]) {
    await session(root, SALES, status);
    for (const provider of PROVIDERS) assertNothing(invoke(root, provider, write(provider, "src/app.ts")), provider, status);
  }
  // 作業記録のファイルの無いまとまりは開いているとみなす。
  await intake(root, STOCK, { title: "在庫の画面", status: "needs-answers" });
  const result = invoke(root, "copilot", write("copilot", "src/app.ts"));
  assertAsked(result, "作業記録の無いまとまり");
  assert.match(reasonOf(result), /「在庫の画面」/);
  assert.doesNotMatch(reasonOf(result), /売上の一覧/, "閉じたまとまりは理由にも出さない");
});

test("依頼の記録の無い案件・ハーネス本体（product.config.json が無い）では止めない", async (t) => {
  const plain = await hookFixture(t, { product: true, prefix: "harness-phase-gate-0" });
  const harness = await hookFixture(t, { product: false, prefix: "harness-phase-gate-0" });
  await intake(harness, SALES, { title: "売上の一覧", status: "ready-for-approval" });
  for (const provider of PROVIDERS) {
    assertNothing(invoke(plain, provider, write(provider, "apps/sales/src/SalesTable.tsx")), provider, "依頼の記録の無い案件");
    assertNothing(invoke(harness, provider, write(provider, "src/app.ts")), provider, "ハーネス本体");
    assertNothing(invoke(harness, provider, write(provider, "src/app.ts"), DRIVE), provider, "ハーネス本体（drive）");
  }
});

test("保護パス（work/approvals/ など）と案件の外への編集は、新しい手順より先に今の deny のまま", async (t) => {
  const root = await pendingProject(t);
  for (const provider of PROVIDERS) {
    for (const env of [{}, DRIVE]) {
      const approval = invoke(root, provider, write(provider, `work/approvals/${sessionOf(SALES)}/product-intent.json`), env);
      assertDenied(approval, `${provider} 受領証`);
      assert.match(reasonOf(approval), /直接編集できません/);
      assert.doesNotMatch(reasonOf(approval), /要件の承認の前の製品の編集|人の承認待ち/);
      const tool = invoke(root, provider, write(provider, "tools/lib/shared.mjs"), env);
      assertDenied(tool, `${provider} tools`);
      assert.doesNotMatch(reasonOf(tool), /要件の承認の前の製品の編集|人の承認待ち/);
      // 案件の外（一時フォルダーでない場所）は今のまま「プロジェクトの外」で deny（判定だけで書き込みはしない）。
      const outside = invoke(root, provider, write(provider, join(homedir(), "harness-phase-gate-outside.txt")), env);
      assertDenied(outside, `${provider} 案件の外`);
      assert.match(reasonOf(outside), /プロジェクトの外のファイル/);
    }
  }
});

test("判定の関数: 製品の変更が無い・編集ツールでない時は理由を返さず、同じ process の判定（policyDecision）も hook と同じ", async (t) => {
  const root = await pendingProject(t);
  assert.equal(await editApprovalCheck(root, "write", ["docs/product/requirements/x.md", "work/log/a.md"], {}, false), null);
  assert.equal(await editApprovalCheck(root, "read", ["src/app.ts"], {}, false), null, "編集ツールでない");
  assert.match(await editApprovalCheck(root, "write", ["docs/a.md", "src/app.ts"], {}, false), /^要件の承認の前の製品の編集です/);
  assert.match(await editApprovalCheck(root, "write", ["src/app.ts"], {}, true), /無人の実行では止めます/);
  const talk = await policyDecision(root, write("claude", "src/app.ts"), { env: {} });
  assert.equal(talk.action, "ask");
  const drive = await policyDecision(root, write("claude", "src/app.ts"), { env: DRIVE });
  assert.equal(drive.action, "deny");
  // シェルのツールは対象にしない（hook は sandbox ではない。要件の範囲外）。
  const shell = await policyDecision(root, { tool_name: "Bash", tool_input: { command: "git status --short" } }, { env: {} });
  assert.equal(shell.action, "none");
});

test("工程の部品が壊れている（読み込みで例外・関数が無い）時は編集の判定をせず、hook は終了コード 0 で、保護パスの deny は今のまま", async (t) => {
  for (const content of ["throw new Error(\"壊れた部品\");\n", "export const projectPhase = async () => ({ active: false });\n"]) {
    const root = await pendingProject(t);
    await put(root, "tools/lib/project-phase.mjs", content);
    for (const provider of PROVIDERS) {
      const result = invoke(root, provider, write(provider, "src/app.ts"));
      assert.equal(result.status, 0, `${provider}: ${result.stderr}`);
      assertNothing(result, provider, "工程を読めない時は判定しない");
      const approval = invoke(root, provider, write(provider, `work/approvals/${sessionOf(SALES)}/product-intent.json`));
      assert.equal(approval.status, 0, `${provider}: ${approval.stderr}`);
      assertDenied(approval, `${provider} 受領証`);
    }
  }
});

test("時間: 承認待ちのまとまりが多い案件でも、1 回の hook が時間の試験の上限の内", async (t) => {
  const root = await hookFixture(t, { product: true, prefix: "harness-phase-gate-0" });
  // 要件の受領証の無いまとまり 40 件（確認の対象）と、要件の受領証のある画面の承認待ちのまとまり 14 件（対象外だが受領証を読む）。
  for (let n = 0; n < 54; n += 1) {
    const id = `20261201-000000-${String(n).padStart(3, "0")}-機能${n}`;
    const approved = n >= 40;
    await intake(root, id, { title: `機能${n}`, status: approved ? "accepted" : n % 2 ? "ready-for-approval" : "needs-answers", ui: approved || n % 3 === 0 });
    if (approved) await receipt(root, id);
    await session(root, id, "active");
    await put(root, `work/tasks/T${n}.md`, `---\nid: T${n}\ntitle: 試験\nsession: ${sessionOf(id)}\nstatus: ready\n---\n`);
  }
  for (const provider of PROVIDERS) {
    for (const [name, env, expected] of [["対話", {}, "ask"], ["drive", DRIVE, "deny"]]) {
      const result = invoke(root, provider, write(provider, "src/app.ts"), env);
      assert.equal(decisionOf(result), expected, `${provider} ${name}`);
      assert.match(reasonOf(result), /ほか 38 件/);
      assert.ok(result.elapsed < HOOK_GUARD_MS, `${provider} ${name}: ${result.elapsed.toFixed(0)} ms`);
      t.diagnostic(`${provider} ${name}: ${result.elapsed.toFixed(0)} ms（まとまり 54 件、確認の対象 40 件）`);
    }
    const docs = invoke(root, provider, write(provider, "docs/product/requirements/x.md"));
    assertNothing(docs, provider, "docs");
    t.diagnostic(`${provider} docs: ${docs.elapsed.toFixed(0)} ms（工程を読まない）`);
  }
});
