# モックから統合へ進む際の確認（候補）

レイアウト設計は実際のApps/AppKit部品とfixtureで確認する。この段階ではAPI/DBの内部実装・整合性試験を作り込まない。一方、保存できる業務機能として完成を判断する段階では、見た目とfixture試験だけでは不十分である。

## 正本と確認順

`harness/templates/integration-contract.json`を対象機能に合わせ、`work/quality/FEATURE.integration.json`へ保存する。画面だけでなくAPI・job・analysisを呼出元として指定できる。すべてのAPIがUIから呼ばれるという静的な検査にはしない。

1. 全画面/機能の一覧と突合し、呼出元、読取、書込の有無、利用者、権限、状態、接続失敗を定義する。不要な項目は理由を残す。追加要望では影響範囲の行だけ更新する。
2. mock段階は未実行を明記する。統合へ進むときは、fixtureとは別の許可済みローカル永続DBまたはDatabricks開発環境を使う。接続失敗時にfixtureへ黙って戻さず、失敗を表示/返却する。
3. 書込機能は実際の呼出元から保存し、書込responseの再表示でなく**別の読取で永続データを確認**する。実行対象・版・command・期待/観測値を秘密情報なしの証拠fileへ残す。正常・拒否・境界ケースは既存品質契約へ結ぶ。
4. テストと利用者閲覧中のprocess/port/DBを分離する。所有する試験対象を明示し、利用者serverの強制終了・共用DBの初期化をしない。hookはportやプログラム名で探して止めるコマンド（`pkill`・`kill-port`・`taskkill /IM`・`Stop-Process -Name`・`lsof`で探したPIDへの`kill`など）とDBの削除（`dropdb`・`mysqladmin drop`）を止めるので、試験のserverは別のportで起動し、自分が起動したprocessは控えたPIDで止める。ORM・フレームワークでDB全体を消す・作り直すコマンド（`prisma migrate reset`・`rails db:drop`・`dotnet ef database drop`・`manage.py flush`など）も接続先を問わず止めるので、試験には別の名前の試験用のDBを作り、移行の適用（`prisma migrate deploy`・`rails db:migrate`など）とseedで用意して接続先を明示する。
5. 各checkにstatus/reason/証拠のpathとSHA-256を記録する。`reviews`以外のJSONを`JSON.stringify`したSHA-256をreviewedSha256に入れ、別actor/contextが全featuresと実行証拠を確認する。
6. 統合taskには`--integration-contract`・`--integration-release RELEASE_ID`・`--integration-environment local-persistent`（または`databricks-dev`）を作成時に指定する。独立task receiptは契約と対象release/環境も固定し、done時はintegration段階の契約合格を要求する。session全体の完了には従来の全AC独立receiptが別途必要。

```text
node tools/harness.mjs integration check --contract work/quality/FEATURE.integration.json
```

終了値0は宣言/証拠hashの構造検査合格であり、実際の実行をこのCLIが代行・保証した意味ではない。`certifiesLiveExecution:false`を維持する。mockのままでは統合taskをdoneにできない。実DB接続や配備はこのコマンドで行わない。

`consumer-call`は実UI/API/jobの呼出経路、`read`は読取、`identity`/`authorization`/`status`は利用者/権限/業務状態、`no-fixture-fallback`は接続エラー確認、書込機能の`write`/`persisted-readback`は保存と永続再取得。identity/authorization/statusの適用外には根拠の証拠も必要。書込の適用外は許容しない。

## 工程と制約

案件索引を導入した案件の統合契約はschemaVersion 2とする。旧テンプレートのv1はmock/旧案件の限定診断用であり、案件全体の統合証拠にはしない。v2はv1の欄に `scope`（`{kind:release, projectId, releaseId, snapshot, environment, generation}`。environment は local-persistent か databricks-dev、generation は試験データの集合の名前）・`resources`（`{id, backend, generation, evidence}`。全件が scope の環境・世代と一致し、hash 付きの証拠が要る）・`relations`（`{from, type, to, sourceRef, status, reason, evidence}`。閉じた範囲の宣言した関係を全件、status=pass と理由と証拠つきで）を足す。検査器は `tools/lib/integration-closure.mjs`。案件索引のreleaseから関連するFN/UI/IF/DATAの全対象を取り出し、scope/resources/relationsを記録する。一部画面だけ、参照masterだけfixture、異なるdata世代、異なる環境の結果を混ぜた契約は拒否する。API-onlyでも呼出元はAPI clientとして同じ全体確認を行う。

`integration check`単独は指定releaseの診断。未指定のタスク範囲を推測して承認しない。旧taskの対象を暗黙に付け替えず、統合用の後継taskを作る。独立reviewの自己申告identityは認証されない。証拠に実測command・対象・結果を残して別contextで意味も確認する。

設計時は必要な全画面と動きの仕様を段階的に記録し、初回レイアウトに統合試験を要求しない。正式UI確認時には、画面設計で決めた画面幅・倍率（例100/125/150%）ごとに、見出しと入力欄の整列・入力文字の見切れ・表の収まりを実測する（[画面幅・倍率ごとの実測](UI_RUNTIME_FIDELITY.md#画面幅倍率ごとの実測)、雛形は `harness/templates/ui-measure/`）。固定値を全案件へ無条件強制せず設計に利用条件を明記する。

この契約はローカルDB接続/seed/deploy雛形の代わりではない。ローカルDB接続/seed/実データe2eは雛形あり（`scaffold --kind local-db`）。AppKit・Lakebaseの版への適合と実データe2eの実機の確認は未確認。dev環境での接続/配備試験は後続である。ハーネス本体をDatabricksへ配備しない。案件の配備は`release-work`と確認済みの開発用target/資格情報を使う。
