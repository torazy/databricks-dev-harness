// ローカルの永続 DB（PostgreSQL）と Lakebase のどちらへ接続するかを決める（scaffold --kind local-db の雛形）。
// 依存なし（node の標準だけ）。経路は APP_DATA_BACKEND で必ず明示し、どちらかへ黙って退避しない。
//   APP_DATA_BACKEND=local-persistent … LOCAL_DATABASE_URL のローカルの PostgreSQL（loopback・試験用の DB 名だけ）
//   APP_DATA_BACKEND=lakebase         … AppKit の lakebase() plugin が配備時の PGHOST などで接続する（ここでは接続文字列を作らない）
import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const BACKENDS = Object.freeze(["local-persistent", "lakebase"]);
// Lakebase の接続で配備時に入る変数（AppKit の lakebase() plugin が読む）と、libpq の接続先を変える変数
// （PGHOSTADDR は -h より優先される。PGSERVICE・PGSERVICEFILE は接続先を別のファイルから読む）。local で混ざっていたら止める。
export const LAKEBASE_VARIABLES = Object.freeze(["PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGSSLMODE", "PGSERVICE", "PGSERVICEFILE", "LAKEBASE_ENDPOINT"]);
export const DEFAULT_TEST_PREFIX = "test_";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
// libpq の URI で接続先を上書きできる問い合わせの名前（?host=… で loopback の確認をすり抜けさせない）。
const OVERRIDING_PARAMETERS = new Set(["host", "hostaddr", "port", "dbname", "service", "servicefile"]);

function present(value) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

// 経路を決めて { backend, route, connectionString, host, port, database } を返す。決められない時は理由を書いて例外を投げる。
export function resolveDbTarget(env = process.env, { prefix } = {}) {
  const backend = String(env.APP_DATA_BACKEND ?? "").trim();
  if (!backend) throw new Error(`APP_DATA_BACKEND が指定されていません。${BACKENDS.join(" か ")} を明示してください（どちらかへ黙って切り替えません）。`);
  if (!BACKENDS.includes(backend)) throw new Error(`APP_DATA_BACKEND の値が不明です: ${backend}。${BACKENDS.join(" か ")} を指定してください。`);
  if (backend === "lakebase") {
    // Lakebase の経路では local の変数を見ない。接続は AppKit の lakebase() plugin に任せる。
    return { backend, route: "appkit-lakebase", connectionString: null, host: null, port: null, database: null };
  }
  const mixed = LAKEBASE_VARIABLES.filter((name) => present(env[name]));
  if (mixed.length) throw new Error(`local-persistent なのに Lakebase の変数が設定されています: ${mixed.join(", ")}。ローカルの試験では外してください（混ざったまま接続しません）。`);
  const raw = String(env.LOCAL_DATABASE_URL ?? "").trim();
  if (!raw) throw new Error("LOCAL_DATABASE_URL が指定されていません。例: postgres://postgres@127.0.0.1:55432/test_app");
  let url;
  try { url = new URL(raw); } catch { throw new Error("LOCAL_DATABASE_URL を URL として読めません（postgres://USER@127.0.0.1:PORT/test_NAME の形）。"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error(`LOCAL_DATABASE_URL は postgres:// か postgresql:// で始めてください: ${url.protocol}`);
  for (const name of url.searchParams.keys()) {
    if (OVERRIDING_PARAMETERS.has(name.toLowerCase())) throw new Error(`LOCAL_DATABASE_URL の問い合わせで接続先を変えられません: ${name}`);
  }
  const host = url.hostname.toLowerCase();
  if (!LOOPBACK.has(host)) throw new Error(`LOCAL_DATABASE_URL の host は loopback（localhost・127.0.0.1・::1）に限ります: ${url.hostname}`);
  const port = url.port ? Number(url.port) : 5432;
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  const required = prefix ?? (present(env.LOCAL_DB_TEST_PREFIX) ? String(env.LOCAL_DB_TEST_PREFIX).trim() : DEFAULT_TEST_PREFIX);
  if (!database || database.includes("/")) throw new Error("LOCAL_DATABASE_URL に DB 名がありません（末尾の /test_NAME）。");
  if (!database.startsWith(required)) throw new Error(`試験用の DB 名は ${required} で始めてください: ${database}（閲覧用・開発用の DB と分けるため）。`);
  if (present(env.APP_PREVIEW_DB_PORT) && Number(env.APP_PREVIEW_DB_PORT) === port) {
    throw new Error(`LOCAL_DATABASE_URL の port ${port} が閲覧用の DB の port（APP_PREVIEW_DB_PORT）と同じです。試験用の DB は別の port で起動してください。`);
  }
  return { backend, route: "local-postgres", connectionString: url.toString(), host, port, database };
}

// pg の Pool を作る（local-persistent の時だけ）。pg は案件が入れる（npm i pg）。Lakebase の経路では AppKit の pool を使う。
export async function createLocalPool(env = process.env, options = {}) {
  const target = resolveDbTarget(env, options);
  if (target.backend !== "local-persistent") throw new Error("createLocalPool は local-persistent の時だけ使います。Lakebase の経路では AppKit の lakebase() plugin の pool を使ってください。");
  const pg = await loadPg();
  return new pg.Pool({ connectionString: target.connectionString, max: options.max ?? 5 });
}

// pg を探す順: この雛形から見える node_modules（案件の根で npm i -D pg）→ 今のフォルダー（アプリのフォルダーで実行した時）。
export async function loadPg({ cwd = process.cwd() } = {}) {
  let first;
  try {
    const module = await import("pg");
    return module.default ?? module;
  } catch (error) { first = error; }
  try {
    const resolved = createRequire(join(cwd, "package.json")).resolve("pg");
    const module = await import(pathToFileURL(resolved).href);
    return module.default ?? module;
  } catch {
    throw new Error(`pg パッケージが見つかりません。案件の根かアプリのフォルダーで npm i pg を実行してから、そのフォルダーで実行してください（${first.code ?? first.message}）。`);
  }
}
