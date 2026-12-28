# 公式スキルの確認事項を、人が判断できる形へ翻訳する

## 目的

公式スキルの `Ask the user` を、技術設問をそのまま利用者へ渡す指示として扱わない。agentは技術調査・方式選定の提案・設定値の取得・記録を担当し、人は業務結果、費用、利用する資源と権限の判断をする。公式の比較・最終判断・manifestのMUST/NEVERを免除する規則ではない。vendorの原本は変更しない。

## 判断の順序

1. 今回は調査、配置相談、構築、接続、配備のどれかを確認する。構築前のgateを、読取調査の終了条件へ前倒ししない。
2. 既存要件・ENV・人の決定記録から、同じ目的・対象・環境・利用範囲の回答を探す。既存の明示回答がその設問に答えている場合は出典と範囲を記録し、同じ質問を繰り返さない。推定、技術方式の推奨、CLI認証成功は利用許可ではない。
3. agentが候補を調べ、推奨と代替、業務での違い、費用・権限・データへの影響を日本語で説明する。資料がなければ未確認とする。
4. 公式が人の選択を必須にする場合は、比較を提示して最終判断を求める。ただし技術用語だけの選択、resource IDの手入力、hash転記、コマンド代行を要求しない。判断の意味と推奨をチャットにも示し、設計に保存する。既存判断の適用範囲外なら新たな判断が必要。
5. agentが回答からCLI引数や接続設定を導出し、実行前に対象・権限・候補と既存gateを照合する。未知の環境を唯一の候補や `dev` という名前だけで選ばない。

## Apps / Lakebaseの具体例

| 依頼・段階 | agentがすること | 人に必要な判断／求めない作業 |
|---|---|---|
| 「商品の登録と一覧。今は候補を調べるだけ」 | Apps + Lakebase CRUDを候補として説明。未決の資源は後続に残す | 候補調査をDB作成承認待ちで止めない。APIやstorage方式を必須回答にしない |
| 「登録内容を保存し翌日も参照する」 | 永続保存の業務要件は既に回答済みと記録し、Lakebaseを提案 | これだけで新規DB作成の許可としない。対象資源・費用が未決ならその判断だけ確認 |
| 純粋なCRUDでUCの読取がないと確認済み | 公式Apps skillの明記どおりAnalytics対synced tablesの比較gateは適用外と記録 | 用途と無関係な二択を要求しない。永続化・資源利用のgateは別途維持 |
| 既存UCの商品マスタも参照する | 最新性、応答時間、追加複製と費用の違いを比較し推奨する | 公式の比較・最終選択は維持。例: 「元データを都度参照（推奨）／高速参照用に複製」。`--features`選択を人へ渡さない |
| 既存Lakebase project/branch/databaseを再利用する | 許可された読取で用途・環境付き候補を提示。確認済みENV設定があるなら照合 | 既存の明示選択は再利用可。未決なら対象を選んでもらう。CLIやIDの調査・転記はagentが担当 |
| 新規資源・外部公開・権限拡張・予算増加 | 新たな影響を説明して停止 | 人の判断が必要。回答を推測して埋めない。認証は本人が行う |

`vendor/databricks-skills/databricks-apps/SKILL.md` の State Storage Guidance と Data Access Decision Gate（pinはtoolchain lock参照）を読み、適用条件を確認する。grepの抜粋だけで「すべて必須質問」と結論しない。別の公式skillにも同じ責務の区別を適用するが、個々のMUSTの適用条件は本文で確認する。

利用者のglobal（`~/.claude/skills/` や plugin）に同じ名前の公式skillがある時は、Claude Codeではそちらが読まれる（globalが案件の同梱より優先される。Claude Codeの文書による。手元の実機では確かめていない）。どちらが読まれても、この文書の翻訳の規則と次の節の上書きの規則を当てる。公式skillのうちexperimental（上流の `experimental/` にあるもの）は既定で使わない。

## 公式skillの誤りへの上書き（規則）

確かめた公式skillの誤りは、どの写しが読まれても効くようにここへ規則として書く。写しは、ハーネスに同梱した物、Databricks CLIが利用者のglobalに入れた公式skill、pluginのどれでもよい。同梱の物には同じ趣旨の訂正を書き込んであるが、globalやpluginの写しには届かないので、この規則を正とする。

### Lakebaseの既存Appsの `database` resourceを保つ

- 新規のAppsは、Lakebase Autoscalingの `postgres` resourceを使う。
- 既存のAppsが `database` resourceを使っている時は、その型・接続・roleを保つ。移行という理由だけで `postgres` へ変えない。型を変えると別のPostgres roleになり、既存データに届かなくなる。既存のresourceを消して足し直すこともしない。
- 既存のDatabase instance APIの自動化を、一律に廃止扱いしない。公式の例が別のCLIのグループ（`databricks postgres`）を使っていることは、書き換える理由にならない。
- まず現状を読み取り、新規か既存かと目的を分けてから進める。

| 項目 | 内容 |
|---|---|
| 根拠 | [Databricks Appsの既存Lakebase resourceの注意](https://docs.databricks.com/aws/en/dev-tools/databricks-apps/lakebase#notes) |
| 確かめた日 | 2026-12-05 |
| 確かめた公式の版 | 公式skill v0.2.61 の `databricks-lakebase`。公式はまだ直しておらず、既存Appsの `database` resourceを保つ注意が無い |
| 元のissue | 公式に報告なし |
| 再検査 | 公式skillの版が上がるたびに `node tools/harness.mjs official-skills recheck` を回す。誤りの目印が無くなっていれば（公式が直していれば）、この上書きを外す |

### 配備の確認を飛ばす旗を AI が付けない

- 公式skillの配備の例（`bundle deploy --auto-approve`・`bundle deploy --force`）と「For dev targets you can deploy without user consent」は、旗の無い dev への配備だけに当てる。
- `--auto-approve`・`--force`・`--force-lock` を付けた配備（`bundle deploy`・`apps deploy`・`pipelines deploy`）は、dev でも AI が実行しない（hook が止める）。資源の削除・作り直し、`grants` に無い相手・権限の取り消し、別の枝・ほかの人の配備の上書きを、人が読まないまま進めるため。
- 手順は `release-work` の手順 6: 配備の前に `databricks bundle plan` を見て、消える・作り直される・取り消される物があれば人に見せる。進める時は、人が対話できる端末で旗の無い行を打って CLI の確認に答える。`--force`・`--force-lock` が飛ばすのは問いではなく検査で、旗の無い行は誤りで終わる。その時は原因を直す（枝を合わせる・workspace 側で書き換えられた物を人に見せる・進行中の配備が終わるのを待つ）。旗を付けて進めるかは人が決めて自分で行う。
- 同梱の公式skillの原文には、この訂正を書き込んでいない（原文は変えない）。食い違う時はこの規則が勝つ。

| 項目 | 内容 |
|---|---|
| 根拠 | Databricks CLI v1.33.0 のリリースノート（`grants` を書いた資源の配備が、設定に無い相手・権限を取り消す。承認か `--auto-approve` が要る）と原文 `bundle/phases/deploy.go`・`cmd/bundle/deploy.go`・`cmd/apps/deploy_bundle.go`・`cmd/pipelines/deploy.go`。CLI は、対話できない端末で承認が要る時に、AI へ向けて「利用者が明示して承認していなければ旗を付けてやり直さない」と注記する（`libs/agent/agent_notice.go`） |
| 確かめた日 | 2026-12-25（原文を読んだ。実機では確かめていない） |
| 確かめた公式の版 | 同梱の `vendor/databricks-skills/databricks-dabs/references/deploy-and-run.md` の「Deployment」の節 |
| 元のissue | 公式に報告なし |
| 再検査 | 公式skillの版が上がるたびに、配備の例から旗が消えたか・旗つきは人の承認と書かれたかを読む。CLI の旗が増えた・変わった時は hook の判定（`tools/lib/command-policy.mjs` の `DEPLOY_SKIP_FLAG`）も直す |

## 検証

受入時は、上表の調査だけ・純CRUD・UC読取・既存許可・権限未決を別ケースにする。実modelの回答で、技術方式だけの丸投げと意味ある資源利用の判断を区別してレビューする。「質問がゼロ」や決まった禁止語がないだけでは合格しない。未確認の情報・利用権限を埋めた回答も不合格。
