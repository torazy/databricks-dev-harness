# 審判（verdict）の使い方

2026-11-04。審判は独立レビューの前段に置く（全 pass の後に独立レビューを受ける）。受入条件（AC）ごとに検査コマンドを登録し、合否を検査の終了コードだけで決める道具。`node tools/harness.mjs verdict` と、検査の種類として使う `benchmark run`・`expect run` を持つ。

通常はエージェントが操作する。利用者は「検査が十分か」を `verdict-contract` の承認で判断するだけでよい。

## 何のためか

- AI が「pass」と書く経路を閉じる。合否の正本 `work/verdict/<session>.json` の `result` は `verdict run` だけが書き、根拠は検査の終了コードだけ。`work/verdict/` は hook の保護対象で、直接の編集もシェルからの書込みも止まる。
- 検査は承認の前に「全件 fail」であることを機械で確かめる。既に pass する検査は何も検査していないので、承認に進めない。
- 承認で要件・テスト仕様・ベンチマーク・検査ファイルを固定し、以後の編集を hook が止める。hook を通らない経路で変わっても、`run`・`status`・task の done が承認時の sha256 と比べて止める（drift）。変えるなら `verdict revise` で承認を取り消し、全件 fail の確認からやり直す（検査と検査ファイルが変わっていない AC は、前回の確認を引き継ぐ）。
- task の `done` を「審判の全 pass → 独立レビュー」の順に固定する。独立 reviewer は残し、要件の漏れ・勝手な仮定のような「意味」の確認に役割を絞る。

審判は「検査が通った」ことを言うだけで、検査が十分であることは言わない。十分さは人が承認で判断する。

## 記録の形（`work/verdict/<session>.json`）

schema は `harness/schemas/verdict.schema.json`。`npm run harness:check` が検査する。

| 欄 | 意味 |
|---|---|
| `session` / `requirement` / `requirementSha256` | 作業記録の ID、その `requirement:` の path（`status: accepted` が必要）、要件ファイルの生 bytes の sha256。要件が変わると stale になる |
| `testSpecs` | frontmatter の `requirement:` がこの要件を指すテスト仕様（`docs/product/tests/*.md`）の path。要件が形 3 のまとまりの文書なら、それに加えて、そのまとまりに属する要求の要求ごとのテスト仕様（`docs/product/tests/REQ-NN-<題>-テスト仕様.md`。ファイル名の ID の要求の文書の `まとまり` が、まとまりの文書の題と同じ物）の path。他のまとまりの要求のテスト仕様は入らない。並びは path の順。`verdict init` の時に集める（後から足したテスト仕様は `verdict init --reset` で入る）。要件の正本の組を読めなければ `init` は止まる |
| `benchmarks` | 任意。frontmatter の `requirement:` がこの要件を指すベンチマーク文書（`docs/product/requirements/*-ベンチマーク.md`）の path。`verdict init` が同じ機能のベンチマークを集めて書き、承認で固定し、承認後は凍結する。`check add` に書き忘れてもベンチマークは凍結から漏れない。この欄の無い旧い verdict JSON もそのまま読める |
| `hints` | `verdict init` が残す候補。テスト仕様の `対象ID` に AC があり `自動化` が path の行から、AC ごとの `files` 候補と出典の仕様書。`checks` には入れない（検査の登録はエージェントが明示する） |
| `items[]` | AC ごとに `ac`、`task`（その AC を `done_when` に持つ最初の task。無ければ `null`）、`checks[]`、`result` |
| `items[].checks[]` | `kind`（`test` / `e2e` / `benchmark` / `expect` / `bundle-validate` / `manual`）、`argv`（配列のまま `shell: false` で起動。`manual` は空）、`files`（その検査を成す案件内のファイル。承認で固定される）、`note`（`manual` は必須） |
| `items[].result` | `null` か `{ status, at, checks[], cwd? }`。`status` は `pass`（`manual` 以外の検査が 1 つ以上あり、全部が終了 0）/ `fail`（1 つでも非 0、または検査が 0 件）/ `manual`（検査が `manual` だけ）。`checks[]` は検査ごとの `index`・`kind`・`exitCode`・`durationMs`・`outputSha256`・`log`・`error`。`cwd` は `verdict run --cwd` で root 以外のフォルダーで起こした時だけ、そのフォルダー（root からの相対 path）を残す。`cwd` を持つ `pass` は本線の外で出た結果で、task の done と依存の確認では pass と数えない（本線で回し直すと `cwd` の無い result で上書きされる） |
| `baseline` | 全件 fail の確認。`{ at, checksSha256, allFailed: true, items[] }`。`verdict run --expect-fail` だけが書く。`revise` と `init --reset` は消さない（`reset` は要件から無くなった AC の記録だけ捨てる） |
| `baseline.items[]` | 任意（この欄の無い旧い baseline もそのまま読める）。機械で確かめる AC（`manual` だけでない AC）ごとの記録 `{ ac, checksSha256, files, at }`。`checksSha256` はその AC の `checks` の正規化 JSON の sha256（全体の `checksSha256` と同じ正規化を AC 1 件に適用）、`files` はその AC の全検査の `files` の、fail を確かめた時の中身の sha256（`{ "<path>": "<sha256>" }`） |

AC ごとの記録が「有効」なのは、今のその AC の `checks` の sha256 が記録と同じで、今の `files` の集合が記録のキーの集合と同じで、各ファイルの今の中身の sha256 が記録と同じ時だけ（計算で決め、欄としては持たない）。検査を足した・外した（`check add` / `check remove`）AC、検査ファイルの中身を変えた・消した AC、記録の無い新しい AC は有効な記録を持たない。`verdict status` の `baseline.records` に AC ごとの状態（`valid` / `missing` / `checks-changed` / `files-changed`）が出る。

`argv` の要素のうち案件内に存在するファイルを指すものは、`--file` に無くても `files` に自動で加わる（Windows では大文字小文字をディスク上の表記に正規化する）。検査ファイルは `check add` の前に置く: `argv` に案件内の path の形（`/` を含むか、`.mjs`・`.ts`・`.py`・`.sql`・`.md` などの拡張子を持つ）で書いたファイルが存在しなければ `check add` は拒否する。`files` に入っていないものは凍結も承認の固定も受けない。`test` / `e2e` / `benchmark` の検査は `files` が空のままでは `--expect-fail` も承認も通らない（`--file` で明示する）。`expect` / `bundle-validate` は対象が配備済みの pipeline / bundle なので空でもよい。`--file` のファイルは存在しなくても登録できるが、承認の時に拒否される。

## コマンド

結果は JSON を標準出力に返す。終了コードは 0（成功）、1（`run` で fail あり）、2（拒否・引数や読取の失敗・stale。標準エラーに `審判: …` を出す）。

| コマンド | 何をするか | 拒否する条件（終了 2） |
|---|---|---|
| `verdict init --session S [--reset]` | 作業記録の `requirement`（accepted）の全 AC を `result: null`・`checks: []` で持つ雛形を書く。`testSpecs`・`benchmarks`・`hints`・`task` を埋める。作業記録の `gate` は変えない。`--reset` は既存の記録を今の要件で作り直す（要件が変わった後の復旧経路）: 今も存在する AC の `checks` は引き継ぎ、無くなった AC は捨て、新しい AC は `checks: []` で足し、全項目の `result` を `null` に戻し（`baseline` は残し、無くなった AC の記録だけ捨てる）、`requirementSha256`・`testSpecs`・`benchmarks`・`hints`・`task` を取り直す | 要件が accepted でない、AC が 0 件、既にファイルがある（`--reset` 無し）、承認済み（`--reset` でも。先に `revise`） |
| `verdict check add --session S --ac AC-01 --kind K [--file p]... [--note "…"] -- <argv...>` | 検査を 1 つ登録する。`--` 以降が `argv`。`manual` は `--note` 必須で `argv` を書けない | 承認済み、AC が無い、`argv` が空（`manual` 以外）、`--file` が案件の外、`argv` 中の案件内の path の形のファイルが存在しない |
| `verdict check remove --session S --ac AC-01 --index N` | N 番目（0 始まり。`check add` の出力の `index`）の検査を外す | 承認済み、範囲外の `--index` |
| `verdict run --session S [--task T] [--ac AC-01] [--cwd DIR]` | 対象の項目の検査を順に起動し `result` を書く。`--task` は task の `done_when` にある AC に絞る（他 session の task は拒否）。`--ac` を併用すると交差（`done_when` に無い AC は拒否）。`--cwd DIR` は検査の argv を DIR で起こす（下の「`--cwd`」）。全部 pass で終了 0、fail があれば 1。承認済みでも実行できる | 要件が `requirementSha256` と違う（stale。`result` は書かない。`verdict init --reset` へ案内）、承認で固定したファイルが変わっている（drift。`result` は書かない。`verdict revise` へ案内）、`--cwd` が案件の外・存在しない・ファイル、`--cwd` と `--expect-fail` の併用 |
| `verdict run --session S --expect-fail` | 機械で確かめる AC のうち、有効な AC ごとの記録の無いものだけを走らせ、それが全部 fail であることを確かめて `baseline` を書き、`status: "baseline"` で終了 0。走らせた AC の記録を新しく作り、有効な記録のある AC は走らせずに記録を引き継ぐ（その AC の `result` にも触れない）。報告の `ran` に走らせた AC、`carried` に引き継いだ AC が出る。全部の AC が引き継げる時は何も走らせず（`ran: []`）、全体の `checksSha256` を今に合わせて書き直す。旧い baseline（`items` が無い）からは引き継がず、全部を走らせる。`--task` / `--ac` / `--cwd` とは併用できない | 走らせた AC に 1 つでも pass がある（「何も検査していない検査」。`baseline` は変えず、走らせた AC の `result` だけ更新）、機械で確かめる検査が 1 つも無い（`manual` だけ）、`files` が空の `test` / `e2e` / `benchmark` がある、走らせる AC の検査ファイルが無い・空 |
| `verdict status --session S` | 読み取り専用。項目ごとの `result`、承認の有無、`stale`（要件が変わった `requirementChanged`、または承認後に固定したファイルが変わった `drift: [...]`）とその案内文 `reason`、`baseline` が今の検査集合と一致するか（`current`）と AC ごとの記録の状態（`records`） | — |
| `verdict revise --session S --reason "…"` | 承認を取り消す。承認の受領証を `decision: revoked`・`revokedAt`・`reason` に書き換え、作業記録の `gate` を `verdict-contract`・`gate_status` を `pending` にする。`baseline` は消さない（AC ごとの記録を次の `--expect-fail` が引き継ぐ）。以後 `check add / remove` が通り、再承認は `--expect-fail` からやり直す | 承認が無い |

- 検査の起動に失敗した・時間切れになった検査は終了コード `-1` の fail として記録し、次の検査へ続く。1 つの検査の時間上限は `harness.config.json` の `loop.maxProcessMinutes`（既定 30 分）。
- 検査の出力は `work/evidence/verdict/<session>/<AC>-<kind>-<時刻>-<index>.log` に残し、`result.checks[].outputSha256` に結ぶ。ログは記録で、合否の根拠は終了コードだけ。
- 検査の実行中に別の操作で検査集合が変わっていたら、`result` を書かずに拒否する（やり直す）。
- 書き戻すのは走らせた AC の `result`（`--expect-fail` の時は `baseline` も）だけ。書く時に読み直した記録へ当てるので、検査の間に他の `verdict run` が書いた他の AC の `result`・`baseline` は残る（2026-11-07）。

### `--cwd`

`verdict run --session S --task T --cwd tmp/worktrees/T` は、検査の argv だけを DIR で起こす。verdict JSON・承認の受領証・凍結ファイルの drift の比較・`result`・ログは本線（案件の root）のまま。worktree で実装した task を、記録を本線に置いたまま検査するための引数。駆動役（drive）は同じ検査を記録しない形で回す（下の「駆動役（drive）が `verdict run` を呼ぶ所」）。DIR は案件の中の既存フォルダーだけ（案件の外・symlink で外へ出る path・存在しない path・ファイルは拒否）。`--expect-fail` とは併用できない（全件 fail の確認は承認の前提なので本線で取る）。省略時は従来どおり root で起こす。

## 人の関門 `verdict-contract`

人は判断の頁で、受入条件ごとに対応する検査と全件 fail の確認の結果を見て（検査の無い受入条件が先頭）、「この検査でこの受入条件を確かめられる」に項目ごとに答えてから承認する。`harness.config.json` の `humanGates` と `harness/schemas/approval.schema.json` の `gate` に入っている。経路は 2 つ（詳しくは [コマンド一覧](CLI_REFERENCE.md)の「関門の承認」）。

- board の頁（主の道）: 人に「board の関門の『確かめて答える』を開いて項目に答えて承認してください」と頼む。`approval create --via board` は board が打つ。AI は打たない。
- 会話（控えの道）: AI が `node tools/harness.mjs approval page --session S --gate verdict-contract --write` で控えの頁を作り、人に開いてもらい、項目ごとの答えと人の承認の言葉をもらってから `node tools/harness.mjs approval create --session S --gate verdict-contract --via chat --quote "人の承認の言葉そのまま" --check 項目ID=ok`（`--check` は頁の項目ごとに繰り返す）で記録する。人に見せていない版と、頁を作る前の人の言葉は記録できない。× か ？ の項目があれば記録しない。駆動役・ループの中では使えない（人の関門で止まる）。

- 承認が固定するもの: 受領証の `artifactHashes` に verdict JSON・要件・`testSpecs`・`benchmarks`・全 `checks[].files` の sha256 が入り、`verdictPath` に verdict JSON の path が入る。
- 拒否する条件: verdict JSON が無い・schema に合わない、要件が `requirementSha256` と違う、項目が 0 件、検査の無い項目がある、`files` が空の `test` / `e2e` / `benchmark` がある、`baseline` が無い、`baseline.checksSha256` が今の検査集合と違う（全件 fail の確認の後に検査を足した・外した）、`baseline.items` が無い（旧い形）か機械で確かめる AC のどれかに有効な AC ごとの記録が無い（全件 fail の確認の後に検査ファイルの中身を変えた・消した場合も含む）、固定するファイルが読めない。
- 承認は検査が「全件 fail から始まり、検査も検査ファイルの中身も変わっていない」ことを機械で確かめるが、検査が受入条件を本当に確かめているかは人が見る。それが承認の中身。
- 承認後の再検証（drift）: `verdict run`・`verdict status`・task の done は、受領証の `artifactHashes`（verdict JSON 自身を除く）を今の sha256 と比べ、違う・無くなったファイルがあれば止める。hook を通らない経路（別のツール・別の clone）で変わった時の備え。
- 受領証が JSON オブジェクトでない（配列など）時は「承認なし」ではなく「読めない」として扱い、hook は fail-closed、`status` / `revise` / done は拒否する。

## 承認後に要件を変えるとき

承認済みの審判は `init --reset` でも作り直せない。実装の途中（ある task が done で、実装が本線に入った後）でも、次の順序で直せる。

1. `verdict revise --session S --reason "…"` で承認を取り消す（`revoked`。作業記録の `gate_status` が `pending` に戻る。`baseline` の AC ごとの記録は残る）。
2. 要件・ベンチマーク（・テスト仕様・検査ファイル）を直す。凍結は承認と一緒に外れる。
3. 作るものの承認（product-intent）を取り直すなら、ここで `intake approve` を行う。`init --reset` より前に行う（`reset` の後に `intake approve` で要件ファイルが変わると、`requirementSha256` が合わなくなり stale になる）。承認は人の承認の言葉を `intake approve --id INTAKE_ID --via chat --quote "人の言葉そのまま"` で記録するか、board のボタンで行う。前の答えを、答えを記録した会話の記録と照らし直せない時（その記録が消えた・provider を替えた・別の PC）は断られるので、前の答えをまとめて案として人に見せ（1 行ずつ「Q-20 の案: 答えの文」の形）、人の 1 回の了承で記録し直してから承認する。
4. `verdict init --session S --reset` で今の AC 一覧に作り直す。既存の AC の `checks` と、`baseline` の AC ごとの記録は引き継がれる（無くなった AC の記録は捨てる）。
5. 検査を見直す（`check add` / `check remove`、検査ファイルの書き換え）。文言（意味）を変えた AC は必ず検査を見直す。検査も検査ファイルも変えなければ、その AC は 6 で引き継がれ、旧い意味の検査のまま再承認に出る。
6. `verdict run --session S --expect-fail` で全件 fail を確かめる。走るのは有効な記録の無い AC（新しい AC、検査を足した・外した AC、検査ファイルの中身を変えた AC）だけで、検査も検査ファイルも変わっていない AC は前回の確認を引き継ぐ（報告の `ran` / `carried`）。done の task の AC は既に pass するが、変えていなければ走らないので rejected にならない。
7. 人が判断の頁で確かめ直して再承認する（`approval create --gate verdict-contract --via board|chat`。上の「人の関門 `verdict-contract`」の 2 つの経路）。
8. done の task ごとに `verdict run --session S --task T` で本線の `result` を回し直す（`init --reset` で `result` が `null` に戻っているため）。

承認の無い段階（承認前・`revoked` の後）で要件が変わった時は 2 から始める。

- 審判が承認済みの間は、`intake answer` と、要件定義・ベンチマークの本文が変わる `intake approve` は拒否される（先に `verdict revise`）。機能設計だけを変えた `intake approve` は通り、審判は stale にならない（凍結は要件定義・テスト仕様・ベンチマーク・検査ファイルだけで、機能設計は対象外）。どちらも経路（`--via chat --quote` か board のボタン）が要る。形 3 の作るものの決定は設計の文書を固定しない（設計の文書は要件の承認の後に `design new` で作る）。設計の文書も審判の凍結の対象外で、作業記録の間の変更は drive の `frozen-changed` と範囲の承認の固定が止める。
- 残る限界: 変えた AC の新しい検査が、既にある実装で pass するなら、今までどおり rejected になる（何かを確かめている検査であることを示せないため）。その AC の実装を一度退けてから fail を確かめるか、検査が確かめる内容を見直す。
- 残る限界: AC ごとの記録の無い旧い形の `baseline`（この仕組みが入る前の承認）からは引き継がない。全 AC が走るので、done の task の AC が pass して rejected になる。その時は一度だけ実装を退けて全件 fail を確かめる（以後は AC ごとの記録が残る）。

## 凍結（hook）

承認済みの `verdict-contract` がある案件では、hook（`tools/lib/edit-records.mjs`）が次を止める。両 provider とも同じ policy の経路で、hook の設定は変えない。

- 常時: `work/verdict/` と `work/reviews/` の受領証（`*.task-receipt.json`・`*.receipt.json`）の直接編集とシェルからの書込み。review の下書き（reviewer が書く `work/reviews/<名>.json`）は止めない。
- 承認済みの審判に属するファイル: 承認の受領証（`work/approvals/*/verdict-contract.json` の `decision: approved`）が指す verdict JSON の `requirement`・`testSpecs`・`benchmarks`・全 `files`。直接編集も、`sed -i`・リダイレクト・`cp` などシェルからの書込みも止める。理由文は「承認済みの審判です。変えるなら `verdict revise` で人の承認を取り直してください」。
- 凍結は作業記録が終わった後も続く。後の依頼が同じ機能を扱う時は、先の依頼のテスト仕様と検査のファイル（`checks[].files`）に書き足さず、その依頼の新しい要求のテスト仕様（`testspec draft --id REQ-NN`）と新しい試験のファイルを作って自分の審判に登録する。形 3 の要求ごとのテスト仕様は、属するまとまりの審判の承認でだけ止まり、別のまとまりの要求のテスト仕様は止まらない。
- hook は会話の session を特定できないので、承認済みの審判を全部走査して止める。承認が無い・`revoked` のものは止めない。実装コードの編集は止めない。
- 承認の受領証はあるが verdict JSON が読めない時は、その案件の `docs/product/requirements/`・`docs/product/tests/` 全体を止める（fail-closed。理由文に「verdict JSON が読めない」を添える）。
- 凍結中の文書は、設計書を新しい形に作り直す手順（[DOCUMENT_REFORMAT](DOCUMENT_REFORMAT.md)）の対象外にする。作り直しのために `verdict revise` しない。その機能の次の改修で要件を直す時（「承認後に要件を変えるとき」）に合わせて作り直す。

## task の done との順序

`work/verdict/<task.session>.json` がある session の task だけに掛かる。無い session・旧案件は従来どおり。

1. 人が `verdict-contract` を承認している（承認の無い・`revoked` の審判では done にできない）。
2. 実装する。
3. `verdict run --session S --task T` が全 pass（終了 0）になる。
4. 独立レビュー。`task review-context` は verdict JSON の path を自動で artifacts に加え、その値に「この task の分の digest」を結ぶ（下の「受領証が結ぶ審判」）。
5. `task update --status done`。承認済みの審判で、承認で固定したファイルが変わっておらず（drift 無し）、`done_when` の AC に対応する項目（`manual` だけの項目を除く）が全部 `pass` で、受領証が結んだ審判の値が今の記録と一致する時だけ通る。seal の後に `verdict run` がこの task の AC の `result` を書き換えると受領証は失効する。

### 受領証が結ぶ審判（2026-11-07 変更）

- 受領証と review JSON の `schemaVersion: 2`（今の `task review-context` が作る形）では、`artifactHashes` のキー `work/verdict/<S>.json` の値は `task-verdict:<sha256>`。中身は、その task の `done_when` の AC ごとの `task`・`checks`（正規化）と `result` 全部（`status`・`at`・`cwd`・各検査の終了コード・ログ・出力の sha256）、要件の `requirementSha256`、session と要件の path の digest（`tools/lib/verdict.mjs` の `taskVerdictDigest`）。他の AC の `result`・`updatedAt`・`baseline`・`hints`・整形は入らない。
- このため、同じ session の他の task が `verdict run` で記録を書いても受領証は失効しない。この task の AC を回し直すと（同じ pass でも `at` が変わるので）失効する。
- 値は `node tools/harness.mjs evidence hashes` の sha256 とは一致しない（ファイルの sha256 ではない）。確かめる時は審判の記録の中身を見る。
- 互換: `schemaVersion: 1` の受領証（以前の形）は今までどおり受け入れ、値を審判の記録のファイル全体の sha256 として比べる。記録が変わっていれば今までどおり失効する（再レビュー）。session 全体の受領証（`evidence.mjs`）も今までどおりファイル全体の sha256。

`manual` だけの項目は機械では pass にならず、この版では done の要件から除く（局面 F で人が印を付ける）。

### 依存の再検証

依存元の task を ready 以降へ進める時、`task update` は依存先の受領証を検査し直す。審判のある session では、この検査が「依存先が done、受領証の形と独立性・`scope` の一致・review ファイルの不変・evidence が受領証のキーにある、依存先の AC が今の verdict で全 pass（承認がある・要件が一致・drift が無いことを含む。`result.cwd` のある本線の外の pass は数えない）、統合契約のある依存先は受領証のキーに統合契約の path がある」になる。成果物の byte 一致・verdict JSON の sha256・policyHash は見ない。1 session 1 verdict ファイルなので、後の task の `verdict run` で verdict JSON は必ず書き換わり、後の task が前の task のファイルに触るのも普通だから。「今も動く」は審判の今の判定で見る（駆動役は merge のたびに done 済み task の AC を再実行する）。

- 設計書の見出し・本文は比べない。設計書は読まず、受領証の `scope.design`（結んだ節の見出しと本文）をそのまま今の `scope` に使う。後の task が設計書に行や節を足すのは普通で、根拠は審判の今の pass。`scope` のそれ以外（task ID・session・題名・`done_when`・統合契約の欄・要件と設計書の path・受入条件の本文）と `scopeHash` は比べ続ける。
- 依存の検査が失敗した時の例外には code `dependency-stale` が付く（駆動役はこの code で止まる）。
- 依存先自身の done の検査（受領証が結んだ審判の値が今の記録と一致すること、設計書の節の本文が変わっていないこと）は上の 5 のまま変わらない。`task seal`・`task reverify` も設計書を比べる。
- 審判の無い session と、依存先が session 全体の receipt を持つ時は従来どおり。
- 手で `task update` を打つ時は、先に `verdict run --session S --task <依存先>` を回して依存先の AC を pass にしておく。

## 駆動役（drive）が `verdict run` を呼ぶ所

`node tools/harness.mjs drive --session S`（[タスクと現在地の運用](TASK_VISIBILITY.md)。審判に合格した task だけを依頼の枝へ入れる）は、次の 4 か所で審判を呼ぶ。合否は今までどおり終了コードだけで決まる。

1. 実装の検査: implementer の後、`verdict run --session S --task T --cwd tmp/worktrees/T` と同じ検査を、審判の記録に書かない形で回す（下の「記録しない run」）。終了 1 は fail で再試行（2 回まで）、終了 2（stale・drift）は止まる（`verdict-stale`）。
2. 回帰: 同じ worktree で、worktree を切った時に done だった session の各 task について `verdict run --task <done> --cwd tmp/worktrees/T` と同じ検査を、記録に書かない形で回す（並行で後から done になった task の実装はその worktree に無いので回さず、3 で本線で回す）。1 つでも fail なら今の task の fail として再試行する。
3. merge の後の本線での回し直し: 1・2 は記録に `result` を残さないので、merge の後・review-context の前に、本線で `verdict run --task T` と done 済みの各 task の `verdict run --task <done>` を回し、本線の `result` を書く。終了 0 でなければ、merge 済みなので再試行せずに止まる（`post-merge-verdict`。task は `blocked`）。
4. 局面 F: 全 task が done / cancelled になった後、本線で `verdict run --session S`（全件）。終了 0 でなければ止まる（`phase-f-verdict`）。

`verdict run` が記録に書き戻すのは、走らせた AC の `result` だけ（`--expect-fail` の時は `baseline` も）。書く時に lock の中で記録を読み直し、そこへ当てるので、検査の間に別の `verdict run` が書いた他の AC の `result`・`baseline` は消えない。検査集合（`checksSha256`）が読んだ時と変わっていれば、今までどおり書かずに拒否する（2026-11-07 変更）。

記録しない run（2026-11-07 追加）: 1・2 は `verdict run` と同じ引数・同じ形の報告（`items`・`failed`・終了コード）で検査を回すが、審判の記録（`work/verdict/<S>.json`）は書かない。検査のログ（`work/evidence/verdict/`）は書き、根拠は drive の出来事（`verdict`・`regression`）とログに残る。stale・drift の終了 2 は検査の前に返る。drive の中だけで使い、CLI の `verdict run --cwd` は今までどおり `cwd` 付きの `result` を記録する。

drive は task を同時に起こしても、記録を書く `verdict run`（3・4）は 1 本ずつ呼ぶ。1・2 は記録を書かないので、他の task の merge から done の間（reviewer の間を含む）も待たずに進む（2026-11-07 変更）。

reviewer は本線の順番待ちの外で走る（2026-11-07 変更）。受領証は審判の記録全体ではなく task の分の digest を結ぶ（上の「受領証が結ぶ審判」）ので、先の task の reviewer の間に後の task が merge と 3 を進めても、先の task の受領証は失効しない。drive は merge から done を 2 回の順番待ちに分ける: 1 回目は merge → 3 → 記録の commit → review-context、外で reviewer（本線をその時の HEAD で切った review worktree の中）、2 回目は seal → done → 片付け。reviewer の間に本線の HEAD が進んだ時は、2 回目の始めにその task の AC を本線で記録しない run で回し直し、終了 0 でなければ `post-merge-verdict` で止まる（記録を書かないので受領証の digest は変わらない）。同じ AC を `done_when` に書いた task 同士は並行にしない（後の task の 3 が共有の AC の `result` を書き、先の task の digest を変えるため）。done 済みの task と AC を共有する task も、他の task と並行にしない（他の task の 3 が done 済みの task の AC を回し直して記録し、共有の AC の `result` が変わるため）。reviewer が本線を直接変えていないことは、1 回目の順番待ちの最後と 2 回目の始めの本線の `work/` の外の状態で比べ、review worktree の HEAD が動いていないことも確かめる（`reviewer-modified`）。

drive は前提として `verdict status --session S` が承認済みで stale でないことを確かめ、審判の JSON・承認済みの要件・テスト仕様・検査ファイルを implementer が変えていないこと（凍結ファイルの検査）を merge の前に確かめる。

loop も、`harness.config.json` に `loop.checks` が無く審判のある session では、checks が `verdict run --session S` の 1 本になる（記録の `checksSource: verdict`。[改善ループ](IMPROVEMENT_LOOP.md)）。

## `benchmark run` — 正解 SQL と対象 SQL の結果集合の比較

```text
node tools/harness.mjs benchmark run --spec docs/product/requirements/売上-ベンチマーク.md [--section ベンチマーク] --profile DEV --warehouse <id> [--min-pass 0.8] [--out work/evidence/benchmark/売上.json]
node tools/harness.mjs benchmark run --spec docs/product/requirements/売上-ベンチマーク.md --fixture tests/fixtures/benchmark/売上
```

- 新しい依頼はベンチマーク文書 `docs/product/requirements/<機能名>-ベンチマーク.md`（`intake create` が作り、依頼の承認で要件定義と一緒に固定される）を `--spec` で指定する。既存の案件のテスト仕様の `## ベンチマーク` 節も、同じく `--spec docs/product/tests/<機能名>-テスト仕様.md`（形 2）で読める。
- 文書の `## ベンチマーク`（`--section` で別名）の最初の表を読む。列はこの順: `ID | 問い | 正解の出し方 | 対象の出し方 | 言い換え`。6 列目以降（ベンチマーク文書の `期待する結果` など）は読み飛ばし、比較に使わない（列の説明は[テスト仕様書の使い方](TEST_SPECIFICATION.md)）。
- `出し方` は `SELECT` / `WITH` で始まる SQL（先頭のコメントは読み飛ばす）か、案件内の `.sql` ファイルの path。案件の外・それ以外の書き方は終了 2。`対象の出し方` が空か「手動」の行は `manual` として分母から除く（`正解の出し方` だけが空なら終了 2）。自動の問いが 0 件なら終了 2。
- 比較の規則: 行は多重集合（順不問）、列は位置で対応し列数が違えば fail、数値（数値に読める文字列を含む）は有効 4 桁に丸めて比べ、文字列は前後の空白を除き、null は null とだけ等しい。差分は正解にしか無い行・対象にしか無い行を先頭 5 行ずつ記録する。
- warehouse: `--profile` 必須（自動選択しない）。Statement Execution API（`databricks api post /api/2.0/sql/statements` → `api get …/{statement_id}` の polling、全体で 10 分まで）で正解と対象を実行する。子プロセスの環境から資格情報の環境変数を除く。statement が `FAILED` / `CANCELED` / `CLOSED` で終わればその問いの fail、CLI の失敗・JSON でない応答・時間切れは終了 2。
- `--fixture DIR`: API を呼ばず `DIR/<ID>.expected.csv` と `DIR/<ID>.actual.csv` を比べる（接続の無い環境での試験と、人が手で取った結果の比較用）。CSV は `"` の引用・引用内の改行・CRLF・BOM を扱い、引用の無い空セルは null、`""` は空文字列。CSV が無い・壊れているのは入力の誤りで終了 2（問いの fail にしない）。
- 終了コード: 合格率（pass ÷ 自動の件数）が `--min-pass`（既定 0.8）以上で 0、未満で 1、引数・解析・接続の失敗で 2。結果 JSON は `--out` か `work/evidence/benchmark/<仕様名>-<時刻>.json`（問いごとの pass / fail / manual、行数、差分、`certifiesAcceptance: false`）。
- 発行する SQL は SELECT だけ。ハーネス CLI として起動されるので hook の判定対象外。

## `expect run` — Lakeflow expectations の件数

```text
node tools/harness.mjs expect run --pipeline <名前または ID> --profile DEV --warehouse <id> [--max-failed 0] [--out work/evidence/expectations/売上.json]
```

- `--pipeline` が UUID なら ID、それ以外は `databricks pipelines list-pipelines -o json` の `name` の完全一致で 1 件だけを引く（0 件・複数は終了 2）。
- `event_log('<id>')` の `flow_progress` を SQL warehouse で読み、最新の update の `details:flow_progress.data_quality.expectations[]` を集計する。同じ `dataset` × `name` が同じ update に複数回出たら最新の 1 件だけを採る。
- `failed_records` の合計が `--max-failed`（既定 0）以下で 0、超えれば 1。update が無い・expectations が読めない・接続の失敗は 2。
- 読むだけで pipeline の更新（`start-update`・`bundle run`）は起こさない。結果 JSON は `--out` か `work/evidence/expectations/<名前>-<時刻>.json`。

## 審判に登録する例

```text
node tools/harness.mjs verdict init --session S-003
# 検査ファイル（tests/ac-01.spec.ts）は check add の前に、失敗する形で置く
node tools/harness.mjs verdict check add --session S-003 --ac AC-01 --kind test -- npm test -- tests/ac-01.spec.ts
node tools/harness.mjs verdict check add --session S-003 --ac AC-02 --kind benchmark -- node tools/harness.mjs benchmark run --spec docs/product/requirements/売上-ベンチマーク.md --profile DEV --warehouse <id> --min-pass 0.8
# 比べる問いの無い機能（ベンチマークが全部「手動」）は benchmark の検査を登録しない（終了 2 になる）
node tools/harness.mjs verdict check add --session S-003 --ac AC-03 --kind manual --note "人が画面で確かめる"
node tools/harness.mjs verdict run --session S-003 --expect-fail
# 承認は人が board の判断の頁で答える（board が approval create --via board を打つ）。会話で受ける時だけ次の 2 行
node tools/harness.mjs approval page --session S-003 --gate verdict-contract --write
node tools/harness.mjs approval create --session S-003 --gate verdict-contract --via chat --quote "この検査の一覧で承認します。" --check ac-AC-01=ok --check ac-AC-02=ok --check ac-AC-03=ok
```

## 未確認の事項（canary で確認する）

- Statement Execution API の応答の形（`status.state`、`manifest.schema.columns`、`result.data_array`、複数 chunk の `next_chunk_index`）。公式文書で未確認のまま実装している。
- event log の列名（`timestamp` / `origin.update_id` / `details`）と expectations の置き場（`details:flow_progress.data_quality.expectations[]`）。結果 JSON の `note` にも同じ注意を書く。
- `databricks pipelines list-pipelines -o json` の形（配列か `statuses` か）。
- 実際の Claude Code / Copilot で hook が凍結を止めること。固定 fixture の試験（`tests/edit-records.test.mjs`・`tests/hooks.test.mjs`）の成功を実 provider の受入と呼ばない。

## 限界

審判は検査の終了コードを集めるだけで、検査の十分さ・手順や期待値の妥当性・業務としての受入は判断しない。承認（人）と独立レビュー（別 context）で確かめる。ハッシュは変更の検出で、本人認証ではない。

## 関係する文書

- [タスクと現在地の運用](TASK_VISIBILITY.md)（task の done）、[テスト仕様書の使い方](TEST_SPECIFICATION.md)（`## ベンチマーク` の表）、[コマンド一覧](CLI_REFERENCE.md)
