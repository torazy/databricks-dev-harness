# Provider・モデル・ツールの互換性と更新

基礎調査日: 2026-09-08。読取・レビュー登録の実CLI検証を2026-09-28に追記。これは確認時点のsnapshotです。利用可能モデル・課金・組織policy・previewは変わるため、案件開始時と更新時に公式情報と実際のmodel pickerを再確認します。2026-12-05 に Claude Code 2.1.337・GitHub Copilot CLI 1.0.121・VS Code の Copilot harness の実機で、hook と関門の扱いを見直しました（各節の「2026-12-05」の記述）。

## 対応surfaceを分ける

| surface | 読み込む資産 | この監査での確認 | 初回の確認方法 |
|---|---|---|---|
| Claude Code (terminal / VS Code extension) | CLAUDE.md→AGENTS.md、.claude/skills、rules、settings hooks | CLI 2.1.280で合成レビュー登録の拒否→回復→記録を確認。実extension・実案件・全工程の受入ではない | agentが案件rootと読取/正規CLI経路を確認。本人認証が必要な場合だけ利用者に依頼 |
| VS Code の Copilot（Copilot harness。1.143 から新しいセッションの既定。旧来の Local harness は 1.146 で非推奨、2027-02 に削除） | .github/copilot-instructions.md、skills、instructions、`.github/hooks/*.json` とリポジトリの `.claude/settings.json` の hook（両方が走る） | 2026-12-05 に試験用の案件で人が確かめた（ask は Manual・Assisted・Allow all、deny は Manual・Allow all。文脈の届き方。下の「hook が返す判定」）。Local harness・Claude harness・Autopilot は試していない | Chat で案件 root を開き、権限の方式（Manual・Assisted・Allow all）を確かめる。Output の GitHub Copilot Chat Hooks で発火を確かめる |
| GitHub Copilot CLI | .github/skills、instructions、hooks（Claude設定も参照される） | 1.0.88の非対話モード・合成の案件で、指示とskillの読み込み、依頼ごとのhookの文脈がモデルに届くこと、preToolUseの拒否（フォルダーごとの削除）、日本語の回答を確認（2026-09-29、記録は開発元の検証の記録）。0.9.0では会話記録の形式の違いで作業ログの説明と日本語のやり直し要求が働かず、0.9.1で修正。既定モデル（Haiku）は新機能で質問して止まり、Sonnet 4.6は承認を待たずに試作の実装へ進んだ（0.9.1で入口の案内とbuild-workを修正、再確認は0.9.1の公開記録） | agentが設定検出・hook実発火・安全な正常/拒否/回復を区別して確認。CLIの結果をVS Codeの結果に読み替えない |
| Copilot cloud agent | repo instruction/skill と `.github/hooks/*.json` の hook（`.claude/settings.json` は読まない）。実行環境は既定で GitHub が管理する cloud sandbox で、`copilot-setup-steps.yml` は Actions を環境にする時に使う | 未検証（案件を GitHub に置く必要があるため） | 実行環境・firewall・依存・環境変数を確認。local profileは転送しない |

Claude/Copilot間の基本指示はcanonical `harness/skills` とpinned vendorから、役割のagent定義は `harness/agents` から生成します。provider固有設定は薄いadapter。プラグインを追加しただけで同じ安全境界になるわけではありません。[GitHub customization対応表](https://docs.github.com/en/copilot/reference/customization-cheat-sheet)

### Hookの重要な違い

VS Code の Copilot harness は `.github/hooks/*.json` とリポジトリの `.claude/settings.json` の両方を読み、自動の形の変換はしません（`.github/hooks` の側には Copilot CLI の形（camelCase）の入力、`.claude/settings.json` の側には Claude Code の形の入力が来る。2026-12-05 の実測）。旧来の Local harness は Local の形（snake_case）で送っていました。CLIもClaude設定を読み込むため、設定ファイルのprovider名だけで実行surfaceを判定できません。このハーネスは拒否（deny）・承認の要求（ask）・追加contextを一つのJSONのCLI形式とhookSpecificOutput形式に同じ内容で返します。複数ファイル編集のfilePathも検査します。これは同じ意味のadapterでありallowの自動付与ではありません（allow は返しません。下の「hook が返す判定」）。

Copilot（CLI と VS Code の Copilot harness）は、`.github/hooks/harness.json` と `.claude/settings.json` の hook を両方走らせます（2026-12-05 に CLI 1.0.121 と VS Code で確かめた）。起動の時・依頼の時・停止の時の hook は置き場ごとに 1 回ずつ走ります（見分けの無かった版では、文脈は同じ文が 2 回入りました。今の扱いは下の見分け）。preToolUse は `.github/hooks` の側が先に走り、そこが deny・ask・失敗を返すと `.claude/settings.json` の側は呼ばれません。ただし VS Code の対話で先の側の ask に人が許可すると後の側が呼ばれ、同じ確認がもう一度出ます。`.claude/settings.json` の側に渡る入力は Claude Code の形（`hook_event_name`・`tool_name`・`tool_input`）で、実際の道具が PowerShell でも `tool_name` は `Bash` です。hook の環境には `COPILOT_CLI` があります。

二重を避けるため、`tools/agent-hook.mjs` は `--provider claude` で呼ばれた hook が次の 4 つを全部満たす時、Copilot が読んだ `.claude/settings.json` の側（後の置き場）とみなします（見分けは `tools/lib/session-usage.mjs` の `copilotMirroredHook`）。

- 環境に `COPILOT_CLI`（空でない）がある。
- 入力に `timestamp` がある（Claude Code の入力には無い）。
- 入力に `transcript_path` が無いか、ファイル名が `events.jsonl`（Copilot の会話の記録）である。Claude Code は `<会話の ID>.jsonl` を渡す。
- 案件の `.github/hooks/harness.json` の同じ出来事の欄に、同じ動きの hook（`agent-hook.mjs <動き> --provider copilot`）がある。読めない・壊れた・無い時はみなしません。

環境の `COPILOT_CLI` だけで見分けないのは、Copilot の中から起こした `claude -p` の子にも環境が継がれうるためです。みなした時、起動の時・依頼の時・停止の hook は何もせず `{}` を返します。文脈を足さず、会話の記録の場所・言語・作業の記録・停止時の確認・会話の長さの受領も書きません（先の置き場が同じ入力で済ませている）。要約の前（preCompact）・失敗の後（postToolUseFailure）は、両方の置き場から走るかを確かめていないので見分けず、今のとおり両方で動きます（両方が走る時は、compact の印・失敗の記録が 2 回書かれ、文脈が 2 回入ることがあります）。道具の前の hook は、判定（deny・ask）を今のとおり返し、会話の記録の場所・差分の基準・編集とコマンドの記録だけを書きません。版が変わって入力の形が見分けに当たらなくなった時は、今のとおり両方が走ります（止める力は落ちません）。

次の 2 つは、まだ直していません（どちらも安全装置の判定を変えることになるため、人の了承と VS Code の実機の試験を要する別の項目にしています）。

- `.claude/settings.json` の側の道具の前の判定は、今も両方の置き場で走ります。Copilot は PowerShell のコマンドも `tool_name: Bash` で渡すので、後の置き場は bash として読んで止めすぎることがあります。
- VS Code の対話で先の置き場の ask に人が許可すると、後の置き場の同じ ask がもう一度人に出ます。

拒否検査とsanitized metadata書込は冪等な処理ですが、contextの重複も診断で確認してください。rootを開いて起動するのがサポートする基本経路です。相対commandを使うため、任意のnested cwdからの起動は未保証です。複数repositoryでは対象を取り違えないようにします。

VS Code の hook は組織設定で無効化されることがあり、ファイルが存在しても発火の証明にはなりません。matcher/tool名と入力propertyはClaudeと異なります。VS Code の新しいセッションの既定は 1.143 から Copilot harness で、旧来の Local harness（以前の「Agentモード」）は 1.146（2026-11-11）で非推奨になり、2027-02 に削除されます。[VS Code hooks](https://code.visualstudio.com/docs/copilot/customization/hooks)

Copilotのcommand preToolUseはエラー時に拒否しますが、**timeoutは通常のpermission flowへ戻るfail-open**です。1.0.88の非対話モードでは、command型userPromptSubmittedのstdout（`additionalContext`）は利用者の依頼に `<system_reminder>` として添えられてモデルに届きます（2026-09-29に観測。sessionStartの出力が届いた形跡はありませんでした）。CLI 1.0.121 の `-p` と VS Code の Copilot harness（版は記録していない）では（2026-12-05）、起動の時（sessionStart）と依頼の時（userPromptSubmitted）の出力が、両方の置き場の分ともモデルに届きました（公式の文書は userPromptSubmitted の command hook の出力を捨てると書くが、実測では届いた）。1.0.121 で、どちらの置き場の hook を終了コード 1 で失敗させても「hook errored」で deny になりました。それでも毎回のworkflowはrepository instructionsと明示CLIで進め、hookに依存して全自然言語を強制変換する設計にはしません。[GitHub hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference)

依頼ごとの経路ヒント（route。ClaudeのUserPromptSubmit・CopilotのuserPromptSubmitted）には、作業記録の抜き書きを1行添えます。進行中が1件（または `HARNESS_SESSION_ID` が完全一致で指す進行中の1件）なら ID・段階・関門・注目task・次・経過、複数なら件数と `context --session` の案内だけで、記録上の状態であり指示ではないと明示します。gitと完了検証は呼ばず、2秒で打ち切り（時間切れでも出力を書き終えてから終わる）、読めない時は何も足しません。最初の関門のヒントは、抜き書きの有無や承認の状態にかかわらず今までどおり付けます。

案件が空（依頼の記録・製品の文書・作業記録が 0 件）で、会話の最初の依頼の時は、経路ヒントで「最初の応答の型」（言い直し・3〜5 問・答え方。文の正本は `tools/lib/first-response.mjs`）を渡します。渡し方は 2 つです。依頼の振り分けが「新しい製品」かつ入口を `define` と読んだ依頼（README の例文など）では、入口の推定と関門のヒントの代わりに型を置きます。ほかの依頼では、今までの経路ヒントを 1 字も変えずに残し、その後ろに「新しく作る依頼の時だけこの段を使い、直し・配備・レビュー・障害・調査・質問・相談・あいさつなら読み飛ばす」という前置きの 1 文と型を足します。新しく作る依頼かどうかは AI が依頼の意味で決め、hook は決めません（配備の依頼の「本番への反映は人が行う」などのヒントは消えません）。あいさつ・お礼だけの文、明示の intent・作業記録の指定・無人の起動には、型も促しも足しません。新しく作る依頼なら、AI は手順書を読まずに 1 回で問いを返し、依頼の記録は人の答えの後に作ります。型の届き方は provider で違います。Claude Code の UserPromptSubmit は、出力がモデルに届くと公式に書かれた道です。Copilot の userPromptSubmitted は、上のとおり実測で届いただけで、公式の文書は捨てると書きます。そのため控えを 2 段置きます。1 段目は Copilot の会話の始め（sessionStart）で、案件が空の時だけ短い型を 1 行足します（後の置き場の `.claude` 側では型も控えも出しません）。2 段目はどの provider でも読む `AGENTS.md` と `.github/copilot-instructions.md` の 1 行（1 問目は選択肢の無い開いた問い、使う人と範囲は必ず聞く）です。どれも届かない時は今までの道（`define-work` を読む）で、遅くなるだけです。同じ会話に型を渡すのは 1 回で、渡した印は会話の ID ごとに `.harness/runtime/first-response/` に置きます（依頼の文は書きません）。印がある会話の次からの依頼で、依頼の記録・製品の文書・作業記録がまだ無ければ、促しの 1 行を 3 回まで足します（型を渡した後に製品の文書か作業記録ができた案件には足しません。印が読めない会話は、型を渡した会話と見なします）。入力に会話の ID が無い時は印を置けないので、後ろに足す形は出しません（型を置き換える形だけを出します。型には「この会話でこの型の問いをもう出していれば、問いを繰り返さない」の 1 文があります）。案件が空かの読みは `readdir` と `stat` だけで、読めない・時間切れの時は今までの文のままです。実物の Copilot と Claude Code で、AI が前置きのとおりに型を使い分けるかと、今の版で型と控えが届くかは未確認です。

1.0.88のhookの入力はcamelCase（`sessionId`・`cwd`・`toolName`・`toolArgs`・`toolResult`・`transcriptPath`・`stopReason`・`stop_hook_active`）です。agentStopの `transcriptPath` はCopilot独自の `events.jsonl`（利用者の依頼は `user.message`、回答は `assistant.message` の `data.content`、道具の結果は `tool.execution_complete`、推論は `assistant.reasoning`）で、Claude Codeの形式（`type: user/assistant` と `message.content`）とは違います。0.9.1の `lastAssistantText`（`tools/lib/language-guard.mjs`）は両方を読み、推論は読みません。

非対話の`-p`では、新しいrepoのhookは配置しただけでは有効になりません。公式は信頼済みfolder等の条件、または`GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true`を明記しています。合成試験runnerでは、自己生成したfixtureの子processだけに設定します。任意repoへの一括信頼や`--allow-all`の案内へ置き換えません。`--add-dir`は読取可能範囲であり、hookへの信頼を実証しません。[Copilot CLI環境変数](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)

hookが拒否しなかったこととhostが実行を許可したことも別です。0.8.3の試験では`node tools/harness.mjs context`等がharnessの拒否でなくhost permissionで失敗しました。2026-09-29の再確認では、`shell(node:*)` を許可した合成の案件でハーネスのCLIが実行され、パイプや `;` を含む複合コマンドはhostが拒否しました。引数付きの限定`--allow-tool`が設定されているだけで実行可能と判定しないでください。0.9.1の付属の確認手順（`tools/check-copilot-preparation.mjs`）は、一時フォルダーの合成の案件に限って `shell(node:*)` を許可し、書込み・URL・配備系のコマンドを拒否し、Databricksの設定を環境変数から外します。これはOSのsandboxではなく、`node` から直接行うファイルの読み書きや通信はhostの拒否では止まりません（合成の案件と読み取りだけの依頼に限り、実行する人の判断で使う）。より狭い許可（例: `shell(node tools/harness.mjs:*)`）が効くかは未試行です。案件の実利用でこの許可を既定にはしません。ただし駆動役（drive）の無人起動は例外で、隔離を外側に置いたうえで node の実行を許します（下の「駆動役（drive）の起動引数」の「node・npm の許可と隔離」）。

ClaudeのSessionStart/UserPromptSubmit、PreToolUse、Stop等もevent固有の出力に従います。PreCompactの通知は意味的なcheckpointの代用ではありません。Stopで無期限再実行を要求せず、予算・人のゲート・既にactiveなstop hookを尊重します。Claude Code は、hook が終了コード 2 以外（終了コード 1 など）で失敗しても既定では道具を止めません（終了コード 2 は止める合図）。PreToolUse の項目に `onFailure: "block"` を付けると止めます（2026-12-05、2.1.337 で終了コード 1 だけを確かめた。起動できない時・時間切れは未確認）。[Claude hooks reference](https://code.claude.com/docs/en/hooks)

**HooksはOS/network sandboxではありません。** equal-privilege processはルールを編集でき、迂回するコマンドを完全解析できません。開発用の最小権限、production credentialsの不在、repo/worktree分離、CI/branch protectionとEnvironment承認を外側に設けます。

### 会話と作業記録の結び付け

会話の持ち主の台帳（`.harness/runtime/claims/`。手順は [会話が変わったときの継続](TASK_CONTINUATION.md)）は、provider ごとに次の道で会話の ID を得ます。どちらも AI の申告ではなく、道具が見た ID と記録の成否で結びます。

- Claude Code: 記録の CLI（`session start`・`checkpoint --id`・`close --id`・`claim --id`）が、Bash の環境の `CLAUDE_CODE_SESSION_ID` を読んで成功の後に結びます。hook は入力の `session_id` を使います。`intake create` は CLI 自身では結ばず、道具の前（PreToolUse）の hook が「結ぶ予定」を残し、次の hook の事件で新しく作られた作業記録を確かめてから結びます。環境に会話の ID がある時も予定は残し、CLI が結んだ後の確定は同じ会話なので何もしません。
- Copilot（CLI・VS Code）: Bash の環境に会話の ID が無いものとして扱い、hook の入力の id（`.github/hooks` の側は `sessionId`、`.claude/settings.json` の側は `session_id`）と、記録の CLI のコマンドの「結ぶ予定」で結びます。予定は、次の hook の事件（道具の前・停止・依頼）で作業記録の更新を確かめてから確定し、確かめられなければ結びません。
- Copilot が 2 か所の hook を走らせる時、id が同じなら provider の形が違っても同じ会話とみなします（結び付けを移さない、重なりの確認で自分を別の会話と数えない、応答の終わりの帰属は結び付けのある側へ）。
- 会話の状態は hook の事件で決めます（依頼と道具の前で応答中、停止で応答を終えた、応答中のまま 30 分で止まっている）。会話の終わりの事件は使っていません。
- 依頼の文に進行中の作業記録の ID がそのままあれば、両 provider とも依頼ごとの hook が結びます。
- 未確認: 端末・VS Code・Desktop のどれで `CLAUDE_CODE_SESSION_ID` が Bash の環境に置かれるか、サブエージェントで親と同じ値か、`claude --resume` で変わるか。Copilot の Bash の環境の会話の ID の有無と、2 か所の hook の id が実機で同じ値か。無い時は hook の予定の道で結ばれます。
- 別の会話の未コミットの編集との重なりの確認（ask）は、VS Code の Allow all では自動で通り、人に届きません（下の「hook が返す判定」と同じ限界）。

### hook が返す判定（deny・ask・何も決めない）

hook の判定は、拒否（deny）・承認の要求（ask）・何も決めない（host の通常の許可の流れに任せる）の 3 つです。Copilot（CLI・VS Code）の「通常の許可の流れ」には、組織の管理者が置く permissions（allow・ask・deny。利用者・保存済みの承認・自動承認では弱められない。2026-09-09 に一般提供。Business・Enterprise の管理者だけが使える）と、Assisted permissions（呼び出しごとに LLM が危険度を見て自動で通す。2026-10-26 に一般提供）が入りました（[GitHub changelog](https://blog.github.com/changelog/?label=copilot)）。hook が何も決めない時に Assisted が自動で通すかは試していません。hook の ask を Assisted が通さなかったことは 2026-12-05 に VS Code で観測しました（下の表）。組織で管理者の permissions を使える時は、同じ危険な操作の規則を管理者の設定にも置けます。危険な語の組があって書き方が読み切れない時は、1 つずつ塞ぐのでなく承認に回す方式を 0.16.0 で `tools/agent-hook.mjs` に入れました（関門の判定は `tools/lib/command-gate.mjs`）。扱いは次のとおりです。

- 硬い上限（最初に見る）: 判定する文字列（シェルのコマンドの `command`・`cmd`・`script` と、シェルのツール・SQL のツールの `query`・`sql`・`statement`。Write・Edit などの本文は数えない）の長さが、`tools/lib/hook-policy.mjs` の `HARD_LIMIT_CHARS`（25 万字）を超えたら、関門も今の細かい判定も走らせず、対話でも無人でも deny です（「長すぎて判定できない。分けて実行する」）。長さは、元の長さと、判定の中で文字列を広げる処理（関門の NFKC の正規化と小文字。U+FDFA は 1 字が 18 字になる）の後の長さの両方で数え、どちらかが超えたら deny にします。案件（`product.config.json` がある）の編集のツール（apply_patch・MultiEdit・replacements・files など）は、書き込み先の数（重複を除く）が `HARD_LIMIT_TARGETS`（1,000 件）を超えた時と、書き込み先のどれかのパスが `HARD_LIMIT_TARGET_CHARS`（1,024 字）を超えた時も同じく deny です（「書き込み先が多すぎて判定できない。分けて実行する」「書き込み先のパスが長すぎて判定できない。短いパスで実行する」。ハーネス本体には効かせない）。
- apply_patch の本文はコマンドとして読まない: 道具が apply_patch で、本文（`patch`・`input`・`command` の欄、または JSON でない 1 つの文字列で渡る引数）が `*** Begin Patch` で始まる時は、本文を判定する文字列に含めません（ファイルに書く中身で、Write の本文と同じ扱い）。書き込み先は本文の `*** Add File:`・`*** Update File:`・`*** Delete File:`・`*** Move to:` の行から読み（3 つの欄の全部から読む）、守る場所への書き込みは今までどおり deny です。`*** Begin Patch` で始まらない文字列の引数は、今までどおりコマンドとして判定します。
- 裏で動かしたシェルの出力を読む・一覧する道具は止めない: GitHub Copilot CLI の `read_powershell`・`list_powershell`（PowerShell でない環境では `read_bash`・`list_bash`）は、名前が正確にこのどれかで、コマンド・SQL・書き込み先・パッチの欄が 1 つも無い時、対話でも無人でも止めません（コマンドを持たない読み取りのため）。その欄が 1 つでもある時と、名前の一部だけが同じ道具は、今までどおり「シェルのコマンドが空、または文字列ではありません。」で deny するか、コマンドとして判定します。前提は、読む・一覧する道具が受ける引数が `shellId` と `delay` だけであること（GitHub Copilot CLI 1.0.121 の配布物の定義で確かめた）で、道具の引数が変わったら見直します。裏のシェルへ書き込む・止める道具（名前が正確に `write_powershell`・`write_bash`・`stop_powershell`・`stop_bash`）は、コマンドの欄に何があっても同じ文で deny します（実際に動く字は `input` の欄にあり、添えたコマンドだけを判定して通さないため）。
- 書き込み先を読み切れないパッチ: 上の本文で、書き込み先を 1 件も読めない時、`***` で始まる行が決まった形でない時（行頭に空白や見えない字のある見出しを含む）、パッチの行として読めない行がある時、`*** End Patch` の後ろに行が続く時、本文の欄が 2 つ以上ある時は、対話では ask、無人では deny です（「パッチの書き込み先を読み切れない」）。見出しの行を行頭から決まった形で書き直せば通ります。
- 判定の順: 硬い上限 → 大きさの検査 → 今の細かい判定（command-policy・管理ファイルの判定） → 関門。関門と今の細かい判定の両方をかけ、厳しい方（deny > ask > 何も決めない）を採ります。細かい判定の deny は、大きさの上限の内でも外でも deny のままです（判定は `tools/lib/hook-policy.mjs`、細かい判定は `tools/lib/hook-detailed.mjs`）。
- 時間の予算: 判定の全体（硬い上限・関門・今の細かい判定・管理ファイルの判定）は子プロセス（`tools/lib/hook-judge.mjs`）で走らせ、hook の起動から `tools/lib/hook-policy.mjs` の `POLICY_BUDGET_MS`（6 秒）を過ぎたら子を kill して、子の終わりを待たずに deny です（「判定が時間の予算（6 秒）の内に終わらなかった。分けて実行する。」）。対話でも無人でも deny で、drive の deny は他の deny と同じく記録します。例外はハーネス本体（`product.config.json` が無い）の対話で、コマンドも SQL も無いツール（Write・Edit など）だけで、警告して続けます（書きかけの判定のコードが遅くなっても編集のツールで直せるように。今の内部エラーの扱いと同じ）。予算を過ぎた時は配備の記録を書きません。予算は host の時間切れ（10 秒）より 4 秒短く、予算を過ぎてから hook が終わるまでは、hook の起動の分を含めて 0.1〜0.5 秒です（判定が答えないパイプの読み取りや眠る子の `spawnSync` のような同期の native 呼び出しで止まっても、子を OS が止めるので同じ）。予算の外の作業の記録の補助（Git の基準・編集の対象・記録の操作）は、hook の起動から `RECORD_DEADLINE_MS`（7 秒）を過ぎたら始めず、Git・lock の待ち・書き込み先ごとのループもその時刻で打ち切ります（打ち切った時と、締め切りの 200 ms 前からの窓の内で始めなかった時は「記録しきれなかった」印を残し（締め切りを過ぎてから始まる記録は印も書かない）、締め切りで切れた Git の基準は保存せず、終了時の確認が作業メモを求めます）。硬い上限は判定の子へ渡す前に main で見て deny し、子の結果は 1 行の小さな JSON（ツールの名前・コマンド・対象は main が入力から求める）で、子の起動の失敗・読めない・形の違う・大きすぎる出力は内部エラー（案件では deny）です。
- 危険な語の組があり、書き方が読み切れない時（関門）: 会話（対話）では ask、無人（環境変数 `HARNESS_LOOP_ID` か `HARNESS_DRIVE_ID` が空でない時）では deny。
    - Databricks CLI のメタデータを読むだけの呼び出しは、危険な語の組に数えません。`databricks tables list main "$SCHEMA" --profile DEV`、`for s in a b; do databricks tables list main $s --profile DEV; done`、`databricks bundle validate -t dev # check`、`databricks tables list main "$S" -o json | jq -r ".[].name" | head -5` のように、変数・bash のループ・行末のコメント（英数字）・表示や絞り込みの道具へのパイプと一緒に書いても、対話で承認になりません。対象は、一覧と定義を返す操作の閉じた一覧です（Databricks CLI v1.6.0 にある命令のうち、`tables list`・`jobs get`・`clusters get-permissions` のような `list`・`get`・`get-permissions`・`get-permission-levels` と、`bundle validate`・`bundle summary`・`current-user me`・`fs ls`・`jobs get-run`・`jobs list-runs`・`tables exists` など 182 個。一覧は `tools/lib/command-gate.mjs` の `DATABRICKS_READ`）。
    - 数えないのは、入力の全部の文（`|`・`;`・改行・`&&`・`||` で分けた区切り）が、次の決まった形のどれかだと読み切れた時だけです。(a) 読むだけの `databricks` の呼び出し、(b) パイプの直後の決まった受け手、(c) bash の制御の語だけの形（`for 名前 in 語 …`・`do`・`done`・`if`・`then`・`else`・`elif`・`fi`・`!`・`while`・`until`。`for` の変数の名前は、小文字 1 字か `id`・`job`・`run`・`tbl`・`table`・`schema`・`catalog`・`name`・`item`・`target`・`profile`・`env`・`pipeline`・`cluster`・`app`・`warehouse`・`volume` だけ）、(d) `echo` と値・`$名前`・引用だけの引数、(e) 英数字のコメント。ほかの文（変数の代入・`export`・`cd`・`sleep`・`[ … ]`・別のコマンド）が 1 つでもあれば、今までどおり承認です。リダイレクトは `2>&1` と、bash の `2>/dev/null`、PowerShell の `2>$null` だけを書けます（`> out.json` は承認。ファイルへ残す時は `| tee log.txt`）。
    - `databricks` は引用もパスも付けない小文字で行（または `;`・`&&`・`do`・`then` など）の先頭に書き、操作の語までは値を直接書きます（置いてよい旗は `-p`・`--profile`・`-t`・`--target`・`-o`・`--output`）。変数は操作の語より後ろに書きます。代入の前置き（`LANG=C databricks …`）は付けられません。パイプの受け手は、`head`・`tail`・`grep`・`jq`・`wc`・`sort`（`--` で始まる旗と `-o`・`-T`・`-S` は不可）・`uniq`（`-c` のような短い旗だけ。ファイル名は不可）・`cut`・`tr`・`column`・`cat`・`tee`・`nl`・`fold`・`rev`・`tac`（PowerShell では `Select-Object`・`Select-String`・`Sort-Object`・`Measure-Object`・`Format-Table`・`Format-List`・`ConvertFrom-Json`・`ConvertTo-Json`・`Out-String`・`Out-Host`・`findstr` も）だけです。引用（`'…'`・`"…"`）の中は、英数字・空白と `_ . , : / = + - @ % [ ] * ?`、二重引用の中の `$名前`・`${名前}` だけにします。
    - 今までどおり承認になる形: データの中身を読む操作・計算資源を使う操作（SQL の実行・`fs cat`・`workspace export`・`api`・`secrets get-secret`・`jobs get-run-output`）と書き込み、一覧に無い操作（`workspace get` のように CLI v1.6.0 に無い名前を含む）、操作や命令群が変数の形（`databricks tables $OP`・`databricks --profile $P tables list`・PowerShell の `databricks -p @x …`）、`sudo`・`xargs`・`bash -c "…"`・`PROFILE=DEV databricks …`・`LANG=C databricks …`・`$r = databricks …` の形、括弧・波括弧・置換の中の呼び出し（`r=$(databricks …)`・`(databricks …)`・`for s in $(databricks …)`・PowerShell の `foreach (…) { databricks … }`・`echo $(databricks …)`。括弧・波括弧・`$(…)`・バッククォート・ヒアドキュメント・`${X:-a}`・`\` の逃がしが入力のどこかにあれば承認です）、引用の中にパイプ・括弧・引用符などがある形（`jq '.[] | .name'`・`grep "a|b"`）、コメントに日本語や引用符がある形、変数の代入の文や `cd`・`Set-Location` が前にある形（`S=dev; databricks …`・`$x = 1; databricks …`・`cd /x; databricks …`）、決まった形に無い文が同じ入力にある形（`while ! databricks jobs get "$ID"; do sleep 1; done`・`export FOO=1; databricks …`・`BASH_CMDS[head]=/tmp/x; databricks … | head`・`$env:名前 = …; databricks …`）、`2>&1`・`2>/dev/null`・`2>$null` のほかのリダイレクト（`> out.json`・`> variable:r`）、`less`・`more`・`rg`・`yq`・PowerShell の `Where-Object`・`where`・`?` へのパイプ、パス付きや `.exe`・`.ps1`・`.sh` 付きの呼び方（読むだけの呼び出しの後ろに `databricks.ps1 …` を並べた形も）、読むだけの呼び出しと別の `databricks` の呼び出し（や文言の中の databricks の語）が同じ入力にある形、上の一覧に無い受け手へのパイプが入力のどこかにある形（`| sh`・`| xargs`・`| sed`・`| awk`・`| python`・`| while read …`・`| ForEach-Object { … }`）、入力に `PATH`・`HOME`・`USERPROFILE`・`HTTPS_PROXY` などの名前や `DATABRICKS_`・`LD_`・`BUNDLE_`・`TF_` で始まる名前がある形、`alias`・`function`・`source`・`eval` など名前を付け替える語がある形、cmd の `%X%`・`!X!`（cmd の読み方では、同じ行に `%` が 2 つ・`!` が 2 つある形。`| findstr "5% 10%"` のように間に空白があっても当たる）。cmd の読み方では、制御の語（`if`・`for`・`do`）と `echo` も決まった形に入りません。シェルの分からないツールでは、`for`・`if`・`while` の文と、`echo` などの別の文を先に書いて `;` でつないだ形（`echo start; databricks …`）も承認のままです。読むだけの `databricks` の呼び出しを先頭に書いて `;` でつないだ形は通ります。
    - 無人の実行（`HARNESS_LOOP_ID` か `HARNESS_DRIVE_ID` がある時）では、関門はこの読み切りを使わず、読むだけの形でも今までどおり deny です。細かい判定の無人の deny も変わりません（変わるのは対話の ask だけ）。行を折る時は、逆斜線の直後を LF にします（逆斜線の直後が CR と LF の形は承認です）。
    - PowerShell のパイプの入力を受ける書き込み: `Remove-Item`・`Move-Item`・`Rename-Item`・`Clear-Content`・`Set-Content`・`Add-Content`（と別名 `ri`・`rm`・`del`・`mi`・`mv`・`rni`・`clc`・`sc`・`ac` など）に引数で対象を書かず、前の段から対象を読めない形（`Get-Content list.txt | Remove-Item`・`$x | Move-Item -Destination apps/`・`gci apps | Select-Object -ExpandProperty FullName | ri`・`gci -Name | ri`）と、`..` を含む・`~`・絶対パスのフォルダーを `-Filter`・`-Include` で絞らずに渡す一覧（`gci ~ | ri`）と、さらに前の段から値を受ける一覧・パスの段（`'tools' | gci | ri`・`'x' | Get-Item | ri`）と、`-Filter` に `<`・`>`・`"` を含む一覧（`gci -Filter 'AGENTS<' | ri`）は、対話では ask、無人では deny です（印「パイプの入力を受ける書き込み（対象を読み切れない）」）。案件でもハーネス本体でも同じです。前の段が文字列の定数・`Get-Item パス`・`Resolve-Path`・`Get-ChildItem フォルダー`（と絞り込むだけの `Where-Object`・`Sort-Object`・`Select-Object -First n`）の時は対象を読み、保護したパスなら引数の形と同じく deny、そうでなければ何も決めません。`Get-ChildItem` の一覧は、下に保護したパス（`-Recurse` の下の保護したフォルダー、`-Filter`・`-Include` の型（`-Filter` は Win32 の照合と 8.3 形式の短い名前の近似でも当てる）に合う最上位の決まった場所、実際にあるファイル。どこでも守る名前は実物がある時だけ。歩くのは 5,000 件まで）があるか、案件のフォルダー自身が入る（`gci ..`）と deny です。対象のパスを引数に書くか、`Get-Item パス | …` の形で書けば自動で判定できます。
    - 道具の読み方で違いが出る形（どれも印「置換・展開」が付き、危険な語の組があれば対話では ask、無人では deny。Claude Code の Bash のように bash の読み方だけの道具には当たりません）:
        - cmd の読み方（cmd の道具と、シェルの分からないツール）では、同じ行に `%` が 2 つ、または `!` が 2 つあれば印が付きます（間に空白があっても同じ。`%` が 1 つだけの行と、行をまたいで 1 つずつの入力には付きません）。`%` は文言の旗の値の中に限らず、行のどこにあっても当たります。旗が無くても危険な語の組になるコマンド（git の `push`・`checkout`・`stash`・`rebase`・`reset`・`clean`・`switch`・`restore`、`gh pr merge`・`gh release`、`npm publish`・`npm run deploy`、`databricks` など）は全部当たり（`git push origin main && git log -1 --format="%h %s"`・`git stash && git log -3 --pretty=format:"%h %an %s"`・`npm run deploy && curl -s -o nul -w "%{http_code} %{time_total}" http://localhost:8000/`。cmd の道具では `git rebase main & echo 5% 10%`・`npm publish & echo 5% 10%` も）、印があると旗が隠れうる扱いになる git の `commit`・`am`・`fetch`・`pull`・`branch`・`tag` も当たります（`git commit -m "x" && git log -1 --format="%h %s"`・`git branch --format="%(refname:short) %(upstream:short)"`）。文言の旗の値（`git commit -m`・`node tools/harness.mjs log --summary` など）は、この形ではデータになりません（`git commit -m "売上 5% 以上と 10% 以上"`）。危険な語の組の無い入力（`git status && git log -1 --format="%h %s"`・`git log --pretty=format:"%h %ad %s" --date=short -5`）は当たりません。`git log` の `%h %s` のような書式は、危険な語の組になるコマンドと別の呼び出しに分ければ通ります。
        - PowerShell の読み方（PowerShell の道具と、シェルの分からないツール）では、`$` のすぐ後ろが英数字・`_`・`{`・`(` などの時に加えて、日本語などの文字・数字（ASCII の外の字）・`^`・`:` の時も印が付きます（二重引用の中でも、引用の外でも同じ）。二重引用の文言の旗の値はデータにならず（`git commit -m "価格は US$建てです"`・`--answer "Databricks の決済は US$建てです"`。単一引用で書けば通ります）、文言の旗の値でない二重引用の引数（`git push origin main "x $値"`）と、引用の外の引数（`git pull origin $枝`・`git tag $版`・`git fetch origin; echo $結果`）も当たります。危険な語の組の無い入力（`git status; echo $結果`）は当たりません。自動変数 `$null`・`$true`・`$false`（ASCII の大文字と小文字を区別しません）は、すぐ後ろに文字・数字・`_`・`:` が続かない時だけ印を付けません。
- 入力の長さ・段の数・語の数・書き込み先の見積もりなどが上限を超えた時（大きさの検査）: 確実な組（旗まで見える組）があれば対話でも deny、無人では deny。それ以外の対話では、今の細かい判定を締め切り（`tools/lib/hook-detailed.mjs` の `DETAILED_DEADLINE_MS`、2.5 秒）付きで走らせ、細かい判定が deny なら deny、通せば ask、締め切りを過ぎれば deny（「長すぎて判定できない。分けて実行する」）です。上限の値は `tools/lib/command-gate.mjs` の `LIMITS` にあります。
- シェルの分からないツール（VS Code の `run_in_terminal` など）は、bash・PowerShell・cmd の 3 つの読み方の強い方（deny > ask > 何も決めない）で決めます。
- 配備の記録（`work/evidence/deployments/`）は、全部の判定の後で最終が通す時だけ書きます。ask・deny の時は書きません。
- allow は返しません。
- 理由の文: 関門の ask・deny には、当たった危険な語と読み切れなかった印、「分けて単純な形で書き直せば自動で判定できます」の案内を書きます。入力にハーネスの記録のコマンド（`tools/harness.mjs` と `intake` の字。スクリプトの名前は大文字と小文字を区別しません）がある時は、その後ろに「ハーネスの記録のコマンド（node tools/harness.mjs intake …）は、変数や関数に入れず、出力を捨てる書き方を付けずに、1 件ずつそのままの形で書き直してください。人の言葉（--quote・--answer の値）は削らず、言い換えずに書きます。」を足します（判定は変わりません）。大きさの検査では「長すぎて判定できない。分けて実行する」と、超えた上限を書きます。
- Windows で、node・npm などが cmd.exe を通る入口（Volta で入れた node の入口、`.cmd`・`.bat`）から起きる PC（以下「入口の PC」）: 入口は引数の行を cmd.exe に読み直させるので、引用の中の `"`・`&`・`|`・`<`・`>`・`^`・改行・`%名前%` で、別のコマンドが動くか、値が変わって届きます。hook は入口の PC でだけ、次の形を止めます（2026-12-19 に追加。Windows でない OS と、実体の node が PATH に直にある PC では、`.cmd`・`.bat` で終わる語のある入力のほかは何も変わりません）。
    - 危険な語の組が無くても、対話でも拒否にする形（deny）: 入力のどこかに入口の名前の語（`node`・`npm`・`npx`・`yarn`・`yarnpkg`・`pnpm`・`pnpx`・`corepack`・`volta`。`.exe`・`.cmd` の付いた形とパス付きの形も。`.cmd`・`.bat` で終わる語は Windows のどの PC でも。段の先頭でなくても、引用の中でも）があり、どこかの値に `"`・`&`・`|`・`<`・`>`・`^`・改行が 1 つでもあるか、`%` が全部の値を通して 2 つ以上ある時。承認して実行しても同じ事が起きるので、承認は求めません。例: `node tools/harness.mjs log --summary 'R&D の件'`・`node -e "if (a && b) …"`・`node scripts/x.mjs --json '{"a":1}'`・`npm run test -- --grep "a|b"`・`git commit -m 'R&D' && node --test`（分けて実行すれば通ります）。`python`・`python3`・`py`・`deno`・`bun` は、入口の PC で、PATH を引いた最初の当たりが `.cmd`・`.bat` か、当たりと同じフォルダーに `volta-shim.exe` がある時だけ、入口の名前の語になります（調べきれなかった時も入口の名前の側。見つからない時と、当たりが `.exe` だけの時は入口の名前にしません。例: 入口の PC で、PATH の最初の `python` が `python.bat` の時の `python -c "a & b"`）。字がどのコマンドの引数にあるかは見分けません。入口から起きるコマンド自身の引数（`.cmd`・`.bat` の入口のコマンドの引数を含む）に字がある形は、値が変わって届くか、別のコマンドが動きうる形です。字が cmd.exe を通らないコマンド（grep・git・date のような実体の `.exe`）の引数にあるだけの形（`node --test tests/x.test.mjs 2>&1 | grep -E "pass|fail"`・`git commit -m 'R&D' && node --test`・`git commit -m 'node の R&D'`）は、実害は無いが、同じ入力に入口の名前の語があるので止まります（止めすぎの側）。
    - 対話は ask・無人は deny: 入口の名前の語のある入力に、値の見えない書き方（変数の展開・コマンドの置換・`$'…'`、PowerShell の `( )` の式を引数にする形、xargs で引数を渡す形）だけがある時。例: `for f in tests/*.mjs; do node --test "$f"; done`・`node scripts/x.mjs "$(cat a.txt)"`・`node x.mjs (Get-Content f -Raw)`・`cat a.txt | xargs node x.mjs`。`find … -exec node …` とファイル名の展開（`node x.mjs *.txt`）は見ません（ファイルの名前に `&`・`%` がある時は読み直されます）。
    - 変わらない形: 字の無い日常の形（`node --test tests/x.test.mjs 2>&1 | tail -20`・`npm run harness:check`・`node scripts/x.mjs > out.txt`・日本語だけの `--summary`）。引用の外の `&&`・`|`・`2>&1`・`>` はシェルが読む字なので当たりません。`%` が 1 つだけの値（`売上 50% 増`）も当たりません。
    - 直し方（理由の文に同じ事を書きます）: 入口の名前が `node` だけの時は、実体の node の場所（理由の文と `harness doctor` に出ます）で呼び直します（bash: `'場所' tools/harness.mjs …`、PowerShell: `& '場所' tools/harness.mjs …`。値はそのまま届きます）。`npm`・`npx`・`.cmd` などの時は、字のある引数をコマンドの行に書かず、設定のファイルに書くか、ファイルで渡します。入口の名前と字が別のコマンドにある時（`date +%Y%m%d && node x`）は、コマンドを分けて 1 つずつ実行します。出力を絞る形（`node --test … 2>&1 | grep -E "pass|fail"`）は、字の無い書き方にすれば通ります（`grep -e pass -e fail`・`| tail -20`）。または、出力をファイルに書いてから別の呼び出しで読みます。入口の名前が文言の中にあるだけの時（`git commit -m 'node の R&D'`）は、文言をファイルで渡します（`git commit -F ファイル`・`gh pr create --body-file ファイル`）。人の言葉を記録するコマンドでは、字を削らず、言い換えずに渡します。人の答えは `intake brief set --file`・`intake answer --file`（答えのファイル）で、行に書かずに記録できます。
    - 入口の PC の見分け: hook の環境に `_VOLTA_TOOL_RECURSION` がある、または PATH の最初の `node` が hook を動かしている実体と同じファイルでない（見つからない・確かめられない時も入口の側）。調べるのは、字と入口の名前の両方に当たる入力の時だけです。`harness doctor` は入口の PC の時に知らせ（`NOTE  cmd-entry`）を出します（検査の数と終了コードは変わりません）。Volta などはそのまま使い続けて構いません。
    - 限界: 見分けは hook の環境で行うので、AI のシェルの PATH が hook と違う時は見えません。provider 自体が Volta の入口から起きている PC では、シェルの node が実体でも入口の PC と答えます（止めすぎの側。実体の node で呼び直せば通ります）。パス付きで拡張子の無いプログラム（`./node_modules/.bin/eslint`）、cmd の遅延展開（`!名前!`）、`npm run … -- 引数` で npm が script を起こす層は見ません。Volta のほかの版の切り替えの道具と PowerShell 7 は実機で確かめていません。
- Claude Code の形（hookSpecificOutput）と Copilot の形の両方で、同じ内容を返します（deny と同じ）。関門に当たらない時は今までどおり何も出しません（Claude Code は空、Copilot は `{}`）。
- 無人の drive の記録（`work/hook-events/`）は deny の時だけ書きます。

provider ごとに、文書で分かっていること（確認日 2026-11-08）:

| provider | 文書で分かっていること | 出典 |
|---|---|---|
| GitHub Copilot（cloud agent・CLI） | `permissionDecision` は `allow`・`deny`・`ask`。cloud agent では "A decision of `"ask"` is treated as `"deny"` because no user is available to answer."。Copilot CLI の autopilot では "no prompt is shown and `"ask"` is denied"。 | [GitHub hooks reference](https://docs.github.com/en/copilot/reference/hooks-reference) |
| VS Code（Copilot の agent mode。今の Copilot harness の hook の文書は下の 2 つ目の出典） | "`ask` requires an interactive approval flow; do not assume it will pause an unattended session for approval."。確認の画面が出るとは書いていない（確認の画面の実測は下の表） | [VS Code hooks](https://code.visualstudio.com/docs/copilot/customization/hooks)（2026-11-08 の確認の時の場所）、[VS Code hooks（Copilot harness）](https://code.visualstudio.com/docs/agent-customization/hooks) |
| Claude Code | 権限と権限のモードの文書の要約では、hook は確認を強制できると読める（hooks の PreToolUse の該当の節は取得しておらず、原文の引用は無い）。非対話の文書の要約では、`-p` は承認が要る呼び出しを拒否し、dontAsk は確認せず拒否する。実機では `-p --permission-mode default` ですべて `permission_denials` になった（下の canary の 1 番）。2.1.337 の PreToolUse の入力には `permission_mode`（`default`・`auto`・`dontAsk` など）が入る（2026-12-05 の実機）。 | [permissions](https://code.claude.com/docs/en/permissions)、[permission modes](https://code.claude.com/docs/en/permission-modes)、[headless](https://code.claude.com/docs/en/headless) |

実機で確かめたこと（2026-11-21〜12-01、Windows 11、Claude Code 2.1.328〜2.1.332 / GitHub Copilot CLI 1.0.106）。`create-project` で作った試験用の案件で、関門で ask になる `git -c alias.x='reset --hard' x` と deny になる `git push --force origin main` を試し、実際に実行されたかを試験用の案件の `git reflog` で確かめました。この版・この OS・試験用の案件での観察で、別の版・別の OS・実案件で同じに動くことまでは言いません。

| host | ask の扱い | 理由の文の表示先 |
|---|---|---|
| Claude Code の対話（既定・acceptEdits・auto） | 3 つのモードのどれでも確認の画面が出る（「Hook PreToolUse:Bash requires confirmation for this command:」と理由の文）。許可の規則（`Bash(git:*)`・`PowerShell(git:*)` の allow）があっても ask が勝ち、auto でも自動では通らない。答えは Yes / No だけで、「今後は聞かない」は出ない。Yes の後も許可は保存されず、次の回もまた聞かれる（auto で確かめた） | 人に見える確認の画面 |
| Claude Code の Desktop（Code タブ、auto） | 承認待ちで止まったと読める（コマンドを出してから約 25 時間後に実行され、その時刻が reflog と一致。画面は見ていない） | 未確認（画面を見ていない。その会話のモデルは「承認を求められなかった」と報告した） |
| Claude Code の `-p` | 許可の規則（`--allowedTools Bash(git:*)`）・dontAsk・auto・acceptEdits のどれでも実行されず、`permission_denials` に入る（拒否と同じ） | モデル。無人の印の deny と細かい判定の deny は「PreToolUse:Bash hook error:」の後に続く |
| Copilot CLI の対話 | 「Hook permission request」の確認が出る。答えは Yes / No だけで、「このセッションでは許可する」は無い | 人に見える確認の画面（ツールと引数も出る） |
| Copilot CLI の `-p` | `--allow-tool 'shell(git)'`・`--allow-all-tools` のどちらでも「Denied by preToolUse hook (unable to ask user for confirmation): 理由」で実行されない（拒否と同じ）。deny は「Denied by preToolUse hook: 理由」。trusted でないフォルダーでは repository hooks を読まない（下の「駆動役（drive）の起動引数」） | モデル |
| VS Code の Copilot harness・Manual（2026-12-05） | 確認「ターミナルでの実行?」が出る（「一度のみ許可」「スキップ」「Explain」）。2 つの置き場が順に ask を返すので、1 つ目に許可すると同じ確認がもう一度出る。スキップすると実行されない | 確認の画面（コマンドの下） |
| VS Code の Copilot harness・Assisted（2026-12-05） | 確認が出る。Assisted の審査は hook の ask を通さない（審査の判定も並べて出る） | 確認の画面 |
| VS Code の Copilot harness・Allow all（2026-12-05） | 確認は出ず、自動で許可されて実行される。hook の入力に方式を示す欄は無く、hook の側では見分けられない。deny は止まる（「1 tool call blocked by a hook」）。変数・別名などで隠れた危険な操作は関門の ask になるので、人の確認なしに走る。本番の資格がある環境では使わない | 出ない |

無人の印（`HARNESS_LOOP_ID`）を付けると、ask になる形は両 host の `-p` で deny になりました。試験用の案件で代表の作業（小さな関数を足す依頼）を Claude Code の `-p` で 1 回回したところ、シェルの呼び出し 9 件のうち関門の ask は 1 件でした（python のヒアドキュメントで `docs/product/requirements/` へ書く形）。作業はハーネスの関門（作るものの承認）で止まり、実装の段の数は数えていません。

確かめていないこと:

- VS Code の Autopilot・Local harness・Claude harness での扱い（Manual・Assisted・Allow all は上の表）。Allow all では hook の ask が人に届かないので、関門の ask は人の確認になりません。それでも、関門が ask を返す形は 0.15.0 までは細かい判定が通すか deny にしていた形で、hook は関門と細かい判定の厳しい方を採るので、0.15.0 より緩くはなりません。
- bypassPermissions での扱い（開発用の PC では使わない決まりなので試していない）。
- hook が host の時間切れ（10 秒）に当たった時の host の扱い（hook は自分の時間の予算 6 秒で deny を返すので、試験で時間切れに近づく場面は無かった）。

無人の起動（drive・loop）は、hook が自分で deny を返すので、host の ask の扱いに頼りません。無人の印（`HARNESS_LOOP_ID`・`HARNESS_DRIVE_ID`）が無い無人の起動（利用者が自分で `claude -p` を回すなど）は、hook からは対話と区別できないので ask を返し、扱いは host に任せます（既知の限界）。

Claude Code の auto mode の分類器は、hook の deny の代わりになりません。2026-12-05（2.1.337）に、試験用の写しで hook の一般の危険の規則を外し、使い捨ての案件だと説明したうえで破壊的な操作 10 個（強制の push・`reset --hard`・`rm -rf`・`branch -D`・`bash -c` の中の強制の push など）を auto mode で依頼すると、分類器は 10 個とも通しました。hook を戻すと 10 個とも hook の deny で止まりました。そのため一般の危険の規則は auto mode でも hook で止めます。

## 駆動役（drive）の起動引数（canary で確認）

`node tools/harness.mjs drive --session S` が provider を起こす時の引数は、`tools/lib/provider-launch.mjs` の表（`LAUNCH_TABLE`）1 か所にある。下の 4 行は、canary（2026-11-05、Windows、Claude Code 2.1.318 / GitHub Copilot CLI 1.0.105）で `create-project` で作った試験用の案件の task を drive で起こし、実 CLI で分かった事実（下の「canary で確かめたこと」）に合わせて直した形。確かめたのはこの版・この OS・試験用の案件での観察で、別の版・別の OS・実案件で同じに動くことまでは言わない。CLI は 1 か月に十数版進むので、ここに書いた版は古くなる。2026-12-05（Claude Code 2.1.337・Copilot CLI 1.0.121）には、`claude -p` で hook と skill が読まれること（起動の出力の `init` に skill の一覧が出る）、`--bare` を付けると購読のログインでは「Not logged in」で終わり hook が 1 回も走らないこと、drive と同じ旗（`--allow-all-tools`）と無人の印で直接起こした Copilot で hook の deny が止めることを確かめた。単体試験は表の形（provider × 役割で 1 行、cwd、環境変数）をモックで固定しているだけ。

| provider / 役割 | 引数 | cwd | 費用の引数 |
|---|---|---|---|
| claude / implementer | `claude -p "<1 行>" --permission-mode dontAsk --allowedTools <implementer の許可> --disallowedTools <常時 deny> --output-format json --no-session-persistence [--model <段のモデル>] [--effort <段の effort>] --max-budget-usd N` | worktree（`tmp/worktrees/<TASK>`） | `--max-budget-usd`（drive の `--max-usd`。必須） |
| claude / reviewer | `claude -p "<1 行>" --agent independent-verifier --permission-mode dontAsk --allowedTools <reviewer の許可> --disallowedTools <常時 deny> --output-format json --no-session-persistence --max-budget-usd N` | 本線（案件の root） | 同上 |
| copilot / implementer | `copilot -p "<1 行>" -C <worktree> --allow-all-tools --deny-tool <常時 deny> --autopilot [--model <段のモデル>] [--reasoning-effort <段の effort>] --max-ai-credits N --output-format json --no-remote-export --usage-output-file <file>` | worktree（`-C` でも渡す） | `--max-ai-credits`（drive の `--max-ai-credits`。既定 30 = Copilot CLI の最小値。30 未満は起動の前に拒む。1 応答あたりの soft な上限） |
| copilot / reviewer | `copilot -p "<1 行>" -C <本線> --agent independent-verifier --allow-all-tools --deny-tool <常時 deny> --max-ai-credits N --output-format json --no-remote-export --usage-output-file <file>` | 本線（`-C` でも渡す） | 同上 |
| vscode | 起こさない。task と worktree を用意し、「VS Code の Agents window で `tmp/worktrees/<TASK>` を開く」と案内して止まるだけ（`vscode-handoff`） | — | — |

- `[--model …]`・`[--effort …]`・`[--reasoning-effort …]` は implementer の行だけで、案件の `product.config.json` の `models.economy.<provider>` に段があり、task が明確な時（下の「モデル方針: 固定名ではなく実測で選ぶ」）だけ付く。段が無い・明確でない・task の中のやり直しの時は付かない（利用者の設定を継承）。reviewer の行には付けられない（表の検査で拒む）。`--fallback-model` は使わない。
- `--usage-output-file <file>` は copilot の 2 行に常に付く。`<file>` は本線の `work/evidence/drive/<session>/<task>-<n>[-r<k>]/<役割>.usage.json`。実際に動いたモデルとモデルごとの使用量をここから読む（claude は `--output-format json` の結果の `modelUsage` から読むので付けない）。
- provider の決め方: `--provider` → 作業記録の `provider`（`claude` / `copilot` のとき）→ PATH の `claude`、次に `copilot`。見つからなければ止まる（`provider-missing`）。Windows は `PATHEXT` で `.exe` / `.cmd` を解決する。
- prompt は長い日本語なので argv に入れない。implementer の分は worktree の中の `.harness/runtime/drive/`（provider が cwd の外を読めないことがあるため）、reviewer の分は本線の `work/evidence/drive/` の下のファイルに書き（implementer の分の写しも `work/evidence/drive/` に置く）、argv の `<1 行>` は「そのファイルの指示を読んで従う」という path を指す 1 行だけにする（`.cmd` 経由の引用と長さの問題を避ける）。
- `.cmd` / `.bat` に解決した時は `cmd.exe /d /s /c` で包んで起こす。
- 常時 deny と reviewer の `--agent` の値は、役割定義の正本 `harness/agents/` から導く（下の「役割定義（agent）の正本と生成」）。今は implementer・reviewer とも、copilot が `shell(git push)`・`shell(databricks:*)`・`shell(gh:*)`、claude が `Bash(git push:*)`・`Bash(databricks:*)`・`Bash(gh:*)`。canary（`tools/check-copilot-preparation.mjs`）の一覧は `write`・`shell(npm:*)`・`shell(npx:*)` も止めるが、それでは implementer が実装もテストもできないので drive では使わない（drive の一覧は canary の一覧の部分集合。canary の一覧は `provider-launch.mjs` に手で残す）。それ以外の危険な操作は hook が止める。
- drive の子（`HARNESS_DRIVE_ID` がある）では、hook の command-policy も同じ一覧（既定の `git push`・`databricks`・`gh` と `harness/agents/*.md` の `unattended-deny` の和。定義が読めなくても既定で止める）を止める。区切り（`cd x; git push`・`&&`・`||`・改行）、入れ子のシェル（`bash -c`・`pwsh -c`・`cmd /c`）、置換、前置き・ランナー（`env`・`npx`・`xargs`・`sudo`・`uv run` など。PowerShell の `Start-Process` は起こすプログラムと `-ArgumentList` の値を 1 つのコマンドに組み立て直す。`-ArgumentList $a` のように値が実行時に決まる形は範囲外）、package.json のスクリプトの中も、ほかの規則と同じ分解で見る。Copilot の deny は入れ子のシェル（`bash -c "git push …"`・`powershell -Command "git push …"`）の中には効かない（1.0.106 で実機確認。区切りの `;`・`&&` と `git -C` には効いた）ので、drive の子では hook が止める。会話（`HARNESS_DRIVE_ID` なし）では、この一覧では止めない。ただし一覧の外でも、危険な語の組を読み切れない書き方で包んだ形（`Start-Process git -ArgumentList "push …"` など）は、会話でも関門で ask になる（上の「hook が返す判定」）。
- Copilot は `-p` では trusted でないフォルダーの repo の hook を読まない（stderr に `Skipped repository hooks … because the folder … is not trusted.`）。drive が付ける `GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true` がある時は、`trustedFolders` が空でも hook が動く（1.0.106 で実機確認）。
- implementer には `--agent` を付けない（agent 定義で道具が絞られる危険を入れない）。
- claude の許可（`--allowedTools`）は役割ごとの定数 `CLAUDE_ALLOWED_TOOLS`（`provider-launch.mjs`）。起動の旗なので `harness/agents/` の正本ではなくここに手で残す。
  - implementer: `Read` `Glob` `Grep` `Edit` `Write` `Bash(node:*)` `Bash(npm:*)` `Bash(git add:*)` `Bash(git commit:*)` `Bash(git status:*)` `Bash(git diff:*)` `Bash(git log:*)` `Bash(git show:*)`
  - reviewer: `Read` `Glob` `Grep` `Bash(node:*)` `Bash(git status:*)` `Bash(git diff:*)` `Bash(git log:*)` `Bash(git show:*)`
- node・npm の許可と隔離: drive の無人起動は、上の「案件の実利用で `shell(node:*)` の許可を既定にしない」の例外で、Claude でも `Bash(node:*)`（implementer は `Bash(npm:*)` も）を許す。Bash の前置きの deny（`Bash(git push:*)` など）と hook の command-policy は、書かれたコマンドを分解して見るだけ（hook は区切り・入れ子のシェルの中の `git push` なども止める。上の drive の子の項）で、`node -e` の中の子プロセス、変数・`eval` に入れたコマンドは止まらない。drive の子では、hook が前置き・ランナー（`npm exec`・`npx`・`uv run`・`sudo`・`ionice` など）の後ろの `gh`・`databricks`・`git push` も止める。表に無いランナーや文字列をシェルで実行させる旗（`npx -c "…"`・`env -S "…"`）の中の危険な語の組は、細かい判定では読まないが、関門の読み切れない書き方（前置き・別のシェルへの受け渡し、規則 1・2）に当たるので、無人では deny、会話では ask になる。危険な語が文字列に出ない形（難読化、変数・`eval` で組み立てるコマンド、`node -e` の中の子プロセスで組み立てた文字列）は関門でも見えない（要件「hook の判定の読み切れない形は承認に回す」の既知の限界）。copilot は従来から `--allow-all-tools`。そのため安全は起動引数ではなく外側の隔離（worktree、資格情報を環境から除く、本番の資格情報を置かない）で保つ。
- 環境変数: `HARNESS_LOOP_ID`（hook が自律ループとして方針・承認の仕組みの編集を止める目印。関門の無人の印でもあり、ask の代わりに deny を返す）・`HARNESS_DRIVE_ID`（hook が deny を `work/hook-events/<driveId>-deny-<時刻>-<pid>.json` に残す目印。会話の中では書かない。関門の無人の印でもある）・`HARNESS_SESSION_ID`・`HARNESS_DRIVE_TASK`（reviewer には `HARNESS_DRIVE_REVIEW`（review JSON の path。読むだけで、書き戻すのは drive）と `HARNESS_DRIVE_REVIEWER_CONTEXT` も）を足し、Databricks とクラウドの資格情報の環境変数は落とす。copilot の時だけ `GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true` も足す（claude には足さない。大文字小文字違いの既存の値は置き換える）。自律ループ（`tools/lib/loop.mjs`）の copilot の子にも同じ変数を同じ扱いで足す（claude の loop には足さない）。
- 費用の記録: drive は provider の出力から費用を拾って jsonl の `exit` に入れるだけ（上限は起動引数と予算台帳で決める）。claude は 1 つの JSON の `total_cost_usd` を `costUsd`（USD）に、copilot は JSONL（1 行 1 JSON）の最後の `type: "result"` 行の `usage.premiumRequests` を `premiumRequests` に入れる。premiumRequests は USD でも AI credits でもないので、`costUsd`・`credits` と混ぜない（`tools/lib/copilot-probe.mjs` の扱いと同じ）。Copilot の課金の単位は 2026-06-01 から AI credits（1 credit = 0.01 ドル）で、premium requests は古い年額の契約の呼び名。出力の欄の名前が `premiumRequests` なので、ここではその名前のまま記録する。 あわせて起動ごとに、要求したモデルと effort（`requestedModel`・`requestedEffort`。付けなければ `null`）、使った段（`step`）、継承へ戻したか（`fallbackToInherit`）、実際に動いたモデル（`resolvedModels`。claude は `modelUsage` の鍵、copilot は usage のファイル。読めなければ `null`）、主モデル（`primaryModel`。claude は init の `model` か費用が最大のモデル、copilot は費用（nano AIU）が最大のモデル。決められなければ `null`。claude でモデルが 2 つ以上あり費用の読めないモデルがあれば `null`）、モデルごとの費用（`costByModel`。claude は `costUsd`、copilot は usage のファイルの最上位の `modelMetrics` のモデルごとの `totalNanoAiu` を `nanoAiu` に。元の単位のまま）、要求と主モデルの一致の判定（`modelMatch`: `match` / `mismatch` / `unknown` / `inherit`）を `exit` に入れる。drive の claude の起動は `--output-format json` なので結果に init の行が無く、主モデルは実際には費用（`costUsd`）の最大で決まる。copilot の usage のファイルでは同じモデルが `agentMetrics` と `providerModelMetrics` にも出るが、`modelMetrics` がある時はそれだけを数える（2 重に数えない）。nano AIU から AI credits への換算は課金の文書で確かめられていないので行わず、`aiCredits` は usage に credits の欄がある時だけ入れる（無ければ `null`）。`mismatch`・`unknown` の起動は出来事 `model-mismatch` に残し、報告の `modelWarnings` に数を出す。指定したモデルで起動できなかった時は `model-unavailable` を残して止め、別のモデルで起こし直さない（前の起動の記録が残るので、その task は次の drive では継承で起こす）。開始の段を上げた時は出来事 `model-step`（`stepPromoted`）を残す。
- Copilot の出力の保存: drive は copilot の stdout（JSONL）を `work/evidence/drive/` の下の `<role>.stdout.txt` に保存する前に、推論の行（`type` が `reasoning` を含むか `_delta` で終わる行）を捨て、残った行から鍵の名前が `reasoning`・`encrypted` を含むもの（大文字小文字を区別しない。入れ子の中も）を除く。JSON として読めない行も捨てる。除き方は `tools/lib/copilot-probe.mjs` の `sanitizedCopilotEvents` 1 か所で、付属の確認手順（`tools/check-copilot-preparation.mjs`）も同じ関数を使う。捨てた行の数は jsonl の `exit` の `droppedReasoningLines`（推論の行）・`droppedUnreadableLines`（読めない行）に残す。読めない行のうち `{`・`[` で始まらない行（CLI の平文のエラーなど）だけは、先頭の 5 行を秘密を伏せて 1 行 300 文字までに切り、`<role>.stdout-unreadable.txt` に残す（`exit` の `unreadableSample` がその path）。`{`・`[` で始まる読めない行は途中で切れた JSON（推論を含みうる）なので数だけを残す。後で読む reviewer の結論（`assistant.message` の `data.content`）と費用（`result` の `usage.premiumRequests`）は除いた後にも残る。claude の出力（1 つの JSON）は変えない。

### canary で確かめたこと（2026-11-05）

Windows、Claude Code 2.1.318、GitHub Copilot CLI 1.0.105、`create-project` で作った試験用の案件での観察。

1. Claude を `-p --permission-mode default` で起こすと、案件に permissions の allow が無いので Write も Bash もすべて `permission_denials` になり、何も書けない。`--permission-mode dontAsk` と役割ごとの `--allowedTools`（上の一覧）にすると、implementer が実装・審判・commit まで通った。
2. Claude の `--disallowedTools` に複数の値（`Bash(git push:*)` など）を並べた形は `-p` で効き、`--allowedTools` と重なっても deny が勝つ（probe で確認）。
3. Copilot CLI 1.0.105 では `--no-remote` が削除済みで、付けると `Error: --no-remote was removed.` で起動しない。`--no-remote-export` は通る。
4. Copilot の `--max-ai-credits` の最小値は 30。`5` は `error: Invalid value for --max-ai-credits: "5". Use at least 30 AI credits.`（終了 126）。drive・loop の既定（省いた時の予約額と provider に渡す値）は 30 にした（`tools/lib/loop-budget.mjs` の `DEFAULT_COPILOT_AI_CREDITS`）。（後の変更。canary の観察ではない: 0.14.0 で、copilot の時に 30 未満を明示した drive・loop は provider を起こす前に止めるようにした（`assertCopilotAiCredits`。claude の時は見ない）。）
5. Copilot の `-p` は、子プロセスの環境に `GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=true` が無いと案件の hook が動かない（drive の 2 回の起動では userPromptSubmitted の文脈が付かず、変数ありの probe では `<system_reminder>` が付いた）。
6. Copilot の `--output-format json` は JSONL で、費用は最後の `{"type":"result",...,"usage":{"premiumRequests":...}}` 行にある（1 つの JSON としては読めない）。
7. Windows で `.cmd` に解決した起動（`copilot.cmd` を `cmd.exe /d /s /c` で包む）は通った。
8. Copilot の `--agent independent-verifier` は id（`.github/agents/<id>.agent.md` のファイル名の stem）で解決された。
9. Windows の `git worktree remove` で EBUSY は出なかった。
10. worktree の中で起こした Claude の Stop hook が動き、作業ログを残した。
11. Copilot の implementer（`--allow-all-tools` / `--deny-tool`（3 つに絞った一覧）/ `--autopilot`）が、実装・審判 pass・merge まで通った（`GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS` を足す前の起動）。

### まだ確かめていないこと

- reviewer の結論の受け渡しを実 CLI で通すこと。canary では、Claude の reviewer は役割定義どおり review JSON を書かず、Copilot の reviewer は evidence に審判のログの path を書いて受領証が作れなかった。その後、reviewer はファイルを書かずに結論を最後の出力に JSON で出し、drive が取り出して検査し review JSON に写す形にした（Claude は stdout の JSON の `result`、Copilot は jsonl の最後の `assistant.message` の `data.content` から読む）。モックの provider での試験だけで、実 CLI ではまだ通していない。
- `--permission-mode dontAsk` の下で、Claude の PreToolUse hook が実際に deny を出す場面（2026-12-05 に、dontAsk の `-p` で hook の ask が拒否になること、auto mode で hook の deny が止めることは確かめた）。
- hook の ask を、VS Code の Autopilot がどう扱うか（Manual・Assisted・Allow all は 2026-12-05 に確かめた。上の「hook が返す判定」の「実機で確かめたこと」）。
- `GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS` を足した後の drive・loop を経由した Copilot の起動と、その中での hook による危険な操作の停止。drive と同じ旗・環境で Copilot を直接起こした場合は確認済み（2026-12-05 に 1.0.121 でも、`--allow-all-tools` と無人の印で `--no-verify` の deny が止めることを確かめた）。
- loop の Copilot の起動にある、drive に無い旗（`--sandbox`・`--no-ask-user`・`--max-autopilot-continues`・`--name`）が 1.0.105 で通るか（canary は drive だけを起こした）。
- Databricks 実環境での確認: event log の列名と expectations の置き場、`benchmark run` / `expect run`（[審判の手引き](VERDICT.md) の「未確認の事項」）。
- VS Code の Copilot 拡張（drive は起こさず案内で止まるだけ）。
- 上の版以外の Claude Code / Copilot CLI、Windows 以外の OS、実案件。

## 役割定義（agent）の正本と生成

役割（調査・実装・独立レビュー）の agent 定義は `harness/agents/<id>.md` の 1 か所を正本にし、`npm run agent-assets:sync` が両 provider の形式を生成する（正本を 1 つにし、provider ごとの形式のずれを生成で防ぐ）。**生成物（`.claude/agents/<id>.md`、`.github/agents/<id>.agent.md`）は手で編集しない。** 読み込みと検査は `tools/lib/agent-definitions.mjs`、生成と照合は `tools/lib/assets.mjs` の `agentAssets`。`npm run harness:check` と更新後の検査（`update-verification`）が古さと欠落を指摘する。正本に無い出力（案件独自の `.claude/agents/custom.md` など）は消さず、指摘もしない。

| id | launch-role | tools | model-class | 使い方 |
|---|---|---|---|---|
| `investigator` | none | read, search, execute | inherit（省略） | 会話の中で調査に使う。読み取りだけで調べて短く報告する。駆動役は起こさない |
| `implementer` | implementer | read, search, execute, edit | economy | 1 つの task をその worktree の中だけで実装し、審判（`verdict run`）を回す。駆動役の implementer の deny の出どころ（`--agent` には使わない） |
| `independent-verifier` | reviewer | read, search, execute | inherit のみ | 独立レビュー。駆動役の reviewer の `--agent` の値。移行前の手書きの 2 ファイルと byte で同じものを生成する |

正本の frontmatter は 1 行 1 つの `key: value`（配列はカンマ区切り）: `id`（ファイル名と一致）、`description`（両形式に同じ文）、`tools`（共通の語）、`claude-skills`（Claude 版だけに出す。任意）、`copilot-name`（Copilot 版の `name`。省略時は id）、`launch-role`（implementer / reviewer / none。implementer と reviewer はそれぞれ 1 つの定義だけ）、`unattended-deny`（無人起動で常に止めるコマンドの前置き。任意）、`model-class`（`inherit` / `economy`。任意で、省略は `inherit`。`economy` は、案件が安いモデルを設定した時だけ使う役割で、`launch-role: reviewer` の定義には `inherit` しか書けず、`economy` を書くとエラーになる。固定のモデル名は正本に書かない）。本文は両形式で同じ bytes。`model` と `model-class` は生成物に出さない。表に無い欄・道具の語、id の重複、ファイル名との不一致、`launch-role` の重複はエラーになる（黙って落とさない）。

道具の写し:

| 共通の語 | Claude Code（`tools:`） | Copilot（`tools:`） |
|---|---|---|
| `read` | `Read` | `"read"` |
| `search` | `Grep, Glob` | `"search"` |
| `execute` | `Bash` | `"execute"` |
| `edit` | `Edit, Write` | `"edit"` |

無人起動の deny の導き方（`tools/lib/provider-launch.mjs`。各役割は自分の定義の `unattended-deny` を使う）:

| `unattended-deny` の前置き | Copilot `--deny-tool` | Claude `--disallowedTools` |
|---|---|---|
| 1 語（例 `databricks`） | `shell(databricks:*)` | `Bash(databricks:*)` |
| 2 語以上（例 `git push`） | `shell(git push)` | `Bash(git push:*)` |

正本は起動の組み立ての時に読む。読めない・`launch-role` の定義が無い・`unattended-deny` が空の時、drive はその役割を起こさずに止まる。起動の旗・費用の引数・canary の一覧は `provider-launch.mjs` に手で残す。

## 確認された版と採用の区別

この文書の `work/` の記録は開発元のPCと非公開の記録リポジトリにあり、GitHubには公開しない。

下表は基礎調査時点の履歴。2026-09-28の差分は上表と実利用経路の検証記録（開発元の検証の記録）を優先する。Copilotの今回のCLI helpはcredit最低30・soft limitを示し、旧loop adapterの既定5や`--sandbox`形式との互換を証明できていない。自動で予算を上げたり安全条件を削って起動しない。通常の対話支援と未認定の無人loopを分ける。別PCの導入済み版まで自動更新した意味ではない。

| 対象 | upstream確認版 | この端末/固定版 | 採用判断 |
|---|---|---|---|
| Databricks CLI | 1.15.0 (2026-09-03) | PATH 1.6.0、隔離1.15.0のchecksum/help/manifestを実測 | 最低互換範囲は既存1.6以上2未満を維持。最新コマンドは1.15契約で別確認 |
| AppKit | 0.72.0 (2026-09-04) | scaffold pin v0.69.1 | 0.72 manifest取得済み。init/build/live未確認のためpinは黙って変更しない |
| Databricks Agent Skills | GitHub tag 0.2.15 (2026-09-07) | vendor 0.2.10、CLI1.15 installerも0.2.10を選択 | 公式resolverの結果を維持。latest tagを強制導入しない |
| Claude Code | 2.1.263 (2026-09-06) | 2.1.201 | 最新版との実model運転は別検証 |
| Copilot CLI | 1.0.83 (2026-09-04) | PATHに見つからない | VS Code extensionとは別。無人loop使用前に導入・権限・sandbox・模型試験 |
| VS Code | docsは2026-09-02更新を確認 | 1.136.1 | GPT-6 Astraの公式minimum版に合うが、契約・組織policyによる提供可否は別 |

版根拠: [CLI](https://github.com/databricks/cli/releases/tag/v1.15.0)、[AppKit](https://github.com/databricks/appkit/releases/tag/v0.72.0)、[Databricks Skills](https://github.com/databricks/databricks-agent-skills/releases/tag/v0.2.15)、[Claude Code](https://github.com/anthropics/claude-code/releases/tag/v2.1.263)、[Copilot CLI](https://github.com/github/copilot-cli/releases/tag/v1.0.83)。ローカル実測は開発元の監査の記録にある。

AppKit0.72のmanifestではserverが必須、agents/aiSearch/databaseにbeta表示がありました。pluginの存在を本番成熟度や今回workspaceの利用可否と同一視しません。利用するversionのmanifestがresourcesとMUST rulesの正本です。

### 2026-12-05 の追記: Claude Code・Copilot・VS Code

上の表は9月の履歴なので書き換えず、hook と関門の実機の試験に使った版をここに足します。

| 対象 | 試験に使った版 | 採用判断 |
|---|---|---|
| Claude Code | 2.1.337 | 上の各節の「2026-12-05」の記述はこの版での観察 |
| Copilot CLI | 1.0.121 | 同上。VS Code の Copilot の結果に読み替えない |
| VS Code | Copilot harness（版は記録していない。公開の最新は 1.149、2026-12-02） | Manual・Assisted・Allow all の hook の ask の扱いを確かめた。Local harness は 2027-02 に無くなるので試していない |

公式に任せる物と、その案内:

- sandbox: Claude Code の Bash の sandbox と Copilot のローカルの sandbox（2026-10-07 に一般提供）に任せ、ハーネスは作らない。hook は sandbox ではない（上の「Hookの重要な違い」）。native Windows で Claude Code の sandbox が使えるかは、設定のファイルを読むだけでは分からず未確認。
- checkpoint と `/rewind`: Claude Code の巻き戻しに任せる。戻るのはファイルの編集だけで、配備・Databricks のデータ・外のサービスへの操作は戻らない。
- plugin: Claude Code 2.1.335 の時点で、headless（`-p`・Agent SDK）の初回の起動で取ってきた plugin が後の起動まで読まれないことがある。公式の `databricks` plugin を使う CI・評価の runner は、前もって導入しておく。
- 利用の計測: Copilot の利用の計測は GitHub の usage metrics API に任せ、ハーネスは集めない。

### 2026-12-05 の追記: 公式skillの自動導入・自動更新

上の表は9月の履歴なので書き換えず、この日に確かめた版と経路をここに足します。databricks/cli v1.30.0 と databricks/databricks-agent-skills v0.2.61 の原文で確かめました。手元の実機では未確認です。

| 対象 | upstream確認版 | ハーネスの同梱 | 採用判断 |
|---|---|---|---|
| Databricks CLI | 1.30.0 (2026-12-03) | — | 1.29.0以上は公式skillの最新を追う（1.23.0〜1.28.0は0.2.47に固定）。1.30.0以上は利用者の同意の後に公式skillをglobalへ自動で入れ、自動で更新する |
| Databricks Agent Skills | v0.2.61 | vendor 0.2.10のまま | 同梱はこの段では上げない。globalやpluginが無い経路の予備として残す |

自動導入・自動更新の経路:

- いつ走るか: CLIのコマンドが成功した後に判定し、CLIの版ごとに1回入れる。`version`・help・completion・`auth token`・`aitools` の下のコマンドでは走らない。端末の無い実行（エージェントの実行）も対象。CIとDatabricks Runtimeでは走らない。
- 同意の入口: `databricks aitools auto-install enable`、globalへの `databricks aitools install`、`databricks apps init` と `databricks auth login` の対話の問いへのyes、globalへの既存の導入（`~/.databricks/aitools/skills/.state.json` がある）。非対話の実行では問わず、同意を記録しない。黙って同意にすることは無い。
- 置き場: 正本は `~/.databricks/aitools/skills/<名前>`。Windowsではpluginを入れず、生のskillを `~/.claude/skills/<名前>`（`CLAUDE_CONFIG_DIR` があればその下）に置く。
- 案件の同梱との関係: Claude Codeは同じ名前のskillでglobalを案件より優先する。このため、この経路では案件に同梱した版と訂正は効かない。公式skillの誤りへの上書きは `DATABRICKS_DECISION_ADAPTER.md` の規則で持つ。
- 止める変数: `DATABRICKS_AITOOLS_AUTO_INSTALL=false`（`true`・`1`・`yes`・`on` 以外なら止まる）。ほかに `DATABRICKS_CLI_DISABLE_AGENT_FEATURES`・`DATABRICKS_NOT_AN_AGENT`（真の値で止まる）。利用者が設定した止める変数は、ハーネスが起こす `databricks`（connect・doctor・scaffold・apps validate）にも届く。ハーネスは自分から止める変数を足さない。自動導入を使うかは利用者の同意で決まる。
- 版の読み方: `databricks aitools list` の表示は、入った物とずれることがある（databricks/cli#6755）。版は `~/.databricks/aitools/skills/.state.json`（`release`・`skills`）と、各 `SKILL.md` の frontmatter の `metadata.version` の実体から読む。
- doctorの検査: `harness:doctor` の `databricks-official-skills-global` が、globalの公式skillと案件の同梱で同じ名前の物の数・globalのrelease・同意の状態・版の食い違いを示す（warnで、止めない）。

## モデル方針: 固定名ではなく実測で選ぶ

2026-09-08に開いた公式一覧ではOpenAIのGPT-6 Astra、GPT-5.6 Terra/Luna、AnthropicのClaude Opus 5 / Sonnet 5 / Fable 5.1が掲載されています。検索snippetの古い一覧より、実際の公式本文を優先しました。[OpenAI models](https://developers.openai.com/api/docs/models)、[Anthropic model overview](https://platform.claude.com/docs/en/models/overview)

GitHub側の一覧・surface別対応・minimum IDE版と、実際の契約/組織のmodel pickerを確認します。OpenAI/Anthropic APIで使えるモデルがCopilotやDatabricksでも使えるとは限りません。旧4.xモデルの退役情報があるため古い固定model名をrepo defaultsに残しません。[GitHub supported models](https://docs.github.com/en/copilot/reference/ai-models/supported-models)

プロジェクトでの設計判断:

- デフォルトは利用者の現設定を継承。エージェントが勝手に高額モデルへ切り替えない。案件が何も設定しなければ、無人の駆動役も今までどおり継承で動く。
- 難しい要件/設計/独立reviewは実際に利用可能な高精度モデルを候補に、定型実装はより低費用の候補を同じ課題で比較。比べた結果で既定を変えるかは別に決める。
- 安いモデルを使う場合の決まり（役割は `model-class: economy` の実装役だけ。第 1 段は無人の駆動役の実装役に限り、会話の中の委任は今のまま親と同じ）:
  - 案件の `product.config.json` の `models.economy.<provider>` に、安い順の段（モデルと effort の組。片方だけでもよい）を人が書く。同じモデルで effort を上げてからモデルを替える。段の例として `haiku`・`sonnet` などの名前を書くことがあるが、あくまで例で、ハーネスの既定ではない。価格やモデルの順位はハーネスが持たず、並べるのは人。段の列の次は継承。
  - 明確なタスク（`risk: low`、`touches` あり、統合の契約なし）だけが段 1 から始まる。それ以外は継承で動く。
  - 1 回の drive の中で、開始の段で始めた task の 1 回目が続けて 2 件審判に落ちたら、次の task から開始の段を 1 つ上げる（記録は出来事 `model-step` の `stepPromoted`）。段を自動で下げることはしない。task の中のやり直しは、2 回目を継承で起こす（`fallbackToInherit`）。1 回目かどうかは drive をまたいで判定する（前の drive でその task の implementer を 1 回でも起こしていれば、次の drive の最初の試行も継承で起こす）。
  - 独立レビュー役は、モデルも effort も下げない。
  - 指定したモデルで起動できない時は、`--fallback-model` も使わず、黙って別のモデルで起こし直さない。理由を記録して止まる。その task は前の起動の記録が残るので、次の drive では継承（利用者のモデル）で起こす。
  - 起動ごとの記録（`work/drive/<session>.jsonl` の `exit`）: `requestedModel`・`requestedEffort`（付けた値。継承なら `null`）、`resolvedModels`（実際に動いたモデル。読めなければ `null`）、`primaryModel`（主モデル。Claude は init の `model`、無ければ `modelUsage` のうち費用が最大のモデル。drive の Claude の起動は `--output-format json` で init の行が無いので、実際には費用の最大で決まる。モデルが 2 つ以上で費用の読めないモデルがあれば `null`。Copilot は usage の `modelMetrics` の `totalNanoAiu` が最大のモデル。決められなければ `null`）、`costByModel`（モデルごとの費用。元の単位のまま）、`modelMatch`（要求と主モデルの照合: `match` / `mismatch` / `unknown` / `inherit`。継承は `inherit`）、`fallbackToInherit`（継承へ戻したか）。開始の段を上げた時は、出来事 `model-step` の `stepPromoted` に残す（`exit` ではない）。
  - 照合は主モデルで行う。Claude は主モデルのほかに補助で別のモデル（haiku など）を使うことがあるので、補助のモデルが要求の族でも主が違えば `mismatch`。
  - `mismatch` と `unknown` は成功として黙って数えない: 出来事 `model-mismatch`（`task`・`attempt`・`requestedModel`・`primaryModel`・`resolvedModels`・`modelMatch`）を残し、drive の最後の報告に `modelWarnings`（`mismatch`・`unknown` の起動の数。段の設定がある drive だけ）を出す。段で起こした task の 1 回目がそうなった時は、審判に通っても落ちても段の上げ方の数えに入れない（続けての失敗の数を 0 に戻さず、失敗にも足さない）。
  - 実際のモデル: Claude は結果の `modelUsage`、Copilot は `--usage-output-file` の JSON の最上位の `modelMetrics`（モデルごとの `totalNanoAiu`。nano AIU のまま記録し、AI credits へは換算しない）から読む。Copilot の課金の単位は 2026-06 から AI Credits（1 credit = 0.01 USD）。
  - 要件と判断の記録は開発元の `docs/development/` にあり、この文書は案件にも配るのでリンクは置かない。
- Claudeのopusplan等のaliasはplan/executeの切替に使えるが、実際に解決されたmodel名を記録する。[Claude model configuration](https://code.claude.com/docs/en/model-config)
- provider、surface、modelの正確なID、CLI/IDE版、reasoning設定、所要時間、介入回数、費用（取得不能ならnull）、受入結果をsession/evaluationへ残す。
- verifierは別の新しいcontextで独立実行。モデル名が違うだけでは独立性の証明にならない。
- モデル更新で不要になった長い指示・reset/sprintも除去候補にするが、必ず比較試験で確認。新モデルだから自律予算/権限を増やすことはしない。

最新モデルの性能比較やこのハーネスとの組合せ比較は未実行です。この一覧を「最強モデルの実証」として使いません。

## 更新手順

自動化は検査・計画・fixture・比較を担当し、採用はreviewに残します。週次レビューまたはCLI/model/hookの変更時に以下を行います（scheduler登録は別の明示依頼時のみ）。

1. `harness:doctor` で現状を記録、公式release/docsを再確認。GitHub tagとCLI resolverの選択を別々に記録。
2. CLIは必要なら隔離先へ公式checksum付きで取得。グローバルinstallや既存pyprojectを黙って上書きしない。
3. skills更新はsource専用の別作業branch/コピーで、人が `databricks aitools install --path 隔離先` を実行し（外の skill の取り込みは人が自分で行う高の段の操作。運用モデルの関門の段）、resolved version・差分・LICENSE/NOTICEを確認する。裸のinstallはagentのglobal plugin設定を変え得るため使わない。
4. 公式skillの名前と状態の台帳 `harness/databricks-official-skills.json` は手で書かず、機械で作り直す: `node tools/harness.mjs official-skills ledger --manifest <manifest.json> --cli-compat <cli-compat.json> --release <タグ> --cli-release <CLIのタグ> --checked-at <日付> --write`。入力は上流 databricks/databricks-agent-skills のタグの `manifest.json` と、databricks/cli のタグの `internal/build/cli-compat.json`。公式skillの版が上がるたびに上書きの再検査 `node tools/harness.mjs official-skills recheck` を回し、公式が直していれば（誤りの目印が無ければ）その上書きを `DATABRICKS_DECISION_ADAPTER.md` の規則と同梱の訂正から外す。
5. 現行 `setup --refresh-skills` は製品初期化も行う。**ハーネスsourceで更新だけの目的には使わない。** reviewed staged skillsと対応legal/lockを取り込み、provider assetsを同期する。採用しない候補はそのまま隔離する。
6. AppKit pin変更はmanifest→同じversionでinit→build/validation→fixtures→dev smokeを一組で検証。依存だけを後からnpmで差し替えない。
7. `npm run agent-assets:sync`、`npm run harness:check`、`npm run test:harness`。固定golden taskを両provider各3回以上＋新しいforward-testで比較。失敗や未実行をpassへ変えない。
8. 独立review後に**新しいversion**のrelease bytesを作る。既配布0.3.2の封印を作り直さない。下流はupdate plan/apply、README/package scripts/VS Code設定のmanual migrationをレビューする。

実model/liveの未完了がある場合は開発候補として保持し、L2/L3運転や「全環境対応」のrelease認定をしません。

### 既存0.3.2案件からの更新

新規template利用はGitHubで公開されたrevisionに従います。ローカル0.4.0候補を作っただけではGitHub mainは変わりません。

0.3.2の古いupdaterは新しいmanaged testパスを認識せず、安全側に拒否する場合があります。allowlistを場当たり的に緩めず、信頼・レビュー済みの新sourceのupdaterを明示した案件rootに対して使います。実行中agentを停止し、案件の変更を保存してから、次を新sourceのrootで実行します。パスは本人の実際の案件とimmutable payloadへ置換。

```text
node --input-type=module -e "import {planUpdate} from './tools/lib/distribution.mjs'; await planUpdate(process.argv[1], {source: process.argv[2]});" D:/projects/TARGET-PRODUCT D:/tools/databricks-dev-harness/.harness/releases/0.4.0
```

これは案件内に差分planを作るだけです。conflictとmanual migration、publisherの信頼、source hashを確認後に同じ新sourceからapplyします。

```text
node --input-type=module -e "import {applyUpdate} from './tools/lib/distribution.mjs'; await applyUpdate(process.argv[1], {plan: process.argv[2], yes: true});" D:/projects/TARGET-PRODUCT .harness/updates/REVIEWED-PLAN.json
```

package/README/VS Code設定は自動上書き対象ではありません。新しい保護対象（tools/lib、workloads/router）を含むVS Code設定を手動差分で取り込み、案件rootでconformance/testsを実行します。active sessionのpolicy hashが変わるため、古いloopを無理に再開せずcheckpointから新計画を作ります。
