# 初回セットアップ実践ガイド

対象: Claude Code / GitHub Copilot が既に利用可能な方。エディターは固定しません。CLI・IDE等の利用hostでinstructions・Skills・Hooksの読込を確認します。接続手順の確認日: 2026-09-04。

## 0. 新しい案件は生成元と分けて作ります

ハーネスをclone/ZIP展開したフォルダーは生成元です。ハーネスのフォルダーでは開発しません。配布元の作業記録（`work/`）は生成元に含まれず案件へも渡りませんが、生成元を直接setupせず、create-projectで別の未作成フォルダーへ生成し、**生成先内のsetup**を実行します。`tools/new-project.mjs` はこの2つと案件のルートの `npm ci` を1回で行います。通常はエージェントが行います。

```text
固定配布版のclone/ZIP（生成元・変更しない）
  └─ new-project（create-project → setup → npm ci）→ 新しい案件フォルダー
       ├─ tools/harness.mjs setup（この案件内で実行）
       ├─ docs/product/（要件・設計）
       ├─ apps/（アプリは後で生成）
       └─ work/（案件自身の作業記録）
```

1案件でアプリ・データ処理・Genieを一緒に管理できます。既存案件は再生成せず[更新手順](SAFE_LOCAL_UPDATE.md)を使います。旧new-project.ps1はGitHub操作前に停止します。Templateコピー内の履歴を削除して使う方法は採りません。

## 1. 自動化される範囲

| 処理 | create-project | 生成先のsetup |
|---|---|---|
| 固定版の検査と案件ファイル生成 | エージェントが実行。Node.js 22以上が必要 | 生成後に使用 |
| 配布元の作業記録（`work/`）、秘密、Git/接続設定のコピー | しない | 初回のwork混入を検知して停止 |
| Skills同期・案件設定・Bundleひな型 | しない | 実行する。再setupは既存設定を保持 |
| OSツール導入 | しない | PowerShellの明示指定時のみ。Nodeは事前必須。shellは導入しない |
| OAuth | しない | 接続引数とauth指定がある時だけ。本人承認が必要 |
| GitHub新規repo/権限/アプリ/DB/配備 | しない | しない。各工程で別に実施 |

`new-project.mjs` は、create-project の列と、接続なしの生成先のsetup（OSツール導入・OAuthなし）を続けて行い、最後に案件のルートで `npm ci --ignore-scripts --no-audit --no-fund`（案件のルートのlockfileに従う導入）を行います。setup自体は今も `npm ci` をしません。アプリの依存は後の工程で、ここでは導入しません。

Nodeだけで要件・設計を始める経路は[新規案件の作成](NEW_PROJECT.md)を参照。実開発のツールはGit、Databricks CLI 1.6以上2未満、契約試験用Python 3.10以上です。Windowsの不足Python導入は3.12。エディターは固定せず、エージェント本体は準備済み前提です。

## 2. 対象案件のDatabricks画面から何を取り出すか

| 項目 | 説明用の例・決め方（既存設定ではない） | 指定先 |
|---|---|---|
| workspaceの接続先 | `https://your-workspace.example.invalid` は実行不能placeholder。現案件の確認済みhostへ置換 | PowerShellの`-HostUrl` / shellの`--host` |
| CLI profile名 | 例: `harness-dev`。本人が選ぶローカルの接続名 | `-Profile` / `--profile`。以後のCLIでも毎回指定 |
| workspaceフォルダー | `/Workspace/Shared/test/dev-harness` | 後述のBundle変数`team_root`。**host引数ではない** |
| 案件名 | 例: `sales-operations`。作りたい製品の名前 | `-ProjectName` / `--project-name` |
| ローカル案件フォルダー | 例: `D:\projects\sales-operations` | new-project（create-project）の`--target`。未作成の場所 |
| Catalog / Schema / warehouse ID | 現案件のENV設計と対象画面で確認する | セクション5・6。フォルダー名から推測しない |

ブラウザーのURLにある `/browse/folders/...` や `?o=...` は接続先に含めません。以下のhost/profile/folder/repo名はすべて説明用で、現在の接続先を確定した情報ではありません。既存案件ではENV設計とローカルの非秘密メタデータを読み、設定を保持します。

Databricks側では左の **Workspace → Shared → test → dev-harness** を開き、対象を右クリックして **Copy URL/path → Full path** でパスを確認します。日本語表示では同等の「URL/パスをコピー」「完全なパス」を選びます。フォルダーの存在だけで書込権限があるとは限りません。[公式: workspaceの識別情報](https://docs.databricks.com/aws/en/workspace/workspace-details)、[オブジェクトとパス](https://docs.databricks.com/aws/en/workspace/workspace-assets)。

`harness-dev`は本ガイドの**候補名**で、この手順の記載によって接続や作成は行われません。別名を使う場合は全コマンドを同じ名前に置き換えます。既存profileを使うなら、`databricks auth profiles --skip-validate`でhostを確認して本人が選び、setupの認証オプションを省略できます。唯一のprofileやDEFAULTをエージェントが勝手に選んではいけません。

## 3. 案件を生成し、その案件内で設定する

通常はエージェントが[新規生成の手順](NEW_PROJECT.md)で実行します。保存先自体は先に作らず、Node.js 22以上と検証済み配布版を用意します。次の1行を、**ハーネスを置くフォルダーのCLI**で打ちます（どのフォルダーで打ってもよい）。案件のファイルの作成、案件のフォルダーでのsetup（同梱Skills。外部に接続しない）、案件のフォルダーでの`npm ci`（案件のルートのlockfileに従う導入。アプリの依存ではない）を1回で行います。

```text
node D:/tools/databricks-dev-harness/tools/new-project.mjs --target D:/projects/sales-operations --name sales-operations
```

`D:/tools/databricks-dev-harness` はハーネスを取得して置いたフォルダー、`D:/projects/sales-operations` はまだ無い案件のフォルダー（親の `D:/projects` が無ければ作ります）、`sales-operations` は案件名（英小文字・数字・ハイフン。省くとフォルダー名）です。macOS/Linuxも同じ1行で、pathをその環境の値（例 `$HOME/tools/databricks-dev-harness`）へ置換します。成功すると、案件のフォルダーと次にすることが表示されます。案件のフォルダーが既にあれば（空でも）何も書かずに止まり、途中で失敗した時は済んだ段・止まった段・次に打つコマンドが表示されます。1つずつ打つ方法（create-project → setup → npm ci）は[新規生成の手順](NEW_PROJECT.md)の「個別に打つ方法」にあります。

作った後は**案件のフォルダーで** `npm run harness:check` を打つと、`Harness check passed.` で確かめられます。GitHubの案件repoは生成後に所有者・名前・公開範囲を決めて別途作成できます。ここではGitHub作成も認証も行いません。

Databricksを使う時点で、確認済みhost/profileに置換して生成先から実行します。

```powershell
.\scripts\setup.ps1 -ProjectName sales-operations -Profile harness-dev -HostUrl https://your-workspace.example.invalid -Authenticate -InstallPrerequisites
```

Nodeは事前必須です。-InstallPrerequisitesは不足するGit/Databricks CLI/Pythonの導入への明示同意です。既存の古い版は黙って更新しません。エージェント導入済みなら-InstallExtensionsは不要です。

macOS/Linuxでは組織指定の方法でGit/Python/Databricks CLIをそのshellへ準備した後、次を実行します。setup.shはOSツールを導入しません。

```bash
bash scripts/setup.sh --project-name sales-operations --profile harness-dev --host https://your-workspace.example.invalid --auth
```

OAuthは本人が承認します。WSLではWindows側とPATH/profileを共有できると仮定しません。旧new-project.ps1、既存workのある初回setup、未完の生成markerは副作用前に停止します。既存案件へは新規生成を実行しません。

## 4. 「setup成功」と「開発・実行準備完了」を分ける

setupで`Harness check passed.`、`ローカル設定が完了しました`を確認します。接続を指定したときだけConnectedも確認します。profile無しのオフラインsetupならConnectedは出ません。成功後の案件repoには以下があります。

| ファイル・場所 | 用途 |
|---|---|
| `product.config.json` | 案件名。setup再実行で上書きしない |
| `databricks.yml` | root Bundleのひな型。実際のJob/Appが生成済みという意味ではない |
| `.harness/local.json` | 確認済みprofile/hostの非秘密メタデータ。Git対象外 |
| `.harness/installed-release.json` | 元テンプレートの更新基準。Git対象外 |
| `.claude/skills/`・`.github/skills/` | 共通Skillsのprovider別コピー |
| `docs/product/`・`work/` | 要件・設計・作業記録の置き場。具体的な案件文書は依頼後に作る |

OAuthはCLIが管理します。通常、接続設定はユーザーホームの`.databrickscfg`、OAuth token cacheはユーザーホームの`.databricks/token-cache.json`です。ファイル内容をチャットへ貼ったり、repoへコピーしません。[公式OAuth手順](https://docs.databricks.com/aws/en/dev-tools/auth/oauth-u2m)。

**setup成功だけなら、要件・設計の開始と接続確認までです。** 次の節の変数や対象リソースが未設定なら、doctorのBundle検査が失敗しても「接続そのものが失敗」とは限りません。エラーの検査項目を分けて確認します。アプリの依存は、後のAppKit生成で作られる`apps/<app-name>/package.json`とlockfileに従ってエージェントが導入・build・testします。rootの`npm ci`で全アプリの依存が入るわけではありません。

## 5. 添付のフォルダーをどこに指定するか

### 5-1. データを使う前にCatalog / Schemaを選ぶ

Databricks左メニュー **Catalog → 使用できるcatalog → schema** を開き、データの読書き先を選びます。例として`workspace` / `sales_dev`を使いますが、**この名前が存在する・権限があるとは確認していません**。実際の名前に置き換えてください。`Shared/test/dev-harness`はコード等のworkspaceフォルダーで、catalogやschemaではありません。新規schemaが必要なら、名前・用途・作成権限を決めて人が承認してから作ります。[公式Catalog Explorer](https://docs.databricks.com/aws/en/catalog-explorer)。

### 5-2. 案件repo内のローカル変数ファイルに保存

VS Codeまたはエージェントで、案件rootから見て `.databricks/bundle/dev/variable-overrides.json` を作ります。setupはこのファイルを作りません。次のJSONのcatalog/schemaを実際の値へ、dev_suffixを他の担当者・作業と重ならない識別子へ置き換えます。

```json
{
  "catalog": "workspace",
  "schema": "sales_dev",
  "team_root": "/Workspace/Shared/test/dev-harness",
  "dev_suffix": "my-pilot-01"
}
```

このファイルはGit対象外で、tokenやパスワードは書きません。clone先や別PCでは再作成が必要です。`--var`や`BUNDLE_VAR_*`がある場合はそちらが優先されるので、古い値を別のshell設定に残さないようにします。`.env`は自動読込されません。エージェントの別shellにも値を引き継ぐため、このtarget別ファイルを使うと確実です。[公式Bundle変数](https://docs.databricks.com/aws/en/dev-tools/bundles/variables)。

### 5-3. 重要: devはそのままではSharedフォルダーを使わない

生成されたBundleの既定は次のとおりです。`team_root`は必須変数なのでdev用にも値を用意しますが、**値を設定するだけではdevの配置先は変わりません**。

| target | 既定のworkspace.root_path |
|---|---|
| dev | `/Workspace/Users/${workspace.current_user.userName}/.bundle/${bundle.name}/dev/${var.dev_suffix}` |
| test | `${var.team_root}/${bundle.name}/test` |
| prod | `${var.team_root}/${bundle.name}/prod` |

最初の個人検証は**devの既定を維持する**のが簡単です。添付のSharedフォルダーが今すぐ必須というわけではありません。test/prodには別の環境値・権限・承認が必要で、本ガイドでは使いません。

もし**devも添付のSharedフォルダー配下に配置したい**場合だけ、案件側の`databricks.yml`に既にある`targets.dev.workspace.root_path`の1行を次に変えます。他の設定は残し、`targets:`を二重に追加しないでください。

```yaml
root_path: ${var.team_root}/${bundle.name}/${bundle.target}/${var.dev_suffix}
```

上の例なら `/Workspace/Shared/test/dev-harness/sales-operations/dev/my-pilot-01` になります。Sharedの親フォルダーそのものを複数案件の共通root_pathにせず、案件・target・作業IDで分けます。権限確認後に配置先を変えるだけで、この編集やvalidateはdeployではありません。

### 5-4. 読み取りの確認を行う

案件repoのルートで実行します。`--profile harness-dev`は選択済みの名前に合わせます。これは要件整理を始めるための必須条件ではなく、データ利用・Bundle実行の準備段階の確認です。resource定義がまだない・設定が未完成ならstrict validateが止まることもあるため、指摘された設定をエージェントと整えてから再確認します。成功に見せるためにstrictを外す必要はありません。

```text
databricks workspace get-status /Workspace/Shared/test/dev-harness --profile harness-dev
databricks bundle validate --strict -t dev --profile harness-dev
npm run harness:doctor -- --profile harness-dev --json
```

get-statusは存在・参照可否の確認で、書込権限の証明ではありません。validateでは表示されたworkspace/target/pathが意図どおりか確認します。成功してもデータの実行時権限やアプリ稼働まで保証しません。**この段階ではdeploy/runしません。**

アプリを生成した後は、`apps/<app-name>/`に独立したBundleができます。そのフォルダーでのvalidateと設定が別途必要で、rootのteam_rootや変数ファイルが自動継承されるわけではありません。fixtureモックのBundleは誤deploy防止のため別名へ退避されます。

## 6. Databricks側で追加準備するもの — 必要になった時だけ

最初から全種類のリソースを手作業で作る必要はありません。エージェントが既存の候補・新規作成の必要性を整理し、利用範囲・費用・権限を人が決めます。

| やりたいこと | フォルダー・ログイン以外に必要なこと |
|---|---|
| 要件整理・設計 | workspace未接続でも開始可。依頼は 1 行でよく、AI はまず言い直しと 3〜5 問を会話で返す。資料を案件の`docs/product/intake/`へ置くと問いが減る。骨子の 1 枚で合意してから要件の文書ができる |
| AppKitの架空データモック | このハーネスが使うCLI初期化には明示dev profile/hostとOAuthが必要。業務データは不要 |
| Delta登録・更新処理 | 対象Catalog/Schema、入力データ、主キー・更新順、実行compute。読込はUSE CATALOG/USE SCHEMA/SELECT、書込は対象に必要なMODIFY等。新規tableならCREATE TABLE等を確認 |
| 集計グラフの分析アプリ | 既存SQL warehouseとID、対象table/metric view。warehouse CAN USEと必要なデータ権限 |
| Genie | 参照table/view、作成者が使えるwarehouse、業務定義、質問と期待結果。既存Agent/Spaceを使うならそのID・利用権限 |
| 入力・更新の業務アプリ | Lakebase project/branch/databaseの新規作成か既存利用か、接続・テーブル権限。分析用Deltaとは用途を分ける |
| Databricks Appsとして動かす | Apps利用・作成可否、使用resourceとapp service principalの権限。自分が読めるデータでもアプリが読めるとは限らない |

warehouse IDは **SQL → SQL Warehouses → 使用するwarehouse → Connection Details** で確認します。HTTP path `/sql/1.0/warehouses/xxxxxxxxxxxxxxxx` の末尾がIDです。添付のURLのworkspace番号やフォルダー番号ではありません。[公式接続情報](https://docs.databricks.com/aws/en/integrations/compute-details)。rootのsetupにはwarehouse引数がありません。選択したIDは案件の接続設計に記録し、後のscaffoldで要求されるresource項目に指定します。例: 分析AppKit planの `--set analytics.sql-warehouse.id=実際のID`（全体の手順・mock承認は[CLI reference](CLI_REFERENCE.md)参照）。

Appは作成時に専用service principalが割り当てられます。必要なデータ・warehouse・Lakebase・Genieへの権限を、そのAppのresource設定として明示します。個人のtokenをコードへ貼る方式ではありません。広い権限を一括付与せず、設定画面で付与対象を確認して承認します。[公式Apps認証](https://docs.databricks.com/aws/en/dev-tools/databricks-apps/auth)、[SQL warehouse resource](https://docs.databricks.com/aws/en/dev-tools/databricks-apps/sql-warehouse)。

### Free Editionを選ぶ場合 — 現案件の提供条件を確認する

2026-09-04確認の公式案内では非商用向けでSLAはありません。serverless限定、SQL warehouseは1つ、Appsは最大3つで起動・更新後最大24時間で停止、Lakebaseは1 project等の制限があります。サンプルでの学習・検証と、実業務で使う環境は分けて判断してください。AppsやLakebaseが使えることと、全AppKit pluginがこのworkspaceで検証済みということは別です。[公式Free Edition制限](https://docs.databricks.com/aws/en/getting-started/free-edition-limitations)、[利用できる機能](https://docs.databricks.com/aws/en/getting-started/free-edition)。

## 7. あとは同じ案件フォルダーで自然言語を渡す

作業対象は`D:\projects\sales-operations`です。選択したCLIまたはIDEでClaude CodeまたはGitHub Copilotを使用します。グローバルへの追加プラグイン導入や、どちらか専用のsetupは必要ありません。両者は同梱された共通手順を読みますが、実際に読み込まれたことは最初に確認します。

初回の依頼例（値は本人が選んだものにする）:

> この案件のAGENTS.mdとactive sessionを確認して。接続profileはharness-dev、workspaceは今回指定したURL。開発はdevのUsers配下を使う。営業データの分析アプリを作りたい。まず要件を定義して、決めることは回答の画面で聞いて。答えの後に設計と、架空データの操作できるモックを見せて。本データ接続・権限変更・deployは承認を待って。

変数ファイル作成をエージェントに任せる例:

> Catalogは確認済みのXXX、SchemaはYYY、team_rootは/Workspace/Shared/test/dev-harness、dev_suffixはmy-pilot-01。案件rootの.databricks/bundle/dev/variable-overrides.jsonに保存して。devの配置先は既定のUsers配下を維持して、選択したprofileでvalidateまで。resource作成・権限変更・deployはしないで。

同じ作業をClaudeからCopilotへ切り替えるときは、同時に同じファイルを編集させず、先のエージェントにcheckpointを残させてから「work/sessionsの記録から再開して」と依頼します。通常のチャット内作業にheadlessループ用CLIや追加の無人実行設定は不要です。

## 8. 途中で止まった場合

- **生成やsetupが失敗**: preparing markerがある出力は使わず、原因確認後に別の未作成先へ生成。生成完了後のsetupだけが失敗した場合は、生成先内でsetupを再実行します。出力を自動削除しません。
- **ツール不足・古い版**: 表示されたツールを許可された方法で導入/更新し、新しいターミナルから同じ案件のsetupを再実行します。案件設定とBundleは保持します。skill同期は独自ファイル/ディレクトリやリンクを見つけたら削除せず停止します。管理skillの上書き前の内容は `.harness/agent-assets/backups/` へ保存し、保存先を表示します。停止時は独自内容を確認・保管して統合方針を決めてから再実行し、フォルダーを丸ごと削除しないでください。
- **認証だけやり直す**: 確認済みのprofileとhostに置換し、案件rootで `npm run harness:connect -- --profile harness-dev --host https://your-workspace.example.invalid --auth`。本人がブラウザー承認します。旧案件の接続先を流用しません。
- **Missing variable / catalog等が未設定**: セクション5の変数ファイルと実際の名前を確認。名前の設定だけではCatalog/Schemaは作成されません。
- **PERMISSION_DENIED**: 対象resourceと操作者・app service principalを確認し、管理者と必要な範囲だけ調整。tokenの貼付や管理者権限への切替で回避しません。
- **credential overridesの検出**: 名前が表示された環境変数を自分の端末で確認します。`.env.example`をsourceする手順はありません。別用途の認証を一括削除せず、専用ターミナルを使う等で分離します。

開始可能の目安は「案件repoがある → setupと接続確認が成功 → エージェントが要件・設計を記録」です。データ利用・実行準備では「必要な変数とresource定義を整備 → validate成功」を確認します。実アプリ・データ処理の完成は、mock承認・実装・検証・必要なdeploy承認を経た別の到達点です。workspace未接続でも要件整理は始められます。
