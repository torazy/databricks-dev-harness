# 会話が変わったときの継続と記録回復

利用者は「続けて」と指示するだけでよい。以下はエージェントの操作手順。chatの開始ごとに要件や全体taskを作り直さない。

1. `context` を読み（全体の索引がある場合は `project status` も）、未完のtaskと現在の要件/設計/計画を確認する。
2. 対応するsessionがactiveなら同じIDを使う。blocked/supersededなら旧作業processが停止したこと、記録された停止理由と副作用を確認する。
3. 対象fileの現在のrevisionを読み、次で明示再開する。前のtask/gate/証拠/費用記録は保持される。

```text
node tools/harness.mjs session resume --id SESSION_ID --expected-revision HASH --summary "停止理由と再開判断" --owner-stopped
```

`--owner-stopped` はagentの確認記録で、process停止や外部権限をCLIが認証した意味ではない。live processが残る場合は再開しない。再開後の製品編集に届け出は要らない（0.9.0で廃止）。task noteとsession checkpointで実際の進捗・未完を回復する。pending human gateは既存の承認手順で解決し、resumeで承認したことにしない。

## 過去の誤った完了記録

completedに非終端taskが残る場合だけ、上記に `--correct-completion` を追加できる。旧完了主張の撤回を追記する操作であり、過去のClosed記録/receiptは削除しない。非終端taskがないcompleted、通常のcompleted再開は拒否する。

訂正後の再完了は新しい独立レビューが必要。review JSONに現sessionの `sessionEpoch`（resume_epochの値）を明記して `evidence seal` する。古いreceiptやepochのない旧reviewの再sealは使えない。task単位の有効な証拠は一律破棄せず、条件/設計/成果物/方針の鮮度を確かめる。

## 完了taskの再検証

終了session内のdone taskで証拠だけが古くなった場合、同じ要件/設計を持つ新しいactive sessionから、次の三つに `--verification-session SESSION_ID` を付けられる。

```text
node tools/harness.mjs task review-context --id TASK_ID --verification-session SESSION_ID --design-heading HEADING --artifact PATH
node tools/harness.mjs task seal --id TASK_ID --verification-session SESSION_ID --review PATH --output work/reviews/NEW.json
node tools/harness.mjs task reverify --id TASK_ID --verification-session SESSION_ID --expected-revision HASH --verifier-evidence work/reviews/NEW.json --summary "再検証結果"
```

別contextが実際に再検証してreviewを書く。taskは正しい案件索引に所属し、両sessionに未承認gateがないことが必要。作成元session・実装context・task状態は変えない。検証sessionの終了だけでは新receiptは失効しないが、成果物変更は従来どおり検出する。この操作で製品の編集を許可しない。

別sessionのtaskへ依存させる場合は、先にtaskを作成→案件索引へ両taskを関連付け→planned/blockedのtaskをupdateして依存を設定する。同じ案件の完全な索引、依存完了・証拠鮮度を確認する。索引にない別sessionのtaskを推測で同じ案件に扱わない。

旧記録の手編集でstatus/gate/hashを書き換えて回復したことにしない。lockが残る場合は所有processと対象を確認して個別回復する。実行中processの自動移管・認証情報の引継ぎ・実DBの巻戻しは提供しない。
