# 基盤の決め事による環境判定

最終確認: 2026-11-08
次の見直し: 2026-12-08

本番か開発かを、配備先の名前（`dev`・`prod`）で決めません。基盤（Databricksのアカウントや組織）ごとに「環境の一覧・役割・見分け方・規則」を決め事として案件に置き、hookはそれに従って配備・実行を判断します。

## 用語

- 基盤の決め事: 案件のルートの `platform.config.json`。環境の一覧（`environments`）、`databricks.yml` の配備先と環境の対応（`targets`）、利用者の判断の記録（`approval`）を持つ。形式は `harness/schemas/platform.schema.json`。
- 環境: 役割（`development`・`test`・`production`）、見分け方（`match`）、規則（`rules`）を持つ。
- 見分け方: ワークスペースのURL（`workspaceHost`）かID（`workspaceId`）は必ず。同じワークスペースを別の環境と共有する時はカタログ（`catalog`。`*` の型も可）も必ず。誰の権限で動くか（`runAs`: `user` か `service-principal:名前`）と Bundle の `mode` は任意。
- 規則: AIが配備してよいか（`agentMayDeploy`）、ジョブやアプリを実行してよいか（`agentMayRun`）、配備するのは誰か（`deployBy`: `agent` か `human`）、人が配備する経路（`route`）、AIがクラスターを起動してよいか（`agentMayStartCluster`。任意で、書かなければ `false`）。
- 配備前の確認: `node tools/harness.mjs platform check`。読み取りだけで、配備先の実体が決め事の環境に合うかを確かめ、合格の記録を残す。
- 指紋: 配備先・プロファイル・変数・`databricks.yml`（`include:` のファイルを含む）・決め事の内容から作る値。どれかが変わると確認は無効になる。

## 決め事が無い案件

配備先の名前で判定します。AIが配備・実行（`bundle deploy`・`bundle sync`・`bundle run`・`apps deploy`）できるのは、次をすべて満たす時だけです。`prod`・`stg` などは止まります。

- 配備先が `dev` の1つだけ（`-t dev`）。
- プロファイルを明示している（どのワークスペースへ配備するかを、端末の既定に任せず、コマンドで示す）。明示と数えるのは、コマンドの `--profile 名前`・`-p 名前` と、コマンドの前に置いた `DATABRICKS_CONFIG_PROFILE=名前` です。空の値、変数・置換を参照する値（`$X`・`${X}`・`$env:X`・`$(…)`・バッククォート・`%X%`）、`--` より後ろの `--profile`、端末に残った環境変数・`~/.databrickscfg` の `DEFAULT` は数えません（どのワークスペースを指すかを hook が確かめられないため。決め事がある案件でも同じです）。例: `databricks bundle deploy -t dev --profile 開発用`。
- 本番らしいプロファイル・変数、接続先の差し替え（`DATABRICKS_HOST` など）が無い。`apps deploy` は Bundle の形（アプリ名・`--source-code-path`・`--json` を書かない）。

配備の直前には、同じ配備先・プロファイルで `databricks bundle validate --strict -t dev --profile 開発用` を実行します（`release-work` の手順 3）。hook はこの順序を強制しません（決め事が無い案件には照合の相手が無いため、手順で求めます）。包んだ形（`bash -c "…"` など）も、`--profile` の明示が無ければ止まります。

会話の開始時と配備に関わる依頼の案内に「基盤の決め事: 未設定」と出ます。名前ではなく環境の役割で判定したい時や、決め事を作るまで配備を止める運用にしたい時は、案件で決め事を作ります（下の「設定の仕方」）。`tools/lib/platform.mjs` の `LEGACY_WITHOUT_RULES` は表示用の値で、判定には使いません（値を変えても配備は止まりません）。

## ファイルの例

```json
{
  "schemaVersion": 1,
  "platform": { "id": "acme-databricks", "version": "2026-10" },
  "environments": [
    { "id": "dev", "role": "development",
      "match": { "workspaceHost": "https://dev.cloud.databricks.com", "runAs": "user" },
      "rules": { "agentMayDeploy": true, "agentMayRun": true, "deployBy": "agent" } },
    { "id": "prod", "role": "production",
      "match": { "workspaceHost": "https://prod.cloud.databricks.com", "catalog": "prod_*", "runAs": "service-principal:sp-release" },
      "rules": { "agentMayDeploy": false, "agentMayRun": false, "deployBy": "human", "route": "GitHub Actions の release 環境（承認者2名）" } }
  ],
  "targets": { "dev": "dev", "stg": "dev", "prod": "prod" },
  "approval": { "actor": "利用者名", "decidedAt": "2026-10-04T09:00:00Z", "evidence": "work/evidence/platform/2026-10-04-decision.md",
    "provenance": "human-decision-record; actor is not authenticated by this local command" }
}
```

この例では、配備先 `stg` は環境 `dev` に対応するため、名前が `stg` でもAIが配備できます。逆に、名前が `dev` でも対応する環境の役割が本番なら止まります。

## 変えられない規則（床）

- 本番の役割では `agentMayDeploy`・`agentMayRun`・`agentMayStartCluster` を `true` にできず、`deployBy` は `human`、`route` が要ります。そう書いた決め事は「読めない」扱いで、配備・実行・クラスターの起動はすべて止まります。
- 決め事に無い配備先、読めない決め事、実体がどの環境にも当てはまらない・複数に当てはまる時は、本番として扱います。
- これまでの拒否は決め事で解除しません: 本番らしいプロファイルや変数（`prod`・`production`・`prd`・`live`・`stg`・`staging`）、接続先の差し替え（`DATABRICKS_HOST` など）、重ねた配備先、Bundle以外のAppsの配備、`bundle destroy`、削除・権限・停止の操作、`--full-refresh`、配備の確認を飛ばす旗（`--auto-approve`・`--force`・`--force-lock`）。
- 決め事がある案件では、配備・実行のコマンドにプロファイルを明示し（`--profile 名前`。空の値は明示と数えません）、`databricks` を直接1行で書きます。`npx dotenv -- …` や `pwsh -Command …`、package.json のスクリプト（`npm run deploy:dev` など）で包むと止まります。
- `platform.config.json` はAIが直接編集できません（`platform init|update|import` だけ）。自律ループ（`loop run --execute`）の中では `platform init|update|import` も止まります。
- 配備・実行のコマンドは、`databricks` を含むすべての道具の呼び出しで判定します（道具の名前がシェルらしくなくても同じ）。引用符や旗の位置、行の継続を変えても決め事の読込みは逃れられません。一方、`grep`・`git commit`・`echo` の文言やハーネスの記録コマンドの説明に配備の語があっても止めません。

## hookが止めるもの（0.12.0 で追加）

無人の実行（駆動役）でも最後の止め所になるよう、次の3つを止めます。

1. Gitのhookの迂回: `git commit`・`push`・`merge`・`pull`・`am`・`rebase` の `--no-verify`（略記 `--no-veri` 以上を含む）、`git commit -n`・`git am -n`（まとめ書きの `-anm` も）、`core.hooksPath` の差し替え（`git -c core.hooksPath=…`、`--config-env=core.hooksPath=…`、環境変数 `GIT_CONFIG_PARAMETERS`・`GIT_CONFIG_KEY_n`、`git config core.hooksPath …`・`--unset core.hooksPath`）。`git push -n`（dry-run）・`git merge -n`・`git rebase -n`、`-m` の文言の中の `--no-verify`、`git config --get core.hooksPath`・値を書かない `git config core.hooksPath`（読み取り）は止めません。検査が失敗したら原因を直して実行し直します。
2. クラスターの起動: `databricks clusters start|create|edit|restart|resize` と、同じ REST（`databricks api post /api/2.x/clusters/…`、`curl`・`Invoke-RestMethod`）。費用と数分の起動の待ちがあるため、サーバーレスを使うか利用者に確かめます。通すのは、決め事が読めて、本番でない環境の1つ以上に `agentMayStartCluster: true` があり、コマンドに本番らしくないプロファイルを明示し（`--profile 名前`、またはコマンドに書いた `DATABRICKS_CONFIG_PROFILE=名前`）、接続先の差し替え（`DATABRICKS_HOST` など）が無い時だけです。`curl`・`Invoke-RestMethod` で直接呼ぶ形は常に止めます。REST のパスは書き方（先頭の `/` の有無、`//`、大文字小文字、末尾の `/`、クエリ、`..`）をそろえてから判定し、起動を許した場合も、パスに権限・削除・停止などが含まれれば止めます。`jobs run-now`・`warehouses start` など、暗黙に計算資源を起こすほかのコマンドは対象外です。
3. 配備スクリプト: `npm run|run-script X`、npm の `start|test|stop|restart`、`pnpm [run] X`、`yarn [run] X`、`bun [run] X`（`run` を省いた形は、X が組込みのコマンドでなく scripts にある時。`pnpm deploy`・`bun test`・`bun build` などの組込みは展開しません。pnpm の `start`・`test`・`stop`・`restart` は展開します。npm の `it`・`install-test`・`cit`・`install-ci-test` と pnpm の `it`・`install-test` は `test` を展開します）は、作業フォルダー（`--prefix`・`-C`/`--dir`・`--cwd`。`=` 付きも読みます。スクリプト名の前の旗はその場所だけで判定します。スクリプト名の後ろの旗は、道具によって扱いが違う（npm は場所として読み、pnpm・bun・yarn はスクリプトへ渡す）ので、旗の先と旗の無い場所の両方で判定し、どちらかで止まれば止めます。先行する `cd` も反映）の `package.json` の scripts を展開し（`preX`・`postX`、入れ子の `npm run` は3段まで）、中の `databricks` のコマンドに直接書いた時と同じ規則を当てます。中の `git` のコマンドには hook の迂回の規則だけを当てます（`"nv": "git commit --no-verify -m x"` は止め、`"clean": "git clean -fdx"` は止めません）。`--` の後ろの引数とコマンドの前に書いた環境変数は中身に引き継ぎます。決め事が無い案件では中身の配備先の名前で判定し（`-t dev --profile 開発用` なら通る）、決め事がある案件では包んだ配備として止まります（`databricks` を直接書く）。`package.json` が無い・その名前のスクリプトが無い時は判定しません。`package.json` が JSON として読めない時、スクリプトが循環する・深すぎる時は止めます。中身の `databricks`・`git` 以外のコマンド（`"prebuild": "rimraf dist"` など）は判定しません。

### クラスターの起動を許す例

```json
{ "id": "dev", "role": "development",
  "match": { "workspaceHost": "https://dev.cloud.databricks.com" },
  "rules": { "agentMayDeploy": true, "agentMayRun": true, "deployBy": "agent", "agentMayStartCluster": true } }
```

この決め事で `databricks clusters start 0123-abc --profile DEV` は通り、`--profile` が無い・`--profile PROD`・`DATABRICKS_HOST=… databricks clusters start …` は止まります。`platform init|update|import` は環境をそのまま写すので、この値は残ります。会話の開始時の案内に「AIがクラスターを起動できる環境」が出ます。

### 互換の変化（この3つを含む版に更新した案件。リリースノートでも告知する）

- 既存の案件でも、開発のクラスターの起動が新しく止まります。決め事が無い案件（ハーネス本体を含む）、決め事に `agentMayStartCluster` の欄が無い・`false` の案件は、利用者が決め事に `true` を書くまで止まります。これまでは本番らしいプロファイルの時だけ止めていました。決め事が無い時の配備先の名前による判定（上の「決め事が無い案件」）は配備・実行だけに当て、クラスターの起動には使いません。
- 決め事がある案件では、`npm run deploy:dev` のように配備をスクリプトに包むと止まります（これまでは配備前の確認を通らずに抜けていました）。
- `git commit --no-verify` などは理由に関係なく止まります。

## 設定の仕方

会話で決める時、AIは次を聞き、一覧にして見せます。(1) 環境はいくつあり、どう分けているか（ワークスペース／カタログ／両方）。(2) それぞれのワークスペースのURLとカタログの付け方。(3) 配備したジョブやアプリは誰の権限で動かすか。(4) どれが本番で、誰がどの経路で配備するか。(5) AIが配備・実行してよい役割はどれか（既定は無し）。(6) `databricks.yml` の配備先と環境の対応。利用者が承認したら、答えをJSONにして次を実行します。

```text
node tools/harness.mjs platform init --file work/evidence/platform/answers.json --actor 利用者名 --evidence "work/evidence/platform/2026-10-04-decision.md"
node tools/harness.mjs platform show
node tools/harness.mjs platform update --file 変更.json --actor 利用者名 --evidence 判断の記録
node tools/harness.mjs platform import --source shared/platform.json --sha256 共有元が示した指紋 --actor 利用者名 --evidence 判断の記録 [--targets '{"stg":"dev"}']
```

`--file` のJSONは `platform`・`environments`・`targets` を持ちます（`approval` はコマンドが付けます）。基盤の共有の決め事を写す時は `import` を使い、`--sha256` は共有元（利用者の判断の記録）から渡します。AIが自分で計算した値を渡してはいけません。作成・変更のたびに `work/evidence/platform/<時刻>-platform-<init|update|import>.json` が残り、以前の配備前の確認は無効になります。

`approval.actor` は本人確認をしていない記録です。誰が決めたかの証明は、会話の記録や承認の仕組み（PR・チケット）で別に残します。

## 配備の流れ（決め事がある案件）

1. AIが配備前の確認を実行します（読み取りだけ）。

   ```text
   node tools/harness.mjs platform check --target dev --profile DEV [--var 名前=値 ...] [--bundle apps/x]
   ```

   入れ子の Bundle（案件のルートの下の `apps/x/databricks.yml` など）を配備する時は、`--bundle apps/x` を付けてその Bundle を確かめます。`databricks` の呼び出し（`bundle validate` を含む）をその場所で行い、指紋にその Bundle の `databricks.yml`（`include:` のファイルを含む）と場所を入れ、記録に `bundle` を残します。`--bundle` は案件の中の既存のフォルダーで `databricks.yml` を持つものだけを受け付けます（案件の外・絶対パス・存在しない場所・ファイル・`databricks.yml` の無い場所は確認を始めず、記録も書きません）。省略した時はルートの Bundle で、記録に `bundle` は入りません。

   内容: `databricks bundle validate -t … --profile … -o json`（解決されたワークスペース・配備フォルダー・mode・カタログ・実行主体）、`auth profiles` と `auth describe`（プロファイルの接続先と認証先の一致）、`current-user me`（今の利用者。取れなければ不合格）、`api get /api/2.1/unity-catalog/current-metastore-assignment`（ワークスペースID）、本番の役割でカタログを決めている環境ごとに `grants get-effective catalog <カタログ> --principal <利用者>` と `catalogs get <カタログ>`（本番カタログに書込み系の権限を持たず、所有者でもないこと。型は `catalogs list` で列挙）。実体が配備先に対応する環境と一致すれば合格です。`--var` に秘密らしい値（トークン・パスワード）があると確認を始めません（秘密は Databricks の secret で渡します）。
2. 合格すると `.harness/runtime/platform/<指紋>.json`（判定用、60分有効）と `work/evidence/deployments/<時刻>-<配備先>-check.json`（証拠）ができます。不合格は証拠だけが残り、終了コードが1になります。
3. AIが配備・実行のコマンドを直接1行で書きます（`databricks bundle deploy -t dev --profile DEV`、`databricks bundle run … -t dev --profile DEV`、`databricks apps deploy -t dev --profile DEV`）。hookが指紋を照合し、通す時に `work/evidence/deployments/<時刻>-<配備先>.json`（許可の記録）を書きます。この記録は「hookが通した」ことで、配備の結果ではありません。結果は release-work の手順 7 のとおり、同じ場所の `work/evidence/deployments/<時刻>-<配備先>-outcome.md`（許可の記録と同じ時刻・配備先）に別に記録します。
4. 60分を超えた、`databricks.yml`（`include:` のファイルを含む）・変数・決め事が変わった、記録に `executableOverride: false` と `result: "pass"` が無い、のどれかなら確認をやり直します。

| 状況 | 判定 |
|---|---|
| 配備先が決め事に無い | 止める（本番扱い） |
| 対応する環境の役割が本番、または `agentMayDeploy`／`agentMayRun` が `false` | 止める（人が `route` で行う） |
| プロファイル未指定、包んだコマンド | 止める |
| 本番らしいプロファイル・変数、接続先の差し替え、重ねた配備先 | 止める（従来どおり） |
| 配備前の確認が無い・古い・指紋違い | 止める（`platform check` の案内。入れ子の Bundle は `--bundle 場所` 付きの案内） |
| 配備を起こす場所から Bundle を決められない（行き先の分からない `cd`、`env -C` などの前置きの旗、`DATABRICKS_BUNDLE_ROOT` の差し替え、別名の Bundle のファイルなど） | 止める |
| 確認済みで指紋が一致 | 通し、許可の記録を書く |

## 本番カタログの権限の確認の読み方

| `grants get-effective` の結果 | 扱い |
|---|---|
| 書込み系の権限（MODIFY・CREATE TABLE・CREATE SCHEMA・WRITE VOLUME・ALL PRIVILEGES・MANAGE・OWNER）がある | 不合格。開発の権限で本番に書けない状態にする（権限の変更は人が行う） |
| 読めない（権限無し・無い・別のメタストア） | 書けないとみなして合格（`cannot-read-treated-as-no-write`） |
| 通信・認証・不明なエラー | 不合格 |
| 今の利用者がカタログの所有者（`catalogs get` の `owner` が本人、本人が直接属するグループ、またはワークスペース管理者のグループ `_workspace_admins_…` で本人が `admins` に属する） | 不合格（`OWNER`。所有者は権限の一覧に出ないため別に見る） |
| カタログが `prod_*` などの型 | `catalogs list` で当たるカタログを列挙し、1つずつ確かめる。当たるものが無ければ `no-matching-catalog` で合格。25個を超えると不合格（決め事を具体名にする）。一覧が取れなければ不合格 |

## 限界

- 決め事は案件ごとのファイルで、基盤で共有する仕組み（配布・更新）はまだありません。共有の決め事は `import` で写し、指紋で照合します。
- 配備前の確認は読み取りだけで、ネットワークに届かない時は不合格です。ハーネスの外の関門（GitHubのEnvironment保護、本番用のサービスプリンシパルの権限）は決め事に書く対象で、ハーネスが代わりに作りはしません。
- hookはAIの道具の呼び出しだけを見ます。利用者が自分の端末で実行する操作、`node` から直接行う通信は止めません。
- `databricks.yml` の `include:` は、`include:` の下の `- パターン` の行だけを読みます（アンカーや複数文書は未対応）。
- 実行ファイルの差し替え（`--databricks-command`・`HARNESS_DATABRICKS_COMMAND`）は配備前の確認では受け付けません。
- 判定用の記録（`.harness/runtime/platform/`）は、道具の編集・リダイレクト・`node -e` では書けませんが、スクリプトのファイルを実行して書くことまでは止めません。記録を偽造しても、本番を守るのは Databricks の権限（開発の資格情報に本番の権限を持たせない）と決め事の `route` です。
- `npm run deploy` などの package.json のスクリプトは中身を展開して判定しますが（上の「hookが止めるもの」）、`make deploy`・`just`・`task`・`node scripts/*.mjs` の中身、SDK の中の配備、ワークスペースで選んだ子パッケージ（npm の `-w`・`--workspaces`、pnpm の `--filter`・`-r`、`yarn workspace`）の先、`npm install` が暗黙に走らせる `postinstall`・`prepare`、行き先の分からない `cd`（変数を使うなど）の後のスクリプトは判定しません。配備は `databricks` を直接書く手順にします。
- クラスターの起動の許可は、プロファイルの名前が本番らしくないかだけを見ます。hookは `.databrickscfg` を読まないため、本番らしい名前でないプロファイルが本番のワークスペースを指していれば通ります。本番を守るのは Databricks の権限（開発の資格情報に本番の権限を持たせない）です。
- Gitのhookの迂回は、alias（`git config alias.c "commit --no-verify"` の後の `git c`）、`HUSKY=0`・`SKIP=…` などの道具ごとの環境変数は判定しません。
- `--var` の秘密の検出は、トークンらしい値（`dapi…` など）と `token`・`password`・`client_secret` などの名前に限ります。`api_key=…` のような名前は検出しないため、秘密は変数で渡さず Databricks の secret を使います。
- 所有者の判定は、`current-user me` に出る直接の所属グループと、ワークスペース管理者のグループに限ります。入れ子のグループやアカウントのグループを通じた間接の所有・権限は判定できません（その場合は「書けない」と出ることがあります）。本番のカタログは、開発の利用者が属さない専用のグループかサービスプリンシパルが所有する形にします。
- 環境変数で渡した変数（`BUNDLE_VAR_名前=値 databricks …`）は `--var 名前=値` と同じ扱いで、`platform check --var 名前=値` の確認と同じ指紋になります。
- 同じワークスペースをカタログで分ける基盤では、Bundle にカタログの指定（`catalog:` の項目や `catalog` を含む変数）が無いと、実体がどの環境にも当たらず不合格になります（安全側）。
- 複数の Bundle を持つ案件では、hook は配備を起こす場所（`cd` の行き先、無ければ作業フォルダー）から案件のルートまで上へたどり、最初に `databricks.yml` があるフォルダーをその配備の Bundle とします（ルートの外へは出ません）。入れ子の Bundle（`apps/x/databricks.yml` など）の配備は、`platform check --bundle apps/x` の確認とその Bundle の指紋で照合し、ルートの確認では通しません。Bundle として読むのは `databricks.yml` の名前だけです。
- 次の配備は、Bundle を決められないので止めます（決め事のある案件）: 行き先の分からない `cd`（変数・ホーム・`-`）・`popd`・場所の候補が複数になる移動（存在を確かめられない行き先、バックグラウンドやパイプラインの段の中の `cd`）の後、作業フォルダー・根を変える前置きの旗（`env -C`・`env --chdir`・`sudo -D`・`sudo --chdir`・`sudo -R`・`sudo --chroot`・`nsenter --wd`・`unshare --wd`・`systemd-run --working-directory`・`systemd-run -p WorkingDirectory=…`・`wsl --cd`・`chroot` など。`--chd` のような長い旗の省略も含みます）、入力のどこかに `DATABRICKS_BUNDLE_ROOT`・`BUNDLE_ROOT` の語がある時（前置きの `X=値`・`env X=値`・`export`・`set -a`・PowerShell の `$env:X=`・`${env:X}=`・`[Environment]::SetEnvironmentVariable`・`New-Item Env:X`・cmd の `set` など。語がそのまま書かれていれば、説明の文言にあるだけでも止めます）、たどる途中のフォルダーに別名の Bundle のファイル（`databricks.yaml`・`bundle.yml`・`bundle.yaml`。`databricks.yml` と同じフォルダーにある時も）がある時、案件の外での配備。
- 会話の外で設定済みの環境変数（端末やエージェントの起動時に設定した `DATABRICKS_BUNDLE_ROOT`・`BUNDLE_ROOT`）は、hook がコマンドから見分けられないため判定しません。これらを設定したまま配備しないでください。前置きの旗は区切りの元の文字列を空白で分けて大まかに読み、名前が `databricks` の最後の語までを前置きとみなすため、変数に入れた旗（`env $FLAGS databricks …`）、引用符の中の空白で語が割れる形、表に無い前置きや旗は見分けられません。値を別の語に取る `sudo -R /`（`/` の後ろ）は、コマンドの分解そのものが配備を読めないため、この判定では扱えません。変数の展開・`eval`・文字列の連結で名前や移動先を組み立てた形（`X=BUNDLE; export DATABRICKS_${X}_ROOT=…`、`eval 'cd apps/x'` など）と、`source` したファイルの中身も判定しません（意図的な難読化は判定の対象外）。
