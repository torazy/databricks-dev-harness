// 会話の長さと推定の費用の計測と、区切りで新しい会話を勧める案内（閾値を越えた区切りでだけ、止めずに 2 行を出す）。
// 会話ごとの受領を .harness/runtime/usage/<会話の ID>.json（Git の外）に置く。人の発言の本文・会話の記録の中身は残さない。
// statusLine は頻繁に呼ばれるので、このモジュールは静的には node の標準だけを読む（重いモジュールは必要な時に動的に読む）。
// どの関数も hook の判断を変えないよう、失敗は呼び出し側か中で握りつぶす。
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import process from 'node:process';

export const USAGE_DIRECTORY = '.harness/runtime/usage';
// 閾値の初めの値（仮。要件の 7 の実測で決め直す）。案件の設定の session.thresholds で変えられる。
// minHumanTurns は閾値ではなく下限: 人の発言がこの回数に満たない会話では、閾値を越えても勧めない（compact の合図が来た会話は除く）。
export const DEFAULT_THRESHOLDS = Object.freeze({ contextTokens: 150_000, costIncreaseUsd: 2, humanTurns: 20, minHumanTurns: 3 });
// statusLine の値も会話の記録の usage も無い時の推定: 記録のファイルの大きさ（バイト）をこの係数で割る。
// 係数の出典（2026-12-08 の実測）: 試験の案件の Claude Code の記録 41 本で、記録の大きさ ÷ 実際の文脈（AI の行の usage の
// 入力＋キャッシュの作成＋読み出し）は 1 トークンあたり 8.4〜15.6 バイト、多くは 9〜10。以前の 4 では実際の 2.1〜3.9 倍に膨らんでいた。
// Copilot の記録の試験の 1 本では、この係数の推定は実際（session.usage_record）の約 1.8 倍。比が会話ごとに大きく違うので、
// 推定は受領に残すだけで文脈の閾値の判定には使わない（案内に書く時は推定と明記する）。
export const TRANSCRIPT_BYTES_PER_TOKEN = 9;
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

// 会話の記録の場所が Copilot の記録（<会話の ID>/events.jsonl）か。区切りは / と \ の両方を読む（Windows の場所も来る）。
export function isCopilotTranscriptPath(value) {
  return typeof value === 'string' && /(?:^|[\\/])events\.jsonl$/u.test(value);
}

// hook の動きと、.github/hooks/harness.json の出来事の欄の対応。両方の置き場から走ることを実測した 4 つだけを見分ける。
// 要約の前（preCompact）・失敗の後（postToolUseFailure）は両方から走るかを確かめていないので、今のとおり両方で動かす（片方だけが走る版で印と記録が消えないように）。
const COPILOT_HOOK_EVENTS = Object.freeze({ context: 'sessionStart', route: 'userPromptSubmitted', policy: 'preToolUse', stop: 'agentStop' });

// Copilot（CLI・VS Code）は .github/hooks/harness.json（--provider copilot）とリポジトリの .claude/settings.json（--provider claude）の
// hook を両方走らせる。後の置き場（.claude 側）の呼び出しかを、次の 4 つが全部そろう時だけ真にする。
// - 環境に COPILOT_CLI（空でない）がある（Copilot の中から起こした claude -p の子にも継がれうるので、これだけでは見分けない）。
// - 入力に timestamp がある（Claude Code の入力には無い）。
// - 入力に transcript_path が無いか、あってもファイル名が events.jsonl（Claude Code は <会話の ID>.jsonl）。
// - 案件の .github/hooks/harness.json の同じ出来事の欄に、agent-hook.mjs <同じ動き> --provider copilot の hook（bash か powershell）がある
//   （先の置き場が同じ仕事をしている。読めない・壊れた・無い時は見分けない）。
// 見分けに当たらない時は今のとおり両方が走る（止める力は落ちない）。
export async function copilotMirroredHook(root, action, input, { provider = 'claude', env = process.env } = {}) {
  if (provider !== 'claude' || !Object.hasOwn(COPILOT_HOOK_EVENTS, action)) return false;
  if (typeof env?.COPILOT_CLI !== 'string' || !env.COPILOT_CLI.trim()) return false;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  if (input.timestamp === undefined || input.timestamp === null) return false;
  if (input.transcript_path !== undefined && input.transcript_path !== null && !isCopilotTranscriptPath(input.transcript_path)) return false;
  let config;
  try { config = JSON.parse(await readFile(join(root, '.github/hooks/harness.json'), 'utf8')); } catch { return false; }
  const hooks = config && typeof config === 'object' ? config.hooks : null;
  const entries = hooks && typeof hooks === 'object' && Object.hasOwn(hooks, COPILOT_HOOK_EVENTS[action]) ? hooks[COPILOT_HOOK_EVENTS[action]] : null;
  if (!Array.isArray(entries)) return false;
  const command = new RegExp(`agent-hook\\.mjs["']?\\s+${action}\\s+--provider\\s+copilot(?![\\w-])`, 'u');
  return entries.some((entry) => entry && typeof entry === 'object'
    && ['bash', 'powershell'].some((key) => typeof entry[key] === 'string' && command.test(entry[key])));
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
      minHumanTurns: positiveOr(thresholds.minHumanTurns, DEFAULT_THRESHOLDS.minHumanTurns),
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
// 文脈の値を初めて statusLine から書く時は、それまでの値（記録の大きさからの推定・記録の usage）の最大を引き継がない（推定の膨らみを残さない）。
// 文脈の値が無い statusLine（費用だけ）では文脈の出どころを変えない（Stop が記録の usage・推定で測り続ける）。
function applyStatusLine(usage, values) {
  const context = plainObject(usage.context) ?? {};
  if (values.contextTokens !== null) {
    const inherited = context.source === 'statusline' ? finite(context.maxTokens) ?? 0 : 0;
    context.latestTokens = values.contextTokens;
    context.maxTokens = Math.max(inherited, values.contextTokens);
    context.source = 'statusline';
    delete context.bytesPerToken;
  }
  if (values.windowSize !== null) context.windowSize = values.windowSize;
  if (values.usedPercentage !== null) context.usedPercentage = values.usedPercentage;
  if (values.cumulativeInputTokens !== null) context.cumulativeInputTokens = values.cumulativeInputTokens;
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

// 会話の記録の 1 行から今の文脈の大きさ（実際の値）を取る。{ tokens, windowSize } か null。本文は読まない。
// 行の照合（transcriptEntry）は台帳・引用と共有なので変えず、ここで行の JSON を直接読む。
// - Claude Code: AI の行の message.usage の入力＋キャッシュの作成＋キャッシュの読み出し（statusLine の current_usage と同じ式）。
//   サブエージェントの行（isSidechain）・モデルが <synthetic> の行（API の失敗などの合成の行）・usage の無い行は null。
// - Copilot（events.jsonl）: 呼び出しごとの session.usage_record の data.usage.inputTokens（キャッシュの読み出し・書き込みを含んだ
//   入力の全体なので、キャッシュは足さない）。maxPromptTokens を窓の大きさとする。本体かサブエージェントかを見分ける欄は無い。
function transcriptContextUsage(line) {
  if (!line.includes('"usage')) return null;
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (!plainObject(entry)) return null;
  if (entry.type === 'session.usage_record') {
    const usage = plainObject(plainObject(entry.data)?.usage);
    const tokens = finite(usage?.inputTokens);
    return tokens === null ? null : { tokens, windowSize: finite(usage.maxPromptTokens) };
  }
  if (entry.type !== 'assistant') return null;
  if (entry.isSidechain === true || entry.isSidechain === 'true') return null;
  const message = plainObject(entry.message);
  if (!message || message.model === '<synthetic>') return null;
  const usage = plainObject(message.usage);
  if (!usage) return null;
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens].map(finite);
  if (parts.every((part) => part === null)) return null;
  return { tokens: parts.reduce((sum, part) => sum + (part ?? 0), 0), windowSize: null };
}

// ---- block の理由が入力として戻った発言 ----

// Stop の hook が block した理由の要約値（本文は残さない）。改行・前後の空白を正規化してから sha256 の先頭 32 桁。
// Copilot は block の理由を次の入力（user.message）として会話へ戻すので、次の Stop でその発言を人の発言として数えない。
export const BLOCK_REASON_DIGESTS_MAX = 5;
export function blockReasonDigest(text) {
  if (typeof text !== 'string') return null;
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized ? createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 32) : null;
}

// 前回の位置から末尾までを読み、人の発言の数・最後の人の発言の時刻・最後の AI の文・最後の AI の行の文脈（usage）を更新する。
// 本文は残さない（受領に残すのは数と時刻だけ）。今回読んだ分に usage が無ければ前回の値を残す。
// blockDigests: 前の Stop が block した理由の要約値。本文の要約値がこれと同じ人の発言は数えない（数も最後の時刻も動かさない）。
async function scanTranscript(path, previous, deadline, blockDigests = []) {
  const scan = { offset: 0, humanTurns: 0, lastHumanAt: null, approximate: false, ...plainObject(previous) };
  let info;
  try { info = await stat(path); } catch { return { scan: previous ?? null, bytes: null, lastAssistant: null }; }
  if (!info.isFile()) return { scan: previous ?? null, bytes: null, lastAssistant: null };
  const size = info.size;
  // 記録が短くなった（別のファイル・作り直し）時は初めから数え直す。
  const offset = finite(scan.offset);
  if (offset === null || offset > size || !Number.isInteger(offset)) {
    Object.assign(scan, { offset: 0, humanTurns: 0, lastHumanAt: null, approximate: false });
    delete scan.contextTokens;
    delete scan.maxContextTokens;
    delete scan.windowSize;
  }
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
        const measured = transcriptContextUsage(line);
        if (measured !== null) {
          scan.contextTokens = measured.tokens;
          scan.maxContextTokens = Math.max(finite(scan.maxContextTokens) ?? 0, measured.tokens);
          if (measured.windowSize !== null) scan.windowSize = measured.windowSize;
        }
        const entry = line.trim() ? transcriptEntry(line) : null;
        if (!entry) continue;
        if (entry.kind === 'human') {
          if (blockDigests.length && blockDigests.includes(blockReasonDigest(entry.text))) continue;
          scan.humanTurns += 1;
          if (entry.at) scan.lastHumanAt = entry.at;
        }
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

// この会話（{ provider, id }）が台帳で持つ進行中の作業記録。持っていない・読めない時は null（推測で選ばない）。
// 記録の後にこの作業のコミットか未コミットの変更があるかも返す（台帳だけで見る。git は呼ばない）。
async function claimedSession(root, conversation) {
  try {
    const { boundConversation, readClaims } = await import('./work-claims.mjs');
    const { isSafeSessionId, ledgerCommitsAfter } = await import('./work-state.mjs');
    const ledger = readClaims(root);
    // 結び付けは同じ会話の id の別の provider の項目にもありうる（Copilot の 2 か所の hook）。
    const entry = boundConversation(ledger, conversation?.provider, conversation?.id);
    const key = entry?.key;
    const id = entry?.workSession;
    if (!key || !id || ledger.sessions[id]?.owner !== key || !isSafeSessionId(id)) return null;
    const { parseFrontmatter } = await import('./shared.mjs');
    const handle = await open(join(root, 'work/sessions', `${id}.md`), 'r');
    let text;
    try {
      const buffer = Buffer.alloc(SESSION_HEAD_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, SESSION_HEAD_BYTES, 0);
      text = buffer.subarray(0, bytesRead).toString('utf8');
    } finally { await handle.close(); }
    const fields = parseFrontmatter(text);
    if (fields.id !== id || fields.status !== 'active') return null;
    const changed = ledgerCommitsAfter(fields, ledger.sessions[id]?.commits ?? []).length > 0 || (entry.dirtyFiles?.length ?? 0) > 0
      || (ledger.sessions[id]?.dirtyFiles?.length ?? 0) > 0;
    return { ...fields, changedAfterRecord: changed };
  } catch { return null; }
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

const currentTokens = (context) => finite(context.latestTokens) ?? finite(context.maxTokens) ?? 0;
// 実際の値（statusLine・会話の記録の usage）か。推定（記録の大きさ）と分けて案内に書く。
const MEASURED_SOURCES = new Set(['statusline', 'transcript']);

function exceededThresholds(usage, thresholds) {
  const keys = [];
  const context = plainObject(usage.context) ?? {};
  const compacted = (finite(usage.compact?.count) ?? 0) > 0;
  // 今の値（最後の値）と比べる。compact の後は文脈が小さくなるので、最大では比べない（最大は受領に残すだけ）。
  // 記録の大きさからの推定は比べない（実際との比が Claude Code で 2.1〜3.9 倍、Copilot で約 1.8 倍と会話ごとに大きく違う）。
  // 推定しか無い会話で文脈を理由に勧めるのは compact の合図があった時だけ。
  const measured = MEASURED_SOURCES.has(context.source);
  if (compacted || (measured && currentTokens(context) >= thresholds.contextTokens)) keys.push(`context-${thresholds.contextTokens}`);
  const cost = plainObject(usage.cost);
  if (cost && finite(cost.totalUsd) !== null && cost.totalUsd - (finite(cost.baselineUsd) ?? 0) >= thresholds.costIncreaseUsd) keys.push(`cost-${thresholds.costIncreaseUsd}`);
  if ((finite(usage.transcript?.humanTurns) ?? 0) >= thresholds.humanTurns) keys.push(`turns-${thresholds.humanTurns}`);
  return keys;
}

// activeDecisions: 台帳の有効な判断の件数（数えられない時は null）。0 件・不明の時は「記録済み」と書かず、decision add で残す旨を書く。
// claim: この会話が持つ作業記録（{ id, changedAfterRecord }）。ある時、再開の文は「<作業記録 ID> の続き」にし、
// 記録の後にこの作業のコミットか未コミットの変更があれば「先に checkpoint する」を添える。無い時（hook の外からの呼び出し）は今の文（題名）。
export function guidanceText(usage, title, activeDecisions = null, claim = null) {
  const context = plainObject(usage.context) ?? {};
  const parts = [];
  // 閾値と同じく今の値（最後の値）を書く。測り方を添える: statusLine・記録の usage は「実測」、記録の大きさからは「推定」。
  const tokens = finite(context.latestTokens) ?? finite(context.maxTokens);
  const measured = MEASURED_SOURCES.has(context.source);
  const compacted = (finite(usage.compact?.count) ?? 0) > 0;
  // compact の後で、実測の値が無い時（推定は窓の大きさを表さない）は、量を書かず「窓の大半を使った」とだけ書く。
  if (compacted && (tokens === null || !measured)) parts.push('文脈の窓の大半を使用・compact 済み');
  else if (tokens !== null) {
    const how = measured ? '（実測）' : context.source === 'estimate' ? '（会話の記録の大きさからの推定）' : '';
    parts.push(`文脈 約 ${Math.max(1, Math.round(tokens / 10_000))} 万トークン${how}`);
  }
  const cost = finite(usage.cost?.totalUsd);
  if (cost !== null) parts.push(`推定 $${cost.toFixed(2)}`);
  // 人の発言の回数も添える。記録の途中を読み飛ばした時（大きすぎる差分）は数え漏れがあるので「以上」と書く。
  const turns = finite(usage.transcript?.humanTurns);
  if (turns !== null) parts.push(`人の発言 ${turns} 回${usage.transcript?.approximate === true ? '以上' : ''}`);
  const name = typeof claim?.id === 'string' && claim.id ? claim.id.slice(0, 160)
    : typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : '作業記録';
  const checkpointFirst = claim?.changedAfterRecord
    ? `記録の後にこの作業のコミットか未コミットの変更があるので、先に node tools/harness.mjs session checkpoint --id ${name} で記録してから、` : '';
  const resume = `${checkpointFirst}新しい会話で『${name} の続き』と送ると、そこから再開できます。`;
  const count = finite(activeDecisions);
  const ledger = count !== null && count > 0
    ? `決まったことは台帳に ${count} 件あります（次の会話の始めに渡ります）。${resume}`
    : `${count === 0 ? '判断の台帳は 0 件です。' : '判断の台帳の件数を確かめられません。'}決まったことがあれば node tools/harness.mjs decision add で台帳に残してから、${resume}`;
  return [`この会話は長くなっています（${parts.join('・') || '長さの推定のみ'}）。`, ledger].join('\n');
}

// hook の入力の形から provider を決める（Claude Code は transcript_path、Copilot は transcriptPath）。どちらも無ければ引数の値。
// Copilot が .claude/settings.json の hook に渡す入力も transcript_path を使うが、その場所は Copilot の events.jsonl なので copilot にする。
function inputProviderOf(input, fallback) {
  if (typeof input?.transcript_path === 'string') return isCopilotTranscriptPath(input.transcript_path) ? 'copilot' : 'claude';
  if (typeof input?.transcriptPath === 'string') return 'copilot';
  return fallback;
}

// Stop から呼ぶ。会話の記録の読み取りの位置・人の発言の数・推定の値を受領に足し、案内を出す時だけ 2 行の文を返す（ほかは null）。
// blocking: このターンで block の理由があり、block する時。block を優先し、案内は出さない（受領の更新はする）。
// blockReason: block する時の理由の本文。受領には要約値だけを残し（本文は残さない）、次の Stop で同じ本文の人の発言を数えない。
// provider: hook の引数の値。受領の provider は入力の形から決め、引数と違う時は引数の値を hookProvider に残す。
export async function stopGuidance(root, input, options = {}) {
  const { blocking = false, provider: hookProvider = null, env = process.env, now = new Date(), deadline = null, decisionStats = null, blockReason = null } = options;
  const provider = inputProviderOf(input, hookProvider);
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
    if (hookProvider && hookProvider !== provider) record.hookProvider = hookProvider;
    const digests = Array.isArray(record.blockReasonDigests) ? record.blockReasonDigests.filter((value) => typeof value === 'string') : [];
    if (transcriptPath) {
      const result = await scanTranscript(transcriptPath, record.transcript, deadline, digests);
      if (result.scan) record.transcript = result.scan;
      lastAssistant = result.lastAssistant;
      // statusLine の値が無い時は、会話の記録の usage（実際の値。Claude Code の AI の行・Copilot の session.usage_record）を使う。
      // usage が 1 件も無い記録だけ、大きさから推定する（推定と明記し、受領に残すだけで文脈の閾値には使わない）。
      if (result.bytes !== null && record.context?.source !== 'statusline') {
        const context = plainObject(record.context) ?? {};
        const measured = finite(result.scan?.contextTokens);
        if (measured !== null) {
          // 推定から切り替える時は、推定の最大を引き継がない（推定の膨らみを残さない）。
          const inherited = context.source === 'transcript' ? finite(context.maxTokens) ?? 0 : 0;
          const { bytesPerToken, ...rest } = context;
          record.context = { ...rest, latestTokens: measured, maxTokens: Math.max(inherited, finite(result.scan?.maxContextTokens) ?? 0, measured), source: 'transcript' };
          const windowSize = finite(result.scan?.windowSize);
          if (windowSize !== null) record.context.windowSize = windowSize;
        } else {
          const tokens = Math.round(result.bytes / TRANSCRIPT_BYTES_PER_TOKEN);
          record.context = { ...context, latestTokens: tokens, maxTokens: Math.max(finite(context.maxTokens) ?? 0, tokens), source: 'estimate', bytesPerToken: TRANSCRIPT_BYTES_PER_TOKEN };
        }
      }
    }
    // block する時は理由の要約値を残す（直近の数件。本文は残さない）。次の Stop で、入力として戻った同じ本文の発言を数えない。
    const digest = blocking ? blockReasonDigest(blockReason) : null;
    if (digest) record.blockReasonDigests = [...digests.filter((value) => value !== digest), digest].slice(-BLOCK_REASON_DIGESTS_MAX);
    applyDecisionStats(record, decisionStats, now);
    record.lastStopAt = now.toISOString();
  }, { provider, now });
  if (blocking) return null;
  const keys = exceededThresholds(usage, settings.thresholds);
  const shown = new Set(Array.isArray(usage.guidance?.keys) ? usage.guidance.keys : []);
  const fresh = keys.filter((key) => !shown.has(key));
  if (!fresh.length) return null;
  // 閾値を越えても勧めなかった時は、理由のキーと時刻を受領に残す（本文は残さない）。
  const suppress = async (reason) => {
    await updateUsage(root, sessionId, (record) => {
      const guidance = plainObject(record.guidance) ?? {};
      guidance.lastSuppressed = reason;
      guidance.lastSuppressedAt = now.toISOString();
      record.guidance = guidance;
    }, { provider, now }).catch(() => {});
    return null;
  };
  // 始めたばかりの会話では勧めない（人の発言が下限に満たない。数えられない時も 0 回とみなす）。compact の合図が来た会話は窓が本当に埋まったので除く。
  const compacted = (finite(usage.compact?.count) ?? 0) > 0;
  if (!compacted && (finite(usage.transcript?.humanTurns) ?? 0) < settings.thresholds.minHumanTurns) return suppress('few-turns');
  // hook が会話（{ provider, id }）を渡した時は、その会話が台帳で持つ作業記録だけを勧め先にする（持っていなければ勧めない）。
  // 渡らない時（hook の外からの呼び出し）は今の選び方（注目の作業記録か、最後の checkpoint が新しい物）。
  const conversation = plainObject(options.conversation);
  const session = conversation ? await claimedSession(root, conversation) : await focusedSession(root, env);
  if (!session) return suppress(conversation ? 'no-claim' : 'no-session');
  // 人の判断待ち（作るものの決定・要件の問いの答え待ちなど）の間は会話を移らせない。関門を越えた後の区切りで勧める。
  if (session.gate_status === 'pending') return suppress('gate-pending');
  // 作っただけの作業記録（最後の checkpoint が作った時刻より後でない）は、次の会話へ渡す「次」がまだ無い。
  const checkpointAt = Date.parse(session.last_checkpoint || '');
  const startedAt = Date.parse(session.started || '');
  if (!Number.isFinite(checkpointAt) || (Number.isFinite(startedAt) && checkpointAt <= startedAt)) return suppress('no-checkpoint');
  // 区切り: 開いている作業記録の checkpoint が、このターンの最後の人の発言（読めない時は前回の Stop）より後。
  const turnStartedAt = Date.parse(usage.transcript?.lastHumanAt || '') || Date.parse(previousStopAt || '');
  if (!Number.isFinite(turnStartedAt) || checkpointAt <= turnStartedAt) return suppress('not-boundary');
  const last = typeof input.last_assistant_message === 'string' ? input.last_assistant_message
    : typeof input.lastAssistantMessage === 'string' ? input.lastAssistantMessage : lastAssistant;
  if (endsWithQuestion(last)) return suppress('question');
  // 未整理の決定の候補が残る時は勧めない（先に片付ける）。数えられない時も勧めない。
  let candidates;
  try { candidates = await pendingCandidates(root); } catch { return suppress('candidates-unknown'); }
  if (Array.isArray(candidates) && candidates.length > 0) return suppress('candidates');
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
  return guidanceText(usage, session?.title, active, conversation ? { id: session.id, changedAfterRecord: session.changedAfterRecord === true } : null);
}
