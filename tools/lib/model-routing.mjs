// 役割ごとのモデルの選択（駆動役の implementer だけ）と、要求したモデル・実際に動いたモデルの記録。
// このモジュールは起動しない。案件の設定の読み取りと検査、明確なタスクの判定、開始の段と段の上げ方、
// provider の出力からの実際のモデルと費用の読み取り、要求と実際の照合だけを行う。
// 価格やモデルの順位は持たない（段の並びは人が書く）。設定が無ければ、どの task も継承（利用者のモデル）で動く。
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// 起動の旗が受ける effort の値（claude は --effort、copilot は --reasoning-effort）。
export const PROVIDER_EFFORTS = Object.freeze({
  claude: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
  copilot: Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
});
const ROUTED_PROVIDERS = Object.freeze(Object.keys(PROVIDER_EFFORTS));
// モデルは別名か ID の 1 語。cmd.exe の検査（CMD_UNSAFE）にも当たらない文字だけ。
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// 解決後の ID に族の語が含まれるかで照らす別名。
export const MODEL_ALIASES = Object.freeze(["haiku", "sonnet", "opus", "fable"]);
const STEP_KEYS = Object.freeze(["model", "effort"]);

function fail(message) {
  const error = new Error(`product.config.json の models が不正です: ${message}`);
  error.code = "model-routing-invalid";
  return error;
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// effort の値が provider の旗に通るか。
export function validEffort(provider, effort) {
  return (PROVIDER_EFFORTS[provider] ?? []).includes(effort);
}

// 1 つの provider の段の列を検査し、凍結した [{ model, effort }]（無い方は null）で返す。空の列は []（継承）。
export function parseEconomySteps(provider, value) {
  if (value === undefined || value === null) return Object.freeze([]);
  const where = `models.economy.${provider}`;
  if (!Array.isArray(value)) throw fail(`${where} は段の配列（[{ "model": ..., "effort": ... }]）で書いてください。`);
  const steps = value.map((step, index) => {
    const label = `${where}[${index}]`;
    if (!plainObject(step)) throw fail(`${label} は { "model": ..., "effort": ... } の形で書いてください。`);
    for (const key of Object.keys(step)) if (!STEP_KEYS.includes(key)) throw fail(`${label} に未知の欄 ${key}（使える欄: ${STEP_KEYS.join(", ")}）`);
    const model = step.model === undefined ? null : step.model;
    const effort = step.effort === undefined ? null : step.effort;
    if (model === null && effort === null) throw fail(`${label} が空です。model か effort の少なくとも片方を書いてください。`);
    if (model !== null && (typeof model !== "string" || !MODEL_NAME.test(model))) throw fail(`${label}.model はモデルの別名か ID の 1 語で書いてください（指定: ${JSON.stringify(model)}）。`);
    if (effort !== null && !validEffort(provider, effort)) throw fail(`${label}.effort は ${PROVIDER_EFFORTS[provider].join(" / ")} のどれかで書いてください（指定: ${JSON.stringify(effort)}）。`);
    return Object.freeze({ model, effort });
  });
  // 並びの検査: 同じモデルの段は続けて置き、その中で effort が上がっていく形だけを受ける（モデルの格の順はハーネスが知らない）。
  const order = PROVIDER_EFFORTS[provider];
  const closed = new Set();
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const previous = steps[index - 1];
    if (previous && previous.model !== step.model) closed.add(previous.model);
    if (closed.has(step.model)) throw fail(`${where}[${index}] のモデル ${step.model ?? "（継承）"} の段が離れています。同じモデルの段は続けて並べてください。`);
    if (previous && previous.model === step.model) {
      const before = previous.effort === null ? -1 : order.indexOf(previous.effort);
      const now = step.effort === null ? -1 : order.indexOf(step.effort);
      if (now <= before) throw fail(`${where}[${index}] の effort が前の段より上がっていません。同じモデルの段は effort の低い順に並べてください。`);
    }
  }
  return Object.freeze(steps);
}

// 案件の設定（product.config.json の中身）から、provider の段の列を読む。全 provider の欄を検査してから返す。
export function economyStepsFromConfig(config, provider) {
  if (!plainObject(config) || config.models === undefined) return Object.freeze([]);
  const models = config.models;
  if (!plainObject(models)) throw fail("models はオブジェクトで書いてください。");
  for (const key of Object.keys(models)) if (key !== "economy") throw fail(`models に未知の欄 ${key}（使える欄: economy）`);
  if (models.economy === undefined || models.economy === null) return Object.freeze([]);
  if (!plainObject(models.economy)) throw fail("models.economy は provider ごとの段の列のオブジェクトで書いてください。");
  for (const key of Object.keys(models.economy)) if (!ROUTED_PROVIDERS.includes(key)) throw fail(`models.economy に未知の provider ${key}（使える provider: ${ROUTED_PROVIDERS.join(", ")}）`);
  const all = Object.fromEntries(ROUTED_PROVIDERS.map((name) => [name, parseEconomySteps(name, models.economy[name])]));
  return all[provider] ?? Object.freeze([]);
}

// 案件の product.config.json を読む。ファイルが無ければ []（継承）。JSON として読めない時と欄の誤りは例外。
export async function readEconomySteps(root, provider) {
  let text;
  try { text = await readFile(join(root, "product.config.json"), "utf8"); } catch (error) {
    if (error?.code === "ENOENT") return Object.freeze([]);
    throw error;
  }
  let config;
  try { config = JSON.parse(text); } catch (error) { throw fail(`JSON として読めません（${error.message}）`); }
  return economyStepsFromConfig(config, provider);
}

// 明確なタスク: risk が low、触る範囲（touches）が決まっている、統合の契約が無い、審判の契約がある。全部を満たす時だけ。
export function isClearTask(task, { verdictContract = true } = {}) {
  if (!task || task.risk !== "low") return false;
  if (!Array.isArray(task.touches) || !task.touches.some((item) => typeof item === "string" && item.trim())) return false;
  const contract = task.integration_contract;
  if (contract !== undefined && contract !== null && contract !== "" && contract !== "none") return false;
  return verdictContract === true;
}

const INHERIT = Object.freeze({ step: null, model: null, effort: null, fallbackToInherit: false });

/**
 * 1 回の drive の中の段の選び方。steps は parseEconomySteps の列。
 * plan: task の起動ごとに、使う段（1 から）・モデル・effort と継承への戻しを返す。
 *   task の 1 回目（first: drive をまたいで、その task の起動が過去に 1 回も無い）なら、明確なタスクだけ今の開始の段から始める
 *   （段が尽きていれば継承）。2 回目以降は継承で、1 回目を段で起こした task なら fallbackToInherit: true。
 *   前の drive で 1 回目を起こした task は、この drive の中に 1 回目の記録が無いので、priorStep（前の drive の 1 回目の段。継承なら null）で判定する。
 * firstResult: 1 回目の審判の結果を渡す。今の開始の段で始めた task の 1 回目が続けて 2 件落ちたら開始の段を 1 つ上げ、
 *   { from, to }（to が null なら列の次 = 継承）を返す。通れば数えを 0 に戻す。2 回目以降の結果・古い段の結果は数えない。
 *   neutral: true（主モデルが要求と違う・読めない）の結果は、通っても落ちても数えない（数えを 0 に戻さず、失敗にも足さない）。
 * 並行に動く task の結果は、終わった順に数える。
 */
export function createStepRouter(steps = [], { failuresToPromote = 2 } = {}) {
  const list = Array.isArray(steps) ? steps : [];
  let start = 0; // 0 から数えた開始の段。list.length なら継承
  let failures = 0;
  const firstStep = new Map(); // task → 1 回目に使った段（0 から。継承なら null）
  const counted = new Set();
  return {
    get startStep() { return start < list.length ? start + 1 : null; },
    get steps() { return list; },
    plan(task, { first, clear, priorStep = null }) {
      const id = task?.id ?? task;
      if (!list.length) return INHERIT;
      if (first) {
        if (!clear || start >= list.length) { firstStep.set(id, null); return INHERIT; }
        firstStep.set(id, start);
        counted.delete(id);
        const { model, effort } = list[start];
        return Object.freeze({ step: start + 1, model, effort, fallbackToInherit: false });
      }
      const used = firstStep.has(id) ? firstStep.get(id) : (Number.isInteger(priorStep) && priorStep >= 1 ? priorStep - 1 : null);
      return Object.freeze({ ...INHERIT, fallbackToInherit: used !== undefined && used !== null });
    },
    firstResult(task, { failed, neutral = false }) {
      const id = task?.id ?? task;
      const used = firstStep.get(id);
      if (used === undefined || used === null || counted.has(id)) return null;
      counted.add(id);
      if (used !== start || neutral) return null;
      if (!failed) { failures = 0; return null; }
      failures += 1;
      if (failures < failuresToPromote) return null;
      failures = 0;
      const from = start + 1;
      start += 1;
      return Object.freeze({ from, to: start < list.length ? start + 1 : null, failures: failuresToPromote });
    },
  };
}

// ---- 実際のモデルと費用 -------------------------------------------------------------

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function jsonValues(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return [];
  try { return [JSON.parse(trimmed)]; } catch { /* JSONL として読む */ }
  const values = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { values.push(JSON.parse(line)); } catch { /* 読めない行は飛ばす */ }
  }
  return values;
}

// claude の `--output-format json` の結果（1 つの JSON）か stream-json（JSONL）から、modelUsage のモデルと costUSD、init の model を読む。
function claudeModels(stdout) {
  const costByModel = {};
  const names = new Set();
  let initModel = null;
  for (const value of jsonValues(stdout)) {
    if (!plainObject(value)) continue;
    if (value.type === "system" && typeof value.model === "string" && value.model) {
      names.add(value.model);
      initModel ??= value.model;
    }
    if (plainObject(value.modelUsage)) {
      for (const [name, usage] of Object.entries(value.modelUsage)) {
        if (!name) continue;
        names.add(name);
        const cost = finite(usage?.costUSD);
        costByModel[name] = { costUsd: cost };
      }
    }
  }
  // 主モデル: init の model が読めればそれ。無ければ modelUsage のうち費用（costUSD）が最大のモデル。
  // drive の起動は `--output-format json` なので init の行は無く、実際には費用の最大で決まる。
  // モデルが 2 つ以上あり、費用の読めないモデルが 1 つでもあれば決めない（読めないモデルが主かもしれないので、推測で選ばない）。
  const unreadable = names.size > 1 && [...names].some((name) => (costByModel[name]?.costUsd ?? null) === null);
  const primary = initModel ?? (unreadable ? null : largest(names, (name) => costByModel[name]?.costUsd ?? null));
  return { names, costByModel, primary };
}

// 主モデルの選び方。値（費用・credits）が最大のモデルが 1 つに決まればそれ。モデルが 1 つだけならそれ。
// 値が読めない・最大が並ぶ時は null（推測で決めない）。
function largest(names, valueOf) {
  const list = [...names];
  if (list.length === 1) return list[0];
  let best = null;
  let bestValue = null;
  let tied = false;
  for (const name of list) {
    const value = valueOf(name);
    if (value === null) continue;
    if (bestValue === null || value > bestValue) { best = name; bestValue = value; tied = false; }
    else if (value === bestValue) tied = true;
  }
  return tied ? null : best;
}

const COPILOT_MODEL_KEYS = Object.freeze(["model", "modelId", "model_id", "modelName", "model_name"]);
const COPILOT_CREDIT_KEYS = Object.freeze(["aiCredits", "ai_credits", "totalAiCredits", "total_ai_credits", "credits", "aiCreditsUsed"]);
const COPILOT_PREMIUM_KEYS = Object.freeze(["premiumRequests", "premium_requests"]);
const COPILOT_MODEL_MAPS = Object.freeze(["models", "modelUsage", "model_usage", "byModel", "by_model", "usageByModel", "perModel"]);

function firstNumber(object, keys) {
  for (const key of keys) {
    const value = finite(object?.[key]);
    if (value !== null) return value;
  }
  return null;
}

function addCopilot(target, name, source) {
  if (typeof name !== "string" || !MODEL_NAME.test(name)) return;
  const entry = target.costByModel[name] ?? { aiCredits: null };
  const credits = firstNumber(source, COPILOT_CREDIT_KEYS);
  if (credits !== null) entry.aiCredits = (entry.aiCredits ?? 0) + credits;
  // nano AIU は元の単位のまま残す。AI credits への換算は課金の文書で確かめられていないので行わない（aiCredits は埋めない）。
  const nanoAiu = finite(source?.totalNanoAiu);
  if (nanoAiu !== null) entry.nanoAiu = (entry.nanoAiu ?? 0) + nanoAiu;
  const premium = firstNumber(source, COPILOT_PREMIUM_KEYS);
  if (premium !== null) entry.premiumRequests = (entry.premiumRequests ?? 0) + premium;
  target.costByModel[name] = entry;
  target.names.add(name);
}

// copilot の `--usage-output-file` の JSON。
// 実物（Copilot CLI 1.0.121）は最上位の modelMetrics にモデル名を鍵にした表を持ち、その中に totalNanoAiu がある。
// 同じモデルは agentMetrics.<agent>.modelMetrics と providerModelMetrics[].modelId にも出るので、
// 最上位の modelMetrics がある時はそれだけを数える（2 重に数えない）。
// 無い時は、モデル名の欄（model など）を持つ物と、モデル名を鍵にした表（models など）を深さ 6 まで探す。
// 読めなければ何も返さない（推測で埋めない）。
function copilotModels(usage) {
  const target = { names: new Set(), costByModel: {} };
  const values = typeof usage === "string" ? jsonValues(usage) : [usage];
  const metrics = values.filter((value) => plainObject(value) && plainObject(value.modelMetrics));
  if (metrics.length) {
    for (const value of metrics) {
      for (const [name, entry] of Object.entries(value.modelMetrics)) if (plainObject(entry)) addCopilot(target, name, entry);
    }
    target.primary = copilotPrimary(target);
    return target;
  }
  const walk = (value, depth) => {
    if (depth > 6 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
    const named = COPILOT_MODEL_KEYS.map((key) => value[key]).find((item) => typeof item === "string" && item);
    if (named) addCopilot(target, named, value);
    for (const [key, child] of Object.entries(value)) {
      if (COPILOT_MODEL_MAPS.includes(key) && plainObject(child)) {
        for (const [name, entry] of Object.entries(child)) {
          if (plainObject(entry) && !COPILOT_MODEL_KEYS.some((field) => typeof entry[field] === "string")) addCopilot(target, name, entry);
          else walk(entry, depth + 1);
        }
        continue;
      }
      if (child && typeof child === "object") walk(child, depth + 1);
    }
  };
  for (const value of values) walk(value, 0);
  target.primary = copilotPrimary(target);
  return target;
}

// copilot の主モデル: 費用が最大のモデル。nano AIU を持つモデルがあれば nano AIU で、無ければ AI credits で比べる（単位を混ぜない）。
function copilotPrimary(target) {
  const entries = Object.values(target.costByModel);
  const key = entries.some((entry) => entry.nanoAiu !== undefined) ? "nanoAiu" : "aiCredits";
  return largest(target.names, (name) => target.costByModel[name]?.[key] ?? null);
}

/**
 * provider の出力から実際に動いたモデルとモデルごとの費用を読む。
 * claude は stdout（modelUsage・init の model）、copilot は usage（--usage-output-file の中身の文字列か値）。
 * 戻り値 { resolvedModels: [名前...] | null, primaryModel: 名前 | null, costByModel: { 名前: { costUsd } | { aiCredits, nanoAiu?, premiumRequests? } } | null }。
 * primaryModel は主モデル（claude は init の model、無ければ costUSD が最大のモデル。モデルが 2 つ以上で costUSD の読めないものがあれば null。
 * copilot は nano AIU が最大のモデル、nano AIU が無ければ credits が最大のモデル）。決められなければ null。claude は主モデルのほかに補助で別のモデル（haiku など）を使うので、照合は主モデルで行う。
 */
export function modelsUsed(provider, { stdout, usage } = {}) {
  const found = provider === "claude" ? claudeModels(stdout) : provider === "copilot" ? copilotModels(usage ?? null) : { names: new Set(), costByModel: {}, primary: null };
  const resolvedModels = found.names.size ? [...found.names].sort() : null;
  const costByModel = Object.keys(found.costByModel).length ? Object.fromEntries(Object.entries(found.costByModel).sort(([a], [b]) => a.localeCompare(b))) : null;
  return { resolvedModels, primaryModel: resolvedModels ? found.primary ?? null : null, costByModel };
}

/**
 * 要求したモデルと実際の主モデルの照合。
 * inherit: 要求が null（継承）。unknown: 主モデルが読めない（実際が読めない・主が決められない）。
 * match: 主モデルが要求したモデル（別名は解決後の ID に族の語が含まれるか、ID は完全一致）。
 * mismatch: 主モデルが要求と違う（補助のモデルが要求の族でも、主が違えば mismatch）。
 */
export function modelMatch(requestedModel, resolvedModels, primaryModel) {
  if (requestedModel === null || requestedModel === undefined || requestedModel === "") return "inherit";
  if (!Array.isArray(resolvedModels) || !resolvedModels.length) return "unknown";
  if (typeof primaryModel !== "string" || !primaryModel) return "unknown";
  const requested = String(requestedModel).toLowerCase();
  const primary = primaryModel.toLowerCase();
  const hit = MODEL_ALIASES.includes(requested) ? primary.includes(requested) : primary === requested;
  return hit ? "match" : "mismatch";
}
