// scaffold --kind local-db（Lakebase アプリのローカルの実データ経路の雛形）。
// Databricks・Lakebase・Docker には接続しない。実際の PostgreSQL での確認は initdb・pg_ctl・pg がある時だけ回し、無ければ理由付きで飛ばす。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repository } from "./helpers/workloads.mjs";
import { applyScaffold, planScaffold } from "../tools/lib/scaffold.mjs";
import { LOCAL_DB_FILES } from "../tools/lib/starters.mjs";
import { harnessManagedPath } from "../tools/lib/distribution.mjs";
import { commandViolation } from "../tools/lib/command-policy.mjs";
import { loadWorkloads } from "../tools/lib/workloads.mjs";
import { readJson, sha256, writeJson } from "../tools/lib/shared.mjs";
import { validateSchema } from "../tools/lib/schema.mjs";

const TEMPLATE = "harness/templates/starters/local-db";
const MARKER = ".harness-local-db.json";
const noDatabricks = { run: () => assert.fail("local-db の生成は Databricks や外部のコマンドを呼ばない") };

async function fixture(t) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, "harness-local-db-"));
  t.mock.method(console, "log", () => {});
  t.after(async () => { assert.ok(root.startsWith(base + sep)); assert.match(root.slice(base.length + 1), /^harness-local-db-/); await rm(root, { recursive: true, force: true }); });
  await cp(join(repository, "harness/templates/starters"), join(root, "harness/templates/starters"), { recursive: true });
  await writeJson(join(root, "harness/toolchain.lock.json"), { appkitTemplateVersion: "v0.69.1" });
  // playwright.live.config.mjs が案件の tools/lib/test-output.mjs を読むので、その写しを置く。
  await mkdir(join(root, "tools/lib"), { recursive: true });
  for (const file of ["test-output.mjs", "shared.mjs"]) await cp(join(repository, "tools/lib", file), join(root, "tools/lib", file));
  return root;
}
async function generate(t, name = "sales") {
  const root = await fixture(t);
  const plan = await planScaffold(root, { kind: "local-db", name }, noDatabricks);
  const result = await applyScaffold(root, { plan: `work/scaffolds/${plan.id}.json`, yes: true }, noDatabricks);
  return { root, plan, result, dir: join(root, plan.outputDir) };
}
// 親の環境の PG*・Lakebase・試験の変数を引き継がない。
function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PG|LAKEBASE_|LOCAL_DATABASE_URL$|LOCAL_DB_|APP_|LIVE_E2E_|HARNESS_)/i.test(key)));
  return { ...env, ...extra };
}
const node = (args, options = {}) => spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60000, ...options });
const quote = (arg) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${String(arg).replaceAll("'", "'\\''")}'`;

test("plan は ready・deployReady false・command 無しで雛形の sha256 を束ね、雛形が変わると apply が止まる", async t => {
  const root = await fixture(t);
  const plan = await planScaffold(root, { kind: "local-db", name: "sales" }, noDatabricks);
  assert.equal(plan.status, "ready"); assert.equal(plan.deployReady, false); assert.deepEqual(plan.command, []); assert.deepEqual(plan.missing, []);
  assert.equal(plan.purpose, "local-persistent"); assert.equal(plan.outputDir, "tests/local-db/sales");
  assert.deepEqual(plan.evidenceFiles.map(item => item.path), LOCAL_DB_FILES.map(file => `${TEMPLATE}/${file}`));
  for (const item of plan.evidenceFiles) assert.equal(item.sha256, sha256(await readFile(join(repository, item.path))), item.path);
  // 案件の harness:check は work/scaffolds/ の plan を scaffold-plan.schema.json で確かめる。local-db の plan もその形に入る。
  const schema = await readJson(join(repository, "harness/schemas/scaffold-plan.schema.json"));
  assert.deepEqual(validateSchema(schema, await readJson(join(root, `work/scaffolds/${plan.id}.json`))), []);
  await writeFile(join(root, TEMPLATE, "db-target.mjs"), "// changed template\n");
  await assert.rejects(applyScaffold(root, { plan: `work/scaffolds/${plan.id}.json`, yes: true }, noDatabricks), /evidence changed/);
  assert.equal((await readJson(join(root, `work/scaffolds/${plan.id}.json`))).status, "needs-replan");
  await assert.rejects(readdir(join(root, "tests/local-db/sales")), { code: "ENOENT" });
});

test("apply は決まった一式を tests/local-db/<name>/ に出し、2 回目は上書きしない。.mjs はすべて node --check を通る", async t => {
  const { root, plan, result, dir } = await generate(t);
  assert.equal(result.status, "applied");
  assert.deepEqual(validateSchema(await readJson(join(repository, "harness/schemas/scaffold-plan.schema.json")), await readJson(join(root, `work/scaffolds/${plan.id}.json`))), []);
  assert.deepEqual([...result.generatedFiles].sort(), [...LOCAL_DB_FILES, MARKER].map(file => `tests/local-db/sales/${file}`).sort());
  for (const file of LOCAL_DB_FILES) assert.equal(await readFile(join(dir, file), "utf8"), await readFile(join(repository, TEMPLATE, file), "utf8"), file);
  const marker = await readJson(join(dir, MARKER));
  assert.equal(marker.purpose, "local-persistent"); assert.equal(marker.deployReady, false);
  assert.ok(!(await readdir(dir)).includes(".harness-fixture-only.json"), "fixture-only の目印は使わない");
  for (const file of LOCAL_DB_FILES.filter(file => file.endsWith(".mjs"))) {
    const check = node(["--check", join(dir, file)]);
    assert.equal(check.status, 0, `${file}: ${check.stderr}`);
  }
  const before = await readFile(join(dir, "db-target.mjs"), "utf8");
  const again = await planScaffold(root, { kind: "local-db", name: "sales" }, noDatabricks);
  await assert.rejects(applyScaffold(root, { plan: `work/scaffolds/${again.id}.json`, yes: true }, noDatabricks), /overwrite/);
  assert.equal(await readFile(join(dir, "db-target.mjs"), "utf8"), before);
  assert.equal(plan.kind, "local-db");
});

test("resolveDbTarget は 5 つの誤りを拒否し、正しい local には接続文字列を返す。lakebase では local の変数を見ない", async t => {
  const { dir } = await generate(t);
  const { resolveDbTarget } = await import(pathToFileURL(join(dir, "db-target.mjs")).href);
  const local = (extra = {}) => ({ APP_DATA_BACKEND: "local-persistent", LOCAL_DATABASE_URL: "postgres://postgres:pw@127.0.0.1:55432/test_sales", ...extra });
  // 1. backend の指定なし（どちらへも黙って退避しない）と未知の値
  assert.throws(() => resolveDbTarget({ LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/test_sales" }), /APP_DATA_BACKEND が指定されていません/);
  assert.throws(() => resolveDbTarget(local({ APP_DATA_BACKEND: "fixture" })), /APP_DATA_BACKEND の値が不明/);
  // 2. loopback でない host（問い合わせの host= で上書きする形も）。誤りの文に password を出さない。
  assert.throws(() => resolveDbTarget(local({ LOCAL_DATABASE_URL: "postgres://postgres:secret-pw@db.example.com:5432/test_sales" })), error => /loopback/.test(error.message) && !error.message.includes("secret-pw"));
  assert.throws(() => resolveDbTarget(local({ LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/test_sales?host=db.example.com" })), /接続先を変えられません: host/);
  // 3. 試験用の接頭辞の無い DB 名
  assert.throws(() => resolveDbTarget(local({ LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/sales" })), /test_ で始めて/);
  // 4. 閲覧用の DB と同じ port
  assert.throws(() => resolveDbTarget(local({ APP_PREVIEW_DB_PORT: "55432" })), /APP_PREVIEW_DB_PORT/);
  // 5. local と Lakebase の変数の混在
  assert.throws(() => resolveDbTarget(local({ PGHOST: "instance.database.cloud.databricks.com" })), /Lakebase の変数.*PGHOST/);
  assert.throws(() => resolveDbTarget(local({ LAKEBASE_ENDPOINT: "projects/p/branches/b/endpoints/e" })), /LAKEBASE_ENDPOINT/);
  // libpq の接続先を変える変数（PGHOSTADDR は -h より優先される。PGSERVICE・PGSERVICEFILE は別のファイルから接続先を読む）も混在とみなす。
  for (const name of ["PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE"]) assert.throws(() => resolveDbTarget(local({ [name]: "x" })), new RegExp(`Lakebase の変数.*${name}`), name);
  // 正しい local の指定
  const target = resolveDbTarget(local({ APP_PREVIEW_DB_PORT: "5432" }));
  assert.equal(target.backend, "local-persistent"); assert.equal(target.route, "local-postgres");
  assert.equal(target.connectionString, "postgres://postgres:pw@127.0.0.1:55432/test_sales");
  assert.equal(target.port, 55432); assert.equal(target.database, "test_sales");
  assert.equal(resolveDbTarget(local({ LOCAL_DATABASE_URL: "postgresql://postgres@localhost/test_a" })).port, 5432);
  assert.equal(resolveDbTarget(local({ LOCAL_DATABASE_URL: "postgres://postgres@[::1]:55433/test_a" })).host, "[::1]");
  assert.equal(resolveDbTarget(local({ LOCAL_DB_TEST_PREFIX: "e2e_", LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/e2e_a" })).database, "e2e_a");
  // lakebase を明示した時は local の変数（壊れた URL・Lakebase の変数）を見ない
  const lakebase = resolveDbTarget({ APP_DATA_BACKEND: "lakebase", LOCAL_DATABASE_URL: "not a url", PGHOST: "instance.example" });
  assert.deepEqual(lakebase, { backend: "lakebase", route: "appkit-lakebase", connectionString: null, host: null, port: null, database: null });
  // README は配備先で lakebase を明示すること、trust 認証の範囲を案内する。
  const readme = await readFile(join(dir, "README.md"), "utf8");
  assert.match(readme, /`app\.yaml`[^\n]*`APP_DATA_BACKEND=lakebase`/); assert.match(readme, /`initdb --auth=trust`[^\n]*superuser/);
  // seed も同じ接続先だけを使い、Lakebase と本番らしい名前の DB には入れない（--dry-run は pg を読まず接続しない）。
  await mkdir(join(dir, "migrations"));
  await writeFile(join(dir, "migrations", "0001_init.sql"), "CREATE TABLE IF NOT EXISTS items (name text PRIMARY KEY);\n");
  const seed = (env) => node([join(dir, "seed.mjs"), "--dry-run"], { env: cleanEnv(env) });
  const planned = seed(local());
  assert.equal(planned.status, 0, planned.stderr);
  const dry = JSON.parse(planned.stdout);
  assert.equal(dry.target.database, "test_sales"); assert.ok(!planned.stdout.includes(":pw@"), "dry-run は接続文字列（password）を出さない");
  assert.deepEqual(dry.migrations, [join(dir, "migrations", "0001_init.sql")]);
  assert.match(seed(local({ LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/test_prod_sales" })).stderr, /本番・共有らしい名前/);
  assert.match(seed({ APP_DATA_BACKEND: "lakebase" }).stderr, /Lakebase には入れません/);
  assert.match(seed({ LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/test_sales" }).stderr, /APP_DATA_BACKEND/);
});

test("pg-cluster の --dry-run start|stop は自分の data dir と指定した port だけを指し、kill・DB の削除を含まず、command-policy で止まらない", async t => {
  const { root, dir } = await generate(t);
  const dataDir = join(root, "pgdata", "data");
  const cluster = (args, env = {}) => node([join(dir, "pg-cluster.mjs"), ...args], { env: cleanEnv(env) });
  const plans = [];
  for (const args of [["--dry-run", "start", "--port", "55432", "--database", "test_sales", "--data-dir", dataDir], ["stop", "--dry-run", "--data-dir", dataDir]]) {
    const run = cluster(args);
    assert.equal(run.status, 0, run.stderr);
    plans.push(JSON.parse(run.stdout));
  }
  const [start, stop] = plans;
  assert.deepEqual(start.commands.map(command => command[0]), ["initdb", "pg_ctl", "createdb"]);
  assert.deepEqual(stop.commands, [["pg_ctl", "-D", dataDir, "-m", "fast", "-w", "stop"]]);
  assert.deepEqual(start.commands[1], ["pg_ctl", "-D", dataDir, "-o", "-p 55432", "-l", join(root, "pgdata", "server.log"), "-w", "start"]);
  assert.deepEqual(start.commands[0].slice(0, 3), ["initdb", "-D", dataDir]);
  assert.deepEqual(start.commands[2], ["createdb", "-h", "127.0.0.1", "-p", "55432", "-U", "postgres", "test_sales"]);
  for (const command of [...start.commands, ...stop.commands]) {
    const text = command.map(quote).join(" ");
    assert.doesNotMatch(text, /\b(?:kill|taskkill|dropdb|pkill|killall)\b/, text);
    // data dir の指定（-D）は自分の dir、port の指定は 55432 だけ。
    const at = command.indexOf("-D"); if (at >= 0) assert.equal(command[at + 1], dataDir, text);
    const ports = command.flatMap((token, index) => token === "-p" ? [command[index + 1]] : (token.match(/^-p (\d+)$/)?.slice(1) ?? []));
    for (const value of ports) assert.equal(value, "55432", text);
    if (command[0] !== "initdb" && command.at(-1) !== "stop") assert.equal(ports.length, 1, text);
    for (const shell of ["bash", "powershell"]) assert.equal(commandViolation(text, { shell, cwd: root }), null, `${shell}: ${text}`);
  }
  // 既定の data dir は案件の .harness/runtime/local-db/<name>/data（Git 管理外）。
  const defaults = JSON.parse(cluster(["start", "--port", "55432", "--dry-run"]).stdout);
  assert.equal(defaults.dataDir, join(root, ".harness", "runtime", "local-db", "sales", "data"));
  assert.equal(defaults.database, "test_sales");
  // 閲覧用の DB と同じ port・Lakebase の変数の混在・試験用でない DB 名では起動の計画も作らない。
  assert.match(cluster(["start", "--port", "5432", "--dry-run"], { APP_PREVIEW_DB_PORT: "5432" }).stderr, /APP_PREVIEW_DB_PORT/);
  assert.match(cluster(["start", "--port", "55432", "--dry-run"], { PGHOST: "instance.example" }).stderr, /PGHOST/);
  assert.match(cluster(["start", "--port", "55432", "--dry-run"], { PGHOSTADDR: "10.0.0.5" }).stderr, /PGHOSTADDR/);
  // initdb・pg_ctl・createdb を起こす時の環境から PG で始まる変数を外す（引数の data dir・127.0.0.1・port 以外へ向かせない）。
  const { childEnv } = await import(pathToFileURL(join(dir, "pg-cluster.mjs")).href);
  assert.deepEqual(childEnv({ PATH: "/bin", PGHOSTADDR: "10.0.0.5", PGSERVICE: "prod", pgport: "5432", APP_DATA_BACKEND: "local-persistent" }), { PATH: "/bin", APP_DATA_BACKEND: "local-persistent" });
  const spawning = await readFile(join(dir, "pg-cluster.mjs"), "utf8");
  assert.equal((spawning.match(/spawnSync\(program|spawnSync\(command\[0\]/g) ?? []).length, 2);
  assert.equal((spawning.match(/env: childEnv\(\) \}\);/g) ?? []).length, 2, "外のコマンドを起こす所はすべて childEnv() の環境で起こす");
  assert.match(cluster(["start", "--port", "55432", "--database", "sales", "--dry-run"]).stderr, /test_ で始めて/);
  // この雛形が作っていない data dir は止めない（pg_ctl を呼ぶ前に止まる）。
  await mkdir(dataDir, { recursive: true });
  const refused = cluster(["stop", "--data-dir", dataDir]);
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, /harness-local-db\.json/);
  // 雛形の本文にもプロセスを殺す・DB を消す呼び出しが無い。
  const source = await readFile(join(dir, "pg-cluster.mjs"), "utf8");
  assert.doesNotMatch(source, /process\.kill|\.kill\(|"(?:kill|taskkill|pkill|killall|dropdb)"/);
});

test("playwright.live.config.mjs の出力先は test-results/live-e2e/（HARNESS_EVIDENCE_DIR の規則）で、webServer の port と DB は閲覧用と別", async t => {
  const { root, dir } = await generate(t);
  const probe = join(root, "read-live-config.mjs");
  await writeFile(probe, `const config = (await import(${JSON.stringify(pathToFileURL(join(dir, "playwright.live.config.mjs")).href)})).default;\nconsole.log(JSON.stringify({ outputDir: config.outputDir, baseURL: config.use.baseURL, webServer: config.webServer, testMatch: String(config.testMatch) }));\n`);
  const env = { LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/test_sales", APP_PREVIEW_DB_PORT: "5432", APP_PREVIEW_PORT: "8000", LIVE_E2E_PORT: "4310", LIVE_E2E_APP_DIR: "apps/sales" };
  const read = (extra = {}) => node([probe], { env: cleanEnv({ ...env, ...extra }), cwd: root });
  const run = read();
  assert.equal(run.status, 0, run.stderr);
  const config = JSON.parse(run.stdout);
  assert.equal(config.outputDir, join(root, "test-results", "live-e2e"));
  assert.equal(config.baseURL, "http://127.0.0.1:4310"); assert.equal(config.webServer.url, "http://127.0.0.1:4310");
  assert.equal(config.webServer.reuseExistingServer, false, "動いている閲覧用のサーバーを使い回さない");
  assert.equal(config.webServer.cwd, join(root, "apps", "sales"));
  assert.deepEqual(config.webServer.env, { APP_DATA_BACKEND: "local-persistent", LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/test_sales", PORT: "4310", DATABRICKS_APP_PORT: "4310" });
  assert.match(config.testMatch, /live/);
  const evidence = read({ HARNESS_EVIDENCE_DIR: "work/evidence/run-1" });
  assert.equal(evidence.status, 0, evidence.stderr);
  assert.equal(JSON.parse(evidence.stdout).outputDir, join(root, "work", "evidence", "run-1", "live-e2e"));
  assert.match(read({ LIVE_E2E_PORT: "8000" }).stderr, /APP_PREVIEW_PORT/);
  assert.match(read({ LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:5432/test_sales" }).stderr, /APP_PREVIEW_DB_PORT/);
  assert.match(read({ LOCAL_DATABASE_URL: "postgres://postgres@127.0.0.1:55432/sales" }).stderr, /test_ で始めて/);
  assert.match(read({ APP_DATA_BACKEND: "lakebase" }).stderr, /ローカルの試験用 DB で回します/);
  // 実データ e2e は書き込み → 別の接続で読み戻す、の 1 件（@playwright/test は案件が入れるので、ここでは文字列で確かめる）。
  const spec = await readFile(join(dir, "live.spec.mjs"), "utf8");
  assert.match(spec, /from "@playwright\/test"/); assert.match(spec, /request\.post\(/); assert.match(spec, /new pg\.Client\(/);
  assert.equal((spec.match(/\btest\(/g) ?? []).length, 1);
});

test("雛形と生成物の名前に .local. や .env で始まるものが無く、雛形は配布物に入る", async t => {
  const { result } = await generate(t);
  const templates = await readdir(join(repository, TEMPLATE));
  assert.deepEqual([...templates].sort(), [...LOCAL_DB_FILES].sort());
  for (const path of [...templates.map(file => `${TEMPLATE}/${file}`), ...result.generatedFiles]) {
    const name = path.split("/").at(-1);
    assert.doesNotMatch(name, /\.local\./, path); assert.doesNotMatch(name, /^\.env/, path);
  }
  for (const file of templates) assert.equal(harnessManagedPath(`${TEMPLATE}/${file}`), true, file);
  assert.equal(harnessManagedPath("tests/scaffold-local-db.test.mjs"), true);
});

function onPath(program) {
  const result = spawnSync(program, ["--version"], { encoding: "utf8", timeout: 15000, windowsHide: true });
  return !result.error && result.status === 0;
}
function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ port: 0, host: "127.0.0.1" }, () => { const { port } = server.address(); server.close(() => resolvePromise(port)); });
  });
}
function pgModulePath() {
  try { return createRequire(join(repository, "package.json")).resolve("pg"); } catch { return null; }
}

test("任意の probe: initdb・pg_ctl・pg があれば一時 dir で start → seed → 書き込み → 別の接続で読み戻し → stop が通り port が空く", async t => {
  const missing = [...["initdb", "pg_ctl", "createdb"].filter(program => !onPath(program)), ...(pgModulePath() ? [] : ["pg（npm パッケージ）"])];
  if (missing.length) { t.skip(`実際の PostgreSQL の確認を飛ばす: ${missing.join("・")} が見つからない。PostgreSQL の導入と実機の確認は人の番`); return; }
  const { root, dir } = await generate(t, "probe");
  const port = await freePort();
  const dataDir = join(root, "pgdata", "data");
  const env = cleanEnv({ APP_DATA_BACKEND: "local-persistent", LOCAL_DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/test_probe` });
  const cluster = (args) => node([join(dir, "pg-cluster.mjs"), ...args, "--data-dir", dataDir], { env, timeout: 180000 });
  const started = cluster(["start", "--port", String(port), "--database", "test_probe"]);
  t.after(() => { cluster(["stop"]); });
  assert.equal(started.status, 0, started.stderr);
  await mkdir(join(dir, "migrations"));
  await writeFile(join(dir, "migrations", "0001_init.sql"), "CREATE TABLE items (name text PRIMARY KEY);\n");
  await writeFile(join(dir, "seed.sql"), "INSERT INTO items (name) VALUES ('seed-1') ON CONFLICT DO NOTHING;\n");
  const seeded = node([join(dir, "seed.mjs")], { env, cwd: repository });
  assert.equal(seeded.status, 0, seeded.stderr);
  const pg = (await import(pathToFileURL(pgModulePath()).href)).default;
  const connectionString = env.LOCAL_DATABASE_URL;
  const writer = new pg.Client({ connectionString }); await writer.connect();
  try { await writer.query("INSERT INTO items (name) VALUES ($1)", ["probe-write"]); } finally { await writer.end(); }
  const reader = new pg.Client({ connectionString }); await reader.connect();
  try { assert.deepEqual((await reader.query("SELECT name FROM items ORDER BY name")).rows.map(row => row.name), ["probe-write", "seed-1"]); } finally { await reader.end(); }
  const stopped = cluster(["stop"]);
  assert.equal(stopped.status, 0, stopped.stderr);
  const { portFree } = await import(pathToFileURL(join(dir, "pg-cluster.mjs")).href);
  assert.equal(await portFree(port), true, "stop の後に port が空く");
});

test("手引きの「未実装」が直り、scaffold --kind local-db が CLI_REFERENCE・使い方の行・種類の一覧にある", async () => {
  const read = path => readFile(join(repository, path), "utf8");
  assert.match(await read("tools/harness.mjs"), /scaffold plan --kind [^\n]*\|local-db --name NAME/);
  assert.match(await read("docs/harness/operations/CLI_REFERENCE.md"), /npm run scaffold -- plan --kind local-db --name /);
  const pending = "AppKit・Lakebaseの版への適合と実データe2eの実機の確認は未確認";
  const environment = await read("docs/harness/operations/ENVIRONMENT_VERIFICATION.md");
  assert.ok(environment.includes("雛形あり（`scaffold --kind local-db`") && environment.includes(pending));
  assert.ok(!environment.includes("DB起動generatorの実装済み宣言ではない"));
  const integration = await read("docs/harness/operations/INTEGRATION_CONTRACT.md");
  assert.ok(integration.includes("雛形あり（`scaffold --kind local-db`）") && integration.includes(pending));
  assert.ok(!integration.includes("雛形の提供と、実環境での接続/配備試験は後続"));
  // 開発元の取り込み状況の表の照合は、配らない tests/development-docs.source.test.mjs にある。
  assert.match(await read("harness/skills/build-work/SKILL.md"), /scaffold plan --kind local-db --name NAME/);
  const lakebase = (await loadWorkloads(repository)).workloads.find(item => item.id === "lakebase");
  assert.equal(lakebase.scaffold, "local-db");
});
