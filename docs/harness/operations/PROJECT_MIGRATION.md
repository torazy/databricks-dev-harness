# 全体の索引の導入（任意）

エージェントがこの手順を実行する。利用者は要望と資料を渡せばよく、taskや索引を手入力する必要はない。実案件の更新指示なしに、ハーネス開発元から別案件へ適用しない。

0.9.0から、全体の索引（`work/project.json`）は**任意**。索引が無くても編集は止まらない（0.9.0で編集の前の届け出を廃止したため）。`context/status` に「全体の索引: 未作成」と出るのは状態の表示であり、作成済みアプリが壊れたという意味でも、作業を止める理由でもない。

## 導入するとよい場合

- 複数の機能・リリースを並行して進め、全体の進み具合（機能・task・リリース所属）を一覧したい。
- 大きな変更で、要件・設計の独立レビューを版と結び付けて残したい（[PROJECT_STAGES.md](PROJECT_STAGES.md)）。

## 手順

1. `node tools/harness.mjs project migration-status` で既存の文書・task・作業記録を確認する（読み取り専用）。内容を読み、案件全体と今の段階を把握する。
2. 要件・構成・機能・画面・データ・IF・環境・運用を意味別に整理し、[PROJECT_INDEX.md](PROJECT_INDEX.md) に従って候補の索引を `work/project-candidate.json` に作る。既存の独自のパスはそのまま参照できる。会話のまとめを全体のtaskの代わりにしない。
3. `node tools/harness.mjs project check --index work/project-candidate.json` でID・関係・task・母集合を診断する。現仕様に無いIDを補って見かけの合格にしない。対象外は理由を、未確定は仕様に明記する。
4. 診断結果の候補のhashを使い、`node tools/harness.mjs project initialize --index work/project-candidate.json --expected-hash HASH` で導入する。既存の索引は上書きせず、文書・task・証拠も変えない。hashの計算や転記を利用者に頼まない。
5. 必要なら [PROJECT_STAGES.md](PROJECT_STAGES.md) に従って、版付きの記録と別contextの要件・設計レビューへ進む。索引の作成は承認でも実装の許可でもない。

## 保存・復旧・限界

索引の導入は、完成した一時ファイルをflushし、既存の宛先を置き換えないhard linkで公開する。非対応のfilesystemでは止まり、危険な上書きへ切り替えない。crashで残った `work/project-initialize.lock` や一時ファイルは、processと所有者を確かめてから扱う。

旧承認・旧done・旧証拠は履歴として残す。更新の成功、索引の存在、hashの一致のどれも業務の受入の代わりにはならない。実hostのhookの有効性、OSの隔離、実DB/Databricksへの接続は別の検証であり、この移行CLIは外部操作をしない。
