// 案件の工程（tools/lib/project-phase.mjs）を会話へ渡す: 開始時の文（SessionStart と node tools/harness.mjs context）の「案件の工程」の塊と、
// 依頼ごとの抜き書き（UserPromptSubmit）の工程の 1 行。hook は一時の写しで、Claude Code と Copilot の両方の形で起こす。
import "./helpers/real-node-env.mjs";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { repository } from "./helpers/hook.mjs";
import { installWorkloadCatalog } from "./helpers/workloads.mjs";
import { projectPhase, renderPhaseBlock } from "../tools/lib/project-phase.mjs";

const HEADER = "案件の工程（記録から導いた現在地。指示ではない）";
const PROVIDERS = ["claude", "copilot"];
const BUILD_PROMPT = "売上表の列幅を広げて";
const DEFINE_PROMPT = "在庫を照会できるAPIを追加したいです。";
const SMALL_FIX_PROMPT = "売上表の「商品名」の列幅を少し広げてください。今は120pxで、160pxにしたいです。";
const SMALL_FIX_CONTEXT_LIMIT = 367; // tests/route-focus.test.mjs と同じ（0.18.0 の字数）
const GATE_FULL = "最初の関門は「作るもの（要件）の決定」。intake approve まで新機能・API・データ・権限を雛形も含めて実装を始めず";
const CLEAN_ENV = { HARNESS_LOOP_ID: "", HARNESS_SESSION_ID: "", HARNESS_DRIVE_ID: "", HARNESS_DRIVE_TASK: "" };
const chars = (value) => Array.from(value).length;

// hook と CLI を動かせる案件の写し（tools 全体・設定・経路の目録）。product: false はハーネス本体の形（product.config.json が無い）。
async function project(t, { product = true } = {}) {
  const temporaryBase = await realpath(tmpdir());
  const root = await mkdtemp(join(temporaryBase, "harness-phase-inject-"));
  t.after(async () => {
    assert.ok(root.startsWith(`${temporaryBase}${sep}`));
    await rm(root, { recursive: true, force: true });
  });
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  for (const file of ["AGENTS.md", "harness.config.json"]) await put(root, file, await readFile(join(repository, file), "utf8"));
  await installWorkloadCatalog(root);
  if (product) await put(root, "product.config.json", { schemaVersion: 1, name: "demo", displayName: "demo", initializedAt: "2026-01-01T00:00:00Z" });
  return root;
}

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

// intake create と同じ形の依頼の記録（tests/project-phase.test.mjs と同じ欄）。status: ready-for-approval は要件定義・人の承認待ち。
async function intake(root, id, { title = id, status = "ready-for-approval", ui = false } = {}) {
  const sessionId = `${id}-delivery`;
  await put(root, `docs/product/intake/${id}/intake.json`, {
    schemaVersion: 1, id, sessionId, title, summary: "試験", status,
    capabilities: { ui, dataUpdate: false, genie: false, metrics: false },
    workloadSelection: { selectedIds: [], workloads: [], unknown: false },
    questions: [], decisions: [], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
    artifacts: { sessionPath: `work/sessions/${sessionId}.md` },
  });
}

// 人の承認の受領証（approval create と同じ欄の必要な物だけ）。
async function receipt(root, id, gate = "product-intent") {
  const sessionId = `${id}-delivery`;
  await put(root, `work/approvals/${sessionId}/${gate}.json`, { schemaVersion: 1, sessionId, gate, decision: "approved", actor: "user", evidence: "試験", decidedAt: "2026-12-01T00:00:00Z", artifactHashes: {} });
}

// 依頼の記録を経ない承認（approval create）の要件の受領証。作る系の振り分け（build・mock-ui）は、承認された要件のある案件でだけ
// 言い方で選ぶので、実装・画面の試作の依頼の経路を確かめる試験の案件に置く（承認された要件の無い案件は要件定義へ回る。下の試験）。
// 依頼の記録を作らないので、工程のまとまりと工程の行は変わらない。
async function approvedBase(root) {
  await receipt(root, "20261130-000000-000-base");
}

async function session(root, id, { title = `作業 ${id}`, current = "現在地の説明", next = "次の作業の説明" } = {}) {
  await put(root, `work/sessions/${id}.md`, ["---", `id: ${id}`, `title: ${title}`, "status: active", "intent: build", "updated: 2026-12-02T00:00:00Z", "---", "",
    "## 記録 2026-12-02T00:00:00Z", "", `- 要約: ${current}`, `- 次: ${next}`, ""].join("\n"));
}

// 判断の台帳（work/decisions/<年-月>.md）に count 件の判断を直接書く（各要約は長く、開始時の文では 200 字で切られる）。
async function ledger(root, count) {
  const blocks = [];
  for (let index = 1; index <= count; index += 1) {
    const id = `D-20261201-${index.toString(16).padStart(6, "0")}`;
    blocks.push([`## ${id} decision`, "", `- 時刻: 2026-12-01T00:00:${String(index).padStart(2, "0")}.000Z`, `- 要約: 判断 ${index} の要約。${"長い説明".repeat(60)}`,
      `- 人の言葉: 「案 ${index} にしてください。」`, "- 発言: none", "- 会話: none", "- 作業記録: none", ""].join("\n"));
  }
  await put(root, "work/decisions/2026-12.md", `# 判断の台帳 2026-12\n\n${blocks.join("\n")}`);
}

function hook(root, action, provider, payload, env = {}) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [join(root, "tools/agent-hook.mjs"), action, "--provider", provider], {
    cwd: root, encoding: "utf8", shell: false, timeout: 30_000, input: JSON.stringify(payload), env: { ...process.env, ...CLEAN_ENV, ...env },
  });
  const elapsed = performance.now() - started;
  assert.equal(result.status, 0, `${provider} ${action}: ${result.signal} ${result.stderr}`);
  const output = JSON.parse(result.stdout.trim());
  assert.equal(output.hookSpecificOutput.additionalContext, output.additionalContext);
  return { message: output.additionalContext, event: output.hookSpecificOutput.hookEventName, elapsed };
}
const startPayload = (provider, source) => provider === "claude"
  ? { hook_event_name: "SessionStart", session_id: "conv-1", source }
  : { timestamp: Date.now(), cwd: "/workspace", source };
const promptPayload = (provider, prompt) => provider === "claude"
  ? { hook_event_name: "UserPromptSubmit", session_id: "conv-1", prompt }
  : { timestamp: Date.now(), cwd: "/workspace", prompt };
const start = (root, provider, source = "startup", env) => hook(root, "context", provider, startPayload(provider, source), env);
const route = (root, provider, prompt, env) => hook(root, "route", provider, promptPayload(provider, prompt), env);
const phaseLines = (message) => message.split("\n").filter((line) => line.startsWith("工程: "));

function cli(root, args) {
  const result = spawnSync(process.execPath, [join(root, "tools/harness.mjs"), ...args], {
    cwd: root, encoding: "utf8", shell: false, timeout: 30_000, env: { ...process.env, ...CLEAN_ENV },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// 塊が丸ごと入り、決まりの文の後・作業の状況と判断の台帳の前にあることを確かめる。
function assertBlockPlaced(message, block, label) {
  assert.ok(block.startsWith(`${HEADER}\n`), block);
  assert.ok(chars(block) <= 600, `${label}: 塊 ${chars(block)} 字`);
  const at = message.indexOf(block);
  assert.ok(at >= 0, `${label}: 塊が入っていない\n${message}`);
  assert.equal(message.split(HEADER).length, 2, `${label}: 塊は 1 つ`);
  assert.ok(message.indexOf("サブエージェントへの依頼文は日本語") < at, `${label}: 決まりの文の後`);
  const work = message.indexOf("# 作業の状況");
  if (work >= 0) assert.ok(at < work, `${label}: 作業の状況の前`);
  const decisions = message.indexOf("判断の台帳（有効な判断");
  if (decisions >= 0) assert.ok(at < decisions, `${label}: 判断の台帳の前`);
}

test("承認待ちのまとまりがある案件では、開始時の文（startup・compact）と context に「案件の工程」の塊が決まりの文の直後に入る（Claude Code と Copilot）", async (t) => {
  const root = await project(t);
  await intake(root, "20261201-000000-000-sales", { title: "売上の画面" });
  await ledger(root, 2);
  const block = renderPhaseBlock(await projectPhase(root));
  assert.match(block, /人の承認待ち: 売上の画面（要件定義）/);
  for (const provider of PROVIDERS) {
    for (const source of ["startup", "resume", "clear", "compact"]) {
      const { message, event } = start(root, provider, source);
      assert.equal(event, "SessionStart");
      assert.ok(chars(message) <= 4000, `${provider} ${source}: ${chars(message)} 字`);
      assertBlockPlaced(message, block, `${provider} ${source}`);
    }
    assert.match(start(root, provider, "compact").message, /compact（要約）の後です/);
  }
  const context = cli(root, ["context"]);
  const at = context.indexOf(block);
  assert.ok(at >= 0, context);
  assert.ok(context.indexOf("Canonical harness docs: docs/harness/") < at && at < context.indexOf("# 作業の状況"), context);
});

test("開始時の文の上限（4,000 字）を越える大きな台帳・多数の作業記録・多数のまとまりでも、塊は丸ごと残り、台帳の行が先に省かれる", async (t) => {
  const root = await project(t);
  for (let index = 1; index <= 7; index += 1) await intake(root, `20261201-00000${index}-000-unit`, { title: `とても長い名前のまとまり ${index} ${"名".repeat(40)}` });
  for (let index = 1; index <= 5; index += 1) await session(root, `S-${index}`, { current: `長い現在地の説明 ${index} `.repeat(40), next: `長い次の作業 ${index} `.repeat(40) });
  await ledger(root, 10);
  const block = renderPhaseBlock(await projectPhase(root));
  assert.ok(chars(block) > 400, `塊が上限の近くまで埋まる fixture: ${chars(block)} 字`);
  for (const provider of PROVIDERS) {
    for (const source of ["startup", "compact"]) {
      const { message } = start(root, provider, source);
      assert.ok(chars(message) <= 4000, `${provider} ${source}: ${chars(message)} 字`);
      assertBlockPlaced(message, block, `${provider} ${source}`);
      // 台帳の判断の行が先に省かれる（10 件より少なく、省いた旨がある）。
      const shown = message.split("\n").filter((line) => /^- D-\d{8}-/.test(line));
      assert.ok(shown.length < 10, `${provider} ${source}: 台帳の行 ${shown.length} 件`);
      assert.match(message, /判断の台帳の \d+ 件を省きました|ここから後を省きました/);
    }
  }
});

test("依頼ごと: 実装の依頼では工程の 1 行に「承認の前に実装を始めない」が付き、進行中の作業記録が 2 件でも出る。相談の依頼では付かない", async (t) => {
  const root = await project(t);
  await intake(root, "20261201-000000-000-sales", { title: "売上の画面" });
  await approvedBase(root);
  await session(root, "S-ONE");
  await session(root, "S-TWO");
  for (const provider of PROVIDERS) {
    const build = route(root, provider, BUILD_PROMPT);
    assert.match(build.message, /作業の入口の推定: build（skill: build-work）/);
    assert.match(build.message, /進行中の作業記録が 2 件あります/);
    const [line, ...rest] = phaseLines(build.message);
    assert.equal(rest.length, 0, build.message);
    assert.ok(line && chars(line) <= 120, `${provider}: ${line}`);
    assert.equal(line, "工程: 要件定義（人の承認待ち: 売上の画面）。承認の前に実装を始めない。表示・文言・設定値の小さな修正は直してよい。");
    // 関門の案内は工程の行と重ならない形（小さな修正の文は工程の行だけに出る）で、承認の前に実装しない決まりと --via の決まりは残る。
    assert.match(build.message, /intake approve まで新機能・API・データ・権限は雛形も含めて実装せず/);
    assert.match(build.message, /--via agent/);
    assert.equal(build.message.split("小さな修正").length, 2, build.message);
    assert.ok(!build.message.includes(GATE_FULL), build.message);

    const define = route(root, provider, DEFINE_PROMPT);
    assert.match(define.message, /作業の入口の推定: define（skill: define-work）/);
    assert.deepEqual(phaseLines(define.message), ["工程: 要件定義（人の承認待ち: 売上の画面）"]);
    assert.match(define.message, /表示・文言・設定値の小さな修正は要件が無くても直してよい/);
    // 手がかりの無い続きの依頼でも工程の行は出る（関門の案内は付かない）。
    assert.deepEqual(phaseLines(route(root, provider, "続きをお願いします").message), ["工程: 要件定義（人の承認待ち: 売上の画面）"]);
  }
});

// 要件定義・進行中（問いの答え待ち）の案件と、要件は承認済みで設計・進行中の案件の両方で確かめる。どちらも工程の行の後ろの文は付けず、
// 関門の案内（intake approve まで実装しない・小さな修正は要件が無くても直してよい）が同じ趣旨を伝える。
test("依頼ごと: 人の承認待ちの無い案件の小さな修正の依頼は、まとまりの名前が長くても差し込みが 367 字以下で、工程の行が出る", async (t) => {
  const asking = await project(t);
  await intake(asking, "20261201-000000-000-stock", { title: `在庫の照会${"長".repeat(80)}`, status: "needs-answers" });
  await approvedBase(asking);
  const designing = await project(t);
  await intake(designing, "20261201-000000-000-stock", { title: `在庫の照会${"長".repeat(80)}`, status: "accepted" });
  await receipt(designing, "20261201-000000-000-stock");
  for (const [root, head] of [[asking, /^工程: 要件定義（進行中: 在庫/], [designing, /^工程: 設計（進行中: 在庫/]]) {
    for (const provider of PROVIDERS) {
      const { message } = route(root, provider, SMALL_FIX_PROMPT);
      assert.match(message, /作業の入口の推定: build（skill: build-work）/);
      assert.match(message, /intake approve まで新機能・API・データ・権限は雛形も含めて実装せず/);
      assert.match(message, /小さな修正は要件が無くても直してよい/);
      const lines = phaseLines(message);
      assert.equal(lines.length, 1, message);
      assert.match(lines[0], head);
      assert.ok(!message.includes("承認の前に実装を始めない"), message);
      assert.ok(chars(message) <= SMALL_FIX_CONTEXT_LIMIT, `${provider}: ${chars(message)} 字`);
    }
  }
});

test("依頼ごと: 画面の試作の依頼（mock-ui）と、設計・人の承認待ち（画面の試作の承認待ち）だけの案件の実装の依頼には、工程の行の後ろの文が付かない", async (t) => {
  const MOCK_PROMPT = "売上の画面のモックを見たい";
  // 要件定義・人の承認待ちのある案件でも、画面の試作の依頼には付けない（mock-ui は実装・配備の経路に入れない）。
  const requirements = await project(t);
  await intake(requirements, "20261201-000000-000-sales", { title: "売上の画面" });
  await approvedBase(requirements);
  // 要件は承認済みで、画面の承認（ui-mock）を待つだけの案件。
  const screen = await project(t);
  await intake(screen, "20261201-000000-000-sales", { title: "売上の画面", status: "accepted", ui: true });
  await receipt(screen, "20261201-000000-000-sales");
  for (const provider of PROVIDERS) {
    const mock = route(requirements, provider, MOCK_PROMPT);
    assert.match(mock.message, /作業の入口の推定: mock-ui（skill: mock-ui）/);
    assert.deepEqual(phaseLines(mock.message), ["工程: 要件定義（人の承認待ち: 売上の画面）"]);
    for (const prompt of [MOCK_PROMPT, BUILD_PROMPT]) {
      const routed = route(screen, provider, prompt);
      assert.deepEqual(phaseLines(routed.message), ["工程: 設計（人の承認待ち: 売上の画面）"], `${provider} ${prompt}`);
      assert.ok(!routed.message.includes("承認の前に実装を始めない"), routed.message);
    }
  }
});

// 最初の要件が承認待ち（受領証がどこにも無い）の案件。実装の依頼は要件定義（define）に推定するが、実装の依頼としての止めの文
// （工程の行の「承認の前に実装を始めない」）と、小さな修正の文を工程の行だけに出す案内はそのまま付く。
test("依頼ごと: 承認された要件の無い案件では、実装の依頼も要件定義（define）に推定し、工程の行に「承認の前に実装を始めない」が付く", async (t) => {
  const root = await project(t);
  await intake(root, "20261201-000000-000-sales", { title: "売上の画面" });
  await session(root, "S-ONE");
  await session(root, "S-TWO");
  for (const provider of PROVIDERS) {
    for (const prompt of [BUILD_PROMPT, SMALL_FIX_PROMPT, "注文の取消の API を実装して"]) {
      const { message } = route(root, provider, prompt);
      assert.match(message, /作業の入口の推定: define（skill: define-work）/, `${provider} ${prompt}`);
      const [line, ...rest] = phaseLines(message);
      assert.equal(rest.length, 0, message);
      assert.equal(line, "工程: 要件定義（人の承認待ち: 売上の画面）。承認の前に実装を始めない。表示・文言・設定値の小さな修正は直してよい。", `${provider} ${prompt}`);
      assert.match(message, /intake approve まで新機能・API・データ・権限は雛形も含めて実装せず/, `${provider} ${prompt}`);
      assert.match(message, /--via agent/, `${provider} ${prompt}`);
      assert.ok(!message.includes("小さな修正は要件が無くても直してよい"), message);
      assert.equal(message.split("小さな修正").length, 2, message);
      assert.ok(!message.includes(GATE_FULL), message);
    }
    // 相談の依頼と手がかりの無い続きの依頼には付かない。
    const define = route(root, provider, DEFINE_PROMPT);
    assert.match(define.message, /作業の入口の推定: define（skill: define-work）/);
    assert.deepEqual(phaseLines(define.message), ["工程: 要件定義（人の承認待ち: 売上の画面）"]);
    assert.deepEqual(phaseLines(route(root, provider, "続きをお願いします").message), ["工程: 要件定義（人の承認待ち: 売上の画面）"]);
  }
});

// 最初の要件が承認待ちの案件の画面の試作の依頼（言い方では mock-ui）。mock-ui は実装・配備の経路に入れないので、要件定義へ回した後も
// 工程の行の後ろの文は付かず、工程の行が出る時の案内（PHASE_GATE_HINT の plain）になる。
test("依頼ごと: 承認された要件の無い案件の画面の試作の依頼は要件定義（define）に推定し、工程の行の後ろの文は付かない", async (t) => {
  const root = await project(t);
  await intake(root, "20261201-000000-000-sales", { title: "売上の画面" });
  for (const provider of PROVIDERS) {
    const { message } = route(root, provider, "売上の画面のモックを見たい");
    assert.match(message, /作業の入口の推定: define（skill: define-work）。対象の種類: rich-app。/);
    assert.deepEqual(phaseLines(message), ["工程: 要件定義（人の承認待ち: 売上の画面）"]);
    assert.match(message, /intake approve まで新機能・API・データ・権限は雛形も含めて実装せず/);
    assert.match(message, /表示・文言・設定値の小さな修正は要件が無くても直してよい/);
    assert.ok(!message.includes(GATE_FULL), message);
  }
});

// 最初の要件が問いの答え待ち（受領証がどこにも無い）の案件の小さな修正の依頼。要件定義（define）に推定し、承認された要件のある
// 案件と同じく、差し込みは 367 字以下で、工程の行が出て、止めの文は付かない（関門の案内が同じ趣旨を伝える）。
test("依頼ごと: 承認された要件の無い問いの答え待ちの案件の小さな修正の依頼は、define に推定し、差し込みが 367 字以下で工程の行が出る", async (t) => {
  const root = await project(t);
  await intake(root, "20261201-000000-000-stock", { title: `在庫の照会${"長".repeat(80)}`, status: "needs-answers" });
  for (const provider of PROVIDERS) {
    const { message } = route(root, provider, SMALL_FIX_PROMPT);
    assert.match(message, /作業の入口の推定: define（skill: define-work）/);
    assert.match(message, /intake approve まで新機能・API・データ・権限は雛形も含めて実装せず/);
    assert.match(message, /小さな修正は要件が無くても直してよい/);
    const lines = phaseLines(message);
    assert.equal(lines.length, 1, message);
    assert.match(lines[0], /^工程: 要件定義（進行中: 在庫/);
    assert.ok(!message.includes("承認の前に実装を始めない"), message);
    assert.ok(chars(message) <= SMALL_FIX_CONTEXT_LIMIT, `${provider}: ${chars(message)} 字`);
  }
});

// 依頼の記録も受領証も無い案件（承認待ちのまとまりが無い）。工程の行が出ないので、実装の依頼を要件定義へ回しても、関門の案内は
// 工程の行の無い時の全文（GATE_HINT）のまま（小さな修正の文を含む）で、止めの文は出ない。
test("依頼ごと: 依頼の記録の無い案件では、実装の依頼を要件定義（define）に推定し、関門の案内は工程の行の無い時の全文になる", async (t) => {
  const root = await project(t);
  for (const provider of PROVIDERS) {
    for (const prompt of [BUILD_PROMPT, "注文の取消の API を実装して"]) {
      const { message } = route(root, provider, prompt);
      assert.match(message, /作業の入口の推定: define（skill: define-work）/, `${provider} ${prompt}`);
      assert.deepEqual(phaseLines(message), [], message);
      assert.ok(message.includes(GATE_FULL), message);
      assert.match(message, /表示・文言・設定値の小さな修正は要件が無くても直してよい/);
      assert.ok(!message.includes("承認の前に実装を始めない"), message);
    }
  }
});

test("依頼の記録の無い案件・ハーネス本体では、開始時の文・context・依頼ごとの文に工程の塊も行も出ず、関門の案内は今の文のまま", async (t) => {
  const product = await project(t);
  await mkdir(join(product, "docs/product/intake"), { recursive: true });
  const harness = await project(t, { product: false });
  await intake(harness, "20261201-000000-000-sales", { title: "売上の画面" });
  for (const root of [product, harness]) {
    assert.equal(renderPhaseBlock(await projectPhase(root)), "");
    for (const provider of PROVIDERS) {
      const { message } = start(root, provider);
      assert.ok(!message.includes(HEADER), message);
      for (const prompt of [BUILD_PROMPT, DEFINE_PROMPT, "続きをお願いします"]) {
        const routed = route(root, provider, prompt).message;
        assert.deepEqual(phaseLines(routed), [], routed);
        if (prompt !== "続きをお願いします") assert.ok(routed.includes(GATE_FULL), routed);
      }
    }
    assert.ok(!cli(root, ["context"]).includes(HEADER));
  }
});

test("工程の読み取りが失敗・時間切れの時は何も足さず、hook は終了コード 0 で hook の timeout より前に終わる", async (t) => {
  const baseline = await project(t);
  const broken = await project(t);
  const slow = await project(t);
  for (const root of [baseline, broken, slow]) await intake(root, "20261201-000000-000-sales", { title: "売上の画面" });
  // 試験用の写しだけ、工程の部品を読み込みで例外になる物と、30 秒待つ物に置き換える。
  await put(broken, "tools/lib/project-phase.mjs", "throw new Error(\"壊れた部品\");\n");
  await put(slow, "tools/lib/project-phase.mjs", "export async function projectPhase() { await new Promise((done) => setTimeout(done, 30_000)); return { active: false }; }\nexport const renderPhaseBlock = () => \"\";\nexport const renderPhaseLine = () => \"\";\n");
  for (const provider of PROVIDERS) {
    const expected = route(baseline, provider, BUILD_PROMPT).message;
    assert.equal(phaseLines(expected).length, 1);
    for (const root of [broken, slow]) {
      const routed = route(root, provider, BUILD_PROMPT);
      assert.deepEqual(phaseLines(routed.message), [], routed.message);
      assert.ok(routed.message.includes(GATE_FULL), routed.message);
      assert.ok(routed.elapsed < 8000, `${provider} route: ${routed.elapsed}ms`);
      const started = start(root, provider);
      assert.ok(!started.message.includes(HEADER), started.message);
      assert.match(started.message, /サブエージェントへの依頼文は日本語/);
      assert.ok(started.elapsed < 9000, `${provider} context: ${started.elapsed}ms`);
    }
  }
});
