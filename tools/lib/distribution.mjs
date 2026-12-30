import { copyFile, lstat, mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { cleanInline, compactTimestamp, exists, readJson, renameWithRetry, repoRelative, sha256, timestamp, unlinkWithRetry, withFileLock, writeJson } from "./shared.mjs";

// Template copies have independent history. The distribution design requires reviewed,
// hash-aware updates, never an overlay of downstream product files.
export const OWNED_FILES = new Set([
  "AGENTS.md", "ARCHITECTURE.md", "CLAUDE.md", "harness.config.json", ".gitattributes", ".editorconfig",
  "vendor/databricks-skills.lock.json", "vendor/README.md", ".claude/settings.json", ".github/copilot-instructions.md",
  ".github/workflows/harness-ci.yml", ".github/workflows/copilot-setup-steps.yml",
  "tests/harness.test.mjs", "tests/contracts.test.mjs", "tests/evaluation.test.mjs", "tests/distribution.test.mjs",
  "tests/hooks.test.mjs", "tests/memory.test.mjs", "tests/scaffold-data.test.mjs", "tests/docs.test.mjs", "tests/loop-concurrency.test.mjs",
  "tests/approval.test.mjs", "tests/databricks-identity.test.mjs", "tests/vendor-legal.test.mjs",
  "tests/databricks-skills-doctor.test.mjs", "tests/official-skills.test.mjs",
  "tests/databricks-names.test.mjs", "tests/freshness.test.mjs", "tests/first-response.test.mjs",
  "tests/fixtures/official-skills/cli-compat.json", "tests/fixtures/official-skills/manifest.json",
  "tests/fixtures/official-skills/skills/databricks-alpha/SKILL.md", "tests/fixtures/official-skills/skills/databricks-beta/SKILL.md",
  "tests/ui-contract.test.mjs", "tests/helpers/ui-fidelity.mjs",
  "tests/truth-lifecycle.test.mjs", "tests/truth-assets.test.mjs", "tests/truth-gates.test.mjs",
  "tests/truth-asset-boundaries.test.mjs", "tests/publication.test.mjs",
  "tests/workloads.test.mjs", "tests/helpers/workloads.mjs",
  "tests/initialization.test.mjs", "tests/helpers/initialization.mjs", "tests/scaffold-output.test.mjs", "tests/scaffold-local-db.test.mjs",
  "tests/scoped-approval.test.mjs",
  "tests/delivery-assurance.test.mjs", "tests/delivery-independent.test.mjs", "tests/human-documents.test.mjs", "tests/update-entry.test.mjs",
  "tests/acceptance.test.mjs", "tests/deployment-simulation.test.mjs", "tests/deploy-guidance.test.mjs", "tests/task-visibility.test.mjs", "tests/intake-document-contract.test.mjs",
  "tests/intake-verdict.test.mjs",
  "tests/project-creation.test.mjs",
  "tests/project-board-state.test.mjs", "tests/project-board-gates.test.mjs", "tests/project-board-activity.test.mjs", "tests/project-board-server.test.mjs",
  // 関門の承認の経路と判断の頁。helpers/approval-route.mjs は approval・acceptance などの配る試験も読む。
  "tests/answer-input.test.mjs", "tests/answer-file-gate.test.mjs",
  "tests/approval-route.test.mjs", "tests/approval-product-intent.test.mjs", "tests/helpers/approval-route.mjs", "tests/decision-page.test.mjs", "tests/decision-page-board.test.mjs",
  "tests/purpose-ui-probe.test.mjs", "tests/task-evidence.test.mjs", "tests/edit-records.test.mjs", "tests/language-guard.test.mjs", "tests/route-focus.test.mjs",
  "tests/session-size.test.mjs", "tests/project-phase.test.mjs", "tests/project-phase-inject.test.mjs", "tests/project-phase-gate.test.mjs",
  "tests/platform-nested-bundle.test.mjs",
  "tests/start-process-launch.test.mjs",
  "tests/danger-words.test.mjs", "tests/command-gate.test.mjs", "tests/hook-gate.test.mjs", "tests/helpers/hook.mjs", "tests/cmd-entry.test.mjs", "tests/helpers/real-node-env.mjs",
  "tests/human-route.test.mjs", "tests/helpers/human-route-fixture.mjs", "tests/intake-human-route.test.mjs", "tests/helpers/intake-human.mjs",
  "tests/decision-ledger.test.mjs", "tests/decision-stop.test.mjs", "tests/session-usage.test.mjs",
  "tests/work-claims.test.mjs", "tests/work-ownership.test.mjs", "tests/work-ownership-hook.test.mjs", "tests/work-ownership-view.test.mjs",
  "tests/fixtures/command-gate/deny-inputs.json", "tests/fixtures/command-gate/record-hooks.mjs",
  "tests/fixtures/command-gate/regenerate.mjs", "tests/fixtures/command-gate/record.mjs", "tests/fixtures/command-gate/title-forms.mjs",
  "tests/fixtures/command-gate/review-forms.mjs",
  "tests/hook-compare.test.mjs", "tests/fixtures/command-gate/hook-compare-env.mjs", "tests/fixtures/command-gate/hook-compare-forms.json",
  "tests/fixtures/command-gate/hook-compare-base.json", "tests/fixtures/command-gate/regenerate-hook-compare.mjs",
  "tests/command-policy.test.mjs", "tests/shell-parse.test.mjs", "tests/waiting-lock.test.mjs", "tests/shared-atomic-write.test.mjs", "tests/temporary-root.test.mjs",
  "tests/python-requirement.test.mjs", "tests/helpers/python.mjs", "tests/update-verification.test.mjs", "tests/git-state.test.mjs",
  "tests/test-output.test.mjs", "tests/test-spec.test.mjs", "tests/document-shape.test.mjs", "tests/document-reformat.test.mjs",
  "tests/verdict.test.mjs", "tests/benchmark.test.mjs", "tests/product-document-names.test.mjs", "tests/requirements-product-document.test.mjs",
  "tests/provider-launch.test.mjs", "tests/model-routing.test.mjs", "tests/drive.test.mjs", "tests/drive-parallel.test.mjs", "tests/touches.test.mjs", "tests/agent-assets.test.mjs",
  "tests/fixtures/benchmark/Q-01.expected.csv", "tests/fixtures/benchmark/Q-01.actual.csv",
  "tests/fixtures/benchmark/Q-02.expected.csv", "tests/fixtures/benchmark/Q-02.actual.csv",
  "tests/fixtures/benchmark/Q-04.expected.csv", "tests/fixtures/benchmark/Q-04.actual.csv",
  "tests/fixtures/benchmark/statement-responses.json",
  // 形 3（製品に 1 組の要件の正本）の試験と、その材料（架空の商品管理アプリの正本の組）。
  "tests/requirements-form3.test.mjs", "tests/requirements-model.test.mjs",
  "tests/requirements-figures.test.mjs", "tests/requirements-checks.test.mjs", "tests/requirements-views.test.mjs",
  "tests/requirements-answer-page.test.mjs", "tests/requirements-answer-board.test.mjs", "tests/requirements-import.test.mjs", "tests/helpers/fake-dom.mjs",
  "tests/requirements-approval.test.mjs", "tests/requirement-scope-together.test.mjs", "tests/helpers/scope-together.mjs", "tests/requirements-convergence.test.mjs", "tests/requirements-heavy-aspect-issues.test.mjs", "tests/helpers/mark-prints.mjs",
  "tests/requirements-answer-reach.test.mjs", "tests/requirements-provenance-marks.test.mjs", "tests/requirements-answer-latest.test.mjs", "tests/intake-brief-converge.test.mjs", "tests/requirements-reflect.test.mjs", "tests/intake-issue-words.test.mjs", "tests/helpers/requirements-answer-set.mjs", "tests/requirements-answer-value.test.mjs", "tests/requirements-answer-words.test.mjs", "tests/requirements-import-prints.test.mjs", "tests/requirements-answer-defer.test.mjs", "tests/requirements-approval-sheet.test.mjs", "tests/requirements-answer-linked.test.mjs", "tests/requirements-answer-provenance.test.mjs", "tests/requirements-import-reflect.test.mjs", "tests/requirements-deferred-gate.test.mjs", "tests/requirements-answer-shown.test.mjs", "tests/requirements-new-answerer.test.mjs", "tests/requirements-answer-bound.test.mjs",
  "tests/requirements-documents.test.mjs", "tests/intake-screen-issues.test.mjs", "tests/intake-brief.test.mjs", "tests/intake-brief-guard.test.mjs", "tests/intake-brief-sheet.test.mjs", "tests/intake-brief-amend.test.mjs", "tests/intake-brief-ask.test.mjs", "tests/intake-brief-provenance.test.mjs", "tests/intake-brief-through.test.mjs", "tests/intake-wait.test.mjs", "tests/requirements-fill.test.mjs", "tests/requirements-renumber.test.mjs", "tests/requirements-renumber-shared.test.mjs", "tests/requirements-renumber-records.test.mjs", "tests/requirements-renumber-move.test.mjs", "tests/helpers/renumber-repo.mjs", "tests/requirements-duplicates.test.mjs", "tests/fixtures/requirements-fill/sales-correction.json", "tests/fixtures/intake-wait/回答用紙の版-直す前.json", "tests/helpers/intake-brief-sample.mjs", "tests/requirement-acceptance-readers.test.mjs", "tests/design-documents.test.mjs",
  "tests/requirements-prototype.test.mjs", "tests/helpers/prototype-urls.mjs", "tests/design-sets.test.mjs", "tests/design-flow.test.mjs",
  "tests/fixtures/requirements-v3/00-目的と範囲.md", "tests/fixtures/requirements-v3/01-回答の記録.md", "tests/fixtures/requirements-v3/02-全体に関わること.md",
  "tests/fixtures/requirements-v3/10-商品の管理.md", "tests/fixtures/requirements-v3/10-安全と運用.md", "tests/fixtures/requirements-v3/10-月次の売上一覧.md",
  "tests/fixtures/requirements-v3/10-注文の受付.md", "tests/fixtures/requirements-v3/10-発送の登録.md", "tests/fixtures/requirements-v3/20-業務フロー.md",
  "tests/fixtures/requirements-v3/21-機能と画面.md", "tests/fixtures/requirements-v3/22-データ.md", "tests/fixtures/requirements-v3/23-用語.md",
  "tests/fixtures/requirements-v3/24-確かめる例.md", "tests/fixtures/requirements-v3/30-未決.md", "tests/fixtures/requirements-v3/変更/0001-取扱終了の商品を一覧で隠す.md",
  "tests/fixtures/requirements-v3/番号の記録.json",
  // 既存の要件の文書を形 3 の正本の組へ移す道具（docs migrate-plan・migrate-check・migrate-apply）の試験と、その材料（移す前の案件と、書き直した後の正本の組）。
  "tests/document-migrate.test.mjs",
  "tests/fixtures/document-migrate/project/docs/product/requirements/在庫-要件定義.md", "tests/fixtures/document-migrate/project/docs/product/requirements/出荷-要件定義.md",
  "tests/fixtures/document-migrate/project/docs/product/functions/在庫-機能設計.md", "tests/fixtures/document-migrate/project/docs/product/functions/出荷-機能設計.md",
  "tests/fixtures/document-migrate/project/docs/product/intake/20261001-000000-000-在庫/intake.json",
  "tests/fixtures/document-migrate/project/docs/product/intake/20261101-000000-000-出荷/intake.json",
  "tests/fixtures/document-migrate/project/work/approvals/20261001-000000-000-在庫-delivery/product-intent.json",
  "tests/fixtures/document-migrate/project/work/approvals/20261101-000000-000-出荷-delivery/product-intent.json",
  "tests/fixtures/document-migrate/project/work/plans/在庫-実行計画.md", "tests/fixtures/document-migrate/project/work/plans/出荷-実行計画.md",
  "tests/fixtures/document-migrate/project/work/sessions/20261001-000000-000-在庫-delivery.md",
  "tests/fixtures/document-migrate/project/work/sessions/20261101-000000-000-出荷-delivery.md",
  "tests/fixtures/document-migrate/migrated/対応.json",
  "tests/fixtures/document-migrate/migrated/docs/product/requirements/00-製品.md", "tests/fixtures/document-migrate/migrated/docs/product/requirements/01-回答の記録.md",
  "tests/fixtures/document-migrate/migrated/docs/product/requirements/02-全体に関わること.md", "tests/fixtures/document-migrate/migrated/docs/product/requirements/20-業務フロー.md",
  "tests/fixtures/document-migrate/migrated/docs/product/requirements/21-機能と画面.md", "tests/fixtures/document-migrate/migrated/docs/product/requirements/22-データ.md",
  "tests/fixtures/document-migrate/migrated/docs/product/requirements/23-用語.md", "tests/fixtures/document-migrate/migrated/docs/product/requirements/24-確かめる例.md",
  "tests/fixtures/document-migrate/migrated/docs/product/requirements/30-未決.md", "tests/fixtures/document-migrate/migrated/docs/product/requirements/在庫-要件定義.md",
  // 0.8系で配布し0.9.0で廃止した試験。旧版から更新する時に片付けられるよう、一覧からは外さない（配布物には含まない）。
  "tests/followup-control.test.mjs", "tests/project-action-gates.test.mjs",
  "tests/integration-contract.test.mjs", "tests/integration-closure.test.mjs", "tests/loop-isolation.test.mjs", "tests/loop-budget.test.mjs",
  "tests/project-index.test.mjs", "tests/project-stages.test.mjs", "tests/project-review-impact.test.mjs",
  "tests/project-policy.test.mjs", "tests/project-migration.test.mjs",
  "tests/artifact-hashes.test.mjs", "tests/copilot-probe.test.mjs", "tests/preparation-canary.test.mjs",
  "tests/fixtures/task-visibility/golden-task.md", "tests/fixtures/session-receipt-race.mjs", "tests/fixtures/session-close-race.mjs",
  "tests/fixtures/project-policy-race.mjs", "tests/fixtures/project-policy.mjs", "tests/fixtures/project-stage-race.mjs",
  "tests/fixtures/integration-stage-race.mjs", "tests/fixtures/project-migration-race.mjs",
  "tests/fixtures/purpose-ui/style.css", "tests/fixtures/purpose-ui/README.md", "tests/fixtures/purpose-ui/probe.mjs",
  "tests/fixtures/purpose-ui/main.jsx", "tests/fixtures/purpose-ui/index.html",
  // 0.16.1 まで配布し、開発元だけの試験（tests/requirements-acceptance.source.test.mjs）へ移した試験。上と同じく一覧からは外さない。
  // 開発元だけの試験は名前を *.source.test.mjs にし、この一覧に入れない（開発の文書 docs/development/ を読むため）。
  "tests/requirements-acceptance.test.mjs",
  // 0.26.0 まで配布し、0.27.0 で 00-目的と範囲.md に名前を変えた材料。外すと、前の版の案件の導入の記録を読めず、更新の計画が止まる。
  "tests/fixtures/requirements-v3/00-製品.md",
  "docs/USAGE.md",
]);
const OWNED_DIRECTORIES = ["tools", "scripts", "harness", "docs/harness", "docs/site", "vendor/databricks-skills", ".claude/skills", ".claude/agents", ".claude/rules", ".github/skills", ".github/instructions", ".github/agents", ".github/hooks"];
const INSTALLED = ".harness/installed-release.json";
const HASH = /^[a-f0-9]{64}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".bmp", ".tif", ".tiff", ".pdf",
  ".zip", ".gz", ".bz2", ".xz", ".zst", ".7z", ".rar", ".tar", ".tgz",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".mov", ".wav", ".ogg", ".flac", ".webm", ".avi", ".mkv",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".dat", ".sqlite", ".sqlite3", ".db", ".parquet", ".arrow", ".feather", ".orc", ".avro",
  ".pyc", ".pyo", ".class", ".jar", ".wasm", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
]);

function managedUtf8Text(path, bytes) {
  if (BINARY_EXTENSIONS.has(extname(path).toLowerCase()) || bytes.includes(0)) return null;
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}

function normalizeRelative(value, label = "managed") {
  if (typeof value !== "string" || !value || isAbsolute(value) || value.includes("\\") || value.includes(":") || /[\x00-\x1f]/.test(value)) throw new Error(`Invalid ${label} path: ${value}`);
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error(`Invalid ${label} path: ${value}`);
  return value;
}

function owned(path) {
  normalizeRelative(path);
  if (path === "harness/base-release.json") return false;
  if (path.split("/").some((part) => [".git", "node_modules", ".venv", ".databricks", ".databrickscfg"].includes(part) || /^\.env(?:\.|$)/.test(part) || /\.local\./.test(part))) return false;
  return OWNED_FILES.has(path) || OWNED_DIRECTORIES.some((directory) => path.startsWith(`${directory}/`));
}
// 配布の管理対象か（例外を投げない判定）。終了時の記録検査（edit-records.mjs）で、ハーネスの更新で変わる場所を数えないために使う。
export function harnessManagedPath(path) { try { return owned(path); } catch { return false; } }

async function assertNoSymlink(path) {
  let current = resolve(path);
  for (;;) {
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error(`Symlink or junction is not allowed: ${current}`); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function safePath(root, path, label = "distribution") {
  normalizeRelative(path, label);
  const base = resolve(root);
  const result = resolve(base, path);
  if (!result.startsWith(`${base}${sep}`)) throw new Error(`${label} path escapes its root.`);
  await assertNoSymlink(result);
  return result;
}

async function fileState(root, path) {
  const absolute = await safePath(root, path);
  try {
    const info = await lstat(absolute);
    if (!info.isFile()) throw new Error(`Managed destination is not a regular file: ${path}`);
    return { sha256: sha256(await readFile(absolute)), bytes: info.size, mode: info.mode & 0o777 };
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function validateManifest(manifest) {
  const keys = new Set(["schemaVersion", "version", "releasedAt", "managedFiles", "migrations"]);
  if (!manifest || manifest.schemaVersion !== 1 || !VERSION.test(manifest.version ?? "") || typeof manifest.releasedAt !== "string" || !/^\d{4}-\d\d-\d\dT/.test(manifest.releasedAt) || !Number.isFinite(Date.parse(manifest.releasedAt)) || !Array.isArray(manifest.managedFiles) || !manifest.managedFiles.length || !Array.isArray(manifest.migrations) || manifest.migrations.some((item) => !item || typeof item !== "object" || Array.isArray(item)) || Object.keys(manifest).some((key) => !keys.has(key))) throw new Error("Invalid release manifest (harness/schemas/release-manifest.schema.json).");
  if (manifest.version.split(".").some((part) => !Number.isSafeInteger(Number(part)))) throw new Error("Release version components exceed the supported integer range.");
  const paths = new Set();
  for (const item of manifest.managedFiles) {
    if (!item || !owned(item.path)) throw new Error(`Release attempts to own an excluded product/local path: ${item?.path}`);
    if (!HASH.test(item.sha256 ?? "") || item.strategy !== "replace") throw new Error(`Invalid hash or strategy for ${item.path}`);
    if ((item.bytes !== undefined && (!Number.isInteger(item.bytes) || item.bytes < 0)) || (item.executable !== undefined && typeof item.executable !== "boolean")) throw new Error(`Invalid file metadata for ${item.path}`);
    const folded = item.path.toLowerCase();
    if (paths.has(folded)) throw new Error(`Duplicate or case-colliding managed path: ${item.path}`);
    paths.add(folded);
  }
  return manifest;
}

async function collectOwned(root) {
  const paths = new Set();
  for (const file of OWNED_FILES) if (await exists(await safePath(root, file))) paths.add(file);
  async function walk(directory) {
    const absolute = await safePath(root, directory);
    if (!(await exists(absolute))) return;
    if (!(await lstat(absolute)).isDirectory()) throw new Error(`Managed directory is not a directory: ${directory}`);
    for (const entry of await readdir(absolute, { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      await safePath(root, path);
      if (entry.isSymbolicLink()) throw new Error(`Symlink is not allowed in a release: ${path}`);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) { if (path !== "harness/base-release.json") paths.add(path); }
      else throw new Error(`Unsupported release entry: ${path}`);
    }
  }
  for (const directory of OWNED_DIRECTORIES) await walk(directory);
  return [...paths].sort();
}

async function writeBytes(path, bytes, mode = 0o644) {
  await assertNoSymlink(path);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${randomUUID()}`;
  await writeFile(temporary, bytes, { mode, flag: "wx" });
  // 置き換え先（案件の管理ファイル）が開かれていると、Windowsでは一時的に失敗する。待って再試行する。
  await renameWithRetry(temporary, path);
}

async function readRelease(source) {
  if (!source || typeof source !== "string") throw new Error("Specify --source pointing to a local release directory or manifest.json.");
  const requested = resolve(source);
  await assertNoSymlink(requested);
  const info = await lstat(requested);
  const root = info.isDirectory() ? requested : dirname(requested);
  if (!info.isDirectory() && (!info.isFile() || requested !== join(root, "manifest.json"))) throw new Error("Release source must be a directory or manifest.json.");
  return readManagedSource(root, "manifest.json", "files/");
}

async function creationBytes(path, maximum) {
  await assertNoSymlink(path);
  const before=await lstat(path);
  if(!before.isFile() || before.nlink!==1 || before.size>maximum) throw new Error('Creation input must be bounded and not hard-linked.');
  const handle=await open(path,'r');
  try {
    const opened=await handle.stat();
    if(!opened.isFile() || opened.nlink!==1 || opened.ino!==before.ino || opened.dev!==before.dev || opened.size!==before.size) throw new Error('Creation input changed while opening.');
    const buffer=Buffer.alloc(before.size+1); let size=0;
    while(size<buffer.length) { const part=await handle.read(buffer,size,buffer.length-size,size); if(!part.bytesRead) break; size+=part.bytesRead; }
    if(size!==before.size) throw new Error('Creation input changed size while reading.');
    return buffer.subarray(0,size);
  } finally { await handle.close(); }
}

async function readManagedSource(root, manifestRelative, prefix, creation=false) {
  const manifestPath = await safePath(root, manifestRelative, "release manifest");
  const manifestInfo = await lstat(manifestPath);
  if (!manifestInfo.isFile() || manifestInfo.size > 8 * 1024 * 1024) throw new Error("Release manifest must be a regular file within 8 MiB.");
  const text = creation ? new TextDecoder('utf-8',{fatal:true}).decode(await creationBytes(manifestPath,8*1024*1024)) : await readFile(manifestPath, "utf8");
  const manifest = validateManifest(JSON.parse(text));
  if (manifest.managedFiles.length > 8192) throw new Error("Release exceeds 8192 managed files.");
  const contents = new Map();
  let totalBytes = 0;
  for (const item of manifest.managedFiles) {
    const path = await safePath(root, `${prefix}${item.path}`, "release payload");
    const info = await lstat(path);
    totalBytes += info.size;
    if (!info.isFile() || info.size > 64 * 1024 * 1024 || totalBytes > 256 * 1024 * 1024) throw new Error(`Release payload is not a bounded regular file: ${item.path}`);
    const bytes = creation ? await creationBytes(path,64*1024*1024) : await readFile(path);
    if (sha256(bytes) !== item.sha256) throw new Error(`Release payload hash mismatch: ${item.path}`);
    if (item.bytes !== undefined && item.bytes !== bytes.length) throw new Error(`Release payload size mismatch: ${item.path}`);
    contents.set(item.path, bytes);
  }
  return { root, manifest, manifestSha256: sha256(text), contents };
}

// First-time generation only. No cache fallback, source execution, or source writes.
export async function readCreationSource(source) {
  if (typeof source !== 'string' || !source) throw new Error('Specify a trusted local source directory.');
  const root = resolve(source);
  await assertNoSymlink(root);
  if (!(await lstat(root)).isDirectory()) throw new Error('Creation source must be a directory.');
  const packed = await exists(await safePath(root, 'manifest.json'));
  const stamped = await exists(await safePath(root, 'harness/base-release.json'));
  if (packed === stamped) throw new Error('Creation source needs exactly one release manifest or source stamp.');
  if (stamped && await exists(await safePath(root, 'product.config.json'))) throw new Error('An existing product is not a creation source.');
  const manifestPath = packed ? 'manifest.json' : 'harness/base-release.json';
  const prefix = packed ? 'files/' : '';
  const release = await readManagedSource(root, manifestPath, prefix, true);
  if (stamped && JSON.stringify(await collectOwned(root)) !== JSON.stringify(release.manifest.managedFiles.map(f=>f.path).sort())) throw new Error('Source membership differs from the stamped release.');
  for (const path of [manifestPath, ...release.manifest.managedFiles.map(f=>prefix+f.path)]) {
    if ((await lstat(await safePath(root,path))).nlink !== 1) throw new Error('Hard-linked creation source is not allowed.');
  }
  return release;
}

// This entry point is for an existing product, not for initializing an empty tree.
// The older low-level API remains available for template initialization.
export async function assertUpdateProject(root) {
  await assertNoSymlink(root);
  const marker = await safePath(root, "product.config.json", "project marker");
  if (!(await exists(marker)) || !(await lstat(marker)).isFile()) throw new Error("対象は初期化済み案件ではありません: product.config.json を確認してください。");
  const baseline = await baselineState(root);
  if (!baseline.manifest) throw new Error("元版baselineがありません。真正な元版manifestから初回登録してください。現在の案件から再生成しないでください。");
  return baseline;
}

function rejectOverlappingRoots(target, source) {
  const fold = value => {
    const absolute = resolve(value).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? absolute.toLowerCase() : absolute;
  };
  const a = fold(target), b = fold(source);
  if (a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`)) throw new Error("更新元と対象案件が重複・包含しています。別フォルダーを指定してください。");
}

export async function planLocalUpdate(root, options = {}) {
  const target = resolve(root);
  await assertUpdateProject(target);
  if (typeof options.source !== "string" || !options.source) throw new Error("ローカル更新元を --source で指定してください。");
  const requested = resolve(target, options.source);
  rejectOverlappingRoots(target, requested);
  await assertNoSymlink(requested);
  const info = await lstat(requested);
  let release, kind;
  const sourceRoot = info.isDirectory() ? requested : dirname(requested);
  rejectOverlappingRoots(target, sourceRoot);
  const stampPath = await safePath(sourceRoot, "harness/base-release.json", "source stamp");
  if (info.isDirectory() && await exists(stampPath)) {
    if (await exists(await safePath(sourceRoot, "manifest.json"))) throw new Error("更新元の形式が曖昧です。配布物かソースのどちらか一つを指定してください。");
    if (!(await lstat(stampPath)).isFile() || (await lstat(stampPath)).size > 8 * 1024 * 1024) throw new Error("Invalid source stamp size/type.");
    const stamp = validateManifest(await readJson(stampPath));
    const cached = await safePath(sourceRoot, `.harness/releases/${stamp.version}`, "stamped release");
    if (await exists(cached)) {
      release = await readRelease(cached);
      // Repackaging can change the timestamp, never the selected content or migration.
      const identity = m => JSON.stringify({ ...m, releasedAt: undefined });
      if (identity(release.manifest) !== identity(stamp)) throw new Error("固定配布物がソースの版manifestと一致しません。別版へ自動切替はしません。");
      kind = "stamped-release";
    } else {
      release = await readManagedSource(sourceRoot, "harness/base-release.json", "");
      kind = "source-tree";
    }
  } else {
    release = await readRelease(requested);
    kind = "release";
  }
  // Validate the whole source before writing even local snapshot metadata.
  const snapshotRelative = `.harness/updates/sources/source-${randomUUID()}`;
  const snapshot = await safePath(target, snapshotRelative, "source snapshot");
  await mkdir(snapshot, { recursive: true });
  for (const item of release.manifest.managedFiles) await writeBytes(await safePath(snapshot, `files/${item.path}`), release.contents.get(item.path), item.executable ? 0o755 : 0o644);
  await writeJson(await safePath(snapshot, "manifest.json"), release.manifest);
  return planUpdate(target, { source: snapshot, quiet: options.quiet, sourceSelection: { requested, resolved: release.root, kind, identityAuthenticated: false } });
}

async function baselineState(root, baselinePath = INSTALLED) {
  const path = await safePath(root, baselinePath, "installed baseline");
  if (!(await exists(path))) {
    if (baselinePath !== INSTALLED) throw new Error("Explicit baseline does not exist.");
    return { path: baselinePath, sha256: null, manifest: null };
  }
  const text = await readFile(path, "utf8");
  const value = JSON.parse(text);
  const manifest = validateManifest(value.manifest ?? value);
  if (value.manifest && value.manifestSha256 !== sha256(JSON.stringify(value.manifest))) throw new Error("Installed baseline manifest hash is invalid.");
  return { path: baselinePath, sha256: sha256(text), manifest };
}

export function versionCompare(left, right) {
  const a = left.split(".").map(Number), b = right.split(".").map(Number);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return Math.sign(a[index] - b[index]);
  return 0;
}

async function operationsFor(root, release, baseline) {
  const previous = new Map((baseline.manifest?.managedFiles ?? []).map((item) => [item.path, item]));
  const next = new Map(release.manifest.managedFiles.map((item) => [item.path, item]));
  if (baseline.manifest) {
    if (versionCompare(release.manifest.version, baseline.manifest.version) < 0) throw new Error("A release downgrade requires a separate reviewed migration; update refuses it.");
    if (release.manifest.version === baseline.manifest.version && JSON.stringify([...previous].map(([path, item]) => [path, item.sha256]).sort()) !== JSON.stringify([...next].map(([path, item]) => [path, item.sha256]).sort())) throw new Error("The same release version has different file contents; release versions must be immutable.");
  }
  const operations = [];
  for (const path of [...new Set([...previous.keys(), ...next.keys()])].sort()) {
    const old = previous.get(path), incoming = next.get(path), current = await fileState(root, path);
    let action, reason;
    if (incoming && current?.sha256 === incoming.sha256) action = old ? "keep" : "adopt";
    else if (!old) {
      action = current ? "conflict" : "add";
      reason = current ? "Existing downstream file has no matching installed baseline." : undefined;
    } else if (current?.sha256 === old.sha256) action = incoming ? "update" : "delete";
    else if (!current && !incoming) action = "keep";
    else {
      action = "conflict";
      reason = current ? "Downstream file changed since the installed baseline." : "Downstream file was locally deleted.";
    }
    operations.push({ path, action, beforeSha256: current?.sha256 ?? null, afterSha256: incoming?.sha256 ?? null, ...(reason ? { reason } : {}) });
  }
  return operations;
}

// Formatting is an explicit working-tree change, not a new upstream baseline.
// Binary payloads and all product/local files retain their exact original bytes.
export async function normalizeManagedText(root, options = {}) {
  if (options.yes !== true) throw new Error("Review managed text normalization and pass --yes; installed/upstream baselines are never rebuilt.");
  await assertNoSymlink(root);
  const lock = await safePath(root, ".harness/update", "normalization lock");
  return withFileLock(lock, async () => {
    const changes = [];
    for (const path of await collectOwned(root)) {
      if (!owned(path)) continue;
      const absolute = await safePath(root, path, "managed text");
      const info = await lstat(absolute);
      if (!info.isFile()) throw new Error(`Managed text entry must be a regular file: ${path}`);
      const before = await readFile(absolute);
      const text = managedUtf8Text(path, before);
      if (text !== null && text.includes("\r\n")) {
        changes.push({ path, beforeSha256: sha256(before), bytes: Buffer.from(text.replaceAll("\r\n", "\n"), "utf8"), mode: info.mode & 0o777 });
      }
    }
    // All paths and types are checked before the first managed write.
    for (const change of changes) {
      const path = await safePath(root, change.path, "managed text");
      if (sha256(await readFile(path)) !== change.beforeSha256) throw new Error(`Managed file changed during normalization: ${change.path}. Stop writers and review the partial formatting diff before retrying.`);
      await writeBytes(path, change.bytes, change.mode);
    }
    const result = { status: "normalized", changedFiles: changes.map((item) => item.path), baselineChanged: false, humanReviewRequired: true };
    console.log(JSON.stringify(result, null, 2));
    return result;
  });
}

export async function createRelease(root, options = {}) {
  await assertNoSymlink(root);
  const config = await readJson(await safePath(root, "harness.config.json"));
  const version = cleanInline(options.version ?? config.harnessVersion);
  if (!VERSION.test(version)) throw new Error("Release version must be a three-part semantic version.");
  if (version !== config.harnessVersion) throw new Error("Release version must match harness.config.json; update and review the version before packaging.");
  const relativeOutput = options.output ?? `.harness/releases/${version}`;
  if (!String(relativeOutput).startsWith(".harness/releases/")) throw new Error("Release output must be under .harness/releases/.");
  const output = await safePath(root, relativeOutput, "release output");
  if (await exists(output)) throw new Error("Release output already exists; releases are immutable.");
  const payloads = [];
  for (const path of await collectOwned(root)) {
    const source = await safePath(root, path);
    const info = await lstat(source);
    if (!info.isFile()) throw new Error(`Release entry must be a file: ${path}`);
    const bytes = await readFile(source);
    if (managedUtf8Text(path, bytes)?.includes("\r\n")) throw new Error(`Managed UTF-8 text contains CRLF: ${path}. Run npm run harness -- release normalize --yes, review the diff, then retry. Do not rebuild an existing upstream baseline from downstream files.`);
    payloads.push({ path, bytes, mode: info.mode & 0o777 });
  }
  const manifest = validateManifest({
    schemaVersion: 1, version, releasedAt: timestamp(),
    managedFiles: payloads.map((item) => ({ path: item.path, sha256: sha256(item.bytes), strategy: "replace", bytes: item.bytes.length, executable: Boolean(item.mode & 0o111) })),
    migrations: [{ type: "manual-review", paths: ["package.json", "package-lock.json", "README.md", ".vscode/", "docs/product/", "work/", "apps/", "resources/", "src/"], description: "These downstream-owned files are never overlaid. Review required scripts, dependency or product migrations separately. Stop agents before applying a harness update." }],
  });
  const stagingRelative = `${relativeOutput}.staging-${randomUUID()}`;
  const staging = await safePath(root, stagingRelative, "release staging");
  await mkdir(staging, { recursive: true });
  for (const item of payloads) await writeBytes(await safePath(staging, `files/${item.path}`), item.bytes, item.mode);
  await writeJson(await safePath(staging, "manifest.json"), manifest);
  await renameWithRetry(staging, output);
  console.log(repoRelative(root, join(output, "manifest.json")));
  return { manifest, path: repoRelative(root, output), manifestPath: repoRelative(root, join(output, "manifest.json")) };
}

// Publication validates the current source, never a cached older release.
// Exact membership catches newly added managed files omitted from a stale stamp.
export function assertPublicationCommitFiles(manifest, trackedPaths) {
  const committed = trackedPaths.filter(path => owned(path)).sort();
  const stamped = manifest.managedFiles.map(item => item.path).sort();
  if (JSON.stringify(committed) !== JSON.stringify(stamped)) throw new Error('送信commitの管理file集合がstampと一致しません。削除や追加も含めてcommitしてください。');
  // 配布元の作業記録（work/）は公開しない（2026-09-29から）。git add -f などで追跡に戻った記録を送らない。
  const records = trackedPaths.filter(path => path.startsWith('work/') && path !== 'work/.gitignore');
  if (records.length) throw new Error(`配布元の作業記録が送信commitに含まれています（${records.length}件: ${records.slice(0, 3).join(', ')}${records.length > 3 ? ' ほか' : ''}）。work/ は work/.gitignore 以外を追跡しません。`);
}

export async function inspectPublicationSource(root) {
  if (await exists(await safePath(root, 'product.config.json'))) throw new Error('案件ではなくハーネス開発元で公開検査してください。');
  const release = await readManagedSource(root, 'harness/base-release.json', '');
  const current = await collectOwned(root);
  const stamped = release.manifest.managedFiles.map(item => item.path).sort();
  if (JSON.stringify(current) !== JSON.stringify(stamped)) {
    const missing = current.filter(path => !stamped.includes(path));
    const extra = stamped.filter(path => !current.includes(path));
    throw new Error(`stampの管理対象が現在のsourceと一致しません。未収録: ${missing.join(', ')}; 余分: ${extra.join(', ')}`);
  }
  for (const path of ['harness.config.json', 'package.json', 'package-lock.json']) {
    const absolute = await safePath(root, path);
    const info = await lstat(absolute);
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error(`版情報の形式/上限が不正: ${path}`);
    const value = await readJson(absolute);
    const versions = path === 'harness.config.json' ? [value.harnessVersion]
      : path === 'package-lock.json' ? [value.version, value.packages?.['']?.version] : [value.version];
    if (versions.some(version => version !== release.manifest.version)) throw new Error(`stampと版が不一致: ${path}`);
  }
  const notes = `docs/harness/releases/${release.manifest.version}.md`;
  if (!release.contents.get(notes)?.length) throw new Error(`変更・互換性・移行案内を配布物に含めてください: ${notes}`);
  return { manifest: release.manifest, manifestSha256: release.manifestSha256, managedPaths: current };
}

export function assertPublicationUpgrade(current, previous) {
  validateManifest(current); validateManifest(previous);
  const order = versionCompare(current.version, previous.version);
  if (order < 0) throw new Error('mainへの公開版を戻すことはできません。新しい版で修正してください。');
  const identity = value => JSON.stringify({ files: [...value.managedFiles].sort((a,b)=>a.path.localeCompare(b.path)), migrations: value.migrations });
  if (order === 0 && identity(current) !== identity(previous)) throw new Error('同じ公開版の内容変更は拒否します。新版としてstampしてください。');
}

// Register a supplied upstream snapshot, never a snapshot of the current product.
// Existing local edits must remain visible as conflicts when a later update is planned.
export async function registerBaseline(root, options = {}) {
  if (!options.manifest) throw new Error("baseline registration requires --manifest pointing to a repository-relative upstream manifest.");
  const source = await safePath(root, options.manifest, "upstream baseline manifest");
  if (!(await lstat(source)).isFile()) throw new Error("Upstream baseline manifest must be a regular file.");
  const sourceText = await readFile(source, "utf8");
  const manifest = validateManifest(JSON.parse(sourceText));
  const manifestSha256 = sha256(JSON.stringify(manifest));
  const lock = await safePath(root, ".harness/update", "baseline registration lock");
  return withFileLock(lock, async () => {
    const current = await baselineState(root);
    if (current.manifest) {
      if (sha256(JSON.stringify(current.manifest)) !== manifestSha256) throw new Error("An installed baseline already exists and differs from the supplied upstream manifest; registration never overwrites it.");
      const result = { status: "already-registered", path: INSTALLED, version: manifest.version };
      console.log(JSON.stringify(result, null, 2));
      return result;
    }
    const path = await safePath(root, INSTALLED, "installed baseline");
    await writeJson(path, {
      schemaVersion: 1, installedAt: timestamp(), manifestSha256, manifest,
      provenance: { type: "supplied-upstream-manifest", path: options.manifest, sourceSha256: sha256(sourceText), currentProductFilesSnapshotted: false, identityAuthenticated: false },
    });
    const result = { status: "registered", path: INSTALLED, version: manifest.version };
    console.log(JSON.stringify(result, null, 2));
    return result;
  });
}

export async function planUpdate(root, options = {}) {
  await assertNoSymlink(root);
  const source = isAbsolute(String(options.source ?? "")) ? options.source : resolve(root, String(options.source ?? ""));
  if (!options.source) throw new Error("update plan requires --source.");
  const release = await readRelease(source);
  const baseline = await baselineState(root, options.baseline ?? INSTALLED);
  const operations = await operationsFor(root, release, baseline);
  const id = `update-${compactTimestamp()}-${randomUUID().slice(0, 8)}`;
  const contract = {
    id, targetRoot: resolve(root), sourceRoot: release.root, sourceManifestSha256: release.manifestSha256,
    fromVersion: baseline.manifest?.version ?? null, toVersion: release.manifest.version,
    baselinePath: baseline.path, baselineSha256: baseline.sha256, installedStateSha256: (await baselineState(root)).sha256,
    operations,
    ...(options.sourceSelection ? { sourceSelection: options.sourceSelection } : {}),
  };
  const plan = { schemaVersion: 1, createdAt: timestamp(), dryRun: true, contract, planHash: sha256(JSON.stringify(contract)), canApply: operations.every((item) => item.action !== "conflict"), conflicts: operations.filter((item) => item.action === "conflict"), migrations: release.manifest.migrations, warning: "No product files, remote repository, or Git history are changed. Review this plan; --yes is required for application. Baseline hashes are integrity records, not authenticated approvals." };
  const relativeOutput = options.output ?? `.harness/updates/${id}.json`;
  if (!String(relativeOutput).startsWith(".harness/updates/")) throw new Error("Update plans must be under .harness/updates/.");
  const output = await safePath(root, relativeOutput, "update plan");
  if (await exists(output)) throw new Error("Update plan output already exists.");
  await writeJson(output, plan);
  if (!options.quiet) console.log(repoRelative(root, output));
  return { ...plan, path: repoRelative(root, output) };
}

export async function applyUpdate(root, options = {}) {
  if (options.yes !== true) throw new Error("Review the dry-run plan and pass --yes to apply the update.");
  if (!options.plan) throw new Error("update apply requires --plan.");
  const plan = await readJson(await safePath(root, options.plan, "update plan"));
  if (plan.schemaVersion !== 1 || !plan.contract || plan.planHash !== sha256(JSON.stringify(plan.contract))) throw new Error("Update plan hash is invalid.");
  const contract = plan.contract;
  if (!/^update-[a-zA-Z0-9-]+$/.test(contract.id ?? "") || contract.targetRoot !== resolve(root)) throw new Error("Update plan belongs to a different target repository.");
  if (!plan.canApply || !Array.isArray(contract.operations) || contract.operations.some((item) => item.action === "conflict")) throw new Error("Update has downstream conflicts; no file was changed.");
  for (const operation of contract.operations) if (!owned(operation.path) || !["keep", "adopt", "add", "update", "delete"].includes(operation.action)) throw new Error("Update plan contains an invalid managed operation.");
  const lock = await safePath(root, ".harness/update", "update lock");
  return withFileLock(lock, async () => {
    const release = await readRelease(contract.sourceRoot);
    if (release.manifestSha256 !== contract.sourceManifestSha256) throw new Error("Source release changed since planning.");
    const baseline = await baselineState(root, contract.baselinePath);
    if (baseline.sha256 !== contract.baselineSha256 || (await baselineState(root)).sha256 !== contract.installedStateSha256) throw new Error("Installed baseline changed since planning.");
    const operations = await operationsFor(root, release, baseline);
    if (JSON.stringify(operations) !== JSON.stringify(contract.operations)) throw new Error("Downstream files changed since planning; generate a new plan.");
    const backupRelative = `.harness/backups/${contract.id}`;
    const backup = await safePath(root, backupRelative, "update backup");
    if (await exists(backup)) throw new Error("Update was already applied or interrupted; inspect its existing backup before retrying.");
    await mkdir(backup, { recursive: true });
    const journal = { schemaVersion: 1, id: contract.id, planPath: options.plan, planHash: plan.planHash, sourceManifestSha256: release.manifestSha256, startedAt: timestamp(), status: "prepared", plannedOperations: operations, backups: [], operations: [], warning: "Backups preserve pre-update bytes. Recovery is an explicit operator action; this is not an automatic rollback. Inspect every planned operation after a process crash, even if it is absent from completed operations." };
    for (const operation of operations.filter((item) => ["update", "delete"].includes(item.action))) {
      const target = await safePath(root, operation.path);
      const backupPath = await safePath(backup, `files/${operation.path}`);
      await mkdir(dirname(backupPath), { recursive: true });
      await copyFile(target, backupPath);
      if (sha256(await readFile(backupPath)) !== operation.beforeSha256) throw new Error("A downstream file changed while backing it up; no managed file was modified.");
      journal.backups.push({ path: operation.path, backupPath: `files/${operation.path}`, sha256: operation.beforeSha256 });
    }
    const installedPath = await safePath(root, INSTALLED);
    if (await exists(installedPath)) {
      await copyFile(installedPath, await safePath(backup, "installed-release.json"));
      journal.installedBaselineBackup = "installed-release.json";
    }
    const journalPath = await safePath(backup, "recovery.json");
    await writeJson(journalPath, journal);
    try {
      for (const operation of operations.filter((item) => ["add", "update", "delete"].includes(item.action))) {
        const current = await fileState(root, operation.path);
        if ((current?.sha256 ?? null) !== operation.beforeSha256) throw new Error(`Concurrent downstream change detected: ${operation.path}`);
        const target = await safePath(root, operation.path);
        if (operation.action === "delete") await unlinkWithRetry(target);
        else {
          const metadata = release.manifest.managedFiles.find((item) => item.path === operation.path);
          await writeBytes(target, release.contents.get(operation.path), current?.mode ?? (metadata.executable ? 0o755 : 0o644));
        }
        journal.operations.push(operation);
        journal.status = "applying";
        await writeJson(journalPath, journal);
      }
      // Verify all resulting bytes, including keep/adopt, before claiming the new baseline.
      // Concurrent writers can otherwise corrupt an earlier write while later files apply.
      for (const operation of operations) {
        const current = await fileState(root, operation.path);
        if ((current?.sha256 ?? null) !== operation.afterSha256) throw new Error(`Post-update verification failed: ${operation.path}`);
      }
      if ((await baselineState(root)).sha256 !== contract.installedStateSha256) throw new Error("Installed baseline changed during application.");
      await writeJson(installedPath, { schemaVersion: 1, installedAt: timestamp(), manifestSha256: sha256(JSON.stringify(release.manifest)), manifest: release.manifest });
      journal.status = "applied";
      journal.finishedAt = timestamp();
      await writeJson(journalPath, journal);
    } catch (error) {
      journal.status = "interrupted";
      journal.error = error.message;
      await writeJson(journalPath, journal);
      throw new Error(`Update interrupted. Inspect ${backupRelative}/recovery.json; backups are retained. ${error.message}`);
    }
    const result = { status: "applied", version: release.manifest.version, backupPath: backupRelative, changedFiles: journal.operations.length, deletedFiles: journal.operations.filter((item) => item.action === "delete").map((item) => item.path), managedFilesVerified: release.manifest.managedFiles.length, humanReviewRequired: true };
    if (!options.quiet) console.log(JSON.stringify(result, null, 2));
    return result;
  });
}
