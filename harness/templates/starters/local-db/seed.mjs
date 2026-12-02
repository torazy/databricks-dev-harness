// 試験用のローカルの PostgreSQL へ migration と合成データの seed を入れる（scaffold --kind local-db の雛形）。
//   APP_DATA_BACKEND=local-persistent LOCAL_DATABASE_URL=postgres://postgres@127.0.0.1:55432/test_NAME node seed.mjs [--migrations DIR] [--seed FILE] [--dry-run]
// 接続先は resolveDbTarget の結果だけ（PGHOST などの既定の接続先に任せない）。Lakebase と本番らしい名前の DB には入れない。
// migration は名前の順に 1 回だけ入れる（harness_local_migrations に控える）。seed は毎回入れるので、ON CONFLICT DO NOTHING などで何度でも入れられる形に書く。
// pg は案件が入れる（npm i pg）。--dry-run は pg を読まず、接続もしない。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { loadPg, resolveDbTarget } from "./db-target.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// 本番・共有に見える名前（test_prod_sales、test_live など）。試験用の接頭辞があっても入れない。
const PRODUCTION_LIKE = /(?:^|[_-])(?:prod|production|prd|live|main|master|honban|shared)(?:[_-]|$)/i;

export function parseArgs(argv) {
  const options = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--dry-run") options.dryRun = true;
    else if (token === "--migrations" || token === "--seed") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${token} に値がありません。`);
      options[token.slice(2)] = value;
      index += 1;
    } else throw new Error(`知らない引数です: ${token}。使い方: node seed.mjs [--migrations DIR] [--seed FILE] [--dry-run]`);
  }
  return options;
}

// 何を入れるかを決める（読み取りだけ）。
export function planSeed(env = process.env, options = {}) {
  const target = resolveDbTarget(env);
  if (target.backend !== "local-persistent") throw new Error("seed はローカルの試験用 DB（APP_DATA_BACKEND=local-persistent）にだけ入れます。Lakebase には入れません。");
  if (PRODUCTION_LIKE.test(target.database)) throw new Error(`本番・共有らしい名前の DB には入れません: ${target.database}`);
  const migrationsDir = resolve(options.migrations ?? join(here, "migrations"));
  const seedFile = resolve(options.seed ?? join(here, "seed.sql"));
  const migrations = existsSync(migrationsDir) && statSync(migrationsDir).isDirectory()
    ? readdirSync(migrationsDir).filter((file) => file.toLowerCase().endsWith(".sql")).sort().map((file) => join(migrationsDir, file)) : [];
  const seed = existsSync(seedFile) ? seedFile : null;
  if (!migrations.length && !seed) throw new Error(`migration（${migrationsDir}/*.sql）も seed（${seedFile}）も見つかりません。`);
  return { target: { route: target.route, host: target.host, port: target.port, database: target.database }, connectionString: target.connectionString, migrations, seed };
}

export async function runSeed(env = process.env, options = {}) {
  const plan = planSeed(env, options);
  const pg = await loadPg();
  const client = new pg.Client({ connectionString: plan.connectionString });
  await client.connect();
  const applied = [];
  try {
    await client.query("CREATE TABLE IF NOT EXISTS harness_local_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query("SELECT name FROM harness_local_migrations")).rows.map((row) => row.name));
    for (const path of plan.migrations) {
      const name = path.slice(dirname(path).length + 1);
      if (done.has(name)) continue;
      await transaction(client, async () => {
        await client.query(readFileSync(path, "utf8"));
        await client.query("INSERT INTO harness_local_migrations (name) VALUES ($1)", [name]);
      });
      applied.push(name);
    }
    if (plan.seed) await transaction(client, () => client.query(readFileSync(plan.seed, "utf8")));
  } finally {
    await client.end();
  }
  return { target: plan.target, applied, seeded: plan.seed };
}

async function transaction(client, work) {
  await client.query("BEGIN");
  try { await work(); await client.query("COMMIT"); }
  catch (error) { await client.query("ROLLBACK"); throw error; }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.dryRun) {
    const { connectionString, ...plan } = planSeed(env, options);
    return { dryRun: true, ...plan };
  }
  return runSeed(env, options);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((result) => console.log(JSON.stringify(result, null, 2)), (error) => { console.error(error.message); process.exitCode = 1; });
}
