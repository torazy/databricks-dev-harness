# コマンド一覧（エージェント用）

0.9.0で編集前の届け出（`change record/current/list`）は廃止した。製品ファイルの編集・テスト実行の前に登録は要らない。記録は作業記録（`session checkpoint`）か作業ログ（`log`）に残す。3件を超える変更（シェルでの改名・移動を含む）は、開いている作業記録があればその作業記録へ `session checkpoint` で残す（`log` では済まない）。作業記録が無ければ `log` でよい（[FOLLOWUP_CONTROL](FOLLOWUP_CONTROL.md)）。

```text
node tools/harness.mjs log --summary "列幅を120pxから160pxへ変更。画面で確認" --file apps/sales/src/SalesTable.tsx
```

ローカル更新入口（0.6.0）: 取得したハーネスの実行器を案件に向けて使う。`node LOCAL_FOLDER/tools/update-harness.mjs plan --source LOCAL_FOLDER --target 案件`、確認後に同じ実行器で `apply --plan PLAN_PATH --yes --target 案件`。案件の中の実行器は、新しい版で増えた管理対象を知らず計画で止まるので使わない。対象は初期化済み案件（`--target` を省くとcwd）。保持指定は不要。`apply` の成功後は更新後検査が自動で走り、更新レポートを案件の `work/evidence/harness-updates/<更新ID>.md` と `.json` に書く。終了コードは 0（成功。未確認はあってよい）、3（更新は済んだが検査に不合格あり。applyの成功は取り消さない）、1（計画の競合）、2（停止）。`verify --plan PLAN_PATH [--target 案件]` はapply済みの計画から検査とレポートを作り直す（旧版の実行器で更新した案件向け）。旧版からの起動・競合・復旧・検査の項目は[安全な更新手順](SAFE_LOCAL_UPDATE.md)を参照。

品質契約: `node tools/harness.mjs delivery check --contract work/quality/FEATURE.json --phase design|verify` は読取専用の参考診断。`delivery hashes --contract ...` はbasis/review hashの計算。終了0でも実行や業務受入の証明ではない。[形式と運用](DELIVERY_ASSURANCE.md)を参照。agentが日本語で観点と結果を説明し、利用者にJSON編集を求めない。

テスト仕様書: `node tools/harness.mjs testspec check|contract|plan|report|coverage|draft` は `docs/product/tests/<機能名>-テスト仕様.md`（形 2）と要求ごとの `docs/product/tests/REQ-NN-<題>-テスト仕様.md`（形 3。`testspec draft --id REQ-NN` で作る）を正本に、検査・品質契約の `testCases` の生成・改修の大きさ別の計画（小|中|大）・実行結果のレポート（承認者向け／開発者向け）・製品全体の網羅・既存テストからの逆起こしを行う参考記録。終了 0 / 1（指摘・空きあり）/ 2（引数・読取の失敗）。引数と形式は[テスト仕様書の使い方](TEST_SPECIFICATION.md)。

設計書の作り直し: 旧形式（front matterに `doc_format: 2` が無い）の設計書を新しい形にする時に使う。ハーネスの更新の中では使わず、更新の後に別の作業として行う。手順・前提・承認のやり直しは[設計書の作り直し](DOCUMENT_REFORMAT.md)。

```text
node tools/harness.mjs docs reformat-plan [--out <フォルダー>] [--doc <path>…]   # before/・inventory.json・対応表.md を work/evidence/ の下の新しいフォルダー（既定 work/evidence/<YYYY-MM-DD>-設計書の作り直し/。日付はローカル日付。既にあれば拒否）に書く。docs/product/ は変えない
node tools/harness.mjs docs reformat-check --plan <フォルダー> [--json]          # 写しの hash・対応表・移した先・作り直した文書の形を照合。すべて満たす時だけ終了 0、満たさない項目があれば一覧を出して終了 1
```

照合の要点: 見出しの移した先は `path#節` だけ（節の文字を変えたら「理由・備考」が必須）。表のキーは移した先にキーの文字列が、受入条件は旧と同じ本文（空白の違いは無視）が要る。`path` だけの移した先は「変更の履歴」と質問台帳の節の外を探し、質問台帳の節を指せるのは質問 `Q-xx` だけ。同じ文字の見出しが複数ある節は指せない。両方のコマンドは、承認待ち（`gate_status: pending`）の作業記録があると警告に一覧を出す（終了コードは変えない）。照合するのは inventory の項目だけで、箇条書き・説明文などは独立レビューが確かめる。

要件定義の形 3 への移行: 旧形式・形 2 の要件定義を形 3（`doc_format: 3`）の正本の組へ移す時に使う。利用者が了承した時だけ、ハーネスの更新の中では使わず、更新の後に別の作業として行う。凍結中・進行中・依頼の記録の無い要件定義は移さない。手順・了承・書き直しの決まり・確定の後の承認のやり直しは[要件定義を形 3 の正本の組へ移す](REQUIREMENTS_MIGRATION.md)。

```text
node tools/harness.mjs docs migrate-plan [--out <フォルダー>] [--doc <path>…] [--design <path>…]   # before/・inventory.json・対応表.md・ID の対応.md・了承の一覧.md（形 3 の組が無ければ組の下書きと番号の記録も）を work/evidence/ の直下の新しいフォルダー（既定 work/evidence/<YYYY-MM-DD>-要件の形3への移行/）に書く。docs/product/ は変えない。番号の重なり・定義の無くなる ID・上限を超える番号・読めない審判の記録で止まる
node tools/harness.mjs docs migrate-check --plan <フォルダー> [--tier 2|3] [--json]   # 写しの hash・対応表・移した先・受入条件の本文・出どころ・front matter・形 3 の点検を照合（書かない）。すべて満たす時だけ終了 0、満たさなければ一覧を出して終了 1
node tools/harness.mjs docs migrate-apply --plan <フォルダー> [--tier 2|3] [--json]   # 照合が通った時だけ確定（依頼の記録の段・作るものの承認の受領証の取り消し・承認待ちへ戻す・移行の作業記録と計画への結び直し）。照合が失敗すれば何も書かない
```

`node tools/harness.mjs check` は役割のフォルダーの設計書の形も確かめる。新しい形（`doc_format: 2`）の文書の誤り（変更の履歴の節・見出し・日付・位置、役割の図と表の節、図の種類、閉じていない囲み、ディシジョンテーブルの列、理由の無い `該当なし`）は指摘になり失敗する。旧形式の件数と、本文の経緯らしき記述（日付付きの箇条書き・「から変更」など）は stdout の警告だけで、終了コードは変えない。

審判: `node tools/harness.mjs verdict init|check add|check remove|run|status|revise --session ID` は、accepted 要件の受入条件ごとに検査コマンド（argv）を登録し、合否を検査の終了コードだけで `work/verdict/ID.json` に記録する。検査ファイルは `check add` の前に置く（`argv` 中の案件内の path の形のファイルが無ければ拒否）。`verdict run [--task ID] [--ac AC-01]` は fail ありで終了 1、拒否・stale・drift（承認で固定したファイルが変わった）で 2。`verdict run --expect-fail` は全件 fail を確かめて `baseline` を書く（AC ごとの記録を持ち、検査と検査ファイルが変わっていない AC は走らせずに前回の確認を引き継ぐ。報告の `ran` / `carried`）。要件が変わった後は `verdict init --reset`（承認済みなら先に `revise`）。人の関門は判断の頁で人が確かめて答える `approval create --gate verdict-contract --via board|chat`（下の「関門の承認」。承認後は要件・テスト仕様・ベンチマーク・検査ファイルを hook が凍結し、`check add / remove` を拒否。変えるなら `verdict revise --reason`）。検査の種類として `benchmark run --spec PATH --profile P --warehouse W [--min-pass 0.8] [--fixture DIR]`（正解 SQL と対象 SQL の結果集合の比較。合格率未満で 1、失敗で 2）と `expect run --pipeline 名前またはID --profile P --warehouse W [--max-failed 0]`（Lakeflow expectations の `failed_records` 合計。上限超えで 1、update 無しで 2。読むだけ）がある。形式・凍結・task の done との順序・未確認の事項は[審判の使い方](VERDICT.md)。`verdict run --cwd DIR` は検査の argv を DIR で起こす（verdict JSON・承認・drift・`result`・ログは本線のまま。DIR は案件の中の既存フォルダーだけで、外・存在しない path・ファイルは拒否。`--expect-fail` とは併用できない）。DIR が root 以外の時に記録した result は `cwd` 付きになり、task の done と依存の確認では pass と数えない（本線で `--cwd` なしで回し直す）。drive の worktree の審判は同じ検査を記録しない run で回す。

駆動役: `node tools/harness.mjs drive --session ID [--provider claude|copilot|vscode] [--max-usd N] [--max-ai-credits N] [--max-iterations N] [--max-wall-minutes N] [--max-parallel N] [--once] [--dry-run]` は、作るもの（`product-intent`）と審判（`verdict-contract`）が承認済みの session の task を、依存順に無人で回す（touches が交わらない task は `--max-parallel`（1〜4、既定 2）まで同時に。依頼の枝への merge から review-context までと、seal から done・片付けまでは 1 本ずつ。独立 reviewer はその外で並行に走る）。task ごとに `tmp/worktrees/<TASK>` の worktree で implementer を起こし、`verdict run --task T --cwd <worktree>` と同じ検査（と回帰）を審判の記録（`work/verdict/<S>.json`）に書かない形で回し（記録しない run。報告の形・終了コードは同じで、ログは本線の `work/evidence/verdict/`、根拠は出来事 `verdict`・`regression` に残る）、合格した実装だけを依頼の枝へ merge し、merge の後に本線（`--cwd` なし）でその task と done 済みの task の AC を回し直して記録に書いてから、別プロセスの独立 reviewer の受領証で done にする（done と依存の根拠は merge の後の本線の審判の結果だけ）。全 task が done になると全件の `verdict run` と統合契約を確かめ（局面 F）、人の確認待ち（`awaiting-human`）で止まる。終了コードは 0（局面 F に合格して人の確認待ち、または `--dry-run` / `--once` の正常終了）、1（止まって人へ。理由コード付き）、2（引数・読み取りの失敗）。止まる理由の例: `prerequisite`（承認・git・task の前提が欠けた）、`nothing-runnable`（進められる task が無い）、`retry-limit`（同じ task が 3 回 fail）、`provider-exit`、`hook-deny`、`frozen-changed`、`touches-outside`（ファイルの glob を宣言した task の枝が宣言の外のファイルを変えた。審判と merge の前に止まり、task は `blocked`）、`verdict-stale`、`merge-conflict`、`budget-iterations`・`budget-wall`・`budget-ledger`、`design-heading-missing`（終わっていない task の設計書に task ID か AC を本文に含む見出しが無い。起動の前の前提検査で見る）、`too-many-artifacts`、`post-merge-verdict`（merge の後の本線の審判が不合格。task は `blocked`）、`review-unusable`（reviewer の出力が 3 回とも使えない）・`seal-failed`（受領証を作れない）・`reviewer-modified`（reviewer が review worktree の `work/` の外を変えた・review worktree で commit や checkout をした・reviewer の間に新しい枝ができた（`git switch -c`、切り替えない `git branch`、作ってから detached に戻したものも。本線の枝と、drive の状態にある（この drive が扱っている・前回から引き継いだ）task のうち reviewer の起動の時点で終わっていない（`done`・`cancelled` でない）ものの `drive/<TASK>`（並行の lane が作る・消す。状態にまだ無い task の名前の枝は数える）は数えない。起動の時点で終わっていた task の名前の `drive/<TASK>` と、reviewer の対象の task 自身の `drive/<TASK>`が新しくできたら数える）・review worktree で既にある枝に切り替えた・reviewer の間に既にある枝を動かした・消した（本線の枝と、drive の状態にある task のうち reviewer の対象の task 以外の `drive/<TASK>` は、終わった task のものも数えない。対象の task 自身の `drive/<TASK>` は数える）・reviewer の間にタグ（`refs/tags`）を作った・動かした・消した（drive はタグを作らないので、どのタグも数える）・reviewer の間に本線の `work/` の外が変わった。新しくできた枝は review worktree を消しても repo に残るので、停止の文言のとおり `git log <枝>` で中身を確かめ、要らなければ `git branch -d <枝>` で消す。`-d` が拒む（本線に無い commit がある）時は消さずに残し、捨てるかは人が決める（強制削除は案内しない。名前に英数字と `/._-` 以外を含む枝はコマンドの形で示さない）。既にある枝への切り替えは、前からある枝なので削除を案内しない。動いた枝は停止の文言に元の commit と今の commit を示す。消えた枝は停止の文言のとおり `git branch <枝> <元の commit>` で作り直せる（名前に英数字と `/._-` 以外を含む枝はコマンドの形で示さない）。どちらも戻すかは人が決める。タグの変化も review worktree を消しても repo に残り、停止の文言に、作ったタグは今の値、動いたタグは元と今の値、消したタグは元の値を示す。どうするかは人が決める（強制の操作は案内しない）。drive は枝・タグを消さない・戻さない。本線の `work/` の外の変化は、他の task の本線の審判が ignore されない副産物を残しても止まるので、そういう副産物は `.gitignore` に入れる。reviewer が非 0 で終わった時も先に review worktree の HEAD・枝・`work/` の外を見て、変化があれば `provider-exit` ではなく reviewer-modified にし、元の停止（`provider-exit` とその文言）を停止の文言に残す。本線の変化が reviewer の他の停止（`provider-exit` など）や fail と重なった時は、元の停止のコードと文言（fail は要約と所見）を停止の文言と出来事 `mainline-modified` の `replaced` に残す。いずれも task は `blocked`）、`dependency-stale`（drive の中の task の遷移で依存先の受領証の検査が通らない。記録を commit して終了 1）、`phase-f-verdict`・`phase-f-integration`、`vscode-handoff`。implementer の枝が task の設計書を変えても `frozen-changed` で止まる。merge の後に止まった時は、drive が記録を commit してから worktree と `drive/<TASK>` の枝を片付ける。人が原因を直し、task が `blocked` なら `ready` に戻して同じ drive を打つと、implementer を起こさずに本線の審判と独立レビューから再開する（試行の番号・レビューの回は前回の続きで、既存の証拠・review を上書きしない）。git などの想定外の失敗は状態に `error` を残して終了 2。状態は `work/drive/<S>.json`、出来事は `work/drive/<S>.jsonl`（`drive` だけが書き、AI の直接編集は hook が止める）。provider の起動引数は canary で実 CLI を起こして分かった事実に合わせてある（2026-11-05、Windows、Claude Code 2.1.318 / GitHub Copilot CLI 1.0.105、試験用の案件）。確かめたこととまだ確かめていないことは provider の互換性の文書にある。Copilot で `--max-ai-credits` を省くと 30（Copilot CLI の最小値）を予約して渡し、copilot の時に 30 未満を渡すと起動の前に拒む。流れと止まった時の戻し方は[タスクと現在地の運用](TASK_VISIBILITY.md)、起動引数は[provider の互換性](PROVIDER_COMPATIBILITY.md)、順序は下の「Bounded loop」の節。

通常はユーザーではなくエージェントが操作します。以下は1行コマンドです。Windowsでbashの `\` 継続を使わないでください。

コマンドごとの説明: `node tools/harness.mjs <コマンド> [<2 語目>] --help`（`-h` も同じ。例 `intake --help`、`session checkpoint --help`）で、そのコマンドの行だけが出ます（終了コード 0。コマンドの本体は動かず、何も書きません）。`--help` はコマンドのすぐ後に書きます。旗（`--` で始まる語）の直後に書くと、説明か旗の値かを見分けられないので、何も実行せずに終了コード 1 で断ります。全体の説明は `node tools/harness.mjs --help`。

## 案件を作る（new-project.mjs）

ハーネスを置くフォルダー（clone・ZIP展開先）のCLIで、まだ無いフォルダーに案件を作る。ハーネスのフォルダーでは開発せず、案件のフォルダーで開発する。案件の中の `tools/new-project.mjs` は使わない（ハーネスのフォルダーでないと止まる）。

```text
node <ハーネスを置くフォルダー>/tools/new-project.mjs --target <案件を作るフォルダー> [--name <案件名>]
node <ハーネスを置くフォルダー>/tools/new-project.mjs --help
```

- `<ハーネスを置くフォルダー>`: ハーネスを取得して置いた場所（例 `D:/tools/databricks-dev-harness`）。取得先は検証済みの配布版であること（`--source` は取らず、この script のある所を取得先にする。配布物の `<版>/files/tools/new-project.mjs` から起動した時は、`manifest.json` のある `<版>` を取得先にする）。
- `--target <案件を作るフォルダー>`: まだ無いフォルダー（例 `D:/projects/sales-operations`）。親のフォルダーが無ければ作る（始める前の確認をすべて通った後、[1/3] の中で作り、作ったことを表示する。リンクを通る場所・親がファイルの時は作らずに止まる）。ハーネスのフォルダー自身・その内側・外側は不可（配布物の形 `<版>/files/tools/new-project.mjs` から起動した時は、`<版>` を置いたハーネスのフォルダーとも比べる）。
- `--name <案件名>`: 英小文字で始め、英小文字か数字で終わる、英小文字・数字・ハイフンの1〜63文字（例 `sales-operations`）。省くと `--target` の最後のフォルダー名。
- 3段を順に行う: [1/3] 案件のファイルを作る（`create-project` と同じ）、[2/3] 案件のフォルダーで `node tools/harness.mjs setup --project-name <案件名> --skip-agent-skills`（同梱Skills。外部に接続しない）、[3/3] 案件のフォルダーで `npm ci --ignore-scripts --no-audit --no-fund`。
- 終了コード: 0（3段とも成功。案件のフォルダーと次にすること（そのフォルダーを Claude Code か GitHub Copilot で開く、日本語で依頼する、接続は後でsetup、更新は[安全な更新手順](SAFE_LOCAL_UPDATE.md)）を表示）、2（停止）。始める前の確認で止まる時は何も書かない: 案件を作るフォルダーが既にある（空でも）、ハーネスのフォルダーと重なる、案件の中の配布物の写し（`.harness/updates/sources/` の下など）から起動した、取得先が配布版でない、名前が規則に合わない、未知の引数・同じ旗の重複・値の無い旗、`--profile`・`--host`、親（か、その上）がファイル、リンクを通る場所。取得先の検証も親のフォルダーを作る前に行う。親のフォルダーを作った後に [1/3] で止まった時（作っている間に別のものが同じ場所を作ったなど）は、作った親のフォルダー（中は空）を済んだこととして表示する。setup・`npm ci` の段で止まった時は、済んだ段・止まった段・理由・次に打つコマンドを日本語で表示する（作ったファイルは消さない。同じ `new-project.mjs` をやり直すとフォルダーが既にあるので始める前の確認で止まるため、表示されたコマンドで続ける）。
- しないこと: GitHub・Databricksへの接続（`--profile`・`--host` は受け付けない）、ハーネスのフォルダーへの書き込み、既にある案件の作り直し（更新は[安全な更新手順](SAFE_LOCAL_UPDATE.md)）、アプリの依存の導入。
- Databricksへの接続は、作った後に案件のフォルダーで `node tools/harness.mjs setup --project-name <案件名> --profile <プロファイル名> --host <ワークスペースのURL>`。

個別に打つ方法（途中の段からやり直す時など）。値は上と同じ:

```text
node <ハーネスを置くフォルダー>/tools/create-project.mjs --source <ハーネスを置くフォルダー> --target <案件を作るフォルダー> --name <案件名>
cd <案件を作るフォルダー>
node tools/harness.mjs setup --project-name <案件名> --skip-agent-skills
npm ci --ignore-scripts
```

`create-project` はファイルの生成だけで、setup・依存の導入・認証・GitHub作成・Databricks配備を行わない。中断・失敗の扱いは[新規案件の作成](NEW_PROJECT.md)。

## Intake / 人の判断

API/分析/MLなど全対象の具体例は[PLATFORM_PLAYBOOK](PLATFORM_PLAYBOOK.md)へ。対象を複数発見し、必要な質問/公式技能/検証をintakeへ渡せます。分類は承認ではありません。

```text
node tools/harness.mjs workload list
node tools/harness.mjs workload resolve --prompt "UI不要のApps REST APIとLakebase"
node tools/harness.mjs route --prompt "まず要件を議論したい" --intent define
node tools/harness.mjs intake create --title "受注API" --summary "合意前の要求" --workload api --workload lakebase
npm run scaffold -- plan --kind api --name orders-api
npm run scaffold -- plan --kind analysis --name demand-exploration
```

`--workload`の繰返しは完全な明示選択、`--without`は除外です。`scaffold --name` はコードの出力先の名前で、英小文字・数字・`-` だけを使います（文書の名前ではありません）。API/analysis生成物はtests/fixtures内の非deploy契約で、profile不要。実装用runtime・DB・Databricks環境は承認後に別途整えます。

```text
node tools/harness.mjs intake create --title "受注更新" --summary "毎日取り込み再実行可能にする" --source docs/product/intake/受注更新の依頼メモ.md
node tools/harness.mjs intake show --id INTAKE_ID
node tools/harness.mjs intake answer --id INTAKE_ID --file docs/product/intake/INTAKE_ID/answers.json
node tools/harness.mjs intake answer --id INTAKE_ID --question Q-01 --answer "運用担当の照合作業を短縮する" --via chat --quote "運用担当の照合作業を短縮する、でお願いします。"   # 1 件だけの時の控え（AI の案は --via agent）
node tools/harness.mjs intake approve --id INTAKE_ID --via chat --quote "この内容で承認します。"
```

`intake answer` の答えは、JSON のファイル（依頼の記録のフォルダー `docs/product/intake/<ID>/` の直下の `.json`）に書いて `--file` で渡します。人の答えの文をコマンドの行に載せないための形で、何件でも 1 回で記録します。

```json
{ "rows": [
  { "question": "Q-01", "answer": "運用担当の照合作業を短縮する", "quote": "運用担当の照合作業を短縮する、でお願いします。" },
  { "question": "Q-06", "answer": "資料・調査から AI が埋めた案", "via": "agent" }
] }
```

- 行の欄は `question`・`answer`（どちらも必須）・`quote`・`via`・`actor`。`quote` のある行は `chat`（`via` を省けます）、`quote` の無い行は `"via": "agent"` が要ります。ファイルは編集の道具で書きます（Bash のヒアドキュメントで書くと承認の問いになります）。人の言葉の中の `\` と `"` は、JSON の決まりで `\\`・`\"` と書きます。
- 全部の行を確かめ、全部の引用の照合が通った時だけ、台帳を 1 回で書きます。1 行でも断られたら台帳は変えず、断られた行の番号と理由を全部出します（ファイルを直して同じコマンドを打ち直します）。
- 記録できたら、道具が答えのファイルを消します（出力の `file.deleted`。消せなかった時は理由を出し、記録は成功のままです）。台帳の行には引用の種類 `quoteKind`（`full` 全文・`line` 1 行・`sentence` 文 1 つ・`sentences` 続いた文）が残ります。
- 1 件だけの時は、上の 2 行目の旗の形（`--question`・`--answer`・`--via chat --quote`。AI の案は `--via agent`）でも記録できます。`--file` と答えの旗は一緒に書けません。

答えと承認には、だれの言葉かを示す経路（旗の形では `--via`、答えのファイルでは行の `via`）を付けます。下の `--quote`・`--answer` の決まりは、答えのファイルの行の `quote`・`answer` にも同じく当たります。

- `--via chat`: 人が会話で言った言葉。`--quote` には今の会話の人の発言 1 件の全文か、その中の 1 行（箇条の 1 項目）全体か、文 1 つ全体か、同じ行の中の続いた文のまとまり（最初の文の頭から、最後の文の終わりまで）をそのまま渡します（言い換え・要約・文の一部・文の途中から始まる引用・文の途中で終わる引用・間の文を飛ばした引用・行をまたぐ引用は断られます）。人の答えが箇条書きなら、その行全体か文 1 つを引きます（行頭の `1.`・`-`・`・`・`①` などの印は付けても外してもかまいません。1 行に `1. … 2. …` と項目が並ぶ時は、項目 1 つ分の続いた文をまとめて引けて、項目の番号の印は付けても外してもかまいません）。`--answer` は、その人の発言に含まれるか、人が答える直前に AI がその問いの ID を添えて案として示した文の全体（ID の直後から次の問いの ID の手前までの案の本文の全体か、その中の文の全体）でなければ断られます（文の一部は通りません）。AI の案は 1 行ずつ「Q-20 の案: 答えの文」の形で人に見せます（太字・表でもかまいませんが、問いの ID と案は同じ行に書き、ID と「の案」の間に語を挟みません。要約は「Q-20（端末）の案:」のように括弧で書きます）。包括の了承（「承認します。」など）で記録できるのは、問いの ID の行で示した案だけで、問いの文そのもの（全体か、句読点で区切った 1 区切りの全体）や問いの形の文は答えになりません。`--actor` は任意の表示の名で、本人確認ではありません。人への問いは会話の文で行います。質問の道具（選択肢の画面など）の答えは道具の結果として記録されるので、`--via chat` で引けません。
- `--via agent`: 依頼・資料・調査・推測から AI が埋めた案。記録の actor は `agent` になります。AI が調べる問い（`intake show` の agentInvestigations）はこれで答えてよく、人の判断の問い（humanDecisionTopics）は、これだけでは承認が通りません。
- `--via board`: board のボタンだけが使います。人も AI も手では打ちません。

人の判断の問いは、人が言った言葉か、人に見せて了承された案だけを人の答えにします。資料・推測で埋めた物は `--via agent` の案として記録し、承認の前にまとめて人に見せ、人の 1 回の了承の原文（`--via chat --quote`）でそれぞれを記録し直します。`intake approve` は、人の判断の問いが人の経路で答えられていない間は断り、人に聞く問いの ID を出します。承認の時には記録済みの `chat` の答えを、答えを記録した会話の記録と照らし直すので、その記録が消えた時・provider を替えた後・別の PC では断られます。その時は前の答えをまとめて案として見せ、人の 1 回の了承で記録し直します。承認の `--via chat --quote` は、答えを記録した後に人が言った言葉を引きます。駆動役やループの無人の実行では `--via chat` は使えません。`--evidence` は任意の補足として受け付けます。

日本語titleだけでも作成可能。文書の名前は `--title` から付きます（例: `受注API-要件定義.md`）。`--name` は日本語の業務名で、同じ題名とぶつかる時だけ渡します。英字のスラッグにしません（題名が日本語なのに `--name` が日本語の文字（かな・漢字）を含まなければ、文書を作らずに止まります）。名前の決まりは [DOCUMENTATION_STANDARD](DOCUMENTATION_STANDARD.md) の「文書の名前」。資料はrepo内・許可拡張子・50MB以下。material questionsに回答し、feature固有の受入条件をrequirementに定義してから承認します。形 2 の `intake approve` が固定する文書（`artifactHashes` に sha256 を入れ、frontmatter を `accepted` にする）は、その機能の要件定義・機能設計と、新しい依頼ではベンチマーク（`docs/product/requirements/<機能名>-ベンチマーク.md`）です。ベンチマークの無い旧形式の依頼は要件定義・機能設計の 2 件のまま。承認の時に表の中身は検査しません（中身は審判の `benchmark run` が見ます）。資料からの回答と人の決定を区別し、エージェントが本人を名乗って承認してはいけません。

### 形 3 の要件（段 2・3 の依頼）

段 2・3 の依頼は、要件を形 3（`doc_format: 3`）の正本の組（`docs/product/requirements/`。製品に 1 組）にします。`--tier` を省くと、案件の `docs/product/requirements/` に形 2 か旧形式（`doc_format` の無い物）の要件定義（`*-要件定義.md`）がまだ無ければ段 2（形 3）で作り、ある案件（既存の案件の続き）では今までどおり形 2 で作って形 3 へ移す提案の 1 行を出します（移すのは利用者の了承の後。[REQUIREMENTS_MIGRATION](REQUIREMENTS_MIGRATION.md)）。段 3 は `--tier 3`、段 1（小さな修正）で形 2 を明示する時は `--tier 1` を付けます（`--tier 1` は依頼の記録に段を書きません）。進め方は `define-work` の「形 3 の要件定義」。段 2・3 の `intake create` は依頼の記録と作業記録だけを作ります（骨子の段）。骨子の合意の後の `intake expand` が、依頼の要約から最初の要求の文書 `要求/REQ-01-<題>.md` を作り、依頼の問いのうち人に聞く物を `30-未決` の行（答える人は「依頼した人」。目的と範囲は骨子の合意で閉じるので行にしません）にし、非機能の 12 の観点の行を作ります。

```text
node tools/harness.mjs intake create --title "受注管理" --summary "受注の登録と出荷の連携" --tier 2
node tools/harness.mjs intake brief set --id INTAKE_ID --file docs/product/intake/INTAKE_ID/answers.json
node tools/harness.mjs intake brief show --id INTAKE_ID
node tools/harness.mjs intake brief outline --id INTAKE_ID --file docs/product/intake/INTAKE_ID/outline.json
node tools/harness.mjs intake brief outline --id INTAKE_ID --show
node tools/harness.mjs approval page --session SESSION_ID --gate brief --write
node tools/harness.mjs approval create --session SESSION_ID --gate brief --via chat --from-reply
node tools/harness.mjs intake expand --id INTAKE_ID
node tools/harness.mjs requirements id --kind REQ --count 3
node tools/harness.mjs requirements new --unit 受注 --title "出荷の前に受注を取り消せる"
node tools/harness.mjs requirements views --tier 2 --write
node tools/harness.mjs requirements check --tier 2
node tools/harness.mjs requirements import --tier 2 --file 書き出し.json
node tools/harness.mjs intake question add --id INTAKE_ID --question "取消は誰が行うか" --owner human --issue ISS-03
node tools/harness.mjs intake approve --id INTAKE_ID --via chat --quote "この内容で承認します。"
node tools/harness.mjs design new --id FN-01 --title "受注の取消" --session SESSION_ID
node tools/harness.mjs testspec draft --id REQ-01
```

- `requirements id --kind G|REQ|BR|NF|FN|UI|RP|BT|IF|DATA|EX|ISS|Q|AC [--count N]`: 正本に行を足す時の採番。配った番号を `docs/product/requirements/番号の記録.json` に残し、消した番号を採り直さない。正本の組がある案件だけ。
- `requirements id --kinds G=1,BR=2,FN=3`: 複数の種類の番号を 1 回で採る（種類=数をカンマで区切る。数は 1〜50、同じ種類は 1 回）。出力は 1 行の JSON（`ids` が種類ごとの番号の配列）。`--kind`・`--count` と一緒には指定できない。
- `requirements renumber [--write] [--move <要求の文書>]`: 別々の枝で足した要求を合わせて番号が重なった時（`npm run harness:check` が知らせる）に、片方の要求の文書の番号を振り直す。今の組に重なりがある時だけ働き、既定は計画を見せるだけで、`--write` で書く。動かすのは、共有の枝にまだ無い側の要求の文書。共有の枝は、取得済みの remote の既定の枝（`<remote>/HEAD`。無ければ `<remote>/main`、`<remote>/master`）で、作業の枝の upstream は見ない（見た枝は `shared`）。2 つ以上の文書が共有の枝にある・どれも無い・既定の枝が分からない時は、2 つの文書を `undecided` に出して終了 1 で止まり、`--move` で動かす側を選ぶ。範囲の書き方（`AC-05〜AC-08`・`AC-05〜08`。`〜`・`～`・`~`・`-` でつなぐ形）が動かす番号に掛かる時も、書かずに文書と行を `undecided` に出して止まる（1 つずつの番号に書き直してから打ち直す）。書き換えるのは、動かす要求の文書の中（番号・受入条件・ファイル名）と、名前の頭が同じ番号で題も同じファイル（要求ごとのテスト仕様など）。書き換える行は `rewritten`（文書・行番号・前後の文）に出す（相手の要求を指して書いた引用やコードの塊も書き換わるので、読んで確かめる）。ほかの場所に残る古い番号は `remaining`（文書・行）に出す。承認の受領証の範囲にある要求を動かす時は `approvals` に出し、承認の取り直しが要る事を言う。新しい番号は、採番と同じく、今の文書・番号の記録・手元の枝・取得済みの相手の枝・ほかの作業場所の最大の次から採る。表の行・同じ文書の中の重なりは書き換えず、場所を出す。書き込みの途中で失敗した時は、元の中身と名前と番号の記録に戻す。番号の記録に合わせた時の印が残る時は、`--write` で大きい方の番号に書き戻す。
- 採番（`requirements id`・`requirements new`・`requirements fill`・`intake create`）は、番号の記録がある案件では、手元の枝・取得済みの相手の枝・同じ PC のほかの作業場所の番号の記録も読み、その最大の次から配る（ネットワークには出ない。読めない時は今の作業場所の番号だけで採り、その事を 1 行で言う）。`docs/product/requirements/番号の記録.json` は `.gitattributes` の `merge=union` で合わせ、同じ種類が 2 行ある時は大きい方を読む。
- `requirements fill --file docs/product/intake/<依頼>/fill.json [--tier 2|3]`: 展開（`intake expand`）の直後の雛形の行を、1 つのファイルで渡して埋める。ファイルは `{ "tables": [{ "doc": "21", "table": "機能", "columns": ["機能", "印"], "rows": [["訂正の登録", "@登録"]] }], "texts": [{ "doc": "00", "section": "受け入れの方法", "text": "…" }], "fields": [{ "doc": "要求", "目標": "@目標", "優先度": "高" }] }` の形（表ごとに列の名前を 1 回書き、行を並べる）。番号は仮の印（`@名前`）で書き、道具が全部の検査の後に採って置き換える（`@依頼` は「依頼 <依頼の ID>」、字の @ は `@@`）。書かなかった列には決まった値（出どころ「AI の提案」・状態「提案」など）が入り、出力の `defaults` に出る。受入条件の末尾の「（要求: …）」と、要求の文書の `機能` の欄は道具が書く。置き換えるのは雛形の行（「未確定」の行）だけで、雛形の行の無い表は `"add": true` を書いた時だけ表の終わりに足す。状態は「提案」「合意待ち」だけ。誤りは 1 回で全部返り、その時は文書も番号の記録も変えない（ファイルは消さない）。通ると、表示を作り直し、点検の結果と次の手（回答の画面を渡す `tell`）を 1 回で返し、ファイルを消す。同じ入力の 2 回目は「済み」で何も変えない（今の文書の点検に抜けがあれば、残りと次の手を返し、終了コードは 1）。書けるまとまりの文書と要求の文書は、その依頼の物だけ（ほかのまとまりの文書は断る）。全体の文書に足す行が、承認済みのまとまりの承認を要確認にする時は、書かずに断る。目標と測り方・機能・受入条件の行は 0 件にできない。展開の出力の見本（`fillExample`。AI が書く表の名前と列が全部出る）の字がそのまま残っている入力は断る（残っている所を全部返す）。使わない表は `"rows": []` と書いた時だけ雛形の行を消す（`defaults` に出る）。入力に無い表は触らず、雛形の行が残っていれば点検（`template-row-left`）が言う（その表だけを書いた入力を、`"add"` なしでもう 1 回渡せる）。表の名前が頭だけ合い、その文書で 1 つに決まる時は受ける。表が無い時の誤りには、その文書の表の名前が並ぶ。今ある「機能とデータの対応」に足す時（`"add": true`）は、使う今のデータの列（見出しの字・ID・名前）と新しいデータの列（`"@印 名前"`。見出しの右に足す）だけを書けばよい。承認済みのまとまりの機能の行は空欄の列が増えるだけなので、その承認は要確認にならない（承認済みの機能を書いた行を足す入力は断る）。出どころを人の言葉（`@依頼`・依頼や問いの ID）で入れた行は、出力の `fromRequest` に並ぶ（人の言葉の無い行は、AI の提案・提案に直す）。承認済みの依頼・骨子の合意と展開の前の依頼では使えない。後の直しは、行を 1 つずつ編集し、`requirements views --write` と `requirements check` を打つ。
- `docs/product/intake/<依頼>/fill-record.json`: `requirements fill` が書く記録（入れた入力の印 sha256・時刻・書いた文書）。同じ入力を 2 回入れないために使う。手で直さない・消さない（読めない時は `requirements fill` が断るので、git で戻す）。
- `requirements new --unit <まとまり> --title "<要求の文>"`: 要求の番号を採り（`requirements id` と同じ番号の記録）、雛形から要求の文書 `docs/product/requirements/要求/REQ-NN-<題>.md` を作る。要求の定義と受入条件（`## 受入条件` の「- AC-NN: 本文」の行）はこの文書だけに書く。ファイル名の ID と front matter の `id` が違えば `requirements check` が失敗する。
- `requirements views --tier 2|3 [--write]`: 正本から表示（`docs/product/requirements/表示/` の回答用紙・回答の画面・承認の 1 枚・要求一覧・追跡表・前提の台帳・点検の結果・取り出し・絵）を作る。`--write` が無ければ違いだけを出し、違えば終了コード 1。
- `requirements check --tier 2|3`: 正本の組の点検（表示との一致、回答の記録の取り込みの照合、承認した取り出しが承認の後に変わった要確認 `approval-scope-changed` と、骨子の合意の前に書かれた文書 `written-before-brief` を含む）。失敗が 1 件でもあれば終了コード 1。要確認の詳細は、まとまりの文書の行の差なら `intake approve` を、共有の正本の行だけの差なら `approval page --gate requirement-scope` を案内する。`22-データ.md` の「機能とデータの対応」に承認の後で増えた列は、承認した機能の行のセルが空欄のままなら、変わったと数えない（その行に字・「—」・注記が入る、列を消す、列の名前や並びを変える、行の順や数が変わる時は要確認。ほかの表の列は、空欄でも要確認）。承認は、要求と番号で結ばれない製品全体の決まり（`02-全体に関わること.md` の非機能の観点と値・要求に結ばない業務の決まり、目的と範囲の文書の範囲の作る・作らない・目標と測り方・利用者と関係者・背景と目的の文）も行ごとに固定する（受領証の `productRows`）。承認の後にその行が変わった・消えた時と、固定した範囲・利用者の行と同じ名前の行が足された時と、重い観点（権限、機密と出力、監査・法規、保持と削除、費用、配備先と実行の権限）の非機能の行が足された時（ID の列が番号の形でない行も）は、同じ `approval-scope-changed` で要確認になり、詳細は製品全体の決まりが変わったと言って `approval page --gate requirement-scope` を案内する（番号の行は、変更の記録の「触れる ID」に書くまで確かめを受けない）。行が足されただけの時は失敗にせず、知らせ `approval-product-rows-added` を `notices` に出す。状態・出どころ・理由・決めることだけの変更と、空欄の列の追加は数えない。この固定の前に承認した受領証（`productRows` が無い物）は、製品全体の決まりを比べない（次の承認から効く）。完了・止まった作業記録の取り消された決定も比べる。骨子の段の依頼を作った時に、組を作った依頼の記録も作るものの決定の承認も無い形 3 の文書が既にあった時は、その依頼の骨子の合意と展開の前の間、知らせ `set-without-intake`（失敗ではない）を `notices` に出し、stderr の先頭に次の手（人に聞く前に書いた物なら消すか置き場の外へ移す、前からある正本ならそのままにして人に確かめる）を出して、雛形を埋める次の手を出さない。中身が 0 件の要件と、`22-データ.md` の「機能とデータの対応」の列の誤りは、失敗にせず知らせ（`notices`）に出す（前からある案件の合否は変わらない）: 製品の目標（目的と範囲の文書の「目標と測り方」の表の行）が 0 件 `product-without-goal`、まとまりの要求が 0 件 `unit-without-requirement`、まとまりの受入条件が 0 件 `unit-without-acceptance`、見出しの番号がデータの一覧に無い列 `data-matrix-unknown-column`、同じ番号の列が 2 つ以上 `data-matrix-duplicate-column`。数えるのは中身のある行だけで、目標の欄・要求の題・受入条件の本文が空・「—」・「-」・「未確定」・「未定」・TODO・TBD（それだけに記号や空白が付いた物も）の行と、閉じた行は数えない。閉じた行と見るのは、状態が「不採用」「取り下げ」で始まる行だけ（「見送り」などほかの言葉は閉じたと見ない）。不採用・取り下げの要求だけに結ぶ受入条件も数えない。知らせの文は、行が無いのか、行はあるが中身が無いのか（その行の番号）と、次の手を言う。雛形の行を埋めずに全部消した組は、雛形の残りが 0 件でもここに出る。まとまりごとの結果（`approval`）の `emptyScope` に、そのまとまりの承認を止める code が並ぶ。機能の要求が無く、権限・運用などの要求だけを持つまとまりには何も言わない。
- `requirements import --tier 2|3 --file 書き出し.json [--board-receipt 受領.json]`: 回答の画面の書き出しを回答の記録に足す。版が違えば断り、同じ書き出しは 2 回足さない。board の回答の頁は `--board-receipt` 付きでこれを呼ぶ（[PROJECT_BOARD](PROJECT_BOARD.md) の「要件の回答の頁」）。
- `requirements prototype set --screen UI-NN --url URL | clear | show`: 手元で動かしている試作の画面の URL を、画面ごとに `.harness/runtime/prototype-links.json`（Git の外）に記録する。board の回答の頁の「試作の画面を開く」に出る。許すのは http か https で、host が `localhost`・`127.0.0.1`・`[::1]` の URL だけ（利用者名とパスワード・`?`・`#`・2,048 字を超える物は断る）。host は書いた文字のまま `localhost`・`127.0.0.1`・`[::1]`（大文字と小文字は問わない）。`127.1` などの別の書き方、空白・制御文字・`\` は断る。画面 ID は正本の「機能と画面」にある物だけ。正本と表示は変えない。形 3 の正本の組がある案件だけ。
- 骨子の段（段 2・3 の `intake create`）: CLI の `intake create --tier 2|3`（`--tier` を省いて段 2 になる時を含む）は、依頼の記録と作業記録だけを作り、依頼の記録に骨子の台帳（空）を持たせます。`docs/product/requirements/` と設計の文書・実行計画は作りません。出力の `next` が「依頼の言い直しと最初の問いを会話に出して止まる」「要件の文書はまだ書かない」を示します（もう問いを出して人が答えた後なら、問いを繰り返さずに答えの記録へ進む、とも示します）。`--tier 1` と形 2 の案件は今までどおりです。骨子の台帳の無い前の依頼には、下の決まりは当たりません。
- `intake brief set --id ID --file docs/product/intake/ID/answers.json`: 骨子の台帳に、根拠（人が会話で言った言葉・資料）を、答えのファイルから何件でも 1 回で書きます。人の答えの文をコマンドの行に載せないための形です。ファイルの形は `{ "rows": [ { "item": "B-01", "quote": "受注担当が取消の漏れに気づけるようにする" }, { "item": "B-04", "quote": "データの場所は分からない", "answer": "分からない", "ask": "情報システムの担当" }, { "item": "B-06", "key": "取消", "via": "agent", "answer": "出荷の前の取り下げ", "source": "docs/product/intake/受注の資料.md" } ] }`。行の欄は `item`（必須）・`quote`・`answer`・`key`・`ask`・`via`・`source`・`actor` で、1 行が旗の形の 1 回の呼び出しに当たります（決まりも同じ）。`quote` のある行は `chat`（`via` を省けます）、`quote` の無い行は `"via": "agent"` が要ります。値は文字列だけ、行は 1〜40 件、同じ行き先（同じ `item` と `key`）は 1 行にします。置き場は依頼の記録のフォルダーの直下の `.json`（`intake.json` と、整理した骨子として記録済みのファイルは不可。64KB まで）で、編集の道具で書きます（Bash のヒアドキュメントで書くと承認の問いになります）。人の言葉の中の `\` と `"` は、JSON の決まりで `\\`・`\"` と書きます。全部の行の照合が通った時だけ台帳を 1 回で書き、1 行でも断られたら台帳は変えず、断られた行の番号・行き先・理由を全部出します。記録できたら道具が答えのファイルを消します（出力の `file`。読んだ後に中身が変わっていた時・消せなかった時は消さず、理由を出します）。出力は 1 つの JSON で、`recorded`（行ごとの行き先・出どころ・引用の種類 `quoteKind`: `full` 全文・`line` 1 行・`sentence` 文 1 つ・`sentences` 続いた文）、`notQuoted`（今回の行が指した人の発言のうち、台帳のどの行の引用にも入っていない文。発言ごとに `rows`・`count`・`sentences`。10 文・1 文 200 字まで）、`notQuotedNote`（その知らせの文）、骨子の今の状態を持ちます。`notQuoted` は断りではなく、落とした答えが無いかを確かめるための知らせで、保存しません（作業記録やほかのファイルに写しません）。`quoteKind` は `intake brief show` の行にも出ます（前の版で記録した行は `null`）。
- `intake brief set --id ID --item 項目 [--answer TEXT] --via chat --quote "人の言葉そのまま" [--key 語・題] [--ask 聞く相手]`: 1 件だけの時の旗の形です（出力に `quoteKind`・`notQuoted` が同じく出ます）。骨子の台帳の項目に、人が会話で言った言葉を、整理の根拠として書きます。`--answer` を省くと、引用の文がそのまま答えになります。答えの文を引用と別に持つ時（「分からない」と、AI が見せた案への了承）は `--answer` を付けます（ファイルでは行の `answer`）。AI が整理した文はここに書かず、下の `intake brief outline` で入れます。引用は `intake answer --via chat` と同じ照合で今の会話の記録の人の発言と照らし、無ければ断ります。項目は 7 つ（`B-01` 目的・`B-02` 使う人と場面・`B-03` 範囲・`B-04` データ・`B-05` 成功の姿・`B-06` 言葉の意味・`B-07` 仮定と未決）で、ID か名前で指定します。AI の案を見せて了承をもらう時は、案の行に項目の ID を書きます（例「B-04 の案: 売上は sales の表にある」）。
- `intake brief set … --via agent --source <資料のパス>`: 資料から読んだ物（出どころは資料）。`--via agent` だけなら「AI の補い」。どちらも人の言葉として数えません。
- 答えのファイルは 1 項目 1 行です（`intake create` の出力の `briefRows` にも出ます）。1 行だけの項目（B-01〜B-05）を 2 行書くと断ります。範囲のやること・やらないことは同じ行に書き、人の言葉が別々の行に分かれている時は、片方を引用にして、もう片方を B-06・B-07 の `key` つきの行に引きます。
- 1 行だけの項目（B-01〜B-05）は、記録し直すと置き換わります。行を複数持つ項目（B-06 言葉の意味・B-07 仮定と未決）は `--key "<語・題>"` で行を分け、同じ `--key` の行を置き換えます。「分からない」は `--answer 分からない`（「未定」「未確認」も同じ）と書き、聞く相手が分かれば `--ask "聞く相手"` を添えます。消す時は `intake brief remove --id ID --item 項目 [--key 語・題]`。
- `intake brief show --id ID`: 項目ごとの内容・出どころ、出どころの無い項目（`withoutProvenance`）、人に聞く必須の項目（`askNext`）、整理した骨子の有無（`outline`: recorded・none）、骨子の合意の状態（`agreement.state`: none・valid・stale・broken・revoked。revoked は、合意の後に人が同じ骨子の 1 枚へ合意でない答えを貼り、取り消された状態）、次の手を出します。
- `intake brief outline --id ID --file <JSON のパス>`: AI が書いた整理した骨子（人の言葉を写さず、「こう受け取った」をまとめた物）を台帳に入れます。ファイルは依頼の記録のフォルダー（`docs/product/intake/<ID>/`）に置きます。欄は、`headline`（ひとことで言うと。2〜4 文）、`flow`（使われ方。`who`・`when`・`sees`・`decides`）、`sketch`（画面のあら絵。`caption`・`columns`・`rows`・`note`。任意）、`scope`（`in` 今回やること・`out` やらないこと）、`items`（`B-01`・`B-04`・`B-05`・`B-06` の整理した文。人が言った前提を `B-07` に根拠として記録した時は `B-07` も）、`assumptions`（AI が置いた仮定。`text` と置いた理由 `why`）、`concerns`（AI が気になった点。`question`・`note`・`options` の `label` と `effect`）、`open`（まだ決まっていないこと。`text` と聞く相手 `ask`。道具が出す未決の行（台帳に「分からない」と記録した行と、まだ聞いていないデータ `B-04`・成功の姿 `B-05`）は、必ず `open` で言い直します。その 1 件に `item`（台帳の項目の ID。B-06・B-07 は `key` に行の語・題も）を付けます。付けると、頁の「まだ決まっていないこと」に道具の行の代わりにその文が出て、聞く相手は `ask` が無ければ台帳の行の物になり、展開の後の未決の行も 1 件のままです。言い直していない行がある間は、出力の `gaps` に、足す形（例 `{ "item": "B-05", "text": "何が決まっていないか", "ask": "誰に聞くか" }`）と一緒に 1 行ずつ出て、骨子の 1 枚は作れません（`item` を付けずに同じ事を書くと、同じ問いが 2 回出るためです）。当たる未決の行が台帳に無い `item`・`key` は断ります）。必須は `headline`・`flow` の 4 つ・`scope.in` の 1 件以上です。上限は、`headline` 400 字、`flow` の各句 80 字、`sketch` 6 列 × 6 行、`scope` 各 8 件、`assumptions` 7 件、`concerns` 3 件（選択肢は 2〜4。「分からない・ほかの人に聞く」は道具が足します）、`open` 7 件（`item` を付けた言い直しは数えません）。字数は改行を数えません。`concerns` の選択肢の文に「 / 」（空白・斜線・空白。頁の答えの文で答えと補足を分ける区切り）を含む物、「（未回答）」と同じ物、道具が足す「分からない・ほかの人に聞く」と同じ物、同じ気になった点の中で重なる物は断ります（貼られた答えが別の選択肢に化けるため）。仮定の `text`・気になった点の `question` が句点と空白だけの時（頁の答えの行の名前にできない）と、サロゲートの片割れ・制御文字・ゼロ幅の字・向きを変える字（U+202E など）のある文も、どの欄かを言って断ります。仮定の `text`・気になった点の `question`・選択肢の `label` に「骨子の確認の答え」（頁の答えの文の見出しの字）がある時も、どの欄かを言って断ります（依頼の題と台帳の行から作る名前にある時は、頁が作る文と道具が照らす名前の両方で、後ろの括弧を半角に置き換えます）。形が合わない時は、どこが違うかを 1 件ずつ出して断り、台帳は変えません。形が合っていれば記録し、`items` の整理した文と台帳の根拠の行（人の言葉・資料）が合わない所（根拠の行が無い項目の整理した文と、「分からない」でない根拠の行があるのに整理した文が無い項目）を、出力の `gaps`（足りない物）に出します。`gaps` が空になるまで、骨子の 1 枚は作れません（人が言っていない事は `assumptions` へ移します）。ファイルを直した時は、同じコマンドを打ち直します（ファイルを直しただけでは台帳は変わりません）。整理した骨子の文は AI の整理で、人の言葉として数えません（出どころの無い項目の数え方は変わりません）。整理した骨子は台帳の版に入るので、変えると前の合意は使えません。仮定と気になった点の ID（`A-01`…・`C-01`…）は並びの順に道具が振ります。`intake brief outline --id ID --show` は、今の整理した骨子、頁の項目の一覧（`pageItems`。答えの ID・名前・選ぶ項目の選択肢の番号）、足りない物（`gaps`）、形と上限を出します。言い直しが要る行は `restate`（`item`・`key`・道具の行の文 `toolText`・`open` に足す形 `add`）に出ます（記録した時の出力にも出ます）。
- `approval page --session ID --gate brief --write`: 骨子の 1 枚を、道具が台帳から作ります。1 ファイルで開ける頁で、人が頁の中で答えを選べます。節は、ひとことで言うと（`S-01`）、使われ方（`B-02`）、画面のあら絵（`S-02`。ある時だけ）、今回やること・やらないこと（`B-03`）、AI の受け取りと、その根拠（`B-01`・`B-05`・`B-06`・`B-04`・`B-07` のうち、根拠と整理した文がある物。整理した文と、根拠のあなたの言葉「…」／資料 パス を分けて出す）、AI が置いた仮定（`A-01`…）、AI が気になった点（`C-01`…。選択肢から選ぶ）、まだ決まっていないこと、合意の後に起きること、答えを渡す、の順です。○ × ？ の項目には、直しを書く 1 行の欄が付きます（書くと AI が反映して見せ直す、と置き文字に出ます）。「答えをまとめる」を押すと、先頭が「骨子の確認の答え（<依頼の題>・版 <版の先頭 12 桁>）」の文が、改行の無い 1 行でできます（項目の区切りは「 ｜ 」。貼った文の最初の改行で送信される端末でも全部が届くようにするためで、直しの欄の「｜」は「|」に、改行は空白に置き換わります。項目の名前になる仮定・気になった点の文と選択肢の文の「｜」は、`intake brief outline` が断ります）。全部が ○ で、○ の項目の直しの欄が空で、気になった点が全部選ばれている時だけ、最後に「この骨子で合意します。」が付きます（答えていない項目があれば、どれかを頁に出します。○ の項目に直しを書いた時は合意の行を付けず、AI が反映して見せ直すと頁に出します。気になった点の補足は合意を止めません）。出力の `path` が頁の場所、`tell` が人にそのまま伝える文（頁の場所・答え方・かなり初期の「やることの確認」であること）、`next` がその後の手です。`path` は案件の根からの相対パスで、`tell` の中の頁の場所は、人がそのままブラウザーで開ける絶対パスです。AI は `tell` の文だけを人に伝えて止まり、会話に ○ × を書いてもらいません。整理した骨子の必須の物が無い時と、整理した文と根拠が合わない時（`intake brief outline` の `gaps`）は、頁を作らずに断り、次の手（整理した骨子を書く）を出します（人の言葉の写しだけの頁は作りません）。目的・使う人と場面・範囲のどれかに人の言葉も資料の出どころも無い時も、頁を作らずに断り、聞く項目を出します。データ・成功の姿・言葉の意味が「分からない」でも頁はできます。頁を作るたびに、台帳の「あなたの言葉」の行（全部の項目）を、答えを記録した会話の記録で照らし直します（`intake approve` が問いの答えを照らし直すのと同じ）。台帳（依頼の記録）を手で人の言葉の形に書き換えた行など、会話の記録に無い引用の行があれば、頁を作らずに断り、その項目を出します（聞き直して `intake brief set --via chat` で記録し直します）。
- 骨子の合意の記録: 人が骨子の 1 枚の中で答えを選び、「答えをまとめる」でできた文を会話に貼った後に、AI が `approval create --session ID --gate brief --via chat --from-reply` を打ちます。道具が、今の会話の記録の人の発言から、「骨子の確認の答え（」で始まる一番新しい文を自分で読みます（AI は ○ × を書き写しません。AI の出力の中の同じ形の文は数えません）。版が今の台帳の版と違う時と、頁を作る前の発言は断ります（頁を作り直して見せ直します）。全部が ○ で、気になった点が全部選ばれ、合意の行がある時に、骨子の合意を記録します。× か ？ か答えていない項目がある時、○ の項目に直しの文がある時、人が答えの文の前（見出しより前）・項目の行の間・合意の行の後に文を足した時は合意にせず、どの項目が何で、直しの文・足された文が何かと、次の手（反映して整理した骨子を入れ直す → 頁を作り直す → 見せ直す。答えていない項目だけの時は、同じ頁で選び直して貼り直してもらう）を出します（○ に添えた文と足された文は、合意の後どこにも入らないためです。気になった点の補足は合意を止めず、選んだ答えと一緒に記録し、展開で「人が選んだこと」の文に添えます）。出力は JSON で、`agreed`（合意を記録したか）と `next`（次の手）を持ち、合意にならなかった時は `revise`（× か ？ の項目と直しの文）と `unanswered`（答えていない項目）も持ちます。`revise` には ○ なのに直しの文がある項目も入り、人が足した文は `otherLines` に出ます。読んだ答えは、合意にならない時も台帳に残します。合意の後に、人が同じ版の頁へ合意でない答えを貼り直した時（board で合意した後に会話で貼った時も）は、前の合意の受領証を取り消します（受領証の `decision` が `revoked` になり、出力に `revoked` が出ます。`intake brief show` の合意の状態は `revoked`、次の手は直して見せ直す、`intake expand` は断ります。同じ頁に全部 ○ の答えを貼り直すか、直して見せ直した頁で合意すると、新しい受領証になります）。board の同じ版の頁で差し戻した時も、今の版への有効な合意（board の合意でも会話の合意でも）の受領証を取り消し、board の返す文に「前の合意は取り消しました」と出します。合意と同じ答え（全部 ○・合意の行つき）に文を足して貼り直した時も、前の合意を取り消します（道具は、足した文があいさつか直しかを見分けません）。出力の `otherLines` に足した文、`next` に人へ伝える文（足した文に反映が要るなら直して見せ直す、要らなければ、頁でまとめた文だけを書き換えずに貼り直してもらえば合意に戻る）を出します。board で差し戻した後は、差し戻しより後に貼られた全部 ○ の答え（`--from-reply`）か、board での答え直しだけを合意にします（差し戻しより前に貼られた答えは `--from-reply` で読まず、差し戻しの前後の人の言葉（`--quote`）でも記録しません。整理した骨子を直して版が変われば、前の版の差し戻しは数えません）。今の頁を作った後の一番新しい貼り付けを今の版の答えとして読めない時（見出しの字が欠けた・版の字が 12 桁でない・別の版）は、`--from-reply` も、その後の人の言葉（`--quote`）も断り、頁でまとめた文を書き換えずに貼り直してもらいます。貼られた文は、1 行の形でも、項目ごとに行を分けた形でも読みます（見出しの前に字がある時は、その字を人が足した文として読みます）。同じ版の頁を作り直しても、頁の指定の最初に作った時刻（`createdAt`）は変わらず、作り直した時刻は `remadeAt` に残ります（作り直す前に貼られた答えも読めます。会話の言葉の道は、一番新しく作った時より後の言葉だけです）。○ の仮定は「人が骨子で確かめた」、気になった点の答えは「人が選んだ」として、発言の ID と一緒に台帳に残します。board の「確かめて答える: 骨子の合意」でも、同じ項目（S・B・A・C）に答えて承認を押せます（記録は board が打ちます。○ の項目か全体に書き添えがある時は合意にせず、× で差し戻すか、書き添えを空にして押し直してもらいます。気になった点の書き添えは補足として記録します）。人が頁で選ばずに会話の文で答えた時は、`intake brief outline --id ID --show` の `pageItems` で頁の項目の一覧を読み、`approval create --session ID --gate brief --via chat --quote "人の合意の言葉そのまま" --check 項目ID=答え` の形でも記録できます（`--check` は頁の項目ごとに 1 つ。確かめる項目（S・B・A）は `ok`、気になった点（C）は選んだ選択肢の番号で、1 から数え、最後の番号が「分からない・ほかの人に聞く」です。あら絵が無く、仮定と気になった点が 1 件ずつの骨子の例 `--check S-01=ok --check B-02=ok --check B-03=ok --check B-01=ok --check A-01=ok --check C-01=2`。頁に出る項目は骨子ごとに違い、`S-02` はあら絵がある時だけ、`B-04`〜`B-07` は根拠と整理した文がある時だけ、`A`・`C` は仮定と気になった点の数だけです（台帳の「AI の補い」の行も仮定に数えます）。頁を作った後の人の言葉だけ。項目の抜け・余分と、× か ？ の項目があれば記録しません。照合した発言か、それより新しい人の発言に、頁の答えの文（「骨子の確認の答え（」で始まる文）が貼られている時は断り、`--from-reply` へ回します。貼られた答えの 1 行を合意の言葉として引けません。今の版の頁へ貼られた一番新しい答えが合意でない間は、その後の人の言葉でも断ります。直して見せ直すか、頁で選び直して貼り直してもらいます）。受領証は `work/approvals/<作業記録>/brief.json` で、見せた版（台帳の中身の sha256。整理した骨子を含む）を固定します。合意の後に台帳か整理した骨子を変えると合意は古くなり、取り直します。合意を記録する時にも（どの道でも）、台帳の「あなたの言葉」の行を会話の記録で照らし直し、照らし直せない行があれば記録しません。`brief` は案件の設定（`humanGates`）に足さなくても働き、作業記録の関門の欄（作るものの決定の判断待ち）は変えません。
- `intake expand --id ID`: 今の台帳への有効な骨子の合意が無い・古い・取り消されている時は断り、次の手を出します。有る時に、要件の正本の組・最初の要求の文書・実行計画を作ります（2 件目からの依頼は新しいまとまりの文書を足します）。目的と範囲の文書（`00-目的と範囲.md`。0.26.0 までに作った案件では `00-製品.md`）の「背景と目的」「範囲」「利用者と関係者」と最初の要求の文書の説明に、合意した骨子の文（人が骨子の 1 枚で確かめた整理した文。出どころは「骨子の合意で確かめた文」で、根拠の人の言葉を添えます）を入れます（目的と範囲の文書を新しく作る時だけ）。人が ○ を付けた仮定は、人が確かめた前提として入れ、回答の画面の「AI が足したこと」に、確かめていない行として出し直しません。気になった点で人が選んだ答えは、決まったこととして入れます（「分からない・ほかの人に聞く」を選んだ点は未決の行にします）。依頼の台帳の目的と範囲の問い（Q-01・Q-02）は、骨子の合意（目的 B-01・範囲 B-03）で閉じ、未決の行を立てません（回答の画面で聞き直しません）。骨子の項目が人の言葉（答えが人の発言の字面にある `chat` の行）の時は、その照合の記録（経路 `chat`）で閉じます。資料の出どころか AI が見せた案への了承の時は、人が骨子の 1 枚でその項目に ○ を付けた合意の受領証を経路（`answeredVia: brief`）にして閉じ、受領証の場所と固定した版（`closedBy`）を残します。どちらで閉じたかは出力の `closedVia` に出ます。骨子で「分からない」とした項目は `30-未決` の行（承認を止める。印「（骨子の未決）」）になります（整理した骨子の `open` が `item` を付けて言い直した文で、1 件だけ立てます。骨子でまだ聞いていない項目を、人が「分からない」とした、とは書きません）。作る物は、要件の正本の組（共有の正本は無い物だけ）・まとまりの文書・最初の要求の文書・ベンチマーク・実行計画と、製品に 1 つの文書（全体設計・データ設計・環境設計・運用手順。無い時だけ）です。
- 骨子の段の間（展開の前）は `intake answer`・`intake question add` を断ります。`intake approve` は、骨子の段を通る依頼で今の台帳への骨子の合意と展開が無ければ断ります。骨子の合意で閉じた問い（経路 `brief`）は、Q-01・Q-02 だけで、今も有効な骨子の合意の受領証があり、その版が展開した版と同じで、受領証の項目の確かめで B-01・B-03 が ok の時だけ、人が答えた物として数えます。受領証が無い・壊れている・古い・取り消されている・項目が ok でない時と、依頼の記録の経路の欄を書き換えただけの問いは、承認を断ります（「人に確かめ直す問い」と次の手を出します）。展開の後に台帳を変えて合意を取り直した時は、版が展開した版と違うので、台帳を展開した時の中身に戻すか、その問いを人の言葉（`intake answer --via chat`）で記録し直します。
- `intake question add --id ID --question TEXT [--owner human|agent] [--issue ISS-NN] [--category 小文字]`: 質問台帳に問いを後から足す（`--issue` は形 3 だけ）。答えは `intake answer` で記録する。
- `design new --id FN-NN|UI-NN|RP-NN|BT-NN|IF-NN --title T [--session <作業記録>]`: 要件の承認の後に、`21-機能と画面.md` にある ID を受けて設計の文書を雛形から作る。置き場は `docs/product/functions/FN-NN-<題>.md`・`BT-NN-<題>.md`、`docs/product/ui/UI-NN-<題>.md`・`RP-NN-<題>.md`、`docs/product/interfaces/IF-NN-<題>.md`。採番はしない。21 に無い ID と、承認済みの作るものの決定（`work/approvals/*/product-intent.json` の取り出しの行）に無い ID は断る（取り消された決定・取り出しの行の無い旧い決定は数えず、要確認の決定にだけある ID も断る。同じ ID が要確認でない決定にもあれば作る）。`--session` を付けると、作業記録の設計の文書の組（`designs:`。front matter の JSON の配列で、形 3 の新しい依頼の作業記録は `designs: []` で始まる）にその文書を足す。`--session` は進行中で組を持つ作業記録だけに使え、旧い作業記録（`architecture:` の 1 本）には断る（断る時は文書を作らない）。組に足せるのは、その作業記録の作るものの決定（`work/approvals/<作業記録>/product-intent.json` の取り出しの行。要確認でない物）にある ID だけで、ほかの依頼の決定にだけある ID は文書を作らず組にも足さずに断る。同じ ID の文書が既にあれば作らない（ID ごとに 1 本）。`--session` を付けた時は、既にある文書を作らずに組に足す（後の依頼が同じ機能の今の文書を書き換える時）。front matter は `id` と `title` だけ（ほかに置けるのは形の印 `doc_format: 2` と `status`・`created`・`updated` だけで、結び付きの欄を持つと形の検査が `id-document-link-field` で失敗する）で、結び付きは要件の層（21 の行と要求の文書の `機能`）に置く。形 3 の正本の組がある案件だけ。成功は終了 0、断りは終了 1。
- `testspec draft --id REQ-NN`: 要求ごとのテスト仕様 `docs/product/tests/REQ-NN-<題>-テスト仕様.md` を雛形から作る（front matter の `id` は要求の ID で、`requirement` は書かない）。要求のまとまりに承認済みの作るものの決定が無ければ断る（要確認の決定は数えない）。要求の文書が無い・まとまりが決まらない・同じ ID の仕様書がある時も断る（断りは終了 2）。試験の行は要求の受入条件ごとに 1 行（TC は今の最大の次から）。形 2 の `testspec draft --feature` は今のまま（[TEST_SPECIFICATION](TEST_SPECIFICATION.md)）。
- 形 3 の `intake create` は依頼の記録と作業記録だけを作り、骨子の合意の後の `intake expand` が要件の正本の組を作る。どちらも ID ごとの設計の文書とテスト仕様は作らず、作るものの決定（`intake approve`）が固定するのは要件とベンチマークだけ。依頼の記録と作業記録は全体設計を設計の参照にしない。
- `intake approve` は、形 3 では承認を止める未決・作る前に決める重い問いへの画面からの答えの無さ・印の無い重い前提のどれかが残れば断ります（`表示/承認の1枚-<まとまり>.md` で数を見ます）。製品の目標が 0 件、そのまとまりの要求が 0 件、受入条件が 0 件（要求の全部が未決の答えを待って受入条件をまだ書けない時を除く）、「機能とデータの対応」にデータの一覧に無い番号の列か同じ番号の列の重なりがある時も断り、足りない物と次の手を言います（目標と対応の表は製品に 1 つなので、どのまとまりの承認も止まります。すでに承認したまとまりの承認は変わりません）。

### 関門の承認（approval）

```text
node tools/harness.mjs approval page --session SESSION_ID --gate ui-mock --artifact apps/sales/src/App.tsx --artifact apps/sales/src/fixtures.ts --ui-contract docs/product/ui/売上管理-画面契約.json --write
node tools/harness.mjs approval create --session SESSION_ID --gate ui-mock --via chat --quote "この画面で承認します。" --check 項目ID=ok --check 項目ID=ok --artifact apps/sales/src/App.tsx --artifact apps/sales/src/fixtures.ts --ui-contract docs/product/ui/売上管理-画面契約.json
node tools/harness.mjs approval page --session SESSION_ID --gate production-deploy --artifact work/evidence/本番への反映-差分と戻し方.md --write
node tools/harness.mjs delivery ui-approval-check --approval work/approvals/SESSION_ID/ui-mock.json --session SESSION_ID --app-root apps/sales
```

関門（作るものの決定のうち依頼の無い要件 `product-intent`・画面の承認 `ui-mock`・審判の承認 `verdict-contract`・機密データ・権限の変更 `sensitive-data-or-permission-change`・戻せない移行 `destructive-migration`・本番への反映 `production-deploy`）の承認は、人が判断の頁で、承認が固定する物（受領証の `artifactHashes` に入るファイル）と確かめる項目を見てから答えます。答えた経路 `--via` は必須です。

`product-intent` を `approval create` で承認するのは、依頼から作っていない、受け入れ済み（`status: accepted`）の要件です。依頼から作った要件は `intake approve` で承認します。形 3 の組のまとまりの文書は、`intake approve` と同じ点検を通し、通った時は受領証に承認した範囲（`requirementScopes`）を書きます。断る時は、頁の用意（`approval page`）でも承認でも、理由と次の手を出します。board の欄も同じ判定で振り分けます。

- `approval page --session ID --gate 関門 [--artifact パス ...] [--ui-contract パス] --write`: 判断の頁の控え（読むだけの静的な HTML。答えの欄は無い。骨子の合意 `brief` の頁だけは別で、頁の中で答えを選べます。上の「形 3 の要件」）を `work/evidence/decision-pages/<作業記録>-<関門>-<版の頭 16 桁>.html` に作り、隣に見せる物の指定（`--artifact`・`--ui-contract` と版）を同じ名前の `.json` で残します。頁の版は、承認が固定するファイルの組（パスと sha256）から決まります。board もこの指定の最も新しい物を読んで頁を作ります。機密データ・権限の変更、戻せない移行、本番への反映のように証拠のファイルと `--artifact` で見せる物を決める関門は、AI が先にこれを打つまで board の頁を開けません。画面の承認・審判の承認・依頼の無い要件は、指定が無くても作業記録から決まります。
- `approval create --via board`: board の頁の承認のボタンだけが使います。人も AI も手では打ちません。board が押下ごとに書く使い捨ての受領（`--board-receipt`。同じ受領で 2 度目・10 分を過ぎた受領・別の関門や作業記録の受領は断る）と組みで通ります。
- `approval create --via chat --quote "人の承認の言葉そのまま" --check 項目ID=答え ... [--artifact ...] [--ui-contract ...]`: 会話で承認を受ける時の経路です。先に `approval page --write` で控えの頁を作って人に開いてもらい、人の承認の言葉をそのまま `--quote` に渡します（照合の決まりは上の `intake` の `--via chat` と同じ）。今の版の控えの頁が無ければ断ります（人に見せていない版は記録できません）。照合した人の発言が、今の版の控えの頁を作った時刻より後の物でなければ断ります（時刻の無い発言も断ります。頁を作り直したら、その後の言葉をもらい直します）。同じ作業記録・関門の承認で既に使った発言も断ります。`--check` は頁の項目ごとに 1 つ繰り返し、人の答えを渡します（確かめた項目は `ok`、選ぶ項目は選んだ選択肢の値。例 `--check rollback=ok --check deploy-version=head`）。項目の抜け・余分・重複、`ok` でない答え（× や ？）、選択肢に無い値、本番への反映で出す版の「見送る」（`skip`）は断ります。答えは受領証の `checks` に残ります。`--evidence` を渡さなければ、CLI が人の原文と照合の記録を `work/evidence/approvals/` に書いて使います。駆動役やループの無人の実行では使えません（人の関門で止まります）。
- 承認した範囲の確かめ（関門 `requirement-scope`）: 形 3 の作るものの決定が、共有の正本の行（例 `21-機能と画面.md` に別の依頼が足した画面の行）の差だけで要確認（`approval-scope-changed`）になった時に、人が差の行だけを見て確かめ直す関門です。作業記録が完了していても使えます。`approval page --session ID --gate requirement-scope --write` で頁を作り（項目は差の行ごと。ID は `row-<行の鍵の sha256 の先頭 16 桁>`。題は「「権限」（NF-07）が変わった。中身を確かめた」のように、行の名前（その行の表の、番号でない最初の列。40 字まで。名前が変わった行は「前」→「今」）・番号・変わり方で、名前が引けない行は鍵だけ。事実は上から、前の中身（下の「前 → 今」）・今の行・変わり方・どの行か（製品全体の決まりの行だけ）・行の鍵・まとまり・下流の要確認・その ID に触れた変更の記録の題・何を変えるか・承認の表）、人に見せた後の人の言葉で `approval create --session ID --gate requirement-scope --via chat --quote "…" --check row-…=ok …` と記録します。会話の経路だけで、board のボタンはありません。`product-intent.json` と作業記録は書き換えず、`work/approvals/<作業記録>/requirement-scope-<時刻>.json` に確かめの受領証を書きます。製品全体の決まりの行（受領証の `productRows` が固定した非機能・範囲・目標・利用者・背景と目的・要求に結ばない全体の決まり）が変わった・消えた時の要確認も、この関門で確かめます。事実の「どの行か」に製品全体の決まりの行である事が、「今の行」に今の中身（消えた背景と目的の文には、今の文の全部）が出ます。変わった行には、違う列だけの「前 → 今（違う列）: 列の名前: 前の値 → 今の値」が出ます（増えた列は「（前は無い列）→ 今の値」、減った列は「前の値 →（今は無い列）」。消えた行は「前の行」の全体、共有の正本に足された行は「前は無かった行」、消えた背景と目的の段落は前の文。長い値の後ろだけが違う時は、違う所の手前を「…」に縮めます。空白・見えない字だけが違う時は「（空白か、見えない字だけが違います）」、出した所より後ろにも違いが残る時は「（この後ろにも違いがあります。全部は git の差分で見る）」を値の後ろに添えます）。前の中身は、承認と確かめのたびに道具が `work/evidence/approvals/<作業記録>-rows-<時刻>.json` に残す、固定した行の中身の控えから出します（共有の正本の行も同じ。差の元が前の確かめの時は、頁は「前に確かめた時に残した控えから」と言います）。控えは、後で文書から消した値も Git に残します（文書の履歴と同じ）。控えは受領証にも `artifactHashes` にも入らず、消しても承認の判定は変わりません。頁は、受領証の指紋と合う中身だけを前に使うので、書き換えた控えの値は出ません。控えが無い行（前の版の承認・秘密らしい値のある行・控えを消した時）は、今までどおり「前の中身は受領証に残らないので、git の差分で見る」と出ます。行が変わった・消えた表には、同じ表に承認の後に足された行も今の中身つきで項目に出ます（消して別の名前で足した行を見られるようにするため）。確かめの受領証も同じ欄を持ち、頁に出した行（足された行も）だけが新しい指紋で固定されます（ほかの表に足されただけの行は頁に出さず、固定しません。承認した行を打ち消す中身の行を別の名前で足すだけの書き換えは止めないので、知らせ `approval-product-rows-added` の行を人が読んで確かめます）。範囲の点検は、今の `product-intent.json` に基づく最新の確かめの受領証があればその範囲と比べます。確かめは鎖で、2 回目からの頁には前の確かめとの差だけが出て、受領証は前の確かめ（`previousConfirmation` のパスと sha256）と確かめた鍵の累積（`confirmedKeys`）を持ちます。鎖から外れた受領証・累積の合わない受領証は使いません。手で書いた受領証は、ほかの関門の受領証と同じく hook の `work/approvals/` の保護で止めます。まとまりの文書の行の差、変更の記録に無い ID の差、そのまとまりの承認を止める未決、範囲（`requirementScopes`）の無い決定、進行中の作業記録の取り消した決定、差が 200 行を超える時は断り、`intake approve` へ案内します。同じ人の発言は、どの作業記録の確かめでも 1 回だけ使えます。
- 承認した範囲の確かめを、まとめて行う（`--all`）: 製品全体の決まり（権限・費用など）を 1 行直すと、承認済みの依頼の全部が同じ差で要確認になります。要確認の依頼が 2 件以上ある時は、依頼ごとに頁を作らず、`approval page --gate requirement-scope --all --write` で 1 枚の頁（`work/evidence/decision-pages/requirement-scope-together-<版の頭 16 桁>.html`）を作って人に見せ、人の 1 回の言葉で `approval create --gate requirement-scope --all --via chat --quote "…" --check row-…=ok …` と記録します（`--session` は付けません）。頁は、どの依頼にも共通の差を 1 回だけ出し、依頼によって違う差は「依頼ごとに違う差」に、どの依頼の差かを書いて分けて出します。承認した時の中身が依頼によって違う行は、それぞれの項目に、その依頼の前の中身からの「前 → 今」が出ます。同じ差かどうかの比べに、前の中身の控えは使いません（元の指紋と、控えを使わない形の題と事実で比べます）。承認した時の中身が同じ依頼の一部に控えが無くても項目は 1 つのままで、控えのある依頼の「前」を出します（どの依頼にも無い時だけ、git の差分で見る文）。頁を見せた後に控えが無くなっても、項目と項目 ID は変わりません。記録は、作業記録ごとに今までと同じ形の確かめの受領証（`work/approvals/<作業記録>/requirement-scope-<時刻>.json`。欄は足していません）を書き、人の原文と、まとめて確かめた依頼の一覧を `work/evidence/approvals/together-requirement-scope-<時刻>.md` に残します。頁の版は、含める作業記録ごとの版を束ねた指紋で、書く直前に全部の計画を作り直し、1 つでも変わっていれば何も書かずに「見た後に変わった」と断ります。1 つの発言を使えるのは、1 枚の頁で見せた依頼の 1 回だけです（別の頁・`--session` の道では「同じ発言で 2 度記録しません」）。まとめに入れない依頼（その依頼そのものの要件の行が変わった・変更の記録が無い差がある・止める未決がある・元の承認をした人が違う）は、頁の「この頁でまとめて確かめない依頼」と出力の `excluded` に、理由と別に確かめる手が出ます。元の承認をした人が分かれる時は、人数の多い組（同じ数なら作業記録の名前が先の組）をまとめ、残りは次の頁か `--session` の道で確かめます。要確認が 1 件だけの時は断り、`--session` の道を案内します。途中で書けなくなった時は、書けた受領証は有効のまま残り、残りの作業記録が断りの文に出ます（残りは新しい頁と新しい言葉で確かめます）。`requirements check` の stderr と会話の終わりの点検の知らせは、要確認の依頼が 2 件以上ある時、同じ差を依頼の数だけ並べずに 1 行（`要確認のまとめ`）にまとめて、この命令を案内します（点検の JSON は依頼ごとのまま）。
- どちらの経路でも、CLI は承認の直前に固定する組を計算し直し、頁の版と違えば「見た後に変わった」と断ります。その時は頁を作り直して、人に見てもらい直します。経路の無い `approval create` と `--via agent` は断られます。`--actor` は任意の表示の名で、本人確認ではありません。AI が人の名を名乗って打ちません。
- 受領証（`work/approvals/<作業記録>/<関門>.json`）には、経路・頁の版・項目ごとの答えが足されます。会話の道の項目ごとの答えは、AI が人の言葉を読んで `--check` に写した物で、CLI は人の原文と照らし合わせていません（骨子の合意の `--from-reply` だけは別で、道具が人の発言から項目ごとの答えを読みます）。今までの欄（`artifactHashes`・`evidence` など）の意味は変わりません。

reviewにはjourney・状態・desktop/narrow/keyboard証拠・人の決定を記載。hashは変更を検出しますが本人認証ではありません。正式採用した[UI対応契約](UI_RUNTIME_FIDELITY.md)では、UI設計からApps/実部品を既定とし、契約と独立レビューも必要です。通常buildの前に現session/appと承認の一致を再検査します。旧承認は保存して再確認します。

### 案件の board（board）

```text
node tools/harness.mjs board [--port 4180]   # 0 は空いている番号。127.0.0.1 だけで待ち受け、token 付きの URL を出す。止めるには Ctrl+C
```

作業記録のカード・人の判断待ち・動作状況・設計とテストの閲覧・配備の記録を 1 画面で出す。依頼の承認のボタンは、判断の文を `work/evidence/board/` に書いてから既存の `intake approve --via board` を呼ぶ。`approval create` の関門 6 つは「確かめて答える」で判断の頁を開き、人が項目に答えて承認を押すと、答えを `work/evidence/board/` に書いてから `approval create --via board --board-receipt …` を呼ぶ。どちらも承認のファイルを直接書かない。配備の承認は承認を記録するだけで、配備はしない。API は起動ごとの token（`X-Board-Token`）・Host・Origin を確かめる。待ち受けられない時（番号が使用中・番号の形が違う）は日本語の理由で終了 2。エージェントの起動・Mermaid の描画・却下のボタンは無い。詳しくは[案件の board の使い方](PROJECT_BOARD.md)。

## Scaffold — planを確認してからapply

案件の環境・操作・権限・費用・期限を持つ承認台帳は
[SCOPED_APPROVALS](SCOPED_APPROVALS.md)を参照。`approval-scope record/check/revoke`は
旧gateを解除せず、実行許可・実CLI/DB操作を行わない。ローカルの記録・照合・撤回までを正式採用した限定機能である。

```text
npm run scaffold -- plan --kind app --purpose mock --name sales-insights --profile sales-dev --host https://YOUR-WORKSPACE.cloud.databricks.com
npm run scaffold -- apply --plan work/scaffolds/PLAN_ID.json --yes
```

固定versionの公式manifestからplugin・resource・MUST rulesを収集します。planのmissingを解決し、planを作り直します。rules全体の承認は `--rules-approval PATH`、before-init rulesごとの証拠は `--rule-evidence RULE_ID=PATH` を使います。JSONの形式・rule ID・manifest hashはplanで確認してください。未知keyやplatform生成値を上書きしません。initとvalidateまででdeployは行いません。完全解決済みのCLI確認を自動応答する場合だけplan時に明示 `--auto-approve` を指定します。

rules承認ファイルとbefore-init証拠の最小形式は以下です。値は実際のplanと確認結果に置き換えます。appkit-rulesはエージェントの規則確認の記録であり、本人の画面・権限承認の代わりにはなりません。

```json
{"gate":"appkit-rules","decision":"approved","actor":"implementing-agent","evidence":"work/evidence/appkit-rules-review.md","manifestSha256":"64-character-hash-from-plan"}
```

```json
{"ruleId":"rule-id-from-plan","status":"passed","summary":"実際に確認した結果","verifiedAt":"2026-09-04T00:00:00Z"}
```

mockでも公式CLIのinitにはworkspace認証が必要です。明示profile/hostの開発接続だけを検証し、live-data feature/resourceを禁止します。profile未指定ならinitへ進みません。生成Bundleはfixture-only名へ退避し、誤deployを避けます。本データ接続時は同じappを通常buildで延長し、接続/権限/Bundleを別の統合設計で確認します。integration目的の再initと別appへの承認流用は拒否します。隔離Bundle/markerを自動解除しません。Lakebase/Genieの既存再利用か新規作成かは先に人が決めます。APIはinstalled AppKit docsで確認します。

applyはplanと出力先の両方をlockします。同じ出力先への並行生成は拒否。中断した場合は実行processと生成物を調べてから、そのplanと `.harness/runtime/scaffold-targets/` の該当lockだけを回復してください。部分生成物を黙って上書き・削除しません。

```text
npm run scaffold -- plan --kind data-update --name orders --source-table dev.bronze.orders --target-table dev.silver.orders --key order_id --sequence-by updated_at
npm run scaffold -- plan --kind genie --name sales-genie --table dev.gold.sales --question "先月の地域別売上は？" --question "前年との差は？" --question "返品除外売上は？"
npm run scaffold -- plan --kind metric-view --name sales-metrics --source-table dev.gold.sales --dimension "region=region" --measure "revenue=SUM(amount)"
```

local scaffoldもdraftです。dataは生成Python契約試験と実Delta試験、Genieは期待結果を埋めたbenchmark、Metric Viewsは意味・権限・粒度を検証します。data jobは承認後に引数へ `--execute` を追加するまでSpark書込へ進みません。Genieのresourceは `resources/drafts/`、Metric SQLはdraft名で保存されます。generatorはDDL・本番操作を実行しません。

```text
npm run scaffold -- plan --kind local-db --name sales
npm run scaffold -- apply --plan work/scaffolds/PLAN_ID.json --yes
```

`--kind local-db` は、Lakebase を使うアプリの統合の試験をローカルの永続 DB（PostgreSQL）で回す雛形を `tests/local-db/<name>/` に出します（`db-target.mjs`・`pg-cluster.mjs`・`seed.mjs`・`playwright.live.config.mjs`・`live.spec.mjs`・`README.md` と目印 `.harness-local-db.json`。`purpose: "local-persistent"`・`deployReady: false`）。plan は実行するコマンドを持たず、雛形の sha256 を束ねます。apply は sha256 を再照合し、既存のファイルを上書きしません。App は作り直さず、`package.json` も書き換えません（scripts の足し方は生成された README）。DB の起動・seed・e2e は生成物を案件が実行する時だけ動き、scaffold は実行しません。AppKit・Lakebase の版への適合と実データ e2e の実機の確認は未確認です。

## Sessions / knowledge

配備停止制御の固定fixture試験は [DEPLOYMENT_SIMULATION](DEPLOYMENT_SIMULATION.md) を参照。`deployment simulate` は合成結果だけを使い、Databricksを操作しない。実アプリのbuild/testやlive稼働の証拠ではない。

タスク一覧・現在地・focus付き再開は[TASK_VISIBILITY](TASK_VISIBILITY.md)を参照。通常はagentが`task create/update`を操作し、`status`の同じ記録からチャットの一覧を返す。`context --session ID`は読み取りのみ、`status --write`だけが`work/STATUS.md`を生成する。

案件の工程: `node tools/harness.mjs phase` は、案件全体の工程（要件定義・設計・実装・試験・リリース）と、まとまり（依頼の記録 `docs/product/intake/<id>/` と、それに結び付く作業記録・task・審判）ごとの工程と状態（進行中・人の承認待ち・済み）、今やっていることと次を、人が読む表で出す。`phase --json` は同じ結果を JSON で出す。どちらも読み取りだけで何も書かない。工程は人の承認の受領証（`work/approvals/`）・依頼の記録・task・審判・配備の記録から導き、`intake.json` の状態の欄や作業記録の `phase` の欄は使わない（工程は根拠が増えると進み、手で書いて進めるものではない）。依頼の記録の無い案件では工程は「無し」。同じ工程は会話の開始時の文と依頼ごとの抜き書きにも出る。要件の承認（`product-intent` の受領証）がまだのまとまり（その作業記録が閉じていないもの。進行中・承認待ちの両方。受領証の取り消しを含む）がある間、編集ツールで `docs/`・`work/` の外の製品のファイルを書こうとすると、対話では確認が出て人が決め、無人の実行（`loop`・`drive`）では止まる。ただし drive が起こす子（作業記録の ID がある）では止めない（drive は起動の前に、その作業記録の要件の承認を確かめている）。画面の試作の承認（`ui-mock`）待ちの間は止めない（試作は製品のコードに書いてから、判断の頁で人に確かめてもらい `approval create --gate ui-mock --via board|chat` で承認を受ける）。取りやめた依頼は、人が決めて `node tools/harness.mjs session close --id <作業記録> --outcome superseded --summary "取りやめ"` で作業記録を閉じると確認から外れる（要件の関門が保留のままでも閉じられる）。

```text
node tools/harness.mjs phase
node tools/harness.mjs phase --json
```

`task coverage --session ID` は読み取りだけで、要件の受入条件ごとに task の無い ID（`withoutTasks`）と cancelled の task だけの ID（`onlyCancelled`）を JSON で返す。session をまたいで同じ要件の task を数える（[タスクと現在地の運用](TASK_VISIBILITY.md)の「受入条件ごとの task の網羅」）。

`task create --touches apps/sales/**,uc:main.sales.orders,screen:UI-01` は、その task が触る範囲（ファイルの glob・`uc:catalog.schema.table`・`screen:UI-NN`。触らない時は `uc:none`・`screen:none`）を宣言する。1 回で渡しても `--touches` を繰り返して渡しても、カンマはブレース `{}` の外だけで割る（`src/{a,b}/**` は 1 件）。変更は `planned` / `blocked` の間だけ（`task update --touches`）。欄の無い旧 task は `[]`（宣言なし）として読む。形の検査はしない。駆動役は 3 種類を全部宣言して交わらない task だけを同時に起こし、宣言が欠ける・判定できない形の task は 1 本だけで走らせる（書き方と判定できない形は[タスクと現在地の運用](TASK_VISIBILITY.md)）。

```text
node tools/harness.mjs session checkpoint --id SESSION_ID --summary "確認済み現状" --next "次の具体的な行動" --evidence work/evidence/test-run.md
npm run knowledge:add -- --scope product --title "営業日境界" --body "業務日をAsia/Tokyo 05:00で区切る" --confidence high --source docs/product/decisions/ADR-0001-営業日の区切りを決める.md --applies-to "受注集計のみ" --review-after 2026-12-01
```

通常はintake createが作ったsessionを使います。既存のaccepted requirementから別sessionを開始する場合はsession:startでリンクし、人の決定をapproval create --gate product-intent（経路 `--via board` か、控えの頁を見せた後の `--via chat --quote`。上の「関門の承認」）で記録してください（依頼から作ったrequirementはintake approveを使います。形 3 の組のまとまりの文書は同じ点検を通します）。checkpointはsummaryとnextが必須。pending gateを飛ばしてimplementへ移せません。1 回の checkpoint の上限は `--summary`・`--next`・`--decision`・`--blocker` が各 500 字、`--evidence` が 1000 字です（空白を詰めた後の、Unicode の文字（コードポイント）単位の数。ふつうの日本語 1 字は 1。濁点が分かれた仮名や結合する絵文字は見た目より多く数えます）。超えると作業記録を書かずに拒み、欄・字数・上限を表示します（黙って切りません）。詳しい内容は task・`work/evidence/`・実行計画に置き、作業記録には参照（task の ID・ファイルのパス）だけを書いてください。上限は 1 回分だけで、作業記録の合計は抑えません。`context` と会話の開始時の表示に「記録の大きさ」が出て、64KB を超えると短くする案内が出ます（駆動役 `drive` が自分で書く停止の記録には上限を掛けません）。knowledgeはsource/confidence/適用範囲必須、既定90日後再確認。ファイル名は題から付けた `docs/product/knowledge/<題>.md`（例: `営業日境界.md`。日時は付けず、登録時刻は `recorded_at` に残る）で、同じ名前があれば `-2`、`-3` …を付けます。`--supersedes docs/product/knowledge/<旧い知見の題>.md`で旧項目をsupersededにしINDEXにも記録します。

## 判断の台帳（decision）と会話の長さ・費用

会話で決まったこと（判断・人の答え・訂正・やらないこと）を、案件の判断の台帳 `work/decisions/YYYY-MM.md`（Git で追跡）に 1 件ずつ残す道具です。エージェントが決まったターンのうちに使い、利用者には打たせません。作業記録の無い相談の会話でも使います。台帳の有効な判断（置き換え済みを除く新しい物から、やらないことと訂正を先に）と未整理の候補の件数は、次の会話の開始時の文に渡ります。

```text
node tools/harness.mjs decision add --kind decision|answer|correction|exclusion --summary "200 字以内の要約" --quote "人の言葉そのまま" [--replaces <判断の番号>] [--session <作業記録 ID>] [--candidate <候補の番号>[,<番号>]]
node tools/harness.mjs decision skip --reason "記録が要らない理由" [--candidate <候補の番号>[,<番号>]]
node tools/harness.mjs decision pending
node tools/harness.mjs decision list [--all]
```

- `decision add`: 種類（`decision` 判断・方針、`answer` 問いへの人の答え、`correction` 訂正、`exclusion` やらないこと・範囲外）・要約・人の言葉を必ず渡します。人の言葉は、今の会話の記録の人の発言と字面で照らし、照らせない時（合わない・会話の記録が読めない）と要約が 200 字を越える時は失敗して台帳を変えません。前の判断を取り消す時は `--replaces` にその番号を渡します（古い判断は消さず「置き換え済み」になります）。開いている作業記録があれば `--session` でその ID を添えます。`--candidate` を付けた時は、人の言葉を今の会話ではなく、候補の元の発言（候補が持つ会話の記録の場所と発言の識別子）と照らすので、前の会話の候補も次の会話から台帳へ移せます。複数の候補を渡した時は候補ごとに照らし、1 つでも引用が合わない（照らせない）候補があれば全体を断って台帳も候補も変えません。断る文に照らせなかった候補の番号が出るので、その候補は `--candidate` から外し、別の引用で `decision add --candidate` するか `decision skip --candidate` で片付けます。元の会話の記録がもう無い時は断られるので、`decision skip --candidate` で理由を残して片付けます。
- `decision skip`: 印のある発言だったが記録が要らないと判断した時に、理由だけを残します。人の言葉は残しません。
- `decision pending`: 未整理の候補（書き漏れを hook が見つけたが書かれなかった物）を見ます。候補には人の言葉が入っていないので、会話の記録が残っていれば該当の発言を読んで見せ、無ければ元の会話の記録が無いことを示します。1 件ずつ `decision add` か `decision skip` で片付けます。
- `decision list`: 有効な判断を一覧にします。`--all` で置き換え済みも出します。
- 記録済みの答え: 人の発言の全部が骨子の台帳（`intake brief set`）か頁の答えの取り込み（`approval create --from-reply`）に入った時は、その道具の出力に `decisionNote`（「この答えは記録済み。判断の台帳（decision add）には要りません。」）が出ます。その発言は候補にならないので、`decision add` は要りません。引用に入らなかった文が 1 つでもある発言・頁の答えの前後に字を足した発言は、今までどおり候補になります。印の置き場は `.harness/runtime/decisions/recorded/`（Git の外。発言の識別子・時刻・本文の sha256 だけで、本文は入りません）。
- 台帳から人の言葉が消えた時: `intake brief remove` か置き換え（AI の補い・資料・人の別の発言のどれでも）で、人の言葉がどの行にも残らなくなると、出力に `lostHumanWords`（消えた言葉と候補の番号）と `lostHumanWordsNote` が出て、その発言は未整理の候補に戻ります。別の決定なら `decision add --candidate <番号>` で残し、言い直しなら `decision skip --candidate <番号> --reason "言い直し"` で片付けます。候補に戻せなかった時は `lostHumanWordsFailed` に消えた言葉が出て、終了コードが 1 になります（台帳は書かれています。`decision add` で残します）。合意でない頁の答えの記録が上限（20 件）で消えた時は `droppedReplies` に候補の番号が出ます。
- 引用が長すぎる時: 引こうとした文が 200 字を超える時は、文の全体も一部も引けません。断りの文のとおり、発言の中の別の文を引くか、`decision skip --candidate <番号> --reason "…"` で片付けます。

書き漏れの検出: 終了時の hook（Stop）が、そのターンの人の発言に 4 種類の印（訂正・やらないこと・判断・答え）を見つけ、`decision add` も `decision skip` も無ければ、止めずに人の言葉を含まない候補（番号・種類・発言の識別子・時刻・会話の ID・会話の記録の場所）を残します。未整理の候補が 3 件以上になった時と、区切り（作業記録の checkpoint）で候補がある時だけ 1 回止め、まとめて片付けを求めます（`decision add … --candidate <番号>`・`decision skip --candidate <番号> --reason "..."`）。止めるのは終了時だけで、道具を使う前・編集の前には止めません。前に止めた時から人の新しい発言が無ければ、同じ会話で再び止めません（2 回目の終了の合図を持たない provider でも止め続けない）。相づち・礼だけの短い発言（「はい」「ありがとう」「了解」「OK」「助かります」など）と、指示・了承の形を含まない状況の報告の短文（「エラーが出ました」「動いた」「画面が真っ白です」「500 が返る」など。「〜です」で終わる物は状態や不具合を表す語を含む時だけ）は判断の印にしません（直前の AI の文が問いなら答えの印になります）。「それでいいです」「大丈夫です」のような了承と、「いいね」「よろしく」「正しくは B です」「今回は見送りです」のような了承・短い宣言・訂正は判断の印になります。台帳への書き込みの有無は会話ごとに見ます。終了時の hook が来ないまま終わった会話（許可待ちの中断・閉じた）と、最後のターンで会話の記録が新しくなかった会話の分は、次の会話の開始時の hook が、残っている会話の記録の場所から同じ検出をかけて候補にし、開始時の文の件数に含めます（持ち時間に上限があり、越えたら打ち切ります）。見直すのは、会話の記録の場所と会話の記録がどちらも 10 分以上更新されていない会話（動いている別の会話のターンの途中の発言は、その会話の終了時の hook に任せる）で、場所の時刻が 7 日より古い会話は見ません（許可待ちのまま閉じた会話を翌日以降の開始でも拾います）。場所の記録はファイルの時刻が新しい物から 50 件だけ読みます。7 日以内でも、見直しが読む場所の記録は新しい物から 50 件までで、それより古い会話は見直しません。前に見た所から大きさの変わっていない会話は、中身を読まずに飛ばします。ハーネスを更新して初めて見直す時は、前から残っている会話を候補にせず、今の大きさを見た所として記録するだけにします。見直しの候補が別の会話で片付けられても、元の会話の終了時の hook は、その会話に台帳への書き込みが無ければ自分の発言を候補にします。

会話の長さと費用: Claude Code では `.claude/settings.json` の statusLine が次のコマンドを動かします。

```text
node tools/agent-hook.mjs statusline --provider claude
```

入力の文脈の量と推定の費用（list 価格からの推定で、請求とは一致しない）を `.harness/runtime/usage/<会話の ID>.json`（Git の外）に残し、1 行の表示を返します。入力が壊れていても 0 で終わります。利用者が自分の statusLine を持つ時は、`.harness/local.json`（Git の外の人ごとの設定）か `product.config.json` の `session.statusLineChain` にそのコマンド（文字列か `[実行するもの, 引数...]` の配列）を書くと、その表示の後ろにつなげて出します（環境変数 `HARNESS_STATUSLINE_CHAIN` が先）。案件の `.claude/settings.json` の statusLine は利用者の `~/.claude/settings.json` の statusLine より優先されるので、更新の後に自分の表示が消えた時はここに書きます。閾値は同じ節の `session.thresholds`（`contextTokens` 既定 150000、`costIncreaseUsd` 既定 2、`humanTurns` 既定 20、勧める人の発言の下限 `minHumanTurns` 既定 3）で変えられます。文脈の量は、statusLine の値が無い時（端末の外の Claude Code、Copilot など）は会話の記録の使用量から読みます（実測）。Claude Code は AI の応答の使用量（入力とキャッシュのトークン数）、Copilot は呼び出しごとの使用量の記録（`session.usage_record` の `inputTokens`。窓の大きさ `maxPromptTokens` も受領に残します）です。使用量の無い記録だけ、記録の大きさからの推定（9 バイトで 1 トークン）を受領に残しますが、推定は実際との比が会話ごとに大きく違うので、文脈の量を理由には勧めません（compact の合図があった会話では勧めます。費用と人の発言の回数の閾値は推定の会話でも同じです）。閾値は最大ではなく今の文脈の量と比べます。終了時の hook が止めた（block した）時は、その理由の要約値だけを受領に残し、理由が次の入力として会話へ戻った発言（Copilot）を人の発言に数えません。受領の provider は hook の入力の形から決め（`transcript_path` は claude。ただし Copilot の `events.jsonl` を指す時は copilot。`transcriptPath` は copilot）、hook の引数と違う時は引数の値を `hookProvider` に残します。今の値が閾値を越え、区切り（作業記録の checkpoint）で、未整理の候補が無い時だけ、終了時の hook が止めずに新しい会話を勧める 2 行を出します（区切りは、そのターンの人の発言より後に作業記録の checkpoint が書かれた時です。1 行目に実測か推定かと人の発言の回数を、2 行目に台帳の有効な判断の件数を出し、0 件の時は `decision add` で残すよう促します）。人の発言が下限より少ない時（compact の後を除く）、注目の作業記録が人の判断待ち（`gate_status: pending`）の時、作業記録を作った後に checkpoint が無い時は勧めず、その理由を受領の `guidance.lastSuppressed` に残します。受領には、止めた回数・残した候補の数・その時の未整理の候補の数も残します。エージェントは勧めが出る前に台帳と作業記録を書き終えておきます。

## Bounded loop

```text
npm run loop -- init --session SESSION_ID --provider manual --max-iterations 8 --max-wall-minutes 120
npm run loop -- show --id LOOP_ID
npm run loop -- run --id LOOP_ID --execute
npm run loop -- record --id LOOP_ID --outcome progress --summary "sliceを検証" --evidence work/evidence/slice.md
npm run loop -- gate --id LOOP_ID --gate ui-mock
npm run loop -- approve --id LOOP_ID --evidence work/approvals/SESSION_ID/ui-mock.json
npm run loop -- stop --id LOOP_ID --outcome cancelled --reason "安全に中断"
```

manualは今のチャットで実装しchecks/stateをCLIに記録。headlessはproviderをclaude/copilotにし `--isolation-evidence work/evidence/isolation.json` を指定します。隔離記録を現在のsession/provider/branchと期限・根拠hashへ結び付け、init時のbyte hashを固定します。旧4項目だけの記録やpathのみの旧loopは実provider起動に使えません。以下は書式例で、承認や実際の期限・hashを自動で与えるものではありません。

```json
{
  "schemaVersion": 1,
  "kind": "loop-isolation",
  "sessionId": "SESSION_ID",
  "provider": "claude",
  "branch": "codex/PRODUCT_BRANCH",
  "status": "approved",
  "credentialScope": "development-only",
  "sandbox": "確認したOS隔離方式と開発用資格情報の制限",
  "actor": "実際に判断した環境管理者",
  "issuedAt": "2026-09-27T00:00:00Z",
  "expiresAt": "2026-09-28T00:00:00Z",
  "evidence": [{"path": "work/evidence/environment-review.md", "sha256": "根拠ファイルの実際のSHA-256"}]
}
```

記録だけでsandboxは作られません。実際に隔離環境を用意します。approved/actor/hashは本人認証・現在の資格情報/OS隔離の実証ではありません。Claudeのauto permissionもOS隔離ではありません。`loop run`はdry-runが既定。実行前後と完了直前にpolicy/requirement hashを確認。隔離記録は発行から最大30日で、未発効・期限切れ・根拠変更・branch変更を次の実行境界で拒否しblockedにします。旧loopや証拠を書き換えず、環境を再確認して新loopを初期化します。policy変更は別のレビュー済みloopに分けます。未record反復の黙った再実行は拒否します。

費用上限の範囲に注意してください。maxUsd/maxAiCreditsはprovider一回の起動へ渡す値です。同一checkoutのheadless runnerを固定の共有台帳で予約制御します。実起動には隔離記録に加え `work/budgets/headless-policy.json` が必要です。人が決めた費用枠と根拠をagentが記録し、loop initが版を固定します。Claudeには `--max-usd` の明示が必要、Copilotの `--max-ai-credits` 未指定時は30 credit（Copilot CLI 1.0.105が受け付ける最小値。実際に起動して確認）を予約し、同じ値をproviderへ渡します。copilotの時に30未満を渡すと、drive・loopは起動の前に拒みます（`--max-ai-credits は 30 以上で指定してください（Copilot CLI の最小値）`。claudeの時はこの値を見ない）。方針の形と予約の扱いは次の段落のとおりです。

方針は `schemaVersion:1, kind:headless-budget, status:approved, actor, limits:{usdMicros,creditMicros}, evidence:[{path,sha256}]`。1 USD/creditは1,000,000単位、非負safe整数で指定します。実際の費用判断なしにapprovedを記入しません。initが `work/budgets/headless-reservations.json` を作り、実起動前に上限額を原子的に予約します。予約は実支払額ではなく、成功・失敗・中断でも保持します。新loop/sessionでも残枠は共通です。台帳消失・方針変更・上限不足は停止し、削除や新loopでリセットしません。既存loopがあり台帳未導入の場合も自動移行しません。

1 起動あたりの上限（drive の `--max-usd`・`--max-ai-credits`）と台帳の大きさの決め方:

- 予約の総額: 台帳の予約は 1 起動に 1 つで、額は 1 起動の上限そのもの（実費ではない）。予約の総額は「起動の数 × 1 起動の上限」になる。1 task は少なくとも 2 起動（implementer と reviewer）を使い、審判・reviewer の不合格による再試行や reviewer の起こし直しで増える。
- 起こさずに待たせる時（`hold`）: 動いている task がある時、drive は新しい task を起こす前に起動の見込み（反復の上限の残りと台帳にあと入る起動の数の小さい方）を読む。動いている task がまだ使う起動（task ごとに implementer・reviewer のうちまだ一度も起こしていない役の数。再試行は数えない）と新しい task の 2 起動分がその見込みに入らなければ、その task を起こさず出来事 `hold`（`reason: "budget"`）を書く。見込みを読めない時（壊れた台帳など）も起こさず、`hold` に `error` を添える。
- 最初の 1 本: 動いている task が無い時は今までどおり起こし、台帳が尽きれば予約の時に `budget-ledger` で止まる。
- 台帳の大きさの目安: ここから導くと、同時に N 本を最後まで回すには台帳に少なくとも 2N 起動分（例: 1 起動の上限 1 USD で 2 本なら 4 USD）が要り、再試行の分はさらに要る。この目安はコードからの導出で、N=3 以上は試していない。
- 予約と実費の比（観察）: 実際の起動での観察（2026-11-07、Windows、Claude Code 2.1.318 / GitHub Copilot CLI 1.0.106、小さな task の 1 回の観察）では、Claude は 4 起動で予約 4 USD に対して実費の計 1.814 USD（1 起動 0.27〜0.65 USD）、Copilot は 2 起動で予約 60 credits に対して実費 0.66 と 0.33 の計 0.99 premium requests だった（account が legacy 課金の表示で AI credits の値は出ず、単位が違うので換算しない）。予約は実費よりずっと早く尽き、Copilot の reviewer 2 本は台帳（60 credits）を使い切って起動しなかった。
- 確かめていないこと: 別の大きさの task・別のモデル・別の版での比。

実績精算/返却・承認済み増額の移行操作は未実装です。通常のIDE対話、直接CLI、別checkout/worktree、runner外のreview、check内の外部呼出し、Databricks compute等はこの台帳の対象外です。provider側の厳密な課金停止や、案件全体の総費用上限を保証するものではありません。厳格な総費用制限が条件なら課金側の制限と対象全経路の管理が必要です。

1プロセスずつ時間制限します。実行中はrecord lockを保持するためloop stopは割り込めません。先にterminal/container側で停止し、子・孫プロセスの終了を確認します。crash後にlockが残る場合は記載PIDと副作用を調査してからそのrecordの.lockだけを解除し、outcomeを記録するかcancelしてください。孫プロセスの完全停止はOS/container側の責任です。費用はprovider側でsoft/hard上限を確認し課金側予算も設定します。hooksのcheckpoint要求は意味理解・自動要約ではありません。

監査是正後は、sessionがblocked/completed/pendingなら後続のloop処理を開始できません。sessionの完了も、関連loopにpending gate、未完了iteration、実行中lockがあれば拒否します。`session close --outcome blocked` は非同期実行中にも記録できますが、既に始まったprocessを強制停止した意味ではありません。実行結果が戻った境界で後続を止めます。terminal loopの未解決記録を消して完了にせず、旧sessionをblockedで残し、承認範囲と副作用を確認して新sessionに引き継ぎます。

### loop の checks の決まり方

`loop init` の checks は次の順で決まり、loop の記録の `checksSource` に残る: `harness.config.json` に `loop.checks` があればそれ（`config`）。無くて `work/verdict/<S>.json` がある session では `node tools/harness.mjs verdict run --session S` の 1 本（`verdict`。案件の受入条件の検査で回す）。どちらも無ければ従来の既定（`default`）。

### 駆動役（drive）の順序

`node tools/harness.mjs drive --session S` は、loop と同じ上限（`harness.config.json` の `loop` の反復・壁時計・1 プロセスの時間）と、`work/budgets/headless-policy.json` がある案件では同じ予算台帳を使う。provider の 1 起動（implementer も reviewer も）が 1 反復（同時に動く task の起動も 1 つずつ数え、番号は重ならない）。1 task の流れは直列で、審判に合格した task だけを依頼の枝へ入れる。

```text
select → worktree → implementer → (commit・work/ を除く) → 凍結ファイルの検査 → verdict run --task T --cwd <worktree>（記録しない run）
      → 回帰（done 済み task の AC を同じ worktree で、記録しない run） → merge（ff-only、だめなら squash）→ 本線で審判を回し直す（記録に書く）→ 記録を commit
      → review-context → review worktree を切る ┄（本線の順番待ちの外）┄ reviewer（別プロセス、cwd は review worktree）
      → （本線が進んでいれば、その task の AC を本線で記録しない run で回し直す）→ seal → task done → worktree を消す → 次の task
```

- 始める前に前提を確かめる（作業記録が active、`product-intent` が承認済み、`ui-mock` の受領証があれば承認済み、`verdict status` が承認済みで stale でない、枝が `main` / `master` でなく `work/` の外に未 commit が無い（`work/` は drive が記録として commit する）、進められる task がある、他の drive が動いておらず前回の worktree（review worktree `tmp/worktrees/<TASK>.review` を含む）が残っていない）。1 つでも欠ければ何も起こさず `prerequisite` で止まる。
- select は `depends_on` が全部 done の `planned` / `ready` の task を ID 順に見て、動いている task の全部と同時に走らせてよいもの（touches の 3 種類（ファイル・`uc:`・`screen:`）を全部宣言し、依存（推移的）が無く、どれも交わらない）を `--max-parallel N`（1〜4、既定 2）まで起こす。前回の drive が残した `running` / `verifying` の task（再開）と、touches の宣言が欠ける・判定できない task は、動いている task が無い時に 1 本だけで起こす。動いている task があって起こせない task は、出来事 `hold`（`task`・`reason`（`undeclared`・`undecidable`・`depends`・`overlap`、同じ受入条件 ID を `done_when` に書いた task 同士の `shared-ac`）・`with`（相手）・`owner`（宣言の欠けた側）・`values`（交わった値・欠けた種類））に 1 回だけ書く（上限で待つだけの task は書かない）。出来事 `select` の `concurrent` は起こした時に動いていた task。動いている task がある時は、起動の見込み（反復の上限の残りと台帳にあと入る起動の数の小さい方）から動いている task がまだ使う分（1 本につき implementer と reviewer の 2 から使った数を引いたもの。再試行は数えない）を引いて 2 未満なら、その task も起こさず `hold`（`reason: "budget"`・`room`・`needed`・`reserved`）に書く（予約が正本で、動いている task が無ければ今までどおり起こす。`--dry-run` の `parallel`・`holds` も同じ見込み）。
- 同時に進むのは implementer の試行（worktree → implementer → worktree の審判と回帰）と独立 reviewer。本線を触る所は本線の順番待ちで 1 本ずつ（先に審判を終えた task から。後の枝は squash で入る）で、2 回に分かれる: 1 回目は merge → 本線の審判 → 記録の commit → review-context → `verifying` → review worktree（`git worktree add --detach tmp/worktrees/<TASK>.review <その時の HEAD>`）を切るまで、2 回目は review worktree の片付け → （reviewer の間に本線の HEAD が進んでいれば、その task の AC を本線で記録しない run で回し直し、不合格なら `post-merge-verdict` で止まる。出来事 `post-merge-verdict` の `recheck: true`）→ seal → done → 片付けまで（merge 済みの再開を含む）。reviewer はその間の順番待ちの外で走るので、先の task の reviewer の間に後の task の merge と本線の審判が進む。受領証は審判の記録全体ではなく、その task の AC の検査と結果の digest を結ぶ（[審判の使い方](VERDICT.md) の「受領証が結ぶ審判」）ので、他の task が記録を書いても失効しない。同じ受入条件 ID を `done_when` に書いた task 同士と、done 済みの task と受入条件を共有する task は並行にしない（`shared-ac`）。reviewer-modified は review worktree の `git status` と HEAD と今の枝、reviewer の起動の直前と直後の repo の枝とタグの一覧（`refs/heads`・`refs/tags`。`refs/remotes` は見ない。数えない枝は上の `reviewer-modified` の説明のとおり（本線の枝と並行の lane の `drive/<TASK>` は除く。起動の時点で終わっていた task の `drive/<TASK>` は、作成では数え、移動・削除では数えない。reviewer の対象の task 自身の `drive/<TASK>` は数える）。タグは作成・移動・削除をどれも数える。直前か直後の一覧が読めなければ、新しい枝・枝の移動・削除・タグは数えない（review worktree の今の枝は見る））に加え、1 回目の順番待ちの最後と 2 回目の始めの本線の `work/` の外の状態でも見る。worktree の審判と回帰は審判の記録に書かない run（記録しない run）なので審判の順番待ちを通らず、他の task の merge から done の間も待たずに進む。記録を書く `verdict run`（merge の後の本線の審判と局面 F の全件）は 1 本ずつ。worktree の回帰は worktree を切った時に done だった task だけ、凍結の検査の差分は worktree の基点から。
- 同時に動いている task のどれかが止まったら、新しい task を起こさず、動いている task を終わりまで進めてから、最初の停止の理由・文言で 1 回だけ止まる（checkpoint と記録の commit は 1 回。他の停止は文言に並べ、状態の `stops: [{ task, code, text }]` に全部残す）。状態の `budgets.maxParallel` は同時数の上限。`--dry-run` は次に起こす組（`parallel`）と起こせない task の理由（`holds`。上限で待つ task は `limit`）も出す。`--max-parallel 1` では並行の無い時と同じ順番・結果。
- worktree は `git worktree add tmp/worktrees/<TASK> -b drive/<TASK> <依頼の枝>`。implementer は worktree を cwd に、reviewer は review worktree（記録の commit の後の本線の HEAD を detached で切ったもの。書いても本線に入らないが、書かない約束は同じ）を cwd に、別プロセスで起こす。reviewer の後、drive は review worktree の hook の記録を証拠へ写し、`work/` の外の変化と、review worktree の今の枝の名前（`branch`。detached なら `null`）と reviewer の間に新しくできた枝（`createdBranches`）と、既にある枝の移動（`movedBranches`。各要素は `name`・`from`・`to`）・削除（`deletedBranches`。`name`・`from`）、タグの作成（`createdTags`。`name`・`to`）・移動（`movedTags`。`name`・`from`・`to`）・削除（`deletedTags`。`name`・`from`）を `review-worktree-changes.json` に残してから worktree を消す（`from` は起動の直前の値、`to` は直後の値で、枝と軽量タグは commit、注釈つきタグはタグの object。タグと枝の移動・削除のキーは後から足したもので、今までのキーは変えない。`--force` は使わない。枝・タグは消さない・戻さない。出来事 `review-worktree`）。人が消す時も強制しない（会話の hook の command-policy も `git worktree remove` の強制（`-f`・`--force`）を止める。止める形は次の項）。
- merge は ff-only を試し、できない時と、task の枝の履歴に `work/` に触る commit がある時は squash にする。drive は審判の前に task の枝を「worktree の基点＋ `work/` を含まない 0〜1 個の commit」に整える（implementer の commit を `reset --soft` で基点まで畳み、`work/` を基点に戻して 1 つの commit にする）ので、1 本ずつなら ff で入り、片付けの `git branch -d` で枝が消える。squash になるのは、並行の task の merge で依頼の枝が先に進んで ff できない時と、履歴に `work/` に触る commit を含む枝（0.14.0 より前の drive が残した、整える前の枝など）だけ。squash で入れた枝は git から見て未 merge なので `-d` が通らず、内容が依頼の枝に入っているその時に限って、merge の後の片付けで drive 自身が `-D` で消す（出来事 `cleanup` の `forced: true`）。人が消す時に `-D`・`--force` は使わない（会話の hook の command-policy も `git branch` の強制削除を止める。`-D`、`-d` と `-f` の組み合わせ（`-d -f`・`-f -d`・`-d x -f`、順番・位置を問わない）、旗の束（`-df`・`-fd`・`-qD`）、長い旗とその省略形（`--delete --force`・`--del --forc`・`--delete -f`）のどれも止める。`--` の後ろは枝の名前として見ない。ただし値を別の語で取る旗（`--format`・`--sort`・`-u` など）の値としての `--`（`git branch --format -- -D x`）は旗の終わりにしない）。既存の枝を上書きする操作も同じく止める: `git branch` の強制の付け替え（`-f`・`--force` とその省略形。開始点を省いた `git branch -f x` も）、強制の改名・複写（`-M`・`-C`、`-m -f`・`-c -f`・`--move --force`・`--copy --force`、旗の束 `-fM`・`-Mf`・`-qM`）、`git checkout -B`（`-fB`・`-qB`）、`git switch -C`・`--force-create`（省略形 `--force-c` も。`-qC`）、`git worktree add -B`（どれも名前を続けて書く `-Bfeature/x`・`-Cmain2` も）、作業中の変更を捨てて枝を作る `git checkout -fb`・`git switch -fc`（`-fbfeature/x` も）、`--discard-changes` とその省略形（`--di` から）。`-m`・`-c`・`checkout -b`・`switch -c`・`worktree add -b`（`-bfix/x` のように名前を続けて書く形も）は既存の名前では git が失敗するので止めない。`git branch` の値を取る旗の値（`--sort -refname`・`-uorigin/feature`）は旗として数えない。参照・タグ・reflog・到達できない commit を消す操作も同じく止める: `git update-ref`（`-d`・`--stdin`・付け替えを含め旗に関係なく全部）、`git tag -d`・`-f`・`--delete`・`--force`（省略形 `--del`・`--forc` も。値を取る `-m`・`-F`・`-u` より後ろの文字は読まない）、`git reflog drop`、`git reflog delete`（`-n`・`--dry-run` を除く。後の `--no-dry-run`（省略形 `--no-d` も）で取り消した形と、`--`・`--end-of-options` の後ろの `-n` は除かない）、`git reflog expire` の `--expire`・`--expire-unreachable`（省略形 `--expire-u` も。`=` の値と次の語の値）が `never`・`false` 以外のもの、`git gc --prune=<期限>`（`--pru=now` も。`never` を除く）、`git prune`（`-n`・`--dry-run` を除く。取り消しの読み方は `reflog delete` と同じ）、`git repack -a -d`（`-ad` も）、`--cruft`・`-A` でも `--cruft-expiration`・`--unpack-unreachable` に `never` 以外の期限を渡す `git repack`（`-a -d --cruft --cruft-expiration=now`・`--cruft -d --cruft-expiration now`・`-A -d --unpack-unreachable=now`。repack では `=false` も消すので止める。期限の旗の次の `--cruft` は値として読む）、残す旗を後の `--no-cruft`・`--no-keep-unreachable` で取り消した `git repack`、値を取る旗（`--keep-pack` など）の値や `--`・`--end-of-options` の後ろに置いた `-k`・`-A`・`--cruft`（git は残す旗として読まない）、`git filter-repo`、全体の旗 `-c gc.pruneExpire=…`・`-c gc.reflogExpire=…`・`-c gc.reflogExpireUnreachable=…` と、同じキーを環境変数 `GIT_CONFIG_PARAMETERS`・`GIT_CONFIG_KEY_n`（値は `GIT_CONFIG_VALUE_n`）で渡す形（`never`・`false` を除く）。`git gc`・`gc --prune`（値なしは 2 週間の既定）・`gc --prune=never`、`git reflog`・`reflog show`・旗の無い `reflog expire --all`・`reflog expire -n`（`--dry-run`）・`reflog delete -n`（`--dry-run`）、`git tag v1`・`tag -a -m x v1`・`tag -l`・`tag -n1`、`git prune -n`・`--dry-run`、`git repack -A -d`・`repack -d`・`repack -a`・到達できない object を残す `repack -a -d -k`（`-adk`・`--keep-unreachable`・`--keep-pack x.pack -k`）・`repack -a -d --cruft`・`repack --cruft -d`、`git worktree prune`・`git remote prune`・`git fetch --prune` は止めない。作業中の変更・未追跡のファイルごと worktree を消す `git worktree remove` の強制も同じく止める: `-f`・`--force`、長い旗の省略形（`--f`・`--fo`・`--forc`。git が値を取らない旗として拒む `--force=x` も止めすぎる側で止める）、ロック中の worktree を消す `-f -f`・`-ff`・`--force --force`、パスの後ろに置いた `-f`（`git worktree remove ../w -f`）、後の指定が勝つので取り消しの後に指定し直した形（`--no-force --force`・`-f --no-force -f`）。後の `--no-force`（省略形 `--no-f` から）で取り消した形（`--force --no-force`・`-f --no-f`）、`--`・`--end-of-options` の後ろの `-f`（git はパスとして読む）、強制なしの `git worktree remove ../w`（変更・未追跡のファイルがあれば git が拒む）、ファイルを失わない `git worktree move -f`・`git worktree add -f`、`git worktree lock`・`unlock`・`prune` は止めない。`git fetch`・`git pull` で既存のローカルの枝・タグを強制で付け替える形と、ローカルにしか無いタグを消す形も同じく止める: 行き先がローカル（`refs/remotes/` 以外。`origin/x` のような省略形は `refs/heads/` になる）の refspec に `+` が付く形（`git fetch origin +X:main`・`+X:refs/tags/v1`・`git fetch . +X:main`・`git pull origin +X:main`）、同じ refspec に強制（`-f`・`--force` と省略形 `--fo`・`--forc`）・今いる枝の更新（`-u`・`--update-head-ok`）・prune（`-p`・`--prune`）が付く形（`git fetch -f origin X:main`・`git fetch -fu origin X:main`・`git fetch --prune origin 'refs/tags/*:refs/tags/*'`）、`git fetch -f origin tag v1`、強制と `--tags` の組（`git fetch -f --tags`）、fetch の `--prune-tags`・`-P`（`git fetch --prune --prune-tags origin`・`-pP`。保存された設定の prune は読めないので prune の有無は見ない）、`--refmap` の値と全体の旗 `-c remote.<名前>.fetch=…` の refspec（`+` 付きでローカルの行き先なら、どのサブコマンドでも止める）、`-c fetch.pruneTags=…`・`-c remote.<名前>.pruneTags=…`（偽の値を除く）。`--` の後ろも refspec として読み、値を取る旗（`--depth`・`-j`・`-o` など）の値は読み飛ばす。refspec の無い `git fetch -f`・`--force`（remote-tracking だけを動かす）、`git fetch`・`git fetch origin`・`--prune`・`--all --prune`・`--tags`、行き先が `refs/remotes/` の refspec（`+refs/heads/*:refs/remotes/origin/*`）、`+` の無い `git fetch origin X:main`（早送りでなければ git が拒む）、行き先の無い `git fetch origin +x`、`--multiple` の後ろの remote の並び、`git pull`・`pull -f`・`--ff-only`・`--rebase` は止めない。`.git/config` に保存された refspec・prune の設定と `--stdin` の refspec は読めない。gh 経由でローカルの枝（行き先を書けばリモートのフォークの枝）を強制で付け替える `gh pr checkout <PR> --force`（`-f`・`-fb x`、既定の別名 `gh co`）・`gh repo sync --force`（`--force=…`、行き先 `owner/repo` も）も、`-R`・`-b`・`-s` の値を飛ばして同じ理由で止め（`sudo`・`bash -c`・`gh.exe` などで包んだ形も）、強制でない `gh pr checkout 12`・`gh repo sync` とほかの gh（`gh pr create` など）は止めない。`gh api` での参照の書き換え・`gh pr merge --admin`・利用者が定義した gh の別名は見ない。git の下位コマンドの実行ファイルを直接呼ぶ形（`git-push --force`・`git-update-ref -d refs/heads/x`・`git-filter-branch`・`git-commit --no-verify` など。パス・`.exe`・大文字の違い、`npx`・`npx dotenv --`・`bash -c`・`sudo`・`PATH=…` で包んだ形、package.json のスクリプトの中も）は、上の規則・hook の迂回・無人の deny で判定しているサブコマンドだけを `git <サブコマンド>` に読み替えて同じく止める。`git-lfs`・`git-crypt`・`git-flow` などの別の道具は読み替えない。片付けの手順は下の再開の項。
- task の枝に `work/` は入れない（本線の記録が正本。worktree 側の hook の記録は `work/evidence/drive/` に写してから捨てる）。drive は task ごとに本線で `work/` を commit するので、依頼の枝は記録ごと PR にできる。
- 審判 fail・回帰の fail・reviewer が pass でない時は、同じ task を 2 回まで再試行する（失敗の報告や reviewer の所見を次の prompt に入れる）。3 回目で task を `blocked` にして `retry-limit` で止まる。
- 全 task が done / cancelled になると局面 F: 本線で `verdict run --session S`（全件）、統合契約を持つ task があればその確認。合格で `awaiting-human` にして checkpoint を書き、終了 0。人の確認は既存の `release-work` の前。
- `--once` は task を 1 つ done にして止まる（canary 用）。`--dry-run` は前提検査と「次に起こす task」「起動引数」を出すだけで何も起こさない。
- 止まった後の再開は同じ `drive --session S`（新しい drive の id で上限を取り直す）。task が `blocked` なら、人が原因を直して `task update --status ready` で戻してから打つ。
- merge の前に止まった task は `tmp/worktrees/<T>` と枝 `drive/<T>` が残り、次の drive は前提検査（`prerequisite`）で止まる（merge の後に止まった時は drive が片付けるが、消せなかった時は同じく残る）。片付けの手順は作業記録の `next` と、次の drive の前提検査の文に出る（merge の前に止まった時の停止の文言には入らない。merge の後に消せなかった時は停止の文言にも出る）: `git worktree remove tmp/worktrees/<T>` → `git branch -d drive/<T>`。`-d` が拒んだら、依頼の枝に入っていない実装が枝に残っているので `git log <依頼の枝>..drive/<T>` で中身を確かめ、残すなら `git branch -m drive/<T> keep/<T>` で名前を変える（捨てるかは人が決める）。整えた枝は正味の変更が無ければ基点のままなので `-d` で消える。`git worktree remove` が拒んだ時（worktree に変更・未追跡のファイルが残る時。止まる道で枝を整えるのに失敗した時などに起こりうるという、git の仕様からの推測）の手順は確かめていない。`--force` で消す前に worktree の中身（`git -C tmp/worktrees/<T> status`）を確かめる。

## Verification / completion

独立verifierは実装を変えずに試験を再実行しreview JSONを作成。判定不能はnot-run、問題はfailです。

```json
{"reviewer":"independent-reviewer","provider":"manual","independent":true,"acceptance":[{"id":"AC-01","status":"pass","evidence":["work/evidence/actual-result.md"]}]}
```

```text
npm run evidence -- seal --review work/reviews/review.json --session SESSION_ID --requirement docs/product/requirements/受注-要件定義.md --artifact src/data_products/orders/job.py
npm run loop -- record --id LOOP_ID --outcome achieved --summary "全受入条件を独立検証" --evidence work/evidence/actual-result.md --verifier-evidence work/reviews/SESSION_ID.receipt.json
node tools/harness.mjs session close --id SESSION_ID --outcome completed --summary "全受入条件を独立検証" --verifier-evidence work/reviews/SESSION_ID.receipt.json
```

requirementの `- AC-01:` 形式の全項目が必要。sealはsnapshot固定で、reviewerの本人認証や判断の正しさの保証ではありません。別reviewer・CI・branch protectionが必要。pending gate、変更hash、証拠なし完了を拒否します。

審判（`work/verdict/SESSION_ID.json`）がある session では、順序は「人が `verdict-contract` を承認 → `verdict run --session SESSION_ID --task TASK_ID` が全 pass（終了 0）→ 独立 reviewer の review JSON と `task seal` → `task update --status done`」です。task の `done` は、承認済みの審判で（承認が無い・`revoked` なら拒否）、承認で固定したファイルが変わっておらず、対象 AC の項目が全部 `pass` で、受領証が結んだ審判の値が今の記録と一致する時だけ通ります（今の受領証は、その task の AC の検査と結果の digest `task-verdict:<sha256>` を結ぶ。以前の受領証は verdict JSON の sha256）。reviewer には `verdict status --session SESSION_ID` の結果も渡し、reviewer は合否を書き換えず「意味」（要件の漏れ・勝手な仮定）を見ます。審判が無い session は従来どおりです（[審判の使い方](VERDICT.md)）。

loopを利用している場合だけ `loop record --outcome achieved` を実行します。直前に未recordの `loop run --execute` がありchecksがpassしている必要があります。progressを記録済みなら、最終checksの反復をもう一度実行してからachievedを記録します。session:close自体はloopの存在を必要としません。

## Evaluate / release / update

ハーネス開発元のmain公開は、開発元だけにある開発・公開の手順書に従います（案件には配りません）。新版作成・stamp・更新試験までが公開の範囲です。案件のDatabricks配備とは別です。

```text
node tools/harness-publication.mjs guard-status
node tools/harness-publication.mjs install-hook
node tools/harness-publication.mjs check --base OLD_MAIN_SHA
node tools/harness-publication.mjs check --committed --base OLD_MAIN_SHA
```

`install-hook`は開発元だけに導入し、既存hook/configは上書きしません。`check`は旧cacheへ逃げず現在のsourceを検査します。`--base`は取得済みの正確なcommit SHAで比較し、`--committed`は送信対象のcommitとの一致も検査します。検査成功だけで公開・品質受入を認定するものではありません。

```text
node tools/harness.mjs eval prepare --id candidate-001 --revision COMMIT_SHA
node tools/harness.mjs eval record --plan work/evals/candidate-001/plan.json --result work/evals/candidate-001/runs/RUN_ID/result.json
node tools/harness.mjs eval compare --baseline work/evals/baseline/plan.json --candidate work/evals/candidate-001/plan.json
node tools/harness.mjs release normalize --yes
node tools/harness.mjs release create --version 0.3.2 --stamp-template
node tools/check-release.mjs
node tools/harness.mjs release baseline --manifest harness/base-release.json
```

各runは同じfixture/成功条件でproviderごと3回以上、isolated checkoutで実行。plan作成ではモデル実行・課金は起きません。未実行を記入済み成功にしないでください。release snapshotの作成は公開・品質認定ではありません。conflictの統合はPRでレビューします。

`--stamp-template` はproduct.config.jsonの無いハーネス開発元専用。配布payloadを `.harness/releases/<version>/` に保存し、原本manifestを `harness/base-release.json` に出力します。このファイルは自己hash対象から除外し、reviewしたrelease commitへ含めます。初回setupがbaselineを自動登録するため、通常はbaselineコマンドを別途実行する必要はありません。旧案件で手動登録する場合も**元のrelease manifest**だけを使い、案件の現状から作ったsnapshotを基準にしてはいけません。既存baselineの上書き、版のdowngrade、同じ版の異なる内容は拒否します。

hashは供給元の本人認証ではありません。信頼するupstreamのcommit/tagを確認して取得してください。package.json/package-lock.json、README、.vscodeは案件所有なので、releaseのmigration案内に沿って別途差分レビューします。

raw-byte hashをOS間で保つため、管理対象textはPowerShellを含めLFへ統一します。`release normalize --yes`は対象textのCRLFのみを機械変換し、binary・案件所有ファイルを変えません。既存のbaselineを作り直す操作ではありません。改行変更をレビューし、asset同期とテスト後にstampしてください。`.gitattributes`と`.editorconfig`の案件独自変更もconflictとして保護します。

## 基盤の決め事（platform）

本番か開発かを配備先の名前で決めず、基盤の決め事（`platform.config.json`）の役割と規則で判断する。詳細は[PLATFORM_RULES.md](PLATFORM_RULES.md)。決め事が無い案件は配備先の名前で判断し、`-t dev` の1つだけとプロファイルの明示（`--profile 名前`）が要る。

```text
node tools/harness.mjs platform init --file 環境の一覧.json --actor 利用者名 --evidence 判断の記録
node tools/harness.mjs platform update --file 変更.json --actor 利用者名 --evidence 判断の記録
node tools/harness.mjs platform import --source shared/platform.json --sha256 共有元の指紋 --actor 利用者名 --evidence 判断の記録 [--targets JSON]
node tools/harness.mjs platform show
node tools/harness.mjs platform check --target dev --profile DEV [--var 名前=値 (repeat)] [--bundle apps/x]
```

`--bundle` は入れ子の Bundle（案件のルートの下の `databricks.yml` のあるフォルダー）を確かめる時に付ける。`databricks` の呼び出しをその場所で行い、記録と指紋にその Bundle と場所を入れる。hook は配備を起こす場所（`cd` の行き先か作業フォルダー）から上へたどって最初の `databricks.yml` を Bundle とし、入れ子ならその場所の確認で照合する（ルートの確認では通さない。場所を決められない配備は止める）。案件の外・絶対パス・存在しない場所・ファイル・`databricks.yml` の無い場所は受け付けない。

`init|update|import` は利用者の判断の記録が要り、`work/evidence/platform/` に変更の記録を残す。`platform.config.json` はAIが直接編集できない。`check` は読み取りだけで、合格の記録（`.harness/runtime/platform/`、60分有効）と証拠（`work/evidence/deployments/*-check.json`）を書き、不合格は終了コード1。配備・実行のコマンドはプロファイルを明示して `databricks` を直接1行で書く。hookが確認の記録を照合し、通す時に `work/evidence/deployments/` へ許可の記録を書く（配備の結果ではない）。

出す版が履歴に残っているか（未コミットの変更・未追跡の件数とうち `work/` の記録の件数、HEAD、リモート、upstream と未 push の件数）は `node tools/harness.mjs git-state [--json]` で見る。読み取りだけで止めず、状態にかかわらず終了コード0。`platform check` の実行時にも、チェックの前の状態の同じ要約を標準エラーに出す（標準出力のJSON・保存する記録・合否は変えない）。本番など人が行う反映では、どの版を出すかを利用者が決める。dev への配備では件数と HEAD を記録するだけで、止めず聞き直さない（`release-work`）。

## Databricks の公式 skill（official-skills）

```text
node tools/harness.mjs official-skills ledger --manifest manifest.json --cli-compat cli-compat.json --release v0.2.61 --cli-release v1.30.0 [--checked-at YYYY-MM-DD] [--write]
node tools/harness.mjs official-skills ledger --check
node tools/harness.mjs official-skills recheck [--skills-dir DIR] [--json]
```

`ledger` は上流のタグの `manifest.json` と CLI の `internal/build/cli-compat.json` から、公式 skill の名前と状態の台帳 `harness/databricks-official-skills.json` を作る（`--write` が無ければ標準出力。手で持つ `notes` は作り直しても残る）。`ledger --check` は台帳を確かめ、workloads が experimental の skill を引いている時と台帳が読めない時だけ終了 1。古さ（確認日から 45 日）と、同梱にあって上流に無い skill は警告だけ。`harness check` も同じ誤りだけを失敗にする。`recheck` は公式の誤りへの上書き（`harness/vendor-patches.json`）の目印が、公式の skill のフォルダー（既定は `~/.databricks/aitools/skills`）にまだあるかを示す（まだ要る・直っている（外す候補）・ファイルが無い）。結果にかかわらず終了 0。上書きの規則は [公式スキルの確認事項の翻訳](DATABRICKS_DECISION_ADAPTER.md)、更新の手順は [provider の互換性](PROVIDER_COMPATIBILITY.md)。global の公式 skill と案件の同梱の重なりは `harness:doctor` の `databricks-official-skills-global` が示す。この検査は警告（warn）なので、`harness:doctor --strict` では、global に案件と同名の公式 skill がある時（と global のフォルダーが読めない時）に終了 1 になる。

## 見直しの期日（freshness）

```text
node tools/harness.mjs freshness [--json] [--today YYYY-MM-DD]
```

確かめた日を持つ文書・台帳・知見のうち、見直しの期日を過ぎた物を 1 行ずつ示す（パス・確認の日・期日・過ぎた日数）。読むだけで何も書かず、過ぎた物があっても終了 0（引数の誤りだけ終了 1）。過ぎた物は、公式の文書で確かめ直してから使う。`docs/harness/`・`harness/`・`vendor/` の物はハーネスが配る物で、ハーネスの更新で置き換わる（最新の版でも期日を過ぎている物は、公式の文書で確かめ直してから使う）。`docs/product/` の物（標準の文書・案件の知見）は案件の持ち物で、ハーネスの更新では置き換わらない。公式の文書で確かめ直し、ハーネスの新しい版の標準の文書と見比べて直す。出力の末尾の案内は、過ぎた物の中にある方だけを出す。

| 見る物 | 確認の日 | 期日 |
|---|---|---|
| `docs/product/standards/`・`docs/harness/operations/`・`docs/harness/design/` の文書（先頭 12 行） | `最終確認:` か `確認日:` の日付 | `次の見直し:` の日付。無ければ確認の日から 90 日 |
| `harness/toolchain.lock.json`・`harness/workloads.json`（`verifiedAt`）、`vendor/databricks-skills.lock.json`（`retrievedAt`） | その欄の日付 | 確認の日から 90 日 |
| `harness/databricks-official-skills.json`（`checkedAt`） | その欄の日付 | 確認の日から 45 日（`official-skills ledger --check` の古さと同じ） |
| `docs/harness/knowledge/`・`docs/product/knowledge/` の知見（`status: current` の物） | `verified_at` | `review_after` |

日付の行が無い文書は対象外。日付が `YYYY-MM-DD` の形に合わない物・読めない台帳は「日付を読めない」として知らせる。`--today` は、その日の時点で見る時に付ける（既定は今日）。`harness:doctor` も、過ぎた物がある時に知らせ（`NOTE standards-freshness`）を出す。`docs/product/` の物が含まれる時は、その件数も示す。知らせは検査の数に入らず、`--strict` でも終了コードを変えない。

## 追加要望・task単位証拠

追加の依頼の進め方は[FOLLOWUP_CONTROL.md](FOLLOWUP_CONTROL.md)、状態を変えない`task note`、`task review-context|seal|reverify`は[TASK_VISIBILITY.md](TASK_VISIBILITY.md)を参照。利用者がこれらのコマンドを覚える必要はなく、エージェントが自然言語の依頼から操作する。

保存・永続読取の統合taskは作成時に`--integration-contract`・`--integration-release`・`--integration-environment`を関連付ける。`integration check --contract PATH`は読取診断でありDBを操作しない。形式と限界は[INTEGRATION_CONTRACT.md](INTEGRATION_CONTRACT.md)。

## 案件全体の読取診断

`project check`、`project status [--json]`、`project impact --id DATA-01`を追加。索引は既定`work/project.json`。全セッションのタスクを残し、設計ID・機能母集合・リリース所属・関連付けを照合する。構造成功は工程承認や完成認定ではなく、既存`context/status`の自動置換もまだ行わない。書式・対象外・上限・未実装は[PROJECT_INDEX.md](PROJECT_INDEX.md)を参照。

版付きの記録は `project snapshot / baseline / review-record / stage-check`。大きな変更の工程レビューを記録する任意の道具で、編集の前提条件ではない（0.9.0）。記録形式、更新のexpected revision、独立review・失効・回復・本人認証の限界は[PROJECT_STAGES.md](PROJECT_STAGES.md)を参照。

`project migration-status` と `project initialize --index work/CANDIDATE.json --expected-hash HASH` は[移行手順](PROJECT_MIGRATION.md)。全体の索引は任意で、無くても編集は止まらない。`project review-reuse --stage design --from-review HASH` は新旧差分に対する持越し診断であり、自己承認ではない。

`session resume --id ID --expected-revision HASH --summary TEXT --owner-stopped` と完了訂正、done taskの `--verification-session ID` は[会話間継続](TASK_CONTINUATION.md)。resumeは旧pending/gate/loop/予算を保持する。

`session claim --id ID` は、進行中（active）の作業記録に今の会話を結ぶだけの命令。別の会話で作業記録の続きを始める時に使う。作業記録の状態・`resume_epoch`・最終記録の時刻は変えず、`branch`・`head` を今の git から書き、末尾に「引継ぎ」の塊（前の持ち主の 1 行と現在地の行）を足す。出力は JSON で、`claim.bound`（結んだか。環境に会話の ID が無い時は false で、hook の予定の道で結ばれる）、`claim.previousOwner`（前の持ち主の provider・状態 `responding`/`idle`/`stale`・最後に見えた時刻）を返し、前の持ち主が応答中の時は先頭の `notice` に注意が入る。別の会話が持っていても止めずに移し、結び付けの履歴に 1 行残す。`--id` が無い・作業記録が無い・進行中でない時は終了 1 で、台帳も作業記録も書かない（閉じた・止めた作業記録は `session resume`）。結び付けの仕組みと手順は[会話間継続](TASK_CONTINUATION.md)の「会話と作業記録の結び付け」。

```text
node tools/harness.mjs session claim --id SESSION_ID
```
