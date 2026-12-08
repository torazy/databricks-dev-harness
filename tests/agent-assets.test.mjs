// 役割定義の正本 harness/agents と両 provider の生成物。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { agentAssets } from "../tools/lib/assets.mjs";
import {
  AGENT_TOOL_MAP, HARNESS_AGENTS_DIRECTORY, agentDefinitionsFromSources, agentOutputs, parseAgentDefinition, readAgentDefinitions,
  renderClaudeAgent, renderCopilotAgent,
} from "../tools/lib/agent-definitions.mjs";
import { exists, parseFrontmatter } from "../tools/lib/shared.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (text) => createHash("sha256").update(text).digest("hex");
const put = async (root, path, text) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };

// 移行前の手書きの 2 ファイルの sha256。生成物はこれと byte で一致させる（既存の案件の更新で差分を出さない）。
const LEGACY = {
  ".claude/agents/independent-verifier.md": "ea8b322d2f38c196f96e5ce5842ce366786ad7f0b8d3c521579f47a2c817a87e",
  ".github/agents/independent-verifier.agent.md": "a2483dd83ddfeacd1adb39e393b384f990b1961294fc4fd65512cbe9d7ae11aa",
};

async function tempRoot(t, prefix = "agent-assets-") {
  const base = await realpath(tmpdir()), directory = await mkdtemp(join(base, prefix));
  t.after(async () => { assert.ok(directory.startsWith(`${base}${sep}`)); await rm(directory, { recursive: true, force: true }); });
  return directory;
}

const definition = (id, fields = {}) => {
  const front = { id, description: "試験の定義。報告は日本語。", tools: "read, search", "launch-role": "none", ...fields };
  return `---\n${Object.entries(front).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${value}`).join("\n")}\n---\n\n本文\n`;
};

test("harness/agents に 3 役割があり、正本の場所は harness/agents", async () => {
  assert.equal(HARNESS_AGENTS_DIRECTORY, join(repo, "harness", "agents"));
  assert.deepEqual((await readdir(HARNESS_AGENTS_DIRECTORY)).sort(), ["implementer.md", "independent-verifier.md", "investigator.md"]);
  const definitions = readAgentDefinitions();
  assert.deepEqual(definitions.map((item) => item.id), ["implementer", "independent-verifier", "investigator"]);
  const byId = Object.fromEntries(definitions.map((item) => [item.id, item]));
  assert.equal(byId.implementer.launchRole, "implementer");
  assert.equal(byId["independent-verifier"].launchRole, "reviewer");
  assert.equal(byId.investigator.launchRole, "none");
  assert.deepEqual([...byId.implementer.tools], ["read", "search", "execute", "edit"]);
  assert.deepEqual([...byId.investigator.tools], ["read", "search", "execute"]);
  // independent-verifier の edit 欠落は今は直さない（人が決めること。canary で確かめる）。
  assert.deepEqual([...byId["independent-verifier"].tools], ["read", "search", "execute"]);
  for (const item of definitions) {
    assert.match(item.description, /報告は日本語/, item.id);
    assert.match(item.body, /日本語/, item.id);
  }
  // 正本は parseFrontmatter（1 行 1 つの key: value）でも同じ値に読める。
  for (const name of await readdir(HARNESS_AGENTS_DIRECTORY)) {
    const fields = parseFrontmatter(await readFile(join(HARNESS_AGENTS_DIRECTORY, name), "utf8"));
    assert.equal(`${fields.id}.md`, name);
    assert.ok(fields.description && fields.tools && fields["launch-role"], name);
  }
});

test("生成物は 6 ファイルで、リポジトリの .claude/agents・.github/agents と一致し、LF で書かれる", async () => {
  const definitions = readAgentDefinitions();
  const outputs = definitions.flatMap(agentOutputs);
  assert.deepEqual(outputs.map(([path]) => path).sort(), [
    ".claude/agents/implementer.md", ".claude/agents/independent-verifier.md", ".claude/agents/investigator.md",
    ".github/agents/implementer.agent.md", ".github/agents/independent-verifier.agent.md", ".github/agents/investigator.agent.md",
  ]);
  for (const [path, content] of outputs) {
    assert.ok(!content.includes("\r"), `${path}: LF`);
    assert.equal(await readFile(join(repo, path), "utf8"), content, `${path}: npm run agent-assets:sync で再生成する`);
  }
  assert.deepEqual(await agentAssets(repo), []);
});

test("independent-verifier の 2 ファイルは移行前と byte 単位で一致する", async () => {
  const verifier = readAgentDefinitions().find((item) => item.id === "independent-verifier");
  const outputs = Object.fromEntries(agentOutputs(verifier));
  for (const [path, hash] of Object.entries(LEGACY)) {
    assert.equal(sha(Buffer.from(outputs[path], "utf8")), hash, `${path}: 生成物が移行前と違う`);
    assert.equal(sha(await readFile(join(repo, path))), hash, `${path}: リポジトリのファイルが移行前と違う`);
  }
});

test("道具の写し: read→Read、search→Grep, Glob、execute→Bash、edit→Edit, Write。Copilot は語のまま。model は出さない", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(AGENT_TOOL_MAP).map(([key, value]) => [key, [...value]])), {
    read: ["Read"], search: ["Grep", "Glob"], execute: ["Bash"], edit: ["Edit", "Write"],
  });
  const item = parseAgentDefinition("sample.md", definition("sample", { tools: "edit, read, execute, search", "claude-skills": "review-work, build-work", "copilot-name": "Sample agent" }));
  const claude = renderClaudeAgent(item), copilot = renderCopilotAgent(item);
  assert.equal(claude, "---\nname: sample\ndescription: 試験の定義。報告は日本語。\ntools: Edit, Write, Read, Bash, Grep, Glob\nskills:\n  - review-work\n  - build-work\n---\n\n本文\n");
  assert.equal(copilot, "---\nname: Sample agent\ndescription: 試験の定義。報告は日本語。\ntools: [\"edit\", \"read\", \"execute\", \"search\"]\n---\n\n本文\n");
  assert.doesNotMatch(claude + copilot, /model:/);
  // copilot-name・claude-skills を省くと name は id、skills は出さない。CRLF の正本も LF で出す。
  const plain = parseAgentDefinition("plain.md", definition("plain").replaceAll("\n", "\r\n"));
  assert.equal(renderClaudeAgent(plain), "---\nname: plain\ndescription: 試験の定義。報告は日本語。\ntools: Read, Grep, Glob\n---\n\n本文\n");
  assert.match(renderCopilotAgent(plain), /^---\nname: plain\n/);
});

test("表に無い道具の語・id の重複・ファイル名との不一致・起動の役割の重複などはエラー（黙って落とさない）", () => {
  const rejects = (fileName, text, pattern) => assert.throws(() => parseAgentDefinition(fileName, text), (error) => error.code === "agent-definition-invalid" && pattern.test(error.message), `${fileName}: ${pattern}`);
  rejects("a.md", definition("a", { tools: "read, write" }), /表に無い道具の語 write/);
  rejects("a.md", definition("a", { tools: "Read" }), /表に無い道具の語 Read/);
  rejects("a.md", definition("a", { tools: "read, read" }), /重複/);
  rejects("b.md", definition("a"), /ファイル名と id が一致しない/);
  rejects("A.md", definition("A"), /id は英小文字/);
  rejects("a.md", definition("a", { "launch-role": "planner" }), /launch-role/);
  rejects("a.md", definition("a", { "launch-role": undefined }), /必須の欄 launch-role/);
  rejects("a.md", definition("a", { tools: undefined }), /必須の欄 tools/);
  rejects("a.md", definition("a", { model: "opus" }), /未知の欄 model/);
  rejects("a.md", definition("a", { "unattended-deny": "git push, rm;x" }), /unattended-deny/);
  rejects("a.md", definition("a", { description: "説明: 区切り" }), /description/);
  rejects("a.md", "---\nid: a\nid: a\n---\n\n本文\n", /重複/);
  rejects("a.md", "---\nid: a\ntools:\n  - read\n---\n\n本文\n", /1 行 1 つの key: value/);
  rejects("a.md", "本文だけ\n", /frontmatter/);
  rejects("a.md", definition("a").replace("本文\n", "\n"), /本文が空/);
  assert.throws(() => agentDefinitionsFromSources([{ fileName: "a.md", text: definition("a") }, { fileName: "a.md", text: definition("a") }]), /id に重複: a/);
  assert.throws(() => agentDefinitionsFromSources([
    { fileName: "a.md", text: definition("a", { "launch-role": "reviewer" }) },
    { fileName: "b.md", text: definition("b", { "launch-role": "reviewer" }) },
  ]), /launch-role: reviewer が複数の定義にある（a, b）/);
});

test("model-class は inherit か economy で、省略は inherit。知らない値と独立レビューの役割の economy はエラー。生成物には出さない", () => {
  const rejects = (fileName, text, pattern) => assert.throws(() => parseAgentDefinition(fileName, text), (error) => error.code === "agent-definition-invalid" && pattern.test(error.message), `${fileName}: ${pattern}`);
  assert.equal(parseAgentDefinition("a.md", definition("a")).modelClass, "inherit", "省略は inherit");
  assert.equal(parseAgentDefinition("a.md", definition("a", { "model-class": "inherit" })).modelClass, "inherit");
  assert.equal(parseAgentDefinition("a.md", definition("a", { "model-class": "economy", "launch-role": "implementer" })).modelClass, "economy");
  assert.equal(parseAgentDefinition("a.md", definition("a", { "model-class": "economy" })).modelClass, "economy", "launch-role: none も economy を書ける");
  for (const value of ["cheap", "Economy", "sonnet", "haiku", ""]) rejects("a.md", definition("a", { "model-class": value }), /model-class は inherit \/ economy/);
  rejects("a.md", definition("a", { "model-class": "economy", "launch-role": "reviewer" }), /launch-role: reviewer の定義の model-class は inherit だけ/);
  assert.equal(parseAgentDefinition("a.md", definition("a", { "model-class": "inherit", "launch-role": "reviewer" })).modelClass, "inherit");
  // 生成物の bytes は model-class の有無で変わらない（model: も出さない）。
  const plain = parseAgentDefinition("a.md", definition("a", { "launch-role": "implementer" }));
  const economy = parseAgentDefinition("a.md", definition("a", { "launch-role": "implementer", "model-class": "economy" }));
  assert.deepEqual(agentOutputs(economy), agentOutputs(plain));
  assert.doesNotMatch(agentOutputs(economy).map(([, content]) => content).join(""), /model/);
  // 正本: implementer だけが economy、独立レビューと調査は inherit。
  const byId = Object.fromEntries(readAgentDefinitions().map((item) => [item.id, item.modelClass]));
  assert.deepEqual(byId, { implementer: "economy", "independent-verifier": "inherit", investigator: "inherit" });
});

test("sync は 6 ファイルを作り、書き換え・削除は古さ・欠落として指摘し、正本に無い custom は消さず指摘もしない", async (t) => {
  const root = await tempRoot(t);
  await cp(HARNESS_AGENTS_DIRECTORY, join(root, "harness/agents"), { recursive: true });
  await put(root, ".claude/agents/custom.md", "案件独自の agent\n");
  await put(root, ".github/agents/custom.agent.md", "案件独自の agent\n");
  assert.equal((await agentAssets(root)).length, 6, "生成前はすべて欠落");
  assert.deepEqual(await agentAssets(root, true), []);
  assert.deepEqual(await agentAssets(root), []);
  for (const [path, hash] of Object.entries(LEGACY)) assert.equal(sha(await readFile(join(root, path))), hash, path);
  await put(root, ".claude/agents/implementer.md", "手で書き換えた\n");
  await rm(join(root, ".github/agents/investigator.agent.md"));
  assert.deepEqual(await agentAssets(root), [
    "Generated agent is stale: .claude/agents/implementer.md",
    "Generated agent is missing: .github/agents/investigator.agent.md",
  ]);
  assert.deepEqual(await agentAssets(root, true), []);
  assert.deepEqual(await agentAssets(root), []);
  assert.equal(await readFile(join(root, ".claude/agents/custom.md"), "utf8"), "案件独自の agent\n");
  assert.equal(await readFile(join(root, ".github/agents/custom.agent.md"), "utf8"), "案件独自の agent\n");
  // 正本が検査に通らない時は、何も書かずに例外（呼び出し側が指摘にする）。
  await put(root, ".claude/agents/implementer.md", "手で書き換えた\n");
  await put(root, "harness/agents/broken.md", definition("broken", { tools: "read, browse" }));
  await assert.rejects(agentAssets(root, true), /表に無い道具の語 browse/);
  assert.equal(await readFile(join(root, ".claude/agents/implementer.md"), "utf8"), "手で書き換えた\n");
  // harness/agents が無い案件では何もしない（必須ファイルの検査が見る）。
  const empty = await tempRoot(t, "agent-assets-empty-");
  assert.deepEqual(await agentAssets(empty), []);
  assert.equal(await exists(join(empty, ".claude/agents")), false);
});

test("harness:check（tools/harness.mjs check）が agent の古さ・欠落・正本の誤りを指摘し、custom は指摘しない", async (t) => {
  const root = await tempRoot(t, "agent-assets-check-");
  await cp(join(repo, "tools"), join(root, "tools"), { recursive: true });
  await cp(join(repo, "harness"), join(root, "harness"), { recursive: true });
  // skill の写しの照合（harness/skills がある時だけ動き、vendor 一式が要る）はこの試験の対象外なので外す。
  await rm(join(root, "harness/skills"), { recursive: true });
  await agentAssets(root, true);
  await put(root, ".claude/agents/custom.md", "案件独自の agent\n");
  await put(root, ".github/agents/custom.agent.md", "案件独自の agent\n");
  const check = () => spawnSync(process.execPath, [join(root, "tools/harness.mjs"), "check"], { cwd: root, encoding: "utf8", timeout: 120_000, env: { ...process.env, HARNESS_SESSION_ID: "", HARNESS_LOOP_ID: "" } });
  let run = check();
  // 写しは最小（README 等が無い）なので check 自体は失敗する。最後まで検査したうえで、agent の指摘が無いことだけを見る。
  assert.match(run.stderr, /^Harness check failed:\n/, run.stderr);
  assert.doesNotMatch(run.stderr, /Generated agent|Agent definition invalid|custom/, run.stderr);
  await put(root, ".github/agents/independent-verifier.agent.md", "古い写し\n");
  await rm(join(root, ".claude/agents/investigator.md"));
  run = check();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /- Generated agent is stale: \.github\/agents\/independent-verifier\.agent\.md/);
  assert.match(run.stderr, /- Generated agent is missing: \.claude\/agents\/investigator\.md/);
  assert.doesNotMatch(run.stderr, /custom/);
  await put(root, "harness/agents/investigator.md", definition("investigator", { tools: "read, fly" }));
  run = check();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /- Agent definition invalid: harness\/agents\/investigator\.md: 表に無い道具の語 fly/);
});
