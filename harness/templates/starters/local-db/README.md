# ローカルの実データ経路（scaffold --kind local-db の雛形）

Lakebase を使うアプリの統合の試験を、ローカルの永続 DB（PostgreSQL）で回すための雛形です。配備物ではなく、Databricks へは接続しません。fixture へ黙って退避しないこと、試験用の DB・port を閲覧用と分けることを、コードで止めます。

| ファイル | 役割 |
|---|---|
| `db-target.mjs` | `resolveDbTarget(env)`。`APP_DATA_BACKEND`（`local-persistent` か `lakebase`）の明示が必須。local では `LOCAL_DATABASE_URL` を読み、host を loopback に限り、DB 名に `test_`（`LOCAL_DB_TEST_PREFIX` で変更）を求め、`APP_PREVIEW_DB_PORT` と同じ port と、`PGHOST`・`LAKEBASE_ENDPOINT` などの Lakebase の変数の混在を拒否する |
| `pg-cluster.mjs` | `diagnose`（読み取りだけ）・`start`（専用の data dir に `initdb` して `pg_ctl -D DIR -o "-p PORT" start`、試験用の DB を `createdb`）・`stop`（`pg_ctl -D DIR stop`）。`--dry-run` で実行するコマンドを JSON で出す |
| `seed.mjs` | `migrations/*.sql`（名前の順に 1 回だけ）と `seed.sql`（合成データ。毎回入れる）を入れる。接続先は `resolveDbTarget` の結果だけ |
| `playwright.live.config.mjs` | 実データ e2e の設定。試験用の port（`LIVE_E2E_PORT`、既定 4310）でアプリを起動し、`APP_DATA_BACKEND=local-persistent` と試験用の `LOCAL_DATABASE_URL` を渡す。結果は `test-results/live-e2e/` |
| `live.spec.mjs` | 書き込み → アプリとは別の接続で読み戻す、を 1 件 |

## 使い方

案件の根で実行します。`NAME` は scaffold の `--name`、`apps/sales` は対象のアプリに置き換えます。

```text
npm i -D pg @playwright/test
node tests/local-db/NAME/pg-cluster.mjs diagnose --port 55432
node tests/local-db/NAME/pg-cluster.mjs start --port 55432 --database test_sales --dry-run
node tests/local-db/NAME/pg-cluster.mjs start --port 55432 --database test_sales
```

`migrations/0001_init.sql` と `seed.sql` をこのフォルダーに書いてから（合成データだけ。本番の行を写さない）、試験用の DB を明示して入れます。

```text
APP_DATA_BACKEND=local-persistent LOCAL_DATABASE_URL=postgres://postgres@127.0.0.1:55432/test_sales node tests/local-db/NAME/seed.mjs --dry-run
APP_DATA_BACKEND=local-persistent LOCAL_DATABASE_URL=postgres://postgres@127.0.0.1:55432/test_sales node tests/local-db/NAME/seed.mjs
LIVE_E2E_APP_DIR=apps/sales LOCAL_DATABASE_URL=postgres://postgres@127.0.0.1:55432/test_sales npx playwright test -c tests/local-db/NAME/playwright.live.config.mjs
node tests/local-db/NAME/pg-cluster.mjs stop
```

`start` は `initdb --auth=trust` で作るので、その PC の loopback からは誰でも password 無しに superuser で接続できます。試験用の PC だけで使い、共有のサーバーや本番の行を置く場所では使いません。

data dir の既定は `.harness/runtime/local-db/NAME/data`（Git 管理外）。`stop` はこの雛形が作った data dir（目印 `harness-local-db.json` がある所）だけを止め、プロセスを kill しません。port がふさがっている時は、動いているものを止めずに別の port を選びます。DB を消すコマンドはありません。作り直す時は、何を消すかを利用者に確かめてから人が消します。

## package.json の scripts（案件が足す）

scaffold は既存のファイルを上書きしないので、`package.json` は自動で書き換えません。必要なら案件の根の `package.json` に足します。

```json
{
  "scripts": {
    "db:local:diagnose": "node tests/local-db/NAME/pg-cluster.mjs diagnose --port 55432",
    "db:local:start": "node tests/local-db/NAME/pg-cluster.mjs start --port 55432 --database test_sales",
    "db:local:seed": "node tests/local-db/NAME/seed.mjs",
    "db:local:stop": "node tests/local-db/NAME/pg-cluster.mjs stop",
    "test:live": "playwright test -c tests/local-db/NAME/playwright.live.config.mjs"
  }
}
```

## AppKit の接続層での切替

AppKit の `lakebase()` plugin は、配備時に入る `PGHOST` などから接続を作ります。ローカルの PostgreSQL へ切り替える層は、plugin の外（repository の手前）に置きます。plugin を通さず、local では `pg` の Pool を直接使います。

```ts
import { resolveDbTarget, createLocalPool } from "../../tests/local-db/NAME/db-target.mjs";

const target = resolveDbTarget(process.env);
const pool = target.backend === "local-persistent"
  ? await createLocalPool(process.env)
  : appkit.lakebase.pool; // 配備時は plugin の pool（pg.Pool）
```

配備先（`app.yaml` の `env`）では `APP_DATA_BACKEND=lakebase` を設定します。無いと `resolveDbTarget` が例外で止まります（どちらかへ黙って切り替えないため）。

`db-target.mjs` はアプリのフォルダーへ写して使ってもかまいません（写した後は案件の持ち物）。repository は `pool.query` だけに依存させ、local と Lakebase で同じスキーマ・同じ SQL を使います。接続に失敗した時に fixture へ切り替えません。

## まだ確かめていないこと

- AppKit・Lakebase の版への適合（`appkit.lakebase.pool` の名前と形、`npm run dev` が `PORT`・`DATABRICKS_APP_PORT` のどちらで port を受けるか）。
- 実際の PostgreSQL での start → seed → 実データ e2e → stop（ハーネスの試験は `initdb`・`pg_ctl` がある時だけ回し、無ければ理由付きで飛ばす）。PostgreSQL の導入と実機の確認は人の番です。
- Playwright の設定の最上位の `await`（`export default await liveConfig()`）を、案件の Playwright の版が読めるか。
- `lakebase()` plugin がパスワード認証のローカル PostgreSQL を受けるか（この雛形は plugin を通さない形を案内する）。
- Lakebase の認証（OAuth）・権限・RLS・Databricks 固有の動きは、dev 環境（`databricks-dev`）で別に確かめる。local の成功を dev の結果へ写さない。
