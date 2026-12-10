// board の関門の判断の頁（tools/lib/project-board-gates.mjs の decisionPageData・answerGate、tools/lib/decision-page-board.*、
// project-board-server.mjs の /decision・/api/gates/page・/api/gates/answer）の試験。
// os.tmpdir に試験用の案件を作り、ハーネスの tools/ と harness.config.json を写して、board が子のプロセスで呼ぶ CLI を本物で動かす。
// 頁の JS は偽の DOM と偽の fetch で動かす。ネットワーク（外）にも Databricks にも接続しない。
import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";
import { atomicWrite, exists, parseFrontmatter, readJson } from "../tools/lib/shared.mjs";
import { BOARD_DECISIONS_DIRECTORY } from "../tools/lib/intake.mjs";
import { answerGate, decisionPageData, gateActions } from "../tools/lib/project-board-gates.mjs";
import { writeDecisionPage } from "../tools/lib/decision-page.mjs";
import { CONTENT_SECURITY_POLICY, DECISION_BOARD_ASSETS, startProjectBoard } from "../tools/lib/project-board-server.mjs";
import { repository } from "./helpers/workloads.mjs";
import { runAnswerScript } from "./helpers/fake-dom.mjs";

const NOW = "2026-12-08T01:02:03.456Z";
const REQUIREMENT = "docs/product/requirements/demo.md";
const PREFIX = "harness-decision-board-";
// 画面の JS の禁止（board の画面の JS・要件の回答の頁の出す側と同じ）。
const FORBIDDEN_JS = [/\bconfirm\(/, /\bprompt\(/, /\balert\(/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\.on[a-z]+\s*=/, /setAttribute\(\s*['"]on/i, /\beval\(/, /new Function/, /https?:\/\//];

async function project(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, PREFIX));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), new RegExp(`^${PREFIX}`));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, "log", () => {});
  await cp(join(repository, "tools"), join(root, "tools"), { recursive: true });
  await writeFile(join(root, "harness.config.json"), await readFile(join(repository, "harness.config.json"), "utf8"));
  await atomicWrite(join(root, REQUIREMENT), "---\nstatus: accepted\n---\n# 要件\n\n- AC-01: 合成の受入条件\n- AC-02: もう 1 つの合成の受入条件\n");
  return root;
}
async function session(root, id, { gate = "product-intent", gateStatus = "pending" } = {}) {
  await atomicWrite(join(root, `work/sessions/${id}.md`), `---\nid: ${id}\ntitle: 試験\nstatus: active\ngate: ${gate}\ngate_status: ${gateStatus}\nrequirement: ${REQUIREMENT}\n---\n# 試験の作業記録\n`);
}
const cli = (root, ...args) => spawnSync(process.execPath, [join(root, "tools/harness.mjs"), ...args], { cwd: root, encoding: "utf8" });
const listing = async (path) => (await exists(path)) ? readdir(path, { recursive: true }) : [];
const allOk = (page) => page.items.map((item) => ({ id: item.id, answer: item.kind === "choice" ? item.choices[0].value : "ok" }));
// 頁の JS と同じく、頁を開いた時に受け取った版と出す版の HEAD を送る。
const respond = (root, page, extra = {}) => answerGate(root, { session: page.session, gate: page.gate, actor: "山田", version: page.version, gitHead: page.gitHead, checks: allOk(page), note: "見せる物を確かめた。", decision: "approve", now: NOW, ...extra });
const gateStatus = async (root, id) => parseFrontmatter(await readFile(join(root, `work/sessions/${id}.md`), "utf8")).gate_status;

test("AC-02: board の承認は押下ごとの受領で approval create --via board を 1 度だけ通し、受領は残らない。同じ受領の 2 度目・別の作業記録の受領は CLI が断る", async (t) => {
  const root = await project(t);
  await session(root, "s1");
  await session(root, "s2");
  const page = await decisionPageData(root, "s1", "product-intent");
  assert.equal(page.ok, true, page.error);
  assert.deepEqual(page.items.map((item) => item.id), ["ac-AC-01", "ac-AC-02"]);
  assert.equal(page.gitHead, null, "本番への反映でない関門の gitHead は null");
  const result = await respond(root, page, { checks: [{ id: "ac-AC-01", answer: "ok", note: "合計を確かめた" }, { id: "ac-AC-02", answer: "ok" }] });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.decision, "approve");
  const receipt = await readJson(join(root, result.receiptPath));
  assert.equal(receipt.route.via, "board");
  assert.match(receipt.route.boardReceipt, /^[a-f0-9]{32}$/);
  assert.equal(receipt.pageVersion, page.version);
  assert.deepEqual(receipt.checks, [{ id: "ac-AC-01", answer: "ok", note: "合計を確かめた" }, { id: "ac-AC-02", answer: "ok" }]);
  assert.equal(receipt.evidence, result.evidencePath);
  assert.deepEqual(await listing(join(root, BOARD_DECISIONS_DIRECTORY)), [], "使った受領は残らない");
  const evidence = await readFile(join(root, result.evidencePath), "utf8");
  for (const text of ["board 経由", "判断: 承認", page.version, "ac-AC-01", "○（確かめた）", "合計を確かめた", "見せる物を確かめた。", "--via board"]) assert.ok(evidence.includes(text), text);

  // 同じ受領で 2 度目（別の作業記録で使う形でも）は CLI が断り、受領証を書かない。
  await atomicWrite(join(root, "work/evidence/again.md"), "2 度目の記録。\n");
  const again = cli(root, "approval", "create", "--session", "s2", "--gate", "product-intent", "--via", "board", "--board-receipt", receipt.route.boardReceipt, "--actor", "山田", "--evidence", "work/evidence/again.md");
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /board の受領を使えません/);
  assert.equal(await exists(join(root, "work/approvals/s2/product-intent.json")), false);
});

test("AC-06: × か ？ がある時は承認を断り、差し戻しは証拠のファイルだけを書いて受領証も押下の受領も作らない", async (t) => {
  const root = await project(t);
  await session(root, "s1");
  const page = await decisionPageData(root, "s1", "product-intent");
  assert.equal(page.ok, true, page.error);
  const concern = [{ id: "ac-AC-01", answer: "ok" }, { id: "ac-AC-02", answer: "ng", note: "例外の扱いが違う" }];
  const refused = await respond(root, page, { checks: concern });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /○ でない項目があります: ac-AC-02/);
  const unknown = await respond(root, page, { checks: [{ id: "ac-AC-01", answer: "ok" }, { id: "ac-AC-02", answer: "unknown" }] });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /○ でない項目/);
  const missing = await respond(root, page, { checks: [{ id: "ac-AC-01", answer: "ok" }] });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /答えていない項目があります: ac-AC-02/);
  const noConcern = await respond(root, page, { decision: "return" });
  assert.equal(noConcern.ok, false);
  assert.match(noConcern.error, /差し戻す項目/);
  assert.equal(await exists(join(root, "work/evidence")), false, "断った答えは何も書かない");

  const returned = await respond(root, page, { checks: concern, decision: "return", note: "例外の扱いを直してから見せ直してほしい。" });
  assert.equal(returned.ok, true, returned.error);
  assert.equal(returned.decision, "return");
  assert.equal(returned.receiptPath, undefined);
  assert.match(returned.evidencePath, /^work\/evidence\/board\/\d{8}T\d{9}Z-s1-product-intent-return\.md$/);
  const evidence = await readFile(join(root, returned.evidencePath), "utf8");
  for (const text of ["差し戻し（受領証は作らない）", "×（違う）", "例外の扱いが違う", "例外の扱いを直してから見せ直してほしい。"]) assert.ok(evidence.includes(text), text);
  assert.equal(await exists(join(root, "work/approvals")), false, "差し戻しは受領証を作らない");
  assert.deepEqual(await listing(join(root, BOARD_DECISIONS_DIRECTORY)), [], "差し戻しは押下の受領を作らない");
  assert.equal(await gateStatus(root, "s1"), "pending", "作業記録の関門は判断待ちのまま");
});

test("AC-06: 本番への反映で出す版に「見送る」を選んだ時は承認せず、差し戻しとして記録する。全部 ○ と選択がそろえば承認し、配備はしない", async (t) => {
  const root = await project(t);
  await session(root, "deploy", { gate: "production-deploy" });
  await atomicWrite(join(root, "work/evidence/deploy-plan.md"), "# 本番への反映の計画\n\n- 差分: ジョブ 1 件\n- 戻し方: 前の版を出し直す\n");
  await writeDecisionPage(root, { session: "deploy", gate: "production-deploy", artifact: ["work/evidence/deploy-plan.md"] });
  const page = await decisionPageData(root, "deploy", "production-deploy");
  assert.equal(page.ok, true, page.error);
  assert.ok(page.files.some((file) => file.path === "work/evidence/deploy-plan.md"), "指定の見せる物で頁を作る");
  assert.match(page.deployNote, /配備はしない/);
  const skip = allOk(page).map((entry) => (entry.id === "deploy-version" ? { ...entry, answer: "skip" } : entry));
  const refused = await respond(root, page, { checks: skip });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /「見送る」を選んだので、承認しません/);
  assert.equal(await exists(join(root, "work/evidence/board")), false);
  const returned = await respond(root, page, { checks: skip, decision: "return" });
  assert.equal(returned.ok, true, returned.error);
  assert.equal(await exists(join(root, "work/approvals")), false);
  assert.match(await readFile(join(root, returned.evidencePath), "utf8"), /見送る（skip）/);

  const approved = await respond(root, page);
  assert.equal(approved.ok, true, approved.error);
  assert.match(approved.message, /配備はしない/);
  const receipt = await readJson(join(root, approved.receiptPath));
  assert.ok(receipt.artifactHashes["work/evidence/deploy-plan.md"], "指定の見せる物を --artifact で固定する");
  assert.deepEqual(receipt.checks.find((entry) => entry.id === "deploy-version"), { id: "deploy-version", answer: "head" });
  assert.equal(await exists(join(root, "work/evidence/deployments")), false, "配備の記録は作らない");
});

test("見た後に変わった: 頁を開いた後に固定する組のファイルが変わると、承認も差し戻しも断り、何も書かない", async (t) => {
  const root = await project(t);
  await session(root, "s1");
  await session(root, "perm", { gate: "sensitive-data-or-permission-change" });
  await atomicWrite(join(root, "work/evidence/permission.md"), "# 権限の変更\n\n- 分析チームに SELECT を付ける\n");
  await writeDecisionPage(root, { session: "perm", gate: "sensitive-data-or-permission-change", artifact: ["work/evidence/permission.md"] });
  const intent = await decisionPageData(root, "s1", "product-intent");
  const perm = await decisionPageData(root, "perm", "sensitive-data-or-permission-change");
  assert.equal(intent.ok, true, intent.error);
  assert.equal(perm.ok, true, perm.error);
  await atomicWrite(join(root, REQUIREMENT), "---\nstatus: accepted\n---\n# 要件\n\n- AC-01: 見た後に書き換えた受入条件\n- AC-02: もう 1 つの合成の受入条件\n");
  await atomicWrite(join(root, "work/evidence/permission.md"), "# 権限の変更\n\n- 全員に SELECT を付ける\n");
  for (const page of [intent, perm]) {
    for (const extra of [{}, { decision: "return", checks: allOk(page).map((entry, index) => (index === 0 ? { ...entry, answer: "ng" } : entry)) }]) {
      const result = await respond(root, page, extra);
      assert.equal(result.ok, false, page.gate);
      assert.match(result.error, /見た後に変わった/, page.gate);
      assert.match(result.next, /頁を開き直し/, page.gate);
    }
  }
  assert.equal(await exists(join(root, "work/evidence/board")), false);
  assert.equal(await exists(join(root, "work/approvals")), false);
  assert.deepEqual(await listing(join(root, BOARD_DECISIONS_DIRECTORY)), []);
});

// 試験の git は利用者の設定・hook を持ち込まない。root の上の階層のリポジトリも探さない（board が呼ぶ CLI も同じ環境で読む）。
const GIT_ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"];
async function isolatedGit(t, root) {
  const saved = Object.fromEntries(GIT_ENV_KEYS.map((key) => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  for (const key of GIT_ENV_KEYS) delete process.env[key];
  process.env.GIT_CEILING_DIRECTORIES = await realpath(tmpdir());
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  await atomicWrite(join(root, ".git-test/gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(root, ".git-test/gitconfig");
  const hooks = join(root, ".git-test/hooks");
  return (...args) => {
    const result = spawnSync("git", ["-c", "user.name=Harness Test", "-c", "user.email=harness-test@example.invalid", "-c", "commit.gpgSign=false",
      "-c", `core.hooksPath=${hooks}`, "-c", `init.templateDir=${hooks}`, ...args], { cwd: root, encoding: "utf8", shell: false, timeout: 60_000, env: process.env });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr || result.error?.message}`);
    return result.stdout.trim();
  };
}

test("見た後に変わった（出す版の HEAD）: 本番への反映で頁を開いた後に HEAD が変わると、承認も差し戻しも断り何も書かない。開き直すと今の HEAD で通る", async (t) => {
  const root = await project(t);
  const git = await isolatedGit(t, root);
  await session(root, "deploy", { gate: "production-deploy" });
  await atomicWrite(join(root, "work/evidence/deploy-plan.md"), "# 本番への反映の計画\n\n- 差分: ジョブ 1 件\n- 戻し方: 前の版を出し直す\n");
  await writeDecisionPage(root, { session: "deploy", gate: "production-deploy", artifact: ["work/evidence/deploy-plan.md"] });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "初回（合成）");
  const seen = await decisionPageData(root, "deploy", "production-deploy");
  assert.equal(seen.ok, true, seen.error);
  assert.match(seen.gitHead, /^[0-9a-f]{40}$/, "頁のデータに頁を開いた時の HEAD");
  git("commit", "-q", "--allow-empty", "-m", "見た後の commit（合成）");
  const nothingWritten = async (label) => {
    assert.equal(await exists(join(root, "work/evidence/board")), false, `証拠を書かない: ${label}`);
    assert.equal(await exists(join(root, "work/approvals")), false, `受領証を作らない: ${label}`);
    assert.deepEqual(await listing(join(root, BOARD_DECISIONS_DIRECTORY)), [], `押下の受領を作らない: ${label}`);
    assert.equal(await gateStatus(root, "deploy"), "pending", label);
  };
  const concern = allOk(seen).map((entry) => (entry.id === "changes" ? { ...entry, answer: "ng" } : entry));
  for (const [label, extra] of [["承認", {}], ["差し戻し", { decision: "return", checks: concern }]]) {
    const result = await respond(root, seen, extra);
    assert.equal(result.ok, false, label);
    assert.match(result.error, /^見た後に変わった（出す版の HEAD が変わった）: .*見た HEAD [0-9a-f]{12}、今の HEAD [0-9a-f]{12}/, label);
    assert.match(result.next, /頁を開き直し/, label);
    await nothingWritten(label);
  }
  // 今の頁でも、HEAD を送らない・形の違う HEAD を送る時は断る（送らない時は読めない HEAD と同じに扱う）。
  const current = await decisionPageData(root, "deploy", "production-deploy");
  assert.notEqual(current.gitHead, seen.gitHead);
  const omitted = await respond(root, current, { gitHead: undefined });
  assert.equal(omitted.ok, false);
  assert.match(omitted.error, /見た HEAD 読めない、今の HEAD [0-9a-f]{12}/);
  const malformed = await respond(root, current, { gitHead: "abc" });
  assert.equal(malformed.ok, false);
  assert.match(malformed.error, /出す版の HEAD（gitHead）の形が正しくありません/);
  await nothingWritten("送らない・形が違う");
  // 開き直した頁（今の HEAD）なら通り、受領証に今の HEAD が残る。
  const approved = await respond(root, current);
  assert.equal(approved.ok, true, approved.error);
  const receipt = await readJson(join(root, approved.receiptPath));
  assert.equal(receipt.gitHead, current.gitHead);
});

test("出す版の HEAD: 本番への反映でない関門は HEAD が null のままで、HEAD を送ると見た後に変わったとして断る", async (t) => {
  const root = await project(t);
  await session(root, "s1");
  const page = await decisionPageData(root, "s1", "product-intent");
  assert.equal(page.ok, true, page.error);
  assert.equal(page.gitHead, null);
  const refused = await respond(root, page, { gitHead: "b".repeat(40) });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /見た後に変わった（出す版の HEAD が変わった）/);
  assert.equal(await exists(join(root, "work/approvals")), false);
  const approved = await respond(root, page);
  assert.equal(approved.ok, true, approved.error);
});

test("見せる物の指定が無い関門（機密・戻せない移行・本番への反映）は頁を開けず、理由と次の手（approval page --write）を出す。指定ができると開ける", async (t) => {
  const root = await project(t);
  for (const gate of ["sensitive-data-or-permission-change", "destructive-migration", "production-deploy"]) {
    const id = `g-${gate.slice(0, 10)}`;
    await session(root, id, { gate });
    const button = (await gateActions(root, id)).buttons.find((item) => item.gate === gate);
    assert.equal(button.available, false, gate);
    assert.match(button.reason, /見せる物の指定/, gate);
    assert.match(button.next, new RegExp(`approval page --session ${id} --gate ${gate} --artifact .* --write`), gate);
    assert.match(button.command, new RegExp(`approval create --session ${id} --gate ${gate} --via chat --quote `), gate);
    const page = await decisionPageData(root, id, gate);
    assert.equal(page.ok, false, gate);
    assert.match(page.error, /見せる物の指定/, gate);
    const result = await answerGate(root, { session: id, gate, actor: "山田", version: "0".repeat(64), checks: [], decision: "approve", now: NOW });
    assert.equal(result.ok, false, gate);
    assert.match(result.error, /見せる物の指定/, gate);
    await atomicWrite(join(root, `work/evidence/${id}.md`), `# ${gate} の見せる物\n`);
    await writeDecisionPage(root, { session: id, gate, artifact: [`work/evidence/${id}.md`] });
    const opened = (await gateActions(root, id)).buttons.find((item) => item.gate === gate);
    assert.equal(opened.available, true, `${gate}: ${opened.reason}`);
    assert.ok((await decisionPageData(root, id, gate)).files.some((file) => file.path === `work/evidence/${id}.md`), gate);
  }
  assert.equal(await exists(join(root, "work/evidence/board")), false);
});

test("依頼の要件の作るものの決定は判断の頁を出さず、今までどおり intake approve のボタンで答える", async (t) => {
  const root = await project(t);
  await atomicWrite(join(root, REQUIREMENT), "---\nstatus: draft\nintake: docs/product/intake/20261208-demo/intake.json\n---\n# 要件\n\n- AC-01: 合成\n");
  await session(root, "s1");
  const intent = (await gateActions(root, "s1")).buttons.find((item) => item.gate === "product-intent");
  assert.equal(intent.route, "intake approve");
  assert.match(intent.command, /^node tools\/harness\.mjs intake approve --id 20261208-demo --via chat --quote /);
  const page = await decisionPageData(root, "s1", "product-intent");
  assert.equal(page.ok, false);
  assert.match(page.error, /intake approve/);
});

// ---- 頁の JS（偽の DOM と偽の fetch） ----

const TOKEN = "board-token-for-decision-0123456789";
const PAGE = {
  ok: true, session: "deploy", gate: "production-deploy", label: "本番への反映", version: "a".repeat(64), gitHead: null,
  note: "承認は記録だけで、配備はしません。", deployNote: "本番への反映の承認は承認を記録するだけで、配備はしない。",
  items: [
    { id: "deploy-version", kind: "choice", label: "出す版", facts: ["HEAD: aaaaaaa"], choices: [{ value: "head", label: "HEAD を出す" }, { value: "include-uncommitted", label: "未コミットの差分を含める" }, { value: "skip", label: "見送る" }] },
    { id: "changes", kind: "check", label: "差分", facts: ["見せる物: work/evidence/plan.md"] },
    { id: "screen-good", kind: "check", label: "画面（手元の試作）", facts: [], link: "http://localhost:5173/orders" },
    { id: "screen-bad", kind: "check", label: "画面（外の URL）", facts: [], link: "http://evil.example/x" },
  ],
  files: [
    { path: "work/evidence/plan.md", sha256: "b".repeat(64), bytes: 15, text: "計画の中身 <b>太字</b>" },
    { path: "assets/big.bin", sha256: "c".repeat(64), bytes: 999, text: null, omitted: "バイナリのため中身を頁に出していません" },
  ],
};

function openDecisionPage({ hash = { token: TOKEN, session: "deploy", gate: "production-deploy" }, page = PAGE, status = 200, answer = { ok: true, decision: "approve", message: "本番への反映の承認を記録しました。", receiptPath: "work/approvals/deploy/production-deploy.json" } } = {}) {
  const calls = [];
  const reply = (code, body) => Promise.resolve({ status: code, json: () => Promise.resolve(body) });
  const fetch = (path, options = {}) => {
    calls.push({ path, method: options.method, headers: { ...options.headers }, body: options.body });
    const url = new URL(path, "http://127.0.0.1");
    if (url.pathname === "/api/gates/page") return reply(status, page);
    if (url.pathname === "/api/gates/answer") return reply(answer.ok ? 200 : 422, answer);
    return reply(404, { error: "見つかりません。" });
  };
  const dom = runAnswerScript({
    script: DECISION_BOARD_ASSETS.js,
    // 殻（decision-page-board.html）の main#decision を偽の DOM に作る。
    before: ["var shell = document.createElement('main'); shell.setAttribute('id', 'decision'); document.body.appendChild(shell);"],
    globals: { fetch, URLSearchParams, URL, location: { hash: `#${new URLSearchParams(hash)}`, reload() {} } },
  });
  const { document, find, findAll } = dom;
  const item = (id) => find(document.body, (node) => node.getAttribute?.("data-item") === id);
  const choose = (id, answer) => find(item(id), (node) => node.tagName === "button" && node.getAttribute("data-answer") === answer).click();
  return { ...dom, calls, item, choose, approve: () => document.getElementById("decision-approve"), giveBack: () => document.getElementById("decision-return"), main: () => document.getElementById("decision"), findAll };
}
const settle = async () => { for (let index = 0; index < 10; index += 1) await new Promise((done) => setImmediate(done)); };

test("頁の JS: 合言葉・作業記録・関門は fragment から読み、X-Board-Token を付けて頁のデータを読む。ファイルの中身と出していない理由・項目の事実を文字で出す", async () => {
  const page = openDecisionPage();
  await settle();
  assert.equal(page.calls.length, 1);
  const [call] = page.calls;
  assert.equal(new URL(call.path, "http://127.0.0.1").pathname, "/api/gates/page");
  assert.equal(new URL(call.path, "http://127.0.0.1").searchParams.get("session"), "deploy");
  assert.equal(new URL(call.path, "http://127.0.0.1").searchParams.get("gate"), "production-deploy");
  assert.equal(call.headers["X-Board-Token"], TOKEN);
  assert.equal(call.path.includes(TOKEN), false, "合言葉を URL に載せない");
  const text = page.main().textContent;
  for (const expected of ["判断の頁: 本番への反映", "a".repeat(64), "HEAD: aaaaaaa", "計画の中身 <b>太字</b>", "バイナリのため中身を頁に出していません", "配備はしない", "頁に中身を出していないファイル: 1 件・計 999 バイト"]) assert.ok(text.includes(expected), expected);
  assert.equal(page.findAll(page.main(), (node) => node.tagName === "b").length, 0, "ファイルの中身は要素にしない");
  const links = page.findAll(page.main(), (node) => node.tagName === "a" && /試作の画面/.test(node.textContent));
  assert.deepEqual(links.map((node) => node.getAttribute("href")), ["http://localhost:5173/orders"], "手元の試作の URL だけ href を付ける");
  assert.equal(links[0].getAttribute("rel"), "noopener noreferrer");
});

test("AC-06（頁の JS）: 全部 ○ と選択がそろうまで承認は押せず、× か ？ か「見送る」がある時は差し戻しだけが押せる。押すと版・答え・書き添えを送る", async () => {
  const page = openDecisionPage();
  await settle();
  assert.equal(page.approve().disabled, true, "答える前は承認できない");
  assert.equal(page.giveBack().disabled, true, "答える前は差し戻せない");
  page.choose("deploy-version", "head");
  page.choose("changes", "ok");
  page.choose("screen-good", "ok");
  assert.equal(page.approve().disabled, true, "1 項目でも答えていなければ承認できない");
  page.choose("screen-bad", "unknown");
  assert.equal(page.approve().disabled, true, "？ があると承認できない");
  assert.equal(page.giveBack().disabled, false, "？ があると差し戻せる");
  page.choose("screen-bad", "ng");
  assert.equal(page.approve().disabled, true, "× があると承認できない");
  assert.equal(page.giveBack().disabled, false);
  page.choose("screen-bad", "ok");
  assert.equal(page.approve().disabled, false, "全部 ○ と選択がそろうと承認できる");
  assert.equal(page.giveBack().disabled, true, "全部 ○ なら差し戻せない");
  page.choose("deploy-version", "skip");
  assert.equal(page.approve().disabled, true, "出す版を見送るなら承認できない");
  assert.equal(page.giveBack().disabled, false, "出す版を見送るなら差し戻せる");
  page.choose("deploy-version", "head");

  // 名前が無いと送らない。
  page.approve().click();
  await settle();
  assert.equal(page.calls.filter((call) => call.path === "/api/gates/answer").length, 0);
  assert.match(page.document.getElementById("decision-result").textContent, /名前を書いてください/);
  page.document.getElementById("decision-actor").value = "山田";
  page.document.getElementById("decision-note").value = "手順を確かめた。";
  const note = page.find(page.item("changes"), (node) => node.tagName === "textarea");
  note.value = "差分はジョブ 1 件";
  note.dispatch("input");
  page.approve().click();
  await settle();
  const posts = page.calls.filter((call) => call.path === "/api/gates/answer");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].method, "POST");
  assert.equal(posts[0].headers["X-Board-Token"], TOKEN);
  assert.equal(posts[0].headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(posts[0].body), {
    session: "deploy", gate: "production-deploy", actor: "山田", version: "a".repeat(64), gitHead: null, note: "手順を確かめた。", decision: "approve",
    checks: [{ id: "deploy-version", answer: "head" }, { id: "changes", answer: "ok", note: "差分はジョブ 1 件" }, { id: "screen-good", answer: "ok" }, { id: "screen-bad", answer: "ok" }],
  });
  assert.match(page.document.getElementById("decision-result").textContent, /承認を記録しました/);
  assert.equal(page.approve().disabled, true, "記録した後はもう押せない");
  assert.equal(page.giveBack().disabled, true);
});

test("頁の JS: 頁を開いた時に受け取った出す版の HEAD を、答えと一緒に送る", async () => {
  const head = "d".repeat(40);
  const page = openDecisionPage({ page: { ...PAGE, gitHead: head } });
  await settle();
  page.choose("deploy-version", "head");
  for (const id of ["changes", "screen-good", "screen-bad"]) page.choose(id, "ok");
  page.document.getElementById("decision-actor").value = "山田";
  page.approve().click();
  await settle();
  const post = page.calls.find((call) => call.path === "/api/gates/answer");
  const sent = JSON.parse(post.body);
  assert.equal(sent.gitHead, head);
  assert.equal(sent.version, "a".repeat(64));
});

test("頁の JS: 差し戻しを送り、断られた時（見た後に変わった）は理由と読み直しのボタンを出す。開けない頁は理由と次の手を出す", async () => {
  const changed = openDecisionPage({ answer: { ok: false, error: "見た後に変わった: 頁を開いた後に…", next: "頁を開き直し、今の物で確かめ直してから答えてください。" } });
  await settle();
  changed.choose("deploy-version", "head");
  for (const id of ["changes", "screen-good"]) changed.choose(id, "ok");
  changed.choose("screen-bad", "ng");
  changed.document.getElementById("decision-actor").value = "山田";
  changed.giveBack().click();
  await settle();
  const post = changed.calls.find((call) => call.path === "/api/gates/answer");
  assert.equal(JSON.parse(post.body).decision, "return");
  const result = changed.document.getElementById("decision-result");
  assert.match(result.textContent, /見た後に変わった/);
  assert.match(result.textContent, /次の手: 頁を開き直し/);
  assert.ok(changed.find(result, (node) => node.tagName === "button" && node.textContent === "頁を読み直す"));
  assert.equal(changed.giveBack().disabled, false, "断られた後は直して押し直せる");

  const closed = openDecisionPage({ status: 422, page: { ok: false, error: "本番への反映の頁は、見せる物の指定（AI が approval page --write で作る）が無いと開けません。", next: "AI が node tools/harness.mjs approval page ... --write を打ってから、頁を開き直してください。" } });
  await settle();
  assert.match(closed.main().textContent, /見せる物の指定/);
  assert.match(closed.main().textContent, /次の手: AI が node tools\/harness\.mjs approval page/);
  assert.equal(closed.document.getElementById("decision-approve"), null, "開けない頁に答えのボタンは無い");

  const noToken = openDecisionPage({ hash: { session: "deploy", gate: "production-deploy" } });
  await settle();
  assert.equal(noToken.calls.length, 0, "合言葉が無ければ API を呼ばない");
  assert.match(noToken.main().textContent, /開き直してください/);
});

test("頁の JS と殻: 禁止の型（確認窓・HTML として入れる書き方・on 属性・文字列の実行・外への URL）を使わない", () => {
  for (const pattern of FORBIDDEN_JS) assert.doesNotMatch(DECISION_BOARD_ASSETS.js, pattern, String(pattern));
  assert.doesNotMatch(DECISION_BOARD_ASSETS.js, /\.(?:ai|rec|recommend|recommendation|reveal)\b|\/api\/requirements/, "AI の見立てを読む処理が無い");
  assert.doesNotMatch(DECISION_BOARD_ASSETS.css, /@import|url\(/i);
});

// ---- board のサーバー（殻・頁のデータの API・答えの API の守り） ----

function send(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* 画面の資源は JSON でない */ }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("board のサーバー: /decision の殻は script の中身・style・on 属性を持たず CSP は今のまま。頁のデータと答えの API は token・Host・Origin・JSON の守りの中にある", async (t) => {
  const root = await project(t);
  await session(root, "s1");
  await session(root, "perm", { gate: "sensitive-data-or-permission-change" });
  const b = await startProjectBoard(root, { port: 0, claudeProjectsDir: join(root, ".no-claude-records") });
  t.after(() => b.close());
  const html = await send(b.port, { path: "/decision" });
  assert.equal(html.status, 200);
  assert.match(html.headers["content-type"], /^text\/html/);
  assert.equal(html.headers["content-security-policy"], CONTENT_SECURITY_POLICY);
  assert.equal(html.text, DECISION_BOARD_ASSETS.html);
  const scripts = [...html.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.deepEqual(scripts.map((match) => /\ssrc="([^"]+)"/.exec(match[1])?.[1]), ["/decision.js"]);
  for (const match of scripts) assert.equal(match[2].trim(), "", "script の中身が無い");
  assert.doesNotMatch(html.text, /<style\b|\sstyle\s*=/i);
  assert.doesNotMatch(html.text, /\son[a-z]+\s*=/i);
  for (const match of html.text.matchAll(/\s(?:src|href)="([^"]+)"/g)) assert.match(match[1], /^\/[a-z.-]+$/, match[1]);
  assert.match(html.text, /id="decision"/);
  for (const [path, type, text] of [["/decision.js", /^text\/javascript/, DECISION_BOARD_ASSETS.js], ["/decision.css", /^text\/css/, DECISION_BOARD_ASSETS.css]]) {
    const response = await send(b.port, { path });
    assert.equal(response.status, 200, path);
    assert.match(response.headers["content-type"], type, path);
    assert.equal(response.headers["content-security-policy"], CONTENT_SECURITY_POLICY, path);
    assert.equal(response.text, text, path);
  }
  assert.equal((await send(b.port, { path: "/decision", headers: { Host: `evil.example:${b.port}` } })).status, 403);

  const pagePath = `/api/gates/page?${new URLSearchParams({ session: "s1", gate: "product-intent" })}`;
  const guarded = [
    ["token 無し", () => send(b.port, { path: pagePath }), 403],
    ["違う token", () => send(b.port, { path: pagePath, headers: { "X-Board-Token": `${b.token}x` } }), 403],
    ["外の Origin", () => send(b.port, { path: pagePath, headers: { "X-Board-Token": b.token, Origin: "http://evil.example" } }), 403],
    ["違う Host", () => send(b.port, { path: pagePath, headers: { "X-Board-Token": b.token, Host: `evil.example:${b.port}` } }), 403],
    ["POST の頁のデータ", () => send(b.port, { method: "POST", path: pagePath, body: "{}", headers: { "X-Board-Token": b.token, "Content-Type": "application/json" } }), 405],
    ["session 無し", () => send(b.port, { path: "/api/gates/page?gate=product-intent", headers: { "X-Board-Token": b.token } }), 400],
    ["答えの text/plain", () => send(b.port, { method: "POST", path: "/api/gates/answer", body: "{}", headers: { "X-Board-Token": b.token, "Content-Type": "text/plain" } }), 415],
  ];
  for (const [label, run, status] of guarded) {
    const response = await run();
    assert.equal(response.status, status, `${label}: ${response.text}`);
    assert.equal(response.headers["content-security-policy"], CONTENT_SECURITY_POLICY, label);
    assert.doesNotMatch(response.text, /ac-AC-01/, `${label}: 中身を返さない`);
  }
  const page = await send(b.port, { path: pagePath, headers: { "X-Board-Token": b.token } });
  assert.equal(page.status, 200, page.text);
  assert.deepEqual(page.json.items.map((item) => item.id), ["ac-AC-01", "ac-AC-02"]);
  const closed = await send(b.port, { path: `/api/gates/page?${new URLSearchParams({ session: "perm", gate: "sensitive-data-or-permission-change" })}`, headers: { "X-Board-Token": b.token } });
  assert.equal(closed.status, 422);
  assert.match(closed.json.error, /見せる物の指定/);
  assert.match(closed.json.next, /approval page --session perm/);

  // 答えの API: 差し戻しは 200 で受領証を作らない。
  const checks = [{ id: "ac-AC-01", answer: "ok" }, { id: "ac-AC-02", answer: "unknown" }];
  const returned = await send(b.port, { method: "POST", path: "/api/gates/answer", body: JSON.stringify({ session: "s1", gate: "product-intent", actor: "山田", version: page.json.version, checks, decision: "return" }),
    headers: { "X-Board-Token": b.token, "Content-Type": "application/json", Origin: `http://127.0.0.1:${b.port}` } });
  assert.equal(returned.status, 200, returned.text);
  assert.equal(returned.json.decision, "return");
  assert.equal(await exists(join(root, "work/approvals")), false);

  // board の画面の JS は、開ける関門を判断の頁へのリンク（fragment に token・作業記録・関門）にする。
  const board = await send(b.port, { path: "/board.js" });
  assert.match(board.text, /'\/decision#' \+ new URLSearchParams\(\{ token, session, gate: item\.gate \}\)/);
  assert.match(board.text, /確かめて答える: /);
});
