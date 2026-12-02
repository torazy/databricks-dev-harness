# モック・ローカル永続データ・Databricksの確認境界

設計で確認環境を決める。利用者に「ローカルDBを提案して」「全画面を接続して」と毎回指示させない。配置だけを確認する段階でDBを作らない。

| 現在の目的 | 使用するもの | ここでは確認できないこと |
|---|---|---|
| 配置相談・操作mock | 実Apps用component/styleと埋め込みfixture | 保存、実認証、Databricksでの稼働 |
| Lakebase業務機能の結合確認 | 試験専用local PostgreSQL、同じschema/migration・API・repository、合成seed | Apps/OAuth/OBO、managed role、network、resource binding |
| Databricks固有確認 | 承認されたdev profile/target/resource、実行と事後状態の証拠 | 本番権限・本番規模・本番運用の自動認定 |

## agentが設計・実装すること

1. 案件のENV設計に、releaseの全FN/UI/IF/DATAを対象とした確認環境・理由・未確認事項を割り当てる。要件/設計/計画の独立reviewで対象漏れを確認する。
2. Lakebase CRUDはlocal PostgreSQL経路を既定とし、同一repository/APIに接続する。mock adapterは分離し、本データとfixtureの部分混在や接続失敗時の無言fallbackを禁止する。
3. 起動・migration・seed・試験・停止を対象アプリのscriptsに用意する。既存DB/portを奪わず、試験DB・利用者閲覧DB・dev DBを区別する。DockerやDBが未導入ならread-only診断を先に行う。インストール/外部接続等の新権限が必要なら停止する。
4. FK/master/明細/集計などの関係を案件索引へ登録し、対象releaseの閉包全体を `integration-contract` v2で照合する。部分sliceは進めてよいが、全体統合完了とは呼ばない。
5. 呼出元→API→保存→独立した再読取を実行する。全機能の正常/拒否/境界、localで確認可能な業務権限・競合・制約はここで確認する。owner/superuserだけで認可済みにしない。
6. local-persistentとdatabricks-devの契約・証拠・統合taskを別にする。local成功をdevのstatusへ転記しない。Databricks固有の認証/UC/network/配備/実規模等はdev側の残件にする。

API-only、Notebook/SQL、Lakeflow、Serving、Genieなどは無関係なPGやUIを増やさない。[対象の種類ごとの道筋](PLATFORM_PLAYBOOK.md)と選択した公式skillを読む。適用外には理由を記録し、未知はnot-runにする。

これは環境選択と証拠の標準である。ローカルDBの経路は雛形あり（`scaffold --kind local-db`。接続先の切替・専用data dirでの起動と停止・seed・実データe2eの設定を `tests/local-db/<name>/` に出す。[CLI_REFERENCE](CLI_REFERENCE.md)）。AppKit・Lakebaseの版への適合と実データe2eの実機の確認は未確認。ローカルDBや実Databricksをこの文書だけで作成・検証したことにはならない。
