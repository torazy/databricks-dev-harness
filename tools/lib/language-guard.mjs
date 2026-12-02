// 回答言語の確認。最終回答が英語中心なら、終了時に1回だけ日本語での回答を促す。
// 安全の境界ではない。判定できない場合（transcriptが無い・形式が不明）は何もしない。
import { open, readFile } from 'node:fs/promises';
import { exists, pathInside, sha256, writeJson } from './shared.mjs';

// 「英語で説明されている」「英語に変換する機能」「英訳をチェック」のような説明文を指定と誤認しないよう、
// 回答・出力の言語を求める依頼の形だけを拾う。
const OTHER = '(?:英語|英文|中国語|韓国語|フランス語|ドイツ語|スペイン語)';
// 「お願いされた」「お願いした」のような受け身・過去の説明は依頼ではない。
const PLEASE = 'お願い(?!され|した|しました|していた)';
const ASK = `(?:して|してください|して下さい|してほしい|して欲しい|してね|しなさい|せよ|を${PLEASE}|で${PLEASE}|${PLEASE}|ください|下さい|を頼む|頼む)`;
const LANGUAGES = '(?:english|chinese|korean|french|german|spanish)';
const OTHER_LANGUAGE = new RegExp([
  `${OTHER}で(?:回答|返答|返信|応答|説明|出力|記述|報告|要約|レビュー|作成|翻訳)${ASK}`,
  `${OTHER}で(?:書いて|書け|答えて|返して|話して|話そう|やり取りして|${PLEASE}|頼む|よろしく)`,
  `${OTHER}で[。．!！]*$`,
  `${OTHER}(?:に|へ)(?:翻訳|訳|変換|書き換え)${ASK}`,
  `${OTHER}(?:に|へ)(?:訳して|直して)`,
  `英訳${ASK}`,
  `${OTHER}の(?:メール|文章|文面|版|回答|返信|説明)を(?:書いて|作って|用意して)`,
  String.raw`\b(?:answer|reply|respond|write|explain|summari[sz]e|translate|draft)\b[^\n]{0,60}\b(?:in|into)\s+${LANGUAGES}\b`,
  String.raw`\bin\s+english\s+(?:please|only)\b`, String.raw`\benglish\s+(?:version|translation)\s+(?:please|of)\b`,
].join('|'), 'im');
const JAPANESE_REQUEST = /日本語で(?:回答|返答|書|説明|お願い|話|要約|まとめ|報告|返|いい|良い|[。．!！]*$)|日本語に(?:戻|して|翻訳)|(?:やっぱり|やはり|もう)日本語|\b(?:in|into)\s+japanese\b/im;
// 「以降は英語で」のように、回答の言語そのものを続けて求める依頼だけを持続させる。
const STICKY = new RegExp(`(?:以降|これから|今後|ずっと)(?:は|も)?${OTHER}で(?:回答|返答|返信|応答|書|話|お願い|頼|やり取り|[。．!！]*$)|\\b(?:from\\s+now\\s+on|going\\s+forward)\\b[^\\n]{0,60}\\b(?:answer|reply|respond|write|speak)\\b[^\\n]{0,30}\\bin\\s+english\\b`, 'im');

// 「ログを英語で出力して」「UIの文言を英語にして」は作るものへの依頼で、回答の言語の指定ではない。
const FEATURE_OBJECT = new RegExp(`(?:ログ|メッセージ|エラー|文言|ラベル|表示|画面|UI|データ|ファイル|列名|項目名|コメント|変数名|関数名|README|ドキュメント|資料|出力|通知|メール本文)(?:を|は|も)${OTHER}(?:で|に|へ)`);
const ANSWER_WORD = /(?:回答|返答|返信|応答|答えて|話して|やり取り|説明して)/;
export function requestsOtherLanguage(prompt) {
  const text = String(prompt ?? '');
  return OTHER_LANGUAGE.test(text) && !(FEATURE_OBJECT.test(text) && !ANSWER_WORD.test(text));
}

// 次の発言からの言語指定を更新する。「以降は英語で回答して」は日本語へ戻す指示まで続ける。
export function nextLanguageState(previous, prompt) {
  const text = String(prompt ?? '');
  if (JAPANESE_REQUEST.test(text) && !requestsOtherLanguage(text)) return { otherLanguage: false, sticky: false };
  if (requestsOtherLanguage(text)) return { otherLanguage: true, sticky: STICKY.test(text) };
  return previous?.sticky ? { otherLanguage: true, sticky: true } : { otherLanguage: false, sticky: false };
}

// コード・引用・URL・パス・HTML・エラーやスタックトレースの行は言語判定から除く（原文のままでよいため）。
const LOG_LINE = /^\s*(?:at\s+\S|(?:[A-Z]\w*)?(?:Error|Exception|Warning)\b[:\s]|Traceback\b|File\s+"[^"]+",\s+line|npm\s+(?:ERR|WARN)|E[A-Z]{3,}:|\[\w+\]\s)/;
export function prose(text) {
  return String(text ?? '')
    .replace(/(`{3,}|~{3,})[\s\S]*?\1/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .split('\n').filter(line => !LOG_LINE.test(line)).join('\n')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(?:[A-Za-z]:)?(?:[\w.@-]*[\\/])+[\w.@-]+/g, ' ')
    .replace(/\b[a-z]+(?:[A-Z][a-z0-9]*)+\b|\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b|\b\w+_\w+\b/g, ' ')
    .replace(/<[^>\n]+>/g, ' ');
}

export function languageProfile(text) {
  const body = prose(text);
  return {
    japanese: (body.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu) || []).length,
    english: (body.match(/\b[A-Za-z][A-Za-z'’-]+\b/g) || []).length,
  };
}

// 短い回答や識別子中心の回答は対象外。日本語の文字数が英単語数を下回る時だけ英語中心とみなす。
export function englishDominant(text) {
  const { japanese, english } = languageProfile(text);
  return english >= 25 && japanese < english;
}

async function readTail(path, bytes = 512 * 1024) {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes), buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally { await handle.close(); }
}

// 会話記録の形式は2つ。Claude Code: 行の type が user/assistant で、本文は message.content（文字列か text ブロックの配列）。
// GitHub Copilot CLI（events.jsonl）: 利用者の依頼は user.message、道具の結果は tool.execution_complete、回答は assistant.message の data.content。
// Copilot の assistant.reasoning などはどちらの役割でもないので読まない。
function entryRole(entry) {
  const type = entry?.type;
  if (type === 'user.message' || type === 'tool.execution_complete') return 'user';
  if (type === 'assistant.message') return 'assistant';
  return entry?.message?.role ?? entry?.role ?? type;
}
function entryTexts(entry) {
  if (entry?.type === 'assistant.message') {
    const text = entry?.data?.content;
    return typeof text === 'string' && text.trim() ? [text] : [];
  }
  const content = entry?.message?.content ?? entry?.content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text);
}

// 最後の利用者メッセージ（ツール結果を含む）より後のassistantの文章を返す。
export async function lastAssistantText(input) {
  if (typeof input?.last_assistant_message === 'string') return input.last_assistant_message;
  const path = input?.transcript_path ?? input?.transcriptPath;
  if (typeof path !== 'string' || !path || !await exists(path)) return null;
  const lines = (await readTail(path)).split('\n'), texts = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    let entry;
    try { entry = JSON.parse(lines[index]); } catch { continue; }
    const role = entryRole(entry);
    if (role === 'user') break;
    if (role === 'assistant') texts.unshift(...entryTexts(entry));
  }
  return texts.length ? texts.join('\n') : null;
}

function stateFile(root, input) {
  const id = input?.session_id ?? input?.sessionId;
  const key = typeof id === 'string' && id.trim() && id.length <= 512 ? sha256(id) : 'default';
  return pathInside(root, `.harness/runtime/language/${key}.json`);
}

// UserPromptSubmitで呼ぶ。発言本文は保存せず、言語指定の有無だけを残す。
export async function rememberPromptLanguage(root, input) {
  const file = stateFile(root, input);
  let previous = null;
  if (await exists(file)) { try { previous = JSON.parse(await readFile(file, 'utf8')); } catch { previous = null; } }
  const prompt = input?.prompt ?? input?.initialPrompt ?? input?.initial_prompt ?? '';
  await writeJson(file, { schemaVersion: 1, ...nextLanguageState(previous, prompt) });
}

export const LANGUAGE_REASON = '直前の回答は英語が中心でした。このリポジトリでは、回答・進捗・質問・レビューを日本語で書きます（コード・コマンド・パス・ログ・引用は原文のまま）。同じ内容を日本語で簡潔に回答し直してください。利用者が英語などを明示的に指定していた場合は、その旨を一言添えて終了して構いません。';

// Stopで呼ぶ。日本語で回答し直すべきなら理由、それ以外はnull。継続中（stop_hook_active）は判定しない。
export async function languageStopReason(root, input) {
  if (input?.stop_hook_active || input?.stopHookActive) return null;
  const file = stateFile(root, input);
  if (await exists(file)) {
    try { if (JSON.parse(await readFile(file, 'utf8')).otherLanguage) return null; } catch { /* 判定不能なら通常どおり */ }
  }
  const text = await lastAssistantText(input);
  return text && englishDominant(text) ? LANGUAGE_REASON : null;
}
