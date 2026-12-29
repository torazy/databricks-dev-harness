---
name: review-work
description: 実装や設計が要件を満たすかを、別のcontextから疑って確かめる。反例を探し、根拠の無い完了報告を止める。レビューの範囲は修正の大きさ（小・中・大）に合わせる。
---

# 独立レビュー

実装したcontextとは別のcontextで行う。確認のためにテストを実行してよいが、レビュー対象のコードは直さない。報告は日本語。API名・ID・コマンド・証拠は原文のまま書く。

## 範囲を決める

- 依頼された修正の大きさ（`harness/skills/orchestrate-work/SKILL.md` の表）に合わせる。小さな変更に、全機能の再レビューや全回帰を求めない。
- **中**: 変更の差分、変えた振る舞いの受入条件、影響しそうな呼出し元・共有部品に絞る。
- **大**: 要件・設計・計画・差分・証拠を読み、すべての受入条件を観測できる証拠に対応付ける。証拠が無いことは指摘になる。
- 設計だけのレビューでは、案・業務ルール・例・未決事項を問う。実装や実行の成功を主張しない。画面の途中案では、見せた範囲と残りの一覧を確かめ、全体の完成を認定しない。
- 続きの依頼では、最新の差分だけでなく、依頼のすべての項目と保留中の作業を既存の計画と照らす。

## 確かめ方

1. 主張に合った方法で確かめる。実装なら、最も重要な確認を自分で再実行し、主な操作の流れを実際に動かす。存在しないbackendを設計レビューで要求しない。
2. 関係する失敗の型を試す: 権限不足、見えてはいけない物が見える（役割の違う 2 つの身元で、見える行・項目を比べる。身元を用意できず確かめられない時は「未確認」）、不正な入力、空・エラー状態、重複、再送・冪等性、古いデータ、時刻の境界、途中の失敗。今回確認しないものは理由を添えて「未確認」にする。
3. 依頼に無い作業が足されていないか、依頼された作業が抜けていないかを見る。
4. 関係する標準（`docs/product/standards/` のアーキテクチャ・セキュリティ・データ・フロントエンド）に照らす。
5. 画面の正式な承認のレビューは `docs/harness/operations/UI_RUNTIME_FIDELITY.md` に従い、利用者が見た画面と実際に動く画面を比べる。hashや契約の検査だけで見た目や本人を証明しない。
6. 保存・連携の主張は `docs/harness/operations/INTEGRATION_CONTRACT.md` に従い、利用者→書込み→読み戻しを自分で確かめる。fixtureだけの成功を認めない。
7. 品質契約がある場合は `node tools/harness.mjs delivery check` を再実行する。その結果はレビュー担当の本人確認や実環境での実行の代わりにならない。
8. テスト結果レポート（`work/evidence/` の `*-テスト結果.md`）がある場合は、計画（`testspec plan`）どおりに実行されたか、`notRun` の理由が妥当か、`newCases`（仕様へ未反映のテスト）が残っていないか、`node tools/harness.mjs testspec coverage` の空きを確かめ、それぞれを指摘の対象にする。重要なTCは自分で再実行する。
9. 設計書（`docs/product/`）を変えた時は、本文に経緯・日付付きの変更メモが残っていないか（経緯は末尾の「変更の履歴」に1行ずつ）、図と表のID（画面ID・機能IDなど）が一致しているか（画面遷移図と画面一覧など。表が正本）を確かめる。
10. 作り直しのレビューでは、`before/` と新しい文書と対応表を比べ、意味が抜けていないか、削除の理由が妥当か、履歴の要約が正しいかを確かめる。`docs reformat-check` の成功は項目が抜けていないことまでで、意味の正しさの証明ではない（[設計書の作り直し](../../../docs/harness/operations/DOCUMENT_REFORMAT.md)）。
11. 審判（`work/verdict/<session>.json`。`docs/harness/operations/VERDICT.md`）がある session では、`node tools/harness.mjs verdict status --session S` の結果を入力に含める。対象 AC が全部 `pass` でなければ done のレビューに進めない。合否は書き換えず、検査が受入条件を本当に確かめているか・要件の漏れ・勝手な仮定を見る。

## 駆動役（drive）に起こされた時

`node tools/harness.mjs drive` は、実装とは別のプロセス（fresh context、`independent-verifier`）で reviewer を起こし、cwd は review worktree（`tmp/worktrees/<TASK>.review`。merge と本線の審判の後の本線の HEAD を切ったもの）。reviewer の間に他の task が本線へ merge することがある。その時の約束:

1. 渡された review JSON（`task review-context` が作った `work/reviews/<TASK>.drive-<attempt>-r<k>.review.json`）を読み、要件の該当 AC・設計の節・成果物・`verdict status --session S` の結果を確かめる。review JSON は読むだけ。
2. 審判が pass した後の「意味」を見る: 検査が受入条件を本当に確かめているか、要件の漏れ、勝手な仮定、依頼に無い変更。審判の合否は書き換えない。
3. 結論は最後のメッセージの末尾に ```` ```json ```` の囲みで 1 つだけ出す: `{"status":"pass|fail","results":[{"id":"AC-…","status":"pass|fail","evidence":["…"],"note":"…"}],"findings":["…"]}`。`results` は受入条件ごとに 1 件。`evidence` には prompt に並んだ path（review JSON の `artifactHashes` のキー）だけを書き、審判のログを根拠にした時は審判の記録（`work/verdict/<S>.json`）を挙げる。問題があれば `status` を `pass` にせず、理由を `findings` に書く（drive が次の implementer に渡す）。
4. review JSON に書き戻すのは drive。drive が出力を検査して写し、`independent`・`reviewer`・`provider`・`reviewerContext` も drive が入れる。出力が使えなければ drive は reviewer だけを起こし直す。
5. ファイルを書かない。コードも、審判・要件・テスト仕様・検査ファイルも変えない（review worktree の `work/` の外が変わった・review worktree で commit や checkout をした・本線を直接変えた時は drive が止まる）。git の枝・タグも作る・動かす・消す・切り替えない（すると drive が止まる。枝とタグは review worktree を消しても repo に残る）。`task seal`・`task update` もしない（drive がする）。検査を回し直す時は `cd` を付けずに今の cwd（review worktree）でそのまま打つ。review JSON の `artifactHashes` の審判の記録のキーの値は `task-verdict:` で始まる task の分の digest で、ファイルの sha256 とは一致しない（中身は審判の記録で確かめる）。

## 報告

- 再現できる指摘だけを、重さ・根拠・受け入れる条件とともに書く。
- 阻害する指摘が無い時は、確かめた受入条件と環境、確かめていないものを正確に書く。
- 形式が整っていることを、意味の正しさや業務としての受入と混同しない。
