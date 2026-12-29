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
import { BUN_BUILTIN, DATABRICKS_COMMANDS, NPM_SCRIPT_SUBCOMMANDS, PNPM_BUILTIN, RUNNER_EXEC_SUBCOMMANDS, SCRIPT_FILE, WRITE_PROGRAMS, YARN_BUILTIN, dangerOf, databricksInvoked, databricksMentions, gitConfigWrite, isAnchor, namesGuardedPlace, nodeRunAt } from './danger-words.mjs';
import { CMD_ENTRY_CANDIDATE, cmdBlankRealNode, cmdEntryName, cmdRealNode, cmdRereadCharacters } from './cmd-entry.mjs';
import { bashPlace, fileVariableCount, movesProcessDirectory, namesRelativeProvider, parseCommands, pipeWriteUnreadable, pipelineWriteTargets, programName } from './shell-parse.mjs';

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
  comment: 'コメント', verbatim: 'PowerShell の --%（行末まで生の文字列）', pipe: 'パイプの入力を受ける書き込み（対象を読み切れない）',
  unplaced: '場所が決まらないパス（~-・~名前・/proc/… など）への書き込み',
  rule1: '危険な語が段の先頭のプログラムの外にある（規則 1）', rule2: 'データでない引用の中に危険な語がある（規則 2）',
  // cmd.exe を通る入口の PC（Windows）だけで付く印。この印は、危険な語の組が無くても判定を決める（judged の cmdReread の枝）。
  reread: 'cmd の読み直し',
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
// ハーネスの CLI の、要件定義の記録の下位コマンドごとの答えの旗（閉じた一覧。人の答えの文をそのまま記録する旗で、値は実行されない）。
// 段のプログラムが node で、第 1 引数（旗でない）が tools/harness.mjs で終わるパスで、その直後の語が下の下位コマンドと一致する時だけ、
// MESSAGE_FLAGS にその行の旗を足す（間に旗を挟む形・node の旗が前にある形・表の外の下位コマンドと旗は足さない）。
// パスの末尾で見分けるのは緩める範囲を狭めるためで、安全の境界ではない（MESSAGE_FLAGS は node の任意のスクリプトで効く）。
// 足す時は、関門の要件の「語を拾う範囲」と試験をそろえる。
// 足すのは、入力の空でない文（段）が全部、下の閉じた一覧のどれかの形の時だけ（answerCalls）。一覧に無い文が 1 つでもあれば、どの呼び出しにも足さない
// （今までの判定に戻る）。同じ入力の別の文が、node の名前の指す先・読み込むコード・環境を変えられるため（別名・関数の定義、PATH や NODE_OPTIONS への代入、
// 配列への代入、printf -v・read、PowerShell の function:・alias:・env: の場所、cmd の path・mklink など）、だめな形を挙げて塞ぐのをやめ、
// 通す形だけを挙げる（読むだけの databricks の証明 readStatement と同じ流儀）。
// 1. ハーネスの CLI の呼び出し: 先頭の語が、引用もパスも拡張子も無い小文字の node（./node・node.exe・NODE・"node"・代入の前置きのある形は一覧に無い）。
//    次の語が tools/harness.mjs で終わるパス（字のままの語か、引用 1 つの語。末尾の tools/harness.mjs は大文字と小文字を区別しない: Windows と macOS の
//    既定のファイルシステムは区別しないので、Tools/Harness.MJS も同じファイルを指す）。残りの語は、字のままの語（ANSWER_WORD）・変数だけの語（$I・${I}）・
//    引用 1 つの語（'…'・"…"。--旗="…" の形も）。引用の中身は見ない（データの位置の守りと規則 2 が見る）。答えの旗の無い呼び出しもこの形。
// 2. 場所の移動: cd（PowerShell の読み方では Set-Location も。cmd の読み方では /d を置ける）と、字のままのパスか引用 1 つのパス 1 つ。
//    パスは通す形だけを挙げる（answerPath。相対・ドライブ・区切り 1 つで始まる形で、字は 文字・数字と _ . \ / + - と半角の空白だけ。先頭が区切り 2 つの
//    遠い場所、ドライブの形でない : のある語、- で始まる語、? ・$ ・` などの字のある語、先頭か末尾が半角の空白の語、空の語は一覧に無い）。1 のスクリプトのパスも同じ。
// 3. 代入だけの文: bash の読み方の 名前=値（値は引用 1 つで囲んでもよい）、PowerShell の読み方の $名前 = '値'（二重引用の "値" も）。名前は閉じた一覧（answerName）、
//    値は通す字だけ（ANSWER_VALUE）。PATH・path・NODE_…・BASH_CMDS[…]・env:・function:・alias: などは、名前の一覧に無いので通らない。
// 4. PowerShell の読み方の、字のままの if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }（この並びだけ。前は入力の先頭・; ・改行、後ろは ; ・改行・入力の終わり）。
// 5. パイプの直後の決まった受け手（ANSWER_RECEIVERS。引数は道具と旗の閉じた一覧 TOOLS と readReceiver が確かめる）。受け手の位置の文は、この形だけ。
// 6. echo と、字のままの語・変数だけの語・引用 1 つの語だけの引数（PowerShell の読み方では - で始まる引数を置けない）。
// cmd の読み方では 1・2・5 だけ。コメントの形は無い（# が引用の外にある入力は、引用の境目を信じないのでデータの位置を作らない）。
// 文と文の区切りは ; ・&& ・|| ・改行と、受け手の前の | だけ（cmd の読み方では ; は区切りにならない）。単独の & ・|& ・( ) ・{ }（4 を除く）・置換・
// ヒアドキュメントがあれば足さない。語と語の間に書けるのは、空白とタブ、1 と 5 の文の最初の語より後ろのリダイレクト（READ_REDIRECTS）、
// bash の読み方の行継続（空白の後ろの \ と LF）だけ。引用の外の CR は、PowerShell・cmd の読み方の行末（CR と LF）だけ。
// 入力全体の生の文字列に当てる検査は置かない（答えの文の中の path=・PATH・alias・export は、文の形が一覧に入っていれば通る）。
// 見えない物: 前の呼び出しで同じ端末に残した別名・関数・環境（どのコマンドの判定にも共通）、cd の先と今の場所にあるファイルの中身。
// 今までの 12 個の文言の旗の扱いは、この条件で変えない。
const HARNESS_CLI_SCRIPT = /(?:^|[\\/])tools[\\/]harness\.mjs$/i;
// 代入だけの文の名前（閉じた一覧）: 英字 1 字と、下の名前だけ。形で決めない（PATH・path・IFS・ENV・PS4 などシェルと node が読む名前を通さない）。
// PowerShell の変数の名前は大文字小文字を区別しないので、小文字にして照らす。
const ANSWER_NAMES = new Set(['id', 'ID', 'Id', 'intake', 'INTAKE', 'item', 'ITEM', 'key', 'KEY', 'name', 'NAME']);
const answerName = (name, shell) => /^[A-Za-z]$/.test(name) || ANSWER_NAMES.has(shell === 'powershell' ? name.toLowerCase() : name);
// 代入の値に通す字: 文字・数字（日本語の字を含む）と _ . , : / @ % + -（空白・引用符・$ ・` ・~ ・= ・区切り・囲み・glob の字は通さない）。
const ANSWER_VALUE = /^[\p{L}\p{N}\p{M}_.,:/@%+-]*$/u;
// 字のままの語に通す字: 文字・数字と _ . : / \ + - =（= は先頭に置けない: zsh は =名前 をプログラムのパスに置き換える）。\ は PowerShell・cmd のパスの区切り
// （bash の読み方では逃がし文字なので、語が字のままでなくなる）。空白の類・全角の記号・くせ字のハイフンは文字でも数字でもないので通らない。
const ANSWER_WORD = /^[\p{L}\p{N}\p{M}_.:/\\+-][\p{L}\p{N}\p{M}_.:/\\+=-]*$/u;
const ANSWER_VARIABLE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
// 引用の前に置ける字のままの部分（--旗= ・-旗= の形だけ）。
const ANSWER_FLAG_PREFIX = /^--?[A-Za-z][A-Za-z0-9-]*=$/;
const ANSWER_EXIT = 'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }';
const ANSWER_SEPARATORS = new Set([null, ';', '&&', '||', '\n', '|']);
const ANSWER_EMPTY_SEPARATORS = new Set([null, ';', '\n']);
const ANSWER_MOVES = { bash: new Set(['cd']), powershell: new Set(['cd', 'set-location']), cmd: new Set(['cd']) };
// 受け手（出力を表示・絞り込み・数えるだけの道具。書く道具の tee と、道具と旗の一覧 TOOLS に無い道具は入れない）。
const ANSWER_UNIX_RECEIVERS = ['head', 'tail', 'grep', 'egrep', 'fgrep', 'jq', 'wc', 'sort', 'uniq', 'cut', 'tr', 'cat'];
const ANSWER_RECEIVERS = {
  bash: new Set(ANSWER_UNIX_RECEIVERS),
  powershell: new Set([...ANSWER_UNIX_RECEIVERS, 'select-object', 'select-string', 'sort-object', 'measure-object', 'format-table', 'format-list', 'out-string', 'findstr']),
  cmd: new Set(['findstr', 'sort']),
};
const ANSWER_BLANK = /^[ \t]*$/;
const answerLiteral = word => bareWord(word) && ANSWER_WORD.test(word.raw);
const answerVariable = word => bareWord(word) && ANSWER_VARIABLE.test(word.raw);
// 引用 1 つの語（'…'・"…"。字句の走査が 1 つの引用として読み、閉じの引用符で語が終わる）。flag: 前に --旗= を置いた形も認めるか。
function answerQuoted(source, word, flag = false) {
  if (word.escaped || word.catSubstitution || word.parts.length !== 1) return false;
  const [part] = word.parts;
  const open = source[part.start - 1];
  if ((open !== "'" && open !== '"') || source[part.end] !== open || part.end + 1 !== word.end) return false;
  const prefix = source.slice(word.start, part.start - 1);
  return prefix === '' || (flag && ANSWER_FLAG_PREFIX.test(prefix));
}
// パスの語（字のままの語か引用 1 つの語）。だめな形を挙げて外すのでなく、通す形だけを挙げる（語の値に当てる）:
// - 空でない。
// - 先頭の形が、相対（先頭の字が \ ・/ ・- でない）、ドライブ（英字 1 字・: ・区切り 1 つ。C:\…・C:/…）、区切り 1 つで始まる形のどれか
//   （区切り 1 つ: すぐ後ろが区切りでない）。先頭が区切り 2 つの語（\\host\…・//host/…・\/host/…・/\host\…。Windows は区切りを混ぜた形も
//   同じ遠い場所として読む）は通さない。
// - ドライブの 2 字目の : のほかに : が無い（FileSystem::\\host\share・HKLM:\…・env:・function:・file://…・http://…・C:proj・x:tools/harness.mjs は通さない）。
// - 字は、文字・数字・結合文字（濁点やアクセントの記号を別の字で持つ名前。異体字セレクターも）と _ . \ / + - 、半角の空白（引用 1 つの語の中だけに現れる）だけ。? ・* ・$ ・` ・~ ・= ・@ ・% ・! ・( ) ・, ・# ・タブ・CR・LF・全角の空白などの
//   ある語は通さない（\??\UNC\host\share\… は Windows の特別な名前空間の書き方で、? で落ちる）。
// - 半角の空白は語の中ほどだけ（先頭と末尾には置けない）。cmd の cd は、引用の中の先頭と末尾の空白を落として読むので、cd " \\host\share" は \\host\share と
//   同じ先を指す（語の字の並びと、シェルが使うパスが食い違う）。"C:/my proj"・"営業 部/売上" は通す。
// 見えない物: 英字 1 字のドライブ（X:\…）がネットワークの場所や PowerShell のドライブを指していても、形からは分からない。
const ANSWER_DRIVE = /^[A-Za-z]:[\\/](?![\\/])/;
const ANSWER_PATH = /^[\p{L}\p{N}\p{M}_.\\/+ -]+$/u;
function answerPath(source, word) {
  if (!answerLiteral(word) && !answerQuoted(source, word)) return false;
  const { value } = word;
  if (value.startsWith(' ') || value.endsWith(' ')) return false;
  // ドライブの形は、ドライブの 2 字（英字と :）を除いた残りを見る（残りは区切りで始まる）。
  if (ANSWER_DRIVE.test(value)) return ANSWER_PATH.test(value.slice(2));
  return ANSWER_PATH.test(value) && !value.startsWith('-') && !/^[\\/]{2}/.test(value);
}
// 段の中の語でない所（段の先頭から最初の語まで・語と語の間・最後の語から段の終わりまで）に書いてよい物だけがあるか。
// redirects: 最初の語より後ろに、書いてよいリダイレクト（前は空白、後ろは空白か段の終わり）を置けるか。
function answerGaps(source, segment, shell, redirects) {
  if (segment.heredocs.length) return false;
  const { words } = segment;
  let from = segment.start;
  for (let index = 0; index <= words.length; index += 1) {
    const last = index === words.length;
    let gap = source.slice(from, last ? segment.end : words[index].start);
    if (last && shell !== 'bash' && segment.sep === '\n') gap = gap.replace(/\r$/, '');
    if (!last) from = words[index].end;
    if (ANSWER_BLANK.test(gap) && (gap !== '' || index === 0 || last)) continue;
    if (index === 0 || !/^[ \t]/.test(gap)) return false;
    const tokens = gap.split(/[ \t]+/);
    for (const [at, token] of tokens.entries()) {
      if (token === '' || (shell === 'bash' && token === '\\\n')) continue;
      if (!redirects || !READ_REDIRECTS[shell].includes(token) || (!last && at === tokens.length - 1)) return false;
    }
  }
  return true;
}
// 1 つの文（段）が、閉じた一覧のどの形か。一覧に無ければ null。piped: パイプの直後の文（受け手の位置）。
function answerStatement(source, segment, shell, piped) {
  const { words } = segment;
  const head = words[0];
  const name = bareWord(head) ? (shell === 'bash' ? head.raw : head.raw.toLowerCase()) : '';
  if (piped) {
    if (!ANSWER_RECEIVERS[shell].has(name) || !readReceiver(words, shell) || !closedTool(segment) || !answerGaps(source, segment, shell, true)) return null;
    return words.slice(1).every(word => answerLiteral(word) || answerQuoted(source, word)) ? 'tool' : null;
  }
  if (head.raw === 'node') {
    const script = words[1];
    if (!script || !HARNESS_CLI_SCRIPT.test(script.value) || !answerPath(source, script) || !answerGaps(source, segment, shell, true)) return null;
    return words.slice(2).every(word => answerLiteral(word) || answerVariable(word) || answerQuoted(source, word, true)) ? 'call' : null;
  }
  if (!answerGaps(source, segment, shell, false)) return null;
  if (ANSWER_MOVES[shell].has(name)) {
    const at = shell === 'cmd' && words.length === 3 && bareWord(words[1]) && words[1].raw.toLowerCase() === '/d' ? 2 : 1;
    return words.length === at + 1 && answerPath(source, words[at]) ? 'move' : null;
  }
  if (shell === 'cmd') return null;
  if (head.raw === 'echo') {
    for (const word of words.slice(1)) {
      if (shell === 'powershell' && word.raw.startsWith('-')) return null;
      if (!answerLiteral(word) && !answerVariable(word) && !answerQuoted(source, word)) return null;
    }
    return 'echo';
  }
  if (words.some(word => word.escaped || word.catSubstitution)) return null;
  // 代入だけの文。生の字で照らす（通す字に、引用符・$ ・空白・区切りが無いので、字句の走査とシェルの読み方がずれない）。
  if (shell === 'bash') {
    const match = words.length === 1 ? /^([A-Za-z]+)=(?:([^'"]*)|(['"])([^'"]*)\3)$/su.exec(head.raw) : null;
    return match && answerName(match[1], shell) && ANSWER_VALUE.test(match[2] ?? match[4]) ? 'assignment' : null;
  }
  const match = /^\$([A-Za-z]+)[ \t]*=[ \t]*(['"])([^'"]*)\2$/su.exec(source.slice(head.start, words.at(-1).end));
  return match && answerName(match[1], shell) && ANSWER_VALUE.test(match[3]) ? 'assignment' : null;
}
// 入力の空でない文が全部、閉じた一覧のどれかの形の時だけ、答えの旗を足してよい段（ハーネスの CLI の呼び出し）の集合を返す。一覧に無い文があれば null。
// all: 空の段を含む全部の段（headOf を通した後）。
function answerCalls(source, shell, all) {
  const calls = new Set();
  let piped = false;
  for (let index = 0; index < all.length; index += 1) {
    const segment = all[index];
    const next = all[index + 1];
    // 区切りは、字句の走査が読んだ字のまま（|& や、本文を読み飛ばした所が無い）。
    if (next ? source.slice(segment.end, next.start) !== segment.sep : segment.sep !== null) return null;
    // 4. PowerShell の読み方の if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }。字句の走査は if・条件・空・本体の 4 つの段に分ける。
    if (shell === 'powershell' && segment.sep === '(' && segment.words.length === 1 && segment.words[0].raw === 'if') {
      const start = segment.words[0].start;
      const block = all[index + 3], after = all[index + 4];
      if (piped || !ANSWER_EMPTY_SEPARATORS.has(segment.previous) || !ANSWER_BLANK.test(source.slice(segment.start, start)) || !source.startsWith(ANSWER_EXIT, start)) return null;
      if (!block || block.sep !== '}' || block.end !== start + ANSWER_EXIT.length - 1 || !after || after.words.length || !ANSWER_EMPTY_SEPARATORS.has(after.sep)) return null;
      index += 3;
      continue;
    }
    if (!ANSWER_SEPARATORS.has(segment.sep)) return null;
    if (!segment.words.length) {
      if (piped || !ANSWER_EMPTY_SEPARATORS.has(segment.sep) || !answerGaps(source, segment, shell, false)) return null;
      continue;
    }
    const kind = answerStatement(source, segment, shell, piped);
    if (!kind) return null;
    if (kind === 'call') calls.add(segment);
    piped = segment.sep === '|';
  }
  return piped ? null : calls;
}
export const HARNESS_ANSWER_FLAGS = Object.freeze([
  Object.freeze({ subcommand: Object.freeze(['intake', 'answer']), flags: Object.freeze(['--answer']) }),
  Object.freeze({ subcommand: Object.freeze(['intake', 'brief', 'set']), flags: Object.freeze(['--answer', '--key', '--ask']) }),
  Object.freeze({ subcommand: Object.freeze(['intake', 'question', 'add']), flags: Object.freeze(['--question']) }),
]);
const HARNESS_ANSWER_SETS = HARNESS_ANSWER_FLAGS.map(({ subcommand, flags }) => ({ subcommand, flags: new Set([...MESSAGE_FLAGS, ...flags]) }));
// args: 段の引数（args[0] がスクリプト）。当たる行があれば、その行の旗を足した集合。無ければ MESSAGE_FLAGS。
function harnessMessageFlags(args) {
  if (!HARNESS_CLI_SCRIPT.test(args[0].value)) return MESSAGE_FLAGS;
  const row = HARNESS_ANSWER_SETS.find(({ subcommand }) => subcommand.every((name, index) => args[index + 1]?.value === name));
  return row ? row.flags : MESSAGE_FLAGS;
}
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
// ---- 名前の字（日本語の名前だけを理由に「文字の揺れ」の印にしない字） ----
// 範囲で書く（Unicode の性質では書かない。性質の中身は Unicode の版で増える）: ひらがな・繰り返しの記号（ゝゞ）・カタカナ・長音と繰り返しの記号（ーヽヾ）・
// 々〆・漢字（CJK 統合漢字と拡張 A）。合わせて 27,767 字。どの字も、NFKC で変わらず、大文字と小文字を持たず、ASCII の字を含まない（試験が全部の字で確かめる）。
// 入れない字: 全角の英数と記号、全角の空白、半角カタカナ、結合の濁点、互換漢字、康熙部首、異体字セレクター、〇（別のコードページで tab や O に化ける）、
// ・（制御文字に化ける）、ほかの言語の字、サロゲート（BMP の外の字）。1 字でもあれば、今までどおり印にする。
export const NAME_RANGES = Object.freeze([[0x3041, 0x3096], [0x309D, 0x309E], [0x30A1, 0x30FA], [0x30FC, 0x30FE], [0x3005, 0x3006], [0x3400, 0x4DBF], [0x4E00, 0x9FFF]].map(range => Object.freeze(range)));
// 空白の無い引用の中だけで、名前の字と同じに扱う記号（、。「」『』）。引用の外では今までどおり印。
export const NAME_QUOTED_MARKS = Object.freeze([0x3001, 0x3002, 0x300C, 0x300D, 0x300E, 0x300F]);
const nameCode = code => {
  if (code < 0x3005 || code > 0x9FFF) return false;
  for (const [from, to] of NAME_RANGES) if (code >= from && code <= to) return true;
  return false;
};
// 引用の中身の、ASCII の外の字と制御文字が、名前の字と上の記号だけか。
const quotedNames = text => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if ((code > 0x7e || code < 0x20) && !nameCode(code) && !NAME_QUOTED_MARKS.includes(code)) return false;
  }
  return true;
};
const hex4 = code => `\\u${code.toString(16).padStart(4, '0')}`;
const NAME_CLASS = NAME_RANGES.map(([from, to]) => `${hex4(from)}-${hex4(to)}`).join('');
// 名前の字のある語の閉じた形: 名前の字・ASCII の英数字と _ . / \ + - , だけ。先頭にだけドライブ（英字 1 字・: ・区切り）を置ける。
// ~ ・$ ・= ・* ・? ・{ ・[ ・@ ・% ・! ・^ ・` ・# と、ドライブの後ろ以外の : は無い。
const NAME_WORD = new RegExp(`^(?:[A-Za-z]:(?=[\\\\/]))?[${NAME_CLASS}A-Za-z0-9_.\\\\/+,-]+$`);
// 段のプログラムの語として読み切れる形（ASCII の名前かパス）。
const NAME_PROGRAM = /^[A-Za-z0-9_.\\/][A-Za-z0-9_.\\/:+-]*$/;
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
// PowerShell の、名前がファイルの場所の変数の語（${C:\x\a.txt}・$C:a・${FileSystem::…}）は、代入の左辺なら細かい判定が 1 つずつ書き込み先にする
// （shell-parse.mjs の psAssignments）。空白を挟まなければ 1 語にいくつも書ける（${C:a},${C:b},${C:c}=1,2,3）ので、語の中の数も語に数える
// （数えないと、cd を 5 回と 1 語に 1,900 個の形が、見積もりの上では書き込み先 352 件で、細かい判定に 35〜55 秒かかった）。
// 引用符の中と、ヒアドキュメントの本文の中も数える（数える側に倒す。ほかの語は、引用の中とヒアドキュメントの本文では数えない）。
// 数えるのは、PowerShell の読み方の時と、ほかの読み方で入力に pwsh・powershell の字がある時（引用やヒアドキュメントで書いたスクリプトを
// PowerShell へ渡す形。細かい判定は、その中の代入も書き込み先にする。数えないと、cd を 5 回と pwsh -Command '…1 語に 1,880 個…' の形で 34 秒かかった）。
// bash の ${v:-x} を、PowerShell を起こさない入力で数えない。
const POWERSHELL_MENTIONED = /pwsh|powershell/i;
const fileVariables = raw => (raw.includes('$') ? fileVariableCount(raw) : 0);
// filed: 名前がファイルの場所の変数の語を数える時は、入力の文字列（ヒアドキュメントの本文を取り出す）。数えない時は null（上の注記）。
function countLexed({ all }, shell, filed = null) {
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
    if (filed !== null) {
      for (const target of segment.redirects) words += fileVariables(target.raw);
      for (const body of segment.heredocs) words += fileVariables(filed.slice(body.start, body.end));
    }
    for (const word of segment.words) {
      if (filed !== null) words += fileVariables(word.raw);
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
  const filed = shell === 'powershell' || POWERSHELL_MENTIONED.test(s) ? s : null;
  const size = { chars: s.length, ...countLexed(lexed, shell, filed) };
  if (lexed.sawDetailed) {
    const skipped = countLexed(lex(s, shell, { detailed: true }), shell, filed);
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
// PowerShell の $ の読み方（bash の変数の名前は ASCII だけなので、bash の読み方では見ない）。
// PowerShell は ASCII の外の文字・数字も変数の名前として読む（"$値段 …"・"US$建て…" は、実行の時に変数の値に置き換わる）。$ のすぐ後ろのコードポイントが
// 文字・数字・結合文字（サロゲートペアはコードポイントで見る）か、^ ・: の時も展開と読む。結合文字と BMP の外の文字は、止める側に倒して拾う。
const PS_NAME_START = /^[\p{L}\p{N}\p{M}^:]/u;
const psNameAt = (s, at) => PS_NAME_START.test(s.slice(at, at + 2));
// PowerShell の自動変数 $null・$true・$false（値が決まっているので展開に数えない）。後ろに名前の字が続く時（$nullable・$null値・$true:x）は別の変数。
// 後ろの 1 字はコードポイントで見るので、$false の 6 字と後ろの 2 字（サロゲートペア）までを渡す。
// 名前は ASCII の大文字と小文字だけで照らす（旗 i を付けない）。旗 i と u を一緒に付けると Unicode の畳み込みになり、ſ（U+017F）が s に当たって、
// $falſe（PowerShell では別の名前の変数になりうる）を自動変数と読んでしまう。
const PS_AUTOMATIC = /^\$(?:[nN][uU][lL][lL]|[tT][rR][uU][eE]|[fF][aA][lL][sS][eE])(?![\p{L}\p{N}\p{M}_:])/u;
const psAutomaticAt = (s, at) => PS_AUTOMATIC.test(s.slice(at, at + 8));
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
    // 名前の字のある語が、リダイレクトの先・ヒアドキュメントの区切りの位置にある時は、今までどおり印。
    if (expect && word.named) marks.add(MARKS.drift);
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
  // plain: 閉じた引用で、中に印になる書き方（展開・逃がし・置換）が無い。この時だけ、名前の字と引用の中の記号を印にせず、語に覚える
  // （word.named。scanCommand が語の位置と形で決める）。
  const addPart = (start, end, inner, plain = false) => {
    const current = word;
    current.value += inner;
    current.quoted = true;
    const spaced = /\s/.test(inner);
    current.parts.push({ start, end, inner, spaced });
    if (!spaced && nonAscii(inner)) { if (plain && quotedNames(inner)) current.named = true; else marks.add(MARKS.drift); }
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
    addPart(at + 1, end, shell === 'powershell' ? inner.replace(/''/g, "'") : inner, true);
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
    let index = at + 1, inner = '', closed = false, plain = true;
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
        if ('"$`\\'.includes(next) && next) { marks.add(MARKS.escape); quotesClean = false; plain = false; inner += next; index += 2; continue; }
      }
      if (shell === 'powershell' && ch === '`') { marks.add(MARKS.escape); quotesClean = false; plain = false; inner += s[index + 1] ?? ''; index += 2; continue; }
      if (shell !== 'cmd' && ch === '$') {
        const sub = shell === 'bash' && s[index + 1] === '(' ? catSubstitution(index) : null;
        if (sub) { inner += s.slice(sub.bodyStart, sub.bodyEnd); word.catSubstitution = true; plain = false; index = sub.close + 1; continue; }
        const automatic = shell === 'powershell' && psAutomaticAt(s, index);
        if (!automatic && (/[A-Za-z_{(0-9?!@#*$-]/.test(s[index + 1] ?? '') || (shell === 'powershell' && psNameAt(s, index + 1)))) { marks.add(MARKS.expansion); quotesClean = false; plain = false; }
      }
      if (shell === 'bash' && ch === '`') { marks.add(MARKS.expansion); quotesClean = false; plain = false; }
      inner += ch;
      index += 1;
    }
    if (!closed) { marks.add(MARKS.quote); quotesClean = false; }
    addPart(at + 1, Math.min(index, s.length), inner, closed && plain);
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
    if (shell === 'powershell' && psAutomaticAt(s, at)) { startWord(at).value += '$'; return at; }
    if (/[A-Za-z_{0-9?!@#*$-]/.test(next) || (shell === 'powershell' && psNameAt(s, at + 1))) {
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
    // ASCII の外の字と制御文字は「文字の揺れ」の印。名前の字だけは印にせず、語に覚える（word.named。scanCommand が語の位置と形で決める）。
    if (code < 0x20 || code === 0x7f || code > 0x7e) { const current = startWord(index); if (nameCode(code)) current.named = true; else marks.add(MARKS.drift); current.value += ch; continue; }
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
    // /x/…・/cygdrive/… の形や相対の形でも、字の上で直すと /proc/ の下の場所が決まらない所に届く行き先（/c/../proc/1/cwd・../../proc/1/cwd）は確定しない。
    const mount = context.shell === 'bash' && ((/^\//.test(target) && !/^\/(?:[a-z]\/|cygdrive\/)/i.test(target)) || (target.includes('proc') && bashPlace(target).unplaced));
    if (attached || POP_VERBS.has(program) || (context.shell === 'bash' && PS_ONLY_CD.has(program)) || index !== 0 || context.cds > 1
      || targets.length !== 1 || /^[-~+]/.test(target) || mount || segment.sep === '||' || (segment.sep === '&' && context.shell !== 'cmd')) marks.add(MARKS.place);
  }
}

// ---- データの位置 ----
// 文言の旗の値（下位コマンドごと）。値の語の範囲を返す。
// answerFlags: ハーネスの CLI の答えの旗（HARNESS_ANSWER_FLAGS）も見るか。scanCommand が、入力の全部の文が閉じた一覧の形の時の、
// ハーネスの CLI の呼び出しの段だけ真にする（answerCalls。cmd の読み方で入力に ' ・%名前% がある時も見ない）。
// 既定は見ない（.git を指す語の検査は、今までの 12 個の旗の値だけを除く）。
function messageSpans(segment, answerFlags = false) {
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
  else if (MESSAGE_INTERPRETERS.has(program) && args[0] && !args[0].value.startsWith('-') && SCRIPT_FILE.test(args[0].value)) { flags = program === 'node' && answerFlags ? harnessMessageFlags(args) : MESSAGE_FLAGS; from = 1; }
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
// bash の段に、場所が決まらない書き方で始まる書き込み先があるか。見るのは、リダイレクト先（読む < を除く）と、書き込みの語
// （danger-words.mjs の WRITE_PROGRAMS と、細かい判定が書込み先を読む sed・perl・git・fsutil）の段の引数（名前=値 の値も。dd の of=、--output= など）。
// 読むだけの道具の引数（cat /proc/cpuinfo・ls ~名前）、その場で書き換える旗（-i・--in-place）の無い sed・perl の引数、ファイルを書き換える操作
// （checkout・restore・rm・mv・clean）の無い git の引数は見ない（書き込みの語の決まりは danger-words.mjs、読み方は edit-records.mjs の commandTargetsAs と同じ）。
// 写す・移す道具は、写し元の引数にも印が付く（元と先を見分けない。止める側）。
// ~ で始まる書き方は、bash が広げる形の時だけ見る: 引用していない語の先頭（引用した '~$x.docx' は字のままの名前）と、引用していない 名前=~…
// （名前は変数の名前の形。dd の of=~-/x）。名前が変数の名前の形でない --output=~名前 と、引用した語の中の ~（"https://…?user=~bob"）は、
// bash が広げない字のままの名前なので見ない（Git Bash の bash 5.2 で確かめた）。/proc/ の形は、引用や名前の形に関係なく見る。
const PLACE_WRITERS = new Set(['sed', 'perl', 'git', 'fsutil']);
const IN_PLACE_FLAG = /^(?:-i|--in-place|-[a-z]*i)/;
const GIT_FILE_WRITE = /^(?:checkout|restore|rm|mv|clean)$/i;
function unplacedWrite(segment) {
  const unplaced = (value, raw) => (value[0] !== '~' || raw[0] === '~') && bashPlace(value).unplaced;
  if (segment.redirects.some(target => target.op !== '<' && unplaced(target.value, target.raw))) return true;
  if (!WRITE_PROGRAMS.has(segment.program) && !PLACE_WRITERS.has(segment.program)) return false;
  if ((segment.program === 'sed' || segment.program === 'perl') && !segment.args.some(arg => IN_PLACE_FLAG.test(arg.value))) return false;
  if (segment.program === 'git' && !segment.args.some(arg => GIT_FILE_WRITE.test(arg.value))) return false;
  return segment.args.some(arg => {
    if (unplaced(arg.value, arg.raw)) return true;
    const at = arg.value.indexOf('='), written = arg.raw.indexOf('=');
    if (at <= 0 || written <= 0) return false;
    const value = arg.value.slice(at + 1);
    return value[0] === '~' ? /^[A-Za-z_]\w*$/.test(arg.raw.slice(0, written)) && unplaced(value, arg.raw.slice(written + 1)) : unplaced(value, '');
  });
}

// ---- 名前の字のある語（日本語の名前のファイル・枝・文言）を「文字の揺れ」の印にするか ----
// 字句の走査は、名前の字（NAME_RANGES）だけが理由の語を印にせず、語に覚える（word.named）。ここで、次の全部を満たす語だけを印にしない。
// 1 つでも外れる語があれば、今までどおり印。印そのもの・ほかの印・危険な語の組の数え方は変えない。
// 1. 位置: 段のプログラムの語より後ろの語。段は、代入の前置きが無く、プログラムの語が引用も逃がしも無い ASCII の名前かパスで、前置き・別のシェルへの受け渡し
//    （sudo・env・xargs・sh・command など。WRAPPERS）・制御の語（for・function・if など）・宣言の語（export・set など）・alias でない。
//    プログラムの語・代入の語は印。リダイレクトの先・ヒアドキュメントの区切りは、字句の走査が印にする。
// 2. 形: 次のどれか。どれも、逃がし文字（bash の \ ・PowerShell の ` ・cmd の ^）が無く、値が - で始まらず、bash の読み方でなければ / でも始まらない（旗の位置）。
//    - 引用の無い語で、閉じた形（NAME_WORD）。
//    - 語の全体が引用 1 つ（'…'・"…"）で、中に $ と `（cmd の読み方では % ・! ・^ も）が無い。ほかの ASCII の字は、英字の名前の時と同じ扱い（引用の中の展開・逃がしは、字句の走査が印にする）。
//    - 引用と引用の外の字がつながった語（docs/"設計".md）は、bash の読み方で、引用符を除いた字の並びが値と同じで、値が閉じた形の時だけ
//      （-"設計"・"設計"$X・--file="設計" は印。PowerShell は '設計'-r を名前と旗の 2 つに読むので、PowerShell・cmd の読み方では印）。
// 3. 語の前が空白・タブ・改行で、後ろが空白・タブ・改行・; ・& ・| か入力の終わり（括弧・波括弧・リダイレクトの記号に直に付いた語は印）。
// 4. 入力にコメント（# ・<# #> ・rem ・::）が無い。コメントのある入力は、今までどおり印。
// 残る弱さ: 名前の字の中には、cp932 の 2 バイト目が \ や | になる字（ソ・表・ポ など）がある。文字を ANSI として読む古いプログラムが受けると読み違える
// （印で承認に回していた時も、防げていなかった）。
const nameProgramRead = segment => {
  const head = segment.words[0];
  if (segment.head !== 0 || !segment.program || !bareWord(head) || !NAME_PROGRAM.test(head.raw)) return false;
  return !WRAPPERS.has(segment.program) && !KEYWORDS.has(head.value.toLowerCase()) && !KEYWORDS.has(segment.program) && !DECLARE.has(segment.program) && segment.program !== 'alias';
};
const nameValueClosed = (value, shell) => NAME_WORD.test(value) && !value.startsWith('-') && (shell === 'bash' || !value.startsWith('/'));
function nameWordClosed(source, word, shell) {
  if (word.escaped || word.catSubstitution) return false;
  if (!word.quoted) return word.raw === word.value && nameValueClosed(word.value, shell);
  if (word.parts.length === 1) {
    const [part] = word.parts;
    const open = source[part.start - 1];
    if ((open === "'" || open === '"') && part.start - 1 === word.start && source[part.end] === open && part.end + 1 === word.end) {
      // 引用の中の $ と ` は、後ろが名前の字だと字句の走査が展開と読まない（bash の変数の名前は ASCII だけ）。英字の名前なら展開の印になる形なので、印のまま。
      // cmd の読み方では、引用の中でも効く展開の字（% ・!）と ^ も同じ。
      return !/[$`]/.test(word.value) && !(shell === 'cmd' && /[%!^]/.test(word.value)) && !word.value.startsWith('-') && (shell === 'bash' || !word.value.startsWith('/'));
    }
  }
  return shell === 'bash' && word.raw.replace(/['"]/g, '') === word.value && nameValueClosed(word.value, shell);
}
const NAME_BEFORE = /[ \t\r\n]/, NAME_AFTER = /[ \t\r\n;&|]/;
const nameWordApart = (source, word) => NAME_BEFORE.test(source[word.start - 1] ?? '') && (word.end >= source.length || NAME_AFTER.test(source[word.end]));
function namedWordsUnread(source, segments, marks, shell) {
  const commented = marks.has(MARKS.comment);
  for (const segment of segments) {
    let read = null;
    for (let index = 0; index < segment.words.length; index += 1) {
      const word = segment.words[index];
      if (!word.named) continue;
      if (commented || index === 0) return true;
      read ??= nameProgramRead(segment);
      if (!read || !nameWordApart(source, word) || !nameWordClosed(source, word, shell)) return true;
    }
  }
  return false;
}

// 文字列を走査して、段・印・出力の流れ・データの範囲を返す（危険な語の組は見ない）。
// lexed: 大きさの検査で走査した結果（gateOf が渡す。同じ文字列を 2 回走査しない）。
export function scanCommand(text, { shell = 'bash' } = {}, lexed = null) {
  const s = String(text ?? '');
  const { segments, all, marks, quotesClean: lexClean, processSubstitution, braceExpansion } = lexed ?? lex(s, shell);
  let quotesClean = lexClean;
  // 文字の揺れ: PowerShell のくせ字の引用符は引用の中でも印にし、引用の境目を信じない。
  if (shell === 'powershell' && hasCurly(s)) { marks.add(MARKS.drift); quotesClean = false; }
  // cmd の展開（%名前%・!名前!）は引用の中でも効き、展開した値の中の引用符で引用が閉じる（--summary "%X% …" の値がコマンドになりうる）。
  // この形がある入力では、文言の旗の値をデータにしない（表示・検索の道具の引数とヒアドキュメントの本文の扱いは変えない）。
  // 見るのは、同じ行に % が 2 つ、または ! が 2 つある形（間は 1 字以上。空白・タブがあってもよい）。cmd は % と % の間を、置き換えの式（%PATH:;= %）も
  // 空白のある名前（%my var%）も変数の参照として読む。「5% 以上と 10% 以上」のような文も当たる（止めすぎの側）。% が 1 つだけの行は当たらない。
  // 印「置換・展開」も同じ式で付ける。置き換えの式の中に空白を置いて旗や下位コマンドを隠した形（git push %OS:Windows_NT=--force origin% main・
  // databricks bundle %OS:Windows_NT=deploy -t% prod）を承認に回すため（印が付くと、git の旗は展開に隠れうる形として組に数え、databricks の呼び出しは
  // 組と印がそろう）。印は文言の旗の値の中に限らず、同じ行のどこにあっても付く。
  // cmd の ' は引用にならず、値が語に割れる（--answer 'git push --force' は値の語が 'git だけ）。' がある入力では、ハーネスの CLI の答えの旗を足さない
  // （今までの 12 個の文言の旗の扱いは変えない。足した旗で、今まで承認だった形を通る形にしない）。
  let cmdExpansion = false, cmdQuote = false;
  if (shell === 'cmd') {
    if (/%[^%\r\n]+%|![^!\r\n]+!/.test(s)) { marks.add(MARKS.expansion); cmdExpansion = true; }
    if (s.includes("'")) { marks.add(MARKS.cmd); cmdQuote = true; }
  }
  if (/GIT_CONFIG_(?:PARAMETERS|COUNT|KEY|VALUE)|--config-env/i.test(s)) marks.add(MARKS.config);
  // 遠い場所を指すパス（\\host\…・\\?\…・\\.\…・//host/…）。URL の :// は除く。
  if (/(?:^|[\s"'=(,:])\\\\[^\s\\]/.test(s) || /(?:^|[\s"'=(,])\/\/[^\s/]/.test(s)) marks.add(MARKS.remote);
  // 前置きの \??\（NT の名前の書き方）は \\?\ と同じ場所を指す。後ろがドライブ（\??\C:\…）なら細かい判定が場所を確かめるので印にしない。
  // それ以外（\??\UNC\host\…・\??\Volume{…}\… など）は、\\?\ の時と同じく遠い場所を指すパスの印にする。
  if (/(?:^|[\s"'=(,:])\\\?\?[\\/](?![A-Za-z]:)/.test(s)) marks.add(MARKS.remote);
  const context = { shell, cds: 0 };
  for (const [index, segment] of segments.entries()) {
    headOf(segment, marks);
    readSegment(segment, index, marks, context);
  }
  // bash の、場所が決まらない書き方（~-・~名前・~数字、/proc/ の下で今の場所・根に読み替えられない場所。shell-parse.mjs の bashPlace）で始まる書き込み先。
  // シェルと OS が実行の時に決める場所なので、細かい判定は書き込み先を確かめられない。cd の行き先は「場所の変化が確定しない」の印（readSegment）。
  if (shell === 'bash' && (s.includes('~') || s.includes('proc')) && segments.some(unplacedWrite)) marks.add(MARKS.unplaced);
  if (context.cds && segments.some(segment => segment.sep === '||')) marks.add(MARKS.place);
  // PowerShell の相対の provider の表記（FileSystem::名前）は、PowerShell の今の場所ではなく、プロセスの作業フォルダーから読まれる。同じ入力に
  // プロセスの作業フォルダーを変える語（[Environment]::CurrentDirectory への代入、SetCurrentDirectory の呼び出し、名前で指す反射など）があると、書き込み先の場所を
  // 確かめられないので、場所の変化が確定しない印にする（細かい判定は、読めた書込み先を止める。edit-records.mjs の PROCESS_MOVED）。
  // 見るのは入力の文字列（どのシェルの読み方でも。引用・入れ子の中でも。shell-parse.mjs の movesProcessDirectory・namesRelativeProvider）。
  // 値を読むだけの形（$d = [Environment]::CurrentDirectory）と、相対の provider の表記が無い形には付けない。
  if (movesProcessDirectory(s) && namesRelativeProvider(s)) marks.add(MARKS.place);
  // cmd のコメント（rem と ::）。bash・PowerShell の # と同じく印にし、引用の境目を信じない。
  if (shell === 'cmd' && segments.some(segment => segment.program === 'rem' || segment.words[segment.head]?.value.startsWith('::'))) { marks.add(MARKS.comment); quotesClean = false; }
  // 名前の字のある語のうち、位置か形が決まりの外の語があれば、文字の揺れの印（コメントの印が決まった後に見る）。
  if (!marks.has(MARKS.drift) && namedWordsUnread(s, segments, marks, shell)) marks.add(MARKS.drift);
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
  // ハーネスの CLI の答えの旗を足してよい段（入力の全部の文が閉じた一覧の形の時だけ。answerCalls の注記）。無ければ null。
  const answerable = dataAllowed && !cmdExpansion && !cmdQuote ? answerCalls(s, shell, all) : null;
  for (const segment of segments) {
    if (dataAllowed && segment.program) {
      if (!cmdExpansion) dataSpans.push(...messageSpans(segment, answerable?.has(segment) ?? false));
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

// ---- メタデータを読むだけの databricks の呼び出しの証明 ----
// 入力の中の databricks の呼び出しが全部「メタデータを読むだけ」と証明できた時に限り、上限の内側の判定（judged）で databricks の組を数えない。
// 証明できない呼び出しが 1 つでもあれば今までどおり数える。危険な語の表（danger-words.mjs）・oversized・今の細かい判定は変えない。
// 読むだけの対（命令群ごとの操作の閉じた一覧）: Databricks CLI v1.6.0 に実在し、help の文面でメタデータだけを読むと分類できた 2 語の命令だけ
// （どの命令群でも list・get・get-permissions・get-permission-levels のうち実在して分類できたものと、命令群を限った操作）。
// 一覧に無い命令群・操作（CLI の新しい版で増えたものを含む）は証明しない。名前だけで足さない（global-init-scripts get はスクリプトの中身を返す）。
// 一覧は試験（tests/command-gate.test.mjs の「読むだけの databricks AC-3」）が要件書の表の写しと数で照らす。足す時は要件書・ここ・試験の 3 か所をそろえる。
export const DATABRICKS_READ = Object.freeze(Object.fromEntries(Object.entries({
  'alerts': 'list get',
  'alerts-legacy': 'list get',
  'apps': 'list get get-permissions get-permission-levels get-deployment list-deployments get-update',
  'artifact-allowlists': 'get',
  'auth': 'profiles',
  'bundle': 'validate summary schema',
  'catalogs': 'list get',
  'clean-room-asset-revisions': 'list get',
  'clean-room-assets': 'list get',
  'clean-room-auto-approval-rules': 'list get',
  'clean-room-task-runs': 'list',
  'clean-rooms': 'list get',
  'cluster-policies': 'list get get-permissions get-permission-levels',
  'clusters': 'list get get-permissions get-permission-levels spark-versions list-node-types list-zones',
  'connections': 'list',
  'consumer-fulfillments': 'list get',
  'consumer-installations': 'list',
  'consumer-listings': 'list get',
  'consumer-personalization-requests': 'list get',
  'consumer-providers': 'list get',
  'current-user': 'me',
  'dashboards': 'list get',
  'data-sources': 'list',
  'entity-tag-assignments': 'list get',
  'experiments': 'get-permissions get-permission-levels',
  'external-locations': 'list get',
  'fs': 'ls',
  'functions': 'list get',
  'git-credentials': 'list get',
  'global-init-scripts': 'list',
  'grants': 'get get-effective',
  'groups': 'list get',
  'groups-v2': 'list get',
  'instance-pools': 'list get get-permissions get-permission-levels',
  'instance-profiles': 'list',
  'ip-access-lists': 'list get',
  'jobs': 'list get get-permissions get-permission-levels get-run list-runs',
  'knowledge-assistants': 'get-permissions get-permission-levels',
  'lakeview': 'list get',
  'libraries': 'cluster-status all-cluster-statuses',
  'metastores': 'list get current summary',
  'model-registry': 'get-permissions get-permission-levels',
  'model-versions': 'list get',
  'notification-destinations': 'list',
  'online-tables': 'get',
  'permissions': 'get get-permission-levels',
  'pipelines': 'get get-permissions get-permission-levels get-update list-updates list-pipelines',
  'policy-families': 'list get',
  'provider-exchange-filters': 'list',
  'provider-exchanges': 'list get',
  'provider-files': 'list',
  'provider-listings': 'list get',
  'provider-personalization-requests': 'list',
  'provider-provider-analytics-dashboards': 'get',
  'provider-providers': 'list get',
  'providers': 'list get',
  'quality-monitors': 'get',
  'queries': 'list get',
  'queries-legacy': 'list get',
  'recipient-federation-policies': 'list',
  'recipients': 'list get',
  'registered-models': 'list get',
  'repos': 'list get get-permissions get-permission-levels',
  'schemas': 'list get',
  'secrets': 'list-scopes list-secrets list-acls get-acl',
  'service-principals': 'list get',
  'service-principals-v2': 'list get',
  'serving-endpoints': 'list get get-permissions get-permission-levels',
  'shares': 'list get',
  'storage-credentials': 'list get',
  'supervisor-agents': 'get-permissions get-permission-levels',
  'system-schemas': 'list',
  'tables': 'list get exists list-summaries',
  'users': 'list get get-permissions get-permission-levels',
  'users-v2': 'list get get-permissions get-permission-levels',
  'vector-search-endpoints': 'get-permissions get-permission-levels',
  'volumes': 'list read',
  'warehouses': 'list get get-permissions get-permission-levels get-workspace-warehouse-config',
  'workspace': 'list get-permissions get-permission-levels get-status',
  'workspace-bindings': 'get',
}).map(([group, verbs]) => [group, Object.freeze(verbs.split(' '))])));
const READ_PAIRS = new Set(Object.entries(DATABRICKS_READ).flatMap(([group, verbs]) => verbs.map(verb => `${group} ${verb}`)));
// 操作の語までに置いてよい旗（次の語が値。--profile=値 の形も）。ほかの旗（--log-file・--debug・-e など）と -- があれば証明しない。
const READ_FLAGS = new Set(['-p', '--profile', '-t', '--target', '-o', '--output']);
// 文の形の閉じた一覧（readStatement）。入力の全部の文が、この一覧のどれかの形の時だけ証明する。一覧に無い文が 1 つでもあれば証明しない。
// 同じ入力の別の文が、受け手の名前や環境の意味を変えられるため（代入・配列への代入・declare・printf -v・read・shopt・cd・リダイレクトで変数へ書く形）、
// だめな形を挙げて塞ぐのをやめ、通す形だけを挙げる。
// 文の先頭に置いてよい制御の語（bash と PowerShell の読み方。KEYWORDS・DATABRICKS_CONTROL は使わない。cmd の読み方では 1 つも認めない）。
// do・then・else は、後ろに何も無い形（行を分けた書き方）と for の前にも置ける。while・until の後ろは、読むだけの databricks の呼び出しだけ。
const READ_LEAD = new Set(['do', 'then', 'else', 'elif', 'if', '!']);
const READ_PLAIN_LEAD = new Set(['do', 'then', 'else']);
const READ_LOOP = new Set(['while', 'until']);
const READ_CLOSE = new Set(['done', 'fi']);
// for の変数の名前の閉じた一覧: 小文字 1 字（a〜z）か、下の名前だけ。大文字の名前は、子のプロセスへ渡る環境変数と重なりうる。
// 小文字の名前にも、zsh が特別に扱う変数（module_path・fpath・cdpath・manpath・histchars・path・status・prompt・commands・functions・aliases・argv・options）が
// あるので、形で決めず、挙げた名前だけを通す。
const READ_LOOP_NAMES = new Set(['id', 'job', 'run', 'tbl', 'table', 'schema', 'catalog', 'name', 'item', 'target', 'profile', 'env', 'pipeline', 'cluster', 'app', 'warehouse', 'volume']);
const loopName = raw => /^[a-z]$/.test(raw) || READ_LOOP_NAMES.has(raw);
// 受け手の uniq に置ける引数（短い旗だけ）。位置引数（- を含む。uniq 入力 出力 の 2 つ目はファイルへ書く）があれば証明しない。
const READ_UNIQ_FLAG = /^-[A-Za-z][A-Za-z0-9]*$/;
// 変数だけの語（$名前・"$名前"・"${名前}"・${名前}）。for の語の並びと echo の引数に置ける。
const READ_VARIABLE = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|"\$[A-Za-z_][A-Za-z0-9_]*"|"\$\{[A-Za-z_][A-Za-z0-9_]*\}")$/;
// 引用の外に書いてよいリダイレクト（字のままのこの形だけ。前は空白、後ろは空白・改行・段の区切り・入力の終わり）。ほかの < と > があれば証明しない
// （> ファイル・> variable:r・> Env:名前・> function:名前・< ファイル）。2>&1 はどの読み方でも、2>/dev/null は bash、2>$null は PowerShell の読み方だけ。
const READ_REDIRECTS = { bash: ['2>&1', '2>/dev/null'], powershell: ['2>&1', '2>$null'], cmd: ['2>&1'] };
// 語と語の間（段の先頭から最初の語まで、最後の語から段の終わりまでを含む）に書いてよいもの: 空白・改行と、上のリダイレクト、bash の行継続。
// 行継続は \ と LF だけ（\ と CR と LF は、bash・zsh では CR の逃がしで、次の LF で文が切れる。字句の走査は行継続と読むので、証明の側で落とす）。
const READ_GAP = /2>&1|2>\/dev\/null|2>\$null|\\\n/g;
const READ_BLANK = /^[ \t\r\n]*$/;
// 字面の語（引用・逃がし・置換・展開・glob・波括弧の無い語）と、プログラムの語から操作の語までの範囲に置いてよい文字（字面の語・= ・空白とタブだけ。
// 行継続・リダイレクト・改行があれば証明しない: jobs get\ 改行 -run-output は bash では jobs get-run-output）。
// @ は入れない（PowerShell のスプラッティング @x は、旗の値の位置から操作の語より前を変数の中身で差し替えられる）。
const READ_LITERAL = /^[A-Za-z0-9_.\/:+-]+$/;
const READ_SPAN = /^[A-Za-z0-9_.\/:+= \t-]+$/;
// 操作の語のすぐ後ろに置いてよい文字（空白・改行・段の区切り。get$X を操作の語の続きと読まない）。
const READ_VERB_END = /[ \t\r\n;|&]/;
// 段の前と後ろの区切り（プログラムの位置と、段の終わり）。
const READ_BEFORE = new Set([null, ';', '&&', '||', '|', '\n', '&']);
// 付いてよい印（閉じた一覧）。入力に付いた読み切れない印が、これ以外を 1 つでも含めば証明しない
// （入れ子・前置き・インタプリタへの文字列・ヒアドキュメント・設定・ランナー・場所・一覧に無い代入・単独の &・逃がし文字・cmd の書き方・文字の揺れ・
// 閉じていない引用・遠い場所・--%・規則 2 が付いた入力は、今までどおり databricks の組を数える）。
const READ_MARKS = new Set([MARKS.expansion, MARKS.control, MARKS.comment, MARKS.rule1]);
// 入力のどこかにあれば証明しない書き方（生の文字列で見る。引用の中・コメントの中でも）。
// 囲みと置換（$( ・バッククォート・<( ・>( ・@( ・@{ ・<# ）、<<（ヒアドキュメント・here-string）、$' ・$" 、${名前} でない ${ 、直後が LF でない \
// （\ と CR と LF も含む。字句の走査は行継続と読むが、bash・zsh は CR の逃がしと読み、次の LF で文を切る: 後ろの行に一覧に無い文を隠せる）、
// 単独の CR（字句の走査は空白と読むが、シェルは語の一部として読む: jobs get<CR>-run-output）、くせ字の引用符。
// 理由: 字句の走査と実際のシェルで、引用・コメント・本文の境目がずれる書き方がある。ずれた所にはパイプと受け手を隠せるので、境目のずれない書き方だけを証明する。
const READ_RAW = /\$\(|`|<\(|>\(|@\(|@\{|<#|<<|\$['"]|\$\{(?![A-Za-z0-9_]+\})|\\(?!\n)|\r(?!\n)|[\u2018-\u201F\u00AB\u00BB\uFF02\uFF07]/;
// 引用の中に書いてよい文字（英数字・空白と _ . , : / = + - @ % [ ] * ?。二重引用の中は $名前 と ${名前} も）。区切り・囲み・引用符・\ ・# ・! ・^ ・改行は書けない。
const READ_SINGLE = /^[A-Za-z0-9 \t_.,:\/=+\-@%\[\]*?]*$/;
// 二重引用の中は 1 文字ずつ走査する（選択の重なる繰り返しの正規表現は、$名前 を並べた後ろに書けない字を置いた入力で指数的に後戻りした）。
// 走査は文字数に比例する: 書いてよい字は 1 文字進み、$ は後ろの 名前 か {名前} をまとめて読む。
const READ_QUOTED_CHAR = /[A-Za-z0-9 \t_.,:\/=+\-@%\[\]*?]/;
const READ_NAME_START = /[A-Za-z_]/;
const READ_NAME_CHAR = /[A-Za-z0-9_]/;
function readDouble(text) {
  for (let at = 0; at < text.length; at += 1) {
    const ch = text[at];
    if (ch !== '$') { if (!READ_QUOTED_CHAR.test(ch)) return false; continue; }
    if (text[at + 1] === '{') {
      let end = at + 2;
      while (end < text.length && READ_NAME_CHAR.test(text[end])) end += 1;
      if (end === at + 2 || text[end] !== '}') return false;
      at = end;
    } else {
      if (!READ_NAME_START.test(text[at + 1] ?? '')) return false;
      at += 1;
      while (at + 1 < text.length && READ_NAME_CHAR.test(text[at + 1])) at += 1;
    }
  }
  return true;
}
// コメントの中に書いてよい文字（英数字・空白と _ . , : / = + -）。引用符・区切りは書けない。
const READ_COMMENT = /^[A-Za-z0-9 \t_.,:\/=+-]*$/;
// 入力のどこかにあれば証明しない名前（databricks の指す先・設定の場所・接続先・読み込むライブラリを、代入の前置きでなくても変えられる:
// export PATH=/x:/usr/bin; databricks …・$env:USERPROFILE = …; databricks …・export HTTPS_PROXY=…; databricks …）。
// PATH・PATHEXT・HOME・USERPROFILE・APPDATA・LOCALAPPDATA・XDG_CONFIG_HOME・_PROXY で終わる名前の語と、DATABRICKS_・LD_・DYLD_・BUNDLE_・TF_ で始まる名前。
// 大文字小文字は問わない（Windows の環境変数）。引用で割った名前（HO''ME）も見るため、引用符と逃がし文字を除いた形でも照らす。
const READ_ENVIRONMENT = /(?<![A-Za-z0-9_.\/-])(?:(?:PATH(?:EXT)?|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|[A-Za-z0-9_]*_PROXY)(?![A-Za-z0-9_-])|(?:LD|DYLD|BUNDLE|TF)_)|DATABRICKS_/i;
const READ_QUOTING = /[\\'"`^]/g;
// パイプの受け手に置いてよい道具（読み方ごとの閉じた一覧。出力を表示・絞り込み・数えるだけの道具）。一覧に無い受け手が入力のどこかに 1 つでもあれば証明しない
// （| sh・| xargs …・| python -u・| $SHELL・| while read l; do $l; done・| psql・| crontab -。sed・awk・xargs・インタプリタ・ForEach-Object は入れない。
// less・more（! でコマンドを走らせられる）・rg（--pre がプログラムを走らせる）・yq も入れない）。
const READ_TOOLS = ['head', 'tail', 'grep', 'egrep', 'fgrep', 'jq', 'wc', 'sort', 'uniq', 'cut', 'tr', 'column', 'cat', 'tee', 'nl', 'fold', 'rev', 'tac'];
// PowerShell の where・Where-Object・?・%・ForEach-Object は受け手にしない（受けた行ごとに式やスクリプトを走らせる道具）。
const READ_POWERSHELL_TOOLS = ['select-object', 'select-string', 'sort-object', 'measure-object', 'format-table', 'format-list', 'convertfrom-json', 'convertto-json', 'out-string',
  'out-host', 'findstr', 'select', 'measure', 'ft', 'fl'];
const READ_RECEIVERS = { bash: new Set(READ_TOOLS), powershell: new Set([...READ_TOOLS, ...READ_POWERSHELL_TOOLS]), cmd: new Set(['findstr', 'sort']) };
// PowerShell の読み方で、コマンドレット・別名・関数として解決されうる受け手（cat・tee・sort と PowerShell の道具）は、引数に変数・スプラッティング・
// スクリプトブロックがあれば証明しない（Where-Object { … }・Sort-Object $sb・Get-Content -Path { … } は、受けた行ごとにスクリプトを走らせる）。
const READ_POWERSHELL_EXTERNAL = new Set(['head', 'tail', 'grep', 'egrep', 'fgrep', 'jq', 'wc', 'uniq', 'cut', 'tr', 'column', 'nl', 'fold', 'rev', 'tac', 'findstr']);
// sort の引数: 字面の語だけ。-- で始まる語（--compress-program=プログラム は、受けた中身を別のプログラムへ流しうる）、o・T・S を含む - の語
// （-o ファイル・-T 場所・-S 大きさ と、それを含む束）、cmd・PowerShell の読み方の / で始まる語（sort /o ファイル）があれば証明しない。
const sortArgument = (word, shell) => literalWord(word) && !word.raw.startsWith('--') && !/^-.*[oTS]/.test(word.raw) && (shell === 'bash' || !word.raw.startsWith('/'));
// PowerShell のコマンドレットの、出力を変数へ入れる旗（-OutVariable・-PipelineVariable・Tee-Object の -Variable など。略記と別名も）。
// databricks … | tee -Variable r; & $r は、出力を変数へ入れて走らせられるので、受け手の引数にあれば証明しない。
const READ_CAPTURE = ['outvariable', 'pipelinevariable', 'variable', 'errorvariable', 'warningvariable', 'informationvariable'];
const READ_CAPTURE_ALIAS = new Set(['ov', 'pv', 'ev', 'wv', 'iv']);
const capturesVariable = word => {
  // 引用で割った旗の名前（-"OutVariable"）も、引用符を除いた形で見る。
  const raw = word.replace(/["']/g, '');
  if (!raw.startsWith('-')) return false;
  const name = raw.slice(1).replace(/:.*$/s, '').toLowerCase();
  return !name || READ_CAPTURE_ALIAS.has(name) || READ_CAPTURE.some(full => full.startsWith(name));
};
// 名前の付け替え（別名・関数の定義、探す先の付け替え、ファイルや文字列からの読み込み）。入力のどこかにあれば証明しない
// （alias head=sh; databricks … | head は、受け手の名前で出力を走らせられる）。
const READ_DEFINERS = new Set(['alias', 'unalias', 'function', 'filter', 'set-alias', 'new-alias', 'sal', 'nal', 'doskey', 'set-item', 'si', 'new-item', 'ni', 'hash', 'enable', 'source', 'eval',
  'trap', 'import-module', 'ipmo', 'invoke-expression', 'iex']);
// PowerShell の function:・alias: の場所への書き込みと、env: の場所をパスで指す形（Set-Content Env:/PATH …）。
const READ_DEFINED = /(?:function|alias):|env:[\\\/]/i;
const bareWord = word => !word.quoted && !word.escaped && word.raw === word.value;
const literalWord = word => bareWord(word) && READ_LITERAL.test(word.raw);
// 引用 1 つだけの語（'…'・"…"。中身の字は readOperators が入力全体で確かめてある）。
const quotedWord = word => word.raw.length >= 2 && (word.raw[0] === "'" || word.raw[0] === '"') && word.raw.indexOf(word.raw[0], 1) === word.raw.length - 1;
// 制御の語（文の先頭に置いてよい語・while・until）か。
const controlWord = word => bareWord(word) && (READ_LEAD.has(word.raw) || READ_LOOP.has(word.raw));
// 字句の走査（lex）と別に、生の入力を単純な規則だけで読み、引用とコメントの外にある段の区切りの字（| & ; 改行）を順に並べて返す。読めない入力は null（証明しない）。
// - 引用は ' … ' と " … " だけ（逃がし・入れ子は READ_RAW で除いてある）。中身は READ_SINGLE・READ_DOUBLE の文字だけ。閉じていなければ null。
// - コメントは、空白か行頭の後ろの # から行末まで。中身は READ_COMMENT の文字だけ。語の途中の # は null（PowerShell は引用の直後の # もコメントにする）。
// - 囲み（( ) { }。${名前} を除く）は null。databricks の呼び出しも受け手も、囲みの中には置けない。
// - リダイレクトは、字のままの 2>&1 と、bash の読み方の 2>/dev/null、PowerShell の読み方の 2>$null だけ（READ_REDIRECTS）。ほかの < と > は null
//   （ファイルへの書き込み・変数や環境の場所への書き込み（> variable:r・> Env:名前）・ファイルからの読み込みは、別の文の意味を変えられる）。
// - 行継続は \ と LF だけ（\ と CR と LF は null）。bash の読み方では空白の後ろにある時だけ（語の途中の行継続は、字句の走査が 2 語に分ける: head\ 改行 er）。
// - 引用の外の ! は、後ろが空白・改行・= の時だけ（否定の語と !=。対話のシェルの履歴の展開 !! ・!語 は null）。
// - cmd の読み方では # ・' ・% ・! ・^ があれば null（# はコメントにならず、' は引用にならず、% ! は展開、^ は逃がし）。; は cmd では段を分けない。
function readOperators(source, shell) {
  if (READ_RAW.test(source) || (shell === 'cmd' && /[#'%!^]/.test(source))) return null;
  let operators = '';
  for (let at = 0; at < source.length; at += 1) {
    const ch = source[at];
    if (ch === "'" || ch === '"') {
      const end = source.indexOf(ch, at + 1);
      if (end < 0 || !(ch === '"' ? readDouble(source.slice(at + 1, end)) : READ_SINGLE.test(source.slice(at + 1, end)))) return null;
      at = end;
    } else if (ch === '#') {
      if (at > 0 && !/[ \t\n]/.test(source[at - 1])) return null;
      const end = source.indexOf('\n', at) < 0 ? source.length : source.indexOf('\n', at);
      if (!READ_COMMENT.test(source.slice(at + 1, end).replace(/\r$/, ''))) return null;
      at = end - 1;
    } else if (ch === '\\') {
      if (shell !== 'bash') continue;
      if (source[at + 1] !== '\n' || (at > 0 && !/[ \t]/.test(source[at - 1]))) return null;
      at += 1;
    } else if (ch === '<' || ch === '>') {
      if (ch === '<' || source[at - 1] !== '2' || (at >= 2 && !/[ \t]/.test(source[at - 2]))) return null;
      const form = READ_REDIRECTS[shell].find(item => source.startsWith(item, at - 1));
      if (!form) return null;
      const end = at - 1 + form.length;
      if (end < source.length && !READ_VERB_END.test(source[end])) return null;
      at = end - 1;
    } else if (ch === '{' && source[at - 1] === '$') at = source.indexOf('}', at);
    else if ('(){}'.includes(ch) || (ch === '&' && source[at + 1] === '>')) return null;
    else if (ch === '!' && !/[ \t\r\n=]/.test(source[at + 1] ?? ' ')) return null;
    else if (ch === '|' || ch === '&' || ch === '\n' || (ch === ';' && shell !== 'cmd')) operators += ch;
  }
  return operators;
}
// 入力全体の条件（1 つでも外れれば、どの呼び出しも証明しない）。文の形の一覧（readStatement）に重ねて残す二重の守り。
function readInput(source, shell, lexed) {
  if (READ_ENVIRONMENT.test(source) || READ_ENVIRONMENT.test(source.replace(READ_QUOTING, ''))) return false;
  if (lexed.processSubstitution || READ_DEFINED.test(source)) return false;
  // 字句の走査が段の区切りとして読んだ字の並びが、生の入力の引用とコメントの外にある区切りの字の並びと同じ時だけ証明する
  // （字句の走査が引用の中と読んだ所に区切りがあれば、並びが合わない）。
  const { all } = lexed;
  const operators = readOperators(source, shell);
  if (operators === null || operators !== all.map(segment => segment.sep ?? '').join('')) return false;
  for (const segment of all) {
    // 名前を付け替える語。「.」（source）はプログラムの位置にある時だけ（引数の . は数えない）。
    for (const word of segment.words) if (READ_DEFINERS.has(word.value.toLowerCase())) return false;
    if (segment.words.find(word => !controlWord(word))?.value === '.') return false;
  }
  return true;
}
// 段の中の、語でもリダイレクトでもない所（段の先頭から最初の語まで・語と語の間・最後の語から段の終わりまで）が、空白・改行・書いてよいリダイレクト・
// bash の行継続だけか。字句の走査が語にしなかった字（リダイレクトの行き先・読み飛ばした記号）が残っていれば証明しない。
function readCovered(source, segment, shell) {
  if (segment.heredocs.length) return false;
  const target = shell === 'bash' ? '/dev/null' : shell === 'powershell' ? '$null' : null;
  if (!segment.redirects.every(item => item.raw === target)) return false;
  const blank = (from, to) => to <= from || READ_BLANK.test(source.slice(from, to).replace(READ_GAP, ''));
  let from = segment.start;
  for (const word of segment.words) {
    if (!blank(from, word.start)) return false;
    from = word.end;
  }
  return blank(from, segment.end);
}
// パイプの受け手の文（閉じた道具の一覧。先頭の語が道具の字面の名前で、制御の語・代入・変数・引用・パス付きの形は受け手にしない）。
function readReceiver(words, shell) {
  if (!words.length || !literalWord(words[0])) return false;
  const name = shell === 'bash' ? words[0].raw : words[0].raw.toLowerCase();
  if (!READ_RECEIVERS[shell].has(name)) return false;
  if (name === 'sort' && !words.slice(1).every(word => sortArgument(word, shell))) return false;
  if (name === 'uniq' && !words.slice(1).every(word => bareWord(word) && READ_UNIQ_FLAG.test(word.raw))) return false;
  if (shell === 'powershell' && !READ_POWERSHELL_EXTERNAL.has(name) && words.slice(1).some(word => /[$@{}]/.test(word.raw) || capturesVariable(word.raw))) return false;
  return true;
}
// for 名前 in 語 … の文。名前は閉じた一覧（loopName）、語は字面の語か変数だけの語。
function readLoop(words, at) {
  const name = words[at + 1], keyword = words[at + 2];
  if (!name || !keyword || !bareWord(name) || !loopName(name.raw) || !bareWord(keyword) || keyword.raw !== 'in') return false;
  for (let index = at + 3; index < words.length; index += 1) if (!literalWord(words[index]) && !READ_VARIABLE.test(words[index].raw)) return false;
  return true;
}
// echo の文。引数は、字面の語・変数だけの語・引用 1 つだけの語。PowerShell の読み方では - で始まる引数を置けない（echo は Write-Output の別名で、
// -OutVariable のような旗が出力を変数へ入れる）。
function readEcho(words, at, shell) {
  for (let index = at + 1; index < words.length; index += 1) {
    const word = words[index];
    if (shell === 'powershell' && word.raw.startsWith('-')) return false;
    if (!literalWord(word) && !READ_VARIABLE.test(word.raw) && !quotedWord(word)) return false;
  }
  return true;
}
// words の at の位置から始まる語の並びが、メタデータを読むだけの databricks の呼び出しだと証明できるか。操作の語より後ろの引数は見ない。
// 囲みは入力のどこにも無い（readOperators）ので、段はどれも深さ 0。代入の前置き（X=1 databricks …）は付けられない（先頭の語が databricks でなくなる）。
function readOnlyCall(source, segment, words, at, shell) {
  const head = words[at];
  if (!head || head.raw !== 'databricks' || !bareWord(head)) return false;
  const positionals = [];
  let last = head;
  for (at += 1; at < words.length && positionals.length < 2; at += 1) {
    const word = words[at];
    if (!bareWord(word)) return false;
    last = word;
    if (!word.raw.startsWith('-')) { if (!READ_LITERAL.test(word.raw)) return false; positionals.push(word.raw); continue; }
    const equals = word.raw.indexOf('=');
    if (!READ_FLAGS.has(equals < 0 ? word.raw : word.raw.slice(0, equals))) return false;
    if (equals >= 0) { const value = word.raw.slice(equals + 1); if (!READ_LITERAL.test(value) || value.startsWith('-')) return false; continue; }
    const value = words[at + 1];
    if (!value || !literalWord(value) || value.raw.startsWith('-')) return false;
    at += 1;
    last = value;
  }
  if (positionals.length < 2 || !READ_PAIRS.has(`${positionals[0]} ${positionals[1]}`)) return false;
  if (!READ_SPAN.test(source.slice(head.start, last.end))) return false;
  if (last.end < source.length && !READ_VERB_END.test(source[last.end])) return false;
  // cmd の展開（%X%・!X!）は、操作より後ろに書いてもコマンドを差し込めるので、段にあれば証明しない。
  if (shell === 'cmd' && /[%!]/.test(source.slice(segment.start, segment.end))) return false;
  return READ_BEFORE.has(segment.sep) && READ_BEFORE.has(segment.previous);
}
// 1 つの文（段）が、閉じた一覧のどの形か。一覧に無ければ null。piped: パイプの直後の文（受け手の位置）。
// 1. 読むだけの databricks の呼び出し（'call'）。前に制御の語（READ_LEAD と、while・until）を置ける。
// 2. パイプの直後の決まった受け手。制御の語は置けない。受け手の位置の文は、この形だけ。
// 3. 制御の語だけの形: for 名前 in 語 …、done・fi だけの文、do・then・else だけの文。
// 4. echo と、決まった形の引数だけの文。
// 5. コメントだけの文と、文の後ろのコメント（# の語から段の終わりまでを除いて読む。中身の字は readOperators が確かめてある）。
// cmd の読み方では 1 と 2 だけ（制御の語・echo・コメントは 1 つも認めない）。
function readStatement(source, segment, shell, piped) {
  if (!readCovered(source, segment, shell)) return null;
  const comment = shell === 'cmd' ? -1 : segment.words.findIndex(word => word.raw.startsWith('#'));
  const words = comment < 0 ? segment.words : segment.words.slice(0, comment);
  if (piped) return readReceiver(words, shell) ? 'tool' : null;
  if (!words.length) return segment.redirects.length ? null : 'comment';
  if (shell === 'cmd') return readOnlyCall(source, segment, words, 0, shell) ? 'call' : null;
  if (words.length === 1 && bareWord(words[0]) && READ_CLOSE.has(words[0].raw)) return 'control';
  let at = 0, plain = true, loop = false;
  while (at < words.length && bareWord(words[at]) && READ_LEAD.has(words[at].raw)) { if (!READ_PLAIN_LEAD.has(words[at].raw)) plain = false; at += 1; }
  if (at < words.length && bareWord(words[at]) && READ_LOOP.has(words[at].raw)) {
    loop = true;
    at += 1;
    if (at < words.length && bareWord(words[at]) && words[at].raw === '!') at += 1;
  }
  if (at >= words.length) return plain && !loop ? 'control' : null;
  if (readOnlyCall(source, segment, words, at, shell)) return 'call';
  const head = words[at];
  if (loop || !bareWord(head)) return null;
  if (head.raw === 'for') return plain && readLoop(words, at) ? 'control' : null;
  if (head.raw === 'echo') return readEcho(words, at, shell) ? 'echo' : null;
  return null;
}
// 入力の中の databricks の呼び出しが、全部メタデータを読むだけと証明できたか（形の証明。付いてよい印は judged が確かめる）。
// 入力の全部の文が、閉じた一覧（readStatement）のどれかの形の時だけ証明する。一覧に無い文が 1 つでもあれば証明しない。
// 数の一致: 証明できた呼び出しの数が、入力全体の databricks の語の数（引用の中・コメントの中・データの位置も含む）と等しい時だけ。
function databricksReadOnly(source, shell, lexed) {
  if (!lexed || !source.includes('databricks') || !readInput(source, shell, lexed)) return false;
  let proven = 0, piped = false;
  for (const segment of lexed.all) {
    // 空の段（| の後ろの改行など）。| の後ろは改行だけを挟める。空の段の後ろが | の形は証明しない。
    if (!segment.words.length && !segment.redirects.length && !segment.heredocs.length) {
      if (segment.sep === '|' || (piped && segment.sep !== '\n')) return false;
      continue;
    }
    const kind = readStatement(source, segment, shell, piped);
    if (!kind) return false;
    if (kind === 'call') proven += 1;
    piped = segment.sep === '|';
  }
  return !piped && proven > 0 && databricksMentions(source) === proven;
}

// ---- 判定 ----
const groupText =groups => groups.map(group => `${group.id}: ${group.words.join(' ')}`).join('、');
// shell: 'bash' | 'powershell' | 'cmd'。product: null（案件でない）| { frozen: [承認済みの審判の凍結のパス] }。unattended: 無人（HARNESS_LOOP_ID・HARNESS_DRIVE_ID）。
// 大きさの上限を超えた時: 細かい判定をせず、1 回の走査で危険な語の組だけを見る。value は超えた大きさ（3 つの読み方の合計の時は note に書く）。
function oversized(source, { shell, product, unattended, limit, size, value = size[limit], note = '', lexed = null, entry = null, answerFile = true }) {
  const { groups } = dangerOf(source, { shell, loose: true, product });
  const certain = groups.some(group => group.certain);
  const action = certain || unattended ? 'deny' : 'ask';
  const reason = `長すぎて判定できない。分けて実行する（${limit} が ${note}${value} で、上限 ${LIMITS[limit]} を超えました）。`
    + (certain ? `確実な危険な語の組（${groupText(groups.filter(group => group.certain))}）があるため止めます。` : groups.length ? `危険な語の組: ${groupText(groups)}。` : '');
  // cmd の読み直し。上限の外でも、見える字がある時は対話でも止める。字数の上限の外（走査していない）は値を読めないので、入力の文字列の字で見る（止める側）。
  const reread = entry ? (lexed ? cmdReread(source, lexed.segments, lexed.marks, entry, shell) : cmdRereadUnread(source, entry)) : null;
  if (reread?.characters.length) {
    return { action: 'deny', kind: 'oversize', oversize: true, limit, size, certain, groups, marks: [MARKS.reread], shell, cmdReread: reread,
      reason: reason + cmdRereadReason(source, reread, { unattended, execPath: entry.execPath, answerFile }) };
  }
  return { action, kind: 'oversize', oversize: true, limit, size, certain, groups, marks: [], reason, shell };
}
// cmdEntry: cmd.exe を通る入口の見分け。{ platform, entryMachine: () => 真偽, execPath, shimmed: 名前 => 真偽 } の形
// （tools/lib/cmd-entry.mjs の createCmdEntry の返す値がこの形）。既定は null で、何も調べず今までと同じ判定。hook（hook-policy.mjs）は実際に調べる 1 組を渡す。
// platform が win32 でない時は、entryMachine も shimmed も呼ばず、今までと同じ判定。
// answerFile: 人の答えをファイルで渡す入口（intake brief set --file・intake answer --file）が tools/harness.mjs にあるか（理由の文だけに効く）。
export function gateOf(text, { shell = 'bash', product = null, unattended = false, cmdEntry = null, answerFile = true } = {}) {
  const source = String(text ?? '');
  const entry = cmdEntryContext(cmdEntry);
  const { size, lexed } = measure(source, shell);
  const limit = limitOf(size);
  if (limit) return oversized(source, { shell, product, unattended, limit, size, lexed, entry, answerFile });
  return judged(source, { shell, product, unattended, size, lexed, entry, answerFile });
}

// シェルの分からないツール（VS Code の run_in_terminal など）の判定。hook は bash・PowerShell・cmd のすべての読み方で細かい判定を回すので:
// - 大きさは、どれか 1 つの読み方で上限を超えたら全部を打ち切る。書き込み先の見積もり（targets）は、細かい判定が読み方の数だけ回るので、読み方ごとの和を上限と比べる。
// - 関門は deny > ask > none の強い方。同じ強さなら shells の順で先のもの。
const RANK = { none: 0, ask: 1, deny: 2 };
const strongest = results => results.reduce((best, result) => (RANK[result.action] > RANK[best.action] ? result : best));
export function gateOfShells(text, { shells = ['bash', 'powershell', 'cmd'], product = null, unattended = false, cmdEntry = null, answerFile = true } = {}) {
  const source = String(text ?? '');
  // 入口の見分けは、読み方の数だけ回る判定で 1 つを使い回す（入口の PC かを調べるのは 1 回まで）。
  const entry = cmdEntryContext(cmdEntry);
  if (shells.length === 1) return gateOf(source, { shell: shells[0], product, unattended, cmdEntry: entry, answerFile });
  const measured = shells.map(shell => ({ shell, ...measure(source, shell) }));
  const over = measured.find(item => limitOf(item.size));
  const targets = measured.reduce((sum, item) => sum + item.size.targets, 0);
  if (over) return strongest(measured.map(item => oversized(source, { shell: item.shell, product, unattended, limit: limitOf(over.size), size: item.size, value: over.size[limitOf(over.size)], lexed: item.lexed, entry, answerFile })));
  if (targets > LIMITS.targets) return strongest(measured.map(item => oversized(source, { shell: item.shell, product, unattended, limit: 'targets', size: item.size, value: targets, note: `${shells.length} つの読み方の合計で `, lexed: item.lexed, entry, answerFile })));
  return strongest(measured.map(item => judged(source, { shell: item.shell, product, unattended, size: item.size, lexed: item.lexed, entry, answerFile })));
}

// ---- cmd の読み直し（要件 2026-12-17「cmd.exe を通る入口で起こすコマンドの引数に、cmd が読み直す字がある時は、安全確認で止める」）----
// Windows では、プログラムを起こす入口（Volta の入口、.cmd・.bat）が引数の行を cmd.exe に読み直させる。その PC では、引用の中（データ）と読んだ値の中の
// " & | < > ^ 改行 %名前% が cmd に読まれ、別のコマンドが動くか値が変わって届く。危険な語の組の有無と関係なく、次の順で見る（軽い順）:
// 1. 字。値（語の、引用と逃がしの字を読んだ後の形。全部の段）に見える字があるか、値の見えない書き方（印「置換・展開」「閉じていない引用・$'…'」、
//    入口の名前の語のある段の PowerShell の ( … ) の引数と xargs。cmdHiddenArguments）があるか。
// 2. 入口の名前。1 に当たる時だけ、入力のどこかに入口の名前の語があるか（段の先頭に限らない。引用の中も）。
// 3. 入口の PC か。2 で名前（node・npm など。.cmd・.bat と実体の node の場所は PC を調べずに決まる）に当たった時だけ調べる（cmdEntry.entryMachine。1 回まで）。
// 見える字がある時は対話でも無人でも deny、値が見えないだけの時は対話は ask・無人は deny。
// 入口の見分けの 1 組（関門の中で使う形）。platform が win32 でなければ null（何も調べない）。entryMachine の結果は覚える。調べる途中の例外は入口（止める側）。
function cmdEntryContext(cmdEntry) {
  if (!cmdEntry || cmdEntry.platform !== 'win32') return null;
  if (cmdEntry.gateContext) return cmdEntry;
  const execPath = cmdEntry.execPath ?? process.execPath;
  let machine = null;
  const entryMachine = () => {
    if (machine === null) { try { machine = Boolean(cmdEntry.entryMachine()); } catch { machine = true; } }
    return machine;
  };
  const shimmed = name => { try { return Boolean(cmdEntry.shimmed?.(name)); } catch { return true; } };
  const entryName = word => {
    if (cmdEntryName(word, { platform: 'win32', entryMachine: false, execPath })) return true;
    if (!cmdEntryName(word, { platform: 'win32', entryMachine: true, execPath, shimmed: () => true })) return false;
    return cmdEntryName(word, { platform: 'win32', entryMachine: entryMachine(), execPath, shimmed });
  };
  return { gateContext: true, platform: 'win32', execPath, entryName };
}
// 入口の名前を拾う時に、入力の文字列を割る字（空白・引用符・シェルの区切り・= ,）。シェルの読み方に頼らない。
const CMD_ENTRY_TOKEN = /[^\s"'`;|&()<>{}=,]+/g;
// 入力の中の入口の名前の語（重複を除く）。語の候補は、シェルが読んだ語の値（空白のあるパスを 1 語として見る）と、入力の文字列を割った語の両方。
// 実体の node の場所（語の値の全体が同じ場所の語と、文字列の中の同じ場所の書き方）は、割る前に除く。
function cmdEntryNames(source, segments, entry) {
  let text = cmdBlankRealNode(source, entry.execPath);
  const seen = new Set(), names = [];
  const consider = token => {
    if (!CMD_ENTRY_CANDIDATE.test(token)) return;
    const key = token.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (entry.entryName(token)) names.push(token);
  };
  for (const segment of segments) for (const word of segment.words) {
    if (cmdRealNode(word.value, entry.execPath)) text = text.slice(0, word.start) + ' '.repeat(word.end - word.start) + text.slice(word.end);
    else consider(word.value);
  }
  for (const match of text.matchAll(CMD_ENTRY_TOKEN)) consider(match[0]);
  return names;
}
// 語の値の全体が入口の名前か（段の中の語として書かれた入口の名前。引用の中の文の一部は数えない）。
const cmdEntryWord = (word, entry) => CMD_ENTRY_CANDIDATE.test(word.value) && entry.entryName(word.value);
// 印の付かない、値の見えない渡し方。同じ段に入口の名前の語がある時だけ数える:
// - PowerShell の読み方で、段の語の後ろに ( … ) が続く形（node x.mjs ('a'+[char]38+'b')・node x.mjs (Get-Content f -Raw)。式の結果が引数になる）。
// - xargs の段（cat a.txt | xargs node x.mjs。標準入力の中身が引数になる）。
const XARGS_WORD = /^(?:.*[\\/])?xargs(?:\.exe)?$/i;
// xargs の段は、波括弧・括弧で切れた続き（xargs -I{} node x.mjs {} は { } で段が切れる）も同じ文として見る。
const BRACKET_SEPARATORS = new Set(['{', '}', '(', ')']);
function cmdHiddenArguments(segments, shell, entry) {
  let xargs = false;
  for (const segment of segments) {
    if (segment.words.some(word => XARGS_WORD.test(word.value))) xargs = true;
    const candidate = xargs || (shell === 'powershell' && segment.sep === '(');
    if (candidate && segment.words.some(word => cmdEntryWord(word, entry))) return true;
    if (!BRACKET_SEPARATORS.has(segment.sep)) xargs = false;
  }
  return false;
}
// 入口の名前と見える字の位置の関係（理由の文の案内を選ぶためだけに使う。判定には使わない）:
// 'same'（入口の名前の語のある段に字がある）・'split'（入口の名前の語のある段には字が無く、別の段にある）・'text'（入口の名前が、語の一部や引用の中の文にしか無い）。
function cmdRereadPlace(segments, entry) {
  let named = false;
  for (const segment of segments) {
    if (!segment.words.some(word => cmdEntryWord(word, entry))) continue;
    named = true;
    if (cmdRereadCharacters(segment.words.map(word => word.value)).length) return 'same';
  }
  return named ? 'split' : 'text';
}
// 返す値: null（当たらない）か { characters: [見える字], hidden: 値の見えない書き方があるか, names: [入口の名前の語], place }。
function cmdReread(source, segments, marks, entry, shell) {
  if (!entry) return null;
  const values = [];
  for (const segment of segments) for (const word of segment.words) values.push(word.value);
  const characters = cmdRereadCharacters(values);
  const hidden = marks.has(MARKS.expansion) || marks.has(MARKS.quote) || cmdHiddenArguments(segments, shell, entry);
  if (!characters.length && !hidden) return null;
  const names = cmdEntryNames(source, segments, entry);
  return names.length ? { characters, hidden, names, place: characters.length ? cmdRereadPlace(segments, entry) : null } : null;
}
// 字数の上限の外（走査していない入力）。値を読めないので、入力の文字列のどこかに字があれば見える字とみなす（改行は文の区切りでもあるので数えない）。
function cmdRereadUnread(source, entry) {
  const characters = cmdRereadCharacters([source]).filter(character => character !== '\n' && character !== '\r');
  if (!characters.length) return null;
  const names = cmdEntryNames(source, [], entry);
  return names.length ? { characters, hidden: true, names, place: 'unknown' } : null;
}
const CMD_CHARACTER_LABELS = { '\n': '改行（LF）', '\r': '改行（CR）', '%': '%（2 つ以上）' };
// 人の答えをファイルで渡す入口が使える記録のコマンド（intake brief set・intake answer）。
const ANSWER_FILE_COMMAND = /\bintake\s+(?:brief\s+set|answer)\b/;
const HARNESS_CLI = /tools[\\/]harness\.mjs/i;
// 理由の文（要件の決めること 5）。入口で起きる事、当たった字（か値が見えない事）、直し方。
function cmdRereadReason(source, reread, { unattended, execPath, answerFile }) {
  const names = [...new Set(reread.names.map(name => name.replace(/^.*[\\/]/, '').toLowerCase()))];
  const isNode = name => name === 'node' || name === 'node.exe';
  const others = names.filter(name => !isNode(name));
  const visible = reread.characters.length > 0;
  const characters = reread.characters.map(character => CMD_CHARACTER_LABELS[character] ?? character).join(' ');
  const parts = [`この PC では、${names.join('・')} が cmd.exe を通る入口（Volta など、.cmd・.bat）で起き、引数を cmd.exe が読み直します（読み切れない書き方: ${MARKS.reread}）。`];
  // 直し方は、案内どおりに打った形がこの関門を通る物だけを書く（通らない呼び方へ誘導しない）。
  parts.push(visible
    ? `値に cmd が読み直す字（${characters}）があり、値が変わるか別のコマンドが動くため止めます（承認しても同じ事が起きるので求めません）。`
    : `入力に値の見えない書き方（変数の展開・コマンドの置換・$'…'・PowerShell の ( ) の式・xargs で渡す引数）があり、cmd が読み直す字が入らない事を確かめられないため、${unattended ? '無人の実行では止めます' : '承認を求めます'}。変数や置換を使わず、値を直に書けば通ります（cmd が読み直す字の無い値の時）。`);
  // 入口の名前と字の位置で選ぶ案内（拒否は変えない）。位置を読めない時（字数の上限の外）は両方を短く書く。
  const split = 'コマンドを分けて 1 つずつ実行すれば通ります（変数（$X など）を使わず、値を直に書く。後ろに grep などをつながない）。';
  const text = '入口の名前（node など）が引用の中の文言にあるだけの時は、文言をコマンドの行に書かずにファイルで渡してください（git commit -F ファイル、gh pr create --body-file ファイル など）。';
  if (visible && reread.place === 'split') parts.push(split);
  if (visible && reread.place === 'text') parts.push(text);
  if (visible && reread.place === 'unknown') parts.push(`入口の名前のコマンドと、cmd が読み直す字のあるコマンドが別の時は、${split}`, text);
  // 実体の node の場所は、入口のコマンドの引数そのものに字がある時（と、位置を読めない時）だけ、最後の手として示す。
  const last = visible && (reread.place === 'same' || reread.place === 'unknown');
  const real = `最後の手: 実体の node の場所で呼び直せば、値はそのまま届きます（案件の許可の設定によっては承認を求められます）。bash: '${String(execPath).replaceAll('\\', '/')}' …、PowerShell: & '${execPath}' …。`;
  if (HARNESS_CLI.test(source)) {
    parts.push('人の言葉は、字を削らず、言い換えずに、そのまま渡してください。');
    if (answerFile && ANSWER_FILE_COMMAND.test(source)) parts.push('人の答えは、コマンドの行に書かずにファイルで渡せます: 編集の道具で docs/product/intake/<依頼>/answers.json に書き、node tools/harness.mjs intake brief set --id <依頼> --file docs/product/intake/<依頼>/answers.json（問いの答えは intake answer --id <依頼> --file …）で記録します。');
  }
  if (others.length) parts.push(`${others.join('・')} のような入口では、字のある引数をコマンドの行に書かず、設定のファイルに書くか、ファイルで渡してください。`);
  if (last && names.some(isNode)) parts.push(real);
  return parts.join('');
}

// PowerShell のパイプの入力を対象にして書き込む・消す受け手（Remove-Item・Move-Item・Rename-Item・Clear-Content・Set-Content・Add-Content と別名）のうち、
// 引数に対象が無く、前の段から対象を読めないものの名前（細かい判定と同じ読み方。shell-parse の pipelineWriteTargets・pipeWriteUnreadable。
// 今の場所の下と決まらないフォルダー（..・~・絶対パス）を絞らずに渡す一覧も、根を知らないここでは読めないものに数える）。
// 削除の語（受け手の段）と保護したパスの語（前の段）が別の段に分かれ、規則 1 の組にもならないので、印と組の両方にする。
function unreadablePipeWrites(source, shell) {
  if (!source.includes('|')) return [];
  let commands;
  // 読み分けに失敗した入力は細かい判定が同じ読み方で扱う（ここでは印を足さない）。
  try { commands = parseCommands(source, { shell }); } catch { return []; }
  const receivers = [];
  for (const command of commands) {
    const piped = pipelineWriteTargets(command);
    if (pipeWriteUnreadable(piped) && !receivers.includes(piped.receiver)) receivers.push(piped.receiver);
  }
  return receivers;
}
const PIPE_REWRITE = 'パイプの入力を受ける書き込みは、対象のパスを引数に書くか、`Get-Item パス | …` の形で書き直せば自動で判定できます。';
// ハーネスの記録のコマンド（要件定義の記録）がある入力で止めた時に、理由の文の後ろに足す書き直しの案内。
// コマンドを変数や関数に入れて呼ぶ形・出力を捨てる書き方は閉じた一覧（answerCalls）に無く、答えに危険な語があると承認の問いになる。書き直す時に人の言葉を
// 削って通す直し方をさせないための文で、判定（action・kind・groups・marks）は変えない。大きさの検査の理由の文には足さない。
// 当てるのは、入力の文字列に tools/harness.mjs（区切りは / か \。持ち主の見分け HARNESS_CLI_SCRIPT と同じく、大文字と小文字を区別しない）と
// intake の字（下位コマンド。CLI が区別するので、大文字と小文字を区別する）がある時だけ。
const RECORD_REWRITE = 'ハーネスの記録のコマンド（node tools/harness.mjs intake …）は、変数や関数に入れず、出力を捨てる書き方を付けずに、1 件ずつそのままの形で書き直してください。人の言葉（--quote・--answer の値）は削らず、言い換えずに書きます。';
const recordCommand = source => /tools[\\/]harness\.mjs/i.test(source) && source.includes('intake');

// 大きさの上限の内側の判定（読み切れない印と危険な語の組）。
function judged(source, { shell, product, unattended, size, lexed, entry = null, answerFile = true }) {
  const scan = scanCommand(source, { shell }, lexed);
  const { segments, marks, dataSpans } = scan;
  // パイプの入力を受ける書き込みで、対象を読み切れない形。受け手の名前そのものを危険な語の組（pipe-write）にも数える。
  const pipeReceivers = unreadablePipeWrites(source, shell);
  if (pipeReceivers.length) marks.add(MARKS.pipe);
  // 規則 1: 段ごとに、危険な語の組が出てくる段の先頭が、その組の起点のプログラムでない。
  // databricks の組は、databricks が CLI として呼ばれうる時（後ろに命令群の語がある、前置き・制御の語・代入・置換・別名の中か後ろにある。databricksInvoked）
  // だけ数える（ls databricks src・cp -r databricks backup の引数の databricks は数えない）。
  // 入力の中の databricks の呼び出しが全部メタデータを読むだけと証明できた時（databricksReadOnly）は、databricks の組を規則 1 にも最後の組の一覧にも数えない。
  // 形の証明は入力全体で 1 回だけ（databricks の組が出てきた時に初めて求める）。ほかの組の数え方は変えない。
  let invoked, readOnly;
  // 証明は、付いた印が全部「付いてよい印」（READ_MARKS）の時だけ使う（印は規則 1・2 で増えるので、使うたびに確かめる）。
  // 無人（unattended）では証明を使わない。今までどおり databricks の組を数えて deny（この証明で変わるのは対話の ask だけ）。
  const proven = () => !unattended && (readOnly ??= databricksReadOnly(source, shell, lexed)) && [...marks].every(mark => READ_MARKS.has(mark));
  const counts = group => group.id !== 'databricks' || (!proven() && (invoked ??= databricksInvoked(source, { exclude: dataSpans })));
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
  const found = dangerOf(source, { shell, exclude: dataSpans, loose, hiddenFlags: marks.has(MARKS.expansion), product }).groups;
  const kept = found.some(group => group.id === 'databricks') && proven() ? found.filter(group => group.id !== 'databricks') : found;
  const groups = pipeReceivers.length ? [...kept, { id: 'pipe-write', certain: false, words: pipeReceivers }] : kept;
  // cmd の読み直し。組と印の両方の規則とは別の枝で、危険な語の組が無くても決める（見える字は対話でも deny、値が見えないだけなら対話は ask・無人は deny）。
  // 印は、上の組の数え方（databricks の読むだけの証明）を変えないよう、組が決まった後に足す。
  const reread = cmdReread(source, segments, marks, entry, shell);
  if (reread) {
    marks.add(MARKS.reread);
    const action = reread.characters.length || unattended ? 'deny' : 'ask';
    const reason = cmdRereadReason(source, reread, { unattended, execPath: entry.execPath, answerFile }) + (groups.length ? `危険な語の組（${groupText(groups)}）もあります。` : '');
    return { action, kind: 'cmd-reread', oversize: false, limit: null, size, certain: groups.some(group => group.certain), groups, marks: [...marks], reason, shell, cmdReread: reread };
  }
  const markList = [...marks];
  const certain = groups.some(group => group.certain);
  if (!groups.length || !markList.length) return { action: 'none', kind: 'none', oversize: false, limit: null, size, certain, groups, marks: markList, reason: null, shell };
  const action = unattended ? 'deny' : 'ask';
  const reason = `危険な語の組（${groupText(groups)}）があり、読み切れない書き方（${markList.join('、')}）を含むため、${unattended ? '無人の実行では止めます' : '承認を求めます'}。分けて単純な形で書き直せば自動で判定できます。${pipeReceivers.length ? PIPE_REWRITE : ''}${recordCommand(source) ? RECORD_REWRITE : ''}`;
  return { action, kind: 'gate', oversize: false, limit: null, size, certain, groups, marks: markList, reason, shell };
}
