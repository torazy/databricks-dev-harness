// 会話の長さと推定の費用の計測と、区切りで新しい会話を勧める案内（閾値を越えた区切りでだけ、止めずに 2 行を出す）。
// 会話ごとの受領を .harness/runtime/usage/<会話の ID>.json（Git の外）に置く。人の発言の本文・会話の記録の中身は残さない。
// statusLine は頻繁に呼ばれるので、このモジュールは静的には node の標準だけを読む（重いモジュールは必要な時に動的に読む）。
// どの関数も hook の判断を変えないよう、失敗は呼び出し側か中で握りつぶす。
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import process from 'node:process';

export const USAGE_DIRECTORY = '.harness/runtime/usage';
// 閾値の初めの値（仮。要件の 7 の実測で決め直す）。案件の設定の session.thresholds で変えられる。
export const DEFAULT_THRESHOLDS = Object.freeze({ contextTokens: 150_000, costIncreaseUsd: 2, humanTurns: 20 });
// statusLine の値が無い時の推定: 会話の記録のファイルの大きさ（バイト）をこの係数で割ってトークン数の概算にする。
// 中身の形に頼らない粗い推定（記録には道具の出力・付帯の情報も入る）。実測で直す。
export const TRANSCRIPT_BYTES_PER_TOKEN = 4;
// 会話の記録を 1 回の Stop で読む上限（前回の続きから。越えた分は末尾だけを読み、人の発言の数は概算になる）。
export const TRANSCRIPT_SCAN_MAX_BYTES = 8 * 1024 * 1024;
// つなぎ（利用者の statusLine）の待ち時間の上限。越えたらこちらの表示だけを返す。
export const CHAIN_TIMEOUT_MS = 1500;
export const CHAIN_ENV = 'HARNESS_STATUSLINE_CHAIN';
const CHAINED_ENV = 'HARNESS_STATUSLINE_CHAINED';
// 会話の ID はファイル名に使うので、英数字・_・- だけを通す（.. や区切りの文字を含む物は書かない）。
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_HEAD_BYTES = 4096;
// 駆動役・自律ループの子（human-route.mjs の AUTONOMOUS_ENV_KEYS と同じ）。人がいないので案内しない。
const AUTONOMOUS_ENV_KEYS = ['HARNESS_LOOP_ID', 'HARNESS_DRIVE_ID', 'HARNESS_DRIVE_TASK', 'HARNESS_DRIVE_REVIEW'];

export function sessionIdOf(input) {
  const id = input && typeof input === 'object' ? input.session_id ?? input.sessionId : null;
  return typeof id === 'string' && SAFE_ID.test(id) ? id : null;
}

export function usageFile(root, sessionId) {
  if (typeof sessionId !== 'string' || !SAFE_ID.test(sessionId)) throw new Error('会話の ID がファイル名に使えません。');
  return join(root, USAGE_DIRECTORY, `${sessionId}.json`);
}

const finite = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const plainObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

async function readJsonFile(path) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    return plainObject(value);
  } catch { return null; }
}

export async function readUsage(root, sessionId) {
  try { return await readJsonFile(usageFile(root, sessionId)); } catch { return null; }
}

// 受領を読み、mutate で変えて、一時ファイルから rename で置き換える（読み・書きの間が短い。壊れたファイルは作り直す）。
// core（台帳への書き込みの数・候補の数・止めた回数）もこの関数で欄を足せる: updateUsage(root, id, (usage) => { usage.ledgerWrites = ... })。
export async function updateUsage(root, sessionId, mutate, { provider = null, now = new Date() } = {}) {
  const file = usageFile(root, sessionId);
  const at = now.toISOString();
  const current = (await readJsonFile(file)) ?? {};
  const usage = { schemaVersion: 1, sessionId, startedAt: current.startedAt ?? at, ...current };
  usage.sessionId = sessionId;
  if (provider) usage.provider = provider;
  await mutate(usage);
  usage.updatedAt = at;
  await mkdir(join(root, USAGE_DIRECTORY), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    await writeFile(temporary, `${JSON.stringify(usage, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  return usage;
}

// ---- 設定（案件の設定の session の節。.harness/local.json の session が上書きする） ----

function positiveOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

// product.config.json（Git で追跡。チームの値）を読み、.harness/local.json（Git の外。その人の値）で上書きする。
export async function sessionSettings(root, env = process.env) {
  const product = plainObject((await readJsonFile(join(root, 'product.config.json')))?.session) ?? {};
  const local = plainObject((await readJsonFile(join(root, '.harness/local.json')))?.session) ?? {};
  const thresholds = { ...plainObject(product.thresholds), ...plainObject(local.thresholds) };
  let chain = null;
  for (const candidate of [env?.[CHAIN_ENV], local.statusLineChain, product.statusLineChain]) {
    if (validChain(candidate)) { chain = candidate; break; }
  }
  return {
    thresholds: {
      contextTokens: positiveOr(thresholds.contextTokens, DEFAULT_THRESHOLDS.contextTokens),
      costIncreaseUsd: positiveOr(thresholds.costIncreaseUsd, DEFAULT_THRESHOLDS.costIncreaseUsd),
      humanTurns: positiveOr(thresholds.humanTurns, DEFAULT_THRESHOLDS.humanTurns),
    },
    statusLineChain: chain,
  };
}

// つなぎのコマンドは、文字列（シェルで動かす）か、文字列の配列（[実行するもの, 引数...]。シェルを通さない）。
function validChain(value) {
  if (typeof value === 'string') return value.trim().length > 0 && value.length <= 4096 && !/[\0\r\n]/.test(value);
  return Array.isArray(value) && value.length > 0 && value.length <= 64
    && value.every((part) => typeof part === 'string' && part.length <= 4096 && !/[\0\r\n]/.test(part)) && value[0].trim().length > 0;
}

// ---- statusLine ----

// statusLine の入力（Claude Code。Copilot CLI も同じ欄があれば使う）から、記録する値を取り出す。無い欄は null。
export function statusLineValues(input) {
  const payload = plainObject(input) ?? {};
  const window = plainObject(payload.context_window) ?? plainObject(payload.contextWindow) ?? {};
  const current = plainObject(window.current_usage) ?? plainObject(window.currentUsage);
  const windowSize = finite(window.context_window_size ?? window.contextWindowSize);
  const usedPercentage = finite(window.used_percentage ?? window.usedPercentage);
  // 今の文脈の大きさ = 最後の呼び出しの入力（キャッシュの作成・読み出しを含む）。total_input_tokens は会話の累計なので文脈には使わない。
  let contextTokens = null;
  if (current) {
    const parts = [current.input_tokens, current.cache_creation_input_tokens, current.cache_read_input_tokens].map(finite);
    if (parts.some((part) => part !== null)) contextTokens = parts.reduce((sum, part) => sum + (part ?? 0), 0);
  }
  if (contextTokens === null && usedPercentage !== null && windowSize !== null) contextTokens = Math.round((usedPercentage / 100) * windowSize);
  const cost = plainObject(payload.cost);
  const model = plainObject(payload.model);
  return {
    contextTokens,
    windowSize,
    usedPercentage,
    cumulativeInputTokens: finite(window.total_input_tokens ?? window.totalInputTokens),
    costUsd: finite(cost?.total_cost_usd ?? cost?.totalCostUsd),
    model: typeof model?.display_name === 'string' ? model.display_name.slice(0, 80) : null,
  };
}

export function formatTokens(tokens) {
  if (tokens === null || tokens === undefined) return null;
  return tokens >= 10_000 ? `${(tokens / 10_000).toFixed(1)}万` : String(Math.round(tokens));
}

export function statusLineText(values) {
  const parts = [];
  const tokens = formatTokens(values.contextTokens);
  if (tokens) parts.push(`文脈 ${tokens}`);
  if (values.costUsd !== null) parts.push(`推定 $${values.costUsd.toFixed(2)}`);
  return parts.join(' / ');
}

// 受領に statusLine の値を足す。最大の文脈と、初めて見た費用（増分の基準）を持つ。
function applyStatusLine(usage, values) {
  const context = plainObject(usage.context) ?? {};
  if (values.contextTokens !== null) {
    context.latestTokens = values.contextTokens;
    context.maxTokens = Math.max(finite(context.maxTokens) ?? 0, values.contextTokens);
  }
  if (values.windowSize !== null) context.windowSize = values.windowSize;
  if (values.usedPercentage !== null) context.usedPercentage = values.usedPercentage;
  if (values.cumulativeInputTokens !== null) context.cumulativeInputTokens = values.cumulativeInputTokens;
  context.source = 'statusline';
  usage.context = context;
  if (values.costUsd !== null) {
    const cost = plainObject(usage.cost) ?? {};
    if (finite(cost.baselineUsd) === null) cost.baselineUsd = values.costUsd;
    cost.totalUsd = values.costUsd;
    cost.estimated = true;
    usage.cost = cost;
  }
  if (values.model) usage.model = values.model;
  usage.statusLineAt = new Date().toISOString();
}

function runChain(chain, raw, env) {
  try {
    const options = { input: raw, encoding: 'utf8', timeout: CHAIN_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024,
      env: { ...env, [CHAINED_ENV]: '1' } };
    const result = typeof chain === 'string'
      ? spawnSync(chain, { ...options, shell: true })
      : spawnSync(chain[0], chain.slice(1), { ...options, shell: false });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
    const text = result.stdout.replace(/\s+$/u, '');
    return text || null;
  } catch { return null; }
}

// statusLine の本体。raw は stdin の文字列。返す文字列を stdout に書く（失敗しても投げない）。
export async function statusLine(root, raw, { provider = 'claude', env = process.env } = {}) {
  let input = null;
  try { input = raw && raw.trim() ? JSON.parse(raw) : null; } catch { input = null; }
  const values = statusLineValues(input);
  const sessionId = sessionIdOf(input);
  if (sessionId && (values.contextTokens !== null || values.costUsd !== null)) {
    try { await updateUsage(root, sessionId, (usage) => applyStatusLine(usage, values), { provider }); } catch { /* 書けなくても表示は返す */ }
  }
  const own = statusLineText(values);
  // つなぎは設定に書かれたコマンドだけを動かす（入力の値からコマンドを組み立てない。入力は stdin でそのまま渡す）。
  // つなぎの中からこのコマンドがまた呼ばれた時は、つながない（循環を止める）。
  if (env?.[CHAINED_ENV]) return own;
  let settings = null;
  try { settings = await sessionSettings(root, env); } catch { settings = null; }
  if (!settings?.statusLineChain) return own;
  const chained = runChain(settings.statusLineChain, typeof raw === 'string' ? raw : '', env);
  if (!chained) return own;
  return own ? `${chained} | ${own}` : chained;
}

// ---- PreCompact の印 ----

// compact の合図が来た会話は「窓の大半を使った」とみなす（文脈の閾値を越えた扱い）。compact の hook から呼ぶ。失敗は投げない。
export async function markCompacted(root, input, { provider = null, now = new Date() } = {}) {
  const sessionId = sessionIdOf(input);
  if (!sessionId) return false;
  try {
    await updateUsage(root, sessionId, (usage) => {
      const compact = plainObject(usage.compact) ?? {};
      compact.count = (finite(compact.count) ?? 0) + 1;
      compact.lastAt = now.toISOString();
      usage.compact = compact;
    }, { provider, now });
    return true;
  } catch { return false; }
}

// ---- Stop: 会話の記録を前回の続きから読む ----

function transcriptPathOf(input, root) {
  const raw = typeof input?.transcript_path === 'string' ? input.transcript_path : input?.transcriptPath;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || /[\0\r\n]/.test(raw)) return null;
  const base = typeof input?.cwd === 'string' && input.cwd ? input.cwd : root;
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(raw) ? raw : join(base, raw);
}

// 前回の位置から末尾までを読み、人の発言の数・最後の人の発言の時刻・最後の AI の文を更新する。中身は残さない。
async function scanTranscript(path, previous, deadline) {
  const scan = { offset: 0, humanTurns: 0, lastHumanAt: null, approximate: false, ...plainObject(previous) };
  let info;
  try { info = await stat(path); } catch { return { scan: previous ?? null, bytes: null, lastAssistant: null }; }
  if (!info.isFile()) return { scan: previous ?? null, bytes: null, lastAssistant: null };
  const size = info.size;
  // 記録が短くなった（別のファイル・作り直し）時は初めから数え直す。
  const offset = finite(scan.offset);
  if (offset === null || offset > size || !Number.isInteger(offset)) Object.assign(scan, { offset: 0, humanTurns: 0, lastHumanAt: null, approximate: false });
  scan.humanTurns = finite(scan.humanTurns) ?? 0;
  let start = scan.offset;
  if (size - start > TRANSCRIPT_SCAN_MAX_BYTES) { start = size - TRANSCRIPT_SCAN_MAX_BYTES; scan.approximate = true; }
  let lastAssistant = null;
  if (size > start) {
    const { transcriptEntry } = await import('./human-route.mjs');
    const handle = await open(path, 'r');
    let buffer;
    try {
      buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
    } finally { await handle.close(); }
    // 最後の改行までを読んだ分とする（書きかけの行は次の Stop で読む）。途中から始めた時は最初の行を捨てる。
    let end = buffer.lastIndexOf(0x0a);
    if (end < 0) end = -1;
    let begin = 0;
    if (start !== scan.offset) { const first = buffer.indexOf(0x0a); begin = first < 0 ? buffer.length : first + 1; }
    let consumed = end + 1;
    if (end >= begin) {
      const lines = buffer.subarray(begin, end).toString('utf8').split('\n');
      let position = begin;
      for (const line of lines) {
        if (deadline && Date.now() > deadline) { consumed = position; break; }
        position += Buffer.byteLength(line, 'utf8') + 1;
        const entry = line.trim() ? transcriptEntry(line) : null;
        if (!entry) continue;
        if (entry.kind === 'human') { scan.humanTurns += 1; if (entry.at) scan.lastHumanAt = entry.at; }
        else if (entry.kind === 'assistant') lastAssistant = entry.text;
      }
    }
    scan.offset = start + Math.max(consumed, 0);
  }
  return { scan, bytes: size, lastAssistant };
}

// 最後の文が人への問い（？で終わる文）か。末尾の空白・閉じ括弧・強調の記号は除いて見る。
export function endsWithQuestion(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.replace(/[\s」』）)\]】*_`"'”’]+$/u, '');
  return /[?？]$/u.test(trimmed);
}

// 開いている作業記録（status: active）のうち、注目の物（HARNESS_SESSION_ID）か、最後の checkpoint が新しい物。先頭の 4KB だけを読む。
async function focusedSession(root, env) {
  const directory = join(root, 'work/sessions');
  let names;
  try { names = (await readdir(directory)).filter((name) => name.endsWith('.md') && name.toLowerCase() !== 'readme.md'); } catch { return null; }
  const { parseFrontmatter } = await import('./shared.mjs');
  const records = [];
  for (const name of names) {
    let text = '';
    try {
      const handle = await open(join(directory, name), 'r');
      try {
        const buffer = Buffer.alloc(SESSION_HEAD_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, SESSION_HEAD_BYTES, 0);
        text = buffer.subarray(0, bytesRead).toString('utf8');
      } finally { await handle.close(); }
    } catch { continue; }
    const fields = parseFrontmatter(text);
    if (fields.id && fields.status === 'active') records.push(fields);
  }
  const focus = typeof env?.HARNESS_SESSION_ID === 'string' && env.HARNESS_SESSION_ID ? records.find((record) => record.id === env.HARNESS_SESSION_ID) : null;
  if (focus) return focus;
  return records.sort((a, b) => (Date.parse(b.last_checkpoint || '') || 0) - (Date.parse(a.last_checkpoint || '') || 0))[0] ?? null;
}

async function defaultPendingCandidates(root) {
  let module;
  try { module = await import('./decision-ledger.mjs'); } catch { return []; }
  if (typeof module.pendingCandidates !== 'function') return [];
  return module.pendingCandidates(root);
}

// 台帳の有効な判断（置き換え済みを除く）の件数。数えられない時は null。
async function defaultActiveDecisionCount(root) {
  try {
    const { readLedger, activeDecisions } = await import('./decision-ledger.mjs');
    return activeDecisions(await readLedger(root)).length;
  } catch { return null; }
}

// Stop の書き漏れの検出の結果（{ created, pending, blocked, writes }）を受領に足す（止めた回数・残した候補の数・その時の未整理の候補の数・
// この会話の台帳への書き込み（add・skip）の数）。
function applyDecisionStats(record, stats, now) {
  if (!plainObject(stats)) return;
  const created = finite(stats.created);
  const pending = finite(stats.pending);
  const writes = finite(stats.writes);
  if (created === null && pending === null && writes === null && stats.blocked !== true) return;
  const decisions = plainObject(record.decisions) ?? {};
  decisions.blocks = (finite(decisions.blocks) ?? 0) + (stats.blocked === true ? 1 : 0);
  decisions.candidatesCreated = (finite(decisions.candidatesCreated) ?? 0) + (created ?? 0);
  if (pending !== null) decisions.pendingCandidates = pending;
  // 書き込みの数は台帳への書き込みの記録から数えた、その時の値（足さない）。数えられなかった回（null）は前の値を残す。
  if (writes !== null) decisions.ledgerWrites = Math.max(finite(decisions.ledgerWrites) ?? 0, writes);
  if (stats.blocked === true) decisions.lastBlockAt = now.toISOString();
  record.decisions = decisions;
}

function exceededThresholds(usage, thresholds) {
  const keys = [];
  const context = plainObject(usage.context) ?? {};
  const compacted = (finite(usage.compact?.count) ?? 0) > 0;
  if (compacted || (finite(context.maxTokens) ?? 0) >= thresholds.contextTokens) keys.push(`context-${thresholds.contextTokens}`);
  const cost = plainObject(usage.cost);
  if (cost && finite(cost.totalUsd) !== null && cost.totalUsd - (finite(cost.baselineUsd) ?? 0) >= thresholds.costIncreaseUsd) keys.push(`cost-${thresholds.costIncreaseUsd}`);
  if ((finite(usage.transcript?.humanTurns) ?? 0) >= thresholds.humanTurns) keys.push(`turns-${thresholds.humanTurns}`);
  return keys;
}

// activeDecisions: 台帳の有効な判断の件数（数えられない時は null）。0 件・不明の時は「記録済み」と書かず、decision add で残す旨を書く。
export function guidanceText(usage, title, activeDecisions = null) {
  const context = plainObject(usage.context) ?? {};
  const parts = [];
  const tokens = finite(context.maxTokens);
  const compacted = (finite(usage.compact?.count) ?? 0) > 0;
  // compact の後で、推定の値が窓の大きさを表さない時は、量を書かず「窓の大半を使った」とだけ書く。
  if (compacted && (tokens === null || context.source !== 'statusline')) parts.push('文脈の窓の大半を使用・compact 済み');
  else if (tokens !== null) parts.push(`文脈 約 ${Math.max(1, Math.round(tokens / 10_000))} 万トークン${context.source === 'estimate' ? '（会話の記録の大きさからの推定）' : ''}`);
  const cost = finite(usage.cost?.totalUsd);
  if (cost !== null) parts.push(`推定 $${cost.toFixed(2)}`);
  const turns = finite(usage.transcript?.humanTurns);
  if (!parts.length && turns !== null) parts.push(`人の発言 ${turns} 回`);
  const name = typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : '作業記録';
  const resume = `新しい会話で『${name} の続き』と送ると、そこから再開できます。`;
  const count = finite(activeDecisions);
  const ledger = count !== null && count > 0
    ? `決まったことは台帳に ${count} 件あります（次の会話の始めに渡ります）。${resume}`
    : `${count === 0 ? '判断の台帳は 0 件です。' : '判断の台帳の件数を確かめられません。'}決まったことがあれば node tools/harness.mjs decision add で台帳に残してから、${resume}`;
  return [`この会話は長くなっています（${parts.join('・') || '長さの推定のみ'}）。`, ledger].join('\n');
}

// Stop から呼ぶ。会話の記録の読み取りの位置・人の発言の数・推定の値を受領に足し、案内を出す時だけ 2 行の文を返す（ほかは null）。
// blocking: このターンで block の理由があり、block する時。block を優先し、案内は出さない（受領の更新はする）。
export async function stopGuidance(root, input, options = {}) {
  const { blocking = false, provider = null, env = process.env, now = new Date(), deadline = null, decisionStats = null } = options;
  const pendingCandidates = options.pendingCandidates ?? defaultPendingCandidates;
  const activeDecisionCount = options.activeDecisionCount ?? defaultActiveDecisionCount;
  const sessionId = sessionIdOf(input);
  if (!sessionId) return null;
  if (AUTONOMOUS_ENV_KEYS.some((key) => typeof env?.[key] === 'string' && env[key].trim())) return null;
  const settings = await sessionSettings(root, env);
  const transcriptPath = transcriptPathOf(input, root);
  const previous = await readUsage(root, sessionId) ?? {};
  const previousStopAt = previous.lastStopAt ?? null;
  let lastAssistant = null;
  const usage = await updateUsage(root, sessionId, async (record) => {
    if (transcriptPath) {
      const result = await scanTranscript(transcriptPath, record.transcript, deadline);
      if (result.scan) record.transcript = result.scan;
      lastAssistant = result.lastAssistant;
      // statusLine の値が無い時だけ、会話の記録の大きさから文脈を推定する（推定と明記）。
      if (result.bytes !== null && record.context?.source !== 'statusline') {
        const tokens = Math.round(result.bytes / TRANSCRIPT_BYTES_PER_TOKEN);
        const context = plainObject(record.context) ?? {};
        record.context = { ...context, latestTokens: tokens, maxTokens: Math.max(finite(context.maxTokens) ?? 0, tokens), source: 'estimate', bytesPerToken: TRANSCRIPT_BYTES_PER_TOKEN };
      }
    }
    applyDecisionStats(record, decisionStats, now);
    record.lastStopAt = now.toISOString();
  }, { provider, now });
  if (blocking) return null;
  const keys = exceededThresholds(usage, settings.thresholds);
  const shown = new Set(Array.isArray(usage.guidance?.keys) ? usage.guidance.keys : []);
  const fresh = keys.filter((key) => !shown.has(key));
  if (!fresh.length) return null;
  // 区切り: 開いている作業記録の checkpoint が、このターンの最後の人の発言（読めない時は前回の Stop）より後。
  const session = await focusedSession(root, env);
  const checkpointAt = Date.parse(session?.last_checkpoint || '');
  const turnStartedAt = Date.parse(usage.transcript?.lastHumanAt || '') || Date.parse(previousStopAt || '');
  if (!Number.isFinite(checkpointAt) || !Number.isFinite(turnStartedAt) || checkpointAt <= turnStartedAt) return null;
  const last = typeof input.last_assistant_message === 'string' ? input.last_assistant_message
    : typeof input.lastAssistantMessage === 'string' ? input.lastAssistantMessage : lastAssistant;
  if (endsWithQuestion(last)) return null;
  // 未整理の決定の候補が残る時は勧めない（先に片付ける）。数えられない時も勧めない。
  let candidates;
  try { candidates = await pendingCandidates(root); } catch { return null; }
  if (Array.isArray(candidates) && candidates.length > 0) return null;
  // 同じ閾値では 1 回だけ。印は排他の作成で置く（同時の Stop でも 2 回出さない）。
  const marked = [];
  for (const key of fresh) {
    try {
      await writeFile(join(root, USAGE_DIRECTORY, `${sessionId}.guidance-${key}`), `${now.toISOString()}\n`, { flag: 'wx' });
      marked.push(key);
    } catch { /* 既に出した */ }
  }
  if (!marked.length) return null;
  await updateUsage(root, sessionId, (record) => {
    const guidance = plainObject(record.guidance) ?? {};
    guidance.count = (finite(guidance.count) ?? 0) + 1;
    guidance.keys = [...new Set([...(Array.isArray(guidance.keys) ? guidance.keys : []), ...marked])];
    guidance.lastAt = now.toISOString();
    record.guidance = guidance;
  }, { provider, now }).catch(() => {});
  let active = null;
  try { active = await activeDecisionCount(root); } catch { active = null; }
  return guidanceText(usage, session?.title, active);
}
