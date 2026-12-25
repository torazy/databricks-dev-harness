// 会話の長さと推定の費用の計測（statusLine）と、区切りで新しい会話を勧める案内（Stop）の試験。
// どの試験も一時フォルダーに作った案件の形の中で動かし、本物の ~/.claude や利用者の設定を読まない・書かない。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { claudeAssistant, claudeHuman, copilotAssistant, copilotHuman } from './helpers/human-route-fixture.mjs';
import { blockReasonDigest, markCompacted, readUsage, statusLine, statusLineValues, stopGuidance, endsWithQuestion, DEFAULT_THRESHOLDS, TRANSCRIPT_BYTES_PER_TOKEN } from '../tools/lib/session-usage.mjs';
import { bindConversation } from '../tools/lib/work-claims.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SESSION = 'b7f3c2a0-1d2e-4f00-9a11-000000000001';
const HUMAN_AT = '2026-12-07T01:00:00.000Z';
const AFTER = '2026-12-07T01:05:00.000Z';
const BEFORE = '2026-12-07T00:55:00.000Z';
const NOW = new Date('2026-12-07T01:06:00.000Z');
// 作業記録を作った時刻（checkpoint はこれより後。作っただけの作業記録と分ける）。
const STARTED = '2026-12-07T00:10:00.000Z';

async function fixture(t, { tools = false } = {}) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-session-usage-'));
  t.after(async () => {
    assert.ok(root.startsWith(`${base}${sep}`));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ name: 'demo' }));
  await mkdir(join(root, 'home'), { recursive: true });
  if (tools) {
    await mkdir(join(root, 'tools'), { recursive: true });
    await cp(join(repository, 'tools/agent-hook.mjs'), join(root, 'tools/agent-hook.mjs'));
    await cp(join(repository, 'tools/lib'), join(root, 'tools/lib'), { recursive: true });
  }
  return root;
}

async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

// 利用者の設定・本物の HOME を読まないよう、HOME を一時フォルダーに向け、ハーネスの環境変数を空にする。
function cleanEnv(root, extra = {}) {
  const env = { ...process.env, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'home', '.claude'),
    HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', HARNESS_DRIVE_ID: '', HARNESS_DRIVE_TASK: '', HARNESS_DRIVE_REVIEW: '', ...extra };
  delete env.HARNESS_STATUSLINE_CHAIN;
  delete env.HARNESS_STATUSLINE_CHAINED;
  if (extra.HARNESS_STATUSLINE_CHAIN) env.HARNESS_STATUSLINE_CHAIN = extra.HARNESS_STATUSLINE_CHAIN;
  return env;
}

function hook(root, action, input, { provider = 'claude', env = {} } = {}) {
  const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), action, '--provider', provider], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 15_000, input: typeof input === 'string' ? input : JSON.stringify(input), env: cleanEnv(root, env),
  });
  return result;
}

function statusInput(extra = {}) {
  return {
    session_id: SESSION, transcript_path: '/nonexistent/transcript.jsonl', model: { display_name: 'Opus' },
    context_window: { total_input_tokens: 900_000, context_window_size: 200_000, used_percentage: 91,
      current_usage: { input_tokens: 2_000, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 170_000, output_tokens: 300 } },
    cost: { total_cost_usd: 6.4 }, ...extra,
  };
}

// 区切りの前提: 開いている作業記録（作った後に checkpoint がある）の checkpoint が人の発言より後、会話の記録に人の発言 3 回（下限）、
// 受領に閾値を越えた値。人の発言の最後は HUMAN_AT。
const DEFAULT_ASKS = ['売上の画面はどこにありますか？', '一覧の並び順はどうなっていますか？', '集計の結果はどう見えますか？'];
async function longConversation(root, { checkpoint = AFTER, started = STARTED, gate = null, asks = DEFAULT_ASKS, context = 182_000, cost = 6.4, baseline = 0, provider = 'claude', title = '売上画面の改修' } = {}) {
  await put(root, 'work/sessions/S-20261207-demo.md', `---\nid: S-20261207-demo\ntitle: ${title}\nstatus: active\n${gate ? `gate_status: ${gate}\n` : ''}started: ${started}\nlast_checkpoint: ${checkpoint}\n---\n# 作業記録\n`);
  const times = asks.map((_, index) => (index === asks.length - 1 ? HUMAN_AT : new Date(Date.parse('2026-12-07T00:20:00.000Z') + index * 60_000).toISOString()));
  const lines = asks.flatMap((ask, index) => (provider === 'claude'
    ? [claudeHuman(ask, { timestamp: times[index] }), claudeAssistant(index === asks.length - 1 ? '集計を直しました。' : '直しました。')]
    : [copilotHuman(ask, { timestamp: times[index] }), copilotAssistant(index === asks.length - 1 ? '集計を直しました。' : '直しました。')]));
  const transcript = join(root, 'home', 'transcript.jsonl');
  await writeFile(transcript, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  await put(root, `.harness/runtime/usage/${SESSION}.json`, { schemaVersion: 1, sessionId: SESSION, startedAt: '2026-12-07T00:00:00.000Z',
    context: { latestTokens: context, maxTokens: context, source: 'statusline' }, cost: { totalUsd: cost, baselineUsd: baseline, estimated: true } });
  return provider === 'claude' ? { session_id: SESSION, transcript_path: transcript } : { sessionId: SESSION, transcriptPath: transcript };
}

const guidance = (root, input, options = {}) => stopGuidance(root, input, { env: {}, now: NOW, pendingCandidates: async () => [], ...options });
// 同じ閾値で 2 回出さないための印のファイル（出した時だけ置く）。
const guidanceMarks = async (root) => (await readdir(join(root, '.harness/runtime/usage')).catch(() => [])).filter((name) => name.includes('.guidance-'));

// ---- AC-7: statusLine ----

test('statusLine は文脈の量と推定の費用を会話の ID ごとのファイルに書き、1 行を返す', async (t) => {
  const root = await fixture(t, { tools: true });
  const result = hook(root, 'statusline', statusInput());
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '文脈 18.2万 / 推定 $6.40\n');
  const usage = JSON.parse(await readFile(join(root, `.harness/runtime/usage/${SESSION}.json`), 'utf8'));
  assert.equal(usage.sessionId, SESSION);
  assert.equal(usage.provider, 'claude');
  assert.equal(usage.context.latestTokens, 182_000);
  assert.equal(usage.context.maxTokens, 182_000);
  assert.equal(usage.context.windowSize, 200_000);
  assert.equal(usage.context.cumulativeInputTokens, 900_000, '累計の入力は文脈と分けて残す');
  assert.equal(usage.cost.totalUsd, 6.4);
  assert.ok(usage.startedAt && usage.updatedAt);
  // 文脈が小さくなっても最大は残る。
  const smaller = statusInput({ context_window: { context_window_size: 200_000, current_usage: { input_tokens: 40_000 } }, cost: { total_cost_usd: 7 } });
  assert.equal(hook(root, 'statusline', smaller).stdout, '文脈 4.0万 / 推定 $7.00\n');
  const after = await readUsage(root, SESSION);
  assert.equal(after.context.latestTokens, 40_000);
  assert.equal(after.context.maxTokens, 182_000);
  assert.equal(after.cost.baselineUsd, 6.4, '増分の基準は初めて見た費用');
});

test('statusLine は壊れた入力・空の入力でも終了コード 0 で終わり、何も書かない', async (t) => {
  const root = await fixture(t, { tools: true });
  for (const raw of ['{not json', '', '[]', 'null', JSON.stringify({ session_id: SESSION, context_window: 'x', cost: 5 })]) {
    const result = hook(root, 'statusline', raw);
    assert.equal(result.status, 0, `${raw}: ${result.stderr}`);
    assert.doesNotMatch(result.stdout, /deny|permissionDecision/, '壊れた入力でも policy の deny を返さない');
  }
  const written = await readdir(join(root, '.harness/runtime/usage')).catch(() => []);
  assert.deepEqual(written, []);
});

test('statusLine はファイル名に使えない会話の ID では書かず、表示は返す', async (t) => {
  const root = await fixture(t, { tools: true });
  for (const id of ['../escape', 'a/b', 'x'.repeat(200), 'C:\\x', '']) {
    const result = hook(root, 'statusline', statusInput({ session_id: id }));
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '文脈 18.2万 / 推定 $6.40\n');
  }
  assert.deepEqual(await readdir(join(root, '.harness/runtime/usage')).catch(() => []), []);
  assert.deepEqual((await readdir(root)).sort(), ['home', 'product.config.json', 'tools'], '案件の中に別の場所のファイルを作らない');
});

test('statusLine は Copilot の形（欄が無い・camelCase）でも無い物として扱う', async (t) => {
  const root = await fixture(t, { tools: true });
  const result = hook(root, 'statusline', { sessionId: SESSION, contextWindow: { usedPercentage: 50, contextWindowSize: 128_000 } }, { provider: 'copilot' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '文脈 6.4万\n');
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.provider, 'copilot');
  assert.equal(usage.context.latestTokens, 64_000);
  assert.equal(usage.cost, undefined);
  // 文脈も費用も無い入力は、空の表示で 0 で終わる。
  const empty = hook(root, 'statusline', { sessionId: SESSION, model: { id: 'x' } }, { provider: 'copilot' });
  assert.equal(empty.status, 0);
  assert.equal(empty.stdout, '');
  assert.deepEqual(statusLineValues({ context_window: { current_usage: {} } }).contextTokens, null);
});

test('つなぎ: 設定に書いた利用者の statusLine を先に動かし、その後ろにこちらの表示をつなぐ', async (t) => {
  const root = await fixture(t, { tools: true });
  const script = join(root, 'home', 'mine.mjs');
  // 入力を stdin で受け取れることも確かめる（会話の ID の長さを出す）。
  await writeFile(script, "let raw='';process.stdin.on('data',c=>raw+=c);process.stdin.on('end',()=>{const id=JSON.parse(raw).session_id;process.stdout.write('私の表示 '+id.length+'\\n');});");
  await put(root, '.harness/local.json', { schemaVersion: 1, session: { statusLineChain: [process.execPath, script] } });
  const result = hook(root, 'statusline', statusInput());
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `私の表示 ${SESSION.length} | 文脈 18.2万 / 推定 $6.40\n`);
  // 環境変数（シェルで動かす文字列）が設定より先。
  const other = join(root, 'home', 'other.mjs');
  await writeFile(other, "process.stdout.write('環境の表示');");
  const viaEnv = hook(root, 'statusline', statusInput(), { env: { HARNESS_STATUSLINE_CHAIN: `"${process.execPath}" "${other}"` } });
  assert.equal(viaEnv.stdout, '環境の表示 | 文脈 18.2万 / 推定 $6.40\n');
  // product.config.json の session.statusLineChain も読む（local.json が無い時）。
  await rm(join(root, '.harness/local.json'));
  await put(root, 'product.config.json', { name: 'demo', session: { statusLineChain: [process.execPath, other] } });
  assert.equal(hook(root, 'statusline', statusInput()).stdout, '環境の表示 | 文脈 18.2万 / 推定 $6.40\n');
});

test('つなぎ: 利用者の statusLine が失敗・遅い・自分自身の時は、こちらの表示だけを返す', async (t) => {
  const root = await fixture(t, { tools: true });
  const failing = join(root, 'home', 'fail.mjs');
  await writeFile(failing, "process.stdout.write('出してはいけない');process.exit(3);");
  await put(root, '.harness/local.json', { session: { statusLineChain: [process.execPath, failing] } });
  assert.equal(hook(root, 'statusline', statusInput()).stdout, '文脈 18.2万 / 推定 $6.40\n');
  const slow = join(root, 'home', 'slow.mjs');
  await writeFile(slow, "setTimeout(()=>process.stdout.write('遅い表示'),5000);");
  await put(root, '.harness/local.json', { session: { statusLineChain: [process.execPath, slow] } });
  const started = Date.now();
  const result = hook(root, 'statusline', statusInput());
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '文脈 18.2万 / 推定 $6.40\n');
  assert.ok(Date.now() - started < 5000, '遅いつなぎを待ち続けない');
  // つなぎにこのコマンド自身を書いても循環しない。
  await put(root, '.harness/local.json', { session: { statusLineChain: [process.execPath, join(root, 'tools/agent-hook.mjs'), 'statusline'] } });
  assert.equal(hook(root, 'statusline', statusInput()).stdout, '文脈 18.2万 / 推定 $6.40 | 文脈 18.2万 / 推定 $6.40\n');
  // 形の正しくない設定（改行入り・空・数値）は使わない。
  for (const chain of ['echo a\necho b', '', 42, []]) {
    await put(root, '.harness/local.json', { session: { statusLineChain: chain } });
    assert.equal(hook(root, 'statusline', statusInput()).stdout, '文脈 18.2万 / 推定 $6.40\n');
  }
});

// ---- AC-8: 区切りの案内 ----

test('閾値を越え、区切りで、候補が無く、問いで終わらない時だけ 2 行の案内を出し、同じ閾値では 2 回出さない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  const message = await guidance(root, { ...input, last_assistant_message: '集計を直しました。' });
  // 台帳が 0 件の時は「記録済み」と書かず、0 件であることと decision add で残す旨を出す（2 行のまま）。
  // 1 行目に測り方（statusLine の値は実測）と人の発言の回数を添える。
  assert.equal(message, 'この会話は長くなっています（文脈 約 18 万トークン（実測）・推定 $6.40・人の発言 3 回）。\n判断の台帳は 0 件です。決まったことがあれば node tools/harness.mjs decision add で台帳に残してから、新しい会話で『売上画面の改修 の続き』と送ると、そこから再開できます。');
  assert.doesNotMatch(message, /記録済み/);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.guidance.count, 1);
  assert.deepEqual(usage.guidance.keys.sort(), [`context-${DEFAULT_THRESHOLDS.contextTokens}`, `cost-${DEFAULT_THRESHOLDS.costIncreaseUsd}`].sort());
  assert.equal(usage.transcript.humanTurns, 3);
  assert.equal(usage.transcript.lastHumanAt, HUMAN_AT);
  assert.equal(JSON.stringify(usage).includes('集計の結果'), false, '人の発言の本文を受領に残さない');
  // 2 回目（同じ閾値）は出さない。
  assert.equal(await guidance(root, { ...input, last_assistant_message: '集計を直しました。' }), null);
  // 別の閾値（人の発言の数）を越えた時は、その閾値の分を 1 回出す。
  await put(root, 'product.config.json', { name: 'demo', session: { thresholds: { humanTurns: 3 } } });
  assert.match(await guidance(root, { ...input, last_assistant_message: '終わりました。' }), /^この会話は長くなっています/);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '終わりました。' }), null);
  assert.equal((await readUsage(root, SESSION)).guidance.count, 2);
});

test('案内の 2 行目に台帳の有効な判断の件数を出す（置き換え済みを除く。数えられない時は「記録済み」と書かない）', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  // 台帳の形（decision add が書く形）で 3 件。うち 1 件は置き換え済みなので、有効な判断は 2 件。
  const block = (id, replaces = 'none') => [`## ${id} decision`, '', '- 時刻: 2026-12-07T01:00:00.000Z', '- 要約: 要約。', '- 人の言葉: 「進めてください。」',
    '- 発言: e1（none）', '- 会話: c1（claude）', '- 作業記録: none', `- 置き換え: ${replaces}`, '- 候補: none', ''].join('\n');
  await put(root, 'work/decisions/2026-12.md', `# 判断の台帳 2026年12月\n\n${block('D-20261207-aaaaaa')}\n${block('D-20261207-bbbbbb')}\n${block('D-20261207-cccccc', 'D-20261207-aaaaaa')}`);
  const message = await guidance(root, { ...input, last_assistant_message: '集計を直しました。' });
  const lines = message.split('\n');
  assert.equal(lines.length, 2, '案内は 2 行のまま');
  assert.equal(lines[1], '決まったことは台帳に 2 件あります（次の会話の始めに渡ります）。新しい会話で『売上画面の改修 の続き』と送ると、そこから再開できます。');
  // 件数を数えられない時は、記録済みと書かず、decision add で残す旨を出す。
  const other = await fixture(t);
  const otherInput = await longConversation(other);
  const unknown = await guidance(other, { ...otherInput, last_assistant_message: '集計を直しました。' }, { activeDecisionCount: async () => { throw new Error('読めない'); } });
  assert.equal(unknown.split('\n').length, 2);
  assert.match(unknown.split('\n')[1], /^判断の台帳の件数を確かめられません。決まったことがあれば node tools\/harness\.mjs decision add で台帳に残してから/);
  assert.doesNotMatch(unknown, /記録済み/);
});

test('受領に書き漏れの検出の結果（止めた回数・残した候補の数・未整理の候補の数）を足し、本文は残さない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { context: 1000, cost: 0 });
  await guidance(root, input, { decisionStats: { created: 2, pending: 2, blocked: false } });
  await guidance(root, input, { decisionStats: { created: 1, pending: 3, blocked: true } });
  await guidance(root, input, { decisionStats: { created: 0, pending: null, blocked: false } });
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.decisions.blocks, 1);
  assert.equal(usage.decisions.candidatesCreated, 3);
  assert.equal(usage.decisions.pendingCandidates, 3, '数えられなかった回（null）は前の値を残す');
  assert.ok(usage.decisions.lastBlockAt);
  // block する時（blocking）も受領は足す。
  await guidance(root, input, { blocking: true, decisionStats: { created: 0, pending: 3, blocked: true } });
  assert.equal((await readUsage(root, SESSION)).decisions.blocks, 2);
});

test('受領に台帳への書き込みの数（その会話の add・skip の数）を残す。足さずにその時の値で、数えられなかった回は前の値を残す', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { context: 1000, cost: 0 });
  await guidance(root, input, { decisionStats: { created: 0, pending: 0, blocked: false, writes: 0 } });
  assert.equal((await readUsage(root, SESSION)).decisions.ledgerWrites, 0);
  await guidance(root, input, { decisionStats: { created: 0, pending: 0, blocked: false, writes: 2 } });
  await guidance(root, input, { decisionStats: { created: 0, pending: 0, blocked: false, writes: 3 } });
  assert.equal((await readUsage(root, SESSION)).decisions.ledgerWrites, 3, '足さずにその時の値');
  await guidance(root, input, { decisionStats: { created: 0, pending: null, blocked: false, writes: null } });
  assert.equal((await readUsage(root, SESSION)).decisions.ledgerWrites, 3, '数えられなかった回（null）は前の値を残す');
});

test('閾値の下では案内しない（文脈・費用の増分・人の発言の数）', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { context: 149_999, cost: 9, baseline: 7.5 });
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }), null);
  assert.equal((await readUsage(root, SESSION)).guidance, undefined);
  // 設定で閾値を下げると出る（設定の session の節が効く）。
  await put(root, '.harness/local.json', { session: { thresholds: { costIncreaseUsd: 1.5 } } });
  assert.match(await guidance(root, { ...input, last_assistant_message: '直しました。' }), /推定 \$9\.00/);
});

test('区切りでない（作業記録の checkpoint がこのターンの人の発言より前・開いた作業記録が無い）時は案内しない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { checkpoint: BEFORE });
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }), null);
  assert.equal((await readUsage(root, SESSION)).guidance.lastSuppressed, 'not-boundary');
  await put(root, 'work/sessions/S-20261207-demo.md', `---\nid: S-20261207-demo\ntitle: x\nstatus: closed\nstarted: ${STARTED}\nlast_checkpoint: ${AFTER}\n---\n`);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }), null);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.guidance.lastSuppressed, 'no-session');
  assert.equal(usage.guidance.keys, undefined, '出さなかった時は印を残さない');
  assert.equal(usage.guidance.count, undefined);
  assert.deepEqual(await guidanceMarks(root), []);
});

test('AI の最後の文が人への問いで終わる時は案内しない（入力が無ければ会話の記録の最後の AI の文を見る）', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。次は集計の画面も直しますか？' }), null);
  assert.equal((await readUsage(root, SESSION)).guidance.lastSuppressed, 'question');
  assert.equal(await guidance(root, { ...input, lastAssistantMessage: 'どちらにしますか?\n' }), null);
  assert.equal(endsWithQuestion('進めてよいですか？」'), true);
  assert.equal(endsWithQuestion('なぜ？を書きました。'), false);
  // 入力に最後の文が無い時は、会話の記録の最後の AI の文（問いで終わる）を見る（人の発言は下限の 3 回）。
  const transcript = input.transcript_path;
  await writeFile(transcript, [claudeHuman('一覧を見て', { timestamp: '2026-12-07T00:40:00.000Z' }), claudeAssistant('見ました。'), claudeHuman('並びを確かめて', { timestamp: '2026-12-07T00:50:00.000Z' }),
    claudeAssistant('確かめました。'), claudeHuman('直して', { timestamp: HUMAN_AT }), claudeAssistant('この方針でよいですか？')].map((line) => JSON.stringify(line)).join('\n') + '\n');
  await rm(join(root, `.harness/runtime/usage/${SESSION}.json`));
  await put(root, `.harness/runtime/usage/${SESSION}.json`, { context: { maxTokens: 182_000, source: 'statusline' } });
  assert.equal(await guidance(root, { session_id: SESSION, transcript_path: transcript }), null);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.transcript.humanTurns, 3);
  assert.equal(usage.guidance.lastSuppressed, 'question', '問いで終わる記録の最後の AI の文で止めた');
});

test('未整理の決定の候補がある時・候補を数えられない時は案内しない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }, { pendingCandidates: async () => [{ kind: 'correction' }] }), null);
  assert.equal((await readUsage(root, SESSION)).guidance.lastSuppressed, 'candidates');
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }, { pendingCandidates: async () => { throw new Error('壊れた台帳'); } }), null);
  const suppressed = await readUsage(root, SESSION);
  assert.equal(suppressed.guidance.lastSuppressed, 'candidates-unknown');
  assert.equal(suppressed.guidance.keys, undefined, '出さなかった時は印を残さない');
  assert.deepEqual(await guidanceMarks(root), []);
  // 候補が 0 件になれば出す。
  assert.match(await guidance(root, { ...input, last_assistant_message: '直しました。' }), /^この会話は長くなっています/);
});

test('block する時は案内を出さず印も使わない。駆動役・ループの中でも出さない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }, { blocking: true }), null);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }, { env: { HARNESS_DRIVE_ID: 'drive-1' } }), null);
  assert.match(await guidance(root, { ...input, last_assistant_message: '直しました。' }), /^この会話は長くなっています/);
});

test('statusLine の値が無い時は会話の記録の大きさから推定し、compact の印は窓の大半を使ったとみなす', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  await rm(join(root, `.harness/runtime/usage/${SESSION}.json`));
  // 推定: 大きさ ÷ 係数。閾値の下の大きさでは出さない。
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }), null);
  const small = await readUsage(root, SESSION);
  assert.equal(small.context.source, 'estimate');
  assert.equal(small.context.bytesPerToken, TRANSCRIPT_BYTES_PER_TOKEN);
  // compact の印があれば文脈の閾値を越えた扱い。
  assert.equal(await markCompacted(root, { session_id: SESSION }, { provider: 'claude' }), true);
  assert.equal(await markCompacted(root, { session_id: '../bad' }), false);
  const message = await guidance(root, { ...input, last_assistant_message: '直しました。' });
  assert.match(message, /^この会話は長くなっています（文脈の窓の大半を使用・compact 済み・人の発言 3 回）。/);
  assert.equal((await readUsage(root, SESSION)).compact.count, 1);
  // 大きな会話の記録（係数 × 閾値を越える。usage の無い行だけの記録）は、推定を受領に残すが、compact の印が無ければ文脈を理由に勧めない（AC-7）。
  assert.equal(TRANSCRIPT_BYTES_PER_TOKEN, 9, '係数は Claude Code の記録の実測（多くは 9〜10 バイト）に合わせる');
  const other = 'c0ffee00-0000-4000-8000-000000000002';
  const big = join(root, 'home', 'big.jsonl');
  const padding = JSON.stringify({ type: 'progress', data: 'x'.repeat(1000) });
  const count = Math.ceil((DEFAULT_THRESHOLDS.contextTokens * TRANSCRIPT_BYTES_PER_TOKEN) / padding.length) + 1;
  const humans = [claudeHuman('一覧を見て', { timestamp: '2026-12-07T00:40:00.000Z' }), claudeHuman('並びを直して', { timestamp: '2026-12-07T00:50:00.000Z' }), claudeHuman('続けて', { timestamp: HUMAN_AT })];
  await writeFile(big, [...humans.map((line) => JSON.stringify(line)), ...Array(count).fill(padding)].join('\n') + '\n');
  assert.equal(await guidance(root, { session_id: other, transcript_path: big, last_assistant_message: '直しました。' }), null, '推定だけでは文脈を理由に勧めない');
  const record = await readUsage(root, other);
  assert.equal(record.context.source, 'estimate');
  assert.equal(record.context.latestTokens, Math.round((await stat(big)).size / 9), '大きさ ÷ 9');
  assert.ok(record.context.latestTokens >= DEFAULT_THRESHOLDS.contextTokens, '前提: 推定は閾値を越える');
  assert.equal(record.guidance, undefined, '閾値を越えた扱いにならないので、勧めない理由も残らない');
  assert.deepEqual(await guidanceMarks(root), [`${SESSION}.guidance-context-${DEFAULT_THRESHOLDS.contextTokens}`], '推定の会話には印を置かない');
  // 同じ会話に compact の合図が来れば勧める（推定の量は書かず、窓の大半を使ったと書く）。
  await markCompacted(root, { session_id: other }, { provider: 'claude' });
  assert.match(await guidance(root, { session_id: other, transcript_path: big, last_assistant_message: '直しました。' }), /^この会話は長くなっています（文脈の窓の大半を使用・compact 済み・人の発言 3 回）。/);
});

test('会話の記録は前回の続きから読み、人の発言の数を足していく（本文は残さない）', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { context: 1000, cost: 0 });
  await guidance(root, input);
  assert.equal((await readUsage(root, SESSION)).transcript.humanTurns, 3);
  await writeFile(input.transcript_path, (await readFile(input.transcript_path, 'utf8')) + JSON.stringify(claudeHuman('四つ目の依頼', { timestamp: AFTER })) + '\n');
  await guidance(root, input);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.transcript.humanTurns, 4);
  assert.equal(usage.transcript.lastHumanAt, AFTER);
  assert.equal(JSON.stringify(usage).includes('四つ目'), false);
});

// ---- 実際の文脈（記録の usage）と、勧めない時機 ----

// Claude Code の AI の行に usage を付ける（model は実物の形。<synthetic> やサイドチェーンは呼び出し側で指定する）。
function claudeUsage(text, tokens, { model = 'claude-sonnet-4-5', ...extra } = {}) {
  const line = claudeAssistant(text, extra);
  line.message.model = model;
  line.message.usage = { input_tokens: tokens.input ?? 0, cache_creation_input_tokens: tokens.creation ?? 0, cache_read_input_tokens: tokens.read ?? 0, output_tokens: 500 };
  return line;
}
// 会話でない大きな行（読み込んだ指示・skill の一覧・API の要求の写しなど）。記録の大きさだけを膨らませる。
const attachmentLine = (size) => JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', content: 'x'.repeat(size) } });
const jsonl = (lines) => lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n';

test('AC-1: 記録の AI の行に usage がある時は、最後の有効な AI の行の入力＋キャッシュの作成＋読み出しを文脈にし（transcript）、推定が閾値を越えても実際が下なら案内しない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  await rm(join(root, `.harness/runtime/usage/${SESSION}.json`));
  // 記録の大きさ ÷ 係数では閾値を越える大きさにする（1 回の指示で skill を多く読んだ会話の形）。
  const padding = attachmentLine(20_000);
  const count = Math.ceil((DEFAULT_THRESHOLDS.contextTokens * TRANSCRIPT_BYTES_PER_TOKEN) / padding.length) + 1;
  await writeFile(input.transcript_path, jsonl([
    claudeHuman('一覧を見て', { timestamp: '2026-12-07T00:40:00.000Z' }), claudeUsage('見ました。', { input: 5, creation: 30_000, read: 10_000 }),
    claudeHuman('並びを確かめて', { timestamp: '2026-12-07T00:50:00.000Z' }), claudeUsage('確かめました。', { input: 4, creation: 8_000, read: 40_000 }),
    claudeHuman('直して', { timestamp: HUMAN_AT }), ...Array(count).fill(padding),
    claudeUsage('直しました。', { input: 3, creation: 2_000, read: 65_000 }),
    // 最後にあっても数えない行: サブエージェントの行と、<synthetic> の行（どちらも閾値を越える値）。
    claudeUsage('サブエージェントの報告', { input: 1, creation: 0, read: 190_000 }, { isSidechain: true }),
    claudeUsage('API の失敗', { input: 180_000 }, { model: '<synthetic>' }),
  ]));
  const bytes = (await stat(input.transcript_path)).size;
  assert.ok(Math.round(bytes / TRANSCRIPT_BYTES_PER_TOKEN) >= DEFAULT_THRESHOLDS.contextTokens, '前提: 大きさからの推定なら閾値を越える');
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }), null);
  let usage = await readUsage(root, SESSION);
  assert.equal(usage.context.source, 'transcript');
  assert.equal(usage.context.latestTokens, 67_003, '最後の有効な AI の行の入力＋キャッシュの作成＋読み出し（出力は含めない）');
  assert.equal(usage.context.maxTokens, 67_003);
  assert.equal(usage.context.bytesPerToken, undefined);
  assert.equal(usage.guidance, undefined, '閾値の下なので勧めない理由も残らない');
  assert.equal(JSON.stringify(usage).includes('直しました'), false, '本文を受領に残さない');
  // 続きを読んで usage の行が無ければ、前回の値を残す。
  await appendFile(input.transcript_path, jsonl([attachmentLine(5_000)]));
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }), null);
  assert.equal((await readUsage(root, SESSION)).context.latestTokens, 67_003);
  // 実際の値が閾値を越えたら案内し、測り方は「実測」と書く。
  await appendFile(input.transcript_path, jsonl([claudeUsage('集計も直しました。', { input: 10, creation: 5_000, read: 155_000 })]));
  const message = await guidance(root, { ...input, last_assistant_message: '集計も直しました。' });
  assert.match(message, /^この会話は長くなっています（文脈 約 16 万トークン（実測）・人の発言 3 回）。\n/);
  assert.equal(message.split('\n').length, 2);
  usage = await readUsage(root, SESSION);
  assert.equal(usage.context.latestTokens, 160_010);
  // compact の後のように文脈が小さくなったら今の値は下がり、最大は残る。
  await appendFile(input.transcript_path, jsonl([claudeUsage('続けました。', { input: 10, creation: 1_000, read: 30_000 })]));
  await guidance(root, { ...input, last_assistant_message: '続けました。' });
  usage = await readUsage(root, SESSION);
  assert.equal(usage.context.latestTokens, 31_010);
  assert.equal(usage.context.maxTokens, 160_010);
  // statusLine の値を初めて書く時は、記録の usage の最大を引き継がない。
  await statusLine(root, JSON.stringify({ session_id: SESSION, context_window: { context_window_size: 200_000, current_usage: { input_tokens: 20_000 } } }), { env: {} });
  usage = await readUsage(root, SESSION);
  assert.equal(usage.context.source, 'statusline');
  assert.equal(usage.context.latestTokens, 20_000);
  assert.equal(usage.context.maxTokens, 20_000);
});

test('AC-1: 閾値は最大ではなく今の値と比べる（最大が閾値を越えていても、今の値が下なら案内しない）', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  await rm(join(root, `.harness/runtime/usage/${SESSION}.json`));
  await writeFile(input.transcript_path, jsonl([
    claudeHuman('一覧を見て', { timestamp: '2026-12-07T00:40:00.000Z' }), claudeUsage('見ました。', { read: 170_000 }),
    claudeHuman('並びを確かめて', { timestamp: '2026-12-07T00:50:00.000Z' }), claudeUsage('確かめました。', { read: 175_000 }),
    claudeHuman('直して', { timestamp: HUMAN_AT }), claudeUsage('直しました。', { input: 100, read: 40_000 }),
  ]));
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }), null);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.context.source, 'transcript');
  assert.equal(usage.context.latestTokens, 40_100);
  assert.equal(usage.context.maxTokens, 175_000);
  assert.equal(usage.guidance, undefined);
});

test('AC-2: usage の無い記録（Copilot）は大きさ ÷ 9 で推定し（estimate）、statusLine の値を初めて書く時は推定の最大を引き継がない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { provider: 'copilot' });
  await rm(join(root, `.harness/runtime/usage/${SESSION}.json`));
  await appendFile(input.transcriptPath, jsonl(Array(20).fill(JSON.stringify({ type: 'tool.execution_complete', id: 'x', data: { result: 'y'.repeat(10_000) } }))));
  await guidance(root, { ...input, lastAssistantMessage: '集計を直しました。' });
  let usage = await readUsage(root, SESSION);
  const bytes = (await stat(input.transcriptPath)).size;
  assert.equal(usage.context.source, 'estimate');
  assert.equal(usage.context.bytesPerToken, 9);
  assert.equal(usage.context.latestTokens, Math.round(bytes / 9));
  assert.ok(usage.context.maxTokens > 12_800, '前提: 推定の最大は次の statusLine の値より大きい');
  // statusLine の値（128,000 の 10% = 12,800）を初めて書く: 最大は推定を引き継がず、statusLine の値から始める。
  await statusLine(root, JSON.stringify({ sessionId: SESSION, contextWindow: { usedPercentage: 10, contextWindowSize: 128_000 } }), { provider: 'copilot', env: {} });
  usage = await readUsage(root, SESSION);
  assert.equal(usage.context.source, 'statusline');
  assert.equal(usage.context.latestTokens, 12_800);
  assert.equal(usage.context.maxTokens, 12_800);
  assert.equal(usage.context.bytesPerToken, undefined);
  // その後の Stop は statusLine の値を推定で上書きしない。
  await guidance(root, { ...input, lastAssistantMessage: '集計を直しました。' });
  assert.equal((await readUsage(root, SESSION)).context.latestTokens, 12_800);
});

test('AC-3: 人の発言が下限（3 回）未満の会話は、閾値を越えていても勧めず理由を残す。compact の合図があれば勧める', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { asks: ['売上の画面を直して'] });
  assert.equal(await guidance(root, { ...input, last_assistant_message: '集計を直しました。' }), null);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.transcript.humanTurns, 1);
  assert.equal(usage.guidance.lastSuppressed, 'few-turns');
  assert.equal(usage.guidance.lastSuppressedAt, NOW.toISOString());
  assert.equal(usage.guidance.keys, undefined);
  assert.deepEqual(await guidanceMarks(root), []);
  // compact の合図が来た会話は、人の発言が少なくても勧める。
  await markCompacted(root, { session_id: SESSION }, { provider: 'claude' });
  assert.match(await guidance(root, { ...input, last_assistant_message: '集計を直しました。' }), /^この会話は長くなっています（文脈 約 18 万トークン（実測）・推定 \$6\.40・人の発言 1 回）。/);
  // 下限は設定（session.thresholds.minHumanTurns）で変えられる。
  const other = await fixture(t);
  const otherInput = await longConversation(other, { asks: ['一覧を見て', '並びを直して'] });
  assert.equal(await guidance(other, { ...otherInput, last_assistant_message: '直しました。' }), null);
  assert.equal((await readUsage(other, SESSION)).guidance.lastSuppressed, 'few-turns');
  await put(other, '.harness/local.json', { session: { thresholds: { minHumanTurns: 2 } } });
  assert.match(await guidance(other, { ...otherInput, last_assistant_message: '直しました。' }), /人の発言 2 回）。/);
  assert.equal(DEFAULT_THRESHOLDS.minHumanTurns, 3);
});

test('AC-3: 注目の作業記録が人の判断待ち（gate_status: pending）の間は勧めず、関門を越えた後の区切りで勧める', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { gate: 'pending' });
  assert.equal(await guidance(root, { ...input, last_assistant_message: '画面から答えてください。' }), null);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.guidance.lastSuppressed, 'gate-pending');
  assert.deepEqual(await guidanceMarks(root), []);
  await put(root, 'work/sessions/S-20261207-demo.md', `---\nid: S-20261207-demo\ntitle: 売上画面の改修\nstatus: active\ngate_status: approved\nstarted: ${STARTED}\nlast_checkpoint: ${AFTER}\n---\n`);
  assert.match(await guidance(root, { ...input, last_assistant_message: '設計の了承を記録しました。' }), /^この会話は長くなっています/);
});

test('AC-3: 作っただけの作業記録（last_checkpoint が started より後でない）では勧めず、作った後の checkpoint があれば勧める', async (t) => {
  const root = await fixture(t);
  // このターンで intake create・session start が作った作業記録（作った時刻と checkpoint が同じで、人の発言より後）。
  const input = await longConversation(root, { started: AFTER, checkpoint: AFTER });
  assert.equal(await guidance(root, { ...input, last_assistant_message: '作業記録を作りました。' }), null);
  assert.equal((await readUsage(root, SESSION)).guidance.lastSuppressed, 'no-checkpoint');
  assert.deepEqual(await guidanceMarks(root), []);
  await put(root, 'work/sessions/S-20261207-demo.md', `---\nid: S-20261207-demo\ntitle: 売上画面の改修\nstatus: active\nstarted: ${AFTER}\nlast_checkpoint: 2026-12-07T01:05:30.000Z\n---\n`);
  assert.match(await guidance(root, { ...input, last_assistant_message: '次の作業を記録しました。' }), /^この会話は長くなっています/);
});

// ---- Copilot の記録の実際の値・推定では勧めない・block の理由が戻った発言・provider ----

// Copilot の呼び出しごとの使用量の行（実物の形。inputTokens はキャッシュの読み出し・書き込みを含んだ入力の全体）。
let usageRecordCounter = 0;
function copilotUsage(inputTokens, { maxPromptTokens = 272_000, cacheRead = 0, cacheWrite = 0 } = {}) {
  usageRecordCounter += 1;
  return { type: 'session.usage_record', id: `usage-${usageRecordCounter}`, timestamp: new Date(Date.parse('2026-12-07T00:30:00.000Z') + usageRecordCounter * 1000).toISOString(),
    data: { apiCallIdFromUsageId: `call-${usageRecordCounter}`, usage: { inputTokens, outputTokens: 480, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, reasoningTokens: 0,
      maxPromptTokens, toolTokenCount: 9635, cost: 1, copilotUsage: { totalNanoAiu: 1 } } } };
}
// Copilot の記録の会話でない大きな行（道具の結果）。記録の大きさだけを膨らませる。
const copilotToolLine = (size) => JSON.stringify({ type: 'tool.execution_complete', id: 'tool-1', data: { result: 'y'.repeat(size) } });
const copilotHumans = () => [copilotHuman('一覧を見て', { timestamp: '2026-12-07T00:40:00.000Z' }), copilotHuman('並びを確かめて', { timestamp: '2026-12-07T00:50:00.000Z' }), copilotHuman('直して', { timestamp: HUMAN_AT })];

test('AC-6: Copilot の記録は最後の session.usage_record の inputTokens を文脈にし（キャッシュは足さない）、maxPromptTokens を窓の大きさとして残す（transcript）', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { provider: 'copilot' });
  await rm(join(root, `.harness/runtime/usage/${SESSION}.json`));
  const [first, second, third] = copilotHumans();
  const padding = copilotToolLine(20_000);
  const count = Math.ceil((DEFAULT_THRESHOLDS.contextTokens * TRANSCRIPT_BYTES_PER_TOKEN) / padding.length) + 1;
  // usage の行がまだ無い間は推定（閾値を越える大きさ）。
  await writeFile(input.transcriptPath, jsonl([first, copilotAssistant('見ました。'), second, copilotAssistant('確かめました。'), third, ...Array(count).fill(padding)]));
  assert.equal(await guidance(root, { ...input, lastAssistantMessage: '直しました。' }, { provider: 'copilot' }), null);
  let usage = await readUsage(root, SESSION);
  assert.equal(usage.context.source, 'estimate');
  assert.ok(usage.context.latestTokens >= DEFAULT_THRESHOLDS.contextTokens, '前提: 大きさからの推定なら閾値を越える');
  // usage の行が来たら実際の値に切り替える。inputTokens（90,010）だけを使い、キャッシュ（10,279＋79,728）は足さない（足すと閾値を越える）。
  await appendFile(input.transcriptPath, jsonl([copilotUsage(28_771, { cacheRead: 1_536, maxPromptTokens: 128_000 }), copilotUsage(90_010, { cacheRead: 10_279, cacheWrite: 79_728 }), copilotAssistant('直しました。')]));
  assert.equal(await guidance(root, { ...input, lastAssistantMessage: '直しました。' }, { provider: 'copilot' }), null);
  usage = await readUsage(root, SESSION);
  assert.equal(usage.context.source, 'transcript');
  assert.equal(usage.context.latestTokens, 90_010, '最後の session.usage_record の inputTokens');
  assert.equal(usage.context.maxTokens, 90_010, '推定の最大を引き継がない');
  assert.equal(usage.context.windowSize, 272_000, '最後の maxPromptTokens');
  assert.equal(usage.context.bytesPerToken, undefined);
  assert.equal(usage.guidance, undefined, '実際の値は閾値の下なので勧めない理由も残らない');
  assert.equal(usage.provider, 'copilot');
  // 続きを読んで usage の行が無ければ、前回の値（文脈・窓）を残す。
  await appendFile(input.transcriptPath, jsonl([copilotToolLine(5_000)]));
  await guidance(root, { ...input, lastAssistantMessage: '直しました。' }, { provider: 'copilot' });
  usage = await readUsage(root, SESSION);
  assert.equal(usage.context.latestTokens, 90_010);
  assert.equal(usage.context.windowSize, 272_000);
  // 実際の値が閾値を越えたら案内し、測り方は「実測」と書く。
  await appendFile(input.transcriptPath, jsonl([copilotUsage(152_142, { cacheRead: 151_396, cacheWrite: 743 }), copilotAssistant('集計も直しました。')]));
  const message = await guidance(root, { ...input, lastAssistantMessage: '集計も直しました。' }, { provider: 'copilot' });
  assert.match(message, /^この会話は長くなっています（文脈 約 15 万トークン（実測）・人の発言 3 回）。\n/);
  usage = await readUsage(root, SESSION);
  assert.equal(usage.context.latestTokens, 152_142);
  assert.equal(usage.context.maxTokens, 152_142);
  assert.equal(usage.transcript.humanTurns, 3, 'usage の行は人の発言に数えない');
});

test('AC-7: usage の無い記録の推定は受領に残すが、compact の合図が無ければ文脈を理由に勧めない。費用の閾値は今までどおりで、compact の合図があれば勧める', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { provider: 'copilot' });
  await rm(join(root, `.harness/runtime/usage/${SESSION}.json`));
  const padding = copilotToolLine(20_000);
  const count = Math.ceil((DEFAULT_THRESHOLDS.contextTokens * TRANSCRIPT_BYTES_PER_TOKEN) / padding.length) + 1;
  await writeFile(input.transcriptPath, jsonl([...copilotHumans(), ...Array(count).fill(padding), copilotAssistant('直しました。')]));
  assert.equal(await guidance(root, { ...input, lastAssistantMessage: '直しました。' }, { provider: 'copilot' }), null);
  let usage = await readUsage(root, SESSION);
  assert.equal(usage.context.source, 'estimate', '推定は受領に残す');
  assert.equal(usage.context.bytesPerToken, TRANSCRIPT_BYTES_PER_TOKEN);
  assert.equal(usage.context.latestTokens, Math.round((await stat(input.transcriptPath)).size / TRANSCRIPT_BYTES_PER_TOKEN));
  assert.ok(usage.context.latestTokens >= DEFAULT_THRESHOLDS.contextTokens, '前提: 推定は閾値を越える');
  assert.equal(usage.guidance, undefined, '推定は閾値を越えた扱いにしない');
  assert.deepEqual(await guidanceMarks(root), []);
  // 費用の閾値は推定の会話でも今までどおり越える。その時の文脈の量は推定と明記する。文脈の閾値の印は置かない。
  await put(root, `.harness/runtime/usage/${SESSION}.json`, { ...usage, cost: { totalUsd: 3, baselineUsd: 0, estimated: true } });
  const byCost = await guidance(root, { ...input, lastAssistantMessage: '直しました。' }, { provider: 'copilot' });
  assert.match(byCost, /^この会話は長くなっています（文脈 約 \d+ 万トークン（会話の記録の大きさからの推定）・推定 \$3\.00・人の発言 3 回）。\n/);
  assert.deepEqual((await readUsage(root, SESSION)).guidance.keys, [`cost-${DEFAULT_THRESHOLDS.costIncreaseUsd}`]);
  // compact の合図があれば、文脈を理由に勧める（推定の量は書かない）。
  await markCompacted(root, { sessionId: SESSION }, { provider: 'copilot' });
  assert.match(await guidance(root, { ...input, lastAssistantMessage: '直しました。' }, { provider: 'copilot' }), /^この会話は長くなっています（文脈の窓の大半を使用・compact 済み・推定 \$3\.00・人の発言 3 回）。/);
  usage = await readUsage(root, SESSION);
  assert.deepEqual(usage.guidance.keys.sort(), [`context-${DEFAULT_THRESHOLDS.contextTokens}`, `cost-${DEFAULT_THRESHOLDS.costIncreaseUsd}`].sort());
  assert.equal(usage.context.source, 'estimate');
});

test('AC-8: block した理由と本文が同じ発言（入力として戻った物）は次の Stop で人の発言に数えず、受領に理由の本文を残さない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { provider: 'copilot', asks: ['売上の画面を直して'] });
  const reason = '停止する前に、作業記録（session）へ確認済みの状態・証拠・停止理由・次の作業を記録してください。\n\n回答は日本語で書いてください。';
  assert.equal(await guidance(root, { ...input, lastAssistantMessage: '集計を直しました。' }, { provider: 'copilot', blocking: true, blockReason: reason }), null);
  let usage = await readUsage(root, SESSION);
  assert.equal(usage.transcript.humanTurns, 1);
  assert.equal(usage.blockReasonDigests.length, 1);
  assert.match(usage.blockReasonDigests[0], /^[0-9a-f]{32}$/);
  assert.equal(JSON.stringify(usage).includes('確認済みの状態'), false, '理由の本文を受領に残さない');
  assert.equal(JSON.stringify(usage).includes('日本語で書いて'), false, '理由の本文を受領に残さない');
  // Copilot が理由を次の入力として戻す（delivery: queued）。先頭の注入の文・改行・前後の空白の違いがあっても同じ発言とみなす。
  const queued = copilotHuman(`<system_reminder>hook の文脈</system_reminder>\n  ${reason.replace('\n\n', '\n')}  `, { timestamp: AFTER });
  queued.data.delivery = 'queued';
  await appendFile(input.transcriptPath, jsonl([queued, copilotAssistant('記録しました。')]));
  await guidance(root, { ...input, lastAssistantMessage: '記録しました。' }, { provider: 'copilot' });
  usage = await readUsage(root, SESSION);
  assert.equal(usage.transcript.humanTurns, 1, '戻った理由は人の発言に数えない');
  assert.equal(usage.transcript.lastHumanAt, HUMAN_AT, '最後の人の発言の時刻も動かさない');
  // 本文が違う発言は人の発言として数える（理由の一部を含むだけの発言も数える）。
  await appendFile(input.transcriptPath, jsonl([copilotHuman(`ありがとう。${reason}`, { timestamp: '2026-12-07T01:05:40.000Z' }), copilotAssistant('どういたしまして。')]));
  await guidance(root, { ...input, lastAssistantMessage: 'どういたしまして。' }, { provider: 'copilot' });
  usage = await readUsage(root, SESSION);
  assert.equal(usage.transcript.humanTurns, 2);
  assert.equal(usage.transcript.lastHumanAt, '2026-12-07T01:05:40.000Z');
  // block しない時は理由を受け取っても残さない。block の理由は直近の 5 件まで（同じ理由は重ねない）。
  await guidance(root, input, { provider: 'copilot', blocking: false, blockReason: '別の理由' });
  assert.equal((await readUsage(root, SESSION)).blockReasonDigests.length, 1);
  await guidance(root, input, { provider: 'copilot', blocking: true, blockReason: `  ${reason}` });
  assert.equal((await readUsage(root, SESSION)).blockReasonDigests.length, 1, '正規化して同じ理由は重ねない');
  for (const index of [1, 2, 3, 4, 5]) await guidance(root, input, { provider: 'copilot', blocking: true, blockReason: `理由 ${index}` });
  usage = await readUsage(root, SESSION);
  assert.equal(usage.blockReasonDigests.length, 5);
  assert.equal(usage.blockReasonDigests.includes(blockReasonDigest(reason)), false, '古い理由から落とす');
  assert.equal(usage.blockReasonDigests.at(-1), blockReasonDigest('理由 5'));
  assert.equal(blockReasonDigest(` ${reason.replace(/\n/g, ' ')}\n`), blockReasonDigest(reason), '改行・前後の空白を正規化してから要約する');
});

test('AC-8: 受領の provider は hook の入力の形から決め（transcript_path は claude、transcriptPath は copilot）、引数と違えば hookProvider に引数を残す', async (t) => {
  const copilotRoot = await fixture(t);
  const copilotInput = await longConversation(copilotRoot, { provider: 'copilot', context: 1000, cost: 0 });
  await guidance(copilotRoot, copilotInput, { provider: 'copilot' });
  let usage = await readUsage(copilotRoot, SESSION);
  assert.equal(usage.provider, 'copilot');
  assert.equal(usage.hookProvider, undefined, '引数と同じ時は残さない');
  await guidance(copilotRoot, copilotInput, { provider: 'claude' });
  usage = await readUsage(copilotRoot, SESSION);
  assert.equal(usage.provider, 'copilot', '入力の形（transcriptPath）から決める');
  assert.equal(usage.hookProvider, 'claude', 'どちらの設定の hook が動いたかを残す');
  const claudeRoot = await fixture(t);
  const claudeInput = await longConversation(claudeRoot, { context: 1000, cost: 0 });
  await guidance(claudeRoot, claudeInput, { provider: 'copilot' });
  usage = await readUsage(claudeRoot, SESSION);
  assert.equal(usage.provider, 'claude', '入力の形（transcript_path）から決める');
  assert.equal(usage.hookProvider, 'copilot');
  // 記録の場所が入力に無い時は引数の値。
  const bareRoot = await fixture(t);
  await guidance(bareRoot, { sessionId: SESSION }, { provider: 'copilot' });
  usage = await readUsage(bareRoot, SESSION);
  assert.equal(usage.provider, 'copilot');
  assert.equal(usage.hookProvider, undefined);
});

// Copilot は .claude/settings.json の hook にも Claude Code の形（transcript_path）で入力を渡し、その場所は Copilot の events.jsonl を指す。
test('受領の provider は、transcript_path が Copilot の events.jsonl を指す時も copilot で、引数が claude なら hookProvider に残る', async (t) => {
  const root = await fixture(t);
  const copilotInput = await longConversation(root, { provider: 'copilot', context: 1000, cost: 0 });
  const events = join(root, 'home', 'session-state', SESSION, 'events.jsonl');
  await mkdir(dirname(events), { recursive: true });
  await cp(copilotInput.transcriptPath, events);
  const input = { session_id: SESSION, transcript_path: events, timestamp: Date.parse(AFTER) };
  await guidance(root, input, { provider: 'claude' });
  let usage = await readUsage(root, SESSION);
  assert.equal(usage.provider, 'copilot', 'events.jsonl を指す transcript_path は copilot');
  assert.equal(usage.hookProvider, 'claude', 'どちらの設定の hook が動いたかを残す');
  // Windows の区切り（\）で渡されても同じ。
  const windowsRoot = await fixture(t);
  await longConversation(windowsRoot, { provider: 'copilot', context: 1000, cost: 0 });
  await guidance(windowsRoot, { session_id: SESSION, transcript_path: 'C:\\Users\\demo\\.copilot\\session-state\\x\\events.jsonl' }, { provider: 'claude' });
  usage = await readUsage(windowsRoot, SESSION);
  assert.equal(usage.provider, 'copilot');
  assert.equal(usage.hookProvider, 'claude');
  // 引数も copilot なら hookProvider は残さない。Claude Code の <会話の ID>.jsonl は今のとおり claude。
  const sameRoot = await fixture(t);
  await longConversation(sameRoot, { provider: 'copilot', context: 1000, cost: 0 });
  await guidance(sameRoot, { session_id: SESSION, transcript_path: events }, { provider: 'copilot' });
  usage = await readUsage(sameRoot, SESSION);
  assert.equal(usage.provider, 'copilot');
  assert.equal(usage.hookProvider, undefined);
  const claudeRoot = await fixture(t);
  const claudeInput = await longConversation(claudeRoot, { context: 1000, cost: 0 });
  const named = join(claudeRoot, 'home', `${SESSION}.jsonl`);
  await cp(claudeInput.transcript_path, named);
  await guidance(claudeRoot, { session_id: SESSION, transcript_path: named }, { provider: 'claude' });
  usage = await readUsage(claudeRoot, SESSION);
  assert.equal(usage.provider, 'claude');
  assert.equal(usage.hookProvider, undefined);
});

// ---- hook 全体（agent-hook.mjs stop）の出力の形 ----

test('Stop の hook: 案内は systemMessage の 1 つの JSON で返し、止めない（Claude Code・Copilot）', async (t) => {
  for (const provider of ['claude', 'copilot']) {
    const root = await fixture(t, { tools: true });
    const input = await longConversation(root, { provider });
    // 決めること 7: hook は会話を渡し、勧め先はその会話が台帳で持つ作業記録だけ。前提としてこの会話を作業記録に結ぶ。
    await bindConversation(root, { provider, id: SESSION, workSession: 'S-20261207-demo' });
    const result = hook(root, 'stop', { ...input, last_assistant_message: '集計を直しました。' }, { provider });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.decision, undefined, `${provider}: 止めない`);
    assert.equal(output.systemMessage.split('\n').length, 2);
    assert.match(output.systemMessage, /^この会話は長くなっています（文脈 約 18 万トークン（実測）・推定 \$6\.40・人の発言 3 回）。\n判断の台帳は 0 件です。決まったことがあれば node tools\/harness\.mjs decision add で台帳に残してから、新しい会話で/);
    assert.doesNotMatch(output.systemMessage, /記録済み/);
    // 2 回目は {}。
    const again = hook(root, 'stop', { ...input, last_assistant_message: '集計を直しました。' }, { provider });
    assert.deepEqual(JSON.parse(again.stdout.trim()), {});
  }
});

test('Stop の hook: block の理由がある時は block を優先し案内を出さない。壊れた受領でも止めない', async (t) => {
  const root = await fixture(t, { tools: true });
  const input = await longConversation(root);
  // 決めること 7: 勧め先は会話が台帳で持つ作業記録だけ。前提としてこの会話を作業記録に結ぶ。
  await bindConversation(root, { provider: 'claude', id: SESSION, workSession: 'S-20261207-demo' });
  // 英語だけの回答（英単語 25 語以上）は言語の理由で block される。
  const english = 'I have fixed the aggregation logic and updated all of the related tests in the project so that the totals now match the expected values for every region and every month in the report.';
  const blocked = hook(root, 'stop', { ...input, last_assistant_message: english });
  assert.equal(blocked.status, 0, blocked.stderr);
  const output = JSON.parse(blocked.stdout.trim());
  assert.equal(output.decision, 'block');
  assert.equal(output.systemMessage, undefined);
  // block の後の続きの停止（stop_hook_active）では block しないので、案内が出る。
  const continued = hook(root, 'stop', { ...input, stop_hook_active: true, last_assistant_message: '日本語で直しました。' });
  assert.match(JSON.parse(continued.stdout.trim()).systemMessage, /^この会話は長くなっています/);
  // 受領のファイルが壊れていても、止めずに {} か案内の JSON を返す。
  await put(root, `.harness/runtime/usage/${SESSION}.json`, '{broken');
  const broken = hook(root, 'stop', { ...input, last_assistant_message: '直しました。' });
  assert.equal(broken.status, 0, broken.stderr);
  assert.equal(JSON.parse(broken.stdout.trim()).decision, undefined);
});

test('AC-8: Stop の hook（Copilot）: block の理由の要約値を受領に残し、入力として戻った理由を次の Stop で人の発言に数えない。provider は入力の形から決める', async (t) => {
  const root = await fixture(t, { tools: true });
  const input = await longConversation(root, { provider: 'copilot', asks: ['売上の画面を直して'] });
  const english = 'I have fixed the aggregation logic and updated all of the related tests in the project so that the totals now match the expected values for every region and every month in the report.';
  // Copilot の hook の入力に、Claude Code の設定の hook（--provider claude）が動いた場合。
  const blocked = hook(root, 'stop', { ...input, stop_hook_active: false, last_assistant_message: english }, { provider: 'claude' });
  assert.equal(blocked.status, 0, blocked.stderr);
  const output = JSON.parse(blocked.stdout.trim());
  assert.equal(output.decision, 'block');
  let usage = await readUsage(root, SESSION);
  assert.equal(usage.provider, 'copilot');
  assert.equal(usage.hookProvider, 'claude');
  assert.deepEqual(usage.blockReasonDigests, [blockReasonDigest(output.reason)]);
  assert.equal(JSON.stringify(usage).includes(output.reason.slice(0, 20)), false, '理由の本文を受領に残さない');
  assert.equal(usage.transcript.humanTurns, 1);
  // Copilot が理由を次の入力（queued）として戻し、AI が続けた後の Stop。
  const queued = copilotHuman(output.reason, { timestamp: AFTER });
  queued.data.delivery = 'queued';
  await appendFile(input.transcriptPath, jsonl([queued, copilotAssistant('日本語で直しました。')]));
  const continued = hook(root, 'stop', { ...input, stop_hook_active: true, last_assistant_message: '日本語で直しました。' }, { provider: 'copilot' });
  assert.equal(continued.status, 0, continued.stderr);
  usage = await readUsage(root, SESSION);
  assert.equal(usage.transcript.humanTurns, 1, '戻った理由は人の発言に数えない');
  assert.equal(usage.transcript.lastHumanAt, HUMAN_AT);
});

test('Stop の hook: 区切りで台帳に未整理の候補がある時は、候補の理由で止め、案内は出さない（候補と案内の組み合わせ）', async (t) => {
  const root = await fixture(t, { tools: true });
  // 指示の形の人の発言（判断の印）があり、このターンに台帳への書き込みが無い。作業記録の checkpoint がこのターンにあるので区切り。
  const input = await longConversation(root, { asks: ['売上の画面を開いて', '一覧の並び順を直して', '次は集計もお願いします'] });
  const result = hook(root, 'stop', { ...input, last_assistant_message: '集計を直しました。' });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout.trim());
  assert.equal(output.decision, 'block');
  assert.match(output.reason, /候補/);
  assert.equal(output.systemMessage, undefined);
  // 続きの停止では止めず、案内を出す（候補は残ったまま）。
  const continued = hook(root, 'stop', { ...input, stop_hook_active: true, last_assistant_message: '集計を直しました。' });
  assert.equal(JSON.parse(continued.stdout.trim()).decision, undefined);
});

test('settings.json の statusLine はハーネスの statusline のコマンドを指す', async () => {
  const settings = JSON.parse(await readFile(join(repository, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(settings.statusLine, { type: 'command', command: 'node tools/agent-hook.mjs statusline --provider claude' });
});
