// Databricks の公式 agent skill の台帳（harness/databricks-official-skills.json）と、公式の誤りへの上書きの再検査。
// 台帳は上流のタグから保守者が取った manifest.json と CLI の cli-compat.json から機械で作る。手で持つのは notes だけ。
// 再検査は公式の skill のフォルダー（既定は ~/.databricks/aitools/skills）を読むだけで、CLI は呼ばず、何も書かない。
import { existsSync, statSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { writeJson } from "./shared.mjs";

export const LEDGER_PATH = "harness/databricks-official-skills.json";
export const LEDGER_COMMAND = "node tools/harness.mjs official-skills ledger";
export const STALE_AFTER_DAYS = 45;
const CHANNELS = { skills: "stable", experimental: "experimental" };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TAG = /^v\d+\.\d+\.\d+$/;
const VERSION = /^\d+\.\d+\.\d+$/;

export const RECHECK_LABELS = Object.freeze({
  "still-needed": "まだ要る（目印がある）",
  fixed: "直っている（外す候補）",
  "missing-file": "ファイルが無い",
  "no-signatures": "目印が無い（確かめられない）",
});

function validDate(value) {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function compareVersionsDescending(left, right) {
  const a = left.split(".").map(Number), b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return b[index] - a[index];
  return 0;
}

function workloadList(workloads) {
  const list = Array.isArray(workloads) ? workloads : workloads?.workloads;
  if (!Array.isArray(list)) throw new Error("workloads の一覧を読めません（harness/workloads.json の workloads）。");
  return list;
}

// 台帳を作る。入力の形が違えば止める（黙って空の台帳を作らない）。
export function buildLedger({ manifest, cliCompat, release, cliRelease, checkedAt, vendorSkillNames, workloads, previous = null }) {
  if (typeof release !== "string" || !TAG.test(release)) throw new Error(`--release は vX.Y.Z の形のタグです: ${release}`);
  if (typeof cliRelease !== "string" || !TAG.test(cliRelease)) throw new Error(`--cli-release は vX.Y.Z の形のタグです: ${cliRelease}`);
  if (!validDate(checkedAt)) throw new Error(`--checked-at は YYYY-MM-DD の日付です: ${checkedAt}`);
  if (!manifest || typeof manifest.skills !== "object" || Array.isArray(manifest.skills) || !manifest.skills) throw new Error("manifest に skills の表がありません。");
  if (!cliCompat || typeof cliCompat !== "object" || Array.isArray(cliCompat)) throw new Error("cli-compat は CLI の版を鍵にした表です。");
  if (!Array.isArray(vendorSkillNames)) throw new Error("同梱の skill の名前の一覧が要ります。");
  const catalog = workloadList(workloads);
  const bundled = new Set(vendorSkillNames);
  const skills = Object.entries(manifest.skills).map(([name, entry]) => {
    const channel = CHANNELS[entry?.repo_dir];
    if (!channel) throw new Error(`manifest の ${name} の repo_dir が skills / experimental ではありません: ${entry?.repo_dir}`);
    if (typeof entry.version !== "string" || !entry.version) throw new Error(`manifest の ${name} に version がありません。`);
    return {
      name, channel, version: entry.version, bundled: bundled.has(name),
      workloads: catalog.filter((item) => (item.skills ?? []).includes(name)).map((item) => item.id),
    };
  }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const rows = Object.entries(cliCompat).map(([cli, row]) => {
    if (!VERSION.test(cli) || !row || typeof row !== "object" || Array.isArray(row)) throw new Error(`cli-compat の行を読めません: ${cli}`);
    return { cli, ...row };
  }).sort((a, b) => compareVersionsDescending(a.cli, b.cli));
  const upstream = new Set(skills.map((skill) => skill.name));
  const previousNotes = previous?.notes ?? [];
  if (!Array.isArray(previousNotes)) throw new Error("今の台帳の notes が配列ではありません。直してから作り直してください。");
  return {
    schemaVersion: 1,
    generatedBy: LEDGER_COMMAND,
    checkedAt,
    skillsRelease: release,
    sources: {
      manifest: `https://github.com/databricks/databricks-agent-skills/blob/${release}/manifest.json`,
      cliCompat: `https://github.com/databricks/cli/blob/${cliRelease}/internal/build/cli-compat.json`,
    },
    cliCompat: rows,
    skills,
    bundledNotUpstream: [...bundled].filter((name) => !upstream.has(name)).sort(),
    upstreamNotBundled: skills.filter((skill) => !skill.bundled).map((skill) => skill.name),
    notes: previousNotes,
  };
}

// 台帳の検査。errors は harness check を失敗にする。warnings は報告だけ。
export function checkLedger(ledger, workloads, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const errors = [], warnings = [];
  const shapeError = (message) => errors.push(`公式 skill の台帳（${LEDGER_PATH}）の形が違う: ${message}`);
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) { shapeError("JSON のオブジェクトではない"); return { errors, warnings }; }
  if (ledger.schemaVersion !== 1) shapeError(`schemaVersion が 1 ではない（${ledger.schemaVersion}）`);
  if (!validDate(ledger.checkedAt)) shapeError(`checkedAt が YYYY-MM-DD ではない（${ledger.checkedAt}）`);
  if (typeof ledger.skillsRelease !== "string" || !TAG.test(ledger.skillsRelease)) shapeError(`skillsRelease が vX.Y.Z ではない（${ledger.skillsRelease}）`);
  if (typeof ledger.sources?.manifest !== "string" || typeof ledger.sources?.cliCompat !== "string") shapeError("sources に manifest と cliCompat の出所が無い");
  if (!Array.isArray(ledger.cliCompat) || ledger.cliCompat.some((row) => !row || typeof row.cli !== "string" || !VERSION.test(row.cli))) shapeError("cliCompat が CLI の版（cli）を持つ行の配列ではない");
  for (const key of ["bundledNotUpstream", "upstreamNotBundled"]) {
    if (!Array.isArray(ledger[key]) || ledger[key].some((name) => typeof name !== "string")) shapeError(`${key} が名前の配列ではない`);
  }
  if (!Array.isArray(ledger.notes) || ledger.notes.some((note) => !note || typeof note.text !== "string" || !note.text || typeof note.source !== "string" || !note.source || !validDate(note.checkedAt))) {
    shapeError("notes の各行に text・source・checkedAt（YYYY-MM-DD）が要る");
  }
  const channels = new Map();
  if (!Array.isArray(ledger.skills)) shapeError("skills が配列ではない");
  else for (const skill of ledger.skills) {
    if (!skill || typeof skill.name !== "string" || !Object.values(CHANNELS).includes(skill.channel) || typeof skill.version !== "string"
      || typeof skill.bundled !== "boolean" || !Array.isArray(skill.workloads)) { shapeError(`skills の行が name・channel・version・bundled・workloads を持たない（${skill?.name ?? "名前なし"}）`); continue; }
    channels.set(skill.name, skill.channel);
  }
  let catalog = [];
  try { catalog = workloadList(workloads); } catch (error) { errors.push(error.message); }
  for (const item of catalog) {
    for (const name of item.skills ?? []) {
      if (channels.get(name) === "experimental") errors.push(`workload ${item.id} が experimental の公式 skill ${name} を引いている（stable の skill だけを引く）`);
    }
  }
  if (validDate(ledger.checkedAt) && validDate(today)) {
    const days = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${ledger.checkedAt}T00:00:00Z`)) / 86_400_000);
    if (days > STALE_AFTER_DAYS) warnings.push(`台帳の確認日 ${ledger.checkedAt} から ${days} 日たっている（${STALE_AFTER_DAYS} 日を超えた）。上流の新しいタグで作り直す: ${LEDGER_COMMAND} --manifest … --cli-compat … --release … --cli-release … --write`);
  }
  if (Array.isArray(ledger.bundledNotUpstream) && ledger.bundledNotUpstream.length) {
    warnings.push(`同梱にあって上流（${ledger.skillsRelease}）に無い skill: ${ledger.bundledNotUpstream.join(", ")}`);
  }
  return { errors, warnings };
}

export function renderLedgerCheck(ledger, result) {
  const lines = [];
  if (ledger && typeof ledger === "object") {
    const skills = Array.isArray(ledger.skills) ? ledger.skills : [];
    const stable = skills.filter((skill) => skill.channel === "stable").length;
    lines.push(`公式 skill の台帳: ${LEDGER_PATH}（上流 ${ledger.skillsRelease}、確認日 ${ledger.checkedAt}）`);
    lines.push(`  skill ${skills.length} 個（stable ${stable}・experimental ${skills.length - stable}）、同梱にあるもの ${skills.filter((skill) => skill.bundled).length} 個`);
    if (Array.isArray(ledger.upstreamNotBundled)) lines.push(`  上流にあって同梱に無い: ${ledger.upstreamNotBundled.length ? ledger.upstreamNotBundled.join(", ") : "なし"}`);
  }
  for (const warning of result.warnings) lines.push(`警告: ${warning}`);
  for (const error of result.errors) lines.push(`誤り: ${error}`);
  lines.push(result.errors.length ? `台帳の検査: 誤り ${result.errors.length} 件` : "台帳の検査: 誤りなし");
  return lines.join("\n");
}

function normalizeText(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

function insideDirectory(directory, relativePath) {
  if (typeof relativePath !== "string" || !relativePath) throw new Error(`上書きの path が空です。`);
  const base = resolve(directory), target = resolve(base, relativePath);
  if (!target.startsWith(`${base}${sep}`)) throw new Error(`上書きの path が skill のフォルダーの外を指しています: ${relativePath}`);
  return target;
}

// 上書き（harness/vendor-patches.json）ごとに、公式の skill に誤りの目印が残っているかを見る。失敗にはしない。
export async function recheckPatches({ patches, skillsDir }) {
  const files = Array.isArray(patches?.files) ? patches.files : [];
  const directory = resolve(skillsDir);
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    return { skillsDir: directory, found: false, release: null, results: [], message: `公式の skill のフォルダーが無い: ${directory}（公式の skill を入れていなければ、確かめる物はありません）` };
  }
  let release = null;
  try { release = JSON.parse(await readFile(join(directory, ".state.json"), "utf8")).release ?? null; } catch { release = null; }
  const results = [];
  for (const spec of files) {
    const signatures = Array.isArray(spec.signatures) ? spec.signatures.filter((item) => typeof item === "string" && item.trim()) : [];
    const base = { path: spec.path, checkedAt: spec.checkedAt ?? null, checkedUpstreamVersion: spec.checkedUpstreamVersion ?? null };
    const target = insideDirectory(directory, spec.path);
    if (!signatures.length) { results.push({ ...base, status: "no-signatures", label: RECHECK_LABELS["no-signatures"], matched: [] }); continue; }
    if (!existsSync(target)) { results.push({ ...base, status: "missing-file", label: RECHECK_LABELS["missing-file"], matched: [] }); continue; }
    const text = normalizeText(await readFile(target, "utf8"));
    const matched = signatures.filter((signature) => text.includes(normalizeText(signature)));
    const status = matched.length ? "still-needed" : "fixed";
    results.push({ ...base, status, label: RECHECK_LABELS[status], matched });
  }
  return { skillsDir: directory, found: true, release, results };
}

export function renderRecheck(report) {
  const lines = [`公式の skill のフォルダー: ${report.skillsDir}${report.release ? `（release ${report.release}）` : ""}`];
  if (!report.found) { lines.push(report.message); return lines.join("\n"); }
  if (!report.results.length) lines.push("上書き（harness/vendor-patches.json の files）がありません。");
  for (const item of report.results) {
    lines.push(`- ${item.path}: ${item.label}（前に確かめた日 ${item.checkedAt ?? "不明"}・版 ${item.checkedUpstreamVersion ?? "不明"}）`);
    if (item.matched.length) lines.push(`  残っている目印 ${item.matched.length} 件: ${item.matched.map((value) => `「${value}」`).join(" ")}`);
  }
  lines.push("この再検査は報告だけで、失敗にしません。直っている物は上書きを外す候補です（外すかは保守者が決める）。");
  return lines.join("\n");
}

async function readVendorSkillNames(root) {
  const directory = join(root, "vendor", "databricks-skills");
  if (!existsSync(directory)) return [];
  const names = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(join(directory, entry.name, "SKILL.md"))) names.push(entry.name);
  }
  return names.sort();
}

async function readJsonFile(path, label) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (error) { throw new Error(`${label}を読めません: ${path}（${error.code ?? error.message}）`); }
  try { return JSON.parse(text); } catch (error) { throw new Error(`${label}の JSON を読めません: ${path}（${error.message}）`); }
}

// harness check から呼ぶ。誤りだけを返す（警告は出さない。報告は official-skills ledger --check）。
export async function ledgerProblems(root) {
  let ledger;
  try { ledger = await readJsonFile(join(root, LEDGER_PATH), "公式 skill の台帳"); } catch (error) { return [error.message]; }
  let workloads;
  try { workloads = await readJsonFile(join(root, "harness/workloads.json"), "harness/workloads.json "); } catch (error) { return [error.message]; }
  return checkLedger(ledger, workloads).errors;
}

function only(options, allowed, label) {
  const unknown = [...options._, ...Object.keys(options).filter((key) => key !== "_" && !allowed.includes(key)).map((key) => `--${key.replaceAll("_", "-")}`)];
  if (unknown.length) throw new Error(`${label} で使えない引数: ${unknown.join(" ")}`);
}

function stringOption(options, key, flag) {
  const value = options[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) throw new Error(`${flag} には値を 1 つ指定してください。`);
  return value;
}

// official-skills ledger|recheck。戻り値の exitCode を呼び出し側が使う。
export async function officialSkillsCommand(root, subcommand, options, { home = homedir() } = {}) {
  if (subcommand === "ledger" && options.check !== undefined) {
    only(options, ["check"], "official-skills ledger --check");
    if (options.check !== true) throw new Error("--check は値を取りません。");
    let ledger = null, result;
    try {
      ledger = await readJsonFile(join(root, LEDGER_PATH), "公式 skill の台帳");
      result = checkLedger(ledger, await readJsonFile(join(root, "harness/workloads.json"), "harness/workloads.json "));
    } catch (error) { result = { errors: [error.message], warnings: [] }; }
    return { stdout: renderLedgerCheck(ledger, result), exitCode: result.errors.length ? 1 : 0 };
  }
  if (subcommand === "ledger") {
    only(options, ["manifest", "cli_compat", "release", "cli_release", "checked_at", "write"], "official-skills ledger");
    const manifestPath = stringOption(options, "manifest", "--manifest"), compatPath = stringOption(options, "cli_compat", "--cli-compat");
    const release = stringOption(options, "release", "--release"), cliRelease = stringOption(options, "cli_release", "--cli-release");
    if (!manifestPath || !compatPath || !release || !cliRelease) throw new Error("official-skills ledger には --manifest・--cli-compat・--release・--cli-release が要ります（台帳の検査は --check）。");
    if (options.write !== undefined && options.write !== true) throw new Error("--write は値を取りません。");
    const checkedAt = stringOption(options, "checked_at", "--checked-at") ?? new Date().toISOString().slice(0, 10);
    const ledgerPath = join(root, LEDGER_PATH);
    const previous = existsSync(ledgerPath) ? await readJsonFile(ledgerPath, "今の公式 skill の台帳（notes を残すため）") : null;
    const ledger = buildLedger({
      manifest: await readJsonFile(resolve(manifestPath), "manifest "), cliCompat: await readJsonFile(resolve(compatPath), "cli-compat "),
      release, cliRelease, checkedAt, vendorSkillNames: await readVendorSkillNames(root),
      workloads: await readJsonFile(join(root, "harness/workloads.json"), "harness/workloads.json "), previous,
    });
    if (options.write) {
      await writeJson(ledgerPath, ledger);
      return { stdout: `${LEDGER_PATH} を書きました（上流 ${release}、skill ${ledger.skills.length} 個、notes ${ledger.notes.length} 行）。`, exitCode: 0 };
    }
    return { stdout: JSON.stringify(ledger, null, 2), exitCode: 0 };
  }
  if (subcommand === "recheck") {
    only(options, ["skills_dir", "json"], "official-skills recheck");
    if (options.json !== undefined && options.json !== true) throw new Error("--json は値を取りません。");
    const skillsDir = stringOption(options, "skills_dir", "--skills-dir") ?? join(home, ".databricks", "aitools", "skills");
    const patches = await readJsonFile(join(root, "harness/vendor-patches.json"), "harness/vendor-patches.json ");
    const report = await recheckPatches({ patches, skillsDir });
    return { stdout: options.json ? JSON.stringify(report, null, 2) : renderRecheck(report), exitCode: 0 };
  }
  throw new Error("official-skills ledger|recheck のどれかを指定してください。");
}
