// provider の起動引数の正本。drive（tools/lib/drive.mjs）が使う。
// このモジュールは起動しない。検知・実行ファイルの解決・起動引数と環境変数の組み立てだけを行う純粋関数の集まり。
// 起動引数の表（LAUNCH_TABLE）は canary（2026-11-05、Windows、claude 2.1.318 / GitHub Copilot CLI 1.0.105）で
// 試験用の案件の task を drive で通して確かめた形。表はここ 1 か所だけに置く。
import { statSync } from "node:fs";
import { posix, win32 } from "node:path";
import process from "node:process";
import { claudeDisallowedTool, copilotDenyTool, launchAgents, readAgentDefinitions } from "./agent-definitions.mjs";
import { credentialOverride } from "./databricks.mjs";
import { DEFAULT_COPILOT_AI_CREDITS, assertCopilotAiCredits } from "./loop-budget.mjs";
import { MODEL_NAME, PROVIDER_EFFORTS, validEffort } from "./model-routing.mjs";

export const PROVIDERS = Object.freeze(["claude", "copilot", "vscode"]);
const EXECUTABLE_PROVIDERS = Object.freeze(["claude", "copilot"]);
const ROLES = Object.freeze(["implementer", "reviewer"]);
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

// claude の `-p` で役割ごとに許す道具（`--permission-mode dontAsk` と組で使う。ここに無い道具は聞かずに断られる）。
// `--permission-mode default` では案件に permissions の allow が無いので Write も Bash も permission_denials になり、
// 何も書けなかった。この一覧で implementer は実装・審判・commit まで通った。`--disallowedTools`（常時 deny）と重なれば deny が勝つ。
// 起動の旗なので harness/agents の正本ではなくここに手で残す。
export const CLAUDE_ALLOWED_TOOLS = Object.freeze({
  implementer: Object.freeze([
    "Read", "Glob", "Grep", "Edit", "Write", "Bash(node:*)", "Bash(npm:*)",
    "Bash(git add:*)", "Bash(git commit:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)",
  ]),
  reviewer: Object.freeze([
    "Read", "Glob", "Grep", "Bash(node:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)",
  ]),
});

// copilot の `-p` は、子の環境にこの変数が無いと案件の hook（userPromptSubmitted など）を動かさない。
export const COPILOT_PROMPT_MODE_HOOKS_ENV = Object.freeze({ GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: "true" });

// 子の環境（書き換えてよい object）に上の変数を足す。大文字小文字違いの既存のキーは消してから置く。drive と loop の copilot で使う。
export function addCopilotPromptModeHooks(childEnv) {
  for (const [name, value] of Object.entries(COPILOT_PROMPT_MODE_HOOKS_ENV)) {
    for (const key of Object.keys(childEnv)) if (key.toUpperCase() === name) delete childEnv[key];
    childEnv[name] = value;
  }
  return childEnv;
}

// canary（tools/check-copilot-preparation.mjs）の `--deny-tool` の並び。canary は読むだけの準備確認なので write や npm も止める（その file は変えない）。
export const CANARY_COPILOT_DENY_TOOLS = Object.freeze([
  "write", "shell(git push)", "shell(databricks:*)", "shell(gh:*)", "shell(npm:*)", "shell(npx:*)",
]);

// 無人起動の常時 deny と reviewer の agent は、役割定義の正本 harness/agents/<id>.md から導く。
// 役割（launch-role: implementer / reviewer）ごとに、その定義の unattended-deny を使う。
// copilot は `--deny-tool shell(…)`、claude は `--disallowedTools Bash(…)`。canary の一覧の部分集合で、write・npm・npx は含めない
// （implementer は実装とテスト、reviewer は検査の回し直しに要る。reviewer はファイルを書かず、結論を出力して drive が
// review JSON に写し、本線の work/ の外が変わっていれば drive が止める）。それ以外の危ない操作は hook が止める。
// 正本は起動の組み立ての時に読む（読めなくても harness.mjs の他のコマンドは動く。drive は「起こせません」で止まる）。
// canary で確かめた: claude の `--disallowedTools` に複数の値を並べた形は `-p` で効き、`--allowedTools` と重なっても deny が勝つ。
let launchProfileCache = null;

// 役割 → { agent: id, copilotDenyTools: [...], claudeDisallowedTools: [...] }。directory は試験用（既定は harness/agents）。
export function launchProfiles(directory) {
  if (directory === undefined && launchProfileCache) return launchProfileCache;
  const agents = launchAgents(readAgentDefinitions(directory));
  const profiles = Object.freeze(Object.fromEntries(ROLES.map((role) => [role, Object.freeze({
    agent: agents[role].id,
    modelClass: agents[role].modelClass,
    copilotDenyTools: Object.freeze(agents[role].unattendedDeny.map(copilotDenyTool)),
    claudeDisallowedTools: Object.freeze(agents[role].unattendedDeny.map(claudeDisallowedTool)),
  })])));
  if (directory === undefined) launchProfileCache = profiles;
  return profiles;
}

// 表の差し込み先。文字列と衝突しないよう Symbol にする。
const PROMPT = Symbol("prompt");
const CWD = Symbol("cwd");
const MAX_USD = Symbol("maxUsd");
const MAX_AI_CREDITS = Symbol("maxAiCredits");
const DENY_TOOLS = Symbol("denyTools");
const DISALLOWED_TOOLS = Symbol("disallowedTools");
const AGENT = Symbol("agent");
// implementer の行だけにある、モデルと effort の差し込み先。値が無ければ何も入らない（継承）。
const MODEL_ARGS = Symbol("modelArgs");
// copilot の 2 行にある、実際のモデルとモデルごとの費用を書かせるファイル（--usage-output-file）。設定の有無にかかわらず付ける。
const USAGE_FILE = Symbol("usageFile");
export const LAUNCH_TABLE_SLOTS = Object.freeze({ AGENT, DENY_TOOLS, DISALLOWED_TOOLS, MODEL_ARGS, USAGE_FILE });
// effort の旗の名前。--fallback-model は使わない（黙って別のモデルに替えない）。
const EFFORT_FLAG = Object.freeze({ claude: "--effort", copilot: "--reasoning-effort" });

// 起動引数の表。provider × role で 1 行ずつ。cwd は implementer が worktree、reviewer が本線（root）。
// vscode は起動しない（drive が task と worktree を用意して案内で止まる）ので表に無い。
// AGENT は launch-role: reviewer の定義の id（copilot の --agent も id = ファイル名の stem で解決された）。
// implementer には --agent を付けない（道具が絞られる危険を入れない）。
// 4 行とも canary（2026-11-05、claude 2.1.318 / copilot 1.0.105、Windows）で確かめた形。
// copilot: `--no-remote` は 1.0.105 で削除済み（"--no-remote was removed."）なので付けない。`--no-remote-export` は通る。
// MODEL_ARGS（implementer だけ）は案件の設定の段があれば `--model <値>` と effort の旗、無ければ何も入らない。reviewer の行には無い。
// USAGE_FILE（copilot の 2 行）は `--usage-output-file <file>`。claude は `--output-format json` の結果の modelUsage から読むので付けない。
export const LAUNCH_TABLE = Object.freeze({
  "claude/implementer": Object.freeze({ cwd: "worktree", argv: Object.freeze([
    "-p", PROMPT, "--permission-mode", "dontAsk", "--allowedTools", ...CLAUDE_ALLOWED_TOOLS.implementer,
    "--disallowedTools", DISALLOWED_TOOLS, "--output-format", "json", "--no-session-persistence", MODEL_ARGS, "--max-budget-usd", MAX_USD,
  ]) }),
  "claude/reviewer": Object.freeze({ cwd: "root", argv: Object.freeze([
    "-p", PROMPT, "--agent", AGENT, "--permission-mode", "dontAsk", "--allowedTools", ...CLAUDE_ALLOWED_TOOLS.reviewer,
    "--disallowedTools", DISALLOWED_TOOLS, "--output-format", "json", "--no-session-persistence", "--max-budget-usd", MAX_USD,
  ]) }),
  "copilot/implementer": Object.freeze({ cwd: "worktree", argv: Object.freeze([
    "-p", PROMPT, "-C", CWD, "--allow-all-tools", "--deny-tool", DENY_TOOLS, "--autopilot", MODEL_ARGS,
    "--max-ai-credits", MAX_AI_CREDITS, "--output-format", "json", "--no-remote-export", "--usage-output-file", USAGE_FILE,
  ]) }),
  "copilot/reviewer": Object.freeze({ cwd: "root", argv: Object.freeze([
    "-p", PROMPT, "-C", CWD, "--agent", AGENT, "--allow-all-tools", "--deny-tool", DENY_TOOLS,
    "--max-ai-credits", MAX_AI_CREDITS, "--output-format", "json", "--no-remote-export", "--usage-output-file", USAGE_FILE,
  ]) }),
});

// Databricks とクラウドの資格情報を落とす判定は tools/lib/databricks.mjs の credentialOverride()（profileEnvironment() と同じ規則）を使う。
// DATABRICKS_* は DATABRICKS_CONFIG_FILE と自動導入を止める変数を除いて落とす。

// cmd.exe が引用符の中でも解釈する文字と、引数を壊す文字。prompt 本体は argv に入れないので、通常は path と数値だけが通る。
const CMD_UNSAFE = /["%!^&|<>\r\n\0]/;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function singleLine(value, label) {
  const text = String(value ?? "");
  if (!text.trim() || /[\r\n\0]/.test(text)) throw fail("provider-launch-invalid", `${label} は空でない 1 行の文字列で指定してください。`);
  return text;
}

function pathApi(platform) {
  return platform === "win32" ? win32 : posix;
}

function envValue(env, name, platform) {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function defaultExists(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

// PATH から実行ファイルを探し、絶対パスを返す（見つからなければ null）。
// Windows は PATHEXT の順に拡張子を試す。相対の PATH 要素は cwd 次第で別物を指すので使わない。
export function resolveExecutable(name, { env = process.env, platform = process.platform, exists = defaultExists } = {}) {
  const command = singleLine(name, "実行ファイル名");
  const api = pathApi(platform);
  if (/[\\/]/.test(command)) throw fail("provider-launch-invalid", `実行ファイル名に区切り文字は使えません: ${command}`);
  const entries = String(envValue(env, "PATH", platform) ?? "").split(platform === "win32" ? ";" : ":")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry && api.isAbsolute(entry));
  const extensions = platform === "win32"
    ? String(envValue(env, "PATHEXT", platform) || DEFAULT_PATHEXT).split(";").map((ext) => ext.trim()).filter(Boolean)
    : [""];
  const named = platform === "win32" && extensions.some((ext) => ext.toLowerCase() === api.extname(command).toLowerCase());
  for (const directory of entries) {
    const candidates = named ? [command] : extensions.map((ext) => command + ext.toLowerCase());
    for (const candidate of candidates) {
      const path = api.join(directory, candidate);
      if (exists(path)) return path;
    }
  }
  return null;
}

// provider を決める。順: --provider → 作業記録の provider（claude / copilot のみ）→ PATH の claude → copilot。
export function detectProvider({ provider, sessionProvider, env = process.env, platform = process.platform, exists = defaultExists } = {}) {
  const lookup = { env, platform, exists };
  const located = (name, source) => {
    const executable = resolveExecutable(name, lookup);
    if (!executable) throw fail("provider-missing", `provider「${name}」の実行ファイルが PATH に見つかりません（指定元: ${source === "option" ? "--provider" : "作業記録"}）。インストールするか、別の provider を --provider で指定してください。`);
    return { provider: name, executable, source };
  };
  if (provider !== undefined && provider !== null && provider !== "") {
    if (!PROVIDERS.includes(provider)) throw fail("provider-invalid", `--provider は ${PROVIDERS.join(" / ")} のどれかで指定してください（指定: ${provider}）。`);
    if (provider === "vscode") return { provider: "vscode", executable: null, source: "option" };
    return located(provider, "option");
  }
  if (EXECUTABLE_PROVIDERS.includes(sessionProvider)) return located(sessionProvider, "session");
  for (const name of EXECUTABLE_PROVIDERS) {
    const executable = resolveExecutable(name, lookup);
    if (executable) return { provider: name, executable, source: "path" };
  }
  throw fail("provider-missing", "claude も copilot も PATH に見つかりません。どちらかをインストールするか、--provider vscode で準備だけ行ってください。");
}

// argv に入れる 1 行。prompt 本体は promptPath のファイルに書く（書くのは drive）。
export function promptLine(promptPath) {
  return `${singleLine(promptPath, "prompt のパス")} の指示を読み、その通りに進めてください。`;
}

// 子プロセスの環境変数。資格情報を落とし、drive の識別子を足す。HARNESS_LOOP_ID は hook が自律ループとして方針の編集を止める目印。
export function childEnvironment(env = process.env, { driveId, sessionId, task } = {}) {
  const added = {
    HARNESS_LOOP_ID: singleLine(driveId, "drive の id"),
    HARNESS_DRIVE_ID: singleLine(driveId, "drive の id"),
    HARNESS_SESSION_ID: singleLine(sessionId, "作業記録の id"),
    HARNESS_DRIVE_TASK: singleLine(task, "task の id"),
  };
  const replaced = new Set(Object.keys(added));
  const kept = Object.entries(env).filter(([name]) => !credentialOverride(name) && !replaced.has(name.toUpperCase()));
  return { ...Object.fromEntries(kept), ...added };
}

function positive(value, label) {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number <= 0) throw fail("provider-launch-invalid", `${label} は正の数で指定してください。`);
  return String(number);
}

// Copilot CLI の --max-ai-credits は 30 未満で終了 126 になるので、起動の前に止める。
function aiCredits(value) {
  const text = positive(value, "--max-ai-credits");
  try { assertCopilotAiCredits(text); } catch (error) { throw fail("provider-launch-invalid", error.message); }
  return text;
}

function cmdWrapped(executable, args, env) {
  for (const part of [executable, ...args]) {
    if (CMD_UNSAFE.test(part)) throw fail("provider-launch-unsafe", `cmd.exe 経由の起動で使えない文字を含む引数があります: ${JSON.stringify(part)}`);
  }
  const line = [executable, ...args].map((part) => `"${part}"`).join(" ");
  // /s は先頭と末尾の引用符を 1 組だけ外すので、全体をもう 1 組で囲む（Node の shell: true と同じ形）。
  // libuv の既定の引用（\" による escape）は cmd.exe が解釈しないので、起動側は windowsVerbatimArguments: true で渡す。
  return { command: envValue(env, "ComSpec", "win32") || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

// 起動の組み立て。戻り値 { command, args, cwd, env, display, windowsVerbatimArguments }。実行はしない。
// implementer にだけ付けるモデルと effort の旗。どちらも無ければ []（継承）。reviewer に値を渡すと拒否する（独立レビューは継承のまま）。
function modelArgs(provider, role, model, effort) {
  const hasModel = model !== undefined && model !== null;
  const hasEffort = effort !== undefined && effort !== null;
  if (!hasModel && !hasEffort) return [];
  if (role !== "implementer") throw fail("provider-launch-invalid", `役割 ${role} にはモデルも effort も付けません（独立レビューは利用者のモデルと effort のまま）。`);
  const args = [];
  if (hasModel) {
    if (typeof model !== "string" || !MODEL_NAME.test(model)) throw fail("provider-launch-invalid", `モデルは別名か ID の 1 語で指定してください（指定: ${JSON.stringify(model)}）。`);
    args.push("--model", model);
  }
  if (hasEffort) {
    if (!validEffort(provider, effort)) throw fail("provider-launch-invalid", `${EFFORT_FLAG[provider]} は ${PROVIDER_EFFORTS[provider].join(" / ")} のどれかで指定してください（指定: ${JSON.stringify(effort)}）。`);
    args.push(EFFORT_FLAG[provider], effort);
  }
  return args;
}

// agentsDirectory は試験用（既定は harness/agents）。
// model・effort は implementer だけ（案件の設定の段。無ければ継承）。usageFile は copilot では必須（実際のモデルと費用を書かせる絶対パス）。
export function launchArgs({ provider, role, executable, promptPath, cwd, root, maxUsd, maxAiCredits, env = process.env, driveId, sessionId, task, platform = process.platform, agentsDirectory, model, effort, usageFile } = {}) {
  if (provider === "vscode") throw fail("vscode-handoff", "vscode は起動しません。task と worktree を用意し、VS Code の Agents window で開くよう案内して止まります。");
  if (!EXECUTABLE_PROVIDERS.includes(provider)) throw fail("provider-invalid", `provider は claude / copilot のどちらかです（指定: ${provider}）。`);
  if (!ROLES.includes(role)) throw fail("provider-launch-invalid", `role は ${ROLES.join(" / ")} のどちらかです（指定: ${role}）。`);
  const row = LAUNCH_TABLE[`${provider}/${role}`];
  const program = singleLine(executable, "実行ファイルのパス");
  const directory = singleLine(row.cwd === "worktree" ? cwd : root, row.cwd === "worktree" ? "implementer の cwd（worktree）" : "reviewer の cwd（root）");
  const values = new Map([[PROMPT, promptLine(promptPath)], [CWD, directory]]);
  if (row.argv.includes(MAX_USD)) values.set(MAX_USD, positive(maxUsd, "--max-usd（claude では必須）"));
  if (row.argv.includes(MAX_AI_CREDITS)) values.set(MAX_AI_CREDITS, aiCredits(maxAiCredits ?? DEFAULT_COPILOT_AI_CREDITS));
  let profile;
  try { profile = launchProfiles(agentsDirectory)[role]; } catch (error) { throw fail("provider-launch-invalid", `役割定義（harness/agents）から起動引数を導けません: ${error.message}`); }
  values.set(AGENT, profile.agent);
  if (row.argv.includes(USAGE_FILE)) values.set(USAGE_FILE, singleLine(usageFile, "--usage-output-file のパス"));
  const lists = new Map([[DENY_TOOLS, profile.copilotDenyTools], [DISALLOWED_TOOLS, profile.claudeDisallowedTools], [MODEL_ARGS, modelArgs(provider, role, model, effort)]]);
  for (const [slot, items] of lists) {
    if (slot !== MODEL_ARGS && row.argv.includes(slot) && !items.length) throw fail("provider-launch-invalid", `役割 ${role} の定義 harness/agents/${profile.agent}.md の unattended-deny が空です。無人起動では常に止めるコマンドを書いてください。`);
  }
  const argv = row.argv.flatMap((token) => lists.has(token) ? [...lists.get(token)] : [typeof token === "symbol" ? values.get(token) : token]);
  const childEnv = childEnvironment(env, { driveId, sessionId, task });
  // copilot だけ、案件の hook を `-p` で動かす変数を足す（大文字小文字違いの既存の値は置き換える）。claude には足さない。
  if (provider === "copilot") addCopilotPromptModeHooks(childEnv);
  const wrap = platform === "win32" && [".cmd", ".bat"].includes(win32.extname(program).toLowerCase());
  const invocation = wrap ? cmdWrapped(program, argv, childEnv) : { command: program, args: argv, windowsVerbatimArguments: false };
  return { ...invocation, cwd: directory, env: childEnv, display: [invocation.command, ...invocation.args] };
}
