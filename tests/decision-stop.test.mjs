// 会話で決まったことの書き漏れの検出の試験。Stop で印のある人の発言を候補にし（止めない）、候補が 3 件以上か区切りの時だけ 1 回止める。
// Claude Code（jsonl）と Copilot（events.jsonl）の会話の記録は合成した fixture だけを使い、一時フォルダーの案件の形の中で動かす。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { CANDIDATES_FILE, RECORDED_DIRECTORY, RECORDED_NOTE, SWEEP_STATE_FILE, SWEEP_TIMEOUT_MS, addDecision, decisionStopReason, markRecordedAnswers, pendingCandidates, reopenRecordedAnswers, skipDecision, sweepPreviousConversations } from '../tools/lib/decision-ledger.mjs';
import { ACKNOWLEDGEMENTS, detectMarkers, freshTranscript, readTurnEntries, turnHumans } from '../tools/lib/decision-markers.mjs';
import { transcriptLines, writeConversationPointer, writeTranscript } from './helpers/human-route-fixture.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = {};
const CLEAN_ENV = { HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', HARNESS_DRIVE_ID: '', HARNESS_DRIVE_TASK: '', HARNESS_DRIVE_REVIEW: '' };

async function project(t, { product = true, tools = false } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-decision-stop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (product) await writeFile(join(root, 'product.config.json'), JSON.stringify({ initializedAt: '2026-01-01T00:00:00.000Z' }));
  if (tools) {
    await mkdir(join(root, 'tools'), { recursive: true });
    await cp(join(repository, 'tools/agent-hook.mjs'), join(root, 'tools/agent-hook.mjs'));
    await cp(join(repository, 'tools/lib'), join(root, 'tools/lib'), { recursive: true });
  }
  return root;
}

// 会話の記録を書き、Stop の入力を返す。lines を続けて渡すと同じ会話の記録に書き足した形になる。
function conversation(root, provider = 'claude') {
  const name = provider === 'claude' ? 'conv-claude.jsonl' : 'conv-copilot/events.jsonl';
  const lines = [];
  return {
    lines,
    async turn(turns) {
      lines.push(...transcriptLines(provider, turns));
      const path = await writeTranscript(root, lines, { name });
      const ai = [...turns].reverse().find((item) => typeof item.ai === 'string')?.ai ?? '';
      return provider === 'claude'
        ? { session_id: 'conv-claude', transcript_path: path, cwd: root, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: ai }
        : { sessionId: 'conv-copilot', transcriptPath: path, cwd: root };
    },
  };
}
const stop = (root, input, env = ENV) => decisionStopReason(root, input, { env });
// 開始時の見直しが前から動いている案件にする（初めての見直しは候補を作らないので、見直しの状態を前の時刻で置く）。
async function sweepStarted(root, at = new Date(Date.now() - 2 * 60 * 60 * 1000)) {
  await mkdir(dirname(join(root, SWEEP_STATE_FILE)), { recursive: true });
  await writeFile(join(root, SWEEP_STATE_FILE), JSON.stringify({ schemaVersion: 1, initializedAt: at.toISOString() }));
}
// ファイルの時刻を minutes 分前にする（場所の記録と会話の記録が更新されていない会話の形）。
async function idle(minutes, ...files) {
  const at = new Date(Date.now() - minutes * 60 * 1000);
  for (const file of files) await utimes(file, at, at);
}
async function candidatesText(root) {
  return existsSync(join(root, CANDIDATES_FILE)) ? readFile(join(root, CANDIDATES_FILE), 'utf8') : '';
}

test('AC-3: 印の検出（第 2 版）は種類ごとの言葉と文の形で見る', () => {
  const cases = [
    ['違います。売上ではなく粗利で集計してください。', '', ['correction', 'decision']],
    ['画面の印刷の機能は今回は作らなくてよいので、範囲外にしておいてください。', '', ['exclusion', 'decision']],
    ['この方針で進めてください。', '', ['decision']],
    ['B と G で実装へ', '', ['decision']], // 短い返事
    ['A にします', '集計の単位は A（日次）と B（月次）のどちらにしますか？', ['decision', 'answer']],
    ['月次の締めの処理は経理の担当者が毎月の初めに手で動かしている', '誰が締めの処理を動かしていますか？', ['answer']],
    // 問いの形（指示・了承を含まない）は判断・答えにしない。
    ['集計は日次と月次のどちらが標準ですか？', '', []],
    ['このファイルの中身を読んで、構成を説明してもらえますか。', 'どちらにしますか？', []],
    // 印の無い長い発言。
    ['昨日は雨が降っていて、外の作業がほとんど進まなかったという話を聞いた', '', []],
    // 語の無い訂正は拾えない（実測の取りこぼしの形。限界として要件に書いた）。
    ['粗利のほうを見たかったという話を担当の人から昨日の会議で聞いた', '', []],
    // 引用（> の行）とコードの塊の語では印を立てない。
    ['> 違います。やり直してください。\n```\nrm を使わない\n```\n上の資料の構成についての説明が長くなっている理由が知りたいです', '', []],
  ];
  for (const [text, tail, expected] of cases) assert.deepEqual(detectMarkers(text, tail), expected, text);
});

test('相づち・礼だけの短い発言と、指示・了承の形を含まない状況の報告の短文は判断にしない（直前の AI の文が問いなら答えの印は立てる）', () => {
  for (const text of ['はい', 'はい。', 'ありがとう', 'ありがとうございます！', 'わかりました', '分かりました。', '了解', '了解です', 'OK', 'ok', 'ＯＫ', 'お疲れさま', 'お疲れさまです。',
    'はい、ありがとうございます。', 'なるほど', 'thanks']) {
    assert.deepEqual(detectMarkers(text, '直しました。'), [], `相づち・礼: ${text}`);
    assert.deepEqual(detectMarkers(text, 'この方針で進めてよいですか？'), ['answer'], `問いへの返事は答え: ${text}`);
  }
  for (const text of ['エラーが出ました', '画面が動きません。', 'まだ表示されている', 'ビルドが通りました。', '一覧に何も出ない']) {
    assert.deepEqual(detectMarkers(text, '直しました。'), [], `状況の報告: ${text}`);
  }
  // 指示・了承の形や、決めたことを言う語を含めば、短くても判断にする。訂正・やらないことの語は今どおり見る。
  assert.deepEqual(detectMarkers('はい、進めてください', '直しました。'), ['decision']);
  assert.deepEqual(detectMarkers('OK、それでお願い', '直しました。'), ['decision']);
  assert.deepEqual(detectMarkers('A 案に決めました', '直しました。'), ['decision']);
  assert.deepEqual(detectMarkers('エラーが出ました。やり直してください', '直しました。'), ['correction', 'decision']);
  assert.deepEqual(detectMarkers('A にします', ''), ['decision']);
  assert.deepEqual(detectMarkers('月次で', ''), ['decision']);
  // 言葉の一覧はモジュールに置く。
  assert.ok(ACKNOWLEDGEMENTS.includes('ありがとうございます') && ACKNOWLEDGEMENTS.includes('了解'));
});

test('相づち・礼（ありがと・助かります・そうなんだ）と、状況の報告（動いた・直った・状態の語を含む〜です・〜返る・貼ります）は判断にしない。了承の「〜です」は判断のまま', () => {
  for (const text of ['ありがと', 'ありがと！', '助かります', '助かります。', '助かりました', 'そうなんだ', 'なるほど、そうなんだ']) {
    assert.deepEqual(detectMarkers(text, '直しました。'), [], `相づち・礼: ${text}`);
    assert.deepEqual(detectMarkers(text, 'この方針で進めてよいですか？'), ['answer'], `問いへの返事は答え: ${text}`);
  }
  for (const text of ['動いた', '直った！', '画面が真っ白です', '画面が真っ白です。', '500 が返る', 'ログを貼ります', '結果は 0 件です', '結果は0件です']) {
    assert.deepEqual(detectMarkers(text, '直しました。'), [], `状況の報告: ${text}`);
    assert.deepEqual(detectMarkers(text, '対象は月次にします。'), [], `提案の後の状況の報告: ${text}`);
  }
  // 了承の言葉を含む「〜です」と、主語の無い短い「〜です」（短い答え・判断）は判断のまま。
  for (const text of ['それでいいです', '大丈夫です', '問題ないです', 'それで構いません', '月次です']) {
    assert.deepEqual(detectMarkers(text, '直しました。'), ['decision'], `了承・判断: ${text}`);
  }
  assert.ok(['ありがと', '助かります', 'そうなんだ'].every((word) => ACKNOWLEDGEMENTS.includes(word)));
});

test('状態の語を含まない短い「〜です」（宣言・訂正・答え）は、直前の AI の文が問いでなくても判断の印を立てる', () => {
  const texts = ['正しくはBです', '今回は見送りです', '対象は日次です', '締め日は25日です', '保存先はDeltaです', 'デフォルトはオフです', 'そこはAのままです', 'はい、そうです'];
  for (const text of texts) {
    for (const tail of ['直しました。', '対象は月次にします。']) {
      assert.deepEqual(detectMarkers(text, tail), ['decision'], `${text}（直前の AI の文: ${tail}）`);
    }
  }
});

test('否定の短い返事（NG・ダメ・不可・却下）は、状態の語の判定とは別に訂正の印を立てる', () => {
  for (const text of ['NGです', 'それはNGです', 'その案はNGです', 'ダメです', 'だめ', 'その案は不可です', '却下']) {
    assert.ok(detectMarkers(text, '対象は月次にします。').includes('correction'), `提案の後の否定: ${text}`);
  }
  // 「不可欠」「不可避」は否定の返事ではない。
  assert.ok(!detectMarkers('この確認は不可欠です', '対象は月次にします。').includes('correction'));
});

test('「まだ」は状態の語にしない（「まだです」は提案の後の答え・判断）。不具合の語を含む物は今どおり報告', () => {
  for (const text of ['まだです', '公開はまだです', '今はまだです']) {
    assert.ok(detectMarkers(text, '対象は月次にします。').includes('decision'), `提案の後の「まだ」: ${text}`);
  }
  for (const text of ['まだエラーです', '画面が真っ白です', '結果は0件です']) {
    assert.deepEqual(detectMarkers(text, '対象は月次にします。'), [], `提案の後の状況の報告: ${text}`);
  }
});

test('「いいね」「よろしく」は提案の後の了承になりうるので相づちにしない（判断の印を立てる）', () => {
  for (const word of ['いいね', 'よろしく', 'よろしくです']) assert.ok(!ACKNOWLEDGEMENTS.includes(word), word);
  for (const text of ['いいね', 'いいね！', 'よろしく', 'よろしく！', 'よろしくです']) {
    assert.deepEqual(detectMarkers(text, '対象は月次にします。'), ['decision'], `提案の後の了承: ${text}`);
    assert.deepEqual(detectMarkers(text, 'この方針で進めてよいですか？'), ['decision', 'answer'], `問いへの返事: ${text}`);
  }
});

for (const provider of ['claude', 'copilot']) {
  test(`${provider}: 2 回目の Stop の欄が無くても、新しい人の発言が来るまでは同じ会話で再び止めない`, async (t) => {
    const root = await project(t);
    const chat = conversation(root, provider);
    const first = await chat.turn([{ human: '違います。粗利で集計してください。' }, { human: '印刷は作らないでください。' }, { human: 'この方針で進めてください。' }, { ai: '進めます。' }]);
    // 2 回目の Stop の欄を落とした入力（Copilot はもともと無い形）。
    const plain = { ...first };
    delete plain.stop_hook_active;
    assert.match(await stop(root, plain) ?? '', /未整理の判断の候補が 3 件あります/);
    // AI が片付けずに終えようとしても、人の新しい発言が無ければ止めない（止め続けない）。
    const again = await chat.turn([{ ai: '候補はあとで片付けます。' }]);
    delete again.stop_hook_active;
    assert.equal(await stop(root, again), null);
    assert.equal(await stop(root, again), null);
    // 記録には会話ごとの最後に止めた時の人の発言の識別子だけを残し、本文は残さない。
    const blocked = await readdir(join(root, '.harness/runtime/decisions/blocked'));
    assert.equal(blocked.length, 1);
    const saved = await readFile(join(root, '.harness/runtime/decisions/blocked', blocked[0]), 'utf8');
    assert.ok(!saved.includes('粗利') && !saved.includes('進めます'));
    // 新しい人の発言が来れば、候補が残っている限りまた 1 回止める。
    const next = await chat.turn([{ human: '状況を見ておいてもらえますか。' }, { ai: '見ました。' }]);
    delete next.stop_hook_active;
    assert.match(await stop(root, next) ?? '', /未整理の判断の候補が 3 件あります/);
    assert.equal(await stop(root, next), null);
  });
}

test('台帳への書き込みの判定は会話ごと: 別の会話の skip でこの会話の候補を抑えない（会話の ID の無い書き込みは全体に効く）', async (t) => {
  const root = await project(t);
  const mine = await conversation(root).turn([{ human: 'この方針で進めてください。' }, { ai: '進めます。' }]);
  // 別の会話（場所の記録が一番新しい）で skip が書かれた。
  await writeConversationPointer(root, mine.transcript_path, { session: 'conv-claude', recordedAt: new Date(Date.now() - 60_000) });
  const otherPath = await writeTranscript(root, transcriptLines('claude', [{ human: '別の話です。' }]), { name: 'conv-other.jsonl' });
  await writeConversationPointer(root, otherPath, { session: 'conv-other' });
  await skipDecision(root, { reason: '別の会話で決まったことは無い' });
  const activity = JSON.parse(await readFile(join(root, '.harness/runtime/decisions/activity.json'), 'utf8'));
  assert.ok(activity.conversations['conv-other'], '書き込みは書いた会話の ID に付く');
  assert.equal(activity.lastWriteAt, null);
  assert.equal(await stop(root, mine), null);
  assert.equal((await pendingCandidates(root)).length, 1, '別の会話の書き込みでは抑えない');
  // この会話の書き込みなら抑える。
  const root2 = await project(t);
  const own = await conversation(root2).turn([{ human: 'この方針で進めてください。' }, { ai: '進めます。' }]);
  await writeConversationPointer(root2, own.transcript_path, { session: 'conv-claude' });
  await skipDecision(root2, { reason: '作業の指示だけ' });
  assert.equal(await stop(root2, own), null);
  assert.equal((await pendingCandidates(root2)).length, 0);
});

test('Stop で会話の記録が新しくなかった会話の分は、次の会話の開始時の見直しで候補になる', async (t) => {
  const root = await project(t);
  await sweepStarted(root);
  const input = await conversation(root).turn([{ human: '違います。粗利で集計してください。' }, { ai: '直します。' }]);
  const pointer = await writeConversationPointer(root, input.transcript_path, { session: 'conv-claude', recordedAt: new Date(Date.now() - 15 * 60 * 1000) });
  assert.equal(await stop(root, { ...input, last_assistant_message: 'まだ記録に書かれていない最後の文です。' }), null);
  assert.equal(await candidatesText(root), '', 'Stop では候補にしない（記録が新しくない）');
  await idle(15, input.transcript_path, pointer);
  assert.equal(await sweepPreviousConversations(root, { session_id: 'conv-next' }, { env: ENV }), 1);
  const [candidate] = await pendingCandidates(root);
  assert.equal(candidate.conversation, 'conv-claude');
  assert.equal(candidate.swept, true);
  // 同じ会話の Stop が後から走っても、候補を作り直さない。
  assert.equal(await stop(root, input), null);
  assert.equal((await pendingCandidates(root)).length, 1);
});

test('開始時の見直しは動いている別の会話のターンの途中の発言を候補にせず、元の会話の Stop を優先する（見直しの候補が別の会話で片付けられても Stop は候補を作る）', async (t) => {
  const root = await project(t);
  await sweepStarted(root);
  // 会話 A: 1 ターン目は Stop 済み。2 ターン目の人の発言が入ったところ（AI はまだ作業中）。
  const linesA = transcriptLines('claude', [{ human: '調べてもらえますか？' }, { ai: '調べました。' }]);
  let pathA = await writeTranscript(root, linesA, { name: 'A.jsonl' });
  // 場所の記録の中の時刻は 11 分前（ファイルの時刻は今）。見直しはファイルの時刻も見るので、まだ動いている会話として扱う。
  const pointerA = await writeConversationPointer(root, pathA, { session: 'A', recordedAt: new Date(Date.now() - 11 * 60 * 1000) });
  assert.equal(await stop(root, { session_id: 'A', transcript_path: pathA, cwd: root, last_assistant_message: '調べました。' }), null);
  linesA.push(...transcriptLines('claude', [{ human: '本番のテーブルは触らないでください。' }]));
  pathA = await writeTranscript(root, linesA, { name: 'A.jsonl' });
  // 会話 B が始まる: A は動いている（場所の記録・会話の記録が 10 分以内に更新された）ので見ない。
  assert.equal(await sweepPreviousConversations(root, { session_id: 'B' }, { env: ENV }), 0);
  assert.equal((await pendingCandidates(root)).length, 0, 'B は A のターンの途中の発言を候補にしない');
  // A が 10 分以上止まった（許可待ちなど）後に会話 C が始まると、A の発言を見直しで候補にする。
  await idle(11, pathA, pointerA);
  assert.equal(await sweepPreviousConversations(root, { session_id: 'C' }, { env: ENV }), 1);
  const [swept] = await pendingCandidates(root);
  assert.equal(swept.conversation, 'A');
  assert.equal(swept.swept, true);
  // C の AI が「自分の会話の発言ではない」と skip で片付ける（書き込みは C の会話に付く）。
  await writeConversationPointer(root, await writeTranscript(root, transcriptLines('claude', [{ human: '別の作業です。' }]), { name: 'C.jsonl' }), { session: 'C' });
  await skipDecision(root, { reason: '別の会話の発言なので対象外', candidate: swept.id });
  assert.equal((await pendingCandidates(root)).length, 0);
  // A のターンが終わる（A は台帳に書かなかった）。A の Stop は自分の会話の発言を候補にする。
  linesA.push(...transcriptLines('claude', [{ ai: '了解しました。触りません。' }]));
  pathA = await writeTranscript(root, linesA, { name: 'A.jsonl' });
  const stats = {};
  await decisionStopReason(root, { session_id: 'A', transcript_path: pathA, cwd: root, last_assistant_message: '了解しました。触りません。' }, { env: ENV, stats });
  assert.equal(stats.created, 1, '見直しの候補が別の会話で片付けられていても、元の会話の Stop は候補を作る');
  const [again] = await pendingCandidates(root);
  assert.equal(again.entryId, linesA[2].uuid);
  assert.equal(again.conversation, 'A');
  assert.ok(!again.swept);
  // 同じ発言の候補が未整理で残っている間は、A の Stop をもう一度走らせても作り直さない。
  const repeat = {};
  await decisionStopReason(root, { session_id: 'A', transcript_path: pathA, cwd: root, last_assistant_message: '了解しました。触りません。' }, { env: ENV, stats: repeat });
  assert.equal((await pendingCandidates(root)).length, 1);
});

test('初めての見直し（見直しの状態が無い案件）は、前の版が残した場所の記録の会話を候補にせず、見た所として記録するだけ', async (t) => {
  const root = await project(t);
  const pointers = [];
  for (let index = 0; index < 25; index += 1) {
    const path = await writeTranscript(root, transcriptLines('claude', [{ human: '最初の依頼です、作ってください' }, { ai: 'できました。どうしますか？' }, { human: 'OKです' }, { ai: '終わります' }]), { name: `old-${index}.jsonl` });
    pointers.push(path, await writeConversationPointer(root, path, { session: `old-${index}`, recordedAt: new Date(Date.now() - 60 * 60 * 1000 - index * 1000) }));
  }
  await idle(60, ...pointers);
  assert.equal(await sweepPreviousConversations(root, { session_id: 'new-1' }, { env: ENV }), 0);
  assert.equal((await pendingCandidates(root)).length, 0, '更新の直後の最初の開始で候補を作らない');
  assert.ok(existsSync(join(root, SWEEP_STATE_FILE)), '見直しの状態を残す');
  // 2 回目の開始でも、見直しを始める前から残っていた会話は候補にしない。
  assert.equal(await sweepPreviousConversations(root, { session_id: 'new-2' }, { env: ENV }), 0);
  assert.equal((await pendingCandidates(root)).length, 0);
});

test('開始時の見直し: 許可待ちのまま閉じた 25 時間前の会話は翌日の開始で拾い、場所の記録の時刻が 7 日より古い会話は見直さない', async (t) => {
  const root = await project(t);
  await sweepStarted(root, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
  const turns = [{ ai: '集計します。' }, { human: '違います。粗利で集計してください。' }];
  const conversationAt = async (name, minutes) => {
    const path = await writeTranscript(root, transcriptLines('claude', turns), { name: `${name}.jsonl` });
    const pointer = await writeConversationPointer(root, path, { session: name, recordedAt: new Date(Date.now() - minutes * 60 * 1000) });
    await idle(minutes, path, pointer);
  };
  await conversationAt('old', 8 * 24 * 60);
  await conversationAt('yesterday', 25 * 60);
  await conversationAt('recent', 60);
  assert.equal(await sweepPreviousConversations(root, { session_id: 'now' }, { env: ENV }), 2);
  assert.deepEqual((await pendingCandidates(root)).map((item) => item.conversation).sort(), ['recent', 'yesterday']);
});

test('開始時の見直し: 見た所から大きさの変わっていない会話は中身を読まずに飛ばし、読む会話の数の上限に数えない', async (t) => {
  const root = await project(t);
  await sweepStarted(root, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));
  // 新しい 30 件は前の Stop が最後まで見た会話（見た所の大きさが今と同じ）。見た所に人の発言の識別子を持たせないので、
  // もし中身を読めば最後の人の発言のまとまり（訂正の印）が候補になる。
  const turns = [{ ai: '集計します。' }, { human: '違います。粗利で集計してください。' }];
  for (let index = 0; index < 30; index += 1) {
    const path = await writeTranscript(root, transcriptLines('claude', turns), { name: `seen-${index}.jsonl` });
    const pointer = await writeConversationPointer(root, path, { session: `seen-${index}`, recordedAt: new Date(Date.now() - (60 + index) * 60 * 1000) });
    const seen = join(root, '.harness/runtime/decisions/seen', `${createHash('sha256').update(path).digest('hex')}.json`);
    await mkdir(dirname(seen), { recursive: true });
    await writeFile(seen, JSON.stringify({ schemaVersion: 1, lastHumanId: null, transcriptBytes: (await stat(path)).size, conversation: null }));
    await idle(60 + index, path, pointer);
  }
  // それより古い（3 日前）、Stop の来なかった会話。
  const stopped = await writeTranscript(root, transcriptLines('claude', turns), { name: 'stopped.jsonl' });
  const stoppedPointer = await writeConversationPointer(root, stopped, { session: 'stopped', recordedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) });
  await idle(3 * 24 * 60, stopped, stoppedPointer);
  const started = performance.now();
  assert.equal(await sweepPreviousConversations(root, { session_id: 'now' }, { env: ENV }), 1, '大きさの変わっていない 30 件は読まず、その後ろの止まった会話を拾う');
  const elapsed = performance.now() - started;
  t.diagnostic(`見た所のある 30 件と止まった 1 件の見直し: ${elapsed.toFixed(0)} ms`);
  assert.ok(elapsed < SWEEP_TIMEOUT_MS + 500, `持ち時間（${SWEEP_TIMEOUT_MS} ms）の内に終わる: ${elapsed.toFixed(0)} ms`);
  assert.deepEqual((await pendingCandidates(root)).map((item) => item.conversation), ['stopped']);
});

for (const provider of ['claude', 'copilot']) {
  test(`AC-1: ${provider} の記録で、印のある発言は止めずに候補を 1 件残し、候補に本文が入らない（種類ごと）`, async (t) => {
    const kinds = [
      ['違います。売上ではなく粗利で集計してください。', 'correction'],
      // 「作らないで」は第 2 版の語に無い（判断の印だけが立つ）。やらないことの印は「不要」「範囲外」などで確かめる。
      ['印刷の機能は今回は範囲外なので不要です。', 'exclusion'],
      ['この方針で進めてください。', 'decision'],
      ['月次で', 'decision'],
    ];
    for (const [text, kind] of kinds) {
      const root = await project(t);
      const input = await conversation(root, provider).turn([{ ai: '確認します。' }, { human: text }, { ai: 'はい、そのようにします。' }]);
      assert.equal(await stop(root, input), null, '1 件では止めない');
      const pending = await pendingCandidates(root);
      assert.equal(pending.length, 1, text);
      assert.ok(pending[0].kinds.includes(kind), `${text}: ${pending[0].kinds}`);
      assert.equal(pending[0].provider, provider);
      assert.equal(pending[0].conversation, provider === 'claude' ? 'conv-claude' : 'conv-copilot');
      assert.match(pending[0].id, /^C-\d{8}-[0-9a-f]{6}$/);
      assert.deepEqual(Object.keys(pending[0]).sort(), ['conversation', 'createdAt', 'entryAt', 'entryId', 'id', 'kinds', 'provider', 'resolved', 'resolvedAt', 'resolvedBy', 'schemaVersion', 'transcriptPath']);
      const saved = await candidatesText(root);
      assert.ok(!saved.includes(text), '人の発言の本文を候補に入れない');
      assert.ok(!saved.includes('はい、そのようにします'), 'AI の文も入れない');
    }
  });

  test(`AC-1: ${provider} の記録で、答え（AI の問いへの返事）も候補になる`, async (t) => {
    const root = await project(t);
    const input = await conversation(root, provider).turn([{ ai: '集計の単位は日次と月次のどちらにしますか？' }, { human: '経理の担当者が毎月の初めに見るので月次の集計を標準とする' }, { ai: '月次にします。' }]);
    await stop(root, input);
    const [candidate] = await pendingCandidates(root);
    assert.ok(candidate.kinds.includes('answer'), candidate.kinds.join(','));
  });
}

test('AC-1: 候補が 3 件たまると 1 回止め、理由に件数・種類・発言の識別子・片付け方を出し、本文は出さない', async (t) => {
  const root = await project(t);
  const chat = conversation(root);
  const texts = ['違います。粗利で集計してください。', '印刷の機能は作らないでください。', 'この方針で進めてください。'];
  let reason = null;
  for (const [index, text] of texts.entries()) {
    reason = await stop(root, await chat.turn([{ human: text }, { ai: `作業 ${index} を進めます。` }]));
    if (index < 2) assert.equal(reason, null, `${index + 1} 件では止めない`);
  }
  const pending = await pendingCandidates(root);
  assert.equal(pending.length, 3, 'ターンごとに新しい発言だけを見る');
  assert.match(reason, /未整理の判断の候補が 3 件あります/);
  for (const item of pending) assert.ok(reason.includes(item.id) && reason.includes(item.entryId), item.id);
  assert.match(reason, /［訂正・判断］/);
  assert.match(reason, /decision pending/);
  assert.match(reason, /decision add --kind <種類> --summary "…" --quote "人の言葉" --candidate <番号>/);
  assert.match(reason, /decision skip --candidate <番号> --reason "…"/);
  for (const text of texts) assert.ok(!reason.includes(text), '人の言葉は出さない');
  // 2 回目の停止（stop_hook_active）は止めず、候補も増やさない。
  const again = await stop(root, { ...(await chat.turn([{ human: 'もう一度やり直してください。' }, { ai: '片付けます。' }])), stop_hook_active: true });
  assert.equal(again, null);
  assert.equal((await pendingCandidates(root)).length, 3);
});

test('AC-1: 区切り（このターンの人の発言より後の作業記録の checkpoint）で候補が 1 件以上なら止める。前の checkpoint では止めない', async (t) => {
  const root = await project(t);
  const input = await conversation(root).turn([{ human: 'この方針で進めてください。' }, { ai: '記録しました。' }]);
  const session = (checkpoint) => ['---', 'id: S-1', 'title: 作業', 'status: active', 'intent: build', `last_checkpoint: ${checkpoint}`, '---', ''].join('\n');
  await mkdir(join(root, 'work/sessions'), { recursive: true });
  await writeFile(join(root, 'work/sessions/S-1.md'), session('2026-12-01T00:00:00Z'));
  assert.equal(await stop(root, input), null, '人の発言より前の checkpoint は区切りでない');
  assert.equal((await pendingCandidates(root)).length, 1);
  await writeFile(join(root, 'work/sessions/S-1.md'), session(new Date().toISOString()));
  const reason = await stop(root, input);
  assert.match(reason ?? '', /未整理の判断の候補が 1 件あります（区切り/);
  assert.equal((await pendingCandidates(root)).length, 1, '同じ会話の同じ発言で候補を 2 つ作らない');
});

test('AC-2: そのターンに台帳への書き込み（skip）がある時、問いの形だけの時、印が無い時は候補を作らない', async (t) => {
  const written = await project(t);
  const input = await conversation(written).turn([{ human: 'この方針で進めてください。' }, { ai: '進めます。' }]);
  await skipDecision(written, { reason: '作業の指示だけで決まったことは無い' });
  assert.equal(await stop(written, input), null);
  assert.equal(await candidatesText(written), '');
  for (const text of ['集計は日次と月次のどちらが標準ですか？', '昨日は雨が降っていて、外の作業がほとんど進まなかったという話を聞いた']) {
    const root = await project(t);
    assert.equal(await stop(root, await conversation(root).turn([{ ai: '状況を説明しました。' }, { human: text }, { ai: '答えます。' }])), null);
    assert.equal(await candidatesText(root), '', text);
  }
});

test('AC-2: stop_hook_active・案件でない・駆動役やループの環境・記録が読めない・新しくない時は候補を作らず止めない', async (t) => {
  const turns = [{ human: '違います。粗利で集計してください。' }, { ai: '直します。' }];
  const active = await project(t);
  assert.equal(await stop(active, { ...(await conversation(active).turn(turns)), stop_hook_active: true }), null);
  assert.equal(await candidatesText(active), '');
  const notProduct = await project(t, { product: false });
  assert.equal(await stop(notProduct, await conversation(notProduct).turn(turns)), null);
  assert.equal(await candidatesText(notProduct), '');
  for (const key of ['HARNESS_LOOP_ID', 'HARNESS_DRIVE_ID', 'HARNESS_DRIVE_TASK', 'HARNESS_DRIVE_REVIEW']) {
    const root = await project(t);
    assert.equal(await stop(root, await conversation(root).turn(turns), { [key]: 'x' }), null, key);
    assert.equal(await candidatesText(root), '', key);
  }
  const missing = await project(t);
  const input = await conversation(missing).turn(turns);
  await unlink(input.transcript_path);
  assert.equal(await stop(missing, input), null);
  assert.equal(await stop(missing, { cwd: missing }), null, '会話の記録の場所が無い');
  assert.equal(await candidatesText(missing), '');
  const broken = await project(t);
  const brokenInput = await conversation(broken).turn(turns);
  await writeFile(brokenInput.transcript_path, '{"type":"user", 壊れた行\n');
  assert.equal(await stop(broken, brokenInput), null);
  assert.equal(await candidatesText(broken), '');
  const stale = await project(t);
  assert.equal(await stop(stale, { ...(await conversation(stale).turn(turns)), last_assistant_message: 'まだ記録に書かれていない最後の文です。' }), null);
  assert.equal(await candidatesText(stale), '');
});

test('会話の記録の場所は hook の入力に無ければ、route の hook が残した場所の記録から読む', async (t) => {
  const root = await project(t);
  const input = await conversation(root).turn([{ human: '印刷の機能は作らないでください。' }, { ai: '作りません。' }]);
  await writeConversationPointer(root, input.transcript_path, { session: 'conv-claude' });
  assert.equal(await stop(root, { session_id: 'conv-claude', cwd: root }), null);
  assert.equal((await pendingCandidates(root)).length, 1);
});

test('前の Stop の後に途中で送った発言も、このターンの人の発言として見る', async (t) => {
  const root = await project(t);
  const chat = conversation(root);
  await stop(root, await chat.turn([{ human: '状況を見ておいてもらえますか。' }, { ai: '見ました。' }]));
  assert.equal(await candidatesText(root), '');
  await stop(root, await chat.turn([{ human: '売上ではなく粗利で集計してください。' }, { ai: '集計を直します。' }, { human: 'グラフは作らないでください。' }, { ai: '直しました。' }]));
  assert.equal((await pendingCandidates(root)).length, 2);
});

test('会話の記録の読み取り: 上限を越えた記録は読まず、末尾だけを読む時も人の発言を見分け、最後の AI の文で新しさを確かめる', async (t) => {
  const root = await project(t);
  const path = await writeTranscript(root, transcriptLines('claude', [{ ai: 'a'.repeat(5000) }, { human: '粗利で集計してください。' }, { ai: '集計しました。' }]), { name: 'tail.jsonl' });
  assert.deepEqual(await readTurnEntries(path, { maxFileBytes: 100 }), { ok: false, code: 'too-large' });
  const tail = await readTurnEntries(path, { tailBytes: 2000 });
  assert.equal(tail.ok, true);
  const humans = turnHumans(tail.entries);
  assert.deepEqual(humans.map((entry) => entry.text), ['粗利で集計してください。']);
  assert.equal(freshTranscript(tail.entries, '集計しました。'), true);
  assert.equal(freshTranscript(tail.entries, '別の文'), false);
  assert.equal(freshTranscript(tail.entries, undefined), true, '入力に無い時は確かめられないので合うとする');
});

test('Stop の hook: 候補が 3 件たまると 1 回だけ block し、2 回目（stop_hook_active）は止めない。持ち時間の内に終わる', async (t) => {
  const root = await project(t, { tools: true });
  const input = await conversation(root).turn([{ ai: '確認します。' }, { human: '違います。粗利で集計してください。' }, { human: '印刷は作らないでください。' }, { human: 'この方針で進めてください。' }, { ai: '進めます。' }]);
  const started = Date.now();
  const first = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'stop', '--provider', 'claude'], {
    cwd: root, encoding: 'utf8', timeout: 20_000, input: JSON.stringify(input), env: { ...process.env, ...CLEAN_ENV } });
  assert.ok(Date.now() - started < 10_000, 'Stop の持ち時間（10 秒）の内');
  assert.equal(first.status, 0, first.stderr);
  const output = JSON.parse(first.stdout.trim());
  assert.equal(output.decision, 'block');
  assert.match(output.reason, /未整理の判断の候補が 3 件あります/);
  assert.ok(!output.reason.includes('粗利で集計してください'), '人の言葉は出さない');
  const second = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'stop', '--provider', 'claude'], {
    cwd: root, encoding: 'utf8', timeout: 20_000, input: JSON.stringify({ ...input, stop_hook_active: true }), env: { ...process.env, ...CLEAN_ENV } });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout.trim()), {});
  const loop = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'stop', '--provider', 'claude'], {
    cwd: root, encoding: 'utf8', timeout: 20_000, input: JSON.stringify(input), env: { ...process.env, ...CLEAN_ENV, HARNESS_DRIVE_ID: 'd1' } });
  assert.equal(loop.status, 0, loop.stderr);
  assert.ok(!/未整理の判断の候補/.test(loop.stdout), '駆動役の環境では書き漏れの理由で止めない');
});

// ---- 別の正式な記録（骨子の台帳・関門の合意の記録）に入った人の発言 ----

const pathSha = (path) => createHash('sha256').update(path).digest('hex');
const transcriptOf = (input) => input.transcript_path ?? input.transcriptPath;
const humansOf = async (input) => (await readTurnEntries(transcriptOf(input))).entries.filter((entry) => entry.kind === 'human');
// 人の発言 1 つを、記録の道具が印を付ける時と同じ入口で「記録済み」にする（既定は最後の発言・記録に入らなかった文は無し）。
async function markRecorded(root, input, { at = -1, leftover = [], by = 'brief', change = {} } = {}) {
  const human = (await humansOf(input)).at(at);
  return markRecordedAnswers(root, [{ transcriptSha256: pathSha(transcriptOf(input)), entryId: human.id, entryAt: human.at, text: human.text,
    leftover, by, ...change }]);
}
const ASKED = [{ ai: '集計の単位は日次と月次のどちらにしますか？' }, { human: '月次にしてください。部門別に見ます。' }, { ai: '記録しました。' }];

test('別の正式な記録に丸ごと入った人の発言は候補にしない（Claude Code と Copilot の記録の形の両方）。記録に入らなかった文が 1 つでもあれば、今までどおり候補にする', async (t) => {
  for (const provider of ['claude', 'copilot']) {
    // 比べる相手: 印が無ければ候補になる。
    const plain = await project(t);
    assert.equal(await stop(plain, await conversation(plain, provider).turn(ASKED)), null);
    assert.equal((await pendingCandidates(plain)).length, 1, `${provider}: 記録していない答えは候補になる`);
    // 発言の全部が記録に入った。
    const root = await project(t);
    const input = await conversation(root, provider).turn(ASKED);
    assert.equal(await markRecorded(root, input), RECORDED_NOTE, `${provider}: 印を付けた時だけ、道具の出力に足す文が返る`);
    assert.equal(RECORDED_NOTE, 'この答えは記録済み。判断の台帳（decision add）には要りません。');
    const stats = {};
    assert.equal(await decisionStopReason(root, input, { env: ENV, stats }), null);
    assert.deepEqual([stats.created, stats.pending], [0, 0], `${provider}: 候補を作らない`);
    assert.equal(await candidatesText(root), '', `${provider}: 候補のファイルも作らない`);
    // 印は本文を持たない（識別子・時刻・本文の sha256・記録の種類・時刻だけ）。
    const markText = await readFile(join(root, RECORDED_DIRECTORY, `${pathSha(transcriptOf(input))}.json`), 'utf8');
    assert.ok(!markText.includes('月次') && !markText.includes('部門別'), '印に人の発言の本文が無い');
    assert.deepEqual(Object.keys(JSON.parse(markText).entries[0]).sort(), ['by', 'entryAt', 'entryId', 'recordedAt', 'textSha256']);
    // 記録に入らなかった文に、会話で決まったことの印がある: 印を付けず、今までどおり候補にする。
    const mixed = await project(t);
    const mixedInput = await conversation(mixed, provider).turn([ASKED[0], { human: '月次にしてください。あと、承認は部長も必要です。' }, ASKED[2]]);
    assert.equal(await markRecorded(mixed, mixedInput, { leftover: ['あと、承認は部長も必要です。'] }), null, `${provider}: 記録していない決定が混ざる時は、文を返さない`);
    assert.equal(existsSync(join(mixed, RECORDED_DIRECTORY)), false, `${provider}: 印を書かない`);
    assert.equal(await stop(mixed, mixedInput), null);
    assert.equal((await pendingCandidates(mixed)).length, 1, `${provider}: 今までどおり候補になる`);
    // 記録に入らなかった文が、礼だけ・問いの形だけでも、印を付けない（残った文が決定かどうかを道具は見分けない。落とさない側）。
    for (const [said, leftover] of [['月次で見ることにします。ありがとうございます。', 'ありがとうございます。'], ['月次にしてください。\n集計は粗利だけに絞ります。問題ありますか？', '集計は粗利だけに絞ります。問題ありますか？']]) {
      const rest = await project(t);
      const restInput = await conversation(rest, provider).turn([ASKED[0], { human: said }, ASKED[2]]);
      assert.equal(await markRecorded(rest, restInput, { leftover: [leftover] }), null, `${provider}: ${leftover}`);
      assert.equal(existsSync(join(rest, RECORDED_DIRECTORY)), false);
      assert.equal(await stop(rest, restInput), null);
      assert.equal((await pendingCandidates(rest)).length, 1, `${provider}: 引用に入らなかった文が 1 つでもあれば候補になる`);
    }
  }
});

test('記録済みの印は、その会話のその発言だけに効く: 別の発言・別の会話・本文の違う発言・壊れた印・形の違う印では候補が残る', async (t) => {
  // 別の発言: 同じターンの 2 つ目の発言（記録していない訂正）は候補になる。
  const root = await project(t);
  const input = await conversation(root).turn([ASKED[0], ASKED[1], { human: '違います。粗利で集計してください。' }, ASKED[2]]);
  assert.equal(await markRecorded(root, input, { at: 0 }), RECORDED_NOTE);
  assert.equal(await stop(root, input), null);
  const humans = await humansOf(input);
  assert.deepEqual((await pendingCandidates(root)).map((item) => item.entryId), [humans[1].id], '印の無い方の発言だけが候補になる');
  // 別の会話の印・本文の違う印・発言の違う印。
  for (const [label, change] of [
    ['別の会話', { transcriptSha256: pathSha('another-conversation.jsonl') }],
    ['本文の違う発言', { text: '月次にしてください。' }],
    ['別の発言', { entryId: 'another-entry', entryAt: '2026-01-01T00:00:00.000Z' }],
  ]) {
    const other = await project(t);
    const otherInput = await conversation(other).turn(ASKED);
    await markRecorded(other, otherInput, { change });
    assert.equal(await stop(other, otherInput), null);
    assert.equal((await pendingCandidates(other)).length, 1, `${label}の印では候補が残る`);
  }
  // 壊れた印・形の違う印は、無い物として扱う（候補が残る側）。
  for (const [label, content] of [['壊れた印', '{ "schemaVersion": 1, "entries": [ {'], ['版の違う印', null], ['一覧でない印', null], ['sha256 でない印', null]]) {
    const broken = await project(t);
    const brokenInput = await conversation(broken).turn(ASKED);
    const human = (await humansOf(brokenInput)).at(-1);
    const entry = { entryId: human.id, entryAt: human.at, textSha256: createHash('sha256').update(human.text).digest('hex'), by: 'brief', recordedAt: new Date().toISOString() };
    const value = label === '版の違う印' ? { schemaVersion: 2, entries: [entry] } : label === '一覧でない印' ? { schemaVersion: 1, entries: { [human.id]: entry } }
      : { schemaVersion: 1, entries: [{ ...entry, textSha256: 'recorded' }] };
    const file = join(broken, RECORDED_DIRECTORY, `${pathSha(transcriptOf(brokenInput))}.json`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content ?? JSON.stringify(value));
    assert.equal(await stop(broken, brokenInput), null);
    assert.equal((await pendingCandidates(broken)).length, 1, `${label}では候補が残る`);
  }
  // 形の足りない渡し方（会話の識別が無い）では印を書かない。
  const none = await project(t);
  assert.equal(await markRecordedAnswers(none, [{ entryId: 'e-1', text: '月次にしてください。', leftover: [] }]), null);
  assert.equal(existsSync(join(none, RECORDED_DIRECTORY)), false);
});

test('既に候補になっている発言が、後から別の正式な記録に入った時は、次の点検で片付いた物とする', async (t) => {
  const root = await project(t);
  const talk = conversation(root);
  const input = await talk.turn(ASKED);
  assert.equal(await stop(root, input), null);
  const [candidate] = await pendingCandidates(root);
  assert.ok(candidate, '記録の前は候補');
  assert.equal(await markRecorded(root, input, { by: 'approval' }), RECORDED_NOTE);
  // 次のターン（印の無い発言）の点検で、前のターンの候補が片付く。
  const next = await talk.turn([{ human: 'エラーが出ました' }, { ai: '確かめます。' }]);
  assert.equal(await stop(root, next), null);
  assert.deepEqual(await pendingCandidates(root), []);
  const resolved = (await candidatesText(root)).split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((item) => item.id === candidate.id);
  assert.deepEqual([resolved.resolved, resolved.resolvedBy], [true, 'recorded-approval']);
});

test('開始時の見直しも、別の正式な記録に入った発言を候補にしない', async (t) => {
  for (const marked of [false, true]) {
    const root = await project(t);
    await sweepStarted(root);
    const input = await conversation(root).turn(ASKED);
    const pointer = await writeConversationPointer(root, input.transcript_path, { session: 'conv-claude', recordedAt: new Date(Date.now() - 15 * 60 * 1000) });
    if (marked) assert.equal(await markRecorded(root, input), RECORDED_NOTE);
    await idle(15, input.transcript_path, pointer);
    assert.equal(await sweepPreviousConversations(root, { session_id: 'conv-next' }, { env: ENV }), marked ? 0 : 1, marked ? '記録済みは候補にしない' : '印が無ければ候補にする');
    assert.equal((await pendingCandidates(root)).length, marked ? 0 : 1);
  }
});

test('id の無い Copilot の行: 記録の道具が見た識別子（行の番号）と、点検が見る識別子（時刻から作る物）が違っても、時刻と本文で同じ発言と分かる', async (t) => {
  const at = '2026-12-05T01:00:00.000Z';
  const lines = [{ type: 'assistant.message', id: 'a-1', timestamp: '2026-12-05T00:59:00.000Z', data: { content: ASKED[0].ai } },
    { type: 'user.message', timestamp: at, data: { content: ASKED[1].human } }, { type: 'assistant.message', id: 'a-2', timestamp: '2026-12-05T01:01:00.000Z', data: { content: '記録しました。' } }];
  for (const [label, entryAt, pending] of [['同じ時刻', at, 0], ['違う時刻', '2026-12-05T02:00:00.000Z', 1]]) {
    const root = await project(t);
    const path = await writeTranscript(root, lines, { name: 'conv-copilot/events.jsonl' });
    const input = { sessionId: 'conv-copilot', transcriptPath: path, cwd: root };
    assert.equal((await humansOf(input))[0].id, `at-${at}`, '点検は時刻から識別子を作る');
    await markRecordedAnswers(root, [{ transcriptSha256: pathSha(path), entryId: 'line-2', entryAt, text: ASKED[1].human, leftover: [], by: 'brief' }]);
    assert.equal(await stop(root, input), null);
    assert.equal((await pendingCandidates(root)).length, pending, label);
  }
});

// 記録の道具が、行を消した・置き換えた時と同じ入口で、人の発言を「記録から消えた」にする。
async function reopen(root, input, change = {}) {
  const human = (await humansOf(input)).at(-1);
  await writeConversationPointer(root, transcriptOf(input), { session: 'conv-pointer', provider: input.transcript_path ? 'claude' : 'copilot' });
  return reopenRecordedAnswers(root, [{ transcriptSha256: pathSha(transcriptOf(input)), entryId: human.id, entryAt: human.at, kept: [], dropped: [human.text], ...change }]);
}
const marksOf = async (root, input) => JSON.parse(await readFile(join(root, RECORDED_DIRECTORY, `${pathSha(transcriptOf(input))}.json`), 'utf8')).entries;

test('正式な記録から人の言葉が消えた時は、印を外して、その場で未整理の候補に戻す（同じターンでも、後のターンでも。Claude Code と Copilot）', async (t) => {
  for (const provider of ['claude', 'copilot']) {
    // 同じターン: 記録 → 消す → 点検。
    const root = await project(t);
    const talk = conversation(root, provider);
    const input = await talk.turn(ASKED);
    assert.equal(await markRecorded(root, input), RECORDED_NOTE);
    const [result] = await reopen(root, input);
    assert.equal(result.lost, true);
    assert.match(result.candidate, /^C-\d{8}-[0-9a-f]{6}$/);
    assert.deepEqual(await marksOf(root, input), [], `${provider}: 印を外す`);
    const [candidate] = await pendingCandidates(root);
    assert.deepEqual([candidate.id, candidate.reopened, candidate.entryId], [result.candidate, true, (await humansOf(input)).at(-1).id], `${provider}: 点検を待たずに候補がある`);
    assert.ok(!JSON.stringify(candidate).includes('月次'), '候補に本文を入れない');
    assert.equal(await stop(root, input), null);
    assert.equal((await pendingCandidates(root)).length, 1, `${provider}: 点検の後も候補は 1 件（重ねて作らない・片付けない）`);
    // 後のターン: 記録 → 点検（候補なし）→ 次のターンで消す → 点検。
    const later = await project(t);
    const laterTalk = conversation(later, provider);
    const first = await laterTalk.turn(ASKED);
    assert.equal(await markRecorded(later, first), RECORDED_NOTE);
    assert.equal(await stop(later, first), null);
    assert.deepEqual(await pendingCandidates(later), []);
    const next = await laterTalk.turn([{ human: 'エラーが出ました' }, { ai: '確かめます。' }]);
    const firstHuman = (await humansOf(next)).at(0);
    await writeConversationPointer(later, transcriptOf(next), { session: 'conv-pointer', provider });
    const [again] = await reopenRecordedAnswers(later, [{ transcriptSha256: pathSha(transcriptOf(next)), entryId: firstHuman.id, entryAt: firstHuman.at, kept: [], dropped: [firstHuman.text] }]);
    assert.equal(again.lost, true);
    assert.equal(await stop(later, next), null);
    assert.deepEqual((await pendingCandidates(later)).map((item) => item.entryId), [firstHuman.id], `${provider}: 今のターンの外の発言でも候補に戻る`);
    // 候補は、今までどおり decision add で片付けられる。
    const record = await addDecision(later, { kind: 'answer', summary: '月次で集計する。', quote: '月次にしてください。', candidate: again.candidate }, { env: ENV });
    assert.deepEqual(record.candidates, [again.candidate]);
    assert.deepEqual(await pendingCandidates(later), []);
  }
});

test('残った引用が消えた引用の文をまだ覆っている時は、印も候補も変えない。記録が丸ごと消えた時・会話の記録を読めない時・判断の台帳に既にある時の扱い', async (t) => {
  // 同じ文を引いた行が残っている: 何も変えない。
  const root = await project(t);
  const input = await conversation(root).turn(ASKED);
  await markRecorded(root, input);
  assert.deepEqual(await reopen(root, input, { kept: ['月次にしてください。', '部門別に見ます。'], dropped: ['月次にしてください。'] }), [{ lost: false, candidate: null, decision: null }]);
  assert.equal((await marksOf(root, input)).length, 1);
  assert.deepEqual(await pendingCandidates(root), []);
  // 2 文のうち 1 文の行だけが消えた: 候補に戻す。
  assert.equal((await reopen(root, input, { kept: ['部門別に見ます。'], dropped: ['月次にしてください。'] }))[0].lost, true);
  assert.equal((await pendingCandidates(root)).length, 1);
  // もう一度呼んでも、同じ候補を返す（重ねて作らない）。
  const [twice] = await reopen(root, input, { kept: [], dropped: ['部門別に見ます。'] });
  assert.equal(twice.candidate, (await pendingCandidates(root))[0].id);
  assert.equal((await pendingCandidates(root)).length, 1);
  // 記録が丸ごと消えた（引用を持たない記録）: 候補に戻す。
  const gone = await project(t);
  const goneInput = await conversation(gone).turn(ASKED);
  await markRecorded(gone, goneInput, { by: 'approval' });
  assert.equal((await reopen(gone, goneInput, { kept: [], dropped: [], gone: true }))[0].lost, true);
  assert.equal((await pendingCandidates(gone)).length, 1);
  // 会話の記録の場所が分からない: 覆いを確かめられないので、候補に戻す（落とさない側）。
  const unknown = await project(t);
  const [blind] = await reopenRecordedAnswers(unknown, [{ transcriptSha256: pathSha('nowhere.jsonl'), entryId: 'e-1', entryAt: null, kept: ['月次にしてください。'], dropped: ['月次にしてください。'] }]);
  assert.equal(blind.lost, true);
  assert.deepEqual((await pendingCandidates(unknown)).map((item) => [item.entryId, item.transcriptPath, item.kinds]), [['e-1', null, ['answer']]]);
  // 判断の台帳にその発言が既にある: 候補は作らず、判断の番号を返す。
  const decided = await project(t);
  const decidedInput = await conversation(decided).turn(ASKED);
  await writeConversationPointer(decided, decidedInput.transcript_path, { session: 'conv-claude' });
  const record = await addDecision(decided, { kind: 'answer', summary: '月次で集計する。', quote: '月次にしてください。' }, { env: ENV });
  await markRecorded(decided, decidedInput);
  const [kept] = await reopen(decided, decidedInput);
  assert.deepEqual([kept.lost, kept.candidate, kept.decision], [true, null, record.id]);
  assert.deepEqual(await pendingCandidates(decided), []);
  // 形の足りない渡し方は何もしない。
  assert.deepEqual(await reopenRecordedAnswers(decided, [{ entryId: 'e-1' }]), [{ lost: false, candidate: null, decision: null }]);
});
