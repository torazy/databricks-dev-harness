import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
  cleanInline,
  commandResult,
  exists,
  parseVersion,
  readJson,
  versionAtLeast,
  writeJson,
  redact,
} from "./shared.mjs";
import { inspectCmdEntryMachine } from "./cmd-entry.mjs";
import { freshnessNotice } from "./freshness.mjs";

const MINIMUM_CLI = [1, 6, 0];
const MAXIMUM_CLI_EXCLUSIVE = [2, 0, 0];
const MINIMUM_PYTHON = [3, 10, 0];
const PYTHON_CANDIDATES = [["python", []], ["python3", []], ["py", ["-3"]]];

// 契約試験用 Python の探索順（doctor と tests/helpers/python.mjs で共通）。
// HARNESS_TEST_PYTHON が設定されていれば、それだけを候補にする（設定ミスを隠さない）。
export function pythonCandidates(env = process.env) {
  const configured = String(env.HARNESS_TEST_PYTHON ?? "").trim();
  return configured ? [[configured, []]] : PYTHON_CANDIDATES.map(([command, prefix]) => [command, [...prefix]]);
}

const CLOUD_CREDENTIAL_ENV = new Set([
  "ARM_CLIENT_ID", "ARM_CLIENT_SECRET", "ARM_TENANT_ID", "ARM_USE_MSI",
  "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_TENANT_ID", "AZURE_FEDERATED_TOKEN_FILE",
  "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CREDENTIALS", "GOOGLE_OAUTH_ACCESS_TOKEN",
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN",
  "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "SYSTEM_ACCESSTOKEN", "CI_JOB_JWT", "CI_JOB_JWT_V2",
]);

// 公式 skill の自動導入・エージェント向け機能を止める変数。資格情報ではないので、
// 利用者が設定していれば子プロセスの databricks へそのまま届ける。
const AGENT_OPT_OUT_ENV = new Set([
  "DATABRICKS_AITOOLS_AUTO_INSTALL", "DATABRICKS_CLI_DISABLE_AGENT_FEATURES", "DATABRICKS_NOT_AN_AGENT",
]);

// 子プロセスへ渡さない資格情報の変数か。provider-launch.mjs の childEnvironment() もこの判定を使う（規則は 1 か所）。
export function credentialOverride(name) {
  const key = String(name).toUpperCase();
  if (AGENT_OPT_OUT_ENV.has(key)) return false;
  return (/^DATABRICKS_/.test(key) && key !== "DATABRICKS_CONFIG_FILE") || CLOUD_CREDENTIAL_ENV.has(key);
}

export function profileEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !credentialOverride(name)));
}

function defaultRun(command, args, options) {
  return commandResult(command, args, options);
}

function executable(options) {
  return cleanInline(options.databricks_command || process.env.HARNESS_DATABRICKS_COMMAND, "databricks");
}

function parseJsonOutput(result, label) {
  if (!result.ok) {
    throw new Error(`${label} failed (exit ${result.status ?? "unavailable"}). Inspect the CLI locally; credential-bearing output is not persisted.`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`${label} returned invalid JSON.`);
  }
}

function validateProfile(profile, allowDefault = false) {
  if (!profile) throw new Error("Specify --profile. The harness never auto-selects a Databricks profile.");
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(profile)) throw new Error("Invalid Databricks profile name.");
  if (profile.toUpperCase() === "DEFAULT" && !allowDefault) {
    throw new Error('Profile "DEFAULT" requires --allow-default because descriptive profiles are safer.');
  }
  return profile;
}

function validateHost(host) {
  let parsed;
  try {
    parsed = new URL(host);
  } catch {
    throw new Error("--host must be a valid HTTPS Databricks workspace URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("--host must be an HTTPS workspace origin without credentials or a path.");
  }
  return parsed.origin;
}

async function localConfig(root) {
  const path = join(root, ".harness", "local.json");
  return (await exists(path)) ? await readJson(path) : null;
}

export function listProfiles(options = {}, dependencies = {}) {
  const run = dependencies.run ?? defaultRun;
  const result = run(executable(options), ["auth", "profiles", "--skip-validate", "-o", "json"], {
    cwd: dependencies.root,
    timeout: 60_000,
    env: profileEnvironment(),
  });
  const payload = parseJsonOutput(result, "databricks auth profiles");
  return Array.isArray(payload.profiles) ? payload.profiles : [];
}

function safeAuthSummary(payload) {
  return {
    status: payload?.status ?? "unknown",
    authType: payload?.details?.auth_type || payload?.auth_type || "unknown",
  };
}

function safeUserSummary(payload) {
  return {
    userName: payload?.user_name ?? payload?.userName ?? null,
    displayName: payload?.display_name ?? payload?.displayName ?? null,
    active: payload?.active ?? null,
  };
}

function verifyAuthHost(payload, profile, expectedHost) {
  if (payload.status !== "success" || payload.error || payload.account_id) throw new Error(`Authentication check failed for ${profile}.`);
  if (!payload.details?.host || validateHost(payload.details.host) !== expectedHost) throw new Error(`Authenticated profile ${profile} resolved an unexpected workspace host.`);
  const reportedProfile = payload.details.configuration?.profile?.value;
  if (reportedProfile && reportedProfile !== profile) throw new Error("Authentication resolved an unexpected profile.");
}

export async function connectDatabricks(root, options = {}, dependencies = {}) {
  const runner = dependencies.run ?? defaultRun;
  const run = (command, args, execution = {}) => runner(command, args, { ...execution, env: profileEnvironment() });
  const profile = validateProfile(cleanInline(options.profile), Boolean(options.allow_default));
  const host = validateHost(cleanInline(options.host));
  const command = executable(options);
  const conflicts = environmentConflicts();
  if (conflicts.length) throw new Error(`Explicit-profile connection requires clearing credential overrides first: ${conflicts.join(", ")}. Values were not printed.`);

  if (options.auth) {
    const login = run(command, ["auth", "login", "--host", host, "--profile", profile], {
      cwd: root,
      stdio: "inherit",
      timeout: 10 * 60_000,
    });
    if (!login.ok) throw new Error("Databricks OAuth login did not complete.");
  }

  const profiles = listProfiles(options, { run, root });
  const selected = profiles.find((item) => item.name === profile);
  if (!selected) throw new Error(`Profile ${profile} was not found. Re-run with --auth.`);
  if (!selected.host) throw new Error(`Profile ${profile} has no workspace host.`);
  if (selected.host && validateHost(selected.host) !== host) {
    throw new Error(`Profile ${profile} points to ${selected.host}, not ${host}.`);
  }

  const authPayload = parseJsonOutput(
    run(command, ["auth", "describe", "--profile", profile, "-o", "json"], { cwd: root }),
    "databricks auth describe",
  );
  verifyAuthHost(authPayload, profile, host);
  const userPayload = parseJsonOutput(
    run(command, ["current-user", "me", "--profile", profile, "-o", "json"], { cwd: root }),
    "databricks current-user me",
  );
  const user = safeUserSummary(userPayload);
  if (!user.userName) throw new Error("Workspace reached, but current user identity was unavailable.");

  const configuredAt = new Date().toISOString();
  await writeJson(join(root, ".harness", "local.json"), {
    schemaVersion: 1,
    profile,
    host,
    configuredAt,
    verifiedAt: configuredAt,
    authType: safeAuthSummary(authPayload).authType,
  });

  const summary = { profile, host, user, auth: safeAuthSummary(authPayload), verifiedAt: configuredAt };
  console.log(options.json ? JSON.stringify(summary, null, 2) : `Connected ${profile} (${host}) as ${user.userName}.`);
  return summary;
}

function addCheck(checks, id, status, detail, remediation = null) {
  checks.push({ id, status, detail: redact(cleanInline(detail)), ...(remediation ? { remediation } : {}) });
}

// 会話の長さと推定の費用を測る statusLine が案件の Claude Code の設定にあるか。無くても失敗にはせず、案内（warn）だけを出す。
// 案件の .claude/settings.local.json に別の statusLine があると、そちらが優先されて測れないので、それも知らせる。
const HARNESS_STATUSLINE = /agent-hook\.mjs["']?\s+statusline\b/;
async function statusLineCheck(checks, root) {
  const read = async (path) => {
    try { return JSON.parse(await readFile(join(root, path), "utf8")); } catch { return null; }
  };
  const command = (settings) => (typeof settings?.statusLine?.command === "string" ? settings.statusLine.command : null);
  const shared = command(await read(".claude/settings.json"));
  const local = command(await read(".claude/settings.local.json"));
  const chainHint = "自分の statusLine を使い続ける時は、そのコマンドを .harness/local.json の session.statusLineChain（または環境変数 HARNESS_STATUSLINE_CHAIN）に書くと、表示をつなげます。";
  if (local && !HARNESS_STATUSLINE.test(local)) {
    addCheck(checks, "session-statusline", "warn", ".claude/settings.local.json の statusLine がハーネスの statusLine より優先され、会話の長さと推定の費用を測れません。", chainHint);
  } else if (!(shared && HARNESS_STATUSLINE.test(shared)) && !(local && HARNESS_STATUSLINE.test(local))) {
    addCheck(checks, "session-statusline", "warn", "statusLine が設定されていません。会話の長さと推定の費用は会話の記録の大きさからの推定だけになります。",
      `.claude/settings.json に "statusLine": { "type": "command", "command": "node tools/agent-hook.mjs statusline --provider claude" } を足してください。${chainHint}`);
  } else addCheck(checks, "session-statusline", "pass", "statusLine で会話の長さと推定の費用を測ります。");
}

function commandVersionCheck(checks, id, command, args, minimum, run, root, optional = false, maximumExclusive = null) {
  const result = run(command, args, { cwd: root, timeout: 30_000 });
  if (!result.ok) {
    addCheck(checks, id, optional ? "warn" : "fail", `${command} is not executable`, `Install ${command} if using its headless adapter. VS Code extensions are checked separately.`);
    return null;
  }
  return versionCheckResult(checks, id, result, minimum, optional, maximumExclusive);
}

function versionCheckResult(checks, id, result, minimum, optional, maximumExclusive) {
  const firstLine = cleanInline(result.stdout || result.stderr).split(" ").slice(0, 8).join(" ");
  if (minimum) {
    const version = parseVersion(firstLine);
    if (!version || !versionAtLeast(version, minimum) || (maximumExclusive && versionAtLeast(version, maximumExclusive))) {
      addCheck(checks, id, optional ? "warn" : "fail", `${firstLine}; required >= ${minimum.join(".")}${maximumExclusive ? ` < ${maximumExclusive.join(".")}` : ""}`);
      return null;
    }
  }
  addCheck(checks, id, "pass", firstLine);
  return firstLine;
}

// Python は任意: 無ければ warn で止めない。無いと生成 scaffold の契約試験（4 件）が skip になる。
function pythonVersionCheck(checks, run, root) {
  const candidates = pythonCandidates();
  for (const [command, prefix] of candidates) {
    const result = run(command, [...prefix, "--version"], { cwd: root, timeout: 30_000 });
    if (result.ok) return versionCheckResult(checks, "python", result, MINIMUM_PYTHON, true, null);
  }
  const tried = candidates.map(([command, prefix]) => [command, ...prefix].join(" ")).join(", ");
  addCheck(
    checks,
    "python",
    "warn",
    `Python ${MINIMUM_PYTHON.join(".")}+ not found (tried: ${tried})`,
    "Optional. Install Python 3.10+ or set HARNESS_TEST_PYTHON; without it the generated scaffold contract tests are skipped.",
  );
  return null;
}

function environmentConflicts() {
  return Object.keys(process.env).filter((name) => credentialOverride(name) && process.env[name]);
}

// global の公式 skill の検査。CLI は呼ばず（aitools list の表示を信じない）、ファイルだけを読む。
async function readOptionalJson(path) {
  if (!(await exists(path))) return { state: "missing", value: null };
  try {
    return { state: "ok", value: JSON.parse((await readFile(path, "utf8")).replace(/^﻿/, "")) };
  } catch {
    return { state: "unreadable", value: null };
  }
}

function consentSummary(record) {
  if (record.state === "missing") return "no record";
  if (record.state !== "ok" || !record.value || typeof record.value !== "object") return "unreadable auto-install.json";
  if (record.value.opted_out) return "opted out";
  if (record.value.consented) return "consented";
  return "not consented";
}

function unquoteVersion(value) {
  const text = String(value ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  return text ? text.replace(/^v(?=\d)/, "") : null;
}

// SKILL.md の frontmatter の metadata.version を行で読む（YAML の入れ子 1 段だけ）。
function skillMetadataVersion(text) {
  const normalized = String(text ?? "").replace(/^﻿/, "").replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return null;
  const end = normalized.indexOf("\n---", 3);
  if (end < 0) return null;
  let inMetadata = false;
  for (const line of normalized.slice(4, end).split("\n")) {
    if (/^metadata:\s*$/.test(line)) { inMetadata = true; continue; }
    if (!inMetadata || !line.trim()) continue;
    if (!/^\s/.test(line)) { inMetadata = false; continue; }
    const match = line.match(/^\s+version:\s*(.*)$/);
    if (match) return unquoteVersion(match[1]);
  }
  return null;
}

async function databricksSkillNames(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.name.startsWith("databricks-") && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => entry.name)
    .sort();
}

function stateVersion(value) {
  return unquoteVersion(value && typeof value === "object" ? value.version : value);
}

async function globalOfficialSkillsCheck(checks, root, dependencies) {
  const id = "databricks-official-skills-global";
  try {
    const home = dependencies.home ?? homedir();
    const env = dependencies.env ?? process.env;
    const configDir = cleanInline(env.CLAUDE_CONFIG_DIR);
    const globalDir = configDir ? join(configDir, "skills") : join(home, ".claude", "skills");
    const globalLabel = configDir ? "CLAUDE_CONFIG_DIR/skills" : "~/.claude/skills";
    const aitools = join(home, ".databricks", "aitools");
    const consent = consentSummary(await readOptionalJson(join(aitools, "auto-install.json")));
    const stateRecord = await readOptionalJson(join(aitools, "skills", ".state.json"));
    const state = stateRecord.state === "ok" && stateRecord.value && typeof stateRecord.value === "object" ? stateRecord.value : {};
    const release = stateRecord.state === "unreadable"
      ? "unknown (unreadable .state.json)"
      : cleanInline(state.release) || "unknown";
    const stateSkills = state.skills && typeof state.skills === "object" ? state.skills : {};

    const globalNames = await databricksSkillNames(globalDir);
    const mismatches = [];
    for (const name of globalNames) {
      const recorded = stateVersion(stateSkills[name]);
      if (!recorded) continue;
      let actual = null;
      try { actual = skillMetadataVersion(await readFile(join(globalDir, name, "SKILL.md"), "utf8")); } catch { actual = null; }
      if (actual && actual !== recorded) mismatches.push(`${name} (.state.json ${recorded}, SKILL.md ${actual})`);
    }
    const projectNames = new Set(await databricksSkillNames(join(root, ".claude", "skills")));
    const shadowed = globalNames.filter((name) => projectNames.has(name));

    const seen = `${globalLabel}: ${globalNames.length} databricks-* skill(s); global release ${release}; auto-install consent: ${consent}`;
    const drift = mismatches.length ? `; version mismatch with .state.json: ${mismatches.join(", ")}` : "";
    if (shadowed.length) {
      addCheck(
        checks,
        id,
        "warn",
        `${shadowed.length} global official Databricks skill(s) have the same name as the project's .claude/skills (${seen})${drift}.`,
        "Claude Code loads the global official skills ahead of the project's bundled copies (upstream 0.2.10 plus the harness corrections), so the bundled corrections do not apply to these names. "
          + "To use the official global skills, follow the override rules in docs/harness/operations/DATABRICKS_DECISION_ADAPTER.md. "
          + "To use the bundled skills, remove the same-named global skills and set DATABRICKS_AITOOLS_AUTO_INSTALL=false.",
      );
    } else {
      addCheck(checks, id, "pass", `No global official Databricks skill shadows the project's .claude/skills (${seen})${drift}.`);
    }
  } catch (error) {
    addCheck(checks, id, "warn", `Global official Databricks skills could not be inspected (${error.code ?? "error"}).`);
  }
}

// cmd.exe を通る入口の PC の知らせの文。起きる事、止まる形、実体の node の場所、Volta を使い続けてよい事。
export const cmdEntryNotice = (execPath) => `この PC では node が cmd.exe を通る入口（Volta などの入口、.cmd・.bat）から起き、引数の行を cmd.exe が読み直します（引用の中の " & | < > ^ 改行 %名前% で、値が変わって届くか別のコマンドが動く）。`
  + `安全確認（hook）は、node・npm・npx などの入口の名前がある入力で、値にこれらの字がある形を止め、変数の展開・コマンドの置換・$'…' がある形は承認に回します。`
  + `実体の node の場所: ${execPath}。Volta などはそのまま使い続けて構いません。止まった時は、理由の文のとおりに実体の node で呼び直すか、字のある値をファイルで渡せば進みます。`;

// dependencies.cmdEntry: 入口の PC かを調べる関数（既定は tools/lib/cmd-entry.mjs の inspectCmdEntryMachine。試験で差し替える）。
export async function doctorDatabricks(root, options = {}, dependencies = {}) {
  const runner = dependencies.run ?? defaultRun;
  const run = (command, args, execution = {}) => runner(command, args, { ...execution, env: profileEnvironment() });
  const checks = [];
  const config = await readJson(join(root, "harness.config.json"));
  const local = await localConfig(root);
  const command = executable(options);

  const nodeVersion = parseVersion(process.version);
  addCheck(
    checks,
    "node-version",
    nodeVersion && versionAtLeast(nodeVersion, [22, 0, 0]) ? "pass" : "fail",
    `${process.version}; required >= 22.0.0`,
  );
  commandVersionCheck(checks, "git", "git", ["--version"], null, run, root);
  pythonVersionCheck(checks, run, root);
  const cliVersion = commandVersionCheck(checks, "databricks-cli", command, ["-v"], MINIMUM_CLI, run, root, false, MAXIMUM_CLI_EXCLUSIVE);
  const claude = commandVersionCheck(checks, "claude-code", "claude", ["--version"], null, run, root, true);
  const copilot = commandVersionCheck(checks, "copilot-cli", "copilot", ["--version"], null, run, root, true);
  if (!claude && !copilot) addCheck(checks, "agent-provider", "warn", "No headless agent CLI found. Verify the intended VS Code extension and sign-in in VS Code.");
  else addCheck(checks, "agent-provider", "pass", "At least one local agent provider is available.");
  await statusLineCheck(checks, root);

  const vendorLock = join(root, "vendor", "databricks-skills.lock.json");
  addCheck(
    checks,
    "databricks-skills",
    (await exists(vendorLock)) ? "pass" : "fail",
    (await exists(vendorLock)) ? "Official skills lock is present." : "Official skills lock is missing.",
  );
  await globalOfficialSkillsCheck(checks, root, dependencies);

  const conflicts = environmentConflicts();
  addCheck(
    checks,
    "credential-precedence",
    conflicts.length ? "fail" : "pass",
    conflicts.length
      ? `Environment overrides are set: ${conflicts.join(", ")}. Values were not read or printed.`
      : "No Databricks credential environment override detected.",
  );

  let profile = cleanInline(options.profile);
  if (!profile && options.use_project_profile && local?.profile) profile = local.profile;
  if (!profile) {
    if (cliVersion) {
      try {
        const profiles = listProfiles(options, { run, root });
        addCheck(
          checks,
          "profile-selection",
          "warn",
          profiles.length
            ? `No profile selected. Available profiles (not authenticated): ${profiles.map((item) => `${item.name} (${item.host})`).join(", ")}`
            : "No Databricks profiles are configured.",
          "Choose explicitly with --profile or run harness connect.",
        );
      } catch (error) {
        addCheck(checks, "profile-selection", "warn", error.message);
      }
    }
  } else {
    try {
      if (!cliVersion) throw new Error("A supported Databricks CLI >= 1.6.0 < 2.0.0 is required before workspace checks.");
      if (conflicts.length) throw new Error("Clear credential environment overrides before validating an explicit profile.");
      profile = validateProfile(profile, Boolean(options.allow_default));
      const profiles = listProfiles(options, { run, root });
      const selected = profiles.find((item) => item.name === profile);
      if (!selected) throw new Error(`Profile ${profile} does not exist.`);
      if (!selected.host) throw new Error(`Profile ${profile} has no workspace host.`);
      const selectedHost = validateHost(selected.host);
      if (local?.host && selectedHost !== validateHost(local.host)) {
        throw new Error(`Project host ${local.host} differs from profile host ${selected.host}.`);
      }
      addCheck(checks, "profile-selection", "pass", `${profile} -> ${selected.host}`);

      const authPayload = parseJsonOutput(
        run(command, ["auth", "describe", "--profile", profile, "-o", "json"], { cwd: root }),
        "databricks auth describe",
      );
      const auth = safeAuthSummary(authPayload);
      verifyAuthHost(authPayload, profile, selectedHost);
      addCheck(checks, "oauth", "pass", `${auth.status}; ${auth.authType}`);

      const userPayload = parseJsonOutput(
        run(command, ["current-user", "me", "--profile", profile, "-o", "json"], { cwd: root }),
        "databricks current-user me",
      );
      const user = safeUserSummary(userPayload);
      if (!user.userName) throw new Error("Workspace reached, but selected profile identity was unavailable.");
      addCheck(checks, "workspace-reachability", user.userName ? "pass" : "fail", user.userName || "No user identity returned.");

      if (options.catalog) {
        const result = run(command, ["catalogs", "get", String(options.catalog), "--profile", profile, "-o", "json"], { cwd: root });
        addCheck(checks, "catalog-access", result.ok ? "pass" : "fail", result.ok ? String(options.catalog) : result.stderr || result.stdout);
      }
      if (options.schema) {
        const result = run(command, ["schemas", "get", String(options.schema), "--profile", profile, "-o", "json"], { cwd: root });
        addCheck(checks, "schema-access", result.ok ? "pass" : "fail", result.ok ? String(options.schema) : result.stderr || result.stdout);
      }
      if (options.warehouse) {
        const result = run(command, ["warehouses", "get", String(options.warehouse), "--profile", profile, "-o", "json"], { cwd: root });
        addCheck(checks, "warehouse-access", result.ok ? "pass" : "fail", result.ok ? String(options.warehouse) : result.stderr || result.stdout);
      }

      if (await exists(join(root, "databricks.yml"))) {
        const target = cleanInline(options.target, "dev");
        const result = run(command, ["bundle", "validate", "--strict", "-t", target, "--profile", profile], {
          cwd: root,
          timeout: 120_000,
        });
        addCheck(checks, "bundle-validate", result.ok ? "pass" : "fail", result.ok ? `target ${target}` : result.stderr || result.stdout);
      } else {
        addCheck(checks, "bundle-validate", "warn", "databricks.yml is not initialized in this template checkout.");
      }
    } catch (error) {
      addCheck(checks, "databricks-online", "fail", error.message, "Run harness connect with an explicit profile and host.");
    }
  }

  // 知らせ（検査ではない。pass・warn・fail に数えず、--strict でも終了コードを変えない）。
  // cmd.exe を通る入口の PC（Windows で、node が Volta の入口や .cmd・.bat から起きる。tools/lib/cmd-entry.mjs）の時だけ出す。
  const notices = [];
  let cmdEntry = null;
  try { cmdEntry = (dependencies.cmdEntry ?? inspectCmdEntryMachine)(); } catch { cmdEntry = null; }
  if (cmdEntry?.entry) notices.push({ id: "cmd-entry", detail: cmdEntryNotice(cmdEntry.execPath ?? process.execPath) });
  // 見直しの期日を過ぎた文書・台帳・知見がある時だけ出す（ファイルを読むだけ。dependencies.today は試験で差し替える日付）。
  try {
    const stale = await freshnessNotice(root, { today: dependencies.today });
    if (stale) notices.push({ id: "standards-freshness", detail: stale });
  } catch { /* 知らせを作れなくても doctor は止めない */ }

  const failures = checks.filter((item) => item.status === "fail").length;
  const warnings = checks.filter((item) => item.status === "warn").length;
  const report = {
    schemaVersion: 1,
    harnessVersion: config.harnessVersion,
    checkedAt: new Date().toISOString(),
    selectedProfile: profile || null,
    summary: { failures, warnings, passed: checks.length - failures - warnings },
    checks,
    ...(notices.length ? { notices } : {}),
  };

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Harness ${config.harnessVersion} doctor`);
    for (const item of checks) console.log(`${item.status.toUpperCase().padEnd(5)} ${item.id}: ${item.detail}`);
    for (const item of notices) console.log(`NOTE  ${item.id}: ${item.detail}`);
    console.log(`Summary: ${report.summary.passed} passed, ${warnings} warnings, ${failures} failed.`);
  }
  const strictFailure = failures > 0 || (options.strict && warnings > 0);
  if (strictFailure) process.exitCode = 1;
  return report;
}

export async function configuredDatabricks(root) {
  const local = await localConfig(root);
  if (!local) return null;
  const text = await readFile(join(root, ".harness", "local.json"), "utf8");
  return { ...JSON.parse(text), source: ".harness/local.json" };
}
