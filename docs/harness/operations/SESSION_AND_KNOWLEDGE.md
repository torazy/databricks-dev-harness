# 作業記録と知見

## なぜリポジトリのファイルを記憶にするのか

providerの会話は終わり、contextは要約され、別のモデルが後を継ぐことがある。会話の履歴だけを記憶にはできない。一方で、会話を全部保存すると、雑音が多く、機密を含み、矛盾した知識の山になる。

そのため、ハーネスは短い状態の変化だけを残し、推論の過程や会話の生ログは残さない。

## 3つの記録の場所

| 場所 | 使う時 | 中身 |
|---|---|---|
| `work/sessions/<日時>-<名前>.md`（作業記録） | 中・大の変更、まとまった調査、引継ぎが必要な作業 | 目的、確認済みの状態、次の作業、停止理由と人の判断、時系列の記録 |
| `work/log/<年-月>.md`（作業ログ） | 作業記録の無い小さな変更（3件以下） | 日時・変えたこと・主なファイルの1行。終了時にhookが、最後の回答の最初の一文を添えて自動で追記する（読めない・秘密情報らしい時は固定の文）。説明を足したい時だけ `log` コマンドを使う。3件を超える変更は、開いている作業記録があればその作業記録へ `session checkpoint` で残し（作業ログでは済まない）、作業記録が無ければ `log` で残す |
| `work/tasks/`（task） | 中・大の変更で、成果の単位ごとに進みを管理する時 | 状態・完了条件・依存・証拠（[TASK_VISIBILITY](TASK_VISIBILITY.md)） |

## 作業記録の形式

新しい作業記録は日本語の見出しで作られ、次だけを持つ。

- 目的
- 確認済みの状態（最新の記録で上書き）
- 次の作業（最新の記録で上書き）
- 停止理由と人の判断
- `## 記録 <日時>`: 要約・判断・証拠・次・停止理由・task を1行ずつ。区切りごとに追記する。

```text
node tools/harness.mjs session start --title "..." --intent build --objective "..."
node tools/harness.mjs session checkpoint --id 作業記録ID --summary "変えたことと確かめた結果" --next "残りの作業" [--decision "..."] [--evidence パス] [--blocker "..."|none] [--task ID]
node tools/harness.mjs session close --id 作業記録ID --outcome completed|blocked|superseded --summary "..."
```

状態は `active`・`completed`・`blocked`・`superseded` のいずれか。会話の終わりは作業記録の完了を意味しない。記録上の `active` や task の `running` は保存された状態であり、実行中の処理を確かめたものではない。

旧形式（英語の見出し、`## Checkpoint` と `summary:` などの項目名）の作業記録もそのまま読める。旧形式の記録に追記する時は旧形式のまま書く。

## 流れ

```text
session start → 調べる → 状態が変わったら checkpoint
             → 要約・引継ぎ・終了の前に checkpoint
             → 完了の条件を満たしたら close
             → または、足りない権限・判断を書いて blocked
```

hookは進行中の作業記録の一覧を渡すが、発言の生テキストは保存しない。意図・証拠・捨てた仮説を区別できるのはエージェントなので、内容の記録はエージェントが書く。

## 知見への昇格

作業記録の内容は、再利用でき、出典か再現できる証拠がある時だけ知見に移す。

| 置き場所 | 使う時 | 使わない時 |
|---|---|---|
| `docs/product/knowledge/` | 業務の定義、データの出所の振る舞い、運用上の事実 | 今のTODO、一般的なハーネスの規則 |
| `docs/product/decisions/` | 製品に影響する判断 | 採らなかった案だけの記録 |
| `docs/harness/knowledge/` | プロジェクトをまたぐエージェント・道具の事実と型 | 1つの製品の業務規則 |
| `docs/development/decisions/`（ハーネスの開発元だけ。案件には配らない） | ハーネス全体の方針と構成 | 一時的な道具の失敗 |

```text
node tools/harness.mjs knowledge add --scope product --title "..." --body "..." --source パスまたはURL --applies-to "範囲" --confidence high|medium|low [--verified-at YYYY-MM-DD] [--review-after YYYY-MM-DD]
```

ファイル名は題から付けた `<題>.md`（例: `営業日境界.md`）で、日時を付けない。同じ名前があれば `-2`、`-3` … を付ける。知見には、出典・確からしさ・適用範囲と例外・見直し日を付ける。`recorded_at` は登録した時刻、`verified_at` は出典を実際に確かめた日（確かめていなければ `unverified`）。古くなり得る知見を使う前に、見直し日と出典を確かめる。`review_after` を過ぎた現行の知見は、`node tools/harness.mjs freshness` と `harness:doctor` が知らせるので、使う前に確かめ直す。矛盾する2つの現行の知見を残さず、`--supersedes` で置き換える。

## 秘密と機密

トークン・資格情報・顧客のデータ行・本番の生の出力・機密の発言本文を、作業記録・作業ログ・証拠・画面の画像・ベンチマーク・知見に残さない。リソースのIDは、リポジトリの分類方針が許す場合だけ書き、そうでなければ分かる別名を書く。

## 再開

contextを失った時やproviderが変わった時:

1. `node tools/harness.mjs context` を実行する。
2. 依頼に合う進行中の作業記録を読む。
3. 記録されたブランチ・ファイル・テスト・外部の状態を確かめる。
4. 「次の作業」から再開する。確かめていない「完了」を信じない。
5. 新しいproviderと、見つけたずれを記録に追記する。
