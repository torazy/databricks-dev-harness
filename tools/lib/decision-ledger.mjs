// 判断の台帳と未整理の候補。
// 台帳: work/decisions/YYYY-MM.md（Git で追跡）。会話で決まったこと（判断・人の答え・訂正・やらないこと）を 1 件 1 塊で追記する。
//   人の言葉は AI が選んだ短い引用だけで、会話の記録の人の発言と字面で照らす（照合は tools/lib/human-route.mjs。人の答えの経路の照合と同じ）。
//   候補を片付ける add は、候補が持つ会話の記録の場所と発言の識別子で照らす（前の会話の候補も片付けられる）。
// 候補: .harness/runtime/decisions/candidates.jsonl（Git の外）。Stop の hook（と、Stop の来なかった前の会話は次の開始時の hook）が、
//   印のある人の発言で台帳への書き込みの無い物を残す。
//   候補には人の発言の本文を入れない（番号・種類・発言の識別子・時刻・会話の ID・会話の記録の場所だけ。会話の生の記録を Git にも作業の記録にも残さない）。
import { randomBytes } from 'node:crypto';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { atomicWrite, exists, pathInside, redact, sha256, withFileLock, withWaitingLock } from './shared.mjs';
import { ACCEPTED_QUOTE_KINDS, AUTONOMOUS_ENV_KEYS, CONVERSATION_DIRECTORY, conversationPointerFile, humanQuoteKind, normalizeText, unquotedSentences, verifyHumanQuote } from './human-route.mjs';
import { detectMarkers, freshTranscript, readTurnEntries, turnHumans } from './decision-markers.mjs';

export const LEDGER_DIRECTORY = 'work/decisions';
export const DECISION_RUNTIME = '.harness/runtime/decisions';
export const CANDIDATES_FILE = `${DECISION_RUNTIME}/candidates.jsonl`;
const SKIPS_FILE = `${DECISION_RUNTIME}/skips.jsonl`;
const ACTIVITY_FILE = `${DECISION_RUNTIME}/activity.json`;
const LEDGER_LOCK = `${DECISION_RUNTIME}/ledger`;
// 会話の記録ごとに、Stop（か開始時の見直し）で見た最後の人の発言の識別子と、その時の記録の大きさ。本文は残さない。
const SEEN_DIRECTORY = `${DECISION_RUNTIME}/seen`;
// 会話ごとに、最後に止めた時の最新の人の発言の識別子（2 回目の Stop の欄が無い provider でも、同じ候補で止め続けない）。本文は残さない。
const BLOCKED_DIRECTORY = `${DECISION_RUNTIME}/blocked`;
const COMPACT_DIRECTORY = `${DECISION_RUNTIME}/compact`;
// 人の発言が、別の正式な記録（骨子の台帳・関門の合意の記録）に丸ごと入った印。会話の記録ごとに 1 ファイル（名前は記録のパスの sha256）。
// 持つのは発言の識別子・時刻・本文の sha256・記録の種類・時刻だけで、本文は残さない。
export const RECORDED_DIRECTORY = `${DECISION_RUNTIME}/recorded`;
const RECORDED_ENTRY_LIMIT = 200;
export const RECORDED_NOTE = 'この答えは記録済み。判断の台帳（decision add）には要りません。';
// 書き込みの記録に持つ会話の数の上限（古い物から捨てる）。
const ACTIVITY_CONVERSATION_LIMIT = 200;
// 開始時に前の会話を見直す時の、中身を読む会話の数（新しい順。見た所から大きさの変わっていない会話は数えない）と持ち時間の上限。
export const SWEEP_CONVERSATION_LIMIT = 20;
export const SWEEP_TIMEOUT_MS = 1500;
// 見直しの状態（初めて見直した時刻）。無い時（更新の直後・新しい案件）は、今ある場所の記録を候補にせず、
// 今の大きさで見た所として記録するだけにする（前の版が残した古い会話の最後の発言を一斉に候補にしない）。
export const SWEEP_STATE_FILE = `${DECISION_RUNTIME}/sweep.json`;
// 見直すのは、場所の記録と会話の記録のどちらもこの時間更新されていない会話だけ（動いている別の会話のターンの途中の発言は、その会話の Stop に任せる）。
export const SWEEP_IDLE_MS = 10 * 60 * 1000;
// 場所の記録の時刻がこれより古い会話は見直さない（許可待ちのまま閉じた会話を、翌日以降の開始でも拾えるように 7 日）。
export const SWEEP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// 読む場所の記録の数（ファイルの時刻が新しい物から）。選ぶ時はディレクトリの一覧と stat だけを使い、中身はこの数だけ読む。
export const POINTER_READ_LIMIT = 50;
const POINTER_STAT_BATCH = 64;
// 候補を片付ける add で、候補の会話の記録を読む上限（decision pending と同じ）。
const CANDIDATE_READ = Object.freeze({ tailBytes: 64 * 1024 * 1024, timeoutMs: 10_000 });

export const DECISION_KINDS = Object.freeze(['decision', 'answer', 'correction', 'exclusion']);
export const KIND_LABELS = Object.freeze({ decision: '判断', answer: '答え', correction: '訂正', exclusion: 'やらないこと' });
export const SUMMARY_LIMIT = 200;
export const QUOTE_LIMIT = 200;
const REASON_LIMIT = 300;
// まとめて止める件数（未整理の候補がこの件数以上で 1 回止める）。
export const CANDIDATE_BLOCK_COUNT = 3;
// 開始時の文に入れる判断の件数と 1 件の字数。
export const CONTEXT_DECISION_COUNT = 10;
export const CONTEXT_DECISION_CHARS = 200;

const DECISION_ID = /^D-\d{8}-[0-9a-f]{6}$/;
const CANDIDATE_ID = /^C-\d{8}-[0-9a-f]{6}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const LEDGER_FILE = /^\d{4}-\d{2}\.md$/;
const LEDGER_FILE_LIMIT = 120;

const chars = (value) => Array.from(String(value)).length;
const cut = (value, maximum) => {
  const list = Array.from(String(value));
  return list.length > maximum ? list.slice(0, Math.max(0, maximum - 1)).join('') + '…' : String(value);
};
// 1 行にする（改行・制御文字・書式の文字を空白に）。
const oneLine = (value) => String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim();
const datePart = (now) => now.toISOString().slice(0, 10).replaceAll('-', '');
const newId = (prefix, now) => `${prefix}-${datePart(now)}-${randomBytes(3).toString('hex')}`;
// カンマで区切った番号の一覧（同じ番号は 1 つにまとめる）。
const list = (value) => [...new Set((value === undefined || value === false ? [] : (Array.isArray(value) ? value : [value]))
  .flatMap((item) => String(item).split(',')).map((item) => item.trim()).filter(Boolean))];
const autonomousKey = (env) => AUTONOMOUS_ENV_KEYS.find((key) => typeof env?.[key] === 'string' && env[key].trim()) ?? null;

function refuse(message) { throw new Error(message); }
function assertClean(label, value) {
  if (redact(value) !== value) refuse(`${label}に秘密の値の形（トークン・パスワードなど）があります。台帳には残せないので、その部分を除いてください。`);
}

// ---- 会話の ID ----

// 会話の記録のパスから会話の ID を作る（Claude Code は <会話の ID>.jsonl、Copilot は <会話の ID>/events.jsonl）。
// ファイル名に使えない形ならパスの sha256 の先頭を使う（パスそのものは台帳に書かない）。
export function conversationIdFromPath(path) {
  if (typeof path !== 'string' || !path) return null;
  const name = basename(path);
  const id = name === 'events.jsonl' ? basename(dirname(path)) : name.replace(/\.jsonl?$/u, '');
  return SAFE_ID.test(id) ? id : `sha256-${sha256(path).slice(0, 16)}`;
}
// hook の入力の会話の ID（ファイル名に使える形だけ）。
export function inputConversationId(input) {
  const id = input?.session_id ?? input?.sessionId;
  return typeof id === 'string' && SAFE_ID.test(id) ? id : null;
}

async function readPointerFile(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    return value?.schemaVersion === 1 && typeof value.transcriptPath === 'string' ? value : null;
  } catch { return null; }
}
// 場所の記録のうち、ファイルの時刻が新しい物から最大 limit 件（{ transcriptPath, provider, recordedAt, file, mtimeMs }）。
// 選ぶ時はディレクトリの一覧と stat だけを使い、中身は選んだ物だけ読む。deadline（Date.now() の値）を過ぎたら、そこまでに stat した物から選ぶ。
// 古い場所の記録は消さない（人の答えの照らし直し tools/lib/human-route.mjs が、答えた会話の場所の記録を新しさを問わずに使う）。
async function pointers(root, { limit = POINTER_READ_LIMIT, deadline = Infinity } = {}) {
  const directory = pathInside(root, CONVERSATION_DIRECTORY);
  let names;
  try { names = (await readdir(directory)).filter((item) => item.endsWith('.json')); } catch { return []; }
  const stamped = [];
  for (let index = 0; index < names.length; index += POINTER_STAT_BATCH) {
    if (Date.now() >= deadline) break;
    const batch = await Promise.all(names.slice(index, index + POINTER_STAT_BATCH).map(async (name) => {
      const file = join(directory, name);
      try {
        const info = await stat(file);
        return info.isFile() ? { file, mtimeMs: info.mtimeMs } : null;
      } catch { return null; }
    }));
    stamped.push(...batch.filter(Boolean));
  }
  stamped.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const found = await Promise.all(stamped.slice(0, limit).map(async (item) => {
    const value = await readPointerFile(item.file);
    return value ? { ...value, ...item } : null;
  }));
  return found.filter(Boolean);
}
async function conversationOfTranscript(root, transcriptSha256) {
  const pointer = (await pointers(root)).find((item) => sha256(item.transcriptPath) === transcriptSha256);
  return pointer ? conversationIdFromPath(pointer.transcriptPath) : null;
}
async function newestConversation(root) {
  const newest = (await pointers(root)).reduce((best, item) => (!best || Date.parse(item.recordedAt) > Date.parse(best.recordedAt) ? item : best), null);
  return newest ? { id: conversationIdFromPath(newest.transcriptPath), provider: newest.provider } : { id: null, provider: null };
}

// ---- 台帳の読み書き ----

const FIELD = { at: '時刻', summary: '要約', quote: '人の言葉', entry: '発言', conversation: '会話', session: '作業記録', replaces: '置き換え', candidates: '候補' };

function parseBlock(block, file) {
  const head = /^## (D-\d{8}-[0-9a-f]{6}) (\w+)\s*$/mu.exec(block);
  if (!head || !DECISION_KINDS.includes(head[2])) return null;
  const value = (label) => new RegExp(`^- ${label}: (.*)$`, 'mu').exec(block)?.[1]?.trim() ?? '';
  const none = (text) => (!text || text === 'none' ? null : text);
  const entry = /^(.*?)（(.*)）$/u.exec(value(FIELD.entry));
  const conversation = /^(.*?)（(.*)）$/u.exec(value(FIELD.conversation));
  const quote = value(FIELD.quote).replace(/^「/u, '').replace(/」$/u, '');
  return {
    id: head[1], kind: head[2], at: value(FIELD.at), summary: value(FIELD.summary), quote,
    entryId: none(entry?.[1] ?? value(FIELD.entry)), entryAt: none(entry?.[2] ?? null),
    conversation: none(conversation?.[1] ?? value(FIELD.conversation)), provider: none(conversation?.[2] ?? null),
    session: none(value(FIELD.session)), replaces: none(value(FIELD.replaces)),
    candidates: none(value(FIELD.candidates))?.split(/[,、]\s*/u) ?? [], file,
  };
}

// 台帳の全件（古い順）。読めないファイル・形の合わない塊は数えない。
export async function readLedger(root) {
  const directory = pathInside(root, LEDGER_DIRECTORY);
  let names;
  try { names = (await readdir(directory)).filter((name) => LEDGER_FILE.test(name)).sort().slice(-LEDGER_FILE_LIMIT); } catch { return []; }
  const entries = [];
  for (const name of names) {
    let text;
    try { text = await readFile(join(directory, name), 'utf8'); } catch { continue; }
    for (const block of text.split(/^(?=## D-)/mu)) {
      const parsed = parseBlock(block, `${LEDGER_DIRECTORY}/${name}`);
      if (parsed) entries.push(parsed);
    }
  }
  return entries.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// 置き換え済みでない判断（新しい順）。
export function activeDecisions(entries) {
  const replaced = new Set(entries.map((entry) => entry.replaces).filter(Boolean));
  return entries.filter((entry) => !replaced.has(entry.id)).sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

function renderBlock(record) {
  return [
    `## ${record.id} ${record.kind}`, '',
    `- ${FIELD.at}: ${record.at}`,
    `- ${FIELD.summary}: ${record.summary}`,
    `- ${FIELD.quote}: 「${record.quote}」`,
    `- ${FIELD.entry}: ${record.entryId ?? 'none'}（${record.entryAt ?? 'none'}）`,
    `- ${FIELD.conversation}: ${record.conversation ?? 'none'}（${record.provider ?? 'none'}）`,
    `- ${FIELD.session}: ${record.session ?? 'none'}`,
    `- ${FIELD.replaces}: ${record.replaces ?? 'none'}`,
    `- ${FIELD.candidates}: ${record.candidates.length ? record.candidates.join(', ') : 'none'}`, '',
  ].join('\n');
}
function ledgerHeading(month) {
  return `# 判断の台帳 ${month.slice(0, 4)}年${Number(month.slice(5))}月\n\n`
    + '会話で決まったこと（判断・人の答え・訂正・やらないこと）の記録です。`node tools/harness.mjs decision add` で追記し、手で書き換えません。'
    + '前の判断を取り消す時は `--replaces` で新しい判断を足し、古い判断は消さずに残します（置き換え済み）。\n\n';
}

// 台帳への書き込み（add・skip）の時刻を、書き込んだ会話の ID ごとに持つ（ほかの会話の書き込みで、この会話の候補を抑えない）。
// 会話の ID が分からない書き込みは、どの会話にも効く lastWriteAt に置く（会話の ID の無い書き込みの扱いは前と同じ）。
async function readActivity(root) {
  try {
    const value = JSON.parse(await readFile(pathInside(root, ACTIVITY_FILE), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
async function touchActivity(root, now, conversation = null) {
  const file = pathInside(root, ACTIVITY_FILE);
  await withWaitingLock(file, async () => {
    const current = await readActivity(root);
    const saved = current.conversations && typeof current.conversations === 'object' && !Array.isArray(current.conversations) ? current.conversations : {};
    const conversations = Object.fromEntries(Object.entries(saved).filter(([id, at]) => SAFE_ID.test(id) && Number.isFinite(Date.parse(at))));
    const savedCounts = current.counts && typeof current.counts === 'object' && !Array.isArray(current.counts) ? current.counts : {};
    let lastWriteAt = Number.isFinite(Date.parse(current.lastWriteAt)) ? current.lastWriteAt : null;
    if (conversation && SAFE_ID.test(conversation)) conversations[conversation] = now.toISOString();
    else lastWriteAt = now.toISOString();
    const kept = Object.entries(conversations).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, ACTIVITY_CONVERSATION_LIMIT);
    // 会話ごとの書き込み（add・skip）の数（受領の「台帳への書き込みの数」）。
    const counts = Object.fromEntries(kept.map(([id]) => [id, Number.isSafeInteger(savedCounts[id]) && savedCounts[id] > 0 ? savedCounts[id] : 0]));
    if (conversation && SAFE_ID.test(conversation) && Object.hasOwn(counts, conversation)) counts[conversation] += 1;
    await atomicWrite(file, `${JSON.stringify({ schemaVersion: 1, lastWriteAt, conversations: Object.fromEntries(kept), counts }, null, 2)}\n`);
  }, { waitMs: 5000, label: '台帳への書き込みの記録' });
}
// conversations（会話の ID の配列。同じ会話の別名を並べてよい）の最後の書き込みの時刻（ミリ秒）。無ければ null。
async function lastWriteAt(root, conversations = []) {
  const value = await readActivity(root);
  const times = [value.lastWriteAt, ...conversations.filter(Boolean).map((id) => value.conversations?.[id])]
    .map((at) => Date.parse(at ?? '')).filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}
// conversations（同じ会話の別名を並べてよい）で書かれた台帳への書き込み（add・skip）の数。
async function writeCount(root, conversations = []) {
  const counts = (await readActivity(root)).counts ?? {};
  return [...new Set(conversations.filter(Boolean))].reduce((sum, id) => sum + (Number.isSafeInteger(counts[id]) && counts[id] > 0 ? counts[id] : 0), 0);
}

// ---- 候補 ----

async function readCandidates(root) {
  let text;
  try { text = await readFile(pathInside(root, CANDIDATES_FILE), 'utf8'); } catch { return []; }
  const items = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value?.schemaVersion === 1 && typeof value.id === 'string' && CANDIDATE_ID.test(value.id)) items.push(value);
    } catch { /* 壊れた行は数えない */ }
  }
  return items;
}
async function writeCandidates(root, items) {
  await atomicWrite(pathInside(root, CANDIDATES_FILE), items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : ''));
}
const candidateLock = (root) => pathInside(root, CANDIDATES_FILE);

// 片付いていない候補の配列（古い順）。usage の部分が動的 import で呼ぶ。
export async function pendingCandidates(root) {
  return (await readCandidates(root)).filter((item) => !item.resolved);
}

function checkCandidates(items, ids) {
  for (const id of ids) {
    if (!CANDIDATE_ID.test(id)) refuse(`候補の番号の形が違います: ${id}（例 C-20261207-1a2b3c。decision pending で確かめる）`);
    const found = items.find((item) => item.id === id);
    if (!found) refuse(`候補が見つかりません: ${id}（decision pending で確かめる）`);
    if (found.resolved) refuse(`候補 ${id} は片付け済みです（${found.resolvedBy ?? '記録あり'}）。`);
  }
}
async function resolveCandidates(root, ids, by, now) {
  if (!ids.length) return;
  await withWaitingLock(candidateLock(root), async () => {
    const items = await readCandidates(root);
    checkCandidates(items, ids);
    for (const item of items) if (ids.includes(item.id)) Object.assign(item, { resolved: true, resolvedAt: now.toISOString(), resolvedBy: by });
    await writeCandidates(root, items);
  }, { waitMs: 5000, label: '判断の候補' });
}

// ---- CLI: add / skip / pending / list ----

async function sessionFor(root, requested, env) {
  const { sessionRecords } = await import('./session-state.mjs');
  const records = await sessionRecords(root);
  if (requested !== undefined) {
    if (typeof requested !== 'string' || !SAFE_ID.test(requested)) refuse('--session には作業記録の ID を指定してください。');
    const found = records.find((record) => record.id === requested);
    if (!found) refuse(`作業記録が見つかりません: ${requested}`);
    return found.id;
  }
  const focus = typeof env.HARNESS_SESSION_ID === 'string' && env.HARNESS_SESSION_ID.trim();
  if (focus && records.some((record) => record.id === focus && record.status === 'active')) return focus;
  const active = records.filter((record) => record.status === 'active');
  return active.length === 1 ? active[0].id : null;
}

// options: { kind, summary, quote, replaces?, session?, candidate? }。context: { env, now, limits }（limits は試験用）。
export async function addDecision(root, options = {}, context = {}) {
  const env = context.env ?? process.env;
  const now = context.now instanceof Date ? context.now : new Date();
  if (!DECISION_KINDS.includes(options.kind)) refuse(`--kind は ${DECISION_KINDS.join('|')} のどれかです（判断・人の答え・訂正・やらないこと）。`);
  const summary = oneLine(typeof options.summary === 'string' ? options.summary : '');
  if (!summary) refuse('--summary（決まったことの要約の 1 文）が要ります。');
  if (chars(summary) > SUMMARY_LIMIT) refuse(`--summary は ${SUMMARY_LIMIT} 字以内です（今 ${chars(summary)} 字）。`);
  if (typeof options.quote !== 'string' || !oneLine(options.quote)) refuse('--quote（人の言葉の原文）が要ります。人が会話で言った言葉をそのまま引いてください。');
  const quote = oneLine(options.quote);
  if (chars(quote) > QUOTE_LIMIT) {
    const given = list(options.candidate);
    refuse(`--quote は ${QUOTE_LIMIT} 字以内です（今 ${chars(quote)} 字）。人の発言の中の 1 行か文 1 つ全体を引いてください。`
      + `この文は長すぎて引用できません（文の一部だけを引く事もできません）。発言の中の別の文（${QUOTE_LIMIT} 字以内の 1 行か文 1 つ全体）を選ぶか、`
      + (given.length ? `decision skip --candidate ${given.join(',')} --reason "…" で片付けてください。` : '残さない時は decision skip --reason "…" で理由を残してください。'));
  }
  assertClean('要約', summary);
  assertClean('人の言葉', quote);
  const replaces = options.replaces === undefined ? null : String(options.replaces);
  if (replaces !== null && !DECISION_ID.test(replaces)) refuse(`--replaces には判断の番号を指定してください（例 D-20261207-1a2b3c）: ${replaces}`);
  const candidates = list(options.candidate);
  let candidateItems = [];
  if (candidates.length) {
    const items = await readCandidates(root);
    checkCandidates(items, candidates);
    candidateItems = candidates.map((id) => items.find((item) => item.id === id));
  }
  const session = await sessionFor(root, options.session, env);
  // 候補を片付ける時は、候補が持つ会話の記録と発言の識別子で照らす（前の会話の候補も、今の会話から片付けられる）。
  // 候補を付けない時は、今の会話の記録の人の発言と照らす。
  const verified = candidateItems.length
    ? await verifyCandidateQuote(candidateItems, quote, env)
    : await verifyHumanQuote(root, { quote: options.quote, env, now, limits: context.limits });
  if (!verified.ok) refuse(`${verified.reason} ${verified.next ?? ''}`.trim() + ' 台帳は変えていません。');
  const conversation = verified.conversation !== undefined ? verified.conversation : await conversationOfTranscript(root, verified.transcriptSha256);
  const record = await withWaitingLock(pathInside(root, LEDGER_LOCK), async () => {
    const entries = await readLedger(root);
    if (replaces !== null && !entries.some((entry) => entry.id === replaces)) refuse(`置き換える判断が台帳にありません: ${replaces}`);
    let id;
    do id = newId('D', now); while (entries.some((entry) => entry.id === id));
    const value = { id, kind: options.kind, at: now.toISOString(), summary, quote, entryId: oneLine(verified.entryId) || null,
      entryAt: verified.entryAt ? oneLine(verified.entryAt) : null, conversation, provider: verified.provider ?? null, session, replaces, candidates };
    const month = now.toISOString().slice(0, 7);
    const path = pathInside(root, `${LEDGER_DIRECTORY}/${month}.md`);
    const prior = await exists(path) ? (await readFile(path, 'utf8')).replace(/\n*$/u, '\n\n') : ledgerHeading(month);
    await atomicWrite(path, prior + renderBlock(value));
    return { ...value, file: `${LEDGER_DIRECTORY}/${month}.md` };
  }, { waitMs: 5000, label: '判断の台帳' });
  // 書き込みの記録は、書いた会話（今の会話）に付ける。今の会話が分からなければ、照らした会話か、どの会話にも効く形。
  const writer = candidateItems.length ? (await newestConversation(root)).id : conversation;
  await touchActivity(root, now, writer ?? conversation);
  await resolveCandidates(root, candidates, record.id, now);
  return record;
}

const QUOTE_ACCEPTED = new Set(ACCEPTED_QUOTE_KINDS);
// 候補の発言（候補が持つ会話の記録の場所と発言の識別子）で引用を照らす。複数の候補なら、渡した候補ごとに照らし、
// 1 つでも照らせない候補があれば全体を断る（1 つの発言の引用で、別の発言の候補まで片付けない）。台帳に残す発言は最初の候補の物。
// 成功: { ok:true, provider, entryId, entryAt, conversation }。失敗: { ok:false, reason, next }。
async function verifyCandidateQuote(items, quote, env) {
  const key = autonomousKey(env);
  if (key) return { ok: false, reason: `駆動役・自律ループの中では、会話の人の言葉として記録できません（環境変数 ${key}）。`, next: '人の判断の問いは人の関門で止め、人が会話で答えてから、その会話で記録してください。' };
  const problems = [];
  const failed = [];
  let quoteProblem = false;
  let tooLong = false;
  let shorter = false;
  let matched = null;
  const cache = new Map();
  for (const item of items) {
    let read = cache.get(item.transcriptPath);
    if (!read) {
      read = typeof item.transcriptPath === 'string' && item.transcriptPath
        ? await readTurnEntries(item.transcriptPath, CANDIDATE_READ)
        : { ok: false, code: 'no-transcript' };
      cache.set(item.transcriptPath, read);
    }
    if (!read.ok) {
      failed.push(item.id);
      problems.push(read.code === 'timeout' || read.code === 'too-large'
        ? `候補 ${item.id} の元の会話の記録が大きすぎて照らせません`
        : `候補 ${item.id} の元の会話の記録がありません（消えた・別の PC・読めない）`);
      continue;
    }
    const entry = read.entries.find((value) => value.kind === 'human' && value.id === item.entryId);
    if (!entry) { failed.push(item.id); problems.push(`候補 ${item.id} の発言が元の会話の記録に見つかりません`); continue; }
    const kind = humanQuoteKind(quote, entry.text);
    if (QUOTE_ACCEPTED.has(kind)) {
      matched ??= { ok: true, provider: item.provider ?? entry.provider ?? null, entryId: entry.id, entryAt: entry.at ?? item.entryAt ?? null,
        conversation: typeof item.conversation === 'string' && SAFE_ID.test(item.conversation) ? item.conversation : conversationIdFromPath(item.transcriptPath) };
      continue;
    }
    failed.push(item.id);
    quoteProblem = true;
    if (kind === 'partial') {
      const state = longSentenceState(quote, entry.text);
      if (state.tooLong) { tooLong = true; shorter ||= state.shorter; }
    }
    problems.push(kind === 'partial'
      ? `原文が候補 ${item.id} の人の発言の一部だけです（言い換え・要約・文の一部・文の途中から始まる引用・文の途中で終わる引用・間の文を飛ばした引用・行をまたぐ引用は通りません）`
      : `原文が候補 ${item.id} の人の発言に見つかりません（AI の文・道具の結果・差し込みの文・要約は人の発言に数えません）`);
  }
  if (!failed.length && matched) return matched;
  const ids = failed.join(',');
  const several = items.length > 1;
  return {
    ok: false,
    reason: `${several ? `渡した候補 ${items.length} 件のうち ${failed.length} 件を照らせません（照らせなかった候補: ${ids}）。--candidate に渡した候補は、どれも引用がその候補の発言に合う必要があります。` : ''}${problems.join('。')}。`,
    next: several && tooLong
      ? `${longQuoteNext(ids, shorter)}ほかの候補は、照らせなかった候補を --candidate から外して記録してください。`
      : several
      ? `照らせなかった候補（${ids}）は --candidate から外し、その候補は別の引用で decision add --candidate <番号> するか、decision skip --candidate ${ids} --reason "…" で片付けてください。`
      : !quoteProblem
        ? `人の言葉を照らせないので台帳には残せません。要らなければ decision skip --candidate ${ids} --reason "…" で片付けてください（人が今の会話で言い直した時は、--candidate を付けずに decision add で残してから skip で片付ける）。`
        : tooLong ? longQuoteNext(ids, shorter)
        : 'decision pending でその発言を見て、発言の全文か、その中の 1 行（箇条の 1 項目）全体か、文 1 つ全体か、同じ行の中の続いた文のまとまり（最初の文の頭から、最後の文の終わりまで）をそのまま引いてください。',
  };
}

// 文の一部だけの引用が断られた時に、引こうとした文（か行）そのものが引用の字数の上限を越えているか。
// 越えている時は、その文をどう引いても残せない（全体は長すぎ、一部は照合が通らない）ので、別の文か skip へ案内する。
// 戻り値: { tooLong: 引用を含む文がどれも上限を越える, shorter: 発言の中に上限の内の文がほかにある }。
function longSentenceState(quote, text) {
  const wanted = normalizeText(quote).replace(/[。！？!?]+$/u, '');
  const all = unquotedSentences(text, []).uncovered;
  const holding = wanted ? all.filter((sentence) => sentence.includes(wanted)) : [];
  return { tooLong: holding.length > 0 && holding.every((sentence) => chars(sentence) > QUOTE_LIMIT), shorter: all.some((sentence) => chars(sentence) <= QUOTE_LIMIT) };
}
const longQuoteNext = (ids, shorter) => `この発言は長すぎて引用できません（引こうとした文が ${QUOTE_LIMIT} 字を超えていて、全体は引用の上限を越え、文の一部だけの引用は通りません）。`
  + `${shorter ? `発言の中の別の文（${QUOTE_LIMIT} 字以内の 1 行か文 1 つ全体）を選ぶか、` : `この発言には ${QUOTE_LIMIT} 字以内で引ける文がありません。`}decision skip --candidate ${ids} --reason "…" で片付けてください。`;

// options: { reason, candidate? }。人の言葉は残さない（理由・時刻・会話の ID・片付けた候補だけ）。
export async function skipDecision(root, options = {}, context = {}) {
  const now = context.now instanceof Date ? context.now : new Date();
  const reason = oneLine(typeof options.reason === 'string' ? options.reason : '');
  if (!reason) refuse('--reason（台帳に残さない理由）が要ります。');
  if (chars(reason) > REASON_LIMIT) refuse(`--reason は ${REASON_LIMIT} 字以内です。`);
  assertClean('理由', reason);
  const candidates = list(options.candidate);
  if (candidates.length) checkCandidates(await readCandidates(root), candidates);
  const { id: conversation } = await newestConversation(root);
  const record = { schemaVersion: 1, at: now.toISOString(), reason, conversation, candidates };
  await withWaitingLock(pathInside(root, SKIPS_FILE), async () => {
    const path = pathInside(root, SKIPS_FILE);
    const prior = await exists(path) ? await readFile(path, 'utf8') : '';
    await atomicWrite(path, prior + JSON.stringify(record) + '\n');
  }, { waitMs: 5000, label: '判断の skip' });
  await touchActivity(root, now, conversation);
  await resolveCandidates(root, candidates, 'skip', now);
  return record;
}

const kindsLabel = (kinds) => (Array.isArray(kinds) ? kinds : []).map((kind) => KIND_LABELS[kind] ?? kind).join('・') || '不明';

export async function renderPending(root, { maxShow = 20 } = {}) {
  const pending = await pendingCandidates(root);
  if (!pending.length) return '未整理の判断の候補はありません。';
  const lines = [`未整理の判断の候補: ${pending.length} 件。残す物は decision add --kind <種類> --summary "…" --quote "人の言葉" --candidate <番号>、要らない物は decision skip --candidate <番号> --reason "…" で片付けてください（番号はカンマでまとめて渡せる）。`, ''];
  const cache = new Map();
  for (const item of pending.slice(0, maxShow)) {
    lines.push(`## ${item.id}［${kindsLabel(item.kinds)}］発言 ${item.entryId}（${item.entryAt ?? '時刻なし'}）会話 ${item.conversation ?? '不明'}（${item.provider ?? '不明'}）`);
    let entries = cache.get(item.transcriptPath);
    if (entries === undefined) {
      const read = await readTurnEntries(item.transcriptPath, { tailBytes: 64 * 1024 * 1024, timeoutMs: 10_000 });
      entries = read.ok ? read.entries : null;
      cache.set(item.transcriptPath, entries);
    }
    const found = entries?.find((entry) => entry.kind === 'human' && entry.id === item.entryId);
    if (!entries) lines.push('- 元の会話の記録が無い（消えた・別の PC・読めない）。片付けるなら decision skip --candidate で理由を残す。');
    else if (!found) lines.push('- 元の会話の記録にこの発言が見つからない。');
    else {
      if (found.prevAssistantTail) lines.push(`- 直前の AI の文の末尾: ${cut(oneLine(found.prevAssistantTail), 200)}`);
      lines.push(`- 人の発言: ${cut(oneLine(found.text), 600)}`);
    }
    lines.push('');
  }
  if (pending.length > maxShow) lines.push(`（ほか ${pending.length - maxShow} 件）`);
  return lines.join('\n').trimEnd();
}

export async function renderLedger(root, { all = false } = {}) {
  const entries = await readLedger(root);
  const replacedBy = new Map(entries.filter((entry) => entry.replaces).map((entry) => [entry.replaces, entry.id]));
  const shown = (all ? [...entries].reverse() : activeDecisions(entries));
  if (!shown.length) return all ? '判断の台帳は空です。' : '有効な判断はありません（置き換え済みも見る: decision list --all）。';
  const lines = [`判断の台帳: ${all ? `全 ${entries.length} 件` : `有効な判断 ${shown.length} 件（置き換え済みを除く。全件: decision list --all）`}`, ''];
  for (const entry of shown) {
    const replaced = replacedBy.get(entry.id);
    lines.push(`- ${entry.id}［${KIND_LABELS[entry.kind] ?? entry.kind}］${entry.at} ${entry.summary}（人の言葉「${entry.quote}」）${entry.replaces ? ` ${entry.replaces} を置き換え` : ''}${replaced ? ` 【置き換え済み: ${replaced}】` : ''}`);
  }
  return lines.join('\n');
}

const ALLOWED = {
  add: ['kind', 'summary', 'quote', 'replaces', 'session', 'candidate'],
  skip: ['reason', 'candidate'],
  pending: [],
  list: ['all'],
};

// harness.mjs から呼ぶ。戻り値 { text, exitCode }。
export async function decisionCommand(root, subcommand, options = {}, context = {}) {
  if (!Object.hasOwn(ALLOWED, subcommand ?? '')) refuse('decision add|skip|pending|list のどれかを指定してください。');
  const extra = Object.keys(options).filter((key) => key !== '_' && !ALLOWED[subcommand].includes(key));
  if (extra.length || options._?.length) refuse(`decision ${subcommand} で指定できるのは ${ALLOWED[subcommand].map((key) => `--${key}`).join(' ') || '（引数なし）'} だけです。`);
  for (const key of ['kind', 'summary', 'quote', 'replaces', 'session', 'reason']) {
    if (Array.isArray(options[key])) refuse(`--${key} は 1 回だけ指定してください。`);
    if (options[key] === true) refuse(`--${key} に値を指定してください。`);
  }
  if (subcommand === 'add') {
    const record = await addDecision(root, options, context);
    return { text: `判断を台帳に残しました: ${record.id}［${KIND_LABELS[record.kind]}］（${record.file}）${record.candidates.length ? `。片付けた候補: ${record.candidates.join(', ')}` : ''}`, exitCode: 0 };
  }
  if (subcommand === 'skip') {
    const record = await skipDecision(root, options, context);
    return { text: `台帳に残さない理由を記録しました（Git の外: ${SKIPS_FILE}）${record.candidates.length ? `。片付けた候補: ${record.candidates.join(', ')}` : ''}`, exitCode: 0 };
  }
  if (subcommand === 'pending') return { text: await renderPending(root), exitCode: 0 };
  if (options.all !== undefined && options.all !== true) refuse('--all は値を取らない指定です。');
  return { text: await renderLedger(root, { all: options.all === true }), exitCode: 0 };
}

// ---- 開始時の文 ----

// 台帳の有効な判断（やらないこと・訂正を先に、それぞれ新しい順）を最大 count 件、各 maxChars 字の行にする。
export function decisionContextLines(entries, { count = CONTEXT_DECISION_COUNT, maxChars = CONTEXT_DECISION_CHARS } = {}) {
  const active = activeDecisions(entries);
  if (!active.length) return [];
  const first = active.filter((entry) => entry.kind === 'exclusion' || entry.kind === 'correction');
  const rest = active.filter((entry) => !(entry.kind === 'exclusion' || entry.kind === 'correction'));
  const chosen = [...first, ...rest].slice(0, count);
  return [`判断の台帳（有効な判断 ${active.length} 件のうち ${chosen.length} 件。やらないこと・訂正が先。全件: node tools/harness.mjs decision list）:`,
    ...chosen.map((entry) => cut(`- ${entry.id}［${KIND_LABELS[entry.kind]}］${oneLine(entry.summary)}（人の言葉「${oneLine(entry.quote)}」）`, maxChars))];
}

export function pendingContextLine(count) {
  return count > 0
    ? `未整理の判断の候補が ${count} 件あります（前の会話で印のあった人の発言で、台帳にも「要らない」の理由にもしていない物）。最初に node tools/harness.mjs decision pending で見て、残す物は decision add --candidate <番号>、要らない物は decision skip --candidate <番号> --reason "…" で片付ける。`
    : '';
}
export const COMPACT_LINE = 'compact（要約）の後です。compact の前に決まったこと（判断・人の答え・訂正・やらないこと）が判断の台帳にあるかを確かめ（node tools/harness.mjs decision list）、無ければ decision add で残す。';

const compactMarkFile = (root, id) => pathInside(root, `${COMPACT_DIRECTORY}/${id}.json`);
// compact の hook から呼ぶ。会話の ID ごとに印を書く（ファイル名に使えない ID は書かない）。メタデータだけで本文は残さない。
export async function recordCompactMark(root, input, now = new Date()) {
  const id = inputConversationId(input);
  if (!id) return false;
  await atomicWrite(compactMarkFile(root, id), `${JSON.stringify({ schemaVersion: 1, conversation: id, observedAt: now.toISOString() }, null, 2)}\n`);
  return true;
}
// 開始時の hook から呼ぶ。この会話の ID の印があれば消して true（ほかの会話の印は消さない）。
export async function takeCompactMark(root, input) {
  const id = inputConversationId(input);
  if (!id) return false;
  try { await unlink(compactMarkFile(root, id)); return true; } catch { return false; }
}

// 開始時の文の台帳・候補・compact の部分。{ ledger: 台帳の行の配列, tail: 候補の件数と compact の後の行の配列 }。読めない部分は空の配列。
// 開始時の文は、決まりの文 → 注目の作業記録 → 台帳（ledger）→ 候補・compact（tail）の順に並べ、上限を越えたら台帳の行から省く。
// 先に前の会話の見直し（sweepPreviousConversations）をかけ、そこで残した候補も件数に含める。
// options: { env, deadline（見直しの締め切り。Date.now() の値） }。
export async function decisionContextParts(root, input = {}, options = {}) {
  const ledger = [];
  const tail = [];
  let compacted = false;
  try { compacted = await takeCompactMark(root, input); } catch { compacted = false; }
  try { await sweepPreviousConversations(root, input, options); } catch { /* 見直しの失敗で開始を妨げない */ }
  try { ledger.push(...decisionContextLines(await readLedger(root))); } catch { /* 台帳が読めない時は出さない */ }
  try {
    const pending = (await pendingCandidates(root)).length;
    if (pending) tail.push(`- ${pendingContextLine(pending)}`);
  } catch { /* 候補が読めない時は出さない */ }
  if (compacted || input?.source === 'compact') tail.push(`- ${COMPACT_LINE}`);
  return { ledger, tail };
}
// 上の部分を 1 つの行の配列にした物（台帳 → 候補 → compact の順）。
export async function decisionContext(root, input = {}, options = {}) {
  const { ledger, tail } = await decisionContextParts(root, input, options);
  return [...ledger, ...tail];
}

// ---- Stop ----

function transcriptPathOf(root, input) {
  const raw = typeof input?.transcript_path === 'string' ? input.transcript_path : input?.transcriptPath;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || /[\0\r\n]/u.test(raw)) return null;
  const base = typeof input.cwd === 'string' && input.cwd ? input.cwd : root;
  return isAbsolute(raw) ? raw : resolve(base, raw);
}

async function latestCheckpointAt(root) {
  const { sessionRecords } = await import('./session-state.mjs');
  let latest = null;
  for (const record of await sessionRecords(root)) {
    if (record.status !== 'active') continue;
    const at = Date.parse(record.last_checkpoint ?? '');
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

export function candidateBlockReason(pending) {
  const shown = pending.slice(0, 10).map((item) => `${item.id}［${kindsLabel(item.kinds)}］発言 ${item.entryId}`);
  const why = pending.length >= CANDIDATE_BLOCK_COUNT ? `${CANDIDATE_BLOCK_COUNT} 件以上たまりました` : '区切り（作業記録の checkpoint）なので片付けます';
  return `未整理の判断の候補が ${pending.length} 件あります（${why}）: ${shown.join('、')}${pending.length > shown.length ? ` ほか ${pending.length - shown.length} 件` : ''}。`
    + '会話で決まったこと（判断・人の答え・訂正・やらないこと）を次の会話へ渡すため、node tools/harness.mjs decision pending で見て、'
    + '残す物は decision add --kind <種類> --summary "…" --quote "人の言葉" --candidate <番号>、要らない物は decision skip --candidate <番号> --reason "…" で片付けてから終えてください。';
}

// 会話の記録ごとの「見た所」（最後に見た人の発言の識別子と、その時の記録の大きさ）。Stop と開始時の見直しで同じ物を使う。
const seenFile = (root, transcriptPath) => pathInside(root, `${SEEN_DIRECTORY}/${sha256(transcriptPath)}.json`);
async function readSeen(root, transcriptPath) {
  try {
    const value = JSON.parse(await readFile(seenFile(root, transcriptPath), 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}
// Stop が書く（lastHumanId・transcriptBytes・conversation）。開始時の見直しは、Stop の見た所を変えずに、見直した時の大きさ（sweptBytes）だけを足す
// （まだ動いている別の会話の Stop が、そのターンの人の発言を自分で見られるように）。
async function writeSeen(root, transcriptPath, value) {
  await atomicWrite(seenFile(root, transcriptPath), `${JSON.stringify({ schemaVersion: 1, lastHumanId: null, transcriptBytes: null, conversation: null, ...value }, null, 2)}\n`);
}

async function readSweepState(root) {
  try {
    const value = JSON.parse(await readFile(pathInside(root, SWEEP_STATE_FILE), 'utf8'));
    return value?.schemaVersion === 1 ? value : null;
  } catch { return null; }
}

// 台帳の (会話の ID, 発言の識別子) から判断の番号を引く表。id の無い Copilot の行は、時刻から作った識別子（at-時刻）でも引けるようにする。
function ledgerKeys(entries) {
  const keys = new Map();
  for (const entry of entries) {
    if (!entry.entryId) continue;
    keys.set(`${entry.conversation}\n${entry.entryId}`, entry.id);
    if (entry.entryAt) keys.set(`${entry.conversation}\nat-${entry.entryAt}`, entry.id);
  }
  return keys;
}
const sameConversation = (item, ids, transcriptPath) => ids.includes(item.conversation) || (transcriptPath && item.transcriptPath === transcriptPath);

// humans（1 つの会話の人の発言）のうち、印があり、台帳への書き込みがその会話に無い物を候補にする（候補のロックの中で呼ぶ）。
// 台帳にその発言そのものがある候補は片付ける。開始時の見直しが残した候補（swept）は、その発言の後にその会話で台帳への書き込みがあれば
// 片付ける（Stop が先に走っていれば候補にしなかった物）。swept: true は見直しで残す時だけ渡す。
// 元の会話の Stop（swept: false）が優先: 同じ発言の候補が未整理で残っている時だけ作り直さない（見直しの候補が別の会話で片付けられていても、
// この会話に台帳への書き込みが無ければ候補を作る）。見直しは、同じ発言の候補が一度でもあれば作り直さない。
// 戻り値: 新しく残した候補の数。
function collectCandidates(items, { humans, conversation, ids, transcriptPath, provider, writtenAt, ledger, now, swept = false, recorded = [] }) {
  let created = 0;
  for (const human of humans) {
    const decided = ids.map((id) => ledger.get(`${id}\n${human.id}`)).find(Boolean) ?? null;
    // 別の正式な記録（骨子の台帳・関門の合意の記録）に丸ごと入った発言は、候補にしない（既に候補なら片付ける）。
    const kept = decided ? null : recordedMatch(recorded, human);
    const at = Date.parse(human.at ?? '');
    const written = writtenAt !== null && Number.isFinite(at) && writtenAt > at;
    const existing = items.filter((item) => item.entryId === human.id && sameConversation(item, ids, transcriptPath));
    for (const item of existing) {
      if (item.resolved) continue;
      if (decided) Object.assign(item, { resolved: true, resolvedAt: now.toISOString(), resolvedBy: decided });
      else if (written && item.swept === true) Object.assign(item, { resolved: true, resolvedAt: now.toISOString(), resolvedBy: 'ledger-write' });
      else if (kept && item.markStuck !== true) Object.assign(item, { resolved: true, resolvedAt: now.toISOString(), resolvedBy: `recorded-${kept.by ?? 'record'}` });
    }
    if (decided || written || kept) continue;
    if (swept ? existing.length : existing.some((item) => !item.resolved)) continue;
    const kinds = detectMarkers(human.text, human.prevAssistantTail);
    if (!kinds.length) continue;
    let id;
    do id = newId('C', now); while (items.some((item) => item.id === id));
    // 本文は入れない（番号・種類・発言の識別子・時刻・会話の ID・会話の記録の場所・provider・片付いたか）。
    items.push({ schemaVersion: 1, id, kinds, entryId: human.id, entryAt: human.at ?? null, conversation, transcriptPath,
      provider: human.provider ?? provider, createdAt: now.toISOString(), resolved: false, resolvedAt: null, resolvedBy: null, ...(swept ? { swept: true } : {}) });
    created += 1;
  }
  return created;
}

// 開始時（SessionStart。どの source でも）の hook から呼ぶ。Stop が来ないまま終わった会話（許可待ちの中断・閉じた）と、
// 最後のターンで会話の記録が新しくなかった会話の分を拾う。hook が残した会話の記録の場所のうち、今の会話と違う会話の物について、
// 見た所より後の人の発言（見た所が無ければ最後の人の発言のまとまり）に印の検出をかけ、台帳への書き込みがその会話に無ければ候補にする。
// 持ち時間（options.deadline か SWEEP_TIMEOUT_MS）を越えたら打ち切る。戻り値: 新しく残した候補の数。失敗は呼ぶ側で握りつぶす。
// 見るのは、場所の記録（ファイルの時刻が新しい物から POINTER_READ_LIMIT 件）のうち、場所の記録と会話の記録がどちらも SWEEP_IDLE_MS 更新されておらず、
// 場所の記録の時刻が SWEEP_MAX_AGE_MS より新しい会話だけ。初めて動く時（見直しの状態が無い時）は候補を作らず、今の大きさを見た所として記録するだけ。
// 見た所から大きさの変わっていない会話は stat だけで飛ばし（中身を読まない）、中身を読む会話の数を SWEEP_CONVERSATION_LIMIT までにする。
export async function sweepPreviousConversations(root, input = {}, options = {}) {
  const env = options.env ?? process.env;
  if (autonomousKey(env)) return 0;
  if (!await exists(pathInside(root, 'product.config.json'))) return 0;
  const deadline = Number.isFinite(options.deadline) ? options.deadline : Date.now() + SWEEP_TIMEOUT_MS;
  const currentIds = [inputConversationId(input), conversationIdFromPath(transcriptPathOf(root, input) ?? '')].filter(Boolean);
  const currentFile = (input?.session_id ?? input?.sessionId) ? conversationPointerFile(root, input) : null;
  const state = await readSweepState(root);
  if (deadline - Date.now() < 100) return 0;
  const others = (await pointers(root, { deadline }))
    .filter((pointer) => pointer.file !== currentFile && !currentIds.includes(conversationIdFromPath(pointer.transcriptPath)));
  if (!state) {
    // 初めての見直し（更新の直後・新しい案件）: 前の版が残した場所の記録の会話を候補にせず、今の大きさを見た所として記録するだけ。
    await atomicWrite(pathInside(root, SWEEP_STATE_FILE), `${JSON.stringify({ schemaVersion: 1, initializedAt: new Date().toISOString() }, null, 2)}\n`);
    for (const pointer of others) {
      if (deadline - Date.now() < 100) break;
      if (await readSeen(root, pointer.transcriptPath)) continue;
      let size;
      try { size = (await stat(pointer.transcriptPath)).size; } catch { continue; }
      await writeSeen(root, pointer.transcriptPath, { sweptBytes: size });
    }
    return 0;
  }
  const initializedAt = Date.parse(state.initializedAt);
  const now = Date.now();
  const pointerAt = (pointer) => Math.max(pointer.mtimeMs, Date.parse(pointer.recordedAt) || 0);
  const chosen = others
    .filter((pointer) => now - pointerAt(pointer) >= SWEEP_IDLE_MS && now - pointerAt(pointer) <= SWEEP_MAX_AGE_MS)
    .sort((a, b) => pointerAt(b) - pointerAt(a));
  let ledger = null;
  let created = 0;
  let readCount = 0;
  for (const pointer of chosen) {
    if (deadline - Date.now() < 100) break;
    const { transcriptPath } = pointer;
    let info;
    try { info = await stat(transcriptPath); } catch { continue; }
    // 会話の記録がまだ更新されている会話（動いている別の会話）は見ない。その会話の Stop に任せる。
    if (Date.now() - info.mtimeMs < SWEEP_IDLE_MS) continue;
    const { size } = info;
    const seen = await readSeen(root, transcriptPath);
    // 見直しを始める前から残っていて、Stop も見直しも見ていない会話は、候補にせず今の大きさを見た所にする。
    if (!seen && Number.isFinite(initializedAt) && pointerAt(pointer) <= initializedAt) {
      await writeSeen(root, transcriptPath, { sweptBytes: size });
      continue;
    }
    // Stop か前の見直しの後に記録が変わっていなければ読まない（開始を遅らせない）。
    if (seen && (seen.transcriptBytes === size || seen.sweptBytes === size)) continue;
    if (readCount >= SWEEP_CONVERSATION_LIMIT) break;
    const timeoutMs = Math.min(1000, deadline - Date.now());
    if (timeoutMs < 100) break;
    readCount += 1;
    const read = await readTurnEntries(transcriptPath, { timeoutMs });
    if (!read.ok) continue;
    const conversation = conversationIdFromPath(transcriptPath);
    // Stop が使った会話の ID（入力の会話の ID）があればそれを候補に書き、記録のパスからの ID でも引く。
    const stopConversation = typeof seen?.conversation === 'string' && SAFE_ID.test(seen.conversation) ? seen.conversation : null;
    const ids = [...new Set([stopConversation, conversation].filter(Boolean))];
    const turn = turnHumans(read.entries, typeof seen?.lastHumanId === 'string' ? seen.lastHumanId : null);
    if (turn.length) {
      ledger ??= ledgerKeys(await readLedger(root));
      const writtenAt = await lastWriteAt(root, ids);
      const recorded = await readRecorded(root, sha256(transcriptPath));
      const at = new Date();
      await withFileLock(candidateLock(root), async () => {
        const items = await readCandidates(root);
        const before = JSON.stringify(items);
        created += collectCandidates(items, { humans: turn, conversation: ids[0], ids, transcriptPath,
          provider: pointer.provider ?? null, writtenAt, ledger, now: at, swept: true, recorded });
        if (JSON.stringify(items) !== before) await writeCandidates(root, items);
      });
    }
    await writeSeen(root, transcriptPath, { ...(seen ?? {}), schemaVersion: 1, sweptBytes: size });
  }
  return created;
}

// ---- 別の正式な記録に入った人の発言の印 ----

const SHA256 = /^[a-f0-9]{64}$/;
const recordedFile = (root, transcriptSha256) => pathInside(root, `${RECORDED_DIRECTORY}/${transcriptSha256}.json`);
const validRecorded = (entry) => entry && typeof entry === 'object' && typeof entry.entryId === 'string' && entry.entryId
  && typeof entry.textSha256 === 'string' && SHA256.test(entry.textSha256);
// 会話の記録 1 つの印の一覧。無い・読めない・形の違う物は無い物として扱う（候補が残る側）。
async function readRecorded(root, transcriptSha256) {
  if (typeof transcriptSha256 !== 'string' || !SHA256.test(transcriptSha256)) return [];
  try {
    const value = JSON.parse(await readFile(recordedFile(root, transcriptSha256), 'utf8'));
    return value?.schemaVersion === 1 && Array.isArray(value.entries) ? value.entries.filter(validRecorded) : [];
  } catch { return []; }
}
// 道具が作った識別子（id の無い行の、行の番号・時刻・読んだ中の位置）。読み方で変わるので、時刻で照らす。
const SYNTHETIC_ID = /^(?:line-\d+|tail-\d+|at-.+)$/u;
// 人の発言 human（{ id, at, text }）に当たる印（無ければ null）。発言の識別子と本文の sha256 の両方が合う物だけ
// （同じ会話の別の発言・同じ字の別の発言・本文の変わった発言には当てない）。
function recordedMatch(entries, human) {
  if (!entries.length) return null;
  const textSha256 = sha256(String(human.text ?? ''));
  return entries.find((entry) => entry.textSha256 === textSha256 && (entry.entryId === human.id
    || (typeof entry.entryAt === 'string' && entry.entryAt && entry.entryAt === human.at && (SYNTHETIC_ID.test(entry.entryId) || SYNTHETIC_ID.test(String(human.id)))))) ?? null;
}

// 人の答えを別の正式な記録へ書いた道具（intake brief set・approval create --from-reply）が、記録できた後に呼ぶ。
// answers: [{ transcriptSha256, entryId, entryAt, text（発言の本文。印には sha256 だけを残す）, leftover（記録に入らなかった文の配列）,
//   by（記録の種類。例 'brief'・'approval'） }]
// 記録に入らなかった文が 1 つでもある発言（頁の答えでは、人が足した字が空白のほかに 1 字でもある発言）には印を付けない（今までどおり候補になる）。
// 残った文が決定かどうかは、ここでは見分けない（礼や問いだけが残った時も候補になる。落とさない側に倒す）。
// 戻り値: 渡した発言の全部に印を付けられた時だけ、道具の出力に足す 1 文。ほかは null。印を書けない時は候補が残るだけで、記録は止めない。
export async function markRecordedAnswers(root, answers, now = new Date()) {
  const wanted = (Array.isArray(answers) ? answers : []).filter((answer) => answer && typeof answer.text === 'string'
    && typeof answer.entryId === 'string' && answer.entryId && typeof answer.transcriptSha256 === 'string' && SHA256.test(answer.transcriptSha256));
  if (!wanted.length || wanted.length !== (answers?.length ?? 0)) return null;
  let all = true;
  for (const answer of wanted) {
    const leftover = (Array.isArray(answer.leftover) ? answer.leftover : []).map((line) => String(line)).filter((line) => line.trim());
    if (leftover.length) { all = false; continue; }
    try {
      const file = recordedFile(root, answer.transcriptSha256);
      await withWaitingLock(file, async () => {
        const kept = (await readRecorded(root, answer.transcriptSha256)).filter((entry) => entry.entryId !== answer.entryId);
        const entry = { entryId: answer.entryId, entryAt: typeof answer.entryAt === 'string' ? answer.entryAt : null, textSha256: sha256(answer.text),
          by: typeof answer.by === 'string' && SAFE_ID.test(answer.by) ? answer.by : 'record', recordedAt: now.toISOString() };
        await atomicWrite(file, `${JSON.stringify({ schemaVersion: 1, entries: [...kept, entry].slice(-RECORDED_ENTRY_LIMIT) }, null, 2)}\n`);
      }, { waitMs: 2000, label: '記録済みの印' });
    } catch { all = false; }
  }
  return all ? RECORDED_NOTE : null;
}

// 発言の識別子（と時刻）が、会話の記録の人の発言 human と同じ発言を指すか（本文は見ない）。
const sameUtterance = (entryId, entryAt, human) => entryId === human.id
  || (typeof entryAt === 'string' && Boolean(entryAt) && entryAt === human.at && (SYNTHETIC_ID.test(String(entryId)) || SYNTHETIC_ID.test(String(human.id))));

// 人の言葉を持つ正式な記録（骨子の台帳の行・合意でない頁の答えの記録）が消えた・置き換わった時に、記録を書いた道具が呼ぶ。
// answers: [{ transcriptSha256, entryId, entryAt, kept（その発言を指す、残った行の引用）, dropped（消えた行の引用）, gone（記録が丸ごと消えた時 true） }]
// 消えた引用の文が、残った引用でまだ覆われていれば何もしない。覆われていなければ（会話の記録を読めない時も）、人の言葉が記録から消えたとして、
// 印を外し、その発言をその場で未整理の候補に戻す（後のターンで消した時も、次の点検と次の会話の開始時の文に必ず出る）。
// 判断の台帳にその発言が既にあれば候補は作らない。同じ発言の未整理の候補があれば、その番号を返す。
// 戻り値: answers と同じ順の [{ lost, candidate（候補の番号。作らなかった時は null）, decision（台帳に既にある判断の番号。無ければ null）,
//   failed（候補に戻せなかった時だけ true） }]。
export async function reopenRecordedAnswers(root, answers, now = new Date()) {
  const results = [];
  let found = null, ledger = null;
  for (const answer of Array.isArray(answers) ? answers : []) {
    if (!answer || typeof answer.entryId !== 'string' || !answer.entryId || typeof answer.transcriptSha256 !== 'string' || !SHA256.test(answer.transcriptSha256)) {
      results.push({ lost: false, candidate: null, decision: null });
      continue;
    }
    found ??= await pointers(root, { limit: 1000 });
    const pointer = found.find((item) => sha256(item.transcriptPath) === answer.transcriptSha256) ?? null;
    const read = pointer ? await readTurnEntries(pointer.transcriptPath, CANDIDATE_READ) : null;
    const human = read?.ok ? read.entries.find((entry) => entry.kind === 'human' && sameUtterance(answer.entryId, answer.entryAt ?? null, entry)) ?? null : null;
    const quotes = (value) => (Array.isArray(value) ? value : []).filter((quote) => typeof quote === 'string');
    const lost = answer.gone === true || !human
      || unquotedSentences(human.text, quotes(answer.kept)).uncovered.length > unquotedSentences(human.text, [...quotes(answer.kept), ...quotes(answer.dropped)]).uncovered.length;
    if (!lost) { results.push({ lost: false, candidate: null, decision: null }); continue; }
    // 印を外す。外せなかった時は、戻した候補に markStuck を付け、残った印で点検がその候補を片付けないようにする（人の言葉を落とさない）。
    let unmarked = true;
    try {
      const file = recordedFile(root, answer.transcriptSha256);
      await withWaitingLock(file, async () => {
        const entries = await readRecorded(root, answer.transcriptSha256);
        const kept = entries.filter((entry) => !sameUtterance(entry.entryId, entry.entryAt, { id: human?.id ?? answer.entryId, at: human?.at ?? answer.entryAt ?? null }) && entry.entryId !== answer.entryId);
        if (kept.length !== entries.length) await atomicWrite(file, `${JSON.stringify({ schemaVersion: 1, entries: kept }, null, 2)}\n`);
      }, { waitMs: 2000, label: '記録済みの印' });
    } catch { unmarked = false; }
    const transcriptPath = pointer?.transcriptPath ?? null;
    const seen = transcriptPath ? await readSeen(root, transcriptPath) : null;
    const ids = [...new Set([typeof seen?.conversation === 'string' && SAFE_ID.test(seen.conversation) ? seen.conversation : null, transcriptPath ? conversationIdFromPath(transcriptPath) : null].filter(Boolean))];
    const entryId = human?.id ?? answer.entryId;
    ledger ??= ledgerKeys(await readLedger(root));
    const decision = ids.map((id) => ledger.get(`${id}\n${entryId}`)).find(Boolean) ?? null;
    if (decision) { results.push({ lost: true, candidate: null, decision }); continue; }
    const kinds = human ? detectMarkers(human.text, human.prevAssistantTail) : [];
    let candidate = null, failed = false;
    // 候補の置き場を使えない時（別の処理が錠を持ったまま・書けない）は、例外にせず failed で返す（呼ぶ側は台帳を書いた後なので、出力で知らせる）。
    try { await withWaitingLock(candidateLock(root), async () => {
      const items = await readCandidates(root);
      const open = items.find((item) => !item.resolved && item.entryId === entryId && (item.transcriptPath === transcriptPath || ids.includes(item.conversation)));
      if (open) { candidate = open.id; if (!unmarked && open.markStuck !== true) { open.markStuck = true; await writeCandidates(root, items); } return; }
      let id;
      do id = newId('C', now); while (items.some((item) => item.id === id));
      // 本文は入れない。reopened は、正式な記録から消えて戻した候補の印。
      items.push({ schemaVersion: 1, id, kinds: kinds.length ? kinds : ['answer'], entryId, entryAt: human?.at ?? answer.entryAt ?? null, conversation: ids[0] ?? null, transcriptPath,
        provider: human?.provider ?? pointer?.provider ?? null, createdAt: now.toISOString(), resolved: false, resolvedAt: null, resolvedBy: null, reopened: true, ...(unmarked ? {} : { markStuck: true }) });
      await writeCandidates(root, items);
      candidate = id;
    }, { waitMs: 5000, label: '判断の候補' }); } catch { failed = true; }
    results.push({ lost: true, candidate, decision: null, ...(failed ? { failed: true } : {}) });
  }
  return results;
}

// 会話ごとの「最後に止めた時の最新の人の発言」の記録。
const blockedFile = (root, conversation) => pathInside(root, `${BLOCKED_DIRECTORY}/${sha256(String(conversation))}.json`);

// Stop の hook から呼ぶ。このターンの印のある人の発言を候補にし（止めない）、まとめて止める時だけ理由を返す。
// 2 回目の Stop の欄（stop_hook_active）が無い provider でも、新しい人の発言が来るまでは同じ会話で再び止めない。
// options: { env, deadline（Date.now() の締め切り）, tailBytes, stats（渡すと { created, pending, blocked, writes } を書き込む。
//   writes はこの会話の台帳への書き込み（add・skip）の数） }。失敗は呼ぶ側で握りつぶす。
export async function decisionStopReason(root, input = {}, options = {}) {
  const env = options.env ?? process.env;
  const stats = options.stats && typeof options.stats === 'object' ? options.stats : {};
  Object.assign(stats, { created: 0, pending: null, blocked: false, writes: null });
  if (Boolean(input?.stop_hook_active || input?.stopHookActive)) return null;
  if (autonomousKey(env)) return null;
  if (!await exists(pathInside(root, 'product.config.json'))) return null;
  let transcriptPath = transcriptPathOf(root, input);
  if (!transcriptPath) transcriptPath = (await readPointerFile(conversationPointerFile(root, input)))?.transcriptPath ?? null;
  if (!transcriptPath) return null;
  const deadline = Number.isFinite(options.deadline) ? options.deadline : Date.now() + 5000;
  const timeoutMs = Math.min(3000, deadline - Date.now());
  if (timeoutMs < 200) return null;
  let size = null;
  try { size = (await stat(transcriptPath)).size; } catch { size = null; }
  const read = await readTurnEntries(transcriptPath, { timeoutMs, ...(options.tailBytes ? { tailBytes: options.tailBytes } : {}) });
  if (!read.ok) return null;
  const lastAssistant = input?.last_assistant_message ?? input?.lastAssistantMessage;
  if (!freshTranscript(read.entries, lastAssistant)) return null;
  const humans = read.entries.filter((entry) => entry.kind === 'human');
  if (!humans.length) return null;
  const conversation = inputConversationId(input) ?? conversationIdFromPath(transcriptPath);
  const ids = [...new Set([conversation, conversationIdFromPath(transcriptPath)])];
  const seen = await readSeen(root, transcriptPath);
  const turn = turnHumans(read.entries, seen?.lastHumanId ?? null);
  const provider = typeof input?.transcript_path === 'string' ? 'claude' : (humans.at(-1).provider ?? null);
  const writtenAt = await lastWriteAt(root, ids);
  stats.writes = await writeCount(root, ids);
  const now = new Date();
  const ledger = ledgerKeys(await readLedger(root));
  const recorded = await readRecorded(root, sha256(transcriptPath));
  await withFileLock(candidateLock(root), async () => {
    const items = await readCandidates(root);
    const before = JSON.stringify(items);
    // 前のターンで候補になり、後から記録に入った発言も片付けるため、印のある発言はこのターンの外でも見る。
    const marked = recorded.length ? humans.filter((human) => !turn.includes(human) && recordedMatch(recorded, human)) : [];
    stats.created = collectCandidates(items, { humans: [...marked, ...turn], conversation, ids, transcriptPath, provider, writtenAt, ledger, now, recorded });
    if (JSON.stringify(items) !== before) await writeCandidates(root, items);
  });
  const lastHuman = humans.at(-1);
  await writeSeen(root, transcriptPath, { lastHumanId: lastHuman.id, transcriptBytes: size, conversation });
  const pending = await pendingCandidates(root);
  stats.pending = pending.length;
  if (!pending.length) return null;
  let reason = null;
  if (pending.length >= CANDIDATE_BLOCK_COUNT) reason = candidateBlockReason(pending);
  else {
    // 区切り: 開いている作業記録の last_checkpoint が、このターンの最後の人の発言より後。
    const lastHumanAt = Date.parse(lastHuman.at ?? '');
    const checkpointAt = await latestCheckpointAt(root);
    if (Number.isFinite(lastHumanAt) && checkpointAt !== null && checkpointAt > lastHumanAt) reason = candidateBlockReason(pending);
  }
  if (!reason) return null;
  // 前に止めた時から新しい人の発言が来ていなければ、同じ候補で再び止めない（止め続けない）。
  const file = blockedFile(root, conversation);
  let previous = null;
  try { previous = JSON.parse(await readFile(file, 'utf8'))?.lastHumanId ?? null; } catch { previous = null; }
  if (previous === lastHuman.id) return null;
  await atomicWrite(file, `${JSON.stringify({ schemaVersion: 1, lastHumanId: lastHuman.id, blockedAt: now.toISOString() }, null, 2)}\n`);
  stats.blocked = true;
  return reason;
}
