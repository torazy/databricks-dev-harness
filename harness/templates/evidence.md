---
work_item: WORK-ID
verified_at: YYYY-MM-DD
implementer: agent-or-human
verifier: independent-agent-or-human
environment: local-or-dev-target
---

# 完了の証拠

## 受入条件との対応

| 受入ID | 証拠 | 結果 |
|---|---|---|
| AC-01 | コマンド、テスト、query、画像 | pass/fail/not-run |

## コマンドと結果

版、コマンド、終了状態、機密を除いた出力を正確に記録する。

## 利用者が使う面の確認

- 業務の流れ:
- 通常幅/狭い画面の画像:
- 画面幅・倍率ごとの実測（正式な画面承認の時。見出しと入力欄の整列・入力文字の見切れ・表の収まり。`harness/templates/ui-measure/`）:
- 読込/空/エラー/拒否/成功:
- Console/network:
- アクセシビリティ:

## データとDatabricksの確認

- 契約、件数、重複、冪等性、照合:
- 案件のBundle targetと検証/配備（ハーネス自体は配備しない）:
- resourceと権限の差分:

## 独立レビュー

- 指摘と再検証:

## 残るリスク

-
