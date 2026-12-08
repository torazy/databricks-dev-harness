// 会話で決まったことの印。人の発言に、訂正・やらないこと・判断・答えの 4 種類の印があるかを、言葉と文の形で見る。
// 語の一覧は実測（保守の会話の人の発言 200 件）の第 2 版。LLM は呼ばない（Stop の持ち時間の内に収める）。
// ここは印を見るだけで、人の発言の本文をどこにも残さない。
import { open, stat } from 'node:fs/promises';
import { transcriptEntry, normalizeText } from './human-route.mjs';

// 引用（> の行）とコードの塊は人の言葉の印に数えない（貼り付けた資料・ログの語で印を立てない）。
const strip = (text) => String(text ?? '')
  .replace(/```[\s\S]*?```/g, ' ')
  .split(/\r?\n/).filter((line) => !/^\s*>/.test(line)).join('\n').trim();

// 否定の短い返事（NG・ダメ・不可・却下）は、状態の報告かどうかとは別に訂正に数える（「不可欠」「不可避」などは除く）。
const CORRECTION =/違う|違います|違い[ま]?す|ちがう|ではなく|じゃなく|やり直|そうじゃな|そうではな|間違|誤り|誤解|勘違い|戻して|元に戻|意味ではな|わけではな|おかし|ありえ|不適|足りな|不足|なっていな|できていな|見てな|していな|分かりにく|わかりにく|\bNG\b|ダメ|だめ|不可(?!欠|避|思議|視|解)|却下|\bwrong\b|\binstead\b/i;
const EXCLUSION = /しない(で|こと|ように|方が|ほうが|[。、]|$)|やらない|不要|要らない|いらない|必要(は)?ない|しなくて(よい|いい)|外して|外す|やめ(て|る|よう|ましょう)|範囲外|対象外|後回し|スキップ|省い|除外|使わない|触らない|入れない|禁止|\bdon'?t\b|\bdo not\b|\bno need\b/im;
const DIRECTIVE = /(て|で)(ください|下さい|ほしい|欲しい)|して(くれ|おいて)?[。！!]?\s*$|進めて|続けて|始めて|やって|行って|お願い|了承|承認|\bOK\b|ＯＫ|でよい|でいい|でok|にする|にして|にしよう|で実装|実装へ|へ進|方針|今後|これから|次から|以後|毎回|常に|必ず|べき|したい|しよう|しましょう|ことにする|採用|選択|おすすめで|推奨で|任せ/i;
// 短い返事（「操作する」「行ってよい」「B と G で実装へ」）。
const SHORT_REPLY = /^.{1,20}$/s;
const QUESTION_END = /([？?]|か[。]?|のか[。]?|ですか[。]?|ますか[。]?|でしょうか[。]?|どうなる[。]?|どうなるの[。]?)\s*$/;
const AI_QUESTION = /[？?]\s*(\n|$)|ますか[。]?\s*(\n|$)|でしょうか|どちら|どれに|よいですか|いいですか|お知らせください|指示してください|教えてください|伝えてください/;

const lastSentence = (body) => body.split(/(?<=[。！!？?])\s*|\n+/).map((piece) => piece.trim()).filter(Boolean).at(-1) ?? '';

// 相づち・礼だけの短い発言の言葉。発言がこの言葉だけ（句読点・空白で区切って並べた物も）なら判断にしない
// （直前の AI の文の末尾が問いなら、答えの印は立てる）。比べる時は句読点・空白・長音・感嘆の記号を外し、英字は小文字にする。
export const ACKNOWLEDGEMENTS = Object.freeze([
  'はい', 'はいはい', 'うん', 'ええ', 'なるほど', 'そうですね',
  'ありがとう', 'ありがとうございます', 'ありがとうございました', 'どうも', 'どうもありがとう', 'サンキュー', 'thanks', 'thank you', 'thx',
  'わかりました', '分かりました', 'わかった', '分かった', '了解', '了解です', '了解しました', 'りょうかい', '承知しました', '承知です',
  'OK', 'OKです', 'オーケー', 'おけ',
  'お疲れさま', 'お疲れ様', 'お疲れさまです', 'お疲れ様です', 'お疲れさまでした', 'お疲れ様でした', 'おつかれさま', 'おつかれさまです',
  // 「いいね」「よろしく」は提案の後の了承になりうるので入れない（判断の印を立てる）。
  'ありがと', '助かります', '助かりました', 'そうなんだ', 'そうなんですね',
]);
const ACK_NOISE = /[\s。、，,．.！!？?〜~ー―…・☆★♪]+/gu;
const ackKey = (value) => normalizeText(value).toLowerCase().replace(ACK_NOISE, '');
const ACK_KEYS = new Set(ACKNOWLEDGEMENTS.map(ackKey));
// 発言が相づち・礼の言葉だけか（「はい、ありがとうございます！」も含む）。
export function acknowledgementOnly(body) {
  const pieces = normalizeText(body).split(/[\s。、，,．.！!？?\n]+/u).map(ackKey).filter(Boolean);
  return pieces.length > 0 && pieces.every((piece) => ACK_KEYS.has(piece));
}
// 状況の報告の短文の終わり方（「エラーが出ました」「動きません」「表示されている」「動いた」「500 が返る」「ログを貼ります」）。
// 指示・了承の形を含まなければ判断にしない。
const STATUS_REPORT_END = /(ました|ませんでした|ません|でした|ている|ています|ていた|ていました|てる|てます|出た|出る|ない|なかった|あった|あります|ありました|動いた|動く|直った|直る|返る|返った|返ります|返ってくる|落ちる|落ちた|止まる|止まった|消えた|変わった|(貼り|送り|添付し|共有し|試してみ|見てみ)ます)$/u;
// 「〜です」で終わる報告（「画面が真っ白です」「結果は 0 件です」）。状態や不具合を表す語を含む物だけにする
// （「正しくは B です」「今回は見送りです」「対象は日次です」「月次です」のような短い宣言・訂正・答えは報告に数えない）。
// 「まだ」は状態の語にしない（「公開はまだです」は提案への答え。「まだエラーです」は「エラー」で当たる）。
const STATUS_REPORT_DESU = /です$/u;
const STATE_WORD = /真っ白|真っ黒|白いまま|エラー|例外|空っぽ|空白|空(のまま)?です$|[0０]\s*件|ゼロ件|失敗|\bNG\b|\bnull\b|\bundefined\b|\bNaN\b|出ない|出ません|動かない|動きません|遅い|重い|固まっ|落ちて|壊れ|文字化け|表示されな|見えな|読めな|開かな|繋がらな|つながらな|返ってこな|タイムアウト|\btimeout\b|おかしい|変な|不明|404|500/iu;
// 報告の形でも決めたこと・了承を言う語（「A に決めました」「それでいいです」「大丈夫です」）は判断に数える。
const DECIDED = /決め|決定|大丈夫|問題ない|問題なし|問題ありません|構いません|かまいません|構わない|結構です|賛成|同意|それで|いいです|よいです|良いです/u;
function statusReportOnly(body) {
  const tail = normalizeText(body).replace(/[\s。、，,．.！!…]+$/u, '');
  return SHORT_REPLY.test(body) && !DIRECTIVE.test(body) && !DECIDED.test(body) && (STATUS_REPORT_END.test(tail) || (STATUS_REPORT_DESU.test(tail) && STATE_WORD.test(tail)));
}

export const MARKER_KINDS = Object.freeze(['correction', 'exclusion', 'decision', 'answer']);

// 人の発言 text と、その直前の AI の文の末尾 prevAssistantTail から、印の種類の配列を返す（無ければ空）。
// 問いの形（末尾が問いで、指示・了承の形を含まない）の発言は、判断・答えにしない（訂正・やらないことの語は見る）。
// 相づち・礼だけの発言と、指示・了承の形を含まない状況の報告の短文は、判断にしない（答えの印は直前の AI の文で決める）。
export function detectMarkers(text, prevAssistantTail = '') {
  const body = strip(text);
  if (!body) return [];
  const found = new Set();
  const isQuestion = QUESTION_END.test(lastSentence(body)) && !DIRECTIVE.test(body);
  if (CORRECTION.test(body)) found.add('correction');
  if (EXCLUSION.test(body)) found.add('exclusion');
  const tail = String(prevAssistantTail ?? '').slice(-300);
  const aiAsked = AI_QUESTION.test(tail);
  if (!isQuestion) {
    const acknowledgement = acknowledgementOnly(body);
    const report = !acknowledgement && statusReportOnly(body);
    if (!acknowledgement && (DIRECTIVE.test(body) || (SHORT_REPLY.test(body) && !report))) found.add('decision');
    if (aiAsked) found.add('answer');
  }
  return MARKER_KINDS.filter((kind) => found.has(kind));
}

// ---- 会話の記録からこのターンの人の発言を取り出す ----

// Stop の持ち時間に収めるため、会話の記録は末尾だけを読む（既定 4MB）。ファイルがそれより大きい時は、先頭の切れた行を捨てる。
export const TURN_TAIL_BYTES = 4 * 1024 * 1024;
export const TURN_TIMEOUT_MS = 3000;
// 会話の記録そのものの上限（越えたら読まない）。
export const TURN_MAX_FILE_BYTES = 512 * 1024 * 1024;

class TurnStop extends Error {
  constructor(code) { super(code); this.code = code; }
}

async function tailText(path, size, tailBytes) {
  const start = Math.max(0, size - tailBytes);
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline < 0 ? '' : text.slice(newline + 1);
    }
    return { text, partial: start > 0 };
  } finally { await handle.close(); }
}

const flat = (value) => normalizeText(value);

// 会話の記録（Claude Code の jsonl か Copilot の events.jsonl）を読み、人の発言と AI の文を順に並べる。
// 戻り値: { ok:true, entries: [{ kind:'human', id, at, text, provider, prevAssistantTail } | { kind:'assistant', text }] } か { ok:false, code }。
export async function readTurnEntries(path, { tailBytes = TURN_TAIL_BYTES, maxFileBytes = TURN_MAX_FILE_BYTES, timeoutMs = TURN_TIMEOUT_MS } = {}) {
  if (typeof path !== 'string' || !path) return { ok: false, code: 'no-transcript' };
  let info;
  try { info = await stat(path); } catch { return { ok: false, code: 'missing-transcript' }; }
  if (!info.isFile()) return { ok: false, code: 'missing-transcript' };
  if (info.size > maxFileBytes) return { ok: false, code: 'too-large' };
  const started = Date.now();
  let read;
  try { read = await tailText(path, info.size, tailBytes); } catch { return { ok: false, code: 'read-error' }; }
  const entries = [];
  let assistant = [];
  try {
    const lines = read.text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (index % 200 === 0 && Date.now() - started > timeoutMs) throw new TurnStop('timeout');
      const line = index === 0 && !read.partial ? lines[index].replace(/^﻿/u, '') : lines[index];
      if (!line.trim()) continue;
      // id の無い Copilot の行の識別子は、時刻があれば時刻から作る（末尾だけを読んだ時と全体を読んだ時で同じ識別子にし、
      // 前の会話の候補を後で照らせるようにする）。時刻も無い時は、全体なら行の番号、末尾だけなら読んだ中の位置。
      const entry = transcriptEntry(line, read.partial ? 0 : index + 1);
      if (!entry) continue;
      if (entry.kind === 'assistant') { assistant.push(entry.text); entries.push(entry); continue; }
      if (/^line-\d+$/u.test(entry.id) && (entry.at || read.partial)) entry.id = entry.at ? `at-${entry.at}` : `tail-${index}`;
      entries.push({ ...entry, prevAssistantTail: assistant.join('\n').slice(-300) });
      assistant = [];
    }
  } catch (error) {
    return { ok: false, code: error instanceof TurnStop ? error.code : 'read-error' };
  }
  return { ok: true, entries };
}

// 最後の人の発言より後の AI の文（このターンの AI の出力）。
function lastAssistantText(entries) {
  const texts = [];
  for (let index = entries.length - 1; index >= 0 && entries[index].kind === 'assistant'; index -= 1) texts.unshift(entries[index].text);
  return texts.join('\n');
}

// Stop の入力の last_assistant_message が、会話の記録の最後の AI の文と合うか。入力に無い時は確かめられないので合うとする。
export function freshTranscript(entries, lastAssistantMessage) {
  if (typeof lastAssistantMessage !== 'string' || !lastAssistantMessage.trim()) return true;
  const recorded = flat(lastAssistantText(entries));
  const wanted = flat(lastAssistantMessage).slice(-200);
  return Boolean(recorded) && (recorded.includes(wanted) || flat(lastAssistantMessage).includes(recorded.slice(-200)));
}

// このターンの人の発言。lastSeenId（前の Stop で見た最後の人の発言の識別子）が記録にあれば、その後の人の発言すべて。
// 無ければ、最後の人の発言と、その前に AI の文を挟まずに続いた人の発言。
export function turnHumans(entries, lastSeenId = null) {
  const humans = entries.filter((entry) => entry.kind === 'human');
  if (!humans.length) return [];
  if (lastSeenId) {
    const seen = humans.findIndex((entry) => entry.id === lastSeenId);
    if (seen >= 0) return humans.slice(seen + 1);
  }
  const group = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind === 'human') group.unshift(entry);
    else if (group.length) break;
  }
  return group;
}
