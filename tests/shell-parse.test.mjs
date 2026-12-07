// シェルの語のパスの正規化（tools/lib/shell-parse.mjs の shellPath・pathShell）。
// node の path に頼らない文字列の処理なので、どの OS でも同じ結果になる。POSIX の解決は path.posix で真似て確かめる
// （Windows の手元でも、Linux・macOS の PowerShell の穴を検出できる）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { posix } from 'node:path';
import { cdArguments, cdTarget, cygdrivePath, locationValue, parseCommands, pathShell, pipeWriteUnreadable, pipelineWriteTargets, shellPath, shellPaths, stripLongPath } from '../tools/lib/shell-parse.mjs';

test('PowerShell・cmd のパスの語は \\ を / にし、先頭の \\\\?\\ を外す', () => {
  for (const shell of ['powershell', 'cmd']) {
    assert.equal(shellPath('apps\\x', shell), 'apps/x', shell);
    assert.equal(shellPath('.\\harness\\router.json', shell), './harness/router.json', shell);
    assert.equal(shellPath('\\\\?\\C:\\x', shell), 'C:/x', shell);
    assert.equal(shellPath('\\\\?\\C:\\work\\tasks\\APP-01.md', shell), 'C:/work/tasks/APP-01.md', shell);
    assert.equal(shellPath('"\\\\?\\C:\\x"', shell), '"C:/x"', `${shell}: 引数に引用符が残っていても \\\\?\\ を外す`);
    assert.equal(shellPath('..\\apps\\x\\', shell), '../apps/x/', shell);
    assert.equal(shellPath('\\\\server\\share\\x', shell), '//server/share/x', `${shell}: UNC は先頭の \\\\ も / にする（Windows の node は同じ場所として読む）`);
    // \ の無い語は変えない。
    for (const value of ['apps/x', 'C:/x', '/home/a/x', '$env:USERPROFILE/x', '~/x', '', '-Path']) assert.equal(shellPath(value, shell), value, `${shell}: ${value}`);
  }
});

test('bash と未知のシェルのパスの語は変えない', () => {
  for (const shell of ['bash', undefined, null, 'zsh', 'fish', 'PowerShell']) {
    for (const value of ['apps\\x', '.\\harness\\router.json', '\\\\?\\C:\\x', 'a\\ b', 'apps/x']) assert.equal(shellPath(value, shell), value, `${shell}: ${value}`);
  }
  assert.equal(shellPath(undefined, 'powershell'), '');
  assert.equal(shellPath(null, 'bash'), '');
});

test('PowerShell の cmdlet の引数は、どのシェルとして読んでも PowerShell の決まりで読む', () => {
  for (const program of ['remove-item', 'set-content', 'out-file', 'copy-item', 'move-item', 'new-item', 'set-location', 'push-location', 'Remove-Item', 'add-content', 'clear-content', 'tee-object', 'rename-item', 'expand-archive', 'invoke-webrequest']) {
    for (const shell of ['bash', 'cmd', 'powershell', undefined]) assert.equal(pathShell(program, shell), 'powershell', `${program}（${shell}）`);
  }
  // cmdlet でないもの（POSIX の名前の - を含むものも）は、読んだシェルのまま。
  for (const program of ['cd', 'rm', 'cp', 'npm', 'pnpm', 'docker-compose', 'apt-get', 'ssh-keygen', 'git-lfs', 'add-apt-repository', 'set', '']) {
    for (const shell of ['bash', 'cmd', 'powershell']) assert.equal(pathShell(program, shell), shell, `${program}（${shell}）`);
  }
});

test('POSIX の node の解決（path.posix）でも、正規化した語は区切りどおりの場所になる', () => {
  const root = '/work/project';
  // 正規化しないと、POSIX では \ を含む 1 つの名前になる（これが穴の形）。
  assert.equal(posix.resolve(root, 'apps\\x'), '/work/project/apps\\x');
  assert.equal(posix.basename('.\\harness\\router.json'), '.\\harness\\router.json');
  // PowerShell・cmd の語は正規化すると、Windows と同じ場所・名前になる。
  for (const shell of ['powershell', 'cmd']) {
    assert.equal(posix.resolve(root, shellPath('apps\\x', shell)), '/work/project/apps/x', shell);
    assert.equal(posix.resolve(root, shellPath('.\\harness\\router.json', shell)), '/work/project/harness/router.json', shell);
    assert.equal(posix.basename(shellPath('.\\harness\\router.json', shell)), 'router.json', shell);
    assert.equal(posix.basename(shellPath('work\\tasks\\APP-01.md', shell)), 'APP-01.md', shell);
    assert.equal(posix.join(shellPath('tools\\lib', shell), 'a.mjs'), 'tools/lib/a.mjs', shell);
  }
  // bash として書いた Remove-Item（cmdlet）も、PowerShell の決まりで読む。
  assert.equal(posix.resolve(root, shellPath('.\\harness\\router.json', pathShell('remove-item', 'bash'))), '/work/project/harness/router.json');
  // bash の cd などは変えない（POSIX の bash では \ はファイル名の一部）。
  assert.equal(posix.resolve(root, shellPath('apps\\x', pathShell('cd', 'bash'))), '/work/project/apps\\x');
});

test('解析の結果は区切りごとのシェルを持ち、語そのものは変えない（正規化は path に渡す所だけで行う）', () => {
  const [cd, npm] = parseCommands('cd apps\\x; npm --prefix apps\\y run deploy', { shell: 'powershell' });
  assert.equal(cd.shell, 'powershell');
  assert.deepEqual(cd.args, ['apps\\x']);
  assert.deepEqual(npm.args, ['--prefix', 'apps\\y', 'run', 'deploy']);
  const nested = parseCommands('pwsh -Command "Remove-Item -LiteralPath .\\harness\\router.json"', { shell: 'bash' });
  const inner = nested.find(command => command.program === 'remove-item');
  assert.equal(inner.shell, 'powershell', 'bash の中の pwsh -Command は PowerShell として読む');
  assert.equal(shellPath(inner.args.at(-1), inner.shell), './harness/router.json');
});

// 長いパスの接頭辞と、シェルごとのエスケープ。
test('長いパスの接頭辞（\\\\?\\・\\\\.\\・//?/・//./、UNC）を外し、それ以外は変えない', () => {
  for (const prefix of ['\\\\?\\', '\\\\.\\', '//?/', '//./', '\\\\?/', '//.\\']) {
    assert.equal(stripLongPath(`${prefix}C:\\x\\y`), 'C:\\x\\y', prefix);
    assert.equal(stripLongPath(`${prefix}c:/x`), 'c:/x', prefix);
    assert.equal(stripLongPath(`"${prefix}C:\\x"`), '"C:\\x"', `${prefix}: 引用符が残っていても外す`);
    assert.equal(stripLongPath(`${prefix}UNC\\server\\share\\x`), '//server\\share\\x', `${prefix}: UNC は //server/share/… にする`);
    assert.equal(stripLongPath(`${prefix}unc/server/share/x`), '//server/share/x', prefix);
    assert.equal(stripLongPath(`${prefix}/tmp/x`), '/tmp/x', `${prefix}: POSIX の絶対パスが続く形も外す`);
  }
  // 区切りが 1 つの形（bash の語で \\ が \ に縮んだ形）は、後ろがドライブの時だけ外す。
  for (const prefix of ['\\?\\', '\\.\\', '/?/', '/./', '\\?/']) {
    assert.equal(stripLongPath(`${prefix}C:\\x`), 'C:\\x', prefix);
    assert.equal(stripLongPath(`"${prefix}c:/x"`), '"c:/x"', prefix);
    for (const rest of ['UNC\\server\\share\\x', '/tmp/x', 'apps\\x']) assert.equal(stripLongPath(prefix + rest), prefix + rest, `${prefix}${rest}`);
  }
  // ドライブ・UNC・絶対パスが続かない形（デバイスの名前空間など）と、接頭辞の無い形は変えない。
  for (const value of ['\\\\.\\pipe\\x', '\\\\?\\Volume{1}\\x', '\\\\.\\GLOBALROOT\\Device\\x', '\\\\server\\share\\x', '//server/share/x', 'C:\\x', 'apps\\x', '?\\C:\\x', '\\x\\C:\\x', '']) {
    assert.equal(stripLongPath(value), value, value);
  }
  assert.equal(stripLongPath(undefined), '');
  // PowerShell・cmd のパスの語は、どの接頭辞でも外してから \ を / にする。
  for (const shell of ['powershell', 'cmd']) {
    for (const value of ['\\\\?\\C:\\x\\y', '\\\\.\\C:\\x\\y', '//?/C:/x/y', '//./C:/x/y', '"\\\\.\\C:\\x\\y"']) assert.equal(shellPath(value, shell).replaceAll('"', ''), 'C:/x/y', `${shell}: ${value}`);
    assert.equal(shellPath('\\\\?\\UNC\\server\\share\\x', shell), '//server/share/x', shell);
  }
  // bash の語は今までどおり変えない。
  assert.equal(shellPath('\\\\.\\C:\\x', 'bash'), '\\\\.\\C:\\x');
});

test('Set-Location の場所の引数を -名前:値 で書いた値を読む（略した形・別名を含む）', () => {
  for (const flag of ['-Path', '-pat', '-LiteralPath', '-LiteralP', '-l', '-li', '-PSPath', '-ps', '-LP', '-lp']) assert.equal(locationValue([`${flag}:apps\\x`]), 'apps\\x', flag);
  assert.equal(locationValue(['-StackName:s', '-LiteralPath:"a b"']), '"a b"');
  // 区別できない略し方・ほかの引数・値の無い形・コロンの後に空白がある形（次の語が値）は読まない。
  for (const args of [['-P:apps'], ['-Pa:apps'], ['-PassThru:$true'], ['-StackName:s'], ['-LiteralPath:'], ['-LiteralPath', 'apps'], ['apps'], ['--path:apps'], []]) assert.equal(locationValue(args), undefined, args.join(' '));
});

const commandWords = (text, shell) => parseCommands(text, { shell }).map(command => [command.program, ...command.args]);
test('bash の引用符の外の \\ は次の 1 文字を区切り・引用符として読まず、cmdlet の書いたままの値では空白・引用符・記号の前の \\ だけを外す', () => {
  assert.deepEqual(commandWords('echo \\"; rm harness/router.json; echo \\"', 'bash'), [['echo', '"'], ['rm', 'harness/router.json'], ['echo', '"']]);
  assert.deepEqual(commandWords("echo \\'; rm harness/router.json; echo \\'", 'bash'), [['echo', "'"], ['rm', 'harness/router.json'], ['echo', "'"]]);
  assert.deepEqual(commandWords('rm a\\ b c\\;d e\\&\\|f g\\\\h \\$HOME', 'bash'), [['rm', 'a b', 'c;d', 'e&|f', 'g\\h', '$HOME']]);
  // \ の後ろが普通の文字なら \ を残す（Remove-Item .\x を PowerShell の決まりで読む）。
  assert.deepEqual(commandWords('Remove-Item .\\harness\\router.json', 'bash'), [['remove-item', '.\\harness\\router.json']]);
  // 二重引用符の中は今までどおり（"・\・$・` の前だけ \ を外す）。
  assert.deepEqual(commandWords('echo "a\\"b" "c\\d"; rm x', 'bash'), [['echo', 'a"b', 'c\\d'], ['rm', 'x']]);
  // \$( と \` の後ろのコマンド置換は、判定を弱めないため中身を読み続ける。
  assert.ok(parseCommands('echo \\$(rm harness/router.json)', { shell: 'bash' }).some(command => command.program === 'rm'));
  assert.ok(parseCommands('echo \\`rm harness/router.json\\`', { shell: 'bash' }).some(command => command.program === 'rm'));
  // 行末の \ は今までどおり行の継続。
  assert.deepEqual(commandWords('rm a \\\n  b', 'bash'), [['rm', 'a', 'b']]);
});

// bash の引用符の外の \+普通の文字は、bash どおりその文字にする（\h は h）。書いたままの値（\h）を written に添える。
test('bash の引用符の外の \\+普通の文字はその文字になり、書いたままの値を written に添える', () => {
  const one = (text, shell = 'bash') => parseCommands(text, { shell })[0];
  // プログラムの名前・引数・リダイレクト先は bash の値。
  assert.deepEqual(commandWords('r\\m \\harness/router.json h\\arness/x', 'bash'), [['rm', 'harness/router.json', 'harness/x']]);
  assert.deepEqual(commandWords('g\\it push --f\\orce -\\f \\+main', 'bash'), [['git', 'push', '--force', '-f', '+main']]);
  const redirect = one('echo x > h\\arness/router.json');
  assert.deepEqual(redirect.redirects, ['harness/router.json']);
  assert.equal(one('g\\it status').raw, 'git');
  // 書いたままの値は \ を残す（空白・引用符・記号の前の \ は今までどおり外す）。
  assert.deepEqual(one('rm h\\arness/x a\\ b').written, { args: ['h\\arness/x', 'a b'], redirects: [] });
  assert.deepEqual(redirect.written.redirects, ['h\\arness/router.json']);
  assert.deepEqual(one('sudo -u root rm h\\arness/x z)').written.args, ['h\\arness/x', 'z']);
  // \ の無い区切りでは、書いたままの値は同じ配列。
  const plain = one('rm harness/router.json > out.txt');
  assert.equal(plain.written.args, plain.args);
  assert.equal(plain.written.redirects, plain.redirects);
  // cmdlet（bash では動かない）の args は書いたままの値。
  assert.deepEqual(one('Remove-Item .\\harness\\router.json').args, ['.\\harness\\router.json']);
  assert.deepEqual(one('R\\emove-Item .\\harness\\router.json').args, ['.\\harness\\router.json']);
  // 二重引用符の中・一重引用符の中・行末の \（継続）は今までどおり。
  assert.deepEqual(commandWords('echo "c\\d" \'e\\f\'', 'bash'), [['echo', 'c\\d', 'e\\f']]);
  assert.deepEqual(one('echo "c\\d"').written.args, ['c\\d']);
  assert.deepEqual(commandWords('rm a \\\n  b', 'bash'), [['rm', 'a', 'b']]);
  // 入れ子の bash -c・コマンド置換の中も bash の値。
  assert.ok(parseCommands("bash -c 'rm h\\arness/router.json'", { shell: 'bash' }).some(command => command.program === 'rm' && command.args[0] === 'harness/router.json'));
  assert.ok(parseCommands('echo $(rm h\\arness/router.json)', { shell: 'bash' }).some(command => command.program === 'rm' && command.args[0] === 'harness/router.json'));
  // PowerShell と cmd の方言は今までどおり（\ は普通の文字）。
  assert.deepEqual(commandWords('Remove-Item h\\arness\\router.json', 'powershell'), [['remove-item', 'h\\arness\\router.json']]);
  assert.deepEqual(commandWords('del h\\arness\\router.json', 'cmd'), [['del', 'h\\arness\\router.json']]);
  for (const [text, shell] of [['del h\\arness', 'cmd'], ['Remove-Item h\\arness', 'powershell']]) { const command = one(text, shell); assert.equal(command.written.args, command.args, `${shell}: ${text}`); }
});

test('PowerShell の二重引用符の中の \\ は普通の文字で、` が次の 1 文字を普通の文字にする（引用符の外も）', () => {
  assert.deepEqual(commandWords('echo "C:\\dir\\"; Remove-Item harness\\router.json; echo "x"', 'powershell'), [['echo', 'C:\\dir\\'], ['remove-item', 'harness\\router.json'], ['echo', 'x']]);
  assert.deepEqual(commandWords('echo "a`" ; "; Remove-Item harness\\router.json', 'powershell'), [['echo', 'a" ; '], ['remove-item', 'harness\\router.json']]);
  assert.deepEqual(commandWords('echo `"; Remove-Item harness\\router.json; echo `"', 'powershell'), [['echo', '"'], ['remove-item', 'harness\\router.json'], ['echo', '"']]);
  assert.deepEqual(commandWords('Remove-Item "\\\\?\\C:\\p\\harness\\router.json" a` b', 'powershell'), [['remove-item', '\\\\?\\C:\\p\\harness\\router.json', 'a b']]);
  // 一重引用符の中にエスケープは無い。
  assert.deepEqual(commandWords("echo 'a`'; Remove-Item x", 'powershell'), [['echo', 'a`'], ['remove-item', 'x']]);
  // "`$(…)" の中身は読み続ける。行末の ` は今までどおり行の継続。
  assert.ok(parseCommands('echo "`$(Remove-Item x)"', { shell: 'powershell' }).some(command => command.program === 'remove-item'));
  assert.deepEqual(commandWords('Remove-Item a `\n  b', 'powershell'), [['remove-item', 'a', 'b']]);
});

test('cmd の二重引用符の中にエスケープは無く、引用符の外の ^ が次の 1 文字を普通の文字にする', () => {
  assert.deepEqual(commandWords('echo "a\\" & del harness\\router.json', 'cmd'), [['echo', 'a\\'], ['del', 'harness\\router.json']]);
  assert.deepEqual(commandWords('echo ^" & del harness\\router.json & echo ^"', 'cmd'), [['echo', '"'], ['del', 'harness\\router.json'], ['echo', '"']]);
  assert.deepEqual(commandWords('echo "a^" & del x', 'cmd'), [['echo', 'a^'], ['del', 'x']]);
  assert.deepEqual(commandWords('echo a^&b', 'cmd'), [['echo', 'a&b']]);
  assert.deepEqual(commandWords('del a ^\n  b', 'cmd'), [['del', 'a', 'b']]);
});

// bash の $'…'（ANSI-C の引用。中の \' では閉じない）と、PowerShell の Unicode の引用符（‘ ’ ‚ ‛ は '、“ ” „ は " と同じ類）。
const HIDDEN = ['cp x harness/router.json', 'databricks bundle deploy -t prod', 'git push --force'];
const programs = (text, shell) => parseCommands(text, { shell }).map(command => command.program);
test("bash の $'\\'' は ' 1 文字で、その後ろの区切りとコマンドを読む（コマンド置換の中も）", () => {
  for (const hidden of HIDDEN) {
    const program = hidden.split(' ')[0];
    assert.deepEqual(programs(`echo $'\\''; ${hidden}; echo $'\\''`, 'bash'), ['echo', program, 'echo'], hidden);
  }
  assert.deepEqual(commandWords("echo $'\\''; cp x harness/router.json; echo $'\\''", 'bash'), [['echo', "'"], ['cp', 'x', 'harness/router.json'], ['echo', "'"]]);
  // $( の閉じを、$'…' の中の ) で早く閉じない。
  assert.ok(parseCommands("echo $(echo $'\\')'; cp x harness/router.json)", { shell: 'bash' }).some(command => command.program === 'cp'));
  assert.deepEqual(commandWords("echo $(echo $'\\')'; cp x harness/router.json)", 'bash').filter(words => words[0] === 'cp'), [['cp', 'x', 'harness/router.json']]);
  // $$ の後ろの ' は普通の一重引用（\' で閉じる）。
  assert.deepEqual(programs("echo $$'a\\'; cp x harness/router.json; #'", 'bash'), ['echo', 'cp']);
});

test('PowerShell の Unicode の引用符は類の中で互いに閉じ合い、後ろの区切りとコマンドを読む', () => {
  const hiddenPowerShell = ['Set-Content harness\\router.json x', 'databricks bundle deploy -t prod', 'git push --force'];
  const forms = [["'", '\u2018'], ["'", '\u2019'], ["'", '\u201A'], ["'", '\u201B'], ['\u2018', "'"], ['"', '\u201C'], ['"', '\u201D'], ['"', '\u201E'], ['\u201C', '"']];
  for (const hidden of hiddenPowerShell) {
    const program = hidden.split(' ')[0].toLowerCase();
    for (const [open, close] of forms) assert.deepEqual(programs(`echo ${open}${close}; ${hidden}; #'`, 'powershell'), ['echo', program], `${open}${close} ${hidden}`);
  }
  // 語の値からは引用符を外す（種類の混在でも閉じる）。
  assert.deepEqual(commandWords('Set-Content \u2018harness\\router.json\u2019 x', 'powershell'), [['set-content', 'harness\\router.json', 'x']]);
  assert.deepEqual(commandWords("Set-Content -Path \u2018harness\\router.json' -Value x", 'powershell'), [['set-content', '-Path', 'harness\\router.json', '-Value', 'x']]);
  assert.deepEqual(commandWords('echo \u201Ca`\u201D; b\u201D; Remove-Item x', 'powershell'), [['echo', 'a\u201D; b'], ['remove-item', 'x']]);
  // here-string も類で読む（@‘ … ’@）。
  assert.deepEqual(programs('@\u2018\nx; Remove-Item y\n\u2019@ | Out-Null; Remove-Item z', 'powershell'), programs("@'\nx; Remove-Item y\n'@ | Out-Null; Remove-Item z", 'powershell'));
  assert.deepEqual(programs('@“\nx; Remove-Item y\n"@ | Out-Null; Remove-Item z', 'powershell').slice(-2), ['out-null', 'remove-item']);
  // 二重化（閉じてすぐ開き直す）は今までと同じく 1 つの引用。
  assert.deepEqual(programs("echo 'a\u2018\u2018; Remove-Item x'", 'powershell'), ['echo']);
  assert.deepEqual(programs('echo "a\u201C\u201C; Remove-Item x"', 'powershell'), ['echo']);
  assert.deepEqual(programs("echo 'a''; Remove-Item x'", 'powershell'), ['echo']);
});

test("bash の $'…' は ANSI-C の決まりで解き、$\"…\" は $ を外して語の値にする", () => {
  assert.deepEqual(commandWords("cp x $'harness/router.json'", 'bash'), [['cp', 'x', 'harness/router.json']]);
  assert.deepEqual(commandWords('cp x $"harness/router.json"', 'bash'), [['cp', 'x', 'harness/router.json']]);
  assert.deepEqual(commandWords("cp x $'\\x68arness/router.json'", 'bash'), [['cp', 'x', 'harness/router.json']]);
  assert.deepEqual(commandWords("git push $'--force'", 'bash'), [['git', 'push', '--force']]);
  assert.deepEqual(commandWords("echo $'a\\'b' $'\\x41\\101\\u0041' $\"x\" \\$'a'", 'bash'), [['echo', "a'b", 'AAA', 'x', '$a']]);
  assert.deepEqual(commandWords("echo $'\\\\ \\\" \\? \\a\\b\\e\\E\\f\\n\\r\\t\\v' $'\\U0001F600' $'\\cA' $'\\q\\x' $'\\0101'", 'bash'),
    [['echo', '\\ " ? \x07\b\x1b\x1b\f\n\r\t\v', '\u{1F600}', '\x01', '\\q\\x', '\x081']]);
  // 語の途中・隣り合う部分もつなぐ。リダイレクト先も同じに読む。
  assert.deepEqual(commandWords("echo a$'\\x62'c\"d\"", 'bash'), [['echo', 'abcd']]);
  assert.deepEqual(parseCommands("echo x > $'harness/router.json'", { shell: 'bash' })[0].redirects, ['harness/router.json']);
  // 二重引用符の中の $' は ANSI-C ではない。閉じていない $' は末尾まで引用。
  assert.deepEqual(commandWords("echo \"$'\"; rm x", 'bash'), [['echo', "$'"], ['rm', 'x']]);
  assert.deepEqual(programs("echo $'a; rm x", 'bash'), ['echo']);
});

test("bash の $'\\cX' は \\c? を 0x7f、\\c の後ろの \\\\ を 2 つとも使って 0x1c と読む", () => {
  // Git Bash 5.2.37 の printf '%s' … | od -c で確かめた値: $'a\c?b' → a 177 b、$'a\c\b' → a 034 b、$'a\c\\b' → a 034 b、
  // $'a\c\\\\b' → a 034 \ b、$'a\c\\nb' → a 034 n b、$'a\cAb' → a 001 b。
  assert.deepEqual(commandWords("echo $'a\\c?b' $'a\\c\\b' $'a\\c\\\\b' $'a\\c\\\\\\\\b' $'a\\c\\\\nb' $'a\\cAb'", 'bash'),
    [['echo', 'a\x7fb', 'a\x1cb', 'a\x1cb', 'a\x1c\\b', 'a\x1cnb', 'a\x01b']]);
});

test("bash の $'…' の値は最初の NUL（値 0 になるエスケープ）で切れ、後ろに続く部分は同じ語につながる", () => {
  // bash の printf '[%s]\n' で確かめた値: $'--force\0' → --force、$'a\x00b' → a、$'a\c@b' → a、$'a\0b'c → ac、$'a\0b\'c'd → ad。
  assert.deepEqual(commandWords("git push origin $'--force\\0'", 'bash'), [['git', 'push', 'origin', '--force']]);
  assert.deepEqual(commandWords("echo $'a\\x00b' $'a\\c@b' $'a\\0b'c $'a\\0b\\'c'd", 'bash'), [['echo', 'a', 'a', 'ac', 'ad']]);
  // 値 0 になるエスケープの各形（\00・\000・\x0・\u0000・\U00000000・\400 は 8 ビットに切って 0）。
  assert.deepEqual(commandWords("echo $'a\\00b' $'a\\000b' $'a\\x0z' $'a\\u0000b' $'a\\U00000000b' $'a\\400b' $'\\0'", 'bash'), [['echo', 'a', 'a', 'a', 'a', 'a', 'a', '']]);
  // NUL の後ろの区切りは今までどおり読む（$'…' の閉じは NUL の後ろも \' で閉じない）。
  assert.deepEqual(programs("echo $'a\\0\\''; rm x", 'bash'), ['echo', 'rm']);
});

test("エスケープした \\$' は ANSI-C にせず、bash・cmd の Unicode の引用符は普通の文字", () => {
  // \$ の後ろの '\' は普通の一重引用で閉じるので、cp は実行される。
  assert.deepEqual(commandWords("echo \\$'\\'; cp x harness/router.json; #'", 'bash'), [['echo', '$\\'], ['cp', 'x', 'harness/router.json']]);
  // bash と cmd では Unicode の引用符は普通の文字のまま（' の中の ‘ は閉じない）。
  assert.deepEqual(programs("echo '\u2018; cp x harness/router.json; #'", 'bash'), ['echo']);
  assert.deepEqual(commandWords('echo \u2018a b\u2019', 'bash'), [['echo', '\u2018a', 'b\u2019']]);
  assert.deepEqual(commandWords('echo "\u201C & del x & \u201D"', 'cmd'), [['echo', '\u201C & del x & \u201D']]);
  assert.deepEqual(commandWords('echo \u201Ca & del x', 'cmd'), [['echo', '\u201Ca'], ['del', 'x']]);
  // PowerShell では $' は ANSI-C ではない（$ と一重引用）。
  assert.deepEqual(commandWords("echo $'a'", 'powershell'), [['echo', '$a']]);
  // 配備先の値は引用符を外して読む。
  assert.deepEqual(commandWords("databricks bundle deploy -t $'dev'", 'bash'), [['databricks', 'bundle', 'deploy', '-t', 'dev']]);
  assert.deepEqual(commandWords('databricks bundle deploy -t \u2018dev\u2019', 'powershell'), [['databricks', 'bundle', 'deploy', '-t', 'dev']]);
});

// 区切りの種類（ends）、|& の後ろのパイプの前のコマンド（pipedFrom）、呼び出し元のシェルの場所を変えない段の印（detached）と place。
const marks = (text, shell) => parseCommands(text, { shell }).map(command => [command.program, command.ends, Boolean(command.pipedFrom), command.detached]);

test('各コマンドに後ろの区切りの種類を残し、|& は 1 つのパイプとして後ろの段にパイプの前のコマンドを渡す', () => {
  assert.deepEqual(parseCommands('a; b && c || d | e |& f & g\nh', { shell: 'bash' }).map(command => [command.program, command.ends]),
    [['a', ';'], ['b', '&&'], ['c', '||'], ['d', '|'], ['e', '|&'], ['f', '&'], ['g', '\n'], ['h', null]]);
  const both = parseCommands('echo "DROP TABLE x" |& psql', { shell: 'bash' });
  assert.equal(both[1].program, 'psql');
  assert.equal(both[1].pipedFrom?.program, 'echo', '|& の後ろの段にもパイプの前のコマンドを渡す');
  // | の直後の改行（bash ではパイプラインが続く）と、PowerShell の | & コマンド（呼び出し演算子）も、後ろの段をパイプの段として読む。
  assert.equal(parseCommands('echo x |\nbash', { shell: 'bash' })[1].pipedFrom?.program, 'echo');
  assert.equal(parseCommands('echo x | & pwsh', { shell: 'powershell' })[1].pipedFrom?.program, 'echo');
  // リダイレクトの >& と 2>&1、&> は区切りではない。
  assert.deepEqual(parseCommands('cd x 2>&1 | cat', { shell: 'bash' }).map(command => [command.program, command.ends]), [['cd', '|'], ['cat', null]]);
  // PowerShell・cmd の |& は 2 文字のパイプとして読まない（| と & に分かれる）。
  assert.deepEqual(parseCommands('a |& b', { shell: 'cmd' }).map(command => command.ends), ['|', null]);
});

test('detached の印はシェルごとに決まる（bash はパイプとバックグラウンドと coproc、cmd はパイプだけ、PowerShell はパイプとバックグラウンド）', () => {
  assert.deepEqual(marks('cd a | b; cd c & d; cd e && f\ncoproc { g; }', 'bash'),
    [['cd', '|', false, true], ['b', ';', true, true], ['cd', '&', false, true], ['d', ';', false, false], ['cd', '&&', false, false], ['f', '\n', false, false], ['g', ';', false, false], ['coproc', null, false, true]]);
  assert.deepEqual(marks('cd a |& b', 'bash'), [['cd', '|&', false, true], ['b', null, true, true]]);
  assert.deepEqual(marks('cd a | b & cd c & d', 'cmd'), [['cd', '|', false, true], ['b', '&', true, true], ['cd', '&', false, false], ['d', null, false, false]]);
  assert.deepEqual(marks('cd a | b; cd c & d; cd e && f', 'powershell'),
    [['cd', '|', false, true], ['b', ';', true, true], ['cd', '&', false, true], ['d', ';', false, false], ['cd', '&&', false, false], ['f', null, false, false]]);
  // sh も bash と同じ。
  assert.deepEqual(marks('cd a & b', 'sh').map(item => item[3]), [true, false]);
});

test('detached の段とその中の { } は親の place の下に別の範囲を持ち、scope は変えない', () => {
  const commands = parseCommands('{ cd a; npm run x; } | cat; npm run y', { shell: 'bash' });
  const [cd, inner, cat, outer] = commands;
  assert.deepEqual([cd.program, inner.program, cat.program, outer.program], ['cd', 'npm', 'cat', 'npm']);
  // scope は今までどおり（{ } は同じ範囲）。
  assert.deepEqual(commands.map(command => command.scope), ['0', '0', '0', '0']);
  // place: 段の中の cd と npm は同じ範囲、段の外の npm は元の範囲。
  assert.equal(cd.place, inner.place);
  assert.match(cd.place, /^0\.d\d+$/);
  assert.notEqual(cat.place, cd.place);
  assert.equal(outer.place, '0');
  // ( … ) の中は scope と place の両方に子の範囲を持つ。
  const sub = parseCommands('(cd a) | cat', { shell: 'bash' })[0];
  assert.equal(sub.scope, '0.1');
  assert.match(sub.place, /^0\.d\d+\.\d+$/);
});

// cd の行き先の読み違い（Git Bash の /c/…、cmd・PowerShell の空白の無い cd、PowerShell の値を取る旗、+）。
test('win32 の bash は /c/…・/C/…・/cygdrive/c/… をドライブのパスにし、/mnt/c/… と win32 でない時は変えない', () => {
  for (const shell of ['bash', 'zsh', undefined]) {
    assert.equal(shellPath('/c/work/project', shell, 'win32'), 'C:/work/project', `${shell}`);
    assert.equal(shellPath('/C/work/project', shell, 'win32'), 'C:/work/project', `${shell}`);
    assert.equal(shellPath('/cygdrive/c/work/project', shell, 'win32'), 'C:/work/project', `${shell}`);
    assert.equal(shellPath('/d', shell, 'win32'), 'D:/', `${shell}: ドライブの根`);
    assert.equal(shellPath('/d/', shell, 'win32'), 'D:/', `${shell}`);
    // 1 文字でない最上位の名前・/mnt/c（WSL の形）・相対パスは変えない。
    for (const value of ['/mnt/c/work', '/tmp/x', '/cc/x', 'c/x', './c/x', 'apps/x', '/', '']) assert.equal(shellPath(value, shell, 'win32'), value, `${shell}: ${value}`);
    // win32 でない時は変えない（POSIX の /c は普通のフォルダー）。
    for (const platform of ['linux', 'darwin']) assert.equal(shellPath('/c/work/project', shell, platform), '/c/work/project', `${shell} ${platform}`);
  }
  // PowerShell・cmd の /c/… は今のドライブの \c\… なので、どの OS でも変えない（\ を / にするだけ）。
  for (const shell of ['powershell', 'cmd']) assert.equal(shellPath('/c/work', shell, 'win32'), '/c/work', shell);
});

test('cmd・PowerShell の空白の無い cd は、動詞の後の残りを先頭の引数として読む（bash は変えない）', () => {
  const first = (text, shell) => parseCommands(text, { shell })[0];
  const read = (text, shell) => {
    const command = first(text, shell), cd = cdArguments(command, shell);
    if (!cd) return null;
    const target = cdTarget(cd.args, pathShell(command.program, shell));
    return { ...target, stay: cd.stay || target.stay };
  };
  for (const [text, targets] of [['cd..', ['..']], ['cd.', ['.']], ['cd\\', ['\\']], ['cd\\x', ['\\x']], ['chdir..', ['..']], ['cd..\\..', ['..\\..']], ['cd/d ..\\..', ['..\\..']], ['pushd..', ['..']], ['CD..', ['..']]]) {
    assert.deepEqual(read(text, 'cmd'), { targets, stay: false, bare: false }, `cmd: ${text}`);
  }
  // cmd の cd"..\.." は内部コマンドとして認識されず動かない（2026-11-08 手元の cmd で観測）。移った場合の行き先は残し、stay にする。
  assert.deepEqual(read('cd"..\\.."', 'cmd'), { targets: ['..\\..'], stay: true, bare: false }, 'cmd: cd"..\\.."');
  // cd\ は名前が空になるが、場所を変えるコマンドとして残る。
  assert.equal(parseCommands('cd\\ & npm run deploy', { shell: 'cmd' }).length, 2);
  assert.equal(parseCommands('cd\\; npm run deploy', { shell: 'powershell' }).length, 2);
  // PowerShell は関数 cd..・cd\ だけが動く。ほかの形は失敗して動かない場合を残す（stay）。
  assert.deepEqual(read('cd..', 'powershell'), { targets: ['..'], stay: false, bare: false });
  assert.deepEqual(read('cd\\', 'powershell'), { targets: ['\\'], stay: false, bare: false });
  for (const text of ['chdir..', 'cd..\\..', 'cd.']) assert.equal(read(text, 'powershell').stay, true, `powershell: ${text}`);
  // bash の cd.. は command not found（場所は動かない）。
  for (const text of ['cd..', 'cd../..']) assert.equal(read(text, 'bash'), null, `bash: ${text}`);
  // cd で始まるほかの名前は cd ではない。
  for (const [text, shell] of [['cdk deploy', 'cmd'], ['cdx', 'powershell'], ['code .', 'cmd']]) assert.equal(read(text, shell), null, `${shell}: ${text}`);
});

test('PowerShell の Set-Location・Push-Location の旗を表で読み、値を取る旗の値を行き先と読まない', () => {
  const ps = args => cdTarget(args, 'powershell'), up = '..\\..';
  for (const args of [['-ErrorAction', 'Ignore', up], ['-StackName', 's', up], ['-ea', '0', up], ['-OutVariable', 'o', up], ['-Stack', 's', up], ['-ErrorA', 'Stop', up],
    ['-ErrorAction:Ignore', up], ['-Path', up, '-ErrorAction', 'Ignore'], [`-Path:${up}`], ['-LiteralPath', up], ['-LP', up], ['-Verbose', up], ['-PassThru', up],
    ['-vb', up], ['-db', up], ['-wa', '0', up], ['-infa', '0', up], ['-ev', 'e', up], ['-wv', 'w', up], ['-iv', 'i', up], ['-ov', 'o', up],
    ['-ob', '1', up], ['-pv', 'p', up], ['-Verbose:$false', up], ['--', up]]) {
    assert.deepEqual(ps(args), { targets: [up], stay: false, bare: false }, args.join(' '));
  }
  // 表に無い旗・曖昧な略称・値の無い旗・版によっては無い旗は、失敗して動かない場合を残す（行き先の候補は残す）。
  for (const args of [['-WhatIf', 'stk'], ['-Foo', 'stk'], ['-E', 'x', 'stk'], ['-O', 'x', 'stk'], ['-W', 'x', 'stk'], ['-I', 'x', 'stk'], ['-Pa', 'stk'], ['-P', 'stk'], ['-Confirm', 'stk'], ['-ProgressAction', '0', 'stk']]) {
    const read = ps(args);
    assert.equal(read.stay, true, args.join(' '));
    assert.ok(read.targets.includes('stk'), args.join(' '));
  }
  assert.equal(ps(['-ErrorAction']).stay, true, '値の無い旗');
  assert.equal(ps(['-ErrorAction', '-Path', 'x']).stay, true, '次が旗');
  assert.equal(ps(['a', 'b']).stay, true, '行き先が 2 つ');
  // 行き先の無い形は targets が空（StackName だけ等）。
  assert.deepEqual(ps(['-StackName', 'stk']), { targets: [], stay: false, bare: false });
  assert.deepEqual(ps([]), { targets: [], stay: false, bare: true });
  // bash・cmd の読み方は今までどおり（-名前:値 か、旗と /d を除いた最初の語）。
  assert.deepEqual(cdTarget(['-P', 'apps/x'], 'bash'), { targets: ['apps/x'], stay: false, bare: false });
  assert.deepEqual(cdTarget(['/d', 'apps\\x'], 'cmd'), { targets: ['apps\\x'], stay: false, bare: false });
  assert.deepEqual(cdTarget(['-'], 'bash'), { targets: [], stay: false, bare: false });
  assert.deepEqual(cdTarget(['/d'], 'cmd'), { targets: [], stay: false, bare: true });
});

test('win32 の bash の /cygdrive/x/… は読み替えた値と書いたままの値の両方を読み方にする（/c/… は読み替えた値だけ）', () => {
  for (const shell of ['bash', 'zsh', undefined]) {
    for (const value of ['/cygdrive/c/work/project', '/cygdrive/C/work', '/cygdrive/d', '/cygdrive/d/']) {
      assert.equal(cygdrivePath(value, shell, 'win32'), true, `${shell}: ${value}`);
      assert.deepEqual(shellPaths(value, shell, 'win32'), [shellPath(value, shell, 'win32'), value], `${shell}: ${value}`);
    }
    assert.deepEqual(shellPaths('/cygdrive/c/work/project', shell, 'win32'), ['C:/work/project', '/cygdrive/c/work/project']);
    // /c/… は Git Bash で動く移動なので読み替えた値だけ。1 文字でないドライブ・/mnt/c は読み替えない。
    for (const value of ['/c/work', '/cygdrive/cc/x', '/cygdrive', '/mnt/c/work', 'cygdrive/c/x', 'apps/x']) {
      assert.equal(cygdrivePath(value, shell, 'win32'), false, `${shell}: ${value}`);
      assert.deepEqual(shellPaths(value, shell, 'win32'), [shellPath(value, shell, 'win32')], `${shell}: ${value}`);
    }
    // win32 でない時は変えない。
    assert.deepEqual(shellPaths('/cygdrive/c/x', shell, 'linux'), ['/cygdrive/c/x']);
  }
  for (const shell of ['powershell', 'cmd']) {
    assert.equal(cygdrivePath('/cygdrive/c/x', shell, 'win32'), false, shell);
    assert.deepEqual(shellPaths('/cygdrive/c/x', shell, 'win32'), ['/cygdrive/c/x'], shell);
  }
});

test('Set-Location 系で -StackName と行き先が並ぶ時は失敗して動かない場合を残す（Push-Location は移る）', () => {
  for (const verb of ['set-location', 'sl', 'cd', 'chdir', 'Set-Location']) {
    for (const args of [['-StackName', 's', 'apps\\x'], ['-Path', 'apps\\x', '-StackName', 's'], ['-StackName', 's', '-Path', 'apps\\x'], ['-s', 's', 'apps\\x'], ['-Stack', 's', 'apps\\x'],
      ['-StackName:s', 'apps\\x'], ['-StackName', 's', '-LiteralPath:apps\\x']]) {
      const read = cdTarget(args, 'powershell', verb);
      assert.equal(read.stay, true, `${verb} ${args.join(' ')}`);
      assert.deepEqual(read.targets, ['apps\\x'], `${verb} ${args.join(' ')}`);
    }
    // 行き先の無い -StackName だけの形は今までどおり（行き先が空）。
    assert.deepEqual(cdTarget(['-StackName', 's'], 'powershell', verb), { targets: [], stay: false, bare: false }, verb);
  }
  for (const verb of ['push-location', 'pushd']) assert.deepEqual(cdTarget(['-StackName', 's', 'apps\\x'], 'powershell', verb), { targets: ['apps\\x'], stay: false, bare: false }, verb);
  // cdArguments は動詞を返す（空白の無い形は小文字の動詞）。
  assert.equal(cdArguments(parseCommands('Set-Location -StackName s apps\\x', { shell: 'powershell' })[0], 'powershell').verb, 'set-location');
  assert.equal(cdArguments(parseCommands('CD..', { shell: 'cmd' })[0], 'cmd').verb, 'cd');
});

test('cmd の /d に続けた行き先（cd/d..\\..・cd /d..\\..・cd /D"..\\.."・chdir/d..）を読む', () => {
  const read = (text, shell = 'cmd') => {
    const command = parseCommands(text, { shell })[0], cd = cdArguments(command, shell);
    return cdTarget(cd.args, pathShell(command.program, shell), cd.verb);
  };
  for (const [text, targets] of [['cd/d..\\..', ['..\\..']], ['cd /d..\\..', ['..\\..']], ['cd /D"..\\.."', ['..\\..']], ['cd/d"..\\.."', ['..\\..']], ['chdir/d..', ['..']], ['cd /dapps\\x', ['apps\\x']], ['CD/D..', ['..']]]) {
    assert.deepEqual(read(text), { targets, stay: false, bare: false }, text);
  }
  // 単独の /d は今までどおり除く。
  assert.deepEqual(read('cd /d apps\\x'), { targets: ['apps\\x'], stay: false, bare: false });
  assert.deepEqual(read('cd /d'), { targets: [], stay: false, bare: true });
  // bash の /d.. はそのまま（cmd だけの決まり）。
  assert.deepEqual(cdTarget(['/d..'], 'bash'), { targets: ['/d..'], stay: false, bare: false });
});

test('cmd の /d は cd・chdir の最初の引数の先頭の 1 つだけを外し、pushd の /d・2 つ目の /d・行き先の後ろの /d は失敗して動かない（stay）', () => {
  const read = (text, shell = 'cmd') => {
    const command = parseCommands(text, { shell })[0], cd = cdArguments(command, shell);
    const target = cdTarget(cd.args, pathShell(command.program, shell), cd.verb);
    return { ...target, stay: cd.stay || target.stay };
  };
  // 手元の cmd で正しく動く形（2026-11-08 観測）: 最初の /d だけを外す。/d の直後の残りが空なら次の語が行き先。
  for (const [text, targets] of [['cd /dstk', ['stk']], ['cd /data', ['ata']], ['cd/dapps\\x', ['apps\\x']], ['cd/D..', ['..']], ['chdir/d..', ['..']], ['cd /d..\\..', ['..\\..']],
    ['cd/d"..\\.."', ['..\\..']], ['cd /dd\\d', ['d\\d']], ['cd /d apps\\x', ['apps\\x']], ['chdir /D apps\\x', ['apps\\x']], ['pushd apps\\x', ['apps\\x']], ['pushd..', ['..']]]) {
    assert.deepEqual(read(text), { targets, stay: false, bare: false }, text);
  }
  // 構文エラー・パスが見つからない失敗で動かない形: /d を外した場合の行き先を候補に残し、stay にする。
  for (const [text, targets] of [['pushd/d..', ['..']], ['pushd /d..', ['..']], ['pushd /d ..', ['..']], ['pushd /D..', ['..']], ['pushd /dapps\\x', ['apps\\x']], ['pushd/dapps\\x', ['apps\\x']],
    ['pushd /d apps\\x', ['apps\\x']], ['cd /d/d ..\\..', ['..\\..']], ['cd /d/d..', ['..']], ['cd /d /D..', ['..']], ['chdir /d /D..', ['..']], ['cd /d /d ..\\..', ['..\\..']],
    ['cd /d/d apps\\x', ['apps\\x']], ['cd /D.. /d', ['..']], ['chdir/d/d apps\\x', ['apps\\x']], ['CD /D.. /D', ['..']]]) {
    assert.deepEqual(read(text), { targets, stay: true, bare: false }, text);
  }
  // /d だけの pushd・cd /d/d は行き先が無い（bare は今までどおり）。失敗しうるので stay。
  assert.deepEqual(read('pushd /d'), { targets: [], stay: true, bare: true });
  assert.deepEqual(read('cd /d/d'), { targets: [], stay: true, bare: true });
  // 動詞を渡さない時は cd として読む（今までの呼び出し方）。
  assert.deepEqual(cdTarget(['/d..'], 'cmd'), { targets: ['..'], stay: false, bare: false });
  assert.deepEqual(cdTarget(['/d..'], 'cmd', 'pushd'), { targets: ['..'], stay: true, bare: false });
  // cmd 以外は変えない（bash・PowerShell の /d は今までどおり）。
  assert.deepEqual(cdTarget(['/d', 'apps/x'], 'bash', 'pushd'), { targets: ['apps/x'], stay: false, bare: false });
});

// 2026-11-08 手元の cmd で観測: cmd の動詞の直後が引用符の形（cd"..\.."・cd".."・chdir"..\.."・pushd".."・cd"\"）は
// 内部コマンドとして認識されず、cd"/d.."・cd"/dapps\x" と、行き先の後ろに語が残る形（cd /d.. extra・cd .. extra・pushd .. extra）はパスが見つからない失敗で、どれも場所は動かない。
test('cmd の動詞の直後が引用符の cd と、行き先の後ろに語が残る cd は失敗して動かない（stay）', () => {
  const read = (text, shell = 'cmd') => {
    const command = parseCommands(text, { shell })[0], cd = cdArguments(command, shell);
    if (!cd) return null;
    const target = cdTarget(cd.args, pathShell(command.program, shell), cd.verb);
    return { ...target, stay: cd.stay || target.stay };
  };
  // 中-1: 動詞の直後が引用符。移った場合の行き先は候補に残す。
  for (const [text, targets] of [['cd"..\\.."', ['..\\..']], ['cd".."', ['..']], ['chdir"..\\.."', ['..\\..']], ['pushd".."', ['..']], ['cd"\\"', ['\\']], ['cd"/d.."', ['..']],
    ['cd"/dapps\\x"', ['apps\\x']], ['CD"..\\.."', ['..\\..']], ['cd".\\apps\\x"', ['.\\apps\\x']], ['pushd"..\\.."', ['..\\..']]]) {
    assert.deepEqual(read(text), { targets, stay: true, bare: false }, `cmd: ${text}`);
  }
  // 中-2: 行き先の後ろに語が残る。
  for (const [text, targets] of [['cd /d.. extra', ['..']], ['cd/d.. extra', ['..']], ['cd /dapps\\x extra', ['apps\\x']], ['cd /d ..\\.. extra', ['..\\..']], ['cd .. extra', ['..']],
    ['chdir .. extra', ['..']], ['pushd .. extra', ['..']], ['cd apps\\x extra', ['apps\\x']], ['cd.. extra', ['..']], ['CD /D apps\\x a b', ['apps\\x']]]) {
    assert.deepEqual(read(text), { targets, stay: true, bare: false }, `cmd: ${text}`);
  }
  // 止めすぎない: /d の後ろの引用符（cd/d"..\.."・cd /D"..\.."）は移る。区切り（&）・リダイレクトの後ろ・末尾の空白は行き先の後ろの語ではない。引用符で囲んだ 1 語は 1 つの行き先。
  for (const [text, targets] of [['cd/d"..\\.."', ['..\\..']], ['cd /D"..\\.."', ['..\\..']], ['cd ..\\.. & npm run deploy', ['..\\..']], ['cd apps\\x >nul & npm run deploy', ['apps\\x']],
    ['cd apps\\x  ', ['apps\\x']], ['cd "Program Files"', ['Program Files']], ['cd.."\\.."', ['..\\..']], ['cd /d apps\\x 2>nul', ['apps\\x']]]) {
    assert.deepEqual(read(text), { targets, stay: false, bare: false }, `cmd: ${text}`);
  }
  // PowerShell は変えない（5.1 は cd".." を関数 cd..、cd"\" を cd\ として動かし、cd"..\.."・chdir"..\.." は CommandNotFoundException で動かない。同日観測）。
  assert.deepEqual(read('cd".."', 'powershell'), { targets: ['..'], stay: false, bare: false });
  assert.deepEqual(read('cd"\\"', 'powershell'), { targets: ['\\'], stay: false, bare: false });
  for (const text of ['cd"..\\.."', 'chdir"..\\.."']) assert.equal(read(text, 'powershell').stay, true, `powershell: ${text}`);
  // bash の cd"..\.." は cd..\.. で command not found（cd ではない）。行き先の後ろの語は今までどおり（bash の cd は 2 つ目の引数を見ない）。
  assert.equal(read('cd"..\\.."', 'bash'), null);
  assert.deepEqual(read('cd .. extra', 'bash'), { targets: ['..'], stay: false, bare: false });
});

// 2026-11-08 手元の cmd と Windows PowerShell 5.1 で観測: 語の値（raw）は引用符・^ が外れるので、
// cmd の "cd..\.."・c"d".\apps\x・c^d"..\.." や PowerShell の "cd.."・'cd\' も cd..\.. などに見える。実機ではどれも場所は動かない
// （cmd は「内部コマンドまたは外部コマンド…として認識されていません」、PowerShell は文字列を出力するだけ）。
test('プログラムの語の元の文字列で、cmd の動詞の手前・途中の引用符か ^ は stay、PowerShell の引用符で始まる最初の語は cd とみなさない', () => {
  const read = (text, shell) => {
    const command = parseCommands(text, { shell })[0], cd = cdArguments(command, shell);
    if (!cd) return null;
    const target = cdTarget(cd.args, pathShell(command.program, shell), cd.verb);
    return { ...target, stay: cd.stay || target.stay };
  };
  // cmd（中）: 語全体を引用符で囲んだ形。移った場合の行き先は候補に残し、stay にする。
  for (const [text, targets] of [['"cd..\\.."', ['..\\..']], ['"cd.."', ['..']], ['"cd.\\apps\\x"', ['.\\apps\\x']], ['"CD.."', ['..']], ['"chdir.."', ['..']], ['"pushd..\\.."', ['..\\..']]]) {
    assert.deepEqual(read(`${text} & npm run deploy`, 'cmd'), { targets, stay: true, bare: false }, `cmd: ${text}`);
  }
  // cmd（低）: 動詞の手前か途中に引用符・^ がある形。
  for (const [text, targets] of [['c"d".\\apps\\x', ['.\\apps\\x']], ['"c"d.\\apps\\x', ['.\\apps\\x']], ['"cd.\\apps"\\x', ['.\\apps\\x']], ['c""d.\\apps\\x', ['.\\apps\\x']],
    ['c^d".\\apps\\x"', ['.\\apps\\x']], ['c"d"..\\..', ['..\\..']], ['c"hdir"..\\..', ['..\\..']], ['pus"hd"..\\..', ['..\\..']], ['"cd.."\\..', ['..\\..']], ['c^d"..\\.."', ['..\\..']],
    ['c^d..', ['..']], ['cd^..', ['..']]]) {
    assert.deepEqual(read(`${text} & npm run deploy`, 'cmd'), { targets, stay: true, bare: false }, `cmd: ${text}`);
  }
  // 名前が cd に当たる形（"cd" apps\x・cd"" apps\x・ch"dir" apps\x）も、引用符が動詞に掛かるので stay。
  for (const [text, targets] of [['"cd" apps\\x', ['apps\\x']], ['cd"" apps\\x', ['apps\\x']], ['ch"dir" apps\\x', ['apps\\x']], ['c^d apps\\x', ['apps\\x']]]) {
    assert.deepEqual(read(`${text} & npm run deploy`, 'cmd'), { targets, stay: true, bare: false }, `cmd: ${text}`);
  }
  // cmd の止めすぎない側: 動詞そのものの後ろの引用符は今までどおり移る（実機で移ることを確かめ済み）。前置き（call）の後ろも動詞として読む。
  for (const [text, targets] of [['cd.."\\.."', ['..\\..']], ['cd/d"apps\\x"', ['apps\\x']], ['cd /D"apps\\x"', ['apps\\x']], ['cd..', ['..']], ['CD..\\..', ['..\\..']], ['cd "apps\\x"', ['apps\\x']],
    ['call cd..', ['..']]]) {
    assert.deepEqual(read(`${text} & npm run deploy`, 'cmd'), { targets, stay: false, bare: false }, `cmd: ${text}`);
  }
  // PowerShell（中）: 引用符で始まる最初の語は文字列リテラルで、cd ではない（元の場所で判定する）。代入の右側（$x = "cd.."）も同じ。
  for (const text of ['"cd.."', "'cd..'", '"cd\\"', "'cd\\'", '"cd..\\.."', '“cd..”', '‘cd\\’', '$x = "cd.."', '$x="cd.."']) {
    assert.equal(read(`${text}; npm run deploy`, 'powershell'), null, `powershell: ${text}`);
  }
  // 名前が cd に当たる文字列リテラル（next では移った先で読んでいた）は、弱めないよう移った先と元の場所の両方（stay）。
  for (const text of ['"cd" ..', '"Set-Location" ..', "'sl' .."]) {
    assert.deepEqual(read(`${text}; npm run deploy`, 'powershell'), { targets: ['..'], stay: true, bare: false }, `powershell: ${text}`);
  }
  // PowerShell の止めすぎない側: 動詞そのものの後ろの引用符（cd".."）と、呼出し演算子の後ろ（& "cd.."・. "cd.."・パイプの後ろの & "cd.."）はコマンドとして実行され、移る。
  assert.deepEqual(read('cd".."; npm run deploy', 'powershell'), { targets: ['..'], stay: false, bare: false });
  for (const text of ['& "cd.."', '&"cd.."', '. "cd.."', "& 'cd\\'"]) {
    const command = parseCommands(`${text}; npm run deploy`, { shell: 'powershell' })[0], cd = cdArguments(command, 'powershell');
    assert.ok(cd, `powershell: ${text}`);
    assert.equal(cd.stay, false, `powershell: ${text}`);
  }
  const piped = parseCommands('Get-Item x | & "cd.."; npm run deploy', { shell: 'powershell' }).find(command => command.raw === 'cd..');
  assert.ok(cdArguments(piped, 'powershell'), 'powershell: | & "cd.."');
  // bash は変えない（"cd" apps は cd apps として動く）。
  assert.deepEqual(read('"cd" apps/x', 'bash'), { targets: ['apps/x'], stay: false, bare: false });
  // programSource はプログラムの語の元の文字列と直前の語を持つ。
  assert.deepEqual(parseCommands('call "cd.." & x', { shell: 'cmd' })[0].programSource, { text: '"cd.."', before: 'call', called: false });
});

test('PowerShell の + と - は戻る先の分からない移動（null）', () => {
  for (const args of [['+'], ['-'], ['-Path:+'], ['-Path:-'], ['-Path', '+'], ['-ErrorAction', 'Ignore', '+']]) assert.deepEqual(cdTarget(args, 'powershell').targets, [null], args.join(' '));
  // bash の + は普通のフォルダー名。
  assert.deepEqual(cdTarget(['+'], 'bash').targets, ['+']);
});

// 前置きの表に無い・値を取る旗（sudo -R /・sudo --chroot /）の値をプログラムと読むと、名前が空になりコマンドが一覧から消えていた。
const SUDO_ROOT_DEPLOY = 'databricks bundle deploy -t prod --profile PROD';
const SUDO_ROOT_FORMS = [`sudo -R / ${SUDO_ROOT_DEPLOY}`, `sudo --chroot / ${SUDO_ROOT_DEPLOY}`, `sudo -nR / ${SUDO_ROOT_DEPLOY}`, `sudo -R / -- ${SUDO_ROOT_DEPLOY}`, `sudo -R /mnt/ ${SUDO_ROOT_DEPLOY}`];

test('sudo -R・--chroot（まとめ書き・-- の後・末尾が / の値を含む）の後ろの配備を、bash・PowerShell・cmd で databricks と読む', () => {
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const text of SUDO_ROOT_FORMS) {
      const commands = parseCommands(text, { shell });
      assert.equal(commands.length, 1, `${shell}: ${text}`);
      assert.equal(commands[0].program, 'databricks', `${shell}: ${text}`);
      assert.deepEqual(commands[0].args, ['bundle', 'deploy', '-t', 'prod', '--profile', 'PROD'], `${shell}: ${text}`);
    }
  }
});

test('前置きの後ろの名前の空な語（/・./・\\）は表に無い旗の値とみなして捨て、後ろのプログラムを読み、prefixSuspect を立てる', () => {
  for (const [shell, text] of [['bash', 'sudo --unknown / rm -rf tools'], ['bash', 'nice --adjustment=5 / rm -rf tools'], ['bash', 'sudo --unknown ./ rm -rf tools'],
    ['bash', 'sudo --unknown / -- rm -rf tools'], ['powershell', 'sudo --unknown / rm -rf tools'], ['powershell', 'sudo --unknown .\\ rm -rf tools'], ['cmd', 'sudo --unknown \\ rm -rf tools']]) {
    const [command] = parseCommands(text, { shell });
    assert.equal(command?.program, 'rm', `${shell}: ${text}`);
    assert.deepEqual(command.args, ['-rf', 'tools'], `${shell}: ${text}`);
    assert.equal(command.prefixSuspect, true, `${shell}: ${text}`);
  }
  // 捨てた後に前置きが続いても印は消さない。位置引数（timeout の時間）は捨てた語の後ろでも読み飛ばす。
  assert.deepEqual(['sudo --unknown / env FOO=1 rm x', 'timeout --unknown / 5 rm x'].map(text => [parseCommands(text)[0].program, parseCommands(text)[0].prefixSuspect]), [['rm', true], ['rm', true]]);
  // chroot の位置引数は取り直さない（chroot / / rm x の rm を位置引数として捨てない）。
  assert.equal(parseCommands('chroot / / rm x')[0].program, 'rm');
});

test('止めすぎない（sudo -k・-v・-l、値を取ると分かった旗、nsenter の値が任意の旗）', () => {
  for (const text of ['sudo -k', 'sudo -v', 'sudo -l']) assert.deepEqual(parseCommands(text), [], text);
  const [ls] = parseCommands('sudo -R / ls src');
  assert.deepEqual([ls.program, ls.args, ls.prefixSuspect], ['ls', ['src'], false]);
  assert.equal(parseCommands('sudo --new-flag x gh pr list')[0].prefixSuspect, true);
  // nsenter の -r・-w・--root・--wd は値が任意で、単独なら次の語を取らない。付け書きは値として読み、知っている旗とみなす。
  for (const text of ['nsenter -t 1 -r rm x', 'nsenter -t 1 -w rm x', 'nsenter -t 1 --root rm x', 'nsenter -t 1 --wd rm x', 'nsenter -t 1 -m -r rm x']) {
    const [command] = parseCommands(text);
    assert.deepEqual([command.program, command.args, command.prefixSuspect], ['rm', ['x'], false], text);
  }
  for (const text of ['nsenter --wd=apps/x rm x', 'nsenter -wapps/x rm x', 'nsenter -rmnt rm x', 'nsenter --root=/mnt rm x']) {
    const [command] = parseCommands(text);
    assert.deepEqual([command.program, command.args, command.prefixSuspect], ['rm', ['x'], false], text);
  }
});

// PowerShell の Set-Location・Push-Location（と別名）は、引数に行き先が無い時、パイプの入力を -Path・-LiteralPath に束縛して移る。
// cdArguments は前の段から行き先を読み、元の場所も候補に残す（stay）。前の段から読めない時は $ を含む語（行き先の分からない移動）を返す。
test('パイプの入力を受ける Set-Location の cdArguments は前の段の行き先と stay を返し、読めない前の段なら $ を含む語を返す', () => {
  const piped = (text, shell = 'powershell') => {
    const command = parseCommands(text, { shell }).find(each => each.pipedFrom && CD_VERBS.test(each.program));
    assert.ok(command, `${shell}: ${text}`);
    return cdArguments(command, shell);
  };
  const CD_VERBS = /^(?:cd|chdir|pushd|set-location|sl|push-location)$/;
  for (const verb of ['Set-Location', 'sl', 'cd', 'chdir', 'Push-Location', 'pushd', 'Set-Location -PassThru']) {
    assert.deepEqual(piped(`'apps/x' | ${verb}`), { args: ['apps/x'], stay: true, verb: verb.split(' ')[0].toLowerCase() }, verb);
  }
  for (const [text, args] of [
    ['"apps/x" | Set-Location', ['apps/x']],
    ["$null = 'apps/x' | Set-Location", ['apps/x']],
    ["[string]'apps/x' | Set-Location", ['apps/x']],
    ["'..\\..' | Set-Location", ['..\\..']],
    // カンマで並べた文字列は順に移るので、それぞれと、前から順につないだ場所を候補にする。
    ["'apps/x','apps' | Set-Location", ['apps/x', 'apps', 'apps/x/apps']],
    ["'apps/x', 'C:\\w' | Set-Location", ['apps/x', 'C:\\w']],
    ['Get-Item apps/x | Set-Location', ['apps/x']],
    ['gi -LiteralPath:apps/x -Force | sl', ['apps/x']],
    ['Resolve-Path -Path apps/x | cd', ['apps/x']],
    ['Convert-Path apps/x -ErrorAction Stop | Set-Location', ['apps/x']],
    ['Get-Item apps/x,apps | Set-Location', ['apps/x', 'apps', 'apps/x,apps']],
    ['mkdir z | Set-Location', ['z']],
    ['md z | Set-Location', ['z']],
    ['New-Item -ItemType Directory z | Set-Location', ['z']],
    ['ni -Path apps -Name z -ItemType Directory | Set-Location', ['apps/z']],
    ['New-Item -Name z -ItemType Directory | Set-Location', ['z']],
  ]) assert.deepEqual(piped(text), { args, stay: true, verb: piped(text).verb }, text);
  // - で始まる値は旗と読まないよう -- を前に置く（- だけは戻る先の分からない移動のまま）。
  assert.deepEqual(piped("'-x' | Set-Location").args, ['--', '-x']);
  assert.deepEqual(cdTarget(piped("'-x' | Set-Location").args, 'powershell', 'set-location').targets, ['-x']);
  assert.deepEqual(cdTarget(piped("'-' | Set-Location").args, 'powershell', 'set-location').targets, [null]);
  // 読めない前の段（Get-ChildItem・変数・式・呼出し演算子・ワイルドカード・表に無い旗・値の無い旗・引数の無い Get-Item）は $ を含む語。
  for (const text of ['Get-ChildItem -Directory apps | Set-Location', '$p | Set-Location', "('apps/x') | Set-Location", "'apps' + '/x' | Set-Location",
    "& 'apps/x' | Set-Location", 'Get-Item apps/* | Set-Location', 'Get-Item -Bogus apps/x | Set-Location', 'Get-Item -Path | Set-Location', 'Get-Item | Set-Location',
    'Get-Location | Set-Location', 'mkdir -p z | Set-Location']) {
    const cd = piped(text);
    assert.equal(cd.stay, true, text);
    assert.ok(cd.args.some(each => each.includes('$')), `${text}: ${JSON.stringify(cd.args)}`);
  }
  // 引数に行き先がある Set-Location は、パイプの入力を使わない（今までどおり）。
  assert.deepEqual(piped("'apps/y' | Set-Location apps/x"), { args: ['apps/x'], stay: false, verb: 'set-location' });
  assert.deepEqual(piped("'apps/y' | Set-Location -Path:apps/x"), { args: ['-Path:apps/x'], stay: false, verb: 'set-location' });
  // bash・cmd の cd はパイプの入力を読まない（今までどおり）。
  assert.deepEqual(piped('echo apps/x | cd', 'bash'), { args: [], stay: false, verb: 'cd' });
  assert.deepEqual(piped('echo apps\\x | cd', 'cmd'),{ args: [], stay: false, verb: 'cd' });
  // パイプの無い引数の無い Set-Location も今までどおり。
  assert.deepEqual(cdArguments(parseCommands('Set-Location', { shell: 'powershell' })[0], 'powershell'), { args: [], stay: false, verb: 'set-location' });
});

// PowerShell の受け手 6 つ（Remove-Item・Move-Item・Rename-Item・Clear-Content・Set-Content・Add-Content と別名）は、引数に対象が無い時、
// パイプの値を -Path・-LiteralPath に束縛して書き込む・消す。pipelineWriteTargets は前の段から対象を読み、読めない時は読めない印を返す。
test('pipelineWriteTargets は読める前の段の対象の一覧を返し、読めない前の段は読めない印を返す', () => {
  const receiverOf = (text, shell = 'powershell') => parseCommands(text, { shell }).filter(each => each.pipedFrom).at(-1);
  const read = (text, shell) => pipelineWriteTargets(receiverOf(text, shell));
  const list = (folder, { recurse = false, filter = null, include = [], outside = false } = {}) => ({ listing: { folder, recurse, filter, include, outside } });
  for (const [text, items] of [
    ["'.claude/settings.json' | Remove-Item", [{ path: '.claude/settings.json' }]],
    ['"tools/agent-hook.mjs" | ri', [{ path: 'tools/agent-hook.mjs' }]],
    ["'tools/agent-hook.mjs','apps/a.txt' | rm", [{ path: 'tools/agent-hook.mjs' }, { path: 'apps/a.txt' }]],
    ['Get-Item tools/agent-hook.mjs | Move-Item -Destination x.mjs', [{ path: 'tools/agent-hook.mjs' }]],
    ['gi -LiteralPath:AGENTS.md | Rename-Item -NewName x.md', [{ path: 'AGENTS.md' }]],
    ['Resolve-Path .claude/settings.json | Clear-Content', [{ path: '.claude/settings.json' }]],
    ['Convert-Path tools/x | Set-Content -Value x', [{ path: 'tools/x' }]],
    ['Get-Item tools/x | Add-Content -Value:x -Encoding utf8', [{ path: 'tools/x' }]],
    ['Get-ChildItem | Remove-Item', [list('.')]],
    ['gci .harness/runtime/conversation | ri', [list('.harness/runtime/conversation')]],
    ['Get-ChildItem .harness -Recurse | Remove-Item', [list('.harness', { recurse: true })]],
    ['gci -Filter *.md | ri', [list('.', { filter: '*.md' })]],
    ['gci apps *.log | ri', [list('apps', { filter: '*.log' })]],
    ['ls -Path a,b -Include *.md,*.txt -File | del', [list('a', { include: ['*.md', '*.txt'] }), list('b', { include: ['*.md', '*.txt'] })]],
    // 絞り込むだけの段（Where-Object・Sort-Object・数だけの Select-Object）は、さらに前の段を読む。
    ['Get-ChildItem tools | Sort-Object | Select-Object -First 1 | Remove-Item', [list('tools')]],
    ['gci .claude | Where-Object Name -eq settings.json | ri', [list('.claude')]],
    ["'a' | ? { $_ } | sort | select -Skip 1 -Unique | erase", [{ path: 'a' }]],
    // 今の場所の下と決まらないフォルダー（.. を含む・~・絶対パス・ドライブ・プロバイダーのパス）は outside の印を付ける。
    ['gci .. -Recurse -Filter agent-hook.mjs | ri', [list('..', { recurse: true, filter: 'agent-hook.mjs', outside: true })]],
    ['gci ~ -Force -Filter .databrickscfg | ri', [list('~', { filter: '.databrickscfg', outside: true })]],
    ['gci apps/../.. | ri', [list('apps/../..', { outside: true })]],
    ['gci C:/temp/x | ri', [list('C:/temp/x', { outside: true })]],
    ['gci /tmp/x | ri', [list('/tmp/x', { outside: true })]],
    ['gci FileSystem::C:/x | ri', [list('FileSystem::C:/x', { outside: true })]],
    ['gci apps..x | ri', [list('apps..x')]],
  ]) assert.deepEqual(read(text), { receiver: receiverOf(text).raw, readable: true, items }, text);
  // 別名と大文字・小文字の揺れ。
  for (const receiver of ['Remove-Item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'Move-Item', 'mi', 'move', 'mv', 'Rename-Item', 'rni', 'ren',
    'Clear-Content', 'clc', 'Set-Content', 'sc', 'Add-Content', 'ac', 'REMOVE-ITEM', 'remove-ITEM', 'SET-content']) {
    assert.deepEqual(read(`'x' | ${receiver}`)?.items, [{ path: 'x' }], receiver);
  }
  // 読めない前の段: 変数・式・置換・Get-Content・ForEach-Object・-ExpandProperty・一覧に無い cmdlet・ワイルドカード・Get-ChildItem の -Name と一覧に無い旗・$ や ` を含む文字列。
  for (const text of ['Get-Content list.txt | Remove-Item', '$x | Move-Item -Destination apps/', 'Get-ChildItem apps | ForEach-Object { $_ } | Clear-Content',
    'gci apps | Select-Object -ExpandProperty FullName | ri', 'gi apps/*.txt | Remove-Item', 'gci -Name | ri', 'gci -Depth 1 | ri', 'gci apps/* | ri',
    "('x') | ri", '"$HOME/x" | ri', '"a`b" | ri', 'gci $x | ri', 'gci $HOME | ri', 'gci apps -Filter $f | ri', 'gi $x | ri', 'gi (Get-Location) | ri', 'Get-Location | ri', 'Select-Object -Property Name | ri', 'gci | Select-Object Name | ri', 'Where-Object { $_ } | ri',
    // パスを出す段・一覧の段がさらに前の段からパイプの値を受ける形（-Path に束縛される）。
    "'tools' | gci -Filter agent-hook.mjs | ri", 'gi tools | gci -Filter agent-hook.mjs | ri', 'Resolve-Path tools | gci -Filter agent-hook.mjs | ri', "'.claude' | gci -Filter settings.json | ri", "'tools' | Get-ChildItem -Filter *.mjs | Move-Item -Destination tmp/", "'tools' | gci -Filter agent-hook.mjs | Set-Content -Value x", 'gci -Filter tools | gci -Filter agent-hook.mjs | ri', "'../tools' | gci | ri", 'gi ../tools | gci | ri', "'..' | gci | ri", "'tools/agent-hook.mjs' | Get-Item | ri", "'tools/agent-hook.mjs' | Convert-Path | ri",
    // -Filter の < > " は Win32 の照合で別の働きをするので、どれが出るかを読み切れない。
    "gci -Filter 'AGENTS<' | ri", "gci tools -Filter 'agent-hook>mjs' | ri", "gci -Filter 'tools\"' | ri"]) {
    assert.deepEqual(read(text), { receiver: receiverOf(text).raw, readable: false }, text);
  }
  // 引数に対象のパスがある受け手（位置引数・-Path・-LiteralPath・略称・-名前:値）は null（今どおり引数から読む）。範囲外の受け手も null。
  for (const text of ["'x' | Set-Content apps/out.txt", 'Get-Content a | Set-Content -Path b', 'gi a | Remove-Item -LiteralPath:b', 'gi a | Remove-Item -LP b',
    'gi a | Move-Item b -Destination c', "'x' | Out-File apps/out.txt", "'x' | Tee-Object apps/out.txt", 'gi a | Clear-Item', 'gi a | Set-Item -Value x',
    'gi a | Copy-Item -Destination b', 'gci | Select-Object Name']) {
    assert.equal(read(text), null, text);
  }
  // bash・cmd のパイプは対象にしない。
  assert.equal(read('echo tools/agent-hook.mjs | rm', 'bash'), null);
  assert.equal(read('ls | xargs rm', 'bash'), null);
  assert.equal(read('echo tools\\agent-hook.mjs | del', 'cmd'), null);
  // 関門が印にするのは、読めない前の段と、今の場所の下と決まらないフォルダーを -Filter・-Include で絞らずに渡す一覧（pipeWriteUnreadable）。
  for (const text of ['Get-Content list.txt | Remove-Item', 'gci .. | ri', 'gci ~ -Recurse | ri', 'gci C:/temp/x | Remove-Item', 'gci ../x -Force | ri']) assert.equal(pipeWriteUnreadable(read(text)), true, text);
  for (const text of ['gci tmp | Remove-Item', 'gci dist -Recurse | ri', 'gci ~ -Filter .databrickscfg | ri', 'gci .. -Include *.log | ri', "'x' | ri", "'x' | Set-Content a"]) assert.equal(pipeWriteUnreadable(read(text)), false, text);
});

// cmd は語の先頭の @（連続も。@ だけの語は捨てる）を外して実行する（2026-11-08 手元の cmd で観測）。^@echo は実行されない。
test('cmd の先頭の @ を外してプログラムと cd を読み、bash・PowerShell の @ を含む語は今までどおり', () => {
  const first = (text, shell) => parseCommands(text, { shell })[0];
  for (const text of ['@npm run deploy', '@@npm run deploy', '@ npm run deploy', '(@npm run deploy)', 'call @npm run deploy']) {
    const command = first(text, 'cmd');
    assert.equal(command.program, 'npm', `cmd: ${text}`);
    assert.deepEqual(command.args, ['run', 'deploy'], `cmd: ${text}`);
  }
  assert.equal(parseCommands('echo y & @npm run deploy', { shell: 'cmd' })[1].program, 'npm');
  // 空白の無い cd（@cd..\..）は raw とプログラムの語の元の文字列から @ が外れ、cd として読む（移る）。
  const attached = first('@cd..\\.. & npm run deploy', 'cmd');
  assert.equal(attached.raw, 'cd..\\..');
  assert.equal(attached.programSource.text, 'cd..\\..');
  assert.deepEqual(cdArguments(attached, 'cmd'), { args: ['..\\..'], stay: false, verb: 'cd' });
  for (const [text, args] of [['@cd ..\\..', ['..\\..']], ['@@cd ..', ['..']], ['@chdir ..\\..', ['..\\..']], ['@pushd ..\\..', ['..\\..']], ['@cd/d apps\\x', ['/d', 'apps\\x']]]) {
    const cd = cdArguments(first(`${text} & npm run deploy`, 'cmd'), 'cmd');
    assert.ok(cd, `cmd: ${text}`);
    assert.equal(cd.stay, false, `cmd: ${text}`);
    assert.deepEqual(cdTarget(cd.args, 'cmd', cd.verb).targets, [args.at(-1)], `cmd: ${text}`);
  }
  // ^@cd（元の文字列が @ で始まらない形）は実行されないので外さない（cd と読まない）。
  assert.equal(cdArguments(first('^@cd apps\\x & npm run deploy', 'cmd'), 'cmd'), null);
  // bash・PowerShell は変えない（@npm は @npm という名前のまま。@cd.. は cd と読まない）。
  for (const shell of ['bash', 'powershell']) {
    assert.equal(first('@npm run deploy', shell).program, '@npm', shell);
    assert.equal(cdArguments(first('@cd..', shell), shell), null, shell);
  }
});

// PowerShell の代入の右側の呼出し演算子（$x = & "cd.."・[void](& "cd..")）は、引用符の語をコマンドとして実行する（Windows PowerShell 5.1 で親へ移る）。
test('PowerShell の代入の右側の & "cd.."・[void](& "cd..") を移動として読む', () => {
  const cdOf = text => {
    const command = parseCommands(`${text}; npm run deploy`, { shell: 'powershell' }).find(each => each.raw === 'cd..');
    return command && cdArguments(command, 'powershell');
  };
  for (const text of ['$x = & "cd.."', "$x = & 'cd..'", '$x=& "cd.."', '[string]$x = & "cd.."', '$x += & "cd.."', '[void](& "cd..")', '$x = . "cd.."', '$null = &"cd.."']) {
    assert.deepEqual(cdOf(text), { args: ['..'], stay: false, verb: 'cd' }, `powershell: ${text}`);
  }
  // 止めすぎない: 代入の右側の文字列（$x = "cd.."）は今までどおり移動と読まない。
  for (const text of ['$x = "cd.."', '$x="cd.."', "$x = 'cd..'"]) assert.equal(cdOf(text), null, `powershell: ${text}`);
});

// 呼出しと読むのは代入の文（$x・[型]$x・$env:X・${x}・$x.y・$x[0] に =・+=・??= などが続く形）の右辺の & と . だけ。
// echo a= & "cd.."・a=& "cd.." の & はバックグラウンドジョブの印、a=. はコマンド名・引数で、後ろの "cd.." は文字列を出すだけ（移らない）。
test('代入でない = の後ろの & "cd.."・. "cd.." を移動と読まず、代入の文の右辺だけを移動と読む', () => {
  const cdOf = text => {
    const command = parseCommands(`${text}; npm run deploy`, { shell: 'powershell' }).find(each => each.raw === 'cd..');
    return command && cdArguments(command, 'powershell');
  };
  for (const text of ['echo a= & "cd.."', 'Write-Output a=& "cd.."', 'git config x= & "cd.."', 'echo -a= & "cd.."', 'a=& "cd.."', 'a=. "cd.."',
    'echo a=. "cd.."', 'echo $x= & "cd.."', 'echo $x=. "cd.."', 'x == & "cd.."']) {
    assert.equal(cdOf(text) ?? null, null, `powershell: ${text}`);
  }
  for (const text of ['$x=. "cd.."', '[string]$x=. "cd.."', '${x} = & "cd.."', '$x ??= & "cd.."', '$x -= & "cd.."', '$a = $b = & "cd.."', '$x.y = & "cd.."',
    '$x[0] = & "cd.."', '$env:X = & "cd.."', '  $x = & "cd.."']) {
    assert.deepEqual(cdOf(text), { args: ['..'], stay: false, verb: 'cd' }, `powershell: ${text}`);
  }
});

// cmd の @"npm"（引用符で囲んだプログラム名の前の @）は here-string の開始ではない。@ を外して "npm" として読む。
test('cmd・bash の @"…" を here-string と読まず、cmd は @ を外したプログラムとして読む（PowerShell の here-string は今までどおり）', () => {
  const first = (text, shell) => parseCommands(text, { shell })[0];
  for (const [text, program, args] of [['@"npm" run deploy', 'npm', ['run', 'deploy']], ['@"databricks" workspace delete -r /x', 'databricks', ['workspace', 'delete', '-r', '/x']],
    ['@"cmd" /c del tools\\agent-hook.mjs', 'cmd', ['/c', 'del', 'tools\\agent-hook.mjs']], ['@"C:\\Windows\\System32\\cmd.exe" /c del x', 'cmd', ['/c', 'del', 'x']]]) {
    const command = first(text, 'cmd');
    assert.equal(command.program, program, `cmd: ${text}`);
    assert.deepEqual(command.args, args, `cmd: ${text}`);
  }
  assert.deepEqual(parseCommands('echo y & @"npm" run deploy', { shell: 'cmd' }).map(each => each.program), ['echo', 'npm']);
  // 改行が続く @" も cmd・bash では here-string ではない（引用符は次の " で閉じる）ので、閉じた後ろのコマンドを読む。
  assert.ok(parseCommands('echo @"\nx\n" & del y\n"@', { shell: 'cmd' }).some(each => each.program === 'del'));
  assert.ok(parseCommands('echo @"\nx\n" ; rm -rf y\n"@', { shell: 'bash' }).some(each => each.program === 'rm'));
  // bash では @npm という名前の 1 語のまま（行の残りを飲み込まない）。
  assert.deepEqual(first('@"npm" run deploy', 'bash').args, ['run', 'deploy']);
  // PowerShell の here-string は今までどおり本文を文字列として読む。
  const hereString = parseCommands('@"\nnpm run deploy\n"@ | Out-Null; Remove-Item z', { shell: 'powershell' }).map(each => each.program);
  assert.ok(!hereString.includes('npm'), hereString.join(','));
  assert.deepEqual(hereString.slice(-2), ['out-null', 'remove-item']);
});

// 外部プログラムの前置きの後ろの cd は外部コマンドとして探され、場所を動かさない（cd ではない）。
// PowerShell の Start-Job などの { } は、scope は親と同じまま、place だけ新しい範囲にする（中の Set-Location が外へ効かない）。
test('外部プログラムの前置きの後ろの cd の cdArguments は null、シェルの中で実行する前置きの cd は今までどおり', () => {
  const cdOf = (text, shell = 'bash') => cdArguments(parseCommands(text, { shell })[0], shell);
  for (const text of ['env cd x', 'nohup cd x', 'timeout 5 cd x', 'sudo cd x', 'sudo -u root cd x', 'nice -n 5 cd x', 'setsid cd x', 'stdbuf -o0 cd x', 'doas cd x', 'exec cd x',
    'xargs cd x', 'npx cd x', 'ionice -c 3 cd x', 'chrt 5 cd x', 'taskset 1 cd x', 'strace cd x', 'unbuffer cd x', 'uv run cd x', 'env FOO=1 cd x', 'builtin env cd x', 'env pushd x']) {
    assert.equal(cdOf(text), null, text);
  }
  for (const text of ['builtin cd x', 'command cd x', 'time cd x', '! cd x', 'FOO=1 cd x', 'if cd x']) assert.deepEqual(cdOf(text)?.args, ['x'], text);
  assert.deepEqual(cdOf('call cd x', 'cmd')?.args, ['x']);
  for (const text of ['& cd x', '. cd x', 'try cd x']) assert.deepEqual(cdOf(text, 'powershell')?.args, ['x'], text);
});

test('Start-Job・並列・遠隔の { } の中のコマンドは place が親と違い scope は同じ、ローカルの { } は place も同じ', () => {
  const inner = (text, program = 'set-location') => {
    const commands = parseCommands(text, { shell: 'powershell' });
    const found = commands.find(each => each.program === program), outer = commands.find(each => each.program === 'npm');
    assert.ok(found && outer, text);
    return { found, outer };
  };
  for (const runner of ['Start-Job', 'Start-ThreadJob', 'sajb', 'Start-Job -ScriptBlock', 'ForEach-Object -Parallel', '% -Pa', 'foreach -parallel', 'Invoke-Command -ComputerName s',
    'icm -Cn s', 'Invoke-Command -Session:$s', 'Invoke-Command -VMName v', 'Invoke-Command -ContainerId c', 'Invoke-Command -HostName h', 'Invoke-Command -AsJob']) {
    const { found, outer } = inner(`${runner} { Set-Location apps\\x }; npm run deploy`);
    assert.notEqual(found.place, outer.place, runner);
    assert.equal(found.scope, outer.scope, runner);
  }
  for (const runner of ['Invoke-Command', 'Invoke-Command -ScriptBlock', 'icm -Se $s', 'Invoke-Command -C s', 'ForEach-Object -P', 'ForEach-Object', '&', '.', 'if ($true)']) {
    const { found, outer } = inner(`${runner} { Set-Location apps\\x }; npm run deploy`);
    assert.equal(found.place, outer.place, runner);
    assert.equal(found.scope, outer.scope, runner);
  }
  // bash の { } は今までどおり同じ範囲（Start-Job は PowerShell でだけ読む）。
  const bash = parseCommands('Start-Job { cd x; }; npm run deploy');
  assert.equal(bash.find(each => each.program === 'cd').place, bash.find(each => each.program === 'npm').place);
  // -WorkingDirectory（前方一致 -Wo。-W は -WarningAction などと曖昧）は、ブロックの先頭に Set-Location -LiteralPath を合成する。
  for (const [text, args] of [['Start-Job { npm run deploy } -WorkingDirectory tools', ['-LiteralPath', 'tools']], ['Start-Job -Wo:apps\\x { npm run deploy }', ['-LiteralPath', 'apps\\x']],
    ["Start-ThreadJob { npm run deploy } -WorkingDirectory 'a b'", ['-LiteralPath', 'a b']], ['Start-Job { npm run deploy } -WorkingDirectory $d', ['-LiteralPath', '$d']]]) {
    const commands = parseCommands(text, { shell: 'powershell' }), cd = commands.find(each => each.program === 'set-location'), npm = commands.find(each => each.program === 'npm');
    assert.deepEqual(cd?.args, args, text);
    assert.equal(cd.place, npm.place, text);
  }
  for (const text of ['Start-Job { npm run deploy } -W tools', 'Start-Job { npm run deploy }']) {
    assert.equal(parseCommands(text, { shell: 'powershell' }).some(each => each.program === 'set-location'), false, text);
  }
});

// 同じジョブのコマンドの { }（-InitializationScript と ScriptBlock）は 1 つの place を共有し、InitializationScript を先に読む。
// -WorkingDirectory の合成は先に読む { } の先頭に 1 回だけ置く。同じ -Session の変数の Invoke-Command の { } はコマンドをまたいで place を共有する。
test('Start-Job の { } は place を共有して InitializationScript を先に読み、同じ -Session の { } は place を共有する', () => {
  const ps = text => parseCommands(text, { shell: 'powershell' });
  for (const text of ['Start-Job -InitializationScript { Set-Location a } -ScriptBlock { npm run deploy }', 'Start-ThreadJob { npm run deploy } -InitializationScript { Set-Location a }',
    'Start-Job { npm run deploy } { Set-Location a }', 'sajb -ScriptBlock { npm run deploy } -Init { Set-Location a }', 'Start-Job -Name n { npm run deploy } { Set-Location a }']) {
    const commands = ps(text), cd = commands.find(each => each.program === 'set-location'), npm = commands.find(each => each.program === 'npm');
    assert.equal(cd.place, npm.place, text);
    assert.ok(commands.indexOf(cd) < commands.indexOf(npm), text);
    assert.notEqual(cd.place, '0', text);
  }
  // Start-ThreadJob の -InitializationScript は位置を持たないので、2 番目の { } は書いた順のまま。
  const thread = ps('Start-ThreadJob { npm run deploy } { Set-Location a }');
  assert.ok(thread.findIndex(each => each.program === 'npm') < thread.findIndex(each => each.program === 'set-location'));
  // -WorkingDirectory は先に読む { } の先頭に 1 回だけ。
  const located = ps('Start-Job -ScriptBlock { npm run deploy } -InitializationScript { Set-Location a } -WorkingDirectory w').filter(each => each.program === 'set-location');
  assert.deepEqual(located.map(each => each.args), [['-LiteralPath', 'w'], ['a']]);
  // 同じ -Session の変数（大文字小文字は同じ）の { } は place を共有し、別の変数・ComputerName は共有しない。
  const places = text => ps(text).filter(each => each.program === 'set-location' || each.program === 'npm').map(each => each.place);
  for (const text of ['Invoke-Command -Session $s { Set-Location a }; icm -Session:$S { npm run deploy }', 'Invoke-Command $s { Set-Location a }; Invoke-Command -Session $s { npm run deploy }']) {
    const [first, second] = places(text);
    assert.equal(first, second, text);
    assert.notEqual(first, '0', text);
  }
  for (const text of ['Invoke-Command -Session $s { Set-Location a }; Invoke-Command -Session $t { npm run deploy }', 'Invoke-Command -ComputerName s { Set-Location a }; Invoke-Command -ComputerName s { npm run deploy }']) {
    const [first, second] = places(text);
    assert.notEqual(first, second, text);
  }
  // 遠隔の旗と位置の ComputerName の { } は place が親と違う。値を取る旗の値・曖昧な旗の後ろの語は位置引数と読まない。
  const inner = text => { const commands = ps(`${text}; npm run deploy`); return [commands.find(each => each.program === 'set-location').place, commands.find(each => each.program === 'npm').place]; };
  for (const runner of ['Invoke-Command -ConnectionUri http://x', 'icm -Uri http://x', 'icm -Cu http://x', 'Invoke-Command -VMId 1', 'Invoke-Command -VMGuid 1', 'Invoke-Command -SSHConnection $c',
    'Invoke-Command -InDisconnectedSession', 'Invoke-Command localhost', 'icm $s']) {
    const [found, outer] = inner(`${runner} { Set-Location a }`);
    assert.notEqual(found, outer, runner);
  }
  assert.notEqual(...inner('Invoke-Command -ScriptBlock { Set-Location a } localhost'));
  for (const text of ['Invoke-Command -ArgumentList a { Set-Location a }', 'Invoke-Command -ScriptBlock { Set-Location a } -ArgumentList a', 'Invoke-Command -NoNewScope { Set-Location a }',
    'Invoke-Command -C s { Set-Location a }', 'Invoke-Command { Set-Location a } a']) {
    assert.equal(...inner(text), text);
  }
});

// PowerShell の配列の部分式 @( … ) は、中身を今のシェルで実行する（Windows PowerShell 5.1 で観測）。
// 今までは @ を普通の文字として語に入れ、@(git が 1 語になって中を分解しなかった。
test('PowerShell の語の頭の @( … ) の中身をコマンドとして読み、語は ( … ) と同じグループの語にする', () => {
  const programs = text => parseCommands(text, { shell: 'powershell' }).map(each => `${each.program} ${each.args.join(' ')}`);
  for (const text of ['@(git push --force)', '@( git push --force )', '$x = @(git push --force)', 'Write-Output @(git push --force)', '@(@(git push --force))',
    '@(1; git push --force)', 'foo -x @(git push --force)', '@(Get-Item x | git push --force)']) {
    assert.ok(programs(text).includes('git push --force'), `powershell: ${text}: ${programs(text).join(' / ')}`);
  }
  // 引数の位置の @( … ) は ( … ) と同じ \u0001 の印の付いた語（@ を落とす）。
  const write = parseCommands('Write-Output @(git push --force)', { shell: 'powershell' }).find(each => each.program === 'write-output');
  assert.deepEqual(write.args, ['\u0001(git push --force)']);
  const group = parseCommands('Write-Output (git push --force)', { shell: 'powershell' }).find(each => each.program === 'write-output');
  assert.deepEqual(write.args, group.args);
});

test('スプラット（@args）・引用の中の @( … )・値だけの配列は今までどおりで、bash・cmd の @( は変えない', () => {
  const commands = (text, shell) => parseCommands(text, { shell }).map(each => ({ program: each.program, args: each.args }));
  assert.deepEqual(commands('git status @args', 'powershell'), [{ program: 'git', args: ['status', '@args'] }]);
  assert.deepEqual(commands('Get-ChildItem @splat', 'powershell'), [{ program: 'get-childitem', args: ['@splat'] }]);
  assert.deepEqual(commands('Write-Output "@(git push --force)"', 'powershell'), [{ program: 'write-output', args: ['@(git push --force)'] }]);
  assert.deepEqual(commands("Write-Output '@(git push --force)'", 'powershell'), [{ program: 'write-output', args: ['@(git push --force)'] }]);
  for (const text of ['$a = @(1, 2, 3)', '$a = @()', '@(Get-ChildItem apps)']) {
    assert.ok(!commands(text, 'powershell').some(each => /git|remove-item/.test(each.program)), text);
  }
  assert.deepEqual(commands('@(Get-ChildItem apps)', 'powershell'), [{ program: 'get-childitem', args: ['apps'] }]);
  // bash の extglob（rm @(x|y)）と、bash・cmd の @( は 1 つの語の一部のまま（修正前と同じ）。
  assert.deepEqual(commands('rm @(x|y)', 'bash'), [{ program: 'rm', args: ['@(x|y)'] }]);
  assert.deepEqual(commands('echo @(git push --force)', 'bash'), [{ program: 'echo', args: ['@(git', 'push', '--force'] }]);
  assert.deepEqual(commands('echo @(git push --force)', 'cmd'), [{ program: 'echo', args: ['@(git', 'push', '--force'] }]);
});
