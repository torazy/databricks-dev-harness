// 判断の台帳（会話で決まったことの記録）の試験。台帳・CLI・人の言葉の照合の失敗・置き換え・候補の片付け・開始時の文の中身と上限・compact の印。
// すべて一時フォルダーに作った案件の形の中で動かし、会話の記録は合成した fixture だけを使う（本物の会話の記録は読まない）。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import {
  CANDIDATES_FILE, SWEEP_STATE_FILE, SWEEP_TIMEOUT_MS, activeDecisions, addDecision, decisionCommand, decisionContextLines, pendingCandidates, readLedger,
  skipDecision, sweepPreviousConversations,
} from '../tools/lib/decision-ledger.mjs';
import { setupHumanConversation, transcriptLines, writeTranscript } from './helpers/human-route-fixture.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV = {}; // 駆動役・ループの環境変数が無い会話
const CLEAN_ENV = { HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', HARNESS_DRIVE_ID: '', HARNESS_DRIVE_TASK: '', HARNESS_DRIVE_REVIEW: '' };

async function project(t, { tools = false } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-decision-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ initializedAt: '2026-01-01T00:00:00.000Z' }));
  if (tools) {
    await mkdir(join(root, 'tools'), { recursive: true });
    for (const name of ['agent-hook.mjs', 'harness.mjs']) await cp(join(repository, 'tools', name), join(root, 'tools', name));
    await cp(join(repository, 'tools/lib'), join(root, 'tools/lib'), { recursive: true });
  }
  return root;
}
const add = (root, options, extra = {}) => addDecision(root, options, { env: ENV, ...extra });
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
async function ledgerText(root) {
  const directory = join(root, 'work/decisions');
  if (!existsSync(directory)) return '';
  const names = await readdir(directory);
  return (await Promise.all(names.map((name) => readFile(join(directory, name), 'utf8')))).join('\n');
}
async function writeCandidates(root, items) {
  await mkdir(dirname(join(root, CANDIDATES_FILE)), { recursive: true });
  await writeFile(join(root, CANDIDATES_FILE), items.map((item) => JSON.stringify({ schemaVersion: 1, kinds: ['decision'], entryId: `e-${item.id}`,
    entryAt: '2026-12-07T00:00:00.000Z', conversation: 'conv-x', transcriptPath: join(root, 'missing.jsonl'), provider: 'claude',
    createdAt: '2026-12-07T00:00:00.000Z', resolved: false, resolvedAt: null, resolvedBy: null, ...item })).join('\n') + '\n');
}
function hook(root, action, payload, env = {}, provider = 'claude') {
  const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), action, '--provider', provider], {
    cwd: root, encoding: 'utf8', timeout: 20_000, input: JSON.stringify(payload), env: { ...process.env, ...CLEAN_ENV, ...env } });
  const text = result.stdout.trim();
  return { ...result, output: text ? JSON.parse(text) : {} };
}
function cli(root, args, env = {}) {
  return spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...CLEAN_ENV, ...env } });
}

test('AC-4: decision add は人の言葉を今の会話の人の発言と照らし、台帳に種類・要約・引用・識別子・時刻を残す', async (t) => {
  const root = await project(t);
  const { lines } = await setupHumanConversation(root, [{ ai: '集計の単位は日次と月次のどちらにしますか？' }, { human: '月次にしてください。' }]);
  const record = await add(root, { kind: 'answer', summary: '集計の単位は月次にする。', quote: '月次にしてください。' });
  assert.match(record.id, /^D-\d{8}-[0-9a-f]{6}$/);
  const text = await ledgerText(root);
  assert.match(text, new RegExp(`## ${record.id} answer`));
  assert.match(text, /- 要約: 集計の単位は月次にする。/);
  assert.match(text, /- 人の言葉: 「月次にしてください。」/);
  assert.ok(text.includes(lines[1].uuid), '発言の識別子');
  assert.ok(text.includes(lines[1].timestamp), '発言の時刻');
  assert.match(text, /- 時刻: \d{4}-\d{2}-\d{2}T/);
  assert.match(text, /- 会話: claude（claude）/, '会話の ID（会話の記録のファイル名）と provider');
  assert.ok(!text.includes('.harness/test-transcripts'), '会話の記録のパスは台帳に書かない');
  const [entry] = await readLedger(root);
  assert.equal(entry.kind, 'answer');
  assert.equal(entry.quote, '月次にしてください。');
  assert.equal(entry.entryId, lines[1].uuid);
});

test('AC-4: 人の言葉が合わない・AI の文・要約が 200 字を越える・欄が無い時は失敗して台帳を変えない', async (t) => {
  const root = await project(t);
  await setupHumanConversation(root, [{ ai: '集計の単位は日次と月次のどちらにしますか？' }, { human: '月次にしてください。' }]);
  const failures = [
    [{ kind: 'answer', summary: '要約', quote: '日次にしてください。' }, /人の発言に見つかりません/],
    [{ kind: 'answer', summary: '要約', quote: '集計の単位は日次と月次のどちらにしますか？' }, /人の発言に見つかりません/],
    [{ kind: 'answer', summary: 'あ'.repeat(201), quote: '月次にしてください。' }, /200 字以内/],
    [{ kind: 'answer', summary: '要約', quote: 'い'.repeat(201) }, /200 字以内/],
    [{ kind: 'other', summary: '要約', quote: '月次にしてください。' }, /--kind/],
    [{ kind: 'answer', quote: '月次にしてください。' }, /--summary/],
    [{ kind: 'answer', summary: '要約' }, /--quote/],
    [{ kind: 'answer', summary: 'token=abcdefghijklmnop を使う', quote: '月次にしてください。' }, /秘密の値/],
    [{ kind: 'answer', summary: '要約', quote: '月次にしてください。', replaces: 'D-20261207-000000' }, /置き換える判断が台帳にありません/],
  ];
  for (const [options, pattern] of failures) await assert.rejects(add(root, options), pattern, JSON.stringify(options));
  assert.equal(await ledgerText(root), '', '台帳は作られていない');
});

test('AC-4: 駆動役・ループの環境では人の言葉として記録できない（human-route の決まり）', async (t) => {
  const root = await project(t);
  await setupHumanConversation(root, [{ ai: '進めますか？' }, { human: '進めてください。' }]);
  await assert.rejects(add(root, { kind: 'decision', summary: '進める。', quote: '進めてください。' }, { env: { HARNESS_DRIVE_ID: 'd1' } }), /駆動役・自律ループ/);
  assert.equal(await ledgerText(root), '');
});

test('置き換えた判断は消さずに残り、有効な判断・一覧・開始時の文から外れる', async (t) => {
  const root = await project(t);
  await setupHumanConversation(root, [{ human: '月次にしてください。' }, { ai: '月次にします。' }, { human: 'やはり日次に変えてください。' }]);
  const first = await add(root, { kind: 'decision', summary: '集計は月次にする。', quote: '月次にしてください。' });
  const second = await add(root, { kind: 'correction', summary: '集計は日次に改める。', quote: 'やはり日次に変えてください。', replaces: first.id });
  const entries = await readLedger(root);
  assert.equal(entries.length, 2, '古い判断も台帳に残る');
  assert.deepEqual(activeDecisions(entries).map((entry) => entry.id), [second.id]);
  const shown = (await decisionCommand(root, 'list', { _: [] })).text;
  assert.match(shown, new RegExp(`^- ${second.id}.*${first.id} を置き換え`, 'm'));
  assert.doesNotMatch(shown, new RegExp(`^- ${first.id}`, 'm'), '置き換え済みは有効な判断の一覧に出ない');
  const all = (await decisionCommand(root, 'list', { _: [], all: true })).text;
  assert.match(all, new RegExp(`${first.id}.*置き換え済み: ${second.id}`));
  const lines = decisionContextLines(entries).join('\n');
  assert.ok(lines.includes(second.id) && !lines.includes(first.id));
});

test('AC-3: add --candidate と skip --candidate で片付けた候補は数えず、残りの件数が開始時の文に出る', async (t) => {
  const root = await project(t, { tools: true });
  const { transcriptPath, lines } = await setupHumanConversation(root, [{ ai: '集計の単位は日次と月次のどちらにしますか？' }, { human: '月次にしてください。' }]);
  // add で片付ける候補は、候補が持つ会話の記録と発言の識別子で引用を照らす（その発言を指す候補にする）。
  await writeCandidates(root, [{ id: 'C-20261207-aaaaaa', entryId: lines[1].uuid, transcriptPath, conversation: 'claude' },
    { id: 'C-20261207-bbbbbb' }, { id: 'C-20261207-cccccc' }, { id: 'C-20261207-dddddd' }]);
  assert.equal((await pendingCandidates(root)).length, 4);
  const record = await add(root, { kind: 'answer', summary: '月次にする。', quote: '月次にしてください。', candidate: 'C-20261207-aaaaaa' });
  assert.deepEqual(record.candidates, ['C-20261207-aaaaaa']);
  const skip = await skipDecision(root, { reason: '相談の確認だけで決まったことは無い', candidate: 'C-20261207-bbbbbb,C-20261207-cccccc' });
  assert.deepEqual(skip.candidates, ['C-20261207-bbbbbb', 'C-20261207-cccccc']);
  const pending = await pendingCandidates(root);
  assert.deepEqual(pending.map((item) => item.id), ['C-20261207-dddddd']);
  // 片付け済み・無い番号は断る（台帳は変えない）。
  await assert.rejects(skipDecision(root, { reason: '理由', candidate: 'C-20261207-aaaaaa' }), /片付け済み/);
  await assert.rejects(add(root, { kind: 'answer', summary: '要約', quote: '月次にしてください。', candidate: 'C-20261207-ffffff' }), /候補が見つかりません/);
  assert.equal((await readLedger(root)).length, 1);
  const context = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-new', source: 'startup' });
  assert.equal(context.status, 0, context.stderr);
  assert.match(context.output.additionalContext, /未整理の判断の候補が 1 件あります/);
  assert.match(context.output.additionalContext, /decision pending/);
});

test('add --candidate は候補の会話の記録と発言で照らすので、前の会話の候補を次の会話から台帳へ移せる', async (t) => {
  const root = await project(t);
  // 前の会話（Stop が候補を残した会話）。
  const previous = await setupHumanConversation(root, [{ ai: '集計はどうしますか？' }, { human: '売上ではなく粗利で集計してください。\n画面の印刷は今回は範囲外です。' }],
    { session: 'conv-old', name: 'conv-old.jsonl', recordedAt: new Date(Date.now() - 60 * 60 * 1000) });
  // 今の会話（前の会話の人の言葉は無い）。
  await setupHumanConversation(root, [{ ai: '前の会話の候補を片付けます。' }, { human: '候補を片付けてください。' }], { session: 'conv-new', name: 'conv-new.jsonl' });
  await writeCandidates(root, [
    { id: 'C-20261207-a00001', kinds: ['correction'], entryId: previous.lines[1].uuid, transcriptPath: previous.transcriptPath, conversation: 'conv-old',
      entryAt: previous.lines[1].timestamp },
    { id: 'C-20261207-a00002', kinds: ['exclusion'], entryId: 'gone', transcriptPath: join(root, 'gone.jsonl'), conversation: 'conv-gone' },
  ]);
  // 候補を付けない add は今の会話だけで照らすので、前の会話の言葉は通らない（前と同じ）。
  await assert.rejects(add(root, { kind: 'correction', summary: '粗利で集計する。', quote: '売上ではなく粗利で集計してください。' }), /今の会話の人の発言に見つかりません/);
  // 候補の発言に無い言葉（今の会話の言葉でも）は通らない。一部だけの引用も通らない。
  await assert.rejects(add(root, { kind: 'correction', summary: '片付ける。', quote: '候補を片付けてください。', candidate: 'C-20261207-a00001' }),
    /原文が候補 C-20261207-a00001 の人の発言に見つかりません/);
  await assert.rejects(add(root, { kind: 'correction', summary: '粗利。', quote: '粗利で集計', candidate: 'C-20261207-a00001' }), /一部だけです/);
  // 候補の発言の 1 行（文 1 つ）なら通り、台帳には候補の発言の識別子・時刻・会話が残る。
  const record = await add(root, { kind: 'correction', summary: '集計は売上ではなく粗利で行う。', quote: '売上ではなく粗利で集計してください。', candidate: 'C-20261207-a00001' });
  assert.deepEqual(record.candidates, ['C-20261207-a00001']);
  const [entry] = await readLedger(root);
  assert.equal(entry.entryId, previous.lines[1].uuid);
  assert.equal(entry.entryAt, previous.lines[1].timestamp);
  assert.equal(entry.conversation, 'conv-old');
  assert.equal(entry.provider, 'claude');
  // 候補のファイルには人の言葉が入らない（台帳の引用だけに残る）。
  assert.ok(!(await readFile(join(root, CANDIDATES_FILE), 'utf8')).includes('粗利'));
  // 会話の記録がもう無い候補は、分かる言葉で断り、skip を案内する（台帳は変えない）。
  await assert.rejects(add(root, { kind: 'exclusion', summary: '印刷は作らない。', quote: '画面の印刷は今回は範囲外です。', candidate: 'C-20261207-a00002' }),
    (error) => /候補 C-20261207-a00002 の元の会話の記録がありません/.test(error.message) && /decision skip --candidate C-20261207-a00002/.test(error.message) && /台帳は変えていません/.test(error.message));
  assert.equal((await readLedger(root)).length, 1);
  assert.deepEqual((await pendingCandidates(root)).map((item) => item.id), ['C-20261207-a00002']);
  // 駆動役・ループの環境では、候補を付けても人の言葉として記録できない。
  await writeCandidates(root, [{ id: 'C-20261207-a00003', entryId: previous.lines[1].uuid, transcriptPath: previous.transcriptPath, conversation: 'conv-old' }]);
  await assert.rejects(add(root, { kind: 'correction', summary: '粗利。', quote: '売上ではなく粗利で集計してください。', candidate: 'C-20261207-a00003' }, { env: { HARNESS_LOOP_ID: 'l1' } }), /駆動役・自律ループ/);
});

test('add --candidate に複数の候補を渡した時は候補ごとに照らし、1 つでも照らせなければ全体を断って台帳も候補も変えない', async (t) => {
  const root = await project(t);
  const previous = await setupHumanConversation(root, [{ ai: '集計の単位はどちらにしますか？' }, { human: '月次にしてください。日次は作らないでください。' },
    { human: '印刷は範囲外です' }, { human: 'その方針で進めて' }, { human: '月次にしてください。日次は作らないでください。' }], { session: 'conv-old', name: 'conv-old.jsonl' });
  const candidate = (id, index) => ({ id, entryId: previous.lines[index].uuid, transcriptPath: previous.transcriptPath, conversation: 'conv-old', entryAt: previous.lines[index].timestamp });
  await writeCandidates(root, [candidate('C-20261207-b00001', 1), candidate('C-20261207-b00002', 2), candidate('C-20261207-b00003', 3)]);
  await assert.rejects(add(root, { kind: 'decision', summary: '月次で集計する。', quote: '月次にしてください。', candidate: 'C-20261207-b00001,C-20261207-b00002,C-20261207-b00003' }),
    (error) => /渡した候補 3 件のうち 2 件を照らせません（照らせなかった候補: C-20261207-b00002,C-20261207-b00003）/.test(error.message)
      && /別の引用で decision add --candidate/.test(error.message) && /decision skip --candidate C-20261207-b00002,C-20261207-b00003/.test(error.message)
      && /台帳は変えていません/.test(error.message) && !/C-20261207-b00001[^0-9]*を照らせません/.test(error.message));
  assert.equal((await readLedger(root)).length, 0, '台帳は変えない');
  assert.equal((await pendingCandidates(root)).length, 3, '未整理が 3 件のまま');
  // 渡した候補のどれにも引用が合えば、まとめて片付けられる（台帳の発言は最初の候補の物）。
  await writeCandidates(root, [candidate('C-20261207-b00001', 1), candidate('C-20261207-b00004', 4)]);
  const record = await add(root, { kind: 'decision', summary: '月次で集計する。', quote: '月次にしてください。', candidate: 'C-20261207-b00001,C-20261207-b00004' });
  assert.deepEqual(record.candidates, ['C-20261207-b00001', 'C-20261207-b00004']);
  assert.equal((await readLedger(root))[0].entryId, previous.lines[1].uuid);
  assert.equal((await pendingCandidates(root)).length, 0);
});

test('--candidate に同じ番号を重ねて渡しても、台帳の「候補」欄と片付けた候補には 1 回だけ書く（add と skip）', async (t) => {
  const root = await project(t);
  const previous = await setupHumanConversation(root, [{ ai: '集計の単位はどちらにしますか？' }, { human: '月次にしてください。' }], { session: 'conv-old', name: 'conv-old.jsonl' });
  await writeCandidates(root, [{ id: 'C-20261207-d00001', entryId: previous.lines[1].uuid, transcriptPath: previous.transcriptPath, conversation: 'conv-old', entryAt: previous.lines[1].timestamp },
    { id: 'C-20261207-d00002' }]);
  const record = await add(root, { kind: 'answer', summary: '月次で集計する。', quote: '月次にしてください。', candidate: 'C-20261207-d00001,C-20261207-d00001' });
  assert.deepEqual(record.candidates, ['C-20261207-d00001']);
  assert.match(await ledgerText(root), /^- 候補: C-20261207-d00001$/m, '台帳の「候補」欄に同じ番号を 1 回だけ書く');
  assert.deepEqual((await readLedger(root))[0].candidates, ['C-20261207-d00001']);
  const skip = await skipDecision(root, { reason: '決まったことは無い', candidate: 'C-20261207-d00002, C-20261207-d00002' });
  assert.deepEqual(skip.candidates, ['C-20261207-d00002']);
  assert.equal((await pendingCandidates(root)).length, 0);
});

test('開始時の見直し: 場所の記録が 1,000 件あっても、時刻の新しい物から選んで持ち時間の内に終わり、止まった前の会話を見つける', async (t) => {
  const root = await project(t);
  await sweepStarted(root, new Date(Date.now() - 60 * 24 * 60 * 60 * 1000));
  const directory = join(root, '.harness/runtime/conversation');
  await mkdir(directory, { recursive: true });
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  for (let index = 0; index < 1000; index += 1) {
    const file = join(directory, `${createHash('sha256').update(`old-${index}`).digest('hex')}.json`);
    await writeFile(file, JSON.stringify({ schemaVersion: 1, provider: 'claude', transcriptPath: join(root, 'missing', `${index}.jsonl`), recordedAt: old.toISOString() }));
    await utimes(file, old, old);
  }
  const recent = await setupHumanConversation(root, [{ ai: '集計します。' }, { human: '違います。粗利で集計してください。' }],
    { session: 'recent', name: 'recent.jsonl', recordedAt: new Date(Date.now() - 60 * 60 * 1000) });
  await idle(60, recent.transcriptPath, recent.pointerPath);
  const started = performance.now();
  const created = await sweepPreviousConversations(root, { session_id: 'now' }, { env: ENV });
  const elapsed = performance.now() - started;
  t.diagnostic(`場所の記録 1,001 件の見直し: ${elapsed.toFixed(0)} ms`);
  assert.equal(created, 1, '時刻の新しい場所の記録から選ぶので、1,000 件の古い物の中から止まった前の会話を見つける');
  assert.ok(elapsed < SWEEP_TIMEOUT_MS + 500, `持ち時間（${SWEEP_TIMEOUT_MS} ms）の内に終わる: ${elapsed.toFixed(0)} ms`);
  assert.equal((await readdir(directory)).length, 1001, '場所の記録は消さない（人の答えの照らし直しが古い物も使う）');
});

test('開始時: Stop の来なかった前の会話の、見た所より後の印のある人の発言を候補にし、件数を開始時の文に含める（今の会話は見ない）', async (t) => {
  const root = await project(t, { tools: true });
  await sweepStarted(root);
  // 前の会話 A: Stop が来ないまま終わった（見た所が無い）。最後のまとまりに訂正の印。15 分前から止まっている。
  const a = await setupHumanConversation(root, [{ ai: '集計します。' }, { human: '違います。売上ではなく粗利で集計してください。' }, { ai: '直します。（許可待ちで中断）' }],
    { session: 'conv-a', name: 'conv-a.jsonl', recordedAt: new Date(Date.now() - 15 * 60 * 1000) });
  await idle(15, a.transcriptPath, a.pointerPath);
  // 前の会話 B: Stop で最後の人の発言まで見た（見た所がある）。新しい人の発言は無い。
  const bLines = [{ ai: '確認します。' }, { human: '印刷の機能は作らないでください。' }, { ai: '作りません。' }];
  const b = await setupHumanConversation(root, bLines, { session: 'conv-b', name: 'conv-b.jsonl', recordedAt: new Date(Date.now() - 14 * 60 * 1000) });
  await idle(14, b.transcriptPath, b.pointerPath);
  await mkdir(join(root, '.harness/runtime/decisions/seen'), { recursive: true });
  await writeFile(join(root, '.harness/runtime/decisions/seen', `${createHash('sha256').update(b.transcriptPath).digest('hex')}.json`),
    JSON.stringify({ schemaVersion: 1, lastHumanId: b.lines[1].uuid, transcriptBytes: 1, conversation: 'conv-b' }));
  // 今の会話 C（resume で同じ会話を開く時も見ない）。
  const c = await setupHumanConversation(root, [{ ai: '始めます。' }, { human: 'グラフは作らないでください。' }], { session: 'conv-c', name: 'conv-c.jsonl' });
  const context = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-c', transcript_path: c.transcriptPath, cwd: root, source: 'resume' });
  assert.equal(context.status, 0, context.stderr);
  const pending = await pendingCandidates(root);
  assert.deepEqual(pending.map((item) => item.entryId), [a.lines[1].uuid], '前の会話 A の発言だけ');
  assert.equal(pending[0].conversation, 'conv-a');
  assert.ok(pending[0].kinds.includes('correction'));
  assert.ok(!(await readFile(join(root, CANDIDATES_FILE), 'utf8')).includes('粗利'), '本文は候補に入れない');
  assert.match(context.output.additionalContext, /未整理の判断の候補が 1 件あります/, '見直しで残した候補も開始時の文の件数に入る');
  // もう一度開いても、変わっていない会話は作り直さない。会話 C はまだ動いている（10 分以内に更新された）ので conv-d から見ても見直さない。
  hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-d', source: 'startup' });
  assert.equal((await pendingCandidates(root)).length, 1, '動いている会話 C は見直さず、A は作り直さない');
  // C が 10 分以上止まった後なら、conv-e から見て C は前の会話なので候補になる。
  await idle(11, c.transcriptPath, c.pointerPath);
  await writeFile(c.pointerPath, JSON.stringify({ schemaVersion: 1, provider: 'claude', transcriptPath: c.transcriptPath, recordedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() }));
  await idle(11, c.pointerPath);
  hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-e', source: 'startup' });
  assert.equal((await pendingCandidates(root)).length, 2, '止まった会話 C は conv-e から見ると前の会話なので候補になる。A は作り直さない');
  // 残した候補は、次の会話から add --candidate で台帳へ移せる。
  const moved = await add(root, { kind: 'correction', summary: '集計は粗利で行う。', quote: '違います。売上ではなく粗利で集計してください。', candidate: pending[0].id });
  assert.equal((await readLedger(root)).find((entry) => entry.id === moved.id).conversation, 'conv-a');
});

test('開始時の見直し: 台帳への書き込みがその会話にあれば候補にせず、持ち時間が無ければ打ち切って開始を妨げない', async (t) => {
  const root = await project(t, { tools: true });
  await sweepStarted(root);
  const first = await setupHumanConversation(root, [{ ai: '集計します。' }, { human: 'この方針で進めてください。' }], { session: 'conv-a', name: 'conv-a.jsonl', recordedAt: new Date(Date.now() - 15 * 60 * 1000) });
  // その会話で台帳への書き込み（skip）があった（会話 A の場所が一番新しいので A の書き込み）。
  await skipDecision(root, { reason: '作業の指示だけで決まったことは無い' });
  await idle(15, first.transcriptPath, first.pointerPath);
  assert.equal(await sweepPreviousConversations(root, { session_id: 'conv-z' }, { env: ENV }), 0);
  assert.equal((await pendingCandidates(root)).length, 0);
  // 持ち時間が過ぎていれば何も読まずに 0（例外を投げない）。
  const other = await project(t);
  await sweepStarted(other);
  const second = await setupHumanConversation(other, [{ ai: '集計します。' }, { human: '違います。粗利で集計してください。' }], { session: 'conv-a', name: 'conv-a.jsonl', recordedAt: new Date(Date.now() - 15 * 60 * 1000) });
  await idle(15, second.transcriptPath, second.pointerPath);
  assert.equal(await sweepPreviousConversations(other, { session_id: 'conv-z' }, { env: ENV, deadline: Date.now() - 1 }), 0);
  assert.equal((await pendingCandidates(other)).length, 0);
  // 駆動役・ループの環境では見直さない。
  assert.equal(await sweepPreviousConversations(other, { session_id: 'conv-z' }, { env: { HARNESS_DRIVE_ID: 'd1' } }), 0);
  assert.equal(await sweepPreviousConversations(other, { session_id: 'conv-z' }, { env: ENV }), 1);
});

test('decision skip は理由と時刻と会話の ID だけを Git の外に残し、人の言葉を残さない', async (t) => {
  const root = await project(t);
  await setupHumanConversation(root, [{ ai: '確認します。' }, { human: '今日の売上の数字を見せて。' }]);
  await assert.rejects(skipDecision(root, {}), /--reason/);
  const record = await skipDecision(root, { reason: '数字を見せただけで決まったことは無い' });
  assert.deepEqual(Object.keys(record).sort(), ['at', 'candidates', 'conversation', 'reason', 'schemaVersion']);
  const text = await readFile(join(root, '.harness/runtime/decisions/skips.jsonl'), 'utf8');
  assert.ok(!text.includes('今日の売上の数字を見せて'), '人の言葉は残さない');
  assert.equal(await ledgerText(root), '', '台帳（Git で追跡）には書かない');
});

test('decision pending は会話の記録があれば人の発言を見せ、無ければ「元の会話の記録が無い」と出す', async (t) => {
  const root = await project(t);
  const { transcriptPath, lines } = await setupHumanConversation(root, [{ ai: '集計はどうしますか？' }, { human: '売上ではなく粗利で集計してください。' }]);
  await writeCandidates(root, [
    { id: 'C-20261207-111111', kinds: ['correction', 'decision'], entryId: lines[1].uuid, transcriptPath },
    { id: 'C-20261207-222222', kinds: ['exclusion'], entryId: 'gone', transcriptPath: join(root, 'gone.jsonl') },
  ]);
  const text = (await decisionCommand(root, 'pending', { _: [] })).text;
  assert.match(text, /未整理の判断の候補: 2 件/);
  assert.match(text, /C-20261207-111111［訂正・判断］/);
  assert.match(text, /人の発言: 売上ではなく粗利で集計してください。/);
  assert.match(text, /C-20261207-222222［やらないこと］[^\n]*\n- 元の会話の記録が無い/);
});

test('CLI: decision add・list・pending・skip を tools/harness.mjs から呼べ、照合の失敗は終了 1 で台帳を変えない', async (t) => {
  const root = await project(t, { tools: true });
  await setupHumanConversation(root, [{ ai: '印刷の機能は作りますか？' }, { human: '印刷の機能は今回は作らないでください。' }]);
  const failed = cli(root, ['decision', 'add', '--kind', 'exclusion', '--summary', '印刷は作らない。', '--quote', '印刷も作ってください。']);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /人の発言に見つかりません/);
  assert.equal(await ledgerText(root), '');
  const added = cli(root, ['decision', 'add', '--kind', 'exclusion', '--summary', '印刷の機能は今回は作らない。', '--quote', '印刷の機能は今回は作らないでください。']);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /判断を台帳に残しました: D-\d{8}-[0-9a-f]{6}［やらないこと］/);
  const listed = cli(root, ['decision', 'list']);
  assert.match(listed.stdout, /有効な判断 1 件/);
  assert.match(listed.stdout, /印刷の機能は今回は作らない。/);
  assert.match(cli(root, ['decision', 'pending']).stdout, /未整理の判断の候補はありません/);
  const skipped = cli(root, ['decision', 'skip', '--reason', '確認だけ']);
  assert.equal(skipped.status, 0, skipped.stderr);
  const wrong = cli(root, ['decision', 'add', '--kind', 'exclusion', '--unknown', 'x']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /指定できるのは/);
  assert.match(cli(root, ['help']).stdout, /decision add --kind decision\|answer\|correction\|exclusion/);
});

// Copilot の hook の入力は、依頼の時（userPromptSubmitted）と道具の前（preToolUse）に会話の記録の場所を持たない（持つのは停止だけ）。
// hook は、Copilot の置き場（COPILOT_HOME）の session-state/<会話の ID>/events.jsonl が実在すれば、その場所を残す。
test('CLI: Copilot の hook の入力に会話の記録の場所が無くても、Copilot の置き場の events.jsonl が実在すれば場所が残り、decision add --quote が人の発言と照らせる', async (t) => {
  const root = await project(t, { tools: true });
  const session = '6b1f0c2a-1111-4222-8333-444455556666';
  const home = join(root, '.harness', 'test-copilot-home');
  const events = await writeTranscript(root, transcriptLines('copilot', [{ ai: '印刷の機能は作りますか？' }, { human: '印刷の機能は今回は作らないでください。' }]),
    { path: join(home, 'session-state', session, 'events.jsonl') });
  const env = { COPILOT_HOME: home };
  const args = ['decision', 'add', '--kind', 'exclusion', '--summary', '印刷の機能は今回は作らない。', '--quote', '印刷の機能は今回は作らないでください。'];
  // hook が場所を残す前は、今までどおり断る（照合と失敗の文は変えていない）。
  const refused = cli(root, args, env);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /今の会話の記録の場所が見つかりません（hook が場所を残していません）/);
  assert.equal(await ledgerText(root), '');
  // 依頼の時の入力（実物の形: sessionId・timestamp・cwd・prompt。transcriptPath は無い）。
  const routed = hook(root, 'route', { sessionId: session, timestamp: Date.now(), cwd: root, prompt: '印刷の機能は今回は作らないでください。' }, env, 'copilot');
  assert.equal(routed.status, 0, routed.stderr);
  const file = join(root, '.harness/runtime/conversation', `${createHash('sha256').update(session).digest('hex')}.json`);
  const pointer = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual({ provider: pointer.provider, transcriptPath: pointer.transcriptPath }, { provider: 'copilot', transcriptPath: events });
  assert.ok(!(await readFile(file, 'utf8')).includes('印刷'), '場所の記録に本文を残さない');
  // 道具の前の入力（実物の形: toolCallId・toolName・toolArgs。transcriptPath は無い）でも、場所はそのままで時刻が新しくなる。
  await writeFile(file, `${JSON.stringify({ ...pointer, recordedAt: '2026-12-01T00:00:00.000Z' }, null, 2)}\n`);
  assert.equal(cli(root, args, env).status, 1, '前提: 場所の記録が古い（10 分より前）間は断る');
  const tool = hook(root, 'policy', { sessionId: session, timestamp: Date.now(), cwd: root, toolCallId: 'call-1', toolName: 'powershell', toolArgs: { command: 'git status' } }, env, 'copilot');
  assert.equal(tool.status, 0, tool.stderr);
  const renewed = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(renewed.transcriptPath, events);
  assert.ok(Date.parse(renewed.recordedAt) > Date.parse('2026-12-01T00:00:00.000Z'));
  // 人の発言にある言葉は通り、無い言葉は今までどおり断る。
  const wrong = cli(root, ['decision', 'add', '--kind', 'exclusion', '--summary', '印刷は作る。', '--quote', '印刷も作ってください。'], env);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /人の発言に見つかりません/);
  const added = cli(root, args, env);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /判断を台帳に残しました: D-\d{8}-[0-9a-f]{6}［やらないこと］/);
});

test('AC-5・AC-9: 開始時の文に台帳の有効な判断（10 件、やらないこと・訂正が先、置き換え済みを除く）が入り、台帳に残す決まりの文がある', async (t) => {
  const root = await project(t, { tools: true });
  const turns = [];
  for (let index = 1; index <= 12; index += 1) turns.push({ ai: `案 ${index} です。` }, { human: `案 ${index} にしてください。` });
  await setupHumanConversation(root, turns);
  const base = Date.now();
  const ids = [];
  for (let index = 1; index <= 12; index += 1) {
    const kind = index === 1 ? 'exclusion' : index === 2 ? 'correction' : 'decision';
    const record = await add(root, { kind, summary: `判断 ${String(index).padStart(2, '0')} の要約。`, quote: `案 ${index} にしてください。`,
      ...(index === 12 ? { replaces: ids[10] } : {}) }, { now: new Date(base + index * 1000) });
    ids.push(record.id);
  }
  const context = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-1', source: 'startup' });
  assert.equal(context.status, 0, context.stderr);
  const message = context.output.additionalContext;
  assert.ok(Array.from(message).length <= 4000, `長さ ${Array.from(message).length}`);
  assert.ok(!message.includes('相談・調査だけなら読むだけでよく、作業記録も不要'), '古い文が無い');
  assert.match(message, /相談・調査だけなら作業記録は不要。ただし会話で決まったこと（判断・人の答え・訂正・やらないこと）は判断の台帳に残す（node tools\/harness\.mjs decision add）/);
  const shown = message.split('\n').filter((line) => /^- D-\d{8}-/.test(line));
  assert.equal(shown.length, 10, shown.join('\n'));
  // やらないこと・訂正が先（その中は新しい順）。
  assert.match(shown[0], /［訂正］判断 02/);
  assert.match(shown[1], /［やらないこと］判断 01/);
  assert.match(shown[2], /判断 12/, '残りは新しい順');
  assert.ok(!message.includes(ids[10]), '置き換え済みの判断は入らない');
  assert.ok(shown.every((line) => Array.from(line).length <= 200));
  assert.ok(!/compact（要約）の後です/.test(message), 'compact でなければ出さない');
});

test('AC-5: 開始時の文が 4,000 字を越える時は後ろ（作業の状況の詳細）から省き、省いた旨と全文の場所を出す', async (t) => {
  const root = await project(t, { tools: true });
  await mkdir(join(root, 'work/sessions'), { recursive: true });
  for (let index = 1; index <= 5; index += 1) {
    const long = `長い現在地の説明 ${index} `.repeat(40);
    await writeFile(join(root, 'work/sessions', `S-${index}.md`), [
      '---', `id: S-${index}`, `title: 作業 ${index}`, 'status: active', 'intent: build', `updated: 2026-12-0${index}T00:00:00Z`, '---', '',
      `## 記録 2026-12-0${index}T00:00:00Z`, '', `- 要約: ${long}`, `- 次: ${long}`, `- 停止理由: ${long}`, ''].join('\n'));
  }
  const context = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-1' });
  assert.equal(context.status, 0, context.stderr);
  const message = context.output.additionalContext;
  assert.ok(Array.from(message).length <= 4000, `長さ ${Array.from(message).length}`);
  assert.match(message, /上限 4,000 字を越えたため、ここから後を省きました。全文: node tools\/harness\.mjs context、判断の台帳の全件: node tools\/harness\.mjs decision list/);
  assert.match(message, /orchestrate-work/, '決まりの文は残る');
  assert.match(message, /## S-/, '先頭の作業記録は残る');
});

test('AC-5: 開始時の文は 決まりの文 → 注目の作業記録 → 台帳 → 候補 の順で、上限を越えたら台帳の側から省き、注目の作業記録の現在・次を落とさない', async (t) => {
  const root = await project(t, { tools: true });
  await mkdir(join(root, 'work/sessions'), { recursive: true });
  for (let index = 1; index <= 2; index += 1) {
    const long = (label) => `${label} ${index} `.repeat(30);
    await writeFile(join(root, 'work/sessions', `S-${index}.md`), [
      '---', `id: S-${index}`, `title: 作業 ${index}`, 'status: active', 'intent: build', `updated: 2026-12-0${index}T00:00:00Z`, '---', '',
      `## 記録 2026-12-0${index}T00:00:00Z`, '', `- 要約: ${long('現在地の説明')}`, `- 次: ${long('次の作業の説明')}`, `- 停止理由: ${long('止まっている理由')}`, ''].join('\n'));
  }
  const turns = [];
  for (let index = 1; index <= 10; index += 1) turns.push({ ai: `案 ${index} です。` }, { human: `案 ${index} にしてください。` });
  await setupHumanConversation(root, turns);
  for (let index = 1; index <= 10; index += 1) {
    await add(root, { kind: 'decision', summary: `判断 ${String(index).padStart(2, '0')} の要約。${'長い説明'.repeat(45)}`, quote: `案 ${index} にしてください。` });
  }
  await writeCandidates(root, [{ id: 'C-20261207-c00001' }]);
  const context = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-1', source: 'startup' }, { HARNESS_SESSION_ID: 'S-1' });
  assert.equal(context.status, 0, context.stderr);
  const message = context.output.additionalContext;
  assert.ok(Array.from(message).length <= 4000, `長さ ${Array.from(message).length}`);
  const lines = message.split('\n');
  const current = lines.findIndex((line) => line.startsWith('- 現在: 現在地の説明 1'));
  const next = lines.findIndex((line) => line.startsWith('- 次: 次の作業の説明 1'));
  const ledger = lines.findIndex((line) => line.startsWith('判断の台帳（有効な判断'));
  const pending = lines.findIndex((line) => line.includes('未整理の判断の候補が 1 件あります'));
  assert.ok(lines.findIndex((line) => line.includes('orchestrate-work')) < current, '決まりの文が先');
  assert.ok(current > 0 && next > current, '注目の作業記録の現在・次が残る');
  assert.ok(lines[current].includes('現在地の説明 1 '.repeat(10).trim()) && lines[next].includes('次の作業の説明 1 '.repeat(10).trim()), '現在・次は省かない');
  assert.ok(ledger > next, '台帳は作業記録の後');
  assert.ok(pending > ledger, '候補の件数は台帳の後で、省かない');
  const shown = lines.filter((line) => /^- D-\d{8}-/.test(line));
  assert.ok(shown.length >= 1 && shown.length < 10, `台帳の行を省く: ${shown.length} 件`);
  assert.match(message, new RegExp(`判断の台帳の ${10 - shown.length} 件を省きました。全件: node tools/harness\\.mjs decision list`));
  assert.ok(!message.includes('ここから後を省きました'), '作業の状況は省かない（台帳の側だけで収まる）');
});

test('AC-6: compact の印は会話の ID ごとに書かれ、その会話の開始時に台帳を確かめる 1 行が入り、その会話の分だけ消える', async (t) => {
  const root = await project(t, { tools: true });
  const marks = join(root, '.harness/runtime/decisions/compact');
  for (const id of ['conv-1', 'conv-2']) assert.equal(hook(root, 'compact', { hook_event_name: 'PreCompact', session_id: id }).status, 0);
  assert.deepEqual((await readdir(marks)).sort(), ['conv-1.json', 'conv-2.json']);
  hook(root, 'compact', { hook_event_name: 'PreCompact', session_id: '../bad id' });
  assert.deepEqual((await readdir(marks)).sort(), ['conv-1.json', 'conv-2.json'], 'ファイル名に使えない ID は書かない');
  const other = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-3', source: 'startup' }).output.additionalContext;
  assert.ok(!other.includes('compact（要約）の後です'));
  const after = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-1', source: 'startup' }).output.additionalContext;
  assert.match(after, /compact（要約）の後です。compact の前に決まったこと（判断・人の答え・訂正・やらないこと）が判断の台帳にあるかを確かめ/);
  assert.deepEqual(await readdir(marks), ['conv-2.json'], 'その会話の印だけ消える');
  const again = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-1', source: 'resume' }).output.additionalContext;
  assert.ok(!again.includes('compact（要約）の後です'), '一度読んだ印は残らない');
  const bySource = hook(root, 'context', { hook_event_name: 'SessionStart', session_id: 'conv-9', source: 'compact' }).output.additionalContext;
  assert.match(bySource, /compact（要約）の後です/, 'source: compact でも出す');
});

test('add --candidate: 引こうとした文が 200 字を超えていて求める形では残せない時は、1 回で「長すぎて引用できない。別の文か skip」と分かる（字数の上限と照合の決まりは変えない）', async (t) => {
  const root = await project(t);
  // 頁でまとめた答えの形（文の区切りが最後にしか無い、長い 1 行）と、長い文と短い文が並ぶ発言。
  const items = Array.from({ length: 12 }, (_, at) => `B-${String(at + 1).padStart(2, '0')} 確かめる項目の名前その ${at + 1}: ○`);
  const pasted = `確認の答え（地域別の売り上げ分析・版 0123456789ab） ｜ ${items.join(' ｜ ')} ｜ この内容で合意します。`;
  assert.ok(Array.from(pasted).length > 250, '1 行が 250 字を超える');
  const long = `集計の単位は${'部門と地域と商品の分類と担当者と'.repeat(14)}月ごとにまとめてください。`;
  assert.ok(Array.from(long).length > 200);
  const talk = await setupHumanConversation(root, [{ ai: '頁で選んで貼ってください。' }, { human: pasted }, { ai: '集計はどうしますか？' }, { human: `${long}締め日は月末にしてください。` }]);
  await writeCandidates(root, [
    { id: 'C-20261207-b00001', entryId: talk.lines[1].uuid, transcriptPath: talk.transcriptPath, conversation: 'conv-long', entryAt: talk.lines[1].timestamp },
    { id: 'C-20261207-b00002', entryId: talk.lines[3].uuid, transcriptPath: talk.transcriptPath, conversation: 'conv-long', entryAt: talk.lines[3].timestamp },
  ]);
  // 全体を引く: 字数の上限で断る（上限は変えない）。断りの文に、残せない事と skip の手がある。
  await assert.rejects(add(root, { kind: 'answer', summary: '頁の答え。', quote: pasted, candidate: 'C-20261207-b00001' }), (error) => {
    assert.match(error.message, /--quote は 200 字以内です/);
    assert.match(error.message, /長すぎて引用できません/);
    assert.match(error.message, /decision skip --candidate C-20261207-b00001 --reason/);
    return true;
  });
  // 文の一部を引く: 照合で断る（決まりは変えない）。発言に 200 字以内で引ける文が無いので、skip だけを案内する。
  await assert.rejects(add(root, { kind: 'answer', summary: '頁の答え。', quote: 'B-01 確かめる項目の名前その 1: ○', candidate: 'C-20261207-b00001' }), (error) => {
    assert.match(error.message, /一部だけです/);
    assert.match(error.message, /この発言は長すぎて引用できません/);
    assert.match(error.message, /この発言には 200 字以内で引ける文がありません。decision skip --candidate C-20261207-b00001 --reason/);
    assert.doesNotMatch(error.message, /decision pending でその発言を見て/, '引き直しを案内しない（どう引いても残せない）');
    assert.match(error.message, /台帳は変えていません/);
    return true;
  });
  // 長い文と短い文が並ぶ発言: 長い文の一部は断り、別の文か skip を案内する。短い文は今までどおり残せる。
  await assert.rejects(add(root, { kind: 'answer', summary: '月ごと。', quote: '月ごとにまとめてください。', candidate: 'C-20261207-b00002' }), (error) => {
    assert.match(error.message, /この発言は長すぎて引用できません/);
    assert.match(error.message, /発言の中の別の文（200 字以内の 1 行か文 1 つ全体）を選ぶか、decision skip --candidate C-20261207-b00002 --reason/);
    return true;
  });
  assert.equal(await ledgerText(root), '', 'ここまで台帳は変わらない');
  // 200 字以内の文の一部だけの引用は、今までどおりの案内（引き直す）。
  await assert.rejects(add(root, { kind: 'answer', summary: '締め日。', quote: '締め日は月末', candidate: 'C-20261207-b00002' }), (error) => {
    assert.match(error.message, /一部だけです/);
    assert.match(error.message, /decision pending でその発言を見て/);
    assert.doesNotMatch(error.message, /長すぎて引用できません/);
    return true;
  });
  const record = await add(root, { kind: 'answer', summary: '締め日は月末。', quote: '締め日は月末にしてください。', candidate: 'C-20261207-b00002' });
  assert.deepEqual(record.candidates, ['C-20261207-b00002']);
  // skip で片付けられる（行き止まりにならない）。
  await skipDecision(root, { reason: '頁の答えは合意の記録にある', candidate: 'C-20261207-b00001' });
  assert.deepEqual(await pendingCandidates(root), []);
});
