import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import process from "node:process";
import {
  cleanInline,
  commandResult,
  compactTimestamp,
  exists,
  optionList,
  pathInside,
  readJson,
  repoRelative,
  sha256,
  timestamp,
  writeJson,
  parseFrontmatter,
  withFileLock,
  SESSION_ID,
} from "./shared.mjs";
import { verdictFile } from "./verdict.mjs";
import { policyHash } from "./policy.mjs";
import { fileHash, validateReceipt } from "./evidence.mjs";
import { linkedRequirementDocuments } from "./requirement-acceptance.mjs";
import { validateUiApproval } from "./ui-contract.mjs";
import { loopSessionPath, readLoopSession } from './session-loop.mjs';
import { commandResultAsync } from './command-async.mjs';
import { captureLoopIsolation, verifyLoopIsolation } from './loop-isolation.mjs';
import { captureLoopBudget, verifyLoopBudget, reserveLoopBudget, assertCopilotAiCredits, DEFAULT_COPILOT_AI_CREDITS } from './loop-budget.mjs';
import { addCopilotPromptModeHooks } from './provider-launch.mjs';

export { policyHash } from "./policy.mjs";

const TERMINAL = new Set(["achieved", "blocked", "budget_exhausted", "failed", "cancelled"]);

async function sessionPath(root, id) {
  return loopSessionPath(root, id);
}

async function currentGitIsolation(root, allowUnsafe = false, run = commandResult) {
  const inside = run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root });
  const head = run("git", ["rev-parse", "--verify", "HEAD"], { cwd: root });
  const branchResult = run("git", ["branch", "--show-current"], { cwd: root });
  const branch = cleanInline(branchResult.stdout);
  const status = run("git", ["status", "--porcelain"], { cwd: root });
  const verified = inside.ok && head.ok && branch && !["main", "master"].includes(branch.toLowerCase());
  if (!verified && !allowUnsafe) {
    throw new Error("Autonomous loops require a committed, non-main Git worktree. Use a feature worktree first.");
  }
  return {
    verified,
    branch: branch || null,
    head: head.ok ? cleanInline(head.stdout) : null,
    initialDirtyFiles: status.ok ? status.stdout.trim().split(/\r?\n/).filter(Boolean).length : null,
    unsafeTestOverride: !verified && allowUnsafe,
  };
}

async function resolveLoop(root, id) {
  const cleaned = cleanInline(id);
  if (!cleaned) throw new Error("Specify --id.");
  const directory = join(root, "work", "loops");
  if (!(await exists(directory))) throw new Error(`Loop not found: ${cleaned}`);
  const matches = (await readdir(directory)).filter((name) => name.endsWith(".json") && (name === `${cleaned}.json` || name.startsWith(cleaned)));
  if (matches.length !== 1) throw new Error(matches.length ? `Loop id is ambiguous: ${cleaned}` : `Loop not found: ${cleaned}`);
  const path = join(directory, matches[0]);
  return { path, state: await readJson(path) };
}

async function withLockedLoop(root, id, action, lockSession = true) {
  const { path } = await resolveLoop(root, id);
  return withFileLock(path, async () => {
    const record = { path, state: await readJson(path) };
    if (!lockSession) return action(record);
    return withFileLock(await sessionPath(root, record.state.sessionId), () => action(record));
  });
}

function budgetState(state) {
  const elapsedMs = Date.now() - Date.parse(state.createdAt);
  if (state.iterations.length >= state.budgets.maxIterations) return { exhausted: true, reason: "iteration budget exhausted" };
  if (elapsedMs >= state.budgets.maxWallMinutes * 60_000) return { exhausted: true, reason: "wall-clock budget exhausted" };
  return { exhausted: false, elapsedMs };
}

function nextPrompt(state) {
  return [
    `Continue bounded loop ${state.id} for durable session ${state.sessionId}.`,
    "Read AGENTS.md, the full orchestrate-work skill, the session, linked requirement/design/plan, and prior evidence.",
    "Perform exactly one smallest complete vertical slice. Do not change acceptance criteria, budgets, policy, or verifier to make work pass.",
    "Stop at any human gate. Run deterministic checks and checkpoint decisions, evidence, next action, and blockers.",
    "Never deploy to production or perform destructive/permission-changing operations.",
    `Current phase: ${state.phase}. Iterations already recorded: ${state.iterations.length}/${state.budgets.maxIterations}.`,
  ].join("\n");
}

function providerInvocation(state, prompt) {
  if (state.provider === "claude") {
    const args = [
      "-p", prompt,
      "--permission-mode", "auto",
      "--output-format", "json",
      "--no-session-persistence",
      "--name", `harness-${state.id}`,
    ];
    if (state.budgets.maxUsd != null) args.push("--max-budget-usd", String(state.budgets.maxUsd));
    return { command: "claude", args };
  }
  if (state.provider === "copilot") {
    const args = [
      "-p", prompt,
      "--autopilot",
      `--max-autopilot-continues=${Math.min(8, state.budgets.maxIterations)}`,
      `--max-ai-credits=${state.budgets.maxAiCredits ?? DEFAULT_COPILOT_AI_CREDITS}`,
      "--sandbox",
      "--no-ask-user",
      // --no-remote は copilot 1.0.105 で削除済み（"--no-remote was removed."）。--no-remote-export は通る。
      "--no-remote-export",
      "--allow-all-tools",
      "--output-format=json",
      `--name=harness-${state.id}`,
    ];
    return { command: "copilot", args };
  }
  throw new Error("Manual loops do not have an executable provider adapter.");
}

const DEFAULT_CHECKS = Object.freeze([["npm", "run", "harness:check"], ["npm", "run", "test:harness"]]);

// loop の検査の出どころ: config の loop.checks が最優先、無ければ審判（work/verdict/<S>.json）のある session は
// `verdict run`（pass 0 / fail 1 / stale 2 なので終了コード 0 の判定にそのまま乗る）、どちらも無ければ従来の既定。
async function loopChecks(root, config, sessionId) {
  if (config.loop.checks) return { checks: config.loop.checks, checksSource: "config" };
  if (SESSION_ID.test(sessionId) && (await exists(pathInside(root, verdictFile(sessionId), "verdict")))) {
    return { checks: [["node", "tools/harness.mjs", "verdict", "run", "--session", sessionId]], checksSource: "verdict" };
  }
  return { checks: DEFAULT_CHECKS.map((check) => [...check]), checksSource: "default" };
}

export async function initLoop(root, options, dependencies = {}) {
  return withFileLock(await sessionPath(root, cleanInline(options.session)), () => initLoopLocked(root, options, dependencies));
}

async function initLoopLocked(root, options, dependencies = {}) {
  const sessionId = cleanInline(options.session);
  if (!sessionId) throw new Error("loop init requires --session.");
  const session = await sessionPath(root, sessionId);
  await readLoopSession(root, sessionId, { allowPending: true });
  const sessionText = await readFile(session, "utf8");
  if (!/^status:\s*active\s*$/m.test(sessionText)) throw new Error("Loop session must be active.");
  const config = await readJson(join(root, "harness.config.json"));
  const provider = cleanInline(options.provider, "manual");
  const verifierProvider = cleanInline(options.verifier_provider, provider === "claude" ? "copilot" : provider === "copilot" ? "claude" : "manual");
  if (!["claude", "copilot", "manual"].includes(provider) || !["claude", "copilot", "manual"].includes(verifierProvider)) {
    throw new Error("--provider and --verifier-provider must be claude, copilot, or manual.");
  }
  if (provider !== "manual" && provider === verifierProvider) throw new Error("Implementer and verifier providers must differ for executable loops.");
  const isolation = await currentGitIsolation(root, provider === "manual" || Boolean(options.allow_unsafe_test), dependencies.run);
  const id = `${compactTimestamp()}-${provider}`;
  const now = timestamp();
  const state = {
    schemaVersion: 1,
    id,
    sessionId: basename(session, ".md"),
    status: "active",
    phase: cleanInline(options.phase, "implement"),
    provider,
    verifierProvider,
    autoContinue: Boolean(options.auto_continue),
    isolationEvidence: cleanInline(options.isolation_evidence) || null,
    gate: null,
    budgets: {
      maxIterations: Number(options.max_iterations ?? config.loop.maxIterations),
      maxWallMinutes: Number(options.max_wall_minutes ?? config.loop.maxWallMinutes),
      maxProcessMinutes: Number(options.max_process_minutes ?? config.loop.maxProcessMinutes ?? 30),
      maxUsd: options.max_usd === undefined ? null : Number(options.max_usd),
      maxAiCredits: options.max_ai_credits === undefined ? null : Number(options.max_ai_credits),
    },
    isolation,
    policyHash: await policyHash(root),
    ...(await loopChecks(root, config, basename(session, ".md"))),
    iterations: [],
    createdAt: now,
    updatedAt: now,
  };
  for (const [key, value] of Object.entries(state.budgets)) {
    if (value !== null && (!Number.isFinite(value) || value <= 0)) throw new Error(`Invalid loop budget: ${key}`);
  }
  // Copilot CLI の最小値（30）未満は起動しても終了 126 になるので、入口で止める。claude・manual はこの値を使わないので見ない。
  if (state.provider === "copilot" && state.budgets.maxAiCredits !== null) assertCopilotAiCredits(state.budgets.maxAiCredits);
  if (!Number.isInteger(state.budgets.maxIterations) || state.budgets.maxIterations > 32 || state.budgets.maxWallMinutes > 1440 || state.budgets.maxProcessMinutes > 240) throw new Error("Loop budgets exceed supported limits (32 iterations, 1440 wall minutes, 240 process minutes).");
  const sessionFields = parseFrontmatter(sessionText);
  const canonicalUiApproval = `work/approvals/${state.sessionId}/ui-mock.json`;
  if (await exists(pathInside(root, canonicalUiApproval))) {
    state.uiApproval = { path: canonicalUiApproval, sha256: await fileHash(root, canonicalUiApproval) };
    await assertUiApproval(root, state);
  } else if (sessionFields.gate === 'ui-mock' && sessionFields.gate_status === 'approved') {
    throw new Error('UI contract: approved session lacks a current UI receipt; review and approve again.');
  }
  if (sessionFields.gate_status === "pending") state.gate = { id: sessionFields.gate || "product-intent", status: "pending", evidence: null };
  if (sessionFields.requirement && sessionFields.requirement !== "unassigned") {
    const requirement = pathInside(root, sessionFields.requirement);
    const requirementBytes = await readFile(requirement);
    state.requirement = { path: sessionFields.requirement, sha256: sha256(requirementBytes) };
    // 形 3 のまとまりの文書に結ぶ要求の文書（受入条件を持つ）も固定する。結ぶ文書が無い要件では欄を足さない（前の記録と同じ形）。
    const documents = await requirementDocumentHashes(root, sessionFields.requirement, requirementBytes.toString("utf8"));
    if (Object.keys(documents).length) state.requirement.documents = documents;
  }
  if (state.isolationEvidence) {
    if (provider === 'manual') throw new Error('Isolation: manual loops cannot declare headless isolation.');
    state.isolationBinding = await captureLoopIsolation(root, state);
  }
  const budgetBinding = await captureLoopBudget(root, state);
  if (budgetBinding) state.budgetBinding = budgetBinding;
  const path = join(root, "work", "loops", `${id}.json`);
  await withFileLock(path, async () => {
    if (await exists(path)) throw new Error("Loop identity already exists; retry initialization instead of overwriting a record.");
    await writeJson(path, state);
  });
  console.log(repoRelative(root, path));
  return state;
}

export async function showLoop(root, options) {
  const { state } = await resolveLoop(root, options.id);
  console.log(JSON.stringify({ ...state, budget: budgetState(state), nextPrompt: TERMINAL.has(state.status) ? null : nextPrompt(state) }, null, 2));
  return state;
}

export async function setLoopGate(root, options) {
  return withLockedLoop(root, options.id, (record) => setLoopGateLocked(root, options, record));
}

async function setLoopGateLocked(root, options, { path, state }) {
  if (TERMINAL.has(state.status)) throw new Error(`Loop is terminal: ${state.status}`);
  await assertSession(root, path, state, true);
  const gate = cleanInline(options.gate);
  if (!gate) throw new Error("loop gate requires --gate.");
  state.gate = { id: gate, status: "pending", evidence: null };
  state.updatedAt = timestamp();
  await writeJson(path, state);
  console.log(JSON.stringify(state.gate, null, 2));
  return state;
}

export async function recordLoop(root, options) {
  return withLockedLoop(root, options.id, (record) => recordLoopLocked(root, options, record));
}

async function recordLoopLocked(root, options, { path, state }) {
  const outcome = cleanInline(options.outcome, "progress");
  if (TERMINAL.has(state.status)) throw new Error(`Loop is terminal: ${state.status}`);
  if (!["progress", "needs-human", "failed", "achieved"].includes(outcome)) throw new Error("Unknown iteration outcome.");
  await assertSession(root, path, state, outcome !== 'achieved');
  await assertPolicy(root, path, state);
  if (!state.iterations.length) throw new Error("No started iteration exists to record.");
  const iteration = state.iterations.at(-1);
  if (iteration.finishedAt) throw new Error("The latest iteration is already recorded.");
  const finishedAt = timestamp();
  iteration.summary = cleanInline(options.summary, "No summary supplied.");
  iteration.evidence = optionList(options.evidence);
  state.updatedAt = finishedAt;
  if (outcome === "needs-human") {
    const gate = cleanInline(options.gate);
    if (!gate) throw new Error("--gate is required for needs-human.");
    state.gate = { id: gate, status: "pending", evidence: null };
    state.phase = "mock";
  } else if (outcome === "failed") state.status = "failed";
  else if (outcome === "achieved") {
    await assertUiApproval(root, state);
    if (state.gate?.status === "pending") throw new Error(`Human gate is pending: ${state.gate.id}`);
    const verifierEvidence = cleanInline(options.verifier_evidence);
    if (!iteration.evidence.length || !verifierEvidence) {
      throw new Error("Achieved requires --evidence and --verifier-evidence.");
    }
    for (const evidence of [...iteration.evidence, verifierEvidence]) {
      const evidencePath = pathInside(root, evidence, "loop evidence");
      if (!(await exists(evidencePath))) throw new Error(`Evidence does not exist: ${evidence}`);
      await fileHash(root, evidence);
    }
    if (!iteration.checks?.length || iteration.checks.some((item) => item.status !== "pass")) {
      throw new Error("Achieved requires deterministic checks from loop run to pass.");
    }
    if (!state.requirement?.path) throw new Error("Loop completion requires a linked accepted requirement.");
    const receipt = await validateReceipt(root, verifierEvidence, {
      sessionId: state.sessionId, requirement: state.requirement.path, implementer: state.provider,
    });
    if (receipt.provider !== state.verifierProvider || (state.provider !== "manual" && receipt.provider === state.provider)) throw new Error("Verifier provider does not match the independent verifier contract.");
    iteration.verifierEvidence = verifierEvidence;
    await assertIsolation(root, path, state);
    await assertBudget(root, path, state);
    state.status = "achieved";
    state.phase = "done";
  }
  iteration.finishedAt = finishedAt;
  iteration.outcome = outcome;
  const budget = budgetState(state);
  if (!TERMINAL.has(state.status) && budget.exhausted) {
    state.status = "budget_exhausted";
    state.terminalReason = budget.reason;
  }
  await writeJson(path, state);
  console.log(JSON.stringify({ id: state.id, status: state.status, iteration: iteration.number }, null, 2));
  return state;
}

export async function runLoopIteration(root, options, dependencies = {}) {
  // Hold the record lock throughout provider/check execution. A second runner,
  // recorder, or stop request must fail visibly instead of overwriting this run.
  return withLockedLoop(root, options.id, (record) => runLoopIterationLocked(root, options, dependencies, record), false);
}

async function runLoopIterationLocked(root, options, dependencies, { path, state }) {
  if (TERMINAL.has(state.status)) throw new Error(`Loop is terminal: ${state.status}`);
  await assertSession(root, path, state);
  if (state.gate?.status === "pending") throw new Error(`Human gate is pending: ${state.gate.id}`);
  if (state.iterations.at(-1) && !state.iterations.at(-1).finishedAt) throw new Error("The previous iteration is unfinished. Record its outcome or cancel the loop; do not silently rerun it.");
  const budget = budgetState(state);
  if (budget.exhausted) {
    state.status = "budget_exhausted";
    state.terminalReason = budget.reason;
    state.updatedAt = timestamp();
    await writeJson(path, state);
    throw new Error(budget.reason);
  }
  await assertPolicy(root, path, state);
  if (!state.isolation.verified && !state.isolation.unsafeTestOverride) throw new Error("Loop isolation is not verified.");
  await assertUiApproval(root, state);
  const prompt = nextPrompt(state);
  const invocation = state.provider === "manual" ? { command: null, args: [] } : providerInvocation(state, prompt);
  if (!options.execute) {
    console.log(JSON.stringify({ dryRun: true, id: state.id, invocation: { command: invocation.command, args: invocation.args }, prompt }, null, 2));
    return state;
  }
  const isolationOptions = {
    required: state.provider !== 'manual' && !dependencies.run,
    branchProbe: dependencies.run ? dependencies.git ?? null : currentBranch,
  };
  await assertIsolation(root, path, state, isolationOptions);
  const budgetOptions = { required: state.provider !== 'manual' && !dependencies.run };
  await assertBudget(root, path, state, budgetOptions);
  if (state.provider !== "manual" && !dependencies.run) {
    if (!state.isolation.verified) throw new Error("Test-only isolation overrides cannot execute real providers.");
    const current = await currentGitIsolation(root);
    if (current.branch !== state.isolation.branch) throw new Error("Git branch changed after loop initialization.");
  }

  const number = state.iterations.length + 1;
  const iteration = { number, provider: state.provider, startedAt: timestamp(), finishedAt: null, checks: [] };
  const run = dependencies.run ?? commandResultAsync;
  const childEnv = { ...process.env, HARNESS_LOOP_ID: state.id, HARNESS_SESSION_ID: state.sessionId };
  // copilot の `-p` は GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true が無いと案件の hook を動かさない。claude には足さない。
  if (state.provider === "copilot") addCopilotPromptModeHooks(childEnv);
  const started = await withFileLock(await sessionPath(root, state.sessionId), async () => {
    await assertSession(root, path, state);
    await assertUiApproval(root, state);
    state.iterations.push(iteration);
    state.updatedAt = iteration.startedAt;
    await writeJson(path, state);
    const timeout = await executionTimeout(root, path, state, isolationOptions);
    try {
      const reservation = await reserveLoopBudget(root, state, number, budgetOptions);
      if (reservation) { iteration.budgetReservation = reservation; await writeJson(path, state); }
    } catch (error) { await blockBudget(path, state, error); }
    await assertBudget(root, path, state, budgetOptions);
    // Recheck isolation after budget I/O; use the remaining deadline at dispatch.
    const dispatchTimeout = await executionTimeout(root, path, state, isolationOptions);
    // Start inside the boundary; await outside it so checkpoint/close can proceed.
    return observeInvocation(state.provider === 'manual' ? { ok: true, status: 0, stdout: 'manual work checked', stderr: '' } : run(invocation.command, invocation.args, {
      cwd: root, timeout: Math.min(timeout, dispatchTimeout),
      env: childEnv,
    }));
  });
  const providerResult = await started.result;
  await assertPolicy(root, path, state);
  iteration.providerExit = providerResult.status;
  await assertSession(root, path, state);
  await assertUiApproval(root, state);
  iteration.providerOutputSha256 = sha256(`${providerResult.stdout}\n${providerResult.stderr}`);
  iteration.providerOutputBytes = Buffer.byteLength(`${providerResult.stdout}\n${providerResult.stderr}`);
  await assertIsolation(root, path, state, isolationOptions);
  await assertBudget(root, path, state, budgetOptions);
  if (!providerResult.ok) {
    iteration.finishedAt = timestamp();
    iteration.outcome = "failed";
    iteration.failure = `exit ${providerResult.status ?? "unavailable"}; output hash retained, raw credential-bearing output omitted`;
    state.status = "failed";
    state.updatedAt = iteration.finishedAt;
    await writeJson(path, state);
    throw new Error(`Provider iteration failed: ${iteration.failure}`);
  }

  for (const check of state.checks) {
    if (!Array.isArray(check) || check.length < 1) throw new Error("Loop checks must be argv arrays.");
    if (Date.now() - Date.parse(state.createdAt) >= state.budgets.maxWallMinutes * 60_000) {
      state.status = "budget_exhausted"; state.terminalReason = "wall-clock budget exhausted";
      iteration.finishedAt = timestamp(); iteration.outcome = "budget_exhausted";
      await writeJson(path, state); throw new Error(state.terminalReason);
    }
    const startedCheck = await withFileLock(await sessionPath(root, state.sessionId), async () => {
      await assertSession(root, path, state);
      await assertBudget(root, path, state, budgetOptions);
      const timeout = await executionTimeout(root, path, state, isolationOptions);
      return observeInvocation(run(check[0], check.slice(1), { cwd: root, timeout }));
    });
    const result = await startedCheck.result;
    iteration.checks.push({ command: check, status: result.ok ? "pass" : "fail", outputSha256: sha256(`${result.stdout}\n${result.stderr}`) });
    await assertSession(root, path, state);
    await assertPolicy(root, path, state);
    await assertUiApproval(root, state);
    await assertIsolation(root, path, state, isolationOptions);
    await assertBudget(root, path, state, budgetOptions);
  }
  iteration.agentOutputRecorded = false;
  state.phase = iteration.checks.every((item) => item.status === "pass") ? "verify" : "implement";
  state.updatedAt = timestamp();
  await writeJson(path, state);
  console.log(JSON.stringify({ id: state.id, iteration: number, phase: state.phase, checks: iteration.checks }, null, 2));
  return state;
}

function observeInvocation(value) {
  const result = Promise.resolve(value);
  // Attach immediately: releasing the file lock awaits I/O before our caller awaits.
  result.catch(() => {});
  return { result };
}

function remainingTimeout(state, expiresAt = null) {
  const wall = state.budgets.maxWallMinutes * 60_000 - (Date.now() - Date.parse(state.createdAt));
  const isolation = expiresAt === null ? Infinity : expiresAt - Date.now();
  if (isolation < 1) throw new Error('Isolation: expired before process dispatch.');
  return Math.max(1, Math.floor(Math.min(wall, state.budgets.maxProcessMinutes * 60_000, isolation)));
}

function currentBranch(root) {
  const result = commandResult('git', ['branch', '--show-current'], { cwd: root });
  if (!result.ok) throw new Error('Isolation: current branch unavailable.');
  return cleanInline(result.stdout);
}
async function blockBudget(path, state, error) {
  state.status = 'blocked';
  state.terminalReason = 'Budget: shared reservation unavailable, exhausted, changed or invalid. Preserve the ledger and inspect the approved budget; do not reset it or retry blindly.';
  state.updatedAt = timestamp();
  await writeJson(path, state);
  throw new Error(state.terminalReason, { cause: error });
}
async function assertBudget(root, path, state, options = {}) {
  try { await verifyLoopBudget(root, state, options); }
  catch (error) { await blockBudget(path, state, error); }
}
async function blockIsolation(path, state) {
  state.status = 'blocked';
  state.terminalReason = 'Isolation: evidence is missing, changed, expired, mismatched or unreadable. Recheck the environment and create a new loop; do not rewrite prior evidence.';
  state.updatedAt = timestamp();
  await writeJson(path, state);
  throw new Error(state.terminalReason);
}
async function executionTimeout(root, path, state, options) {
  const expiresAt = await assertIsolation(root, path, state, options);
  try { return remainingTimeout(state, expiresAt); }
  catch { return blockIsolation(path, state); }
}
async function assertIsolation(root, path, state, { required = false, branchProbe = currentBranch } = {}) {
  if (!required && !state.isolationEvidence && !state.isolationBinding) return null;
  try {
    if (!state.isolationEvidence || !state.isolationBinding) throw new Error('Isolation: bound evidence required; review the environment and initialize a new loop.');
    const expiresAt = await verifyLoopIsolation(root, state);
    if (branchProbe && await branchProbe(root) !== state.isolation.branch) throw new Error('Isolation: current branch changed.');
    if (Date.now() >= expiresAt) throw new Error('Isolation: expired at execution boundary.');
    return expiresAt;
  } catch {
    return blockIsolation(path, state);
  }
}

// まとまりの文書（text はその文）に今結ぶ要求の文書の { パス: sha256 }（パスの順）。まとまりの文書でなければ空。
async function requirementDocumentHashes(root, requirementPath, text) {
  const hashes = {};
  for (const document of await linkedRequirementDocuments(root, requirementPath, { text })) hashes[document] = sha256(await readFile(pathInside(root, document)));
  return hashes;
}

async function assertPolicy(root, path, state) {
  let changed = state.policyHash !== await policyHash(root);
  if (!changed && state.requirement) {
    const requirementBytes = await readFile(pathInside(root, state.requirement.path));
    changed = state.requirement.sha256 !== sha256(requirementBytes);
    // 結ぶ要求の文書の組と各 sha256 が初期化の時と同じか（足す・消す・書き換えるのどれでも止まる）。欄の無い前の記録は、結ぶ文書が無い組として比べる。
    if (!changed) {
      const recorded = state.requirement.documents ?? {};
      const current = await requirementDocumentHashes(root, state.requirement.path, requirementBytes.toString("utf8"));
      const keys = Object.keys(current);
      changed = keys.length !== Object.keys(recorded).length || keys.some((document) => recorded[document] !== current[document]);
    }
  }
  if (!changed) return;
  state.status = "blocked";
  state.terminalReason = "Harness policy or accepted requirement changed after initialization; independent review and a new loop are required.";
  state.updatedAt = timestamp();
  await writeJson(path, state);
  throw new Error(state.terminalReason);
}

export async function approveLoopGate(root, options) {
  return withLockedLoop(root, options.id, (record) => approveLoopGateLocked(root, options, record));
}

async function approveLoopGateLocked(root, options, { path, state }) {
  if (TERMINAL.has(state.status) || state.gate?.status !== "pending") throw new Error("No active pending gate exists.");
  await assertSession(root, path, state, true);
  const evidence = cleanInline(options.evidence);
  const receipt = await readJson(pathInside(root, evidence, "gate approval"));
  if (receipt.decision !== "approved" || receipt.sessionId !== state.sessionId || receipt.gate !== state.gate.id || !receipt.actor || !receipt.evidence) throw new Error("A matching human approval record is required.");
  if (state.gate.id === 'ui-mock') {
    await validateUiApproval(root, receipt, { sessionId: state.sessionId });
    state.uiApproval = { path: evidence, sha256: await fileHash(root, evidence) };
  }
  for (const [artifact, hash] of Object.entries(receipt.artifactHashes ?? {})) {
    if (sha256(await readFile(pathInside(root, artifact))) !== hash) throw new Error(`Approval is stale: ${artifact}`);
  }
  // 要件（形 3 のまとまりの文書）を固定した承認は、今そのまとまりに結ぶ要求の文書も全部固定していなければ古い（承認の後に足した要求の文書）。
  const requirementPath = state.requirement?.path;
  if (requirementPath && Object.hasOwn(receipt.artifactHashes ?? {}, requirementPath)) {
    for (const document of await linkedRequirementDocuments(root, requirementPath)) {
      if (!Object.hasOwn(receipt.artifactHashes, document)) throw new Error(`Approval is stale: ${document}`);
    }
  }
  state.gate = { ...state.gate, status: "approved", evidence };
  state.updatedAt = timestamp();
  await writeJson(path, state);
  return state;
}

async function assertUiApproval(root, state) {
  const reference = state.uiApproval ?? (state.gate?.id === 'ui-mock' && state.gate.status === 'approved'
    ? { path: state.gate.evidence } : null);
  if (!reference) {
    // Older loops may predate a UI approval or have moved to another gate.
    const canonical = `work/approvals/${state.sessionId}/ui-mock.json`;
    if (await exists(pathInside(root, canonical))) {
      await validateUiApproval(root, await readJson(pathInside(root, canonical)), { sessionId: state.sessionId });
    }
    return;
  }
  if (!reference.path || (reference.sha256 && await fileHash(root, reference.path) !== reference.sha256)) {
    throw new Error('UI contract: approval changed after loop validation; explicitly review the new approval.');
  }
  await validateUiApproval(root, await readJson(pathInside(root, reference.path)), { sessionId: state.sessionId });
}

async function assertSession(root, path, state, allowPending = false) {
  try { await readLoopSession(root, state.sessionId, { allowPending }); }
  catch (error) {
    state.status = 'blocked';
    state.terminalReason = `Session control stopped the loop: ${error.message} Preserve evidence; explicit handoff is required.`;
    state.updatedAt = timestamp();
    await writeJson(path, state);
    throw new Error(state.terminalReason);
  }
}

export async function stopLoop(root, options) {
  return withLockedLoop(root, options.id, (record) => stopLoopLocked(root, options, record));
}

async function stopLoopLocked(root, options, { path, state }) {
  const outcome = cleanInline(options.outcome, "cancelled");
  if (!TERMINAL.has(outcome)) throw new Error("--outcome must be achieved, blocked, budget_exhausted, failed, or cancelled.");
  if (outcome === "achieved") throw new Error("Use loop record --outcome achieved so evidence and verification are enforced.");
  state.status = outcome;
  state.terminalReason = cleanInline(options.reason, "Stopped by operator.");
  state.updatedAt = timestamp();
  await writeJson(path, state);
  console.log(JSON.stringify({ id: state.id, status: state.status, reason: state.terminalReason }, null, 2));
  return state;
}

export async function activeAutoLoop(root) {
  const directory = join(root, "work", "loops");
  if (!(await exists(directory))) return null;
  for (const name of (await readdir(directory)).filter((item) => item.endsWith(".json")).sort().reverse()) {
    const state = await readJson(join(directory, name));
    if (process.env.HARNESS_LOOP_ID && process.env.HARNESS_LOOP_ID !== state.id) continue;
    if (!process.env.HARNESS_LOOP_ID && process.env.HARNESS_SESSION_ID && process.env.HARNESS_SESSION_ID !== state.sessionId) continue;
    if (state.status === "active" && state.autoContinue) {
      try { await readLoopSession(root, state.sessionId); } catch { continue; }
      return { path: join(directory, name), state, budget: budgetState(state) };
    }
  }
  return null;
}
