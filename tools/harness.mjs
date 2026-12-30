#!/usr/bin/env node

import {
  access,
  appendFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { connectDatabricks, doctorDatabricks } from "./lib/databricks.mjs";
import { assertSetupEntry } from './lib/project-creation.mjs';
import { createIntake, answerIntake, approveIntake, showIntake, addIntakeQuestion, setIntakeBrief, removeIntakeBrief, showIntakeBrief, setIntakeBriefOutline, showIntakeBriefOutline, expandIntake } from "./lib/intake.mjs";
import { allocateRequirementIds, createRequirementDocument } from "./lib/product-documents.mjs";
import { documentFormat } from "./lib/document-format.mjs";
import { REQUIREMENTS_SET_DIRECTORY, importAnswerExport } from "./lib/requirements-import.mjs";
import { answerHoldNotice, checkRequirementSet, compareRequirementViews, figureGuideMessages, figureKindsText, screenFlowMissing, writeRequirementViews } from "./lib/requirements-views.mjs";
import { answerScreenMessages, approvalRequestMessages, BEFORE_BRIEF_ONLY_NOTE, requirementsNextSteps, SET_WITHOUT_INTAKE_CODE, setWithoutIntakeLine, setWithoutIntakeStep, unownedPending } from "./lib/requirements-next-steps.mjs";
import { approvalScopeFindings, approvedUnitPaths } from "./lib/requirements-approval.mjs";
import { duplicateIdProblems } from "./lib/requirements-duplicates.mjs";
import { initLoop, showLoop, setLoopGate, approveLoopGate, recordLoop, runLoopIteration, stopLoop } from "./lib/loop.mjs";
import { planScaffold, applyScaffold } from "./lib/scaffold.mjs";
import * as memory from "./lib/memory.mjs";
import { sessionRecords as readSessionRecords } from "./lib/session-state.mjs";
import { seenLabel } from "./lib/work-claims.mjs";
import { workState, renderWorkState, writeStatus, overlapNotices } from "./lib/work-state.mjs";
import { createTask, updateTask, noteTask, listTasks, taskRecords, taskProofCommand, taskCoverage } from "./lib/tasks.mjs";
import { appendWorkLog } from './lib/edit-records.mjs';
import { checkIntegration } from './lib/integration-contract.mjs';
import { sealEvidence } from "./lib/evidence.mjs";
import { hashArtifacts } from './lib/artifact-hashes.mjs';
import { instructionAssets, agentAssets } from "./lib/assets.mjs";
import { readGitState, renderGitState, summarizeGitState, readTrackedEvidenceChanges, renderTrackedEvidenceChanges } from "./lib/git-state.mjs";
import { createApproval } from "./lib/approval.mjs";
import { scopeCommand } from "./lib/scoped-approval.mjs";
import { validateDurableArtifacts } from "./lib/schema.mjs";
import { prepareEvaluation, recordEvaluation, compareEvaluations } from "./lib/evaluation.mjs";
import { createRelease, registerBaseline, normalizeManagedText, planUpdate, applyUpdate } from "./lib/distribution.mjs";
import { writeJson as atomicWriteJson, redact, renameWithRetry } from "./lib/shared.mjs";
import { platformInit, platformUpdate, platformImport, platformShow, platformCheck, platformStatusLine } from "./lib/platform.mjs";
import { stageVendorLegal, verifyVendorLegal } from "./lib/vendor-legal.mjs";
import { vendorPatches } from './lib/vendor-patches.mjs';
import { ledgerProblems, officialSkillsCommand } from './lib/official-skills.mjs';
import { freshnessCommand } from './lib/freshness.mjs';
import { syncSkillsSafely } from './lib/skill-sync.mjs';
import { loadWorkloads, resolveWorkloads, resolveRoute } from "./lib/workloads.mjs";
import { deploymentCommand } from "./lib/deployment-simulation.mjs";
import { deliveryCommand } from "./lib/delivery-assurance.mjs";
import { testSpecCommand } from "./lib/test-spec.mjs";
import { inspectProductDocuments, renderDocumentWarnings } from "./lib/document-shape.mjs";
import { documentReformatCommand } from "./lib/document-reformat.mjs";
import { MIGRATE_SUBCOMMANDS, documentMigrateCommand } from "./lib/document-migrate.mjs";
import { runVerdictCommand } from "./lib/verdict.mjs";
import { runDriveCommand } from "./lib/drive.mjs";
import { runBenchmarkCommand } from "./lib/benchmark.mjs";
import { runExpectCommand } from "./lib/expectations.mjs";
import { inspectProject, projectImpact, renderProject } from './lib/project-index.mjs';
import { captureProject, projectBaseline, recordStageReview, checkProjectStage,reviewReuse } from './lib/project-stages.mjs';
import { migrationStatus,initializeProject } from './lib/project-migration.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const canonicalSkills = join(root, "harness", "skills");
const vendorSkills = join(root, "vendor", "databricks-skills");
const skillTargets = [join(root, ".claude", "skills"), join(root, ".github", "skills")];

const requiredFiles = [
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "ARCHITECTURE.md",
  ".github/copilot-instructions.md",
  ".github/hooks/harness.json",
  ".github/agents/independent-verifier.agent.md",
  ".claude/settings.json",
  ".claude/agents/independent-verifier.md",
  "harness/agents/independent-verifier.md",
  "harness/agents/implementer.md",
  "harness/agents/investigator.md",
  "docs/USAGE.md",
  "docs/harness/design/ARCHITECTURE.md",
  "docs/harness/operations/OPERATING_MODEL.md",
  "docs/harness/operations/PLATFORM_RULES.md",
  "harness/schemas/platform.schema.json",
  "harness/schemas/platform-check.schema.json",
  "docs/harness/operations/IMPROVEMENT_LOOP.md",
  "docs/harness/operations/SESSION_AND_KNOWLEDGE.md",
  "docs/product/README.md",
  "docs/product/standards/DATABRICKS.md",
  "docs/product/standards/FRONTEND.md",
  "docs/product/standards/QUALITY.md",
  "docs/product/standards/SECURITY.md",
  "harness/router.json",
  "harness/evals/golden-tasks.json",
  "harness/templates/session.md",
  "harness/templates/product-requirement.md",
  "harness/templates/product-architecture.md",
  "harness/templates/execution-plan.md",
  "harness/templates/evidence.md",
  "harness/templates/knowledge.md",
  "harness.config.json",
  "package-lock.json",
  "vendor/databricks-skills.lock.json",
];

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

// intake create の段（--tier）を CLI の層で決める（道具の内部 createIntake の既定は形 2 のまま）。
// - --tier が無い: docs/product/requirements/ の直下に形 2 か旧形式（doc_format の無い）の *-要件定義.md が無ければ段 2（形 3）。
//   あれば今までどおり形 2 で作り、形 3 へ移す提案の 1 行を stderr に出す（移すのは利用者の了承の後。REQUIREMENTS_MIGRATION.md）。
// - --tier 1: 形 2 で作り、依頼の記録に段を書かない（--tier の無い形 2 の依頼と同じ記録。intake approve の形 2 の道を通る）。
// - それ以外（2・3・値なし・誤り・重複）は createIntake にそのまま渡す（誤りは createIntake が断る）。
async function intakeCreateTier(root, options) {
  if (options.tier === "1" || options.tier === 1) {
    const { tier, ...rest } = options;
    return rest;
  }
  if (options.tier !== undefined) return options;
  const directory = join(root, "docs/product/requirements");
  const entries = (await exists(directory)) ? await readdir(directory, { withFileTypes: true }) : [];
  const form2 = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith("-要件定義.md")) continue;
    if (documentFormat(await readFile(join(directory, entry.name), "utf8")) !== 3) form2.push(entry.name);
  }
  if (!form2.length) return { ...options, tier: "2" };
  console.error(`この案件には形 2 か旧形式の要件定義（${form2.slice(0, 3).join("、")}${form2.length > 3 ? " ほか" : ""}）があるので、今までどおり形 2 で作ります。新しい製品・機能の要件を回答の画面で聞く形 3 へ移すことを利用者に提案してください（移すのは了承の後。docs/harness/operations/REQUIREMENTS_MIGRATION.md）。`);
  return options;
}

// intake create の骨子の段を CLI の層で決める（道具の内部 createIntake の既定は、今までどおりすぐに要件の文書を作る）。
// 段 2・3（形 3）で作る依頼は骨子の段から始める: 依頼の記録と作業記録だけを作り、要件の正本の組は骨子の合意の後に intake expand が作る。
// --tier 1 と形 2 の案件（段を書かない依頼）は今までどおり。CLI から同じ名前の引数を渡されても、ここで決め直す。
async function intakeCreateOptions(root, options) {
  const { briefStage, brief_stage, ...resolved } = await intakeCreateTier(root, options);
  return resolved.tier === undefined ? resolved : { ...resolved, briefStage: true };
}

async function listFiles(base, current = base) {
  if (!(await exists(base))) return [];
  const entries = await readdir(current, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(base, path)));
    else files.push(relative(base, path).replaceAll("\\", "/"));
  }
  return files.sort();
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function parseOptions(args) {
  const options = { _: [] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) {
      options._.push(token);
      continue;
    }
    const [rawKey, inlineValue] = token.slice(2).split(/=(.*)/s, 2);
    const key = rawKey.replaceAll("-", "_");
    let value;
    if (inlineValue !== undefined) value = inlineValue;
    else if (args[index + 1] && !args[index + 1].startsWith("--")) value = args[++index];
    else value = true;
    if (Object.hasOwn(options, key)) {
      options[key] = Array.isArray(options[key]) ? [...options[key], value] : [options[key], value];
    } else options[key] = value;
  }
  return options;
}

function cleanInline(value, fallback = "") {
  return String(value ?? fallback).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

function slugify(value) {
  const slug = cleanInline(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "work";
}

function projectSlug(value) {
  const slug = cleanInline(value)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  if (!slug) throw new Error("Project name must contain an ASCII letter or number.");
  return slug;
}

function timestamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function compactTimestamp() {
  const iso = new Date().toISOString();
  return `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}-${iso.slice(20, 23)}`;
}

async function skillSources() {
  const sources = [{ name: "harness", path: canonicalSkills }];
  if (await exists(vendorSkills)) sources.push({ name: "databricks", path: vendorSkills });
  return sources;
}

async function expectedSkills() {
  const expected = new Map();
  for (const source of await skillSources()) {
    for (const file of await listFiles(source.path)) {
      if (expected.has(file)) throw new Error(`Skill collision: ${file}`);
      expected.set(file, join(source.path, file));
    }
  }
  return expected;
}

async function syncAgentAssets() {
  if (await exists(vendorSkills)) {
    const lock = await readJson(join(root, 'vendor/databricks-skills.lock.json'));
    await vendorPatches(root, vendorSkills, lock.resolvedVersion, { write: true });
  }
  const sources = await skillSources();
  const expected = new Map();
  for (const [name, path] of await expectedSkills()) expected.set(name, await readFile(path));
  await syncSkillsSafely(root, skillTargets, expected);
  await instructionAssets(root, true);
  await agentAssets(root, true);
  console.log(
    `Synchronized ${sources.map((item) => item.name).join(" + ")} skills and harness agents to Claude Code and GitHub Copilot.`,
  );
}

async function compareSkillTarget(target) {
  const lock = await readJson(join(root, 'vendor/databricks-skills.lock.json'));
  await vendorPatches(root, vendorSkills, lock.resolvedVersion);
  const expected = await expectedSkills();
  const targetFiles = await listFiles(target);
  const expectedFiles = [...expected.keys()].sort();
  const problems = [];
  if (JSON.stringify(expectedFiles) !== JSON.stringify(targetFiles)) {
    problems.push(`${relative(root, target)} file list differs from canonical skill sources`);
    return problems;
  }
  for (const [file, sourcePath] of expected) {
    const source = await readFile(sourcePath);
    const generated = await readFile(join(target, file));
    if (!source.equals(generated)) problems.push(`${relative(root, join(target, file))} is stale`);
  }
  return problems;
}

async function writeIfMissing(path, content) {
  if (await exists(path)) return false;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
  return true;
}

async function availablePath(path) {
  if (!(await exists(path))) return path;
  const extensionIndex = path.lastIndexOf(".");
  const stem = extensionIndex > path.lastIndexOf(sep) ? path.slice(0, extensionIndex) : path;
  const extension = extensionIndex > path.lastIndexOf(sep) ? path.slice(extensionIndex) : "";
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${stem}-${suffix}${extension}`;
    if (!(await exists(candidate))) return candidate;
  }
  throw new Error(`Could not allocate a unique path for ${path}`);
}

function bundleYaml(projectName) {
  return `bundle:
  name: ${projectName}
  engine: direct
  databricks_cli_version: '>= 1.6.0, < 2.0.0'
  deployment:
    lock:
      enabled: true

include:
  - resources/*.yml

variables:
  catalog:
    description: Unity Catalog catalog for this deployment
  schema:
    description: Unity Catalog schema for this deployment
  dev_suffix:
    description: Unique suffix for an isolated developer/session deployment
    default: local
  team_root:
    description: Team-owned workspace root required for test and production

targets:
  dev:
    mode: development
    default: true
    workspace:
      root_path: /Workspace/Users/\${workspace.current_user.userName}/.bundle/\${bundle.name}/\${bundle.target}/\${var.dev_suffix}

  test:
    mode: production
    presets:
      trigger_pause_status: PAUSED
    workspace:
      root_path: \${var.team_root}/\${bundle.name}/\${bundle.target}

  prod:
    mode: production
    git:
      branch: main
    workspace:
      root_path: \${var.team_root}/\${bundle.name}/\${bundle.target}
`;
}

async function installDatabricksSkills(refresh = false) {
  if ((await exists(vendorSkills)) && !refresh) {
    console.log("Official Databricks skills already vendored; use --refresh-skills to update.");
    return true;
  }
  const staging = join(root, ".harness", "runtime", "databricks-skills-download");
  const stagingResolved = resolve(staging);
  if (!stagingResolved.startsWith(root + sep)) throw new Error("Invalid skills staging path.");
  await rm(stagingResolved, { recursive: true, force: true });
  await mkdir(stagingResolved, { recursive: true });
  const result = spawnSync(
    "databricks",
    ["aitools", "install", "--path", relative(root, stagingResolved)],
    { cwd: root, encoding: "utf8", shell: false },
  );
  if (result.error || result.status !== 0) {
    console.warn(
      "Could not vendor official Databricks skills. Continue offline, then rerun setup --refresh-skills.",
    );
    if (result.error) console.warn(result.error.message);
    else console.warn((result.stderr || result.stdout).trim());
    return false;
  }
  const output = result.stdout || "";
  const resolvedVersion = output.match(/Using skills version\s+([^\s]+)/i)?.[1] || "unknown";
  let legal;
  try {
    legal = await stageVendorLegal(stagingResolved, resolvedVersion);
    await vendorPatches(root, stagingResolved, resolvedVersion, { write: true });
  } catch (error) {
    console.warn(`Official skill legal files could not be verified; the current vendor and lock were preserved. ${error.message}`);
    return false;
  }
  const vendorResolved = resolve(vendorSkills);
  if (!vendorResolved.startsWith(root + sep)) throw new Error("Invalid vendored skills path.");
  await rm(vendorResolved, { recursive: true, force: true });
  await mkdir(dirname(vendorResolved), { recursive: true });
  await renameWithRetry(stagingResolved, vendorResolved);
  const cliVersion = commandVersion("databricks", ["-v"]);
  await writeFile(
    join(root, "vendor", "databricks-skills.lock.json"),
    JSON.stringify(
      {
        source: "https://github.com/databricks/databricks-agent-skills",
        resolvedVersion,
        resolvedBy: cliVersion,
        retrievedAt: timestamp(),
        updateCommand: "npm run setup -- --refresh-skills",
        legal,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  console.log((output || "Vendored official Databricks skills.").trim());
  return true;
}

async function setup(options) {
  await assertSetupEntry(root);
  const projectName = projectSlug(options.project_name || basename(root));
  const displayName = cleanInline(options.display_name, projectName);
  const profile = cleanInline(options.profile);
  const host = cleanInline(options.host);
  if ((profile && !host) || (!profile && host)) throw new Error("Provide both --profile and --host.");
  if (options.auth && (!host || !profile)) throw new Error("--auth requires both --host and --profile.");
  const existingProduct = await exists(join(root, "product.config.json")) ? await readJson(join(root, "product.config.json")) : null;
  if (existingProduct && options.project_name && existingProduct.name !== projectName) throw new Error("Setup will not rename an existing product. Review product.config.json and Bundle names separately.");

  await writeIfMissing(
    join(root, "product.config.json"),
    JSON.stringify({ schemaVersion: 1, name: projectName, displayName, initializedAt: timestamp() }, null, 2) + "\n",
  );
  await writeIfMissing(join(root, "databricks.yml"), bundleYaml(projectName));
  for (const directory of [
    "apps",
    "src",
    "resources",
    "tests",
    "work/sessions",
    "work/plans",
    "work/evidence",
    "work/reviews",
  ]) {
    await mkdir(join(root, directory), { recursive: true });
  }
  if ((profile && !host) || (!profile && host)) throw new Error("Provide both --profile and --host.");

  if (!options.skip_agent_skills) {
    const installed = await installDatabricksSkills(Boolean(options.refresh_skills));
    if (!installed && (options.refresh_skills || !(await exists(vendorSkills)))) {
      throw new Error("Official Databricks skills could not be installed or refreshed.");
    }
  }
  await syncAgentAssets();

  // Preserve the original template snapshot. Never fingerprint downstream edits
  // or replace the newer installed baseline when setup is rerun after an update.
  if (!(await exists(join(root, ".harness", "installed-release.json"))) && await exists(join(root, "harness", "base-release.json"))) {
    await registerBaseline(root, { manifest: "harness/base-release.json" });
  }

  if (options.auth && (!host || !profile)) throw new Error("--auth requires both --host and --profile.");
  if (profile) await connectDatabricks(root, { profile, host, auth: Boolean(options.auth), allow_default: options.allow_default });

  await check({ exitOnFailure: true });
  console.log("\nローカル設定が完了しました。アプリの作成やDatabricksへの配備はまだ行っていません。");
  console.log("1. 選択したCLIまたはIDEで、この案件フォルダーを作業対象にしてください。");
  console.log("2. Claude CodeまたはGitHub Copilotでinstructions・Skills・Hooksが読み込まれることを確認し、やりたいことを自然言語で伝えてください。");
  console.log("3. エージェントが既存記録を確認し、作業セッションを作成・再開して工程へ進みます。");
  if (!profile) console.log("4. Databricksの接続設定は後から行えます: npm run setup -- --profile <name> --host <url> --auth");
}

async function sessionRecords() {
  return readSessionRecords(root);
}

async function resolveSession(id) {
  const matches = (await sessionRecords()).filter(
    (item) => item.id === id || item.id.startsWith(id) || basename(item.path).startsWith(id),
  );
  if (matches.length !== 1) {
    throw new Error(matches.length ? `Session id is ambiguous: ${id}` : `Session not found: ${id}`);
  }
  return matches[0];
}

async function listSessions() {
  const records = await sessionRecords();
  if (!records.length) return console.log("No durable sessions.");
  for (const item of records) {
    console.log(`${item.status.padEnd(10)} ${item.intent.padEnd(16)} ${item.id} — ${item.title}`);
  }
}

async function context(options = {}) {
  if (options.write) throw new Error("context is read-only; use status --write explicitly.");
  const state = await workState(root, options);
  if (options.json) return console.log(JSON.stringify(state, null, 2));
  const config = await readJson(join(root, "harness.config.json"));
  const product = (await exists(join(root, "product.config.json"))) ? await readJson(join(root, "product.config.json")) : null;
  console.log(`Harness ${config.harnessVersion} (${config.maturityLevel})`);
  console.log(`Product: ${product ? `${product.displayName} [${product.name}]` : "not initialized"}`);
  console.log(await platformStatusLine(root));
  console.log("Canonical product docs: docs/product/");
  console.log("Canonical harness docs: docs/harness/");
  // 案件の工程の塊（開始時の文と同じ。600 字以内）。依頼の記録の無い案件・ハーネス本体では空で、何も出さない。
  const { projectPhase, renderPhaseBlock } = await import('./lib/project-phase.mjs');
  const phaseBlock = renderPhaseBlock(await projectPhase(root));
  if (phaseBlock) console.log(phaseBlock);
  console.log(renderWorkState(state));
  console.log("Knowledge indexes: docs/product/knowledge/INDEX.md, docs/harness/knowledge/INDEX.md");
}

async function status(options = {}) {
  const state = options.write ? await writeStatus(root, options) : await workState(root, options);
  console.log(options.json ? JSON.stringify(state, null, 2) : renderWorkState(state));
}

async function route(options) {
  const prompt = cleanInline(options.prompt || options._.join(" "));
  if (!prompt) throw new Error("route requires --prompt with a sanitized task summary.");
  const selected = await resolveRoute(root, prompt, options);
  console.log(JSON.stringify({ route: selected.id, skill: selected.skill, firstGate: selected.firstGate,
    reason: selected.reason, workloads: selected.workload.selectedIds, executionAuthorized: false }, null, 2));
}

async function check({ exitOnFailure = false } = {}) {
  const problems = [];
  try { await taskRecords(root); } catch (error) { problems.push(error.message); }
  try { await loadWorkloads(root); } catch (error) { problems.push(error.message); }
  // 公式 skill の台帳。読めない・workloads が experimental の skill を引く時だけ失敗にする（古さなどの警告は official-skills ledger --check）。
  problems.push(...await ledgerProblems(root));
  problems.push(...await instructionAssets(root));
  try { problems.push(...await agentAssets(root)); } catch (error) { problems.push(error.message); }
  problems.push(...await validateDurableArtifacts(root));
  problems.push(...await verifyVendorLegal(root));
  for (const file of requiredFiles) {
    if (!(await exists(join(root, file)))) problems.push(`Missing required file: ${file}`);
  }
  for (const jsonFile of [
    "package.json",
    "harness.config.json",
    "harness/router.json",
    "harness/evals/golden-tasks.json",
    ".github/hooks/harness.json",
    ".claude/settings.json",
    "vendor/databricks-skills.lock.json",
  ]) {
    try {
      await readJson(join(root, jsonFile));
    } catch (error) {
      problems.push(`Invalid JSON in ${jsonFile}: ${error.message}`);
    }
  }
  if (await exists(join(root, "AGENTS.md"))) {
    const lines = (await readFile(join(root, "AGENTS.md"), "utf8")).split(/\r?\n/).length;
    if (lines > 140) problems.push(`AGENTS.md has ${lines} lines; keep the map at 140 or fewer`);
  }
  if (await exists(join(root, "CLAUDE.md"))) {
    const text = await readFile(join(root, "CLAUDE.md"), "utf8");
    if (!text.includes("@AGENTS.md")) problems.push("CLAUDE.md must import @AGENTS.md");
  }
  if (await exists(canonicalSkills)) {
    for (const target of skillTargets) problems.push(...(await compareSkillTarget(target)));
  }
  for (const record of await sessionRecords()) {
    if (!["active", "completed", "blocked", "superseded"].includes(record.status)) {
      problems.push(`Invalid session status in ${relative(root, record.path)}: ${record.status}`);
    }
  }
  // commit 済みの証拠（work/evidence/）の変更は指摘ではなく警告として stdout に出す。終了コードは変えない。
  // 更新後の検査は stderr の "- " 行を指摘として拾うので、problems には入れない。ハーネス本体は work/ を追跡しないので常に 0 件。
  let evidenceWarning = null;
  try { evidenceWarning = renderTrackedEvidenceChanges(readTrackedEvidenceChanges(root)); } catch { evidenceWarning = null; }
  if (evidenceWarning) console.log(evidenceWarning);
  // 設計書の形。新しい形（doc_format: 2）の error は指摘にして失敗にする。旧形式と本文の経緯らしき記述は stdout の警告だけ。
  // ハーネス本体には役割のフォルダー（docs/product/requirements など）が無いので何も出ない。
  try {
    const documents = await inspectProductDocuments(root);
    for (const item of documents.errors) problems.push(`${item.path}: ${item.message}`);
    const documentWarning = renderDocumentWarnings(documents);
    if (documentWarning) console.log(documentWarning);
  } catch (error) { problems.push(`設計書の形を確かめられない: ${error.message}`); }
  // 要件の番号の重なり（別々の枝で足した要求を合わせた時に起きる）と、番号の記録に残った合わせた時の印。番号の記録がある案件だけ見る
  // （形 2 だけの案件・要件の組が無い案件・ハーネス本体は何も読まない）。読めない組は失敗にせず、stdout の警告 1 行にする。
  {
    const duplicates = await duplicateIdProblems(root);
    problems.push(...duplicates.problems);
    if (duplicates.warning) console.log(duplicates.warning);
  }
  if (problems.length) {
    console.error("Harness check failed:\n" + problems.map((item) => `- ${item}`).join("\n"));
    if (exitOnFailure) throw new Error("Harness conformance failed.");
    process.exitCode = 1;
    return false;
  }
  console.log("Harness check passed.");
  return true;
}

function commandVersion(command, args = ["--version"]) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", shell: false });
  if (result.error) {
    const reason = result.error.code ? ` (${result.error.code})` : "";
    return `not executable in this environment${reason}`;
  }
  return (result.stdout || result.stderr || `exit ${result.status}`).trim().split(/\r?\n/)[0];
}

function helpText() {
  return `Databricks Development Harness

Commands:
  setup [--project-name NAME] [--profile NAME] [--host URL] [--auth]
        [--skip-agent-skills] [--refresh-skills]
  sync-agent-assets   (harness/skills → .claude/skills・.github/skills、harness/agents → .claude/agents・.github/agents を生成。生成物は手で編集しない)
  check | doctor [--profile NAME] [--strict] [--json] | context
  connect --profile NAME --host URL [--auth] [--allow-default]
  context [--session ID] [--all] [--json]
  status [--session ID] [--all] [--json] [--write]
  phase [--json]   (案件の工程: 依頼の記録・承認の受領証・task・審判・配備の記録から、まとまりごとの工程・状態・次・根拠を導いて出す。読むだけで書かない)
  board [--port 4180]   (案件の board: 作業記録・人の判断待ち・設計とテストの閲覧・関門の応答を1画面で。127.0.0.1 だけで待ち受け、token 付きの URL を出す。0 は空いている番号。止めるには Ctrl+C。待ち受けられない時は終了 2。手引きは docs/harness/operations/PROJECT_BOARD.md)
  task create --id TV-01 --title TEXT --session ID --done-when TEXT [--depends-on TV-00] [--touches glob,uc:...]
    [--integration-contract PATH --integration-release ID --integration-environment local-persistent|databricks-dev]
  task note --id ID --expected-revision SHA256 --summary TEXT
  task review-context --id ID --design-heading TEXT --artifact PATH
  task seal --id ID --review PATH [--output work/reviews/NAME.json]
  task reverify --id ID --expected-revision SHA256 --verifier-evidence PATH --summary TEXT
    [--verification-session ID] (done task proof only; preserves implementation session)
  log --summary TEXT [--file RELATIVE_PATH (repeat)]   # 小さな変更を作業ログ work/log/ に1行記録
  decision add --kind decision|answer|correction|exclusion --summary TEXT --quote "人の言葉" [--replaces D-ID] [--session ID] [--candidate C-ID[,C-ID]]
                                                       # 会話で決まったことを判断の台帳 work/decisions/YYYY-MM.md に残す（要約・引用は各 200 字以内。引用は今の会話の人の発言と照らす）
  decision skip --reason TEXT [--candidate C-ID[,C-ID]]   # 台帳に残さない理由だけを残す（Git の外。人の言葉は残さない）
  decision pending | decision list [--all]             # 未整理の候補（Stop の hook が残す）を見る | 台帳の有効な判断（--all で置き換え済みも）
  platform init|update --file 環境の一覧.json --actor PERSON --evidence PATH   # 基盤の決め事 platform.config.json（利用者の判断の記録つき）
  platform import --source PATH --sha256 HASH --actor PERSON --evidence PATH [--targets JSON]
  platform show | platform check --target NAME --profile NAME [--var KEY=VALUE (repeat)] [--bundle PATH]   # 配備前の確認（読み取りだけ、60分有効）。入れ子の Bundle は --bundle apps/x
  git-state [--json]   # 出す版が履歴に残っているか（未コミット・HEAD・リモート・未 push）。読み取りだけで止めない。platform check でも表示
  integration check --contract PATH
  project check [--index work/project.json]
  project status [--index work/project.json] [--json]
  project impact --id FN-01 [--id DATA-01] [--index work/project.json]
  project snapshot --actor ACTOR --context CONTEXT --expected-current HASH_OR_none [--policy EXTRA_PATH] [--index PATH]
  project baseline
  project review-record --input PATH --expected-current HASH --expected-review HASH_OR_none [--capture-evidence]
  project stage-check --stage requirements|design
  project review-reuse --stage requirements|design --from-review HASH
  project migration-status
  project initialize --index work/CANDIDATE.json --expected-hash SHA256
  task list [--session ID] | show --id TV-01
  task coverage --session ID   (読み取りだけ。要件の受入条件ごとに task の無い ID と cancelled の task だけの ID を JSON で返す。session をまたいで同じ要件の task を数える)
  task update --id TV-01 --status STATE --expected-revision SHA256 --summary TEXT
  route --prompt "sanitized task summary"
  workload list|resolve [--prompt TEXT] [--workload ID (repeat)] [--without ID (repeat)]
  official-skills ledger --manifest PATH --cli-compat PATH --release vX.Y.Z --cli-release vX.Y.Z [--checked-at YYYY-MM-DD] [--write]
        (公式 skill の台帳 harness/databricks-official-skills.json を上流の manifest と CLI の cli-compat から作る。--write が無ければ標準出力。手で持つ notes は残す)
  official-skills ledger --check   (台帳の報告。古さ・同梱にあって上流に無い skill は警告だけ。読めない・workloads が experimental を引くと終了 1)
  official-skills recheck [--skills-dir DIR] [--json]   (公式の誤りへの上書きごとに、公式の skill に目印が残るかを示す。既定は ~/.databricks/aitools/skills。読むだけで終了 0)
  freshness [--json] [--today YYYY-MM-DD]   (確かめた日を持つ文書・台帳・知見のうち、見直しの期日を過ぎた物を示す。読むだけで終了 0)
  intake create --title TITLE --summary TEXT [--source repo/path] [--name 機能名（日本語の業務名・48文字以内。英字のスラッグにしない）] [--workload ID (repeat)] [--tier 2|3|1（段 2・3 は骨子の段から始め、依頼の記録と作業記録だけを作る。要件の形 3 の正本の組は、骨子の合意の後に intake expand が作る。1 は形 2（小さな修正）。省くと、形 2・旧形式の要件定義が無い案件は段 2、ある案件は形 2 と形 3 へ移す提案）]
  requirements id --kinds G=1,BR=2,FN=3   # 複数の種類の番号を 1 回で採る（出力は 1 行の JSON: { ids: { 種類: [番号…] }, record }）
  requirements id --kind G|REQ|BR|NF|FN|UI|RP|BT|IF|DATA|EX|ISS|Q|AC [--count N]   # 形 3 の正本に行を足す時の採番（正本の組がある案件だけ。配った番号を docs/product/requirements/番号の記録.json に残す）
  requirements new --unit まとまり --title "要求の文"   # 要求の番号と受入条件の番号を採り（requirements id と同じ番号の記録）、雛形から要求の文書 docs/product/requirements/要求/REQ-NN-<題>.md を作る
  design new --id FN-NN|UI-NN|RP-NN|BT-NN|IF-NN --title "題" [--session S]   # 21 にある ID の設計の文書（docs/product/functions|ui|interfaces/<ID>-<題>.md）を雛形から作る。採番しない。承認済みで要確認でない作るものの決定の取り出しにある ID だけ（形 3 の正本の組がある案件だけ）。--session で作業記録の設計の文書の組（designs:）に足す（その作業記録の決定の取り出しにある ID だけ。既にある文書は作らずに足す）
  requirements fill --file docs/product/intake/<依頼>/fill.json [--tier 2|3]   # 展開（intake expand）の直後の雛形の行を、1 つのファイル（表ごとに columns と rows。番号は仮の印 @名前）で渡して埋める。道具が番号を採り、表示を作り直し、点検の結果と次の手を 1 回で返す（誤りは 1 回で全部返し、文書を変えない。雛形の行だけを置き換える）
  requirements renumber [--write] [--move <要求の文書>]   # 別々に足した要求を合わせて番号が重なった時に、共有の枝にまだ無い側の要求の文書の番号・ファイル名・文書の中の参照を振り直す。既定は見せるだけで、--write で書く。道具が決められない時は 2 つの文書を見せて止まり、--move で動かす側を選ぶ。ほかの場所に残る古い番号は一覧で出す
  requirements views --tier 2|3 [--write]   # 形 3 の正本から表示（docs/product/requirements/表示/）を作る。--write で書き、無ければ違いだけを出す（違えば終了 1）
  requirements check --tier 2|3   # 形 3 の正本の組の点検（表示との一致、回答の記録の取り込みの節の照合、承認した取り出しが承認の後に変わった要確認 approval-scope-changed を含む）。失敗が 1 件でもあれば終了 1
  requirements reflect --tier 2|3   # 取り込み済みで、まだ正本に写していない答えの案内を、もう一度出す（読むだけ。出力は取り込みの reflect と同じ形の JSON。会話が切れた後・道具を更新した後に、画面を作り直す前に使う）
  requirements import --tier 2|3 --file 書き出し.json [--board-receipt 受領.json]   # 回答の画面の書き出しを回答の記録に足す（版が違えば断る。同じ書き出しは 2 回足さない。経路は screen（file の控え）、--board-receipt がある時は screen（board）で受領と照らし合わせる。足した後に表示を作り直す）
  requirements prototype set --screen UI-NN --url http://localhost:PORT/PATH | clear | show   # 試作の画面の URL を画面ごとに記録（.harness/runtime/prototype-links.json。Git の外。board の回答の頁の「試作の画面を開く」に出る）。許すのは http・https で host が localhost・127.0.0.1・[::1] の URL だけ（利用者名・?・#・2,048 字超は断る）。形 3 の正本の組がある案件だけ
  intake show --id ID
  intake brief set --id ID --file docs/product/intake/ID/answers.json   (骨子の台帳に根拠（人の言葉・資料）を、何件でも 1 回で書く。答えのファイルは { "rows": [ { "item": "B-04", "quote": "人の言葉そのまま" }, { "item": "B-06", "key": "語", "quote": "…", "answer": "…" }, { "item": "B-07", "key": "題", "via": "agent", "answer": "AI の補い" } ] } の形で、編集の道具で書く（Bash のヒアドキュメントで書かない）。行の欄は item・quote・answer・key・ask・via・source・actor。quote のある行は人の言葉で、今の会話の記録の人の発言と照らす（answer を省くと答えは引用の文）。資料から読んだ行は "via": "agent" と answer と source、AI の補いは "via": "agent" と answer で、どちらも人の言葉として数えない。言葉の意味・仮定と未決は key で行を分ける。「分からない」は "answer": "分からない" と "ask": "聞く相手"。全部の行が通った時だけ記録し、記録の後に道具がファイルを消す。出力の quoteKind は引用の種類、notQuoted は人の発言のうちどの行にも引いていない文。AI が整理した文は intake brief outline で記録する。項目は B-01 目的・B-02 使う人と場面・B-03 範囲・B-04 データ・B-05 成功の姿・B-06 言葉の意味・B-07 仮定と未決の ID か名前)
  intake brief set --id ID --item 項目 [--answer TEXT] --via chat --quote "人の言葉そのまま" [--key 語・題] [--ask 聞く相手] [--actor 表示の名]   (1 件だけの時の控え。--answer を省くと答えは引用の文。資料から読んだ物・AI の補いは --answer TEXT --via agent [--source 資料のパス])
  intake brief remove --id ID --item 項目 [--key 語・題]
  intake brief outline --id ID --file docs/product/intake/ID/outline.json   (整理した骨子を記録する。AI が「こう受け取った」をまとめた JSON: headline・flow・scope が必須、sketch・items・assumptions・concerns・open は任意。open の 1 件に item（と key）を付けると、台帳の「分からない」の行の言い直しになる。形が合わなければ、どこが違うかを 1 件ずつ言って断る。人の言葉としては数えない。台帳の版に入る)
  intake brief outline --id ID --show   (今の整理した骨子、頁の項目の ID（S-01 ひとこと・S-02 あら絵・B-NN・A-NN 仮定・C-NN 気になった点）、形と上限、足りない物)
  intake brief show --id ID   (項目ごとの内容・出どころ、出どころの無い項目、整理した骨子の有無、骨子の合意の状態、次の手)
  intake expand --id ID   (骨子の合意の後に、要件の正本の組と実行計画を作る。今の台帳への有効な骨子の合意が無い・古い時は断る)
  intake question add --id ID --question TEXT [--owner human|agent] [--issue ISS-NN] [--category 小文字]   # 質問台帳に問いを後から足す（足した問いの ID を stdout の JSON の added に出す。答えは intake answer で記録する）
  intake answer --id ID --file docs/product/intake/ID/answers.json   (問いの答えを、何件でも 1 回で記録する。答えのファイルは { "rows": [ { "question": "Q-01", "answer": "答え", "quote": "人の言葉そのまま" }, { "question": "Q-06", "answer": "AI の案", "via": "agent" } ] } の形で、編集の道具で書く。quote のある行は人が会話で答えた時で、原文を今の会話の記録の人の発言と照らす。"via": "agent" の行は AI が資料・調査・推測で埋めた案（actor は agent）。全部の行が通った時だけ記録し、記録の後に道具がファイルを消す)
  intake answer --id ID --question Q-01 --answer TEXT --via chat --quote "人の言葉そのまま" [--actor 表示の名]   (1 件だけの時の控え。AI が資料・調査・推測で埋めた案は --via agent で、actor は agent)
  intake approve --id ID --via chat --quote "人の承認の言葉そのまま" [--actor 表示の名] [--evidence 補足]   (--via board は board のボタンだけが使う)
        (人の判断の問いは、人が言った言葉か、人に見せて了承された案だけを人の答えにする。資料・推測で埋めた物は --via agent の案として記録し、承認の前にまとめて人に見せる。AI の案は 1 行ずつ「Q-20 の案: 答えの文」の形で見せ、包括の了承で記録できるのは問いの ID の行で示した案だけ（問いの文そのものは答えにならない）。人の答えが箇条書きなら、その行全体か文 1 つを引く。駆動役・ループの中では --via chat は使えない)
  scaffold plan --kind app|api|analysis|data-update|genie|metric-view|local-db --name NAME [--feature FEATURE] [--set KEY=VALUE]
  scaffold apply --plan work/scaffolds/ID.json --yes
  loop init --session ID --provider manual|claude|copilot [--max-iterations 8]
  loop show|run|record|gate|approve|stop --id ID (run defaults to dry-run; --execute opts in)
  drive --session ID [--provider claude|copilot|vscode] [--max-usd N] [--max-ai-credits N] [--max-iterations N] [--max-wall-minutes N] [--max-parallel N] [--once] [--dry-run]
        (駆動役: task を依存順に worktree で実装させ（touches が交わらない task は --max-parallel（1〜4、既定 2）まで同時に）、審判に合格したものだけを 1 本ずつ依頼の枝へ merge し、独立レビューの後に done にする。全 task done で局面 F。0 = 人の確認待ち・--once・--dry-run、1 = 止まって人へ、2 = 引数の誤り)
  evidence seal --review work/reviews/FILE.json --session ID --requirement PATH
  evidence hashes --path RELATIVE_PATH [--path RELATIVE_PATH] (agent-operated, read-only; not approval)
  delivery check --contract work/quality/FILE.json [--phase design|verify] (read-only diagnostic)
  delivery hashes --contract work/quality/FILE.json (hashes are not execution evidence)
  delivery ui-init --contract docs/product/ui/FILE.json --session ID --app-root apps/NAME (draft only)
  delivery ui-check --contract docs/product/ui/FILE.json --phase preview|mock
  delivery ui-hash --contract docs/product/ui/FILE.json (review snapshot only)
  delivery ui-approval-check --approval RECEIPT --session ID --app-root apps/NAME
  testspec check|contract|plan|report|coverage|draft ... (テスト仕様書 docs/product/tests/ の検査・契約生成・計画・結果・網羅・逆起こし。引数は docs/harness/operations/TEST_SPECIFICATION.md)
  docs reformat-plan [--out work/evidence/NEW_DIR] [--doc docs/product/ROLE/FILE.md (repeat)]   # 旧形式の設計書の作り直しの計画（docs/product/ は変えない）
  docs reformat-check --plan work/evidence/DIR [--json]   # 作り直しの照合（手順は docs/harness/operations/DOCUMENT_REFORMAT.md）
  docs migrate-plan [--out work/evidence/NEW_DIR] [--doc docs/product/requirements/FILE.md (repeat)] [--design docs/product/ROLE/FILE.md (repeat)]   # 旧形式・形 2 の要件定義を形 3 の正本の組へ移す計画（docs/product/ は変えない）
  docs migrate-check --plan work/evidence/DIR [--tier 2|3] [--json]   # 移行の照合（書かない）
  docs migrate-apply --plan work/evidence/DIR [--tier 2|3] [--json]   # 照合が通った時だけ確定（依頼の記録の段・受領証の取り消し・作業記録と計画の結び直し）
  verdict init --session ID [--reset]   (審判: accepted 要件の受入条件ごとの検査と、終了コードだけで決まる合否。work/verdict/ID.json。--reset は要件が変わった後に作り直す。承認済みなら先に revise)
  verdict check add --session ID --ac AC-01 --kind test|e2e|benchmark|expect|bundle-validate|manual [--file PATH]... [--note TEXT] -- ARGV...
  verdict check remove --session ID --ac AC-01 --index N | status --session ID | revise --session ID --reason TEXT
  verdict run --session ID [--task ID] [--ac AC-01] [--expect-fail] [--cwd DIR]   (--cwd は検査を起こすフォルダー（案件の中）。記録は案件の root に書く。fail ありは終了 1、拒否・stale は 2。--expect-fail は全件 fail を確かめて baseline を書く。検査と検査ファイルが変わっていない AC は引き継ぐ)
  benchmark run --spec <Markdown> [--section ベンチマーク] --profile P --warehouse W [--min-pass 0.8] [--out PATH] [--fixture DIR]   (正解 SQL と対象 SQL の結果集合を比べる。合格率 < min-pass は終了 1、失敗は 2。--fixture は API を呼ばず CSV を比べる)
  expect run --pipeline <名前または ID> --profile P --warehouse W [--max-failed 0] [--out PATH]   (Lakeflow expectations の failed_records 合計。上限超えは終了 1、update 無しは 2。読むだけで更新は起こさない)
  deployment simulate --id RUN_ID --session SESSION_ID --scenario success|validation-failed|deployment-failed|deployment-pending|start-failed|health-failed|deployment-timeout|scope-mismatch   （合成の模擬。Databricks へは配備しない。実配備は release-work）
  deployment show --id RUN_ID (read-only; synthetic observations, never live)
  approval create --session ID --gate GATE --via board --board-receipt ID --actor PERSON --evidence PATH [--artifact PATH (repeat)]   (--via board は board の判断の頁の承認のボタンだけが使う)
  approval create --session ID --gate GATE --via chat --quote "人の承認の言葉そのまま" --check 項目ID=答え (repeat) [--actor 表示の名] [--evidence 補足] [--artifact PATH (repeat)]   (会話の承認。先に approval page --write で控えの頁を作り、人に開いてもらう。人の言葉は頁を作った後の物だけ。--check は頁の項目ごとに 1 つ: 確かめた項目は ok、選ぶ項目は選んだ値。駆動役・ループの中では使えない)
                  [--ui-contract docs/product/ui/FILE.json] (required for ui-mock; verdict-contract は work/verdict/ID.json の baseline と要件・テスト仕様・検査ファイルを固定する)
  approval page --session ID --gate GATE [--artifact PATH (repeat)] [--ui-contract docs/product/ui/FILE.json] [--write]   # 関門の判断の頁（見せる物は承認が固定する物と同じ組・頁の版・確かめる項目）。--write で読むだけの控えの頁と見せる物の指定を work/evidence/decision-pages/ に書き、無ければ要約の JSON だけを出す
  approval page --session ID --gate brief --write   # 骨子の 1 枚（骨子の合意。intake create の段 2・3 の依頼だけ）。AI の整理（intake brief outline の整理した骨子）と根拠（骨子の台帳の人の言葉・資料）を分けて、道具が作る。人は頁の中で選び、「答えをまとめる」でできた文（改行の無い 1 行。項目の区切りは「 ｜ 」）を会話に貼る。○ の項目の直しの欄に書いた時は合意にならず、AI が反映して見せ直す。出力の path が頁の場所（相対パス）、tell が人にそのまま伝える文（頁の場所は絶対パス）、next がその後の手。目的・使う人と場面・範囲に人の言葉も資料の出どころも無い時と、整理した骨子が無い・足りない時は作らずに断る。記録は approval create --gate brief --via chat --from-reply か、board の「確かめて答える: 骨子の合意」。work/approvals/ID/brief.json を書く（作業記録の関門の欄は変えない）
  approval create --session ID --gate brief --via chat --from-reply   (人が骨子の 1 枚の答えを会話に貼った後に打つ。道具が今の会話の記録の人の発言から「骨子の確認の答え（」で始まる一番新しい文を読む（1 行の文も、項目ごとに行を分けた前の形も読む）。AI は ○× を書き写さない。版が違えば断る。全部 ○ で合意の行があれば合意を記録し、× か ？ か未回答・○ の項目の直しの文・人が足した文があれば合意にせず、項目と直しの文と次の手を出す。合意の後に同じ頁へ合意でない答えが貼られた時は、前の合意を取り消す（board の同じ頁で差し戻した時も取り消す。合意と同じ答えに文を足して貼り直しただけの時は取り消さない）)
  approval create --session ID --gate brief --via chat --quote "人の合意の言葉そのまま" --check S-01=ok --check B-02=ok ... --check A-01=ok --check C-01=2   (会話に文で答えた時。--check は頁の項目ごとに 1 つ: 確かめる項目（S・B・A）は ok、気になった点（C）は選んだ選択肢の番号（1 から。最後の番号が「分からない・ほかの人に聞く」）。項目の ID は intake brief outline --show の pageItems。人が頁の答えの文を会話に貼っている時は断るので、--from-reply を使う。今の頁へ貼られた一番新しい答えが合意でない間は、後の言葉でも断る)
  approval page --gate requirement-scope --all --write   # 承認した範囲の確かめを、要確認の依頼の全部についてまとめて行う 1 枚の頁（2 件以上の時。1 件なら --session の道）。記録は approval create --gate requirement-scope --all --via chat --quote "…" --check 項目ID=ok
  approval page --session ID --gate requirement-scope --write   # 承認した範囲の確かめ（共有の正本の行か、製品全体の決まりの行だけの差で要確認の作るものの決定。完了した作業記録でも作る）。項目は差の行ごと。記録は approval create --gate requirement-scope --via chat --quote ... --check row-...=ok だけ（board のボタンは無い）。product-intent.json と作業記録は書き換えず work/approvals/ID/requirement-scope-時刻.json を書く
  approval-scope record --id ID --session ID --request PATH --actor PERSON --evidence PATH --expires-at UTC
  approval-scope check --id ID --session ID --request PATH (read-only; not execution permission)
  approval-scope revoke --id ID --actor PERSON --evidence PATH
  eval prepare [--id ID] [--revision COMMIT] | record --plan PATH --result PATH
  eval compare --baseline PATH --candidate PATH
  release create [--version VERSION] [--stamp-template]
  release normalize --yes
  release baseline --manifest ORIGINAL_UPSTREAM_MANIFEST
  update plan --source RELEASE_DIRECTORY [--baseline ORIGINAL_MANIFEST]
  update apply --plan .harness/updates/PLAN.json --yes
  session start --title TITLE --intent ROUTE --objective OUTCOME [--provider NAME]
  session checkpoint --id ID --summary TEXT --next TEXT [--decision TEXT] [--evidence TEXT]
                     [--blocker TEXT] [--task TASK_ID|none] [--expected-revision SHA256]
                     （1 回の上限: --summary・--next・--decision・--blocker は各 500 字、--evidence は 1000 字。超えたら書かずに拒む。詳しい内容は task・work/evidence/・実行計画に置き、参照だけを書く）
  session close --id ID --outcome completed|blocked|superseded --summary TEXT
                [--verifier-evidence RECEIPT]
  session list
  session resume --id ID --expected-revision SHA256 --summary TEXT --owner-stopped [--correct-completion]
  session claim --id ID   (進行中の作業記録に今の会話を結ぶだけ。状態・resume_epoch は変えない。閉じた作業記録は resume)
  knowledge add --scope product|harness --title TITLE --body TEXT
                --source PATH --applies-to SCOPE --confidence high|medium|low
                [--kind fact|decision|pattern|pitfall] [--review-after YYYY-MM-DD]
                [--verified-at YYYY-MM-DD]   # 出典を実際に確かめた日（省略時は未確認）
`;
}
function help() {
  console.log(helpText());
}

// コマンドに --help か -h が付いている時（例: intake --help、session checkpoint --help）。全体の説明のうち、そのコマンドの行だけを出す。
// コマンドの本体は呼ばない（何も実行しない・ファイルを書かない）。旗（-- で始まる語）の直後の --help・-h は、説明の求めか旗の値かを
// 見分けられないので、本体を動かさずに、説明と断りの文を stderr に出して終了 1 にする（--summary --help を成功と返さない・--write -h で本体を走らせない）。
// 戻り値: "none"（説明の求めは無い）・"clear"（説明の求め）・"after-flag"（旗の直後にあり、説明か旗の値かを見分けられない）。
function helpRequested(args) {
  const asked = args.map((token, index) => (token === "--help" || token === "-h" ? index : -1)).filter((index) => index >= 0);
  if (!asked.length) return "none";
  return asked.some((index) => index > 0 && /^--[^=]+$/.test(args[index - 1]) && args[index - 1] !== "--help") ? "after-flag" : "clear";
}
// 全体の説明を、コマンドごとのまとまり（字下げ 2 つで始まる行と、それに続く深い字下げの行）に分ける。
// 「check | doctor … | context」のように 1 行に並べた名前は、どの名前でも引けるようにする。
function helpEntries() {
  const entries = [];
  let inCommands = false;
  for (const line of helpText().split("\n")) {
    if (/^Commands:\s*$/.test(line)) { inCommands = true; continue; }
    if (!inCommands) continue;
    if (/^ {2}\S/.test(line)) {
      const words = line.trim().split(/\s+/);
      const names = [words[0], ...words.flatMap((word, at) => (word === "|" && /^[a-z][a-z-]*$/.test(words[at + 1] ?? "") ? [words[at + 1]] : []))];
      entries.push({ words, names, lines: [line] });
    } else if (/^ {3,}\S/.test(line) && entries.length) entries.at(-1).lines.push(line);
  }
  return entries;
}
// 1 語目（分かれば 2 語目まで）が合う行を出して true。当たる行が無ければ、全体の説明と断りの文を出して false。
function commandHelp(args, print = console.log) {
  const first = args[0], second = args[1] && !args[1].startsWith("-") ? args[1] : undefined;
  const named = helpEntries().filter((entry) => entry.names.includes(first));
  const narrowed = second ? named.filter((entry) => entry.words[0] === first && entry.words[1] === second) : [];
  const chosen = narrowed.length ? narrowed : named;
  if (!chosen.length) {
    print(helpText());
    console.error(`Harness error: そのコマンドはありません: ${cleanInline(first ?? "").slice(0, 80) || "(無し)"}。上の Commands の一覧から選んでください。`);
    return false;
  }
  print(`${narrowed.length ? `${first} ${second}` : first} の使い方（全体は node tools/harness.mjs --help）:\n${chosen.flatMap((entry) => entry.lines).join("\n")}`);
  return true;
}

const [command = "help", subcommand, ...rest] = process.argv.slice(2);
const options = parseOptions(rest);
// どのコマンドでも、--help・-h が付いていたら説明だけを出す（下の分岐より先に見るので、コマンドの本体は走らない）。
const wantsCommandHelp = ["help", "--help", "-h"].includes(command) ? "none" : helpRequested(process.argv.slice(3));
try {
  if (wantsCommandHelp === "clear") { if (!commandHelp(process.argv.slice(2))) process.exitCode = 1; }
  else if (wantsCommandHelp === "after-flag") {
    commandHelp(process.argv.slice(2), console.error);
    console.error("Harness error: 旗の直後の --help・-h は値と区別できないので、何も実行していない。説明はコマンドのすぐ後に --help（例: node tools/harness.mjs intake --help）。");
    process.exitCode = 1;
  }
  else if (command === "setup") await setup(parseOptions(process.argv.slice(3)));
  // 案件の board。読むことと、人の関門の答えを既存の CLI で記録することだけをする。待ち受けを続け、Ctrl+C で止める。
  // 番号の誤り・使用中など、待ち受けられない時は日本語の理由で終了 2。
  else if (command === "board") {
    try {
      const boardOptions = parseOptions(process.argv.slice(3));
      const unknown = [...boardOptions._, ...Object.keys(boardOptions).filter((key) => !["_", "port"].includes(key))];
      if (unknown.length) throw new Error(`board で指定できるのは --port だけです: ${unknown.join(" ")}`);
      const { parseBoardPort, startProjectBoard } = await import("./lib/project-board-server.mjs");
      const board = await startProjectBoard(root, { port: parseBoardPort(boardOptions.port === true ? "" : boardOptions.port) });
      console.log(`案件の board: ${board.url}`);
      console.log("この URL（#token= の付いたもの）をブラウザーで開いてください。待ち受けは 127.0.0.1 だけです。止めるには Ctrl+C。");
    } catch (error) { console.error(`board: ${redact(error.message)}`); process.exitCode = 2; }
  }
  else if (command === "sync-agent-assets") await syncAgentAssets();
  else if (command === "check") await check();
  else if (command === "doctor") await doctorDatabricks(root, parseOptions(process.argv.slice(3)));
  else if (command === "connect") await connectDatabricks(root, parseOptions(process.argv.slice(3)));
  else if (command === "context") await context(parseOptions(process.argv.slice(3)));
  else if (command === "status") await status(parseOptions(process.argv.slice(3)));
  else if (command === 'project' && ['migration-status','initialize'].includes(subcommand)) {
    if(subcommand==='migration-status' && (options._.length||Object.keys(options).some(k=>k!=='_')))throw new Error('migration-status accepts no arguments.');
    console.log(JSON.stringify(subcommand==='initialize'?await initializeProject(root,options):await migrationStatus(root),null,2));
  }
  else if (command === 'project' && ['check','status','impact'].includes(subcommand)) {
    const config = options.index ? { indexPath: options.index } : {};
    const report = subcommand === 'impact'
      ? await projectImpact(root, Array.isArray(options.id) ? options.id : options.id ? [options.id] : [], config)
      : await inspectProject(root, config);
    console.log(subcommand === 'status' && !options.json ? renderProject(report) : JSON.stringify(report,null,2));
  }
  else if (command === 'project' && ['snapshot','baseline','review-record','stage-check','review-reuse'].includes(subcommand)) {
    const allowed = { snapshot:['policy','actor','context','expected_current','index'], baseline:[], 'review-record':['input','expected_current','expected_review','capture_evidence'], 'stage-check':['stage'],'review-reuse':['stage','from_review'] }[subcommand];
    if (Object.keys(options).some(k=>k!=='_'&&!allowed.includes(k)) || options._.length) throw new Error('Unsupported project lifecycle argument.');
    const report = subcommand==='snapshot' ? await captureProject(root,options)
      : subcommand==='baseline' ? await projectBaseline(root)
      : subcommand==='review-record' ? await recordStageReview(root,options)
      : subcommand==='review-reuse' ? await reviewReuse(root,options)
      : await checkProjectStage(root,options.stage);
    console.log(JSON.stringify(report,null,2));
    if (['baseline','stage-check'].includes(subcommand) && report.status!=='current') process.exitCode=1;
  }
  else if (command === "task" && subcommand === "create") console.log(JSON.stringify(await createTask(root, options), null, 2));
  else if (command === "task" && subcommand === "update") console.log(JSON.stringify(await updateTask(root, options), null, 2));
  else if (command === 'task' && subcommand === 'note') console.log(JSON.stringify(await noteTask(root, options), null, 2));
  else if (command === 'task' && subcommand === 'coverage') {
    if (options._.length || Object.keys(options).some(key => !['_', 'session'].includes(key))) throw new Error('task coverage で指定できるのは --session だけです。');
    console.log(JSON.stringify(await taskCoverage(root, options), null, 2));
  }
  else if (command === 'task' && ['review-context', 'seal', 'reverify'].includes(subcommand)) console.log(JSON.stringify(await taskProofCommand(root, subcommand, options), null, 2));
  else if (command === 'change') throw new Error('0.9.0で編集前の届け出（change record/current/list）は廃止しました。届け出なしで編集し、終了時に作業記録（session checkpoint）または作業ログ（log）へ残してください。');
  else if (command === 'log') {
    const logOptions = parseOptions(process.argv.slice(3));
    if (logOptions._.length || Object.keys(logOptions).some(key => !['_', 'summary', 'file'].includes(key))) throw new Error('log で指定できるのは --summary と --file（複数可）だけです。');
    const files = logOptions.file === undefined ? [] : Array.isArray(logOptions.file) ? logOptions.file : [logOptions.file];
    const entry = await appendWorkLog(root, { summary: logOptions.summary === true ? '' : logOptions.summary, files });
    console.log(entry.path + '\n' + entry.line);
  }
  // 判断の台帳（会話で決まったことの記録）。add の引用の照合の失敗・引数の誤りは終了 1 で台帳を変えない。
  else if (command === 'decision') {
    const { decisionCommand } = await import('./lib/decision-ledger.mjs');
    const result = await decisionCommand(root, subcommand, options);
    console.log(result.text);
    process.exitCode = result.exitCode;
  }
  // 案件の工程（根拠の記録から導いた現在地）。読むだけで何も書かない。--json は projectPhase の結果をそのまま出す。
  else if (command === 'phase') {
    const phaseOptions = parseOptions(process.argv.slice(3));
    if (phaseOptions._.length || Object.keys(phaseOptions).some(key => !['_', 'json'].includes(key)) || (phaseOptions.json !== undefined && phaseOptions.json !== true)) throw new Error('phase で指定できるのは --json（値なし）だけです。');
    const { projectPhase, renderPhaseTable } = await import('./lib/project-phase.mjs');
    const result = await projectPhase(root);
    console.log(phaseOptions.json ? JSON.stringify(result, null, 2) : renderPhaseTable(result));
  }
  else if (command === 'integration' && subcommand === 'check') {
    const result = await checkIntegration(root, options.contract);
    console.log(JSON.stringify(result, null, 2)); if (!result.valid) process.exitCode = 1;
  }
  else if (command === "task" && ["list", "show"].includes(subcommand)) {
    if (subcommand === "show" && !options.id) throw new Error("task show requires --id.");
    // task単位の引継ぎの読取（--handoff）は設計中で、0.9.0には入っていない。黙って無視せず止める。
    if (options.handoff !== undefined) throw new Error("--handoff（task単位の引継ぎの読取）は設計中で、この版にはありません。task show --id だけを使ってください。");
    console.log(JSON.stringify(await listTasks(root, options), null, 2));
  }
  else if (command === "route") await route(parseOptions(process.argv.slice(3)));
  else if (command === "workload" && subcommand === "list") console.log(JSON.stringify(await loadWorkloads(root), null, 2));
  else if (command === "workload" && subcommand === "resolve") {
    if (!options.prompt && !options.workload) throw new Error("workload resolve requires --prompt or --workload.");
    console.log(JSON.stringify(await resolveWorkloads(root, options.prompt ?? "", options), null, 2));
  }
  // 公式 skill の台帳と上書きの再検査。台帳の --check は誤りで 1、recheck は報告だけで 0。
  else if (command === "official-skills") {
    const result = await officialSkillsCommand(root, subcommand, options);
    if (result.stdout) console.log(result.stdout);
    process.exitCode = result.exitCode;
  }
  // 確かめた日を持つ文書・台帳・知見の見直しの期日。知らせるだけで、過ぎた物があっても終了 0。
  else if (command === "freshness") {
    const freshnessOptions = parseOptions(process.argv.slice(3));
    if (freshnessOptions._.length || Object.keys(freshnessOptions).some((key) => !["_", "json", "today"].includes(key))) throw new Error("freshness で指定できるのは --json と --today YYYY-MM-DD だけです。");
    if (freshnessOptions.today !== undefined && typeof freshnessOptions.today !== "string") throw new Error("freshness の --today は YYYY-MM-DD で指定する。");
    const result = await freshnessCommand(root, freshnessOptions);
    console.log(result.stdout);
    process.exitCode = result.exitCode;
  }
  else if (command === "session" && subcommand === "start") {
    const started = await memory.startSession(root, options);
    // 触る範囲の重なり（ほかの会話が持つ作業記録の task の touches と）があれば、パスの行の後に出す。止めない。
    for (const line of await overlapNotices(root, started.id)) console.log(line);
  }
  else if (command === "session" && subcommand === "checkpoint") {
    // 1 回分の欄の長さを入口で検査し、超えたら作業記録を書かずに拒む（駆動役の直接の呼び出しには掛けない）。
    memory.assertCheckpointTextLimits(options);
    const recorded = await memory.checkpointSession(root, options);
    for (const line of await overlapNotices(root, recorded.id)) console.log(line);
  }
  else if (command === "session" && subcommand === "close") await memory.closeSession(root, options);
  else if (command === 'session' && subcommand === 'resume') console.log(JSON.stringify(await memory.resumeSession(root,options),null,2));
  // 進行中の作業記録に今の会話を結ぶだけ（状態・resume_epoch は変えない）。前の持ち主が応答中なら、出力の先頭に注意を置く。
  else if (command === 'session' && subcommand === 'claim') {
    if (options._.length || Object.keys(options).some(key => !['_', 'id'].includes(key))) throw new Error('session claim で指定できるのは --id だけです。');
    if (typeof options.id !== 'string' || !options.id.trim()) throw new Error('session claim には --id <作業記録 ID> が要ります。');
    const claimed = await memory.claimSession(root, { id: options.id.trim() });
    const former = claimed.claim?.previousOwner;
    const notice = former?.state === 'responding' ? `注意: 前の持ち主の会話（${former.provider}）は応答中です（最後に見えた ${seenLabel(former.lastSeen)}）。同じファイルを同時に書かないよう、前の会話を止めるか、作業記録ごとに worktree を分けてください。` : null;
    const overlaps = await overlapNotices(root, claimed.id);
    console.log(JSON.stringify({ ...(notice ? { notice } : {}), ...claimed, ...(overlaps.length ? { overlaps } : {}), path: relative(root, claimed.path).replaceAll('\\', '/') }, null, 2));
  }
  else if (command === "session" && subcommand === "list") await listSessions();
  else if (command === "knowledge" && subcommand === "add") await memory.addKnowledge(root, options);
  else if (command === "intake" && subcommand === "create") await createIntake(root, await intakeCreateOptions(root, options));
  // 骨子の台帳（intake brief set / remove / show）と、骨子の合意の後の展開（intake expand）。
  else if (command === "intake" && subcommand === "brief") {
    const action = options._[0];
    const allowed = { set: ["id", "item", "answer", "via", "quote", "source", "key", "ask", "actor", "file"], remove: ["id", "item", "key"], show: ["id"], outline: ["id", "file", "show"] }[action];
    if (options._.length !== 1 || !allowed) throw new Error("intake brief は set・remove・show・outline のどれかです（intake brief set --id ID --file docs/product/intake/ID/answers.json、intake brief outline --id ID --file docs/product/intake/ID/outline.json、intake brief show --id ID）。");
    const unknown = Object.keys(options).filter((key) => !["_", ...allowed].includes(key));
    if (unknown.length) throw new Error(`intake brief ${action} で指定できるのは ${allowed.map((key) => `--${key}`).join("・")} だけです（知らない引数: ${unknown.map((key) => `--${key.replaceAll("_", "-")}`).join("、")}）。`);
    if (typeof options.id !== "string" || options.id === "") throw new Error(`intake brief ${action} には --id <依頼の ID> を 1 つ指定してください。`);
    const { _, ...input } = options;
    if (action === "outline") {
      // 整理した骨子: --file <JSON のパス>（記録する）か --show（読む）のどちらか 1 つ。
      if (options.show !== undefined && options.show !== true) throw new Error("intake brief outline の --show は値を取りません。");
      if ((options.show === true) === (options.file !== undefined)) throw new Error("intake brief outline には --file <JSON のパス>（記録する）か --show（読む）のどちらか 1 つを指定してください（例: intake brief outline --id ID --file docs/product/intake/ID/outline.json）。");
      if (options.show === true) await showIntakeBriefOutline(root, { id: input.id });
      else await setIntakeBriefOutline(root, { id: input.id, file: input.file });
    }
    else if (action === "set") await setIntakeBrief(root, input);
    else if (action === "remove") await removeIntakeBrief(root, input);
    else await showIntakeBrief(root, input);
  }
  else if (command === "intake" && subcommand === "expand") {
    const unknown = [...options._, ...Object.keys(options).filter((key) => !["_", "id"].includes(key)).map((key) => `--${key.replaceAll("_", "-")}`)];
    if (unknown.length) throw new Error(`intake expand で指定できるのは --id だけです（知らない引数: ${unknown.join("、")}）。`);
    if (typeof options.id !== "string" || options.id === "") throw new Error("intake expand には --id <依頼の ID> を 1 つ指定してください。");
    await expandIntake(root, { id: options.id });
  }
  else if (command === "intake" && subcommand === "answer") await answerIntake(root, options);
  else if (command === "intake" && subcommand === "approve") await approveIntake(root, options);
  else if (command === "intake" && subcommand === "show") await showIntake(root, options);
  else if (command === "intake" && subcommand === "question") {
    const allowed = ["id", "question", "owner", "issue", "category"];
    if (options._.length !== 1 || options._[0] !== "add") throw new Error("intake question は add だけです（intake question add --id ID --question TEXT [--owner human|agent] [--issue ISS-NN] [--category 小文字]）。");
    const unknown = Object.keys(options).filter((key) => !["_", ...allowed].includes(key));
    if (unknown.length) throw new Error(`intake question add で指定できるのは ${allowed.map((key) => `--${key}`).join(" と ")} だけです（知らない引数: ${unknown.map((key) => `--${key.replaceAll("_", "-")}`).join("、")}）。`);
    if (typeof options.id !== "string" || options.id === "") throw new Error("intake question add には --id <依頼の ID> を 1 つ指定してください。");
    await addIntakeQuestion(root, { id: options.id, question: options.question, owner: options.owner, issue: options.issue, category: options.category });
  }
  else if (command === "requirements" && subcommand === "new") {
    if (options._.length || Object.keys(options).some((key) => !["_", "unit", "title"].includes(key))) throw new Error("requirements new で指定できるのは --unit と --title だけです。");
    console.log(JSON.stringify(await createRequirementDocument(root, { unit: options.unit, title: options.title }), null, 2));
  }
  // ID ごとの設計の文書（要件の承認の後に、21 にある ID を受けて作る。採番しない）。
  else if (command === "design" && subcommand === "new") {
    if (options._.length || Object.keys(options).some((key) => !["_", "id", "title", "session"].includes(key))) throw new Error("design new で指定できるのは --id と --title と --session だけです（design new --id FN-NN|UI-NN|RP-NN|BT-NN|IF-NN --title \"題\" [--session <作業記録>]）。");
    if (options.session !== undefined && (typeof options.session !== "string" || !options.session)) throw new Error("design new の --session には作業記録の ID を 1 つ指定してください。");
    if (typeof options.id !== "string" || !options.id) throw new Error("design new には --id <21 にある ID> を 1 つ指定してください。");
    const { createDesignDocument } = await import("./lib/design-documents.mjs");
    console.log(JSON.stringify(await createDesignDocument(root, { id: options.id, title: options.title, ...(options.session !== undefined ? { session: options.session } : {}) }), null, 2));
  }
  else if (command === "requirements" && subcommand === "id") {
    if (options._.length || Object.keys(options).some((key) => !["_", "kind", "count", "kinds"].includes(key))) throw new Error("requirements id で指定できるのは --kind と --count、または --kinds だけです。");
    // --kinds は複数の種類を 1 回で採る（出力は 1 行）。--kind・--count は今までどおり。
    if (options.kinds !== undefined) {
      if (options.kind !== undefined || options.count !== undefined) throw new Error("requirements id の --kinds は --kind・--count と一緒に指定できません。");
      console.log(JSON.stringify(await allocateRequirementIds(root, { kinds: options.kinds })));
    }
    else console.log(JSON.stringify(await allocateRequirementIds(root, { kind: options.kind, count: options.count ?? 1 }), null, 2));
  }
  // 試作の画面へのリンクの記録（.harness/runtime/prototype-links.json。Git の外）。正本と表示は変えない。
  else if (command === "requirements" && subcommand === "prototype") {
    const [action, ...extra] = options._;
    const allowed = { set: ["screen", "url"], clear: [], show: [] }[action];
    if (!allowed || extra.length) throw new Error("requirements prototype は set・clear・show のどれか 1 つです（requirements prototype set --screen <画面 ID> --url <URL> | clear | show）。");
    const unknown = Object.keys(options).filter((key) => !["_", ...allowed].includes(key));
    if (unknown.length) throw new Error(`requirements prototype ${action} で指定できるのは ${allowed.length ? allowed.map((key) => `--${key}`).join(" と ") : "引数なし"} です（知らない引数: ${unknown.map((key) => `--${key.replaceAll("_", "-")}`).join("、")}）。`);
    const { clearPrototypeLinks, setPrototypeLink, showPrototypeLinks } = await import("./lib/requirements-prototype.mjs");
    const result = action === "set" ? await setPrototypeLink(root, { screen: options.screen, url: options.url })
      : action === "clear" ? await clearPrototypeLinks(root)
      : await showPrototypeLinks(root);
    console.log(JSON.stringify(result, null, 2));
  }
  else if (command === "requirements" && subcommand === "fill") {
    if (options._.length || Object.keys(options).some((key) => !["_", "file", "tier"].includes(key))) throw new Error("requirements fill で指定できるのは --file と --tier だけです。");
    if (options.tier !== undefined && !["2", "3"].includes(String(options.tier))) throw new Error("requirements fill の --tier は 2 か 3 です（省くと依頼の段）。");
    if (typeof options.file !== "string" || options.file === "") throw new Error("requirements fill には --file <依頼の記録のフォルダーの JSON> を 1 つ指定してください。");
    const { fillRequirements } = await import("./lib/requirements-fill.mjs");
    const result = await fillRequirements(root, { file: resolve(process.cwd(), options.file), ...(options.tier !== undefined ? { tier: Number(options.tier) } : {}) });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === "already") console.error("同じ入力を前に入れています。文書も番号の記録も変えていません。");
    if (result.check.errors) { console.error(`要件の正本の点検: 失敗 ${result.check.errors} 件（${result.check.codes.join("、")}）。${result.status === "already" ? "行は入れ直していません。" : "行は入れました。"}残りは next の手で直します。`); process.exitCode = 1; }
  }
  else if (command === "requirements" && subcommand === "renumber") {
    if (options._.length || Object.keys(options).some((key) => !["_", "write", "move"].includes(key))) throw new Error("requirements renumber で指定できるのは --write と --move だけです。");
    if (options.write !== undefined && options.write !== true) throw new Error("requirements renumber の --write は値を取りません。");
    if (options.move !== undefined && (typeof options.move !== "string" || options.move === "")) throw new Error("requirements renumber の --move には、動かす側の要求の文書のパスを 1 つ指定してください。");
    const { renumberRequirements, renumberSummary } = await import("./lib/requirements-renumber.mjs");
    const result = await renumberRequirements(root, { write: Boolean(options.write), ...(options.move !== undefined ? { move: options.move } : {}) });
    console.log(JSON.stringify(result, null, 2));
    for (const line of renumberSummary(result, { write: Boolean(options.write) })) console.error(line);
    if (result.undecided.length) process.exitCode = 1;
  }
  else if (command === "requirements" && ["views", "check", "import", "reflect"].includes(subcommand)) {
    const allowed = { views: ["tier", "write"], check: ["tier"], import: ["tier", "file", "board_receipt"], reflect: ["tier"] }[subcommand];
    if (options._.length || Object.keys(options).some((key) => !["_", ...allowed].includes(key))) throw new Error(`requirements ${subcommand} で指定できるのは ${allowed.map((key) => `--${key.replaceAll("_", "-")}`).join(" と ")} だけです。`);
    if (!["2", "3"].includes(String(options.tier))) throw new Error(`requirements ${subcommand} には --tier 2 か --tier 3 を 1 つだけ指定してください（依頼の段。点検の結果の表示も段で変わる）。`);
    const tier = Number(options.tier);
    const dir = join(root, REQUIREMENTS_SET_DIRECTORY);
    // 骨子の合意の前の依頼がある案件で、要件の正本の組がまだ無い時（骨子の合意の後に intake expand が作る）: 組を作らせる断りではなく、
    // 合意の前に書かれた文書（設計の文書・実行計画）の失敗と、骨子の段の次の手を出す。
    let beforeSet = false;
    if (subcommand === "check" && !(await exists(dir))) {
      const { writtenBeforeBrief } = await import("./lib/intake-brief.mjs");
      const brief = await writtenBeforeBrief(root);
      if (brief.intakes.length) {
        beforeSet = true;
        console.log(JSON.stringify({ errors: brief.errors, notices: [] }, null, 2));
        console.error(`要件の正本の組（${REQUIREMENTS_SET_DIRECTORY}）はまだありません（骨子の合意の後に intake expand が作る）。${brief.errors.length ? `骨子の合意の前に書かれた文書: 失敗 ${brief.errors.length} 件（written-before-brief）。` : ""}`);
        for (const line of requirementsNextSteps(brief.errors.map((entry) => entry.code), tier, { brief: brief.intakes })) console.error(line);
        if (brief.errors.length) process.exitCode = 1;
      }
    }
    if (beforeSet) { /* 上で骨子の段の次の手を出した（組がまだ無いので、組の点検はしない） */ }
    else if (subcommand !== "import" && !(await exists(dir))) throw new Error(`要件の正本の組（${REQUIREMENTS_SET_DIRECTORY}）がありません。requirements ${subcommand} は形 3 の正本の組がある案件だけで使えます。`);
    if (subcommand === "views" && options.write !== undefined && options.write !== true) throw new Error("requirements views の --write は値を取りません。");
    // 取り込み済みで、まだ正本に写していない答え（件数。数えられない時は 0。知らせの失敗では止めない）。
    const unreflectedCount = async () => { try { return (await (await import("./lib/requirements-reflect.mjs")).pendingReflect(root, { tier })).length; } catch { return 0; } };
    const unreflectedNotice = async (count) => { const line = (await import("./lib/requirements-reflect.mjs")).pendingReflectNotice(count, tier); if (line) console.error(line); };
    if (beforeSet) { /* 済み */ }
    else if (subcommand === "reflect") {
      // 読むだけ。取り込みの出力の reflect と同じ形で、まだ写していない物だけを出す。
      const { pendingReflect, NOTHING_TO_REFLECT_TEXT } = await import("./lib/requirements-reflect.mjs");
      const reflect = await pendingReflect(root, { tier });
      console.log(JSON.stringify({ count: reflect.length, reflect }, null, 2));
      if (!reflect.length) console.error(NOTHING_TO_REFLECT_TEXT);
    }
    else if (subcommand === "views" && options.write) {
      const result = await writeRequirementViews(dir, { tier });
      // tell は人にそのまま伝える文（図のある頁の絶対パス。回答の画面の「図で全体を見る」を指す）、next は AI への決まり（文は表示の道具が持つ）。
      // 回答の画面を渡す文（ファイルで開く形。AI は board を起動しない）を tell・next の先頭に置き、図の案内を後ろに続ける（同じファイルの場所は 1 度だけ言う）。
      // 画面があるのに画面の移り変わりの行が無い間は出さない（図の無い画面を人に渡さない。next の先頭に、表を書く手が出る）。
      // 承認できる状態なら、回答の画面と図の案内の代わりに、承認を求める文を出す（承認の 1 枚に図も入っている。止めない確かめが残る画面は、その文が添える）。
      // 承認を頼んでも道具が記録を断る物が残る間は、人に何も頼まず、AI が先に済ませる事だけを出す。
      const approvable = new Set((result.guide?.approvals ?? []).filter((sheet) => sheet.canApprove === true).map((sheet) => sheet.path));
      const problems = approvable.size ? await (await import("./lib/intake.mjs")).approvalRequestProblems(root, { paths: approvable }) : [];
      const request = screenFlowMissing(result.guide) ? {} : approvalRequestMessages(result.guide, (path) => resolve(dir, "表示", path), { approved: await approvedUnitPaths(root), figures: figureKindsText(result.guide), problems, tier });
      const screenGuide = screenFlowMissing(result.guide) || request.next ? {} : answerScreenMessages({ ...result.guide, tier }, (path) => resolve(dir, "表示", path));
      const figureGuide = request.next ? request : figureGuideMessages(result.guide, (path) => resolve(dir, "表示", path), { screenTold: Boolean(screenGuide.tell) });
      const joined = (key, separator) => [screenGuide[key], figureGuide[key]].filter(Boolean).join(separator);
      const guide = { ...(joined("tell", "\n") ? { tell: joined("tell", "\n") } : {}), ...(joined("next", " ") ? { next: joined("next", " ") } : {}) };
      const unreflected = await unreflectedCount();
      console.log(JSON.stringify({ written: result.written.length, removed: result.removed, ...guide, ...(unreflected ? { unreflected } : {}) }, null, 2));
      await unreflectedNotice(unreflected);
      // 出どころの分からない文書が残る間（骨子の合意と展開の前）: stderr の先頭にその次の手を出し、下の止めの知らせから
      // 雛形を埋める手と「回答の画面はまだ渡さない」を外す（表示を作ること自体と終了コードは変えない。読めない時は今までの文のまま）。
      let unowned = null;
      try { unowned = (await (await import("./lib/intake-brief.mjs")).writtenBeforeBrief(root)).unowned ?? null; } catch { /* 知らせの失敗では止めない */ }
      if (unownedPending(unowned)) console.error(setWithoutIntakeLine(unowned));
      // 回答の画面の止め（AI が埋める物が残るまとまりの問いを出さなかった）。終了コードは 0 のまま（views --write; check の順を保つ）。
      for (const line of answerHoldNotice(result.held, tier, { unowned })) console.error(line);
    } else if (subcommand === "views") {
      const difference = await compareRequirementViews(dir, { tier });
      console.log(JSON.stringify(difference, null, 2));
      if (difference.missing.length || difference.stale.length || difference.extra.length) {
        console.error("表示/ が正本から作り直した物と違います。requirements views --write で作り直してください。");
        process.exitCode = 1;
      }
    } else if (subcommand === "check") {
      // 骨子の合意の前に書かれた文書（written-before-brief）。依頼の記録と work/approvals を読むので、ここで足す（表示/ と 点検の結果.md には入れない）。
      const { writtenBeforeBrief } = await import("./lib/intake-brief.mjs");
      const brief = await writtenBeforeBrief(root);
      // 製品の 1 件目で合意の前に書いた文書がある時は、組の点検（雛形・表示・文法）を走らせず、その失敗と次の手を出さない
      // （会話の終わりの点検と同じ。合意の前の文書を埋めて点検を通す向きの文を、骨子の次の手と一緒に出さない）。終了コードは 1 のまま。
      const briefOnly = brief.first && brief.errors.length > 0;
      const result = briefOnly ? { errors: [], notices: [] } : await checkRequirementSet(dir, { tier });
      // 承認の要確認（承認した取り出しが承認の後に変わった）。work/approvals を読むので、表示/ と 点検の結果.md には入れず、ここで足す。
      // 承認の後に製品全体の決まりの行が足されただけの時は、失敗にせず知らせ（notices）に出す。
      // 要確認の依頼が 2 件以上ある時は、同じ差を依頼の数だけ並べずに、まとめて確かめる道を stderr に 1 行で案内する（JSON の形は変えない）。
      let together = null;
      if (!briefOnly) { const scope = await approvalScopeFindings(root); result.errors.push(...scope.errors); result.notices.push(...scope.notices); together = scope.together; }
      result.errors.unshift(...brief.errors);
      // 出どころの分からない組（依頼の記録も承認も無い形 3 の文書が、骨子の段の依頼を作った時に既にあった）がある間: 知らせ（失敗ではない）を
      // notices の先頭に足し、stderr の先頭にその次の手を出す。雛形を埋める次の手は出さない（失敗の一覧と終了コードは今までどおり）。
      const unowned = brief.unowned ?? null;
      if (unowned) {
        result.notices.unshift({ code: SET_WITHOUT_INTAKE_CODE, document: null, line: null, id: null, intake: unowned.intake, detail: setWithoutIntakeStep(unowned.count) });
      }
      const unreflected = briefOnly ? 0 : await unreflectedCount();
      console.log(JSON.stringify(unreflected ? { ...result, unreflected } : result, null, 2));
      if (unowned) console.error(setWithoutIntakeLine(unowned));
      await unreflectedNotice(unreflected);
      if (result.errors.length) {
        const codes = [...new Set(result.errors.map((entry) => entry.code))];
        console.error(`要件の正本の点検: 失敗 ${result.errors.length} 件（${codes.join("、")}）。`);
        // code のまとまりごとの次の手（骨子の合意の前の依頼がある時は「骨子の問いを人に出して止まる」を先に。AI が埋める物が残る時は「回答の画面はまだ渡さない」も）。
        for (const line of requirementsNextSteps(codes, tier, { brief: brief.intakes, unowned, errors: result.errors })) console.error(line);
        if (together) { console.error(`要確認のまとめ: ${together.summary}。`); console.error(together.line); }
        if (briefOnly) console.error(BEFORE_BRIEF_ONLY_NOTE);
        process.exitCode = 1;
      } else {
        // 失敗が無くても、骨子の合意の前の依頼がある時は次の手を知らせる（終了コードは 0 のまま）。
        for (const line of requirementsNextSteps([], tier, { brief: brief.intakes, unowned })) console.error(line);
      }
    } else {
      if (typeof options.file !== "string" || options.file === "") throw new Error("requirements import には --file <回答の画面の書き出しの JSON> を 1 つ指定してください。");
      // --board-receipt がある時だけ道は board（board の受領と書き出しを照らし合わせる）。無ければ file の控え。
      if (options.board_receipt !== undefined && (typeof options.board_receipt !== "string" || options.board_receipt === "")) throw new Error("requirements import の --board-receipt には board の受領の JSON のパスを 1 つ指定してください。");
      const board = typeof options.board_receipt === "string";
      const result = await importAnswerExport(root, { file: resolve(process.cwd(), options.file), tier, ...(board ? { road: "board", receipt: resolve(process.cwd(), options.board_receipt) } : {}) });
      console.log(JSON.stringify(result, null, 2));
      if (result.status === "already") console.error(`取り込み済みです（書き出しの印 ${result.exportSha}）。回答の記録には足していません。`);
    }
  }
  else if (command === "delivery") {
    try {
      const report = await deliveryCommand(root, subcommand, rest);
      console.log(JSON.stringify(report, null, 2));
      if (report.findings?.length) process.exitCode = 1;
    } catch { console.error("品質契約または引数を読み取れません。外部接続・記載commandの実行は行いません。"); process.exitCode = 2; }
  }
  else if (command === "testspec") {
    try {
      const result = await testSpecCommand(root, subcommand, rest);
      console.log(result.text);
      process.exitCode = result.exitCode;
    } catch (error) { console.error(`テスト仕様: ${redact(error.message)} 外部接続・記載commandの実行は行いません。`); process.exitCode = 2; }
  }
  // 設計書の作り直し。手順は docs/harness/operations/DOCUMENT_REFORMAT.md。
  else if (command === "docs") {
    const result = MIGRATE_SUBCOMMANDS.includes(subcommand) ? await documentMigrateCommand(root, subcommand, rest) : await documentReformatCommand(root, subcommand, rest);
    if (result.stdout) console.log(result.stdout);
    if (result.stderr) console.error(result.stderr);
    process.exitCode = result.exitCode;
  }
  // 審判。run の fail ありは 1、拒否・stale・引数の誤りは 2。
  else if (command === "verdict") {
    try {
      const result = await runVerdictCommand(root, subcommand, rest);
      console.log(result.text);
      process.exitCode = result.exitCode;
    } catch (error) { console.error(`審判: ${redact(error.message)}`); process.exitCode = 2; }
  }
  // 駆動役。0 = 人の確認待ち・--once・--dry-run、1 = 止まって人へ、引数・読み取りの失敗は 2。
  else if (command === "drive") {
    try {
      const result = await runDriveCommand(root, [subcommand, ...rest].filter((value) => value !== undefined));
      console.log(result.text);
      process.exitCode = result.exitCode;
    } catch (error) { console.error(`駆動役: ${redact(error.message)}`); process.exitCode = 2; }
  }
  // ベンチマーク。合格率が --min-pass 未満なら 1、引数・解析・接続の失敗は 2。--fixture 以外は SQL warehouse で SELECT だけを実行する。
  else if (command === "benchmark") {
    try {
      const result = await runBenchmarkCommand(root, subcommand, rest);
      console.log(result.text);
      process.exitCode = result.exitCode;
    } catch (error) { console.error(`ベンチマーク: ${redact(error.message)}`); process.exitCode = 2; }
  }
  // Lakeflow expectations。failed_records の合計が --max-failed を超えれば 1、update が無い・読めない・引数の誤りは 2。pipeline の更新は起こさない。
  else if (command === "expect") {
    try {
      const result = await runExpectCommand(root, subcommand, rest);
      console.log(result.text);
      process.exitCode = result.exitCode;
    } catch (error) { console.error(`expectations: ${redact(error.message)}`); process.exitCode = 2; }
  }
  else if (command === "scaffold" && subcommand === "plan") await planScaffold(root, options);
  else if (command === "scaffold" && subcommand === "apply") await applyScaffold(root, options);
  else if (command === "loop" && subcommand === "init") await initLoop(root, options);
  else if (command === "loop" && subcommand === "show") await showLoop(root, options);
  else if (command === "loop" && subcommand === "run") await runLoopIteration(root, options);
  else if (command === "loop" && subcommand === "record") await recordLoop(root, options);
  else if (command === "loop" && subcommand === "gate") await setLoopGate(root, options);
  else if (command === "loop" && subcommand === "approve") await approveLoopGate(root, options);
  else if (command === "loop" && subcommand === "stop") await stopLoop(root, options);
  else if (command === 'evidence' && subcommand === 'hashes') {
    if (options._.length || Object.keys(options).some(k=>!['_','path'].includes(k))) throw new Error('evidence hashes accepts only repeated --path.');
    console.log(JSON.stringify(await hashArtifacts(root,Array.isArray(options.path)?options.path:[options.path]),null,2));
  }
  else if (command === "evidence" && subcommand === "seal") await sealEvidence(root, options);
  else if (command === "deployment") {
    const record = await deploymentCommand(root, subcommand, rest);
    console.log(JSON.stringify(record, null, 2));
    if (subcommand === "simulate" && record.status !== "simulated-success") process.exitCode = 1;
  }
  else if (command === "approval" && subcommand === "create") await createApproval(root, options);
  // 承認した範囲の確かめを、要確認の依頼の全部についてまとめて行う頁（--all。作業記録を指定しない）。--write が無ければ要約の JSON だけ。
  else if (command === "approval" && subcommand === "page" && options.all !== undefined) {
    const unknown = [...options._, ...Object.keys(options).filter((key) => !["_", "session", "gate", "artifact", "ui_contract", "write", "all"].includes(key)).map((key) => `--${key.replaceAll("_", "-")}`)];
    if (unknown.length) throw new Error(`approval page --all で指定できるのは --gate requirement-scope・--all・--write だけです（知らない引数: ${unknown.join("、")}）。`);
    if (options.all !== true) throw new Error("approval page の --all は値を取りません。");
    if (options.gate !== "requirement-scope") throw new Error("approval page の --all は、承認した範囲の確かめ（--gate requirement-scope）だけで使います。ほかの関門は --session で作業記録を 1 つ指定します。");
    if (options.session !== undefined || options.artifact !== undefined || options.ui_contract !== undefined) throw new Error("approval page の --all（要確認の依頼をまとめて確かめる）は、--session・--artifact・--ui-contract と一緒に指定できません。");
    if (options.write !== undefined && options.write !== true) throw new Error("approval page の --write は値を取りません。");
    const { buildScopeTogetherPage, scopeTogetherPagePath, writeScopeTogetherPage } = await import("./lib/requirement-scope-together.mjs");
    const { SCOPE_TOGETHER_CREATE_COMMAND } = await import("./lib/requirements-approval.mjs");
    const togetherSummary = (page, path) => ({ gate: page.gate, label: page.label, version: page.version, requests: page.members.map((member) => member.session),
      excluded: page.excluded.map((entry) => ({ session: entry.session, reason: entry.detail, next: entry.next })), files: page.files.length,
      omitted: page.files.filter((file) => file.text === null).length, items: page.items.length, path });
    if (options.write) {
      const written = await writeScopeTogetherPage(root);
      const page = written.page;
      // tell は人にそのまま伝える文（頁の場所・答え方・1 回の答えで何件ぶんになるか）。next は AI への決まり。
      console.log(JSON.stringify({ ...togetherSummary(page, written.path), spec: written.specPath, written: true,
        tell: [
          `同じ変更が、承認済みの依頼 ${page.members.length} 件に関わっています。1 枚にまとめたので、次のファイルをブラウザーで開いて確かめてください: ${resolve(root, written.path)}`,
          `項目ごとに ○・×・？ を、項目の ID と一緒に会話で答えてください。1 回の答えで、${page.members.length} 件ぶんをまとめて確かめたことになります。`,
          ...(page.excluded.length ? [`ほかに ${page.excluded.length} 件の依頼は、この頁では確かめられないので、別に確かめます（理由は頁の「この頁でまとめて確かめない依頼」にあります）。`] : []),
        ].join("\n"),
        next: `tell の文を人に伝えて止まる。人が頁を見た後の言葉で、全部の項目が ○ の時だけ ${SCOPE_TOGETHER_CREATE_COMMAND}（項目は ${page.items.length} 件。× か ？ があれば記録しない）。`
          + (page.excluded.length ? `まとめて確かめない依頼は、excluded の next のとおりに別に進める。` : "") }, null, 2));
    } else {
      const page = await buildScopeTogetherPage(root);
      console.log(JSON.stringify({ ...togetherSummary(page, scopeTogetherPagePath(page.version)), written: false }, null, 2));
    }
  }
  // 関門の判断の頁。--write が無ければ要約の JSON だけ（何も書かない）。--write で控えの頁（静的な HTML）と見せる物の指定を書く。
  else if (command === "approval" && subcommand === "page") {
    const allowed = ["session", "gate", "artifact", "ui_contract", "write"];
    const unknown = [...options._, ...Object.keys(options).filter((key) => !["_", ...allowed].includes(key)).map((key) => `--${key.replaceAll("_", "-")}`)];
    if (unknown.length) throw new Error(`approval page で指定できるのは --session・--gate・--artifact（複数可）・--ui-contract・--write だけです（知らない引数: ${unknown.join("、")}）。`);
    for (const key of ["session", "gate", "ui_contract"]) if (options[key] !== undefined && typeof options[key] !== "string") throw new Error(`approval page の --${key.replaceAll("_", "-")} には値を 1 つ指定してください。`);
    if (options.artifact === true || (Array.isArray(options.artifact) && options.artifact.some((value) => value === true))) throw new Error("approval page の --artifact には見せる物のパスを指定してください。");
    if (options.write !== undefined && options.write !== true) throw new Error("approval page の --write は値を取りません。");
    const { buildDecisionPage, writeDecisionPage } = await import("./lib/decision-page.mjs");
    const { decisionPagePath } = await import("./lib/approval.mjs");
    const pageOptions = { session: options.session, gate: options.gate, artifact: options.artifact, ui_contract: options.ui_contract };
    const summary = (page, path) => ({ session: page.session, gate: page.gate, label: page.label, version: page.version, files: page.files.length,
      omitted: page.files.filter((file) => file.text === null).length, items: page.items.length, path });
    if (options.write) {
      const written = await writeDecisionPage(root, pageOptions);
      // 骨子の 1 枚: tell は人にそのまま伝える文（頁の場所・答え方・かなり初期の「やることの確認」であることの 3 つ。手順の文書には同じ文を持たず、ここだけに置く）。
      // AI への決まり（tell だけを伝えて止まる・会話に ○× を書かせない）と、貼られた後の手は next に出す。
      // tell の頁の場所は、人がそのままブラウザーで開ける絶対パス（出力の path は、案件の根からの相対パスのまま）。
      // 骨子の合意が今の版で済んでいる時は、答えを求める文を出さない（頁の中身と版は同じ。合意は済んでいる事と、今の状態に合う次の段を言う）。
      let briefAgreed = null;
      if (written.page.gate === "brief") {
        const { briefNextStep, briefStatus, intakeForSession, readBriefAgreement } = await import("./lib/intake-brief.mjs");
        const manifest = await intakeForSession(root, written.page.session);
        const agreement = manifest ? await readBriefAgreement(root, manifest) : null;
        if (agreement?.state === "valid") {
          briefAgreed = { tell: [
            `この骨子は合意済みです（合意の記録: ${agreement.decidedAt ?? "日時なし"}）。合意した時と同じ中身の頁を作り直しました: ${resolve(root, written.path)}`,
            "もう一度答えていただく必要はありません。",
          ].join("\n"),
            next: `骨子の合意は今の版で済んでいる（${agreement.path}）。人に答えを求め直さない（tell は、人が頁を見直したい時だけ伝える）。次の手: ${briefNextStep(manifest, briefStatus(manifest), agreement)}` };
        }
      }
      const briefNext = briefAgreed ?? (written.page.gate !== "brief" ? {} : { tell: [
        `骨子の 1 枚を作りました。次のファイルをブラウザーで開いてください: ${resolve(root, written.path)}`,
        "頁の中で項目ごとに選び、一番下の「答えをまとめる」と「コピー」を押して、できた文（1 行）をそのままこの会話に貼ってください。",
        "これは、かなり初期の「やることの確認」です。合意の後に、細かい要件を、選んで答える画面で確かめます。",
      ].join("\n"),
        next: `tell の文だけを人に伝えて止まる（文を足さない。会話に ○× を書かせない。頁の中身を会話に写さない）。人が答えを会話に貼ったら approval create --session ${written.page.session} --gate brief --via chat --from-reply（道具が人の発言から読む。AI は ○× を書き写さない）。` });
      console.log(JSON.stringify({ ...summary(written.page, written.path), spec: written.specPath, written: true, ...briefNext }, null, 2));
    } else {
      const page = await buildDecisionPage(root, pageOptions);
      console.log(JSON.stringify({ ...summary(page, decisionPagePath(page.session, page.gate, page.version)), written: false }, null, 2));
    }
  }
  else if (command === "approval-scope") {
    const result = await scopeCommand(root, subcommand, rest);
    console.log(JSON.stringify(result, null, 2));
    if (subcommand === "check" && !result.eligibleForReuse) process.exitCode = 1;
  }
  else if (command === "eval" && subcommand === "prepare") await prepareEvaluation(root, options);
  else if (command === "eval" && subcommand === "record") await recordEvaluation(root, options);
  else if (command === "eval" && subcommand === "compare") { const report = await compareEvaluations(root, options); console.log(JSON.stringify(report, null, 2)); if (!report.promotable) process.exitCode = 1; }
  else if (command === "release" && subcommand === "create") {
    if (options.stamp_template && await exists(join(root, "product.config.json"))) throw new Error("--stamp-template is for the harness source repository, not an initialized downstream product.");
    const release = await createRelease(root, options);
    if (options.stamp_template) {
      await atomicWriteJson(join(root, "harness", "base-release.json"), release.manifest);
      console.log("harness/base-release.json stamped; review and include it in the template release commit.");
    }
  }
  else if (command === "release" && subcommand === "baseline") await registerBaseline(root, options);
  // 基盤の決め事（platform.config.json）。init/update/import は利用者の判断の記録（--actor --evidence）が要る。check は配備前の確認（読み取りだけ）。
  else if (command === "platform") {
    if (subcommand === "init") await platformInit(root, options);
    else if (subcommand === "update") await platformUpdate(root, options);
    else if (subcommand === "import") await platformImport(root, options);
    else if (subcommand === "show") { if (options._.length || Object.keys(options).some(key => key !== "_")) throw new Error("platform show は引数を取りません。"); await platformShow(root); }
    else if (subcommand === "check") {
      // 出す版が履歴に残っているかの要約。チェック自身が書く証拠（work/evidence/deployments/）を未コミットとして数えないよう、
      // チェックの前に読み、チェックが戻った後（合格・不合格とも）に標準エラーへ出す。標準出力の JSON・合否・終了コード・記録は変えない。
      const gitSummary = summarizeGitState(root);
      await platformCheck(root, options);
      try { console.error(gitSummary); } catch { /* 要約の表示の失敗で platform check の結果を変えない */ }
    }
    else throw new Error("platform init|update|import|show|check のどれかを指定してください。");
  }
  // 出す版が履歴に残っているか（未コミット・HEAD・リモート・未 push）を示す。読み取りだけで、状態にかかわらず終了コード 0。
  else if (command === "git-state") {
    const gitOptions = parseOptions(process.argv.slice(3));
    if (gitOptions._.length || Object.keys(gitOptions).some((key) => !["_", "json"].includes(key))) throw new Error("git-state で指定できるのは --json だけです。");
    const state = readGitState(root);
    console.log(gitOptions.json ? JSON.stringify(state, null, 2) : renderGitState(state));
  }
  else if (command === "release" && subcommand === "normalize") await normalizeManagedText(root, options);
  else if (command === "update" && subcommand === "plan") await planUpdate(root, options);
  else if (command === "update" && subcommand === "apply") await applyUpdate(root, options);
  else if (command === "help" || command === "--help" || command === "-h") help();
  else throw new Error(`Unknown command: ${command} ${subcommand ?? ""}. Run --help.`);
} catch (error) {
  console.error(`Harness error: ${error.message}`);
  process.exitCode = 1;
}
