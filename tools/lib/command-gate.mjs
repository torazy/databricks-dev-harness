// hook の関門のモジュール（部分 2。印と判定）。
// 判定の手順（gateOf）:
// 1. 大きさの検査（sizeOf）。上限 LIMITS を超えたら細かい判定をせず、1 回の走査で危険な語の組だけを見る。確実な組があれば対話でも deny、
//    それ以外は対話では ask・無人では deny（理由: 長すぎて判定できない。分けて実行する）。
// 2. 読み切れない印（scanCommand）。文字列を 1 回走査して段・語・引用・リダイレクト・ヒアドキュメントを分け、読み切れる範囲の外の書き方に印を付ける。
//    規則 1（危険な語の組が出てくる段の先頭が、その組の起点のプログラムでない）と規則 2（データの位置に無い、空白を含む引用の中に危険な語の組がある）も印にする。
// 3. 危険な語の組（danger-words.mjs の dangerOf）。データの位置（文言の旗の値・表示と検索の道具の引数・実行しない受け手へのヒアドキュメントの本文）は語を拾わない。
//    組と印がどちらもあれば、対話では ask、無人では deny。どちらかが無ければ none（今の細かい判定に任せる）。
// 今の細かい判定（command-policy.mjs・edit-records.mjs）は変えない。
// hook（hook-policy.mjs）は、この関門と今の細かい判定の両方をかけて厳しい方を採る。上限の外でも、関門が deny でなければ細かい判定を締め切り付きで走らせる
// （ここで「細かい判定をしない」のは、この関門の判定の中の話）。
import { BUN_BUILTIN, DATABRICKS_COMMANDS, NPM_SCRIPT_SUBCOMMANDS, PNPM_BUILTIN, RUNNER_EXEC_SUBCOMMANDS, SCRIPT_FILE, WRITE_PROGRAMS, YARN_BUILTIN, dangerOf, databricksInvoked, gitConfigWrite, isAnchor, namesGuardedPlace, nodeRunAt } from './danger-words.mjs';
import { programName } from './shell-parse.mjs';

// ---- 大きさの上限 ----
// 値の根拠（試験 tests/command-gate.test.mjs に数値で書く）:
// - chars 20000: 日常のコマンドは数百字。5 万段のパス・閉じていない { 4 万個・echo a を 50 万語を受ける。
// - segments 200: cd と touch 300 組（今の判定で 4.2 秒）を受ける。cd と touch 100 組で今の判定は約 0.5 秒。
// - wordsPerSegment 150: 写し先を 300 並べた Copy-Item（今の判定で 36 秒）を受ける。
// - cds 32: command-policy.mjs の MAX_PLACES（場所の候補 32）と同じ。
// - openers 256: ( { の数。入れ子の読み分け（shell-parse.mjs の深さ 6 まで）が重くなる入力を受ける。
// 次の 2 つの値は、上限のすぐ内側の悪い入力で hook 全体（一時のコピーを起動）がこの PC で 2.5 秒以内になるよう実測で決めた（
// 実測と試験は tests/hook-gate.test.mjs）。今の細かい判定（edit-records.mjs）は書き込み先ごとに場所を調べ、写し元×写し先（PowerShell の Copy-Item の
// -Destination を並べた形で 1 段 150 語の内側でも 2 秒、7 段で 21.5 秒）と場所の候補（cd a | cd b … で最大 32）の積で時間が延びる。
// - words 300: 段をまたいだ語の合計。写す・移す道具の段では、カンマの並び（PowerShell の a,b,c、波括弧の x{a,b,c}、引用の中も）の要素も語に数える
//   （wordsPerSegment も同じ数え方）。
// - targets 1500: 書き込み先の数の見積もり（場所の候補 2^cd の回数（32 まで）×段ごとの「語×写し先の旗の数」の和。写し先の旗は写す・移す道具の段だけ）。
export const LIMITS = Object.freeze({ chars: 20000, segments: 200, wordsPerSegment: 150, cds: 32, openers: 256, words: 300, targets: 1500 });

// 読み切れない印の名前（規則 1・2 も印）。
export const MARKS = Object.freeze({
  expansion: '置換・展開', nesting: '入れ子・ブロック', control: '制御の構文', wrapper: '前置き・別のシェルへの受け渡し', inline: 'インタプリタへの文字列',
  heredoc: 'ヒアドキュメント', config: '実行を設定する書き方', runner: 'ランナーの実行', place: '場所の変化が確定しない', assignment: '一覧に無い代入の前置き',
  background: '単独の &', escape: '逃がし文字', cmd: 'cmd の特別な書き方', drift: '文字の揺れ', quote: "閉じていない引用・$'…'", remote: '遠い場所を指すパス',
  comment: 'コメント', verbatim: 'PowerShell の --%（行末まで生の文字列）',
  rule1: '危険な語が段の先頭のプログラムの外にある（規則 1）', rule2: 'データでない引用の中に危険な語がある（規則 2）',
});

// 代入の前置きの閉じた一覧。
export const SAFE_ASSIGNMENTS = new Set(['PYTHONIOENCODING', 'PYTHONUTF8', 'PYTHONUNBUFFERED', 'NODE_ENV', 'CI', 'FORCE_COLOR', 'NO_COLOR', 'TZ', 'LANG', 'LC_ALL', 'DEBUG', 'TERM', 'COLUMNS', 'LINES']);
const PLAIN_VALUE = /^[\w.,:/@%+-]*$/;

// 文言の旗（データの位置）。下位コマンドごとに閉じる。- で始まる値はデータにしない。
const GIT_MESSAGE_SUBCOMMANDS = new Set(['commit', 'tag', 'merge', 'notes', 'stash']);
const GIT_MESSAGE_FLAGS = new Set(['-m', '--message']);
const GH_MESSAGE_SUBCOMMANDS = new Set(['pr', 'issue', 'release']);
const GH_MESSAGE_FLAGS = new Set(['--title', '--body']);
export const MESSAGE_FLAGS = new Set(['-m', '--message', '--title', '--body', '--note', '--summary', '--description', '--next', '--quote', '--subject', '--comment', '--reason']);
// 文言の旗の持ち主のインタプリタ（列挙しきり）。第 1 引数が実行するファイル（拡張子かパス）の時だけ。
export const MESSAGE_INTERPRETERS = new Set(['node', 'python', 'python3', 'py', 'deno', 'bun']);
const GIT_GLOBAL_VALUED = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env|--attr-source|--shallow-file)$/;

// 道具と旗の閉じた一覧（表示・検索の道具とパイプの受け手で共通）。旗の種類: plain（値を取らない）、num（次の語が数）、value（次の語が値）、names（次の語が名前）。
const flagTable = rules => flag => { for (const [test, kind] of rules) if (test.test(flag)) return kind; return null; };
const GREP = flagTable([[/^-[nivEFrRlLcowxhHqs]+$/, 'plain'], [/^-[ABCm]$/, 'num'], [/^-[ABCm]\d+$/, 'plain'], [/^-e$/, 'value'], [/^--color(?:=\w+)?$/, 'plain'], [/^--(?:include|exclude|exclude-dir)=./, 'plain']]);
const PS = rules => { const table = flagTable(rules); return flag => table(flag.toLowerCase()); };
export const TOOLS = Object.freeze({
  grep: GREP, egrep: GREP, fgrep: GREP,
  rg: flagTable([[/^-[nivFlcowS]+$/, 'plain'], [/^-[ABC]$/, 'num'], [/^-[ABC]\d+$/, 'plain'], [/^-[gte]$/, 'value'], [/^--(?:hidden|no-ignore)$/, 'plain'], [/^--(?:glob|type)=./, 'plain']]),
  findstr: flagTable([[/^\/[nivsr]$/i, 'plain'], [/^\/c:./i, 'plain']]),
  'select-string': PS([[/^-(?:pattern|path)$/, 'value'], [/^-(?:simplematch|casesensitive|notmatch|list|quiet)$/, 'plain'], [/^-context$/, 'num']]),
  echo: flagTable([[/^-[ne]+$/, 'plain']]),
  printf: flagTable([]), 'write-output': flagTable([]), 'out-null': flagTable([]),
  'write-host': PS([[/^-nonewline$/, 'plain'], [/^-foregroundcolor$/, 'value']]),
  head: flagTable([[/^-[nc]$/, 'num'], [/^-[nc]\d+$/, 'plain'], [/^-\d+$/, 'plain']]),
  tail: flagTable([[/^-[nc]$/, 'num'], [/^-[nc]\d+$/, 'plain'], [/^-\d+$/, 'plain']]),
  wc: flagTable([[/^-[lwcm]+$/, 'plain']]),
  sort: flagTable([[/^-[nruVh]+$/, 'plain'], [/^-[kt]$/, 'value'], [/^-[kt]./, 'plain']]),
  uniq: flagTable([[/^-[cdui]+$/, 'plain']]),
  cut: flagTable([[/^-[dfc]$/, 'value'], [/^-[dfc]./, 'plain']]),
  tr: flagTable([[/^-[dsc]+$/, 'plain']]),
  cat: flagTable([[/^-[nA]+$/, 'plain']]),
  sed: flagTable([[/^-[nEr]+$/, 'plain']]),
  jq: flagTable([[/^-[rcSeM]+$/, 'plain']]),
  'select-object': PS([[/^-(?:first|last|skip)$/, 'num'], [/^-(?:property|expandproperty)$/, 'names'], [/^-unique$/, 'plain']]),
  'measure-object': PS([[/^-(?:line|word|character)$/, 'plain']]),
  'sort-object': PS([[/^-(?:descending|unique)$/, 'plain'], [/^-property$/, 'names']]),
  'out-string': PS([[/^-width$/, 'num']]),
  'format-table': PS([[/^-(?:autosize|wrap)$/, 'plain'], [/^-property$/, 'names']]),
  'format-list': PS([[/^-property$/, 'names']]),
});
// 表示・検索の道具（引数がデータになる）。
export const DATA_TOOLS = new Set(['echo', 'printf', 'write-output', 'write-host', 'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string']);
// 位置引数が Property に結び付く PowerShell の道具（名前の形だけを許す）。
const PROPERTY_POSITIONAL = new Set(['select-object', 'sort-object', 'format-table', 'format-list', 'measure-object']);
// 道具の引数に、位置を問わず含まれれば一覧の外（置換・展開・ブロックの印）。
const UNSAFE_ARGUMENT = /[()$`@{}]|<\(|>\(/;
const NAMES = /^[A-Za-z0-9_.,*]+$/;
// ファイルへ書いた後に同じ入力で走ってよいプログラム（設計の出力の流れ）。cmd は今の場所を PATH より先に探すので組込みだけ。
const AFTER_WRITE = new Set(['ls', 'dir', 'echo', 'printf', 'test', 'true', 'false', 'pwd']);
const CMD_BUILTIN_AFTER_WRITE = new Set(['dir', 'echo', 'type']);
const NULL_TARGET = /^(?:\/dev\/null|\$null|nul|&\d+|&-)$/i;
// 引数のファイルへ書く道具（リダイレクトと同じく、書いた後に走るプログラムを出力の流れで見る）。
// tee（PowerShell では Tee-Object の別名）の位置引数（旗の -a などを除く）、Tee-Object・Out-File・Set-Content・Add-Content の -FilePath・-Path・-LiteralPath と位置引数。
const FILE_ARGUMENT_WRITERS = new Set(['tee', 'tee-object', 'out-file', 'set-content', 'sc', 'add-content', 'ac']);
// git の --output（log・show・diff など）と、format-patch・diff・log・show の -o もファイルへの書き込みに数える（
// git log -1 --format=%B --output=x.sh で文言の旗の値をファイルへ書ける）。git commit の -o（--only）は書き込みではない。
const GIT_OUTPUT_SUBCOMMANDS = new Set(['format-patch', 'diff', 'log', 'show']);
function gitOutputWrite(segment) {
  if (segment.program !== 'git') return false;
  const values = (segment.args ?? []).map(arg => arg.value);
  const output = values.findIndex(value => /^--output(?:=|$)/.test(value));
  if (output >= 0) { const target = values[output].includes('=') ? values[output].slice(values[output].indexOf('=') + 1) : values[output + 1] ?? ''; if (!NULL_TARGET.test(target)) return true; }
  // 下位コマンドは全体の旗（-C . など値を取る旗の値を含む）を読み飛ばした先（git -C . log -o x.js）。
  let at = 0;
  while (at < values.length && values[at].startsWith('-')) at += GIT_GLOBAL_VALUED.test(values[at]) ? 2 : 1;
  const sub = (values[at] ?? '').toLowerCase();
  return GIT_OUTPUT_SUBCOMMANDS.has(sub) && values.some(value => /^-o./.test(value) || value === '-o');
}
// 写す・移す・名前を変える道具（行き先のファイルへ書く。cp .git/COMMIT_EDITMSG x.js && node x.js で文言の旗の値を実行できる）。
const COPY_WRITERS = new Set(['cp', 'mv', 'install', 'dd', 'ln', 'copy-item', 'cpi', 'copy', 'move-item', 'mi', 'move', 'xcopy', 'robocopy', 'rename-item', 'rni', 'ren', 'rename']);
const fileArgumentWrite = segment => ((FILE_ARGUMENT_WRITERS.has(segment.program) || COPY_WRITERS.has(segment.program))
  && (segment.args ?? []).some(arg => !arg.value.startsWith('-') && !NULL_TARGET.test(arg.value))) || gitOutputWrite(segment);
// git 自身が書くファイルの場所（.git/COMMIT_EDITMSG・MERGE_MSG・TAG_EDITMSG など。文言の旗の値がそのまま入る）。
// これを指す語・リダイレクトがある入力ではデータの位置を作らない（node .git/COMMIT_EDITMSG・node -r ./.git/COMMIT_EDITMSG）。
// .git だけの語（Join-Path .git COMMIT_EDITMSG・cd .git）も含む。.gitignore・.github は含まない。
// Windows は名前の末尾の . と空白を落とし（.git./COMMIT_EDITMSG は .git の中）、.git には 8.3 の短い名前（GIT~1）もある。
const GIT_DIRECTORY = /(?:^|[\\/=:'"])(?:\.git[. ]*|git~\d+)(?:[\\/]|$)/i;
// glob の文字（* ? [ ]）を含むパスの部分のうち .git に当たりうるもの（.gi?・.g*・.[g]it・*/COMMIT_EDITMSG の *）も .git の候補にする（
// node --env-file .gi?/COMMIT_EDITMSG）。bash の * は既定では . で始まる名前に当たらないが、PowerShell・dotglob では当たるので区別しない。
const GLOB_CHARACTER = /[*?[]/;
// 続く * は 1 つにまとめ、1 文字に当たる部分が .git の 4 文字より多ければ当たらない（長い **** や *?*?… で正規表現の後戻りを増やさない）。
function globMatchesGit(part) {
  let pattern = '', consuming = 0;
  for (let index = 0; index < part.length; index += 1) {
    const ch = part[index];
    if (ch === '*') { if (!pattern.endsWith('.*')) pattern += '.*'; continue; }
    consuming += 1;
    if (consuming > 4) return false;
    if (ch === '?') pattern += '.';
    else if (ch === '[') {
      const close = part.indexOf(']', index + 2);
      if (close < 0) { pattern += '\\['; continue; }
      const body = part.slice(index + 1, close).replace(/^[!^]/, '^').replace(/[\\\]]/g, '\\$&');
      pattern += `[${body}]`;
      index = close;
    } else pattern += ch.replace(/[.+(){}|^$\\]/g, '\\$&');
  }
  try { return new RegExp(`^${pattern}$`, 'i').test('.git'); } catch { return true; }
}
const gitCandidate = value => GIT_DIRECTORY.test(value) || (GLOB_CHARACTER.test(value) && value.split(/[\\/=:'"]/).some(part => GLOB_CHARACTER.test(part) && globMatchesGit(part)));
// 文言の旗の値（git commit -m ".git/hooks の rm -rf を直す"）は git が文言として受けるだけでパスとして読まないので、候補にしない。
function mentionsGitDirectory(segment) {
  const spans = segment.program ? messageSpans(segment) : [];
  return segment.words.some(word => !within(spans, word.start, word.end) && gitCandidate(word.value)) || segment.redirects.some(target => gitCandidate(target.value));
}
// 環境変数のファイルを読む旗（node・bun・deno の --env-file・--env-file-if-exists、deno の --env）。読んだ NODE_OPTIONS などで、ファイルの中身をコードとして
// 実行しうる（git commit -m "NODE_OPTIONS=--import=data:…" && node --env-file .git/COMMIT_EDITMSG x.mjs）。値の拡張子を問わず、
// どのプログラムの段でも、ファイルを実行しうる段に数える。
const ENV_FILE_FLAG = /^--env-file(?:-if-exists)?(?:=|$)/i;
const readsEnvFile = segment => segment.args.some(arg => ENV_FILE_FLAG.test(arg.value) || (segment.program === 'deno' && /^--env(?:=|$)/.test(arg.value)));
// ファイルを実行しうる段。データの位置の値（文言の旗の値など）はプログラム自身がファイルへ書けるので
// （git log --output・node tools/harness.mjs log が書く work/log/ の記録）、こういう段がある入力ではデータの位置を作らない（出力が外へ流れるとみなす）。
// - 前置き・別のシェル（bash・sh・source・.・pwsh -File・cmd /c・start など。WRAPPERS）。
// - Makefile などを読むランナーは、読むファイルを旗（make -f x.mk・just --justfile・task -t）で渡す時だけ（make test は数えない）。
// - パスか拡張子の付いたプログラムは、スクリプトの拡張子（./x.sh・x.bat・./x.ps1・./x.py）の時だけ。拡張子の無いもの・.exe（.venv/bin/pytest・./gradlew・
//   node_modules/.bin/vitest）は数えない（この入力で書いたものは書いた後の流れで、.git/ の中は上の GIT_DIRECTORY で受ける）。
// - インタプリタ（node・python・ruby・perl・bun・deno・php など）は、実行するファイルか -r・--require・--import で読み込むファイルが
//   ソースの拡張子でない時（node work/log/x.md・python x）。node --test tests/x.test.mjs・python -m pytest・bun test は数えない。
// - npx などパッケージを走らせる前置きは、引数にスクリプトの拡張子のパスがある時だけ（git commit -m "…" && npx vitest run・npx ./bin/check は数えない）。
const FILE_RUNNERS = new Set(['make', 'gmake', 'just', 'task', 'mise']);
const FILE_RUNNER_FLAG = /^(?:-f|--file|--makefile|--justfile|--taskfile|-t)(?:=|$)|^-f./;
const PACKAGE_EXEC = new Set(['npx', 'pnpx', 'bunx', 'uvx', 'pipx']);
const SCRIPT_EXTENSION = /\.(?:sh|bash|zsh|ksh|ps1|psm1|bat|cmd|js|mjs|cjs|ts|mts|cts|py|rb|pl|php)$/i;
const SOURCE_EXTENSION = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|py|pyw|rb|pl|pm|php)$/i;
const FILE_INTERPRETERS = new Set(['node', 'python', 'python3', 'py', 'ruby', 'perl', 'php', 'bun', 'deno']);
const LOAD_FLAG = /^(?:-r|--require|--import|--loader|--experimental-loader)$/;
const LOAD_ATTACHED = /^(?:--require|--import|--loader|--experimental-loader)=(.+)$/;
const INTERPRETER_VALUED = new Set(['-W', '-X', '--env-file', '--conditions', '-C', '--input-type', '--title']);
const PATH_LIKE = /[\\/.]/;
function interpreterRunsFile(segment) {
  const { program } = segment;
  const values = segment.args.map(arg => arg.value);
  const loads = file => !SOURCE_EXTENSION.test(file);
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (LOAD_FLAG.test(value)) { const file = values[index + 1] ?? ''; if (/^(?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(file) && loads(file)) return true; index += 1; continue; }
    const attached = LOAD_ATTACHED.exec(value);
    if (attached) { if (/^(?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(attached[1]) && loads(attached[1])) return true; continue; }
    // 文字列を渡す旗・モジュールを走らせる旗の後ろはファイルではない。
    if ((INTERPRETER_STRING[program] && INTERPRETER_STRING[program].test(value)) || value === '-m') return false;
    if (value.startsWith('-')) { if (INTERPRETER_VALUED.has(value)) index += 1; continue; }
    if ((program === 'bun' || program === 'deno') && value === 'run') continue;
    // bun・deno の第 1 引数は、パスか拡張子の付いた語の時だけファイル（bun test・deno task deploy は下位コマンド）。
    if ((program === 'bun' || program === 'deno') && !PATH_LIKE.test(value)) return false;
    return loads(value);
  }
  return false;
}
function executesFile(segment) {
  if (!segment.program) return false;
  const { program, args } = segment;
  if (readsEnvFile(segment)) return true;
  if (PACKAGE_EXEC.has(program)) return args.some(arg => PATH_LIKE.test(arg.value) && SCRIPT_EXTENSION.test(arg.value));
  if (WRAPPERS.has(program)) return true;
  if (FILE_RUNNERS.has(program)) return args.some(arg => FILE_RUNNER_FLAG.test(arg.value));
  // 引数が括弧・置換の中へ続く（node (Join-Path …)・node $(…)）なら、実行するファイルが見えないので数える。
  if (FILE_INTERPRETERS.has(program) && segment.bare) return OPENING_SEPARATORS.has(segment.sep) || interpreterRunsFile(segment);
  return !segment.bare && SCRIPT_EXTENSION.test(segment.words[segment.head].value);
}
const PLAIN_TARGET = /^[\w.\/\\: +,=@%~-]+$/;

// 前置き・別のシェルへの受け渡し（例の一覧。表に無い道具は規則 1・2 で印になる）。
const WRAPPERS = new Set(['sudo', 'doas', 'su', 'runas', 'env', 'xargs', 'eval', 'exec', 'time', 'nice', 'nohup', 'timeout', 'watch', 'ionice', 'strace', 'ltrace', 'busybox', 'stdbuf',
  'chroot', 'setsid', 'flock', 'script', 'unbuffer', 'chrt', 'taskset', 'nsenter', 'unshare', 'systemd-run', 'winpty', 'npx', 'pnpx', 'bunx', 'uvx', 'pipx',
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'pwsh', 'powershell', 'wsl', 'ssh', 'start', 'start-process', 'saps', 'invoke-expression', 'iex', 'invoke-command', 'icm',
  'start-job', 'sajb', 'start-threadjob', 'foreach-object', '%', 'where-object', '?', 'parallel', 'awk', 'gawk', 'concurrently', 'npm-run-all', 'run-p', 'run-s', 'nodemon',
  'watchexec', 'entr', 'source', '.', 'command', 'builtin', 'call', 'cross-env', 'cross-env-shell', 'dotenv']);
const INTERPRETER_STRING = {
  node: /^(?:-e|--eval|-p|--print|-)$/, bun: /^(?:-e|--eval|-p|--print)$/, deno: /^(?:eval|-)$/, python: /^(?:-c|-)$/, python3: /^(?:-c|-)$/, py: /^(?:-c|-)$/,
  ruby: /^-[a-z]*e$/, perl: /^-[a-zA-Z]*[eE]$/, php: /^-r$/,
};
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'select', 'function', 'foreach', 'switch', 'try', 'catch',
  'finally', 'trap', 'goto', 'setlocal', 'endlocal', 'begin', 'process', 'end', 'filter', 'workflow', 'in']);
const DECLARE = new Set(['export', 'declare', 'typeset', 'local', 'readonly', 'set', 'setx', 'set-item', 'si']);
const MONOREPO_RUNNERS = new Set(['turbo', 'nx', 'lerna', 'rush', 'rushx', 'moon', 'bazel', 'pants']);
const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
// スクリプト名より前に許す旗と、スクリプトを走らせる読み切れる下位コマンド。
const RUNNER_PLACE_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd']);
const RUNNER_PLAIN_FLAGS = new Set(['--silent', '-s', '--if-present', '--quiet', '-q']);
const READABLE_SCRIPT_SUBCOMMANDS = new Set(['run', 'run-script', 'start', 'test', 't', 'restart']);
const RUNNER_BUILTIN = { yarn: YARN_BUILTIN, pnpm: PNPM_BUILTIN, bun: BUN_BUILTIN };
const CD_VERBS = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']);
const POP_VERBS = new Set(['popd', 'pop-location']);
const PS_ONLY_CD = new Set(['set-location', 'sl', 'push-location', 'pop-location']);
const CD_ATTACHED = /^(?:cd|chdir)[.\\/,=;:]/i;
const MANIFEST = /(?:^|[\\/])(?:package\.json|pnpm-workspace\.yaml)$/i;

const CURLY_QUOTES = new Set([0x2018, 0x2019, 0x201A, 0x201B, 0x201C, 0x201D, 0x201E].map(code => String.fromCharCode(code)));
const hasCurly = text => { for (const ch of text) if (CURLY_QUOTES.has(ch)) return true; return false; };
const nonAscii = text => { for (let index = 0; index < text.length; index += 1) { const code = text.charCodeAt(index); if (code > 0x7e || (code < 0x20 && code !== 9 && code !== 10 && code !== 13)) return true; } return false; };

// ---- 大きさの検査 ----
// 文字数・段の数・1 段の語の数の最大・cd の回数・開き括弧の数を、字句の走査（lex）の結果から数える。
// 別の走査で数えると、コメント（bash の語の頭の #、PowerShell の # と <# … #>）・PowerShell の --%・cmd の行末で閉じる引用の読み方が lex とずれ、
// 上限の外の入力が上限の内側に見える（写し先の多い Copy-Item を Write-Output x #" の行で挟むと、細かい判定で 18.9 秒）。
// - 段は ; && || | & 改行で区切る（括弧と $( ) では区切らない）。1 段の語は語とリダイレクトの行き先の数（括弧の中も同じ段に数える）。
// - 引用の中とヒアドキュメントの本文は数えない。
// - コメントは 2 通りに読んで、それぞれの大きい方を取る: lex と同じ読み方（コメントの中も字句として読む）と、コメントを行末まで（<# は #> まで）
//   読み飛ばす読み方（細かい判定の shell-parse.mjs と PowerShell の読み方。コメントの後ろの引用符で次の行を引用の中に入れない）。
//   ヒアドキュメントも同じく、shell-parse.mjs が区切りと読まない形（<<\EOF など）では 2 つ目の読み方で本文を数える。
// - 2 つ目の読み方は引用も shell-parse.mjs と同じく読む（lex だけが引用の中と読むと、細かい判定が 74 秒かかった）:
//   PowerShell のくせ字の引用符（‘’‚‛ を '、“”„ を " と同じ類として開閉）と here-string（@' 改行 … 改行 '@）、cmd の ' の引用と改行で閉じない "、
//   bash の `…`（次の ` まで。中の引用符は引用にしない）・$$・二重引用の中の $( ) と `…`（引用の外として読む）・80 字の内に区切りの見えない <<。
// - 文字数が上限を超えたら、ほかは数えない（0）。長い入力で lex の走査をしない。
const CD_WORD = /^(?:cd|chdir|pushd|popd|set-location|sl|push-location|pop-location)$|^cd[.\\/,=;]/i;
const STATEMENT_SEPARATORS = new Set([';', '&&', '||', '|', '&', '\n']);
const OPENER_SEPARATORS = new Set(['(', '{', '$(']);
// カンマの並び（PowerShell の Copy-Item a,b,c x、波括弧の x{a,b,c}）の要素の数。細かい判定（edit-records.mjs の splitList と braces）は
// シェルと引用を問わずカンマで写し元を分け、写し先との組をすべて調べる（cp -t を 70 個と "x{f0,…,f999}" で 25〜39 秒）ので、引用の中のカンマも数える。
// 数えるのは写す・移す道具（COPY_VERBS）のある段だけ（countLexed）。
function commaElements(word) {
  let commas = 0;
  for (let index = word.value.indexOf(','); index >= 0; index = word.value.indexOf(',', index + 1)) commas += 1;
  return commas;
}
// 写し先を選ぶ旗（edit-records.mjs の targetsOf: -t・--target-directory と、PowerShell の -Destination・-DestinationPath の 3 文字以上の略記）。
// 同じ段に 2 つ以上あると、細かい判定は写し元×写し先の組をすべて調べる。
const DESTINATION_FLAG = /^(?:-t|--target-directory(?:=.*)?)$/;
const destinationFlag = value => {
  if (DESTINATION_FLAG.test(value)) return true;
  if (!value.startsWith('-')) return false;
  const name = value.replace(/^-+/, '').replace(/[:=].*$/, '').toLowerCase();
  return name.length >= 3 && ('destination'.startsWith(name) || 'destinationpath'.startsWith(name));
};
// 場所の候補の見積もり（cd ごとに、行き先へ移った場合と移れなかった場合で 2 倍。command-policy.mjs の MAX_PLACES 32 まで）。
const placesOf = cds => Math.min(32, 2 ** Math.min(cds, 5));
// 写す・移す道具（edit-records.mjs の targetsOf で placed() を呼ぶもの）。カンマの並びと写し先の旗は、これが同じ段にある時だけ数える
// （git commit -m "$(cat <<'EOF' … EOF)" の文言のカンマ・databricks -t dev の -t は数えない）。前置き（sudo cp）の後ろも段の中の語で見る。
const COPY_VERBS = new Set(['copy-item', 'cpi', 'move-item', 'mi', 'cp', 'copy', 'mv', 'move', 'install', 'ln', 'rsync', 'xcopy', 'robocopy']);
function countLexed({ all }, shell) {
  let segments = 1, words = 0, wordsPerSegment = 0, cds = 0, openers = 0, total = 0, destinations = 0, commas = 0, copying = false, weighted = 0;
  const close = () => {
    const count = words + (copying ? commas : 0);
    if (count > wordsPerSegment) wordsPerSegment = count;
    total += count;
    weighted += count * Math.max(1, copying ? destinations : 0);
    words = 0; destinations = 0; commas = 0; copying = false;
  };
  for (const segment of all) {
    words += segment.words.length + segment.redirects.length;
    for (const word of segment.words) {
      if (word.value.includes(',')) commas += commaElements(word);
      if (destinationFlag(word.value)) destinations += 1;
      if (!copying && COPY_VERBS.has(programName(word.value))) copying = true;
      if (CD_WORD.test(word.value)) cds += 1;
    }
    if (OPENER_SEPARATORS.has(segment.sep)) openers += 1;
    if (STATEMENT_SEPARATORS.has(segment.sep)) { segments += 1; close(); }
  }
  close();
  // targets: 細かい判定が調べる書き込み先の数の見積もり（場所の候補×段ごとの語×写し先の旗の数の和）。実測した時間の元。
  return { segments, wordsPerSegment, cds, openers, words: total, targets: placesOf(cds) * weighted };
}
function measure(text, shell) {
  const s = String(text ?? '');
  if (s.length > LIMITS.chars) return { size: { chars: s.length, segments: 0, wordsPerSegment: 0, cds: 0, openers: 0, words: 0, targets: 0 }, lexed: null };
  const lexed = lex(s, shell);
  const size = { chars: s.length, ...countLexed(lexed, shell) };
  if (lexed.sawDetailed) {
    const skipped = countLexed(lex(s, shell, { detailed: true }), shell);
    for (const key of Object.keys(skipped)) if (skipped[key] > size[key]) size[key] = skipped[key];
  }
  return { size, lexed };
}
export function sizeOf(text, { shell = 'bash' } = {}) {
  return measure(text, shell).size;
}
// 超えた上限の名前（無ければ null）。
export const limitOf = size => Object.keys(LIMITS).find(key => size[key] > LIMITS[key]) ?? null;

// ---- 字句の走査 ----
// 段: { start, end, words: [語], redirects: [{ op, value, raw }], heredocs: [本文], sep（後ろの区切り）, piped（| の受け手）}。
// 語: { value（引用・逃がしを解いた形）, raw, start, end, quoted, parts: [{ start, end, inner, spaced }] }。
const CAT_SUBSTITUTION = /\$\(\s*cat\s+<<-?\s*(['"])([A-Za-z_][\w-]*)\1[ \t]*\r?\n/y;
// detailed: 細かい判定（shell-parse.mjs）と同じく読む（大きさの検査の 2 つ目の読み方。判定には使わない）。コメントを行末まで（PowerShell の <# は #> まで）
//   読み飛ばし、shell-parse.mjs が読まない形の区切り（<<\EOF・<<E"OF" など）のヒアドキュメントは本文を読み飛ばさない。
// sawDetailed: 2 つの読み方がずれうる書き方を見た（コメントになりうる #。bash・cmd は語の頭の #、cmd の # は shell-parse.mjs がコメントとして読む。
//   PowerShell の <#。shell-parse.mjs が読まない形のヒアドキュメントの区切り）。
// shell-parse.mjs の読み方の引用符の類（quoteOf と同じ。PowerShell はくせ字も ' と " の類）。2 つ目の読み方だけで使う。
const PS_SINGLE = new Set(["'", '‘', '’', '‚', '‛']);
const PS_DOUBLE = new Set(['"', '“', '”', '„']);
const detailedQuoteOf = (ch, shell) => shell === 'powershell' ? (PS_SINGLE.has(ch) ? "'" : PS_DOUBLE.has(ch) ? '"' : null) : (ch === "'" || ch === '"' ? ch : null);
// shell-parse.mjs の HEREDOC_MARKER（<< の後ろ 80 字の内に区切りが見える時だけヒアドキュメント）。
const HEREDOC_WINDOW = /^<<-?[ \t]*(['"]?)([A-Za-z_][\w.-]*)\1/;
// 2 つの読み方がずれうる書き方（2 つ目の読み方を回す）。
// PowerShell・cmd の << も、shell-parse.mjs はシェルを問わずヒアドキュメントと読むので 2 つ目の読み方を回す（PowerShell の
// Write-Output <<EOF … ' … EOF と Copy-Item 300 組で、lex は ' の引用の中と見て 1 段 2 語、細かい判定は 48 秒かかった）。
const DETAILED_TRIGGER = { bash: /[`]|\$\$|<<|\$\(/, cmd: /['"]|<</, powershell: /[‘’‚‛“”„]|@['"]\r?\n|\$\(|<</ };
// bash の波括弧の展開（.{g,x}it・{1..3}）。展開した語が見えないので、ある入力ではデータの位置を作らない。
const BRACE_EXPANSION = /\{[^\s{}'"`;|&<>()]*(?:,|\.\.)[^\s{}'"`;|&<>()]*\}/y;
function lex(s, shell, { detailed = false } = {}) {
  const marks = new Set();
  const segments = [];
  let quotesClean = true, processSubstitution = false, sawDetailed = DETAILED_TRIGGER[shell]?.test(s) ?? false, braceExpansion = false;
  // 2 つ目の読み方の bash の `…` の中（tick）と、二重引用の中から入った `…`・$( ) の後に二重引用へ戻るか（tickResume・parens の '"$('）。
  let tick = false, tickResume = false;
  let segment = null, word = null, expect = null;
  const pending = [], parens = [];
  const open = (start, piped, previous) => { segment = { start, end: start, words: [], redirects: [], heredocs: [], sep: null, piped, previous }; segments.push(segment); };
  open(0, false, null);
  const startWord = at => { if (!word) word = { value: '', raw: '', start: at, end: at, quoted: false, escaped: false, parts: [] }; return word; };
  const finishWord = at => {
    if (!word) return;
    word.end = at;
    word.raw = s.slice(word.start, at);
    // shell-parse.mjs が読むヒアドキュメントの区切りの形（<<EOF・<<'EOF'・<<"EOF"）。<<\EOF・<<E"OF" などは細かい判定では本文を読み飛ばさない。
    const plainDelimiter = expect?.kind === 'heredoc' && /^(['"]?)[A-Za-z_][\w.-]*\1$/.test(word.raw);
    if (expect?.kind === 'heredoc' && !plainDelimiter) sawDetailed = true;
    if (expect?.kind === 'heredoc' && detailed && !plainDelimiter) segment.words.push(word);
    else if (expect?.kind === 'heredoc') {
      const body = { delimiter: word.value, quoted: word.quoted || word.escaped, strip: expect.strip, start: 0, end: 0, closed: false, segment, depth: depthOf() };
      pending.push(body);
      segment.heredocs.push(body);
    } else if (expect?.kind === 'redirect') segment.redirects.push({ op: expect.op, value: word.value, raw: word.raw });
    else segment.words.push(word);
    expect = null;
    word = null;
  };
  const separate = (at, sep, next) => { finishWord(at); expect = null; segment.end = at; segment.sep = sep; open(next, sep === '|', sep); };
  const addPart = (start, end, inner) => {
    const current = word;
    current.value += inner;
    current.quoted = true;
    const spaced = /\s/.test(inner);
    current.parts.push({ start, end, inner, spaced });
    if (!spaced && nonAscii(inner)) marks.add(MARKS.drift);
  };
  // git commit -m "$(cat <<'EOF' … EOF)" の形: $( ) の中が cat とヒアドキュメントだけで、本文の後に ) だけが続く時に限り、置換・展開に数えない。
  // 本文は区切りと同じ文字だけの最初の行で終わる（試作は 2 つ目の区切りまで延びていた）。
  const catSubstitution = at => {
    CAT_SUBSTITUTION.lastIndex = at;
    const match = CAT_SUBSTITUTION.exec(s);
    if (!match) return null;
    const delimiter = match[2], bodyStart = CAT_SUBSTITUTION.lastIndex;
    let line = bodyStart;
    for (;;) {
      let end = s.indexOf('\n', line);
      if (end < 0) end = s.length;
      if (s.slice(line, end).trim() === delimiter) {
        let close = end;
        while (close < s.length && /\s/.test(s[close])) close += 1;
        return s[close] === ')' ? { bodyStart, bodyEnd: line, close } : null;
      }
      if (end >= s.length) return null;
      line = end + 1;
    }
  };
  // 2 つ目の読み方: shell-parse.mjs は $( … ) と `…` を閉じの位置まで 1 つに読むので、その中の改行では外で書いたヒアドキュメントの本文を読まない。
  // 本文を読むのは、区切りを書いた時と同じ深さの改行だけ。深い所で書いた区切りが改行の前に閉じたら、その本文は読まない（段として数える）。
  const depthOf = () => (detailed ? parens.filter(item => item === '$(' || item === '"$(').length + (tick ? 1 : 0) : 0);
  const readBodies = from => {
    let at = from;
    const depth = depthOf();
    for (let index = pending.length - 1; index >= 0; index -= 1) if (pending[index].depth > depth) { pending[index].start = from; pending[index].end = from; pending.splice(index, 1); }
    const now = pending.filter(body => body.depth === depth);
    const later = pending.filter(body => body.depth !== depth);
    pending.splice(0, pending.length, ...later);
    if (!now.length) return from;
    for (const body of now) {
      body.start = at;
      for (;;) {
        let end = s.indexOf('\n', at);
        if (end < 0) end = s.length;
        const line = body.strip ? s.slice(at, end).replace(/^\t+/, '') : s.slice(at, end);
        if (line.trim() === body.delimiter) { body.end = at; body.closed = true; at = Math.min(end + 1, s.length); break; }
        if (end >= s.length) { body.end = s.length; at = s.length; break; }
        at = end + 1;
      }
    }
    return at;
  };
  const singleQuote = at => {
    startWord(at);
    if (detailed) {
      // shell-parse.mjs の読み方: 同じ類の引用符で閉じる（PowerShell の '' は閉じて開き直すのと同じなので数えに違いは無い）。
      let end = at + 1;
      while (end < s.length && detailedQuoteOf(s[end], shell) !== "'") end += 1;
      addPart(at + 1, end, s.slice(at + 1, end));
      return Math.min(end, s.length);
    }
    let end = s.indexOf("'", at + 1);
    while (shell === 'powershell' && end >= 0 && s[end + 1] === "'") end = s.indexOf("'", end + 2);
    if (end < 0) { marks.add(MARKS.quote); quotesClean = false; addPart(at + 1, s.length, s.slice(at + 1)); return s.length; }
    const inner = s.slice(at + 1, end);
    addPart(at + 1, end, shell === 'powershell' ? inner.replace(/''/g, "'") : inner);
    return end;
  };
  // shell-parse.mjs の読み方の二重引用（2 つ目の読み方）。同じ類の引用符で閉じ、cmd も改行では閉じない。エスケープ（bash の \、PowerShell の `）は次の 1 文字を飛ばす。
  // bash・PowerShell の $( と bash の ` では引用の外へ出る（中を段として数える）。対応する ) と ` の後で引用へ戻る。
  const detailedDoubleQuote = at => {
    startWord(at);
    const escape = shell === 'bash' ? '\\' : shell === 'powershell' ? '`' : null;
    let index = at + 1;
    while (index < s.length) {
      const ch = s[index];
      if (detailedQuoteOf(ch, shell) === '"') break;
      if (escape && ch === escape && index + 1 < s.length && !(shell === 'powershell' && s[index + 1] === '$')) { index += 2; continue; }
      if (shell !== 'cmd' && ch === '$' && s[index + 1] === '(') {
        addPart(at + 1, index, s.slice(at + 1, index));
        separate(index, '$(', index + 2);
        parens.push('"$(');
        return index + 1;
      }
      if (shell === 'bash' && ch === '`') {
        addPart(at + 1, index, s.slice(at + 1, index));
        tick = true; tickResume = true;
        separate(index, '`', index + 1);
        return index;
      }
      index += 1;
    }
    addPart(at + 1, Math.min(index, s.length), s.slice(at + 1, Math.min(index, s.length)));
    return Math.min(index, s.length);
  };
  const doubleQuote = at => {
    if (detailed) return detailedDoubleQuote(at);
    startWord(at);
    let index = at + 1, inner = '', closed = false;
    while (index < s.length) {
      const ch = s[index];
      if (ch === '"') {
        if (shell === 'powershell' && s[index + 1] === '"') { inner += '"'; index += 2; continue; }
        closed = true;
        break;
      }
      if (shell === 'cmd' && ch === '\n') break;
      if (shell === 'bash' && ch === '\\') {
        const next = s[index + 1] ?? '';
        if (next === '\n') { index += 2; continue; }
        if ('"$`\\'.includes(next) && next) { marks.add(MARKS.escape); quotesClean = false; inner += next; index += 2; continue; }
      }
      if (shell === 'powershell' && ch === '`') { marks.add(MARKS.escape); quotesClean = false; inner += s[index + 1] ?? ''; index += 2; continue; }
      if (shell !== 'cmd' && ch === '$') {
        const sub = shell === 'bash' && s[index + 1] === '(' ? catSubstitution(index) : null;
        if (sub) { inner += s.slice(sub.bodyStart, sub.bodyEnd); word.catSubstitution = true; index = sub.close + 1; continue; }
        const automatic = shell === 'powershell' && /^\$(?:null|true|false)(?![\w:])/i.test(s.slice(index, index + 7));
        if (!automatic && /[A-Za-z_{(0-9?!@#*$-]/.test(s[index + 1] ?? '')) { marks.add(MARKS.expansion); quotesClean = false; }
      }
      if (shell === 'bash' && ch === '`') { marks.add(MARKS.expansion); quotesClean = false; }
      inner += ch;
      index += 1;
    }
    if (!closed) { marks.add(MARKS.quote); quotesClean = false; }
    addPart(at + 1, Math.min(index, s.length), inner);
    // cmd の閉じていない引用は行の終わりで終わる（改行は区切りとして読む）。
    return closed ? index : index - 1;
  };
  const dollar = at => {
    const next = s[at + 1] ?? '';
    // shell-parse.mjs は bash の $$（プロセス番号）を 2 文字まとめて読み、後ろの ' は普通の一重引用（$$'x\' の \ で引用は閉じる）。
    if (detailed && shell === 'bash' && next === '$' && s[at + 2] !== '(') { startWord(at).value += '$$'; return at + 1; }
    if (shell === 'bash' && next === "'" && !(detailed && tick)) {
      marks.add(MARKS.quote); quotesClean = false;
      startWord(at);
      let end = at + 2;
      while (end < s.length && s[end] !== "'") end += s[end] === '\\' ? 2 : 1;
      addPart(at + 2, Math.min(end, s.length), s.slice(at + 2, Math.min(end, s.length)));
      return Math.min(end, s.length);
    }
    if (next === '(') {
      const sub = shell === 'bash' ? catSubstitution(at) : null;
      if (sub) {
        startWord(at);
        addPart(sub.bodyStart, sub.bodyEnd, s.slice(sub.bodyStart, sub.bodyEnd));
        word.catSubstitution = true;
        return sub.close;
      }
      marks.add(MARKS.expansion);
      separate(at, '$(', at + 2);
      parens.push('$(');
      return at + 1;
    }
    if (shell === 'powershell' && /^\$(?:null|true|false)(?![\w:])/i.test(s.slice(at, at + 7))) { startWord(at).value += '$'; return at; }
    if (/[A-Za-z_{0-9?!@#*$-]/.test(next)) {
      marks.add(MARKS.expansion);
      startWord(at).value += '$';
      if (next === '{') {
        const close = s.indexOf('}', at + 2);
        if (close > 0 && !/\s/.test(s.slice(at + 2, close))) { word.value += s.slice(at + 1, close + 1); return close; }
      }
      return at;
    }
    startWord(at).value += '$';
    return at;
  };
  const redirect = at => {
    // 2>・*> の番号は語にしない。
    if (word && !word.quoted && /^(?:\d+|\*)$/.test(word.value) && word.start + word.value.length === at) word = null;
    else finishWord(at);
    const ch = s[at];
    if (ch === '<') {
      if (s[at + 1] === '(') { marks.add(MARKS.expansion); processSubstitution = true; return at; }
      // PowerShell・cmd の <<: 通常の読み方では印にして引用の境目を信じない（細かい判定は本文を読み飛ばす）。2 つ目の読み方では bash と同じくヒアドキュメントとして読む。
      if (shell !== 'bash' && !detailed && s[at + 1] === '<') { marks.add(MARKS.heredoc); quotesClean = false; }
      if ((shell === 'bash' || detailed) && s[at + 1] === '<') {
        if (s[at + 2] === '<') { marks.add(MARKS.heredoc); return at + 2; }
        // shell-parse.mjs は << の後ろ 80 字の内に区切りが見える時だけヒアドキュメントと読む（cat << と空白 80 個と EOF は本文を段として読む）。
        // `…` の中は shell-parse.mjs の最上位の読み方では本文を読み飛ばさない。
        if (!HEREDOC_WINDOW.test(s.slice(at, at + 80))) sawDetailed = true;
        if (detailed && (tick || !HEREDOC_WINDOW.test(s.slice(at, at + 80)))) { expect = { kind: 'redirect', op: '<' }; return at + 1; }
        let next = at + 2;
        const strip = s[next] === '-';
        if (strip) next += 1;
        expect = { kind: 'heredoc', strip };
        return next - 1;
      }
      expect = { kind: 'redirect', op: '<' };
      return at;
    }
    let next = at + 1, op = '>';
    if (s[next] === '>') { op = '>>'; next += 1; }
    if (s[next] === '&') {
      let end = next + 1;
      while (end < s.length && /[0-9-]/.test(s[end])) end += 1;
      if (end > next + 1) return end - 1;
      expect = { kind: 'redirect', op: '>&' };
      return next;
    }
    if (s[next] === '|') next += 1;
    if (s[next] === '(') { marks.add(MARKS.expansion); processSubstitution = true; return next - 1; }
    expect = { kind: 'redirect', op };
    return next - 1;
  };

  for (let index = 0; index < s.length; index += 1) {
    const ch = s[index];
    const code = ch.charCodeAt(0);
    const continuation = (shell === 'bash' && ch === '\\') || (shell === 'powershell' && ch === '`') || (shell === 'cmd' && ch === '^');
    if (continuation && (s[index + 1] === '\n' || (s[index + 1] === '\r' && s[index + 2] === '\n'))) { finishWord(index); index += s[index + 1] === '\r' ? 2 : 1; continue; }
    if (ch === '\n') {
      separate(index, '\n', index + 1);
      if (pending.length) { const at = readBodies(index + 1); segment.start = at; segment.end = at; index = at - 1; }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') { finishWord(index); continue; }
    if (detailed) {
      // 2 つ目の読み方（shell-parse.mjs の引用の読み方）。bash の `…` の中では引用符を引用にしない（shell-parse.mjs は次の ` までを 1 つに読む）。
      if (shell === 'bash' && ch === '`') {
        separate(index, '`', index + 1);
        if (!tick) { tick = true; tickResume = false; continue; }
        tick = false;
        if (tickResume) { tickResume = false; index = detailedDoubleQuote(index); }
        continue;
      }
      // PowerShell の here-string（@' 改行 … 改行 '@。引用符はくせ字も同じ類）。
      const hereQuote = shell === 'powershell' && ch === '@' ? detailedQuoteOf(s[index + 1], shell) : null;
      if (hereQuote && (s[index + 2] === '\n' || (s[index + 2] === '\r' && s[index + 3] === '\n'))) {
        let end = s.indexOf('\n', index + 2);
        while (end >= 0 && !(detailedQuoteOf(s[end + 1], shell) === hereQuote && s[end + 2] === '@')) end = s.indexOf('\n', end + 1);
        startWord(index);
        const stop = end < 0 ? s.length : end;
        addPart(index + 2, stop, s.slice(index + 2, stop));
        index = end < 0 ? s.length : end + 2;
        continue;
      }
      // bash の引用符の外の \` と \$( は、` と $( の働きを残す（shell-parse.mjs の keepsMeaning）。
      if (shell === 'bash' && ch === '\\' && (s[index + 1] === '`' || (s[index + 1] === '$' && s[index + 2] === '('))) { startWord(index).value += ch; continue; }
      if (!tick && detailedQuoteOf(ch, shell) === "'") { index = singleQuote(index); continue; }
      if (!tick && detailedQuoteOf(ch, shell) === '"') { index = doubleQuote(index); continue; }
      if (tick && (ch === "'" || ch === '"' || ch === '#')) { startWord(index).value += ch; continue; }
    }
    if (code < 0x20 || code === 0x7f || code > 0x7e) { marks.add(MARKS.drift); startWord(index).value += ch; continue; }
    if (ch === "'" && shell !== 'cmd') { index = singleQuote(index); continue; }
    if (ch === '"') { index = doubleQuote(index); continue; }
    if ((shell === 'bash' && ch === '\\') || (shell === 'powershell' && ch === '`') || (shell === 'cmd' && ch === '^')) {
      marks.add(MARKS.escape);
      const current = startWord(index);
      current.escaped = true;
      if (index + 1 < s.length) { current.value += s[index + 1]; index += 1; }
      continue;
    }
    if (shell === 'bash' && ch === '`') { marks.add(MARKS.expansion); separate(index, '`', index + 1); continue; }
    if (ch === '$' && shell !== 'cmd') { index = dollar(index); continue; }
    if (ch === '@' && shell === 'powershell' && !word) {
      const next = s[index + 1] ?? '';
      if (next === "'" || next === '"') { marks.add(MARKS.heredoc); quotesClean = false; continue; }
      if (/[A-Za-z_]/.test(next)) marks.add(MARKS.expansion);
      if (next === '(' || next === '{') continue;
    }
    if (ch === '@' && shell === 'cmd' && !word && !segment.words.length) { marks.add(MARKS.cmd); continue; }
    if (ch === '{' && shell === 'bash') { BRACE_EXPANSION.lastIndex = index; if (BRACE_EXPANSION.test(s)) braceExpansion = true; }
    if (ch === '(' || ch === '{') { marks.add(MARKS.nesting); parens.push(ch); separate(index, ch, index + 1); continue; }
    if (ch === ')' || ch === '}') {
      // 区切りの語（ヒアドキュメントの区切りを含む）は閉じる前の深さで終える。
      separate(index, ch, index + 1);
      const top = parens.pop();
      if (top !== '$(' && top !== '"$(') marks.add(MARKS.nesting);
      // 2 つ目の読み方: 二重引用の中の $( ) が閉じたら、引用へ戻る。
      if (top === '"$(' && ch === ')') index = detailedDoubleQuote(index);
      continue;
    }
    // PowerShell の <# … #>（ブロックのコメント）。コメントは読み切れる範囲に無いので印にし、引用の境目を信じない。
    if (ch === '<' && shell === 'powershell' && s[index + 1] === '#') {
      marks.add(MARKS.comment); quotesClean = false; sawDetailed = true;
      if (detailed) { finishWord(index); const end = s.indexOf('#>', index + 2); index = end < 0 ? s.length : end + 1; continue; }
    }
    if (ch === '<' || ch === '>') { index = redirect(index); continue; }
    if (ch === '&') {
      if (s[index + 1] === '&') { separate(index, '&&', index + 2); index += 1; continue; }
      if (shell === 'bash' && s[index + 1] === '>') { finishWord(index); index = redirect(index + 1); continue; }
      if (shell !== 'cmd') marks.add(MARKS.background);
      separate(index, '&', index + 1);
      continue;
    }
    if (ch === '|') {
      if (s[index + 1] === '|') { separate(index, '||', index + 2); index += 1; continue; }
      const skip = shell === 'bash' && s[index + 1] === '&' ? 1 : 0;
      separate(index, '|', index + 1 + skip);
      index += skip;
      continue;
    }
    if (ch === ';' && shell !== 'cmd') { separate(index, ';', index + 1); continue; }
    // PowerShell の stop-parsing（引用しない語の頭の --%）。後ろは改行か | まで生の文字列で、" も ' も引用にならない。
    // 引用として読むと次の行のコマンドがデータに見えるので、印にして引用の境目を信じず、行末までを空白で割った語にする。
    if (ch === '-' && shell === 'powershell' && !word && s.startsWith('--%', index)) {
      marks.add(MARKS.verbatim); quotesClean = false;
      let end = index;
      while (end < s.length && s[end] !== '\n' && s[end] !== '|') end += 1;
      for (const match of s.slice(index, end).matchAll(/[^\s]+/g)) { const at = index + match.index; startWord(at).value += match[0]; finishWord(at + match[0].length); }
      index = end - 1;
      continue;
    }
    // # のコメント。コメントの中の引用符で引用の境目がずれると、次の行のコマンドが引用の中（データ）に見えるので、
    // その入力ではデータの位置を作らない。
    // bash は語の頭の # だけがコメント（a#b・'x'#"…" の # は語の一部。$#・${#x} もコメントではない）。
    // PowerShell は閉じた引用・) の直後の # もコメントになる（'x'#… は 'x' と #… に分かれる）ので、引用の外の # は位置を問わず印にする。
    if (ch === '#' && (!word || shell === 'powershell')) {
      if (shell !== 'cmd') { marks.add(MARKS.comment); quotesClean = false; }
      sawDetailed = true;
      if (detailed) { finishWord(index); const end = s.indexOf('\n', index); index = end < 0 ? s.length : end - 1; continue; }
    }
    startWord(index).value += ch;
  }
  finishWord(s.length);
  segment.end = s.length;
  if (pending.length) for (const body of pending) { body.start = s.length; body.end = s.length; }
  return { segments: segments.filter(item => item.words.length || item.redirects.length || item.heredocs.length), all: segments, marks, quotesClean, processSubstitution, sawDetailed, braceExpansion };
}

// ---- 段ごとの読み分け（読み切れる範囲の閉じた一覧） ----
function headOf(segment, marks) {
  let head = 0;
  while (head < segment.words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment.words[head].raw)) {
    const value = segment.words[head].value;
    const name = value.slice(0, value.indexOf('='));
    if (!SAFE_ASSIGNMENTS.has(name.toUpperCase()) || !PLAIN_VALUE.test(value.slice(value.indexOf('=') + 1))) marks.add(MARKS.assignment);
    head += 1;
  }
  segment.head = head;
  segment.program = segment.words[head] ? programName(segment.words[head].value) : '';
  // 素の名前（パスの区切りと拡張子が無い。./echo.ps1・grep.sh・/usr/bin/grep・C:\…\echo.exe は素でない）。閉じた一覧（道具・書いた後に走ってよいプログラム）は素の名前だけで見る
  // （今書いたファイルを ./echo.ps1 のように実行する形を一覧の中に数えない）。
  segment.bare = !!segment.program && segment.words[head].value.toLowerCase() === segment.program;
  segment.args = segment.words.slice(head + 1);
}
// 道具と旗の閉じた一覧に入るか（表示・検索の道具とパイプの受け手で共通）。
export function closedToolOf(program, args) {
  const flags = TOOLS[program];
  if (!flags) return false;
  let positional = 0;
  for (let index = 0; index < args.length; index += 1) {
    const { raw, value, quoted } = args[index];
    if (UNSAFE_ARGUMENT.test(raw) || raw.startsWith('&')) return false;
    const flagLike = value.length > 1 && (value.startsWith('-') || (program === 'findstr' && value.startsWith('/')));
    if (flagLike) {
      const kind = flags(value);
      if (!kind) return false;
      if (kind === 'plain') continue;
      const next = args[index + 1];
      if (!next || UNSAFE_ARGUMENT.test(next.raw)) return false;
      if (kind === 'num' && !/^\d+(?:,\d+)?$/.test(next.value)) return false;
      if (kind === 'names' && !NAMES.test(next.value)) return false;
      index += 1;
      continue;
    }
    // sed の式は行の範囲と p・d だけ。引用した式は中が見えないので一覧の外（試作の 1e/bin/sh の粗さを直す）。
    if (program === 'sed' && positional === 0 && (quoted || !/^(?:\d+(?:,\d+)?|\$)?[pd]$/.test(value))) return false;
    if (PROPERTY_POSITIONAL.has(program) && !NAMES.test(value)) return false;
    positional += 1;
  }
  return true;
}
// 段が開き括弧・置換で終わる（Format-Table @{…}、echo $(…)）なら、引数が後ろへ続くので一覧の外。
const OPENING_SEPARATORS = new Set(['(', '{', '$(', '`']);
const closedTool = segment => segment.bare && !OPENING_SEPARATORS.has(segment.sep) && closedToolOf(segment.program, segment.args);
// git の下位コマンドの位置（全体の旗を読み飛ばした先）。-c（設定の上書き。小文字）と --config-env は印。
function gitSubcommand(segment, marks) {
  const args = segment.args;
  let index = 0;
  while (index < args.length && args[index].value.startsWith('-')) {
    const flag = args[index].value;
    if (flag === '-c' || /^-c./.test(flag) || /^--config-env/.test(flag)) marks.add(MARKS.config);
    index += GIT_GLOBAL_VALUED.test(flag) ? 2 : 1;
  }
  return { sub: (args[index]?.value ?? '').toLowerCase(), at: index };
}
function readSegment(segment, index, marks, context) {
  const { program, args } = segment;
  const values = args.map(arg => arg.value);
  const lower = values.map(value => value.toLowerCase());
  if (!program) return;
  if (KEYWORDS.has(segment.words[segment.head].value.toLowerCase())) marks.add(MARKS.control);
  if (WRAPPERS.has(program)) marks.add(MARKS.wrapper);
  if (program === 'find' && lower.some(value => /^-(?:exec|execdir|ok|okdir)$/.test(value))) marks.add(MARKS.wrapper);
  if (INTERPRETER_STRING[program] && values.some(value => INTERPRETER_STRING[program].test(value))) marks.add(MARKS.inline);
  if (program === 'alias') marks.add(MARKS.config);
  if (program === 'make' && values.some(value => /^(?:--eval|-E)(?:=|$)/.test(value))) marks.add(MARKS.config);
  // 代入の一覧は export・set などでも同じ。
  if (DECLARE.has(program)) {
    for (const value of values) {
      const named = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(value) ?? (program === 'setx' && value === values[0] ? [value, value, ''] : null) ?? /^env:([A-Za-z_][A-Za-z0-9_]*)$/i.exec(value);
      if (named && !SAFE_ASSIGNMENTS.has(named[1].toUpperCase())) marks.add(MARKS.assignment);
    }
  }
  // git: 実行を設定する書き方と、安全なキーの一覧の外への git config の書き込み。
  if (program === 'git' || /^git-/.test(program)) {
    const { sub } = program === 'git' ? gitSubcommand(segment, marks) : { sub: program.slice(4) };
    if (values.some(value => /^(?:--exec(?:=|$)|--upload-pack|--receive-pack|--extcmd|--exec-path)/.test(value))) marks.add(MARKS.config);
    if ((sub === 'rebase' || sub === 'difftool') && values.includes('-x')) marks.add(MARKS.config);
    if (sub === 'difftool' || sub === 'mergetool' || (sub === 'submodule' && lower.includes('foreach')) || (sub === 'bisect' && lower.includes('run'))) marks.add(MARKS.config);
    if (gitConfigWrite(segment.words.map(item => item.value))) marks.add(MARKS.config);
  }
  // npm・pnpm・yarn・bun: 読み切れるのは run・run-script・start・test・t・restart と、閉じた一覧の旗だけ。
  if (PACKAGE_RUNNERS.has(program)) {
    let at = 0, sub = null, scriptRuns = false;
    for (; at < values.length; at += 1) {
      const value = values[at];
      if (value === '--') break;
      if (!value.startsWith('-')) {
        if (sub === null) {
          sub = value;
          // bun x.ts・bun ./x.mjs はファイルの実行（スクリプトではない）。
          if (program === 'bun' && SCRIPT_FILE.test(sub)) break;
          const builtin = RUNNER_BUILTIN[program];
          if (RUNNER_EXEC_SUBCOMMANDS.has(sub) || (program === 'pnpm' && /^(?:recursive|m|multi)$/.test(sub)) || (program === 'yarn' && /^workspaces?$/.test(sub))) marks.add(MARKS.runner);
          else if (READABLE_SCRIPT_SUBCOMMANDS.has(sub) && !(program === 'bun' && sub === 'test')) scriptRuns = true;
          // npm の別名（rum・urn・tst・stop・install-test など）と、pnpm・yarn・bun の組込みでない名前（pnpm build・yarn lint・bun dev）は、
          // 今の判定（command-policy.mjs の scriptInvocation）がスクリプトとして展開するので、run と同じく読み切れる下位コマンドに数える。
          else if ((program === 'npm' && NPM_SCRIPT_SUBCOMMANDS.has(sub)) || (builtin && !builtin.has(sub))) scriptRuns = true;
          else break;
        }
        continue;
      }
      const name = value.split('=')[0];
      if (RUNNER_PLACE_FLAGS.has(name)) { if (!value.includes('=')) at += 1; continue; }
      if (RUNNER_PLAIN_FLAGS.has(value)) continue;
      if (sub === null || scriptRuns) marks.add(MARKS.runner);
    }
  }
  if (MONOREPO_RUNNERS.has(program)) marks.add(MARKS.runner);
  // cd: 先頭の段の条件の付かない cd が 1 回だけで、行き先が素のパス 1 つの時だけ読み切れる。
  const head = segment.words[segment.head].value;
  const attached = CD_ATTACHED.test(head);
  if (CD_VERBS.has(program) || POP_VERBS.has(program) || attached) {
    context.cds += 1;
    const targets = args.filter(arg => !/^(?:\/d|-path|-literalpath|-lp)$/i.test(arg.value));
    const target = targets[0]?.value ?? '';
    const mount = context.shell === 'bash' && /^\//.test(target) && !/^\/(?:[a-z]\/|cygdrive\/)/i.test(target);
    if (attached || POP_VERBS.has(program) || (context.shell === 'bash' && PS_ONLY_CD.has(program)) || index !== 0 || context.cds > 1
      || targets.length !== 1 || /^[-~+]/.test(target) || mount || segment.sep === '||' || (segment.sep === '&' && context.shell !== 'cmd')) marks.add(MARKS.place);
  }
}

// ---- データの位置 ----
// 文言の旗の値（下位コマンドごと）。値の語の範囲を返す。
function messageSpans(segment) {
  const { program, args } = segment;
  let flags = null, from = 0;
  if (program === 'git' || /^git-/.test(program)) {
    let sub = program.slice(4), at = 0;
    if (program === 'git') {
      while (at < args.length && args[at].value.startsWith('-')) at += GIT_GLOBAL_VALUED.test(args[at].value) ? 2 : 1;
      sub = (args[at]?.value ?? '').toLowerCase();
      at += 1;
    }
    if (GIT_MESSAGE_SUBCOMMANDS.has(sub)) { flags = GIT_MESSAGE_FLAGS; from = at; }
  } else if (program === 'gh' && GH_MESSAGE_SUBCOMMANDS.has((args[0]?.value ?? '').toLowerCase())) { flags = GH_MESSAGE_FLAGS; from = 1; }
  else if (MESSAGE_INTERPRETERS.has(program) && args[0] && !args[0].value.startsWith('-') && SCRIPT_FILE.test(args[0].value)) { flags = MESSAGE_FLAGS; from = 1; }
  if (!flags) return [];
  const spans = [];
  for (let index = from; index < args.length; index += 1) {
    const value = args[index].value;
    if (flags.has(value)) {
      const next = args[index + 1];
      if (next && !next.value.startsWith('-')) spans.push([next.start, next.end]);
      index += 1;
      continue;
    }
    const equals = value.indexOf('=');
    if (equals > 0 && flags.has(value.slice(0, equals)) && !value.slice(equals + 1).startsWith('-')) spans.push([args[index].start, args[index].end]);
  }
  return spans;
}
// 実行しない受け手（cat・tee・git commit -F -）。
function heredocReceiver(segment) {
  if (segment.program === 'cat' || segment.program === 'tee') return true;
  const commit = segment.program === 'git-commit' || (segment.program === 'git' && segment.args.some(arg => arg.value.toLowerCase() === 'commit'));
  return commit && segment.args.some((arg, index) => ((arg.value === '-F' || arg.value === '--file') && segment.args[index + 1]?.value === '-') || arg.value === '--file=-');
}
const within = (spans, start, end) => spans.some(([from, to]) => from <= start && end <= to);

// 文字列を走査して、段・印・出力の流れ・データの範囲を返す（危険な語の組は見ない）。
// lexed: 大きさの検査で走査した結果（gateOf が渡す。同じ文字列を 2 回走査しない）。
export function scanCommand(text, { shell = 'bash' } = {}, lexed = null) {
  const s = String(text ?? '');
  const { segments, all, marks, quotesClean: lexClean, processSubstitution, braceExpansion } = lexed ?? lex(s, shell);
  let quotesClean = lexClean;
  // 文字の揺れ: PowerShell のくせ字の引用符は引用の中でも印にし、引用の境目を信じない。
  if (shell === 'powershell' && hasCurly(s)) { marks.add(MARKS.drift); quotesClean = false; }
  if (shell === 'cmd') {
    if (/%[^%\s]+%|![^!\s]+!/.test(s)) marks.add(MARKS.expansion);
    if (s.includes("'")) marks.add(MARKS.cmd);
  }
  if (/GIT_CONFIG_(?:PARAMETERS|COUNT|KEY|VALUE)|--config-env/i.test(s)) marks.add(MARKS.config);
  // 遠い場所を指すパス（\\host\…・\\?\…・\\.\…・//host/…）。URL の :// は除く。
  if (/(?:^|[\s"'=(,:])\\\\[^\s\\]/.test(s) || /(?:^|[\s"'=(,])\/\/[^\s/]/.test(s)) marks.add(MARKS.remote);
  const context = { shell, cds: 0 };
  for (const [index, segment] of segments.entries()) {
    headOf(segment, marks);
    readSegment(segment, index, marks, context);
  }
  if (context.cds && segments.some(segment => segment.sep === '||')) marks.add(MARKS.place);
  // cmd のコメント（rem と ::）。bash・PowerShell の # と同じく印にし、引用の境目を信じない。
  if (shell === 'cmd' && segments.some(segment => segment.program === 'rem' || segment.words[segment.head]?.value.startsWith('::'))) { marks.add(MARKS.comment); quotesClean = false; }
  // 同じ入力で package.json（または pnpm-workspace.yaml）を書き換えた後にランナーが走る形は、スクリプトの中身が確定しないのでランナーの実行の印。
  const writesManifest = segments.findIndex(segment => segment.redirects.some(target => MANIFEST.test(target.value))
    || ((WRITE_PROGRAMS.has(segment.program) || segment.program === 'git') && segment.args.some(arg => MANIFEST.test(arg.value))));
  if (writesManifest >= 0 && segments.slice(writesManifest + 1).some(segment => PACKAGE_RUNNERS.has(segment.program) || MONOREPO_RUNNERS.has(segment.program))) marks.add(MARKS.runner);
  // 出力の流れ。
  let flowsOut = processSubstitution;
  let firstWrite = -1;
  for (const [index, segment] of segments.entries()) {
    if (segment.piped && segment.words.length && !closedTool(segment)) flowsOut = true;
    for (const target of segment.redirects) {
      if (NULL_TARGET.test(target.value)) continue;
      if (!PLAIN_TARGET.test(target.value) || /[$`(]/.test(target.raw)) { flowsOut = true; continue; }
      if (target.op !== '<' && firstWrite < 0) firstWrite = index;
    }
    if (firstWrite < 0 && fileArgumentWrite(segment)) firstWrite = index;
  }
  if (firstWrite >= 0) {
    for (const segment of segments.slice(firstWrite + 1)) {
      if (!segment.program) continue;
      const allowed = segment.bare && (shell === 'cmd' ? CMD_BUILTIN_AFTER_WRITE.has(segment.program) : AFTER_WRITE.has(segment.program) || closedTool(segment));
      if (!allowed) flowsOut = true;
    }
  }
  if (segments.some(segment => executesFile(segment) || mentionsGitDirectory(segment))) flowsOut = true;
  // インタプリタへの文字列の段（node -e・python -c・perl -e・ruby -e・php -r）と、実行しない受け手でないプログラムへのヒアドキュメント
  // （python - <<EOF・node <<EOF）は、git log などで文言の旗の値を読み戻して実行できるので、出力が外へ流れるとみなす。
  if (marks.has(MARKS.inline) || segments.some(segment => segment.heredocs.length && !heredocReceiver(segment))) flowsOut = true;
  // bash の波括弧の展開は語を作り直すので（.{g,x}it は .git）、展開した後の語が見えない。
  if (braceExpansion) flowsOut = true;
  // PowerShell の呼出し演算子の後ろが括弧・置換（& (Join-Path . x.ps1)）なら、実行するものが見えないので数える。
  if (shell === 'powershell' && all.some(segment => !segment.words.length && segment.previous === '&' && OPENING_SEPARATORS.has(segment.sep))) flowsOut = true;
  // データの範囲: 引用がすべて読み切れる形で、出力が外へ流れない時だけ。
  const dataSpans = [];
  const dataAllowed = quotesClean && !flowsOut;
  for (const segment of segments) {
    if (dataAllowed && segment.program) {
      dataSpans.push(...messageSpans(segment));
      if (DATA_TOOLS.has(segment.program) && closedTool(segment)) for (const arg of segment.args) dataSpans.push([arg.start, arg.end]);
    }
    for (const body of segment.heredocs) {
      if (dataAllowed && body.closed && body.quoted && heredocReceiver(segment)) dataSpans.push([body.start, body.end]);
      else { marks.add(MARKS.heredoc); body.code = true; }
    }
  }
  return { segments, marks, quotesClean, flowsOut, dataSpans };
}

// bun の第 1 引数（run の後を含む）が実行するファイル（bun x.ts・bun run ./x.mjs）か。その段の bun はスクリプトのランナーの組の起点にしない
// （bun x.ts npm run deploy の npm を規則 1 で見る）。
function bunRunsFile(segment) {
  if (segment.program !== 'bun') return false;
  const positionals = [];
  for (let index = 0; index < segment.args.length && positionals.length < 2; index += 1) {
    const value = segment.args[index].value;
    if (value.startsWith('-')) { if (RUNNER_PLACE_FLAGS.has(value)) index += 1; continue; }
    positionals.push(value);
  }
  const first = positionals[0] === 'run' ? positionals[1] : positionals[0];
  return !!first && SCRIPT_FILE.test(first);
}
// 段の先頭が node --run（スクリプトのランナー）か。その段の node はスクリプトのランナーの組の起点。
const nodeRuns = segment => segment.program === 'node' && nodeRunAt(['node', ...segment.args.map(arg => arg.value.toLowerCase())], 0) >= 0;
const scriptAnchor = (group, segment, redirect) => group.id === 'script'
  ? (isAnchor('script', segment.program, { redirect }) && !bunRunsFile(segment)) || nodeRuns(segment)
  : isAnchor(group.id, segment.program, { redirect });

// 段の先頭のプログラムの下位コマンドの語（規則 1 では、別の組の語として数えない。止めすぎ (b)）。
// git rm の rm・npm install harness の install・pip install tools の install・databricks fs rm の fs と rm。
// - git・npm・pip は組込みの下位コマンドしか走らないので、最初の位置引数（全体の旗とその値を読み飛ばした先）を下位コマンドとみなす。
// - pnpm・yarn・bun は組込みでない名前がスクリプトや bin を走らせるので、組込みの一覧にある時だけ。
// - databricks は最初の位置引数が CLI の命令群（DATABRICKS_COMMANDS）の時だけ、その命令群と次の位置引数（命令）。
const SUBCOMMAND_PROGRAMS = new Set(['git', 'npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'databricks']);
const DATABRICKS_GLOBAL_VALUED = /^(?:-p|--profile|-t|--target|-o|--output|--log-file|--log-format|--log-level|--progress-format)$/;
function subcommandWords(segment) {
  const { program, args } = segment;
  if (!segment.bare || !SUBCOMMAND_PROGRAMS.has(program)) return [];
  const valued = program === 'git' ? GIT_GLOBAL_VALUED : program === 'databricks' ? DATABRICKS_GLOBAL_VALUED : null;
  const positionals = [];
  for (let index = 0; index < args.length && positionals.length < 2; index += 1) {
    const value = args[index].value;
    if (value === '--') break;
    if (value.startsWith('-')) {
      if (!value.includes('=') && ((valued && valued.test(value)) || (PACKAGE_RUNNERS.has(program) && RUNNER_PLACE_FLAGS.has(value)))) index += 1;
      continue;
    }
    positionals.push(args[index]);
  }
  const [first] = positionals;
  if (!first) return [];
  const name = first.value.toLowerCase();
  if (program === 'databricks') return DATABRICKS_COMMANDS.has(name) ? positionals : [];
  if (RUNNER_BUILTIN[program]) return RUNNER_BUILTIN[program].has(name) ? [first] : [];
  return [first];
}

// 守る場所を指す語と並ぶと、下位コマンドの語を外さない組（管理ファイル・凍結のパス・削除・作業の根への写し）。
// toplevel は databricks fs cp -r dbfs:/x/proj . の cp を外さないため。
const GUARDED_GROUPS = new Set(['protected', 'frozen', 'delete', 'toplevel']);

// ---- 判定 ----
const groupText =groups => groups.map(group => `${group.id}: ${group.words.join(' ')}`).join('、');
// shell: 'bash' | 'powershell' | 'cmd'。product: null（案件でない）| { frozen: [承認済みの審判の凍結のパス] }。unattended: 無人（HARNESS_LOOP_ID・HARNESS_DRIVE_ID）。
// 大きさの上限を超えた時: 細かい判定をせず、1 回の走査で危険な語の組だけを見る。value は超えた大きさ（3 つの読み方の合計の時は note に書く）。
function oversized(source, { shell, product, unattended, limit, size, value = size[limit], note = '' }) {
  const { groups } = dangerOf(source, { shell, loose: true, product });
  const certain = groups.some(group => group.certain);
  const action = certain || unattended ? 'deny' : 'ask';
  const reason = `長すぎて判定できない。分けて実行する（${limit} が ${note}${value} で、上限 ${LIMITS[limit]} を超えました）。`
    + (certain ? `確実な危険な語の組（${groupText(groups.filter(group => group.certain))}）があるため止めます。` : groups.length ? `危険な語の組: ${groupText(groups)}。` : '');
  return { action, kind: 'oversize', oversize: true, limit, size, certain, groups, marks: [], reason, shell };
}
export function gateOf(text, { shell = 'bash', product = null, unattended = false } = {}) {
  const source = String(text ?? '');
  const { size, lexed } = measure(source, shell);
  const limit = limitOf(size);
  if (limit) return oversized(source, { shell, product, unattended, limit, size });
  return judged(source, { shell, product, unattended, size, lexed });
}

// シェルの分からないツール（VS Code の run_in_terminal など）の判定。hook は bash・PowerShell・cmd のすべての読み方で細かい判定を回すので:
// - 大きさは、どれか 1 つの読み方で上限を超えたら全部を打ち切る。書き込み先の見積もり（targets）は、細かい判定が読み方の数だけ回るので、読み方ごとの和を上限と比べる。
// - 関門は deny > ask > none の強い方。同じ強さなら shells の順で先のもの。
const RANK = { none: 0, ask: 1, deny: 2 };
const strongest = results => results.reduce((best, result) => (RANK[result.action] > RANK[best.action] ? result : best));
export function gateOfShells(text, { shells = ['bash', 'powershell', 'cmd'], product = null, unattended = false } = {}) {
  const source = String(text ?? '');
  if (shells.length === 1) return gateOf(source, { shell: shells[0], product, unattended });
  const measured = shells.map(shell => ({ shell, ...measure(source, shell) }));
  const over = measured.find(item => limitOf(item.size));
  const targets = measured.reduce((sum, item) => sum + item.size.targets, 0);
  if (over) return strongest(measured.map(item => oversized(source, { shell: item.shell, product, unattended, limit: limitOf(over.size), size: item.size, value: over.size[limitOf(over.size)] })));
  if (targets > LIMITS.targets) return strongest(measured.map(item => oversized(source, { shell: item.shell, product, unattended, limit: 'targets', size: item.size, value: targets, note: `${shells.length} つの読み方の合計で ` })));
  return strongest(measured.map(item => judged(source, { shell: item.shell, product, unattended, size: item.size, lexed: item.lexed })));
}

// 大きさの上限の内側の判定（読み切れない印と危険な語の組）。
function judged(source, { shell, product, unattended, size, lexed }) {
  const scan = scanCommand(source, { shell }, lexed);
  const { segments, marks, dataSpans } = scan;
  // 規則 1: 段ごとに、危険な語の組が出てくる段の先頭が、その組の起点のプログラムでない。
  // databricks の組は、databricks が CLI として呼ばれうる時（後ろに命令群の語がある、前置き・制御の語・代入・置換・別名の中か後ろにある。databricksInvoked）
  // だけ数える（ls databricks src・cp -r databricks backup の引数の databricks は数えない）。
  let invoked;
  const counts = group => group.id !== 'databricks' || (invoked ??= databricksInvoked(source, { exclude: dataSpans }));
  for (const segment of segments) {
    if (!segment.words.length) continue;
    const local = dataSpans.filter(([from, to]) => from >= segment.start && to <= segment.end).map(([from, to]) => [from - segment.start, to - segment.start]);
    const code = segment.heredocs.filter(body => body.code).map(body => source.slice(body.start, body.end)).join('\n');
    const piece = source.slice(segment.start, segment.end) + (code ? `\n${code}` : '');
    const redirect = segment.redirects.some(target => target.op !== '<' && !NULL_TARGET.test(target.value));
    // 下位コマンドの語を外すのは、案件で、その段に守る場所・管理ファイル・凍結のパスを指す語が無い時だけ（
    // databricks fs cp dbfs:/x tools/agent-hook.mjs の cp・pip install --target tools x の install は、管理ファイルの組・削除の組の語として数える）。
    const subcommands = subcommandWords(segment);
    let excluded = local;
    if (subcommands.length) {
      excluded = [...local, ...subcommands.map(word => [word.start - segment.start, word.end - segment.start])];
      if (product && namesGuardedPlace(piece, { shell, exclude: local, product })) {
        const kept = dangerOf(piece, { shell, exclude: local, loose: true, product }).groups;
        if (kept.some(group => GUARDED_GROUPS.has(group.id))) excluded = local;
      }
    }
    const { groups } = dangerOf(piece, { shell, exclude: excluded, loose: true, product });
    if (groups.some(group => (!segment.program || !scriptAnchor(group, segment, redirect)) && counts(group))) { marks.add(MARKS.rule1); break; }
  }
  // 規則 2: データの位置に無い、空白を含む引用の中に、危険な語の組（スクリプトのランナーを含む）がある。
  rule2: for (const segment of segments) {
    for (const word of segment.words) {
      if (within(dataSpans, word.start, word.end)) continue;
      for (const part of word.parts) {
        if (!part.spaced) continue;
        if (dangerOf(part.inner, { shell, loose: 'name', product }).groups.length) { marks.add(MARKS.rule2); break rule2; }
      }
    }
  }
  const loose = marks.has(MARKS.rule1) || marks.has(MARKS.rule2) ? 'name' : marks.has(MARKS.place) || marks.has(MARKS.runner);
  const { groups } = dangerOf(source, { shell, exclude: dataSpans, loose, hiddenFlags: marks.has(MARKS.expansion), product });
  const markList = [...marks];
  const certain = groups.some(group => group.certain);
  if (!groups.length || !markList.length) return { action: 'none', kind: 'none', oversize: false, limit: null, size, certain, groups, marks: markList, reason: null, shell };
  const action = unattended ? 'deny' : 'ask';
  const reason = `危険な語の組（${groupText(groups)}）があり、読み切れない書き方（${markList.join('、')}）を含むため、${unattended ? '無人の実行では止めます' : '承認を求めます'}。分けて単純な形で書き直せば自動で判定できます。`;
  return { action, kind: 'gate', oversize: false, limit: null, size, certain, groups, marks: markList, reason, shell };
}
