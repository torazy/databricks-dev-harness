# 新しい案件を作る

通常はエージェントに「このローカルのハーネスから、新しい案件を作って」と依頼するか、下の1行を自分で打ちます。ハーネスの取得先・新しい案件の保存先・案件名を伝えれば、以下をエージェントが実行します。機械的なhash計算や転記を人が行う必要はありません。ハーネスを取得したフォルダーでは開発せず、案件は別のフォルダーに作ります。

## 新規生成と既存更新は別

| 状況 | 使用する入口 |
|---|---|
| 新しい案件で、保存先がまだ存在しない | `tools/new-project.mjs`（作成・setup・`npm ci` を1回で。個別に打つ時は `tools/create-project.mjs`） |
| 開発中の案件が既にある | [安全な更新](SAFE_LOCAL_UPDATE.md)。再生成・setupのやり直しは不要 |
| ハーネス本体を改善する | 開発元だけにある保守の手順書。案件setupはしない |

GitHubのcloneまたはZIP展開先は**生成元**です。生成元には配布元の作業記録（`work/`）は含まれず（2026-09-29から非公開）、新しい案件へも渡しません。リポジトリの複製（fork や「Use this template」の複製。GitHubのテンプレート設定は2026-09-29に解除済み）へ直接setupする方法は使いません（setupは作成の手順へ案内して止まります）。既に複製した場合もその内容を削除せず、そこを生成元として別の未作成フォルダーへ生成します。旧 `new-project.ps1` はGitHub操作前に停止してこの手順へ案内します。

## 1. ローカルに案件を生成

Node.js 22以上と、初回生成bootstrapを含む検証済み配布版が必要です。更新元のJavaScriptを読み込む方式ではないため、信頼する配布元のCLIを起動してください。ハーネスを置くフォルダーと案件を作るフォルダーは必ず別の、内包関係にない場所にします。案件を作るフォルダー自体は先に作りません。親のフォルダーが無ければ `new-project.mjs` が作ります（個別に打つ `create-project.mjs` は作らないので、その時は親を先に用意します）。

コマンドの中の値は次のとおりです。`<…>` は置き換えてから貼ってください（そのまま貼ると PowerShell・bash でエラーになります）。

| 名前 | 何か | 例 |
|---|---|---|
| `<ハーネスを置くフォルダー>` | ハーネスを取得して置いた場所（clone・ZIP展開先）。案件ごとに作らず1つでよい | `D:/tools/databricks-dev-harness`（Windows）、`$HOME/tools/databricks-dev-harness`（macOS・Linux） |
| `<案件を作るフォルダー>` | 新しい案件を作る場所。まだ無いフォルダー（空のフォルダーでも止まる）。親のフォルダーが無ければ作ります | `D:/projects/sales-operations` |
| `<案件名>` | 英小文字・数字・ハイフン（英小文字で始め、英小文字か数字で終わる1〜63文字）。省くとフォルダー名 | `sales-operations` |

どのフォルダーで打ってもかまいません（`--target` を相対pathで渡すと今のフォルダーから数えるので、絶対pathで渡すと確実です）。WindowsもmacOS/Linuxも同じ1行です。案件の中にある `tools/new-project.mjs` ではなく、ハーネスを置くフォルダーのものを使います。書き方は `node <ハーネスを置くフォルダー>/tools/new-project.mjs --help` でも確かめられます。

```text
node <ハーネスを置くフォルダー>/tools/new-project.mjs --target <案件を作るフォルダー> --name <案件名>
```

この1行が次の3段を順に行います。

1. 案件のファイルを作る（下の `create-project` と同じ。生成先に配布元の作業記録（`work/`）や既存の接続設定は入りません）。
2. 案件のフォルダーでsetupする（`--skip-agent-skills`。同梱Skillsを使い、外部に接続しません）。
3. 案件のフォルダーで `npm ci --ignore-scripts --no-audit --no-fund` を行う（案件のルートのlockfileに従う導入。アプリの依存ではありません）。

成功すると、案件のフォルダーと次にすること（そのフォルダーを Claude Code か GitHub Copilot で開く、日本語で依頼する、Databricksへの接続は後でsetup、更新は[安全な更新](SAFE_LOCAL_UPDATE.md)）を表示し、終了コード 0 で終わります。次の時は何も書かずに止まります（終了コード 2）: 案件を作るフォルダーが既にある（空でも）、ハーネスのフォルダー自身かその内側を指した（配布物の形 `<版>/files/tools/new-project.mjs` から起動した時は、その `<版>` を置いたハーネスのフォルダーとも比べる）、案件の中の配布物の写し（`.harness/updates/sources/` の下など）から起動した、取得先が検証済みの配布版でない（bootstrapがない旧版・stampと不一致の開発途中source）、案件名が規則に合わない、未知の引数、案件を作るフォルダーの親（か、その上）がファイル、リンク（symlink・junction）を通る場所。これらの確認と取得先の検証は親のフォルダーを作る前に行います。親のフォルダーを作った後に作成の段で止まった時（作っている間に別のものが同じ場所を作ったなど）は、作った親のフォルダー（中は空）を済んだこととして表示します。`--profile`・`--host` は受け付けません（この入口は外部に接続しません）。途中の段（setup・`npm ci`）で失敗した時は、済んだ段・止まった段・次に打つコマンドを日本語で表示して終了コード 2 で止まります。作ったファイルは消しません。

ここまでで要件・設計を始められますが、GitHubのrepo・認証・Databricks配備は行っておらず、アプリや実DBが出来上がったわけではありません。Databricksへの接続は、必要になった時に**案件のフォルダーで** `node tools/harness.mjs setup --project-name <案件名> --profile <プロファイル名> --host <ワークスペースのURL>` を打ちます（`<プロファイル名>` は Databricks CLI の接続の名前、`<ワークスペースのURL>` は `https://` で始まるワークスペースの接続先）。

### 個別に打つ方法

3段を1つずつ打つこともできます（途中で止まった段からやり直す時など）。Windowsの例です。`D:/tools/databricks-dev-harness` は `<ハーネスを置くフォルダー>`、`D:/projects/sales-operations` は `<案件を作るフォルダー>`、`sales-operations` は `<案件名>` に当たります。

```powershell
node D:/tools/databricks-dev-harness/tools/create-project.mjs --source D:/tools/databricks-dev-harness --target D:/projects/sales-operations --name sales-operations
Set-Location D:/projects/sales-operations
node tools/harness.mjs setup --project-name sales-operations --skip-agent-skills
npm ci --ignore-scripts
```

macOS/Linuxも同じNode CLIを使います。`/opt/tools/databricks-dev-harness` が `<ハーネスを置くフォルダー>`、`/work/sales-operations` が `<案件を作るフォルダー>` に当たります。

```bash
node /opt/tools/databricks-dev-harness/tools/create-project.mjs --source /opt/tools/databricks-dev-harness --target /work/sales-operations --name sales-operations
cd /work/sales-operations
node tools/harness.mjs setup --project-name sales-operations --skip-agent-skills
npm ci --ignore-scripts
```

固定payload形式なら実行器は `LOCAL_RELEASE/files/tools/create-project.mjs`、`--source`は `LOCAL_RELEASE` です。bootstrapがない旧版・stampと不一致の開発途中sourceでは停止します。旧版のstampを手編集して通さず、新しい検証済み版を取得します。

`create-project` はファイル生成だけで、setup・依存install・認証・GitHub作成・Databricks配備を行いません。2番目のNodeコマンドは同梱Skillsでオフラインsetupします。

## 2. 必要になった時点で接続とツールを準備

生成先の `scripts/setup.ps1` / `scripts/setup.sh` がOSツールと接続の確認を担当します。両方とも、書込みや認証の前に新規導入状態を読み取り確認します。Nodeがない場合は安全確認を実行できないため停止します。

- Windows: Node導入済みで `-InstallPrerequisites` を明示した場合だけ不足するGit/Databricks CLI/Pythonを導入。古い既存版を黙って更新しません。
- macOS/Linux: setup.shはOSツールを導入しません。組織の導入方法で準備してください。
- OAuth本人認証、データ権限、費用・本番操作の判断は自動で代行しません。
- workspaceのURL、profile、Sharedフォルダー、Catalog等の指定方法は[具体例付きガイド](SETUP_WALKTHROUGH.md)を参照してください。

Git/GitHubでの共有はローカル生成と別です。リモートの所有者・名前・公開範囲を決めた後に、エージェントへこの案件のGit初期化・リポジトリ作成を依頼できます。生成だけでは勝手にリモートを作りません。

## 3. 失敗時

- 既存target: 空でも上書きしません。既存案件なら更新手順を使います。
- 中断・書込み失敗: `.harness/project-generation.json` が `preparing` の場合、setupを停止します。出力は自動削除しません。原因を調べ、別の未作成先へ再生成します。手編集でcompleteへ変更しないでください。
- 生成完了後のsetup失敗: markerは生成の証拠であってsetup成功ではありません。問題を確認し、**生成先内**でsetupを再実行します。案件の既存設定・履歴は保持します。`new-project.mjs` で止まった時は、表示された「次にすること」のコマンドを案件のフォルダーで打って続けます（同じ `new-project.mjs` をやり直すと、フォルダーが既にあるので最初の段で止まります）。
- 旧版で既に混入した履歴: この機能は既存案件から履歴を削除しません。所有権を確認した移行作業として別に扱います。

生成後は案件を作業対象にしたClaude CodeまたはGitHub Copilotに自然言語で要件と資料を渡します。特定のエディターは必須ではありません。指示・Skills・Hooksが実際のhostで読み込まれていることを確認します。
