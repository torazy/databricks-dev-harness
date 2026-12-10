// 関門の判断の頁（tools/lib/decision-page.mjs）と、控えの頁の CLI（approval page）。
// 確かめること: 判断の頁の中身（見せる物・頁の版・確かめる項目）、頁に出す量の上限、読むだけの控えの頁と見せる物の指定。
// 合成の作業記録・要件・画面契約・審判の記録だけを使う。git・Databricks には接続しない（git の状態は差し替える）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { atomicWrite, sha256, writeJson } from "../tools/lib/shared.mjs";
import { approvalTargets, decisionPagePath, DECISION_GATES, pageVersion, PLATFORM_CONFIG_PATH } from "../tools/lib/approval.mjs";
import { PLATFORM_FILE } from "../tools/lib/platform.mjs";
import { baselineRecord, checksSha256 } from "../tools/lib/verdict.mjs";
import { buildDecisionPage, DECISION_PAGE_LIMITS, readLatestDecisionSpec, renderDecisionPageHtml, runbookSteps, writeDecisionPage } from "../tools/lib/decision-page.mjs";
import { uiFixture } from "./helpers/ui-fidelity.mjs";

const repository = fileURLToPath(new URL("..", import.meta.url));
const SESSION = "s1";
const REQUIREMENT = "docs/product/requirements/demo.md";
// 秘密らしい文字列は実行時に組み立てる（この試験のファイル自体に秘密の形の文字列を置かない）。
const SECRET_TOKEN = ["da", "pi", "0123456789abcdef0123"].join("");
const SECRET_PASSWORD = ["hunter", "2", "secret"].join("-");

async function fixture(t, gate) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, "harness-decision-page-"));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); assert.match(root, /harness-decision-page-/); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  await writeJson(join(root, "harness.config.json"), { humanGates: [...DECISION_GATES] });
  await atomicWrite(join(root, "harness/schemas/verdict.schema.json"), await readFile(join(repository, "harness/schemas/verdict.schema.json"), "utf8"));
  await atomicWrite(join(root, `work/sessions/${SESSION}.md`), `---\nid: ${SESSION}\nstatus: active\ngate: ${gate}\ngate_status: pending\nrequirement: ${REQUIREMENT}\n---\n合成の作業記録\n`);
  await atomicWrite(join(root, REQUIREMENT), "---\nstatus: accepted\n---\n# 合成の要件\n\n## 受入条件\n\n- AC-01: 一覧が出る\n- AC-02: 絞り込める\n");
  return root;
}

// 関門ごとの入力（approval create と同じ形の options）と、頁を作る前の準備。
const GATE_SETUPS = {
  "product-intent": async () => ({ options: {} }),
  "ui-mock": async (root) => {
    const ui = await uiFixture(root, { sessionId: SESSION, requirement: REQUIREMENT });
    return { options: { artifact: ["apps/demo/mock.tsx"], ui_contract: ui.path } };
  },
  "verdict-contract": async (root) => {
    await atomicWrite(join(root, "docs/product/tests/demo-テスト仕様.md"), `---\nrequirement: ${REQUIREMENT}\n---\n# 仕様\n`);
    await atomicWrite(join(root, "tests/ac-01.test.mjs"), "// 案件のテスト\n");
    const now = "2026-12-08T00:00:00Z";
    // AC-02 には検査を登録しない（検査の無い受入条件を先頭に出すことを確かめる）。
    const verdict = { schemaVersion: 1, session: SESSION, requirement: REQUIREMENT, requirementSha256: sha256(await readFile(join(root, REQUIREMENT))), testSpecs: ["docs/product/tests/demo-テスト仕様.md"], hints: [],
      items: [{ ac: "AC-01", task: null, checks: [{ kind: "test", argv: ["node", "tests/ac-01.test.mjs"], files: ["tests/ac-01.test.mjs"] }], result: null }], baseline: null, createdAt: now, updatedAt: now };
    verdict.baseline = { at: now, checksSha256: checksSha256(verdict), allFailed: true, items: [await baselineRecord(root, verdict.items[0], now)] };
    await writeJson(join(root, `work/verdict/${SESSION}.json`), verdict);
    return { options: {} };
  },
  "sensitive-data-or-permission-change": async (root) => {
    await atomicWrite(join(root, "work/evidence/permission.md"), "# 権限の変更\n\n- 分析チームに sales.orders の SELECT を付ける\n- 戻し方: REVOKE\n");
    return { options: { artifact: ["work/evidence/permission.md"] } };
  },
  "destructive-migration": async (root) => {
    await atomicWrite(join(root, "work/evidence/migration.md"), "# 移行\n\n- 旧列 legacy_code を消す\n- 事前の写し: orders_backup_20261208\n");
    return { options: { artifact: ["work/evidence/migration.md"] } };
  },
  "production-deploy": async (root) => {
    await atomicWrite(join(root, "work/evidence/deploy-plan.md"), "# 本番への反映の計画\n\n- 差分: ジョブ 1 件の設定\n- 戻し方: 前の版を出し直す\n");
    await atomicWrite(join(root, "docs/product/runbooks/運用手順.md"), [
      "---", "updated: 2026-12-08", "---", "# 運用手順", "", "## リリース手順", "",
      "| 段 | 環境 | 担当（AI／人） | コマンド（databricks を直接） | 期待する確認 | 戻し方 | 確認済み（日付・版・配備の記録） |",
      "|---|---|---|---|---|---|---|",
      "| R-1 | databricks-dev | AI | databricks bundle deploy -t dev --profile dev | 成功 | 前の版 | 2026-12-01・abc1234・work/evidence/deployments/x-outcome.md |",
      "| R-2 | databricks-test | 人 | 未確定 | 未確定 | 未確定 | 未確認 |",
      "| R-3 | production | 人 | 組織の手順 | 未確定 | 未確定 | 未確認 |",
      "", "## 変更の履歴", "", "| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |", "|---|---|---|---|", "",
    ].join("\n"));
    return { options: { artifact: ["work/evidence/deploy-plan.md"] } };
  },
};

const GIT_STATE = { git: "available", repository: true, hasCommits: true, head: "a".repeat(40), headShort: "aaaaaaa", branch: "main", detached: false,
  changes: { total: 2, staged: 0, unstaged: 2, renamed: 0, unmerged: 0, work: 1 }, untracked: { total: 1, work: 0 }, uncommitted: { total: 3, work: 1 },
  remotes: ["origin"], upstream: { name: "origin/main", ahead: 4, behind: 0 }, error: null };
const PLATFORM = { status: "ok", rules: {
  environments: [
    { id: "dev", role: "development", match: { workspaceHost: "https://dev.example.invalid" }, rules: { deployBy: "agent", agentMayDeploy: true } },
    { id: "prod", role: "production", match: { workspaceHost: "https://prod.example.invalid" }, rules: { deployBy: "human", agentMayDeploy: false, route: "変更管理の申請" } },
  ],
  targets: { dev: "dev", prod: "prod" } } };
const DEPS = { readGitState: () => GIT_STATE, loadPlatformRules: async () => PLATFORM, readPrototypeLinks: async () => ({ links: [{ screen: "UI-01", url: "http://localhost:5173/demo" }], excluded: [], problem: null }) };

async function gatePage(t, gate, deps = DEPS) {
  const root = await fixture(t, gate);
  const { options } = await GATE_SETUPS[gate](root);
  const input = { session: SESSION, gate, ...options };
  return { root, input, page: await buildDecisionPage(root, input, deps) };
}

const AI_OPINION = /おすすめ|お勧め|推奨|recommend|AI の見立て|AIの見立て/i;

test("AC-04: 6 つの関門それぞれで、頁のファイルの組と版が approval create の固定する組（証拠を除く）と一致する", async (t) => {
  for (const gate of DECISION_GATES) {
    const { root, input, page } = await gatePage(t, gate);
    const pageOnly = await approvalTargets(root, input);
    // approval create は証拠のファイルを足した組を固定する。頁の組はそこから証拠を除いた物と同じ。
    await atomicWrite(join(root, "work/evidence/human.md"), "人の承認の記録（合成）\n");
    const withEvidence = await approvalTargets(root, { ...input, evidence: "work/evidence/human.md" }, undefined, { includeEvidence: true });
    delete withEvidence.artifactHashes["work/evidence/human.md"];
    const paths = page.files.map((file) => file.path);
    assert.deepEqual(paths, Object.keys(pageOnly.artifactHashes).sort(), gate);
    assert.deepEqual(paths, Object.keys(withEvidence.artifactHashes).sort(), gate);
    for (const file of page.files) assert.equal(file.sha256, withEvidence.artifactHashes[file.path], `${gate}: ${file.path}`);
    assert.equal(page.version, pageVersion(withEvidence.artifactHashes), gate);
    assert.ok(paths.length > 0, `${gate}: 見せる物がある`);
    assert.equal(page.gate, gate);
  }
});

test("AC-05: 関門ごとの確かめる項目が要件の決めること 3 のとおりに出て、AI の見立てが無い", async (t) => {
  const ids = {};
  const pages = {};
  for (const gate of DECISION_GATES) {
    const { page } = await gatePage(t, gate);
    pages[gate] = page;
    ids[gate] = page.items.map((item) => item.id);
    assert.doesNotMatch(JSON.stringify(page), AI_OPINION, `${gate}: AI の見立てが無い`);
    for (const item of page.items) {
      assert.ok(["check", "choice"].includes(item.kind), `${gate}: ${item.id}`);
      assert.ok(Array.isArray(item.facts) && item.facts.length, `${gate}: ${item.id} に事実がある`);
    }
  }
  assert.deepEqual(ids["product-intent"], ["ac-AC-01", "ac-AC-02"]);
  assert.deepEqual(ids["ui-mock"], ["screen-UI-01-normal"]);
  assert.equal(pages["ui-mock"].items[0].link, "http://localhost:5173/demo", "試作の URL の記録があれば開くリンクを出す");
  // 審判: 検査の無い受入条件（AC-02）が先頭。検査と全件 fail の確認の結果を事実に並べる。
  assert.deepEqual(ids["verdict-contract"], ["ac-AC-02", "ac-AC-01"]);
  assert.ok(pages["verdict-contract"].items[0].facts.includes("検査: ありません"));
  assert.ok(pages["verdict-contract"].items[1].facts.some((fact) => /^検査 1: test node tests\/ac-01\.test\.mjs/.test(fact)));
  assert.ok(pages["verdict-contract"].items[1].facts.some((fact) => /^全件 fail の確認: 記録あり/.test(fact)));
  assert.deepEqual(ids["sensitive-data-or-permission-change"], ["access-change", "rollback"]);
  assert.deepEqual(ids["destructive-migration"], ["data-loss", "backup", "rollback"]);
  assert.ok(pages["destructive-migration"].items.every((item) => item.facts.includes("見せる物: work/evidence/migration.md")));
  // 本番への反映: 版と --full-refresh の選ぶ項目、出す版・配備先・運用手順書の事実。
  assert.deepEqual(ids["production-deploy"], ["deploy-version", "full-refresh", "deploy-target", "runbook-steps", "changes", "rollback-and-verify"]);
  const deploy = Object.fromEntries(pages["production-deploy"].items.map((item) => [item.id, item]));
  assert.equal(deploy["deploy-version"].kind, "choice");
  assert.deepEqual(deploy["deploy-version"].choices.map((choice) => choice.value), ["head", "include-uncommitted", "skip"]);
  assert.equal(deploy["full-refresh"].kind, "choice");
  assert.deepEqual(deploy["full-refresh"].choices.map((choice) => choice.value), ["no", "yes"]);
  assert.ok(deploy["deploy-version"].facts.includes(`HEAD: ${"a".repeat(40)}（main）`));
  assert.ok(deploy["deploy-version"].facts.some((fact) => /^未コミット: 計 3 件/.test(fact)));
  assert.ok(deploy["deploy-version"].facts.includes("未 push: 4 件（upstream origin/main）"));
  assert.ok(deploy["deploy-target"].facts.some((fact) => /環境 prod（役割: 本番）: 配備先 prod・配備する人 人・経路 変更管理の申請/.test(fact)));
  assert.ok(deploy["runbook-steps"].facts.includes("未確認の段: R-2、R-3"));
  assert.match(pages["production-deploy"].note, /承認は記録だけで、配備はしません/);
});

test("AC-05: 本番への反映で出す版・配備先・運用手順書が読めない時は「読めない（理由）」を事実に書き、頁は作る", async (t) => {
  const root = await fixture(t, "production-deploy");
  await atomicWrite(join(root, "work/evidence/deploy-plan.md"), "# 計画\n");
  const page = await buildDecisionPage(root, { session: SESSION, gate: "production-deploy", artifact: ["work/evidence/deploy-plan.md"] }, {
    readGitState: () => { throw new Error("git が壊れている"); },
    loadPlatformRules: async () => ({ status: "invalid", rules: null, errors: ["JSONとして読めません"] }),
  });
  const facts = Object.fromEntries(page.items.map((item) => [item.id, item.facts.join("\n")]));
  assert.match(facts["deploy-version"], /出す版: 読めない（git が壊れている）/);
  assert.match(facts["deploy-target"], /配備先: 読めない（platform\.config\.json: JSONとして読めません）/);
  assert.match(facts["runbook-steps"], /運用手順書（docs\/product\/runbooks\/運用手順\.md）: 読めない（ファイルがありません）/);
  const absent = await buildDecisionPage(root, { session: SESSION, gate: "production-deploy", artifact: ["work/evidence/deploy-plan.md"] }, { readGitState: () => ({ git: "missing" }), loadPlatformRules: async () => ({ status: "absent", rules: null, errors: [] }) });
  assert.ok(absent.items.find((item) => item.id === "deploy-target").facts.includes("配備先: 基盤の決め事（platform.config.json）がありません"));
  assert.deepEqual(runbookSteps("# 手順\n").problem, "「リリース手順」の節がありません");
});

test("頁を作れない入力（知らない関門・作業記録の形・見せる物の無い機密と移行）は断る", async (t) => {
  const root = await fixture(t, "sensitive-data-or-permission-change");
  await assert.rejects(buildDecisionPage(root, { session: SESSION, gate: "release" }), /判断の頁を作れる関門/);
  await assert.rejects(buildDecisionPage(root, { session: "../x", gate: "ui-mock" }), /--session/);
  await assert.rejects(buildDecisionPage(root, { session: SESSION, gate: "sensitive-data-or-permission-change" }), /--artifact/);
  await assert.rejects(buildDecisionPage(root, { session: SESSION, gate: "destructive-migration", artifact: [] }), /--artifact/);
});

test("AC-08: 頁の HTML は script の札・外のリソースを持たず CSP で守られ、秘密らしい文字列を伏せ、上限を超えたファイルとバイナリは中身を出さない", async (t) => {
  const root = await fixture(t, "sensitive-data-or-permission-change");
  const files = {
    "work/evidence/permission.md": `# 変更\n\n<script>alert(1)</script>\n<img src="https://example.invalid/x.png">\naccess_token=${SECRET_TOKEN}\npassword: ${SECRET_PASSWORD}\n`,
    "work/evidence/big.txt": `BIG-MARKER\n${"x".repeat(DECISION_PAGE_LIMITS.fileBytes)}`,
  };
  for (const [path, text] of Object.entries(files)) await atomicWrite(join(root, path), text);
  await writeFile(join(root, "work/evidence/image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  const artifact = [...Object.keys(files), "work/evidence/image.bin"];
  const page = await buildDecisionPage(root, { session: SESSION, gate: "sensitive-data-or-permission-change", artifact });
  const byPath = Object.fromEntries(page.files.map((file) => [file.path, file]));
  assert.equal(byPath["work/evidence/big.txt"].text, null);
  assert.match(byPath["work/evidence/big.txt"].omitted, /200 KB/);
  assert.equal(byPath["work/evidence/big.txt"].bytes, DECISION_PAGE_LIMITS.fileBytes + "BIG-MARKER\n".length);
  assert.equal(byPath["work/evidence/image.bin"].text, null);
  assert.match(byPath["work/evidence/image.bin"].omitted, /バイナリ/);
  assert.equal(byPath["work/evidence/permission.md"].redacted, true);
  const html = renderDecisionPageHtml(page);
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<(?:img|link|iframe|object|embed|video|audio|source)\b/i);
  // 札（< から > まで）の属性と style の中に、外のリソースを読む書き方が無い（ファイルの中身は &lt; に逃がした文字なので札にならない）。
  const tags = html.match(/<[A-Za-z!][^<>]*>/g);
  for (const tag of tags) assert.doesNotMatch(tag, /\s(?:src|srcset|background|data)\s*=|\son[a-z]+\s*=/i, tag);
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join("\n");
  assert.doesNotMatch(styles, /@import|url\(/i);
  assert.equal(tags.filter((tag) => /^<a\s/i.test(tag)).length, 0, "この頁はリンクを持たない");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "ファイルの中の札は文字として出す");
  for (const secret of [SECRET_TOKEN, SECRET_PASSWORD]) assert.ok(!html.includes(secret) && !JSON.stringify(page).includes(secret), "秘密らしい文字列を伏せる");
  assert.ok(html.includes("[REDACTED]"));
  assert.ok(!html.includes("BIG-MARKER"), "上限を超えたファイルの中身を出さない");
  assert.match(html, /頁に中身を出していないファイル: 2 件・計 \d+ バイト/);
});

test("AC-08: 頁全体の上限（2 MB）を超えた分は中身を出さず、出した中身の合計は上限の内", async (t) => {
  const root = await fixture(t, "destructive-migration");
  const size = DECISION_PAGE_LIMITS.fileBytes - 10;
  const artifact = [];
  for (let index = 0; index < 12; index += 1) {
    const path = `work/evidence/part-${String(index).padStart(2, "0")}.md`;
    await atomicWrite(join(root, path), "y".repeat(size));
    artifact.push(path);
  }
  const page = await buildDecisionPage(root, { session: SESSION, gate: "destructive-migration", artifact });
  const shown = page.files.filter((file) => file.text !== null);
  const omitted = page.files.filter((file) => file.text === null);
  assert.ok(shown.reduce((sum, file) => sum + file.bytes, 0) <= DECISION_PAGE_LIMITS.pageBytes);
  assert.ok(omitted.length >= 1);
  for (const file of omitted) assert.match(file.omitted, /頁全体の上限（2 MB）/);
});

test("AC-09: 控えの頁は答えの欄を持たず、頁の中身と同じ項目とファイルの組を出し、答えは会話で受けると案内する", async (t) => {
  for (const gate of DECISION_GATES) {
    const { page } = await gatePage(t, gate);
    const html = renderDecisionPageHtml(page);
    assert.doesNotMatch(html, /<(?:form|input|select|textarea|button)\b/i, gate);
    assert.doesNotMatch(html, /<script/i, gate);
    assert.match(html, /答えは会話で伝えてください/, gate);
    assert.match(html, /項目 ID ごとに「ID=ok」か「ID=選んだ値」の形で承認に書き残します/, `${gate}: 会話の答えが --check の形になる案内`);
    assert.match(html, /この頁を作った後の言葉だけを使います/, gate);
    assert.ok(html.includes(page.version), `${gate}: 版`);
    for (const item of page.items) assert.ok(html.includes(`<code>${item.id}</code>`), `${gate}: 項目 ${item.id}`);
    for (const file of page.files) assert.ok(html.includes(file.path), `${gate}: ファイル ${file.path}`);
    assert.doesNotMatch(html, AI_OPINION, gate);
    if (gate === "production-deploy") assert.match(html, /承認は記録だけで、配備はしません/);
    if (gate === "ui-mock") assert.match(html, /<a href="http:\/\/localhost:5173\/demo" rel="noreferrer">/);
  }
});

test("writeDecisionPage は控えの頁と見せる物の指定を書き、readLatestDecisionSpec は最も新しい指定を返す", async (t) => {
  const root = await fixture(t, "destructive-migration");
  await atomicWrite(join(root, "work/evidence/migration.md"), "# 移行 1\n");
  const options = { session: SESSION, gate: "destructive-migration", artifact: ["work/evidence/migration.md"] };
  assert.equal(await readLatestDecisionSpec(root, SESSION, "destructive-migration"), null);
  const first = await writeDecisionPage(root, options, { now: "2026-12-08T01:00:00Z" });
  assert.equal(first.path, decisionPagePath(SESSION, "destructive-migration", first.page.version));
  assert.equal(await readFile(join(root, first.path), "utf8"), renderDecisionPageHtml(first.page));
  const spec = JSON.parse(await readFile(join(root, first.specPath), "utf8"));
  assert.deepEqual(spec, { schemaVersion: 1, session: SESSION, gate: "destructive-migration", version: first.page.version, artifact: ["work/evidence/migration.md"], createdAt: "2026-12-08T01:00:00Z" });
  await atomicWrite(join(root, "work/evidence/migration.md"), "# 移行 2（変えた）\n");
  const second = await writeDecisionPage(root, options, { now: "2026-12-08T02:00:00Z" });
  assert.notEqual(second.page.version, first.page.version);
  // 形の合わない指定と、名前の頭が同じ別の作業記録の指定は読み飛ばす。
  await atomicWrite(join(root, "work/evidence/decision-pages/s1-destructive-migration-0000000000000000.json"), "{壊れた JSON");
  await atomicWrite(join(root, "work/evidence/decision-pages/s1-destructive-migration-x-ffffffffffffffff.json"), JSON.stringify({ schemaVersion: 1, session: "s1-destructive-migration-x", gate: "destructive-migration", version: "f".repeat(64), artifact: [], createdAt: "2026-12-09T00:00:00Z" }));
  const latest = await readLatestDecisionSpec(root, SESSION, "destructive-migration");
  assert.equal(latest.version, second.page.version);
  assert.equal(latest.path, second.specPath);
  assert.equal(latest.pagePath, second.path);
  assert.deepEqual(latest.artifact, ["work/evidence/migration.md"]);
  assert.equal(await readLatestDecisionSpec(root, SESSION, "production-deploy"), null);
  const ui = await fixture(t, "ui-mock");
  const uiSetup = await GATE_SETUPS["ui-mock"](ui);
  const written = await writeDecisionPage(ui, { session: SESSION, gate: "ui-mock", ...uiSetup.options }, { ...DEPS, now: "2026-12-08T03:00:00Z" });
  assert.equal(written.spec.uiContract, uiSetup.options.ui_contract);
  assert.equal((await readLatestDecisionSpec(ui, SESSION, "ui-mock")).uiContract, uiSetup.options.ui_contract);
});

// CLI は tools/harness.mjs の場所を根にするので、tools と schema を写した合成の案件で起こす。
async function cliProject(t, gate) {
  const root = await fixture(t, gate);
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  return root;
}
const cli = (root, args) => spawnSync(process.execPath, [join(root, "tools/harness.mjs"), ...args], { cwd: root, encoding: "utf8" });

test("approval page: --write が無ければ要約の JSON だけで何も書かず、--write で控えの頁と指定を書いてパスを出す", async (t) => {
  const root = await cliProject(t, "sensitive-data-or-permission-change");
  await GATE_SETUPS["sensitive-data-or-permission-change"](root);
  const args = ["approval", "page", "--session", SESSION, "--gate", "sensitive-data-or-permission-change", "--artifact", "work/evidence/permission.md"];
  const dry = cli(root, args);
  assert.equal(dry.status, 0, dry.stderr);
  const summary = JSON.parse(dry.stdout);
  assert.equal(summary.written, false);
  assert.equal(summary.files, 1);
  assert.equal(summary.items, 2);
  assert.equal(summary.path, decisionPagePath(SESSION, "sensitive-data-or-permission-change", summary.version));
  await assert.rejects(readdir(join(root, "work/evidence/decision-pages")), /ENOENT/);
  const wrote = cli(root, [...args, "--write"]);
  assert.equal(wrote.status, 0, wrote.stderr);
  const result = JSON.parse(wrote.stdout);
  assert.equal(result.written, true);
  assert.equal(result.version, summary.version);
  assert.match(await readFile(join(root, result.path), "utf8"), /判断の頁（控え）: 機密データ・権限の変更/);
  assert.equal(JSON.parse(await readFile(join(root, result.spec), "utf8")).version, summary.version);
  const unknown = cli(root, [...args, "--via", "chat"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /approval page で指定できるのは/);
  const missing = cli(root, ["approval", "page", "--session", SESSION, "--gate", "sensitive-data-or-permission-change"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--artifact/);
});

test("help: approval create は経路つきの 2 行で、approval page の行がある", async (t) => {
  const root = await cliProject(t, "product-intent");
  const help = cli(root, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /approval create --session ID --gate GATE --via board --board-receipt ID /);
  assert.match(help.stdout, /approval create --session ID --gate GATE --via chat --quote "人の承認の言葉そのまま" --check 項目ID=答え \(repeat\)/);
  assert.match(help.stdout, /approval page --session ID --gate GATE \[--artifact PATH \(repeat\)\] \[--ui-contract docs\/product\/ui\/FILE\.json\] \[--write\]/);
  assert.doesNotMatch(help.stdout, /approval create --session ID --gate GATE --actor PERSON/);
});

// ---- 本番への反映の頁の固定（2 周目） ----

test("本番への反映: 頁の組に運用手順書と基盤の決め事が入り（あれば）、見た後に変えると版が変わる。定数は頁の部品と同じ", async (t) => {
  assert.equal(PLATFORM_CONFIG_PATH, PLATFORM_FILE, "固定する決め事は頁が読む決め事と同じファイル");
  const { root, input, page } = await gatePage(t, "production-deploy");
  await atomicWrite(join(root, "platform.config.json"), `${JSON.stringify({ schemaVersion: 1, note: "合成" })}\n`);
  const withPlatform = await buildDecisionPage(root, input, DEPS);
  assert.deepEqual(page.files.map((file) => file.path), ["docs/product/runbooks/運用手順.md", "work/evidence/deploy-plan.md"]);
  assert.deepEqual(withPlatform.files.map((file) => file.path), ["docs/product/runbooks/運用手順.md", "platform.config.json", "work/evidence/deploy-plan.md"]);
  assert.notEqual(withPlatform.version, page.version);
  await atomicWrite(join(root, "docs/product/runbooks/運用手順.md"), `${await readFile(join(root, "docs/product/runbooks/運用手順.md"), "utf8")}\n追記\n`);
  assert.notEqual((await buildDecisionPage(root, input, DEPS)).version, withPlatform.version, "運用手順書を変えると版が変わる");
  // 無ければ入れない（頁は「読めない」を事実に書いて作る）。
  const bare = await fixture(t, "production-deploy");
  await atomicWrite(join(bare, "work/evidence/deploy-plan.md"), "# 計画\n");
  const bareInput = { session: SESSION, gate: "production-deploy", artifact: ["work/evidence/deploy-plan.md"] };
  assert.deepEqual((await buildDecisionPage(bare, bareInput, DEPS)).files.map((file) => file.path), ["work/evidence/deploy-plan.md"]);
});

test("本番への反映: 頁の gitHead は頁を作った時の HEAD で、読めない時は null。ほかの関門は null", async (t) => {
  const { root, input, page } = await gatePage(t, "production-deploy");
  assert.equal(page.gitHead, "a".repeat(40));
  for (const state of [{ git: "missing" }, { git: "available", repository: false }, { ...GIT_STATE, hasCommits: false, head: null, headShort: null }]) {
    assert.equal((await buildDecisionPage(root, input, { ...DEPS, readGitState: () => state })).gitHead, null, JSON.stringify(state));
  }
  assert.equal((await buildDecisionPage(root, input, { ...DEPS, readGitState: () => { throw new Error("git が壊れている"); } })).gitHead, null);
  assert.equal((await buildDecisionPage(root, input, { ...DEPS, readGitState: () => ({ ...GIT_STATE, head: "c".repeat(64) }) })).gitHead, "c".repeat(64), "sha256 の repo");
  for (const gate of DECISION_GATES.filter((name) => name !== "production-deploy")) assert.equal((await gatePage(t, gate)).page.gitHead, null, gate);
});

test("本番への反映: 見せる物の指定（.json）に gitHead を残し、readLatestDecisionSpec が返す。形の違う gitHead の指定は読み飛ばす", async (t) => {
  const { root, input } = await gatePage(t, "production-deploy");
  const written = await writeDecisionPage(root, input, { ...DEPS, now: "2026-12-08T01:00:00Z" });
  const spec = JSON.parse(await readFile(join(root, written.specPath), "utf8"));
  assert.equal(spec.gitHead, "a".repeat(40));
  assert.equal((await readLatestDecisionSpec(root, SESSION, "production-deploy")).gitHead, "a".repeat(40));
  const nullHead = await writeDecisionPage(root, input, { ...DEPS, readGitState: () => ({ git: "missing" }), now: "2026-12-08T02:00:00Z" });
  assert.equal(nullHead.spec.gitHead, null, "読めない時は null を残す（欄は残す）");
  // 版が同じなので指定は同じファイル。そこを形の違う gitHead に書き換えると読み飛ばす（ほかに指定が無いので null）。
  const bad = { ...nullHead.spec, gitHead: "xyz", createdAt: "2026-12-08T03:00:00Z" };
  await atomicWrite(join(root, written.specPath), `${JSON.stringify(bad)}\n`);
  assert.equal(await readLatestDecisionSpec(root, SESSION, "production-deploy"), null, "同じ名前の指定が形違いなら読まない");
});
