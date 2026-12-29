// hookが止めるコマンドの判定（本番・破壊的な操作・権限の回避）。規則は、実行されるプログラムごとに当てる
// （grep や git commit の文言に含まれる文字列では止めない）。安全の境界（sandbox）ではなく、自然な書き方の誤操作を止める。
// 本番を守る最終的な仕組みは、Databricksの権限（開発用の資格情報に本番の権限を持たせない）と本番の手順（release-work）。
// 意図的な難読化（語の途中の引用符、変数に入れたコマンド、eval、スクリプトファイル、SDK）は判定できない。
// インラインのコード（python -c など）は、中の文字列のSQLだけを見る。
import { dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { cdArguments, cdTarget, cygdrivePath, detachedOuterPlaces, flagValues, parentScope, parseCommands, pathShell, programName, requote, RUN_PREFIX, RUN_SUBCOMMAND, shellPaths, takesValue } from './shell-parse.mjs';

const NO_BYPASS = '止められた操作を、別のコマンド・API・スクリプトで行ったり、利用者に代わりに実行してもらったりして回避しないでください。';
// 行を分けると、端末の種類によっては別のコマンドとして読まれる（シェルが分からない端末は、すべての書き方で判定する）。
const ONE_LINE = '行を分けずに1行で書いてください。';
const REASON = {
  appsDeploy: 'Databricks Appsの配備は、dev環境だけを明示したBundleの配備をエージェントが実行できます（例: databricks apps deploy -t dev --profile 開発用、または databricks bundle deploy -t dev --profile 開発用 の後に databricks bundle run アプリの資源名 -t dev --profile 開発用）。アプリ名を指定する直接の配備（APIを含む）、--source-code-path や --json による配備、本番や配備先を指定しない・重ねて指定する配備は利用者の判断が必要です。' + ONE_LINE + NO_BYPASS,
  bundleDeploy: '本番、または配備先を指定しない・重ねて指定するBundleの配備は利用者の判断が必要です。dev環境へは -t dev だけを指定し、開発用のプロファイルを明示してください（例: databricks bundle deploy -t dev --profile 開発用。本番らしいプロファイル・変数・環境変数の上書きも止めます）。' + ONE_LINE + NO_BYPASS,
  // 基盤の決め事が無い案件で、dev だけの配備・実行にプロファイルの明示が無い時。
  deployProfile: '基盤の決め事（platform.config.json）が無い案件でも、Bundleの配備・実行（bundle deploy / sync / run、apps deploy）にはプロファイルの明示が必要です。端末に残った既定のプロファイルや環境変数がどのワークスペースを指すかを、hookは確かめられないためです。開発用のプロファイルを付けて書き直してください（例: databricks bundle deploy -t dev --profile 開発用。前に DATABRICKS_CONFIG_PROFILE=開発用 を置く形も明示と数えます。空の値は数えません）。基盤の決め事を作ると、配備先は名前ではなく環境の役割で判定されます（docs/harness/operations/PLATFORM_RULES.md）。' + ONE_LINE + NO_BYPASS,
  bundleRun: 'Bundleのジョブ・パイプライン・アプリの実行は、dev環境だけを明示した場合にエージェントが行えます（例: databricks bundle run 資源名 -t dev --profile 開発用）。本番、または配備先を指定しない・重ねて指定する実行は利用者の判断が必要です。' + ONE_LINE + NO_BYPASS,
  cloudDelete: 'クラウドのストレージ（S3・GCS・Azure Blob など）の再帰的な削除やバケット・コンテナーの削除は、戻せないため利用者の判断が必要です。対象・影響・戻し方を説明し、判断を仰いでください。' + NO_BYPASS,
  bundleDestroy: 'Bundleの破棄や、既存のリソースとの紐付けの変更は利用者の判断が必要な操作です。影響と戻し方を説明し、判断を仰いでください。' + NO_BYPASS,
  fullRefresh: 'パイプラインの完全な再処理（full refresh）は、ストリーミングの状態を消してデータを失うことがあるため、利用者の判断が必要です。影響と戻し方を説明し、判断を仰いでください。' + NO_BYPASS,
  // 止まるのは旗を付けた行だけ。人が打つのは hook が止めていない旗の無い行（CLI の確認に人が答える）なので、NO_BYPASS と食い違わない。
  deployApproval: '配備の確認を飛ばす旗（--auto-approve・--force・--force-lock）を付けた配備（bundle deploy・apps deploy・pipelines deploy）は、資源の削除・作り直しや権限の取り消し、別の枝・ほかの人の配備の上書きを、人が読まないまま進めるため、利用者の判断が必要です。旗を外した同じ1行を実行してください（旗の無い dev への配備は今までどおり実行できます）。CLI が確認を求めて止まったら（--auto-approve が飛ばす確認）、その出力と databricks bundle plan -t 配備先 --profile プロファイル の結果（何が消え・作り直され・取り消されるか）を利用者に見せてください。消えて困る物が設定に無いだけなら、設定に足してやり直します。それでも進める時は、利用者が自分の対話できる端末で、旗の無い同じ1行を打って CLI の確認に答えます。--force・--force-lock が飛ばすのは問いではなく検査で、旗の無い行は誤りで終わります。その時は原因を直してください: 枝の誤りは Bundle の設定の枝と今の枝を合わせる、workspace 側で書き換えられたという誤りは書き換えられた物を利用者に見せる、ロックの誤りは進行中の配備が終わるのを待ち、誰の配備かを利用者に確かめる。原因を直せない時に旗を付けて進めるかは、利用者が決めて自分で行います（AI は旗を付けた行を実行せず、その写しを利用者に打ってもらうことも頼まない）。' + NO_BYPASS,
  delete: 'Databricks上のリソース（カタログ・スキーマ・テーブル・ボリューム・ファイル・アプリ・ジョブ・パイプライン・シークレットなど）の削除は、戻せないため利用者の判断が必要です。対象・影響・戻し方を説明し、判断を仰いでください。' + NO_BYPASS,
  recursive: 'フォルダーごとの削除（rm -r・Remove-Item -Recurse・rd /s・find -delete など）は、対象と戻し方を確認する別の手順が必要です。依存関係やビルドの出力は削除せず、npm ci やビルドのやり直しなど、作り直すコマンドを使ってください。' + NO_BYPASS,
  permissions: '権限・所有者の変更（grants・permissions・ACL・グループの所属・owner）は、影響の範囲を確認したうえで利用者の判断が必要です。' + NO_BYPASS,
  stop: 'アプリ・SQLウェアハウス・パイプラインの停止や、ジョブの一括の取り消しは、使っている人に影響するため利用者の判断が必要です。' + NO_BYPASS,
  serverStop: 'port やプログラム名で探したプロセスの強制終了（pkill・killall・kill-port・fuser -k・taskkill /IM・Stop-Process -Name、lsof などで探した PID への kill）は、利用者が確認中のサーバーやほかの作業のプロセスまで止めるため、利用者の判断が必要です。試験のサーバーは別の port で起動し、自分が起動したプロセスは起動した時に控えた PID（$! など）で止めてください（例: kill 12345・taskkill /PID 12345・Stop-Process -Id 12345）。port がふさがっている時は、何が動いているかを読み取りで調べ、止める必要があれば対象・影響を説明して利用者の判断を仰いでください。' + NO_BYPASS,
  databaseDrop: 'データベースの削除（dropdb・mysqladmin drop）は、利用者が確認中のデータを戻せない形で消すため、利用者の判断が必要です。試験には別の名前の試験用のデータベースを作り、接続先に明示してください。消す必要がある時は、対象・影響・戻し方を説明して利用者の判断を仰いでください。' + NO_BYPASS,
  // ORM・フレームワークの作り直し。接続先は環境変数・設定ファイルで決まり、コマンドからは見分けられないので、名前を問わず止める。
  databaseReset: 'データベース全体を消す・空にする・すべての移行を戻すコマンド（prisma migrate reset・rails db:drop / db:reset・dotnet ef database drop・manage.py flush・flyway clean など）は、接続先が環境変数や設定ファイルで決まり、利用者が確認中のデータを戻せない形で消すことがあるため、利用者の判断が必要です。試験には別の名前の試験用のデータベースを作り、移行の適用（prisma migrate deploy・rails db:migrate・manage.py migrate など）と seed で用意し、接続先を明示してください。消す必要がある時は、対象・影響・戻し方を説明して利用者の判断を仰いでください。' + NO_BYPASS,
  prodScoped: '本番らしい配備先・プロファイル・接続先で、Databricksの状態を変える操作は利用者の判断が必要です。調べるだけなら get・list などの読み取りを使ってください。' + NO_BYPASS,
  sql: 'データの削除（DROP・TRUNCATE・条件の無い DELETE / UPDATE・列の削除）や権限・所有者・行フィルター・マスクの変更は、影響と戻し方を確認した上で利用者の判断が必要です。行を指定した DELETE / UPDATE は止めません。' + NO_BYPASS,
  git: '破壊的なGit操作（強制push・reset --hard・clean -f・作業中の変更の一括の破棄・stashの削除・ブランチの強制削除・ブランチの上書き・参照・タグ・reflog・到達できないcommitの削除・worktreeの強制削除）は通常の作業では実行しません。壊さない代替を調べ、無理なら影響・戻し方・必要な判断を説明してください。' + NO_BYPASS,
  prodScript: '本番向けの配備スクリプトは利用者の判断が必要です。' + NO_BYPASS,
  bypass: '権限確認の回避、エンコードされたコマンド、中身の見えない動的実行は使えません。',
  gitHooks: 'Gitのhook（コミット前・送信前などの検査）を飛ばす操作（--no-verify・commit / am の -n、core.hooksPath の差し替え・削除）は使えません。検査が失敗したら原因を直し、旗を付けずに実行し直してください。検査そのものを変える必要があれば、理由を説明して利用者の判断を仰いでください。' + NO_BYPASS,
  clusterStart: 'クラスターの起動・作成・設定の変更（databricks clusters start / create / edit / restart / resize と同じREST）は、費用と数分の起動の待ちがあるため止めています。サーバーレス（サーバーレスのSQLウェアハウス・ジョブ・ノートブック）で足りるならそれを使い、クラスターが要るなら利用者に確かめてください。開発の環境で許す時は、利用者が基盤の決め事（platform.config.json）の開発・試験の環境に agentMayStartCluster: true を書き、コマンドに本番らしくない開発用のプロファイル（--profile 名前）を明示します。' + NO_BYPASS,
  packageJson: 'package.json を JSON として読めないため、スクリプトの中身（Databricksの配備などを含むか）を確かめられず、スクリプトの実行を止めました。package.json を直してください。' + NO_BYPASS,
  scriptNesting: 'package.json のスクリプトが循環しているか、npm run などの入れ子が深すぎる（3段まで）ため、中身を確かめられず止めました。' + NO_BYPASS,
  scriptPlaces: '場所の候補（cd の行き先を確かめられない場所や、popd・cd - で戻りうる場所）が多く、スクリプトを実行する場所の候補が多すぎるため、中身を確かめられず止めました。cd を減らすか、--prefix で場所を明示してください。' + NO_BYPASS,
  // workspace の旗の行き先を確かめられない時。
  workspacePlaces: 'workspace の旗（npm -w・--workspaces、pnpm --filter・-r、yarn workspace・workspaces foreach、bun --filter など）が選ぶ場所を、workspaces の宣言（package.json の workspaces・pnpm-workspace.yaml）から確かめられない（名前が合わない・宣言が無い・読めない・apps/** のような複雑な glob・多すぎる）ため、中身を確かめられず止めました。workspace の場所を --prefix（pnpm は -C、yarn・bun は --cwd）で明示してください。' + NO_BYPASS,
  scriptExpansion: 'スクリプトの展開が多すぎる（入れ子の npm run などを呼ぶ場所ごとに展開し直す中身が、1回の判定で確かめられる量を超えた）ため、中身を確かめ切れず止めました。呼び出しを減らすか、cd - や $INIT_CWD のような行き先の分からない移動を減らしてください。' + NO_BYPASS,
  unattendedDeny: '無人の drive では git push・gh・databricks（役割の定義の unattended-deny）を実行できません（無人起動の deny）。送信・公開・Databricks の操作は、drive の外で人が行います。作業は worktree の中の変更と commit までにしてください。' + NO_BYPASS,
};
// package.json のスクリプトを展開して止めた時の前置き。
const scriptReason = (name, reason) => `package.json のスクリプト「${name}」の中身で判定しました。${reason}`;

const prodLike = value => /(?:^|[-_.\s=:/])(?:prod|production|prd|live|stg|staging)(?:$|[-_.\d\s/:])/i.test(String(value));
// PowerShell 5 の書き方でエスケープしたJSON（{\"a\":1}）も読めるようにする。
const unescapeJson = text => String(text ?? '').replace(/\\"/g, '"');

// ---- SQL ----
const SQL_START = /^\s*(?:select|insert|update|delete|drop|truncate|grant|revoke|alter|create|merge|vacuum|with|replace|upsert|optimize|comment)\b/i;
// SQLの文の形の TRUNCATE（TRUNCATE [TABLE|ONLY] 表名）。表名は空白と - 以外で始まるトークン（変数・置換の書き方 $T・%T%・:tbl・@T・!T!・#T も含む）。
// オプション（truncate -s 0 app.log の -s）、パスの区切りを含むもの（pytest -k truncate tests/）、
// リダイレクト（npm test -- truncate > out.txt、2>&1、&> out.txt）は表名とみなさない。数字で始まる表名（TRUNCATE 2orders）は表名とみなす。
// ファイル名・テスト名の一部（truncate-slug.test.mjs、scripts/truncate.py、--test-name-pattern "truncate"）は TRUNCATE の後に空白と表名が無いので当たらない。
const TRUNCATE_STATEMENT = /\bTRUNCATE\s+(?:TABLE\s+|ONLY\s+)?(?![\w.-]*[/\\])(?!\d*[<>]|&>)[^\s<>-]/i;
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlcmd', 'spark-sql', 'beeline', 'trino', 'presto', 'snowsql', 'bq', 'clickhouse-client', 'clickhouse', 'cockroach', 'invoke-sqlcmd', 'dbsqlcli', 'sqlite3', 'duckdb']);
function sqlStatements(texts) {
  const statements = [];
  for (const text of texts) {
    const body = String(text ?? '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
    let current = '', quote = null;
    for (const character of body) {
      if (quote) { if (character === quote) quote = null; current += character; continue; }
      if (character === "'" || character === '"') quote = character;
      if (character === ';') { statements.push(current); current = ''; continue; }
      current += character;
    }
    statements.push(current);
  }
  return statements.map(statement => statement.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
// WITH（共通テーブル式）で始まる文は、かっこの外にある最初の SELECT / INSERT / UPDATE / DELETE / MERGE からを本体として読む。
function mainStatement(statement) {
  if (!/^WITH\b/i.test(statement)) return statement;
  let depth = 0, quote = null;
  for (let index = 4; index < statement.length; index += 1) {
    const character = statement[index];
    if (quote) { if (character === quote) quote = null; continue; }
    if (character === "'" || character === '"' || character === '`') { quote = character; continue; }
    if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    else if (depth === 0 && /[\s)]/.test(statement[index - 1]) && /^(?:SELECT|INSERT|UPDATE|DELETE|MERGE)\b/i.test(statement.slice(index, index + 7))) return statement.slice(index);
  }
  return statement;
}
export function sqlViolation(texts) {
  for (const statement of sqlStatements(texts).map(mainStatement)) {
    if (/^(?:DROP|TRUNCATE)\s/i.test(statement)) return REASON.sql;
    if (/^DELETE\s+FROM\b/i.test(statement) && !/\bWHERE\b/i.test(statement)) return REASON.sql;
    if (/^UPDATE\s+\S+(?:\s+(?:AS\s+)?\w+)?\s+SET\b/i.test(statement) && !/\bWHERE\b/i.test(statement)) return REASON.sql;
    if (/^(?:GRANT|REVOKE)\s/i.test(statement) || /^ALTER\s.*\bOWNER\s+TO\b/i.test(statement) || /^ALTER\s+(?:ROLE|USER)\b/i.test(statement) || /^ALTER\s.*\b(?:SET|DROP)\s+(?:ROW\s+FILTER|MASK)\b/i.test(statement)) return REASON.sql;
    if (/^ALTER\s+TABLE\b.*\bDROP\s+(?:IF\s+EXISTS\s+)?(?:COLUMNS?|PARTITIONS?|CONSTRAINT)\b/i.test(statement) || /^VACUUM\b.*\bRETAIN\s+0\b/i.test(statement)) return REASON.sql;
  }
  return null;
}
// パイプの前のコマンドが渡すSQL（echo "…" | psql、here-string、ヒアドキュメント）。
const pipedSql = command => command.pipedFrom ? [command.pipedFrom.raw, ...command.pipedFrom.args, command.pipedFrom.heredoc ?? ''] : [];

// ---- Databricks CLI ----
const DATABRICKS_VALUED = /^(?:-t|--target|-p|--profile|--var|-o|--output|--log-level|--log-file|--log-format|--timeout|--json|-e|--environment|--key|--source-code-path|--mode|--host|--warehouse|--warehouse-id|--catalog|--schema|--name|--owner|--file|--path|--job-id|--run-id|--pipeline-id|--project|--branch|--limit|--page-token|--filter)$/i;
// 読み取りの操作。これより後ろの語は操作の名前ではなく引数とみなす。
const READ_ACTION = /^(?:list|get|get-[\w-]+|list-[\w-]+|export|export-dir|describe|status|search|show|summary|validate|ls|cat|tail|whoami|version|help|current-user|me|query|tools)$/;
// 配備の確認を飛ばす旗。Databricks CLI v1.33.0 の原文: cmd/bundle/deploy.go:36-41（--force・--force-lock・--auto-approve）、
// cmd/apps/deploy_bundle.go:74-79（同じ 3 つ）、cmd/pipelines/deploy.go:32-34（--force-lock・--auto-approve）。
// --auto-approve は資源の削除・作り直しと grants の取り消しの確認（対話の問い）を飛ばす。--force は Git の枝の検査と workspace 側の変更の検査、
// --force-lock は配備のロックの検査（ほかの配備が進行中でも割り込む）を飛ばす（この 2 つは問いが無く、旗なしでは誤りで終わる）。3 つとも短い形・環境変数の形は無い。
// 値つきは bool として読まれる: =false・=0・=f は旗が無いのと同じなので止めない。=true・=1・値が空・読めない値は止める。
const DEPLOY_SKIP_FLAG = /^--(?:auto-approve|force|force-lock)(?:=(?!(?:0|f|false)$).*)?$/i;
function databricksContext(command) {
  const { args, env } = command, words = [];
  const separator = args.indexOf('--');
  for (let index = 0; index < (separator < 0 ? args.length : separator); index += 1) {
    const token = args[index];
    if (token.startsWith('-')) { if (DATABRICKS_VALUED.test(token)) index += 1; continue; }
    words.push(token.toLowerCase());
  }
  // 配備の確認を飛ばす旗の判定だけに使う読み方（scan）。-- で止めない: CLI（pflag）は値を取る旗の直後の語を、-- でも値として読む
  // （--log-file -- --auto-approve は「ログの先 = --、auto-approve = true」）。配備の動詞は位置の引数を取らないので、-- の後ろも旗として数える。
  // 値を取る旗の値として読んだ語は含めない（--var --force の --force は値）。
  // loose[i]: words[i] が、値を取るかどうか分からない旗（= が無く、DATABRICKS_VALUED にも無い。-c abc・--progress-format json・--select x など）の
  // 直後の語で、その旗の値かもしれない時に true。CLI（cobra の stripFlags）は知らない旗の次の語を値として飛ばして動詞を探す。--debug は真偽の旗。
  const scan = { words: [], flags: [], loose: [] };
  for (let index = 0, afterFlag = false; index < args.length; index += 1) {
    const token = args[index];
    if (token.startsWith('-')) {
      scan.flags.push(token);
      if (DATABRICKS_VALUED.test(token)) { index += 1; afterFlag = false; } else afterFlag = !token.includes('=') && !/^--debug$/i.test(token);
      continue;
    }
    scan.words.push(token.toLowerCase()); scan.loose.push(afterFlag); afterFlag = false;
  }
  // 操作の名前（例: tables delete、account groups patch）。読み取りの操作の後ろは含めない。
  const path = [];
  for (const word of words.slice(0, 4)) { path.push(word); if (path.length >= 2 && READ_ACTION.test(word)) break; }
  const targets = flagValues(args, 't', 'target');
  if (env.DATABRICKS_BUNDLE_TARGET !== undefined) targets.push(env.DATABRICKS_BUNDLE_TARGET);
  const profiles = flagValues(args, 'p', 'profile');
  if (env.DATABRICKS_CONFIG_PROFILE !== undefined) profiles.push(env.DATABRICKS_CONFIG_PROFILE);
  // プロファイルの明示として数えるのは -- より前の旗だけ（-- の後ろはジョブ・アプリへ渡す引数）。本番らしさの判定は profiles 全体で行う。
  const explicitProfiles = flagValues(separator < 0 ? args : args.slice(0, separator), 'p', 'profile');
  if (env.DATABRICKS_CONFIG_PROFILE !== undefined) explicitProfiles.push(env.DATABRICKS_CONFIG_PROFILE);
  const vars = flagValues(args, null, 'var').concat(Object.entries(env).filter(([key]) => /^BUNDLE_VAR_/i.test(key)).map(([key, value]) => `${key}=${value}`));
  // 接続先を直接変える環境変数は、どのworkspaceか判定できないものとして扱う。
  const unknownWorkspace = Object.keys(env).some(key => /^DATABRICKS_(?:HOST|TOKEN|CLIENT_ID|CLIENT_SECRET|CONFIG_FILE|ACCOUNT_ID|AUTH_TYPE|AZURE_\w+|GOOGLE_\w+)$|^ARM_(?:CLIENT_ID|CLIENT_SECRET|TENANT_ID)$/i.test(key)) || flagValues(args, null, 'host').length > 0;
  return {
    words, scan, path, targets, profiles, explicitProfiles, vars, unknownWorkspace,
    json: unescapeJson(flagValues(args, null, 'json').join('\n')),
    passthrough: separator < 0 ? [] : args.slice(separator + 1),
  };
}
// 配備の動詞（bundle|apps|pipelines の次が deploy）かを、語の位置に頼らずに見る。旗の値かもしれない語（scan.loose）は、
// 値として飛ばす読みと語として数える読みの両方を試し、どちらかで配備になれば配備とみなす（止める側に倒す）。
// 値でありえない語は飛ばさないので、bundle run deploy（資源の名前が deploy）や bundle run job -- deploy は配備と読まない。
function scanIsDeploy({ words, loose }) {
  const walk = (index, stage) => {
    if (index >= words.length) return false;
    const hit = stage === 0 ? /^(?:bundle|apps|pipelines)$/.test(words[index]) : words[index] === 'deploy';
    if (hit && (stage === 1 || walk(index + 1, 1))) return true;
    return loose[index] && walk(index + 1, stage);
  };
  return walk(0, 0);
}
function bundleModeAppsDeploy(args) {
  let positional = 0;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (/^(?:-t|--target|-p|--profile|--var|-o|--output|--log-level|--log-file|--log-format|--timeout)$/i.test(token)) { index += 1; continue; }
    if (/^-[tp]\S+$/.test(token) || /^--(?:target|profile|var|output|log-level|log-file|log-format|timeout)=/i.test(token)) continue;
    if (/^(?:--debug|--no-wait|--help|-h)$/i.test(token)) continue;
    if (token.startsWith('-')) return false;
    positional += 1;
    if (positional > 2) return false; // apps deploy の後にアプリ名などを書いた
  }
  return true;
}
const MUTATING = /^(?:create|create-[\w-]+|update|update-[\w-]+|delete|delete-[\w-]+|set|set-[\w-]+|put|put-[\w-]+|patch|post|run-now|submit|start|start-update|stop|restart|deploy|reset|import|import-dir|upload|cp|mv|rm|mkdir|mkdirs|write|cancel|cancel-all-runs|repair-run|bind|unbind|destroy|run|sync|grant|revoke|install|uninstall|edit|approve|reject|transition-stage|rotate)$/;
const DELETING = /^(?:delete|delete-[\w-]+|destroy|purge|permanent-delete|remove-[\w-]+)$/;
function isPermissionChange(path, context, args) {
  const [group, action] = path;
  return path.some(word => /^(?:set-permissions|update-permissions|put-acl|delete-acl)$/.test(word)) ||
    (group === 'grants' && /^(?:update|set)$/.test(action ?? '')) ||
    (group === 'permissions' && /^(?:set|update)$/.test(action ?? '')) ||
    (/^(?:groups|users|service-principals|account|workspace-assignment)$/.test(group ?? '') && path.some(word => /^(?:patch|update|set)$/.test(word))) ||
    // 所有者の変更（schemas update --owner、catalogs update の JSON の owner など）。
    (path.some(word => /^update/.test(word)) && (args.some(token => /^--(?:new-)?owner(?:=|$)/i.test(token)) || /"(?:new_)?owner"\s*:/i.test(context.json)));
}
// ---- クラスターの起動 ----
// 費用と起動の待ちがある操作。暗黙に計算資源を起こす他のコマンド（jobs run-now・warehouses start など）は対象外。
const CLUSTER_ACTION = /^(?:start|create|edit|restart|resize)$/;
const CLUSTER_API = /\/api\/2\.\d\/clusters\/(?:start|create|edit|restart|resize)(?:$|[/?])/;
// 許すのは、決め事が読めて、本番でない環境の1つ以上で agentMayStartCluster が true で、本番らしくないプロファイルを明示し、接続先を差し替えない時だけ。
// 決め事が無い案件（ハーネス本体を含む）・読めない・欄が無い・false は止める（決め事が無い時の従来の名前の判定は配備・実行だけ。クラスターには使わない）。
// プロファイルが実際にどのワークスペースを指すかは見ない（.databrickscfg を読まない。名前の簡易な照合）。
function clusterStartViolation(context, platform) {
  if (!platform || platform.status !== 'ok' || !platform.rules) return REASON.clusterStart;
  const permitted = platform.rules.environments.some(environment => environment.role !== 'production' && environment.rules?.agentMayStartCluster === true);
  if (!permitted || !context.profiles.length || context.profiles.some(profile => !String(profile).trim() || prodLike(profile)) || context.targets.some(prodLike) || context.unknownWorkspace) return REASON.clusterStart;
  return null;
}
// REST のパスを正規化した形の並び（接続先・クエリ・# を除き、先頭の / をそろえ、連続の / を畳み、末尾の / を除き、小文字にする）。
// . と .. は、畳んだ形と畳まない形の両方を返す（どちらかに当たれば止める。送った先がどちらで解釈されても抜けない）。
// %XX（st%61rt、clusters%2Fstart、..%2F）は、戻さない形・1回戻した形・2回戻した形（%252F）のそれぞれに同じ正規化を当てる。
// 戻すのは正しい %XX だけ（%zz などの壊れた並びはそのまま。decodeURIComponent のように全体を諦めない）。
const percentDecode = text => text.replace(/%([0-9a-f]{2})/gi, (match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
function normalizeApiPaths(path) {
  const raw = String(path ?? '').trim(), forms = [raw];
  for (let round = 0; round < 2; round += 1) { const next = percentDecode(forms.at(-1)); if (next === forms.at(-1)) break; forms.push(next); }
  const targets = [];
  for (const form of forms) {
    let target = form.toLowerCase().replace(/^https?:\/\/[^/?#]*/, '');
    const query = target.search(/[?#]/);
    if (query >= 0) target = target.slice(0, query);
    const collapsed = `/${target}`.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
    const resolved = posix.normalize(collapsed).replace(/\/+$/, '') || '/';
    targets.push(collapsed, resolved);
  }
  return [...new Set(targets)];
}
// clusterAllowed: クラスターの起動を決め事で許した後に、ほかの判定（権限・削除・停止など）だけを当てる時に true。
function apiPathViolation(method, path, body = '', { clusterAllowed = false } = {}) {
  const targets = normalizeApiPaths(path), matches = pattern => targets.some(target => pattern.test(target));
  if (method === 'delete') return REASON.delete;
  if (!/^(?:post|put|patch)$/.test(method)) return null;
  // クラスターの起動・作成・変更。databricks api の時は、呼び出し側が決め事で判定し直す（curl などは常に止める）。
  if (!clusterAllowed && matches(CLUSTER_API)) return REASON.clusterStart;
  if (matches(/\/permissions(?:$|[/?])|\/grants(?:$|[/?])|\/scim\/v2\/|\/acls(?:$|[/?])|\/acls\/(?:put|delete)/) || /"(?:new_)?owner"\s*:/i.test(body)) return REASON.permissions;
  if (matches(/\/(?:delete|permanent-delete|remove)(?:$|[/?])|\/scopes\/delete/)) return REASON.delete;
  if (matches(/\/(?:stop|cancel-all)(?:$|[/?])/)) return REASON.stop;
  if (matches(/\/apps\/[^/]+\/deployments/)) return REASON.appsDeploy;
  if (/"full_refresh(?:_selection)?"\s*:\s*(?:true|\[\s*")/i.test(body)) return REASON.fullRefresh;
  return sqlViolation([...body.matchAll(/"statement"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map(match => match[1].replace(/\\n/g, '\n')));
}
// 配備・実行の操作の種類（bundle deploy / sync / run、apps deploy）。それ以外は null。
function deployActionOf(group, action) {
  if (group === 'apps' && action === 'deploy') return 'apps-deploy';
  if (group === 'bundle' && ['deploy', 'sync'].includes(action)) return 'deploy';
  if (group === 'bundle' && action === 'run') return 'run';
  return null;
}
// 基盤の決め事（tools/lib/platform.mjs）がある案件の判定。配備先の名前ではなく、対応する環境の役割と規則で決める。
// これまでの拒否（本番らしいプロファイル・変数、接続先の差し替え、重ねた配備先、直接の配備）は決め事では解除しない。
function platformDeployViolation(command, context, deployAction, platform) {
  const legacy = deployAction === 'apps-deploy' ? REASON.appsDeploy : deployAction === 'run' ? REASON.bundleRun : REASON.bundleDeploy;
  if (platform.status !== 'ok') return platform.reasons.invalid;
  if (context.profiles.some(prodLike) || context.vars.some(prodLike) || context.unknownWorkspace || context.targets.length !== 1) return legacy;
  // 空の値（--profile ""・--profile=・空の前置き）は明示と数えない（決め事の無い案件と同じ数え方）。
  if (!explicitProfile(context.explicitProfiles)) return platform.reasons.profile;
  if (deployAction === 'apps-deploy' && !bundleModeAppsDeploy(command.args)) return REASON.appsDeploy;
  const decision = platform.targetDecision(platform.rules, context.targets[0], deployAction === 'run' ? 'run' : 'deploy');
  return decision.allow ? null : decision.reason;
}
// 決め事が無い案件で、従来の名前の判定（dev の 1 つだけ・本番らしい値なし）で通る配備・実行に、プロファイルの明示を求める。
// 明示と数えるのは -- より前の --profile・-p の値と、前に置いた DATABRICKS_CONFIG_PROFILE=値（databricksContext の explicitProfiles）。
// 空の値と、変数・置換を参照する値（$X・${X}・$env:X・$(…)・バッククォート・%X%）は、どのプロファイルか hook が分からないので数えない。
const literalProfile = profile => { const value = String(profile ?? '').trim(); return value !== '' && !/[$`]|%[^%\s]*%/.test(value); };
const explicitProfile = profiles => profiles.length > 0 && profiles.every(literalProfile);
const withoutRulesDeploy = context => explicitProfile(context.explicitProfiles) ? null : REASON.deployProfile;
function databricksViolation(command, options = {}) {
  const context = databricksContext(command), { path } = context, [group, action] = path;
  const devOnly = context.targets.length === 1 && context.targets[0].toLowerCase() === 'dev' && !context.profiles.some(prodLike) && !context.vars.some(prodLike) && !context.unknownWorkspace;
  const prodScoped = context.targets.some(prodLike) || context.profiles.some(prodLike) || context.unknownWorkspace;
  if (command.args.some(token => /^--full-refresh/i.test(token)) || /"full_refresh(?:_selection)?"\s*:\s*(?:true|\[\s*")/i.test(context.json)) return REASON.fullRefresh;
  // 配備の確認を飛ばす旗は、決め事の有無・配備先にかかわらず同じ理由で止める（決め事の分岐より前。旗の値として読んだ語は見ない）。
  // 動詞と旗は -- で止めない読み方（scan）で見る。-- が値として食べられる形（--log-file -- …）と、
  // 動詞の前に値つきの旗を書いた形（--progress-format json bundle deploy …、bundle -c abc deploy …）で抜けないため。
  if (scanIsDeploy(context.scan) && context.scan.flags.some(token => DEPLOY_SKIP_FLAG.test(token))) return REASON.deployApproval;
  const deployAction = deployActionOf(group, action);
  // 決め事がある（または読めない）案件: 役割と規則で判断する。無い案件: 配備先の名前（dev）で判断し、プロファイルの明示も求める。
  if (deployAction && options.platform && options.platform.status !== 'absent') return platformDeployViolation(command, context, deployAction, options.platform);
  if (group === 'apps' && action === 'deploy') return devOnly && bundleModeAppsDeploy(command.args) ? withoutRulesDeploy(context) : REASON.appsDeploy;
  if (group === 'bundle') {
    if (action === 'destroy' || (action === 'deployment' && /^(?:bind|unbind)$/.test(context.words[2] ?? ''))) return REASON.bundleDestroy;
    if (['deploy', 'sync'].includes(action)) return devOnly ? withoutRulesDeploy(context) : REASON.bundleDeploy;
    if (action === 'run') return devOnly ? withoutRulesDeploy(context) : REASON.bundleRun;
    return null;
  }
  if (group === 'clusters' && CLUSTER_ACTION.test(action ?? '')) { const reason = clusterStartViolation(context, options.platform); if (reason) return reason; }
  if (group === 'api') {
    const method = action ?? '', apiPath = context.words[2] ?? '';
    let reason = apiPathViolation(method, apiPath, context.json);
    // クラスターとして許した後も、ほかの判定（権限・削除・停止・Appsの配備・SQL）を当てる。
    if (reason === REASON.clusterStart) reason = clusterStartViolation(context, options.platform) ?? apiPathViolation(method, apiPath, context.json, { clusterAllowed: true });
    if (reason) return reason;
  }
  if (path.some(word => DELETING.test(word))) return REASON.delete;
  if ((group === 'fs' || group === 'workspace') && action === 'rm' && (command.args.some(token => /^-[a-z]{0,3}r[a-z]{0,3}$/i.test(token) || /^--recursive(?:=true)?$/i.test(token)))) return REASON.recursive;
  if (isPermissionChange(path, context, command.args)) return REASON.permissions;
  if ((/^(?:apps|warehouses|pipelines)$/.test(group ?? '') && action === 'stop') || (group === 'jobs' && action === 'cancel-all-runs')) return REASON.stop;
  // SQLの本文: api の statement、psql・sql の -- の後、ヒアドキュメント、aitools tools query などの引数、パイプで渡した文。
  const statements = [...context.json.matchAll(/"statement"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map(match => match[1].replace(/\\n/g, '\n'));
  // aitools tools query などは、コメント・USE・SET で始まる文も含めて、空白を含む引数をSQLとして読む。
  const queryLike = context.words.slice(0, 5).includes('query');
  statements.push(...command.args.filter(token => SQL_START.test(token) || (queryLike && /\s/.test(token))));
  if (group === 'psql' || group === 'sql') statements.push(...context.passthrough, command.heredoc ?? '', ...pipedSql(command));
  const sql = sqlViolation(statements); if (sql) return sql;
  if (prodScoped && path.some(word => MUTATING.test(word))) return REASON.prodScoped;
  return null;
}

// ---- Git ----
// hook（pre-commit・pre-push など）を飛ばせるサブコマンドと、短い -n が --no-verify の意味になるもの（git am -h で確認: -n, --no-verify）。
const HOOK_SUBCOMMANDS = new Set(['commit', 'push', 'merge', 'pull', 'am', 'rebase']);
const SHORT_NO_VERIFY = new Set(['commit', 'am']);
// 値を取る短いオプション（まとめ書きの中でここに来たら、残りの文字は値）。S と u は値をくっつけて書く任意の値なので、次の語は読み飛ばさない。
const SHORT_VALUED = 'mFcCt', SHORT_ATTACHED = 'Su';
const GIT_LONG_VALUED = /^--(?:message|file|author|date|template|reuse-message|reedit-message|fixup|squash|cleanup|trailer|pathspec-from-file|exec|strategy|strategy-option|onto|gpg-sign)$/;
const HOOKS_PATH = /^core\.hookspath(?:=|$)/i;
// コマンドの環境変数で core.hooksPath を差し替える形（GIT_CONFIG_PARAMETERS、GIT_CONFIG_KEY_n）。
const hooksPathFromEnv = (env = {}) => Object.entries(env).some(([key, value]) => (/^GIT_CONFIG_PARAMETERS$/i.test(key) && /core\.hookspath/i.test(String(value))) || (/^GIT_CONFIG_KEY_\d+$/i.test(key) && /^\s*core\.hookspath\s*$/i.test(String(value))));
function noVerifyViolation(sub, rest) {
  if (!HOOK_SUBCOMMANDS.has(sub)) return false;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '--') break;
    if (/^--no-veri(?:fy?)?$/.test(token)) return true;
    if (GIT_LONG_VALUED.test(token) || (sub !== 'commit' && sub !== 'am' && /^-[mFX]$/.test(token)) || /^-x$/.test(token)) { index += 1; continue; }
    if (!SHORT_NO_VERIFY.has(sub) || !/^-[A-Za-z]+$/.test(token)) continue;
    // まとめ書き（-anm）は左から読む。n が出たら hook を飛ばす。値を取る文字が出たら、そこから後ろは値。
    const letters = token.slice(1);
    for (let at = 0; at < letters.length; at += 1) {
      const letter = letters[at];
      if (letter === 'n') return true;
      if (SHORT_ATTACHED.includes(letter)) break;
      if (SHORT_VALUED.includes(letter)) { if (at === letters.length - 1) index += 1; break; }
    }
  }
  return false;
}
// git config で core.hooksPath を書く・消す形（読み取りの --get・get・--list と、値を書かずにキーだけを書いた git config core.hooksPath は止めない）。
function hooksPathConfigWrite(rest) {
  const positionals = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (/^(?:-f|--file|--blob|--type|--default|--comment|--value|--url)$/.test(token)) { index += 1; continue; }
    if (!token.startsWith('-')) positionals.push(token);
  }
  const writingFlag = rest.some(token => /^(?:--unset(?:-all)?|--add|--replace-all|--rename-section|--remove-section|--edit|-e)$/.test(token));
  const keyOnly = !writingFlag && positionals.length === 1;
  const reading = rest.some(token => /^(?:--get(?:-all|-regexp|-urlmatch|-color|-colorbool)?|-l|--list)$/.test(token)) || /^(?:get|list)$/.test(positionals[0] ?? '') || keyOnly;
  return !reading && positionals.some(token => /^core\.hookspath$/i.test(token));
}
// git の全体の旗（サブコマンドの前）のうち、次の語を値に取るもの。
// --attr-source（git 2.53 は空白区切りも受ける）と、文書に無い --shallow-file も値を取る。
// --super-prefix・--list-cmds は = の形だけを受け、--exec-path は = が無いと場所を表示して終わるので入れない。
const GIT_GLOBAL_VALUED = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env|--attr-source|--shallow-file)$/;
// サブコマンドの位置（全体の旗 -C x・-c k=v・--git-dir=x・--no-pager などを読み飛ばした先）。
function gitSubcommandIndex(args) {
  let index = 0;
  while (index < args.length && args[index].startsWith('-')) index += GIT_GLOBAL_VALUED.test(args[index]) ? 2 : 1;
  return index;
}
// git の下位コマンドの実行ファイルを直接呼ぶ形（git-filter-branch・git-update-ref・git-push など。Git for Windows の libexec/git-core を PATH に通すと動く）。
// 下の規則・hook の迂回・無人の deny で名前を挙げているサブコマンドだけを git <サブコマンド> に読み替える（規則にサブコマンドを足したら、ここにも足す）。
// git-lfs・git-crypt・git-flow・git-secret・git-credential-manager などの別の道具は読み替えない。
// program は shell-parse の programName でパス・.exe・大文字を落とした後の値。
const GIT_DASHED = new Set(['push', 'send-pack', 'subtree', 'commit', 'am', 'merge', 'pull', 'rebase', 'config', 'update-ref', 'filter-repo', 'filter-branch', 'tag', 'reflog',
  'gc', 'prune', 'repack', 'fetch', 'reset', 'clean', 'checkout', 'switch', 'worktree', 'restore', 'rm', 'stash', 'branch']);
const dashedGit = name => typeof name === 'string' && name.startsWith('git-') && GIT_DASHED.has(name.slice(4));
// git-<サブコマンド> を git <サブコマンド> の形にしたコマンド。読み替えない時は元のコマンドをそのまま返す。
function asGit(command) {
  if (!dashedGit(command?.program)) return command;
  return { ...command, program: 'git', args: [command.program.slice(4), ...(command.args ?? [])] };
}
// push の危ない長い旗。git は一意な省略形（--forc・--mirro・--delet・--prun）も受けるので、前方一致で見る。
// -- の後が 3 文字以上なら前方一致で止める。1〜2 文字でも、普通の旗（下の SAFE）のどれの前方でもなければ git が一意に読むので止める（--de・--m・--mi）。
// =値 付き（--force-with-lease=main:abc、--forc=x）も同じ。
const PUSH_DANGEROUS_LONG = ['force', 'force-with-lease', 'force-if-includes', 'mirror', 'delete', 'prune'];
const PUSH_SAFE_LONG = ['follow-tags', 'dry-run', 'porcelain', 'progress', 'push-option'];
function dangerousPushLong(token) {
  const match = token.match(/^--([a-z][a-z-]*)(?:=.*)?$/is);
  if (!match) return false;
  const name = match[1].toLowerCase();
  if (!PUSH_DANGEROUS_LONG.some(flag => flag.startsWith(name))) return false;
  return name.length >= 3 || !PUSH_SAFE_LONG.some(flag => flag.startsWith(name));
}
// git branch の強制削除。-D のほか、-d と -f の組み合わせ（語をまたいでも、順番・位置を問わない）、
// 短い旗の束（-df・-qD）、長い旗とその省略形（--del --forc。git は一意な前方一致を受ける）も強制削除になる。
// 旗の終わりの -- から後ろは枝の名前なので見ない。ただし値を別の語で取る旗（--format・--sort・-u など）の直後の -- は値で、
// 旗の終わりではない（git branch --format -- -D x は x を消す）。値も旗として数える（読み飛ばさない。止めすぎる側に倒す）。
const BRANCH_VALUED_LONG = ['format', 'sort', 'points-at', 'contains', 'no-contains', 'merged', 'no-merged', 'set-upstream-to'];
// git branch の旗を、旗の終わりの -- まで順に返す（短い旗の束は { short: '-qD' }、長い旗は { long: 'delete' }。強制削除と強制の付け替えの判定で共有）。
// value は、値を別の語で取る旗の次の語（旗として数えるかは呼び出し側が決める。forcedBranchDelete は数え、branchOverwrite は数えない）。
function* branchOptions(rest) {
  let valueNext = false;
  for (const token of rest) {
    const isValue = valueNext;
    valueNext = false;
    if (token === '--' && !isValue) return;
    if (/^-[A-Za-z]+$/.test(token)) {
      yield { short: token, value: isValue };
      // 短い旗の束の最後が u（-u・-qu）なら、次の語が値。
      valueNext = token.endsWith('u');
      continue;
    }
    // 英字以外を含む短い旗の束（-uorigin/main・-fuorigin/main）。-u に値を続けて書いた形なので、最初の u までを旗として返す
    // （u が無ければ git が知らない旗として拒む形なので、語全体を返して止める側に倒す）。次の語は値にしない。
    // attached の印を付ける。forcedBranchDelete はこの形を読まない（-D・-d は値を取らないので、
    // -Dx/y・-dfuorigin/x のような形は git が知らない旗・両立しない旗として拒む）。
    if (/^-[A-Za-z]/.test(token)) {
      const at = token.indexOf('u');
      yield { short: at < 0 ? token : token.slice(0, at + 1), value: isValue, attached: true };
      continue;
    }
    const match = token.match(/^--([a-z][a-z-]*)(=.*)?$/is);
    if (!match) continue;
    const name = match[1].toLowerCase();
    yield { long: name, value: isValue };
    // = の無い長い旗が値を取る旗の前方（--so・--form・--no のような曖昧な省略形も含む）なら、次の語が値。
    valueNext = match[2] === undefined && BRANCH_VALUED_LONG.some(flag => flag.startsWith(name));
  }
}
function forcedBranchDelete(rest) {
  let deleting = false, forcing = false;
  for (const { short, long, attached } of branchOptions(rest)) {
    if (attached) continue;
    if (short !== undefined) {
      if (short.includes('D')) return true;
      if (short.includes('d')) deleting = true;
      if (short.includes('f')) forcing = true;
      continue;
    }
    if ('delete'.startsWith(long)) deleting = true;
    if ('force'.startsWith(long)) forcing = true;
  }
  return deleting && forcing;
}
// git branch の既存の枝の上書き。-f・--force（前方一致 --f から）は既存の枝を付け替え（開始点の省略でも）、
// -m・-c と組めば既存の枝へ改名・複写する。-M・-C は -m -f・-c -f と同じ。短い旗の束（-fM・-Mf・-qM）も含む。
// -- の読み方は forcedBranchDelete と同じ。値を別の語で取る旗（--sort・--format・-u など）の値は旗として数えない（--sort -refname を止めない）。
// 短い旗の束は最初の u（値を取る -u）までを読む（-uorigin/feature の f を旗として数えない。-fu・-fuorigin/main の f は数える）。
// -m・-c だけなら既存の名前で git が失敗するので通す。
function branchOverwrite(rest) {
  for (const { short, long, value } of branchOptions(rest)) {
    if (value) continue;
    if (short !== undefined ? /[fMC]/.test(short.split('u')[0]) : 'force'.startsWith(long)) return true;
  }
  return false;
}
// 短い旗の束（- の次が英字の語。-- で始まる語は除く）を左から読み、hits の文字が出たら true。
// stops の文字（値を取る -b・-c）が出たら、そこから後ろは値（枝の名前）なので読むのをやめる（-bBugfix・-bfix/x）。
// 名前を続けて書く形（-Bfeature/x・-Cmain2・-fcfeature/x）も、hits の文字が名前より前にあるので止まる。
function shortBundleHas(token, hits, stops) {
  if (!/^-[A-Za-z]/.test(token)) return false;
  for (const character of token.slice(1)) {
    if (hits.includes(character)) return true;
    if (stops.includes(character)) return false;
  }
  return false;
}
// git checkout -B・git switch -C（--force-create）は既存の枝を付け替え、-fb・-fc は作業中の変更を捨てる。
// 長い旗は --force-create と --force の前方一致（--forc・--force-c など。git が曖昧として拒む形も止める側に倒す）。
// 作業中の変更を捨てる --discard-changes は省略形（--di から）も止める（--d は --detach と曖昧なので見ない）。
// 旗の終わりの -- は見ない（その後ろの -B のような名前のパスも止める。止めすぎる側に倒す）。
function checkoutOverwrite(sub, rest) {
  const create = sub === 'checkout' ? 'B' : 'C', valued = sub === 'checkout' ? 'b' : 'c';
  return rest.some(token => {
    if (shortBundleHas(token, [create, 'f'], [valued])) return true;
    const match = token.match(/^--([a-z][a-z-]*)(?:=.*)?$/is);
    if (!match) return false;
    const name = match[1].toLowerCase();
    return 'force-create'.startsWith(name) || (name.length >= 2 && 'discard-changes'.startsWith(name));
  });
}
// ---- gh 経由の枝の強制のリセット----
// gh pr checkout --force（既定の別名 gh co）はローカルの枝を PR の先頭へ強制で付け替え、gh repo sync --force はローカルの枝
// （行き先 owner/repo を書けばリモートのフォークの枝）を元のリポジトリへ強制で合わせる。どちらも git の枝の上書き・強制 push と同じ種類。
// 値を取る旗（-R・--repo・-b・--branch・-s・--source）の値を飛ばした最初の 2 語が pr checkout・repo sync か、最初の語が co なら対象。
// 強制は --force・--force=…（--force=false も止める側に倒す）と、短い旗の束で f が値を取る b・R・s より前にある形（-f・-fb x。-bf は枝の名前 f）。
// gh の別名（gh alias set）・gh api での refs の書き換え・gh pr merge --admin は見ない（要件の範囲外）。
const GH_VALUED_LONG = new Set(['--repo', '--branch', '--source']);
const GH_VALUED_SHORT = ['b', 'R', 's'];
function ghViolation(args) {
  const words = [];
  for (let at = 0; at < args.length; at += 1) {
    const token = args[at];
    if (token === '--') { words.push(...args.slice(at + 1)); break; }
    if (GH_VALUED_LONG.has(token.toLowerCase())) { at += 1; continue; }
    if (/^-[A-Za-z]+$/.test(token)) {
      const valued = [...token.slice(1)].findIndex(character => GH_VALUED_SHORT.includes(character));
      if (valued === token.length - 2) at += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    words.push(token.toLowerCase());
  }
  const resetting = words[0] === 'co' || (words[0] === 'pr' && words[1] === 'checkout') || (words[0] === 'repo' && words[1] === 'sync');
  if (!resetting) return null;
  const forcing = args.some(token => /^--force(?:=|$)/i.test(token) || shortBundleHas(token, ['f'], GH_VALUED_SHORT));
  return forcing ? REASON.git : null;
}
// ---- 参照・タグ・reflog・到達できない commit の削除----
// 長い旗の語を { name（小文字）, value（= の後ろ。無ければ undefined）} に分ける。旗でなければ null。
const longOption = token => {
  const match = token.match(/^--([a-z][a-z-]*)(?:=(.*))?$/is);
  return match ? { name: match[1].toLowerCase(), value: match[2] } : null;
};
// 期限の値が「消さない」（never・false）か。reflog expire・gc の設定（-c・環境変数）で使う（false は消さないか git が拒む）。
// repack の期限の旗では false でも消えるので、never だけを通す（repackDestroy）。
const keepsForever = value => /^(?:never|false)$/i.test(String(value ?? '').trim());
// 全体の旗 -c で、到達できない object・reflog の期限を変える設定のキー（大文字小文字を区別しない）。
const GC_EXPIRE_KEY = /^gc\.(?:pruneexpire|reflogexpire|reflogexpireunreachable)$/i;
// -c の値（キー=値）が、到達できない object・reflog をすぐ消す期限か。= の無いキーだけの形は true の意味なので止める側。
function gcExpireConfig(text) {
  const at = text.indexOf('=');
  const key = (at < 0 ? text : text.slice(0, at)).trim();
  return GC_EXPIRE_KEY.test(key) && !keepsForever(at < 0 ? 'true' : text.slice(at + 1));
}
// コマンドの環境変数で期限を差し替える形（hooksPathFromEnv と同じ GIT_CONFIG_PARAMETERS・GIT_CONFIG_KEY_n を読む）。
// GIT_CONFIG_PARAMETERS は 'キー'='値' と 'キー=値' の両方を読み、= の無いキーだけの形は true の意味なので止める側。
// GIT_CONFIG_KEY_n は同じ番号の GIT_CONFIG_VALUE_n を値に読む（無ければ止める側）。GIT_CONFIG_COUNT は見ない（止める側）。
const GC_EXPIRE_IN_PARAMETERS = /gc\.(?:pruneexpire|reflogexpireunreachable|reflogexpire)(?=['=\s]|$)('?=)?'?([^'\s]*)/gi;
function gcExpireFromEnv(env = {}) {
  const entries = Object.entries(env);
  return entries.some(([key, value]) => {
    if (/^GIT_CONFIG_PARAMETERS$/i.test(key)) return [...String(value).matchAll(GC_EXPIRE_IN_PARAMETERS)].some(match => !match[1] || !keepsForever(match[2]));
    const number = key.match(/^GIT_CONFIG_KEY_(\d+)$/i)?.[1];
    if (number === undefined || !GC_EXPIRE_KEY.test(String(value).trim())) return false;
    const found = entries.find(([name]) => new RegExp(`^GIT_CONFIG_VALUE_${number}$`, 'i').test(name));
    return !found || !keepsForever(found[1]);
  });
}
// git tag の削除・強制の上書き。短い旗の束を左から読み、値を取る m・F・u より前の d・f で止める（-mfoo・-u<key> の値は読まない）。
// 長い旗は delete の前方一致（--d から。--d は曖昧だが止める側）と force の前方一致（--forc から。--for は --format と曖昧）。
function tagDestroy(rest) {
  return rest.some(token => {
    if (shortBundleHas(token, ['d', 'f'], ['m', 'F', 'u'])) return true;
    const option = longOption(token);
    return !!option && ('delete'.startsWith(option.name) || (option.name.length >= 4 && 'force'.startsWith(option.name)));
  });
}
// 期限の値を取る長い旗（names の前方一致）の値の並び。= の値と次の語の値の両方を読む。
// dry は -n・--dry-run（前方一致）と、それを取り消す --no-dry-run（前方一致は --no-d から）を語の順に読んだ最後の指定（git と同じく後が勝つ）。
// 旗の終わりの -- から後ろは見ない。--end-of-options から後ろは dry-run の旗として読まない（その後ろの -n は参照の名前）が、
// 期限の旗の形は読み続ける（git では参照の名前だが、止めすぎる側に倒す）。
function expiryOptions(rest, names) {
  const values = [];
  let dry = false, ended = false;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '--') break;
    if (token === '--end-of-options') { ended = true; continue; }
    if (token === '-n') { if (!ended) dry = true; continue; }
    const option = longOption(token);
    if (!option) continue;
    if ('dry-run'.startsWith(option.name)) { if (!ended) dry = true; continue; }
    if (option.name.length >= 4 && 'no-dry-run'.startsWith(option.name)) { if (!ended) dry = false; continue; }
    if (!names.some(name => name.startsWith(option.name))) continue;
    if (option.value !== undefined) values.push({ name: option.name, value: option.value });
    else if (index + 1 < rest.length) { values.push({ name: option.name, value: rest[index + 1] }); index += 1; }
  }
  return { values, dry };
}
// git reflog: drop（git 2.50 から。reflog を丸ごと消す）は止める。delete は dry-run（expiryOptions の dry）でなければ止める。
// expire は --expire・--expire-unreachable（前方一致）の値が never・false 以外なら止める（dry-run なら通す）。
function reflogDestroy(rest) {
  const action = (rest[0] ?? '').toLowerCase();
  if (action === 'drop') return true;
  if (action === 'delete') return !expiryOptions(rest.slice(1), []).dry;
  if (action !== 'expire') return false;
  const { values, dry } = expiryOptions(rest.slice(1), ['expire-unreachable']);
  return !dry && values.some(({ value }) => !keepsForever(value));
}
// git gc: --prune の前方一致に = で値があり never でないもの（--prune=now・--pru=now）。値の無い --prune は 2 週間の既定なので通す。
const gcPrune = rest => rest.some(token => {
  const option = longOption(token);
  return !!option && option.value !== undefined && 'prune'.startsWith(option.name) && !/^never$/i.test(option.value.trim());
});
// git prune: dry-run（expiryOptions の dry）でなければ、新しいものも含めて到達できない object を全部消すので止める。
const pruneDestroy = rest => !expiryOptions(rest, ['expire']).dry;
// git repack の長い旗（git 2.53 の --git-completion-helper-all）。true は値を取る旗（= の後ろか次の語）。
const REPACK_LONG = new Map(Object.entries({ cruft: false, 'cruft-expiration': true, 'combine-cruft-below-size': true, 'max-cruft-size': true, 'name-hash-version': true,
  'path-walk': false, quiet: false, local: false, 'write-bitmap-index': false, 'delta-islands': false, 'unpack-unreachable': true, 'keep-unreachable': false,
  window: true, 'window-memory': true, depth: true, threads: true, 'max-pack-size': true, filter: true, 'pack-kept-objects': false, 'keep-pack': true,
  geometric: true, 'write-midx': false, 'expire-to': true, 'filter-to': true }));
// 長い旗の名前を git と同じく解く: 完全一致、--no-<完全一致>、前方一致（--no- の後ろの前方一致と、--no- 自体の前方一致も）。
// 候補が 2 つ以上なら git は曖昧として拒むが、呼ぶ側は止める側に倒して全部の候補を見る。
function repackLongCandidates(name) {
  if (REPACK_LONG.has(name)) return [{ name, negated: false }];
  if (name.startsWith('no-') && REPACK_LONG.has(name.slice(3))) return [{ name: name.slice(3), negated: true }];
  const names = [...REPACK_LONG.keys()];
  const found = names.filter(key => key.startsWith(name)).map(key => ({ name: key, negated: false }));
  if ('no-'.startsWith(name)) found.push(...names.map(key => ({ name: key, negated: true })));
  else if (name.startsWith('no-')) found.push(...names.filter(key => key.startsWith(name.slice(3))).map(key => ({ name: key, negated: true })));
  return found;
}
// git repack が到達できない object を残すか。語の順に読み、後の指定が勝つ（-k の後の --no-keep-unreachable、--cruft の後の --no-cruft で取り消す）。
// 残す旗は -k・--keep-unreachable（前方一致）、A（loose に残す）、--cruft（cruft pack に残す）。値を取る旗（-g と REPACK_LONG の true）の値の語と、
// 旗の終わりの -- と --end-of-options から後ろ（git は旗として読まない）は、残す旗として数えない。曖昧な省略形は取り消しだけを採る（--no-k・--no-c）。
function repackKeeps(rest) {
  let keepUnreachable = false, cruft = false, loosen = false;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '--' || token === '--end-of-options') break;
    if (/^-[^-]/.test(token)) {
      for (let at = 1; at < token.length; at += 1) {
        const letter = token[at];
        if (letter === 'g') { if (at === token.length - 1) index += 1; break; }
        if (letter === 'k') keepUnreachable = true;
        if (letter === 'A') loosen = true;
      }
      continue;
    }
    const option = longOption(token);
    if (!option) continue;
    const candidates = repackLongCandidates(option.name);
    if (candidates.length === 1) {
      const [{ name, negated }] = candidates;
      if (name === 'cruft') cruft = !negated;
      if (name === 'keep-unreachable') keepUnreachable = !negated;
    } else {
      if (candidates.some(({ name, negated }) => negated && name === 'cruft')) cruft = false;
      if (candidates.some(({ name, negated }) => negated && name === 'keep-unreachable')) keepUnreachable = false;
    }
    if (option.value === undefined && candidates.some(({ name, negated }) => !negated && REPACK_LONG.get(name))) index += 1;
  }
  return keepUnreachable || cruft || loosen;
}
// git repack: 全部を詰め直す旗（短い旗の束の a・A か --cruft）と d があり（別の語でも可。値の語・-- の後ろも数える。止めすぎる側）、
// 到達できない object を残さない（repackKeeps）ものを止める。
// ただし --cruft-expiration・--unpack-unreachable（前方一致。= の値と次の語の値）が never 以外なら、残したものもすぐ消えるので止める
// （repack の期限では false も消す。完全一致の --cruft は期限の旗の省略形として読まないが、期限の旗の次の語なら値として読む）。
function repackDestroy(rest) {
  const letters = rest.filter(token => /^-[A-Za-z]/.test(token)).map(token => token.slice(1)).join('');
  if (!((letters.includes('a') || letters.includes('A') || rest.includes('--cruft')) && letters.includes('d'))) return false;
  for (let index = 0; index < rest.length; index += 1) {
    const option = longOption(rest[index]);
    if (rest[index] === '--') break;
    if (!option || option.name === 'cruft' || !['cruft-expiration', 'unpack-unreachable'].some(name => name.startsWith(option.name))) continue;
    const value = option.value ?? rest[index + 1];
    if (option.value === undefined) index += 1;
    if (value !== undefined && !/^never$/i.test(value.trim())) return true;
  }
  return !repackKeeps(rest);
}
// ---- worktree の強制削除----
// git worktree remove の強制（作業中の変更・未追跡のファイルごと消す。ロック中は -f -f）。remove の後ろを語の順に読み、後の指定が勝つ。
// 強制は短い旗の束の f（-f・-ff）と --force の前方一致（--f から。--force=x も）。取り消しは --no-force の前方一致（--no-f から）。
// --n・--no・--no- は取り消しとして読まない（止める側）。-- と --end-of-options から後ろは git がパスとして読むので見ない。
// move -f・add -f はファイルを失わないので見ない。
function worktreeForceRemove(rest) {
  if ((rest[0] ?? '').toLowerCase() !== 'remove') return false;
  let force = false;
  for (const token of rest.slice(1)) {
    if (token === '--' || token === '--end-of-options') break;
    if (shortBundleHas(token, ['f'], [])) { force = true; continue; }
    const option = longOption(token);
    if (!option) continue;
    if ('force'.startsWith(option.name)) force = true;
    else if (option.name.length >= 4 && 'no-force'.startsWith(option.name)) force = false;
  }
  return force;
}
// ---- fetch・pull による既存の枝・タグの強制の付け替えとタグの削除----
// 長い旗（git 2.53 の --git-completion-helper-all）。true は値を取る旗（= の後ろか次の語）。値が任意の旗（--recurse-submodules・pull の --rebase・--jobs・--gpg-sign）は
// = の後ろだけを値に取るので false。
const FETCH_LONG = {
  fetch: new Map(Object.entries({ verbose: false, quiet: false, all: false, 'set-upstream': false, append: false, atomic: false, 'upload-pack': true, force: false,
    multiple: false, tags: false, jobs: true, prefetch: false, prune: false, 'prune-tags': false, 'recurse-submodules': false, 'dry-run': false, porcelain: false,
    'write-fetch-head': false, keep: false, 'update-head-ok': false, progress: false, depth: true, 'shallow-since': true, 'shallow-exclude': true, deepen: true,
    unshallow: false, refetch: false, 'submodule-prefix': true, 'recurse-submodules-default': true, 'update-shallow': false, refmap: true, 'server-option': true,
    ipv4: false, ipv6: false, 'negotiation-tip': true, 'negotiate-only': false, filter: true, 'auto-maintenance': false, 'auto-gc': false,
    'show-forced-updates': false, 'write-commit-graph': false, stdin: false })),
  pull: new Map(Object.entries({ verbose: false, quiet: false, progress: false, 'recurse-submodules': false, rebase: false, stat: false, summary: false,
    'compact-summary': false, log: false, signoff: false, squash: false, commit: false, edit: false, cleanup: true, ff: false, 'ff-only': false, verify: false,
    'verify-signatures': false, autostash: false, strategy: true, 'strategy-option': true, 'gpg-sign': false, 'allow-unrelated-histories': false, all: false,
    append: false, 'upload-pack': true, force: false, tags: false, prune: false, jobs: false, 'dry-run': false, keep: false, depth: true, 'shallow-since': true,
    'shallow-exclude': true, deepen: true, unshallow: false, 'update-shallow': false, refmap: true, 'server-option': true, ipv4: false, ipv6: false,
    'negotiation-tip': true, 'show-forced-updates': false, 'set-upstream': false })),
};
// 短い旗の束で値を取る文字。valued は束の最後なら次の語が値、attached は束の残りだけが値（値が任意）。どちらもそこから後ろは旗として読まない。
const FETCH_SHORT = { fetch: { valued: 'jo', attached: '' }, pull: { valued: 'sXo', attached: 'rSj' } };
// 長い旗の名前が、次の語を値に取る旗に一意に解けるか（完全一致を優先し、--no- の形は値を取らない。曖昧な省略形は git が拒むので値と読まない）。
function fetchLongTakesValue(sub, name) {
  const table = FETCH_LONG[sub];
  if (table.has(name)) return table.get(name);
  if (name.startsWith('no-')) return false;
  const found = [...table.keys()].filter(key => key.startsWith(name));
  return found.length === 1 && table.get(found[0]);
}
// 真偽の設定の値が偽か（git と同じく false・no・off・0 と空の値。= の無いキーだけの形は真）。
const configFalse = value => value !== undefined && /^(?:false|no|off|0|)$/i.test(value.trim());
// 全体の旗 -c のキー。remote.<名前>.fetch は refspec、*.pruneTags はタグの prune、*.prune は prune（大文字小文字を区別しない）。
const FETCH_REFSPEC_KEY = /^remote\..+\.fetch$/i, PRUNE_TAGS_KEY = /^(?:fetch|remote\..+)\.prunetags$/i, PRUNE_KEY = /^(?:fetch|remote\..+)\.prune$/i;
// refspec の行き先がローカルの参照か（refs/remotes/ で始まらない。省略形は refs/heads/ になる）。行き先の無いもの・除外（^）は null。
// 返す値は { forced（+ 付き）}。
function localDestination(spec) {
  const text = String(spec);
  if (text.startsWith('^')) return null;
  const forced = text.startsWith('+'), body = forced ? text.slice(1) : text;
  const at = body.indexOf(':');
  if (at < 0) return null;
  const destination = body.slice(at + 1);
  if (destination === '' || destination.startsWith('refs/remotes/')) return null;
  return { forced };
}
// -c の値（キー=値）を読んで、fetch・pull の判定に足す。config.override が true なら、どのサブコマンドでも止める。
function readFetchConfig(text, config) {
  const at = text.indexOf('=');
  const key = (at < 0 ? text : text.slice(0, at)).trim(), value = at < 0 ? undefined : text.slice(at + 1);
  if (FETCH_REFSPEC_KEY.test(key) && value !== undefined) {
    config.refspecs.push(value);
    if (localDestination(value.trim())?.forced) config.override = true;
  }
  if (PRUNE_TAGS_KEY.test(key) && !configFalse(value)) config.override = true;
  if (PRUNE_KEY.test(key) && !configFalse(value)) config.prune = true;
}
// git fetch・git pull が既存のローカルの枝・タグを強制で付け替えるか、ローカルにしか無いタグを消すか。
// 旗: 強制は束の f か --force の前方一致（--f から。--f は --filter・--ff と曖昧で git が拒むが止める側）。今いる枝の更新は束の u か --update-head-ok の前方一致（--update-h から）。
// prune は束の p か --prune の前方一致（--pru から）。タグは束の t か --tags の前方一致。fetch のタグの prune は束の P か --prune-tags の前方一致（--prune- から）。
// 値を取る旗（FETCH_LONG・FETCH_SHORT）の値は読み飛ばす。-- と --end-of-options の後ろは旗として読まないが、位置引数としては読み続ける。
// 位置引数: 最初の 1 つは repository、2 つ目からが refspec（tag <名前> は refs/tags/<名前>:refs/tags/<名前>）。--multiple・--all の時はすべて remote。
// --refmap の値と、全体の旗 -c の remote.<名前>.fetch の値も refspec として同じ規則で読む（保存された設定と --stdin は読めない）。
// 止める: ローカルの行き先があり + か強制か -u がある／ローカルの行き先があり prune がある／fetch のタグの prune（保存された設定の prune が読めないので prune の有無は見ない）／強制と --tags の組。
function fetchOverwrite(sub, rest, config = { refspecs: [], prune: false }) {
  const short = FETCH_SHORT[sub];
  let force = false, updateHead = false, prune = config.prune, pruneTags = false, tags = false, multiple = false, ended = false;
  const positionals = [], refspecs = [...config.refspecs];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!ended && (token === '--' || token === '--end-of-options')) { ended = true; continue; }
    if (ended || !token.startsWith('-') || token === '-') { positionals.push(token); continue; }
    if (!token.startsWith('--')) {
      const letters = token.slice(1);
      for (let at = 0; at < letters.length; at += 1) {
        const letter = letters[at];
        if (short.valued.includes(letter)) { if (at === letters.length - 1) index += 1; break; }
        if (short.attached.includes(letter)) break;
        if (letter === 'f') force = true;
        if (letter === 'u') updateHead = true;
        if (letter === 'p') prune = true;
        if (letter === 'P' && sub === 'fetch') pruneTags = true;
        if (letter === 't') tags = true;
        if (letter === 'm' && sub === 'fetch') multiple = true;
      }
      continue;
    }
    const option = longOption(token);
    if (!option) continue;
    const { name } = option;
    if ('force'.startsWith(name)) force = true;
    if (name.length >= 8 && 'update-head-ok'.startsWith(name)) updateHead = true;
    if (name.length >= 3 && 'prune'.startsWith(name)) prune = true;
    if (sub === 'fetch' && name.length >= 6 && 'prune-tags'.startsWith(name)) pruneTags = true;
    if ('tags'.startsWith(name)) tags = true;
    if ((sub === 'fetch' && 'multiple'.startsWith(name)) || (name.length >= 2 && 'all'.startsWith(name))) multiple = true;
    let value = option.value;
    if (value === undefined && fetchLongTakesValue(sub, name)) { value = rest[index + 1]; index += 1; }
    if (value !== undefined && name.length >= 4 && 'refmap'.startsWith(name)) refspecs.push(value);
  }
  if (!multiple) {
    const specs = positionals.slice(1);
    for (let at = 0; at < specs.length; at += 1) {
      if (specs[at] === 'tag' && at + 1 < specs.length) { refspecs.push(`refs/tags/${specs[at + 1]}:refs/tags/${specs[at + 1]}`); at += 1; continue; }
      refspecs.push(specs[at]);
    }
  }
  if (pruneTags || (force && tags)) return true;
  return refspecs.some(spec => {
    const local = localDestination(spec);
    return !!local && (local.forced || force || updateHead || prune);
  });
}
function gitViolation(args, env = {}) {
  let hooksPathOverride = hooksPathFromEnv(env), gcExpireOverride = gcExpireFromEnv(env);
  // fetch・pull の refspec・prune の設定の差し替え。+ 付きでローカルの行き先の refspec とタグの prune は、どのサブコマンドでも止める（gc の期限と同じ置き方）。
  const fetchConfig = { refspecs: [], prune: false, override: false };
  const index = gitSubcommandIndex(args);
  for (let at = 0; at < index; at += 1) {
    const token = args[at];
    if (token === '-c') readFetchConfig(args[at + 1] ?? '', fetchConfig);
    if (/^-c./.test(token)) readFetchConfig(token.slice(2), fetchConfig);
    // --config-env は値が環境変数にあり読めないので、キーだけで止める（remote.<名前>.fetch・*.pruneTags）。*.prune は prune として読む。
    const envKey = token === '--config-env' ? (args[at + 1] ?? '') : /^--config-env=/i.test(token) ? token.slice('--config-env='.length) : null;
    if (envKey !== null) {
      const key = envKey.split('=')[0].trim();
      if (FETCH_REFSPEC_KEY.test(key) || PRUNE_TAGS_KEY.test(key)) fetchConfig.override = true;
      if (PRUNE_KEY.test(key)) fetchConfig.prune = true;
    }
    if (/^--config-env=/i.test(token) && HOOKS_PATH.test(token.slice('--config-env='.length))) hooksPathOverride = true;
    if (/^(?:-c|--config-env)$/.test(token) && HOOKS_PATH.test(args[at + 1] ?? '')) hooksPathOverride = true;
    // 到達できない object・reflog の期限の差し替え。--config-env は値が環境変数にあり読めないので、キーだけで止める。
    if (token === '-c' && gcExpireConfig(args[at + 1] ?? '')) gcExpireOverride = true;
    if (/^-c./.test(token) && gcExpireConfig(token.slice(2))) gcExpireOverride = true;
    if (/^--config-env$/.test(token) && GC_EXPIRE_KEY.test((args[at + 1] ?? '').split('=')[0])) gcExpireOverride = true;
    if (/^--config-env=/i.test(token) && GC_EXPIRE_KEY.test(token.slice('--config-env='.length).split('=')[0])) gcExpireOverride = true;
    if (GIT_GLOBAL_VALUED.test(token)) at += 1;
  }
  const sub = (args[index] ?? '').toLowerCase(), rest = args.slice(index + 1);
  if (hooksPathOverride || (sub === 'config' && hooksPathConfigWrite(rest)) || noVerifyViolation(sub, rest)) return REASON.gitHooks;
  if (gcExpireOverride || fetchConfig.override) return REASON.git;
  // 参照・タグ・reflog・到達できない commit の削除。update-ref・filter-repo は旗に関係なく止める。
  if (sub === 'update-ref' || sub === 'filter-repo') return REASON.git;
  if ((sub === 'tag' && tagDestroy(rest)) || (sub === 'reflog' && reflogDestroy(rest)) || (sub === 'gc' && gcPrune(rest)) || (sub === 'prune' && pruneDestroy(rest)) || (sub === 'repack' && repackDestroy(rest))) return REASON.git;
  if (sub === 'push' && rest.some(token => dangerousPushLong(token) || /^-[a-z]*[fd][a-z]*$/i.test(token) || /^\+\S/.test(token) || /^:[^/]/.test(token))) return REASON.git;
  // fetch・pull による既存のローカルの枝・タグの強制の付け替えと、ローカルにしか無いタグの削除。
  if ((sub === 'fetch' || sub === 'pull') && fetchOverwrite(sub, rest, fetchConfig)) return REASON.git;
  if (sub === 'reset' && rest.includes('--hard')) return REASON.git;
  if (sub === 'clean' && rest.some(token => /^-[a-z]*f/i.test(token) || token === '--force')) return REASON.git;
  if (sub === 'checkout' && rest.some(token => token === '-f' || token === '--force')) return REASON.git;
  if (sub === 'switch' && rest.some(token => /^(?:-f|--force|--discard-changes)$/.test(token))) return REASON.git;
  // 既存の枝の付け替え（checkout -B・switch -C・--force-create）と、束の中の -f（-fb・-fc）。上の完全一致の判定は残す。
  if ((sub === 'checkout' || sub === 'switch') && checkoutOverwrite(sub, rest)) return REASON.git;
  // git worktree add -B は既存の枝を付け替える（-b は既存の名前で失敗する）。-b の後ろの束は値として読まない。
  if (sub === 'worktree' && (rest[0] ?? '').toLowerCase() === 'add' && rest.slice(1).some(token => shortBundleHas(token, ['B'], ['b']))) return REASON.git;
  // git worktree remove の強制は作業中の変更・未追跡のファイルを捨てる。
  if (sub === 'worktree' && worktreeForceRemove(rest)) return REASON.git;
  // 全体・フォルダー単位（末尾が / のpath）で作業中の変更を戻す操作。
  if ((sub === 'checkout' || sub === 'restore') && rest.some(token => ['.', ':/', '*', ':(top)', './'].includes(token) || (!token.startsWith('-') && /[\\/]$/.test(token)))) {
    // 索引だけを戻す操作（restore --staged）は作業中の変更を消さない。
    if (sub === 'restore' && rest.includes('--staged') && !rest.some(token => token === '--worktree' || token === '-W')) return null;
    return REASON.git;
  }
  // 作業中のファイルごとの再帰的・強制的な削除（索引だけを変える --cached は止めない）。
  if (sub === 'rm' && !rest.includes('--cached') && rest.some(token => token === '--recursive' || token === '--force' || /^-[a-z]*[rf][a-z]*$/i.test(token))) return REASON.git;
  if (sub === 'stash' && /^(?:drop|clear)$/.test(rest[0] ?? '')) return REASON.git;
  // 履歴の書換え（filter-branch）。中で実行するフィルターのコマンドも分解して判定する（shell-parse）。
  if (sub === 'filter-branch') return REASON.git;
  // 0.9.0 からの判定（どの位置の -D・--delete と --force の組も止める）は残し、forcedBranchDelete で広げる（next より弱めない）。
  // 既存の枝の上書き（強制の付け替え・改名・複写）は branchOverwrite で止める。
  if (sub === 'branch' && (rest.some(token => token === '-D' || (token === '--delete' && rest.includes('--force'))) || forcedBranchDelete(rest) || branchOverwrite(rest))) return REASON.git;
  return null;
}

// ---- フォルダーごとの削除 ----
// 作り直せるフォルダー（node_modules・dist・一時フォルダーなど）も含めて止める（0.8.3と同じ範囲）。依存関係やビルドの出力は、作り直すコマンドで置き換える。
// 長い旗は略しても効く（GNU の rm は --r・--rec を --recursive と読む）。
// PowerShell のスイッチは値つきでも書ける（-Recurse:$true・-r:1・-Recurse: 1）。偽と分かる値（$false・0）のほかは、再帰の旗と読む。
const recursiveFlag = token => (/^-[a-z]*r[a-z]*$/i.test(token) && token.length <= 5) || /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?::(?!\$?false$|0+$).*)?$/i.test(token) || /^--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?$/i.test(token) || /^\/s$/i.test(token);
// PowerShell は、閉じた引用・向け先（2>&1）の直後のハイフンの前と、旗の名前の後ろの . と [ の前で、語を分ける（PowerShell 5.1 の構文解析に、
// 旗の前後の字を 1 つずつ当てて確かめた）。"docs"-Recurse・'docs'.x-r・-Recurse.x は、続けて書いてあっても本物の再帰の旗。分解は 1 語と読むので、ここで拾う。
// 閉じていない引用は、終わりまでを引用と読む（構文の誤りなので動かない。長い入力で何度も走査しないため）。
const POWERSHELL_CLOSED = /"(?:[^"`]|`[\s\S]?|"")*(?:"|$)|'(?:[^']|'')*(?:'|$)|\d?>&\d/g;
// 引用か頭の ] の後ろに続けて書いた物は、間の字（.x・::x・[0]・/x など）を見分けずに、ハイフンと再帰の旗の名前があれば止める（どの字で語が分かれるかを並べると漏れるため）。
const POWERSHELL_JOINED_RECURSE = /[-\u2013-\u2015]r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?![\p{L}\p{N}_-])/iu;
const POWERSHELL_DOTTED_RECURSE = /^\uE000*[-\u2013-\u2015]r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?[.[]/i;
const joinedRecurse = command => command.shell === 'powershell' && String(command.text ?? '').replace(POWERSHELL_CLOSED, '\uE000').split(/[\s,;|&]+/)
  .some(word => { const at = word.search(/\uE000|(?:^|>)\]/); return (at >= 0 && POWERSHELL_JOINED_RECURSE.test(word.slice(at))) || POWERSHELL_DOTTED_RECURSE.test(word); });
// rm の短い旗の束（-rvvvv・-Irvvv）。rm の短い旗（f i I r R d v）だけでできた束に r・R があれば、長さに関係なく再帰と読む。
// 上の recursiveFlag の 5 字までの式は、ほかの道具（クラウドの道具の -region など）でも使うので広げない。-- の後ろは名前なので見ない。
const RM_BUNDLE = /^-[fiIrRdv]+$/;
const rmBundleRecursive = args => { for (const token of args) { if (token === '--') return false; if (RM_BUNDLE.test(token) && /r/i.test(token)) return true; } return false; };
// cmd は、命令の名前と切り替え・切り替えどうしを続けて書ける（rd/s docs・rmdir/s/q docs・del /q/s docs）。分解は rd/s をパスと読むので、書かれた名前から読み直す。
const CMD_DELETE_JOINED = /^(?:rd|rmdir|del|erase)((?:\/[^\s/]*)+)$/i;
const CMD_SWITCHES = /^(?:\/[^\s/]*)+$/;
const cmdSwitchRecursive = token => CMD_SWITCHES.test(token) && token.split('/').some(part => /^s$/i.test(part));
const cmdDeleteWords = words => {
  let deleting = false;
  for (const word of words) {
    const name = word.replace(/^@+/, ''), joined = CMD_DELETE_JOINED.exec(name);
    if (joined || /^(?:rd|rmdir|del|erase)$/i.test(name)) deleting = true;
    if (deleting && cmdSwitchRecursive(joined ? joined[1] : word)) return true;
  }
  return false;
};
// if exist 場所 rd/s/q 場所・for … do rd/s/q・start /b rd/s/q は、分解の結果では前置きの引数に削除の命令が入る。
// Git Bash の cmd //c "…" は中身を入れ子として読まないので、語に分けてから同じに読む。
const CMD_PREFIXED = /^(?:exist|not|defined|errorlevel|cmdextversion|i|for|start)$|==/i;
const CMD_COMPARE = /^(?:equ|neq|lss|leq|gtr|geq|==)$/i;
const cmdJoinedDelete = command => {
  const { program, args } = command;
  if (command.shell === 'cmd') return cmdDeleteWords([command.raw ?? '']) || (/^(?:rd|rmdir|del|erase)$/.test(program) && args.some(cmdSwitchRecursive))
    || (CMD_DELETE_JOINED.test(command.raw ?? '') && args.some(cmdSwitchRecursive)) || ((CMD_PREFIXED.test(program) || CMD_COMPARE.test(args[0] ?? '')) && cmdDeleteWords(args));
  const at = program === 'cmd' ? args.findIndex(token => /^\/\/[ck]$/i.test(token)) : -1;
  return at >= 0 && args.slice(at + 1).join(' ').split(/[&|()]+/).some(part => cmdDeleteWords(part.split(/\s+/)));
};
// PowerShell で、再帰の一覧（Get-ChildItem -Recurse。別名 gci・ls・dir、旗の略 -r〜-Recurse と別名 -s、長いダッシュ、/s）をパイプで削除へ渡す形。
// 間に絞り込み・並べ替えが挟まっても、一覧の下の全部が削除の対象になりうる（find … -delete と同じ扱い）。再帰の無い一覧は rm docs/* と同じで、止めない。
// パイプの前を 32 段より前までたどれない時は、読み切れない形として止める。
const LISTING_PROGRAM = /^(?:get-childitem|gci|ls|dir)$/;
const LISTING_RECURSE = /^[-\u2013-\u2015](?:s|r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?)(?::(?!\$?false$|0+$).*)?$/i;
const listsRecursively = command => LISTING_PROGRAM.test(command.program ?? '') && (joinedRecurse(command)
  || (command.args ?? []).some((token, index, args) => (LISTING_RECURSE.test(token) || /^\/s$/i.test(token)) && !(token.endsWith(':') && /^(?:\$?false|0+)$/i.test(args[index + 1] ?? ''))));
function pipedFromRecursiveListing(command) {
  if (command.shell !== 'powershell') return false;
  let from = command.pipedFrom;
  for (let hops = 0; from; from = from.pipedFrom, hops += 1) { if (hops >= 32 || listsRecursively(from)) return true; }
  return false;
}
// .NET の削除（PowerShell）。[IO.Directory]::Delete(場所, $true) と、フォルダーの物の .Delete($true) は、下ごと消す。
// 2 つ目の引数が無い・偽の Delete（空のフォルダーだけ）と、引数の無い .Delete() は止めない。引用の中・コメントの中の言及は見ない。
// 名前の引用（."Delete"(…)）、. と :: の後ろの空白と改行、.Delete.Invoke(…) は同じ呼び出し（PowerShell 5.1 の構文解析で確かめた）。
// かっこが閉じない・入れ子が深くて読み切れない時は止める。引用・コメントが閉じない時は、残りをコードとして読む（捨てて素通りにしない）。
const DOTNET_QUOTED_NAME = /(::|\.)(\s*)(["'])delete\3(?=\()/gi;
const DOTNET_DELETE = /(::|\.)\s*delete(?:\.invoke)?\(/gi;
const DOTNET_FALSE = /^\s*(?:\$false|0+)?\s*$/i;
const DOTNET_TRUE = /^\s*(?:\$true|0*[1-9]\d*)\s*$/i;
// Directory の Delete は、2 つ目の引数が偽と分かる時のほかは止める。型や物がフォルダーと分からない Delete（$client.Delete($id) など）は、真と書いた時だけ止める。
const DOTNET_DIRECTORY = /directory\]\s*$/i;
// ヒアストリングの始まりは、行の終わりの @' と @" だけ（語の途中の x@'y' は普通の引用）。
const HERE_STRING = /@["'][ \t]*\r?\n/y;
function powershellCode(text) {
  let out = '';
  // 終わりの字が最後にある場所。それより後ろの始まりは閉じないので、毎回末尾まで探さない。
  const last = { '#>': text.lastIndexOf('#>'), '"': text.lastIndexOf('\n"@'), "'": text.lastIndexOf("\n'@") };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at], next = text[at + 1];
    if (char === '`') { at += 1; continue; }
    if (char === '<' && next === '#' && last['#>'] >= at + 2) { const end = text.indexOf('#>', at + 2); if (end >= 0) { at = end + 1; continue; } }
    if (char === '#' && (at === 0 || /[\s;|&(){},]/.test(text[at - 1]))) { const end = text.indexOf('\n', at); at = end < 0 ? text.length : end - 1; continue; }
    HERE_STRING.lastIndex = at;
    if (char === '@' && last[next] >= at + 2 && HERE_STRING.test(text)) { const end = text.indexOf('\n' + next + '@', at + 2); if (end >= 0) { at = end + 2; out += '\uE000'; continue; } }
    if (char === "'") {
      let end = at + 1;
      for (; end < text.length; end += 1) { if (text[end] !== "'") continue; if (text[end + 1] === "'") { end += 1; continue; } break; }
      if (end >= text.length) return out + text.slice(at + 1);
      at = end; out += '\uE000'; continue;
    }
    if (char === '"') {
      let end = at + 1;
      for (; end < text.length; end += 1) { if (text[end] === '`') { end += 1; continue; } if (text[end] !== '"') continue; if (text[end + 1] === '"') { end += 1; continue; } break; }
      if (end >= text.length) return out + text.slice(at + 1);
      at = end; out += '\uE000'; continue;
    }
    out += char;
  }
  return out;
}
export function dotnetRecursiveDelete(text) {
  const source = String(text ?? '');
  if (!/delete/i.test(source)) return false;
  const code = powershellCode(source.replace(DOTNET_QUOTED_NAME, '$1$2Delete'));
  let budget = code.length * 2 + 64;
  for (const match of code.matchAll(DOTNET_DELETE)) {
    const args = [''];
    let depth = 1, at = match.index + match[0].length;
    for (; at < code.length && depth > 0; at += 1) {
      if ((budget -= 1) < 0) return true;
      const char = code[at];
      if ('([{'.includes(char)) depth += 1;
      else if (')]}'.includes(char)) { depth -= 1; if (depth === 0) break; }
      if (depth === 1 && char === ',') args.push(''); else args[args.length - 1] += char;
    }
    if (depth > 0) return true;
    if (match[1] === '.') { if (args.length === 1 && DOTNET_TRUE.test(args[0])) return true; continue; }
    if (args.length >= 2 && (DOTNET_DIRECTORY.test(code.slice(Math.max(0, match.index - 40), match.index)) ? !DOTNET_FALSE.test(args[1]) : DOTNET_TRUE.test(args[1]))) return true;
  }
  return false;
}
function recursiveDeleteViolation(command) {
  const { program, args } = command;
  // -Recurse: $false（コロンの後ろに空白）は、値が次の語にある。
  if (/^(?:rm|rmdir|rd|del|erase|remove-item|ri)$/.test(program)) {
    if (joinedRecurse(command) || args.some((token, index) => recursiveFlag(token) && !(token.endsWith(':') && /^(?:\$?false|0+)$/i.test(args[index + 1] ?? '')))) return REASON.recursive;
    if ((program === 'rm' && rmBundleRecursive(args)) || pipedFromRecursiveListing(command)) return REASON.recursive;
  }
  if (cmdJoinedDelete(command)) return REASON.recursive;
  // 別のシェルから PowerShell へ渡す台本の中の .NET の削除（pwsh -c "[IO.Directory]::Delete('docs',$true)"）。
  if (/^(?:pwsh|powershell)$/.test(program) && args.some(dotnetRecursiveDelete)) return REASON.recursive;
  // フォルダーごと消す専用の道具（npx rimraf dist など）。
  if (program === 'rimraf') return REASON.recursive;
  // find は探し始めの場所の下をたどる。-delete と、-exec などで削除のコマンドを実行する形を止める。
  if (program === 'find' && (args.includes('-delete') || args.some((token, index) => /^-(?:exec|execdir|ok|okdir)$/.test(token) && /^(?:rm|rmdir|del|unlink|remove-item|shred)$/.test(programName(args[index + 1] ?? ''))))) return REASON.recursive;
  return null;
}

// ---- クラウドのストレージ ----
// 再帰的な削除とバケット・コンテナーの削除（0.8.3は文字列の一致で止めていた）。1つのオブジェクトの削除や読み取りは止めない。
const CLOUD_VALUED = /^(?:--profile|--region|--endpoint-url|--output|--query|--project|--account|--configuration|--config|--subscription|--account-name|--connection-string|-o)$/;
function cloudStorageViolation({ program, args }) {
  if (!/^(?:aws|gcloud|gsutil|mc|s3cmd|rclone|azcopy|az)$/.test(program)) return null;
  const words = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith('-')) { if (CLOUD_VALUED.test(args[index])) index += 1; continue; }
    words.push(args[index].toLowerCase());
  }
  const recursive = args.some(token => recursiveFlag(token) || /^(?:--recursive|-R)$/.test(token)), force = args.some(token => /^(?:--force|-f)$/.test(token));
  if (program === 'aws' && words[0] === 's3' && ((words[1] === 'rm' && recursive) || (words[1] === 'rb' && force))) return REASON.cloudDelete;
  if (program === 'aws' && words[0] === 's3api' && /^delete-(?:bucket|objects)$/.test(words[1] ?? '')) return REASON.cloudDelete;
  if (program === 'gcloud' && words[0] === 'storage' && ((words[1] === 'rm' && recursive) || (words[1] === 'buckets' && words[2] === 'delete'))) return REASON.cloudDelete;
  if (program === 'gsutil' && ((words[0] === 'rm' && recursive) || words[0] === 'rb')) return REASON.cloudDelete;
  if ((program === 'mc' || program === 's3cmd') && ((/^(?:rm|del)$/.test(words[0] ?? '') && recursive) || words[0] === 'rb')) return REASON.cloudDelete;
  if (program === 'rclone' && /^(?:purge|delete|rmdirs|cleanup)$/.test(words[0] ?? '')) return REASON.cloudDelete;
  if (program === 'azcopy' && /^(?:remove|rm)$/.test(words[0] ?? '') && recursive) return REASON.cloudDelete;
  if (program === 'az' && words[0] === 'storage' && words.some(word => /^delete(?:-batch)?$/.test(word))) return REASON.cloudDelete;
  return null;
}

// ---- package.json のスクリプト----
// npm run deploy のように databricks のコマンドを scripts に包むと、配備の規則を通らずに抜ける。中身を展開し、databricks のコマンドと git の hook の迂回にだけ規則を当てる
// （全部の規則を当てると "prebuild": "rimraf dist" で npm run build が止まる）。package.json の読み手は呼び出し側（hook）が渡す（この部品は読み書きしない）。
// readScripts(dir) → { status: 'absent' } | { status: 'invalid' } | { status: 'ok', scripts }。
// isDirectory(path) → boolean（任意。hook が渡す）。cd の行き先が存在するフォルダーかを確かめ、確かめられなければ cd が失敗した場合（元の場所）も判定する。
// npm と同じく、package.json の無い場所からは親へさかのぼり、最初に見つかった package.json のスクリプトを判定する。
// make・just・task・node scripts/*.mjs の中身は読まない。行き先の分からない cd（変数など）の後は、元の場所で判定する。
// workspace の旗（npm -w・--workspaces、pnpm --filter・-r、yarn workspace・workspaces foreach、bun --filter）は、選んだ workspace の package.json で判定する（workspaceTargets）。
// readScripts の ok の結果に name・workspaces（package.json の値）があれば、workspace の名前と宣言に使う（無ければ名前から場所を引けず止める）。
// readPnpmWorkspace(dir) → { status: 'absent' } | { status: 'invalid' } | { status: 'ok', packages }（任意。pnpm-workspace.yaml の packages。pnpmWorkspacePackages で読む）。
// listDirectories(dir) → フォルダーの名前の配列（無い場所は空）か、読めなければ null（任意。宣言の apps/* を広げる）。
const SCRIPT_RUNNER = /^(?:npm|pnpm|yarn|bun)$/;
const MAX_SCRIPT_DEPTH = 3;
// 1回の判定で展開するスクリプトの中身のコマンドの数の上限（展開ごとに読んだコマンドの数の和。記憶を使った展開は数えない）。
// 外側の場所を使う展開（中身の cd - など）は呼ぶ位置ごとに展開し直すので、入れ子で数が掛け算で増える。超えたら中身を確かめ切れないとして止める
// （hook の時間切れで判定を捨てない）。
const MAX_SCRIPT_COMMANDS = 20000;
// npm・pnpm・yarn・bun の全体オプションのうち値を取るもの。場所を変えるもの（--prefix・-C・--dir・--cwd）は読む場所に使う。
const RUNNER_VALUED = /^(?:--prefix|-C|--dir|--cwd|-w|--workspace|--filter|-F|--loglevel|--userconfig|--registry|--cache|--reporter)$/;
const RUNNER_DIRECTORY = /^(?:--prefix|-C|--dir|--cwd)$/;
// yarn の組込みのコマンド（yarn X で、X がこれらならスクリプトではない）。
const YARN_BUILTIN = new Set(['add', 'audit', 'autoclean', 'bin', 'cache', 'check', 'config', 'constraints', 'create', 'dedupe', 'dlx', 'exec', 'explain', 'generate-lock-entry', 'global', 'help', 'import', 'info', 'init',
  'install', 'licenses', 'link', 'list', 'login', 'logout', 'node', 'npm', 'outdated', 'owner', 'pack', 'patch', 'patch-commit', 'plugin', 'policies', 'publish', 'rebuild', 'remove', 'search', 'set', 'stage',
  'tag', 'team', 'unlink', 'unplug', 'up', 'upgrade', 'upgrade-interactive', 'version', 'versions', 'why', 'workspace', 'workspaces']);
// pnpm の組込みのコマンド（pnpm X で、X がこれらならスクリプトではない。組込みでない名前は scripts にあれば実行する）。
// start・test・t・tst・stop はスクリプトを実行し、restart は stop・restart・start のスクリプトを順に実行する（pnpm の文書）。deploy は組込み。
// 迷う名前は入れない（scripts にある名前なら展開する側に倒す）。
// install-test・it は install の後に test のスクリプトを実行するので、組込みに入れず test として展開する（INSTALL_TEST）。
const PNPM_BUILTIN = new Set(['add', 'install', 'i', 'update', 'up', 'upgrade', 'remove', 'rm', 'uninstall', 'un', 'link', 'ln', 'unlink', 'import', 'rebuild', 'rb', 'prune',
  'fetch', 'dedupe', 'patch', 'patch-commit', 'patch-remove', 'audit', 'list', 'ls', 'll', 'la', 'outdated', 'why', 'licenses', 'exec', 'dlx', 'create', 'init', 'publish', 'pack', 'deploy', 'env',
  'setup', 'store', 'config', 'c', 'get', 'set', 'server', 'root', 'bin', 'doctor', 'recursive', 'm', 'multi', 'help', 'completion', 'approve-builds', 'ignored-builds', 'self-update', 'cat-file',
  'cat-index', 'find-hash', 'login', 'logout', 'whoami', 'view', 'info', 'search']);
// bun の組込みのコマンド。bun test は組込みのテストランナーで、scripts の test は実行しない。
const BUN_BUILTIN = new Set(['install', 'i', 'add', 'a', 'remove', 'rm', 'update', 'outdated', 'link', 'unlink', 'pm', 'build', 'init', 'create', 'c', 'x', 'upgrade', 'test', 'repl', 'exec',
  'publish', 'patch', 'patch-commit', 'audit', 'info', 'why', 'help', 'completions', 'discord']);
// 場所を変える旗の = 付きの形（--prefix=apps/x、-C=apps/x）。
const RUNNER_DIRECTORY_INLINE = /^(--prefix|--dir|--cwd|-C)=(.*)$/;
// install の後に test のスクリプトを実行するサブコマンド（npm: it・install-test・cit・install-ci-test・clean-install-test・sit、pnpm: it・install-test）。
const INSTALL_TEST = { npm: /^(?:it|install-test|cit|install-ci-test|clean-install-test|sit)$/, pnpm: /^(?:it|install-test)$/ };
// workspace の旗。道具ごとに、値で選ぶ旗（場所か名前）、= 付きの形、全部の workspace を回す旗、workspace の根で実行する旗。
// pnpm の -w は --workspace-root（値を取らない）。npm の旗は npmWorkspaceFlag で読む（npm の -w は --workspace で値を取る）。
const WORKSPACE_SELECT = { pnpm: /^(?:--filter|-F|--filter-prod)$/, bun: /^(?:--filter|-F)$/ };
const WORKSPACE_SELECT_INLINE = { pnpm: /^(?:--filter|-F|--filter-prod)=(.*)$/s, bun: /^(?:--filter|-F)=(.*)$/s };
const WORKSPACE_EVERY = { pnpm: /^(?:-r|--recursive)$/, bun: /^--workspaces$/ };
const WORKSPACE_ROOT = { pnpm: /^(?:-w|--workspace-root|--include-workspace-root(?:=true)?)$/ };
// npm の workspace の旗（nopt の読み方に合わせる）。null なら workspace の旗ではない。{ kind（null なら旗を打ち消す）, value, width（読んだ語の数）}。
// - -w・--workspace（= 付きも）: 値で選ぶ。
// - --workspaces・-ws・--ws: 全部の workspace。-iwr・--iwr・--include-workspace-root と、その前方一致の略記（--include-w…）: workspace の根でも実行する。
// - --inc・--incl・--include- のように、--include（依存の種類の旗）と根の旗のどちらの略記か判別できない語も、根の旗として読む（呼び出す場所も判定する。安全側）。
// - 真偽の旗は =true・=false と、後ろの true・false（nopt は真偽の旗の後ろの true・false を値として読む）を読み、false なら打ち消す。
const NPM_ROOT_FLAG = '--include-workspace-root';
function npmWorkspaceFlag(token, next) {
  const at = token.indexOf('='), name = at < 0 ? token : token.slice(0, at), inline = at < 0 ? null : token.slice(at + 1);
  if (name === '-w' || name === '--workspace') return inline !== null ? { kind: 'select', value: inline, width: 1 } : { kind: 'select', value: next ?? null, width: 2 };
  const kind = /^(?:--workspaces|-ws|--ws)$/.test(name) ? 'every'
    : name === '-iwr' || name === '--iwr' || (name.length >= 5 && name !== '--include' && NPM_ROOT_FLAG.startsWith(name)) ? 'root' : null;
  if (!kind) return null;
  if (inline !== null) return { kind: /^false$/i.test(inline) ? null : kind, width: 1 };
  if (/^(?:true|false)$/.test(next ?? '')) return { kind: next === 'false' ? null : kind, width: 2 };
  return { kind, width: 1 };
}
// pnpm の全部の workspace を回すサブコマンド（pnpm recursive run deploy・pnpm m run deploy）。
const PNPM_RECURSIVE = /^(?:recursive|m|multi)$/;
// yarn workspaces foreach の値を取る旗（-j 4 の 4 をスクリプト名と読まない）。
const YARN_FOREACH_VALUED = /^(?:-j|--jobs|--include|--exclude|--from)$/;
// スクリプトを実行する呼び出しなら { name, restart（restart の決まりで展開するか）, places（判定する場所の並び）}。それ以外は null。
// places の各要素は { directory（--prefix などの値。無ければ null で、呼び出した場所）, extra（スクリプトに付け足す引数）, workspace（workspace の旗。無ければ null）}。
// workspace は { selectors（{ kind: 'select'（旗の値）| 'name'（yarn workspace の名前）, value }）, every（全部を回す）, root（workspace の根でも実行する）}。
// 場所を変える旗（--prefix・-C・--dir・--cwd、= 付きも）と workspace の旗は -- より前だけを読む。
// - スクリプト名の前の旗: その場所だけを判定する（どの道具も自分の設定として読む）。
// - スクリプト名の後ろの旗: 道具によって扱いが違う（npm は自分の設定として読み、pnpm（v7 以降）・bun・yarn はスクリプトへ渡す）。
//   どちらで解釈されても抜けないよう、旗の先の場所（旗は付け足さない）と、旗の無い場所（旗と値をスクリプトに付け足す）の両方を判定する。
// yarn workspace 名前 X は、名前の workspace で yarn X を実行する。yarn workspaces foreach [旗] [run] X と yarn workspaces run X（yarn 1）は全部の workspace で実行する。
function scriptInvocation({ program, args = [] }) {
  if (!SCRIPT_RUNNER.test(program ?? '')) return null;
  let separator = args.length;
  let positionals = [];
  const flags = [], workspaceFlags = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') { separator = index; break; }
    const inline = token.match(RUNNER_DIRECTORY_INLINE);
    if (inline) { flags.push({ at: index, indexes: [index], value: inline[2] }); continue; }
    const npmFlag = program === 'npm' ? npmWorkspaceFlag(token, args[index + 1]) : null;
    if (npmFlag) {
      if (npmFlag.kind) workspaceFlags.push({ at: index, indexes: npmFlag.width === 2 ? [index, index + 1] : [index], kind: npmFlag.kind, value: npmFlag.value });
      index += npmFlag.width - 1; continue;
    }
    const selected = WORKSPACE_SELECT_INLINE[program]?.exec(token);
    if (selected) { workspaceFlags.push({ at: index, indexes: [index], kind: 'select', value: selected[1] }); continue; }
    if (WORKSPACE_SELECT[program]?.test(token)) { workspaceFlags.push({ at: index, indexes: [index, index + 1], kind: 'select', value: args[index + 1] ?? null }); index += 1; continue; }
    if (WORKSPACE_EVERY[program]?.test(token)) { workspaceFlags.push({ at: index, indexes: [index], kind: 'every' }); continue; }
    if (WORKSPACE_ROOT[program]?.test(token)) { workspaceFlags.push({ at: index, indexes: [index], kind: 'root' }); continue; }
    if (program === 'yarn' && args[positionals[0]] === 'workspaces' && YARN_FOREACH_VALUED.test(token)) { index += 1; continue; }
    if (RUNNER_VALUED.test(token)) {
      if (RUNNER_DIRECTORY.test(token)) flags.push({ at: index, indexes: [index, index + 1], value: args[index + 1] ?? null });
      index += 1; continue;
    }
    // それ以外の旗（npm run --silent deploy）は値を取らないものとして読み飛ばす。
    if (token.startsWith('-')) continue;
    positionals.push(index);
  }
  // workspace を選ぶサブコマンドは、選び方を workspace の旗として控え、残りをいつもの呼び出しとして読む。
  if (program === 'pnpm' && PNPM_RECURSIVE.test(args[positionals[0]] ?? '')) {
    workspaceFlags.push({ at: positionals[0], indexes: [positionals[0]], kind: 'every' });
    positionals = positionals.slice(1);
  }
  else if (program === 'yarn' && args[positionals[0]] === 'workspace' && positionals.length > 1) {
    workspaceFlags.push({ at: positionals[0], indexes: positionals.slice(0, 2), kind: 'name', value: args[positionals[1]] });
    positionals = positionals.slice(2);
  }
  else if (program === 'yarn' && args[positionals[0]] === 'workspaces' && /^(?:foreach|run)$/.test(args[positionals[1]] ?? '')) {
    workspaceFlags.push({ at: positionals[0], indexes: positionals.slice(0, 2), kind: 'every' });
    positionals = positionals.slice(2);
  }
  const subAt = positionals[0], sub = args[subAt] ?? '';
  let nameAt = -1, restart = false;
  if (program === 'npm') nameAt = /^(?:run|run-script|rum|urn)$/.test(sub) ? positionals[1] ?? -1 : /^(?:start|test|tst|t|stop|restart)$/.test(sub) || INSTALL_TEST.npm.test(sub) ? subAt : -1;
  else if (program === 'pnpm') nameAt = /^(?:run|run-script)$/.test(sub) ? positionals[1] ?? -1 : sub && !PNPM_BUILTIN.has(sub) ? subAt : -1;
  else if (program === 'bun') nameAt = sub === 'run' ? positionals[1] ?? -1 : sub && !BUN_BUILTIN.has(sub) ? subAt : -1;
  else if (program === 'yarn') nameAt = sub === 'run' ? positionals[1] ?? -1 : sub && !YARN_BUILTIN.has(sub) ? subAt : -1;
  if (nameAt < 0 || nameAt === undefined) return null;
  let name = args[nameAt];
  if (!name) return null;
  if (nameAt === subAt) {
    if ((program === 'npm' || program === 'pnpm') && (/^(?:tst|t)$/.test(name) || INSTALL_TEST[program].test(name))) name = 'test';
    if ((program === 'npm' || program === 'pnpm') && name === 'restart') restart = true;
  }
  const before = flags.filter(flag => flag.at < nameAt), after = flags.filter(flag => flag.at > nameAt);
  // スクリプト名より後ろの引数（skip に入れた位置は除く）と、-- の後ろの引数はスクリプトに付け足す。
  const extraOf = skip => {
    const extra = [];
    for (let index = nameAt + 1; index < args.length; index += 1) if (index !== separator && !skip.has(index)) extra.push(args[index]);
    return extra;
  };
  const workspaceBefore = workspaceFlags.filter(flag => flag.at < nameAt), workspaceAfter = workspaceFlags.filter(flag => flag.at > nameAt);
  const workspaceOf = list => list.length ? {
    selectors: list.filter(flag => flag.kind === 'select' || flag.kind === 'name').map(flag => ({ kind: flag.kind, value: flag.value })),
    every: list.some(flag => flag.kind === 'every'), root: list.some(flag => flag.kind === 'root'),
  } : null;
  const afterIndexes = new Set([...after, ...workspaceAfter].flatMap(flag => flag.indexes));
  const directory = before.length ? before.at(-1).value : null, workspace = workspaceOf(workspaceBefore);
  const places = [{ directory, extra: extraOf(new Set()), workspace }];
  for (const flag of after) places.push({ directory: flag.value, extra: extraOf(afterIndexes), workspace });
  // スクリプト名の後ろの workspace の旗も、場所の旗と同じく、旗の先（選んだ workspace）と旗の無い場所の両方で判定する。
  for (const flag of workspaceAfter) places.push({ directory, extra: extraOf(afterIndexes), workspace: workspaceOf([...workspaceBefore, flag]) });
  return { name, restart, program, places };
}
// 展開するスクリプトの名前の並び（pre・本体・post）。実行されないなら null。
// restart: npm は restart があればそれだけ、無ければ stop と start。pnpm は stop・restart・start（あるものだけ）。
function scriptParts(invocation, scripts) {
  const withHooks = name => [`pre${name}`, name, `post${name}`].filter(part => Object.hasOwn(scripts, part));
  const { name } = invocation;
  if (invocation.restart) {
    const names = invocation.program === 'npm' && Object.hasOwn(scripts, 'restart') ? ['restart'] : invocation.program === 'npm' ? ['stop', 'start'] : ['stop', 'restart', 'start'];
    const present = names.filter(item => Object.hasOwn(scripts, item));
    return present.length ? present.flatMap(item => withHooks(item).map(part => ({ part, main: item }))) : null;
  }
  return Object.hasOwn(scripts, name) ? withHooks(name).map(part => ({ part, main: name })) : null;
}
// cd の行き先の語（shell-parse の cdTarget の targets の 1 つ）の場所。分からない（変数・ホーム・直前の場所・PowerShell の +・pushd +N／-N のようなスタックの回転）なら null。
// +N・-N はシェルに関係なく null にする（PowerShell・cmd では普通のフォルダー名だが、強めに倒す）。
// shell: 行き先の語を読むシェル（PowerShell・cmd の \ は区切り。shell-parse の shellPath）。platform: OS の種類（win32 の bash は /c/… を C:/… と読む）。
// 元の場所が分からない（base が null）時も、絶対パスの行き先は解決する。
// 返り値は場所の配列（分からなければ null）。win32 の bash の /cygdrive/x/… は、読み替えた場所と書いたままの場所の両方（shell-parse の shellPaths。
// 失敗して元の場所に留まる場合は呼び出し側が cygdrivePath で足す）。
function cdDestinations(base, destination, shell, platform) {
  if (!destination || /[$%`~(]/.test(destination) || destination === '-' || /^[+-]\d+$/.test(destination)) return null;
  const places = [];
  for (const path of shellPaths(destination, shell, platform)) {
    if (base === null || base === undefined) { if (isAbsolute(path)) places.push(resolve(path)); }
    else places.push(resolve(base, path));
  }
  return places.length ? places : null;
}
// 場所の候補の上限。存在を確かめられない cd が続くと候補が倍に増えるため、超えたら候補を「多すぎる」の印にし、スクリプトの実行を止める（強めに倒す）。
const MAX_PLACES = 32;
const TOO_MANY_PLACES = Symbol('too-many-places');
const uniquePlaces = places => {
  if (places.includes(TOO_MANY_PLACES)) return [TOO_MANY_PLACES];
  const unique = [...new Set(places)];
  return unique.length > MAX_PLACES ? [TOO_MANY_PLACES] : unique;
};
// 同じ区切りの中で先行する cd を反映した、各コマンドの場所の候補（配列）。( … ) の中の cd は外に効かない（shell-parse の scope）。
// cwd は場所か場所の候補の配列。null の候補は判定しない。
// isDirectory を渡すと、cd の行き先が存在するフォルダーと確かめられない時は cd が失敗した場合も考え、行き先と元の場所（それまでの候補すべて）を候補にする
// （区切りの種類 ;・&&・||・&・改行に関係なく両方。&& の後で余分に止まるのは許容）。渡さない時は行き先だけ。
// 戻る先の分からない移動（行き先の分からない cd（変数・ホーム・-・値の無い旗・pushd +N／-N）、popd・Pop-Location・popl（+N・-N を含む））の後は、今の候補に、
// その区切りでそれまでに候補になった場所すべて（区切りの始まりの場所、pushd・cd の前の場所。外の区切りの履歴も引き継ぐ）を加える。
// pushd の積み上げは真似ず、戻りうる場所すべてを判定する（強めに倒す）。
// 範囲は command.place（shell-parse。無ければ scope）で分ける。パイプライン・バックグラウンドの段（detached）の中の移動は、その段の中だけに効き、
// 段の外の範囲へは置き換えずに「それまでの候補と行き先の和」として伝える（元の場所を必ず残す）。
// baseOf は範囲の名前か、コマンド（その place）を受け取る。
// cd の引数は shell-parse の cdArguments・cdTarget で読む（cmd・PowerShell の空白の無い cd..・cd\、PowerShell の値を取る旗）。
// 失敗して元の場所に留まりうる cd（表に無い旗・曖昧な略称・Set-Location の -StackName と行き先など。cdTarget の stay）と、
// win32 の bash の cd /cygdrive/x/…（Git Bash の既定では失敗する）は、行き先と元の場所の両方を候補にする。
// platform: OS の種類（既定は process.platform。試験で差し替える）。
// uncertain は、その範囲（と親の範囲）で戻る先の分からない移動があったか（候補の計算は変えない。配備の Bundle の場所を決められない印に使う）。
// outer: 外側の場所の候補（スクリプトを展開する時、呼び出し元のシェルの場所とそれまでに通った場所）。
// package.json のスクリプトの中の行き先の分からない cd（cd -・$OLDPWD・$INIT_CWD・%INIT_CWD%・$env:INIT_CWD・$X・~・引数なし）は、
// npm を呼んだ場所（INIT_CWD）やその前の場所（OLDPWD）へ戻りうるので、cd の後だけ外側の場所も候補に加える。
// popd・Pop-Location には加えない（npm が起動するシェルのスタックは空で、popd は失敗して元の場所に留まる）。
// 最上位の cd - が前回の呼び出しの場所（会話のシェルの OLDPWD）へ戻りうる形は範囲外。
// PowerShell のパイプの入力で移る Set-Location（`'apps/x' | Set-Location`・`Get-Item apps/x | Set-Location`）は、cdArguments が前の段から読んだ行き先と stay を返す。
// 前の段から読めない時（Get-ChildItem・変数など）は `$input` を返し、ここでは戻る先の分からない移動（back と markUnknown）になる。
// onOuter: 外側の場所を候補に加えた時に呼ぶ（展開の結果が外側の場所によるかの印。展開の記憶の鍵に外側の場所を入れるかを決める）。
// wider: 外側の場所の候補にその祖先（案件の根まで。widerPlaces）を足したものを返す関数。行き先の分からない cd（cd $(git rev-parse --show-toplevel)・
// cd "$PROJECT_ROOT"・cd -・~ など）は、外側の場所の代わりにこれを加える（呼び出す場所の外の案件の根へも移りうる）。
// trusted: 呼び出す場所（外側の場所）だけへ戻る行き先か（npm のスクリプトの中の $INIT_CWD。callerTarget）。その行き先には祖先を足さない。
function locator(cwd, isDirectory = null, platform = process.platform, outer = [], { onOuter = null, wider = null, trusted = null } = {}) {
  const start = uniquePlaces(Array.isArray(cwd) ? cwd : [cwd ?? null]);
  const bases = new Map([['0', start]]);
  const histories = new Map([['0', start]]);
  const unknown = new Set();
  const markUnknown = scope => { unknown.add(scope); for (const outer of detachedOuterPlaces(scope)) unknown.add(outer); };
  const uncertain = target => {
    for (let scope = keyOf(target); scope !== null; scope = parentScope(scope)) if (unknown.has(scope)) return true;
    return false;
  };
  const keyOf = target => typeof target === 'string' ? target : target.place ?? target.scope;
  const baseOf = target => {
    const scope = keyOf(target);
    if (!bases.has(scope)) {
      const parent = parentScope(scope);
      bases.set(scope, parent === null ? start : baseOf(parent));
      histories.set(scope, parent === null ? start : histories.get(parent));
    }
    return bases.get(scope);
  };
  const update = (scope, places) => {
    const next = uniquePlaces(places);
    bases.set(scope, next);
    histories.set(scope, uniquePlaces([...histories.get(scope), ...next]));
    // 段の外の範囲へは和として伝える。
    for (const outer of detachedOuterPlaces(scope)) { baseOf(outer); bases.set(outer, uniquePlaces([...bases.get(outer), ...next])); histories.set(outer, uniquePlaces([...histories.get(outer), ...next])); }
  };
  // cd なら場所を更新して true を返す。
  const move = command => {
    const scope = keyOf(command);
    const cd = cdArguments(command, command.shell);
    if (cd) {
      const current = baseOf(scope), shell = pathShell(command.program, command.shell), next = [];
      // 行き先は、シェルが渡す値（bash の \h は h）と書いたままの値（\h）の両方を候補にする。
      const readings = (command.written && command.written.args !== command.args ? [command.args, command.written.args] : [command.args])
        .map(args => { const each = cdArguments(command, command.shell, args), target = cdTarget(each.args, shell, each.verb); return { targets: target.targets, stay: target.stay || each.stay }; });
      // far: 呼び出す場所の外（案件の根や祖先）へも移りうる行き先があったか。
      let back = false, far = false;
      for (const base of current) {
        if (base === TOO_MANY_PLACES) { next.push(base); continue; }
        for (const { targets, stay } of readings) {
          if (!targets.length) { next.push(base); back = true; far = true; continue; }
          for (const target of targets) {
            const destinations = cdDestinations(base, target, shell, platform);
            if (destinations === null) { next.push(base); back = true; if (!trusted?.(target)) far = true; continue; }
            for (const destination of destinations) {
              next.push(destination);
              if (isDirectory && !isDirectory(destination)) next.push(base);
            }
            // /cygdrive/x/… は Git Bash の既定の mount の表では無い場所で、cd は失敗して元の場所に留まる。
            if (cygdrivePath(target, shell, platform)) next.push(base);
          }
          if (stay) next.push(base);
        }
      }
      if (back) markUnknown(scope);
      if (back && outer.length) onOuter?.();
      update(scope, back ? [...next, ...histories.get(scope), ...(far && wider ? wider() : outer)] : next);
      return true;
    }
    if (/^(?:popd|pop-location|popl)$/.test(command.program ?? '')) {
      markUnknown(scope);
      update(scope, [...baseOf(scope), ...histories.get(scope)]);
      return true;
    }
    return false;
  };
  // その範囲でそれまでに候補になった場所すべて（スクリプトの中の行き先の分からない cd が戻りうる外側の場所）。
  const historyOf = target => { baseOf(target); return histories.get(keyOf(target)); };
  return { baseOf, move, uncertain, historyOf };
}
// スクリプトの呼び出しに渡す外側の場所の候補: 呼び出す場所（INIT_CWD）、その範囲でそれまでに通った場所（OLDPWD・cd -）、受け取った外側の場所（入れ子の npm）。
const outerPlaces = (base, history, outer = []) => uniquePlaces([...(Array.isArray(base) ? base : [base]), ...history, ...outer]);
// 案件の根（root）の中の場所なら、その親から根までの祖先（根を含む）。根そのもの・根の外の場所・root が無い時は空。
// 祖先は案件の根までで、ファイルシステムの根までは足さない（候補の上限を超えて止まりすぎる）。
function ancestorsWithin(place, root) {
  if (typeof place !== 'string' || typeof root !== 'string' || !root) return [];
  const top = resolve(root), inside = relative(top, place);
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return [];
  const ancestors = [];
  for (let current = place; ;) {
    const parent = dirname(current);
    if (parent === current) break;
    ancestors.push(parent);
    if (!relative(top, parent)) break;
    current = parent;
  }
  return ancestors;
}
// 行き先の分からない cd・場所の旗が移りうる場所: 外側の場所の候補と、その祖先（案件の根まで）。root が無ければ外側の場所の候補だけ（今までどおり）。
const widerPlaces = (outer, root) => root ? uniquePlaces([...outer, ...outer.flatMap(place => ancestorsWithin(place, root))]) : outer;
// npm はスクリプトを走らせる時、INIT_CWD をその npm を呼んだ場所に必ず置き直す（@npmcli/config の set-envs）。スクリプトの中で INIT_CWD を置き換えていなければ、
// $INIT_CWD・${INIT_CWD}・%INIT_CWD%・$env:INIT_CWD への移動は呼び出す場所（外側の場所）だけで判定し、祖先は足さない。
// 置き換え（export INIT_CWD=…・set INIT_CWD=…・$env:INIT_CWD = …・read INIT_CWD など）は、参照の形以外で INIT_CWD の語が出てくるかで大まかに見る（止める側に倒す）。
const INIT_CWD_REFERENCE = String.raw`(?:\$\{INIT_CWD\}|\$INIT_CWD(?![A-Za-z0-9_])|%INIT_CWD%|\$env:INIT_CWD(?![A-Za-z0-9_]))`;
const INIT_CWD_READ = new RegExp(`${INIT_CWD_REFERENCE}(?![ \\t]*[-+*/%.?]?\\??=)`, 'gi');
const INIT_CWD_ONLY = new RegExp(`^${INIT_CWD_REFERENCE}$`, 'i');
const trustsInitCwd = text => !/INIT_CWD/i.test(String(text ?? '').replace(INIT_CWD_READ, ''));
const callerTarget = target => INIT_CWD_ONLY.test(String(target ?? '').replace(/^(["'])(.*)\1$/s, '$2'));
// スクリプトの呼び出しを1段展開し、中身のコマンドを visit(command, level) に順に渡す（入れ子の npm run・前置き・cd を追う）。
// visit が文字列を返せば、そこで止めて返す。package.json が読めない・循環・深すぎる時は理由を返す。
// bases は場所の候補（配列か1つの場所）。候補ごと・判定する場所ごと（スクリプト名の後ろに場所の旗がある時は複数）に判定し、どれか1つで理由が出れば返す。
// null の候補は判定しない。行き先の分からない場所の旗（変数・ホーム）は、呼び出す場所と外側の場所（outer）で判定する。
// 重複は、さかのぼって見つかった package.json の場所と付け足す引数で除く（存在しない多くの候補が同じ祖先へさかのぼる時に展開をやり直さない）。
// outer: 外側の場所の候補（outerPlaces。中身の行き先の分からない cd が戻りうる場所）。記憶の鍵に入れるための文字列はここで 1 回だけ作る。
function walkScript(command, bases, options, level, chain, visit, outer = []) {
  const invocation = scriptInvocation(command);
  if (!invocation || !options.readScripts) return null;
  const cache = options.scriptCache ??= scriptCache();
  const seen = new Set();
  const outerKey = outer.map(place => place === TOO_MANY_PLACES ? '\u0001too-many' : String(place)).join('\u0000');
  for (const base of Array.isArray(bases) ? bases : [bases]) {
    if (base === TOO_MANY_PLACES) return REASON.scriptPlaces;
    if (base === null || base === undefined) continue;
    for (const place of invocation.places) {
      if (place.directory === undefined) continue;
      // 行き先の分からない場所の旗（npm --prefix "$INIT_CWD"・yarn --cwd $OLDPWD・--prefix=%INIT_CWD%・~）は、呼び出し元の場所へ戻りうるので、
      // 呼び出す場所と外側の場所の候補すべてで判定する（外側の場所を使ったと数える。候補が多すぎれば止める）。
      // 呼び出す場所の外（案件の根や祖先）へも移りうる値（$PROJECT_ROOT・$(git …) など）は祖先も足す（$INIT_CWD は除く）。
      const unknown = place.directory !== null && /[$%`~]/.test(place.directory);
      const candidates = unknown ? uniquePlaces([base, ...(options.trustsInitCwd && callerTarget(place.directory) ? outer : widerPlaces(outer, options.root))]) : null;
      if (unknown && candidates.includes(TOO_MANY_PLACES)) return REASON.scriptPlaces;
      if (unknown && outer.length) cache.outerUses += 1;
      // win32 の bash の --prefix /c/… も C:/… と読む（options.hostPlatform、既定は process.platform）。
      // /cygdrive/c/… は読み替えた場所と書いたままの場所の両方で判定する（shell-parse の shellPaths。書いたままの場所は読み替える前の判定を弱めないために残す。
      // Git Bash の実際の / は Git の導入先で、その読み替えは別に行う）。
      const directories = unknown ? candidates.filter(item => typeof item === 'string')
        : place.directory === null ? [base] : shellPaths(place.directory, command.shell, options.hostPlatform ?? process.platform).map(path => resolve(base, path));
      for (const directory of directories) {
        // workspace の旗があれば、その場所から選んだ workspace の場所で判定する。確かめられなければ止める。
        const targets = place.workspace ? workspaceTargets(directory, place.workspace, invocation.program, command.shell, options, cache) : [directory];
        if (typeof targets === 'string') return targets;
        for (const target of targets) {
          const found = packageAt(target, options.readScripts, cache);
          if (found.loaded.status === 'absent') continue;
          const key = `${found.directory}\u0000${place.extra.join('\u0000')}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const reason = walkScriptAt(command, invocation, found, place.extra, options, level, chain, visit, cache, outer, outerKey);
          if (reason) return reason;
        }
      }
    }
  }
  return null;
}
// 1回の判定（commandViolation・deploymentIntents・scriptsMentionDatabricks の各呼び出し）の中だけで使う記憶。
// packages: 場所 → さかのぼった結果。walks: 展開の決め手 → 展開の結果。
// outerUses: 外側の場所を使った回数（増えたら、その間の展開の結果は外側の場所による）。commands: 展開して読んだコマンドの数（MAX_SCRIPT_COMMANDS と比べる）。
// workspaces: workspace の旗の行き先の記憶。
function scriptCache() { return { packages: new Map(), walks: new Map(), workspaces: new Map(), outerUses: 0, commands: 0 }; }
// ---- workspace の旗----
// 選んだ workspace の場所の並び（呼び出す場所 directory から読む）。確かめられなければ REASON.workspacePlaces（文字列）を返す。
// - 全部を回す形（--workspaces・-ws・pnpm -r・recursive・yarn workspaces foreach、glob・依存の広がり・除外の付いた --filter）: 宣言のすべての workspace と呼び出す場所
//   （根の同じ名前のスクリプトも走りうるとして広く判定する）。宣言が無い・読めない・多すぎる時は止める。
// - 場所の値（./apps/x・{apps/x}・npm の apps/x）: 呼び出す場所と宣言のある祖先からの場所に package.json があればそこ、その下の宣言の workspace も足す
//   （npm -w apps は apps の下の workspace を選ぶ）。どれも無ければ止める。
// - 名前の値（yarn workspace x・pnpm --filter x・npm -w x）: 宣言の workspace のうち package.json の name が同じもの（pnpm は scope を省いた名前も）。引けなければ止める。
//   npm の値は場所の一致と名前の一致の和で判定する。
// - workspace の根（pnpm -w・--include-workspace-root）: 呼び出す場所と宣言のある祖先。
// 宣言は、呼び出す場所からファイルシステムの根までの祖先の package.json の workspaces（配列か { packages }）と pnpm-workspace.yaml の packages の和
// （どの道具がどれを読むかは区別しない。広く判定する）。
function workspaceTargets(directory, workspace, program, shell, options, cache) {
  const memo = cache.workspaces ??= new Map();
  const key = JSON.stringify([directory, program, shell, workspace]);
  if (!memo.has(key)) memo.set(key, resolveWorkspaceTargets(directory, workspace, program, shell, options));
  return memo.get(key);
}
// 旗の値の読み方: 'path'（場所）・'name'（名前）・'either'（npm は名前か場所のどちらとしても読む）・'every'（全部の workspace で判定する）。
// pnpm の ! で始まる除外・...（依存の広がり）・^・[git の参照]・glob、bun の ! と glob、npm の glob は 'every'。値が無ければ 'every'。
function selectorKind(program, { kind, value }) {
  if (value === null || value === undefined || value === '') return 'every';
  if (kind === 'name') return 'name';
  const text = String(value);
  if (program === 'pnpm') {
    if (/^!|\.\.\.|\^|\[|[*?]/.test(text)) return 'every';
    return /^\{.*\}$/s.test(text) || /^\.{1,2}(?:[\\/]|$)/.test(text) || isAbsolute(text) ? 'path' : 'name';
  }
  if (program === 'bun') {
    if (/^!|[*?[{]/.test(text)) return 'every';
    return /^\.{1,2}(?:[\\/]|$)/.test(text) || isAbsolute(text) ? 'path' : 'name';
  }
  return /[*?[\]{}!]/.test(text) ? 'every' : 'either';
}
// place が base そのものか、その下か。
function within(base, place) {
  const inside = relative(base, place);
  return inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
}
function resolveWorkspaceTargets(directory, { selectors, every, root }, program, shell, options) {
  const absent = { status: 'absent' };
  let roots = null, declared = null;
  const rootsOf = () => roots ??= workspaceRoots(directory, program, options);
  const declaredOf = () => declared ??= declaredWorkspaces(rootsOf(), options);
  const targets = [];
  const all = every || selectors.some(selector => selectorKind(program, selector) === 'every');
  if (all || root) targets.push(directory);
  if (root) {
    const found = rootsOf();
    if (found.error) return REASON.workspacePlaces;
    targets.push(...found.roots.map(item => item.directory));
  }
  if (all) {
    const found = declaredOf();
    if (found.error || !found.places.length) return REASON.workspacePlaces;
    targets.push(...found.places);
  }
  for (const selector of selectors) {
    const kind = selectorKind(program, selector);
    if (kind === 'every') continue;
    const value = String(selector.value).replace(/^\{(.*)\}$/s, '$1');
    const matched = [];
    let exact = [];
    if (kind === 'path' || kind === 'either') {
      const bases = [directory, ...(rootsOf().roots ?? []).map(item => item.directory)];
      const candidates = [...new Set(bases.flatMap(base => shellPaths(value, shell, options.hostPlatform ?? process.platform).map(path => resolve(base, path))))];
      exact = candidates.filter(candidate => (options.readScripts(candidate) ?? absent).status !== 'absent');
      const found = declaredOf();
      if (!exact.length && found.error && kind === 'path') return REASON.workspacePlaces;
      matched.push(...exact, ...(found.error ? [] : found.places.filter(place => candidates.some(candidate => within(candidate, place)))));
    }
    // npm の値は、同じ名前のフォルダー（workspace でないものも）があっても、名前の一致する workspace も選びうるので、場所の一致と名前の一致の和で判定する。
    // 宣言を確かめられない時は、場所の一致があればそれだけで判定する（宣言が読めなければ npm も workspace を選べない）。
    if (kind === 'name' || kind === 'either') {
      const found = declaredOf();
      if (found.error && !(kind === 'either' && exact.length)) return REASON.workspacePlaces;
      const named = found.error ? [] : workspacesNamed(found.places, value, program, options);
      if (typeof named === 'string') return named;
      matched.push(...named);
    }
    if (!matched.length) return REASON.workspacePlaces;
    targets.push(...matched);
  }
  // 候補の上限は、実際に判定する場所の数に掛ける（宣言の workspace が多い案件でも、名前で 1 つを選ぶ形は止めない）。
  const unique = uniquePlaces(targets);
  return unique.includes(TOO_MANY_PLACES) ? REASON.workspacePlaces : unique;
}
// 宣言の workspace のうち、package.json の name が value のもの。名前を読めない workspace があれば、それが選ばれるかを確かめられないので理由を返す。
// pnpm は scope を省いた名前（--filter web で @acme/web）も選ぶので、完全に一致するものが無ければ @scope/value の形のものすべてを選ぶ。
function workspacesNamed(places, value, program, options) {
  const names = [];
  for (const place of places) {
    const loaded = options.readScripts(place) ?? { status: 'absent' };
    if (loaded.status !== 'ok') return REASON.workspacePlaces;
    names.push([place, typeof loaded.name === 'string' ? loaded.name : null]);
  }
  const same = names.filter(([, name]) => name === value).map(([place]) => place);
  if (same.length || program !== 'pnpm' || value.startsWith('@')) return same;
  return names.filter(([, name]) => name?.startsWith('@') && name.slice(name.indexOf('/') + 1) === value && name.indexOf('/') > 1).map(([place]) => place);
}
// 呼び出す場所からファイルシステムの根までの、workspaces の宣言のある祖先（{ directory, patterns }）。読めない宣言があれば { error: true }。
// pnpm は pnpm-workspace.yaml だけを読むので、その読み手（options.readPnpmWorkspace）が無ければ確かめられないとする。
// pnpm-workspace.yaml を読めない（packages が無い・分からない形）時は、pnpm の呼び出しだけ確かめられないとする（ほかの道具はそのファイルを読まない）。
// options.root（案件の根）がある時は、根より上の読めない package.json・pnpm-workspace.yaml は無視する（読める宣言は使う）。
function workspaceRoots(directory, program, options) {
  if (program === 'pnpm' && !options.readPnpmWorkspace) return { error: true };
  const top = typeof options.root === 'string' && options.root ? resolve(options.root) : null;
  const roots = [];
  for (let current = directory, step = 0; step < 4096; step += 1) {
    const outside = top !== null && !within(top, current);
    const loaded = options.readScripts(current) ?? { status: 'absent' };
    if (loaded.status === 'invalid' && !outside) return { error: true };
    if (loaded.status === 'ok' && loaded.workspaces !== undefined && loaded.workspaces !== null) {
      const patterns = Array.isArray(loaded.workspaces) ? loaded.workspaces : Array.isArray(loaded.workspaces.packages) ? loaded.workspaces.packages : null;
      if (patterns && patterns.every(item => typeof item === 'string')) roots.push({ directory: current, patterns });
      else if (!outside) return { error: true };
    }
    const pnpm = options.readPnpmWorkspace?.(current) ?? { status: 'absent' };
    const pnpmValid = pnpm.status === 'ok' && Array.isArray(pnpm.packages);
    if (pnpm.status !== 'absent' && !pnpmValid && program === 'pnpm' && !outside) return { error: true };
    if (pnpmValid) roots.push({ directory: current, patterns: pnpm.packages });
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { roots };
}
// 宣言を広げた workspace の場所（package.json のある場所だけ）。広げられない glob・一覧の読み手が無い・広げた場所が多すぎる時は { error: true }。
// 宣言のある祖先（workspace の根）も含める（yarn・pnpm は根も名前で選べる）。! で始まる除外は無視する（広く判定する）。
// 広げた場所の数の上限（MAX_WORKSPACE_LISTING）は読む量を抑えるためで、判定する場所の数の上限（MAX_PLACES）は resolveWorkspaceTargets が掛ける。
const MAX_WORKSPACE_LISTING = 4096;
function declaredWorkspaces(found, options) {
  if (found.error) return { error: true };
  const places = found.roots.map(item => item.directory);
  for (const { directory, patterns } of found.roots) {
    for (const pattern of patterns) {
      if (pattern.startsWith('!')) continue;
      const expanded = expandWorkspacePattern(directory, pattern, options);
      if (!expanded) return { error: true };
      places.push(...expanded);
      if (places.length > MAX_WORKSPACE_LISTING) return { error: true };
    }
  }
  return { places: [...new Set(places)].filter(place => (options.readScripts(place) ?? { status: 'absent' }).status !== 'absent') };
}
// 宣言の 1 つ（apps/*・apps/x・packages/app-*）を広げる。段ごとの * だけを扱い、**・?・[ ]・{ }・( )・絶対パスは広げない（null）。
// node_modules と . で始まるフォルダーは、段が . で始まらない限り含めない。
function expandWorkspacePattern(root, pattern, options) {
  const text = pattern.replace(/\\/g, '/');
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null;
  const segments = text.split('/').filter(segment => segment && segment !== '.');
  if (segments.some(segment => segment.includes('**') || /[?[\]{}()]/.test(segment))) return null;
  let current = [root];
  for (const segment of segments) {
    if (!segment.includes('*')) { current = current.map(place => resolve(place, segment)); continue; }
    if (!options.listDirectories) return null;
    const matcher = new RegExp(`^${segment.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    const next = [];
    for (const place of current) {
      const names = options.listDirectories(place);
      if (!Array.isArray(names)) return null;
      for (const name of names) if (name !== 'node_modules' && (!name.startsWith('.') || segment.startsWith('.')) && matcher.test(name)) next.push(resolve(place, name));
    }
    if (next.length > MAX_WORKSPACE_LISTING) return null;
    current = next;
  }
  return current;
}
// npm と同じく、package.json の無い場所（readScripts が absent）からは根まで親へさかのぼり、最初に見つかった package.json の場所で判定する。
// 見つかった場所が中身を実行する場所と循環の鍵になる。node_modules での停止は見ない（強めに倒す）。場所の旗（--prefix など）の先でも同じにする
// （npm は --prefix の先ではさかのぼらず失敗するが、止めすぎても実害は小さい）。根まで無ければ判定しない。
function packageAt(directory, readScripts, cache = null) {
  if (cache?.packages.has(directory)) return cache.packages.get(directory);
  let current = directory, found = { directory, loaded: { status: 'absent' } };
  for (let step = 0; step < 4096; step += 1) {
    const loaded = readScripts(current) ?? { status: 'absent' };
    if (loaded.status !== 'absent') { found = { directory: current, loaded }; break; }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  cache?.packages.set(directory, found);
  return found;
}
// 同じ package.json・同じスクリプトの呼び出し（名前・restart・付け足す引数・前置きの環境変数）・同じ深さ・同じ展開の連なりなら、展開の結果は同じ。
// 1回の判定の中で同じ形の展開を繰り返さないよう、結果を記憶する。visit の副作用（見つけた印を立てる）は1回目の展開で済んでいる。
// 外側の場所（outer）が違う呼び出しの結果は、展開が外側の場所を使った時（中身の cd - など。入れ子の展開が使った時も含む）だけ使い回さない
// （中身の行き先が変わる）。使わなかった展開は外側の場所を鍵に入れずに記憶する（呼ぶ位置ごとに展開し直して数が爆発しない）。
// 外側の場所を使った展開は、鍵に { usesOuter: true } の印を置き、外側の場所を足した鍵に結果を置く。その結果を使った時も外側の場所を使ったと数える
// （呼び出し元の展開へ伝える）。
function walkScriptAt(command, invocation, found, extra, options, level, chain, visit, cache, outer = [], outerKey = '') {
  const key = JSON.stringify([found.directory, invocation.program, invocation.name, invocation.restart, extra, command.env ?? null, level, [...chain]]);
  const plain = cache.walks.get(key);
  if (plain && !plain.usesOuter) return plain.reason;
  const full = `${key}\u0002${outerKey}`;
  if (plain && cache.walks.has(full)) { cache.outerUses += 1; return cache.walks.get(full); }
  const before = cache.outerUses;
  const reason = expandScript(command, invocation, found, extra, options, level, chain, visit, outer);
  if (cache.outerUses !== before) { cache.walks.set(key, { usesOuter: true }); cache.walks.set(full, reason); }
  else cache.walks.set(key, { usesOuter: false, reason });
  return reason;
}
function expandScript(command, invocation, found, extra, options, level, chain, visit, outer = []) {
  const { directory, loaded } = found;
  if (loaded.status === 'invalid') return REASON.packageJson;
  if (loaded.status !== 'ok') return null;
  const scripts = loaded.scripts && typeof loaded.scripts === 'object' && !Array.isArray(loaded.scripts) ? loaded.scripts : {};
  const parts = scriptParts(invocation, scripts);
  if (!parts) return null;
  if (level > MAX_SCRIPT_DEPTH) return REASON.scriptNesting;
  for (const { part, main } of parts) {
    if (typeof scripts[part] !== 'string') return REASON.packageJson;
    const key = `${directory}\u0000${part}`;
    if (chain.has(key)) return REASON.scriptNesting;
    // -- の後ろの引数は本体のスクリプトの最後のコマンドに付く。前置きの環境変数（DATABRICKS_CONFIG_PROFILE=PROD npm run …）は中身に引き継ぐ。
    const text = scripts[part] + (part === main && extra.length ? ' ' + extra.map(requote).join(' ') : '');
    const next = new Set(chain).add(key);
    const cache = options.scriptCache ??= scriptCache();
    // 中身の $INIT_CWD を呼び出す場所として扱えるか（スクリプトの中で INIT_CWD を置き換えていないか）。展開の記憶は options の写しでも同じものを使う。
    // npm が INIT_CWD を呼んだ場所に置き直すことだけを根拠にするので、yarn・pnpm・bun（環境の INIT_CWD を受け継ぎうる）では信頼しない。
    const inner = { ...options, trustsInitCwd: invocation.program === 'npm' && trustsInitCwd(text) };
    // npm は Windows では cmd、それ以外では sh でスクリプトを実行する。両方の書き方で読む。
    for (const shell of ['bash', 'cmd']) {
      const commands = parseCommands(text, { shell, env: command.env });
      // 展開して読むコマンドの数が上限を超えたら止める。
      cache.commands += commands.length;
      if (cache.commands > MAX_SCRIPT_COMMANDS) return REASON.scriptExpansion;
      const reason = walkCommands(commands, directory, inner, level, next, visit, 0, outer);
      if (reason) return reason;
    }
  }
  return null;
}
// outer: 外側の場所の候補（locator の outer）。中のスクリプトの呼び出し・埋め込みのコマンドには、ここまでの場所を足して渡す。
// 中身の行き先の分からない cd が外側の場所を候補に加えたら、展開の記憶に外側の場所を使ったと数える。
// options.root（案件の根）があれば、行き先の分からない cd は外側の場所の祖先（根まで）へも移りうるとする。スクリプトの中の $INIT_CWD は除く。
function walkCommands(commands, cwd, options, level, chain, visit, embedding = 0, outer = []) {
  const { baseOf, move, historyOf } = locator(cwd, options.isDirectory, options.hostPlatform, outer, {
    onOuter: () => { (options.scriptCache ??= scriptCache()).outerUses += 1; },
    wider: () => widerPlaces(outer, options.root), trusted: options.trustsInitCwd ? callerTarget : null });
  for (const command of commands) {
    if (move(command)) continue;
    const base = baseOf(command);
    // git の下位コマンドを直接呼ぶ形（git-commit --no-verify など）は git <サブコマンド> として読む。元の形の判定も残す（今までの判定を弱めない）。
    const git = asGit(command);
    let reason = visit(git, level) ?? (git !== command ? visit(command, level) : null);
    let inner = null;
    const innerOf = () => inner ??= outerPlaces(base, historyOf(command), outer);
    if (!reason && SCRIPT_RUNNER.test(command.program ?? '')) reason = walkScript(command, base, options, level + 1, chain, visit, innerOf());
    if (!reason && embedding < 3 && command.program && !NOT_WRAPPERS.has(command.program) && !harnessCli(command)) {
      const extra = options.unattendedDeny?.length ? denyPrograms(options.unattendedDeny) : null;
      const embedded = embeddedCommands(command, extra);
      if (embedded) reason = walkCommands(embedded, base, options, level, chain, visit, embedding + 1, innerOf());
      // 先に git の下位コマンドの名前を拾った時は、今までの拾い方の中身も判定する。
      const plain = reason ? null : embeddedWithoutDashed(command, extra);
      if (plain) reason = walkCommands(plain, base, options, level, chain, visit, embedding + 1, innerOf());
    }
    if (reason) return reason;
  }
  return null;
}
// 展開した中身の databricks のコマンドに、直接書いた時と同じ規則を当てる。git のコマンドには hook の迂回の規則だけを当てる
// （"clean": "git clean -fdx" のような、利用者が用意した後片付けのスクリプトは止めない）。
// 無人の drive の中では、中身の git push・gh・databricks も止める。
const scriptDatabricksVisitor = options => command => {
  const unattended = unattendedDenyViolation(command, options.unattendedDeny); if (unattended) return unattended;
  if (command.program === 'databricks') return databricksViolation(command, options);
  if (command.program === 'git') return gitViolation(command.args, command.env) === REASON.gitHooks ? REASON.gitHooks : null;
  return null;
};
function scriptViolation(command, options) {
  const invocation = scriptInvocation(command);
  if (!invocation || !options.readScripts) return null;
  // options.outer: violationOf が添える外側の場所の候補（呼び出す場所とそれまでに通った場所）。
  const reason = walkScript(command, options.cwd, options, 1, new Set(), scriptDatabricksVisitor(options), options.outer ?? outerPlaces(options.cwd, []));
  return reason ? scriptReason(invocation.name, reason) : null;
}
// コマンドの中のスクリプトの呼び出しを展開した中身に databricks があるか（hook が決め事を読むかどうかの手がかり）。
// root（案件の根）は commandViolation と同じ（行き先の分からない cd の後は根までの祖先でも探す）。
export function scriptsMentionDatabricks(text, { root = null, shell = 'bash', cwd = null, readScripts = null, isDirectory = null, hostPlatform = process.platform, readPnpmWorkspace = null, listDirectories = null } = {}) {
  if (!readScripts) return false;
  let found = false;
  const reason = walkCommands(parseCommands(String(text ?? ''), { shell }), cwd, { root, readScripts, isDirectory, hostPlatform, readPnpmWorkspace, listDirectories, scriptCache: scriptCache() }, 0, new Set(), (command, level) => {
    if (level > 0 && (command.program === 'databricks' || DATABRICKS_WORD.test(command.text ?? ''))) found = true;
    return null;
  });
  // 展開の上限・workspace の行き先で中身を確かめ切れない時は、databricks があるものとして扱う（決め事を読む側に倒す）。
  return found || UNCHECKED_SCRIPTS.has(reason);
}
// 中身を確かめ切れない理由（展開の上限・workspace の行き先）。配備の照合と決め事を読む手がかりでは、配備があるものとして扱う。
const UNCHECKED_SCRIPTS = new Set([REASON.scriptExpansion, REASON.workspacePlaces]);

// pnpm-workspace.yaml の packages の並び（hook が読んだ文字列を渡す）。読めなければ null（workspace の旗を止める）。
// 読むのは最上位の packages:（"packages":・'packages': も）の、ブロックの並び（字下げあり・なしの - 'apps/*'）とフローの並び（['apps/*']。複数行も）だけ。
// packages が無い・値が無い（pnpm の既定が分からない。根だけのことも、'.' と '**' のこともある）、それ以外の形（入れ子の対応・アンカー・別名・
// ブロックの文字列）は null（読めない）。
const PNPM_PACKAGES_KEY = /^(?:packages|"packages"|'packages')[ \t]*:(?=[ \t]|$)/;
export function pnpmWorkspacePackages(text) {
  const lines = String(text ?? '').replace(/^﻿/, '').split(/\r?\n/);
  const scalar = value => {
    const quoted = value.match(/^(['"])(.*)\1$/s);
    const item = quoted ? quoted[2] : value;
    return !item || (!quoted && /^[&*!|>{[\]'"]/.test(item)) ? null : item;
  };
  const strip = line => line.replace(/(^|\s)#.*$/, '').trimEnd();
  const at = lines.findIndex(line => PNPM_PACKAGES_KEY.test(line));
  if (at < 0) return null;
  const rest = strip(lines[at].replace(PNPM_PACKAGES_KEY, '')).trim();
  if (rest) {
    if (!rest.startsWith('[')) return null;
    // 複数行のフローの並びは、閉じ括弧まで続けて読む。
    let flow = rest;
    for (let index = at + 1; !flow.includes(']') && index < lines.length; index += 1) flow += ' ' + strip(lines[index]).trim();
    const body = flow.match(/^\[(.*)\]$/s);
    if (!body) return null;
    const parts = body[1].split(',').map(item => item.trim());
    if (parts.length && parts.at(-1) === '') parts.pop();
    const items = parts.map(scalar);
    return items.includes(null) ? null : items;
  }
  const items = [];
  for (const line of lines.slice(at + 1)) {
    const body = strip(line);
    if (!body.trim()) continue;
    const entry = body.match(/^\s*-\s+(.*)$/);
    // 字下げの無い行は、- で始まる並びの続きでなければ packages の終わり。
    if (!entry) { if (/^\s/.test(body)) return null; break; }
    const item = scalar(entry[1].trim());
    if (item === null) return null;
    items.push(item);
  }
  return items.length ? items : null;
}

// ---- そのほか ----
// 本番向けのスクリプト（deploy:prod、deploy prod、release production、prod-deploy など）。引数を空白でつないで判定する（0.8.3と同じ範囲）。
const PROD_SCRIPT = /(?:deploy|release)(?:[:_./-]|\s+)(?:prod|production)\b|\bprod(?:uction)?[-_.:](?:deploy|release)\b/i;
// インラインのコード（python -c、node -e など）。中の文字列のSQL（spark.sql('DROP TABLE …')）を判定する。
const INLINE_CODE = { node: /^(?:-e|--eval|-p|--print)$/, bun: /^(?:-e|--eval)$/, deno: /^eval$/, python: /^-c$/, python3: /^-c$/, py: /^-c$/, perl: /^-[a-z]*e$/i, ruby: /^-e$/, php: /^-r$/, rscript: /^-e$/ };
function inlineSqlViolation({ program, args }) {
  const flag = INLINE_CODE[program];
  const index = flag ? args.findIndex(token => flag.test(token)) : -1;
  if (index < 0) return null;
  const code = args.slice(index + 1).join(' ');
  // 文字列をSQLとして読むのは、SQLを実行する呼出し（spark.sql(…)、execute(…)、query(…) など）がある時だけ（print('delete from …') は止めない）。
  const callsSql = /\b(?:sql|execute|executemany|executescript|query|exec_driver_sql|run_sql|raw)\s*\(/i.test(code);
  const literals = callsSql ? [...code.matchAll(/("""|'''|"|')((?:\\[\s\S]|(?!\1)[\s\S])*?)\1/g)].map(match => match[2]) : [];
  return sqlViolation(literals) ?? (/\b(?:DROP\s+(?:TABLE|VIEW|CATALOG|SCHEMA|DATABASE|VOLUME)|TRUNCATE\s+TABLE)\b/i.test(code) ? REASON.sql : null);
}
// 権限確認を省く起動の旗。起動の仕方（npx・node …/cli.js・別名）に関係なく止める（0.8.3と同じ範囲）。
const BYPASS_FLAG = /^(?:--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--allow-all(?:-tools|-paths)?|--yolo|--no-sandbox)(?:=.*)?$/i;
function httpViolation(command) {
  // URL の書き方（大文字小文字・連続の /）に関係なく見つけ、パスは apiPathViolation で正規化する。
  const url = command.args.find(token => /\/api\/+2\.\d\//i.test(token));
  if (!url) return null;
  const methods = [...flagValues(command.args, 'X', 'request'), ...flagValues(command.args, null, 'method')];
  const index = command.args.findIndex(token => /^-method$/i.test(token));
  if (index >= 0) methods.push(command.args[index + 1] ?? '');
  const bodies = [...flagValues(command.args, 'd', 'data'), ...flagValues(command.args, null, 'data-raw'), ...flagValues(command.args, null, 'data-binary')];
  const bodyIndex = command.args.findIndex(token => /^-body$/i.test(token));
  if (bodyIndex >= 0) bodies.push(command.args[bodyIndex + 1] ?? '');
  const method = (methods.at(-1) ?? (bodies.length ? 'post' : 'get')).toLowerCase();
  return apiPathViolation(method, url, unescapeJson(bodies.join('\n')));
}
// ---- 確認中のサーバー・DB を止めるコマンド----
// port やプログラム名で探して止める形（pkill・killall・kill-port・fuser -k・taskkill /IM・Stop-Process -Name・探した PID への kill）と、DB の削除を止める。
// 自分が起動したプロセスを控えた PID で止める形（kill 12345・kill $!・taskkill /PID 12345・Stop-Process -Id 12345）は通す。
// package.json のスクリプトの中身と、別の呼び出しで調べた PID を数で渡す形は判定できない（限界。要件書 2026-11-08-確認中のサーバーとDBを止めるコマンド）。
// 探すプログラム（同じ入力にあれば、PID で止めるコマンドの標的は探した PID とみなす）と、PID で止めるコマンド。
const PROCESS_FINDERS = new Set(['lsof', 'fuser', 'pgrep', 'pidof', 'netstat', 'ss', 'ps', 'tasklist', 'get-nettcpconnection', 'get-process', 'gps']);
const PID_STOPPERS = new Set(['kill', 'taskkill', 'stop-process', 'spps']);
// 引数が使い方・版・一覧の表示だけ（pkill --help・killall -l・taskkill /?）。
const helpOnly = args => args.length > 0 && args.every(token => /^(?:-h|--help|-V|--version|-l|--list|\/\?|-\?)$/.test(token));
// PowerShell の Stop-Process（別名 spps・kill）の旗の名前（-Name:node は name）。旗でなければ null。
const powershellFlag = token => /^-[A-Za-z]/.test(token) ? token.slice(1).split(':')[0].toLowerCase() : null;
// プロセスを名前・オブジェクトで選ぶ旗（-Name とその略・別名 -ProcessName、-InputObject とその略）。1 文字の -n は呼び出し側で扱う。
const PS_SELECT = name => name === 'processname' || (name.length >= 2 && ('name'.startsWith(name) || 'inputobject'.startsWith(name)));
const PS_VALUED = name => name === 'id' || name === 'pid' || name === 'n' || PS_SELECT(name) || /^(?:erroraction|ea|warningaction|wa|informationaction|infa|errorvariable|ev|warningvariable|wv|informationvariable|iv|outvariable|ov|outbuffer|ob|pipelinevariable|pv)$/.test(name);
// Stop-Process の形で止めるか: 名前・オブジェクトで選ぶ、または -Id も位置引数も無い（パイプで受ける形 Get-Process node | Stop-Process）。
// kill の -n は、PowerShell で値が数でない時だけ -Name とみなす（bash の kill -n 9 1234 はシグナルの番号）。
function powershellStop(args, { kill = false, shell = 'powershell' } = {}) {
  let target = false;
  for (let index = 0; index < args.length; index += 1) {
    const name = powershellFlag(args[index]);
    if (name === null) { target = true; continue; }
    const attached = args[index].includes(':'), value = attached ? args[index].slice(args[index].indexOf(':') + 1) : args[index + 1];
    if (PS_SELECT(name) || (name === 'n' && (!kill || (shell === 'powershell' && !/^\d+$/.test(value ?? ''))))) return true;
    if (name === 'id' || name === 'pid') target = true;
    if (!attached && PS_VALUED(name)) index += 1;
  }
  return !target;
}
// bash の kill の標的（kill [-s 名前 | -n 番号 | -シグナル] [--] 標的…）。-1・0・負の数（全部・プロセスグループ）か、標的が無い（xargs で受ける形）なら止める。
function bashKillStop(args) {
  if (/^-[lL]$/.test(args[0] ?? '')) return false;
  let at = /^-[sn]$/.test(args[0] ?? '') ? 2 : /^-./.test(args[0] ?? '') && args[0] !== '--' ? 1 : 0;
  if (args[at] === '--') at += 1;
  const targets = args.slice(at);
  return !targets.length || targets.some(token => /^(?:0|-\d+)$/.test(token));
}
// パッケージの版を付けて呼んだ名前（npx kill-port@latest、bunx kill-port@1.6.1）から末尾の @版 を外す。
// スコープ付きの名前（@scope/kill-port@1）は programName が / の前を外すので、残った名前の末尾だけを見る。先頭の @ は外さない。
const withoutVersion = name => String(name ?? '').replace(/(?<=.)@[^@]*$/, '');
function processStopViolation({ program: written, args = [], shell, pipedFrom }) {
  const program = withoutVersion(written);
  // 引数の無い呼び出し（command -v pkill・which kill）は、パイプで受ける形（xargs kill・| Stop-Process）だけを止める。
  if (!args.length && !pipedFrom) return null;
  if (/^(?:pkill|killall|kill-port|fuser|taskkill|stop-process|spps|kill)$/.test(program) && helpOnly(args)) return null;
  if (/^(?:pkill|killall|kill-port)$/.test(program)) return REASON.serverStop;
  if (program === 'fuser') return args.some(token => token === '--kill' || /^-[a-z]*k[a-z]*$/.test(token)) && args.some(token => !token.startsWith('-') && !/^(?:tcp|udp|file)$/i.test(token)) ? REASON.serverStop : null;
  if (program === 'taskkill') {
    // /IM・//IM（Git Bash）・-IM を大小問わず読む。名前・条件で選ぶか、/PID が無ければ止める。
    const flags = args.map(token => /^(?:\/\/?|-)[A-Za-z]+$/.test(token) ? token.replace(/^(?:\/\/?|-)/, '').toLowerCase() : null);
    return flags.includes('im') || flags.includes('fi') || !flags.includes('pid') ? REASON.serverStop : null;
  }
  if (program === 'stop-process' || program === 'spps') return powershellStop(args) ? REASON.serverStop : null;
  if (program === 'kill') {
    if (args.some(token => { const name = powershellFlag(token); return name !== null && PS_SELECT(name); })) return REASON.serverStop;
    if (shell === 'powershell' && powershellStop(args, { kill: true, shell })) return REASON.serverStop;
    return bashKillStop(args) ? REASON.serverStop : null;
  }
  return null;
}
function databaseDropViolation({ program: written, args = [] }) {
  const program = withoutVersion(written);
  if (program === 'dropdb') return args.length && !helpOnly(args) ? REASON.databaseDrop : null;
  if (program === 'mysqladmin') return args.some(token => !token.startsWith('-') && token.toLowerCase() === 'drop') ? REASON.databaseDrop : null;
  return null;
}
// ---- ORM・フレームワークの DB の作り直し----
// DB 全体を消す・空にする・全部の移行を戻すサブコマンドを、固定の一覧で、名前・接続先を問わず止める（dropdb と同じ考え方。試験用の名前の例外は作らない）。
// 接続先は環境変数（DATABASE_URL・RAILS_ENV など）や設定ファイル（.env・database.yml）で決まり、コマンドからは試験用の DB か確かめられないため。
// 語は旗（- で始まる語。先頭の -- も）を除いて読む（npm exec prisma -- migrate reset・prisma --schema x migrate reset も届く）。
// 移行の適用（migrate deploy・db:migrate・manage.py migrate）、生成、差分の適用（prisma db push・drizzle-kit push）、使い方の表示（--help・-h・help …）は通す。
// package.json のスクリプト（npm run db:reset）とスクリプトファイルの中は判定しない（限界。要件書 2026-11-08-ORMのDB作り直しコマンド）。
const RAILS_RESET = /^db:(?:(?:drop|purge|reset|setup|schema:load|structure:load|migrate:reset)(?::[\w-]+)?|truncate_all|seed:replant)$/;
// rake の一覧・説明・dry-run（rake -T・rake -D db:drop・rake -n db:drop）は実行しない。
const RAKE_NO_RUN = /^(?:-T|-D|-W|-P|-n|--tasks|--describe|--where|--prereqs|--dry-run)$/;
const ARTISAN_RESET = new Set(['migrate:fresh', 'migrate:reset', 'migrate:refresh', 'db:wipe']);
const ormWords = args => args.filter(token => !token.startsWith('-')).map(token => token.toLowerCase());
const adjacent = (words, first, second) => words.some((word, index) => word === first && words[index + 1] === second);
// Django の管理コマンド（manage.py・django-admin・python -m django）の最初の語。flush・reset_db と、migrate <app> zero。
const djangoReset = ([sub, ...rest]) => sub === 'flush' || sub === 'reset_db' || (sub === 'migrate' && rest.includes('zero'));
// ---- 言語に依らない移行ツールの全消去----
// Flyway の clean、Liquibase の dropAll・drop-all、goose の reset・down-to 0、golang-migrate の drop・down -all、sqlx・diesel の database drop / reset、
// diesel の migration redo / revert --all、dbmate の drop、Atlas の schema clean と、Maven・Gradle で呼ぶ Flyway・Liquibase の全消去を止める。
// 移行の適用・状態の表示・1 つ戻す形（goose down・migrate down 1・diesel migration revert）は通す。値で決まる形（sqlx の --target-version 0 など）、
// タグを付けた docker の像（flyway/flyway:10）、Gradle の略記（gradle fC）は判定しない（限界。要件書 2026-11-20-移行ツールの全消去）。
// Maven の目標（flyway:clean・liquibase:dropAll と、プラグインの座標を書いた org.flywaydb:flyway-maven-plugin:10.0.0:clean、実行 ID を付けた flyway:clean@local）。
// 小文字にした語に当てる。
const MAVEN_RESET = /^(?:[\w.-]+:)?(?:flyway(?:-maven-plugin)?(?::[\w.-]+)?:clean|liquibase(?:-maven-plugin)?(?::[\w.-]+)?:drop-?all)(?:@[\w.-]+)?$/;
// Gradle のタスク（flywayClean と、プロジェクトのパスを付けた :db:flywayClean）。小文字にした語に当てる。
const gradleReset = word => word === 'flywayclean' || word.endsWith(':flywayclean');
// golang-migrate の旗のうち値を次の語に取るもの（-database "$DB" drop の $DB をコマンドと読まない）。Go の旗は最初のコマンドの前に置く。
const MIGRATE_VALUE_FLAGS = /^--?(?:source|database|path|lock-timeout|prefetch)$/;
function migrateCommand(args) {
  for (let at = 0; at < args.length; at += 1) {
    if (MIGRATE_VALUE_FLAGS.test(args[at])) { at += 1; continue; }
    if (!args[at].startsWith('-')) return { sub: args[at].toLowerCase(), rest: args.slice(at + 1) };
  }
  return null;
}
function migrationToolReset(program, args, words, has) {
  if (program === 'flyway') return words.includes('clean');
  if (program === 'liquibase') return words.includes('dropall') || words.includes('drop-all');
  if (program === 'goose') return words.includes('reset') || adjacent(words, 'down-to', '0');
  if (program === 'migrate') {
    const command = migrateCommand(args);
    return !!command && (command.sub === 'drop' || (command.sub === 'down' && command.rest.some(token => token === '-all' || token === '--all')));
  }
  if (program === 'sqlx' || program === 'diesel') {
    const at = words.indexOf('database');
    if (at >= 0 && words.slice(at + 1).some(word => word === 'drop' || word === 'reset')) return true;
    return program === 'diesel' && words.includes('migration') && (words.includes('redo') || words.includes('revert')) && (has('--all') || has('-a'));
  }
  if (program === 'dbmate') return words.includes('drop');
  if (program === 'atlas') return adjacent(words, 'schema', 'clean');
  if (program === 'mvn' || program === 'mvnw') return words.some(word => MAVEN_RESET.test(word));
  // gradle build -x flywayClean は flywayClean を除く旗なので、-x・--exclude-task の値は見ない。
  if (program === 'gradle' || program === 'gradlew') return args.some((token, at) => !token.startsWith('-') && !/^(?:-x|--exclude-task)$/.test(args[at - 1] ?? '') && gradleReset(token.toLowerCase()));
  return false;
}
function ormReset(program, args) {
  const words = ormWords(args), has = flag => args.includes(flag);
  if (program === 'prisma') return adjacent(words, 'migrate', 'reset') || (adjacent(words, 'db', 'push') && has('--force-reset'));
  if (program === 'rails' || program === 'rake') return !args.some(token => RAKE_NO_RUN.test(token)) && words.some(word => RAILS_RESET.test(word));
  if (program === 'dotnet' || program === 'dotnet-ef') {
    const tool = program === 'dotnet' ? words.findIndex(word => word === 'ef' || word === 'dotnet-ef') : -1;
    if (program === 'dotnet' && tool < 0) return false;
    const rest = words.slice(tool + 1), at = rest.indexOf('database');
    return at >= 0 && (rest[at + 1] === 'drop' || (rest[at + 1] === 'update' && rest.slice(at + 2).includes('0')));
  }
  if (program === 'manage.py' || program === 'django-admin') return djangoReset(words);
  if (/^(?:python|python3|py)$/.test(program)) {
    // python -c のコードは対象にしない（-c の後ろは引数）。python -m django …、python manage.py …（最初の旗でない語）を読む。
    const inline = args.indexOf('-c'), module = args.indexOf('-m');
    if (module >= 0 && (inline < 0 || module < inline) && String(args[module + 1] ?? '').toLowerCase() === 'django') return djangoReset(ormWords(args.slice(module + 2)));
    const at = args.findIndex(token => !token.startsWith('-'));
    return at >= 0 && (inline < 0 || at < inline) && (module < 0 || at < module) && programName(args[at]) === 'manage.py' && djangoReset(ormWords(args.slice(at + 1)));
  }
  if (/^typeorm(?:-ts-node-(?:commonjs|esm))?$/.test(program)) return words.includes('schema:drop');
  if (program === 'sequelize' || program === 'sequelize-cli') return words.includes('db:drop') || words.includes('db:migrate:undo:all');
  if (program === 'knex') return words.includes('migrate:rollback') && has('--all');
  if (program === 'alembic') return adjacent(words, 'downgrade', 'base');
  if (program === 'flask') return words.includes('db') && adjacent(words, 'downgrade', 'base');
  if (program === 'supabase') return adjacent(words, 'db', 'reset');
  if (program === 'artisan') return words.some(word => ARTISAN_RESET.has(word));
  if (program === 'php') {
    // php artisan help migrate:fresh は使い方の表示（artisan help … と同じ）。
    const at = args.findIndex(token => !token.startsWith('-'));
    const rest = at >= 0 ? ormWords(args.slice(at + 1)) : [];
    return at >= 0 && programName(args[at]) === 'artisan' && rest[0] !== 'help' && rest.some(word => ARTISAN_RESET.has(word));
  }
  // mix do ecto.drop, ecto.create・mix do ecto.drop + ecto.create の区切りも読む。
  if (program === 'mix') {
    const tasks = words.flatMap(word => word.split(',')).filter(Boolean);
    return tasks.includes('ecto.drop') || tasks.includes('ecto.reset') || (tasks.includes('ecto.rollback') && has('--all'));
  }
  return migrationToolReset(program, args, words, has);
}
function directReset({ program: written, args = [] }) {
  const program = withoutVersion(written);
  // 使い方の表示（--help・-h、help の後ろの名前）は実行しない。
  if (!args.length || args.some(token => token === '--help' || token === '-h') || ormWords(args)[0] === 'help') return false;
  return ormReset(program, args);
}
// 前置き・ランナーの引数に書いた作り直し（bundle exec rake db:drop・pnpm exec typeorm schema:drop・npx dotenv -e .env.test -- rails db:drop・
// docker exec web php artisan migrate:fresh・coverage run manage.py flush）も、引数の中の名前から後ろを 1 つのコマンドとして読んで判定する。
// 名前を RULED に足すと、包んだ形の中で先に見つかった名前が入れ子の段を 1 つ使い、ほかの規則の判定（3 段まで）が奥の名前まで届かなくなるので、
// ここでは作り直しの規則だけを当てる（ほかの規則の拾い方を変えない）。
const ORM_PROGRAMS = new Set(['prisma', 'rails', 'rake', 'typeorm', 'typeorm-ts-node-commonjs', 'typeorm-ts-node-esm', 'sequelize', 'sequelize-cli', 'knex', 'supabase',
  'dotnet', 'dotnet-ef', 'django-admin', 'manage.py', 'python', 'python3', 'py', 'php', 'artisan', 'mix', 'alembic', 'flask',
  // 言語に依らない移行ツールと、Flyway・Liquibase を呼ぶ Maven・Gradle。
  'flyway', 'liquibase', 'goose', 'migrate', 'sqlx', 'diesel', 'dbmate', 'atlas', 'mvn', 'mvnw', 'gradle', 'gradlew']);
// ormReset が真になる時に、旗を除いた語（小文字）か旗のどれかに必ずある語。どの枝も、この語が無ければ真にならない。
// ormReset に枝を足したら、その枝の語もここに足す（足さないと、前置き・ランナーで包んだ形でその枝が判定されない）。
const MIX_RESET = new Set(['ecto.drop', 'ecto.reset', 'ecto.rollback']);
// 移行ツールの枝の語: clean（Flyway・Atlas）、dropall・drop-all（Liquibase）、down（golang-migrate の down -all）、redo・revert（diesel の --all）、
// Maven の目標と Gradle のタスク（MAVEN_RESET・gradleReset）。goose の down-to 0 は 0、sqlx・diesel の database・dbmate は drop・reset で届く。
const RESET_WORDS = new Set(['reset', '--force-reset', 'drop', '0', 'flush', 'reset_db', 'zero', 'schema:drop', 'db:drop', 'db:migrate:undo:all', 'migrate:rollback', 'base', ...ARTISAN_RESET,
  'clean', 'dropall', 'drop-all', 'down', 'redo', 'revert']);
const resetWord = word => RESET_WORDS.has(word) || RAILS_RESET.test(word) || MIX_RESET.has(word) || (word.includes(',') && word.split(',').some(task => MIX_RESET.has(task)))
  || MAVEN_RESET.test(word) || gradleReset(word);
// 引数の中の名前から後ろを分解し直す回数の上限。超えたら止める側に倒す（名前を並べた長い入力で 2 乗の時間がかかり、hook の時間切れに届かないように）。
const RESET_REPARSE_LIMIT = 16;
// violationOf の最後（ほかの規則・包んだ形の判定・0.8.3 の予備の規則の後）に当てる。各コマンドのほかの規則で止まる形の理由を変えないため。
function databaseResetViolation(command) {
  if (!command.program) return null;
  if (directReset(command)) return REASON.databaseReset;
  if (NOT_WRAPPERS.has(command.program) || harnessCli(command)) return null;
  const args = command.args ?? [];
  // 最後の作り直しの語より後ろの名前は、分解し直しても作り直しにならないので見ない。分解し直すと bash の \ が外れるので、外した形でも見る。
  let last = -1;
  for (let at = args.length - 1; at >= 0 && last < 0; at -= 1) {
    const word = args[at].toLowerCase();
    if (resetWord(word) || (word.includes('\\') && resetWord(word.replace(/\\(.)/gs, '$1')))) last = at;
  }
  let parsed = 0;
  for (let at = 0; at <= last; at += 1) {
    const token = args[at];
    if (token.startsWith('-') || /\s/.test(token) || !ORM_PROGRAMS.has(withoutVersion(programName(token)))) continue;
    if (++parsed > RESET_REPARSE_LIMIT) return REASON.databaseReset;
    const [inner] = parseCommands(args.slice(at).map(requote).join(' '), { shell: 'bash', env: command.env });
    if (inner && directReset(inner)) return REASON.databaseReset;
  }
  return null;
}
// 入力全体: PID で止めるコマンドと探すプログラムが同じ入力にある（PID=$(lsof …); kill $PID、for の中の taskkill、(Get-NetTCPConnection).OwningProcess）。
// プログラムの名前（分解した結果と、前置き・ランナー・cmd の for の中のコマンド）だけを見る。文言の中の語では見ない。
function inputPrograms(commands, depth = 0) {
  return commands.flatMap(command => {
    const program = String(command.program ?? '').trim();
    if (!program) return [];
    // cmd の for /f の ('netstat -ano ^| findstr :8000') は、中身が 1 つの名前で残るので先頭の語を見る。
    const names = [programName(program.split(/\s+/)[0])];
    // git の下位コマンドの名前は PID で止めるコマンドでも探すコマンドでもないので、今までの拾い方のまま。
    if (depth < 3 && !NOT_WRAPPERS.has(program) && !harnessCli(command)) names.push(...inputPrograms(embeddedCommands(command, null, false) ?? [], depth + 1));
    return names;
  });
}
function pidLookupViolation(commands) {
  const names = inputPrograms(commands);
  return names.some(name => PID_STOPPERS.has(name)) && names.some(name => PROCESS_FINDERS.has(name)) ? REASON.serverStop : null;
}
function ruleFor(command, options) {
  const { program, args } = command;
  // package.json のスクリプト（npm run deploy など）は中身を展開して判定する。名前がハーネスのコマンドと同じ（harness:*）でも中身を見る。
  if (SCRIPT_RUNNER.test(program)) { const script = scriptViolation(command, options); if (script) return script; }
  // ハーネス自身の記録・確認のコマンド（説明の文字列は実行されない）。
  if (harnessCli(command)) return null;
  if (program === 'databricks') return databricksViolation(command, options);
  if (SQL_CLIENTS.has(program)) return sqlViolation([...args, command.heredoc ?? '', ...pipedSql(command)]);
  // パイプで渡したSQLを、コンテナ・遠隔の中のSQLのクライアントで実行する形（echo "DROP TABLE …" | docker exec -i db psql）。
  if (command.pipedFrom && args.some(token => SQL_CLIENTS.has(programName(token)))) { const piped = sqlViolation(pipedSql(command)); if (piped) return piped; }
  // SQLの文をそのまま書いた形。ファイルを空にするコマンド（truncate -s 0 app.log）はSQLとして読まない。
  if (SQL_START.test(program) && !(program === 'truncate' && args.some(token => token.startsWith('-')))) return sqlViolation([command.text + (command.heredoc ? ';\n' + command.heredoc : '')]);
  // パイプで文字列をシェルへ渡す形（echo "rm -rf src" | sh）と、awk の system("…") で実行するコマンド。
  for (const nested of [pipedScriptCommands(command), ...awkSystemCommands(command)]) { if (!nested) continue; const reason = violationOf(nested, 1, options); if (reason) return reason; }
  if (program === 'git') return gitViolation(args, command.env);
  // gh 経由の枝の強制のリセット。当たらない時は後ろの判定へ進む（gh を理由に後ろの判定を弱めない）。
  if (program === 'gh') { const reset = ghViolation(args); if (reset) return reset; }
  const recursive = recursiveDeleteViolation(command); if (recursive) return recursive;
  const cloud = cloudStorageViolation(command); if (cloud) return cloud;
  const stopping = processStopViolation(command) ?? databaseDropViolation(command); if (stopping) return stopping;
  if (/^(?:npm|pnpm|yarn|bun|make|just|task|nx|turbo|mise)$/.test(program) && PROD_SCRIPT.test(args.join(' '))) return REASON.prodScript;
  if (/^(?:pwsh|powershell|bash|sh|zsh|node|python|python3|deno)$/.test(program) && PROD_SCRIPT.test(args.filter(token => !token.startsWith('-')).join(' '))) return REASON.prodScript;
  if (/^(?:curl|invoke-restmethod|irm|invoke-webrequest|iwr|http|https|xh)$/.test(program)) return httpViolation(command);
  if (args.some(token => BYPASS_FLAG.test(token)) || flagValues(args, null, 'permission-mode').some(mode => /bypass/i.test(mode)) || flagValues(args, null, 'approval-mode').some(mode => /yolo/i.test(mode))) return REASON.bypass;
  if (/^(?:invoke-expression|iex)$/.test(program)) return REASON.bypass;
  const inline = inlineSqlViolation(command); if (inline) return inline;
  if (/^(?:pwsh|powershell)$/.test(program) && args.some(token => /^-e(?:c|n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?$/i.test(token))) return REASON.bypass;
  return null;
}

// ---- 包み方に関係なく判定する ----
// 文字列を扱うだけのプログラム（引数は文言・検索のパターン・書き込む内容で、実行されない）と、
// 自分の規則で引数を判定するプログラム（git・databricks・HTTPのクライアント）。下の2つの判定を当てない。
export const NOT_WRAPPERS = new Set(['echo', 'printf', 'write-host', 'write-output', 'write-verbose', 'write-information', 'write-warning', 'write-error', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'findstr', 'select-string', 'sls', 'cat', 'type', 'get-content', 'gc', 'less', 'more', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'jq', 'yq', 'sed', 'awk', 'set-content', 'sc',
  'add-content', 'ac', 'out-file', 'new-item', 'ni', 'tee', 'tee-object', 'git', 'gh', 'glab', 'code', 'notepad', 'vim', 'vi', 'nano', 'man', 'help', 'tldr', 'databricks',
  'curl', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr', 'http', 'https', 'xh']);
// ハーネス自身の記録・確認のコマンド（node tools/harness.mjs session checkpoint --summary "…" など）。説明の文字列は実行されないので判定しない。
// ほかのスクリプト（bash scripts/with-env.sh …、python scripts/run_sql.py "…"）へ渡す引数は、引数をそのまま実行することがあるため判定する。
const HARNESS_CLI = /(?:^|[\\/])tools[\\/](?:harness|update-harness|create-project|harness-publication|project-bootstrap|check-release)\.mjs$/i;
// npm run 経由のハーネスのコマンド（package.json の harness・session:*・knowledge:* など。中身は node tools/harness.mjs）。
const HARNESS_SCRIPT = /^(?:harness(?::[\w-]+)?|setup|agent-assets:sync|intake|loop|scaffold|evidence|session:[\w-]+|knowledge:[\w-]+)$/;
export const harnessCli = ({ program, args = [] }) => (program === 'node' && HARNESS_CLI.test(args.find(token => !token.startsWith('-')) ?? ''))
  || (/^(?:npm|pnpm|yarn)$/.test(program) && (/^(?:run|run-script)$/.test(args[0] ?? '') ? HARNESS_SCRIPT.test(args[1] ?? '') : program !== 'npm' && HARNESS_SCRIPT.test(args[0] ?? '')));
// 規則のあるプログラム。前置き・ランナー（npx dotenv --、pnpm exec、watch、flock など）の引数に出てきたら、そこから後ろを1つのコマンドとして判定する。
const RULED = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'find', 'git', 'databricks', 'npm', 'pnpm', 'yarn', 'bun', 'make', 'just', 'task', 'nx', 'turbo',
  'pwsh', 'powershell', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'cmd', 'node', 'python', 'python3', 'deno', 'claude', 'copilot', 'codex', 'gemini', 'invoke-expression', 'iex',
  'aws', 'gcloud', 'gsutil', 'mc', 's3cmd', 'rclone', 'azcopy', 'az', 'ssh', 'docker', 'podman', 'nerdctl', 'docker-compose', 'kubectl', 'oc', 'parallel', 'su', 'runuser',
  'curl', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr', 'prisma', ...SQL_CLIENTS,
  // 確認中のサーバー・DB を止めるコマンド。
  'kill', 'pkill', 'killall', 'kill-port', 'fuser', 'taskkill', 'stop-process', 'spps', 'dropdb', 'mysqladmin']);
// ---- 無人起動の deny----
// drive が無人で起こした provider の中（hook が HARNESS_DRIVE_ID を見て unattendedDeny を渡す時）だけ当てる。
// 前置きは役割の定義（harness/agents/*.md）の unattended-deny と同じ書き方（1 語ならそのプログラム、2 語以上ならサブコマンドの並び）。
// 定義を書き換えても弱まらないよう、hook は既定の一覧を必ず含めて渡す。
export const UNATTENDED_DENY_DEFAULT = Object.freeze(['git push', 'databricks', 'gh']);
const denyWords = prefix => String(prefix ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
// 前置きの先頭のプログラム名（ランナー・前置きの引数の中で探す名前に足す）。
const denyPrograms = prefixes => new Set((prefixes ?? []).map(prefix => programName(denyWords(prefix)[0] ?? '')).filter(Boolean));
export function unattendedDenyViolation(command, prefixes) {
  if (!prefixes?.length || !command?.program) return null;
  const args = command.args ?? [];
  // 保険: 分解が外した前置きの、値を取るか分からない旗の直後の語がプログラムになった時（sudo --new-flag x gh …）は、
  // その語は旗の値かもしれないので、後ろの最初の素の語（旗・代入でなく、パスの区切りの無い名前）が 1 語の名前なら止める。
  // 値を取らないと分かっている旗（sudo -E ls databricks）や、旗の無い前置き（sudo ls databricks）では当てない。
  if (command.prefixSuspect) {
    const next = args.find(token => !token.startsWith('-') && !/^[A-Za-z_]\w*=/.test(token));
    if (next && !/[\\/]/.test(next) && prefixes.some(prefix => { const words = denyWords(prefix); return words.length === 1 && programName(words[0]) === programName(next); })) return REASON.unattendedDeny;
  }
  for (const prefix of prefixes) {
    const [head, ...rest] = denyWords(prefix);
    if (!head || programName(head) !== command.program) continue;
    if (!rest.length) {
      // ほかのプログラムの引数の中で名前を見つけた形は、前置き・ランナーが実行する位置に素の名前で書いた時だけ止める
      // （npx gh …、pnpm dlx gh、python -m databricks は止め、ls databricks src・npx eslint src/databricks・pytest databricks は通す）。
      if (command.embedded && !command.embeddedRun) continue;
      return REASON.unattendedDeny;
    }
    // git は全体の旗（-C x・-c k=v・--git-dir=x・--no-pager）を読み飛ばしたサブコマンドから比べる。ほかは先頭の旗を読み飛ばす。
    let index = command.program === 'git' ? gitSubcommandIndex(args) : 0;
    if (command.program !== 'git') while (index < args.length && args[index].startsWith('-')) index += 1;
    if (rest.every((word, offset) => String(args[index + offset] ?? '').toLowerCase() === word)) return REASON.unattendedDeny;
    // git push を止める時は、送信の別の道（git subtree [-P x] push、git send-pack）も止める。
    if (command.program === 'git' && rest.length === 1 && rest[0] === 'push') {
      const sub = String(args[index] ?? '').toLowerCase();
      if (sub === 'send-pack' || (sub === 'subtree' && args.slice(index + 1).some(token => token.toLowerCase() === 'push'))) return REASON.unattendedDeny;
    }
  }
  return null;
}
// 包んだ形の中のコマンド。標準入力へ渡した文字列をシェルが実行する形（スクリプトのファイルを指定しないシェル）。
function pipedScriptCommands(command) {
  const { program, args } = command;
  if (!/^(?:sh|bash|zsh|dash|ksh|pwsh|powershell|cmd)$/.test(program ?? '') || !/^(?:echo|printf|write-output|write-host)$/.test(command.pipedFrom?.program ?? '') || args.some(token => !token.startsWith('-'))) return null;
  const script = command.pipedFrom.args.filter(token => !/^-[a-z]$/i.test(token)).join('\n');
  return parseCommands(script, { shell: /^(?:pwsh|powershell)$/.test(program) ? 'powershell' : program === 'cmd' ? 'cmd' : 'bash' });
}
// awk の system("…") で実行するコマンド。
function awkSystemCommands(command) {
  if (!/^(?:awk|gawk|mawk|nawk)$/.test(command.program ?? '')) return [];
  return [...command.args.join(' ').matchAll(/system\s*\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g)].map(match => parseCommands(match[1].replace(/\\"/g, '"'), { shell: 'bash' }));
}
// 前置き・ランナーの引数に規則のあるプログラムが出てきた形（npx dotenv -- databricks …）。前にある X=値 は環境変数として引き継ぐ。
// 本番らしい名前の環境ファイル（.env.prod）は本番のプロファイルとみなす。
// extra: 規則のあるプログラムに加えて探す名前（無人起動の deny の gh など）。見つけたコマンドには embedded の印を付ける。
// embeddedRun: 見つけた語が、前置き・ランナーが実行する位置にパスの区切りの無い素の名前で書かれているか（無人起動の deny の 1 語の名前はこの時だけ止める）。
// dashed: git の下位コマンドを直接呼ぶ名前（npx dotenv -- git-update-ref …）も拾うか。RULED には足さない（入れ子の段の上限で奥の名前に届かなくなるのを避ける）。
function embeddedIndex(command, extra, dashed) {
  const { args } = command;
  // 版を付けた名前（pnpm dlx kill-port@latest、bunx kill-port@1.6.1）は、前置き・ランナーが実行する位置にある時だけ規則のあるプログラムとみなす
  // （npm i -D kill-port@2 cross-env の kill-port@2 は入れる版の指定で、実行しない）。
  const ruled = (token, at) => {
    const name = programName(token);
    if (RULED.has(name) || Boolean(extra?.has(name)) || (dashed && dashedGit(name))) return true;
    const bare = withoutVersion(name);
    return bare !== name && RULED.has(bare) && runsAt(command.program, args, at);
  };
  return args.findIndex((token, at) => !token.startsWith('-') && !/\s/.test(token) && ruled(token, at));
}
function embeddedCommands(command, extra = null, dashed = true) {
  return embeddedAt(command, embeddedIndex(command, extra, dashed));
}
// 先に git の下位コマンドの名前を拾った時の、今までの拾い方（その名前を拾わない）の中身。同じ位置なら null。
// 先に見つけた git-commit などが後ろの名前（python -m git-commit -m gh の gh）を隠して、今までの判定を弱めないように、両方を判定する。
function embeddedWithoutDashed(command, extra = null) {
  const index = embeddedIndex(command, extra, false);
  return index !== embeddedIndex(command, extra, true) ? embeddedAt(command, index) : null;
}
function embeddedAt(command, index) {
  const { args } = command;
  if (index < 0) return null;
  const before = args.slice(0, index), assignments = before.filter(token => /^[A-Za-z_]\w*=/.test(token));
  if (before.some(token => /(?:^|[\\/])\.?env[._-]?(?:prod|production|prd|live)\b/i.test(token))) assignments.push('DATABRICKS_CONFIG_PROFILE=prod');
  const embeddedRun = !/[\\/]/.test(args[index]) && runsAt(command.program, args, index);
  // 入れ子のシェル・置換・グループの中身（ionice bash -c "gh …" の gh）は、そのシェルが実行するので、直接書いた時と同じに扱う（embedded を受け継がせない）。
  return parseCommands([...assignments, ...args.slice(index)].map(requote).join(' '), { shell: 'bash', env: command.env }).map(item => ({ ...item, embedded: !item.nested, embeddedRun }));
}
// 後ろの語をプログラムとして実行する前置き・ランナーの表（RUN_PREFIX・RUN_SUBCOMMAND）は shell-parse.mjs にあり、分解と同じものを使う。
// PowerShell の Start-Process（別名 saps・start）の値を取る引数。-FilePath（とその略）か、最初の位置引数が起こすプログラム。
// 値を取る共通パラメーター（-ErrorAction・-OutVariable など）も含める（値をプログラムと読まない）。
const START_PROCESS = /^(?:start-process|saps|start)$/;
const START_PROCESS_FILE = /^-(?:f|fi|fil|file|filep|filepa|filepat|filepath|path|pspath|lp|literalpath)$/i;
const START_PROCESS_VALUED = /^-(?:a|ar|arg|args|argu|argum|argume|argumen|argument|argumentl|argumentli|argumentlis|argumentlist|credential|cred|wo|wor|work|workingdirectory|wd|verb|v|ve|ver|wi|win|windowstyle|redirectstandard(?:error|input|output)|rse|rsi|rso|environment|env|erroraction|ea|warningaction|wa|errorvariable|ev|outvariable|ov|outbuffer|ob|informationaction|infa|informationvariable|iv|pipelinevariable|pv)$/i;
// args[index] を前置き・ランナーが実行するか。前置きが続く形（npx dotenv -- gh、cross-env A=1 npx gh）はたどる。python -m 名前、find … -exec 名前 も実行とみなす。
function runsAt(program, args, index, depth = 0) {
  if (depth > 4 || index < 0) return false;
  if (/^(?:python|python3|py)$/.test(program ?? '')) return index > 0 && args[index - 1] === '-m';
  if (program === 'find') return index > 0 && /^-(?:exec|execdir|ok|okdir)$/.test(args[index - 1]);
  // Start-Process gh -ArgumentList …、Start-Process -FilePath databricks …、saps gh、start gh。
  if (START_PROCESS.test(program ?? '')) {
    if (index > 0 && START_PROCESS_FILE.test(args[index - 1])) return true;
    let at = 0;
    // cmd の start の /d（作業場所）は値を取る（start /d gh code の gh は場所）。
    while (at < args.length && (args[at].startsWith('-') || args[at].startsWith('/') || args[at] === '')) at += START_PROCESS_FILE.test(args[at]) || START_PROCESS_VALUED.test(args[at]) || /^\/d$/i.test(args[at]) ? 2 : 1;
    return at === index;
  }
  // サブコマンドの前の旗（pnpm --filter x exec、npm -w a exec）は読み飛ばす。
  const subcommand = RUN_SUBCOMMAND[program];
  let head = 0;
  while (subcommand && head < args.length && args[head].startsWith('-') && args[head] !== '--') head += takesValue(subcommand.valued, args[head]) ? 2 : 1;
  // yarn gh、pnpm gh のように、サブコマンドの位置に書いた名前をそのまま実行するもの。
  if (subcommand?.bare && head === index) return true;
  // その位置の名前が前置き（yarn nsenter … gh、pnpm sudo … gh）なら、その前置きとしてたどる。
  if (subcommand?.bare && head < index && !subcommand.sub.test(args[head]) && !args[head].startsWith('-')) return runsAt(programName(args[head]), args.slice(head + 1), index - head - 1, depth + 1);
  const spec = subcommand && subcommand.sub.test(args[head] ?? '') ? subcommand : RUN_PREFIX[program];
  if (!spec) return false;
  let at = spec === subcommand ? head + 1 : 0, positional = false;
  for (;;) {
    while (at < args.length) {
      const token = args[at];
      if (token === '--' || spec.stop?.test(token)) { at += 1; break; }
      if (/^[A-Za-z_]\w*=/.test(token)) { at += 1; continue; }
      if (!token.startsWith('-')) break;
      // 値が任意の短い旗（nsenter -rmnt の mnt は -r の値）の後ろの文字を旗と読まない。
      at += takesValue(spec.valued, token, spec.optional) ? 2 : 1;
    }
    if (!positional && spec.positional && spec.positional.test(args[at] ?? '') && at < index) { at += 1; positional = true; }
    // 分解（shell-parse の commandOf）と同じく、名前の空な語（sudo --unknown / gh の /）は表に無い旗の値とみなして捨て、旗を読み直す。
    if (at < index && args[at] && !programName(args[at])) { at += 1; continue; }
    break;
  }
  if (at === index) return true;
  return at < index && runsAt(programName(args[at]), args.slice(at + 1), index - at - 1, depth + 1);
}
// Start-Process が起こすコマンドを `<プログラム> <語…>` の形で組み立て直す。
// 起こすプログラムは -FilePath（とその略）の値か最初の位置引数、引数は -ArgumentList（とその略、-ArgumentList:値 の形）の値か次の位置引数。
// 値は 2 段で読む。
// 1. 要素を読む段（PowerShell の規則。startProcessElements）: 分解の印（\u0001）の付いた ( … ) の囲みは、raw から要素を読む（, ; の区切り、
//    ASCII と Unicode の一重・二重の引用、一重の中の ''、二重の中の ` の逃がし）。分解が引用を外し終えた値（囲みでない値・@( … )・-ArgumentList:( … )）は
//    引用符を普通の文字として扱い、カンマ・; （push,origin・@('push';'origin') の名残）だけで要素に分ける。
// 2. 語に分ける段（Windows の引数の規則。windowsWords）: PowerShell は要素を空白でつないで渡し、起こされたプログラムは " と \" だけを引用として読む
//    （'-C "C:\My Repo" push' の "…"、--git-dir="C:\My Repo\.git" は 1 語。' と Unicode の引用符はただの文字）。
// 変数（-ArgumentList $a）や splatting（@params）のように値が実行時に決まる形は、語がそのまま残るだけで分からない（範囲外。opaque の印を付ける）。
const START_PROCESS_ARGS = /^-(?:a|ar|arg|args|argu|argum|argume|argumen|argument|argumentl|argumentli|argumentlis|argumentlist)$/i;
// -WorkingDirectory（START_PROCESS_VALUED にある略と同じもの）。
const START_PROCESS_WORKING = /^-(?:wo|wor|work|workingdirectory|wd)$/i;
// PowerShell の引用符の類（shell-parse の POWERSHELL_SINGLE_QUOTES・POWERSHELL_DOUBLE_QUOTES と同じ。類の中で互いに閉じる）。
// 文字列の includes は空の文字（末尾の次）にも当たるので、1 文字の集合で見る。
const POWERSHELL_SINGLE = new Set("'‘’‚‛"), POWERSHELL_DOUBLE = new Set('"“”„');
// 二重引用符の中（と引用符の外）の ` の逃がしで、別の文字になるもの（`t はタブ、`n は改行など）。ほかは次の 1 文字そのもの。
const POWERSHELL_ESCAPES = { 0: '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const powershellEscape = character => POWERSHELL_ESCAPES[character] ?? character;
// ( … ) の囲みの raw（\u0001 の印を外した後）から、PowerShell の要素を読む。区切りは , ; と引用符の外の空白（止める側に倒す）。
function groupElements(raw) {
  const body = raw.replace(/^\(/, '').replace(/\)$/, '');
  const elements = [];
  let element = '', started = false;
  const flush = () => { if (started) elements.push(element); element = ''; started = false; };
  for (let at = 0; at < body.length; at += 1) {
    const character = body[at];
    if (/[\s,;]/.test(character)) { flush(); continue; }
    started = true;
    if (POWERSHELL_SINGLE.has(character)) {
      // 一重の中は文字そのもの。同じ類の引用符が 2 つ続けば 1 文字の引用符（'it''s'）。
      for (at += 1; at < body.length; at += 1) {
        if (!POWERSHELL_SINGLE.has(body[at])) { element += body[at]; continue; }
        if (POWERSHELL_SINGLE.has(body[at + 1] ?? '')) { element += body[at]; at += 1; continue; }
        break;
      }
      continue;
    }
    if (POWERSHELL_DOUBLE.has(character)) {
      // 二重の中は ` の逃がし（`" `t `n …）と、同じ類の引用符が 2 つ続く形（""）を読む。
      for (at += 1; at < body.length; at += 1) {
        if (body[at] === '`' && at + 1 < body.length) { at += 1; element += powershellEscape(body[at]); continue; }
        if (!POWERSHELL_DOUBLE.has(body[at])) { element += body[at]; continue; }
        if (POWERSHELL_DOUBLE.has(body[at + 1] ?? '')) { element += body[at]; at += 1; continue; }
        break;
      }
      continue;
    }
    if (character === '`' && at + 1 < body.length) { at += 1; element += powershellEscape(body[at]); continue; }
    element += character;
  }
  flush();
  return elements;
}
// 分解が引用を外し終えた値を要素に分ける。@( の名残を外し、split なら Windows の規則の "…" の外の , ; で分ける（push,origin・'a','b' の a,b）。
// 引用した 1 つの値の中の , ;（'-C x,y push'）と見分けられないので、分けない読み方も候補にする（startProcessLaunches）。
// ( で始まる値は、引用した文字列（'(“x push origin main'）なので外さない（引用しない ( … ) は分解が \u0001 の印を付ける。
// -ArgumentList:( … ) は startProcessParts が @( に読み替える）。
function plainElements(value, split = true) {
  const text = value.startsWith('@(') ? value.slice(2).replace(/\)$/, '') : value;
  // 分けない読み方でも、値の末尾の , ; （'-c', 'a=b,c push' の -c,）は次の語へ続ける区切り（startProcessParts の take）なので外す。
  if (!split) return [text.replace(/[,;]$/, '')];
  const elements = [];
  let element = '', quoted = false, slashes = 0;
  for (const character of text) {
    if (character === '"' && slashes % 2 === 0) quoted = !quoted;
    slashes = character === '\\' ? slashes + 1 : 0;
    if (!quoted && (character === ',' || character === ';')) { elements.push(element); element = ''; continue; }
    element += character;
  }
  elements.push(element);
  return elements;
}
// Windows の引数の規則で語に分ける。" は引用の開け閉め、\ は " の前でだけ働く（2n 個の \ と " は n 個の \ と引用の開け閉め、2n+1 個は n 個の \ と文字の "）。
// 引用の中の "" は読み方が 2 つある: MSVC の C 実行時（2008 以降）は " 1 文字で引用の中に留まり、CommandLineToArgvW・古い C 実行時などは " 1 文字で引用を閉じる
// （closeDoubled。どちらで読むかは起こされたプログラムしだいなので、両方を候補にする）。区切りは空白（規則では空白とタブだけだが、改行などでも分ける。止める側）。
function windowsWords(text, closeDoubled = false) {
  const words = [];
  let word = '', quoted = false, started = false;
  for (let at = 0; at < text.length; at += 1) {
    const character = text[at];
    if (character === '\\') {
      let end = at;
      while (text[end] === '\\') end += 1;
      const count = end - at;
      started = true;
      if (text[end] !== '"') { word += '\\'.repeat(count); at = end - 1; continue; }
      word += '\\'.repeat(count >> 1);
      if (count % 2) { word += '"'; at = end; } else at = end - 1;
      continue;
    }
    if (character === '"') {
      started = true;
      if (quoted && text[at + 1] === '"') { word += '"'; at += 1; if (closeDoubled) quoted = false; continue; }
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(character)) { if (started) words.push(word); word = ''; started = false; continue; }
    word += character; started = true;
  }
  if (started) words.push(word);
  return words;
}
// 分解（shell-parse）は引用の外し方を PowerShell の決まりで読むが、` の逃がしを次の 1 文字にする（"push`t-f" は pusht-f）。
// そこで入力の区切りの文字列（command.text）を PowerShell の決まりで語に分け直し、語ごとに［分解の値, PowerShell の値］を作る。
// 末尾の語の並びが分解の引数（args）と同じ切れ目・同じ値で揃った時だけ、args と同じ位置に PowerShell の値を並べて返す
// （語ごとに位置を揃えるので、-ErrorVariable "--h`ard" の戻しが -ArgumentList の --hard に及ばない）。揃わない・戻す所が無ければ null。
// ( … ) の囲みは raw のまま（groupElements が ` を読む）、$( … ) も raw のまま、ヒアドキュメント・リダイレクトのある区切りは読まない（null）。
const powershellClosing = (text, open) => {
  let depth = 0, quote = null;
  for (let at = open; at < text.length; at += 1) {
    const character = text[at];
    if (quote) {
      if (quote === POWERSHELL_DOUBLE && character === '`') { at += 1; continue; }
      if (quote.has(character)) quote = null;
      continue;
    }
    if (POWERSHELL_SINGLE.has(character)) quote = POWERSHELL_SINGLE;
    else if (POWERSHELL_DOUBLE.has(character)) quote = POWERSHELL_DOUBLE;
    else if (character === '`') at += 1;
    else if (character === '(') depth += 1;
    else if (character === ')' && --depth === 0) return at;
  }
  return -1;
};
function powershellCookedArgs(text, args) {
  const words = [];
  let parsed = null, cooked = null, quote = null;
  const add = (value, second = value) => { parsed = (parsed ?? '') + value; cooked = (cooked ?? '') + second; };
  const flush = () => { if (parsed !== null) words.push({ parsed, cooked }); parsed = null; cooked = null; };
  for (let at = 0; at < text.length; at += 1) {
    const character = text[at];
    if (quote) {
      if (quote === POWERSHELL_DOUBLE && character === '`' && at + 1 < text.length) { add(text[at + 1], powershellEscape(text[at + 1])); at += 1; continue; }
      if (quote === POWERSHELL_DOUBLE && character === '$' && text[at + 1] === '(') {
        const end = powershellClosing(text, at + 1);
        if (end < 0) return null;
        add(text.slice(at, end + 1)); at = end; continue;
      }
      if (!quote.has(character)) { add(character); continue; }
      // 同じ類の引用符が 2 つ続く形: 分解は閉じて開き直す（値に足さない）。PowerShell は引用符 1 文字。
      if (quote.has(text[at + 1])) { add('', character); at += 1; continue; }
      quote = null; continue;
    }
    if (character === '`' && at + 1 < text.length && !/[\r\n]/.test(text[at + 1])) { add(text[at + 1], powershellEscape(text[at + 1])); at += 1; continue; }
    if (/\s/.test(character)) { flush(); continue; }
    if (/[<>{}]/.test(character) || (character === '@' && parsed === null && (POWERSHELL_SINGLE.has(text[at + 1]) || POWERSHELL_DOUBLE.has(text[at + 1])))) return null;
    if (POWERSHELL_SINGLE.has(character) || POWERSHELL_DOUBLE.has(character)) { add(''); quote = POWERSHELL_SINGLE.has(character) ? POWERSHELL_SINGLE : POWERSHELL_DOUBLE; continue; }
    // 語の頭の @( … ) は分解と同じく @ を落として \u0001 の印を付けた raw。
    if (character === '@' && parsed === null && text[at + 1] === '(') {
      const end = powershellClosing(text, at + 1);
      if (end < 0) return null;
      add(`\u0001${text.slice(at + 1, end + 1)}`);
      at = end; continue;
    }
    // 語の頭の ( … ) は分解と同じく \u0001 の印を付けた raw、$( … ) は $ の後ろに raw を続ける。
    if (character === '(' && (parsed === null || text[at - 1] === '$')) {
      const end = powershellClosing(text, at);
      if (end < 0) return null;
      add(`${parsed === null ? '\u0001' : ''}${text.slice(at, end + 1)}`);
      at = end; continue;
    }
    add(character);
  }
  flush();
  // 分解（commandOf）と同じく、末尾の閉じかっこだけの語を外し、語の末尾だけの ) を外す。
  while (words.length && /^[)}]+$/.test(words.at(-1).parsed)) words.pop();
  const trimmed = words.map(({ parsed: value, cooked: second }) => {
    if (!value.endsWith(')') || value.includes('(')) return { parsed: value, cooked: second };
    const count = value.length - value.replace(/\)+$/, '').length;
    return { parsed: value.slice(0, -count), cooked: second.slice(0, -count) };
  });
  if (trimmed.length < args.length) return null;
  const tail = trimmed.slice(trimmed.length - args.length);
  if (tail.some((word, at) => word.parsed !== args[at])) return null;
  return tail.some(word => word.cooked !== word.parsed) ? tail.map(word => word.cooked) : null;
}
// 要素の並び（1 段目）。split: 分解が外し終えた値を , ; で分けるか（plainElements）。
function startProcessElements(values, split = true) {
  return values.flatMap(value => {
    const text = String(value ?? '');
    if (text.startsWith('\u0001(')) return groupElements(text.slice(1));
    return plainElements(text.replace(/^\u0001/, ''), split);
  });
}
// 2 段目: 要素を空白でつなぎ（PowerShell が要素をつなぐのと同じ）、Windows の規則で語に分ける。
// 読み方の選び（どれも候補として startProcessLaunches が作る）: split（, ; で分ける）、closeDoubled（引用の中の "" で引用を閉じる）、
// keepEmpty（空の語 "" を残す。-C "" push の "" を捨てると -C が push を値に取る）。既定は代表の読み方（分ける・留まる・捨てる）。
function startProcessWords(values, { split = true, closeDoubled = false, keepEmpty = false } = {}) {
  const words = windowsWords(startProcessElements(values, split).join(' '), closeDoubled);
  return keepEmpty ? words : words.filter(Boolean);
}
// 引数の並びを空白でつなぎ、空白・, ; で語に割る簡単な読み方。ほかの読み方より緩まないよう、候補の 1 つとして残す（startProcessLaunches）。
function startProcessWordsBefore(values) {
  const text = values.map(value => {
    const raw = String(value ?? '').replace(/^\u0001/, '');
    return /^@?\(/.test(raw) ? raw.replace(/^@?\(/, '').replace(/\)$/, '') : raw;
  }).join(' ');
  const words = [];
  let word = '', quote = null, started = false;
  const flush = () => { if (started) words.push(word); word = ''; started = false; };
  for (const character of text) {
    if (quote) { if (character === quote) quote = null; else word += character; continue; }
    if (/[\s,;]/.test(character)) { flush(); continue; }
    if (character === '"' || character === '`' || (character === "'" && !started)) { quote = character; started = true; continue; }
    word += character; started = true;
  }
  flush();
  return words.filter(Boolean);
}
// 値が実行時に決まる要素（変数 $a・式 $(…)・文字列の中の展開 "$x"・スプラット @params）。分解が引用を外した後の値で見るので、
// 一重引用符の '$a'（文字そのもの）も含む（止める側に倒す）。@( … ) の囲みはスプラットではない。
// ( … ) の囲み（分解が \u0001 の印を付けて引用ごと残す）は、引用した要素と区切り（, ;）と空白だけなら値の並び。
// それ以外の語（コマンド (Get-Args)・(gc args.txt)、連結の +、数や素の語）があれば式として組み立てられないとみなす。
function groupExpression(raw) {
  const body = raw.replace(/^\(/, '').replace(/\)$/, '');
  for (let at = 0; at < body.length;) {
    const character = body[at];
    if (/[\s,;]/.test(character)) { at += 1; continue; }
    if (character !== "'" && character !== '"') return true;
    // 一重引用符の中の '' と、二重引用符の中の `" は引用の続き。閉じなければ式とみなす。
    let end = at + 1;
    for (; end < body.length; end += 1) {
      if (character === '"' && body[end] === '`') { end += 1; continue; }
      if (body[end] === character) { if (body[end + 1] === character) { end += 1; continue; } break; }
    }
    if (end >= body.length) return true;
    at = end + 1;
  }
  return false;
}
const START_PROCESS_OPAQUE = value => {
  const text = String(value ?? ''), raw = text.replace(/^\u0001/, '');
  return raw.includes('$') || /^@[A-Za-z_?]/.test(raw) || (text.startsWith('\u0001(') && groupExpression(raw));
};
// Start-Process の値を取らない旗（switch。共通パラメーターの -Verbose・-Debug・-WhatIf・-Confirm も）と、その別名。
const START_PROCESS_SWITCHES = ['wait', 'nonewwindow', 'passthru', 'usenewenvironment', 'loaduserprofile', 'verbose', 'debug', 'whatif', 'confirm'];
const START_PROCESS_SWITCH_ALIASES = new Set(['nnw', 'lup', 'vb', 'db', 'wi', 'cf']);
// 省略形の当て先を決めるための、値を取るパラメーターの名前（PowerShell は名前の頭の省略が 1 つに決まる時だけ受け付ける）。
const START_PROCESS_NAMES = [...START_PROCESS_SWITCHES, 'filepath', 'argumentlist', 'credential', 'workingdirectory', 'redirectstandarderror', 'redirectstandardinput',
  'redirectstandardoutput', 'verb', 'windowstyle', 'environment', 'erroraction', 'warningaction', 'informationaction', 'progressaction', 'errorvariable',
  'warningvariable', 'informationvariable', 'outvariable', 'outbuffer', 'pipelinevariable'];
// -Wait・-NoNew・-Pass・-nnw のように、Start-Process の switch を指す旗か（名前の頭の省略は 1 つに決まる時だけ。-c・-p・-w のように決まらない語は旗としない）。
function startProcessSwitch(flag) {
  const name = /^-([A-Za-z]+)$/.exec(flag)?.[1].toLowerCase();
  if (!name) return false;
  if (START_PROCESS_SWITCH_ALIASES.has(name)) return true;
  const hits = START_PROCESS_NAMES.filter(each => each.startsWith(name));
  const hit = hits.includes(name) ? name : hits.length === 1 ? hits[0] : null;
  return START_PROCESS_SWITCHES.includes(hit);
}
// Start-Process（別名 saps・start）の起動を組み立てる。
// argv: 起こすプログラムと引数の語の並び（[プログラム, 語…]）。workingDirectory: -WorkingDirectory（とその略）の値か null。
// opaque: プログラム名か引数の要素が実行時に決まり、組み立てた argv が実際の起動と同じとは限らない（-ArgumentList $a・@params・$(…)・Start-Process $exe）。
// 語の読み方は startProcessWords（引用・旗の読み飛ばしを含む）。起こすプログラムが無ければ null。
// title: cmd の start の最初の位置引数（引用付きの語）を窓の題名として飛ばす（start "My Title" gh …）。
// startProcessParts は起こすプログラム（file）・引数の値の並び（values）・-WorkingDirectory・opaque を返し、語の読み方は呼ぶ側が選ぶ。
// positionalDash: 表に無い - の語（旗の表・switch に当たらない語）を位置引数として読む。PowerShell では引用した '-c x.y=1 push' や
// '-C','.','push' は旗にならず -ArgumentList に渡るが、分解は引用の有無を出さないので見分けられない。読み飛ばす読み方と両方を候補にする（startProcessLaunches）。
function startProcessParts(args, { title = false, positionalDash = false } = {}) {
  let file = null, list = null, titled = !title, workingDirectory = null, opaque = false;
  const positional = [];
  // 値が , か ; で終われば、次の語も同じ値の続き（-ArgumentList push, origin や @('push', 'origin')・@('push'; 'origin') は語が分かれる）。
  const take = (first, at) => {
    const taken = [first];
    let next = at;
    while (next < args.length && /[,;]$/.test(taken.at(-1) ?? '')) taken.push(args[next++]);
    return [taken, next];
  };
  for (let at = 0; at < args.length;) {
    const token = args[at];
    // cmd の start の /d（作業場所）は値を取る。ほかの / の旗（/b・/wait・/min）は値を取らない。
    if (/^\/d$/i.test(token)) { at += 2; continue; }
    if (/^\/[A-Za-z?]+$/.test(token)) { at += 1; continue; }
    if (!titled && !token.startsWith('-')) { titled = true; at += 1; continue; }
    if (token === '') { at += 1; continue; }
    const colon = /^(-[A-Za-z]+):([\s\S]*)$/.exec(token);
    const flag = colon ? colon[1] : token;
    const valued = START_PROCESS_FILE.test(flag) || START_PROCESS_VALUED.test(flag);
    if (/^-[A-Za-z]/.test(flag) && (valued || !positionalDash || startProcessSwitch(flag))) {
      if (!valued) { at += 1; continue; }
      const [taken, next] = colon ? take(colon[2], at + 1) : take(args[at + 1] ?? '', at + 2);
      if (START_PROCESS_FILE.test(flag)) { file = taken.join(' '); if (taken.some(START_PROCESS_OPAQUE)) opaque = true; }
      // -ArgumentList:( … ) は分解が引用を外した値の並び（@( … ) と同じ）。引用した値の ( と見分けるため @( に読み替える。
      else if (START_PROCESS_ARGS.test(flag)) list = [...(list ?? []), ...(colon && taken[0].startsWith('(') ? [`@${taken[0]}`, ...taken.slice(1)] : taken)];
      else if (START_PROCESS_WORKING.test(flag)) workingDirectory = taken.join(' ');
      at = next;
      continue;
    }
    const [taken, next] = take(token, at + 1);
    positional.push(taken);
    at = next;
  }
  // PowerShell は名前で渡していない引数に位置の順で当てる（-FilePath を名前で渡せば、最初の位置引数が -ArgumentList）。
  // cmd の start（start gh pr list）も同じ形になるよう、残りの位置引数もすべて引数とみなす。
  if (file === null) { const first = positional.shift(); file = first?.join(' ') ?? null; if (first?.some(START_PROCESS_OPAQUE)) opaque = true; }
  if (!file) return null;
  const values = [...(list ?? []), ...positional.flat()];
  if (values.some(START_PROCESS_OPAQUE)) opaque = true;
  return { file: file.replace(/^["']|["']$/g, ''), values, workingDirectory, opaque };
}
// 代表の読み方で組み立てる（{ argv, workingDirectory, opaque }）。
function startProcessLaunchOf(args, options = {}) {
  const parts = startProcessParts(args, options);
  return parts && { argv: [parts.file, ...startProcessWords(parts.values)], workingDirectory: parts.workingDirectory, opaque: parts.opaque };
}
// 既存の呼び方（起こすプログラムと語の並びだけ。代表の読み方）。組み立ては startProcessLaunchOf。
export function startProcessTarget(args, options = {}) {
  return startProcessLaunchOf(args, options)?.argv ?? null;
}
// cmd の start（と、cmd の start を呼ぶ Git Bash の start）は、最初の引用付きの語を窓の題名とする（start "My Title" gh pr list・start "" gh）。
// PowerShell の start は Start-Process の別名なので、題名は無い（start "t" gh は t を起こす）。
const START_TITLE = /^\s*\S+(?:\s+\/(?:d\s+(?:"[^"]*"|\S+)|\S+))*\s+"/i;
// 分解したコマンド（parseCommands の 1 つ）が Start-Process なら、その起動の読み方の候補を全部組み立てる（[{ argv, workingDirectory, opaque }…]）。違えば []。
// 実際の起動がどう読むかは、PowerShell の版・起こされたプログラムの引数の読み方・分解で失った情報（引用の中の , ;、` の逃がし）で変わるので、
// 1 つに決め打ちせず、どれか 1 つでも規則に当たれば止める。最初が代表の読み方（startProcessLaunch・startProcessTarget が返すもの）。
// 候補: ` の逃がしを戻した引数（powershellCookedArgs）と分解のままの引数のそれぞれで、split × closeDoubled × keepEmpty の読み方、
// 加えて引数をつないで割る簡単な読み方（startProcessWordsBefore）。同じ語の並びは 1 つにまとめる。
// 旗の読み方: PowerShell の Start-Process は、表に無い - の語を読み飛ばす読み方（代表）と、位置引数として読む読み方（positionalDash）の両方。
// cmd の start（と Git Bash の start）は今までどおり読み飛ばす読み方だけ（プログラムより後ろの -t を読み飛ばす止めすぎの直しは、通す側への変更なので別に扱う）。
function startProcessLaunches(command) {
  if (!START_PROCESS.test(command?.program ?? '')) return [];
  const cmdStart = command.program === 'start' && command.shell !== 'powershell';
  // cmd /c の中身は分解が語を空白でつなぎ直すので引用が残らず、題名か起こすプログラムかを見分けられない（cmd /c start "t" gh … は範囲外。
  // 両方の読み方を当てると cmd /c start code databricks まで止まるため当てない）。
  const title = cmdStart && START_TITLE.test(command.text ?? '');
  const readings = cmdStart ? [{ title }] : [{ title }, { title, positionalDash: true }];
  const args = command.args ?? [];
  const cooked = command.shell === 'powershell' ? powershellCookedArgs(command.text ?? '', args) : null;
  const launches = [], seen = new Set();
  const add = (parts, words) => {
    const argv = [parts.file, ...words], key = JSON.stringify(argv);
    if (!seen.has(key)) { seen.add(key); launches.push({ argv, workingDirectory: parts.workingDirectory, opaque: parts.opaque }); }
  };
  for (const reading of readings) {
    for (const each of cooked ? [cooked, args] : [args]) {
      const parts = startProcessParts(each, reading);
      if (!parts) continue;
      for (const split of [true, false]) for (const closeDoubled of [false, true]) for (const keepEmpty of [false, true]) add(parts, startProcessWords(parts.values, { split, closeDoubled, keepEmpty }));
    }
    const before = startProcessParts(args, reading);
    if (before) add(before, startProcessWordsBefore(before.values));
  }
  return launches;
}
// 代表の読み方の起動（{ argv, workingDirectory, opaque }）。Start-Process でなければ null。
export function startProcessLaunch(command) {
  return startProcessLaunches(command)[0] ?? null;
}
// 組み立てた起動を、通常のコマンドと同じ形（program・args・env・text など）に分解し直す。環境変数の代入は元のコマンドから引き継ぐ。
// 語は bash の文字列に戻してから分解するので、bash の読み方で意味の変わる語も引用する:
// \ を含む語（C:\tools\databricks.exe・.\databricks.exe の \ が消えないように）、語の頭の # ~（注釈・家の展開）、* ? [ ] !（展開）。
// 引用の形は shell-parse の requote と同じ（" \ $ ` を逃がした二重引用符）。requote 自体は変えない。
const LAUNCH_SPECIAL = /[\\*?[\]!]|^[#~]/;
// 空の語（keepEmpty の読み方の ""）は "" として残す（そのままつなぐと語が消え、-C "" push の push が -C の値になる）。
const launchWord = word => word === '' ? '""' : requote(word) !== word || !LAUNCH_SPECIAL.test(word) ? requote(word) : `"${word.replace(/["\\$`]/g, '\\$&')}"`;
const launchCommands = (launch, command) => parseCommands(launch.argv.map(launchWord).join(' '), { shell: 'bash', env: command.env });
// Start-Process が起こすコマンドを組み立て直して、通常のコマンドと同じ規則に当てる。
// drive の中だけでなく会話でも当てる（止める側に広げるだけで、drive の結果は \ を含むパスで起こす形が止まる側に変わるほかは変えない）。
// 読み方の候補のどれか 1 つでも規則に当たれば止める（代表の読み方から順に見るので、代表で当たれば理由は代表のもの）。
function startProcessViolation(command, depth, options) {
  if (depth >= 3) return null;
  for (const launch of startProcessLaunches(command)) {
    const reason = violationOf(launchCommands(launch, command), depth + 1, options);
    if (reason) return reason;
  }
  return null;
}
function embeddedViolation(command, depth, options) {
  if (depth >= 3 || !command.program || NOT_WRAPPERS.has(command.program) || harnessCli(command)) return null;
  const extra = options.unattendedDeny?.length ? denyPrograms(options.unattendedDeny) : null;
  const embedded = embeddedCommands(command, extra);
  const reason = embedded ? violationOf(embedded, depth + 1, options) : null;
  if (reason) return reason;
  const plain = embeddedWithoutDashed(command, extra);
  return plain ? violationOf(plain, depth + 1, options) : null;
}
// 予備の規則の bundle deploy の例外に足す、プロファイルの明示（決め事の有無にかかわらず当てる）。
// bundle deploy の前の最後の databricks の段（同じ深さの引用符の中で、区切り（&& || ; | 改行）・-- の前まで）の --profile・-p の値と、
// 同じ段でその前に置いた DATABRICKS_CONFIG_PROFILE=値、同じ入力の前の代入（export など。command.env）を数える。
// 1つ以上あり、すべてが明示と数えられる値（literalProfile）で本番らしくない時だけ明示とみなす。
// 値を読めない書き方（引用符の対が合わない --profile=\" など）は空の値と数える（止める側に倒す）。
// 段の切り方: 包んだ形の引用符（bash -c "…"・node -e "…('…')"）を深さとして数え、databricks のある深さより外へ出たら段の終わりとする
// （包んだ文字列の外の --profile は数えない）。それより内側の引用符の中の ; や |（--var "note=a;b"）では切らない。
const LEGACY_VALUE = String.raw`(?:\\"([^"\\]*)\\"|"([^"\\]*)"|'([^']*)'|([^\s"'\\]+)|())`;
const legacyValue = match => match[1] ?? match[2] ?? match[3] ?? match[4] ?? '';
// 文字ごとの引用符の深さ（その文字の前の深さ）。" と ' は対で、" の中の \" と、' の中の \" は 1 段内側の引用符として数える（外側の \" は文字）。
function quoteDepths(text) {
  const stack = [], depths = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index], top = stack.at(-1);
    depths[index] = stack.length;
    if (character === '\\' && text[index + 1] === '"') {
      if (top === '\\"') stack.pop(); else if (top) stack.push('\\"');
      depths[index + 1] = stack.length; index += 1; continue;
    }
    if (character === '\\' && top !== "'") { depths[index + 1] = stack.length; index += 1; continue; }
    if (character === top) stack.pop();
    else if (character === '"' || character === "'") stack.push(character);
  }
  depths[text.length] = stack.length;
  return depths;
}
const separatorAt = (text, index) => /^(?:&&|\|\||[;|\n])/.test(text.slice(index, index + 2));
function legacyDeployProfileExplicit(text, command) {
  const deploy = /\bbundle\s+deploy\b/i.exec(text);
  if (!deploy) return false;
  const start = [...text.slice(0, deploy.index).matchAll(/\bdatabricks\b/gi)].at(-1)?.index ?? deploy.index;
  const depths = quoteDepths(text), level = depths[start];
  let end = start;
  while (end < text.length && depths[end] >= level && !(depths[end] === level && (separatorAt(text, end) || /^\s--(?:\s|$)/.test(text.slice(end, end + 4))))) end += 1;
  let begin = start;
  while (begin > 0 && depths[begin - 1] >= level && !(depths[begin - 1] === level && /[;&|\n]/.test(text[begin - 1]))) begin -= 1;
  const head = text.slice(begin, start), tail = text.slice(start, end);
  const values = [...tail.matchAll(new RegExp(String.raw`(?:^|\s)(?:(?:--profile|-p)(?:=|\s+|$)|-p(?=[^\s=-]))` + LEGACY_VALUE, 'gi'))].map(legacyValue);
  values.push(...[...head.matchAll(new RegExp(String.raw`(?:^|[\s"'])DATABRICKS_CONFIG_PROFILE=` + LEGACY_VALUE, 'g'))].map(legacyValue));
  if (command?.env?.DATABRICKS_CONFIG_PROFILE !== undefined) values.push(command.env.DATABRICKS_CONFIG_PROFILE);
  return values.length > 0 && values.every(value => literalProfile(value) && !prodLike(value));
}
// 0.8.3 の予備の規則の git の判定。結果は元の正規表現
//   /\bgit\b[^\n]*\b(?:push\b[^\n]*(?:--force(?:-with-lease)?|-f)(?:\s|$)|reset\s+--hard|clean\s+-[^\n]*f)/i
// と同じ（tests/command-policy.test.mjs で元の式の写しと比べる）。元の式は [^\n]* が 2 段に重なり、同じ語を並べた長い入力で
// 入力の長さの 3 乗の時間になったので、行ごとに 1 回の走査にした。
// - 語の後ろの [^\n]* は git と同じ行の中しか進まないので、行ごとに最初の \bgit\b だけを見ればよい（後ろの git から届く所は最初の git からも届く）。
// - push: 旗は push の後ろの行の残りにあればよいので、行の最初の push だけを見る（$ は入力の末尾だが、行の末尾の後ろは \n で \s に当たるので同じ）。
// - reset・clean: 元の式と同じ付着の正規表現を全体の文字列に当てる（\s+ は改行をまたぐ）。clean の後の - の後ろの f は、- のある行の中だけを見る。
const LEGACY_GIT_WORD = /\bgit\b/i, LEGACY_GIT_SUB = /\b(?:push\b|reset(?:\s|$)|clean(?:\s|$))/gi, LEGACY_GIT_FORCE = /(?:--force(?:-with-lease)?|-f)(?:\s|$)/i;
const LEGACY_GIT_RESET = /reset\s+--hard/iy, LEGACY_GIT_CLEAN = /clean\s+-/iy;
export function legacyGit(text) {
  for (let start = 0; start <= text.length;) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end), git = LEGACY_GIT_WORD.exec(line);
    if (git) {
      // 行の中の最後の f（clean -… の - が同じ行にある時、その後ろに f があるか）。
      const lastF = Math.max(line.lastIndexOf('f'), line.lastIndexOf('F'));
      let pushSeen = false, match;
      LEGACY_GIT_SUB.lastIndex = git.index + 3;
      while ((match = LEGACY_GIT_SUB.exec(line))) {
        const at = match.index, head = match[0][0].toLowerCase();
        if (head === 'p') {
          if (!pushSeen) { pushSeen = true; if (LEGACY_GIT_FORCE.test(line.slice(at + 4))) return true; }
        } else if (head === 'r') {
          LEGACY_GIT_RESET.lastIndex = start + at;
          if (LEGACY_GIT_RESET.test(text)) return true;
        } else {
          LEGACY_GIT_CLEAN.lastIndex = start + at;
          if (!LEGACY_GIT_CLEAN.test(text)) continue;
          const dash = LEGACY_GIT_CLEAN.lastIndex - 1;
          if (dash < end) { if (lastF > dash - start) return true; continue; }
          let dashEnd = text.indexOf('\n', dash);
          if (dashEnd < 0) dashEnd = text.length;
          if (/f/i.test(text.slice(dash + 1, dashEnd))) return true;
        }
      }
    }
    start = end + 1;
  }
  return false;
}
// 0.8.3の規則（文字列の一致）。上の規則で判定できない包み方でも、0.8.3が止めていたものは止める最低限の予備として当てる。
// dev環境だけのAppsの配備（利用者の判断、2026-09-28）は、Appsの規則で判定する。
// 各項目の 1 つ目は test(text, command, depth, asWritten) を持つ物（正規表現か、git の判定のように同じ形の物）。
// フォルダーごとの削除の予備は 2 つの式を使い分ける。
// - LEGACY_RECURSIVE: 0.8.3 の式のまま。旗の字（-…r…f・-r など）を行のどこにあっても拾う。包んだ形（sh -c・ssh・python -c・echo … | sh・ヒアドキュメントなど）は、
//   中の文字がどう解釈されるかを読み切れないので、この式で止める。
// - LEGACY_RECURSIVE_DIRECT: 旗が語の頭にある時だけ拾う（直前が文字・数字・_ でない）。order-form.md・design-brief.md のような、名前の途中のハイフンを旗と読まない。
//   使うのは次の全部が成り立つ時だけ（1 つでも外れたら上の式）。
//   (0) 関門（command-gate.mjs）が入力の全体に何も言わず（呼ぶ側が gateSilent で渡す）、入力の全体が、読み違えようのない字だけで書いてある
//       （inputReadsAsWritten）。分解が引用・コメント・ヒアドキュメントの終わりを取り違えると、文字列の中の行が、直接書いた区切りに見える。
//       関門が承認を求める入力では元の式を使うので、deny だった形が承認に下がる事は無い。
//   (1) 道具の入力にそのまま書いた区切り（depth 0 で nested でない。包みの中・かっこや波括弧の中・置換の中・ヒアドキュメントの中から取り出した文字列ではない。
//       ヒアドキュメントの中身は、受け取る側（tr・printf・sed など）が字を空白に変えてからシェルへ渡せる）。
//   (2) 区切りの文字列が削除のコマンドの名前で始まる（sudo・env などの前置きが無い）。
//   (3) シェルが語を作り替える字（$ ` % ^ { } ( ) ! < | ; & @ と改行）と、旗になりうるワイルドカード（* ? [ が、語の頭・引用符の直後・- で始まる語の中にある。
//       同じフォルダーに -rf という名前のファイルがあると、その名前に置き換わる）が 1 つも無い。
//   この形では、シェルは書かれた語をそのまま渡すので、名前の途中のハイフンの後ろが旗になる事は無い（語を分けた判定 recursiveDeleteViolation が先に引数を見ている）。
export const LEGACY_RECURSIVE = /(?:\brm\s+[^\n]*(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive)|\bRemove-Item\b[^\n]*-(?:Recurse|r)\b|\b(?:rmdir|rd)\s+[^\n]*\/s\b)/i;
export const LEGACY_RECURSIVE_DIRECT = /(?:\brm\s+[^\n]*(?<![\p{L}\p{N}_])(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive)|\bRemove-Item\b[^\n]*(?<![\p{L}\p{N}_])-(?:Recurse|r)\b|\b(?:rmdir|rd)\s+[^\n]*\/s\b)/iu;
const DELETE_PROGRAM = /^(?:rm|rmdir|rd|del|erase|remove-item|ri)$/;
const DELETE_AT_HEAD = /^\s*(?:rm|rmdir|rd|del|erase|remove-item|ri)(?=\s)/i;
const WORD_REWRITING = /[$`%^{}()!<|;&@\n\r]|(?:^|\s)[*?[]|["'][*?[]|(?:^|\s)["']*-\S*[*?[]/;
// 入力の全体が、そのシェルの読み方と分解の読み方で、同じ区切りと語に分かれる書き方だけか。読み違えうる書き方を並べて除くのでなく、読める物だけを並べる
// （並べ漏れが、止める側に倒れる）。
// - 引用の外: 文字・数字・_ - . / \ : , + = ~ * ? と、区切りの ; & | >、空白・タブ・改行（cmd では ; は区切りでないので、無い。PowerShell は行末の , で次の行へ続けるので、, の後ろの改行も無い）。\ は、後ろが文字・数字・_ . - の時だけ（パスの区切り）。
//   展開・置換・逃がし・コメント・ヒアドキュメント・かっこの字（$ ` % ^ ! # < ( ) { } [ ] @）、ほかの空白（U+0085・NBSP など）、ほかの記号は無い。
// - 引用: 1 行の中で閉じ、中に、引用符（くせ字も）・展開と逃がしの字・制御の字が無い。cmd は ' を引用と読まないので、'…' の中には区切りの字も無い。
const CLOSED_QUOTE = /"(?:[^"`$%!\\\p{C}\p{Zl}\p{Zp}\u2018-\u201F]|\\(?![\\"'\s]))*"|'(?:[^'"`$%!^&|<>;\\\p{C}\p{Zl}\p{Zp}\u2018-\u201F]|\\(?![\\"'\s]))*'/gu;
const QUOTED = '\uE000';
const NOT_AS_WRITTEN = /[^\p{L}\p{N}_\-./\\:,+=~*?;&|> \t\r\n\uE000]|\\(?![\p{L}\p{N}_.-])|\r(?!\n)/u;
export const inputReadsAsWritten = (text, shell) => {
  if (text.includes(QUOTED)) return false;
  const bare = text.replace(CLOSED_QUOTE, QUOTED);
  if (shell === 'powershell' && /,[ \t]*[\r\n]/.test(bare)) return false;
  return !NOT_AS_WRITTEN.test(bare) && !(shell !== 'bash' && shell !== 'powershell' && bare.includes(';'));
};
export const plainDirectDelete = (text, command, depth, asWritten) => asWritten === true && depth === 0 && command?.nested === false && DELETE_PROGRAM.test(command?.program ?? '') && DELETE_AT_HEAD.test(text) && !WORD_REWRITING.test(text);
// PowerShell の rm は Remove-Item の別名で、-Force は再帰の旗ではない（Remove-Item x -Force・del x -Force は下の式に当たらない）。
// 上の 3 つの条件が成り立つ PowerShell の rm に限り、空白で区切られた、ちょうど -Force の語（大文字・小文字は問わない）を旗の字として数えない。
// 略した形（-For・-Forc）・値つき（-Force:…）・引用つき（"-Force"）・別の語（-Forcer）・bash・cmd・包みの中は、今までどおり下の式に当てる。
// 数えないのは、-Force のほかの旗が、再帰でないと分かっている物（下の一覧の、略さず値を付けない形）だけの時に限る。-Force が偶然に止めていた、
// 語に分けた判定が読めない再帰の旗（長いダッシュの –Recurse など）を通さないため。旗でない語は、ハイフンの仲間で始まらない名前か、全体を囲んだ引用。
const POWERSHELL_FORCE_DELETE = /^\s*rm(?:[\s,]+(?:-(?:Force|Path|LiteralPath|ErrorAction|Verbose|WhatIf)(?=[\s,]|$)|"(?![-\u2010-\u2015\u2212\uFF0D])[^"]*"(?=[\s,]|$)|'(?![-\u2010-\u2015\u2212\uFF0D])[^']*'(?=[\s,]|$)|[^\s,"'\u2018-\u201F\-\u2010-\u2015\u2212\uFF0D][^\s,"'\u2018-\u201F]*))+\s*$/i;
const POWERSHELL_FORCE_WORD = /(?<=\s)-Force(?=\s|$)/gi;
export const withoutPowerShellForce = (text, command) => command?.shell === 'powershell' && command.program === 'rm' && POWERSHELL_FORCE_DELETE.test(text) ? text.replace(POWERSHELL_FORCE_WORD, '') : text;
const legacyRecursive = (text, command, depth, asWritten) => plainDirectDelete(text, command, depth, asWritten) ? LEGACY_RECURSIVE_DIRECT.test(withoutPowerShellForce(text, command)) : LEGACY_RECURSIVE.test(text);
const LEGACY_083 = [
  [/\bdatabricks\b[^\n]*\bbundle\s+(?:destroy|unbind)\b/i, REASON.bundleDestroy],
  [/\bdatabricks\b[^\n]*\bbundle\s+deploy\b/i, REASON.bundleDeploy, (text, command) => /(?:^|\s)(?:-t|--target)(?:=|\s+)["']?dev["']?(?:\s|$)/i.test(text) && !/(?:--profile|-p)(?:=|\s+)["']?(?:prod|production)\b/i.test(text) && legacyDeployProfileExplicit(text, command)],
  [/\b(?:npm|pnpm|yarn|make|just|pwsh|powershell|bash|sh|node|python)\b[^\n]*(?:deploy[: _./-]?(?:prod|production)|release[: _./-]?prod|prod[-_.](?:deploy|release))\b/i, REASON.prodScript],
  [{ test: legacyGit }, REASON.git],
  [{ test: legacyRecursive }, REASON.recursive],
  [/\b(?:DROP\s+(?:TABLE|VIEW|CATALOG|SCHEMA|DATABASE)|GRANT\s+ALL|ALTER\s+(?:TABLE|SCHEMA|CATALOG|DATABASE)\b[^;\n]*\bOWNER)\b/i, REASON.sql],
  // ファイルを空にするコマンド（truncate -s 0 app.log）はSQLとして読まない。
  [TRUNCATE_STATEMENT, REASON.sql, (text, command) => command.program === 'truncate' && command.args.some(token => token.startsWith('-'))],
  [/(?:--dangerously-skip-permissions|--allow-all(?:\s|$)|--no-sandbox|\bInvoke-Expression\b|\bIEX\b|\b(?:bash|powershell|pwsh)\b[^\n]*-(?:EncodedCommand|enc)\b)/i, REASON.bypass],
];
function legacyViolation(command, options = {}, depth = null) {
  if (!command.program || NOT_WRAPPERS.has(command.program) || harnessCli(command)) return null;
  const text = command.text ?? '';
  for (const [pattern, reason, except] of LEGACY_083) {
    // 決め事がある案件で直接書いた bundle deploy は、名前ではなく役割で判定済み（上の規則）。包んだ形には予備の規則を当てる。
    if (reason === REASON.bundleDeploy && command.program === 'databricks' && options.platform && options.platform.status !== 'absent') continue;
    if (pattern.test(text, command, depth, options.asWritten) && !(except && except(text, command))) return reason;
  }
  return null;
}
function violationOf(commands, depth, options = {}) {
  // スクリプトを展開する時だけ、先行する cd を反映した場所の候補（配列）を各コマンドに添える。
  // options.outer: 外側の場所の候補（入れ子のシェル・スクリプトの中の行き先の分からない cd が戻りうる場所）。
  // options.root: 案件の根。入れ子のシェルの中の行き先の分からない cd は、外側の場所の祖先（根まで）へも移りうるとする。
  const place = options.readScripts ? locator(options.cwd, options.isDirectory, options.hostPlatform, options.outer ?? [], { wider: () => widerPlaces(options.outer ?? [], options.root) }) : null;
  for (const command of commands) {
    const base = place ? place.baseOf(command) : null;
    const local = place ? { ...options, cwd: base, outer: outerPlaces(base, place.historyOf(command), options.outer ?? []) } : options;
    if (place) place.move(command);
    // ORM・フレームワークの DB の作り直しは、ほかの規則でも止まる形の理由を変えないよう最後に当てる。
    const rules = item => ruleFor(item, local) ?? unattendedDenyViolation(item, local.unattendedDeny) ?? startProcessViolation(item, depth, local) ?? embeddedViolation(item, depth, local) ?? legacyViolation(item, local, depth) ?? databaseResetViolation(item);
    // git の下位コマンドを直接呼ぶ形（git-filter-branch・git-update-ref・git-push など）は git <サブコマンド> と同じ規則に当てる。
    // 読み替えた形で止まらなければ、元の形にも今までの規則（0.8.3 の予備の規則・包んだ形の判定など）を当てる（今までの判定を弱めない）。
    const git = asGit(command);
    const reason = rules(git) ?? (git !== command ? rules(command) : null);
    if (reason) return reason;
  }
  const lookup = pidLookupViolation(commands); if (lookup) return lookup;
  return commands.some(readsSql) ? sqlViolation(commands.map(command => command.heredoc ?? '').filter(Boolean)) : null;
}

// hookが止めるべきなら理由（日本語）、そうでなければnull。
// shell: 'bash' | 'powershell' | 'cmd'（行の継続の書き方に使う）。sql: true なら入力全体をSQLとして判定する（SQLを実行するツール）。
// platform: tools/lib/platform.mjs の loadPlatformRules の結果に targetDecision と reasons を添えたもの（hookが渡す）。無ければ決め事なしとして判定する。
// cwd と readScripts（package.json の読み手。上の「package.json のスクリプト」）を渡すと、npm run などのスクリプトの中身も判定する。無ければ展開しない。
// isDirectory（フォルダーがあるかの確かめ手）を渡すと、行き先を確かめられない cd の後は、cd が失敗した場合（元の場所）も判定する。
// unattendedDeny: 無人起動の deny の前置きの配列（drive の子の中で hook が渡す）。区切り・入れ子のシェル・置換・前置き・ランナー・スクリプトの中でも止める。
// hostPlatform: OS の種類（既定は process.platform）。win32 の bash の cd・--prefix の /c/… を C:/… と読む（試験で差し替える。上の platform とは別）。
// root: 案件の根（hook が渡す）。スクリプト・入れ子のシェルの中の行き先の分からない cd・場所の旗は、呼び出す場所から根までの祖先でも判定する。無ければ今までどおり。
// gateSilent: 関門が入力の全体に何も言わない（承認も拒否も求めない）と分かっている時だけ true（hook が渡す）。名前の途中のハイフンを旗と読まない式は、この時だけ使う。無ければ使わない。
// readPnpmWorkspace・listDirectories: workspace の宣言の読み手（上の「package.json のスクリプト」）。無ければ、それが要る workspace の旗は止める。
// PowerShell は、行末の , の次の行（空の行と # だけの行を飛ばす）を同じ命令の続きと読む（rm a.md, の次の行の docs -Recurse は rm の旗）。
// 分解は改行で区切るので、続けて書いた形にして返す。無ければ null。最後の改行までに限るのは、, と # が続く長い入力で何度も走査しないため。
function powershellContinued(text) {
  const lines = text.replace(/\r\n?/g, '\n'), end = lines.lastIndexOf('\n') + 1;
  const joined = lines.slice(0, end).replace(/,(?:[^\S\n]*(?:#[^\n]*)?\n)+[^\S\n]*/g, ', ') + lines.slice(end);
  return joined === lines ? null : joined;
}
export function commandViolation(text, options = {}) {
  const continued = !options.sql && options.shell === 'powershell' ? powershellContinued(String(text ?? '')) : null;
  return (continued === null ? null : violationOfText(continued, options)) ?? violationOfText(text, options);
}
function violationOfText(text, { root = null, shell = 'bash', sql = false, platform = null, cwd = null, readScripts = null, isDirectory = null, unattendedDeny = null, hostPlatform = process.platform, readPnpmWorkspace = null, listDirectories = null, gateSilent = false } = {}) {
  if (sql) return sqlViolation([String(text ?? '')]);
  const commands = parseCommands(String(text ?? ''), { shell });
  // scriptCache: この呼び出しの中だけで共有する展開の記憶（コマンドごとに cwd を差し替えた options の写しでも同じものを使う）。
  const reason = violationOf(commands, 0, { asWritten: gateSilent === true && inputReadsAsWritten(String(text ?? ''), shell), root, platform, cwd, readScripts, isDirectory, hostPlatform, readPnpmWorkspace, listDirectories, unattendedDeny: Array.isArray(unattendedDeny) && unattendedDeny.length ? unattendedDeny : null, scriptCache: scriptCache() });
  if (reason) return reason;
  // PowerShell の入力に直接書いた .NET の削除（かっこの外の .Delete(…) は分解の語に残らないので、入力の全体で見る）。
  if (shell === 'powershell' && dotnetRecursiveDelete(text)) return REASON.recursive;
  // 同じ入力の中でファイルや標準入力へ書いたSQLを実行する形（cat > x.sql <<EOF … EOF の後の psql -f x.sql、prisma db execute --stdin <<< "…"）。
  return commands.some(readsSql) && SQL_TEXT.test(String(text)) ? REASON.sql : null;
}

// 配備・実行のコマンド（databricks bundle deploy / sync / run、apps deploy）を、包み方に関係なく探す。決め事がある案件で hook が使う。
// direct: 直接1行で書かれ、配備先が1つのもの（配備前の確認の記録と突き合わせ、許可の記録を書く）。
// wrapped: 包んだ形（bash -c、pwsh -Command、npx dotenv --、( … )、$( … )、echo … | sh、awk の system）や配備先が1つでない形があるか。
// 文言を扱うだけのプログラム（grep・git commit・echo）とハーネス自身のコマンドの引数は見ない。
// cwd と readScripts を渡すと、package.json のスクリプトに包んだ配備・実行（npm run deploy:dev）も wrapped とみなす。isDirectory は commandViolation と同じ。
// bundleOf（platform.mjs の bundleLocator(root)）を渡すと、直接の配備に、配備を起こす場所（先行する cd を反映した場所の候補）から決めた Bundle の場所を付ける
// （根なら何も足さない、入れ子なら bundle: 'apps/x'、決められなければ unresolvedBundle: true。行き先の分からない cd・popd の後、
// 作業フォルダーを変える前置きの旗（env -C・sudo -D など）、Bundle の根の差し替え（DATABRICKS_BUNDLE_ROOT・BUNDLE_ROOT）があれば決められないものとする）。
// 作業フォルダー・根を変える前置きの旗（前置きの名前ごと）。分解（shell-parse の RUN_PREFIX）はこれらを値つきの旗として捨てるため、区切りの元の文字列から読む。
// short: 短い旗の文字（まとめ書き env -iC dir・値の付け書き env -Capps/x も含める）。long: 長い旗の名前（--chd のような前方一致の省略も当てる。
// 省略が別の旗と重なる時も止める側に倒す）。exact: 省略を受け付けない道具の長い旗。property: 値に WorkingDirectory= を取る旗（systemd-run -p）。
// chroot は場所の根を変えるので旗に関係なく当てる。
const CHDIR_PREFIX = {
  env: { short: 'C', long: ['chdir'] }, sudo: { short: 'DR', long: ['chdir', 'chroot'] },
  nsenter: { short: 'wr', long: ['wd', 'root'] }, unshare: { short: 'wR', long: ['wd', 'root'] },
  'systemd-run': { short: 'd', long: ['working-directory', 'same-dir'], property: { short: 'p', long: 'property' } }, wsl: { exact: ['cd'] }, chroot: { always: true },
  npm: { short: 'w', long: ['workspace', 'workspaces', 'prefix'] }, npx: { short: 'w', long: ['workspace', 'workspaces', 'prefix'] },
  pnpm: { short: 'CF', long: ['dir', 'filter'] }, yarn: { long: ['cwd'] }, bun: { long: ['cwd'] }, bunx: { long: ['cwd'] },
  poetry: { short: 'CP', long: ['directory', 'project'] }, uv: { long: ['directory', 'project'] }, uvx: { long: ['directory', 'project'] },
};
// 1つの旗（と次の語）が、その前置きの作業フォルダー・根を変える旗か。
function chdirFlag(rule, flag, next) {
  const long = flag.match(/^--([^=]+)(?:=(.*))?$/s);
  if (long) {
    const name = long[1].toLowerCase();
    if (rule.exact?.includes(name)) return true;
    if (rule.long?.some(item => item.startsWith(name))) return true;
    if (rule.property && rule.property.long.startsWith(name)) return /^WorkingDirectory=/i.test(long[2] ?? next ?? '');
    return false;
  }
  const short = flag.match(/^-([^-].*)$/s);
  if (!short) return false;
  const letters = short[1];
  if (rule.short && [...rule.short].some(letter => letters.includes(letter))) return true;
  if (rule.property) {
    const at = letters.indexOf(rule.property.short);
    if (at >= 0) return /^WorkingDirectory=/i.test(at === letters.length - 1 ? next ?? '' : letters.slice(at + 1));
  }
  return false;
}
// 配備のコマンドの前置きに、作業フォルダー・根を変える旗があるか。語は空白で分けて引用符を外し、大まかに読む（止める側に倒す）。
// 前置きの終わりは、名前が databricks の最後の語（sudo -u databricks -D apps/x databricks … の旗の値の databricks で切らない）。
// 見つからなければ区切りの全部の語を読む。前置きの名前が出た後の旗は、それまでに出たどの前置きの旗の表でも当てる（env -u sudo -C … も拾う）。
function changesDirectoryByPrefix(command) {
  // 引用符を外した語（パスの \ を残す）と、bash の \ も外した語の両方で名前を読む（d\atabricks・e\nv も同じ名前）。
  const tokens = String(command.text ?? '').split(/\s+/).filter(Boolean).map(token => token.replace(/["'`]/g, ''));
  const names = token => [programName(token), programName(token.replace(/\\/g, ''))];
  const at = tokens.findLastIndex(token => names(token).includes('databricks'));
  const prefix = at >= 0 ? tokens.slice(0, at) : tokens;
  const rules = [];
  for (let index = 0; index < prefix.length; index += 1) {
    const token = prefix[index].replace(/\\/g, ''), name = names(prefix[index]).find(item => Object.hasOwn(CHDIR_PREFIX, item));
    if (name) { if (CHDIR_PREFIX[name].always) return true; rules.push(CHDIR_PREFIX[name]); continue; }
    if (rules.length && token.startsWith('-') && rules.some(rule => chdirFlag(rule, token, prefix[index + 1]?.replace(/\\/g, '')))) return true;
  }
  return false;
}
const BUNDLE_ROOT_ENV = /^(?:DATABRICKS_BUNDLE_ROOT|BUNDLE_ROOT)$/i;
// 入力のどこかに DATABRICKS_BUNDLE_ROOT・BUNDLE_ROOT の語（大文字・小文字を区別しない。語の境界で）があるか。
// 代入の書き方（X=値; export X、set -a、${env:X}=、[Environment]::SetEnvironmentVariable、New-Item Env:X など）に関係なく、止める側に倒す。
const BUNDLE_ROOT_WORD = /(?<![A-Za-z0-9_])(?:DATABRICKS_)?BUNDLE_ROOT(?![A-Za-z0-9_])/i;
const replacesBundleRoot = (command, text) => Object.keys(command.env ?? {}).some(name => BUNDLE_ROOT_ENV.test(name)) || BUNDLE_ROOT_WORD.test(String(text ?? ''));
// root（案件の根）は commandViolation と同じ（行き先の分からない cd の後は根までの祖先でも判定する）。
export function deploymentIntents(text, { root = null, shell = 'bash', cwd = null, readScripts = null, isDirectory = null, hostPlatform = process.platform, bundleOf = null, readPnpmWorkspace = null, listDirectories = null } = {}) {
  const direct = []; let wrapped = false;
  const scriptOptions = { root, readScripts, isDirectory, hostPlatform, readPnpmWorkspace, listDirectories, scriptCache: scriptCache() };
  const markScriptDeploy = command => {
    if (command.program !== 'databricks') return null;
    const [group, action] = databricksContext(command).path;
    if (deployActionOf(group, action)) wrapped = true;
    return null;
  };
  // outer: 外側の場所の候補（commandViolation の violationOf と同じ）。
  const visit = (commands, depth, base = cwd, outer = []) => {
    const place = readScripts || bundleOf ? locator(base, isDirectory, hostPlatform, outer, { wider: () => widerPlaces(outer, root) }) : null;
    for (const command of commands) {
      const { program } = command;
      if (place && place.move(command)) continue;
      const here = place ? place.baseOf(command) : null;
      const inner = place ? outerPlaces(here, place.historyOf(command), outer) : [];
      // 展開の上限・workspace の行き先で中身を確かめ切れない時は、包んだ配備があるものとして扱う（止める側に倒す）。
      if (readScripts && place && SCRIPT_RUNNER.test(program ?? '') && UNCHECKED_SCRIPTS.has(walkScript(command, here, scriptOptions, 1, new Set(), markScriptDeploy, inner))) wrapped = true;
      if (!program || harnessCli(command)) continue;
      if (program === 'databricks') {
        const context = databricksContext(command), [group, action] = context.path;
        const deployAction = deployActionOf(group, action);
        if (!deployAction) continue;
        // 環境変数で渡した変数（BUNDLE_VAR_名前=値）は --var 名前=値 と同じ意味なので、platform check --var と同じ形にそろえる（指紋を合わせる）。
        if (depth === 0 && command.scope === '0' && context.targets.length === 1) {
          const item = { action: deployAction, target: context.targets[0], profile: context.profiles[0] ?? null, vars: context.vars.map(item => String(item).replace(/^BUNDLE_VAR_/i, '')) };
          if (bundleOf) Object.assign(item, place.uncertain(command) || changesDirectoryByPrefix(command) || replacesBundleRoot(command, text) ? { unresolvedBundle: true } : bundleOf(here));
          direct.push(item);
        }
        else wrapped = true;
        continue;
      }
      if (depth >= 3) continue;
      const nested = [pipedScriptCommands(command), ...awkSystemCommands(command)];
      // git の下位コマンドの名前は配備ではないので、今までの拾い方のまま（後ろの databricks を隠さない）。
      if (!NOT_WRAPPERS.has(program)) nested.push(embeddedCommands(command, null, false));
      // Start-Process が起こすコマンドは包んだ形（深さ 1 以上なので wrapped になる）。databricks を起こすのに引数が組み立てられなければ、それも包んだ形。
      // 読み方の候補を全部たどる（どれかが配備なら包んだ形）。
      for (const launch of startProcessLaunches(command)) {
        if (launch.opaque && programName(launch.argv[0]) === 'databricks') wrapped = true;
        nested.push(launchCommands(launch, command));
      }
      for (const group of nested) if (group) visit(group, depth + 1, here, inner);
    }
  };
  visit(parseCommands(String(text ?? ''), { shell }), 0);
  return { direct, wrapped };
}
export const deploymentContexts = (text, options) => deploymentIntents(text, options).direct;
// ハーネスのコマンドによる基盤の決め事の作成・変更（node tools/harness.mjs platform init|update|import、npm run harness -- platform …、包んだ形も）。
// 自律ループでは止める（利用者の判断の記録を伴うハーネス保守として、ループの外で行う）。
export function platformRuleChange(text, { shell = 'bash' } = {}) {
  return parseCommands(String(text ?? ''), { shell }).some(command => {
    if (!harnessCli(command)) return false;
    const index = command.args.findIndex(token => token.toLowerCase() === 'platform');
    return index >= 0 && /^(?:init|update|import)$/i.test(command.args[index + 1] ?? '');
  });
}
// 決め事を読むかどうかの手がかり（コマンドの文字列に databricks があるか）。判定そのものは解析結果で行う。
export const DATABRICKS_WORD = /\bdatabricks\b/i;
// 分解したコマンド（包んだ形・echo … | sh・awk の system の中も）に databricks のプログラムがあるか（決め事を読むかどうかの手がかり）。
// 生の文字列の DATABRICKS_WORD は、bash の d\atabricks・d''atabricks・d"a"tabricks を見落とし、決め事を読まずに配備前の確認を飛ばしていた。
export function commandsMentionDatabricks(text, { shell = 'bash' } = {}) {
  const visit = (commands, depth) => commands.some(command => {
    if (command.program === 'databricks') return true;
    if (!command.program || depth >= 3) return false;
    const nested = [pipedScriptCommands(command), ...awkSystemCommands(command)];
    if (!NOT_WRAPPERS.has(command.program)) nested.push(embeddedCommands(command, null, false));
    return nested.some(inner => inner && visit(inner, depth + 1));
  });
  return visit(parseCommands(String(text ?? ''), { shell }), 0);
}
// TRUNCATE の部分は TRUNCATE_STATEMENT と同じ形（外側の \b の後ろに置くと、表名が2文字以上の TRUNCATE TABLE orders に当たらなかった）。
const SQL_TEXT = new RegExp(String.raw`\b(?:DROP\s+(?:TABLE|VIEW|CATALOG|SCHEMA|DATABASE|VOLUME)|GRANT\s+ALL|ALTER\s+(?:TABLE|SCHEMA|CATALOG|DATABASE)\b[^;\n]*\bOWNER)\b|` + TRUNCATE_STATEMENT.source, 'i');
function readsSql(command) {
  if (command.program === 'prisma') return command.args.includes('execute');
  return SQL_CLIENTS.has(command.program) && (command.args.some(token => /^(?:-f|--file|-i|--input|--stdin|-init)$/i.test(token) || /^--file=/i.test(token)) || /(?:^|\s)<{1,3}(?!<)/.test(command.text ?? ''));
}
