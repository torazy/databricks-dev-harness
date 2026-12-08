# 版付き確認対象と工程レビュー（任意の道具）

要求・設計・機能集合・リリース所属・関係・適用方針のhashを固定し、工程レビューが今の対象に対して有効か確認する道具です。

0.9.0から、これは**編集の前提条件ではありません**（編集の前の届け出は0.9.0で廃止しました）。大きな変更（新機能・データモデル・権限・API契約など）で、要件・設計の独立レビューを版と結び付けて残したい時に使います。小・中の変更では使いません。`current` は記録の整合性と鮮度が確認できた意味であり、人の承認、レビューの意味的正しさ、実行権限、完成の認定ではありません。製品完了receiptは置換しません。

この文書の工程レビュー（要件・設計の版を固定したレビューの記録）と、案件の工程の現在地（要件定義・設計・実装・試験・リリースのどこにいて何をしているか）は別物です。現在地は人の承認の受領証・依頼の記録・task・審判・配備の記録から道具が導き、`node tools/harness.mjs phase`（`--json` も。読み取りだけ）と会話の開始時の文・依頼ごとの抜き書きに出ます。工程レビューの記録は現在地の根拠に使いません。要件の承認（`product-intent` の受領証）がまだのまとまり（その作業記録が閉じていないもの。進行中・承認待ちの両方。受領証の取り消しを含む）がある間、編集ツールで `docs/`・`work/` の外の製品のファイルを書こうとすると、対話では確認が出て人が通すかを決め、無人の実行では止まります（drive が起こす子は、drive が起動の前にその作業記録の要件の承認を確かめているので止めません）。届け出は要りません。取りやめた依頼は、人が決めて `node tools/harness.mjs session close --id <作業記録> --outcome superseded --summary "取りやめ"` で作業記録を閉じると確認から外れます（要件の関門が保留のままでも閉じられます）。そのまとまりが無い時（画面の試作の承認待ちだけの時を含む。試作は製品のコードに書いてから承認を受けるため）、`docs/`・`work/` への書き込み、依頼の記録の無い案件では止めません。

## 何を分けるか

| 正本 | 内容 | 変更時の扱い |
|---|---|---|
| `work/project.json` と設計本文 | 編集中の仕様。形式は [PROJECT_INDEX.md](PROJECT_INDEX.md) | 保存済みhashと異なればstale |
| `work/project-state/snapshots/<hash>.json` | 確認対象のhash・定義集合・関係・リリース・作成者・親版 | 同名の上書きを行わない |
| `work/project-state/current.json` | 現在のsnapshotへの参照 | 排他lockとexpected revision照合後にatomic rename |
| `work/project-state/reviews/<hash>.json` | 版に紐づく工程review結果・根拠のhash | 失敗結果も履歴として残す |
| `work/project-state/stages/<stage>.json` | 工程ごとの最新reviewへの参照 | 古いpassを選んで新しいfailを隠さない |

本文そのものや実データのコピーは保存しません。過去の本文を読む/復元するためにはGitなどの原資料の版管理も必要です。この機能でDBやAPIの副作用を巻き戻すことはできません。

タスクの進捗本文・通常状態遷移・証拠だけの変更は、設計のreviewを失効させません。タスクの追加・取消・終了条件・依存・統合先、索引内のtask対応・リリース所属・関係の変更は計画の変更として固定します。実装前には `plans` roleのPLAN定義と最新設計レビューが必要です。旧taskの完了証拠を工程レビューで代用しません。

## agentが行う操作

初回は、案件索引・設計文書・導入済みハーネスの方針資材があることを確認し、次を実行します。案件固有の追加方針を指定する場合だけ `--policy PATH` を付けます。

```text
node tools/harness.mjs project snapshot --actor author-1 --context author-context-1 --expected-current none
node tools/harness.mjs project baseline
```

`actor/context` は実際の作成担当と実行文脈を記録します。名前を変えて自己レビューを独立レビューに見せかけてはいけません。ここでは文字列の一致/不一致を検査するだけで、本人やプロセスを認証する機能はまだありません。返り値にも `identityAuthenticated:false` を出します。

`--policy` は追加文書の指定です（省略時はAGENTS.md）。それとは別に、固定ルール `installed-harness-v1` が判定コード・設定・手順・canonical skillとそのproviderコピー等を取得します。呼出者が一枚の方針を選んでこの集合を省くことはできません。追加・削除・raw-byte変更を検出し、変更後は以前のレビューを使えません。固定する集合は、必須の `AGENTS.md`・`harness.config.json`・`tools/agent-hook.mjs`・`tools/harness.mjs`、あれば `CLAUDE.md`・`package.json`・`package-lock.json`・`harness/router.json`・`harness/workloads.json`・`.claude/settings.json`・`.claude/settings.local.json`・`.github/copilot-instructions.md`、フォルダーの `tools/lib`・`harness/skills`・`harness/schemas`・`harness/evals`・`docs/harness/operations`・`docs/product/standards`・`.claude/rules`・`.claude/agents`・`.github/instructions`・`.github/agents`・`.github/hooks` です。量の上限は 1 ファイル 1MiB・合計 16MiB・1,024 ファイル・4,096 項目・深さ 16 で、超えたら一部だけ確かめて成功にはせず止めます。リンク・特殊なファイル・`node_modules`・`vendor`・範囲の外のパスも拒否します（正本は `tools/lib/project-policy.mjs`）。生成コピー以外のローカル独自skill、第三者skill、組織/ユーザー設定、remoteサービスの方針まで認証する機能ではありません。

新snapshotのbasisはschemaVersion 3でpolicyClosure、taskScopes、taskLinks、文書の採用・省略理由を持ちます。旧basis 1/2の履歴は読み取れますが、新しいレビューの根拠には使えません。旧履歴を手編集で昇格させないでください。

再登録は `project baseline` で現在の `snapshot.revision` を読み、`--expected-current <そのhash>` を指定します。他のwriterが先に変更した場合は拒否し、最新内容を読み直します。内容と作成者が同じなら同じ版を返します。索引パスやprojectIdの変更は既存storeで拒否します。

## 別コンテキストで確認する

独立reviewerが元要求と対象設計を読み、IDごとの結果と根拠文書を作成します。結果を自己承認や製品受入の代用にしません。

review入力の形式は次です。snapshotはCLIの返り値をagentが使用します。新しく作った根拠文書はpathだけを指定し、`--capture-evidence`で登録時にCLIがhashを計算します。**利用者にhash計算・コマンド実行・転記を求めません。変更の大小によらずagentの内部処理です。**

```json
{
  "schemaVersion": 1,
  "kind": "project-stage-review",
  "stage": "requirements",
  "snapshot": "確認したsnapshotのSHA-256",
  "producer": {"actor":"author-1","context":"author-context-1"},
  "reviewer": {"actor":"reviewer-1","context":"review-context-2"},
  "results": [
    {"id":"REQ-01","verdict":"pass","reason":"利用者・業務例・範囲・対象外を原要求と照合した"},
    {"id":"AC-01","verdict":"pass","reason":"期待値を第三者が検証可能な形で確認した"}
  ],
  "evidence": [{"path":"work/reviews/requirements.md"}]
}
```

`requirements` は要件文書内の全定義、`design` はsnapshot内の全定義を過不足なく列挙します。結果は `pass / fail / not-run`。理由のない結果、重複、未知ID、根拠なし、同じactor/context、snapshotと作成者が不一致のreviewは拒否します。独立性の実証は実行基盤側に残る課題です。

```text
node tools/harness.mjs project review-record --input work/review-input.json --expected-current SNAPSHOT_HASH --expected-review none --capture-evidence
node tools/harness.mjs project stage-check --stage requirements
node tools/harness.mjs project stage-check --stage design
```

工程の再reviewでは、`--expected-review` にその工程の現在のreview hashを指定します。designが上流要件の不足を返す場合、その返り値のreview hashは上流のものです。更新対象のhashは `work/project-state/stages/design.json` を確認してください。上流と対象工程を取り違えた指定は拒否します。

`--capture-evidence`は値なしのflagです。入力JSONは変更せず、保存する不変reviewには全根拠のhashを収録します。登録入口で取得後、登録・昇格時に再照合します。既にreviewer等が固定した`sha256`があれば必ずその値を保持して渡します。不一致を再計算で上書きせず、根拠とレビューを再確認してください。flagなしの旧hash必須形式も使えます。path-onlyは登録時bytesの固定であり、過去にreviewerが見たbytesや本人性を遡及認証しません。

別の入力でhashが必要なら、`node tools/harness.mjs evidence hashes --path work/reviews/requirements.md` をagentが使います。利用者にhashの計算や転記を頼みません。これはrepo内の限定読取のみで、承認の代わりにはなりません。

失敗したreviewも登録できますが、`stage-check` は `blocked` になり終了コード1を返します。designのレビュー記録がpassでも、requirementsが未確認ならdesignをcurrentにしません。

## 状態と回復

- `needs-review`：snapshotまたは工程reviewがない。資料作成と独立reviewへ戻ります。
- `stale`：設計/索引/方針/証拠/現在版が変更された。候補を修正しsnapshotを更新してから再reviewします。
- `blocked`：資料が読めない/不正、またはreviewでfail/not-run。理由に応じて修復します。
- `current`：現在版と記録上の結果が合う。実行許可ではありません。

snapshotの変更時は新reviewを登録しますが、変更と無関係な確認結果まで読み直す必要はありません。次の診断で、過去の直接確認結果を持ち越せるIDと再確認するIDを分けます。

```text
node tools/harness.mjs project review-reuse --stage design --from-review ORIGINAL_REVIEW_HASH
```

独立reviewerが差分と影響範囲を確認し、新reviewの持越し結果に `"reusedFrom":"ORIGINAL_REVIEW_HASH"` を付けます。新reviewには全現IDと根拠が必要です。持越し可能IDだけを列挙した不完全なreviewは拒否します。原reviewの直接pass、現在の工程headとの連続性、根拠hashを照合し、後のfailを昔のpassで隠す操作は拒否します。保存記録には `previousReview` が残ります。

同じMarkdown内の定義は共有記述の影響を考え全件再確認します。関係の追加・削除・sourceRef変更は新旧関係から影響を辿ります。方針・workload・構成・環境・文書の採用/省略理由の変更は全件再確認、計画scopeの変更はPLANを再確認します。旧basis、根拠の失効、履歴欠落の場合は持ち越さず再reviewします。意味的な依存漏れまで機械が証明するものではなく、DB実装や全E2Eを自動開始する指示でもありません。

旧snapshot・reviewは削除せず、新記録と参照切替で回復します。クラッシュで候補記録だけ残り参照が切り替わらなければ、その記録だけをcurrentと扱いません。残った `writer.lock` は自動削除しません。所有processと進行中作業を確認してから、管理者が個別に回復します。

## 安全性と限界

入力/出力のsymlink・junctionを拒否し、同名不変記録は排他的作成にします。相互協調する単一repoのwriter向けのlockであり、別clone/worktreeの分散lockや、同権限ユーザーによる手動改変防止ではありません。ファイルのhashも本人認証ではありません。

複数回の読取で変更を照合しますが、読取が終わった後のファイル変更を禁止するものではありません。外部作用の直前の再照合・host能力・承認の接続は後続です。power lossに対する完全なfilesystem transactionも保証しません。不完全/不正な記録は成功扱いせず、旧履歴を残して修復します。

保存物はbyte/hashと自己申告の結果です。固定されたローカル判定入力以外の全policy、製品コード・テストの全関連ファイル、実環境能力、人の承認、意味的な要件漏れを網羅した証拠ではありません。このCLIから本実装や配備を直接許可しない理由です。
