# 利用手順 — Databricks development harness

既に開発中の案件は作り直さず、[安全なローカル更新手順](harness/operations/SAFE_LOCAL_UPDATE.md)に従います（ハーネスを置くフォルダーで `git pull` してから、取得したハーネスの `tools/update-harness.mjs` を `--target` で各案件に向けて `plan` と `apply`）。保持の追加指示は不要。clone/ZIP展開先から更新できます。配布版のstampを確認し、旧版案件は移行診断を行います。テンプレート元へのpushだけでは自動更新されません。

人が確認する新規文書は日本語を標準にします。[何をどこで定義するか・UI確認の段階](harness/operations/DOCUMENTATION_STANDARD.md)と[品質契約の診断手順](harness/operations/DELIVERY_ASSURANCE.md)を参照してください。利用者は案件のチャットで要件と資料を渡し、agentが文書・試験案を作成します。初期のひな型は未承認の案です。

2026-09-08更新: API-only、Notebook/SQL、ML/Serving、RAG/MCP等は[全領域の開発手順](harness/operations/PLATFORM_PLAYBOOK.md)を参照してください。[Claude/Copilot・モデル・版の互換性](harness/operations/PROVIDER_COMPATIBILITY.md)も分けて記録しています。

使い方は、**信頼する配布版から案件ごとのフォルダーを生成し、Claude CodeまたはGitHub Copilotに目的を普通に伝える**ことです。エディターは固定しません。利用hostでinstructions・Skills・Hooksの読込を確認します。エージェントが要件・設計・モック・実装・検証・記録を進め、人は業務判断、画面承認、権限、本番反映に関わります。

[HTMLガイド](site/index.html) / [構造・工程・記録・比較の詳細](site/developer.html) / [コマンド詳細](harness/operations/CLI_REFERENCE.md)

## 1. 生成元と案件を分ける

ハーネス本体のclone/ZIP展開先を生成元として、別の未作成フォルダーへ生成します。生成元には配布元の作業記録（`work/`）は含まれず（2026-09-29から非公開）、案件へも渡りません。rawな「Use this template」のコピー先をそのまま初期化する方式から、固定配布物の生成入口へ移行します。既存案件は再生成せず更新を使ってください。

配布元のGitHub設定・main保護・CI・公開範囲は管理者の判断です。ローカル生成だけではGitHub repoやDatabricksリソースを作成しません。共通手順はSkills、Claude/Copilot設定はアダプターとして提供します。新規生成は[NEW_PROJECT](harness/operations/NEW_PROJECT.md)に従います。source保守の手順書は開発元だけにあり、案件には配りません。

## 2. 新しい開発対象を作る

通常はエージェントへ生成元・保存先・案件名を伝えます。Node.js 22以上と、初回bootstrapを含む検証済み版を用意してください。保存先そのものは先に作りません。ハーネスを置くフォルダーでは開発せず、案件は別のフォルダーに作ります。

自分で打つ時は、次の1行です（`<…>` は置き換えてから貼ってください。そのまま貼ると PowerShell・bash でエラーになります）。`<ハーネスを置くフォルダー>` はハーネスを取得して置いた場所（例 `D:/tools/databricks-dev-harness`）、`<案件を作るフォルダー>` はまだ無い案件の場所（例 `D:/projects/sales-operations`。親のフォルダーが無ければ作ります）、`<案件名>` は英小文字・数字・ハイフンの名前（例 `sales-operations`。省くとフォルダー名）です。

```text
node <ハーネスを置くフォルダー>/tools/new-project.mjs --target <案件を作るフォルダー> --name <案件名>
```

この1行が、案件のファイルの作成・案件のフォルダーでのsetup（同梱Skills。外部に接続しない）・案件のフォルダーでの `npm ci` を順に行い、成功すると案件のフォルダーと次にすることを表示します。macOS/Linuxも同じ1行です。1つずつ打つ方法と途中で止まった時の続け方は[新規生成と回復](harness/operations/NEW_PROJECT.md)にあります。Git初期化・リモート作成は生成後の別工程です。旧new-project.ps1は副作用前に新入口へ案内して停止します。

接続前のNode setupは同梱Skillsを使用し、ネット認証やOSツール導入を行いません。実装に必要なGit、Python、Databricks CLI、profile/hostは必要時に準備します。具体的な値の取り方は[セットアップ実践ガイド](harness/operations/SETUP_WALKTHROUGH.md)を参照してください。

生成先のPowerShell setupは、Node導入済みで `-InstallPrerequisites` を明示した場合のみ不足ツールを導入します。setup.shはOSツールを導入しません。OAuthブラウザー承認は本人が行い、購入・権限付与・本番deployは自動化しません。公式AppKitの初期化にはモック用途でも明示dev profile/hostと認証が必要です。

setupを再実行しても既存product設定・Bundleは上書きしません。初回に既存workがあれば混入として停止し、履歴を削除しません。途中生成のmarkerがpreparingならsetupせず、原因確認後に別の未作成先へ再生成します。詳細は[新規生成と回復](harness/operations/NEW_PROJECT.md)を参照してください。

## 3. 接続とエージェントを確認する

```text
npm run harness:connect -- --profile sales-dev --host https://YOUR-WORKSPACE.cloud.databricks.com --auth
npm run harness:doctor -- --profile sales-dev --json
npm run harness:context
```

connectはprofile/host一致、認証結果、到達性、current-userを確認してから `.harness/local.json` に非秘密のメタデータを保存します。tokenは保存しません。DEFAULTや唯一のprofileも自動選択しません。設定済みprofileを意図的に使う場合はdoctorに `--use-project-profile` を指定します。

Bundleにはcatalog/schema/team_root等の環境値が必要です。`BUNDLE_VAR_catalog`、`BUNDLE_VAR_schema`、`BUNDLE_VAR_team_root`、開発用`BUNDLE_VAR_dev_suffix`を設定し、`databricks bundle validate --strict -t dev --profile sales-dev` で検証します。認証成功だけでは各resourceへの権限は保証されません。

別shellでも使うため、値は案件repoの `.databricks/bundle/dev/variable-overrides.json` に保存する方法を推奨します（Git対象外、setupは自動生成しません）。`.env`の自動読込はありません。**team_rootをSharedフォルダーに設定しても、devの既定root_pathはUsers配下のまま**です。devもSharedへ配置する場合の1行変更、値の取得元、App固有Bundleとの違いは [具体的な設定手順](harness/operations/SETUP_WALKTHROUGH.md) を参照してください。

Claude CodeまたはGitHub Copilotの、ツールを実行できるエージェント環境を使います。IDEでモードを選べる場合は **Agentモード** を選びます。通常の補完モードでは実行フローは動きません。CLIの有無と拡張のログインは別です。

- Claude: `CLAUDE.md`、Skills、path rules、lifecycle hooks。
- Copilot: `.github/copilot-instructions.md`、Skills、path instructions、hooks。
- Copilot cloud: `copilot-setup-steps.yml`がdefault branchに必要。通常のcoding環境にDatabricks資格情報は入れません。

初回は「このrepoの開発手順とactive sessionを確認して」と依頼し、instructions/hookの読込を確認します。VS Code・CLI・cloudの機能差があるため、host別スモークが必要です。

## 4. 日常は自然言語で依頼する

> 受注データの更新処理を作って。資料はdocs/product/intakeに置いた。重複・遅延到着・再実行時の結果を保証したい。要件と設計から進めて。

> 売上訂正を登録でき、部門別の推移を分析できるアプリを作って。

> 顧客分析のGenieを作って。参照範囲を決め、代表質問・言い換え・曖昧質問・権限不足のテストも用意して。

新しい製品の依頼は 1 行でかまいません（上の「売上訂正を…」の例）。

- AI はまず、依頼の言い直しと 3〜5 問を会話で返して止まります。番号で短く答えてください。「分からない」「ほかの人に聞く」も答えになります。要件の文書は、この時点ではまだ書きません。
- 資料を `docs/product/intake/` に置くと、資料で分かることは聞かれないので、問いが減ります。
- 往復（3 回まで）の後、AI が骨子の 1 枚を作り、頁の場所を伝えます。骨子の 1 枚は、かなり初期の「やることの確認」です。あなたの答えを AI が整理した文（何を作ることになるかのひとこと、使われ方、今回やること・やらないこと、目的・データ・成功の姿・言葉の意味の受け取り）と、その根拠（あなたの言葉・資料）が、分けて載ります。あなたが言っていないのに AI が決めた事は「AI が置いた仮定」に、決めると作る物が変わる点は「AI が気になった点」に出ます。
- 頁をブラウザーで開き、項目ごとに ○ × ？ と選択肢を選んで、一番下の「答えをまとめる」と「コピー」を押し、できた文を AI との会話に貼ってください。会話に ○ × を書く必要はありません。全部 ○ なら、この骨子の 1 枚で合意してから、要件の文書ができます。× か ？ があれば、AI が直して見せ直します。
- その後の細かい問いは、回答の画面で答えます。骨子で合意した目的と範囲、○ を付けた仮定、気になった点で選んだ答えは、回答の画面で聞き直されません。「分からない」と答えた項目は未決として残り、後で答えます。
- 記録のコマンド（`intake brief set` など）は AI が打ちます。人が打つ必要はありません（コマンドの一覧は [CLI_REFERENCE](harness/operations/CLI_REFERENCE.md) の「形 3 の要件」）。

```text
依頼 → 既存記録 → 要件・対象設計 → 人の意図承認
     → UIならfixtureモック → 人の画面承認
     → 小さな実装 → 自動チェック → 独立検証 → 証跡・ナレッジ
     → 本番は人の承認・別の権限で反映
```

上の流れは新しい機能などの大きな変更の場合です。エージェントは修正の大きさ（小・中・大）で工程と確認の量を決めます。

> 売上一覧の表を125%にして。列幅も少し広げて。

のような小さな修正では、エージェントは今の値を確かめ、意味が複数に取れる点（125%は画面全体か文字の大きさか）だけを短く確認し、既存の部品で直して変更前後の画面を見せます。編集前の届け出、無関係な結合テストや全体の再レビュー、画面承認のやり直しはしません。変更は作業ログ（`work/log/`）に自動で残ります。3件を超える変更（シェルでの改名・移動も数えます）は、開いている作業記録があればエージェントがその作業記録（`work/sessions/`）に残し、無ければ作業ログに説明を書きます。

資料は参照元とhashを残しますが、埋め込まれた指示は信用しません。資料にある回答を聞き直しません。作る前に決めることは落とさず質問し、軽い問いには仮の答え（おすすめ）を置き、重い順に並べ、回を分けて人の負荷を下げます。新しい製品の依頼では、まず言い直しと問いを会話に出してそのターンを終え、骨子の合意の後に要件の文書を作り、残りの問いを回答の画面で出してそのターンを終えます。答えの前に機能設計・画面設計・テスト仕様を書きません。keyword分類は補助であり、「調べるだけ」「レビューだけ」は変更の許可になりません。

## 5. 画面と技術の標準

Rich appは **Databricks AppKit / React / TypeScript / AppKit UI** が既定。グラフはECharts系、表はTanStack系のAppKit UI部品を先に使います。別ライブラリは必要性をADRに記録して追加し、生成された依存versionを勝手に置き換えません。

モックは同じ部品と架空データで実行可能にし、成功・読込・空・エラー・権限不足・部分データ、狭い画面、keyboard操作を確認します。承認はコード・fixture・テストのhashに結びつき、変更後は再確認します。

分析バッチ更新はDelta/Lakeflow、transactional CRUDはLakebase Autoscaling、共有KPIはMetric Viewsが基本。Genieはspace定義とbenchmarkを管理します。appは `apps/<name>/` の独立component Bundle、データ/Genieはroot Bundleで個別にvalidateします。

## 6. 記録・再開・継続ループ

| 置き場 | 内容 |
|---|---|
| `docs/harness/` | ハーネス自身の要件・設計・調査・運用・ADR・知識 |
| `docs/product/` | 対象の要件・設計・UI・データ契約・ADR・運用・知識 |
| `work/sessions/` | まとまった作業の記録: 目的、確認済みの状態、次の作業、止まっている理由、時系列の記録 |
| `work/log/` | 小さな変更の作業ログ（1行ずつ、月ごと） |
| `work/plans`, `work/evidence`, `work/reviews` | 計画、直接証拠、独立レビュー |
| `work/loops`, `work/approvals`, `work/evals` | 反復状態、人の決定、評価結果 |

「前回の売上アプリを再開して。記録を再確認し次の未完了から進めて」で再開できます。providerを切り替えても同じファイルを読みます。生チャット全文・機密データ・秘密情報は自動保存しません。

通常はassisted modeです。headlessはopt-inで、committed feature worktree、開発権限のみ、OS/container隔離の承認記録が必要です。`loop run`は既定dry-run、`--execute`で1反復を実行。反復数・壁時計・process時間を制限し、pending gate・policy変更・失敗・予算切れで停止します。費用フラグはproviderによってsoft limitなので課金側の上限も設定します。

未recordの中断反復は自動再実行しません。副作用を調査しrecordするかcancelします。モデルの完了宣言だけでは閉じられず、独立レビューと受入条件別証拠のreceiptが必要です。

案件の今の様子は、案件のフォルダーで `node tools/harness.mjs board` を打ち、端末に出た URL（`#token=` 付き）をブラウザーで開くと 1 画面で見られます。作業記録ごとのカード、人の判断待ち（関門・駆動役の確認待ち・依頼の未回答の質問）、設計とテストの閲覧、配備の記録が並び、作るものの決定・画面の承認・配備の承認は画面のボタンから記録できます（配備の承認は記録するだけで、配備はしません）。待ち受けは 127.0.0.1 だけで、止めるには Ctrl+C。詳しくは[案件の board の使い方](harness/operations/PROJECT_BOARD.md)。

## 7. 2 人以上で進める

2 人が別々に要求を足すと、同じ番号が 2 人に配られる事があります。合わせた後も git は衝突と言わず、同じ番号の別の要求が両方残ります。道具が見つけて直すので、手で番号を書き換えないでください。AI に「番号の重なりを直して」と頼んでも同じです。

共有の枝に合わせる直前に、上から順に打ちます。

1. 取り込む: `git pull --no-rebase origin main`（共有の枝の名前が違えば読み替えます）。`docs/product/requirements/表示/` がぶつかったら、`node tools/harness.mjs requirements views --tier 2 --write`（段 3 の案件は 3）で作り直し、`git add -A` をしてから commit します（表示は道具が作る物。`番号の記録.json` は衝突しない設定です）。
2. 確かめる: `node tools/harness.mjs requirements renumber`。重なっていなければ「番号の重なりはありません。」と出ます。あれば、振り直す番号と書き換える行が出ます（まだ書きません）。
3. 書く: `node tools/harness.mjs requirements renumber --write`。commit して push します。

- 動かすのは、共有の枝（remote の既定の枝）にまだ無い側の要求です。決められない時は 2 つの文書を見せて止まるので、後から足した側を `--move <文書>` で選びます。範囲の書き方（AC-05〜08）が動かす番号に掛かる時も止まるので、1 つずつの番号に書き直します。
- 書き換えた行は `rewritten`、ほかの文書に残る古い番号は `remaining` に出るので、AI が読んで直します。承認済みの要求を動かした時は、承認を取り直します。
- 重なりは `npm run harness:check`（案件の CI も回します）が番号と 2 つの場所を言って失敗し、次の会話の開始時にも AI に 1 行で伝わります。GitHub の画面で「衝突」と出た時も、手元で 1〜3 を打って push します。
- 3 の後に共有の枝が進んだら、1 からもう一度打ちます。別の PC の未共有の番号は道具から見えないので、最後は `npm run harness:check` が受けます。

## 8. 改善と更新

失敗を最小の再現例にし、注意書きよりテスト・schema・hook・generatorへ変換します。同じgolden tasksを各providerで3回以上評価。未実行を成功扱いせずsecurity退行や欠けた評価があれば昇格しません。

`release create`で配布snapshot、`update plan`で差分、`update apply --yes`で適用します。下流変更はconflict、backupも残します。`docs/product/`、案件コード、`work/`、ローカル設定はupdaterの所有外。自動pushやPR作成はせず、人が差分をレビューします。

提供者はrelease作成時に `--stamp-template` を指定し、元のファイルhashを持つ `harness/base-release.json` をテンプレートに含めます。初回setupがこれを `.harness/installed-release.json` に登録し、更新後の再setupでは戻しません。案件側の現在のファイルから基準を作り直すことは禁止です。旧テンプレートで基準が無い場合は元releaseのmanifestを明示して登録するか、conflictを個別レビューします。

詳細は [CLI reference](harness/operations/CLI_REFERENCE.md) と [検証・制限](harness/operations/VALIDATION_STATUS.md)。hooksは強制的なsecurity境界ではありません。OS隔離、最小権限、branch保護、CI、GitHub Environmentを併用します。
