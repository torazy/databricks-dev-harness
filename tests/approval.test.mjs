import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { atomicWrite, parseFrontmatter, readJson, writeJson } from "../tools/lib/shared.mjs";
// 経路（--via board と board の受領）だけを足す。期待値は経路の前と同じ。
import { approveViaBoard } from "./helpers/approval-route.mjs";
import { baselineRecord, checksSha256 } from "../tools/lib/verdict.mjs";
import { uiFixture } from './helpers/ui-fidelity.mjs';

async function fixture(t, gate = "ui-mock") {
  t.mock.method(console, "log", () => {});
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, "harness-approval-"));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); assert.match(root, /harness-approval-/); await rm(root, { recursive: true, force: true }); });
  await writeJson(join(root, "harness.config.json"), { humanGates: ["product-intent", "ui-mock", "verdict-contract"] });
  await atomicWrite(join(root, "harness/schemas/verdict.schema.json"), await readFile(new URL("../harness/schemas/verdict.schema.json", import.meta.url), "utf8"));
  await atomicWrite(join(root, "work/sessions/session.md"), `---\nid: session\nstatus: active\ngate: ${gate}\ngate_status: pending\nrequirement: docs/product/requirements/demo.md\n---\nSession\n`);
  await atomicWrite(join(root, "docs/product/requirements/demo.md"), "---\nstatus: accepted\n---\n- AC-01: observable outcome\n");
  await atomicWrite(join(root, "work/evidence/human.md"), "Human reviewed the executable fixture and approved this snapshot.\n");
  await atomicWrite(join(root, "apps/demo/mock.tsx"), "export const fixture = 'synthetic';\n");
  return root;
}
const options = { session: "session", gate: "ui-mock", actor: "owner", evidence: "work/evidence/human.md", artifact: ["apps/demo/mock.tsx"] };

test("UI approval rejects approximate HTML without runtime correspondence and preserves the pending gate", async (t) => {
  const root = await fixture(t);
  await atomicWrite(join(root, "docs/product/ui/paper.html"), '<span class="pseudo-select">商品分類</span>');
  await assert.rejects(approveViaBoard(root,{ ...options, artifact: ["docs/product/ui/paper.html"] }), /UI.*contract|ui-contract/i);
  assert.equal(parseFrontmatter(await readFile(join(root, "work/sessions/session.md"), "utf8")).gate_status, "pending");
  await assert.rejects(readFile(join(root, "work/approvals/session/ui-mock.json")), /ENOENT/);
});
test("mock approval binds executable artifacts and updates the active session", async (t) => {
  const root = await fixture(t);
  const ui = await uiFixture(root);
  const result = await approveViaBoard(root,{ ...options, ui_contract: ui.path });
  assert.ok(result.artifactHashes[options.artifact[0]]);
  assert.equal(parseFrontmatter(await readFile(join(root, "work/sessions/session.md"), "utf8")).gate_status, "approved");
  assert.equal((await readJson(join(root, "work/approvals/session/ui-mock.json"))).actor, "owner");
});
test("mock approval cannot skip pending product intent", async (t) => {
  const root = await fixture(t, "product-intent");
  await assert.rejects(approveViaBoard(root,options), /existing gate/);
});
test("mock approval requires a real session, human evidence, and executable artifacts", async (t) => {
  const root = await fixture(t);
  await assert.rejects(approveViaBoard(root,{ ...options, artifact: [] }), /artifact/);
  await assert.rejects(approveViaBoard(root,{ ...options, session: "missing" }), /ENOENT/);
  await assert.rejects(approveViaBoard(root,{ ...options, evidence: "missing" }), /ENOENT/);
});
// 審判: verdict-contract は baseline（全件 fail の確認）が今の検査集合と一致する時だけ承認でき、要件・テスト仕様・検査ファイルの sha256 を固定する。
async function verdictFixture(t) {
  const root = await fixture(t, "verdict-contract");
  const { sha256 } = await import("../tools/lib/shared.mjs");
  await atomicWrite(join(root, "docs/product/tests/demo-テスト仕様.md"), "---\nrequirement: docs/product/requirements/demo.md\n---\n# 仕様\n");
  await atomicWrite(join(root, "tests/ac-01.test.mjs"), "// 案件のテスト\n");
  const now = "2026-11-04T00:00:00Z";
  const verdict = { schemaVersion: 1, session: "session", requirement: "docs/product/requirements/demo.md", requirementSha256: sha256(await readFile(join(root, "docs/product/requirements/demo.md"))), testSpecs: ["docs/product/tests/demo-テスト仕様.md"], hints: [],
    items: [{ ac: "AC-01", task: null, checks: [{ kind: "test", argv: ["node", "tests/ac-01.test.mjs"], files: ["tests/ac-01.test.mjs"] }], result: null }], baseline: null, createdAt: now, updatedAt: now };
  // AC ごとの記録も付ける。承認は機械の全 AC に有効な記録を要求する。
  verdict.baseline = { at: now, checksSha256: checksSha256(verdict), allFailed: true, items: [await baselineRecord(root, verdict.items[0], now)] };
  return { root, verdict, write: () => writeJson(join(root, "work/verdict/session.json"), verdict) };
}
const verdictOptions = { session: "session", gate: "verdict-contract", actor: "owner", evidence: "work/evidence/human.md" };
test("verdict-contract の承認は verdict JSON・要件・テスト仕様・検査ファイルの sha256 を固定し、受領証に verdictPath を書く", async (t) => {
  const { root, write } = await verdictFixture(t);
  await write();
  const receipt = await approveViaBoard(root,verdictOptions);
  assert.equal(receipt.verdictPath, "work/verdict/session.json");
  for (const path of ["work/verdict/session.json", "docs/product/requirements/demo.md", "docs/product/tests/demo-テスト仕様.md", "tests/ac-01.test.mjs", "work/evidence/human.md"]) assert.match(receipt.artifactHashes[path], /^[a-f0-9]{64}$/, path);
  assert.equal(parseFrontmatter(await readFile(join(root, "work/sessions/session.md"), "utf8")).gate_status, "approved");
  assert.equal((await readJson(join(root, "work/approvals/session/verdict-contract.json"))).gate, "verdict-contract");
});
test("verdict-contract の承認は baseline が無い・検査集合が違う・検査の無い項目・要件の変更・verdict 無しを拒否し、session を pending のまま残す", async (t) => {
  const { root, verdict, write } = await verdictFixture(t);
  await assert.rejects(approveViaBoard(root,verdictOptions), /審判の記録がありません/);
  const saved = verdict.baseline;
  verdict.baseline = null; await write();
  await assert.rejects(approveViaBoard(root,verdictOptions), /全件 fail の確認/);
  verdict.baseline = { ...saved, checksSha256: "0".repeat(64) }; await write();
  await assert.rejects(approveViaBoard(root,verdictOptions), /検査集合が変わっています/);
  // AC ごとの記録が無い（旧い形）・検査ファイルの中身が baseline の後に変わった時も拒否する。
  const { items: records, ...oldShape } = saved;
  verdict.baseline = oldShape; await write();
  await assert.rejects(approveViaBoard(root,verdictOptions), /AC ごとの全件 fail の確認がありません/);
  verdict.baseline = saved; await write();
  await atomicWrite(join(root, "tests/ac-01.test.mjs"), "// baseline の後に書き換えた\n");
  await assert.rejects(approveViaBoard(root,verdictOptions), /検査または検査ファイルが変わっています: AC-01（検査ファイルが変わった）/);
  await atomicWrite(join(root, "tests/ac-01.test.mjs"), "// 案件のテスト\n");
  assert.equal(records.length, 1);
  verdict.baseline = saved; verdict.items.push({ ac: "AC-02", task: null, checks: [], result: null }); await write();
  await assert.rejects(approveViaBoard(root,verdictOptions), /検査の無い項目があります: AC-02/);
  verdict.items.pop();
  // files が空の test / e2e / benchmark は、何も凍結されないので承認しない（baseline は今の検査集合に合わせ直して、拒否の理由がこれだけになるようにする）。
  verdict.items[0].checks.push({ kind: "e2e", argv: ["npx", "playwright", "test"], files: [] }); verdict.baseline = { ...verdict.baseline, checksSha256: checksSha256(verdict) }; await write();
  await assert.rejects(approveViaBoard(root,verdictOptions), /検査 AC-01 の e2e に検査ファイルがありません。--file で明示してください/);
  verdict.items[0].checks.pop(); verdict.baseline = { ...verdict.baseline, checksSha256: checksSha256(verdict) };
  verdict.requirementSha256 = "1".repeat(64); await write();
  await assert.rejects(approveViaBoard(root,verdictOptions), /要件が審判の作成後に変わっています。verdict init --reset で作り直してください（承認済みなら先に verdict revise）/);
  assert.equal(parseFrontmatter(await readFile(join(root, "work/sessions/session.md"), "utf8")).gate_status, "pending");
  await assert.rejects(readFile(join(root, "work/approvals/session/verdict-contract.json")), /ENOENT/);
});
test("existing accepted requirements can be approved but intake questions cannot be bypassed", async (t) => {
  const root = await fixture(t, "product-intent");
  const result = await approveViaBoard(root,{ ...options, gate: "product-intent" });
  assert.ok(result.artifactHashes["docs/product/requirements/demo.md"]);
  await atomicWrite(join(root, "docs/product/requirements/demo.md"), "---\nstatus: accepted\nintake: docs/product/intake/demo/intake.json\n---\nRequirement\n");
  await assert.rejects(approveViaBoard(root,{ ...options, gate: "product-intent" }), /intake approve/);
});
