// 配る文書と区分の一覧が、Databricks の古い名前・無くなった公式 skill を今の物として書いていない事。
// リポジトリの実物を読むだけで、Databricks にも外にも接続しない。
//
// 対象: 標準の文書（docs/product/standards/）、docs/harness/ と harness/ の .md、harness/workloads.json。
// 標準の文書は案件の持ち物で、更新では上書きされない（旧版から更新した案件・書き換えた案件では旧い文のまま）。そのため、新しい案件に置く
// 配布物の写し（harness/project-bootstrap.json）をどこでも確かめ、正本の docs/product/standards/ は開発元だけで確かめる（docs.test の FRONTEND と同じ扱い）。
// 除く物と理由:
// - docs/harness/releases/: 過去の版の案内。出した時の事実を書いた物なので書き換えない。
// - harness/databricks-official-skills.json: 公式 skill の台帳。上流に無い skill の名前を持つのが役目。
// - harness/vendor-patches.json: 公式 skill の原文の目印（古い語を含む）を持つのが役目。
// - harness/base-release.json: 配るファイルの一覧。同梱の skill のパスに古い名前が出る。
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isHarnessSource } from "../tools/lib/project-presence.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set(["docs/harness/releases"]);
const STANDARD = "docs/product/standards/DATABRICKS.md";
const BOOTSTRAP = "harness/project-bootstrap.json";

async function markdownUnder(relative) {
  const found = [];
  let entries;
  try { entries = await readdir(join(root, relative), { withFileTypes: true }); } catch { return found; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${relative}/${entry.name}`;
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(path)) found.push(...await markdownUnder(path)); }
    else if (entry.name.endsWith(".md")) found.push(path);
  }
  return found;
}

// 標準の文書の { path, text }。配布物の写しは必ず、正本は開発元だけ。
async function standardDocuments() {
  const files = JSON.parse(await readFile(join(root, BOOTSTRAP), "utf8")).files;
  const documents = Object.entries(files).filter(([path]) => path.startsWith("docs/product/standards/")).map(([path, text]) => ({ path: `${BOOTSTRAP} の ${path}`, text }));
  assert.ok(typeof files[STANDARD] === "string", "標準の文書の写しを読めている");
  if (await isHarnessSource(root)) {
    const paths = await markdownUnder("docs/product/standards");
    assert.ok(paths.includes(STANDARD), "標準の文書の正本を読めている");
    for (const path of paths) documents.push({ path, text: await readFile(join(root, path), "utf8") });
  }
  return documents;
}

async function distributedLines() {
  const paths = [
    ...await markdownUnder("docs/harness"),
    ...await markdownUnder("harness"),
    "harness/workloads.json",
  ];
  const documents = await standardDocuments();
  for (const path of paths) documents.push({ path, text: await readFile(join(root, path), "utf8") });
  const lines = [];
  for (const { path, text } of documents) text.split(/\r?\n/).forEach((line, index) => lines.push({ where: `${path}:${index + 1}`, line }));
  assert.ok(paths.some((path) => path.startsWith("harness/skills/")), "skill の正本を読めている");
  return lines;
}

const offenders = (lines, hit, allowed) => lines.filter(({ line }) => hit.test(line) && !allowed.test(line)).map(({ where, line }) => `${where}: ${line.trim().slice(0, 160)}`);

test("配る文書と区分は、上流に無い公式 skill databricks-agent-bricks を引かない", async () => {
  const lines = await distributedLines();
  assert.deepEqual(offenders(lines, /databricks-agent-bricks/, /$^/), []);
});

test("Supervisor Agent を書く行は、legacy である事を同じ行に書く", async () => {
  const lines = await distributedLines();
  assert.ok(lines.some(({ line }) => /Supervisor Agent/.test(line)), "Supervisor Agent の扱いを書いた行がある");
  assert.deepEqual(offenders(lines, /Supervisor Agent/, /legacy/i), []);
});

test("Genie space を書く行は、旧名である事を同じ行に書く", async () => {
  const lines = await distributedLines();
  assert.ok(lines.some(({ line }) => /Genie [sS]pace/.test(line)), "旧名を添えた行がある");
  assert.deepEqual(offenders(lines, /Genie [sS]pace/, /旧|formerly/), []);
});

// 標準の文書の節「名前の対応」の表の行（旧名の欄を持つ行）の場所。
async function renameTableRows() {
  const rows = new Set();
  for (const { path, text } of (await standardDocuments()).filter((item) => item.path.endsWith(STANDARD))) {
    const before = rows.size;
    let inside = false;
    text.split(/\r?\n/).forEach((line, index) => {
      if (/^## /.test(line)) inside = line.trim() === "## 名前の対応";
      else if (inside && line.startsWith("|")) rows.add(`${path}:${index + 1}`);
    });
    assert.ok(rows.size - before >= 3, `節「名前の対応」の表を読めている: ${path}`);
  }
  return rows;
}

test("改名された製品の旧名を書く行は、旧名である事を同じ行に書くか、名前の対応の表の行である", async () => {
  const lines = await distributedLines();
  const rows = await renameTableRows();
  const oldNames = /Databricks Vector Search|Databricks One|Genie Ontology|Genie Search/;
  const hits = lines.filter(({ line }) => oldNames.test(line));
  for (const name of ["Databricks Vector Search", "Databricks One", "Genie Ontology", "Genie Search"]) {
    assert.ok(hits.some(({ where, line }) => rows.has(where) && line.includes(name)), `名前の対応の表に ${name} の行がある`);
  }
  const bad = hits.filter(({ where, line }) => !rows.has(where) && !/旧|formerly/.test(line)).map(({ where, line }) => `${where}: ${line.trim().slice(0, 160)}`);
  assert.deepEqual(bad, []);
});

test("区分が引く skill は、台帳の「同梱にあって上流に無い skill」と交わらない", async () => {
  const workloads = JSON.parse(await readFile(join(root, "harness/workloads.json"), "utf8"));
  const ledger = JSON.parse(await readFile(join(root, "harness/databricks-official-skills.json"), "utf8"));
  assert.ok(Array.isArray(ledger.bundledNotUpstream), "台帳に bundledNotUpstream がある");
  assert.ok(workloads.workloads.length > 0);
  const gone = new Set(ledger.bundledNotUpstream);
  const hits = workloads.workloads.flatMap((item) => item.skills.filter((skill) => gone.has(skill)).map((skill) => `${item.id}: ${skill}`));
  assert.deepEqual(hits, []);
});
