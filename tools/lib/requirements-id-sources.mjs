// 番号の記録（docs/product/requirements/番号の記録.json）の読み方と、ほかの場所にある同じ記録の読み方。
// - parseIdRecordText: 記録の文を読む。2 つの枝を合わせた後の形（同じ種類が 2 行ある・合わせた時の印が残る・行末のカンマがずれる）は、
//   種類ごとに大きい方を採る（大きい方は常に安全。次の採番がきれいな形で書き戻す）。1 行に書かれた JSON で同じ種類が 2 回ある時も、
//   大きい方を採る（JSON の読みは後の方を採るため）。それ以外の読めない記録は、今までどおり止める。
// - otherRecordsHighest: 手元の枝・取得済みの相手の枝（refs/heads と refs/remotes）と、同じ PC のほかの作業場所（git worktree）の
//   番号の記録の、種類ごとの最大。git を読むだけで、ネットワークには出ない（fetch しない）。案件の根が git の根でない時は何も読まない。
//   上限ちょうど以上の値（異常な値）は採らず、種類を ignored で返す（1 つの枝の壊れた記録で、次の採番を止めないため）。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const ID_RECORD_RELATIVE_PATH = 'docs/product/requirements/番号の記録.json';
export const ID_RECORD_VALUE_LIMIT = 1_000_000;
// ほかの場所を読む時間の上限（全部の git の呼び出しの合計。ミリ秒）。
export const OTHER_RECORDS_TIMEOUT_MS = 3000;

const MARKER_LINE = /^(?:<{7}|={7}|>{7}|\|{7})(?:\s.*)?$/;
const PAIR_LINE = /^\s*"([A-Z]+)"\s*:\s*(\d+)\s*,?\s*$/;
const ANY_PAIR = /"([A-Z]+)"\s*:\s*(\d+)(?![\d.eE])/g;
const FRAME_LINE = /^\s*(?:\{|\}|\},?|"schemaVersion"\s*:\s*1\s*,?|"highest"\s*:\s*\{)\s*$/;

/** 記録に、合わせた時の印（<<<<<<< など）が残っているか。 */
export function idRecordHasMergeMarkers(text) {
  return String(text).split(/\r?\n/).some(line => /^(?:<{7}|>{7})(?:\s.*)?$/.test(line));
}

const validHighest = highest => highest && typeof highest === 'object' && !Array.isArray(highest)
  && Object.entries(highest).every(([prefix, value]) => /^[A-Z]+$/.test(prefix) && Number.isSafeInteger(value) && value >= 0 && value <= ID_RECORD_VALUE_LIMIT);

/**
 * 番号の記録の文を読む。
 * @returns {{ highest: Record<string, number>, merged: boolean } | { error: 'unreadable'|'shape', message: string }}
 *   merged: 2 つの枝を合わせた後の形を、種類ごとの大きい方で読んだ（きれいな JSON ではなかった）。
 */
export function parseIdRecordText(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const pairs = [];
  for (const line of lines) { const match = PAIR_LINE.exec(line); if (match) pairs.push([match[1], Number(match[2])]); }
  const repeated = new Set(pairs.map(([prefix]) => prefix)).size !== pairs.length;
  let parsed, parseError = null;
  try { parsed = JSON.parse(text); } catch (error) { parseError = error; }
  if (!parseError) {
    // 行の分け方に関わらず、文の中の「"種類": 数」を全部見る（1 行の JSON で同じ種類が 2 回ある時は、JSON の読みが後の方だけを採るため）。
    const everywhere = [...String(text).matchAll(ANY_PAIR)].map(match => [match[1], Number(match[2])]);
    const twice = new Set(everywhere.map(([prefix]) => prefix)).size !== everywhere.length;
    if (!repeated && !twice) {
      if (parsed?.schemaVersion !== 1 || !validHighest(parsed?.highest)) return { error: 'shape', message: 'schemaVersion: 1 と、種類ごとの最大の番号 highest が要る' };
      return { highest: { ...parsed.highest }, merged: false };
    }
    if (twice && parsed?.schemaVersion === 1 && validHighest(parsed?.highest)) {
      const highest = { ...parsed.highest };
      for (const [prefix, value] of everywhere) if (Object.hasOwn(highest, prefix)) highest[prefix] = Math.max(highest[prefix], value);
      if (!validHighest(highest)) return { error: 'shape', message: 'schemaVersion: 1 と、種類ごとの最大の番号 highest が要る' };
      return { highest, merged: true };
    }
  }
  // 合わせた後の形: 全部の行が「枠・種類の行・印」のどれかである時だけ、種類ごとの大きい方で読む。
  const known = lines.every(line => !line.trim() || PAIR_LINE.test(line) || FRAME_LINE.test(line) || MARKER_LINE.test(line));
  const versioned = lines.some(line => /^\s*"schemaVersion"\s*:\s*1\s*,?\s*$/.test(line)) && lines.some(line => /^\s*"highest"\s*:\s*\{\s*$/.test(line));
  if (!known || !versioned) {
    return parseError ? { error: 'unreadable', message: parseError.message } : { error: 'shape', message: 'schemaVersion: 1 と、種類ごとの最大の番号 highest が要る' };
  }
  const highest = {};
  for (const [prefix, value] of pairs) highest[prefix] = Math.max(highest[prefix] ?? 0, value);
  if (!validHighest(highest)) return { error: 'shape', message: 'schemaVersion: 1 と、種類ごとの最大の番号 highest が要る' };
  return { highest, merged: true };
}

const fold = process.platform === 'win32' ? value => value.toLowerCase() : value => value;
const real = path => { try { return realpathSync.native(path); } catch { return resolve(path); } };

function gitRunner(root, deadline) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(key)));
  return (args, input) => {
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, timedOut: true, stdout: Buffer.alloc(0) };
    const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', '-C', root, ...args],
      { env, timeout: left, windowsHide: true, shell: false, maxBuffer: 16 * 1024 * 1024, ...(input === undefined ? {} : { input }) });
    return { ok: !result.error && result.status === 0, timedOut: result.error?.code === 'ETIMEDOUT', missing: result.error?.code === 'ENOENT', stdout: result.stdout ?? Buffer.alloc(0) };
  };
}

// `git cat-file --batch` の出力（"<oid> blob <size>\n<中身>\n" か "<入力> missing\n" の並び）から、blob の中身を順に取り出す。
export function batchBlobs(buffer, count) {
  const found = [];
  let offset = 0;
  for (let index = 0; index < count && offset < buffer.length; index += 1) {
    const end = buffer.indexOf(0x0a, offset);
    if (end < 0) break;
    const header = buffer.subarray(offset, end).toString('utf8');
    offset = end + 1;
    const match = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(header);
    if (!match) { found.push(null); continue; }
    const size = Number(match[2]);
    found.push(match[1] === 'blob' ? buffer.subarray(offset, offset + size).toString('utf8') : null);
    offset += size + 1;
  }
  return found;
}

/**
 * 案件の根が git の作業場所の根である時だけ、git を読む道具を返す（そうでなければ null。git を呼ばないか、外の物を読まない）。
 */
export function projectGit(root, { timeoutMs = OTHER_RECORDS_TIMEOUT_MS } = {}) {
  // 根に .git が無ければ、git を起動せずに終える（git の無い案件・試験の一時フォルダーで時間を使わない）。
  if (!existsSync(join(root, '.git'))) return null;
  const run = gitRunner(root, Date.now() + timeoutMs);
  const top = run(['rev-parse', '--show-toplevel']);
  if (!top.ok) return { run, failed: top.missing ? 'git を実行できない' : top.timedOut ? '時間切れ' : 'git の根を読めない' };
  if (fold(real(top.stdout.toString('utf8').trim())) !== fold(real(root))) return null;
  return { run, failed: null };
}

/**
 * ほかの場所の番号の記録の、種類ごとの最大。
 * @returns {{ highest: Record<string, number>, read: number, unread: string|null, ignored: string[] }}
 *   read: 読んだ記録の数。unread: 読めなかった理由（読めた・読む物が無い時は null）。ignored: 上限ちょうど以上の値があって採らなかった種類。
 */
export function otherRecordsHighest(root, options = {}) {
  const highest = {};
  const ignored = [];
  let read = 0;
  const take = text => {
    const parsed = parseIdRecordText(text);
    if (parsed.error) return;
    read += 1;
    for (const [prefix, value] of Object.entries(parsed.highest)) {
      if (value >= ID_RECORD_VALUE_LIMIT) { if (!ignored.includes(prefix)) ignored.push(prefix); continue; }
      highest[prefix] = Math.max(highest[prefix] ?? 0, value);
    }
  };
  let git;
  try { git = projectGit(root, options); } catch { return { highest, read, ignored, unread: 'git を読めない' }; }
  if (!git) return { highest, read, ignored, unread: null };
  if (git.failed) return { highest, read, ignored, unread: git.failed };
  const reason = result => (result.timedOut ? '時間切れ' : 'git の読み取りの失敗');
  try {
    // 枝（手元と、取得済みの相手の枝）: commit の一覧を 1 回、記録の中身を 1 回で読む。
    const refs = git.run(['for-each-ref', '--format=%(objectname)', 'refs/heads', 'refs/remotes']);
    if (!refs.ok) return { highest, read, ignored, unread: reason(refs) };
    const commits = [...new Set(refs.stdout.toString('utf8').split(/\r?\n/).filter(line => /^[0-9a-f]{40,64}$/.test(line)))];
    if (commits.length) {
      const batch = git.run(['cat-file', '--batch'], Buffer.from(commits.map(commit => `${commit}:${ID_RECORD_RELATIVE_PATH}\n`).join(''), 'utf8'));
      if (!batch.ok) return { highest, read, ignored, unread: reason(batch) };
      for (const text of batchBlobs(batch.stdout, commits.length)) if (text !== null) take(text);
    }
    // 同じ PC のほかの作業場所（commit の前の採番も見える）。
    const trees = git.run(['worktree', 'list', '--porcelain']);
    if (!trees.ok) return { highest, read, ignored, unread: reason(trees) };
    const here = fold(real(root));
    for (const line of trees.stdout.toString('utf8').split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const place = line.slice('worktree '.length);
      if (fold(real(place)) === here) continue;
      try { take(readFileSync(join(place, ID_RECORD_RELATIVE_PATH), 'utf8')); } catch { /* その作業場所に記録が無い */ }
    }
  } catch { return { highest, read, ignored, unread: 'git の読み取りの失敗' }; }
  return { highest, read, ignored, unread: null };
}
