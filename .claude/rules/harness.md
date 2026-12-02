---
paths:
  - "harness/**"
  - "tools/**"
  - "tests/*test.mjs"
  - ".github/**"
  - ".claude/**"
---

ハーネスの変更には、その変更の要件と証拠が要る。hook・安全装置・配布・複数モジュールにまたがる変更は独立レビューを受ける。共通のskillの正本は harness/skills で、providerごとのコピーを手で編集しない。確認は変更の大きさに合わせる: skill・文書の文言だけなら npm run agent-assets:sync と関係するテスト、1モジュールならそのテストと npm run harness:check、hook・安全装置・配布・複数モジュールなら関係テストと全回帰（npm run test:harness）を1回。tools/agent-hook.mjs とその読込み先は、一時コピーで試験してから1回で置き換える。実装した作業者は、方針・検証器・予算・リリースの基準を弱められない。
