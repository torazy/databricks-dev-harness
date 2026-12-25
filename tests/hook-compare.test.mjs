// 新旧の厳しいほうを採ることの試験: 関門を組み込む前に配っていた hook（以下、前の hook）の hook 全体が deny にした入力は、
// すべて今の hook でも deny（前の hook には ask は無いので、同じかそれ以上に厳しい）。
// 前の hook の判定は固定の期待 tests/fixtures/command-gate/hook-compare-base.json（regenerate-hook-compare.mjs が前の hook 全体を起動して作る。
// base の値は、固定の期待を作った前の hook の印）。
// 今の判定は hook と同じ関数 policyDecision（tools/lib/hook-policy.mjs）を同じ process で呼ぶ（全件で hook を起動すると数分かかるため）。
// 大きさの上限の外は、hook では細かい判定を締め切り付きの worker で走らせ、締め切りを過ぎれば deny にする。ここでは締め切りを外して同じ関数を走らせる
// （締め切りは deny を足すだけなので、ここで deny なら hook でも deny）。締め切りの経路は tests/hook-gate.test.mjs で hook を起動して確かめる。
// この比べの外: apply_patch の本文（*** Begin Patch で始まる。JSON でない 1 つの文字列の引数を含む）は、今の hook ではコマンドとして読まないので、
// 前の hook が本文の中の語で deny にした形が通る（書き込み先の判定は同じ。試験は tests/hook-gate.test.mjs の「apply_patch の本文」）。
import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { HARD_LIMIT_CHARS, hardLimitReason, policyDecision } from "../tools/lib/hook-policy.mjs";
import { PAD, RANK, buildEnvironment, envOf, payloadOf } from "./fixtures/command-gate/hook-compare-env.mjs";
import { compareCases, hashOf } from "./fixtures/command-gate/regenerate-hook-compare.mjs";

const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("関門を組み込む前の hook 全体で deny の入力（今の deny の試験の入力と hook 比べの形、上限の外へ延ばした形も）は、今の hook でもすべて deny", async (t) => {
  const base = JSON.parse(await readFile(join(repository, "tests/fixtures/command-gate/hook-compare-base.json"), "utf8"));
  assert.equal(base.base, "84ac860");
  const cases = new Map((await compareCases()).map(item => [`${item.from}:${item.index}:${item.padded}`, item]));
  // 延ばした形を含めて数千件（今の deny の試験の入力 3,842 件の多くと、レビューの形）。
  assert.ok(base.cases.length > 5000, `固定の期待の件数 ${base.cases.length}`);
  assert.ok(base.cases.some(item => item.padded) && base.cases.some(item => item.from === "forms"), "延ばした形とレビューの形を含む");
  const temporaryBase = await realpath(tmpdir());
  const roots = {};
  for (const name of ["plain", "product"]) {
    roots[name] = await mkdtemp(join(temporaryBase, `hook-compare-${name}-`));
    t.after(async () => { assert.ok(roots[name].startsWith(`${temporaryBase}${sep}`)); await rm(roots[name], { recursive: true, force: true }); });
    await buildEnvironment(roots[name], name, repository);
  }
  const stale = [], weaker = [];
  const started = performance.now();
  for (const expected of base.cases) {
    const item = cases.get(`${expected.from}:${expected.index}:${expected.padded}`);
    // 元の一覧（deny-inputs.json・hook-compare-forms.json）が変わったら、固定の期待を作り直す（regenerate-hook-compare.mjs）。
    if (!item || hashOf(item.command) !== expected.hash) { stale.push(`${expected.from}:${expected.index}`); continue; }
    const root = roots[item.env];
    const command = item.padded ? PAD(item.shell) + item.command : item.command;
    const decision = await policyDecision(root, payloadOf(item, command, root), { env: envOf(item), deadline: null });
    if (RANK[decision.action] < RANK.deny) weaker.push(`${item.from}:${item.index}${item.padded ? "（延ばした形）" : ""} [${item.shell}${item.env === "product" ? " 案件" : ""}${item.unattended ? ` ${item.unattended}` : ""}] ${decision.action}: ${JSON.stringify(command.length > 160 ? `${command.slice(0, 160)}…（${command.length} 字）` : command)}`);
  }
  t.diagnostic(`比べた件数 ${base.cases.length}（前の hook の集計 ${JSON.stringify(base.tally)}）、${((performance.now() - started) / 1000).toFixed(1)} 秒`);
  assert.deepEqual(stale.slice(0, 10), [], `固定の期待と元の一覧が合わない ${stale.length} 件`);
  assert.deepEqual(weaker.slice(0, 20), [], `前の hook より緩い ${weaker.length} 件`);
});

// 入力の長さの硬い上限: 硬い上限の外は、関門も細かい判定も走らせずに deny。
// 前の hook の deny の入力を硬い上限の外まで延ばしても deny（deny は最も厳しいので前の hook より緩くならない）。前の hook が通した・時間切れにした
// 硬い上限の外の形（echo a…・a| の並び・閉じていない {）が deny になることは tests/hook-gate.test.mjs で hook を起動して確かめる。
test("関門を組み込む前の hook 全体で deny の入力を硬い上限（HARD_LIMIT_CHARS）の外へ延ばしても、今の hook は関門も細かい判定も走らせずに deny", async (t) => {
  const base = JSON.parse(await readFile(join(repository, "tests/fixtures/command-gate/hook-compare-base.json"), "utf8"));
  const cases = new Map((await compareCases()).map(item => [`${item.from}:${item.index}:${item.padded}`, item]));
  const temporaryBase = await realpath(tmpdir());
  const roots = {};
  for (const name of ["plain", "product"]) {
    roots[name] = await mkdtemp(join(temporaryBase, `hook-compare-hard-${name}-`));
    t.after(async () => { assert.ok(roots[name].startsWith(`${temporaryBase}${sep}`)); await rm(roots[name], { recursive: true, force: true }); });
    await buildEnvironment(roots[name], name, repository);
  }
  // 延ばす前置き（cmd は & で区切る）。前置きだけで硬い上限を超える。
  const hardPad = shell => { const unit = shell === "cmd" ? "true & " : "true; "; return unit.repeat(Math.ceil((HARD_LIMIT_CHARS + 1) / unit.length)); };
  const wrong = [];
  let count = 0;
  for (const expected of base.cases.filter(item => !item.padded)) {
    const item = cases.get(`${expected.from}:${expected.index}:false`);
    if (!item) continue;
    const root = roots[item.env];
    const command = hardPad(item.shell) + item.command;
    const decision = await policyDecision(root, payloadOf(item, command, root), { env: envOf(item), deadline: null });
    count += 1;
    if (decision.action !== "deny" || !decision.hardLimit || decision.reason !== hardLimitReason(command.length)) wrong.push(`${item.from}:${item.index} [${item.shell}] ${decision.action} ${decision.hardLimit}`);
  }
  t.diagnostic(`硬い上限の外へ延ばした件数 ${count}`);
  assert.ok(count > 3000, `件数 ${count}`);
  assert.deepEqual(wrong.slice(0, 20), [], `硬い上限の外で deny にならない ${wrong.length} 件`);
});
