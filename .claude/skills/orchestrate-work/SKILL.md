---
name: orchestrate-work
description: 自然言語の依頼を、このリポジトリのDatabricks開発の進め方に振り分ける入口。機能追加・データ・画面（UI）・Genie・調査・レビュー・リリース・ハーネス改善を始める時に使う。修正の大きさ（小・中・大）で工程と確認の量を決める。
---

# 作業の入口

回答・進捗・質問・レビューは日本語で書く。利用者への説明は普段使う言葉で書き、内部用語・hash・コマンドを判断材料として渡さない。サブエージェントへの依頼文も日本語で書き、報告を日本語で求める。

## 1. 現状を知る

1. `node tools/harness.mjs context` で進行中の作業記録（session）を見る（`AGENTS.md` は文脈に無い時だけ先に読む）。依頼に合う記録を選ぶ。最新というだけで選ばない。
2. 依頼の種類を推定する: `node tools/harness.mjs route --prompt "依頼の要約"`。対象の種類: `node tools/harness.mjs workload resolve --prompt "依頼の要約"`。推定は手がかりであり、明示された意図とリポジトリの事実を優先する。誤っていれば `--workload` / `--without` で直す。
3. 相談・調査・状況確認だけなら、読んで答える。作業記録・task・承認は不要。ただし会話で決まったこと（判断・人の答え・訂正・やらないこと）は判断の台帳に残す（5 節）。拒否された複合シェルは調査の禁止ではない（読み取り専用ツールを使う）。
4. 開始時の文に台帳の判断や未整理の候補が出ていたら、それを前提に進め、候補は先に片付ける（`decision pending` で見て、`decision add` か `decision skip`）。

## 2. 修正の大きさを決める

依頼と既存の設計・コードを読んでから決める。迷ったら、共有部品・共通スタイル・データ・権限・外部との約束に触れるかを先に確かめ、触れるなら一段上げる。作業中に範囲が広がったら、その時点で上げて利用者に一言伝える。

| 大きさ | 目安 | 進め方 | 確認 | 独立レビュー | 記録 |
|---|---|---|---|---|---|
| 小 | 表示・文言・スタイル・設定値などの局所的な変更。振る舞い・データ・権限・API・配備設定は変わらない（目安1〜3ファイル） | 意図が曖昧な点だけ短く確認（例:「125%」は画面全体か文字か）→ 直す → 見せる | 変えた箇所を実際に表示・実行して確認。関係する既存テストがあればそれだけ実行（テスト仕様の既存のTCから触った箇所だけ） | 不要 | 作業ログは終了時に自動（3件以下）。設計書に値が書かれていれば該当箇所だけ直す |
| 中 | 1つの機能の中での振る舞いの変更・追加。データ構造・権限・外部との約束は変わらない | 要件・設計の該当箇所を直す → 実装 → 確認 | 変えた振る舞いのテストを追加・更新し、その機能のテスト仕様の一式と型・静的検査。画面は該当画面を操作して確認 | 完了を報告する前に1回（差分と受入条件に絞る） | 作業記録に「変えたこと・確認したこと・残り」 |
| 大 | 新しい機能、データモデル・権限・API契約・外部連携・配備設定の変更、複数機能にまたがる変更、戻しにくい移行 | 要件・設計を更新し、人の判断が必要な点で止まる。実装前に設計を別contextで確認 | テスト仕様の層一式（受入条件ごとに1件以上）、つなぎ込みの確認、`databricks bundle validate`。データ・権限は隔離したdev環境で確認 | 設計時と完了時 | 作業記録・task・証拠。後で理由が要る判断は判断記録（ADR） |

- 同じ確認を、何も変えずに繰り返さない。失敗したら原因を調べ、条件を変えてから再実行する。
- 全体の回帰テストは「大」とリリースの時だけ。小・中は変えた箇所と関係する箇所に絞る。
- 編集の前に届け出は要らない。終了時に記録が無ければhookが知らせる。3件以下の小さな変更は自動で作業ログに残る。3件を超える変更（シェルでの改名・移動・一括置換も数え、改名は1件）は、開いている作業記録があればその作業記録への `session checkpoint` を求め、`log` では済まない。作業記録が無ければ `log` でよい。
- 最初に見せるのは「判断できる最小の形」。一部を見せたことと、全部を終えたことを区別して伝える。

## 3. 人の判断が必要な場面（大きさに関係なく止まる）

作るものの決定（product-intent）、画面の正式な承認（ui-mock）、機密データ・権限の変更、データの削除や戻せない移行、本番への反映。1つの承認を別の判断へ広げない。判断を求める時は、選択肢・業務への影響・おすすめを普段の言葉で示す。ライブラリや設定値などの技術的な選択はAIが根拠を示して決め、利用者に丸投げしない。判断の前に必要な読み取り・調査は自分で済ませる（`docs/harness/operations/DATABRICKS_DECISION_ADAPTER.md`）。

承認の記録が要る関門（依頼の無い要件の product-intent・ui-mock・審判の verdict-contract・機密データ・権限の変更・戻せない移行・本番への反映）は、人が判断の頁で、承認が固定する物と確かめる項目を見て答える。依頼のある要件の承認は今までどおり `intake approve`（`define-work`）。
- board の頁（主の道）: 人に「board の関門の『確かめて答える』を開いて項目に答えて承認してください」と頼む。`approval create --via board` は board が打つ。AI は `approval create` を打たない。
- 会話（控えの道。board を開けない時・別の PC の人）: `node tools/harness.mjs approval page --session ID --gate 関門 [--artifact 見せる物 ...] [--ui-contract パス] --write` で控えの頁を作って人に開いてもらい、項目ごとの答えと人の承認の言葉をもらってから `node tools/harness.mjs approval create --session ID --gate 関門 --via chat --quote "人の承認の言葉そのまま" --check 項目ID=答え ... [--artifact ...] [--ui-contract ...]` で記録する。`--check` は頁の項目ごとに 1 つ（確かめた項目は `ok`、選ぶ項目は選んだ値）。× か ？ の項目があれば記録せず、直して見せ直す。人に見せていない版と、頁を作る前の人の言葉は記録できない（同じ発言で 2 度は記録できない）。駆動役・ループの中では会話の経路は使えない（人の関門で止まる）。
- 機密データ・権限の変更、戻せない移行、本番への反映は、見せる物（変わる権限・データ、消える・変わるデータと事前の写し、出す版と差分、戻し方を書いた `work/evidence/` の証拠のファイルなど）を AI が `--artifact` にして、先に `approval page --write` を打つ（board の頁もこの指定を読み、打つまで開けない）。
- 人が見た後に物が変わると承認は断られる。頁を作り直して見てもらい直す。`--actor` に人の名を AI が名乗って書かない。

## 4. 依頼の種類ごとの進め方

- 新しい製品・機能のざっくりした依頼: `define-work` で要件の問いを出して答えを待つ（依頼は 1 行でよい）。順は、言い直しと問いで止まる → 答えを記録 → 骨子の合意 → 展開 → 残りを埋めて回答の画面。最初の応答は、依頼の言い直しと 3〜5 問を会話に出してそのターンを終える（要件の文書はまだ書かない）。人の答えの後に、依頼の記録は `node tools/harness.mjs intake create --title "..." --summary "..."` で作り、人の言葉を根拠として `intake brief set` で記録し（項目は `B-01`〜`B-07`。台帳は `intake brief show --id <依頼>` で読む）、AI が整理した骨子を `intake brief outline` で入れ、骨子の 1 枚（`approval page --gate brief`）を作って、出力の `tell` の文を伝えて止まる。人が頁の中で選んで会話に貼った答えを `approval create --gate brief --via chat --from-reply` で取り込み、合意してから `intake expand` で要件の文書を作る（会話に ○ × を書いてもらわない）。展開の前は `intake answer`・`intake question add` を使わない。骨子の問いは会話で聞いてよく、骨子の合意と、展開の後の問いは画面で行う。問いを出したらそのターンを終え、答えの前に機能設計・画面設計・テスト仕様・審判の中身を書かない（機能設計・画面設計・テスト仕様の雛形はそのまま。要件の正本の組の雛形の行は、骨子の合意と展開の後、回答の画面を渡す前に AI の案で埋め、`requirements check` の AI が埋める物を 0 件にする）。確認した対象の種類は `--workload` で渡し、APIだけなら `--without rich-app`。添付資料は `--source` で登録し、中身は自分で読む。
- 画面: `mock-ui`。Databricks Apps と実際の部品で作る。見た目だけ似せたHTMLで承認を取らない。
- 実装: `build-work`。調査・障害: `investigate-work`。レビュー: `review-work`。配備: `release-work`（本番は人が実行する）。
- 案件の工程（要件定義・設計・実装・試験・リリース）は開始時の文と `node tools/harness.mjs phase` で見る。工程は承認の受領証・task・審判・配備の記録から自動で進むので、手で書かない。要件の承認（`product-intent` の受領証）がまだのまとまりがある間に `docs/`・`work/` の外の製品のファイルを編集すると確認が出る。通すかは人が決める（要件の承認を求めるか、小さな修正として通してもらう）。画面の試作の承認待ちの間は確認が出ないので、試作は製品のコードに書いてよい（本番のデータにはつながない）。取りやめると人が決めた依頼は `node tools/harness.mjs session close --id <作業記録> --outcome superseded --summary "取りやめ"` で閉じると確認から外れる（AI が自分で取りやめと決めない）。
- 続きの依頼: 既存の要件・設計・計画・作業記録を読み、今の段階から続ける。最初からやり直さない。1つの依頼に複数の項目があれば、全部を task か実行計画（`work/plans/`）に残し、未着手の項目を落とさない。作業記録の「次の作業」には参照（task の ID・計画のパス）だけを書く（作業記録は checkpoint のたびに増え、膨らむと読み込みが重くなる）。別件の質問に答えた後は、元の作業に戻る。
- 別の会話で作業記録の続きを始める時: 開始時の文の一覧（番・持ち主・現在地）から 1 つ選び（2 件以上で依頼から決まらなければ人に聞く）、`node tools/harness.mjs session claim --id 作業記録ID` で結ぶ（人が「<作業記録 ID> の続き」と書いた時は結ばれている）。番が「引継ぎ漏れの恐れ」なら、記録の後の変更を確かめて checkpoint してから続ける。1 つの会話で 2 つの作業記録を同時に進めず、別の作業へ移る前に今の作業記録を checkpoint する。手順は `docs/harness/operations/TASK_CONTINUATION.md`。
- 別の会話が未コミットで編集中のファイルとして確認・拒否された時: 相手の会話で続ける、相手の作業記録を `session claim --id` で引き継ぐ、作業記録ごとに worktree を分ける、のどれかを人に示して選んでもらう。確認を通すために別の書き方（シェルでの書き込みなど）で回り込まない。
- まとまった作業（中・大）: taskで進みを管理する（`docs/harness/operations/TASK_VISIBILITY.md`）。区切りでは「task・今やっていること・次・待ち」を短く伝える。記録上の `running` は実行中の証明ではない。
- task を依存順に無人で回す（駆動役）: 要件（`product-intent`）と審判（`verdict-contract`）が承認済みで、`verdict status --session S` が stale でなく、作業ツリーが `main` / `master` 以外の依頼の枝で `work/` の外に未 commit が無く、task の `done_when` に審判の AC があれば、`node tools/harness.mjs drive --session S` で回せる。task ごとに `tmp/worktrees/<TASK>` で implementer を起こし、審判に合格した実装だけを依頼の枝へ入れ、別プロセスの独立 reviewer で done にし、全部終われば全件の審判と統合契約を確かめて人の確認待ちで止まる。利用者に頼まれた時だけ使う。まず `--dry-run` で前提と「次に起こす task」「起動引数」を見せる。`--once` は task を 1 つ done にして止まる。touches に 3 種類（ファイル・`uc:`・`screen:`。触らない種類は `uc:none`・`screen:none`）を全部書き、交わらず依存の無い task は、`--max-parallel N`（1〜4、既定 2）まで同時に実装させる（同時に進むのは実装と worktree での審判だけで、依頼の枝への merge から done までは 1 本ずつ）。1 種類でも欠けた task は 1 本ずつ走る（task の作り方は `build-work`）。1 本ずつにしたい時は `--max-parallel 1`（`--once` も 1 本ずつ）。`--dry-run` は次に同時に起こす組と、起こせない task の理由も出す。上限は `harness.config.json` の `loop`（反復・壁時計・1 プロセスの時間。同時の起動もそれぞれ 1 回の反復と数える）と `--max-usd` / `--max-ai-credits`、予算台帳があればそれも使う。`--max-usd` / `--max-ai-credits` は 1 回の起動あたりなので、並行の時は同じ時間に使う額が最大で N 倍になる（台帳の総額の上限は変わらない）。費用を抑えたい時は N を下げる。provider の起動引数は canary（Claude Code 2.1.318 / Copilot CLI 1.0.105、Windows）で実 CLI に合わせた形（残りは `docs/harness/operations/PROVIDER_COMPATIBILITY.md`）。
- drive が止まった時（終了 1）: 作業記録の checkpoint の止まった理由（`prerequisite`・`nothing-runnable`・`retry-limit`・`provider-exit`・`hook-deny`・`frozen-changed`・`touches-outside`（枝が宣言した touches の外のファイルを変えた。宣言を広げるなら blocked の間に `task update --touches`）・`verdict-stale`・`merge-conflict`・`post-merge-verdict`・`budget-*`・`phase-f-verdict`・`phase-f-integration` など。想定外の失敗は `error` で終了 2）と「あなたの番: …」を読み、利用者に普段の言葉で伝える。原因を直し、task が `blocked` なら `task update --status ready` で戻してから、同じ `drive --session S` を打つ（続きから進む）。drive の記録（`work/drive/`）は手で直さない。残った `tmp/worktrees/<TASK>` は中身を確かめてから片付ける。全部終わって止まった時（終了 0・`awaiting-human`）は、人が統合を確かめてから `release-work` へ進む。
- 対象の種類は、画面付きアプリ・API・Notebook/SQL・データ更新・Genie・ML/Serving・RAG/MCP・運用など。選んだ種類の公式skillと `docs/harness/operations/PLATFORM_PLAYBOOK.md` の該当部分だけを読む。アプリのホスティングは画面があることを意味しない。
- 2 人以上で進める案件で、開始時の文か `npm run harness:check` が「番号が重なっています」と言った時: 手で番号を書き換えず、`node tools/harness.mjs requirements renumber` で計画を見てから `--write` で書く。
  - 動かすのは共有の枝（remote の既定の枝）にまだ無い側の要求の文書。道具が決められない時（`undecided`）は 2 つの文書を読み、後から足した側を `--move <文書>` で選ぶ（どちらが後か分からなければ人に聞く）。範囲の書き方で止まった時は、その行を 1 つずつの番号に書き直す。
  - 出力の `rewritten`（書き換えた行）は読み、相手の要求を指していた行なら古い番号に戻す。`remaining`（ほかの場所に残る古い番号）は行を読み、動かした要求の事なら新しい番号に直す。`approvals` があれば、承認の取り直しが要る事を人に伝える。
  - 取り込みの途中で `表示/` がぶつかったら、表示を道具で作り直す（打ち方は `docs/USAGE.md` の「2 人以上で進める」）。終わったら `npm run harness:check` で重なりが無い事を確かめる。
- 全体の索引（`work/project.json`）は任意。複数の機能を並行して進める時に使う（`docs/harness/operations/PROJECT_INDEX.md`）。無くても編集は止まらない。
- ハーネス本体（`product.config.json` が無いリポジトリ）の保守は `improve-harness`（main反映・配布の手順は開発元だけにある）、既存プロジェクトのハーネス更新は `update-harness`、新しいプロジェクトの作成は `docs/harness/operations/NEW_PROJECT.md`。プロジェクトのcommit/pushだけの依頼は通常のGit操作として扱い、配備やハーネス公開と混同しない。

## 5. 記録を残す

- 会話は記憶ではない。区切り・引継ぎ・終了の前に、作業記録へ「確認した事実・判断・証拠の場所・止まっている理由・次の作業」を短く残す: `node tools/harness.mjs session checkpoint --id 作業記録ID --summary "..." --next "..."`（工程は書かない。4 節）。1 回の上限は要約・次・判断・停止理由が各 500 字、証拠が 1000 字で、超えると書かれずに拒まれる。詳しい内容は task・`work/evidence/`・実行計画に置き、作業記録には参照だけを書く。
- 会話で決まったこと（判断・人の答え・訂正・やらないこと）は、作業記録の有無にかかわらず、決まったターンのうちに判断の台帳へ 1 件ずつ残す: `node tools/harness.mjs decision add --kind decision|answer|correction|exclusion --summary "200 字以内の要約" --quote "人の言葉そのまま"`。前の判断を取り消す時は `--replaces` を添える。記録が要らないと判断した時は `decision skip --reason "..."`。人の言葉は会話の中の人の発言と字面で照らされ、合わなければ拒まれる。書き漏れがあると、終了時に hook が人の言葉を含まない候補を自動で残す（その時は止めない）。候補が 3 件たまった時と区切り（作業記録の checkpoint）の時に 1 回だけ止めて、まとめて片付けを求める（`decision add … --candidate <番号>` か `decision skip --candidate <番号> --reason "..."`）。`--candidate` を付けた add は、人の言葉を候補の元の発言と照らすので、前の会話の候補も片付けられる。残った候補と、終了時の hook が来なかった前の会話の分は、次の会話の始めに片付けを求められる。
- 会話が長くなると、区切り（そのターンの作業記録の checkpoint）の時に hook が新しい会話を勧める 2 行を出す。人が新しい会話へ移れば、台帳の判断と作業記録の現在地が開始時に渡る。勧めに合わせて、区切りの前に台帳と作業記録を書き終えておく。
- 作業記録が無い変更は `node tools/harness.mjs log --summary "..." --file 主なファイル`（3件以下は自動で残るので説明を足したい時だけ。3件を超える時は終了前に書く）。開いている作業記録がある時の3件を超える変更は、その作業記録へ checkpoint で残す（`log` では済まない）。記録のためだけに作業記録を作らない。
- 文書の書き方は `docs/harness/operations/DOCUMENTATION_STANDARD.md`。推測・会話の生ログ・秘密情報は残さない。再利用できる確かな知見だけを knowledge へ昇格する。
- 長い自律実行（loop・headless）は明示的に頼まれた時だけ使い、`docs/harness/operations/CLI_REFERENCE.md` の上限と停止条件に従う。

会話は運ぶだけ、記憶はファイル、完了はテストと証拠で決める。
