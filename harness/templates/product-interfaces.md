---
id: {{id}}-interfaces
status: proposed
requirement: {{requirement}}
updated: {{updated}}
doc_format: 2
---

# {{title}} — 外部インターフェース設計書

> 状態: たたき台。この機能と外部（利用者のアプリ・他システム・ファイル・Databricksの機能）との境界を書きます。

<!-- harness:item {{ifId}} -->

| IF ID | 相手・責任者 | 方向・機能ID | データ・頻度・件数 | 形式・版・契約の参照 | 認証・認可・実行する主体 | 失敗・再送・上限・変更の連絡 |
|---|---|---|---|---|---|---|
| {{ifId}} | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |

HTTP APIは OpenAPI を機械が読める正本にし、operationId・成功/エラーの例・認証と認可・冪等性・競合・ページング・互換性・廃止の方針をここで日本語で説明します。ファイル・イベント・人手での受け渡しも、形式・責任・失敗時の扱いを書きます。

## やりとりの流れ

正常・失敗・再送のやりとりを図にします。

```mermaid
sequenceDiagram
  participant caller as 相手（未確定）
  participant feature as この機能
  caller->>feature: 要求（未確定）
  feature-->>caller: 応答（未確定）
```

## 変更の履歴

| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |
|---|---|---|---|
| {{createdDate}} | 初版（たたき台）を作成 | 依頼 `{{id}}` | {{ifId}} |
