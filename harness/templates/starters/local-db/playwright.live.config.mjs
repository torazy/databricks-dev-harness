// 実データ e2e の Playwright の設定（scaffold --kind local-db の雛形）。@playwright/test は案件が入れる（npm i -D @playwright/test）。
//   LIVE_E2E_APP_DIR=apps/NAME LOCAL_DATABASE_URL=postgres://postgres@127.0.0.1:55432/test_NAME npx playwright test -c tests/local-db/NAME/playwright.live.config.mjs
// 試験用のアプリは、利用者が確認中のもの（閲覧用）とは別の port で起動し、試験用の DB だけへつなぐ。既に動いているサーバーを使い回さない。
// 結果の出力先は test-results/live-e2e/（HARNESS_EVIDENCE_DIR がある時は work/evidence/ の下。tools/lib/test-output.mjs の testOutputDir と同じ規則）。
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveDbTarget } from "./db-target.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TEST_PORT = 4310;
export const DEFAULT_PREVIEW_PORT = 8000;

// 案件の根。既定は tests/local-db/<name>/ の 3 つ上。違う時は HARNESS_PROJECT_ROOT で指定する。
export function projectRoot(env = process.env) {
  return resolve(env.HARNESS_PROJECT_ROOT || join(here, "..", "..", ".."));
}

function port(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1024 || number > 65535) throw new Error(`${label} は 1024〜65535 の整数で指定してください: ${value}`);
  return number;
}

export async function liveConfig(env = process.env) {
  if (env.APP_DATA_BACKEND && env.APP_DATA_BACKEND !== "local-persistent") throw new Error(`実データ e2e はローカルの試験用 DB で回します。APP_DATA_BACKEND=${env.APP_DATA_BACKEND} では起動しません。`);
  const testPort = port(env.LIVE_E2E_PORT || DEFAULT_TEST_PORT, "LIVE_E2E_PORT");
  const previewPort = port(env.APP_PREVIEW_PORT || DEFAULT_PREVIEW_PORT, "APP_PREVIEW_PORT");
  if (testPort === previewPort) throw new Error(`試験用の port ${testPort} が閲覧用の port（APP_PREVIEW_PORT）と同じです。別の port を LIVE_E2E_PORT で指定してください。`);
  // 試験用の DB の規則（loopback・test_ の接頭辞・閲覧用の DB と別の port・Lakebase の変数が無いこと）は db-target が確かめる。
  const target = resolveDbTarget({ ...env, APP_DATA_BACKEND: "local-persistent" });
  if (!env.LIVE_E2E_APP_DIR) throw new Error("LIVE_E2E_APP_DIR（案件の根からのアプリのフォルダー。例: apps/sales）を指定してください。");
  const root = projectRoot(env);
  const { testOutputDir } = await import(pathToFileURL(join(root, "tools", "lib", "test-output.mjs")).href);
  const outputDir = testOutputDir("live-e2e", { root, env });
  const baseURL = `http://127.0.0.1:${testPort}`;
  return {
    testDir: here,
    testMatch: /live\.spec\.mjs$/,
    outputDir,
    fullyParallel: false,
    workers: 1,
    reporter: [["list"]],
    use: { baseURL, trace: "retain-on-failure" },
    webServer: {
      command: env.LIVE_E2E_WEB_COMMAND || "npm run dev",
      cwd: resolve(root, env.LIVE_E2E_APP_DIR),
      url: baseURL,
      reuseExistingServer: false,
      timeout: 120000,
      env: {
        APP_DATA_BACKEND: "local-persistent",
        LOCAL_DATABASE_URL: target.connectionString,
        PORT: String(testPort),
        DATABRICKS_APP_PORT: String(testPort),
      },
    },
  };
}

export default await liveConfig();
