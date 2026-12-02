import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import { createRelease, normalizeManagedText, registerBaseline, planUpdate, applyUpdate, OWNED_FILES } from "../tools/lib/distribution.mjs";
import { exists, readJson, sha256, writeJson } from "../tools/lib/shared.mjs";
import { isHarnessSource } from "../tools/lib/project-presence.mjs";
import { fileURLToPath } from "node:url";

async function fixture(t, files = {}) {
  const temporaryBase = await realpath(tmpdir());
  const root = await mkdtemp(join(temporaryBase, "harness-distribution-test-"));
  t.mock.method(console, "log", () => {});
  t.after(async () => {
    assert.ok(root.startsWith(`${temporaryBase}${sep}`));
    await rm(root, { recursive: true, force: true });
  });
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), value);
  }
  return root;
}

async function sourceFixture(t) {
  return fixture(t, {
    "harness.config.json": JSON.stringify({ harnessVersion: "1.0.0" }),
    "AGENTS.md": "Harness instructions v1.\n",
    "tools/harness.mjs": "// Harness tool v1\n",
    "docs/harness/design/ARCHITECTURE.md": "Harness design.\n",
    "docs/product/requirements/private.md": "Product-owned requirements.\n",
    "work/sessions/private.md": "Product-owned session.\n",
    ".harness/local.json": "Local connection configuration.\n",
    "apps/customer-app.ts": "Product-owned app.\n",
    "package.json": "Product-owned dependencies.\n",
    "README.md": "Product-owned readme.\n",
  });
}

async function releaseAt(root, version) {
  await writeJson(join(root, "harness.config.json"), { harnessVersion: version });
  return createRelease(root, { version });
}

async function installedFixture(t) {
  const source = await sourceFixture(t);
  const first = await createRelease(source);
  const target = await fixture(t, { "docs/product/keep.md": "Keep product document.\n", ".harness/local.json": "Keep local connection.\n", "apps/keep.ts": "Keep app code.\n" });
  const plan = await planUpdate(target, { source: join(source, first.path) });
  await applyUpdate(target, { plan: plan.path, yes: true });
  return { source, first, target };
}

test("release owns only harness assets, hashes payload bytes and leaves product/local files out", async (t) => {
  const root = await sourceFixture(t);
  const release = await createRelease(root);
  const paths = release.manifest.managedFiles.map((item) => item.path);
  assert.ok(paths.includes("tools/harness.mjs"));
  assert.ok(paths.includes("docs/harness/design/ARCHITECTURE.md"));
  for (const path of paths) assert.ok(!path.startsWith("docs/product/") && !path.startsWith("work/") && !path.startsWith("apps/") && !path.startsWith(".harness/") && !["README.md", "package.json"].includes(path));
  for (const entry of release.manifest.managedFiles) assert.equal(sha256(await readFile(join(root, release.path, "files", entry.path))), entry.sha256);
  await assert.rejects(createRelease(root), /immutable/);
});

test("Japanese provider entry instructions reach installed projects and preserve edited project instructions", async (t) => {
  const repository = fileURLToPath(new URL("..", import.meta.url));
  const entries = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"];
  const source = await sourceFixture(t);
  for (const path of entries) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), "Previous instructions\n");
  }
  const first = await createRelease(source);
  const target = await fixture(t, { "apps/keep.ts": "keep product code" });
  const conflictTarget = await fixture(t);
  for (const root of [target, conflictTarget]) {
    const plan = await planUpdate(root, { source: join(source, first.path) });
    await applyUpdate(root, { plan: plan.path, yes: true });
  }
  await writeFile(join(conflictTarget, "CLAUDE.md"), "Project-specific instructions\n");
  for (const path of entries) {
    const text = (await readFile(join(repository, path), "utf8")).replace(/\r\n/g, "\n");
    assert.match(text, /回答・進捗報告・質問・レビュー・人向け文書は日本語/);
    await writeFile(join(source, path), text);
  }
  const next = await releaseAt(source, "1.0.1"); // Synthetic releases, not a real harness stamp.
  const plan = await planUpdate(target, { source: join(source, next.path) });
  await applyUpdate(target, { plan: plan.path, yes: true });
  for (const path of entries) assert.equal(await readFile(join(target, path), "utf8"), await readFile(join(source, path), "utf8"));
  assert.equal(await readFile(join(target, "apps/keep.ts"), "utf8"), "keep product code");
  const conflict = await planUpdate(conflictTarget, { source: join(source, next.path) });
  await assert.rejects(applyUpdate(conflictTarget, { plan: conflict.path, yes: true }));
  assert.equal(await readFile(join(conflictTarget, "CLAUDE.md"), "utf8"), "Project-specific instructions\n");
  assert.equal(await readFile(join(conflictTarget, "AGENTS.md"), "utf8"), "Previous instructions\n");
});

test("release rejects mismatched versions and escaping outputs", async (t) => {
  const root = await sourceFixture(t);
  await assert.rejects(createRelease(root, { version: "2.0.0" }), /must match/);
  await assert.rejects(createRelease(root, { output: ".harness/releases/../../escaped" }), /Invalid/);
});

test("lifecycle tests are explicitly distributed without owning unrelated product tests", async (t) => {
  const {source,target}=await installedFixture(t);
  for(const [path,value] of Object.entries({
    'tests/project-index.test.mjs':'// harness test\n',
    'tests/fixtures/project-policy.mjs':'// harness fixture\n',
    'tests/customer.test.mjs':'// product test\n',
    'tests/fixtures/customer.json':'{"product":true}\n'
  })) { await mkdir(dirname(join(source,path)),{recursive:true});await writeFile(join(source,path),value); }
  const next=await releaseAt(source,'1.1.0'),paths=next.manifest.managedFiles.map(f=>f.path);
  assert.ok(paths.includes('tests/project-index.test.mjs'));
  assert.ok(paths.includes('tests/fixtures/project-policy.mjs'));
  assert.ok(!paths.includes('tests/customer.test.mjs'));
  assert.ok(!paths.includes('tests/fixtures/customer.json'));
  await mkdir(join(target,'tests'),{recursive:true});
  await writeFile(join(target,'tests/project-index.test.mjs'),'existing customer test at colliding path');
  const before=await readFile(join(target,'AGENTS.md'));
  const plan=await planUpdate(target,{source:join(source,next.path)});
  assert.equal(plan.canApply,false);assert.ok(plan.conflicts.some(c=>c.path==='tests/project-index.test.mjs'));
  await assert.rejects(applyUpdate(target,{plan:plan.path,yes:true}),/conflict/i);
  assert.deepEqual(await readFile(join(target,'AGENTS.md')),before);
  assert.equal(await readFile(join(target,'tests/project-index.test.mjs'),'utf8'),'existing customer test at colliding path');
});

test("normalization requires explicit yes, includes provider text and preserves product files and original baseline bytes", async (t) => {
  const files = {
    ".gitattributes": "* text=auto eol=lf\r\n",
    ".editorconfig": "root = true\r\n",
    "AGENTS.md": "Downstream policy customization.\r\n",
    ".claude/skills/example/SKILL.md": "Generated provider skill.\r\n",
    ".github/skills/example/SKILL.md": "Generated provider skill.\r\n",
    "scripts/setup.ps1": "Write-Host 'Japanese: 日本語'\r\n",
    "docs/harness/with-bom.md": "\uFEFFText with UTF-8 BOM.\r\n",
    "docs/product/keep.md": "Product-owned content.\r\n",
    "README.md": "Product-owned readme.\r\n",
    "harness/base-release.json": "{\r\n  \"original\": true\r\n}\r\n",
    ".harness/installed-release.json": "{\r\n  \"original\": true\r\n}\r\n",
  };
  const root = await fixture(t, files);
  await assert.rejects(normalizeManagedText(root), /--yes/);
  await assert.rejects(normalizeManagedText(root, { yes: "true" }), /--yes/);
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), files["AGENTS.md"]);
  const normalized = await normalizeManagedText(root, { yes: true });
  assert.equal(normalized.baselineChanged, false);
  assert.equal(normalized.humanReviewRequired, true);
  const unchanged = new Set(["docs/product/keep.md", "README.md", "harness/base-release.json", ".harness/installed-release.json"]);
  assert.deepEqual(normalized.changedFiles, Object.keys(files).filter((path) => !unchanged.has(path)).sort());
  for (const [path, content] of Object.entries(files)) assert.equal(await readFile(join(root, path), "utf8"), unchanged.has(path) ? content : content.replaceAll("\r\n", "\n"), path);
  assert.deepEqual((await normalizeManagedText(root, { yes: true })).changedFiles, []);
});

test("release refuses CRLF text until normalization, but binary extensions, NUL and invalid UTF-8 remain byte-identical", async (t) => {
  const root = await sourceFixture(t);
  const binary = {
    "tools/extension.bin": Buffer.from("ASCII bytes\r\n"),
    "tools/image.PNG": Buffer.from("ASCII image fixture\r\n"),
    "tools/with-nul.md": Buffer.from([0x41, 0x00, 0x0d, 0x0a]),
    "tools/invalid-utf8.mjs": Buffer.from([0xff, 0xc3, 0x28, 0x0d, 0x0a]),
  };
  for (const [path, bytes] of Object.entries(binary)) await writeFile(join(root, path), bytes);
  await writeFile(join(root, "AGENTS.md"), "Harness instructions v1.\r\n");
  await assert.rejects(createRelease(root), /CRLF.*AGENTS\.md.*release normalize --yes/);
  assert.equal(await exists(join(root, ".harness/releases/1.0.0")), false);
  await normalizeManagedText(root, { yes: true });
  const release = await createRelease(root);
  const agents = release.manifest.managedFiles.find((item) => item.path === "AGENTS.md");
  assert.equal(agents.sha256, sha256("Harness instructions v1.\n"));
  for (const [path, bytes] of Object.entries(binary)) {
    assert.deepEqual(await readFile(join(root, path)), bytes, path);
    assert.deepEqual(await readFile(join(root, release.path, "files", path)), bytes, path);
  }
});

test("normalization rejects managed junctions before writing any text", async (t) => {
  const root = await fixture(t, { "AGENTS.md": "Do not change before all paths pass.\r\n" });
  const outside = await fixture(t, { "external.md": "External bytes.\r\n" });
  try { await symlink(outside, join(root, "tools"), process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) { t.skip("This host does not permit directory links."); return; } throw error; }
  await assert.rejects(normalizeManagedText(root, { yes: true }), /Symlink/);
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), "Do not change before all paths pass.\r\n");
  assert.equal(await readFile(join(outside, "external.md"), "utf8"), "External bytes.\r\n");
});

test("a dry-run plan makes no managed changes and application needs explicit yes", async (t) => {
  const source = await sourceFixture(t), release = await createRelease(source), target = await fixture(t);
  const plan = await planUpdate(target, { source: join(source, release.path) });
  assert.equal(plan.dryRun, true);
  assert.equal(await exists(join(target, "AGENTS.md")), false);
  await assert.rejects(applyUpdate(target, { plan: plan.path }), /--yes/);
  await assert.rejects(applyUpdate(target, { plan: plan.path, yes: "true" }), /--yes/);
  const result = await applyUpdate(target, { plan: plan.path, yes: true });
  assert.equal(result.status, "applied");
  assert.ok(await exists(join(target, ".harness/installed-release.json")));
});

test("matching first-template bytes are adopted while unmatched existing files conflict", async (t) => {
  const source = await sourceFixture(t), release = await createRelease(source);
  const target = await fixture(t, { "AGENTS.md": "Harness instructions v1.\n" });
  const plan = await planUpdate(target, { source: join(source, release.path) });
  assert.equal(plan.contract.operations.find((item) => item.path === "AGENTS.md").action, "adopt");
  const other = await fixture(t, { "AGENTS.md": "Custom downstream instructions.\n" });
  const conflict = await planUpdate(other, { source: join(source, release.path) });
  assert.equal(conflict.canApply, false);
  await assert.rejects(applyUpdate(other, { plan: conflict.path, yes: true }), /conflicts/);
  assert.equal(await readFile(join(other, "AGENTS.md"), "utf8"), "Custom downstream instructions.\n");
});

test("upgrade preserves excluded files and backs up every replaced or deleted file", async (t) => {
  const { source, target } = await installedFixture(t);
  await writeFile(join(source, "AGENTS.md"), "Harness instructions v2.\n");
  await unlink(join(source, "tools/harness.mjs"));
  const release = await releaseAt(source, "1.1.0");
  const plan = await planUpdate(target, { source: join(source, release.path) });
  const result = await applyUpdate(target, { plan: plan.path, yes: true });
  assert.equal(await readFile(join(target, "AGENTS.md"), "utf8"), "Harness instructions v2.\n");
  assert.equal(await readFile(join(target, result.backupPath, "files/AGENTS.md"), "utf8"), "Harness instructions v1.\n");
  assert.equal(await readFile(join(target, result.backupPath, "files/tools/harness.mjs"), "utf8"), "// Harness tool v1\n");
  assert.equal(await exists(join(target, "tools/harness.mjs")), false);
  assert.deepEqual(result.deletedFiles, ["tools/harness.mjs"]);
  assert.equal(await readFile(join(target, "docs/product/keep.md"), "utf8"), "Keep product document.\n");
  assert.equal(await readFile(join(target, ".harness/local.json"), "utf8"), "Keep local connection.\n");
  assert.equal(await readFile(join(target, "apps/keep.ts"), "utf8"), "Keep app code.\n");
  assert.equal((await readJson(join(target, result.backupPath, "recovery.json"))).status, "applied");
});

test("downstream modified and deleted files are conflicts, never silently overwritten", async (t) => {
  const { source, target } = await installedFixture(t);
  await writeFile(join(target, "AGENTS.md"), "Local policy extension.\n");
  await unlink(join(target, "tools/harness.mjs"));
  const release = await releaseAt(source, "1.1.0");
  const plan = await planUpdate(target, { source: join(source, release.path) });
  assert.equal(plan.conflicts.length, 2);
  await assert.rejects(applyUpdate(target, { plan: plan.path, yes: true }), /conflicts/);
  assert.equal(await readFile(join(target, "AGENTS.md"), "utf8"), "Local policy extension.\n");
});

test("edits after planning invalidate application before managed writes", async (t) => {
  const { source, target } = await installedFixture(t);
  await writeFile(join(source, "AGENTS.md"), "Incoming.\n");
  const release = await releaseAt(source, "1.1.0");
  const plan = await planUpdate(target, { source: join(source, release.path) });
  await writeFile(join(target, "tools/harness.mjs"), "Concurrent local change.\n");
  await assert.rejects(applyUpdate(target, { plan: plan.path, yes: true }), /changed since planning/);
  assert.equal(await readFile(join(target, "AGENTS.md"), "utf8"), "Harness instructions v1.\n");
});

test("source payload tampering after planning is rejected", async (t) => {
  const { source, target } = await installedFixture(t), release = await releaseAt(source, "1.1.0");
  const plan = await planUpdate(target, { source: join(source, release.path) });
  await writeFile(join(source, release.path, "files/AGENTS.md"), "Tampered payload.\n");
  await assert.rejects(applyUpdate(target, { plan: plan.path, yes: true }), /hash mismatch/);
});

test("malicious manifests cannot own product, local config, case collisions or escaping paths", async (t) => {
  for (const path of ["docs/product/private.md", ".harness/local.json", "../escape.md", "tools/../../escape.md", "tools\\escape.mjs", "tools/.env", "tools/CON.txt"]) {
    const source = await sourceFixture(t), release = await createRelease(source), target = await fixture(t);
    const manifest = structuredClone(release.manifest);
    manifest.managedFiles[0].path = path;
    await writeJson(join(source, release.manifestPath), manifest);
    await assert.rejects(planUpdate(target, { source: join(source, release.path) }), /excluded|Invalid/);
  }
});

test("same-version mutation and downgrade are rejected", async (t) => {
  const { source, target, first } = await installedFixture(t);
  await writeFile(join(source, "AGENTS.md"), "Same version changed.\n");
  const repacked = await createRelease(source, { output: ".harness/releases/repacked" });
  await assert.rejects(planUpdate(target, { source: join(source, repacked.path) }), /same release version/);
  const next = await releaseAt(source, "1.1.0");
  const plan = await planUpdate(target, { source: join(source, next.path) });
  await applyUpdate(target, { plan: plan.path, yes: true });
  await assert.rejects(planUpdate(target, { source: join(source, first.path) }), /downgrade/);
});

test("update plan edits and wrong target repository are rejected", async (t) => {
  const { source, target } = await installedFixture(t), release = await releaseAt(source, "1.1.0");
  const plan = await planUpdate(target, { source: join(source, release.path) });
  const persisted = await readJson(join(target, plan.path));
  persisted.contract.operations[0].action = "delete";
  await writeJson(join(target, plan.path), persisted);
  await assert.rejects(applyUpdate(target, { plan: plan.path, yes: true }), /hash is invalid/);
  persisted.planHash = sha256(JSON.stringify(persisted.contract));
  const other = await fixture(t);
  await writeJson(join(other, ".harness/updates/copied.json"), persisted);
  await assert.rejects(applyUpdate(other, { plan: ".harness/updates/copied.json", yes: true }), /different target/);
});

test("managed symlinks and junctions are rejected in release and destination", async (t) => {
  const source = await sourceFixture(t), outside = await fixture(t, { "payload.mjs": "External payload.\n" });
  try { await symlink(join(outside, "payload.mjs"), join(source, "tools/link.mjs"), "file"); }
  catch (error) { if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) { t.skip("This host does not permit test symlinks."); return; } throw error; }
  await assert.rejects(createRelease(source), /Symlink/);
  await unlink(join(source, "tools/link.mjs"));
  const release = await createRelease(source), target = await fixture(t);
  await symlink(join(source, "tools"), join(target, "tools"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(planUpdate(target, { source: join(source, release.path) }), /Symlink/);
});

test("directory junctions are rejected even on Windows without file-symlink privilege", async (t) => {
  const source = await sourceFixture(t), outside = await fixture(t, { "payload.mjs": "External payload.\n" });
  const link = join(source, "tools", "linked-directory");
  try { await symlink(outside, link, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (["EPERM", "EACCES", "ENOSYS"].includes(error.code)) { t.skip("This host does not permit directory links."); return; } throw error; }
  await assert.rejects(createRelease(source), /Symlink/);
  const cleanSource = await sourceFixture(t), release = await createRelease(cleanSource), target = await fixture(t);
  await symlink(outside, join(target, "tools"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(planUpdate(target, { source: join(cleanSource, release.path) }), /Symlink/);
});

test("new upstream files do not overwrite untracked downstream additions", async (t) => {
  const { source, target } = await installedFixture(t);
  await writeFile(join(source, "tools/new-tool.mjs"), "Upstream addition.\n");
  await writeFile(join(target, "tools/new-tool.mjs"), "Local unrelated tool.\n");
  const release = await releaseAt(source, "1.1.0"), plan = await planUpdate(target, { source: join(source, release.path) });
  assert.equal(plan.conflicts[0].path, "tools/new-tool.mjs");
  await assert.rejects(applyUpdate(target, { plan: plan.path, yes: true }), /conflicts/);
});

test("installed baseline changes invalidate a previously reviewed plan", async (t) => {
  const { source, target } = await installedFixture(t), release = await releaseAt(source, "1.1.0");
  const plan = await planUpdate(target, { source: join(source, release.path) });
  const baseline = await readJson(join(target, ".harness/installed-release.json"));
  baseline.installedAt = "2026-09-04T00:00:00Z";
  await writeJson(join(target, ".harness/installed-release.json"), baseline);
  await assert.rejects(applyUpdate(target, { plan: plan.path, yes: true }), /baseline changed/);
});

test("case-colliding payload paths are rejected on every operating system", async (t) => {
  const source = await sourceFixture(t), release = await createRelease(source), target = await fixture(t);
  const manifest = structuredClone(release.manifest);
  manifest.managedFiles.push({ ...manifest.managedFiles.find((item) => item.path === "tools/harness.mjs"), path: "tools/HARNESS.mjs" });
  await writeJson(join(source, release.manifestPath), manifest);
  await assert.rejects(planUpdate(target, { source: join(source, release.path) }), /case-colliding/);
});

test("release/apply keeps provider rules, the complete harness guide and harness test files together", async (t) => {
  const source = await sourceFixture(t), target = await fixture(t);
  const required = [
    ".gitattributes", ".editorconfig",
    "vendor/README.md", "vendor/databricks-skills/LICENSE", "vendor/databricks-skills/NOTICE", "vendor/databricks-skills/THIRD_PARTY.md",
    ".claude/skills/LICENSE", ".claude/skills/NOTICE", ".github/skills/LICENSE", ".github/skills/NOTICE", "tests/vendor-legal.test.mjs",
    ".claude/rules/documentation.md", ".claude/rules/harness.md", ".claude/rules/product.md",
    ".github/instructions/documentation.instructions.md", ".github/hooks/harness.json",
    "docs/USAGE.md", "docs/site/index.html", "docs/site/guide.css", "docs/site/guide.js",
    "tests/harness.test.mjs", "tests/contracts.test.mjs", "tests/evaluation.test.mjs", "tests/distribution.test.mjs",
    "tests/hooks.test.mjs", "tests/memory.test.mjs", "tests/scaffold-data.test.mjs", "tests/docs.test.mjs", "tests/loop-concurrency.test.mjs",
    "tests/approval.test.mjs",
    "tests/initialization.test.mjs", "tests/helpers/initialization.mjs", "tests/scaffold-output.test.mjs",
    "harness/fixtures/initialization/manifest.json", "tools/lib/scaffold-output.mjs",
  ];
  for (const path of required) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), `Synthetic completeness fixture for ${path}.\n`);
  }
  const release = await createRelease(source);
  const managed = new Set(release.manifest.managedFiles.map((item) => item.path));
  for (const path of required) assert.ok(managed.has(path), `Missing harness-owned file: ${path}`);
  const plan = await planUpdate(target, { source: join(source, release.path) });
  await applyUpdate(target, { plan: plan.path, yes: true });
  for (const path of required) assert.equal(await readFile(join(target, path), "utf8"), await readFile(join(source, path), "utf8"), `Release/apply lost or changed ${path}`);
});

test("every harness test, helper and fixture in this repository is part of the release", async (t) => {
  // 新しい試験を配布一覧（OWNED_FILES）へ入れ忘れると、案件へ届かない。tests/README.md などそれ以外は案件の所有。
  // ハーネス本体だけの確認。案件のtests/には案件独自の試験があるため対象外。
  const repo = fileURLToPath(new URL("..", import.meta.url));
  // setup 前の案件（.harness/project-generation.json だけがある）も案件として扱う。
  if (!await isHarnessSource(repo)) { t.skip("案件ではハーネス本体の配布一覧を確かめない"); return; }
  const source = await sourceFixture(t), files = [];
  async function walk(relative) {
    for (const entry of await readdir(join(repo, relative), { withFileTypes: true })) {
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && (path.endsWith(".test.mjs") || /^tests\/(?:helpers|fixtures)\//.test(path))) files.push(path);
    }
  }
  await walk("tests");
  assert.ok(files.includes("tests/distribution.test.mjs"));
  for (const path of files) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), `Synthetic completeness fixture for ${path}.\n`);
  }
  const managed = new Set((await createRelease(source)).manifest.managedFiles.map((item) => item.path));
  // 開発元だけの試験（*.source.test.mjs。開発の文書 docs/development/ を読む）は配らない。それ以外は全部配る。
  const sourceOnly = files.filter((path) => /^tests\/[^/]+\.source\.test\.mjs$/.test(path));
  // 開発元（開発の文書 docs/development/ がある）には開発元だけの試験がある。配る中身だけを積んだ配布用のリポジトリには、
  // 開発の文書も開発元だけの試験も無い。
  if (await exists(join(repo, "docs/development"))) assert.ok(sourceOnly.includes("tests/requirements-acceptance.source.test.mjs"), "開発元だけの試験がある");
  else assert.deepEqual(sourceOnly, [], "配布用のリポジトリに開発元だけの試験を入れない");
  assert.deepEqual(sourceOnly.filter((path) => managed.has(path)), [], "開発元だけの試験（*.source.test.mjs）は配布物に入れない");
  assert.deepEqual([...OWNED_FILES].filter((path) => path.endsWith(".source.test.mjs")), [], "OWNED_FILES に *.source.test.mjs を入れない");
  assert.deepEqual(files.filter((path) => !managed.has(path) && !sourceOnly.includes(path)), [], "tools/lib/distribution.mjs の OWNED_FILES に追加する");
});

test("a harness test retired in a newer release is removed from projects that received it earlier", async (t) => {
  // 配布一覧から旧版の試験のpathを消すと、旧版の管理記録を読めず更新が止まる（0.9.0の公開前に検出）。
  const retired = "tests/followup-control.test.mjs";
  const source = await sourceFixture(t);
  await mkdir(join(source, "tests"), { recursive: true });
  await writeFile(join(source, retired), "// retired harness test\n");
  const first = await createRelease(source), target = await fixture(t, { "apps/keep.ts": "keep product code" });
  await applyUpdate(target, { plan: (await planUpdate(target, { source: join(source, first.path) })).path, yes: true });
  assert.equal(await readFile(join(target, retired), "utf8"), "// retired harness test\n");
  await unlink(join(source, retired));
  const next = await releaseAt(source, "1.0.1");
  assert.ok(!next.manifest.managedFiles.some((item) => item.path === retired));
  const plan = await planUpdate(target, { source: join(source, next.path) });
  assert.equal(plan.canApply, true);
  assert.ok(plan.contract.operations.some((item) => item.path === retired && item.action === "delete"));
  await applyUpdate(target, { plan: plan.path, yes: true });
  assert.equal(await exists(join(target, retired)), false);
  assert.equal(await readFile(join(target, "apps/keep.ts"), "utf8"), "keep product code");
});

test("開発の文書を docs/harness/ から配布の外（docs/development/）へ移すと、配った案件では未変更なら消え、案件で変えた物は競合で止まる", async (t) => {
  // 経緯の文書（要件・調査・判断）は開発元だけに置く。所有の範囲（docs/harness）は変えずにファイルを無くすので、
  // 旧版の管理記録は読めたまま、更新の計画で delete（案件で変えていれば conflict）になる。
  const moved = ["docs/harness/requirements/2026-01-01-例.md", "docs/harness/decisions/ADR-0001-例.md"];
  const source = await sourceFixture(t);
  for (const path of moved) { await mkdir(dirname(join(source, path)), { recursive: true }); await writeFile(join(source, path), `経緯の文書 ${path}\n`); }
  const first = await createRelease(source), target = await fixture(t, { "apps/keep.ts": "keep product code" });
  await applyUpdate(target, { plan: (await planUpdate(target, { source: join(source, first.path) })).path, yes: true });
  for (const path of moved) {
    const to = path.replace("docs/harness/", "docs/development/");
    await mkdir(dirname(join(source, to)), { recursive: true });
    await writeFile(join(source, to), await readFile(join(source, path)));
    await unlink(join(source, path));
  }
  const next = await releaseAt(source, "1.0.1");
  assert.deepEqual(next.manifest.managedFiles.filter((item) => item.path.startsWith("docs/development/")), [], "docs/development/ は配らない");
  assert.ok(!next.manifest.managedFiles.some((item) => moved.includes(item.path)));
  const plan = await planUpdate(target, { source: join(source, next.path) });
  assert.equal(plan.canApply, true);
  for (const path of moved) assert.ok(plan.contract.operations.some((item) => item.path === path && item.action === "delete"), path);
  await applyUpdate(target, { plan: plan.path, yes: true });
  for (const path of moved) assert.equal(await exists(join(target, path)), false, path);
  assert.equal(await exists(join(target, "docs/development")), false);
  // 案件で書き換えた経緯の文書は黙って消さず、競合で止まる。
  const edited = await fixture(t, { "apps/keep.ts": "keep product code" });
  await applyUpdate(edited, { plan: (await planUpdate(edited, { source: join(source, first.path) })).path, yes: true });
  await writeFile(join(edited, moved[0]), "案件で書き足した\n");
  const stopped = await planUpdate(edited, { source: join(source, next.path) });
  assert.equal(stopped.canApply, false);
  assert.ok(stopped.contract.operations.some((item) => item.path === moved[0] && item.action === "conflict"));
});

// 0.17.0 まで配っていた公開の skill（正本と provider ごとの生成物）と開発の手順書。開発元だけの docs/development/operations/ へ移した。
const PUBLISHING_ONLY_IN_SOURCE = ["harness/skills/publish-harness/SKILL.md", ".claude/skills/publish-harness/SKILL.md", ".github/skills/publish-harness/SKILL.md", "docs/harness/operations/HARNESS_DEVELOPMENT.md"];

test("公開の skill と開発の手順書は配る中身に無い。管理するフォルダーの中なので、旧版で受け取った案件の更新では消える", async (t) => {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  // 開発元では、配る中身を集める場所（管理するフォルダー）に置かない。案件では更新の競合で残ることがあるので確かめない。
  if (await isHarnessSource(repo)) for (const path of PUBLISHING_ONLY_IN_SOURCE) assert.equal(await exists(join(repo, path)), false, `${path} を配る場所に置かない`);
  assert.deepEqual(PUBLISHING_ONLY_IN_SOURCE.filter((path) => OWNED_FILES.has(path)), [], "管理するフォルダーの中の物は個別の一覧に入れなくても管理対象");
  const source = await sourceFixture(t);
  for (const path of [...PUBLISHING_ONLY_IN_SOURCE, "harness/skills/improve-harness/SKILL.md"]) { await mkdir(dirname(join(source, path)), { recursive: true }); await writeFile(join(source, path), `0.17.0 の ${path}\n`); }
  const first = await releaseAt(source, "0.17.0");
  for (const path of PUBLISHING_ONLY_IN_SOURCE) assert.ok(first.manifest.managedFiles.some((item) => item.path === path), `旧版は ${path} を配っていた`);
  const target = await fixture(t, { "apps/keep.ts": "keep product code" }), edited = await fixture(t, { "apps/keep.ts": "keep product code" });
  for (const root of [target, edited]) await applyUpdate(root, { plan: (await planUpdate(root, { source: join(source, first.path) })).path, yes: true });
  // 新しい版: 配る場所から消し、開発元だけの docs/development/operations/ に置く。改善の skill は配り続ける。
  for (const path of PUBLISHING_ONLY_IN_SOURCE) await unlink(join(source, path));
  for (const name of ["HARNESS_DEVELOPMENT.md", "PUBLISH_HARNESS.md"]) { await mkdir(join(source, "docs/development/operations"), { recursive: true }); await writeFile(join(source, "docs/development/operations", name), `開発元だけの ${name}\n`); }
  const next = await releaseAt(source, "0.18.0");
  const paths = next.manifest.managedFiles.map((item) => item.path);
  assert.deepEqual(paths.filter((path) => PUBLISHING_ONLY_IN_SOURCE.includes(path) || path.startsWith("docs/development/")), [], "新しい版の配る中身に無い");
  assert.ok(paths.includes("harness/skills/improve-harness/SKILL.md"), "改善の skill は配り続ける");
  const plan = await planUpdate(target, { source: join(source, next.path) });
  assert.equal(plan.canApply, true);
  for (const path of PUBLISHING_ONLY_IN_SOURCE) assert.ok(plan.contract.operations.some((item) => item.path === path && item.action === "delete"), `${path} は delete`);
  await applyUpdate(target, { plan: plan.path, yes: true });
  for (const path of PUBLISHING_ONLY_IN_SOURCE) assert.equal(await exists(join(target, path)), false, path);
  assert.equal(await exists(join(target, "docs/development")), false, "開発元だけの手順書は案件へ渡らない");
  assert.equal(await readFile(join(target, "apps/keep.ts"), "utf8"), "keep product code");
  // 案件で書き換えていた物は黙って消さず、競合で止まる。
  await writeFile(join(edited, PUBLISHING_ONLY_IN_SOURCE[3]), "案件で書き足した手順\n");
  const stopped = await planUpdate(edited, { source: join(source, next.path) });
  assert.equal(stopped.canApply, false);
  assert.ok(stopped.contract.operations.some((item) => item.path === PUBLISHING_ONLY_IN_SOURCE[3] && item.action === "conflict"));
  assert.equal(await readFile(join(edited, PUBLISHING_ONLY_IN_SOURCE[3]), "utf8"), "案件で書き足した手順\n");
});

test("registering original upstream metadata preserves pre-existing downstream changes as update conflicts", async (t) => {
  const source = await sourceFixture(t), original = await createRelease(source), target = await fixture(t);
  for (const entry of original.manifest.managedFiles) {
    await mkdir(dirname(join(target, entry.path)), { recursive: true });
    await writeFile(join(target, entry.path), await readFile(join(source, original.path, "files", entry.path)));
  }
  await writeFile(join(target, "AGENTS.md"), "Downstream changes made before initial setup.\n");
  await writeJson(join(target, "harness/base-release.json"), original.manifest);
  const registered = await registerBaseline(target, { manifest: "harness/base-release.json" });
  assert.equal(registered.status, "registered");
  assert.equal(await readFile(join(target, "AGENTS.md"), "utf8"), "Downstream changes made before initial setup.\n");
  const baseline = await readJson(join(target, ".harness/installed-release.json"));
  assert.equal(baseline.manifest.managedFiles.find((entry) => entry.path === "AGENTS.md").sha256, original.manifest.managedFiles.find((entry) => entry.path === "AGENTS.md").sha256);
  assert.equal(baseline.provenance.currentProductFilesSnapshotted, false);
  await writeFile(join(source, "AGENTS.md"), "New upstream instructions.\n");
  const next = await releaseAt(source, "1.1.0"), plan = await planUpdate(target, { source: join(source, next.path) });
  assert.equal(plan.canApply, false);
  assert.ok(plan.conflicts.some((entry) => entry.path === "AGENTS.md"));
  await assert.rejects(applyUpdate(target, { plan: plan.path, yes: true }), /conflicts/);
});

test("baseline registration is idempotent only for the original manifest and refuses overwrite", async (t) => {
  const source = await sourceFixture(t), original = await createRelease(source), target = await fixture(t);
  await writeJson(join(target, "harness/base-release.json"), original.manifest);
  await registerBaseline(target, { manifest: "harness/base-release.json" });
  const firstBytes = await readFile(join(target, ".harness/installed-release.json"), "utf8");
  assert.equal((await registerBaseline(target, { manifest: "harness/base-release.json" })).status, "already-registered");
  assert.equal(await readFile(join(target, ".harness/installed-release.json"), "utf8"), firstBytes);
  const next = await releaseAt(source, "1.1.0");
  await writeJson(join(target, "harness/different-upstream.json"), next.manifest);
  await assert.rejects(registerBaseline(target, { manifest: "harness/different-upstream.json" }), /never overwrites/);
  assert.equal(await readFile(join(target, ".harness/installed-release.json"), "utf8"), firstBytes);
});

test("base-release metadata is excluded from snapshots to avoid self-hashing", async (t) => {
  const source = await sourceFixture(t), original = await createRelease(source);
  await writeJson(join(source, "harness/base-release.json"), original.manifest);
  const repacked = await createRelease(source, { output: ".harness/releases/with-baseline" });
  assert.ok(!repacked.manifest.managedFiles.some((entry) => entry.path === "harness/base-release.json"));
  assert.equal(await exists(join(source, repacked.path, "files/harness/base-release.json")), false);
});

test("baseline registration rejects escaping and invalid upstream manifests", async (t) => {
  const target = await fixture(t);
  await assert.rejects(registerBaseline(target, { manifest: "../outside.json" }), /Invalid/);
  await writeJson(join(target, "harness/base-release.json"), { version: "1.0.0" });
  await assert.rejects(registerBaseline(target, { manifest: "harness/base-release.json" }), /Invalid release manifest/);
  assert.equal(await exists(join(target, ".harness/installed-release.json")), false);
});
