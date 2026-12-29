// ハーネス更新後の検査とレポート。
// apply が成功した後、lock の外で呼ぶ。読取り中心で、子プロセスは案件側（hash 照合済み）の
// tools/agent-hook.mjs（context / policy）と tools/harness.mjs check だけ。試験は実行しない。
// 結果は助言（advisory）であり、受入の認定ではない。不合格でも apply の成功は取り消さない。
// --source 側のコードは import・実行しない。import する lib は最小にする（--target 経路で写す一覧に載る）。
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { atomicWrite, exists, readJson, timestamp } from "./shared.mjs";
import { sessionRecords } from "./session-state.mjs";
import { instructionAssets, agentAssets } from "./assets.mjs";
import { versionCompare } from "./distribution.mjs";

export const REPORT_DIRECTORY = "work/evidence/harness-updates";
const STATUS = { pass: "合格", fail: "不合格", "not-run": "未確認" };
const SESSION_STATUSES = ["active", "completed", "blocked", "superseded"];
const PHASES = ["define", "mock", "design", "plan", "implement", "verify", "review", "release"];
const GATED_PHASES = ["implement", "verify", "release"];
const HOOK_TIMEOUT_MS = 10_000;
const CHECK_TIMEOUT_MS = 180_000;
const RESUME_STEP = "新しい会話（context）で作業記録（work/sessions/）とこの更新レポートを読み直してから再開する。古い会話の記憶で続けない。";
// (g) 設計書の形: 役割のフォルダーの .md で front matter に doc_format: 2 が無いものを旧形式と数える。
// README.md・standards/・intake/・decisions/ は役割のフォルダーではないので数えない。
const DOCUMENT_ROLES = ["requirements", "functions", "ui", "interfaces", "tests", "architecture", "data", "environments", "runbooks"];
const DOCUMENT_TREE_LIMIT = { depth: 24, files: 20000 };
const FRONT_MATTER_BYTES = 64 * 1024;
const REFORMAT_GUIDE = "docs/harness/operations/DOCUMENT_REFORMAT.md";
const REFORMAT_STEPS = `作り直しの手順は ${REFORMAT_GUIDE}（node tools/harness.mjs docs reformat-plan → 作り直し → node tools/harness.mjs docs reformat-check → 独立レビュー → 承認のやり直し）`;
// 要件定義（要件の役割）は、形 2 への作り直しの代わりに形 3 の正本の組へ移す道もある。更新の中では移さず、別の作業として提案する。
const MIGRATE_GUIDE = "docs/harness/operations/REQUIREMENTS_MIGRATION.md";
const MIGRATE_STEPS = `要件定義（docs/product/requirements/）は、形 2 への作り直しの代わりに形 3 の正本の組へ移す道もある。手順は ${MIGRATE_GUIDE}（node tools/harness.mjs docs migrate-plan → 利用者の了承 → 書き直し → node tools/harness.mjs docs migrate-check → 独立レビュー → node tools/harness.mjs docs migrate-apply → まとまりごとの承認のやり直し）`;
export const FORMAT3_VIEWS_STEP = "要件の正本の組（docs/product/requirements/ の形 3 の文書）がある。node tools/harness.mjs requirements views --tier 2|3 --write で表示を作り直す（段は依頼の段）。版で表示の中身が変わると、作り直すまで requirements check が views-differ（表示が正本から作り直した物と違う）で失敗する。正本は変わらないので、承認はそのままで、やり直しは要らない。";
const isRequirementDefinition = (path) => path.startsWith("docs/product/requirements/") && !/-ベンチマーク\.md$/i.test(path);
const LEGACY_LIST_LIMIT = 20;

const rel = (root, path) => relative(root, path).replaceAll("\\", "/");
const result = (id, label, status, reason, details = {}) => ({ id, label, status, reason, details });

// 子プロセスの環境: 会話・ループの識別子を外す（hook が別の作業記録に紐づかないため）。
function childEnv() {
  const env = { ...process.env };
  delete env.HARNESS_SESSION_ID;
  delete env.HARNESS_LOOP_ID;
  return env;
}

async function listFiles(base, current = base) {
  if (!(await exists(base))) return [];
  const files = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(base, path)));
    else files.push(rel(base, path));
  }
  return files.sort();
}

// (a) hook が動く: 設定の command が tools/agent-hook.mjs を指し、実体があり、context と policy が起動できる。
async function checkHooks(target) {
  const label = "hook が動く";
  const configs = { claude: ".claude/settings.json", copilot: ".github/hooks/harness.json" };
  const present = {};
  for (const [provider, path] of Object.entries(configs)) if (await exists(join(target, path))) present[provider] = path;
  if (!Object.keys(present).length) return result("hooks", label, "not-run", "hook の設定ファイル（.claude/settings.json・.github/hooks/harness.json）が案件に無い。", { configs: [] });
  const problems = [], events = {};
  for (const [provider, path] of Object.entries(present)) {
    let config;
    try { config = await readJson(join(target, path)); } catch (error) { problems.push(`${path} を JSON として読めない: ${error.message}`); continue; }
    const commands = [];
    for (const [event, entries] of Object.entries(config.hooks ?? {})) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        for (const hook of provider === "claude" ? (entry.hooks ?? []) : [entry]) {
          for (const command of provider === "claude" ? [hook.command] : [hook.bash, hook.powershell]) {
            if (typeof command !== "string" || !/tools\/agent-hook\.mjs/.test(command)) problems.push(`${path} の ${event} の command が tools/agent-hook.mjs を指していない: ${command ?? "(なし)"}`);
            commands.push({ event, command });
          }
        }
      }
    }
    if (!commands.length) problems.push(`${path} に hook の定義が無い。`);
    events[provider] = commands.map((item) => item.event).filter((value, index, all) => all.indexOf(value) === index);
  }
  const hookPath = join(target, "tools/agent-hook.mjs");
  if (!(await exists(hookPath))) problems.push("tools/agent-hook.mjs が案件に無い。");
  const launches = [];
  if (!problems.length) {
    for (const provider of Object.keys(present)) {
      const payloads = {
        context: { hook_event_name: "SessionStart" },
        policy: provider === "claude" ? { tool_name: "Read", tool_input: { file_path: "README.md" } } : { toolName: "read", toolArgs: { path: "README.md" } },
      };
      for (const [action, payload] of Object.entries(payloads)) {
        const run = spawnSync(process.execPath, [hookPath, action, "--provider", provider], { cwd: target, shell: false, encoding: "utf8", timeout: HOOK_TIMEOUT_MS, input: JSON.stringify(payload), env: childEnv() });
        const denied = /"deny"/.test(run.stdout ?? "");
        const ok = !run.error && run.status === 0 && !denied;
        launches.push({ provider, action, exitCode: run.status, ok, ...(run.error ? { error: run.error.message } : {}), ...(denied ? { denied: true } : {}) });
        if (!ok) problems.push(`${provider} の ${action} が起動できない（exit ${run.status ?? run.error?.code ?? "不明"}${denied ? "、deny を出力" : ""}）: ${(run.stderr ?? "").trim().split(/\r?\n/)[0] ?? ""}`);
      }
    }
  }
  const details = { configs: Object.values(present), events, launches, problems, note: "起動できたことの確認で、実際の Claude Code / Copilot が hook を呼ぶことの保証ではない。" };
  return problems.length
    ? result("hooks", label, "fail", `hook の設定または起動に問題がある（${problems.length} 件）。`, details)
    : result("hooks", label, "pass", `${Object.keys(present).join("・")} の設定が tools/agent-hook.mjs を指し、context と policy が exit 0 で起動した（deny なし）。`, details);
}

// (b) skill の生成物が正本と一致: harness/skills + vendor/databricks-skills を .claude/skills・.github/skills と bytes 比較。rules と agent も比べる。
async function checkGeneratedAssets(target) {
  const label = "skill・rules・agent の生成物が正本と一致";
  const canonical = join(target, "harness/skills");
  if (!(await exists(canonical))) return result("generated-assets", label, "not-run", "正本のフォルダー harness/skills が案件に無い。", {});
  const sources = [["harness/skills", canonical]];
  if (await exists(join(target, "vendor/databricks-skills"))) sources.push(["vendor/databricks-skills", join(target, "vendor/databricks-skills")]);
  const expected = new Map();
  const problems = [];
  for (const [name, base] of sources) for (const file of await listFiles(base)) {
    if (expected.has(file)) problems.push(`正本の衝突: ${file}（${expected.get(file).name} と ${name}）`);
    expected.set(file, { name, path: join(base, file) });
  }
  const custom = [], missing = [], stale = [];
  for (const targetDirectory of [".claude/skills", ".github/skills"]) {
    const base = join(target, targetDirectory);
    const generated = new Set(await listFiles(base));
    for (const [file, source] of expected) {
      const path = `${targetDirectory}/${file}`;
      if (!generated.has(file)) { missing.push(path); continue; }
      if (!(await readFile(source.path)).equals(await readFile(join(base, file)))) stale.push(path);
    }
    for (const file of generated) if (!expected.has(file)) custom.push(`${targetDirectory}/${file}`);
  }
  let rules = { checked: false, problems: [] };
  if (await exists(join(target, "harness/instructions.json"))) {
    try { rules = { checked: true, problems: await instructionAssets(target) }; } catch (error) { rules = { checked: true, problems: [`rules の照合に失敗: ${error.message}`] }; }
  }
  // 役割定義（harness/agents → .claude/agents・.github/agents）。正本に無い出力（案件独自の agent）は見ない。
  let agents = { checked: false, problems: [] };
  if (await exists(join(target, "harness/agents"))) {
    try { agents = { checked: true, problems: await agentAssets(target) }; } catch (error) { agents = { checked: true, problems: [`agent の照合に失敗: ${error.message}`] }; }
  }
  problems.push(...missing.map((path) => `欠落: ${path}`), ...stale.map((path) => `不一致: ${path}`), ...rules.problems, ...agents.problems);
  const details = { sources: sources.map(([name]) => name), expectedFiles: expected.size, missing, stale, custom, customNote: custom.length ? "独自（保持。別途レビュー）" : undefined, rules, agents, problems };
  return problems.length
    ? result("generated-assets", label, "fail", `生成物が正本と一致しない（欠落 ${missing.length}・不一致 ${stale.length}・rules ${rules.problems.length}・agent ${agents.problems.length}）。`, details)
    : result("generated-assets", label, "pass", `正本 ${expected.size} 件が .claude/skills と .github/skills に一致${rules.checked ? "し、rules の生成物も一致" : ""}${agents.checked ? "し、agent の生成物も一致" : ""}。${custom.length ? `独自の skill ${custom.length} 件は保持（別途レビュー）。` : ""}`, details);
}

async function readAll(target, directory, filter = () => true) {
  const base = join(target, directory);
  const files = (await listFiles(base)).filter(filter);
  const errors = [];
  for (const file of files) {
    try { await readFile(join(base, file)); } catch (error) { errors.push(`${directory}/${file}: ${error.message}`); }
  }
  return { count: files.length, errors };
}

// (c) 作業記録・要件・設計が読める: 読取りだけで走査し、件数と失敗を出す。
async function checkRecords(target) {
  const label = "作業記録・要件・設計が読める";
  const counts = {}, errors = [];
  try { counts.sessions = (await sessionRecords(target)).length; } catch (error) { errors.push(`work/sessions: ${error.message}`); }
  if (await exists(join(target, "work/tasks"))) {
    // tasks.mjs は証拠・受入・統合の lib を広く読み込むため、work/tasks がある時だけ読み込む（--target 経路の実行器を小さく保つ）。
    try { counts.tasks = (await (await import("./tasks.mjs")).taskRecords(target)).length; } catch (error) { errors.push(`work/tasks: ${error.message}`); }
  } else counts.tasks = 0;
  for (const [key, directory, filter] of [["productDocuments", "docs/product", (file) => file.endsWith(".md")], ["plans", "work/plans"], ["reviews", "work/reviews"]]) {
    const read = await readAll(target, directory, filter);
    counts[key] = read.count;
    errors.push(...read.errors);
  }
  const details = { counts, errors };
  return errors.length
    ? result("records", label, "fail", `読取りに失敗した記録がある（${errors.length} 件）。`, details)
    : result("records", label, "pass", `作業記録 ${counts.sessions ?? 0}・task ${counts.tasks}・製品文書 ${counts.productDocuments}・計画 ${counts.plans}・レビュー ${counts.reviews} 件を読めた。`, details);
}

// (d) ハーネスの構造検査: 案件側の tools/harness.mjs check を子プロセスで起動する。
async function checkStructure(target, generated) {
  const label = "ハーネスの構造検査（harness.mjs check）";
  const runner = join(target, "tools/harness.mjs");
  if (!(await exists(runner))) return result("structure-check", label, "not-run", "tools/harness.mjs が案件に無い。", {});
  const run = spawnSync(process.execPath, [runner, "check"], { cwd: target, shell: false, encoding: "utf8", timeout: CHECK_TIMEOUT_MS, env: childEnv() });
  const stderr = (run.stderr ?? "").trim();
  const problems = stderr.split(/\r?\n/).filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  const customNote = generated?.details?.custom?.length && problems.some((line) => /file list differs/.test(line)) ? "skill の一覧の差は独自ファイルによる差の可能性がある（(b) の独自の skill を参照）。" : undefined;
  const details = { exitCode: run.status, problems: problems.length ? problems : (stderr ? [stderr.split(/\r?\n/)[0]] : []), ...(run.error ? { error: run.error.message } : {}), ...(customNote ? { customNote } : {}) };
  return !run.error && run.status === 0
    ? result("structure-check", label, "pass", "tools/harness.mjs check が exit 0。", details)
    : result("structure-check", label, "fail", `tools/harness.mjs check が exit ${run.status ?? run.error?.code ?? "不明"}（指摘 ${details.problems.length} 件）。${customNote ?? ""}`, details);
}

// (e) 進行中の工程と新しい標準の照合: 機械で判定できる項目だけ判定し、意味的な材料は nextSteps に出す。
async function checkInProgress(target) {
  const label = "進行中の工程と新しい標準の照合";
  const records = await sessionRecords(target);
  const active = records.filter((record) => record.status === "active");
  const invalidStatus = records.filter((record) => !SESSION_STATUSES.includes(record.status)).map((record) => `${rel(target, record.path)}: status=${record.status}`);
  const problems = [...invalidStatus];
  for (const record of active) {
    const path = rel(target, record.path);
    if (record.phase && !PHASES.includes(record.phase)) problems.push(`${path}: phase=${record.phase} は既知の値（${PHASES.join("/")}）ではない`);
    if (record.gate_status === "pending" && GATED_PHASES.includes(record.phase)) problems.push(`${path}: gate_status=pending のまま phase=${record.phase} に進んでいる`);
  }
  const materials = [];
  const uiFiles = (await listFiles(join(target, "docs/product/ui"))).filter((file) => file.endsWith(".json"));
  for (const record of active) if (["mock", "design"].includes(record.phase)) materials.push(`${rel(target, record.path)} は phase=${record.phase}（画面の設計中）。新しい版の画面の決まり（UI_RUNTIME_FIDELITY）と試作の形が変わっていないか確かめる。`);
  if (await exists(join(target, "work/changes"))) materials.push("work/changes/ が残っている。新しい版で使わない記録なら片付け、使うなら新しい形に合わせる。");
  if (!(await exists(join(target, "work/project.json")))) materials.push("work/project.json（索引）が無い。索引が無い案件は legacy-unverified 扱いになるため、必要なら project init で作る。");
  if (uiFiles.length) materials.push(`docs/product/ui/*.json が ${uiFiles.length} 件ある。画面の契約の形が新しい版でも読めるか確かめる。`);
  materials.push((await exists(join(target, "docs/product/tests"))) ? "docs/product/tests/（テスト仕様書）がある。新しい版の試験の決まりと照らす。" : "docs/product/tests/（テスト仕様書）が無い。新しい版で求められるなら作る。");
  materials.push((await exists(join(target, "platform.config.json"))) ? "platform.config.json（基盤の決め事）がある。新しい版の schema で読めるか platform check で確かめる。" : "platform.config.json（基盤の決め事）が無い。配備に進む前に platform init で作る。");
  const details = { sessions: records.length, active: active.map((record) => ({ id: record.id, path: rel(target, record.path), phase: record.phase ?? null, gate_status: record.gate_status ?? null })), problems, semantic: { status: "not-run", reason: "意味的な矛盾（UI 設計中の移行・work/changes・索引・テスト仕様書・基盤の決め事）は機械の基準が無いため判定せず、材料を「開発者がすべきこと」に出す。", materials } };
  if (problems.length) return result("in-progress", label, "fail", `作業記録の status・phase・gate の整合に問題がある（${problems.length} 件）。`, details);
  if (!active.length) return result("in-progress", label, "pass", "進行中の作業記録は無い（該当なし）。意味的な照合の材料は「開発者がすべきこと」に出す。", details);
  return result("in-progress", label, "pass", `進行中の作業記録 ${active.length} 件の status・phase・gate は許容値で整合している。意味的な照合は未実施（材料を「開発者がすべきこと」に出す）。`, details);
}

// (f) 案件の試験の実行可否: 実行はしない。
async function checkTests(target) {
  const label = "案件の試験の実行可否";
  let scripts = null, packageError = null;
  if (await exists(join(target, "package.json"))) {
    try { scripts = (await readJson(join(target, "package.json"))).scripts ?? {}; } catch (error) { packageError = error.message; }
  }
  const testFiles = (await listFiles(join(target, "tests"))).filter((file) => !file.includes("/") && file.endsWith(".test.mjs"));
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const script = scripts?.["test:harness"];
  const details = { testScript: script ?? null, testFiles: testFiles.length, node: process.versions.node, packageError, note: "実行可能かの判定だけで、試験は実行していない。" };
  if (!script && !testFiles.length && !packageError) return result("tests", label, "not-run", "試験の定義（package.json の scripts.test:harness）も tests/*.test.mjs も無い。", details);
  const problems = [];
  if (packageError) problems.push(`package.json を読めない: ${packageError}`);
  if (!script) problems.push("package.json に scripts.test:harness が無い。");
  if (!testFiles.length) problems.push("tests/*.test.mjs が無い。");
  if (nodeMajor < 22) problems.push(`Node.js ${process.versions.node} は 22 未満。`);
  details.problems = problems;
  return problems.length
    ? result("tests", label, "fail", `試験を実行できる状態ではない（${problems.length} 件）。`, details)
    : result("tests", label, "pass", `scripts.test:harness と tests/*.test.mjs ${testFiles.length} 件、Node.js ${process.versions.node} が揃っている（実行可能。実行はしていない）。`, details);
}

// (g) 設計書の形: 先頭だけを読む（front matter は文書の先頭にある。巨大なファイルを丸ごと読まない）。
async function readHead(path) {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(FRONT_MATTER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, FRONT_MATTER_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally { await handle.close(); }
}

// front matter（先頭の --- から次の --- まで）に doc_format: 2 か 3 があれば今の形（3 は製品に 1 組の要件の正本）。BOM と CRLF は受け付ける。
// 形 2 の判定は形 3 を足す前のまま。形 3 は document-format.mjs の documentFormat(text) === 3 の写し（この検証の import の一覧は固定しているため、写して持つ）。
function isCurrentFormat(text) {
  return isFormat2(text) || isFormat3(text);
}
function isFormat2(text) {
  const normalized = text.replace(/^﻿/, "").replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return false;
  const end = normalized.indexOf("\n---", 3);
  if (end < 0) return false;
  return /^doc_format:\s*["']?2["']?\s*$/m.test(normalized.slice(4, end + 1));
}
function isFormat3(text) {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) return false;
  const end = normalized.indexOf("\n---", 3);
  if (end < 0) return false;
  return normalized.slice(4, end + 1).match(/^doc_format:[ \t]*(["']?)([23])\1[ \t]*$/m)?.[2] === "3";
}
// 形 3 の表示の置き場。道具が正本から作る物なので、設計書に数えない（ちょうどこのフォルダーだけ）。
const FORMAT3_VIEW_DIRECTORY = "docs/product/requirements/表示";

// 役割のフォルダーの .md を集める。リンク（symlink・junction）は外を指すことがあるため辿らず、件数と階層に上限を置く。
async function roleDocuments(target) {
  const files = [], skipped = [];
  const walk = async (directory, depth) => {
    if (depth > DOCUMENT_TREE_LIMIT.depth) throw new Error(`${directory} の階層が深すぎる（上限 ${DOCUMENT_TREE_LIMIT.depth}）。`);
    let entries;
    try { entries = await readdir(join(target, directory), { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return; throw error; }
    for (const entry of entries) {
      const path = `${directory}/${entry.name}`;
      if (entry.isSymbolicLink()) { skipped.push(path); continue; }
      if (entry.isDirectory()) { if (path !== FORMAT3_VIEW_DIRECTORY) await walk(path, depth + 1); }
      else if (entry.isFile() && /\.md$/i.test(entry.name) && entry.name.toLowerCase() !== "readme.md") {
        if (files.length >= DOCUMENT_TREE_LIMIT.files) throw new Error(`設計書の数が多すぎる（上限 ${DOCUMENT_TREE_LIMIT.files} 件）。`);
        files.push(path);
      }
    }
  };
  for (const ancestor of ["docs", "docs/product"]) {
    try { if ((await lstat(join(target, ancestor))).isSymbolicLink()) return { files: [], skipped: [ancestor] }; }
    catch (error) { if (error.code === "ENOENT") return { files: [], skipped: [] }; throw error; }
  }
  for (const role of DOCUMENT_ROLES) {
    const directory = `docs/product/${role}`;
    let info;
    try { info = await lstat(join(target, directory)); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (info.isSymbolicLink()) { skipped.push(directory); continue; }
    if (info.isDirectory()) await walk(directory, 0);
  }
  return { files: files.sort(), skipped: skipped.sort() };
}

// (g) 設計書の形: 旧形式（doc_format: 2 が無い）を数える。旧形式は作り直すまで動き続けるので fail にせず not-run で知らせる。
async function checkProductDocuments(target) {
  const label = "設計書の形";
  const details = { roles: DOCUMENT_ROLES, total: 0, current: 0, legacy: [], format2Requirements: [], format3Requirements: [], skippedLinks: [], errors: [], guide: REFORMAT_GUIDE, migrateGuide: MIGRATE_GUIDE, note: "front matter の doc_format: 2 の有無だけを見る。新しい形の中身（変更の履歴・図の節）は tools/harness.mjs check が検査する。" };
  let found;
  try { found = await roleDocuments(target); }
  catch (error) { return result("product-documents", label, "not-run", `役割のフォルダーを走査できなかった: ${error.message}`, { ...details, errors: [error.message] }); }
  details.skippedLinks = found.skipped;
  details.total = found.files.length;
  for (const path of found.files) {
    let head;
    try { head = await readHead(join(target, path)); } catch (error) { details.errors.push(`${path}: ${error.message}`); continue; }
    if (isCurrentFormat(head)) details.current += 1; else details.legacy.push(path);
    // 形 2 の要件定義（形 3 でない）。状態は変えず、形 3 へ移す道の知らせにだけ使う。
    if (isRequirementDefinition(path) && isFormat2(head) && !isFormat3(head)) details.format2Requirements.push(path);
    // 形 3 の要件の正本の組の文書。状態は変えず、表示を作り直す手の知らせにだけ使う。
    if (isRequirementDefinition(path) && isFormat3(head)) details.format3Requirements.push(path);
  }
  const unchecked = [...(details.errors.length ? [`読めない文書 ${details.errors.length} 件`] : []), ...(details.skippedLinks.length ? [`辿らなかったリンク ${details.skippedLinks.length} 件`] : [])];
  if (details.legacy.length) return result("product-documents", label, "not-run", `旧形式（front matter に doc_format: 2 が無い）の設計書が ${details.legacy.length} 件ある（役割のフォルダーの設計書 ${details.total} 件中${unchecked.length ? `。ほかに${unchecked.join("・")}` : ""}）。更新の中では作り直さない。${REFORMAT_STEPS}。${details.legacy.some(isRequirementDefinition) ? `${MIGRATE_STEPS}。` : ""}`, details);
  if (unchecked.length) return result("product-documents", label, "not-run", `${unchecked.join("・")}があり、形を確かめていない（旧形式は 0 件）。`, details);
  if (!details.total) return result("product-documents", label, "pass", "役割のフォルダーに設計書が無い（該当なし）。", details);
  return result("product-documents", label, "pass", `役割のフォルダーの設計書 ${details.total} 件がすべて新しい形（doc_format: 2）。`, details);
}

async function releaseNotes(target, fromVersion, toVersion) {
  const directory = join(target, "docs/harness/releases");
  const names = (await listFiles(directory)).filter((name) => /^\d+\.\d+\.\d+\.md$/.test(name));
  // (元, 先] の版を列挙する。元の版が不明（計画に記録なし）なら先の版だけ。
  const inRange = (version) => fromVersion && versionCompare(version, fromVersion) > 0 && versionCompare(version, toVersion) <= 0;
  const versions = fromVersion ? names.map((name) => name.slice(0, -3)).filter(inRange).sort(versionCompare) : [];
  if (toVersion && !versions.includes(toVersion)) versions.push(toVersion);
  const notes = [];
  for (const version of versions) {
    const path = `docs/harness/releases/${version}.md`;
    if (!(await exists(join(target, path)))) { notes.push({ version, path, present: false, section: null, excerpt: null }); continue; }
    const text = (await readFile(join(target, path), "utf8")).replaceAll("\r\n", "\n");
    const heading = ["## 互換性と移行", "## 変更と互換性"].find((candidate) => text.includes(`\n${candidate}\n`));
    let excerpt = null;
    if (heading) {
      const start = text.indexOf(`\n${heading}\n`) + heading.length + 2;
      const end = text.indexOf("\n## ", start);
      excerpt = text.slice(start, end < 0 ? undefined : end).trim();
    }
    notes.push({ version, path, present: true, section: heading ? heading.slice(3) : null, excerpt });
  }
  return notes;
}

function summarizeChanges(plan, applyResult) {
  const operations = plan?.contract?.operations ?? [];
  const counts = {};
  for (const operation of operations) counts[operation.action] = (counts[operation.action] ?? 0) + 1;
  const paths = (action) => operations.filter((operation) => operation.action === action).map((operation) => operation.path);
  return { counts, add: paths("add"), update: paths("update"), delete: paths("delete"), deletedFiles: applyResult?.deletedFiles ?? paths("delete"), backupPath: applyResult?.backupPath ?? (plan?.contract?.id ? `.harness/backups/${plan.contract.id}` : null) };
}

function nextStepsFor(checks, changes, migrations) {
  const steps = [RESUME_STEP];
  const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
  for (const check of checks) {
    if (check.id === "product-documents" && check.details?.legacy?.length) continue; // 作り直しの案内を下に出す。
    if (check.status === "fail") steps.push(`「${check.label}」が不合格。${check.reason} 原因を確かめ、直してから開発を再開する（更新そのものは済んでいる）。`);
    else if (check.status === "not-run") steps.push(`「${check.label}」は未確認（${check.reason}）。skill update-harness の手順に従い、人と確かめる。`);
  }
  if (byId["generated-assets"]?.details?.custom?.length) steps.push(`独自の skill ${byId["generated-assets"].details.custom.length} 件（${byId["generated-assets"].details.custom.join("、")}）は更新で保持した。新しい版の正本と重複・矛盾しないか別途レビューする。`);
  for (const material of byId["in-progress"]?.details?.semantic?.materials ?? []) steps.push(material);
  if (byId.tests?.status === "pass") steps.push("案件の試験（npm run test:harness）を実行し、結果を作業記録に残す（検査では実行していない）。");
  if (changes.deletedFiles.length) steps.push(`削除された管理ファイル ${changes.deletedFiles.length} 件を参照している文書・コードが無いか確かめる。`);
  if (migrations?.length) steps.push("手動移行の項目を読み、案件側のファイル（package.json・docs/product/・work/ など）に必要な変更があるか判断する。");
  const legacy = byId["product-documents"]?.details?.legacy ?? [];
  if (legacy.length) {
    const shown = legacy.slice(0, LEGACY_LIST_LIMIT).join("、") + (legacy.length > LEGACY_LIST_LIMIT ? ` ほか ${legacy.length - LEGACY_LIST_LIMIT} 件` : "");
    steps.push(`設計書 ${legacy.length} 件が旧形式（front matter に doc_format: 2 が無い）: ${shown}。更新で既存の設計書（docs/product/）は変わらない。更新の中では作り直さず、別の作業（中）として利用者に提案する。${REFORMAT_STEPS}。承認待ちの工程がある機能は承認が済んでから作り直し、1 機能ずつ進めてよい。作り直すと文書の hash が変わるので、結び付いた承認をやり直す。${legacy.some(isRequirementDefinition) ? `${MIGRATE_STEPS}。` : ""}`);
  }
  // 形 2 の要件定義だけの案件にも、形 3 へ移す道を 1 行で知らせる（失敗にも未確認にもしない。検査の状態は変えない）。
  const format2Requirements = byId["product-documents"]?.details?.format2Requirements ?? [];
  if (format2Requirements.length) steps.push(`知らせ: 形 2 の要件定義が ${format2Requirements.length} 件ある。今のまま使えるが、形 3 の正本の組へ移す道もある（更新の中では移さず、別の作業として利用者に提案する。手順は ${MIGRATE_GUIDE}）。`);
  // 形 3 の要件の正本の組がある案件にだけ、表示を作り直す手を 1 行出す（失敗にも未確認にもしない。検査の状態は変えない）。
  if (byId["product-documents"]?.details?.format3Requirements?.length) steps.push(FORMAT3_VIEWS_STEP);
  steps.push("独立レビューと作業記録への記録を済ませてから「更新完了」と言う。このレポートは助言で、受入の認定ではない。");
  return steps;
}

export async function verifyUpdate(target, { plan, result: applyResult } = {}) {
  target = resolve(target);
  if (!plan?.contract?.id) throw new Error("verifyUpdate requires the applied plan (contract.id).");
  const contract = plan.contract;
  const checks = [];
  checks.push(await checkHooks(target));
  const generated = await checkGeneratedAssets(target);
  checks.push(generated);
  checks.push(await checkRecords(target));
  checks.push(await checkStructure(target, generated));
  checks.push(await checkInProgress(target));
  checks.push(await checkTests(target));
  checks.push(await checkProductDocuments(target));
  const changes = summarizeChanges(plan, applyResult);
  const migrations = plan.migrations ?? [];
  const overall = checks.some((check) => check.status === "fail") ? "fail" : checks.every((check) => check.status === "pass") ? "pass" : "not-run";
  return {
    schemaVersion: 1, mode: "advisory", certifiesAcceptance: false,
    updateId: contract.id, fromVersion: contract.fromVersion ?? null, toVersion: contract.toVersion,
    sourceSelection: contract.sourceSelection ?? null,
    overall, checks, changes, migrations,
    releaseNotes: await releaseNotes(target, contract.fromVersion ?? null, contract.toVersion),
    nextSteps: nextStepsFor(checks, changes, migrations),
    generatedAt: timestamp(),
  };
}

// 検査自体が例外で止まった時のレポート（apply の成功は維持し、終了コード 3 で知らせる）。
export function failedVerification(plan, error) {
  const contract = plan?.contract ?? {};
  const check = result("verification", "更新後検査", "fail", `検査を実行できなかった: ${error?.message ?? error}`, { error: String(error?.stack ?? error) });
  return { schemaVersion: 1, mode: "advisory", certifiesAcceptance: false, updateId: contract.id ?? "unknown", fromVersion: contract.fromVersion ?? null, toVersion: contract.toVersion ?? null, sourceSelection: contract.sourceSelection ?? null, overall: "fail", error: error?.message ?? String(error), checks: [check], changes: summarizeChanges(plan, null), migrations: plan?.migrations ?? [], releaseNotes: [], nextSteps: [RESUME_STEP, "検査を実行できなかった。原因を確かめてから node tools/update-harness.mjs verify --plan 計画 で検査をやり直す。", "更新そのものは済んでいる（.harness/installed-release.json と backup は新しい版のまま）。"], generatedAt: timestamp() };
}

// 手動移行（manifest の migrations）を日本語で描く。既知の type は定型文、未知の type は type 名と paths を出し、英文は「原文:」として添える。
const MIGRATION_TEXT = { "manual-review": "手動レビュー: 次の案件所有ファイルは更新で上書きされない。scripts・依存・製品の移行は別途レビューする。適用前に agent を止める" };
const MIGRATION_DEFAULT_DESCRIPTION = { "manual-review": /^These downstream-owned files are never overlaid\./ };
function describeMigration(item) {
  if (typeof item === "string") return item;
  const parts = [];
  const known = Object.hasOwn(MIGRATION_TEXT, item.type);
  parts.push(known ? MIGRATION_TEXT[item.type] : `種類: ${item.type ?? "不明"}`);
  if (Array.isArray(item.paths) && item.paths.length) parts.push(`対象: ${item.paths.join("、")}`);
  if (item.description && !(known && MIGRATION_DEFAULT_DESCRIPTION[item.type].test(item.description))) parts.push(`原文: ${item.description}`);
  for (const [key, value] of Object.entries(item)) if (!["type", "paths", "description"].includes(key)) parts.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  return parts.join("。");
}

// 承認者向けの内訳で、合格でも「検査した」と読めないように限定を付ける。
function qualifier(check) {
  if (check.id === "in-progress" && check.details?.semantic?.status === "not-run") return "（意味的な照合は未実施）";
  if (check.id === "tests") return "（実行可否のみ。試験は実行していない）";
  return "";
}

export function renderUpdateReport(verification) {
  const v = verification;
  const list = (items, empty) => (items.length ? items.map((item) => `- ${item}`).join("\n") : `- ${empty}`);
  const sourceKind = v.sourceSelection?.kind ?? "不明（計画に記録なし）";
  const overallText = { pass: "合格（すべての検査項目が合格）", fail: "不合格（不合格の項目がある。更新そのものは済んでいる）", "not-run": "一部未確認（不合格は無いが、未確認の項目がある）" }[v.overall] ?? v.overall;
  const notRun = v.checks.filter((check) => check.status === "not-run");
  // 未確認の事項: not-run の項目に加え、合格でも検査していない範囲（意味的な照合・試験の実行）を並べる。全 pass でも「すべて検査した」とは書かない。
  const semantic = v.checks.find((check) => check.id === "in-progress")?.details?.semantic;
  const unverified = [
    ...notRun.map((check) => `${check.label}: ${check.reason}`),
    ...(semantic?.status === "not-run" ? [`進行中の工程との意味的な照合: ${semantic.reason}`] : []),
    ...(v.checks.some((check) => check.id === "tests" && check.status !== "not-run") ? ["案件の試験の実行: 実行可否のみ判定し、試験は実行していない（開発者が npm run test:harness を実行する）。"] : []),
  ];
  const lines = [
    `# ハーネス更新レポート: ${v.updateId}`,
    "",
    `生成: ${v.generatedAt}。このレポートは助言（mode: advisory）で、受入の認定（certifiesAcceptance: false）ではない。検査の不合格は更新（apply）の成功を取り消さない。`,
    "",
    "## 承認者向け",
    "",
    `- 版: ${v.fromVersion ?? "不明"} → ${v.toVersion ?? "不明"}`,
    `- 更新元の種類: ${sourceKind}`,
    `- 全体の結果: ${overallText}`,
    `- 検査の内訳: ${v.checks.map((check) => `${check.label}=${STATUS[check.status] ?? check.status}${qualifier(check)}`).join("、")}`,
    "- 人が判断すること: 不合格・未確認の項目を開発者と確かめたうえで開発の再開を認めるか。独立レビューと案件の試験の実行はこのレポートに含まれない。hook の「起動できた」は実際の Claude Code / Copilot が hook を呼ぶことの保証ではない。",
    ...(v.error ? [`- 注意: 検査を実行できなかった（${v.error}）。`] : []),
    "",
    "## 開発者向け",
    "",
    "### 変更点",
    "",
    `- 操作の件数: ${Object.entries(v.changes.counts).map(([action, count]) => `${action} ${count}`).join("、") || "なし"}`,
    ...[["追加（add）", v.changes.add], ["更新（update）", v.changes.update], ["削除（delete）", v.changes.delete]].map(([label, paths]) => paths.length ? `- ${label}:\n${paths.map((path) => `  - ${path}`).join("\n")}` : `- ${label}: なし`),
    "",
    "### 削除されたファイル",
    "",
    list(v.changes.deletedFiles, "なし"),
    "",
    "### backup の場所",
    "",
    `- ${v.changes.backupPath ?? "不明"}（更新前のファイルと recovery.json。戻す操作は人の明示的な作業）`,
    "",
    "### 手動移行",
    "",
    list(v.migrations.map(describeMigration), "なし"),
    "",
    "### 版の説明（docs/harness/releases）",
    "",
    list(v.releaseNotes.map((note) => note.present ? `${note.version}: ${note.path}${note.section ? `。「${note.section}」の節:\n${note.excerpt.split("\n").map((line) => `  > ${line}`).join("\n")}` : "。「互換性と移行」の節なし"}` : `${note.version}: ${note.path} なし`), "該当する版の説明なし"),
    "",
    "### 検査の結果",
    "",
    "| 項目 | 結果 | 理由 |",
    "|---|---|---|",
    ...v.checks.map((check) => `| ${check.label} | ${STATUS[check.status] ?? check.status} | ${String(check.reason).replaceAll("|", "\\|").replaceAll("\n", " ")} |`),
    "",
    ...v.checks.filter((check) => check.details?.problems?.length).flatMap((check) => [`#### ${check.label} の指摘`, "", list(check.details.problems, "なし"), ""]),
    "### 未確認の事項と理由",
    "",
    list(unverified, "なし"),
    "",
    "### 開発者がすべきこと",
    "",
    ...v.nextSteps.map((step, index) => `${index + 1}. ${step}`),
    "",
  ];
  return lines.join("\n");
}

export async function writeUpdateReport(target, verification) {
  target = resolve(target);
  if (!/^update-[a-zA-Z0-9-]+$/.test(verification?.updateId ?? "")) throw new Error("Update report requires a valid update id.");
  const base = `${REPORT_DIRECTORY}/${verification.updateId}`;
  const reportPath = `${base}.md`, jsonPath = `${base}.json`;
  await atomicWrite(join(target, reportPath), renderUpdateReport(verification));
  await atomicWrite(join(target, jsonPath), `${JSON.stringify(verification, null, 2)}\n`);
  return { reportPath, jsonPath };
}

// stdout の JSON 用の要約。
export function verificationSummary(verification, paths) {
  return { overall: verification.overall, reportPath: paths?.reportPath ?? null, jsonPath: paths?.jsonPath ?? null, ...(verification.error ? { error: verification.error } : {}), checks: verification.checks.map((check) => ({ id: check.id, label: check.label, status: check.status, reason: check.reason })) };
}

export function resolvePlanPath(target, plan) {
  return isAbsolute(plan) ? plan : resolve(target, plan);
}
