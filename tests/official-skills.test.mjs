import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildLedger, checkLedger, ledgerProblems, officialSkillsCommand, recheckPatches, RECHECK_LABELS } from "../tools/lib/official-skills.mjs";

const repository = fileURLToPath(new URL("..", import.meta.url));
const fixtures = join(repository, "tests/fixtures/official-skills");
const readFixture = async (name) => JSON.parse(await readFile(join(fixtures, name), "utf8"));
const NOTE = { text: "手で持つ行（出所の無い事実）", source: "https://example.invalid/pr/1", checkedAt: "2026-12-01" };
const SIGNATURES = ["Treat the legacy `database` resource key in app configs as retired"];

async function scratch(t) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, "harness-official-skills-"));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); await rm(root, { recursive: true, force: true }); });
  return root;
}
async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
}
// CLI の root は tools/ の親なので、一時フォルダーに tools/ を写し、台帳の入力に要る物だけを置く。
async function cliProject(t, { workloads, vendor = ["databricks-alpha", "databricks-delta"] }) {
  const root = await scratch(t);
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await put(root, "harness/workloads.json", { schemaVersion: 1, workloads });
  for (const name of vendor) await put(root, `vendor/databricks-skills/${name}/SKILL.md`, `---\nname: ${name}\n---\n`);
  return root;
}
function harness(root, args) {
  return spawnSync(process.execPath, [join(root, "tools/harness.mjs"), ...args], { cwd: root, encoding: "utf8", shell: false, timeout: 60_000 });
}
const fixtureWorkloads = [
  { id: "w-one", skills: ["databricks-alpha"] },
  { id: "w-two", skills: ["databricks-beta", "databricks-alpha"] },
];

test("台帳 AC-3: fixture の manifest と cli-compat から、channel・同梱の有無・使う workload・2 つの差の一覧・出所を持つ台帳を作り、notes を残す", async () => {
  const ledger = buildLedger({
    manifest: await readFixture("manifest.json"), cliCompat: await readFixture("cli-compat.json"),
    release: "v0.2.61", cliRelease: "v1.30.0", checkedAt: "2026-12-05",
    vendorSkillNames: ["databricks-delta", "databricks-alpha"], workloads: { workloads: fixtureWorkloads }, previous: { notes: [NOTE] },
  });
  assert.equal(ledger.schemaVersion, 1);
  assert.equal(ledger.generatedBy, "node tools/harness.mjs official-skills ledger");
  assert.equal(ledger.checkedAt, "2026-12-05");
  assert.equal(ledger.skillsRelease, "v0.2.61");
  assert.deepEqual(ledger.sources, {
    manifest: "https://github.com/databricks/databricks-agent-skills/blob/v0.2.61/manifest.json",
    cliCompat: "https://github.com/databricks/cli/blob/v1.30.0/internal/build/cli-compat.json",
  });
  // 版の降順（文字列の順なら 1.9.0 が先に来る）。行の中身はそのまま。
  assert.deepEqual(ledger.cliCompat, [
    { cli: "1.30.0", appkit: "0.2.0", skills: "0.2.0", use_latest: true, auto_install: true },
    { cli: "1.9.0", appkit: "0.1.0", skills: "0.1.0" },
  ]);
  assert.deepEqual(ledger.skills, [
    { name: "databricks-alpha", channel: "stable", version: "0.1.0", bundled: true, workloads: ["w-one", "w-two"] },
    { name: "databricks-beta", channel: "stable", version: "0.2.0", bundled: false, workloads: ["w-two"] },
    { name: "databricks-gamma", channel: "experimental", version: "0.0.1", bundled: false, workloads: [] },
  ]);
  assert.deepEqual(ledger.bundledNotUpstream, ["databricks-delta"]);
  assert.deepEqual(ledger.upstreamNotBundled, ["databricks-beta", "databricks-gamma"]);
  assert.deepEqual(ledger.notes, [NOTE]);
  // 前の台帳が無ければ notes は空。
  assert.deepEqual(buildLedger({ manifest: await readFixture("manifest.json"), cliCompat: await readFixture("cli-compat.json"), release: "v0.2.61", cliRelease: "v1.30.0", checkedAt: "2026-12-05", vendorSkillNames: [], workloads: [] }).notes, []);
  // 入力の形が違えば止める（黙って空の台帳を作らない）。
  assert.throws(() => buildLedger({ manifest: { skills: { x: { repo_dir: "other", version: "1" } } }, cliCompat: {}, release: "v0.2.61", cliRelease: "v1.30.0", checkedAt: "2026-12-05", vendorSkillNames: [], workloads: [] }), /repo_dir/);
  assert.throws(() => buildLedger({ manifest: { skills: {} }, cliCompat: {}, release: "0.2.61", cliRelease: "v1.30.0", checkedAt: "2026-12-05", vendorSkillNames: [], workloads: [] }), /--release/);
  assert.throws(() => buildLedger({ manifest: { skills: {} }, cliCompat: {}, release: "v0.2.61", cliRelease: "v1.30.0", checkedAt: "2026-02-30", vendorSkillNames: [], workloads: [] }), /--checked-at/);
});

test("台帳 AC-3: 検査は workloads が experimental の skill を引くと誤り、古さと同梱だけの skill は警告だけ、形が違えば誤り", async () => {
  const ledger = buildLedger({
    manifest: await readFixture("manifest.json"), cliCompat: await readFixture("cli-compat.json"),
    release: "v0.2.61", cliRelease: "v1.30.0", checkedAt: "2026-12-05",
    vendorSkillNames: ["databricks-alpha", "databricks-delta"], workloads: fixtureWorkloads, previous: { notes: [NOTE] },
  });
  const fine = checkLedger(ledger, { workloads: fixtureWorkloads }, { today: "2026-12-06" });
  assert.deepEqual(fine.errors, []);
  assert.equal(fine.warnings.length, 1);
  assert.match(fine.warnings[0], /同梱にあって上流（v0\.2\.61）に無い skill: databricks-delta/);
  const experimental = checkLedger(ledger, { workloads: [...fixtureWorkloads, { id: "w-bad", skills: ["databricks-gamma"] }] }, { today: "2026-12-06" });
  assert.equal(experimental.errors.length, 1);
  assert.match(experimental.errors[0], /workload w-bad が experimental の公式 skill databricks-gamma を引いている/);
  const stale = checkLedger(ledger, { workloads: fixtureWorkloads }, { today: "2027-01-20" });
  assert.deepEqual(stale.errors, []);
  assert.ok(stale.warnings.some((item) => /2026-12-05 から 46 日/.test(item)), stale.warnings.join("\n"));
  assert.ok(!checkLedger(ledger, { workloads: fixtureWorkloads }, { today: "2027-01-19" }).warnings.some((item) => /日たっている/.test(item)), "45 日ちょうどは古くない");
  assert.match(checkLedger(null, { workloads: [] }).errors[0], /形が違う/);
  assert.ok(checkLedger({ ...ledger, skills: "x" }, { workloads: [] }).errors.some((item) => /skills が配列ではない/.test(item)));
  assert.ok(checkLedger({ ...ledger, notes: [{ text: "出所の無い行" }] }, { workloads: [] }).errors.some((item) => /notes の各行/.test(item)));
});

test("台帳 AC-3: コマンドで --write した台帳に手で足した notes が、作り直しても残る。experimental を引くと --check と harness check の検査が失敗する", async (t) => {
  const root = await cliProject(t, { workloads: fixtureWorkloads });
  const args = ["official-skills", "ledger", "--manifest", join(fixtures, "manifest.json"), "--cli-compat", join(fixtures, "cli-compat.json"), "--release", "v0.2.61", "--cli-release", "v1.30.0", "--checked-at", "2026-12-05"];
  const printed = harness(root, args);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(JSON.parse(printed.stdout).skills.length, 3);
  assert.equal(existsSync(join(root, "harness/databricks-official-skills.json")), false, "--write が無ければ書かない");
  const written = harness(root, [...args, "--write"]);
  assert.equal(written.status, 0, written.stderr);
  const path = join(root, "harness/databricks-official-skills.json");
  const first = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(first.notes, []);
  await writeFile(path, `${JSON.stringify({ ...first, notes: [NOTE] }, null, 2)}\n`);
  assert.equal(harness(root, [...args, "--write"]).status, 0);
  const second = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(second.notes, [NOTE]);
  assert.deepEqual({ ...second, notes: [] }, first, "notes のほかは作り直しても同じ");

  const report = harness(root, ["official-skills", "ledger", "--check"]);
  assert.equal(report.status, 0, report.stdout + report.stderr);
  assert.match(report.stdout, /skill 3 個（stable 2・experimental 1）/);
  assert.match(report.stdout, /警告: 同梱にあって上流（v0\.2\.61）に無い skill: databricks-delta/);
  assert.match(report.stdout, /台帳の検査: 誤りなし/);
  assert.deepEqual(await ledgerProblems(root), []);

  await put(root, "harness/workloads.json", { schemaVersion: 1, workloads: [...fixtureWorkloads, { id: "w-bad", skills: ["databricks-gamma"] }] });
  const failed = harness(root, ["official-skills", "ledger", "--check"]);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /誤り: workload w-bad が experimental の公式 skill databricks-gamma を引いている/);
  assert.equal((await ledgerProblems(root)).length, 1);
  await writeFile(path, "{ 読めない");
  assert.match((await ledgerProblems(root))[0], /公式 skill の台帳の JSON を読めません/);
  assert.equal(harness(root, ["official-skills", "ledger", "--check"]).status, 1);
  await rm(path);
  assert.match((await ledgerProblems(root))[0], /公式 skill の台帳を読めません/);
  assert.equal(harness(root, ["official-skills", "ledger", "--bogus"]).status, 1, "知らない引数は止める");
});

const patches = {
  schemaVersion: 1, upstreamVersion: "0.2.10",
  files: [
    { path: "databricks-alpha/SKILL.md", checkedAt: "2026-12-05", checkedUpstreamVersion: "0.2.61", signatures: SIGNATURES, edits: [] },
    { path: "databricks-beta/SKILL.md", checkedAt: "2026-12-05", checkedUpstreamVersion: "0.2.61", signatures: SIGNATURES, edits: [] },
    { path: "databricks-missing/SKILL.md", checkedAt: "2026-12-05", checkedUpstreamVersion: "0.2.61", signatures: SIGNATURES, edits: [] },
  ],
};

test("再検査 AC-4: 目印がある公式の skill は「まだ要る」、無いものは「直っている」、ファイルが無いものは「ファイルが無い」", async () => {
  const report = await recheckPatches({ patches, skillsDir: join(fixtures, "skills") });
  assert.equal(report.found, true);
  assert.deepEqual(report.results.map((item) => [item.path, item.status, item.label]), [
    ["databricks-alpha/SKILL.md", "still-needed", RECHECK_LABELS["still-needed"]],
    ["databricks-beta/SKILL.md", "fixed", RECHECK_LABELS.fixed],
    ["databricks-missing/SKILL.md", "missing-file", RECHECK_LABELS["missing-file"]],
  ]);
  // 折り返しの違い（fixture では行をまたぐ）でも目印として見つける。
  assert.deepEqual(report.results[0].matched, SIGNATURES);
  assert.match(RECHECK_LABELS["still-needed"], /^まだ要る/);
  assert.match(RECHECK_LABELS.fixed, /^直っている/);
  assert.equal(RECHECK_LABELS["missing-file"], "ファイルが無い");
  const empty = await recheckPatches({ patches: { files: [{ path: "databricks-alpha/SKILL.md", signatures: [] }] }, skillsDir: join(fixtures, "skills") });
  assert.equal(empty.results[0].status, "no-signatures");
  await assert.rejects(recheckPatches({ patches: { files: [{ path: "../escape/SKILL.md", signatures: SIGNATURES }] }, skillsDir: join(fixtures, "skills") }), /外/);
});

test("再検査 AC-4: コマンドは 3 つの結果を示して終了コード 0。フォルダーが無くても 0。既定の置き場は home の .databricks/aitools/skills", async (t) => {
  const root = await cliProject(t, { workloads: fixtureWorkloads });
  await put(root, "harness/vendor-patches.json", patches);
  const run = harness(root, ["official-skills", "recheck", "--skills-dir", join(fixtures, "skills")]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /- databricks-alpha\/SKILL\.md: まだ要る/);
  assert.match(run.stdout, /- databricks-beta\/SKILL\.md: 直っている（外す候補）/);
  assert.match(run.stdout, /- databricks-missing\/SKILL\.md: ファイルが無い/);
  const json = harness(root, ["official-skills", "recheck", "--skills-dir", join(fixtures, "skills"), "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).results.map((item) => item.status), ["still-needed", "fixed", "missing-file"]);
  const absent = harness(root, ["official-skills", "recheck", "--skills-dir", join(root, "no-such-folder")]);
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /公式の skill のフォルダーが無い/);
  // 既定の置き場（利用者の本物の home は使わず、一時フォルダーを home にする）。
  const home = join(root, "home");
  await cp(join(fixtures, "skills"), join(home, ".databricks/aitools/skills"), { recursive: true });
  await put(home, ".databricks/aitools/skills/.state.json", { release: "v0.2.61", skills: {} });
  const result = await officialSkillsCommand(root, "recheck", { _: [], json: true }, { home });
  assert.equal(result.exitCode, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.skillsDir, join(home, ".databricks", "aitools", "skills"));
  assert.equal(report.release, "v0.2.61");
  assert.deepEqual(report.results.map((item) => item.status), ["still-needed", "fixed", "missing-file"]);
});

test("リポジトリの台帳 AC-5: 上流 v0.2.61 と CLI v1.30.0 から作った台帳が検査に通り、同梱 29 個のうち databricks-agent-bricks だけが上流に無い。Lakebase の上書きに確かめた日・版・目印がある", async () => {
  const ledger = JSON.parse(await readFile(join(repository, "harness/databricks-official-skills.json"), "utf8"));
  const workloads = JSON.parse(await readFile(join(repository, "harness/workloads.json"), "utf8"));
  assert.deepEqual(checkLedger(ledger, workloads).errors, []);
  assert.deepEqual(await ledgerProblems(repository), []);
  assert.equal(ledger.skillsRelease, "v0.2.61");
  assert.equal(ledger.sources.manifest, "https://github.com/databricks/databricks-agent-skills/blob/v0.2.61/manifest.json");
  assert.equal(ledger.sources.cliCompat, "https://github.com/databricks/cli/blob/v1.30.0/internal/build/cli-compat.json");
  assert.equal(ledger.cliCompat[0].cli, "1.30.0");
  assert.equal(ledger.cliCompat[0].auto_install, true);
  const vendor = (await readdir(join(repository, "vendor/databricks-skills"), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  assert.equal(vendor.length, 29);
  assert.deepEqual(ledger.bundledNotUpstream, ["databricks-agent-bricks"]);
  assert.equal(ledger.skills.filter((skill) => skill.bundled).length, 28);
  assert.deepEqual(ledger.skills.filter((skill) => skill.bundled).map((skill) => skill.name).sort(), vendor.filter((name) => name !== "databricks-agent-bricks").sort());
  assert.ok(ledger.notes.some((note) => /1\.29\.0/.test(note.text) && note.checkedAt === "2026-12-05"), "手で持つ notes の行");
  const vendorPatches = JSON.parse(await readFile(join(repository, "harness/vendor-patches.json"), "utf8"));
  assert.ok(vendorPatches.files.length > 0);
  for (const file of vendorPatches.files) {
    assert.equal(file.checkedAt, "2026-12-05", file.path);
    assert.equal(file.checkedUpstreamVersion, "0.2.61", file.path);
    assert.ok(Object.hasOwn(file, "upstreamIssue"), file.path);
    assert.ok(Array.isArray(file.signatures) && file.signatures.length >= 2 && file.signatures.every((item) => typeof item === "string" && item.trim()), file.path);
  }
});
