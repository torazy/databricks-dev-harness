// 審判（verdict）の試験。検査は node の終了コードだけで作り、Databricks にも npm にも接続しない。
import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { parseFrontmatter, readJson, exists } from "../tools/lib/shared.mjs";
import { runVerdictCommand, runVerdictWithoutRecord, readVerdict, verdictFile, verdictAcStatus, verdictArtifacts, approvedVerdictContract, checksSha256, contractDrift, frozenVerdictArtifacts, _internal } from "../tools/lib/verdict.mjs";
import { validateSchema, validateDurableArtifacts } from "../tools/lib/schema.mjs";
import { approveViaBoard } from "./helpers/approval-route.mjs";
import { createTask } from "../tools/lib/tasks.mjs";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
const pass = [node, "-e", "process.exit(0)"];
const fail = [node, "-e", "process.exit(1)"];
const REQUIREMENT = "---\nstatus: accepted\n---\n# 売上\n## 受入条件\n- AC-01: 商品を保存する\n- AC-02: 日別集計する\n- AC-03: 画面で確かめる\n- AC-04: 権限を確かめる\n";
const SPEC = [
  "---", "requirement: docs/product/requirements/demo.md", "---", "# 売上 テスト仕様",
  "## 対象と層", "| 層 | 確かめること | 適用 | 理由 |", "|---|---|---|---|", "| 2 | 単体 | 適用する | - |",
  "## テスト一覧", "| テストID | 層 | 対象ID | 環境 | 前提 | 手順 | 期待する結果 | 自動化 | 状態 |", "|---|---|---|---|---|---|---|---|---|",
  "| TC-01 | 2 | AC-01 | local | なし | 保存する | 一致する | tests/ac-01.test.mjs | 作成済み |",
  "| TC-02 | 5 | AC-03 | local | なし | 画面を開く | 見える | 手動 | 未作成 |", "",
].join("\n");

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
}
async function fixture(t, { tools = false } = {}) {
  t.mock.method(console, "log", () => {});
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, "harness-verdict-"));
  t.after(async () => { assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-verdict-/); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  await put(root, "harness.config.json", await readFile(join(repository, "harness.config.json"), "utf8"));
  if (tools) await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT);
  await put(root, "docs/product/architecture/demo.md", "# 設計\n## FN-01 保存\nINSERT\n");
  await put(root, "docs/product/tests/売上-テスト仕様.md", SPEC);
  await put(root, "docs/product/tests/他-テスト仕様.md", "---\nrequirement: docs/product/requirements/other.md\n---\n# 他\n");
  for (const name of ["ac-01", "ac-02", "ac-04"]) await put(root, `tests/${name}.test.mjs`, `// 案件のテスト ${name}\n`);
  await put(root, "work/evidence/human.md", "人が検査の十分さを確かめた記録。\n");
  await put(root, "work/sessions/S-1.md", "---\nid: S-1\ntitle: demo\nstatus: active\nintent: build\nprovider: codex\nphase: build\ngate: product-intent\ngate_status: approved\nrequirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\n---\n");
  await createTask(root, { id: "APP-01", title: "保存を実装", session: "S-1", done_when: "AC-01 の保存と再取得を検証する" });
  return root;
}
const verdict = (root, sub, ...rest) => runVerdictCommand(root, sub, rest);
const add = (root, ac, kind, argv, extra = []) => verdict(root, "check", "add", "--session", "S-1", "--ac", ac, "--kind", kind, ...extra, "--", ...argv);
const withFile = (name) => ["--file", `tests/${name}.test.mjs`]; // test / e2e / benchmark は files が空だと --expect-fail と承認を通らない
const approve = (root) => approveViaBoard(root,{ session: "S-1", gate: "verdict-contract", actor: "owner", evidence: "work/evidence/human.md" });
async function readyForApproval(root) {
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", fail, withFile("ac-01"));
  await add(root, "AC-02", "test", fail, withFile("ac-02"));
  await verdict(root, "check", "add", "--session", "S-1", "--ac", "AC-03", "--kind", "manual", "--note", "人が画面で確かめる");
  await add(root, "AC-04", "bundle-validate", fail);
  const baseline = await verdict(root, "run", "--session", "S-1", "--expect-fail");
  assert.equal(baseline.exitCode, 0, baseline.text);
}

test("verdict init は accepted 要件の全 AC を result null・checks 空で持つ雛形を書き、schema に適合する", async (t) => {
  const root = await fixture(t);
  const result = await verdict(root, "init", "--session", "S-1");
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.path, "work/verdict/S-1.json");
  const json = await readJson(join(root, verdictFile("S-1")));
  const schema = await readJson(join(repository, "harness/schemas/verdict.schema.json"));
  assert.deepEqual(validateSchema(schema, json), []);
  assert.deepEqual(json.items.map((item) => item.ac), ["AC-01", "AC-02", "AC-03", "AC-04"]);
  assert.ok(json.items.every((item) => item.result === null && item.checks.length === 0));
  assert.equal(json.items[0].task, "APP-01", "done_when の AC から task を引く");
  assert.equal(json.items[1].task, null);
  assert.equal(json.baseline, null);
  assert.deepEqual(json.testSpecs, ["docs/product/tests/売上-テスト仕様.md"], "requirement がこの要件のテスト仕様だけ");
  assert.deepEqual(json.hints, [{ ac: "AC-01", files: ["tests/ac-01.test.mjs"], source: "docs/product/tests/売上-テスト仕様.md" }], "自動化の path は hints に残し checks には入れない");
  assert.deepEqual(await readVerdict(root, "S-1"), json);
  assert.deepEqual(await validateDurableArtifacts(root), [], "harness check が verdict JSON を schema で検査する");
});

test("既にある・要件が accepted でない・AC が 0 件の時は拒否して何も書かない", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  const before = await readFile(join(root, verdictFile("S-1")), "utf8");
  await assert.rejects(verdict(root, "init", "--session", "S-1"), /既に審判の記録があります/);
  assert.equal(await readFile(join(root, verdictFile("S-1")), "utf8"), before);
  await rm(join(root, verdictFile("S-1")));
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT.replace("status: accepted", "status: draft"));
  await assert.rejects(verdict(root, "init", "--session", "S-1"), /accepted ではありません/);
  assert.equal(await exists(join(root, verdictFile("S-1"))), false);
  await put(root, "docs/product/requirements/demo.md", "---\nstatus: accepted\n---\n# 売上\n受入条件はまだ無い。\n");
  await assert.rejects(verdict(root, "init", "--session", "S-1"), /受入条件/);
  assert.equal(await exists(join(root, verdictFile("S-1"))), false);
  await assert.rejects(verdict(root, "init", "--session", "../S-1"), /session の形式/);
  await assert.rejects(verdict(root, "init", "--session", "S-1", "--force"), /使い方/);
});

test("合否は検査の終了コードだけ。全部 0 で pass、1 つでも非 0 で fail、manual だけは manual、検査無しは fail、fail があれば終了 1", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", pass);
  await add(root, "AC-01", "e2e", pass);
  await add(root, "AC-02", "test", pass);
  await add(root, "AC-02", "test", fail);
  await verdict(root, "check", "add", "--session", "S-1", "--ac", "AC-03", "--kind", "manual", "--note", "人が画面で確かめる");
  const run = await verdict(root, "run", "--session", "S-1");
  assert.equal(run.exitCode, 1, run.text);
  assert.equal(run.report.status, "fail");
  assert.deepEqual(run.report.failed, ["AC-02", "AC-04"]);
  const json = await readVerdict(root, "S-1");
  const status = Object.fromEntries(json.items.map((item) => [item.ac, item.result.status]));
  assert.deepEqual(status, { "AC-01": "pass", "AC-02": "fail", "AC-03": "manual", "AC-04": "fail" });
  assert.deepEqual(json.items[1].result.checks.map((check) => check.exitCode), [0, 1]);
  assert.deepEqual(json.items[3].result.checks, [], "検査が無い項目は fail で、検査の記録は空");
  for (const check of json.items[0].result.checks) {
    assert.match(check.log, /^work\/evidence\/verdict\/S-1\/AC-01-(?:test|e2e)-.+\.log$/);
    assert.ok(await exists(join(root, check.log)), "出力ログが残る");
    assert.match(check.outputSha256, /^[a-f0-9]{64}$/);
  }
  assert.deepEqual(verdictAcStatus(json, ["AC-01", "AC-03"]), { ok: true, missing: [], notPassed: [] }, "manual の項目は判定から除く");
  assert.deepEqual(verdictAcStatus(json, ["AC-01", "AC-02", "AC-09"]), { ok: false, missing: ["AC-09"], notPassed: ["AC-02"] });
  // --ac / --task で絞る。絞った項目だけ result が更新される。
  const one = await verdict(root, "run", "--session", "S-1", "--ac", "AC-01");
  assert.equal(one.exitCode, 0);
  assert.deepEqual(one.report.items.map((item) => item.ac), ["AC-01"]);
  const byTask = await verdict(root, "run", "--session", "S-1", "--task", "APP-01");
  assert.deepEqual(byTask.report.items.map((item) => item.ac), ["AC-01"]);
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--task", "APP-99"), /task がありません/);
  // --task と --ac は交差。task の done_when に無い AC を --ac で指定しても広げない。
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--task", "APP-01", "--ac", "AC-02"), /AC-02 は task APP-01 の done_when にありません/);
  assert.deepEqual((await verdict(root, "run", "--session", "S-1", "--task", "APP-01", "--ac", "AC-01")).report.items.map((item) => item.ac), ["AC-01"]);
  // 起動できないコマンドは fail として記録し、続行する。
  await add(root, "AC-04", "test", ["definitely-not-a-command-" + process.pid, "x"]);
  const broken = await verdict(root, "run", "--session", "S-1", "--ac", "AC-04");
  assert.equal(broken.exitCode, 1);
  assert.equal((await readVerdict(root, "S-1")).items[3].result.checks[0].exitCode, -1);
});

test("形 3 の要件: done_when の REQ を受入 ID として扱わず、審判の項目は AC だけ。--task は done_when の AC だけを走らせる", async (t) => {
  const root = await fixture(t);
  await put(root, "docs/product/requirements/demo.md", [
    "---", "doc_format: 3", "part: まとまり", "status: accepted", "---", "# 売上", "",
    "## 要求", "", "| 名前 | ID | 状態 |", "|---|---|---|", "| 商品を保存できる | REQ-05 | 合意 |", "| 日別に集計できる | REQ-06 | 合意 |", "",
    "## 受入条件", "", "- AC-01: 商品を保存する（要求: REQ-05）", "- AC-02: 日別集計する（要求: REQ-06）", "",
  ].join("\n"));
  await createTask(root, { id: "APP-02", title: "保存と集計", session: "S-1", done_when: "REQ-05 と REQ-06 を満たし、AC-02 を検証する" });
  await createTask(root, { id: "APP-03", title: "要求だけ", session: "S-1", done_when: "REQ-05 を満たす" });
  assert.equal((await verdict(root, "init", "--session", "S-1")).exitCode, 0);
  const json = await readVerdict(root, "S-1");
  assert.deepEqual(json.items.map((item) => item.ac), ["AC-01", "AC-02"], "REQ は審判の項目にならない");
  await add(root, "AC-01", "test", fail);
  await add(root, "AC-02", "test", pass);
  // REQ-05・REQ-06 は絞り込みに数えず、AC-02 だけを走らせる（AC-01 の fail は数えない）。
  const byTask = await verdict(root, "run", "--session", "S-1", "--task", "APP-02");
  assert.equal(byTask.exitCode, 0, byTask.text);
  assert.deepEqual(byTask.report.items.map((item) => item.ac), ["AC-02"]);
  assert.equal((await readVerdict(root, "S-1")).items[0].result, null, "AC-01 は走らせない");
  // REQ だけの task は審判の受入条件を持たない。
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--task", "APP-03"), /task APP-03 の done_when に審判の受入条件がありません/);
});

test("verdict run --cwd は検査を指定のフォルダーで起こし、result とログは root に書く。root の外・無い・ファイル・--expect-fail との併用は拒否する", async (t) => {
  const root = await fixture(t);
  const worktree = "tmp/worktrees/APP-01";
  await put(root, `${worktree}/cwd-marker.txt`, "worktree\n");
  await verdict(root, "init", "--session", "S-1");
  // 検査は「今のフォルダーに cwd-marker.txt があるか」だけで終了コードを変える。root には置かない。
  await add(root, "AC-01", "test", [node, "-e", "console.log(process.cwd()); process.exit(require('fs').existsSync('cwd-marker.txt') ? 0 : 1)"]);
  const inRoot = await verdict(root, "run", "--session", "S-1", "--task", "APP-01");
  assert.equal(inRoot.exitCode, 1, "省略時は従来どおり root で起こす");
  assert.equal(inRoot.report.cwd, undefined, "省略時は report に cwd を足さない");
  const inWorktree = await verdict(root, "run", "--session", "S-1", "--task", "APP-01", "--cwd", worktree);
  assert.equal(inWorktree.exitCode, 0, inWorktree.text);
  assert.equal(inWorktree.report.cwd, worktree);
  assert.equal(inWorktree.report.mainline, false, "本線の外の run だと report で分かる");
  const json = await readVerdict(root, "S-1");
  assert.equal(json.items[0].result.status, "pass", "result は root の verdict JSON に書く");
  // 本線の外で出た pass は cwd 付きで記録し、done・依存の根拠（verdictAcStatus）では pass と数えない。
  assert.equal(json.items[0].result.cwd, worktree, "result に起こしたフォルダーを残す");
  const schema = await readJson(join(repository, "harness/schemas/verdict.schema.json"));
  assert.deepEqual(validateSchema(schema, json), [], "cwd 付きの result も schema に合う");
  assert.deepEqual(verdictAcStatus(json, ["AC-01"]), { ok: false, missing: [], notPassed: ["AC-01"] }, "本線の外の pass は notPassed");
  const outsideStatus = await verdict(root, "status", "--session", "S-1");
  assert.deepEqual(outsideStatus.report.outsideMainline, ["AC-01"]);
  assert.match(outsideStatus.report.note, /本線の外で出た pass があります（AC-01）/);
  assert.deepEqual(outsideStatus.report.items[0].result, { status: "pass", at: json.items[0].result.at, cwd: worktree, mainline: false });
  const log = json.items[0].result.checks[0].log;
  assert.match(log, /^work\/evidence\/verdict\/S-1\/AC-01-test-.+\.log$/);
  assert.ok((await readFile(join(root, log), "utf8")).includes(join(root, worktree)), "ログは root に残り、検査は worktree で起きた");
  assert.equal(await exists(join(root, worktree, "work")), false, "worktree 側に記録を書かない");
  // 本線で回し直すと cwd の無い result で上書きされ、pass と数える。
  await put(root, "cwd-marker.txt", "mainline\n");
  const mainline = await verdict(root, "run", "--session", "S-1", "--task", "APP-01");
  assert.equal(mainline.exitCode, 0, mainline.text);
  assert.equal(mainline.report.mainline, undefined);
  const rerun = await readVerdict(root, "S-1");
  assert.equal(rerun.items[0].result.status, "pass");
  assert.equal(rerun.items[0].result.cwd, undefined, "本線の run は cwd を書かない");
  assert.deepEqual(verdictAcStatus(rerun, ["AC-01"]), { ok: true, missing: [], notPassed: [] });
  const mainlineStatus = await verdict(root, "status", "--session", "S-1");
  assert.deepEqual(mainlineStatus.report.outsideMainline, []);
  assert.equal(mainlineStatus.report.note, undefined);
  // --cwd が root 自身なら本線の run と同じ（cwd を書かない）。
  assert.equal((await verdict(root, "run", "--session", "S-1", "--task", "APP-01", "--cwd", ".")).exitCode, 0);
  assert.equal((await readVerdict(root, "S-1")).items[0].result.cwd, undefined);
  // 拒否: root の外、存在しない、ファイル、値なし、--expect-fail との併用。result は変わらない。
  const before = await readFile(join(root, verdictFile("S-1")), "utf8");
  const outside = await mkdtemp(join(await realpath(tmpdir()), "harness-verdict-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  for (const [value, pattern] of [["..", /must stay inside the repository/], [outside, /must stay inside the repository/], ["tmp/worktrees/none", /--cwd のフォルダーがありません/], ["tests/ac-01.test.mjs", /--cwd はフォルダーを指定してください/]]) {
    await assert.rejects(verdict(root, "run", "--session", "S-1", "--task", "APP-01", "--cwd", value), pattern, value);
  }
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--cwd"), /--cwd にはフォルダーの path/);
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--expect-fail", "--cwd", worktree), /--expect-fail は root で行います/);
  assert.equal(await readFile(join(root, verdictFile("S-1")), "utf8"), before, "拒否した run は何も書かない");
});

// ---- 書き戻しは走らせた AC の result だけ・記録しない run ----------------------------
// 別の書き手の真似: 検査（AC-01）の実行中に、審判の記録を直接書き換える。src/mode.txt が無ければ何もせず終了 1（--expect-fail で fail になる）。
// mode が result なら AC-02 の result と baseline.at を、checks なら AC-02 の checks を書き換える。
const OTHER_WRITER = [
  'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
  'const mode = existsSync("src/mode.txt") ? readFileSync("src/mode.txt", "utf8").trim() : "";',
  "if (!mode) process.exit(1);",
  'const path = "work/verdict/S-1.json";',
  'const json = JSON.parse(readFileSync(path, "utf8"));',
  'const other = json.items.find((item) => item.ac === "AC-02");',
  'if (mode === "result") { other.result = { status: "pass", at: "2026-01-02T03:04:05Z", checks: [] }; json.baseline.at = "2026-01-02T03:04:05Z"; }',
  'if (mode === "checks") other.checks.push({ kind: "manual", argv: [], files: [], note: "別の書き手が足した" });',
  "writeFileSync(path, JSON.stringify(json, null, 2));",
  "",
].join("\n");
async function otherWriterFixture(t) {
  const root = await fixture(t);
  await put(root, "tests/writer.mjs", OTHER_WRITER);
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", [node, "tests/writer.mjs"]);
  await add(root, "AC-02", "test", fail, withFile("ac-02"));
  for (const ac of ["AC-03", "AC-04"]) await verdict(root, "check", "add", "--session", "S-1", "--ac", ac, "--kind", "manual", "--note", "人が確かめる");
  const baseline = await verdict(root, "run", "--session", "S-1", "--expect-fail");
  assert.equal(baseline.exitCode, 0, baseline.text);
  return root;
}

test("verdict run の検査の途中に別の書き手が他の AC の result と baseline を書いても、走らせた AC の result だけを書き戻し、他の書き手の値が残る", async (t) => {
  const root = await otherWriterFixture(t);
  const before = await readVerdict(root, "S-1");
  assert.equal(before.items[0].result.status, "fail", "--expect-fail の結果");
  assert.equal(before.items[1].result.status, "fail");
  await put(root, "src/mode.txt", "result\n");
  const run = await verdict(root, "run", "--session", "S-1", "--ac", "AC-01");
  assert.equal(run.exitCode, 0, run.text);
  assert.deepEqual(run.report.items.map((item) => `${item.ac}:${item.status}`), ["AC-01:pass"]);
  const after = await readVerdict(root, "S-1");
  assert.equal(after.items[0].result.status, "pass", "走らせた AC の result は新しい値");
  assert.notEqual(after.items[0].result.at, undefined);
  assert.deepEqual(after.items[1].result, { status: "pass", at: "2026-01-02T03:04:05Z", checks: [] }, "検査の間に別の書き手が書いた AC-02 の result が残る");
  assert.deepEqual(after.baseline, { ...before.baseline, at: "2026-01-02T03:04:05Z" }, "--expect-fail でない run は baseline を変えない（別の書き手の値のまま）");
  assert.deepEqual(after.hints, before.hints);
  assert.deepEqual(after.items.map((item) => item.checks), before.items.map((item) => item.checks));
  assert.deepEqual(validateSchema(await readJson(join(repository, "harness/schemas/verdict.schema.json")), after), []);
});

test("検査の途中に検査集合（checksSha256）が変わると、書き戻しを拒否し、別の書き手の記録を上書きしない", async (t) => {
  const root = await otherWriterFixture(t);
  const before = await readVerdict(root, "S-1");
  await put(root, "src/mode.txt", "checks\n");
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--ac", "AC-01"), /検査の実行中に審判の記録が変わりました/);
  const after = await readVerdict(root, "S-1");
  assert.notEqual(checksSha256(after), checksSha256(before));
  assert.deepEqual(after.items[1].checks.at(-1), { kind: "manual", argv: [], files: [], note: "別の書き手が足した" }, "別の書き手の変更が残る");
  assert.deepEqual(after.items[0].result, before.items[0].result, "拒否した run の result は書かない");
  assert.equal(after.updatedAt, before.updatedAt, "拒否した run は updatedAt も書かない");
});

test("記録しない run（runVerdictWithoutRecord）は審判の記録のバイトを変えず、CLI と同じ形の report を返し、stale・drift では終了 2 で止まる", async (t) => {
  const root = await fixture(t);
  const worktree = "tmp/worktrees/APP-01";
  await put(root, `${worktree}/cwd-marker.txt`, "worktree\n");
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", [node, "-e", "process.exit(require('fs').existsSync('cwd-marker.txt') ? 0 : 1)"]);
  const path = join(root, verdictFile("S-1"));
  const bytes = await readFile(path);
  const args = ["--session", "S-1", "--task", "APP-01", "--cwd", worktree];
  const unrecorded = await runVerdictWithoutRecord(root, args);
  assert.equal(unrecorded.exitCode, 0, unrecorded.text);
  assert.equal(unrecorded.report.status, "pass");
  assert.equal(unrecorded.report.cwd, worktree);
  assert.equal(unrecorded.report.mainline, false);
  assert.deepEqual(unrecorded.report.failed, []);
  assert.equal(unrecorded.text, JSON.stringify(unrecorded.report, null, 2));
  const log = unrecorded.report.items[0].checks[0].log;
  assert.match(log, /^work\/evidence\/verdict\/S-1\/AC-01-test-.+\.log$/);
  assert.ok(await exists(join(root, log)), "検査のログは残る");
  assert.deepEqual(await readFile(path), bytes, "審判の記録のバイトを変えない");
  // 本線（root）で fail する run も記録しない。終了コードは CLI と同じ 1。
  const failing = await runVerdictWithoutRecord(root, ["--session", "S-1", "--task", "APP-01"]);
  assert.equal(failing.exitCode, 1);
  assert.equal(failing.report.status, "fail");
  assert.deepEqual(failing.report.failed, ["AC-01"]);
  assert.deepEqual(await readFile(path), bytes);
  // CLI の run と同じ形（キーと items の形）。CLI の run は記録する。
  const cli = await verdict(root, "run", ...args);
  assert.equal(cli.exitCode, unrecorded.exitCode);
  assert.deepEqual(Object.keys(unrecorded.report), Object.keys(cli.report));
  assert.deepEqual(unrecorded.report.items.map((item) => ({ ...item, checks: item.checks.map(({ log: _log, ...check }) => check) })), cli.report.items.map((item) => ({ ...item, checks: item.checks.map(({ log: _log, ...check }) => check) })));
  assert.equal((await readVerdict(root, "S-1")).items[0].result.cwd, worktree, "CLI の --cwd は今どおり cwd 付きで記録する");
  // --expect-fail は記録しない run では拒否する。CLI の run は --record のような引数を受け付けない（今どおり）。
  await assert.rejects(runVerdictWithoutRecord(root, ["--session", "S-1", "--expect-fail"]), /記録しない run/);
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--record", "false"), /使い方/);
  // stale: 要件が変わっていれば検査の前に終了 2。
  const stalePath = await readFile(path);
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT + "- AC-05: 後から足した条件\n");
  const stale = await runVerdictWithoutRecord(root, args);
  assert.equal(stale.exitCode, 2);
  assert.equal(stale.report.status, "stale");
  assert.deepEqual(await readFile(path), stalePath);
  // drift: 承認で固定したファイルが変われば終了 2。
  const approved = await fixture(t);
  await readyForApproval(approved);
  await approve(approved);
  const approvedBytes = await readFile(join(approved, verdictFile("S-1")));
  await writeFile(join(approved, "tests/ac-01.test.mjs"), "// 承認後に書き換えた\n");
  const drift = await runVerdictWithoutRecord(approved, ["--session", "S-1", "--task", "APP-01"]);
  assert.equal(drift.exitCode, 2, drift.text);
  assert.equal(drift.report.status, "drift");
  assert.deepEqual(drift.report.drift, ["tests/ac-01.test.mjs"]);
  assert.deepEqual(await readFile(join(approved, verdictFile("S-1"))), approvedBytes);
});

test("requirementSha256 が今の要件と違えば result を書かずに終了 2", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", pass);
  const before = await readFile(join(root, verdictFile("S-1")), "utf8");
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT + "- AC-05: 後から足した条件\n");
  const run = await verdict(root, "run", "--session", "S-1");
  assert.equal(run.exitCode, 2);
  assert.equal(run.report.status, "stale");
  assert.match(run.report.reason, /verdict init --reset で作り直してください（承認済みなら先に verdict revise）/);
  assert.equal(await readFile(join(root, verdictFile("S-1")), "utf8"), before, "result も updatedAt も書かない");
  const status = await verdict(root, "status", "--session", "S-1");
  assert.equal(status.report.stale, true);
  assert.match(status.report.reason, /verdict init --reset/);
});

test("verdict init --reset は要件が変わった後の復旧経路。既存の checks を引き継ぎ、無くなった AC を捨て、新しい AC を checks 空で足し、result を null に戻す（baseline は残し、無くなった AC の記録だけ捨てる）", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", pass, withFile("ac-01"));
  await add(root, "AC-02", "test", fail, withFile("ac-02"));
  await verdict(root, "check", "add", "--session", "S-1", "--ac", "AC-04", "--kind", "manual", "--note", "人が確かめる");
  assert.equal((await verdict(root, "run", "--session", "S-1")).exitCode, 1);
  const old = await readVerdict(root, "S-1");
  await assert.rejects(verdict(root, "init", "--session", "S-1"), /既に審判の記録があります: work\/verdict\/S-1\.json。verdict init --reset で作り直してください（承認済みなら先に verdict revise）/);
  // 要件に AC-05 を足し、AC-04 を外す。
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT.replace("- AC-04: 権限を確かめる\n", "") + "- AC-05: 後から足した条件\n");
  assert.equal((await verdict(root, "run", "--session", "S-1")).report.status, "stale");
  await assert.rejects(verdict(root, "init", "--session", "S-1", "--reset", "yes"), /使い方|--reset は値を取りません/);
  const reset = await verdict(root, "init", "--session", "S-1", "--reset");
  assert.equal(reset.exitCode, 0, reset.text);
  assert.equal(reset.report.status, "reset");
  assert.deepEqual(reset.report.carried, ["AC-01", "AC-02"]);
  assert.deepEqual(reset.report.dropped, ["AC-04"]);
  const json = await readVerdict(root, "S-1");
  assert.deepEqual(json.items.map((item) => item.ac), ["AC-01", "AC-02", "AC-03", "AC-05"]);
  assert.deepEqual(json.items[0].checks, old.items[0].checks, "今も存在する AC の checks は引き継ぐ");
  assert.deepEqual(json.items[1].checks, old.items[1].checks);
  assert.deepEqual(json.items[3].checks, [], "新しい AC は checks 空");
  assert.ok(json.items.every((item) => item.result === null), "result は全部 null に戻る");
  assert.equal(json.baseline, null);
  assert.notEqual(json.requirementSha256, old.requirementSha256);
  assert.equal(json.createdAt, old.createdAt);
  assert.equal(json.items[0].task, "APP-01");
  assert.deepEqual(validateSchema(await readJson(join(repository, "harness/schemas/verdict.schema.json")), json), []);
  const run = await verdict(root, "run", "--session", "S-1");
  assert.equal(run.exitCode, 1, run.text);
  assert.deepEqual(run.report.failed, ["AC-02", "AC-03", "AC-05"]);
  assert.equal((await verdict(root, "status", "--session", "S-1")).report.stale, false);
  // 承認済みの審判は --reset でも作り直せない（先に verdict revise）。revise の後は通る。
  const approvedRoot = await fixture(t);
  await readyForApproval(approvedRoot);
  await approve(approvedRoot);
  const frozen = await readFile(join(approvedRoot, verdictFile("S-1")), "utf8");
  await assert.rejects(verdict(approvedRoot, "init", "--session", "S-1", "--reset"), /承認済みの審判は作り直せません。先に verdict revise/);
  assert.equal(await readFile(join(approvedRoot, verdictFile("S-1")), "utf8"), frozen);
  await verdict(approvedRoot, "revise", "--session", "S-1", "--reason", "要件を直す");
  // reset は baseline を残し、要件から無くなった AC の記録だけ捨てる。全体の checksSha256 は今と合わないので承認は通らない。
  const approvedBaseline = (await readVerdict(approvedRoot, "S-1")).baseline;
  await put(approvedRoot, "docs/product/requirements/demo.md", REQUIREMENT.replace("- AC-04: 権限を確かめる\n", ""));
  assert.equal((await verdict(approvedRoot, "init", "--session", "S-1", "--reset")).report.status, "reset");
  const afterReset = (await readVerdict(approvedRoot, "S-1")).baseline;
  assert.deepEqual(afterReset.items, approvedBaseline.items.filter((record) => record.ac !== "AC-04"));
  assert.equal(afterReset.checksSha256, approvedBaseline.checksSha256);
  await assert.rejects(approve(approvedRoot), /検査集合が変わっています/);
  // 記録が無い時の --reset は普通の init と同じ。
  const freshRoot = await fixture(t);
  assert.equal((await verdict(freshRoot, "init", "--session", "S-1", "--reset")).report.status, "created");
});

test("verdict run --expect-fail は manual 以外の全項目が fail の時だけ baseline を書き、1 つでも pass なら拒否して書かない", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", pass, withFile("ac-01"));
  await add(root, "AC-02", "test", fail, withFile("ac-02"));
  await verdict(root, "check", "add", "--session", "S-1", "--ac", "AC-03", "--kind", "manual", "--note", "人が画面で確かめる");
  await add(root, "AC-04", "test", fail, withFile("ac-04"));
  const rejected = await verdict(root, "run", "--session", "S-1", "--expect-fail");
  assert.equal(rejected.exitCode, 2, rejected.text);
  assert.equal(rejected.report.status, "rejected");
  assert.match(rejected.report.reason, /AC-01/);
  assert.equal((await readVerdict(root, "S-1")).baseline, null);
  await verdict(root, "check", "remove", "--session", "S-1", "--ac", "AC-01", "--index", "0");
  await add(root, "AC-01", "test", fail, withFile("ac-01"));
  const accepted = await verdict(root, "run", "--session", "S-1", "--expect-fail");
  assert.equal(accepted.exitCode, 0, accepted.text);
  const json = await readVerdict(root, "S-1");
  assert.equal(json.baseline.allFailed, true);
  assert.equal(json.baseline.checksSha256, checksSha256(json));
  assert.equal(json.items[2].result.status, "manual", "manual だけの項目は fail を要求しない");
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--expect-fail", "--ac", "AC-01"), /--task \/ --ac と一緒には使えません/);
  // 検査が manual だけなら baseline は書けない。
  const manualRoot = await fixture(t);
  await verdict(manualRoot, "init", "--session", "S-1");
  for (const ac of ["AC-01", "AC-02", "AC-03", "AC-04"]) await verdict(manualRoot, "check", "add", "--session", "S-1", "--ac", ac, "--kind", "manual", "--note", "人が確かめる");
  const onlyManual = await verdict(manualRoot, "run", "--session", "S-1", "--expect-fail");
  assert.equal(onlyManual.exitCode, 2);
  assert.equal((await readVerdict(manualRoot, "S-1")).baseline, null);
});

test("approval create --gate verdict-contract は baseline が無い・検査集合が違う・検査の無い項目がある・要件が変わった時に拒否する", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  await assert.rejects(approve(root), /検査の無い項目があります/);
  await add(root, "AC-01", "test", fail, withFile("ac-01"));
  await add(root, "AC-02", "test", fail, withFile("ac-02"));
  await verdict(root, "check", "add", "--session", "S-1", "--ac", "AC-03", "--kind", "manual", "--note", "人が画面で確かめる");
  await assert.rejects(approve(root), /検査の無い項目があります: AC-04/);
  await add(root, "AC-04", "test", fail, withFile("ac-04"));
  await assert.rejects(approve(root), /全件 fail の確認/);
  assert.equal(await exists(join(root, "work/approvals/S-1/verdict-contract.json")), false);
  assert.equal((await verdict(root, "run", "--session", "S-1", "--expect-fail")).exitCode, 0);
  await add(root, "AC-04", "test", fail, withFile("ac-04"));
  await assert.rejects(approve(root), /検査集合が変わっています/);
  await verdict(root, "check", "remove", "--session", "S-1", "--ac", "AC-04", "--index", "1");
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT + "\n補足。\n");
  await assert.rejects(approve(root), /要件が審判の作成後に変わっています/);
  assert.equal(parseFrontmatter(await readFile(join(root, "work/sessions/S-1.md"), "utf8")).gate_status, "approved", "拒否では session を変えない");
  assert.equal(await exists(join(root, "work/approvals/S-1/verdict-contract.json")), false);
});

test("承認は verdict JSON・要件・テスト仕様・全 files の sha256 を固定し、承認後は check add / remove を拒否、revise が revoked にして gate を pending に戻す（baseline は残す）", async (t) => {
  const root = await fixture(t);
  await readyForApproval(root);
  const config = await readJson(join(root, "harness.config.json"));
  assert.ok(config.humanGates.includes("verdict-contract"));
  assert.equal(config.humanGates.indexOf("verdict-contract"), config.humanGates.indexOf("ui-mock") + 1);
  const schema = await readJson(join(root, "harness/schemas/approval.schema.json"));
  assert.ok(schema.properties.gate.enum.includes("verdict-contract"));
  const receipt = await approve(root);
  assert.equal(receipt.verdictPath, "work/verdict/S-1.json");
  const json = await readVerdict(root, "S-1");
  const expected = ["work/verdict/S-1.json", "docs/product/requirements/demo.md", "docs/product/tests/売上-テスト仕様.md", "tests/ac-01.test.mjs", "tests/ac-02.test.mjs"];
  assert.deepEqual(Object.keys(receipt.artifactHashes).sort(), [...expected, "work/evidence/human.md"].sort());
  assert.deepEqual(verdictArtifacts(json), expected.slice(1));
  assert.deepEqual(validateSchema(schema, await readJson(join(root, "work/approvals/S-1/verdict-contract.json"))), []);
  assert.deepEqual(await validateDurableArtifacts(root), [], "harness check が承認 JSON と verdict JSON を schema で検査する");
  assert.equal(parseFrontmatter(await readFile(join(root, "work/sessions/S-1.md"), "utf8")).gate, "verdict-contract");
  assert.equal((await approvedVerdictContract(root, "S-1")).decision, "approved");
  // 承認後は検査の登録・削除を拒否する。run は通る（実装の進みを見る）。
  await assert.rejects(add(root, "AC-01", "test", pass), /承認済みの審判です。変えるなら verdict revise/);
  await assert.rejects(verdict(root, "check", "remove", "--session", "S-1", "--ac", "AC-01", "--index", "0"), /承認済みの審判です/);
  assert.equal((await verdict(root, "run", "--session", "S-1", "--ac", "AC-01")).exitCode, 1);
  const status = await verdict(root, "status", "--session", "S-1");
  assert.equal(status.report.approved, true);
  assert.equal(status.report.baseline.current, true);
  // revise
  await assert.rejects(verdict(root, "revise", "--session", "S-1"), /使い方/);
  const revised = await verdict(root, "revise", "--session", "S-1", "--reason", "検査を足す");
  assert.equal(revised.report.status, "revoked");
  const revoked = await readJson(join(root, "work/approvals/S-1/verdict-contract.json"));
  assert.equal(revoked.decision, "revoked");
  assert.equal(revoked.reason, "検査を足す");
  assert.match(revoked.revokedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(validateSchema(schema, revoked), []);
  // revise は baseline を消さず、AC ごとの記録を残す（次の --expect-fail が変わっていない AC を引き継ぐ）。
  assert.deepEqual((await readVerdict(root, "S-1")).baseline, json.baseline);
  assert.deepEqual(json.baseline.items.map((record) => record.ac), ["AC-01", "AC-02", "AC-04"], "manual だけの AC-03 は記録しない");
  const session = parseFrontmatter(await readFile(join(root, "work/sessions/S-1.md"), "utf8"));
  assert.equal(session.gate, "verdict-contract");
  assert.equal(session.gate_status, "pending");
  assert.equal(await approvedVerdictContract(root, "S-1"), null);
  await assert.rejects(verdict(root, "revise", "--session", "S-1", "--reason", "二重"), /承認済みの verdict-contract がありません/);
  // 以後は check add が通り、再承認には --expect-fail からやり直す（検査を足した AC だけが走る）。
  assert.equal((await add(root, "AC-01", "test", fail, withFile("ac-01"))).exitCode, 0);
  await assert.rejects(approve(root), /検査集合が変わっています/);
  const rerun = await verdict(root, "run", "--session", "S-1", "--expect-fail");
  assert.equal(rerun.exitCode, 0, rerun.text);
  assert.deepEqual(rerun.report.ran, ["AC-01"]);
  assert.deepEqual(rerun.report.carried, ["AC-02", "AC-04"]);
  assert.equal((await approve(root)).decision, "approved");
});

test("検査の登録は案件の外の files を拒否し、argv 中の案件内ファイルを files に自動で加える", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  await assert.rejects(add(root, "AC-01", "test", pass, ["--file", "../outside.mjs"]), /inside the repository/);
  await assert.rejects(add(root, "AC-01", "test", []), /argv が 1 要素以上/);
  await assert.rejects(verdict(root, "check", "add", "--session", "S-1", "--ac", "AC-01", "--kind", "manual"), /--note/);
  await assert.rejects(add(root, "AC-09", "test", pass), /審判に無い受入条件/);
  await assert.rejects(add(root, "AC-01", "lint", pass), /--kind は/);
  const added = await add(root, "AC-01", "test", [node, "tests/ac-01.test.mjs", "--", "--flag"]);
  assert.deepEqual(added.report.check.files, ["tests/ac-01.test.mjs"]);
  assert.deepEqual(added.report.check.argv, [node, "tests/ac-01.test.mjs", "--", "--flag"], "最初の -- の後ろは argv にそのまま渡る");
});

test("argv に書いた案件内の path の形のファイルが存在しなければ check add を拒否し、置いてから登録すると files に入る", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  await assert.rejects(add(root, "AC-01", "test", [node, "tests/not-yet.test.mjs"]), /検査ファイル `tests\/not-yet\.test\.mjs` が無い。先にファイルを置いてから登録してください/);
  await assert.rejects(add(root, "AC-01", "test", ["npm", "test", "--", "tests/not-yet.test.mjs"]), /tests\/not-yet\.test\.mjs/);
  await assert.rejects(add(root, "AC-01", "e2e", ["npx", "playwright", "test", "e2e-missing.spec.ts"]), /e2e-missing\.spec\.ts/, "拡張子だけでも path と見なす");
  assert.deepEqual((await readVerdict(root, "S-1")).items[0].checks, [], "拒否では何も登録しない");
  await put(root, "tests/not-yet.test.mjs", "process.exit(1)\n");
  const added = await add(root, "AC-01", "test", [node, "tests/not-yet.test.mjs"]);
  assert.deepEqual(added.report.check.files, ["tests/not-yet.test.mjs"]);
  // オプション・`--`・URL・数値・glob・テーブル名のような語は path と見なさず拒否しない。
  const loose = await add(root, "AC-02", "test", ["npm", "test", "--", "tests/ac-02.test.mjs", "-t", "保存", "--min-pass", "0.8", "--spec=docs/none.md", "https://example.com/x.json", "catalog.schema.table", "tests/*.test.mjs"]);
  assert.deepEqual(loose.report.check.files, ["tests/ac-02.test.mjs"]);
  assert.equal(_internal.looksLikeProjectFile("process.exit(0)"), false);
  assert.equal(_internal.looksLikeProjectFile("x.spec.ts"), true);
  assert.equal(_internal.looksLikeProjectFile("sql/q.sql"), true);
});

test("files が空の test / e2e / benchmark の検査は --expect-fail と承認を通らない。expect / bundle-validate は空でもよい", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", fail);
  await add(root, "AC-02", "expect", fail);
  await verdict(root, "check", "add", "--session", "S-1", "--ac", "AC-03", "--kind", "manual", "--note", "人が画面で確かめる");
  await add(root, "AC-04", "bundle-validate", fail);
  const message = /検査 AC-01 の test に検査ファイルがありません。--file で明示してください/;
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--expect-fail"), message);
  assert.equal((await readVerdict(root, "S-1")).baseline, null);
  assert.equal((await verdict(root, "run", "--session", "S-1")).exitCode, 1, "通常の run は files が空でも動く（実装の進みを見る）");
  await verdict(root, "check", "remove", "--session", "S-1", "--ac", "AC-01", "--index", "0");
  await add(root, "AC-01", "benchmark", fail);
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--expect-fail"), /検査 AC-01 の benchmark に検査ファイルがありません/);
  await verdict(root, "check", "remove", "--session", "S-1", "--ac", "AC-01", "--index", "0");
  await add(root, "AC-01", "test", fail, withFile("ac-01"));
  assert.equal((await verdict(root, "run", "--session", "S-1", "--expect-fail")).exitCode, 0);
  assert.equal((await approve(root)).decision, "approved", "expect / bundle-validate は files が空でも承認できる");
});

test("承認で固定したファイルが承認後に（hook を通らず）変わると、run は result を書かずに終了 2、status は drift と stale を出す", async (t) => {
  const root = await fixture(t);
  await readyForApproval(root);
  await approve(root);
  assert.deepEqual(await contractDrift(root, "S-1"), []);
  const before = await readFile(join(root, verdictFile("S-1")), "utf8");
  await writeFile(join(root, "tests/ac-01.test.mjs"), "// 承認後に書き換えた\n");
  assert.deepEqual(await contractDrift(root, "S-1"), ["tests/ac-01.test.mjs"]);
  const run = await verdict(root, "run", "--session", "S-1");
  assert.equal(run.exitCode, 2, run.text);
  assert.equal(run.report.status, "drift");
  assert.deepEqual(run.report.drift, ["tests/ac-01.test.mjs"]);
  assert.match(run.report.reason, /承認で固定したファイルが変わっています: tests\/ac-01\.test\.mjs。verdict revise で承認を取り直してください/);
  assert.equal(await readFile(join(root, verdictFile("S-1")), "utf8"), before, "result を書かない");
  const status = await verdict(root, "status", "--session", "S-1");
  assert.equal(status.report.stale, true);
  assert.deepEqual(status.report.drift, ["tests/ac-01.test.mjs"]);
  assert.equal(status.report.requirementChanged, false);
  // 要件も変われば両方を報告し、run は stale（終了 2）のまま。無くなったファイルも drift。
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT + "- AC-05: 後から足した条件\n");
  await rm(join(root, "tests/ac-02.test.mjs"));
  const both = await verdict(root, "status", "--session", "S-1");
  assert.equal(both.report.requirementChanged, true);
  assert.deepEqual(both.report.drift, ["docs/product/requirements/demo.md", "tests/ac-01.test.mjs", "tests/ac-02.test.mjs"]);
  assert.equal((await verdict(root, "run", "--session", "S-1")).report.status, "stale");
  // revise で承認が無くなれば drift は消える（承認の取り直しが復旧経路）。
  await verdict(root, "revise", "--session", "S-1", "--reason", "検査を直す");
  assert.deepEqual(await contractDrift(root, "S-1"), []);
  assert.deepEqual((await verdict(root, "status", "--session", "S-1")).report.drift, []);
});

// ---- 部分 verdict（baseline の AC ごとの記録と引き継ぎ） ----------------------------
// 検査は「実装のファイルがあれば pass」の node スクリプト。実装を置くと pass に変わる（配送の途中で task が done になった状態）。
const implemented = (path) => `import { existsSync } from "node:fs";\nprocess.exit(existsSync(${JSON.stringify(path)}) ? 0 : 1);\n`;
const runCheck = (name) => [node, `tests/${name}.test.mjs`];
const expectFail = (root) => verdict(root, "run", "--session", "S-1", "--expect-fail");
async function partialFixture(t) {
  const root = await fixture(t);
  await put(root, "tests/ac-01.test.mjs", implemented("src/save.mjs"));
  await put(root, "tests/ac-02.test.mjs", implemented("src/daily.mjs"));
  await verdict(root, "init", "--session", "S-1");
  await add(root, "AC-01", "test", runCheck("ac-01"));
  await add(root, "AC-02", "test", runCheck("ac-02"));
  for (const ac of ["AC-03", "AC-04"]) await verdict(root, "check", "add", "--session", "S-1", "--ac", ac, "--kind", "manual", "--note", "人が確かめる");
  const first = await expectFail(root);
  assert.equal(first.exitCode, 0, first.text);
  assert.deepEqual(first.report.ran, ["AC-01", "AC-02"]);
  assert.deepEqual(first.report.carried, []);
  return root;
}

test("承認後に AC-01 を実装（pass）してから要件を変えても、--expect-fail は変えた AC-02 だけを走らせ AC-01 を引き継ぎ、AC-01 の result に触れず、再承認が通る", async (t) => {
  const root = await partialFixture(t);
  const json = await readVerdict(root, "S-1");
  assert.deepEqual(json.baseline.items.map((record) => record.ac), ["AC-01", "AC-02"]);
  assert.deepEqual(Object.keys(json.baseline.items[0].files), ["tests/ac-01.test.mjs"], "AC ごとに検査ファイルの中身の sha を持つ");
  assert.deepEqual(validateSchema(await readJson(join(repository, "harness/schemas/verdict.schema.json")), json), []);
  await approve(root);
  // AC-01 を実装し、本線で pass にする（task APP-01 が done の状態）。
  await put(root, "src/save.mjs", "export const save = () => true;\n");
  assert.equal((await verdict(root, "run", "--session", "S-1", "--task", "APP-01")).exitCode, 0);
  // 承認後に要件を変える: revise → 要件を直す → init --reset → AC-02 の検査を替える。
  await verdict(root, "revise", "--session", "S-1", "--reason", "AC-02 を月別にも広げる");
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT.replace("- AC-02: 日別集計する", "- AC-02: 日別と月別に集計する"));
  assert.equal((await verdict(root, "init", "--session", "S-1", "--reset")).report.status, "reset");
  await put(root, "tests/ac-02-monthly.test.mjs", implemented("src/monthly.mjs"));
  await verdict(root, "check", "remove", "--session", "S-1", "--ac", "AC-02", "--index", "0");
  await add(root, "AC-02", "test", runCheck("ac-02-monthly"));
  // done の task の AC-01 を本線で回し直してから --expect-fail を行う（AC-01 は既に pass する）。
  assert.equal((await verdict(root, "run", "--session", "S-1", "--task", "APP-01")).exitCode, 0);
  const before = await readVerdict(root, "S-1");
  assert.equal(before.items[0].result.status, "pass");
  const status = await verdict(root, "status", "--session", "S-1");
  assert.deepEqual(status.report.baseline.records, [{ ac: "AC-01", state: "valid" }, { ac: "AC-02", state: "checks-changed" }]);
  const partial = await expectFail(root);
  assert.equal(partial.exitCode, 0, partial.text);
  assert.equal(partial.report.status, "baseline");
  assert.deepEqual(partial.report.ran, ["AC-02"]);
  assert.deepEqual(partial.report.carried, ["AC-01"]);
  assert.deepEqual(partial.report.items.map((item) => item.ac), ["AC-02", "AC-03", "AC-04"], "引き継いだ AC は走らせない");
  const after = await readVerdict(root, "S-1");
  assert.deepEqual(after.items[0].result, before.items[0].result, "引き継いだ AC-01 の result は変わらない");
  assert.equal(after.items[1].result.status, "fail");
  assert.deepEqual(after.baseline.items[0], before.baseline.items[0], "AC-01 の記録はそのまま引き継ぐ");
  assert.equal(after.baseline.checksSha256, checksSha256(after));
  assert.deepEqual(validateSchema(await readJson(join(repository, "harness/schemas/verdict.schema.json")), after), []);
  assert.equal((await approve(root)).decision, "approved");
});

test("revoke の後に AC-01 の検査ファイルの中身を変えると AC-01 も走り、pass なら rejected で baseline も他の AC の result も変えない", async (t) => {
  const root = await partialFixture(t);
  await approve(root);
  await put(root, "src/save.mjs", "export const save = () => true;\n");
  await verdict(root, "revise", "--session", "S-1", "--reason", "AC-01 の検査を直す");
  await put(root, "tests/ac-01.test.mjs", `// 書き換えた検査\n${implemented("src/save.mjs")}`);
  const before = await readVerdict(root, "S-1");
  assert.deepEqual((await verdict(root, "status", "--session", "S-1")).report.baseline.records, [{ ac: "AC-01", state: "files-changed" }, { ac: "AC-02", state: "valid" }]);
  const rejected = await expectFail(root);
  assert.equal(rejected.exitCode, 2, rejected.text);
  assert.equal(rejected.report.status, "rejected");
  assert.match(rejected.report.reason, /既に pass する検査があります[^\n]*AC-01/);
  assert.deepEqual(rejected.report.ran, ["AC-01"]);
  assert.deepEqual(rejected.report.carried, ["AC-02"]);
  const after = await readVerdict(root, "S-1");
  assert.deepEqual(after.baseline, before.baseline, "rejected では baseline を変えない");
  assert.deepEqual(after.items[1].result, before.items[1].result, "走らせていない AC-02 の result は変えない");
  assert.equal(after.items[0].result.status, "pass", "走らせた AC-01 の result は書く");
  await assert.rejects(approve(root), /AC-01（検査ファイルが変わった）/);
});

test("check add / remove をした AC・新しい AC・旧い形の baseline は引き継がず必ず走る。全部引き継げる時は走らせずに baseline を今に合わせる", async (t) => {
  const root = await partialFixture(t);
  // 全部引き継ぎ: 走らせるものが 0 件でも baseline を書き直す（ran は空）。
  const before = await readVerdict(root, "S-1");
  const noop = await expectFail(root);
  assert.equal(noop.exitCode, 0, noop.text);
  assert.equal(noop.report.status, "baseline");
  assert.deepEqual(noop.report.ran, []);
  assert.deepEqual(noop.report.carried, ["AC-01", "AC-02"]);
  assert.deepEqual((await readVerdict(root, "S-1")).baseline.items, before.baseline.items);
  // check add をした AC は走る。
  await add(root, "AC-02", "test", fail, withFile("ac-02"));
  const added = await expectFail(root);
  assert.equal(added.exitCode, 0, added.text);
  assert.deepEqual([added.report.ran, added.report.carried], [["AC-02"], ["AC-01"]]);
  // check remove をした AC も走る（元の検査集合に戻しても、記録は最後の --expect-fail のもの）。
  await verdict(root, "check", "remove", "--session", "S-1", "--ac", "AC-02", "--index", "1");
  assert.deepEqual((await verdict(root, "status", "--session", "S-1")).report.baseline.records.map((record) => record.state), ["valid", "checks-changed"]);
  const removed = await expectFail(root);
  assert.deepEqual([removed.report.ran, removed.report.carried], [["AC-02"], ["AC-01"]]);
  // 新しい AC は記録が無いので走る。
  await put(root, "docs/product/requirements/demo.md", REQUIREMENT + "- AC-05: 後から足した条件\n");
  await verdict(root, "init", "--session", "S-1", "--reset");
  await put(root, "tests/ac-05.test.mjs", implemented("src/new.mjs"));
  await add(root, "AC-05", "test", runCheck("ac-05"));
  assert.deepEqual((await verdict(root, "status", "--session", "S-1")).report.baseline.records.find((record) => record.ac === "AC-05"), { ac: "AC-05", state: "missing" });
  const fresh = await expectFail(root);
  assert.equal(fresh.exitCode, 0, fresh.text);
  assert.deepEqual([fresh.report.ran, fresh.report.carried], [["AC-05"], ["AC-01", "AC-02"]]);
  assert.deepEqual((await readVerdict(root, "S-1")).baseline.items.map((record) => record.ac), ["AC-01", "AC-02", "AC-05"]);
  // 旧い形の baseline（items なし）からは引き継がない。
  const path = join(root, verdictFile("S-1"));
  const old = await readJson(path);
  delete old.baseline.items;
  await writeFile(path, JSON.stringify(old, null, 2));
  await assert.rejects(approve(root), /AC ごとの全件 fail の確認がありません/);
  const legacy = await expectFail(root);
  assert.equal(legacy.exitCode, 0, legacy.text);
  assert.deepEqual([legacy.report.ran, legacy.report.carried], [["AC-01", "AC-02", "AC-05"], []]);
});

test("baseline の後に検査ファイルの中身を変えると承認を拒否し、--expect-fail をやり直せば通る", async (t) => {
  const root = await partialFixture(t);
  await put(root, "tests/ac-02.test.mjs", "// 空振りに書き換えた\nprocess.exit(1);\n");
  assert.equal(checksSha256(await readVerdict(root, "S-1")), (await readVerdict(root, "S-1")).baseline.checksSha256, "検査集合（argv・files の path）は変わらない");
  await assert.rejects(approve(root), /全件 fail の確認の後に検査または検査ファイルが変わっています: AC-02（検査ファイルが変わった）。verdict run --expect-fail をやり直してください/);
  assert.equal(await exists(join(root, "work/approvals/S-1/verdict-contract.json")), false);
  // 検査ファイルを消した場合も拒否する（無いファイルは記録と一致しない）。
  await rm(join(root, "tests/ac-01.test.mjs"));
  await assert.rejects(approve(root), /AC-01（検査ファイルが変わった）, AC-02（検査ファイルが変わった）/);
  await assert.rejects(expectFail(root), /検査ファイルを読めません: tests\/ac-01\.test\.mjs（AC-01）/, "記録できない検査ファイルは --expect-fail も拒否する");
  // 元の中身に戻した AC-01 は記録と一致するので引き継ぎ、中身を変えた AC-02 だけが走る。
  await put(root, "tests/ac-01.test.mjs", implemented("src/save.mjs"));
  const rerun = await expectFail(root);
  assert.equal(rerun.exitCode, 0, rerun.text);
  assert.deepEqual([rerun.report.ran, rerun.report.carried], [["AC-02"], ["AC-01"]]);
  assert.equal((await approve(root)).decision, "approved");
});

test("機械の AC が 0 件は baseline があっても拒否し、--expect-fail と --task / --ac / --cwd の併用も今までどおり拒否する", async (t) => {
  const root = await partialFixture(t);
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--expect-fail", "--task", "APP-01"), /--task \/ --ac と一緒には使えません/);
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--expect-fail", "--ac", "AC-01"), /--task \/ --ac と一緒には使えません/);
  await assert.rejects(verdict(root, "run", "--session", "S-1", "--expect-fail", "--cwd", "."), /--expect-fail は root で行います/);
  // 機械の検査を外して manual だけにする。記録が残っていても引き継ぐ相手が無いので拒否する。
  for (const ac of ["AC-01", "AC-02"]) {
    await verdict(root, "check", "remove", "--session", "S-1", "--ac", ac, "--index", "0");
    await verdict(root, "check", "add", "--session", "S-1", "--ac", ac, "--kind", "manual", "--note", "人が確かめる");
  }
  const before = (await readVerdict(root, "S-1")).baseline;
  const onlyManual = await expectFail(root);
  assert.equal(onlyManual.exitCode, 2, onlyManual.text);
  assert.equal(onlyManual.report.status, "rejected");
  assert.match(onlyManual.report.reason, /manual だけ/);
  assert.deepEqual((await readVerdict(root, "S-1")).baseline, before);
});

test("verdict init は同じ機能のベンチマーク（frontmatter の requirement が要件と一致する *-ベンチマーク.md）を benchmarks に記録し、承認がその sha256 を固定する", async (t) => {
  const root = await fixture(t);
  const benchmark = "docs/product/requirements/売上-ベンチマーク.md";
  await put(root, benchmark, "---\nstatus: accepted\nrequirement: docs/product/requirements/demo.md\n---\n# 売上 — ベンチマーク\n");
  // ほかの要件のベンチマーク・名前の規則に合わない文書・requirement の無いベンチマークは集めない。
  await put(root, "docs/product/requirements/他-ベンチマーク.md", "---\nrequirement: docs/product/requirements/other.md\n---\n# 他\n");
  await put(root, "docs/product/requirements/メモ.md", "---\nrequirement: docs/product/requirements/demo.md\n---\n# 名前が違う\n");
  await put(root, "docs/product/requirements/無印-ベンチマーク.md", "# frontmatter が無い\n");
  const init = await verdict(root, "init", "--session", "S-1");
  assert.deepEqual(init.report.benchmarks, [benchmark]);
  const json = await readVerdict(root, "S-1");
  assert.deepEqual(json.benchmarks, [benchmark]);
  assert.deepEqual(validateSchema(await readJson(join(repository, "harness/schemas/verdict.schema.json")), json), []);
  assert.ok(verdictArtifacts(json).includes(benchmark), "凍結・固定の対象に入る");
  // check add にベンチマークを書かなくても、承認がベンチマークの sha256 を固定し、hook の凍結の一覧に入る。
  await add(root, "AC-01", "test", fail, withFile("ac-01"));
  await add(root, "AC-02", "test", fail, withFile("ac-02"));
  await verdict(root, "check", "add", "--session", "S-1", "--ac", "AC-03", "--kind", "manual", "--note", "人が画面で確かめる");
  await add(root, "AC-04", "bundle-validate", fail);
  assert.ok(!(await readVerdict(root, "S-1")).items.some((item) => item.checks.some((check) => check.files.includes(benchmark))));
  assert.equal((await verdict(root, "run", "--session", "S-1", "--expect-fail")).exitCode, 0);
  const receipt = await approve(root);
  assert.ok(Object.hasOwn(receipt.artifactHashes, benchmark), "承認がベンチマークを固定する");
  assert.ok((await frozenVerdictArtifacts(root)).paths.includes(benchmark));
  // 承認後にベンチマークが（hook を通らず）変わると drift になる。
  await writeFile(join(root, benchmark), "---\nstatus: accepted\nrequirement: docs/product/requirements/demo.md\n---\n# 書き換えた\n");
  assert.deepEqual(await contractDrift(root, "S-1"), [benchmark]);
  assert.equal((await verdict(root, "run", "--session", "S-1")).report.status, "drift");
});

test("benchmarks の無い旧い verdict JSON も schema に合い、読めて、承認まで進められる", async (t) => {
  const root = await fixture(t);
  await readyForApproval(root);
  const path = join(root, verdictFile("S-1"));
  const { benchmarks, ...old } = await readJson(path);
  assert.deepEqual(benchmarks, [], "ベンチマークが無い機能では空の一覧");
  await writeFile(path, JSON.stringify(old, null, 2));
  const json = await readVerdict(root, "S-1");
  assert.equal(Object.hasOwn(json, "benchmarks"), false);
  assert.deepEqual(validateSchema(await readJson(join(repository, "harness/schemas/verdict.schema.json")), json), []);
  assert.deepEqual(await validateDurableArtifacts(root), []);
  assert.deepEqual(verdictArtifacts(json), ["docs/product/requirements/demo.md", "docs/product/tests/売上-テスト仕様.md", "tests/ac-01.test.mjs", "tests/ac-02.test.mjs"]);
  assert.equal((await approve(root)).decision, "approved");
  assert.deepEqual((await frozenVerdictArtifacts(root)).unreadable, []);
});

test("承認の受領証が JSON 配列なら「読めない」扱い（承認なしにしない）", async (t) => {
  const root = await fixture(t);
  await readyForApproval(root);
  await approve(root);
  await put(root, "work/approvals/S-1/verdict-contract.json", []);
  const frozen = await frozenVerdictArtifacts(root);
  assert.deepEqual(frozen.unreadable, ["S-1"]);
  assert.deepEqual(frozen.paths, []);
  await assert.rejects(approvedVerdictContract(root, "S-1"), /承認の記録を読めません/);
  await assert.rejects(verdict(root, "status", "--session", "S-1"), /承認の記録を読めません/);
});

test("Windows では argv / --file の大文字小文字をディスク上の実体の表記に正規化して files に入れる", { skip: process.platform !== "win32" && "Windows でだけ意味がある" }, async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  const byArgv = await add(root, "AC-01", "test", [node, "TESTS/AC-01.TEST.MJS"]);
  assert.deepEqual(byArgv.report.check.files, ["tests/ac-01.test.mjs"]);
  const byFile = await add(root, "AC-02", "test", fail, ["--file", "Tests/AC-02.test.MJS"]);
  assert.deepEqual(byFile.report.check.files, ["tests/ac-02.test.mjs"]);
  assert.deepEqual(verdictArtifacts(await readVerdict(root, "S-1")).filter((path) => path.startsWith("tests/")), ["tests/ac-01.test.mjs", "tests/ac-02.test.mjs"]);
});

test("harness check は壊れた verdict JSON を報告する", async (t) => {
  const root = await fixture(t);
  await verdict(root, "init", "--session", "S-1");
  const json = await readJson(join(root, verdictFile("S-1")));
  json.items[0].result = { status: "pass" };
  await put(root, verdictFile("S-1"), json);
  const errors = await validateDurableArtifacts(root);
  assert.ok(errors.some((error) => error.startsWith("work/verdict/S-1.json")), errors.join("\n"));
  await assert.rejects(readVerdict(root, "S-1"), /schema に合いません/);
});

test("CLI: node tools/harness.mjs verdict は JSON を標準出力に返し、fail ありは終了 1、拒否は 2", async (t) => {
  const root = await fixture(t, { tools: true });
  const cli = (...args) => spawnSync(node, ["tools/harness.mjs", "verdict", ...args], { cwd: root, encoding: "utf8", shell: false });
  const init = cli("init", "--session", "S-1");
  assert.equal(init.status, 0, init.stderr);
  assert.equal(JSON.parse(init.stdout).status, "created");
  assert.equal(cli("check", "add", "--session", "S-1", "--ac", "AC-01", "--kind", "test", "--", ...fail).status, 0);
  const run = cli("run", "--session", "S-1");
  assert.equal(run.status, 1, run.stderr);
  assert.equal(JSON.parse(run.stdout).status, "fail");
  const bad = cli("init", "--session", "S-1");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /審判: 既に審判の記録があります/);
  assert.equal(cli("nonsense").status, 2);
});

// ---- 形 3 の要求ごとのテスト仕様（まとまりに属する物だけを読み、承認でファイルごと凍結する） ----
// 材料は tests/fixtures/requirements-v3 の写し。まとまり「発送の登録」の REQ-10（AC-20）と、まとまり「注文の受付」の REQ-14（AC-90）を
// 要求の文書へ移し、要求ごとのテスト仕様を 1 本ずつ置く。旧い名前の仕様書（requirement が「発送の登録」を指す）も置く。
const SET = "docs/product/requirements";
const UNIT_DOC = `${SET}/10-発送の登録.md`;
const REQ10_DOC = `${SET}/要求/REQ-10-発送されていない注文が目立つ.md`;
const REQ14_DOC = `${SET}/要求/REQ-14-取引先を登録できる.md`;
const SPEC_REQ10 = "docs/product/tests/REQ-10-発送されていない注文が目立つ-テスト仕様.md";
const SPEC_REQ14 = "docs/product/tests/REQ-14-取引先を登録できる-テスト仕様.md";
const SPEC_OLD = "docs/product/tests/発送-テスト仕様.md";
const DESIGN_FN05 = "docs/product/functions/FN-05-発送待ちの一覧.md";
const REQ10_ROW = "| 受付から日数がたっても発送されていない注文が目立つ | REQ-10 | 機能 | 重要 | 1 | 提案 | AI の提案 | G-02 | ISS-48 | 発送漏れに気づけるようにする |\n";
const REQ14_ROW = "| 取引先（名前・住所）を登録・変更できる | REQ-14 | 機能 | 必須 | 1 | 提案 | AI の提案 | — | ISS-03 | 注文に取引先が要るが、登録する手段が依頼に無い |\n";
const requirementDocument = ({ id, unit, title, ac }) => [
  "---", "doc_format: 3", "part: 要求", `id: ${id}`, `まとまり: ${unit}`, "種類: 機能", "目標: G-02", "出どころ: AI の提案", "状態: 提案", "優先度: 重要", "未決: ISS-48", "答える人: 倉庫担当", "---", "",
  `# ${title}`, "", "## 説明", "", "試験の要求。", "", "## 受入条件", "", ac, "",
].join("\n");
const requirementSpec = ({ id, title, rows, requirement }) => [
  "---", "doc_format: 2", `id: ${id}`, `title: ${title}`, ...(requirement ? [`requirement: ${requirement}`] : []), "status: draft", "updated: 2026-12-10", "---", "", `# ${title} — テスト仕様書`, "",
  "## 対象と層", "", "| 層 | 確かめること | 適用 | 理由 |", "|---|---|---|---|", "| 2 | 単体 | 適用する | - |", "",
  "## テスト一覧", "", "| テストID | 層 | 対象ID | 環境 | 前提 | 手順 | 期待する結果 | 自動化 | 状態 |", "|---|---|---|---|---|---|---|---|---|", ...rows, "",
].join("\n");
async function replaceOnce(root, path, from, to) {
  const text = await readFile(join(root, path), "utf8");
  assert.equal(text.split(from).length - 1, 1, `${path} に置き換える所がちょうど 1 か所ある`);
  await put(root, path, text.replace(from, to));
}
async function unitFixture(t) {
  const root = await fixture(t);
  await rm(join(root, "docs/product/requirements"), { recursive: true });
  await rm(join(root, "docs/product/tests"), { recursive: true });
  await cp(join(repository, "tests/fixtures/requirements-v3"), join(root, SET), { recursive: true });
  const unitText = await readFile(join(root, UNIT_DOC), "utf8");
  const ac20 = unitText.split("\n").find((line) => line.startsWith("- AC-20: "));
  await replaceOnce(root, UNIT_DOC, "status: draft", "status: accepted");
  await replaceOnce(root, UNIT_DOC, REQ10_ROW, "");
  await replaceOnce(root, UNIT_DOC, `${ac20}\n`, "");
  await replaceOnce(root, `${SET}/10-注文の受付.md`, REQ14_ROW, "");
  await put(root, REQ10_DOC, requirementDocument({ id: "REQ-10", unit: "発送の登録", title: "受付から日数がたっても発送されていない注文が目立つ", ac: ac20 }));
  await put(root, REQ14_DOC, requirementDocument({ id: "REQ-14", unit: "注文の受付", title: "取引先を登録できる", ac: "- AC-90: 取引先を登録すると一覧に出る。確かめ方: 自動。（要求: REQ-14）" }));
  const row = (tc, ac, file) => `| ${tc} | 2 | ${ac} | local | なし | 動かす | 一致する | ${file} | 作成済み |`;
  await put(root, SPEC_REQ10, requirementSpec({ id: "REQ-10", title: "発送されていない注文が目立つ", rows: [row("TC-50", "AC-20, FN-05", "tests/ac-20.test.mjs")] }));
  // 別のまとまりの要求のテスト仕様。「発送の登録」の AC-18 を書いても、まとまりが違うので審判の候補（hints）に混ざらない。
  await put(root, SPEC_REQ14, requirementSpec({ id: "REQ-14", title: "取引先を登録できる", rows: [row("TC-51", "AC-90", "tests/ac-90.test.mjs"), row("TC-53", "AC-18", "tests/other.test.mjs")] }));
  await put(root, SPEC_OLD, requirementSpec({ id: "発送-tests", title: "発送", requirement: UNIT_DOC, rows: [row("TC-52", "AC-17", "tests/ac-17.test.mjs")] }));
  await put(root, DESIGN_FN05, "---\ndoc_format: 2\nid: FN-05\ntitle: 発送待ちの一覧\n---\n\n# 発送待ちの一覧\n");
  for (const name of ["ac-17", "ac-20", "ac-90", "other"]) await put(root, `tests/${name}.test.mjs`, `// 案件のテスト ${name}\n`);
  await put(root, "work/sessions/S-1.md", (await readFile(join(root, "work/sessions/S-1.md"), "utf8")).replace("requirement: docs/product/requirements/demo.md", `requirement: ${UNIT_DOC}`));
  await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  return root;
}

test("形 3: 審判はまとまりに属する要求のテスト仕様と旧い名前の仕様書を読み、別のまとまりの要求のテスト仕様を混ぜない。承認はそのまとまりの物だけをファイルごと凍結する", async (t) => {
  const root = await unitFixture(t);
  const init = await verdict(root, "init", "--session", "S-1");
  assert.equal(init.exitCode, 0, init.text);
  const json = await readVerdict(root, "S-1");
  assert.deepEqual(json.items.map((item) => item.ac), ["AC-17", "AC-18", "AC-19", "AC-20"], "要求の文書の AC-20 も審判の項目になる");
  assert.deepEqual(json.testSpecs, [SPEC_REQ10, SPEC_OLD].sort((a, b) => a.localeCompare(b, "en")), "まとまりの要求のテスト仕様と旧い名前の仕様書。REQ-14 の仕様書は入らない");
  assert.deepEqual(json.hints, [
    { ac: "AC-17", files: ["tests/ac-17.test.mjs"], source: SPEC_OLD },
    { ac: "AC-20", files: ["tests/ac-20.test.mjs"], source: SPEC_REQ10 },
  ].sort((a, b) => json.testSpecs.indexOf(a.source) - json.testSpecs.indexOf(b.source)), "別のまとまりの仕様書の行（AC-18）は候補に入らない");
  assert.ok(json.requirementDocuments.includes(REQ10_DOC) && !json.requirementDocuments.includes(REQ14_DOC));

  // 承認まで進める。
  await add(root, "AC-17", "test", fail, withFile("ac-17"));
  await add(root, "AC-18", "bundle-validate", fail);
  await add(root, "AC-19", "bundle-validate", fail);
  await add(root, "AC-20", "test", fail, withFile("ac-20"));
  const baseline = await verdict(root, "run", "--session", "S-1", "--expect-fail");
  assert.equal(baseline.exitCode, 0, baseline.text);
  const receipt = await approve(root);
  assert.equal(receipt.decision, "approved");
  assert.ok(SPEC_REQ10 in receipt.artifactHashes && SPEC_OLD in receipt.artifactHashes, "受領証がまとまりの要求のテスト仕様の hash を固定する");
  assert.ok(!(SPEC_REQ14 in receipt.artifactHashes), "別のまとまりの要求のテスト仕様は固定しない");

  // hook と drive（frozen-changed）が読む凍結の一覧: まとまりの要求のテスト仕様は入り、別のまとまりの物と設計の文書は入らない。
  const frozen = await frozenVerdictArtifacts(root);
  assert.deepEqual(frozen.unreadable, []);
  for (const path of [SPEC_REQ10, SPEC_OLD, REQ10_DOC, UNIT_DOC]) assert.ok(frozen.paths.includes(path), path);
  for (const path of [SPEC_REQ14, REQ14_DOC, DESIGN_FN05]) assert.ok(!frozen.paths.includes(path), path);
  // hook: 凍結したテスト仕様の直接編集とシェルからの書き込みを止め、別のまとまりのテスト仕様と設計の文書は止めない。
  const { productEditDenial, productShellDenial } = await import("../tools/lib/edit-records.mjs");
  assert.match(await productEditDenial(root, "write", [SPEC_REQ10]) ?? "", /承認済みの審判です/);
  assert.match(await productShellDenial(root, `sed -i s/a/b/ ${SPEC_REQ10}`) ?? "", /承認済みの審判です/);
  assert.equal(await productEditDenial(root, "write", [SPEC_REQ14]), null);
  assert.equal(await productShellDenial(root, `sed -i s/a/b/ ${SPEC_REQ14}`), null);
  assert.equal(await productEditDenial(root, "write", [DESIGN_FN05]), null, "設計の文書は審判の凍結の対象に入れない");
  // 承認の後に（hook を通らず）まとまりの要求のテスト仕様が変わると、status は drift で止める。別のまとまりの物が変わっても止まらない。
  await put(root, SPEC_REQ14, (await readFile(join(root, SPEC_REQ14), "utf8")).replace("一致する", "一致する（直した）"));
  assert.equal((await verdict(root, "status", "--session", "S-1")).report.stale, false, "別のまとまりのテスト仕様の変更では止まらない");
  await put(root, SPEC_REQ10, (await readFile(join(root, SPEC_REQ10), "utf8")).replace("一致する", "一致する（直した）"));
  const status = await verdict(root, "status", "--session", "S-1");
  assert.equal(status.report.stale, true);
  assert.ok(status.report.drift.some((entry) => (entry.path ?? entry) === SPEC_REQ10), JSON.stringify(status.report.drift));
});
