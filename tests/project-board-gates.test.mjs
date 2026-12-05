// 案件の board の関門の応答（tools/lib/project-board-gates.mjs）。
// os.tmpdir に試験用の案件を作り、ハーネスの tools/ と harness.config.json を写して、board が子のプロセスで呼ぶ CLI を本物で動かす。
// 受領証は CLI が作り、board は work/approvals/ を直接書かない。Databricks にも npm にも接続しない。
import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";
import { atomicWrite, exists, parseFrontmatter, readJson, sha256 } from "../tools/lib/shared.mjs";
import { createIntake } from "../tools/lib/intake.mjs";
import { answerAsHuman, appendHumanTurn } from "./helpers/intake-human.mjs";
import { gateActions, answerGate, BUTTON_GATES } from "../tools/lib/project-board-gates.mjs";
import { repository, installWorkloadCatalog } from "./helpers/workloads.mjs";
import { uiFixture } from "./helpers/ui-fidelity.mjs";

const NOW = "2026-11-19T01:02:03.456Z";
const REQUIREMENT = "docs/product/requirements/demo.md";

async function project(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, "harness-board-gates-"));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-board-gates-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, "log", () => {});
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await writeFile(join(root, "harness.config.json"), await readFile(join(repository, "harness.config.json"), "utf8"));
  return root;
}

async function session(root, id, { status = "active", gate = "product-intent", gateStatus = "pending", requirement = REQUIREMENT } = {}) {
  await atomicWrite(join(root, `work/sessions/${id}.md`), `---\nid: ${id}\ntitle: 試験\nstatus: ${status}\ngate: ${gate}\ngate_status: ${gateStatus}\nrequirement: ${requirement}\n---\n# 試験の作業記録\n`);
}
async function requirement(root, status = "accepted") {
  await atomicWrite(join(root, REQUIREMENT), `---\nstatus: ${status}\n---\n# 要件\n\n- AC-01: 合成の受入条件\n`);
}

const cli = (root, ...args) => spawnSync(process.execPath, [join(root, "tools/harness.mjs"), ...args], { cwd: root, encoding: "utf8" });
const receiptOf = (root, id, gate) => readJson(join(root, `work/approvals/${id}/${gate}.json`));
const answer = (root, id, gate, extra = {}) => answerGate(root, { session: id, gate, actor: "山田", statement: "要件の受入条件を読み、作るものとして了承した。", now: NOW, ...extra });
const listing = async (path) => (await exists(path)) ? readdir(path, { recursive: true }) : [];

test("作るものの決定（approval create の経路）: 証拠を書いてから CLI を呼び、CLI で直接作ったものと同じ形の受領証ができる", async (t) => {
  const root = await project(t);
  await requirement(root);
  await session(root, "board");
  await session(root, "direct");
  const result = await answer(root, "board", "product-intent");
  assert.equal(result.ok, true, result.error);
  assert.equal(result.receiptPath, "work/approvals/board/product-intent.json");
  assert.match(result.evidencePath, /^work\/evidence\/board\/20261119T010203456Z-board-product-intent\.md$/);
  const evidence = await readFile(join(root, result.evidencePath), "utf8");
  for (const text of ["要件の受入条件を読み、作るものとして了承した。", "山田", "board 経由", NOW]) assert.ok(evidence.includes(text), text);

  // 同じ案件で、CLI を直接打って作った受領証と形を比べる。
  await atomicWrite(join(root, "work/evidence/direct.md"), "人が直接 CLI で承認した記録。\n");
  const direct = cli(root, "approval", "create", "--session", "direct", "--gate", "product-intent", "--actor", "山田", "--evidence", "work/evidence/direct.md");
  assert.equal(direct.status, 0, direct.stderr);
  const viaBoard = await receiptOf(root, "board", "product-intent"), viaCli = await receiptOf(root, "direct", "product-intent");
  assert.deepEqual(Object.keys(viaBoard).sort(), Object.keys(viaCli).sort());
  assert.equal(viaBoard.schemaVersion, 1);
  assert.equal(viaBoard.gate, "product-intent");
  assert.equal(viaBoard.decision, "approved");
  assert.equal(viaBoard.actor, "山田");
  assert.equal(viaBoard.provenance, viaCli.provenance);
  assert.equal(viaBoard.evidence, result.evidencePath);
  assert.equal(viaBoard.artifactHashes[result.evidencePath], sha256(await readFile(join(root, result.evidencePath))));
  assert.equal(viaBoard.artifactHashes[REQUIREMENT], viaCli.artifactHashes[REQUIREMENT]);
  assert.equal(parseFrontmatter(await readFile(join(root, "work/sessions/board.md"), "utf8")).gate_status, "approved");
});

test("作るものの決定（intake approve の経路）: 要件に intake があれば intake approve を呼び、CLI と同じ形の受領証ができる", async (t) => {
  const root = await project(t);
  await installWorkloadCatalog(root);
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  await cp(join(repository, "harness/templates"), join(root, "harness/templates"), { recursive: true });
  // 前提: 問いの答えは人が会話で了承した案（経路 chat）。
  const answerAll = async (m) => { for (const q of m.questions) await answerAsHuman(root, { id: m.id, question: q.id, answer: `合成の回答（${q.id}）`, actor: "fixture" }); };
  const viaBoardIntake = await createIntake(root, { title: "在庫API", summary: "合成の依頼。実資源には接続しない。", workload: ["api"] });
  const viaCliIntake = await createIntake(root, { title: "売上API", summary: "合成の依頼。実資源には接続しない。", workload: ["api"] });
  await answerAll(viaBoardIntake); await answerAll(viaCliIntake);

  const actions = await gateActions(root, viaBoardIntake.sessionId);
  const intent = actions.buttons.find((button) => button.gate === "product-intent");
  assert.equal(intent.route, "intake approve");
  assert.equal(intent.available, true, intent.reason);
  assert.ok(intent.command.includes(`intake approve --id ${viaBoardIntake.id}`), intent.command);

  const result = await answer(root, viaBoardIntake.sessionId, "product-intent");
  assert.equal(result.ok, true, result.error);
  await atomicWrite(join(root, "work/evidence/direct.md"), "人が直接 CLI で承認した記録。\n");
  // 前提: CLI の道は、人が会話で言った承認の言葉（経路 chat）で記録する。
  const approveQuote = "この要件で作ってください。承認します。";
  await appendHumanTurn(root, { quote: approveQuote });
  const direct = cli(root, "intake", "approve", "--id", viaCliIntake.id, "--via", "chat", "--quote", approveQuote, "--actor", "山田", "--evidence", "work/evidence/direct.md");
  assert.equal(direct.status, 0, direct.stderr);
  const viaBoard = await receiptOf(root, viaBoardIntake.sessionId, "product-intent"), viaCli = await receiptOf(root, viaCliIntake.sessionId, "product-intent");
  assert.deepEqual(Object.keys(viaBoard).sort(), Object.keys(viaCli).sort());
  assert.equal(viaBoard.route.via, "board");
  assert.equal(viaCli.route.via, "chat");
  assert.deepEqual(viaBoard.humanDecisions.map((item) => item.question), viaCli.humanDecisions.map((item) => item.question));
  assert.equal(viaBoard.schemaVersion, 1);
  assert.equal(viaBoard.gate, "product-intent");
  assert.equal(viaBoard.decision, "approved");
  assert.equal(viaBoard.actor, "山田");
  assert.equal(viaBoard.provenance, viaCli.provenance);
  assert.equal(viaBoard.evidence, result.evidencePath);
  assert.match(viaBoard.artifactHashes[viaBoardIntake.artifacts.requirementPath], /^[a-f0-9]{64}$/);
  assert.ok(await exists(join(root, result.evidencePath)));
  assert.equal(parseFrontmatter(await readFile(join(root, viaBoardIntake.artifacts.requirementPath), "utf8")).status, "accepted");
});

test("配備の承認: 受領証に証拠の hash が入り、結果とボタンの文言に「配備はしない」がある。配備の記録は作らない", async (t) => {
  const root = await project(t);
  await requirement(root);
  await session(root, "deploy", { gate: "production-deploy", gateStatus: "pending" });
  const actions = await gateActions(root, "deploy");
  const button = actions.buttons.find((item) => item.gate === "production-deploy");
  assert.equal(button.available, true, button.reason);
  assert.match(button.note, /配備はしない/);
  const result = await answer(root, "deploy", "production-deploy", { statement: "配備の計画と戻し方を確かめた。" });
  assert.equal(result.ok, true, result.error);
  assert.match(result.message, /配備はしない/);
  assert.match(await readFile(join(root, result.evidencePath), "utf8"), /配備はしない/);
  const receipt = await receiptOf(root, "deploy", "production-deploy");
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.gate, "production-deploy");
  assert.equal(receipt.decision, "approved");
  assert.equal(receipt.evidence, result.evidencePath);
  assert.equal(receipt.artifactHashes[result.evidencePath], sha256(await readFile(join(root, result.evidencePath))));
  assert.deepEqual(await listing(join(root, "work/evidence/deployments")), []);
});

test("画面の承認: 画面契約から --ui-contract と --artifact を決められる時だけボタンを出し、受領証に画面契約が結び付く", async (t) => {
  const root = await project(t);
  const ui = await uiFixture(root, { sessionId: "ui" });
  const actions = await gateActions(root, "ui");
  const button = actions.buttons.find((item) => item.gate === "ui-mock");
  assert.equal(button.available, true, button.reason);
  assert.ok(button.command.includes(`--ui-contract ${ui.path}`), button.command);
  assert.ok(button.command.includes("--artifact apps/demo/mock.tsx"), button.command);
  const result = await answer(root, "ui", "ui-mock", { statement: "架空データで動く画面を見て了承した。" });
  assert.equal(result.ok, true, result.error);
  const receipt = await receiptOf(root, "ui", "ui-mock");
  assert.equal(receipt.uiContract, ui.path);
  assert.equal(receipt.evidence, result.evidencePath);
  assert.ok(receipt.artifactHashes["apps/demo/mock.tsx"]);
  assert.ok(receipt.artifactHashes[result.evidencePath]);
});

test("画面の承認: 画面契約が無い・この作業記録のものでない時はボタンを出さず、CLI の行と理由だけ。押しても何も書かない", async (t) => {
  const root = await project(t);
  await requirement(root);
  await session(root, "noui", { gate: "ui-mock" });
  const missing = (await gateActions(root, "noui")).buttons.find((item) => item.gate === "ui-mock");
  assert.equal(missing.available, false);
  assert.match(missing.reason, /画面契約/);
  assert.match(missing.command, /approval create .*--gate ui-mock .*--artifact .*--ui-contract /);
  await uiFixture(root, { sessionId: "other" });
  const other = (await gateActions(root, "noui")).buttons.find((item) => item.gate === "ui-mock");
  assert.equal(other.available, false);
  const result = await answer(root, "noui", "ui-mock");
  assert.equal(result.ok, false);
  assert.match(result.error, /画面契約/);
  assert.deepEqual(await listing(join(root, "work/evidence/board")), []);
  assert.equal(await exists(join(root, "work/approvals/noui")), false);
});

test("作業記録が active でない時は CLI を呼ぶ前に日本語の理由で拒み、証拠のファイルも受領証も残さない", async (t) => {
  const root = await project(t);
  await requirement(root);
  await session(root, "done", { status: "done" });
  await session(root, "paused", { status: "paused", gate: "production-deploy" });
  for (const [id, gate] of [["done", "product-intent"], ["paused", "production-deploy"], ["done", "ui-mock"]]) {
    const result = await answer(root, id, gate);
    assert.equal(result.ok, false, `${id} ${gate}`);
    assert.match(result.error, /進行中（active）ではありません/, `${id} ${gate}`);
    assert.equal(result.evidencePath, undefined, `${id} ${gate}`);
  }
  assert.deepEqual(await listing(join(root, "work/evidence")), [], "証拠のファイルを残さない");
  assert.equal(await exists(join(root, "work/approvals")), false);
  // 押す前の画面でも、使えない理由を出す。
  const done = await gateActions(root, "done");
  assert.ok(done.buttons.every((item) => item.available === false && /active/.test(item.reason)));
});

test("作業記録の id と大文字小文字だけ違う session は拒み、何も書かない", async (t) => {
  const root = await project(t);
  await requirement(root);
  // ファイル名 s2.md・frontmatter の id S2: どの OS でも、ファイルは見つかるが id が要求と違う状態（Windows で s2 と要求して S2.md が開く時と同じ）。
  await atomicWrite(join(root, "work/sessions/s2.md"), `---\nid: S2\ntitle: 試験\nstatus: active\ngate: production-deploy\ngate_status: pending\nrequirement: ${REQUIREMENT}\n---\n# 試験の作業記録\n`);
  const cases = [["s2", "production-deploy"]];
  // Windows（大文字小文字を区別しないファイル名）では、本物の S3.md を s3 で開ける。
  if (process.platform === "win32") {
    await session(root, "S3", { gate: "production-deploy" });
    cases.push(["s3", "production-deploy"]);
  }
  for (const [id, gate] of cases) {
    const result = await answer(root, id, gate, { statement: "配備の計画と戻し方を確かめた。" });
    assert.equal(result.ok, false, id);
    assert.match(result.error, /作業記録の id が一致しません/, id);
    await assert.rejects(gateActions(root, id), /作業記録の id が一致しません/, id);
  }
  assert.equal(await exists(join(root, "work/evidence")), false);
  assert.equal(await exists(join(root, "work/approvals")), false);
});

test("CLI が拒む時（要件が accepted でない・別の関門が判断待ち）は日本語の理由を返し、受領証はできない", async (t) => {
  const root = await project(t);
  await requirement(root, "draft");
  await session(root, "draft");
  await session(root, "other", { gate: "ui-mock", gateStatus: "pending" });
  const cases = [["draft", "product-intent", /accepted になっていません/], ["other", "production-deploy", /別の関門が判断待ち/]];
  for (const [id, gate, reason] of cases) {
    const result = await answer(root, id, gate);
    assert.equal(result.ok, false, id);
    assert.match(result.error, /CLI が関門の記録を拒みました/);
    assert.match(result.error, reason);
    assert.equal(await exists(join(root, `work/approvals/${id}/${gate}.json`)), false, id);
    assert.ok(await exists(join(root, result.evidencePath)), "拒否の時も証拠のファイルは残してよい");
  }
  assert.equal(await exists(join(root, "work/approvals")), false);
});

test("不正な入力（未知の関門・空の判断の文・空の名前・長すぎる名前・../ を含む作業記録・無い作業記録・秘密らしい文字列）を拒み、何も書かない", async (t) => {
  const root = await project(t);
  await requirement(root);
  await session(root, "valid");
  const bad = [
    [{ gate: "verdict-contract" }, /応答できる関門/],
    [{ gate: "unknown" }, /応答できる関門/],
    [{ statement: "   " }, /判断の文/],
    [{ actor: " \n " }, /名前/],
    [{ actor: "あ".repeat(101) }, /100 文字/],
    [{ actor: "山田\u0007" }, /制御文字/],
    [{ statement: "あ".repeat(4001) }, /4000 文字/],
    [{ session: "../valid" }, /id の形/],
    [{ session: "..\\valid" }, /id の形/],
    [{ session: "missing" }, /見つかりません/],
    [{ statement: "確認した password=hunter2secret" }, /秘密らしい文字列/],
    [{ actor: "token: abcdefghijklmnop" }, /秘密らしい文字列/],
    [{ now: "not a date" }, /時刻/],
  ];
  for (const [extra, reason] of bad) {
    const result = await answerGate(root, { session: "valid", gate: "product-intent", actor: "山田", statement: "了承した。", now: NOW, ...extra });
    assert.equal(result.ok, false, JSON.stringify(extra));
    assert.match(result.error, reason, JSON.stringify(extra));
  }
  assert.equal(await exists(join(root, "work/evidence")), false);
  assert.equal(await exists(join(root, "work/approvals")), false);
  await assert.rejects(gateActions(root, "../valid"), /id の形/);
});

test("gateActions は 3 つの関門のボタンと、ほかの関門（harness.config.json の humanGates）の CLI の行を返し、ファイルを書かない", async (t) => {
  const root = await project(t);
  await requirement(root);
  await session(root, "s1");
  const before = await listing(root);
  const actions = await gateActions(root, "s1");
  assert.deepEqual(actions.buttons.map((item) => item.gate), [...BUTTON_GATES]);
  assert.deepEqual(actions.buttons.map((item) => item.label), ["作るものの決定", "画面の承認", "配備の承認"]);
  assert.deepEqual(actions.commands.map((item) => item.gate), ["verdict-contract", "sensitive-data-or-permission-change", "destructive-migration"]);
  for (const item of actions.commands) assert.match(item.command, new RegExp(`^node tools/harness\\.mjs approval create --session s1 --gate ${item.gate} `));
  const intent = actions.buttons.find((item) => item.gate === "product-intent");
  assert.equal(intent.available, true, intent.reason);
  assert.equal(intent.route, "approval create");
  assert.match(actions.buttons.find((item) => item.gate === "production-deploy").note, /承認を記録するだけで、配備はしない/);
  // 作るものの決定が判断待ちの間は、ほかの関門のボタンは理由付きで使えない。
  assert.match(actions.buttons.find((item) => item.gate === "production-deploy").reason, /先に関門 product-intent/);
  assert.deepEqual(await listing(root), before);
});
