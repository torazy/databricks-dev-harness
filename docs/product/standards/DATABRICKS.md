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

### 誰の権限でデータを読むか

使う人によって見えてよいデータが違うアプリを、全員に全部が見える形で作らない。要件の「権限」の答え（見えるデータが使う人によって違うか）を受けて、全体設計の「構成と技術の判断」とデータ設計の「関連と整合性」の行で決める。技術の選択は人に選ばせず、AIが根拠を書いて提案し、設計の承認で人が見る。

公式の頁にある事（2026-12-29 に読んだ。読み直していない頁は、出典に分けて書く）:

- アプリの権限（app authorization）: アプリのservice principalの権限で動き、アプリを使う全員が同じ権限になる。公式は、全員が同じデータを見る時に合うとしている。
- 利用者の権限（user authorization。利用者の代理で動く）: 利用者本人の権限で動く。公式は、人ごとの権限を守る必要がある時に使うとしている。この方式で読むと、Unity Catalogの行フィルター・列マスクがそのまま効き、アプリの中に出し分けを書かなくてよい。
- 利用者の権限は、アプリが使う権限の範囲（scope）を宣言して使う。workspaceの管理者は、アプリに足せるscopeを許可リストで制限でき、選び方によっては利用者の権限を使えなくできる。
- 2つの方式は、1つのアプリで別々にも一緒にも使える。
- 渡される利用者のtokenは、アプリが動くworkspaceの中だけで有効（別のworkspaceのSQL warehouseには使えない）。
- アプリの権限で動く時も、利用者のメール・ID・名前はHTTPのヘッダーで渡る。利用者を見分けるヘッダー（6つ）にtokenは入らない。利用者のtokenを渡すヘッダーは、認可の頁にある。
- 基盤のデータの分類（Data Classification）の結果は、system tableで読める。
- Lakebase: アプリからつなぐ身元は、アプリのservice principalのPostgresのrole。表の権限は標準のPostgresの `GRANT` で与え、新しいroleは既定で権限を持たない。`databricks_superuser` は行の制限（RLS）を素通りし、公式は自動のアプリで使わないとしている。

公式の頁に記述が無い事（「できる」とも「できない」とも前提にしない。案件ごとに確かめる）:

- 利用者の権限の提供の状態（正式版かどうか）。対象のworkspaceで使えるかを、基盤の担当に確かめる。
- アプリから、利用者ごとの身元でLakebaseにつなぐ方法。
- Unity Catalogの行フィルター・列マスクが、Lakebaseの表に効くか。Lakebaseの表の出し分けは別に設計する。
- 基盤の監査ログ（`system.access.audit`。Public Preview）に、アプリの中の業務の操作が載るか。

決め方（ハーネスの勧め。上の事実から選んだ最初の案で、案件の条件で変えてよい。変えた理由を設計に書く）:

| 要件の答え・データの置き場 | まず検討する案 | 確かめる事 |
|---|---|---|
| 全員が同じ物を見てよい | アプリの権限で読む | アプリの権限が、見せてよい範囲を超えていない |
| 人によって見える行・項目が違う（Unity Catalogの表） | 利用者の権限で読み、出し分けはUnity Catalogの側（行フィルター・列マスク）で掛ける。アプリの中に書かない | 対象のworkspaceで利用者の権限が使えるか。出し分けの設定は人の承認を受ける。役割の違う2つの身元で見え方を比べる |
| 同じ（利用者の権限が使えない・使わない時） | アプリの権限で読み、アプリの中の1か所で出し分ける。利用者はヘッダーで見分ける | 出し分けを通らない読み口が無い。役割の違う2つの身元で見え方を比べる。利用者の権限を採らなかった理由を設計に書く |
| 分析は人によって違い、訂正などの書き込みもある | 読む時は利用者の権限、書く時はアプリの権限。誰が変えたかの記録をアプリが残す | 読む口と書く口で、使う権限を取り違えていない |
| Lakebaseの表 | アプリのroleに、要る権限だけを表ごとに与える。管理者のroleを使わない。行の出し分けは、アプリの中かPostgresの決まりで設計する | Unity Catalogの出し分けが効くとは書かない。実物のdevで確かめるまで「未確認」 |
| 後から確かめたい記録がある | アプリが記録を残す（誰が・いつ・何を・結果） | 基盤の監査ログは補助にする |
| 外のサービスへ出す・呼ぶ | 相手を全体設計に並べ、要る先だけにする | workspaceに外向きの通信の制限があるかを、基盤の担当に確かめる |
| 既にある表を使う | 機密の区分を人に一から聞く前に、基盤の分類の結果（Data Classification）を読み取りで調べる（使える時。分類のtagの一覧の頁は 2026-12-16 に読んだ） | 使えない・結果が無い時は「未確認」と書いて人に聞く |

tokenの扱い・記録・外向きの通信の決まりは [セキュリティの標準](SECURITY.md) の「作るアプリの認可・記録・外向きの通信」。実装の書き方は、CLIが入れた公式のskill（無ければ同梱の写し）に従い、ここに写さない。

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

「誰の権限でデータを読むか」の節は、2026-12-29 に読んだ。

- https://docs.databricks.com/aws/en/dev-tools/databricks-apps/auth
- https://docs.databricks.com/aws/en/dev-tools/databricks-apps/best-practices
- https://docs.databricks.com/aws/en/dev-tools/databricks-apps/lakebase
- https://docs.databricks.com/aws/en/dev-tools/databricks-apps/http-headers
- https://docs.databricks.com/aws/en/data-governance/unity-catalog/filters-and-masks/
- https://docs.databricks.com/aws/en/data-governance/unity-catalog/abac/
- https://docs.databricks.com/aws/en/data-governance/unity-catalog/data-classification
- https://docs.databricks.com/aws/en/oltp/projects/manage-roles-permissions
- https://docs.databricks.com/aws/en/oltp/projects/postgres-roles
- https://docs.databricks.com/aws/en/admin/system-tables/audit-logs
- https://docs.databricks.com/aws/en/security/network/serverless-network-security/network-policies

次の頁は 2026-12-16 に読み、2026-12-29 には読み直していない（分類のtagの一覧・ABACのpolicy・監査ログの参照・Lakebaseの入口）。

- https://docs.databricks.com/aws/en/data-governance/unity-catalog/data-classification-tags
- https://docs.databricks.com/aws/en/data-governance/unity-catalog/abac/policies
- https://docs.databricks.com/aws/en/admin/account-settings/audit-logs
- https://docs.databricks.com/aws/en/oltp/projects/
