// 確かめた日を持つ文書・台帳・知見の、見直しの期日の知らせ。
// 一時フォルダーの fixture とリポジトリの実物を読むだけで、Databricks にも外にも接続しない。
// 今日の日付には頼らない（today は必ず渡す）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isHarnessSource } from "../tools/lib/project-presence.mjs";
import { doctorDatabricks } from "../tools/lib/databricks.mjs";
import { DEFAULT_REVIEW_DAYS, GUIDE_HARNESS, GUIDE_PRODUCT, collectFreshness, documentDates, freshnessCommand, freshnessNotice } from "../tools/lib/freshness.mjs";
import { STALE_AFTER_DAYS } from "../tools/lib/official-skills.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TODAY = "2026-12-25";

async function tempRoot(t) {
  const base = await realpath(tmpdir());
  const prefix = "harness-freshness-";
  const dir = await mkdtemp(join(base, prefix));
  t.after(async () => {
    assert.ok(dir.startsWith(`${base}${sep}`) && dir.slice(base.length + 1).startsWith(prefix));
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}
async function put(root, path, content) {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
}
const byPath = (items) => Object.fromEntries(items.map((item) => [item.path, item]));
const knowledge = (status, reviewAfter) => `---\ntitle: fixture\nstatus: ${status}\nkind: fact\nverified_at: 2026-09-03T19:26:50Z\nreview_after: ${reviewAfter}\nsupersedes: none\n---\n\n本文\n`;

test("文書: 期日を過ぎた物は overdue で過ぎた日数を持ち、期日の内は current になる", async (t) => {
  const root = await tempRoot(t);
  await put(root, "docs/product/standards/OLD.md", "# 古い標準\n\n最終確認: 2026-10-04\n次の見直し: 2026-11-04\n\n本文\n");
  await put(root, "docs/product/standards/NEW.md", "# 新しい標準\n\n最終確認: 2026-12-25\n次の見直し: 2027-01-25\n");
  await put(root, "docs/product/standards/EDGE.md", "# 期日の当日\n\n最終確認: 2026-11-25\n次の見直し: 2026-12-25\n");
  await put(root, "docs/product/standards/PLAIN.md", "# 日付の行が無い文書\n\n本文だけ。\n");
  const items = byPath(await collectFreshness(root, { today: TODAY }));
  assert.deepEqual(items["docs/product/standards/OLD.md"], {
    path: "docs/product/standards/OLD.md", kind: "document", checkedAt: "2026-10-04", reviewAfter: "2026-11-04", overdueDays: 51, state: "overdue",
  });
  assert.equal(items["docs/product/standards/NEW.md"].state, "current");
  assert.equal(items["docs/product/standards/NEW.md"].overdueDays, 0);
  assert.equal(items["docs/product/standards/EDGE.md"].state, "current", "期日の当日はまだ過ぎていない");
  assert.equal(items["docs/product/standards/PLAIN.md"], undefined, "日付の行が無い文書は対象外");
});

test("文書: 次の見直しが無ければ、確認の日から 90 日が期日になる", async (t) => {
  const root = await tempRoot(t);
  await put(root, "docs/harness/operations/GUIDE.md", "# 手引き\n\n確認日: 2026-09-08。対象はAWS公式資料を基準とします。\n");
  assert.equal(DEFAULT_REVIEW_DAYS, 90);
  const within = byPath(await collectFreshness(root, { today: "2026-12-07" }))["docs/harness/operations/GUIDE.md"];
  assert.deepEqual([within.checkedAt, within.reviewAfter, within.state], ["2026-09-08", "2026-12-07", "current"]);
  const over = byPath(await collectFreshness(root, { today: "2026-12-08" }))["docs/harness/operations/GUIDE.md"];
  assert.deepEqual([over.state, over.overdueDays], ["overdue", 1]);
});

test("文書: 1 行に 2 つ並ぶ形と、後ろに文が続く形を読む。先頭の行より後ろの日付は読まない", async (t) => {
  assert.deepEqual(documentDates("# 設計\n\n最終確認: 2026-09-28（0.9.0候補）。次の見直し: 2026-10-28\n"), { checked: "2026-09-28", review: "2026-10-28", malformed: false });
  const root = await tempRoot(t);
  await put(root, "docs/harness/design/ARCHITECTURE.md", "# 設計\n\n最終確認: 2026-09-28（0.9.0候補）。次の見直し: 2026-10-28\n");
  await put(root, "docs/harness/design/DEEP.md", `# 設計\n${"\n本文".repeat(20)}\n最終確認: 2020-01-01\n`);
  const items = byPath(await collectFreshness(root, { today: TODAY }));
  assert.deepEqual([items["docs/harness/design/ARCHITECTURE.md"].reviewAfter, items["docs/harness/design/ARCHITECTURE.md"].overdueDays], ["2026-10-28", 58]);
  assert.equal(items["docs/harness/design/DEEP.md"], undefined);
});

test("台帳: 3 つの JSON は確認の日から 90 日、公式 skill の台帳は official-skills と同じ日数が期日になる", async (t) => {
  const root = await tempRoot(t);
  await put(root, "harness/toolchain.lock.json", { verifiedAt: "2026-09-04" });
  await put(root, "harness/workloads.json", { verifiedAt: "2026-12-01" });
  await put(root, "vendor/databricks-skills.lock.json", { retrievedAt: "2026-09-26" });
  await put(root, "harness/databricks-official-skills.json", { checkedAt: "2026-11-01" });
  const items = byPath(await collectFreshness(root, { today: TODAY }));
  assert.deepEqual(items["harness/toolchain.lock.json"], { path: "harness/toolchain.lock.json", kind: "ledger", checkedAt: "2026-09-04", reviewAfter: "2026-12-03", overdueDays: 22, state: "overdue" });
  assert.equal(items["harness/workloads.json"].state, "current");
  assert.deepEqual([items["vendor/databricks-skills.lock.json"].reviewAfter, items["vendor/databricks-skills.lock.json"].state], ["2026-12-25", "current"]);
  assert.equal(STALE_AFTER_DAYS, 45, "公式 skill の台帳の日数は変えていない");
  const ledger = items["harness/databricks-official-skills.json"];
  assert.deepEqual([ledger.reviewAfter, ledger.state, ledger.overdueDays], ["2026-12-16", "overdue", 9]);
  // 閾値の境目: 45 日ちょうどは期日の内、46 日目から過ぎた物。
  assert.equal(byPath(await collectFreshness(root, { today: "2026-12-16" }))["harness/databricks-official-skills.json"].state, "current");
  assert.equal(byPath(await collectFreshness(root, { today: "2026-12-17" }))["harness/databricks-official-skills.json"].state, "overdue");
});

test("知見: status が current で review_after を過ぎた物だけが出る。superseded と INDEX.md は出ない", async (t) => {
  const root = await tempRoot(t);
  await put(root, "docs/harness/knowledge/old-current.md", knowledge("current", "2026-10-04"));
  await put(root, "docs/harness/knowledge/old-superseded.md", knowledge("superseded", "2026-10-04"));
  await put(root, "docs/product/knowledge/future.md", knowledge("current", "2027-03-01"));
  await put(root, "docs/product/knowledge/営業日境界.md", knowledge("current", "2026-12-08"));
  await put(root, "docs/harness/knowledge/INDEX.md", "# index\n\n最終確認: 2020-01-01\n");
  const items = await collectFreshness(root, { today: TODAY });
  assert.deepEqual(items.filter((item) => item.state === "overdue").map((item) => [item.path, item.kind, item.checkedAt, item.reviewAfter, item.overdueDays]), [
    ["docs/harness/knowledge/old-current.md", "knowledge", "2026-09-03", "2026-10-04", 82],
    ["docs/product/knowledge/営業日境界.md", "knowledge", "2026-09-03", "2026-12-08", 17],
  ]);
  assert.deepEqual(items.filter((item) => item.state === "current").map((item) => item.path), ["docs/product/knowledge/future.md"]);
  assert.equal(items.some((item) => /superseded|INDEX/.test(item.path)), false);
});

test("形の合わない日付・読めない台帳は落とさずに unreadable で知らせ、無いファイルは飛ばす", async (t) => {
  const root = await tempRoot(t);
  await put(root, "docs/product/standards/BAD.md", "# 標準\n\n最終確認: 2026/10/04\n次の見直し: 2026-11-04\n");
  await put(root, "docs/product/standards/NODAY.md", "# 標準\n\n最終確認: 2026-02-30\n");
  await put(root, "harness/toolchain.lock.json", "{ 壊れた JSON");
  await put(root, "harness/workloads.json", { verifiedAt: "去年" });
  await put(root, "docs/harness/knowledge/bad.md", knowledge("current", "来月"));
  const items = await collectFreshness(root, { today: TODAY });
  assert.deepEqual(items.map((item) => [item.path, item.state]), [
    ["docs/product/standards/BAD.md", "unreadable"],
    ["docs/product/standards/NODAY.md", "unreadable"],
    ["harness/toolchain.lock.json", "unreadable"],
    ["harness/workloads.json", "unreadable"],
    ["docs/harness/knowledge/bad.md", "unreadable"],
  ]);
  for (const item of items) assert.equal(item.overdueDays, 0);
  assert.deepEqual(await collectFreshness(await tempRoot(t), { today: TODAY }), [], "何も無いフォルダーでも止まらない");
  await assert.rejects(collectFreshness(root, { today: "2026-13-01" }), /YYYY-MM-DD/);
});

test("コマンド: 過ぎた物を 1 行ずつ出して案内を添え、終了コードは 0。--json は読める。期日の内ならその旨の 1 行", async (t) => {
  const root = await tempRoot(t);
  await put(root, "docs/product/standards/OLD.md", "# 古い標準\n\n最終確認: 2026-10-04\n次の見直し: 2026-11-04\n");
  await put(root, "docs/product/standards/BAD.md", "# 標準\n\n最終確認: いつか\n");
  const text = await freshnessCommand(root, { today: TODAY });
  assert.equal(text.exitCode, 0);
  const lines = text.stdout.split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines.find((line) => line.includes("OLD.md")), /^期日を過ぎた: docs\/product\/standards\/OLD\.md（確認 2026-10-04、期日 2026-11-04、51 日過ぎた）$/);
  assert.match(lines.find((line) => line.includes("BAD.md")), /^日付を読めない: /);
  assert.ok(lines.at(-1).endsWith(`期日を過ぎた物 1 件、日付を読めない物 1 件。公式の文書で確かめ直してから使う。${GUIDE_PRODUCT}`), lines.at(-1));
  assert.equal(lines.at(-1).includes(GUIDE_HARNESS), false, "ハーネスが配る物が過ぎていなければ、その案内は出さない");
  const json = await freshnessCommand(root, { today: TODAY, json: true });
  assert.equal(json.exitCode, 0);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual([parsed.today, parsed.checked, parsed.overdue.map((item) => item.path), parsed.unreadable.map((item) => item.path)],
    [TODAY, 2, ["docs/product/standards/OLD.md"], ["docs/product/standards/BAD.md"]]);
  const fine = await freshnessCommand(root, { today: "2026-11-04" });
  assert.equal(fine.exitCode, 0);
  await rm(join(root, "docs/product/standards/BAD.md"));
  const clean = await freshnessCommand(root, { today: "2026-11-04" });
  assert.deepEqual([clean.exitCode, clean.stdout], [0, "見直しの期日を過ぎた物はありません（2026-11-04 の時点、1 件を確かめた）。"]);
  await assert.rejects(freshnessCommand(root, { today: "12/25" }), /--today/);
});

test("案内の出し分け: ハーネスが配る物と案件の持ち物（docs/product/）で、当たる案内だけを出す", async (t) => {
  assert.match(GUIDE_HARNESS, /ハーネスの更新で置き換わる。最新の版でも期日を過ぎている物は、公式の文書で確かめ直してから使う。$/);
  assert.match(GUIDE_PRODUCT, /案件の持ち物で、ハーネスの更新では置き換わらない。.*見比べて直す。$/);
  const oldDoc = "# 古い文書\n\n最終確認: 2026-10-04\n次の見直し: 2026-11-04\n";
  const last = async (root) => (await freshnessCommand(root, { today: TODAY })).stdout.split("\n").at(-1);

  // ハーネスが配る物だけ（文書・台帳・ハーネスの知見）。
  const harnessOnly = await tempRoot(t);
  await put(harnessOnly, "docs/harness/operations/OLD.md", oldDoc);
  await put(harnessOnly, "harness/toolchain.lock.json", { verifiedAt: "2026-09-04" });
  await put(harnessOnly, "vendor/databricks-skills.lock.json", { retrievedAt: "2026-01-01" });
  await put(harnessOnly, "docs/harness/knowledge/old.md", knowledge("current", "2026-10-04"));
  const harnessLine = await last(harnessOnly);
  assert.ok(harnessLine.endsWith(`期日を過ぎた物 4 件、日付を読めない物 0 件。公式の文書で確かめ直してから使う。${GUIDE_HARNESS}`), harnessLine);
  assert.equal(harnessLine.includes("docs/product/"), false);
  const harnessNotice = await freshnessNotice(harnessOnly, { today: TODAY });
  assert.ok(harnessNotice.includes(GUIDE_HARNESS) && !harnessNotice.includes(GUIDE_PRODUCT), harnessNotice);
  assert.equal(harnessNotice.includes("うち"), false, "docs/product/ の物が無ければ件数を書かない");

  // 案件の持ち物だけ（標準の文書・案件の知見）。
  const productOnly = await tempRoot(t);
  await put(productOnly, "docs/product/standards/OLD.md", oldDoc);
  await put(productOnly, "docs/product/knowledge/old.md", knowledge("current", "2026-10-04"));
  const productLine = await last(productOnly);
  assert.ok(productLine.endsWith(`期日を過ぎた物 2 件、日付を読めない物 0 件。公式の文書で確かめ直してから使う。${GUIDE_PRODUCT}`), productLine);
  assert.equal(productLine.includes(GUIDE_HARNESS), false);
  const productNotice = await freshnessNotice(productOnly, { today: TODAY });
  assert.ok(productNotice.includes(GUIDE_PRODUCT) && !productNotice.includes(GUIDE_HARNESS), productNotice);
  assert.match(productNotice, /うち docs\/product\/ の物 2 件。/);

  // 両方。日付を読めない案件の文書も、案件の持ち物として数える。
  const both = await tempRoot(t);
  await put(both, "docs/harness/design/OLD.md", oldDoc);
  await put(both, "docs/product/standards/OLD.md", oldDoc);
  await put(both, "docs/product/standards/BAD.md", "# 標準\n\n最終確認: いつか\n");
  const bothLine = await last(both);
  assert.ok(bothLine.endsWith(`期日を過ぎた物 2 件、日付を読めない物 1 件。公式の文書で確かめ直してから使う。${GUIDE_HARNESS}${GUIDE_PRODUCT}`), bothLine);
  const bothNotice = await freshnessNotice(both, { today: TODAY });
  assert.ok(bothNotice.includes(`${GUIDE_HARNESS}${GUIDE_PRODUCT}一覧: node tools/harness.mjs freshness`), bothNotice);
  assert.match(bothNotice, /期日を過ぎた文書・台帳・知見が 2 件、日付を読めない物が 1 件あります（うち docs\/product\/ の物 2 件。/);

  // 過ぎた物が無ければ、どちらの案内も出さない。
  const fine = (await freshnessCommand(both, { today: "2026-01-01" })).stdout;
  assert.equal(fine.includes(GUIDE_HARNESS) || fine.includes(GUIDE_PRODUCT), true, "日付を読めない文書が残るので案内は出る");
  await rm(join(both, "docs/product/standards/BAD.md"));
  const clean = (await freshnessCommand(both, { today: "2026-01-01" })).stdout;
  assert.equal(clean.includes(GUIDE_HARNESS) || clean.includes(GUIDE_PRODUCT), false);
  assert.equal(await freshnessNotice(both, { today: "2026-01-01" }), null);
});

const cli = (...args) => spawnSync(process.execPath, [join(repoRoot, "tools/harness.mjs"), "freshness", ...args], { cwd: repoRoot, encoding: "utf8" });

test("リポジトリの実物: 過ぎた物があっても終了コードは 0 で --json が読め、引数の誤りだけ終了 1 になる", async () => {
  // docs/product/ は案件の持ち物で、日付の行を消しても、形の合わない日付にしてもよい（道具は落とさずに知らせる）。案件では、配る物の側だけを確かめる。
  const source = await isHarnessSource(repoRoot);
  const far = cli("--json", "--today", "2099-01-01");
  assert.equal(far.status, 0, far.stderr);
  const report = JSON.parse(far.stdout);
  assert.ok(report.overdue.length > 0, "遠い先の日付では過ぎた物がある");
  if (source) assert.ok(report.overdue.some((item) => item.path === "docs/product/standards/DATABRICKS.md"));
  for (const item of report.overdue) assert.deepEqual(Object.keys(item), ["path", "kind", "checkedAt", "reviewAfter", "overdueDays", "state"]);
  assert.deepEqual(report.unreadable.filter((item) => source || !item.path.startsWith("docs/product/")), [], "実物の日付はどれも読める");
  const text = cli("--today", "2099-01-01");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /公式の文書で確かめ直してから使う。/);
  assert.equal(cli("--today", "tomorrow").status, 1);
  assert.equal(cli("--unknown").status, 1);
});

// 標準の文書は案件の持ち物で、更新では上書きされない（旧版から更新した案件では旧い日付のまま残り、期日の知らせに出るのが正しい）。
// そのため、新しい案件に置く配布物の写しをどこでも確かめ、正本は開発元だけで確かめる。
test("配る実物: 2026-12-25 の時点で、Databricks開発の標準は期日を過ぎた物に入らない（配布物の写し。開発元では正本も）", async (t) => {
  const path = "docs/product/standards/DATABRICKS.md";
  const copy = await tempRoot(t);
  await put(copy, path, JSON.parse(await readFile(join(repoRoot, "harness/project-bootstrap.json"), "utf8")).files[path]);
  for (const root of [copy, ...(await isHarnessSource(repoRoot)) ? [repoRoot] : []]) {
    const standard = (await collectFreshness(root, { today: TODAY })).find((item) => item.path === path);
    assert.ok(standard, "日付の行を読めている");
    assert.equal(standard.state, "current");
    assert.ok(standard.reviewAfter >= TODAY);
  }
});

// doctor: 外部コマンドは偽物の runner だけで受け、home は一時フォルダーへ差し替える。
const success = (payload) => ({ ok: true, status: 0, stdout: JSON.stringify(payload), stderr: "" });
function runner() {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args].join(" "));
    if (args.includes("aitools")) assert.fail(`doctor は aitools を呼ばない: ${command} ${args.join(" ")}`);
    if (args.at(-1) === "--version" && /python|(^|[\\/])py(\.exe)?$/i.test(command)) return { ...success({}), stdout: "Python 3.12.4" };
    if (args[0] === "-v") return { ...success({}), stdout: "Databricks CLI v1.6.0" };
    if (args[0] === "--version") return { ...success({}), stdout: `${command} 3.0.0` };
    if (args.slice(0, 2).join(" ") === "auth profiles") return success({ profiles: [] });
    assert.fail(`Unexpected external operation: ${command} ${args.join(" ")}`);
  };
  return { run, calls };
}
async function doctor(root, home, today, options = {}) {
  const previous = process.exitCode;
  const fake = runner();
  process.exitCode = undefined;
  try {
    const report = await doctorDatabricks(root, options, { run: fake.run, home, env: {}, today, cmdEntry: () => ({ entry: false }) });
    return { report, exitCode: process.exitCode, calls: fake.calls };
  } finally { process.exitCode = previous; }
}

test("doctor: 期日を過ぎた物がある時だけ知らせを出し、検査の数と --strict の終了コードを変えない", async (t) => {
  const root = await tempRoot(t);
  const home = await tempRoot(t);
  t.mock.method(console, "log", () => {});
  await put(root, "harness.config.json", { harnessVersion: "freshness-test" });
  await put(root, "vendor/databricks-skills.lock.json", { retrievedAt: "2026-11-20" });
  await put(root, "docs/product/standards/DATABRICKS.md", "# 標準\n\n最終確認: 2026-10-04\n次の見直し: 2026-11-04\n");

  const within = await doctor(root, home, "2026-11-04");
  assert.equal(within.report.notices, undefined, "期日の内なら知らせの文が無い");
  const over = await doctor(root, home, TODAY);
  assert.deepEqual(over.report.notices.map((item) => item.id), ["standards-freshness"]);
  const detail = over.report.notices[0].detail;
  assert.match(detail, /期日を過ぎた文書・台帳・知見が 1 件/);
  assert.match(detail, /うち docs\/product\/ の物 1 件。/);
  assert.ok(detail.includes(GUIDE_PRODUCT) && !detail.includes(GUIDE_HARNESS), detail);
  assert.match(detail, /docs\/product\/standards\/DATABRICKS\.md/);
  assert.match(detail, /node tools\/harness\.mjs freshness/);
  assert.deepEqual(over.report.summary, within.report.summary, "pass・warn・fail の数は同じ");
  assert.deepEqual(over.report.checks, within.report.checks);
  assert.equal(over.exitCode, within.exitCode);
  assert.deepEqual(over.calls, within.calls, "知らせのために外部コマンドを増やさない");

  const strictWithin = await doctor(root, home, "2026-11-04", { strict: true });
  const strictOver = await doctor(root, home, TODAY, { strict: true });
  assert.equal(strictOver.exitCode, strictWithin.exitCode, "--strict でも終了コードは知らせで変わらない");
  assert.equal(strictOver.report.notices.length, 1);
  assert.equal(strictWithin.report.notices, undefined);
});
