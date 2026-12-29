// 開発中プロジェクトでの編集の記録漏れを防ぐ補助。安全の境界（sandbox）でも承認でもない。
// 0.9.0で編集前の届け出（change record等）を廃止した。ここでは次の2点だけを扱う。
// 1. 安全装置・管理記録・hookや資格情報の設定の直接編集と、プロジェクトの外の編集を拒否する。
// 2. この会話（host）が編集したファイルと記録の操作を覚え、終了時に記録が無ければ、
//    小さな変更（3件以下）は自動で作業ログへ残し、注意が必要な箇所の変更は作業メモ（log か作業記録）を1回求める。
//    3件を超える変更は、開いている作業記録があればその作業記録への checkpoint を（log では済まない）、
//    作業記録が無ければ作業メモ（log）を1回求める。案件がGitのリポジトリなら、応答の最初の時点の差分を基準にして、
//    シェルでの改名・移動・一括置換もGitの差分から数える。
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { assertNoSecrets, atomicWrite, cleanInline, exists, pathInside, repoRelative, sha256, withWaitingLock, writeJson } from './shared.mjs';
import { sessionRecords } from './session-state.mjs';
import { languageProfile, lastAssistantText } from './language-guard.mjs';
import { cdArguments, cdTarget, cygdrivePath, detachedOuterPlaces, movesProcessDirectory, parentScope, parseReadings, pathShell, pipelineWriteTargets, respelledPaths, shellPath, shellPaths, stripLongPath } from './shell-parse.mjs';
import { NOT_WRAPPERS, harnessCli } from './command-policy.mjs';
import { harnessManagedPath } from './distribution.mjs';
import { frozenVerdictArtifacts } from './verdict.mjs';
import { FORMAT_READ_BATCH, FORMAT_READ_LIMIT, isFormat3File } from './document-format.mjs';
import { boundConversation, conversationFromHookInput, noteCheckpointRequest, readClaims, recordResponseEnd } from './work-claims.mjs';

const EDIT_TOOL = /edit|write|create|patch|replace|insert|delete|notebook/;
// プロジェクト内で直接編集させない場所: ハーネスの安全装置、専用コマンドで管理する記録、設定、エディターの自動承認、
// どの階層でもエージェントが自動で読む指示ファイル（AGENTS.md・CLAUDE.md・CLAUDE.local.md）。
// 審判の記録（work/verdict/）と受領証（work/reviews/ の *.task-receipt.json・*.receipt.json）も専用コマンドの記録。
// 駆動役の記録（work/drive/ の状態 JSON と出来事 jsonl）も drive コマンドだけが書く記録。
// hook が残す deny の記録（work/hook-events/<id>-deny-*.json）と、それを含むフォルダーごと・名前の分からない（glob の）消し方も止める。
// drive はこの記録で implementer を止めるので、implementer に消させない（hook 自身は fs で書くので影響しない）。他の hook-events のファイルは止めない。
// review の下書き（work/reviews/<名>.json）は止めない（task seal の流れに要る）。
const PROTECTED = /^(?:\.git(?:\/|$)|\.harness(?:\/|$)|\.claude(?:\/|$)|\.github(?:\/|$)|harness(?:\/|$)|tools(?:\/|$)|work\/(?:tasks|project-state|approvals|verdict|drive)(?:\/|$)|work\/hook-events\/?$|work\/hook-events\/(?:[^/]*-deny-[^/]*|[^/]*[*?[][^/]*)$|work\/reviews\/(?:[^/]+\/)*[^/]+\.(?:task-)?receipt\.json$|product\.config\.json$|harness\.config\.json$|platform\.config\.json$|\.vscode\/settings\.json$|[^/]+\.code-workspace$)|(?:^|\/)(?:AGENTS|CLAUDE)(?:\.local)?\.md$/i;
// 場所に関係なく書き換えさせない設定: hook、エージェントの設定、Databricksの資格情報、エディターの自動承認。
// 表記の違い（~、$HOME、..、//、8.3形式の短い名前、リンク）を実体のpathに直してから判定する。
const SENSITIVE_ANYWHERE = /(?:^|\/)(?:\.claude\/settings(?:\.local)?\.json$|\.github\/hooks\/|\.claude\.json$|\.databrickscfg$|\.vscode\/settings\.json$|[^/]+\.code-workspace$|\.copilot\/)/i;
// 置き場所が分からない書込み（cdの行き先が変数など）でも止める、ハーネス固有の制御ファイルの名前。
const CONTROL_NAME = /^(?:agent-hook\.mjs|edit-records\.mjs|language-guard\.mjs|command-policy\.mjs|platform\.mjs|product\.config\.json|harness\.config\.json|platform\.config\.json|(?:AGENTS|CLAUDE)(?:\.local)?\.md)$/i;
// 文書と記録は製品の変更として数えない（それ自体が記録であるため）。作業記録と作業ログの編集は記録として数える。
// 開いている作業記録がある時、3件を超える変更を解除できるのは作業記録（work/sessions/）への記録だけ。作業ログ（work/log/）では解除しない。
const RECORD_AREA = /^(?:docs|work)\//;
const RECORD_FILE = /^work\/(?:sessions|log)\/[^/]+\.md$/i;
const SESSION_FILE = /^work\/sessions\//i;
// 1ファイルでも作業メモを求める、影響が広い・戻しにくい箇所。
const RISKY = [
  /^resources\//, /(?:^|\/)databricks\.ya?ml$/i, /(?:^|\/)app\.ya?ml$/i, /(?:^|\/)migrations?\//i, /\.sql$/i,
  /(?:^|\/)(?:auth|permissions?|security|secrets?|acl)(?:\/|\.|$)/i, /(?:^|\/)package(?:-lock)?\.json$/i,
  /(?:^|\/)(?:pyproject\.toml|requirements[^/]*\.txt|uv\.lock|poetry\.lock)$/i, /(?:^|\/)\.env/i,
];
const SMALL_CHANGE_FILES = 3;
// 形 3 の要件の正本の組の置き場。終了時に、この応答で組が変わったかだけを見る（変わった時だけ hook が点検を 1 回走らせる。
// tools/lib/requirements-stop.mjs）。上の記録の対象・判定（docs/ は数えない）は変えず、別の印（state.requirements）として覚える。
// 形 2 の文書（直下の .md で doc_format が 3 でない物）は組に数えない。
const REQUIREMENTS_SET = 'docs/product/requirements';
const REQUIREMENTS_PATH = /^docs\/product\/requirements\//;
const REQUIREMENTS_TOP_DOCUMENT = /^docs\/product\/requirements\/[^/]+\.md$/i;
// 指紋の上限: 見るファイルとフォルダーの数（形を確かめるために読む直下の .md もこの中で数える。上限は document-format.mjs の
// FORMAT_READ_LIMIT と同じ）。1 つの .md から読むのは先頭の FORMAT_HEAD_BYTES だけ（front matter だけを見る。isFormat3File）。
// 超えたら指紋を取らない（その応答は編集の印だけで判定する）。正本の組は製品に 1 組で、上限は実際の組より十分大きい。
const REQUIREMENTS_FINGERPRINT_LIMIT = FORMAT_READ_LIMIT;
const REQUIREMENTS_EDIT_LIMIT = 50;
// 終了時（hook の stop）に今の指紋を取り直す時間の上限（requirementsChanged。stop の持ち時間の残りがこれより短ければ残りまで）。
export const REQUIREMENTS_CHANGED_STOP_MS = 2000;

export async function isProduct(root) { return exists(pathInside(root, 'product.config.json')); }
export const protectedPath = name => PROTECTED.test(name);
export const riskyPath = name => RISKY.some(pattern => pattern.test(name));

function runtimeFile(root, input) {
  const id = input?.session_id ?? input?.sessionId;
  const key = typeof id === 'string' && id.trim() && id.length <= 512 ? sha256(id) : 'default';
  return pathInside(root, `.harness/runtime/edits/${key}.json`);
}
// 並行したhook呼出しでの一時的なlock競合は短く待つ（補助の記録のため、待っても取れなければ記録を諦める）。
// deadline（Date.now() の時刻）を渡すと、待つのはその時刻まで（hook の残りの時間の内）。
const RECORD_LOCK_WAIT_MS = 2000;
const withRecordLock = (path, action, deadline = Infinity) => withWaitingLock(path, action, { waitMs: Math.max(0, Math.min(RECORD_LOCK_WAIT_MS, deadline - Date.now())), label: '作業の記録' });
// 記録の補助（trackBaseline・trackEdits・trackCommand）の時間の締め切り。hook（tools/agent-hook.mjs）は判定の時間の予算の外でこれらを呼ぶので、
// hook の起動から決めた時刻（RECORD_DEADLINE_MS。tools/lib/hook-policy.mjs）を deadline に渡し、過ぎていれば始めず、Git・lock の待ち・書き込み先ごとのループも打ち切る。
const pastDeadline = deadline => Date.now() >= deadline;
// 書き込み先ごとのループを打ち切る時に、記録を書き終えるために残す時間（状態の読み書きと lock）。
const RECORD_WRITE_MS = 200;
const INCOMPLETE_REASON = '書き込み先が多く、hook の時間の内に記録しきれませんでした';
const EDITS_LATE_REASON = 'hook の時間の内に編集の対象を記録できませんでした';
const BASELINE_LATE_REASON = 'hook の時間の内に Git の差分の基準を取れませんでした';
// 記録の補助が締め切りで仕事を始めない・打ち切った時に、記録しきれなかった印（incomplete）だけを残す（終了時の確認が作業メモを求める）。
// 締め切りまでに書ける時だけ書く（lock の待ちも締め切りまで）。仕事は締め切りの RECORD_WRITE_MS 前で止め、この印を書く時間を残す。
async function markIncomplete(root, input, reason, deadline) {
  if (pastDeadline(deadline)) return;
  await updateState(root, input, async state => { state.incomplete = { at: new Date().toISOString(), reason }; }, deadline);
}

async function readState(file) {
  const empty = { schemaVersion: 2, edits: {}, records: [] };
  if (!await exists(file)) return empty;
  try {
    const state = JSON.parse(await readFile(file, 'utf8'));
    if (!state || typeof state.edits !== 'object' || Array.isArray(state.edits)) return empty;
    // 0.9.0候補の初期形式（ファイル名→時刻）を読み替える。
    const edits = Object.fromEntries(Object.entries(state.edits).map(([name, value]) => [name, typeof value === 'string' ? { at: value, existed: true } : value]));
    const baseline = state.baseline && typeof state.baseline === 'object' && !Array.isArray(state.baseline) ? { baseline: state.baseline } : {};
    // 書き込み先が多く記録しきれなかった印（trackEdits）。
    const incomplete = state.incomplete && typeof state.incomplete === 'object' && Number.isFinite(Date.parse(state.incomplete.at)) ? { incomplete: state.incomplete } : {};
    // 要件の正本の組の印（応答の最初の指紋 fingerprint と、編集ツールで触れた組のファイル edited: { 相対パス: 時刻 }）。
    const requirements = readRequirementMarks(state.requirements);
    return { schemaVersion: 2, edits, records: Array.isArray(state.records) ? state.records : [], ...baseline, ...incomplete, ...(requirements ? { requirements } : {}) };
  } catch { return empty; }
}
function readRequirementMarks(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const marks = {};
  if (typeof value.fingerprint === 'string' && value.fingerprint) marks.fingerprint = value.fingerprint;
  if (value.edited && typeof value.edited === 'object' && !Array.isArray(value.edited)) {
    const edited = Object.entries(value.edited).filter(([name, at]) => REQUIREMENTS_PATH.test(name) && typeof at === 'string' && Number.isFinite(Date.parse(at)));
    if (edited.length) marks.edited = Object.fromEntries(edited.slice(-REQUIREMENTS_EDIT_LIMIT));
  }
  return Object.keys(marks).length ? marks : null;
}

// 要件の正本の組の指紋: 組のファイル（形 2 の文書を除く。表示/・変更/ などの下も含む）の相対パス・大きさ・更新時刻の一覧の sha256。
// 編集ツールを通らない変更（シェルでの写し・requirements import・requirements views --write）も、応答の最初と終了時の指紋の違いで分かる。
// deadline（Date.now() の時刻）を過ぎた時と、上の上限を超えた時は null（指紋を取らない）。組が無い時も空の一覧の指紋を返す。
// 1 件ずつ開くと開く待ちが積み重なるので、フォルダーごとにファイルを FORMAT_READ_BATCH 件ずつまとめて読み（形の確認と stat）、
// まとまりの間で締め切りを見る。行は並べ替えてから hash するので、読む順に依らず 1 件ずつ読んだ時と同じ指紋になる。
export async function requirementsFingerprint(root, { deadline = Infinity } = {}) {
  const rows = [];
  let seen = 0, gaveUp = false;
  const row = async (name, full, top) => {
    if (top && /\.md$/i.test(name) && !await isFormat3File(full)) return;
    try { const info = await stat(full); rows.push(`${name}\t${info.size}\t${info.mtimeMs}`); } catch { /* 読む間に消えた物は数えない */ }
  };
  const walk = async (directory, relative) => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    // 見るファイルとフォルダーの数は、フォルダーを読んだ時点で数える（合計が上限を超えれば、どの順に読んでも null）。
    seen += entries.length;
    if (gaveUp || pastDeadline(deadline) || seen > REQUIREMENTS_FINGERPRINT_LIMIT) { gaveUp = true; return; }
    const files = [];
    for (const entry of entries) {
      const name = relative ? `${relative}/${entry.name}` : entry.name, full = join(directory, entry.name);
      if (entry.isDirectory()) { await walk(full, name); if (gaveUp) return; continue; }
      if (entry.isFile()) files.push([name, full]);
    }
    for (let start = 0; start < files.length; start += FORMAT_READ_BATCH) {
      if (pastDeadline(deadline)) { gaveUp = true; return; }
      await Promise.all(files.slice(start, start + FORMAT_READ_BATCH).map(([name, full]) => row(name, full, !relative)));
    }
  };
  await walk(pathInside(root, REQUIREMENTS_SET), '');
  if (gaveUp || pastDeadline(deadline)) return null;
  return sha256(rows.sort().join('\n'));
}

// ---- pathの解決 ----
// Windowsのpathは大文字小文字を区別しない（d:\… と D:\… は同じ場所）。
const fold = process.platform === 'win32' ? text => text.toLowerCase() : text => text;
const within = (path, base) => fold(path).startsWith(fold(base.endsWith(sep) ? base : base + sep));
const slash = path => path.replaceAll('\\', '/');
// ~・$HOME・$env:USERPROFILE・%USERPROFILE%・$PWD などを展開し、引用符と長いパスの接頭辞（\\?\・\\.\・//?/・//./。shell-parse の stripLongPath）を外す。
function expandHead(value) {
  const home = homedir();
  return stripLongPath(String(value).trim().replace(/^["']+|["']+$/g, ''))
    .replace(/^(?:~|\$HOME|\$\{HOME\}|\$env:(?:USERPROFILE|HOME)|%USERPROFILE%)(?=$|[\\/])/i, home)
    .replace(/^(?:\$PWD|\$\{PWD\}|\$\(pwd\)|%CD%)(?=$|[\\/])/i, '.');
}
// Windows は名前の末尾の空白と点を無視する（harness /router.json・harness./router.json は harness/router.json）ので、どの OS でも外して同じ場所とみなす（. と .. は変えない）。
const trimNames = path => path.replace(/(?<=[^\\/.])[ .]+(?=[\\/]|$)/g, '');
// Windows（NTFS）は、名前の最初の : より後ろをストリームの指定として読む（CLAUDE.local.md::$DATA は CLAUDE.local.md の本体、
// .harness::$INDEX_ALLOCATION・.harness:$I30:$INDEX_ALLOCATION は .harness のフォルダー、AGENTS.md:foo は AGENTS.md の名前付きのストリーム）。
// まだ無い名前は実体の path に直せない（realpath が失敗する）ので、先頭のドライブ（X:。ドライブ相対の C:AGENTS.md を含む）を除くパスの各部分について、
// 最初の : より後ろを落とす。: で始まる部分は、その場所のフォルダー自身（.）と読む。win32 以外では変えない（POSIX の a:b は普通の名前）。
const STREAM_NAMES = process.platform === 'win32';
function dropStreams(path) {
  if (!STREAM_NAMES) return path;
  const drive = /^[A-Za-z]:/.test(path) ? 2 : 0;
  if (path.indexOf(':', drive) < 0) return path;
  return path.slice(0, drive) + path.slice(drive).replace(/[^\\/]+/g, (part) => {
    const at = part.indexOf(':');
    return at < 0 ? part : at === 0 ? '.' : part.slice(0, at);
  });
}
// パスの文字列の読み方。
// - expandWritten: 書かれたままの読み方（ストリームの指定を落とさない。今までの読み方）。
// - pathReadings: 判定に使う読み方の全部。書かれたままの読み方が先頭で、ストリームの指定を落とした読み方（実体の名前）が違う時だけ後ろに足す。
//   書込み先・cd の行き先・git -C の場所は、どの読み方でも判定し、どれかが止めるなら止める（今 deny の入力が緩くならないことを作りで保つ）。
//   同じ場所を指す別の書き方を足す時（シェルごとの表記など）は、ここに読み方を足す。
// - 前置きの \??\（NT の名前の書き方。bash のリダイレクト・cp・cmd・.NET はこの形でも同じファイルを開く）は \\?\ と同じ場所を指すので、
//   \\?\ に置き換えた読み方（後ろが X: ならドライブからのパス、UNC\ なら UNC、それ以外は \\?\ の時と同じ扱い。ストリームの指定を落とした読み方を含む）を
//   後ろに足す。書かれたままの読み方は先頭に残す（編集の道具の \??\… は、書かれたままの読み方が案件の外なので deny のまま）。
//   PowerShell・cmd の語は先に \ を / にそろえてから来るので、区切りは \ と / のどちらでも読む（長いパスの前置きの //?/ と同じ）。
// - 先頭のドライブ（X:）の直後が点（と空白）だけの部分（C:.\tools・C:..\x）は、そのドライブの今の場所からの相対パス（ドライブ相対）。
//   trimNames は : の直後の点も「名前の末尾の点」として落とし、ドライブの根からのパス（C:\tools）と読む。この読み方は残し、
//   点を落とさない読み方（ドライブの 2 字の後ろだけに trimNames をかける。ストリームの指定を落とした読み方も）を、違う時だけ後ろに足す。
//   実体の読み方（最後の読み方。locate が使う）は、ドライブ相対の読み方になる。
const expandWritten = value => trimNames(expandHead(value));
const NT_PREFIX = /^[\\/]\?\?[\\/]/;
const DRIVE_DOTS = /^[A-Za-z]:[ .]/;
const trimAfterDrive = path => path.slice(0, 2) + trimNames(path.slice(2));
function pathReadings(value) {
  const head = expandHead(value), written = trimNames(head), dropped = trimNames(dropStreams(head));
  const readings = dropped === written ? [written] : [written, dropped];
  if (DRIVE_DOTS.test(head)) for (const each of [trimAfterDrive(head), trimAfterDrive(dropStreams(head))]) if (!readings.includes(each)) readings.push(each);
  if (NT_PREFIX.test(head)) for (const each of pathReadings('\\\\?\\' + head.slice(4))) if (!readings.includes(each)) readings.push(each);
  return readings;
}
// 読み方のどれかが相対パスか（ドライブ相対の C:.\x は、書かれたままの読み方ではドライブの根からの絶対パスで、点を落とさない読み方では相対パス）。
const relativeReading = path => pathReadings(path).some(text => !isAbsolute(text));

// ---- 実体の場所 ----
// 実在する最も深い祖先の実体のpath（real。8.3形式の短い名前・ジャンクション・シンボリックリンクを解決）と、その先のまだ無い名前の並び（rest）。
// どの祖先も解けなければ null。
function walkUp(absolute) {
  const rest = [];
  for (let current = absolute; ;) {
    try { return { real: realpathSync.native(current), rest: rest.reverse() }; }
    catch {
      const parent = dirname(current);
      if (parent === current) return null;
      rest.push(basename(current));
      current = parent;
    }
  }
}
// walkUp と同じ結果。parents（親のフォルダー → その walkUp の結果）があれば、同じフォルダーの下の書込み先で親を辿り直さない
// （realpath は 1 回が重く、書込み先の数に比例する時間のほとんどを占める）。
function resolveExisting(absolute, parents) {
  if (!parents) return walkUp(absolute);
  try { return { real: realpathSync.native(absolute), rest: [] }; } catch { /* 無い・辿れない。親から辿る */ }
  const parent = dirname(absolute);
  if (parent === absolute) return null;
  if (!parents.has(parent)) parents.set(parent, walkUp(parent));
  const above = parents.get(parent);
  return above && { real: above.real, rest: [...above.rest, basename(absolute)] };
}
// 実体のpath。まだ無い部分はそのまま付け足す（どの祖先も解けなければ元のまま）。行き先の無いリンクは辿らない（今までの読み方）。
function realPath(absolute) {
  const found = walkUp(absolute);
  return found ? join(found.real, ...found.rest) : absolute;
}
// リンク（symlink・junction。lstat がリンクと答える物）の行き先。リンクでない・無い時は null、行き先を読めない時は UNREADABLE_LINK。
const UNREADABLE_LINK = Symbol('unreadable-link');
function linkTarget(path, links) {
  if (links?.has(path)) return links.get(path);
  let target = null;
  try {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      try { target = readlinkSync(path); } catch { target = UNREADABLE_LINK; }
    }
  } catch { target = null; }
  links?.set(path, target);
  return target;
}
// 行き先の無いリンクを辿る回数の上限。超えたら場所を判定できないものとして止める（リンクの輪を含む）。
const LINK_HOPS = 16;
// 実体の場所。realpath は行き先の無いリンク（まだ無い .vscode へ向けた junction、まだ無い AGENTS.local.md へ向けた symlink）で失敗し、
// リンクの名前のままになる。解けなかった最初の名前がリンクなら行き先を読み、その場所から解き直す（行き先がさらにリンクなら LINK_HOPS 回まで）。
// - plain: 今までの読み方（行き先の無いリンクを辿らない。realPath と同じ）。
// - absolute: 行き先の無いリンクを辿った先（辿る物が無ければ plain と同じ）。exists はそこに物が実在するか。
// - unresolved: 辿りきれなかった（上限を超えた・輪になっている・行き先を読めない）。absolute は辿るのをやめた場所。
// 同じ場所に戻った時（リンクの輪）は、上限まで回さずに辿りきれないものとする（同じ場所からは同じ辿り方になるので、上限まで回しても結果は同じ。
// 輪になった junction は realpath の失敗が 1 回数十ミリ秒かかり、上限まで回すと 1 件で 1 秒を超える）。
function realPlace(absolute, memo) {
  let current = absolute, plain = null, visited = null;
  for (let hop = 0; ; hop += 1) {
    const found = resolveExisting(current, memo?.parents);
    const here = found ? join(found.real, ...found.rest) : current;
    plain ??= here;
    if (!found?.rest.length) return { absolute: here, plain, unresolved: false, exists: Boolean(found) };
    const target = linkTarget(join(found.real, found.rest[0]), memo?.links);
    if (target === null) return { absolute: here, plain, unresolved: false, exists: false };
    if (target === UNREADABLE_LINK || hop >= LINK_HOPS || visited?.has(fold(here))) return { absolute: here, plain, unresolved: true, exists: false };
    (visited ??= new Set()).add(fold(here));
    // 相対の行き先は、リンクのあるフォルダー（実体）から読む。
    current = resolve(found.real, target, ...found.rest.slice(1));
  }
}
// 1 回の判定の中で調べた場所の覚え（書込み先の場所・親のフォルダーの実体・リンクの行き先・根の実体）。
// hook の判定（hook-policy.mjs の policyJudgment）は全体をこの中で走らせ、管理ファイルの判定・要件の承認の前の確認・重なりの確認・
// loop の保護・hardlink の確認が、同じ書込み先を 1 度だけ調べる。外から直接呼ばれた関数は、その呼び出しの中だけで覚える。
// 覚えは判定をまたいで残さない（判定の間にファイルの置き方が変わっても、古い場所で判定しない）。
const placeMemo = new AsyncLocalStorage();
export function withPlaceMemo(action) {
  return placeMemo.getStore() ? action() : placeMemo.run({ places: new Map(), parents: new Map(), links: new Map(), roots: new Map() }, action);
}
function realRootOf(root, memo) {
  if (memo?.roots.has(root)) return memo.roots.get(root);
  const real = realPath(resolve(root));
  memo?.roots.set(root, real);
  return real;
}
// 書込み先の場所の読み方。1 つの読み方は { absolute: 実体のpath, name: リポジトリ内なら相対path（外なら null）, unresolved, exists }。
// - all: 判定に使う読み方の全部。今までの読み方（書かれたまま・行き先の無いリンクを辿らない）が先頭で、ストリームの指定を落とした読み方と、
//   行き先の無いリンクを辿った読み方が違う時だけ後ろに足す。どれかが止めるなら止める（今 deny の入力が緩くならないことを作りで保つ）。
// - primary: 実体の読み方（ストリームの指定を落とし、行き先の無いリンクを辿った先）。製品の変更の名前（productChangeNames）の先頭に使う
//   （変更の数え方は、同じ場所だけを調べる下の locate を使う）。
const nameIn = (absolute, realRoot) => within(absolute, realRoot) ? slash(absolute.slice(realRoot.length).replace(/^[\\/]+/, '')) : null;
function placesOf(root, base, value) {
  const memo = placeMemo.getStore(), from = base ?? root, key = `${root}\u0000${from}\u0000${value}`;
  const known = memo?.places.get(key);
  if (known) return known;
  const realRoot = realRootOf(root, memo), all = [], seen = new Map();
  let primary = null;
  for (const text of pathReadings(value)) {
    const found = realPlace(resolve(from, text), memo);
    for (const [absolute, followed] of [[found.plain, false], [found.absolute, true]]) {
      let place = seen.get(fold(absolute));
      if (!place) {
        place = { absolute, name: nameIn(absolute, realRoot), unresolved: false, exists: false };
        seen.set(fold(absolute), place);
        all.push(place);
      }
      if (followed) { place.unresolved ||= found.unresolved; place.exists ||= found.exists; }
      primary = place;
    }
  }
  const places = { primary, all };
  memo?.places.set(key, places);
  return places;
}
// 書込み先の実体の場所（placesOf の primary と同じ場所。absolute と name だけ）。変更の数え方・一覧の下の決まった場所など、止める判定でない所で使う
// （実体の読み方だけを調べる。書込み先の数に比例する記録の補助で、読み方の数だけ場所を調べない）。
function locate(root, base, value) {
  const memo = placeMemo.getStore();
  const { absolute } = realPlace(resolve(base ?? root, pathReadings(value).at(-1)), memo);
  return { absolute, name: nameIn(absolute, realRootOf(root, memo)) };
}
// 実在の通常のファイルで、名前が 2 つ以上ある（hardlink）か。別の名前から同じ中身を指すので、書き換わる場所（ほかの名前）を判定できない。
// hardlink は realpath で直らない。場所ごとに 1 度だけ調べる。
function hardlinked(place) {
  if (place.linked === undefined) {
    place.linked = false;
    if (place.exists) {
      try { const info = statSync(place.absolute); place.linked = info.isFile() && info.nlink > 1; } catch { /* 調べる間に消えた物は数えない */ }
    }
  }
  return place.linked;
}
// リンクの行き先を辿りきれない書込み先を止める理由。
const unresolvedLinkReason = target => `書込み先（${target}）のリンクの行き先を辿りきれない（リンクが輪になっている、${LINK_HOPS} 回を超えて続く、または行き先を読めない）ため、書き込まれる場所を判定できず止めました。リンクを通らない実体のパスで指定してください。`;
// プロジェクトの外でも編集してよい場所: 一時フォルダーと、エージェントの記憶・計画の保存先（設定・hook・指示のファイルは含まない）。
// 実体のpathを求めた置き場所は、ホームと一時フォルダーが同じ間は覚えておく（一覧の中のファイルを 1 つずつ確かめる時に何度も解決しない）。
let homePlaces = null;
function homePlacesOf() {
  const key = `${homedir()}\u0000${tmpdir()}`;
  if (homePlaces?.key !== key) {
    const allowed = [tmpdir(), join(homedir(), '.claude', 'projects'), join(homedir(), '.claude', 'plans')].map(base => realPath(resolve(base)));
    if (process.platform !== 'win32') allowed.push('/tmp', '/private/tmp');
    homePlaces = { key, allowed, claude: realPath(resolve(homedir(), '.claude')) };
  }
  return homePlaces;
}
function allowedOutside(absolute) {
  return homePlacesOf().allowed.some(base => within(absolute, base));
}
// エージェントの設定の置き場所（~/.claude の記憶・計画以外、~/.copilot）。
function agentHome(absolute) {
  const { claude } = homePlacesOf();
  return (within(absolute, claude) || fold(absolute) === fold(claude)) && !allowedOutside(absolute);
}
const cwdOf = (root, input) => typeof input?.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : root;

const SETTINGS_REASON = 'hook・エージェント・Databricksの資格情報・エディターの自動承認の設定は、安全装置のためエージェントが変更できません。変更が必要なら理由を利用者に説明してください。';
const protectedReason = (name, via = '') => `「${name}」はハーネスの安全装置、エージェントへの指示、または専用コマンドで管理する記録のため、${via ? via + '書き換え' : '直接編集'}できません。taskは node tools/harness.mjs task …、承認は approval create などの専用コマンドを使ってください。ハーネス自体の変更は更新手順で行います。`;

// ---- 承認済みの審判の凍結 ----
// 承認済み（decision: approved）の verdict-contract に属するファイル（要件・テスト仕様・全 checks[].files）は、直接編集もシェルからの書込みも止める。
// 承認はあるが verdict JSON が読めない session があれば、docs/product/requirements/ と docs/product/tests/ の全体を止める（fail-closed）。
// hook は会話の session を特定できないので、承認済みのものを全部走査する（読むだけ、lock は取らない）。実装コードは止めない。
const FROZEN_DOCS = /^docs\/product\/(?:requirements|tests)\//i;
const FROZEN_REASON = '承認済みの審判です。変えるなら `verdict revise` で人の承認を取り直してください。';
const frozenReason = name => `${FROZEN_REASON}（${name}）`;
const unreadableReason = (name, sessions) => `${FROZEN_REASON}（${name}: 承認済みの verdict-contract（${sessions.join('、')}）の verdict JSON が読めないため、docs/product/requirements/ と docs/product/tests/ の全体を止めています）`;
// 1回のhookの判定の中で、凍結対象は最初に必要になった時に1度だけ読む。走査自体が失敗した時も凍結無しにはせず、読めなかったものとして扱う。
function frozenChecker(root) {
  let loaded = null;
  const load = () => (loaded ??= frozenVerdictArtifacts(root).catch(() => ({ paths: [], unreadable: ['不明'] })));
  return {
    // 案件内の相対path（locate の name）が凍結対象なら理由を返す。
    async path(name) {
      if (!name) return null;
      const { paths, unreadable } = await load();
      if (paths.some(path => fold(path) === fold(name))) return frozenReason(name);
      if (unreadable.length && FROZEN_DOCS.test(name)) return unreadableReason(name, unreadable);
      return null;
    },
    // 凍結対象の相対path の一覧（パイプの入力で渡すフォルダーの一覧の判定）。
    async list() { return (await load()).paths; },
    // スクリプト（node -e 等）の中に凍結対象の名前が書かれていれば理由を返す。
    async script(code) {
      const { paths } = await load();
      const text = fold(code);
      const hit = paths.find(path => text.includes(fold(path)) || text.includes(fold(path.replaceAll('/', '\\'))));
      return hit ? frozenReason(hit) : null;
    },
  };
}

// 製品の編集として拒否すべきならその理由（日本語）を返す。拒否しないならnull。
// 書き込み先は読み方の全部（placesOf の all）で判定し、どれかが止めるなら止める。
// 場所の覚え（withPlaceMemo）は hook の判定の全体が持つ（ここでは包まない。直接呼ばれた時は書き込み先ごとに調べる）。
export async function productEditDenial(root, tool, targets, input = {}) {
  const frozen = frozenChecker(root); // 読むのは最初に必要になった時だけ
  if (!EDIT_TOOL.test(tool) || !await isProduct(root)) return null;
  for (const target of targets) {
    for (const { absolute, name, unresolved } of placesOf(root, cwdOf(root, input), target).all) {
      if (SENSITIVE_ANYWHERE.test(slash(absolute)) || agentHome(absolute)) return SETTINGS_REASON;
      // リンクの行き先を辿りきれない書き込み先は、プロジェクトの外と同じく止める（一時フォルダーの中でも、行き先が分からないので通さない）。
      if (unresolved) return unresolvedLinkReason(target);
      if (name === null) {
        if (allowedOutside(absolute)) continue;
        return `プロジェクトの外のファイル（${target}）は、このプロジェクトの作業では編集しません。一時ファイルはOSの一時フォルダーを使い、ほかの場所の変更が必要なら利用者に確認してください。`;
      }
      if (protectedPath(name)) return protectedReason(name);
      const reason = await frozen.path(name);
      if (reason) return reason;
    }
  }
  return null;
}

// 編集ツールの書き込み先のうち、製品の変更に当たるもの（案件の中で docs/・work/ の外。trackEdits の数え方と同じ）の相対path。
// 案件の外（一時フォルダーなど）は含めない。編集ツールでない・案件でない時は空（判定は productEditDenial と trackEdits のまま）。
// 要件の承認の前の製品の編集の確認と、別の会話の編集との重なりの確認（hook-policy.mjs）が、工程・台帳を読む前に書き込み先を分けるために使う。
// 書き込み先ごとに、実体の名前（ストリームの指定を落とし、行き先の無いリンクを辿った先。src/app.ts::$DATA は src/app.ts）を先頭に、
// ほかの読み方の名前（今までの読み方）も返す。どの読み方かで製品の変更なら確認の対象にする（今 ask の入力が緩くならない）。
export async function productChangeNames(root, tool, targets, input = {}) {
  if (!EDIT_TOOL.test(tool) || !targets.length || !await isProduct(root)) return [];
  return withPlaceMemo(() => {
    const names = [];
    for (const target of targets) {
      const { primary, all } = placesOf(root, cwdOf(root, input), target), own = new Set();
      for (const { name } of [primary, ...all]) {
        if (!name || RECORD_AREA.test(name) || own.has(name)) continue;
        own.add(name);
        names.push(name);
      }
    }
    return names;
  });
}

// 編集ツールの書き込み先のうち、実在の通常のファイルで名前が 2 つ以上ある（hardlink）最初の物（書かれた文字列）。無ければ null。
// 別の名前から同じ中身を指すので、書き換わる場所（ほかの名前）が守る場所かを判定できない。hook-policy.mjs が対話では ask、無人では deny にする。
// 案件だけで見る（管理ファイルの判定と同じ範囲）。場所は問わない（一時フォルダーに作った hardlink 越しでも、案件の中の同じ中身が書き換わる）。
export async function hardlinkedTarget(root, tool, targets, input = {}) {
  if (!EDIT_TOOL.test(tool) || !targets.length || !await isProduct(root)) return null;
  return withPlaceMemo(() => targets.find(target => placesOf(root, cwdOf(root, input), target).all.some(hardlinked)) ?? null);
}
export const hardlinkReason = (target, unattended) => `「${target}」は別の名前から同じ中身を指すファイルなので、書き換わる場所を判定できない（hardlink。同じ中身に名前が 2 つ以上ある）ため、${unattended ? '無人の実行では止めます' : '承認を求めます'}。ほかの名前が守る場所（安全装置・エージェントへの指示・設定・承認済みの審判）でないことを確かめてから通すか、写しを作り直して（リンクを切って）から書いてください。`;

// 編集ツールの書き込み先の、根からの相対の名前（実体の場所に直した後。読み方の全部）。根の外の読み方は数えない。
// 自律ループの保護（hook-policy.mjs）が、書かれた文字列に加えてこの名前でも保護対象を見る（短い名前・ストリームの指定・./ などの別の書き方）。
// 案件でない根（ハーネス本体など）でも使う。unresolved: リンクの行き先を辿りきれない書き込み先がある（場所を判定できない）。
export function editTargetNames(root, targets, input = {}) {
  return withPlaceMemo(() => {
    const names = new Set();
    let unresolved = false;
    for (const target of targets) {
      for (const place of placesOf(root, cwdOf(root, input), target).all) {
        if (place.unresolved) unresolved = true;
        if (place.name !== null) names.add(place.name);
      }
    }
    return { names: [...names], unresolved };
  });
}

// ---- シェルの書込み先の推定 ----
const verbOf = token => token.replace(/^[&.]$/, '').replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
const WRITE_VERB = /^(?:cp|copy|copy-item|cpi|tee|tee-object|out-file|set-content|sc|add-content|ac|new-item|ni|clear-content|clc|mv|move|move-item|mi|rm|del|erase|rd|rmdir|remove-item|ri|unlink|shred|rename|ren|rename-item|rni|truncate|touch|ln|link|install|rsync|xcopy|robocopy|mklink|fsutil|tar|unzip|expand-archive|compress-archive|curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|dd|sed|perl|git)$/;
// 前置き・ランナーの引数の中から取り出さない書込みのコマンドの名前（readingTargets の wrapped）。パッケージの導入・結び付けの下位コマンド
// （npm install harness・pip install tools、npm link・yarn link・pnpm link・bun link・brew link・ip link）は、ファイルを写す install・hardlink を作る link として読まない。
const NOT_WRAPPED_VERBS = new Set(['install', 'link']);
// hardlink（同じ中身を指す別の名前）を作る形。作った後は、別の名前への書き込みで元の中身が書き換わるので、元（写す元）も確かめる（守る場所なら止める）。
// - ln は、-s・--symbolic が無い時（-sf のように束ねた形と、--sy からの略した形を含む）。
// - cp は、-l・--link がある時（-al のように束ねた形と、略した形を含む）。PowerShell の cp・copy は Copy-Item の別名
//   （-l は -LiteralPath の略で、ただの写し）なので数えない。
// - fsutil hardlink create <新しい名前> <元>（下の targetsOf）。
// - link <元> <新しい名前>（coreutils。下の targetsOf）。
// - New-Item -ItemType HardLink … -Value <元>（下の newItemLinkSources）。
// 束ねた短い旗は、値を取る旗（-S 接尾辞・-t フォルダー）より前の文字だけを旗として読む（-Ssuffix・-tsrc の s・l は値の一部で、旗ではない）。
// どれも Git Bash の bash 5.2 と Windows PowerShell 5.1 で、一時フォルダーの守らない名前どうしで確かめた（2026-12-18。cp -lp・-li・-lP・--li、ln -Li、link、
// New-Item の -ItemType・-Type・-it と -Value・-Target・-va、-名前:値 の形は、どれも名前を 1 つ増やした）。
const LN_SYMBOLIC = /^(?:-[A-RT-Za-su-z]*s|--sy(?:m(?:b(?:o(?:l(?:i(?:c)?)?)?)?)?)?$)/;
const CP_LINK = /^(?:-[A-RT-Za-su-z]*l|--l(?:i(?:n(?:k)?)?)?$)/;
// New-Item（別名 ni）が hardlink を作る形の元。-ItemType（別名 -Type）の値が HardLink の時の、-Value（別名 -Target）の値。
// 名前は、ほかと区別できる 2 文字からの略（-it・-ty・-va・-ta）と、-名前:値 の形も読む。hardlink を作る形でなければ空。
const NEW_ITEM_KIND = ['itemtype', 'type'], NEW_ITEM_SOURCE = ['value', 'target'];
function newItemLinkSources(args) {
  const sources = [];
  let hard = false;
  for (let cursor = 0; cursor < args.length; cursor += 1) {
    const match = /^-([A-Za-z]{2,})(?::(.*))?$/s.exec(args[cursor]);
    if (!match) continue;
    const name = match[1].toLowerCase(), value = match[2] !== undefined ? match[2] : args[cursor + 1];
    if (value === undefined || value === '') continue;
    if (NEW_ITEM_KIND.some(full => full.startsWith(name))) { if (/^["']*hardlink["']*$/i.test(value)) hard = true; }
    else if (NEW_ITEM_SOURCE.some(full => full.startsWith(name))) sources.push(value.replace(/^["']+|["']+$/g, ''));
  }
  return hard ? sources : [];
}
// 値を取るPowerShellの引数（名前と、省略できる最短の長さ）。
const PS_VALUED = [['destination', 3], ['destinationpath', 3], ['path', 3], ['literalpath', 2], ['lp', 2], ['pspath', 3], ['filepath', 3], ['target', 3], ['outfile', 3], ['name', 2], ['value', 3], ['itemtype', 3], ['encoding', 3], ['erroraction', 3], ['include', 3], ['exclude', 3], ['filter', 3]];
// パスを取るPowerShellの引数（-名前:値 の名前の前方一致を、この順で正式な名前にそろえる）。
const PS_PATH_PARAMETERS = ['path', 'pspath', 'literalpath', 'lp', 'filepath', 'destination', 'destinationpath', 'target', 'outfile', 'name'];
// PowerShell の書込みのコマンドの別名（PowerShell として読む時だけ cmdlet と同じに扱う。curl・wget は PowerShell 7 では別のプログラムなので含めない）。
// 位置引数で中身を取る PowerShell の命令（Set-Content・Add-Content と別名）。
const CONTENT_VERBS = new Set(['set-content', 'sc', 'add-content', 'ac']);
// 値を取らない PowerShell の旗のうち、中身を書く命令で普通に使う物（正式な名前だけ。-名前:値 の形も読む）。
const KNOWN_SWITCHES = new Set(['force', 'nonewline', 'passthru', 'whatif', 'confirm', 'append', 'noclobber']);
const knownFlag = token => token.startsWith('-') && (KNOWN_SWITCHES.has(token.replace(/^-+/, '').replace(/[:=].*$/, '').toLowerCase()) || PS_VALUED.some(([full, minimum]) => parameter(token, full, minimum)));
const PS_WRITE_ALIASES = new Set(['cpi', 'copy', 'cp', 'mi', 'move', 'mv', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'ni', 'sc', 'ac', 'clc', 'rni', 'ren', 'iwr', 'irm', 'tee']);
// PowerShellの引数名は、ほかと区別できる長さまで省略できる（-Dest、-LiteralP など）。
const parameter = (token, full, minimum) => {
  const name = token.replace(/^-+/, '').replace(/[:=].*$/, '').toLowerCase();
  return token.startsWith('-') && name.length >= minimum && full.startsWith(name);
};
// 写し先・移し先。写し先がフォルダーの時は元の名前で置かれるため「写し先/元の名前」も書込み先とみなす。
// 写す元が1つで、写し先がファイル名らしい時（拡張子があり、区切りで終わらない。AGENTS.md → AGENTS.md.bak）はフォルダーとして扱わない。
// 中身をまとめて写す形（src/.、rsync の src/、robocopy、最上位の保護対象の名前に当たりうる src/*）は contents として返す。
const TOP_PROTECTED = ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', 'product.config.json', 'harness.config.json', 'platform.config.json', 'tools', 'harness', '.claude', '.github', '.harness', '.git', '.vscode', 'work'];
const fileLike = destination => !/[\\/]$/.test(destination) && !['.', '..'].includes(destination) && /\.[A-Za-z0-9]{1,8}$/.test(basename(destination));
const braces = name => { const match = name.match(/^(.*)\{([^{}]*,[^{}]*)\}(.*)$/); return match ? match[2].split(',').map(part => match[1] + part + match[3]) : [name]; };
const globMatches = (pattern, name) => new RegExp('^' + pattern.replace(/[.+^$(){}|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i').test(name);
// PowerShellの配列の「,」で分ける。波かっこの中（{a,b}）の「,」では分けない。
function splitList(value) {
  const parts = [];
  let depth = 0, current = '';
  for (const character of String(value)) {
    if (character === '{') depth += 1; else if (character === '}') depth = Math.max(0, depth - 1);
    if (character === ',' && depth === 0) { parts.push(current); current = ''; } else current += character;
  }
  parts.push(current);
  return parts.filter(Boolean);
}
// 写し先が既にフォルダーとしてある時は、名前に点があってもフォルダーとして扱う（apps/web.v2、案件のフォルダーが sales.app など）。
const isFolder = path => { try { return statSync(path).isDirectory(); } catch { return false; } };
const existingDirectory = (base, destination) => base !== null && pathReadings(destination).some(text => isFolder(resolve(base, text)));
function placed(destinations, sources, slashMeansContents = false, base = null) {
  const found = [...destinations], list = sources.flatMap(splitList);
  for (const directory of destinations) {
    if (list.length <= 1 && fileLike(directory) && !existingDirectory(base, directory)) continue;
    for (const source of list) {
      const name = basename(source.replace(/[\\/]+$/, ''));
      if (!name || name === '.' || (slashMeansContents && /[\\/]$/.test(source))) { found.push({ contents: directory }); continue; }
      for (const each of braces(name)) {
        if (!/[*?[\]]/.test(each)) found.push(join(directory, each));
        else if (TOP_PROTECTED.some(top => globMatches(each, top))) found.push({ contents: directory });
      }
    }
  }
  return found;
}
// shell: 引数を読むシェル。PowerShell・cmd（と、どのシェルで書いても PowerShell の cmdlet）の引数は、
// 先に \ を区切りにそろえてから、-C・写し先の判定（fileLike・existingDirectory）・元の名前（basename）・join・locate に渡す（shell-parse の shellPath）。
// platform: OS の種類（win32 の bash の /c/… を C:/… と読む）。/cygdrive/x/… を含む時は、読み替えた読み方と書いたままの読み方
// （読み替える前と同じ読み方。読み替える前の判定を弱めないために残す。Git Bash の実際の / は Git の導入先で、その読み替えは別に行う）の書込み先の和を返す
// （shell-parse の shellPaths。後の shellTargets が重複を除く）。
// 引数に、同じ場所を指す別の書き方（PowerShell の provider の表記、bash の ~+・/proc/self/cwd・/proc/self/root・/proc/cygdrive。shell-parse の
// respelledPaths）がある時は、読み替えた引数での書込み先も足す（書かれたままの読み方の書込み先は残す。後の shellTargets が重複を除く）。
// everyPlace が偽の時（場所の候補の 2 つ目から）は、読み替えた読み方のうち、場所によらない書込み先（fixedPath）を足さない（1 つ目の候補で足してある）。
// 読み替えた読み方が 2 つある引数（provider の表記を重ねた形。表記を 1 つ外した読み方と、全部外した読み方）がある時は、どちらの引数でも求める（respelledReadings）。
function commandTargets(program, rawArgs, base, shell = 'bash', platform = process.platform, everyPlace = true) {
  const found = commandTargetsAs(program, rawArgs, base, shell, platform);
  if (rawArgs.some(value => cygdrivePath(value, pathShell(program, shell), platform))) found.push(...commandTargetsAs(program, rawArgs, base, shell, null));
  if (!WRITE_VERB.test(program)) return found;
  for (const respelled of respelledReadings(rawArgs, pathShell(program, shell), platform)) {
    for (const target of commandTargetsAs(program, respelled.args, base, shell, platform)) if (everyPlace || !fixedPath(target.path)) found.push(target);
  }
  return found;
}
// どの場所から読んでも同じ場所を指すパスか（ドライブからの絶対パスと、サーバーと共有の名前まである UNC。win32 以外は / で始まるパス）。
// 読み方の全部（pathReadings）が同じ頭を持ち、node の resolve が読む場所（base）に関係なく同じ場所にする形だけを数える。
// win32 の区切り 1 つで始まるパス（\x）と共有の名前の無い \\x（どちらも今のドライブで決まる）、ドライブだけのパス（C:x）、\??\ と \\?\・\\.\ の残りは数えない
// （数えない形は、今までどおり場所の候補ごとに調べる）。
const fixedPath = path => {
  const head = expandHead(path);
  return process.platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/])/.test(head) : head.startsWith('/');
};
// 相対の provider の表記（FileSystem::tools\x）は、PowerShell の今の場所ではなく、コマンドを始めた場所から読まれる。今の場所から読む書込み先
// （上の commandTargets）に加えて、始めた場所（starts）ごとに、その場所からの絶対パスにした引数での書込み先を返す。
// 絶対パスにした書込み先は場所の候補によらないので、コマンドごとに 1 回だけ求める（base は、ほかの相対の引数を読む場所。その書込み先は commandTargets と重なる）。
// 始めた場所が分からない時（null）は、場所の分からない書込みとして読む。
function startTargets(program, rawArgs, base, shell, platform, starts) {
  if (!starts.length || !WRITE_VERB.test(program)) return [];
  const argumentShell = pathShell(program, shell);
  return respelledReadings(rawArgs, argumentShell, platform).flatMap(respelled => !respelled.relative ? [] : starts.flatMap(start => start === null
    ? commandTargetsAs(program, respelled.args, null, shell, platform)
    : commandTargetsAs(program, rawArgs.map(token => respellToken(token, argumentShell, platform, start, respelled.level).text), base, shell, platform)));
}
// 引数の語の中のパスを読み替える。見るのは、語そのもの、-名前:値・--名前=値・名前=値（dd の of= など）の値、PowerShell の「,」で並べた要素。
// start: 相対の provider の表記を、この場所からの絶対パスにする（undefined なら相対のまま。今の場所から読む）。
// level: 読み替えた読み方が 2 つある語（provider の表記を重ねた形）で使う読み方。0 は 1 つ目（表記を 1 つ外した読み方。今までの読み方）、
// 1 は最後（表記を全部外した読み方）。読み方が 1 つの語は、どちらでも同じ。
// 返す値: { text: 読み替えた語, changed: 読み替えたか, relative: 相対の provider の表記があったか, deeper: 読み方が 2 つある所があったか }。
const INLINE_VALUE = /^(--?[\w-]+[=:]|[A-Za-z_]\w*=)(.+)$/s;
const fromStart = (start, path) => resolve(start, path.replace(/^["']+|["']+$/g, '').replaceAll('\\', '/'));
function respellToken(token, shell, platform, start, level = 0) {
  let changed = false, relative = false, deeper = false;
  const one = value => {
    const readings = respelledPaths(value, shell, platform);
    if (!readings.length) return value;
    if (readings.length > 1) deeper = true;
    const found = level ? readings.at(-1) : readings[0];
    changed = true;
    // bash の読み替えた後の /c/…（/proc/cygdrive/c/…・/proc/self/root/c/…）は、ここでドライブのパスにする（名前=値 の値は、後の shellPath が語の先頭しか見ないため）。
    if (!found.start) return shell === 'powershell' ? found.path : shellPath(found.path, shell, platform);
    relative = true;
    return start === undefined ? found.path : fromStart(start, found.path);
  };
  const read = value => shell === 'powershell' && value.includes(',') ? value.split(',').map(one).join(',') : one(value);
  const inline = INLINE_VALUE.exec(token);
  const text = inline ? inline[1] + read(inline[2]) : read(token);
  return { text, changed, relative, deeper };
}
// 読み替えた引数の並び（{ args, relative: 相対の provider の表記があるか, deeper, level }）。読み替える所が無ければ null。
function respelledArguments(rawArgs, shell, platform, level = 0) {
  // 速い出口: 読み替える書き方の字（provider の ::、bash の ~・proc）が無い。cmd には読み替える書き方が無い。
  if (shell === 'cmd' || !rawArgs.some(token => shell === 'powershell' ? token.includes('::') : token.includes('~') || token.includes('proc'))) return null;
  const read = rawArgs.map(token => respellToken(token, shell, platform, undefined, level));
  return read.some(each => each.changed) ? { args: read.map(each => each.text), relative: read.some(each => each.relative), deeper: read.some(each => each.deeper), level } : null;
}
// 読み替えた引数の並びの全部。1 つ目は今までの読み方（respelledArguments の level 0）。読み方が 2 つある語がある時だけ、最後の読み方（level 1）の並びを足す。
// 読み替える所が無ければ空。
function respelledReadings(rawArgs, shell, platform) {
  const first = respelledArguments(rawArgs, shell, platform);
  if (!first) return [];
  return first.deeper ? [first, respelledArguments(rawArgs, shell, platform, 1)] : [first];
}
// xcopy・robocopy・mklink の切り替え（/y・/e・/d など）。読み替える前の語で判定する（win32 の bash の /y を Y:/ と読まない）。
const COPY_SWITCH = /^\/[a-z0-9:+-]{1,12}$/i;
const SWITCH_VERBS = ['xcopy', 'robocopy', 'mklink'];
// platform が null の時は /c/… を読み替えない（書いたままの読み方）。
function commandTargetsAs(program, rawArgs, base, shell, platform) {
  const verb = program;
  if (!WRITE_VERB.test(verb)) return [];
  const argumentShell = pathShell(verb, shell);
  // PowerShellの配列（a, b）は1つの値にまとめる（写す元・消す対象では後で「,」で分ける）。
  const args = [];
  const switches = SWITCH_VERBS.includes(verb);
  for (const token of rawArgs.map(value => switches && COPY_SWITCH.test(value) ? value : shellPath(value, argumentShell, platform))) { if (args.length && args.at(-1).endsWith(',')) args[args.length - 1] += token; else args.push(token); }
  // 値を取る短い引数はコマンドごとに違う（rm -d は値を取らない、unzip -d は取る）。
  const valued = {
    cp: ['-t', '--target-directory'], mv: ['-t', '--target-directory'], install: ['-t', '--target-directory'], ln: ['-t', '--target-directory'],
    tar: ['-C', '--directory', '-f', '--file'], unzip: ['-d'], curl: ['-o', '--output'], wget: ['-O', '--output-document'],
  }[verb] ?? [];
  const named = [], positional = [];
  const at = base;
  if (verb === 'git') {
    // git [-C dir] checkout/restore/rm/mv/clean <path>: 別の版へ戻す・消す。ブランチの切替や apply の中身は判定しない。
    // -C の場所は読み方の全部（pathReadings）を候補にする（普通の書き方は 1 つ）。
    let cursor = 0, places = [at];
    while (cursor < args.length && args[cursor].startsWith('-')) {
      if (args[cursor] === '-C' && args[cursor + 1] !== undefined) {
        const texts = pathReadings(args[cursor + 1]);
        places = [...new Set(places.flatMap(place => place === null ? [null] : texts.map(text => resolve(place, text))))];
        cursor += 2;
      }
      else cursor += /^-c$/.test(args[cursor]) ? 2 : 1;
    }
    if (!/^(?:checkout|restore|rm|mv|clean)$/i.test(args[cursor] ?? '')) return [];
    const subcommand = args[cursor].toLowerCase(), rest = args.slice(cursor + 1);
    // 索引だけを変える操作（restore --staged、rm --cached）は作業中のファイルを書き換えない。
    if (subcommand === 'restore' && rest.includes('--staged') && !rest.some(token => token === '--worktree' || token === '-W')) return [];
    if (subcommand === 'rm' && rest.includes('--cached')) return [];
    return rest.filter(token => token !== '--' && !token.startsWith('-')).flatMap(path => places.map(place => ({ path, base: place })));
  }
  if ((verb === 'sed' || verb === 'perl') && !args.some(token => /^(?:-i|--in-place|-[a-z]*i)/.test(token))) return [];
  // fsutil は hardlink create だけを読む（ほかの操作は今までどおり書込み先として数えない）。
  if (verb === 'fsutil' && !(/^hardlink$/i.test(args[0] ?? '') && /^create$/i.test(args[1] ?? ''))) return [];
  const hardlink = (verb === 'ln' && !args.some(token => LN_SYMBOLIC.test(token))) || (verb === 'cp' && argumentShell !== 'powershell' && args.some(token => CP_LINK.test(token)));
  // PowerShell のコマンド（cmdlet と、PowerShell として読む時の別名）か。-名前:値 の名前を推し量るのはこの時だけ（curl -o:x などの読み方は変えない）。
  const powershellCommand = argumentShell === 'powershell' && (verb.includes('-') || PS_WRITE_ALIASES.has(verb));
  for (let cursor = 0; cursor < args.length; cursor += 1) {
    const token = args[cursor];
    const inline = token.match(/^(--[\w-]+|-[A-Za-z]+)[=:](.+)$/);
    if (/^of=/.test(token)) named.push(['of', token.slice(3)]);
    else if (inline && token.startsWith('--')) named.push([inline[1].toLowerCase(), inline[2]]);
    // PowerShell の -名前:値（-LiteralPath:x・-L:x・-Pa:x・-De:x）は、名前がパスを取る引数のどれかの前方一致なら（1 文字から）、その正式な名前の旗として読む。
    // 正式な名前そのものでない時（-L:・-Fi:・-T: は Filter・ToSession などかもしれない）は推し量りとして印を付け、下で「読む」「読まない」の両方の書込み先を合わせる。
    // 値は長いパスの接頭辞を外す（引数は先に \ を / にしてあるので //?/ の形でも外す）。パスでない旗（-Recurse:$true・-Value:x・-Filter:*.json）は値が付いているので、次の語を値に取らずに読み飛ばす。
    else if (inline && token[inline[1].length] === ':' && powershellCommand) {
      const name = inline[1].slice(1).toLowerCase(), full = PS_PATH_PARAMETERS.find(each => each.startsWith(name));
      // 3 つ目は推し量りの印（略した名前そのもの。正式な名前なら null）。
      if (full) named.push(['-' + full, stripLongPath(inline[2]), name !== full ? name : null]);
    }
    // Windows PowerShell 5.1 の curl・wget は Invoke-WebRequest の別名なので、-OutFile:x（3 文字からの略）を書込み先として読む（curl 自身の 1 文字の旗とは重ならない）。
    else if (inline && token[inline[1].length] === ':' && argumentShell === 'powershell' && (verb === 'curl' || verb === 'wget') && inline[1].length >= 4 && 'outfile'.startsWith(inline[1].slice(1).toLowerCase())) {
      named.push(['-outfile', stripLongPath(inline[2])]);
    }
    else if (token.startsWith('-') && token.length > 1) {
      const takesValue = valued.includes(token) || PS_VALUED.some(([full, minimum]) => parameter(token, full, minimum));
      if (takesValue && args[cursor + 1] !== undefined) named.push([token, args[++cursor]]);
    } else if (switches && COPY_SWITCH.test(token)) continue;
    else positional.push(token);
  }
  // 推し量った旗があれば、旗ごとに「パスとして読む」「読まない（位置引数で求める）」の組み合わせをすべて試し、書込み先の和を返す
  // （判定は足す向きにしか変わらない）。同じ略した名前（-F: を何度も）は PowerShell では同じ引数なので、まとめて 1 つとして読む・読まないを決める。
  // 推し量った名前が 6 種類を超える時は、全部読む・全部読まない・1 種類だけ読まない・1 種類だけ読むに絞る。
  const groups = [...new Set(named.map(entry => entry[2]).filter(Boolean))];
  const readings = [];
  if (groups.length <= 6) for (let mask = 0; mask < 2 ** groups.length; mask += 1) readings.push(new Set(groups.filter((_, bit) => mask & (1 << bit))));
  else {
    readings.push(new Set(), new Set(groups));
    for (const group of groups) readings.push(new Set([group]), new Set(groups.filter(other => other !== group)));
  }
  // readings の各要素は「読まない」推し量りの名前。書込み先は重複を除いて返す（読み方の数だけ同じ書込み先を後の検査に渡さない）。
  const found = new Map();
  for (const skipped of readings) {
    for (const item of targetsOf(verb, named.filter(entry => !skipped.has(entry[2])), positional, at, hardlink)) {
      const key = typeof item === 'string' ? 'p' + item : item.link !== undefined ? 'l' + item.link : 'c' + item.contents;
      if (!found.has(key)) found.set(key, item);
    }
  }
  // hardlink を作る形の ln・cp の元は、- で始まる語が値を取らない読み方でも求める（値を取るのは、そのコマンドの -t・--target-directory だけ）。
  // 上の読み方は、束ねた短い旗・略した長い旗（cp -lp・-li・-lP・--li、ln -Li）を PowerShell の値を取る引数の略（-LP・-LiteralPath）と読み、
  // 次の語（元）を旗の値として取り込む。足すのは元だけ（書込み先の読み方は変えない）。
  if (hardlink) {
    const plainNamed = [], plainPositional = [];
    for (let cursor = 0; cursor < args.length; cursor += 1) {
      const token = args[cursor], inline = token.match(/^(--[\w-]+)=(.+)$/);
      if (inline) plainNamed.push([inline[1].toLowerCase(), inline[2]]);
      else if (token.startsWith('-') && token.length > 1) { if (valued.includes(token) && args[cursor + 1] !== undefined) plainNamed.push([token, args[++cursor]]); }
      else plainPositional.push(token);
    }
    // 文字列（書込み先）は足さない（文字列にも link という名前の関数があるので、種類を先に見る）。
    for (const item of targetsOf(verb, plainNamed, plainPositional, at, true)) if (typeof item !== 'string' && item.link !== undefined && !found.has('l' + item.link)) found.set('l' + item.link, item);
  }
  // New-Item -ItemType HardLink の -Value（別名 -Target）は hardlink の元（上の読み方は、-Value を書き込む中身として読み飛ばす）。
  if (verb === 'new-item' || verb === 'ni') for (const link of newItemLinkSources(args)) if (!found.has('l' + link)) found.set('l' + link, { link });
  // PowerShell の -LiteralPath（別名 -LP）だけで渡した値は、ワイルドカードとして広がらない（字のままの名前）。印を付けて、後の判定が実物へ広げない。
  // 推し量った -名前:値、ほかの引数や位置引数にも同じ値がある時は、印を付けない（広がる読み方で確かめる）。
  const literalKey = key => parameter(key, 'literalpath', 2) || parameter(key, 'lp', 2);
  const literal = new Set(powershellCommand ? named.filter(entry => literalKey(entry[0]) && !entry[2]).map(entry => entry[1]) : []);
  // 中身を書く PowerShell の命令（Set-Content・Add-Content と別名）の、位置で決まる中身も、ファイルの名前ではないので同じ印を付ける
  // （.gitignore へ書く '*.json' を、書込み先の型として広げない）。パスの位置引数は、-Path・-LiteralPath が無ければ 1 つ目で、残りが中身。
  // あれば位置引数は全部中身。-Value があれば位置引数はパス。Out-File の 2 つ目からの位置引数（文字コード）も名前ではない。
  // 推し量った -名前:値 がある時は、どれがパスか決められないので印を付けない。字のままの判定は、印があっても今までどおり受ける。
  // - で始まる語（PowerShell が - と同じに読む長いダッシュを含む）が全部、知っている旗（値を取る PS_VALUED の略、値を取らない KNOWN_SWITCHES）の時だけ印を付ける。
  // 知らない旗・短すぎる略（-Va・-En）が 1 つでもあれば、その値が位置引数にずれて読まれているかもしれないので、印を付けない（広げて確かめる）。
  const written = new Set();
  if (powershellCommand && !named.some(entry => entry[2]) && args.every(token => !/^[-\u2013\u2014\u2015]./.test(token) || knownFlag(token))) {
    const has = (...names) => named.some(([key]) => names.some(([full, minimum]) => parameter(key, full, minimum)));
    const pathNamed = has(['path', 3], ['literalpath', 2], ['lp', 2], ['pspath', 3], ['filepath', 3]);
    if (CONTENT_VERBS.has(verb)) for (const value of pathNamed ? positional : has(['value', 3]) ? [] : positional.slice(1)) written.add(value);
    else if (verb === 'out-file') for (const value of positional.slice(pathNamed ? 0 : 1)) written.add(value);
    if (!pathNamed) for (const value of positional.slice(0, 1)) written.delete(value);
  }
  for (const entry of named) if (!literalKey(entry[0]) || entry[2]) { literal.delete(entry[1]); written.delete(entry[1]); }
  for (const value of positional) literal.delete(value);
  for (const value of written) literal.add(value);
  return [...found.values()].flatMap(item => typeof item === 'string' ? splitList(item).map(path => literal.has(item) ? { path, base: at, literal: true } : { path, base: at })
    : item.link !== undefined ? [{ path: item.link, base: at, linkSource: true }] : [{ path: item.contents, base: at, contents: true }]);
}
// 名前付きの引数（named）と位置引数から、コマンドの書込み先（パスの文字列か { contents }）を求める。
// hardlink: hardlink を作る形の ln・cp（commandTargetsAs が旗から決める）。この時は元も { link } として返す（書込み先ではなく、守る場所なら止める元）。
function targetsOf(verb, named, positional, at, hardlink = false) {
  const value = test => named.filter(([key]) => test(key)).map(([, path]) => path);
  const destination = value(key => parameter(key, 'destination', 3) || parameter(key, 'destinationpath', 3));
  const paths = value(key => parameter(key, 'path', 3) || parameter(key, 'literalpath', 2) || parameter(key, 'pspath', 3) || parameter(key, 'filepath', 3) || parameter(key, 'lp', 2) || parameter(key, 'target', 3) || parameter(key, 'outfile', 3));
  let found;
  switch (verb) {
    case 'copy-item': case 'cpi': case 'move-item': case 'mi': {
      // 書込み先は -Destination。無ければ、-Path があれば最初の、無ければ2番目の位置引数。移動は元の場所も消える。
      const sources = paths.length ? paths : positional.slice(0, 1);
      found = placed(destination.length ? destination : paths.length ? positional.slice(0, 1) : positional.slice(1, 2), sources, false, at);
      if (verb === 'move-item' || verb === 'mi') found = found.concat(sources);
      break;
    }
    case 'cp': case 'copy': case 'mv': case 'move': case 'install': case 'ln': case 'rsync': case 'xcopy': {
      // bash・cmd は最後の位置引数（-t があればその値）。PowerShellの別名（copy・move）の -Destination も見る。移動は元の場所も消える。
      const directories = [...value(key => ['-t', '--target-directory'].includes(key)), ...destination];
      const sources = directories.length ? [...paths, ...positional] : positional.slice(0, -1);
      found = placed(directories.length ? directories : positional.slice(-1), sources, verb === 'rsync', at);
      if (verb === 'mv' || verb === 'move') found = found.concat(sources);
      // hardlink を作る形は、元も確かめる。ln に名前が 1 つだけの形（今の場所に同じ名前のリンクを作る）は、その名前が元。
      if (hardlink) found = found.concat((sources.length || verb !== 'ln' ? sources : positional.slice(0, 1)).flatMap(splitList).map(link => ({ link })));
      break;
    }
    case 'robocopy': found = placed(positional.slice(1, 2), positional.length > 2 ? positional.slice(2) : ['*'], false, at); break;
    case 'mklink': found = positional.slice(0, 1); break;
    // fsutil hardlink create <新しい名前> <元>（commandTargetsAs がこの形だけを通す）: 新しい名前は書込み先、元は hardlink の元。
    case 'fsutil': found = [...positional.slice(2, 3), ...positional.slice(3, 4).map(link => ({ link }))]; break;
    // coreutils の link <元> <新しい名前>: 新しい名前は書込み先、元は hardlink の元。位置引数がちょうど 2 つの形だけを読む
    // （MSVC のリンカー link.exe の /OUT:a.exe a.obj b.obj … のような、語の数が違う形は書込み先として数えない）。
    case 'link': found = positional.length === 2 ? [positional[1], { link: positional[0] }] : []; break;
    case 'tar': found = value(key => ['-C', '--directory'].includes(key)); break;
    case 'unzip': found = value(key => key === '-d'); break;
    // Expand-Archive は、-DestinationPath が無ければ、-Path があれば最初の、無ければ 2 番目の位置引数が行き先（Expand-Archive x.zip .claude）。
    case 'expand-archive': found = destination.length ? destination : paths.length ? positional.slice(0, 1) : positional.slice(1, 2); break;
    case 'compress-archive': found = destination; break;
    case 'curl': found = value(key => ['-o', '--output'].includes(key)).concat(paths); break;
    // PowerShell の wget（Invoke-WebRequest の別名）の -OutFile も書込み先。
    case 'wget': found = value(key => ['-O', '--output-document'].includes(key)).concat(value(key => parameter(key, 'outfile', 3))); break;
    case 'invoke-webrequest': case 'iwr': case 'invoke-restmethod': case 'irm': found = paths; break;
    case 'dd': found = value(key => key === 'of'); break;
    case 'new-item': case 'ni': {
      const names = value(key => parameter(key, 'name', 2));
      const parents = paths.length ? paths : positional.slice(0, 1);
      found = names.length ? parents.flatMap(parent => names.map(name => join(parent, name))).concat(names) : [...parents, ...positional];
      break;
    }
    default:
      // 移動・削除・tee・sed -i・PowerShellのcmdletは、名前付きのpathとすべての位置引数を書込み対象とみなす。
      found = [...destination, ...paths, ...positional];
  }
  return found;
}
// スクリプトの中での書込み（node -e、python -c、PowerShellの .NET など）は、書込みの関数と保護対象の名前が並ぶ時だけ止める。
const SCRIPT_WRITE = /(?:writeFile(?:Sync)?|appendFile(?:Sync)?|createWriteStream|rmSync|rmdirSync|unlinkSync|renameSync|copyFileSync|cpSync|WriteAll(?:Text|Bytes|Lines)|AppendAll(?:Text|Lines)|\[IO\.File\]::(?:Delete|Move|Copy|Replace)|shutil\.(?:copy\w*|move|rmtree)|os\.(?:remove|unlink|rename|replace)|write_(?:text|bytes)|open\([^)]*,\s*['"][wax])/i;
const PROTECTED_MENTION = /(?:^|[\s'"`=(,\\/])(?:tools[\\/](?:agent-hook\.mjs|lib\b)|harness[\\/]|\.claude[\\/]|\.github[\\/]|\.harness[\\/]|work[\\/](?:tasks|approvals|project-state|verdict|drive)\b|work[\\/]hook-events(?:[\\/][^\s'"`]*-deny-|[\\/]?(?=[\s'"`),;]|$))|work[\\/]reviews[\\/][^\s'"`]*\.(?:task-)?receipt\.json\b|(?:AGENTS|CLAUDE)(?:\.local)?\.md\b|product\.config\.json|harness\.config\.json|platform\.config\.json|\.databrickscfg|\.claude\.json)/i;

function inlineCode(command) {
  const { program, raw, args } = command;
  if (/^\[/.test(raw)) return [raw, ...args].join(' ');
  const flag = { node: /^(?:-e|--eval|-p|--print)$/, bun: /^(?:-e|--eval)$/, deno: /^eval$/, python: /^-c$/, python3: /^-c$/, py: /^-c$/, perl: /^-[a-z]*e$/i, ruby: /^-e$/, php: /^-r$/ }[program];
  if (!flag) return '';
  const index = args.findIndex(token => flag.test(token));
  return index >= 0 ? args.slice(index + 1).join(' ') : '';
}
// 書込み先は、シェルが渡す値（bash の \h は h）と書いたままの値（\h。Windows の node は \ を区切りとして読む）の両方の読み方で集め、和を取る。
// cd の場所も読み方ごとに追う。どの区切りにも書いたままの値との違いが無ければ、1 つの読み方だけを見る（今までと同じ処理量）。
// bash の >& の後ろの語（リダイレクトの残りの語）がある入力は、その語を引数に残す読み方（今までの読み方）に加えて、残さない読み方
// （bash の本当の読み方。shell-parse の parseReadings）でも集める: cp a tools/x >& /dev/null の行き先は tools/x、>& out.txt cd tools の後ろは tools の中。
// 入力にプロセスの作業フォルダーを変える語（PowerShell の [Environment]::CurrentDirectory への代入・SetCurrentDirectory・名前で指す反射など。shell-parse の movesProcessDirectory）が
// ある時は、相対の provider の表記の書込み先に、場所を確かめられない印（PROCESS_MOVED）を付けた物を足す（readingTargets の moved）。
function shellTargets(root, command, cwd, shell, platform = process.platform, isDirectory = directoryChecker()) {
  // 書込み先と場所の組は重複を除いて集める（読み方・場所の候補ごとに同じ組を後の検査へ何度も渡さない。大量の展開でスタックを溢れさせないよう 1 件ずつ足す）。
  const targets = [], scripts = [], seenTargets = new Set();
  const moved = movesProcessDirectory(command);
  for (const parsedCommands of parseReadings(String(command), { shell })) {
    const differs = parsedCommands.some(parsed => parsed.written && (parsed.written.args !== parsed.args || parsed.written.redirects !== parsed.redirects));
    for (const reading of differs ? ['value', 'written'] : ['value']) {
      const found = readingTargets(parsedCommands.map(parsed => reading === 'written' && parsed.written ? { ...parsed, args: parsed.written.args, redirects: parsed.written.redirects } : parsed), cwd, shell, platform, isDirectory, moved);
      for (const target of found.targets) {
        const key = `${target.base === TOO_MANY_PLACES ? '\u0001' : target.base === PROCESS_MOVED ? '\u0002' : target.base}\u0000${target.path}\u0000${target.contents ? 1 : target.linkSource ? 2 : target.literal ? 3 : 0}\u0000${target.listing ? JSON.stringify(target.listing) : ''}`;
        if (seenTargets.has(key)) continue;
        seenTargets.add(key);
        targets.push(target);
      }
      for (const script of found.scripts) if (!scripts.some(each => each.code === script.code && each.base === script.base)) scripts.push(script);
    }
  }
  return { targets, scripts };
}
// 場所の候補の上限（command-policy の MAX_PLACES と同じ考え方）。パイプ・バックグラウンドの段の cd は元の場所との和を外へ伝えるため、
// 段の cd が続くと候補が倍に増える。超えたら候補を「多すぎる」の印にし、その後の書込みは編集対象を確かめられないものとして止める（強めに倒す）。
const MAX_PLACES = 32;
const TOO_MANY_PLACES = Symbol('too-many-places');
// 場所を確かめられない書込み先の印: プロセスの作業フォルダーを変える語がある入力の、相対の provider の表記（FileSystem::名前）の書込み先。
// 相対の provider の表記はプロセスの作業フォルダーから読まれるので、その語がある入力では、読まれる場所はコマンドを始めた場所とは限らない。
const PROCESS_MOVED = Symbol('process-directory-moved');
// 引数に相対の provider の表記がある書込みのコマンドの書込み先に、場所を確かめられない印を付けた物（プロセスの作業フォルダーを変える語がある入力でだけ使う）。
// どの引数が相対の provider の表記かは見分けず、そのコマンドの書込み先の全部に印を付ける（止める側。相対パスの書込み先だけを shellDenial が止める）。
function movedTargets(program, rawArgs, shell, platform) {
  if (!WRITE_VERB.test(program)) return [];
  return respelledReadings(rawArgs, pathShell(program, shell), platform).flatMap(respelled => !respelled.relative ? []
    : commandTargetsAs(program, respelled.args, null, shell, platform).map(target => ({ ...target, base: PROCESS_MOVED })));
}
// cd の行き先が存在するフォルダーかの既定の確かめ手（hook の directoryChecker と同じ）。確かめられない（無い・ファイル・読めない）なら false。
function directoryChecker() {
  const cache = new Map();
  return path => {
    const key = String(path);
    if (!cache.has(key)) {
      let found = false;
      try { found = statSync(key).isDirectory(); } catch { found = false; }
      cache.set(key, found);
    }
    return cache.get(key);
  };
}
const uniquePlaces = places => {
  if (places.includes(TOO_MANY_PLACES)) return [TOO_MANY_PLACES];
  const unique = [...new Set(places)];
  return unique.length > MAX_PLACES ? [TOO_MANY_PLACES] : unique;
};
// 置き場所は範囲（parsed.place。無ければ scope）ごとの候補の配列で追う（null は分からない場所）。
// パイプライン・バックグラウンドの段（detached）の中の cd はその段の中だけに効き、段の外の範囲へは元の場所を残した和として伝える。
// 候補は重複を除き、MAX_PLACES を超えたら TOO_MANY_PLACES の 1 つにまとめる。
// cd の引数は shell-parse の cdArguments・cdTarget で読む（cmd・PowerShell の空白の無い cd..・cd\、PowerShell の値を取る旗、win32 の bash の /c/…）。
// 失敗して元の場所に留まりうる cd（cdTarget の stay）と、行き先の候補が 2 つ以上ある cd は、それぞれの場所の和を候補にする。
// 行き先が存在するフォルダーと確かめられない cd（isDirectory が false）は失敗して元の場所に留まりうるので、行き先と元の場所の和を候補にする
// （command-policy の locator と同じ考え方。区切り ; && || & 改行・シェルを問わない）。`cd nope; rm tools/agent-hook.mjs` は元の場所で rm が走る。
// `cd nope && rm …` は cd が失敗すれば rm は走らないが、区切りを見分けずに同じく止める（止めすぎ。command-policy と同じ）。
// 存在するフォルダーへの cd が権限などで失敗する場合と、`cd x || rm …` の || の右側だけを元の場所で読む扱いは、ここでは扱わない。
// PowerShell のパイプの入力で移る Set-Location（`'apps/x' | Set-Location`・`Get-Item apps/x | Set-Location`）は、cdArguments が前の段から読んだ行き先と stay を返す。
// 前の段から読めない時（Get-ChildItem・変数など）は `$input` を返し、ここでは場所の分からないもの（null）になる。
// 同じ場所を指す別の書き方（shell-parse の respelledPaths）の cd の行き先・リダイレクト先・パイプの対象・引数は、書かれたままの読み方に加えて、
// 読み替えた読み方でも追う・集める。相対の provider の表記（FileSystem::tools）は、今の場所からに加えて、コマンドを始めた場所からも読む。
// 始めた場所は範囲ごとに覚える（starts）: 最上位は hook の cwd。入れ子の範囲（( )・{ }・別のシェル・パイプの段）は、作られた時の親の場所の候補
// （別のプロセスなら、そこが新しいプロセスの作業フォルダー）と、親の始めた場所（同じプロセスの { } なら、作業フォルダーは親と同じ）の和。
// 場所の候補が多すぎる時と、和が MAX_PLACES を超える時は、分からない場所（null）にまとめる。
// moved: 入力にプロセスの作業フォルダーを変える語がある（shellTargets が渡す）。この時は、相対の provider の表記の書込み先（リダイレクト先・パイプの対象・
// 引数）に、場所を確かめられない印（PROCESS_MOVED）を付けた物を足し、相対の provider の表記へ移る cd の行き先に、分からない場所（null）を足す。
function readingTargets(parsedCommands, cwd, shell, platform = process.platform, isDirectory = directoryChecker(), moved = false) {
  const bases = new Map([['0', [cwd]]]), starts = new Map([['0', [cwd]]]);
  const baseOf = scope => {
    if (!bases.has(scope)) {
      const parent = parentScope(scope);
      if (parent === null) { bases.set(scope, [cwd]); starts.set(scope, [cwd]); }
      else {
        const from = baseOf(parent), known = [...new Set([...startsOf(parent), ...from.map(place => place === TOO_MANY_PLACES ? null : place)])];
        bases.set(scope, from);
        starts.set(scope, known.length > MAX_PLACES ? [null] : known);
      }
    }
    return bases.get(scope);
  };
  const startsOf = scope => { baseOf(scope); return starts.get(scope) ?? [cwd]; };
  // 段の外へは、どのシェルの段でも、行き先を存在に関係なく「それまでの候補と行き先の和」として伝える。
  // 和は段の cd をそのまま後ろへ効かせる読み方（next の判定）を必ず含むので、next より弱くならない。PowerShell のパイプの段
  // （`Set-Location C:\Windows | Out-Null` の後は C:\Windows）や、その中の { } ブロック、zsh・ksh・lastpipe の最後の段のように
  // 段の cd が本当に後ろへ効くもの、同じ行の前のコマンド（mkdir z; …）が判定の後に作るフォルダーも、これで取りこぼさない。
  // 増える分は重複を除き、MAX_PLACES を超えたら多すぎる印にまとめる（その後の相対パスの書込みは止める）。
  const update = (scope, places) => {
    const next = uniquePlaces(places);
    // 範囲の始めた場所を、場所を書き換える前に決めておく（popd だけで始まる範囲でも、親の場所から決まる）。
    baseOf(scope);
    bases.set(scope, next);
    for (const outer of detachedOuterPlaces(scope)) bases.set(outer, uniquePlaces([...baseOf(outer), ...next]));
  };
  const targets = [], scripts = [];
  for (const parsed of parsedCommands) {
    // 入れ子のシェル（bash の中の pwsh -Command …）は、その中のシェルの決まりでパスを読む（parsed.shell）。
    const { program, raw, args, redirects, scope: plainScope, place, shell: commandShell = shell } = parsed;
    const scope = place ?? plainScope;
    const cd = cdArguments(parsed, commandShell);
    if (cd) {
      // -Path:x・-LiteralP:x・-PSPath:x・-LP:x のような -名前:値 も行き先として読む（shell-parse の cdTarget）。
      const readShell = pathShell(program, commandShell), target = cdTarget(cd.args, readShell, cd.verb);
      // 同じ場所を指す別の書き方の行き先（PowerShell の provider の表記、bash の ~+・/proc/self/cwd・/proc/self/root・/proc/cygdrive）は、読み替えた行き先も候補にする。
      // 相対の provider の表記へ移る形（Set-Location 'FileSystem::tools'）は、移らなかった場合（Windows PowerShell 5.1 は失敗して留まる）と、
      // 今の場所・始めた場所のそれぞれから移った場合のどれも候補にする。
      const respelled = target.targets.flatMap(each => each === null ? [] : respelledPaths(each, readShell, platform));
      // プロセスの作業フォルダーを変える語がある入力では、相対の provider の表記の行き先は、分からない場所（null）も候補にする。
      const fromStarts = !respelled.some(each => each.start) ? [] : moved ? [...new Set([...startsOf(scope), null])] : startsOf(scope);
      // win32 の bash の /cygdrive/x/… は、読み替えた場所・書いたままの場所・元の場所（Git Bash の既定では cd が失敗する）を候補にする（shell-parse の shellPaths）。
      const stay = target.stay || cd.stay || fromStarts.length > 0 || target.targets.some(each => each !== null && cygdrivePath(each, readShell, platform));
      // 引数の無い cd はホーム。行き先の無い cd・戻る先の分からない移動（PowerShell の -・+）は場所の分からないもの（null）。
      const destinations = target.targets.length ? target.targets.flatMap(each => each === null ? [null] : shellPaths(each, readShell, platform)) : [target.bare ? homedir() : null];
      // 行き先が変数などで分からない時は、置き場所が分からないものとして扱う。
      // 候補が多すぎる印はそのまま残す（移動しても場所は確かめられない）。
      // 行き先は読み方の全部（pathReadings。ストリームの指定を落とした読み方を含む）を候補にする（普通の書き方は 1 つ）。
      const placesFrom = (from, destination) => destination === null || from === null ? [null] : pathReadings(destination).map(text => /[$%`(]/.test(text) ? null : resolve(from, text));
      update(scope, baseOf(scope).flatMap(base => {
        if (base === TOO_MANY_PLACES) return [base];
        const places = destinations.flatMap(destination => placesFrom(base, destination));
        for (const each of respelled) {
          for (const destination of shellPaths(each.path, readShell, platform)) {
            for (const from of each.start ? [base, ...fromStarts] : [base]) places.push(...placesFrom(from, destination));
          }
        }
        // 存在するフォルダーと確かめられない行き先があれば、cd が失敗した場合（元の場所）も候補にする。
        const fails = places.some(place => place !== null && !isDirectory(place));
        return [...places, ...(stay || fails ? [base] : [])];
      }));
      continue;
    }
    if (/^(?:popd|pop-location|popl)$/.test(program)) { update(scope, [null]); continue; }
    // リダイレクト先とパイプの対象の、同じ場所を指す別の書き方を読み替えた読み方（書かれたままの読み方は下で今までどおり集める）。
    // リダイレクトはシェル自身が開くので、シェルの決まりで読む。パイプの対象は PowerShell の決まりで読む。
    const piped = pipelineWriteTargets(parsed);
    const respelled = [];
    for (const path of redirects) {
      for (const each of respelledPaths(path, commandShell, platform)) for (const read of shellPaths(each.path, commandShell, platform)) respelled.push({ path: read, start: each.start });
    }
    if (piped?.readable) {
      for (const item of piped.items) {
        for (const each of respelledPaths(item.listing ? item.listing.folder : item.path, 'powershell', platform)) {
          respelled.push({ path: shellPath(each.path, 'powershell', platform), start: each.start, ...(item.listing ? { listing: item.listing } : {}) });
        }
      }
    }
    // 前置き・ランナー（npx dotenv --、pnpm exec、flock など）の引数の中の書込みのコマンドも取り出す。
    // 文字列を扱うだけのプログラム、ハーネス自身の記録のコマンド、遠隔・コンテナの中で実行するものは除く。
    // パッケージの導入（npm install harness、pip install tools）の install は、ファイルを写す install コマンドとして読まない。
    // パッケージの結び付けなどの link（npm link・yarn link・brew link・ip link）も、hardlink を作る link コマンドとして読まない（NOT_WRAPPED_VERBS）。
    // プログラムが link の時は、link の書込み先（位置引数が 2 つの形）に加えて、今までどおり引数の中の書込みのコマンドも取り出す（今までの読み方を残す）。
    let wrapped = -1;
    if ((!WRITE_VERB.test(program) || program === 'link') && !NOT_WRAPPERS.has(program) && !harnessCli(parsed) && !/^(?:ssh|docker|podman|nerdctl|docker-compose|kubectl|oc)$/.test(program)) {
      wrapped = args.findIndex(token => !token.startsWith('-') && !/\s/.test(token) && !NOT_WRAPPED_VERBS.has(verbOf(token)) && WRITE_VERB.test(verbOf(token)));
    }
    // 読み替えた読み方のリダイレクト先・パイプの対象は、書かれたままの読み方の書込み先の後ろに足す（later）。
    // 読み替えた読み方のうち、場所によらない書込み先（fixedPath。絶対パス）は、場所の候補の 1 つ目でだけ足す（候補の数だけ同じ場所を調べない）。
    const places = baseOf(scope), later = [];
    for (const [order, base] of places.entries()) {
      // 候補が多すぎる時は、書込み先を場所の分からないものとして拾い、場所の印だけを付け替える（productShellDenial が止める）。
      const at = base === TOO_MANY_PLACES ? null : base;
      const add = found => { for (const target of found) targets.push(base === TOO_MANY_PLACES ? { ...target, base } : target); };
      for (const path of redirects) for (const each of shellPaths(path, commandShell, platform)) targets.push({ path: each, base });
      for (const { path, listing } of respelled) if (order === 0 || listing || !fixedPath(path)) later.push(listing ? { path, base, listing } : { path, base });
      add(commandTargets(program, args, at, commandShell, platform, order === 0));
      // PowerShell のパイプの入力を対象にして書き込む・消す受け手（引数に対象の無い Remove-Item など）は、前の段から読めた対象も
      // 引数で書いた時と同じ書込み先にする（shell-parse の pipelineWriteTargets）。Get-ChildItem の段はフォルダーの一覧（listing）として渡し、
      // productShellDenial がフォルダー自身とその下の保護したパスを確かめる。読めない前の段は関門（command-gate）が承認に回す。
      if (piped?.readable) add(piped.items.map(item => item.listing
        ? { path: shellPath(item.listing.folder, 'powershell', platform), base: at, listing: item.listing }
        : { path: shellPath(item.path, 'powershell', platform), base: at }));
      if (wrapped >= 0) add(commandTargets(verbOf(args[wrapped]), args.slice(wrapped + 1), at, commandShell, platform, order === 0));
      const code = inlineCode(parsed);
      if (code) scripts.push({ code, base });
    }
    for (const target of later) targets.push(target);
    // プロセスの作業フォルダーを変える語がある入力では、相対の provider の表記の書込み先（リダイレクト先・パイプの対象・引数）に、
    // 場所を確かめられない印を付けた物を足す（今の場所・始めた場所からの読み方は、下と上で今までどおり集める）。
    if (moved) {
      for (const { path, start: relative, listing } of respelled) if (relative) targets.push(listing ? { path, base: PROCESS_MOVED, listing } : { path, base: PROCESS_MOVED });
      for (const target of movedTargets(program, args, commandShell, platform)) targets.push(target);
      if (wrapped >= 0) for (const target of movedTargets(verbOf(args[wrapped]), args.slice(wrapped + 1), commandShell, platform)) targets.push(target);
    }
    // 相対の provider の表記は、コマンドを始めた場所からも読む（場所の候補に無い、始めた場所ごとに 1 回。始めた場所が分からなければ、場所の分からない書込み）。
    const fromStarts = startsOf(scope).filter(start => !places.includes(start));
    if (!fromStarts.length) continue;
    for (const start of fromStarts) for (const { path, start: relative, listing } of respelled) if (relative) targets.push(listing ? { path, base: start, listing } : { path, base: start });
    const first = places[0] === TOO_MANY_PLACES || places[0] === undefined ? null : places[0];
    for (const target of startTargets(program, args, first, commandShell, platform, fromStarts)) targets.push(target);
    if (wrapped >= 0) for (const target of startTargets(verbOf(args[wrapped]), args.slice(wrapped + 1), first, commandShell, platform, fromStarts)) targets.push(target);
  }
  return { targets, scripts };
}

// ---- パイプの入力で渡す Get-ChildItem の一覧 ----
// `gci フォルダー | Remove-Item` は、フォルダーの中身（-Recurse なら下の全部）を受け手に渡す。子のフォルダーを消せばその下も消えるので、
// 次のどれかなら止める。フォルダー自身が保護したパス（かその下）の時は、引数で書いた時と同じ理由。それ以外は同じ理由に、一覧の下にある旨と
// 「範囲を絞れば通る」を添える。
// 1. 案件の根の内側の一覧: 最上位からの決まった場所（LISTED_PROTECTED）と凍結の対象がフォルダーの下にあり、型に合う
//    （-Filter・-Include は道の最初の名前、-Recurse なら道の途中のどの名前でも。-Recurse の一覧の下の保護したフォルダーは、中の名前が
//    決まっていないので合うものがあるとみなす）。
// 2. 根の祖先の一覧（`gci ..`）: 根のフォルダー自身が渡る（-Recurse が無い時は根の名前が型に合う時、-Recurse の時は根までの道の名前が
//    型に合う時）か、-Recurse で根の下を 1 と同じに当てて止まる。
// 3. 実際にあるファイルを上限（LISTING_WALK_LIMIT 件。1 回の判定の中の一覧どうしで分け合う。型に合わない子も数える）まで歩き、一覧に出る物の
//    中に保護したパスがある（リンク・ジャンクションは実体の場所でも確かめる）。上限を超えたら、確かめられないので止める。
//    どこでも守る名前（指示ファイル・settings.json・*.code-workspace・*.receipt.json・.databrickscfg など）は、名前の型だけでは止めず、
//    ここで実物がある時だけ止める。
// 根の外で祖先でもない一覧は、3 を -Filter・-Include がある時だけ見る（無い時は関門が対象を読み切れないものとして承認に回す）。
// -Filter の型は PowerShell の照合に加えて Win32 の緩い照合（win32FilterMatches）と 8.3 形式の短い名前の近似（shortNames）でも当て、
// どれかで合えば合うとする。-Filter の < > " は読めない（shell-parse の childItemListings が一覧にしない）。
const LISTED_PROTECTED = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md', 'product.config.json', 'harness.config.json', 'platform.config.json',
  'tools', 'harness', '.claude', '.github', '.github/hooks', '.harness', '.git', '.vscode/settings.json', 'work/tasks', 'work/project-state', 'work/approvals', 'work/verdict', 'work/drive', 'work/hook-events'];
// 一覧のうちフォルダーのもの。-Recurse の一覧は中のファイルの名前も型に当てるが、中の名前は決まっていないので、合うものがあるとみなす（止める側に倒す）。
const LISTED_FOLDERS = new Set(['tools', 'harness', '.claude', '.github', '.github/hooks', '.harness', '.git', 'work/tasks', 'work/project-state', 'work/approvals', 'work/verdict', 'work/drive', 'work/hook-events']);
// 実際のファイルを歩く上限（件）。超えたら止める（理由に範囲を絞るよう書く）。
const LISTING_WALK_LIMIT = 5000;
// 型から組んだ正規表現（1 つの型は 1 度だけ組む）。null は「正規表現にできないので何にでも合う」（止める側に倒す）。
const patternCache = new Map();
function cachedPattern(kind, pattern, build) {
  const key = `${kind}\u0000${pattern}`;
  if (patternCache.has(key)) return patternCache.get(key);
  if (patternCache.size > 500) patternCache.clear();
  let value;
  try { value = build(); } catch { value = null; }
  patternCache.set(key, value);
  return value;
}
// PowerShell のワイルドカード（* ? [abc]）。正規表現にできない型は合うものとして扱う（止める側に倒す）。
function wildcardMatches(pattern, name) {
  const regex = cachedPattern('ps', pattern, () => {
    let source = '';
    for (let index = 0; index < pattern.length; index += 1) {
      const character = pattern[index];
      if (character === '*') source += '.*';
      else if (character === '?') source += '.';
      else if (character === '[') {
        const close = pattern.indexOf(']', index + 1);
        if (close < 0) return null;
        source += `[${pattern.slice(index + 1, close).replace(/[\\\]^]/g, '\\$&')}]`;
        index = close;
      } else source += character.replace(/[.+^$(){}|\\]/g, '\\$&');
    }
    return new RegExp(`^${source}$`, 'i');
  });
  return regex === null || regex.test(name);
}
// ファイルシステムの -Filter は Win32 の決まりで合わせる（PowerShell の照合より緩い）。止める側に寄せて、次のように広く読む:
// 型の末尾の空白と . を落としてから照合し、落とした中に . があれば拡張子の無い名前と . を除いた名前にも合う。? は 0 文字か 1 文字。
// . の後ろがちょうど 3 文字の拡張子の型（*.jso）は、その 3 文字で始まる拡張子（.json）に合う。型の終わりの「. と * ? だけ」は名前の終わりにも
// 合う（tools.* は tools に合う）。[ は文字のまま。
function win32FilterMatches(pattern, name) {
  const compiled = cachedPattern('win32', pattern, () => {
    const body = pattern.replace(/[ .]+$/, '');
    const trailingDot = pattern.slice(body.length).includes('.');
    const toRegex = text => {
      // 3 文字の拡張子の型は、その 3 文字で始まる拡張子（最後の . の後ろ）に合う（*.jso は settings.json に合い、a.mjsx.code-workspace には合わない）。
      const longer = /\.[^.*?]{3}$/.test(text);
      let source = '';
      for (const character of text) source += character === '*' ? '.*' : character === '?' ? '.?' : character.replace(/[.+^$(){}|\\[\]]/g, '\\$&');
      if (longer) source += '[^.]*';
      return new RegExp(`^${source}$`, 'i');
    };
    // 名前の終わりに合わせる時、. の直前の * は最後の . を越えない（*.? は拡張子の無い tools に合い、AGENTS.md には合わない）。
    const head = body.replace(/\.[*?]+$/, '');
    const bare = head !== body ? toRegex(head) : null;
    return { regex: toRegex(body), bare, bareWithoutDot: head.endsWith('*'), trailingDot };
  });
  if (compiled === null) return true;
  const bare = compiled.bare !== null && compiled.bare.test(name) && !(compiled.bareWithoutDot && name.includes('.'));
  return compiled.regex.test(name) || bare || (compiled.trailingDot && compiled.regex.test(name.replace(/\.[^.]*$/, '')));
}
// 8.3 形式の短い名前の近似。実物の短い名前は取らない。長い名前が 8.3 に収まらない時（本体が 8 文字を超える、拡張子が 3 文字を超える、
// . が 2 つ以上、先頭が .、許されない文字がある）、「本体の先頭 6 文字（. と空白を除き大文字）+ ~ + 1〜4 の数字 + . + 拡張子の先頭 3 文字
// （大文字）」を候補とする。収まる名前は短い名前を持たない（長い名前で照合する）。
const SHORT_NAME_INVALID = /[^\x21-\x7e]|[+,;=[\]]/g;
function shortNames(name) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot + 1) : '';
  const fits = stem.length > 0 && stem.length <= 8 && extension.length <= 3 && !name.startsWith('.') && (name.match(/\./g) ?? []).length <= 1
    && !new RegExp(SHORT_NAME_INVALID.source).test(name);
  if (fits) return [];
  const head = stem.replace(/[.\s]/g, '').replace(SHORT_NAME_INVALID, '_').toUpperCase().slice(0, 6);
  const tail = extension.replace(/[.\s]/g, '').replace(SHORT_NAME_INVALID, '_').toUpperCase().slice(0, 3);
  return [1, 2, 3, 4].map(number => `${head}~${number}${tail ? `.${tail}` : ''}`);
}
const filterMatches = (pattern, name) => wildcardMatches(pattern, name) || win32FilterMatches(pattern, name) || shortNames(name).some(short => win32FilterMatches(pattern, short));
// -Filter は Win32 の照合・短い名前も、-Include は PowerShell の照合で当てる。
const nameListed = (name, { filter, include }) => (filter === null || filter === undefined || filterMatches(filter, name)) && (!include?.length || include.some(pattern => wildcardMatches(pattern, name)));
const listedName = (names, listing) => (listing.recurse ? names : names.slice(0, 1)).some(name => nameListed(name, listing));
// 書込み先 1 つの場所が、設定・保護したパス・凍結の対象なら理由（productShellDenial の引数の形と同じ文）。
async function placeReason(absolute, name, frozen) {
  if (SENSITIVE_ANYWHERE.test(slash(absolute)) || agentHome(absolute)) return 'hook・エージェント・Databricksの資格情報・エディターの自動承認の設定は、安全装置のためシェルからも変更できません。';
  if (name && protectedPath(name)) return protectedReason(name, 'シェルからも');
  return frozen.path(name);
}
const present = path => { try { statSync(path); return true; } catch { return false; } };
// 理由に添える文。実物を見つけて止めた時（found）と、名前の型だけで止めた時（決まった場所・凍結の対象）で書き分ける。
const listingHint = (folder, found) => found
  ? `（パイプで渡す「${folder}」の一覧の下に、このパスがあります。範囲を絞れば通ります。）`
  : `（パイプで渡す「${folder}」の一覧には、型に合う名前のこのパスが入りえます。範囲を絞れば通ります。）`;
const listingAncestorReason = folder => `パイプで渡す「${folder}」の一覧には、この案件のフォルダー自身（ハーネスの安全装置・エージェントへの指示・管理記録を含む）が入るため止めました。範囲を絞って実行してください。`;
const listingTooLargeReason = folder => `パイプで渡す「${folder}」の一覧の下のファイルが多く（1 回の判定で合わせて ${LISTING_WALK_LIMIT} 件を超える）、保護したパス（安全装置・エージェントへの指示・設定）が無いことを確かめられないため止めました。範囲を絞って（下のフォルダーを指す・-Filter を付ける）実行してください。`;
// 案件の根の内側の一覧の 1（決まった場所と凍結の対象）。place は根からの相対の場所（根は ''）。返り値 { reason, found } か null。
async function listedProtected(root, place, listing, frozen) {
  const prefix = place ? `${place.replace(/\/+$/, '')}/` : '';
  for (const candidate of [...LISTED_PROTECTED, ...await frozen.list()]) {
    if (prefix && !candidate.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    const named = listedName(candidate.slice(prefix.length).split('/'), listing);
    if (!(listing.recurse && LISTED_FOLDERS.has(candidate)) && !named) continue;
    const { absolute } = locate(root, root, candidate);
    const reason = await placeReason(absolute, candidate, frozen);
    if (reason) return { reason, found: named && present(absolute) };
  }
  return null;
}
// フォルダーの中身（1 回の判定の中で、同じフォルダーは 1 度だけ読む）。読めない時は null。
function folderEntries(walk, path) {
  const key = fold(path).replace(/[\\/]+$/, '');
  if (walk.entries.has(key)) return walk.entries.get(key);
  let entries;
  try { entries = walk.read(path); } catch { entries = null; }
  walk.entries.set(key, entries);
  return entries;
}
// 3（実際にあるファイル）。一覧に出る物（-Recurse の無い一覧は最初の名前が型に合う物とその下）を、深さ優先で確かめる。
// walk は 1 回の判定（1 つのコマンドの文字列）の中で共有する: seen は歩いた件数（上限 LISTING_WALK_LIMIT を一覧どうしで分け合う）、
// done は確かめ終えた一覧（実体のパスと型。書き方を変えて同じフォルダーを並べても 2 回は歩かない）、entries は読んだフォルダーの中身、
// read はフォルダーを読む手（既定は readdirSync。試験で数える）。
// リンク・ジャンクションの入口は、書いたままの場所と実体の場所の両方で確かめる。-Recurse の時は、実体が案件の根か根の祖先、保護したパス、
// 保護したパスの祖先なら止め、実体の場所の下を歩く（実体のパスの訪問済みの集合で同じフォルダーを 2 回歩かない）。
async function listedFiles(realRoot, absolute, listing, frozen, walk) {
  const nameOf = at => within(at, realRoot) ? slash(at.slice(realRoot.length).replace(/^[\\/]+/, '')) : null;
  const trimmed = path => fold(path).replace(/[\\/]+$/, '');
  const visited = new Set([trimmed(absolute)]);
  const stack = [{ path: absolute, names: [] }];
  while (stack.length) {
    const { path, names } = stack.pop();
    const entries = folderEntries(walk, path);
    if (!entries) continue;
    for (const entry of entries) {
      // 型に合わない子も上限に数える（型に当てる手間がかかる）。
      if (++walk.seen > LISTING_WALK_LIMIT) return { over: true };
      const childNames = [...names, entry.name];
      // -Recurse の無い一覧は、最初の名前が型に合わない子を渡さない（その下も消えない）。
      if (!listing.recurse && !listedName(childNames, listing)) continue;
      const child = join(path, entry.name);
      const link = entry.isSymbolicLink();
      let real = child, directory = entry.isDirectory();
      if (link) {
        try { real = realpathSync.native(child); directory = statSync(real).isDirectory(); } catch { real = null; directory = false; }
      }
      if (listedName(childNames, listing)) {
        for (const at of link && real ? [child, real] : [child]) {
          const reason = await placeReason(at, nameOf(at), frozen);
          if (reason) return { reason, found: true };
        }
      }
      if (link && real && directory && listing.recurse) {
        if (trimmed(real) === trimmed(realRoot) || within(realRoot, real)) return { ancestor: true };
        const realName = nameOf(real);
        const own = await placeReason(real, realName, frozen);
        if (own) return { reason: own, found: true };
        const inner = realName === null ? null : LISTED_PROTECTED.find(candidate => candidate.toLowerCase().startsWith(`${realName.toLowerCase()}/`));
        if (inner) return { reason: protectedReason(inner, 'シェルからも'), found: false };
      }
      if (directory && real && !visited.has(trimmed(real))) {
        visited.add(trimmed(real));
        stack.push({ path: real, names: childNames });
      }
    }
  }
  return null;
}
const newWalk = (read = path => readdirSync(path, { withFileTypes: true })) => ({ seen: 0, done: new Set(), entries: new Map(), read });
// 一覧のフォルダーは読み方の全部（placesOf の all）で確かめ、どれかが止めるなら止める（普通の書き方は 1 つ）。
async function listingDenial(root, base, folder, listing, frozen, walk = newWalk()) {
  for (const place of placesOf(root, base ?? root, folder).all) {
    const reason = place.unresolved ? unresolvedLinkReason(folder) : await listingPlaceDenial(root, place, folder, listing, frozen, walk);
    if (reason) return reason;
  }
  return null;
}
async function listingPlaceDenial(root, { absolute, name }, folder, listing, frozen, walk) {
  const own = await placeReason(absolute, name, frozen);
  if (own) return own;
  const realRoot = realRootOf(root, placeMemo.getStore());
  const trimmed = path => fold(path).replace(/[\\/]+$/, '');
  const place = trimmed(absolute) === trimmed(realRoot) ? '' : name;
  const filtered = listing.filter !== null || listing.include.length > 0;
  const ancestor = place === null && within(realRoot, absolute);
  // 根の外で祖先でもない一覧を絞らずに渡す形は、関門が承認に回す（ここでは中を歩かない）。
  if (place === null && !ancestor && !filtered) return null;
  const hinted = result => result ? result.reason + listingHint(folder, result.found) : null;
  if (ancestor) {
    const steps = realRoot.slice(absolute.replace(/[\\/]+$/, '').length).split(/[\\/]+/).filter(Boolean);
    if (listedName(steps, listing)) return listingAncestorReason(folder);
    if (listing.recurse) {
      const reason = hinted(await listedProtected(root, '', listing, frozen));
      if (reason) return reason;
    }
  }
  if (place !== null) {
    const reason = hinted(await listedProtected(root, place, listing, frozen));
    if (reason) return reason;
  }
  const key = `${trimmed(absolute)}\u0000${JSON.stringify([listing.recurse, listing.filter, listing.include])}`;
  if (walk.done.has(key)) return null;
  const found = await listedFiles(realRoot, absolute, listing, frozen, walk);
  if (found?.over) return listingTooLargeReason(folder);
  if (found?.ancestor) return listingAncestorReason(folder);
  if (found?.reason) return hinted(found);
  walk.done.add(key);
  return null;
}

// ---- ワイルドカードを含む書込み先 ----
// 書込み先のパスにワイルドカード（* ? [abc] {a,b} **）がある時は、字のままの 1 つのパスとしては守る場所に当たらない（*.md は AGENTS.md と別の字）。
// 区切りごとに実際のファイル・フォルダーへ広げ、当たった名前を、書込み先 1 つの場所の判定（placeReason）へ渡す。判定は 2 段:
// 1. 最上位からの決まった名前の守るファイル（WILDCARD_FIXED と凍結の対象）に型が合えば、実物が無くても止める（写し先・書き出し先は、無い名前を作る）。
// 2. 実物を歩き、当たった名前が守る場所なら止める。** で下を歩く件数は LISTING_WALK_LIMIT 件まで（パイプで渡す一覧と分け合う）、
//    1 段の型を名前に当てる回数は WILDCARD_MATCH_LIMIT 回まで。フォルダーの下の全部を守る場所
//    （tools/ など）と、どの階層でも守る名前（下の階層の AGENTS.md など）は、実物が当たる時だけ止める。上限を超えたら、確かめられないので止める。
// 当たらなければ何も決めない（今までの字のままの判定が続く）。最後の区切りがフォルダーに当たった時は、そのフォルダー自身だけを確かめ、下は歩かない
// （字で書いたフォルダーと同じ扱い。フォルダーごとの削除は command-policy が見る）。** だけは下の全部を歩く。
// シェルの違いは止める側に寄せる: * は . で始まる名前にも当て、大文字小文字を区別せず、Win32 の緩い照合と 8.3 形式の短い名前の近似でも当てる。
// 否定の [!a]・[^a] は 1 文字なら何にでも合うと読む（PowerShell は ! を普通の文字として読むので、合わない側に倒さない）。
// extglob・広げきれない { } の入った区切りは * と読む。変数・コマンド置換の入ったパスは広げない（今までの判定に任せる）。引用符の中かどうかは、ここへ渡る語に残らないので見分けない（広がるものとして読む）。
// PowerShell の -LiteralPath で渡した値と、中身を書く命令の位置で決まる中身（どちらも target.literal）は広げない。
const WILDCARD_TEXT = /[*?]|\[[^\]\\/]+\]|\{[^{}]*,[^{}]*\}/;
const WILDCARD_SEGMENT = /[*?]|\[[^\]]+\]/;
const UNREADABLE_SEGMENT = /[{}]|[@!+]\(/;
// 変数・コマンド置換の入ったパス（$d/*.md・"$OUT"/*.json・%D%\*.md・`cmd`/*.md）。
const VARIABLE_TEXT = /\$|`|%[^%\\/]+%/;
// 1 段の区切り（** でない型）を、フォルダーの中の名前に当てる回数の上限（1 回の判定の合計）。超えたら、確かめきれないので止める。
const WILDCARD_MATCH_LIMIT = 200000;
export const WILDCARD_FIXED = [...LISTED_PROTECTED.filter(name => !LISTED_FOLDERS.has(name)), '.claude/settings.json', '.claude/settings.local.json', '.github/hooks/harness.json', '.git/config', 'tools/agent-hook.mjs'];
// { } を広げた結果の数の上限。超える分は広げず、その区切りを * と読む。
const BRACE_LIMIT = 64;
function expandBraces(text) {
  let list = [text];
  for (;;) {
    const next = [];
    let changed = false;
    for (const each of list) {
      const match = /\{([^{}]*,[^{}]*)\}/.exec(each);
      if (!match) { next.push(each); continue; }
      changed = true;
      for (const part of match[1].split(',')) next.push(each.slice(0, match.index) + part + each.slice(match.index + match[0].length));
    }
    if (!changed || next.length > BRACE_LIMIT) return list;
    list = next;
  }
}
// 区切り 1 つの読み方: { deep }（**）、{ up }（..）、{ literal }（字のままの名前）、{ text }（型）、{ any }（読めないので何にでも合う）。
function wildcardSegment(text) {
  if (text === '**') return { deep: true };
  if (text === '..') return { up: true };
  if (UNREADABLE_SEGMENT.test(text)) return { any: true, text: '*' };
  if (!WILDCARD_SEGMENT.test(text)) return { literal: text };
  return { text };
}
const segmentKey = segment => segment.deep ? '**' : segment.up ? '..' : segment.literal !== undefined ? `=${segment.literal}` : segment.any ? '*' : segment.text;
function segmentMatches(segment, name, walk = null) {
  if (segment.any) return true;
  const regex = cachedPattern('glob', segment.text, () => {
    const pattern = segment.text;
    let source = '';
    for (let index = 0; index < pattern.length; index += 1) {
      const character = pattern[index];
      if (character === '*') source += '.*';
      else if (character === '?') source += '.';
      else if (character === '[') {
        const close = pattern.indexOf(']', index + 2);
        if (close < 0) { source += '\\['; continue; }
        const body = pattern.slice(index + 1, close);
        source += /^[!^]/.test(body) ? '.' : `[${body.replace(/[\\\]^]/g, '\\$&')}]`;
        index = close;
      } else source += character.replace(/[.+^$(){}|\\\]]/g, '\\$&');
    }
    return new RegExp(`^${source}$`, 'i');
  });
  if (regex === null || regex.test(name) || win32FilterMatches(segment.text, name)) return true;
  // 短い名前の近似は、1 回の判定の中で名前ごとに 1 度だけ作る。
  const known = walk ? (walk.shorts ??= new Map()) : null;
  let shorts = known?.get(name);
  if (!shorts) { shorts = shortNames(name); known?.set(name, shorts); }
  return shorts.some(short => win32FilterMatches(segment.text, short));
}
// 区切りの並びが、名前の並び（決まった名前の守るファイルの道）に合うか。.. の入った並びは、実物を歩いて確かめる（ここでは合わないとする）。
function segmentsMatch(segments, index, names, at) {
  if (index === segments.length) return at === names.length;
  const segment = segments[index];
  if (segment.up) return false;
  if (segment.deep) {
    if (index === segments.length - 1) return at < names.length;
    for (let next = at; next < names.length; next += 1) if (segmentsMatch(segments, index + 1, names, next)) return true;
    return false;
  }
  if (at >= names.length) return false;
  const hit = segment.literal !== undefined ? trimNames(segment.literal).toLowerCase() === names[at].toLowerCase() : segmentMatches(segment, names[at]);
  return hit && segmentsMatch(segments, index + 1, names, at + 1);
}
// 理由に添える文。実物に当たった時（found）と、名前の型だけで止めた時で書き分ける。
const wildcardHint = (target, hit, found) => `（書き込み先「${target}」のワイルドカードが「${hit}」に${found ? '当たります' : '当たりえます'}。対象のファイルを名前で書くか、守る物の無いフォルダーに絞れば通ります。）`;
const wildcardTooLargeReason = (target, deep) => `書き込み先「${target}」のワイルドカードが当たりうる場所のファイルが多く（${deep ? `** で下を歩く件数が、1 回の判定で合わせて ${LISTING_WALK_LIMIT} 件を超える` : `型を名前に当てる回数が、1 回の判定で合わせて ${WILDCARD_MATCH_LIMIT} 回を超える`}）、保護したパス（安全装置・エージェントへの指示・設定）が無いことを確かめられないため止めました。範囲を絞って（src/**/*.ts のように下のフォルダーから始める・コマンドを分ける・対象のファイルを名前で書く）実行してください。`;
async function wildcardDenial(root, base, target, frozen, walk) {
  if (!WILDCARD_TEXT.test(target)) return null;
  let head = expandHead(target);
  if (NT_PREFIX.test(head)) head = head.slice(4);
  // ドライブ相対（C:*.md）は、今の場所からの型として読む。
  if (process.platform === 'win32') head = head.replace(/^[A-Za-z]:(?![\\/])/, '');
  if (!WILDCARD_TEXT.test(head)) return null;
  const realRoot = realRootOf(root, placeMemo.getStore());
  const from = base ?? root;
  let fixed = null;
  for (const pattern of expandBraces(head)) {
    // 変数・コマンド置換の入った型は、どこを指すか分からないので広げない（今までの判定に任せる。関門が承認に回す形を、ここで deny に変えない）。
    // { } を広げた後の型ごとに見る（{AGENTS.md,%a%} の AGENTS.md は確かめる）。
    if (VARIABLE_TEXT.test(pattern)) continue;
    const parts = pattern.split(/[\\/]+/);
    const first = parts.findIndex(part => part !== '' && wildcardSegment(part).literal === undefined && part !== '..');
    if (first < 0) {
      // { } だけを広げた字のままの名前は、書込み先 1 つとして確かめる。
      for (const place of placesOf(root, from, pattern).all) {
        if (place.unresolved) return unresolvedLinkReason(target);
        const reason = await placeReason(place.absolute, place.name, frozen);
        if (reason) return reason + wildcardHint(target, place.name ?? slash(place.absolute), true);
      }
      continue;
    }
    let prefix = parts.slice(0, first).join('/');
    if (/^[A-Za-z]:$/.test(prefix)) prefix += '/';
    if (!prefix) prefix = /^[\\/]/.test(pattern) ? '/' : '.';
    // 続いた ** は 1 つと同じ意味なので、1 つにまとめる（並べた数だけ、同じフォルダーを歩き直さない）。
    const segments = parts.slice(first).filter(part => part !== '' && part !== '.').map(wildcardSegment).filter((segment, at, all) => !(segment.deep && all[at - 1]?.deep));
    const start = locate(root, from, prefix).absolute;
    const trimmed = path => fold(path).replace(/[\\/]+$/, '');
    // 1. 決まった名前の守るファイル（実物が無くても止める）。
    const inside = trimmed(start) === trimmed(realRoot) ? '' : nameIn(start, realRoot);
    if (inside !== null) {
      fixed ??= [...WILDCARD_FIXED, ...await frozen.list()];
      const lead = inside ? `${inside.toLowerCase()}/` : '';
      for (const candidate of fixed) {
        if (lead && !candidate.toLowerCase().startsWith(lead)) continue;
        if (!segmentsMatch(segments, 0, candidate.slice(lead.length).split('/'), 0)) continue;
        const { absolute } = locate(root, root, candidate);
        const reason = await placeReason(absolute, candidate, frozen);
        if (reason) return reason + wildcardHint(target, candidate, present(absolute));
      }
    }
    // 2. 実物を歩く。同じ場所からの同じ型は、1 回の判定で 1 度だけ歩く。
    const key = `wildcard\u0000${trimmed(start)}\u0000${segments.map(segmentKey).join('/')}`;
    if (walk.done.has(key)) continue;
    const check = async places => {
      for (const at of places) {
        const name = nameIn(at, realRoot), reason = await placeReason(at, name, frozen);
        if (reason) return reason + wildcardHint(target, name ?? slash(at), true);
      }
      return null;
    };
    const visited = new Set(), stack = [{ folder: start, index: 0 }];
    while (stack.length) {
      const { folder, index } = stack.pop();
      const mark = `${trimmed(folder)}\u0000${index}`;
      if (visited.has(mark)) continue;
      visited.add(mark);
      const segment = segments[index], last = index === segments.length - 1;
      if (segment.up || segment.literal !== undefined) {
        // 型の後ろの字のままの名前は、実物がある時だけ先へ進む（フォルダーの下の全部を守る場所を、無い名前で止めない）。
        const child = segment.up ? dirname(folder) : join(folder, segment.literal);
        let real;
        try { real = realpathSync.native(child); } catch { continue; }
        if (last) { const reason = await check(fold(real) === fold(child) ? [child] : [child, real]); if (reason) return reason; }
        else if (isFolder(real)) stack.push({ folder: real, index: index + 1 });
        continue;
      }
      // ** は 0 個のフォルダーにも合う。
      if (segment.deep && !last) stack.push({ folder, index: index + 1 });
      const entries = folderEntries(walk, folder);
      if (!entries) continue;
      // ** で下を歩く時は、歩いた件数を一覧の歩きと同じ上限で数える（同じフォルダーは 1 回の判定で 1 度だけ数える）。
      // 1 段の型は、当てた回数だけを別の上限で数え、当たった物だけを確かめる（平らなフォルダーの大きさでは止めない）。
      if (segment.deep) {
        const counted = (walk.counted ??= new Set());
        if (!counted.has(trimmed(folder))) {
          counted.add(trimmed(folder));
          walk.seen += entries.length;
          if (walk.seen > LISTING_WALK_LIMIT) return wildcardTooLargeReason(target, true);
        }
      } else {
        walk.tested = (walk.tested ?? 0) + entries.length;
        if (walk.tested > WILDCARD_MATCH_LIMIT) return wildcardTooLargeReason(target, false);
      }
      for (const entry of entries) {
        if (!segment.deep && !segmentMatches(segment, entry.name, walk)) continue;
        const child = join(folder, entry.name), link = entry.isSymbolicLink();
        let real = child, directory = entry.isDirectory();
        if (link) {
          try { real = realpathSync.native(child); directory = statSync(real).isDirectory(); } catch { real = null; directory = false; }
        }
        if (last) { const reason = await check(link && real ? [child, real] : [child]); if (reason) return reason; }
        if (directory && real && (segment.deep || !last)) stack.push({ folder: real, index: segment.deep ? index : index + 1 });
      }
    }
    walk.done.add(key);
  }
  return null;
}

const TOO_MANY_PLACES_REASON = '場所の候補（パイプ・バックグラウンドの段の cd や、行き先の分からない cd で移りうる場所）が多すぎるため、編集対象を確認できず止めました。cd を減らすか、書き込む先を絶対パスで指定してください。';
const PROCESS_MOVED_REASON = 'プロセスの作業フォルダーを変える書き方（[Environment]::CurrentDirectory への代入・SetCurrentDirectory など）と、相対の provider の表記（FileSystem::名前）の書き込み先が同じコマンドにあるため、編集対象の場所を確認できず止めました。書き込む先は、provider の表記を付けずに書くか、絶対パスで指定してください。';
// 開発中プロジェクトで、シェルから安全装置・管理記録・設定へ書き込む操作を拒否する理由（日本語）。該当しなければnull。
// hostPlatform: OS の種類（既定は process.platform）。win32 の bash の /c/… を C:/… と読む（試験で差し替える）。
// isDirectory(path) → boolean: cd の行き先が存在するフォルダーかの確かめ手（既定はキャッシュ付きの statSync。hook は command-policy と同じものを渡す）。
// readDirectory(path) → Dirent[]: パイプで渡す一覧の下のフォルダーを読む手（既定は readdirSync。試験で読む回数を数える）。
// 書込み先は読み方の全部（placesOf の all。ストリームの指定を落とした読み方・行き先の無いリンクを辿った読み方を含む）で判定し、どれかが止めるなら止める。
// hardlink を作る形（ln・cp -l・fsutil hardlink create）の元（target.linkSource）は、書込み先と同じ場所の判定で、守る場所なら止める。
// linked: 配列を渡すと、止めない時に、実在の通常のファイルで名前が 2 つ以上ある（hardlink）書込み先（書かれた文字列）を足す
// （hook-policy.mjs が対話では ask、無人では deny にする。返す値は今までどおり止める理由か null）。
export async function productShellDenial(root, command, input = {}, shell = 'bash', { hostPlatform = process.platform, isDirectory = directoryChecker(), readDirectory, linked = null } = {}) {
  if (!await isProduct(root)) return null;
  return withPlaceMemo(() => shellDenial(root, command, input, shell, { hostPlatform, isDirectory, readDirectory, linked }));
}
const SHELL_SETTINGS_REASON = 'hook・エージェント・Databricksの資格情報・エディターの自動承認の設定は、安全装置のためシェルからも変更できません。';
// hardlink の元にできない理由。what は元の種類と名前。
const linkSourceReason = what => `${what}を元にした hardlink（同じ中身を指す別の名前）は作れません。別の名前への書き込みで、元の中身が書き換わるためです。写しが必要なら、リンクでなく写し（cp・Copy-Item）を作ってください。`;
const LINK_SETTINGS = 'hook・エージェント・Databricksの資格情報・エディターの自動承認の設定';
const linkProtected = name => `「${name}」（ハーネスの安全装置、エージェントへの指示、または専用コマンドで管理する記録）`;
const linkFrozen = name => `承認済みの審判に属するファイル（${name}）`;
async function shellDenial(root, command, input, shell, { hostPlatform, isDirectory, readDirectory, linked }) {
  const { targets, scripts } = shellTargets(root, String(command), cwdOf(root, input), shell, hostPlatform, isDirectory);
  const frozen = frozenChecker(root);
  // パイプで渡す一覧の実際のファイルを歩く件数・確かめ終えた一覧・読んだフォルダーの中身（1 回の判定の中で共有する）。
  const walk = newWalk(readDirectory);
  for (const { code, base } of scripts) {
    // 場所の候補が多すぎる時は、保護対象のフォルダーの中かを確かめられないので、書込みのスクリプトを止める。
    if (base === TOO_MANY_PLACES && SCRIPT_WRITE.test(code)) return TOO_MANY_PLACES_REASON;
    // 保護対象の名前が書かれているか、保護対象のフォルダーに移ってから書き込むスクリプトは止める。
    // 印の場所は確かめない（書込みのスクリプトは上で止めた。書込みの無いスクリプトで印を placesOf へ渡すと例外になる）。
    const inside = base !== null && base !== TOO_MANY_PLACES && placesOf(root, base, '.').all.some(place => protectedPath(place.name ?? ''));
    if (SCRIPT_WRITE.test(code) && (PROTECTED_MENTION.test(code) || inside)) return 'スクリプトからハーネスの安全装置・エージェントへの指示・管理記録を書き換える操作は止めています。必要な変更は、その理由を利用者に説明してください。';
    // 承認済みの審判に属するファイルの名前が書かれた書込みのスクリプトも止める。
    const reason = SCRIPT_WRITE.test(code) ? await frozen.script(code) : null;
    if (reason) return reason;
  }
  const realRoot = realRootOf(root, placeMemo.getStore());
  const top = absolute => fold(absolute).replace(/[\\/]+$/, '') === fold(realRoot).replace(/[\\/]+$/, '');
  // 止めない書込み先のうち、hardlink の物を覚える（最初の 1 件。止める理由がある時は使わない）。
  const noteLinked = (path, places) => { if (linked && !linked.length && places.some(hardlinked)) linked.push(path); };
  for (const { path, base: placeBase, contents, listing, linkSource, literal } of targets) {
    if (!path) continue;
    // プロセスの作業フォルダーを変える語がある入力の、相対の provider の表記の書込み先（shellTargets の PROCESS_MOVED）は、読まれる場所を確かめられないので止める。
    // 絶対パスの書込み先は場所に関係なく決まるので、ここでは見ない（今の場所からの読み方で、今までどおり確かめる）。
    if (placeBase === PROCESS_MOVED) { if (relativeReading(path)) return PROCESS_MOVED_REASON; continue; }
    // 場所の候補が多すぎる時は、絶対パスの書込み先だけを確かめ（場所に関係なく決まる）、それ以外は編集対象を確かめられないので止める。
    // 読み方のどれかが相対パスの書込み先（ドライブ相対の C:.\x）も、場所で決まるので止める。
    if (placeBase === TOO_MANY_PLACES && relativeReading(path)) return TOO_MANY_PLACES_REASON;
    const base = placeBase === TOO_MANY_PLACES ? root : placeBase;
    // パイプの入力で渡す Get-ChildItem の一覧。置き場所が分からない時は最上位から読む。
    if (listing) {
      const reason = await listingDenial(root, base, path, listing, frozen, walk);
      if (reason) return reason;
      continue;
    }
    // ワイルドカードを含む書込み先は、実物へ広げて確かめる（当たらなければ、下の字のままの判定が今までどおり続く）。置き場所が分からない時は最上位から読む。
    if (!linkSource && !literal) {
      const reason = await wildcardDenial(root, base, path, frozen, walk);
      if (reason) return reason;
    }
    // 中身をまとめて最上位へ写す・移す操作は、指示ファイルや安全装置を上書きしうるため止める。
    if (contents && (base !== null || isAbsolute(expandWritten(path))) && placesOf(root, base ?? root, path).all.some(place => top(place.absolute))) return 'プロジェクトの最上位へ、中身をまとめて写す・移す操作は、エージェントへの指示や安全装置を上書きするおそれがあるため止めています。写すファイルを名前で指定してください。ハーネス自体の変更は更新手順で行います。';
    if (base === null && relativeReading(path)) {
      // 置き場所が分からない書込みは、ハーネス固有の制御ファイルの名前か、最上位からの場所が保護対象なら止める。
      const control = pathReadings(path).map(text => basename(text)).find(name => CONTROL_NAME.test(name));
      if (control) return linkSource ? linkSourceReason(linkProtected(control)) : protectedReason(control, 'シェルからも');
      const fromRoot = placesOf(root, root, path).all;
      for (const place of fromRoot) {
        if (place.unresolved) return unresolvedLinkReason(path);
        if (place.name && protectedPath(place.name)) return linkSource ? linkSourceReason(linkProtected(place.name)) : protectedReason(place.name, 'シェルからも');
        if (SENSITIVE_ANYWHERE.test(slash(place.absolute))) return linkSource ? linkSourceReason(LINK_SETTINGS) : SHELL_SETTINGS_REASON;
        const frozenFromRoot = await frozen.path(place.name);
        if (frozenFromRoot) return linkSource ? linkSourceReason(linkFrozen(place.name)) : frozenFromRoot;
      }
      if (!linkSource) noteLinked(path, fromRoot);
      // 書かれたままの読み方が絶対パスの書込み先（ドライブ相対の C:.\x。今までは下の判定だけを受けていた）は、下の判定も今までどおり受ける。
      if (!isAbsolute(expandWritten(path))) continue;
    }
    const places = placesOf(root, base, path).all;
    for (const { absolute, name, unresolved } of places) {
      if (unresolved) return unresolvedLinkReason(path);
      if (SENSITIVE_ANYWHERE.test(slash(absolute)) || agentHome(absolute)) return linkSource ? linkSourceReason(LINK_SETTINGS) : SHELL_SETTINGS_REASON;
      if (name && protectedPath(name)) return linkSource ? linkSourceReason(linkProtected(name)) : protectedReason(name, 'シェルからも');
      const reason = await frozen.path(name);
      if (reason) return linkSource ? linkSourceReason(linkFrozen(name)) : reason;
    }
    if (!linkSource) noteLinked(path, places);
  }
  return null;
}

async function updateState(root, input, change, deadline = Infinity) {
  const file = runtimeFile(root, input);
  await withRecordLock(file, async () => {
    const state = await readState(file);
    await change(state);
    state.records = state.records.slice(-50);
    await writeJson(file, state);
  }, deadline);
}

// 編集対象を覚える（同じファイルの再編集は最新の時刻）。作業記録・作業ログの直接編集は記録として覚える。失敗しても編集は止めない。
// deadline を過ぎていれば始めない。書き込み先ごとのループの途中で deadline に近づいたら打ち切り、記録しきれなかった印（incomplete）を残す
// （終了時の確認は、変更の数を確かめられないので 3 件を超える変更と同じく作業メモを求める）。
// 数える名前は実体の名前（ストリームの指定を落とし、行き先の無いリンクを辿った先。src/app.ts::$DATA と src/app.ts:note は src/app.ts の 1 件）。
export async function trackEdits(root, input, tool, targets, { deadline = Infinity } = {}) {
  if (pastDeadline(deadline) || !EDIT_TOOL.test(tool) || !await isProduct(root)) return;
  // 書き終えるための時間しか残っていなければ、対象を覚えずに印だけ残す。
  if (pastDeadline(deadline - RECORD_WRITE_MS)) { if (targets.length) await markIncomplete(root, input, EDITS_LATE_REASON, deadline); return; }
  const product = [], records = [], requirements = [];
  let incomplete = false;
  // 場所の覚えは、書き込み先を調べるこのループの中だけで使う（親のフォルダーと根の実体を辿り直さない）。
  withPlaceMemo(() => {
    for (const target of targets) {
      if (pastDeadline(deadline - RECORD_WRITE_MS)) { incomplete = true; break; }
      const { name } = locate(root, cwdOf(root, input), target);
      if (!name) continue;
      if (REQUIREMENTS_PATH.test(name)) requirements.push(name);
      if (RECORD_FILE.test(name)) records.push(name);
      else if (!RECORD_AREA.test(name)) product.push(name);
    }
  });
  if (!product.length && !records.length && !requirements.length && !incomplete) return;
  if (pastDeadline(deadline)) return;
  await updateState(root, input, async state => {
    const now = new Date().toISOString();
    for (const name of new Set(product)) {
      if (pastDeadline(deadline - RECORD_WRITE_MS)) { incomplete = true; break; }
      state.edits[name] = { at: now, existed: state.edits[name]?.existed ?? await exists(pathInside(root, name)) };
    }
    for (const name of records) state.records.push({ path: name, at: now });
    if (requirements.length) {
      const edited = { ...state.requirements?.edited };
      for (const name of requirements) { delete edited[name]; edited[name] = now; }
      state.requirements = { ...state.requirements, edited: Object.fromEntries(Object.entries(edited).slice(-REQUIREMENTS_EDIT_LIMIT)) };
    }
    if (incomplete) state.incomplete = { at: now, reason: INCOMPLETE_REASON };
  }, deadline);
}

// この会話が実行した記録コマンド（作業記録のstart/checkpoint/close、作業ログ）を覚える。成否は終了時にファイルで確かめる。
// 読み方（元の 2 つの正規表現と同じ結果を、長さに比例する時間で返す）:
//   node … tools/harness.mjs の後ろが session checkpoint|close … --id 値（同じ段の中。段の区切りは改行・;・&・|）、log、session start のどれか。
//   npm run session:checkpoint|close … --id 値（同じ段の中）。npm run session:start。
// 元の正規表現は /…session:close\b[^\n;&|]*?--id…/ の形で、--id の無い頭が段の中に多く並ぶと、頭ごとに段の終わりまで読み直して 2 乗の時間がかかる
// （npm run session:close の並びの 24.9 万字で 0.6〜1 秒）。ここでは頭を正規表現で探し、後ろの --id は「ある位置より後ろの最初の --id」を覚えて使い回す。
const NODE_HEAD = /\bnode(?:\.exe)?["']?\s+["']?(?:[^\s"';&|]*[\\/])?tools[\\/]harness\.mjs["']?\s+/gi;
const NODE_SESSION = /session\s+(?:checkpoint|close)\b/iy;
const NODE_LOG = /log\b/iy;
const NODE_START = /session\s+start\b/iy;
const NPM_HEAD = /\bnpm(?:\.cmd)?\s+run\s+session:(?:checkpoint|close)\b/gi;
const NPM_START = /\bnpm(?:\.cmd)?\s+run\s+session:start\b/gi;
const ID_FLAG = /--id(?:=|\s+)["']?([^\s"';&|]+)/gi;
const STEP_END = /[\n;&|]/g;
// from より後ろで、同じ段の中の最初の --id 値。{ end, id } か null。
function idReader(text) {
  let stepFrom = -1, stepEnd = -1, idFrom = -1, idMatch = null;
  return from => {
    // 段の終わり: [stepFrom, stepEnd) に区切りが無いので、from がその間なら同じ終わり。
    if (!(from >= stepFrom && from <= stepEnd)) {
      STEP_END.lastIndex = from;
      const found = STEP_END.exec(text);
      stepFrom = from; stepEnd = found ? found.index : text.length;
    }
    // idFrom より後ろの最初の --id が idMatch。from が idFrom と idMatch の位置の間なら同じもの（無ければ後ろにも無い）。
    if (!(idFrom >= 0 && from >= idFrom && (idMatch === null || from <= idMatch.index))) {
      ID_FLAG.lastIndex = from;
      idMatch = ID_FLAG.exec(text);
      idFrom = from;
    }
    if (!idMatch || idMatch.index > stepEnd) return null;
    return { end: idMatch.index + idMatch[0].length, id: idMatch[1] };
  };
}
// head の一致ごとに tail（頭の終わりの位置）で後ろを読み、合えば { end, record } を返す。matchAll と同じく、合えばその後ろから、
// 合わなければ頭の始まりの次の位置から探し直す。
function scanRecords(text, head, tail) {
  const found = [];
  head.lastIndex = 0;
  for (let match; (match = head.exec(text));) {
    const read = tail(match.index + match[0].length);
    if (read) { found.push(read.record); head.lastIndex = read.end; }
    else head.lastIndex = match.index + 1;
  }
  return found;
}
const sticky = (pattern, text, at) => { pattern.lastIndex = at; return pattern.test(text) ? pattern.lastIndex : -1; };
export function commandRecords(command) {
  const text = String(command);
  const idAfter = idReader(text);
  const nodeRecords = scanRecords(text, NODE_HEAD, at => {
    const session = sticky(NODE_SESSION, text, at);
    if (session >= 0) { const id = idAfter(session); if (id) return { end: id.end, record: { session: id.id } }; }
    const log = sticky(NODE_LOG, text, at);
    if (log >= 0) return { end: log, record: { log: true } };
    const start = sticky(NODE_START, text, at);
    return start >= 0 ? { end: start, record: { start: true } } : null;
  });
  const npmRecords = scanRecords(text, NPM_HEAD, at => { const id = idAfter(at); return id ? { end: id.end, record: { session: id.id } } : null; });
  return [...nodeRecords, ...npmRecords, ...[...text.matchAll(NPM_START)].map(() => ({ start: true }))];
}
export async function trackCommand(root, input, command, { deadline = Infinity } = {}) {
  if (pastDeadline(deadline) || !await isProduct(root)) return;
  const records = commandRecords(command);
  if (!records.length || pastDeadline(deadline)) return;
  await updateState(root, input, async state => {
    const now = new Date().toISOString();
    for (const record of records) state.records.push({ ...record, at: now });
  }, deadline);
}

// ---- Gitの差分（シェルでの改名・移動・一括置換も数えるため） ----
// 応答の最初のPreToolUseで、HEADと「その時点で変わっていたpathごとの更新時刻・大きさ」を基準として覚え、終了時に比べる。
// Gitが無い・案件のフォルダーがGitのトップでない・時間切れ・変更が多すぎる時は使わず、編集ツールの記録だけで数える。
const GIT_PATH_LIMIT = 2000;
const GIT_BUDGET_MS = 3000;
const GIT_CALL_MS = 2500;
const GIT_OUTPUT_BYTES = 1024 * 1024;
// 文書・記録と、ハーネスが管理する場所（保護対象（.harness/ を含む）と、配布の管理一覧（distribution.mjs の管理対象。
// ARCHITECTURE.md・.gitattributes・scripts/・配布する tests/・vendor/databricks-skills/ など））は数えない。ハーネスの更新で変わるため。
const countedPath = name => !RECORD_AREA.test(name) && !protectedPath(name) && !harnessManagedPath(name);
// 親のリポジトリや別の場所を指す環境変数があっても、案件のフォルダーのGitだけを見る。
function gitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(key)));
}
// clock: 時間で切れた（締め切りを過ぎて走らせなかった・時間切れで止めた）時に clock.cut を真にする（Git の基準を締め切りで切ったかを知るため）。
function runGit(root, args, deadline, clock = {}) {
  const timeout = Math.min(GIT_CALL_MS, deadline - Date.now());
  if (timeout <= 0) { clock.cut = true; return { ok: false, status: null, stdout: '', overflow: false }; }
  const result = spawnSync('git', ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8', env: gitEnv(), timeout, maxBuffer: GIT_OUTPUT_BYTES, windowsHide: true, shell: false });
  if (result.error?.code === 'ETIMEDOUT') clock.cut = true;
  return { ok: !result.error && result.status === 0, status: result.status, stdout: result.stdout ?? '', overflow: result.error?.code === 'ENOBUFS' };
}
// 案件のフォルダーがGitのトップの時だけ、HEAD（まだcommitが無ければnull）を返す。実体のpathで比べる（Windowsは大文字小文字を区別しない）。
function gitRepository(root, deadline, clock) {
  let result = runGit(root, ['rev-parse', '--show-toplevel', 'HEAD'], deadline, clock), head = null;
  if (result.ok) head = result.stdout.split('\n')[1]?.trim() || null;
  else if (!(result = runGit(root, ['rev-parse', '--show-toplevel'], deadline, clock)).ok) return null;
  const top = result.stdout.split('\n')[0].trim();
  if (!top || fold(realPath(resolve(top))) !== fold(realPath(resolve(root)))) return null;
  return { head };
}
// 状態の文字を、増えた・消えた・変わったに分ける（索引に足して作業中に消したものは、HEADから見て変化なし）。
function statusKind(x, y) {
  if (x === '?') return 'added';
  if (x === '!' || (x === 'A' && y === 'D')) return null;
  if (x === 'A' || y === 'A') return 'added';
  if (x === 'D' || y === 'D') return 'deleted';
  return 'modified';
}
// -z の出力は引用符なしで、日本語のpathも壊れない（core.quotePath に依らない）。出力が多すぎる時は overflow。
function gitStatus(root, deadline, clock) {
  const result = runGit(root, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames'], deadline, clock);
  if (!result.ok && !result.overflow) return null;
  const tokens = result.stdout.split('\0');
  if (result.overflow) tokens.pop();
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length < 4) continue;
    if (token[0] === 'R' || token[0] === 'C') index += 1; // 元のpath（--no-renames では出ない）
    if (entries.length >= GIT_PATH_LIMIT) return { entries, overflow: true };
    const kind = statusKind(token[0], token[1]);
    if (kind) entries.push({ path: token.slice(3), kind });
  }
  return { entries, overflow: result.overflow };
}
const COMMIT_ID = /^[0-9a-f]{40,64}$/;
const statusOf = status => status[0] === 'A' ? 'added' : status[0] === 'D' ? 'deleted' : 'modified';
// --name-status -z の出力を読む。log では各commitの前に「\x01 + committer date（秒）」の行が付き、fresh が真のcommitのpathだけを返す。
// pathは状態の直後のtokenとして読むため、pathの中の文字を見出しと取り違えない。
function nameStatus(stdout, fresh = () => true) {
  const tokens = stdout.split('\0'), entries = [];
  let counted = fresh(null);
  for (let index = 0; index < tokens.length && entries.length < GIT_PATH_LIMIT; index += 1) {
    const token = tokens[index].replace(/^\n/, '');
    const header = token.match(/^\x01(\d+)$/);
    if (header) { counted = fresh(Number(header[1])); continue; }
    if (!/^[A-Z]\d*$/.test(token)) continue;
    if (/^[RC]/.test(token)) index += 1; // 元のpath（--no-renames では出ない）
    const path = tokens[++index];
    if (counted && path) entries.push({ path, kind: statusOf(token) });
  }
  return entries;
}
// 基準のHEAD（from）から今のHEAD（to）までにcommitされた変更のうち、この応答で作ったcommitの分。数えない時はnull。
// この応答のcommit = マージでなく、committer date が基準の時刻（秒に切り下げ）以降のもの。
// - 基準が今のHEADの祖先（commitを足した、fast-forward の pull）: from..to のうち、この応答のcommitが変えたpath。上流から取り込んだ古いcommitは数えない。
// - 祖先でない（amend・reset --soft の後の commit でまとめ直した、ブランチの切替・reset）: 共通の祖先から今のHEADまでにこの応答のcommitがあれば
//   作り直したとみなし、基準と今のHEADの木の差分を数える（メッセージだけの amend は差分が空、squash は新しく足した分だけ）。
//   無ければ（切替・reset だけ）数えない。共通の祖先が無い・取れない時も数えない。
// 時刻は git log --since で絞らない（範囲の中で committer date が古いcommitに当たると辿りを止め、その下のこの応答のcommitを見落とすため）。
// 範囲は from..to・共通の祖先..to に限られ、出力の量は GIT_OUTPUT_BYTES・GIT_PATH_LIMIT で抑える。
// --no-show-signature: 案件の log.showSignature=true で署名の確認の文が見出しの前に付き、見出しを読めなくなるのを防ぐ。
function gitCommitted(root, from, to, since, deadline) {
  const seconds = Math.floor(Date.parse(since) / 1000);
  if (!COMMIT_ID.test(from) || !COMMIT_ID.test(to) || !Number.isFinite(seconds)) return null;
  const base = runGit(root, ['merge-base', from, to], deadline);
  const common = base.ok ? base.stdout.trim() : '';
  if (!COMMIT_ID.test(common)) return null;
  const recent = time => time !== null && time >= seconds;
  const window = ['--no-merges', '--no-show-signature'];
  if (common === from) {
    const result = runGit(root, ['log', ...window, '--format=%x01%ct', '--name-status', '-z', '--no-renames', `${from}..${to}`, '--'], deadline);
    return result.ok ? nameStatus(result.stdout, recent) : null;
  }
  const rebuilt = runGit(root, ['log', ...window, '--format=%ct', `${common}..${to}`, '--'], deadline);
  if (!rebuilt.ok || !rebuilt.stdout.split('\n').some(line => /^\d+$/.test(line.trim()) && recent(Number(line)))) return null;
  const result = runGit(root, ['diff', '--name-status', '-z', '--no-renames', from, to, '--'], deadline);
  return result.ok ? nameStatus(result.stdout) : null;
}
// [更新時刻, 大きさ, 最後に触れた時刻（改名でも変わる ctime を含む）]。無ければnull。
async function fileStamp(root, name) {
  try { const info = await stat(join(root, name)); return [info.mtimeMs, info.size, Math.max(info.mtimeMs, info.ctimeMs)]; } catch { return null; }
}
// 消えたファイルは、残っている一番近い親のフォルダーの時刻（中のファイルを消す・移すと変わる）を、最後に触れた時刻とみなす。
async function removedStamp(root, name) {
  for (let directory = dirname(name); ; directory = dirname(directory)) {
    const stamp = await fileStamp(root, directory === '.' ? '' : directory);
    if (stamp || directory === '.' || directory === dirname(directory)) return stamp ? stamp[2] : null;
  }
}
const sameStamp = (prior, now) => prior === null || now === null ? prior === now : Array.isArray(prior) && prior[0] === now[0] && prior[1] === now[1];
// 同じpathが2回出た時（commit後にまた変えた、消してから作り直した）の種類。
const combineKind = (a, b) => !a || a === b ? b : a === 'modified' ? b : b === 'modified' ? a : 'modified';

// limit: hook の残りの時間（Date.now() の時刻）。Git の締め切りは GIT_BUDGET_MS と limit の早い方。
// limit の方が早く、Git が時間で切れた時は { cut: true }（基準として保存しない）。GIT_BUDGET_MS で切れた時は今までどおり Git を使えなかった基準。
async function gitBaseline(root, limit = Infinity) {
  const started = Date.now(), deadline = Math.min(started + GIT_BUDGET_MS, limit), at = new Date().toISOString(), clock = {};
  const bounded = limit < started + GIT_BUDGET_MS;
  const unusable = () => bounded && clock.cut ? { cut: true } : { at, git: false };
  const repository = gitRepository(root, deadline, clock);
  if (!repository) return unusable();
  const status = gitStatus(root, deadline, clock);
  if (!status) return unusable();
  if (status.overflow) return { at, git: false };
  const changed = {};
  for (const { path } of status.entries) if (countedPath(path)) changed[path] = (await fileStamp(root, path))?.slice(0, 2) ?? null;
  return { at, git: true, head: repository.head, changed };
}

// 応答の最初のPreToolUseで、Gitの基準を覚える（既にあれば何もしない）。失敗しても操作は止めない。
// deadline を過ぎていれば始めず、Git の締め切りと lock の待ちも deadline までにする。書き終えるための時間しか残っていない時と、
// Git が締め切りで切れた時は、基準を保存せず（Git を使えなかった基準として残すと、その応答の残りで Git による数えが止まる）、記録しきれなかった印を残す
// （終了時の確認が作業メモを求める）。
export async function trackBaseline(root, input, { deadline = Infinity } = {}) {
  try {
    if (pastDeadline(deadline) || !await isProduct(root)) return;
    if ((await readState(runtimeFile(root, input))).baseline) return;
    if (pastDeadline(deadline - RECORD_WRITE_MS)) return await markIncomplete(root, input, BASELINE_LATE_REASON, deadline);
    const baseline = await gitBaseline(root, deadline - RECORD_WRITE_MS);
    if (baseline.cut) return await markIncomplete(root, input, BASELINE_LATE_REASON, deadline);
    // 要件の正本の組の指紋も、ツールが動く前に取る。Git の基準の後に、残りの時間で取る（指紋が時間を使って Git の基準を打ち切らせない）。
    // 締め切り・上限で取れなければ null で、指紋を残さない（その応答は編集の印だけで判定する。記録しきれなかった印は付けない）。
    const fingerprint = await requirementsFingerprint(root, { deadline: deadline - RECORD_WRITE_MS }).catch(() => null);
    if (pastDeadline(deadline)) return;
    await updateState(root, input, async state => {
      state.baseline ??= baseline;
      if (fingerprint && !state.requirements?.fingerprint) state.requirements = { ...state.requirements, fingerprint };
    }, deadline);
  } catch { /* 記録の補助。失敗しても操作は止めない */ }
}

// 基準からのGitの変更（応答の前から変わっていて今も同じもの、数えない場所を除く）。使えない時はnull。
async function gitChanges(root, baseline) {
  if (!baseline?.git) return null;
  const deadline = Date.now() + GIT_BUDGET_MS;
  const repository = gitRepository(root, deadline);
  const status = repository && gitStatus(root, deadline);
  if (!status) return null;
  const found = new Map();
  const add = ({ path, kind }) => { if (countedPath(path)) found.set(path, combineKind(found.get(path), kind)); };
  status.entries.forEach(add);
  if (baseline.head && repository.head && repository.head !== baseline.head) gitCommitted(root, baseline.head, repository.head, baseline.at, deadline)?.forEach(add);
  const changes = [];
  for (const [path, kind] of found) {
    const stamp = await fileStamp(root, path), prior = baseline.changed?.[path];
    if (prior !== undefined && sameStamp(prior, stamp)) continue;
    changes.push({ path, kind, touched: stamp ? stamp[2] : await removedStamp(root, path) });
  }
  return { changes, overflow: status.overflow, head: repository.head, dirty: new Set(status.entries.map(entry => fold(entry.path))) };
}

// ---- 会話の持ち主の台帳への帰属----
// 応答の中のコミットの一覧（古い順の [{ sha, subject, time, paths }]。台帳は sha と subject だけを残す）。範囲と「この応答のコミット」の見分け方は gitCommitted と同じ
// （基準が今の HEAD の祖先なら from..to、そうでなければ共通の祖先..to。マージを除き、committer date が基準の時刻（秒）以降の物）。
// work/ だけを変えたコミット（作業記録そのものの記録）は除く。数えない・読めない時は null。
const RESPONSE_COMMITS_LIMIT = 50;
function responseCommitList(root, from, to, since, deadline) {
  const seconds = Math.floor(Date.parse(since) / 1000);
  if (!COMMIT_ID.test(from) || !COMMIT_ID.test(to) || !Number.isFinite(seconds)) return null;
  if (from === to) return [];
  const base = runGit(root, ['merge-base', from, to], deadline);
  const common = base.ok ? base.stdout.trim() : '';
  if (!COMMIT_ID.test(common)) return null;
  const result = runGit(root, ['log', '--no-merges', '--no-show-signature', `--max-count=${RESPONSE_COMMITS_LIMIT}`, '--format=%x01%H%x1f%ct%x1f%s', '--name-only', '-z', `${common === from ? from : common}..${to}`, '--'], deadline);
  if (!result.ok) return null;
  const commits = [];
  let current = null;
  for (const raw of result.stdout.split('\0')) {
    const token = raw.replace(/^\n/, '');
    if (token.startsWith('\x01')) {
      const [sha, time, ...subject] = token.slice(1).split('\x1f');
      current = { sha, time: Number(time), subject: subject.join(' '), paths: [] };
      commits.push(current);
    } else if (token && current) current.paths.push(token);
  }
  return commits.filter(commit => COMMIT_ID.test(commit.sha) && commit.time >= seconds && commit.paths.some(path => !path.startsWith('work/')))
    .reverse().map(({ sha, subject, time, paths }) => ({ sha, subject, time, paths }));
}

// この会話の今の応答の中で、まだ台帳に帰属していないコミット（session checkpoint・close の記録の行が使う）。input は hook の入力の形
// （{ session_id } か { sessionId }）。応答の基準が無い・git を使えない時は []。例外を投げない。
export function pendingResponseCommits(root, input) {
  try {
    const file = runtimeFile(root, input);
    const state = JSON.parse(readFileSync(file, 'utf8'));
    const baseline = state?.baseline;
    if (!baseline?.git || !COMMIT_ID.test(baseline.head ?? '')) return [];
    const deadline = Date.now() + GIT_BUDGET_MS;
    const repository = gitRepository(root, deadline);
    if (!repository?.head) return [];
    return responseCommitList(root, baseline.head, repository.head, baseline.at, deadline) ?? [];
  } catch { return []; }
}

// 応答の終わりに台帳へ渡す物: その応答の中のコミットと、この会話の未コミットの一覧（前の一覧とこの応答で変えたファイルのうち、
// work/ の外で今も git の作業ツリーで変更のある物。git を読めない時は確かめられないので前の一覧とこの応答の物をそのまま残す）。
function responseOwnership(root, input, state, git, changes) {
  const conversation = conversationFromHookInput(input);
  if (!conversation) return null;
  const baseline = state.baseline;
  const commits = baseline?.git && baseline.head && git?.head && git.head !== baseline.head
    ? responseCommitList(root, baseline.head, git.head, baseline.at, Date.now() + GIT_BUDGET_MS) ?? [] : [];
  // 結び付けは同じ会話の id の別の provider の項目にもありうる（Copilot の 2 か所の hook。recordResponseEnd と同じ引き方）。
  const entry = boundConversation(readClaims(root), conversation.provider, conversation.id);
  const candidates = [...new Set([...(entry?.dirtyFiles ?? []), ...changes.keys()])].filter(path => !path.startsWith('work/'));
  const verified = git && !git.overflow && git.dirty;
  const dirtyFiles = verified ? candidates.filter(path => git.dirty.has(fold(path))) : candidates;
  const stillDirty = verified ? path => git.dirty.has(fold(path)) : undefined;
  return { conversation, commits, dirtyFiles, stillDirty, head: git?.head ?? null, baseHead: baseline?.head ?? null, startedAt: baseline?.at ?? null, workSession: entry?.workSession ?? null, requestedHead: entry?.checkpointRequestedHead ?? null };
}

// この応答のコミット（古い順）のうち、作業記録の最後の記録の後の物。最後の記録がこの応答の始まりより前なら全部
// （last_checkpoint は秒までの時刻なので、応答の始まりも秒に切り下げて比べる。同じ秒の記録はこの応答の中の記録とみなす）。
// この応答の中で記録した時は、作業記録の head（記録の時の HEAD）を境にする: 一覧にあればその後の物、応答の始まりの HEAD なら全部、
// どちらでもなければコミットの時刻（秒）が記録の時刻（秒）より後の物（同じ秒は記録済みとみなす）。
// inResponse は記録がこの応答の中の物か。
function commitsAfterRecord(ownership, session) {
  const started = Math.floor(Date.parse(ownership.startedAt ?? '') / 1000) * 1000;
  const recorded = Date.parse(session.last_checkpoint ?? '');
  if (!Number.isFinite(started) || !Number.isFinite(recorded) || recorded < started) return { commits: ownership.commits, inResponse: false };
  const head = String(session.head ?? '');
  const index = COMMIT_ID.test(head) ? ownership.commits.findIndex(commit => commit.sha === head) : -1;
  if (index >= 0) return { commits: ownership.commits.slice(index + 1), inResponse: true };
  if (COMMIT_ID.test(head) && head === ownership.baseHead) return { commits: ownership.commits, inResponse: true };
  return { commits: ownership.commits.filter(commit => Number.isFinite(commit.time) && commit.time * 1000 > recorded), inResponse: true };
}

// 記録の後のコミットのうち、その記録のコミット（記録と、記録の前に変えたコードを 1 つにまとめた物）を除いた物。
// この応答の中で記録した時だけ、作業記録のファイル（work/sessions/<ID>.md）を含む最初のコミットを候補にし、その work/ の外の
// ファイルがどれも記録より後に触れられていなければ（最後に触れた時刻は Git の変更の確認と同じ。消えたファイルは親のフォルダーの時刻）
// その記録のコミットとみなして数えない。記録の後に変えたコードを含む時（checkpoint の後に編集して git commit -a した時）は数える。
// 候補の前後の、作業記録のファイルを含まないコミットは数える。記録の時刻は作業記録のファイルの更新時刻（記録の秒と同じ時だけ。
// 違えば記録の秒の終わり）で比べる。
async function commitsToRecord(root, ownership, session) {
  const { commits, inResponse } = commitsAfterRecord(ownership, session);
  if (!inResponse || !session.path || !commits.length) return commits;
  const target = fold(repoRelative(root, session.path));
  const own = commits.findIndex(commit => (commit.paths ?? []).some(path => fold(path) === target));
  if (own < 0) return commits;
  const recorded = Date.parse(session.last_checkpoint ?? '');
  const written = (await fileStamp(root, repoRelative(root, session.path)))?.[0];
  const recordAt = Number.isFinite(written) && Math.floor(written / 1000) * 1000 === recorded ? written : recorded + 999;
  for (const path of commits[own].paths.filter(path => !path.startsWith('work/'))) {
    const stamp = await fileStamp(root, path);
    const touched = stamp ? stamp[2] : await removedStamp(root, path);
    if (touched === null || touched === undefined || touched > recordAt) return commits;
  }
  return commits.filter((_, position) => position !== own);
}

// 問 3: 結び付いた作業記録があり、この応答に、その作業記録の最後の記録の後の work/ の外のコミットがあれば、checkpoint を 1 回求める。
// 同じ HEAD では繰り返さない（台帳に求めた HEAD を残す）。stop hook の続きの終了（stop_hook_active）では求めない。
async function commitCheckpointRequest(root, ownership, active) {
  if (active || !ownership?.workSession || !ownership.commits.length || !ownership.head || ownership.requestedHead === ownership.head) return null;
  const session = (await sessionRecords(root, { filterProduct: false })).find(record => record.id === ownership.workSession);
  if (!session || session.status !== 'active') return null;
  const commits = await commitsToRecord(root, ownership, session);
  if (!commits.length) return null;
  const shown = commits.slice(-5).map(commit => `${commit.sha.slice(0, 7)} ${cleanInline(commit.subject).slice(0, 80)}`.trim());
  const more = commits.length > shown.length ? ` ほか${commits.length - shown.length}件` : '';
  return [
    `この応答で、作業記録 ${session.id}（${cleanInline(session.title)}）の最後の記録の後にコミットしました（${commits.length}件: ${shown.join('、')}${more}）。会話を切り替えても次の会話が続きを受け取れるよう、終了前にこの作業記録へ記録してください。`,
    `- node tools/harness.mjs session checkpoint --id ${session.id} --summary "変えた内容と確認した結果" --next "残りの作業"`,
    '利用者にコマンドの実行を頼まないでください。',
  ].join('\n');
}

async function latestLogTime(root) {
  const directory = pathInside(root, 'work/log');
  let latest = 0;
  if (!await exists(directory)) return latest;
  for (const name of (await readdir(directory)).filter(name => /^\d{4}-\d{2}\.md$/.test(name))) latest = Math.max(latest, (await stat(join(directory, name))).mtimeMs);
  return latest;
}
async function modifiedTime(root, path) {
  try { return (await stat(pathInside(root, path))).mtimeMs; } catch { return 0; }
}
// 作業記録のフォルダーで最も新しく作られた・更新された作業記録の時刻（session start の確認に使う）。
async function latestSessionTime(root) {
  const directory = pathInside(root, 'work/sessions');
  let latest = 0;
  if (!await exists(directory)) return latest;
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.md') && name.toLowerCase() !== 'readme.md')) latest = Math.max(latest, await modifiedTime(root, `work/sessions/${name}`));
  return latest;
}
// 記録の操作のうち、実際にファイルへ書かれたもの（操作の開始より後に更新）の中で最新の開始時刻。
async function confirmedRecordTime(root, records) {
  let latest = 0, sessions = null;
  for (const record of records) {
    const time = Date.parse(record.at);
    if (!Number.isFinite(time)) continue;
    let written = 0;
    if (record.log) written = await latestLogTime(root);
    else if (record.start) written = await latestSessionTime(root);
    else if (record.path) written = await modifiedTime(root, record.path);
    else if (record.session) {
      sessions ??= await sessionRecords(root, { filterProduct: false });
      const matches = sessions.filter(session => session.id === record.session || session.id.startsWith(record.session));
      if (matches.length === 1) written = await modifiedTime(root, repoRelative(root, matches[0].path));
    }
    if (written >= time - 50) latest = Math.max(latest, time);
  }
  return latest;
}

// PreToolUseの時点では編集されたか分からないため、その後に変更・作成・削除されたものだけを扱う。
async function changedSince(root, name, time, existed) {
  try { return (await stat(pathInside(root, name))).mtimeMs >= time - 2000; }
  catch (error) { if (error.code === 'ENOENT') return existed !== false; throw error; }
}

// 件数: 改名・移動は1件と数える（変わった + 増えた・消えたの多い方）。編集ツールの記録だけのものは「変わった」。
function changeCount(changes) {
  const counts = { modified: 0, added: 0, deleted: 0 };
  for (const change of changes) counts[change.kind] += 1;
  return counts.modified + Math.max(counts.added, counts.deleted);
}
const KIND_ORDER = { modified: 0, added: 1, deleted: 2 };
const pathsOf = changes => [...changes].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]).map(change => change.path);

// 理由の文。3件を超える変更は、開いている作業記録があればそこへの記録（checkpoint）を、無ければ作業メモ（log）を求める。
// 作業記録を新しく作らせない（build などの作業記録は「作るものの決定」の人の承認待ちで作られ、承認まで閉じられないため）。
// 注意が必要な箇所だけ（3件以下）なら、作業メモ（作業記録か log）を求める。
function recordRequest(paths, { count, large, open = [] }) {
  const shown = paths.slice(0, 6).join('、') + (paths.length > 6 ? ` ほか${paths.length - 6}ファイル` : '');
  const head = `製品ファイルの変更が記録されていません（${count}${shown ? `: ${shown}` : ''}）。`;
  if (large && open.length) return [
    `${head}3件を超える変更（シェルでの改名・移動・一括置換を含む）で、開いている作業記録があるため、終了前に作業記録（session）へ、変えた内容・確かめた結果・残りの作業を記録してください。作業ログ（log）では済みません。`,
    `- 開いている作業記録（${open.slice(0, 3).join('、')}${open.length > 3 ? ` ほか${open.length - 3}件` : ''}）に記録する: node tools/harness.mjs session checkpoint --id ${open.length === 1 ? open[0] : '作業記録ID'} --summary "変えた内容と確認した結果" --next "残りの作業"`,
    '利用者にコマンドの実行を頼まないでください。',
  ].join('\n');
  if (large) return [
    `${head}3件を超える変更（シェルでの改名・移動・一括置換を含む）のため、終了前に作業メモを残してください。`,
    '- node tools/harness.mjs log --summary "変えた内容と確認した結果" --file 主なファイル',
    '利用者にコマンドの実行を頼まないでください。',
  ].join('\n');
  return [
    `${head}設定・データ・権限・依存関係など注意が必要な箇所を含むため、終了前に1〜2行の作業メモを残してください。`,
    '- 作業記録（session）がある場合: node tools/harness.mjs session checkpoint --id 作業記録ID --summary "変えた内容と確認した結果" --next "残りの作業"',
    '- 作業記録が無い場合: node tools/harness.mjs log --summary "変えた内容と確認した結果" --file 主なファイル',
    '利用者にコマンドの実行を頼まないでください。',
  ].join('\n');
}

// 自動記録の説明: この会話の最後の回答の最初の一文。作業ログはGitに入るため、次のどれかに当たれば固定の文にする:
// 秘密情報・個人情報らしい文字（URL、@、長い英数字の列、7桁以上の数字、資格情報や敬称の語）、日本語が中心でない、変更を表す語が無い、長すぎる。
const RISKY_SUMMARY = /(?:https?:|:\/\/|@|eyJ[\w-]{4}|AKIA|ghp_|gho_|xox[bpas]-|\bsk-|dapi|\d[\d\s()+-]{5,}\d|パスワード|暗証|秘密|シークレット|鍵|トークン|資格情報|接続文字列|個人情報|(?<=[\p{Script=Han}\p{Script=Katakana}])さん|[都道府県]\S{0,6}[市区町村郡]|password|passwd|secret|token|credential|api[-_ ]?key|bearer)/iu;
// 変更の報告ではない文（あいさつ・前置き・質問）。
const NOT_A_CHANGE = /(?:次のとおり|以下のとおり|次の通り|以下の通り|承知|お待たせ|ありがとう|了解|でしょうか|ください)/;
const CHANGE_WORD = /(?:変更|変え|広げ|狭め|直し|修正|追加|加え|削除|消し|更新|置き換え|入れ替え|揃え|調整|移動|改名|差し替え|反映|作成|作り|増や|減ら)/;
const secretLike = text => (text.match(/[A-Za-z0-9+/=_-]{20,}/g) ?? []).some(run => /\d/.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run)) ||
  (text.match(/\S{10,}/g) ?? []).some(run => /\d/.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run) && /[^A-Za-z0-9\s]/.test(run));
async function autoSummary(input, suffix, fallback) {
  try {
    const answer = String(await lastAssistantText(input) ?? '').replace(/(`{3,}|~{3,})[\s\S]*?\1/g, ' ').replace(/`[^`\n]*`/g, '').replace(/（\s*）|\(\s*\)/g, '');
    const line = answer.split('\n').map(value => value.replace(/[`*_#>|]/g, '').replace(/^\s*(?:[-*・•]|\d+[.)])\s+/, '').trim()).find(value => value.length >= 4);
    if (!line) return fallback;
    const sentence = cleanInline(line.split(/(?<=[。！？])|(?<=[.!?])(?=\s|$)/)[0]);
    const { japanese, english } = languageProfile(sentence);
    const reportsChange = CHANGE_WORD.test(sentence) || /ました[。．!！]?$/.test(sentence);
    if (sentence.length > 100 || RISKY_SUMMARY.test(sentence) || secretLike(sentence) || NOT_A_CHANGE.test(sentence) || !reportsChange || japanese < 6 || english * 2 > japanese) return fallback;
    assertNoSecrets(sentence);
    return `${sentence}（${suffix}）`;
  } catch { return fallback; }
}

const sessionRecord = record => Boolean(record?.session || record?.start || (record?.path && SESSION_FILE.test(record.path)));
// 記録の操作の後に変えたものは、記録済みとみなさない。編集ツールの記録はPreToolUseの時刻、Gitだけで分かったものは
// 最後に触れた時刻（改名でも変わる ctime を含む。消えたファイルは残っている親のフォルダーの時刻）で比べる。
const coveredBy = (change, at) => at > 0 && (change.editAt !== undefined ? at >= change.editAt : change.touched === null || change.touched < at);
async function openSessions(root) {
  try { return (await sessionRecords(root)).filter(session => session.status === 'active').map(session => session.id); } catch { return []; }
}

// この応答で形 3 の要件の正本の組が変わったか（応答の最初の指紋と今の指紋が違う、または編集ツールで触れた組のファイルがその後に変わった）。
// 記録は stopRecordCheck が終わりに消すので、それより前に呼ぶ。案件でない・記録が無い・印が無い時は false。
// deadline（Date.now() の時刻）は今の指紋を取る締め切り。hook の stop は今から REQUIREMENTS_CHANGED_STOP_MS と
// stop の持ち時間（hook の起動から STOP_HOOK_BUDGET_MS。document-format.mjs）の残りの短い方を渡す（後に作業の記録の確認と点検が続くため）。
export async function requirementsChanged(root, input, { deadline = Infinity } = {}) {
  if (!await isProduct(root)) return false;
  const file = runtimeFile(root, input);
  if (!await exists(file)) return false;
  const marks = (await readState(file)).requirements;
  if (!marks) return false;
  // 今の指紋が上限・締め切りで取れない（null）時は、指紋では変わったと数えない（編集の印だけで判定する。止めない側）。
  if (marks.fingerprint) {
    const now = await requirementsFingerprint(root, { deadline });
    if (now && now !== marks.fingerprint) return true;
  }
  for (const [name, at] of Object.entries(marks.edited ?? {})) {
    let changed;
    try { changed = await changedSince(root, name, Date.parse(at), true); } catch { changed = false; }
    // 直下の .md は形 3 の文書の時だけ数える（形 2 の文書だけの変更では点検しない）。消えた直下の .md は指紋の違いで分かる。
    if (changed && (!REQUIREMENTS_TOP_DOCUMENT.test(name) || await isFormat3File(pathInside(root, name)))) return true;
  }
  return false;
}

// 終了時の確認。記録を求める場合はその理由（日本語）、それ以外はnull。
export async function stopRecordCheck(root, input) {
  if (!await isProduct(root)) return null;
  const file = runtimeFile(root, input);
  if (!await exists(file)) return null;
  return withRecordLock(file, async () => {
    const state = await readState(file);
    const sessionAt = await confirmedRecordTime(root, state.records.filter(sessionRecord));
    const anyAt = Math.max(sessionAt, await confirmedRecordTime(root, state.records.filter(record => !sessionRecord(record))));
    const changes = new Map();
    for (const [name, entry] of Object.entries(state.edits)) {
      const time = Date.parse(entry?.at);
      if (Number.isFinite(time) && await changedSince(root, name, time, entry.existed)) changes.set(name, { path: name, kind: 'modified', editAt: time });
    }
    let git = null;
    try { git = await gitChanges(root, state.baseline); } catch { git = null; }
    for (const change of git?.changes ?? []) {
      const prior = changes.get(change.path);
      if (prior) prior.kind = change.kind; else changes.set(change.path, change);
    }
    // 3件を超える変更は、終了の時点で開いている作業記録（status: active）があれば作業記録の操作だけで、
    // 無ければ作業ログ（log・作業ログの編集）でも解除する。注意が必要な箇所だけの変更（3件以下）は作業ログでも解除する。
    const weak = [...changes.values()].filter(change => !coveredBy(change, anyAt));
    const open = changes.size || git?.overflow ? await openSessions(root) : [];
    const strict = open.length ? [...changes.values()].filter(change => !coveredBy(change, sessionAt)) : weak;
    const many = git?.overflow && !(open.length ? sessionAt : anyAt);
    // 書き込み先が多く hook の時間の内に記録しきれなかった時は、変更の数を確かめられないので、印の後の記録が無ければ 3 件を超える変更と同じく扱う。
    const unrecorded = state.incomplete && (open.length ? sessionAt : anyAt) < Date.parse(state.incomplete.at);
    const large = changeCount(strict) > SMALL_CHANGE_FILES || Boolean(many) || Boolean(unrecorded);
    const memo = !large && weak.some(change => riskyPath(change.path));
    const pending = large ? strict : weak;
    const active = Boolean(input?.stop_hook_active || input?.stopHookActive);
    // 会話の持ち主の台帳へ、この応答のコミットと未コミットの一覧を渡す（何度渡しても同じコミットは 1 回だけ数える）。
    // 失敗しても今の振る舞いに戻る（台帳は補助の記録）。
    let commitReason = null;
    try {
      const ownership = responseOwnership(root, input, state, git, changes);
      if (ownership) {
        await recordResponseEnd(root, { ...ownership.conversation, commits: ownership.commits, dirtyFiles: ownership.dirtyFiles, stillDirty: ownership.stillDirty });
        commitReason = await commitCheckpointRequest(root, ownership, active);
        if (commitReason) await noteCheckpointRequest(root, { ...ownership.conversation, head: ownership.head });
      }
    } catch { /* 台帳に書けなければ、今の終了時の確認だけを行う */ }
    if ((large || memo) && !active) {
      const count = many ? `${GIT_PATH_LIMIT}件以上` : unrecorded ? `${typeof state.incomplete.reason === 'string' ? cleanInline(state.incomplete.reason).slice(0, 200) : INCOMPLETE_REASON}。確かめた分は${changeCount(pending)}件` : `${changeCount(pending)}件`;
      const request = recordRequest(pathsOf(pending), { count, large, open });
      return commitReason ? `${commitReason}\n\n${request}` : request;
    }
    if (commitReason) return commitReason;
    if (pending.length) await appendWorkLog(root, { summary: large || memo ? await autoSummary(input, '作業メモ未記録のため自動記録', '自動記録（作業メモ未記録）') : await autoSummary(input, '自動記録', '自動記録（変更内容の説明なし）'), files: pathsOf(pending) });
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    return null;
  });
}

// 小さな変更の履歴。人が読む1行の記録で、月ごとのファイルに追記する。
export async function appendWorkLog(root, { summary, files = [] }) {
  const text = cleanInline(summary);
  if (!text || text.length > 500) throw new Error('作業ログの要約は1〜500文字で書いてください。');
  const names = files.map(file => {
    if (typeof file !== 'string' || !file.trim() || isAbsolute(file)) throw new Error('作業ログのファイルはリポジトリ内の相対パスで指定してください。');
    return repoRelative(root, pathInside(root, file));
  });
  assertNoSecrets(text + ' ' + names.join(' '));
  const now = new Date(), month = now.toISOString().slice(0, 7);
  const path = pathInside(root, `work/log/${month}.md`);
  const shown = names.slice(0, 8).map(name => '`' + name + '`').join('、') + (names.length > 8 ? ` ほか${names.length - 8}件` : '');
  const line = `- ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC ${text}${shown ? `（${shown}）` : ''}`;
  await withRecordLock(path, async () => {
    const heading = `# 作業ログ ${month.slice(0, 4)}年${Number(month.slice(5))}月\n\n小さな変更の履歴です。まとまった作業は work/sessions/ の作業記録を参照してください。\n\n`;
    const prior = await exists(path) ? (await readFile(path, 'utf8')).replace(/\n*$/, '\n') : heading;
    await atomicWrite(path, prior + line + '\n');
  });
  return { path: repoRelative(root, path), line };
}
