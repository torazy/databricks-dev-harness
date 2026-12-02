---
name: improve-harness
description: エージェントの失敗の繰り返しや人の手戻りを、根拠のあるハーネスの改善に変える。安全・品質の関門は弱めない。確認の量は変更の大きさに合わせる。
---

# ハーネスを改善する

回答・文書は日本語。利用者への説明は普段使う言葉で書く。

1. `docs/harness/operations/IMPROVEMENT_LOOP.md` と関係する作業記録を読む。製品用のsetupを保守用に使わない。ハーネス本体（`product.config.json` が無い開発元）の保守で加える段（開発の手順書・公開の guard・ハーネス自身の要件の書式・公開）は、開発元だけにある開発の手順書にある。
2. 失敗を再現するか、裏付けを取る。製品の不具合かハーネスの不具合かを分ける。
3. 一番小さく効く変更を選ぶ: 見つけやすさ、範囲を絞った指示、機械的な検査、道具、ひな型、構成。規則を足すだけでなく、不要な規則・工程を減らせないかも比べる。
4. `AGENTS.md` に広い文章を足さない。範囲を絞ったskill・文書と、実行できる検査を選ぶ。
5. 変更前に失敗し、変更後に通る確認を用意する。確認の量は変更の大きさに合わせる（`harness/skills/orchestrate-work/SKILL.md` の表）:
   - 文書・skillの文言だけ: `npm run agent-assets:sync`（skill・agent定義を変えた時）と、その文書を検査するテストだけ。skillの正本は `harness/skills/`、役割のagent定義の正本は `harness/agents/`。`.claude/`・`.github/` の skills・agents は生成物なので手で編集しない。
   - 1つのモジュールの振る舞い: そのモジュールのテストと `npm run harness:check`。
   - hook・安全装置・配布・複数モジュール: 関係するテスト、全回帰（`npm run test:harness`）を1回、別contextの独立レビュー。
6. `tools/agent-hook.mjs` とそれが読み込むモジュールは、この作業中のhookとして動いている。一時コピーで試験してから、1回の書込みで置き換える。書きかけの状態でhookが動くと、すべてのツール操作が止まる。
7. 両providerにまたがる変更は、Claude CodeとGitHub Copilotへの影響を比べ、費用・context・安全・回帰の得失を記録する。
8. 実装した作業者は、自分の検証器・予算・権限・受入条件の変更を承認できない。独立レビューと人の判断を求める。
