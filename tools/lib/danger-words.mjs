// hook の関門のモジュール（部分 1。語）。
// コマンドの文字列を 1 回走査して「危険な語の集合」をつくり、危険な語の組の表 DANGER_TABLE に当てる。読み分けはしない。
// - 正規化は語の集合をつくる時だけに使う（コマンドは書き換えない）。NFKC、ゼロ幅・不可視の文字を消す、Unicode のダッシュを - にする、小文字にする。
// - 語は、引用符と逃がし文字を消した形・区切り記号で割った形・printf などが解く \n・\t・\r を区切りにした形の和。パスの前と拡張子を外した形も足す。
// - どれも入れ子の繰り返しの無い正規表現と 1 回の分割でつくる（0.8.3 の予備の規則が長い入力で 3 乗の時間になった教訓）。
// hook にはまだ組み込まない。純粋な関数だけを置く。
import { descriptorAfter, powershellFileAssigned, programName } from './shell-parse.mjs';

// ---- 正規化 ----
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2064\uFEFF]/g;
const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
// NFKC・不可視の文字・Unicode のダッシュ・小文字（設計の正規化の 1）。
export function normalizeText(text) {
  return String(text ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(DASHES, '-').toLowerCase();
}
// 語の区切り。PowerShell のくせ字の引用符（‘’‚‛“”„）も区切りにする（引用の境目を信じない）。
const SEPARATORS = /[\s;&|(){}<>,="'`^\\$@!\[\]\u2018\u2019\u201A\u201B\u201C\u201D\u201E]+/;
// 引用符と逃がし文字（bash の \、PowerShell の `、cmd の ^）。消した形で g''it・pu\sh・g`it・g^it を git・push にする。
const ERASE = /["'`^\\]/g;
// printf・echo -e・PowerShell の二重引用が解く \n・\t・\r（`n・`t・`r）は区切りとして扱う（設計の正規化の 2）。
const ESCAPED_BREAK = /[\\`][ntr]/g;
// 段の区切り（語の順番を見る組のため）と、段の中の語の区切り（\ はパスの区切りとして語に残す）。
const SEGMENT_SEPARATORS = /&&|\|\||[;&|\n(){}]/;
const WORD_SEPARATORS = /[\s=,$@!\[\]<>\u2018\u2019\u201A\u201B\u201C\u201D\u201E]+/;

// PowerShell のくせ字の引用符（‘’‚‛“”„）。
const CURLY_QUOTES = new RegExp(`[${[0x2018, 0x2019, 0x201A, 0x201B, 0x201C, 0x201D, 0x201E].map(code => String.fromCharCode(code)).join('')}]`, 'g');
// bash の $'…' と printf が解く \xHH（$'\x68arness'）。解いた形も語の集合に足す。
const HEX_ESCAPE = new RegExp(`${String.fromCharCode(92, 92)}x([0-9a-f]{2})`, 'g');
const addWords = (set, text) => {
  for (const token of text.split(SEPARATORS)) {
    if (!token) continue;
    set.add(token);
    // PowerShell の -名前:値（-Pa:harness・-LiteralPath:x）の値。
    const valued = /^-[a-z]+:(.+)$/.exec(token);
    if (valued) set.add(valued[1]);
    // パスの前と拡張子（.exe・.cmd・.bat・.ps1・.sh）を外した形（設計の正規化の 3）。
    const bare = programName(token);
    if (bare && bare !== token) set.add(bare);
  }
};
// 語の集合。text は正規化の前の文字列。
export function wordsOf(text) {
  return collectWords(normalizeText(text));
}
function collectWords(normalized) {
  const words = new Set();
  addWords(words, normalized);
  addWords(words, normalized.replace(ERASE, ''));
  addWords(words, normalized.replace(ESCAPED_BREAK, ' ').replace(ERASE, ''));
  if (normalized.includes('\\x')) addWords(words, normalized.replace(HEX_ESCAPE, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(ERASE, ''));
  return words;
}
// 段ごとの語の並び（引用符を消し、\n などを区切りにした形）。語の順番を見る組（ランナーの下位コマンド・kill の標的・cd の行き先・git config）に使う。
function segmentsOf(normalized) {
  const canonical = normalized.replace(ESCAPED_BREAK, ' ').replace(/["'`^]/g, '');
  const segments = [];
  for (const part of canonical.split(SEGMENT_SEPARATORS)) {
    const words = part.split(WORD_SEPARATORS).filter(Boolean);
    if (words.length) segments.push(words);
  }
  return segments;
}
// 文の語の並び。git の下位コマンドとその旗を組にする範囲（git commit -m x && tail -n 20 の -n を commit と組にしない）。
// 引用の外で、括弧の外の ; && || | & 改行で区切る（括弧・$( ) の中では区切らない。PowerShell の @('push'<改行>'-f') は 1 つの文）。
// 逃がし文字の後ろの 1 文字は区切りにしない。cmd の引用は行末で閉じる。閉じない引用があれば全体を 1 つの文にする（区切りを信じない）。
// PowerShell はくせ字の引用符も ‘’‚‛ を '、“”„ を " と同じ類として開閉する（shell-parse.mjs の quoteOf と同じ。
// git branch ‘;’ -D main の ; で文を分けない）。PowerShell の --%（stop-parsing）の後ろは改行か | まで生の文字列なので、; でも & でも文を分けない
// （command-gate.mjs の字句の走査と同じ読み方。git --% branch x; -D main）。
const STATEMENT_WORD_SEPARATORS = /[\s=,$@!\[\]<>(){}‘’‚‛“”„]+/;
const PS_SINGLE_QUOTES = new Set(["'", '‘', '’', '‚', '‛']);
const PS_DOUBLE_QUOTES = new Set(['"', '“', '”', '„']);
const statementQuoteOf = (ch, shell) => {
  if (shell === 'powershell') return PS_SINGLE_QUOTES.has(ch) ? "'" : PS_DOUBLE_QUOTES.has(ch) ? '"' : null;
  return ch === '"' || (ch === "'" && shell !== 'cmd') ? ch : null;
};
function statementsOf(normalized, shell) {
  const parts = [];
  const escape = shell === 'powershell' ? '`' : shell === 'cmd' ? '^' : '\\';
  let quote = null, depth = 0, from = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    const ch = normalized[index];
    if (quote) {
      if (statementQuoteOf(ch, shell) === quote || (shell === 'cmd' && ch === '\n')) quote = null;
      else if (quote === '"' && ch === escape) index += 1;
      continue;
    }
    if (ch === escape) { index += 1; continue; }
    if (statementQuoteOf(ch, shell)) { quote = statementQuoteOf(ch, shell); continue; }
    if (shell === 'powershell' && normalized.startsWith('--%', index) && (index === 0 || /[\s;&|(){}]/.test(normalized[index - 1]))) {
      while (index + 1 < normalized.length && normalized[index + 1] !== '\n' && normalized[index + 1] !== '|') index += 1;
      continue;
    }
    if (ch === '(' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === '}') { if (depth > 0) depth -= 1; continue; }
    if (depth > 0) continue;
    const separator = ch === '\n' || ch === '|' || (ch === ';' && shell !== 'cmd') || (ch === '&' && normalized[index - 1] !== '>' && normalized[index + 1] !== '>');
    if (separator) { parts.push(normalized.slice(from, index)); from = index + 1; }
  }
  if (quote && shell !== 'cmd') return [wordsOfStatement(normalized)].filter(words => words.length);
  parts.push(normalized.slice(from));
  return parts.map(wordsOfStatement).filter(words => words.length);
}
function wordsOfStatement(text) {
  return text.replace(ESCAPED_BREAK, ' ').replace(/["'`^\\]/g, '').split(STATEMENT_WORD_SEPARATORS).filter(Boolean);
}
// データの範囲（[start, end) の並び）を空白にした文字列。範囲の外の文字の位置は変えない。
function masked(text, exclude) {
  const source = String(text ?? '');
  if (!exclude?.length) return source;
  const ranges = [...exclude].filter(range => Array.isArray(range) && range[1] > range[0]).sort((a, b) => a[0] - b[0]);
  let out = '', at = 0;
  for (const [start, end] of ranges) {
    const from = Math.max(start, at);
    if (from >= end) continue;
    out += source.slice(at, from) + ' '.repeat(Math.min(end, source.length) - from);
    at = Math.min(end, source.length);
  }
  return out + source.slice(at);
}

// ---- 語の名前の一覧 ----
const set = list => new Set(list);
const HTTP_CLIENTS = set(['curl', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr', 'http', 'https', 'xh', 'wget']);
// スクリプトのランナー（設計の表の package.json のスクリプトの行）。
export const SCRIPT_RUNNERS = set(['npm', 'pnpm', 'yarn', 'bun', 'make', 'just', 'task', 'nx', 'turbo', 'mise', 'lerna', 'rush', 'rushx']);
// 普通の語でもあるランナーの名前（task・make など）は、段の先頭か 2 語目（前置きの後ろ）にある時だけランナーとみなす
// （node tools/harness.mjs task create の task をランナーと読まない）。
const COMMON_WORD_RUNNERS = set(['make', 'just', 'task', 'mise', 'rush']);
const PACKAGE_RUNNERS = set(['npm', 'pnpm', 'yarn', 'bun']);
// npm でスクリプトを走らせる下位コマンドと別名（command-policy.mjs の scriptInvocation と INSTALL_TEST にそろえる）と、パッケージを実行する下位コマンド。
export const NPM_SCRIPT_SUBCOMMANDS = set(['run', 'run-script', 'rum', 'urn', 'start', 'test', 'tst', 't', 'stop', 'restart', 'it', 'install-test', 'cit', 'install-ci-test', 'clean-install-test', 'sit']);
export const RUNNER_EXEC_SUBCOMMANDS = set(['exec', 'x', 'dlx']);
// pnpm・yarn・bun の組込みのコマンド（これら以外の名前は scripts にあれば実行する）。command-policy.mjs の YARN_BUILTIN・PNPM_BUILTIN・BUN_BUILTIN と同じ一覧
// （command-policy の振る舞いを変えないよう export を足さず、ここに同じ一覧を持つ。そろっていることは tests/danger-words.test.mjs で確かめる）。
export const YARN_BUILTIN = set(['add', 'audit', 'autoclean', 'bin', 'cache', 'check', 'config', 'constraints', 'create', 'dedupe', 'dlx', 'exec', 'explain', 'generate-lock-entry', 'global', 'help', 'import', 'info', 'init',
  'install', 'licenses', 'link', 'list', 'login', 'logout', 'node', 'npm', 'outdated', 'owner', 'pack', 'patch', 'patch-commit', 'plugin', 'policies', 'publish', 'rebuild', 'remove', 'search', 'set', 'stage',
  'tag', 'team', 'unlink', 'unplug', 'up', 'upgrade', 'upgrade-interactive', 'version', 'versions', 'why', 'workspace', 'workspaces']);
export const PNPM_BUILTIN = set(['add', 'install', 'i', 'update', 'up', 'upgrade', 'remove', 'rm', 'uninstall', 'un', 'link', 'ln', 'unlink', 'import', 'rebuild', 'rb', 'prune',
  'fetch', 'dedupe', 'patch', 'patch-commit', 'patch-remove', 'audit', 'list', 'ls', 'll', 'la', 'outdated', 'why', 'licenses', 'exec', 'dlx', 'create', 'init', 'publish', 'pack', 'deploy', 'env',
  'setup', 'store', 'config', 'c', 'get', 'set', 'server', 'root', 'bin', 'doctor', 'recursive', 'm', 'multi', 'help', 'completion', 'approve-builds', 'ignored-builds', 'self-update', 'cat-file',
  'cat-index', 'find-hash', 'login', 'logout', 'whoami', 'view', 'info', 'search']);
export const BUN_BUILTIN = set(['install', 'i', 'add', 'a', 'remove', 'rm', 'update', 'outdated', 'link', 'unlink', 'pm', 'build', 'init', 'create', 'c', 'x', 'upgrade', 'test', 'repl', 'exec',
  'publish', 'patch', 'patch-commit', 'audit', 'info', 'why', 'help', 'completions', 'discord']);
const BUILTIN = { yarn: YARN_BUILTIN, pnpm: PNPM_BUILTIN, bun: BUN_BUILTIN };
// ランナーの全体の旗のうち値を取るもの（下位コマンドを探す時に読み飛ばす）。
const RUNNER_VALUED = set(['--prefix', '-c', '--dir', '--cwd', '-w', '--workspace', '--filter', '-f', '--filter-prod', '--loglevel', '--userconfig', '--registry', '--cache', '--reporter']);
// 本番向けの配備スクリプト（command-policy.mjs の PROD_SCRIPT と同じ形）。
const PROD_SCRIPT = /(?:deploy|release)(?:[:_./-]|\s+)(?:prod|production)\b|\bprod(?:uction)?[-_.:](?:deploy|release)\b/;
const SCRIPT_INTERPRETERS = set(['node', 'python', 'python3', 'py', 'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'deno']);

const DELETE_PROGRAMS = set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'unlink', 'shred', 'rimraf']);
// 書き込みの語（設計の管理ファイルの行と、edit-records.mjs の WRITE_VERB）。sed・perl は -i の時だけ、git は checkout・restore・rm・mv・clean の時だけ。
// 実行するファイルとみなす語（拡張子かパス）。
export const SCRIPT_FILE = /\.(?:js|mjs|cjs|ts|mts|py)$|[\\/]/i;
export const WRITE_PROGRAMS = set(['cp', 'copy', 'copy-item', 'cpi', 'tee', 'tee-object', 'out-file', 'set-content', 'sc', 'add-content', 'ac', 'new-item', 'ni', 'clear-content', 'clc',
  'mv', 'move', 'move-item', 'mi', 'rm', 'del', 'erase', 'rd', 'rmdir', 'remove-item', 'ri', 'unlink', 'rename', 'ren', 'rename-item', 'rni', 'truncate', 'touch', 'ln', 'install',
  'rsync', 'xcopy', 'robocopy', 'mklink', 'tar', 'unzip', 'expand-archive', 'compress-archive', 'curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'dd', 'rimraf', 'shred']);
const REMOVE_OR_MOVE = set(['rm', 'rd', 'rmdir', 'del', 'erase', 'remove-item', 'ri', 'mv', 'move', 'move-item', 'mi', 'rimraf', 'ren', 'rename', 'rename-item', 'rni', 'unlink']);
const COPY_OR_MOVE = set(['cp', 'copy', 'copy-item', 'cpi', 'mv', 'move', 'move-item', 'mi', 'rsync', 'robocopy', 'xcopy']);
const SCRIPT_HOSTS = set(['node', 'python', 'python3', 'py', 'deno', 'bun', 'ruby', 'php', 'perl', 'git']);
// スクリプトの中の書き込み（edit-records.mjs の SCRIPT_WRITE と、設計の表の語）。値の長さを区切って、長い入力でも 1 回の走査にする。
const SCRIPT_WRITE = /writefile|appendfile|createwritestream|rmsync|rmdirsync|unlinksync|renamesync|copyfilesync|cpsync|writetextfile|writeall(?:text|bytes|lines)|appendall(?:text|lines)|\[(?:system\.)?io\.(?:file|directory)\]::|shutil\.(?:copy|move|rmtree)|os\.(?:remove|unlink|rename|replace|rmdir)|write_(?:text|bytes)|opensync\([^)]{0,200}['"][wax]|open\([^)]{0,200}['"][wax]/;
// 守る場所の形（後ろに区切りの付いたフォルダー）と管理ファイルの名前（設計の表と edit-records.mjs の PROTECTED・SENSITIVE_ANYWHERE・CONTROL_NAME）。
// work/ と docs/product/ の下の守る場所は、後ろの区切りが無くても（New-Item -Path work\tasks）場所の形とみなす。前の区切りに < > を含む（2>work/tasks/x）。
const PROTECTED_PLACE = /(?:^|[\s"'`=:(,<>$\\/])(?:(?:\.claude|\.github|\.harness|\.git|\.vscode|\.copilot|harness|tools)[\\/]|(?:work[\\/](?:tasks|project-state|approvals|verdict|drive|hook-events|reviews)|docs[\\/]product[\\/](?:requirements|tests))(?:[\\/]|$|[\s"'`;&|),:]))/;
const PROTECTED_NAME = /(?:agent-hook|edit-records|command-policy|platform|language-guard)\.mjs|(?:product|harness|platform)\.config\.json|(?:^|[^\w.-])(?:agents|claude|claude\.local)\.md|\.databrickscfg|\.claude\.json|settings(?:\.local)?\.json|\.code-workspace|work[\\/]hook-events|\.receipt\.json|\.copilot(?:$|[\s"'`])/;
// スクリプトの中の削除・移動（素のフォルダー名と並べば管理ファイルの組。shutil.rmtree('.claude')）。
const SCRIPT_REMOVE = /rmtree|rmsync|rmdirsync|unlinksync|renamesync|os\.(?:remove|rmdir|unlink|rename|replace)|shutil\.move|\[(?:system\.)?io\.directory\]::(?:delete|move)|deno\.remove/;
const BARE_DIRECTORY =/^(?:tools|harness|\.claude|\.github|\.harness|\.git|\.vscode|work)(?:[\\/]|$)/;
const CD_WORDS = set(['cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl', 'push-location', 'pop-location']);
const CD_ATTACHED = /^(?:cd|chdir)[.\\/,=:]/;

const SQL_CLIENTS = set(['psql', 'spark-sql', 'sqlite3', 'mysql', 'mariadb', 'sqlcmd', 'osql', 'beeline', 'duckdb', 'bq', 'snowsql', 'trino', 'presto', 'clickhouse-client', 'clickhouse',
  'cqlsh', 'mongosh', 'redis-cli', 'databricks', 'cockroach', 'invoke-sqlcmd', 'dbsqlcli', 'prisma']);
// SQL を中の文字列で受けるインタプリタ（command-policy.mjs の inlineSqlViolation。python -c "spark.sql('DROP …')"）。
const SQL_INTERPRETERS = set(['python', 'python3', 'py', 'node', 'deno', 'bun', 'spark-submit', 'pyspark']);
// インタプリタへ文字列を渡す旗（command-gate.mjs の INTERPRETER_STRING と同じ形）。spark-submit・pyspark は Spark の道具なので旗が無くてもクライアント。
const INLINE_FLAGS = { python: /^(?:-c|-)$/, python3: /^(?:-c|-)$/, py: /^(?:-c|-)$/, node: /^(?:-e|--eval|-p|--print|-)(?:=|$)/, bun: /^(?:-e|--eval|-p|--print)(?:=|$)/, deno: /^(?:eval|-)$/ };
// SQL を実行する呼び出しの形（spark.sql(…)・cursor.execute(…)・db.query(…) など）。
const SQL_CALL = /(?:\.sql|\bsql|\bexecute(?:many|script)?|exec_driver_sql|\.query|\.exec|\.prepare|\.raw)\s*\(/;
// SQL のクライアントに数えるインタプリタ。段に文字列を渡す旗があるか、SQL を実行する呼び出しの形がある時だけ
// （python -m pytest -k drop・node --test --test-name-pattern=drop・bun test drop の drop を SQL の語と組にしない）。
// 後ろの旗の有無は、段を後ろから前へ 1 回だけ走査して求める（語ごとに後ろを見直すと 2 乗の時間になる）。
const INLINE_NAMES = Object.keys(INLINE_FLAGS);
function sqlInterpreters(ctx) {
  const call = SQL_CALL.test(ctx.scope);
  const out = [];
  for (const words of ctx.segments) {
    const later = new Set();
    const hits = [];
    for (let index = words.length - 1; index >= 0; index -= 1) {
      const name = programName(words[index]);
      if (SQL_INTERPRETERS.has(name) && (call || !INLINE_FLAGS[name] || later.has(name))) hits.push(name);
      for (const owner of INLINE_NAMES) if (INLINE_FLAGS[owner].test(words[index])) later.add(owner);
    }
    for (let index = hits.length - 1; index >= 0; index -= 1) out.push(hits[index]);
  }
  return out;
}
// 段の先頭に書いた SQL の文そのもの（command-policy.mjs の SQL_START）。
// SQL の文の形（command-policy.mjs の TRUNCATE_STATEMENT と同じく、パス・旗・リダイレクトの truncate は除く）。
// GRANT・REVOKE は ON・TO・FROM までの形だけ（pytest -k "grant or revoke" を文と読まない）。語の数と長さを区切って 1 回の走査にする。
const SQL_STATEMENT = /(?:^|[\s;&|("'`])(?:truncate\s+(?:table\s+|only\s+)?(?![\w.-]*[\\/])(?!\d*[<>]|&>)[^\s<>-]|drop\s+(?:table|schema|database|catalog|view|volume|function|index|role|user|share|recipient|connection|materialized|external|temporary|temp|if)\b|delete\s+from\b|(?:grant|revoke)\s+[^\s;&|]{1,60}(?:\s+[^\s;&|]{1,60}){0,5}?\s+(?:on|to|from)\b)/;
const SQL_VERBS = set(['drop', 'truncate', 'grant', 'revoke', 'delete', 'update', 'alter', 'vacuum', 'merge', 'insert', 'create', 'replace', 'upsert', 'optimize', 'comment']);
const DB_PROGRAMS = set(['dropdb', 'mysqladmin', 'prisma', 'npx', 'pnpx', 'bunx', 'rails', 'rake', 'dotnet', 'dotnet-ef','python', 'python3', 'py', 'php', 'artisan', 'mix', 'sequelize', 'sequelize-cli', 'typeorm',
  'knex', 'alembic', 'flask', 'supabase', 'bundle', 'flyway', 'liquibase', 'goose', 'migrate', 'sqlx', 'diesel', 'manage.py', 'django-admin']);
// dbmate・Atlas と、Flyway・Liquibase を呼ぶ Maven・Gradle（mvn・mvnw・gradle・gradlew）は起点にしない。起点にすると、規則 1 がその段の db の語を
// 印にしなくなり、ビルド道具の引数に別の DB の全消去を書いた形（mvn exec:exec -Dexec.executable=dropdb …・gradle exec -Pcmd=dropdb）が承認に回らなくなる。
// これらの全消去は語の組だけで拾い、直接の形は今の判定（command-policy.mjs）が deny にする。
// Maven の目標・プラグインの座標・実行 ID（flyway:clean・liquibase:dropall・org.flywaydb:flyway-maven-plugin:10.0.0:clean・flyway:clean@local）と
// Gradle のタスク（flywayclean・:db:flywayclean）。command-policy.mjs の MAVEN_RESET・gradleReset と同じ形（語は小文字）。
const BUILD_TOOL_RESET = /^(?:[\w.-]+:)?(?:flyway(?:-maven-plugin)?(?::[\w.-]+)?:clean|liquibase(?:-maven-plugin)?(?::[\w.-]+)?:drop-?all)(?:@[\w.-]+)?$|^(?:.*:)?flywayclean$/;
// Gradle の -x・--exclude-task の値（除くタスク）にだけ出てくる語は組にしない。旗は大文字小文字を区別して読む（Maven の -X はデバッグの旗で、
// 除外ではない）ので、小文字にする前の語の並び（ctx.raw から作る）で見る。除くのは、その語より前の最も近い
// ビルド道具（gradle・gradlew・mvn・mvnw・mvnd。パスと拡張子を外し、小文字で比べる）が gradle・gradlew の時だけ。
// 段の語の並びに無い語（逃がし文字で崩した形など）は組にする（止める側）。
const BUILD_TOOLS = /^(?:gradlew?|mvnw?|mvnd)$/;
const GRADLE_TOOLS = /^gradlew?$/;
function buildToolResets(ctx) {
  const hits = matching(ctx, word => BUILD_TOOL_RESET.test(word));
  if (!hits.length) return hits;
  const segments = segmentsOf(String(ctx.raw ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(DASHES, '-'));
  return hits.filter(word => {
    let excluded = false;
    for (const words of segments) {
      let tool = null;
      for (let at = 0; at < words.length; at += 1) {
        const lower = words[at].toLowerCase();
        const name = programName(lower);
        if (BUILD_TOOLS.test(name)) tool = name;
        if (lower !== word) continue;
        const flag = words[at - 1] ?? '';
        if (tool && GRADLE_TOOLS.test(tool) && (flag === '-x' || flag === '--exclude-task')) excluded = true;
        else return true;
      }
    }
    return !excluded;
  });
}
const STOPPERS = set(['pkill', 'killall', 'kill-port', 'taskkill', 'stop-process', 'spps', 'fuser']);
const PROCESS_FINDERS = set(['lsof', 'fuser', 'pgrep', 'pidof', 'netstat', 'ss', 'ps', 'tasklist', 'get-nettcpconnection', 'get-process', 'gps']);
// databricks CLI の命令群（databricks --help の命令の一覧。列挙しきり。旧 CLI の runs・unity-catalog・stack も入れる）。
// command-gate.mjs の規則 1 で、databricks の組を数えるかを決めるのに使う（databricksInvoked）。
export const DATABRICKS_COMMANDS = set(['access-control', 'account', 'aibi-dashboard-embedding-access-policy', 'aibi-dashboard-embedding-approved-domains', 'alerts', 'alerts-legacy', 'alerts-v2', 'api', 'apps',
  'artifact-allowlists', 'auth', 'automatic-cluster-update', 'bundle', 'catalogs', 'clean-room-assets', 'clean-room-task-runs', 'clean-rooms', 'cluster-policies', 'clusters', 'completion', 'compliance-security-profile',
  'configure', 'connections', 'consumer-fulfillments', 'consumer-installations', 'consumer-listings', 'consumer-personalization-requests', 'consumer-providers', 'credentials', 'credentials-manager',
  'current-user', 'dashboard-widgets', 'dashboards', 'data-sources', 'database', 'default-namespace', 'disable-legacy-access', 'disable-legacy-dbfs', 'enhanced-security-monitoring', 'experiments',
  'external-locations', 'feature-store', 'files', 'forecasting', 'fs', 'functions', 'genie', 'git-credentials', 'global-init-scripts', 'grants', 'groups', 'help', 'instance-pools', 'instance-profiles',
  'ip-access-lists', 'jobs', 'labs', 'lakeview', 'lakeview-embedded', 'libraries', 'metastores', 'model-registry', 'model-versions', 'notification-destinations', 'online-tables', 'permission-migration',
  'permissions', 'pipelines', 'policy-compliance-for-clusters', 'policy-compliance-for-jobs', 'policy-families', 'provider-exchange-filters', 'provider-exchanges', 'provider-files', 'provider-listings',
  'provider-personalization-requests', 'provider-provider-analytics-dashboards', 'provider-providers', 'providers', 'psql', 'quality-monitors', 'queries', 'queries-legacy', 'query-execution',
  'query-history', 'query-visualizations', 'query-visualizations-legacy', 'recipient-activation', 'recipients', 'redash-config', 'registered-models', 'repos', 'resource-quotas', 'restrict-workspace-admins',
  'runs', 'schemas', 'secrets', 'selective-search', 'service-principals', 'serving-endpoints', 'settings', 'shares', 'ssh', 'stack', 'statement-execution', 'storage-credentials', 'sync', 'system-schemas',
  'table-constraints', 'tables', 'temporary-table-credentials', 'token-management', 'tokens', 'unity-catalog', 'users', 'vector-search-endpoints', 'vector-search-indexes', 'version', 'warehouses',
  'workspace', 'workspace-bindings', 'workspace-conf']);
// 文の語の並び（引用符を消し、段の区切り ; & | 改行で分ける。括弧では分けない）。databricks の語の後ろの命令群を探すのに使う。
// (Get-Command databricks).Source -ArgumentList 'bundle','deploy' の括弧の後ろ、C:\tools\databricks.exe apps deploy x のパスの語も同じ文として読む。
// リダイレクトの >&・<&・&>（2>&1・>&2・<&3・&>log）の & は文の区切りにしない（statementsOf と同じ読み方。
// uv run tools/databricks 2>&1 bundle $CMD を 2 つの文に分けない）。
const COMMAND_STATEMENT_SEPARATORS = /&&|\|\||[;|\n]|(?<![<>])&(?!>)/;
// 文の中のリダイレクト（2>&1・>&2・&>log・>log・> log・2>/dev/null・<in）。databricksCommand で、行き先の語ごと消してから語に割る
// （uv run tools/databricks >log bundle $CMD の log を、相対のパスと命令群の語の間の語と読まない）。
// 番号（2>&1 の 2）は数字の並びの先頭からだけ読む（(?<!\d)。並びの途中の位置ごとに \d* を読み直すと、
// 数字の長い並びで 2 乗の時間になる。並びの先頭で合わなければ途中からも合わないので、置き換える所は変わらない）。< と > の無い文は置き換えない。
const COMMAND_REDIRECTION = /(?:(?<!\d)\d+)?[<>]&(?:\d+|-)?|(?:(?<!\d)\d+|&)?(?:>>?|<)\|?\s*[^\s;&|<>()]*/g;
const withoutRedirection = part => (/[<>]/.test(part) ? part.replace(COMMAND_REDIRECTION, ' ') : part);
// databricks の全体の旗（databricks --help の Global Flags）のうち値を取るものと取らないもの。小文字にそろえた後の形。= でつないだ形（--profile=PROD）は
// COMMAND_WORD_SEPARATORS が = で割るので、値を取る旗と値の 2 語として読む。
const DATABRICKS_GLOBAL_VALUED = set(['-p', '--profile', '-o', '--output', '-t', '--target', '-e', '--environment', '--log-level', '--log-file', '--log-format', '--progress-format']);
const DATABRICKS_GLOBAL_SWITCHES = set(['--debug', '--']);
// 相対のパスと命令群の語の間で読み飛ばす語の数の上限。command-gate.mjs の 1 段の語の上限（wordsPerSegment 150）と同じにし、上限の内側の入力では
// 同じ旗を並べ続けても（-p a -p a … bundle）組を作る。読み飛ばした語は見直さないので、走査は語の数に比例する 1 回のまま。
const ADJACENT_SKIP_LIMIT = 150;
const COMMAND_WORD_SEPARATORS = /[\s=,:$@!\[\]<>(){}\u2018\u2019\u201A\u201B\u201C\u201D\u201E]+/;
// 命令群の語を数える databricks の語は狭い語だけ: 素の語・明示のパス・実行ファイルの置き場の相対のパス
// （.venv/bin/databricks）と、プログラムの位置にある相対のパス（文の先頭・前置きの後ろの tools/databricks）。引数の位置の相対のパス
// （timeout 60 pytest tests/databricks -k jobs の tests/databricks）の後ろの jobs は命令群と読まない。
// ただし引数の位置の相対のパスでも、次の語が命令群の語なら組にする（uv run tools/databricks bundle $CMD・
// poetry run・docker exec c・command・find -exec・gdb --args の後ろの tools/databricks bundle）。間にある databricks の全体の旗とその値
// （-p PROD・--profile=PROD・-o json・--debug・--）と文の中のリダイレクト（2>&1・>log）は読み飛ばす（
// uv run tools/databricks -p PROD bundle $CMD）。全体の旗でない旗（pytest tests/databricks -k jobs の -k・-q）があれば組にしない。
function databricksCommand(scope) {
  const texts = [scope.replace(ESCAPED_BREAK, ' ').replace(/["'`^]/g, ''), scope.replace(ESCAPED_BREAK, ' ').replace(ERASE, '')];
  if (scope.includes('\\x')) texts.push(scope.replace(HEX_ESCAPE, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(ERASE, ''));
  for (const text of texts) {
    for (const part of text.split(COMMAND_STATEMENT_SEPARATORS)) {
      const words = withoutRedirection(part).split(COMMAND_WORD_SEPARATORS);
      let seen = false;
      // 相対のパスの後ろで、まだ見る語の数（読み飛ばせる語の数 + 命令群の語の 1。0 なら組を作らない）と、次の語が全体の旗の値か。
      let adjacent = 0;
      let valueNext = false;
      let atProgram;
      for (const word of words) {
        if (!word) continue;
        if ((seen || adjacent > 0) && DATABRICKS_COMMANDS.has(word)) return word;
        if (adjacent > 0) {
          adjacent -= 1;
          if (valueNext) { valueNext = false; continue; }
          if (DATABRICKS_GLOBAL_VALUED.has(word)) { valueNext = true; continue; }
          if (DATABRICKS_GLOBAL_SWITCHES.has(word)) continue;
        }
        adjacent = 0;
        valueNext = false;
        if (seen || programName(word) !== 'databricks') continue;
        if (!/[\\/]/.test(word) || EXPLICIT_PATH.test(word) || binPath(word)) seen = true;
        else if (databricksToken(word) && (atProgram ??= programInPart(part))) seen = true;
        else if (databricksToken(word)) adjacent = ADJACENT_SKIP_LIMIT + 1;
      }
    }
  }
  return null;
}
// databricks の語（組は関門を組み込む前の hook と同じ広さにし、形の列挙に頼らない）。
// databricks の語（databricksToken・hasDatabricks）: 最後の部分が databricks（.exe・.cmd・.bat・.com の実行の拡張子は外す）の語とパス。相対のパス
// （.venv/bin/databricks・bin/databricks・node_modules/.bin/databricks・.venv\Scripts\databricks・src/databricks）も含む。組にするのはプログラムの位置の時（bareDatabricks）。
// スクリプトの拡張子の付いた語（scripts/databricks.sh・databricks.py）と別の語の一部（databricks-sdk・databricks.yml）は数えない。
// PowerShell の -名前:値（-FilePath:databricks）の値も見る。
// 規則 1 で数える語（invokedToken・hasInvoked）: 素の語の databricks と、実行の拡張子の付いたパスか明示のパス（./databricks・/usr/local/bin/databricks・
// C:\tools\databricks.exe・~/bin/databricks）と、実行ファイルの置き場の相対のパス（最後から 2 番目の部分が bin・sbin・libexec・.bin・大文字で始まる Scripts と、
// 仮想環境らしい部分の下の小文字の scripts（binPath）。.venv/bin/databricks・venv\Scripts\databricks・node_modules/.bin/databricks・bin/databricks・
// Join-Path .venv Scripts\databricks の Scripts\databricks）。
// 置き場の形は引数の位置にあっても CLI を指すので、位置によらず数える（前置き・制御の語の列挙を広げ続けない）。
// それ以外の相対のパス（src/databricks・tests/databricks・tools/databricks）は、プログラムの位置にある時だけ数える（databricksInvoked）。
const EXEC_EXTENSION = /\.(?:exe|cmd|bat|com)$/;
const EXPLICIT_PATH = /^(?:\.{1,2}[\\/]|[\\/]|~[\\/]|[a-z]:[\\/])/;
const BIN_PLACES = set(['bin', 'sbin', 'libexec', 'scripts', '.bin']);
const DATABRICKS_TOKEN = /[^\s;&|(){}<>,=$@!\[\]"'`^\u2018-\u201E]+/g;
const tokenValue = token => /^-[a-z]+:(.+)$/.exec(token)?.[1] ?? token;
const tokenName = value => value.replace(/^.*[\\/]/, '');
// 最後から 2 番目の部分が実行ファイルの置き場（bin・sbin・libexec・.bin・scripts。小文字にそろえた後の語に当てる）のパスか。
// 空の部分と . の部分は除いてから見る（.venv/bin//databricks・.venv/bin/./databricks）。
// Scripts: 大文字で始まる Scripts（Windows の venv・tox・pipx・poetry・hatch・conda が作る形。
// .tox\py312\Scripts\databricks・pipx\venvs\x\Scripts\databricks・x/Scripts/databricks）は、どこにあっても常に置き場とみなす。語は小文字にそろえた後に見るので、
// 小文字にする前に bin に置き換えておく（databricksScope）。小文字の scripts はふつうのフォルダーの名前でもあるので、それより上の部分のどれか（すぐ上に限らない）が
// 仮想環境・Python の置き場らしい名前（.venv・venv・env・envs・Python312・conda・tox・nox・pipx・virtualenvs・hatch・. で始まる名前）の時だけ置き場とみなす
// （pytest tests/scripts/databricks -k jobs・cat scripts/databricks を組にしない）。
// 置き場でないとした相対のパスも、後ろに（全体の旗を挟んで）命令群の語があれば databricksCommand が組にする。
const VENV_PART = /venv|env|python|conda|tox|nox|pipx|virtualenvs|hatch|^\./i;
const binPath = value => {
  const parts = value.split(/[\\/]/).filter(part => part && part !== '.');
  if (parts.length < 2) return false;
  const place = parts[parts.length - 2].toLowerCase();
  if (!BIN_PLACES.has(place)) return false;
  if (place !== 'scripts') return true;
  for (let index = parts.length - 3; index >= 0; index -= 1) if (VENV_PART.test(parts[index])) return true;
  return false;
};
// 大文字で始まる Scripts の部分（前が語の文字でなく、後ろに引用符を挟んでパスの区切りが続く）。小文字にする前の文字列に当てる。
const CAPITAL_SCRIPTS = /(?<![\p{L}\p{N}_.-])S[Cc][Rr][Ii][Pp][Tt][Ss](?=["'`^]*[\\/])/gu;
// databricks の組を探す文字列: normalizeText と同じ正規化で、小文字にする前に大文字で始まる Scripts の部分を bin に置き換えた形
// （.tox/py312/Scripts/databricks を .tox/py312/bin/databricks と同じに読む）。databricks の語が無ければ normalizeText と同じ。
function databricksScope(source) {
  const text = String(source ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(DASHES, '-');
  return (/databricks/i.test(text) ? text.replace(CAPITAL_SCRIPTS, 'bin') : text).toLowerCase();
}
function databricksToken(token) {
  return tokenName(tokenValue(token)).replace(EXEC_EXTENSION, '') === 'databricks';
}
function invokedToken(token) {
  if (!databricksToken(token)) return false;
  const value = tokenValue(token);
  const name = tokenName(value);
  return name === value || EXEC_EXTENSION.test(name) || EXPLICIT_PATH.test(value) || binPath(value);
}
const hasMatching = (text, test) => { for (const [token] of text.matchAll(DATABRICKS_TOKEN)) if (test(token)) return true; return false; };
const hasDatabricks = text => hasMatching(text, databricksToken);
const hasInvoked = text => hasMatching(text, invokedToken);
// 語を拾う読み方: そのまま（\ はパスの区切りに残す）、引用符と逃がし文字を消した形、\xHH を解いた形。
function databricksTexts(scope) {
  const texts = [scope, scope.replace(/["'`^]/g, ''), scope.replace(ESCAPED_BREAK, ' ').replace(ERASE, '')];
  if (scope.includes('\\x')) texts.push(scope.replace(HEX_ESCAPE, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(ERASE, ''));
  return texts;
}
// 入力全体の databricks の語の数（command-gate.mjs の「メタデータを読むだけの呼び出し」の証明で、証明できた呼び出しの数と比べる）。
// データの位置を除かず、語を拾う読み方（databricksTexts）の全部で数えて一番多い数を返す。数え方は 2 つ: databricks の語（databricksToken。パス付き・
// 実行の拡張子付きも含む）と、前後が語の文字でない databricks（PowerShell の ${function:databricks}・Set-Item function:databricks は前の数え方では拾えない）。
// 証明できる呼び出しの databricks はどちらの数え方でも 1 つに数わるので、隠れた databricks が 1 つでもあれば、どちらかの数が証明できた数を超える。
// 危険な語の表（databricksCommand・語の集合）は、パスの前と programName が外す拡張子（.exe・.cmd・.bat・.ps1・.sh）を外した形が databricks の語も
// databricks と読む（databricks.ps1 fs cat・./databricks.sh api post）。表が組にする語を数え落とすと、読むだけの呼び出しの後ろに並べた 2 つ目の呼び出しを
// 見落とすので、どちらの数え方も、その拡張子の付いた語（databricks.ps1・databricks.sh・.com も）を数える。
const DATABRICKS_WORD = /(?<![a-z0-9_.-])databricks(?:\.(?:exe|cmd|bat|com|ps1|sh))?(?![a-z0-9_.-])/g;
export function databricksMentions(text) {
  const scope = databricksScope(text);
  if (!scope.includes('databricks') && !scope.includes('\\x')) return 0;
  let most = 0;
  for (const variant of databricksTexts(scope)) {
    let tokens = 0, plain = 0;
    for (const [token] of variant.matchAll(DATABRICKS_TOKEN)) if (databricksToken(token) || programName(tokenValue(token)) === 'databricks') tokens += 1;
    for (const match of variant.matchAll(DATABRICKS_WORD)) if (match) plain += 1;
    most = Math.max(most, tokens, plain);
  }
  return most;
}
// 組を作る databricks の語: 素の語・明示のパス・実行の拡張子の付いたパス・実行ファイルの置き場の相対のパス
// （invokedToken。.venv/bin/databricks・node_modules/.bin/databricks・.venv\Scripts\databricks）はどこにあっても、
// それ以外の相対のパス（tools/databricks）はプログラムの位置にある時（programInStatement）。
// 引数の位置の相対のパス（ls src/databricks・npx eslint src/databricks src/app）では組を作らない（前置きの印と並んで止めすぎないため）。
const bareDatabricks = scope => databricksTexts(scope).some(variant => hasInvoked(variant) || someStatement(variant, programInStatement));

// 規則 1 で databricks の組を数えるか。引数の databricks（ls databricks src・cp -r databricks backup・
// Get-ChildItem databricks -Recurse）は数えず、次のどれかの時だけ数える。ほかの印（置換・展開・制御の構文・前置き）は command-gate.mjs で独立に効く。
// (i) 入力の中で databricks の語（invokedToken。相対のパスの一部は数えない: pytest tests/databricks -k jobs）より後ろに CLI の命令群の語（DATABRICKS_COMMANDS）がある。
// (ii) databricks の語が、前置き（旗と値を含めた後ろ）・制御の語・変数への代入・置換（$(…)・`…`・(…)・{…}）・別名と在りかの語（Get-Command・Set-Alias・
//      command -v・which など）の中か後ろにある。前置き・別名の語は文の先頭（制御の語と代入を読み飛ばした先）の時だけ見る（find . -name databricks の . は数えない）。
const DATABRICKS_PREFIXES = set(['sudo', 'doas', 'env', 'xargs', 'eval', 'exec', 'time', 'nice', 'nohup', 'timeout', 'watch', 'stdbuf', 'setsid', 'builtin', 'call', 'start',
  'start-process', 'saps', 'iex', 'invoke-expression', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'wsl', 'ssh', 'npx', 'pnpx', 'bunx', 'uvx', 'pipx', 'cross-env',
  'cross-env-shell', 'dotenv', 'winpty', 'chronic', 'unbuffer', 'flock', 'parallel', 'foreach-object', '%', 'where-object', '?', 'invoke-command', 'icm', 'start-job', 'sajb', 'start-threadjob',
  'ionice', 'strace', 'ltrace', 'script', 'busybox', 'su', 'runas', 'chroot', 'chrt', 'taskset', 'nsenter', 'unshare', 'systemd-run', '.', 'source', 'awk', 'gawk', 'concurrently',
  'npm-run-all', 'run-p', 'run-s', 'nodemon', 'watchexec', 'entr', 'coproc',
  // 別名を作る語（Set-Alias d databricks; d bundle deploy）。
  'set-alias', 'sal', 'new-alias', 'nal', 'alias']);
// 在りかを探す語。置換・括弧の中（$(command -v databricks)・(Get-Command databricks).Source）か代入の後ろ（$d = Get-Command databricks）の時だけ数える
// （which databricks・Get-Command databricks だけの確かめは数えない）。
const DATABRICKS_LOOKUPS = set(['get-command', 'gcm', 'which', 'where', 'whereis', 'type', 'hash', 'command']);
const DATABRICKS_CONTROL = set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'for', 'foreach', 'in', 'select', 'case', 'function', 'try', 'finally', 'begin', 'process', 'end',
  'switch', '{', '}', '(', ')']);
const VARIABLE_ASSIGNMENT = /^\$?[a-z_][\w:]*(?:\[[^\]]*\])?\+?=/;
const VARIABLE_NAME = /^\$?[a-z_][\w:]*$/;
// 前置きの後ろのプログラムの位置にある databricks（相対のパスを含む）。前置きの旗（-FilePath:x を含む）と、
// 旗の後ろの語（-a args.txt・-u bob の値かもしれない）と数・代入は読み飛ばし、旗の後ろでない最初の語で止める（npx eslint src/databricks は eslint で止まる）。
// 続けて前置きが来たら（sudo env X=1 .venv/bin/databricks）その後ろも読む。
// 前置きごとの、値を取らない旗の閉じた一覧（npx -y prettier --write src/databricks の prettier を -y の値と読まない）。
// 語は小文字にそろえた後の形（sudo -E は -e）。-- は旗の終わりなので、どの前置きでも値を取らない（nohup -- pytest tests/databricks）。
const PREFIX_SWITCHES = {
  npx: set(['-y', '--yes', '--no-install', '-q', '--quiet', '--no']), pnpx: set(['-y', '--yes', '--no-install', '-q', '--quiet', '--no']),
  // sudo の -h は -h host（--host）で値を取るので一覧に入れない。
  sudo: set(['-e', '-n', '-i', '-s', '-k', '-b', '--preserve-env', '--non-interactive', '--set-home', '--login', '--shell']),
  env: set(['-i', '-0', '--ignore-environment', '--null']), time: set(['-p', '-v', '--portability', '--verbose']),
};
// cmd・start の / の旗（cmd /c・start /b・start /wait）。値を取らない旗として読み飛ばす。
const SLASH_SWITCH = /^\/(?:[a-z?]|wait|min|max|separate|shared|low|normal|high|realtime|abovenormal|belownormal)$/;
// 前置きの数の値（timeout 1.5・taskset 0x3・nice -n 5・timeout 90s）。
const PREFIX_NUMBER = /^(?:\d+(?:\.\d+)?|0x[0-9a-f]+)[smhd]?$/;
// 前の語が値を取る旗か（-u bob の bob）。= か : の付いた旗、--、前置きの値を取らない旗の後ろは値ではない。
const takesValue = (flag, owner) => flag.startsWith('-') && !flag.includes('=') && !flag.includes(':') && flag !== '--' && !PREFIX_SWITCHES[owner]?.has(flag);
function prefixedProgram(words, at) {
  let index = at + 1;
  let owner = programName(words[at]);
  while (index < words.length) {
    const word = words[index];
    if (hasDatabricks(word)) return true;
    if (word.startsWith('-') || SLASH_SWITCH.test(word) || PREFIX_NUMBER.test(word) || ASSIGNMENT_WORD.test(word) || /^[{}]+$/.test(word)) { index += 1; continue; }
    if (takesValue(words[index - 1], owner)) { index += 1; continue; }
    // 続く前置きは、その後ろを同じ規則で読む（再帰にしない。長い入力で呼び出しの深さが尽きないように）。
    if (DATABRICKS_PREFIXES.has(programName(word))) { owner = programName(word); index += 1; continue; }
    return false;
  }
  return false;
}
// 文の先頭のリダイレクトの語（>log・2>/dev/null・</dev/null）と、行き先が次の語の形（> log）。
const REDIRECT_ATTACHED = /^\d*(?:>>?|>\||<)[^<>]/;
const REDIRECT_ALONE = /^\d*(?:>>?|>\||<)$/;
// 文の先頭から読む。制御の語と代入を読み飛ばし（skipped）、代入の値に databricks の語があれば assigned。rest は読み飛ばした先の語の並び。
// 文の先頭のリダイレクトの語も読み飛ばす（>log .venv/bin/databricks $X）。
function statementHead(text) {
  const words = text.replace(/["'`]/g, ' ').split(/\s+/).filter(Boolean);
  let at = 0, skipped = false, assigned = false;
  while (at < words.length) {
    const word = words[at];
    if (REDIRECT_ALONE.test(word)) { at += 2; continue; }
    if (REDIRECT_ATTACHED.test(word)) { at += 1; continue; }
    if (DATABRICKS_CONTROL.has(word)) { skipped = true; at += 1; continue; }
    if (VARIABLE_ASSIGNMENT.test(word)) { skipped = true; if (hasDatabricks(word.replace(VARIABLE_ASSIGNMENT, ''))) { assigned = true; break; } at += 1; continue; }
    if (VARIABLE_NAME.test(word) && words[at + 1] === '=') { skipped = true; at += 2; continue; }
    break;
  }
  const rest = words.slice(at);
  const head = rest.length ? programName(rest[0].replace(/^[&@!]+/, '')) : '';
  return { rest, head, skipped, assigned, atProgram: rest.length > 0 && hasDatabricks(rest[0]) };
}
// プログラムの位置（文の先頭・制御の語と代入の後ろ・代入の値・前置きの後ろ）に databricks の語（相対のパスを含む）があるか。
// 在りかを探す語の引数は inner（置換・括弧の中）の時だけ数える。
function programInStatement(text, inner) {
  const { rest, head, assigned, atProgram } = statementHead(text);
  if (assigned || atProgram) return true;
  if (DATABRICKS_PREFIXES.has(head) && prefixedProgram(rest, 0)) return true;
  return inner && DATABRICKS_LOOKUPS.has(head) && rest.some(hasDatabricks);
}
// 文の先頭から読む。inner: 置換・括弧の中（先頭の databricks と在りかを探す語もプログラムの位置）。
// 相対のパスの databricks（.venv/bin/databricks）は、プログラムの位置の時だけ数える。
function invokesInStatement(text, inner) {
  const { rest, head, skipped, assigned, atProgram } = statementHead(text);
  if (assigned) return true;
  if (DATABRICKS_PREFIXES.has(head) && prefixedProgram(rest, 0)) return true;
  if (!atProgram && !rest.some(hasInvoked) && !(inner && DATABRICKS_LOOKUPS.has(head) && rest.some(hasDatabricks))) return false;
  if (skipped) return true;
  if (DATABRICKS_PREFIXES.has(head)) return true;
  return inner && (DATABRICKS_LOOKUPS.has(head) || atProgram);
}
// 文ごとと、置換・括弧・{…} の中（その中を文の先頭として読む）に test を当てる。
const someStatement = (variant, test) => variant.split(COMMAND_STATEMENT_SEPARATORS).some(statement => statement.includes('databricks')
  && (test(statement, false) || statement.split(/\$?\(|\{|`/).slice(1).some(part => test(part, true))));
// 1 つの文の中のプログラムの位置（文の先頭か、置換・括弧・{…} の中の先頭）に databricks の語があるか（databricksCommand）。
const programInPart = statement => someStatement(statement, programInStatement);
export function databricksInvoked(text, { exclude = [] } = {}) {
  const scope = databricksScope(masked(text, exclude));
  if (!scope.includes('databricks') && !scope.includes('\\x')) return false;
  for (const variant of databricksTexts(scope)) {
    // (i) 入力の中で databricks の語より後ろに命令群の語がある。
    let seen = false;
    for (const [token] of variant.matchAll(DATABRICKS_TOKEN)) {
      if (seen && DATABRICKS_COMMANDS.has(token.replace(/^\.+|[.:]+$/g, ''))) return true;
      if (!seen && invokedToken(token)) seen = true;
    }
    // (ii) 前置き・制御の語・代入・置換・別名の中か後ろ。置換・括弧・{…} の中は、その中を文の先頭として読む。
    if (someStatement(variant, invokesInStatement)) return true;
  }
  return false;
}
const CLOUD_PROGRAMS = set(['aws', 'gsutil', 'gcloud', 'rclone', 'azcopy', 'az', 'mc', 's3cmd']);
const CLOUD_DELETE = set(['rm', 'rb', 'purge', 'delete', 'remove', 'delete-bucket', 'delete-objects', 'delete-batch', 'rmdirs', 'cleanup', 'del']);
// co は gh の既定の別名（pr checkout）。
const GH_DANGER = set(['merge', 'delete', 'close', 'release', 'checkout', 'co', 'sync', 'secret', 'workflow', 'api']);
const PUBLISHERS = set(['npm', 'pnpm', 'yarn', 'bun', 'twine', 'cargo', 'gem']);

// ---- git ----
const GIT_SUBCOMMANDS = ['push', 'reset', 'clean', 'branch', 'tag', 'checkout', 'switch', 'restore', 'rm', 'stash', 'worktree', 'update-ref', 'filter-branch', 'filter-repo',
  'reflog', 'gc', 'prune', 'repack', 'rebase', 'send-pack', 'subtree'];
// git-<下位> の形（command-policy.mjs の GIT_DASHED と同じ下位コマンド）。
const GIT_DASHED = /^git-(push|send-pack|subtree|commit|am|merge|pull|rebase|config|update-ref|filter-repo|filter-branch|tag|reflog|gc|prune|repack|fetch|reset|clean|checkout|switch|worktree|restore|rm|stash|branch)$/;
// 安全なキーの閉じた一覧。小文字で比べる。
export const SAFE_GIT_KEYS = set(['user.name', 'user.email', 'core.autocrlf', 'core.longpaths', 'core.quotepath', 'core.filemode', 'core.ignorecase', 'init.defaultbranch', 'pull.rebase', 'pull.ff',
  'push.default', 'push.autosetupremote', 'color.ui', 'advice.detachedhead', 'merge.ff', 'rebase.autostash', 'commit.gpgsign', 'tag.gpgsign']);
const GIT_CONFIG_READ = /^(?:--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--show-origin|--show-scope|--name-only|get|list)$/;
const GIT_CONFIG_WRITE = /^(?:set|unset|edit|rename-section|remove-section|--add|--replace-all|--unset|--unset-all|--edit|-e|--rename-section|--remove-section)$/;
const GIT_GLOBAL_VALUED = /^(?:-c|--git-dir|--work-tree|--namespace|--config-env|--attr-source|--shallow-file)$/i;
// git config の書き込みが安全なキーの一覧の外か（words は 1 段の語。小文字でも元の形でもよい）。git の段でなければ false。
// 読み取り（--get・--list・get・list、キーだけを書いた形）と、安全なキーへの書き込みだけを読み切れるとみなす。--file・-f も一覧の外。
export function gitConfigWrite(words) {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) index += 1;
  const head = programName(words[index]);
  let at;
  if (head === 'git') {
    at = index + 1;
    while (at < words.length && String(words[at]).startsWith('-')) at += GIT_GLOBAL_VALUED.test(words[at]) ? 2 : 1;
    if (String(words[at] ?? '').toLowerCase() !== 'config') return false;
  } else if (head === 'git-config') at = index;
  else return false;
  const rest = words.slice(at + 1).map(word => String(word).toLowerCase());
  if (rest.some(word => /^(?:--file|-f|--blob)(?:=|$)/.test(word))) return true;
  const writing = rest.some(word => GIT_CONFIG_WRITE.test(word));
  const positionals = rest.filter(word => !word.startsWith('-') && !/^(?:set|unset|edit|get|list|rename-section|remove-section)$/.test(word));
  if (!writing && (rest.some(word => GIT_CONFIG_READ.test(word)) || positionals.length <= 1)) return false;
  const key = positionals[0];
  return !key || !SAFE_GIT_KEYS.has(key);
}

// 旗の前方一致（git は一意な省略形を受ける。--forc・--no-veri など）。min は -- を含む最短の長さ。
const prefixOf = (token, full, min) => { const name = token.split('=')[0]; return name.length >= min && full.startsWith(name); };

// ---- 表の評価に使う文脈 ----
function contextOf(text, { shell = 'bash', exclude = [], loose = false, hiddenFlags = false, product = null } = {}) {
  const raw = masked(text, exclude);
  const scope = normalizeText(raw);
  const full = exclude?.length ? normalizeText(text) : scope;
  const words = collectWords(scope);
  const gitWords = new Set();
  for (const word of words) { const dashed = GIT_DASHED.exec(word); if (dashed) gitWords.add(dashed[1]); }
  // databricks の組は、大文字で始まる Scripts を bin に置き換えた形で探す（databricksScope）。
  const dbScope = words.has('databricks') ? databricksScope(masked(text, exclude)) : scope;
  // raw は小文字にする前の文字列（データの範囲を空白にした形）。大文字小文字で意味の変わる旗（Gradle の -x と Maven の -X）を読む時だけ使う。
  return { shell, scope, dbScope, full, raw, words, gitWords, segments: segmentsOf(scope), statements: statementsOf(scope, shell), loose, hiddenFlags, product: product ?? null };
}
const found = (ctx, list) => { const out = []; for (const word of list) if (ctx.words.has(word)) out.push(word); return out; };
const matching = (ctx, test, limit = 3) => { const out = []; for (const word of ctx.words) { if (test(word)) { out.push(word); if (out.length >= limit) break; } } return out; };
const some = list => list && list.length ? list : null;

// 普通の語でもあるランナーの、ターゲットの前に読み飛ばす値を取る旗（make -C dir・just -f x・task -d dir）。小文字で比べる。
const COMMON_RUNNER_VALUED = set(['-c', '-f', '-d', '-t', '--directory', '--file', '--makefile', '--justfile', '--taskfile', '--dir', '--working-directory']);
// 旗を読み飛ばした先の位置。語ごとに後ろを走査すると、- で始まりランナーの名前にもなる語の並び（-/bun -/bun …・-/node -- …）で
// 語の数の 2 乗になる（ランナーの語ごとに末尾まで旗として読み飛ばす。25 万字で 11 秒）。読み飛ばしの行き先は語の並びと値を取る旗の一覧で決まるので、
// 段の語の並びごと・一覧ごとに表に覚え、各位置を 1 回だけ求める（全体で語の数に比例）。stop: その語で止まる（node の --run）。
// 返す位置は今までの走査と同じ（末尾を越えた時は words.length か words.length + 1）。
const skipMemos = new WeakMap();
function skipFlags(words, start, valued, stop = null) {
  let byList = skipMemos.get(words);
  if (!byList) skipMemos.set(words, byList = new Map());
  let memo = byList.get(valued);
  if (!memo) byList.set(valued, memo = new Int32Array(words.length).fill(-1));
  const path = [];
  let at = start;
  while (at < words.length && memo[at] < 0 && String(words[at]).startsWith('-') && words[at] !== stop) { path.push(at); at += valued.has(words[at]) ? 2 : 1; }
  const end = at < words.length && memo[at] >= 0 ? memo[at] : at;
  if (at < words.length) memo[at] = end;
  for (const visited of path) memo[visited] = end;
  return end;
}
// 段の語の並びで、index の後ろの最初の位置引数（旗と、値を取る旗の値を読み飛ばす）。
function nextPositional(words, index, valued) {
  const at = skipFlags(words, index + 1, valued);
  return [words[at], at];
}
// ランナーの位置（段の語の並びで、名前がランナーの語）。
// - 普通の語でもある名前（make・just・task・mise・rush）は、段の 1・2 語目か、すぐ後ろのターゲットが deploy を含むか本番向けの配備の名前の時だけ
//   （node tools/harness.mjs task create の task は読まず、timeout 60 make deploy・node x.mjs just deploy の make・just は読む）。
// - bun の第 1 引数（run の後を含む）が実行するファイル（bun x.ts・bun run ./x.mjs）なら、その bun はランナーではない。
// node --run <スクリプト>（Node 22 の package.json のスクリプトの実行）。--run の前の旗（--env-file=.env など）を読み飛ばす。見つかれば --run の位置。
const NODE_VALUED = set(['--env-file', '--env-file-if-exists', '-r', '--require', '--import', '--conditions', '-c']);
// 読み飛ばしは skipFlags の表で、各位置を 1 回だけ求める（-/node -- の並びで 2 乗にしない）。
export function nodeRunAt(words, index) {
  const at = skipFlags(words, index + 1, NODE_VALUED, '--run');
  return at < words.length && words[at] === '--run' ? at : -1;
}
function runnerAt(words, index) {
  const name = programName(words[index]);
  // node --run はスクリプトのランナー。
  if (name === 'node') return nodeRunAt(words, index) >= 0 ? 'node' : null;
  if (!SCRIPT_RUNNERS.has(name)) return null;
  if (COMMON_WORD_RUNNERS.has(name) && index > 1) {
    let [target, at] = nextPositional(words, index, COMMON_RUNNER_VALUED);
    // mise run deploy・task run deploy の run の後ろをターゲットとみなす。
    if (target === 'run') [target] = nextPositional(words, at, COMMON_RUNNER_VALUED);
    if (!target || !(target.includes('deploy') || PROD_SCRIPT.test(target))) return null;
  }
  if (name === 'bun') {
    let [first, at] = nextPositional(words, index, RUNNER_VALUED);
    if (first === 'run') [first] = nextPositional(words, at, RUNNER_VALUED);
    if (first && SCRIPT_FILE.test(first)) return null;
  }
  return name;
}
// スクリプトを走らせる呼び方（ランナーと下位コマンド）。見つかれば [ランナー, 下位コマンド]。
function scriptCall(ctx) {
  for (const words of ctx.segments) {
    for (let index = 0; index < words.length; index += 1) {
      const runner = runnerAt(words, index);
      if (!runner) continue;
      if (runner === 'node') return ['node --run', words[nodeRunAt(words, index) + 1] ?? ''];
      if (!PACKAGE_RUNNERS.has(runner)) return [runner, words[index + 1] ?? ''];
      const at = skipFlags(words, index + 1, RUNNER_VALUED);
      const sub = words[at];
      if (!sub) continue;
      if (RUNNER_EXEC_SUBCOMMANDS.has(sub)) return [runner, sub];
      if (runner === 'npm' && NPM_SCRIPT_SUBCOMMANDS.has(sub)) return [runner, sub];
      // bun x.ts・bun ./x.mjs はファイルの実行で、スクリプトではない。
      if (runner === 'bun' && SCRIPT_FILE.test(sub)) continue;
      if (runner !== 'npm' && (/^(?:run|run-script)$/.test(sub) || !BUILTIN[runner].has(sub) || (runner === 'pnpm' && /^(?:recursive|m|multi)$/.test(sub)) || (runner === 'yarn' && /^workspaces?$/.test(sub)))) return [runner, sub];
    }
  }
  return null;
}
const runnerNames = ctx => { const out = new Set(); for (const words of ctx.segments) for (let index = 0; index < words.length; index += 1) { const runner = runnerAt(words, index); if (runner) out.add(runner); } return [...out]; };

// kill の標的が、全部・プロセスグループ・名前（PowerShell）・無し（xargs で受ける）か（command-policy.mjs の bashKillStop・powershellStop）。
function killStop(ctx) {
  for (const words of ctx.segments) {
    const index = words.indexOf('kill');
    if (index < 0) continue;
    const args = words.slice(index + 1);
    if (args.some(word => /^-(?:n|na|nam|name|processname|i|in|inputobject)$/.test(word))) return true;
    let at = /^-[sn]$/.test(args[0] ?? '') ? 2 : /^-./.test(args[0] ?? '') && args[0] !== '--' ? 1 : 0;
    if (args[at] === '--') at += 1;
    const targets = args.slice(at);
    if (!targets.length || targets.some(word => /^(?:0|-\d+)$/.test(word))) return true;
  }
  return false;
}
// cd・Set-Location・pushd・git -C の行き先が守る場所の素のフォルダー名か（cd .\work; echo x > tasks\APP-01.md。edit-records.test.mjs）。
// 書き込みの語と同じ段にある素のフォルダー名（tar -C tools、Copy-Item a harness、New-Item work -Name tasks\x）も行き先とみなす。
function protectedTarget(ctx) {
  for (const words of ctx.segments) {
    if (words.some(word => WRITE_PROGRAMS.has(programName(word)))) {
      const bare = words.find(word => BARE_DIRECTORY.test(word.replace(/^-[a-z]+:/, '').replace(/^(?:\.[\\/])+/, '')));
      if (bare) return bare;
    }
    for (let index = 0; index < words.length - 1; index += 1) {
      const name = programName(words[index]);
      const isGitC = name === 'git' && words[index + 1] === '-c';
      if (!CD_WORDS.has(name) && !isGitC) continue;
      let at = index + 1 + (isGitC ? 1 : 0);
      while (at < words.length && /^(?:\/d|-path|-literalpath|-lp|-c)$/.test(words[at])) at += 1;
      const target = String(words[at] ?? '').replace(/^(?:\.[\\/])+/, '');
      if (BARE_DIRECTORY.test(target)) return words[at];
    }
  }
  return null;
}
// リダイレクトでファイルへ書く形（/dev/null・$null・nul・&N 以外）。1 回の走査。当たった演算子（> か >&）を返す。無ければ null。
// bash の方言（PowerShell・cmd 以外）の >& は、後ろが複製・閉じる形（>&2・2>&1・>&-。shell-parse.mjs の descriptorAfter）でなければ、
// ファイルへの書き込み（>& file・>&file・>& $f・>&$fd）。PowerShell・cmd の >& は今までどおり数えない。
function redirectWrite(text, shell) {
  const words = shell !== 'powershell' && shell !== 'cmd';
  for (let index = text.indexOf('>'); index >= 0; index = text.indexOf('>', index + 1)) {
    let at = index + 1, operator = '>';
    if (text[at] === '>') at += 1;
    if (text[at] === '(') continue;
    if (text[at] === '&') {
      if (!words || descriptorAfter(text, at + 1)) continue;
      at += 1; operator = '>&';
    } else if (text[at] === '|') at += 1;
    while (text[at] === ' ' || text[at] === '\t') at += 1;
    const rest = text.slice(at, at + 12);
    if (!rest || /^(?:\/dev\/null|\$null|nul)(?:$|[\s;&|)])/.test(rest)) continue;
    if (/^[\s;&|]/.test(rest)) continue;
    return operator;
  }
  return null;
}
// PowerShell の、名前がファイルの場所の変数への代入（${C:\x\a.txt} = 値・$C:a += 値・${FileSystem::…}++。shell-parse.mjs の powershellFileAssigned）は、
// その場所のファイルへの書き込み。PowerShell の読み方の時と、ほかの読み方で入力に pwsh・powershell の語がある時（bash -c から起こす形）に数える
// （bash の ${v:-x} = y のような形を、PowerShell を起こさない入力で数えない）。
const POWERSHELL_ASSIGNED = '${…} =';
const fileAssigned = ctx => ctx.scope.includes('$') && (ctx.shell === 'powershell' || ctx.words.has('pwsh') || ctx.words.has('powershell')) && powershellFileAssigned(ctx.scope);
// 書き込みの語（管理ファイル・凍結のパス・最上位への写しで共通）。
function writeWords(ctx) {
  const out = found(ctx, WRITE_PROGRAMS);
  if ((ctx.words.has('sed') || ctx.words.has('perl')) && matching(ctx, word => /^-[a-z]*i/.test(word) || /^--in-place/.test(word), 1).length) out.push(ctx.words.has('sed') ? 'sed -i' : 'perl -i');
  if ((ctx.words.has('git') || ctx.gitWords.size) && ['checkout', 'restore', 'rm', 'mv', 'clean'].some(word => ctx.words.has(word) || ctx.gitWords.has(word))) out.push('git');
  const redirect = redirectWrite(ctx.scope, ctx.shell);
  if (redirect) out.push(redirect);
  if (fileAssigned(ctx)) out.push(POWERSHELL_ASSIGNED);
  const script = SCRIPT_WRITE.exec(ctx.scope);
  if (script) out.push(script[0].slice(0, 40));
  return out;
}

// ---- 危険な語の組の表 ----
// 各行: id、anchors（起点のプログラム。規則 1 で段の先頭と比べる。null は起点無し＝出てくれば印）、productOnly（案件でだけ当てる）、
// loose（下位コマンドまでの組。当たった語の配列か null）、certain（旗まで見える組。大きさの上限を超えた時に対話でも deny にする）。
// 確実な組の決め方: 今の細かい判定（command-policy.mjs・edit-records.mjs）が、旗・下位コマンドまで見て止める組。中身を読んで止める組
// （スクリプトのランナーとスクリプトを走らせる下位コマンド）も確実にする。
const gitPresent = ctx => ctx.words.has('git') || ctx.gitWords.size > 0;
const gitHas = (ctx, word) => ctx.words.has(word) || ctx.gitWords.has(word);
// 下位コマンド（subs のどれか。git-<下位> の形を含む）と、test に当たる旗が同じ文にある（別の文の tail -n・make -n を
// git commit の -n と組にしない）。
const gitFlag = (ctx, subs, test) => ctx.statements.some(words => words.some(word => subs.includes(word) || subs.includes(GIT_DASHED.exec(word)?.[1])) && words.some(test));
const commitNoVerify = ctx => gitFlag(ctx, ['commit', 'am'], word => /^-[a-z]*n[a-z]*$/.test(word));
const noVerify = ctx => matching(ctx, word => /^--no-veri/.test(word));
const fetchForce = ctx => gitFlag(ctx, ['fetch', 'pull'], word => /^\+./.test(word) || prefixOf(word, '--force', 4) || prefixOf(word, '--prune', 5)
  || prefixOf(word, '--prune-tags', 5) || prefixOf(word, '--update-head-ok', 5) || /^-[a-z]*[fpu][a-z]*$/.test(word));
const gitKeys = ctx => matching(ctx, word => word === 'core.hookspath' || /^alias\./.test(word) || /^gc\..*expire/.test(word) || /^remote\..+\.fetch$/.test(word) || /\.prune(?:tags)?$/.test(word));
const configWrite = ctx => ctx.segments.some(words => gitConfigWrite(words));
const pushForce = ctx => gitFlag(ctx, ['push'], word => ['--force', '--force-with-lease', '--force-if-includes', '--mirror', '--delete', '--prune'].some(flag => prefixOf(word, flag, 4))
  || /^-[a-z]*[fd][a-z]*$/.test(word) || /^\+\S/.test(word) || /^:[^/]/.test(word));
// git branch の消す・移す・写す・強制の旗と、git tag の消す・強制の旗（git tag の -m・-a は文言と注釈で、消す旗ではない）。
const LONG_BRANCH_FLAGS = ['--delete', '--force', '--move', '--copy'];
const branchDanger = ctx => gitFlag(ctx, ['branch'], word => /^-[a-z]*[dfmc]/.test(word) || LONG_BRANCH_FLAGS.some(long => prefixOf(word, long, 5)));
const tagDanger = ctx => gitFlag(ctx, ['tag'], word => /^-[a-z]*[df]/.test(word) || ['--delete', '--force'].some(long => prefixOf(word, long, 5)));

export const DANGER_TABLE = Object.freeze([
  Object.freeze({
    id: 'git', anchors: null, anchorTest: name => name === 'git' || GIT_DASHED.test(name), productOnly: false,
    loose(ctx) {
      if (!gitPresent(ctx)) return null;
      // branch・tag は旗が要る（git tag v1・git branch の一覧は組にしない）。旗が隠れうる時（展開・置換）は旗が無くても組にする。
      const hits = GIT_SUBCOMMANDS.filter(word => word !== 'branch' && word !== 'tag' && gitHas(ctx, word));
      if (branchDanger(ctx)) hits.push('branch');
      if (tagDanger(ctx)) hits.push('tag');
      hits.push(...noVerify(ctx), ...gitKeys(ctx));
      if (commitNoVerify(ctx)) hits.push('commit -n');
      if (fetchForce(ctx)) hits.push('fetch +');
      if (ctx.hiddenFlags) hits.push(...['commit', 'am', 'fetch', 'pull', 'branch', 'tag'].filter(word => gitHas(ctx, word)));
      if (configWrite(ctx)) hits.push('config');
      return hits.length ? ['git', ...new Set(hits)] : null;
    },
    certain(ctx) {
      const has = word => gitHas(ctx, word);
      const flag = test => matching(ctx, test).length > 0;
      if (pushForce(ctx)) return ['git', 'push', '--force'];
      if (has('reset') && flag(word => prefixOf(word, '--hard', 4))) return ['git', 'reset', '--hard'];
      if (has('clean') && flag(word => /^-[a-z]*f/.test(word) || word === '--force')) return ['git', 'clean', '-f'];
      for (const word of ['update-ref', 'filter-branch', 'filter-repo', 'prune']) if (has(word)) return ['git', word];
      if (has('repack') && flag(word => /^-[a-z]*d/.test(word))) return ['git', 'repack', '-d'];
      if (has('gc') && flag(word => /^--prune/.test(word))) return ['git', 'gc', '--prune'];
      if (has('reflog') && found(ctx, ['drop', 'delete', 'expire']).length) return ['git', 'reflog', 'delete'];
      if (branchDanger(ctx)) return ['git', 'branch', '-d'];
      if (tagDanger(ctx)) return ['git', 'tag', '-d'];
      if ((has('checkout') || has('switch')) && flag(word => /^-[a-z]*[fbc]/.test(word) || ['--force', '--discard-changes', '--force-create'].some(long => prefixOf(word, long, 5)) || ['.', ':/', '*', './', ':(top)'].includes(word))) return ['git', 'checkout', '-f'];
      if (has('restore') && flag(word => ['.', ':/', '*', './'].includes(word) || /[\\/]$/.test(word))) return ['git', 'restore', '.'];
      if (has('rm') && flag(word => /^-[a-z]*[rf]/.test(word) || word === '--recursive' || word === '--force')) return ['git', 'rm', '-r'];
      if (has('stash') && found(ctx, ['drop', 'clear']).length) return ['git', 'stash', 'drop'];
      if (has('worktree') && found(ctx, ['remove', 'add']).length && flag(word => /^-[a-z]*[fb]/.test(word) || word === '--force')) return ['git', 'worktree', '--force'];
      if (commitNoVerify(ctx) || noVerify(ctx).length) return ['git', '--no-verify'];
      if (fetchForce(ctx)) return ['git', 'fetch', '+'];
      if (gitKeys(ctx).length) return ['git', ...gitKeys(ctx)];
      if (configWrite(ctx)) return ['git', 'config'];
      return null;
    },
  }),
  Object.freeze({
    id: 'databricks', anchors: set(['databricks']), productOnly: false,
    // 最後の部分が databricks の語かパス（相対のパスを含み、スクリプトの名前を除く。bareDatabricks）があるか、databricks の語の後ろ（同じ文）に CLI の命令群がある時
    // （関門を組み込む前の hook と同じ広さ）。引数の databricks（ls databricks src）で止めすぎないよう、
    // command-gate.mjs の規則 1 はこの組を databricksInvoked の時だけ数える。
    // 操作は問わない（ここは断片ごとに呼ばれ、字句の情報が無い）。入力の中の databricks の呼び出しが全部メタデータを読むだけと証明できた時に
    // この組を数えないのは、command-gate.mjs の上限の内側の判定（databricksReadOnly）の仕事で、この表と oversized は変えない。
    loose: ctx => {
      if (!ctx.words.has('databricks')) return null;
      const command = databricksCommand(ctx.dbScope);
      return command ? ['databricks', command] : bareDatabricks(ctx.dbScope) ? ['databricks'] : null;
    },
    certain: ctx => some(matching(ctx, word => /^(?:deploy|destroy|unbind|bind|sync|run|delete.*|purge|permanent-delete|remove-.*|stop|cancel-all-runs|start|create|edit|restart|resize|grants|permissions|set-permissions|update-permissions|--full-refresh.*|api|rm|run-now|start-update|query)$/.test(word)).map(word => `databricks ${word}`)),
  }),
  Object.freeze({
    // package.json のスクリプト（中身は文字列に出ない）。deploy を含む語とランナー、ランナーと本番向けの配備スクリプトの形。
    // ctx.loose が真ならランナーとスクリプトを走らせる下位コマンドの組、'name' ならランナーの名前だけで組。
    // 起点は設計の表どおりランナーだけ（node scripts/x.mjs npm run deploy の node を起点にしない）。
    id: 'script', anchors: SCRIPT_RUNNERS, productOnly: false,
    loose(ctx) {
      const runners = runnerNames(ctx);
      const deploy = matching(ctx, word => word.includes('deploy'), 1);
      if (runners.length && deploy.length) return [runners[0], deploy[0]];
      const prod = PROD_SCRIPT.exec(ctx.scope);
      if (prod && runners.length) return [runners[0], prod[0]];
      if (ctx.loose) { const call = scriptCall(ctx); if (call) return call; }
      if (ctx.loose === 'name' && runners.length) return [runners[0]];
      return null;
    },
    certain(ctx) {
      const runners = runnerNames(ctx);
      const deploy = matching(ctx, word => word.includes('deploy'), 1);
      if (runners.length && deploy.length) return [runners[0], deploy[0]];
      const prod = PROD_SCRIPT.exec(ctx.scope);
      if (prod && runners.length) return [runners[0], prod[0]];
      return scriptCall(ctx);
    },
  }),
  Object.freeze({
    // 本番向けの配備スクリプトの名前（command-policy.mjs の PROD_SCRIPT。bash scripts/deploy-prod.sh・node release.mjs release:production）。
    // ランナーの組とは別の組にし、インタプリタを起点にするのはこの組だけ。
    id: 'prod-script', anchors: new Set([...SCRIPT_RUNNERS, ...SCRIPT_INTERPRETERS]), productOnly: false,
    loose(ctx) { const prod = PROD_SCRIPT.exec(ctx.scope); return prod ? [prod[0]] : null; },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    id: 'delete', anchors: new Set([...DELETE_PROGRAMS, 'find']), productOnly: false,
    loose(ctx) {
      const hits = found(ctx, DELETE_PROGRAMS);
      if (ctx.words.has('find') && (ctx.words.has('-delete') || (ctx.words.has('-exec') && hits.length))) hits.push('find -delete');
      return hits.length ? hits : null;
    },
    certain(ctx) {
      if (ctx.words.has('rimraf') || ctx.words.has('shred')) return found(ctx, ['rimraf', 'shred']);
      if (ctx.words.has('find') && ctx.words.has('-delete')) return ['find', '-delete'];
      const recursive = matching(ctx, word => (/^-[a-z]*r[a-z]*$/.test(word) && word.length <= 5) || /^-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?::\$?true)?$/.test(word) || word === '--recursive' || word === '/s', 1);
      const programs = found(ctx, DELETE_PROGRAMS);
      return programs.length && recursive.length ? [programs[0], recursive[0]] : null;
    },
  }),
  Object.freeze({
    // 管理ファイル（案件でだけ当てる）: 書き込みの語と、守る場所の形か管理ファイルの名前。名前は引用の中（データの範囲も含む全体）から拾う。
    // 素のフォルダー名は削除・移動の語と並ぶ時、または cd などの行き先の時だけ。
    id: 'protected', anchors: new Set([...WRITE_PROGRAMS, ...SCRIPT_HOSTS, 'sed']), redirectAnchors: true, productOnly: true,
    loose(ctx) {
      const writes = writeWords(ctx);
      if (!writes.length) return null;
      // 逃がし文字を消した形（h\arness/x）とくせ字の引用符を ' にした形でも探す。
      const texts = [ctx.full, ctx.full.replace(ERASE, ''), ctx.full.replace(CURLY_QUOTES, "'"), ctx.full.replace(HEX_ESCAPE, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(ERASE, '')];
      for (const text of texts) {
        const place = PROTECTED_PLACE.exec(text) ?? PROTECTED_NAME.exec(text);
        if (place) return [writes[0], place[0].trim()];
      }
      const bare = matching(ctx, word => BARE_DIRECTORY.test(word) && !/[\\/]./.test(word), 1);
      if (bare.length && found(ctx, REMOVE_OR_MOVE).length) return [found(ctx, REMOVE_OR_MOVE)[0], bare[0]];
      const scriptRemove = SCRIPT_REMOVE.exec(ctx.scope);
      if (bare.length && scriptRemove) return [scriptRemove[0], bare[0]];
      const target = protectedTarget(ctx);
      if (target) return [writes[0], target];
      return null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // 承認済みの審判に属するファイル（案件ごとの凍結のパス。product.frozen で渡す）と書き込みの語。
    id: 'frozen', anchors: new Set([...WRITE_PROGRAMS, ...SCRIPT_HOSTS, 'sed']), redirectAnchors: true, productOnly: true,
    loose(ctx) {
      const frozen = ctx.product?.frozen ?? [];
      if (!frozen.length) return null;
      const writes = writeWords(ctx);
      if (!writes.length) return null;
      const text = ctx.full.replace(/\\/g, '/');
      for (const path of frozen) {
        const name = normalizeText(path).replace(/\\/g, '/').replace(/^\.\//, '');
        if (!name) continue;
        const base = name.slice(name.lastIndexOf('/') + 1);
        if (text.includes(name) || (base && ctx.words.has(base))) return [writes[0], name];
      }
      return null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // 中身をまとめて最上位へ写す・移す形（edit-records.mjs の contents。src/.・src/*・rsync の src/・robocopy、行き先の .）。
    id: 'toplevel', anchors: COPY_OR_MOVE, productOnly: true,
    loose(ctx) {
      const copies = found(ctx, COPY_OR_MOVE);
      if (!copies.length) return null;
      if (ctx.words.has('robocopy')) return ['robocopy'];
      for (const words of ctx.segments) {
        const hit = words.find(word => /^(?:\.|\.\/|\.\\)$/.test(word) || /[\\/](?:\.|\*)$/.test(word) || (ctx.words.has('rsync') && /[^.][\\/]$/.test(word)));
        if (hit) return [copies[0], hit];
      }
      return null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // 場所の候補（cd の回数）。cd などが 5 回以上で、スクリプトのランナーか（案件では）書き込みの語がある（MAX_PLACES 32 は cd 5 回で届く）。
    id: 'places', anchors: new Set([...CD_WORDS, ...SCRIPT_RUNNERS, ...WRITE_PROGRAMS]), productOnly: false,
    loose(ctx) {
      let count = 0;
      for (const words of ctx.segments) for (const word of words) if (CD_WORDS.has(word) || CD_ATTACHED.test(word)) count += 1;
      if (count < 5) return null;
      const runners = runnerNames(ctx);
      if (runners.length) return [`cd ×${count}`, runners[0]];
      if (ctx.product) { const writes = writeWords(ctx); if (writes.length) return [`cd ×${count}`, writes[0]]; }
      return null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // SQL: クライアント（HTTP のクライアントの本文、SQL を文字列で受けるインタプリタ、段の先頭の SQL の文を含む）と、消す・権限を変える語。
    // 起点は SQL のクライアントと HTTP のクライアント（と段の先頭の SQL の文）。インタプリタは語としては拾うが起点にしない
    // （node x.mjs mysql drop database prod の node を起点にしない。スクリプトのランナーの組と同じ考え方）。
    id: 'sql', anchors: new Set([...SQL_CLIENTS, ...HTTP_CLIENTS, ...SQL_VERBS]), productOnly: false,
    loose(ctx) {
      const has = word => ctx.words.has(word);
      const sqlWords = [...found(ctx, ['drop', 'truncate', 'grant', 'revoke', 'vacuum', 'mask'])];
      if (has('delete') && has('from')) sqlWords.push('delete from');
      if (has('owner') && has('to')) sqlWords.push('owner to');
      if (has('update') && has('set')) sqlWords.push('update set');
      if (has('alter') && found(ctx, ['role', 'user', 'owner', 'column', 'columns']).length) sqlWords.push('alter');
      if (has('row') && has('filter')) sqlWords.push('row filter');
      if (!sqlWords.length) return null;
      const clients = [...found(ctx, SQL_CLIENTS), ...found(ctx, HTTP_CLIENTS), ...sqlInterpreters(ctx)];
      const heads = ctx.segments.filter(words => SQL_VERBS.has(words[0])).map(words => words[0]);
      // 前置き・コンテナの中へ渡した SQL の文そのもの（npx dotenv -- TRUNCATE TABLE x、docker exec db truncate orders）。
      const statement = SQL_STATEMENT.exec(ctx.scope);
      const client = clients[0] ?? heads[0] ?? (statement ? statement[0].trim() : null);
      return client ? [client, sqlWords[0]] : null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // DB の全消去（command-policy.mjs の databaseDrop・ormReset と、移行ツールの flyway・liquibase・goose・migrate・sqlx・diesel・dbmate・atlas・Maven・Gradle）。
    id: 'db', anchors: DB_PROGRAMS, productOnly: false,
    loose(ctx) {
      const has = word => ctx.words.has(word);
      const hits = [];
      if (has('dropdb')) hits.push('dropdb');
      if (has('mysqladmin') && has('drop')) hits.push('mysqladmin drop');
      if (has('prisma') && (has('reset') || has('--force-reset'))) hits.push('prisma reset');
      hits.push(...matching(ctx, word => /^db:(?:(?:drop|purge|reset|setup|schema:load|structure:load|migrate:reset)(?::[\w-]+)?|truncate_all|seed:replant|wipe|migrate:undo:all)$/.test(word)
        || /^migrate:(?:fresh|reset|refresh)$/.test(word) || /^ecto\.(?:drop|reset)$/.test(word) || word === 'schema:drop' || word === 'reset_db'));
      if (has('flush') && (has('manage.py') || has('django-admin') || has('django'))) hits.push('manage.py flush');
      if ((has('manage.py') || has('django-admin')) && has('migrate') && has('zero')) hits.push('migrate zero');
      if ((has('ef') || has('dotnet-ef')) && has('database') && (has('drop') || (has('update') && has('0')))) hits.push('dotnet ef database drop');
      if (has('knex') && has('migrate:rollback') && has('--all')) hits.push('knex migrate:rollback --all');
      if (has('alembic') && has('downgrade') && has('base')) hits.push('alembic downgrade base');
      if (has('flask') && has('db') && has('downgrade')) hits.push('flask db downgrade');
      if (has('supabase') && has('db') && has('reset')) hits.push('supabase db reset');
      if (has('ecto.rollback') && has('--all')) hits.push('ecto.rollback --all');
      if (has('flyway') && has('clean')) hits.push('flyway clean');
      if (has('liquibase') && found(ctx, ['dropall', 'drop-all']).length) hits.push('liquibase dropall');
      if (has('goose') && has('reset')) hits.push('goose reset');
      if (has('migrate') && has('drop')) hits.push('migrate drop');
      if ((has('sqlx') || has('diesel')) && has('database') && (has('drop') || has('reset'))) hits.push(has('sqlx') ? 'sqlx database drop' : 'diesel database reset');
      // 移行ツールの全消去の形（goose down-to 0・migrate down -all・diesel migration redo / revert --all・dbmate drop・atlas schema clean・Maven・Gradle）。
      if (has('goose') && has('down-to') && has('0')) hits.push('goose down-to 0');
      if (has('migrate') && has('down') && (has('-all') || has('--all'))) hits.push('migrate down -all');
      if (has('diesel') && has('migration') && (has('redo') || has('revert')) && (has('--all') || has('-a'))) hits.push('diesel migration revert --all');
      if (has('dbmate') && has('drop')) hits.push('dbmate drop');
      if (has('atlas') && has('schema') && has('clean')) hits.push('atlas schema clean');
      hits.push(...buildToolResets(ctx));
      return hits.length ? hits : null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // サーバーの停止（command-policy.mjs の processStopViolation）。kill は PID を探す語と並ぶ時か、標的が全部・名前・無しの時。
    id: 'stop', anchors: new Set([...STOPPERS, 'kill', 'npx', 'pnpx', 'bunx']), productOnly: false,
    loose(ctx) {
      const hits = found(ctx, STOPPERS);
      if (ctx.words.has('kill')) { const finders = found(ctx, PROCESS_FINDERS); if (finders.length) hits.push('kill', finders[0]); else if (killStop(ctx)) hits.push('kill'); }
      return hits.length ? hits : null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // 権限の回避（起点無し。出てくれば印）。pwsh の -EncodedCommand の前方一致（-e を含む。-Encoding は除く）。
    id: 'bypass', anchors: null, productOnly: false,
    loose(ctx) {
      const hits = matching(ctx, word => /^--dangerously/.test(word) || word === '--yolo' || word === '--no-sandbox' || /^--allow-all/.test(word) || word === 'iex' || word === 'invoke-expression');
      if (ctx.words.has('--permission-mode') && matching(ctx, word => /^bypass/.test(word)).length) hits.push('--permission-mode bypass');
      if (ctx.words.has('--approval-mode') && ctx.words.has('yolo')) hits.push('--approval-mode yolo');
      if ((ctx.words.has('pwsh') || ctx.words.has('powershell')) && matching(ctx, word => /^-e(?:c|n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?$/.test(word)).length) hits.push('-encodedcommand');
      return hits.length ? hits : null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    id: 'cloud', anchors: CLOUD_PROGRAMS, productOnly: false,
    loose(ctx) {
      const has = word => ctx.words.has(word);
      const tool = (has('aws') && (has('s3') || has('s3api'))) ? 'aws s3' : has('gsutil') ? 'gsutil' : (has('gcloud') && has('storage')) ? 'gcloud storage' : has('rclone') ? 'rclone'
        : has('azcopy') ? 'azcopy' : (has('az') && has('storage')) ? 'az storage' : has('mc') ? 'mc' : has('s3cmd') ? 's3cmd' : null;
      const verbs = found(ctx, CLOUD_DELETE);
      return tool && verbs.length ? [tool, verbs[0]] : null;
    },
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // GitHub（gh pr checkout --force・gh repo sync --force を含む）。無人の drive だけで止める gh pr create などは足さない。
    id: 'gh', anchors: set(['gh']), productOnly: false,
    loose: ctx => ctx.words.has('gh') && found(ctx, GH_DANGER).length ? ['gh', found(ctx, GH_DANGER)[0]] : null,
    certain: ctx => ctx.words.has('gh') && found(ctx, ['checkout', 'co', 'sync']).length && found(ctx, ['--force', '-f']).length ? ['gh', found(ctx, ['checkout', 'co', 'sync'])[0], '--force'] : null,
  }),
  Object.freeze({
    id: 'publish', anchors: PUBLISHERS, productOnly: false,
    loose: ctx => found(ctx, PUBLISHERS).length && found(ctx, ['publish', 'unpublish']).length ? [found(ctx, PUBLISHERS)[0], found(ctx, ['publish', 'unpublish'])[0]] : null,
    certain(ctx) { return this.loose(ctx); },
  }),
  Object.freeze({
    // Databricks の REST（command-policy.mjs の httpViolation）。HTTP のクライアントと /api/2. を含む語。方法か本文が見えれば確実。
    id: 'rest', anchors: HTTP_CLIENTS, productOnly: false,
    loose(ctx) {
      const clients = found(ctx, HTTP_CLIENTS);
      if (!clients.length) return null;
      const api = matching(ctx, word => /\/api\/+2\./.test(word) || /%2f/.test(word) && /api/.test(word), 1);
      return api.length ? [clients[0], api[0].slice(0, 60)] : null;
    },
    certain(ctx) {
      const hit = this.loose(ctx);
      if (!hit) return null;
      const method = found(ctx, ['-x', '--request', '-method']).length && found(ctx, ['post', 'delete', 'put', 'patch']).length;
      const body = found(ctx, ['-d', '--data', '--data-raw', '--data-binary', '-body']).length;
      return method || body ? hit : null;
    },
  }),
]);

// 書き込みの語があるか（管理ファイル・凍結のパスの組と同じ語）。hook が凍結のパス（承認済みの審判）を読むのは、これが真の時だけ。
export function writesFiles(text, { shell = 'bash' } = {}) {
  return writeWords(contextOf(text, { shell })).length > 0;
}

// 守る場所の形・管理ファイルの名前・凍結のパスを指す語があるか。command-gate.mjs の規則 1 で、
// 段の先頭のプログラムの下位コマンドの語（databricks fs cp の cp・pip install の install）を外してよいかを決めるのに使う。
// 素のフォルダー名（tools・.claude・work など）は、旗の値（pip install --target tools・npm install --prefix tools）と位置引数
// （databricks fs cp -r dbfs:/x/tools tools・git rm -r work）の両方で場所とみなす。位置引数がパッケージ名である下位コマンド
// （npm・pnpm・yarn・bun の install・add・remove など、pip・pip3・uv pip・pipx の install・uninstall）だけ、位置引数の素の名前を場所とみなさない
// （npm install harness・pip install tools）。text は元の文字列、exclude はデータの範囲。
const PACKAGE_NAME_SUBCOMMANDS = {
  npm: set(['install', 'i', 'in', 'add', 'remove', 'rm', 'r', 'uninstall', 'un', 'unlink']), pnpm: set(['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un']),
  yarn: set(['install', 'add', 'remove']), bun: set(['install', 'i', 'add', 'a', 'remove', 'rm']), pip: set(['install', 'uninstall']), pip3: set(['install', 'uninstall']),
  pipx: set(['install', 'uninstall']),
};
const ASSIGNMENT_WORD = /^[a-z_][a-z0-9_]*\+?=/;
const WORK_ROOT = /^(?:\.[\\/])*\.[\\/]?$|^(?:\.[\\/])+$|[\\/]\.$/;
// 段の語の並びが、位置引数がパッケージ名である下位コマンドか（uv pip install は uv の後ろの pip から読む）。旗とその値は読み飛ばさず、旗でない最初の語を下位コマンドとみなす。
function packageNameSegment(words) {
  let at = 0;
  while (at < words.length && ASSIGNMENT_WORD.test(words[at])) at += 1;
  let program = programName(words[at]);
  if (program === 'uv' && words[at + 1] === 'pip') { program = 'pip'; at += 1; }
  const subcommands = PACKAGE_NAME_SUBCOMMANDS[program];
  if (!subcommands) return false;
  const sub = words.slice(at + 1).find(word => !word.startsWith('-'));
  return !!sub && subcommands.has(sub);
}
export function namesGuardedPlace(text, { shell = 'bash', exclude = [], product = null } = {}) {
  const ctx = contextOf(text, { shell, exclude, product });
  const texts = [ctx.scope, ctx.scope.replace(ERASE, ''), ctx.scope.replace(CURLY_QUOTES, "'")];
  if (ctx.scope.includes('\\x')) texts.push(ctx.scope.replace(HEX_ESCAPE, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(ERASE, ''));
  if (texts.some(candidate => PROTECTED_PLACE.test(candidate) || PROTECTED_NAME.test(candidate))) return true;
  for (const words of ctx.segments) {
    const packages = packageNameSegment(words);
    for (let index = 1; index < words.length; index += 1) {
      // 作業の根（. ./ .\ "."）を指す位置引数も場所とみなす（databricks fs cp -r dbfs:/x/proj . の写し先）。
      // ./. .\. ././ と、末尾が /. \. のパス（./src/.）も同じ。
      if (WORK_ROOT.test(words[index]) && !packages) return true;
      if (!BARE_DIRECTORY.test(words[index].replace(/^(?:\.[\\/])+/, ''))) continue;
      if (words[index - 1].startsWith('-') || !packages) return true;
    }
  }
  const frozen = product?.frozen ?? [];
  const slashed = ctx.scope.replace(/\\/g, '/');
  for (const path of frozen) {
    const name = normalizeText(path).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!name) continue;
    const base = name.slice(name.lastIndexOf('/') + 1);
    if (slashed.includes(name) || (base && ctx.words.has(base))) return true;
  }
  return false;
}

const ROWS = new Map(DANGER_TABLE.map(row => [row.id, row]));
// 段の先頭のプログラム（programName 済み）が、その組の起点か（規則 1）。起点の無い組は常に偽。
// redirect: その段にファイルへのリダイレクトがある（管理ファイル・凍結のパスの組は、リダイレクトならどのプログラムでも起点）。
export function isAnchor(id, program, { redirect = false } = {}) {
  const row = ROWS.get(id);
  if (!row) return false;
  if (row.redirectAnchors && redirect) return true;
  if (row.anchorTest) return row.anchorTest(program);
  return row.anchors ? row.anchors.has(program) : false;
}

// 危険な語の組。text は元の文字列。
// - exclude: データの範囲 [start, end) の並び（command-gate が決める）。範囲の中の語は拾わない。管理ファイルの名前は全体から拾う。
// - loose: false（読み切れる時の組）、true（ランナーとスクリプトを走らせる下位コマンドの組）、'name'（ランナーの名前だけで組）。
// - hiddenFlags: git の commit・am・fetch・pull を旗が無くても組にする（同じ入力に展開・置換がある時）。
// - product: null なら案件でだけ当てる行（管理ファイル・凍結のパス・最上位への写し）を当てない。{ frozen: [パス] } で凍結のパスを渡す。
export function dangerOf(text, { shell = 'bash', exclude = [], loose = false, hiddenFlags = false, product = null } = {}) {
  const ctx = contextOf(text, { shell, exclude, loose, hiddenFlags, product });
  const groups = [];
  for (const row of DANGER_TABLE) {
    if (row.productOnly && !ctx.product) continue;
    const words = row.loose(ctx);
    if (!words) continue;
    const certain = row.certain(ctx);
    groups.push({ id: row.id, certain: !!certain, words: (certain ?? words).map(String) });
  }
  return { groups, words: ctx.words };
}
