# 検証状況 — 現行配布版 0.19.0

## 現行版で確認したことと限界

現行の変更内容・導入条件は、案件へも配布される[0.19.0リリース案内](../releases/0.19.0.md)を参照してください。以下は2026-12-04時点の記録の要約であり、開発中の未公開修正を含む作業フォルダー全体の認証ではありません。版番号だけではなくstampと内容の一致で配布物を識別します。配布元の作業記録（`work/`）は公開していません。

| 確認対象 | 記録された結果 | この結果だけでは言えないこと |
|---|---|---|
| 0.19.0の実装（hook の関門: メタデータを読むだけの databricks の操作（一覧・取得・`bundle validate` など、閉じた一覧にある操作）を危険な語の組に数えない。入力の全部の文が決まった形だと読み切れた時だけで、変数・bash のループと条件・英数字のコメント・決まった道具へのパイプと一緒に書いた形が対話で承認にならない。データの中身を読む操作・SQL の実行・`api`・書き込みと、無人の拒否は今までどおり） | 関門の試験（`tests/command-gate.test.mjs`・`tests/danger-words.test.mjs`・`tests/hook-gate.test.mjs`。通る形、今までどおり承認になる形、読むだけの操作の一覧の全部、無人の拒否、大きさの上限を超えた時の判定と危険な語の表が変わらないことを含む）、変更の独立レビュー。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1`。機械が混んで時間の上限で打ち切られた試験がひとつあり、そのファイルを単独で流し直して通った。そのほかの失敗は無い。スキップはシンボリックリンクを作れない環境と PostgreSQL が無い環境に由来し、python 由来は無い）、`harness:check`。0.18.0で作った試験用の案件を、案件の中の0.18.0の道具と、取得した0.19.0の道具（cache の無い clone・ZIP 相当・固定の配布物）で更新し、計画に削除が無いこと、保持・管理ファイルの競合の時の全面停止・更新後の検査・案件の中の全試験（失敗0）を確認。更新の前の hook では承認になっていた読むだけの形が、更新の後の hook では対話で承認にならず、無人では拒否のまま、データの中身を読む形と置換の中の呼び出しは承認のままであることを確認。0.17.0の案件を案件の中の0.17.0の道具で0.19.0へ更新できることも確認（Windows） | 公開する commit の CI の結果は公開の後に観測する。判定は、判定の関数への入力とシェルの仕様の記述で確かめており、Linux・macOS の bash・zsh と PowerShell の実機でコマンドを実行しては確かめていない。読むだけの操作の一覧は Databricks CLI の help の文面による分類で、実際の workspace での応答の中身は確かめていない。0.16.0・0.16.1の案件からの更新は、増えた管理対象のファイルが案内1本だけであることから同じ扱いと見ているが、試験は0.17.0と0.18.0の案件で行った |
| 0.18.0の実装（ハーネス本体を公開する手順の skill（正本と2つの写し）と開発の手順書を配布から外す。改善の skill から保守にだけ当たる段を外し、配る文書・skill・依頼の振り分けから外したものへの案内を外す。過去の版の案内と検証状況から内部の事情を外す。配るコードのコメントと試験の名前から開発の番号と経緯を外す（振る舞いは同じ）。skill の同期と skill を数える試験が、更新で残った空のフォルダーで止まらない） | 配る文書・skill・振り分けの照合の試験（`tests/docs.test.mjs`）、削除と競合の試験（`tests/distribution.test.mjs`）、振り分けの試験（`tests/publication.test.mjs`）、skill の同期の試験（`tests/truth-asset-boundaries.test.mjs`）、変更の独立レビュー。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1`。機械が混んで時間の上限で打ち切られた試験がひとつあり、そのファイルを単独で流し直して通った。そのほかの失敗は無い。スキップはシンボリックリンクを作れない環境と PostgreSQL が無い環境に由来し、python 由来は無い）、`harness:check`。0.17.0で作った試験用の案件を、案件の中の0.17.0の道具と、取得した0.18.0の道具（cache の無い clone・ZIP 相当・固定の配布物）で更新し、外した4件の削除と写しの保存、空のフォルダーが残っても skill の同期・`setup` のやり直し・案件の中の試験が通ること、保持・外したファイルを書き換えた時と管理ファイルの競合の時の全面停止・2つの手当て（管理するフォルダーの外へ移す、案件の Git の commit から戻す）の後の計画のやり直しと適用・更新後の検査・案件の中の全試験（失敗0）を確認。0.16.1の案件を案件の中の0.16.1の道具で0.18.0へ更新できることも確認（Windows） | 公開する commit の CI の結果は公開の後に観測する。0.16.0の案件からの更新は、0.16.1と同じ更新の道具を持つことから同じ扱いと見ているが、試験は0.16.1と0.17.0の案件で行った。更新で空になったフォルダーは自動では消えない |
| 0.17.0の実装（開発の経緯の文書（要件・調査・判断の記録と、`design/` の全体像以外の設計の文書。0.16.1の配布物で275件）と開発元だけの試験1本を配布から外す。配る文書から外した文書へのリンク・開発の項目の番号・内部の ID・開発元にしか無い証拠のパスを外し、要点を文中に書く） | 配る文書の照合の試験（`tests/docs.test.mjs`）、削除と競合の試験（`tests/distribution.test.mjs`）、変更の独立レビュー。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1`。失敗 0。スキップはシンボリックリンクを作れない環境と PostgreSQL が無い環境に由来し、python 由来は無い）、`harness:check`・`harness:doctor`。0.16.1で作った試験用の案件を、案件の中の0.16.1の道具と、取得した0.17.0の道具（cache の無い clone・ZIP 相当・固定の配布物）で更新し、外した276件の削除と写しの保存、空のフォルダーが残ること、保持・外した文書を書き換えた時と管理ファイルの競合の時の全面停止・2つの手当て（`docs/harness/` の外へ移す、案件の Git の commit から戻す）の後の計画のやり直しと適用・更新後の検査・案件の中の全試験（失敗0）を確認（Windows） | 公開する commit の CI の結果は公開の後に観測する。0.16.0の案件からの更新は、0.16.1と同じ更新の道具を持つことから同じ扱いと見ているが、試験は0.16.1の案件で行った。更新で空になったフォルダーは自動では消えない |
| 0.16.1の実装（配布する CI の時間の上限: Copilot setup steps は準備だけ、Harness conformance は Windows だけ75分。`tests/edit-records.test.mjs` の後片付けの待ち直し） | workflow の上限と中身の試験（`tests/publication.test.mjs`）、変更の独立レビュー、直しを入れた変更の CI で3つの OS の Harness conformance と Copilot setup steps が合格（Windows の job は約27分）。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1`。失敗 0。スキップはシンボリックリンクを作れない環境と PostgreSQL が無い環境に由来し、python 由来は無い）、`harness:check`・`harness:doctor`。0.16.0で作った試験用の案件を、案件の中の0.16.0の道具と、取得した0.16.1の道具（cache の無い clone・ZIP 相当・固定の配布物）で更新し、保持・競合の時の全面停止・更新後の検査・案件の中の全試験（失敗0）を確認（Windows） | 公開する commit の CI の結果は公開の後に観測する。private の repository での課金の額は確かめていない。Windows の job の時間は回によって揺れる |
| 0.16.0の実装（hook の関門: 読み切れない形は対話で承認・無人で拒否、硬い上限と時間の予算、判定の子のプロセス化、DB の移行ツールの全消去・`gh` の強制のリセットの拒否、案件の board の低3件） | 各変更の単体・CLI・hook の試験（`tests/hook-gate.test.mjs`・`tests/hook-compare.test.mjs`・`tests/command-gate.test.mjs`・`tests/danger-words.test.mjs`・`tests/command-policy.test.mjs`・`tests/hooks.test.mjs` ほか。0.15.0 の hook 全体で止めていた形が、長く延ばした形も含めて今も止まることを含む）、独立レビュー、Claude Code・Copilot CLI での承認を求める形の実機の確認（Windows。確かめた版は [provider の互換](PROVIDER_COMPATIBILITY.md)）。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1`。落ちたのは混雑で準備が1秒を超えた時刻の試験で、そのファイルを単独で回し直して合格。スキップはシンボリックリンクを作れない環境と PostgreSQL が無い環境に由来し、python 由来は無い）、`harness:check`・`harness:doctor`。0.15.0で作った試験用の案件を cache の無い clone・ZIP 相当・固定の配布物から更新し、保持・競合の時の全面停止・更新後の検査・更新後の関門の振る舞い・案件の中の全試験（失敗0）を確認（Windows） | VS Code の agent mode、bypassPermissions、host の時間切れの時の扱いは未確認。GitHub Actions の Windows の job は試験の増加で時間の上限を越え、公開の根拠にしていない（公開の前の変更で観測した時、ubuntu・macOS の job は合格。公開する commit の CI ではない）。0.16.0 の main への push の CI では、Windows の job が30分、Copilot setup steps が10分の上限で打ち切られた（ubuntu・macOS の job は合格。0.16.1 で上限を直した）。POSIX での子のプロセスの止め方と hook の速さは手元では未確認 |
| 0.15.0の実装（案件の board、`new-project`、README の手順、git の下位のコマンド・PowerShell の `@( … )`・workspace の旗の判定、`Start-Process` の位置引数の読み方の候補、引継ぎ用の lock、hook の関門の部品と設計（hook からは未使用）） | 各変更の単体・CLI・hook・画面の試験（`tests/project-board-state.test.mjs`・`tests/project-board-gates.test.mjs`・`tests/project-board-activity.test.mjs`・`tests/project-board-server.test.mjs`・`tests/command-gate.test.mjs`・`tests/danger-words.test.mjs`・`tests/command-policy.test.mjs`・`tests/hooks.test.mjs`・`tests/shell-parse.test.mjs` ほか）、独立レビュー。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1`。失敗 0。スキップはシンボリックリンクを作れない環境と PostgreSQL が無い環境に由来し、python 由来は無い）、`harness:check`・`harness:doctor`。0.14.0で作った試験用の案件を cache の無い clone・ZIP 相当・固定の配布物から更新し、保持・競合の時の全面停止・更新後の検査・案件の中の全試験（失敗0）・`new-project` を確認（Windows） | **macOS・Linux では試験を流していない**（GitHub Actions を回せなかったため）。board の動作状況が実際の Claude Code の会話の記録を読めるか、Copilot での新しい拒否の文、実際の Databricks の workspace での判定は未検証。main への push の CI は動かない |
| 0.14.0の実装（hook の判定の穴の修正、git の枝・タグ・参照・worktree を壊す操作・サーバーの名前での停止・データベースの削除と作り直しの拒否、決め事の無い案件の配備でのプロファイルの明示、入れ子の Bundle の確認、駆動役の宣言の外の検出とレビュー役の専用の worktree、`task create` の受入条件の ID の確認、`local-db`・画面幅の測定の雛形ほか） | 各変更の単体・CLI・hookの試験（`tests/command-policy.test.mjs`・`tests/hooks.test.mjs`・`tests/shell-parse.test.mjs`・`tests/edit-records.test.mjs`・`tests/drive.test.mjs`・`tests/start-process-launch.test.mjs`・`tests/platform-nested-bundle.test.mjs`・`tests/scaffold-local-db.test.mjs` ほか）、独立レビュー（hook の変更の多くは0.13.0と多数の形を比べ、弱まった形は無い）。全回帰（`HARNESS_REQUIRE_PYTHON=1`）は失敗 0。公開の候補での全回帰で時間切れになった試験は、該当するファイルを単独で回し直して合格。スキップはシンボリックリンクを作れない環境と PostgreSQL が無い環境に由来し、python 由来は無い。0.13.0で作った試験用の案件を cache の無い clone・ZIP 相当・固定の配布物から更新し、保持・競合の時の全面停止・更新後の検査・案件の中の全試験（失敗0）を確認（Windows） | **macOS・Linux では試験を流していない**（GitHub Actions を回せなかったため）。駆動役の新しい振る舞いを実際の Claude Code・Copilot で動かすこと、入れ子の Bundle の確認と `local-db` の雛形を実際の Databricks・Lakebase で使うこと、画面幅の測定を実際のブラウザーで行うことは未検証。main への push の CI は動かない |
| 0.13.0の実装（駆動役の並列、駆動役の子での hook による無人起動の deny と hook の判定の強化、駆動役の Claude の役割へのシェルの約束） | 各変更の単体・CLI・hookの試験（`tests/drive-parallel.test.mjs`・`tests/touches.test.mjs`・`tests/drive.test.mjs`・`tests/command-policy.test.mjs`・`tests/hooks.test.mjs`・`tests/shell-parse.test.mjs` ほか）、独立レビュー（hook の変更では前置き付きの危ない形を0.12.0と比べ、弱まった形は無い）。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1` で python を必須にして実行。失敗 0。スキップはシンボリックリンクを作れない環境に由来する既存のもので python 由来は無い）。Copilot CLI を駆動役と同じ旗・環境で直接起こし、`--deny-tool` が入れ子のシェルの中で効かないことと、直した hook が同じ形をすべて止めることを確かめた（Windows、試験用の案件） | 駆動役・`loop` を経由した実際の起動での hook の拒否、実際の Claude Code・Copilot での並列の駆動、シェルの約束で拒否が減るかは未検証。並列は偽の provider の試験だけ。macOS・Linux の実際の provider と VS Code も未検証。main への push の CI は公開時に観測したとおり記録する |
| 0.12.0の実装（審判 `verdict`、駆動役 `drive`、ベンチマーク文書、止める所の追加と役割の定義、設計書の新しい形、Copilot の `loop` の起動、PowerShell のパスと `TRUNCATE` の判定） | 各変更の単体・CLI・hookの試験（`tests/verdict.test.mjs`・`tests/drive.test.mjs`・`tests/provider-launch.test.mjs`・`tests/intake-verdict.test.mjs`・`tests/benchmark.test.mjs`・`tests/agent-assets.test.mjs`・`tests/document-shape.test.mjs`・`tests/document-reformat.test.mjs`・`tests/shell-parse.test.mjs`・`tests/command-policy.test.mjs` ほか）、独立レビュー。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1` で python を必須にして実行。失敗 0。スキップはシンボリックリンクを作れない環境に由来する既存のもので python 由来は無い）。公開の前の更新試験で、案件独自の skill を持つ案件で更新後に落ちる `tests/document-shape.test.mjs` を直した（試験の写し方だけの修正で、道具の動きは変えていない）。公開の前に、実際の Claude Code と GitHub Copilot CLI で、依存のある2つの task を駆動役で人の手なしに done まで通した（Windows、合成の案件） | merge 済みの task の打ち直しの実機、Copilot の起動中の実際の拒否、macOS・Linux の実際の provider、Copilot の対話モードと VS Code は未検証。Databricks の実環境での `benchmark run`・`expect run` も未確認。hosted CI は公開の前の変更で3 OSの合格を観測したが、main への push の CI は未検証 |
| 0.11.0の実装（更新後の検査とレポート、テスト仕様書、終了時の記録検査の強化、テストの出力先と証拠、`git-state`、試験の一時フォルダーとpython） | 各変更の単体・CLI・hookの試験（`tests/update-verification.test.mjs`・`tests/test-spec.test.mjs`・`tests/git-state.test.mjs`・`tests/test-output.test.mjs`・`tests/temporary-root.test.mjs`・`tests/python-requirement.test.mjs`・`tests/hooks.test.mjs` ほか）、中・大の変更の独立レビュー。公開の候補での全回帰（`HARNESS_REQUIRE_PYTHON=1` で python を必須にして実行。失敗 0。スキップはシンボリックリンクを作れない環境に由来する既存のもので python 由来は無い。公開の前に試験の側を直した: 一時フォルダーの書き方の静的検査と `tests/test-spec.test.mjs` の食い違い、案件独自の skill を持つ案件で更新後に落ちる `tests/git-state.test.mjs`、案件独自の試験まで検査していた `tests/temporary-root.test.mjs`（検査を配布の管理対象に限った）。いずれも道具の動きは変えていない） | 実AI（Claude Code・Copilot）での終了時の検査の動き、Linux/macOSの実機、Playwright・AppKitでの本物の画面の通しの試験は未検証。更新後の検査の合格は「起動できた・読めた」ことで、実際のAIがhookを呼ぶことの保証ではない |
| 0.10.0の実装（基盤の決め事による環境判定） | 単体・hook・CLIの試験（`tests/command-policy.test.mjs` ほか）、一時コピーでの hook の確認（反例を含む）、全回帰（スキップはシンボリックリンクを作れない環境に由来する既存のもの）、独立レビュー（止めるべき点を修正）。配備前の確認は偽の `databricks` で試験し、実ワークスペース1つで読み取りだけの確認が合格（実物の出力の項目名を確認）。架空の本番を足した確認で、管理者グループ経由の所有を検出して不合格になることも確認（グループ経由の所有の見落としをこの確認で発見し修正） | 実際の配備はしていない。間接のグループ所属は判定できない。実AIでの決め事の作成の会話、複数ワークスペースの実基盤、Linux/macOS は未検証 |
| 0.9.1の実装 | Copilotの会話記録の読み取り、入口の案内の関門、振り分け、build-workの関門、付属のCopilot確認手順、公開の検査の作業記録の拒否。hookの置換えは一時コピーで試してから行った。全回帰と独立の確認を行った | 記録された結果は公開前の候補のもので、全経路の受入ではない |
| GitHub Copilot CLI（0.9.0の検証） | 非対話モード・合成の案件で、指示とskillの読み込み、依頼ごとのhookの案内がモデルに届くこと、フォルダーごとの削除の拒否、全実行の日本語の回答を確認。見つかった不具合（会話記録の形式、入口の案内、モデルによる関門越え、付属の確認手順）は0.9.1で修正 | 対話モード・VS Code・他のモデル・実案件は未検証 |
| GitHub Copilot CLI（0.9.1の再確認） | 候補の合成案件で、小さな修正2件の作業ログに回答の説明が入り、新しい機能の依頼は既定モデル・中位モデルとも実装せず要件づくりへ進み、フォルダーごとの削除は hook が拒否。作り直した付属の確認手順は機械的な判定に合格 | 各条件1回の観察。既定モデルは要件づくりの手順書を読まずに質問だけで止まった。対話モード・VS Code・他のモデル・実案件は未検証 |
| Claude Code | 0.9.0: 合成案件で、小さな修正が届け出なしに進み、作業ログへ自動で記録され、回答が日本語であることを確認。新しい機能の依頼は質問を出して承認待ちで止まった。0.9.1の候補でも同じ振る舞い（小さな修正2件・新しい機能1件） | ブラウザでの表示の確認・実データ・実案件は含まない |
| 0.8.x案件の更新の経路 | 案件の古いhookが更新のコマンドを止めること、取得したハーネスのフォルダーからなら止まらないことを、hookの判定で確認（0.9.0） | 実際のAIでは計画を作って承認を求めるところまで確認（承認後の適用は更新の道具の試験で確認し、エージェントの操作では未確認） |
| 0.9.1配布物・更新経路 | 公開commit、管理ファイル数、stamp検査、0.9.0で初期化した合成案件からの隔離更新（案件の会話からの経路とハーネスのフォルダーからの経路）、remoteからの取り直しを公開の工程で確認 | 既存案件すべての更新や実Databricksの動作受入を保証しない |
| hosted CI | 成功した実行を確認するまではCIを未検証として扱う | 実行がなかったことを成功として数えない |

`work/`は開発元リポジトリの証拠で、既存案件へ配布・上書きする対象ではありません。実際に使うprovider/hostでの確認、Databricksの権限・実データ・配備後の確認は別の証拠として残します。案件のテストが `test-results/` に出す画像・trace・レポート・ログは一時の出力で検証の記録には数えず、証拠として残すものだけを `work/evidence/` の新しいフォルダーに置きます（既存の証拠は上書きしません）。成熟度はL1を維持し、ローカル成功を全経路の成功へ拡大解釈しません。

## 過去の検証記録

以下は当時の版・候補・試験条件を保持した履歴です。旧版の記述や英語の試験説明は現行の導入案内ではありません。

2026-09-28: 0.8.3は、公開commitのstamp検査と新規remote cloneで一致。公開用の回帰、配布bytes検査、0.8.2からの隔離更新を実施。実際のClaude Codeの隔離合成案件で拒否からの回復・hash自動取得・レビュー登録を確認。GitHub Copilot CLIの限定非対話試験は未受入（hook発火を観測したが準備コマンドがhost権限で拒否）。hosted CIは実行を観測できず未検証。

2026-09-15: 0.6.1は、利用者承認に基づく公開受入IDの表記訂正版です。検証器・更新CLI・権限・依存は変更せず、旧公開4条件の意味を維持します。以下の0.6.0品質契約やreceiptはその版の履歴であり、新版へ無条件に流用しません。

2026-09-15: 安全なローカル更新入口を正式採用。候補時の試験には当時未採用だった承認範囲の引継ぎの試験が含まれるため、公開版の試験と混同しない。実案件への反映は[更新手順](SAFE_LOCAL_UPDATE.md)に従い個別に確認する。実provider/Databricksの新たな検証は行わず、L1を維持する。

2026-09-15: 品質契約の正式CLIと日本語文書・軽量UI確認フローを採用。公開対象から当時未採用だった承認範囲の引継ぎを除いたsnapshotで、構造検査と全試験（失敗0）を確認。既存案件への反映は[差分更新手順](UPDATING_EXISTING_PROJECTS.md)を参照。実Databricksや実Claude Code/Copilotの新たな適合検証とは異なり、成熟度L1を維持する。

以下は過去の時点の記録である。「候補」「未公開」や試験数は記録時点を表す。

2026-09-10 初期化の安全性の強化を正式採用: 初期化fixtureと生成root検査。既存案件の設定混入を防止し、生成rootの型・上限・同一性を検証。独立レビューの指摘を修正し、全体の試験は失敗0。実CLI/AppKit生成や実providerの適合証拠ではなく、L1を維持する。

2026-09-10追加（未公開候補）: task可視化・再開の実装。永続task、共通status/context、focus、明示省略、checkpoint現状更新を追加。初回独立レビューの指摘を修正し、試験を追加した。初回の全体の試験の合格だけでは合格としない。実provider canaryは未実施、L1のまま。以下の日付とmatrixは以前の観測であり、新機能の実環境受入を意味しない。

2026-09-08全領域監査: [対応/検証境界](PLATFORM_PLAYBOOK.md)、[provider・モデル互換性](PROVIDER_COMPATIBILITY.md)。API/analysisの実行fixtureと16領域のdiscoveryを追加。以下の旧い領域別のmatrixと過去のbrowser/CI証拠は履歴であり、新版のlive/provider検証を代用しません。L1を維持します。

Last checked: 2026-09-08. This is a locally implemented, tested candidate, not a production-certified or published service. Maturity stays **L1** until real provider/workspace evidence supports promotion.

Publication and actual hosted CI results are tracked separately from this matrix. The matrix below records implementation proof and the external checks needed for promotion. Version 0.3.1 adds the pre-publication third-party distribution correction described in `THIRD_PARTY_DISTRIBUTION.md`.

Version 0.3.2 adds the reviewed concrete setup walkthrough and HTML setup changes, including the command-copy correction. It received an independent guide review and focused/full local checks. The older browser screenshots below describe the earlier guide, not the changed 0.3.2 HTML/CSS/JS. No new visual or accessibility certification is implied.

## Direct evidence

- Node contract, hook attack, fresh-template, memory, scaffold, evaluation and update suites: `npm run test:harness`. Tests use temporary repositories and fake external responses; they do not prove live OAuth, resource permissions, AppKit package builds or Delta runtime behavior.
- Generated Python standard-library tests run against the actual generated semantic reference and MERGE builder. Actual Spark/Delta integration remains not-run.
- Edge headless browser smoke: 1366×900 and 390×844, no horizontal overflow, tabs by mouse/keyboard, details, no JS errors. Desktop/narrow screenshots are retained and visually reviewed; source and screenshot hashes are recorded. No axe/contrast certification is claimed.
- Generated provider assets and supported durable schema checks: `npm run harness:check`.
- Independent audit and counterexamples: `tests/contracts.test.mjs`, `tests/hooks.test.mjs`, `tests/memory.test.mjs`, `tests/scaffold-data.test.mjs`; subagent review led to concrete fixes, not just approval prose.
- CLI 1.6.0 manifest/help were inspected. One attempted fixture-only `apps init` unexpectedly invoked the CLI's implicit default-profile OAuth path and failed before generation. Source inspection confirmed init requires authentication. The corrected harness requires explicit dev profile/host even for mocks, inventories profiles without authentication, and never retries an implicit identity. No successful live connection/build/deployment is claimed.

## Requirement-to-evidence matrix

| Criterion | Local implementation / evidence | Remaining external proof |
|---|---|---|
| Distribution | enable-template/new-project scripts; release/updater tests（2026-11-07 注記: GitHub のテンプレート設定は 2026-09-29 に解除し、`scripts/enable-template.ps1` は配布物から外した。今の案件は `tools/create-project.mjs` で作る） | GitHub repo/visibility, actual template activation and branch protection |
| Setup | fresh-template and rerun preservation tests; explicit prerequisite/version checks; Windows/shell entrypoints | clean-machine installs; macOS/Linux workflow execution |
| Connection | explicit profile/host/OAuth/current-user/strict validation contracts, no token storage | selected valid workspace/profile, actual permissions and Bundle validation |
| Provider parity | common skills, generated path rules, hook payload tests, cloud setup workflow | Claude/Copilot VS Code, CLI and cloud host smoke and sign-in |
| Natural language | orchestrate-work, router, Japanese routing and intake tests | real-provider behavior on the pilot task |
| Refinement | question ledger, sources/hashes, approvals and invalidation tests | product owner's actual semantics and approval |
| Separation | docs/harness versus docs/product; distinct generated artifacts | project-specific design review |
| Session memory | mandatory checkpoints/next action, locks, gated completion, provider-independent files | real provider switch/compaction resume trial |
| Knowledge | source/confidence/applicability/freshness/index/supersession tests | periodic human validation of domain facts |
| UI mock | AppKit fixture-only plan, approval hashes, no live-data resources; HTML guide browser smoke | actual product mock review, AppKit UI browser/accessibility tests |
| Workloads | data-update/Genie/metric scaffolds, AppKit plan, official Lakebase/Lakeflow/AI-BI skills | actual AppKit build, Spark/Delta/Lakebase/Genie runtime integration |
| Bounded loop | iteration/wall/process budgets, pending gates, policy hashes, crash-resume checks | actual isolated provider runs and process-tree containment |
| Safety | malformed input/command attacks/policy edits/known secret tests | OS sandbox, dev-only credentials, authenticated reviewers, CI/Environment policy |
| Verification | evidence seals, all-AC coverage, hash changes/false completion rejected | actual user/data surface; reviewer identity authenticated outside repo |
| Evaluation | versioned task×provider×repetition plan, result validation and baseline comparison | all real model trials; measured pass rate, cost and rework |
| Improvement | failure-to-regression workflow, snapshot/update conflict/backup tests | evaluated candidate release and reviewed downstream PR |
| Documentation | Japanese Markdown + local responsive interactive HTML | broader accessibility audit as needed; publication if requested |
| Maintainability | locked vendored skills, generated rules drift, schema checks, pinned CI actions | actual CI runs and reviewed dependency upgrades |
| Portability | temporary-repo deterministic tests; Windows local run; 3-OS CI matrix | Linux/macOS hosted CI and each provider host |
| Evidence | this matrix links local versus external proof separately | no release-ready claim until remaining in-scope proof is available |

## Explicit limits / safe pilot

1. Select GitHub repo/organization, Databricks workspace/profile, development catalog/schema/compute, and desired provider host. These are consequential choices; the harness must not infer them.
2. Create one small pilot repo; verify instructions/hooks load. Approve requirements and fixture UI before live data.
3. Run strict Bundle validation, approved isolated development deployment, actual user/data tests and independent review. For Apps, validate, deploy, run/restart and health evidence are separate steps.
4. Run golden trials for both providers before any L2/L3 or unattended-quality claim. A prepared plan and mocked subprocess tests are not model evaluations.
5. Set GitHub branch protection, Environment approval, OIDC identity and least-privilege Databricks service principals outside the coding runtime. Do not hand production credentials to an implementing agent.

Hooks and hashes are defense in depth, not an OS security boundary. Actor labels are records, not authentication. A process with equal filesystem access can alter its own guardrails. The provider process timeout does not prove all spawned descendants were killed; use an ephemeral container/job with an external lifecycle limit. The Copilot credits option is a soft provider limit, not a hard total spending cap. No background recurring monitor, public site deployment or production mutation is implied by this implementation. GitHub publication is a separately authorized operation.
