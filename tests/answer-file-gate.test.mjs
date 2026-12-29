// 答えをファイルで渡す形（intake brief set --file・intake answer --file）が、hook の道具の前の判定（policyDecision）に止められない事を固定する。
// hook の判定のコードは変えない。文字列を判定の関数に渡すだけで、コマンドは実行しない。比べる相手（旗の形を変数に入れた実機の形）は今と同じ ask・deny。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { policyDecision } from '../tools/lib/hook-policy.mjs';
import { hookFixture, put } from './helpers/hook.mjs';

const ID = '20261216-035240-958-支社別売上の落ち込み発見アプリ';
const FILE = `docs/product/intake/${ID}/answers.json`;
const QUOTE = 'Databricks の sales.monthly_sales というテーブルにあります。管理は情報システムの田中さんです。';
const SET = `node tools/harness.mjs intake brief set --id ${ID}`;
const TALK = { HARNESS_LOOP_ID: '', HARNESS_DRIVE_ID: '' };
const ALONE = { HARNESS_LOOP_ID: 'L-1', HARNESS_DRIVE_ID: '' };
const actionOf = result => result?.action ?? 'none';

// Claude Code の Bash と GitHub Copilot の powershell の入力の形。
const SHELLS = [
  ['Claude Code の Bash', (root, command) => ({ tool_name: 'Bash', tool_input: { command }, cwd: root, session_id: 's-gate', hook_event_name: 'PreToolUse' })],
  ['GitHub Copilot の powershell', (root, command) => ({ toolName: 'powershell', toolArgs: { command }, cwd: root, sessionId: 's-gate', timestamp: 0, toolCallId: 't1' })],
];
const EDITS = [
  ['Claude Code の Write', (root, path, text) => ({ tool_name: 'Write', tool_input: { file_path: path, content: text }, cwd: root, session_id: 's-gate', hook_event_name: 'PreToolUse' })],
  ['GitHub Copilot の create', (root, path, text) => ({ toolName: 'create', toolArgs: { path, file_text: text }, cwd: root, sessionId: 's-gate', timestamp: 0, toolCallId: 't1' })],
];
// ファイルの形（行に書くのは依頼の ID とパスだけ）。
const FILE_FORMS = [
  ['素の形', `${SET} --file ${FILE}`],
  ['後ろに 2>&1 | tail -3', `${SET} --file ${FILE} 2>&1 | tail -3`],
  ['依頼の ID を変数に入れた形', `ID=${ID}; node tools/harness.mjs intake brief set --id $ID --file docs/product/intake/$ID/answers.json`],
  ['コマンドを変数に入れた形', `B="${SET}"; $B --file ${FILE} 2>&1 | tail -3`],
  ['関数にまとめた形', `b(){ node tools/harness.mjs intake brief set "$@" 2>&1 | tail -2; }; b --id ${ID} --file ${FILE}`],
  ['後ろに >/dev/null', `${SET} --file ${FILE} >/dev/null`],
  ['前に cd "…" &&', `cd "C:/tmp/sales" && ${SET} --file ${FILE}`],
  ['intake answer --file', `node tools/harness.mjs intake answer --id ${ID} --file ${FILE}`],
  ['PowerShell の変数の形', `$id = '${ID}'; node tools/harness.mjs intake brief set --id $id --file "docs/product/intake/$id/answers.json"`],
  ['PowerShell の ; で 2 つつないだ形', `${SET} --file ${FILE}; node tools/harness.mjs intake brief show --id ${ID}`],
];

// 作業記録の無い案件と、開いている作業記録（骨子の段の依頼が作る形: 要件定義・人の判断待ち）のある案件。
const SESSION = '---\nid: S-1\ntitle: demo\nstatus: active\nintent: define\nprovider: claude\nphase: define\ngate_status: pending\nrequirement: unassigned\narchitecture: unassigned\nplan: unassigned\nupdated: 2026-12-17T00:00:00Z\n---\n\n# Session\n';
async function projects(t) {
  const bare = await hookFixture(t, { product: true, prefix: 'harness-answer-file-gate-0' });
  const recorded = await hookFixture(t, { product: true, prefix: 'harness-answer-file-gate-0' });
  await put(recorded, 'work/sessions/S-1.md', SESSION);
  await put(recorded, `docs/product/intake/${ID}/intake.json`, { id: ID, sessionId: 'S-1', tier: 2 });
  return [['作業記録の無い案件', bare], ['作業記録のある案件', recorded]];
}

test('答えをファイルで渡す形は、Claude Code の Bash と GitHub Copilot の powershell、対話と無人、作業記録のある案件と無い案件のどれでも、hook の判定が何も決めない', async (t) => {
  for (const [project, root] of await projects(t)) {
    for (const [form, command] of FILE_FORMS) {
      for (const [tool, make] of SHELLS) {
        for (const [mode, env] of [['対話', TALK], ['無人', ALONE]]) {
          assert.equal(actionOf(await policyDecision(root, make(root, command), { env })), 'none', `${project}・${form}・${tool}・${mode}: ${command}`);
        }
      }
    }
  }
});

test('答えのファイルを Write・create で依頼の記録のフォルダーの下に書く操作は、作業記録のある案件でも無い案件でも、hook の判定が何も決めない', async (t) => {
  const text = JSON.stringify({ rows: [{ item: 'B-04', quote: QUOTE }] });
  for (const [project, root] of await projects(t)) {
    const path = `${root.replace(/\\/g, '/')}/${FILE}`;
    for (const [tool, make] of EDITS) {
      for (const [mode, env] of [['対話', TALK], ['無人', ALONE]]) {
        assert.equal(actionOf(await policyDecision(root, make(root, path, text), { env })), 'none', `${project}・${tool}・${mode}`);
      }
    }
  }
});

test('比べる相手: 旗の形を変数に入れた実機の形は、今と同じく対話で ask・無人で deny', async (t) => {
  const root = await hookFixture(t, { product: true, prefix: 'harness-answer-file-gate-0' });
  const command = `B="${SET} --via chat"; $B --item B-04 --quote "${QUOTE}" 2>&1 | tail -3`;
  for (const [tool, make] of SHELLS) {
    assert.equal(actionOf(await policyDecision(root, make(root, command), { env: TALK })), 'ask', `${tool}・対話`);
    assert.equal(actionOf(await policyDecision(root, make(root, command), { env: ALONE })), 'deny', `${tool}・無人`);
  }
  // 素の旗の形は、今と同じく何も決めない。
  const plain = `${SET} --item B-04 --via chat --quote "${QUOTE}"`;
  for (const [tool, make] of SHELLS) assert.equal(actionOf(await policyDecision(root, make(root, plain), { env: TALK })), 'none', `${tool}・素の旗の形`);
});

// ---- 会話の終わりの hook（stop）: 答えのファイルを書いて、記録して、道具が消した後 ----
// hook を一時のコピーで process として起こす（tests/hooks.test.mjs と同じ起こし方）。記録の CLI は実行しない（道具がした事＝台帳を書いて答えのファイルを消す、を手で再現する）。
function hook(root, provider, action, payload) {
  const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), action, '--provider', provider], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 60_000, input: JSON.stringify(payload),
    env: { ...process.env, HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', HARNESS_DRIVE_ID: '', HARNESS_DRIVE_TASK: '' },
  });
  const raw = (result.stdout ?? '').trim();
  return { ...result, raw, output: raw ? JSON.parse(raw) : {} };
}
const HOST = { claude: { session_id: 's-stop', hook_event_name: 'PreToolUse' }, copilot: { sessionId: 's-stop', timestamp: 0, toolCallId: 't1' } };
const editInput = (provider, root, path, text) => provider === 'claude'
  ? { ...HOST.claude, tool_name: 'Write', tool_input: { file_path: path, content: text }, cwd: root }
  : { ...HOST.copilot, toolName: 'create', toolArgs: { path, file_text: text }, cwd: root };
const shellInput = (provider, root, command) => provider === 'claude'
  ? { ...HOST.claude, tool_name: 'Bash', tool_input: { command }, cwd: root }
  : { ...HOST.copilot, toolName: 'powershell', toolArgs: { command }, cwd: root };
const stopInput = (provider, root) => provider === 'claude' ? { session_id: 's-stop', hook_event_name: 'Stop', cwd: root } : { sessionId: 's-stop', timestamp: 0, stopReason: 'end_turn', cwd: root };
const decided = result => result.output.permissionDecision ?? result.output.hookSpecificOutput?.permissionDecision ?? 'none';

for (const provider of ['claude', 'copilot']) {
  test(`${provider}: 答えのファイルを書いて、記録して、道具が消した後の会話の終わりの hook（stop）は、消えたファイルを理由に止めない（作業記録のある案件と無い案件）`, async (t) => {
    for (const [project, root] of await projects(t)) {
      const ledger = `docs/product/intake/${ID}/intake.json`;
      await put(root, ledger, { id: ID, sessionId: 'S-1', tier: 2, brief: { items: {} } });
      const text = JSON.stringify({ rows: [{ item: 'B-04', quote: QUOTE }] });
      // 1. 編集の道具で答えのファイルを書く（道具の前の hook を通してから書く。実際の編集と同じ順）。
      const written = hook(root, provider, 'policy', editInput(provider, root, `${root.replace(/\\/g, '/')}/${FILE}`, text));
      assert.equal(written.status, 0, written.stderr);
      assert.equal(decided(written), 'none', `${project}: 答えのファイルの書き込み ${written.raw.slice(0, 300)}`);
      await put(root, FILE, text);
      // 2. 記録のコマンド（道具の前の hook を通す）。道具がした事を再現する: 台帳を書き、答えのファイルを消す。
      const recorded = hook(root, provider, 'policy', shellInput(provider, root, `${SET} --file ${FILE}`));
      assert.equal(recorded.status, 0, recorded.stderr);
      assert.equal(decided(recorded), 'none', `${project}: 記録のコマンド ${recorded.raw.slice(0, 300)}`);
      await put(root, ledger, { id: ID, sessionId: 'S-1', tier: 2, brief: { items: { 'B-04': [{ answer: QUOTE, via: 'chat', quote: QUOTE }] } } });
      await rm(join(root, FILE));
      assert.equal(existsSync(join(root, FILE)), false);
      // 3. 会話の終わり。止めない（block を出さない）し、消えたファイルの名前を理由にも作業ログにも出さない。
      const stopped = hook(root, provider, 'stop', stopInput(provider, root));
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.notEqual(stopped.output.decision, 'block', `${project}: ${stopped.raw.slice(0, 600)}`);
      assert.ok(!stopped.raw.includes('answers.json'), `${project}: ${stopped.raw.slice(0, 600)}`);
      const logs = await readdir(join(root, 'work/log')).catch(() => []);
      assert.deepEqual(logs, [], `${project}: 消えた答えのファイルを作業ログに数えない`);
    }
  });
}
