// 試験用のローカルの PostgreSQL を、専用の data dir で起動・停止する（scaffold --kind local-db の雛形）。依存なし。
//   node pg-cluster.mjs diagnose [--port N]          … 読み取りだけ（initdb・pg_ctl の有無、port の空き、data dir の状態）
//   node pg-cluster.mjs start --port N [--database test_NAME] [--data-dir DIR] [--user NAME]
//   node pg-cluster.mjs stop [--data-dir DIR]
//   どれも --dry-run で、実行するコマンドを JSON で出すだけにする。
// 止める時は pg_ctl -D <自分の data dir> stop だけを使う。プロセスを kill しない。名前や port で探して止めない。DB を消すコマンドは持たない。
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveDbTarget } from "./db-target.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const MARKER = "harness-local-db.json";
const ACTIONS = new Set(["diagnose", "start", "stop"]);

// 案件の根。既定は tests/local-db/<name>/ の 3 つ上。違う時は HARNESS_PROJECT_ROOT で指定する。
export function projectRoot(env = process.env) {
  return resolve(env.HARNESS_PROJECT_ROOT || join(here, "..", "..", ".."));
}

export function parseArgs(argv) {
  const options = { dryRun: false };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--dry-run") options.dryRun = true;
    else if (["--port", "--data-dir", "--database", "--user"].includes(token)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${token} に値がありません。`);
      options[token.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
      index += 1;
    } else if (token.startsWith("--")) throw new Error(`知らない旗です: ${token}`);
    else rest.push(token);
  }
  if (rest.length !== 1 || !ACTIONS.has(rest[0])) throw new Error("使い方: node pg-cluster.mjs diagnose|start|stop [--port N] [--database test_NAME] [--data-dir DIR] [--user NAME] [--dry-run]");
  return { action: rest[0], ...options };
}

function portNumber(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`port は 1024〜65535 の整数で指定してください: ${value}`);
  return port;
}

// 何を実行するかを決める（読み取りだけ。ファイルもプロセスも変えない）。
export function planCluster(action, options = {}, env = process.env) {
  const name = basename(here);
  const user = options.user || "postgres";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(user)) throw new Error(`--user に使えない文字があります: ${user}`);
  const dataDir = resolve(options.dataDir || join(projectRoot(env), ".harness", "runtime", "local-db", name, "data"));
  const logFile = join(dirname(dataDir), "server.log");
  const fromUrl = (() => { try { return env.LOCAL_DATABASE_URL ? new URL(env.LOCAL_DATABASE_URL) : null; } catch { return null; } })();
  const portValue = options.port ?? (fromUrl?.port || undefined);
  const plan = { action, dataDir, logFile, port: null, database: null, user, commands: [], writes: [], checks: [] };
  if (action === "stop") {
    plan.checks.push(`data dir に ${MARKER} があること（この雛形が作った data dir だけを止める）`);
    plan.commands.push(["pg_ctl", "-D", dataDir, "-m", "fast", "-w", "stop"]);
    return plan;
  }
  if (portValue !== undefined) plan.port = portNumber(portValue);
  if (action === "diagnose") return plan;
  if (plan.port === null) throw new Error("start には --port（試験用の port）が要ります。LOCAL_DATABASE_URL に port を書いても決まります。");
  const database = options.database || (fromUrl ? decodeURIComponent(fromUrl.pathname.replace(/^\//, "")) : `test_${name.replaceAll("-", "_")}`);
  // 接続先の規則（loopback・試験用の接頭辞・閲覧用と別の port・Lakebase の変数が無いこと）は db-target と同じものを当てる。
  const target = resolveDbTarget({ ...env, APP_DATA_BACKEND: "local-persistent", LOCAL_DATABASE_URL: `postgres://${user}@127.0.0.1:${plan.port}/${encodeURIComponent(database)}` });
  plan.database = target.database;
  const initialized = existsSync(join(dataDir, "PG_VERSION"));
  plan.checks.push(`port ${plan.port} が空いていること（ふさがっていたら止めずに別の port を選ぶ）`);
  if (!initialized) {
    plan.commands.push(["initdb", "-D", dataDir, "-U", user, "--auth=trust", "--encoding=UTF8", "--no-locale"]);
    plan.writes.push({ path: join(dataDir, "postgresql.conf"), append: clusterSettings() });
    plan.writes.push({ path: join(dataDir, MARKER), content: "{ \"purpose\": \"local-persistent\", \"deployReady\": false }" });
  } else plan.checks.push(`data dir に ${MARKER} があること（この雛形が作った data dir だけを起動する）`);
  plan.commands.push(["pg_ctl", "-D", dataDir, "-o", `-p ${plan.port}`, "-l", logFile, "-w", "start"]);
  plan.commands.push(["createdb", "-h", "127.0.0.1", "-p", String(plan.port), "-U", user, plan.database]);
  return plan;
}

// loopback だけで待ち受ける。Windows 以外は Unix socket を作らない（既定の socket の場所に書けない環境があるため）。
function clusterSettings(platform = process.platform) {
  return ["", "# scaffold --kind local-db が追記（試験用。loopback だけで待ち受ける）", "listen_addresses = 'localhost'",
    ...(platform === "win32" ? [] : ["unix_socket_directories = ''"]), ""].join("\n");
}

// initdb・pg_ctl・createdb に渡す環境。PG で始まる変数（PGHOST・PGHOSTADDR・PGSERVICE など）を外し、
// 引数で指定した data dir・127.0.0.1・port 以外へ向かないようにする。
export function childEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^PG/i.test(name)));
}

function toolVersion(program) {
  const result = spawnSync(program, ["--version"], { encoding: "utf8", timeout: 15000, windowsHide: true, env: childEnv() });
  return result.error || result.status !== 0 ? { found: false } : { found: true, version: String(result.stdout).trim() };
}

export function portFree(port, host = "127.0.0.1") {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => resolvePromise(false));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolvePromise(true)));
  });
}

async function diagnose(plan) {
  return {
    action: "diagnose",
    tools: { initdb: toolVersion("initdb"), pg_ctl: toolVersion("pg_ctl"), createdb: toolVersion("createdb") },
    port: plan.port === null ? null : { value: plan.port, free: await portFree(plan.port) },
    dataDir: { path: plan.dataDir, initialized: existsSync(join(plan.dataDir, "PG_VERSION")), running: existsSync(join(plan.dataDir, "postmaster.pid")), createdHere: existsSync(join(plan.dataDir, MARKER)) },
  };
}

function run(command, { allowExisting = false } = {}) {
  const result = spawnSync(command[0], command.slice(1), { encoding: "utf8", timeout: 120000, windowsHide: true, env: childEnv() });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.error) throw new Error(`${command[0]} を実行できません（PATH にありますか）: ${result.error.message}`);
  if (result.status !== 0 && !(allowExisting && /already exists/i.test(output))) throw new Error(`${command[0]} が失敗しました（終了コード ${result.status}）: ${output.slice(-2000)}`);
  return { command, status: result.status };
}

async function execute(plan) {
  const ran = [];
  if (plan.action === "stop") {
    if (!existsSync(join(plan.dataDir, MARKER))) throw new Error(`この data dir はこの雛形が作ったものではありません（${MARKER} がありません）。止めません: ${plan.dataDir}`);
    ran.push(run(plan.commands[0]));
    return { action: "stop", dataDir: plan.dataDir, ran };
  }
  if (!(await portFree(plan.port))) throw new Error(`port ${plan.port} はふさがっています。動いているものを止めずに、別の port を選んでください。`);
  const initialized = existsSync(join(plan.dataDir, "PG_VERSION"));
  if (initialized && !existsSync(join(plan.dataDir, MARKER))) throw new Error(`この data dir はこの雛形が作ったものではありません（${MARKER} がありません）。起動しません: ${plan.dataDir}`);
  for (const command of plan.commands) {
    if (command[0] === "initdb") {
      mkdirSync(dirname(plan.dataDir), { recursive: true });
      ran.push(run(command));
      for (const write of plan.writes) {
        if (write.append !== undefined) appendFileSync(write.path, write.append);
        else writeFileSync(write.path, `${write.content}\n`, { flag: "wx" });
      }
    } else ran.push(run(command, { allowExisting: command[0] === "createdb" }));
  }
  return { action: "start", dataDir: plan.dataDir, port: plan.port, database: plan.database, connection: `postgres://${plan.user}@127.0.0.1:${plan.port}/${plan.database}`, ran };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  const plan = planCluster(options.action, options, env);
  if (options.dryRun) return { dryRun: true, ...plan };
  return plan.action === "diagnose" ? diagnose(plan) : execute(plan);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((result) => console.log(JSON.stringify(result, null, 2)), (error) => { console.error(error.message); process.exitCode = 1; });
}
