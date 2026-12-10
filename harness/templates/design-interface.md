---
doc_format: 2
id: {{id}}
title: {{title}}
status: draft
updated: {{updated}}
---

# {{title}}

> {{id}} の設計の文書です（ID ごとに 1 本。依頼をまたいで今の姿を書き足します）。結ぶ機能は要件の層の「21-機能と画面」が正本で、ここへは書きません。

## 相手と取り決め

| 相手・責任者 | 方向 | データ・頻度・件数 | 形式・版・契約の参照 | 認証・認可・実行する主体 | 失敗・再送・上限・変更の連絡 |
|---|---|---|---|---|---|
| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |

## やりとりの流れ

正常・失敗・再送のやりとりを図にします。

```mermaid
sequenceDiagram
  participant caller as 相手（未確定）
  participant feature as この連携
  caller->>feature: 要求（未確定）
  feature-->>caller: 応答（未確定）
```

## 変更の履歴

| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |
|---|---|---|---|
| {{createdDate}} | 初版（たたき台）を作成 | `design new` | {{id}} |
