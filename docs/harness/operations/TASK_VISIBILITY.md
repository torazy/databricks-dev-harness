# タスクと現在地の運用

通常はエージェントが操作する。利用者は「商品登録を作りたい」「今どこまで進んだか」「続けて」と自然言語で依頼すればよい。この仕組みは自動実行schedulerではなく、作業の正本と表示である。

## 利用者に返す表示

着手、作業の切替、確認待ち、失敗、終了時に、対象session、task一覧の要約、現在の作業、次の行動、必要な人の判断を返す。実行中processを確認していない場合は記録上の状態として説明する。詳細は以下で再生成できる。

```text
node tools/harness.mjs context
node tools/harness.mjs context --session SESSION_ID
node tools/harness.mjs status --session SESSION_ID --json
node tools/harness.mjs status --all
node tools/harness.mjs status --session SESSION_ID --write
```

`--write`だけが`work/STATUS.md`へsnapshotを保存する。生成日時の時点の表示であり、最新の正本はsession/task。既存の非生成file・人が編集したsnapshotは上書きしない。snapshotを手で更新せず、statusを再実行する。Markdownの直接表示に加え、JSONも同じ状態を返す。

既定は8session、各8task。省略件数を表示し、`--all`で全件参照する。明示した`--session`を優先、次に`HARNESS_SESSION_ID`を使う。指定のない一覧を「一番新しいものが今の案件」という指示として扱わない。不明・終了済みfocusなら停止して記録を確認する。hookが起動するproviderプロセスへ環境変数を渡す場合も、この値は承認ではない。

### 最終記録からの経過とコミット数

各sessionの「最終記録」の行に、記録してからの経過と、その後のコミット数を添える。例: `- 最終記録: 2026-10-02T03:00:00Z（19日前。以降のコミット 31件）`。

- 経過は `last_checkpoint`（開始時と checkpoint で更新）から今までの時間。「1分以内」「N分前」「N時間前」「N日前」で出す。未来の時刻は「1分以内」とし、負の値は出さない。
- コミット数は、起点より後の、マージでない、`work/` 以外を変えたコミットの数。起点は「最終記録の時刻」と「そのsessionのファイルを最後に変えたコミットの時刻」の遅い方。記録とコードを一緒にコミットしても、そのコミットは数えない。`work/` だけのコミットも数えない。時刻はコミットの記録日時（committer date）で比べる。
- 1件以上なら「現在地が古い可能性があります」と添える。このsessionの続きなら、現在地を確かめて `session checkpoint` で更新する。別の作業のコミットも数えるため、件数だけで古いと決めない。
- 数えられない時は「コミット数は確認できません」と出し、表示は止めない。git が無い、時間切れ、git の管理外、案件のフォルダーが git のトップでない（親のリポジトリの中にある）、コミットが無い時が当たる。shallow clone では少なく数えることがある。
- 読み取りだけで、ファイルも git の index も書き換えない。git は1回の表示で3回まで、合計5秒までに収める。外から渡された `GIT_DIR`・`GIT_WORK_TREE`・`GIT_INDEX_FILE` は使わない。
- JSON では各sessionに `elapsedSeconds`（経過の秒数）、`commitsSinceRecord`（数えられない時は null）、`commitCountReason`（null の理由。`git-unavailable`・`git-timeout`・`not-a-repository`・`outside-project-root`・`no-commits`・`git-failed`・`no-checkpoint`）が入る。

### 番・持ち主・現在地

開始時の文の作業記録の一覧には、作業記録ごとに次の 2 行が出る（`context --json` では各 session の `turn`・`owner`・`position`）。持ち主は会話の持ち主の台帳（結び付け方は [会話が変わったときの継続](TASK_CONTINUATION.md)）から、現在地は git から道具が読む。AI が書く欄ではない。

- `- 番: <番>（すること）／持ち主: <provider>・<状態>・最後に見えた <時刻>`。持ち主が無ければ「無し」。状態は、依頼と道具の前で「応答中」、応答の終わりで「応答を終えた」、応答中のまま 30 分見えないと「止まっている」。応答を終えた会話が人の返事待ちか終わったかは区別できない。括弧の「すること」は、人の番と引継ぎ漏れの恐れの時だけ添える（ほかは作業記録の「次」）。
- `- 現在地: 記録の時 <枝> <HEAD> → 今 <枝> <HEAD>。記録の後のこの作業のコミット N件（SHA と件名。最大 5 件）・それ以外 M件。未コミット: この作業 X件・誰の物か分からない Y件`。「この作業のコミット」は、この作業記録を持った会話が作ったと台帳にある物だけで、別の作業記録の会話の物・持ち主の分からない物（人が端末で打った物を含む）は「それ以外」に数える。範囲は記録の時の HEAD から今の HEAD までで数えるので、記録と同じ秒のコミットも落とさない。`work/` だけのコミットと `work/` の中の未コミットは数えない。記録の時の HEAD が今の枝に無い時（rebase・reset など）は「記録の時の HEAD が今の枝に無い」と出し、数は出さない。記録の時の HEAD が無い古い作業記録は、上の「以降のコミット N件」と注意のままにする。

番は次の順に当てはめ、最初に当たったものにする。

| 根拠 | 番 | 次の 1 行 |
|---|---|---|
| 関門が保留（`gate_status: pending`） | 人の番 | 人が関門を判断する |
| 記録の後に、この作業のコミットか未コミットの編集があり、持ち主の会話が応答中でない（持ち主の状態は問わない） | 引継ぎ漏れの恐れ | 記録の後の変更を確かめて checkpoint する。次: 作業記録の「次」 |
| 持ち主の会話が応答中 | AI の番（応答中） | 作業記録の「次」 |
| 持ち主の会話が応答を終えている | AI の番（持ち主の会話で続けられる） | 作業記録の「次」 |
| 持ち主が無い・止まっている | AI の番（持ち主なし） | 作業記録の「次」 |

人の番の根拠は、今は作業記録の関門の保留だけ。工程の人の承認待ち・依頼の未回答の問い・drive の `awaiting-human` は、それぞれの表示（工程の行・`intake show`・drive の「あなたの番」）で見る。「引継ぎ漏れの恐れ」は、人が会話を手動で終えてすぐ次の会話を開いた時にも出るように、持ち主の生存に依らずに出す。

作業記録の task（終わった・取り消した物を除く）の `touches` の和が、ほかの会話が持つ進行中の作業記録の和と重なる時（判定は drive と同じ `touches` の比べ方。`touches` の無い task は比べない）は、`- 重なり: <相手の作業記録の題>（<ID>）と <パス>` を開始時の文に出し、`session start`・`session checkpoint` の出力（パスの行の後）と `session claim` の JSON（`overlaps`）にも出す。止めはしない（`touches` は計画で AI が書くため）。同時に書くなら作業記録ごとに worktree を分ける。

案件の board（`node tools/harness.mjs board`）の進行中の作業記録のカードにも、番・持ち主の会話（provider・状態・最後に見えた時刻）・記録の時と今の枝と HEAD・記録の後のこの作業のコミットの数と、そのうち最大 5 件の SHA（7 文字）と件名・未コミットの数・重なり・結び付けの履歴の最後の 1 行が出る。board は、自分のプロセスの環境の `HARNESS_SESSION_ID` を注目に使わず、done の task の完了の検証もしない（カードの値に使わないため）。上部の「結び付いていない会話」には、Claude Code の記録と台帳に載った Copilot の会話のうち、どの作業記録にも結び付かず最後の 30 分に動いた会話が出る（続きの作業なら、その会話で `session claim --id` で結ぶ）。

hook から会話が分かり、その会話が台帳で進行中の作業記録を持つ時は、`--session` の指定が無くても、その作業記録が注目になる（「この会話が持つ作業記録」と出る）。依頼ごとの抜き書きは git を起動せず、注目がこの会話の持つ作業記録の時だけ、番と記録の時の枝と HEAD・台帳での記録の後のこの作業のコミット数・未コミット数を名前の後に添える。

## Taskを作る

要件・設計・sessionを先に紐づける。ハーネス自身はdocs/harness、案件ではdocs/productを使う。taskは成果単位で作り、tool呼出し一つずつをtaskにする必要はない。

```text
node tools/harness.mjs task create --id APP-01 --title "商品登録を実装・検証" --session SESSION_ID --done-when "要件AC-01の入力・保存・拒否ケースに合格する"
node tools/harness.mjs task create --id APP-02 --title "登録後の集計を検証" --session SESSION_ID --done-when "合意した集計が一致する" --depends-on APP-01
node tools/harness.mjs task list --session SESSION_ID
node tools/harness.mjs task show --id APP-01
```

IDは`APP-01`のような大文字英数字・ハイフンの安定ID。同じsessionの要件・設計を継承する。done条件に要求の受入項目を対応付ける。同sessionの既存taskには作成時から依存できる。同じ案件索引内の別sessionへ依存する場合は、先にtask作成→両taskの索引登録→planned/blockedのtask updateで依存を追加する。[会話間継続](TASK_CONTINUATION.md)を参照。

### 作成時の受入 ID の検査

done_when に受入 ID を書くと、作成時に要件の受入条件にあるかを確かめる（無い ID は拒否。ID の無い done_when は通す。要件の状態は見ない）。

- 受入 ID は `AC-01`・`FN-09` のような「大文字の語 + `-` + 数字」の形の語。形だけで拾うので、`UTF-8` のような受入 ID でない語も拾う。拒否されたら言い換える（例: `utf8`、`文字コード UTF8`）か、要件に受入条件を足してから作り直す。
- 要件が形 3 の文書（front matter に `doc_format: 3`）なら、受入 ID として拾うのは `AC-` で始まる語だけ。要求（`REQ-05`）・業務の決まり（`BR-02`）・未決（`ISS-01`）などの ID は done_when に書いても受入 ID と数えない（task の作成・独立確認・審判・drive で同じ）。`AC-` で始まる語が要件に無ければ、今と同じく拒否する。`REQ-` で始まる語は、要件のまとまりの文書の表の行（受入条件の節の外）にあるかを確かめ、無ければ拒否する（業務の決まり・機能などの ID は共有の正本にあるので、ここでは確かめない）。
- 要件に無い ID があると、無い ID を全部並べて拒否する。task のファイルは作らない。
- 受入条件の読めない要件（受入条件が無い・書式が違う）に ID 入りの done_when を書くと拒否する。ID の無い done_when なら、受入条件の無い要件でも作れる。
- 要件は draft でもよい。task 単位の独立確認（下の節）は、別に accepted の要件を求める。
- done_when は作った後に変えられない。間違えたら task を cancelled にして作り直す。

### 受入条件ごとの task の網羅（task coverage）

```text
node tools/harness.mjs task coverage --session SESSION_ID
```

要件の受入条件のうち、task の無いものを JSON で返す。読み取りだけで、ファイルを書かない。案件索引（`work/project.json`）が無くても使える。

- 対象の要件は、その session の要件と、その session の task の要件（重複は除く）。
- 数える task は、同じ要件を持つ案件内の全 task。別の session の task も数える。
- 要件のパスは、`./` や `..` の回り道をそろえてから比べる。Windows では `\` と `/`、大文字と小文字の違いも同じとみなす。表示する要件のパスは最初に現れた表記（session の要件を優先）。
- 要件ごとに `acceptance`（受入条件の ID）、`withoutTasks`（どの task の done_when にも無い ID）、`onlyCancelled`（cancelled の task だけが触れる ID）、`tasks`（その要件の task の ID）を返す。
- cancelled 以外の task が 1 つでも触れていれば、その ID は覆われている。`withoutTasks` と `onlyCancelled` は重ならない。どちらも、生きている task の無い受入条件。
- 要件が読めない時は、その要素に `unreadable`（理由）を入れ、`acceptance`・`withoutTasks`・`onlyCancelled` は空にする。終了コードは 0。
- `--session` は必須。

`touches` 欄は、その task が触る範囲の宣言。ファイルの glob（`apps/sales/**`）・Unity Catalog の表（`uc:catalog.schema.table`）・画面（`screen:UI-01`）を書く。`task create --touches apps/sales/**,uc:main.sales.orders,screen:none` のように 1 回でカンマ区切りで渡すか、`--touches` を繰り返して渡す。どちらの形でも、カンマはブレース `{}` の外だけで割る（`--touches apps/a,apps/b --touches screen:none` は `apps/a`・`apps/b`・`screen:none` の 3 件、`src/{a,b}/**` は 1 件）。0.13.0 は繰り返した値を割らずに保存したので、その時に入れたカンマを含む値は判定できない形になる（その task は 1 本だけで走る）。`task update --touches` で入れ直す（`planned` / `blocked` の間だけ。`ready` の task は先に `blocked` へ移す）。変えられるのは `planned` / `blocked` の間だけ（`depends_on` と同じ）。欄の無い旧 task は `[]`（宣言なし）として読む。駆動役（drive）で回す task は、作る時に `touches` を宣言しておく。

駆動役は、touches が交わらない task を同時に起こす（下の「駆動役（drive）で順に回す」）。同時に起こしてよいのは、次の 3 種類を全部宣言した task だけ。1 種類でも欠ける task は、他の task が動いていない時に 1 本だけで走る（止まりはしない）。

| 種類 | 書き方 | 触らない時 |
|---|---|---|
| ファイル | 案件の根からの相対の glob（`/` 区切り）。区切りごとに、リテラル・`*` と `?` を含む区切り・区切り全体の `**`。`*` は `/` をまたがない（`src/*.js` は `src/deep/a.js` に当たらない）。どの深さにも当てたい時は `**/*.js` ではなくフォルダーを書く（例 `src/**`）。1 件以上 | （無し。必ず 1 件以上） |
| Unity Catalog の表 | `uc:<catalog>.<schema>.<table>`（英数字と `_`。大文字小文字は区別しない） | `uc:none` |
| 画面 | `screen:UI-NN`（画面設計書の画面 ID） | `screen:none` |

判定できない形（書いても保存はされるが、その task は 1 本だけで走る）: ブレース（`{a,b}`）・カンマを含むファイルの値（`apps/a,apps/b`）・文字クラス（`[ab]`）・`!`・バックスラッシュ・コロン（ドライブ文字 `C:`）・`..`・`.`・絶対パス（`/` で始まる）・空の区切り（`a//b`、末尾の `/`）・区切りの一部だけの `**`（`a**`・`**.js`）・`/` を含まないワイルドカード（`*.js`・`*`・`app-0?.txt`。ここでは根の直下にしか当たらないが、.gitignore や git pathspec の感覚では「どの深さでも」と読まれ、書いた人の意図と逆に「交わらない」と判定しかねないため。`**` 単独は判定できる）、3 つに分かれない `uc:`（`uc:main.sales`）、記号を含む `uc:` の名前、形の違う `screen:`（`screen:01`）、`none` と同じ種類の他の値を一緒に書いたもの（`uc:none` と `uc:main.sales.orders`）。交わりの判定は確かな時だけ「交わらない」とする: `**` から先・ワイルドカード同士・片方が先に尽きた時（`src/a` と `src/a/b.js`）は交わるとし、リテラル同士は大文字小文字を区別せずに比べる。依存（推移的）のある task 同士も同時に起こさない。

宣言は自己申告なので、駆動役は merge の前に、枝の変更が宣言の中に収まっているかを確かめる。対象は、ファイルの glob を 1 件以上宣言し、判定できない値の無い task（ファイルの glob を書いた task は、1 本だけで走る時も見る。`uc:`・`screen:` の宣言の有無は問わない）。worktree を切った時の基点からの枝の差分（`work/` を除く。rename は元と先の両方のパス）が、どれもファイルの glob のどれかに入るかを見る。当て方は交わりの判定と同じ（リテラルは大文字小文字を区別しない、glob が先に尽きたらフォルダーとして入る。`src/a` は `src/a/b.js` を含む）。`uc:`・`screen:` は git の差分で確かめられないので見ない。外のファイルが 1 つでもあれば、審判の前に `touches-outside` で止まり（再試行しない）、task を `blocked` にする。実装は依頼の枝に入らない。人がすること: 停止理由に並んだパスを確かめ、宣言が狭すぎたなら `task update --touches` で広げる（`blocked` の間）。実装が外を変えたのが誤りなら宣言はそのままにする。どちらの場合も、worktree `tmp/worktrees/<TASK>` と枝 `drive/<TASK>` を片付けてから（残っていると打ち直しが前提検査の `prerequisite` で止まる。未 merge の枝は `git branch -d` が拒むので、残すなら改名する。片付けの手順は [コマンド一覧](CLI_REFERENCE.md) の「駆動役（drive）の順序」）、task を `ready` に戻して同じ drive を打ち直す。打ち直すと implementer から作り直す（provider の費用がまたかかる）。宣言の中に収まっていれば、宣言が交わらない task 同士の変更も交わらない。

## 状態を進める

`show/list/create/update`が返す最新`revision`（SHA-256）を次の更新に使う。下記の`LATEST_SHA256`は実際の値に置換する。同じ値を連続使用しない。

```text
node tools/harness.mjs task update --id APP-01 --status ready --expected-revision LATEST_SHA256 --summary "必要な入力と依存を確認"
node tools/harness.mjs task update --id APP-01 --status running --expected-revision LATEST_SHA256 --summary "ローカル実装を開始"
node tools/harness.mjs task update --id APP-01 --status verifying --expected-revision LATEST_SHA256 --summary "自己試験済み、独立確認待ち" --evidence work/evidence/app-01.md
node tools/harness.mjs session checkpoint --id SESSION_ID --summary "登録処理を自己試験済み" --next "独立確認で受入条件を照合する" --task APP-01
```

planned → ready → running → verifying → done。ready/running/verifying → blocked、blocked → ready。未完了はcancelledにできる。終端からの再開は新taskとして経緯を残す。未完了の依存があればready以降へ進めない。依存の修正はplanned/blockedで明示`--depends-on`し、履歴のsummaryへ理由を記す。循環は拒否する。

画面の承認（ui-mock）を待っている間も、画面の試作・修正のtaskは running / verifying にできる（doneは不可）。ほかの人の判断（作るものの決定など）が保留中の間は、running / verifying / done に進めない。完了済みの依存taskの証拠の鮮度は引き続き確かめる。0.9.0で編集前の届け出（`--change-*` 指定）は廃止した（[FOLLOWUP_CONTROL.md](FOLLOWUP_CONTROL.md)）。

taskは中・大の変更で使う。小さな変更にtaskを作る必要はない（作業ログに残る）。

`done`には`--evidence`と`--verifier-evidence`の独立検証receiptが必要。従来のaccepted requirement全体のreceiptも使える。task単位receipt（下の節）は以下の範囲だけを確認し、他ACが未完でも検証済み依存を先へ進められる。`verifying`だけでは依存を解除しない。task doneはsession完了や公開承認を代行しない。

審判（`work/verdict/<session>.json`。[VERDICT](VERDICT.md)）がある session の task は、順序が「人が `verdict-contract` を承認 → `verdict run --session S --task T` が全 pass → 独立レビュー → `task update --status done`」に固定される。done は、承認済みの審判で（承認が無い・`revoked` なら拒否）、承認で固定したファイルが変わっておらず、`done_when` の AC に対応する項目（`manual` だけの項目を除く）が全部 `pass` で、receipt の `artifactHashes` に verdict JSON の今の sha256 が結ばれている時だけ通る（`task review-context` が verdict JSON を自動で artifacts に加える）。seal の後に `verdict run` が結果を書き換えると receipt は失効する。審判が無い session は従来どおり。

審判のある session で、依存元を ready 以降へ進める時の依存先の検査は「依存先が done、受領証の形と独立性（`kind: task-receipt`・`status: pass`・`independent: true`・reviewer が implementer と別）、`scope` が今の task と一致（task の欄・`done_when`・要件と設計書の path・受入条件の本文。設計書の節は除く）、review ファイルが変わっていない、受入の証拠（evidence）が受領証のキーにある、依存先の AC が今の verdict で全 pass（承認がある・要件が一致・drift が無い）」になる。依存先の成果物の byte 一致・verdict JSON の sha256・policyHash は見ない。それらは「変わっていない」を言うだけで「今も動く」を言わないため（直列の開発では後の task が前の task のファイルに触るのが普通）。設計書の見出し・本文も比べない（設計書は読まず、受領証が結んだ節をそのまま使う。後の task が設計書を足すのは普通。根拠は審判の今の pass）。`done_when` か受入条件の本文が変わった時は進めず、例外に code `dependency-stale` が付く。依存先自身の done の検査、審判の無い session、依存先が session 全体の receipt を持つ時は従来どおり。手で `task update` を打つ時は、先に `verdict run --session S --task <依存先>` を回して依存先の AC を pass にしておく。

### task単位の独立確認

`done_when`にはこのtaskが完了させる受入ID（AC-01等）を明記する。要件はacceptedが必要。設計は関連する見出しを正確に指定する。要件全体ではなく該当条件本文と設計section、task条件、成果物を固定する。

```text
node tools/harness.mjs task review-context --id APP-01 --design-heading "FN-01 商品保存" --artifact apps/sales/src/save.ts --artifact work/evidence/save.md
node tools/harness.mjs task seal --id APP-01 --review work/reviews/app-01-review.json
node tools/harness.mjs task update --id APP-01 --status done --expected-revision CURRENT_REVISION --summary "対象ACを独立確認済み" --evidence work/evidence/save.md --verifier-evidence work/reviews/APP-01.task-receipt.json
```

review-contextの出力を別contextのreviewerへ渡す。reviewerは元要求から対象漏れも確認し、実証拠を検査して`status`/`independent`/`reviewer`/`provider`/`reviewerContext`/`results`を記録する。scope/hashを都合よく変更して合格にしない。形式だけを満たす同一実装者の自己確認は不可。本人認証は外部のreview/CIで補う。

関連しない新ACや別設計sectionの追記では失効しない。関連条件・実装・試験が変わったら旧証拠は失効する。完了taskの条件は書き換えず、同じ条件なら新しいreview/receiptを作り、`task reverify --id APP-01 --expected-revision CURRENT_REVISION --verifier-evidence NEW_RECEIPT --summary "再確認理由"`で証拠だけ差し替える。過去のreceiptと履歴を保持する。条件自体が変わるなら後継taskを作り、planned/blockedの依存を明示更新する。

統合完了taskには作成時に`--integration-contract work/quality/FEATURE.integration.json --integration-release RELEASE_ID --integration-environment local-persistent`（または`databricks-dev`）を付ける。この参照と対象は不変で、done時に統合契約とその独立receiptへの収録も検査する。旧taskへ勝手に条件を後付けしない。必要なら統合用の後継taskを作る。参照を省略した旧taskに統合確認済みの意味を付与してはいけない。

## 駆動役（drive）で順に回す

要件（`product-intent`）と審判（`verdict-contract`）が承認済みなら、`node tools/harness.mjs drive --session S` で session の task を依存順に無人で回せる（審判に合格した task だけを依頼の枝へ入れる）。touches が交わらない task（上の表の 3 種類を全部宣言し、依存の無いもの）は、`--max-parallel N`（1〜4、既定 2）まで同時に起こす。同時に進むのは implementer の試行（worktree を切る → implementer → worktree の審判）と独立 reviewer で、依頼の枝への merge から review-context までと、seal から done・片付けまでは 1 本ずつ（先に審判を終えた task から）。`--max-parallel 1` と `--once` は 1 本ずつ。

1 task の順序:

1. `depends_on` が全部 done の `planned` / `ready` の task を ID 順に見て、動いている task の全部と同時に走らせてよいものを上限まで選ぶ（`planned` なら `ready` に進める）。起こせない task は理由（`undeclared`・`undecidable`・`depends`・`overlap`・`shared-ac`（同じ受入条件 ID を `done_when` に書いた）と相手の task・交わった値）を出来事 `hold` に 1 回だけ書き、動いている task が終わってから起こす。動いている task が done まで使う起動（implementer と reviewer）とこの task の 2 起動分が、反復の上限と予算の台帳の残りに入らない時も、理由 `budget` で同じく待たせる。
2. `tmp/worktrees/<TASK>` に枝 `drive/<TASK>` の worktree を切り、task を `running` にする。
3. implementer（provider の別プロセス、cwd は worktree）が実装し、`verdict run --session S --task T` で自分で確かめて commit する。
4. drive が凍結ファイルの変更が無いことと、ファイルの glob を宣言した task では変更が touches の中に収まっていること（外なら `touches-outside` で止まって task を `blocked` にする。上の「touches」の説明）を確かめ（差分は worktree を切った時の基点から）、`verdict run --task T --cwd <worktree>` と同じ検査と、worktree を切った時に done だった task の AC の回帰を、審判の記録（`work/verdict/<S>.json`）に書かない形で worktree で回す（記録しない run。ログは本線の `work/evidence/verdict/`、根拠は出来事 `verdict`・`regression` に残る。他の task の merge から done の間も待たない）。done と依存の根拠になるのは、5 の merge の後に本線で回し直す審判の結果だけ。
5. 合格した枝だけを依頼の枝へ merge する（fast-forward、だめなら squash。同時に動いた task の後の枝は squash で入る。衝突なら戻して止まる）。merge の後、本線（`--cwd` なし）でその task と done 済みの task の `verdict run` を 1 本ずつ回し直して記録に書き（不合格なら再試行せずに `post-merge-verdict` で止まる）、続けて本線で `work/` を commit する。
6. `task review-context` で review JSON を作り、task を `verifying` にし、その時の本線の HEAD を detached で切った review worktree（`tmp/worktrees/<TASK>.review`）を作る。ここで本線の順番待ちを放す。reviewer（別プロセス・fresh context、cwd は review worktree）はファイルを書かず、結論を最後の出力に JSON で出す。drive がそれを検査して review JSON に写す（使えない出力なら reviewer だけを 3 回まで起こし直す）。reviewer の間に他の task の merge と本線の審判が進んでよい（受領証はこの task の AC の分の digest だけを結ぶ）。ただし reviewer の間に本線の `work/` の外が変わると、他の task の本線の審判の副産物でも `reviewer-modified` で止まる（迷ったら止まる）。本線の審判が ignore されない副産物（日時入りのカバレッジ報告・build 出力など）を残す案件では、それを `.gitignore` に入れておく。
7. 本線の順番待ちを取り直し、review worktree を消す。reviewer の間に本線の HEAD が進んでいれば、この task の AC を本線で記録しない run で回し直す（不合格なら `post-merge-verdict` で止まる）。`task seal` → `task update --status done`。worktree と merge 済みの枝を消し、次の task へ。

審判 fail・回帰の fail・reviewer が pass でない時は、同じ task を 2 回まで再試行する（審判の fail は同じ worktree で、reviewer の fail は依頼の枝から新しい worktree で）。3 回目で task を `blocked` にして止まる。全 task が done / cancelled になると、全件の `verdict run` と統合契約を確かめて人の確認待ち（`awaiting-human`）で止まる。

同時に動いている task のどれかが止まったら、drive は新しい task を起こさず、他の動いている task を終わりまで進めてから、最初の停止の理由で止まる（他の停止は文言と状態の `stops` に並ぶ）。止まった時は、drive が作業記録の checkpoint に止まった理由（理由コード）と `next`（「あなたの番: …」）を書き、終了 1 で終わる。状態は `work/drive/<S>.json`、出来事は `work/drive/<S>.jsonl`（`drive` だけが書く）。人がすること: 理由を読んで原因を直し、task が `blocked` なら `task update --status ready` で戻してから、同じ `drive --session S` を打つ。drive は記録の続きから進める。上限（反復・壁時計・予算台帳）で止まった時も同じコマンドで、新しい drive の id で上限を取り直す。前回の worktree が `tmp/worktrees/<TASK>` に残っていれば drive は消さずに止まるので、人が中身を確かめて片付ける。片付けの手順（`git worktree remove` → `git branch -d`、`-d` が拒んだ時の確かめ方と残し方）は [コマンド一覧](CLI_REFERENCE.md) の「駆動役（drive）の順序」にある。

provider の起動引数は、canary（2026-11-05、Windows、Claude Code 2.1.318 / GitHub Copilot CLI 1.0.105、試験用の案件）で実 CLI を起こして分かった事実に合わせてある。確かめたこととまだ確かめていないこと（reviewer の結論の受け渡しを実 CLI で通すこと、Databricks 実環境、VS Code など）は [provider の互換性](PROVIDER_COMPATIBILITY.md) にある。モックの provider での試験の成功を、実 provider で回った証拠として扱わない。

## 中断と再開

checkpointは現在状態とnextを更新し、以前の初期状態とcheckpoint履歴を保持する。既存sessionも最新checkpointを優先して表示する。`--expected-revision`を指定すれば、sessionの読み取り後の変更も検出できる。focusを解除する場合は`--task none`。

`--blocker`を省略しても確認待ちは解除されない。旧形式のsessionでも最後に明示されたblockerを引き継ぐ。解消を記録する場合は`--blocker none`を指定する。blockerの本文を置換する際は初期情報や手追記もarchiveへ保存する。これは`gate_status`の承認・解除を行う操作ではない。

別件の確認を受けても主taskを完了扱いにしない。元sessionと次の作業を保持し、回答後は許可された範囲で実際に再開する。終了するなら最終状態と残作業を保存し、応答終了後も自動作業が続くようには説明しない。

lockが残った場合はprocessと保存結果を調べる。コマンドが失敗したからといってlockや生成物を無条件削除しない。同一OS権限の別processによる悪意ある書換えは、repository内のlockだけでは防げない。

## 検証範囲

CLIと両provider形式のhookを隔離fixtureで試験する。実Claude Code/Copilotの拡張・CLI・modelが実際にこのskillを読み、動作したことは別のcanaryで検証する。固定fixtureの成功を実provider受入と呼ばない。
