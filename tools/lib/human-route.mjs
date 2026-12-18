// 人の答えの経路の照合。人が会話で言った言葉（経路 chat）を、今の会話の記録（transcript）の人の発言と字面で照らす。
// 本人確認ではない（同じ利用者で動く AI は記録のファイルも作れる）。善意の AI が人に問わずに埋めた答えを、人の答えとして通さないための照合。
// hook は会話の記録の場所と時刻だけを .harness/runtime/conversation/ に残し、発言の本文は残さない。照合の時に記録を読む。
// 人の発言の見分け方は「通す形を並べ、知らない形は人の発言としない」（断る側に倒す）。
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import process from 'node:process';
import { pathInside, sha256 } from './shared.mjs';

export const HUMAN_ROUTES = Object.freeze(['chat', 'board', 'screen', 'agent']);

// 駆動役・自律ループの子であることを示す環境変数。provider-launch.mjs の childEnvironment が子に必ず渡す 3 つ
// （HARNESS_LOOP_ID・HARNESS_DRIVE_ID・HARNESS_DRIVE_TASK）と、drive が reviewer を起こす時に足す HARNESS_DRIVE_REVIEW。
// HARNESS_SESSION_ID は人も会話で使うので数えない。
export const AUTONOMOUS_ENV_KEYS = Object.freeze(['HARNESS_LOOP_ID', 'HARNESS_DRIVE_ID', 'HARNESS_DRIVE_TASK', 'HARNESS_DRIVE_REVIEW']);

export const CONVERSATION_DIRECTORY = '.harness/runtime/conversation';
export const POINTER_MAX_AGE_MS = 10 * 60 * 1000;
export const TRANSCRIPT_MAX_BYTES = 256 * 1024 * 1024;
export const TRANSCRIPT_TIMEOUT_MS = 15 * 1000;
// 場所の記録の時刻が今より先にずれていてよい幅（時計のずれ）。越えた物は読まない。
const CLOCK_SKEW_MS = 60 * 1000;
const POINTER_FILE_LIMIT = 1000;
const POINTER_FILE_BYTES = 64 * 1024;
const PATH_MAX_CHARS = 4096;

// 場所の記録のファイル名。会話の識別子の sha256（識別子が無い・不正なら "default" の sha256）。
export function conversationPointerFile(root, input) {
  const id = input?.session_id ?? input?.sessionId;
  const session = typeof id === 'string' && id.trim() && id.length <= 512 ? id : 'default';
  return pathInside(root, `${CONVERSATION_DIRECTORY}/${sha256(session)}.json`);
}

// Copilot の会話の記録の場所（入力に場所が無い時）。会話の識別子は、パスに入れてよい形（英数字とハイフンだけ・128 字以内）の時だけ使う。
const COPILOT_SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;
const validPath = (value) => typeof value === 'string' && Boolean(value.trim()) && value.length <= PATH_MAX_CHARS && !/[\0\r\n]/.test(value);

// Copilot の入力に会話の記録の場所が無い時（依頼の時・道具の前。場所を持つのは停止の入力だけ）の場所。決まらなければ null。
// (a) 同じ会話の場所の記録が既にあれば、その場所をそのまま使う（呼ぶ側が時刻だけ新しくして書き直す）。
// (b) 無ければ、識別子が安全な形の時に限り、Copilot の置き場（COPILOT_HOME か <home>/.copilot）の session-state/<識別子>/events.jsonl が
//     実在するファイルならそれを使う（stat だけ。本文は読まない）。
async function copilotTranscriptPath(root, input, io) {
  const id = input.sessionId;
  if (typeof id !== 'string' || !id.trim()) return null;
  try {
    const file = conversationPointerFile(root, input);
    if ((await stat(file)).size <= POINTER_FILE_BYTES) {
      const recorded = JSON.parse(await readFile(file, 'utf8'));
      if (recorded?.schemaVersion === 1 && recorded.provider === 'copilot' && validPath(recorded.transcriptPath) && isAbsolute(recorded.transcriptPath)) return recorded.transcriptPath;
    }
  } catch { /* 場所の記録が無い・読めない時は (b) へ */ }
  if (!COPILOT_SESSION_ID.test(id)) return null;
  const env = io.env ?? process.env;
  const home = typeof env.COPILOT_HOME === 'string' && env.COPILOT_HOME.trim() ? env.COPILOT_HOME : join(io.home ?? homedir(), '.copilot');
  if (!isAbsolute(home)) return null;
  const candidate = join(home, 'session-state', id, 'events.jsonl');
  if (!validPath(candidate)) return null;
  try { return (await stat(candidate)).isFile() ? candidate : null; } catch { return null; }
}

// hook（依頼の時・道具の前・停止）から呼ぶ。会話の記録のパスと時刻だけを書く。本文は読まない・残さない。例外は外へ投げない。
// 書き込みは 1 回だけ試す（Windows の使用中の再試行で道具の前の判定の時間を使わない）。一時ファイルに書いてから rename し、
// 失敗したら一時ファイルを消して捨てる（壊れた場所の記録を残さない）。
// io.provider は hook の provider（呼ぶ側が渡す）。入力に場所が無く（transcript_path も transcriptPath も無い）、provider が copilot の時だけ、
// 上の copilotTranscriptPath で場所を決める（決まらなければ今までどおり何も書かない）。入力に場所がある時の動きは provider に依らない。
// io の rename・env・home は試験用（差し替える）。
export async function recordConversationPointer(root, input, io = {}) {
  let temporary = null;
  try {
    if (!input || typeof input !== 'object') return;
    const claude = typeof input.transcript_path === 'string';
    let transcriptPath;
    if (input.transcript_path === undefined && input.transcriptPath === undefined) {
      if (io.provider !== 'copilot') return;
      transcriptPath = await copilotTranscriptPath(root, input, io);
      if (!transcriptPath) return;
    } else {
      const raw = claude ? input.transcript_path : input.transcriptPath;
      if (!validPath(raw)) return;
      const base = typeof input.cwd === 'string' && input.cwd ? input.cwd : root;
      transcriptPath = isAbsolute(raw) ? raw : resolve(base, raw);
    }
    const file = conversationPointerFile(root, input);
    const content = `${JSON.stringify({ schemaVersion: 1, provider: claude ? 'claude' : 'copilot', transcriptPath, recordedAt: new Date().toISOString() }, null, 2)}\n`;
    await mkdir(dirname(file), { recursive: true });
    const path = `${file}.tmp-${process.pid}-${randomUUID()}`;
    const handle = await open(path, 'wx');
    temporary = path;
    try { await handle.writeFile(content, 'utf8'); } finally { await handle.close(); }
    await (io.rename ?? rename)(path, file);
    temporary = null;
  } catch { /* 場所の記録の失敗で hook の判断を変えない */ }
  finally {
    if (temporary) await unlink(temporary).catch(() => {});
  }
}

// ---- 正規化と文の分け方 ----

const SENTENCE_END = /[。！？!?]+$/u;
export function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/gu, ' ').trim();
}
function stripEnd(value) {
  return value.replace(SENTENCE_END, '').trim();
}
// 行頭の箇条の印と続く空白（正規化の前の字で見る。NFKC は ① を 1 に変えるので先に外す）。
// 番号: 1. 1) 1． 1） (1) （1）（全角の数字も）。「1.5倍」のように数字が続く物は印にしない。
// 記号: - * + は後ろに空白がある時だけ（「-5 度」を印にしない）。・ • と ①〜⑳ は空白が無くても印にする。
const BULLET = /^[\s　]*(?:[(（][0-9０-９]{1,3}[)）]|[0-9０-９]{1,3}(?:[.．](?![0-9０-９])|[)）])|[-*+＊＋－](?=[\s　])|[・•①-⑳])[\s　]*/u;
function stripBullet(line) {
  return line.replace(BULLET, '');
}
// 行の区切り（CRLF・CR・LF・U+2028・U+2029）。
const LINE_BREAK = new RegExp('\\r\\n|[\\r\\n\\u2028\\u2029]', 'u');
// 発言を行に分け、行ごとに印のついたままの形と印を外した形を返す（正規化の後。空の行は除く）。
function lines(text) {
  const pieces = [];
  for (const raw of String(text).split(LINE_BREAK)) {
    const marked = normalizeText(raw);
    if (!marked) continue;
    pieces.push({ marked, bare: normalizeText(stripBullet(raw)) });
  }
  return pieces;
}
function splitSentences(line) {
  return line.split(/(?<=[。！？!?])/u).map(normalizeText).filter(Boolean);
}
// 発言を文に分ける（。！？!? と改行で区切る。区切りの記号は文に残す）。行頭の箇条の印は、付けた形と外した形の両方を文に数える。
function sentences(text) {
  const pieces = [];
  for (const line of lines(text)) {
    pieces.push(...splitSentences(line.marked));
    if (line.bare !== line.marked) pieces.push(...splitSentences(line.bare));
  }
  return pieces;
}
const compact = (value) => value.replace(/\s+/gu, '');
// 番号の印（正規化の後の字で見る）。書き方は 3 つ: 1. ／ 1) ／ (1)（「1.5倍」のように数字が続く物は印にしない）。
const NUMBER_MARK = /^(?:\(([0-9]{1,3})\)|([0-9]{1,3})(\.(?![0-9])|\)))/u;
function numberMark(value) {
  const found = NUMBER_MARK.exec(value);
  if (!found) return null;
  return { style: found[1] !== undefined ? '(1)' : found[3] === '.' ? '1.' : '1)', number: Number(found[1] ?? found[2]), length: found[0].length };
}
// 同じ行の中の、続いた文のまとまり（最初の文の頭から、最後の文の終わりまで）か。文の区切りは splitSentences と同じ（。！？!? の後ろ）。
// 文の途中で始まる・終わる物、間の文を飛ばした物、行をまたぐ物は当たらない（1 行ずつ、隣り合う文をつないだ物とだけ比べる）。
// まとまりの頭の、項目の番号の印（行頭の箇条の印と、行の途中の項目の頭の番号の印）は、付けた形と外した形の両方を見る（まとまりの途中の印は外さない）。
// 行の途中の番号の印を外してよいのは、1 行に番号つきの項目が並ぶ形（「1. A。B。 2. C。D。 3. E。」）の、項目の頭だけ:
// その行が番号の印で始まり、外す印が行頭と同じ書き方（1. ／ 1) ／ (1)）で、行頭からの続き番号（行頭が 1 なら 2、3 … と 1 ずつ増える）で、印の後に空白がある時。
// ほかの文頭の数字（「2.x 系にします。」「3) の案にします。」「1. 5 倍にします。」など）は印として扱わない（外すと、人が言った文の一部だけが 1 文として通る）。
// 行の途中の - * ・ も印にしない（文の中の記号と見分けられない）。
// 行は lines() が正規化しているので、文ごとの正規化はせず、行の字を位置で切って比べる。起点ごとに文を足していき、つないだ長さが引用の長さを越えたら、
// その起点の伸ばしをやめる（越えた後に足しても、引用と同じ長さには戻らない。長い 1 行の発言で遅くならない）。
// 戻り値: 2 文以上のまとまりなら 'sentences'、行の途中の番号の印を外した 1 文なら 'sentence'（印を付けた 1 文は、呼ぶ側が先に sentence と数えている）、当たらなければ null。
function sentenceRun(quote, bare, text) {
  const same = (piece) => piece === quote || stripEnd(piece) === bare;
  let single = false;
  for (const line of lines(text)) {
    const bulleted = line.bare !== line.marked;
    const lineHead = bulleted ? numberMark(line.marked) : null;
    for (const form of bulleted ? [line.marked, line.bare] : [line.marked]) {
      const pieces = form.split(/(?<=[。！？!?])/u);
      const starts = [];
      let offset = 0;
      for (const piece of pieces) { starts.push(offset); offset += piece.length; }
      let expected = lineHead ? lineHead.number + 1 : null;
      for (let first = 0; first < pieces.length; first += 1) {
        const opening = pieces[first].trim();
        if (!opening) continue;
        let unnumbered = null;
        if (lineHead && first > 0) {
          const mark = numberMark(opening);
          if (mark && mark.style === lineHead.style && mark.number === expected && /^\s+\S/u.test(opening.slice(mark.length))) {
            unnumbered = opening.slice(mark.length).trimStart();
            expected += 1;
          }
        }
        if (unnumbered !== null && same(unnumbered)) single = true;
        const from = starts[first];
        const rest = from + pieces[first].length;
        for (let last = first + 1; last < pieces.length; last += 1) {
          if (!pieces[last].trim()) continue;
          const end = starts[last] + pieces[last].length;
          const joined = form.slice(from, end).trim();
          if (same(joined)) return 'sentences';
          const stripped = unnumbered === null ? null : (unnumbered + form.slice(rest, end)).trim();
          if (stripped !== null && same(stripped)) return 'sentences';
          if ((stripped ?? joined).length > quote.length) break;
        }
      }
    }
  }
  return single ? 'sentence' : null;
}
// quote が発言の全文（full）か文 1 つ全体（sentence）か 1 行（箇条の 1 項目）全体（line）か、同じ行の中の続いた文のまとまり（sentences）か一部（partial）か無い（null）か。
// 文 1 つだけの行は sentence と数える。文の途中から始まる・途中で終わる引用・間の文を飛ばした引用・行をまたぐ引用は partial。
function quoteMatch(quote, text) {
  const full = normalizeText(text);
  if (!full) return null;
  if (quote === full || stripEnd(quote) === stripEnd(full)) return 'full';
  const bare = stripEnd(quote);
  const same = (piece) => piece === quote || (bare && stripEnd(piece) === bare);
  if (bare && sentences(text).some(same)) return 'sentence';
  if (bare && lines(text).some((line) => same(line.marked) || same(line.bare))) return 'line';
  const run = bare ? sentenceRun(quote, bare, text) : null;
  if (run) return run;
  if (full.includes(quote) || (bare && full.includes(bare))) return 'partial';
  // 行をまたぐ引用（改行を詰めて引いた物）も、字が発言にあれば一部として断る（理由を「見つからない」にしない）。
  // 印を外して行をつないだ形も見る（「…します。パソコンの…」のように次の行の印を落として引いた物）。
  const quoted = compact(bare || quote);
  const joined = compact(lines(text).map((line) => line.bare).join(''));
  return quoted && (compact(full).includes(quoted) || joined.includes(quoted)) ? 'partial' : null;
}
const ACCEPTED_KINDS = new Set(['full', 'line', 'sentence', 'sentences']);
// 決まった 1 つの人の発言 text に、引用 quote があるか（照合の決まりは verifyHumanQuote と同じ）。
// 戻り値: 通る形なら 'full'|'line'|'sentence'|'sentences'、一部だけなら 'partial'、無ければ null。判断の台帳が、候補の発言で引用を照らす時に使う。
export function humanQuoteKind(quote, text) {
  const normalized = normalizeText(quote);
  if (typeof quote !== 'string' || !stripEnd(normalized)) return null;
  return quoteMatch(normalized, text);
}
export const ACCEPTED_QUOTE_KINDS = Object.freeze([...ACCEPTED_KINDS]);

// ---- 引用が覆う文（発言の中の位置で決める） ----

// 発言の文を、位置（行と、行の中の順）で並べる。1 つの文は 1 回だけ数える（sentences() は箇条の行を印つきと印を外した形の両方で返すので、数えるのには使わない）。
// 戻り値: 行ごとの { marked, bare, pieces: [{ index（発言の中の通し番号）, markedFrom, markedTo, bareFrom, bareTo }] }。印だけの行は数えない。
function sentenceUnits(text) {
  const units = [];
  let index = 0;
  for (const line of lines(text)) {
    if (!line.bare) continue;
    // 印は文の区切りの字（。！？!?）を持たないので、印つきの形と外した形は同じ数の文に分かれる。違う時は行を 1 つの文として数える。
    const cut = (form) => {
      const spans = [];
      let offset = 0;
      for (const piece of form.split(/(?<=[。！？!?])/u)) { if (piece.trim()) spans.push([offset, offset + piece.length]); offset += piece.length; }
      return spans;
    };
    let marked = cut(line.marked), bare = cut(line.bare);
    if (marked.length !== bare.length) { marked = [[0, line.marked.length]]; bare = [[0, line.bare.length]]; }
    units.push({ marked: line.marked, bare: line.bare, pieces: marked.map((span, at) => ({ index: index++, markedFrom: span[0], markedTo: span[1], bareFrom: bare[at][0], bareTo: bare[at][1] })) });
  }
  return { units, total: index };
}
// 引用 1 つが覆う文の通し番号。通る形（全文・1 行・文 1 つ・続いた文）の引用だけが覆う。同じ文が発言に 2 回あれば両方を覆う。
// 行の途中の番号の印は、ここでは続き番号かを問わずに外して比べる（通すかどうかは quoteMatch が先に決めている。ここは「引いた文」を数えるだけ）。
function coveredIndexes(quote, text, layout) {
  const normalized = normalizeText(quote);
  const covered = new Set();
  if (typeof quote !== 'string' || !stripEnd(normalized)) return covered;
  const kind = quoteMatch(normalized, text);
  if (!ACCEPTED_KINDS.has(kind)) return covered;
  if (kind === 'full') { for (let index = 0; index < layout.total; index += 1) covered.add(index); return covered; }
  const bare = stripEnd(normalized);
  const same = (piece) => piece === normalized || stripEnd(piece) === bare;
  for (const line of layout.units) {
    for (let first = 0; first < line.pieces.length; first += 1) {
      for (let last = first; last < line.pieces.length; last += 1) {
        const forms = [line.marked.slice(line.pieces[first].markedFrom, line.pieces[last].markedTo).trim(), line.bare.slice(line.pieces[first].bareFrom, line.pieces[last].bareTo).trim()];
        const candidates = forms.flatMap((form) => { const mark = numberMark(form); return mark ? [form, form.slice(mark.length).trimStart()] : [form]; });
        if (candidates.some(same)) { for (let at = first; at <= last; at += 1) covered.add(line.pieces[at].index); }
        if (Math.min(...candidates.map((candidate) => candidate.length)) > normalized.length) break;
      }
    }
  }
  return covered;
}
/**
 * 人の発言 text の文のうち、quotes のどの引用にも入っていない文を返す（欠けに気づくための知らせ。保存しない）。
 * 引用が覆う文は、字の一致でなく発言の中の位置で決める（箇条の印や番号を外して引いた文・末尾の句点を落とした文・1 行・続いた文・全文は、覆った物として数える）。
 * @param {string} text 人の発言の本文（verifyHumanQuotes の messages が持つ）
 * @param {string[]} quotes その発言を指す台帳の行の引用
 * @returns {{ total: number, uncovered: string[] }} total は発言の文の数、uncovered は引かれていない文（発言の順。行頭の箇条の印は外した形）
 */
export function unquotedSentences(text, quotes) {
  const layout = sentenceUnits(text);
  const covered = new Set();
  for (const quote of Array.isArray(quotes) ? quotes : []) for (const index of coveredIndexes(quote, text, layout)) covered.add(index);
  const uncovered = [];
  for (const line of layout.units) for (const piece of line.pieces) if (!covered.has(piece.index)) uncovered.push(line.bare.slice(piece.bareFrom, piece.bareTo).trim());
  return { total: layout.total, uncovered };
}

// ---- 会話の記録の行の読み方 ----

// 差し込み（hook の文脈・背景の作業の知らせ・/ のコマンドとその出力・IDE の選択範囲・! のシェル）の始まりのタグ。
const INJECTED_OPEN = /<(task-notification|local-command-[\w-]+|bash-[\w-]*|ide_[\w-]*|system-reminder|system_reminder|command-[\w-]+|user-prompt-submit-hook)(?:\s[^>]*)?>/u;
// 差し込みの部分を除いた残り。閉じタグが無い差し込みは、その塊全体を人の発言にしない。
function stripInjected(text) {
  let rest = String(text), kept = '';
  for (;;) {
    const open = INJECTED_OPEN.exec(rest);
    if (!open) return kept + rest;
    const close = `</${open[1]}>`;
    const end = rest.indexOf(close, open.index + open[0].length);
    if (end < 0) return '';
    kept += rest.slice(0, open.index) + ' ';
    rest = rest.slice(end + close.length);
  }
}
const truthy = (value) => value === true || value === 'true';

// Claude Code の 1 行。人の発言なら { kind:'human', id, at, text }、AI の文なら { kind:'assistant', text }、ほかは null。
function claudeEntry(entry) {
  if (entry.type === 'assistant') {
    if (truthy(entry.isSidechain) || truthy(entry.isCompactSummary)) return null;
    const content = entry.message?.content;
    const texts = typeof content === 'string' ? [content]
      : Array.isArray(content) ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text) : [];
    return texts.length ? { kind: 'assistant', text: texts.join('\n') } : null;
  }
  if (entry.type !== 'user') return null;
  if (['isMeta', 'isSidechain', 'isCompactSummary', 'isVisibleInTranscriptOnly'].some((key) => truthy(entry[key]))) return null;
  if (Object.hasOwn(entry, 'origin') && entry.origin !== undefined && entry.origin?.kind !== 'human') return null;
  const message = entry.message;
  if (!message || typeof message !== 'object' || (message.role !== undefined && message.role !== 'user')) return null;
  if (typeof entry.uuid !== 'string' || !entry.uuid) return null;
  const content = message.content;
  let texts;
  if (typeof content === 'string') texts = [content];
  else if (Array.isArray(content)) {
    // 道具の結果を含む行は人の発言にしない（道具の結果の行に添えた文も人の言葉とは限らない）。
    if (content.some((block) => block?.type === 'tool_result')) return null;
    texts = content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text);
  } else return null;
  const text = texts.map(stripInjected).join('\n').trim();
  return text ? { kind: 'human', provider: 'claude', id: entry.uuid, at: typeof entry.timestamp === 'string' ? entry.timestamp : null, text } : null;
}

// Copilot（events.jsonl）の 1 行。user.message の本文だけを人の発言にし、tool.execution_complete などは数えない。
function copilotEntry(entry, lineNumber) {
  if (entry.type === 'assistant.message') {
    const text = entry.data?.content;
    return typeof text === 'string' && text.trim() ? { kind: 'assistant', text } : null;
  }
  if (entry.type !== 'user.message') return null;
  const content = entry.data?.content;
  if (typeof content !== 'string') return null;
  const text = stripInjected(content).trim();
  if (!text) return null;
  const id = typeof entry.id === 'string' && entry.id ? entry.id : `line-${lineNumber}`;
  return { kind: 'human', provider: 'copilot', id, at: typeof entry.timestamp === 'string' ? entry.timestamp : null, text };
}

export function transcriptEntry(line, lineNumber = 0) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.type !== 'string') return null;
  if (entry.type === 'user' || entry.type === 'assistant') return claudeEntry(entry);
  if (entry.type === 'user.message' || entry.type === 'assistant.message') return copilotEntry(entry, lineNumber);
  return null;
}

// ---- 失敗の文 ----

const LIMIT_NEXT = '新しい会話で、答えの案を 1 行ずつ「Q-20 の案: 答えの文」の形でまとめて人に見せ、人の了承の言葉をもらってから記録してください。';
const MESSAGES = {
  'autonomous': ['駆動役・自律ループの中では、会話の人の言葉として記録できません（機械が組み立てた依頼文は人の発言ではありません）。',
    '人の判断の問いは人の関門で止め、人が会話で答えてから、その会話で記録してください。'],
  'invalid-quote': ['人の言葉の原文（quote）がありません。', '人が会話で言った言葉をそのまま引いてください。'],
  'no-pointer': ['今の会話の記録の場所が見つかりません（hook が場所を残していません）。',
    'ハーネスの hook が動く会話（案件のフォルダーを開いた Claude Code か Copilot）で人の言葉を受け、同じ会話から記録してください。worktree の中で動かしている時は、hook が動いているフォルダーで実行してください。'],
  'stale-pointer': ['10 分以内に残された会話の記録の場所がありません。',
    'hook が動く会話の中から実行してください（道具の前の hook が場所を残し直します）。worktree の中で動かしている時は、hook が動いているフォルダーで実行してください。'],
  'missing-transcript': ['会話の記録のファイルが見つかりません。', '人に問いを見せて答えをもらい直し、同じ会話から記録してください。'],
  'read-error': ['会話の記録を読めません。', '人に問いを見せて答えをもらい直し、同じ会話から記録してください。'],
  'too-large': ['会話の記録が大きすぎて照らせません。', LIMIT_NEXT],
  'timeout': ['会話の記録の照合が時間の上限を越えました。', LIMIT_NEXT],
  'quote-not-found': ['原文が今の会話の人の発言に見つかりません（AI の文・道具の結果・差し込みの文・要約は人の発言に数えません）。',
    '人が会話で言った言葉をそのまま引いてください。人がまだ答えていなければ、問いと答えの案を人に見せ、人の言葉をもらってから記録してください。'],
  'quote-partial': ['原文が人の発言の一部だけです（言い換え・要約・文の一部・文の途中から始まる引用・文の途中で終わる引用・間の文を飛ばした引用・行をまたぐ引用は通りません）。',
    '人の発言の全文か、その中の 1 行（箇条の 1 項目）全体か、文 1 つ全体か、同じ行の中の続いた文のまとまり（最初の文の頭から、最後の文の終わりまで）をそのまま引いてください（行頭の箇条の印と、番号の印で始まる行に「1. … 2. …」と続き番号で並んだ項目の頭の番号の印は、付けても外してもかまいません。ほかの文頭の数字は外せません）。'],
  'answer-not-shown': ['答えの文が、照合した人の発言にも、その直前に AI が問いの ID を添えて案として示した行にもありません（問いの文そのものと、問いの形の文は答えになりません）。',
    '答えの案を 1 行ずつ「Q-20 の案: 答えの文」の形（Q-20 はその問いの ID）で人に見せ、人の了承をもらってから、その了承の言葉を原文にして記録してください。包括の了承で記録できるのは、問いの ID の行で示した案だけで、答えにはその案の本文の全体か、その中の文の全体をそのまま使います（1 行に複数の問いの案を並べた時は、次の問いの ID の手前までがその問いの案です）。太字や表で書いてもかまいませんが、問いの ID と案は同じ行に書き、ID と「の案」の間に語を挟みません（要約は「Q-20（端末）の案:」のように括弧で書きます）。問いの文そのものは答えになりません（問いの文の全体か、句読点で区切った 1 区切りの全体）。'],
  'answer-conversation-missing': ['答えを記録した会話の記録の場所が見つかりません（場所の記録が消えた・別の PC・provider を替えたなど）。',
    '前の答えをまとめて案として人に見せ、人の 1 回の了承をもらって記録し直してください。'],
  'reply-not-found': ['今の会話の人の発言に、頁の「答えをまとめる」でできた文が見つかりません（AI の文・道具の結果・差し込みの文・要約は人の発言に数えません）。',
    '人に頁を開いてもらい、頁の中で選んで「答えをまとめる」→「コピー」でできた文を、会話に貼って送ってもらってください。AI が同じ形の文を書いても、人の答えにはなりません。'],
  'not-reverifiable': ['記録した人の発言を、答えを記録した会話の記録で照らし直せません（その記録が消えた・書き換わった・provider を替えた・別の PC など）。',
    '前の答えをまとめて案として人に見せ、人の 1 回の了承をもらって記録し直してください。'],
};
function failure(code, detail = '', extra = {}) {
  const [reason, next] = MESSAGES[code] ?? ['人の言葉を照合できません。', '人に問いを見せて答えをもらい直してください。'];
  return { ok: false, code, reason: detail ? `${reason}${detail}` : reason, next, ...extra };
}
class ScanStop extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

// ---- 場所の選び方と読み方 ----

function autonomousKey(env) {
  return AUTONOMOUS_ENV_KEYS.find((key) => typeof env?.[key] === 'string' && env[key].trim()) ?? null;
}

// 読める場所の記録をすべて返す（時刻が今より先にずれすぎた物は除く）。置き場が無ければ null。
async function readPointers(root, now) {
  let names;
  try { names = await readdir(pathInside(root, CONVERSATION_DIRECTORY)); } catch { return null; }
  const pointers = [];
  for (const name of names.filter((item) => item.endsWith('.json')).slice(0, POINTER_FILE_LIMIT)) {
    try {
      const file = join(pathInside(root, CONVERSATION_DIRECTORY), name);
      if ((await stat(file)).size > POINTER_FILE_BYTES) continue;
      const value = JSON.parse(await readFile(file, 'utf8'));
      const at = Date.parse(value?.recordedAt);
      if (value?.schemaVersion !== 1 || typeof value.transcriptPath !== 'string' || !value.transcriptPath || !Number.isFinite(at)) continue;
      if (!['claude', 'copilot'].includes(value.provider)) continue;
      if (at > now.getTime() + CLOCK_SKEW_MS) continue;
      pointers.push({ at, provider: value.provider, transcriptPath: value.transcriptPath, recordedAt: value.recordedAt });
    } catch { /* 読めない場所の記録は数えない */ }
  }
  return pointers;
}
const newestOf = (pointers) => pointers.reduce((best, item) => (!best || item.at > best.at ? item : best), null);

// 10 分以内に残された場所のうち最も新しい 1 件（新しい人の言葉の照合と、識別の無い古い答えの照らし直し）。
async function currentPointer(root, now) {
  const newest = newestOf(await readPointers(root, now) ?? []);
  if (!newest) return { failure: failure('no-pointer') };
  const age = now.getTime() - newest.at;
  if (age > POINTER_MAX_AGE_MS) return { failure: failure('stale-pointer', `最後に残された場所は約 ${Math.round(age / 60000)} 分前です。`) };
  return { pointer: newest };
}

// 答えの時に記録した会話の記録の識別（パスの sha256）と同じ記録を指す場所のうち最も新しい 1 件。場所の新しさは問わない
// （board のボタンは hook を経ないので場所は新しくならない。照らすのは答えた会話の記録そのもの）。
async function recordedPointer(root, now, transcriptSha256) {
  const matched = (await readPointers(root, now) ?? []).filter((item) => sha256(item.transcriptPath) === transcriptSha256);
  const newest = newestOf(matched);
  return newest ? { pointer: newest } : { failure: failure('answer-conversation-missing') };
}

// 先頭から行ごとに流して読む。人の発言ごとに onHuman(entry, 直前の AI の文) を呼ぶ。
function scanTranscript(path, size, timeoutMs, onHuman) {
  return new Promise((resolveScan, reject) => {
    if (size <= 0) { resolveScan(); return; }
    const started = Date.now();
    const stream = createReadStream(path, { start: 0, end: size - 1 });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let done = false, lineNumber = 0, assistant = [];
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      stream.destroy();
      if (error) reject(error); else resolveScan();
    };
    const timer = setTimeout(() => finish(new ScanStop('timeout')), Math.max(0, timeoutMs));
    lines.on('line', (line) => {
      if (done) return;
      lineNumber += 1;
      if (Date.now() - started >= timeoutMs) { finish(new ScanStop('timeout')); return; }
      try {
        const entry = transcriptEntry(lineNumber === 1 ? line.replace(/^﻿/u, '') : line, lineNumber);
        if (!entry) return;
        if (entry.kind === 'assistant') { assistant.push(entry.text); return; }
        onHuman(entry, assistant.join('\n'));
        assistant = [];
      } catch (error) { finish(error); }
    });
    lines.on('close', () => finish());
    stream.on('error', (error) => finish(error));
  });
}

// この process が会話の記録を先頭から読んだ回数（1 回の呼び出しで 1 回だけ読む事を、試験が数える）。
let transcriptScans = 0;
export const transcriptScanCount = () => transcriptScans;

async function readConversation(root, { env, now, limits, transcriptSha256 }, onHuman) {
  const key = autonomousKey(env);
  if (key) return { failure: failure('autonomous', `（環境変数 ${key}）`) };
  const selected = transcriptSha256 ? await recordedPointer(root, now, transcriptSha256) : await currentPointer(root, now);
  if (selected.failure) return selected;
  const { pointer } = selected;
  let info;
  try { info = await stat(pointer.transcriptPath); } catch { return { failure: failure('missing-transcript') }; }
  if (!info.isFile()) return { failure: failure('missing-transcript') };
  const maxBytes = limits?.maxBytes ?? TRANSCRIPT_MAX_BYTES;
  const timeoutMs = limits?.timeoutMs ?? TRANSCRIPT_TIMEOUT_MS;
  if (info.size > maxBytes) return { failure: failure('too-large', `（上限 ${Math.round(maxBytes / 1024 / 1024)}MB）`) };
  transcriptScans += 1;
  try { await scanTranscript(pointer.transcriptPath, info.size, timeoutMs, onHuman); } catch (error) {
    if (error instanceof ScanStop) return { failure: failure(error.code, `（上限 ${Math.round(timeoutMs / 1000)} 秒）`) };
    return { failure: failure(error?.code === 'ENOENT' ? 'missing-transcript' : 'read-error') };
  }
  return { pointer };
}

// 問いの ID（例 Q-20）を、英数字とハイフンで前後を区切ったトークンとして探す正規表現（Q-200・Q-2・XQ-20 は別物）。
// ID の形が正しくなければ null（経路 (b) を認めない）。
function questionToken(questionId) {
  if (typeof questionId !== 'string') return null;
  const id = normalizeText(questionId);
  if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u.test(id) || id.length > 64) return null;
  // id は英数字とハイフンだけ（上で確かめた）なので、正規表現の特別な字を含まない。
  return new RegExp(`(?<![A-Za-z0-9-])${id}(?![A-Za-z0-9-])`, 'iu');
}
// 答えが問いの形か（末尾が ？ ? か か。 か？）。正規化（NFKC）で ？ は ? になる。
const QUESTION_FORM = /(?:か[。?]?|\?)$/u;
// 行の中の問いの ID らしいトークン（区間の終わりの目安。区切りは questionToken と同じ）。
const ID_LIKE = /(?<![A-Za-z0-9-])[A-Za-z]+-\d+(?![A-Za-z0-9-])/gu;
// 区間の先頭の区切り。正規化の後なので （ ） ： は ( ) : になっている。
// 区切りの記号（: | →）の前に置いてよいのは、ID の直後の（…）の要約と、それに続く「の答えの案」「の答え」「の案」「案」だけ。
// ID と「の案」の間に語は挟めない（「採らない案:」「却下した案:」のような修飾を外して、退けた案を答えにしない。要約は括弧で書く）。
// 区切りの記号が無い時は、先頭の空白だけを外す（「Q-02 利用者は経理。」の形）。区切りの記号は捕まえて、表の行かを見分ける。
const PROPOSAL_HEAD = /^\s*(?:\([^)]*\)\s*)?(?:(?:の答えの案|の答え|の案|案)\s*(?:\([^)]*\)\s*)?)?([:|→])\s*/u;
// 表の行の末尾の区切り（| X |）。
const PROPOSAL_TAIL = /\s*\|\s*$/u;
// 区間から案の本文を取り出す。ID の後の区切りが | の時（表の行）は、次の | の手前までを本文にする（隣の列を答えにしない）。
function proposalText(segment) {
  const head = PROPOSAL_HEAD.exec(segment);
  if (!head) return segment.trim();
  const rest = segment.slice(head[0].length);
  if (head[1] !== '|') return rest.replace(PROPOSAL_TAIL, '');
  const cell = rest.indexOf('|');
  return cell < 0 ? rest : rest.slice(0, cell);
}
// 本文全体を囲む括弧（「X」『X』“X”"X"）。
const PROPOSAL_QUOTED = /^(?:「([^「」]*)」|『([^『』]*)』|“([^“”]*)”|"([^"]*)")$/u;
// Markdown の強調の記号（** __ `）。AI の案の行と答えの両方から外して比べる（ID の区切りは変わらない）。
const EMPHASIS = /\*\*|__|`/gu;
const plain = (value) => normalizeText(String(value).replace(EMPHASIS, ''));

// 正規化した 1 行から、その問いの ID の案の本文を全部返す。区間は ID の直後から、同じ行の別の問いの ID の手前（無ければ行末）まで。
// 同じ ID が 1 行に何度あっても、それぞれの直後から区間を取る（同じ ID は区間を切らない。答えが自分の ID を含んでもよい）。
function proposalBodies(line, token, id) {
  const bodies = [];
  const own = new RegExp(token.source, 'giu');
  // 区間を切るのは、同じ種類の別の問いの ID（Q-20 なら Q-数字）。答えの中の AC-01・REQ-01 などは区間を切らない。
  // ID が「英字-数字」の形でなければ、英字-数字の形のトークンをすべて区切りにする。
  const prefix = /^([A-Za-z]+)-\d+$/u.exec(id)?.[1]?.toUpperCase() ?? null;
  const others = [...line.matchAll(ID_LIKE)].filter((match) => match[0].toUpperCase() !== id.toUpperCase()
    && (prefix === null || match[0].split('-')[0].toUpperCase() === prefix));
  for (const match of line.matchAll(own)) {
    const start = match.index + match[0].length;
    const end = others.find((other) => other.index >= start)?.index ?? line.length;
    let body = normalizeText(proposalText(line.slice(start, end)));
    const quoted = PROPOSAL_QUOTED.exec(body);
    if (quoted) body = normalizeText(quoted.slice(1).find((value) => value !== undefined));
    if (body) bodies.push(body);
  }
  return bodies;
}
// 答えが案の本文の全体か、本文を文に分けた時の連続する 1 文以上の全体と一致するか（末尾の句読点は問わない）。
// 起点ごとに文を足していき、つないだ長さが答えの長さを越えたら、その起点の伸ばしをやめる（長い行で遅くならない）。
function matchesProposal(wanted, body) {
  const target = stripEnd(wanted);
  if (!target) return false;
  const pieces = body.split(/(?<=[。！？!?])/u);
  for (let first = 0; first < pieces.length; first += 1) {
    let joined = '';
    for (let last = first; last < pieces.length; last += 1) {
      joined += pieces[last];
      const candidate = stripEnd(normalizeText(joined));
      if (candidate === target) return true;
      if (candidate.length > target.length) break;
    }
  }
  return false;
}
// 答えが問いの文そのものか（問いの文の全体か、。、？? と改行で区切った 1 区切りの全体。末尾の句読点は問わない）。
// 選択肢の形の問い（「学習・試作か業務利用か。」）への答え（「業務利用」）は区切りの全体ではないので断らない。
function isQuestionText(wanted, questionText) {
  if (typeof questionText !== 'string') return false;
  const target = stripEnd(wanted);
  if (!target) return false;
  const asked = String(questionText).normalize('NFKC');
  return [asked, ...asked.split(/[。、?\r\n]/u)].some((piece) => stripEnd(normalizeText(piece)) === target);
}
// 人の発言の字面に答えがあるか。印つきの全文に加え、行ごとに箇条の印を外して空白でつないだ形も見る。
// 空白を入れずに詰めてつなぐのは、前の行が 。！？!? で終わる時か、境目の両側がともに英数字でない時だけ
// （「上限は 10」と「5 件」から「105 件」、「use」と「less」から「useless」のように、人が言っていない数や語を作らない）。
const ALNUM = /[A-Za-z0-9]/u;
function inHumanText(wanted, text) {
  if (normalizeText(text).includes(wanted)) return true;
  const bare = lines(text).map((line) => line.bare);
  if (normalizeText(bare.join(' ')).includes(wanted)) return true;
  let joined = bare[0] ?? '';
  for (const line of bare.slice(1)) {
    const tight = /[。！？!?]$/u.test(joined) || (!ALNUM.test(joined.slice(-1)) && !ALNUM.test(line[0] ?? ''));
    joined += tight ? line : ` ${line}`;
  }
  return joined.includes(wanted);
}

// 答えの出どころ。(a) 照合した人の発言の字面にあれば human。
// (b) 直前の AI の出力で、その問いの ID の直後から同じ行の別の問いの ID の手前までの区間（先頭の「の案:」などを除いた案の本文）の、
// 全体か連続する 1 文以上の全体と一致すれば assistant。AI の行と答えの Markdown の強調の記号は外して比べる。
// ただし questionId が無い時、答えが問いの形の時、答えが問いの文そのもの（questionText の全体か 1 区切りの全体）の時は認めない
// （包括の了承で、案として示していない句や問いの文を答えにしない）。
function answerSource(answer, human, assistant, { questionId, questionText } = {}) {
  if (answer === undefined || answer === null) return { ok: true, source: null };
  const wanted = normalizeText(answer);
  if (!wanted) return { ok: false };
  if (inHumanText(wanted, human)) return { ok: true, source: 'human' };
  const token = questionToken(questionId);
  const proposal = plain(wanted);
  if (!token || !proposal || QUESTION_FORM.test(wanted) || QUESTION_FORM.test(proposal)) return { ok: false };
  if (isQuestionText(wanted, questionText) || isQuestionText(proposal, questionText)) return { ok: false };
  const id = normalizeText(questionId);
  const shown = String(assistant).split(LINE_BREAK).map(plain)
    .some((line) => token.test(line) && proposalBodies(line, token, id).some((body) => matchesProposal(proposal, body)));
  return shown ? { ok: true, source: 'assistant' } : { ok: false };
}

function success(pointer, match, quote) {
  return {
    ok: true, provider: match.entry.provider, entryId: match.entry.id, entryAt: match.entry.at,
    quoteSha256: sha256(String(quote)), transcriptSha256: sha256(pointer.transcriptPath),
    quoteKind: match.kind, pointerRecordedAt: pointer.recordedAt,
  };
}

function settings(options = {}) {
  return { env: options.env ?? process.env, now: options.now instanceof Date ? options.now : new Date(), limits: options.limits };
}

// CLI から呼ぶ。quote を今の会話の記録の人の発言と照らす。同じ原文の人の発言が複数あれば最も新しい物を使う。
// options: { quote, answer?, questionId?（例 Q-20）, questionText?（台帳のその問いの文）, env?, now?, limits?: { maxBytes?, timeoutMs? }（上限は試験で小さくするためだけに使う） }
// 答えが人の発言に無い時は、直前の AI の出力の questionId を含む行にある時だけ通す（questionId が無ければ通さない。answerSource の注釈）。
// 成功: { ok:true, provider, entryId, entryAt, quoteSha256（渡された原文の sha256）, transcriptSha256（記録のパスの sha256）, quoteKind:'full'|'line'|'sentence'|'sentences'（sentences は、同じ行の中の続いた 2 文以上のまとまり）, answerSource:'human'|'assistant'|null, pointerRecordedAt }
// 失敗: { ok:false, code, reason, next }
export async function verifyHumanQuote(root, options = {}) {
  const context = settings(options);
  const key = autonomousKey(context.env);
  if (key) return failure('autonomous', `（環境変数 ${key}）`);
  const quote = normalizeText(options.quote);
  if (typeof options.quote !== 'string' || !stripEnd(quote)) return failure('invalid-quote');
  let match = null, partial = false;
  const read = await readConversation(root, context, (entry, assistant) => {
    const kind = quoteMatch(quote, entry.text);
    if (ACCEPTED_KINDS.has(kind)) match = { entry, kind, assistant };
    else if (kind === 'partial') partial = true;
  });
  if (read.failure) return read.failure;
  if (!match) return failure(partial ? 'quote-partial' : 'quote-not-found');
  const answer = answerSource(options.answer, match.entry.text, match.assistant, options);
  if (!answer.ok) return failure('answer-not-shown');
  return { ...success(read.pointer, match, options.quote), answerSource: answer.source };
}

/**
 * CLI から呼ぶ。複数の引用を、会話の記録の 1 回の読み取りで照らす（行の数だけ読み直さない。大きさと時間の上限は呼び出しの全体に当たる）。
 * 1 件ごとの照合の決まりと結果の形は verifyHumanQuote と同じ（同じ原文の人の発言が複数あれば最も新しい物・答えの出どころ・断りの文）。
 * options: { items: [{ quote, answer?, questionId?, questionText? }], env?, now?, limits? }
 * 全体の失敗（駆動役とループの中・場所が無い・記録を読めない・上限）: { ok:false, code, reason, next }
 * 読めた時: { ok:true, results: [items と同じ順。1 件ごとに verifyHumanQuote と同じ成功か失敗], messages: Map<entryId, 発言の本文> }
 * messages は、照合が通った引用が指す発言の本文（unquotedSentences に渡して、引いていない文を数える）。メモリの中だけで使い、保存しない。
 */
export async function verifyHumanQuotes(root, options = {}) {
  const context = settings(options);
  const key = autonomousKey(context.env);
  if (key) return failure('autonomous', `（環境変数 ${key}）`);
  const items = (Array.isArray(options.items) ? options.items : []).map((item) => {
    const quote = normalizeText(item?.quote);
    return { item, quote, valid: typeof item?.quote === 'string' && Boolean(stripEnd(quote)), match: null, partial: false };
  });
  const wanted = items.filter((entry) => entry.valid);
  const messages = new Map();
  if (!wanted.length) return { ok: true, results: items.map(() => failure('invalid-quote')), messages };
  const read = await readConversation(root, context, (entry, assistant) => {
    for (const state of wanted) {
      const kind = quoteMatch(state.quote, entry.text);
      if (ACCEPTED_KINDS.has(kind)) state.match = { entry, kind, assistant };
      else if (kind === 'partial') state.partial = true;
    }
  });
  if (read.failure) return read.failure;
  const results = items.map((state) => {
    if (!state.valid) return failure('invalid-quote');
    if (!state.match) return failure(state.partial ? 'quote-partial' : 'quote-not-found');
    const answer = answerSource(state.item.answer, state.match.entry.text, state.match.assistant, state.item);
    if (!answer.ok) return failure('answer-not-shown');
    messages.set(state.match.entry.id, state.match.entry.text);
    return { ...success(read.pointer, state.match, state.item.quote), answerSource: answer.source };
  });
  return { ok: true, results, messages };
}

// CLI から呼ぶ。今の会話の記録の人の発言のうち、options.test(本文) が真になる最も新しい発言を、その本文ごと返す。
// 頁の「答えをまとめる」でできた文を人が会話に貼った時に、道具がその文を自分で読むための入口（AI は答えを書き写さない）。
// 読み方は verifyHumanQuote と同じ（10 分以内に残された最も新しい場所・大きさと時間の上限・provider ごとの人の発言の見分け方・駆動役とループの中は断る）。
// AI の文・道具の結果・差し込みの文・要約は人の発言に数えないので、AI が同じ形の文を書いても見つからない。
// options: { test: (text, { id, at }) => boolean, env?, now?, limits? }（test の 2 つ目の引数は、その発言の識別子と時刻。時刻の無い発言は at: null）
// 成功: { ok:true, provider, entryId, entryAt, text（人の発言の本文。差し込みを除いた物）, textSha256, transcriptSha256, pointerRecordedAt }
// 失敗: { ok:false, code, reason, next }（当てはまる発言が無い時は code "reply-not-found"）
export async function findHumanMessage(root, options = {}) {
  const context = settings(options);
  const key = autonomousKey(context.env);
  if (key) return failure('autonomous', `（環境変数 ${key}）`);
  if (typeof options.test !== 'function') return failure('reply-not-found');
  let match = null;
  const read = await readConversation(root, context, (entry) => { if (options.test(entry.text, { id: entry.id, at: entry.at }) === true) match = entry; });
  if (read.failure) return read.failure;
  if (!match) return failure('reply-not-found');
  return { ok: true, provider: match.provider, entryId: match.id, entryAt: match.at, text: match.text, textSha256: sha256(match.text),
    transcriptSha256: sha256(read.pointer.transcriptPath), pointerRecordedAt: read.pointer.recordedAt };
}

// 承認の時の照らし直し。記録済みの { entryId, quote, answer?, transcriptSha256? } を会話の記録で照らす。
// transcriptSha256（答えの時に verify が返した会話の記録の識別）があれば、その記録を指す場所を年齢を問わず選ぶ。
// 無ければ（識別を残す前の答え）今までどおり 10 分以内の最も新しい場所を選ぶ。
// 駆動役・ループの中は code "autonomous"。ほかの失敗（場所が無い・記録が無い・識別子の発言が無い・原文が合わない・答えが見せた文に無い）は
// すべて code "not-reverifiable" にし、元の理由を cause に入れる。
// questionId・questionText は verify と同じ（答えを記録した問いの ID と問いの文。AI の案の行の照合に使う）。
export async function reverifyHumanQuote(root, { entryId, quote, answer, questionId, questionText, transcriptSha256, env, now, limits } = {}) {
  const context = settings({ env, now, limits });
  const key = autonomousKey(context.env);
  if (key) return failure('autonomous', `（環境変数 ${key}）`);
  const normalized = normalizeText(quote);
  if (typeof entryId !== 'string' || !entryId || typeof quote !== 'string' || !stripEnd(normalized)) return failure('not-reverifiable', '', { cause: 'invalid-record' });
  if (transcriptSha256 !== undefined && transcriptSha256 !== null && !(typeof transcriptSha256 === 'string' && /^[a-f0-9]{64}$/.test(transcriptSha256))) {
    return failure('not-reverifiable', '', { cause: 'invalid-record' });
  }
  context.transcriptSha256 = transcriptSha256 ?? null;
  let found = null;
  const read = await readConversation(root, context, (entry, assistant) => {
    if (entry.id === entryId) found = { entry, assistant };
  });
  if (read.failure) return failure('not-reverifiable', '', { cause: read.failure.code, causeReason: read.failure.reason });
  if (!found) return failure('not-reverifiable', '', { cause: 'entry-not-found' });
  const kind = quoteMatch(normalized, found.entry.text);
  if (!ACCEPTED_KINDS.has(kind)) return failure('not-reverifiable', '', { cause: 'quote-mismatch' });
  const shown = answerSource(answer, found.entry.text, found.assistant, { questionId, questionText });
  if (!shown.ok) return failure('not-reverifiable', '', { cause: 'answer-not-shown' });
  return { ...success(read.pointer, { entry: found.entry, kind }, quote), answerSource: shown.source };
}
