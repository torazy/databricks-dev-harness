// cmd.exe を通る入口の見分け（tools/lib/cmd-entry.mjs。要件 2026-12-17「cmd を通る入口で起こすコマンドの引数を安全確認で止める」の受入条件 6 と、決めること 1〜3 の見分け）。
// 一時フォルダーに空のファイルを置き、platform・env・execPath を引数で渡す。PATH は ; で区切り、場所は / でつなぐ文字列の処理なので、
// Linux・macOS の CI でも Windows と同じ結果になる（実機の入口は起こさない）。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cmdEntryMachine, cmdEntryName, cmdEntryPathLookups, cmdEntryProgramOnPath, cmdRereadCharacters, createCmdEntry, defaultCmdEntry, inspectCmdEntryMachine,
} from '../tools/lib/cmd-entry.mjs';

// 一時フォルダーに { フォルダー名: [ファイル名…] } の形で空のファイルを置く。返す値はフォルダー名から場所を引く関数。
function layout(t, folders) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'cmd-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [folder, files] of Object.entries(folders)) {
    mkdirSync(join(root, folder), { recursive: true });
    for (const file of files) writeFileSync(join(root, folder, file), '');
  }
  return (folder, file) => file ? join(root, folder, file) : join(root, folder);
}
const win = (env, execPath, fs) => ({ platform: 'win32', env, execPath, ...(fs ? { fs } : {}) });
// 呼ばれた回数を数える fs。
function countingFs() {
  const counts = { stat: 0, realpath: 0 };
  return { counts, fs: { statSync: path => { counts.stat += 1; return statSync(path); }, realpathSync: path => { counts.realpath += 1; return realpathSync(path); } } };
}
const failure = code => Object.assign(new Error(code), { code });

test('環境に _VOLTA_TOOL_RECURSION がある時は入口の PC（PATH の node が実体と同じでも。名前の大文字と小文字が違っても）', t => {
  const at = layout(t, { real: ['node.exe'] });
  const execPath = at('real', 'node.exe');
  assert.equal(inspectCmdEntryMachine(win({ PATH: at('real') }, execPath)).reason, 'same-file', '前提: 変数が無ければ実体');
  for (const name of ['_VOLTA_TOOL_RECURSION', '_volta_tool_recursion']) {
    for (const value of ['1', '']) {
      const result = inspectCmdEntryMachine(win({ PATH: at('real'), [name]: value }, execPath));
      assert.deepEqual([result.entry, result.reason], [true, 'volta-variable'], `${name}=${JSON.stringify(value)}`);
      assert.equal(cmdEntryMachine(win({ PATH: at('real'), [name]: value }, execPath)), true, name);
    }
  }
  // 変数がある時は PATH を引かない。
  const { counts, fs } = countingFs();
  assert.equal(cmdEntryMachine(win({ PATH: at('real'), _VOLTA_TOOL_RECURSION: '1' }, execPath, fs)), true);
  assert.deepEqual(counts, { stat: 0, realpath: 0 });
});

test('PATH の最初の node.exe が execPath と同じファイルの時は実体', t => {
  const at = layout(t, { empty: [], real: ['node.exe'], other: ['node.exe'] });
  const execPath = at('real', 'node.exe');
  // 無いフォルダー・node の無いフォルダー・空の要素・引用符で囲んだ要素は飛ばして、最初の当たりを見る。
  for (const path of [at('real'), `${at('empty')};${at('real')};${at('other')}`, `${at('missing')};;"${at('real')}"`, `${at('real')}/`]) {
    const result = inspectCmdEntryMachine(win({ PATH: path }, execPath));
    assert.deepEqual([result.entry, result.reason], [false, 'same-file'], path);
    assert.equal(cmdEntryMachine(win({ PATH: path }, execPath)), false, path);
  }
  // 環境変数の名前は Path でも PATH でも同じ。
  for (const name of ['Path', 'PATH', 'path']) assert.equal(cmdEntryMachine(win({ [name]: at('real') }, execPath)), false, name);
  // 2 つあって値が同じなら 1 つとして読む。
  assert.equal(cmdEntryMachine(win({ Path: at('real'), PATH: at('real') }, execPath)), false);
});

test('同じファイルかは、リンクをたどった場所で、大文字と小文字・\\ と / を区別せずに比べる', t => {
  const at = layout(t, { link: ['node.exe'], real: ['node.exe'] });
  const linked = at('link', 'node.exe');
  const real = at('real', 'node.exe');
  // PATH の当たりがリンクで、たどった先が実体の時。
  const follow = { statSync, realpathSync: path => (path === real || path.replaceAll('\\', '/') === `${at('link').replaceAll('\\', '/')}/node.exe`) ? real : path };
  assert.equal(inspectCmdEntryMachine(win({ PATH: at('link') }, real, follow)).reason, 'same-file');
  // たどった場所の書き方（大文字と小文字、区切り）だけが違う時。
  const shout = { statSync, realpathSync: path => path === real ? real.toUpperCase().replaceAll('/', '\\') : real.replaceAll('\\', '/') };
  assert.equal(inspectCmdEntryMachine(win({ PATH: at('real') }, real, shout)).reason, 'same-file');
  // たどらなければ違うファイル。
  assert.equal(inspectCmdEntryMachine(win({ PATH: at('link') }, real)).reason, 'different-file');
  assert.ok(linked);
});

test('PATH の最初の node が違うファイル・.cmd・.bat・見つからない・PATH が空の時は入口の PC', t => {
  const at = layout(t, { shim: ['node.exe'], real: ['node.exe'], cmd: ['node.cmd'], bat: ['node.bat'], com: ['node.com'], both: ['node.exe', 'node.cmd'], empty: [], folder: [] });
  mkdirSync(at('folder', 'node.exe'));
  const execPath = at('real', 'node.exe');
  const cases = [
    ['違うファイル（入口が実体より前）', { PATH: `${at('shim')};${at('real')}` }, 'different-file'],
    ['.cmd', { PATH: `${at('cmd')};${at('real')}` }, 'batch-file'],
    ['.bat', { PATH: `${at('bat')};${at('real')}` }, 'batch-file'],
    ['node.com（実体と違うファイル）', { PATH: `${at('com')};${at('real')}` }, 'different-file'],
    ['見つからない', { PATH: `${at('empty')};${at('missing')}` }, 'not-found'],
    ['node.exe という名前のフォルダーだけ', { PATH: at('folder') }, 'not-found'],
    ['PATH が空', { PATH: '' }, 'not-found'],
    ['PATH が区切りだけ', { PATH: ';;' }, 'not-found'],
    ['PATH が無い', {}, 'not-found'],
    ['PATH が 2 つあって値が違う', { Path: at('real'), PATH: at('shim') }, 'lookup-failed'],
  ];
  for (const [label, env, reason] of cases) {
    const result = inspectCmdEntryMachine(win(env, execPath));
    assert.deepEqual([result.entry, result.reason], [true, reason], label);
    assert.equal(cmdEntryMachine(win(env, execPath)), true, label);
  }
  // 同じフォルダーに .exe と .cmd がある時は .exe が先に当たる（cmd の拡張子の順）。
  assert.equal(inspectCmdEntryMachine(win({ PATH: at('both') }, at('both', 'node.exe'))).reason, 'same-file');
  // execPath が無いファイル（リンクをたどれない）の時も入口。
  assert.deepEqual(inspectCmdEntryMachine(win({ PATH: at('real') }, at('missing', 'node.exe'))).entry, true);
});

test('フォルダーが読めない時・調べる途中で例外が出た時は入口の PC', t => {
  const at = layout(t, { locked: [], real: ['node.exe'] });
  const execPath = at('real', 'node.exe');
  const locked = at('locked').replaceAll('\\', '/');
  const denied = { realpathSync, statSync: path => { if (String(path).replaceAll('\\', '/').startsWith(locked)) throw failure('EACCES'); return statSync(path); } };
  // 読めないフォルダーが実体より前にあると、最初の当たりを確かめられない。
  const result = inspectCmdEntryMachine(win({ PATH: `${at('locked')};${at('real')}` }, execPath, denied));
  assert.deepEqual([result.entry, result.reason], [true, 'lookup-failed']);
  // 実体が先に当たれば、後ろの読めないフォルダーは見ない。
  assert.equal(inspectCmdEntryMachine(win({ PATH: `${at('real')};${at('locked')}` }, execPath, denied)).reason, 'same-file');
  for (const code of ['EPERM', 'EIO', undefined]) {
    assert.equal(cmdEntryMachine(win({ PATH: at('real') }, execPath, { realpathSync, statSync: () => { throw failure(code); } })), true, `statSync が ${code}`);
  }
  assert.equal(cmdEntryMachine(win({ PATH: at('real') }, execPath, { statSync, realpathSync: () => { throw failure('EACCES'); } })), true, 'realpathSync が失敗');
  // env を読む所で例外が出ても入口（投げない）。
  const broken = new Proxy({}, { ownKeys: () => { throw new Error('env'); } });
  assert.deepEqual([inspectCmdEntryMachine(win(broken, execPath)).entry, inspectCmdEntryMachine(win(broken, execPath)).reason], [true, 'lookup-failed']);
});

test('platform が win32 でない時は実体で、env も fs も 1 回も読まない', () => {
  const touched = [];
  const env = new Proxy({}, { get: (_, key) => { touched.push(`env.${String(key)}`); return undefined; }, ownKeys: () => { touched.push('env.keys'); return []; }, has: () => { touched.push('env.has'); return false; } });
  const fs = { statSync: () => { touched.push('stat'); throw failure('ENOENT'); }, realpathSync: () => { touched.push('realpath'); throw failure('ENOENT'); } };
  for (const platform of ['linux', 'darwin', 'freebsd']) {
    const options = { platform, env, execPath: '/usr/bin/node', fs };
    const before = cmdEntryPathLookups();
    assert.deepEqual(inspectCmdEntryMachine(options), { entry: false, reason: 'not-windows', found: null, execPath: null }, platform);
    assert.equal(cmdEntryMachine(options), false, platform);
    assert.equal(cmdEntryProgramOnPath('python', options), false, platform);
    const entry = createCmdEntry(options);
    assert.equal(entry.entryMachine(), false, platform);
    for (const word of ['node', 'npm.cmd', 'foo.cmd', 'run.BAT', 'python', 'C:\\Program Files\\Volta\\node.exe']) {
      assert.equal(entry.entryName(word), false, `${platform}: ${word}`);
      assert.equal(cmdEntryName(word, { platform, entryMachine: true, execPath: '/usr/bin/node', shimmed: () => { touched.push('shimmed'); return true; } }), false, `${platform}: ${word}`);
    }
    assert.equal(cmdEntryPathLookups(), before, `${platform}: PATH を引かない`);
  }
  assert.deepEqual(touched, []);
});

test('覚える 1 組は、入口の PC かを 1 回だけ調べる（2 回目からは PATH も fs も読まない）', t => {
  const at = layout(t, { real: ['node.exe'], shim: ['node.exe'] });
  for (const [path, expected] of [[at('real'), false], [`${at('shim')};${at('real')}`, true]]) {
    const { counts, fs } = countingFs();
    const entry = createCmdEntry(win({ PATH: path }, at('real', 'node.exe'), fs));
    const before = cmdEntryPathLookups();
    assert.equal(entry.entryMachine(), expected);
    assert.equal(cmdEntryPathLookups() - before, 1, '1 回目は PATH を 1 回引く');
    const after = { ...counts };
    assert.ok(after.stat > 0);
    for (let index = 0; index < 5; index += 1) assert.equal(entry.entryMachine(), expected);
    assert.equal(entry.inspect().entry, expected);
    for (const word of ['node', 'npm', 'NODE.EXE', './node']) assert.equal(entry.entryName(word), expected, word);
    assert.equal(cmdEntryPathLookups() - before, 1, '何回呼んでも PATH を引くのは 1 回');
    assert.deepEqual(counts, after);
  }
  // 差し替えの引数を渡した cmdEntryMachine は覚えない（呼ぶたびに調べる）。
  const options = win({ PATH: at('real') }, at('real', 'node.exe'));
  const before = cmdEntryPathLookups();
  cmdEntryMachine(options);
  cmdEntryMachine(options);
  assert.equal(cmdEntryPathLookups() - before, 2);
});

test('既定の引数で何回呼んでも、process の中で PATH を引くのは 1 回まで', () => {
  const before = cmdEntryPathLookups();
  const first = cmdEntryMachine();
  const once = cmdEntryPathLookups() - before;
  assert.ok(once <= 1, `1 回目に引いた回数: ${once}`);
  // Windows で入口の変数が無い時だけ PATH を引く。ほかの OS と、変数がある時は 1 回も引かない。
  const volta = Object.keys(process.env).some(key => key.toLowerCase() === '_volta_tool_recursion');
  assert.equal(once, process.platform === 'win32' && !volta ? 1 : 0);
  if (process.platform !== 'win32') assert.equal(first, false);
  for (let index = 0; index < 3; index += 1) {
    assert.equal(cmdEntryMachine(), first);
    assert.equal(cmdEntryMachine({}), first);
    assert.equal(defaultCmdEntry().entryMachine(), first);
  }
  assert.equal(defaultCmdEntry(), defaultCmdEntry(), '既定の 1 組は process に 1 つ');
  assert.equal(cmdEntryPathLookups() - before, once, '2 回目からは引かない');
});

test('入口の PC では、node・npm などの名前の語が入口の名前になる（拡張子・パス・大文字と小文字を問わない）', () => {
  const execPath = 'C:\\Program Files\\nodejs\\node.exe';
  const options = { platform: 'win32', entryMachine: true, execPath, shimmed: () => false };
  const entries = [
    'node', 'NODE.EXE', 'Node', './node', '.\\node.exe', 'C:\\Program Files\\Volta\\node.exe', '/c/Program Files/Volta/node', 'C:/Program Files/Volta/NODE.EXE',
    'npm', 'npm.cmd', 'NPM.CMD', 'npx', 'npx.cmd', 'yarn', 'yarnpkg', 'pnpm', 'pnpx', 'corepack', 'volta', 'Volta.exe', 'node_modules/.bin/npm',
    'foo.cmd', 'run.BAT', 'C:/x/run.BAT', './scripts/build.Cmd', 'node.bat',
  ];
  for (const word of entries) assert.equal(cmdEntryName(word, options), true, word);
  const others = ['nodemon', 'node_modules/x', 'git', 'gh', 'mynode', 'node.js', 'node.mjs', 'nodejs', 'npm-run-all', 'x.mjs', 'node/', 'node.exe/x', 'a.cmd.txt', 'cmd', 'cmd.exe', 'bash', '--node', 'node=1', '', 'python', 'py', 'deno', 'bun'];
  for (const word of others) assert.equal(cmdEntryName(word, options), false, JSON.stringify(word));
  assert.equal(cmdEntryName(undefined, options), false);
  assert.equal(cmdEntryName(null, options), false);
});

test('語の全体が実体の node の絶対パスと同じ場所の時は、入口の名前にしない', () => {
  const execPath = 'C:\\Program Files\\nodejs\\node.exe';
  const options = { platform: 'win32', entryMachine: true, execPath, shimmed: () => true };
  const same = [
    'C:\\Program Files\\nodejs\\node.exe', 'C:/Program Files/nodejs/node.exe', '/c/Program Files/nodejs/node.exe', 'c:\\program files\\NODEJS\\NODE.EXE',
    'C:\\Program Files\\nodejs\\node', '/c/Program Files/nodejs/node', '/C/Program Files/nodejs/node.exe',
  ];
  for (const word of same) assert.equal(cmdEntryName(word, options), false, word);
  // 場所が違えば入口の名前（別のドライブ、別のフォルダー、相対の場所、後ろに何か付く形）。
  for (const word of ['D:\\Program Files\\nodejs\\node.exe', 'C:\\Program Files\\Volta\\node.exe', '/d/Program Files/nodejs/node', 'Program Files/nodejs/node.exe', 'nodejs\\node.exe', 'node.exe', '/mnt/c/Program Files/nodejs/node.exe']) {
    assert.equal(cmdEntryName(word, options), true, word);
  }
  // 実体の場所が .cmd で終わる事は無いが、場所が同じでも .cmd・.bat を付けた語は別のファイルなので入口の名前。
  assert.equal(cmdEntryName('C:\\Program Files\\nodejs\\node.cmd', options), true);
  // execPath が / で書かれていても同じ。
  for (const word of same) assert.equal(cmdEntryName(word, { ...options, execPath: 'C:/Program Files/nodejs/node.exe' }), false, word);
});

test('入口でない Windows の PC では、.cmd・.bat で終わる語だけが入口の名前', () => {
  const options = { platform: 'win32', entryMachine: false, execPath: 'C:\\Program Files\\nodejs\\node.exe', shimmed: () => { throw new Error('実体の PC では名前を PATH で引かない'); } };
  for (const word of ['foo.cmd', 'run.BAT', 'npm.cmd', 'C:/x/run.BAT', '.\\build.bat']) assert.equal(cmdEntryName(word, options), true, word);
  for (const word of ['node', 'NODE.EXE', './node', 'npm', 'npx', 'yarn', 'pnpm', 'corepack', 'volta', 'python', 'py', 'bun', 'deno', 'C:\\Program Files\\Volta\\node.exe', 'git']) assert.equal(cmdEntryName(word, options), false, word);
});

test('python などの名前は、PATH の最初の当たりが .bat・.cmd か、隣に volta-shim.exe がある時だけ入口の名前', t => {
  const at = layout(t, {
    plain: ['python.exe', 'py.exe', 'deno.exe'], bat: ['python.bat'], cmd: ['python3.cmd'], volta: ['bun.exe', 'volta-shim.exe', 'node.exe'], empty: [], real: ['node.exe'], locked: [],
  });
  const execPath = at('real', 'node.exe');
  const probe = (name, path, fs) => cmdEntryProgramOnPath(name, win({ PATH: path }, execPath, fs));
  assert.equal(probe('python', at('bat')), true, '当たりが .bat');
  assert.equal(probe('python3', at('cmd')), true, '当たりが .cmd');
  assert.equal(probe('bun', at('volta')), true, '隣に volta-shim.exe');
  assert.equal(probe('python', at('plain')), false, '.exe だけ');
  assert.equal(probe('py', at('plain')), false, '.exe だけ');
  assert.equal(probe('deno', `${at('empty')};${at('plain')};${at('volta')}`), false, '最初の当たりが .exe だけのフォルダー');
  assert.equal(probe('python', `${at('plain')};${at('bat')}`), false, '後ろの .bat は見ない');
  assert.equal(probe('python', `${at('bat')};${at('plain')}`), true, '.bat が先');
  assert.equal(probe('python', at('empty')), false, '見つからない');
  assert.equal(probe('python', ''), false, 'PATH が空');
  const locked = at('locked').replaceAll('\\', '/');
  const denied = { realpathSync, statSync: path => { if (String(path).replaceAll('\\', '/').startsWith(locked)) throw failure('EACCES'); return statSync(path); } };
  assert.equal(probe('python', `${at('locked')};${at('plain')}`, denied), true, '読めないフォルダーが先にある時は入口の側');

  // 入口の PC（PATH の最初の node が実体と違う）で、名前の語として。
  const { counts, fs } = countingFs();
  const entry = createCmdEntry(win({ PATH: `${at('volta')};${at('bat')};${at('plain')};${at('real')}` }, execPath, fs));
  assert.equal(entry.entryMachine(), true);
  assert.equal(entry.entryName('python'), true, 'python は .bat');
  assert.equal(entry.entryName('C:\\tools\\Python.exe'), true, 'パスの最後の部分が python');
  assert.equal(entry.entryName('bun'), true, 'bun の隣に volta-shim.exe');
  assert.equal(entry.entryName('py'), false, 'py は .exe だけ');
  assert.equal(entry.entryName('deno'), false, 'deno は .exe だけ');
  assert.equal(entry.entryName('python3'), false, 'python3 は見つからない');
  assert.equal(entry.entryName('pythonw'), false, '表に無い名前');
  // 名前ごとに 1 回だけ PATH を引く。
  const before = cmdEntryPathLookups();
  const after = { ...counts };
  for (const word of ['python', 'PYTHON.EXE', 'bun', 'py', 'deno', 'python3', './python']) entry.entryName(word);
  assert.equal(cmdEntryPathLookups(), before);
  assert.deepEqual(counts, after);

  // 実体の PC では、python が .bat でも名前を引かない（.cmd・.bat で終わる語だけ）。
  const direct = createCmdEntry(win({ PATH: `${at('real')};${at('bat')}` }, execPath));
  assert.equal(direct.entryMachine(), false);
  const lookups = cmdEntryPathLookups();
  assert.equal(direct.entryName('python'), false);
  assert.equal(direct.entryName('python.bat'), true);
  assert.equal(cmdEntryPathLookups(), lookups);
});

test('覚える 1 組は、.cmd・.bat の語と入口の名前でない語では、入口の PC かを調べない', t => {
  const at = layout(t, { real: ['node.exe'] });
  const { counts, fs } = countingFs();
  const execPath = at('real', 'node.exe');
  const entry = createCmdEntry(win({ PATH: at('real') }, execPath, fs));
  const before = cmdEntryPathLookups();
  for (const word of ['foo.cmd', 'run.BAT']) assert.equal(entry.entryName(word), true, word);
  for (const word of ['git', 'gh', 'nodemon', 'node.js', 'x.mjs', execPath, execPath.replaceAll('\\', '/')]) assert.equal(entry.entryName(word), false, word);
  assert.equal(cmdEntryPathLookups(), before);
  assert.deepEqual(counts, { stat: 0, realpath: 0 });
});

test('cmd が読み直す字は、1 つでもあれば当たる', () => {
  for (const character of ['"', '&', '|', '<', '>', '^', '\n', '\r']) {
    assert.deepEqual(cmdRereadCharacters([`a${character}b`]), [character], JSON.stringify(character));
    assert.deepEqual(cmdRereadCharacters(['x', '売上', character]), [character], JSON.stringify(character));
  }
  assert.deepEqual(cmdRereadCharacters(['a" & echo x & rem "b']), ['"', '&']);
  assert.deepEqual(cmdRereadCharacters(['a"', 'b & echo x']), ['"', '&']);
  assert.deepEqual(cmdRereadCharacters(['a>out.txt', 'R&D', 'a|b', 'a^b', 'x\r\ny']), ['&', '|', '>', '^', '\n', '\r'], '当たった字は決まった順で、同じ字は 1 回');
  assert.deepEqual(cmdRereadCharacters('R&D'), ['&'], '文字列 1 つでも受ける');
});

test('% は、全部の値を通して 2 つ以上の時だけ当たる', () => {
  assert.deepEqual(cmdRereadCharacters(['売上 50% 増']), []);
  assert.deepEqual(cmdRereadCharacters(['%']), []);
  assert.deepEqual(cmdRereadCharacters(['see %OS% here']), ['%']);
  assert.deepEqual(cmdRereadCharacters(['5% 以上と 10% 以上']), ['%']);
  assert.deepEqual(cmdRereadCharacters(['50%', 'x', '10%']), ['%'], '別の値に 1 つずつ（合わせて 2 つ）');
  assert.deepEqual(cmdRereadCharacters(['%%']), ['%']);
  assert.deepEqual(cmdRereadCharacters(['a&b', '%OS%']), ['&', '%']);
  assert.deepEqual(cmdRereadCharacters(['a&b', '50%']), ['&']);
});

test('cmd が読み直さない字は当たらない', () => {
  const plain = ['!', '!名前!', '(', ')', "'", "it's", '日本語の文', ',', ';', '=', '`', '~', '*', '?', '@', '#', '$', '{', '}', '[', ']', ':', '/', '+', '\\', '\t', '\u001a', '', ' ', 'a b', '--summary', 'C:\\x\\y'];
  for (const value of plain) assert.deepEqual(cmdRereadCharacters([value]), [], JSON.stringify(value));
  assert.deepEqual(cmdRereadCharacters(plain), []);
  assert.deepEqual(cmdRereadCharacters([]), []);
  assert.deepEqual(cmdRereadCharacters([undefined, null, 1]), []);
});

// ---- 関門から使う補助 ----
test('実体の node の絶対パスは、入力の文字列の中の空白のあるパスでも空白に置き換える（前後が語の境目の時だけ。長さは変えない）', async () => {
  const { cmdBlankRealNode, cmdRealNode, CMD_ENTRY_CANDIDATE } = await import('../tools/lib/cmd-entry.mjs');
  const exec = 'C:\\Program Files\\nodejs\\node.exe';
  for (const text of [`'C:\\Program Files\\nodejs\\node.exe' x.mjs 'a&b'`, `"c:/program files/NODEJS/node" x.mjs`, `& '/c/Program Files/nodejs/node.exe' x`, `X=C:/Program Files/nodejs/node.exe;`]) {
    const blank = cmdBlankRealNode(text, exec);
    assert.equal(blank.length, text.length, text);
    assert.doesNotMatch(blank, /node/i, text);
  }
  // もっと長いパスの一部・別の場所・execPath が無い時は置き換えない。
  for (const text of [`'C:/Program Files/nodejs/node.exe.cmd' x`, `'D:/C:/Program Files/nodejs/node.exe' x`, `'x/c/Program Files/nodejs/node' x`, `'C:/Program Files/nodejs/node_modules/npm' x`, `'C:/Program Files/Volta/node.exe' x`]) {
    assert.equal(cmdBlankRealNode(text, exec), text, text);
  }
  assert.equal(cmdBlankRealNode('node x', null), 'node x');
  assert.equal(cmdBlankRealNode('node x', 'node'), 'node x', '絶対パスでない execPath では置き換えない');
  assert.equal(cmdRealNode('/c/Program Files/nodejs/node', exec), true);
  assert.equal(cmdRealNode('C:/Program Files/Volta/node.exe', exec), false);
  for (const word of ['node', 'NODE.EXE', './npm', 'C:\\x\\npx.cmd', 'run.BAT', 'python3', 'a/b/volta']) assert.match(word, CMD_ENTRY_CANDIDATE, word);
  for (const word of ['nodes', 'node:fs', 'xnode', 'node.js', 'git', 'a.cmdx']) assert.doesNotMatch(word, CMD_ENTRY_CANDIDATE, word);
});

test('関門に覚える 1 組を渡すと、何回判定しても（3 つの読み方・案件の 2 回目の判定でも）PATH を引くのは 1 回まで（AC-11）', async t => {
  const { gateOfShells } = await import('../tools/lib/command-gate.mjs');
  const { createCmdEntry, cmdEntryPathLookups } = await import('../tools/lib/cmd-entry.mjs');
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'harness-cmd-entry-gate-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'shim'));
  mkdirSync(join(directory, 'real'));
  writeFileSync(join(directory, 'shim', 'node.exe'), '');
  writeFileSync(join(directory, 'real', 'node.exe'), '');
  const entry = createCmdEntry({ platform: 'win32', env: { PATH: join(directory, 'shim') }, execPath: join(directory, 'real', 'node.exe') });
  const start = cmdEntryPathLookups();
  // 字の無い入力・名前の無い入力では 1 回も引かない。
  gateOfShells('node --test tests/x.test.mjs 2>&1 | tail -20', { cmdEntry: entry });
  gateOfShells("git commit -m 'R&D'", { cmdEntry: entry });
  assert.equal(cmdEntryPathLookups() - start, 0);
  for (const product of [null, { frozen: [] }, { frozen: ['docs/product/requirements/'] }]) {
    for (const text of ["node x.mjs 'a&b'", "npm run test -- --grep 'a|b'", 'npx x "$X"', "env node x.mjs 'a>b' && npm test"]) {
      assert.notEqual(gateOfShells(text, { product, cmdEntry: entry }).action, 'none', text);
    }
  }
  assert.equal(cmdEntryPathLookups() - start, 1);
});
