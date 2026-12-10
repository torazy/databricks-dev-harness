// 関門の承認（approval create）を、人が答えた経路（--via board | chat）と人が見た頁の版で記録する（tools/lib/approval.mjs）。
// os.tmpdir に試験用の案件を作る。会話の記録は合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsp, { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import { approvalTargets, createApproval, decisionPagePath, pageVersion, PLATFORM_CONFIG_PATH, readGitHead, RUNBOOK_PATH } from "../tools/lib/approval.mjs";
import { buildDecisionPage, writeDecisionPage } from "../tools/lib/decision-page.mjs";
import { BOARD_DECISIONS_DIRECTORY, writeBoardDecision } from "../tools/lib/intake.mjs";
import { AUTONOMOUS_ENV_KEYS } from "../tools/lib/human-route.mjs";
import { validateSchema } from "../tools/lib/schema.mjs";
import { atomicWrite, exists, parseFrontmatter, readJson, sha256, writeJson } from "../tools/lib/shared.mjs";
import { answersFor, boardApprovalOptions, currentPageVersion } from "./helpers/approval-route.mjs";
import { claudeAssistant, claudeHuman, setupHumanConversation } from "./helpers/human-route-fixture.mjs";
import { repository } from "./helpers/workloads.mjs";

const GATE = "sensitive-data-or-permission-change";
const SESSION = "S-1";
const SESSION_PATH = `work/sessions/${SESSION}.md`;
const RECEIPT_PATH = `work/approvals/${SESSION}/${GATE}.json`;
const ARTIFACT = "work/evidence/permission-diff.md";
const BOARD_EVIDENCE = "work/evidence/board-decision.md";
const QUOTE = "権限の変更はこの頁の内容で承認します。";
const base = { session: SESSION, gate: GATE, artifact: [ARTIFACT] };
const PROD = "production-deploy";
const PROD_RECEIPT_PATH = `work/approvals/${SESSION}/${PROD}.json`;
const PLAN = "work/evidence/deploy-plan.md";
const prodBase = { session: SESSION, gate: PROD, artifact: [PLAN] };
const PROD_QUOTE = "本番への反映はこの頁の内容で承認します。";
// 控えの頁を作った時刻。合成の会話の発言（human-route-fixture の時刻は 2026-12-05 から）より前に置き、頁を見た後の言葉にする。
const SHOWN_AT = "2026-12-04T00:00:00.000Z";
// 機密データ・権限の変更の頁の項目（access-change・rollback）への会話の答え（--check）。
const CHECKS = [{ id: "access-change", answer: "ok" }, { id: "rollback", answer: "ok" }];
const CHECK_ARGS = CHECKS.map((check) => `${check.id}=${check.answer}`);
const toCheckArgs = (checks) => checks.map((check) => `${check.id}=${check.answer}`);
const schema = JSON.parse(await readFile(new URL("../harness/schemas/approval.schema.json", import.meta.url), "utf8"));

async function fixture(t) {
  t.mock.method(console, "log", () => {});
  // 人の会話から CLI を打つ時の環境（駆動役・ループの環境変数を外す。試験の後に戻す）。
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, "harness-approval-route-"));
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-approval-route-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  await writeJson(join(root, "harness.config.json"), { humanGates: ["product-intent", "ui-mock", "verdict-contract", GATE, PROD] });
  await atomicWrite(join(root, SESSION_PATH), `---\nid: ${SESSION}\nstatus: active\ngate: ${GATE}\ngate_status: pending\nrequirement: docs/product/requirements/demo.md\n---\n作業記録\n`);
  await atomicWrite(join(root, "docs/product/requirements/demo.md"), "---\nstatus: accepted\n---\n- AC-01: observable outcome\n");
  await atomicWrite(join(root, ARTIFACT), "# 変わる権限（合成）\n\n- 読む人: 経理の係（架空）\n- 戻し方: grant を外す\n");
  await atomicWrite(join(root, BOARD_EVIDENCE), "board の判断の頁で人が全項目を確かめて承認した（合成）。\n");
  return root;
}

// 受領証・作業記録・board の受領の置き場の今の中身（変わっていないことを確かめる）。
async function state(root) {
  const receipts = await readdir(join(root, BOARD_DECISIONS_DIRECTORY)).catch(() => []);
  return { session: await readFile(join(root, SESSION_PATH), "utf8"), approved: await exists(join(root, RECEIPT_PATH)), receipts: receipts.sort() };
}
async function assertRejectedWithoutChange(root, options, pattern, label) {
  const before = await state(root);
  await assert.rejects(createApproval(root, options), pattern, label);
  const after = await state(root);
  assert.equal(after.session, before.session, `作業記録を変えない: ${label}`);
  assert.equal(after.approved, false, `受領証を作らない: ${label}`);
  return after;
}
// 今の版の控えの頁と見せる物の指定（.json）を置く。頁を作った時刻は既定で SHOWN_AT（会話の発言より前）。
async function writePage(root, options = base, now = SHOWN_AT) {
  const version = await currentPageVersion(root, options);
  const written = await writeDecisionPage(root, options, { now });
  assert.equal(written.path, decisionPagePath(options.session, options.gate, version));
  return version;
}
async function humanSaid(root, quote = QUOTE) {
  return setupHumanConversation(root, [{ ai: "判断の頁を作りました。開いて確かめてください。" }, { human: quote }]);
}

test("AC-01: --via が無い・agent・未知・chat に原文が無い・board に受領か証拠が無い時は失敗し、受領証と作業記録を変えない", async (t) => {
  const root = await fixture(t);
  const cases = [
    [{ ...base, evidence: BOARD_EVIDENCE }, /人が答えた経路 --via（board か chat）が要ります/],
    [{ ...base, evidence: BOARD_EVIDENCE, actor: "owner" }, /--via（board か chat）が要ります/],
    [{ ...base, evidence: BOARD_EVIDENCE, via: "agent" }, /--via agent はありません。関門は人の判断です/],
    [{ ...base, evidence: BOARD_EVIDENCE, via: "screen" }, /--via は board か chat です/],
    [{ ...base, evidence: BOARD_EVIDENCE, via: ["chat", "board"], quote: QUOTE }, /--via は 1 つだけ/],
    [{ ...base, via: "chat" }, /--quote が要ります/],
    [{ ...base, evidence: BOARD_EVIDENCE, via: "board" }, /board の受領（--board-receipt）がありません/],
    [{ ...base, evidence: BOARD_EVIDENCE, via: "board", board_receipt: "../../x" }, /形が正しくありません/],
    [{ ...base, via: "board", board_receipt: "a".repeat(32) }, /証拠のファイル（--evidence）が要ります/],
  ];
  for (const [options, pattern] of cases) await assertRejectedWithoutChange(root, options, pattern, JSON.stringify(options));
});

test("AC-01: chat で今の版の控えの頁が無い時は、頁を作る次の手を出して失敗する", async (t) => {
  const root = await fixture(t);
  await humanSaid(root);
  const options = { ...base, via: "chat", quote: QUOTE };
  await assertRejectedWithoutChange(root, options, /今の版の控えの頁がありません/, "頁が無い");
  await assert.rejects(createApproval(root, options),
    (error) => error.message.includes(`node tools/harness.mjs approval page --session ${SESSION} --gate ${GATE} --artifact ${ARTIFACT} --write`));
  assert.equal(await exists(join(root, "work/evidence/approvals")), false, "証拠のファイルも書かない");
});

test("AC-01: chat で原文が今の会話の記録の人の発言に無い時（AI の文だけ・言い換え）は失敗する", async (t) => {
  const root = await fixture(t);
  await writePage(root);
  await setupHumanConversation(root, [{ ai: QUOTE }, { human: "はい。" }]);
  await assertRejectedWithoutChange(root, { ...base, via: "chat", quote: QUOTE }, /承認の言葉を照合できません: 原文が今の会話の人の発言に見つかりません/, "AI の文");
  await assertRejectedWithoutChange(root, { ...base, via: "chat", quote: "権限の変更を承認" }, /照合できません/, "言い換え");
  assert.equal(await exists(join(root, "work/evidence/approvals")), false);
});

test("AC-10: 駆動役・ループの環境変数がある時、--via chat は失敗する", async (t) => {
  const root = await fixture(t);
  await writePage(root);
  await humanSaid(root);
  for (const key of AUTONOMOUS_ENV_KEYS) {
    process.env[key] = "loop-1";
    try {
      await assertRejectedWithoutChange(root, { ...base, via: "chat", quote: QUOTE }, new RegExp(`駆動役・自律ループの中では.*${key}`), key);
    } finally { delete process.env[key]; }
  }
});

test("AC-07: chat の承認は、照合した原文の記録を証拠のファイルに書いて固定し、受領証に経路と頁の版と項目ごとの答えを残す", async (t) => {
  const root = await fixture(t);
  const version = await writePage(root);
  const { lines } = await humanSaid(root);
  const receipt = await createApproval(root, { ...base, via: "chat", quote: QUOTE, check: CHECK_ARGS });
  const stored = await readJson(join(root, RECEIPT_PATH));
  assert.deepEqual(stored, receipt);
  assert.deepEqual(validateSchema(schema, stored), []);
  assert.equal(stored.actor, "user", "actor が無ければ既定の表示の名");
  assert.equal(stored.pageVersion, version);
  // 以前は「chat の時は項目の答えを持たない」を期待していた。会話の道も --check で項目ごとの答えを残すように変えた。
  assert.deepEqual(stored.checks, CHECKS, "chat の時も項目ごとの答え（--check）を残す");
  assert.equal(stored.route.entryAt, lines.at(-1).timestamp);
  assert.equal(stored.route.via, "chat");
  assert.equal(stored.route.quote, QUOTE);
  assert.equal(stored.route.entryId, lines.at(-1).uuid);
  assert.equal(stored.route.quoteSha256, sha256(QUOTE));
  assert.match(stored.evidence, new RegExp(`^work/evidence/approvals/${SESSION}-${GATE}-\\d{8}-\\d{6}-\\d{3}\\.md$`));
  const evidence = await readFile(join(root, stored.evidence), "utf8");
  assert.match(evidence, /> 権限の変更はこの頁の内容で承認します。/);
  assert.ok(evidence.includes(version), "証拠に見せた頁の版");
  assert.match(evidence, /- access-change: ok\n- rollback: ok/, "証拠に項目ごとの答え");
  assert.equal(stored.artifactHashes[stored.evidence], sha256(await readFile(join(root, stored.evidence))));
  assert.equal(stored.artifactHashes[ARTIFACT], sha256(await readFile(join(root, ARTIFACT))));
  // 頁の版は証拠のファイルを除いた組で計算する（今までの欄の意味は同じ）。
  const { [stored.evidence]: _, ...shown } = stored.artifactHashes;
  assert.equal(pageVersion(shown), version);
  assert.equal(parseFrontmatter(await readFile(join(root, SESSION_PATH), "utf8")).gate_status, "approved");
});

test("AC-07: chat で --evidence を渡した時はそのファイルを証拠にし、版には含めない", async (t) => {
  const root = await fixture(t);
  const version = await writePage(root);
  await humanSaid(root);
  const receipt = await createApproval(root, { ...base, via: "chat", quote: QUOTE, check: CHECK_ARGS, evidence: BOARD_EVIDENCE, actor: "経理の責任者" });
  assert.equal(receipt.evidence, BOARD_EVIDENCE);
  assert.equal(receipt.actor, "経理の責任者");
  assert.ok(receipt.artifactHashes[BOARD_EVIDENCE]);
  assert.equal(receipt.pageVersion, version);
  assert.equal(await exists(join(root, "work/evidence/approvals")), false);
});

test("AC-02・AC-07: board の受領で 1 度だけ通り、受領証に経路・頁の版・項目ごとの答えが残る。同じ受領で 2 度目は失敗する", async (t) => {
  const root = await fixture(t);
  // 機密データ・権限の変更の頁の項目（access-change・rollback）に 1 つずつ答える。
  const checks = [{ id: "access-change", answer: "ok" }, { id: "rollback", answer: "ok", note: "grant を外して戻す" }];
  const options = await boardApprovalOptions(root, { ...base, evidence: BOARD_EVIDENCE, actor: "owner" }, { checks });
  const receipt = await createApproval(root, options);
  const stored = await readJson(join(root, RECEIPT_PATH));
  assert.deepEqual(stored, receipt);
  assert.deepEqual(validateSchema(schema, stored), []);
  assert.equal(stored.route.via, "board");
  assert.equal(stored.route.boardReceipt, options.board_receipt);
  assert.match(stored.route.boardReceiptCreatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(stored.checks, checks);
  assert.equal(stored.pageVersion, pageVersion((await approvalTargets(root, base)).artifactHashes));
  assert.equal(stored.evidence, BOARD_EVIDENCE);
  assert.ok(stored.artifactHashes[BOARD_EVIDENCE] && stored.artifactHashes[ARTIFACT]);
  assert.equal(await exists(join(root, BOARD_DECISIONS_DIRECTORY, `${options.board_receipt}.json`)), false, "使った受領は消える");
  const before = await readFile(join(root, RECEIPT_PATH), "utf8");
  await assert.rejects(createApproval(root, options), /board の受領を使えません: 受領が見つからないか読めません/);
  assert.equal(await readFile(join(root, RECEIPT_PATH), "utf8"), before, "2 度目で受領証を書き直さない");
});

test("AC-02: 10 分を過ぎた受領・別の関門・別の作業記録・依頼の承認の受領・版や答えの無い受領は失敗し、受領証と作業記録を変えない", async (t) => {
  const root = await fixture(t);
  const options = { ...base, evidence: BOARD_EVIDENCE };
  const version = await currentPageVersion(root, base);
  const receipt = (fields) => writeBoardDecision(root, { gate: GATE, session: SESSION, pageVersion: version, checks: [{ id: "who", answer: "ok" }], ...fields });
  const expired = await receipt({ now: new Date(Date.now() - 11 * 60 * 1000) });
  await assertRejectedWithoutChange(root, { ...options, via: "board", board_receipt: expired }, /受領の期限（10 分）が切れています/, "期限切れ");
  assert.equal(await exists(join(root, BOARD_DECISIONS_DIRECTORY, `${expired}.json`)), false, "期限切れの受領は消す");
  const cases = [
    [await receipt({ gate: "ui-mock" }), /この作業記録（S-1）の関門（sensitive-data-or-permission-change）の物ではありません/, "別の関門"],
    [await receipt({ session: "S-2" }), /の物ではありません/, "別の作業記録"],
    [await receipt({ intakeId: "intake-1" }), /の物ではありません/, "依頼の承認の受領"],
    [await writeBoardDecision(root, { intakeId: "intake-1", session: SESSION }), /の物ではありません/, "intake の形の受領"],
    [await receipt({ pageVersion: undefined }), /頁の版がありません/, "版の無い受領"],
    [await receipt({ checks: undefined }), /項目ごとの答え（checks）の形が正しくありません/, "答えの無い受領"],
    [await receipt({ checks: [{ id: "who" }] }), /checks/, "答えの欠けた受領"],
    ["f".repeat(32), /受領が見つからないか読めません/, "無い受領"],
  ];
  for (const [id, pattern, label] of cases) {
    const after = await assertRejectedWithoutChange(root, { ...options, via: "board", board_receipt: id }, pattern, label);
    if (id !== "f".repeat(32)) assert.ok(after.receipts.includes(`${id}.json`), `断った受領は残す（使い切らない）: ${label}`);
  }
});

test("AC-03: board で頁の後に固定する組のファイルが変わると「見た後に変わった」で失敗し、頁を開き直す次の手を出す", async (t) => {
  const root = await fixture(t);
  const options = await boardApprovalOptions(root, { ...base, evidence: BOARD_EVIDENCE });
  await atomicWrite(join(root, ARTIFACT), "# 変わる権限（見た後に書き換えた）\n");
  const before = await state(root);
  await assert.rejects(createApproval(root, options), (error) => /^見た後に変わった/.test(error.message) && /board の判断の頁を開き直し/.test(error.message));
  assert.deepEqual(await state(root), before, "受領証・作業記録・受領を変えない");
});

test("AC-03: chat で控えの頁の後に固定する組のファイルが変わると「見た後に変わった」で失敗し、頁を作り直す次の手を出す", async (t) => {
  const root = await fixture(t);
  await writePage(root);
  await humanSaid(root);
  await atomicWrite(join(root, ARTIFACT), "# 変わる権限（見た後に書き換えた）\n");
  await assertRejectedWithoutChange(root, { ...base, via: "chat", quote: QUOTE }, /見た後に変わった: 人に見せた頁の後に/, "chat");
  await assert.rejects(createApproval(root, { ...base, via: "chat", quote: QUOTE }), /approval page --session S-1 .*--write で頁を作り直し/);
  assert.equal(await exists(join(root, "work/evidence/approvals")), false);
});

test("AC-03: 確かめた後・書く前（作業記録の錠の中）に変わった時も「見た後に変わった」で失敗する", async (t) => {
  const root = await fixture(t);
  const options = await boardApprovalOptions(root, { ...base, evidence: BOARD_EVIDENCE });
  const receiptFile = resolve(root, BOARD_DECISIONS_DIRECTORY, `${options.board_receipt}.json`);
  const before = await readFile(join(root, SESSION_PATH), "utf8");
  // 受領を読む時（固定する組を計算した後）に、固定するファイルを書き換える。
  const originalRead = fsp.readFile;
  let changed = false;
  fsp.readFile = async (...args) => {
    if (!changed && resolve(String(args[0])) === receiptFile) { changed = true; await atomicWrite(join(root, ARTIFACT), "# 錠の前に書き換えた\n"); }
    return originalRead(...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(createApproval(root, options), /見た後に変わった: 人に見せた頁の後に/); }
  finally { fsp.readFile = originalRead; syncBuiltinESMExports(); }
  assert.equal(changed, true);
  assert.equal(await readFile(join(root, SESSION_PATH), "utf8"), before);
  assert.equal(await exists(join(root, RECEIPT_PATH)), false);
});

test("AC-07: schema は pageVersion と checks を許し、形の違う物を断る。経路の前の受領証もそのまま通る", async () => {
  const old = { schemaVersion: 1, sessionId: SESSION, gate: GATE, decision: "approved", actor: "owner", evidence: BOARD_EVIDENCE, decidedAt: "2026-12-08T00:00:00Z", artifactHashes: { [BOARD_EVIDENCE]: "a".repeat(64) } };
  assert.deepEqual(validateSchema(schema, old), []);
  const routed = { ...old, route: { via: "board", boardReceipt: "b".repeat(32), boardReceiptCreatedAt: "2026-12-08T00:00:00Z" }, pageVersion: "c".repeat(64), checks: [{ id: "who", answer: "ok" }, { id: "full-refresh", answer: "no", note: "使わない" }] };
  assert.deepEqual(validateSchema(schema, routed), []);
  assert.equal(validateSchema(schema, { ...routed, pageVersion: "c".repeat(16) }).length, 1);
  assert.equal(validateSchema(schema, { ...routed, checks: [{ id: "who" }] }).length, 1);
  assert.equal(validateSchema(schema, { ...routed, checks: [{ id: "who", answer: "ok", extra: 1 }] }).length, 1);
});

test("writeBoardDecision: 依頼の承認の受領は今までどおり product-intent と依頼を持ち、関門の受領は版と答えを持つ", async (t) => {
  const root = await fixture(t);
  const intake = await writeBoardDecision(root, { intakeId: "intake-1", session: SESSION });
  const intakeValue = await readJson(join(root, BOARD_DECISIONS_DIRECTORY, `${intake}.json`));
  assert.deepEqual(Object.keys(intakeValue).sort(), ["createdAt", "gate", "intakeId", "schemaVersion", "session"]);
  assert.equal(intakeValue.gate, "product-intent");
  const gate = await writeBoardDecision(root, { gate: GATE, session: SESSION, pageVersion: "d".repeat(64), checks: [{ id: "who", answer: "ok" }] });
  const gateValue = await readJson(join(root, BOARD_DECISIONS_DIRECTORY, `${gate}.json`));
  assert.deepEqual(Object.keys(gateValue).sort(), ["checks", "createdAt", "gate", "pageVersion", "schemaVersion", "session"]);
});

// ---- 本番への反映: 運用手順書・基盤の決め事の固定と、出す版の HEAD（2 周目） ----

const GIT_ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
// 試験の git は利用者の設定・hook を持ち込まない。root の上の階層のリポジトリも探さない（承認の側の readGitState も同じ環境で読む）。
function git(root, args) {
  const isolated = ["-c", "user.name=Harness Test", "-c", "user.email=harness-test@example.invalid", "-c", "commit.gpgSign=false",
    "-c", `core.hooksPath=${join(root, ".git-test", "hooks")}`, "-c", `init.templateDir=${join(root, ".git-test", "hooks")}`, "-c", "core.autocrlf=false"];
  const result = spawnSync("git", [...isolated, ...args], { cwd: root, encoding: "utf8", shell: false, timeout: 60_000, env: process.env });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr || result.error?.message}`);
  return result.stdout.trim();
}
async function initGit(root) {
  await mkdir(join(root, ".git-test", "hooks"), { recursive: true });
  await writeFile(join(root, ".git-test", "gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(root, ".git-test", "gitconfig");
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "初回（合成）"]);
  return git(root, ["rev-parse", "HEAD"]);
}

async function productionFixture(t, { runbook = true, platform = true, withGit = false } = {}) {
  const root = await fixture(t);
  const saved = Object.fromEntries(GIT_ENV_KEYS.map((key) => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  for (const key of GIT_ENV_KEYS) delete process.env[key];
  process.env.GIT_CEILING_DIRECTORIES = await realpath(tmpdir());
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  await atomicWrite(join(root, SESSION_PATH), `---\nid: ${SESSION}\nstatus: active\ngate: ${PROD}\ngate_status: pending\nrequirement: docs/product/requirements/demo.md\n---\n作業記録\n`);
  await atomicWrite(join(root, PLAN), "# 本番への反映の計画（合成）\n\n- 差分: ジョブ 1 件の設定\n- 戻し方: 前の版を出し直す\n");
  if (runbook) await atomicWrite(join(root, RUNBOOK_PATH), "# 運用手順（合成）\n\n## リリース手順\n\n| 段 | 環境 | 担当 | 確認済み |\n|---|---|---|---|\n| R-1 | production | 人 | 未確認 |\n");
  if (platform) await atomicWrite(join(root, PLATFORM_CONFIG_PATH), `${JSON.stringify({ schemaVersion: 1, note: "合成の決め事" }, null, 2)}\n`);
  const head = withGit ? await initGit(root) : null;
  return { root, head };
}
const prodState = async (root) => ({ session: await readFile(join(root, SESSION_PATH), "utf8"), approved: await exists(join(root, PROD_RECEIPT_PATH)),
  receipts: (await readdir(join(root, BOARD_DECISIONS_DIRECTORY)).catch(() => [])).sort() });
async function assertProdRejected(root, options, pattern, label) {
  const before = await prodState(root);
  await assert.rejects(createApproval(root, options), pattern, label);
  assert.deepEqual(await prodState(root), before, `受領証・作業記録・board の受領を変えない: ${label}`);
}

test("本番への反映: 運用手順書と基盤の決め事は、あれば固定する組に入り、無ければ入らない", async (t) => {
  const { root } = await productionFixture(t);
  const targets = await approvalTargets(root, prodBase);
  assert.deepEqual(Object.keys(targets.artifactHashes).sort(), [PLAN, RUNBOOK_PATH, PLATFORM_CONFIG_PATH].sort());
  assert.equal(targets.artifactHashes[RUNBOOK_PATH], sha256(await readFile(join(root, RUNBOOK_PATH))));
  assert.equal(targets.artifactHashes[PLATFORM_CONFIG_PATH], sha256(await readFile(join(root, PLATFORM_CONFIG_PATH))));
  const { root: bare } = await productionFixture(t, { runbook: false, platform: false });
  assert.deepEqual(Object.keys((await approvalTargets(bare, prodBase)).artifactHashes), [PLAN]);
  // ほかの関門は運用手順書・決め事を入れない。
  await atomicWrite(join(root, ARTIFACT), "# 変わる権限（合成）\n");
  assert.deepEqual(Object.keys((await approvalTargets(root, base)).artifactHashes), [ARTIFACT]);
});

test("本番への反映（board）: 運用手順書・基盤の決め事を頁の後に変えると「見た後に変わった」で断る", async (t) => {
  for (const path of [RUNBOOK_PATH, PLATFORM_CONFIG_PATH]) {
    const { root } = await productionFixture(t, { withGit: true });
    const options = await boardApprovalOptions(root, { ...prodBase, evidence: BOARD_EVIDENCE });
    await atomicWrite(join(root, path), `${await readFile(join(root, path), "utf8")}\n追記（見た後に変えた）\n`);
    await assertProdRejected(root, options, /^Error: 見た後に変わった: 人に見せた頁の後に/, path);
  }
});

test("本番への反映（board）: 頁の時の HEAD で承認でき、受領証に gitHead と運用手順書・決め事の sha256 が残る", async (t) => {
  const { root, head } = await productionFixture(t, { withGit: true });
  assert.match(head, /^[0-9a-f]{40}$/);
  const page = await buildDecisionPage(root, prodBase);
  assert.equal(page.gitHead, head);
  const options = await boardApprovalOptions(root, { ...prodBase, evidence: BOARD_EVIDENCE }, { checks: answersFor(page.items) });
  const receipt = await createApproval(root, options);
  const stored = await readJson(join(root, PROD_RECEIPT_PATH));
  assert.deepEqual(stored, receipt);
  assert.deepEqual(validateSchema(schema, stored), []);
  assert.equal(stored.gitHead, head);
  assert.ok(stored.artifactHashes[RUNBOOK_PATH] && stored.artifactHashes[PLATFORM_CONFIG_PATH] && stored.artifactHashes[PLAN]);
  assert.deepEqual(stored.checks.map((check) => check.id), page.items.map((item) => item.id));
  assert.equal(stored.checks.find((check) => check.id === "deploy-version").answer, "head");
});

test("本番への反映（board）: 受領の後に HEAD が変わると「出す版の HEAD が変わった」で断り、受領を使い切らない", async (t) => {
  const { root, head } = await productionFixture(t, { withGit: true });
  const options = await boardApprovalOptions(root, { ...prodBase, evidence: BOARD_EVIDENCE });
  git(root, ["commit", "-q", "--allow-empty", "-m", "見た後の commit（合成）"]);
  assert.notEqual(readGitHead(root), head);
  await assertProdRejected(root, options, /^Error: 見た後に変わった（出す版の HEAD が変わった）: .*board の判断の頁を開き直し/s, "HEAD が変わった");
});

test("本番への反映（board）: HEAD が片方だけ読める時は断り、どちらも読めない時（git の無い案件）は gitHead null で通る", async (t) => {
  // 頁の時は git が無く（null）、承認の時は読める。
  const { root } = await productionFixture(t);
  const nullPage = await boardApprovalOptions(root, { ...prodBase, evidence: BOARD_EVIDENCE });
  assert.equal((await readJson(join(root, BOARD_DECISIONS_DIRECTORY, `${nullPage.board_receipt}.json`))).gitHead, null);
  await initGit(root);
  await assertProdRejected(root, nullPage, /出す版の HEAD が変わった）: 人に見せた頁の時の HEAD 読めない、今の HEAD [0-9a-f]{12}/, "頁の時だけ読めない");
  // 頁の時は読め、承認の時は読めない（受領に HEAD があるが git の無い案件）。
  const { root: bare } = await productionFixture(t);
  const headOnly = await boardApprovalOptions(bare, { ...prodBase, evidence: BOARD_EVIDENCE }, { gitHead: "b".repeat(40) });
  await assertProdRejected(bare, headOnly, /出す版の HEAD が変わった）: 人に見せた頁の時の HEAD b{12}、今の HEAD 読めない/, "承認の時だけ読めない");
  // どちらも読めない。
  const both = await boardApprovalOptions(bare, { ...prodBase, evidence: BOARD_EVIDENCE });
  const receipt = await createApproval(bare, both);
  assert.equal(receipt.gitHead, null);
  assert.deepEqual(validateSchema(schema, await readJson(join(bare, PROD_RECEIPT_PATH))), []);
});

test("本番への反映（board）: 受領に gitHead の欄が無い・形が違う時は断る", async (t) => {
  const { root } = await productionFixture(t);
  const version = await currentPageVersion(root, prodBase);
  const checks = answersFor((await buildDecisionPage(root, prodBase)).items);
  const write = (fields) => writeBoardDecision(root, { gate: PROD, session: SESSION, pageVersion: version, checks, ...fields });
  for (const [id, pattern, label] of [
    [await write({}), /受領に出す版の HEAD（gitHead）がありません/, "欄が無い"],
    [await write({ gitHead: "abc" }), /出す版の HEAD（gitHead）の形が正しくありません/, "短い"],
    [await write({ gitHead: "A".repeat(40) }), /gitHead）の形が正しくありません/, "大文字"],
  ]) await assertProdRejected(root, { ...prodBase, evidence: BOARD_EVIDENCE, via: "board", board_receipt: id }, pattern, label);
});

test("本番への反映（chat）: 控えの頁の指定の HEAD と承認の時の HEAD を比べ、変わっていれば断り、同じなら gitHead を残す", async (t) => {
  const { root, head } = await productionFixture(t, { withGit: true });
  const written = await writeDecisionPage(root, prodBase, { now: SHOWN_AT });
  assert.equal(written.spec.gitHead, head);
  const check = toCheckArgs(answersFor(written.page.items));
  await setupHumanConversation(root, [{ ai: "判断の頁を作りました。" }, { human: PROD_QUOTE }]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "見た後の commit（合成）"]);
  await assertProdRejected(root, { ...prodBase, via: "chat", quote: PROD_QUOTE, check }, /^Error: 見た後に変わった（出す版の HEAD が変わった）: .*approval page --session S-1 --gate production-deploy --artifact work\/evidence\/deploy-plan\.md --write で頁を作り直し/s, "chat の HEAD");
  assert.equal(await exists(join(root, "work/evidence/approvals")), false, "証拠のファイルも書かない");
  // 頁を作り直せば通る（同じ版の指定を今の HEAD で書き直す）。
  const again = await writeDecisionPage(root, prodBase, { now: SHOWN_AT });
  assert.equal(again.spec.gitHead, readGitHead(root));
  const receipt = await createApproval(root, { ...prodBase, via: "chat", quote: PROD_QUOTE, check });
  assert.equal(receipt.gitHead, readGitHead(root));
  assert.deepEqual(receipt.checks, answersFor(again.page.items), "chat の時も項目ごとの答えを残す");
  assert.deepEqual(validateSchema(schema, await readJson(join(root, PROD_RECEIPT_PATH))), []);
});

test("本番への反映（chat）: 指定（.json）が無い・gitHead の欄が無い時は断る", async (t) => {
  const { root } = await productionFixture(t, { withGit: true });
  const written = await writeDecisionPage(root, prodBase, { now: SHOWN_AT });
  await setupHumanConversation(root, [{ ai: "判断の頁を作りました。" }, { human: PROD_QUOTE }]);
  const { gitHead: _, ...old } = written.spec;
  await atomicWrite(join(root, written.specPath), `${JSON.stringify(old)}\n`);
  await assertProdRejected(root, { ...prodBase, via: "chat", quote: PROD_QUOTE }, /出す版の HEAD（gitHead）がありません/, "欄の無い指定");
  await rm(join(root, written.specPath));
  await assertProdRejected(root, { ...prodBase, via: "chat", quote: PROD_QUOTE }, /見せる物の指定（.*）が読めない/, "指定が無い");
});

// ---- 会話の道: 頁を見た後の人の発言・発言の使い回し・項目ごとの答え（--check） ----

test("会話の道: 今の版の控えの頁を作る前・同じ時刻・時刻の無い人の発言では断り、頁を作った後の発言で通る", async (t) => {
  const root = await fixture(t);
  const createdAt = "2026-12-06T00:00:00.000Z";
  await writePage(root, base, createdAt);
  const options = { ...base, via: "chat", quote: QUOTE, check: CHECK_ARGS };
  const said = (extra) => setupHumanConversation(root, [{ raw: claudeAssistant("判断の頁を作りました。", { timestamp: "2026-12-05T23:00:00.000Z" }) }, { raw: claudeHuman(QUOTE, extra) }]);
  await said({ timestamp: "2026-12-05T23:59:59.000Z" });
  await assertRejectedWithoutChange(root, options, /照合した人の発言（2026-12-05T23:59:59\.000Z）は、今の版の控えの頁を作った時（2026-12-06T00:00:00\.000Z）より後の物ではありません。頁を見る前の言葉では承認しません。\n次の手: node tools\/harness\.mjs approval page --session S-1 .*--write で控えの頁を作り直して人に見せ/, "前の発言");
  await said({ timestamp: createdAt });
  await assertRejectedWithoutChange(root, options, /より後の物ではありません/, "同じ時刻");
  await said({ timestamp: undefined });
  await assertRejectedWithoutChange(root, options, /に時刻がないため、今の版の控えの頁を見た後の言葉か確かめられません。承認しません。\n次の手: .*控えの頁を作り直して人に見せ/, "時刻なし");
  await said({ timestamp: "時刻ではない" });
  await assertRejectedWithoutChange(root, options, /に時刻がないため/, "読めない時刻");
  assert.equal(await exists(join(root, "work/evidence/approvals")), false, "証拠のファイルも書かない");
  await said({ timestamp: "2026-12-06T00:00:01.000Z" });
  const receipt = await createApproval(root, options);
  assert.equal(receipt.route.entryAt, "2026-12-06T00:00:01.000Z");
  assert.deepEqual(receipt.checks, CHECKS);
});

test("会話の道: 控えの頁を作り直すと、作り直す前の人の発言では承認しない", async (t) => {
  const root = await fixture(t);
  await writePage(root);
  await humanSaid(root);
  // 同じ版の頁を、発言の後の時刻で作り直す（人に見せ直した物として扱う）。
  await writePage(root, base, "2030-01-01T00:00:00.000Z");
  await assertRejectedWithoutChange(root, { ...base, via: "chat", quote: QUOTE, check: CHECK_ARGS }, /より後の物ではありません/, "作り直す前の発言");
});

test("会話の道: この関門の承認で既に使った人の発言は使い回せず、新しい発言なら通る", async (t) => {
  const root = await fixture(t);
  await writePage(root);
  const { lines } = await humanSaid(root);
  const options = { ...base, via: "chat", quote: QUOTE, check: CHECK_ARGS };
  const first = await createApproval(root, options);
  assert.equal(first.route.entryId, lines.at(-1).uuid);
  const before = await readFile(join(root, RECEIPT_PATH), "utf8");
  const evidence = (await readdir(join(root, "work/evidence/approvals"))).sort();
  await assert.rejects(createApproval(root, options), /照合した人の発言（.*）は、この作業記録・関門の承認で既に使いました。同じ発言で 2 度承認しません。\n次の手: .*approval page --session S-1/);
  assert.equal(await readFile(join(root, RECEIPT_PATH), "utf8"), before, "受領証を書き直さない");
  assert.deepEqual((await readdir(join(root, "work/evidence/approvals"))).sort(), evidence, "証拠のファイルを足さない");
  const again = await setupHumanConversation(root, [{ ai: "頁を見せ直しました。" }, { human: QUOTE }]);
  const second = await createApproval(root, options);
  assert.equal(second.route.entryId, again.lines.at(-1).uuid);
});

test("会話の道の --check（CLI）: tools/harness.mjs に繰り返し渡した --check が配列になり、受領証の checks に頁の項目の順で残る", async (t) => {
  const root = await fixture(t);
  // CLI は自分の置き場所から案件の根を決めるので、試験用の案件に tools/ を写して本物で打つ。
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await writePage(root);
  await humanSaid(root);
  const result = spawnSync(process.execPath, [join(root, "tools/harness.mjs"), "approval", "create", "--session", SESSION, "--gate", GATE, "--artifact", ARTIFACT, "--via", "chat", "--quote", QUOTE,
    "--check", "access-change=ok", "--check", "rollback=ok"], { cwd: root, encoding: "utf8", shell: false, timeout: 60_000, env: process.env });
  assert.equal(result.status, 0, result.stderr);
  const stored = await readJson(join(root, RECEIPT_PATH));
  assert.deepEqual(stored.checks, CHECKS, "2 つの --check が両方とも残る");
  assert.equal(stored.route.via, "chat");
  assert.deepEqual(validateSchema(schema, stored), []);
  // --check を 1 つだけ渡すと、足りない項目で断り、受領証を作らない。
  const root2 = await fixture(t);
  await cp(join(repository, "tools"), join(root2, "tools"), { recursive: true });
  await writePage(root2);
  await humanSaid(root2);
  const single = spawnSync(process.execPath, [join(root2, "tools/harness.mjs"), "approval", "create", "--session", SESSION, "--gate", GATE, "--artifact", ARTIFACT, "--via", "chat", "--quote", QUOTE,
    "--check", "access-change=ok"], { cwd: root2, encoding: "utf8", shell: false, timeout: 60_000, env: process.env });
  assert.notEqual(single.status, 0);
  assert.match(single.stderr, /答えの無い項目 rollback/);
  assert.equal(await exists(join(root2, RECEIPT_PATH)), false);
});

test("会話の道の --check: 無い・形の違い・不足・余分・重複・× ？ は断り、board の道には渡せない", async (t) => {
  const root = await fixture(t);
  await writePage(root);
  await humanSaid(root);
  const chat = (check) => ({ ...base, via: "chat", quote: QUOTE, ...(check === undefined ? {} : { check }) });
  const cases = [
    [chat(), /会話の答え（--check）が頁の項目と合いません: 答えの無い項目 access-change、rollback/, "--check なし"],
    [chat(true), /--check は「項目ID=答え」の形で渡してください/, "値なし"],
    [chat("access-change"), /「項目ID=答え」の形で渡してください/, "= が無い"],
    [chat(["=ok", "rollback=ok"]), /項目 ID と答えの両方が要ります/, "ID が空"],
    [chat(["access-change=", "rollback=ok"]), /項目 ID と答えの両方が要ります/, "答えが空"],
    [chat(["access-change=ok"]), /答えの無い項目 rollback/, "不足"],
    [chat([...CHECK_ARGS, "who=ok"]), /頁に無い項目 who/, "余分"],
    [chat([...CHECK_ARGS, "rollback=ok"]), /2 度答えた項目 rollback/, "重複"],
    [chat(["access-change=ok", "rollback=ng"]), /確かめた（ok）でない項目 rollback=ng/, "×"],
    [chat(["access-change=ok", "rollback=？"]), /確かめた（ok）でない項目 rollback=？/, "？"],
  ];
  for (const [options, pattern, label] of cases) await assertRejectedWithoutChange(root, options, pattern, label);
  await assert.rejects(createApproval(root, chat(["access-change=ok"])), /次の手: 控えの頁の項目 ID ごとに人の答えをもらい、全部の項目を --check 項目ID=答え で渡してください/);
  assert.equal(await exists(join(root, "work/evidence/approvals")), false, "証拠のファイルも書かない");
  await assertRejectedWithoutChange(root, { ...base, evidence: BOARD_EVIDENCE, via: "board", board_receipt: "a".repeat(32), check: CHECK_ARGS }, /--check は会話の道（--via chat）だけが使います/, "board に --check");
});

test("会話の道の --check（本番への反映）: 選択肢に無い値・check の項目への選択肢の値・出す版の見送るは断り、選んだ値で通る", async (t) => {
  const { root } = await productionFixture(t);
  const written = await writeDecisionPage(root, prodBase, { now: SHOWN_AT });
  await setupHumanConversation(root, [{ ai: "判断の頁を作りました。" }, { human: PROD_QUOTE }]);
  const items = written.page.items;
  const withAnswer = (id, answer) => toCheckArgs(answersFor(items).map((check) => (check.id === id ? { ...check, answer } : check)));
  for (const [check, pattern, label] of [
    [withAnswer("full-refresh", "maybe"), /会話の答え（--check）が頁の項目と合いません: 選択肢に無い答え full-refresh=maybe/, "選択肢に無い"],
    [withAnswer("deploy-target", "head"), /確かめた（ok）でない項目 deploy-target=head/, "check の項目に選択肢の値"],
    [withAnswer("deploy-version", "skip"), /出す版で「見送る」が選ばれています。見送りは承認ではないので、承認を記録しません。\n次の手: 見送る時は承認を記録しません/, "見送る"],
  ]) await assertProdRejected(root, { ...prodBase, via: "chat", quote: PROD_QUOTE, check }, pattern, label);
  const chosen = answersFor(items, { "deploy-version": "include-uncommitted", "full-refresh": "yes" });
  const receipt = await createApproval(root, { ...prodBase, via: "chat", quote: PROD_QUOTE, check: toCheckArgs(chosen) });
  assert.deepEqual(receipt.checks, chosen);
  assert.deepEqual(validateSchema(schema, await readJson(join(root, PROD_RECEIPT_PATH))), []);
});

// ---- board の受領の答えの値（2 周目） ----

test("board の受領の答え: 項目の不足・余分・重複・ok でない答えは断り、受領を使い切らない", async (t) => {
  const root = await fixture(t);
  const ok = [{ id: "access-change", answer: "ok" }, { id: "rollback", answer: "ok" }];
  const cases = [
    [[ok[0]], /答えの無い項目 rollback/, "不足"],
    [[...ok, { id: "who", answer: "ok" }], /頁に無い項目 who/, "余分"],
    [[...ok, { id: "rollback", answer: "ok" }], /2 度答えた項目 rollback/, "重複"],
    [[ok[0], { id: "rollback", answer: "ng" }], /確かめた（ok）でない項目 rollback=ng/, "ng"],
    [[ok[0], { id: "rollback", answer: "?" }], /確かめた（ok）でない項目 rollback=\?/, "分からない"],
    [[], /答えの無い項目 access-change、rollback/, "空"],
  ];
  for (const [checks, pattern, label] of cases) {
    const options = await boardApprovalOptions(root, { ...base, evidence: BOARD_EVIDENCE }, { checks });
    const after = await assertRejectedWithoutChange(root, options, new RegExp(`board の受領の答えが頁の項目と合いません: .*${pattern.source}`), label);
    assert.ok(after.receipts.includes(`${options.board_receipt}.json`), `断った受領は残す: ${label}`);
  }
  const receipt = await createApproval(root, await boardApprovalOptions(root, { ...base, evidence: BOARD_EVIDENCE }, { checks: ok }));
  assert.deepEqual(receipt.checks, ok, "正しい答えは通る");
});

test("board の受領の答え（本番への反映）: 選択肢に無い値・check の項目への選択肢の値・出す版の skip は断り、有効な選択は通る", async (t) => {
  const { root } = await productionFixture(t);
  const items = (await buildDecisionPage(root, prodBase)).items;
  const withAnswer = (id, answer) => answersFor(items).map((check) => (check.id === id ? { ...check, answer } : check));
  const cases = [
    [withAnswer("full-refresh", "maybe"), /選択肢に無い答え full-refresh=maybe/, "選択肢に無い"],
    [withAnswer("deploy-version", "ok"), /選択肢に無い答え deploy-version=ok/, "choice に ok"],
    [withAnswer("deploy-target", "head"), /確かめた（ok）でない項目 deploy-target=head/, "check に選択肢の値"],
    [withAnswer("deploy-version", "skip"), /出す版で「見送る」が選ばれています。見送りは承認ではない/, "skip"],
  ];
  for (const [checks, pattern, label] of cases) {
    const options = await boardApprovalOptions(root, { ...prodBase, evidence: BOARD_EVIDENCE }, { checks });
    await assertProdRejected(root, options, pattern, label);
  }
  const checks = answersFor(items, { "deploy-version": "include-uncommitted", "full-refresh": "yes" });
  const receipt = await createApproval(root, await boardApprovalOptions(root, { ...prodBase, evidence: BOARD_EVIDENCE }, { checks }));
  assert.deepEqual(receipt.checks, checks);
});

test("schema: 受領証の gitHead は 40 桁・64 桁の commit か null で、ほかの形は断る", () => {
  const routed = { schemaVersion: 1, sessionId: SESSION, gate: PROD, decision: "approved", actor: "owner", evidence: BOARD_EVIDENCE, decidedAt: "2026-12-08T00:00:00Z",
    artifactHashes: { [BOARD_EVIDENCE]: "a".repeat(64) }, route: { via: "board", boardReceipt: "b".repeat(32), boardReceiptCreatedAt: "2026-12-08T00:00:00Z" }, pageVersion: "c".repeat(64) };
  for (const gitHead of ["0123456789abcdef0123456789abcdef01234567", "e".repeat(64), null]) assert.deepEqual(validateSchema(schema, { ...routed, gitHead }), [], String(gitHead));
  for (const gitHead of ["abc", "A".repeat(40), "e".repeat(41), 1]) assert.equal(validateSchema(schema, { ...routed, gitHead }).length, 1, String(gitHead));
});
