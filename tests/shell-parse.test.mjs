// シェルの語のパスの正規化（tools/lib/shell-parse.mjs の shellPath・pathShell）。
// node の path に頼らない文字列の処理なので、どの OS でも同じ結果になる。POSIX の解決は path.posix で真似て確かめる
// （Windows の手元でも、Linux・macOS の PowerShell の穴を検出できる）。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { posix } from 'node:path';
import { bashPlace, cdArguments, cdTarget, cygdrivePath, descriptorAfter, fileVariableCount, locationValue, movesProcessDirectory, namesRelativeProvider, parseCommands, parseReadings, pathShell, pipeWriteUnreadable, pipelineWriteTargets, powershellFileAssigned, providerPath, respelledPaths, shellPath, shellPaths, stripLongPath } from '../tools/lib/shell-parse.mjs';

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
  // 「gci dist -Recurse | ri」は、この判定では何も決めない。hook の最終の判定は、フォルダーごとの削除（command-policy）で deny になる。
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

// ---- シェルごとの、同じ場所を指す別の書き方（providerPath・bashPlace・respelledPaths） ----
// 書かれたままの読み方（shellPath・shellPaths）は変えず、読み替えた読み方を別に返す。使う側（edit-records.mjs）が、書かれたままの読み方の判定に足す。

test('PowerShell の provider の表記（FileSystem::）は、表記を外した後のパスと、外した後が相対か（コマンドを始めた場所からも読むか）を返す', () => {
  // 絶対: ドライブからのパス・UNC・長いパスの前置き。provider の名前の大文字小文字は区別せず、Microsoft.PowerShell.Core\ を付けた形も同じ。
  for (const [value, path] of [
    ['FileSystem::C:\\work\\tools\\agent-hook.mjs', 'C:\\work\\tools\\agent-hook.mjs'],
    ['filesystem::c:/work/tools/agent-hook.mjs', 'c:/work/tools/agent-hook.mjs'],
    ['FILESYSTEM::\\\\server\\share\\x', '\\\\server\\share\\x'],
    ['FileSystem:://server/share/x', '//server/share/x'],
    ['FileSystem::\\\\?\\C:\\work\\x', '\\\\?\\C:\\work\\x'],
    ['Microsoft.PowerShell.Core\\FileSystem::C:\\work\\x', 'C:\\work\\x'],
    ['microsoft.powershell.core\\filesystem::C:\\work\\x', 'C:\\work\\x'],
  ]) for (const platform of ['win32', 'linux']) assert.deepEqual(providerPath(value, platform), { path, relative: false }, `${platform}: ${value}`);
  // 相対: 外した後が相対のパス・ドライブだけのパス（C:x）・空。表記は 1 つだけ外す（2 つ重ねた形の 2 つ目はパスの一部）。
  for (const [value, path] of [
    ['FileSystem::tools\\agent-hook.mjs', 'tools\\agent-hook.mjs'],
    ['FileSystem::.\\tools\\agent-hook.mjs', '.\\tools\\agent-hook.mjs'],
    ['FileSystem::..\\x', '..\\x'],
    ['FileSystem::.', '.'],
    ['FileSystem::', ''],
    ['FileSystem::C:tools\\x', 'C:tools\\x'],
    ['Microsoft.PowerShell.Core\\FileSystem::tools/x', 'tools/x'],
    ['FileSystem::FileSystem::tools\\x', 'FileSystem::tools\\x'],
  ]) for (const platform of ['win32', 'linux']) assert.deepEqual(providerPath(value, platform), { path, relative: true }, `${platform}: ${value}`);
  // 区切り 1 つで始まるパスは、win32 では始めた場所のドライブの根（相対に数える）、ほかの OS では絶対。
  for (const [value, path] of [['FileSystem::\\tools\\x', '\\tools\\x'], ['FileSystem::/home/a/x', '/home/a/x']]) {
    assert.deepEqual(providerPath(value, 'win32'), { path, relative: true }, value);
    assert.deepEqual(providerPath(value, 'linux'), { path, relative: false }, value);
  }
  // 引用符が残っていても内側の先頭を見て、引用符は残す（stripLongPath と同じ）。
  assert.deepEqual(providerPath("'FileSystem::tools\\x'", 'win32'), { path: "'tools\\x'", relative: true });
  assert.deepEqual(providerPath('"FileSystem::C:\\x"', 'win32'), { path: '"C:\\x"', relative: false });
  // この表記で始まらない語（ほかの provider・途中にある形・旗に付けた形・: が 1 つ）は null。旗に付けた値（-Path:FileSystem::x）は使う側が分けて渡す。
  for (const value of ['tools\\x', 'C:\\x', 'Variable::x', 'Env::PATH', 'Registry::HKLM\\x', 'Core\\FileSystem::x', 'xFileSystem::x', 'a\\FileSystem::x', '-Path:FileSystem::x',
    'FileSystem:x', 'FileSystem', '', undefined, null]) {
    for (const platform of ['win32', 'linux']) assert.equal(providerPath(value, platform), null, `${platform}: ${value}`);
  }
});

test('bash の ~+・/proc/self/cwd は今の場所、/proc/self/root・/proc/cygdrive（win32）は根として、字の上で直してから読み替える', () => {
  const read = (value, platform) => bashPlace(value, platform);
  for (const platform of ['win32', 'linux']) {
    // 今の場所（./ で始まる。今の場所そのものは .）。末尾の / は残す。
    for (const [value, path] of [['~+', '.'], ['~+/', '.'], ['~+/tools/agent-hook.mjs', './tools/agent-hook.mjs'], ['~+/tools/', './tools/'], ['~+/../x', './../x'], ['~+/./a//b', './a/b'],
      ['/proc/self/cwd', '.'], ['/proc/self/cwd/', '.'], ['/proc/self/cwd/tools/agent-hook.mjs', './tools/agent-hook.mjs'], ['/proc/self/cwd/tools/', './tools/'],
      ['/proc/self/cwd/../x', './../x'], ['/proc/self/cwd/tools/../src/a.txt', './src/a.txt'],
      // 区切りの重なり・.・.. を片付けてから /proc を読む。リンクの後ろの .. は、行き先（今の場所）の親。
      ['/proc//self/./cwd/x', './x'], ['///proc/self/cwd/x', './x'], ['/usr/../proc/self/cwd/x', './x'], ['/proc/self/../self/cwd/x', './x'], ['/../proc/self/cwd/x', './x'],
      ['/proc/self/root/proc/self/cwd/x', './x'], ['/proc/self/root/../proc/self/cwd/x', './x'],
      // 相対のパスは、.. が 1 つでもあれば根に届いたものとして読む（段の数は数えない）。
      ['../proc/self/cwd/x', './x'], ['../../../proc/self/cwd/tools/x', './tools/x'], ['a/../../proc/self/cwd/x', './x'], ['~+/../proc/self/cwd/x', './x']]) {
      assert.deepEqual(read(value, platform), { path, unplaced: false }, `${platform}: ${value}`);
    }
    // 根（/ で始まる）。根より上は根のまま。
    for (const [value, path] of [['/proc/self/root', '/'], ['/proc/self/root/', '/'], ['/proc/self/root/c/work/x', '/c/work/x'], ['/proc/self/root/etc/', '/etc/'],
      ['/proc/self/root/..', '/'], ['/proc/self/root/../c/x', '/c/x'], ['/proc/self/root/proc/self/root/c/x', '/c/x'], ['../proc/self/root/c/x', '/c/x']]) {
      assert.deepEqual(read(value, platform), { path, unplaced: false }, `${platform}: ${value}`);
    }
    // 読み替える所が無い語（今までの読み方だけ）: 自分のホームの ~、~ の後ろが名前でも数字でもない形、語の途中の ~+、.. の無い相対の proc、
    // 先頭がちょうど 2 つの /（UNC）、大文字の /PROC、隣の proc という名前のフォルダー、proc の字を含むだけの名前。
    for (const value of ['~', '~/x', '~$USER/x', '~+foo/x', '~-foo/x', 'a~+/x', 'x/~+/y', 'src/a.txt', '/dev/null', '/tmp/process.log', 'proc/self/cwd/x', './proc/self/cwd/x',
      'src/proc/self/cwd/x', '//proc/self/cwd/x', '/PROC/self/cwd/x', '../proc/data.txt', '../process/x', '\\proc\\self\\cwd\\x', '', undefined, null]) {
      assert.deepEqual(read(value, platform), { path: null, unplaced: false }, `${platform}: ${value}`);
    }
    // 場所が決まらない書き方: 1 つ前の場所・場所のスタック・ほかの利用者のホーム、/proc/ の下で今の場所・根に読み替えられない場所
    // （名前の大文字小文字は区別する。相対のパスは .. の後ろが proc/数字・proc/self・proc/thread-self・proc/cygdrive の時だけ）。
    for (const value of ['~-', '~-/tools/agent-hook.mjs', '~-1', '~+1', '~+0/x', '~2', '~0', '~root', '~root/.bashrc', '~some.user/x', '~_x',
      '/proc', '/proc/', '/proc/1/cwd/x', '/proc/self', '/proc/self/fd/3', '/proc/self/environ', '/proc/sys/vm/drop_caches', '/proc/thread-self/cwd/x', '/proc/self/cwdx/y',
      '/proc/SELF/cwd/x', '/proc/self/CWD/x', '/c/../proc/1/cwd/x', '/proc/self/root/proc/1/cwd/x', '/proc/self/cwd/../../proc/1/cwd/x',
      '../proc/1/cwd/x', '../../proc/self/fd/1', '../proc/self', '../proc/thread-self/x']) {
      assert.deepEqual(read(value, platform), { path: null, unplaced: true }, `${platform}: ${value}`);
    }
  }
  // /proc/cygdrive は win32（Git Bash・Cygwin）だけ根として読む。ほかの OS では /proc/ の下の決まらない場所。
  for (const [value, path] of [['/proc/cygdrive', '/'], ['/proc/cygdrive/c/work/x', '/c/work/x'], ['/proc/cygdrive/cygdrive/c/x', '/cygdrive/c/x'], ['../proc/cygdrive/c/x', '/c/x'],
    ['/proc/self/root/proc/cygdrive/c/x', '/c/x']]) {
    assert.deepEqual(read(value, 'win32'), { path, unplaced: false }, value);
    assert.deepEqual(read(value, 'linux'), { path: null, unplaced: true }, value);
  }
  // win32 の bash は、/ で始まるパスの中の \ も区切りとして読む。ほかの OS では \ は名前の字（/proc/self の下の決まらない場所）。
  for (const [value, path] of [['/proc/self/cwd\\tools\\x', './tools/x'], ['/proc/self/root\\c\\x', '/c/x']]) {
    assert.deepEqual(read(value, 'win32'), { path, unplaced: false }, value);
    assert.deepEqual(read(value, 'linux'), { path: null, unplaced: true }, value);
  }
  // 最初の区切りの後ろがすぐ \ の形は、ほかの OS では根の下の proc\self\cwd\x という名前（/proc の下ではない）。
  assert.deepEqual(read('/proc\\self\\cwd\\x', 'win32'), { path: './x', unplaced: false });
  assert.deepEqual(read('/proc\\self\\cwd\\x', 'linux'), { path: null, unplaced: false });
});

test('読み替えた読み方（respelledPaths）は、引数を読むシェルごとに、書かれたままの読み方を含めずに返す（読み替える所が無ければ空）', () => {
  // PowerShell: provider の表記だけ。外した後が相対なら start（コマンドを始めた場所からも読む）。bash の書き方は読み替えない。
  assert.deepEqual(respelledPaths('FileSystem::tools\\agent-hook.mjs', 'powershell', 'win32'), [{ path: 'tools\\agent-hook.mjs', start: true }]);
  assert.deepEqual(respelledPaths('FileSystem::C:\\work\\x', 'powershell', 'win32'), [{ path: 'C:\\work\\x', start: false }]);
  assert.deepEqual(respelledPaths("'FileSystem::tools\\x'", 'powershell', 'win32'), [{ path: "'tools\\x'", start: true }]);
  assert.deepEqual(respelledPaths('FileSystem::/home/a/x', 'powershell', 'linux'), [{ path: '/home/a/x', start: false }]);
  for (const value of ['~+/tools/x', '/proc/self/cwd/tools/x', '/proc/1/cwd/x', '~-/x', 'tools\\x', 'Variable::x', '']) assert.deepEqual(respelledPaths(value, 'powershell', 'win32'), [], value);
  // bash（と未知のシェル）: ~+・/proc の形だけ。start は付かない。場所が決まらない書き方は読み替えない（関門が印にする）。provider の表記は読まない。
  for (const shell of ['bash', undefined, 'zsh']) {
    assert.deepEqual(respelledPaths('~+/tools/x', shell, 'win32'), [{ path: './tools/x', start: false }], String(shell));
    assert.deepEqual(respelledPaths('/proc/self/cwd', shell, 'linux'), [{ path: '.', start: false }], String(shell));
    assert.deepEqual(respelledPaths('/proc/self/root/c/work/x', shell, 'win32'), [{ path: '/c/work/x', start: false }], String(shell));
    assert.deepEqual(respelledPaths('/proc/cygdrive/c/work/x', shell, 'win32'), [{ path: '/c/work/x', start: false }], String(shell));
    for (const value of ['/proc/cygdrive/c/work/x', '~-/x', '~root/x', '/proc/1/cwd/x', 'FileSystem::tools/x', 'src/a.txt', '~/x', '']) assert.deepEqual(respelledPaths(value, shell, 'linux'), [], `${shell}: ${value}`);
  }
  // cmd には、この類の書き方が無い。
  for (const value of ['FileSystem::tools\\x', '~+\\x', '/proc/self/cwd/x']) assert.deepEqual(respelledPaths(value, 'cmd', 'win32'), [], value);
});

// ---- bash の >& 語と、PowerShell の変数の書き方の代入 ----
// 区切りが 1 つの入力の、プログラムのある要素（代入先だけの要素を除く）。
const plainEntries = (text, shell) => parseCommands(text, { shell }).filter(command => !command.assigned);
const redirectsOf = (text, shell) => plainEntries(text, shell).flatMap(command => command.redirects);
// PowerShell の、名前がファイルの場所の変数への代入の代入先（代入先だけの要素の redirects）。options は parseCommands に渡す（既定は PowerShell の読み方）。
const assignedOf = (text, options = { shell: 'powershell' }) => parseCommands(text, options).filter(command => command.assigned).flatMap(command => command.redirects);

test('bash の >& の後ろの語は、複製・閉じる形（数字・数字と -・- だけ）でなければリダイレクトの書込み先に数える（今までの語の並びは変えない）', () => {
  // [入力, 書込み先, 引数（今までの読み方のまま）]。
  for (const [text, redirects, args] of [
    ['echo x >& tools/agent-hook.mjs', ['tools/agent-hook.mjs'], ['x', '&', 'tools/agent-hook.mjs']],
    ['echo x >&AGENTS.md', ['AGENTS.md'], ['x', '&AGENTS.md']],
    ['echo x 1>& out.txt', ['out.txt'], ['x', '&', 'out.txt']],
    ['echo x >& out.txt 2>&1', ['out.txt'], ['x', '&', 'out.txt']],
    ['cat <<EOF >& out.txt\nbody\nEOF', ['out.txt'], ['&', 'out.txt']],
    ['echo a>&b', ['b'], ['a', '&b']],
    // 引用符と逃がしは外した値。行き先が変数の時は、普通のリダイレクトの行き先が変数の時と同じく、書かれたままの語。
    ["echo x >&'a b.txt'", ['a b.txt'], ['x', '&a b.txt']], ['echo x >& "out.txt"', ['out.txt'], ['x', '&', 'out.txt']],
    ['echo x >& $f', ['$f'], ['x', '&', '$f']], ['echo x >&$fd', ['$fd'], ['x', '&$fd']], ['echo x >& "$f"', ['$f'], ['x', '&', '$f']],
    // 数字で始まっても、数字だけでない語はファイル（bash 5.2 は 2x・2y・2z というファイルに書く）。
    ['echo x >&2x', ['2x'], ['x', 'x']], ['echo x >&2"y"', ['2y'], ['x', 'y']], ['echo x >&2/../tools/agent-hook.mjs', ['2/../tools/agent-hook.mjs'], ['x', '/../tools/agent-hook.mjs']],
    // bash では失敗する形・閉じると読む形も、止める側に倒してファイルと読む。
    ['echo x 2>& out.txt', ['out.txt'], ['x', '&', 'out.txt']], ['echo x >>& out.txt', ['out.txt'], ['x', '&', 'out.txt']], ['echo x >&-x', ['-x'], ['x', 'x']], ['echo 2>&1x', ['1x'], ['x']],
    // 2 つ以上と、普通のリダイレクトとの並び（書かれた順）。
    ['echo x >& a >& b', ['a', 'b'], ['x', '&', 'a', '&', 'b']], ['echo x > a >& b 2> c', ['a', 'b', 'c'], ['x', '&', 'b']], ['echo x >&a.txt>&2', ['a.txt'], ['x', '&a.txt']],
  ]) {
    for (const shell of ['bash', undefined, 'zsh']) {
      const [command] = plainEntries(text, shell);
      assert.deepEqual(command.redirects, redirects, `${shell}: ${text}`);
      assert.deepEqual(command.args, args, `${shell}: ${text}（引数は今までどおり）`);
      assert.equal(command.program, text.startsWith('cat') ? 'cat' : 'echo', `${shell}: ${text}`);
    }
  }
  // exec >& ファイル、先頭の >& ファイル、代入の後ろの >& ファイル。
  for (const text of ['exec >& out.txt', '>& out.txt echo x', 'A=1 >& out.txt', '{ echo x; } >& out.txt', '( echo x ) >& out.txt']) assert.ok(redirectsOf(text, 'bash').includes('out.txt'), text);
  // 複製・閉じる形は書込み先ではない（今までどおり）。
  for (const text of ['echo x >&2', 'echo x >& 2', 'echo x 2>&1', 'echo x 1>&2', 'echo x >&-', 'echo x 2>&-', 'echo x >&2-', 'echo x >&"2"', "echo x >&'2'", 'echo x >&2 y', 'ls >&2; echo ok', 'echo x >&2\\\n&& echo ok']) {
    assert.deepEqual(redirectsOf(text, 'bash'), [], text);
  }
  assert.deepEqual(redirectsOf('cmd > out.txt 2>&1', 'bash'), ['out.txt']);
  assert.deepEqual(redirectsOf('echo x >&2>out.txt', 'bash'), ['out.txt']);
  // 書いたままの値（\ を残す）も同じ切れ目で持つ。\ の無い区切りでは同じ配列のまま。
  const [escaped] = plainEntries('echo x >&\\2z', 'bash');
  assert.deepEqual(escaped.redirects, ['2z']);
  assert.deepEqual(escaped.written.redirects, ['\\2z']);
  const [plain] = plainEntries('echo x >& out.txt', 'bash');
  assert.equal(plain.written.redirects, plain.redirects);
  // PowerShell・cmd の >& は今までどおり（書込み先に数えない）。
  for (const shell of ['powershell', 'cmd']) {
    for (const text of ['echo x >& out.txt', 'echo x >&out.txt', 'echo x 2>&1', 'echo x >&2x']) assert.deepEqual(redirectsOf(text, shell), [], `${shell}: ${text}`);
  }
});

test('PowerShell の、名前がファイルの場所の変数への代入は、代入先の名前を書込み先に持つ要素として返す（語の読み方は変えない）', () => {
  const file = 'C:\\w\\tools\\agent-hook.mjs';
  // 代入の演算子・前後の ++ と --・[型] の前置き・連ね・ブロックとかっこと $( ) の中。
  for (const text of [`\${${file}} = 'x'`, `\${${file}}='x'`, `\${${file}} += 'x'`, `\${${file}} -= 1`, `\${${file}} *= 2`, `\${${file}} /= 2`, `\${${file}} %= 2`, `\${${file}} ??= 'x'`,
    `\${${file}}++`, `\${${file}}--`, `\${${file}} ++`, `++\${${file}}`, `--\${${file}}`, `-- \${${file}}`, `\${${file}} = $null`,
    `[string]\${${file}} = 'x'`, `[int[]] \${${file}} = 1, 2`, `$a = \${${file}} = 'x'`, `$env:FOO = \${${file}} = 'x'`, `\${${file}} = git status`, `\${${file}} = 'x' > $null`,
    `if ($true) { \${${file}} = 'x' }`, `& { param($p) \${${file}} = $p } 'x'`, `1 | ForEach-Object { \${${file}} = $_ }`, `if (\${${file}} = 'x') { }`, `&{\${${file}}='x'}`,
    `$x = $(\${${file}} = 'x')`, `$x = "$(\${${file}} = 'x')"`, `$x = @(\${${file}} = 'x')`, `Write-Output (\${${file}} = 'x')`,
    // 行の継続・ブロックのコメント・改行でない空白（NBSP・U+0085）を挟んだ形。
    `\${${file}} \`\n = 'x'`, `\${${file}} <# c #> = 'x'`, `\${${file}}\u00a0= 'x'`, `\${${file}}\u0085= 'x'`,
    // 並べた代入・かっこで囲んだ左辺・foreach。
    `$null, \${${file}} = 1, 'x'`, `\${${file}}, $b = 'x', 2`, `$a,\${${file}},$b = 1, 2, 3`, `$a, [string]\${${file}} = 1, 'x'`, `(\${${file}}) = 'x'`, `((\${${file}})) = 'x'`, `($a, \${${file}}) = 1, 'x'`,
    `foreach (\${${file}} in 1..2) { }`, `foreach(\${${file}} in 1..2){}`,
    // かっこで囲んだ変数の後ろと前の ++・--（Windows PowerShell 5.1 で、ファイルが無い時に 1・-1 を書く事を確かめた）。
    `(\${${file}})++`, `(\${${file}}) ++`, `(\${${file}})--`, `((\${${file}}))++`, `( \${${file}} )++`, `[int](\${${file}})++`, `++(\${${file}})`, `++ (\${${file}})`, `--(\${${file}})`, `-- ( \${${file}} )`, `++((\${${file}}))`,
    `$x = 1 + (\${${file}})++`, `$x = (\${${file}}++)`, `$x = (++\${${file}})`, `(\${${file}}) += 'x'`]) {
    assert.deepEqual(assignedOf(text), [file], text);
  }
  // 名前: ドライブ相対（今の場所から読む）、波かっこの無い形、provider の表記、長いパスの前置き、空白を含む名前、` の逃がし（次の 1 文字。`n・`t は制御文字）。
  for (const [text, names] of [
    ["${C:tools\\agent-hook.mjs} = 'x'", ['C:tools\\agent-hook.mjs']], ["$C:config = 'x'", ['C:config']], ["$c:config += 'x'", ['c:config']], ['$C:config++', ['C:config']],
    ["$C:config:s = 'x'", ['C:config:s']], ["${C:\\w\\a.txt:s} = 'x'", ['C:\\w\\a.txt:s']],
    ["${FileSystem::C:\\w\\a.txt} = 'x'", ['FileSystem::C:\\w\\a.txt']], ["${filesystem::tools\\a.txt} = 'x'", ['filesystem::tools\\a.txt']],
    ["${Microsoft.PowerShell.Core\\FileSystem::C:\\w\\.git\\config} = 'x'", ['Microsoft.PowerShell.Core\\FileSystem::C:\\w\\.git\\config']],
    ["${\\\\?\\C:\\w\\a.txt} = 'x'", ['\\\\?\\C:\\w\\a.txt']], ["${\\\\.\\C:\\w\\a.txt} = 'x'", ['\\\\.\\C:\\w\\a.txt']], ["${FileSystem::\\\\?\\C:\\w\\a.txt} = 'x'", ['FileSystem::\\\\?\\C:\\w\\a.txt']],
    ["${C:\\w\\my file.txt} = 'x'", ['C:\\w\\my file.txt']], ["${C:\\w\\to`ols\\a.txt} = 'x'", ['C:\\w\\tools\\a.txt']], ["${C:\\w\\a`}b.txt} = 'x'", ['C:\\w\\a}b.txt']], ["${C:\\w\\a`tb} = 'x'", ['C:\\w\\a\tb']],
    // 1 つの区切りに 2 つ以上（連ね・並び）。同じ名前は 1 回。
    ['$C:a = $C:b = 1', ['C:a', 'C:b']], ['${C:a},${C:b},${C:c} = 1,2,3', ['C:a', 'C:b', 'C:c']], ['$C:a = 1; $C:b++; $C:a = 2', ['C:a', 'C:b', 'C:a']], ['$C:a, $C:a = 1, 2', ['C:a']],
    // 並びの中の、メンバー・添字の付いた変数とファイルでない変数は代入先に数えない。
    ['$x, ${C:\\w\\a.txt}.Length, ${C:\\w\\b.txt} = 1, 2, 3', ['C:\\w\\b.txt']], ['$env:A, $C:b = 1, 2', ['C:b']],
  ]) {
    assert.deepEqual(assignedOf(text).sort(), [...names].sort(), text);
  }
  // 代入先に数えない: 読むだけの形、メンバー・添字への代入、ファイルでない物（名前の前置きが 2 文字以上・前置きなし・先頭が空白）、引用の中、比べる・計算する形。
  for (const text of [`$x = \${${file}}`, `if (\${${file}} -eq 1) { }`, `\${${file}}.Length = 5`, `(\${${file}}).Length = 5`, `\${${file}}[0] = 1`, `\${${file}}::x = 1`, `Get-Content \${${file}}`, `\${${file}} | Out-Null`, `\${${file}}`,
    `$x = \${${file}} -replace 'x', 'y'`, `$x = \${${file}} - 1`, `$x = \${${file}} -1`, `$x = \${${file}} + 1`, `$x = \${${file}} * 2`, `$x = \${${file}} / 2`, `$x = \${${file}} % 2`, `$x = \${${file}} ?? 2`, `$x = \${${file}} -ne 1`,
    "$env:FOO = 'x'", "${env:FOO} = 'x'", "${global:x} = 'tools\\agent-hook.mjs'", "${function:f} = { 1 }", '$script:C:x = 1', `\${global:${file}} = 1`, `\${ ${file}} = 1`, '$x = 1', '$total += 1', '$i++', '$a, $b = 1, 2',
    '$C:a.txt = 1', '$C:a::b = 1', '$C: = 1', '$CC:a = 1', `Write-Output "\${${file}} = 5"`, `Write-Output '\${${file}} = 5'`, `\`\${${file}} = 5`, `\${${file}`,
    // かっこで囲んだ変数を読むだけの形（メンバーの ++、比べる・計算する形、引数、前の文の ++）。
    `(\${${file}}).Length++`, `(\${${file}})[0]++`, `Write-Output (\${${file}})`, `$n = (\${${file}}).Length`, `if ((\${${file}}) -eq 1) { }`, `$x = (\${${file}}) -replace 'a', 'b'`, `$x = (\${${file}}) - 1`,
    `$x = 1 + (\${${file}})`, `$x = - (\${${file}})`, `$i++; (\${${file}})`, `$x = @(\${${file}})`, `$x = $(\${${file}})`]) {
    assert.deepEqual(assignedOf(text), [], text);
  }
  // PowerShell の読み方の時だけ（bash・cmd の ${…} = は今までどおり）。bash から起こした PowerShell の文字列の中は、PowerShell の読み方で読む。
  for (const options of [{ shell: 'bash' }, { shell: 'cmd' }, {}]) assert.deepEqual(assignedOf(`\${${file}} = 1`, options), [], JSON.stringify(options));
  assert.deepEqual(assignedOf(`pwsh -Command '\${${file}} = 1'`, { shell: 'bash' }), [file]);
  assert.deepEqual(assignedOf(`powershell -Command "\\\${C:/w/tools/agent-hook.mjs} = 1"`, { shell: 'bash' }), ['C:/w/tools/agent-hook.mjs']);
  // 代入先だけの要素の形: プログラム・引数・元の文字列は無く、書込み先（redirects）だけを持つ。書いたままの値も同じ配列。場所の範囲はその区切りと同じ。
  const commands = parseCommands(`\${${file}} = 'x'`, { shell: 'powershell' });
  assert.equal(commands.length, 2);
  const [first, target] = commands;
  assert.deepEqual([first.program, first.args, first.redirects, first.assigned], ['agent-hook.mjs}', ['=', 'x'], [], undefined], '語の読み方は今までどおり');
  assert.deepEqual([target.program, target.raw, target.args, target.text, target.heredoc, target.pipedFrom, target.shell, target.place, target.scope, target.nested, target.outOfShell], ['', '', [], '', '', null, 'powershell', first.place, first.scope, false, false]);
  assert.equal(target.written.redirects, target.redirects);
  assert.equal(target.written.args, target.args);
  // 代入先だけの要素は、その区切りのコマンドの後ろに置く（右側が先に実行されるので、右側の Set-Location の後の場所で読む）。
  assert.deepEqual(parseCommands('$C:config = Set-Location .git -PassThru', { shell: 'powershell' }).map(command => [command.program, command.redirects]), [['set-location', []], ['', ['C:config']]]);
  assert.deepEqual(parseCommands("Set-Location .git; $C:config = 'x'", { shell: 'powershell' }).map(command => [command.program, command.redirects]), [['set-location', []], ['x', []], ['', ['C:config']]]);
  // 以降に効く代入として落とす区切り（$env:X = …）でも、代入先は残す。
  assert.deepEqual(parseCommands(`$env:FOO = \${${file}} = 'x'`, { shell: 'powershell' }).map(command => [command.program, command.redirects]), [['', [file]]]);
  // ブロックの中の代入先は、ブロックの場所の範囲で読む。
  const inBlock = parseCommands(`if ($true) { Set-Location tools; \${C:a.txt} = 'x' }`, { shell: 'powershell' });
  const moved = inBlock.find(command => command.program === 'set-location'), written = inBlock.find(command => command.assigned);
  assert.equal(written.place, moved.place);
  assert.equal(written.nested, true);
});

test('読み分けをしない走査（powershellFileAssigned・fileVariableCount・descriptorAfter）は、関門と見積もりが使う形で読む', () => {
  // 名前がファイルの場所の変数への代入の形があるか（引用符の中も読む）。
  for (const text of ["${C:\\w\\tools\\a.txt} = 'x'", '$C:a += 1', '$C:a++', '++$C:a', '$x, $C:a = 1, 2', '($C:a) = 1', 'foreach ($C:a in 1..2) { }', "${FileSystem::tools\\a.txt} = 'x'", "${\\\\?\\C:\\w\\a.txt} = 'x'",
    'write-output "${C:\\w\\a.txt} = 5"', "pwsh -command '${c:\\w\\a.txt} = 1'", '$x = 1; ${c:a}=2',
    // かっこで囲んだ変数の後ろと前の ++・--。
    '($C:a)++', '(${C:\\w\\a.txt}) --', '(($C:a))++', '[int]($C:a)++', '++($C:a)', '-- (${C:\\w\\a.txt})', '++(($C:a))']) {
    assert.equal(powershellFileAssigned(text), true, text);
  }
  for (const text of ['$x = ${C:\\w\\a.txt}', '$env:FOO = 1', '${env:FOO} = 1', '${global:x} = 1', '$x = 1', '$i++', '$C:a.txt = 1', '${C:\\w\\a.txt}.Length = 5', '${C:\\w\\a.txt}[0] = 1', 'if (${C:\\w\\a.txt} -eq 1) { }',
    'echo "$HOME" = x', '[ ${count} = 0 ]', 'echo ${PATH:-x} = 1', 'echo $1 = $2', 'echo x > out.txt', '${C:\\w\\a.txt = 1', '${\\\\server\\share\\a.txt} = 1', '', null, undefined,
    '($C:a).Length++', '(${C:\\w\\a.txt}) -replace 1, 2', 'write-output ($C:a)', '$x = 1 + ($C:a)', '$i++; ($C:a)', '($env:FOO)++', '++($x)']) {
    assert.equal(powershellFileAssigned(text), false, String(text));
  }
  // 引用符の中か、ほかの語の名前の中かは読み分けない: 引用の中の ${ から始まる語の中にある代入も、` で逃がした $ も、当てる側に倒す
  // （細かい判定が引用符の境目を読み違える書き方で、関門の語が抜けないようにする）。
  for (const text of ["'${'; ${C:\\w\\tools\\a.txt} = 'x'; '}'", "${C:\\it's}; $y = '${'; ${C:\\w\\tools\\a.txt} = 'v'; '}'", "${x${C:\\w\\tools\\a.txt} = 'x'", "`${C:\\w\\a.txt} = 1", "${x`${C:\\w\\a.txt} = 1"]) {
    assert.equal(powershellFileAssigned(text), true, text);
  }
  // 名前がファイルの場所の変数の語の数（代入かどうかは見ない。1 語にいくつ書かれていても、ほかの語の名前の中にあっても数える）。
  for (const [text, count] of [['${C:a},${C:b},${C:c}=1,2,3', 3], ['$C:a,$C:b=1,2', 2], ['$C:a=$C:b=$C:c=1', 3], ["${C:\\w\\a.txt}", 1], ['"${C:a} ${C:b}"', 2], ['${FileSystem::a}${\\\\?\\C:\\b}', 2],
    ['${C:a${C:b${C:c}', 3], ['${x$C:a${C:b}', 2], ['${`C`:a}', 1], ['${\\\\server\\share\\a}', 0], ['${\\\\server\\share\\a:s}', 1],
    ['$x,$env:A,${global:b},$i', 0], ['$C:', 0], ['${C:a', 0], ['${C:a},${C:b', 1], ['${C:a`}', 0], ['plain', 0], ['', 0], [undefined, 0]]) {
    assert.equal(fileVariableCount(text), count, String(text));
  }
  // >& の後ろ（& の次の位置から）が、複製・閉じる形か。
  const after = text => descriptorAfter(text, text.indexOf('>&') + 2);
  for (const text of ['>&2', '>& 2', '>&10', '>&-', '>&2-', '>&2 x', '>&2;x', '>&2|x', '>&2)', '>&2>x', '>&2<x', '>&2&', 'bash -c "ls >&2"', "bash -c 'ls >&2'", 'echo `ls >&2`', '>&2\\\n && x', '>&1\\\r\n0 x', '>& \t2']) assert.equal(after(text), true, JSON.stringify(text));
  for (const text of ['>&x', '>& out.txt', '>&$fd', '>& "$f"', '>&2x', '>&2"y"', '>&-x', '>&"2"', '>&2/../x', '>&', '>& ', '>&;']) assert.equal(after(text), false, JSON.stringify(text));
});

test('PowerShell の変数の書き方の代入の読み取りは、変数の語・かっこ・並び・閉じない波かっこを繰り返した長い入力でも線形の時間（2 乗にならない）', () => {
  const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  // 同期の処理なので、このプロセスの CPU 時間（user＋system）で測る（他のプロセスの負荷では膨らまない）。上限を超えた時だけ 3 回まで測り直し、速い回で比べる。
  const LIMIT_MS = 400;
  const cpuOf = run => {
    let best = Infinity;
    for (let round = 0; round < 3 && !(best < LIMIT_MS); round += 1) {
      const started = process.cpuUsage();
      run();
      const used = process.cpuUsage(started);
      best = Math.min(best, (used.user + used.system) / 1000);
    }
    return best;
  };
  // 位置ごとに後ろを読み直す読み方では 2 乗になる形: 代入に届かない長い並び・閉じない波かっこ・かっこと添字と [型] の並び・前後の ++・空白の並び。
  const CLOSED = ['$C:a,', '$C:a, ', '${C:a},', '(${C:a}),', '($C:a) ', '$C:a[0],', '$C:a ,[int]', '++$C:a ', '$C:a ++ ', '${C:a}.b,', '$C:a,[x]', '(($C:a,', '$C:a = ', '$C:a\u0085', '$C:a,((((', '$C:a,[a][b]',
    '${C:a}[$C:b],', '$C:a,[$C:b,]', '$C:a ) ', '$C:a\t\t', '$x,', '-- $x ', '($C:a)++ ', '++($C:a) ', '(($C:a))', '( ( $C:a ) ) ', '$C:a)))) ', '(((($C:a '];
  const OPEN = ['${C:a', '${C:`}', '${x', '$C:a,${C:b'];
  // 関門と見積もりが使う走査（1 回の走査。線形なら 20 万字で数ミリ秒〜十数ミリ秒、2 乗なら数秒〜数十秒）。
  for (const unit of [...CLOSED, ...OPEN]) {
    const text = fill(unit, 200000);
    const best = cpuOf(() => { powershellFileAssigned(text); fileVariableCount(text); });
    assert.ok(best < LIMIT_MS, `走査 ${JSON.stringify(unit)}: CPU 時間 ${best.toFixed(0)} ms`);
  }
  // 繰り返しでない形: 同じ } で閉じる語が 3 万個と後ろの長い空白、かっこの並びと最後の } で閉じる語、代入に届かない長い並びの先の閉じない ${、` の長い並び。
  const SPECIAL = [
    [`\${${'${C:a'.repeat(30000)}}${' '.repeat(20000)}x`, 30000], [`${'(${C:a) x; '.repeat(15000)}}`, 15000], [`${'$C:a,'.repeat(30000)}\${C:b`, 30000],
    [`${'`'.repeat(100001)}\${C:a}${'`'.repeat(100000)}x`, 1], [`\${C:a${'`}'.repeat(60000)}`, 0], [`${'$C:a ,[int]'.repeat(15000)} x`, 15000],
    // 長い開きかっこの並びの後ろの語と、語の後ろの長い閉じかっこ・空白の並び（++・-- に届かない）。
    [`x${'('.repeat(100000)}$C:a${')'.repeat(100000)}x`, 1], [`${'( '.repeat(50000)}\${C:a}${') '.repeat(50000)}-x`, 1], [`${'$C:a)'.repeat(20000)}${' )'.repeat(50000)}+x`, 20000],
  ];
  for (const [text, count] of SPECIAL) {
    let counted = -1, assigned = null;
    const best = cpuOf(() => { assigned = powershellFileAssigned(text); counted = fileVariableCount(text); });
    assert.ok(best < LIMIT_MS, `走査 ${JSON.stringify(text.slice(0, 24))}…（${text.length} 字）: CPU 時間 ${best.toFixed(0)} ms`);
    assert.equal(counted, count, `${JSON.stringify(text.slice(0, 24))}…: 語の数`);
    assert.equal(assigned, false, `${JSON.stringify(text.slice(0, 24))}…: 代入の形は無い`);
  }
  // 細かい判定の分解（parseCommands）。関門の字数の上限（2 万字）の入力で比べる。閉じない波かっこの形は、今までの読み方（閉じの位置を探す所）の時間が
  // 大半を占めるので、ここでは比べない（上の走査で比べる）。
  for (const unit of CLOSED) {
    const text = fill(unit, 20000);
    const best = cpuOf(() => parseCommands(text, { shell: 'powershell' }));
    assert.ok(best < LIMIT_MS, `分解 ${JSON.stringify(unit)}: CPU 時間 ${best.toFixed(0)} ms`);
  }
});

// ---- 独立レビュー 1 回目の指摘で足した読み方（どれも、今までの読み方を残して足す） ----
// このプロセスの CPU 時間（user＋system。ミリ秒）。上限を超えた時だけ 3 回まで測り直し、速い回を返す。
const cpuMs = (run, limit) => {
  let best = Infinity;
  for (let round = 0; round < 3 && !(best < limit); round += 1) {
    const started = process.cpuUsage();
    run();
    const used = process.cpuUsage(started);
    best = Math.min(best, (used.user + used.system) / 1000);
  }
  return best;
};

test('provider の表記を重ねた形（FileSystem::FileSystem::…）の読み替えた読み方は、表記を 1 つ外した読み方（今までの読み方）と、全部外した読み方の 2 つ。重ねていない形は 1 つのまま', () => {
  // [語, 表記を 1 つ外した読み方, 全部外した読み方]。全部外した後が相対なら start（コマンドを始めた場所からも読む）。
  for (const [value, first, every] of [
    ['FileSystem::FileSystem::C:\\work\\tools\\agent-hook.mjs', { path: 'FileSystem::C:\\work\\tools\\agent-hook.mjs', start: true }, { path: 'C:\\work\\tools\\agent-hook.mjs', start: false }],
    ['FileSystem::FileSystem::FileSystem::C:\\work\\x', { path: 'FileSystem::FileSystem::C:\\work\\x', start: true }, { path: 'C:\\work\\x', start: false }],
    ['Microsoft.PowerShell.Core\\FileSystem::FileSystem::C:\\work\\x', { path: 'FileSystem::C:\\work\\x', start: true }, { path: 'C:\\work\\x', start: false }],
    ['FileSystem::Microsoft.PowerShell.Core\\FileSystem::C:\\work\\x', { path: 'Microsoft.PowerShell.Core\\FileSystem::C:\\work\\x', start: true }, { path: 'C:\\work\\x', start: false }],
    ['microsoft.powershell.core/filesystem::FILESYSTEM::c:/work/x', { path: 'FILESYSTEM::c:/work/x', start: true }, { path: 'c:/work/x', start: false }],
    ['FileSystem::FileSystem::\\\\server\\share\\x', { path: 'FileSystem::\\\\server\\share\\x', start: true }, { path: '\\\\server\\share\\x', start: false }],
    ['FileSystem::FileSystem::\\\\?\\C:\\work\\x', { path: 'FileSystem::\\\\?\\C:\\work\\x', start: true }, { path: '\\\\?\\C:\\work\\x', start: false }],
    // 全部外した後が相対（ドライブだけの C:x・点で始まる C:.\x・空も）。
    ['FileSystem::FileSystem::tools\\agent-hook.mjs', { path: 'FileSystem::tools\\agent-hook.mjs', start: true }, { path: 'tools\\agent-hook.mjs', start: true }],
    ['filesystem::FILESYSTEM::..\\x', { path: 'FILESYSTEM::..\\x', start: true }, { path: '..\\x', start: true }],
    ['FileSystem::FileSystem::C:tools\\x', { path: 'FileSystem::C:tools\\x', start: true }, { path: 'C:tools\\x', start: true }],
    ['FileSystem::FileSystem::C:.\\tools\\x', { path: 'FileSystem::C:.\\tools\\x', start: true }, { path: 'C:.\\tools\\x', start: true }],
    ['FileSystem::FileSystem::', { path: 'FileSystem::', start: true }, { path: '', start: true }],
    // 引用符が残っていても内側の先頭を見て、引用符は残す。
    ["'FileSystem::FileSystem::tools\\x'", { path: "'FileSystem::tools\\x'", start: true }, { path: "'tools\\x'", start: true }],
    ['"FileSystem::FileSystem::C:\\x"', { path: '"FileSystem::C:\\x"', start: true }, { path: '"C:\\x"', start: false }],
  ]) {
    assert.deepEqual(respelledPaths(value, 'powershell', 'win32'), [first, every], value);
    // 1 つ目は、今までの読み方（providerPath）と同じ。
    assert.deepEqual(first, { path: providerPath(value, 'win32').path, start: providerPath(value, 'win32').relative }, `${value}: 1 つ目は今までの読み方`);
  }
  // 区切り 1 つで始まるパスは、win32 では相対、ほかの OS では絶対。
  assert.deepEqual(respelledPaths('FileSystem::FileSystem::/home/a/x', 'powershell', 'linux'), [{ path: 'FileSystem::/home/a/x', start: true }, { path: '/home/a/x', start: false }]);
  assert.deepEqual(respelledPaths('FileSystem::FileSystem::/home/a/x', 'powershell', 'win32'), [{ path: 'FileSystem::/home/a/x', start: true }, { path: '/home/a/x', start: true }]);
  // 重ねていない形（表記が 1 つ・後ろの表記が語の途中にある）は、今までどおり 1 つだけ。
  for (const [value, path, start] of [['FileSystem::tools\\x', 'tools\\x', true], ['FileSystem::C:\\work\\x', 'C:\\work\\x', false], ['Microsoft.PowerShell.Core\\FileSystem::C:\\work\\x', 'C:\\work\\x', false],
    ['FileSystem::a\\FileSystem::x', 'a\\FileSystem::x', true], ['FileSystem::xFileSystem::y', 'xFileSystem::y', true], ['FileSystem::Core\\FileSystem::x', 'Core\\FileSystem::x', true],
    ['FileSystem::Variable::x', 'Variable::x', true], ['FileSystem:: FileSystem::x', ' FileSystem::x', true]]) {
    assert.deepEqual(respelledPaths(value, 'powershell', 'win32'), [{ path, start }], value);
  }
  // PowerShell の読み方の時だけ（bash・cmd は provider の表記を読まない）。
  for (const shell of ['bash', 'cmd', undefined]) assert.deepEqual(respelledPaths('FileSystem::FileSystem::tools\\x', shell, 'win32'), [], String(shell));
  // 重ねた数に関係なく、長さに比例する時間で終わる（20 万字に 1.6 万回重ねた形）。
  const stacked = `${'FileSystem::'.repeat(16000)}C:\\work\\x`, mixed = `${'Microsoft.PowerShell.Core\\FileSystem::'.repeat(5000)}tools\\x`;
  for (const [text, path, start] of [[stacked, 'C:\\work\\x', false], [mixed, 'tools\\x', true]]) {
    let found = null;
    const best = cpuMs(() => { found = respelledPaths(text, 'powershell', 'win32'); }, 400);
    assert.ok(best < 400, `${text.slice(0, 40)}…（${text.length} 字）: CPU 時間 ${best.toFixed(0)} ms`);
    assert.equal(found.length, 2);
    assert.deepEqual(found[1], { path, start });
  }
});

test('bash の >& の後ろの語（リダイレクトの残りの語）がある入力は、残りの語を引数に残す読み方（今までの読み方）と、残さない読み方（bash の本当の読み方）の 2 つを返す。無い入力は今までの読み方の 1 つだけ', () => {
  const shape = commands => commands.filter(command => !command.assigned).map(command => ({ run: [command.program, ...command.args], redirects: command.redirects }));
  // [入力, 残りの語を残さない読み方の（プログラムと引数・書込み先）]。
  for (const [text, expected] of [
    ['cp src/a.txt tools/agent-hook.mjs >& /dev/null', [{ run: ['cp', 'src/a.txt', 'tools/agent-hook.mjs'], redirects: ['/dev/null'] }]],
    ['cp src/a.txt AGENTS.md >&/dev/null', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['/dev/null'] }]],
    ['cp src/a.txt AGENTS.md 1>& out.log', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['out.log'] }]],
    ["cp src/a.txt AGENTS.md >& 'my log.txt'", [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['my log.txt'] }]],
    ['cp src/a.txt AGENTS.md >& $LOG', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['$LOG'] }]],
    // 複製・閉じる形の後ろに語が残る形（>& 2 の & と 2、2>&1- の -）と、数字・- で始まるファイルの名前（>&2x・>&-x の x）。
    ['cp src/a.txt AGENTS.md >& 2', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: [] }]],
    ['cp src/a.txt AGENTS.md 2>&1-', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: [] }]],
    ['cp src/a.txt AGENTS.md >&2x', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['2x'] }]],
    ['cp src/a.txt AGENTS.md >&-x', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['-x'] }]],
    // ほかのリダイレクトとの並び、2 つ以上、bash では失敗する形（>>&）。
    ['cp src/a.txt AGENTS.md 2>&1 >& /dev/null', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['/dev/null'] }]],
    ['cp src/a.txt AGENTS.md >& /dev/null 2>&1', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['/dev/null'] }]],
    ['cp src/a.txt AGENTS.md >& a >& b', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['a', 'b'] }]],
    ['cp src/a.txt AGENTS.md >>& out.log', [{ run: ['cp', 'src/a.txt', 'AGENTS.md'], redirects: ['out.log'] }]],
    ['cat <<EOF >& out.txt\nbody\nEOF', [{ run: ['cat'], redirects: ['out.txt'] }]],
    // コマンドの前に書いた形: 今までの読み方はプログラムを取り違える（out.txt・null）。残さない読み方は cd・cp と読む。
    ['>& out.txt cd tools && rm agent-hook.mjs', [{ run: ['cd', 'tools'], redirects: ['out.txt'] }, { run: ['rm', 'agent-hook.mjs'], redirects: [] }]],
    ['>& /dev/null cp src/a.txt tools/x.mjs', [{ run: ['cp', 'src/a.txt', 'tools/x.mjs'], redirects: ['/dev/null'] }]],
    // 入れ子（別のシェルへ渡す文字列・( )・{ }）の中にも同じ読み方を渡す。
    ["bash -c 'cp src/a.txt tools/x.mjs >& /dev/null'", [{ run: ['bash', '-c', 'cp src/a.txt tools/x.mjs >& /dev/null'], redirects: [] }, { run: ['cp', 'src/a.txt', 'tools/x.mjs'], redirects: ['/dev/null'] }]],
    ['( cp src/a.txt tools/x.mjs >& /dev/null )', [{ run: ['cp', 'src/a.txt', 'tools/x.mjs'], redirects: ['/dev/null'] }]],
    ['{ cp src/a.txt tools/x.mjs >& /dev/null; }', [{ run: ['cp', 'src/a.txt', 'tools/x.mjs'], redirects: ['/dev/null'] }]],
    ['cp src/a.txt tools/x.mjs >& /dev/null | cat', [{ run: ['cp', 'src/a.txt', 'tools/x.mjs'], redirects: ['/dev/null'] }, { run: ['cat'], redirects: [] }]],
  ]) {
    for (const shell of ['bash', undefined, 'zsh']) {
      const readings = parseReadings(text, { shell });
      assert.equal(readings.length, 2, `${shell}: ${text}`);
      // 1 つ目は、今までの読み方（parseCommands の結果）と同じ。
      assert.deepEqual(readings[0], parseCommands(text, { shell }), `${shell}: ${text}（1 つ目は今までの読み方）`);
      assert.deepEqual(shape(readings[1]), expected, `${shell}: ${text}（残りの語を残さない読み方）`);
      // 場所の範囲（scope・place）は、2 つの読み方で同じ（残りの語を外しても、区切りと入れ子の形は変わらない）。
      assert.deepEqual(readings[1].map(command => [command.scope, command.place]), readings[0].map(command => [command.scope, command.place]), `${shell}: ${text}（場所の範囲）`);
    }
  }
  // 残りの語が無い入力（>& が無い・複製と閉じる形だけ）は、今までの読み方の 1 つだけ（2 回分解しない）。
  for (const text of ['npm test', 'echo x > out.txt', 'echo x >&2', 'echo x 2>&1', 'echo x 1>&2', 'echo x >&-', 'echo x >&2 y', 'cmd > out.txt 2>&1', 'ls >&2; echo ok', 'echo x >&2>out.txt', 'cp src/a.txt tools/x.mjs 2>&1',
    "bash -c 'echo x >&2'", 'npm test 2>&1 | tee test.log', '']) {
    const readings = parseReadings(text, { shell: 'bash' });
    assert.equal(readings.length, 1, text);
    assert.deepEqual(readings[0], parseCommands(text, { shell: 'bash' }), text);
  }
  // PowerShell・cmd の >& はファイルへ書く形ではないので、今までの読み方の 1 つだけ。
  for (const shell of ['powershell', 'cmd']) {
    for (const text of ['cp src/a.txt tools/x.mjs >& /dev/null', 'echo x >& out.txt', 'echo x >&2x']) assert.equal(parseReadings(text, { shell }).length, 1, `${shell}: ${text}`);
  }
  // 既定のシェルは bash。
  assert.equal(parseReadings('cp a b >& /dev/null').length, 2);
  // 長い入力でも、2 つの読み方を合わせて長さに比例する時間で終わる（関門の字数の上限 2 万字）。
  for (const unit of ['cp a b >& /dev/null; ', 'x >&2y ', '>& a ', 'echo x >& "$f" | ']) {
    const text = unit.repeat(Math.ceil(20000 / unit.length)).slice(0, 20000);
    const best = cpuMs(() => parseReadings(text, { shell: 'bash' }), 400);
    assert.ok(best < 400, `${JSON.stringify(unit)}: CPU 時間 ${best.toFixed(0)} ms`);
  }
});

test('PowerShell の代入の演算子と ++・-- は、en ダッシュ・em ダッシュ・横線（U+2013〜U+2015）を - と同じに読む（–=・——・-– など）。計算・比べる形の – は代入先に数えない', () => {
  const file = 'C:\\w\\tools\\agent-hook.mjs';
  const EN = '\u2013', EM = '\u2014', BAR = '\u2015';
  // Windows PowerShell 5.1 で、一時フォルダーの守らない名前で確かめた形（どれも -1 を書いた）と、同じ読み方になる形。
  for (const text of [`\${${file}} ${EN}= 1`, `\${${file}}${EN}=1`, `\${${file}} ${EM}= 1`, `\${${file}} ${BAR}= 1`, `\${${file}}${EN}${EN}`, `\${${file}}${EM}${EM}`, `\${${file}}${BAR}${BAR}`, `\${${file}} ${EN}${EN}`,
    `\${${file}}-${EN}`, `\${${file}}${EN}-`, `\${${file}}${EN}${EM}`, `${EN}${EN}\${${file}}`, `${EM}${EM} \${${file}}`, `-${EN}\${${file}}`, `${BAR}-\${${file}}`,
    `(\${${file}})${EN}${EN}`, `(\${${file}}) ${EM}${EM}`, `${EN}${EN}(\${${file}})`, `${EN}${EN} ((\${${file}}))`, `(\${${file}}) ${EN}= 1`, `$a, \${${file}} ${EN}= 1, 2`, `if ($true) { \${${file}} ${EN}= 1 }`,
    `[int]\${${file}} ${EM}= 1`, `$x = (\${${file}}${EN}${EN})`]) {
    assert.deepEqual(assignedOf(text), [file], JSON.stringify(text));
    assert.equal(powershellFileAssigned(text), true, JSON.stringify(text));
  }
  assert.deepEqual(assignedOf(`$C:config ${EN}= 1`), ['C:config']);
  assert.deepEqual(assignedOf(`$C:config${EM}${EM}`), ['C:config']);
  assert.deepEqual(assignedOf(`\${FileSystem::tools\\a.txt} ${BAR}= 1`), ['FileSystem::tools\\a.txt']);
  // 代入先に数えない: 引き算・符号・比べる演算子（–eq）・1 つだけのダッシュ・間に空白のある 2 つのダッシュ。
  for (const text of [`$x = \${${file}} ${EN} 1`, `$x = \${${file}} ${EN}1`, `$x = \${${file}} ${EM} 1`, `$x = \${${file}} ${BAR} 1`, `if (\${${file}} ${EN}eq 1) { }`, `$x = \${${file}} ${EN}replace 'a', 'b'`,
    `$x = \${${file}} ${EN} ${EN}1`, `$x = ${EN} \${${file}}`, `$x = 1 ${EN} (\${${file}})`, `$x = \${${file}} ${EN}ne 1`]) {
    assert.deepEqual(assignedOf(text), [], JSON.stringify(text));
    assert.equal(powershellFileAssigned(text), false, JSON.stringify(text));
  }
  // ファイルでない変数は、ダッシュの字に関係なく代入先に数えない。
  for (const text of [`$i${EN}${EN}`, `$total ${EN}= 1`, `$env:FOO ${EM}= 1`, `${EN}${EN}$x`]) assert.deepEqual(assignedOf(text), [], JSON.stringify(text));
  // PowerShell の読み方の時だけ。
  for (const options of [{ shell: 'bash' }, { shell: 'cmd' }]) assert.deepEqual(assignedOf(`\${${file}} ${EN}= 1`, options), [], JSON.stringify(options));
  // 長い入力でも線形の時間（ダッシュの字を並べた形）。
  for (const unit of [`$C:a ${EN}`, `$C:a${EN} ${EN}`, `${EN}${EM}$x `, `(\${C:a}) ${BAR} `]) {
    const text = unit.repeat(Math.ceil(200000 / unit.length)).slice(0, 200000);
    const best = cpuMs(() => { powershellFileAssigned(text); fileVariableCount(text); }, 400);
    assert.ok(best < 400, `走査 ${JSON.stringify(unit)}: CPU 時間 ${best.toFixed(0)} ms`);
  }
});

test('プロセスの作業フォルダーを変える語（CurrentDirectory への代入・SetCurrentDirectory・名前で指す反射など、値を読むだけと分かる形でない CurrentDirectory）と、相対の provider の表記（FileSystem::名前）は、入力の文字列から読む', () => {
  // プロセスの作業フォルダーを変える語。
  for (const text of ["[Environment]::CurrentDirectory = 'C:\\w\\tools'", "[System.Environment]::CurrentDirectory='C:\\w\\tools'", '[environment]::currentdirectory = $d', "[Environment]::CurrentDirectory += '\\tools'",
    "[Environment]::CurrentDirectory \u2013= 'x'", "[Environment]::CurrentDirectory ??= 'x'", "[Environment]::'CurrentDirectory' = 'x'", '[Environment]::"CurrentDirectory" = "x"', "[Environment]::CurrentDirectory\n  = 'x'",
    "[Environment]::CurrentDirectory `\n = 'x'", "([Environment]::CurrentDirectory) = 'x'", "[IO.Directory]::SetCurrentDirectory('C:\\w\\tools')", '[System.IO.Directory]::SetCurrentDirectory($PWD)',
    "$null = [IO.Directory]::SetCurrentDirectory('x')", "[void][Kernel32]::SetCurrentDirectory('x')", "pwsh -Command \"[Environment]::CurrentDirectory = 'tools'\"",
    "[Environment]::CurrentDirectory = 'a'; Set-Content -Path 'FileSystem::x' -Value x",
    // 名前で指す反射・設定のメソッドを直接呼ぶ形・COM の同じ名前のプロパティ（値を読むだけと分かる形でない CurrentDirectory）。
    "[Environment].GetProperty('CurrentDirectory').SetValue($null, 'C:\\w\\tools')", "$p = [Environment].GetProperty(\"CurrentDirectory\"); $p.SetValue($null, 'x')", "[Environment].GetMethod('set_CurrentDirectory').Invoke($null, @('x'))",
    "[Environment].InvokeMember('CurrentDirectory', 'SetProperty', $null, $null, @('x'))", "[Environment]::set_CurrentDirectory('x')", "(New-Object -ComObject WScript.Shell).CurrentDirectory = 'x'", "[Environment]:: CurrentDirectory = 'x'",
    // 止める側に倒して「ある」と読む形: 同じ名前の変数への代入、文字列の中のこの語、:: の後ろに引用符・空白を挟んで読む形。
    "$CurrentDirectory = 'x'", "Write-Output 'CurrentDirectory'", "[Environment]::'CurrentDirectory'", '[Environment]:: CurrentDirectory']) {
    assert.equal(movesProcessDirectory(text), true, JSON.stringify(text));
  }
  // 当たらない形: 値を読むだけ（::CurrentDirectory の後ろが代入でない形と、GetCurrentDirectory・get_CurrentDirectory）・比べるだけ・この語が無い。
  for (const text of ['[Environment]::CurrentDirectory', '$d = [Environment]::CurrentDirectory', '$d = [Environment]::CurrentDirectory; $x = 1', "if ([Environment]::CurrentDirectory -eq 'C:\\w') { }",
    "[Environment]::CurrentDirectory == 'x'", 'Write-Output ([Environment]::CurrentDirectory)', "[Environment]::CurrentDirectory -replace 'a', 'b'", '[IO.Directory]::GetCurrentDirectory()',
    '[Environment]::CurrentDirectory.Length', "$a = [Environment]::CurrentDirectory + '\\x'", '$e = [Environment]; $e::CurrentDirectory', '[System.IO.Directory]::GetCurrentDirectory().Length', '[Environment]::get_CurrentDirectory()',
    '[environment]::currentdirectory | Write-Output', '[io.directory]::getcurrentdirectory()',
    "Set-Location tools; Set-Content a.txt x", "$CurrentDir = 'x'", 'npm test', '', undefined, null]) {
    assert.equal(movesProcessDirectory(text), false, JSON.stringify(text));
  }
  // 相対の provider の表記（表記を重ねた形は、最後の表記の後ろで見る。ドライブだけの C:名前・点で始まる C:.\名前・区切り 1 つで始まる \名前 も相対）。
  for (const text of ["Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x", 'FileSystem::tools\\x', 'filesystem::..\\x', 'Microsoft.PowerShell.Core\\FileSystem::x', "'x' > FileSystem::out.txt", '${FileSystem::a.txt} = 1',
    'FileSystem::FileSystem::x', 'FileSystem::Microsoft.PowerShell.Core\\FileSystem::x', 'FileSystem::C:x', 'FileSystem::C:.\\x', 'FileSystem::\\x', 'FileSystem::/x', 'FileSystem::.', "'FileSystem::'",
    "Set-Content 'FileSystem::C:\\w\\a.txt' x; Set-Content 'FileSystem::b.txt' x"]) {
    assert.equal(namesRelativeProvider(text), true, JSON.stringify(text));
  }
  // 絶対（ドライブからのパス・区切り 2 つで始まるパス。引用符を挟んだ形も）と、この表記が無い形。
  for (const text of ["Set-Content -Path 'FileSystem::C:\\w\\tools\\x' -Value x", 'FileSystem::c:/w/x', 'FileSystem::\\\\server\\share\\x', 'FileSystem:://server/share/x', 'FileSystem::\\\\?\\C:\\w\\x',
    'FileSystem::FileSystem::C:\\w\\x', 'Microsoft.PowerShell.Core\\FileSystem::FileSystem::C:\\w\\x', 'FileSystem::"C:\\w\\x"', "Set-Content -Path tools\\x -Value x", 'FileSystem:x', 'Variable::x', '', undefined, null]) {
    assert.equal(namesRelativeProvider(text), false, JSON.stringify(text));
  }
  // 長い入力でも、長さに比例する時間で終わる（20 万字）。
  for (const unit of ['CurrentDirectory ', 'CurrentDirectory"\'`) ', 'SetCurrentDirector', 'FileSystem::', 'FileSystem::"\'`', 'Microsoft.PowerShell.Core\\FileSystem::', 'CurrentDirectory - ',
    '::CurrentDirectory ', '::CurrentDirectory"\'`) ', '::CurrentDirectory - ', 'GetCurrentDirectory() ', 'Get_CurrentDirectory"\'`)\t', '::CurrentDirector', '::CurrentDirectory==']) {
    const text = unit.repeat(Math.ceil(200000 / unit.length)).slice(0, 200000);
    const best = cpuMs(() => { movesProcessDirectory(text); namesRelativeProvider(text); }, 400);
    assert.ok(best < 400, `${JSON.stringify(unit)}: CPU 時間 ${best.toFixed(0)} ms`);
  }
});
