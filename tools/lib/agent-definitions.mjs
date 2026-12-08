// 役割定義（agent）の正本 harness/agents/<id>.md の読み込みと検査。
// 生成（tools/lib/assets.mjs の agentAssets）と無人起動の deny の導出（tools/lib/provider-launch.mjs）の両方がここを使う。
// 正本の frontmatter は 1 行 1 つの `key: value`（shared.mjs の parseFrontmatter でも読める形。配列はカンマ区切り）。
// 読めない・表に無い語・重複は例外にする（黙って落とさない）。
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 案件にも harness/agents は配布されるので、根はこのファイルの場所から求める。
export const HARNESS_AGENTS_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "harness", "agents");

// 共通の道具の語 → Claude Code の道具名。Copilot はこの語をそのまま配列に出す。
export const AGENT_TOOL_MAP = Object.freeze({
  read: Object.freeze(["Read"]),
  search: Object.freeze(["Grep", "Glob"]),
  execute: Object.freeze(["Bash"]),
  edit: Object.freeze(["Edit", "Write"]),
});

export const LAUNCH_ROLES = Object.freeze(["implementer", "reviewer", "none"]);

// モデルの段。inherit（既定。利用者のモデル）か economy（案件の設定に段があれば安い段で起こしてよい役割）。固定のモデル名は書かない。
export const MODEL_CLASSES = Object.freeze(["inherit", "economy"]);

const KEYS = Object.freeze(["id", "description", "tools", "claude-skills", "copilot-name", "launch-role", "unattended-deny", "model-class"]);
const REQUIRED = Object.freeze(["id", "description", "tools", "launch-role"]);
const ID = /^[a-z0-9][a-z0-9-]*$/;
const DENY_PREFIX = /^[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*$/;
// 生成物の frontmatter は引用符なしの YAML なので、YAML の構文として読まれる形は拒否する。
const YAML_UNSAFE = /^[-?:,\[\]{}#&*!|>'"%@`\s]|:\s|\s#|\s$/;

function fail(message) {
  const error = new Error(`Agent definition invalid: ${message}`);
  error.code = "agent-definition-invalid";
  return error;
}

function list(value) {
  return String(value).split(",").map((item) => item.trim()).filter(Boolean);
}

function noDuplicates(values, label) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) throw fail(`${label} に重複: ${value}`);
    seen.add(value);
  }
}

// 1 ファイルを読む。fileName は harness/agents の中の名前（例: implementer.md）。
export function parseAgentDefinition(fileName, text) {
  const where = `harness/agents/${fileName}`;
  const normalized = String(text).replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) throw fail(`${where}: 先頭に frontmatter（---）が無い`);
  const end = normalized.indexOf("\n---\n", 3);
  if (end < 0) throw fail(`${where}: frontmatter の終わり（---）が無い`);
  const fields = {};
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = line.match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/);
    if (!match) throw fail(`${where}: frontmatter は 1 行 1 つの key: value で書く（読めない行: ${JSON.stringify(line)}）`);
    const [, key, raw] = match;
    if (!KEYS.includes(key)) throw fail(`${where}: 未知の欄 ${key}（使える欄: ${KEYS.join(", ")}）`);
    if (Object.hasOwn(fields, key)) throw fail(`${where}: 欄 ${key} が重複`);
    fields[key] = raw.trim();
  }
  for (const key of REQUIRED) if (!fields[key]) throw fail(`${where}: 必須の欄 ${key} が無い`);
  const id = fields.id;
  if (!ID.test(id)) throw fail(`${where}: id は英小文字・数字・ハイフン（指定: ${id}）`);
  if (fileName !== `${id}.md`) throw fail(`${where}: ファイル名と id が一致しない（id: ${id}）`);
  for (const key of ["description", "copilot-name"]) {
    if (fields[key] !== undefined && (!fields[key] || YAML_UNSAFE.test(fields[key]))) throw fail(`${where}: ${key} が空か、引用符なしの YAML として読めない形（「: 」「 #」や先頭の記号）を含む`);
  }
  const tools = list(fields.tools);
  if (!tools.length) throw fail(`${where}: tools が空`);
  for (const tool of tools) if (!Object.hasOwn(AGENT_TOOL_MAP, tool)) throw fail(`${where}: 表に無い道具の語 ${tool}（使える語: ${Object.keys(AGENT_TOOL_MAP).join(", ")}）`);
  noDuplicates(tools, `${where}: tools`);
  const claudeSkills = fields["claude-skills"] === undefined ? [] : list(fields["claude-skills"]);
  for (const skill of claudeSkills) if (!ID.test(skill)) throw fail(`${where}: claude-skills の名前が不正: ${skill}`);
  noDuplicates(claudeSkills, `${where}: claude-skills`);
  const launchRole = fields["launch-role"];
  if (!LAUNCH_ROLES.includes(launchRole)) throw fail(`${where}: launch-role は ${LAUNCH_ROLES.join(" / ")} のどれか（指定: ${launchRole}）`);
  const unattendedDeny = fields["unattended-deny"] === undefined ? [] : list(fields["unattended-deny"]).map((item) => item.replace(/\s+/g, " "));
  for (const prefix of unattendedDeny) if (!DENY_PREFIX.test(prefix)) throw fail(`${where}: unattended-deny の前置きは英数字と . _ - の語を空白で区切る（指定: ${prefix}）`);
  noDuplicates(unattendedDeny, `${where}: unattended-deny`);
  const modelClass = fields["model-class"] === undefined ? "inherit" : fields["model-class"];
  if (!MODEL_CLASSES.includes(modelClass)) throw fail(`${where}: model-class は ${MODEL_CLASSES.join(" / ")} のどれか（指定: ${modelClass}）`);
  // 独立レビューの役割は利用者のモデルのまま（安いモデルに落とさないことを検査で守る）。
  if (launchRole === "reviewer" && modelClass !== "inherit") throw fail(`${where}: launch-role: reviewer の定義の model-class は inherit だけ（指定: ${modelClass}）`);
  const body = normalized.slice(end + "\n---\n".length);
  if (!body.trim()) throw fail(`${where}: 本文が空`);
  return Object.freeze({
    id, description: fields.description, tools: Object.freeze(tools), claudeSkills: Object.freeze(claudeSkills),
    copilotName: fields["copilot-name"] ?? id, launchRole, unattendedDeny: Object.freeze(unattendedDeny), modelClass, body,
  });
}

// 定義の集まりの検査: id の重複、起動の役割（implementer / reviewer）の重複。
export function validateAgentDefinitions(definitions) {
  noDuplicates(definitions.map((item) => item.id), "id");
  for (const role of LAUNCH_ROLES.filter((item) => item !== "none")) {
    const owners = definitions.filter((item) => item.launchRole === role).map((item) => item.id);
    if (owners.length > 1) throw fail(`launch-role: ${role} が複数の定義にある（${owners.join(", ")}）`);
  }
  return definitions;
}

// [{ fileName, text }] から定義を作る（純粋。テスト用にも使う）。
export function agentDefinitionsFromSources(sources) {
  return Object.freeze(validateAgentDefinitions(sources.map(({ fileName, text }) => parseAgentDefinition(fileName, text))));
}

// 正本のフォルダーを読む。*.md だけを名前順に読む。フォルダーが無ければ例外。
export function readAgentDefinitions(directory = HARNESS_AGENTS_DIRECTORY) {
  let names;
  try { names = readdirSync(directory, { withFileTypes: true }); } catch (error) { throw fail(`正本のフォルダー harness/agents を読めない: ${error.message}`); }
  const sources = names.filter((entry) => entry.isFile() && entry.name.endsWith(".md")).map((entry) => entry.name).sort()
    .map((fileName) => ({ fileName, text: readFileSync(join(directory, fileName), "utf8") }));
  if (!sources.length) throw fail("harness/agents に定義（*.md）が無い");
  return agentDefinitionsFromSources(sources);
}

// 生成物の中身（LF）。frontmatter の項目の順・書き方は移行前の手書きの 2 ファイルと同じ。
export function renderClaudeAgent(definition) {
  const tools = definition.tools.flatMap((tool) => AGENT_TOOL_MAP[tool]).join(", ");
  const skills = definition.claudeSkills.length ? `skills:\n${definition.claudeSkills.map((skill) => `  - ${skill}`).join("\n")}\n` : "";
  return `---\nname: ${definition.id}\ndescription: ${definition.description}\ntools: ${tools}\n${skills}---\n${definition.body}`;
}

export function renderCopilotAgent(definition) {
  const tools = `[${definition.tools.map((tool) => JSON.stringify(tool)).join(", ")}]`;
  return `---\nname: ${definition.copilotName}\ndescription: ${definition.description}\ntools: ${tools}\n---\n${definition.body}`;
}

// 生成物の path（根からの相対）と中身の組。
export function agentOutputs(definition) {
  return [
    [`.claude/agents/${definition.id}.md`, renderClaudeAgent(definition)],
    [`.github/agents/${definition.id}.agent.md`, renderCopilotAgent(definition)],
  ];
}

// unattended-deny の前置き → 各 provider の deny の語。1 語なら前置き一致、2 語以上ならその並び（今の Copilot の一覧と同じ書き方）。
export function copilotDenyTool(prefix) {
  return prefix.includes(" ") ? `shell(${prefix})` : `shell(${prefix}:*)`;
}

export function claudeDisallowedTool(prefix) {
  return `Bash(${prefix}:*)`;
}

// 起動の役割 → 定義（launch-role が none のものは含めない）。
export function launchAgents(definitions) {
  const agents = {};
  for (const role of LAUNCH_ROLES.filter((item) => item !== "none")) {
    const owner = definitions.find((item) => item.launchRole === role);
    if (!owner) throw fail(`launch-role: ${role} の定義が harness/agents に無い`);
    agents[role] = owner;
  }
  return Object.freeze(agents);
}
