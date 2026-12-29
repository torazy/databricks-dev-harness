---
name: build-work
description: 承認済みのDatabricks製品要件を、小さく確認しながら実装する。AppKit・Lakebase・Delta・Bundleなどリポジトリの標準に従い、修正の大きさ（小・中・大）に合わせて確認の量を決める。
---

# 実装する

回答・進捗・レビューは日本語。修正の大きさは `harness/skills/orchestrate-work/SKILL.md` の表で決める。この表より多くの工程を、理由なく足さない。

## 共通

0. 承認済みの要件があるか、最初に確かめる。承認済みとは、依頼に対応する要件定義（`docs/product/requirements/`）の状態が `accepted`（`intake approve` 済み。作業記録の `gate` が `product-intent` で `gate_status` が `approved`）であること。この手順書を読み込んだこと、利用者が依頼したことは承認ではない。承認は人の承認の言葉（`intake approve --via chat --quote "人の言葉そのまま"`）か board のボタンでだけ記録される。人の判断の問いを AI が資料・推測で埋めた `--via agent` の案は人の答えにならないので、承認が断られたら問いを自分で埋めず、案をまとめて見せて人に聞く（`define-work` の「人の判断の問いの答え方」）。AI の案は 1 行ずつ「Q-20 の案: 答えの文」の形で見せる（太字・表でもよいが、問いの ID と案は同じ行に書き、ID と「の案」の間に語を挟まない。要約は括弧で書く）。包括の了承で記録できるのは、問いの ID の行で示した案だけ。人の答えが箇条書きなら、その行全体か文 1 つを引く。新しい機能・API・データ・権限に関わる依頼（中・大）で承認済みの要件が無ければ、雛形（`scaffold`）も含めて何も作らず、`define-work` に戻って要件の問いを出して答えを待つ（問いを出したらそのターンを終え、答えの前に機能設計・画面設計・テスト仕様・審判の中身を書かない）。表示・文言・設定値の小さな修正（小）は、要件が無くても直してよい。
1. 関係する要件・設計・既存コード・`docs/product/standards/` の該当標準を読む。画面の正式承認前は、画面の試作（mock-ui）の範囲に留める。
2. 変える前に、今の値・今の動きを確かめる（例: 現在の列幅、現在のAPI応答）。依頼の意図が複数に読める時だけ短く確認する。
3. 一番小さな、利用者が確かめられる単位で実装する。リポジトリを常に動く状態に保つ。
4. 確かめる: 変えた振る舞いを、利用者が使う面（画面・API・ジョブの出力）で実際に動かす。ローカルのfixtureで通ったことを、Databricks上で動いた証拠として扱わない。未実行の確認は「未確認」と伝える。テストの出力（画像・trace・レポート・ログ）は `test-results/` に出し、証拠として残すと決めた時だけ `HARNESS_EVIDENCE_DIR` で `work/evidence/` の下の新しいフォルダー（日付と内容で名付け、実行ごとに別）を指定して書く。既存の証拠は上書きせず、訂正は新しいファイルで残す。receipt・承認・UI契約・taskに証拠として指定するのは `work/evidence/` のファイルだけにし、`test-results/` のファイルは指定しない。
   審判（`work/verdict/<session>.json`。`docs/harness/operations/VERDICT.md`）がある session では、人の `verdict-contract` の承認がある前提で、`node tools/harness.mjs verdict run --session S --task T` が全 pass（終了 0）になってから独立レビューに進み、その後に `task update --status done` にする（承認の無い・`revoked` の審判、承認で固定したファイルが変わった審判では done にできない）。審判の JSON・承認済みの要件・テスト仕様・検査ファイルは編集しない（hook が止める。変えるなら `verdict revise` で人の承認を取り直す）。審判の検査のファイル（`checks[].files`）は、作業記録が終わった後も凍結が続く。後の依頼は、同じ機能を扱う時でも先の依頼の試験のファイルに書き足さず、新しい試験のファイルを作って自分の審判に登録する。
   形 3 の設計の文書（`docs/product/functions/FN-NN-<題>.md` など。ID ごとの今の姿の文書）は、依頼をまたいで同じ文書を書き換える。後の依頼が機能の文書を変えると、同じ文書を組（`designs:`）に持つ進行中の先の依頼の範囲の承認は `context-changed`、画面の承認は「承認が古い」で止まる。止めを緩めず、先の依頼の担当が変わった所を読んで承認を取り直す（範囲の承認は `approval page` → 人の答え、画面の承認は mock-ui の「操作の確認と正式な承認」）。先の依頼が完了していれば止まる物は無く、終わった task の done も無効にならない。
5. 失敗したら原因を調べて条件を変える。何も変えずに同じ確認を繰り返さない。テストや受入条件を弱めて通さない。
   実装中に設計が変わったら、その設計書の本文（図・表の節を含む）を今の設計に書き換え、末尾の変更の履歴に 1 行を足す。「〜から変更」や日付付きのメモを本文に足さない（`docs/harness/operations/DOCUMENTATION_STANDARD.md` の「設計書の形」）。
6. 報告は日本語で短く: 何を変えたか、何で確認したか、何が未確認か、次に何が要るか。

## 大きさ別

テストの範囲はテスト仕様書（形 2 は機能ごとの `docs/product/tests/<機能名>-テスト仕様.md`、形 3 は要求ごとの `docs/product/tests/REQ-NN-<題>-テスト仕様.md`。`docs/harness/operations/TEST_SPECIFICATION.md`）から大きさ別に選ぶ。形 3 では、依頼のまとまりの要求のテスト仕様だけを使い、他の依頼の要求のテスト仕様を混ぜない。後の依頼が同じ機能を変える時は、その依頼の新しい要求のテスト仕様（`testspec draft --id REQ-NN`）と新しい試験のファイルを作る。順序は 計画（`node tools/harness.mjs testspec plan --spec SPEC --size 小|中|大`）→ 実行 → レポート（`testspec report --plan PLAN --results RESULTS`。承認者向けと開発者向けの節を持つ日本語とJSONを `work/evidence/` に残す）。実装の途中で仕様に無いテストを足したら、完了前に仕様書へ反映する（レポートの `newCases` が空になるまで）。

- **小**: 直して、変えた箇所を表示・実行して確認する。関係する既存テストがあればそれだけ実行する。テスト仕様には足さず、既存のTCから触った箇所のものを選ぶだけ（`testspec plan --size 小 --touch 触ったpath`）。設計書に値が書かれていれば該当箇所を同じ変更で直す。独立レビュー・品質契約・taskは不要。
- **中**: 要件・設計の該当箇所を先に書き換え（変更の履歴に 1 行）、変えた振る舞いのTCを仕様書に足してから実装し、テストを追加・更新する。その機能のテスト仕様の一式（`--size 中`）・型/静的検査・該当画面の操作で確認する。完了を報告する前に、別contextのレビュー（`independent-verifier`）を差分と受入条件に絞って1回行う。作業記録に結果を残す。
- **大**: 下記を行う。
  - 実装前に、対象範囲の項目・業務ルール・インターフェースを具体化し、テスト仕様書に層一式のTCを受入条件ごとに1件以上起こし、設計を別contextで確認する。新しい機能・API・更新処理では品質契約を用意する（`docs/harness/operations/DELIVERY_ASSURANCE.md`）。契約の `testCases` は手で書かず仕様書から生成し（`node tools/harness.mjs testspec contract --spec SPEC --contract work/quality/FEATURE.json`）、`node tools/harness.mjs delivery check --contract work/quality/FEATURE.json --phase design` を通す。
  - 計画は `--size 大`。層・受入条件に空き（`gaps`）があれば埋めるか、埋めない理由を計画に残す。
  - 画面の承認を使う時は、先に `node tools/harness.mjs delivery ui-approval-check --approval RECEIPT --session ID --app-root apps/NAME` で承認が今の画面に有効か確かめる（`docs/harness/operations/UI_RUNTIME_FIDELITY.md`）。承認済みのアプリと部品を使い続け、アプリを作り直さない。
  - 保存・連携を完了と言う時は `docs/harness/operations/INTEGRATION_CONTRACT.md` に従い、実際の利用者→書込み→読み戻しを確かめる。fixtureだけの成功やfallbackを完了にしない。
  - 関係するテスト一式、`databricks bundle validate --strict -t dev --profile DEV_PROFILE`、隔離したdev環境での確認。審判がある session では `verdict run --session S --task T` の全 pass を先に揃える。完了前に別contextの独立レビューを行い、証拠をまとめる（`evidence seal`）。

## Databricksで守ること

- 新しいリッチなアプリはDatabricks AppKit（React/TypeScript）。表・グラフはAppKit UIの部品を先に使う。取引データの更新はLakebase、分析・バッチ/ストリーム処理はDelta。共通の指標はUnity Catalogのmetric viewに置く。
- Lakebaseを使うCRUDは、同じスキーマ・API・リポジトリ層で隔離したローカルPostgreSQLを先に使い、ローカルで確かめられる機能を全部確かめる。認証・権限・Databricks固有の動きはdev環境で別に確かめる（`docs/harness/operations/ENVIRONMENT_VERIFICATION.md`）。ローカルDBの必要性に利用者が気付くのを待たない。接続先の切替・専用のdata dirでの起動と停止・seed・実データe2eの設定は雛形 `node tools/harness.mjs scaffold plan --kind local-db --name NAME` から始める（出力は `tests/local-db/NAME/`。使い方は生成されたREADME）。
- 実装の途中で機密データ・権限の変更か戻せない移行が要ると分かったら、止まって人の関門にする。変わる権限・データ（または消える・変わるデータと事前の写し）と戻し方を `work/evidence/` の証拠のファイルに書き、`node tools/harness.mjs approval page --session ID --gate sensitive-data-or-permission-change|destructive-migration --artifact work/evidence/<証拠のファイル> --write` で見せる物を指定してから、人に「board の関門の『確かめて答える』を開いて項目に答えて承認してください」と頼む（`approval create --via board` は board が打つ。AI は打たない）。board を開けない時は、控えの頁を人に開いてもらい、項目ごとの答えと人の承認の言葉をもらってから `approval create --session ID --gate 関門 --via chat --quote "人の承認の言葉そのまま" --check 項目ID=ok（頁の項目ごとに繰り返す） --artifact work/evidence/<証拠のファイル>` で記録する（人に見せていない版と、頁を作る前の人の言葉は記録できない。× か ？ の項目があれば記録しない。駆動役・ループの中では使えず、人の関門で止まる）。答え方の全体は `orchestrate-work` の 3 節。
- 権限に関わる実装（データを読む・書く、人ごとの出し分け、操作の記録、外への通信）を始める前に、全体設計の「構成と技術の判断」の行（データを読む権限・業務の操作の記録・外向きの通信）と、データ設計の「関連と整合性」の行（人ごとの出し分け・Lakebase の role と権限）が決まっているかを見る。既にある案件の設計に行が無ければ、足して決めてから進む。決め方は `docs/product/standards/DATABRICKS.md` の「誰の権限でデータを読むか」と `SECURITY.md` の「作るアプリの認可・記録・外向きの通信」（案件の標準にこの節が無ければ、CLI が入れた公式の skill（無ければ同梱の写し）の認可の頁を読む）。人や基盤の担当にしか決められない所は「未確定事項」に聞く相手つきで出し、勝手に埋めない。
- 起動・migration・seed・reset のスクリプトは、実行する前に中身を読む。接続先（試験用の DB・スキーマ）は引数で受け取って固定し、既定値で利用者が見ている DB・dev DB・Databricks に向かないようにする。
- ワークスペースID・リソースID・カタログ名・トークン・秘密情報をコードに書かない。外部入力とAPIの応答は境界で検証する。
- 雛形は選んだ種類だけ作る（`npm run scaffold -- plan` で不足を確認してから apply）。雛形は完成品ではない。`--kind api` はローカルのHTTP/OpenAPI契約のfixture、`--kind analysis` は合成データのNotebook/SQL/Python fixtureで、どちらも配備用ではない。ML/Serving・エージェント/MCP・取り込み・運用は選んだ公式skillと `docs/harness/operations/PLATFORM_PLAYBOOK.md` に従う。fixtureの認証やメモリ上の状態を配備物に持ち込まない。
- 画面の配置相談や、設計を左右する小さな技術検証は、それ自体を目的として行う。仮説・使うデータ（合成）・止める条件を作業記録に書き、本実装・DB接続・配備の許可として扱わない。

## 長い作業

長い作業を頼まれた時だけ `npm run loop -- init --session ID --provider manual` で上限付きのループを使う。headless実行は明示的なopt-in、隔離したworktree、開発専用の資格情報が必要。ループを入れ子にしない。

task を作る時は、触る範囲を `touches` で宣言する。次の 3 種類を全部書く（表・画面を触らない時は `uc:none`・`screen:none`。ファイルには `none` の形が無く、必ず 1 件以上書く）:

- ファイル: glob（`apps/sales/**`）。
- Unity Catalog の表: `uc:catalog.schema.table`。触らなければ `uc:none`。
- 画面: `screen:UI-NN`（画面設計書の画面 ID。形 3 では画面の文書 `UI-NN-<題>.md` の ID）。触らなければ `screen:none`。

形 3 の作業記録では、task の `architecture:` には、その task の機能の文書（作業記録の設計の文書の組 `designs:` の 1 件）を書く。組に無い文書と、組が空の時は task を作れないので、先に `design new --id FN-NN --title T --session S` で組に足す。task の受入条件は、要求の文書の `機能` で task の機能に結ぶ要求の物にする（違えば drive が断る）。

例: `task create --touches apps/sales/**,uc:main.sales.orders,screen:none`。カンマ区切りで 1 回で渡す形を使う。`--touches` を繰り返して渡す時は、1 つの値にカンマを入れない（値ごとに `--touches` を 1 つ）。駆動役（`drive`）は 3 種類が揃い、交わらず依存の無い task を同時に起こす。1 種類でも欠けた task、判定できない形（ブレース `{a,b}`・`/` を含まない `*.js` など）を含む task は、止まりはしないが 1 本ずつ走る。touches を変えられるのは `planned` / `blocked` の間だけ。書き方と判定できない形の一覧は `docs/harness/operations/TASK_VISIBILITY.md`。

駆動役（`drive`）に起こされた implementer（環境変数 `HARNESS_DRIVE_ID` がある）の約束:

- 渡された worktree（`tmp/worktrees/<TASK>`）の中だけで実装する。本線や他の worktree のファイルは変えない。
- task の `touches`（`node tools/harness.mjs task show --id T` で見る）に宣言した範囲の中だけを変える。別の task が同時に動いていることがある。ファイルの glob を宣言した task で宣言の外のファイル（`work/` を除く）を変えると、drive が merge の前に `touches-outside` で止め、task を `blocked` にする（再試行しない）。宣言の外を変える必要があれば、変えずに理由を最後の報告に書く。
- `work/` には触らない（記録は本線の drive が書く。worktree の `work/` の変更は merge されない）。
- 審判の JSON・承認済みの要件・テスト仕様・検査ファイルを変えない。検査を弱めて通さない（drive が merge の前に凍結ファイルの変更を確かめ、変わっていれば止まる）。
- `node tools/harness.mjs verdict run --session S --task T` が通るまで自分で確かめて直す。通らない理由が要件や検査の側にあると思ったら、直さずに理由を最後の報告に書く。
- 終わったら worktree の枝に commit する（`work/` を除く）。push・merge・`task update` はしない（drive がする）。
- ループや drive を入れ子にしない。

要件全体の完了（`session close --outcome completed`）には、独立レビューの証拠（`--verifier-evidence`）が要る。taskだけの完了は `docs/harness/operations/TASK_VISIBILITY.md` を参照。コマンドの詳細は `docs/harness/operations/CLI_REFERENCE.md`。
