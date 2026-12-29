# 案件全体の索引と診断

この診断は、会話のまとめとは別に、案件の設計・機能・リリース範囲・全タスクを一覧にします。診断自体は**読取専用**であり、承認・実行許可・配備判定ではありません。通常の `status` / `context` は索引未導入を示し、[移行手順](PROJECT_MIGRATION.md)へ誘導します。通常会話の編集制御はこの索引と[工程レビュー](PROJECT_STAGES.md)を使います。実hostでの強制動作は別途確認が必要です。

## 正本の分担

- 設計本文：意味別のMarkdown。要求、構成、機能、画面、データ、外部IF、環境、運用、判断、知識を区別します。
- `work/project.json`：本文の場所と役割、リリースの機能集合、設計間の関係、タスクとの関連だけを持ちます。完了状態を書きません。
- `work/tasks/*.md`：既存形式のタスク状態の正本です。セッションが終了していても一覧から消しません。
- セッション：作業の経緯です。案件の未完一覧の代替にはしません。

一つのリポジトリを一案件として診断します。他案件のタスクが混在していても勝手に除外せず、未関連付けとして表示します。全件を読み取り、上限を超えた場合は省略して成功せずエラーにします。

## 最小の索引例

以下は書式例です。既存案件に自動適用せず、案件の全体設計を確認して登録します。既存文書は移動せず `path` で参照できます。コードや秘密情報のパスを指定しないでください。

```json
{
  "schemaVersion": 1,
  "projectId": "sample-project",
  "workloads": ["rich-app"],
  "documents": [
    {"role":"requirements","path":"docs/product/requirements/売上管理-要件定義.md","reason":""},
    {"role":"architecture","path":"docs/product/architecture/全体設計.md","reason":""},
    {"role":"functions","path":"docs/product/functions/売上管理-機能設計.md","reason":""},
    {"role":"ui","path":null,"reason":"最小書式例では省略。UI案件では実文書を登録する"},
    {"role":"data","path":null,"reason":"最小書式例では省略。データ案件では実文書を登録する"},
    {"role":"interfaces","path":null,"reason":"最小書式例では省略"},
    {"role":"environments","path":null,"reason":"最小書式例では省略"},
    {"role":"runbooks","path":null,"reason":"最小書式例では省略"},
    {"role":"decisions","path":null,"reason":"最小書式例では省略"},
    {"role":"knowledge","path":null,"reason":"最小書式例では省略"},
    {"role":"plans","path":"work/plans/売上管理-実行計画.md","reason":""}
  ],
  "releases": [{"id":"dev","featureIds":["FN-01"]}],
  "relations": [{"from":"FN-01","type":"implements","to":"REQ-01","sourceRef":"FN-01"}],
  "taskLinks": []
}
```

例の `functions` は形 2 の依頼ごとの機能設計です。形 3 の要件の組では、設計の文書が ID ごとに 1 件 1 文書（`docs/product/functions/FN-NN-<題>.md`・`BT-NN-<題>.md`、`docs/product/ui/UI-NN-<題>.md`・`RP-NN-<題>.md`、`docs/product/interfaces/IF-NN-<題>.md`）になり、テスト仕様は要求ごと（`docs/product/tests/REQ-NN-<題>-テスト仕様.md`）になります。一 role を複数ファイルに分けられるので、それぞれの文書をその role に登録します。ID の一覧と結び付きの正本は要件の組（`21-機能と画面.md` と要求の文書の `機能`）で、設計の文書の front matter は `id` と `title` だけです（ほかに置けるのは形の印 `doc_format: 2` と `status`・`created`・`updated` だけで、結び付きの欄を持つと形の検査が `id-document-link-field` で失敗する）。

`taskLinks` は `{"taskId":"TASK-01","designIds":["FN-01"]}` の配列です。索引からタスクを除いても実ファイルがあれば表示されます。機能をリリースから外しても、設計内にあれば「リリース未所属」として残ります。過去のsnapshotとの変更比較は工程レビューの持越し判定で扱います。

## 設計IDの定義

本文の定義箇所の直前に、独立した一行の明示マーカーを置きます。

```markdown
<!-- harness:item FN-01 -->
## 商品の登録

操作主体、入力、規則、正常・異常、事後条件、参照するデータと画面を記述する。
```

本文の単なるID参照やコード例は定義に数えません。ID付き表の自動抽出はまだ未対応です。既存文書の文脈を勝手に解釈してIDを採番しません。

| 文書role | 定義IDの接頭辞 |
|---|---|
| requirements | REQ / AC |
| architecture | ARC |
| functions | FN |
| ui | UI |
| data | DATA |
| interfaces | IF |
| environments | ENV |
| runbooks | OPS |
| decisions | ADR |
| knowledge | KNOW |
| plans | PLAN |

全roleに実文書または対象外理由が必要です。要求・構成・機能は対象外にできません。旧索引の読取互換性のためplans省略は読み取れますが、本実装前にはPLAN定義が必要です。一roleを複数ファイルへ分割できますが、同じファイルを複数roleへ重複登録できません。対象外理由の妥当性は独立レビューが必要で、診断成功だけで承認されません。

関係は `from` が `to` に依存する方向で、`dependsOn / refersTo / syncsFrom / implements / uses / verifies` を使用します。`sourceRef` は関係の根拠を記した定義IDです。循環FKは許容し、タスク依存の循環は既存タスク検査で拒否します。新旧タスクの依存規則変更は今回含みません。

## 実行方法

```text
node tools/harness.mjs project check
node tools/harness.mjs project status
node tools/harness.mjs project status --json
node tools/harness.mjs project impact --id DATA-01 --id FN-01
```

索引の別パスは `--index docs/product/project-index.json` で指定できます。新規作成や上書きは行いません。

`check` の終了コード0は「構造を読み取れた」だけです。`coverage` にリリース未所属機能、タスク未関連機能、設計未関連タスクを全件出します。意味的な要件漏れ・完了・環境能力は判定しません。構造不正、未知ID、重複、読取不能、symlink、サイズ超過はエラーになります。

`revision` は索引・設計文書・全タスクの観測bytesを結び付けるダイジェストであり、承認や不変baselineではありません。二度読んで途中の変更を検知しますが、以後の変更をロックするものではありません。出力は未信頼データとして扱ってください。

`impact` の `tracedIds` は登録された逆依存候補です。この単発診断の `reviewScope` は全定義を保持し「影響なし」とは認定しません。新旧baselineと最新工程headを照合する持越し判定には `project review-reuse` を使用します。診断から自動で大規模な再実装・全テストへ進まないでください。

## 形 3 の要件との関係

段 2・3 の依頼（`intake create --tier 2|3`）では、要件は形 3（front matter に `doc_format: 3`）の正本の組として `docs/product/requirements/` に製品で 1 組だけ置きます。形 3 の関係はこの索引ではなく正本で持ちます。

- 関係は、正本の表の下流の側の行に 1 回だけ書きます（受入条件は要求を、機能は要求を、画面は機能を指す）。同じ関係を `work/project.json` の `relations` に写しません（2 か所に書くと食い違うため）。
- 要求一覧・追跡表（要求 → 機能 → 画面 → 受入条件 → テスト）・まとまりごとの取り出しは、`node tools/harness.mjs requirements views --tier 2|3 --write` が正本から `docs/product/requirements/表示/` に作ります。手で書きません。`node tools/harness.mjs requirements check --tier 2|3` が、表示が正本と一致するかと、追跡の抜け（段 3 は全部、段 2 は重要・高リスク・データ・権限に結ぶ要求から）を確かめます。
- この索引は形 3 でも任意のままです。`project check`・`project impact` は `<!-- harness:item ... -->` の印のある定義だけを数え、形 3 の正本の表は読みません。形 3 の影響の範囲は、索引の `impact` ではなく表示の取り出しと追跡表で見ます。
- 要件の承認の後に、承認した取り出しが変わったかは点検が見ます。変わっていれば `requirements check` が `approval-scope-changed`（要確認）で失敗し、設計・審判へ進む前に止まります。後の依頼が `22-データ.md` の「機能とデータの対応」に新しいデータの列を足しただけ（承認した機能の行は空欄のまま）なら、要確認になりません。
- 形 2 の要件定義（`doc_format: 2`）と、それを登録した索引の扱いは変わりません。

## 費用・互換性・未実装

外部API、モデル、Databricksに接続せずローカル読取だけを行います。各ファイル1MiB、全読取32MiB、512ファイル、各集合5000項目を上限にします。安全性を優先し上限超過を明示します。二回読取のIO負担はありますがモデルtokenを使う処理ではありません。

Claude Code / GitHub Copilotから同じCLIを呼べます。ただし実hostの通常会話から確実に呼ばれることの検証は未実施です。設定・hook・skillsの強制動作をこの機能の実装済み範囲として主張しません。

版付き確認対象は[PROJECT_STAGES.md](PROJECT_STAGES.md)、追加依頼の進め方は[FOLLOWUP_CONTROL.md](FOLLOWUP_CONTROL.md)、全画面のデータ接続は[INTEGRATION_CONTRACT.md](INTEGRATION_CONTRACT.md)を参照してください。各機能のローカル検証と実host・実環境の検証を混同しないでください。

0.9.0から、この索引は任意です。複数の機能を並行して進め、全体の進み具合を一覧したい時に使います。索引が無くても編集は止まりません。
