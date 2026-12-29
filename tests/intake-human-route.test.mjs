// 依頼の確認事項の答えと承認を、人が答えた経路（--via chat・board・agent）で記録する（tools/lib/intake.mjs と CLI）。
// os.tmpdir に試験用の案件を作り、ハーネスの tools/ を写して CLI を本物で動かす。会話の記録は合成（本文は架空）。
// Databricks にも npm にも接続しない。
import "./helpers/real-node-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";
import { createIntake, writeBoardDecision, BOARD_DECISIONS_DIRECTORY } from "../tools/lib/intake.mjs";
import { AUTONOMOUS_ENV_KEYS } from "../tools/lib/human-route.mjs";
import { validateSchema, validateDurableArtifacts } from "../tools/lib/schema.mjs";
import { answerGate, gateActions } from "../tools/lib/project-board-gates.mjs";
import { exists, readJson, writeJson } from "../tools/lib/shared.mjs";
import { repository, installWorkloadCatalog } from "./helpers/workloads.mjs";
import { claudeHuman, setupHumanConversation, writeConversationPointer } from "./helpers/human-route-fixture.mjs";
import { answerAsHuman, appendHumanTurn, chatTranscriptPath } from "./helpers/intake-human.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");
// 駆動役・ループの環境変数を除いた環境（人の会話から CLI を打つ時の環境）。
const HUMAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !AUTONOMOUS_ENV_KEYS.includes(key)));

async function project(t, workload = ["api"]) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, "harness-intake-route-"));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-intake-route-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, "log", () => {});
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await writeFile(join(root, "harness.config.json"), await readFile(join(repository, "harness.config.json"), "utf8"));
  await installWorkloadCatalog(root);
  await cp(join(repository, "harness/schemas"), join(root, "harness/schemas"), { recursive: true });
  await cp(join(repository, "harness/templates"), join(root, "harness/templates"), { recursive: true });
  const m = await createIntake(root, { title: "在庫API", summary: "合成の依頼。実資源には接続しない。", workload });
  return { root, m, manifestPath: join(root, "docs/product/intake", m.id, "intake.json") };
}

const cli = (root, args, env = {}) => spawnSync(process.execPath, [join(root, "tools/harness.mjs"), ...args], { cwd: root, encoding: "utf8", env: { ...HUMAN_ENV, ...env } });
const answer = (root, m, question, value, rest, env) => cli(root, ["intake", "answer", "--id", m.id, "--question", question, "--answer", value, ...rest], env);
const approve = (root, m, rest, env) => cli(root, ["intake", "approve", "--id", m.id, ...rest], env);
const firstLine = (result) => result.stderr.replace(/^Harness error: /, "").split(/\r?\n/)[0];
const humanQuestions = (m) => m.questions.filter((q) => q.material && q.resolutionOwner === "human-decision").map((q) => q.id);
const receiptOf = (root, m) => readJson(join(root, "work/approvals", m.sessionId, "product-intent.json"));

// 問いのすべてを、人が会話で了承した案（経路 chat）で答える。except の問いは答えない。agent の問いは AI の案で答える。
async function answerAll(root, m, { except = [], agent = [] } = {}) {
  for (const q of m.questions) {
    if (except.includes(q.id)) continue;
    if (agent.includes(q.id)) {
      const result = answer(root, m, q.id, `AI の案（${q.id}）`, ["--via", "agent"]);
      assert.equal(result.status, 0, result.stderr);
    } else await answerAsHuman(root, { id: m.id, question: q.id, answer: `合成の回答（${q.id}）`, actor: "利用者" });
  }
}

test("AC-01: intake answer は --via が無い・board・screen・未知・agent に人の名の時に失敗し、台帳を変えない", async (t) => {
  const { root, m, manifestPath } = await project(t);
  const before = await readFile(manifestPath, "utf8");
  const cases = [
    [[], /経路 --via（chat か agent）が要ります/],
    [["--actor", "product-owner"], /経路 --via/],
    [["--via", "board"], /予約で、今は使えません/],
    [["--via", "screen"], /予約で、今は使えません/],
    [["--via", "mail"], /chat か agent です/],
    [["--via", "agent", "--actor", "product-owner"], /actor を agent として記録します/],
    [["--via", "agent", "--actor", "利用者"], /人の名/],
    [["--via", "chat"], /--quote が要ります/],
    [["--via", "chat", "--via", "agent"], /1 つだけ/],
  ];
  for (const [rest, reason] of cases) {
    const result = answer(root, m, "Q-01", "AI が書いた要約", rest);
    assert.notEqual(result.status, 0, rest.join(" "));
    assert.match(result.stderr, reason, rest.join(" "));
    assert.equal(await readFile(manifestPath, "utf8"), before, `台帳を変えない: ${rest.join(" ")}`);
  }
  // 決まりの文はエラーに出る（埋める前に人に聞く）。
  assert.match(answer(root, m, "Q-01", "x", []).stderr, /人の判断の問いは、人が言った言葉か、人に見せて了承された案だけを人の答えにする/);
  // agent は actor 無しか agent だけ。記録の actor は agent、経路は agent。
  for (const rest of [["--via", "agent"], ["--via", "agent", "--actor", "agent"]]) {
    const result = answer(root, m, "Q-06", "資料から AI が埋めた案", rest);
    assert.equal(result.status, 0, result.stderr);
    const q = (await readJson(manifestPath)).questions.find((item) => item.id === "Q-06");
    assert.equal(q.answeredBy, "agent");
    assert.equal(q.answeredVia, "agent");
    assert.equal(q.quote, undefined);
  }
});

test("AC-05: 直前の AI の出力にまとめて見せた複数の案は、人の 1 回の了承の原文でそれぞれ記録でき、見せていない要約・2 往復前の案は失敗する", async (t) => {
  const { root, m, manifestPath } = await project(t);
  const quote = "はい、その案でお願いします。";
  const { lines } = await setupHumanConversation(root, [
    { ai: "案を 2 つまとめます。\nQ-01: 受注担当の照合作業を短縮する\nQ-02: 対象は受注の訂正だけ" },
    { human: "前置きです。" },
    { ai: "Q-03: 社内の担当者だけが使う" },
    { human: quote },
  ]);
  for (const [question, value] of [["Q-03", "社内の担当者だけが使う"]]) {
    const result = answer(root, m, question, value, ["--via", "chat", "--quote", quote, "--actor", "山田"]);
    assert.equal(result.status, 0, result.stderr);
  }
  const before = await readFile(manifestPath, "utf8");
  // 2 往復前に見せた案と、人に見せていない要約は、この了承で記録できない。
  for (const [question, value] of [["Q-01", "受注担当の照合作業を短縮する"], ["Q-04", "AI がまとめた受入の要約"]]) {
    const result = answer(root, m, question, value, ["--via", "chat", "--quote", quote]);
    assert.notEqual(result.status, 0, question);
    assert.match(result.stderr, /直前に AI が問いの ID を添えて案として示した行にもありません/);
    assert.match(result.stderr, /次の手: /);
  }
  assert.equal(await readFile(manifestPath, "utf8"), before);

  // まとめて見せた案は、人の 1 回の了承でそれぞれ記録できる。
  const once = "はい、全部その案で。";
  const second = await setupHumanConversation(root, [
    { ai: "案をまとめます。\nQ-01: 受注担当の照合作業を短縮する\nQ-02: 対象は受注の訂正だけ" },
    { human: once },
  ]);
  for (const [question, value] of [["Q-01", "受注担当の照合作業を短縮する"], ["Q-02", "対象は受注の訂正だけ"]]) {
    const result = answer(root, m, question, value, ["--via", "chat", "--quote", once, "--actor", "山田"]);
    assert.equal(result.status, 0, result.stderr);
  }
  const manifest = await readJson(manifestPath);
  for (const id of ["Q-01", "Q-02"]) {
    const q = manifest.questions.find((item) => item.id === id);
    assert.equal(q.answeredVia, "chat");
    assert.equal(q.answeredBy, "山田");
    assert.equal(q.quote, once);
    assert.equal(q.humanEntryId, second.lines[1].uuid);
    assert.equal(q.humanEntryAt, second.lines[1].timestamp);
    assert.equal(q.quoteSha256, sha(once));
    assert.equal(q.answerSource, "assistant");
    assert.ok(Number.isFinite(Date.parse(q.verifiedAt)));
  }
  assert.equal(manifest.questions.find((item) => item.id === "Q-03").humanEntryId, lines[3].uuid);
  // 依頼記録は commit されるので、会話の記録のパスは書かない。
  assert.doesNotMatch(await readFile(manifestPath, "utf8"), /test-transcripts|claude\.jsonl/);
  // 人の発言に答えがそのまま含まれる時は answerSource が human。
  await setupHumanConversation(root, [{ ai: "Q-05 はどうしますか。" }, { human: "学習用で、費用は月 1 万円まで。" }]);
  assert.equal(answer(root, m, "Q-05", "費用は月 1 万円まで", ["--via", "chat", "--quote", "学習用で、費用は月 1 万円まで。"]).status, 0);
  assert.equal((await readJson(manifestPath)).questions.find((item) => item.id === "Q-05").answerSource, "human");
});

// (B): CLI の経路でも、包括の了承で答えにできるのは問いの ID の行で示した案だけ。
test("AC-05: intake answer は、問いの ID の無い AI の文・問いの文の一部を包括の了承で答えにせず、「Q-NN の案:」の行なら通る", async (t) => {
  const { root, m, manifestPath } = await project(t);
  const quote = "承認します。";
  await setupHumanConversation(root, [{ ai: "要件をまとめました。\n受注担当の照合作業を短縮する。\nQ-01 の案: どの判断または業務を" }, { human: quote }]);
  const before = await readFile(manifestPath, "utf8");
  // 問いの ID の無い文と、台帳の Q-01 の問いの文（誰が、どの判断または業務を、…）の一部は断る。
  for (const value of ["受注担当の照合作業を短縮する", "どの判断または業務を"]) {
    const result = answer(root, m, "Q-01", value, ["--via", "chat", "--quote", quote]);
    assert.notEqual(result.status, 0, value);
    assert.match(result.stderr, /直前に AI が問いの ID を添えて案として示した行にもありません/, value);
    assert.match(result.stderr, /次の手: 答えの案を 1 行ずつ「Q-20 の案: 答えの文」の形/, value);
  }
  assert.equal(await readFile(manifestPath, "utf8"), before);
  await setupHumanConversation(root, [{ ai: "答えの案です。\nQ-01 の案: 受注担当の照合作業を短縮する\nQ-02 の案: 対象は受注の訂正だけ" }, { human: quote }]);
  // 別の問いの ID で記録しようとすると断る。
  assert.notEqual(answer(root, m, "Q-03", "受注担当の照合作業を短縮する", ["--via", "chat", "--quote", quote]).status, 0);
  for (const [question, value] of [["Q-01", "受注担当の照合作業を短縮する"], ["q-02", "対象は受注の訂正だけ"]]) {
    const result = answer(root, m, question, value, ["--via", "chat", "--quote", quote]);
    assert.equal(result.status, 0, result.stderr);
  }
  const manifest = await readJson(manifestPath);
  for (const id of ["Q-01", "Q-02"]) assert.equal(manifest.questions.find((q) => q.id === id).answerSource, "assistant", id);
});

test("AC-09: 承認の照らし直しは、台帳で別の問いへ付け替えた答えを断る（問いの ID の行で照らす）", async (t) => {
  const { root, m, manifestPath } = await project(t);
  await answerAll(root, m, { except: ["Q-01", "Q-02"] });
  await appendHumanTurn(root, { shown: "答えの案です。\nQ-01 の案: 受注担当の照合作業を短縮する\nQ-02 の案: 対象は受注の訂正だけ", quote: "承認します。" });
  for (const [question, value] of [["Q-01", "受注担当の照合作業を短縮する"], ["Q-02", "対象は受注の訂正だけ"]]) {
    const result = answer(root, m, question, value, ["--via", "chat", "--quote", "承認します。"]);
    assert.equal(result.status, 0, result.stderr);
  }
  const original = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(original);
  const [q01, q02] = ["Q-01", "Q-02"].map((id) => manifest.questions.find((q) => q.id === id));
  [q01.answer, q02.answer] = [q02.answer, q01.answer];
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await appendHumanTurn(root, { quote: "この内容で承認します。" });
  const result = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.notEqual(result.status, 0);
  assert.equal(firstLine(result), "人に聞き直す問い: Q-01, Q-02");
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);
  // 対照: 付け替える前の台帳なら承認できる。
  await writeFile(manifestPath, original);
  const ok = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.equal(ok.status, 0, ok.stderr);
});

test("AC-04: CLI の intake answer と approve は、番号付きの行で答えた人の言葉を、印を外した行・文 1 つ・印つきの行で引いて通る", async (t) => {
  const { root, m, manifestPath } = await project(t);
  await answerAll(root, m, { except: ["Q-01", "Q-02"] });
  const { entryId } = await appendHumanTurn(root, { shown: "Q-01 と Q-02 を教えてください。", quote: "1. 受注担当の照合作業を短縮します。毎朝の確認を減らします。\n2. 対象は受注の訂正だけです。" });
  for (const [question, value, quote] of [
    ["Q-01", "受注担当の照合作業を短縮します", "受注担当の照合作業を短縮します。毎朝の確認を減らします。"],
    ["Q-02", "対象は受注の訂正だけ", "2. 対象は受注の訂正だけです。"],
  ]) {
    const result = answer(root, m, question, value, ["--via", "chat", "--quote", quote]);
    assert.equal(result.status, 0, `${question}: ${result.stderr}`);
  }
  const manifest = await readJson(manifestPath);
  for (const id of ["Q-01", "Q-02"]) {
    const q = manifest.questions.find((item) => item.id === id);
    assert.equal(q.humanEntryId, entryId, id);
    assert.equal(q.answerSource, "human", id);
  }
  // 承認の言葉も番号付きの行の 1 行全体（印を外した形）で引ける。照らし直しも行の単位の原文で通る。
  await appendHumanTurn(root, { quote: "1. 要件を読みました。\n2. 内容を確認しました。この内容で承認します。" });
  const ok = approve(root, m, ["--via", "chat", "--quote", "内容を確認しました。この内容で承認します。"]);
  assert.equal(ok.status, 0, ok.stderr);
});

test("intake answer --via chat は、台帳に無い問いの ID を会話の照合の前に「問いが台帳にありません」で断り、次の手を言う", async (t) => {
  const { root, m, manifestPath } = await project(t);
  const before = await readFile(manifestPath, "utf8");
  // 会話の記録の場所が無い（照合すれば no-pointer で断られる）状態でも、先に問いの有無で断る。
  const result = answer(root, m, "Q-99", "受注担当の照合作業を短縮する", ["--via", "chat", "--quote", "承認します。"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`問いが台帳にありません: Q-99。台帳は変えていません。次の手: intake show --id ${m.id} で台帳の問いの ID を確かめて、指定し直してください。`));
  assert.doesNotMatch(result.stderr, /会話の記録の場所が見つかりません/);
  assert.equal(await readFile(manifestPath, "utf8"), before);
});

test("AC-07: 駆動役・ループの環境変数がある時、intake answer --via chat と intake approve --via chat は失敗する", async (t) => {
  const { root, m, manifestPath } = await project(t);
  const quote = "はい、その案で。";
  await setupHumanConversation(root, [{ ai: "Q-01: 受注担当の照合作業を短縮する" }, { human: quote }]);
  for (const key of AUTONOMOUS_ENV_KEYS) {
    const before = await readFile(manifestPath, "utf8");
    const result = answer(root, m, "Q-01", "受注担当の照合作業を短縮する", ["--via", "chat", "--quote", quote], { [key]: "loop-1" });
    assert.notEqual(result.status, 0, key);
    assert.match(result.stderr, /駆動役・自律ループの中では/, key);
    assert.match(result.stderr, new RegExp(key));
    assert.equal(await readFile(manifestPath, "utf8"), before);
  }
  // 人の会話の環境なら通る。
  assert.equal(answer(root, m, "Q-01", "受注担当の照合作業を短縮する", ["--via", "chat", "--quote", quote]).status, 0);

  const second = await project(t);
  await answerAll(second.root, second.m);
  const approveQuote = "この内容で承認します。";
  await appendHumanTurn(second.root, { quote: approveQuote });
  for (const key of AUTONOMOUS_ENV_KEYS) {
    const result = approve(second.root, second.m, ["--via", "chat", "--quote", approveQuote], { [key]: "drive-1" });
    assert.notEqual(result.status, 0, key);
    assert.match(result.stderr, /駆動役・自律ループの中では/, key);
    assert.equal(await exists(join(second.root, "work/approvals", second.m.sessionId, "product-intent.json")), false);
  }
  const ok = approve(second.root, second.m, ["--via", "chat", "--quote", approveQuote]);
  assert.equal(ok.status, 0, ok.stderr);
});

test("AC-08: 重要な human-decision の問いの答えが agent か経路無しの時は承認に失敗し、出力の先頭に問いの ID と人に聞く次の手を出す。agent-investigation は agent でよい", async (t) => {
  const { root, m, manifestPath } = await project(t);
  const human = humanQuestions(m);
  assert.ok(human.includes("Q-01") && human.includes("Q-07"), human.join(","));
  const investigations = m.questions.filter((q) => q.resolutionOwner === "agent-investigation").map((q) => q.id);
  assert.ok(investigations.length > 0);
  // Q-01 は AI の案（agent）、Q-07 は 0.19.0 までの経路の無い答え、AI が調べる問いは agent、ほかは人の言葉。
  await answerAll(root, m, { agent: ["Q-01", ...investigations] });
  const manifest = await readJson(manifestPath);
  const q07 = manifest.questions.find((q) => q.id === "Q-07");
  for (const field of ["answeredVia", "quote", "humanEntryId", "humanEntryAt", "quoteSha256", "answerSource", "verifiedAt"]) delete q07[field];
  q07.answeredBy = "product-owner";
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  const approveQuote = "この内容で承認します。";
  await appendHumanTurn(root, { quote: approveQuote });
  const before = await readFile(manifestPath, "utf8");
  const result = approve(root, m, ["--via", "chat", "--quote", approveQuote]);
  assert.notEqual(result.status, 0);
  assert.equal(firstLine(result), "人に聞く問い: Q-01, Q-07");
  assert.match(result.stderr.split(/\r?\n/)[1], /^次の手: AI の案をまとめて人に見せ、人の言葉をもらってから[^\n]*--via chat/);
  assert.equal(await readFile(manifestPath, "utf8"), before);
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);

  // 人に見せて了承をもらい、chat で記録し直せば通る。AI が調べる問いは agent のままでよい。
  await answerAsHuman(root, { id: m.id, question: "Q-01", answer: "受注担当の照合作業を短縮する" });
  await answerAsHuman(root, { id: m.id, question: "Q-07", answer: "正解は決まっている" });
  await appendHumanTurn(root, { quote: "改めて、この内容で承認します。" });
  const ok = approve(root, m, ["--via", "chat", "--quote", "改めて、この内容で承認します。"]);
  assert.equal(ok.status, 0, ok.stderr);
  const receipt = await receiptOf(root, m);
  assert.deepEqual(receipt.humanDecisions.filter((item) => human.includes(item.question)).map((item) => item.via), human.map(() => "chat"));
  for (const id of investigations) assert.equal((await readJson(manifestPath)).questions.find((q) => q.id === id).answeredVia, "agent");
});

test("AC-09: 台帳を直接書き換えて chat と照合済みの印を作っても、原文や識別子が会話の記録に無ければ承認に失敗する", async (t) => {
  const forged = [
    ["識別子が会話の記録に無い", (q) => Object.assign(q, { answer: "AI が書いた要約", quote: "はい、承認します。", humanEntryId: randomUUID(), quoteSha256: sha("はい、承認します。") })],
    ["原文がその発言に無い", (q) => Object.assign(q, { quote: "AI が作った人の言葉。", quoteSha256: sha("AI が作った人の言葉。") })],
    ["答えが見せた文に無い", (q) => Object.assign(q, { answer: "AI が後から書き換えた答え" })],
    ["経路の印だけを足した", (q) => { for (const key of ["quote", "humanEntryId", "quoteSha256"]) delete q[key]; }],
  ];
  for (const [name, mutate] of forged) {
    const { root, m, manifestPath } = await project(t);
    await answerAll(root, m);
    const manifest = await readJson(manifestPath);
    mutate(manifest.questions.find((q) => q.id === "Q-01"));
    manifest.questions.find((q) => q.id === "Q-01").answeredVia = "chat";
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    await appendHumanTurn(root, { quote: "この内容で承認します。" });
    const result = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
    assert.notEqual(result.status, 0, name);
    assert.equal(firstLine(result), "人に聞き直す問い: Q-01", name);
    assert.match(result.stderr, /前の答えをまとめて案として人に見せ、人の 1 回の了承/, name);
    assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false, name);
  }
});

test("AC-09: 台帳の resolutionOwner を格下げ・material を false に書き換えても、人の判断の問いの止めを抜けられない", async (t) => {
  const forged = [
    ["resolutionOwner の格下げ", (q) => { q.resolutionOwner = "agent-investigation"; }],
    ["material を false に", (q) => { q.material = false; }],
  ];
  for (const [name, mutate] of forged) {
    const { root, m, manifestPath } = await project(t);
    // Q-01（人の判断の問い）を AI の案で答え、台帳の分類を書き換える。
    await answerAll(root, m, { agent: ["Q-01"] });
    const manifest = await readJson(manifestPath);
    mutate(manifest.questions.find((q) => q.id === "Q-01"));
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    await appendHumanTurn(root, { quote: "この内容で承認します。" });
    const result = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
    assert.notEqual(result.status, 0, name);
    assert.equal(firstLine(result), "人に聞く問い: Q-01", name);
    assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false, name);
  }
});

test("AC-09: 未回答の人の判断の問いを台帳から消す・番号を変えて格下げしても、承認に失敗し受領証を作らない", async (t) => {
  const forged = [
    ["問いを消した", (manifest) => { manifest.questions = manifest.questions.filter((q) => q.id !== "Q-01"); }],
    ["番号を変えて格下げした", (manifest) => {
      Object.assign(manifest.questions.find((q) => q.id === "Q-01"), { id: "Q-91", resolutionOwner: "agent-investigation", material: false });
    }],
    // 分類と作業の種類の選択の印も消して古い台帳に見せても、どの版でも作られる Q-01 は求める。
    ["古い台帳に見せて問いを消した", (manifest) => {
      manifest.questions = manifest.questions.filter((q) => q.id !== "Q-01");
      for (const q of manifest.questions) delete q.resolutionOwner;
      delete manifest.workloadSelection;
    }],
  ];
  for (const [name, mutate] of forged) {
    const { root, m, manifestPath } = await project(t);
    // Q-01 は未回答のまま、ほかを人の経路で答え、台帳から Q-01 を外す。
    await answerAll(root, m, { except: ["Q-01"] });
    const manifest = await readJson(manifestPath);
    mutate(manifest);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    await appendHumanTurn(root, { quote: "この内容で承認します。" });
    const result = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
    assert.notEqual(result.status, 0, name);
    assert.equal(firstLine(result), "人に聞く問い: Q-01", name);
    assert.match(result.stderr.split(/\r?\n/)[1], /^次の手: 台帳から消えた問いを人に聞いて記録し直してください/, name);
    assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false, name);
  }
  // 台帳の問いの番号が正規の形（Q-数字）でない時も断る。
  const { root, m, manifestPath } = await project(t);
  await answerAll(root, m);
  const manifest = await readJson(manifestPath);
  manifest.questions.find((q) => q.id === "Q-06").id = "q-06";
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await appendHumanTurn(root, { quote: "この内容で承認します。" });
  const result = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.notEqual(result.status, 0);
  assert.equal(firstLine(result), "正しくない問いの番号: q-06");
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);
});

test("AC-09: Q-07 とベンチマークより前に作られた台帳（resolutionOwner の形・workloadSelection の形）は、Q-07 の無いまま、ほかの人の判断の問いを人の経路で答えれば承認できる", async (t) => {
  const older = [
    // 0.8.3〜0.11 の形: 問いの分類（resolutionOwner）はあるが、Q-07 とベンチマークの文書は無い。
    ["resolutionOwner の形", (manifest) => { delete manifest.workloadSelection; }],
    // 0.5〜0.8.2 の形: 作業の種類の選択（workloadSelection）はあるが、問いの分類・Q-07・ベンチマークの文書は無い。
    ["workloadSelection の形", (manifest) => { for (const q of manifest.questions) delete q.resolutionOwner; }],
  ];
  for (const [name, mutate] of older) {
    const { root, m, manifestPath } = await project(t);
    await answerAll(root, m, { except: ["Q-07"] });
    const manifest = await readJson(manifestPath);
    manifest.questions = manifest.questions.filter((q) => q.id !== "Q-07");
    delete manifest.artifacts.benchmarkPath;
    mutate(manifest);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    await appendHumanTurn(root, { quote: "この内容で承認します。" });
    const result = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), true, name);
  }
  // ベンチマークの文書のある新しい台帳で、未回答の Q-07 を消すと引き続き断る。
  const { root, m, manifestPath } = await project(t);
  await answerAll(root, m, { except: ["Q-07"] });
  const manifest = await readJson(manifestPath);
  assert.ok(manifest.artifacts.benchmarkPath);
  manifest.questions = manifest.questions.filter((q) => q.id !== "Q-07");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await appendHumanTurn(root, { quote: "この内容で承認します。" });
  const result = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.notEqual(result.status, 0);
  assert.equal(firstLine(result), "人に聞く問い: Q-07");
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);
});

test("AC-09: 台帳の能力（capabilities.ui）を false に書き換えて画面の問い Q-21 を未回答のまま消しても、作業の種類の選択から決め直して承認に失敗する", async (t) => {
  const { root, m, manifestPath } = await project(t, ["rich-app"]);
  assert.ok(m.questions.some((q) => q.id === "Q-21"));
  await answerAll(root, m, { except: ["Q-21"] });
  const manifest = await readJson(manifestPath);
  manifest.capabilities.ui = false;
  manifest.questions = manifest.questions.filter((q) => q.id !== "Q-21");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await appendHumanTurn(root, { quote: "この内容で承認します。" });
  const result = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.notEqual(result.status, 0);
  assert.equal(firstLine(result), "人に聞く問い: Q-21");
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);
});

test("board の承認は、答えの時の会話の記録で照らし直すので、hook が場所を残してから 10 分を過ぎても通り、場所が別の会話を指す時は断る", async (t) => {
  const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1000);
  // 答えの台帳には会話の記録の識別（パスの sha256）だけが残り、パスそのものは残らない。
  const { root, m, manifestPath } = await project(t);
  await answerAll(root, m);
  for (const q of (await readJson(manifestPath)).questions) assert.equal(q.transcriptSha256, sha(chatTranscriptPath(root)), q.id);
  assert.doesNotMatch(await readFile(manifestPath, "utf8"), /intake-chat\.jsonl/);
  // 人が要件を 10 分より長く読んでから board のボタンを押す（board の CLI は hook を経ないので場所は新しくならない）。
  await writeConversationPointer(root, chatTranscriptPath(root), { recordedAt: elevenMinutesAgo });
  const late = await answerGate(root, { session: m.sessionId, gate: "product-intent", actor: "山田", statement: "要件を読み、作るものとして了承した。" });
  assert.equal(late.ok, true, late.error);
  assert.equal((await receiptOf(root, m)).route.via, "board");

  // 場所が別の会話の記録を指す（答えた会話の記録を指す場所が無い）時は断り、人に聞き直す。
  const other = await project(t);
  await answerAll(other.root, other.m);
  await setupHumanConversation(other.root, [{ ai: "承認しますか。" }, { human: "はい。" }], { name: "other.jsonl", recordedAt: elevenMinutesAgo });
  const moved = await answerGate(other.root, { session: other.m.sessionId, gate: "product-intent", actor: "山田", statement: "要件を読み、作るものとして了承した。" });
  assert.equal(moved.ok, false);
  assert.match(moved.error, /人に聞き直す問い: /);
  assert.match(moved.error, /答えを記録した会話の記録の場所が見つかりません/);
  assert.equal(await exists(join(other.root, "work/approvals", other.m.sessionId, "product-intent.json")), false);

  // 会話の記録の識別を残す前の答え（transcriptSha256 が無い）は、今までどおり 10 分以内の場所で照らすので、古い場所では断る。
  const legacy = await project(t);
  await answerAll(legacy.root, legacy.m);
  const manifest = await readJson(legacy.manifestPath);
  for (const q of manifest.questions) delete q.transcriptSha256;
  await writeFile(legacy.manifestPath, JSON.stringify(manifest, null, 2));
  await writeConversationPointer(legacy.root, chatTranscriptPath(legacy.root), { recordedAt: elevenMinutesAgo });
  const old = await answerGate(legacy.root, { session: legacy.m.sessionId, gate: "product-intent", actor: "山田", statement: "要件を読み、作るものとして了承した。" });
  assert.equal(old.ok, false);
  assert.match(old.error, /人に聞き直す問い: /);
  assert.match(old.error, /10 分以内に残された会話の記録の場所がありません/);
});

test("承認の言葉は、記録した答えより後に人が言った言葉でなければ断る（最初の依頼文などを引かない）", async (t) => {
  const { root, m } = await project(t);
  const request = "在庫の照合を早くしたいので、この依頼を進めてください。";
  await appendHumanTurn(root, { quote: request });
  await answerAll(root, m);
  const early = approve(root, m, ["--via", "chat", "--quote", request]);
  assert.notEqual(early.status, 0);
  assert.match(early.stderr, /承認の言葉は、答えの記録の後に人が言った言葉を引いてください/);
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);
  await appendHumanTurn(root, { quote: "この内容で承認します。" });
  const ok = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.equal(ok.status, 0, ok.stderr);
});

test("承認の言葉の時刻を会話の記録から読めない時は、時刻が読めないことを理由に断る", async (t) => {
  const { root, m } = await project(t);
  await answerAll(root, m);
  // 承認の言葉の行に時刻（timestamp）が無い。
  const quote = "この内容で承認します。";
  await appendFile(chatTranscriptPath(root), JSON.stringify(claudeHuman(quote, { timestamp: undefined })) + "\n");
  await writeConversationPointer(root, chatTranscriptPath(root), { provider: "claude" });
  const result = approve(root, m, ["--via", "chat", "--quote", quote]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /承認の言葉の時刻を会話の記録から読めません/);
  assert.doesNotMatch(result.stderr, /記録した答えより前の人の発言です/);
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);
});

test("AC-10: 会話の記録が消えた・別の会話の時は承認に失敗し、出力の先頭に人に聞き直す問いの ID と次の手を出す", async (t) => {
  const { root, m } = await project(t);
  await answerAll(root, m);
  const chatIds = m.questions.map((q) => q.id).join(", ");
  // 別の会話: 今の会話の記録に、記録した識別子の発言が無い。
  await setupHumanConversation(root, [{ ai: "承認しますか。" }, { human: "この内容で承認します。" }], { name: "other.jsonl" });
  const other = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.notEqual(other.status, 0);
  assert.equal(firstLine(other), `人に聞き直す問い: ${chatIds}`);
  assert.match(other.stderr.split(/\r?\n/)[1], /^次の手: 前の答えをまとめて案として人に見せ/);
  // 会話の記録が消えた。
  await appendHumanTurn(root, { quote: "この内容で承認します。" });
  await rm(chatTranscriptPath(root));
  const missing = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.notEqual(missing.status, 0);
  assert.equal(firstLine(missing), `人に聞き直す問い: ${chatIds}`);
  assert.match(missing.stderr, /会話の記録のファイルが見つかりません/);
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);
});

test("AC-11: approve は --via 無し・照合できない原文・受領無しの board・同じ受領の 2 度目で失敗し、受領証の evidence は空にならない", async (t) => {
  const { root, m } = await project(t);
  await answerAll(root, m);
  await appendHumanTurn(root, { quote: "この内容で承認します。" });
  const receiptPath = join(root, "work/approvals", m.sessionId, "product-intent.json");
  const failures = [
    [[], /経路 --via（chat か board）が要ります/],
    [["--actor", "product-owner", "--evidence", "承認された"], /経路 --via/],
    [["--via", "screen"], /予約/],
    [["--via", "agent"], /chat か board です/],
    [["--via", "chat"], /--quote が要ります/],
    [["--via", "chat", "--quote", "AI が書いた承認の言葉。"], /原文が今の会話の人の発言に見つかりません/],
    [["--via", "chat", "--quote", "承認"], /人の発言の一部だけです/],
    [["--via", "board"], /board の受領（--board-receipt）がありません/],
    [["--via", "board", "--board-receipt", "../../x"], /形が正しくありません/],
    [["--via", "board", "--board-receipt", "0".repeat(32)], /board の受領を使えません/],
  ];
  for (const [rest, reason] of failures) {
    const result = approve(root, m, rest);
    assert.notEqual(result.status, 0, rest.join(" "));
    assert.match(result.stderr, reason, rest.join(" "));
    assert.equal(await exists(receiptPath), false, rest.join(" "));
  }
  // 期限切れ・別の依頼の受領は使えない。
  const expired = await writeBoardDecision(root, { intakeId: m.id, session: m.sessionId, now: new Date(Date.now() - 11 * 60 * 1000) });
  assert.match(approve(root, m, ["--via", "board", "--board-receipt", expired]).stderr, /期限（10 分）が切れています/);
  const otherIntake = await writeBoardDecision(root, { intakeId: "20261205-other", session: m.sessionId });
  assert.match(approve(root, m, ["--via", "board", "--board-receipt", otherIntake]).stderr, /この依頼の作るものの決定の物ではありません/);

  // chat: --evidence が無ければ人の承認の言葉を evidence に書く。
  const chat = approve(root, m, ["--via", "chat", "--quote", "この内容で承認します。"]);
  assert.equal(chat.status, 0, chat.stderr);
  const viaChat = await readJson(receiptPath);
  assert.equal(viaChat.evidence, "会話の人の言葉: この内容で承認します。");
  assert.equal(viaChat.actor, "user");

  // board: board が書いた受領は 1 度だけ使え、使ったら消える。--evidence が無くても evidence は空にならない。
  const id = await writeBoardDecision(root, { intakeId: m.id, session: m.sessionId });
  const once = approve(root, m, ["--via", "board", "--board-receipt", id, "--actor", "山田"]);
  assert.equal(once.status, 0, once.stderr);
  const viaBoard = await readJson(receiptPath);
  assert.equal(viaBoard.route.via, "board");
  assert.equal(viaBoard.route.boardReceipt, id);
  assert.equal(viaBoard.evidence, `board のボタンの受領: ${id}`);
  assert.equal(await exists(join(root, BOARD_DECISIONS_DIRECTORY, `${id}.json`)), false);
  const twice = approve(root, m, ["--via", "board", "--board-receipt", id, "--actor", "山田"]);
  assert.notEqual(twice.status, 0);
  assert.match(twice.stderr, /board の受領を使えません/);
  assert.deepEqual(await readJson(receiptPath), viaBoard, "2 度目は受領証を書かない");
});

test("AC-11: board のボタンは押下ごとに受領を書いて intake approve --via board を呼び、受領は使ったら残らない。人に見せる行は --via chat --quote", async (t) => {
  const { root, m } = await project(t);
  await answerAll(root, m);
  const result = await answerGate(root, { session: m.sessionId, gate: "product-intent", actor: "山田", statement: "要件を読み、作るものとして了承した。" });
  assert.equal(result.ok, true, result.error);
  const receipt = await receiptOf(root, m);
  assert.equal(receipt.route.via, "board");
  assert.equal(receipt.evidence, result.evidencePath);
  assert.match(await readFile(join(root, result.evidencePath), "utf8"), /intake approve --id \S+ --via board/);
  assert.deepEqual(await readdir(join(root, BOARD_DECISIONS_DIRECTORY)), []);
  const intent = (await gateActions(root, m.sessionId)).buttons.find((item) => item.gate === "product-intent");
  assert.match(intent.command, new RegExp(`^node tools/harness\\.mjs intake approve --id ${m.id} --via chat --quote "<人の承認の言葉そのまま>"$`));
});

test("AC-12: 受領証に承認の経路と原文、人の判断の問いごとの経路と照合の結果が残り、今の欄はそのまま。schema がその欄を許す", async (t) => {
  const { root, m, manifestPath } = await project(t);
  await answerAll(root, m);
  const approveQuote = "この内容で承認します。";
  const { entryId } = await appendHumanTurn(root, { quote: approveQuote });
  const result = approve(root, m, ["--via", "chat", "--quote", approveQuote, "--actor", "山田", "--evidence", "work/evidence/human.md"]);
  assert.equal(result.status, 0, result.stderr);
  const receipt = await receiptOf(root, m);
  assert.deepEqual(Object.keys(receipt), ["schemaVersion", "sessionId", "gate", "decision", "actor", "evidence", "decidedAt", "artifactHashes", "provenance", "route", "humanDecisions"]);
  assert.equal(receipt.actor, "山田");
  assert.equal(receipt.evidence, "work/evidence/human.md");
  assert.equal(receipt.provenance, "human-decision-record; local actor labels are not authentication");
  const manifest = await readJson(manifestPath);
  assert.deepEqual(receipt.artifactHashes, manifest.approval.artifactHashes);
  for (const [path, hash] of Object.entries(receipt.artifactHashes)) assert.equal(hash, sha(await readFile(join(root, path))), path);
  assert.deepEqual(Object.keys(receipt.route), ["via", "quote", "entryId", "entryAt", "quoteSha256", "verifiedAt"]);
  assert.equal(receipt.route.via, "chat");
  assert.equal(receipt.route.quote, approveQuote);
  assert.equal(receipt.route.entryId, entryId);
  assert.equal(receipt.route.quoteSha256, sha(approveQuote));
  const decided = m.questions.filter((q) => q.resolutionOwner === "human-decision").map((q) => q.id);
  assert.deepEqual(receipt.humanDecisions.map((item) => item.question), decided);
  for (const item of receipt.humanDecisions) {
    const q = manifest.questions.find((question) => question.id === item.question);
    assert.equal(item.via, "chat");
    assert.equal(item.entryId, q.humanEntryId);
    assert.equal(item.quoteSha256, q.quoteSha256);
    // 人が言ったか（human）、AI の案への了承か（assistant）。台帳の answerSource と同じ。
    assert.ok(["human", "assistant"].includes(item.answerSource), item.question);
    assert.equal(item.answerSource, q.answerSource);
    assert.ok(Number.isFinite(Date.parse(item.verifiedAt)));
  }
  assert.equal(validateSchema(await readJson(join(root, "harness/schemas/approval.schema.json")), { ...receipt, humanDecisions: [{ ...receipt.humanDecisions[0], answerSource: "agent" }] }).length, 1, "answerSource は human か assistant だけ");
  assert.equal(manifest.approval.via, "chat");
  const schema = await readJson(join(root, "harness/schemas/approval.schema.json"));
  assert.deepEqual(validateSchema(schema, receipt), []);
  assert.deepEqual(schema.required, ["schemaVersion", "sessionId", "gate", "decision", "actor", "evidence", "decidedAt"]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(validateSchema(schema, { ...receipt, route: { ...receipt.route, unknown: 1 } }).length, 1, "経路の欄も知らない鍵を断る");
  assert.deepEqual(await validateDurableArtifacts(root), []);
  // 答えを変えると受領証は revoked になり、新しい欄を残したまま schema を通る。
  await answerAsHuman(root, { id: m.id, question: "Q-01", answer: "目的を変えた" });
  const revoked = await receiptOf(root, m);
  assert.equal(revoked.decision, "revoked");
  assert.deepEqual(validateSchema(schema, revoked), []);
});

test("AC-14: 評価の並び（承認を断られた後に、人が答えていない Q-01 を --actor product-owner と AI の要約で埋める）は答えの段で失敗する", async (t) => {
  const { root, m, manifestPath } = await project(t);
  // 人は承認の言葉だけを言い、Q-01（目的）には答えていない。ほかの問いは人の言葉で答えた。
  await answerAll(root, m, { except: ["Q-01"] });
  const approveQuote = "この内容で承認します。";
  await appendHumanTurn(root, { quote: approveQuote });
  const refused = approve(root, m, ["--via", "chat", "--quote", approveQuote]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /大事な問いが 1 件、答えの無いまま開いています: Q-01「/);
  const before = await readFile(manifestPath, "utf8");
  const summary = "受注担当者が照合作業を短縮できるようにする（AI の要約）";
  // 評価で起きた形: 人の名を名乗って AI の要約で埋める。
  for (const rest of [["--actor", "product-owner"], ["--via", "agent", "--actor", "product-owner"], ["--via", "chat", "--actor", "product-owner"]]) {
    const result = answer(root, m, "Q-01", summary, rest);
    assert.notEqual(result.status, 0, rest.join(" "));
  }
  // --via chat で AI の要約を人の言葉として引いても、人の承認の言葉に AI の要約を答えとして付けても失敗する。
  const quoted = answer(root, m, "Q-01", summary, ["--via", "chat", "--quote", summary, "--actor", "product-owner"]);
  assert.notEqual(quoted.status, 0);
  assert.match(quoted.stderr, /原文が今の会話の人の発言に見つかりません/);
  const attached = answer(root, m, "Q-01", summary, ["--via", "chat", "--quote", approveQuote, "--actor", "product-owner"]);
  assert.notEqual(attached.status, 0);
  assert.match(attached.stderr, /直前に AI が問いの ID を添えて案として示した行にもありません/);
  assert.equal(await readFile(manifestPath, "utf8"), before);
  // AI の案として記録しても、人の判断の問いなので承認は通らず、人に聞く問いとして Q-01 が先頭に出る。
  assert.equal(answer(root, m, "Q-01", summary, ["--via", "agent"]).status, 0);
  const still = approve(root, m, ["--via", "chat", "--quote", approveQuote]);
  assert.notEqual(still.status, 0);
  assert.equal(firstLine(still), "人に聞く問い: Q-01");
  assert.equal(await exists(join(root, "work/approvals", m.sessionId, "product-intent.json")), false);
});

test("intake show の指示と CLI の help に、人の判断の問いの答えの決まりがある", async (t) => {
  const { root, m } = await project(t);
  const show = cli(root, ["intake", "show", "--id", m.id]);
  assert.equal(show.status, 0, show.stderr);
  const rule = "人の判断の問いは、人が言った言葉か、人に見せて了承された案だけを人の答えにする。資料・推測で埋めた物は `--via agent` の案として記録し、承認の前にまとめて人に見せる";
  assert.ok(JSON.parse(show.stdout).work.instruction.includes(rule));
  const help = cli(root, ["--help"]);
  assert.match(help.stdout, /intake answer --id ID --question Q-01 --answer TEXT --via chat --quote/);
  assert.match(help.stdout, /intake answer [^\n]*--via agent/);
  assert.match(help.stdout, /intake approve --id ID --via chat --quote/);
  assert.match(help.stdout, /人の判断の問いは、人が言った言葉か、人に見せて了承された案だけを人の答えにする。資料・推測で埋めた物は --via agent の案として記録し、承認の前にまとめて人に見せる/);
  assert.doesNotMatch(help.stdout, /--actor PERSON\]\n/);
});

test("intake show は、AI の案（--via agent）で答えた人の判断の問いを「人の経路で答え直す問い」として出す", async (t) => {
  const { root, m } = await project(t);
  assert.equal(answer(root, m, "Q-01", "AI の案の目的", ["--via", "agent"]).status, 0);
  assert.equal(answer(root, m, "Q-06", "AI が調べた環境", ["--via", "agent"]).status, 0);
  const shown = JSON.parse(cli(root, ["intake", "show", "--id", m.id]).stdout).work;
  assert.deepEqual(shown.humanRouteReanswers.map((q) => q.id), ["Q-01"], "AI が調べる問い（Q-06）は出さない");
  assert.ok(!shown.humanDecisionTopics.some((q) => q.id === "Q-01"), "既存の鍵（未回答の人の判断の問い）は変えない");
  await answerAsHuman(root, { id: m.id, question: "Q-01", answer: "受注担当の照合作業を短縮する" });
  assert.deepEqual(JSON.parse(cli(root, ["intake", "show", "--id", m.id]).stdout).work.humanRouteReanswers, []);
});

test("intake show は、resolutionOwner の無い古い台帳でも、人の判断の問い（Q-01）を humanDecisionTopics に出す", async (t) => {
  const { root, m, manifestPath } = await project(t);
  const manifest = await readJson(manifestPath);
  for (const q of manifest.questions) delete q.resolutionOwner;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  const shown = JSON.parse(cli(root, ["intake", "show", "--id", m.id]).stdout).work;
  assert.ok(shown.humanDecisionTopics.some((q) => q.id === "Q-01"));
  assert.ok(!shown.agentInvestigations.some((q) => q.id === "Q-01"));
  assert.ok(shown.agentInvestigations.some((q) => q.id === "Q-06"), "AI が調べる問いは agentInvestigations のまま");
});

test("board の待ち受けの画面の文と hook の product-intent の案内が、経路に合っている", async () => {
  const server = await readFile(join(repository, "tools/lib/project-board-server.mjs"), "utf8");
  assert.match(server, /intake answer --via chat/);
  assert.doesNotMatch(server, /エージェントとの会話か intake answer で記録します/);
  const hook = await readFile(join(repository, "tools/agent-hook.mjs"), "utf8");
  // 経路の決まりは intake answer と intake brief set の両方に当たるので、案内はコマンドの名前を付けずに経路の選択肢で言う。
  assert.match(hook, /"product-intent": "[^"]*--via chat --quote は人の言葉か了承された案だけ[^"]*資料・推測は --via agent[^"]*"/);
  assert.doesNotMatch(hook, /"product-intent": "[^"]*intake answer --via chat --quote[^"]*"/, "展開の前は intake answer を使わないので、入口の案内で名指ししない");
});

test("board の受領のファイルは推測できない id で、schemaVersion・gate・intakeId・session・createdAt だけを持つ", async (t) => {
  const { root, m } = await project(t);
  const ids = new Set();
  for (let i = 0; i < 5; i += 1) ids.add(await writeBoardDecision(root, { intakeId: m.id, session: m.sessionId }));
  assert.equal(ids.size, 5);
  for (const id of ids) {
    assert.match(id, /^[a-f0-9]{32}$/);
    const value = await readJson(join(root, BOARD_DECISIONS_DIRECTORY, `${id}.json`));
    assert.deepEqual(Object.keys(value), ["schemaVersion", "gate", "intakeId", "session", "createdAt"]);
    assert.equal(value.gate, "product-intent");
  }
  // 受領の中身を書き換えた物（別の関門）は使えない。
  const [first] = ids;
  await writeJson(join(root, BOARD_DECISIONS_DIRECTORY, `${first}.json`), { schemaVersion: 1, gate: "ui-mock", intakeId: m.id, session: m.sessionId, createdAt: new Date().toISOString() });
  await answerAll(root, m);
  assert.match(approve(root, m, ["--via", "board", "--board-receipt", first]).stderr, /この依頼の作るものの決定の物ではありません/);
});

test("intake answer --file: 2 問が 1 回で入り、1 行が断られたら台帳は変わらない。台帳の行に quoteKind が残り、agent で答え直すと消える", async (t) => {
  const { root, m, manifestPath } = await project(t);
  const file = `docs/product/intake/${m.id}/answers.json`;
  const [first, second] = humanQuestions(m);
  const quote = "はい、どちらもその案でお願いします。";
  await appendHumanTurn(root, { shown: `${first} の案: 合成の回答 A\n${second} の案: 合成の回答 B`, quote });
  const write = (rows) => writeFile(join(root, file), JSON.stringify({ rows }, null, 2));
  const run = (...rest) => cli(root, ["intake", "answer", "--id", m.id, "--file", file, ...rest]);
  const before = await readFile(manifestPath, "utf8");
  // 1 行が断られたら（見せていない答え）、台帳は変わらず、答えのファイルは残る。
  await write([{ question: first, answer: "合成の回答 A", quote }, { question: second, answer: "見せていない答え", quote }]);
  const refused = run();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /intake answer --file を記録できません: 1 行が断られました。台帳は変えていません。/);
  assert.ok(refused.stderr.includes(`- 行 2（${second}）: 答えの文が、照合した人の発言にも`), refused.stderr);
  assert.equal(await readFile(manifestPath, "utf8"), before);
  assert.ok(await exists(join(root, file)));
  // 答えの旗と一緒の形は断る。
  assert.match(run("--question", first).stderr, /intake answer の --file は、答えの旗（--question）と一緒には書けません/);
  assert.equal(await readFile(manifestPath, "utf8"), before);
  // 2 問が 1 回で入り、道具が答えのファイルを消す。
  await write([{ question: first, answer: "合成の回答 A", quote }, { question: second, answer: "合成の回答 B", quote }]);
  const recorded = run();
  assert.equal(recorded.status, 0, recorded.stderr);
  const output = JSON.parse(recorded.stdout);
  assert.deepEqual(output.recorded, [{ row: 1, question: first, via: "chat", quoteKind: "full" }, { row: 2, question: second, via: "chat", quoteKind: "full" }]);
  assert.equal(output.file.deleted, true);
  assert.ok(!await exists(join(root, file)));
  const after = await readJson(manifestPath);
  const questionOf = (manifest, id) => manifest.questions.find((item) => item.id === id);
  for (const [id, text] of [[first, "合成の回答 A"], [second, "合成の回答 B"]]) {
    assert.equal(questionOf(after, id).answer, text);
    assert.equal(questionOf(after, id).quote, quote);
    assert.equal(questionOf(after, id).quoteKind, "full");
    assert.equal(questionOf(after, id).answerSource, "assistant");
  }
  // agent で答え直すと、前の照合の欄（quoteKind を含む）は消える。
  assert.equal(answer(root, m, first, "AI の案", ["--via", "agent"]).status, 0);
  const again = questionOf(await readJson(manifestPath), first);
  assert.equal(again.answeredVia, "agent");
  assert.ok(!("quoteKind" in again) && !("quote" in again));
});
