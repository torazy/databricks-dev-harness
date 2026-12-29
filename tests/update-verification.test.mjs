// ハーネス更新後の検査とレポート。
// 最小の fixture で (a)〜(f) の pass / fail / not-run を作り、レポートの内容と不変条件を確かめる。
// E2E 1 本は実際のハーネスの写し（createProject → setup → session start → 次の版を apply）で (a)〜(e) が pass になることを確かめる。
import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { freshTemplateFixture } from "./helpers/initialization.mjs";
import { createRelease } from "../tools/lib/distribution.mjs";
import { createProject } from "../tools/lib/project-creation.mjs";
import { exists, readJson, sha256, writeJson } from "../tools/lib/shared.mjs";
import { verifyUpdate, writeUpdateReport, renderUpdateReport, failedVerification, FORMAT3_VIEWS_STEP, REPORT_DIRECTORY } from "../tools/lib/update-verification.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = join(repo, "tools/update-harness.mjs");
const put = async (root, path, bytes) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), bytes); };

async function root(t, prefix = "harness-update-verification-") {
  const base = await realpath(tmpdir()), directory = await mkdtemp(join(base, prefix));
  t.after(async () => { assert.ok(directory.startsWith(`${base}${sep}`)); await rm(directory, { recursive: true, force: true }); });
  t.mock.method(console, "log", () => {});
  return directory;
}

// 検査の入力（apply 済みの計画と結果）の最小形。
const plan = (overrides = {}) => ({ schemaVersion: 1, contract: { id: "update-20261021-000000-000-abcd1234", fromVersion: "1.0.0", toVersion: "1.1.0", sourceSelection: { kind: "stamped-release" }, operations: [{ path: "AGENTS.md", action: "update" }, { path: "tools/new.mjs", action: "add" }, { path: "tools/old.mjs", action: "delete" }, { path: "ARCHITECTURE.md", action: "keep" }], ...overrides }, migrations: [{ type: "manual-review", paths: ["package.json"], description: "案件側の依存を確認する。" }] });
const applied = { status: "applied", version: "1.1.0", backupPath: ".harness/backups/update-20261021-000000-000-abcd1234", changedFiles: 3, deletedFiles: ["tools/old.mjs"] };
const check = (verification, id) => verification.checks.find((item) => item.id === id);

// 案件の部品の最小の stub。hook と check は子プロセスで起動されるだけなので、挙動を引数で決める。
const hookStub = (mode = "ok") => mode === "deny"
  ? "process.stdin.resume(); process.stdin.on('end', () => { console.log(JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: 'test' })); });\n"
  : mode === "crash" ? "process.stdin.resume(); process.stdin.on('end', () => { console.error('hook crashed'); process.exit(1); });\n"
  : "process.stdin.resume(); process.stdin.on('end', () => { if (process.argv[2] === 'context') console.log(JSON.stringify({ additionalContext: 'ok' })); });\n";
const checkStub = (ok = true) => ok ? "if (process.argv[2] === 'check') console.log('Harness check passed.');\n" : "if (process.argv[2] === 'check') { console.error('Harness check failed:\\n- 指摘その一\\n- 指摘その二'); process.exit(1); }\n";
const claudeSettings = (command = "node tools/agent-hook.mjs") => JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `${command} context --provider claude` }] }], PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `${command} policy --provider claude` }] }] } });
const copilotHooks = (command = "node tools/agent-hook.mjs") => JSON.stringify({ version: 1, hooks: { sessionStart: [{ type: "command", bash: `${command} context --provider copilot`, powershell: `${command} context --provider copilot` }], preToolUse: [{ type: "command", bash: `${command} policy --provider copilot`, powershell: `${command} policy --provider copilot` }] } });
const session = (fields = {}) => {
  const front = { id: "S-1", title: "試験", status: "active", intent: "define", provider: "claude", phase: "define", gate: "product-intent", gate_status: "pending", started: "2026-10-21T00:00:00Z", updated: "2026-10-21T00:00:00Z", ...fields };
  return `---\n${Object.entries(front).map(([key, value]) => `${key}: ${value}`).join("\n")}\n---\n\n## 目的\n\n- 試験\n\n## 確認済みの状態\n\n- 開始\n\n## 次の作業\n\n- 続き\n`;
};

async function skillFixture(target) {
  await put(target, "harness/skills/alpha/SKILL.md", "正本 alpha\n");
  await put(target, "vendor/databricks-skills/beta/SKILL.md", "vendor beta\n");
  for (const directory of [".claude/skills", ".github/skills"]) {
    await put(target, `${directory}/alpha/SKILL.md`, "正本 alpha\n");
    await put(target, `${directory}/beta/SKILL.md`, "vendor beta\n");
  }
}

test("(a) hook: 設定も実体も無ければ not-run、設定と起動が揃えば pass、deny・異常終了・実体の欠落は fail", async (t) => {
  const target = await root(t);
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "hooks").status, "not-run");
  await put(target, ".claude/settings.json", claudeSettings());
  await put(target, ".github/hooks/harness.json", copilotHooks());
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "hooks").status, "fail", "実体が無い");
  assert.match(check(v, "hooks").details.problems.join("\n"), /tools\/agent-hook\.mjs が案件に無い/);
  await put(target, "tools/agent-hook.mjs", hookStub("ok"));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "hooks").status, "pass", JSON.stringify(check(v, "hooks").details));
  assert.deepEqual(check(v, "hooks").details.launches.map((item) => `${item.provider}:${item.action}:${item.ok}`), ["claude:context:true", "claude:policy:true", "copilot:context:true", "copilot:policy:true"]);
  assert.deepEqual(check(v, "hooks").details.events.claude, ["SessionStart", "PreToolUse"]);
  await put(target, "tools/agent-hook.mjs", hookStub("deny"));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "hooks").status, "fail", "deny を出力");
  assert.ok(check(v, "hooks").details.launches.some((item) => item.denied));
  await put(target, "tools/agent-hook.mjs", hookStub("crash"));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "hooks").status, "fail", "異常終了");
  await put(target, "tools/agent-hook.mjs", hookStub("ok"));
  await put(target, ".claude/settings.json", claudeSettings("node tools/other.mjs"));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "hooks").status, "fail", "command が agent-hook を指していない");
  assert.match(check(v, "hooks").reason, /設定または起動/);
});

test("(b) skill の生成物: 正本が無ければ not-run、一致すれば pass（独自は保持として一覧）、欠落・不一致・rules の差は fail", async (t) => {
  const target = await root(t);
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "not-run");
  await skillFixture(target);
  await put(target, ".github/skills/custom/SKILL.md", "案件独自の skill\n");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "pass", JSON.stringify(check(v, "generated-assets").details));
  assert.deepEqual(check(v, "generated-assets").details.custom, [".github/skills/custom/SKILL.md"]);
  assert.equal(check(v, "generated-assets").details.customNote, "独自（保持。別途レビュー）");
  assert.ok(v.nextSteps.some((step) => step.includes("独自の skill 1 件")));
  await put(target, ".claude/skills/alpha/SKILL.md", "古い alpha\n");
  await rm(join(target, ".github/skills/beta"), { recursive: true });
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "fail");
  assert.deepEqual(check(v, "generated-assets").details.stale, [".claude/skills/alpha/SKILL.md"]);
  assert.deepEqual(check(v, "generated-assets").details.missing, [".github/skills/beta/SKILL.md"]);
  // rules の生成物（instructionAssets）
  await put(target, ".claude/skills/alpha/SKILL.md", "正本 alpha\n");
  await put(target, ".github/skills/beta/SKILL.md", "vendor beta\n");
  await put(target, "harness/instructions.json", JSON.stringify({ rules: [{ id: "r1", paths: ["docs/**"], body: "規則" }] }));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "fail");
  assert.equal(check(v, "generated-assets").details.rules.problems.length, 2);
  await put(target, ".github/instructions/r1.instructions.md", `---\napplyTo: "docs/**"\n---\n\n規則\n`);
  await put(target, ".claude/rules/r1.md", `---\npaths:\n  - "docs/**"\n---\n\n規則\n`);
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "pass");
  assert.equal(check(v, "generated-assets").details.rules.checked, true);
});

test("(b) agent の生成物: 正本 harness/agents があれば照合し、欠落・書き換え・正本の誤りは fail、正本に無い custom は指摘しない", async (t) => {
  const target = await root(t);
  await skillFixture(target);
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "pass");
  assert.equal(check(v, "generated-assets").details.agents.checked, false, "harness/agents が無ければ照合しない");
  await cp(join(repo, "harness/agents"), join(target, "harness/agents"), { recursive: true });
  await put(target, ".claude/agents/custom.md", "案件独自の agent\n");
  await put(target, ".github/agents/custom.agent.md", "案件独自の agent\n");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "fail", "生成物の欠落");
  assert.equal(check(v, "generated-assets").details.agents.problems.length, 6);
  assert.match(check(v, "generated-assets").reason, /agent 6/);
  for (const id of ["implementer", "independent-verifier", "investigator"]) {
    for (const path of [`.claude/agents/${id}.md`, `.github/agents/${id}.agent.md`]) await put(target, path, await readFile(join(repo, path)));
  }
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "pass", JSON.stringify(check(v, "generated-assets").details));
  assert.equal(check(v, "generated-assets").details.agents.checked, true);
  assert.match(check(v, "generated-assets").reason, /agent の生成物も一致/);
  assert.doesNotMatch(JSON.stringify(check(v, "generated-assets").details.agents), /custom/);
  await put(target, ".github/agents/implementer.agent.md", "手で書き換えた\n");
  await rm(join(target, ".claude/agents/investigator.md"));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "fail");
  assert.deepEqual(check(v, "generated-assets").details.agents.problems, ["Generated agent is stale: .github/agents/implementer.agent.md", "Generated agent is missing: .claude/agents/investigator.md"]);
  await put(target, "harness/agents/investigator.md", "---\nid: investigator\ndescription: 試験。報告は日本語。\ntools: read, teleport\nlaunch-role: none\n---\n\n本文\n");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "generated-assets").status, "fail");
  assert.match(check(v, "generated-assets").details.agents.problems.join("\n"), /agent の照合に失敗: Agent definition invalid: .*表に無い道具の語 teleport/);
});

test("(c) 記録の読取り: フォルダーが無ければ件数 0 の pass、読めれば件数、壊れた task は fail", async (t) => {
  const target = await root(t);
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "records").status, "pass");
  assert.deepEqual(check(v, "records").details.counts, { sessions: 0, tasks: 0, productDocuments: 0, plans: 0, reviews: 0 });
  await put(target, "work/sessions/S-1.md", session());
  await put(target, "docs/product/requirements/req.md", "要件\n");
  await put(target, "docs/product/ui/screen.json", "{}");
  await put(target, "work/plans/p.md", "計画\n");
  await put(target, "work/reviews/r.md", "レビュー\n");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "records").status, "pass");
  assert.deepEqual(check(v, "records").details.counts, { sessions: 1, tasks: 0, productDocuments: 1, plans: 1, reviews: 1 });
  await put(target, "work/tasks/BROKEN.md", "---\nid: broken\n---\n");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "records").status, "fail");
  assert.match(check(v, "records").details.errors[0], /^work\/tasks: /);
});

test("(d) 構造検査: harness.mjs が無ければ not-run、exit 0 で pass、失敗時は stderr の指摘を列挙して fail", async (t) => {
  const target = await root(t);
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "structure-check").status, "not-run");
  await put(target, "tools/harness.mjs", checkStub(true));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "structure-check").status, "pass");
  await put(target, "tools/harness.mjs", checkStub(false));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "structure-check").status, "fail");
  assert.deepEqual(check(v, "structure-check").details.problems, ["指摘その一", "指摘その二"]);
  assert.equal(check(v, "structure-check").details.exitCode, 1);
});

test("(e) 進行中の工程: 進行中が無ければ pass、整合していれば pass と材料、phase・gate の不整合と不正な status は fail", async (t) => {
  const target = await root(t);
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "in-progress").status, "pass");
  assert.match(check(v, "in-progress").reason, /該当なし/);
  assert.equal(check(v, "in-progress").details.semantic.status, "not-run");
  await put(target, "work/sessions/S-1.md", session({ phase: "design" }));
  await put(target, "work/changes/c.md", "残存\n");
  await put(target, "docs/product/ui/screen.json", "{}");
  await put(target, "platform.config.json", "{}");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "in-progress").status, "pass", JSON.stringify(check(v, "in-progress").details));
  assert.equal(check(v, "in-progress").details.active.length, 1);
  const materials = check(v, "in-progress").details.semantic.materials.join("\n");
  for (const expected of ["phase=design", "work/changes/", "work/project.json", "docs/product/ui/*.json が 1 件", "docs/product/tests/（テスト仕様書）が無い", "platform.config.json（基盤の決め事）がある"]) assert.match(materials, new RegExp(expected.replaceAll("(", "\\(").replaceAll(")", "\\)").replaceAll("*", "\\*").replaceAll("/", "\\/").replaceAll(".", "\\.")));
  for (const material of check(v, "in-progress").details.semantic.materials) assert.ok(v.nextSteps.includes(material), material);
  await put(target, "work/sessions/S-1.md", session({ phase: "implement", gate_status: "pending" }));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "in-progress").status, "fail");
  assert.match(check(v, "in-progress").details.problems[0], /gate_status=pending のまま phase=implement/);
  await put(target, "work/sessions/S-1.md", session({ phase: "unknown-phase", gate_status: "approved" }));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "in-progress").status, "fail");
  assert.match(check(v, "in-progress").details.problems[0], /既知の値/);
  await put(target, "work/sessions/S-1.md", session({ status: "paused" }));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "in-progress").status, "fail");
  assert.match(check(v, "in-progress").details.problems[0], /status=paused/);
});

test("(f) 試験の実行可否: 定義が無ければ not-run、揃えば pass（実行しない）、片方だけなら fail", async (t) => {
  const target = await root(t);
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "tests").status, "not-run");
  await put(target, "package.json", JSON.stringify({ private: true, scripts: { "test:harness": "node --test tests/*.test.mjs" } }));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "tests").status, "fail");
  assert.match(check(v, "tests").details.problems[0], /tests\/\*\.test\.mjs が無い/);
  await put(target, "tests/sample.test.mjs", "throw new Error('試験は実行されない');\n");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "tests").status, "pass");
  assert.equal(check(v, "tests").details.testFiles, 1);
  assert.ok(v.nextSteps.some((step) => step.includes("npm run test:harness")));
  await put(target, "package.json", JSON.stringify({ private: true }));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "tests").status, "fail");
});

// 設計書の形の fixture。新しい形は front matter に doc_format: 2 を持つ。
const currentDocument = (id = "REQ-01") => `---\nid: ${id}\nstatus: draft\ndoc_format: 2\nupdated: 2026-10-22\n---\n\n# 設計\n\n## 変更の履歴\n\n| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |\n|---|---|---|---|\n| 2026-10-22 | 初版（たたき台）を作成 | - | ${id} |\n`;
const legacyDocument = (id = "REQ-01") => `---\nid: ${id}\nstatus: draft\nupdated: 2026-10-01\n---\n\n# 設計\n\n- 2026-10-05: 画面Aから変更\n`;

test("(a) 設計書の形: 旧形式が 2 件あれば not-run（件数と DOCUMENT_REFORMAT.md を理由に出す）で、overall は fail にならず、作り直しの案内がレポートに出る", async (t) => {
  const target = await root(t);
  await put(target, "docs/product/requirements/受注.md", legacyDocument("REQ-01"));
  await put(target, "docs/product/functions/sub/受注-機能設計.md", legacyDocument("FN-01"));
  await put(target, "docs/product/ui/受注-画面設計.md", currentDocument("UI-01"));
  await put(target, "docs/product/data/受注-データ設計.md", currentDocument("DATA-01"));
  const v = await verifyUpdate(target, { plan: plan(), result: applied });
  const item = check(v, "product-documents");
  assert.equal(item.label, "設計書の形");
  assert.equal(item.status, "not-run", JSON.stringify(item));
  assert.match(item.reason, /2 件/);
  assert.match(item.reason, /docs\/harness\/operations\/DOCUMENT_REFORMAT\.md/);
  assert.match(item.reason, /docs reformat-plan[^\n]*docs reformat-check[^\n]*独立レビュー/);
  assert.deepEqual(item.details.legacy, ["docs/product/functions/sub/受注-機能設計.md", "docs/product/requirements/受注.md"]);
  assert.equal(item.details.total, 4);
  assert.equal(item.details.current, 2);
  assert.notEqual(v.overall, "fail");
  assert.equal(v.overall, "not-run");
  // 「開発者がすべきこと」: 旧形式の一覧と作り直しの手順。汎用の「未確認」の文と、項目番号を含む仮の文言は出さない。
  const step = v.nextSteps.find((text) => text.includes("DOCUMENT_REFORMAT.md"));
  assert.ok(step, v.nextSteps.join("\n"));
  for (const expected of ["設計書 2 件が旧形式", "docs/product/requirements/受注.md", "更新の中では作り直さず", "別の作業（中）", "docs reformat-plan", "docs reformat-check", "独立レビュー", "承認をやり直す"]) assert.ok(step.includes(expected), expected);
  assert.ok(!v.nextSteps.some((text) => text.startsWith("「設計書の形」は未確認")), "作り直しの案内と重ねない");
  assert.ok(!v.nextSteps.some((text) => text.includes("今後の版") || text.includes("HM-0039")));
  // レポート（Markdown と JSON）に新しい検査が出る。
  const paths = await writeUpdateReport(target, v);
  const markdown = await readFile(join(target, paths.reportPath), "utf8");
  for (const expected of ["設計書の形=未確認", "| 設計書の形 | 未確認 | 旧形式（front matter に doc_format: 2 が無い）の設計書が 2 件", "- 設計書の形: 旧形式", "DOCUMENT_REFORMAT.md"]) assert.ok(markdown.includes(expected), expected);
  const json = await readJson(join(target, paths.jsonPath));
  assert.deepEqual(json.checks.find((entry) => entry.id === "product-documents").details.legacy, item.details.legacy);
  // 検査は設計書を変えない。
  assert.equal(await readFile(join(target, "docs/product/requirements/受注.md"), "utf8"), legacyDocument("REQ-01"));
});

test("(b) 設計書の形: 役割のフォルダーの設計書がすべて doc_format: 2 なら pass（BOM・CRLF も受け付け、front matter の外の doc_format は数えない）", async (t) => {
  const target = await root(t);
  await put(target, "docs/product/requirements/受注.md", currentDocument("REQ-01"));
  await put(target, "docs/product/interfaces/受注-外部IF.md", `﻿${currentDocument("IF-01").replaceAll("\n", "\r\n")}`);
  await put(target, "docs/product/runbooks/運用.md", currentDocument("OPS-01"));
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "product-documents").status, "pass", JSON.stringify(check(v, "product-documents")));
  assert.match(check(v, "product-documents").reason, /3 件がすべて新しい形/);
  assert.deepEqual(check(v, "product-documents").details.legacy, []);
  assert.ok(!v.nextSteps.some((text) => text.includes("DOCUMENT_REFORMAT.md")));
  // 本文にだけ doc_format: 2 がある文書は旧形式。
  await put(target, "docs/product/tests/受注-テスト仕様.md", "---\nid: TC-01\n---\n\ndoc_format: 2\n");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "product-documents").status, "not-run");
  assert.deepEqual(check(v, "product-documents").details.legacy, ["docs/product/tests/受注-テスト仕様.md"]);
});

test("(c) 設計書の形: 旧形式の要件定義には形 3 へ移す道も示し、形 2 の要件定義だけの案件にも知らせを 1 行出す（検査の状態は pass のまま）", async (t) => {
  // 旧形式の要件定義: 理由と「開発者がすべきこと」の作り直しの案内に、形 3 へ移す道と手順書が付く。
  const legacy = await root(t);
  await put(legacy, "docs/product/requirements/受注-要件定義.md", legacyDocument("REQ-01"));
  let v = await verifyUpdate(legacy, { plan: plan(), result: applied });
  assert.equal(check(v, "product-documents").status, "not-run");
  assert.match(check(v, "product-documents").reason, /形 3 の正本の組へ移す道もある。手順は docs\/harness\/operations\/REQUIREMENTS_MIGRATION\.md[^\n]*docs migrate-plan[^\n]*docs migrate-check[^\n]*独立レビュー[^\n]*docs migrate-apply/);
  const step = v.nextSteps.find((text) => text.includes("DOCUMENT_REFORMAT.md"));
  assert.match(step, /REQUIREMENTS_MIGRATION\.md/);
  // 旧形式が設計書だけ（要件定義でない）なら、形 3 へ移す道は出さない。
  const design = await root(t);
  await put(design, "docs/product/functions/受注-機能設計.md", legacyDocument("FN-01"));
  v = await verifyUpdate(design, { plan: plan(), result: applied });
  assert.doesNotMatch(check(v, "product-documents").reason, /REQUIREMENTS_MIGRATION/);
  assert.ok(!v.nextSteps.some((text) => text.includes("REQUIREMENTS_MIGRATION.md")), v.nextSteps.join("\n"));
  // 形 2 の要件定義だけ: 状態・overall は変えず、知らせを 1 行だけ出す（ベンチマークと形 3 の文書は数えない）。
  const current = await root(t);
  await put(current, "docs/product/requirements/受注-要件定義.md", currentDocument("REQ-01"));
  await put(current, "docs/product/requirements/受注-ベンチマーク.md", currentDocument("REQ-02"));
  await put(current, "docs/product/functions/受注-機能設計.md", currentDocument("FN-01"));
  v = await verifyUpdate(current, { plan: plan(), result: applied });
  const item = check(v, "product-documents");
  assert.equal(item.status, "pass", JSON.stringify(item));
  assert.match(item.reason, /3 件がすべて新しい形/);
  assert.deepEqual(item.details.format2Requirements, ["docs/product/requirements/受注-要件定義.md"]);
  const notices = v.nextSteps.filter((text) => text.includes("REQUIREMENTS_MIGRATION.md"));
  assert.equal(notices.length, 1, v.nextSteps.join("\n"));
  assert.match(notices[0], /^知らせ: 形 2 の要件定義が 1 件ある。[^\n]*形 3 の正本の組へ移す道もある（更新の中では移さず、別の作業として利用者に提案する。手順は docs\/harness\/operations\/REQUIREMENTS_MIGRATION\.md）。$/);
  assert.ok(!v.nextSteps.some((text) => text.includes("DOCUMENT_REFORMAT.md")));
  const paths = await writeUpdateReport(current, v);
  assert.ok((await readFile(join(current, paths.reportPath), "utf8")).includes("知らせ: 形 2 の要件定義が 1 件ある"));
  // 検査は要件定義を変えない。
  assert.equal(await readFile(join(current, "docs/product/requirements/受注-要件定義.md"), "utf8"), currentDocument("REQ-01"));
});

test("(c) 設計書の形: 形 3 の要件の正本の組がある案件にだけ、表示を作り直す手を「開発者がすべきこと」に 1 行出す（検査の状態は変えない）", async (t) => {
  const format3 = "---\ndoc_format: 3\npart: 製品\nupdated: 2026-10-22\n---\n\n# 目的と範囲\n";
  // 組がある: 1 行だけ出す。表示のフォルダーの下は数えない。更新の後にも出る事と、承認が変わらない事を言う。
  const withSet = await root(t);
  await put(withSet, "docs/product/requirements/00-目的と範囲.md", format3);
  await put(withSet, "docs/product/requirements/表示/要求一覧.md", "# 要求一覧\n");
  let v = await verifyUpdate(withSet, { plan: plan(), result: applied });
  const item = check(v, "product-documents");
  assert.equal(item.status, "pass", JSON.stringify(item));
  assert.deepEqual(item.details.format3Requirements, ["docs/product/requirements/00-目的と範囲.md"]);
  assert.equal(v.nextSteps.filter((text) => text === FORMAT3_VIEWS_STEP).length, 1, v.nextSteps.join("\n"));
  assert.match(FORMAT3_VIEWS_STEP, /node tools\/harness\.mjs requirements views --tier 2\|3 --write で表示を作り直す[^\n]*views-differ[^\n]*承認はそのまま/);
  assert.ok((await readFile(join(withSet, (await writeUpdateReport(withSet, v)).reportPath), "utf8")).includes(FORMAT3_VIEWS_STEP));
  // 組が無い（形 2 の要件定義だけ・設計書だけ・何も無い）: 出さない。
  for (const [path, text] of [["docs/product/requirements/受注-要件定義.md", currentDocument("REQ-01")], ["docs/product/functions/受注-機能設計.md", currentDocument("FN-01")], [null, null]]) {
    const without = await root(t);
    if (path) await put(without, path, text);
    v = await verifyUpdate(without, { plan: plan(), result: applied });
    assert.deepEqual(check(v, "product-documents").details.format3Requirements, [], String(path));
    assert.ok(!v.nextSteps.some((step) => step.includes("requirements views")), `${path}: ${v.nextSteps.join("\n")}`);
  }
});

test("(b) 設計書の形: 形 2 の端の形（引用符の食い違い・次の行の値）は今までどおり新しい形に数え、同じ形の 3 は旧形式に数える", async (t) => {
  const target = await root(t);
  await put(target, "docs/product/tests/a.md", "---\nid: TC-01\ndoc_format: \"2'\n---\n# a\n");
  await put(target, "docs/product/tests/b.md", "---\nid: TC-02\ndoc_format:\n2\n---\n# b\n");
  await put(target, "docs/product/tests/c.md", "---\nid: TC-03\ndoc_format: \"3'\n---\n# c\n");
  await put(target, "docs/product/tests/d.md", "---\nid: TC-04\ndoc_format:\n3\n---\n# d\n");
  const v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "product-documents").status, "not-run");
  assert.equal(check(v, "product-documents").details.current, 2);
  assert.deepEqual(check(v, "product-documents").details.legacy, ["docs/product/tests/c.md", "docs/product/tests/d.md"]);
});

test("(c) 設計書の形: 役割の文書が 1 つも無ければ pass（該当なし）", async (t) => {
  const target = await root(t);
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "product-documents").status, "pass");
  assert.match(check(v, "product-documents").reason, /該当なし/);
  await mkdir(join(target, "docs/product/requirements"), { recursive: true });
  await put(target, "docs/product/ui/screen.json", "{}");
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "product-documents").status, "pass");
  assert.equal(check(v, "product-documents").details.total, 0);
});

test("(d) 設計書の形: README.md・standards・intake・decisions の .md は数えない。リンクは辿らず not-run で知らせる", async (t) => {
  const target = await root(t);
  await put(target, "docs/product/README.md", legacyDocument());
  await put(target, "docs/product/requirements/README.md", legacyDocument());
  await put(target, "docs/product/standards/QUALITY.md", legacyDocument());
  await put(target, "docs/product/intake/brief.md", legacyDocument());
  await put(target, "docs/product/decisions/ADR-0001.md", legacyDocument());
  await put(target, "docs/product/design.md", legacyDocument());
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "product-documents").status, "pass", JSON.stringify(check(v, "product-documents")));
  assert.equal(check(v, "product-documents").details.total, 0);
  assert.equal(v.overall === "fail", false);
  // 役割のフォルダーがリンク（junction・symlink）なら外を読まない。
  const outside = join(target, "outside");
  await put(target, "outside/外の設計.md", legacyDocument());
  try { await symlink(outside, join(target, "docs/product/data"), "junction"); } catch (error) { t.diagnostic(`リンクを作れないため省略: ${error.code}`); return; }
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "product-documents").status, "not-run");
  assert.deepEqual(check(v, "product-documents").details.skippedLinks, ["docs/product/data"]);
  assert.deepEqual(check(v, "product-documents").details.legacy, []);
});

test("作り直しの手順書と skill・更新の文書の要点", async () => {
  const read = (path) => readFile(join(repo, path), "utf8");
  const guide = await read("docs/harness/operations/DOCUMENT_REFORMAT.md");
  for (const expected of [/node tools\/harness\.mjs docs reformat-plan/, /node tools\/harness\.mjs docs reformat-check --plan/, /対応表\.md/, /\| 旧の項目 \| 種類 \| 移した先 \| 扱い \| 理由・備考 \|/, /承認のやり直し/, /`gate_status: pending`/, /apply）の中では作り直さない/, /1 機能ずつ/, /新しい形に作り直し（内容の変更なし）/, /`移した`/, /`削除`/, /before\//, /inventory\.json/, /review-work/]) assert.match(guide, expected);
  // 機械が確かめる範囲と人・レビューが確かめる範囲を分けて書く。
  assert.match(guide, /^## 機械が確かめること$/m);
  assert.match(guide, /^## 独立レビューと人が確かめること$/m);
  // 承認待ちの扱い: (a) 承認を先に済ませてやり直す、(b) product-intent なら利用者の了承を得て先に作り直し、作り直した文書で承認を求め直す。
  assert.match(guide, /^  - \(a\) 承認を先に済ませてから作り直す。[^\n]*やり直す/m);
  assert.match(guide, /^  - \(b\) product-intent が承認待ちの時の既定。[^\n]*了承を得てから作り直す（了承が無ければ \(a\)）[^\n]*作り直した文書で承認を求め直す/m);
  // 回答の反映の範囲、初版の行、updated、レビューへの差分、未確定の仮置きの行。
  assert.match(guide, /回答に無い推定・言い換え・新しい論点（質問ID の無い「未確定」）は足さない/);
  assert.match(guide, /1 行目は「初版（たたき台）を作成」。日付は front matter の `created`[^\n]*Git の最初の commit[^\n]*「初版の日付は不明」/);
  assert.match(guide, /`updated` は、作り直しだけなら値を変えない[^\n]*回答を本文に反映した時は[^\n]*`updated` を反映した日付にする/);
  assert.match(guide, /`git diff --no-index before\/<path> <path>`/);
  assert.match(guide, /`未確定` だけの行（仮置きの行）をキーにしない/);
  const update = await read("harness/skills/update-harness/SKILL.md");
  assert.match(update, /「設計書の形」が未確認（not-run[^\n]*更新の中では作り直さない[^\n]*別の作業（中）として利用者に提案する/);
  assert.match(update, /DOCUMENT_REFORMAT\.md/);
  assert.match(update, /更新の中では作り直さない/);
  assert.match(update, /別の作業（中）/);
  assert.match(update, /検査は7項目/);
  assert.ok(!update.includes("今後の版で案内"));
  const review = await read("harness/skills/review-work/SKILL.md");
  assert.match(review, /本文に経緯・日付付きの変更メモが残っていないか/);
  assert.match(review, /図と表のID（画面ID・機能IDなど）が一致しているか/);
  assert.match(review, /作り直しのレビューでは、`before\/` と新しい文書と対応表を比べ/);
  assert.match(review, /削除の理由が妥当か/);
  assert.match(review, /履歴の要約が正しいか/);
  const safe = await read("docs/harness/operations/SAFE_LOCAL_UPDATE.md");
  assert.match(safe, /検査は次の7項目/);
  assert.match(safe, /設計書の形/);
  assert.match(safe, /DOCUMENT_REFORMAT\.md/);
  assert.ok(!safe.includes("今後の版で案内"));
  const cli = await read("docs/harness/operations/CLI_REFERENCE.md");
  assert.match(cli, /node tools\/harness\.mjs docs reformat-plan/);
  assert.match(cli, /node tools\/harness\.mjs docs reformat-check --plan/);
  assert.match(cli, /DOCUMENT_REFORMAT\.md/);
});

test("update-harness の skill: 計画も適用も、取得した新版の実行器を絶対 path と --target で使う（案件の中の CLI は新しい管理対象で計画で止まる）", async () => {
  const skill = await readFile(join(repo, "harness/skills/update-harness/SKILL.md"), "utf8");
  // 初めから新版の実行器を --target で使う指示と、案件の中の CLI を使わない理由（止まる条件）が、計画の手順（4）にある。
  const step = skill.split("\n4. ")[1]?.split("\n5. ")[0] ?? "";
  assert.match(step, /案件の中のCLI（`tools\/update-harness\.mjs`）は計画と適用に使わない。新しい版で増えた管理対象[^\n]*を理解できず、計画の段階で止まる/);
  // 案件の中の実行器で計画・適用するコマンドの例は、skill のどこにも無い（先に打たせて止まらせない）。
  assert.doesNotMatch(skill, /`node tools\/update-harness\.mjs (?:plan|apply)/);
  assert.match(step, /計画も適用も、取得した新版の `tools\/update-harness\.mjs` を絶対pathで起動し、`--target` に案件を指定して行う/);
  assert.match(step, /案件の会話からこの経路を使ってよい/);
  // コマンドの例（plan と apply の両方に --target）。配布物の形の実行器の場所。
  assert.match(step, /`node 更新元の絶対path\/tools\/update-harness\.mjs plan --source 更新元の絶対path --target 案件の絶対path`/);
  assert.match(step, /`node 更新元の絶対path\/tools\/update-harness\.mjs apply --plan 計画のpath --yes --target 案件の絶対path`/);
  assert.match(step, /`更新元\/files\/tools\/update-harness\.mjs`/);
  // 代用・回避をしない。
  assert.match(step, /`tools\/harness\.mjs`の絶対パス起動や丸ごとコピーで代用しない/);
  assert.match(step, /古い案件のCLIや許可の一覧（allowlist）を書き換えて回避しない/);
  // 例に挙げた止まり方は、実装の文言と一致する（文言が変われば skill も直す）。
  const example = step.match(/例: `([^`]+)`/)?.[1];
  assert.ok(example, "止まり方の例がある");
  assert.ok((await readFile(join(repo, "tools/lib/distribution.mjs"), "utf8")).includes(example), example);
  // 「計画のpathは plan の出力の plan」と apply の --yes は、実行器の出力の欄名と引数に合う。
  assert.match(step, /計画のpathは `plan` の出力の `plan`/);
  const cli = await readFile(join(repo, "tools/update-harness.mjs"), "utf8");
  assert.ok(cli.includes("plan: plan.path"), "plan の出力の欄名 plan");
  assert.ok(cli.includes('if (key === "yes") options.yes = true;'), "apply の --yes");
  assert.ok(cli.includes("resolve(options.target ?? process.cwd())"), "--target で案件を指す");
});

test("レポート: Markdown に承認者向け・開発者向けの要素、JSON に項目一覧、LF、更新 ID の名前で work/evidence/harness-updates に書く", async (t) => {
  const target = await root(t);
  await put(target, "docs/harness/releases/1.0.0.md", "# 1.0.0\n\n## 互換性と移行\n\n- 旧版の話（範囲外）\n");
  await put(target, "docs/harness/releases/1.0.5.md", "# 1.0.5\n\n## 変更内容\n\n- 節なしの版\n");
  await put(target, "docs/harness/releases/1.1.0.md", "# 1.1.0\n\n## 変更内容\n\n- 何か\n\n## 互換性と移行\n\n- 手で直すこと\n- もう一つ\n\n## 検証済みの範囲\n\n- 省略\n");
  const v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(v.schemaVersion, 1); assert.equal(v.mode, "advisory"); assert.equal(v.certifiesAcceptance, false);
  for (const key of ["updateId", "fromVersion", "toVersion", "sourceSelection", "overall", "checks", "changes", "migrations", "releaseNotes", "nextSteps", "generatedAt"]) assert.ok(Object.hasOwn(v, key), key);
  assert.equal(v.overall, "not-run");
  assert.deepEqual(v.checks.map((item) => item.id), ["hooks", "generated-assets", "records", "structure-check", "in-progress", "tests", "product-documents"]);
  for (const item of v.checks) for (const key of ["id", "label", "status", "reason", "details"]) assert.ok(Object.hasOwn(item, key), `${item.id}.${key}`);
  assert.deepEqual(v.changes.counts, { update: 1, add: 1, delete: 1, keep: 1 });
  assert.deepEqual(v.changes.deletedFiles, ["tools/old.mjs"]);
  assert.equal(v.changes.backupPath, applied.backupPath);
  assert.deepEqual(v.releaseNotes.map((note) => [note.version, note.present, note.section]), [["1.0.5", true, null], ["1.1.0", true, "互換性と移行"]]);
  assert.equal(v.releaseNotes[1].excerpt, "- 手で直すこと\n- もう一つ");
  assert.equal(v.nextSteps[0].includes("新しい会話"), true);
  // 旧形式の設計書が無い案件では、作り直しの案内も項目番号を含む仮の文言も出さない。
  assert.equal(check(v, "product-documents").status, "pass");
  assert.ok(!v.nextSteps.some((step) => step.includes("DOCUMENT_REFORMAT.md") || step.includes("HM-0039") || step.includes("今後の版")), v.nextSteps.join("\n"));
  const paths = await writeUpdateReport(target, v);
  assert.equal(paths.reportPath, `${REPORT_DIRECTORY}/${v.updateId}.md`);
  assert.equal(paths.jsonPath, `${REPORT_DIRECTORY}/${v.updateId}.json`);
  const markdown = await readFile(join(target, paths.reportPath), "utf8");
  assert.ok(!markdown.includes("\r"), "LF で書く");
  for (const expected of ["## 承認者向け", "## 開発者向け", "1.0.0 → 1.1.0", "stamped-release", "### 変更点", "tools/new.mjs", "### 削除されたファイル", "tools/old.mjs", applied.backupPath, "### 手動移行", "案件側の依存を確認する。", "1.0.5: docs/harness/releases/1.0.5.md。「互換性と移行」の節なし", "> - 手で直すこと", "### 検査の結果", "| hook が動く | 未確認 |", "### 未確認の事項と理由", "### 開発者がすべきこと", "新しい会話", "受入の認定", "| 設計書の形 | 合格 |", "設計書の形=合格"]) assert.ok(markdown.includes(expected), expected);
  assert.ok(!markdown.includes("今後の版で案内"), "仮の文言は出さない");
  assert.ok(!markdown.includes("1.0.0: docs/harness/releases/1.0.0.md"), "元の版は範囲外");
  // 手動移行は日本語で描く: manifest の既知の type（manual-review）は定型文と paths を出し、英文の定型文を写さない。未知の type は type 名と paths を出し、英文は「原文:」として添える。
  const english = "These downstream-owned files are never overlaid. Review required scripts, dependency or product migrations separately. Stop agents before applying a harness update.";
  const migrated = renderUpdateReport({ ...v, migrations: [{ type: "manual-review", paths: ["package.json", "docs/product/"], description: english }, { type: "future-step", paths: ["apps/"], description: "Rebuild the app." }] });
  const section = migrated.slice(migrated.indexOf("### 手動移行"), migrated.indexOf("### 版の説明"));
  assert.match(section, /手動レビュー: 次の案件所有ファイルは更新で上書きされない。.*対象: package\.json、docs\/product\//);
  assert.ok(!section.includes("never overlaid") && !section.includes("Stop agents"), section);
  assert.match(section, /種類: future-step。対象: apps\/。原文: Rebuild the app\./);
  assert.deepEqual(await readJson(join(target, paths.jsonPath)), JSON.parse(JSON.stringify(v)));
  // 版の説明が無い時は「なし」。検査が例外で止まった時のレポートも書ける。
  const missing = await verifyUpdate(target, { plan: plan({ fromVersion: null, toVersion: "2.0.0" }), result: applied });
  assert.deepEqual(missing.releaseNotes, [{ version: "2.0.0", path: "docs/harness/releases/2.0.0.md", present: false, section: null, excerpt: null }]);
  assert.ok(renderUpdateReport(missing).includes("2.0.0: docs/harness/releases/2.0.0.md なし"));
  const failed = failedVerification(plan(), new Error("試験用の例外"));
  assert.equal(failed.overall, "fail");
  assert.match(renderUpdateReport(failed), /検査を実行できなかった: 試験用の例外/);
  await assert.rejects(writeUpdateReport(target, { ...v, updateId: "../escape" }), /update id/);
});

test("overall: fail があれば fail、すべて pass なら pass、それ以外は not-run。検査は案件のファイルを変えない", async (t) => {
  const target = await root(t);
  await put(target, ".claude/settings.json", claudeSettings());
  await put(target, "tools/agent-hook.mjs", hookStub("ok"));
  await skillFixture(target);
  await put(target, "tools/harness.mjs", checkStub(true));
  await put(target, "work/sessions/S-1.md", session());
  await put(target, "docs/product/design.md", "日本語の設計\r\n");
  await put(target, "package.json", JSON.stringify({ private: true, scripts: { "test:harness": "node --test tests/*.test.mjs" } }));
  await put(target, "tests/a.test.mjs", "");
  await put(target, ".env", "SECRET=fixture");
  await put(target, "product.config.json", JSON.stringify({ schemaVersion: 1, name: "p", initializedAt: "2026-10-21T00:00:00Z" }));
  const watched = ["AGENTS.md", "docs/product/design.md", "work/sessions/S-1.md", ".env", "product.config.json", "package.json", "harness/skills/alpha/SKILL.md", ".claude/settings.json"];
  await put(target, "AGENTS.md", "管理ファイル\n");
  const before = Object.fromEntries(await Promise.all(watched.map(async (path) => [path, sha256(await readFile(join(target, path)))])));
  let v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(v.overall, "pass", JSON.stringify(v.checks.map((item) => [item.id, item.status, item.reason])));
  const paths = await writeUpdateReport(target, v);
  // 全 pass でも「検査した」と言わない。承認者向けの内訳に限定が付き、「すべての項目を検査した」と意味的な照合の未実施が同時に出ない。
  const markdown = await readFile(join(target, paths.reportPath), "utf8");
  assert.ok(markdown.includes("進行中の工程と新しい標準の照合=合格（意味的な照合は未実施）"), markdown);
  assert.ok(markdown.includes("案件の試験の実行可否=合格（実行可否のみ。試験は実行していない）"), markdown);
  assert.ok(!markdown.includes("すべての項目を検査した"), "全 pass でも「すべて検査した」とは書かない");
  const unverified = markdown.slice(markdown.indexOf("### 未確認の事項と理由"), markdown.indexOf("### 開発者がすべきこと"));
  assert.match(unverified, /- 進行中の工程との意味的な照合: .*判定せず/);
  assert.match(unverified, /- 案件の試験の実行: 実行可否のみ判定し、試験は実行していない/);
  assert.ok(!/^- なし/m.test(unverified), unverified);
  const after = Object.fromEntries(await Promise.all(watched.map(async (path) => [path, sha256(await readFile(join(target, path)))])));
  assert.deepEqual(after, before);
  const written = (await readdir(join(target, "work"))).sort();
  assert.deepEqual(written, ["evidence", "sessions"]);
  assert.deepEqual((await readdir(join(target, "work/evidence"))), ["harness-updates"]);
  assert.ok(await exists(join(target, paths.jsonPath)));
  await put(target, "tools/harness.mjs", checkStub(false));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(v.overall, "fail");
  assert.ok(v.nextSteps.some((step) => step.includes("不合格")));
  await rm(join(target, "tools/harness.mjs"));
  v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(v.overall, "not-run");
  assert.ok(v.nextSteps.some((step) => step.includes("未確認")));
});

test("子プロセスは process.execPath で起動し、HARNESS_SESSION_ID と HARNESS_LOOP_ID を渡さない", async (t) => {
  const target = await root(t);
  await put(target, ".claude/settings.json", claudeSettings());
  await put(target, "tools/agent-hook.mjs", "process.stdin.resume(); process.stdin.on('end', () => { if ('HARNESS_SESSION_ID' in process.env || 'HARNESS_LOOP_ID' in process.env) { console.error('leaked'); process.exit(1); } console.log(JSON.stringify({ node: process.execPath })); });\n");
  await put(target, "tools/harness.mjs", "if ('HARNESS_SESSION_ID' in process.env || 'HARNESS_LOOP_ID' in process.env) process.exit(1); if (process.execPath !== process.argv[0]) process.exit(1);\n");
  process.env.HARNESS_SESSION_ID = "S-LEAK"; process.env.HARNESS_LOOP_ID = "L-LEAK";
  t.after(() => { delete process.env.HARNESS_SESSION_ID; delete process.env.HARNESS_LOOP_ID; });
  const v = await verifyUpdate(target, { plan: plan(), result: applied });
  assert.equal(check(v, "hooks").status, "pass", JSON.stringify(check(v, "hooks").details));
  assert.equal(check(v, "structure-check").status, "pass");
});

test("検査のモジュールは --source 側のコードを import しない（静的な import は案件側の lib だけ）", async () => {
  const text = await readFile(join(repo, "tools/lib/update-verification.mjs"), "utf8");
  const imports = [...text.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
  assert.deepEqual(imports.filter((name) => !name.startsWith("node:")), ["./shared.mjs", "./session-state.mjs", "./assets.mjs", "./distribution.mjs"]);
  assert.ok(!/contract\.sourceRoot|sourceRoot\b/.test(text.replace(/^\/\/.*$/gm, "")), "更新元の path（contract.sourceRoot）を参照しない");
});

// E2E 1 本: 実際のハーネスの写しで案件を作り、setup → session start → 次の版を apply → (a)〜(e) が pass でレポートが出る。
test("E2E: createProject → setup → session start → 次の版を apply で (a)〜(e) が pass になりレポートが出る", async (t) => {
  const parent = await root(t, "harness-update-verification-e2e-");
  const source = join(parent, "source"), target = join(parent, "product");
  await freshTemplateFixture(repo, source);
  await cp(join(repo, "scripts"), join(source, "scripts"), { recursive: true });
  await cp(join(repo, "docs/site"), join(source, "docs/site"), { recursive: true });
  const first = await createRelease(source, {});
  await writeFile(join(source, "harness/base-release.json"), `${JSON.stringify(first.manifest, null, 2)}\n`);
  await createProject({ source, target, name: "update-verify" });
  const run = (args, options = {}) => spawnSync(process.execPath, [join(target, "tools/harness.mjs"), ...args], { cwd: target, encoding: "utf8", timeout: 120_000, env: { ...process.env, HARNESS_SESSION_ID: "", HARNESS_LOOP_ID: "" }, ...options });
  const setup = run(["setup", "--project-name", "update-verify", "--skip-agent-skills"]);
  assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  const started = run(["session", "start", "--title", "更新前の作業", "--intent", "define", "--objective", "更新後に再開する"]);
  assert.equal(started.status, 0, started.stderr + started.stdout);
  // オフライン fixture は配布版の tests/*.test.mjs を含まない（実案件では配布物に入る）。案件側の試験として 1 本置き、(f) の判定材料にする。
  await put(target, "tests/product-smoke.test.mjs", "import test from 'node:test';\ntest('案件の試験', () => {});\n");
  const sessionsBefore = Object.fromEntries(await Promise.all((await readdir(join(target, "work/sessions"))).map(async (name) => [name, sha256(await readFile(join(target, "work/sessions", name)))])));
  const productBefore = sha256(await readFile(join(target, "docs/product/README.md")));
  // 次の版（harness.config.json の版だけ上げた synthetic release）。
  const config = await readJson(join(source, "harness.config.json"));
  const [major, minor, patch] = String(config.harnessVersion).split(".").map(Number);
  const toVersion = `${major}.${minor}.${patch + 1}`;
  await writeJson(join(source, "harness.config.json"), { ...config, harnessVersion: toVersion });
  await put(source, `docs/harness/releases/${toVersion}.md`, `# ${toVersion}\n\n## 変更内容\n\n- 試験用の版\n\n## 互換性と移行\n\n- 手動の移行は無い（試験用）\n`);
  const next = await createRelease(source, { version: toVersion });
  const planned = spawnSync(process.execPath, [cli, "plan", "--source", join(source, next.path), "--target", target], { cwd: source, encoding: "utf8" });
  assert.equal(planned.status, 0, planned.stderr + planned.stdout);
  const planPath = JSON.parse(planned.stdout).plan;
  const apply = spawnSync(process.execPath, [cli, "apply", "--plan", planPath, "--yes", "--target", target], { cwd: source, encoding: "utf8", timeout: 300_000 });
  assert.equal(apply.status, 0, apply.stderr + apply.stdout);
  const result = JSON.parse(apply.stdout);
  assert.equal(result.status, "ファイル更新・hash確認済み");
  const statuses = Object.fromEntries(result.verification.checks.map((item) => [item.id, `${item.status}: ${item.reason}`]));
  for (const id of ["hooks", "generated-assets", "records", "structure-check", "in-progress"]) assert.match(statuses[id], /^pass: /, JSON.stringify(statuses));
  assert.ok(["pass", "not-run"].includes(result.verification.overall), result.verification.overall);
  const verification = await readJson(join(target, result.verification.jsonPath));
  assert.equal(verification.toVersion, toVersion);
  assert.equal(verification.checks.find((item) => item.id === "in-progress").details.active.length, 1);
  assert.equal(verification.releaseNotes.at(-1).excerpt, "- 手動の移行は無い（試験用）");
  const markdown = await readFile(join(target, result.verification.reportPath), "utf8");
  assert.ok(markdown.includes("## 承認者向け") && markdown.includes("## 開発者向け") && markdown.includes(`${config.harnessVersion} → ${toVersion}`));
  assert.equal((await readJson(join(target, ".harness/installed-release.json"))).manifest.version, toVersion);
  // 既存の作業記録と製品文書は不変。
  for (const [name, hash] of Object.entries(sessionsBefore)) assert.equal(sha256(await readFile(join(target, "work/sessions", name))), hash, name);
  assert.equal(sha256(await readFile(join(target, "docs/product/README.md"))), productBefore);
  assert.equal(resolve(target).startsWith(resolve(parent)), true);
});
