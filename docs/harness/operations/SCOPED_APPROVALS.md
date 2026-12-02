# 案件の承認範囲の記録と引継ぎ

状態: 2026-09-16 承認範囲の引継ぎのローカル台帳・照合範囲を正式採用。実行統合や課金制御まで実装した意味ではない。ハーネス自身をDatabricksへ配備する機能ではない。

## 普段の使い方

ユーザーは案件のチャットで「この開発環境・資源・操作・上限の範囲で進めてよい」と
判断する。エージェントは実際の判断を資料に記録し、具体的なscopeと有効期限を保存する。
資料から推測した内容や単なる「続けて」を、新しい環境・権限・費用の承認に変換しない。

次のsessionや別providerへ引き継ぐとき、エージェントが同じrequestをcheckする。
一致すれば同じscopeについて人に聞き直す必要はない。ただし要件・モックなどの
未解決gate、実行先の権限、実配備の別条件はそのまま残る。
今回のcheckは実行を開始せず、実行adapterや旧loop gateへ自動的に接続もしない。

## 失効時はagentが理由を分類する

scope台帳を通常のローカル編集・資料調査・レビュー登録の必須許可証にしない。これらは既存のtask/工程の規則と、修正の大きさに合った確認で進める。新会話やprovider変更だけを理由に同じ業務判断を聞き直さない。

| 確認結果 | agentの処理 | 人に示すもの |
|---|---|---|
| 同一候補・同一範囲で有効 | 既存記録を再利用し、実行経路の別条件を確認 | 必要なら既存判断を使う旨だけ |
| 記録不足・読み取り失敗 | 正本/設定/パスを調査し復旧。内部CLIやhash計算を代行させない | 復旧不能なら原因と影響。値の転記依頼ではない |
| 候補・環境・資源・権限・費用・期限の変更 | 差分・推奨・復旧方法を整理。旧scopeは書き換えない | 変更内容と必要な判断を日本語で説明し、資料へのリンクを添える |
| 制御方式の更新による失効 | 新旧の制御差分と従来の判断範囲を調査 | 新たな判断が必要な理由。更新依頼を権限拡張とみなさない |

候補変更も許す継続委任は現行v1の機能ではない。導入するなら対象・操作・資源・費用・期限・取消、候補ごとの検証と実行器の照合を別設計する。この未実装機能を、照合値の自動取得や通常のローカル作業の前提にしない。

## requestの例（合成値。実環境の承認には使わない）

```json
{
  "schemaVersion": 1,
  "product": "orders",
  "component": "apps/orders",
  "candidateSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "environment": "dev",
  "workspace": { "host": "https://fixture.invalid", "id": "workspace-1", "profile": "fixture-dev" },
  "principal": "app-1",
  "resources": ["table-1", "app-1"],
  "operations": ["deploy", "read"],
  "permissions": [{ "resource": "table-1", "privilege": "SELECT" }],
  "cost": { "currency": "USD", "maximumMinor": 100, "basis": "total-candidate" }
}
```

USDのminor unitはcent、JPYは円。上限は同じ候補についての合計予算の申告であり、
予算の消費測定・予約や課金側hard limitではない。candidateSha256も呼出し元が明示する
識別値であり、このcheckがbuild/artifact一致を検証したことにはならない。
hostは接続先の記録のみで通信しない。componentも存在/型/パスを調べるだけで実行しない。

## エージェント用コマンド

以下のID・path・日時は説明用。案件rootで実際の人の決定と対象へ置換する。
expires-atは発行時より未来・30日以内のUTC日時でなければ拒否する。

```text
node tools/harness.mjs approval-scope record --id dev-orders-01 --session SESSION_ID --request work/evidence/scope-request.json --actor product-owner --evidence work/evidence/human-scope-decision.md --expires-at 2026-09-11T00:00:00Z
node tools/harness.mjs approval-scope check --id dev-orders-01 --session RESUMED_SESSION_ID --request work/evidence/scope-request.json
node tools/harness.mjs approval-scope revoke --id dev-orders-01 --actor product-owner --evidence work/evidence/human-revocation.md
```

record/revokeが作るファイルは `work/approvals/scopes/` 内だけ。原本の上書きや期限延長は
ない。変更は新しい人の判断と別IDで記録する。旧IDのcheckには撤回が反映される。
原本のJSONを手で編集しない。破損・根拠変更・期限切れは再判断が必要。

`eligibleForReuse: true` は現在のファイルを照合した瞬間に範囲が一致したという記録。
`executionAuthorized: false`、`identityAuthenticated: false`、`candidateVerified: false`、
`costEnforced: false`は常に維持する。`unresolvedGate`があればそれも別途解決する。
falseまたは読取errorは停止してreasonを調べ、近い承認やDEFAULTへfallbackしない。

## 検証限界

ローカルJSONのhashは署名や本人認証ではない。同じproject config/文書をコピーした
checkoutの独立した所有者を識別できない。同権限の敵対processに対するOS sandboxでもない。
既存legacy approvalとsimulation approvalは新台帳として受理せず、逆向きの旧gateへの流用も拒否する。
ハーネス更新でcontrol codeが変われば旧scopeは不一致となる。原本を新hashへ書換えて通さない。
