import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import test, { after } from "node:test";
import { repository, installWorkloadCatalog } from "./helpers/workloads.mjs";
import { requirePython, runPython } from "./helpers/python.mjs";
import { loadWorkloads, resolveWorkloads, resolveRoute } from "../tools/lib/workloads.mjs";
import { createIntake } from "../tools/lib/intake.mjs";
import { approvedRequirementState, APPROVED_STATE_DEADLINE_MS } from "../tools/lib/project-phase.mjs";
import { applyScaffold, planScaffold } from "../tools/lib/scaffold.mjs";
import { writeJson, readJson } from "../tools/lib/shared.mjs";
import { isHarnessSource } from "../tools/lib/project-presence.mjs";
// 言い方の振り分けの試験の根。resolveRoute は案件（product.config.json のある根）で承認された要件が無いと作る系（build・mock-ui）を
// 要件定義へ回すので、作業フォルダー（案件の中で回すと案件の根）では呼ばない。開発元と同じく案件の印の無い一時の根に、
// 振り分けの表と作業の目録だけを置いて呼ぶ。案件の状態による振り分けは、下の productRoot で材料を作って確かめる。
const wordingBase = await realpath(tmpdir()), wordingRoot = await mkdtemp(join(wordingBase, "harness-route-wording-"));
await installWorkloadCatalog(wordingRoot);
after(async () => { assert.ok(wordingRoot.startsWith(wordingBase + sep)); await rm(wordingRoot, { recursive: true, force: true }); });
async function fixture(t) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, "harness-platform-"));
  t.mock.method(console, "log", () => {});
  t.after(async () => { assert.ok(root.startsWith(base + sep)); assert.match(root.slice(base.length + 1), /^harness-platform-/); await rm(root, { recursive: true, force: true }); });
  await installWorkloadCatalog(root);
  await cp(join(repository, "harness/templates/starters"), join(root, "harness/templates/starters"), { recursive: true });
  await writeJson(join(root, "harness/toolchain.lock.json"), { appkitTemplateVersion: "v0.69.1" });
  return root;
}
test("API-only intake has contract and transaction questions, not UI or Delta questions", async t => {
  const root = await fixture(t);
  const summary = "Databricks Appsで受注更新REST APIを作る。UIは不要。Lakebaseに登録する。";
  const route = await resolveRoute(root, summary);
  assert.notEqual(route.id, "mock-ui"); assert.equal(route.workload.executionAuthorized, false);
  const intake = await createIntake(root, { name: "受注API", title: "受注API", summary });
  assert.deepEqual(intake.workloadSelection.selectedIds, ["api", "lakebase"]);
  assert.equal(intake.capabilities.ui, false); assert.equal(intake.capabilities.dataUpdate, false);
  assert.ok(intake.questions.some(q => q.id === "Q-40")); assert.ok(intake.questions.some(q => q.id === "Q-70"));
  assert.ok(!intake.questions.some(q => ["Q-10", "Q-20", "Q-21"].includes(q.id)));
  // 機能ごとの対象の種類と注意点は、その機能の機能設計に書く（全体設計は製品全体の文書）。
  const design = await readFile(join(root, intake.artifacts.functionsPath), "utf8");
  assert.match(design, /CAN USE/); assert.doesNotMatch(design, /Rich UI:|Natural-language analytics:|Lakeflow Job/);
});
test("notebook MLflow registry and serving remain a mixed discussion, not data registration or deploy", async t => {
  const root = await fixture(t);
  const prompt = "Unity CatalogのデータをNotebookとSQLで探索し、需要予測モデルをMLflowに登録してModel Serving APIで公開・デプロイしたい。まず要件を議論したい。";
  const route = await resolveRoute(root, prompt);
  assert.equal(route.id, "define"); assert.equal(route.reason, "discussion-first");
  // 手がかりの無い短い続きの依頼は、要件定義からのやり直しと区別できる理由を返す。
  const followup = await resolveRoute(root, "もう少し広くして");
  assert.equal(followup.reason, "no-keyword-default");
  const intake = await createIntake(root, { title: "Forecast", summary: prompt });
  for (const id of ["analysis", "ml", "model-serving", "api", "governance"]) assert.ok(intake.workloadSelection.selectedIds.includes(id), id);
  assert.equal(intake.capabilities.dataUpdate, false); assert.equal(intake.capabilities.ui, false);
  for (const id of ["Q-50", "Q-100", "Q-110"]) assert.ok(intake.questions.some(q => q.id === id), id);
  assert.match(await readFile(join(root, intake.artifacts.functionsPath), "utf8"), /Classical ML/);
});
test("generic agents are not Genie, provider names/build do not match UI, explicit scope wins", async () => {
  assert.equal((await resolveWorkloads(repository, "MCPエージェントを作りたい")).selectedIds.includes("genie"), false);
  assert.equal((await resolveWorkloads(repository, "build CLI utility with Claude Code and GitHub Copilot")).selectedIds.includes("rich-app"), false);
  assert.deepEqual((await resolveWorkloads(repository, "UI app", { workload: ["api", "ml"] })).selectedIds, ["api", "ml"]);
  assert.deepEqual((await resolveWorkloads(repository, "AppKit API UI", { without: "rich-app" })).selectedIds, ["api"]);
  await assert.rejects(resolveWorkloads(repository, "test", { workload: "unknown" }), /Unknown workload/);
  await assert.rejects(resolveWorkloads(repository, "test", { workload: "api", without: "api" }), /both/);
  assert.equal((await resolveRoute(wordingRoot, "デプロイ手順", { intent: "investigate" })).id, "investigate");
});
test("「配備」の依頼は release に入り、失敗の調査と明示の intent はそちらが勝つ", async () => {
  for (const prompt of ["アプリを dev へ配備して", "dev に配備したい", "Bundle を配備する前に validate して"]) {
    assert.equal((await resolveRoute(wordingRoot, prompt)).id, "release", prompt);
  }
  assert.equal((await resolveRoute(wordingRoot, "配備に失敗した原因を調べて")).id, "incident");
  assert.equal((await resolveRoute(wordingRoot, "配備手順", { intent: "investigate" })).id, "investigate");
});
test("新しい製品を作る言い方は要件定義（define）へ先回りし、小さな修正・画面・ハーネスの依頼は今の振り分けのまま", async () => {
  for (const prompt of ["地域別の売り上げ分析アプリを作りたい", "売り上げ分析のアプリを作って", "在庫を照合するツールを作ってほしい", "受注を管理するシステムを作りたい", "承認の仕組みを作って", "新しい製品を作りたい", "分析アプリケーションを新しく作りたい"]) {
    const route = await resolveRoute(wordingRoot, prompt);
    assert.equal(route.id, "define", prompt);
    assert.equal(route.skill, "define-work", prompt);
    assert.equal(route.reason, "new-product", prompt);
  }
  // 画面の依頼は mock-ui、小さな修正・作り直しは build、ハーネスの依頼は改善のまま（点数と priority の規則は変えない）。
  assert.equal((await resolveRoute(wordingRoot, "売上訂正を登録するダッシュボード画面を作って")).id, "mock-ui");
  assert.equal((await resolveRoute(wordingRoot, "売上一覧のアプリの列幅を直して")).id, "build");
  assert.equal((await resolveRoute(wordingRoot, "集計のツールを作り直して")).reason, "keyword-hint");
  assert.equal((await resolveRoute(wordingRoot, "ハーネスに更新の仕組みを作って")).id, "improve-harness");
  // 明示の intent が勝つ。
  assert.equal((await resolveRoute(wordingRoot, "分析アプリを作りたい", { intent: "build" })).id, "build");
});
// newProduct は、理由（reason）とは別に「新しい製品を作る言い方に当たったか」を返す（hook の「最初の応答の型」が使う）。
// 依頼の例の 1 行だけなら new-product。「まず要件…」を続けた形は discussion-first だが、newProduct は true。
test("resolveRoute は newProduct を返す。理由が discussion-first・明示の intent の時も、言い方が当たれば true。振り分けは変わらない", async () => {
  const readme = await resolveRoute(wordingRoot, "売上訂正を登録でき、部門別の推移を分析できるアプリを作って。");
  assert.deepEqual([readme.id, readme.reason, readme.newProduct], ["define", "new-product", true]);
  const discussion = await resolveRoute(wordingRoot, "売上訂正を登録でき、部門別の推移を分析できるアプリを作って。まず要件と画面モックを作成し、私が承認したら実装まで進めて。");
  assert.deepEqual([discussion.id, discussion.reason, discussion.newProduct], ["define", "discussion-first", true]);
  const explicit = await resolveRoute(wordingRoot, "売上分析のアプリを作りたい", { intent: "build" });
  assert.deepEqual([explicit.id, explicit.reason, explicit.newProduct], ["build", "explicit-intent", true]);
  for (const prompt of ["売上表の列幅を広げて", "アプリを直して", "続きをお願いします", "ハーネスの集計ツールを開発したい", "売上を見える化したい"]) {
    assert.equal((await resolveRoute(wordingRoot, prompt)).newProduct, false, prompt);
  }
});

// 案内の文書（README・USAGE・HTML ガイド）に載せる新しい製品の依頼の例そのものを、振り分けの材料にする。
// 文は docs/USAGE.md の引用から読む（文書の例を変えたら、この試験の 1 行も変える。4 つの文書がそろうことは tests/docs.test.mjs が見る）。
test("案内の文書の依頼の例の 1 行は、新しい製品の入口（define）と、業務アプリ・分析の区分に当たる", async t => {
  const request = "売上訂正を登録でき、部門別の推移を分析できるアプリを作って。";
  const usage = (await readFile(join(repository, "docs/USAGE.md"), "utf8")).replaceAll("\r\n", "\n");
  assert.ok(usage.split("\n").includes(`> ${request}`), "docs/USAGE.md の依頼の例がこの試験の 1 行と同じ");
  // HTML ガイドの引用のうちアプリを作る依頼は、どれも新しい製品の入口に当たる（前後に別の文を付けた合成の文は当たらない）。
  const site = await readFile(join(repository, "docs/site/index.html"), "utf8");
  const siteQuotes = [...site.matchAll(/<blockquote>([\s\S]*?)<\/blockquote>/g)].map(match => match[1]).filter(quote => /アプリを作/.test(quote));
  assert.ok(siteQuotes.length >= 1, "docs/site/index.html にアプリを作る依頼の例がある");
  for (const quote of siteQuotes) assert.equal((await resolveRoute(wordingRoot, quote)).reason, "new-product", `docs/site/index.html の例: ${quote}`);
  // 作ったばかりの案件（承認された要件が無い根。依頼の記録が無い時とある時）でも、同じ 1 行は新しい製品の入口に当たる。
  for (const options of [{ noIntake: true }, {}]) {
    const inProduct = await resolveRoute(await productRoot(t, options), request);
    assert.equal(inProduct.id, "define", JSON.stringify(options)); assert.equal(inProduct.reason, "new-product", JSON.stringify(options));
  }
  const route = await resolveRoute(wordingRoot, request);
  assert.equal(route.id, "define"); assert.equal(route.skill, "define-work"); assert.equal(route.reason, "new-product");
  assert.deepEqual(route.workload.selectedIds, ["rich-app", "analysis"]);
  assert.deepEqual((await resolveWorkloads(repository, request)).selectedIds, ["rich-app", "analysis"]);
});
// README の作れる範囲の表は人に通じる呼び名で書く。区分の id と呼び名・段の対応はここに持ち、台帳（harness/workloads.json）の
// 16 区分と過不足なく合うこと、段の線が台帳の scaffold と手引き（PLATFORM_PLAYBOOK）の対応表が自分で書いている線に合うことを見る。
const SCOPE_TIERS = [
  { name: "質問・雛形・確かめまでそろう", items: { "rich-app": "業務アプリ・分析画面" } },
  { name: "質問と下書きの雛形まで（作り方は Databricks 公式の手順に任せる）", items: { lakebase: "取引データの登録・更新（Lakebase）", api: "API", analysis: "Notebook・SQL の分析", "data-pipeline": "データの加工・更新", genie: "Genie", "metric-view": "共通の指標" } },
  { name: "案内だけ", items: { ingestion: "データの取り込み", dashboard: "AI/BI ダッシュボード", ml: "機械学習", "model-serving": "モデルの提供", rag: "RAG", agent: "AI エージェント・MCP", governance: "権限・ガバナンス", sharing: "データ共有", automation: "ジョブ・自動化" } },
];
test("README の作れる範囲の 3 段の表は、台帳の 16 区分と過不足なく合い、段の線が scaffold と手引きの対応表に合う", async () => {
  const catalog = await loadWorkloads(repository);
  const tierOf = new Map(SCOPE_TIERS.flatMap((tier, index) => Object.keys(tier.items).map(id => [id, index])));
  // 対応の表と台帳: 16 区分が 1 回ずつ。
  assert.equal(catalog.workloads.length, 16);
  assert.deepEqual([...tierOf.keys()].sort(), catalog.workloads.map(item => item.id).sort(), "試験の対応の表の id が台帳の 16 区分と同じ");
  assert.equal(SCOPE_TIERS.reduce((count, tier) => count + Object.keys(tier.items).length, 0), 16, "同じ区分を 2 つの段に置かない");
  // 段の線: 「案内だけ」は雛形（scaffold）の無い区分、上の 2 段は雛形のある区分。画面の試作まで持つ業務アプリは 1 段目。
  for (const item of catalog.workloads) assert.equal(tierOf.get(item.id) === 2, item.scaffold === null, `${item.id}: 「案内だけ」の段は scaffold が無い区分と同じ`);
  assert.equal(tierOf.get(catalog.workloads.find(item => item.scaffold === "app").id), 0, "画面の雛形（scaffold: app）の区分は 1 段目");
  // 手引きの対応表も同じ線: 「案内だけ」の区分の自動生成の範囲は「要件・設計・公式技能経路」だけで、ほかの区分はそれだけではない。
  const playbook = (await readFile(join(repository, "docs/harness/operations/PLATFORM_PLAYBOOK.md"), "utf8")).replaceAll("\r\n", "\n");
  const generated = new Map(playbook.split("\n").filter(line => /^\| [a-z-]+ \|/.test(line)).map(line => line.split("|").map(cell => cell.trim())).map(cells => [cells[1], cells[3]]));
  assert.deepEqual([...generated.keys()].sort(), [...tierOf.keys()].sort(), "手引きの対応表も 16 区分");
  for (const [id, tier] of tierOf) assert.equal(tier === 2, generated.get(id) === "要件・設計・公式技能経路", `${id}: 手引きの「自動生成の範囲」と段が合う（${generated.get(id)}）`);
  // README（案件では持ち物なので見ない）と、開発元にある配布用の正本の表。
  const readmes = [...(await isHarnessSource(repository) ? ["README.md"] : []), ...(await isHarnessSource(repository) && existsSync(join(repository, "docs/development")) ? ["development/distribution/README.md"] : [])];
  for (const path of readmes) {
    const text = (await readFile(join(repository, path), "utf8")).replaceAll("\r\n", "\n");
    const table = text.match(/^\| 段 \| 作る物 \| ハーネスがそろえる物 \|\n\|---\|---\|---\|\n((?:\|[^\n]*\|\n)+)/m);
    assert.ok(table, `${path}: 作れる範囲の表がある`);
    const rows = table[1].trimEnd().split("\n").map(row => row.split("|").map(cell => cell.trim()));
    assert.deepEqual(rows.map(cells => cells[1]), SCOPE_TIERS.map(tier => tier.name), `${path}: 段の名前と順`);
    for (const [index, tier] of SCOPE_TIERS.entries()) assert.deepEqual(rows[index][2].split("、"), Object.values(tier.items), `${path}: 「${tier.name}」の段の作る物`);
    // 表には呼び名を書き、区分の id を並べない。
    for (const id of tierOf.keys()) assert.ok(!table[0].includes(id), `${path}: 表に区分の id（${id}）を書かない`);
  }
});
test("新しい製品の言い方の広がり: 「を」の省略・欲しい・開発／作成したい・ダッシュボード・Web アプリ・英語も define。既存を直す依頼は new-product にしない", async () => {
  // build（keyword-hint）や mock-ui に流れていた言い方。
  for (const prompt of [
    "売上分析アプリ作りたい", "地域別の売り上げを分析するアプリが欲しい", "売上分析アプリを開発したい", "地域別の売り上げ分析のWebアプリを作成したい",
    "地域別の売り上げ分析ダッシュボードを作りたい", "I want to build a regional sales analysis app",
    "在庫を照合するシステムを構築したい", "新しい在庫照会の画面を作りたい",
  ]) {
    const route = await resolveRoute(wordingRoot, prompt);
    assert.equal(route.id, "define", prompt);
    assert.equal(route.reason, "new-product", prompt);
  }
  // 拾いすぎ: 既存の物を直す依頼は、作る語があっても new-product にしない。
  for (const prompt of ["既存のアプリを作って直して", "売上アプリを修正したい", "集計のツールを改修したい", "Fix the existing sales app"]) {
    assert.notEqual((await resolveRoute(wordingRoot, prompt)).reason, "new-product", prompt);
  }
  // 既存の製品の画面の依頼（新しく作ると分からない「画面を作って」「ダッシュボード画面を作って」）は mock-ui のまま。
  assert.equal((await resolveRoute(wordingRoot, "注文一覧の画面を作って")).id, "mock-ui");
  assert.equal((await resolveRoute(wordingRoot, "売上訂正を登録するダッシュボード画面を作って")).id, "mock-ui");
  // ハーネス自身の語があれば今のまま外す。
  assert.notEqual((await resolveRoute(wordingRoot, "ハーネスの集計ツールを開発したい")).reason, "new-product");
});
test("新しい製品の言い方の除外は、直す対象が作る物そのものの時だけ: 既存のデータ源を使う依頼と業務の語の「変更」「修正」は define のまま", async () => {
  for (const prompt of [
    "既存の基幹システムのデータを使って、地域別の売り上げ分析アプリを作りたい", "既存の Excel の売上台帳を置き換えるアプリを作りたい",
    "価格変更の申請を承認するアプリを作りたい", "伝票の修正を申請するシステムを作りたい",
    // 「既存」の後に作る物でない名詞（システム）があり、その後に作る物（アプリ）が来る依頼。
    "既存の販売管理システムのデータの分析アプリを作りたい", "既存システムの売上の分析アプリを作りたい",
  ]) {
    const route = await resolveRoute(wordingRoot, prompt);
    assert.equal(route.id, "define", prompt);
    assert.equal(route.reason, "new-product", prompt);
  }
});
test("新しい製品の言い方の拾いすぎ: 作っている途中の話・別の目的語の付いた画面・直す語が主の英語は new-product にしない。取りこぼしていた言い方は拾う", async () => {
  for (const prompt of ["このアプリ作ってるんだけどビルドが失敗する", "注文一覧に新しい列を足した画面を作って", "Make a small change to the sales dashboard", "Create a new table in the billing system"]) {
    assert.notEqual((await resolveRoute(wordingRoot, prompt)).reason, "new-product", prompt);
  }
  for (const prompt of ["売上分析アプリの作成をお願いします", "売上分析のアプリを新規開発したい", "新規に売上ダッシュボードを作って"]) {
    const route = await resolveRoute(wordingRoot, prompt);
    assert.equal(route.id, "define", prompt);
    assert.equal(route.reason, "new-product", prompt);
  }
});
test("新しい製品の言い方の除外の拾いすぎ: 業務の語の「変更」、作る語の後の「直接」「直販」、build・create の後ろの to 不定詞の中の update・edit は外さない", async () => {
  for (const prompt of [
    "システム変更を申請するアプリを作りたい", "アプリを作って直接 Excel から読み込みたい", "ツールを作って直販の売上を見たい",
    "Create a tool to update the pricing system", "Build an app to edit the product master system", "Build an app to make changes to pricing visible",
  ]) {
    const route = await resolveRoute(wordingRoot, prompt);
    assert.equal(route.id, "define", prompt);
    assert.equal(route.reason, "new-product", prompt);
  }
  // 直す動詞が作る物を直接受ける形と、作る語の後の直す動詞は今までどおり外す。
  for (const prompt of ["既存のアプリを作って直して", "売上アプリを修正したい", "アプリの改修をお願いします", "システムを直してほしい", "アプリを作り直したい", "Fix the existing sales app", "Please update the existing dashboard"]) {
    assert.notEqual((await resolveRoute(wordingRoot, prompt)).reason, "new-product", prompt);
  }
});
test("新しい画面の言い方: 名詞のつながりに接頭の「お」・接尾の「向け」「見える化」を許す。英語の build us an application も拾う", async () => {
  for (const prompt of [
    "新しいお問い合わせ画面を作って", "新しい営業向けの画面を作って", "新しい顧客向けダッシュボードを作って", "新しく顧客向けのポータル画面を作って",
    "Can you build us an application for inventory?",
  ]) {
    const route = await resolveRoute(wordingRoot, prompt);
    assert.equal(route.id, "define", prompt);
    assert.equal(route.reason, "new-product", prompt);
  }
});
test("新しい製品の言い方: 読点を挟む・前から修飾する望みの形・「お願いしたい」と、見出しの Update: や後ろの作る節のある英語も拾う。配備などの「お願いします」は拾わない", async () => {
  for (const prompt of [
    "新しく作ってほしいアプリがあります", "作ってほしいアプリがあります", "売上分析アプリ、作ってもらえますか", "売上を地域別に見るツールを、新しく作りたい", "売上のアプリをお願いしたい",
    "Update: we want to build a new app for sales", "We need to fix data quality, so build a new app",
  ]) {
    const route = await resolveRoute(wordingRoot, prompt);
    assert.equal(route.id, "define", prompt);
    assert.equal(route.reason, "new-product", prompt);
  }
  // 「アプリをお願いします」は配備などの依頼にも使う。作っている途中の話・直す語が主の英語は今までどおり外す。
  for (const prompt of ["このアプリをお願いします", "アプリ、作ってる途中です", "Fix the existing sales app", "Please update the existing dashboard", "Update the sales app and add a column"]) {
    assert.notEqual((await resolveRoute(wordingRoot, prompt)).reason, "new-product", prompt);
  }
});
test("振り分けの言い方の判定は長い空白で遅くならない（作る物の名詞・ダッシュボード・画面・英語の後に空白 5,000 字で 100 ms 未満）", async () => {
  const spaces = " ".repeat(5000);
  for (const prompt of [`アプリ${spaces}x`, `アプリを${spaces}x`, `ダッシュボード${spaces}x`, `画面${spaces}x`, `新しい${spaces}画面x`, `アプリの${spaces}x`,
    `売上アプリ${spaces}修正x`, `build a${spaces}x`, `Fix.${spaces}x`, `作って${spaces}x`, `アプリを${spaces}、${spaces}x`, `新しく${spaces}作ってほしい${spaces}x`,
    `Fix it,${spaces}so${spaces}build a${spaces}x`, `Update${spaces}x`]) {
    await resolveRoute(wordingRoot, prompt);
    const started = performance.now();
    await resolveRoute(wordingRoot, prompt);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 100, `${JSON.stringify(prompt.slice(0, 12))}…: ${Math.round(elapsed)} ms`);
  }
});
// 案件（product.config.json のある根）を作る。approved なら依頼の記録と、それに結ぶ要件の承認の受領証を置く。
async function productRoot(t, { approved = false, receiptOnly = false, noIntake = false } = {}) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, "harness-route-state-"));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); await rm(root, { recursive: true, force: true }); });
  await installWorkloadCatalog(root);
  await writeJson(join(root, "product.config.json"), { name: "sales", displayName: "Sales", initializedAt: "2026-12-01T00:00:00Z" });
  const sessionId = "2026-12-01-sales-delivery";
  if (!receiptOnly && !noIntake) await writeJson(join(root, "docs/product/intake/2026-12-01-sales/intake.json"), { id: "2026-12-01-sales", title: "売上", status: approved ? "approved" : "needs-answers", sessionId });
  if (approved) await writeJson(join(root, `work/approvals/${receiptOnly ? "2026-12-01-direct" : sessionId}/product-intent.json`), {
    schemaVersion: 1, sessionId: receiptOnly ? "2026-12-01-direct" : sessionId, gate: "product-intent", decision: "approved", actor: "user", evidence: "試験", decidedAt: "2026-12-01T00:00:00Z", artifactHashes: {},
  });
  return root;
}
test("案件の状態: 承認された要件の無い案件では、作る系の振り分け（build・mock-ui）を言い方によらず要件定義へ回す", async t => {
  for (const options of [{}, { noIntake: true }]) {
    const root = await productRoot(t, options);
    for (const prompt of ["注文一覧の画面を作って", "売上アプリに CSV 出力を足して"]) {
      const route = await resolveRoute(root, prompt);
      assert.equal(route.id, "define", `${prompt} ${JSON.stringify(options)}`);
      assert.equal(route.firstGate, "product-intent", prompt);
      assert.equal(route.reason, "no-approved-requirements", prompt);
    }
    // 新しい製品の言い方に当たれば、理由は今までどおり new-product。
    assert.equal((await resolveRoute(root, "地域別の売り上げ分析アプリを作りたい")).reason, "new-product");
    // 作る系でない振り分けは変えない。明示の intent とハーネスの語も今までどおり。
    assert.equal((await resolveRoute(root, "配備に失敗した原因を調べて")).id, "incident");
    assert.equal((await resolveRoute(root, "アプリを dev へ配備して")).id, "release");
    assert.equal((await resolveRoute(root, "注文一覧の画面を作って", { intent: "build" })).id, "build");
    assert.notEqual((await resolveRoute(root, "ハーネスに更新の仕組みを作って")).reason, "no-approved-requirements");
  }
});
test("案件の状態: 承認された要件のある案件（依頼の記録の受領証か、依頼の記録を経ない受領証）では、言い方の振り分け（mock-ui・build）のまま", async t => {
  for (const options of [{ approved: true }, { approved: true, receiptOnly: true }]) {
    const root = await productRoot(t, options);
    assert.equal((await resolveRoute(root, "注文一覧の画面を作って")).id, "mock-ui", JSON.stringify(options));
    const build = await resolveRoute(root, "売上アプリに CSV 出力を足して");
    assert.deepEqual([build.id, build.reason], ["build", "keyword-hint"], JSON.stringify(options));
  }
  // 受領証が読めない（壊れた JSON）時は「無い」側に倒す。
  const broken = await productRoot(t);
  await mkdir(join(broken, "work/approvals/2026-12-01-sales-delivery"), { recursive: true });
  await writeFile(join(broken, "work/approvals/2026-12-01-sales-delivery/product-intent.json"), "{ 壊れた");
  assert.equal((await resolveRoute(broken, "売上アプリに CSV 出力を足して")).reason, "no-approved-requirements");
  // 案件でない根（product.config.json の無い、開発元と同じ状態の根）は言い方だけで決める。
  assert.equal((await resolveRoute(wordingRoot, "売上アプリに CSV 出力を足して")).id, "build");
});
test("案件の状態: 承認状態の読み取りが上限の時間を過ぎたら、受領証があっても要件定義（define）の側に倒す", async t => {
  // 依頼の記録 40 件と、画面の承認だけの受領証 80 件の後ろ（名前の順の最後）に、有効な要件の承認の受領証を 1 件置く。
  const root = await productRoot(t, { noIntake: true });
  for (let index = 0; index < 40; index += 1) {
    const id = `I${String(index).padStart(3, "0")}`;
    await writeJson(join(root, `docs/product/intake/${id}/intake.json`), { id, title: id, status: "needs-answers", sessionId: `${id}-delivery` });
  }
  for (let index = 0; index < 80; index += 1) {
    const sessionId = `S${String(index).padStart(3, "0")}`;
    await writeJson(join(root, `work/approvals/${sessionId}/ui-mock.json`), { schemaVersion: 1, sessionId, gate: "ui-mock", decision: "approved" });
  }
  await writeJson(join(root, "work/approvals/zz-last/product-intent.json"), { schemaVersion: 1, sessionId: "zz-last", gate: "product-intent", decision: "approved", actor: "user", evidence: "試験", decidedAt: "2026-12-01T00:00:00Z", artifactHashes: {} });
  // 上限の既定は 2 秒。上限の中で読み終えれば、最後の受領証まで読んで build のまま。
  assert.equal(APPROVED_STATE_DEADLINE_MS, 2000);
  assert.deepEqual(await approvedRequirementState(root), { product: true, approved: true });
  assert.deepEqual([(await resolveRoute(root, "売上アプリに CSV 出力を足して")).id, (await resolveRoute(root, "売上アプリに CSV 出力を足して")).reason], ["build", "keyword-hint"]);
  // 上限を 0 にすると、読み終える前に要件定義の側に倒す。
  assert.deepEqual(await approvedRequirementState(root, { deadlineMs: 0 }), { product: true, approved: false, timedOut: true });
  const late = await resolveRoute(root, "売上アプリに CSV 出力を足して", { approvalDeadlineMs: 0 });
  assert.deepEqual([late.id, late.reason, late.heuristicId], ["define", "no-approved-requirements", "build"]);
  // 受領証の有効の判定は今までどおり: gate・sessionId が合わない・取り消し・大文字の Approved・隠しの名前は数えない。
  for (const [name, body] of [["fake1", { gate: "product-intent", sessionId: "other", decision: "approved" }], ["fake2", { gate: "ui-mock", sessionId: "fake2", decision: "approved" }],
    ["fake3", { gate: "product-intent", sessionId: "fake3", decision: "revoked" }], ["fake4", { gate: "product-intent", sessionId: "fake4", decision: "Approved" }],
    [".hidden", { gate: "product-intent", sessionId: ".hidden", decision: "approved" }]]) {
    const other = await productRoot(t, { noIntake: true });
    await writeJson(join(other, `work/approvals/${name}/product-intent.json`), body);
    assert.deepEqual(await approvedRequirementState(other), { product: true, approved: false }, name);
  }
});
test("unknown workloads require a material question and cannot authorize execution", async t => {
  const root = await fixture(t), intake = await createIntake(root, { title: "Unknown", summary: "A new capability to be identified." });
  assert.ok(intake.workloadSelection.unknown);
  assert.ok(intake.questions.some(q => q.id === "Q-00" && q.material));
  assert.equal(intake.status, "needs-answers");
});
test("every catalog entry has real official skill paths and validated unique question IDs", async t => {
  const root = await fixture(t), catalog = await loadWorkloads(root);
  assert.equal(catalog.workloads.length, 16);
  const file = join(root, "harness/workloads.json");
  catalog.workloads[1].questions[0].id = catalog.workloads[0].questions[0].id;
  await writeJson(file, catalog);
  await assert.rejects(loadWorkloads(root), /duplicate workload question/);
});

test('workload discovery is an agent research index, not a mandatory human questionnaire',async()=>{
  const selection=await resolveWorkloads(repository,'商品の登録と一覧のアプリ');
  assert.equal(selection.executionAuthorized,false);
  // 調べて分かる物は agent が埋め、作る前に人が決める物は落とさず問いにする（問いの数を減らす向きの文にしない）。
  assert.match(selection.agentPreparation.instruction,/agentが埋め/);
  assert.match(selection.agentPreparation.instruction,/作る前に人が決める物は落とさず要件の問いにします/);
  assert.doesNotMatch(selection.agentPreparation.instruction,/業務判断だけを質問/);
  assert.match(selection.agentPreparation.instruction,/作業記録や承認は不要/);
  assert.ok(selection.agentPreparation.skillPaths.includes('vendor/databricks-skills/databricks-apps/SKILL.md'));
  assert.equal(selection.agentPreparation.decisionAdapter,'docs/harness/operations/DATABRICKS_DECISION_ADAPTER.md');
  const adapter=await readFile(join(repository,selection.agentPreparation.decisionAdapter),'utf8');
  assert.match(adapter,/比較・最終選択は維持/);
  assert.match(adapter,/調査をDB作成承認待ちで止めない/);
  for(const path of selection.agentPreparation.skillPaths)assert.ok((await readFile(join(repository,path),'utf8')).length>0);
});

test("catalog discovers each platform family and retains English API/dashboard composition", async () => {
  const cases = {
    "rich-app": "Build a dashboard with charts", api: "REST API", analysis: "Notebook SQL探索",
    "data-pipeline": "Lakeflow pipeline", ingestion: "Zerobus ingest", lakebase: "Lakebase PostgreSQL",
    genie: "Genie Space", dashboard: "AI/BI", "metric-view": "metric view KPI",
    ml: "MLflow training", "model-serving": "Model Serving", rag: "RAG AI Search", agent: "MCP agent",
    governance: "Unity Catalog権限", sharing: "Delta Sharing federation", automation: "Jobs SDK bundle",
  };
  for (const [id, prompt] of Object.entries(cases)) assert.ok((await resolveWorkloads(repository, prompt)).selectedIds.includes(id), id);
  const mixed = await resolveWorkloads(repository, "Build a REST API and dashboard with charts");
  assert.ok(mixed.selectedIds.includes("rich-app")); assert.ok(mixed.selectedIds.includes("api"));
});
for (const kind of ["api", "analysis"]) test(kind + " starter is isolated, hash-bound, executable and refuses overwrite", async t => {
  // analysis starter は生成した Python unittest を実行する。Python 3.10+ が無ければ理由付きで skip（tests/helpers/python.mjs）。
  const python = kind === "analysis" ? requirePython(t) : null;
  if (kind === "analysis" && !python) return;
  const root = await fixture(t), options = { kind, name: "trial" };
  const dependencies = { run: () => assert.fail("Fixture generation must never call Databricks") };
  const plan = await planScaffold(root, options, dependencies), path = "work/scaffolds/" + plan.id + ".json";
  assert.equal(plan.deployReady, false); assert.equal(plan.status, "ready"); assert.deepEqual(plan.command, []);
  const result = await applyScaffold(root, { plan: path, yes: true }, dependencies);
  assert.ok(result.generatedFiles.every(file => file.startsWith("tests/fixtures/" + kind + "/trial/")));
  assert.equal((await readJson(join(root, plan.outputDir, ".harness-fixture-only.json"))).deployReady, false);
  const run = kind === "api"
    ? spawnSync(process.execPath, ["--test", "contract.test.mjs"], { cwd: join(root, plan.outputDir), encoding: "utf8", timeout: 30000 })
    : runPython(python, ["-m", "unittest", "discover", "-s", ".", "-p", "test_analysis.py", "-v"], { cwd: join(root, plan.outputDir) });
  assert.equal(run.status, 0, run.stderr || run.stdout || run.error?.message);
  if (kind === "api") {
    const spec = await readJson(join(root, plan.outputDir, "openapi.json"));
    assert.equal(spec.openapi, "3.1.0"); assert.equal(spec["x-harness-fixture-only"], true);
  } else assert.equal((await readJson(join(root, plan.outputDir, "analysis.ipynb"))).cells.length, 2);
  const again = await planScaffold(root, options, dependencies);
  await assert.rejects(applyScaffold(root, { plan: "work/scaffolds/" + again.id + ".json", yes: true }, dependencies), /overwrite/);
  const stale = await planScaffold(root, { kind, name: "stale" }, dependencies);
  await writeFile(join(root, stale.evidenceFiles[0].path), "changed template");
  await assert.rejects(applyScaffold(root, { plan: "work/scaffolds/" + stale.id + ".json", yes: true }, dependencies), /evidence changed/);
});
