// cmd.exe を通る入口（shim）の見分け（要件 2026-12-17「cmd を通る入口で起こすコマンドの引数を安全確認で止める」の決めること 1〜3）。
// Windows では、プログラムを起こす入口が引数の行を cmd.exe に読み直させる事がある（Volta で入れた node、.cmd・.bat の入口）。
// ここは 3 つの問いに答えるだけで、判定（止める・承認に回す）はしない:
// - この PC は入口の PC か（inspectCmdEntryMachine・cmdEntryMachine）
// - この語は入口の名前か（cmdEntryName）
// - この値に cmd が読み直す字があるか（cmdRereadCharacters）
// 調べる所だけ fs を読む（statSync・realpathSync）。書き込み・process の起動はしない。platform が win32 でない時は env も fs も触らない。
// 試験と関門から差し替えられるように、platform・env・execPath・fs を引数で受ける（既定は process と node:fs）。
import { realpathSync, statSync } from 'node:fs';

// PATH を引く時の拡張子の順（cmd の PATHEXT の先頭 4 つと同じ順）。
const PROGRAM_EXTENSIONS = ['.com', '.exe', '.bat', '.cmd'];
const BATCH_EXTENSION = /\.(?:cmd|bat)$/i;
// 入口の PC では必ず入口の名前とする語（Volta が入口を置く道具と Volta 自身）。
const ENTRY_NAMES = new Set(['node', 'npm', 'npx', 'yarn', 'yarnpkg', 'pnpm', 'pnpx', 'corepack', 'volta']);
// 入口の PC で、PATH を引いた最初の当たりが入口の時だけ入口の名前とする語。
const PROBED_NAMES = new Set(['python', 'python3', 'py', 'deno', 'bun']);
const VOLTA_VARIABLE = '_volta_tool_recursion';
const VOLTA_SHIM = 'volta-shim.exe';
// cmd が読み直す字。% は別に数える（全部の値を通して 2 つ以上の時だけ）。! は入れない（遅延展開は既定で切）。
const REREAD_CHARACTERS = ['"', '&', '|', '<', '>', '^', '\n', '\r'];

// PATH を引いた回数（この process の中。名前 1 つを PATH の全部のフォルダーで探すのを 1 回と数える）。
// 「hook の 1 回の起動で 1 回より多く PATH を引かない」事を試験で数えるための値。
let pathLookups = 0;
export const cmdEntryPathLookups = () => pathLookups;

const settings = (options = {}) => ({
  platform: options.platform ?? process.platform,
  env: options.env ?? process.env,
  execPath: options.execPath ?? process.execPath,
  statSync: options.fs?.statSync ?? statSync,
  realpathSync: options.fs?.realpathSync ?? realpathSync,
});

// Windows の環境変数の名前は大文字と小文字が違いうる（Path・PATH）。素のオブジェクトでも拾えるように、名前を小文字で比べる。
function environmentValues(env, lowerName) {
  const values = [];
  for (const key of Object.keys(env ?? {})) if (key.toLowerCase() === lowerName && env[key] !== undefined) values.push(String(env[key]));
  return values;
}

const joinPath = (directory, name) => /[\\/]$/.test(directory) ? directory + name : `${directory}/${name}`;
// 同じ場所かを比べる形（\ と / の違い、大文字と小文字を区別しない）。
const comparable = value => String(value).replaceAll('\\', '/').toLowerCase();

// PATH を順に引いた最初の当たり。返す値: { hit: 場所か null, directory, extension, failed }。
// failed は「調べきれなかった」（PATH が 2 つあって値が違う、フォルダーやファイルが読めない）。無いフォルダー・無いファイルは次へ進む。
function findOnPath(name, { env, statSync: stat }) {
  pathLookups += 1;
  const paths = [...new Set(environmentValues(env, 'path'))];
  if (paths.length > 1) return { hit: null, failed: true };
  // Windows の PATH の区切りは ;（この関数は platform が win32 の時だけ呼ばれる。Linux・macOS の上の試験でも ; で区切る）。
  const directories = (paths[0] ?? '').split(';').map(entry => entry.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  for (const directory of directories) {
    for (const extension of PROGRAM_EXTENSIONS) {
      const candidate = joinPath(directory, name + extension);
      try {
        if (stat(candidate).isFile()) return { hit: candidate, directory, extension, failed: false };
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
        return { hit: null, failed: true };
      }
    }
  }
  return { hit: null, failed: false };
}

// 入口の PC かを調べる（覚えない）。返す値: { entry: 真偽, reason, found, execPath }。
// reason: 'not-windows'（実体。何も調べない）・'volta-variable'・'same-file'（実体）・'different-file'・'batch-file'・'not-found'・'lookup-failed'。
// 実体と確かめられない時（見つからない・読めない・途中の例外）は入口（止める側）。
export function inspectCmdEntryMachine(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { entry: false, reason: 'not-windows', found: null, execPath: null };
  let execPath = null;
  try {
    const context = settings(options);
    execPath = String(context.execPath);
    if (environmentValues(context.env, VOLTA_VARIABLE).length > 0) return { entry: true, reason: 'volta-variable', found: null, execPath };
    const found = findOnPath('node', context);
    if (found.failed) return { entry: true, reason: 'lookup-failed', found: null, execPath };
    if (!found.hit) return { entry: true, reason: 'not-found', found: null, execPath };
    if (BATCH_EXTENSION.test(found.extension)) return { entry: true, reason: 'batch-file', found: found.hit, execPath };
    const same = comparable(context.realpathSync(found.hit)) === comparable(context.realpathSync(execPath));
    return { entry: !same, reason: same ? 'same-file' : 'different-file', found: found.hit, execPath };
  } catch {
    return { entry: true, reason: 'lookup-failed', found: null, execPath };
  }
}

// 名前（python など）を PATH で引いた最初の当たりが入口か（覚えない）。.cmd・.bat か、当たりと同じフォルダーに volta-shim.exe がある時に真。
// 見つからない時は偽。調べきれなかった時は真（止める側）。platform が win32 でない時は何も調べずに偽。
export function cmdEntryProgramOnPath(name, options = {}) {
  if ((options.platform ?? process.platform) !== 'win32') return false;
  try {
    const context = settings(options);
    const found = findOnPath(String(name).toLowerCase(), context);
    if (found.failed) return true;
    if (!found.hit) return false;
    if (BATCH_EXTENSION.test(found.extension)) return true;
    try {
      return context.statSync(joinPath(found.directory, VOLTA_SHIM)).isFile();
    } catch (error) {
      return !(error?.code === 'ENOENT' || error?.code === 'ENOTDIR');
    }
  } catch {
    return true;
  }
}

// 語の全体が、実体の node の絶対パスと同じ場所か（\ と /、大文字と小文字、Git Bash の /c/…、.exe の有無は同じ場所とみなす）。
const GIT_BASH_DRIVE = /^\/([a-z])\//;
const location = value => comparable(value).replace(GIT_BASH_DRIVE, '$1:/').replace(/\.exe$/, '');
function sameLocation(word, execPath) {
  if (!execPath) return false;
  const target = location(execPath);
  return /^[a-z]:\//.test(target) || target.startsWith('/') ? location(word) === target : false;
}

// 語の全体が実体の node の場所か（関門が、引用の中の空白のあるパスを 1 語として確かめる時に使う）。
export const cmdRealNode = (word, execPath) => sameLocation(String(word ?? ''), execPath);

// 入力の文字列の中の、実体の node の絶対パス（空白のあるパスも）を、同じ長さの空白に置き換えて返す。
// 関門は入口の名前を、入力の文字列を空白・引用符・区切りの字で割った語から拾う（シェルの読み方に頼らない）。空白のあるパス
// （C:\Program Files\nodejs\node.exe）は割ると最後の語（Files\nodejs\node.exe）が入口の名前に見えるので、割る前にここで除く。
// 除くのは、前が行頭か空白・引用符・= ( ; & | で、後ろ（.exe があればその後ろ）が行末か空白・引用符・; & | ) < > の時だけ
// （もっと長いパスの一部は除かない）。\ と /、ASCII の大文字と小文字、Git Bash の /c/… は同じ場所とみなす。
const REAL_NODE_BEFORE = /[\s"'`=(;&|]/;
const REAL_NODE_AFTER = /[\s"'`;&|)<>]/;
export function cmdBlankRealNode(text, execPath) {
  const source = String(text ?? '');
  if (!execPath) return source;
  const target = location(execPath);
  const drive = /^[a-z]:\//.test(target);
  if (!drive && !target.startsWith('/')) return source;
  const forms = drive ? [target, `/${target[0]}${target.slice(2)}`] : [target];
  const folded = source.replace(/[A-Z\\]/g, character => (character === '\\' ? '/' : character.toLowerCase()));
  let result = source;
  for (const form of forms) {
    for (let at = folded.indexOf(form); at >= 0; at = folded.indexOf(form, at + 1)) {
      let end = at + form.length;
      if (folded.startsWith('.exe', end)) end += 4;
      const before = at === 0 ? '' : folded[at - 1];
      const after = folded[end] ?? '';
      if ((before === '' || REAL_NODE_BEFORE.test(before)) && (after === '' || REAL_NODE_AFTER.test(after))) result = result.slice(0, at) + ' '.repeat(end - at) + result.slice(end);
    }
  }
  return result;
}

// 入口の名前になりうる語の形（名前の一覧か .cmd・.bat で終わる）。関門が、長い入力の語を cmdEntryName に渡す前にふるうための式で、判定はしない。
export const CMD_ENTRY_CANDIDATE = new RegExp(`(?:^|[\\\\/])(?:${[...ENTRY_NAMES, ...PROBED_NAMES].join('|')})(?:\\.exe)?$|\\.(?:cmd|bat)$`, 'i');

// 語（シェルが引用と逃がしの字を読んだ後の値）が入口の名前か。
// options: platform（既定 process.platform）、entryMachine（入口の PC か。真偽）、execPath（実体の node。既定 process.execPath）、
// shimmed（python などの名前を受けて、その名前が入口かを返す関数。既定はどれも入口でない）。
export function cmdEntryName(word, options = {}) {
  if ((options.platform ?? process.platform) !== 'win32') return false;
  const text = String(word ?? '');
  if (!text) return false;
  if (sameLocation(text, options.execPath ?? process.execPath)) return false;
  if (BATCH_EXTENSION.test(text)) return true;
  if (!options.entryMachine) return false;
  const name = text.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
  if (ENTRY_NAMES.has(name)) return true;
  if (PROBED_NAMES.has(name)) return Boolean(options.shimmed?.(name));
  return false;
}

// 値の配列に、cmd が読み直す字があるか。当たった字の一覧を返す（無ければ空の配列）。
// " & | < > ^ LF CR は 1 つでもあれば当たり。% は全部の値を通して 2 つ以上の時だけ当たり。
export function cmdRereadCharacters(values) {
  const texts = (Array.isArray(values) ? values : [values]).map(value => String(value ?? ''));
  const found = REREAD_CHARACTERS.filter(character => texts.some(text => text.includes(character)));
  let percents = 0;
  for (const text of texts) for (const character of text) if (character === '%') percents += 1;
  if (percents >= 2) found.push('%');
  return found;
}

// 調べた結果を覚える 1 組（hook の 1 回の起動で 1 つ）。入口の PC かは 1 回、python などの名前は名前ごとに 1 回だけ PATH を引く。
// 返す値: { platform, execPath, inspect(), entryMachine(), shimmed(name), entryName(word) }。
export function createCmdEntry(options = {}) {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  let inspected = null;
  const names = new Map();
  const inspect = () => inspected ??= inspectCmdEntryMachine(options);
  const entryMachine = () => inspect().entry;
  const shimmed = name => {
    const key = String(name).toLowerCase();
    if (!names.has(key)) names.set(key, cmdEntryProgramOnPath(key, options));
    return names.get(key);
  };
  // 入口の PC かは、.cmd・.bat と実体の node の場所で決まらない語の時だけ調べる（platform が win32 でなければ調べない）。
  const entryName = word => {
    if (platform !== 'win32') return false;
    if (cmdEntryName(word, { platform, entryMachine: false, execPath })) return true;
    if (!cmdEntryName(word, { platform, entryMachine: true, execPath, shimmed: () => true })) return false;
    return cmdEntryName(word, { platform, entryMachine: entryMachine(), execPath, shimmed });
  };
  return { platform, execPath, inspect, entryMachine, shimmed, entryName };
}

// 既定の引数（process の platform・env・execPath と node:fs）の 1 組。process の中で 1 つだけ作る。
let shared = null;
export const defaultCmdEntry = () => shared ??= createCmdEntry();

// 入口の PC か（真偽）。引数なしで呼んだ時は process の中で 1 回だけ調べて覚える。差し替えの引数を渡した時は覚えない。
export function cmdEntryMachine(options) {
  if (options === undefined || Object.keys(options).length === 0) return defaultCmdEntry().entryMachine();
  return inspectCmdEntryMachine(options).entry;
}
