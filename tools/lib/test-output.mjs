// テストの出力先を返すヘルパー。
// テストの生の出力（画像・trace・レポート・ログ）は一時の出力なので、既定では <root>/test-results/<name>/ に出す。
// 証拠として残すと決めた時だけ、環境変数 HARNESS_EVIDENCE_DIR で work/evidence/ の下の新しいフォルダーを指定して書く。
// 証拠は receipt・承認・UI 契約・task が {path, sha256} で束縛するので、commit 済みのファイルがあるフォルダーには書かない。
// Playwright の設定など同期で出力先を決める場所から呼べるよう、同期の関数にしている。hook からは読み込まない。
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { commandResult } from './shared.mjs';

export const EVIDENCE_DIR_ENV = 'HARNESS_EVIDENCE_DIR';
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TIMEOUT_MS = 10_000;
// HEAD の全ファイルの一覧を読むので、既定（10 MiB）より大きく取る。
const LIST_MAX_BUFFER = 64 * 1024 * 1024;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const NEXT_STEP = '新しいフォルダー（日付と内容で名付け、実行ごとに別）を指定するか、指定を外して test-results/ に出してください。';

function firstLine(text) {
  return String(text ?? '').trim().split(/\r?\n/)[0] ?? '';
}

// 1 階層の名前の規則（空・区切り文字・".."・Windows で使えない文字・末尾の点や空白・予約名は不可）。
// 末尾の点・空白は Windows が作る時に落とすので、別の名前に見えて同じフォルダーを指してしまう。
function validName(name) {
  return typeof name === 'string' && name !== '' && !name.includes('..') && !/[\\/:*?"<>|\x00-\x1f]/.test(name) && !/[. ]$/.test(name) && !RESERVED_NAME.test(name);
}

function assertName(name) {
  if (!validName(name)) throw new Error(`テストの出力先の名前は 1 階層のフォルダー名にしてください（空・区切り文字・".."・使えない文字は不可）: ${JSON.stringify(name)}`);
}

// 大文字小文字を区別せずに比べるための形（Unicode の合成形にそろえて小文字にする）。
function folded(text) {
  return text.normalize('NFC').toLowerCase();
}

// root より下の既にある各階層を、ファイルシステム上の実際の綴りに直す。大文字小文字を区別しないファイルシステム（Windows・macOS の既定）では、
// 綴りだけが違う指定（work/evidence/2026-x と WORK/Evidence/2026-X）が同じフォルダーを指すので、git で調べる前に実際の綴りにそろえる。
// 在ると言われたのに一覧に同じ名前が無い時（Windows の 8.3 形式の短い名前など）は、どのフォルダーかを確かめられないので拒否する。無い階層から先は指定のまま。
function actualSpelling(root, folder) {
  const parts = relative(root, folder).split(sep);
  let current = root;
  for (const [index, part] of parts.entries()) {
    try { lstatSync(join(current, part)); }
    catch (error) { if (error.code === 'ENOENT') return join(current, ...parts.slice(index)); throw error; }
    const entries = readdirSync(current);
    const matches = entries.includes(part) ? [part] : entries.filter((entry) => folded(entry) === folded(part));
    if (matches.length !== 1) throw new Error(`${EVIDENCE_DIR_ENV} のパスの実際の綴りを確かめられません: ${join(current, part)}。${NEXT_STEP}`);
    current = join(current, matches[0]);
  }
  return current;
}

// child が parent の下（parent そのものは含まない）にあるか。Windows では大文字・小文字を区別しない（path.relative に従う）。
function inside(parent, child) {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

// root より下の、既にある各階層が symlink（Windows では junction も）でないこと。root より上は案件の置き場所なので見ない。
function assertNoLinks(root, target) {
  let current = root;
  for (const part of relative(root, target).split(sep)) {
    current = join(current, part);
    let stats;
    try { stats = lstatSync(current); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stats.isSymbolicLink()) throw new Error(`${EVIDENCE_DIR_ENV} のパスが symlink（または junction）を通っています: ${current}。リンクの先に証拠を書かないため拒否します。`);
    if (!stats.isDirectory()) throw new Error(`${EVIDENCE_DIR_ENV} のパスの途中がフォルダーではありません: ${current}`);
  }
}

// 大文字小文字を区別しない環境か。Windows・macOS は既定で区別しないので常にそう扱う（区別する設定でも、拒否が増えるだけで上書きは起きない）。
// それ以外は git の core.ignorecase（git が作る時にファイルシステムを調べて決める）に従う。
function caseInsensitive(run) {
  if (process.platform === 'win32' || process.platform === 'darwin') return true;
  const config = run(['config', '--bool', '--get', 'core.ignorecase']);
  return Boolean(config.ok) && String(config.stdout ?? '').trim() === 'true';
}

// 指定したフォルダーの下にある、HEAD に commit 済みのファイル（root からの相対パス）。
// git が無い・Git 管理外・commit が 1 つも無い時は、追跡済みのファイルがあり得ないので空にする。それ以外の失敗は確かめられないので拒否する。
// git の pathspec の照合は大文字小文字を区別する（core.ignorecase でも同じ）ので、接頭辞を git に渡さず、HEAD の一覧をここで照合する。
// 区別しない環境では大文字小文字を区別せずに比べる（手元で消したフォルダーを綴り違いで作り直して、commit 済みのファイルを書き換えることを防ぐ）。
function committedFiles(root, folder, runner) {
  const environment = { ...process.env, LANGUAGE: 'C', LC_ALL: 'C' };
  const run = (args, extra = {}) => {
    try { return runner('git', ['--no-optional-locks', ...args], { cwd: root, timeout: TIMEOUT_MS, env: environment, ...extra }); }
    catch (error) { return { ok: false, status: null, stdout: '', stderr: '', error: error?.message ?? String(error) }; }
  };
  const unverifiable = (result, step) => new Error(`${EVIDENCE_DIR_ENV} のフォルダーに commit 済みの証拠があるかを git で確かめられません（${step}: ${firstLine(result.stderr || result.error) || `終了コード ${result.status}`}）。git の状態を直すか、指定を外して test-results/ に出してください。`);
  const head = run(['rev-parse', '--verify', '-q', 'HEAD']);
  if (!head.ok) {
    if (/ENOENT/.test(String(head.error ?? ''))) return [];
    if (!head.error && /not a git repository/i.test(head.stderr)) return [];
    if (!head.error && head.status === 1 && !String(head.stderr ?? '').trim()) return [];
    throw unverifiable(head, 'git rev-parse');
  }
  const fold = caseInsensitive(run) ? folded : (text) => text;
  const prefix = fold(`${relative(root, folder).split(sep).join('/')}/`);
  const listed = run(['ls-tree', '-r', '--name-only', '-z', 'HEAD'], { maxBuffer: LIST_MAX_BUFFER });
  if (!listed.ok) throw unverifiable(listed, 'git ls-tree');
  return String(listed.stdout ?? '').split('\0').filter((path) => path !== '' && fold(path).startsWith(prefix));
}

// テストの出力先のフォルダーを作って、その絶対パスを返す。
// 既定は <root>/test-results/<name>/（再利用してよい）。env.HARNESS_EVIDENCE_DIR（相対なら root から解決）がある時は、
// それが <root>/work/evidence/ の下で、各階層の名前が name と同じ規則に従い、symlink を通らず、commit 済みのファイルを含まない時だけ
// <値>/<name>/ を返す（既にある階層はファイルシステム上の実際の綴りに直して返す）。
export function testOutputDir(name, { root = PROJECT_ROOT, env = process.env, runner = commandResult } = {}) {
  assertName(name);
  const base = resolve(root);
  const requested = env?.[EVIDENCE_DIR_ENV];
  if (requested === undefined || requested === null || requested === '') {
    const target = join(base, 'test-results', name);
    mkdirSync(target, { recursive: true });
    return target;
  }
  const evidenceRoot = join(base, 'work', 'evidence');
  const requestedFolder = resolve(base, String(requested));
  if (relative(evidenceRoot, requestedFolder) === '') throw new Error(`${EVIDENCE_DIR_ENV} に work/evidence/ そのものは指定できません。${NEXT_STEP}`);
  if (!inside(evidenceRoot, requestedFolder)) throw new Error(`${EVIDENCE_DIR_ENV} は work/evidence/ の下の新しいフォルダーを指してください: ${requested}。テストの出力は test-results/ に出します。`);
  for (const part of relative(evidenceRoot, requestedFolder).split(sep)) {
    if (!validName(part)) throw new Error(`${EVIDENCE_DIR_ENV} に使えない階層名があります（末尾の点・空白、".."、使えない文字、予約名は不可）: ${JSON.stringify(part)}。${NEXT_STEP}`);
  }
  assertNoLinks(base, join(requestedFolder, name));
  const folder = actualSpelling(base, requestedFolder);
  const target = join(folder, name);
  const committed = committedFiles(base, folder, runner);
  if (committed.length) {
    const examples = committed.slice(0, 3).join('、');
    throw new Error(`${EVIDENCE_DIR_ENV} のフォルダー（${relative(base, folder).split(sep).join('/')}）には commit 済みの証拠が ${committed.length} 件あります（例: ${examples}）。追跡済みの証拠は上書きしません。${NEXT_STEP}`);
  }
  mkdirSync(target, { recursive: true });
  // 作った後にも、リンクを通っていないこと・実際の場所が work/evidence/ の下であることを確かめる。
  assertNoLinks(base, target);
  if (!inside(realpathSync(evidenceRoot), realpathSync(target))) throw new Error(`${EVIDENCE_DIR_ENV} の実際の場所が work/evidence/ の下にありません: ${target}`);
  return target;
}
