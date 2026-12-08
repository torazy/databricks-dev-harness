# エージェントの作業規約

このファイルは地図であり、百科事典ではない。作業に関係する資料だけを読む。

## 応答言語

回答・進捗報告・質問・レビュー・人向け文書は日本語を既定とする。利用者が明示的に別言語を指定した出力だけ、その指定に従う。英語の資料やツール出力を読んでも、説明の言語を英語へ切り替えない。
コード・コマンド・パス・API名・ログ・引用は原文を維持し、必要な説明を日本語で添える。新しい会話・再開・追加依頼にも適用し、毎回の日本語指定を利用者に求めない。
サブエージェントへの依頼文も日本語で書き、報告を日本語で求める。利用者への説明は普段使う言葉で書き、内部用語やhashを判断材料として渡さない。

## 目的

明示された意図から、保守しやすいDatabricksのデータ・AI製品を作る。コードの量ではなく、正しさ・利用者の成果・再現性・次のエージェントが読める状態を優先する。同じ成果なら、手間・待ち時間・費用が少ない進め方を選ぶ。

## 依頼を受けたら

1. `orchestrate-work` スキルを読み、`node tools/harness.mjs context` で進行中の作業記録を確かめる。
2. 相談・調査だけなら読んで答える。作業記録・task・承認は要らない。ただし会話で決まったこと（判断・人の答え・訂正・やらないこと）は判断の台帳に残す（`node tools/harness.mjs decision add`）。
3. 変更を伴う依頼は修正の大きさ（小・中・大）を決め、それに合った進め方と確認の量を選ぶ（表は `orchestrate-work`）。小さな修正に大きな変更の工程を持ち込まない。編集の前に届け出は要らない。
4. 製品の要件と設計は `docs/product/` にある。中・大の変更で無ければひな型から作る。
5. 画面は、backendをつなぐ前に実際の部品と架空データで動く試作を作り、承認を得る。承認前に本番データへ接続しない。
6. 一番小さな、確かめられる単位で実装し、利用者が使う面で確かめる。
7. 区切り・引継ぎ・終了の前に、作業記録（`work/sessions/`）へ判断・証拠・次の作業・止まっている理由を残す。作業記録の無い小さな変更（3件以下）は、終了時にhookが作業ログ（`work/log/`）へ自動で1行残す（記録コマンドは不要。説明を足す時だけ `log`）。3件を超える変更（シェルでの改名・移動も数える）は、開いている作業記録があればその作業記録へ `session checkpoint` で残す（`log` では済まない）。作業記録が無ければ `log` でよい。区切り・引継ぎの前に、判断の台帳と作業記録を残す（台帳の有効な判断は次の会話の始めに渡る）。記録や確認のためのコマンドを利用者に実行させない。
8. 受入条件の証拠と、中・大の変更では独立レビューが揃うまで、完了と言わない。
9. 人の判断で止まる: 作るものの決定、画面の承認、機密データ・権限の変更、戻せない移行、本番への反映。

## リポジトリの地図

- `ARCHITECTURE.md`: ハーネスの設計と製品の設計の境界
- `docs/harness/`: ハーネスの構成・運用・版の案内・知見
- `docs/development/operations/`: ハーネス本体の保守と公開の手順書。ハーネスの開発元だけにあり、案件には配らない（ハーネスの公開はDatabricksへの配備ではない）
- `docs/product/`: 開発中の製品の要件・構成・画面・データ・テスト仕様・判断・手順書・知見
- `docs/product/standards/`: Databricks・フロントエンド・品質・セキュリティの標準
- `work/sessions/`: 作業記録（現在地と引継ぎ）。`work/log/`: 小さな変更の作業ログ
- `work/plans/`、`work/evidence/`、`work/reviews/`: 計画と証拠
- `work/verdict/`: 審判（受入条件ごとの検査と、終了コードだけで決まる合否。`verdict run` だけが書く）。使い方は `docs/harness/operations/VERDICT.md`
- `harness/skills/`: 共通の作業手順の正本
- `harness/agents/`: 役割（調査・実装・独立レビュー）の agent 定義の正本。`.claude/agents/`、`.github/agents/` は生成物で、手で編集しない
- `harness/router.json`: 依頼の種類の推定
- `vendor/databricks-skills/`: 版を固定したDatabricks公式skill
- `.claude/skills/`、`.github/skills/`: 生成されたコピー。手で編集しない
- `tools/harness.mjs`: 機械的な検査と資産の同期

## 構成の決まり

- 新しいリッチなアプリは Databricks AppKit を使う。PythonのUIフレームワークは理由のある例外だけ。
- 画面の設計と試作は Databricks Apps と、本番と同じ部品・スタイルで行う。見た目だけ似せた単独のHTMLは承認の対象にしない。外部ホスティングには明示的な製品判断が要る。詳細は `docs/harness/operations/UI_RUNTIME_FIDELITY.md`。
- グラフと表は、別のライブラリを足す前に AppKit UI の部品を使う。
- 取引データの更新（CRUD）は Lakebase、分析用の保存とバッチ/ストリーム処理は Delta テーブル。
- 再利用する業務指標は、可能な限り Unity Catalog の metric view に置く。
- 外部からの入力とAPIの応答は信頼せず、境界で検証する。
- ワークスペースID・リソースID・トークン・カタログ名・秘密情報をアプリのコードに書かない。
- 本番への配備と破壊的な操作には、人の明示的な承認が要る。
- スクリプトファイル（`scripts/*.sh`・`*.mjs`・`make` など）の中身は hook が判定しない。実行する前に中身を読み、破壊的なもの（seed・migration・reset・データの削除）は試験用の DB・スキーマを引数で明示して実行する（既定の接続先に任せない）。

## コマンド

```text
npm run harness:doctor         # ローカルの道具の確認（読み取り専用）
node tools/harness.mjs context # 進行中の作業記録と現在地
npm run harness:check          # リポジトリの機械的な検査
npm run agent-assets:sync      # providerごとのskillのコピーとagent定義を再生成
node tools/harness.mjs session start --title "..." --intent define --objective "..."
node tools/harness.mjs log --summary "..." --file パス  # 作業記録が無い時の作業ログ
databricks bundle validate     # Bundleがある時の検証
```

## 学びの規則

エージェントの誤りが繰り返されたら、あいまいな文章を足さない。短い規則を1つ書き、実行できるテスト・lint・schema・hook・生成器を優先する。不要になった規則や工程は削る。ハーネスの変更には、その変更自体の証拠が要り、安全と完了の関門を弱めてはならない。
