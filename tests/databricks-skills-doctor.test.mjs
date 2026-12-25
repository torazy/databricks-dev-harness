// 止める変数を子プロセスへ届けることと、doctor の global の公式 skill の検査。
// Databricks・利用者の本物の HOME には触れない。home と CLAUDE_CONFIG_DIR は一時フォルダーへ差し替え、
// 外部コマンドは偽物の runner だけで受ける。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import { doctorDatabricks, profileEnvironment } from "../tools/lib/databricks.mjs";

const CHECK_ID = "databricks-official-skills-global";
const OPT_OUT = ["DATABRICKS_AITOOLS_AUTO_INSTALL", "DATABRICKS_CLI_DISABLE_AGENT_FEATURES", "DATABRICKS_NOT_AN_AGENT"];
const CREDENTIALS = ["DATABRICKS_TOKEN", "DATABRICKS_HOST", "DATABRICKS_CLIENT_SECRET", "DATABRICKS_CLIENT_ID", "DATABRICKS_CONFIG_PROFILE"];
const success = (payload) => ({ ok: true, status: 0, stdout: JSON.stringify(payload), stderr: "" });
const pythonLike = (command) => /python|(^|[\\/])py(\.exe)?$/i.test(command);

function envValue(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}

async function tempDir(t, prefix) {
  const base = await realpath(tmpdir());
  const dir = await mkdtemp(join(base, prefix));
  t.after(async () => {
    assert.ok(dir.startsWith(`${base}${sep}`) && dir.slice(base.length + 1).startsWith(prefix));
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function put(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
}

const skillMd = (name, version) => `---\nname: ${name}\ndescription: "fixture"\nmetadata:\n  version: "${version}"\nparent: databricks-core\n---\n\n# ${name}\n`;

async function fixture(t) {
  const root = await tempDir(t, "harness-skills-doctor-root-");
  const home = await tempDir(t, "harness-skills-doctor-home-");
  t.mock.method(console, "log", () => {});
  await put(join(root, "harness.config.json"), { harnessVersion: "skills-doctor-test" });
  await put(join(root, "vendor/databricks-skills.lock.json"), { pinned: true });
  return { root, home };
}

// 想定した版の問い合わせと profile の一覧だけを受ける。aitools など想定外の外部コマンドは fail にする。
function runner() {
  const calls = [];
  const run = (command, args, execution) => {
    calls.push({ command, args, execution });
    if (args.includes("aitools")) assert.fail(`doctor は aitools を呼ばない: ${command} ${args.join(" ")}`);
    if (args.at(-1) === "--version" && pythonLike(command)) return { ...success({}), stdout: "Python 3.12.4" };
    if (args[0] === "-v") return { ...success({}), stdout: "Databricks CLI v1.6.0" };
    if (args[0] === "--version") return { ...success({}), stdout: `${command} 3.0.0` };
    if (args.slice(0, 2).join(" ") === "auth profiles") return success({ profiles: [] });
    assert.fail(`Unexpected external operation: ${command} ${args.join(" ")}`);
  };
  return { run, calls };
}

async function doctor(root, dependencies) {
  const previous = process.exitCode;
  try { return await doctorDatabricks(root, {}, dependencies); }
  finally { process.exitCode = previous; }
}

const check = (report) => {
  const found = report.checks.find((item) => item.id === CHECK_ID);
  assert.ok(found, `${CHECK_ID} の検査がある`);
  return found;
};

test("止める変数 AC-1: profileEnvironment() は自動導入を止める変数を残し、資格情報は落とす", (t) => {
  for (const name of OPT_OUT) envValue(t, name, "false");
  for (const name of CREDENTIALS) envValue(t, name, "SENSITIVE_SENTINEL");
  envValue(t, "DATABRICKS_CONFIG_FILE", "fixture-config");
  const env = profileEnvironment();
  for (const name of OPT_OUT) assert.equal(env[name], "false", `${name} は残る`);
  for (const name of CREDENTIALS) assert.ok(!(name in env), `${name} は落ちる`);
  assert.equal(env.DATABRICKS_CONFIG_FILE, "fixture-config");
});

test("止める変数 AC-1: 止める変数だけなら doctor の資格情報の検査は fail にならず、子プロセスにも届く", async (t) => {
  const { root, home } = await fixture(t);
  for (const name of CREDENTIALS) envValue(t, name, undefined);
  for (const name of OPT_OUT) envValue(t, name, "false");
  const fake = runner();
  const report = await doctor(root, { ...fake, home, env: {} });
  assert.equal(report.checks.find((item) => item.id === "credential-precedence").status, "pass");
  assert.ok(fake.calls.length > 0);
  for (const call of fake.calls) for (const name of OPT_OUT) assert.equal(call.execution.env[name], "false", `${call.command}: ${name}`);
});

test("doctor AC-2: global に何も無い時は pass で、見た物を書く", async (t) => {
  const { root, home } = await fixture(t);
  await put(join(root, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.1.0"));
  const result = check(await doctor(root, { ...runner(), home, env: {} }));
  assert.equal(result.status, "pass");
  assert.match(result.detail, /~\/\.claude\/skills: 0 databricks-\* skill/);
  assert.match(result.detail, /global release unknown/);
  assert.match(result.detail, /auto-install consent: no record/);
  assert.equal(result.remediation, undefined);
});

test("doctor AC-2: 案件と同名の global の skill があれば warn で、数・release・同意を書く", async (t) => {
  const { root, home } = await fixture(t);
  await put(join(home, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.2.61"));
  await put(join(home, ".claude/skills/databricks-only-global/SKILL.md"), skillMd("databricks-only-global", "0.2.61"));
  await put(join(home, ".claude/skills/other-skill/SKILL.md"), skillMd("other-skill", "1.0.0"));
  await put(join(home, ".databricks/aitools/skills/.state.json"), { release: "v0.2.61", skills: { "databricks-lakebase": "0.2.61" } });
  await put(join(home, ".databricks/aitools/auto-install.json"), { consented: true, opted_out: false });
  await put(join(root, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.1.0"));
  await put(join(root, ".claude/skills/databricks-core/SKILL.md"), skillMd("databricks-core", "0.1.0"));
  const result = check(await doctor(root, { ...runner(), home, env: {} }));
  assert.equal(result.status, "warn");
  assert.match(result.detail, /^1 global official Databricks skill\(s\) have the same name/);
  assert.match(result.detail, /2 databricks-\* skill\(s\)/);
  assert.match(result.detail, /global release v0\.2\.61/);
  assert.match(result.detail, /auto-install consent: consented/);
  assert.doesNotMatch(result.detail, /version mismatch/);
  assert.match(result.remediation, /DATABRICKS_DECISION_ADAPTER\.md/);
  assert.match(result.remediation, /DATABRICKS_AITOOLS_AUTO_INSTALL=false/);
  assert.match(result.remediation, /0\.2\.10/);
});

test("doctor AC-2: 同意を断った記録と壊れた .state.json は落とさずに書く", async (t) => {
  const { root, home } = await fixture(t);
  await put(join(home, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.2.61"));
  await put(join(home, ".databricks/aitools/skills/.state.json"), "{ not json");
  await put(join(home, ".databricks/aitools/auto-install.json"), { consented: false, opted_out: true });
  await put(join(root, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.1.0"));
  const result = check(await doctor(root, { ...runner(), home, env: {} }));
  assert.equal(result.status, "warn");
  assert.match(result.detail, /global release unknown \(unreadable \.state\.json\)/);
  assert.match(result.detail, /auto-install consent: opted out/);
});

test("doctor AC-2: CLAUDE_CONFIG_DIR があればその下の skills を読み、~/.claude/skills は読まない", async (t) => {
  const { root, home } = await fixture(t);
  const config = await tempDir(t, "harness-skills-doctor-config-");
  await put(join(config, "skills/databricks-apps/SKILL.md"), skillMd("databricks-apps", "0.2.61"));
  await put(join(home, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.2.61"));
  await put(join(root, ".claude/skills/databricks-apps/SKILL.md"), skillMd("databricks-apps", "0.1.0"));
  await put(join(root, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.1.0"));
  const result = check(await doctor(root, { ...runner(), home, env: { CLAUDE_CONFIG_DIR: config } }));
  assert.equal(result.status, "warn");
  assert.match(result.detail, /^1 global official Databricks skill/);
  assert.match(result.detail, /CLAUDE_CONFIG_DIR\/skills: 1 databricks-\* skill/);

  const other = check(await doctor(root, { ...runner(), home: await tempDir(t, "harness-skills-doctor-empty-"), env: { CLAUDE_CONFIG_DIR: config } }));
  assert.equal(other.status, "warn", "home を変えても CLAUDE_CONFIG_DIR の置き場を読む");
});

test("doctor AC-2: .state.json の版と SKILL.md の metadata.version が違えば食い違いを書く", async (t) => {
  const { root, home } = await fixture(t);
  await put(join(home, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.2.10"));
  await put(join(home, ".claude/skills/databricks-apps/SKILL.md"), skillMd("databricks-apps", "0.2.61"));
  await put(join(home, ".databricks/aitools/skills/.state.json"), {
    release: "v0.2.61",
    skills: { "databricks-lakebase": "0.2.61", "databricks-apps": "0.2.61" },
  });
  const result = check(await doctor(root, { ...runner(), home, env: {} }));
  assert.equal(result.status, "pass", "重ならなければ食い違いだけでは warn にしない");
  assert.match(result.detail, /version mismatch with \.state\.json: databricks-lakebase \(\.state\.json 0\.2\.61, SKILL\.md 0\.2\.10\)/);
  assert.doesNotMatch(result.detail, /databricks-apps \(/);
});

test("doctor AC-2: 新しい検査は CLI を呼ばず、外部コマンドは今までの版の問い合わせだけ", async (t) => {
  const { root, home } = await fixture(t);
  await put(join(home, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.2.61"));
  await put(join(home, ".databricks/aitools/skills/.state.json"), { release: "v0.2.61", skills: { "databricks-lakebase": "0.2.61" } });
  await put(join(root, ".claude/skills/databricks-lakebase/SKILL.md"), skillMd("databricks-lakebase", "0.1.0"));
  const fake = runner();
  const report = await doctor(root, { ...fake, home, env: {} });
  assert.equal(check(report).status, "warn");
  assert.equal(fake.calls.some((call) => call.args.includes("aitools") || call.args.includes("skills")), false);
  const databricksCalls = fake.calls.filter((call) => call.command === "databricks").map((call) => call.args.slice(0, 2).join(" "));
  assert.deepEqual(databricksCalls, ["-v", "auth profiles"]);
});

// cmd.exe を通る入口の PC の知らせ（要件 2026-12-17 の受入条件 9）。入口の PC かは、調べる関数を差し替えて渡す（実際の PATH・Volta に頼らない）。
test("doctor: cmd.exe を通る入口の PC の時だけ知らせを出し、検査の数も終了コードも変えない", async (t) => {
  const { root, home } = await fixture(t);
  const lines = [];
  console.log.mock.mockImplementation((line) => { lines.push(String(line)); });
  const run = async (cmdEntry, options = {}) => {
    const previous = process.exitCode;
    process.exitCode = undefined;
    lines.length = 0;
    try {
      const report = await doctorDatabricks(root, options, { ...runner(), home, env: {}, cmdEntry });
      return { report, exitCode: process.exitCode, text: lines.join("\n") };
    } finally { process.exitCode = previous; }
  };
  const execPath = "C:\\Program Files\\nodejs\\node.exe";
  const real = await run(() => ({ entry: false, reason: "same-file", found: execPath, execPath }));
  const entry = await run(() => ({ entry: true, reason: "volta-variable", found: null, execPath }));
  assert.equal(real.report.notices, undefined, "実体の PC では知らせが無い");
  assert.doesNotMatch(real.text, /cmd-entry/);
  assert.deepEqual(entry.report.notices.map((item) => item.id), ["cmd-entry"]);
  const detail = entry.report.notices[0].detail;
  assert.match(detail, /cmd\.exe を通る入口/);
  assert.match(detail, /止め/);
  assert.ok(detail.includes(execPath), "実体の node の場所");
  assert.match(detail, /Volta などはそのまま使い続けて構いません/);
  assert.match(entry.text, /^NOTE  cmd-entry: /m);
  // 検査の一覧・数・終了コードは同じ（知らせは pass・warn・fail に数えない）。
  assert.deepEqual(entry.report.checks, real.report.checks);
  assert.deepEqual(entry.report.summary, real.report.summary);
  assert.equal(entry.exitCode, real.exitCode);
  // --strict でも、知らせだけでは終了コードが変わらない。調べる関数が例外を出しても doctor は落ちない。
  const strictReal = await run(() => ({ entry: false, execPath }), { strict: true });
  const strictEntry = await run(() => ({ entry: true, execPath }), { strict: true });
  assert.equal(strictEntry.exitCode, strictReal.exitCode);
  const broken = await run(() => { throw new Error("x"); });
  assert.equal(broken.report.notices, undefined);
  assert.deepEqual(broken.report.checks, real.report.checks);
});
