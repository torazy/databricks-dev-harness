// intake の答えと承認を「人が会話で言った言葉」（経路 chat）で記録する試験の前提。
// 一時の案件に合成の会話の記録を書き足し、hook が残す場所の記録を今の時刻で書いてから、
// answerIntake・approveIntake を --via chat --quote で呼ぶ。期待値（何が通り何が失敗するか）は呼ぶ側の試験のまま。
// 答えは、直前の AI の文に「Q-NN の案: 答え」の行で見せ、人が 1 回了承した形にする（答えの字面は AI の文の、問いの ID の行にある）。
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { answerIntake, approveIntake } from '../../tools/lib/intake.mjs';
import { claudeAssistant, claudeHuman, writeConversationPointer } from './human-route-fixture.mjs';

let counter = 0;
const queues = new Map();
// 同じ案件への書き足しを順に行う（並行の answer の試験でも、案と了承の組が混ざらない）。
function serial(root, action) {
  const previous = queues.get(root) ?? Promise.resolve();
  const next = previous.then(action, action);
  queues.set(root, next.catch(() => {}));
  return next;
}

export const chatTranscriptPath = (root) => join(root, '.harness/test-transcripts/intake-chat.jsonl');

// 会話の記録に、AI の文（shown。無ければ書かない）と人の発言（quote）を 1 回の書き込みで足し、場所の記録を今の時刻で書く。
export function appendHumanTurn(root, { shown, quote }) {
  return serial(root, async () => {
    const path = chatTranscriptPath(root);
    await mkdir(dirname(path), { recursive: true });
    const lines = [...(shown === undefined ? [] : [claudeAssistant(String(shown))]), claudeHuman(quote)];
    await appendFile(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    await writeConversationPointer(root, path, { provider: 'claude' });
    return { path, entryId: lines.at(-1).uuid };
  });
}

// 答えを AI の案として見せ、人が了承した会話を書き足し、answerIntake に渡す引数（--via chat --quote つき）を返す。
export async function humanAnswerOptions(root, options) {
  counter += 1;
  const quote = `はい、その案で記録してください（確認 ${counter}）。`;
  await appendHumanTurn(root, { shown: `${options.question} の案: ${options.answer}`, quote });
  return { ...options, via: 'chat', quote };
}

// 人が承認を言った会話を書き足し、approveIntake に渡す引数（--via chat --quote つき）を返す。
export async function humanApprovalOptions(root, options) {
  counter += 1;
  const quote = `この内容で承認します（確認 ${counter}）。`;
  await appendHumanTurn(root, { quote });
  return { ...options, via: 'chat', quote };
}

// 答えを AI の案として見せ、人が了承した言葉で記録する（options は answerIntake と同じ。actor は表示の名として残す）。
export async function answerAsHuman(root, options) {
  return answerIntake(root, await humanAnswerOptions(root, options));
}

// 人が会話で言った承認の言葉で承認する（options は approveIntake と同じ）。
export async function approveAsHuman(root, options) {
  return approveIntake(root, await humanApprovalOptions(root, options));
}
