# Databricks開発の標準

最終確認: 2026-10-04
次の見直し: 2026-11-04

## 道具と配備

- Databricks CLI 1.x を、OAuthのプロファイルと明示した `--profile` で使う。
- `databricks.yml` の配備先（dev・本番など）ごとに `workspace.host` を固定し、プロファイルの取り違えで別のworkspaceへ配備しない。
- リモートでのPython実行やDatabricks Connectが役立つ時は、Databricks VS Code拡張を使う。
- ジョブ・パイプライン・アプリ・ダッシュボード・Genie space・権限など、対応するリソースは Declarative Automation Bundles で定義する。
- directの配備エンジンを使う。廃止されたTerraformベースのBundleエンジンへ新しく依存しない。
- 互換性のある公式Agent Skillsを `databricks aitools install --path vendor/databricks-skills` で取り込む。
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

## 意味層とGenie

再利用する指標は、可能な限りUnity Catalogのmetric viewで1度だけ定義する。アプリ・Genie・SQL・ダッシュボードで、KPIの計算式を別々に作り直さない。

Genie spaceは狭く整えた業務領域にし、業務上の説明・関係・質問の例・信頼できる資産・明示的な限界を持たせる。期待するSQL・結果の意味を持つベンチマークの質問を保守し、言い換え・曖昧な質問・空の結果・アクセス制限・時刻の境界を試す。

独自のマルチエージェントの仕組みを作る前に、管理されたSupervisor Agentの機能を試す。独自のDatabricks Appは、振り分け・業務の流れ・UIが必要な時だけ使う。

## アプリケーション

Appのリソースと、アプリのservice principalを最小権限で使う。ワークスペースのURL・リソースID・カタログ/スキーマ名・資格情報をソースに書かない。

- 読み取りだけの分析: AppKitのanalyticsプラグインとクエリファイル。
- 会話での分析: AppKitのGenieプラグイン。
- 取引のCRUD: AppKitのLakebaseプラグイン。
- ジョブの操作: AppKitのjobs機能。
- それ以外の更新・API: 認可と入力スキーマを持つ、検証されたサーバーのエンドポイント。

## 出典

- https://docs.databricks.com/aws/en/dev-tools/bundles/resources
- https://github.com/databricks/appkit
- https://github.com/databricks/databricks-agent-skills
- https://docs.databricks.com/aws/en/uc-semantics/metric-views
- https://docs.databricks.com/aws/en/genie-agents/monitor
- https://docs.databricks.com/aws/en/dev-tools/databricks-apps/resources
