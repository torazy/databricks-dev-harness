// 役割ごとのモデルの選択（tools/lib/model-routing.mjs）。実モデルは起動しない。provider の出力は作り物。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  createStepRouter, economyStepsFromConfig, isClearTask, modelMatch, modelsUsed, parseEconomySteps, readEconomySteps,
} from "../tools/lib/model-routing.mjs";

const LADDER = [{ model: "haiku", effort: "medium" }, { model: "haiku", effort: "high" }, { model: "sonnet", effort: "medium" }, { model: "sonnet", effort: "high" }];

// ---- 段の列の読み取り ------------------------------------------------------------

test("段の列: 同じモデルの段を effort の低い順に並べ、モデルを替える段を後に置く列を受ける。片方だけの段も受ける", () => {
  assert.deepEqual(parseEconomySteps("claude", LADDER), LADDER);
  assert.ok(Object.isFrozen(parseEconomySteps("claude", LADDER)));
  assert.deepEqual(parseEconomySteps("claude", [{ effort: "medium" }]), [{ model: null, effort: "medium" }]);
  assert.deepEqual(parseEconomySteps("claude", [{ model: "sonnet" }]), [{ model: "sonnet", effort: null }]);
  assert.deepEqual(parseEconomySteps("claude", [{ model: "sonnet" }, { model: "sonnet", effort: "high" }]), [{ model: "sonnet", effort: null }, { model: "sonnet", effort: "high" }]);
  assert.deepEqual(parseEconomySteps("copilot", [{ model: "gpt-5.4-mini", effort: "minimal" }, { model: "gpt-5.4-mini", effort: "low" }]).length, 2);
  assert.deepEqual(parseEconomySteps("claude", []), []);
  assert.deepEqual(parseEconomySteps("claude", undefined), []);
});

test("段の列: effort が下がる・同じ並び、離れた同じモデル、空の段、知らないモデルの形・effort・欄は断る（黙って落とさない）", () => {
  const rejects = (provider, value, pattern) => assert.throws(() => parseEconomySteps(provider, value), (error) => error.code === "model-routing-invalid" && pattern.test(error.message), JSON.stringify(value));
  rejects("claude", [{ model: "haiku", effort: "high" }, { model: "haiku", effort: "medium" }], /effort が前の段より上がっていません/);
  rejects("claude", [{ model: "haiku", effort: "high" }, { model: "haiku", effort: "high" }], /effort が前の段より上がっていません/);
  rejects("claude", [{ model: "haiku", effort: "high" }, { model: "haiku" }], /effort が前の段より上がっていません/);
  rejects("claude", [{ model: "haiku" }, { model: "sonnet" }, { model: "haiku", effort: "high" }], /段が離れています/);
  rejects("claude", [{}], /空です/);
  rejects("claude", [{ model: null, effort: null }], /空です/);
  for (const model of ["claude sonnet", "sonnet&calc", "100%", "", "-x", "a\"b", 5, ["sonnet"]]) rejects("claude", [{ model }], /1 語/);
  rejects("claude", [{ effort: "minimal" }], /effort は low/);
  rejects("copilot", [{ effort: "turbo" }], /effort は none/);
  rejects("claude", [{ model: "haiku", price: 1 }], /未知の欄 price/);
  rejects("claude", { model: "haiku" }, /段の配列/);
  rejects("claude", ["haiku"], /の形で書いて/);
});

test("案件の設定: models.economy.<provider> を読み、無ければ継承（空の列）。models の形の誤りは断る", async (t) => {
  assert.deepEqual(economyStepsFromConfig({}, "claude"), []);
  assert.deepEqual(economyStepsFromConfig({ models: { economy: { claude: LADDER } } }, "claude"), LADDER);
  assert.deepEqual(economyStepsFromConfig({ models: { economy: { claude: LADDER } } }, "copilot"), [], "他の provider の段は使わない");
  assert.deepEqual(economyStepsFromConfig({ models: {} }, "claude"), []);
  for (const [config, pattern] of [
    [{ models: [] }, /オブジェクト/], [{ models: { premium: {} } }, /未知の欄 premium/], [{ models: { economy: { codex: [] } } }, /未知の provider codex/],
    [{ models: { economy: { copilot: [{ effort: "bogus" }] } } }, /effort/], [{ models: { economy: "haiku" } }, /provider ごと/],
  ]) {
    // 使わない provider の欄の誤りも、読む時に断る。
    assert.throws(() => economyStepsFromConfig(config, "claude"), pattern, JSON.stringify(config));
  }
  const root = await mkdtemp(join(await realpath(tmpdir()), "model-routing-"));
  t.after(async () => { assert.ok(root.includes(`${sep}model-routing-`)); await rm(root, { recursive: true, force: true }); });
  assert.deepEqual(await readEconomySteps(root, "claude"), [], "product.config.json が無ければ継承");
  await writeFile(join(root, "product.config.json"), JSON.stringify({ displayName: "x", models: { economy: { claude: [{ model: "haiku" }] } } }));
  assert.deepEqual(await readEconomySteps(root, "claude"), [{ model: "haiku", effort: null }]);
  await writeFile(join(root, "product.config.json"), "{ 壊れた");
  await assert.rejects(readEconomySteps(root, "claude"), /JSON として読めません/);
});

// ---- 明確なタスク ----------------------------------------------------------------

test("明確なタスク: risk が low・touches あり・統合の契約なしの task だけが明確で、どれかが欠ければ継承", () => {
  const clear = { id: "T-1", risk: "low", touches: ["src/a.mjs"], integration_contract: "none" };
  assert.equal(isClearTask(clear), true);
  assert.equal(isClearTask({ ...clear, risk: "medium" }), false, "risk が low でない");
  assert.equal(isClearTask({ ...clear, touches: [] }), false, "touches が空");
  assert.equal(isClearTask({ ...clear, integration_contract: "work/quality/app.integration.json" }), false, "統合の契約がある");
  assert.equal(isClearTask({ ...clear, integration_contract: undefined }), true, "統合の契約の欄が無い旧 task は契約なし");
  assert.equal(isClearTask({ ...clear, touches: undefined }), false);
  assert.equal(isClearTask({ ...clear, touches: [" "] }), false);
  assert.equal(isClearTask(clear, { verdictContract: false }), false, "審判の契約が無ければ明確でない");
});

// ---- 開始の段と段の上げ方 -------------------------------------------------------------

test("段の上げ方: 開始の段で始めた task の 1 回目が続けて 2 件落ちると、次の task から開始の段が 1 つ上がる。1 件落ちて次が通れば上がらない", () => {
  const router = createStepRouter(parseEconomySteps("claude", LADDER));
  assert.equal(router.startStep, 1);
  const first = (id) => router.plan({ id }, { first: true, clear: true });
  assert.deepEqual(first("A"), { step: 1, model: "haiku", effort: "medium", fallbackToInherit: false });
  assert.equal(router.firstResult({ id: "A" }, { failed: true }), null, "1 件目の失敗では上げない");
  assert.deepEqual(first("B"), { step: 1, model: "haiku", effort: "medium", fallbackToInherit: false });
  assert.equal(router.firstResult({ id: "B" }, { failed: false }), null, "通れば数えを 0 に戻す");
  first("C");
  assert.equal(router.firstResult({ id: "C" }, { failed: true }), null);
  assert.equal(router.startStep, 1, "1 件落ちて次が通り、また 1 件落ちただけでは上がらない");
  first("D");
  assert.deepEqual(router.firstResult({ id: "D" }, { failed: true }), { from: 1, to: 2, failures: 2 });
  assert.equal(router.startStep, 2);
  // モデルを替える前に effort が上がる（haiku medium → haiku high）。
  assert.deepEqual(first("E"), { step: 2, model: "haiku", effort: "high", fallbackToInherit: false });
  // 同じ task の結果は 1 回だけ数える。
  assert.equal(router.firstResult({ id: "D" }, { failed: true }), null);
});

test("段の上げ方: task の中の 2 回目は継承（fallbackToInherit）で起こされ、上げる数えに入らない。古い段の結果も数えない", () => {
  const router = createStepRouter(parseEconomySteps("claude", LADDER));
  const plan = (id, first) => router.plan({ id }, { first, clear: true });
  plan("A", true);
  plan("B", true); // 並行で同じ段から始まった
  assert.deepEqual(plan("A", false), { step: null, model: null, effort: null, fallbackToInherit: true }, "2 回目は継承");
  assert.equal(router.firstResult({ id: "A" }, { failed: true }), null);
  plan("C", true);
  assert.equal(router.firstResult({ id: "C" }, { failed: true })?.to, 2, "終わった順で 2 件続けて落ちた");
  // B は段 1 で始めたが、開始の段はもう 2。B の結果は数えない。
  assert.equal(router.firstResult({ id: "B" }, { failed: true }), null);
  assert.equal(router.startStep, 2);
  // 明確でない task は継承で、2 回目も fallbackToInherit にしない（段で起こしていない）。
  assert.deepEqual(router.plan({ id: "X" }, { first: true, clear: false }), { step: null, model: null, effort: null, fallbackToInherit: false });
  assert.deepEqual(router.plan({ id: "X" }, { first: false, clear: false }), { step: null, model: null, effort: null, fallbackToInherit: false });
  assert.equal(router.firstResult({ id: "X" }, { failed: true }), null);
});

test("段の上げ方: 主モデルが要求と違う・読めない 1 回目（neutral）は、通っても数えを 0 に戻さず、落ちても失敗に数えない", () => {
  const router = createStepRouter(parseEconomySteps("claude", LADDER));
  const first = (id) => router.plan({ id }, { first: true, clear: true });
  first("A");
  assert.equal(router.firstResult({ id: "A" }, { failed: true }), null, "1 件目の失敗");
  first("B");
  assert.equal(router.firstResult({ id: "B" }, { failed: false, neutral: true }), null, "mismatch の合格は成功に数えない");
  first("C");
  assert.equal(router.firstResult({ id: "C" }, { failed: true, neutral: true }), null, "mismatch の失敗も数えない");
  assert.equal(router.startStep, 1);
  first("D");
  assert.deepEqual(router.firstResult({ id: "D" }, { failed: true }), { from: 1, to: 2, failures: 2 }, "A と D の失敗が続けての 2 件");
});

test("段の上げ方: 前の drive で 1 回目を段で起こした task は、この drive では継承で fallbackToInherit（priorStep）。上げる数えに入らない", () => {
  const router = createStepRouter(parseEconomySteps("claude", LADDER));
  assert.deepEqual(router.plan({ id: "A" }, { first: false, clear: true, priorStep: 1 }), { step: null, model: null, effort: null, fallbackToInherit: true });
  assert.equal(router.firstResult({ id: "A" }, { failed: true }), null);
  assert.deepEqual(router.plan({ id: "B" }, { first: false, clear: true, priorStep: null }), { step: null, model: null, effort: null, fallbackToInherit: false }, "前の 1 回目が継承なら旗なし");
  assert.deepEqual(router.plan({ id: "C" }, { first: false, clear: true }), { step: null, model: null, effort: null, fallbackToInherit: false });
  assert.equal(router.startStep, 1);
});

test("段の上げ方: 列の最後で続けて落ちたら列の次（継承）になり、段の列が無ければどの task も継承", () => {
  const router = createStepRouter(parseEconomySteps("claude", [{ model: "haiku" }]));
  for (const id of ["A", "B"]) { router.plan({ id }, { first: true, clear: true }); router.firstResult({ id }, { failed: true }); }
  assert.equal(router.startStep, null);
  assert.deepEqual(router.plan({ id: "C" }, { first: true, clear: true }), { step: null, model: null, effort: null, fallbackToInherit: false });
  const none = createStepRouter([]);
  assert.deepEqual(none.plan({ id: "A" }, { first: true, clear: true }), { step: null, model: null, effort: null, fallbackToInherit: false });
  assert.deepEqual(none.plan({ id: "A" }, { first: false, clear: true }), { step: null, model: null, effort: null, fallbackToInherit: false });
});

// ---- 実際のモデルと費用・照合 ---------------------------------------------------------

test("claude の出力: modelUsage のキーと costUSD、init の model を読む。主モデル（費用が最大）が要求した別名の族なら match", () => {
  const stdout = JSON.stringify({ type: "result", total_cost_usd: 0.21, modelUsage: {
    "claude-haiku-5-5": { inputTokens: 10, outputTokens: 5, costUSD: 0.2 }, "claude-haiku-4-5-20251001": { costUSD: 0.01 },
  } });
  const used = modelsUsed("claude", { stdout });
  assert.deepEqual(used.resolvedModels, ["claude-haiku-4-5-20251001", "claude-haiku-5-5"]);
  assert.equal(used.primaryModel, "claude-haiku-5-5", "費用が最大のモデルが主");
  assert.deepEqual(used.costByModel, { "claude-haiku-4-5-20251001": { costUsd: 0.01 }, "claude-haiku-5-5": { costUsd: 0.2 } });
  assert.equal(modelMatch("haiku", used.resolvedModels, used.primaryModel), "match");
  assert.equal(modelMatch("claude-haiku-5-5", used.resolvedModels, used.primaryModel), "match", "完全な ID は一致で照らす");
  assert.equal(modelMatch("claude-haiku-4-5-20251001", used.resolvedModels, used.primaryModel), "mismatch", "補助のモデルの ID は主と違う");
  assert.equal(modelMatch(null, used.resolvedModels, used.primaryModel), "inherit");
  // stream-json（JSONL）の init の model も読み、費用より init の model を主にする。
  const stream = [JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-5-5" }), JSON.stringify({ type: "result", modelUsage: { "claude-sonnet-5-5": { costUSD: 0.3 }, "claude-haiku-5-5": { costUSD: 0.5 } } })].join("\n");
  const streamed = modelsUsed("claude", { stdout: stream });
  assert.deepEqual(streamed.resolvedModels, ["claude-haiku-5-5", "claude-sonnet-5-5"]);
  assert.equal(streamed.primaryModel, "claude-sonnet-5-5", "init の model を優先する");
});

test("補助の haiku が混ざる主 opus の出力は、haiku を要求していても mismatch。主が haiku なら match", () => {
  const opus = modelsUsed("claude", { stdout: JSON.stringify({ modelUsage: { "claude-opus-5-5": { costUSD: 1.2 }, "claude-haiku-4-5-20251001": { costUSD: 0.01 } } }) });
  assert.equal(opus.primaryModel, "claude-opus-5-5");
  assert.equal(modelMatch("haiku", opus.resolvedModels, opus.primaryModel), "mismatch", "補助の haiku で偽の match にしない");
  assert.equal(modelMatch("haiku", ["claude-opus-5-5", "claude-haiku-4-5-20251001"], "claude-opus-5-5"), "mismatch");
  const haiku = modelsUsed("claude", { stdout: JSON.stringify({ modelUsage: { "claude-haiku-4-5-20251001": { costUSD: 0.3 }, "claude-opus-5-5": { costUSD: 0.02 } } }) });
  assert.equal(haiku.primaryModel, "claude-haiku-4-5-20251001");
  assert.equal(modelMatch("haiku", haiku.resolvedModels, haiku.primaryModel), "match");
  // 主が決められない（費用が並ぶ・読めない）時は unknown。主を渡さない時も unknown（実際の一覧のどれかでは照らさない）。
  const tied = modelsUsed("claude", { stdout: JSON.stringify({ modelUsage: { "claude-opus-5-5": { costUSD: 0.1 }, "claude-haiku-5-5": { costUSD: 0.1 } } }) });
  assert.equal(tied.primaryModel, null);
  assert.equal(modelMatch("haiku", tied.resolvedModels, tied.primaryModel), "unknown");
  const noCost = modelsUsed("claude", { stdout: JSON.stringify({ modelUsage: { "claude-opus-5-5": {}, "claude-haiku-5-5": {} } }) });
  assert.equal(noCost.primaryModel, null);
  assert.equal(modelMatch("haiku", ["claude-haiku-5-5"]), "unknown");
  // モデルが 1 つだけなら、費用が読めなくてもそれが主。
  assert.equal(modelsUsed("claude", { stdout: JSON.stringify({ modelUsage: { "claude-haiku-5-5": {} } }) }).primaryModel, "claude-haiku-5-5");
});

test("claude でモデルが 2 つ以上あり、費用（costUSD）の読めないモデルが 1 つでもあれば主モデルは null（読める方を推測で主にしない）", () => {
  const partial = modelsUsed("claude", { stdout: JSON.stringify({ modelUsage: { "claude-opus-5-5": { inputTokens: 900 }, "claude-haiku-5-5": { costUSD: 0.01 } } }) });
  assert.deepEqual(partial.resolvedModels, ["claude-haiku-5-5", "claude-opus-5-5"]);
  assert.equal(partial.primaryModel, null, "費用の読めない opus が主かもしれない");
  assert.deepEqual(partial.costByModel, { "claude-haiku-5-5": { costUsd: 0.01 }, "claude-opus-5-5": { costUsd: null } });
  assert.equal(modelMatch("haiku", partial.resolvedModels, partial.primaryModel), "unknown");
  const three = modelsUsed("claude", { stdout: JSON.stringify({ modelUsage: { "claude-opus-5-5": { costUSD: 1.2 }, "claude-haiku-5-5": { costUSD: 0.01 }, "claude-sonnet-5-5": { costUSD: "0.5" } } }) });
  assert.equal(three.primaryModel, null, "数でない costUSD も読めないものとして扱う");
});

test("要求と違うモデルで動いた時は mismatch（補助のモデルだけが合っても主の族が違えば mismatch）", () => {
  const stdout = JSON.stringify({ modelUsage: { "claude-opus-5-5": { costUSD: 1.2 }, "claude-haiku-5-5": { costUSD: 0.01 } } });
  const used = modelsUsed("claude", { stdout });
  assert.equal(modelMatch("sonnet", used.resolvedModels, used.primaryModel), "mismatch");
  assert.equal(modelMatch("claude-sonnet-5-5", used.resolvedModels, used.primaryModel), "mismatch");
  assert.equal(modelMatch("haiku", used.resolvedModels, used.primaryModel), "mismatch");
  assert.equal(modelMatch("claude-haiku", used.resolvedModels, used.primaryModel), "mismatch", "別名でない語は完全一致で照らす");
});

test("copilot の usage の JSON: モデル名と AI credits をモデルごとに読む（形を確かめていないので、モデルの欄と、モデル名を鍵にした表の両方を探す）", () => {
  const listed = JSON.stringify({ agents: [
    { agent: "main", model: "gpt-5.4-mini", aiCredits: 12.5, premiumRequests: 1 },
    { agent: "explore", usage: [{ modelId: "claude-haiku-5-5", credits: 2 }] },
  ] });
  const used = modelsUsed("copilot", { usage: listed });
  assert.deepEqual(used.resolvedModels, ["claude-haiku-5-5", "gpt-5.4-mini"]);
  assert.deepEqual(used.costByModel, { "claude-haiku-5-5": { aiCredits: 2 }, "gpt-5.4-mini": { aiCredits: 12.5, premiumRequests: 1 } });
  assert.equal(used.primaryModel, "gpt-5.4-mini", "credits が最大のモデルが主");
  assert.equal(modelMatch("gpt-5.4-mini", used.resolvedModels, used.primaryModel), "match");
  assert.equal(modelMatch("claude-haiku-5-5", used.resolvedModels, used.primaryModel), "mismatch", "補助で動いたモデルでは match にしない");
  const keyed = modelsUsed("copilot", { usage: { totals: { aiCredits: 9 }, models: { "gpt-5.4": { aiCredits: 7 }, "claude-sonnet-5-5": { ai_credits: 2 } } } });
  assert.deepEqual(keyed.resolvedModels, ["claude-sonnet-5-5", "gpt-5.4"]);
  assert.equal(keyed.primaryModel, "gpt-5.4");
  assert.equal(keyed.costByModel["gpt-5.4"].aiCredits, 7);
  // credits が無いモデルは null（0 で埋めない）。
  assert.deepEqual(modelsUsed("copilot", { usage: { model: "gpt-5.4" } }).costByModel, { "gpt-5.4": { aiCredits: null } });
});

// Copilot CLI 1.0.121 の `--usage-output-file` の実物の形を縮め、モデルを 2 つにしたもの。
function copilotUsageFixture() {
  const metric = (count, nanoAiu, inputTokens) => ({
    requests: { count, cost: 1 }, usage: { inputTokens, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    totalNanoAiu: nanoAiu, aiCreditsStatus: "complete", tokenDetails: { input: { tokenCount: inputTokens }, output: { tokenCount: 100 } },
  });
  return {
    totalPremiumRequestCost: 1, totalUserRequests: 1, totalNanoAiu: 1824472000, aiCreditsStatus: "complete",
    tokenDetails: { input: { tokenCount: 110000 }, output: { tokenCount: 200 } },
    modelMetrics: { "mai-code-2-flash": metric(13, 1724472000, 109640), "gpt-5.4-mini": metric(2, 100000000, 400) },
    agentMetrics: {
      main: { totalNanoAiu: 1724472000, modelMetrics: { "mai-code-2-flash": metric(13, 1724472000, 109640) } },
      explore: { totalNanoAiu: 100000000, modelMetrics: { "gpt-5.4-mini": metric(2, 100000000, 400) } },
    },
    providerModelMetrics: [
      { provider: { id: "copilot", label: "GitHub Copilot", kind: "copilot" }, modelId: "mai-code-2-flash", metrics: metric(13, 1724472000, 109640), modelDisplayName: "MAI Code 2 Flash" },
      { provider: { id: "copilot", label: "GitHub Copilot", kind: "copilot" }, modelId: "gpt-5.4-mini", metrics: metric(2, 100000000, 400), modelDisplayName: "GPT-5.4 mini" },
    ],
    currentModel: "mai-code-2-flash",
  };
}

test("copilot の usage の実物の形: 最上位の modelMetrics の totalNanoAiu を元の単位のまま読み、費用が最大のモデルを主にする", () => {
  const usage = copilotUsageFixture();
  for (const input of [usage, JSON.stringify(usage, null, 2)]) {
    const used = modelsUsed("copilot", { usage: input });
    assert.deepEqual(used.resolvedModels, ["gpt-5.4-mini", "mai-code-2-flash"]);
    // agentMetrics と providerModelMetrics に同じモデルが出ても足さない（2 重に数えない）。aiCredits は換算を確かめていないので null のまま。
    assert.deepEqual(used.costByModel, { "gpt-5.4-mini": { aiCredits: null, nanoAiu: 100000000 }, "mai-code-2-flash": { aiCredits: null, nanoAiu: 1724472000 } });
    assert.equal(used.primaryModel, "mai-code-2-flash", "nano AIU が最大のモデルが主");
    assert.equal(modelMatch("mai-code-2-flash", used.resolvedModels, used.primaryModel), "match");
    assert.equal(modelMatch("gpt-5.4-mini", used.resolvedModels, used.primaryModel), "mismatch", "費用の小さい補助のモデルでは match にしない");
  }
  // 費用の大小が入れ替われば主も入れ替わる（表の並びや currentModel では決めない）。
  const swapped = copilotUsageFixture();
  swapped.modelMetrics["gpt-5.4-mini"].totalNanoAiu = 1900000000;
  assert.equal(modelsUsed("copilot", { usage: swapped }).primaryModel, "gpt-5.4-mini");
  // 費用が並べば主は決めない。
  const tied = copilotUsageFixture();
  tied.modelMetrics["gpt-5.4-mini"].totalNanoAiu = 1724472000;
  assert.equal(modelsUsed("copilot", { usage: tied }).primaryModel, null);
  // モデルが 1 つだけの実物どおりの形。
  const single = copilotUsageFixture();
  delete single.modelMetrics["gpt-5.4-mini"];
  const one = modelsUsed("copilot", { usage: single });
  assert.deepEqual(one.resolvedModels, ["mai-code-2-flash"]);
  assert.deepEqual(one.costByModel, { "mai-code-2-flash": { aiCredits: null, nanoAiu: 1724472000 } }, "agentMetrics・providerModelMetrics の別のモデルは数えない");
  assert.equal(one.primaryModel, "mai-code-2-flash");
});

test("実際のモデルが読めない出力は resolvedModels と costByModel が null、照合は unknown（推測で埋めない）", () => {
  for (const [provider, input] of [
    ["claude", { stdout: JSON.stringify({ type: "result", total_cost_usd: 0.1 }) }], ["claude", { stdout: "" }], ["claude", { stdout: "平文のエラー" }],
    ["copilot", { usage: null }], ["copilot", { usage: "読めない" }], ["copilot", { usage: { totals: { aiCredits: 3 } } }],
  ]) {
    const used = modelsUsed(provider, input);
    assert.equal(used.resolvedModels, null, `${provider} ${JSON.stringify(input)}`);
    assert.equal(used.primaryModel, null);
    assert.equal(used.costByModel, null);
    assert.equal(modelMatch("haiku", used.resolvedModels, used.primaryModel), "unknown");
    assert.equal(modelMatch(null, used.resolvedModels, used.primaryModel), "inherit");
  }
});
