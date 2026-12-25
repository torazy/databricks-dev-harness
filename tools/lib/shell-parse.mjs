// hookの判定のために、シェルのコマンドを「どのプログラムに、どんな引数を渡すか」へ大まかに分解する。
// 実行はしない。完全な構文解析ではない。扱うもの:
// - 行の継続（bashの \、PowerShellの `、cmdの ^。シェルの種類ごと）、コメント（語頭の #、PowerShellの <# #>）
// - 引用符（隣り合う部分は1語につなぐ。bash の $'…'・$"…"、PowerShell の Unicode の引用符を含む）とエスケープ（bashの \、PowerShellの `、cmdの ^。シェルの種類ごと）、区切り（; && || | & 改行。引用符・グループの中では区切らない）
// - グループ（( ) はその中だけに効く範囲、{ } は同じ範囲）、コマンド置換 $( ) とbashの `…`、ヒアドキュメント、PowerShellのhere-string
// - 入れ子のシェル（bash -c・pwsh -Command・cmd /c・find -exec）、パイプの前のコマンド
// - 環境変数の代入（X=値、export・declare・set・setx・$env:X=・Set-Item Env:）、変数への代入（$x = コマンド）、リダイレクト
// 変数に入れたコマンド、eval、スクリプトファイルの中身、SDKからの呼出しは判定できない。

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const POWERSHELLS = new Set(['pwsh', 'powershell']);
// 後ろの語をプログラムとして実行する前置き・ランナー。分解（下の commandOf）と、command-policy の runsAt（無人起動の deny）が同じ表を使う。
// valued: 次の語を値に取る旗。switches: 値を取らないと分かっている旗（分からない旗の直後の語は、旗の値かもしれない。下の prefixSuspect）。
// positional: 旗の後の決まった値（timeout の時間、chrt の優先度、taskset のマスク、chroot の場所）。stop: そこから後ろがコマンドになる旗（wsl -e）。
export const RUN_PREFIX = {
  env: { valued: /^(?:-u|--unset|-C|--chdir)$/, switches: /^(?:-i|-0|-v|--ignore-environment|--null|--debug|-)$/ },
  sudo: { valued: /^(?:-[ugpChDRrtUT]|--user|--group|--host|--prompt|--chdir|--chroot|--role|--type|--other-user|--command-timeout|--close-from)$/, switches: /^(?:-[AbEHiKklnPSsBNV]|--preserve-env(?:=.*)?|--login|--shell|--non-interactive|--set-home|--stdin|--background|--askpass|--reset-timestamp)$/ },
  doas: { valued: /^(?:-[uC])$/, switches: /^(?:-[nsL])$/ },
  command: { switches: /^-[pvV]$/ }, exec: { valued: /^-a$/, switches: /^-[cl]$/ }, time: { valued: /^(?:-f|--format|-o|--output)$/, switches: /^(?:-[pvaq]|--portability|--verbose|--append|--quiet)$/ },
  nice: { valued: /^(?:-n|--adjustment)$/, switches: /^-\d+$/ }, nohup: {}, setsid: { switches: /^(?:-[cfw]|--ctty|--fork|--wait)$/ }, unbuffer: { switches: /^-p$/ },
  ionice: { valued: /^(?:-[cnpPu]|--class|--classdata|--pid|--pgid|--uid)$/, switches: /^(?:-t|--ignore)$/ },
  chrt: { valued: /^(?:-[TPD]|--sched-runtime|--sched-period|--sched-deadline)$/, switches: /^(?:-[abdefiormRpv]|--all-tasks|--batch|--deadline|--fifo|--idle|--other|--rr|--reset-on-fork|--pid|--verbose)$/, positional: /^\d+$/ },
  taskset: { switches: /^(?:-[acp]|--all-tasks|--cpu-list|--pid)$/, positional: /^(?:0x[0-9a-f]+|[0-9a-f]+|[\d,-]+)$/i },
  chroot: { valued: /^(?:--userspec|--groups)$/, switches: /^--skip-chdir$/, positional: /./ },
  // nsenter の -r・-w・--root・--wd は値が任意で、付け書き（-wapps/x・--wd=apps/x）の時だけ値を取る（optional は下の knownFlag）。
  nsenter: { valued: /^(?:-[tSG]|--target|--setuid|--setgid)$/, switches: /^(?:-[aFmuipnUCT]|--all|--no-fork|--preserve-credentials|--root|--wd)$/, optional: /^-[rw]$/ },
  unshare: { valued: /^(?:-[RSGw]|--root|--setuid|--setgid|--wd|--propagation|--map-user|--map-group|--setgroups)$/, switches: /^(?:-[muinpUCTfr]|--fork|--map-root-user|--map-current-user|--kill-child|--mount-proc)$/ },
  strace: { valued: /^(?:-[oepsuEaOSPIXbU]|--output|--trace|--signal|--string-limit|--user|--env|--attach|--columns|--summary-sort-by)$/, switches: /^(?:-[fFcCdhiqrtTvVwxyzZkn]+|--follow-forks|--summary-only|--summary)$/ },
  'systemd-run': { valued: /^(?:-[upEHMp]|--unit|--property|--description|--slice|--uid|--gid|--nice|--working-directory|--setenv|--host|--machine|--on-active|--on-boot|--on-calendar|--service-type)$/, switches: /^(?:-[tPGqrS]|--user|--system|--scope|--pty|--pipe|--wait|--collect|--quiet|--remain-after-exit|--same-dir|--shell)$/ },
  timeout: { valued: /^(?:-s|--signal|-k|--kill-after)$/, switches: /^(?:-v|--verbose|--preserve-status|--foreground)$/, positional: /^\d+(?:\.\d+)?[smhd]?$/ },
  stdbuf: { valued: /^(?:-[ioe]|--input|--output|--error)$/ },
  watch: { valued: /^(?:-n|--interval)$/ },
  xargs: { valued: /^(?:-[InLPsdEa]|--max-args|--max-lines|--max-procs|--max-chars|--delimiter|--arg-file|--eof|--process-slot-var)$/, switches: /^(?:-[0rtpx]|--null|--no-run-if-empty|--verbose|--interactive|--exit)$/ },
  npx: { valued: /^(?:-p|--package)$/, switches: /^(?:-y|--yes|--no-install|--no|-q|--quiet)$/ }, bunx: { valued: /^(?:-p|--package)$/ }, uvx: { valued: /^(?:--from|--with|--with-requirements|-p|--python|--index|--index-url)$/ },
  'cross-env': {}, 'cross-env-shell': {}, dotenv: { valued: /^(?:-e|-v|-c|-p)$/ }, wsl: { valued: /^(?:-d|--distribution|-u|--user|--cd)$/, stop: /^(?:-e|--exec)$/ },
  flock: { valued: /^(?:-w|--timeout|-E|--conflict-exit-code)$/, positional: /./ },
};
// 「<名前> <サブコマンド> コマンド」の形のランナー（npm exec、pnpm dlx、uv run、bun x など）。bare: サブコマンドの位置の語をそのまま実行する（yarn gh、pnpm gh）。
export const RUN_SUBCOMMAND = {
  npm: { sub: /^(?:exec|x)$/, valued: /^(?:-p|--package|-w|--workspace)$/ }, pnpm: { sub: /^(?:exec|dlx|run)$/, valued: /^(?:--package|-C|--dir|--filter)$/, bare: true },
  yarn: { sub: /^(?:exec|dlx|run)$/, valued: /^(?:-p|--package|--cwd)$/, bare: true }, bun: { sub: /^(?:x|run)$/, valued: /^(?:--cwd|-p|--package)$/ },
  uv: { sub: /^run$/, valued: /^(?:--with|--with-requirements|--with-editable|--from|-p|--python|--package|--env-file|--directory|--project|--index|--index-url|--extra|--group|--script)$/ }, pipx: { sub: /^run$/, valued: /^(?:--spec|--python|--pip-args|--index-url)$/ },
  poetry: { sub: /^run$/, valued: /^(?:-C|--directory|-P|--project)$/ }, pipenv: { sub: /^run$/ }, pdm: { sub: /^run$/ }, hatch: { sub: /^run$/ }, rye: { sub: /^run$/ }, conda: { sub: /^run$/, valued: /^(?:-n|--name|-p|--prefix)$/ },
  dotenv: { sub: /^(?:run|exec|x)$/ }, op: { sub: /^run$/, valued: /^(?:--env-file)$/ },
};
// 前置きの旗が次の語を値に取るか。-iu X のようにまとめた短い旗は、値を取る文字が最後にある時だけ次の語を取る（-uroot は値がつながっている）。
// optional（値が任意の短い旗。nsenter -r・-w）の文字が先に出れば、その後ろは値なので次の語を取らない（nsenter -rmnt の t を旗と読まない）。
export function takesValue(valued, flag, optional = null) {
  if (!valued) return false;
  if (valued.test(flag)) return true;
  if (!/^-[A-Za-z]{2,}$/.test(flag)) return false;
  for (let index = 1; index < flag.length; index += 1) {
    if (optional?.test('-' + flag[index])) return false;
    if (valued.test('-' + flag[index])) return index === flag.length - 1;
  }
  return false;
}
// 値を取らない（または値がつながった）と分かっている旗か。-nE のようにまとめた短い旗は、どの文字も分かっている時だけ。-c3・-uroot は値がつながっている。
// optional: 値が任意の短い旗（付け書きの時だけ値を取る。nsenter -r・-w）。単独なら値を取らず、後ろの文字は値。
function knownFlag(spec, flag) {
  if (!spec) return false;
  if (spec.switches?.test(flag)) return true;
  if (!/^-[^-]/.test(flag)) return false;
  for (let index = 1; index < flag.length; index += 1) {
    if (spec.valued?.test('-' + flag[index]) || spec.optional?.test('-' + flag[index])) return true;
    if (!spec.switches?.test('-' + flag[index])) return false;
  }
  return true;
}
// 分解で外す前置き（後ろのコマンドをそのまま実行するプログラムと、制御の語）。表に無い名前（if・call など）の旗は PREFIX_VALUE_FLAGS で読み飛ばす。
const PREFIXES = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'sudo', 'nohup', 'exec', 'command', 'builtin', 'call', '&', '.', 'env', 'xargs', 'nice', 'timeout', 'stdbuf', 'npx', 'wsl', 'try', 'finally',
  'doas', 'ionice', 'chrt', 'taskset', 'setsid', 'strace', 'unbuffer', 'chroot', 'nsenter', 'unshare', 'systemd-run']);
// 「<名前> run [--] コマンド」の形で後ろのコマンドを実行するもの（旗は RUN_SUBCOMMAND の valued で読み飛ばす）。
const RUNNERS = new Set(['poetry', 'pipenv', 'uv', 'pdm', 'hatch', 'op', 'conda', 'rye', 'dotenv']);
// 外したときに、後ろの語を別のプロセス（外部プログラム）として実行させる前置き。RUN_PREFIX のうち、シェルの中で後ろを実行する
// command・time を除くものと、RUNNERS。この後ろの cd は外部コマンドとして探され（Git Bash の env cd apps/x は「'cd': No such file or directory」、
// exec cd は「exec: cd: not found」でシェルが終わる）、呼び出し元のシェルの場所を動かさない。builtin・command・time・!・制御の語・cmd の call・
// PowerShell の & と . と try は、シェルの中で実行するので今までどおり移ると読む。
const SHELL_PREFIXES = new Set(['command', 'time']);
const outOfShellPrefix = name => Object.hasOwn(RUN_PREFIX, name) && !SHELL_PREFIXES.has(name);
const PREFIX_VALUE_FLAGS = new Set(['-I', '-n', '-u', '-C', '-s', '-k', '-P', '-L', '--signal', '--kill-after', '--env-file', '-e', '--name', '-d', '--distribution']);
const CONTINUATION = { bash: '\\', powershell: '`', cmd: '^' };
// シェルごとのエスケープ。引用符の外: bash は \、PowerShell は `、cmd は ^（行の継続と同じ文字）。
// 二重引用符の中: bash は \、PowerShell は `、cmd には無い（PowerShell・cmd の二重引用符の中の \ は普通の文字）。一重引用符の中にはどのシェルにも無い。
const escapeOf = shell => CONTINUATION[shell] ?? '\\';
const quotedEscapeOf = shell => shell === 'cmd' ? null : escapeOf(shell);
// エスケープしても働きを残す文字。判定を弱めないため、コマンド置換（$( ) と bash の `…`）は、前にエスケープがあっても読み続ける（中身を判定する）。
// \$ の後ろが ( でなければ $ は普通の文字（\$'…' は ANSI-C ではなく、$ と普通の一重引用）。
const keepsMeaning = (shell, next, after) => (next === '$' && after === '(') || (next === '`' && escapeOf(shell) !== '`');
// PowerShell は Unicode の引用符も、‘ ’ ‚ ‛ を ' と、“ ” „ を " と同じ類の引用符として読む（類の中で互いに閉じ合う）。
// bash・cmd では普通の文字。引用符の類（' か "）を返し、引用符でなければ null。
const POWERSHELL_SINGLE_QUOTES = new Set(['‘', '’', '‚', '‛']);
const POWERSHELL_DOUBLE_QUOTES = new Set(['“', '”', '„']);
function quoteOf(character, shell) {
  if (character === "'" || character === '"') return character;
  if (shell !== 'powershell') return null;
  return POWERSHELL_SINGLE_QUOTES.has(character) ? "'" : POWERSHELL_DOUBLE_QUOTES.has(character) ? '"' : null;
}
// bash の方言（PowerShell・cmd 以外）の引用符の外の $'…'（ANSI-C の引用）と $"…"（翻訳の引用）。
const bashDialect = shell => shell !== 'powershell' && shell !== 'cmd';
// $$（プロセス番号）の後ろの ' は普通の一重引用なので、$$ を 2 文字まとめて読む（$$( は今までどおり $ と $( として読む）。
const pidAt = (text, index, shell) => bashDialect(shell) && text[index] === '$' && text[index + 1] === '$' && text[index + 2] !== '(';
const ansiCAt = (text, index, shell) => bashDialect(shell) && text[index] === '$' && text[index + 1] === "'";
// $' の閉じの位置（\ は次の 1 文字ごと読み飛ばし、最初のエスケープされていない ' で閉じる）。閉じていなければ -1。前へ 1 回だけ走査する。
function ansiCEnd(text, index) {
  for (let at = index + 2; at < text.length; at += 1) {
    if (text[at] === '\\') at += 1;
    else if (text[at] === "'") return at;
  }
  return -1;
}
// $'…' の中身を bash の決まりで解く。知らないエスケープは \ を残す。
// bash は値を最初の NUL（\0・\000・\x00・\x0・\u0000・\U00000000・\c@ など値 0 になるエスケープ）で打ち切る（$'--force\0' は --force、$'a\0b'c は ac）。
// $'…' の閉じの位置は ansiCEnd が NUL の後ろも同じ決まりで決めるので、ここでは値だけを切る。
const ANSI_C_SIMPLE = { '\\': '\\', "'": "'", '"': '"', '?': '?', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const ANSI_C_WIDTH = { x: 2, u: 4, U: 8 };
const OCTAL_DIGIT = /[0-7]/, HEX_DIGIT = /[0-9A-Fa-f]/;
function ansiCValue(body) {
  let value = '';
  const digits = (pattern, from, max) => { let end = from; while (end < body.length && end - from < max && pattern.test(body[end])) end += 1; return body.slice(from, end); };
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index], next = body[index + 1];
    if (character !== '\\' || next === undefined) { value += character; continue; }
    if (Object.hasOwn(ANSI_C_SIMPLE, next)) { value += ANSI_C_SIMPLE[next]; index += 1; continue; }
    if (OCTAL_DIGIT.test(next)) { const octal = digits(OCTAL_DIGIT, index + 1, 3); value += String.fromCharCode(parseInt(octal, 8) & 0xff); index += octal.length; continue; }
    if (Object.hasOwn(ANSI_C_WIDTH, next)) {
      const hex = digits(HEX_DIGIT, index + 2, ANSI_C_WIDTH[next]), code = hex ? parseInt(hex, 16) : -1;
      if (code >= 0 && code <= 0x10ffff) { value += String.fromCodePoint(code); index += 1 + hex.length; continue; }
    }
    // \cX は制御文字（\c? は 0x7f、ほかは X & 0x1f）。\c の後ろの \\ は 2 つとも使って 0x1c（bash 5.2。\c\\b は 0x1c と b）。
    if (next === 'c' && index + 2 < body.length) {
      const control = body[index + 2], pair = control === '\\' && body[index + 3] === '\\';
      value += control === '?' ? '\x7f' : String.fromCharCode(body.charCodeAt(index + 2) & 0x1f);
      index += pair ? 3 : 2;
      continue;
    }
    value += character + next; index += 1;
  }
  const nul = value.indexOf('\u0000');
  return nul < 0 ? value : value.slice(0, nul);
}
// 引用符の外の $$・$'…'・$"…" を語の値として読む（bash の方言だけ）。$'…' は解いた値、$"…" は $ を外して "…" として読む。当たらなければ null。
function dollarQuote(text, index, shell) {
  if (pidAt(text, index, shell)) return { value: '$$', advance: 2 };
  if (ansiCAt(text, index, shell)) {
    const end = ansiCEnd(text, index), stop = end < 0 ? text.length : end;
    return { value: ansiCValue(text.slice(index + 2, stop)), advance: Math.min(stop + 1, text.length) - index };
  }
  if (bashDialect(shell) && text[index] === '$' && text[index + 1] === '"') return { value: '', advance: 1 };
  return null;
}
// bash の引用符の外の \ は、後ろの 1 文字をその文字にする（bash の値。\h は h）。
// 書いたままの値（written）は、空白・引用符・記号の前の \ だけを外し、それ以外（\h など）は \ を残す。
// cmdlet の引数を PowerShell の決まりで読む時と、Windows で bash が \ を区切りとして渡しうる書込み先を合わせて見る時（edit-records）に使う。
const BASH_UNESCAPED = /[\s"'`;&|<>()\\$]/;
// 引用符の外のエスケープ。語に足す値（value）・書いたままの値（written。value と同じなら無い）と進める文字数を返す。エスケープでなければ null。
function unquotedEscape(text, index, shell) {
  const next = text[index + 1];
  if (text[index] !== escapeOf(shell) || next === undefined || next === '\n' || next === '\r') return null;
  if (keepsMeaning(shell, next, text[index + 2])) return { value: '', advance: 1 };
  if (escapeOf(shell) === '\\' && !BASH_UNESCAPED.test(next)) return { value: next, written: '\\' + next, advance: 2 };
  return { value: next, advance: 2 };
}
// 二重引用符の中のエスケープ。bash は "・\・$・` の前だけ \ を外す（今までどおり）。PowerShell の ` は次の 1 文字を普通の文字にする。
function quotedEscape(text, index, shell) {
  const next = text[index + 1], escape = quotedEscapeOf(shell);
  if (!escape || text[index] !== escape || next === undefined) return null;
  if (escape === '\\') return '"\\$`'.includes(next) ? { value: next, advance: 2 } : null;
  if (next === '$') return { value: '', advance: 1 };
  return { value: next, advance: 2 };
}
// グループ（( … ) と { … }）の語の目印。
const GROUP = '\u0001';

export const programName = token => String(token ?? '').replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '').toLowerCase();

// シェルの語のパスを、node の path（resolve・basename・join）へ渡す前にそろえる。
// PowerShell・cmd は OS に関係なく \ をパスの区切りとして扱う（pwsh は Linux・macOS の上でも cd apps\x で apps/x に移る）。
// 一方 POSIX の node は \ をファイル名の一部とするので、先頭の \\?\ を外して \ を / にする。Windows の node は / も区切りとするので、Windows での結果は変わらない。
// bash（と未知のシェル）は、下の Git Bash のドライブの形を除いて変えない。node の path に頼らない文字列の処理なので、platform が同じならどの OS でも同じ結果になる。
// 長いパスの接頭辞は、引用符が残っていても外す（edit-records の expandPath と同じく、引用符の内側の先頭を見る。下の stripLongPath）。
// platform（既定は process.platform）が win32 の bash（Git Bash）では、/c/… と /cygdrive/c/… をドライブ C: のパス（C:/…）にする（/cygdrive/ は下の shellPaths で元の値も候補にする）。
// Windows の node は /c/… を今のドライブの \c\… と読むため、場所を取り違える。/mnt/c/…（WSL の形）と、win32 でない時の bash は変えない。
const GIT_BASH_DRIVE = /^\/(?:cygdrive\/)?([A-Za-z])(?:\/|$)/;
export function shellPath(value, shell, platform = process.platform) {
  const text = String(value ?? '');
  if (shell !== 'powershell' && shell !== 'cmd') return platform === 'win32' ? text.replace(GIT_BASH_DRIVE, (_, drive) => `${drive.toUpperCase()}:/`) : text;
  return stripLongPath(text).replaceAll('\\', '/');
}
// /cygdrive/c/… は、Git Bash の既定の mount の表（cygdrive の接頭辞は /）では無い場所で、cd は失敗して元の場所に留まる。
// Git Bash の / は Git の導入先なので、書込みも実際は Git の導入先の下（cygpath -w /cygdrive/c/x は C:\Program Files\Git\cygdrive\c\x）に当たる。
// Cygwin・MSYS2 の設定によってはドライブ C: として動くので、読み替えた場所と書いたままの場所の両方を候補にする。
// 書いたままの場所（node は今のドライブの \cygdrive\c\… と読む）は、読み替える前の判定を弱めないために残す。Git の導入先への読み替えは別に行う。
const CYGDRIVE = /^\/cygdrive\/[A-Za-z](?:\/|$)/;
export const cygdrivePath = (value, shell, platform = process.platform) => platform === 'win32' && shell !== 'powershell' && shell !== 'cmd' && CYGDRIVE.test(String(value ?? ''));
// shellPath の読み方の候補。/cygdrive/x/… は [読み替えた値, 書いたままの値]、それ以外は [shellPath の値]。
export const shellPaths = (value, shell, platform = process.platform) => cygdrivePath(value, shell, platform) ? [shellPath(value, shell, platform), String(value)] : [shellPath(value, shell, platform)];
// 長いパスの接頭辞（\\?\・\\.\・//?/・//./。区切りは \ と / のどちらでも）を外す。Windows はどれでも同じファイルを開く。
// 後ろが X: ならドライブからのパス、UNC\ なら //server/share/…、/ か \ なら（POSIX の絶対パス）そのまま続ける。
// それ以外（\\.\GLOBALROOT\…・\\?\Volume{…}\… など）は変えない（案件の外の場所として扱われ、止まる）。先頭の引用符は残し、その内側を見る。
// 区切りが 1 つの \?\・\.\・/?/・/./ の後ろが X: の形も外す（bash の語では \\ が \ に縮むため。Windows ではこの形は有効なパスにならないので、止める側に倒すだけ）。
export function stripLongPath(value) {
  return String(value ?? '').replace(/^(["']*)(?:[\\/]{2}[?.][\\/](?:(UNC[\\/])|(?=[A-Za-z]:|[\\/]))|[\\/][?.][\\/](?=[A-Za-z]:))/i, (_, quote, unc) => quote + (unc ? '//' : ''));
}

// ---- シェルごとの、同じ場所を指す別の書き方 ----
// 書かれたままの読み方（shellPath・shellPaths）は変えず、読み替えた読み方を別に返す。使う側（edit-records の readingTargets・commandTargets）は
// 書かれたままの読み方の判定を残し、読み替えた読み方の判定を足す（どちらかが止めるなら止める）。
//
// PowerShell の provider の表記: 先頭の FileSystem::（Microsoft.PowerShell.Core\FileSystem:: を含む。大文字小文字は区別しない）は、後ろを
// ファイルシステムのパスとしてそのまま読む印で、外した後のパスと同じ場所を指す。外した後は、ほかの書き方（長いパスの前置き・ストリームの指定）と同じ順で直す。
// 外した後が相対のパスは、PowerShell の今の場所（Set-Location を追った場所）ではなく、プロセスの作業フォルダー（コマンドを始めた場所）から読まれる
// （Windows PowerShell 5.1 で確かめた）。版による違いを取りこぼさないよう、使う側は両方の場所から判定する。
// 返す値: { path: 表記を外した後のパス, relative: 外した後が相対か }。この表記で始まらなければ null。先頭の引用符は残し、その内側を見る（stripLongPath と同じ）。
// 相対でないのは、ドライブからのパス（X:\…）と、区切り 2 つで始まるパス（UNC・長いパスの前置き）。win32 以外では区切り 1 つで始まるパスも絶対。
// win32 の区切り 1 つで始まるパス（\x）とドライブだけのパス（C:x）は、始めた場所のドライブ・フォルダーで決まるので相対に数える。
const PROVIDER_HEAD = /^(["']*)(?:Microsoft\.PowerShell\.Core[\\/])?FileSystem::/i;
export function providerPath(value, platform = process.platform) {
  const text = String(value ?? ''), match = PROVIDER_HEAD.exec(text);
  if (!match) return null;
  const rest = text.slice(match[0].length);
  const absolute = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(rest) || (platform !== 'win32' && /^[\\/]/.test(rest));
  return { path: match[1] + rest, relative: !absolute };
}
// bash の、今の場所や根を指す別の書き方（Git Bash・Cygwin・Linux の bash）:
// - ~+ と ~+/…: 今の場所（$PWD）。
// - /proc/self/cwd とその下: 今の場所（プロセスの作業フォルダーへのリンク）。
// - /proc/self/root とその下: 根（/）。
// - /proc/cygdrive とその下（win32 だけ）: ドライブの並ぶ場所。Git Bash では / と同じ場所で、/proc/cygdrive/c/x は /c/x。
// シェルと OS は、パスを字の上で直してから（区切りの重なり・.・.. を片付けてから）/proc を読むので、/proc//self/./cwd・/x/../proc/self/cwd・
// 今の場所から .. で根まで上がった ../../proc/self/cwd も同じ場所を指す（Git Bash で確かめた）。リンクの後ろの .. は、行き先（今の場所・根）の親。
// 相対のパスは、先頭の .. が何段で根に届くかを数えず、.. が 1 つでもあれば根に届いたものとして /proc の形を見る（読み方を足す側に倒す）。
// win32 の bash（Git Bash）は、/ で始まるパスの中の \ も区切りとして読む（/proc/self\cwd\x）。名前の大文字小文字は区別する（/PROC・/proc/SELF は別の名前）。
// 先頭がちょうど 2 つの / は UNC（別の場所）、win32 の先頭の \ は今のドライブの根なので、どちらも読み替えない。
// 場所が決まらない書き方（実行の時にシェルと OS が決める場所で、ここでは確かめられない）:
// - ~- と ~-/…（1 つ前の場所）、~数字・~+数字・~-数字（場所のスタック）、~名前（ほかの利用者のホーム）。~ と ~/…（自分のホーム）は今までどおり読む。
// - /proc/ の下で、上の 3 つに読み替えられない場所（/proc/1/cwd・/proc/self/fd/3・/proc/sys/… など）。
//   相対のパスは、.. の後ろが proc/数字・proc/self・proc/thread-self・proc/cygdrive の時だけ（../proc/data.txt のような、隣の proc という名前のフォルダーは数えない）。
// 返す値: { path, unplaced }。path は読み替えた後のパス（根からは / で、今の場所からは ./ で始まる。今の場所そのものは .。読み替える所が無い時と、
// 場所が決まらない時は null）。unplaced は場所が決まらない書き方で始まるか。引用した ~（字のままの名前）かどうかは、語の値からは分からないので使う側が見る。
const NO_BASH_PLACE = Object.freeze({ path: null, unplaced: false }), UNPLACED = Object.freeze({ path: null, unplaced: true });
const TILDE_UNPLACED = /^(?:[+-]\d*|\d+|[A-Za-z_][\w.-]*)$/;
const PROC_LINKS = /^(?:\d+|self|thread-self|cygdrive)$/;
export function bashPlace(value, platform = process.platform) {
  const text = String(value ?? '');
  if (text[0] !== '~' && !text.includes('proc')) return NO_BASH_PLACE;
  const win = platform === 'win32';
  let rest = text, absolute = false, changed = false;
  if (text[0] === '~') {
    // チルダの頭は最初の / まで（bash の決まり）。~+ だけを今の場所として読む。
    const slash = text.indexOf('/'), head = text.slice(1, slash < 0 ? text.length : slash);
    if (head !== '+') return TILDE_UNPLACED.test(head) ? UNPLACED : NO_BASH_PLACE;
    rest = text.slice(2);
    changed = true;
  } else {
    const lead = /^\/*/.exec(text)[0].length;
    if (lead === 2 || (lead === 0 && win && text[0] === '\\')) return NO_BASH_PLACE;
    absolute = lead > 0;
  }
  const parts = [];
  let ups = 0;
  for (const name of rest.split(win ? /[\\/]+/ : /\/+/)) {
    if (name === '' || name === '.') continue;
    if (name === '..') {
      // 根より上は根のまま。今の場所より上は .. を積む。
      if (parts.length) parts.pop(); else if (!absolute) ups += 1;
      continue;
    }
    parts.push(name);
    if (!absolute && ups === 0) continue;
    const here = parts.length === 3 && parts[0] === 'proc' && parts[1] === 'self' && parts[2] === 'cwd';
    const top = (parts.length === 3 && parts[0] === 'proc' && parts[1] === 'self' && parts[2] === 'root') || (win && parts.length === 2 && parts[0] === 'proc' && parts[1] === 'cygdrive');
    if (here || top) { absolute = top; ups = 0; parts.length = 0; changed = true; }
  }
  if (absolute ? parts[0] === 'proc' : ups > 0 && parts[0] === 'proc' && PROC_LINKS.test(parts[1] ?? '')) return UNPLACED;
  if (!changed) return NO_BASH_PLACE;
  const body = [...Array(ups).fill('..'), ...parts].join('/'), tail = body && (win ? /[\\/]$/ : /\/$/).test(rest) ? '/' : '';
  return { path: absolute ? `/${body}${tail}` : body ? `./${body}${tail}` : '.', unplaced: false };
}
// シェルの語のパスを読み替えた読み方（書かれたままの読み方は含めない。読み替える所が無ければ空）。shell は引数を読むシェル（pathShell の結果）。
// 各要素: { path: 読み替えた後のパス（shellPath・shellPaths へ渡す前の形）, start: コマンドを始めた場所からも読むか（PowerShell の相対の provider の表記） }。
// cmd には、この類の書き方が無い。
// PowerShell の provider の表記を重ねた形（FileSystem::FileSystem::C:\x・Microsoft.PowerShell.Core\FileSystem::FileSystem::C:\x・3 つ重ねた形）は、
// 表記を全部外した後のパスと同じ場所を指す。Windows PowerShell 5.1 で、一時フォルダーの守らない名前で確かめた（2026-12-18）: Set-Content・Add-Content の
// -Path・-LiteralPath は、絶対でも相対（プロセスの作業フォルダーから読む）でも、外した後の場所に書く。変数への代入（${FileSystem::FileSystem::…} = 値）・
// リダイレクト・Set-Location は 5.1 では失敗するが、止める側に倒して同じに読む。
// 表記を 1 つだけ外した読み方（今までの読み方。2 つ目から後ろはパスの一部）を先頭に残し、表記が無くなるまで外した読み方を 2 つ目に足す。
// 重ねていない形は、今までどおり 1 つだけ。重ねた数に関係なく、前から 1 回の走査で読む（長い入力でも、重ねた数だけ文字列を写さない）。
const PROVIDER_NEXT = /(?:Microsoft\.PowerShell\.Core[\\/])?FileSystem::/iy;
function providerStripped(value, platform) {
  const text = String(value ?? ''), quotes = /^["']*/.exec(text)[0].length;
  let at = quotes, count = 0;
  for (;;) {
    PROVIDER_NEXT.lastIndex = at;
    const match = PROVIDER_NEXT.exec(text);
    if (!match) break;
    at += match[0].length;
    count += 1;
  }
  // 最後の表記だけを残した形を、1 つの表記の時と同じ読み方（providerPath）で読む。
  return count > 1 ? providerPath(text.slice(0, quotes) + 'FileSystem::' + text.slice(at), platform) : null;
}
export function respelledPaths(value, shell, platform = process.platform) {
  if (shell === 'cmd') return [];
  if (shell === 'powershell') {
    const found = providerPath(value, platform);
    if (!found) return [];
    const every = providerStripped(value, platform);
    return every ? [{ path: found.path, start: found.relative }, { path: every.path, start: every.relative }] : [{ path: found.path, start: found.relative }];
  }
  const { path } = bashPlace(value, platform);
  return path === null ? [] : [{ path, start: false }];
}
// PowerShell の相対の provider の表記（FileSystem::名前）は、プロセスの作業フォルダーから読まれる。同じ入力にプロセスの作業フォルダーを変える語があると、
// 読まれる場所は「コマンドを始めた場所」とは限らず、書き込み先の場所を確かめられない（Windows PowerShell 5.1 で、一時フォルダーの守らない名前で確かめた。2026-12-18:
// [Environment]::CurrentDirectory = '…\src'; Set-Content -Path 'FileSystem::m.txt' は src の下に書き、[IO.Directory]::SetCurrentDirectory('…\src') の後も同じ。
// provider の表記の無い Set-Content -Path m.txt は、今までどおり PowerShell の今の場所に書いた）。
// 入力の文字列に、プロセスの作業フォルダーを変える語があるか（どのシェルの読み方でも、引用・入れ子の中でも同じに見る。止める側）:
// - CurrentDirectory への代入（=・+= など。PowerShell は –・—・― を - と同じに読む）。名前の後ろの引用符・逃がし文字・閉じ括弧・空白は読み飛ばす
//   （[Environment]::'CurrentDirectory' = …）。比べる ==・-eq と、値を読むだけの形（後ろに = が無い）は当たらない。
// - SetCurrentDirectory の呼び出し（.NET の [IO.Directory]::SetCurrentDirectory・Win32 の SetCurrentDirectory）。
// - そのほか、CurrentDirectory という語が、値を読むだけと分かる形以外で出てくる時: 名前で指す反射と設定のメソッド
//   （[Environment].GetProperty('CurrentDirectory').SetValue(…)・GetMethod('set_CurrentDirectory')・InvokeMember('CurrentDirectory', …)・
//   [Environment]::set_CurrentDirectory(…)）。どれも Windows PowerShell 5.1 で、作業フォルダーが変わる事を確かめた（2026-12-18）。
//   値を読むだけと分かる形は 2 つ: ::CurrentDirectory の後ろが代入でない形（[Environment]::CurrentDirectory・比べる -eq）と、
//   GetCurrentDirectory・get_CurrentDirectory（[IO.Directory]::GetCurrentDirectory()）。
//   文字列の中のこの語や、:: の後ろに空白・引用符を挟んで読むだけの形も「ある」に数える（止める側。相対の provider の表記の書き込み先が同じ入力にある時だけ効く）。
// 名前を組み立てる形（'Current' + 'Directory'・変数に入れた名前）は読めない（関門の、置換・展開の印と危険な語の組に任せる）。
const PROCESS_DIRECTORY = /(?<!::|Get_?)CurrentDirectory|CurrentDirectory["'`)\s\u0085]{0,64}(?:[-+*\/%\u2013-\u2015]|\?\?)?=(?!=)/i;
export const movesProcessDirectory = text => PROCESS_DIRECTORY.test(String(text ?? ''));
// 入力の文字列に、相対の provider の表記があるか: FileSystem:: の後ろが、重ねた表記でも、ドライブからのパス（C:\・C:/）でも、区切り 2 つで始まるパスでもない
// （重ねた表記は、最後の表記の後ろで見る。FileSystem::FileSystem::名前 は相対。ドライブだけの C:名前・C:.\名前 と、区切り 1 つで始まる \名前 も相対に数える）。
const RELATIVE_PROVIDER = /FileSystem::(?!(?:Microsoft\.PowerShell\.Core[\\/])?FileSystem::|["'`]{0,8}(?:[A-Za-z]:[\\/]|[\\/]{2}))/i;
export const namesRelativeProvider = text => RELATIVE_PROVIDER.test(String(text ?? ''));
// Set-Location・Push-Location の場所の引数（-Path・-LiteralPath と別名 -PSPath・-LP。略した形を含む）を -名前:値 で書いた時の値。無ければ undefined。
// -P・-Pa は -PassThru などと区別できないので PowerShell が受け付けない。-L は -LiteralPath だけに当たる。
const LOCATION_PARAMETERS = [['path', 3], ['literalpath', 1], ['pspath', 2], ['lp', 2]];
export function locationValue(args) {
  for (const token of args) {
    const match = String(token).match(/^-([A-Za-z]+):(.+)$/s);
    if (match && LOCATION_PARAMETERS.some(([full, minimum]) => match[1].length >= minimum && full.startsWith(match[1].toLowerCase()))) return match[2];
  }
  return undefined;
}
// PowerShell の cmdlet（Remove-Item・Set-Content・Set-Location のような 動詞-名詞 の形）は PowerShell でしか動かないので、
// その引数のパスは、どのシェルとして読んだかに関係なく PowerShell の決まりで読む（bash として判定するツールに書かれた Remove-Item .\x も同じ場所）。
const POWERSHELL_CMDLET = /^(?:add|clear|compress|convert|copy|expand|export|get|import|invoke|join|move|new|out|pop|push|remove|rename|resolve|set|split|start|stop|tee|test|write)-[a-z]+$/i;
export const pathShell = (program, shell) => POWERSHELL_CMDLET.test(String(program ?? '')) ? 'powershell' : shell;

// ---- cd の語の読み方（command-policy の locator と edit-records の readingTargets が共通に使う）----
export const CD_VERB = /^(?:cd|chdir|pushd|set-location|sl|push-location)$/;
// cmd と PowerShell の、空白を置かずに続けた cd（cd..・cd.・cd\・cd\x・chdir..・cd..\..・cd/d・cd"..\.."）。
// cmd は内部コマンドの名前を . \ / の前で切るので、cd・chdir・pushd の後ろの残りが先頭の引数になる（cd/d ..\.. は cd /d ..\..）。
// PowerShell は関数 cd..（Set-Location ..）と cd\（Set-Location \）だけを持ち、ほかの形（chdir..・cd..\.. など）は失敗して動かない。
// bash の cd.. は command not found で場所は動かないので扱わない。語の値（raw）から読む（引用符は外れて cd"..\.." は cd..\.. になる）。
// cmd は動詞の直後が引用符の形（cd"..\.."・cd".."・chdir"..\.."・pushd".."・cd"\"）を内部コマンドとして認識せず（'cd"..\.."' は内部コマンドまたは
// 外部コマンド…として認識されていません）、cd"/d.."・cd"/dapps\x" はパスが見つからない失敗で、どれも場所は動かない（2026-11-08 手元の cmd で観測）。
// 引用符は raw から消えているので、プログラムの語の元の文字列（programSource。下の cdArguments）で動詞の直後の引用符を見て stay にする（行き先は移った場合の候補に残す）。
// PowerShell 5.1 は cd".." を関数 cd..、cd"\" を cd\ として動かし、cd"..\.."・chdir"..\.." は CommandNotFoundException で動かない（同日観測）。raw で読む今までの読み方がこれに合う。
const ATTACHED_CD = { cmd: /^(cd|chdir|pushd)([.\\/].*)$/is, powershell: /^(cd|chdir)([.\\/].*)$/is };
export const attachedCd = (raw, shell) => ATTACHED_CD[shell]?.exec(String(raw ?? '')) ?? null;
const cmdQuotedVerb = (text, verb) => new RegExp(`(?:^|[^\\w])${verb}"`, 'i').test(String(text ?? ''));
// 語の値（raw）は引用符・^ が外れているので、cmd の "cd..\.."・"cd.."・c"d".\apps\x・c^d"..\.."・"cd.."\.. や PowerShell の "cd.."・'cd\' も
// cd..\.. などに見える。これらは実機では場所が動かない（2026-11-08 手元の cmd は「内部コマンドまたは外部コマンド…として認識されていません」、
// Windows PowerShell 5.1 は文字列を出力するだけ）。プログラムの語の元の文字列（programSource。parseCommands が付ける）で次のように読む。
// - cmd: 動詞の手前か途中に引用符か ^ がある（元の文字列が動詞そのもので始まらない）、または動詞の直後が引用符の時は stay（元の場所も候補。
//   移った場合の行き先は候補に残す）。"cd" apps\x・cd"" apps\x・ch"dir" apps\x（名前が cd に当たる形）も同じく stay。
//   動詞の後ろの引用符（cd.."\.."・cd/d"apps\x"）は今までどおり移る。
// - PowerShell: 最初の語が引用符で始まる（文字列リテラル。[型] と $x= の後ろを含む）時は cd とみなさない（元の場所で判定する）。
//   名前が cd に当たる形（"cd" ..）だけは、next の読み方（移った先）を弱めないよう stay にする。
//   呼出し演算子の後ろ（& "cd.."・. "cd.."）はコマンドとして実行されるので今までどおり読む。
// programSource が無い（parseCommands を通さない）時は、今までどおり区切りの元の文字列（command.text）で動詞の直後の引用符を見る。
const POWERSHELL_LEADING = /^(?:\[[\w.]+(?:\[\])?\]|\$(?!env:)[\w:.]+=)+/i;
// PowerShell の代入の文（[型] の後の $x・$env:X・${x}・$x.y・$x[0] に =・+=・-=・*=・/=・%=・??= が続く。$a = $b = の連ねも）。
// 区切りの先頭から右辺の手前まで（呼出し演算子の直前）がこの形の時だけ、後ろの & を呼出し演算子と読む。
const POWERSHELL_ASSIGNMENT = String.raw`(?:\[[\w.]+(?:\[\])?\]\s*)*\$(?:\{[^}]*\}|[\w:]+)(?:\.\w+|\[[^\]]*\])*\s*(?:[-+*/%]|\?\?)?=`;
const POWERSHELL_ASSIGNED = new RegExp(`^\\s*(?:${POWERSHELL_ASSIGNMENT}\\s*)+$`);
const POWERSHELL_ASSIGNED_CALL = new RegExp(`^(?:${POWERSHELL_ASSIGNMENT})+[&.]$`);
function powershellLiteral(source) {
  if (!source) return false;
  const text = String(source.text ?? ''), body = text.replace(POWERSHELL_LEADING, '');
  if (!quoteOf(body[0], 'powershell')) return false;
  if (body !== text) return true;
  // 直前の語が & か . だけの時に加え、( の直後の & か .（[void](& "cd..")）と、代入の語に続く & か .（$x=& "cd.."・$x=. "cd.."）も
  // 呼出し演算子として読む。a=. "cd.."・echo a=. "cd.." の a=. は代入ではない（コマンド名・引数）ので呼出しと読まない。
  if (source.before === undefined) return !source.called;
  return !(/(?:^|\()[&.]$/.test(source.before) || POWERSHELL_ASSIGNED_CALL.test(source.before));
}
function cmdDisguised(command, verb, attached) {
  const text = command?.programSource?.text;
  if (text === undefined) return attached ? cmdQuotedVerb(command?.text, verb) : false;
  if (!attached) return /["^]/.test(text);
  return !(text.slice(0, verb.length).toLowerCase() === verb && /^[.\\/]$/.test(text[verb.length] ?? ''));
}
// cd の語なら { args, stay, verb }、そうでなければ null。外部プログラムの前置きの後ろの cd（env cd x・sudo cd x。commandOf の outOfShell）は null。args は場所の引数として読む語（空白の無い形は残りを先頭に足す）。
// stay: その cd が失敗して元の場所に留まりうる（PowerShell の、関数の無い空白の無い形。cmd の、動詞の手前・途中・直後に引用符か ^ がある形）。verb: 動詞（小文字。cdTarget へ渡す）。
// shell は区切りのシェル（command.shell）。args を渡すと、command.args の代わりに読む（書いたままの値の読み方）。
// PowerShell の Set-Location・Push-Location（と別名）は、引数に行き先が無い時、パイプの入力を -Path・-LiteralPath に束縛して移る
// （`'apps/x' | Set-Location`・`Get-Item apps/x | Set-Location`・`mkdir z | Set-Location`）。この時は前の段から行き先を読み（pipelineLocations）、
// args の代わりに返して stay にする（束縛に失敗して動かない場合もあるので元の場所も候補に残す）。前の段から読めない時は `$input`（行き先の分からない移動）を返す。
// bash・cmd の cd はパイプの入力を読まないので変えない。
export function cdArguments(command, shell = command?.shell, args = command?.args ?? []) {
  const result = cdArgumentsOf(command, shell, args);
  if (!result || !command?.pipedFrom || pathShell(command.program, shell) !== 'powershell' || !CD_VERB.test(result.verb)) return result;
  if (cdTarget(result.args, 'powershell', result.verb).targets.length) return result;
  const places = pipelineLocations(command.pipedFrom);
  if (places === null) return { args: ['$input'], stay: true, verb: result.verb };
  return { args: places.some(place => place.startsWith('-') && place !== '-') ? ['--', ...places] : places, stay: true, verb: result.verb };
}
// パイプの前の段（pipedFrom）が出す、Set-Location の行き先になる値の並び。読めない時は null。
// - 文字列リテラル（'apps/x'、"apps/x"、カンマで並べた 'apps/x','apps'）: 値をそれぞれ。文字列は Set-Location が順に受け取り、相対パスは
//   直前に移った場所から読むので、前から順につないだ場所（apps/x/apps）も候補にする。
// - Get-Item・gi・Resolve-Path・rvpa・Convert-Path・cvpa: 位置引数・-Path・-LiteralPath の値（ワイルドカードを含む -Path・位置引数は読めない）。
// - New-Item・ni・mkdir・md: 位置引数・-Path の値（-Name があれば -Path（無ければ今の場所）と -Name を結んだ場所）。
// - それ以外（Get-ChildItem・変数・式・表に無い旗・曖昧な略称）: 読めない。
function pipelineLocations(previous) {
  if (powershellLiteral(previous.programSource)) return literalLocations(previous);
  const reader = PIPE_READERS[previous.program];
  return reader ? cmdletLocations(previous.args ?? [], reader) : null;
}
// 文字列リテラルの段の元の文字列（型の変換・代入の前置きを除いた形）。読めない時は null。
function literalSource(previous) {
  const text = String(previous.text ?? ''), source = String(previous.programSource?.text ?? '');
  const at = text.indexOf(source);
  return at < 0 ? null : text.slice(at).replace(POWERSHELL_LEADING, '');
}
function literalLocations(previous) {
  const body = literalSource(previous);
  const items = body === null ? null : literalList(body);
  if (!items || !items.length) return null;
  const places = [...items];
  let current = null;
  for (const item of items) {
    current = current === null || /^(?:[\\/~]|[^\\/]*:)/.test(item) ? item : `${current.replace(/[\\/]+$/, '')}/${item}`;
    places.push(current);
  }
  return [...new Set(places)];
}
// PowerShell の文字列リテラルをカンマで並べた式（'a'、"b"、'a', "b"）の値。ほかの書き方（演算子・メソッド・裸の語）が混じれば null。
// " の中の `x は x、"" は "（$ を含む値はそのまま返し、受け取る側が行き先の分からない移動として扱う）。' の中の '' は '。
function literalList(text) {
  const items = [];
  let index = 0;
  const space = () => { while (/\s/.test(text[index] ?? '')) index += 1; };
  for (;;) {
    space();
    const quote = text[index];
    if (quote !== "'" && quote !== '"') return null;
    let value = '';
    index += 1;
    for (;;) {
      if (index >= text.length) return null;
      const character = text[index];
      if (character === quote) {
        if (text[index + 1] === quote) { value += quote; index += 2; continue; }
        index += 1; break;
      }
      if (quote === '"' && character === '`' && index + 1 < text.length) { value += text[index + 1]; index += 2; continue; }
      value += character; index += 1;
    }
    items.push(value);
    space();
    if (index >= text.length) return items;
    if (text[index] !== ',') return null;
    index += 1;
  }
}
const PS_COMMON_TABLE = [
  { name: 'verbose', aliases: ['vb'] }, { name: 'debug', aliases: ['db'] },
  { name: 'erroraction', aliases: ['ea'], valued: true }, { name: 'warningaction', aliases: ['wa'], valued: true }, { name: 'informationaction', aliases: ['infa'], valued: true },
  { name: 'progressaction', aliases: ['proga'], valued: true }, { name: 'errorvariable', aliases: ['ev'], valued: true }, { name: 'warningvariable', aliases: ['wv'], valued: true },
  { name: 'informationvariable', aliases: ['iv'], valued: true }, { name: 'outvariable', aliases: ['ov'], valued: true }, { name: 'outbuffer', aliases: ['ob'], valued: true },
  { name: 'pipelinevariable', aliases: ['pv'], valued: true }, { name: 'usetransaction', aliases: ['usetx'] },
];
const PS_ITEM_TABLE = [
  { name: 'path', valued: true, place: 'path' }, { name: 'literalpath', aliases: ['pspath', 'lp'], valued: true, place: 'literal' },
  { name: 'filter', valued: true }, { name: 'include', valued: true }, { name: 'exclude', valued: true }, { name: 'credential', valued: true },
  { name: 'stream', valued: true }, { name: 'relativebasepath', valued: true }, { name: 'force' }, { name: 'relative' }, ...PS_COMMON_TABLE,
];
const PS_NEW_ITEM_TABLE = [
  { name: 'path', valued: true, place: 'path' }, { name: 'name', valued: true, place: 'name' }, { name: 'itemtype', aliases: ['type'], valued: true },
  { name: 'value', aliases: ['target'], valued: true }, { name: 'credential', valued: true }, { name: 'force' },
  { name: 'whatif', aliases: ['wi'] }, { name: 'confirm', aliases: ['cf'] }, ...PS_COMMON_TABLE,
];
const PIPE_READERS = Object.fromEntries([
  ...['get-item', 'gi', 'resolve-path', 'rvpa', 'convert-path', 'cvpa'].map(name => [name, { table: PS_ITEM_TABLE, create: false }]),
  ...['new-item', 'ni', 'mkdir', 'md'].map(name => [name, { table: PS_NEW_ITEM_TABLE, create: true }]),
]);
// cmdlet の引数（書いたままの値）から場所の値を読む。カンマで並べた値（apps/x,b）は分けた値と元の語の両方を候補にする（"a,b" の引用符は args に残らないため）。
function cmdletLocations(args, { table, create }) {
  const paths = [], names = [];
  let literal = false;
  const push = (list, value, kind) => {
    const parts = String(value).split(',');
    for (const part of parts.length > 1 ? [...parts, String(value)] : parts) {
      if (part === '') continue;
      // ワイルドカードの -Path・位置引数は、いくつ・どれが出るか分からない。
      if (kind === 'path' && /[*?[]/.test(part)) return false;
      list.push(part);
    }
    return true;
  };
  for (let index = 0; index < args.length; index += 1) {
    const token = String(args[index]);
    if (!literal && token === '--') { literal = true; continue; }
    const match = literal ? null : token.match(/^-([A-Za-z?][\w?]*)(:(.*))?$/s);
    if (!match) { if (!push(paths, token, 'path')) return null; continue; }
    const entry = parameterOf(match[1], table);
    if (!entry) return null;
    if (!entry.valued) continue;
    let value = match[2] !== undefined ? match[3] : undefined;
    if (value === undefined) {
      const next = args[index + 1];
      if (next === undefined || /^-[A-Za-z?]/.test(next)) return null;
      value = String(next); index += 1;
    }
    if (entry.place === 'name') { if (!push(names, value, 'name')) return null; }
    else if (entry.place && !push(paths, value, entry.place)) return null;
  }
  if (create && names.length) {
    const bases = paths.length ? paths : ['.'];
    return bases.flatMap(base => names.map(name => base === '.' ? name : `${base.replace(/[\\/]+$/, '')}/${name}`));
  }
  return paths.length ? [...new Set(paths)] : null;
}

// ---- パイプの入力を受ける書き込み・削除 ----
// PowerShell では、パイプの値が受け手の cmdlet の -Path（文字列も物も）・-LiteralPath（物の PSPath）に束縛される。引数に対象を書かなくても、
// 前の段が出したファイルを消す・移す・書き換える。受け手は次の 6 つ（と別名）の閉じた一覧。Clear-Item・Set-Item・Out-File・Tee-Object は範囲外。
// 表の place は対象のパスを取る引数、valued は次の語（か -名前:値 の値）を取る引数。位置引数の 0 番目はどれも -Path。
const PS_RECEIVER_COMMON = [
  { name: 'path', valued: true, place: true }, { name: 'literalpath', aliases: ['pspath', 'lp'], valued: true, place: true },
  { name: 'credential', valued: true }, { name: 'force' }, { name: 'whatif', aliases: ['wi'] }, { name: 'confirm', aliases: ['cf'] }, ...PS_COMMON_TABLE,
];
const PS_RECEIVER_FILTERS = [{ name: 'filter', valued: true }, { name: 'include', valued: true }, { name: 'exclude', valued: true }];
const PS_RECEIVER_TABLES = {
  remove: [...PS_RECEIVER_COMMON, ...PS_RECEIVER_FILTERS, { name: 'recurse' }, { name: 'stream', valued: true }],
  move: [...PS_RECEIVER_COMMON, ...PS_RECEIVER_FILTERS, { name: 'destination', valued: true }, { name: 'passthru' }],
  rename: [...PS_RECEIVER_COMMON, { name: 'newname', valued: true }, { name: 'passthru' }],
  clear: [...PS_RECEIVER_COMMON, ...PS_RECEIVER_FILTERS, { name: 'stream', valued: true }],
  content: [...PS_RECEIVER_COMMON, ...PS_RECEIVER_FILTERS, { name: 'value', valued: true }, { name: 'passthru' }, { name: 'nonewline' },
    { name: 'encoding', valued: true }, { name: 'asbytestream' }, { name: 'stream', valued: true }],
};
const PIPE_WRITE_RECEIVERS = Object.fromEntries([
  ...['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir'].map(name => [name, PS_RECEIVER_TABLES.remove]),
  ...['move-item', 'mi', 'move', 'mv'].map(name => [name, PS_RECEIVER_TABLES.move]),
  ...['rename-item', 'rni', 'ren'].map(name => [name, PS_RECEIVER_TABLES.rename]),
  ...['clear-content', 'clc'].map(name => [name, PS_RECEIVER_TABLES.clear]),
  ...['set-content', 'sc', 'add-content', 'ac'].map(name => [name, PS_RECEIVER_TABLES.content]),
]);
// 受け手の引数に対象のパス（位置引数・-Path・-LiteralPath とその別名・略称・-名前:値）があるか。表に無い旗・曖昧な略称は、
// 次の語が値か位置引数か分からないので「無い」とみなし、前の段も読む（読む側に倒す）。
function receiverHasTarget(args, table) {
  let literal = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = String(args[index]);
    if (!literal && token === '--') { literal = true; continue; }
    const match = literal ? null : token.match(/^-([A-Za-z?][\w?]*)(:(.*))?$/s);
    if (!match) return true;
    const entry = parameterOf(match[1], table);
    if (!entry) return false;
    if (entry.place) return true;
    if (entry.valued && match[2] === undefined) index += 1;
  }
  return false;
}
// Get-ChildItem（gci・ls・dir）の引数。allowed の旗だけを読める形とする（-Name・-Depth・-Attributes・共通の引数などは読めない）。
// 位置引数の 0 番目は -Path、1 番目は -Filter。
const PS_CHILD_ITEM_TABLE = [
  { name: 'path', valued: true, place: 'path', allowed: true }, { name: 'literalpath', aliases: ['pspath', 'lp'], valued: true, place: 'path', allowed: true },
  { name: 'filter', valued: true, place: 'filter', allowed: true }, { name: 'include', valued: true, place: 'include', allowed: true },
  { name: 'exclude', valued: true, allowed: true }, { name: 'recurse', aliases: ['s'], place: 'recurse', allowed: true },
  { name: 'force', allowed: true }, { name: 'file', aliases: ['af'], allowed: true }, { name: 'directory', aliases: ['ad', 'd'], allowed: true },
  { name: 'depth', valued: true }, { name: 'name' }, { name: 'attributes', valued: true }, { name: 'followsymlink' },
  { name: 'hidden', aliases: ['ah', 'h'] }, { name: 'readonly', aliases: ['ar'] }, { name: 'system', aliases: ['as'] }, ...PS_COMMON_TABLE,
];
const CHILD_ITEM_READERS = new Set(['get-childitem', 'gci', 'ls', 'dir']);
// Get-ChildItem の段が出す物を、フォルダーの一覧（{ listing: { folder, recurse, filter, include } }）にする。読めない時は null
// （-Filter に < > " を含む時も読めない）。
function childItemListings(args) {
  const folders = [], positional = [], include = [];
  let filter = null, recurse = false, literal = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = String(args[index]);
    if (!literal && token === '--') { literal = true; continue; }
    const match = literal ? null : token.match(/^-([A-Za-z?][\w?]*)(:(.*))?$/s);
    if (!match) { positional.push(token); continue; }
    const entry = parameterOf(match[1], PS_CHILD_ITEM_TABLE);
    if (!entry || !entry.allowed) return null;
    let value;
    if (entry.valued) {
      value = match[2] !== undefined ? match[3] : args[index + 1];
      if (match[2] === undefined) index += 1;
      if (value === undefined || (match[2] === undefined && /^-[A-Za-z?]/.test(String(value)))) return null;
    }
    if (entry.place === 'recurse') recurse = true;
    else if (entry.place === 'path') folders.push(...String(value).split(',').filter(Boolean));
    else if (entry.place === 'filter') filter = String(value);
    else if (entry.place === 'include') include.push(...String(value).split(',').filter(Boolean));
  }
  if (positional.length > 2) return null;
  if (positional[0] !== undefined) folders.push(...positional[0].split(',').filter(Boolean));
  if (positional[1] !== undefined) { if (filter !== null) return null; filter = positional[1]; }
  // ワイルドカードを含むフォルダーは、どれが出るか分からない。変数・式・逃がし文字を含む値は、実行の時まで決まらない。
  if (folders.some(folder => /[*?[]/.test(folder)) || [...folders, filter ?? '', ...include].some(value => UNSETTLED_VALUE.test(value))) return null;
  // -Filter の < > " は Win32 の照合で別の働きをする（DOS の ? * . の扱い）ので、どれが出るかを読み切れない。
  if (/[<>"]/.test(filter ?? '')) return null;
  return (folders.length ? folders : ['.']).map(folder => ({ listing: { folder, recurse, filter, include, outside: outsideFolder(folder) } }));
}
const UNSETTLED_VALUE = /[$`(]/;
// 今の場所の下と決まらない書き方のフォルダー（.. を含む・~・絶対パス・ドライブ・プロバイダーのパス）。
// 細かい判定（edit-records）は案件の根を知っているので、根の内側・根の祖先なら中身を確かめる。関門は根を知らないので、
// -Filter・-Include の無いこの形の一覧は、対象を読み切れないものとして扱う（pipeWriteUnreadable）。
const outsideFolder = folder => /^(?:~|[\\/]|[A-Za-z]:)/.test(folder) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(folder) || folder.includes('::');
// 前の段の物の一部をそのまま出す（絞り込むだけの）段。Select-Object は -First・-Last・-Skip（数）と -Unique だけの時。
const NARROWING_STAGES = new Set(['where-object', 'where', '?', 'sort-object', 'sort']);
const PS_SELECT_TABLE = [
  { name: 'first', valued: true, allowed: true }, { name: 'last', valued: true, allowed: true }, { name: 'skip', valued: true, allowed: true },
  { name: 'unique', allowed: true }, { name: 'property', valued: true }, { name: 'excludeproperty', valued: true }, { name: 'expandproperty', valued: true },
  { name: 'skiplast', valued: true }, { name: 'index', valued: true }, { name: 'skipindex', valued: true }, { name: 'wait' }, { name: 'caseinsensitive' }, ...PS_COMMON_TABLE,
];
function narrowingSelect(args) {
  for (let index = 0; index < args.length; index += 1) {
    const match = String(args[index]).match(/^-([A-Za-z?][\w?]*)(:(.*))?$/s);
    if (!match) return false;
    const entry = parameterOf(match[1], PS_SELECT_TABLE);
    if (!entry || !entry.allowed) return false;
    if (!entry.valued) continue;
    const value = match[2] !== undefined ? match[3] : args[++index];
    if (!/^\d+$/.test(String(value ?? ''))) return false;
  }
  return true;
}
// パイプの段が出す物（受け手の対象）。読めない時は null。段の数に比例する時間で終える（絞り込みの段を前へたどるだけ）。
// - 文字列の定数（'p'・"p"・カンマで並べた 'a','b'。$ と ` を含まない）: { path } をそれぞれ。
// - Get-Item・Resolve-Path・Convert-Path・New-Item（と別名。Set-Location の pipelineLocations と同じ表 PIPE_READERS）: 読んだパスを { path } で。
// - Get-ChildItem（gci・ls・dir）: フォルダーの一覧 { listing }（childItemListings）。
// - パスを出す段・一覧の段が、さらに前の段からパイプの値を受ける形: 読めない。
// - 絞り込むだけの段（Where-Object・Sort-Object・数だけの Select-Object）: さらに前の段を読む。
// - それ以外（変数・式・Get-Content・ForEach-Object・一覧に無い cmdlet・ワイルドカードのパス・Get-ChildItem の一覧に無い旗）: 読めない。
function pipeStageItems(stage) {
  for (let current = stage; current; current = current.pipedFrom) {
    if (current.shell !== 'powershell') return null;
    if (powershellLiteral(current.programSource)) {
      const body = literalSource(current);
      if (body === null || /[$`]/.test(body)) return null;
      const items = literalList(body);
      return items && items.length ? items.filter(Boolean).map(path => ({ path })) : null;
    }
    const program = current.program, args = current.args ?? [];
    if (NARROWING_STAGES.has(program)) continue;
    if (program === 'select-object' || program === 'select') { if (narrowingSelect(args)) continue; return null; }
    // パスを出す段・一覧の段がさらに前の段からパイプの値を受ける時（'tools' | gci・gi tools | gci）は、-Path にその値が束縛されるので、
    // 引数だけから読むと別の場所（今の場所など）と取り違える。読めない段とする。
    if ((PIPE_READERS[program] || CHILD_ITEM_READERS.has(program)) && current.pipedFrom) return null;
    if (PIPE_READERS[program]) {
      const paths = cmdletLocations(args, PIPE_READERS[program]);
      return paths && !paths.some(path => UNSETTLED_VALUE.test(path)) ? paths.map(path => ({ path })) : null;
    }
    if (CHILD_ITEM_READERS.has(program)) return childItemListings(args);
    return null;
  }
  return null;
}
// PowerShell の区切りで、パイプの入力を対象にして書き込む・消す受け手なら、その対象。そうでなければ null。返り値:
// - { receiver, readable: true, items }: 前の段から読めた対象。items は { path }（パスの値）か
//   { listing: { folder, recurse, filter, include, outside } }（outside は今の場所の下と決まらない書き方のフォルダー）。
// - { receiver, readable: false }: 前の段から読めない（関門の印「パイプの入力を受ける書き込み（対象を読み切れない）」）。
// 受け手の引数に対象のパスがある時は null（今どおり引数から読む）。bash・cmd のパイプは対象にしない。
// edit-records の readingTargets（細かい判定）と command-gate（関門）が共通に使う。関門が印にするかは pipeWriteUnreadable で決める。
export function pipeWriteUnreadable(result) {
  if (!result) return false;
  if (!result.readable) return true;
  // 今の場所の下と決まらないフォルダーを -Filter・-Include で絞らずに渡す一覧は、根を知らない関門では中身を読み切れない
  // （根の内側・根の祖先なら細かい判定が中身を確かめて止める）。
  return result.items.some(item => item.listing?.outside && item.listing.filter === null && !item.listing.include.length);
}
export function pipelineWriteTargets(command) {
  if (!command?.pipedFrom || command.shell !== 'powershell') return null;
  if (powershellLiteral(command.programSource)) return null;
  const table = PIPE_WRITE_RECEIVERS[command.program];
  if (!table || receiverHasTarget(command.args ?? [], table)) return null;
  const items = pipeStageItems(command.pipedFrom);
  return items ? { receiver: command.raw || command.program, readable: true, items } : { receiver: command.raw || command.program, readable: false };
}
function cdArgumentsOf(command, shell, args) {
  // 外部プログラムの前置き（env・nohup・timeout・sudo・exec など）の後ろの cd は、外部コマンドとして探され場所を動かさないので cd ではない（commandOf の outOfShell）。
  if (command?.outOfShell) return null;
  const literal = shell === 'powershell' && powershellLiteral(command?.programSource);
  // 名前が cd に当たる文字列リテラル（"cd" ..・"Set-Location" apps\x）は、next では移った先で読んでいたので、弱めないよう移った先と元の場所の両方を候補にする（stay）。
  if (CD_VERB.test(command?.program ?? '')) return { args, stay: literal || (shell === 'cmd' && cmdDisguised(command, command.program, false)), verb: command.program };
  // 空白の無い形の文字列リテラル（"cd.."・'cd\'）は cd ではない（next と同じく元の場所で判定する）。
  if (literal) return null;
  const attached = attachedCd(command?.raw, shell);
  if (!attached) return null;
  const verb = attached[1].toLowerCase();
  const stay = shell === 'powershell' ? !(verb === 'cd' && (attached[2] === '..' || attached[2] === '\\')) : cmdDisguised(command, verb, true);
  return { args: shell === 'powershell' ? [attached[2]] : [attached[2], ...args], stay, verb };
}
// Set-Location・Push-Location の引数。aliases は別名。valued は次の語（か -名前:値 の値）を取るか、place はその値が行き先か。
// uncertain: 版によっては無い引数（ProgressAction は PowerShell 7.4 から、UseTransaction は Windows PowerShell 5.1 だけ）。使った時は失敗して動かない場合も考える。
// -WhatIf・-Confirm・-Force は Set-Location・Push-Location に無いので、表に無い旗として扱う（失敗して動かない。Windows PowerShell 5.1 の
// `Set-Location C:\Windows; Set-Location -Force:$true -LiteralPath:C:\Users` は NamedParameterNotFound で C:\Windows に留まる。2026-11-07 手元で確認）。
const PS_LOCATION_TABLE = [
  { name: 'path', valued: true, place: true }, { name: 'literalpath', aliases: ['pspath', 'lp'], valued: true, place: true }, { name: 'stackname', valued: true },
  { name: 'passthru' }, { name: 'verbose', aliases: ['vb'] }, { name: 'debug', aliases: ['db'] },
  { name: 'erroraction', aliases: ['ea'], valued: true }, { name: 'warningaction', aliases: ['wa'], valued: true }, { name: 'informationaction', aliases: ['infa'], valued: true },
  { name: 'progressaction', aliases: ['proga'], valued: true, uncertain: true }, { name: 'errorvariable', aliases: ['ev'], valued: true }, { name: 'warningvariable', aliases: ['wv'], valued: true },
  { name: 'informationvariable', aliases: ['iv'], valued: true }, { name: 'outvariable', aliases: ['ov'], valued: true }, { name: 'outbuffer', aliases: ['ob'], valued: true },
  { name: 'pipelinevariable', aliases: ['pv'], valued: true }, { name: 'usetransaction', aliases: ['usetx'], uncertain: true },
];
// PowerShell と同じく、名前か別名に完全に一致すればそれ、そうでなければ前置きで 1 つの引数にだけ当たる時にそれを返す（-Stack・-ErrorA）。
// 当たらない・複数に当たる（-E・-O・-W・-I・-P・-Pa）時は null（PowerShell は失敗し、場所は動かない）。
// table を渡すと、その表で読む（パイプの前の段の Get-Item・New-Item など）。
function parameterOf(name, table = PS_LOCATION_TABLE) {
  const lower = name.toLowerCase(), names = entry => [entry.name, ...(entry.aliases ?? [])];
  const exact = table.find(entry => names(entry).includes(lower));
  if (exact) return exact;
  const matches = table.filter(entry => names(entry).some(each => each.startsWith(lower)));
  return matches.length === 1 ? matches[0] : null;
}
const locationParameter = name => parameterOf(name);
// cd の行き先の語を読む。返り値 { targets, stay, bare }:
// - targets: 行き先の語の並び（シェルの値のまま。shellPath は呼び出し側）。null は戻る先の分からない移動（PowerShell の - と +）。空なら行き先の無い cd。
// - stay: cd が失敗して元の場所に留まりうる（表に無い旗・曖昧な略称・値の無い旗・行き先が 2 つ以上）。呼び出し側は元の場所も候補に残す。
// - bare: 引数が無い（-Path・-LiteralPath・-LP・-PassThru・/d だけを含む）cd（edit-records はホームとみなす。今までと同じ）。
// shell は行き先を読むシェル（pathShell。PowerShell の cmdlet はどのシェルでも PowerShell）。verb は cd の動詞（cdArguments の verb。小文字）。
// PowerShell は旗を表で読み、値を取る旗（-ErrorAction Ignore・-StackName s・-ea 0・-OutVariable o）の値を行き先と読まない。
// ただし Set-Location（と別名 sl・cd・chdir）の -StackName は行き先と別のパラメーターセットなので、行き先と並べるとセットが決まらず失敗して動かない
// （Windows PowerShell 5.1 の `Set-Location -StackName s apps\x`・`Set-Location -Path apps\x -StackName s` は場所が動かない。2026-11-07 観測）。この時は stay。
// Push-Location（pushd）の -StackName は行き先と並べてよく、実際に移る。
// bash・cmd は今までどおり、-名前:値 の行き先か、旗（- で始まる語）と /d を除いた最初の語。cmd の /d は下の cmdCdTarget で読む。
// verb を渡さない時、cmd は cd として読む（PowerShell の -StackName の決まりは動詞を渡した時だけ）。
const SET_LOCATION_VERB = /^(?:set-location|sl|cd|chdir)$/i;
export function cdTarget(args, shell, verb = '') {
  if (shell === 'cmd') return cmdCdTarget(args, verb);
  const list = (args ?? []).map(token => String(token));
  const bare = !list.some(token => !/^-(?:path|literalpath|lp|passthru)$/i.test(token) && !/^\/d$/i.test(token));
  if (shell !== 'powershell') {
    const destination = locationValue(list) ?? list.filter(token => !/^\/d$/i.test(token)).find(token => !token.startsWith('-'));
    return { targets: destination === undefined ? [] : [destination], stay: false, bare };
  }
  const places = [];
  let stay = false, literal = false, stack = false;
  for (let index = 0; index < list.length; index += 1) {
    const token = list[index];
    if (!literal && token === '--') { literal = true; continue; }
    const match = literal ? null : token.match(/^-([A-Za-z?][\w?]*)(:(.*))?$/s);
    if (!match) { places.push(token); continue; }
    const entry = locationParameter(match[1]);
    // 表に無い旗・曖昧な略称は失敗して動かない。後ろの語は旗の値かもしれないし行き先かもしれないので、行き先の候補には残す。
    if (!entry) { stay = true; continue; }
    if (entry.uncertain) stay = true;
    if (entry.name === 'stackname') stack = true;
    if (!entry.valued) continue;
    let value = match[2] !== undefined ? match[3] : undefined;
    if (value === undefined) {
      const next = list[index + 1];
      // 値が無い（末尾・次が旗）時は失敗して動かない。
      if (next === undefined || /^-[A-Za-z?]/.test(next)) { stay = true; continue; }
      value = next; index += 1;
    }
    if (entry.place) places.push(value);
  }
  // 行き先が 2 つ以上（位置引数が余る・-Path を重ねる）なら失敗して動かない。読み違いに備えて、どれも候補に残す。
  if (places.length > 1) stay = true;
  // Set-Location 系で -StackName と行き先が並ぶ時は失敗して動かない。
  if (stack && places.length && SET_LOCATION_VERB.test(String(verb))) stay = true;
  return { targets: places.map(token => token === '-' || token === '+' ? null : token), stay, bare };
}
// cmd の cd の行き先。/d（ドライブも切り替える）は cd・chdir の最初の引数の先頭の 1 つだけが切り替えで、続けて行き先を書ける
// （cd/d..\..・cd /d..\..・cd /D"..\.." は cd /d ..\..、cd /dstk は stk。/d の直後の残りが空なら次の語が行き先）。
// pushd は /d を受け付けず（pushd/d..・pushd /d ..・pushd /dapps\x は構文エラー）、2 つ目の /d（cd /d/d ..\..・cd /d /D..）も構文エラー、
// 行き先の後ろの /d（cd /D.. /d）はパスが見つからない失敗で、どれも場所は動かない（2026-11-08 手元の cmd で観測。& の後ろは実行される）。
// この時は /d を外して移った場合の行き先を候補に残し、stay にする（呼び出し側は元の場所も候補にする）。
// 行き先の後ろに語が残る形（cd /d.. extra・cd/d.. extra・cd /dapps\x extra・cd /d ..\.. extra・cd .. extra・chdir .. extra・pushd .. extra）も、
// パスが見つからない失敗で場所は動かない（2026-11-08 手元の cmd で観測）ので stay にする。空白を含むフォルダーへの引用符なしの cd（cd Program Files）は
// 移る場合があるが、移る場合と動かない場合の両方があるので、元の場所も候補に残す（stay）のが止める側に倒れる（空白を含むパス全体の候補は別に足す）。
// & などの区切りの後ろは別のコマンドで、args に入らない。
function cmdCdTarget(args, verb) {
  const tokens = (args ?? []).map(token => String(token));
  if (/^(?:cd|chdir|)$/i.test(String(verb ?? '')) && /^\/d/i.test(tokens[0] ?? '')) {
    if (tokens[0].length === 2) tokens.shift(); else tokens[0] = tokens[0].slice(2);
  }
  const list = tokens.map(token => token.replace(/^(?:\/d)+/i, '')).filter(token => token !== '');
  const stay = tokens.some(token => /^\/d/i.test(token)) || list.length > 1;
  const bare = !list.some(token => !/^-(?:path|literalpath|lp|passthru)$/i.test(token));
  const destination = locationValue(list) ?? list.find(token => !token.startsWith('-'));
  return { targets: destination === undefined ? [] : [destination], stay, bare };
}

// ヒアドキュメントの目印（<<EOF、<<-'EOF'）。here-string（<<<）は含まない。
const HEREDOC_MARKER = /^<<-?[ \t]*(['"]?)([A-Za-z_][\w.-]*)\1/;

// text[index] が改行の時、そこから始まるヒアドキュメントの本文を読み飛ばした位置と本文を返す。
function readHeredocBodies(text, index, delimiters) {
  let position = index + (text[index] === '\r' && text[index + 1] === '\n' ? 2 : 1);
  const bodies = [];
  for (const delimiter of delimiters) {
    const lines = [];
    while (position < text.length) {
      const end = text.indexOf('\n', position);
      const line = text.slice(position, end < 0 ? text.length : end).replace(/\r$/, '');
      position = end < 0 ? text.length : end + 1;
      if (line.trim() === delimiter) break;
      lines.push(line);
    }
    bodies.push(lines.join('\n'));
  }
  return { position, body: bodies.join('\n') };
}

// 対応する閉じ記号の位置（引用符の中・ヒアドキュメントの本文・コメントは数えない）。見つからなければ -1。1回の走査で求める。
function closingOf(text, open, shell) {
  const opener = text[open], closer = opener === '(' ? ')' : '}';
  let depth = 0, quote = null;
  const heredocs = [];
  for (let index = open; index < text.length; index += 1) {
    const character = text[index];
    if (quote) { if (quoteOf(character, shell) === quote) quote = null; else if (quote === '"' && character === quotedEscapeOf(shell)) index += 1; continue; }
    // 引用符の外のエスケープの後ろの 1 文字は、引用符・かっこ・コメントとして読まない。
    if (character === escapeOf(shell) && text[index + 1] !== undefined && !keepsMeaning(shell, text[index + 1], text[index + 2])) { index += 1; continue; }
    // bash の $$ と $'…'（ANSI-C の引用。中の \' では閉じない）。
    if (pidAt(text, index, shell)) { index += 1; continue; }
    if (ansiCAt(text, index, shell)) { const end = ansiCEnd(text, index); if (end < 0) return -1; index = end; continue; }
    if (character === '<' && text[index + 1] === '<' && text[index + 2] !== '<') {
      const marker = text.slice(index, index + 80).match(HEREDOC_MARKER);
      if (marker) { heredocs.push(marker[2]); index += marker[0].length - 1; continue; }
    }
    if ((character === '\n' || character === '\r') && heredocs.length) { index = readHeredocBodies(text, index, heredocs.splice(0)).position - 1; continue; }
    if (character === '#' && (index === 0 || /\s/.test(text[index - 1]))) { const end = text.indexOf('\n', index); index = end < 0 ? text.length : end - 1; continue; }
    if (quoteOf(character, shell)) quote = quoteOf(character, shell);
    else if (character === '(' || character === '{') depth += 1;
    else if (character === ')' || character === '}') { depth -= 1; if (depth === 0 && character === closer) return index; if (depth < 0) return -1; }
  }
  return -1;
}

// 最上位の区切りで分ける。グループの中・引用符の中・ヒアドキュメントの本文では区切らない。
// 各区切りに、前が | か（piped）と、後ろの区切りの種類（ends: ';'・'&&'・'||'・'|'・'|&'・'&'・'\n'。末尾は null）を残す。
// bash の |&（標準エラーも渡すパイプ）は 2 文字で 1 つのパイプとして読む。
// 中身の無い区切り（| の直後の改行、PowerShell の | & コマンド）は、前の | を後ろへ持ち越す（piped を消さない）。
// called: 中身の無い & の直後の区切りか（PowerShell の呼出し演算子 & "cd.." は、引用符の語をコマンドとして実行する。cdArguments で使う）。
function splitSegments(text, shell) {
  const segments = [], heredocs = [];
  const continuation = CONTINUATION[shell] ?? '\\';
  let current = '', index = 0, quote = null, depth = 0, piped = false, called = false;
  const push = (heredoc = '', nextPiped = false, ends = null) => {
    // PowerShell の代入の右側の &（$x = & "cd.."・$x += & "cd.."・[string]$x = & "cd.."）は呼出し演算子なので、後ろの区切りを called にする。
    // 区切りが代入の文の時だけ。echo a= & "cd.."・a=& "cd.." の & はバックグラウンドジョブの印で、後ろの "cd.." は文字列を出すだけ。
    if (current.trim() || heredoc) { segments.push({ text: current, heredoc, piped, ends, called }); piped = nextPiped; called = shell === 'powershell' && ends === '&' && !heredoc && POWERSHELL_ASSIGNED.test(current); }
    else { piped = piped || nextPiped; called = called || ends === '&'; }
    current = '';
  };
  while (index < text.length) {
    const character = text[index], next = text[index + 1];
    if (quote) {
      current += character;
      if (quote.length === 2) {
        // PowerShellのhere-string（@" … "@）は、行頭の "@ で終わる。
        if (character === '\n' && quoteOf(text[index + 1], shell) === quote[1] && text[index + 2] === '@') { current += text[index + 1] + '@'; index += 3; quote = null; continue; }
      } else if (quote === '"' && character === quotedEscapeOf(shell) && next !== undefined && !(shell === 'powershell' && next === '$')) { current += next; index += 2; continue; }
      else if (quote === '"' && character === '$' && next === '(') {
        // "$( … )" の中の引用符やヒアドキュメントは、外側の引用符を閉じない。
        const end = closingOf(text, index + 1, shell);
        const stop = end < 0 ? text.length - 1 : end;
        current += text.slice(index + 1, stop + 1); index = stop + 1; continue;
      } else if (quote === '"' && character === '`' && shell !== 'powershell' && shell !== 'cmd') {
        // bashの "`…`" の中の引用符は、外側の引用符を閉じない。
        const end = text.indexOf('`', index + 1), stop = end < 0 ? text.length - 1 : end;
        current += text.slice(index + 1, stop + 1); index = stop + 1; continue;
      } else if (quoteOf(character, shell) === quote) quote = null;
      index += 1; continue;
    }
    // 行の継続（シェルの種類ごと）。
    if (character === continuation && (next === '\n' || (next === '\r' && text[index + 2] === '\n'))) { current += ' '; index += next === '\r' ? 3 : 2; continue; }
    // 引用符の外のエスケープ（bash の \、PowerShell の `、cmd の ^）の後ろの 1 文字は、区切り・引用符の開始・コメントとして読まない。
    // $ と bash の ` は働きを残す（コマンド置換の中身を判定し続ける）。
    if (character === continuation && next !== undefined && next !== '\n' && next !== '\r') {
      if (keepsMeaning(shell, next, text[index + 2])) { current += character; index += 1; continue; }
      current += character + next; index += 2; continue;
    }
    // コメント: 語頭の # から行末まで。PowerShellの <# … #>。
    if (character === '#' && (current === '' || /\s$/.test(current))) { const end = text.indexOf('\n', index); index = end < 0 ? text.length : end; continue; }
    if (character === '<' && next === '#' && shell === 'powershell') { const end = text.indexOf('#>', index + 2); index = end < 0 ? text.length : end + 2; continue; }
    // PowerShell の here-string（@" 改行 … 改行 "@）。cmd・bash には無いので当てない。
    if (character === '@' && shell === 'powershell' && quoteOf(next, shell) && (text[index + 2] === '\n' || (text[index + 2] === '\r' && text[index + 3] === '\n'))) { quote = '@' + quoteOf(next, shell); current += character + next; index += 2; continue; }
    // bashのバッククォートによるコマンド置換（`…`）の中では区切らない。
    if (character === '`' && shell !== 'powershell' && shell !== 'cmd') { const end = text.indexOf('`', index + 1), stop = end < 0 ? text.length - 1 : end; current += text.slice(index, stop + 1); index = stop + 1; continue; }
    // bash の $$ と $'…'（ANSI-C の引用。中の \' では閉じない。閉じていなければ末尾まで）。
    if (pidAt(text, index, shell)) { current += '$$'; index += 2; continue; }
    if (ansiCAt(text, index, shell)) { const end = ansiCEnd(text, index), stop = end < 0 ? text.length - 1 : end; current += text.slice(index, stop + 1); index = stop + 1; continue; }
    if (quoteOf(character, shell)) { quote = quoteOf(character, shell); current += character; index += 1; continue; }
    if (character === '$' && next === '(') { const end = closingOf(text, index + 1, shell); const stop = end < 0 ? text.length - 1 : end; current += text.slice(index, stop + 1); index = stop + 1; continue; }
    if (character === '<' && next === '<' && text[index + 2] !== '<') {
      const marker = text.slice(index, index + 80).match(HEREDOC_MARKER);
      if (marker) { heredocs.push(marker[2]); current += marker[0]; index += marker[0].length; continue; }
    }
    if (character === '\n' || character === '\r') {
      if (heredocs.length) {
        const { position, body } = readHeredocBodies(text, index, heredocs.splice(0));
        // グループの中では本文ごと中の分解に渡す。最上位では区切りの本文として持つ。
        if (depth > 0) { current += text.slice(index, position); index = position; continue; }
        push(body, false, '\n'); index = position; continue;
      }
      if (depth > 0) { current += character; index += 1; continue; }
      push('', false, '\n'); index += character === '\r' && next === '\n' ? 2 : 1; continue;
    }
    if (character === '(' || character === '{') { depth += 1; current += character; index += 1; continue; }
    if (character === ')' || character === '}') { if (depth > 0) depth -= 1; current += character; index += 1; continue; }
    if (depth === 0) {
      if (character === ';') { push('', false, ';'); index += 1; continue; }
      if ((character === '&' && next === '&') || (character === '|' && next === '|')) { push('', false, character + next); index += 2; continue; }
      if (character === '|' && next === '&' && bashDialect(shell) && text[index - 1] !== '>') { push('', true, '|&'); index += 2; continue; }
      if (character === '|' && text[index - 1] !== '>') { push('', true, '|'); index += 1; continue; }
      if (character === '&' && text[index - 1] !== '>' && next !== '>') { push('', false, '&'); index += 1; continue; }
    }
    current += character; index += 1;
  }
  push();
  return segments;
}

// ---- PowerShell の、変数の書き方でファイルに書く形 ----
// 名前がファイルの場所の変数（${C:\x\a.txt}・${C:a.txt}・$C:a・${FileSystem::C:\x\a.txt}）への代入は、その場所のファイルへの書き込みになる。
// Windows PowerShell 5.1 で、一時フォルダーの守らない名前で確かめた（2026-12-17）:
// - 書く: = += -= *= /= %=、後ろと前の ++・--、[型] の前置き、$a = ${…} = 値 の連ね、並べた代入（$null, ${…} = 1, 2・${…}, $b = 1, 2）、
//   かっこで囲んだ左辺（(${…}) = 値・($a, ${…}) = 1, 2・(${…})++・++(${…})・[int](${…})++）、foreach (${…} in …)、ブロック・かっこ・$( ) の中。
//   ++・-- は、ファイルが無い時（1・-1 を書く）と中身が数の時に書く（中身が文章のファイルでは失敗して書かない）。2026-12-18 に確かめた。
// - 書かない: 読むだけの形（$x = ${…}・if (${…} -eq 1)）、メンバー・添字への代入（${…}.Length = 5・${…}[0] = 1・${…}::x = 1）、引数の束縛（param(${…})）。
// - 名前がファイルの場所なのは、1 文字のドライブで始まる時（C:\…・今の場所から読む C:名前）、provider の表記で始まる時（FileSystem::…）、
//   区切り 2 つで始まり : を含む時（\\?\C:\…・\\.\C:\…。実在のファイルには書けた）。$env:X・${function:f}・${global:x}・$script:C:x のように
//   名前の前置きが 2 文字以上の物と、先頭に空白のある名前（${ C:\…}）は、ファイルの場所ではない。
// - 波かっこの中の ` は次の 1 文字を逃がす（`n・`t などは制御文字、ほかはその字。${C:\to`ols\a} は C:\tools\a に書く）。引用符は名前の字。
// - 波かっこの無い名前は、文字・数字・_・?・: まで（. と \ は入らない。$C:a.txt は $C:a のメンバー。:: の手前で終わる）。
// PowerShell 7 の ??= は 5.1 に無いので実機では確かめていないが、同じ代入として読む。
const PS_PLAIN = /\$((?:[\p{L}\p{Nd}_?]|:(?!:))+)/yu;
const PS_BACKTICK = { 0: '\0', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const psUnescaped = name => (name.includes('`') ? name.replace(/`([\s\S])/g, (_, next) => PS_BACKTICK[next] ?? next) : name);
// 変数の名前がファイルの場所かは、名前の頭で決まる（区切り 2 つで始まる名前は、: を含む時だけ）。
// PS_NAME_HEAD: 名前の頭として読む字数（provider の表記の前置きが、どの字も ` で逃がして書かれていても収まる長さ）。
const PS_DRIVE_NAME = /^[A-Za-z]:./s;
const PS_PROVIDER_NAME = /^(?:Microsoft\.PowerShell\.Core[\\/])?FileSystem::/i;
const PS_NAME_HEAD = 96;
// 変数の語の後ろの形。空白は PowerShell が空白と読む字（\s に入らない U+0085 を足す）。
// - PS_ASSIGN: 代入の演算子（手前の空白と、かっこで囲んだ左辺の閉じかっこを含む）。PS_STEP: 後ろの ++・--（手前の空白と閉じかっこを含む。
//   (${…})++・(${…}) --）。PS_EACH: foreach の in。
// - PS_NEXT: 並べた左辺の次の変数まで（カンマと、その後ろの空白・開きかっこ・[型]）。PS_MEMBER: メンバー・添字（.名前・::名前・[添字]）。
// どれも、位置ごとに選び方が 1 つに決まる形と、長さを区切った [ ] だけで書く（後戻りで時間が延びない）。
// PowerShell は、en ダッシュ（U+2013）・em ダッシュ（U+2014）・横線（U+2015）を - と同じ字として読む（–=・—=・―= は -=、––・——・―― と、
// - と混ぜた -– は --）。Windows PowerShell 5.1 で、一時フォルダーの守らない名前で確かめた（2026-12-18。どれも -1 を書いた）。
const PS_DASH = '\\-\u2013\u2014\u2015';
const PS_ASSIGN = new RegExp(`[\\s\\u0085)]*(?:[${PS_DASH}+*\\/%]?=|\\?\\?=)`, 'y');
const PS_STEP = new RegExp(`[\\s\\u0085)]*(?:\\+\\+|[${PS_DASH}]{2})`, 'y');
const psDash = character => character === '-' || character === '\u2013' || character === '\u2014' || character === '\u2015';
const PS_EACH = /[\s\u0085]+in[\s\u0085]/yi;
const PS_NEXT = /[\s\u0085)]*,(?:[\s\u0085(]|\[[^\[\]\r\n]{0,200}\])*/y;
const PS_MEMBER = /(?:\.[\p{L}\p{Nd}_]+|::[\p{L}\p{Nd}_]+|\[[^\[\]\r\n]{0,200}\])+/yu;
const psMatch = (pattern, text, at) => { pattern.lastIndex = at; const match = pattern.exec(text); return match ? match[0].length : 0; };
// 前の ++・--（++${…}・-- $C:a。かっこで囲んだ ++(${…})・++ ((${…})) も）。演算子の頭の位置を返す。無ければ -1。
function psSteppedBefore(text, index) {
  let at = index - 1;
  while (at >= 0 && /[\s\u0085(]/.test(text[at])) at -= 1;
  return at >= 1 && ((text[at] === '+' && text[at - 1] === '+') || (psDash(text[at]) && psDash(text[at - 1]))) ? at - 1 : -1;
}
// 1 つの文字列の中の PowerShell の変数の語を読む道具。どの $ の位置も、変数の語の始まりの候補として読める（引用符の中か、外の ${…} の名前の中かは
// 呼び出し側が決める）。同じ所を読み直さないよう、波かっこの閉じの位置と、語の後ろの形の結果を覚える（入力の長さに比例する時間で終わる）。
function psReader(text) {
  // 波かっこの語（${…}）の始まり（$ の位置）→ { end（閉じの } の次の位置）, colon（名前に : があるか） }。閉じの } が無い ${ は入れない。
  // 前から 1 回で読む。波かっこの中の ${ は、外の ${ と同じ } で閉じる（` の逃がしの組は、${ の 2 字の後ろで外の読み方と必ず揃う）。
  let braces = null;
  const bracesOf = () => {
    if (braces) return braces;
    braces = new Map();
    let pending = null, colon = -1;
    for (let at = text.indexOf('${'); at >= 0 && at < text.length; at += 1) {
      if (pending === null) {
        at = text.indexOf('${', at);
        if (at < 0) break;
        pending = [at]; colon = -1; at += 1;
        continue;
      }
      let character = text[at];
      // ` は次の 1 文字を逃がす（} を逃がせば閉じない）。逃がした字も名前の字なので、: と ${ の始まりは数える。
      const escaped = character === '`';
      if (escaped) { at += 1; character = text[at]; }
      if (character === '}' && !escaped) { for (const start of pending) braces.set(start, { end: at + 1, colon: colon >= start + 2 }); pending = null; }
      else if (character === ':') colon = at;
      else if (character === '$' && text[at + 1] === '{') pending.push(at);
    }
    return braces;
  };
  // $ の位置の変数の語: { end（語の次の位置）, braced, colon }。変数の語でなければ（閉じない ${ も）null。
  const variableAt = at => {
    if (text[at + 1] === '{') {
      const found = bracesOf().get(at);
      return found ? { end: found.end, braced: true, colon: found.colon } : null;
    }
    PS_PLAIN.lastIndex = at;
    const match = PS_PLAIN.exec(text);
    return match ? { end: at + match[0].length, braced: false, colon: true } : null;
  };
  // 名前がファイルの場所か。名前の頭だけを読む（長い名前の中の候補ごとに、名前の全体を写さない）。
  const fileVariable = (at, variable) => {
    if (!variable.braced) return PS_DRIVE_NAME.test(text.slice(at + 1, Math.min(variable.end, at + 4)));
    const head = psUnescaped(text.slice(at + 2, Math.min(variable.end - 1, at + 2 + PS_NAME_HEAD)));
    return PS_DRIVE_NAME.test(head) || PS_PROVIDER_NAME.test(head) || (variable.colon && /^[\\/]{2}/.test(head));
  };
  // 語の後ろの形は、位置ごとに 1 回だけ読む。
  const members = new Map(), chains = new Map(), tails = new Map();
  const memberLength = end => {
    let length = members.get(end);
    if (length === undefined) { length = psMatch(PS_MEMBER, text, end); members.set(end, length); }
    return length;
  };
  // from（変数の語の後ろ）から、並べた左辺（, 変数 …）を読み進めて届いた、代入の演算子の次の位置。届かなければ -1。
  // 結果は始めた位置だけで決まるので、通った位置（並びの語の後ろ）にも同じ結果を覚える。
  const chainFrom = from => {
    const visited = [];
    let at = from, stop = -1;
    for (;;) {
      const known = chains.get(at);
      if (known !== undefined) { stop = known; break; }
      visited.push(at);
      const operator = psMatch(PS_ASSIGN, text, at);
      if (operator) { stop = at + operator; break; }
      const next = psMatch(PS_NEXT, text, at), start = at + next;
      const variable = next && text[start] === '$' ? variableAt(start) : null;
      if (!variable) break;
      at = variable.end + memberLength(variable.end);
    }
    for (const position of visited) chains.set(position, stop);
    return stop;
  };
  // 語の後ろの ++・--（演算子の次の位置）と、foreach の in（語の次の位置）。どちらでもなければ -1。
  const tailAt = end => {
    let tail = tails.get(end);
    if (tail === undefined) {
      const step = psMatch(PS_STEP, text, end);
      tail = step ? end + step : psMatch(PS_EACH, text, end) ? end : -1;
      tails.set(end, tail);
    }
    return tail;
  };
  return {
    variableAt,
    fileAt(at) { const variable = variableAt(at); return variable !== null && fileVariable(at, variable); },
    // ` を解いた名前（at は変数の語の始まり）。
    nameAt(at) { const variable = variableAt(at); return variable.braced ? psUnescaped(text.slice(at + 2, variable.end - 1)) : text.slice(at + 1, variable.end); },
    // $ の位置の語が、名前がファイルの場所の変数への代入の左辺か（メンバー・添字の付いた語は左辺に数えない）。
    // 返す値: 代入の演算子・後ろの ++・-- の次の位置（foreach の in と、前の ++・-- の形は、語の次の位置）。左辺でなければ -1。
    assignedAt(at) {
      const variable = variableAt(at);
      if (!variable || !fileVariable(at, variable) || memberLength(variable.end)) return -1;
      const stop = chainFrom(variable.end);
      if (stop >= 0) return stop;
      const tail = tailAt(variable.end);
      if (tail >= 0) return tail;
      return psSteppedBefore(text, at) >= 0 ? variable.end : -1;
    },
    // $ の位置の語（名前がファイルの場所の変数で、メンバー・添字が付かない）の前の ++・-- の位置。無ければ -1。
    steppedAt(at) {
      const variable = variableAt(at);
      return variable && fileVariable(at, variable) && !memberLength(variable.end) ? psSteppedBefore(text, at) : -1;
    },
  };
}
// 1 つの区切りの中の、名前がファイルの場所の変数への代入の代入先を集める（names。` を解いた名前で、重複は除く）。wordsOf が使う。
// - variable(index): 引用符の外の $ の位置ごとに、前から順に呼ぶ。読んだ語の中の $ は名前の字なので読まない。
// - group(open, close): 語の頭の ( … ) ごとに呼ぶ（open は ( の位置、close は対応する ) の次の位置）。かっこで囲んだ左辺（(${…}) = 値・($a, ${…}) = 1, 2・
//   (${…})++・++ (${…})）: 中の変数の語のうち、代入の演算子・++・-- がかっこの外にある物を数える（かっこの中にある物は、中を分解する時に数える）。
//   かっこの中の $ は、引用符の中か、ほかの語の名前の中かを読み分けずに、どれも変数の語の候補として読む（数える側に倒す）。
function psAssignments(text) {
  const reader = psReader(text), names = [], seen = new Set();
  let inside = 0;
  const note = at => { const name = reader.nameAt(at); if (!seen.has(name)) { seen.add(name); names.push(name); } };
  return {
    names,
    variable(index) {
      if (index < inside) return;
      const variable = reader.variableAt(index);
      if (!variable) return;
      inside = variable.end;
      if (reader.assignedAt(index) >= 0) note(index);
    },
    group(open, close) {
      for (let at = text.indexOf('$', open + 1); at >= 0 && at < close; at = text.indexOf('$', at + 1)) {
        if (reader.assignedAt(at) > close) { note(at); continue; }
        // 前の ++・-- が、かっこの外（開きかっこより前）にある。
        const stepped = reader.steppedAt(at);
        if (stepped >= 0 && stepped < open) note(at);
      }
    },
  };
}
// 読み分けをしない走査。関門（danger-words.mjs）と大きさの見積もり（command-gate.mjs）が使う。引用符の中か、ほかの語の名前の中かを読み分けずに、
// どの $ の位置も変数の語の始まりの候補として読む（細かい判定が引用符の境目を読み違える書き方でも、当てる側・数える側に倒す）。
// powershellFileAssigned: 名前がファイルの場所の変数への代入の形があるか。
export function powershellFileAssigned(text) {
  const source = String(text ?? '');
  if (!source.includes('$')) return false;
  const reader = psReader(source);
  for (let at = source.indexOf('$'); at >= 0; at = source.indexOf('$', at + 1)) if (reader.assignedAt(at) >= 0) return true;
  return false;
}
// fileVariableCount: 名前がファイルの場所の変数の語の数（代入の左辺なら、細かい判定が 1 つずつ書き込み先にする。1 語にいくつも書ける: ${C:a},${C:b}=1,2）。
export function fileVariableCount(text) {
  const source = String(text ?? '');
  if (!source.includes('$')) return 0;
  const reader = psReader(source);
  let count = 0;
  for (let at = source.indexOf('$'); at >= 0; at = source.indexOf('$', at + 1)) if (reader.fileAt(at)) count += 1;
  return count;
}

// ---- bash の >& 語 ----
// >& の後ろの語が、複製・閉じる形（数字の並び・数字と -・- だけ）でなければ、その語はファイル（>& file・>&file・1>& file は、標準出力と
// 標準エラーをファイルへ書く）。Git Bash の bash 5.2 で、一時フォルダーの守らない名前で確かめた（2026-12-17）: >&2x は 2x、>&2"y" は 2y という
// ファイルに書く。>& 2・>&"2"・>&2- は複製、>&- は閉じる。
// 前の番号が 1 以外（2>& file）と >>& file は bash では失敗するが、止める側に倒してファイルと読む（zsh の手引きには、標準出力と標準エラーを
// 追記する >>& がある。zsh は、この PC では確かめていない）。
// >&-x は、bash は「閉じる」と引数 x に読むが、これも止める側に倒して -x というファイルと読む。
// DESCRIPTOR_WORD: 語の値（引用符と逃がしを解いた後）が複製・閉じる形か（wordsOf が使う）。
const DESCRIPTOR_WORD = /^(?:\d+-?|-)$/;
// descriptorAfter: 読み分けをしない形（関門の danger-words.mjs が使う）。text の from（>& の & の次の位置）から見て、複製・閉じる形か。
// 空白の後ろの、数字の並び（行の継続を挟んでもよい）と - の後ろが、終わり・空白・区切り（; & | < > ( )）ならそう。
// 数字の後ろの閉じの引用符は読み飛ばす（bash -c "ls >&2"・`ls >&2`。引用符の後ろに字が続く >&2"y" はファイル）。1 回の走査。
export function descriptorAfter(text, from) {
  let at = from;
  while (text[at] === ' ' || text[at] === '\t') at += 1;
  let digits = 0;
  for (;;) {
    const code = text.charCodeAt(at);
    if (code >= 48 && code <= 57) { at += 1; digits += 1; continue; }
    if (text[at] === '\\' && (text[at + 1] === '\n' || (text[at + 1] === '\r' && text[at + 2] === '\n'))) { at += text[at + 1] === '\r' ? 3 : 2; continue; }
    break;
  }
  if (text[at] === '-') at += 1;
  else if (!digits) return false;
  while (text[at] === '"' || text[at] === "'" || text[at] === '`') at += 1;
  return at >= text.length || /[\s;&|<>()]/.test(text[at]);
}

// 1つの区切りを語に分ける。引用符を外し、隣り合う部分（"$HOME"/.claude）は1語につなぐ。
// リダイレクト先、コマンド置換、グループ（( ) と { }）の中身は別に集める。
// 語とリダイレクト先は、bash の値（words・redirects）と書いたままの値（written.words・written.redirects）を同じ切れ目で両方持つ。
// 書いたままの値が違うのは、bash の方言の引用符の外の \+普通の文字（\h）がある語だけ（bash の値は h、書いたままの値は \h）。
// assigned: PowerShell の、名前がファイルの場所の変数への代入の代入先（上の psAssignments。語の読み方は変えずに、代入先の名前だけを別に集める）。
// spent: bash の >& の後ろの、リダイレクトの残りの語（& と後ろの語。>&2x の x、2>&1- の - も）があったか。bash の本当の読み方では、これらは
// リダイレクトの一部で引数ではない（cp a tools/x >& /dev/null の行き先は tools/x）。今までの読み方は語（引数）に残す。unspent が真の時は語に残さない
// （bash の本当の読み方。parseReadings が、残りの語があった入力だけ、この読み方でも分解する）。
function wordsOf(text, shell, unspent = false) {
  const words = [], redirects = [], nested = [], writtenWords = [], writtenRedirects = [], sources = [];
  const assignments = shell === 'powershell' && text.includes('$') ? psAssignments(text) : null;
  let word = null, written = null, quote = null, index = 0, start = 0;
  // 直近の >& の先読みの範囲（& の位置から、先読みした語の終わりまで）。この範囲で始まる語が、リダイレクトの残りの語。
  let spentFrom = -1, spentTo = -1, spent = false;
  // 語に足す。second は書いたままの値に足すもの（省けば同じ）。語の始まりの位置を覚え、元の文字列（sources。引用符・^ を外す前）を残す。
  const add = (value, second = value) => { if (word === null) start = index; word = (word ?? '') + value; written = (written ?? '') + second; };
  const flush = () => {
    if (word !== null) {
      const remainder = start >= spentFrom && start < spentTo;
      if (remainder) spent = true;
      if (!(remainder && unspent)) { words.push(word); writtenWords.push(written); sources.push(text.slice(start, index)); }
    }
    word = null; written = null;
  };
  const readWord = () => {
    while (index < text.length && /[ \t]/.test(text[index])) index += 1;
    let value = '', second = '', inner = null;
    while (index < text.length) {
      const character = text[index];
      const escaped = inner === '"' ? quotedEscape(text, index, shell) : inner ? null : unquotedEscape(text, index, shell);
      if (escaped) { value += escaped.value; second += escaped.written ?? escaped.value; index += escaped.advance; continue; }
      if (inner) { if (quoteOf(character, shell) === inner) inner = null; else { value += character; second += character; } index += 1; continue; }
      const dollar = dollarQuote(text, index, shell);
      if (dollar) { value += dollar.value; second += dollar.value; index += dollar.advance; continue; }
      if (quoteOf(character, shell)) { inner = quoteOf(character, shell); index += 1; continue; }
      if (/\s|[;&|<>)]/.test(character)) break;
      value += character; second += character; index += 1;
    }
    return { value, written: second };
  };
  while (index < text.length) {
    const character = text[index], next = text[index + 1];
    if (quote) {
      if (quote.length === 2) {
        if (character === '\n' && quoteOf(text[index + 1], shell) === quote[1] && text[index + 2] === '@') { index += 3; quote = null; continue; }
        add(character); index += 1; continue;
      }
      if (quoteOf(character, shell) === quote) { quote = null; index += 1; continue; }
      const escaped = quote === '"' ? quotedEscape(text, index, shell) : null;
      if (escaped) { add(escaped.value); index += escaped.advance; continue; }
      if (quote === '"' && character === '$' && next === '(') {
        const end = closingOf(text, index + 1, shell), stop = end < 0 ? text.length - 1 : end;
        nested.push({ script: text.slice(index + 2, end < 0 ? text.length : end), scoped: true });
        add(text.slice(index, stop + 1)); index = stop + 1; continue;
      }
      if (quote === '"' && character === '`' && shell !== 'powershell' && shell !== 'cmd') {
        const end = text.indexOf('`', index + 1), stop = end < 0 ? text.length - 1 : end;
        nested.push({ script: text.slice(index + 1, end < 0 ? text.length : end), scoped: true });
        add(text.slice(index, stop + 1)); index = stop + 1; continue;
      }
      add(character); index += 1; continue;
    }
    // 引用符の外のエスケープ。後ろの文字を普通の文字として語に足す（bash の \h は h。書いたままの値には \h を足す）。
    const escaped = unquotedEscape(text, index, shell);
    if (escaped) { add(escaped.value, escaped.written ?? escaped.value); index += escaped.advance; continue; }
    if (/\s/.test(character)) { flush(); index += 1; continue; }
    // PowerShell の here-string の開始（@" と @'）。cmd の @"npm" run deploy の @ はエコーを止める印なので当てない。
    if (character === '@' && shell === 'powershell' && quoteOf(next, shell) && word === null) { quote = '@' + quoteOf(next, shell); add(''); index += 2; continue; }
    const dollar = dollarQuote(text, index, shell);
    if (dollar) { add(dollar.value); index += dollar.advance; continue; }
    if (quoteOf(character, shell)) { quote = quoteOf(character, shell); add(''); index += 1; continue; }
    if (character === '$' && next === '(') {
      const end = closingOf(text, index + 1, shell), stop = end < 0 ? text.length - 1 : end;
      nested.push({ script: text.slice(index + 2, end < 0 ? text.length : end), scoped: true });
      add(text.slice(index, stop + 1)); index = stop + 1; continue;
    }
    if (character === '`' && shell !== 'powershell' && shell !== 'cmd') {
      const end = text.indexOf('`', index + 1), stop = end < 0 ? text.length - 1 : end;
      nested.push({ script: text.slice(index + 1, end < 0 ? text.length : end), scoped: true });
      add(text.slice(index, stop + 1)); index = stop + 1; continue;
    }
    // PowerShell の配列の部分式 @( … ) は、中身を今のシェルで実行する（@(git push --force)・$x = @(…)・Write-Output @(…)）。
    // 語の頭の時だけ ( … ) と同じに読む: 中を nested に積み、語は @ を落とした GROUP の語にする（Start-Process の -ArgumentList @('a','b') も ( … ) と同じ道）。
    // 場所の扱い（scoped）は $( )・( ) と同じ。@{ … }（ハッシュ）と bash・cmd の @( は変えない。
    if (character === '@' && next === '(' && shell === 'powershell' && word === null) {
      const end = closingOf(text, index + 1, shell);
      nested.push({ script: text.slice(index + 2, end < 0 ? text.length : end), scoped: true });
      add(GROUP + text.slice(index + 1, end < 0 ? text.length : end + 1)); index = end < 0 ? text.length : end + 1; continue;
    }
    // グループ: ( … ) はその中だけに効く範囲（サブシェル）、{ … } は同じ範囲（PowerShellのスクリプトブロック、bashの波かっこ）。
    const braceGroup = character === '{' && (() => { const end = closingOf(text, index, shell); return /\s/.test(text.slice(index + 1, end < 0 ? text.length : end)); })();
    if ((character === '(' || braceGroup) && word === null && text[index - 1] !== '$' && text[index - 1] !== '@') {
      // { } は中に空白がある時だけグループ（{} や {a,b} は語の一部）。
      const end = closingOf(text, index, shell);
      // PowerShell の、かっこで囲んだ左辺（(${C:\x\a.txt}) = 値）。中は下で別に分解するが、代入の形は中からは見えないので、ここで読む。
      if (assignments && character === '(' && end >= 0) assignments.group(index, end + 1);
      nested.push({ script: text.slice(index + 1, end < 0 ? text.length : end), scoped: character === '(' });
      // グループの語には目印を付け、実行されるプログラムの名前とみなさない。
      add(GROUP + text.slice(index, end < 0 ? text.length : end + 1)); index = end < 0 ? text.length : end + 1; continue;
    }
    // リダイレクト: > >> >| 2> &> *> 。2>&1 のような複製は書込み先ではない。
    const redirect = (word === null || character === '>') ? text.slice(index, index + 8).match(/^(?:\d+|[&*])?(?:>>?\|?)(&(?:\d+|-))?/) : null;
    if (redirect && (word === null || character === '>')) {
      flush(); index += redirect[0].length;
      const after = index;
      if (!redirect[1]) { const target = readWord(); if (target.value || target.written) { redirects.push(target.value); writtenRedirects.push(target.written); } }
      // bash の >& 語: 後ろの語が複製・閉じる形でなければ、その語をリダイレクトの書込み先に足す（>& file・>&file・1>& file・>&2x・>& $f）。
      // 今までの語の読み方（& と後ろの語を引数に残す）は変えない。先読みして書込み先に足すだけで、読む位置は戻す。
      // & の位置は、演算子が取り込んだ &数字・&- の頭か、演算子の直後。
      // 先読みの範囲（複製・閉じる形の >& 2・2>&1- も）は覚えておき、この範囲で始まる語をリダイレクトの残りの語とする（上の flush）。
      const ampersand = !bashDialect(shell) ? -1 : redirect[1] ? after - redirect[1].length : text[after] === '&' ? after : -1;
      if (ampersand >= 0) {
        const resume = index;
        index = ampersand + 1;
        const target = readWord();
        spentFrom = ampersand; spentTo = index;
        index = resume;
        if ((target.value || target.written) && !DESCRIPTOR_WORD.test(target.value)) { redirects.push(target.value); writtenRedirects.push(target.written); }
      }
      continue;
    }
    if (character === '<') {
      // 入力のリダイレクト（< file、<<< 文字列）は読み飛ばす。ヒアドキュメントの目印は本文と一緒に扱い済み。
      flush();
      const heredoc = text.slice(index, index + 80).match(HEREDOC_MARKER);
      if (heredoc) { index += heredoc[0].length; continue; }
      index += text.startsWith('<<<', index) ? 3 : 1;
      readWord();
      continue;
    }
    // PowerShell の引用符の外の変数の語。名前がファイルの場所で、代入の形なら代入先に数える（語にはそのまま足す）。
    if (assignments && character === '$') assignments.variable(index);
    add(character); index += 1;
  }
  flush();
  // 違いが無ければ同じ配列を返す（\ の無い区切りでは、後の処理を今までと同じにする）。
  const same = words.every((each, at) => each === writtenWords[at]) && redirects.every((each, at) => each === writtenRedirects[at]);
  return { words, redirects, nested, sources, spent, assigned: assignments ? assignments.names : [], written: same ? { words, redirects } : { words: writtenWords, redirects: writtenRedirects } };
}

// 前置き（sudo・env・xargs・poetry run など）と、環境変数の代入・変数への代入を外し、実行されるプログラムと引数を求める。
// writtenWords（書いたままの値）を渡すと、引数の書いたままの値（writtenArgs）も返す。語の切れ目は words と同じ。
// sources（語の元の文字列。wordsOf）を渡すと、プログラムの語の元の文字列と直前の語（programSource。cd の語の読み方）も返す。
// shell（区切りのシェル）が cmd の時は、語の先頭の @（エコーを止める印。連続も）を外す。
function commandOf(words, writtenWords = words, sources = [], shell = 'bash') {
  const env = {};
  let list = words.slice();
  // 語の末尾だけに付いた閉じかっこ（… z) ）は外す。
  const trimToken = token => {
    if (!token.endsWith(')') || token.includes('(')) return token;
    let end = token.length;
    while (end > 1 && token[end - 1] === ')') end -= 1;
    return token.slice(0, end);
  };
  const trimEdges = () => {
    while (list.length && /^[)}]+$/.test(list.at(-1))) list.pop();
    list = list.map(trimToken);
  };
  trimEdges();
  // 前置きは前からだけ外し、末尾は上で外した数だけ外すので、引数は書いたままの値の同じ位置の語に当たる。
  const kept = list.length;
  const writtenArgs = args => writtenWords === words ? args : writtenWords.slice(0, kept).slice(kept - args.length).map(trimToken);
  // prefixSuspect: プログラムの直前の語が、外した前置きの、値を取るか分からない旗だったか（その時プログラムは旗の値かもしれない）。
  let suspect = false;
  // forced: 前置きの後ろの、プログラム名にならない語（/・/mnt/・C:\ など）を旗の値とみなして捨てたか。後ろの前置き・代入で消さない。
  // last: 直前に外した前置きの表（spec）と、その位置引数を取ったか（positional）。
  let forced = false, last = null;
  // outOfShell: 外部プログラムの前置き（outOfShellPrefix・RUNNERS）を外したか（cdArgumentsOf はその後ろの cd を cd と読まない）。
  let outOfShell = false;
  // 前置きの旗を読み飛ばす。表（RUN_PREFIX・RUN_SUBCOMMAND）にある前置きはその valued で、無い名前（if・call など）は PREFIX_VALUE_FLAGS で値を読み飛ばす。
  const skipFlags = spec => {
    suspect = false;
    while (list.length && list[0].startsWith('-')) {
      const flag = list.shift();
      // wsl の -e / --exec は値を取らず、後ろがそのまま実行されるコマンド。
      if (flag === '--' || spec?.stop?.test(flag)) { suspect = false; return; }
      if (spec ? takesValue(spec.valued, flag, spec.optional) : PREFIX_VALUE_FLAGS.has(flag)) { if (list.length) list.shift(); suspect = false; }
      else suspect = !flag.includes('=') && !knownFlag(spec, flag);
    }
  };
  for (;;) {
    const token = list[0];
    if (token === undefined) break;
    // cmd は語の先頭の @ を外して実行する（@npm run deploy・@@del x・@ echo・echo a & @cd ..・(@echo)・call @x。2026-11-08 手元の cmd で観測）。
    // 外して空なら語を捨てる。^@echo（元の文字列が @ で始まらない形）は実行されないので外さない。bash・PowerShell は変えない。
    if (shell === 'cmd' && token.startsWith('@') && (sources[kept - list.length] ?? '@').startsWith('@')) {
      const rest = token.replace(/^@+/, '');
      if (rest) list[0] = rest; else list.shift();
      continue;
    }
    const assignment = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
    if (assignment) { env[assignment[1]] = assignment[2]; list.shift(); suspect = false; continue; }
    // PowerShellの型の指定（[void] コマンド、[void](コマンド)、[string]$x = コマンド）は外す。
    // [IO.File]::WriteAllText(…) のような静的メソッドの呼出しは外さない（スクリプトとして判定する）。
    const cast = token.match(/^\[[\w.]+(?:\[\])?\](?:\((.*)|(\$.*))?$/s);
    if (cast) { if (cast[1] ?? cast[2]) list[0] = cast[1] ?? cast[2]; else list.shift(); suspect = false; continue; }
    // PowerShellの変数への代入（$x = コマンド、$null = コマンド、$x=コマンド）。代入の右側を実行されるコマンドとみなす。
    if (/^\$[\w:.]+=?$/.test(token) && !/^\$env:/i.test(token) && (token.endsWith('=') || list[1] === '=' || /^[+\-*/]?=$/.test(list[1] ?? ''))) { list.shift(); if (/^[+\-*/]?=$/.test(list[0] ?? '')) list.shift(); suspect = false; continue; }
    const tight = token.match(/^\$(?!env:)[\w:.]+=(.+)$/is);
    if (tight) { list[0] = tight[1]; suspect = false; continue; }
    const name = programName(token);
    if (RUNNERS.has(name) && /^(?:run|exec|x)$/.test(list[1] ?? '')) {
      list.splice(0, 2);
      outOfShell = true;
      skipFlags(RUN_SUBCOMMAND[name]);
      last = { spec: RUN_SUBCOMMAND[name], positional: false };
      continue;
    }
    // 止める側に倒す: 前置きを外した後の語の名前が空（sudo -R / rm の /、/mnt/、C:\）なら、プログラムではなく表に無い旗の値とみなして捨て、
    // 直前の前置きの旗（-- を含む）と、まだ取っていない位置引数をもう一度読み飛ばす。プログラムは旗の値かもしれないので prefixSuspect を立てる。
    if (last && token && !token.startsWith(GROUP) && !name && list.length > 1) {
      list.shift();
      skipFlags(last.spec);
      if (!last.positional && last.spec?.positional && last.spec.positional.test(list[0] ?? '') && list.length > 1) { list.shift(); last.positional = true; }
      forced = true;
      continue;
    }
    if (!PREFIXES.has(name) || (name === '.' && list.length === 1)) break;
    list.shift();
    if (outOfShellPrefix(name)) outOfShell = true;
    const spec = RUN_PREFIX[name];
    skipFlags(spec);
    last = { spec, positional: false };
    if (spec?.positional && spec.positional.test(list[0] ?? '') && list.length > 1) { list.shift(); suspect = false; last.positional = true; }
  }
  // 先頭がグループなら、この区切り自体のプログラムは無い（中のコマンドは別に分解済み）。
  const args = list.slice(1), written = writtenArgs(args);
  if (list[0]?.startsWith(GROUP)) return { program: '', raw: '', args, env, prefixSuspect: false, outOfShell: false, writtenArgs: written };
  // 前置きは前からだけ外すので、プログラムの語は words の kept - list.length 番目。
  const at = kept - list.length;
  const programSource = list.length && sources[at] !== undefined ? { text: shell === 'cmd' ? sources[at].replace(/^@+/, '') : sources[at], before: at > 0 ? words[at - 1] : undefined } : undefined;
  return { program: programName(list[0]), raw: list[0] ?? '', args, env, prefixSuspect: (suspect || forced) && list.length > 0, outOfShell, writtenArgs: written, programSource };
}

// 入れ子で実行するコマンドの語を、引用符つきの1つのスクリプトに戻す。
export const requote = token => /[\s"'`$;&|<>(){}]/.test(token) ? `"${token.replace(/["\\$`]/g, '\\$&')}"` : token;
const SSH_VALUED = /^-[pilLoFJRDbcEemOQSWwB]$/;
const DOCKER_GLOBAL_VALUED = /^(?:-H|--host|--context|-c|--config|-l|--log-level|-f|--file|-p|--project-name|--project-directory|--env-file|--profile)$/;
const DOCKER_VALUED = /^(?:-e|--env|--env-file|-u|--user|-w|--workdir|--detach-keys|-v|--volume|-p|--publish|--name|--network|--net|--entrypoint|-l|--label|--mount|--platform|-h|--hostname|--index|--pull|--restart|-m|--memory|--cpus|--gpus|--add-host|--device|--cap-add|--cap-drop|--security-opt|--tmpfs|--shm-size|--log-driver|--log-opt|--ulimit|--dns|--expose|--ip|--link|--volumes-from)$/;
const PARALLEL_VALUED = /^(?:-j|--jobs|-S|--sshlogin|--joblog|-a|--arg-file|--colsep|-d|--delimiter|-I|--replace|--tmpdir|--results)$/;
// 遠隔・コンテナの中などで実行するコマンド（ssh、docker exec・run、docker compose exec・run、kubectl exec --、git submodule foreach、parallel、su -c）。
function remoteScripts(program, args) {
  let index = 0;
  const skip = valued => { while (index < args.length && args[index].startsWith('-')) index += valued.test(args[index]) && !args[index].includes('=') ? 2 : 1; };
  const script = rest => rest.length ? [{ script: rest.map(requote).join(' '), shell: 'bash', scoped: true }] : [];
  if (program === 'ssh') { skip(SSH_VALUED); return args.length > index + 1 ? [{ script: args.slice(index + 1).join(' '), shell: 'bash', scoped: true }] : []; }
  if (/^(?:docker|podman|nerdctl|docker-compose)$/.test(program)) {
    skip(DOCKER_GLOBAL_VALUED);
    if (program !== 'docker-compose' && args[index] === 'compose') { index += 1; skip(DOCKER_GLOBAL_VALUED); }
    if (!/^(?:exec|run)$/.test(args[index] ?? '')) return [];
    index += 1; skip(DOCKER_VALUED);
    return script(args.slice(index + 1));
  }
  // kubectl -n prod exec …、kubectl --context x exec -it pod -- … のように、exec の前に引数があってもよい。
  if (program === 'kubectl' || program === 'oc') { const at = args.indexOf('exec'), separator = args.indexOf('--'); return at >= 0 && separator > at ? script(args.slice(separator + 1)) : []; }
  // watch [-n 秒] コマンド…、script -c / -qc "コマンド"
  if (program === 'watch') { skip(/^(?:-n|--interval|-d|--differences)$/); const rest = args.slice(index); return rest.length === 1 && /\s/.test(rest[0]) ? [{ script: rest[0], shell: 'bash', scoped: true }] : script(rest); }
  if (program === 'script') { const at = args.findIndex(token => /^-[a-z]*c$/.test(token) || token === '--command'); return at >= 0 && args[at + 1] !== undefined ? [{ script: args[at + 1], shell: 'bash', scoped: true }] : []; }
  if (program === 'git') {
    // Gitが別のコマンドを実行する形: submodule foreach、rebase -x / --exec、bisect run、filter-branch の各フィルター。
    const scripts = [], add = text => { if (text) scripts.push({ script: text, shell: 'bash', scoped: true }); };
    const at = args.indexOf('foreach');
    if (at > 0 && args[at - 1] === 'submodule') add(args.slice(at + 1).filter(token => !/^--(?:recursive|quiet)$/.test(token)).join(' '));
    for (let cursor = 0; cursor < args.length; cursor += 1) {
      const token = args[cursor];
      if (args.includes('rebase') && /^(?:-x|--exec)$/.test(token)) add(args[cursor + 1]);
      else if (args.includes('rebase') && token.startsWith('--exec=')) add(token.slice(7));
      else if (/^--(?:tree|index|msg|commit|env|parent|tag-name)-filter$/.test(token)) add(args[cursor + 1]);
    }
    const bisect = args.indexOf('bisect');
    if (bisect >= 0 && args[bisect + 1] === 'run') add(args.slice(bisect + 2).map(requote).join(' '));
    return scripts;
  }
  if (program === 'parallel') {
    skip(PARALLEL_VALUED);
    const end = args.findIndex(token => /^:::+$/.test(token)), rest = args.slice(index, end < 0 ? args.length : end);
    // parallel 'rm -rf {}' ::: a b のように1つの文字列で書いたコマンドは、そのままスクリプトとして読む。
    return rest.length === 1 && /\s/.test(rest[0]) ? [{ script: rest[0], shell: 'bash', scoped: true }] : script(rest);
  }
  if (program === 'su' || program === 'runuser') { const at = args.findIndex(token => token === '-c' || token === '--command'); return at >= 0 && args[at + 1] !== undefined ? [{ script: args[at + 1], shell: 'bash', scoped: true }] : []; }
  return [];
}

// 入れ子のシェルに渡すスクリプト（bash -c "…"、pwsh -Command …、cmd /c …、find -exec … ;、遠隔・コンテナの中のコマンド）。
function nestedScripts(program, args, shell) {
  const remote = remoteScripts(program, args);
  if (remote.length) return remote;
  if (SHELLS.has(program)) {
    const index = args.findIndex(token => /^-[a-z]*c[a-z]*$/.test(token));
    // bash -c -- "…" の -- は旗の終わりで、次の語がスクリプト。
    const at = args[index + 1] === '--' ? index + 2 : index + 1;
    return index >= 0 && args[at] !== undefined ? [{ script: args[at], shell: 'bash', scoped: true }] : [];
  }
  if (POWERSHELLS.has(program)) {
    const index = args.findIndex(token => /^-(?:c|co|com|comm|comma|comman|command)$/i.test(token));
    return index >= 0 ? [{ script: args.slice(index + 1).join(' '), shell: 'powershell', scoped: true }] : [];
  }
  if (program === 'cmd') {
    const index = args.findIndex(token => /^\/[ck]$/i.test(token));
    return index >= 0 ? [{ script: args.slice(index + 1).join(' '), shell: 'cmd', scoped: true }] : [];
  }
  // cross-env-shell A=1 "コマンド" は、代入の後ろの語をつないでシェルで実行する。
  if (program === 'cross-env-shell') {
    const rest = args.filter(token => !/^[A-Za-z_]\w*=/.test(token));
    return rest.length ? [{ script: rest.join(' '), shell: 'bash', scoped: true }] : [];
  }
  if (program === 'find') {
    // -exec の中の {} は、-name の値（例: __pycache__）に置き換えて判定する。
    const name = args[args.findIndex(token => /^-i?name$/.test(token)) + 1];
    const scripts = [];
    for (let index = 0; index < args.length; index += 1) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[index])) continue;
      let end = index + 1;
      while (end < args.length && !['\\;', ';', '+'].includes(args[end])) end += 1;
      const parts = args.slice(index + 1, end).map(token => token === '{}' && name && !/[*?[]/.test(name) ? name : token);
      scripts.push({ script: parts.map(token => /\s/.test(token) ? `"${token}"` : token).join(' '), shell, scoped: true });
      index = end;
    }
    return scripts;
  }
  return [];
}

function assignmentsOf(command) {
  if (/^\$env:/i.test(command.raw)) {
    const match = [command.raw.replace(/^\$env:/i, ''), ...command.args].join(' ').match(/^([A-Za-z_]\w*)\s*=\s*(.*)$/s);
    return match ? [[match[1], match[2].trim()]] : [];
  }
  if (command.program === 'set-item' || command.program === 'si') {
    const target = command.args.find(token => /^env:/i.test(token)) ?? '';
    const flag = command.args.findIndex(token => /^-value$/i.test(token));
    const value = flag >= 0 ? command.args[flag + 1] ?? '' : command.args.filter(token => !token.startsWith('-') && token !== target)[0] ?? '';
    return target ? [[target.replace(/^env:/i, ''), value]] : [];
  }
  if (command.program === 'setx') return command.args.length >= 2 ? [[command.args[0], command.args[1]]] : [];
  return command.args.filter(token => /^[A-Za-z_]\w*=/.test(token)).map(token => [token.slice(0, token.indexOf('=')), token.slice(token.indexOf('=') + 1)]);
}

// コマンドの文字列を、実行される順のコマンドの一覧にする。各要素:
// program（小文字の名前）、raw（書かれた名前）、args、redirects（書込み先）、env（その時点で有効な代入）、
// text（区切りの元の文字列）、heredoc（本文）、pipedFrom（パイプの前のコマンド）、scope（cd が効く範囲の名前）、shell、
// written（書いたままの値 { args, redirects }）、ends（後ろの区切りの種類）、detached・place（下）。
// program・raw・args・redirects はシェルが渡す値（bash の引用符の外の \h は h）。written は bash の \h の \ を残した値で、\ の無い区切りでは args・redirects と同じ配列。
// PowerShell の cmdlet（pathShell が powershell）の args は、PowerShell の決まりで読むため書いたままの値にする（cmdlet は bash では動かない）。
// detached: その区切りが、呼び出し元のシェルの場所を変えない段か（パイプラインの段・バックグラウンドの段。detachedSegment）。
// place: cd の効く範囲の名前（場所を追う側が使う）。scope と同じ形の木で、detached の区切りとその中の { } は、親の place の下に「.d番号」の
// 範囲を持つ（段の中の cd は段の中に効き、段の外へは「元の場所と行き先の和」として伝える。command-policy の locator、edit-records の readingTargets）。
// scope は変えない（deploymentIntents が scope === '0' で直接書いた配備かを決めるため）。
// assigned が true の要素は、PowerShell の、名前がファイルの場所の変数への代入の代入先（redirects）だけを持つ（program・raw・text は空、args は無い）。
// unspent: bash の >& の後ろの、リダイレクトの残りの語（wordsOf の spent）を語に残さない読み方で分解する（既定は残す。今までの読み方）。
// 入れ子の分解にも同じ読み方を渡す。残りの語があった時は ids.spent を真にする（下の parseReadings が、もう 1 つの読み方で分解し直すかを決める）。
export function parseCommands(input, { shell = 'bash', depth = 0, env: inherited = {}, scope = '0', place = scope, ids = { next: 0 }, unspent = false } = {}) {
  const commands = [], env = { ...inherited };
  if (depth > 6) return commands;
  let previous = null, counter = 0;
  for (const segment of splitSegments(String(input ?? ''), shell)) {
    const { words, redirects, nested, written, sources, assigned, spent } = wordsOf(segment.text, shell, unspent);
    if (spent) ids.spent = true;
    const detached = detachedSegment(segment, words, shell);
    const here = detached ? `${place}.d${++ids.next}` : place;
    // scoped の子は scope と place の両方に新しい範囲を作る。place の番号は入れ子の呼び出しをまたいで重ならないよう ids で数える。
    const child = scoped => scoped ? { scope: `${scope}.${++counter}`, place: `${here}.${++ids.next}`, ids, unspent } : { scope, place: here, ids, unspent };
    const { writtenArgs, ...command } = commandOf(words, written.words, sources, shell);
    if (command.programSource) command.programSource.called = segment.called;
    if (pathShell(command.program, shell) === 'powershell') command.args = writtenArgs;
    command.written = { args: writtenArgs, redirects: written.redirects };
    // ジョブ・並列・遠隔で実行する PowerShell の { } は、外の場所を動かさない範囲（place だけ新しく、scope は同じ。outsideBlock）。
    // 同じコマンドの { }（Start-Job の -InitializationScript と ScriptBlock など）は同じ runspace で走るので 1 つの place を共有し、
    // -InitializationScript に当たる { } を先に読む。同じ -Session の変数の { } は、コマンドをまたいで 1 つの place を共有する（場所がセッションに残る）。
    const outside = shell === 'powershell' ? outsideBlock(command) : null;
    let outsidePlace = null, prefix = outside?.prefix ?? '';
    if (outside) {
      ids.sessions ??= new Map();
      if (outside.session && ids.sessions.has(outside.session)) outsidePlace = ids.sessions.get(outside.session);
      else { outsidePlace = `${here}.${++ids.next}`; if (outside.session) ids.sessions.set(outside.session, outsidePlace); }
    }
    for (const block of outside ? outsideOrder(nested, command.args, outside.first) : nested) {
      if (outside && !block.scoped) { commands.push(...parseCommands(prefix + block.script, { shell, depth: depth + 1, env, scope, place: outsidePlace, ids, unspent })); prefix = ''; continue; }
      commands.push(...parseCommands(block.script, { shell, depth: depth + 1, env, ...child(block.scoped) }));
    }
    // PowerShell の、名前がファイルの場所の変数への代入（${C:\x\a.txt} = 値・$C:a += 値。wordsOf の assigned）は、その場所への書き込み。
    // 代入先の名前をリダイレクトの書込み先に持つ、プログラムの無い要素を別に足す（リダイレクト先と同じ入口で、同じ場所を指す別の書き方・今の場所・
    // 守る場所の判定を通す）。この区切りのコマンドの後ろに置く: 右側が先に実行されるので、右側の cd の後の場所で読む
    // （$C:config = Set-Location .git -PassThru は .git\config に書く）。この区切り自体が落ちる時（$env:X = ${…} = 値）も残す。
    const assignedTo = assigned.length
      ? { program: '', raw: '', args: [], env: { ...env }, prefixSuspect: false, outOfShell: false, redirects: assigned, text: '', heredoc: '', pipedFrom: null, ends: segment.ends, detached, scope, place: here, shell, nested: depth > 0, assigned: true }
      : null;
    if (assignedTo) assignedTo.written = { args: assignedTo.args, redirects: assigned };
    // 以降のコマンドに効く代入: export / declare / typeset / set / setx / $env:X = … / Set-Item Env:X
    if (['export', 'declare', 'typeset', 'set', 'setx', 'set-item', 'si'].includes(command.program) || /^\$env:/i.test(command.raw)) {
      for (const [name, value] of assignmentsOf(command)) env[name] = value;
      if (assignedTo) commands.push(assignedTo);
      previous = null; continue;
    }
    const entry = { ...command, env: { ...env, ...command.env }, redirects, text: segment.text, heredoc: segment.heredoc, pipedFrom: segment.piped ? previous : null, ends: segment.ends, detached, scope, place: here, shell, nested: depth > 0 };
    // cmd・PowerShell の cd\ は名前が空になるが、場所を変えるコマンドとして残す（attachedCd）。
    if (command.program || redirects.length || attachedCd(command.raw, shell)) commands.push(entry);
    if (assignedTo) commands.push(assignedTo);
    previous = entry;
    for (const inner of nestedScripts(command.program, command.args, shell)) commands.push(...parseCommands(inner.script, { shell: inner.shell, depth: depth + 1, env: entry.env, ...child(inner.scoped) }));
    // シェルに渡すヒアドキュメント（bash <<EOF … EOF）の本文もコマンドとして読む。
    if (segment.heredoc && (SHELLS.has(command.program) || POWERSHELLS.has(command.program) || command.program === 'cmd')) {
      commands.push(...parseCommands(segment.heredoc, { shell: POWERSHELLS.has(command.program) ? 'powershell' : command.program === 'cmd' ? 'cmd' : 'bash', depth: depth + 1, env: entry.env, ...child(true) }));
    }
  }
  return commands;
}
// コマンドの文字列の読み方の全部（それぞれ parseCommands の結果）。1 つ目は今までの読み方（bash の >& の後ろの語を引数に残す）。
// 残りの語があった入力だけ、bash の本当の読み方（残りの語を引数に残さない。unspent）を 2 つ目に足す:
// cp a tools/x >& /dev/null の行き先は tools/x、>& out.txt cd tools && rm x の cd は cd（Git Bash の bash 5.2 で、一時フォルダーの守らない名前で確かめた。2026-12-18）。
// 書込み先を求める側（edit-records の shellTargets）は、どの読み方でも求めて、どれかが止めるなら止める。>& の無い入力と、>&2・2>&1 だけの入力は 1 つだけ（今までと同じ処理量）。
export function parseReadings(input, { shell = 'bash' } = {}) {
  const ids = { next: 0 };
  const commands = parseCommands(input, { shell, ids });
  return ids.spent ? [commands, parseCommands(input, { shell, unspent: true })] : [commands];
}

// ---- 外の場所を動かさない PowerShell のスクリプトブロック----
// Start-Job・Start-ThreadJob（別名 sajb）、-Parallel 付きの ForEach-Object（別名 %・foreach）、遠隔の旗付きの Invoke-Command（別名 icm）の { } は、
// 別のプロセス・runspace・遠隔で実行され、中の Set-Location は呼び出し元の場所を動かさない（Windows PowerShell 5.1 の
// `Start-Job { Set-Location C:\Windows } | Wait-Job | Out-Null; (Get-Location).Path` は元の場所のまま。2026-11-08 調査役が手元で確認）。
// ローカルの Invoke-Command { }（旗無し・-ScriptBlock だけ）・& { }・. { } は今のシェルで実行して外を動かすので、今までどおり同じ範囲として読む。
// 中の始まりの場所は親の場所を引き継ぐ（PowerShell 7 の Start-Job。5.1 は Documents から始まるが範囲外）。中の書込み・配備は今までどおり判定する。
const JOB_RUNNERS = new Set(['start-job', 'sajb', 'start-threadjob']);
const PARALLEL_RUNNERS = new Set(['foreach-object', '%', 'foreach']);
const REMOTE_RUNNERS = new Set(['invoke-command', 'icm']);
// 共通パラメーター（Set-Location の表から、場所の引数と -UseTransaction を除いたもの）。前方一致の曖昧さを PowerShell と同じにするため各表に足す。
const COMMON_PARAMETERS = PS_LOCATION_TABLE.filter(entry => !['path', 'literalpath', 'stackname', 'passthru', 'usetransaction'].includes(entry.name));
const named = (...names) => names.map(name => typeof name === 'string' ? { name } : name);
// Start-Job・Start-ThreadJob の引数（-WorkingDirectory の前方一致を決めるため。-W は -WarningAction などと曖昧で、-Wo から当たる）。
const START_JOB_TABLE = [...named('authentication', 'credential', 'definitionname', 'definitionpath', 'filepath', 'initializationscript', 'inputobject', 'name', 'psversion', 'runas32', 'type',
  'workingdirectory', 'throttlelimit', 'streaminghost', { name: 'argumentlist', aliases: ['args'] }, { name: 'literalpath', aliases: ['pspath', 'lp'] }, { name: 'scriptblock', aliases: ['command'] }), ...COMMON_PARAMETERS];
// ForEach-Object の引数（-P は -Process・-PipelineVariable などと曖昧で、-Pa から -Parallel に当たる）。
const FOREACH_TABLE = [...named('begin', 'process', 'end', 'remainingscripts', 'membername', 'inputobject', 'parallel', 'throttlelimit', 'timeoutseconds', 'asjob', 'usenewrunspace',
  { name: 'argumentlist', aliases: ['args'] }), ...COMMON_PARAMETERS];
// Invoke-Command の引数。remote: 遠隔・ジョブで実行させる旗（-ComputerName・-Session・-VMName・-ContainerId・-HostName・-AsJob・-ConnectionUri・-VMId・
// -SSHConnection・-InDisconnectedSession）。
const INVOKE_COMMAND_TABLE = [...named('allowredirection', 'applicationname', 'authentication', 'certificatethumbprint', 'configurationname', 'credential', 'enablenetworkaccess',
  'inputobject', 'jobname', 'nonewscope', 'options', 'port', 'remotedebug', 'runasadministrator', 'sessionname', 'sessionoption', 'sshtransport', 'subsystem',
  'throttlelimit', 'username', 'usessl', 'connectingtimeout', { name: 'argumentlist', aliases: ['args'] }, { name: 'filepath', aliases: ['pspath'] },
  { name: 'hidecomputername', aliases: ['hcn'] }, { name: 'keyfilepath', aliases: ['identityfilepath'] },
  { name: 'scriptblock', aliases: ['command'] }, { name: 'computername', aliases: ['cn'], remote: true }, { name: 'session', remote: true },
  { name: 'vmname', remote: true }, { name: 'containerid', remote: true }, { name: 'hostname', remote: true }, { name: 'asjob', remote: true },
  { name: 'connectionuri', aliases: ['uri', 'cu'], remote: true }, { name: 'vmid', aliases: ['vmguid'], remote: true }, { name: 'sshconnection', remote: true },
  { name: 'indisconnectedsession', aliases: ['disconnected'], remote: true }), ...COMMON_PARAMETERS];
// 値を取らない旗（スイッチ）。表のそれ以外の引数は次の語を値に取る（位置引数を数えるため）。
const JOB_SWITCHES = new Set(['runas32', 'verbose', 'debug']);
const INVOKE_COMMAND_SWITCHES = new Set(['allowredirection', 'asjob', 'enablenetworkaccess', 'hidecomputername', 'indisconnectedsession', 'nonewscope', 'remotedebug',
  'runasadministrator', 'sshtransport', 'usessl', 'verbose', 'debug']);
// 旗の語（-名前、-名前:値）が表のどの引数に当たるか。当たらない・曖昧なら null（PowerShell は失敗し、ブロックは実行されない）。
const parameterFlag = (token, table) => { const match = String(token).match(/^-([A-Za-z]\w*)(?::.*)?$/s); return match ? parameterOf(match[1], table) : null; };
// 引数を PowerShell の決まりで束ねる。named: [{ entry, value（値の語の位置。-名前:値 なら旗の語の位置、スイッチなら null）, inline（-名前:値 の値）}]、
// positional: 位置引数の語の位置の並び。表に無い・曖昧な旗があれば positional は null（PowerShell は失敗する。位置からは推さない）。
function bindParameters(args, table, switches) {
  const named = [], positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const match = args[index].match(/^-([A-Za-z]\w*)(?::(.*))?$/s);
    if (!match) { positional.push(index); continue; }
    const entry = parameterOf(match[1], table);
    if (!entry) return { named, positional: null };
    if (match[2] !== undefined) named.push({ entry, value: index, inline: match[2] });
    else if (switches.has(entry.name)) named.push({ entry, value: null });
    else { named.push({ entry, value: index + 1 < args.length ? index + 1 : null }); index += 1; }
  }
  return { named, positional };
}
const BLOCK = GROUP + '{';
// その区切りの { } が外の場所を動かさないなら { prefix, first, session }、そうでなければ null。
// prefix: 先に読む { } の先頭に足すスクリプト。Start-Job・Start-ThreadJob の -WorkingDirectory <値> は Set-Location -LiteralPath <値> を合成して中の始まりの場所にする。
// 値が変数（$ や ` を含む）なら二重引用符のまま渡し、場所の分からないものとして読ませる。
// first: ScriptBlock より先に走る { } の語の位置（-InitializationScript の値。Start-Job・sajb では 2 番目の位置引数も。Start-ThreadJob の
// -InitializationScript は位置を持たない）。session: Invoke-Command の -Session（と最初の位置引数）が変数 $名前 なら、その小文字の名前。
// Invoke-Command の遠隔は、遠隔の旗（-ComputerName・-Session・-ConnectionUri・-VMId・-SSHConnection・-InDisconnectedSession など）か、
// 位置の ComputerName・Session（-ScriptBlock を名前で渡した時の位置引数、または最初の { } より前の { } でない位置引数）で決める。
function outsideBlock(command) {
  const program = command.program, args = (command.args ?? []).map(String);
  if (JOB_RUNNERS.has(program)) {
    let prefix = '';
    for (let index = 0; index < args.length; index += 1) {
      const match = args[index].match(/^-([A-Za-z]\w*)(?::(.*))?$/s);
      if (!match || parameterOf(match[1], START_JOB_TABLE)?.name !== 'workingdirectory') continue;
      const value = match[2] !== undefined ? match[2] : args[index + 1];
      if (value === undefined || value === '' || value.startsWith(GROUP) || (match[2] === undefined && /^-[A-Za-z]/.test(value))) break;
      const quoted = /[$`]/.test(value) ? `"${value.replace(/"/g, '`"')}"` : `'${value.replace(/'/g, "''")}'`;
      prefix = `Set-Location -LiteralPath ${quoted}; `;
      break;
    }
    const { named, positional } = bindParameters(args, START_JOB_TABLE, JOB_SWITCHES);
    const first = new Set(named.filter(each => each.entry.name === 'initializationscript' && each.value !== null && each.inline === undefined).map(each => each.value));
    if (positional && program !== 'start-threadjob') {
      const bound = new Set(named.map(each => each.entry.name));
      const slots = [...(['scriptblock', 'filepath', 'literalpath'].some(name => bound.has(name)) ? [] : ['scriptblock']), ...(bound.has('initializationscript') ? [] : ['initializationscript'])];
      positional.forEach((index, order) => { if (slots[order] === 'initializationscript') first.add(index); });
    }
    return { prefix, first, session: null };
  }
  if (PARALLEL_RUNNERS.has(program) && args.some(token => parameterFlag(token, FOREACH_TABLE)?.name === 'parallel')) return { prefix: '', first: new Set(), session: null };
  if (REMOTE_RUNNERS.has(program)) {
    const { named, positional } = bindParameters(args, INVOKE_COMMAND_TABLE, INVOKE_COMMAND_SWITCHES);
    let remote = args.some(token => parameterFlag(token, INVOKE_COMMAND_TABLE)?.remote), session = null;
    if (positional) {
      const bare = positional.filter(index => !args[index].startsWith(BLOCK)), block = positional.find(index => args[index].startsWith(BLOCK));
      const located = named.some(each => each.entry.name === 'scriptblock') ? bare : bare.filter(index => block === undefined || index < block);
      if (located.length) remote = true;
      const flag = named.find(each => each.entry.name === 'session' && each.value !== null);
      const value = flag ? (flag.inline ?? args[flag.value]) : located.length ? args[located[0]] : '';
      if (/^\$[A-Za-z_][\w:]*$/.test(value)) session = value.toLowerCase();
    }
    return remote ? { prefix: '', first: new Set(), session } : null;
  }
  return null;
}
// 外の場所を動かさない { } を読む順。first の語に当たる { } を先にし、他は書いた順（語と { } は書いた順に 1 つずつ対応する。数が合わなければ書いた順）。
function outsideOrder(nested, args, first) {
  if (!first.size) return nested;
  const blocks = (args ?? []).map((token, index) => String(token).startsWith(BLOCK) ? index : -1).filter(index => index >= 0);
  const loose = nested.filter(block => !block.scoped);
  if (loose.length !== blocks.length) return nested;
  const early = new Set(loose.filter((block, order) => first.has(blocks[order])));
  return [...nested.filter(block => early.has(block)), ...nested.filter(block => !early.has(block))];
}

// 区切りが、呼び出し元のシェルの場所を変えない段か。
// bash（sh などを含む）: パイプラインのすべての段（前が |、後ろが |・|&）とバックグラウンドの段（後ろが &）。lastpipe は既定で off とみなす。coproc の段も。
// cmd: パイプの両側（前が |、後ろが |。両側は別の cmd.exe）。cmd の & は順に実行するので含めない。
// PowerShell: バックグラウンドジョブの段（後ろが &）と、パイプの段（前が |、後ろが |）。パイプの段の Set-Location は後ろの場所を動かす
// （Windows PowerShell 5.1 で `Set-Location C:\Windows | Out-Null; (Get-Location).Path` は C:\Windows）ので、
// 場所を追う側は、どのシェルでも detached の段の移動を「元の場所と行き先の和」として扱う（強めに倒す。edit-records の readingTargets と
// command-policy の locator は、どのシェルの段でも行き先を存在に関係なく和に入れ、候補が MAX_PLACES（32）を超えたら多すぎる印にまとめる。
// 印の後は、edit-records は相対パスの書込みと書込みのスクリプトを、command-policy はスクリプトの実行（npm run など）を止める）。
function detachedSegment(segment, words, shell) {
  if (segment.piped || segment.ends === '|' || segment.ends === '|&') return true;
  if (shell === 'cmd') return false;
  if (segment.ends === '&') return true;
  return bashDialect(shell) && words[0] === 'coproc';
}

// place の範囲から、cd の移動を「和」として伝える外側の範囲（detached の範囲「.d番号」を抜けた先。近い順）。
// scoped の範囲（( … )・入れ子のシェル）の境目で止める（その中の cd は外に効かない）。
export function detachedOuterPlaces(place) {
  const outer = [];
  let current = String(place ?? '');
  while (/\.d\d+$/.test(current)) { current = current.slice(0, current.lastIndexOf('.')); outer.push(current); }
  return outer;
}

// 引数の中の指定（-t dev、-tdev、-t=dev、--target dev、--target=dev）をすべて集める。
export function flagValues(args, short, long) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    const longMatch = long ? token.match(new RegExp(`^--${long}(?:=(.*))?$`, 'i')) : null;
    const shortMatch = short && !token.startsWith('--') ? token.match(new RegExp(`^-${short}=?(.*)$`)) : null;
    if (longMatch) values.push(longMatch[1] !== undefined ? longMatch[1] : args[++index] ?? '');
    else if (shortMatch) values.push(shortMatch[1] !== '' ? shortMatch[1] : args[++index] ?? '');
  }
  return values;
}

// cd の効く範囲の親の名前（'0.2.1' → '0.2'）。
export const parentScope = scope => scope.includes('.') ? scope.slice(0, scope.lastIndexOf('.')) : null;
