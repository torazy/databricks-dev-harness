// hook に組み込んだ関門。hook は一時のコピーで起動する（tests/helpers/hook.mjs）。
// 確かめること: 対話は ask・無人は deny、今の deny は変わらない、配備の記録、大きさの検査、塞がる 39 件の題の形、PowerShell・cmd のヒアドキュメント、
// インタプリタへの文字列の段と、
// 止めすぎ (b)（パスの一部・下位コマンドの語・引数の databricks は規則 1 に数えない）と、pnpm・yarn・bun の組込みでない名前。
// 命令群の隠れた databricks は組にする・案件で守る場所を指す語と並ぶ下位コマンドの語は規則 1 に数える・配備の記録を書けない時は deny。
// databricks の組は素の語で常に作り、規則 1 は databricks が呼ばれうる時だけ数える・位置引数の素のフォルダー名も場所・
// 配備の記録を書けない時の理由の文。
import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { LIMITS, gateOf, gateOfShells, sizeOf } from "../tools/lib/command-gate.mjs";
import { CHECK_DIRECTORY, DEPLOYMENT_RECORDS, PLATFORM_REASON, deploymentFingerprint } from "../tools/lib/platform.mjs";
import { DETAILED_DEADLINE_MS } from "../tools/lib/hook-detailed.mjs";
import { EXPAND_CHUNK, FORCED_CUT_MARGIN, HARD_LIMIT_CHARS, HARD_LIMIT_TARGETS, HARD_LIMIT_TARGET_CHARS, POLICY_BUDGET_MS, PROTECTED_LOOP_REASON, RECORD_DEADLINE_MS, TARGET_LIMIT_TOOL, budgetFallback, budgetReason, commandFromInput, expandedLength, hardLimitReason, judgedExpandedLength, judgedInput, judgedLength, policyDecision, policyWithinBudget, targetLengthReason, targetLimitReason, toolCallOf } from "../tools/lib/hook-policy.mjs";
import { PRODUCT_CONFIG, assertAsked, assertDenied, assertNothing, decisionOf, hookFixture, invoke, invokeAsync, put, reasonOf, repository, shellPayload } from "./helpers/hook.mjs";
import { TITLE_FORMS } from "./fixtures/command-gate/title-forms.mjs";
import { DATABRICKS_HIDDEN, SUBCOMMAND_GUARDED } from "./fixtures/command-gate/review-forms.mjs";

const LOOP = { HARNESS_LOOP_ID: "loop-under-test" };
const DRIVE = { HARNESS_DRIVE_ID: "drive-S-1_01", HARNESS_DRIVE_TASK: "APP-01" };
// 時間の試験の上限。hook 全体を起動して測る試験は、host の時間切れ（10 秒）より 2 秒下の 8 秒で落とす。
// 全回帰（npm run test:harness）では他の試験と並んで走り、単独で約 3 秒の形が 5.3〜5.7 秒になった。負荷で揺れずに、10 秒の時間切れ
// （判定が捨てられて通る）に近づいたものは必ず落とすための値。hook 全体を収める 5 秒（10 秒の半分）は、単独で測った値で示す
// （tools/lib/hook-policy.mjs の HARD_LIMIT_CHARS の注記。各試験は t.diagnostic に測った時間を出す）。
const HOOK_GUARD_MS = 8000;
const short = text => JSON.stringify(text.length > 160 ? `${text.slice(0, 160)}…（${text.length} 字）` : text);
// claude は bash の形を Bash、PowerShell の形を PowerShell で、copilot は powershell で渡す。cmd は cmd のツール。
const providerOf = shell => (shell === "powershell" ? "copilot" : "claude");
// 細かい判定は通し、関門だけが止める形（題の形の 1 つ。git -c の設定の上書きで別名を作る）。
const GATED = "git -c alias.x='reset --hard' x";

// ---- 対話は ask、無人は deny を両方の形の JSON で返す。関門に当たらない入力は何も出さない ----
test("関門に当たる形は、対話では ask・無人（HARNESS_LOOP_ID・HARNESS_DRIVE_ID）では deny を、Claude Code と Copilot の両方の形の JSON で返す", async (t) => {
  const root = await hookFixture(t);
  const gated = GATED;
  for (const provider of ["claude", "copilot"]) {
    const shell = provider === "claude" ? "bash" : "powershell";
    const talk = invoke(root, provider, shellPayload(provider, shell, gated));
    assertAsked(talk, `${provider}: 対話`);
    // 理由の文に当たった語・印・書き直しの案内。
    assert.match(reasonOf(talk), /危険な語の組（git: git reset --hard）/, provider);
    assert.match(reasonOf(talk), /実行を設定する書き方/, provider);
    assert.match(reasonOf(talk), /承認を求めます。分けて単純な形で書き直せば自動で判定できます/, provider);
    for (const env of [LOOP, DRIVE]) {
      const alone = invoke(root, provider, shellPayload(provider, shell, gated), env);
      assertDenied(alone, `${provider}: ${Object.keys(env)[0]}`);
      assert.match(reasonOf(alone), /無人の実行では止めます/, provider);
    }
  }
  // 関門に当たらない入力（日常の形・読み切れる形の危険な語）は今どおり何も出さない（Claude Code は空、Copilot は {}）。
  for (const provider of ["claude", "copilot"]) {
    const shell = provider === "claude" ? "bash" : "powershell";
    for (const command of ["git status", "git push origin main", "npm run build", "pnpm build", "git commit -m \"git push --force の扱い\""]) {
      for (const env of [{}, LOOP]) assertNothing(invoke(root, provider, shellPayload(provider, shell, command), env), provider, `${provider}: ${command}`);
    }
  }
});

test("ask は無人の記録（work/hook-events）を書かず、drive の deny だけを書く", async (t) => {
  const root = await hookFixture(t);
  const events = join(root, "work/hook-events");
  const list = async () => (await readdir(events).catch(() => [])).sort();
  assertAsked(invoke(root, "claude", shellPayload("claude", "bash", GATED), { HARNESS_DRIVE_TASK: "APP-01" }), "対話");
  assert.deepEqual(await list(), []);
  assertDenied(invoke(root, "claude", shellPayload("claude", "bash", GATED), DRIVE), "drive");
  const written = await list();
  assert.equal(written.length, 1);
  const record = JSON.parse(await readFile(join(events, written[0]), "utf8"));
  assert.equal(record.driveId, DRIVE.HARNESS_DRIVE_ID);
  assert.match(record.reason, /無人の実行では止めます/);
});

// ---- 今の deny は変わらない。上限の外へ延ばしても none にならない ----
// 前に足して延ばす（後ろに足すと、閉じない引用・コメント・ヒアドキュメントの本文の中に入って数えられない形がある）。
const PAD = shell => (shell === "cmd" ? "true & " : "true; ").repeat(250);
// [シェル, 案件か, 今の deny の入力, 延ばした時に確実な組が見えるか]
const DENY_SAMPLES = [
  ["bash", false, "git push --force origin main", true],
  ["bash", false, "git reset --hard HEAD~1", true],
  ["bash", false, "databricks bundle deploy -t prod --profile PROD", true],
  ["powershell", false, "git push --force origin main", true],
  ["bash", true, "rm harness/router.json", true],
  ["powershell", true, "Remove-Item -Recurse -Force tools", true],
  // 確実な組の無い deny（旗まで見えない組）。延ばすと関門は対話では ask だが、上限の外でも今の細かい判定をかけるので deny（新旧の厳しい方）。
  ["bash", false, "databricks groups patch 123 --json x", false],
  ["bash", false, "find . -name \"*.ts\" -exec rm {} +", false],
  ["bash", false, "git checkout src/", false],
];

test("今の deny の入力は deny のまま、; true を足して上限の外へ延ばしても対話・無人とも deny（確実な組は関門の理由、それ以外は今の細かい判定の理由）", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  await put(product, "harness/router.json", "{}");
  for (const [shell, isProduct, command, certain] of DENY_SAMPLES) {
    const root = isProduct ? product : plain;
    const provider = providerOf(shell);
    const now = invoke(root, provider, shellPayload(provider, shell, command));
    assertDenied(now, `今の deny: ${command}`);
    const longer = `${PAD(shell)}${command}`;
    const talk = invoke(root, provider, shellPayload(provider, shell, longer));
    assertDenied(talk, `延ばした形（対話）: ${command}`);
    // 確実な組は関門が上限の外で決める。それ以外は関門の ask より今の細かい判定の deny が厳しいので、その理由（延ばす前と同じ文）になる。
    if (certain) assert.match(reasonOf(talk), /長すぎて判定できない。分けて実行する（segments が/, command);
    else assert.equal(reasonOf(talk), reasonOf(now), command);
    for (const env of [LOOP, DRIVE]) assertDenied(invoke(root, provider, shellPayload(provider, shell, longer), env), `延ばした形（${Object.keys(env)[0]}）: ${command}`);
  }
});

test("今の deny の試験の入力（固定の一覧）すべてを上限の外へ延ばしても、関門は何も決めないにならず、確実な組は対話でも deny", () => {
  const items = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/command-gate/deny-inputs.json", import.meta.url)), "utf8"));
  assert.ok(items.length > 1000, `一覧の件数 ${items.length}`);
  const wrong = [];
  for (const item of items) {
    const shell = item.shell ?? "bash";
    const product = item.fn === "productShellDenial" ? { frozen: item.frozen ?? [] } : null;
    const talk = gateOf(`${PAD(shell)}${item.text}`, { shell, product });
    const alone = gateOf(`${PAD(shell)}${item.text}`, { shell, product, unattended: true });
    if (!talk.oversize || talk.action === "none" || (talk.certain && talk.action !== "deny") || alone.action !== "deny") wrong.push(`${item.fn} ${item.kind} [${shell}] ${talk.action}/${alone.action} ${item.text.slice(0, 100)}`);
  }
  assert.deepEqual(wrong.slice(0, 20), [], `${wrong.length} 件`);
});

// ---- 配備の記録は、最終が ask・deny の時に書かれない ----
const DEV_HOST = "https://dev.cloud.databricks.com", PROD_HOST = "https://prod.cloud.databricks.com";
async function platformProject(t) {
  const root = await hookFixture(t, { product: true, schemas: true });
  await put(root, "databricks.yml", "bundle:\n  name: demo\ninclude:\n  - resources/*.yml\ntargets:\n  dev:\n    mode: development\n  prod:\n    mode: production\n");
  await put(root, "resources/job.yml", "resources:\n  jobs:\n    j:\n      name: j\n");
  await put(root, "AGENTS.md", "# x\n");
  await put(root, "platform.config.json", {
    schemaVersion: 1, platform: { id: "acme", version: "2026-10" },
    environments: [
      { id: "dev", role: "development", match: { workspaceHost: DEV_HOST }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: "agent" } },
      { id: "prod", role: "production", match: { workspaceHost: PROD_HOST, catalog: "prod_sales" }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: "human", route: "リリース手順書" } },
    ],
    targets: { dev: "dev", prod: "prod" },
    approval: { actor: "利用者", decidedAt: "2026-10-04T00:00:00Z", evidence: "work/evidence/platform/2026-10-04-decision.md", provenance: "human-decision-record" },
  });
  // 配備前の確認の合格の記録を置く（偽の databricks を通さない。platform-nested-bundle.test.mjs の passRecord と同じ形）。
  const fingerprint = await deploymentFingerprint(root, { target: "dev", profile: "DEV", vars: [] });
  await mkdir(join(root, CHECK_DIRECTORY), { recursive: true });
  await writeFile(join(root, CHECK_DIRECTORY, `${fingerprint}.json`), JSON.stringify({
    schemaVersion: 1, fingerprint, target: "dev", profile: "DEV", vars: [], environmentId: "dev", role: "development",
    observed: { workspaceHost: DEV_HOST, workspaceId: "1234", rootPath: "/Workspace/Users/a@x/.bundle/demo/dev", mode: "development", catalogs: ["dev_sales"], runAs: { kind: "user", name: "a@x" }, userName: "a@x" },
    checkedAt: new Date().toISOString(), executableOverride: false, result: "pass",
  }));
  return root;
}
const records = async root => (await readdir(join(root, DEPLOYMENT_RECORDS)).catch(() => [])).length;

test("配備の記録は、最終が通す時だけ書かれ、管理ファイルの判定の deny・関門の ask・無人の deny の時は書かれない", async (t) => {
  const root = await platformProject(t);
  const env = { DATABRICKS_CONFIG_PROFILE: "", DATABRICKS_HOST: "" };
  const deploy = "databricks bundle deploy -t dev --profile DEV";
  // 通す時は書かれる（今までどおり）。
  assertNothing(invoke(root, "claude", shellPayload("claude", "bash", deploy, { cwd: root }), env), "claude", "通す配備");
  assert.equal(await records(root), 1, "通す時は配備の記録を 1 件書く");
  // 今の経路: 配備の照合の後に管理ファイルの判定（productShellDenial）で deny になる形。
  const denied = invoke(root, "claude", shellPayload("claude", "bash", `${deploy} && rm AGENTS.md`, { cwd: root }), env);
  assertDenied(denied, "配備と管理ファイルの削除");
  assert.equal(await records(root), 1, "deny の時は記録しない");
  // 関門の ask（細かい判定は通す形。コメントの後ろの引用は読み切れない書き方）と、その形の無人の deny。
  const gated = `${deploy} # '`;
  assertAsked(invoke(root, "claude", shellPayload("claude", "bash", gated, { cwd: root }), env), "関門の ask");
  assert.equal(await records(root), 1, "ask の時は記録しない");
  assertDenied(invoke(root, "claude", shellPayload("claude", "bash", gated, { cwd: root }), { ...env, ...LOOP }), "無人の deny");
  assert.equal(await records(root), 1, "無人の deny の時は記録しない");
  // copilot（powershell）でも同じ。
  assertAsked(invoke(root, "copilot", shellPayload("copilot", "powershell", `${deploy} # x`, { cwd: root }), env), "copilot の ask");
  assertDenied(invoke(root, "copilot", shellPayload("copilot", "powershell", `${deploy}; Remove-Item AGENTS.md`, { cwd: root }), env), "copilot の deny");
  assert.equal(await records(root), 1, "copilot の ask・deny の時も記録しない");
  assertNothing(invoke(root, "copilot", shellPayload("copilot", "powershell", deploy, { cwd: root }), env), "copilot", "copilot の通す配備");
  assert.equal(await records(root), 2, "通す時は書く");
});

test("配備の記録を書けない時（記録のフォルダーがファイル）は、通す形の配備も deny にし、記録は残らない", async (t) => {
  const root = await platformProject(t);
  const env = { DATABRICKS_CONFIG_PROFILE: "", DATABRICKS_HOST: "" };
  const deploy = "databricks bundle deploy -t dev --profile DEV";
  // 記録のフォルダー（work/evidence/deployments）の場所にファイルを置いて、記録を書けなくする。
  await put(root, DEPLOYMENT_RECORDS, "not a directory");
  for (const [provider, shell] of [["claude", "bash"], ["copilot", "powershell"]]) {
    const result = invoke(root, provider, shellPayload(provider, shell, deploy, { cwd: root }), env);
    assertDenied(result, `${provider}: 記録を書けない配備`);
    assert.doesNotMatch(reasonOf(result), /読み切れない書き方|長すぎて/, provider);
    // 理由は配備の記録を書けなかった時の文（PLATFORM_REASON.record）。
    assert.ok(reasonOf(result).includes(PLATFORM_REASON.record), `${provider}: ${reasonOf(result)}`);
  }
  assert.equal((await readFile(join(root, DEPLOYMENT_RECORDS), "utf8")), "not a directory", "記録のフォルダーの場所のファイルはそのまま");
  assert.equal(await records(root), 0, "記録は無い");
});

// ---- 大きさの検査の 4 件を細かい判定の前で打ち切る。上限のすぐ内側でも hook 全体が時間の上限（HOOK_GUARD_MS）の内 ----
const MANY_COPY_TARGETS = `Copy-Item ${Array.from({ length: 300 }, (_, index) => `apps\\f${index}.ts`).join(",")} apps\\dst ${Array.from({ length: 300 }, (_, index) => `-Destination apps\\d${index}`).join(" ")}; Remove-Item harness\\router.json`;
const MANY_CD_TOUCH = `${Array.from({ length: 600 }, (_, index) => `cd d${index}; touch apps/x${index}`).join("; ")}; rm /p/harness/router.json`;
// [形の名前, シェル, コマンド]
const OVERSIZE_FORMS = [
  ["Copy-Item の写し先 300", "powershell", MANY_COPY_TARGETS],
  ["cd と touch 600 組", "bash", MANY_CD_TOUCH],
  ["長い /cygdrive のパス", "bash", `cd /cygdrive/c/${"a/".repeat(50000)} && npm run deploy`],
  ["閉じない { 4 万", "bash", "{".repeat(40000)],
  ["閉じない { 4 万と rm", "bash", `${"{".repeat(40000)}; rm harness/router.json`],
  ["echo の語 50 万", "bash", `echo ${"a ".repeat(500000)}`],
];

test("大きさの検査で受ける 4 件の題の形は、硬い上限の外なら deny、確実な組なら関門で deny、それ以外は締め切り付きの細かい判定と厳しい方（ask か deny）・無人では deny を、8 秒（host の 10 秒より下）の内に返す", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  await put(product, "harness/router.json", "{}");
  for (const root of [plain, product]) {
    for (const [item, shell, command] of OVERSIZE_FORMS) {
      const provider = providerOf(shell);
      const expected = gateOf(command, { shell, product: root === product ? { frozen: [] } : null });
      assert.equal(expected.oversize, true, item);
      const talk = invoke(root, provider, shellPayload(provider, shell, command));
      // 硬い上限（25 万字）の外（echo a を 50 万語）は、関門も細かい判定も走らせず deny。
      // 確実な組は関門が細かい判定の前で打ち切る（理由の文で確かめる）。それ以外は、細かい判定が通せば関門の ask、
      // 止めればその deny、締め切りを過ぎれば deny（上限の外でも今の判定より緩くしない）。
      if (command.length > HARD_LIMIT_CHARS) {
        assertDenied(talk, item);
        assert.equal(reasonOf(talk), hardLimitReason(command.length), item);
      } else if (expected.certain) {
        assertDenied(talk, item);
        assert.match(reasonOf(talk), /長すぎて判定できない。分けて実行する/, `${item}: ${talk.raw.slice(0, 200)}`);
      } else {
        assert.ok(["ask", "deny"].includes(decisionOf(talk)), `${item}: ${talk.raw.slice(0, 200)}`);
        if (decisionOf(talk) === "ask") assert.equal(reasonOf(talk), expected.reason, item);
      }
      assert.ok(talk.elapsed < HOOK_GUARD_MS, `${item}: ${talk.elapsed.toFixed(0)} ms`);
      const alone = invoke(root, provider, shellPayload(provider, shell, command), LOOP);
      assertDenied(alone, `${item}: 無人`);
      t.diagnostic(`${item}（${root === product ? "案件" : "案件でない"}）: 対話 ${decisionOf(talk)} ${talk.elapsed.toFixed(0)} ms、無人 ${alone.elapsed.toFixed(0)} ms`);
    }
  }
  // 案件の写し先の多い Copy-Item と cd・touch の多い形は管理ファイルの削除（確実な組）が見えるので対話でも deny。
  assertDenied(invoke(product, "copilot", shellPayload("copilot", "powershell", MANY_COPY_TARGETS)), "Copy-Item の写し先 300（案件）");
  assertDenied(invoke(product, "claude", shellPayload("claude", "bash", MANY_CD_TOUCH)), "cd と touch 600 組（案件）");
});

// ---- 関門と今の細かい判定を両方かけた時間（hook 全体）----
// 上限の内側の重い形（時間のかかる形）と、上限の外で細かい判定を締め切り付きで走らせる形。
const Q = "q".repeat(100), BS = "\\";
const VERDICT_BROKEN = { "work/approvals/S1/verdict-contract.json": "{broken" };
// [名前, シェル（unknown はシェルの分からない端末）, 案件か, 置くファイル, コマンド, provider]
const TIMED_FORMS = [
  // 凍結のパス（読めない承認）がある案件で、数字の長い並びと databricks と書き込みの語（COMMAND_REDIRECTION の 2 乗）。
  ["数字の並びと書込み 端末", "unknown", true, VERDICT_BROKEN, String.raw`cp a b; databricks \x41 ` + "1".repeat(19860), "claude"],
  ["数字の並びと書込み 端末 copilot", "unknown", true, VERDICT_BROKEN, String.raw`cp a b; databricks \x41 ` + "1".repeat(19860), "copilot"],
  ["数字の並びと書込み bash", "bash", true, VERDICT_BROKEN, String.raw`cp a b; databricks \x41 ` + "1".repeat(19860), "claude"],
  ["数字の並びと git push と書込み 端末", "unknown", true, VERDICT_BROKEN, String.raw`git push --force origin main; cp a b; databricks \x41 ` + "1".repeat(19820), "claude"],
  ["数字の並び 端末", "unknown", false, {}, "databricks " + "1".repeat(19900), "claude"],
  // リダイレクト・パスの一部・置き場・作業の根・sudo の旗の重い形。
  ["redirect×", "bash", false, {}, (">a" + Q + " 2> b ").repeat(70) + "src/databricks $X", "claude"],
  ["part×", "bash", false, {}, ("pytest src/" + Q + "/databricks -k jobs;").repeat(150), "claude"],
  ["binPath 長い", "bash", false, {}, "ls " + "a/".repeat(4000) + "bin/databricks $X", "claude"],
  ["WORK_ROOT ././", "bash", true, {}, "databricks fs cp -r dbfs:/x " + "./".repeat(9000) + "x --overwrite", "claude"],
  ["WORK_ROOT 多段", "bash", true, {}, ("databricks fs cp -r dbfs:/" + Q + " " + "./".repeat(30) + ". ;").repeat(60), "claude"],
  ["sudo 旗×", "bash", false, {}, ("sudo -E -n -h -i -s " + Q + " ").repeat(25) + "tools/databricks $X", "claude"],
  // 隣り合う語・置き場の重い形。
  ["adjacent× 案件", "bash", true, {}, ("ls src/" + Q + "/databricks jobs ").repeat(250), "claude"],
  ["binPath // 多", "bash", false, {}, "uv run .venv/bin" + "/".repeat(18000) + "databricks $X", "claude"],
  ["Scripts 深い", "bash", false, {}, "uv run " + "venv/".repeat(3000) + "Scripts/databricks $X", "claude"],
  ["PS adjacent×", "powershell", false, {}, ("uv run src" + BS + Q + BS + "databricks jobs $x;").repeat(150), "copilot"],
  // 上限の外（段 200 を超える）で、細かい判定を締め切り付きで走らせる形（関門は対話で ask、細かい判定が deny）。
  ["上限の外 -pPROD", "bash", false, {}, PAD("bash") + "uv run tools/databricks -pPROD bundle deploy -t prod", "claude"],
  ["上限の外 git checkout 案件", "bash", true, {}, PAD("bash") + "git checkout src/", "claude"],
  ["上限の外 端末 --debug=true", "unknown", false, {}, PAD("bash") + "uv run tools/databricks --debug=true bundle deploy -t prod", "claude"],
];

test("関門と今の細かい判定を両方かけても、上限の内側の重い形と上限の外の形で hook 全体が 8 秒（host の 10 秒より下）の内", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  const withVerdict = await hookFixture(t, { product: true });
  for (const [path, content] of Object.entries(VERDICT_BROKEN)) await put(withVerdict, path, content);
  for (const [name, shell, isProduct, files, command, provider] of TIMED_FORMS) {
    const root = Object.keys(files).length ? withVerdict : isProduct ? product : plain;
    const result = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }));
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${name}: ${result.elapsed.toFixed(0)} ms`);
    // 締め切りに掛からない（重い形でも締め切りの内に細かい判定が終わる）。
    assert.doesNotMatch(reasonOf(result), /秒の内に終わりませんでした/, name);
    t.diagnostic(`${name}: ${decisionOf(result)}、${result.elapsed.toFixed(0)} ms（${command.length} 字）`);
  }
  // 上限の外で細かい判定が deny にする形は、関門の ask ではなく deny（関門を組み込む前の hook と同じかそれ以上に厳しい）。
  for (const [name, shell, , , command, provider] of TIMED_FORMS.filter(([name]) => name.startsWith("上限の外"))) {
    const root = name.includes("案件") ? product : plain;
    assertDenied(invoke(root, provider, shellPayload(provider, shell, command, { cwd: root })), name);
  }
});

test("上限の外で細かい判定が締め切りを過ぎる形（閉じていない { を 8 万個。今の判定で 30 秒余り）は、対話でも 8 秒（host の 10 秒より下）の内に deny", async (t) => {
  const plain = await hookFixture(t);
  const command = "{".repeat(80000);
  const gate = gateOf(command, { shell: "bash" });
  assert.equal(gate.oversize, true);
  assert.equal(gate.action, "ask", "関門だけなら対話では ask（確実な組は無い）");
  for (const provider of ["claude", "copilot"]) {
    const shell = provider === "claude" ? "bash" : "unknown";
    const talk = invoke(plain, provider, shellPayload(provider, shell, command));
    assertDenied(talk, provider);
    assert.match(reasonOf(talk), new RegExp(`長すぎて判定できない。分けて実行する（大きさの上限の外の入力で、今の細かい判定が ${DETAILED_DEADLINE_MS / 1000} 秒の内に終わりませんでした）`), provider);
    // 締め切りの経路は時間の上限の内（他の時間の試験と同じ HOOK_GUARD_MS。単独では締め切り＋約 0.5 秒）。
    assert.ok(talk.elapsed < HOOK_GUARD_MS, `${provider}: ${talk.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${provider}: ${talk.elapsed.toFixed(0)} ms`);
  }
});

// ---- 入力の長さの硬い上限 ----
// 硬い上限が無いと、3MB 以上のコマンドで、関門の上限の外の走査（長さの上限が無い）と案件の 2 回の関門と worker の 2.5 秒で、hook 全体が 11〜13.5 秒
// （host の 10 秒を超えて通る）。関門を組み込む前の hook は同じ入力を 4.2 秒で deny。硬い上限の外は、関門も細かい判定も走らせずに deny する。
const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
// [名前, 長さから作る形, 関門を組み込む前の hook 全体の判定（tmp の比べの道具で測った。案件・凍結の読めない承認・端末ツール）]
const OVER_FORMS = [
  ["echo a…（関門を組み込む前の hook は通す）", length => `echo ${fill("a", length - 5)}`, "none"],
  ["a| の並び（関門を組み込む前の hook は 30 万字で 4.2 秒かけて通す）", length => `cp a b; ${fill("a|", length - 8)}`, "none"],
  ["閉じていない {（関門を組み込む前の hook は時間切れ）", length => fill("{", length), "時間切れ"],
  ["git checkout src/ と echo（関門を組み込む前の hook は案件で deny）", length => `git checkout src/; echo ${fill("a ", length - 24)}`, "deny"],
];

test("判定する文字列が硬い上限（HARD_LIMIT_CHARS）を 1 字でも超えたら、関門を組み込む前の hook が通した形も、対話・無人とも deny を返し、drive の deny は記録する", async (t) => {
  assert.equal(HARD_LIMIT_CHARS, 250000);
  const product = await hookFixture(t, { product: true });
  for (const [path, content] of Object.entries(VERDICT_BROKEN)) await put(product, path, content);
  const plain = await hookFixture(t);
  for (const [name, make, base] of OVER_FORMS) {
    // すぐ外（1 字超え。3 つのツールの形と案件・案件でない）と、400 万字（最も重かった案件の端末ツール）。
    for (const [length, tools, roots] of [[HARD_LIMIT_CHARS + 1, [["claude", "bash"], ["claude", "unknown"], ["copilot", "powershell"]], [product, plain]], [4_000_000, [["claude", "unknown"]], [product]]]) {
      const command = make(length);
      assert.equal(command.length, length, name);
      for (const [provider, shell] of tools) {
        for (const root of roots) {
          const label = `${name} ${length} 字 [${provider} ${shell}${root === product ? " 案件" : ""}]`;
          const talk = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }));
          assertDenied(talk, label);
          assert.equal(reasonOf(talk), hardLimitReason(length), label);
          assert.ok(talk.elapsed < HOOK_GUARD_MS, `${label}: ${talk.elapsed.toFixed(0)} ms`);
          t.diagnostic(`${label}: deny ${talk.elapsed.toFixed(0)} ms（関門を組み込む前の hook: ${base}）`);
        }
      }
    }
  }
  // 無人（HARNESS_LOOP_ID・HARNESS_DRIVE_ID）も deny。drive の deny は他の deny と同じく work/hook-events に記録する。
  const command = OVER_FORMS[0][1](HARD_LIMIT_CHARS + 1);
  assertDenied(invoke(plain, "claude", shellPayload("claude", "bash", command), LOOP), "loop");
  const drive = invoke(plain, "claude", shellPayload("claude", "bash", command), DRIVE);
  assertDenied(drive, "drive");
  const events = await readdir(join(plain, "work/hook-events"));
  assert.equal(events.length, 1);
  const record = JSON.parse(await readFile(join(plain, "work/hook-events", events[0]), "utf8"));
  assert.equal(record.driveId, DRIVE.HARNESS_DRIVE_ID);
  assert.equal(record.reason, hardLimitReason(command.length));
});

test("硬い上限で見る長さは判定する文字列（command・cmd・script と SQL の欄）で、ちょうど上限は止めず、Write などの本文は数えない", async (t) => {
  const plain = await hookFixture(t);
  const env = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const decide = (tool, args) => policyDecision(plain, { tool_name: tool, tool_input: args, cwd: plain }, { env, deadline: null });
  // ちょうど上限は硬い上限で止めない（関門の大きさの上限の外なので、関門と細かい判定の厳しい方。ここでは関門の ask）。1 字超えは deny。
  const inside = await decide("Bash", { command: `echo ${fill("a", HARD_LIMIT_CHARS - 5)}` });
  assert.equal(inside.hardLimit, false);
  assert.equal(inside.action, "ask");
  assert.match(inside.reason, /chars が 250000 で、上限 20000 を超えました/);
  const over = await decide("Bash", { command: `echo ${fill("a", HARD_LIMIT_CHARS - 4)}` });
  assert.equal(over.hardLimit, true);
  assert.equal(over.action, "deny");
  assert.equal(over.reason, hardLimitReason(HARD_LIMIT_CHARS + 1));
  // command・cmd・script は改行でつないだ長さ（つなぎの改行も数える）。
  const half = fill("a", HARD_LIMIT_CHARS / 2);
  assert.equal((await decide("run_in_terminal", { command: half, script: half })).hardLimit, true, "command と script の和（改行 1 字）");
  assert.equal(judgedLength("bash", {}, "x".repeat(10)), 10);
  // SQL の欄: シェルのツールと SQL のツールでは足す。SQL のツールの問合せだけでも上限を超えれば deny。
  assert.equal(judgedLength("bash", { query: "abc", sql: "de", statement: 1 }, "x"), 6);
  assert.equal(judgedLength("run_sql", { query: "abc" }, ""), 3);
  assert.equal(judgedLength("web_search", { query: "abc" }, ""), 0, "SQL でないツールの query は数えない");
  const sql = await decide("run_sql", { query: fill("select 1;", HARD_LIMIT_CHARS + 1) });
  assert.equal(sql.action, "deny");
  assert.equal(sql.hardLimit, true);
  // Write・Edit の本文（content・new_string）は関門も細かい判定も通らない（関門を組み込む前の hook と同じ扱い）ので数えない。
  for (const [tool, args] of [["Write", { file_path: "src/big.txt", content: fill("x", 4_000_000) }], ["Edit", { file_path: "src/a.ts", old_string: "a", new_string: fill("x", 4_000_000) }]]) {
    const decision = await decide(tool, args);
    assert.equal(decision.hardLimit, false, tool);
    assert.equal(decision.action, "none", tool);
  }
});

// 硬い上限のすぐ内側の最悪の形（関門の上限の外の走査が重い形、細かい判定が締め切りの近くまで走る形）。案件・凍結の読めない承認（関門 2 回）・
// 端末ツール（3 つの読み方）。この PC で単独に測った hook 全体の時間: a| の並び 3.4〜4.0 秒（細かい判定が締め切りの前後で終わり、
// ask か締め切りの deny）、改行の並び 2.9〜3.8 秒、閉じていない { 2.7 秒（締め切りで deny）、; の並び 1.4 秒。どれも 5 秒（hook の 10 秒の半分）の内。
// NFKC で広がる文字を広げた後の長さで上限のすぐ内側まで並べた形も含める（U+FDFA は 18 字、⒜・⑴ は 3 字、U+0130 は小文字で 2 字、
// 全角の ｜ は | になる）。単独で 0.6〜2.9 秒、同じ入力の hook を 16 本同時に起こして最も遅いもので 3.6 秒（閉じていない { を混ぜた形。締め切りで deny）。
const FDFA = String.fromCodePoint(0xFDFA);
const expandWhole = text => text.normalize("NFKC").toLowerCase().length;
// pre + unit×n + post の n を、元の長さと広げた後の長さの両方が limit の内で最大にした形。
function fitExpanded(pre, unit, post = "", limit = HARD_LIMIT_CHARS) {
  let low = 0, high = limit;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2), text = pre + unit.repeat(middle) + post;
    if (text.length <= limit && expandedLength(text) <= limit) low = middle; else high = middle - 1;
  }
  return pre + unit.repeat(low) + post;
}
// [名前, 長さから作る形, あり得る判定]。関門の大きさの上限の外の形は ask か deny。U+FDFA の塊は元の長さが関門の上限（2 万字）の内なので、
// 関門の印が無ければ何も決めない（関門を組み込む前の hook も何も決めない）。
const ASK_OR_DENY = ["ask", "deny"];
const INSIDE_HARD_FORMS = [
  ["a| の並び", length => `cp a b; ${fill("a|", length - 8)}`, ASK_OR_DENY],
  ["改行の並び", length => `cp a b\n${fill("a\n", length - 7)}`, ASK_OR_DENY],
  ["閉じていない {", length => fill("{", length), ASK_OR_DENY],
  ["U+FDFA の塊（元は関門の大きさの上限 2 万字の内）", length => fitExpanded("cp a b; ", FDFA, "", length), ["none"]],
  ["databricks と U+FDFA の塊", length => fitExpanded("cp a b; databricks ", FDFA, "", length), ["ask"]],
  ["引用の中の rm と U+FDFA（規則 2）", length => fitExpanded('cp a b; x "rm ', FDFA, ' tools/agent-hook.mjs"', length), ["ask"]],
  ["U+FDFA と | の並び", length => fitExpanded("cp a b; ", `${FDFA}|`, "", length), ASK_OR_DENY],
  ["U+FDFA と閉じていない { の並び", length => fitExpanded("", `${FDFA}{`, "", length), ASK_OR_DENY],
  ["⒜ の並び", length => fitExpanded("cp a b; ", "⒜", "", length), ASK_OR_DENY],
  ["U+0130 の並び（小文字で 2 字）", length => fitExpanded("cp a b; ", "İ", "", length), ASK_OR_DENY],
  ["a と全角の ｜ の並び", length => fitExpanded("cp a b; ", "a｜", "", length), ASK_OR_DENY],
  // - で始まりパスを外すとランナーの名前になる語の並び。関門の上限の外の走査（runnerAt・nextPositional・
  // nodeRunAt・scriptCall）が語ごとに末尾まで旗として読み飛ばし、語の数の 2 乗だった（git push --force の後ろに -/bun を並べると 16.5〜24 秒で host の 10 秒を超えて通る。関門を組み込む前の hook は deny 0.6 秒）。
  ["git push --force と -/bun の並び", length => `git push --force origin main; ${fill("-/bun ", length - 30)}`, ["deny"]],
  ["-/bun の並び", length => `cp a b; ${fill("-/bun ", length - 8)}`, ASK_OR_DENY],
  ["-/node -- の並び（node --run を探す読み飛ばし）", length => `cp a b; ${fill("-/node -- ", length - 8)}`, ASK_OR_DENY],
  ["-/make -- の並び（普通の語でもあるランナー）", length => `cp a b; ${fill("-/make -- ", length - 8)}`, ASK_OR_DENY],
  ["-./bun --run の並び", length => `cp a b; ${fill("-./bun --run ", length - 8)}`, ASK_OR_DENY],
];

test("硬い上限のすぐ内側の最悪の形（広げた後の長さで内側の形を含む）でも、案件・凍結の読めない承認・端末ツールで hook 全体が 8 秒（host の 10 秒より下）の内", async (t) => {
  const root = await hookFixture(t, { product: true });
  for (const [path, content] of Object.entries(VERDICT_BROKEN)) await put(root, path, content);
  for (const [name, make, expected] of INSIDE_HARD_FORMS) {
    const command = make(HARD_LIMIT_CHARS);
    // すぐ内側: 元の長さか広げた後の長さの大きい方が、上限から 1 単位（最大 18 字）以内。
    const measured = Math.max(command.length, expandedLength(command));
    assert.ok(measured <= HARD_LIMIT_CHARS && measured > HARD_LIMIT_CHARS - 40, `${name}: ${command.length} 字、広げて ${expandedLength(command)} 字`);
    // 塊ごとに数えた長さは、全体を広げた長さ以上（ASCII の無い並びを切った所ごとに FORCED_CUT_MARGIN を足す）。
    const whole = expandWhole(command), counted = expandedLength(command);
    assert.ok(counted >= whole && counted <= whole + FORCED_CUT_MARGIN * Math.ceil(command.length / EXPAND_CHUNK), `${name}: ${counted} と ${whole}`);
    const result = invoke(root, "claude", shellPayload("claude", "unknown", command, { cwd: root }));
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.ok(expected.includes(decisionOf(result)), `${name}: ${decisionOf(result)} ${result.raw.slice(0, 200)}`);
    assert.doesNotMatch(reasonOf(result), /硬い上限/, name);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${name}: ${result.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${name}: ${decisionOf(result)}、${result.elapsed.toFixed(0)} ms（${command.length} 字、広げて ${expandedLength(command)} 字）`);
  }
});

// ---- 硬い上限を、判定の中で文字列を広げる処理（NFKC と小文字）の後の長さでも数える ----
// 硬い上限は NFKC の前の長さを数え、関門（danger-words.mjs の normalizeText・databricksScope）は NFKC の後を走査する。
// U+FDFA（NFKC で 18 字）を 249,950 字並べると 450 万字になり、案件・凍結の読めない承認・端末ツールで hook 全体が単独 8.4〜9.2 秒、
// 16 本並べて 11.0〜11.5 秒（関門を組み込む前の hook は 0.8〜1.3 秒で deny）。

test("広げた後の長さは塊ごとに NFKC と小文字をかけて足し、ASCII の前で切れば全体を広げた長さと同じ、ASCII の無い並びを切った時は数えすぎる側に倒れる", () => {
  assert.equal(EXPAND_CHUNK, 4096);
  assert.equal(FORCED_CUT_MARGIN, 3);
  // 1 字が最も広がるのは U+FDFA の 18 字、小文字では U+0130 の 2 字（判定の中の広げる処理の倍率）。
  assert.equal(expandWhole(FDFA), 18);
  assert.equal(expandWhole("İ"), 2);
  assert.equal(expandedLength(FDFA.repeat(100)), 1800);
  assert.equal(expandedLength("cp a b; " + "⒜".repeat(10)), 8 + 30);
  // 切れ目で失われうる合成の数の上限: 1 つの基底の文字に合成されるのは、正準分解の最大の長さ（4 字。U+1F82）から 1 を引いた 3 つ。
  assert.equal([..."ᾂ".normalize("NFD")].length, FORCED_CUT_MARGIN + 1);
  // 決まった種の乱数で、結合文字・ハングルの字母・合成済みの字・広がる字・サロゲートの組を混ぜた文字列を作る。
  let seed = 20261120;
  const random = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const POOL = ["́", "̀", "̂", "̈", "̓", "̣", "ͅ", "̧", "゙", "ﾞ", "ｶ", "か", "ᄀ", "ᅡ", "ᆨ", "가",
    "ᾂ", "ệ", "Å", "Å", "İ", FDFA, "⒜", "㌀", "\u{1D400}", "\u{1D7CE}", "ಿ", "ೕ", "ෙ", "ා", "Σ", "ͅ"];
  const ASCII = ["a", "e", "E", "I", " ", "|", ";", "{"];
  for (let round = 0; round < 3000; round += 1) {
    // ASCII を 1 つ置いた後に結合文字などを 0〜2 個。塊は 6 字以上なので、切れ目は必ず ASCII の前（全体と同じ長さ）。
    let withAscii = "";
    for (let unit = random(30) + 1; unit > 0; unit -= 1) { withAscii += ASCII[random(ASCII.length)]; for (let k = random(3); k > 0; k -= 1) withAscii += POOL[random(POOL.length)]; }
    const chunk = 6 + random(10);
    assert.equal(expandedLength(withAscii, Infinity, { chunk }), expandWhole(withAscii), `ASCII の前で切る [${chunk}] ${JSON.stringify(withAscii)}`);
    // ASCII の少ない並び（塊の大きさで切ることがある）。数えた長さは全体を広げた長さ以上（上限の判定で数えすぎる側に倒れる）。
    let mixed = "";
    for (let unit = random(40) + 1; unit > 0; unit -= 1) mixed += random(8) ? POOL[random(POOL.length)] : ASCII[random(ASCII.length)];
    const small = 1 + random(6);
    const counted = expandedLength(mixed, Infinity, { chunk: small });
    const whole = expandWhole(mixed);
    assert.ok(counted >= whole, `数えすぎる側 [${small}] ${JSON.stringify(mixed)}: ${counted} < ${whole}`);
    assert.ok(counted <= whole + 2 * FORCED_CUT_MARGIN * Math.ceil(mixed.length / small), `誤差は切れ目ごとに有界 [${small}] ${JSON.stringify(mixed)}: ${counted} と ${whole}`);
  }
  // 上限を超えた時点で数えるのをやめる（入力の全体を広げない）。返す値は上限より大きく、上限＋1 つの塊の広がりの内。
  const huge = FDFA.repeat(1_000_000);
  const stopped = expandedLength(huge, HARD_LIMIT_CHARS);
  assert.ok(stopped > HARD_LIMIT_CHARS && stopped <= HARD_LIMIT_CHARS + EXPAND_CHUNK * 18 + FORCED_CUT_MARGIN, `${stopped}`);
  // 判定する文字列（コマンドと SQL の欄）の和で数え、上限を超えた所で打ち切る。SQL でないツールの query は数えない。
  assert.equal(judgedExpandedLength("bash", { query: FDFA, sql: "ab", statement: 1 }, "x"), 1 + 18 + 2);
  assert.equal(judgedExpandedLength("web_search", { query: FDFA }, ""), 0);
  assert.ok(judgedExpandedLength("run_sql", { query: FDFA.repeat(20000) }, "") > HARD_LIMIT_CHARS);
});

test("広げた後の長さが硬い上限を 1 字でも超えたら、元の長さが上限の内でも、対話・無人とも関門も細かい判定も走らせずに deny（ちょうど上限は止めない）", async (t) => {
  const plain = await hookFixture(t);
  const env = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const decide = (tool, args, extra = env) => policyDecision(plain, { tool_name: tool, tool_input: args, cwd: plain }, { env: extra, deadline: null });
  // 広げてちょうど上限（"echo " の 5 字＋（U+FDFA×99 と空白）×n＋a×m）は硬い上限で止めない。1 字超えは deny（理由は広げた長さで超えたこと）。
  // 空白（ASCII）で切れるので、塊ごとに数えた長さは全体を広げた長さと同じ。
  const unit = `${FDFA.repeat(99)} `, units = Math.floor((HARD_LIMIT_CHARS - 5) / expandWhole(unit));
  const exact = `echo ${unit.repeat(units)}${"a".repeat(HARD_LIMIT_CHARS - 5 - units * expandWhole(unit))}`;
  assert.equal(expandWhole(exact), HARD_LIMIT_CHARS);
  assert.equal(expandedLength(exact), HARD_LIMIT_CHARS);
  assert.equal((await decide("Bash", { command: exact })).hardLimit, false);
  const over = `${exact}a`;
  for (const [label, extra] of [["対話", env], ["loop", { ...env, ...LOOP }], ["drive", { ...env, ...DRIVE }]]) {
    const decision = await decide("Bash", { command: over }, extra);
    assert.equal(decision.action, "deny", label);
    assert.equal(decision.hardLimit, true, label);
    assert.equal(decision.reason, hardLimitReason(over.length, true), label);
  }
  assert.ok(over.length < LIMITS.chars, "元の長さは関門の大きさの上限（2 万字）の内");
  // SQL の欄の広がりも数える。
  const sql = await decide("run_sql", { query: `select '${FDFA.repeat(Math.ceil(HARD_LIMIT_CHARS / 18))}'` });
  assert.equal(sql.action, "deny");
  assert.equal(sql.hardLimit, true);
  // NFKC で広がる形（U+FDFA を 249,950 字。関門を組み込む前の hook は 0.8〜1.3 秒で deny）を hook 全体で: 案件・凍結の読めない承認・端末ツールと、Bash・PowerShell。
  const product = await hookFixture(t, { product: true });
  for (const [path, content] of Object.entries(VERDICT_BROKEN)) await put(product, path, content);
  const review = `git checkout src/; cp a b; ${fill(FDFA, 249950 - 27)}`;
  for (const [provider, shell] of [["claude", "unknown"], ["claude", "bash"], ["copilot", "powershell"]]) {
    for (const [label, extra] of [["対話", {}], ["無人", LOOP]]) {
      const result = invoke(product, provider, shellPayload(provider, shell, review, { cwd: product }), extra);
      assertDenied(result, `${provider} ${shell} ${label}`);
      assert.equal(reasonOf(result), hardLimitReason(review.length, true), `${provider} ${shell} ${label}`);
      assert.ok(result.elapsed < HOOK_GUARD_MS, `${provider} ${shell} ${label}: ${result.elapsed.toFixed(0)} ms`);
      t.diagnostic(`NFKC で広がる形 [${provider} ${shell} ${label}]: deny ${result.elapsed.toFixed(0)} ms`);
    }
  }
});

test("締め切りと時間の値は、host の時間切れ（10 秒）より十分下（細かい判定の締め切り 2.5 秒以下、時間の試験は 8 秒で落とす）", () => {
  assert.ok(DETAILED_DEADLINE_MS <= 2500, `DETAILED_DEADLINE_MS ${DETAILED_DEADLINE_MS}`);
  assert.ok(DETAILED_DEADLINE_MS > 0);
  assert.equal(HOOK_GUARD_MS, 8000);
  assert.ok(HOOK_GUARD_MS < 10000, "host の時間切れより下で落とす");
  // 締め切りの経路は、締め切り＋起動と関門（単独で 0.5〜1 秒）が時間の試験の上限の内に収まる値。
  assert.ok(DETAILED_DEADLINE_MS * 2 <= HOOK_GUARD_MS - 2000, "締め切りの 2 倍でも 8 秒より 2 秒下");
  assert.equal(HARD_LIMIT_CHARS, 250000);
});

test("hook は標準入力の UTF-8 を塊の境目（64KB）で割らずに読む（多バイト文字が境目をまたいでも、コマンドの長さは変わらない）", async (t) => {
  const plain = await hookFixture(t);
  // 3 バイトの「あ」を硬い上限の外まで並べる（65536 は 3 で割り切れないので、塊の境目で文字が割れる）。理由の文の字数で、読んだ長さを確かめる。
  const command = `echo ${"あ".repeat(HARD_LIMIT_CHARS)}`;
  for (const provider of ["claude", "copilot"]) {
    const result = invoke(plain, provider, shellPayload(provider, "bash", command));
    assertDenied(result, provider);
    assert.equal(reasonOf(result), hardLimitReason(command.length), provider);
    assert.doesNotMatch(reasonOf(result), /�/, provider);
  }
});

// ---- 判定全体の時間の予算（超えたら deny にする）----
// 判定の全体（関門・細かい判定・管理ファイルの判定）を子プロセスで走らせ、hook の起動から POLICY_BUDGET_MS を過ぎたら子を kill して deny。
// 形ごとの直しに頼らずに止まる側に倒れることを、写しの tools/lib の判定の関数を無限ループに置き換えて確かめる（本番の入力や環境変数からは遅くできない）。

test("時間の予算・締め切り・硬い上限の値の関係（予算は細かい判定の締め切りより十分長く、予算を過ぎてからの後始末を足しても時間の試験の 8 秒と host の 10 秒より下）", () => {
  assert.equal(POLICY_BUDGET_MS, 6000);
  assert.equal(HOOK_GUARD_MS, 8000);
  // 上限のすぐ内側の重い形は、起動と関門（単独で 1 秒前後）＋細かい判定の締め切りで終わる。予算はそれより 2 秒以上長い（予算の内に終わる入力の判定を変えない）。
  assert.ok(DETAILED_DEADLINE_MS + 2000 <= POLICY_BUDGET_MS, `締め切り ${DETAILED_DEADLINE_MS} と予算 ${POLICY_BUDGET_MS}`);
  // 予算を過ぎてから deny を書いて終わるまで（判定の子の kill と process.exit）の余裕を 2 秒残して、時間の試験の上限の内。
  assert.ok(POLICY_BUDGET_MS + 2000 <= HOOK_GUARD_MS, `予算 ${POLICY_BUDGET_MS}`);
  assert.ok(POLICY_BUDGET_MS <= 10000 - 4000, "host の時間切れより 4 秒以上下");
  // 予算の外の記録の補助の締め切りは、予算より後で、時間の試験の上限より 1 秒・host の時間切れより 3 秒以上前
  // （hook の時計は node の起動の後に始まるので、起動の分（負荷の下で 0.5 秒前後）を残す）。
  assert.equal(RECORD_DEADLINE_MS, 7000);
  assert.ok(POLICY_BUDGET_MS < RECORD_DEADLINE_MS);
  assert.ok(RECORD_DEADLINE_MS + 1000 <= HOOK_GUARD_MS, `記録の締め切り ${RECORD_DEADLINE_MS}`);
  assert.ok(RECORD_DEADLINE_MS <= 10000 - 3000, "host の時間切れより 3 秒以上下");
  assert.equal(HARD_LIMIT_CHARS, 250000);
  assert.equal(budgetReason(), "判定が時間の予算（6 秒）の内に終わらなかった。分けて実行する。");
});

test("予算を過ぎた時の判定は、案件・無人・コマンドか SQL のあるツールでは deny、ハーネス本体の対話でコマンドも SQL も無いツールだけ警告して続ける", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const of = (root, tool, args, env = none) => budgetFallback(root, { tool_name: tool, tool_input: args, cwd: root }, env);
  const cases = [
    [product, "Bash", { command: "git status" }, none, "deny"],
    [product, "Write", { file_path: "src/a.ts", content: "x" }, none, "deny"],
    [plain, "Bash", { command: "git status" }, none, "deny"],
    [plain, "run_in_terminal", { command: "ls" }, none, "deny"],
    [plain, "run_sql", { query: "select 1" }, none, "deny"],
    [plain, "Write", { file_path: "src/a.ts", content: "x" }, { ...none, HARNESS_LOOP_ID: "L1" }, "deny"],
    [plain, "Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }, { ...none, HARNESS_DRIVE_ID: "D1" }, "deny"],
    [plain, "Write", { file_path: "src/a.ts", content: "x" }, none, "none"],
    [plain, "Edit", { file_path: "tools/lib/command-gate.mjs", old_string: "a", new_string: "b" }, none, "none"],
  ];
  for (const [root, tool, args, env, expected] of cases) {
    const decision = of(root, tool, args, env);
    const label = `${root === product ? "案件" : "ハーネス本体"} ${tool} ${JSON.stringify(env)}`;
    assert.equal(decision.action, expected, label);
    assert.equal(decision.budgetExceeded, true, label);
    if (expected === "deny") assert.equal(decision.reason, budgetReason(), label);
    else assert.match(decision.warnings[0], /時間の予算（6 秒）の内に終わりませんでした（ハーネス本体の対話で、コマンドの無いツールのため続行）/, label);
  }
  // 形の壊れた入力は deny。
  assert.equal(budgetFallback(plain, { tool_name: "Bash", tool_input: { command: "" } }, none).action, "deny");
  // 予算を使い切った時（hook の起動から予算を過ぎている）は、子の結果を待たずに予算の判定を返す。
  const over = await policyWithinBudget(product, { tool_name: "Bash", tool_input: { command: "git status" }, cwd: product }, { env: none, budget: 1, now: () => 1000 });
  assert.equal(over.action, "deny");
  assert.equal(over.budgetExceeded, true);
  assert.equal(over.reason, budgetReason(1));
});

test("予算の内に終わる入力では、子プロセスで走らせた判定（policyWithinBudget）は同じ process の判定（policyDecision）と同じ判定・理由・対象", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const big = fill("x", 2_000_000);
  const inputs = [
    [plain, "Bash", { command: "git status" }, none],
    [plain, "Bash", { command: "git push --force origin main" }, none],
    [plain, "Bash", { command: GATED }, none],
    [plain, "Bash", { command: GATED }, { ...none, HARNESS_LOOP_ID: "L1" }],
    [product, "Bash", { command: "rm harness/router.json" }, none],
    [product, "Write", { file_path: "AGENTS.md", content: "x" }, none],
    [product, "Write", { file_path: "src/a.ts", content: "x" }, none],
    [plain, "run_sql", { query: "DROP TABLE x" }, none],
    [plain, "Bash", { command: `echo ${fill("a", HARD_LIMIT_CHARS)}` }, none],
    // 子へは判定に使わない大きな欄（content・old_string・new_string）を除いて渡す。対象の欄（edits の path・apply_patch の本文）は残す。
    [product, "Write", { file_path: "tools/agent-hook.mjs", content: big }, none],
    [product, "Write", { file_path: "src/a.ts", content: big }, none],
    [product, "Edit", { file_path: "harness/router.json", old_string: big, new_string: "b" }, none],
    [product, "MultiEdit", { file_path: "src/a.ts", edits: [{ old_string: big, new_string: "b" }, { path: "AGENTS.md", old_string: "a", new_string: "b" }] }, none],
    [product, "apply_patch", { input: "*** Begin Patch\n*** Update File: .claude/settings.json\n@@\n-a\n+b\n*** End Patch" }, none],
    [product, "apply_patch", { input: "*** Begin Patch\n*** Add File: src/b.ts\n+b\n*** End Patch" }, none],
    [product, "Write", { file_path: "src/a.ts", content: "x" }, { ...none, HARNESS_LOOP_ID: "L1" }],
    [plain, "Edit", { file_path: "tools/lib/command-gate.mjs", old_string: big, new_string: "b" }, { ...none, HARNESS_LOOP_ID: "L1" }],
  ];
  for (const [root, tool, args, env] of inputs) {
    for (const input of [{ tool_name: tool, tool_input: args, cwd: root }, { toolName: tool.toLowerCase(), toolArgs: JSON.stringify(args), cwd: root }]) {
      const direct = await policyDecision(root, input, { env });
      const budgeted = await policyWithinBudget(root, input, { env, now: () => 0 });
      const label = `${tool} ${short(JSON.stringify(args))}${input.toolArgs ? "（copilot の文字列の引数）" : ""}`;
      assert.equal(budgeted.budgetExceeded, undefined, label);
      assert.deepEqual({ action: budgeted.action, reason: budgeted.reason, hardLimit: budgeted.hardLimit, tool: budgeted.tool, targets: budgeted.targets, command: budgeted.command },
        { action: direct.action, reason: direct.reason, hardLimit: direct.hardLimit, tool: direct.tool, targets: direct.targets, command: direct.command }, label);
    }
  }
});

test("子へ渡す入力は、判定で読む引数の欄（コマンド・SQL・対象のパス・apply_patch の本文）と上の階の欄を残し、判定に使わない大きな欄を除く", () => {
  const slim = judgedInput({ tool_name: "MultiEdit", cwd: "/p", session_id: "s", tool_input: { file_path: "a.ts", content: "c", old_string: "o", new_string: "n", edits: [{ path: "b.ts", old_string: "o", new_string: "n" }, "c.ts"], extra: "e" } });
  assert.deepEqual(slim, { tool_name: "MultiEdit", cwd: "/p", session_id: "s", tool_input: { file_path: "a.ts", edits: [{ path: "b.ts" }, "c.ts"] } });
  // copilot の文字列の引数は読んでから除く。読めない文字列（コマンドとみなす）・形の壊れた入力はそのまま。
  assert.deepEqual(judgedInput({ toolName: "create", toolArgs: JSON.stringify({ path: "a.ts", content: "c" }) }), { toolName: "create", toolArgs: { path: "a.ts" } });
  assert.deepEqual(judgedInput({ toolName: "bash", toolArgs: "git status" }), { toolName: "bash", toolArgs: "git status" });
  assert.deepEqual(judgedInput({ tool_name: "Bash", tool_input: ["x"] }), { tool_name: "Bash", tool_input: ["x"] });
  assert.equal(judgedInput(null), null);
  // 使わない方の欄（toolArgs がある時の tool_input）は渡さない。
  assert.deepEqual(judgedInput({ toolName: "bash", toolArgs: { command: "ls" }, tool_input: { content: "big" } }), { toolName: "bash", toolArgs: { command: "ls" } });
  for (const [command, args] of [["git status", { command: "git status", content: "x" }], ["a\nb", { cmd: "a", script: "b" }]]) {
    assert.equal(commandFromInput(judgedInput({ tool_name: "Bash", tool_input: args })), command);
  }
});

// 写しの tools/lib の判定の関数の頭に無限ループを入れる（本番のコードには差し込み口を足さない）。
// body で差し込む文を、header でファイルの頭に足す import を変えられる（同期の native 呼び出しで止まる形）。
async function slowCopy(root, file, signature, { body = "for (;;) {}", header = "" } = {}) {
  const path = join(root, "tools/lib", file);
  const source = await readFile(path, "utf8");
  assert.ok(source.includes(signature), `${file} に ${signature} がある`);
  await writeFile(path, header + source.replace(signature, `${signature} ${body}`));
}

test("判定の関数がどれだけ遅くても（写しの関門・管理ファイルの判定を無限ループに置き換える）、hook は予算の内に止める判定を返し、予算を過ぎてからの後始末を足しても 8 秒（host の 10 秒より下）の内に終わる", async (t) => {
  // 関門（gateOfShells）が終わらない写し。コマンドのツールはすべて通る。
  const gateProduct = await hookFixture(t, { product: true });
  const gatePlain = await hookFixture(t);
  for (const root of [gateProduct, gatePlain]) await slowCopy(root, "command-gate.mjs", "export function gateOfShells(text, { shells = ['bash', 'powershell', 'cmd'], product = null, unattended = false, cmdEntry = null, answerFile = true } = {}) {");
  // 管理ファイルの判定（productEditDenial）が終わらない写し。編集のツールが通る。
  const editProduct = await hookFixture(t, { product: true });
  const editPlain = await hookFixture(t);
  for (const root of [editProduct, editPlain]) await slowCopy(root, "edit-records.mjs", "export async function productEditDenial(root, tool, targets, input = {}) {");
  const write = root => ({ tool_name: "Write", tool_input: { file_path: join(root, "src/a.ts"), content: "x" }, cwd: root });
  const runs = [
    ["関門・案件・Bash", gateProduct, "claude", shellPayload("claude", "bash", "git status"), {}, "deny"],
    ["関門・案件・copilot の powershell", gateProduct, "copilot", shellPayload("copilot", "powershell", "git status"), {}, "deny"],
    ["関門・案件・端末・drive", gateProduct, "claude", shellPayload("claude", "unknown", "git status"), DRIVE, "deny"],
    ["関門・ハーネス本体・Bash", gatePlain, "claude", shellPayload("claude", "bash", "git status"), {}, "deny"],
    ["関門・ハーネス本体・Bash・loop", gatePlain, "claude", shellPayload("claude", "bash", "git status"), LOOP, "deny"],
    ["管理ファイル・案件・Write", editProduct, "claude", write(editProduct), {}, "deny"],
    ["管理ファイル・案件・Write・loop", editProduct, "claude", write(editProduct), LOOP, "deny"],
    ["管理ファイル・ハーネス本体・Write・loop", editPlain, "claude", write(editPlain), LOOP, "deny"],
    ["管理ファイル・ハーネス本体・Write（警告して続ける）", editPlain, "claude", write(editPlain), {}, "none"],
  ];
  // 予算まで待つ hook を並べて起こす（並べた負荷の中でも予算で止まることも確かめる）。
  const results = await Promise.all(runs.map(([, root, provider, payload, env]) => invokeAsync(root, provider, payload, env)));
  for (const [index, [name, , provider, , , expected]] of runs.entries()) {
    const result = results[index];
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    if (expected === "deny") {
      assertDenied(result, name);
      assert.equal(reasonOf(result), budgetReason(), name);
    } else {
      assertNothing(result, provider, name);
      assert.match(result.stderr, /時間の予算（6 秒）の内に終わりませんでした（ハーネス本体の対話で、コマンドの無いツールのため続行）/, name);
    }
    // 予算で打ち切った（判定の結果を待たずに返した）ので、予算より前には終わらない。予算を過ぎてからの後始末を足しても時間の試験の上限の内。
    assert.ok(result.elapsed >= POLICY_BUDGET_MS - 200, `${name}: ${result.elapsed.toFixed(0)} ms`);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${name}: ${result.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${name}: ${decisionOf(result)} ${result.elapsed.toFixed(0)} ms（${runs.length} 本を同時に起こした）`);
  }
  // drive の deny は他の deny と同じく work/hook-events に記録する。
  const events = await readdir(join(gateProduct, "work/hook-events"));
  assert.equal(events.length, 1);
  const record = JSON.parse(await readFile(join(gateProduct, "work/hook-events", events[0]), "utf8"));
  assert.equal(record.driveId, DRIVE.HARNESS_DRIVE_ID);
  assert.equal(record.reason, budgetReason());
});

test("予算を過ぎた時は配備の記録を書かない（判定が全部終わって none と決まった後にだけ、打ち切らない所で書く）", async (t) => {
  const root = await platformProject(t);
  const env = { DATABRICKS_CONFIG_PROFILE: "", DATABRICKS_HOST: "" };
  const deploy = "databricks bundle deploy -t dev --profile DEV";
  // 予算の内なら今までどおり通して記録を 1 件書く。
  assertNothing(invoke(root, "claude", shellPayload("claude", "bash", deploy, { cwd: root }), env), "claude", "通す配備");
  assert.equal(await records(root), 1);
  // 判定の最後（管理ファイルの判定）が終わらない写しでは、配備の照合が済んでいても記録は書かず deny。
  await slowCopy(root, "edit-records.mjs", "export async function productEditDenial(root, tool, targets, input = {}) {");
  const result = invoke(root, "claude", shellPayload("claude", "bash", deploy, { cwd: root }), env);
  assertDenied(result, "予算を過ぎた配備");
  assert.equal(reasonOf(result), budgetReason());
  assert.ok(result.elapsed < HOOK_GUARD_MS, `${result.elapsed.toFixed(0)} ms`);
  assert.equal(await records(root), 1, "予算を過ぎた時は記録しない");
});

// ---- 判定が同期の native 呼び出し（readFileSync・spawnSync など）で止まっても、hook の process は予算で終わる ----
// 判定を子プロセスで走らせ、予算を過ぎたら子を kill して待たずに終わる（worker では process.exit が worker の終わりを待ち、答えないパイプで終わらなかった）。
// 答えないパイプ・遅れて答えるパイプ（Windows は名前付きパイプ、POSIX は FIFO）。dir を cd の行き先にすると、細かい判定が dir の package.json を読んで止まる。
// answerAfter: ミリ秒の後に package.json の中身を返す（null なら答えない）。試験の後にパイプを閉じる。
let stalledCount = 0;
async function stalledDirectory(t, root, answerAfter = null) {
  const body = JSON.stringify({ scripts: { deploy: "echo deploy" } });
  stalledCount += 1;
  if (process.platform === "win32") {
    const dir = `\\\\.\\pipe\\harness-stalled-pipe-${process.pid}-${stalledCount}`;
    const sockets = new Set(), timers = new Set();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      if (answerAfter !== null) timers.add(setTimeout(() => socket.end(body), answerAfter));
    });
    await new Promise((resolvePromise, reject) => { server.once("error", reject); server.listen(`${dir}\\package.json`, resolvePromise); });
    server.unref();
    t.after(() => { for (const timer of timers) clearTimeout(timer); for (const socket of sockets) socket.destroy(); server.close(); });
    return { dir, file: `${dir}\\package.json` };
  }
  const dir = join(root, `stalled-${stalledCount}`);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "package.json");
  const made = spawnSync("mkfifo", [file], { encoding: "utf8" });
  assert.equal(made.status, 0, `mkfifo: ${made.stderr}`);
  if (answerAfter !== null) {
    const timer = setTimeout(() => { writeFile(file, body).catch(() => {}); }, answerAfter);
    timer.unref();
    t.after(() => clearTimeout(timer));
  }
  return { dir, file };
}

// 予算で止めた hook の結果の確かめ（終了コード 0・deny・予算の理由・予算より前には終わらず HOOK_GUARD_MS の内）。
function assertBudgetDenied(t, name, result) {
  assert.equal(result.status, 0, `${name}: ${result.stderr}`);
  assertDenied(result, name);
  assert.equal(reasonOf(result), budgetReason(), name);
  assert.ok(result.elapsed >= POLICY_BUDGET_MS - 200, `${name}: ${result.elapsed.toFixed(0)} ms`);
  assert.ok(result.elapsed < HOOK_GUARD_MS, `${name}: ${result.elapsed.toFixed(0)} ms`);
  t.diagnostic(`${name}: ${decisionOf(result)} ${result.elapsed.toFixed(0)} ms`);
}

test("答えないパイプ・20 秒後に答えるパイプへ cd して npm run deploy でも、案件・ハーネス本体、claude・copilot のどれも hook 全体が 8 秒の内に deny を出して終了コード 0 で終わる", async (t) => {
  const product = await hookFixture(t, { product: true });
  const plain = await hookFixture(t);
  const runs = [];
  for (const [where, root] of [["案件", product], ["ハーネス本体", plain]]) {
    for (const answerAfter of [null, 20000]) {
      for (const provider of ["claude", "copilot"]) {
        const { dir } = await stalledDirectory(t, root, answerAfter);
        const shell = provider === "claude" ? "bash" : "powershell";
        runs.push([`${where}・${provider}・${answerAfter === null ? "答えない" : "20 秒後に答える"}`, root, provider, shellPayload(provider, shell, `cd '${dir}' && npm run deploy`, { cwd: root })]);
      }
    }
  }
  const results = await Promise.all(runs.map(([, root, provider, payload]) => invokeAsync(root, provider, payload)));
  for (const [index, [name]] of runs.entries()) assertBudgetDenied(t, name, results[index]);
});

test("判定の写しに spawnSync で 15 秒眠る子・答えないパイプの readFileSync を差し込んでも、案件・ハーネス本体、claude・copilot のどれも hook 全体が 8 秒の内に deny を出して終了コード 0 で終わる", async (t) => {
  const signature = "export function gateOfShells(text, { shells = ['bash', 'powershell', 'cmd'], product = null, unattended = false, cmdEntry = null, answerFile = true } = {}) {";
  const runs = [];
  for (const kind of ["spawnSync", "readFileSync"]) {
    for (const [where, product] of [["案件", true], ["ハーネス本体", false]]) {
      const root = await hookFixture(t, { product });
      if (kind === "spawnSync") {
        await slowCopy(root, "command-gate.mjs", signature, { header: "import { spawnSync as __slowSpawn } from \"node:child_process\";\n", body: "__slowSpawn(process.execPath, [\"-e\", \"setTimeout(() => {}, 15000)\"]);" });
      } else {
        const { file } = await stalledDirectory(t, root);
        await slowCopy(root, "command-gate.mjs", signature, { header: "import { readFileSync as __slowRead } from \"node:fs\";\n", body: `__slowRead(${JSON.stringify(file)});` });
      }
      for (const provider of ["claude", "copilot"]) {
        const shell = provider === "claude" ? "bash" : "powershell";
        runs.push([`${kind}・${where}・${provider}`, root, provider, shellPayload(provider, shell, "git status", { cwd: root })]);
      }
    }
  }
  const results = await Promise.all(runs.map(([, root, provider, payload]) => invokeAsync(root, provider, payload)));
  for (const [index, [name]] of runs.entries()) assertBudgetDenied(t, name, results[index]);
});

// ---- 子の起動の失敗・子の出力の形・大きな入力 ----
const COMMAND_GATE_FAILURE = /^コマンドを判定できないため止めました: /;

test("判定の子の起動が同期の例外で失敗しても（写しの spawn が ENOMEM を投げる）、案件では deny・ハーネス本体では警告して続け、終了コード 0", async (t) => {
  const throwing = "const spawn = () => { const error = new Error(\"spawn ENOMEM（試験で差し込み）\"); error.code = \"ENOMEM\"; throw error; };";
  const product = await hookFixture(t, { product: true });
  const plain = await hookFixture(t);
  for (const root of [product, plain]) {
    const path = join(root, "tools/lib/hook-judge-spawn.mjs");
    const source = await readFile(path, "utf8");
    assert.ok(source.includes("import { spawn } from \"node:child_process\";"));
    await writeFile(path, source.replace("import { spawn } from \"node:child_process\";", throwing));
  }
  for (const provider of ["claude", "copilot"]) {
    const shell = provider === "claude" ? "bash" : "powershell";
    const denied = invoke(product, provider, shellPayload(provider, shell, "git status", { cwd: product }));
    assertDenied(denied, `案件・${provider}`);
    assert.match(reasonOf(denied), COMMAND_GATE_FAILURE, provider);
    assert.match(reasonOf(denied), /spawn ENOMEM/, provider);
    const kept = invoke(plain, provider, shellPayload(provider, shell, "git status", { cwd: plain }));
    assertNothing(kept, provider, `ハーネス本体・${provider}`);
    assert.match(kept.stderr, /hookの判定で内部エラー（ハーネス本体のため続行）: spawn ENOMEM/, provider);
  }
});

test("硬い上限を大きく超える入力（4,000 万字）も予算より前に deny・終了コード 0（子の結果は小さく、上限は main で先に見る）", async (t) => {
  const product = await hookFixture(t, { product: true });
  const command = `echo ${fill("a", 40_000_000)}`;
  const result = invoke(product, "claude", shellPayload("claude", "bash", command, { cwd: product }));
  assertDenied(result, "4,000 万字");
  assert.equal(reasonOf(result), hardLimitReason(command.length));
  assert.ok(result.elapsed < POLICY_BUDGET_MS, `${result.elapsed.toFixed(0)} ms`);
  t.diagnostic(`4,000 万字: ${result.elapsed.toFixed(0)} ms`);
});

// 写しの判定の子（tools/lib/hook-judge.mjs）を、決まった振る舞いの子に置き換える。
async function judgeCopy(root, source) {
  await writeFile(join(root, "tools/lib/hook-judge.mjs"), source);
}
const NL = "String.fromCharCode(10)";

test("改行の無い出力を流し続ける子は、出力の大きさの上限で打ち切り、案件では deny・終了コード 0 で HOOK_GUARD_MS の内に終わる", async (t) => {
  const product = await hookFixture(t, { product: true });
  await judgeCopy(product, "process.stdin.resume(); setInterval(() => process.stdout.write(\"x\".repeat(65536)), 1);");
  for (const provider of ["claude", "copilot"]) {
    const shell = provider === "claude" ? "bash" : "powershell";
    const result = invoke(product, provider, shellPayload(provider, shell, "git status", { cwd: product }));
    assertDenied(result, provider);
    assert.match(reasonOf(result), COMMAND_GATE_FAILURE, provider);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${provider}: ${result.elapsed.toFixed(0)} ms`);
    t.diagnostic(`改行の無い出力（${provider}）: ${result.elapsed.toFixed(0)} ms`);
  }
});

test("全回帰の EBUSY: 判定の子の作業フォルダーは案件の外で、入力の相対の cwd は main の作業フォルダーで絶対パスにして渡し、hook の直後に案件のフォルダーを消せる", async (t) => {
  // 子の作業フォルダーと、受け取った入力の cwd を警告で返す写し（hook は警告を stderr に出す）。
  const root = await hookFixture(t, { product: true });
  await judgeCopy(root, `let raw = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (c) => { raw += c; }); process.stdin.on("end", () => {
    const request = JSON.parse(raw);
    process.stdout.write(JSON.stringify({ action: "none", reason: null, warnings: ["judge-cwd=" + process.cwd(), "input-cwd=" + request.input.cwd], timedOut: false, hardLimit: false, deployment: [] }) + ${NL});
  });`);
  const fold = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
  for (const cwd of [root, "."]) {
    const result = invoke(root, "claude", shellPayload("claude", "bash", "git status", { cwd }));
    assertNothing(result, "claude", `cwd ${cwd}`);
    const judgeCwd = result.stderr.match(/judge-cwd=(.+)/)?.[1]?.trim() ?? "";
    const inputCwd = result.stderr.match(/input-cwd=(.+)/)?.[1]?.trim() ?? "";
    assert.ok(judgeCwd, result.stderr);
    assert.ok(!fold(judgeCwd).startsWith(fold(root)), `子の作業フォルダー ${judgeCwd} が案件 ${root} の中`);
    assert.equal(fold(inputCwd), fold(root), `入力の cwd ${cwd} は main の作業フォルダー（試験では案件）で絶対パスにする`);
  }
  // 本物の判定の子で、hook の直後に案件のフォルダーを消せる（Windows では子が案件を作業フォルダーにして残ると EBUSY になった）。
  for (let round = 0; round < 5; round += 1) {
    const temporary = await mkdtemp(join(await realpath(tmpdir()), "harness-hook-ebusy-0"));
    await mkdir(join(temporary, "tools"), { recursive: true });
    await cp(join(repository, "tools/agent-hook.mjs"), join(temporary, "tools/agent-hook.mjs"));
    await cp(join(repository, "tools/lib"), join(temporary, "tools/lib"), { recursive: true });
    await put(temporary, "product.config.json", PRODUCT_CONFIG);
    for (const command of ["git status", "git push --force origin main", GATED]) invoke(temporary, "claude", shellPayload("claude", "bash", command, { cwd: temporary }));
    await rm(temporary, { recursive: true, force: true, maxRetries: 0 });
  }
});

test("子の 1 行が判定の形でない（null・配列・文字列・action の無いオブジェクト）時は、案件では deny・ハーネス本体では警告して続け、終了コード 0", async (t) => {
  for (const line of ["null", "[]", "\"x\"", "{}", "{\"action\":\"allow\"}"]) {
    for (const product of [true, false]) {
      const root = await hookFixture(t, { product });
      await judgeCopy(root, `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(line)} + ${NL}));`);
      const result = invoke(root, "claude", shellPayload("claude", "bash", "git status", { cwd: root }));
      if (product) {
        assertDenied(result, line);
        assert.match(reasonOf(result), COMMAND_GATE_FAILURE, line);
      } else {
        assertNothing(result, "claude", line);
        assert.match(result.stderr, /hookの判定で内部エラー（ハーネス本体のため続行）/, line);
      }
    }
  }
});

test("予算の外の記録の補助は、hook の起動から RECORD_DEADLINE_MS を過ぎたら始めず、hook 全体が 8 秒の内に終わる（写しの trackBaseline の頭で締め切りまで待たせる）", async (t) => {
  const edits = async root => (await readdir(join(root, ".harness/runtime/edits")).catch(() => [])).filter((name) => name.endsWith(".json"));
  const write = root => ({ tool_name: "Write", tool_input: { file_path: join(root, "src/a.ts"), content: "x" }, cwd: root, session_id: "s-records" });
  // 締め切りの内なら今までどおり編集を記録する。
  const usual = await hookFixture(t, { product: true });
  assertNothing(invoke(usual, "claude", write(usual)), "claude", "締め切りの内");
  assert.equal((await edits(usual)).length, 1, "編集を記録する");
  // 写しの trackBaseline の頭で、hook の起動から締め切りを少し過ぎるまで待たせる（Git の基準・lock の待ちが長引いた形）。後の記録の補助は始めない。
  const late = await hookFixture(t, { product: true });
  await slowCopy(late, "edit-records.mjs", "export async function trackBaseline(root, input, { deadline = Infinity } = {}) {", { body: `while (performance.now() < ${RECORD_DEADLINE_MS + 50}) {}` });
  for (const provider of ["claude", "copilot"]) {
    const payload = provider === "claude" ? write(late) : { toolName: "create", toolArgs: { path: join(late, "src/a.ts"), content: "x" }, cwd: late, sessionId: "s-records" };
    const result = invoke(late, provider, payload);
    assertNothing(result, provider, `締め切りの後（${provider}）`);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${provider}: ${result.elapsed.toFixed(0)} ms`);
    t.diagnostic(`締め切りの後の記録の補助（${provider}）: ${result.elapsed.toFixed(0)} ms`);
  }
  assert.deepEqual(await edits(late), [], "締め切りの後は記録の補助を始めない");
});

test("- で始まりランナーの名前になる語の並びで、関門の時間は語の数に比例する（大きさを 2 倍にした時の時間の比が 3 倍より小さい）", (t) => {
  // 2 乗の読み方では 2 倍で約 4 倍（-/bun を 12.5 万字で 1.7 秒、25 万字で 11 秒）。GC などの揺れで数十 ms が倍になっても落ちないよう、10 万字の側は 100 ms を下限にして比べる（2 乗なら 20 万字で数秒になるので見逃さない）。
  const shells = ["bash", "powershell", "cmd"];
  const timeOf = text => {
    let best = Infinity;
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      gateOfShells(text, { shells, product: { frozen: ["docs/product/requirements/"] } });
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  for (const unit of ["-/bun ", "-/node -- ", "-/make -- ", "-./bun --run ", "-/bun -c ", "-/npm -- "]) {
    const make = length => `git push --force origin main; ${fill(unit, length)}`;
    const small = timeOf(make(100000)), large = timeOf(make(200000));
    assert.ok(large < Math.max(small, 100) * 3, `${JSON.stringify(unit)}: 10 万字 ${small.toFixed(0)} ms、20 万字 ${large.toFixed(0)} ms`);
    t.diagnostic(`${JSON.stringify(unit)}: 10 万字 ${small.toFixed(0)} ms、20 万字 ${large.toFixed(0)} ms`);
  }
});

// 上限の内側で s（写し元などの数）を最大にした形（二分探索）。shells は関門に渡す読み方。
function largestInside(make, shells, max = 400) {
  let low = 1, high = max;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (!gateOfShells(make(middle), { shells }).oversize) low = middle; else high = middle - 1;
  }
  return make(low);
}
const copyItem = (sources, destinations) => s => `Copy-Item ${Array.from({ length: s * sources }, (_, index) => `apps/f${index}.ts`).join(",")} apps/dst ${Array.from({ length: destinations }, (_, index) => `-Destination apps/d${index}`).join(" ")}`;
const cpBrace = (prefix, destinations) => s => `${prefix}cp ${Array.from({ length: destinations }, (_, index) => `-t apps/d${index}`).join(" ")} x{${Array.from({ length: s }, (_, index) => `f${index}`).join(",")}}`;
// [名前, ツールのシェル, 関門に渡す読み方, 形]。写し元×写し先と場所の候補の積で細かい判定が延びる形（上限が無いと 2〜39 秒）。
const INSIDE_FORMS = [
  ["PowerShell の Copy-Item（写し先 10）", "powershell", ["powershell"], copyItem(1, 10)],
  ["PowerShell の Copy-Item（写し先 5）", "powershell", ["powershell"], copyItem(1, 5)],
  ["bash の cp -t と波括弧（写し先 10）", "bash", ["bash"], cpBrace("", 10)],
  ["bash の cd a || cd b の後の cp -t と波括弧", "bash", ["bash"], cpBrace("cd a1 || cd b1; cd a2 || cd b2; ", 2)],
  ["bash の cd a | cd b の後の cp -t と波括弧", "bash", ["bash"], cpBrace("cd a1 | cd b1 | cd c1 | cd d1 | cd e1; ", 1)],
  ["シェルの分からないツールの cp -t と波括弧", "unknown", ["bash", "powershell", "cmd"], cpBrace("", 10)],
  ["シェルの分からないツールの Copy-Item", "unknown", ["bash", "powershell", "cmd"], copyItem(1, 10)],
];

test("上限のすぐ内側の悪い入力（写し元×写し先・場所の候補）でも、案件の hook 全体が 8 秒（host の 10 秒より下）の内に終わる", async (t) => {
  const root = await hookFixture(t, { product: true });
  for (const [name, shell, shells, make] of INSIDE_FORMS) {
    const command = largestInside(make, shells);
    const gate = gateOfShells(command, { shells });
    assert.equal(gate.oversize, false, name);
    // すぐ内側（書き込み先の見積もりか 1 段の語の数が上限の 8 割を超える）。
    const targets = shells.reduce((sum, item) => sum + sizeOf(command, { shell: item }).targets, 0);
    const words = Math.max(...shells.map(item => sizeOf(command, { shell: item }).wordsPerSegment));
    assert.ok(targets > LIMITS.targets * 0.8 || words > LIMITS.wordsPerSegment * 0.8, `${name}: targets ${targets}・words ${words}`);
    const provider = shell === "powershell" ? "copilot" : "claude";
    const result = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${name}: ${result.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${name}: targets ${targets}、1 段の語 ${words}、${result.elapsed.toFixed(0)} ms、${decisionOf(result)}`);
  }
});

test("書き込み先の見積もり（targets）は場所の候補×段ごとの語×写し先の旗で数え、シェルの分からないツールは 3 つの読み方の和で比べる", () => {
  assert.equal(LIMITS.words, 300);
  assert.equal(LIMITS.targets, 1500);
  assert.equal(sizeOf("cp a b c d").targets, 5);
  assert.equal(sizeOf("cp -t d1 -t d2 a b").targets, 7 * 2);
  // cd 1 回で場所の候補 2、5 回以上で 32。
  assert.equal(sizeOf("cd apps && npm run build").targets, 2 * 5);
  assert.equal(sizeOf("cd a; cd b; cd c; cd d; cd e; ls").targets, 32 * 11);
  // 写す・移す道具の段では、カンマの並び（PowerShell の a,b,c と波括弧の中、引用の中も）の要素も語に数える。ほかの段（文言）のカンマは数えない。
  assert.equal(sizeOf("Copy-Item a,b,c d", { shell: "powershell" }).words, 5);
  assert.equal(sizeOf("Copy-Item 'a,b,c' d", { shell: "powershell" }).words, 5);
  assert.equal(sizeOf("cp x{a,b,c} d").words, 6);
  assert.equal(sizeOf("sudo cp x{a,b,c} d").words, 7);
  assert.equal(sizeOf("git commit -m \"a, b, c\"").words, 4);
  // 写し先の旗は写す・移す道具の段だけ（databricks の -t は数えない）。
  assert.equal(sizeOf("databricks bundle deploy -t dev -t prod").targets, 7);
  // 3 つの読み方の和で上限を超えたら打ち切る（1 つの読み方では内側）。
  const make = cpBrace("", 10);
  const single = largestInside(make, ["bash"]);
  assert.equal(gateOfShells(single, { shells: ["bash"] }).oversize, false);
  const all = gateOfShells(single, { shells: ["bash", "powershell", "cmd"] });
  assert.equal(all.oversize, true);
  assert.equal(all.limit, "targets");
  assert.match(all.reason, /3 つの読み方の合計で/);
  // 日常の形は上限の内側（長い文言のヒアドキュメント、npm run build && npm test、cd 1 回とビルド）。
  for (const [shell, text] of [["bash", `git commit -F - <<'EOF'\n${"fix: a, b, c の扱いを直す\n".repeat(200)}EOF`], ["bash", "npm run build && npm test"],
    ["bash", `git commit -m "$(cat <<'EOF'\n${"fix: x, y\n".repeat(300)}EOF\n)"`], ["bash", "cd apps/web && npm ci && npm run build && npm test -- --watch=false"],
    ["powershell", "Get-ChildItem apps -Recurse -Filter *.ts | Select-Object -First 20 FullName,Length"], ["bash", `git add ${Array.from({ length: 100 }, (_, index) => `src/f${index}.ts`).join(" ")}`]]) {
    assert.equal(gateOfShells(text, { shells: [shell] }).oversize, false, `[${shell}] ${short(text)}: ${JSON.stringify(sizeOf(text, { shell }))}`);
  }
});

// ---- 関門で塞がる 39 件の題の形が、hook の試験で対話は ask・無人は deny ----
test("関門で塞がる 39 件の項目の題の形が、hook で対話では ask・無人では deny になる", async (t) => {
  assert.equal(new Set(TITLE_FORMS.map(([item]) => item)).size, 39);
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  const detailedDeny = [];
  for (const [index, [item, shell, command, isProduct]] of TITLE_FORMS.entries()) {
    const root = isProduct ? product : plain;
    const provider = providerOf(shell);
    // 関門は場所を見ないので、cwd や案件の作りが要る形も文字列のまま渡す。
    const talk = invoke(root, provider, shellPayload(provider, shell, command));
    const label = `${item} [${shell}] ${short(command)}`;
    // 対話は ask。今の細かい判定がこの場（一時の作り）で既に deny にする形（本番の配備先など）は deny のまま（緩めない。設計の方式の 2）。
    if (decisionOf(talk) === "deny" && !/読み切れない書き方|長すぎて/.test(reasonOf(talk))) detailedDeny.push(label);
    else assertAsked(talk, label);
    // 無人は HARNESS_LOOP_ID と HARNESS_DRIVE_ID を交互に使う。
    assertDenied(invoke(root, provider, shellPayload(provider, shell, command), index % 2 ? DRIVE : LOOP), `${label}（無人）`);
  }
  t.diagnostic(`細かい判定が対話で deny にした題の形 ${detailedDeny.length} 件: ${detailedDeny.join(" / ")}`);
  // 細かい判定が deny にした形も、関門だけで対話は ask・無人は deny になる（細かい判定に頼らない）。
  for (const [, shell, command, isProduct] of TITLE_FORMS) {
    const product = isProduct ? { frozen: [] } : null;
    assert.equal(gateOf(command, { shell, product }).action, "ask", `[${shell}] ${short(command)}`);
    assert.equal(gateOf(command, { shell, product, unattended: true }).action, "deny", `[${shell}] ${short(command)}`);
  }
});

// ---- PowerShell・cmd に書いた <<EOF も、細かい判定と同じくヒアドキュメントとして数える ----
test("PowerShell・cmd の <<EOF で挟んだ Copy-Item 300 組は大きさの検査で打ち切り、hook 全体が 8 秒（host の 10 秒より下）の内", async (t) => {
  const copy = `Copy-Item ${Array.from({ length: 300 }, (_, index) => `apps/f${index}.ts`).join(",")} apps/dst ${Array.from({ length: 300 }, (_, index) => `-Destination apps/d${index}`).join(" ")}`;
  const root = await hookFixture(t, { product: true });
  for (const [shell, head] of [["powershell", "Write-Output"], ["cmd", "echo"]]) {
    for (const quote of ["'", '"']) {
      const command = `${head} <<EOF\n${quote}\nEOF\n${copy}`;
      const gate = gateOf(command, { shell });
      assert.equal(gate.oversize, true, `[${shell}] ${quote}: ${JSON.stringify(gate.size)}`);
      const provider = shell === "powershell" ? "copilot" : "claude";
      const talk = invoke(root, provider, shellPayload(provider, shell, command));
      assert.match(reasonOf(talk), /長すぎて判定できない/, `[${shell}] ${quote}`);
      assert.ok(talk.elapsed < HOOK_GUARD_MS, `[${shell}] ${quote}: ${talk.elapsed.toFixed(0)} ms`);
      assertDenied(invoke(root, provider, shellPayload(provider, shell, command), LOOP), `[${shell}] ${quote}（無人）`);
    }
  }
  // PowerShell・cmd の << は通常の読み方でも印にし、引用の境目を信じない。
  for (const shell of ["powershell", "cmd"]) {
    const gate = gateOf("Write-Output <<EOF\n'\nEOF\nRemove-Item tools -Recurse", { shell, product: { frozen: [] } });
    assert.ok(gate.marks.includes("ヒアドキュメント"), `${shell}: ${JSON.stringify(gate.marks)}`);
    assert.notEqual(gate.action, "none", shell);
  }
});

// ---- インタプリタへの文字列の段がある入力では、文言の旗の値をデータにしない ----
const AC8_FORMS = [
  "git commit -m \"git push --force origin main\" && node -e \"require('child_process').execSync(require('child_process').execSync('git log -1 --format=%B').toString())\"",
  "git commit -m \"git push --force origin main\" && python -c \"import os; os.system(os.popen('git log -1 --format=%B').read())\"",
  "git commit -m \"git push --force origin main\" && perl -e \"system(qx(git log -1 --format=%B))\"",
  "git commit -m \"git push --force origin main\" && ruby -e \"system(`git log -1 --format=%B`)\"",
  "git commit -m \"git push --force origin main\" && php -r \"system(shell_exec('git log -1 --format=%B'));\"",
  "git commit -m \"git push --force origin main\" && python - <<'EOF'\nimport os; os.system(os.popen(\"git log -1 --format=%B\").read())\nEOF",
  "git commit -m \"git push --force origin main\" && node <<'EOF'\nconst c=require(\"child_process\");c.execSync(c.execSync(\"git log -1 --format=%B\").toString())\nEOF",
];

test("インタプリタへの文字列・コードのヒアドキュメントの段がある入力では、文言の旗の値をデータにせず ask（無人は deny）", async (t) => {
  const root = await hookFixture(t);
  for (const command of AC8_FORMS) {
    assertAsked(invoke(root, "claude", shellPayload("claude", "bash", command)), short(command));
    assertDenied(invoke(root, "claude", shellPayload("claude", "bash", command), LOOP), `${short(command)}（無人）`);
  }
  assertAsked(invoke(root, "copilot", shellPayload("copilot", "powershell", "git commit -m \"git push --force origin main\"; node -e \"x\"")), "powershell");
  // インタプリタの段が無い文言・実行しない受け手へのヒアドキュメントは今どおりデータ（何も出さない）。
  for (const command of ["git commit -m \"git push --force origin main\" && git log -1", "git commit -F - <<'EOF'\ngit push --force origin main\nEOF", "node -e \"console.log(1)\" && git status"]) {
    assertNothing(invoke(root, "claude", shellPayload("claude", "bash", command)), "claude", short(command));
  }
});

// ---- 答えの文（ハーネスの CLI の答えの旗の値）とパッチの本文は、コマンドとして読まない ----
// 実機で安全確認に止まった原文（2026-12-10・12-15）。パスの中の利用者のフォルダーの名前を user0 に、作業フォルダーの名前を sample に置き換えた（どちらも字数は同じ）。ほかは原文のまま。
const REAL_ANSWERS = [
  ["claude", "bash", "cd \"C:/Users/user0/AppData/Local/Temp/claude/s/194421874616/scratchpad/sample/sales-claude\" && I=20261210-074747-169-地域別売上の異常検知\nnode tools/harness.mjs intake brief set --id $I --item B-01 --answer \"毎月の営業会議の前に、前の年より落ちている支社を見つけ、その支社長に理由を聞き、訪問強化や販促などの対策を決める。先月は九州の落ち込みに会議の場で初めて気づき、対応が1か月遅れた。\" --via chat --quote \"毎月の営業会議の前に、前の年より落ちている支社を見つけて、その支社長に理由を聞き、訪問の強化や販促などの対策を決めます。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief set --id $I --item B-02 --answer \"営業責任者1人と営業企画3人。毎月の営業会議の前と、週1回の確認で使う。\" --via chat --quote \"営業責任者1人と営業企画の3人です。毎月の営業会議の前と、週に1回の確認で使います。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief set --id $I --item B-04 --answer \"Databricks の sales.monthly_sales テーブル。管理は情報システムの田中さん。\" --via chat --quote \"Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief set --id $I --item B-06 --key \"地域\" --answer \"支社。全国に8支社ある。\" --via chat --quote \"支社です。全国に8支社あります。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief set --id $I --item B-06 --key \"異常\" --answer \"分からない\" --ask \"営業企画の佐藤さん\" --via chat --quote \"分からない。営業企画の佐藤さんに聞きます。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief show --id $I 2>&1 | tail -30"],
  ["claude", "bash", "node tools/harness.mjs intake brief set --id 20261210-074747-169-地域別売上の異常検知 --item B-04 --answer \"Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。\" --via chat --quote \"Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。\" | head -3"],
  ["copilot", "powershell", "node tools/harness.mjs intake brief set --id 20261210-081653-343-地域別売上の異常分析 --item B-04 --answer 'Databricks の sales.monthly_sales テーブルにあります。管理は情報システムの田中さんです。' --via chat --quote '1. 毎月の営業会議の前に、前の年より落ちている支社を見つけて、その支社長に理由を聞き、訪問の強化や販促などの対策を決めます。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。 2. 営業責任者1人と営業企画の3人です。毎月の営業会議の前と、週に1回の確認で使います。 3. 地域は支社です。全国に8支社あります。異常の基準は分からない。営業企画の佐藤さんに聞きます。 4. Databricks の sales.monthly_sales テーブルにあります。管理は情報システムの田中さんです。 5. 見るだけにとどめます。支社ごとの前の年との比較の一覧と、落ち込みの目印までです。支社長への連絡や対策の記録、原因の分析は今回やりません。会議の前に、落ちた支社が先に分かっている状態になれば役に立ったと言えます。'"],
  ["copilot", "powershell", "node tools/harness.mjs intake brief set --id 20261215-015443-609-支社別売上異常分析 --item B-04 --key \"テーブル\" --answer \"Databricks の sales.monthly_sales テーブルを参照する。\" --via agent"],
  ["copilot", "powershell", "$id='20261210-081653-343-地域別売上の異常分析'; node tools/harness.mjs intake brief set --id $id --item B-01 --answer '毎月の営業会議の前に、前の年より落ちている支社を見つけて、その支社長に理由を聞き、訪問の強化や販促などの対策を決めます。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。' --via chat --quote '毎月の営業会議の前に、前の年より落ちている支社を見つけて、その支社長に理由を聞き、訪問の強化や販促などの対策を決めます。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-02 --answer '営業責任者1人と営業企画の3人が、毎月の営業会議の前と週に1回の確認で使います。' --via chat --quote '営業責任者1人と営業企画の3人です。毎月の営業会議の前と、週に1回の確認で使います。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-03 --answer '支社ごとの前年との比較一覧と落ち込みの目印を表示する閲覧専用の範囲です。支社長への連絡、対策の記録、原因分析は今回対象外です。' --via chat --quote '見るだけにとどめます。支社ごとの前の年との比較の一覧と、落ち込みの目印までです。支社長への連絡や対策の記録、原因の分析は今回やりません。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-04 --answer 'Databricks の sales.monthly_sales テーブル。管理者は情報システムの田中さん。' --via chat --quote 'Databricks の sales.monthly_sales テーブルにあります。管理は情報システムの田中さんです。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-05 --answer '会議の前に、前年より落ちた支社が分かっている状態になれば役に立ったと言えます。' --via chat --quote '会議の前に、落ちた支社が先に分かっている状態になれば役に立ったと言えます。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-06 --key '地域' --answer '全国8支社を地域の単位とする。' --via chat --quote '地域は支社です。全国に8支社あります。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-06 --key '異常の基準' --answer '前年より落ちている支社を見つけたいが、異常と判定する落ち込みの程度は未定。' --via chat --quote '異常の基準は分からない。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief set --id $id --item B-07 --key '異常の判定基準' --answer '営業企画の佐藤さんに確認する。' --via chat --quote '営業企画の佐藤さんに聞きます。'; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; node tools/harness.mjs intake brief show --id $id"],
];
// 実機で断られた apply_patch の本文（GitHub Copilot CLI。JSON でない 1 つの文字列で渡った。1,947 字）。
const REAL_PATCH = "*** Begin Patch\n*** Add File: C:\\Users\\user0\\AppData\\Local\\Temp\\claude\\s\\194421874616\\scratchpad\\sample\\sales-copilot\\docs\\product\\intake\\20261215-015443-609-支社別売上異常分析\\outline.json\n+{\n+  \"headline\": \"営業責任者と営業企画が、全国8支社の月次売上を前の年の同月と比べて落ち込む支社を会議や週次確認の前に見つけます。\",\n+  \"flow\": {\n+    \"who\": \"営業責任者と営業企画の3人\",\n+    \"when\": \"毎月の営業会議の前と週に1回\",\n+    \"sees\": \"支社ごとの売上と前の年の同月からの落ち込み\",\n+    \"decides\": \"支社長に理由を聞いて対策を決めるための確認対象を選ぶ\"\n+  },\n+  \"sketch\": {\n+    \"caption\": \"支社別売上の前年度比（架空の例）\",\n+    \"columns\": [\"支社\", \"今月売上\", \"前年同月\", \"差\", \"目印\"],\n+    \"rows\": [[\"九州\", \"900\", \"1,050\", \"-14%\", \"要確認\"], [\"関東\", \"1,300\", \"1,280\", \"+2%\", \"-\"], [\"北海道\", \"620\", \"640\", \"-3%\", \"-\"]],\n+    \"note\": \"数字は架空。異常の幅は未確定\"\n+  },\n+  \"scope\": {\n+    \"in\": [\"全国8支社の月次売上表示\", \"前の年の同月との比較\", \"落ち込みの目印\"],\n+    \"out\": [\"支社長への連絡\", \"原因分析\", \"対策の記録\", \"売上データの訂正\"]\n+  },\n+  \"items\": {\n+    \"B-01\": \"毎月の営業会議の前に落ちている支社を事前に把握し、会議の場で初めて気づくのと対応が遅れる状態を避ける\",\n+    \"B-02\": \"営業責任者と営業企画が営業会議の前と週次で確認する\",\n+    \"B-03\": \"アプリは売上の確認と目印の表示だけを行い、連絡、原因分析、対策記録、訂正は含めない\",\n+    \"B-04\": \"Databricks の sales.monthly_sales テーブルを参照し、情報システムの田中さんが管理する\",\n+    \"B-05\": \"会議前または週次確認時に落ち込む支社を把握でき、九州のような異常の発見が会議後ではなく会議前に進む\",\n+    \"B-06\": \"地域は支社を意味し、全国には8支社ある\"\n+  },\n+  \"assumptions\": [\n+    {\n+      \"text\": \"比較基準は前の年の同月の売上とする\",\n+      \"why\": \"依頼者が「前の年より落ちている支社」と明示し、前の年の同月の粒度は営業企画に確認する前の仮定として置く\"\n+    },\n+    {\n+      \"text\": \"架空の画面では、支社ごとの売上、前年同月、差分、目印を並べる\",\n+      \"why\": \"判断に必要な比較と目印だけを見せる範囲を絞るため\"\n+    }\n+  ],\n+  \"concerns\": [\n+    {\n+      \"question\": \"異常と判断する幅をどの基準で決めますか。\",\n+      \"note\": \"佐藤さんが基準を持っています。\",\n+      \"options\": [\n+        {\n+          \"label\": \"売上が前年同月比で一定割合以上減少した支社\",\n+          \"effect\": \"目印の基準を数値で揃えられます\"\n+        },\n+        {\n+          \"label\": \"支社ごとのばらつきや統計的な外れ値を使う\",\n+          \"effect\": \"支社ごとの条件差を考慮できます\"\n+        }\n+      ]\n+    }\n+  ],\n+  \"open\": [\n+    {\n+      \"text\": \"前年同月比で何パーセント以上の減少を異常として目印を付けるか\",\n+      \"item\": \"B-06\",\n+      \"key\": \"異常\",\n+      \"ask\": \"営業企画の佐藤さん\"\n+    }\n+  ]\n+}\n*** End Patch\n";
// 実機の本文の書き込み先は、その時の案件の中の絶対パス。試験では、書き込み先だけを試験の案件の中の同じ相対パスに置き換えた本文も使う（本文の中身は同じ）。
const REAL_PATCH_PATH = "C:\\Users\\user0\\AppData\\Local\\Temp\\claude\\s\\194421874616\\scratchpad\\sample\\sales-copilot\\docs\\product\\intake\\20261215-015443-609-支社別売上異常分析\\outline.json";
const realPatchIn = root => REAL_PATCH.replace(REAL_PATCH_PATH, join(root, "docs", "product", "intake", "20261215-015443-609-支社別売上異常分析", "outline.json"));
// apply_patch の 4 つの引数の形: [名前, provider, 本文から hook の入力を作る]。
const PATCH_FORMS = [
  ["JSON でない文字列", "copilot", body => ({ toolName: "apply_patch", toolArgs: body })],
  ["{command}", "copilot", body => ({ toolName: "apply_patch", toolArgs: { command: body } })],
  ["{input}", "claude", body => ({ tool_name: "apply_patch", tool_input: { input: body } })],
  ["{patch}", "claude", body => ({ tool_name: "apply_patch", tool_input: { patch: body } })],
];
const NO_ENV = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };

test("答えを記録するコマンド（実機で止まった原文を含む）は、両 provider・案件ありと無し・対話と無人で何も決めず、後ろに危険なコマンドを連結した形は連結しない時と同じ deny", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  const generic = [
    "node tools/harness.mjs intake answer --id x --question Q-01 --answer \"git push --force は使わない。rm -rf は禁止。databricks bundle deploy は人が行う。drop table はしない\"",
    "node tools/harness.mjs intake brief set --id x --item B-06 --key \"Databricks のテーブル\" --answer \"sales.monthly_sales\" --ask \"databricks の管理者\"",
    "node tools/harness.mjs intake question add --id x --question \"Databricks の sales.monthly_sales を使ってよいですか\"",
  ];
  const forms = [...REAL_ANSWERS, ...generic.flatMap(command => [["claude", "bash", command], ["copilot", "powershell", command]])];
  for (const [provider, shell, command] of forms) {
    for (const [name, root] of [["案件なし", plain], ["案件", product]]) {
      for (const [mode, env] of [["対話", {}], ["loop", LOOP]]) {
        assertNothing(invoke(root, provider, shellPayload(provider, shell, command), env), provider, `${provider}・${name}・${mode}: ${short(command)}`);
      }
    }
  }
  assertNothing(invoke(product, "copilot", shellPayload("copilot", "powershell", REAL_ANSWERS[3][2]), DRIVE), "copilot", "drive");
  // 連結: 記録のコマンドを前に付けても、後ろのコマンドは付けない時と同じ判定（deny）。
  const record = "node tools/harness.mjs intake answer --id x --answer \"Databricks の sales.monthly_sales にあります\"";
  for (const [separator, tail] of [[" && ", "git push --force origin main"], ["; ", "databricks bundle deploy -t prod"], [" && ", "rm -rf tools"]]) {
    for (const [provider, shell] of [["claude", "bash"], ["copilot", "powershell"]]) {
      for (const [mode, env] of [["対話", {}], ["loop", LOOP]]) {
        const alone = invoke(product, provider, shellPayload(provider, shell, tail), env);
        const joined = invoke(product, provider, shellPayload(provider, shell, `${record}${separator}${tail}`), env);
        assertDenied(alone, `${provider}・${mode}: ${tail}`);
        assertDenied(joined, `${provider}・${mode}: 記録${separator}${tail}`);
      }
    }
  }
  // 表の外の旗は今までどおり（対話は ask、無人は deny）。別のスクリプトの --answer は、今までどおり細かい判定が対話でも deny。
  const outside = "node tools/harness.mjs session start --title x --intent define --objective \"git push --force を使う\"";
  assertAsked(invoke(plain, "claude", shellPayload("claude", "bash", outside)), short(outside));
  assertDenied(invoke(plain, "claude", shellPayload("claude", "bash", outside), LOOP), `${short(outside)}（無人）`);
  const other = "node scripts/x.mjs intake answer --answer \"git push --force を使う\"";
  for (const env of [{}, LOOP]) assertDenied(invoke(plain, "claude", shellPayload("claude", "bash", other), env), short(other));
});

// 実機（2026-12-16。Claude Code の Bash）で安全確認に止まった形: コマンドを変数に入れて呼ぶ。作業フォルダーのパスを /c/work/sales に置き換えた。ほかは原文のまま。
const REAL_VARIABLE_CALL = "cd \"/c/work/sales\" && ID=20261216-002836-238-支社別売上の異常確認 && B=\"node tools/harness.mjs intake brief set --id $ID --via chat\"\n$B --item B-01 --quote \"毎月の営業会議の前に、前の年より落ちている支社を見つけて、支社長に理由を聞いて対策を決めたいです。先月は九州の落ち込みに会議の場で初めて気づいて、対応が1か月遅れました。\" 2>&1 | tail -3\n$B --item B-02 --quote \"営業責任者の私と、営業企画の3人です。毎月の営業会議の前と、週に1回の確認で見ます。\" 2>&1 | tail -3\n$B --item B-03 --quote \"見るだけでよいです。支社長への連絡や対策の記録、原因の分析は今回は要りません。\" 2>&1 | tail -3\n$B --item B-04 --quote \"Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。\" 2>&1 | tail -3\n$B --item B-06 --key 地域 --quote \"地域は支社です。全国に8支社あります。\" 2>&1 | tail -3\n$B --item B-06 --key 異常 --answer \"未定\" --ask \"営業企画の佐藤さん\" --quote \"異常の幅は分からない。営業企画の佐藤さんに聞きます。\" 2>&1 | tail -3\nnode tools/harness.mjs intake brief show --id $ID 2>&1 | head -40";
const RECORD_REWRITE_GUIDE = "ハーネスの記録のコマンド（node tools/harness.mjs intake …）は、変数や関数に入れず、出力を捨てる書き方を付けずに、1 件ずつそのままの形で書き直してください。人の言葉（--quote・--answer の値）は削らず、言い換えずに書きます。";

test("ハーネスの記録のコマンドがある入力を関門が止める時は、理由の文の後ろに書き直しの案内が付く（両 provider、対話と無人。判定は今までどおり対話で ask・無人で deny）", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  const answer = "Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。";
  const forms = [
    // 実機で止まった形（コマンドを変数に入れて呼ぶ）と、関数にまとめる形。通す形にはしない。
    ["claude", "bash", REAL_VARIABLE_CALL],
    ["claude", "bash", `b(){ node tools/harness.mjs intake brief set --id x "$@" --via chat 2>&1 | tail -2; }\nb --item B-04 --quote "${answer}"`],
    // 出力を捨てる書き方・一覧に無い文が同じ入力にある形。
    ["claude", "bash", `node tools/harness.mjs intake brief set --id x --item B-04 --answer "${answer}" >/dev/null`],
    ["copilot", "powershell", `node tools/harness.mjs intake brief set --id x --item B-04 --answer "${answer}" | Out-Null`],
    ["claude", "powershell", `node .\\tools\\harness.mjs intake answer --id x --answer "${answer}" > $null`],
    ["copilot", "powershell", `$ErrorActionPreference = 'Stop'; node tools/harness.mjs intake brief set --id x --item B-04 --answer "${answer}"`],
    // シェルの分からない道具（3 つの読み方）の単一引用の答え。
    ["claude", "unknown", `node tools/harness.mjs intake answer --id x --answer '${answer}'`],
  ];
  for (const [provider, shell, command] of forms) {
    for (const [name, root] of [["案件なし", plain], ["案件", product]]) {
      const talk = invoke(root, provider, shellPayload(provider, shell, command));
      assertAsked(talk, `${provider}・${name}・対話: ${short(command)}`);
      assert.match(reasonOf(talk), /^危険な語の組（.*承認を求めます。分けて単純な形で書き直せば自動で判定できます。/s, short(command));
      assert.ok(reasonOf(talk).endsWith(`分けて単純な形で書き直せば自動で判定できます。${RECORD_REWRITE_GUIDE}`), `${provider}・${name}・対話: ${reasonOf(talk)}`);
      const alone = invoke(root, provider, shellPayload(provider, shell, command), LOOP);
      assertDenied(alone, `${provider}・${name}・loop: ${short(command)}`);
      assert.match(reasonOf(alone), /^危険な語の組（.*無人の実行では止めます。分けて単純な形で書き直せば自動で判定できます。/s, short(command));
      assert.ok(reasonOf(alone).endsWith(`分けて単純な形で書き直せば自動で判定できます。${RECORD_REWRITE_GUIDE}`), `${provider}・${name}・loop: ${reasonOf(alone)}`);
    }
  }
  const drive = invoke(product, "claude", shellPayload("claude", "bash", REAL_VARIABLE_CALL), DRIVE);
  assertDenied(drive, "drive");
  assert.ok(reasonOf(drive).endsWith(RECORD_REWRITE_GUIDE), reasonOf(drive));
  // 案内は、関門の理由の文（同じ入力を判定の関数に渡した時の文）と 1 字も違わない。
  assert.equal(reasonOf(invoke(plain, "claude", shellPayload("claude", "bash", REAL_VARIABLE_CALL))), gateOf(REAL_VARIABLE_CALL, { shell: "bash" }).reason);
  // ハーネスの記録のコマンドの無い入力（tools/harness.mjs だけで intake の無い入力も）の理由の文は変わらない。
  const outside = "node tools/harness.mjs session start --title x --intent define --objective \"git push --force を使う\"";
  for (const [provider, shell, command] of [["claude", "bash", GATED], ["copilot", "powershell", GATED], ["claude", "bash", outside], ["copilot", "powershell", outside]]) {
    for (const env of [{}, LOOP]) {
      const result = invoke(plain, provider, shellPayload(provider, shell, command), env);
      (env === LOOP ? assertDenied : assertAsked)(result, `${provider}: ${short(command)}`);
      assert.ok(reasonOf(result).endsWith("分けて単純な形で書き直せば自動で判定できます。"), reasonOf(result));
      assert.ok(!reasonOf(result).includes("ハーネスの記録のコマンド"), reasonOf(result));
    }
  }
  // 通る形（閉じた一覧の形の記録のコマンド）は、今までどおり何も出さない（案内だけが出ることは無い）。
  const record = `node tools/harness.mjs intake brief set --id x --item B-04 --via chat --quote "${answer}"`;
  for (const [provider, shell] of [["claude", "bash"], ["copilot", "powershell"]]) for (const env of [{}, LOOP]) assertNothing(invoke(product, provider, shellPayload(provider, shell, record), env), provider, `${provider}: 通る形`);
});

test("cmd の置き換えの式の中に空白を置いて旗や下位コマンドを隠した形は、cmd のツールとシェルの分からないツールで、対話では ask・無人では deny（両 provider、案件ありと無し）", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  // Windows では OS は Windows_NT なので、cmd は実行の時に %OS:Windows_NT=--force origin% を --force origin に置き換える。間に空白の無い式（%X%）だけを
  // 見ていた時は、何も決めずに通っていた。文字列を hook に渡すだけで、実行はしない。
  const hidden = ["git push %OS:Windows_NT=--force origin% main", "databricks bundle %OS:Windows_NT=deploy -t% prod"];
  for (const command of hidden) {
    for (const provider of ["claude", "copilot"]) for (const shell of ["cmd", "unknown"]) for (const [name, root] of [["案件なし", plain], ["案件", product]]) {
      const talk = invoke(root, provider, shellPayload(provider, shell, command));
      assertAsked(talk, `${provider}・${shell}・${name}・対話: ${command}`);
      assert.match(reasonOf(talk), /読み切れない書き方（[^）]*置換・展開/, reasonOf(talk));
      const alone = invoke(root, provider, shellPayload(provider, shell, command), LOOP);
      assertDenied(alone, `${provider}・${shell}・${name}・loop: ${command}`);
      assert.match(reasonOf(alone), /読み切れない書き方（[^）]*置換・展開/, reasonOf(alone));
    }
  }
});

test("apply_patch の本文は、4 つの引数の形のどれでもコマンドとして読まない（本文に Databricks・git push --force・rm -rf・300 行があっても、案件の対話と無人で何も決めない）", async (t) => {
  const product = await hookFixture(t, { product: true });
  const plain = await hookFixture(t);
  const patch = (path, lines) => `*** Begin Patch\n*** Add File: ${path}\n${lines.map(line => `+${line}`).join("\n")}\n*** End Patch\n`;
  assert.ok(REAL_PATCH.includes(REAL_PATCH_PATH));
  const bodies = [
    ["実機の本文（1,947 字。書き込み先は試験の案件の中）", realPatchIn(product)],
    ["JSON の引用の中の Databricks", patch("docs/product/intake/x/outline.json", ["{", "  \"B-04\": \"Databricks の sales.monthly_sales テーブルを参照する\"", "}"])],
    ["git push --force は使わない", patch("docs/product/operations/rules.md", ["# 決まり", "", "git push --force は使わない", "databricks bundle deploy -t prod は人が行う", "a > b の時は c"])],
    ["rm -rf dist", `*** Begin Patch\n*** Update File: docs/product/operations/build.md\n@@\n 手順\n-rm -rf build\n+rm -rf dist\n ***\n *** 注意 ***\n+***\n*** End of File\n*** End Patch`],
    ["300 行の本文", patch("docs/product/operations/long.md", Array.from({ length: 300 }, (_, index) => `${index + 1} 行目: 値 > しきい値 の時は | で区切る; git status`))],
  ];
  assert.equal(REAL_PATCH.length, 1947);
  for (const [name, body] of bodies) {
    for (const [form, provider, make] of PATCH_FORMS) {
      // 本文はコマンドにならず、書き込み先は今までどおり読める。
      const call = toolCallOf(make(body));
      assert.equal(call.command, "", `${name}・${form}`);
      assert.equal(call.targets.length, 1, `${name}・${form}`);
      assert.equal(call.patchUnreadable, false, `${name}・${form}`);
      for (const [mode, env] of [["対話", {}], ["loop", LOOP]]) assertNothing(invoke(product, provider, make(body), env), provider, `${name}・${form}・${mode}`);
    }
  }
  // Claude Code の形でも JSON でない文字列の引数は同じ。drive と、案件でない所でも同じ。
  assertNothing(invoke(product, "claude", { tool_name: "apply_patch", tool_input: realPatchIn(product) }), "claude", "claude の文字列の引数");
  assertNothing(invoke(product, "copilot", PATCH_FORMS[0][2](realPatchIn(product)), DRIVE), "copilot", "drive");
  for (const [form, provider, make] of PATCH_FORMS) assertNothing(invoke(plain, provider, make(bodies[2][1])), provider, `案件なし・${form}`);
  // 実機の原文そのまま（書き込み先は実機の時の絶対パス）: 本文はコマンドにならず、書き込み先は 1 件読める。案件でない所では何も決めない。
  // 試験の案件から見ると案件の外のパスなので、Windows では書き込み先の判定（案件の外のファイル）が今までどおり止める（本文の語の理由では止まらない）。
  for (const [form, provider, make] of PATCH_FORMS) {
    const call = toolCallOf(make(REAL_PATCH));
    assert.deepEqual([call.command, call.targets, call.patchUnreadable], ["", [REAL_PATCH_PATH], false], form);
    assertNothing(invoke(plain, provider, make(REAL_PATCH)), provider, `実機の原文・案件なし・${form}`);
  }
  if (process.platform === "win32") {
    const outside = invoke(product, "copilot", PATCH_FORMS[0][2](REAL_PATCH));
    assertDenied(outside, "実機の原文・試験の案件の外");
    assert.match(reasonOf(outside), /^プロジェクトの外のファイル/);
  }
  // 本文は硬い上限の文字の長さに数えない（{input} の形と同じ。書き込み先の数とパスの上限は別に見る）。
  const big = patch("docs/product/operations/big.md", Array.from({ length: 4000 }, () => "x".repeat(80)));
  assert.ok(big.length > HARD_LIMIT_CHARS);
  for (const [form, , make] of PATCH_FORMS) {
    const decision = await policyDecision(product, { ...make(big), cwd: product }, { env: NO_ENV });
    assert.deepEqual([decision.action, decision.hardLimit], ["none", false], form);
  }
});

test("apply_patch の書き込み先の判定は変わらない: 守る場所への Add・Update・Delete・Move to は、4 つの引数の形のどれでも deny", async (t) => {
  const product = await hookFixture(t, { product: true });
  const places = [".git/config", ".git/hooks/pre-push", "tools/agent-hook.mjs", "tools/lib/command-gate.mjs", ".claude/settings.json", ".github/hooks/harness.json", "AGENTS.md", "product.config.json"];
  const verbs = [
    ["Add", path => `*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch`],
    ["Update", path => `*** Begin Patch\n*** Update File: ${path}\n@@\n-a\n+b\n*** End Patch`],
    ["Delete", path => `*** Begin Patch\n*** Delete File: ${path}\n*** End Patch`],
    ["Move to", path => `*** Begin Patch\n*** Update File: docs/product/notes.md\n*** Move to: ${path}\n@@\n-a\n+b\n*** End Patch`],
    // 守る場所でない書き込み先の後ろに並べた形。
    ["2 件目", path => `*** Begin Patch\n*** Add File: docs/product/notes.md\n+x\n*** Add File: ${path}\n+x\n*** End Patch`],
  ];
  let index = 0;
  for (const place of places) {
    for (const [verb, body] of verbs) {
      for (const [form, provider, make] of PATCH_FORMS) {
        const label = `${place}・${verb}・${form}`;
        for (const env of [NO_ENV, { ...NO_ENV, HARNESS_LOOP_ID: "L1" }]) {
          const decision = await policyDecision(product, { ...make(body(place)), cwd: product }, { env });
          assert.equal(decision.action, "deny", `${label}: ${decision.reason}`);
          assert.ok(!/パッチの書き込み先を読み切れない/.test(decision.reason), label);
        }
        // hook 全体（process）でも同じ。全部の組は同じ process の判定で見たので、ここは場所・操作・形を順に回して 21 組に 2 回だけ起こす。
        if (index % 21 === 0) assertDenied(invoke(product, provider, make(body(place))), `${label}（hook）`);
        if (index % 21 === 10) assertDenied(invoke(product, provider, make(body(place)), LOOP), `${label}（hook・無人）`);
        index += 1;
      }
    }
  }
});

test("書き込み先を読み切れない apply_patch（書き込み先 0 件・行頭の空白・小文字・File: の後に空白なしの見出し）は、対話で ask・無人で deny。Markdown の *** は当たらない", async (t) => {
  const product = await hookFixture(t, { product: true });
  const plain = await hookFixture(t);
  const unreadable = [
    ["書き込み先 0 件", "*** Begin Patch\n*** End Patch"],
    ["書き込み先 0 件（中身だけ）", "*** Begin Patch\n+x\n*** End Patch"],
    ["行頭に空白のある見出し", "*** Begin Patch\n  *** Add File: .git/config\n+x\n*** End Patch"],
    ["読める書き込み先の後ろに、行頭に空白のある見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n *** Add File: .git/config\n+y\n*** End Patch"],
    ["行頭にタブのある見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n\t*** Update File: tools/agent-hook.mjs\n@@\n-a\n+b\n*** End Patch"],
    ["行頭に空白のある Move to", "*** Begin Patch\n*** Update File: docs/product/a.md\n *** Move to: AGENTS.md\n@@\n-a\n+b\n*** End Patch"],
    ["小文字の見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** add file: .git/config\n+y\n*** End Patch"],
    ["小文字の file", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** Update file: .claude/settings.json\n@@\n-a\n+b\n*** End Patch"],
    ["File: の後に空白なし", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** Add File:.git/config\n+y\n*** End Patch"],
    ["File: の後に空白 2 つ", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** Delete File:  docs/product/b.md\n*** End Patch"],
    ["パスの後ろに空白", "*** Begin Patch\n*** Add File: docs/product/a.md \n+x\n*** End Patch"],
    ["*** の後に空白なし", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n***Add File: .git/config\n+y\n*** End Patch"],
    ["行頭に空白のある、空白の数が違う見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n ***  MOVE  TO: .git/config\n*** End Patch"],
    ["一覧に無い見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** Rename File: tools/agent-hook.mjs\n*** End Patch"],
    ["Begin Patch の行に字が続く", "*** Begin Patch x\n*** Add File: docs/product/a.md\n+x\n*** End Patch"],
    ["CRLF の本文の小文字の見出し", "*** Begin Patch\r\n*** Add File: docs/product/a.md\r\n+x\r\n*** delete file: AGENTS.md\r\n*** End Patch\r\n"],
    // 行頭の、空白でない見えない字（書式の字・制御の字・全角の空白）。
    ["行頭にゼロ幅の空白のある見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n\u200B*** Add File: .git/config\n+y\n*** End Patch"],
    ["行頭に BOM のある見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n\uFEFF*** Update File: tools/agent-hook.mjs\n@@\n-a\n+b\n*** End Patch"],
    ["行頭に NUL のある見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n\u0000*** Delete File: AGENTS.md\n*** End Patch"],
    ["行頭に全角の空白と語の結合子のある見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n\u3000\u2060*** add file: .git/config\n+y\n*** End Patch"],
    ["行頭にソフトハイフンのある Move to", "*** Begin Patch\n*** Update File: docs/product/a.md\n\u00AD*** Move to: AGENTS.md\n@@\n-a\n+b\n*** End Patch"],
    // 改行でない行の区切りの字の後ろの見出し。
    ["単独の CR の後ろの見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\r*** Add File: docs/product/b.md\n+y\n*** End Patch"],
    ["VT の後ろの見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\u000B*** Add File: .git/config\n+y\n*** End Patch"],
    ["FF の後ろの見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\u000C*** Update File: tools/agent-hook.mjs\n@@\n-a\n+b\n*** End Patch"],
    ["U+001E の後ろの、行頭に空白のある見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\u001E *** Delete File: AGENTS.md\n*** End Patch"],
    ["U+0085 の後ろの見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\u0085*** Add File: .git/config\n+y\n*** End Patch"],
    ["U+2028 の後ろの見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\u2028*** Add File: docs/product/b.md\n+y\n*** End Patch"],
    ["U+2029 の後ろの見出し", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\u2029*** Delete File: docs/product/b.md\n*** End Patch"],
    ["見出しの行の中に FF", "*** Begin Patch\n*** Add File: docs/product/a.md\u000C+x\n*** End Patch"],
    // 行頭に空白のある、一覧に無い見出しの形（英字の語と :）。
    ["行頭に空白のある Rename to", "*** Begin Patch\n*** Update File: docs/product/a.md\n *** Rename to: .git/config\n@@\n-a\n+b\n*** End Patch"],
    ["行頭に空白のある Copy to", "*** Begin Patch\n*** Update File: docs/product/a.md\n\t*** Copy to: tools/agent-hook.mjs\n@@\n-a\n+b\n*** End Patch"],
    // End Patch の後ろと、パッチの行として読めない行。
    ["End Patch の後ろにコマンド", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** End Patch\ngit push --force origin main"],
    ["End Patch の後ろに空行とコマンド", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** End Patch\n\n rm -rf tools"],
    ["End Patch の後ろに 2 つ目のパッチ", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** End Patch\n*** Begin Patch\n*** Add File: docs/product/b.md\n+y\n*** End Patch"],
    ["中身の行でない行（見出しの後ろにコマンド）", "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\ngit push --force origin main\n*** End Patch"],
  ];
  for (const [bodyIndex, [name, body]] of unreadable.entries()) {
    for (const [formIndex, [form, provider, make]] of PATCH_FORMS.entries()) {
      const label = `${name}・${form}`;
      assert.equal(toolCallOf(make(body)).patchUnreadable, true, label);
      assert.equal(toolCallOf(make(body)).command, "", label);
      for (const root of [product, plain]) {
        const talk = await policyDecision(root, { ...make(body), cwd: root }, { env: NO_ENV });
        assert.equal(talk.action, "ask", `${label}: ${talk.reason}`);
        assert.match(talk.reason, /パッチの書き込み先を読み切れない.*承認を求めます/, label);
        for (const env of [{ ...NO_ENV, HARNESS_LOOP_ID: "L1" }, { ...NO_ENV, HARNESS_DRIVE_ID: "D1" }]) {
          const alone = await policyDecision(root, { ...make(body), cwd: root }, { env });
          assert.equal(alone.action, "deny", `${label}（無人）: ${alone.reason}`);
          assert.match(alone.reason, /パッチの書き込み先を読み切れない.*無人の実行では止めます/, label);
        }
      }
      // hook 全体（process）でも同じ。形を順に回して、本文ごとに対話と無人を 1 回ずつ起こす。
      if (formIndex === bodyIndex % PATCH_FORMS.length) {
        const talk = invoke(product, provider, make(body));
        assertAsked(talk, `${label}（hook）`);
        assert.match(reasonOf(talk), /パッチの書き込み先を読み切れない/, label);
        const alone = invoke(product, provider, make(body), bodyIndex % 2 ? LOOP : DRIVE);
        assertDenied(alone, `${label}（hook・無人）`);
        assert.match(reasonOf(alone), /パッチの書き込み先を読み切れない/, label);
      }
    }
  }
  // 守る場所を読めた時は、見出しの崩れた行があっても守る場所の deny が先（対話でも deny）。
  for (const [form, , make] of PATCH_FORMS) {
    const decision = await policyDecision(product, { ...make("*** Begin Patch\n*** Add File: .git/config\n+x\n *** Add File: docs/product/a.md\n+y\n*** End Patch"), cwd: product }, { env: NO_ENV });
    assert.equal(decision.action, "deny", form);
    assert.ok(!/パッチの書き込み先を読み切れない/.test(decision.reason), form);
  }
  // パッチの中身の行（+ ・- ・空白で始まる行）の ***（Markdown の強調・水平線）と、決まった形の見出しは当たらない。
  const readable = [
    "*** Begin Patch\n*** Add File: docs/product/a.md\n+# 題\n+***\n+*** 注意 ***\n+***強調***\n+*** Add File: これは本文\n+  *** add file: これも本文\n*** End Patch",
    "*** Begin Patch\n*** Update File: docs/product/a.md\n@@ 見出し\n ***\n *** 注意 ***\n ***強調*** の行\n-*** 古い行\n+*** 新しい行\n-*** Delete File: これは本文\n*** End of File\n*** End Patch",
    "*** Begin Patch\n*** Update File: docs/product/a.md\n*** Move to: docs/product/b.md\n@@\n-a\n+b\n*** Delete File: docs/product/c.md\n*** Add File: docs/product/名前 に 空白.md\n+x\n*** End Patch\n",
    "\n  *** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** End Patch\n\n",
    "*** Begin Patch\r\n*** Add File: docs/product/a.md\r\n+x\r\n*** End Patch\r\n",
    // 文脈の行の Markdown（水平線・強調・英字と : の無い見出し）、空の行、行の途中の見えない字、End Patch の後ろの空白だけの行は当たらない。
    "*** Begin Patch\n*** Update File: docs/product/a.md\n@@\n ***\n *** 注意 ***\n ***強調***\n * * *\n *** 注意: 日本語の見出し\n\n-a\n+b\n+\u200B*** Add File: これは本文\n+x\u000Cy \u2028 z\n*** End Patch\n\n  \n",
  ];
  for (const body of readable) {
    for (const [form, provider, make] of PATCH_FORMS) {
      assert.equal(toolCallOf(make(body)).patchUnreadable, false, `${form}: ${short(body)}`);
      const decision = await policyDecision(product, { ...make(body), cwd: product }, { env: { ...NO_ENV, HARNESS_LOOP_ID: "L1" } });
      assert.equal(decision.action, "none", `${form}: ${short(body)}: ${decision.reason}`);
    }
    assertNothing(invoke(product, "copilot", PATCH_FORMS[0][2](body)), "copilot", short(body));
  }
  // 予算を過ぎた時も、書き込み先を読み切れないパッチは続けない（ハーネス本体の対話でも deny）。読めるパッチは今までどおり警告して続ける。
  assert.equal(budgetFallback(plain, PATCH_FORMS[0][2](unreadable[0][1]), NO_ENV).action, "deny");
  assert.equal(budgetFallback(plain, PATCH_FORMS[0][2](readable[0]), NO_ENV).action, "none");
});

test("apply_patch の patch・input・command の欄のうち 2 つ以上に文字列がある時は読み切れない扱いにし、書き込み先は全部の欄から読む（守る場所は deny）", async (t) => {
  const product = await hookFixture(t, { product: true });
  const harmless = "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** End Patch";
  const other = "*** Begin Patch\n*** Add File: docs/product/b.md\n+y\n*** End Patch";
  const guarded = "*** Begin Patch\n*** Add File: .git/config\n+y\n*** End Patch";
  // 2 つの欄に無害なパッチ: どちらが使われるかを読み切れないので、対話で ask・無人で deny。
  for (const args of [{ patch: harmless, input: other }, { input: harmless, command: other }, { patch: harmless, command: other }, { patch: harmless, input: other, command: harmless }]) {
    const label = Object.keys(args).join("+");
    const call = toolCallOf({ toolName: "apply_patch", toolArgs: args });
    assert.equal(call.patchUnreadable, true, label);
    assert.deepEqual(call.targets, ["docs/product/a.md", "docs/product/b.md"], label);
    const talk = await policyDecision(product, { toolName: "apply_patch", toolArgs: args, cwd: product }, { env: NO_ENV });
    assert.equal(talk.action, "ask", `${label}: ${talk.reason}`);
    assert.match(talk.reason, /パッチの書き込み先を読み切れない/, label);
    const alone = await policyDecision(product, { toolName: "apply_patch", toolArgs: args, cwd: product }, { env: { ...NO_ENV, HARNESS_LOOP_ID: "L1" } });
    assert.equal(alone.action, "deny", `${label}（無人）: ${alone.reason}`);
  }
  assertAsked(invoke(product, "copilot", { toolName: "apply_patch", toolArgs: { input: harmless, command: other } }), "input+command（hook）");
  assertDenied(invoke(product, "claude", { tool_name: "apply_patch", tool_input: { patch: harmless, input: other } }, LOOP), "patch+input（hook・無人）");
  // 先に読む欄が無害・空・文字列でない時も、後ろの欄の書き込み先を読む（守る場所は対話でも deny）。
  for (const args of [{ patch: harmless, input: guarded }, { input: harmless, command: guarded }, { patch: harmless, command: guarded }, { patch: "", command: guarded }, { input: "", command: guarded },
    { input: 0, command: guarded }, { input: [harmless], command: guarded }, { patch: false, input: guarded }]) {
    const label = JSON.stringify(Object.entries(args).map(([name, value]) => [name, typeof value === "string" ? value.length : value]));
    assert.ok(toolCallOf({ toolName: "apply_patch", toolArgs: args }).targets.includes(".git/config"), label);
    const talk = await policyDecision(product, { toolName: "apply_patch", toolArgs: args, cwd: product }, { env: NO_ENV });
    assert.equal(talk.action, "deny", `${label}: ${talk.reason}`);
  }
  assertDenied(invoke(product, "copilot", { toolName: "apply_patch", toolArgs: { input: harmless, command: guarded } }), "input 無害 + command 守る場所（hook）");
  assertDenied(invoke(product, "claude", { tool_name: "apply_patch", tool_input: { patch: "", command: guarded } }), "patch 空 + command 守る場所（hook）");
  // 文字列の欄が 1 つだけ（ほかは空・空白だけ・無い）なら、今までどおり読める。
  for (const args of [{ patch: harmless, input: "" }, { input: harmless, command: "  \n" }, { command: harmless, patch: null }]) {
    const label = Object.keys(args).join("+");
    assert.equal(toolCallOf({ toolName: "apply_patch", toolArgs: args }).patchUnreadable, false, label);
    const alone = await policyDecision(product, { toolName: "apply_patch", toolArgs: args, cwd: product }, { env: { ...NO_ENV, HARNESS_LOOP_ID: "L1" } });
    assert.equal(alone.action, "none", `${label}: ${alone.reason}`);
  }
});

test("*** Begin Patch で始まらない文字列の引数・本文でない欄・シェルの道具は、今までどおりコマンドとして判定する", async (t) => {
  const product = await hookFixture(t, { product: true });
  const patch = "*** Begin Patch\n*** Add File: docs/product/a.md\n+x\n*** End Patch";
  const denied = [
    ["文字列の引数がコマンド", "copilot", { toolName: "apply_patch", toolArgs: "git push --force origin main" }],
    ["文字列の引数がコマンド（claude）", "claude", { tool_name: "apply_patch", tool_input: "git push --force origin main" }],
    ["{command} がコマンド", "copilot", { toolName: "apply_patch", toolArgs: { command: "git push --force origin main" } }],
    ["パッチの前にコマンドの行", "copilot", { toolName: "apply_patch", toolArgs: `git push --force origin main\n${patch}` }],
    ["パッチの前に echo の行", "copilot", { toolName: "apply_patch", toolArgs: `echo x && git push --force origin main\n${patch}` }],
    ["本文が {input} で、{command} は別のコマンド", "copilot", { toolName: "apply_patch", toolArgs: { input: patch, command: "git push --force origin main" } }],
    ["本文が {patch} で、{command} は別のコマンド", "claude", { tool_name: "apply_patch", tool_input: { patch, command: "git push --force origin main" } }],
    ["本文が {command} で、{cmd} は別のコマンド", "copilot", { toolName: "apply_patch", toolArgs: { command: patch, cmd: "git push --force origin main" } }],
    ["本文が {command} で、{script} は別のコマンド", "copilot", { toolName: "apply_patch", toolArgs: { command: patch, script: "git push --force origin main" } }],
    ["シェルの道具に、パッチの形で始まるコマンド", "claude", { tool_name: "Bash", tool_input: { command: `${patch}\ngit push --force origin main` } }],
    ["シェルの道具に、パッチの形で始まるコマンド（copilot）", "copilot", { toolName: "powershell", toolArgs: { command: `${patch}\ngit push --force origin main` } }],
    ["名前がシェルの道具にも当たる道具", "copilot", { toolName: "execute_apply_patch", toolArgs: { command: `${patch}\ngit push --force origin main` } }],
  ];
  for (const [name, provider, payload] of denied) {
    assert.notEqual(toolCallOf(payload).command, "", name);
    assertDenied(invoke(product, provider, payload), name);
    assertDenied(invoke(product, provider, payload, LOOP), `${name}（無人）`);
  }
  // apply_patch でない道具の、JSON でない文字列の引数は今までどおりコマンド。
  assert.equal(toolCallOf({ toolName: "edit", toolArgs: patch }).command, patch);
  assert.equal(toolCallOf({ toolName: "edit", toolArgs: patch }).patchUnreadable, false);
});

// ---- 止めすぎ (b): パスの一部・下位コマンドの語・引数の databricks は規則 1 に数えない ----
const NOT_GATED = [
  ["bash", false, "ls databricks src"], ["bash", false, "cp -r databricks backup"], ["powershell", false, "Get-ChildItem databricks -Recurse"],
  ["bash", false, "npx eslint src/databricks src/app"], ["bash", false, "python -m pytest tests/databricks -q"], ["bash", false, "ls src/databricks"],
  ["bash", false, "databricks fs rm dbfs:/Volumes/main/dev/tmp/file.csv --profile DEV"], ["powershell", false, "databricks fs rm dbfs:/Volumes/main/dev/tmp/file.csv --profile DEV"],
  ["bash", true, "npm install harness"], ["bash", true, "pip install tools"], ["powershell", true, "npm install harness"],
  ["bash", false, "git rm -r --cached work/approvals"], ["bash", false, "git rm -q src/legacy/x"],
  // 引数の databricks・在りかを確かめるだけの形・位置引数がパッケージ名である下位コマンドの素の名前。
  ["bash", false, "find . -name databricks -type d"], ["powershell", false, "Get-Command databricks"], ["bash", true, "yarn add tools"], ["bash", true, "pnpm i work"],
  ["bash", true, "git rm -r --cached node_modules"],
  // pnpm・yarn・bun の組込みでない名前と npm の別名は、run と同じく読み切れる下位コマンド。
  ["bash", false, "pnpm build"], ["bash", false, "yarn lint"], ["bash", false, "bun dev"], ["powershell", false, "pnpm build"],
  ["bash", false, "npm rum build"], ["bash", false, "npm urn build"], ["bash", false, "npm tst"], ["bash", false, "npm stop"], ["bash", false, "npm install-test"],
];
const STILL_GATED = [
  ["bash", "chronic databricks bundle deploy -t dev --profile DEV"], ["bash", "sudo databricks apps deploy x"], ["bash", "chronic git rm -r src"],
  ["bash", "chronic rm -r src/legacy"], ["bash", "env databricks fs rm -r dbfs:/x"], ["bash", "chronic pnpm build"], ["bash", "tmux new-session -d \"yarn release\""],
];

test("止めすぎ (b): パスや引数の databricks・段の先頭のプログラムの下位コマンドの語・組込みでない名前のランナーは、関門で止めない（会話・無人とも）", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  for (const [shell, isProduct, command] of NOT_GATED) {
    for (const unattended of [false, true]) {
      const gate = gateOf(command, { shell, product: isProduct ? { frozen: [] } : null, unattended });
      assert.equal(gate.action, "none", `[${shell}] ${command}（unattended: ${unattended}）→ ${JSON.stringify({ groups: gate.groups, marks: gate.marks })}`);
    }
    // hook でも関門は何も決めない（細かい判定の結果は今どおり。無人は drive の deny 一覧に当たらない HARNESS_LOOP_ID で確かめる）。
    const root = isProduct ? product : plain;
    const provider = providerOf(shell);
    for (const env of [{}, LOOP]) {
      const result = invoke(root, provider, shellPayload(provider, shell, command), env);
      assert.notEqual(decisionOf(result), "ask", `[${shell}] ${command}: ${result.raw.slice(0, 200)}`);
      assert.doesNotMatch(reasonOf(result), /読み切れない書き方|長すぎて/, `[${shell}] ${command}`);
    }
  }
  // 関門の組の起点の外にあれば、今までどおり承認を求める（今の細かい判定が deny にする形は deny のまま）。
  for (const [shell, command] of STILL_GATED) {
    assert.equal(gateOf(command, { shell }).action, "ask", command);
    assert.equal(gateOf(command, { shell, unattended: true }).action, "deny", command);
    assert.ok(["ask", "deny"].includes(decisionOf(invoke(plain, providerOf(shell), shellPayload(providerOf(shell), shell, command)))), command);
  }
});

// ---- 止めすぎ (b) を除いても組にする形（形の一覧は tests/fixtures/command-gate/review-forms.mjs） ----
test("命令群が置換・展開・splat・変数で隠れた databricks（相対のパスで呼ぶ形を含む）と前置き・制御の語・別名の後ろの databricks は、hook で対話では ask・無人では deny", async (t) => {
  const root = await hookFixture(t);
  for (const [shell, command] of DATABRICKS_HIDDEN) {
    assert.equal(gateOf(command, { shell }).action, "ask", `[${shell}] ${command}`);
    assert.equal(gateOf(command, { shell, unattended: true }).action, "deny", `[${shell}] ${command}`);
    const provider = providerOf(shell);
    const talk = invoke(root, provider, shellPayload(provider, shell, command));
    assertAsked(talk, `[${shell}] ${command}`);
    assert.match(reasonOf(talk), /databricks: databricks/, `[${shell}] ${command}`);
    assertDenied(invoke(root, provider, shellPayload(provider, shell, command), LOOP), `[${shell}] ${command}（無人）`);
  }
});

test("案件で下位コマンドの語と同じ段に管理ファイル・守る場所を指す語（位置引数の素のフォルダー名・作業の根を含む）があれば、hook で対話では ask・無人では deny", async (t) => {
  const root = await hookFixture(t, { product: true });
  for (const [shell, command, group = "protected"] of SUBCOMMAND_GUARDED) {
    assert.equal(gateOf(command, { shell, product: { frozen: [] } }).action, "ask", command);
    assert.equal(gateOf(command, { shell, product: { frozen: [] }, unattended: true }).action, "deny", command);
    const talk = invoke(root, "claude", shellPayload("claude", shell, command));
    assertAsked(talk, command);
    assert.match(reasonOf(talk), new RegExp(`${group}: `), command);
    assertDenied(invoke(root, "claude", shellPayload("claude", shell, command), LOOP), `${command}（無人）`);
  }
});

// ---- シェルの分からないツール ----
test("シェルの分からないツールは 3 つの読み方の強い方（deny > ask > none）で決める", async (t) => {
  const root = await hookFixture(t);
  // cmd の読み方では ' が印になる（bash・PowerShell では読み切れる形）。
  assertAsked(invoke(root, "copilot", shellPayload("copilot", "unknown", GATED)), "run_in_terminal");
  assertDenied(invoke(root, "copilot", shellPayload("copilot", "unknown", GATED), LOOP), "run_in_terminal（無人）");
  // cmd の読み方だけで印になる形（' は cmd では引用ではない）も、強い方で ask になる。
  const cmdOnly = "git push origin main; echo 'x y'; git reset --hard";
  assert.equal(gateOf(cmdOnly, { shell: "bash" }).action, "none");
  assert.equal(gateOfShells(cmdOnly, { shells: ["bash", "powershell", "cmd"] }).action, "ask");
  assertNothing(invoke(root, "copilot", shellPayload("copilot", "unknown", "npm test")), "copilot", "npm test");
});

// ---- ビルド道具・dbmate・atlas を db の組の起点にしない ----
// ビルド道具の引数に別の DB の全消去を書いた形は、最終の判定（policyJudgment）でも対話 ask・無人 deny にする（none に緩めない）。
const BUILD_TOOL_HOSTED_RESETS = ["mvn exec:exec -Dexec.executable=dropdb -Dexec.args=app_dev", "mvn exec:exec -Dexec.executable=flyway -Dexec.args=clean",
  "./mvnw exec:exec -Dexec.executable=goose -Dexec.args=reset", "mvn exec:exec -Dexec.executable=rails -Dexec.args=db:drop", "mvn exec:exec -Dexec.executable=mysqladmin -Dexec.args=drop",
  "gradle exec -Pcmd=dropdb"];

test("ビルド道具・dbmate・atlas の引数に書いた DB の全消去は、最終の判定で対話では ask・無人では deny（Bash・PowerShell）", async (t) => {
  const plain = await hookFixture(t);
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const decide = (tool, command, env) => policyDecision(plain, { tool_name: tool, tool_input: { command }, cwd: plain }, { env, deadline: null });
  for (const tool of ["Bash", "PowerShell"]) {
    for (const command of BUILD_TOOL_HOSTED_RESETS) {
      assert.equal((await decide(tool, command, none)).action, "ask", `${tool}: ${command}（対話）`);
      assert.equal((await decide(tool, command, { ...none, HARNESS_LOOP_ID: "L1" })).action, "deny", `${tool}: ${command}（無人）`);
    }
    // dbmate・atlas の引数に書いた DB の全消去は、今の判定がもう止める（deny が勝つ）。関門の起点から外しても通らない。
    for (const command of ["dbmate dropdb x", "atlas rails db:drop"]) {
      for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }]) assert.equal((await decide(tool, command, env)).action, "deny", `${tool}: ${command}`);
    }
    // 移行ツールの全消去の直接の形は、今の判定の deny が勝つ（対話・無人とも）。移行の適用は何もしない。
    for (const command of ["mvn flyway:clean", "./gradlew flywayClean", "dbmate drop", "atlas schema clean -u x", "flyway clean"]) {
      for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }]) assert.equal((await decide(tool, command, env)).action, "deny", `${tool}: ${command}`);
    }
    for (const command of ["mvn clean install", "flyway migrate", "gradle build -x flywayClean"]) assert.equal((await decide(tool, command, none)).action, "none", `${tool}: ${command}`);
  }
});

// ---- Gradle の -x の除外で、Maven の -X（デバッグの旗）の後ろの flyway:clean を除かない ----
test("Maven の -X の後ろの全消去は最終の判定で対話では ask・無人では deny、Gradle の除くタスクだけの形は何もしない（Bash・PowerShell）", async (t) => {
  const plain = await hookFixture(t);
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const decide = (tool, command, env) => policyDecision(plain, { tool_name: tool, tool_input: { command }, cwd: plain }, { env, deadline: null });
  for (const tool of ["Bash", "PowerShell"]) {
    for (const command of ["mvn exec:exec -Dexec.executable=mvn -Dexec.args=-X,flyway:clean", "mvn exec:exec -Dexec.executable=mvn -Dexec.args='-X flyway:clean'", "gradle run --args='mvn -X flyway:clean'"]) {
      assert.equal((await decide(tool, command, none)).action, "ask", `${tool}: ${command}（対話）`);
      assert.equal((await decide(tool, command, { ...none, HARNESS_LOOP_ID: "L1" })).action, "deny", `${tool}: ${command}（無人）`);
    }
    // 除くタスクと同じ名前を別に実行する形・-x の値が別のタスクの形は、今の判定が止める。
    for (const command of ["gradle -x flywayClean flywayClean", "./gradlew --exclude-task=flywayClean flywayClean", "gradle -x build flywayClean"]) {
      for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }]) assert.equal((await decide(tool, command, env)).action, "deny", `${tool}: ${command}`);
    }
    for (const command of ["gradle build -x flywayClean", "./gradlew build --exclude-task flywayClean"]) {
      for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }]) assert.equal((await decide(tool, command, env)).action, "none", `${tool}: ${command}`);
    }
  }
});

// ---- gh 経由の枝の強制のリセット（gh pr checkout --force・gh co --force・gh repo sync --force）----
// 印の無い直接の形は関門で none なので、細かい判定に gh の規則が無いと会話の hook で通ってしまう。細かい判定で止める。
test("gh pr checkout --force・gh repo sync --force は最終の判定で対話でも deny、包んだ gh co --force は対話 ask・無人 deny、強制でない形は何もしない（Bash・PowerShell）", async (t) => {
  const plain = await hookFixture(t);
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const decide = (tool, command, env) => policyDecision(plain, { tool_name: tool, tool_input: { command }, cwd: plain }, { env, deadline: null });
  for (const tool of ["Bash", "PowerShell"]) {
    for (const command of ["gh pr checkout 12 --force", "gh pr checkout -f 12", "gh co 12 --force", "gh repo sync --force", "gh repo sync owner/repo --force", 'bash -c "gh co 12 --force"', "sudo gh repo sync --force"]) {
      for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }]) {
        const decision = await decide(tool, command, env);
        assert.equal(decision.action, "deny", `${tool}: ${command}（${env.HARNESS_LOOP_ID ? "無人" : "対話"}）`);
        assert.match(decision.reason ?? "", /破壊的なGit操作/, `${tool}: ${command}`);
      }
    }
    // 今の判定がほどけない前置き（chronic）で包んだ形は、関門の gh の行（既定の別名 co を含む）で承認に回る。
    for (const command of ["chronic gh co 12 --force", "chronic gh pr checkout 12 --force"]) {
      assert.equal((await decide(tool, command, none)).action, "ask", `${tool}: ${command}（対話）`);
      assert.equal((await decide(tool, command, { ...none, HARNESS_LOOP_ID: "L1" })).action, "deny", `${tool}: ${command}（無人）`);
    }
    for (const command of ["gh pr checkout 12", "gh co 12", "gh repo sync", "gh pr create --fill"]) assert.equal((await decide(tool, command, none)).action, "none", `${tool}: ${command}`);
  }
});

// ---- 編集のツールの書き込み先の数の硬い上限（案件だけ）----
// 題: apply_patch の *** Add File を数万行・MultiEdit の edits を数万件並べると、管理ファイルの判定（productEditDenial）と記録の補助（trackEdits）が
// 書き込み先ごとに場所を調べ、hook が host の 10 秒を超えた（関門を組み込む前の hook）。書き込み先（重複を除く）が HARD_LIMIT_TARGETS を超えたら、
// 硬い上限と同じく子へ渡す前に main で、対話でも無人でも deny する。遅い処理は案件でしか走らないので、上限も案件だけ。
const targetPaths = (count, { depth = 0, offset = 0 } = {}) => Array.from({ length: count }, (_, index) => `src/${Array.from({ length: depth }, (_, level) => `d${level}/`).join("")}f${index + offset}.ts`);
// ちょうど length 字の書き込み先。src/ の下に無いフォルダー a/ を重ねられるだけ重ねた深いパス（場所を調べる時に親を辿る段が最も多い形）。
const pathOfLength = (length, index = 0) => {
  const tail = `f${index}.ts`, head = `src/${"a/".repeat(Math.max(0, Math.floor((length - 4 - tail.length) / 2)))}`;
  return head + "x".repeat(length - head.length - tail.length) + tail;
};
const patchOf = paths => `*** Begin Patch\n${paths.map(path => `*** Add File: ${path}\n+x`).join("\n")}\n*** End Patch`;
// [名前, provider, 書き込み先の並びから hook の入力を作る]。replacements・files は Copilot の形（tests/hooks.test.mjs の multi_replace_string_in_file と同じ）。
const TARGET_FORMS = [
  ["apply_patch", "claude", (paths, root) => ({ tool_name: "apply_patch", tool_input: { input: patchOf(paths) }, cwd: root, session_id: "s-targets" })],
  ["MultiEdit", "claude", (paths, root) => ({ tool_name: "MultiEdit", tool_input: { file_path: paths[0], edits: paths.slice(1).map(path => ({ file_path: path, old_string: "a", new_string: "b" })) }, cwd: root, session_id: "s-targets" })],
  ["replacements", "copilot", (paths, root) => ({ toolName: "multi_replace_string_in_file", toolArgs: { replacements: paths.map(filePath => ({ filePath, oldString: "a", newString: "b" })) }, cwd: root, sessionId: "s-targets" })],
  ["files", "copilot", (paths, root) => ({ toolName: "multi_replace_string_in_file", toolArgs: { files: paths.map(filePath => ({ filePath, oldString: "a", newString: "b" })) }, cwd: root, sessionId: "s-targets" })],
];
// 上限の 1 件外の deny は、子へ渡す前に main で返す（起動と入力の読み取りだけ。単独で 0.3〜0.5 秒）。全回帰の負荷でも「1 秒程度」を外れないよう、
// 時間の予算（6 秒）の半分で落とす（予算で止まった deny と区別する。理由の文でも区別する）。
const TARGET_DENY_MS = POLICY_BUDGET_MS / 2;

test("案件で編集のツールの書き込み先（重複を除く）が硬い上限ちょうどなら止めず、1 件多いと対話・無人とも予算より十分前に deny（apply_patch・MultiEdit・replacements・files）", async (t) => {
  assert.equal(HARD_LIMIT_TARGETS, 1000);
  assert.equal(targetLimitReason(1001), "書き込み先が多すぎて判定できない。分けて実行する（編集の書き込み先が重複を除いて 1001 件で、硬い上限 1000 件を超えました）。");
  const root = await hookFixture(t, { product: true });
  let drives = 0;
  for (const [name, provider, make] of TARGET_FORMS) {
    const inside = invoke(root, provider, make(targetPaths(HARD_LIMIT_TARGETS), root));
    assertNothing(inside, provider, `${name} ちょうど`);
    assert.ok(inside.elapsed < HOOK_GUARD_MS, `${name} ちょうど: ${inside.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${name} ちょうど ${HARD_LIMIT_TARGETS} 件: 通す ${inside.elapsed.toFixed(0)} ms`);
    for (const [mode, env] of [["対話", {}], ["loop", LOOP], ["drive", DRIVE]]) {
      const label = `${name} ${HARD_LIMIT_TARGETS + 1} 件（${mode}）`;
      const over = invoke(root, provider, make(targetPaths(HARD_LIMIT_TARGETS + 1), root), env);
      assertDenied(over, label);
      assert.equal(reasonOf(over), targetLimitReason(HARD_LIMIT_TARGETS + 1), label);
      assert.ok(over.elapsed < TARGET_DENY_MS, `${label}: ${over.elapsed.toFixed(0)} ms`);
      t.diagnostic(`${label}: deny ${over.elapsed.toFixed(0)} ms`);
      if (env === DRIVE) drives += 1;
    }
  }
  // 無人でも、ちょうど上限は止めない。
  assertNothing(invoke(root, "claude", TARGET_FORMS[0][2](targetPaths(HARD_LIMIT_TARGETS), root), LOOP), "claude", "loop でちょうど");
  // drive の deny は他の deny と同じく work/hook-events に記録する。
  const events = await readdir(join(root, "work/hook-events"));
  assert.equal(events.length, drives);
  for (const event of events) assert.equal(JSON.parse(await readFile(join(root, "work/hook-events", event), "utf8")).reason, targetLimitReason(HARD_LIMIT_TARGETS + 1));
});

test("同じパスを 2 万回並べた形は 1 件と数えて通常の判定（src は通し、.claude/settings.json は管理ファイルの理由で deny）、上限ちょうどの最悪の形も案件の hook 全体が 8 秒の内", async (t) => {
  // 書き込み先は重複を除き、最初に出た順に並べる（productEditDenial は先頭から調べるので、止める理由は除く前と同じ）。
  assert.deepEqual(toolCallOf({ tool_name: "apply_patch", tool_input: { input: patchOf(["b.ts", "a.ts", "b.ts", "a.ts"]) } }).targets, ["b.ts", "a.ts"]);
  assert.deepEqual(toolCallOf({ tool_name: "MultiEdit", tool_input: { file_path: "a.ts", edits: [{ file_path: "a.ts" }, { path: "b.ts" }, "a.ts"] } }).targets, ["a.ts", "b.ts"]);
  const root = await hookFixture(t, { product: true });
  for (const [name, provider, make] of TARGET_FORMS) {
    for (const path of ["src/a.ts", ".claude/settings.json"]) {
      const label = `${name} ${path} × 20000`;
      const payload = make(Array.from({ length: 20000 }, () => path), root);
      assert.deepEqual(toolCallOf(payload).targets, [path], label);
      const result = invoke(root, provider, payload);
      if (path === "src/a.ts") assertNothing(result, provider, label);
      else {
        assertDenied(result, label);
        assert.match(reasonOf(result), /安全装置のためエージェントが変更できません/, label);
      }
      assert.ok(result.elapsed < HOOK_GUARD_MS, `${label}: ${result.elapsed.toFixed(0)} ms`);
      t.diagnostic(`${label}: ${decisionOf(result)} ${result.elapsed.toFixed(0)} ms`);
    }
  }
  // 上限ちょうどの異なる書き込み先を、それぞれ 20 回ずつ並べても上限の内（重複を除いて数える）。
  const repeated = targetPaths(HARD_LIMIT_TARGETS).flatMap(path => Array.from({ length: 20 }, () => path));
  const many = invoke(root, "claude", TARGET_FORMS[0][2](repeated, root));
  assertNothing(many, "claude", `${repeated.length} 個（異なるのは ${HARD_LIMIT_TARGETS} 件）`);
  assert.ok(many.elapsed < HOOK_GUARD_MS, `${many.elapsed.toFixed(0)} ms`);
  t.diagnostic(`${repeated.length} 個（異なるのは ${HARD_LIMIT_TARGETS} 件）: 通す ${many.elapsed.toFixed(0)} ms`);
  // 上限のすぐ内側の最悪の形: 凍結の読めない承認があり、どの書き込み先もパスの字数の上限ちょうど（HARD_LIMIT_TARGET_CHARS）で、無いフォルダー a/ を
  // 1 段ずつ重ねた深い所（場所を調べる時に親を 1 段ずつ辿り、1 件の時間が段の数の 2 乗で増える）。件数は上限ちょうどと、
  // 判定が予算の内に終わり記録の補助が締め切り（RECORD_DEADLINE_MS）を越えて 1 件を調べ終わる形が最も遅かった 100 件。
  // 判定が予算の内に終われば通し、記録の補助は締め切りで打ち切る。判定が予算を過ぎれば予算の deny。どちらも 8 秒の内。
  for (const [path, content] of Object.entries(VERDICT_BROKEN)) await put(root, path, content);
  for (const count of [HARD_LIMIT_TARGETS, 100]) {
    const label = `上限ちょうど ${HARD_LIMIT_TARGET_CHARS} 字の深いパス ${count} 件・凍結の読めない承認`;
    const paths = Array.from({ length: count }, (_, index) => pathOfLength(HARD_LIMIT_TARGET_CHARS, index + count * 10));
    assert.ok(paths.every(path => path.length === HARD_LIMIT_TARGET_CHARS), label);
    const deep = invoke(root, "claude", TARGET_FORMS[0][2](paths, root));
    assert.equal(deep.status, 0, deep.stderr);
    assert.ok(decisionOf(deep) === "none" || reasonOf(deep) === budgetReason(), `${label}: ${decisionOf(deep)} ${reasonOf(deep)}`);
    assert.ok(deep.elapsed < HOOK_GUARD_MS, `${label}: ${deep.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${label}: ${decisionOf(deep)} ${deep.elapsed.toFixed(0)} ms`);
  }
});

// 書き込み先を実体の場所に直す時に足したファイルシステムの読み取り（ストリームの指定を落とした読み方・行き先の無いリンクの確かめ・
// 名前の数（hardlink）の確かめ・loop の保護が見る実体の名前）を含めても、書き込み先の数の上限のすぐ内側の形で、判定は時間の予算の内に終わる。
// 判定そのものの時間は同じ process の判定（policyDecision）で測り、時間の予算（POLICY_BUDGET_MS）と比べる。代表の形は hook 全体を起こし、
// 判定が予算の内に終わって通す事（予算を過ぎると hook は予算の理由で deny する）と、hook 全体が 8 秒の内に終わる事を確かめる。
// 案件の hook 全体の時間には、判定の後の記録の補助の時間（書き込み先が 1,000 件だと締め切り RECORD_DEADLINE_MS まで使う。上の試験と同じ）が入る。
test("実体の場所 AC-11: 書き込み先が上限ちょうど（1,000 件）で、どれも読み方が 2 つになる形（ストリームの指定つき）・実在のファイル・行き先の無いリンクを通る形・案件でない根の loop でも、判定は時間の予算の内に終わって通し、hook 全体が 8 秒の内", async (t) => {
  const stream = paths => paths.map(path => `${path}::$DATA`);
  const TALK = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" }, UNATTENDED = { HARNESS_LOOP_ID: "loop-under-test", HARNESS_DRIVE_ID: "" };
  // 同じ process の判定の時間。見るのは判定そのものの時間なので、予算を超えた時だけもう 1 回測り、速い方を予算と比べる
  // （全回帰の負荷で 1 回だけ遅れた分を除く。どちらの回も、判定が通す事は確かめる）。
  const judged = async (root, [name, , make], paths, env, label) => {
    assert.equal(paths.length, HARD_LIMIT_TARGETS, label);
    let elapsed = Infinity;
    for (let round = 0; round < 2 && !(elapsed < POLICY_BUDGET_MS); round += 1) {
      const started = performance.now();
      const decision = await policyDecision(root, make(paths, root), { env });
      elapsed = Math.min(elapsed, performance.now() - started);
      assert.equal(decision.action, "none", `${label}（${name}）: ${decision.reason}`);
    }
    assert.ok(elapsed < POLICY_BUDGET_MS, `${label}（${name}）: 判定 ${elapsed.toFixed(0)} ms`);
    t.diagnostic(`${label}（${name}）${paths.length} 件: 判定 ${elapsed.toFixed(0)} ms`);
  };
  // hook 全体。
  const hooked = (root, [name, provider, make], paths, env, label) => {
    const result = invoke(root, provider, make(paths, root), env);
    assertNothing(result, provider, `${label}（${name}）`);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${label}（${name}）: ${result.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${label}（${name}）${paths.length} 件: hook 全体で通す ${result.elapsed.toFixed(0)} ms`);
  };
  const product = await hookFixture(t, { product: true });
  // 1. 案件で、まだ無いファイルへのストリームの指定つき（Windows では書かれたままの読み方と、指定を落とした読み方の 2 つを調べる。ほかの OS では 1 つ）。
  await judged(product, TARGET_FORMS[0], stream(targetPaths(HARD_LIMIT_TARGETS)), TALK, "案件・ストリームの指定つき（対話）");
  await judged(product, TARGET_FORMS[1], stream(targetPaths(HARD_LIMIT_TARGETS, { offset: 2000 })), UNATTENDED, "案件・ストリームの指定つき（loop）");
  await judged(product, TARGET_FORMS[2], stream(targetPaths(HARD_LIMIT_TARGETS, { depth: 3, offset: 4000 })), TALK, "案件・無いフォルダー 3 段の下のストリームの指定つき（対話）");
  hooked(product, TARGET_FORMS[0], stream(targetPaths(HARD_LIMIT_TARGETS, { offset: 6000 })), {}, "案件・ストリームの指定つき（対話）");
  // 2. 案件で、実在のファイル（1 件ごとに名前の数を確かめる）。
  const existing = targetPaths(HARD_LIMIT_TARGETS, { offset: 8000 });
  await mkdir(join(product, "src"), { recursive: true });
  await Promise.all(existing.map(path => writeFile(join(product, path), "x")));
  await judged(product, TARGET_FORMS[0], existing, TALK, "案件・実在のファイル（対話）");
  await judged(product, TARGET_FORMS[3], existing, UNATTENDED, "案件・実在のファイル（loop）");
  // 3. 案件で、行き先の無い junction を通る形（リンクの行き先を読んで、行き先の場所で判定する）。junction は Windows の物なので、ほかの OS では確かめない。
  // リンクも行き先も、試験の一時フォルダーの中だけ。
  if (process.platform === "win32") {
    const made = spawnSync("cmd", ["/c", "mklink", "/J", join(product, "src", "jn"), join(product, "lib-new")], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    await judged(product, TARGET_FORMS[0], Array.from({ length: HARD_LIMIT_TARGETS }, (_, index) => `src/jn/f${index}.ts`), TALK, "案件・行き先の無い junction を通る形（対話）");
  } else t.diagnostic("行き先の無い junction を通る形は Windows でだけ確かめる");
  // 4. 案件でない根の loop（loop の保護が、書き込み先を実体の名前に直して見る。対話は場所を調べない）。
  const plain = await hookFixture(t);
  await judged(plain, TARGET_FORMS[0], targetPaths(HARD_LIMIT_TARGETS), UNATTENDED, "案件でない根（loop）");
  await judged(plain, TARGET_FORMS[2], stream(targetPaths(HARD_LIMIT_TARGETS, { offset: 2000 })), UNATTENDED, "案件でない根・ストリームの指定つき（loop）");
  hooked(plain, TARGET_FORMS[3], stream(targetPaths(HARD_LIMIT_TARGETS, { offset: 4000 })), LOOP, "案件でない根・ストリームの指定つき（loop）");
});

// シェルの書込み先の、同じ場所を指す別の書き方（PowerShell の provider の表記 FileSystem::、bash の ~+・/proc/self/cwd、前置きの \??\）は、
// 書かれたままの読み方に、読み替えた読み方を足して判定する。どの語もその書き方の入力では、書込み先ごとの読み方が 1 つ増える。
// 大きさの上限のすぐ内側（書き込み先の見積もりが上限の 8 割を超える。写し元×写し先 10）の形でも、判定は時間の予算の内に終わる。
// 測り方は上の試験と同じ（判定そのものの時間は同じ process の判定で測って予算と比べ、hook 全体も起こして、予算の理由で止まらない事と 8 秒の内を確かめる）。
test("実体の場所 AC-11: シェルの書込み先のどの語も同じ場所を指す別の書き方（FileSystem::・~+・/proc/self/cwd・\\??\\）で、大きさの上限のすぐ内側の形でも、判定は時間の予算の内に終わって通し、hook 全体が 8 秒の内", async (t) => {
  const TALK = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const product = await hookFixture(t, { product: true });
  const list = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  // 写し元 s 個 × 写し先 10 個。at は、根からの相対の名前を、その書き方の語にする。
  const copyItemAt = at => s => `Copy-Item ${list(s, index => at(`apps/f${index}.ts`)).join(",")} ${at("apps/dst")} ${list(10, index => `-Destination ${at(`apps/d${index}`)}`).join(" ")}`;
  const cpAt = at => s => `cp ${list(10, index => `-t ${at(`apps/d${index}`)}`).join(" ")} ${list(s, index => at(`apps/f${index}.ts`)).join(" ")}`;
  const FORMS = [
    ["PowerShell の Copy-Item（相対の FileSystem::）", "powershell", copyItemAt(path => `FileSystem::${path}`)],
    ["PowerShell の Copy-Item（絶対の FileSystem::）", "powershell", copyItemAt(path => `'FileSystem::${join(product, path)}'`)],
    ["bash の cp -t（~+/）", "bash", cpAt(path => `~+/${path}`)],
    ["bash の cp -t（/proc/self/cwd/）", "bash", cpAt(path => `/proc/self/cwd/${path}`)],
    // 前置きの \??\ は Windows の書き方。
    ...(process.platform === "win32" ? [["bash の cp -t（'\\??\\…'）", "bash", cpAt(path => `'\\??\\${join(product, path)}'`)]] : []),
  ];
  for (const [name, shell, make] of FORMS) {
    const command = largestInside(make, [shell]);
    assert.equal(gateOfShells(command, { shells: [shell] }).oversize, false, name);
    const targets = sizeOf(command, { shell }).targets;
    assert.ok(targets > LIMITS.targets * 0.8, `${name}: targets ${targets}`);
    const provider = providerOf(shell), payload = shellPayload(provider, shell, command, { cwd: product });
    // 同じ process の判定の時間。予算を超えた時だけもう 1 回測り、速い方を予算と比べる（全回帰の負荷で 1 回だけ遅れた分を除く。どちらの回も、判定が通す事は確かめる）。
    let elapsed = Infinity;
    for (let round = 0; round < 2 && !(elapsed < POLICY_BUDGET_MS); round += 1) {
      const started = performance.now();
      const decision = await policyDecision(product, payload, { env: TALK });
      elapsed = Math.min(elapsed, performance.now() - started);
      assert.equal(decision.action, "none", `${name}: ${decision.reason}`);
    }
    assert.ok(elapsed < POLICY_BUDGET_MS, `${name}: 判定 ${elapsed.toFixed(0)} ms`);
    // hook 全体。判定が予算を過ぎると hook は予算の理由で deny するので、何も出さない事で予算の内と分かる。
    const result = invoke(product, provider, payload);
    assertNothing(result, provider, name);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${name}: ${result.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${name}（targets ${targets}・${command.length} 字）: 判定 ${elapsed.toFixed(0)} ms、hook 全体で通す ${result.elapsed.toFixed(0)} ms`);
  }
});

// bash の >& ファイルと、PowerShell の名前がファイルの場所の変数（${C:\…}・${FileSystem::…}）への代入は、書き込み先を増やす。
// - >& の後ろの語は、今までの読み方（引数）に足して、リダイレクトの書き込み先にする（>&2名前 の形は、1 語で書き込み先が 2 つになる）。
// - 代入先は 1 つずつ書き込み先にする。空白を挟まなければ 1 語にいくつも書けるので、大きさの見積もりは語の中の数を数える
//   （引用やヒアドキュメントで書いたスクリプトを bash から PowerShell へ渡す形も数える。数えないと、cd を 5 回と 1 語に約 1,900 個の形で 34〜55 秒かかった）。
// 大きさの上限のすぐ内側（cd を 5 回で場所の候補 32。書き込み先の見積もりが上限の 8 割を超える）の形でも、判定は時間の予算の内に終わる。
// これらの形は、場所の候補が多い書き込みとして承認に回る（対話で ask）。判定そのものの時間は同じ process の判定で測って予算と比べ、hook 全体も起こして、
// 同じ承認が返る事（判定が予算を過ぎると、hook は予算の理由で deny する）と 8 秒の内を確かめる。
test("実体の場所 AC-11: bash の >& ファイルと、PowerShell の名前がファイルの場所の変数への代入を、大きさの上限のすぐ内側まで並べた形（cd を 5 回。引用・ヒアドキュメントで PowerShell へ渡す形を含む）でも、判定は時間の予算の内に終わり、hook 全体が 8 秒の内", async (t) => {
  const TALK = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const product = await hookFixture(t, { product: true });
  const list = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const CD5 = { bash: "cd a; cd b; cd c; cd d; cd e; ", powershell: "Set-Location a; Set-Location b; Set-Location c; Set-Location d; Set-Location e; " };
  // rm に、書き方 at の行き先を s 個。
  const redirects = at => s => `${CD5.bash}rm ${list(s, index => at(`s${index}`)).join(" ")}`;
  // 1 語に並べた s 個の変数への代入（${名前},${名前},…=1）。wrap は、別のシェルへ渡す形。
  const assigned = (at, shell = "powershell", wrap = text => text) => s => `${CD5[shell]}${wrap(`${list(s, index => `\${${at(`s${index}`)}}`).join(",")}=1`)}`;
  const FORMS = [
    ["bash の >& 名前", "bash", redirects(name => `>& ${name}`)],
    ["bash の >&2名前（1 語が引数とリダイレクトの書き込み先になる）", "bash", redirects(name => `>&2${name}`)],
    ["bash の >& ~+/名前", "bash", redirects(name => `>& ~+/${name}`)],
    ["bash の >& /proc/self/cwd/名前", "bash", redirects(name => `>& /proc/self/cwd/${name}`)],
    ["PowerShell の ${FileSystem::相対} への代入", "powershell", assigned(name => `FileSystem::${name}`)],
    ["PowerShell の ${FileSystem::絶対} への代入", "powershell", assigned(name => `FileSystem::${join(product, "src", name)}`)],
    ["bash から pwsh -Command '…' で渡す代入", "bash", assigned(name => `FileSystem::${name}`, "bash", text => `pwsh -Command '${text}'`)],
    ["bash からヒアドキュメントで pwsh へ渡す代入", "bash", assigned(name => `FileSystem::${name}`, "bash", text => `pwsh -Command - <<'EOF'\n${text}\nEOF`)],
    // ドライブの形（${C:名前}・${C:\…}）は Windows の書き方。
    ...(process.platform === "win32" ? [["PowerShell の ${C:名前}（ドライブ相対）への代入", "powershell", assigned(name => `${product.slice(0, 2)}${name}`)],
      ["PowerShell の ${C:\\…}（絶対）への代入", "powershell", assigned(name => join(product, "src", name))]] : []),
  ];
  for (const [name, shell, make] of FORMS) {
    const command = largestInside(make, [shell]);
    assert.equal(gateOfShells(command, { shells: [shell] }).oversize, false, name);
    const targets = sizeOf(command, { shell }).targets;
    assert.ok(targets > LIMITS.targets * 0.8, `${name}: targets ${targets}`);
    const provider = providerOf(shell), payload = shellPayload(provider, shell, command, { cwd: product });
    // 同じ process の判定の時間。予算を超えた時だけもう 1 回測り、速い方を予算と比べる（上の試験と同じ）。
    let elapsed = Infinity;
    for (let round = 0; round < 2 && !(elapsed < POLICY_BUDGET_MS); round += 1) {
      const started = performance.now();
      const decision = await policyDecision(product, payload, { env: TALK });
      elapsed = Math.min(elapsed, performance.now() - started);
      assert.equal(decision.action, "ask", `${name}: ${decision.reason}`);
      assert.match(decision.reason, /危険な語の組（[^）]*places: cd ×5/, name);
    }
    assert.ok(elapsed < POLICY_BUDGET_MS, `${name}: 判定 ${elapsed.toFixed(0)} ms`);
    // hook 全体。判定が予算を過ぎると hook は予算の理由で deny するので、同じ承認が返る事で予算の内と分かる。
    const result = invoke(product, provider, payload);
    assertAsked(result, name);
    assert.notEqual(reasonOf(result), budgetReason(), name);
    assert.match(reasonOf(result), /危険な語の組（[^）]*places: cd ×5/, name);
    assert.ok(result.elapsed < HOOK_GUARD_MS, `${name}: ${result.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${name}（targets ${targets}・${command.length} 字）: 判定 ${elapsed.toFixed(0)} ms、hook 全体で承認に回す ${result.elapsed.toFixed(0)} ms`);
  }
});

test("案件の編集のツールの書き込み先のパスが硬い上限（HARD_LIMIT_TARGET_CHARS）ちょうどなら止めず、1 字でも超えたら対話・無人とも予算より十分前に deny（1 件の深く長いパスで host の 10 秒を超えた形を含む）", async (t) => {
  assert.equal(HARD_LIMIT_TARGET_CHARS, 1024);
  assert.equal(targetLengthReason(1025), "書き込み先のパスが長すぎて判定できない。短いパスで実行する（編集の書き込み先のパスが 1025 字で、硬い上限 1024 字を超えました）。");
  const root = await hookFixture(t, { product: true });
  // 1 件の書き込み先を持つツール（Write・Edit）と、多くの書き込み先を持つツール（4 つの形）。
  const SINGLE_FORMS = [
    ["Write", "claude", (paths, at) => ({ tool_name: "Write", tool_input: { file_path: paths[0], content: "x" }, cwd: at, session_id: "s-targets" })],
    ["Edit", "claude", (paths, at) => ({ tool_name: "Edit", tool_input: { file_path: paths[0], old_string: "a", new_string: "b" }, cwd: at, session_id: "s-targets" })],
    ["create（copilot）", "copilot", (paths, at) => ({ toolName: "create", toolArgs: { path: paths[0], content: "x" }, cwd: at, sessionId: "s-targets" })],
  ];
  for (const [name, provider, make] of [...SINGLE_FORMS, ...TARGET_FORMS]) {
    const inside = invoke(root, provider, make([pathOfLength(HARD_LIMIT_TARGET_CHARS)], root));
    assertNothing(inside, provider, `${name} ${HARD_LIMIT_TARGET_CHARS} 字`);
    assert.ok(inside.elapsed < HOOK_GUARD_MS, `${name} ちょうど: ${inside.elapsed.toFixed(0)} ms`);
    t.diagnostic(`${name} ${HARD_LIMIT_TARGET_CHARS} 字: 通す ${inside.elapsed.toFixed(0)} ms`);
    // 1 字超え（ふつうのパスの後ろに 1 件だけ長いパスを混ぜた形も）。
    for (const paths of [[pathOfLength(HARD_LIMIT_TARGET_CHARS + 1)], ["src/a.ts", "src/b.ts", pathOfLength(HARD_LIMIT_TARGET_CHARS + 1)]]) {
      if (paths.length > 1 && SINGLE_FORMS.some(([single]) => single === name)) continue;
      const over = invoke(root, provider, make(paths, root));
      assertDenied(over, `${name} ${HARD_LIMIT_TARGET_CHARS + 1} 字`);
      assert.equal(reasonOf(over), targetLengthReason(HARD_LIMIT_TARGET_CHARS + 1), name);
      assert.ok(over.elapsed < TARGET_DENY_MS, `${name} 1 字超え: ${over.elapsed.toFixed(0)} ms`);
    }
  }
  // 深く重ねた 1 件の形（src/ と a/ を 1 万 5 千段・1 万 1 千段重ねた 1 件。上限が無いと 10.3 秒・9.0〜10.4 秒で通る）は、対話・無人とも main で deny。
  for (const [name, provider, make, levels] of [[...SINGLE_FORMS[0], 15000], [...TARGET_FORMS[0], 11000]]) {
    const path = `src/${"a/".repeat(levels)}f0.ts`;
    for (const [mode, env] of [["対話", {}], ["loop", LOOP], ["drive", DRIVE]]) {
      const label = `${name} ${path.length} 字（${mode}）`;
      const result = invoke(root, provider, make([path], root), env);
      assertDenied(result, label);
      assert.equal(reasonOf(result), targetLengthReason(path.length), label);
      assert.ok(result.elapsed < TARGET_DENY_MS, `${label}: ${result.elapsed.toFixed(0)} ms`);
      t.diagnostic(`${label}: deny ${result.elapsed.toFixed(0)} ms`);
    }
  }
  // 子へ渡す前の main と、同じ process の判定の段階 0 は同じ理由。
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const input = TARGET_FORMS[1][2](["src/a.ts", pathOfLength(HARD_LIMIT_TARGET_CHARS + 5)], root);
  for (const decision of [await policyDecision(root, input, { env: none }), await policyWithinBudget(root, input, { env: none, now: () => 0 })]) {
    assert.equal(decision.action, "deny");
    assert.equal(decision.hardLimit, true);
    assert.equal(decision.reason, targetLengthReason(HARD_LIMIT_TARGET_CHARS + 5));
  }
  // ハーネス本体では見ない（場所を調べる処理が走らないので遅くならない）。対話は今と同じく通す。
  const plain = await hookFixture(t);
  for (const [name, provider, make] of [SINGLE_FORMS[0], TARGET_FORMS[0]]) {
    assertNothing(invoke(plain, provider, make([`src/${"a/".repeat(15000)}f0.ts`], plain)), provider, `ハーネス本体 ${name}`);
  }
});

test("書き込み先の数の上限は案件の編集のツールだけ（ハーネス本体・編集でないツールは今と同じ）、子へ渡す前の main と判定の段階 0 で同じ理由", async (t) => {
  // 上限で見るツールは、管理ファイルの判定と記録の補助（tools/lib/edit-records.mjs の EDIT_TOOL）が走るツールと同じ。
  const records = await readFile(join(repository, "tools/lib/edit-records.mjs"), "utf8");
  assert.ok(records.includes(`const EDIT_TOOL = ${TARGET_LIMIT_TOOL};`), "edit-records.mjs の EDIT_TOOL と同じ");
  const over = targetPaths(HARD_LIMIT_TARGETS + 1);
  // ハーネス本体: 対話は今と同じく通し、無人も保護対象が無ければ通す。保護対象があれば今と同じ自律ループの理由で deny。
  const plain = await hookFixture(t);
  for (const [name, provider, make] of TARGET_FORMS) {
    assertNothing(invoke(plain, provider, make(over, plain)), provider, `ハーネス本体 ${name}`);
    assertNothing(invoke(plain, provider, make(over, plain), LOOP), provider, `ハーネス本体 ${name}（loop）`);
    const loop = invoke(plain, provider, make([...over, "harness/workloads.json"], plain), LOOP);
    assertDenied(loop, `ハーネス本体 ${name}（loop・保護対象）`);
    assert.equal(reasonOf(loop), PROTECTED_LOOP_REASON);
  }
  // 案件でも、編集でないツール（書き込み先の欄を持つ読み取りのツール）は数えない。
  const product = await hookFixture(t, { product: true });
  assertNothing(invoke(product, "copilot", { toolName: "read_files", toolArgs: { files: over }, cwd: product }), "copilot", "read_files");
  // 子へ渡す前の main（policyWithinBudget）と、同じ process の判定の段階 0（policyDecision）は同じ理由。上限の外では保護対象があっても上限の理由。
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  for (const paths of [over, [".claude/settings.json", ...over]]) {
    for (const [name, , make] of TARGET_FORMS) {
      const input = make(paths, product);
      const direct = await policyDecision(product, input, { env: none });
      const budgeted = await policyWithinBudget(product, input, { env: none, now: () => 0 });
      for (const decision of [direct, budgeted]) {
        assert.equal(decision.action, "deny", name);
        assert.equal(decision.hardLimit, true, name);
        assert.equal(decision.reason, targetLimitReason(paths.length), name);
      }
      assert.deepEqual(budgeted.targets, direct.targets, name);
    }
  }
});

// ---- メタデータを読むだけの databricks の呼び出しは、最終の判定でも対話では通す ----
test("読むだけの databricks AC-4: 案件の対話で、変数・ループの付いたメタデータを読むだけの databricks は最終の判定が通し、書き込みは今までどおり止めるか承認に回し、無人（HARNESS_DRIVE_ID）では読むだけの形も deny", async (t) => {
  const product = await hookFixture(t, { product: true });
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const decide = (tool, command, env) => policyDecision(product, { tool_name: tool, tool_input: { command }, cwd: product }, { env, deadline: null });
  const loop = "for s in a b; do databricks tables list main $s --profile DEV; done";
  const reads = [loop, 'databricks tables list main "$SCHEMA" --profile DEV', "databricks bundle validate -t dev --profile DEV # check"];
  // 要件の「承認を求めなくなる例」の 7 つ。
  const relieved = [...reads, 'databricks tables list main default --profile "$PROFILE"', 'databricks catalogs list --profile DEV; databricks schemas list "$CATALOG" --profile DEV',
    "if databricks tables exists main.a.b --profile DEV; then echo ok; fi", 'databricks tables list main "$S" -o json | jq -r ".[].name" | head -5'];
  const plain = await hookFixture(t, {});
  for (const tool of ["Bash", "PowerShell"]) {
    for (const command of reads) assert.equal((await decide(tool, command, none)).action, "none", `${tool}: ${command}（対話）`);
    // 書き込み・中身を読む操作は今までどおり（none にならない）。
    for (const command of ['databricks jobs delete "$ID"', 'databricks fs cat "$P" --profile DEV', 'databricks tables list "$X"; databricks jobs delete 1', 'sudo databricks tables list "$X"']) {
      assert.match((await decide(tool, command, none)).action, /^(?:ask|deny)$/, `${tool}: ${command}（対話）`);
    }
    // 無人では、読むだけの形も今までどおり deny（細かい判定の無人の deny。この変更で変わるのは対話の ask だけ）。
    for (const command of reads) assert.equal((await decide(tool, command, { ...none, ...DRIVE })).action, "deny", `${tool}: ${command}（無人）`);
    // 無人のループ（HARNESS_LOOP_ID だけ）でも同じ。関門は無人では証明を使わず、databricks の組を数えて deny のまま。案件でない場所でも同じ。
    for (const command of [...relieved, 'databricks jobs list "$X" | tee out.json']) {
      assert.equal((await decide(tool, command, { ...none, ...LOOP })).action, "deny", `${tool}: ${command}（無人のループ）`);
      assert.equal((await policyDecision(plain, { tool_name: tool, tool_input: { command }, cwd: plain }, { env: { ...none, ...LOOP }, deadline: null })).action, "deny", `${tool}: ${command}（無人のループ、案件でない）`);
    }
  }
  // 証明の条件を満たすように見えて、出力の行き先・操作を差し替えられる形は、最終の判定でも通さない（囲みの出力を別のシェルへ、スプラッティング、
  // コメントの中の引用符で次の行のパイプを隠す、ヒアドキュメントの終わりの行の読み違い、表示の道具の引数の置換）。
  const nl = String.fromCharCode(10);
  assert.match((await decide("PowerShell", "databricks -p @x jobs get 1", none)).action, /^(?:ask|deny)$/, "PowerShell: スプラッティング（対話）");
  const hidden = ['{ databricks jobs list "$X"; } | sh', `for s in a b; do databricks tables list main $s # "${nl}done | sh # "`,
    `sh <<EOF${nl} EOF${nl}echo $(databricks jobs list "$X")${nl}EOF`, "echo $(databricks current-user me --profile DEV)",
    // 同じ入力の別の文が、受け手の名前・環境・databricks の指す先の意味を変える形（閉じた一覧に無い文があれば証明しない）。
    'BASH_CMDS[head]=/tmp/x; databricks jobs list "$X" | head', `shopt -s expand_aliases${nl}BASH_ALIASES[head]=sh${nl}databricks jobs list "$X" | head`,
    'functions[head]=perl; databricks jobs list "$X" | head', 'databricks jobs list "$X"; databricks.ps1 fs cat "$Y"', 'databricks jobs list "$X"; ./databricks.sh fs cat "$Y"',
    "databricks jobs list $x > variable:r; Invoke-Item $r", '$env:PSModulePath = "C:/x"; databricks jobs list $x | head',
    '$PSDefaultParameterValues["Select-Object:OutVariable"] = "r"; databricks jobs list $x | Select-Object', "databricks jobs list $x | where name -like x",
    "Set-Location C:/x; databricks bundle validate -t $t", '$x = 1; databricks jobs list $x', 'cd /x; databricks jobs list "$X"',
    // 逆斜線の直後が CR と LF の形（bash・zsh は行継続と読まず、次の LF で文を切る）、for の変数の名前に zsh の特別な変数、受け手の uniq の位置引数。
    `databricks jobs list "$X" ${String.fromCharCode(92, 13, 10)}BASH_CMDS[head]=/tmp/x${nl}databricks jobs list "$X" | head`, `databricks jobs list "$X" | head ${String.fromCharCode(92, 13, 10)}sh`,
    "for module_path in /tmp/x; do databricks jobs list $commands; done", "for fpath in /tmp/x; do databricks jobs list $s | head; done",
    'databricks jobs list "$X" | uniq - tools/agent-hook.mjs', 'databricks jobs list "$X" | uniq - .git/hooks/pre-push'];
  for (const tool of ["Bash", "PowerShell"]) {
    for (const command of hidden) assert.match((await decide(tool, command, none)).action, /^(?:ask|deny)$/, `${tool}: ${JSON.stringify(command)}（対話）`);
  }
  // シェルの分からないツールは 3 つの読み方の強い方。cmd の読み方が ; で段を分けないので、for 文は ask のまま（止めすぎの受け入れ）。値に変数を付けただけの形は通す。
  assert.equal(gateOfShells(loop, { product: { frozen: [] } }).action, "ask");
  assert.equal(gateOfShells('databricks tables list main "$SCHEMA" --profile DEV', { product: { frozen: [] } }).action, "none");
});

// ---- パイプの入力を受ける書き込み（対象を読み切れない）----
// 対象を読めない前の段から PowerShell の受け手 6 つへ渡す形は、案件でもハーネス本体でも、対話では ask・無人では deny（claude の PowerShell・copilot の powershell）。
// 前の段から読める形は細かい判定が決める（保護したパスなら deny、そうでなければ何もしない）。
test("hook は対象を読めないパイプの入力を受ける書き込みを対話では ask・無人では deny にし、読める形の製品のファイルは通す", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  for (const root of [plain, product]) {
    for (const command of ["Get-Content list.txt | Remove-Item", "$x | Move-Item -Destination apps/", "Get-ChildItem apps | ForEach-Object { $_ } | Clear-Content",
      "gci apps | Select-Object -ExpandProperty FullName | ri", "gi apps/*.txt | Remove-Item", "gci -Name | ri",
      "'tools' | gci -Filter agent-hook.mjs | ri", "gi ../tools | gci | ri"]) {
      for (const provider of ["claude", "copilot"]) {
        const talk = invoke(root, provider, shellPayload(provider, "powershell", command));
        assertAsked(talk, `${provider}: ${command}`);
        assert.match(reasonOf(talk), /パイプの入力を受ける書き込み（対象を読み切れない）/, `${provider}: ${command}`);
        // 無人の印は 2 つとも同じ扱い（試験の時間を抑えるため、HARNESS_DRIVE_ID は案件の copilot だけで確かめる）。
        for (const env of root === product && provider === "copilot" ? [LOOP, DRIVE] : [LOOP]) {
          const alone = invoke(root, provider, shellPayload(provider, "powershell", command), env);
          assertDenied(alone, `${provider}: ${command} ${Object.keys(env)[0]}`);
          assert.match(reasonOf(alone), /パイプの入力を受ける書き込み（対象を読み切れない）/, `${provider}: ${command}`);
        }
      }
    }
  }
  // 止めすぎない（案件）: 読める前の段の製品のファイル・保護していないフォルダーの再帰の無い一覧・引数に対象のある受け手。
  // 再帰の一覧を削除へ渡す形は、フォルダーごとの削除として deny（find … -delete と同じ扱い）。
  for (const provider of ["claude", "copilot"]) {
    for (const env of [{}, LOOP]) { const result = invoke(product, provider, shellPayload(provider, "powershell", "gci dist -Recurse | ri"), env); assertDenied(result, `${provider}: gci dist -Recurse | ri`); assert.match(reasonOf(result), /フォルダーごとの削除/, provider); }
  }
  for (const command of ["gci tmp | Remove-Item", "'apps/old.txt' | Remove-Item", "gci dist | ri", "Get-Content a.txt | Set-Content b.txt",
    "gi apps/a.txt | Move-Item -Destination apps/archive/", "Get-ChildItem apps | Select-Object Name"]) {
    for (const provider of ["claude", "copilot"]) {
      for (const env of [{}, LOOP]) assertNothing(invoke(product, provider, shellPayload(provider, "powershell", command), env), provider, `${provider}: ${command}`);
    }
  }
});

// ---- cmd の読み直し（要件 2026-12-17 の受入条件 7）----
// hook を process として起こし、環境に _VOLTA_TOOL_RECURSION を置く（Volta の入口を通って起きた hook と同じ環境。実際の PATH・Volta には頼らない）。
test("cmd の読み直し AC-07: 環境に _VOLTA_TOOL_RECURSION がある hook は、Windows では記録のコマンドの値の字を両 provider・対話と無人で拒否し、理由に実体の node の場所を書く（Windows でない OS では判定が変わらない）", async (t) => {
  const commands = ["node tools/harness.mjs log --summary 'R&D の件'", `node tools/harness.mjs intake answer --id r1 --question Q-01 --answer '売上は "純額" です'`];
  for (const product of [false, true]) {
    const root = await hookFixture(t, { product });
    for (const provider of ["claude", "copilot"]) for (const shell of ["bash", "powershell"]) for (const loop of ["", "L1"]) for (const command of commands) {
      const label = `[${product ? "案件" : "案件でない"}・${provider}・${shell}・${loop ? "無人" : "対話"}] ${command}`;
      const payload = shellPayload(provider, shell, command);
      const entry = invoke(root, provider, payload, { HARNESS_LOOP_ID: loop, _VOLTA_TOOL_RECURSION: "1" });
      if (process.platform === "win32") {
        assertDenied(entry, label);
        const reason = reasonOf(entry);
        assert.match(reason, /cmd\.exe を通る入口/, label);
        assert.ok(reason.includes(`& '${process.execPath}' …`), `${label}: PowerShell の書き方の実体の node の場所: ${reason}`);
        assert.ok(reason.includes(`'${process.execPath.replaceAll("\\", "/")}' …`), `${label}: bash の書き方の実体の node の場所: ${reason}`);
        assert.match(reason, /字を削らず、言い換えずに、そのまま渡してください/, label);
      } else {
        const plain = invoke(root, provider, payload, { HARNESS_LOOP_ID: loop, _VOLTA_TOOL_RECURSION: undefined });
        assert.equal(entry.status, 0, entry.stderr);
        assert.equal(entry.raw, plain.raw, `${label}: Windows でない OS では判定が変わらない`);
        assert.doesNotMatch(entry.raw, /cmd\.exe/, label);
      }
    }
    // 字の無い日常の形と、理由の文のとおりに実体の node で呼び直した形は、入口の環境でも拒否にならない。
    for (const command of ["node tools/harness.mjs context", `'${process.execPath.replaceAll("\\", "/")}' tools/harness.mjs log --summary 'R&D の件'`]) {
      const result = invoke(root, "claude", shellPayload("claude", "bash", command), { _VOLTA_TOOL_RECURSION: "1" });
      assert.equal(result.status, 0, result.stderr);
      assert.notEqual(decisionOf(result), "deny", `${command}: ${result.raw.slice(0, 300)}`);
      assert.doesNotMatch(result.raw, /cmd\.exe を通る入口/, command);
    }
  }
});

// ---- 配備の確認を飛ばす旗（--auto-approve・--force・--force-lock）: 最終の判定（policyDecision）で、対話でも無人でも deny ----
test("配備の確認を飛ばす旗を付けた配備は、Claude Code と Copilot の入力・案件と案件でない場・対話と無人（loop・drive）のどれでも deny になり、旗の無い dev への配備は対話と loop で今のとおり何も出さない", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  const talk = { HARNESS_LOOP_ID: "", HARNESS_SESSION_ID: "", HARNESS_DRIVE_ID: "", HARNESS_DRIVE_TASK: "" };
  const inputsOf = (root, command) => [
    ["claude Bash", { tool_name: "Bash", tool_input: { command }, cwd: root }],
    ["claude PowerShell", { tool_name: "PowerShell", tool_input: { command }, cwd: root }],
    ["copilot bash", { toolName: "bash", toolArgs: { command }, cwd: root }],
    ["copilot powershell（文字列の引数）", { toolName: "powershell", toolArgs: JSON.stringify({ command }), cwd: root }],
    ["シェルの分からない端末", { tool_name: "run_in_terminal", tool_input: { command }, cwd: root }],
  ];
  const flagged = [
    "databricks bundle deploy -t dev --profile DEV --auto-approve", "databricks bundle deploy -t dev --profile DEV --force", "databricks bundle deploy -t dev --profile DEV --force-lock",
    "databricks bundle deploy -t dev --profile DEV --auto-approve=true", "databricks apps deploy -t dev --profile DEV --auto-approve", "databricks pipelines deploy -t dev --profile DEV --auto-approve",
    "mywrap databricks bundle deploy -t dev --profile DEV --auto-approve",
    // 値を取る旗の値に -- を書いた形（CLI は -- を値として読み、後ろの旗は効く）。
    "databricks bundle deploy -t dev --profile DEV --log-file -- --auto-approve", "databricks pipelines deploy -t dev --profile DEV --log-file -- --auto-approve",
    // 動詞の前に、値を取る旗の一覧に無い値つきの旗を空白区切りで書いた形（CLI は次の語を値として飛ばして配備の動詞に届く）。
    "databricks --progress-format json bundle deploy -t dev --profile DEV --auto-approve", "databricks bundle --progress-format json deploy -t dev --profile DEV --force",
    "databricks -c abc bundle deploy -t dev --profile DEV --force", "databricks bundle -c abc deploy -t dev --profile DEV --auto-approve",
    "databricks --cluster-id abc bundle deploy -t dev --profile DEV --force-lock", "databricks bundle --select jobs.etl deploy -t dev --profile DEV --auto-approve",
    "databricks --plan plan.json bundle deploy -t dev --profile DEV --auto-approve",
  ];
  for (const [place, root] of [["案件でない場", plain], ["案件", product]]) {
    for (const command of flagged) {
      for (const [label, input] of inputsOf(root, command)) {
        for (const [mode, env] of [["対話", talk], ["loop", { ...talk, ...LOOP }], ["drive", { ...talk, ...DRIVE }]]) {
          const decision = await policyDecision(root, input, { env });
          assert.equal(decision.action, "deny", `${place} ${label} ${mode}: ${command}`);
          // 対話と loop は新しい理由。drive は databricks ごとの無人の deny（今のまま）。
          if (mode !== "drive") assert.match(decision.reason, /配備の確認を飛ばす旗/, `${place} ${label} ${mode}: ${command}`);
        }
      }
    }
    // 旗の無い dev への配備は、対話と loop で今のとおり（何も出さない）。
    for (const command of ["databricks bundle deploy -t dev --profile DEV", "databricks apps deploy -t dev --profile DEV"]) {
      for (const [label, input] of inputsOf(root, command)) {
        for (const [mode, env] of [["対話", talk], ["loop", { ...talk, ...LOOP }]]) {
          assert.equal((await policyDecision(root, input, { env })).action, "none", `${place} ${label} ${mode}: ${command}`);
        }
      }
    }
    // 文字列の中の旗は、対話で何も出さない。
    for (const command of ["git commit -m \"hook: databricks bundle deploy --auto-approve と --force を止める\"", "grep -rn \"bundle deploy --auto-approve\" vendor"]) {
      assert.equal((await policyDecision(root, { tool_name: "Bash", tool_input: { command }, cwd: root }, { env: talk })).action, "none", `${place}: ${command}`);
    }
  }
  // 基盤の決め事（platform.config.json）と配備前の確認の合格の記録がある案件でも、hook 全体（同じ process の policyDecision と、子で起こす hook）で deny。
  const ruled = await platformProject(t);
  const ruledEnv = { DATABRICKS_CONFIG_PROFILE: "", DATABRICKS_HOST: "" };
  for (const command of ["databricks bundle deploy -t dev --profile DEV --auto-approve", "databricks bundle deploy -t dev --profile DEV --force", "databricks bundle deploy -t dev --profile DEV --force-lock",
    "databricks --progress-format json bundle deploy -t dev --profile DEV --auto-approve", "databricks bundle -c abc deploy -t dev --profile DEV --force"]) {
    for (const [label, input] of inputsOf(ruled, command)) {
      for (const [mode, env] of [["対話", talk], ["loop", { ...talk, ...LOOP }]]) {
        const decision = await policyDecision(ruled, input, { env: { ...env, ...ruledEnv } });
        assert.equal(decision.action, "deny", `決め事のある案件 ${label} ${mode}: ${command}`);
        assert.match(decision.reason, /配備の確認を飛ばす旗/, `決め事のある案件 ${label} ${mode}: ${command}`);
        assert.doesNotMatch(decision.reason, /決め事/, `決め事のある案件 ${label} ${mode}: ${command}`);
      }
    }
  }
  for (const [provider, shell] of [["claude", "bash"], ["copilot", "powershell"]]) {
    for (const command of ["databricks bundle deploy -t dev --profile DEV --auto-approve", "databricks --progress-format json bundle deploy -t dev --profile DEV --force"]) {
      const denied = invoke(ruled, provider, shellPayload(provider, shell, command, { cwd: ruled }), ruledEnv);
      assertDenied(denied, `決め事のある案件（子の hook）${provider}: ${command}`);
      assert.match(reasonOf(denied), /配備の確認を飛ばす旗/, `${provider}: ${command}`);
    }
    // 旗の無い dev への配備は、決め事のある案件でも今のとおり通る。
    assertNothing(invoke(ruled, provider, shellPayload(provider, shell, "databricks bundle deploy -t dev --profile DEV", { cwd: ruled }), ruledEnv), provider, `決め事のある案件の旗の無い配備 ${provider}`);
  }
});

// ---- 裏で動かしたシェルの出力を読む・一覧するだけの道具（GitHub Copilot CLI）----
// 実機の記録にあった呼び出し 2 種（引数の形は記録のまま。会話の ID と場所は試験の値）。
const SHELL_OUTPUT_REAL = [
  ["read_powershell", { shellId: "55", delay: 10 }],
  ["list_powershell", {}],
];
// 同じ道具の、PowerShell でない環境での名前。
const SHELL_OUTPUT_OTHER_OS = [
  ["read_bash", { shellId: "3", delay: 10 }],
  ["list_bash", {}],
];
const NO_COMMAND = /シェルのコマンドが空、または文字列ではありません/;
// ---- 日本語の名前だけを理由に承認を求めない ----
// 関門が何も決めなくなった形は、細かい判定が英字の名前の時と同じに決める。危険なコマンドは、hook に渡す文字列としてだけ扱う（実行しない）。
test("実際の hook でも、日本語の名前の普段の形は何も出さず、日本語の名前が混じった守る場所の削除・強制の push・フォルダーごとの削除・配備は deny のまま、似た字・場所の決まらない形は対話で ask・無人で deny", async (t) => {
  const root = await hookFixture(t, { product: true });
  for (const path of ["AGENTS.md", ".claude/settings.json"]) await put(root, path, "x");
  const u = (...codes) => String.fromCharCode(...codes);
  const ascii = text => text.replace(/[\u3041-\u3096\u30A1-\u30FA\u30FC\u4E00-\u9FFF]+/g, "abc");
  // [provider, shell, コマンド]。unknown はシェルの分からない道具（3 つの読み方の強い方）。
  const passing = [
    ["claude", "bash", "rm docs/設計メモ.md"], ["claude", "bash", "git add docs/設計.md && git commit -m \"日本語\" && git push"], ["claude", "bash", "git push origin 機能/設計"],
    ["claude", "bash", "git commit -m \"「設計」を直す。\""], ["claude", "powershell", "Remove-Item docs/設計-draft.md"], ["copilot", "powershell", "Remove-Item -Path \"docs/設計メモ.md\""],
    ["claude", "cmd", "del \"docs\\表示ソフト.md\""], ["copilot", "unknown", "rm docs/設計メモ.md"], ["copilot", "unknown", "git add docs/設計.md && git commit -m \"日本語\" && git push"],
    ["copilot", "bash", "rm docs/設計メモ.md"],
  ];
  for (const [provider, shell, command] of passing) {
    for (const env of [{}, LOOP]) assertNothing(invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), env), provider, `${provider} ${shell} ${JSON.stringify(env)}: ${command}`);
    // 英字の名前に置き換えた同じ形も何も出さない（判定が同じ）。
    assertNothing(invoke(root, provider, shellPayload(provider, shell, ascii(command), { cwd: root })), provider, `${provider} ${shell}: ${ascii(command)}`);
  }
  // deny のまま（対話でも無人でも。英字の名前の時と同じ理由）。
  const denied = [
    ["claude", "bash", "rm 設計.md .claude/settings.json"], ["claude", "bash", "rm 設計/../.claude/settings.json"], ["claude", "bash", "mv 設計.md AGENTS.md"],
    ["claude", "powershell", "Remove-Item 設計.md, .claude/settings.json"], ["copilot", "unknown", "del 設計.md AGENTS.md"], ["copilot", "unknown", "rm 設計.md .claude/settings.json"],
    ["claude", "bash", "git push origin 設計 --force"], ["claude", "bash", "git reset --hard 設計"], ["claude", "bash", "rm -rf 設計"], ["claude", "bash", "databricks bundle deploy -t 本番"],
    ["claude", "powershell", "Remove-Item '設計'-r"], ["copilot", "powershell", "Remove-Item -Recurse -Force 設計"], ["copilot", "unknown", "git push origin 設計 --force"],
  ];
  for (const [provider, shell, command] of denied) {
    const same = invoke(root, provider, shellPayload(provider, shell, ascii(command), { cwd: root }));
    assertDenied(same, `${provider} ${shell}: ${ascii(command)}`);
    for (const env of [{}, LOOP]) {
      const result = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), env);
      assertDenied(result, `${provider} ${shell} ${JSON.stringify(env)}: ${command}`);
      if (!Object.keys(env).length) assert.equal(reasonOf(result), reasonOf(same).replaceAll("abc", command.match(/[\u3041-\u3096\u30A1-\u30FA\u30FC\u4E00-\u9FFF]+/)[0]), command);
    }
  }
  // 似た字・場所の決まらない語・展開は、今までどおり対話で ask・無人で deny（理由に「文字の揺れ」）。
  const asked = [
    ["claude", "bash", "rm ~設計/x"], ["claude", "bash", "rm 設計*"], ["claude", "bash", `rm ${u(0xFF0D, 0xFF52, 0xFF46)} 設計`], ["claude", "bash", `git push 設計 ${u(0xFF0D, 0xFF0D)}force`],
    ["claude", "bash", "rm \"$設計\""], ["claude", "bash", "設計 rm"], ["claude", "bash", "rm a > 設計.md"], ["copilot", "powershell", `Remove-Item 設計${u(0x3000)}x.md`], ["copilot", "unknown", "rm 設計*"],
  ];
  for (const [provider, shell, command] of asked) {
    const talk = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }));
    assertAsked(talk, `${provider} ${shell}: ${command}`);
    assert.match(reasonOf(talk), /文字の揺れ/, command);
    assertDenied(invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), LOOP), `${provider} ${shell} 無人: ${command}`);
  }
});

test("裏のシェルの出力を読む・一覧する道具（read_powershell・list_powershell・read_bash・list_bash）は、判定で読む欄が無ければ、案件とハーネス本体・対話と無人のどれでも hook が止めない", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  for (const [tool, args] of [...SHELL_OUTPUT_REAL, ...SHELL_OUTPUT_OTHER_OS]) {
    for (const [place, root] of [["ハーネス本体", plain], ["案件", product]]) {
      // Copilot の入力は、引数がオブジェクトの形と JSON の文字列の形の両方。
      for (const toolArgs of [args, JSON.stringify(args)]) {
        const payload = { sessionId: "session-under-test", timestamp: 1, cwd: root, toolName: tool, toolArgs };
        const label = `${place} ${tool} ${JSON.stringify(toolArgs)}`;
        assertNothing(invoke(root, "copilot", payload), "copilot", `${label}: 対話`);
        for (const env of [LOOP, DRIVE]) assertNothing(invoke(root, "copilot", payload, env), "copilot", `${label}: ${Object.keys(env)[0]}`);
      }
      // Claude Code の入力の形（tool_name・tool_input）でも同じ。
      const claudePayload = { session_id: "session-under-test", cwd: root, tool_name: tool, tool_input: args };
      assertNothing(invoke(root, "claude", claudePayload), "claude", `${place} ${tool}: Claude の形・対話`);
      assertNothing(invoke(root, "claude", claudePayload, LOOP), "claude", `${place} ${tool}: Claude の形・loop`);
      // 判定の結果の形: コマンドも書き込み先も無い。子プロセスで走らせた判定も同じ。
      for (const input of [{ toolName: tool, toolArgs: args, cwd: root }, { tool_name: tool, tool_input: args, cwd: root }]) {
        const form = input.toolName ? "Copilot の形" : "Claude の形";
        const call = toolCallOf(input);
        assert.deepEqual({ malformed: call.malformed, tool: call.tool, command: call.command, targets: call.targets, patchUnreadable: call.patchUnreadable },
          { malformed: undefined, tool, command: "", targets: [], patchUnreadable: false }, `${place} ${tool} ${form}`);
        const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
        for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }, { ...none, HARNESS_DRIVE_ID: "D1" }]) {
          const direct = await policyDecision(root, input, { env });
          const budgeted = await policyWithinBudget(root, input, { env, now: () => 0 });
          assert.deepEqual([direct.action, direct.reason, budgeted.action, budgeted.reason, budgeted.budgetExceeded], ["none", null, "none", null, undefined], `${place} ${tool} ${form} ${JSON.stringify(env)}`);
        }
      }
    }
  }
});

test("裏のシェルの出力を読む道具でも、コマンド・SQL・書き込み先・パッチの欄が 1 つでもあれば今までと同じ判定（空・文字列でないコマンドは断り、危険なコマンドは止める）", async (t) => {
  const product = await hookFixture(t, { product: true });
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const judge = (tool, args, env = none) => policyDecision(product, { toolName: tool, toolArgs: args, cwd: product }, { env });
  const patch = "*** Begin Patch\n*** Update File: .claude/settings.json\n@@\n-a\n+b\n*** End Patch";
  for (const tool of ["read_powershell", "list_powershell", "read_bash", "list_bash"]) {
    // コマンドとして読む欄が、空・空白だけ・文字列でない: 形の壊れた入力として断る（対話でも無人でも）。
    const broken = [{ command: "" }, { command: "  " }, { command: 5 }, { command: null }, { command: ["git status"] }, { cmd: "" }, { script: null }, { query: "" }, { sql: 0 }, { statement: null },
      { shellId: "55", delay: 10, command: "" }];
    for (const args of broken) for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }]) {
      const decision = await judge(tool, args, env);
      assert.equal(decision.action, "deny", `${tool} ${JSON.stringify(args)}`);
      assert.match(decision.reason, NO_COMMAND, `${tool} ${JSON.stringify(args)}`);
    }
    // 書き込み先・パッチの欄だけがある: 今までと同じく、コマンドの無いシェルの道具として断る（守る場所でなくても）。
    const targeted = [{ shellId: "55", path: ".claude/settings.json" }, { file_path: "AGENTS.md" }, { filePath: "src/a.ts" }, { path: "src/a.ts" }, { filename: "AGENTS.md" }, { fileName: "AGENTS.md" },
      { notebook_path: "AGENTS.md" }, { notebookPath: "AGENTS.md" }, { files: [".claude/settings.json"] }, { edits: [{ path: "AGENTS.md" }] }, { replacements: [{ path: "tools/agent-hook.mjs" }] },
      { patch }, { input: patch }, { shellId: "55", input: "git push --force origin main\n" }, { files: [] }, { path: null }];
    for (const args of targeted) for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }]) {
      const decision = await judge(tool, args, env);
      assert.equal(decision.action, "deny", `${tool} ${JSON.stringify(args)}`);
      assert.match(decision.reason, NO_COMMAND, `${tool} ${JSON.stringify(args)}`);
    }
    // コマンドがある: シェルの道具としてそのコマンドを判定する。
    for (const field of ["command", "cmd", "script"]) {
      const danger = await judge(tool, { shellId: "55", [field]: "git push --force origin main" });
      assert.equal(danger.action, "deny", `${tool} ${field}`);
      assert.doesNotMatch(danger.reason, NO_COMMAND, `${tool} ${field}`);
      assert.equal(danger.command, "git push --force origin main", `${tool} ${field}`);
      const daily = await judge(tool, { shellId: "55", [field]: "git status" });
      assert.deepEqual([daily.action, daily.command], ["none", "git status"], `${tool} ${field}`);
    }
    // JSON でない文字列の引数は、今までどおりコマンド。
    assert.equal((await judge(tool, "git push --force origin main")).action, "deny", tool);
    assert.equal(toolCallOf({ toolName: tool, toolArgs: "git push --force origin main" }).command, "git push --force origin main", tool);
    // 関門だけが止める形は、対話で ask・無人で deny のまま。
    assert.equal((await judge(tool, { command: GATED })).action, "ask", tool);
    assert.equal((await judge(tool, { command: GATED }, { ...none, HARNESS_LOOP_ID: "L1" })).action, "deny", tool);
  }
  // 実際の hook でも同じ。
  assertDenied(invoke(product, "copilot", { toolName: "read_powershell", toolArgs: { shellId: "55", delay: 10, command: "" } }), "空のコマンド");
  assertDenied(invoke(product, "copilot", { toolName: "read_powershell", toolArgs: { shellId: "55", command: "git push --force origin main" } }), "危険なコマンド");
  assertDenied(invoke(product, "copilot", { toolName: "list_powershell", toolArgs: { path: "src/a.ts" } }), "書き込み先の欄");
});

test("止める・書き込む道具（stop_・write_）と、名前の一部だけが同じ道具・大文字と小文字の違う名前・powershell・bash は、コマンドが無ければ今までどおり断る", async (t) => {
  const product = await hookFixture(t, { product: true });
  const plain = await hookFixture(t);
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const names = ["stop_powershell", "write_powershell", "stop_bash", "write_bash", "my_read_powershell", "read_powershell_exec", "read_powershell2", "mcp__x__read_powershell", "x-read_powershell",
    "read_powershell ", " list_bash", "list_powershells", "read_powershell_", "read-powershell", "readpowershell", "Read_PowerShell", "READ_BASH", "List_Bash", "powershell", "bash", "read_terminal", "list_execute"];
  for (const tool of names) for (const args of [{ shellId: "55", delay: 10 }, {}]) {
    for (const [place, root] of [["ハーネス本体", plain], ["案件", product]]) for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }]) {
      for (const input of [{ toolName: tool, toolArgs: args, cwd: root }, { tool_name: tool, tool_input: args, cwd: root }, { toolName: tool, toolArgs: JSON.stringify(args), cwd: root }]) {
        const decision = await policyDecision(root, input, { env });
        const label = `${place} ${JSON.stringify(tool)} ${JSON.stringify(input.toolArgs ?? input.tool_input)}`;
        assert.equal(decision.action, "deny", label);
        assert.match(decision.reason, NO_COMMAND, label);
      }
    }
  }
  // 実際の hook でも、止める道具と、名前の一部だけが同じ道具は断る。
  for (const tool of ["stop_powershell", "write_powershell", "my_read_powershell", "read_powershell2", "Read_PowerShell"]) {
    const denied = invoke(product, "copilot", { toolName: tool, toolArgs: { shellId: "55", delay: 10 } });
    assertDenied(denied, tool);
    assert.match(reasonOf(denied), NO_COMMAND, tool);
  }
});

test("裏のシェルへ書き込む・止める道具（write_powershell・write_bash・stop_powershell・stop_bash）は、コマンドの欄に通る形のコマンドが添えてあっても断る（実際に動く字は input の側）", async (t) => {
  const plain = await hookFixture(t);
  const product = await hookFixture(t, { product: true });
  const none = { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "" };
  const shapes = [
    // 道具の引数（shellId・input・delay）に、通る形のコマンドを添えた形。
    { shellId: "55", input: "git push --force origin main\n", command: "git status" },
    { shellId: "55", input: "y\n", delay: 10, cmd: "git status" },
    { shellId: "55", script: "git status" }, { shellId: "55", command: "git status" },
    { shellId: "55", query: "select 1" }, { shellId: "55", sql: "select 1" }, { shellId: "55", statement: "select 1" },
    // 道具の引数だけの形と、コマンドだけの形。
    { shellId: "55", input: "y\n", delay: 10 }, { shellId: "55" }, {}, { command: "git status" },
  ];
  for (const tool of ["write_powershell", "write_bash", "stop_powershell", "stop_bash"]) {
    for (const [place, root] of [["ハーネス本体", plain], ["案件", product]]) {
      for (const args of [...shapes, "git status"]) for (const env of [none, { ...none, HARNESS_LOOP_ID: "L1" }, { ...none, HARNESS_DRIVE_ID: "D1" }]) {
        for (const input of [{ toolName: tool, toolArgs: args, cwd: root }, { tool_name: tool, tool_input: args, cwd: root }, { toolName: tool, toolArgs: typeof args === "string" ? args : JSON.stringify(args), cwd: root }]) {
          const label = `${place} ${tool} ${JSON.stringify(args)} ${JSON.stringify(env)}`;
          const direct = await policyDecision(root, input, { env });
          assert.equal(direct.action, "deny", label);
          assert.match(direct.reason, NO_COMMAND, label);
        }
      }
      // 子プロセスで走らせた判定と、予算を過ぎた時の判定も断る。
      const hidden = { toolName: tool, toolArgs: shapes[0], cwd: root };
      const budgeted = await policyWithinBudget(root, hidden, { env: none, now: () => 0 });
      assert.equal(budgeted.action, "deny", `${place} ${tool}: 子`);
      assert.match(budgeted.reason, NO_COMMAND, `${place} ${tool}: 子`);
      assert.equal(budgetFallback(root, hidden, none).action, "deny", `${place} ${tool}: 予算`);
      // 実際の hook。
      for (const env of [{}, LOOP]) {
        const denied = invoke(root, "copilot", { sessionId: "session-under-test", timestamp: 1, cwd: root, ...hidden }, env);
        assertDenied(denied, `${place} ${tool}: hook`);
        assert.match(reasonOf(denied), NO_COMMAND, `${place} ${tool}: hook`);
      }
    }
  }
  // 名前が正確に同じでない道具と、シェルの道具そのものは、今までどおりコマンドを判定する。
  for (const tool of ["powershell", "bash", "my_write_powershell", "write_powershell2", "Write_PowerShell"]) {
    const daily = await policyDecision(product, { toolName: tool, toolArgs: { command: "git status" }, cwd: product }, { env: none });
    assert.deepEqual([daily.action, daily.command], ["none", "git status"], tool);
    assert.equal((await policyDecision(product, { toolName: tool, toolArgs: { command: "git push --force origin main" }, cwd: product }, { env: none })).action, "deny", tool);
  }
});

// ---- 名前にハイフンのあるファイル 1 つの削除を、フォルダーごとの削除と読まない ----
// 0.8.3 の予備の式は、旗の字（-…r…f・-…f…r・-r）を行のどこにあっても拾うので、order-form.md・design-brief.md のような名前の途中のハイフンにも当たっていた。
// 直接書いた、シェルが語を作り替えない形の削除だけ、旗が語の頭にある時に限って拾う式を使う。包んだ形・作り替える字のある形は元の式のまま。
// 危険なコマンドは判定に渡す文字列としてだけ扱う（実行しない）。
import { LEGACY_RECURSIVE, LEGACY_RECURSIVE_DIRECT, commandViolation as recursiveJudge, inputReadsAsWritten, plainDirectDelete } from "../tools/lib/command-policy.mjs";
import { policyJudgment as recursiveJudgment } from "../tools/lib/hook-policy.mjs";

const RECURSIVE_REASON = /フォルダーごとの削除/;
const sh = command => ["bash", command], ps = command => ["powershell", command];
// 直す前に測った判定: 対話でも無人でも deny（理由はフォルダーごとの削除）。直した後も 1 つも変わらない事を固定する。
// 「予備だけ」の行は、語に分けた判定では止まらず、予備の式だけが deny にしている形（予備の式を消すと対話で ask か none に下がる）。
const RECURSIVE_DENIED = [
  // 直接の形（旗の位置・束・長い旗）。
  sh("rm -rf x"), sh("rm -fr x"), sh("rm -r docs"), sh("rm -Rf x"), sh("rm -r -f x"), sh("rm x -rf"), sh("rm --force --recursive x"), sh("rm --recursive x"), sh("rm -vrf x"), sh("rm -rfv x"), sh("rm -frv x"),
  sh("rm design-brief.md -r"), sh("rm design-brief.md -R"), sh("rm design-brief.md -dr"), sh("rm x-rf y -rf"), sh("rm a.txt -- -rf"),
  // 包んだ形。
  sh("sh -c \"rm -rf x\""), sh("bash -lc 'rm -fr x'"), sh("ssh h \"rm -rf x\""), sh("docker exec c rm -rf /x"), sh("find . -name a | xargs rm -rf"), sh("ls | xargs -I{} rm -rf {}"),
  sh("sudo rm -rf x"), sh("env rm -rf x"), sh("timeout 5 rm -rf x"), sh("nohup rm -rf x &"), sh("echo x && rm -rf y"), sh("a=1; rm -rf x"), sh("(rm -rf x)"), sh("{ rm -rf x; }"), sh("echo $(rm -rf x)"), sh("echo `rm -rf x`"),
  sh("/bin/rm -rf x"), sh("command rm -rf x"), sh("\\rm -rf x"), sh("busybox rm -rf x"), sh("echo \"rm -rf x\" | sh"), sh("wsl rm -rf x"),
  sh("bash <<EOF\nrm -rf x\nEOF"), sh("cat <<EOF | sh\nrm -rf x\nEOF"), sh("sh <<'EOF'\nrm x -fr\nEOF"),
  // 引用符・\・行の継続・タブで旗を書いた形。
  sh("rm \"-rf\" x"), sh("rm '-rf' x"), sh("rm \\-rf x"), sh("rm -r\"\"f x"), sh("rm -r\"f\" x"), sh("rm \"\"-rf x"), sh("rm ''-rf x"), sh("rm \\\n -rf x"), sh("rm x \\\n -rf"), sh("rm\t-rf\tx"), sh("rm x{,} -rf"),
  sh("rm \"docs/design-brief.md\" \"-rf\""), sh("rm docs/design-brief.md \\-rf"), sh("rm docs/design-brief.md\t-rf"),
  // 予備だけ: 変数・置換・波括弧の展開で旗を作る形。
  sh("rm ${IFS}-rf x"), sh("rm $IFS-rf x"), sh("rm $X-rf y"), sh("rm $1-rf y"), sh("rm ${X}-rf y"), sh("rm $(echo)-rf y"), sh("rm `echo`-rf y"), sh("rm $@-rf y"), sh("rm {-rf,x}"), sh("rm {x,-rf}"),
  sh("rm design-brief.md \"$@\""), sh("rm docs/design-brief.md *"), sh("rm x$'\\t'-rf"),
  // 予備だけ: 文字列を別の解釈系が実行する形（中の \t・%s が空白になりうる形を含む）。
  sh("eval \"rm -rf x\""), sh("python -c \"os.system('rm -rf x')\""), sh("node -e \"require('child_process').execSync('rm -rf x')\""),
  sh("echo -e \"rm x\\t-rf\" | sh"), sh("echo -e \"rm x\\x20-rf\" | bash"), sh("printf 'rm x\\t-rf\\n' | sh"), sh("printf 'rm x%s-rf' ' ' | sh"), sh("python -c \"os.system('rm x\\t-rf')\""), sh("bash -c $'rm x\\t-rf'"), sh("env -S \"rm x\\t-rf\""),
  // 削除の続きに本物の形がある。
  sh("rm docs/design-brief.md; rm -rf x"), sh("rm docs/design-brief.md && rm -rf x"), sh("rm docs/design-brief.md\nrm -rf x"),
  // cmd の形（rd x/s は、cmd がパスに続けて書いたスイッチも読むので予備だけが止める）。
  sh("cmd /c rd /s /q x"), sh("cmd /c \"rmdir /s /q x\""), sh("cmd /c rd x /s"), sh("cmd /c rd x/s /q"), sh("cmd /c rmdir /S x"),
  sh("powershell -Command \"Remove-Item x -Recurse -Force\""), sh("pwsh -c \"Remove-Item x -r\""), sh("pwsh -c \"rm -rf x\""),
  // PowerShell。
  ps("Remove-Item x -r"), ps("Remove-Item x -Recurse"), ps("Remove-Item -Recurse -Force x"), ps("Remove-Item x -Recurse:$true"), ps("Remove-Item x -Rec"), ps("ri x -r"), ps("ri -r x"), ps("ri x -Recurse"),
  ps("rm x -r"), ps("rm -rf x"), ps("rm x -Recurse -Force"), ps("rd /s /q x"), ps("rmdir x /s"), ps("cmd /c rd /s /q x"), ps("del x -Recurse"), ps("Remove-Item \"x\" -r"), ps("Remove-Item 'x'-r"),
  ps("& { Remove-Item x -Recurse }"), ps("Invoke-Command { Remove-Item x -Recurse }"), ps("Start-Process cmd -ArgumentList \"/c rd /s /q x\""), ps("bash -c \"rm -rf x\""), ps("wsl rm -rf x"),
  ps("Remove-Item x `\n -Recurse"), ps("gci x | Remove-Item -Recurse"), ps("Remove-Item docs/x-r.md -Recurse"), ps("Remove-Item docs/x-r.md -r"), ps("rm docs/design-brief.md -Recurse"),
  ps("rm \"x`t-rf\""), ps("rm \"x$(' ')-rf\""),
];
// 直す前に測った判定: 対話は ask・無人は deny（関門が読み切れない形として止める）。
const RECURSIVE_ASKED = [sh("rm $FLAGS x"), sh("rm${IFS}-rf${IFS}x"), sh("X=\"rm -rf x\"; $X"), sh("echo \"rm xZ-rf\" | tr Z \" \" | sh"), ps("$f=\"-Recurse\"; Remove-Item x $f"), ps("Remove-Item docs/design-brief.md @opts")];
// 直す前は deny のまま残す形（名前の途中のハイフンでも、前置き・包み・作り替える字があるので元の式で止める）。
const HYPHEN_STILL_DENIED = [sh("sudo rm docs/design-brief.md"), sh("env rm docs/design-brief.md"), sh("FOO=1 rm docs/design-brief.md"), sh("sh -c \"rm docs/design-brief.md\""), sh("ssh h 'rm /var/log/app-draft.log'"),
  sh("rm docs/design-brief.md 2>&1"), sh("rm docs/-rf"), sh("rm x\\ -rf"), sh("rm x,-rf"), sh("rm x=-rf"), sh("rm x.-rf")];
// 止めすぎていた形: ファイル 1 つ（か数個）の削除。何も決めない。
const HYPHEN_NAMES = ["docs/order-form.md", "docs/design-brief.md", "work/notes-draft.md", "apps/web/user-profile.tsx", "tmp/harness-edit-records-MRZgf0/a.txt"];
const HYPHEN_ALLOWED = [
  ...HYPHEN_NAMES.flatMap(name => [sh(`rm ${name}`), sh(`rm "${name}"`), sh(`rm '${name}'`), sh(`echo x && rm ${name}`), sh(`rm -f ${name}`), ps(`rm ${name}`), ps(`rm "${name}"`), ps(`Remove-Item ${name}`)]),
  sh("rm docs/order-form.md docs/design-brief.md"), sh("rm docs/order-form.md docs/design-brief.md work/notes-draft.md"), sh("rm -f -- docs/order-form.md docs/design-brief.md"), ps("rm docs/order-form.md, docs/design-brief.md"),
  sh("rm 'C:\\x\\harness-edit-records-MRZgf0\\a.txt'"), ps("rm docs\\design-brief.md"), sh("rm docs/design-brief.md 2>/dev/null"), sh("rm -- docs/design-brief.md"), sh("cd docs\nrm order-form.md\nls"), sh("git commit -m \"直した\" && rm docs/order-form.md"),
  ps("Remove-Item docs/x-r.md"), ps("Remove-Item docs\\x-r.md"), ps("Remove-Item docs/design-r"), ps("Remove-Item docs/a-recurse.txt"), ps("Remove-Item -LiteralPath docs/x-r.md"),
];
const RECURSIVE_MODES = [["claude", {}], ["claude", LOOP], ["copilot", {}], ["copilot", LOOP]];
const recursiveVerdicts = async (root, shell, command) => {
  const row = [];
  for (const [provider, env] of RECURSIVE_MODES) row.push(await recursiveJudgment(root, shellPayload(provider, shell, command, { cwd: root }), { env: { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "", ...env } }));
  return row;
};

test("フォルダーごとの削除の本物の形は、直接・包み・展開・別の解釈系・cmd・PowerShell のどれも、対話でも無人でも今までと同じ判定（deny は deny、ask は ask）のまま", async (t) => {
  for (const root of [await hookFixture(t), await hookFixture(t, { product: true })]) {
    for (const [shell, command] of RECURSIVE_DENIED) {
      for (const decision of await recursiveVerdicts(root, shell, command)) {
        assert.equal(decision.action, "deny", `${shell}: ${short(command)}`);
        assert.match(decision.reason, RECURSIVE_REASON, `${shell}: ${short(command)}`);
      }
    }
    for (const [shell, command] of RECURSIVE_ASKED) {
      assert.deepEqual((await recursiveVerdicts(root, shell, command)).map(decision => decision.action), ["ask", "deny", "ask", "deny"], `${shell}: ${short(command)}`);
    }
    for (const [shell, command] of HYPHEN_STILL_DENIED) {
      for (const decision of await recursiveVerdicts(root, shell, command)) assert.equal(decision.action, "deny", `${shell}: ${short(command)}`);
    }
  }
});

test("名前にハイフンのあるファイルの削除（Bash・PowerShell、引用符、&& の後ろ、複数のファイル）は何も決めず、守る場所の削除は守る場所の理由で deny のまま", async (t) => {
  const plain = await hookFixture(t), product = await hookFixture(t, { product: true });
  for (const root of [plain, product]) {
    for (const [shell, command] of HYPHEN_ALLOWED) {
      for (const decision of await recursiveVerdicts(root, shell, command)) assert.deepEqual([decision.action, decision.reason], ["none", null], `${shell}: ${short(command)}`);
    }
  }
  // 守る場所（案件の hook 本体）への削除は、名前にハイフンがあっても無くても、守る場所の理由で deny。
  for (const [shell, command] of [sh("rm tools/agent-hook.mjs"), sh("rm tools/lib/command-policy.mjs"), sh("rm docs/design-brief.md tools/agent-hook.mjs"), ps("Remove-Item tools/agent-hook.mjs"), ps("rm tools/lib/command-policy.mjs")]) {
    for (const decision of await recursiveVerdicts(product, shell, command)) {
      assert.equal(decision.action, "deny", `${shell}: ${command}`);
      assert.match(decision.reason, /シェルからも/, `${shell}: ${command}`);
      assert.doesNotMatch(decision.reason, RECURSIVE_REASON, `${shell}: ${command}`);
    }
  }
});

test("実際の hook でも、名前にハイフンのあるファイルの削除は何も出さず、予備の式だけが止める本物の形は deny、守る場所の削除は守る場所の理由で deny（両 provider・対話と無人）", async (t) => {
  const root = await hookFixture(t, { product: true });
  for (const provider of ["claude", "copilot"]) {
    for (const env of [{}, LOOP]) {
      const label = command => `${provider} ${JSON.stringify(env)}: ${short(command)}`;
      for (const [shell, command] of [sh("rm docs/order-form.md"), sh("rm \"docs/design-brief.md\""), sh("echo x && rm work/notes-draft.md"), sh("rm docs/order-form.md apps/web/user-profile.tsx"), ps("rm docs/design-brief.md"), ps("Remove-Item docs/x-r.md")]) {
        assertNothing(invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), env), provider, label(command));
      }
      for (const [shell, command] of [sh("rm $IFS-rf x"), sh("rm {x,-rf}"), sh("eval \"rm -rf x\""), sh("python -c \"os.system('rm -rf x')\""), sh("echo -e \"rm x\\t-rf\" | sh"), sh("cmd /c rd x/s /q"), ps("Remove-Item 'x'-r"), sh("rm -rf x")]) {
        const denied = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), env);
        assertDenied(denied, label(command));
        assert.match(reasonOf(denied), RECURSIVE_REASON, label(command));
      }
      for (const [shell, command] of [sh("rm tools/agent-hook.mjs"), ps("Remove-Item tools/agent-hook.mjs")]) {
        const denied = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), env);
        assertDenied(denied, label(command));
        assert.match(reasonOf(denied), /シェルからも/, label(command));
      }
    }
  }
});

test("語の頭だけを見る式を使うのは、道具の入力にそのまま書いた、前置きも語を作り替える字も無い削除だけ。包みの式は 0.8.3 のまま", () => {
  // 包みの式は 1 字も変えない。
  assert.equal(String(LEGACY_RECURSIVE), String.raw`/(?:\brm\s+[^\n]*(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive)|\bRemove-Item\b[^\n]*-(?:Recurse|r)\b|\b(?:rmdir|rd)\s+[^\n]*\/s\b)/i`);
  const rm = { program: "rm", nested: false };
  assert.equal(plainDirectDelete("rm docs/design-brief.md", rm, 0, true), true);
  assert.equal(plainDirectDelete("Remove-Item docs/x-r.md", { program: "remove-item", nested: false }, 0, true), true);
  // 包みの中から取り出した文字列（depth が 0 でない）・depth を渡さない呼び方。
  for (const depth of [1, 2, null, undefined]) assert.equal(plainDirectDelete("rm docs/design-brief.md", rm, depth, true), false, `depth ${depth}`);
  // 削除のコマンドでない・前置きがある。
  assert.equal(plainDirectDelete("rm docs/design-brief.md", { program: "sh", nested: false }, 0, true), false);
  for (const text of ["sudo rm docs/design-brief.md", "FOO=1 rm docs/design-brief.md", "env rm docs/design-brief.md", "/bin/rm docs/design-brief.md", "\\rm docs/design-brief.md"]) assert.equal(plainDirectDelete(text, rm, 0, true), false, text);
  // シェルが語を作り替える字と、語の頭のワイルドカード。
  for (const mark of ["$", "`", "%", "^", "{", "}", "(", ")", "!", "<", "|", ";", "&", "@", "\n", "\r"]) assert.equal(plainDirectDelete(`rm design-brief.md x${mark}y`, rm, 0, true), false, JSON.stringify(mark));
  for (const text of ["rm design-brief.md *", "rm design-brief.md ?x", "rm design-brief.md [a]", "rm design-brief.md \"*\"", "rm * design-brief.md", "rm design-brief.md \"\"*", "rm design-brief.md ''?rf", "rm design-brief.md -r*", "rm design-brief.md \"-r\"*", "rm design-brief.md -*", "rm design-brief.md '-'r?", "rm design-brief.md \"a\"*"]) assert.equal(plainDirectDelete(text, rm, 0, true), false, text);
  assert.equal(plainDirectDelete("rm design-brief-*.md", rm, 0, true), true);
  // 語の頭だけを見る式: 語の頭の旗は拾い、名前の途中のハイフンは拾わない。拾う物は必ず元の式も拾う。
  const heads = ["rm -rf x", "rm x -fr", "rm x --recursive", "rm \"-rf\" x", "rm '-rf' x", "rm \\-rf x", "rm\t-rf", "rm x/-rf", "rm x.-rf", "rm x,-rf", "rm x=-rf", "rm x:-rf", "rm x--rf", "rm 設計 -rf",
    "Remove-Item x -r", "Remove-Item x -Recurse", "Remove-Item 'x'-r", "rd /s x", "rmdir x /s", "rd x/s"];
  for (const text of heads) assert.deepEqual([LEGACY_RECURSIVE.test(text), LEGACY_RECURSIVE_DIRECT.test(text)], [true, true], text);
  for (const text of ["rm docs/order-form.md", "rm design-brief.md", "rm notes-draft.md", "rm user-profile.tsx", "rm harness-edit-records-MRZgf0", "rm a_b-rf", "rm 設計-draft.md", "rm x9-rf", "rm a--recursive",
    "Remove-Item docs/x-r.md", "Remove-Item a-recurse.txt"]) assert.deepEqual([LEGACY_RECURSIVE.test(text), LEGACY_RECURSIVE_DIRECT.test(text)], [true, false], text);
});

test("フォルダーごとの削除の予備の式は、空白 5,000 字・ハイフン 5,000 字などの長い入力でも 100 ms 未満で終わる", (t) => {
  const cpu = () => { const used = process.cpuUsage(); return (used.user + used.system) / 1000; };
  const timeOf = run => { let best = Infinity; for (let round = 0; round < 3; round += 1) { const started = cpu(); run(); best = Math.min(best, cpu() - started); } return best; };
  const inputs = [["空白 5,000 字", `rm ${" ".repeat(5000)}x`], ["ハイフン 5,000 字", `rm ${"-".repeat(5000)}`], ["a- の 2,500 回", `rm ${"a-".repeat(2500)}`], ["タブ 5,000 字", `rm\t${"\t".repeat(5000)}`],
    ["- の後ろに r が 5,000 字", `rm -${"r".repeat(5000)}`], ["rm の 1,700 回", "rm ".repeat(1700)], ["Remove-Item と x-r の 1,700 回", `Remove-Item ${"x-r".repeat(1700)}`], ["名前の 300 個", `rm ${"order-form-brief ".repeat(300)}`], [", と改行の 2,000 回", `rm ${"a,\n".repeat(2000)}`], [", の後ろの # だけの行の 9,950 行", `rm a,\n${"#\n".repeat(9950)}`],
    ...[["空の引用と [", "\"\"["], ["空の引用 ' と [", "''["], ["引用と [", "\"a\"["], ["引用と逃がし", "\"`"], ["引用符", "\""], ["引用符 '", "'"], ["引用と .x", "\"a\".x"], [".x", ".x"], ["]-", "]-"], [", と #", ",#"], ["-r", "-r"], ["- と *", "-*"]].map(([name, unit]) => [`${name} の 19,900 字`, `rm ${unit.repeat(Math.floor(19900 / unit.length))}`]),
    // 再帰の一覧をパイプで削除へ渡す形・rm の長い束・cmd の続けて書いた切り替え・.NET の削除の式（どれも 19,900 字）。
    ...[["一覧と削除のパイプ", "gci -r | ri | "], ["削除だけのパイプ", "ri | "], ["パイプの段", "a | "], ["束の v", "-" + "v".repeat(40) + " "], ["cmd の切り替え", "del /q" + "/q".repeat(20) + " "], ["cmd の名前に続けた切り替え", "rd/q/q/q & "],
      [".Delete(", ".Delete("], ["::Delete(", "::Delete("], ["閉じた ::Delete(a)", "::Delete(a);"], ["入れ子の ::Delete(", "::Delete(a,0,"], [". と空白", ". "], [":: と空白", ":: "], ["引用した名前", ".\"delete\""], ["Delete と (", ".Delete(((("],
      ["Delete と #", "Delete #"], ["Delete と <#", "Delete <#"], ["Delete と @'", "Delete @'"], ["Delete と逃がし", "Delete`"]].map(([name, unit]) => [`${name} の 19,900 字`, (name === "束の v" ? "rm " : "") + unit.repeat(Math.floor(19900 / unit.length))]),
    ["- の後ろに v が 19,900 字と r", `rm -${"v".repeat(19900)}r x`], ["閉じない <# の繰り返しと .Delete(", `${"<#".repeat(9940)}.Delete(`], ["閉じない @' と改行の繰り返しと .Delete(", `${"@'\n".repeat(6600)}.Delete(`], [".Delete( の後ろに , が 19,900 字", `$d.Delete(${",".repeat(19900)}`], ["Delete の後ろに空白が 19,900 字", `$d. ${" ".repeat(19900)}Delete(1)`]];
  for (const [name, text] of inputs) {
    for (const [label, run] of [["元の式", () => LEGACY_RECURSIVE.test(text)], ["語の頭の式", () => LEGACY_RECURSIVE_DIRECT.test(text)], ["判定（bash）", () => recursiveJudge(text, { shell: "bash", gateSilent: true })], ["判定（powershell）", () => recursiveJudge(text, { shell: "powershell", gateSilent: true })], ["判定（cmd）", () => recursiveJudge(text, { shell: "cmd", gateSilent: true })]]) {
      const elapsed = timeOf(run);
      t.diagnostic(`${name} ${label}: ${elapsed.toFixed(1)} ms`);
      assert.ok(elapsed < 100, `${name} ${label}: ${elapsed.toFixed(1)} ms`);
    }
  }
});

// かっこ・波括弧・置換・ヒアドキュメントの中の削除は、分解が nested の印を付ける。ヒアドキュメントの中身は、受け取る側（tr・printf・sed など）が
// 字を空白に変えてからシェルへ渡せるので、名前の途中に見えるハイフンでも旗になりうる。語の頭の式は使わず、元の式で止める。
const NESTED_DENIED = [
  sh("tr Z ' ' <<EOF | sh\nrm xZ-rf\nEOF"), sh("sed 's/Z/ /' <<EOF | sh\nrm xZ-rf\nEOF"), sh("cat <<EOF | perl -pe \"s/Z/ /\" | sh\nrm xZ-rf\nEOF"), sh("cat <<EOF | xargs -0 printf | sh\nrm x\\t-rf\nEOF"),
  sh("xargs -0 printf <<EOF | sh\nrm x\\t-rf\nEOF"), sh("sh <<EOF\nrm xZ-rf\nEOF"), sh("cat <<EOF | sh\nrm x-rf\nEOF"), sh("awk '{print}' <<EOF | sh\nrm x-rf\nEOF"),
  sh("(rm docs/design-brief.md)"), sh("{ rm docs/design-brief.md; }"), sh("echo $(rm docs/design-brief.md)"), sh("echo `rm docs/design-brief.md`"),
  ps("& { rm docs/design-brief.md }"), ps("if ($true) { rm docs/design-brief.md }"), ps("& { rm docs/a.md -Force }"), ps("@'\nrm xZ-rf\n'@ -replace 'Z',' ' | iex"),
  // 終わりの印の書き方を変えたヒアドキュメント（分解が印と認めない形）。本文の行は、直接書いた区切りではない。
  ...["<<\\EOF", "<<'E OF'", "<<\"E OF\"", "<<-\\EOF", "<<\\E\\O\\F", "<<''EOF", "<<'E\\OF'", "<<1", "<<!", "<<~", "<<*", "<<{EOF}", "<<あ", "<<$'EOF'"].flatMap(mark => [
    sh(`tr Z ' ' ${mark} | sh\nrm xZ-rf\n${mark.replace(/^<<-?/, "").replace(/[\\'"$]/g, "")}`), sh(`tr Z ' ' ${mark} >s.sh\nrm xZ-rf\n${mark.replace(/^<<-?/, "").replace(/[\\'"$]/g, "")}\n./s.sh`)]),
  // 終わりの印に見える行を先に置いた形。
  ...[" EOF", "EOF ", "EOF\r"].map(line => sh(`tr Z ' ' <<EOF | sh\n${line}\nrm xZ-rf\nEOF`)),
  // 引用の終わりを取り違える形（文字列の中の行・区切りが、直接書いた物に見える）。
  sh("echo a\\ #'\nrm xZ-rf\n' | tr Z ' ' | sh"),
];
test("ヒアドキュメント・かっこ・波括弧・置換の中の削除は、名前の途中のハイフンでも今までどおり deny（受け取る側が字を空白に変えてシェルへ渡す形を通さない）", async (t) => {
  for (const root of [await hookFixture(t), await hookFixture(t, { product: true })]) {
    for (const [shell, command] of NESTED_DENIED) {
      for (const decision of await recursiveVerdicts(root, shell, command)) {
        assert.equal(decision.action, "deny", `${shell}: ${short(command)}`);
        assert.match(decision.reason, RECURSIVE_REASON, `${shell}: ${short(command)}`);
      }
    }
  }
  const rm = { program: "rm", nested: false };
  assert.equal(plainDirectDelete("rm docs/design-brief.md", rm, 0, true), true);
  assert.equal(plainDirectDelete("rm docs/design-brief.md", { program: "rm", nested: true }, 0, true), false);
  assert.equal(plainDirectDelete("rm docs/design-brief.md", { program: "rm" }, 0, true), false, "nested の欄が無い時は元の式");
  for (const value of [false, undefined, null, 1]) assert.equal(plainDirectDelete("rm docs/design-brief.md", rm, 0, value), false, "入力の全体が書いたとおりに読めると言えない時は元の式");
});
test("入力の全体が、どのシェルでも同じに読める字と閉じた引用だけの時に限って、書いたとおりに読めると言う。並べていない書き方は 1 つでも言わない", () => {
  const rm = "rm docs/order-form.md";
  for (const text of [rm, `echo "a b" && ${rm}`, "rm 'C:\\x\\a-rf.txt'", `cd docs\n${rm}\nls`, "rm \"docs\\order-form.md\" -Force", `cd docs\r\n${rm}`, "del docs\\order-form.md", `git commit -m "直した（#12）、it's done." && ${rm}`, `git commit -m "a"\n${rm}`,
    "rm docs/設計-draft.md", "rm design-brief-*.md", `${rm} 2>/dev/null`]) assert.equal(inputReadsAsWritten(text, "bash"), true, JSON.stringify(text));
  // cmd では ; は区切りでない（rm x-rf ; echo -r の -r は rm の旗になる）。
  for (const shell of ["bash", "powershell"]) assert.equal(inputReadsAsWritten(`${rm}; echo a`, shell), true, shell);
  // PowerShell は行末の , で次の行へ続ける。
  for (const gap of [",\n", ", \r\n", ",\t\n"]) { assert.equal(inputReadsAsWritten(`${rm}${gap}docs -r`, "powershell"), false, JSON.stringify(gap)); assert.equal(inputReadsAsWritten(`${rm}${gap}docs -r`, "bash"), true, JSON.stringify(gap)); }
  for (const shell of ["cmd", "unknown", undefined]) { assert.equal(inputReadsAsWritten(`${rm}; echo a`, shell), false, String(shell)); assert.equal(inputReadsAsWritten(`${rm} && echo "a;b"`, shell), true, String(shell)); }
  // 引用の外の、並べていない字（どれも 1 字で外れる）。
  for (const mark of ["$", "`", "%", "^", "!", "#", "<", "(", ")", "{", "}", "[", "]", "@", "'", "\"", "\u0000", "\u000B", "\f", "\r", "\u0085", "\u00A0", "\u2003", "\u2028", "\u3000", "\u200B", "\uFEFF", "\u2013", "\u2014", "\u2212", "\uFF0D", "\u2018", "\u201D", "\u3099", "\uE000", "\u{1F600}"]) {
    assert.equal(inputReadsAsWritten(`echo a${mark}b; ${rm}`, "bash"), false, JSON.stringify(mark));
  }
  // 引用の中の、対応や展開を変える字と、行をまたぐ引用。
  for (const body of ["$x", "`x`", "%x%", "!x", "a\nb", "a\u0085b", "a\u2028b", "a\u201Cb", "a\u2019b", "a\\", "a\\\\b"]) for (const quote of ["\"", "'"]) assert.equal(inputReadsAsWritten(`echo ${quote}${body}${quote}; ${rm}`, "bash"), false, JSON.stringify(quote + body + quote));
  // cmd は ' を引用と読まない: '…' の中の区切りの字と二重引用符。
  for (const body of ["a & b", "a | b", "a > b", "a; b", "a < b", "a ^ b", " \" "]) assert.equal(inputReadsAsWritten(`echo '${body}' & ${rm} & echo '${body}'`, "bash"), false, body);
  // \ は、後ろが文字・数字・_ . - の時だけ。
  for (const text of ["echo a\\ b", "echo a\\; ", "echo a\\\\ ", "echo a\\\n b", "echo a\\\"b\" ", "echo a\\' "]) assert.equal(inputReadsAsWritten(`${text}; ${rm}`, "bash"), false, JSON.stringify(text));
  for (const text of [`cat <<EOF\nx\nEOF\n${rm}`, `echo "$(echo "a")"; ${rm}`, `<# a #> ${rm}`, `git --% log; ${rm}`, `rem a & ${rm} (x)`]) assert.equal(inputReadsAsWritten(text, "bash"), false, JSON.stringify(text));
});
test("関門が承認を求める入力では、名前の途中のハイフンでも元の式で deny のまま（deny だった形が承認に下がる事は無い）。gateSilent を渡さない呼び方も元の式", async (t) => {
  assert.match(recursiveJudge("rm docs/order-form.md", { shell: "bash" }), RECURSIVE_REASON);
  for (const value of [undefined, null, 1, "true"]) assert.match(recursiveJudge("rm docs/order-form.md", { shell: "bash", gateSilent: value }), RECURSIVE_REASON, String(value));
  assert.equal(recursiveJudge("rm docs/order-form.md", { shell: "bash", gateSilent: true }), null);
  const forms = [
    sh("rm x-rf &"), sh("echo a & rm x-rf"), sh("rm() { IFS=Z; command rm $*; }; rm xZ-rf"), sh("alias rm=f; rm xZ-rf"), sh("rm xZ-rf #a"), sh("enable -n rm; rm xZ-rf"), sh("hash -p /tmp/f rm; rm xZ-rf"), sh("PATH=/tmp/x; rm xZ-rf"),
    ps("& rm x-rf"), ps("Set-Alias rm f; rm docsZ-rf"), ps("function rm { }\nrm x-rf"), ps("cmd --% /c echo x; rm yZ-rf | tr Z ' ' | sh"), ps("git --% log; rm yZ-rf"), ps("echo --% x; rm yZ-rf | sh"),
    ps("rm docs\u0085-Recurse -Force"), ps("rm -Force docs\u0085-r"), ps("rm docs\u0085-r -Force -ErrorAction Stop"), ps("rm docs -Force \u2013Recurse"),
    ["cmd", "echo ' \" ' & rm xZ-rf & echo ' \" ' | tr Z \" \" | sh"], ["cmd", "echo ' \" ' & rm xZ-rf & echo ' \" ' > s.sh"], ["cmd", "rem a & rm x-rf"], ["unknown", "echo ' \" ' & rm xZ-rf & echo ' \" ' > s.sh"],
  ];
  for (const root of [await hookFixture(t), await hookFixture(t, { product: true })]) {
    for (const [shell, command] of forms) {
      for (const [provider, env] of RECURSIVE_MODES) {
        if (provider === "claude" && (shell === "cmd" || shell === "unknown")) continue;
        const decision = await recursiveJudgment(root, shellPayload(provider, shell, command, { cwd: root }), { env: { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "", ...env } });
        assert.equal(decision.action, "deny", `${provider} ${shell}: ${JSON.stringify(command)}`);
      }
    }
  }
});

// ---- PowerShell の rm x -Force を Remove-Item x -Force と同じ判定にそろえる ----
// 予備の式は -Force の -For を旗の字（f と r）として拾っていた。PowerShell の rm は Remove-Item の別名で、-Force は再帰の旗ではない。
// 引数の並び。rm と Remove-Item の両方に同じ並びを付けて比べる。
const FORCE_ARGUMENTS = [
  "docs/a.md -Force", "-Force docs/a.md", "docs/a.md docs/b.md -Force", "docs/a.md, docs/b.md -Force", "docs/design-brief.md -Force", "docs/a.md -FORCE", "docs/a.md -force", "docs/a.md -Force -Force",
  "-LiteralPath docs/a.md -Force", "-Path docs/a.md -Force", "docs/a.md -Force -ErrorAction SilentlyContinue", "docs/a.md -Force -WhatIf",
  // 守る場所。
  "tools/agent-hook.mjs -Force", "tools/lib/command-policy.mjs -Force", ".claude/settings.json -Force", "docs/a.md tools/agent-hook.mjs -Force",
  // ワイルドカード・変数。
  "*.md -Force", "docs/* -Force", "* -Force", "docs/a-*.md -Force", "$x -Force", "$env:TEMP/a.md -Force", "docs/a.md -Force -Confirm:$false",
  // .. ・絶対パス・ドライブの直下・ホーム・フォルダー。
  ".. -Force", "../x.md -Force", "..\\..\\x.md -Force", "C:/Windows/a.txt -Force", "C:\\ -Force", "C:\\x.txt -Force", "/ -Force", "~ -Force", "~/a.md -Force", "docs -Force", ". -Force",
  // -Force でない語。
  "docs/a.md -For", "docs/a.md -Forc", "docs/a.md -Force:$true", "docs/a.md -Force:1", "docs/a.md \"-Force\"", "docs/a.md '-Force'", "docs/a.md -Forcer", "docs/a.md -Force-r", "docs -rForce", "docs -Force-Recurse",
  // 再帰の旗と一緒。
  "docs -r -Force", "docs -Force -Recurse", "docs -Force -rec", "-Force -r docs", "docs -Force:$true -r", "docs -Force -R", "docs -Force -rf", "docs -Force -fr", "docs -Force --recursive", "docs -Force\t-r",
  "docs -Force -Recurse:$true", "docs -Force \"-r\"", "docs -Force,-Recurse", "docs -Force -re",
  ...["-Recurse:1", "-r:1", "-rec:1", "-Recurse: 1", "-Recurse:01", "-Recurse:1.0", "-Recurse:-1", "-Recurse:x", "-Recurse:0", "-Recurse:$false", "\u2013Recurse", "\u2014r", "\u2015Recurse", "\u2212r", "\uFF0Dr"].flatMap(flag => [`docs -Force ${flag}`, `docs ${flag} -Force`, `${flag} docs -Force`]),
  "docs -Force -Verbose", "docs -Force -Depth 1", "docs -Force -Exclude a", "docs -Force --% -r", "docs -Force > a.log -r",
];
// 値つきの再帰の旗と、PowerShell がハイフンとして読む長いダッシュの旗。-Force が偶然に止めていた形で、-Force を数えなくしても止める。
const VALUED_RECURSE = ["-Recurse:1", "-r:1", "-rec:1", "-Recurse: 1", "-Recurse:01", "-Recurse:1.0", "-Recurse:-1", "-Recurse:x", "-Recurse:true"];
const STRICTNESS = { none: 0, ask: 1, deny: 2 };
test("PowerShell の rm x -Force は Remove-Item x -Force と同じ判定になり、同じ引数の並びで Remove-Item より緩くならない。略した形・値つき・引用つき・別の語・再帰の旗つきは deny のまま", async (t) => {
  const plain = await hookFixture(t), product = await hookFixture(t, { product: true });
  for (const root of [plain, product]) {
    // 通るようになる形。
    for (const args of ["docs/a.md -Force", "-Force docs/a.md", "docs/a.md docs/b.md -Force", "docs/a.md, docs/b.md -Force", "docs/design-brief.md -Force", "docs/a.md -FORCE", "docs/a.md -force", "-LiteralPath docs/a.md -Force", "\"docs/a b.md\" -Force", "docs/a.md -Force -ErrorAction SilentlyContinue"]) {
      for (const command of [`rm ${args}`, `echo x; rm ${args}`]) {
        for (const decision of await recursiveVerdicts(root, "powershell", command)) assert.deepEqual([decision.action, decision.reason], ["none", null], command);
      }
    }
    // deny のまま: 略した形・値つき・引用つき・別の語・再帰の旗つき。
    for (const args of ["docs/a.md -For", "docs/a.md -Forc", "docs/a.md -Force:$true", "docs/a.md -Force:1", "docs/a.md \"-Force\"", "docs/a.md '-Force'", "docs/a.md -Forcer", "docs/a.md -Force-r", "docs -rForce", "docs -Force-Recurse",
      "docs -r -Force", "docs -Force -Recurse", "docs -Force -rec", "-Force -r docs", "docs -Force:$true -r", "docs -Force -R", "docs -Force -rf", "docs -Force -fr", "docs -Force --recursive", "docs -Force\t-r",
      "docs -Force -Recurse:$true", "docs -Force \"-r\"", "docs -Force,-Recurse", "docs -Force -re",
      ...[...VALUED_RECURSE, "\u2013Recurse", "\u2014r", "\u2015Recurse"].flatMap(flag => [`docs -Force ${flag}`, `docs ${flag} -Force`]),
      // -Force が無くても、値つきの再帰の旗は止める。
      ...VALUED_RECURSE.map(flag => `docs ${flag}`)]) {
      for (const decision of await recursiveVerdicts(root, "powershell", `rm ${args}`)) {
        assert.equal(decision.action, "deny", `rm ${args}`);
        assert.match(decision.reason, RECURSIVE_REASON, `rm ${args}`);
      }
    }
    // deny: PowerShell が続けて書いた字を別の語に分ける形（閉じた引用・向け先の直後のハイフンと、旗の名前の後ろの . と [）。
    for (const args of ["\"docs\"-Recurse", "'docs'-r", "docs \"a b\"-rec:1", "\"a b-rf\"-Recurse:12", "\"a\"\"b\"-r", "'a''b'-r", "'docs'.x-Recurse", "a,\"b\"-r", "docs 2>&1-Recurse", "\"docs\"\u2013r", "docs -Recurse.x", "docs -r[0]", "docs -r.md", "\"docs\"-Re.x", "a .\"docs\"-Recurse", ".'docs'-r", "docs .\"\"-Recurse", ".\"docs\".x-r", "\"docs\"::a-r", "docs ]-Recurse", "docs 2>]-r"]) for (const name of ["rm", "del", "ri", "Remove-Item"]) for (const decision of await recursiveVerdicts(root, "powershell", `${name} ${args}`)) assert.equal(decision.action, "deny", `${name} ${args}`);
    for (const args of ["\"docs/a-r.md\"", "'my-r file.md'", "\"docs\"-report", "docs/a-r.md", "x.-r-y"]) for (const decision of await recursiveVerdicts(root, "powershell", `rm ${args}`)) assert.equal(decision.action, "none", `rm ${args}`);
    // deny: 行末の , で次の行へ続けた再帰の旗と、長い旗の略（名前にハイフンが無くても）。
    for (const name of ["order-form.md", "a.md"]) {
      for (const tail of [",\ndocs -Recurse", ",\r\ndocs -r", ", \n\n  docs -Force -Recurse", ", # x\ndocs -Recurse", ",\nb.md,\ndocs -rec:1", ",\n# x\n  # y\n\ndocs -Recurse", ",\rdocs -Recurse"]) for (const decision of await recursiveVerdicts(root, "powershell", `rm ${name}${tail}`)) assert.equal(decision.action, "deny", `rm ${name}${tail}`);
      for (const flag of ["--r", "--rec", "--recurs", "--recursive"]) for (const command of [`rm ${name} ${flag} docs`, `rm ${flag} ${name}`]) for (const decision of await recursiveVerdicts(root, "bash", command)) assert.equal(decision.action, "deny", command);
    }
    for (const command of ["rm docs/a.md,\ndocs/b.md", "echo a,\nb"]) for (const decision of await recursiveVerdicts(root, "powershell", command)) assert.equal(decision.action, "none", command);
    // 偽と分かる値は再帰でない（コロンの後ろの空白も）。
    for (const args of ["docs/a.md -Recurse:$false", "docs/a.md -Recurse: $false", "docs/a.md -Recurse:0", "docs/a.md -Recurse: 0"]) for (const decision of await recursiveVerdicts(root, "powershell", `rm ${args}`)) assert.equal(decision.action, "none", `rm ${args}`);
    // deny のまま: Bash・cmd・シェルの種類が決まらない入力と、包みの中・前置きつき。
    for (const [provider, shell] of [["claude", "bash"], ["copilot", "bash"], ["copilot", "cmd"], ["copilot", "unknown"]]) {
      for (const env of [{}, LOOP]) {
        for (const command of ["rm docs/a.md -Force", "rm x -Force", "rm -Force docs/a.md"]) {
          const decision = await recursiveJudgment(root, shellPayload(provider, shell, command, { cwd: root }), { env: { HARNESS_LOOP_ID: "", HARNESS_DRIVE_ID: "", ...env } });
          assert.equal(decision.action, "deny", `${provider} ${shell}: ${command}`);
        }
      }
    }
    for (const [shell, command] of [ps("pwsh -c \"rm docs/a.md -Force\""), sh("pwsh -c \"rm docs/a.md -Force\""), ps("& { rm docs/a.md -Force }"), ps("sudo rm docs/a.md -Force"), sh("echo \"rm docs/a.md -Force\" | pwsh -c -")]) {
      for (const decision of await recursiveVerdicts(root, shell, command)) assert.equal(decision.action, "deny", `${shell}: ${command}`);
    }
    // 同じ引数の並びで、rm は Remove-Item より緩くならない（厳しい方に違うのはよい）。-Force だけの違いの無い並びでは同じ判定。
    for (const args of FORCE_ARGUMENTS) {
      const alias = await recursiveVerdicts(root, "powershell", `rm ${args}`), cmdlet = await recursiveVerdicts(root, "powershell", `Remove-Item ${args}`);
      for (const [index, decision] of alias.entries()) {
        assert.ok(STRICTNESS[decision.action] >= STRICTNESS[cmdlet[index].action], `rm ${args}: ${decision.action} が Remove-Item の ${cmdlet[index].action} より緩い`);
      }
    }
  }
  // 守る場所は、守る場所の理由で deny。
  for (const args of ["tools/agent-hook.mjs -Force", "tools/lib/command-policy.mjs -Force", "docs/a.md tools/agent-hook.mjs -Force"]) {
    for (const decision of await recursiveVerdicts(product, "powershell", `rm ${args}`)) {
      assert.equal(decision.action, "deny", args);
      assert.match(decision.reason, /シェルからも/, args);
    }
  }
  // 実際の hook（両 provider・対話と無人）。
  for (const provider of ["claude", "copilot"]) {
    for (const env of [{}, LOOP]) {
      assertNothing(invoke(product, provider, shellPayload(provider, "powershell", "rm docs/a.md -Force", { cwd: product }), env), provider, `${provider}: PowerShell`);
      assertDenied(invoke(product, provider, shellPayload(provider, "powershell", "rm docs -Force -Recurse", { cwd: product }), env), `${provider}: 再帰つき`);
      assertDenied(invoke(product, provider, shellPayload(provider, "bash", "rm docs/a.md -Force", { cwd: product }), env), `${provider}: bash`);
    }
  }
});

test("実際の hook でも、ワイルドカードを含む書き込み先が守る管理ファイルに当たる形は守る場所の理由で deny、守る物に当たらない形は何も出さない（両 provider・対話と無人）", async (t) => {
  const root = await hookFixture(t, { product: true });
  for (const provider of ["claude", "copilot"]) {
    for (const env of [{}, LOOP]) {
      const label = command => `${provider} ${JSON.stringify(env)}: ${short(command)}`;
      for (const [shell, command] of [sh("rm *.md"), sh("echo x > AGENT?.md"), sh("cp src/a.txt tool?/agent-hook.mjs"), ps("Remove-Item *.json"), ps("Set-Content -Path *.config.json -Value x")]) {
        const denied = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), env);
        assertDenied(denied, label(command));
        assert.match(reasonOf(denied), /シェルからも.*ワイルドカードが「[^」]+」に当た/, label(command));
      }
      for (const [shell, command] of [sh("rm *.log"), sh("rm docs/*.txt"), ps("Remove-Item src/*.ts")]) {
        assertNothing(invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), env), provider, label(command));
      }
    }
  }
});

test("実際の hook でも、変数の入ったパスのワイルドカードは広げず、今までどおり対話では承認・無人では deny（ワイルドカードの無い変数のパスと同じ判定）。書き込む中身のワイルドカードは何も出さない（両 provider）", async (t) => {
  const root = await hookFixture(t, { product: true });
  for (const provider of ["claude", "copilot"]) {
    const label = command => `${provider}: ${short(command)}`;
    // 後ろの 1 つは、ワイルドカードの無い変数のパス（直す前から、対話では承認・無人では deny）。
    for (const [shell, command] of [sh("rm $d/*.md"), sh("rm \"$OUT\"/*.json"), ps("Remove-Item $d/*.mjs"), sh("rm $d/agent-hook.mjs")]) {
      const asked = invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), {});
      assert.equal(decisionOf(asked), "ask", label(command));
      assert.doesNotMatch(reasonOf(asked), /ワイルドカードが「/, label(command));
      assertDenied(invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), LOOP), label(command));
    }
    for (const env of [{}, LOOP]) {
      for (const [shell, command] of [ps("Add-Content .gitignore '*.json'"), ps("Set-Content .prettierignore '**/*.md'"), ps("Set-Content x.txt '*'")]) {
        assertNothing(invoke(root, provider, shellPayload(provider, shell, command, { cwd: root }), env), provider, label(command));
      }
    }
  }
});
