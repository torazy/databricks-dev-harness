# テスト仕様書の使い方（testspec）

2026-10-21。テスト仕様書（形 3 の要件の組では要求ごとの `docs/product/tests/REQ-NN-<題>-テスト仕様.md`、形 2 では機能ごとの `docs/product/tests/<機能名>-テスト仕様.md`）を正本にし、改修ごとに「計画 → 実行 → レポート → 仕様への反映 → 網羅の確認」を回す道具。`node tools/harness.mjs testspec` の 6 つのサブコマンドを持つ。どの出力も参考記録（`mode: "advisory"`、`certifiesAcceptance: false`）で、実行の事実・独立レビュー・業務受入を証明しない。品質契約（[DELIVERY_ASSURANCE](DELIVERY_ASSURANCE.md)）の `testCases` は仕様書から生成する生成物になる。

通常はエージェントが操作する。利用者は日本語の仕様書・計画・レポートを読み、判断だけを行う。

## 仕様書の形

形 2 の雛形は `harness/templates/product-tests.md`（形 2 の `intake create` が機能ごとに作る）。形 3 の要求ごとのテスト仕様は、要件の承認の後に `testspec draft --id REQ-NN` が作る（`intake create` は作らない）。手で書く時も同じ形に従う。

- frontmatter: `id`、`status`、`requirement`（要件定義の repo 相対 path）、`updated`。形 3 の要求ごとのテスト仕様では、`id` を要求の ID（ファイル名の ID と同じ。違えば失敗）にし、`requirement` を書かない（要求の文書から決まる。要求ごとの名前で `requirement:` を持つと失敗）。
- `## 対象と層`: 表 `層 | 確かめること | 適用 | 理由`。`層` は 1〜5（1 規約・lint・型・schema・生成物、2 unit と contract、3 データ品質・冪等性、4 隔離した dev での結合、5 ブラウザーの E2E）。`適用` は 適用する／しない／未確定。独立レビュー（6）と人の判断（7）は仕様書に書かず、レポートに結果だけを載せる。
- `## テスト一覧`: 1 件 1 行の表。列はこの順で固定: `テストID | 層 | 対象ID | 環境 | 前提 | 手順 | 期待する結果 | 自動化 | 状態`。
  - `テストID`: 製品内の連番 `TC-NN`。
  - `層`: `1`〜`5`。必要なら `2 contract` のように品質契約の level（unit / contract / integration / e2e / evaluation / recovery）を添えて上書きする。上書きが無ければ固定の対応表（1→contract、2→unit、3→integration、4→integration、5→e2e）で写す。
  - `対象ID`: 受入 ID（`AC-NN`）・機能 ID・画面 ID などをカンマ区切り。受入 ID だけが品質契約の `requirements` になる。
  - `環境`: local / dev / prod。
  - `手順`: 全角「→」区切り。空は不正。
  - `自動化`: テストファイルの path、コマンド、または「手動」。path はコマンドの中に書いてもよい（`node --test tests/x.test.mjs`）。`対象ID` に受入 ID がある行の path は、審判（`verdict init`。[VERDICT](VERDICT.md)）が AC ごとの `files` 候補として `hints` に残す（検査には自動で入らない。登録は `verdict check add` で明示する）。
  - `状態`: 未作成 / 作成済み。作成済みなのに `自動化` の path が無ければ指摘になる。
- `## ベンチマーク`（Genie・SQL・metric view のように「問いに対する正しい答え」を比べる表）: 1 件 1 行の表。列はこの順で固定: `ID | 問い | 正解の出し方 | 対象の出し方 | 言い換え`。6 列目に任意の `期待する結果`（人が読む答えの要約。比較には使わない）を置いてよい。`ID` は `BM-01` から（intake の質問 `Q-NN` と紛れないため。文書ごとの番号）。置き場所は、新しい依頼ではベンチマーク文書 `docs/product/requirements/<機能名>-ベンチマーク.md`（`intake create` が作り、依頼の承認で要件定義と一緒に固定される）。既存の案件のテスト仕様の `## ベンチマーク` 節も読める。どちらも `benchmark run --spec <文書>` で指定する。`正解の出し方` は人が書く正解。`正解の出し方`・`対象の出し方` は `SELECT` / `WITH` で始まる SQL か案件内の `.sql` ファイルの path。`対象の出し方` が空か「手動」の行は人が確かめる問い（`benchmark run` の分母から除く）。`言い換え` は同じ答えになるはずの別の聞き方（Genie の benchmark に人が使う。`benchmark run` は比較に使わない）。`node tools/harness.mjs benchmark run --spec PATH` がこの表を読み、結果集合を比べて合格率を終了コードで返す。`testspec check` はこの節を検査しない。
- `work/` へのリンクは張らない（path はコード表記）。
- 文字コードは UTF-8。先頭の BOM と CRLF は受け付ける（PowerShell の `Out-File` / `Set-Content` で保存したものも読める）。

## サブコマンド

| コマンド | 書くもの | 終了コード |
|---|---|---|
| `testspec check --spec PATH` | なし（JSON を標準出力） | 0 指摘なし / 1 指摘あり / 2 引数・読取の失敗 |
| `testspec contract --spec PATH --contract PATH` | 契約の `testCases` を差し替える | 0 / 1 shape 不合格 / 2 |
| `testspec plan --spec PATH --size 小\|中\|大 [--id TC-01,…] [--touch PATH,…] [--out PATH]` | `work/quality/<機能名>-テスト計画-YYYYMMDD.json` と `.md` | 0 / 1 空きあり / 2 |
| `testspec report --plan PATH --results PATH [--review-status pass\|fail\|not-run --review-evidence PATH] [--decision "…"] [--new-test PATH,…] [--out PATH]` | `work/evidence/YYYY-MM-DD-<機能名>-テスト結果.md` と `.json` | 0 全件 pass / 1 fail・未実行あり / 2 |
| `testspec coverage [--tests-dir DIR,…] [--out PATH] [--json] [--include-harness-tests]` | 標準出力（`--out` で Markdown と `.json`） | 0 / 1 空きあり / 2 |
| `testspec draft --feature 機能名 --requirement PATH --from-tests DIR,… [--include-harness-tests]` | `docs/product/tests/<機能名>-テスト仕様.md` | 0 / 2（同名あり・引数） |
| `testspec draft --id REQ-NN` | `docs/product/tests/REQ-NN-<題>-テスト仕様.md`（形 3。題は要求の文書から） | 0 / 2（要求の文書が無い・まとまりが決まらない・要求のまとまりに承認済みで要確認でない作るものの決定が無い・同じ ID の仕様書あり・引数） |

`testspec draft --id` は形 3 の要求ごとのテスト仕様を雛形から作る。要求の文書が無い要求、要求のまとまりの作るものの決定が承認されていない要求は断る。`--feature` は形 2 の経路（機能ごとの仕様書と既存テストからの逆起こし）に残す。

`testspec draft --feature` の機能名は仕様書のファイル名になるので、日本語の業務名を渡す。日本語の文字（かな・漢字）を含まない機能名は、`--requirement` のファイル名が `<同じ機能名>-要件定義.md` の時（英字の名前の旧案件）だけ通り、それ以外は仕様書を作らずに止まる（[文書の名前](DOCUMENTATION_STANDARD.md)）。

path はすべて repo 相対。絶対 path・`..`・`\` は拒み、symlink は辿らず、ファイルの大きさに上限がある（品質契約の読取と同じ約束）。日付は UTC。

### check — 仕様書の検査

指摘の種類: `MISSING_SECTION` / `MISSING_TABLE` / `MISSING_COLUMN` / `COLUMN_ORDER`（表の形）、`INVALID_TEST_ID` / `DUPLICATE_TEST_ID`、`INVALID_LAYER` / `INVALID_LEVEL` / `INVALID_ENVIRONMENT` / `INVALID_STATUS` / `INVALID_APPLIED`、`INVALID_TARGET_ID` / `UNKNOWN_ACCEPTANCE_ID`（frontmatter の `requirement` に無い受入 ID）、`EMPTY_CELL` / `EMPTY_STEPS`、`MISSING_AUTOMATION`（作成済みなのに path が無い）、`UNCOVERED_ACCEPTANCE`（TC を 1 件も持たない受入 ID）、`MISSING_REQUIREMENT` / `UNREADABLE_REQUIREMENT`。

### contract — 品質契約の生成

対応: `テストID→id`、`対象ID のうち受入 ID→requirements`、`層→level`、`環境→environment`、`前提→preconditions`、`手順→steps[]`、`期待する結果→expected`。契約に既にある同じ id の `result` は、生成した 6 欄が既存と完全に一致する時だけ保持し、1 つでも違えば `result: null` に戻して出力の `resetResults` に id を列挙する（古い結果を黙って残さない）。仕様書から消えた id は `removed`、新しい id は `added`。`testCases` 以外の欄（`requirements` / `risks` / `interfaces` / `operations` / `reviews` など）は変えない。契約が無ければ `harness/templates/delivery-contract.json` を写して作る（終了 2）。表の形に指摘がある仕様書からは生成しない（先に `check`）。生成後は `delivery check --phase design` を実行し、artifact の hash や `requirements` の一致は従来どおり確認する。

### plan — 改修ごとの計画

- 小: `--id` で指定した TC か、`--touch` の path と `自動化` の path が一致する TC だけ。どちらも無ければ終了 2。仕様に TC を足さない。
- 中: 仕様書の全 TC。
- 大: 全 TC に加え、受入 ID ごとに TC が 1 件以上、「適用する」とした層ごとに TC が 1 件以上あることを確かめ、空きを `gaps` に列挙して終了 1（計画は書く）。全回帰は大で 1 回。

JSON: `schemaVersion: 1`、`feature`、`spec: {path, sha256}`、`size`、`selected: [{id, level, reason}]`、`skipped: [{id, reason}]`、`gaps`、`createdAt`、`mode: "advisory"`。

### report — 実行結果

`--results` は実行した側が書く JSON 配列 `[{id, status, command, summaryLine, evidence: [path], environment, versions}]`。欄の型: `id`（文字列、必須）、`status`（pass / fail / not-run / blocked のどれか、必須。それ以外は終了 2）、`command` / `summaryLine` / `versions`（文字列。`versions` はオブジェクトではなく `"node 24, databricks 0.2"` のように 1 つの文字列に書く）、`evidence`（repo 相対 path の配列）、`environment`（local / dev / prod）。`id` と `status` 以外は省略できる。Markdown は 2 節:

- `## 承認者向け`: 合否の要約、未実行と理由、層 6 の独立レビュー（`--review-status` と `--review-evidence`）、層 7 の人の判断（`--decision`）、残るリスク。
- `## 開発者向け`: TC ごとの結果・コマンド・集計行・証拠の path・環境と版、仕様へ反映する候補（`--new-test`）、計画に無い結果。

計画にあって結果に無い TC は `notRun`（理由が無ければ「結果の記録なし」）。計画の `spec.sha256` と現在の仕様書が違えば `specChanged: true` にし、残るリスクに「計画の後に仕様書が変わった」を載せる。レポートから契約の `result` への書き戻しは行わない（従来どおりエージェントが記録する）。

### coverage — 製品全体の網羅

`docs/product/tests/*-テスト仕様.md` とその要件定義を読み、(a) 機能×層の TC 件数（「適用する」なのに 0 件を「空き」と印）、(b) TC の無い受入 ID、(c) `状態` が未作成の TC、(d) テストのフォルダー（既定 `tests/`。`fixtures`・`helpers`・`node_modules` の下は除く。拡張子 .mjs / .js / .ts / .tsx / .py / .sql）にあってどの TC の `自動化` からも参照されないテストファイルを出す。どれかがあれば終了 1。表の形に指摘がある、または要件定義を読めない仕様書は受入 ID の網羅を評価できないので、「TC の無い受入 ID」に「<機能名>: 評価できず（指摘コード）」と出し（JSON は `unevaluated: [{feature, spec, problems}]`）、空きとして数える。仕様書が 1 つも無ければ終了 2。案件にはハーネス自身のテスト（`tools/lib/distribution.mjs` の `OWNED_FILES` にある `tests/…`）も配布されるが、案件のテストではないので (d) では既定で除き、除いた件数を `excludedHarnessTests` に出す。含めたい時だけ `--include-harness-tests` を付ける。

### draft — 既存テストからの逆起こし

テストファイルからテスト名（`test(` / `it(` / `describe(` / `def test_`、SQL はファイル名）を拾い、1 件 1 行の下書き（`status: draft`、`対象ID`・`前提`・`期待する結果`・`対象と層` は未確定、`層` は 2、`自動化` はファイル path、`状態` は作成済み）を書く。TC は製品内（`docs/product/`（intake を除く）と `work/plans/`）の最大番号の次から振る。同名のファイルがあれば上書きせず終了 2。ハーネス自身のテスト（`OWNED_FILES` の `tests/…`）は `coverage` と同じく既定で除き（`excludedHarnessTests`）、除いた結果が 0 件なら「案件のテストが見つからない」として終了 2。`--include-harness-tests` で含められる。frontmatter は雛形と同じ欄（`id` / `status: draft` / `requirement` / `updated`）。下書きのまま承認の対象にしない。既存の案件は更新後にこれで仕様書を起こし、未確定を埋めてから `check` を通す。

## 形 3 の要求ごとのテスト仕様

- 試験は要求の受入条件を確かめる物なので、テスト仕様は機能ごとでなく要求（REQ）ごとに 1 本にする。要求 → 受入条件 → 試験が 1 対 1 の文書で辿れ、機能 → 試験は試験の行の `対象ID` に書いた機能・画面の ID で辿る。
- 要求は 1 つのまとまりに属する（要求の文書の `まとまり` がまとまりの文書の題と同じ）。まとまりの欄が無い・知らないまとまりを書いた要求、要求の文書の無い要求ごとのテスト仕様は、`requirements check` か形の検査で失敗する。
- 審判（[VERDICT](VERDICT.md)）・`testspec contract`・`testspec plan` は、まとまりに属する要求のテスト仕様だけを読み、他のまとまりの試験を混ぜない。審判の承認はそのまとまりの要求のテスト仕様をファイルごと凍結する（hook と drive の `frozen-changed`）。別のまとまりの要求のテスト仕様は止まらない。
  - 審判は、作業記録の `requirement`（まとまりの文書）に属する要求のテスト仕様と、front matter の `requirement` がそのまとまりの文書を指す旧い名前の仕様書の両方を `testSpecs` に入れる。
  - `contract` と `plan` の `--spec` に要求ごとのテスト仕様を渡すと、その要求の属するまとまりの要求のテスト仕様を全部使う（`contract` は契約の `testCases` を丸ごと差し替えるので、1 本だけから作ると同じまとまりの他の要求の TC を消すため）。出力に `unit`（まとまり）と `specs`（使った仕様書）が入る。旧い名前の仕様書は今までどおりその 1 本だけを使う。
  - `plan` の大では、まとまりの要求ごとに、テスト仕様があること（無ければ `requirement` の空き）、要求の受入条件ごとに TC があること、仕様書ごとに「適用する」の層に TC があることを確かめる。計画はまとまりの仕様書の全部の hash を `specs` に残し、`report` は計画の後にどれかが変わると `specChanged` にする。
  - `check` と `coverage` は、要求ごとのテスト仕様をその要求の受入条件（要求の文書の受入条件と、要求を（要求: …）で指す受入条件）で網羅を見て、`対象ID` は正本の組のまとまりの受入条件で照らす（front matter の `requirement` は要らない）。
  - 要求の属するまとまりが決まらない仕様書（ファイル名の ID と `id` が違う・要求の文書が無い・まとまりの欄が無いか知らないまとまり）からは、`contract`・`plan` は作らずに終了 2、`check` は `UNREADABLE_REQUIREMENT` を出す。
  - board のテストの閲覧は、要求ごとのテスト仕様に要求とまとまりを添えて見せる。
- 審判の検査のファイル（`checks[].files`）は承認の後も凍結が続く。後の依頼は、同じ機能を扱う時でも、その依頼の新しい要求のテスト仕様と新しい試験のファイルを作る。先の依頼の仕様書や試験のファイルに書き足さない。先の要求の振る舞いを変えるなら先の要求の変更で、`verdict revise` で人の承認を取り直す。
- 追跡表のテストの列は、試験の行の `対象ID` の受入 ID から道具が埋める。テスト仕様・設計の文書を足す・直したら `requirements views --tier 2|3 --write` で表示（追跡表・設計一覧）を作り直す（作り直さないと `requirements check` が `views-differ` で失敗する。会話の終わりの点検は、その応答で要件の組（`docs/product/requirements/`）が変わった時だけ走るので、テスト仕様や設計の文書だけを直した時は止めてくれない。自分で表示を作り直す）。
- 形 2 の機能ごとの仕様書（名前の末尾 `-テスト仕様.md` と front matter の `requirement` で結ぶ物）は今までどおり読む。1 つの案件に両方が並んでよい。

## 改修の流れ（要点）

1. 設計の段階で、受入条件・画面遷移・フロー・ディシジョンテーブルから TC を仕様書に起こし、`check` を通す。
2. `contract` で契約の `testCases` を生成し、`delivery check --phase design` を通す。
3. 改修の大きさに合わせて `plan` を作り、選んだ TC を実行し、結果 JSON を書いて `report` を作る。
4. 実装の途中で足したテストは `--new-test` に載せ、仕様書へ行を足してから `contract` を再実行する。
5. 区切りで `coverage` を実行し、空きを次の計画に入れる。

## 限界

表の形・ID の対応・ファイルの有無を機械的に見るだけで、手順や期待値の妥当性、テストが本当に受入条件を確かめているか、結果の真偽は判断しない。それらは独立レビュー（層 6）と人の判断（層 7）で確かめ、その結果だけをレポートに載せる。受入条件の合否を検査の終了コードだけで決め、承認後に仕様書と検査を凍結するのは審判（[VERDICT](VERDICT.md)）の役割で、`testspec` は行わない。
