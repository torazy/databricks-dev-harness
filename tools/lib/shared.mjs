import { access, mkdir, readFile, rename, writeFile, open, stat, unlink } from "node:fs/promises";
import { constants, existsSync, realpathSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, relative, resolve, sep } from "node:path";
import process from "node:process";
import { hostname } from "node:os";

export async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeJson(path, value) {
  await atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}

// Windowsでは、ほかの処理（エディター・ウイルス対策・並行するエージェント）が対象を開いている間は、
// rename・unlink・readFile が一時的に EPERM・EACCES・EBUSY で失敗する。
export const BUSY_CODES = Object.freeze(["EPERM", "EACCES", "EBUSY"]);
// 呼び出しは最大40回。待ちは10msから5msずつ延ばして100msで止める（合計で約3秒）。
// 読み手の開放を待つには足り、本当に書けない時は数秒で元の例外を返す。
const BUSY_ATTEMPTS = 40;
const busyDelay = attempt => Math.min(10 + attempt * 5, 100);
const defaultSleep = ms => new Promise(done => setTimeout(done, ms));

// 一時的な使用中とみなす失敗か。Windowsだけ。Linux・macOSの EPERM・EBUSY は待っても解けない。
export function isBusyError(error, platform = process.platform) {
  return platform === "win32" && BUSY_CODES.includes(error?.code);
}

// operation を、Windowsの一時的な使用中の時だけ待って繰り返す。それ以外の失敗はすぐ投げ、
// 上限を超えたら最後の例外をそのまま投げる。options は試験用（platform・attempts・sleep を差し替える）。
export async function retryWhileBusy(operation, options = {}) {
  const { platform = process.platform, attempts = BUSY_ATTEMPTS, sleep = defaultSleep } = options;
  for (let attempt = 0; ; attempt += 1) {
    try { return await operation(); }
    catch (error) {
      if (!isBusyError(error, platform) || attempt + 1 >= attempts) throw error;
      await sleep(busyDelay(attempt));
    }
  }
}

// rename を retryWhileBusy で行う。options は試験用（rename・platform・attempts・sleep を差し替える）。
export async function renameWithRetry(from, to, options = {}) {
  const { rename: renameFile = rename, ...retry } = options;
  return retryWhileBusy(() => renameFile(from, to), retry);
}

// unlink を retryWhileBusy で行う。options は試験用（unlink・platform・attempts・sleep を差し替える）。
export async function unlinkWithRetry(path, options = {}) {
  const { unlink: unlinkFile = unlink, ...retry } = options;
  return retryWhileBusy(() => unlinkFile(path), retry);
}

export async function atomicWrite(path, content, options = {}) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  let owned = false;
  try {
    const handle = await open(temporary, 'wx');
    owned = true;
    try { await handle.writeFile(content, 'utf8'); }
    finally { await handle.close(); }
    await renameWithRetry(temporary, path, options);
  } catch (error) {
    // Remove only this invocation's exclusively created temporary file, never
    // a glob or an unknown stale file. Destination and caller backups survive.
    // 後片付けも Windows の一時的な使用中を待つ。options は rename と同じ試験用の差し替え（unlink・platform・attempts・sleep）。
    if (owned) {
      try { await unlinkWithRetry(temporary, options); }
      catch (cleanup) {
        if (cleanup.code !== 'ENOENT') error.message += `; temporary cleanup failed (${temporary}): ${cleanup.message}`;
      }
    }
    throw error;
  }
}

export function parseOptions(args) {
  const options = { _: [] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) {
      options._.push(token);
      continue;
    }
    const [rawKey, inlineValue] = token.slice(2).split(/=(.*)/s, 2);
    const key = rawKey.replaceAll("-", "_");
    let value;
    if (inlineValue !== undefined) value = inlineValue;
    else if (args[index + 1] && !args[index + 1].startsWith("--")) value = args[++index];
    else value = true;
    if (Object.hasOwn(options, key)) {
      options[key] = Array.isArray(options[key]) ? [...options[key], value] : [options[key], value];
    } else {
      options[key] = value;
    }
  }
  return options;
}

export function optionList(value) {
  if (value === undefined || value === false) return [];
  return (Array.isArray(value) ? value : [value]).map(String);
}

export function cleanInline(value, fallback = "") {
  return String(value ?? fallback).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export function slugify(value, maxLength = 60) {
  const slug = cleanInline(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength);
  return slug || "work";
}

export function asciiSlug(value, maxLength = 63) {
  const slug = cleanInline(value)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength);
  if (!slug || !/^[a-z0-9]/.test(slug)) {
    throw new Error("Name must contain an ASCII letter or number.");
  }
  return slug;
}

export function timestamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function compactTimestamp() {
  const iso = new Date().toISOString();
  return `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}-${iso.slice(20, 23)}`;
}

export function pathInside(root, candidate, label = "path") {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(root, candidate);
  if (resolvedCandidate !== resolvedRoot && !resolvedCandidate.startsWith(`${resolvedRoot}${sep}`)) {
    throw new Error(`${label} must stay inside the repository: ${candidate}`);
  }
  let ancestor = resolvedCandidate;
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) ancestor = dirname(ancestor);
  const actualRoot = realpathSync(resolvedRoot);
  const actualAncestor = realpathSync(ancestor);
  if (actualAncestor !== actualRoot && !actualAncestor.startsWith(`${actualRoot}${sep}`)) {
    throw new Error(`${label} traverses a symlink outside the repository: ${candidate}`);
  }
  return resolvedCandidate;
}

export function repoRelative(root, path) {
  return relative(root, path).replaceAll("\\", "/");
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function commandResult(command, args = [], options = {}) {
  let executable = command;
  let argv = args;
  // Run npm's JS entrypoint directly on Windows; never interpolate argv into cmd.exe.
  if (process.platform === "win32" && ["npm", "npx"].includes(command)) {
    const entrypoint = resolve(dirname(process.execPath), "node_modules", "npm", "bin", `${command}-cli.js`);
    if (existsSync(entrypoint)) { executable = process.execPath; argv = [entrypoint, ...args]; }
  }
  const result = spawnSync(executable, argv, {
    cwd: options.cwd,
    encoding: "utf8",
    input: options.input,
    env: options.env,
    shell: false,
    timeout: options.timeout ?? 30_000,
    maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
    stdio: options.stdio,
  });
  return {
    command,
    args,
    ok: !result.error && result.status === 0,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message ?? null,
  };
}

export function redact(value) {
  return String(value ?? "")
    .replace(/\b(?:dapi[a-zA-Z0-9]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|sk-[a-zA-Z0-9_-]{16,})\b/g, "[REDACTED]")
    .replace(/(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:access_token|refresh_token|client_secret|password|token)\s*["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi, "$1[REDACTED]");
}

export function assertNoSecrets(value) {
  if (redact(value) !== String(value ?? "")) throw new Error("Possible secret detected. Remove credentials before persisting durable memory.");
}

// Exclusive per-record lock. A crashed writer leaves a visible lock: inspect it before removing.
// 外す時は自分のlockかを確かめる（ほかの処理が取り直したlockは外さない）。既に無くても処理の失敗にしない。
// options は試験用（後片付けの readFile・unlink と、retryWhileBusy の platform・attempts・sleep を差し替える。sleep は引継ぎ用のlockの待ちにも使う）。省略できる。
export async function withFileLock(path, action, options = {}) {
  const { readFile: readLock = readFile, ...removal } = options;
  await mkdir(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const owner = JSON.stringify({ pid: process.pid, host: hostname(), createdAt: timestamp(), token: randomUUID() });
  let handle;
  try { handle = await open(lock, "wx"); }
  catch (error) {
    // Windowsでは、削除の途中のファイルを作り直すとEPERMになる。使用中と同じに扱う。
    if (error.code === "EEXIST" || (error.code === "EPERM" && process.platform === "win32")) throw new Error(`Record is locked: ${path}`);
    throw error;
  }
  try { await handle.writeFile(owner); }
  catch (error) { await handle.close().catch(() => {}); await removeFile(lock, removal).catch(() => {}); throw error; }
  await handle.close();
  try { return await action(); }
  finally { await releaseOwnLock(lock, owner, readLock, removal); }
}

// 自分のlockを外す。残ったlockの除去と同じ引継ぎ用のlockを取ってから「読む→自分のものか比べる→消す」を行う。
// 取らずに消すと、除去が前の持ち主の lock を読んだ後に入れ替わった新しい lock を、除去が消してしまう（ABA）。
// 引継ぎ用のlockが空かなければ短く待って再試行し、上限（TAKEOVER_WAIT_MS）まで待っても空かなければ、例外にせず lock を残して抜け、
// 解放は後ろで続ける（releaseLater）。
async function releaseOwnLock(lock, owner, readLock, removal) {
  const { sleep = defaultSleep } = removal;
  let release;
  try {
    // 上限は眠った時間の合計と経過した時刻のどちらかで数える（負荷の下では試行とタイマーの遅れで、眠った時間の合計より実際の時間が長くなる）。
    const started = Date.now();
    for (let attempt = 0, waited = 0; !(release = await acquireTakeover(lock)); attempt += 1) {
      if (waited >= TAKEOVER_WAIT_MS || Date.now() - started >= TAKEOVER_WAIT_MS) { releaseLater(lock, owner); return; }
      const delay = takeoverDelay(attempt);
      waited += delay;
      await sleep(delay);
    }
  } catch (error) {
    // lock の置き場所ごと無くなっていれば、外すものも無い（今までの「既に無ければ成功」と同じ）。
    if (error.code === "ENOENT") return;
    throw error;
  }
  try {
    // Windowsでは、ほかの処理が読んでいる間は一時的に読めない・消せないことがある。retryWhileBusy で待って再試行する。
    // 読めないまま（Windowsで上限まで、またはほかのOSの EPERM・EACCES・EBUSY）なら、例外にせず lock を残して抜ける。
    let current = null;
    try { current = await retryWhileBusy(() => readLock(lock, "utf8"), removal); }
    catch (error) {
      if (error.code !== "ENOENT" && !BUSY_CODES.includes(error.code)) throw error;
    }
    if (current === owner) await removeFile(lock, removal);
  } finally {
    await release();
  }
}

// 上限で抜けた解放を後ろで続ける。引継ぎ用のlockが取れたら、自分のlockか比べて外す。
// 長く動くプロセス（drive など）が、自分の残した lock で同じ記録を使えなくなるのを防ぐ。タイマーは unref し、プロセスの終了を妨げない。
// 置き場所が無くなった・読めない・消せない時は、あきらめて lock を残す（今の「読めなければ残す」と同じ）。
const RELEASE_LATER_MS = 60_000, RELEASE_LATER_INTERVAL_MS = 100;
function releaseLater(lock, owner) {
  const deadline = Date.now() + RELEASE_LATER_MS;
  const attempt = async () => {
    try {
      const release = await acquireTakeover(lock);
      if (!release) { if (Date.now() < deadline) setTimeout(attempt, RELEASE_LATER_INTERVAL_MS).unref(); return; }
      try { if (await retryWhileBusy(() => readFile(lock, "utf8")) === owner) await removeFile(lock); }
      finally { await release(); }
    } catch { /* あきらめる */ }
  };
  setTimeout(attempt, RELEASE_LATER_INTERVAL_MS).unref();
}

// 引継ぎ用のlock（`${lock}.takeover`）。lock の持ち主の判断と削除（通常の解放・残ったlockの除去）は、これを取った1つの処理だけが行う。
// 取れたら外す関数を、ほかの処理が持っていれば null を返す。引継ぎの途中で止まった残りは、短い時間で外す（引継ぎ自体は数ミリ秒で終わる）。
// 中身は持ち主の token。長く持った後に外す時は、自分の token の時だけ消す。古さは、中身によらず更新の時刻だけで判断する
// （作った直後で token をまだ書いていない空のものも同じ）。
const TAKEOVER_STALE_MS = 10_000;
// 通常の解放が引継ぎ用のlockを待つ上限（待ちの合計）。hook の timeout（10 秒）より十分短くする（解放は hook の中でも走る）。
// 引継ぎ用のlockを取るのは、通常の解放と、持ち主が終わっていそうな lock の除去だけなので、ふだんの待ちは数ミリ秒。
// 上限に届くのは、引継ぎの途中で殺された処理の新しい残りがある時。その時は lock を残して抜け、releaseLater が続ける。
const TAKEOVER_WAIT_MS = 3_000;
// 引継ぎ用のlockを持った時間がこれより短ければ、外す時に読まずに消す。ほかの処理が古い残りとみなすのは 10 秒を過ぎてからで、
// 削除の再試行（retryWhileBusy で最長約 3 秒）を足しても届かない。これより長く持った時は、古い残りの削除と同じ固定名のlockの下で
// 読んで自分の token か確かめてから消す（読んでから消すまでの間に、ほかの処理が古い残りとして消して取り直すのを防ぐ）。
const TAKEOVER_QUICK_RELEASE_MS = 2_000;
const takeoverDelay = attempt => Math.min(5 + attempt * 5, 25);
async function acquireTakeover(lock) {
  const takeover = `${lock}.takeover`;
  // 持った時間を長めに数えるよう、作る前の時刻を使う（ほかの処理は作った後の更新の時刻で古さを判断する）。
  const acquired = Date.now(), token = randomUUID();
  let handle;
  try { handle = await open(takeover, "wx"); }
  catch (error) {
    if (!["EEXIST", "EPERM"].includes(error.code)) throw error;
    await removeStaleTakeover(takeover);
    return null;
  }
  try { await handle.writeFile(token); }
  catch (error) { await handle.close().catch(() => {}); await removeFile(takeover).catch(() => {}); throw error; }
  try { await handle.close(); }
  catch (error) { await removeFile(takeover).catch(() => {}); throw error; }
  return () => releaseTakeover(takeover, token, acquired).catch(() => {});
}

// 自分の引継ぎ用のlockを外す。短く持っただけなら、ほかの処理が古い残りとして消すことは無いので、読まずに消す（ふだんの解放の速さを保つ。
// 読み取りはファイルの操作が 4 つ増え、負荷の下で解放が遅れた）。長く持った時は、固定名のlockの下で読み、自分の token の時だけ消す
// （10 秒より長く持つと、ほかの処理が古い残りとして消して取り直していることがある）。読めない・無い時は消さない（自分のものなら 10 秒で古い残りとして外れる）。
async function releaseTakeover(takeover, token, acquired) {
  if (Date.now() - acquired < TAKEOVER_QUICK_RELEASE_MS) { await removeFile(takeover); return; }
  let guard;
  for (let attempt = 0; !(guard = await acquireTakeoverGuard(takeover)); attempt += 1) {
    if (attempt >= 20) return;
    await defaultSleep(takeoverDelay(attempt));
  }
  try { if (await readTakeover(takeover) === token) await removeFile(takeover); }
  finally { await guard(); }
}
const readTakeover = path => retryWhileBusy(() => readFile(path, "utf8")).catch(() => null);

// 古い引継ぎ用のlockの残りを消す。下見で古くなければ何もしない（ふだんは固定名のlockを取らない）。古ければ固定名のlock
// （`${takeover}.lock`。古い残りの削除と、長く持った持ち主の解放だけが取る）の下で古さを確かめ直し、1 回だけ消す（使用中の再試行はしない。
// 消せなければ次の機会へ）。固定名のlockの下で確かめ直すので、確かめた後にほかの処理が残りを消して新しく取り直したものは消さない。
async function removeStaleTakeover(takeover) {
  try {
    if (!(await staleSince(takeover))) return;
    const guard = await acquireTakeoverGuard(takeover);
    if (!guard) return;
    try { if (await staleSince(takeover)) await unlink(takeover); }
    finally { await guard(); }
  } catch { /* ほかの処理が外した・使用中。次の機会へ */ }
}
const staleSince = async path => Date.now() - (await stat(path)).mtimeMs > TAKEOVER_STALE_MS;

// 固定名のlockを取る。取れたら外す関数を、ほかの処理が持っていれば null を返す。
// 古い残りの削除の途中で殺された処理の残りは、同じ 10 秒で古いとみなして消す。この削除は固定名のlockで守らない
// （守りが要るのは、固定名のlockの残りがあり、そのうえ古い残りの削除が 2 つ以上同時に走った時だけ）。
async function acquireTakeoverGuard(takeover) {
  const guard = `${takeover}.lock`;
  let handle;
  try { handle = await open(guard, "wx"); }
  catch (error) {
    if (!["EEXIST", "EPERM"].includes(error.code)) throw error;
    try { if (await staleSince(guard)) await unlink(guard); } catch { /* ほかの処理が外した */ }
    return null;
  }
  try { await handle.close(); }
  catch (error) { await removeFile(guard).catch(() => {}); throw error; }
  return () => removeFile(guard).catch(() => {});
}

// lock を消す。Windowsで一時的に削除できない（ほかの処理が読んでいる）場合は retryWhileBusy で待つ。既に無ければ成功。
async function removeFile(path, options = {}) {
  try { await unlinkWithRetry(path, options); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// 作業記録IDの形式。日本語などの文字を含められる。path区切り・空白・記号・制御文字は含まない。
export const SESSION_ID = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_-]{0,127}$/u;

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// 異常終了で残ったlockだけを外す。持ち主のprocessが同じPCで生きていれば外さない。書けないまま残った空のlockは2分で古いとみなす。
// まず引継ぎ用のlockを取らずに下見し、持ち主が生きていれば（ふだんの待ち）その場で見送る。待つ処理が毎回引継ぎ用のlockを取ると、
// 持ち主の解放がその合間を取りに行く形になり、負荷の下で解放が遅れる。
// 終わっていそうな時だけ引継ぎ用のlockを取り、その下で読み直して判断し、消す。判断と削除は、同時に1つの処理だけが行い（通常の解放も
// 同じものを取る）、下見の後に lock が入れ替わっていても、新しい lock は消さない。引継ぎ用のlockをほかの処理が持っていれば次の機会へ回す。
// options は試験用（lock の readFile を差し替える）。省略できる。
export async function removeAbandonedLock(lock, options = {}) {
  const { readFile: readLock = readFile, platform = process.platform } = options;
  if (!(await abandonedNow(lock, readLock, platform))) return;
  const release = await acquireTakeover(lock);
  if (!release) return;
  try {
    if (await abandonedNow(lock, readLock, platform)) await removeFile(lock).catch(() => {});
  } finally {
    await release();
  }
}

// lock を読み、持ち主が終わっている（または中身が読めず古い）かを返す。読めない・判断できない時は false（次の機会へ回す）。
async function abandonedNow(lock, readLock, platform) {
  // 削除の途中・ほかの処理が開いている lock は一時的に読めない（EPERM・EBUSY。Windows では EACCES も）。
  // 再試行はせず、次の機会に回す（次の機会にも同じ判断をするので、待つ利点が小さい）。
  // EPERM・EBUSY は今までどおり OS を問わず見送る。EACCES は Windows の一時的な使用中だけ見送り、
  // ほかの OS では権限の失敗としてすぐ投げる（待ちの締め切りまで「使用中」と取り違えないため）。
  let content;
  try { content = await readLock(lock, "utf8"); }
  catch (error) { if (["ENOENT", "EPERM", "EBUSY"].includes(error.code) || isBusyError(error, platform)) return false; throw error; }
  try {
    const holder = JSON.parse(content);
    return (holder.host === undefined || holder.host === hostname()) && !processAlive(holder.pid);
  } catch {
    try { return Date.now() - (await stat(lock)).mtimeMs > 120_000; } catch { return false; }
  }
}

// 短い競合は待ち、異常終了で残ったlockは外して続ける。待っても空かなければ日本語で理由を示す。
export async function withWaitingLock(path, action, { waitMs = 10_000, label = "記録" } = {}) {
  const deadline = Date.now() + waitMs, lock = `${path}.lock`;
  for (;;) {
    try { return await withFileLock(path, action); }
    catch (error) { if (error.message !== `Record is locked: ${path}`) throw error; }
    await removeAbandonedLock(lock);
    if (Date.now() >= deadline) throw new Error(`${label}は別の処理が使用中です。しばらく待ってから再実行してください。`);
    await new Promise(done => setTimeout(done, 25 + Math.floor(Math.random() * 25)));
  }
}

export function requireCommand(command, args, options = {}) {
  const result = commandResult(command, args, options);
  if (!result.ok) {
    const detail = cleanInline(result.stderr || result.stdout || result.error || `exit ${result.status}`);
    throw new Error(`${command} ${args.join(" ")} failed: ${detail}`);
  }
  return result;
}

export function parseVersion(text) {
  const match = String(text).match(/(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:[-+\s]|$)/);
  return match ? match.slice(1, 4).map(Number) : null;
}

export function versionAtLeast(actual, minimum) {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] > minimum[index]) return true;
    if (actual[index] < minimum[index]) return false;
  }
  return true;
}

export function parseFrontmatter(text) {
  if (!String(text).startsWith("---\n") && !String(text).startsWith("---\r\n")) return {};
  const normalized = String(text).replaceAll("\r\n", "\n");
  const end = normalized.indexOf("\n---\n", 4);
  if (end < 0) return {};
  const fields = {};
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match) fields[match[1]] = match[2].trim();
  }
  return fields;
}

export function replaceFrontmatterField(text, key, value) {
  const pattern = new RegExp(`^${key}:\\s*.*$`, "m");
  if (pattern.test(text)) return text.replace(pattern, `${key}: ${cleanInline(value)}`);
  const normalized = String(text).replaceAll("\r\n", "\n");
  const end = normalized.indexOf("\n---\n", 4);
  if (end < 0) throw new Error("Markdown file has no valid frontmatter block.");
  return `${normalized.slice(0, end)}\n${key}: ${cleanInline(value)}${normalized.slice(end)}`;
}
