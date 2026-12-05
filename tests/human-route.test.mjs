import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AUTONOMOUS_ENV_KEYS, HUMAN_ROUTES, recordConversationPointer, reverifyHumanQuote, verifyHumanQuote } from '../tools/lib/human-route.mjs';
import { claudeAssistant, claudeHuman, copilotAssistant, copilotHuman, setupHumanConversation, writeConversationPointer, writeTranscript } from './helpers/human-route-fixture.mjs';

const ENV = {}; // 駆動役・ループの環境変数が無い会話
const sha = (value) => createHash('sha256').update(value).digest('hex');

async function project(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-human-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function conversation(t, lines, options = {}) {
  const root = await project(t);
  const transcriptPath = await writeTranscript(root, lines, { name: options.name ?? 'c.jsonl' });
  await writeConversationPointer(root, transcriptPath, { provider: options.provider ?? 'claude', recordedAt: options.recordedAt ?? new Date() });
  return { root, transcriptPath };
}
const verify = (root, quote, extra = {}) => verifyHumanQuote(root, { quote, env: ENV, ...extra });

test('経路の語と駆動役の環境変数の名を公開する', () => {
  assert.deepEqual([...HUMAN_ROUTES], ['chat', 'board', 'screen', 'agent']);
  assert.ok(Object.isFrozen(HUMAN_ROUTES));
  for (const key of ['HARNESS_LOOP_ID', 'HARNESS_DRIVE_ID', 'HARNESS_DRIVE_TASK', 'HARNESS_DRIVE_REVIEW']) assert.ok(AUTONOMOUS_ENV_KEYS.includes(key), key);
  assert.ok(!AUTONOMOUS_ENV_KEYS.includes('HARNESS_SESSION_ID'), '人も会話で使う HARNESS_SESSION_ID は数えない');
});

test('AC-02: Claude Code の記録で、人の発言にある原文は通り、識別子・時刻・sha256 が返る', async (t) => {
  const human = claudeHuman('目的は月次の売上の確認です。担当は営業部にします。');
  const { root, transcriptPath } = await conversation(t, [claudeAssistant('目的を教えてください。'), human]);
  const result = await verify(root, '目的は月次の売上の確認です。担当は営業部にします。');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.provider, 'claude');
  assert.equal(result.entryId, human.uuid);
  assert.equal(result.entryAt, human.timestamp);
  assert.equal(result.quoteSha256, sha('目的は月次の売上の確認です。担当は営業部にします。'));
  assert.equal(result.transcriptSha256, sha(transcriptPath));
  assert.equal(result.quoteKind, 'full');
  assert.ok(!JSON.stringify(result).includes(transcriptPath), 'パスそのものは返さない');
  const missing = await verify(root, '目的は年次の在庫の確認です。');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'quote-not-found');
  assert.match(missing.reason, /人の発言に見つかりません/);
  assert.ok(missing.next);
});

test('AC-02: Copilot の記録（events.jsonl）でも、人の発言にある原文は通り、差し込みは除く', async (t) => {
  const human = copilotHuman('利用者は経理の担当者です。 <system_reminder>hook の文脈の差し込み</system_reminder>');
  const { root, transcriptPath } = await conversation(t, [
    { type: 'session.start', id: 's1', timestamp: '2026-12-05T00:00:00.000Z', data: { sessionId: 's' } },
    copilotAssistant('利用者は誰ですか。'), human,
    { type: 'tool.execution_complete', id: 't1', timestamp: '2026-12-05T00:00:09.000Z', data: { toolCallId: '1', success: true, result: { content: '道具の結果の文。' } } },
  ], { provider: 'copilot', name: 'events.jsonl' });
  const result = await verify(root, '利用者は経理の担当者です。');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.provider, 'copilot');
  assert.equal(result.entryId, human.id);
  assert.equal(result.entryAt, human.timestamp);
  assert.equal(result.transcriptSha256, sha(transcriptPath));
  for (const quote of ['hook の文脈の差し込み', '道具の結果の文。', '利用者は誰ですか。']) {
    const failed = await verify(root, quote);
    assert.equal(failed.ok, false, quote);
    assert.equal(failed.code, 'quote-not-found', quote);
  }
});

test('AC-02: Copilot の行に id が無い時は行の番号から識別子を作る', async (t) => {
  const human = copilotHuman('はい、それで進めてください。');
  delete human.id;
  const { root } = await conversation(t, [copilotAssistant('案です。'), human], { provider: 'copilot' });
  const result = await verify(root, 'はい、それで進めてください。');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.entryId, 'line-2');
});

test('AC-03: 人の発言でない所にだけある原文は失敗する（Claude Code の形）', async (t) => {
  const secret = '目的は売上の確認です。';
  const cases = {
    'AI の文': claudeAssistant(secret),
    '道具の結果': claudeHuman([{ type: 'tool_result', tool_use_id: 'toolu_1', content: secret }]),
    '道具の結果の行に添えた text': { ...claudeHuman([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }, { type: 'text', text: secret }]) },
    '要約（isCompactSummary）': claudeHuman(`This session is being continued. ${secret}`, { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    '背景の作業の知らせ': claudeHuman(`<task-notification><task-id>a1</task-id><summary>${secret}</summary></task-notification>`),
    '/ のコマンドの出力': claudeHuman(`<local-command-stdout>${secret}</local-command-stdout>`),
    '/ のコマンドの名と引数': claudeHuman(`<command-name>/review</command-name><command-message>review</command-message><command-args>${secret}</command-args>`),
    '! のシェル': claudeHuman(`<bash-input>echo</bash-input><bash-stdout>${secret}</bash-stdout><bash-stderr></bash-stderr>`),
    'IDE の選択範囲': claudeHuman([{ type: 'text', text: `<ide_selection>The user selected the lines 1 to 2 from x.md:\n${secret}</ide_selection>` }]),
    'IDE の開いたファイル（閉じタグ無し）': claudeHuman([{ type: 'text', text: `<ide_opened_file>The user opened x.md ${secret}` }]),
    'サブエージェントの依頼文（isSidechain）': claudeHuman(secret, { isSidechain: true }),
    'isMeta の行': claudeHuman(secret, { isMeta: true }),
    'hook の差し込み（system-reminder）': claudeHuman([{ type: 'text', text: `<system-reminder>${secret}</system-reminder>` }]),
    'hook の差し込み（system_reminder）': claudeHuman(`<system_reminder>${secret}</system_reminder>`),
    'origin が human でない行': claudeHuman(secret, { origin: { kind: 'task-notification' } }),
    'origin が値でない行': claudeHuman(secret, { origin: null }),
    'role が user でない行': claudeHuman(secret, { message: { role: 'system', content: secret } }),
    'uuid の無い行': (() => { const line = claudeHuman(secret); delete line.uuid; return line; })(),
    '知らない形の行（system）': { type: 'system', subtype: 'informational', content: secret, uuid: 'sys-1', timestamp: '2026-12-05T00:00:00.000Z' },
    '知らない形の行（attachment）': { type: 'attachment', attachment: { type: 'text', content: secret }, uuid: 'att-1' },
    '知らない形の行（summary）': { type: 'summary', summary: secret, leafUuid: 'x' },
    '知らない形の行（content が数値）': { type: 'user', message: { role: 'user', content: 1 }, uuid: 'n-1', text: secret },
  };
  for (const [label, line] of Object.entries(cases)) {
    const { root } = await conversation(t, [claudeHuman('こんにちは。'), line]);
    const result = await verify(root, secret);
    assert.equal(result.ok, false, label);
    assert.equal(result.code, 'quote-not-found', `${label}: ${JSON.stringify(result)}`);
  }
  // 対照: origin が human の行と、差し込みの外の人の文は通る。
  const { root } = await conversation(t, [claudeHuman(`<system-reminder>文脈</system-reminder>${secret}`, { origin: { kind: 'human' } })]);
  assert.equal((await verify(root, secret)).ok, true);
});

test('AC-03: 人の発言でない所にだけある原文は失敗する（Copilot の形）', async (t) => {
  const secret = '目的は売上の確認です。';
  const cases = {
    'AI の文': copilotAssistant(secret),
    '道具の結果': { type: 'tool.execution_complete', id: 't', timestamp: '2026-12-05T00:00:01.000Z', data: { toolCallId: '1', success: true, result: { content: secret } } },
    '推論': { type: 'assistant.reasoning', id: 'r', data: { content: secret } },
    'hook の差し込み': copilotHuman(`<system_reminder>${secret}</system_reminder>`),
    '差し込み済みの本文だけ': { ...copilotHuman('依頼'), data: { content: '依頼', transformedContent: secret } },
    '本文が文字列でない': { type: 'user.message', id: 'u', data: { content: [{ type: 'text', text: secret }] } },
    '知らない形の行': { type: 'user.prompt', id: 'x', data: { content: secret } },
  };
  for (const [label, line] of Object.entries(cases)) {
    const { root } = await conversation(t, [copilotHuman('こんにちは。'), line], { provider: 'copilot' });
    const result = await verify(root, secret);
    assert.equal(result.ok, false, label);
    assert.equal(result.code, 'quote-not-found', `${label}: ${JSON.stringify(result)}`);
  }
});

test('AC-04: 1 字・文の一部は失敗し、全文・文 1 つ全体は通る（正規化の後）', async (t) => {
  const { root } = await conversation(t, [claudeHuman('目的は月次の売上の確認です。\n担当は営業部にします！ 期限は来月末？')]);
  for (const quote of ['目', '月次の売上', '目的は月次の売上の確認', '担当は営業部']) {
    const result = await verify(root, quote);
    assert.equal(result.code, 'quote-partial', quote);
    assert.match(result.reason, /一部/);
  }
  for (const [quote, kind] of [
    ['目的は月次の売上の確認です。 担当は営業部にします! 期限は来月末?', 'full'],
    ['目的は月次の売上の確認です。', 'sentence'], ['目的は月次の売上の確認です', 'sentence'],
    ['担当は営業部にします！', 'sentence'], ['期限は来月末', 'sentence'], ['  ｍｏｎｔｈｌｙ', null],
  ]) {
    const result = await verify(root, quote);
    if (kind === null) { assert.equal(result.code, 'quote-not-found', quote); continue; }
    assert.equal(result.ok, true, `${quote}: ${JSON.stringify(result)}`);
    assert.equal(result.quoteKind, kind, quote);
  }
  // 全角・半角の違い（NFKC）と空白の違いは同じとみなす。
  const { root: wide } = await conversation(t, [claudeHuman('ＡＰＩ　は  v2 を使う。')]);
  assert.equal((await verify(wide, 'API は v2 を使う。')).ok, true);
  for (const quote of ['', '   ', '。']) assert.equal((await verify(root, quote)).code, 'invalid-quote', JSON.stringify(quote));
});

test('AC-04: 同じ原文の人の発言が複数ある時は最も新しい物を使う', async (t) => {
  const older = claudeHuman('はい。'), newer = claudeHuman('はい。');
  const { root } = await conversation(t, [claudeAssistant('Q-01 の案: 案 A'), older, claudeAssistant('Q-01 の案: 案 B'), newer]);
  const result = await verify(root, 'はい。', { answer: '案 B', questionId: 'Q-01' });
  assert.equal(result.entryId, newer.uuid);
  assert.equal((await verify(root, 'はい。', { answer: '案 A', questionId: 'Q-01' })).code, 'answer-not-shown');
});

for (const provider of ['claude', 'copilot']) {
  test(`AC-05: 答えの字面は人の発言か直前の AI の出力に要る（${provider}）`, async (t) => {
    const human = provider === 'claude' ? claudeHuman : copilotHuman;
    const ai = provider === 'claude' ? claudeAssistant : copilotAssistant;
    const { root } = await conversation(t, [
      human('依頼です。'),
      ai('2 往復前の案: 目的は在庫の確認。'),
      human('少し考えます。'),
      ai('次の案をまとめて見せます。Q-01 目的は売上の月次確認。'),
      { type: provider === 'claude' ? 'user' : 'tool.execution_complete', ...(provider === 'claude' ? { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '道具の結果' }] }, uuid: 'tr' } : { id: 'tc', data: { success: true } }) },
      ai('Q-02 利用者は経理の担当者。Q-03 期限は来月末。'),
      human('この 3 つの案で了承します。期限だけ再来月末にしてください。'),
    ], { provider });
    const quote = 'この 3 つの案で了承します。';
    for (const [questionId, answer] of [['Q-01', '目的は売上の月次確認'], ['Q-02', '利用者は経理の担当者'], ['Q-03', '期限は来月末'], ['Q-03', '期限だけ再来月末']]) {
      const result = await verify(root, quote, { answer, questionId });
      assert.equal(result.ok, true, `${answer}: ${JSON.stringify(result)}`);
    }
    assert.equal((await verify(root, quote, { answer: '期限だけ再来月末' })).answerSource, 'human');
    assert.equal((await verify(root, quote, { answer: '利用者は経理の担当者', questionId: 'Q-02' })).answerSource, 'assistant');
    for (const [questionId, answer] of [['Q-01', '目的は在庫の確認'], ['Q-04', '人に見せていない要約'], ['Q-01', '']]) {
      const result = await verify(root, quote, { answer, questionId });
      assert.equal(result.code, 'answer-not-shown', answer);
      assert.ok(result.next);
    }
    assert.equal((await verify(root, quote)).answerSource, null, 'answer を渡さない時は見ない');
  });
}

test('AC-06: 場所が無い・10 分より古い・ファイルが無い・上限を越える時は理由と次の手を出して失敗する', async (t) => {
  const root = await project(t);
  const noPointer = await verify(root, 'はい。');
  assert.equal(noPointer.code, 'no-pointer');
  assert.ok(noPointer.reason && noPointer.next);

  const now = new Date('2026-12-05T10:00:00.000Z');
  const transcriptPath = await writeTranscript(root, [claudeAssistant('案'), claudeHuman('はい。')]);
  await writeConversationPointer(root, transcriptPath, { recordedAt: new Date(now.getTime() - 11 * 60 * 1000) });
  const stale = await verify(root, 'はい。', { now });
  assert.equal(stale.code, 'stale-pointer');
  assert.ok(stale.next);
  // 10 分以内なら通る。最も新しい 1 件だけを見る（古い会話の記録は使わない）。
  await writeConversationPointer(root, transcriptPath, { recordedAt: new Date(now.getTime() - 9 * 60 * 1000) });
  assert.equal((await verify(root, 'はい。', { now })).ok, true);
  const other = await writeTranscript(root, [claudeHuman('別の会話の発言。')], { name: 'other.jsonl' });
  await writeConversationPointer(root, other, { session: 'other', recordedAt: new Date(now.getTime() - 60 * 1000) });
  assert.equal((await verify(root, 'はい。', { now })).code, 'quote-not-found');
  assert.equal((await verify(root, '別の会話の発言。', { now })).ok, true);

  await writeConversationPointer(root, join(root, 'missing.jsonl'), { session: 'gone', recordedAt: now });
  const missing = await verify(root, 'はい。', { now });
  assert.equal(missing.code, 'missing-transcript');
  assert.ok(missing.next);

  await writeConversationPointer(root, transcriptPath, { session: 'gone', recordedAt: now });
  const large = await verify(root, 'はい。', { now, limits: { maxBytes: 10 } });
  assert.equal(large.code, 'too-large');
  assert.ok(large.next);
  const slow = await verify(root, 'はい。', { now, limits: { timeoutMs: 0 } });
  assert.equal(slow.code, 'timeout');
  assert.ok(slow.next);
  assert.equal((await verify(root, 'はい。', { now })).ok, true);
});

test('AC-06: 既定の上限は 256MB と 15 秒、場所の有効は 10 分', async () => {
  const module = await import('../tools/lib/human-route.mjs');
  assert.equal(module.TRANSCRIPT_MAX_BYTES, 256 * 1024 * 1024);
  assert.equal(module.TRANSCRIPT_TIMEOUT_MS, 15_000);
  assert.equal(module.POINTER_MAX_AGE_MS, 10 * 60 * 1000);
});

test('AC-07: 駆動役・ループの環境変数がある時は verify も reverify も autonomous で失敗する', async (t) => {
  const human = claudeHuman('はい。');
  const { root } = await conversation(t, [claudeAssistant('案'), human]);
  assert.equal((await verify(root, 'はい。')).ok, true);
  for (const key of AUTONOMOUS_ENV_KEYS) {
    const env = { [key]: 'drive-1' };
    const first = await verifyHumanQuote(root, { quote: 'はい。', env });
    assert.equal(first.code, 'autonomous', key);
    assert.ok(first.reason.includes(key) && first.next, key);
    assert.equal((await reverifyHumanQuote(root, { entryId: human.uuid, quote: 'はい。', env })).code, 'autonomous', key);
  }
  assert.equal((await verifyHumanQuote(root, { quote: 'はい。', env: { HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: 'S-1' } })).ok, true, '空の値と作業記録の ID は自律の印にしない');
});

test('reverify: 同じ識別子の人の発言が今の記録にあれば通り、無ければ not-reverifiable', async (t) => {
  const human = claudeHuman('目的は売上の確認です。');
  const { root, transcriptPath } = await conversation(t, [claudeAssistant('案: 目的は売上の確認'), human]);
  const recorded = await verify(root, '目的は売上の確認です。', { answer: '目的は売上の確認' });
  assert.equal(recorded.ok, true);
  const again = await reverifyHumanQuote(root, { entryId: recorded.entryId, quote: '目的は売上の確認です。', answer: '目的は売上の確認', env: ENV });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.entryId, human.uuid);
  for (const [label, record, cause] of [
    ['識別子が無い', { entryId: 'not-in-transcript', quote: '目的は売上の確認です。' }, 'entry-not-found'],
    ['原文が合わない', { entryId: human.uuid, quote: '目的は在庫の確認です。' }, 'quote-mismatch'],
    ['答えが見せた文に無い', { entryId: human.uuid, quote: '目的は売上の確認です。', answer: '人が言っていない答え' }, 'answer-not-shown'],
  ]) {
    const result = await reverifyHumanQuote(root, { ...record, env: ENV });
    assert.equal(result.code, 'not-reverifiable', label);
    assert.equal(result.cause, cause, label);
    assert.match(result.next, /案として人に見せ/);
  }
  // 会話の記録が消えた時・別の会話に移った時も照らし直せない。
  await rm(transcriptPath);
  const gone = await reverifyHumanQuote(root, { entryId: human.uuid, quote: '目的は売上の確認です。', env: ENV });
  assert.equal(gone.code, 'not-reverifiable');
  assert.equal(gone.cause, 'missing-transcript');
  const next = await writeTranscript(root, [claudeHuman('目的は売上の確認です。')], { name: 'next.jsonl' });
  await writeConversationPointer(root, next, { session: 'next', recordedAt: new Date(Date.now() + 1000) });
  const moved = await reverifyHumanQuote(root, { entryId: human.uuid, quote: '目的は売上の確認です。', env: ENV });
  assert.equal(moved.code, 'not-reverifiable');
  assert.equal(moved.cause, 'entry-not-found');
});

test('reverify: 答えの時の会話の記録の識別（transcriptSha256）があれば、その記録を指す場所を年齢を問わず選ぶ', async (t) => {
  const now = new Date('2026-12-05T10:00:00.000Z');
  const human = claudeHuman('目的は売上の確認です。');
  const { root, transcriptPath } = await conversation(t, [claudeAssistant('案: 目的は売上の確認'), human], { recordedAt: new Date(now.getTime() - 30 * 60 * 1000) });
  const record = { entryId: human.uuid, quote: '目的は売上の確認です。', answer: '目的は売上の確認', env: ENV, now };
  // 識別が合えば、30 分前の場所でも通る。新しい別の会話の場所があっても、答えた会話の記録を選ぶ。
  const other = await writeTranscript(root, [claudeHuman('別の会話の発言。')], { name: 'other.jsonl' });
  await writeConversationPointer(root, other, { session: 'other', recordedAt: new Date(now.getTime() - 60 * 1000) });
  const recorded = await reverifyHumanQuote(root, { ...record, transcriptSha256: sha(transcriptPath) });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(recorded.transcriptSha256, sha(transcriptPath));
  // 識別が無い（古い答え）は今までどおり最も新しい場所（別の会話）で照らすので、識別子の発言が無い。
  assert.equal((await reverifyHumanQuote(root, record)).cause, 'entry-not-found');
  // 識別に合う場所が無い・識別の形が違う・記録のファイルが無い時は断る。
  const missing = await reverifyHumanQuote(root, { ...record, transcriptSha256: sha('別の記録') });
  assert.equal(missing.code, 'not-reverifiable');
  assert.equal(missing.cause, 'answer-conversation-missing');
  assert.match(missing.causeReason, /答えを記録した会話の記録の場所が見つかりません/);
  assert.equal((await reverifyHumanQuote(root, { ...record, transcriptSha256: 'x' })).cause, 'invalid-record');
  await rm(transcriptPath);
  assert.equal((await reverifyHumanQuote(root, { ...record, transcriptSha256: sha(transcriptPath) })).cause, 'missing-transcript');
  // 新しい人の言葉の照合（verify）は今までどおり 10 分以内の最も新しい場所だけを見る。
  assert.equal((await verify(root, '目的は売上の確認です。', { now })).code, 'quote-not-found');
});

test('recordConversationPointer は書き込みを 1 回だけ試み、失敗は捨てて一時ファイルを残さない', async (t) => {
  const root = await project(t);
  const { readdir } = await import('node:fs/promises');
  let calls = 0;
  const busy = async () => { calls += 1; throw Object.assign(new Error('使用中'), { code: 'EBUSY' }); };
  await recordConversationPointer(root, { session_id: 's-busy', transcript_path: join(root, 't.jsonl') }, { rename: busy });
  assert.equal(calls, 1, 'Windows の使用中でも再試行しない');
  assert.deepEqual(await readdir(join(root, '.harness/runtime/conversation')), [], '一時ファイルも場所の記録も残さない');
});

test('recordConversationPointer は場所と時刻だけを書き、本文を残さず、例外を投げない', async (t) => {
  const root = await project(t);
  const { readFile, readdir } = await import('node:fs/promises');
  await recordConversationPointer(root, { session_id: 's-1', transcript_path: join(root, 't.jsonl'), prompt: '人の秘密の依頼文' });
  await recordConversationPointer(root, { sessionId: 's-2', transcriptPath: join(root, 'events.jsonl'), prompt: '人の秘密の依頼文' });
  const directory = join(root, '.harness/runtime/conversation');
  const names = (await readdir(directory)).sort();
  assert.deepEqual(names, [`${sha('s-1')}.json`, `${sha('s-2')}.json`].sort());
  const claude = JSON.parse(await readFile(join(directory, `${sha('s-1')}.json`), 'utf8'));
  assert.deepEqual(Object.keys(claude).sort(), ['provider', 'recordedAt', 'schemaVersion', 'transcriptPath']);
  assert.equal(claude.provider, 'claude');
  assert.equal(JSON.parse(await readFile(join(directory, `${sha('s-2')}.json`), 'utf8')).provider, 'copilot');
  for (const name of names) assert.ok(!(await readFile(join(directory, name), 'utf8')).includes('秘密'));
  // 会話の識別子が無ければ "default"。パスが無い・文字列でない時は何もしない。
  await recordConversationPointer(root, { transcript_path: join(root, 'd.jsonl') });
  assert.ok((await readdir(directory)).includes(`${sha('default')}.json`));
  const before = (await readdir(directory)).length;
  for (const input of [null, 'x', {}, { transcript_path: 1 }, { transcriptPath: '' }, { transcript_path: 'a\nb' }]) await recordConversationPointer(root, input);
  assert.equal((await readdir(directory)).length, before);
  // 書けない場所（root がファイル）でも投げない。
  const file = join(root, 'not-a-directory');
  await writeFile(file, 'x');
  await recordConversationPointer(file, { transcript_path: 'x.jsonl' });
});

// (A): 人の答えが番号付きの行の時（実モデルの評価の h5・h2 の形）。
test('AC-04: 番号付きの行の人の答えは、印を外した行全体・印を外した文 1 つ・印つきの行全体で通り、文の一部・行をまたぐ引用は partial', async (t) => {
  const answerTurn = claudeHuman('1. 足りない物があります。締めの操作は経理がします。\n2. パソコンのブラウザーだけで使います。倉庫でもタブレットやスマートフォンは使いません。');
  const { root } = await conversation(t, [
    claudeHuman('依頼です。'),
    claudeAssistant('Q-01 から Q-02 を教えてください。'),
    claudeHuman('少し待ってください。'),
    claudeAssistant('Q-02 の端末は何ですか。'),
    answerTurn,
    claudeAssistant('要件をまとめました。この要件で進めてよろしいでしょうか。'),
    claudeHuman('承認します。この要件で進めてください。'),
  ]);
  for (const [quote, kind] of [
    ['パソコンのブラウザーだけで使います。倉庫でもタブレットやスマートフォンは使いません。', 'line'],
    ['パソコンのブラウザーだけで使います。', 'sentence'],
    ['2. パソコンのブラウザーだけで使います。倉庫でもタブレットやスマートフォンは使いません。', 'line'],
    ['足りない物があります。締めの操作は経理がします', 'line'],
  ]) {
    const result = await verify(root, quote);
    assert.equal(result.ok, true, `${quote}: ${JSON.stringify(result)}`);
    assert.equal(result.quoteKind, kind, quote);
    assert.equal(result.entryId, answerTurn.uuid, `照合した発言は往復 3 の物: ${quote}`);
  }
  for (const quote of ['ブラウザーだけで使います。', '締めの操作は経理がします。2. パソコンのブラウザーだけで使います。', '締めの操作は経理がします。パソコンのブラウザーだけで使います。']) {
    const result = await verify(root, quote);
    assert.equal(result.ok, false, quote);
    assert.equal(result.code, 'quote-partial', `${quote}: ${JSON.stringify(result)}`);
    assert.match(result.next, /1 行（箇条の 1 項目）全体/);
  }
  // h2 の形: 印つきの行全体と、印を外した文 1 つも通る。
  const { root: h2 } = await conversation(t, [
    claudeAssistant('Q-03 誰が使いますか。'),
    claudeHuman('1. 画面を使うのは社内の受注担当・倉庫・経理です。役割ごとにできることを分けます。\n2. 期限は来月末です。'),
  ]);
  for (const [quote, kind] of [
    ['1. 画面を使うのは社内の受注担当・倉庫・経理です。役割ごとにできることを分けます。', 'line'],
    ['画面を使うのは社内の受注担当・倉庫・経理です。役割ごとにできることを分けます。', 'line'],
    ['画面を使うのは社内の受注担当・倉庫・経理です。', 'sentence'],
    ['役割ごとにできることを分けます。', 'sentence'],
  ]) {
    const result = await verify(h2, quote);
    assert.equal(result.ok, true, `${quote}: ${JSON.stringify(result)}`);
    assert.equal(result.quoteKind, kind, quote);
  }
  assert.equal((await verify(h2, '社内の受注担当・倉庫・経理です。')).code, 'quote-partial');
});

test('AC-04: 箇条の印（- ・ (1) ① 1) （1） 1．）は 1 件ずつ外して照らし、数字の続く 1.5 や空白の無い - は印にしない', async (t) => {
  const body = '端末はパソコンだけです。倉庫ではタブレットを使いません。';
  for (const mark of ['- ', '* ', '+ ', '・', '• ', '(1) ', '（1）', '① ', '⑳', '1) ', '1）', '1．', '１. ', '  - ']) {
    const { root } = await conversation(t, [claudeAssistant('Q-01 端末は何ですか。'), claudeHuman(`前置きの行です。\n${mark}${body}`)]);
    const bare = await verify(root, body);
    assert.equal(bare.ok, true, `印 ${JSON.stringify(mark)}: ${JSON.stringify(bare)}`);
    assert.equal(bare.quoteKind, 'line', mark);
    assert.equal((await verify(root, '端末はパソコンだけです。')).quoteKind, 'sentence', mark);
    assert.equal((await verify(root, `${mark}${body}`)).ok, true, `印つき ${JSON.stringify(mark)}`);
    assert.equal((await verify(root, 'パソコンだけです。')).code, 'quote-partial', mark);
  }
  // 印でない物は外さない: 1.5 倍の「1.」、空白の無い「-5」。
  for (const [text, quote] of [['1.5 倍にします。在庫は毎日見ます。', '5 倍にします。在庫は毎日見ます。'], ['-5 度で保管します。冷凍庫を使います。', '5 度で保管します。冷凍庫を使います。']]) {
    const { root } = await conversation(t, [claudeHuman(`前置きの行です。\n${text}`)]);
    assert.equal((await verify(root, quote)).code, 'quote-partial', quote);
    assert.equal((await verify(root, text)).quoteKind, 'line', text);
  }
});

// (B): 包括の了承で、問いの ID の無い AI の文・問いの文を答えにしない（評価の h5・h2 の Q-20、h3 の Q-04 の形）。
test('AC-05: 問いの ID の無い AI の文と、AI の問いの文は、包括の了承（承認します。）で答えにならない', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant('要件をまとめました。\n利用する端末はパソコンのブラウザーだけにします。\nワークスペースだけは未定のまま、この要件で進めてよろしいでしょうか。'),
    claudeHuman('承認します。'),
  ]);
  for (const [questionId, answer] of [['Q-20', 'パソコンのブラウザーだけにします。'], ['Q-04', 'ワークスペースだけは未定のまま、この要件で進めてよろしいでしょうか。']]) {
    const result = await verify(root, '承認します。', { answer, questionId });
    assert.equal(result.ok, false, answer);
    assert.equal(result.code, 'answer-not-shown', `${answer}: ${JSON.stringify(result)}`);
    assert.match(result.next, /1 行ずつ「Q-20 の案: 答えの文」の形/);
    assert.match(result.next, /問いの文そのものは答えになりません/);
  }
});

test('AC-05: 「Q-NN の案:」の行で示した案は 1 回の了承でそれぞれ記録でき、ID が違う・ID が無い時は断る', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant('答えの案です。\nQ-20 の案: パソコンのブラウザーだけにします。\n- Q-04 の案: 配備の前にワークスペースを確かめる。'),
    claudeHuman('承認します。'),
  ]);
  for (const [questionId, answer] of [['Q-20', 'パソコンのブラウザーだけにします。'], ['Q-04', '配備の前にワークスペースを確かめる。'], ['q-20', 'パソコンのブラウザーだけにします']]) {
    const result = await verify(root, '承認します。', { answer, questionId });
    assert.equal(result.ok, true, `${questionId}: ${JSON.stringify(result)}`);
    assert.equal(result.answerSource, 'assistant');
  }
  for (const questionId of ['Q-200', 'Q-2', 'Q-21', 'XQ-20', 'Q-20-1', undefined, '', 'Q-20.*', 42]) {
    const result = await verify(root, '承認します。', { answer: 'パソコンのブラウザーだけにします。', questionId });
    assert.equal(result.code, 'answer-not-shown', `${String(questionId)}: ${JSON.stringify(result)}`);
  }
  // 別の問いの行の答えは、その問いの ID の行に無いので断る。
  assert.equal((await verify(root, '承認します。', { answer: '配備の前にワークスペースを確かめる。', questionId: 'Q-20' })).code, 'answer-not-shown');
  // 前後の ID に似た字（XQ-20・Q-200）だけの行は、Q-20 の行に数えない。
  const { root: similar } = await conversation(t, [claudeAssistant('XQ-20 の案: 端末はパソコンだけ。\nQ-200 の案: 端末はパソコンだけ。'), claudeHuman('承認します。')]);
  assert.equal((await verify(similar, '承認します。', { answer: '端末はパソコンだけ', questionId: 'Q-20' })).code, 'answer-not-shown');
});

test('AC-05: 問いの ID の行にある問いの形の文と、問いの文そのもの（全体か 1 区切りの全体）の答えは断る', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant('Q-04 の案: この要件で進めてよろしいでしょうか。\nQ-20 の案: パソコンのブラウザーだけ\nQ-05 の案: 経理か営業か\nQ-06 の案: 費用の上限は？\nQ-08 の案: 端末の条件を決めます。パソコンのブラウザーだけ、タブレットは使いません。'),
    claudeHuman('承認します。'),
  ]);
  for (const [questionId, answer] of [['Q-04', 'この要件で進めてよろしいでしょうか。'], ['Q-04', 'この要件で進めてよろしいでしょうか'], ['Q-05', '経理か営業か'], ['Q-06', '費用の上限は？'], ['Q-06', '費用の上限は?']]) {
    assert.equal((await verify(root, '承認します。', { answer, questionId })).code, 'answer-not-shown', answer);
  }
  // 問いの文の 1 区切り（。、？ で区切った 1 つ）の全体と、問いの文の全体は答えにならない。
  const questionText = '端末の条件を決めます。パソコンのブラウザーだけ、タブレットは使いません。どれにしますか。';
  for (const [questionId, answer] of [['Q-20', 'パソコンのブラウザーだけ'], ['Q-08', '端末の条件を決めます。'], ['Q-08', '端末の条件を決めます。パソコンのブラウザーだけ、タブレットは使いません。']]) {
    const asked = questionId === 'Q-08' ? '端末の条件を決めます。パソコンのブラウザーだけ、タブレットは使いません。' : questionText;
    assert.equal((await verify(root, '承認します。', { answer, questionId, questionText: asked })).code, 'answer-not-shown', answer);
  }
  // 対照: 問いの文を渡さなければ、問いの形でない案は通る。
  assert.equal((await verify(root, '承認します。', { answer: 'パソコンのブラウザーだけ', questionId: 'Q-20' })).answerSource, 'assistant');
  // 対照: 区切りの全体でない答え（選択肢の一つ）は、問いの文に字が含まれていても通る。
  assert.equal((await verify(root, '承認します。', { answer: 'パソコンのブラウザーだけ', questionId: 'Q-20', questionText: '利用する端末は何ですか。パソコンのブラウザーだけですか。' })).answerSource, 'assistant');
});

test('AC-05: 標準の問い（選択肢の形）への自然な答えは「Q-NN の案:」の行から通り、問いの文の 1 区切りの全体は断る', async (t) => {
  const q05 = '学習・試作か業務利用か。使ってよい環境と費用の上限は何ですか。';
  const q22 = '業務の操作に合うデータの置き場所（分析用のテーブル、Lakebaseの同期テーブル、LakebaseでのCRUD）と、その根拠・確かめ方。';
  const q30 = 'Genieが参照するUnity Catalogテーブルと、既存space再利用か新規作成かを指定してください。';
  const { root } = await conversation(t, [
    claudeAssistant('Q-05 の案: 業務利用\nQ-22 の案: LakebaseでのCRUD\nQ-30 の案: 新規作成\nQ-22 の案: その根拠・確かめ方\nQ-30 の案: Genieが参照するUnity Catalogテーブルと'),
    claudeHuman('承認します。'),
  ]);
  for (const [questionId, answer, questionText] of [['Q-05', '業務利用', q05], ['Q-22', 'LakebaseでのCRUD', q22], ['Q-30', '新規作成', q30]]) {
    const result = await verify(root, '承認します。', { answer, questionId, questionText });
    assert.equal(result.answerSource, 'assistant', `${answer}: ${JSON.stringify(result)}`);
  }
  for (const [questionId, answer, questionText] of [['Q-22', 'その根拠・確かめ方', q22], ['Q-30', 'Genieが参照するUnity Catalogテーブルと', q30]]) {
    assert.equal((await verify(root, '承認します。', { answer, questionId, questionText })).code, 'answer-not-shown', answer);
  }
});

test('AC-05: 案の区間は問いの ID の直後から同じ行の次の問いの ID の手前までで、ID の前の文・次の ID の後の文は答えにならない', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant([
      'Q-02 利用者は経理。Q-03 期限は来月末。',
      '利用者は社内だけ。Q-05 の案: 端末はパソコン。',
      'Q-06 の案: 費用は月 1 万円まで。Q-07 の案: 正解は決まっている。Q-06 の案: 環境は開発用だけ。',
      'Q-04 の案: AC-01: 在庫の引当は 1 秒以内に返す',
    ].join('\n')),
    claudeHuman('承認します。'),
  ]);
  for (const [questionId, answer] of [['Q-02', '利用者は経理'], ['Q-03', '期限は来月末'], ['Q-05', '端末はパソコン'],
    ['Q-06', '費用は月 1 万円まで'], ['Q-06', '環境は開発用だけ'], ['Q-07', '正解は決まっている'], ['Q-04', 'AC-01: 在庫の引当は 1 秒以内に返す']]) {
    const result = await verify(root, '承認します。', { answer, questionId });
    assert.equal(result.answerSource, 'assistant', `${questionId} ${answer}: ${JSON.stringify(result)}`);
  }
  for (const [questionId, answer] of [['Q-02', '期限は来月末'], ['Q-02', '利用者は経理。Q-03 期限は来月末'], ['Q-05', '利用者は社内だけ'],
    ['Q-06', '正解は決まっている'], ['Q-07', '環境は開発用だけ'], ['Q-03', '利用者は経理']]) {
    assert.equal((await verify(root, '承認します。', { answer, questionId })).code, 'answer-not-shown', `${questionId} ${answer}`);
  }
});

test('AC-05: 答えは案の本文の全体か連続する文の全体でなければならず、文の一部は断る', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant('Q-20 の案: 倉庫ではタブレットを使わない。パソコンのブラウザーだけにします。\nQ-21（端末の数）の案： 1 人 1 台にします。'),
    claudeHuman('承認します。'),
  ]);
  for (const [questionId, answer] of [['Q-20', 'パソコンのブラウザーだけにします。'], ['Q-20', 'パソコンのブラウザーだけにします'],
    ['Q-20', '倉庫ではタブレットを使わない。パソコンのブラウザーだけにします。'], ['Q-20', '倉庫ではタブレットを使わない'], ['Q-21', '1 人 1 台にします。']]) {
    const result = await verify(root, '承認します。', { answer, questionId });
    assert.equal(result.answerSource, 'assistant', `${answer}: ${JSON.stringify(result)}`);
  }
  for (const [questionId, answer] of [['Q-20', '倉庫ではタブレットを使'], ['Q-20', 'ブラウザーだけ'], ['Q-20', 'の案: 倉庫ではタブレットを使わない。'],
    ['Q-20', 'タブレットを使わない。パソコンのブラウザーだけにします。'], ['Q-21', '1 台にします']]) {
    assert.equal((await verify(root, '承認します。', { answer, questionId })).code, 'answer-not-shown', answer);
  }
});

test('AC-05: 人の発言にある答え（経路 a）は、questionId の有無・問いの形にかかわらず human で通る', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant('端末は何ですか。'),
    claudeHuman('1. パソコンのブラウザーだけで使います。\n2. 経理か営業かはまだ決めていませんか？'),
  ]);
  for (const options of [{}, { questionId: 'Q-20' }, { questionId: 'Q-99', questionText: '端末は何ですか。' }]) {
    const result = await verify(root, 'パソコンのブラウザーだけで使います。', { answer: 'パソコンのブラウザーだけで使います', ...options });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.answerSource, 'human');
  }
  assert.equal((await verify(root, '経理か営業かはまだ決めていませんか？', { answer: '経理か営業か' })).answerSource, 'human');
});

test('reverify: 問いの ID の行の規則と行の単位の原文が、照らし直しにも効く', async (t) => {
  const human = claudeHuman('承認します。');
  const lineHuman = claudeHuman('1. 足りない物があります。締めの操作は経理がします。\n2. パソコンのブラウザーだけで使います。倉庫でもタブレットは使いません。');
  const { root } = await conversation(t, [
    claudeAssistant('Q-20 の案: パソコンのブラウザーだけにします。\nQ-04 の案: この要件で進めてよろしいですか？'), human,
    claudeAssistant('Q-21 の端末は何ですか。'), lineHuman,
  ]);
  const record = { entryId: human.uuid, quote: '承認します。', answer: 'パソコンのブラウザーだけにします。', env: ENV };
  const ok = await reverifyHumanQuote(root, { ...record, questionId: 'Q-20' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.answerSource, 'assistant');
  for (const [label, extra] of [['別の問いの ID', { questionId: 'Q-21' }], ['ID の無い照らし直し', {}], ['似た ID', { questionId: 'Q-200' }],
    ['問いの文の 1 区切りの全体の答え', { questionId: 'Q-20', questionText: '端末を決めます、パソコンのブラウザーだけにします。どうしますか。' }],
    ['問いの形の答え', { questionId: 'Q-04', answer: 'この要件で進めてよろしいですか？' }]]) {
    const result = await reverifyHumanQuote(root, { ...record, ...extra });
    assert.equal(result.code, 'not-reverifiable', label);
    assert.equal(result.cause, 'answer-not-shown', label);
  }
  // 行の単位・印を外した原文も照らし直しで通り、行をまたぐ引用は quote-mismatch。
  for (const quote of ['パソコンのブラウザーだけで使います。倉庫でもタブレットは使いません。', '2. パソコンのブラウザーだけで使います。倉庫でもタブレットは使いません。', 'パソコンのブラウザーだけで使います。']) {
    const result = await reverifyHumanQuote(root, { entryId: lineHuman.uuid, quote, answer: 'パソコンのブラウザーだけで使います', questionId: 'Q-21', env: ENV });
    assert.equal(result.ok, true, `${quote}: ${JSON.stringify(result)}`);
    assert.equal(result.answerSource, 'human');
  }
  assert.equal((await reverifyHumanQuote(root, { entryId: lineHuman.uuid, quote: '締めの操作は経理がします。2. パソコンのブラウザーだけで使います。', env: ENV })).cause, 'quote-mismatch');
});

test('reverify: 案の区間（次の問いの ID の手前まで）と文の切れ目の規則が、照らし直しにも効く', async (t) => {
  const human = claudeHuman('承認します。');
  const { root } = await conversation(t, [claudeAssistant('Q-02 の案: 利用者は経理。Q-03 の案: 倉庫ではタブレットを使わない。パソコンのブラウザーだけにします。'), human]);
  const record = { entryId: human.uuid, quote: '承認します。', env: ENV };
  for (const [questionId, answer] of [['Q-02', '利用者は経理'], ['Q-03', 'パソコンのブラウザーだけにします。']]) {
    const result = await reverifyHumanQuote(root, { ...record, questionId, answer });
    assert.equal(result.answerSource, 'assistant', `${questionId}: ${JSON.stringify(result)}`);
  }
  for (const [questionId, answer] of [['Q-02', '倉庫ではタブレットを使わない'], ['Q-03', 'ブラウザーだけ']]) {
    const result = await reverifyHumanQuote(root, { ...record, questionId, answer });
    assert.equal(result.code, 'not-reverifiable', answer);
    assert.equal(result.cause, 'answer-not-shown', answer);
  }
});

test('AC-05: 案の行の書き方のゆれ（太字・コード・表・括弧・答えの案・矢印・括弧の要約）でも案の本文を取り、似た ID と ID と「の案」の間の語は断る', async (t) => {
  const answer = '端末はパソコンのブラウザーだけにします。';
  const shapes = [
    '**Q-20 の案:** X', '- **Q-20 の案**: X', '**Q-20**: X', '`Q-20` の案: X', 'Q-20 の答えの案: X', 'Q-20 の答え: X',
    '| Q-20 | X |', 'Q-20 の案: 「X」', 'Q-20 の案: 『X』', 'Q-20 の案: "X"', 'Q-20（端末）の案: X', 'Q-20 → X', 'Q-20（端末）の答え： X',
  ];
  for (const shape of shapes) {
    const { root } = await conversation(t, [claudeAssistant(`答えの案です。\n${shape.replace('X', answer)}`), claudeHuman('承認します。')]);
    for (const value of [answer, '端末はパソコンのブラウザーだけにします']) {
      const result = await verify(root, '承認します。', { answer: value, questionId: 'Q-20' });
      assert.equal(result.answerSource, 'assistant', `${shape} ${value}: ${JSON.stringify(result)}`);
    }
    assert.equal((await verify(root, '承認します。', { answer: 'ブラウザーだけ', questionId: 'Q-20' })).code, 'answer-not-shown', `${shape}: 文の一部`);
  }
  // ID の区切りは緩めない。強調・コード・表の記号を外しても、似た ID は Q-20 に数えない。
  for (const shape of ['**Q-200**: X', '`XQ-20` の案: X', '|Q-21| X |', '**Q-2**: X']) {
    const { root } = await conversation(t, [claudeAssistant(shape.replace('X', answer)), claudeHuman('承認します。')]);
    assert.equal((await verify(root, '承認します。', { answer, questionId: 'Q-20' })).code, 'answer-not-shown', shape);
  }
  // ID と「の案」の間に語を挟んだ形は区切りにしない（要約は括弧で書く）。長い前置きの後の「案:」も同じ。
  for (const shape of ['Q-20 端末の案: X', `Q-20 ${'あ'.repeat(31)}の案: X`]) {
    const { root } = await conversation(t, [claudeAssistant(shape.replace('X', answer)), claudeHuman('承認します。')]);
    assert.equal((await verify(root, '承認します。', { answer, questionId: 'Q-20' })).code, 'answer-not-shown', shape);
  }
});

test('AC-05: 否定・取り下げの修飾を付けた案（採らない案・却下した案・取り下げ・使わない案）は答えにならない', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant([
      'Q-20 採らない案: タブレットも使う。おすすめの案: パソコンだけ。',
      'Q-21 却下した案: 倉庫でタブレットを使う',
      'Q-22 前回の案（取り下げ）: 本番に直接配備する',
      'Q-05 使わない案 → 学習用だけにする',
    ].join('\n')),
    claudeHuman('承認します。'),
  ]);
  for (const [questionId, answer] of [['Q-20', 'タブレットも使う'], ['Q-20', 'タブレットも使う。'], ['Q-21', '倉庫でタブレットを使う'],
    ['Q-22', '本番に直接配備する'], ['Q-05', '学習用だけにする']]) {
    assert.equal((await verify(root, '承認します。', { answer, questionId })).code, 'answer-not-shown', `${questionId} ${answer}`);
  }
});

test('AC-05: 表の行の案は ID の次の列だけが本文で、隣の列までを答えにできない', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant('| 問い | 案 | 採らない案 |\n| --- | --- | --- |\n| Q-20 | パソコンだけ。 | タブレットも使う。 |'),
    claudeHuman('承認します。'),
  ]);
  assert.equal((await verify(root, '承認します。', { answer: 'パソコンだけ。', questionId: 'Q-20' })).answerSource, 'assistant');
  for (const answer of ['パソコンだけ。 | タブレットも使う。', 'パソコンだけ。 | タブレットも使う', 'タブレットも使う。']) {
    assert.equal((await verify(root, '承認します。', { answer, questionId: 'Q-20' })).code, 'answer-not-shown', answer);
  }
});

test('AC-05: 800 文の案の行でも、答えの照合は 2 秒より十分短く終わる', async (t) => {
  const sentences = Array.from({ length: 800 }, (_, index) => `案の文の番号は ${index} です。`);
  const { root } = await conversation(t, [claudeAssistant(`Q-20 の案: ${sentences.join('')}`), claudeHuman('承認します。')]);
  const started = Date.now();
  const missing = await verify(root, '承認します。', { answer: '案の文の番号は 800 です。', questionId: 'Q-20' });
  const found = await verify(root, '承認します。', { answer: sentences.slice(400, 403).join(''), questionId: 'Q-20' });
  const elapsed = Date.now() - started;
  assert.equal(missing.code, 'answer-not-shown');
  assert.equal(found.answerSource, 'assistant', JSON.stringify(found));
  assert.ok(elapsed < 2000, `${elapsed}ms`);
});

test('AC-05: 経路 (a) は、番号付きの複数の行を印を外してつないだ答えも人の発言の字面として通す', async (t) => {
  const { root } = await conversation(t, [
    claudeAssistant('Q-21 の画面の利用者を教えてください。'),
    claudeHuman('1. 画面を使うのは社内の受注担当・倉庫・経理です。\n2. 役割ごとにできることを分けます。\n3. 社外の人は使いません。'),
  ]);
  const quote = '画面を使うのは社内の受注担当・倉庫・経理です。';
  for (const answer of ['画面を使うのは社内の受注担当・倉庫・経理です。 役割ごとにできることを分けます。 社外の人は使いません。',
    '画面を使うのは社内の受注担当・倉庫・経理です。役割ごとにできることを分けます。社外の人は使いません。',
    '1. 画面を使うのは社内の受注担当・倉庫・経理です。 2. 役割ごとにできることを分けます。']) {
    const result = await verify(root, quote, { answer });
    assert.equal(result.answerSource, 'human', `${answer}: ${JSON.stringify(result)}`);
  }
  // 人が言っていない言い換えは、印を外してつないでも人の答えにならない。
  assert.equal((await verify(root, quote, { answer: '画面を使うのは受注担当だけです。' })).code, 'answer-not-shown');
  // 行の境目を詰めて、人が言っていない数・語を作らない（英数字どうしの境目は空白でつないだ形だけを見る）。
  const { root: digits } = await conversation(t, [claudeAssistant('上限は何件ですか。'), claudeHuman('1. 上限は 10\n2. 5 件以下にします。')]);
  assert.equal((await verify(digits, '5 件以下にします。', { answer: '上限は 105 件以下' })).code, 'answer-not-shown');
  assert.equal((await verify(digits, '5 件以下にします。', { answer: '上限は 10 5 件以下' })).answerSource, 'human');
  const { root: words } = await conversation(t, [claudeAssistant('方針は何ですか。'), claudeHuman('1. use\n2. less data')]);
  assert.equal((await verify(words, 'less data', { answer: 'useless' })).code, 'answer-not-shown');
  assert.equal((await verify(words, 'less data', { answer: 'use less data' })).answerSource, 'human');
});

test('setupHumanConversation は Claude Code と Copilot の会話と場所を一度に作る', async (t) => {
  for (const provider of ['claude', 'copilot']) {
    const root = await project(t);
    const { lines } = await setupHumanConversation(root, [{ ai: 'Q-01 の案: A にします。' }, { human: 'はい、その案で。' }], { provider });
    const result = await verify(root, 'はい、その案で。', { answer: 'A にします', questionId: 'Q-01' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.entryId, provider === 'claude' ? lines[1].uuid : lines[1].id);
  }
});
