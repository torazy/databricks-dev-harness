# Databricks Development Harness

自然言語の要求から、Databricksのデータ処理、Genie、分析画面、業務アプリ、API、Notebook/SQL、ML/Serving、RAG/MCPを、GitHub CopilotまたはClaude Codeで再現可能に開発するためのハーネスです。対象別の質問・設計・公式技能・検証へつなぎます。

**このリポジトリはハーネスの配布版（0.23.0）です。** 案件（作りたい製品）を作る元であり、作った案件を更新する元でもあります。**ハーネスのフォルダーでは開発しません。** 案件はハーネスとは別のフォルダーに作り、そのフォルダーで開発します。

## まず使う

手順は3段です。① ハーネスを取得する（PCごとに1回）→ ② 案件を作る（案件ごとに1回）→ ③ ハーネスを更新して各案件に適用する（新しい版が出た時）。

前提: Node.js 22以上、Git、Claude CodeかGitHub Copilot（どちらか一方でよい）。エディターは固定しません。

### 置き換える値

コマンドの中の `<…>` は、次の表の値です。

| 名前 | 何か | 例 |
|---|---|---|
| `<配布用のリポジトリの URL>` | このハーネスの配布用のリポジトリの URL。配布の案内で受け取ったものを使う | 配布の案内にある URL（`https://` で始まり `.git` で終わる） |
| `<ハーネスを置くフォルダー>` | このハーネスを取得して置く場所。案件ごとに作らず、1つでよい | `D:/tools/databricks-dev-harness`（Windows）、`$HOME/tools/databricks-dev-harness`（macOS・Linux） |
| `<案件を作るフォルダー>` | 新しい案件を作る場所。**まだ無いフォルダー**を指定する（空のフォルダーでも止まる）。親のフォルダーが無ければ作ります（例の `projects` が無くてもよい）。ハーネスのフォルダーの中は指定できない | `D:/projects/sales-operations`（Windows）、`$HOME/projects/sales-operations`（macOS・Linux） |
| `<案件名>` | 案件の名前。英小文字・数字・ハイフン。省くと `<案件を作るフォルダー>` の最後のフォルダー名になる | `sales-operations` |
| `<案件のフォルダー>` | ②で作った案件の場所（②の `<案件を作るフォルダー>` と同じ） | `D:/projects/sales-operations` |
| `<計画のファイル名>` | ③の `plan` が作る計画のファイル名。`plan` の出力の `plan` の欄に `.harness/updates/<計画のファイル名>.json` の形で出る | `update-20261109-031522-123-1a2b3c4d` |

`<…>` は置き換えてから貼ってください（そのまま貼ると PowerShell・bash でエラーになります）。

### ① ハーネスを取得する

```text
git clone <配布用のリポジトリの URL> <ハーネスを置くフォルダー>
```

ZIPをダウンロードして展開してもかまいませんが、③で `git pull` だけで最新にできるので clone をすすめます。取得したフォルダーは案件を作る元・更新する元として使い、その中では開発しません（setupもしません）。

### ② 案件を作る

```text
node <ハーネスを置くフォルダー>/tools/new-project.mjs --target <案件を作るフォルダー> --name <案件名>
```

この1行で、案件のファイルを作り、案件のフォルダーでsetup（同梱のSkillsを使い、外部には接続しない）を行い、案件のフォルダーで `npm ci` を行います（案件のルートのlockfileに従う導入。アプリの依存は後の開発の工程で入れます）。`--name` を省くとフォルダー名が案件名になります（英小文字・数字・ハイフンに合わない時は、`--name` を渡すよう案内して止まります）。`<案件を作るフォルダー>` が既にある時（空でも）は何も書かずに止まります。途中で失敗した時は、済んだ段・止まった段・次に打つコマンドを日本語で表示します。

例: ハーネスを `D:/tools/databricks-dev-harness` に取得し、`D:/projects/sales-operations` に案件 `sales-operations` を作る時は、`node D:/tools/databricks-dev-harness/tools/new-project.mjs --target D:/projects/sales-operations` と打ちます（フォルダー名が案件名になるので `--name` は省けます）。

作った後は、`<案件のフォルダー>` を Claude Code か GitHub Copilot で開き、普段の日本語で依頼します。利用するCLI・IDE等で、案件のinstructions・Skills・Hooksが読み込まれることを確認してください。Databricksへの接続は、必要になった時に案件のフォルダーで `node tools/harness.mjs setup --project-name <案件名> --profile <プロファイル名> --host <ワークスペースのURL>` を打ちます（`<プロファイル名>` は Databricks CLI の接続の名前、`<ワークスペースのURL>` は `https://` で始まるワークスペースの接続先。値の取り方は[具体例付きセットアップガイド](docs/harness/operations/SETUP_WALKTHROUGH.md)）。

依頼の例:

> 売上訂正を登録でき、部門別の推移を分析できるアプリを作って。まず要件と画面モックを作成し、私が承認したら実装まで進めて。

工程と確認の量は修正の大きさ（小・中・大）で変わります。列幅や文言のような小さな修正は、その場で直して画面で確認するだけで終わり、新機能やデータ・権限・配備に関わる大きな変更だけが要件・設計・承認・独立検証の工程を通ります。

### ③ ハーネスを更新して各案件に適用する

ハーネスの新しい版が出たら、2段で更新します。案件は作り直しません。

1. `<ハーネスを置くフォルダー>` で `git pull` を打ち、取得したハーネスを最新にします（ZIPで取得した時は、新しいZIPを別の新しいフォルダーへ展開し、以下の `<ハーネスを置くフォルダー>` をそのフォルダーに読み替えます）。この段だけでは案件は変わりません。
2. 各案件の `<案件のフォルダー>` で、計画を作ってから適用します。

```text
node tools/update-harness.mjs plan --source <ハーネスを置くフォルダー>
node tools/update-harness.mjs apply --plan .harness/updates/<計画のファイル名>.json --yes
```

1行目は計画を作るだけで、案件のファイルを変えません。出力の `plan` の欄に計画のファイルの場所が、`conflicts` に競合が出ます。内容を確かめてから2行目で適用します。案件のコード・設計・記録・秘密情報は変えず、競合があれば止まります。普段は、案件の Claude Code か GitHub Copilot に「この案件のハーネスを、`<ハーネスを置くフォルダー>` から更新して。」と頼めば、エージェントがこの2行を打ちます。

例外: 0.15.0以前の案件を上げる時は、案件の中の実行器ではなく、取得したハーネスの実行器を使い、`--target` で案件を指します（案件の中の古い実行器は新しい版の管理ファイルを理解できず、計画の段階で止まるため）。

```text
node <ハーネスを置くフォルダー>/tools/update-harness.mjs plan --source <ハーネスを置くフォルダー> --target <案件のフォルダー>
node <ハーネスを置くフォルダー>/tools/update-harness.mjs apply --plan .harness/updates/<計画のファイル名>.json --yes --target <案件のフォルダー>
```

詳しくは[安全な更新手順の「エージェントが実行するコマンド」](docs/harness/operations/SAFE_LOCAL_UPDATE.md#エージェントが実行するコマンド)を見てください。0.9.0より前の案件は、手順が違うので先に[安全な更新手順](docs/harness/operations/SAFE_LOCAL_UPDATE.md)を読んでください。

### もっと詳しく

案件の作成の中身と途中で止まった時の再開は[新規案件の作成](docs/harness/operations/NEW_PROJECT.md)、日常利用は [docs/USAGE.md](docs/USAGE.md) を参照してください。初回は [具体例付きセットアップガイド](docs/harness/operations/SETUP_WALKTHROUGH.md) へ。コマンドの書き方は[コマンド詳細](docs/harness/operations/CLI_REFERENCE.md)にあります。

仕組みを詳しく知る方は、別ページの [ハーネスの構造と開発運用](docs/site/developer.html) へ。

この版の変更点・互換性・移行の注意は [0.23.0リリース案内](docs/harness/releases/0.23.0.md) を、各版の変更点は [docs/harness/releases/](docs/harness/releases/) を参照してください。確かめた範囲と残る導入条件は[検証状況](docs/harness/operations/VALIDATION_STATUS.md)にあります。

## 確かめる

取得したハーネスが配布版のままかは、`<ハーネスを置くフォルダー>` で次を打って確かめます。

```text
node tools/harness-publication.mjs check
```

`"status": "stamp-valid"` と版が出れば、管理するファイルが版の記録（`harness/base-release.json`）と一致しています。一致しない時は、違うファイルを表示して止まります。その時は、取得し直してください。

## 基本コマンド

どれも**案件のフォルダーで**打ちます（ハーネスのフォルダーでは打ちません）。`<案件名>` は上の表のとおり、`<プロファイル名>` は Databricks CLI の接続の名前（例 `harness-dev`）、`<ワークスペースのURL>` は `https://` で始まるワークスペースの接続先です。`<…>` は置き換えてから貼ってください。

```text
npm run setup -- --project-name <案件名> --profile <プロファイル名> --host <ワークスペースのURL>
npm run harness:doctor
npm run harness:context
npm run harness:check
databricks bundle validate --strict -t dev --profile <プロファイル名>
```

`harness:doctor` は手元の道具の確認（読み取り専用）、`harness:check` は案件の構造の検査です。
