# 会話が変わったときの継続と記録回復

利用者は「続けて」と指示するだけでよい。以下はエージェントの操作手順。chatの開始ごとに要件や全体taskを作り直さない。

1. `context` を読み（全体の索引がある場合は `project status` も）、未完のtaskと現在の要件/設計/計画を確認する。
2. 対応するsessionがactiveなら同じIDを使う。blocked/supersededなら旧作業processが停止したこと、記録された停止理由と副作用を確認する。
3. 対象fileの現在のrevisionを読み、次で明示再開する。前のtask/gate/証拠/費用記録は保持される。

```text
node tools/harness.mjs session resume --id SESSION_ID --expected-revision HASH --summary "停止理由と再開判断" --owner-stopped
```

`--owner-stopped` はagentの確認記録で、process停止や外部権限をCLIが認証した意味ではない。live processが残る場合は再開しない。再開後の製品編集に届け出は要らない（0.9.0で廃止）。task noteとsession checkpointで実際の進捗・未完を回復する。pending human gateは既存の承認手順で解決し、resumeで承認したことにしない。

## 会話と作業記録の結び付け（持ち主）

1 つの作業記録は 1 つの会話が持つ。持ち主は AI の申告でなく、道具が見た事実で台帳（`.harness/runtime/claims/`。Git の追跡外で、その PC・その作業ツリーだけの物）に書く。結ばれるのは次の時だけ。

- 記録の CLI が成功した時: `session start`・`session checkpoint --id`・`session close --id`・`session claim --id`。会話の ID は環境（Claude Code が Bash に置く `CLAUDE_CODE_SESSION_ID`）から読む。`intake create` と、環境に会話の ID が無い provider（Copilot）では、道具の前の hook がそのコマンドを「結ぶ予定」として残し、次の hook の事件で作業記録が更新された（`intake create`・`session start` なら新しく 1 つ作られた）ことを確かめてから結ぶ。失敗したコマンドでは結ばない。
- 人が依頼の文に進行中の作業記録の ID をそのまま書いた時（「<作業記録 ID> の続き」）。依頼ごとの hook が結ぶ。題名や ID の前方一致では結ばない。
- 1 つの会話が持つ作業記録は 1 つ。別の作業記録を結ぶと前の結び付けは外れ、前の作業記録は「持ち主なし」になる（その会話が作ったコミットと未コミットの編集の帰属は前の作業記録に残る）。別の会話が持つ作業記録を結ぶ時は止めずに移し、結び付けの履歴に 1 行残す。

### 別の会話で続ける

1. 開始時の文の作業記録の一覧（番・持ち主・現在地。読み方は [タスクと現在地の運用](TASK_VISIBILITY.md)）から、続ける作業記録を 1 つ選ぶ。進行中が 2 件以上で依頼から決まらない時は人に聞く（推測で選ばない）。
2. `node tools/harness.mjs session claim --id <作業記録 ID>` で結ぶ。人が「<作業記録 ID> の続き」と書いた時は hook が結ぶので要らない。出力（JSON）の `claim.previousOwner` に前の持ち主の状態（`responding` 応答中・`idle` 応答を終えた・`stale` 止まっている）と最後に見えた時刻が出る。前の持ち主が応答中なら出力の先頭に注意（`notice`）が出るので、前の会話を止めるか、作業記録ごとに worktree を分ける。
3. 番が「引継ぎ漏れの恐れ」なら（記録の後にこの作業のコミットか未コミットの編集がある）、記録の後の変更を確かめて `session checkpoint` してから続ける。
4. 1 つの会話で 2 つの作業記録を同時に進めない。別の作業を始めるなら、前の作業記録を checkpoint してから。

`session claim` は進行中（active）の作業記録に今の会話を結ぶだけで、作業記録の状態・`resume_epoch`・最終記録の時刻を変えない（`branch`・`head` を今の git から書き、末尾に「引継ぎ」の塊と現在地の行を足す）。閉じた・止めた作業記録（blocked・superseded）を開き直すのは上の `session resume` で、`session claim` は断る。`session resume` は会話を結ばない。

### 会話を切り替える前

- 区切りの案内は、この会話が持つ作業記録を勧め先にし、再開の文を「<作業記録 ID> の続き」の形で出す（持っていない時は勧め先を出さない）。人がその文を新しい会話に送れば、その作業記録に結ばれる。
- 記録の後にこの作業のコミットか未コミットの編集がある時は、切り替える前に `session checkpoint` する（案内にも添えられる）。
- 応答の中でコミットしたのに、その後の checkpoint が無いと、応答の終わりに 1 回だけ止めて checkpoint を求める（同じ HEAD では繰り返さない。`work/` だけのコミットは数えない）。
- 人が案内を待たずに会話を終えても、次の会話の開始時の文に、前の持ち主と状態、記録の後のこの作業のコミットと未コミット、番が出る。

### 重なりで止まった時と worktree

編集ツールで書こうとしたファイルが、台帳で別の会話の未コミットの編集にあり、今も未コミットなら、対話では確認、無人では拒否になる（相手が応答を終えて人の返事を待つ間も効く。`docs/`・`work/` は止めない）。取りうる手は、相手の会話で続ける、相手の作業記録を `session claim --id` で引き継ぐ、作業記録ごとに worktree を分ける、の 3 つ。

worktree を分ける時は、`git worktree add ../<案件>-<作業> -b <作業の枝>` で作業記録の枝を切り、その中で会話を開く。終わったら元の枝へ取り込み、`git worktree remove` で片付ける。道具は自動で作らない。`.harness/runtime/` は作業ツリーごとなので、worktree の中の会話の台帳と重なりは元の作業ツリーから見えない。作業記録（`work/sessions/`）は drive と同じく元の作業ツリーで記録する。

限界: 台帳はその PC・その作業ツリーの中だけ（別の PC の会話は見えない。作業記録に書いた枝・HEAD・コミットの行は pull すれば見える）。重なりは編集ツールの書き込みだけを見て、シェルの書き込みは見ない。setup していない案件（`product.config.json` が無い）では編集を追跡しないので、未コミットの帰属と重なりの確認は効かない。重なりの確認で git が時間切れになった時は、確かめられなかったとして止める側に倒す（対話では確認、無人では拒否）。git の無い案件と、git が失敗した時は、重なりの確認が効かない（止めない）。

## 過去の誤った完了記録

completedに非終端taskが残る場合だけ、上記に `--correct-completion` を追加できる。旧完了主張の撤回を追記する操作であり、過去のClosed記録/receiptは削除しない。非終端taskがないcompleted、通常のcompleted再開は拒否する。

訂正後の再完了は新しい独立レビューが必要。review JSONに現sessionの `sessionEpoch`（resume_epochの値）を明記して `evidence seal` する。古いreceiptやepochのない旧reviewの再sealは使えない。task単位の有効な証拠は一律破棄せず、条件/設計/成果物/方針の鮮度を確かめる。

## 完了taskの再検証

終了session内のdone taskで証拠だけが古くなった場合、同じ要件/設計を持つ新しいactive sessionから、次の三つに `--verification-session SESSION_ID` を付けられる。

```text
node tools/harness.mjs task review-context --id TASK_ID --verification-session SESSION_ID --design-heading HEADING --artifact PATH
node tools/harness.mjs task seal --id TASK_ID --verification-session SESSION_ID --review PATH --output work/reviews/NEW.json
node tools/harness.mjs task reverify --id TASK_ID --verification-session SESSION_ID --expected-revision HASH --verifier-evidence work/reviews/NEW.json --summary "再検証結果"
```

別contextが実際に再検証してreviewを書く。taskは正しい案件索引に所属し、両sessionに未承認gateがないことが必要。作成元session・実装context・task状態は変えない。検証sessionの終了だけでは新receiptは失効しないが、成果物変更は従来どおり検出する。この操作で製品の編集を許可しない。

別sessionのtaskへ依存させる場合は、先にtaskを作成→案件索引へ両taskを関連付け→planned/blockedのtaskをupdateして依存を設定する。同じ案件の完全な索引、依存完了・証拠鮮度を確認する。索引にない別sessionのtaskを推測で同じ案件に扱わない。

旧記録の手編集でstatus/gate/hashを書き換えて回復したことにしない。lockが残る場合は所有processと対象を確認して個別回復する。実行中processの自動移管・認証情報の引継ぎ・実DBの巻戻しは提供しない。
