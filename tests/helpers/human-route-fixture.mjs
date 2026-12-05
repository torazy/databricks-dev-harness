// 人の答えの経路の照合（tools/lib/human-route.mjs）の試験の前提。一時の案件に、合成の会話の記録と hook が残す場所の記録を書く。
// 本文は架空。行の形は実物（Claude Code の jsonl・Copilot の events.jsonl）に似せる。
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const BASE_TIME = Date.parse('2026-12-05T00:00:00.000Z');
let counter = 0;
function stamp() { counter += 1; return new Date(BASE_TIME + counter * 1000).toISOString(); }

// ---- Claude Code の行 ----
export function claudeHuman(text, extra = {}) {
  return { parentUuid: null, isSidechain: false, userType: 'external', cwd: '/tmp/project', sessionId: 'claude-session', version: '2.1.0',
    type: 'user', message: { role: 'user', content: text }, uuid: randomUUID(), timestamp: stamp(), ...extra };
}
export function claudeAssistant(text, extra = {}) {
  return { parentUuid: null, isSidechain: false, userType: 'external', sessionId: 'claude-session', type: 'assistant',
    message: { id: `msg_${counter}`, role: 'assistant', model: 'claude', content: [{ type: 'thinking', thinking: '内部の考え（照合に使わない）' }, { type: 'text', text }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo 道具の入力' } }] },
    uuid: randomUUID(), timestamp: stamp(), ...extra };
}

// ---- Copilot の行 ----
export function copilotHuman(text, extra = {}) {
  return { type: 'user.message', id: randomUUID(), timestamp: stamp(), parentId: null,
    data: { content: text, transformedContent: `${text} <system_reminder>hook の文脈</system_reminder>`, attachments: [] }, ...extra };
}
export function copilotAssistant(text, extra = {}) {
  return { type: 'assistant.message', id: randomUUID(), timestamp: stamp(), data: { messageId: `m-${counter}`, content: text, toolRequests: [] }, ...extra };
}

// turns: [{ human: "..." } | { ai: "..." } | { raw: 行のオブジェクト }]。provider: 'claude' | 'copilot'。
export function transcriptLines(provider, turns) {
  return turns.map((turn) => {
    if (turn.raw) return turn.raw;
    if (typeof turn.human === 'string') return provider === 'claude' ? claudeHuman(turn.human) : copilotHuman(turn.human);
    if (typeof turn.ai === 'string') return provider === 'claude' ? claudeAssistant(turn.ai) : copilotAssistant(turn.ai);
    throw new Error('turn には human・ai・raw のどれかが要ります');
  });
}

// 会話の記録のファイルを書く（既定は <root>/.harness/test-transcripts/<名前>）。lines は行のオブジェクトか文字列。
export async function writeTranscript(root, lines, { name = 'transcript.jsonl', path } = {}) {
  const file = path ?? join(root, '.harness/test-transcripts', name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  return file;
}

// hook が残す場所の記録を書く（形は tools/lib/human-route.mjs の recordConversationPointer と同じ）。
export async function writeConversationPointer(root, transcriptPath, { provider = 'claude', session = 'default', recordedAt = new Date() } = {}) {
  const file = join(root, '.harness/runtime/conversation', `${createHash('sha256').update(session).digest('hex')}.json`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ schemaVersion: 1, provider, transcriptPath, recordedAt: new Date(recordedAt).toISOString() }, null, 2) + '\n');
  return file;
}

// 使い方: const { lines } = await setupHumanConversation(root, [{ ai: 'Q-01 の案: A にします。' }, { human: 'はい、その案で。' }]);
// その後 intake answer --question Q-01 --via chat --quote 'はい、その案で。' が通る（場所の記録は今の時刻。10 分を過ぎると古い扱い）。
// AI の案を答えにする時は、案の行に問いの ID を添える（ID の無い行の字面は、包括の了承では答えにならない）。
// lines[i].uuid（Claude Code）か lines[i].id（Copilot）が照合で返る entryId。provider は 'claude'（既定）か 'copilot'。
export async function setupHumanConversation(root, turns, { provider = 'claude', session = 'default', recordedAt = new Date(), name } = {}) {
  const lines = transcriptLines(provider, turns);
  const transcriptPath = await writeTranscript(root, lines, { name: name ?? (provider === 'claude' ? 'claude.jsonl' : 'events.jsonl') });
  const pointerPath = await writeConversationPointer(root, transcriptPath, { provider, session, recordedAt });
  return { transcriptPath, pointerPath, lines };
}
