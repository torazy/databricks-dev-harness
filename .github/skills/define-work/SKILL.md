---
name: define-work
description: 短いDatabricks製品の依頼を、残る要件と設計のたたき台に変える。結果を変える重要な質問だけを見つけ、画面の承認や人の判断が必要な場面を決める。
---

# 要件を決める

回答・質問・文書は日本語。質問は普段使う言葉で書き、業務への影響とおすすめを添える。

1. 既存の要件・設計・知見・データ定義・関連する作業記録を先に読む。資料で分かることは質問しない。
2. 依頼を、目的・利用者・業務の流れ・データの正本・読み書き・観測できる受入条件に書き直す。
3. 対象の種類を確かめる: `node tools/harness.mjs workload resolve --prompt "依頼の要約"`。クラウドとエディション、範囲、混在する要素（画面・API・Model Serving・運用など）を別々の判断として扱う。APIだけの製品に画面の承認は要らない。
4. 前提を書き、質問は「答えで振る舞い・機密データの扱い・権限・費用・戻せない設計が変わるもの」だけにする。関係する質問は1回の短い会話にまとめる。
   公式skillの質問を使う前に `docs/harness/operations/DATABRICKS_DECISION_ADAPTER.md` を読む。技術の選択はAIが根拠を示して提案し、設計に記録する。コード・ライブラリ・DBの接続方式・CLIのフラグを利用者に選ばせない。権限・予算・外部公開の同意など、人にしか決められないことを勝手に埋めない。
5. 正解を決める（局面 B）。intake の Q-07「正解が未確定な部分（指標の定義・画面の切り口・Genie の答え）はあるか」の答えで分ける。「あり」なら、mock-ui の「指標・切り口の手動プロトタイプ」で見せてから（手動プロトタイプは承認ではない）、人が正解を書く。「なし」なら、ベンチマーク文書 `docs/product/requirements/<機能名>-ベンチマーク.md` に正解を書くだけ。
   正解は人が書く。AI は問いの候補・言い換え・SQL の下書きまでにし、正解を決めない。Databricks 公式の目安に従い、業務の専門家（SME）が 10〜20 問を書き、合格率 80% を UAT（利用者の受入試験）の目安にする。画面の切り口が未確定なら「この画面でこの問いに答えられる」を問いに入れる（SQL で比べられないので `対象の出し方` は `手動` にし、合格率の分母から外れる）。比べる問いの無い機能（取り込みだけなど）は `手動` の 1 行にして理由を書く。表の列は `docs/harness/operations/TEST_SPECIFICATION.md` の「ベンチマーク」にあるので、ここに写さない。
   ベンチマークは依頼の承認（`intake approve`）の前に書く。承認で要件定義・機能設計と一緒に固定され、審判の承認（verdict-contract）の後は凍結される。承認の後に直すと承認が古くなるので、承認を取り直す。
6. 画面がある時は、backendをつなぐ前に画面の承認（ui-mock）を置く。画面はDatabricks Appsと実際のAppKit部品で設計する（`docs/harness/operations/UI_RUNTIME_FIDELITY.md`）。データ・項目・ER設計は画面と並行して進める。全画面の一覧を設計に残し、配置の相談は全画面の完成を待たずに始める。配置だけの依頼は実装の許可ではない。
7. 文書は「製品に1つ」（全体設計・データ設計・環境設計・運用手順）と「機能ごと」（要件定義とそれに添えるベンチマーク・機能設計・画面設計・外部インターフェース設計・実行計画・テスト仕様）に分ける（`docs/harness/operations/DOCUMENTATION_STANDARD.md`）。2件目以降の機能では、製品に1つの文書を作り直さず、必要な箇所を直す。IDは製品内の連番（`FN-02` など）。小さな範囲ならまとめてよい。既存のファイルを勝手に移動・改名しない。仕様を会話や作業記録だけに置かない。
   設計書は形 2（front matter の `doc_format: 2`、本文は今の設計だけ、末尾に `## 変更の履歴` の表）で書く（`DOCUMENTATION_STANDARD.md` の「設計書の形」）。業務の流れ（要件定義）・処理フロー・状態遷移図・ディシジョンテーブル（機能設計）を、それぞれの図・表の節に Mermaid の図や表で起こす。表と同じ ID を使い、該当しなければ節を消さずに `該当なし（理由）` と書く。図を増やすことを目的にしない。設計を変えたら本文の該当箇所を書き換え（「〜から変更」や日付付きのメモを本文に足さない）、変更の履歴に 1 行を足す。
   テスト仕様（`docs/product/tests/<機能名>-テスト仕様.md`）は設計の段階で書く。受入条件・画面遷移・フロー・ディシジョンテーブルから層1〜5のテスト（`TC-01` …）を起こし、受入条件ごとに1件以上を目安にする。品質契約の `testCases` はこの仕様書から生成する（`docs/harness/operations/TEST_SPECIFICATION.md`）。
   テスト仕様の後に審判を用意する（`docs/harness/operations/VERDICT.md`）: `node tools/harness.mjs verdict init --session S` → `verdict check add --session S --ac AC-01 --kind test -- <検査コマンド>` で受入条件ごとに検査を登録（テストコードはこの段階で失敗する形で書く。人が確かめる条件は `--kind manual --note`）→ `verdict run --session S --expect-fail` で全件 fail を確かめる → 人が `approval create --session S --gate verdict-contract` で承認する。既に pass する検査は何も検査していないので承認に進めない。検査ファイルは `check add` の前に置く（`files` に入っていないものは凍結されない。`test` / `e2e` / `benchmark` は `files` が空だと承認できない）。承認後は要件・ベンチマーク・テスト仕様・検査ファイルが凍結され、変えるなら `verdict revise` で承認を取り消し、要件を直して `verdict init --reset` で作り直し、`--expect-fail` から再承認する。
   ベンチマークは `verdict check add --session S --ac AC-NN --kind benchmark -- node tools/harness.mjs benchmark run --spec docs/product/requirements/<機能名>-ベンチマーク.md …` で審判に登録する。比べる問いの無い機能（全部が `手動`）は登録しない（`benchmark run` が終了 2 になる）。
   環境設計（`docs/product/environments/環境設計.md`）には、intake の Q-05（使ってよい環境）・Q-06（使えるクラウド・計算資源）の答えと `.harness/local.json`（`setup` か `connect` の `--profile`・`--host` が書く）から確かめた非本番の検証環境（workspace の URL・プロファイル・target）を書き、操作の担当（AI／人）と配備の状態の列も埋める。Bundle を使う製品なら、`databricks.yml` の `targets` と `platform init` の役割の対応、配備先ごとの `workspace.host` を足すことを提案する。URL と決め事は人が決める。ハーネスのひな型には固定せず、`platform.config.json` を直接編集しない。
8. 作業記録に、決めたこと・待っている判断・次の一手を残す。要件を決めるだけの依頼では実装しない。

## コマンド

- 新しい製品・機能: `node tools/harness.mjs intake create --title "短い業務名" --summary "依頼の要約"`。`--title` は日本語の業務名（例: 「売上訂正」）で、文書の名前になる（`売上訂正-要件定義.md` など）。`--name` は同じ題名とぶつかる時だけ日本語で渡す（英字・ローマ字のスラッグにしない。題名が日本語なのに `--name` が日本語の文字（かな・漢字）を含まなければ止まる）。名前の決まりは `docs/harness/operations/DOCUMENTATION_STANDARD.md` の「文書の名前」。確認した種類は `--workload api --workload lakebase` のように渡す。APIだけなら `--without rich-app`。添付資料は `--source パス`（中身は自分で読む。コピーしただけでは要件を理解したことにならない）。
- 回答の記録: `intake answer`。`intake answer` は回答を要件定義の末尾の質問台帳（確認済みの回答）にだけ残すので、回答は本文の該当箇所（「未確定（Q-01）」の所、業務の流れ、受入条件など）にも書き換えて反映し、変更の履歴に 1 行を足す。質問台帳だけに置いたままにしない。`intake show` は、人に聞く判断（humanDecisionTopics）とAIが調べること（agentInvestigations）を分けて示す。どちらも、まず依頼・資料・許された調査で解く。重要な項目でも、自動的に利用者への質問にはならない。
- 意図の承認: 利用者の実際の判断の後に `intake approve --id ... --actor ... --evidence "利用者の判断の出典"`。承認を作り上げない。意図が変わったら要件を直し、承認を取り直す。
- 雛形の受入条件は、承認を求める前に機能ごとの観測できる条件へ書き直す。カタログの候補は決定ではない。選んだ機能が実際のワークスペース・エディションで使えるかを確かめる（`docs/harness/operations/PLATFORM_PLAYBOOK.md`）。
