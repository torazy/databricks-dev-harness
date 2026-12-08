// 会話の長さと推定の費用の計測（statusLine）と、区切りで新しい会話を勧める案内（Stop）の試験。
// どの試験も一時フォルダーに作った案件の形の中で動かし、本物の ~/.claude や利用者の設定を読まない・書かない。
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { claudeAssistant, claudeHuman, copilotAssistant, copilotHuman } from './helpers/human-route-fixture.mjs';
import { markCompacted, readUsage, statusLineValues, stopGuidance, endsWithQuestion, DEFAULT_THRESHOLDS, TRANSCRIPT_BYTES_PER_TOKEN } from '../tools/lib/session-usage.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SESSION = 'b7f3c2a0-1d2e-4f00-9a11-000000000001';
const HUMAN_AT = '2026-12-07T01:00:00.000Z';
const AFTER = '2026-12-07T01:05:00.000Z';
const BEFORE = '2026-12-07T00:55:00.000Z';
const NOW = new Date('2026-12-07T01:06:00.000Z');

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

// 区切りの前提: 開いている作業記録の checkpoint が人の発言より後、会話の記録に人の発言、受領に閾値を越えた値。
async function longConversation(root, { checkpoint = AFTER, asks = ['一覧の並び順はどうなっていますか？', '集計の結果はどう見えますか？'], context = 182_000, cost = 6.4, baseline = 0, provider = 'claude', title = '売上画面の改修' } = {}) {
  await put(root, 'work/sessions/S-20261207-demo.md', `---\nid: S-20261207-demo\ntitle: ${title}\nstatus: active\nlast_checkpoint: ${checkpoint}\n---\n# 作業記録\n`);
  const lines = provider === 'claude'
    ? [claudeHuman(asks[0], { timestamp: '2026-12-07T00:30:00.000Z' }), claudeAssistant('直しました。'), claudeHuman(asks[1], { timestamp: HUMAN_AT }), claudeAssistant('集計を直しました。')]
    : [copilotHuman(asks[0], { timestamp: '2026-12-07T00:30:00.000Z' }), copilotAssistant('直しました。'), copilotHuman(asks[1], { timestamp: HUMAN_AT }), copilotAssistant('集計を直しました。')];
  const transcript = join(root, 'home', 'transcript.jsonl');
  await writeFile(transcript, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  await put(root, `.harness/runtime/usage/${SESSION}.json`, { schemaVersion: 1, sessionId: SESSION, startedAt: '2026-12-07T00:00:00.000Z',
    context: { latestTokens: context, maxTokens: context, source: 'statusline' }, cost: { totalUsd: cost, baselineUsd: baseline, estimated: true } });
  return provider === 'claude' ? { session_id: SESSION, transcript_path: transcript } : { sessionId: SESSION, transcriptPath: transcript };
}

const guidance = (root, input, options = {}) => stopGuidance(root, input, { env: {}, now: NOW, pendingCandidates: async () => [], ...options });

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
  assert.equal(message, 'この会話は長くなっています（文脈 約 18 万トークン・推定 $6.40）。\n判断の台帳は 0 件です。決まったことがあれば node tools/harness.mjs decision add で台帳に残してから、新しい会話で『売上画面の改修 の続き』と送ると、そこから再開できます。');
  assert.doesNotMatch(message, /記録済み/);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.guidance.count, 1);
  assert.deepEqual(usage.guidance.keys.sort(), [`context-${DEFAULT_THRESHOLDS.contextTokens}`, `cost-${DEFAULT_THRESHOLDS.costIncreaseUsd}`].sort());
  assert.equal(usage.transcript.humanTurns, 2);
  assert.equal(usage.transcript.lastHumanAt, HUMAN_AT);
  assert.equal(JSON.stringify(usage).includes('集計もお願いします'), false, '人の発言の本文を受領に残さない');
  // 2 回目（同じ閾値）は出さない。
  assert.equal(await guidance(root, { ...input, last_assistant_message: '集計を直しました。' }), null);
  // 別の閾値（人の発言の数）を越えた時は、その閾値の分を 1 回出す。
  await put(root, 'product.config.json', { name: 'demo', session: { thresholds: { humanTurns: 2 } } });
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
  await put(root, 'work/sessions/S-20261207-demo.md', `---\nid: S-20261207-demo\ntitle: x\nstatus: closed\nlast_checkpoint: ${AFTER}\n---\n`);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }), null);
  assert.equal((await readUsage(root, SESSION)).guidance, undefined, '出さなかった時は印を残さない');
});

test('AI の最後の文が人への問いで終わる時は案内しない（入力が無ければ会話の記録の最後の AI の文を見る）', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。次は集計の画面も直しますか？' }), null);
  assert.equal(await guidance(root, { ...input, lastAssistantMessage: 'どちらにしますか?\n' }), null);
  assert.equal(endsWithQuestion('進めてよいですか？」'), true);
  assert.equal(endsWithQuestion('なぜ？を書きました。'), false);
  // 入力に最後の文が無い時は、会話の記録の最後の AI の文（問いで終わる）を見る。
  const transcript = input.transcript_path;
  await writeFile(transcript, [claudeHuman('直して', { timestamp: HUMAN_AT }), claudeAssistant('この方針でよいですか？')].map((line) => JSON.stringify(line)).join('\n') + '\n');
  await rm(join(root, `.harness/runtime/usage/${SESSION}.json`));
  await put(root, `.harness/runtime/usage/${SESSION}.json`, { context: { maxTokens: 182_000, source: 'statusline' } });
  assert.equal(await guidance(root, { session_id: SESSION, transcript_path: transcript }), null);
});

test('未整理の決定の候補がある時・候補を数えられない時は案内しない', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }, { pendingCandidates: async () => [{ kind: 'correction' }] }), null);
  assert.equal(await guidance(root, { ...input, last_assistant_message: '直しました。' }, { pendingCandidates: async () => { throw new Error('壊れた台帳'); } }), null);
  assert.equal((await readUsage(root, SESSION)).guidance, undefined);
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
  assert.match(message, /^この会話は長くなっています（文脈の窓の大半を使用・compact 済み）。/);
  assert.equal((await readUsage(root, SESSION)).compact.count, 1);
  // 大きな会話の記録（係数 × 閾値を越える）は、印が無くても推定で越える。
  const other = 'c0ffee00-0000-4000-8000-000000000002';
  const big = join(root, 'home', 'big.jsonl');
  const padding = JSON.stringify({ type: 'progress', data: 'x'.repeat(1000) });
  const count = Math.ceil((DEFAULT_THRESHOLDS.contextTokens * TRANSCRIPT_BYTES_PER_TOKEN) / padding.length) + 1;
  await writeFile(big, [JSON.stringify(claudeHuman('続けて', { timestamp: HUMAN_AT })), ...Array(count).fill(padding)].join('\n') + '\n');
  const estimated = await guidance(root, { session_id: other, transcript_path: big, last_assistant_message: '直しました。' });
  assert.match(estimated, /文脈 約 \d+ 万トークン（会話の記録の大きさからの推定）/);
});

test('会話の記録は前回の続きから読み、人の発言の数を足していく（本文は残さない）', async (t) => {
  const root = await fixture(t);
  const input = await longConversation(root, { context: 1000, cost: 0 });
  await guidance(root, input);
  assert.equal((await readUsage(root, SESSION)).transcript.humanTurns, 2);
  await writeFile(input.transcript_path, (await readFile(input.transcript_path, 'utf8')) + JSON.stringify(claudeHuman('三つ目の依頼', { timestamp: AFTER })) + '\n');
  await guidance(root, input);
  const usage = await readUsage(root, SESSION);
  assert.equal(usage.transcript.humanTurns, 3);
  assert.equal(usage.transcript.lastHumanAt, AFTER);
  assert.equal(JSON.stringify(usage).includes('三つ目'), false);
});

// ---- hook 全体（agent-hook.mjs stop）の出力の形 ----

test('Stop の hook: 案内は systemMessage の 1 つの JSON で返し、止めない（Claude Code・Copilot）', async (t) => {
  for (const provider of ['claude', 'copilot']) {
    const root = await fixture(t, { tools: true });
    const input = await longConversation(root, { provider });
    const result = hook(root, 'stop', { ...input, last_assistant_message: '集計を直しました。' }, { provider });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.decision, undefined, `${provider}: 止めない`);
    assert.equal(output.systemMessage.split('\n').length, 2);
    assert.match(output.systemMessage, /^この会話は長くなっています（文脈 約 18 万トークン・推定 \$6\.40）。\n判断の台帳は 0 件です。決まったことがあれば node tools\/harness\.mjs decision add で台帳に残してから、新しい会話で/);
    assert.doesNotMatch(output.systemMessage, /記録済み/);
    // 2 回目は {}。
    const again = hook(root, 'stop', { ...input, last_assistant_message: '集計を直しました。' }, { provider });
    assert.deepEqual(JSON.parse(again.stdout.trim()), {});
  }
});

test('Stop の hook: block の理由がある時は block を優先し案内を出さない。壊れた受領でも止めない', async (t) => {
  const root = await fixture(t, { tools: true });
  const input = await longConversation(root);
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

test('Stop の hook: 区切りで台帳に未整理の候補がある時は、候補の理由で止め、案内は出さない（候補と案内の組み合わせ）', async (t) => {
  const root = await fixture(t, { tools: true });
  // 指示の形の人の発言（判断の印）があり、このターンに台帳への書き込みが無い。作業記録の checkpoint がこのターンにあるので区切り。
  const input = await longConversation(root, { asks: ['一覧の並び順を直して', '次は集計もお願いします'] });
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
