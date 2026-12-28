# Databricks開発の標準

最終確認: 2026-12-25
次の見直し: 2027-01-25

製品の名前と機能の有無は、AWS版の公式文書で確かめた。Azure・GCP・region・editionで違う事があるので、案件のクラウドの公式文書で確かめる。製品の名前と版は速く変わるので、この文書に最新の版の番号を書かない。確かめた版は `harness/toolchain.lock.json` と `harness/databricks-official-skills.json` が持つ。

## 道具と配備

- Databricks CLI 1.x を、OAuthのプロファイルと明示した `--profile` で使う。
- `databricks.yml` の配備先（dev・本番など）ごとに `workspace.host` を固定し、プロファイルの取り違えで別のworkspaceへ配備しない。
- リモートでのPython実行やDatabricks Connectが役立つ時は、Databricks VS Code拡張を使う。
- ジョブ・パイプライン・アプリ・ダッシュボード・Genie Agent（旧 Genie space）・権限など、対応するリソースは Declarative Automation Bundles で定義する。
- Bundleの配備エンジンはdirect。Terraformの配備エンジンは Databricks CLI 1.20.0 で無くなった。1.14以上のCLIでは、TerraformのエンジンのBundleは配備の時にdirectへ自動で移り、移行に失敗すると配備は中止される。既存のBundleを新しいCLIで初めて配備する前に、この移行を変更計画に入れて、devで確かめる。
- 公式Agent Skillsは Databricks CLI が入れて更新する（利用者の同意の後）。ハーネスが同梱する写し（`vendor/databricks-skills`）は、CLIの導入やpluginが無い経路の予備で、版は古い。どちらが読まれているかは `harness:doctor` が示す。経路と止め方は [providerの互換性](../../harness/operations/PROVIDER_COMPATIBILITY.md)、公式skillの誤りへの上書きは [公式スキルの確認事項の翻訳](../../harness/operations/DATABRICKS_DECISION_ADAPTER.md)。
- AppKitと依存関係の版を固定し、評価したPRで更新する。

ターゲット:

- `dev`: 開発者本人、分離した名前・データ、development mode。
- `test`: service principal、結合用のデータ、本番に近い権限。
- `prod`: service principal、production mode、人による明示的な実行。

配備先の名前は役割の証明ではない。基盤に決め事（環境の一覧・役割・見分け方・規則）がある時は、案件の `platform.config.json` に写し（`node tools/harness.mjs platform init|import`）、hookはそれに従って配備・実行を判断する。本番の役割はAIに許可できず、配備の前に `platform check` で実体（ワークスペース・カタログ・実行主体）を確かめる。決め事が無い案件は配備先の名前で判断し、AIが配備・実行できるのは、配備先が `dev` の1つだけで、プロファイルを明示した（`--profile 開発用`、またはコマンドの前の `DATABRICKS_CONFIG_PROFILE=開発用`。空の値や端末に残った環境変数は数えない）時だけ。本番らしい配備先・プロファイル・変数は止まる。手引き: [基盤の決め事による環境判定](../../harness/operations/PLATFORM_RULES.md)。

Bundleの検証は必要だが十分ではない。本番の候補には、隔離したdev/testへの配備の成功と、リソース・移行・権限の証拠が要る。

## データ

- Bronze: 出所に忠実な取り込みと監査用のメタデータ。
- Silver: 検証・重複除去・整形したレコード。
- Gold: 利用者向けのモデル、管理されたビュー、metric view。
- 分析用のupsertはDeltaの `MERGE` を使い、冪等性を証明する。
- 取引のCRUD・同時更新・アプリの状態はLakebaseを使う。
- SQL Warehouseを場当たり的なOLTPの保存先にしない。

書込みの契約には、責任者、スキーマ、業務キー、重複除去、遅れて届くデータの扱い、削除の意味、再試行、冪等性、照合、タイムゾーン、保存期間、機密の区分、アクセス権を定める。

## 名前の対応

製品の名前は変わる。文書と会話では今の名前を使い、識別子（リソースのキー・Bundleの資源の名前・skillの名前・文書のパス）は書き換えない。今の名前は公式の頁で確かめる。

| 今の名前 | 旧名 | 旧名のまま残る識別子 |
|---|---|---|
| Genie Agent | Genie space | Appsのresource key `genie-space`（旧名のまま）。Bundleの資源は `genie_spaces` と `genie_agents` の2つがある |
| Genie One | Databricks One | — |
| Databricks AI Search | Databricks Vector Search（2026-12-16 に公式の頁で確かめた） | Appsのresource key `vector-search-index`、Bundleの資源 `vector_search_index`・`vector_search_endpoint`、公式skillの名前 `databricks-vector-search` |
| Unity Gateway | （改名を述べる文は公式の頁に無い） | 文書のパス `ai-gateway` |
| Unity Ontology | Genie Ontology（2026-12-17 の release notes） | — |
| Unity Search | Genie Search（2026-12-17 の release notes） | — |

クラウドで違う点（上の表はAWS版の文書による）:

- AzureのAppsの資源の表はAWSと同じ。GCPのAppsの資源の表には、Lakebaseの行が無い。
- GCPのGenieの頁には、Unity Search（旧 Genie Search）と組織のディレクトリの項目が無い。

## 意味層とGenie

再利用する指標は、可能な限りUnity Catalogのmetric viewで1度だけ定義する。アプリ・Genie・SQL・ダッシュボードで、KPIの計算式を別々に作り直さない。

Genie Agentは狭く整えた業務領域にし、業務上の説明・関係・質問の例・信頼できる資産・明示的な限界を持たせる。期待するSQL・結果の意味を持つベンチマークの質問を保守し、言い換え・曖昧な質問・空の結果・アクセス制限・時刻の境界を試す。

独自のマルチエージェントの仕組みを作る前に、管理された機能を試す。コードを書かないなら Genie Agent、コードで複数のエージェントを束ねるなら Agent Bricks CLI を使う。Supervisor Agent は公式がlegacyとし、新しい仕組みには勧めていない。独自のDatabricks Appは、振り分け・業務の流れ・UIが必要な時だけ使う。

## アプリケーション

Appのリソースと、アプリのservice principalを最小権限で使う。ワークスペースのURL・リソースID・カタログ/スキーマ名・資格情報をソースに書かない。

- 読み取りだけの分析: AppKitのanalyticsプラグインとクエリファイル。
- 会話での分析: AppKitのGenieプラグイン。
- 取引のCRUD: AppKitのLakebaseプラグイン。
- ジョブの操作: AppKitのjobs機能。
- それ以外の更新・API: 認可と入力スキーマを持つ、検証されたサーバーのエンドポイント。

## Appsの配備

新しいDatabricks Appsは、ゼロ停止の配備（zero-downtime deployments）を使い、無効にできない。既存のアプリは設定で切り替えられる。次の3点を前提にする。

- 実行中にアプリが書いたファイルは、次の配備に残らない。残すデータはVolume・表・Lakebaseへ保存する。
- 新しいアプリのPythonには、同梱（pre-installed）のライブラリが無い。Pythonのアプリは依存を全部宣言する。
- health checkが無いと、配備はportが開くのを待たない。

## 出典

2026-12-25 に読んだ。

- https://docs.databricks.com/aws/en/dev-tools/bundles/resources
- https://github.com/databricks/appkit
- https://github.com/databricks/databricks-agent-skills
- https://docs.databricks.com/aws/en/uc-semantics/metric-views
- https://docs.databricks.com/aws/en/genie-agents/monitor
- https://docs.databricks.com/aws/en/dev-tools/databricks-apps/resources
- https://docs.databricks.com/aws/en/dev-tools/bundles/direct
- https://docs.databricks.com/aws/en/genie/conversation-api
- https://docs.databricks.com/aws/en/generative-ai/agent-bricks/multi-agent-supervisor
- https://docs.databricks.com/aws/en/generative-ai/vector-search/
- https://docs.databricks.com/aws/en/ai-gateway/
- https://docs.databricks.com/aws/en/workspace/databricks-one
- https://docs.databricks.com/aws/en/unity-ontology/
- https://docs.databricks.com/aws/en/dev-tools/databricks-apps/zero-downtime-deployments
- https://docs.databricks.com/aws/en/release-notes/product/2026/december
- https://docs.databricks.com/aws/en/agents/legacy
