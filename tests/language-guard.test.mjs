// 回答言語の確認。英語中心の最終回答を終了時に1回だけ検出する。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { englishDominant, lastAssistantText, nextLanguageState, requestsOtherLanguage } from '../tools/lib/language-guard.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const englishAnswer = 'I updated the column width in the sales table component and verified the layout in the browser. The change keeps the existing styles and only affects the sales table. Let me know if you want any further adjustments to the spacing or the header font size.';
const japaneseAnswer = '売上表の列幅を120pxから160pxに広げ、`apps/sales/src/SalesTable.tsx` の表示を画面で確認しました。ほかの画面や共通スタイル（theme.css）には影響しません。見出しの文字サイズも調整が必要ならお知らせください。確認に使ったコマンドは `npm test --prefix apps/sales` です。';

test('日本語の技術的な回答は、識別子・コード・パスが多くても英語中心とみなさない', () => {
  assert.equal(englishDominant(japaneseAnswer), false);
  const withCode = '修正しました。\n\n```ts\nexport function updateColumnWidth(table: Table, width: number): void {\n  table.columns.forEach(column => column.setWidth(width));\n  // Keep the header aligned with the body and re-render the virtualized rows.\n}\n```\n\n`SalesTable.tsx` の `columns` 定義だけを変更しています。';
  assert.equal(englishDominant(withCode), false);
  const quoted = '公式資料の該当箇所です。\n\n> Databricks Apps supports multiple frameworks. You can develop locally and deploy the same code to the workspace using the CLI and bundles, including resources and permissions.\n\nこの記述から、ローカル開発とdev環境への配備を同じコードで行えると判断しました。';
  assert.equal(englishDominant(quoted), false);
  assert.equal(englishDominant('Done. Tests passed.'), false);
});

test('英語の回答、日本語の前置き後に英語へ切り替わった回答は英語中心とみなす', () => {
  assert.equal(englishDominant(englishAnswer), true);
  assert.equal(englishDominant('変更しました。 ' + englishAnswer + ' ' + englishAnswer), true);
});

test('別言語の指定は依頼の形だけを拾い、説明文を誤認しない', () => {
  for (const prompt of ['この説明を英語で書いてください', '英語に翻訳して', '以降は英語で', 'Please write this email in English.', 'translate the summary into English', '英訳して']) {
    assert.equal(requestsOtherLanguage(prompt), true, prompt);
  }
  for (const prompt of ['日本語が突然英語になることもある', '英語の資料を読んで要点をまとめて', '英語で書かれたREADMEを確認して', 'API error: Invalid input', '日本語で回答して',
    // 取り違えやすい形（説明文・機能の依頼・受け身）
    'このエラーは英語で説明されているので、意味を教えて', '英語で出力されるログを日本語で要約して', '今後は英語で出力されるエラーメッセージにも対応して', '英訳をチェックして問題点を教えて',
    '英語で報告されたissueを調べて', '英語でお願いされたメールの下書きを確認して', 'エラーメッセージを英語で表示するように実装して', 'UIの文言を英語に変換する機能を追加して']) {
    assert.equal(requestsOtherLanguage(prompt), false, prompt);
  }
  assert.equal(nextLanguageState(null, '今後は英語で出力されるエラーメッセージにも対応して').sticky, false);
  assert.equal(requestsOtherLanguage('英語でお願いします'), true);
});

test('日本語の報告に、囲まれていない英語のエラー行や識別子の一覧があっても英語中心とみなさない', () => {
  const withLog = 'テストが1件失敗しました。原因は入力の検証です。\nError: Expected status 200 but received 500 from the orders endpoint while saving the draft order\n    at saveOrder (apps/orders/server/save.ts:42:11)\n    at processTicksAndRejections (node:internal/process/task_queues:95:5)\n入力の型を直して再実行します。';
  assert.equal(englishDominant(withLog), false);
  const identifiers = '変更した関数: updateColumnWidth, resetColumnWidth, getSalesSummary, formatCurrencyValue, SalesTableHeader, SalesTableRow, sales_summary_view, order_status_code。';
  assert.equal(englishDominant(identifiers), false);
});

test('「以降は英語で」は日本語へ戻す指示まで続き、一度だけの指定は次の発言で戻る', () => {
  let state = nextLanguageState(null, '以降は英語で回答して');
  assert.deepEqual(state, { otherLanguage: true, sticky: true });
  state = nextLanguageState(state, '次の関数を直して');
  assert.equal(state.otherLanguage, true);
  state = nextLanguageState(state, '日本語に戻して');
  assert.deepEqual(state, { otherLanguage: false, sticky: false });
  state = nextLanguageState(state, 'このメールを英語で書いて');
  assert.deepEqual(state, { otherLanguage: true, sticky: false });
  assert.equal(nextLanguageState(state, '続けて').otherLanguage, false);
  // 「以降は英語で」の後、短い言い方でも日本語に戻る。
  const english = nextLanguageState(null, '以降は英語で回答して');
  for (const back of ['日本語で', '日本語で。', 'やっぱり日本語', '日本語でいいです']) assert.equal(nextLanguageState(english, back).otherLanguage, false, back);
});

test('作るものへの依頼（ログ・画面の文言を英語で）は、回答の言語の指定とみなさない', () => {
  assert.equal(requestsOtherLanguage('ログを英語で出力して'), false);
  assert.equal(requestsOtherLanguage('UIの文言を英語にして'), false);
  assert.equal(requestsOtherLanguage('エラーメッセージは英語で表示して、説明は英語で回答して'), true);
});

test('transcriptから最後の利用者メッセージ以降の文章だけを取り出す', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-language-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 't.jsonl');
  await writeFile(path, ['partial line from an earlier cut', JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'old answer before the prompt' }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'internal' }, { type: 'text', text: '最初の段落。' }, { type: 'tool_use', name: 'Read', input: {} }] } }),
    JSON.stringify({ type: 'system', content: 'hook output' }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '最後の段落。' }] } })].join('\n') + '\n');
  assert.equal(await lastAssistantText({ transcript_path: path }), '最初の段落。\n最後の段落。');
  assert.equal(await lastAssistantText({ transcriptPath: path, last_assistant_message: '直接渡された回答' }), '直接渡された回答');
  assert.equal(await lastAssistantText({ transcript_path: join(root, 'missing.jsonl') }), null);
});

test('GitHub Copilot CLI の会話記録（events.jsonl）からも、最後の道具の結果より後の回答だけを取り出し、推論は読まない', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-language-copilot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'events.jsonl');
  // 実際の 1.0.88 の記録と同じ種類の行（内容は架空）。
  await writeFile(path, [
    { type: 'session.start', data: { sessionId: 's' } },
    { type: 'user.message', data: { content: '列幅を広げて', transformedContent: '列幅を広げて <system_reminder>…</system_reminder>' } },
    { type: 'assistant.reasoning', data: { content: '内部の推論。読まない。' } },
    { type: 'assistant.message', data: { content: '', toolRequests: [{ name: 'view' }] } },
    { type: 'tool.execution_start', data: { toolCallId: '1', toolName: 'view', arguments: {} } },
    { type: 'tool.execution_complete', data: { toolCallId: '1', success: true } },
    { type: 'assistant.message', data: { content: '古い途中の回答。', toolRequests: [{ name: 'edit' }] } },
    { type: 'tool.execution_start', data: { toolCallId: '2', toolName: 'edit', arguments: {} } },
    { type: 'tool.execution_complete', data: { toolCallId: '2', success: true } },
    { type: 'assistant.reasoning', data: { content: '最後の推論。読まない。' } },
    { type: 'assistant.message', data: { content: '列幅を160pxに変更しました。', toolRequests: [] } },
    { type: 'assistant.turn_end', data: {} },
    { type: 'hook.start', data: { hookType: 'agentStop' } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');
  assert.equal(await lastAssistantText({ transcriptPath: path }), '列幅を160pxに変更しました。');
  // 回答が無い（道具の結果で終わる）記録は null。
  await writeFile(path, [{ type: 'user.message', data: { content: '依頼' } }, { type: 'tool.execution_complete', data: { toolCallId: '1', success: true } }].map(line => JSON.stringify(line)).join('\n') + '\n');
  assert.equal(await lastAssistantText({ transcriptPath: path }), null);
});

async function fixture(t, product) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, 'harness-language-hook-'));
  t.after(async () => {
    assert.ok(root.startsWith(base + sep));
    await rm(root, { recursive: true, force: true });
  });
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  for (const name of ['harness/router.json', 'harness/workloads.json']) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), await readFile(join(repository, name), 'utf8'));
  }
  if (product) await writeFile(join(root, 'product.config.json'), JSON.stringify({ name: 'demo' }));
  return root;
}
function hook(root, provider, action, payload) {
  const input = provider === 'claude' ? { session_id: 'host-1', ...payload } : { sessionId: 'host-1', ...payload };
  const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), action, '--provider', provider], {
    cwd: root, input: JSON.stringify(input), encoding: 'utf8', timeout: 10000, env: { ...process.env, HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '' },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout) : {};
}
// providerごとに実際の会話記録の形式で書く（Claude Code: type user/assistant と message.content、Copilot CLI: user.message / assistant.message の data.content）。
async function transcript(root, provider, prompt, answer) {
  const path = join(root, 'transcript.jsonl');
  const lines = provider === 'claude'
    ? [{ type: 'user', message: { role: 'user', content: prompt } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } }]
    : [{ type: 'user.message', data: { content: prompt } }, { type: 'tool.execution_complete', data: { toolCallId: '1', success: true } }, { type: 'assistant.message', data: { content: answer, toolRequests: [] } }];
  await writeFile(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return path;
}

for (const provider of ['claude', 'copilot']) {
  for (const product of [false, true]) {
    test(`${provider}${product ? '（開発中プロジェクト）' : '（ハーネス本体）'}: 英語中心の最終回答は終了時に1回だけ日本語での回答を求める`, async t => {
      const root = await fixture(t, product);
      const key = provider === 'claude' ? 'transcript_path' : 'transcriptPath';
      hook(root, provider, 'route', { prompt: '列幅を広げて' });
      const path = await transcript(root, provider, '列幅を広げて', englishAnswer);
      const blocked = hook(root, provider, 'stop', { [key]: path });
      assert.equal(blocked.decision, 'block');
      assert.match(blocked.reason, /日本語で簡潔に回答し直してください/);
      assert.match(blocked.reason, /原文のまま/);
      assert.deepEqual(hook(root, provider, 'stop', { [key]: path, stop_hook_active: true }), {});
      await transcript(root, provider, '列幅を広げて', japaneseAnswer);
      assert.deepEqual(hook(root, provider, 'stop', { [key]: path }), {});
    });
  }

  test(`${provider}: 利用者が英語を指定した場合は求めない`, async t => {
    const root = await fixture(t, true);
    const key = provider === 'claude' ? 'transcript_path' : 'transcriptPath';
    hook(root, provider, 'route', { prompt: 'このメールを英語で書いてください' });
    const path = await transcript(root, provider, 'このメールを英語で書いてください', englishAnswer);
    assert.deepEqual(hook(root, provider, 'stop', { [key]: path }), {});
    hook(root, provider, 'route', { prompt: 'ありがとう。次は一覧画面を直して' });
    assert.equal(hook(root, provider, 'stop', { [key]: path }).decision, 'block');
  });
}

test('依頼ごとの案内に、依頼の種類の最初の関門（人の判断）を添える', async t => {
  const root = await fixture(t, true);
  await installWorkloadCatalog(root);
  const feature = hook(root, 'copilot', 'route', { prompt: '在庫を照会できるAPIを追加したいです。店舗の担当者が商品コードを入れると、今の在庫数が分かるようにしたいです。' }).additionalContext;
  assert.match(feature, /作業の入口の推定: define（skill: define-work）/);
  assert.match(feature, /最初の関門は「作るもの（要件）の決定」/);
  assert.match(feature, /雛形も含めて実装を始めず/);
  // 承認の基準は intake approve（会話の「いいよ」を承認と読まない）。資料・推測は --via agent で示す。
  assert.match(feature, /intake approve まで/);
  assert.match(feature, /--via agent/);
  // 承認された要件の無い案件では、小さな修正の依頼も要件定義（define）に推定し、要件の決定の関門と小さな修正の文を添える。
  const smallPrompt = '売上表の「商品名」の列幅を少し広げてください。今は120pxで、160pxにしたいです。';
  const unapproved = hook(root, 'claude', 'route', { prompt: smallPrompt }).additionalContext;
  assert.match(unapproved, /作業の入口の推定: define（skill: define-work）/);
  assert.match(unapproved, /最初の関門は「作るもの（要件）の決定」/);
  assert.match(unapproved, /intake approve まで/);
  assert.match(unapproved, /小さな修正は要件が無くても直してよい/);
  // 要件の承認の受領証（approval create と同じ場所と欄）を置いた案件では、build に推定し、同じ関門と小さな修正の文を添える。
  await mkdir(join(root, 'work/approvals/S-BASE'), { recursive: true });
  await writeFile(join(root, 'work/approvals/S-BASE/product-intent.json'), JSON.stringify({ schemaVersion: 1, sessionId: 'S-BASE', gate: 'product-intent', decision: 'approved', actor: 'user', evidence: '試験', decidedAt: '2026-12-01T00:00:00Z', artifactHashes: {} }));
  const small = hook(root, 'claude', 'route', { prompt: smallPrompt }).additionalContext;
  assert.match(small, /作業の入口の推定: build（skill: build-work）/);
  assert.match(small, /最初の関門は「作るもの（要件）の決定」/);
  assert.match(small, /intake approve まで/);
  assert.match(small, /小さな修正は要件が無くても直してよい/);
  const followup = hook(root, 'claude', 'route', { prompt: 'もう少し広くして' }).additionalContext;
  assert.match(followup, /手がかりはありません/);
  assert.doesNotMatch(followup, /最初の関門/);
  assert.ok(feature.length < 2000, String(feature.length));
});

test('transcriptが無い・読めない場合は何もしない', async t => {
  const root = await fixture(t, false);
  assert.deepEqual(hook(root, 'claude', 'stop', {}), {});
  assert.deepEqual(hook(root, 'claude', 'stop', { transcript_path: join(root, 'missing.jsonl') }), {});
});
