# 短い指示で安全にハーネスを更新する

更新は2段です。案件は作り直しません。

1. ハーネスを置くフォルダー（ハーネスを取得したフォルダー）で `git pull` を打ち、最新にする。ZIPで取得した時は、新しいZIPを別の新しいフォルダーへ展開する。この段だけでは案件は変わらない。
2. 各案件のフォルダーで、`node tools/update-harness.mjs plan --source <ハーネスを置くフォルダー>` で計画を作り、出力の `plan` の欄に出た計画を `node tools/update-harness.mjs apply --plan .harness/updates/<計画のファイル名>.json --yes` で適用する（下の「[エージェントが実行するコマンド](#エージェントが実行するコマンド)」）。案件の中の実行器が新しい管理対象を理解できずに計画で止まる時（0.25.0以前の案件を0.26.0へ上げる時はこれに当たる）は、取得したハーネスの実行器を `--target` で案件に向けて使う（同じ節の旧版案件の例）。0.9.0より前の案件は「[旧版案件で最初の一度だけ伝えること](#旧版案件で最初の一度だけ伝えること)」から始める。

`<…>` は置き換えてから使います。普段は、案件の会話で「この案件のハーネスを、<ハーネスを置くフォルダー> から更新して。」と頼めば、エージェントが2段目を行います（下の「普段の使い方」）。

## 現行0.26.0を別PCへ取得して更新する

現在の配布案内は[0.26.0](../releases/0.26.0.md)。GitHubのmainをclone/更新、またはZIPを新しい別フォルダーへ展開する。エージェントが `node tools/harness-publication.mjs check` で `stamp-valid` と版を確認する。0.9.0より前の案件は、取得したフォルダーで会話を開いて案件のpathを指定する（次の節）。0.9.0以降の案件は、案件側でそのローカルフォルダーを参照して更新を指示する（「普段の使い方」）。ただし0.25.0以前の案件を0.26.0へ更新する時は、案件の会話からでも、エージェントは案件の中の実行器ではなく取得した0.26.0側の実行器を使う（次の段落）。GitHubからの取得と案件への適用は別操作。開発中の編集を含むフォルダーを版番号だけで公開済みと判断しない。

新しい管理対象を旧CLIが認識できない場合は、旧版へ戻すのでなく、**取得した0.26.0側のtools/update-harness.mjsを絶対pathで実行し、--targetを案件に指定**する。0.25.0以前の案件から0.26.0への更新はこれに当たる（この段落の後ろの0.26.0の説明）。0.16.0で管理対象に試験のファイル9本（`tests/hook-gate.test.mjs`・`tests/hook-compare.test.mjs`・`tests/helpers/hook.mjs` と `tests/fixtures/command-gate/` の6本）が増え、0.15.0以前の案件の中の `tools/update-harness.mjs` はそれを理解できず計画の段階で止まる（案件には何も書かない。0.14.0以前の案件から0.15.0へ更新した時の10本、0.13.0以前の案件から0.14.0へ更新した時の9本と同じ理由）。コマンドは下の「エージェントが実行するコマンド」の旧版案件の例のとおり。0.17.0で増えた管理対象のファイルはリリース案内1本だけで、0.16.0・0.16.1の実行器が扱える場所にあるため、0.16.0・0.16.1の案件は案件の中の実行器で0.17.0へ更新できる（0.16.0と0.16.1の実行器は同じ。コマンドは「普段の使い方」のとおりで、`--target` は要らない）。0.17.0では開発の経緯の文書（`docs/harness/` の `research/`・`requirements/`・`decisions/` と、`design/` の `ARCHITECTURE.md` 以外）と開発元だけの試験1本が配布から外れ、更新の計画で削除（delete）になる。案件がそれらを書き換えていれば競合として更新全体が止まる（[0.17.0の案内](../releases/0.17.0.md)）。0.18.0で増えた管理対象のファイルもリリース案内1本だけで、0.16.0・0.16.1・0.17.0の案件は案件の中の実行器で0.18.0へ更新できる（コマンドは「普段の使い方」のとおり）。0.18.0ではハーネス本体を公開する手順のskill（正本と、Claude Code・Copilot用の写しの3つ）とハーネス本体の開発の手順書（`docs/harness/operations/` の1本）が配布から外れ、更新の計画で削除（delete）になる。案件がそれらを書き換えていれば競合として更新全体が止まる（[0.18.0の案内](../releases/0.18.0.md)）。0.19.0で増えた管理対象のファイルもリリース案内1本だけで、0.16.0・0.16.1・0.17.0・0.18.0の案件は案件の中の実行器で0.19.0へ更新できる（コマンドは「普段の使い方」のとおり）。0.19.0で配布から外れるファイルは無く、0.18.0の案件の更新の計画に削除は入らない（0.17.0以前の案件では、0.18.0までの削除が一緒に入る）。0.19.0では hook の関門の判定が変わり、メタデータを読むだけの databricks の操作を変数・ループ・パイプと一緒に書いた形が、対話で承認にならなくなる（[0.19.0の案内](../releases/0.19.0.md)）。0.20.0では管理対象に試験のファイル（依頼の経路・要件の形 3・公式 skill の台帳の試験と、その材料。`tests/human-route.test.mjs`・`tests/requirements-*.test.mjs`・`tests/fixtures/requirements-v3/`・`tests/fixtures/official-skills/` など）が増え、0.16.0〜0.19.0の案件の中の `tools/update-harness.mjs` はそれを理解できず、計画の段階で止まる（`Release attempts to own an excluded product/local path`、終了コード2。案件には何も書かない）。0.19.0と0.18.0の案件では止まって何も書かないことを確かめた。0.16.x・0.17.0の案件は確かめていないが、同じ理由（管理するファイルの一覧に0.20.0で増えた試験のファイルが無い）で止まる。0.15.0以前の案件と同じく、取得した0.20.0側の実行器を `--target` で使う（コマンドは下の「エージェントが実行するコマンド」の旧版案件の例のとおり）。0.20.0で配布から外れるファイルは無く、0.19.0の案件の更新の計画に削除は入らない（0.17.0以前の案件では、0.18.0までの削除が一緒に入る）。0.20.0では、依頼の答えと承認に経路 `--via` が必須になり、0.19.0までに答えて未承認の依頼は、人の判断の問いを `--via chat` で記録し直すまで承認できない（[0.20.0の案内](../releases/0.20.0.md)）。0.21.0では管理対象に試験のファイル（回答の画面・取り込み・board の回答の頁・まとまりごとの承認・印の数え方・移行の道具の試験と、その材料。`tests/requirements-*.test.mjs`・`tests/document-migrate.test.mjs`・`tests/helpers/fake-dom.mjs`・`tests/fixtures/document-migrate/` など）が増え、0.16.0〜0.20.0の案件の中の `tools/update-harness.mjs` はそれを理解できず、計画の段階で止まる（`Release attempts to own an excluded product/local path`、終了コード2。案件には何も書かない）。0.20.0と0.19.0の案件では、案件の中の道具の計画が終了コード2とこの理由で止まり、案件に何も書かないことを確かめた。0.16.x〜0.18.0の案件は確かめていないが、同じ理由（管理するファイルの一覧に0.21.0で増えた試験のファイルが無い）で止まる。取得した0.21.0側の実行器を `--target` で使う（コマンドは下の「エージェントが実行するコマンド」の旧版案件の例のとおり）。0.20.0の案件では、取得した0.21.0の実行器（cacheの無いclone・ZIP相当・固定の配布物）の計画が配布物の差と一致して削除0・競合0になり、適用の後に管理ファイルの一致・案件のファイルの保持・再計画で変更が無いこと・更新後の検査を確かめた。0.19.0の案件も、取得した0.21.0の実行器で0.21.0へ更新できることを確かめた。0.21.0で配布から外れるファイルは無く、0.20.0の案件の更新の計画に削除は入らない（0.17.0以前の案件では、0.18.0までの削除が一緒に入る）。旧形式・形 2 の要件定義は更新の中では形 3 へ移さず、更新レポートが移行の道（[要件定義を形 3 へ移す](REQUIREMENTS_MIGRATION.md)）を知らせる。0.20.0で `--tier` を付けて形 3 の組を作った案件は、更新の後に `node tools/harness.mjs requirements views --tier N --write` で表示を作り直す（[0.21.0の案内](../releases/0.21.0.md)）。0.22.0では管理対象に試験のファイル7本（判断の台帳・終了時の検出・会話の長さの計測・案件の工程・モデルの段の試験。`tests/decision-ledger.test.mjs`・`tests/decision-stop.test.mjs`・`tests/session-usage.test.mjs`・`tests/project-phase.test.mjs`・`tests/project-phase-inject.test.mjs`・`tests/project-phase-gate.test.mjs`・`tests/model-routing.test.mjs`）が増え、0.16.0〜0.21.0の案件の中の `tools/update-harness.mjs` はそれを理解できず、計画の段階で止まる（`Release attempts to own an excluded product/local path`、終了コード2。案件には何も書かない）。理由は管理するファイルの一覧に0.22.0で増えた試験のファイルが無いこと。取得した0.22.0側の実行器を `--target` で使う（コマンドは下の「エージェントが実行するコマンド」の旧版案件の例のとおり）。0.21.0と0.20.0の案件では、案件の中の道具の計画が終了コード2とこの理由で止まり、案件に何も書かないことを確かめた。0.16.x〜0.19.0の案件は確かめていないが、同じ理由で止まる。0.21.0の案件では、取得した0.22.0の実行器（cacheの無いclone・ZIP相当・固定の配布物）の計画が配布物の差と一致して削除0・競合0になり、適用の後に管理ファイルの一致・案件のファイルの保持・再計画で変更が無いこと・更新後の検査を確かめた。0.20.0の案件も、取得した0.22.0の実行器で0.22.0へ更新できることを確かめた。0.22.0で配布から外れるファイルは無く、0.21.0の案件の更新の計画に削除は入らない（0.17.0以前の案件では、0.18.0までの削除が一緒に入る）。0.22.0では、要件の承認がまだの依頼が残っている案件で、更新の後から製品のファイルの編集に確認が出る（無人の `loop` では拒否）。案件の `.claude/settings.json` に statusLine が入り、利用者の `~/.claude/settings.json` の statusLine より優先される。自分の表示を使い続ける時は、そのコマンドを `.harness/local.json` の `session.statusLineChain` に書く（案件の `.claude/settings.json` に書くと、管理ファイルの書き換えになり次の更新が競合で止まる）。版と判定の部品が変わるので、進行中の `loop` は更新で止まる（[0.22.0の案内](../releases/0.22.0.md)）。0.23.0では管理対象に試験のファイル10本（関門の経路と判断の頁・要求の文書・回答の画面の止め・受入条件の読み手・IDごとの設計の文書の試験と、その助け。`tests/approval-route.test.mjs`・`tests/helpers/approval-route.mjs`・`tests/decision-page.test.mjs`・`tests/decision-page-board.test.mjs`・`tests/requirements-documents.test.mjs`・`tests/intake-screen-issues.test.mjs`・`tests/requirement-acceptance-readers.test.mjs`・`tests/design-documents.test.mjs`・`tests/design-sets.test.mjs`・`tests/design-flow.test.mjs`）が増え、0.16.0〜0.22.0の案件の中の `tools/update-harness.mjs` はそれを理解できず、計画の段階で止まる（`Release attempts to own an excluded product/local path`、終了コード2。案件には何も書かない）。理由は管理するファイルの一覧に0.23.0で増えた試験のファイルが無いこと。取得した0.23.0側の実行器を `--target` で使う（コマンドは下の「エージェントが実行するコマンド」の旧版案件の例のとおり）。0.22.0と0.21.0の案件で、案件の中の道具の計画が終了コード2で止まり案件に何も書かないことと、取得した0.23.0の実行器を `--target` で使うと両方の案件を0.23.0へ更新できることを確かめた。0.23.0で配布から外れるファイルは無く、0.22.0の案件の更新の計画に削除は入らない（0.17.0以前の案件では、0.18.0までの削除が一緒に入る）。0.23.0では、経路の無い `approval create` が断られる。関門の承認は、人が board の関門の「確かめて答える」（判断の頁）で答えるか、AI が `approval page --write` で作った控えの頁を人に見せ、その後の人の承認の言葉と項目ごとの答えを `approval create --via chat --quote … --check 項目ID=答え …` で記録する（駆動役・ループの中では会話の道は使えない）。更新の前に作った受領証はそのまま有効。新しい製品の依頼では要件が形 3 の要求 1 件 1 文書になり、設計の文書は要件の承認の後に `design new --id` で ID ごとに作る。依頼ごとに作った旧い設計書はそのまま読まれ、移す道具は無い。版と判定の部品が変わるので、進行中の `loop` は更新で止まる（[0.23.0の案内](../releases/0.23.0.md)）。0.24.0では管理対象に試験のファイル10本（会話と作業記録の結び付け・骨子の段・答えのファイルの試験と、その助け。`tests/work-claims.test.mjs`・`tests/work-ownership.test.mjs`・`tests/work-ownership-hook.test.mjs`・`tests/work-ownership-view.test.mjs`・`tests/intake-brief.test.mjs`・`tests/intake-brief-guard.test.mjs`・`tests/intake-brief-sheet.test.mjs`・`tests/helpers/intake-brief-sample.mjs`・`tests/answer-input.test.mjs`・`tests/answer-file-gate.test.mjs`）が増え、0.16.0〜0.23.0の案件の中の `tools/update-harness.mjs` はそれを理解できず、計画の段階で止まる（`Release attempts to own an excluded product/local path`、終了コード2。案件には何も書かない）。理由は管理するファイルの一覧に0.24.0で増えた試験のファイルが無いこと。取得した0.24.0側の実行器を `--target` で使う（コマンドは下の「エージェントが実行するコマンド」の旧版案件の例のとおり）。0.23.0と0.22.0の案件で、案件の中の道具の計画が終了コード2で止まり案件に何も書かないことと、取得した0.24.0の実行器を `--target` で使うと両方の案件を0.24.0へ更新できることを確かめた。0.24.0で配布から外れるファイルは無く、0.23.0の案件の更新の計画に削除は入らない（0.17.0以前の案件では、0.18.0までの削除が一緒に入る）。0.24.0では、新しい製品・新しいまとまりの依頼（段 2・3）の `intake create` は依頼の記録と作業記録だけを作り、要件の正本の組は、骨子の 1 枚で人が合意した後の `intake expand` が作る。更新の前に作った依頼と承認済みのまとまりは今までどおり進む。作業記録には持ち主の会話が付き、開始時の文と board に番・持ち主・現在地が出る。別の会話の未コミットの編集と重なる編集は対話で確認・無人で拒否になり、応答の中でコミットした後に checkpoint が無いと応答の終わりに 1 回止まる。版と判定の部品が変わるので、進行中の `loop` は更新で止まる（[0.24.0の案内](../releases/0.24.0.md)）。0.25.0では管理対象に試験のファイル2本（cmd.exe を通る入口の見分けの試験と、試験の process の環境をそろえる助け。`tests/cmd-entry.test.mjs`・`tests/helpers/real-node-env.mjs`）が増え、0.16.0〜0.24.0の案件の中の `tools/update-harness.mjs` はそれを理解できず、計画の段階で止まる（`Release attempts to own an excluded product/local path`、終了コード2。案件には何も書かない）。理由は管理するファイルの一覧に0.25.0で増えた試験のファイルが無いこと。取得した0.25.0側の実行器を `--target` で使う（コマンドは下の「エージェントが実行するコマンド」の旧版案件の例のとおり）。0.24.0と0.23.0の案件で、案件の中の道具の計画が終了コード2で止まり案件に何も書かないことと、取得した0.25.0の実行器を `--target` で使うと両方の案件を0.25.0へ更新できることを確かめた。0.25.0で配布から外れるファイルは無く、0.24.0の案件の更新の計画に削除は入らない（0.17.0以前の案件では、0.18.0までの削除が一緒に入る）。0.25.0では hook の判定が締まる。守る場所への書き込みは、書き込み先を実体の場所に直してから判定し（NTFS のストリームの指定、行き先の無いリンク、hardlink、PowerShell の provider の表記、bash の `/proc/…`・`~+`・`>& ファイル`、前置きの `\??\`、PowerShell の変数への代入）、別の書き方で守る場所を指す書き込みが普通の書き方と同じ拒否・確認になる。Windows で node・npm などが cmd.exe を通る入口（Volta の入口、`.cmd`・`.bat`）から起きる PC では、入口の名前の語（`node`・`npm` など）のある入力で、値に `"`・`&`・`|`・`<`・`>`・`^`・改行か 2 つ以上の `%` がある形が対話でも拒否になり、値の見えない形（変数・置換など）が対話で確認・無人で拒否になる（実体の node で呼び直す、字のある引数をファイルで渡す、コマンドを分ける、`git commit -F` で文言を渡す）。`harness doctor` はその PC で知らせ（`NOTE  cmd-entry`）を出す。版と判定の部品が変わるので、進行中の `loop` は更新で止まる（[0.25.0の案内](../releases/0.25.0.md)）。0.26.0では管理対象に新しい試験のファイル（Databricks の名前の試験と見直しの期日の試験。`tests/databricks-names.test.mjs`・`tests/freshness.test.mjs` など）が増え、0.16.0〜0.25.0の案件の中の `tools/update-harness.mjs` はそれを理解できず、計画の段階で止まる（`Release attempts to own an excluded product/local path`、終了コード2。案件には何も書かない）。理由は管理するファイルの一覧に0.26.0で増えた試験のファイルが無いこと。取得した0.26.0側の実行器を `--target` で使う（コマンドは下の「エージェントが実行するコマンド」の旧版案件の例のとおり）。0.25.0と0.24.0の案件で、案件の中の道具の計画が終了コード2で止まり案件に何も書かないことと、取得した0.26.0の実行器を `--target` で使うと両方の案件を0.26.0へ更新できることを確かめた。0.26.0で配布から外れるファイルは無く、0.25.0の案件の更新の計画に削除は入らない（0.17.0以前の案件では、0.18.0までの削除が一緒に入る）。0.26.0では、画面の表に行があるのに「画面の移り変わり」の表に行が無いまとまりの要件の承認が止まる。今ある案件の文書にこの表は自動では足されないので、AI が `21-機能と画面.md` に表（操作・元の画面・行き先の画面。入口の行の元の画面は「（はじめ）」）を足して `requirements views --tier 2|3 --write` で表示を作り直す。承認済みのまとまりに足すと承認の後の変更になり、承認した範囲の確かめが 1 回要る。今ある案件の `00-製品.md` の題と本文は変わらない。配備（`bundle deploy`・`apps deploy`・`pipelines deploy`）に `--auto-approve`・`--force`・`--force-lock` を付けた行は、dev でも hook が止める（旗を外した同じ行を実行し、CLI の確認には人が答える）。`harness doctor` に見直しの期日の知らせ（`NOTE  standards-freshness`）が出る。案件の持ち物の `docs/product/standards/DATABRICKS.md` は更新では置き換わらない。版と判定の部品が変わるので、進行中の `loop` は更新で止まる（[0.26.0の案内](../releases/0.26.0.md)）。案件独自のファイルが新しい管理ファイルと同じpathにあると、競合として更新全体が止まる（案件のファイルは上書きしない）。`tools/harness.mjs`の絶対path起動で代用しない。更新後の `legacy-unverified` は[案件索引への移行](PROJECT_MIGRATION.md)が必要という表示。案件固有情報・旧証拠は保持される。0.8.3から新しい案件データの移行はない（届け出の記録 `work/changes/` は残るが使わない）。旧レビューの鮮度確認は別途行う。更新後は新しい会話でhookと指示を読み直す。

この更新入口は0.6.0で正式採用、0.6.1で公開受入IDの表記を訂正したものです。これらは導入時の履歴であり現在の推奨版ではありません。元版のない案件は[初回登録・橋渡し手順](UPDATING_EXISTING_PROJECTS.md)、0.7.x以前の案件は[0.8.0で追加した移行条件](../releases/0.8.0.md)も確認します。

## 旧版案件で最初の一度だけ伝えること

0.8.xの案件では、更新が終わるまで案件の古いhookが動き、編集前の届け出の無い更新のコマンドを止めます。そのため0.9.0より前の案件は、この一度だけ**取得した0.26.0のハーネスのフォルダーで**Claude Code / Copilotの会話を開き、案件のpathを指定して依頼します（0.7.x以前の案件も同じ方法を使えます）。保持対象の列挙は不要です。

```text
このフォルダーの0.26.0で、D:/projects/my-project の案件のハーネスを更新して。
docs/harness/operations/SAFE_LOCAL_UPDATE.md に従い、案件の記録を引き継いで、更新後の確認まで行ってください。
```

エージェントは、このフォルダーの `tools/update-harness.mjs` を `--target` で案件に向けて計画・適用し、案件で検査と試験を行います。ハーネスのフォルダー自体は案件として初期化せず、変更もしません。0.8.xから0.26.0への更新には、廃止した届け出の仕組みのファイルの削除とhookの動作の変更が含まれるため、エージェントは計画を説明し、適用の前に利用者の承認を求めます。更新の後は、案件のフォルダーで新しい会話を始めます。0.9.0以降へ更新した後は、次回から案件の会話で依頼できます（下の「普段の使い方」）。

配布物形式なら手順のpathは`LOCAL_RELEASE/files/docs/harness/operations/SAFE_LOCAL_UPDATE.md`。`LOCAL_RELEASE`は自分のPCに展開した配布物のルートへ置き換えます。元ハーネスの開発中ファイルを丸ごとコピーせず、検証済み配布物を使います。

## 普段の使い方

更新したい**案件側**のClaude Code / Copilotで、次のように依頼します。

```text
この案件のハーネスを、D:/tools/databricks-dev-harness から更新して。
```

「案件固有を保持」「秘密情報を守る」と毎回書く必要はありません。エージェントが保存、差分計画、確認、適用、試験へ進めます。利用者は更新元を信頼できるかと差分・手動移行の判断を確認します。競合時に無理やり最新版へそろえることはしません。

明示的な更新依頼と信頼済みの更新元があり、競合・削除・手動移行・制御/権限変更がないとagentが差分から確認できれば、計画を説明して続行します。説明と再承認待ちは別です。条件不明や実際の判断が残る場合だけ、内容・推奨案・影響を示して質問します。文書だけの更新も、運用上の許可を変えるなら制御変更です。hash転記や内部JSON記入を人に求めません。

## ローカル更新元の用意

- 接続できるPC: 信頼する公開版をclone、またはZIPをダウンロードして展開します。案件と別のフォルダーに置きます。特定の公開commit/版を選び、取得元を確認してください。
- 接続できないPC: 別PCから検証済みの展開フォルダーか配布物を持ち込みます。案件をGitHubへ接続する必要はありません。ZIPファイルそのものではなく展開先を指定します。
- ソースフォルダーには`harness/base-release.json`が必要です。全管理ファイルのbytesがその固定版と一致する必要があります。CRLF変換等でも不一致は止めます。改変した案件や開発途中のファイルからmanifestを再生成しないでください。
- 開発中ハーネスを更新元にする場合、同じbase版の検証済み`.harness/releases/<version>`があれば、その固定配布物だけを使います（`stamped-release`と表示）。未採用の編集を取り込みません。別版を自動検索しません。該当配布物がなければ不一致で停止します。
- 更新元はgit管理である必要はありません（cloneでもZIP展開でもよい）。同一性と版は、展開したフォルダーで `node tools/harness-publication.mjs check` を実行して `stamp-valid`・`version`・`manifestSha256` を見るか、案件側の `node tools/update-harness.mjs plan` の出力の `source.kind`（`source-tree` / `stamped-release` / `release`）と `toVersion` で確かめます（配布物形式は後者で確かめます）。`git log` などのgitコマンドで確かめないでください。ZIP展開では失敗し、gitの有無は同一性の証拠になりません。取得元（URL・版・取得日）は案件の更新の記録に書きます。

ハッシュ一致は取得元の本人認証ではありません。悪意のあるソースはmanifestも書き換えられるため、実行器と配布元の信頼確認は必要です。上限はmanifest 8 MiB、管理8192ファイル、1ファイル64 MiB、合計256 MiBです。上限超過を自動で緩和しません。

## エージェントが実行するコマンド

案件を保存し、書込み中agentを止めてから、案件のルートで実行します。Node.js 22以上が必要です。package.jsonの変更やnpm install、setupのやり直しは不要です。

```text
node tools/update-harness.mjs plan --source D:/tools/databricks-dev-harness
node tools/update-harness.mjs apply --plan .harness/updates/実際の計画名.json --yes
```

1行目は検証済みsourceのlocal snapshotと計画を保存するだけで、管理ファイルを変えません。対象・元版/先版・件数・競合・手動移行を日本語で確認します。2行目はその計画を確認してから実行します。計画後の対象変更は拒否されます。元sourceが後から更新されても、計画は固定snapshotの版を参照します。

新しいCLIがまだない旧版案件（0.25.0以前の案件から0.26.0への更新を含む）では、**取得して検証した更新先0.26.0の実行器**を明示して起動します。古い案件内の実行器ではありません。

```text
node D:/tools/harness-release/files/tools/update-harness.mjs plan --source D:/tools/harness-release --target D:/projects/my-project
node D:/tools/harness-release/files/tools/update-harness.mjs apply --plan .harness/updates/実際の計画名.json --yes --target D:/projects/my-project
```

clean sourceなら実行器のpathは`D:/tools/databricks-dev-harness/tools/update-harness.mjs`。対象は`--target`の案件です。次回は案件内へ導入されたCLIを使えます。将来の管理対象/schemaに古いCLIが未対応なら、再び信頼済み新版の実行器を使い、古いallowlistを改変して回避しません。

対象には`product.config.json`と`.harness/installed-release.json`が必要です。元版がなければ[初回登録](UPDATING_EXISTING_PROJECTS.md)へ戻ります。空フォルダー、開発元自身、sourceを案件の中へ置く配置は対象外です。

## 保護と停止

案件コード、docs/product、work、package/lock、README、.vscode、接続設定、秘密情報は変更しません。ハーネス管理ファイルでも案件独自の変更・削除・追加衝突があれば全体を拒否します。未知の引数やforceも拒否します。管理ファイルの削除は計画に表示し、人が確認します。

適用前に`.harness/backups/<更新ID>/`へ元bytesと導入版を保存します。中断時は`recovery.json`、元plan、Git差分を照合します。自動rollbackではありません。途中追加されたファイルも計画にあるため、単にbackupを重ねるだけでは復旧になりません。利用者のその後の変更を確認し、復旧対象だけ別途承認して戻します。backupやlockの一括削除、古いplanの強制再実行はしません。

成功時は全管理ファイルと削除結果のhashを照合してから導入版を記録します。表示は「ファイル更新・hash確認済み」。案件試験と独立レビューが終わるまで案件の更新受入完了とは呼びません。provider設定、秘密情報、権限を自動追加しません。競合がないことは版の安全性の全面保証でもありません。

生成済みproviderファイルも更新済みなので、通常は`agent-assets:sync`を実行しません。是正後の同期は全providerを事前検査し、未知のfile/directory/linkがあれば保持したまま停止します。管理fileを上書きする場合は元内容を`.harness/agent-assets/backups/<ID>/`に保存し、生成先を一括削除しません。旧版の同期にはこの保護がないため、更新前には実行しないでください。案件独自のskillによるcheck不一致は、削除・再生成せず保持して別途レビューしてください。

## 更新後の検査とレポート

applyが成功すると、続けて更新後検査が自動で走り、更新レポートが案件の `work/evidence/harness-updates/<更新ID>.md`（人向け、日本語）と `.json`（機械向け）に書かれます。更新IDは計画のidで、`.harness/backups/<更新ID>/` と同じ名前です。レポートには、版（元→先）と更新元の種類、変更点・削除・backupの場所・手動移行、更新元と先の間のリリース案内の「互換性と移行」、検査の結果、未確認の事項と理由、開発者がすべきことが書かれます。

検査は次の7項目です。結果は項目ごとに、合格（`pass`）、不合格（`fail`）、未確認（`not-run`。部品が無い、または機械の基準が無いなどの理由付き）の3値です。

- hookの起動: 案件のprovider設定が案件の `tools/agent-hook.mjs` を指し、`context` と `policy` を起動して止まらないこと。「起動できた」ことであり、実際のClaude Code / Copilotがhookを呼ぶことの保証ではありません。
- skillの生成物と正本の一致: `harness/skills/` と `vendor/databricks-skills/` が `.claude/skills/`・`.github/skills/` と一致すること。案件独自のskillは保持して「別途レビュー」として一覧に出ます。
- 作業記録・要件・設計の読取り: `work/sessions/`・`work/tasks/`・`docs/product/`・`work/plans/`・`work/reviews/` が読めること。
- ハーネスの構造検査: 案件の `tools/harness.mjs check` が通ること。
- 進行中の工程の整合: 進行中のsessionの状態と工程が新しい標準の許容値であること。意味的な矛盾（UI設計中の移行確認など）は機械では判定せず、材料を「開発者がすべきこと」に列挙して未確認にします。
- 案件の試験の実行可否: `test:harness` のscriptと試験ファイルとNode 22以上が揃っていること。試験そのものは実行しません。
- 設計書の形: `docs/product/` の役割のフォルダー（`requirements`・`functions`・`ui`・`interfaces`・`tests`・`architecture`・`data`・`environments`・`runbooks`）の設計書が、今の形（front matterの `doc_format: 2` か `doc_format: 3`）かどうか。旧形式が無ければ合格、1件以上あれば件数と作り直しの手順を理由にした未確認で、不合格にはしません（旧形式のままでも開発は続けられます）。`README.md`・`standards/`・`intake/`・`decisions/` は数えません。

未確認は合格ではなく「確かめていない」ことの一覧です。エージェントは未確認と不合格を読み、ハーネスcheck/試験、案件の関連試験、独立レビューで残りを人と確かめます。検査の不合格はapplyの成功（ファイル更新・hash確認済み、導入版の記録、backup、journal）を取り消しません。終了コードは、0が成功（未確認はあってよい）、3が「更新は済んだが検査に不合格あり」、1が計画の競合、2が停止です。検査の途中で例外が出た場合もapplyの成功は維持し、レポートに「検査を実行できなかった」と残して終了コード3になります。

検査とレポート生成は読取り中心で、案件のコード・`docs/product/`・既存の `work/` の記録・`.env` を変更せず、DatabricksやGitHubに接続しません。子プロセスで起動するのはhash照合済みの案件側の `tools/agent-hook.mjs` と `tools/harness.mjs check` だけで、`--source` 側のコードは実行しません。

旧版の実行器（0.10.0以前の案件内CLI）でapplyした場合は自動のレポートが出ません。案件側に入った新版の実行器で、apply済みの計画からレポートを作り直せます（計画が未適用なら止まります）。

```text
node tools/update-harness.mjs verify --plan .harness/updates/実際の計画名.json
node D:/tools/databricks-dev-harness/tools/update-harness.mjs verify --plan .harness/updates/実際の計画名.json --target D:/projects/my-project
```

更新の後は、レポートの「開発者がすべきこと」を読み、新しい会話でsessionと更新レポートを読み直して開発を再開します。更新で既存の設計書は変わりません。「設計書の形」が未確認（旧形式あり）なら、更新の中では作り直さず、別の作業（中）として利用者に提案し、[設計書の作り直し](DOCUMENT_REFORMAT.md)の手順（`node tools/harness.mjs docs reformat-plan` → 作り直し → `node tools/harness.mjs docs reformat-check` → 独立レビュー → 承認のやり直し）で進めます。

この仕組みは自動実行schedulerやOS sandboxではありません。同時に任意コマンドで変更する別agentは完全検知できないため、更新中の書込み停止は必要です。snapshots/backupsは自動削除せず、容量の整理は復旧不要と確認した後の別作業です。ハーネス更新はローカル操作であり、Databricks配備・GitHub pushではありません。

## 形 3 の要件の扱い

形 3 は、段 2・3 の依頼の要件を、製品に 1 組の正本（front matterに `doc_format: 3`）と、道具が作る表示（`docs/product/requirements/表示/`）に分けて置く形です。

- 更新は形を移しません。更新は `docs/product/` に触れないので、形 2 の要件定義は形 2 のまま残り、形 3 の正本の組も作られません。
- 新しい雛形は、更新の後に `node tools/harness.mjs intake create --tier 2|3` で作る新しい依頼にだけ効きます。`--tier` を付けない時は、案件に形 2 か旧形式の要件定義（`*-要件定義.md`）がまだ無ければ段 2（形 3）で作り、ある案件では今までどおり形 2 の要件定義を作って形 3 へ移す提案の 1 行を出します。形 2 を明示する時は `--tier 1` を付けます。
- 更新後の検査の「設計書の形」は、`doc_format: 2` と `doc_format: 3` の文書をどちらも今の形と数えます。`docs/product/requirements/表示/` の下は道具が作る物なので、設計書に数えません。
- 形 3 の正本の中身は、案件の `node tools/harness.mjs check` と `node tools/harness.mjs requirements check --tier 2|3` が見ます。更新後に形 3 の正本の組がある案件では、この 2 つで確かめます。
- 形 3 の文書は、[設計書の作り直し](DOCUMENT_REFORMAT.md)（`node tools/harness.mjs docs reformat-plan`）の対象になりません。作り直しの対象は旧形式の設計書だけです。
- 旧形式か形 2 の要件定義は、利用者が了承した時だけ、[要件定義を形 3 の正本の組へ移す](REQUIREMENTS_MIGRATION.md)手順（`node tools/harness.mjs docs migrate-plan` → 了承 → 書き直し → `node tools/harness.mjs docs migrate-check` → 独立レビュー → `node tools/harness.mjs docs migrate-apply` → まとまりごとの承認のやり直し）で形 3 の正本の組へ移せます。更新の中では移さず、更新の後に別の作業として提案します。更新後のレポートは、旧形式の要件定義がある時は作り直しの案内に、形 2 の要件定義だけの時は「開発者がすべきこと」の知らせの 1 行に、この道を出します（検査の状態は変えません）。すでに形 3 の組がある案件は、更新の後に `node tools/harness.mjs requirements views --tier 2|3 --write` で表示を作り直します。版で頁の中身が変わると、作り直すまで `requirements check` が `views-differ` で失敗します（正本は変わらないので、承認のやり直しは要りません）。

## 更新のcommit

適用と更新後の確認が済んだら、エージェントは更新を案件の他の変更と分けた1つのcommitにすることを提案します。エージェントがcommitするのは、利用者が求めた時か案件の決まりがある時だけです。pushはしません。案件がgit管理でなければcommitは提案せず、更新レポートと作業記録で版を残します。

- 範囲は更新が書いたファイルだけです。更新レポートの `.json` の `changes` にある管理ファイル（`add`・`update`・`delete`）と、更新レポート `work/evidence/harness-updates/<更新ID>.md`・`.json` です。計画 `.harness/updates/`、backup・journal `.harness/backups/`、導入版の記録 `.harness/installed-release.json` は案件の `.gitignore` で除外されており含めません（`git add -f` で足しません。案件のgitが導入版の記録を追跡している時だけ、それも含めます）。
- pathを指定してstageします。件数が多ければ一覧のファイルを案件の外に作り、`git add --pathspec-from-file=一覧` を使います（削除もpathの指定で記録されます）。削除のうちgitが追跡していないpath（`git ls-files` で出ないもの。前回の更新をcommitしていない案件で入りえます）は一覧から除きます（1つでも残るとpathが一致せず、何もstageされません）。`git add -A`・`git add .`・`git commit -a` は使わず、案件の未コミット・未追跡の変更と混ぜません。stageの前に案件の変更がstageされていないことを確かめ（あれば戻さず利用者に確かめます）、stageの後に `git diff --cached --name-only` が一覧と一致することを確かめてからcommitします。
- commitのメッセージに元版→先版と更新IDを書きます。
- hookに止められたら回避しません（別の経路・別名・スクリプトで包みません）。止めた理由を、足りないものとして利用者に報告します。
- 権限確認（Claude Code / Copilotの承認の画面や自動の判定）で拒否・保留されたら、エージェントが利用者に頼むのは判断です。件数・範囲（更新の管理ファイルとレポートだけで、案件の変更を含まないこと）・元版→先版・更新レポートのpath・検査の結果を日本語で示し、承認するか見送るかを聞きます。承認されたら示した範囲のままcommitします。コマンドの写しを渡して実行を頼みません（利用者が自分でcommitすると決めた時は妨げません）。許可の設定（allow）を自動で足しません。
- 見送られたら未コミットのままにし、件数と理由を作業記録に残します（配備の準備では未コミットの件数が示されます）。
