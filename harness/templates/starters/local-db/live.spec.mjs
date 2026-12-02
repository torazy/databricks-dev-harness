// 実データ e2e の 1 件: アプリの API で書き込み、アプリとは別の接続で試験用の DB から読み戻す（scaffold --kind local-db の雛形）。
// playwright.live.config.mjs から起動する。@playwright/test と pg は案件が入れる。
// 案件に合わせて直す所: WRITE_PATH・送る本文・READBACK_SQL（承認済みの API と表の名前に置き換える）。画面から書き込める時は画面の操作で書く。
import { randomUUID } from "node:crypto";
import process from "node:process";
import { expect, test } from "@playwright/test";
import { loadPg, resolveDbTarget } from "./db-target.mjs";

const WRITE_PATH = "/api/items";
const READBACK_SQL = "SELECT name FROM items WHERE name = $1";

test("書き込んだ 1 件を、アプリとは別の接続で試験用の DB から読み戻せる", async ({ request }) => {
  const target = resolveDbTarget({ ...process.env, APP_DATA_BACKEND: "local-persistent" });
  const marker = `live-e2e-${randomUUID()}`;
  const response = await request.post(WRITE_PATH, { data: { name: marker } });
  expect(response.ok(), `書き込みに失敗: ${response.status()} ${await response.text()}`).toBeTruthy();
  const pg = await loadPg();
  const client = new pg.Client({ connectionString: target.connectionString });
  await client.connect();
  try {
    const result = await client.query(READBACK_SQL, [marker]);
    expect(result.rows.map((row) => row.name)).toEqual([marker]);
  } finally {
    await client.end();
  }
});
