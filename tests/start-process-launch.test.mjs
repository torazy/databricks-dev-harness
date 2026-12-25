// PowerShell の Start-Process の起動を組み立てて、会話でも配備・git の規則に通す。
// 実物の databricks・git は起こさない（コマンドは判定する文字列だけ）。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { commandViolation, deploymentIntents, startProcessLaunch, startProcessTarget, UNATTENDED_DENY_DEFAULT } from '../tools/lib/command-policy.mjs';
import { parseCommands } from '../tools/lib/shell-parse.mjs';
import { loadPlatformRules, deploymentFingerprint, enforceDeployment, targetDecision, PLATFORM_REASON, CHECK_DIRECTORY, DEPLOYMENT_RECORDS } from '../tools/lib/platform.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_HOST = 'https://dev.cloud.databricks.com', PROD_HOST = 'https://prod.cloud.databricks.com';
const ROOT_YML = 'bundle:\n  name: smoke\ninclude:\n  - resources/*.yml\ntargets:\n  dev:\n    mode: development\n  prod:\n    mode: production\n';

// 本番の配備先・破棄の形。
const PROD_FORMS = [
  "Start-Process databricks -WorkingDirectory apps/x -ArgumentList 'bundle','deploy','-t','prod','--profile','PROD' -Wait",
  "saps databricks -ArgumentList 'bundle','deploy','-t','prod','--profile','PROD'",
  "start databricks -ArgumentList 'bundle','deploy','-t','prod','--profile','PROD'",
  "Start-Process databricks -ArgumentList:'bundle','deploy','-t','prod'",
  "Start-Process databricks -ArgumentList @('bundle','deploy','-t','prod')",
  "Start-Process databricks -ArgumentList ('bundle','deploy','-t','prod')",
  "Start-Process -FilePath databricks.exe -ArgumentList 'bundle','deploy','-t','prod','--profile','PROD'",
  "Start-Process databricks -ArgumentList 'bundle','deploy','--target=prod','--profile','PROD'",
  "Start-Process databricks -ArgumentList 'bundle','destroy'",
];
const DEV_FORM = "Start-Process databricks -ArgumentList 'bundle','deploy','-t','dev','--profile','DEV'";
const DEV_NO_PROFILE = "Start-Process databricks -ArgumentList 'bundle','deploy','-t','dev'";
const OPAQUE_FORM = 'Start-Process databricks -ArgumentList $a';
const GIT_BLOCK = ["Start-Process git -ArgumentList 'reset','--hard'", "Start-Process git -ArgumentList 'push','-f'"];
// 括弧の式の引数（実行時に決まる）。
const PAREN_EXPRESSIONS = ['Start-Process databricks -ArgumentList (Get-Content args.txt)', 'Start-Process databricks -ArgumentList (Get-Args)', 'Start-Process databricks (gc args.txt)'];
// \ を含む Windows のパスで起こす databricks。
const WINDOWS_TOOL = 'Start-Process C:\\tools\\databricks.exe';
const PASS_FORMS = ['Start-Process notepad', 'Start-Process code .', "Start-Process git -ArgumentList 'status'", "Start-Process git -ArgumentList 'stash','push'"];

function rules() {
  return {
    schemaVersion: 1, platform: { id: 'acme', version: '2026-10' },
    environments: [
      { id: 'dev', role: 'development', match: { workspaceHost: DEV_HOST }, rules: { agentMayDeploy: true, agentMayRun: true, deployBy: 'agent' } },
      { id: 'prod', role: 'production', match: { workspaceHost: PROD_HOST, catalog: 'prod_sales' }, rules: { agentMayDeploy: false, agentMayRun: false, deployBy: 'human', route: 'リリース手順書' } },
    ],
    targets: { dev: 'dev', stg: 'dev', prod: 'prod' },
    approval: { actor: '利用者', decidedAt: '2026-10-04T00:00:00Z', evidence: 'work/evidence/platform/2026-10-04-decision.md', provenance: 'human-decision-record' },
  };
}

// 案件の一時フォルダー。platform: 決め事（platform.config.json）と根の Bundle を置く。hook: hook の本体を写す。
async function fixture(t, { platform = false, hook = false } = {}) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-start-process-'));
  t.after(async () => { assert.ok(root.startsWith(`${base}${sep}`)); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, 'harness'), { recursive: true });
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  if (hook) {
    await mkdir(join(root, 'tools'), { recursive: true });
    await cp(join(repository, 'tools/agent-hook.mjs'), join(root, 'tools/agent-hook.mjs'));
    await cp(join(repository, 'tools/lib'), join(root, 'tools/lib'), { recursive: true });
  }
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ schemaVersion: 1, name: 'smoke', displayName: 'smoke', initializedAt: '2026-01-01T00:00:00Z' }));
  if (platform) {
    await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
    await writeFile(join(root, 'databricks.yml'), ROOT_YML);
    await mkdir(join(root, 'resources'), { recursive: true });
    await writeFile(join(root, 'resources/job.yml'), 'resources:\n  jobs:\n    j:\n      name: j\n');
  }
  return root;
}
// 根の Bundle の dev の合格の記録を直接置く（tests/platform-nested-bundle.test.mjs の passRecord と同じ形）。
async function passRecord(root, { target = 'dev', profile = 'DEV', vars = [] } = {}) {
  const fingerprint = await deploymentFingerprint(root, { target, profile, vars, bundle: null });
  const record = {
    schemaVersion: 1, fingerprint, target, profile, vars, environmentId: 'dev', role: 'development',
    observed: { workspaceHost: DEV_HOST, workspaceId: '1234', rootPath: '/Workspace/Users/a@x/.bundle/smoke/dev', mode: 'development', catalogs: ['dev_sales'], runAs: { kind: 'user', name: 'a@x' }, userName: 'a@x' },
    checkedAt: new Date().toISOString(), executableOverride: false, result: 'pass',
  };
  await mkdir(join(root, CHECK_DIRECTORY), { recursive: true });
  await writeFile(join(root, CHECK_DIRECTORY, `${fingerprint}.json`), JSON.stringify(record));
}
// hook が commandViolation に渡すのと同じ形の決め事。
const platformOf = async root => ({ ...(await loadPlatformRules(root)), targetDecision, reasons: PLATFORM_REASON });
const launchOf = text => startProcessLaunch(parseCommands(text, { shell: 'powershell' }).find(item => /^(?:start-process|saps|start)$/.test(item.program)));
const deploymentRecords = async root => (await readdir(join(root, DEPLOYMENT_RECORDS)).catch(() => [])).length;

// ---- hook を通す（tests/hooks.test.mjs の起こし方に合わせる）----
function invoke(root, provider, payload) {
  const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'policy', '--provider', provider], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 10_000, input: JSON.stringify(payload),
    env: { ...process.env, HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', HARNESS_DRIVE_ID: '', HARNESS_DRIVE_TASK: '', DATABRICKS_CONFIG_PROFILE: '', DATABRICKS_HOST: '' },
  });
  const text = result.stdout.trim();
  return { ...result, output: text ? JSON.parse(text) : {} };
}
// Claude Code の PowerShell のツールと、Copilot の powershell のツール。
const HOSTS = [
  ['claude', command => ({ tool_name: 'PowerShell', tool_input: { command } })],
  ['copilot', command => ({ toolName: 'powershell', toolArgs: { command } })],
];
// asked: 関門が承認を求めた（ask。両方の形が ask）。deny でも ask でもなければ、今までどおり何も出さない。
function hookDecision(root, provider, payload, label) {
  const result = invoke(root, provider, payload);
  assert.equal(result.status, 0, result.stderr);
  const decision = result.output.permissionDecision ?? result.output.hookSpecificOutput?.permissionDecision;
  const denied = decision === 'deny', asked = decision === 'ask';
  if (asked) {
    assert.equal(result.output.hookSpecificOutput?.permissionDecision, 'ask', label);
    assert.match(result.output.permissionDecisionReason ?? '', /分けて単純な形で書き直せば自動で判定できます/, label);
  }
  if (!denied && !asked) assert.deepEqual(result.output, {}, label);
  return { denied, asked, reason: result.output.permissionDecisionReason ?? result.output.hookSpecificOutput?.permissionDecisionReason ?? '' };
}
// 細かい判定は止めないが、Start-Process（前置き・別のシェルへの受け渡し）に危険な語の組（git の push・stash・worktree、databricks の deploy）を渡す形は、
// 関門が承認を求める（deny にはしない）。それ以外の止めない形は何も出さない。
const GATE_ASK = new Set([DEV_FORM, "Start-Process git -ArgumentList 'stash','push'", "Start-Process git -ArgumentList 'worktree','list'", "Start-Process git -ArgumentList 'push','origin','main'"]);

test('起動の組み立て（プログラムと語の並び・-WorkingDirectory・組み立てられない印）と、既存の startProcessTarget の結果', () => {
  assert.deepEqual(launchOf(PROD_FORMS[0]), { argv: ['databricks', 'bundle', 'deploy', '-t', 'prod', '--profile', 'PROD'], workingDirectory: 'apps/x', opaque: false });
  for (const text of PROD_FORMS.slice(1, 6)) assert.deepEqual(launchOf(text).argv.slice(0, 5), ['databricks', 'bundle', 'deploy', '-t', 'prod'], text);
  assert.deepEqual(launchOf(PROD_FORMS[6]).argv.slice(0, 3), ['databricks.exe', 'bundle', 'deploy']);
  assert.deepEqual(launchOf("Start-Process databricks -wd apps/x 'bundle deploy'"), { argv: ['databricks', 'bundle', 'deploy'], workingDirectory: 'apps/x', opaque: false });
  // 引数やプログラム名が変数・式・スプラットなら組み立てられない印を付ける。
  for (const text of [OPAQUE_FORM, 'Start-Process databricks @params', 'Start-Process databricks -ArgumentList $(Get-Args)', "Start-Process $exe -ArgumentList 'bundle','deploy'",
    'Start-Process -FilePath $env:DBX -ArgumentList bundle,deploy']) {
    assert.equal(launchOf(text).opaque, true, text);
  }
  for (const text of [...PROD_FORMS, DEV_FORM, ...PASS_FORMS]) assert.equal(launchOf(text).opaque, false, text);
  // Start-Process でないコマンドは組み立てない。
  assert.equal(startProcessLaunch(parseCommands('databricks bundle deploy -t prod', { shell: 'powershell' })[0]), null);
  // 既存の startProcessTarget は argv だけを返す薄い包み。
  const args = parseCommands(PROD_FORMS[0], { shell: 'powershell' })[0].args;
  assert.deepEqual(startProcessTarget(args), launchOf(PROD_FORMS[0]).argv);
});

test('会話（unattendedDeny なし）でも、Start-Process の本番の配備・破棄は決め事の有無にかかわらず止まり、配備は包んだ形として数える', async (t) => {
  const root = await fixture(t, { platform: true });
  const platform = await platformOf(root);
  assert.equal(platform.status, 'ok');
  for (const text of PROD_FORMS) {
    assert.ok(commandViolation(text, { shell: 'powershell' }), `決め事なし: ${text}`);
    assert.ok(commandViolation(text, { shell: 'powershell', platform }), `決め事あり: ${text}`);
    if (!/destroy/.test(text)) assert.equal(deploymentIntents(text, { shell: 'powershell' }).wrapped, true, `包んだ形: ${text}`);
  }
});

test('決め事のある案件では、確認の記録があっても Start-Process の dev の配備と、組み立てられない databricks の起動を包んだ形として止める', async (t) => {
  const root = await fixture(t, { platform: true });
  await passRecord(root);
  const platform = await platformOf(root);
  const enforce = async text => {
    const { direct, wrapped } = deploymentIntents(text, { shell: 'powershell', cwd: root });
    return enforceDeployment(root, { platform, contexts: direct, wrapped, text });
  };
  // 対照: 直接書いた同じ配備は、記録で通る（記録が有効であることの確かめ）。
  assert.equal((await enforce('databricks bundle deploy -t dev --profile DEV')).deny, null);
  for (const text of [DEV_FORM, OPAQUE_FORM, 'Start-Process databricks @params', "Start-Process -FilePath databricks.exe -ArgumentList $args", ...PAREN_EXPRESSIONS]) {
    assert.equal(deploymentIntents(text, { shell: 'powershell', cwd: root }).wrapped, true, text);
    assert.equal((await enforce(text)).deny, PLATFORM_REASON.wrapped, text);
  }
});

test('括弧の式（コマンド・連結）の引数は組み立てられない印が付き、引用した要素だけの括弧は値の並びとして読む', () => {
  for (const text of [...PAREN_EXPRESSIONS, "Start-Process git -ArgumentList ('reset --ha' + 'rd')", "Start-Process git -ArgumentList ('reset', '--ha' + 'rd')"]) {
    assert.equal(launchOf(text).opaque, true, text);
  }
  for (const text of ["Start-Process git -ArgumentList ('push','origin')", "Start-Process git -ArgumentList ('push'; 'origin')", "Start-Process git -ArgumentList ('-C', \"x`\"y\", 'push')",
    "Start-Process databricks -ArgumentList ('bundle','deploy','-t','prod')"]) {
    assert.equal(launchOf(text).opaque, false, text);
  }
});

test('\\ を含む Windows のパス・語の頭の # を、組み立てた後の分解で失わずに読む', async (t) => {
  const root = await fixture(t, { platform: true });
  await passRecord(root);
  const platform = await platformOf(root);
  const conversation = text => commandViolation(text, { shell: 'powershell' });
  // 決め事の無い案件: 直接書いた形と同じ配備・実行の規則の理由で止まる。決め事のある案件でも止まる。
  for (const [launched, written] of [
    [`${WINDOWS_TOOL} -ArgumentList 'bundle','run','job','-t','prod','--profile','PROD'`, 'databricks bundle run job -t prod --profile PROD'],
    [`${WINDOWS_TOOL} -ArgumentList 'apps','deploy','x'`, 'databricks apps deploy x'],
    [`${WINDOWS_TOOL} -ArgumentList 'jobs','run-now','1','--profile','PROD'`, 'databricks jobs run-now 1 --profile PROD'],
    [`${WINDOWS_TOOL} -ArgumentList 'bundle','run','job','-t','dev'`, 'databricks bundle run job -t dev'],
  ]) {
    assert.ok(conversation(written), written);
    assert.equal(conversation(launched), conversation(written), launched);
    assert.ok(commandViolation(launched, { shell: 'powershell', platform }), `決め事あり: ${launched}`);
  }
  // 決め事のある案件: \ を含むパスの dev の配備も包んだ形として止まる（確認の記録があっても）。
  for (const text of [".\\databricks.exe -ArgumentList 'bundle','deploy','-t','dev','--profile','DEV'", "\"C:\\path\\databricks.exe\" -ArgumentList 'bundle','deploy','-t','dev','--profile','DEV'"].map(rest => `Start-Process ${rest}`)) {
    const { direct, wrapped } = deploymentIntents(text, { shell: 'powershell', cwd: root });
    assert.equal(wrapped, true, text);
    assert.equal((await enforceDeployment(root, { platform, contexts: direct, wrapped, text })).deny, PLATFORM_REASON.wrapped, text);
  }
  // 語の頭の # は注釈と読まない（後ろの語を失うと、本番の配備先・プロファイルが見えなくなる）。
  for (const text of ["Start-Process databricks -ArgumentList '#','bundle','deploy','-t','prod'", "Start-Process databricks -ArgumentList 'jobs','run-now','1','#','--profile','PROD'"]) {
    assert.ok(conversation(text), `決め事なし: ${text}`);
    assert.ok(commandViolation(text, { shell: 'powershell', platform }), `決め事あり: ${text}`);
  }
  // 駆動役: \ を含むパスの databricks も無人起動の deny に当たる。
  assert.match(commandViolation(`${WINDOWS_TOOL} -ArgumentList 'jobs','list'`, { shell: 'powershell', unattendedDeny: UNATTENDED_DENY_DEFAULT }) ?? '', /無人の drive/);
});

test('hook（Claude Code の PowerShell・Copilot の powershell）でも \\ を含むパスの Start-Process の配備を止める', async (t) => {
  const plain = await fixture(t, { hook: true });
  const ruled = await fixture(t, { platform: true, hook: true });
  await passRecord(ruled);
  for (const [provider, payloadOf] of HOSTS) {
    for (const text of [`${WINDOWS_TOOL} -ArgumentList 'bundle','run','job','-t','prod','--profile','PROD'`, `${WINDOWS_TOOL} -ArgumentList 'apps','deploy','x'`]) {
      assert.equal(hookDecision(plain, provider, payloadOf(text), `${provider}: ${text}`).denied, true, `決め事なし ${provider}: ${text}`);
    }
    const dev = "Start-Process .\\databricks.exe -ArgumentList 'bundle','deploy','-t','dev','--profile','DEV'";
    const decision = hookDecision(ruled, provider, payloadOf(dev), `${provider}: ${dev}`);
    assert.equal(decision.denied, true, `決め事あり ${provider}: ${dev}`);
    assert.equal(decision.reason, PLATFORM_REASON.wrapped, `決め事あり ${provider}: ${dev}`);
  }
  assert.equal(await deploymentRecords(ruled), 0, '止めた配備の許可の記録は書かない');
});

test('決め事の無い案件の会話では、Start-Process の配備に名前の判定（dev の 1 つ・プロファイルの明示・本番らしい値なし）を当てる', () => {
  const direct = text => commandViolation(text, { shell: 'powershell' });
  // プロファイルの無い dev は止まり、直接書いた形と同じ理由。
  assert.match(direct(DEV_NO_PROFILE) ?? '', /プロファイルの明示/);
  assert.equal(direct(DEV_NO_PROFILE), direct('databricks bundle deploy -t dev'));
  // プロファイルを明示した dev は、直接書いた形と同じく通る。
  assert.equal(direct('databricks bundle deploy -t dev --profile DEV'), null);
  assert.equal(direct(DEV_FORM), null);
  // 本番らしいプロファイル・本番の配備先は、直接書いた形と同じ理由で止まる。
  for (const [launched, written] of [["Start-Process databricks -ArgumentList 'bundle','deploy','-t','dev','--profile','PROD'", 'databricks bundle deploy -t dev --profile PROD'],
    [PROD_FORMS[3], 'databricks bundle deploy -t prod'], ["Start-Process databricks -ArgumentList 'bundle','run','job','-t','dev'", 'databricks bundle run job -t dev']]) {
    assert.ok(direct(launched), launched);
    assert.equal(direct(launched), direct(written), launched);
  }
});

test('会話の Start-Process の git は git の規則に通り、壊さない操作と規則の無いプログラムは止めない', () => {
  for (const text of GIT_BLOCK) assert.match(commandViolation(text, { shell: 'powershell' }) ?? '', /破壊的なGit操作/, text);
  for (const text of PASS_FORMS) assert.equal(commandViolation(text, { shell: 'powershell' }), null, text);
});

test('決め事の無い案件の hook（Claude Code の PowerShell・Copilot の powershell）', async (t) => {
  const root = await fixture(t, { hook: true });
  for (const [provider, payloadOf] of HOSTS) {
    for (const text of [...PROD_FORMS, DEV_NO_PROFILE, ...GIT_BLOCK]) {
      assert.equal(hookDecision(root, provider, payloadOf(text), `${provider}: ${text}`).denied, true, `${provider}: ${text}`);
    }
    assert.match(hookDecision(root, provider, payloadOf(DEV_NO_PROFILE)).reason, /プロファイルの明示/, provider);
    for (const text of [DEV_FORM, ...PASS_FORMS]) {
      const decision = hookDecision(root, provider, payloadOf(text), `${provider}: ${text}`);
      assert.equal(decision.denied, false, `${provider}: ${text}`);
      assert.equal(decision.asked, GATE_ASK.has(text), `${provider}: ${text}（関門の ask）`);
    }
  }
});

test('決め事のある案件の hook は、確認の記録があっても Start-Process の配備を止め、許可の記録を書かない', async (t) => {
  const root = await fixture(t, { platform: true, hook: true });
  await passRecord(root);
  for (const [provider, payloadOf] of HOSTS) {
    for (const text of PROD_FORMS) {
      assert.equal(hookDecision(root, provider, payloadOf(text), `${provider}: ${text}`).denied, true, `${provider}: ${text}`);
    }
    for (const text of [DEV_FORM, OPAQUE_FORM]) {
      const decision = hookDecision(root, provider, payloadOf(text), `${provider}: ${text}`);
      assert.equal(decision.denied, true, `${provider}: ${text}`);
      assert.equal(decision.reason, PLATFORM_REASON.wrapped, `${provider}: ${text}`);
    }
    for (const text of GIT_BLOCK) assert.equal(hookDecision(root, provider, payloadOf(text)).denied, true, `${provider}: ${text}`);
    for (const text of PASS_FORMS) {
      const decision = hookDecision(root, provider, payloadOf(text), `${provider}: ${text}`);
      assert.equal(decision.denied, false, `${provider}: ${text}`);
      assert.equal(decision.asked, GATE_ASK.has(text), `${provider}: ${text}（関門の ask）`);
    }
  }
  assert.equal(await deploymentRecords(root), 0, '止めた配備の許可の記録は書かない');
  // 対照: 直接書いた同じ配備は記録で通り、許可の記録を書く（記録が有効であることの確かめ）。
  assert.equal(hookDecision(root, 'claude', HOSTS[0][1]('databricks bundle deploy -t dev --profile DEV')).denied, false);
  assert.ok(await deploymentRecords(root) > 0);
});

// ---- Start-Process の git のカンマ区切りの配列 ----
// [Start-Process の形, 同じ git を直接書いた形]。直接の形は会話の git の規則で止まる。
const GIT_ARRAY_BLOCK = [
  ["Start-Process git -ArgumentList 'reset','--hard'", 'git reset --hard'],
  ["Start-Process git -ArgumentList 'worktree','remove','-f','../w'", 'git worktree remove -f ../w'],
  ["Start-Process git -ArgumentList 'worktree','remove','--force','../w'", 'git worktree remove --force ../w'],
  ["Start-Process git -ArgumentList 'clean','-fdx'", 'git clean -fdx'],
  ["Start-Process git -ArgumentList 'push','-f'", 'git push -f'],
  ["Start-Process git -ArgumentList 'push','origin','+main'", 'git push origin +main'],
  ["Start-Process git -ArgumentList 'branch','-D','x'", 'git branch -D x'],
  ['Start-Process git -Args reset,--hard', 'git reset --hard'],
  ["Start-Process git -ArgumentList:'reset','--hard'", 'git reset --hard'],
  ["Start-Process -FilePath 'git' -ArgumentList 'reset','--hard'", 'git reset --hard'],
  ["saps git 'reset','--hard'", 'git reset --hard'],
  ["Start-Process git -ArgumentList @('reset','--hard')", 'git reset --hard'],
  ["Start-Process git -ArgumentList ('reset','--hard')", 'git reset --hard'],
];
// 入れ子の PowerShell の中の Start-Process（[入れ子の形, 直接書いた形]）。
const GIT_ARRAY_NESTED = [
  [`pwsh -c "Start-Process git -ArgumentList 'reset','--hard'"`, 'git reset --hard'],
  [`pwsh -c "Start-Process git -ArgumentList 'worktree','remove','-f','../w'"`, 'git worktree remove -f ../w'],
];
// 止めすぎない形（直接書いた形も会話の git の規則で止まらない）。
const GIT_ARRAY_PASS = [
  ["Start-Process git -ArgumentList 'status'", 'git status'],
  ["Start-Process git -ArgumentList 'stash','push'", 'git stash push'],
  ["Start-Process git -ArgumentList 'log','-n','5'", 'git log -n 5'],
  ["Start-Process git -ArgumentList 'worktree','list'", 'git worktree list'],
  ["Start-Process git -ArgumentList 'push','origin','main'", 'git push origin main'],
];

test('会話（unattendedDeny なし）で、カンマ区切り・-Args・-ArgumentList:・-FilePath・saps・@( )・( ) の破壊的な git の Start-Process が、直接書いた git と同じ理由で止まる', () => {
  const conversation = text => commandViolation(text, { shell: 'powershell' });
  for (const [launched, written] of GIT_ARRAY_BLOCK) {
    // 組み立てた語の並びは、直接書いた git と同じ。
    assert.deepEqual(launchOf(launched), { argv: written.split(' '), workingDirectory: null, opaque: false }, launched);
    assert.match(conversation(written) ?? '', /破壊的なGit操作/, written);
    assert.equal(conversation(launched), conversation(written), launched);
  }
});

test('会話で、pwsh -c の中のカンマ区切りの Start-Process の git も、直接書いた git と同じ理由で止まる', () => {
  for (const [nested, written] of GIT_ARRAY_NESTED) {
    for (const shell of ['powershell', 'bash']) {
      assert.match(commandViolation(nested, { shell }) ?? '', /破壊的なGit操作/, `${shell}: ${nested}`);
      assert.equal(commandViolation(nested, { shell }), commandViolation(written, { shell }), `${shell}: ${nested}`);
    }
  }
});

test('会話で、壊さない git の Start-Process（status・stash push・log -n 5・worktree list・push origin main）は、直接書いた git と同じく止めない', () => {
  for (const [launched, written] of GIT_ARRAY_PASS) {
    assert.deepEqual(launchOf(launched).argv, written.split(' '), launched);
    assert.equal(commandViolation(written, { shell: 'powershell' }), null, written);
    assert.equal(commandViolation(launched, { shell: 'powershell' }), null, launched);
  }
});

test('hook（Claude Code の PowerShell・Copilot の powershell）でも、カンマ区切りの git の Start-Process を止め、壊さない形は止めない', async (t) => {
  const root = await fixture(t, { hook: true });
  for (const [provider, payloadOf] of HOSTS) {
    for (const [text, written] of [...GIT_ARRAY_BLOCK, ...GIT_ARRAY_NESTED]) {
      const decision = hookDecision(root, provider, payloadOf(text), `${provider}: ${text}`);
      assert.equal(decision.denied, true, `${provider}: ${text}`);
      assert.equal(decision.reason, hookDecision(root, provider, payloadOf(written), `${provider}: ${written}`).reason, `${provider}: ${text}`);
    }
    for (const [text] of GIT_ARRAY_PASS) {
      const decision = hookDecision(root, provider, payloadOf(text), `${provider}: ${text}`);
      assert.equal(decision.denied, false, `${provider}: ${text}`);
      assert.equal(decision.asked, GATE_ASK.has(text), `${provider}: ${text}（関門の ask）`);
    }
  }
});

// ---- Start-Process の引数を、PowerShell の要素の読み方と Windows の引数の規則の 2 段で読む ----
const DRIVE_GIT_PUSH = { shell: 'powershell', unattendedDeny: ['git push'] };
// [Start-Process の形, 組み立てた語の並び]。駆動役（git push を無人で禁じる）で止まる形。
const ELEMENT_BLOCK = [
  // 分解が外し終えた値の中の ' は Windows の規則では引用ではない（-C の値は 'x、その後ろに push）。
  [`Start-Process git -ArgumentList "-C 'x push origin main"`, ['git', '-C', "'x", 'push', 'origin', 'main']],
  // 囲みの中の Unicode の引用符（‘ ’ と “ ”）。ASCII で開いて同じ類の Unicode で閉じる形も閉じる。
  ['Start-Process git -ArgumentList (‘push’,‘--force’)', ['git', 'push', '--force']],
  ["Start-Process git -ArgumentList ('push’,‘--force')", ['git', 'push', '--force']],
  ['Start-Process git -ArgumentList ("push”,“--force")', ['git', 'push', '--force']],
  // 囲みの要素の中の空白は、Windows の規則で語が分かれる。
  ["Start-Process git -ArgumentList ('push origin')", ['git', 'push', 'origin']],
  ["Start-Process git -ArgumentList ('-C x push')", ['git', '-C', 'x', 'push']],
  // 囲みの中の ` で逃がした引用は、要素の中の " として残り、Windows の規則で引用として外れる。
  ['Start-Process git -ArgumentList ("-C `"x`" push")', ['git', '-C', 'x', 'push']],
];

test('駆動役で、語の頭の \' ・囲みの Unicode の引用符・ASCII で開いて Unicode で閉じる形・要素の中の空白・` で逃がした引用の git push が止まる', () => {
  for (const [text, argv] of ELEMENT_BLOCK) {
    assert.deepEqual(launchOf(text).argv, argv, text);
    assert.ok(commandViolation(text, DRIVE_GIT_PUSH), text);
  }
});

test('分解が外し終えた値の中の Unicode の引用符は普通の文字で、引用した値の ( を囲みと誤認しない', () => {
  // “ を引用と読んで 1 語にすると push を隠す。今と同じく止まる。
  const unicodeInValue = "Start-Process git -ArgumentList '-c x.y=“1 push origin main'";
  assert.deepEqual(launchOf(unicodeInValue).argv, ['git', '-c', 'x.y=“1', 'push', 'origin', 'main']);
  assert.ok(commandViolation(unicodeInValue, DRIVE_GIT_PUSH), unicodeInValue);
  // 引用した値の頭の ( は囲みではない（分解の印 \u0001 が無い）。(“x を 1 語として読み、“ で後ろの語を飲み込まない。
  // git は (“x をサブコマンドとして読むので、git push ではない（止めない）。
  const quotedParen = "Start-Process git -ArgumentList '(“x push origin main'";
  assert.deepEqual(launchOf(quotedParen).argv, ['git', '(“x', 'push', 'origin', 'main']);
  assert.equal(commandViolation(quotedParen, DRIVE_GIT_PUSH), null, quotedParen);
  // 引用しない ( … ) と @( … )・-ArgumentList:( … ) は、今までどおり値の並び。
  for (const text of ["Start-Process git -ArgumentList ('push','origin')", "Start-Process git -ArgumentList @('push','origin')", "Start-Process git -ArgumentList:('push','origin')",
    "Start-Process git -ArgumentList:('push', 'origin')", "Start-Process git -ArgumentList @('push'; 'origin')"]) {
    assert.deepEqual(launchOf(text).argv, ['git', 'push', 'origin'], text);
    assert.ok(commandViolation(text, DRIVE_GIT_PUSH), text);
  }
});

test('会話で、囲みの中の空白で分かれる配備・apps deploy・git と、二重引用の中の `t が止まる', async (t) => {
  const root = await fixture(t, { platform: true });
  await passRecord(root);
  const platform = await platformOf(root);
  const conversation = text => commandViolation(text, { shell: 'powershell' });
  // 決め事のある案件: 確認の記録があっても、囲みの 1 要素に書いた dev の配備は包んだ形として止まる。
  const devInGroup = "Start-Process databricks -ArgumentList ('bundle deploy -t dev --profile DEV')";
  assert.deepEqual(launchOf(devInGroup).argv, ['databricks', 'bundle', 'deploy', '-t', 'dev', '--profile', 'DEV']);
  const { direct, wrapped } = deploymentIntents(devInGroup, { shell: 'powershell', cwd: root });
  assert.equal(wrapped, true, devInGroup);
  assert.equal((await enforceDeployment(root, { platform, contexts: direct, wrapped, text: devInGroup })).deny, PLATFORM_REASON.wrapped, devInGroup);
  // apps deploy は決め事の有無にかかわらず、直接書いた形と同じ理由で止まる。
  const appsInGroup = "Start-Process databricks -ArgumentList ('apps deploy x')";
  assert.ok(conversation('databricks apps deploy x'));
  assert.equal(conversation(appsInGroup), conversation('databricks apps deploy x'), appsInGroup);
  assert.ok(commandViolation(appsInGroup, { shell: 'powershell', platform }), `決め事あり: ${appsInGroup}`);
  // git: 囲みの中の空白と、二重引用の中の `t（タブ）で語が分かれ、git push -f として止まる。
  for (const text of ["Start-Process git -ArgumentList ('push -f')", 'Start-Process git -ArgumentList "push`t-f"', 'Start-Process git -ArgumentList ("push`t-f")']) {
    assert.deepEqual(launchOf(text).argv, ['git', 'push', '-f'], text);
    assert.match(conversation(text) ?? '', /破壊的なGit操作/, text);
    assert.equal(conversation(text), conversation('git push -f'), text);
  }
  // hook（Claude Code の PowerShell・Copilot の powershell）でも止まる。
  const hooked = await fixture(t, { hook: true });
  for (const [provider, payloadOf] of HOSTS) {
    for (const text of [appsInGroup, "Start-Process git -ArgumentList ('push -f')", 'Start-Process git -ArgumentList "push`t-f"']) {
      assert.equal(hookDecision(hooked, provider, payloadOf(text), `${provider}: ${text}`).denied, true, `${provider}: ${text}`);
    }
  }
});

test('止めすぎない（壊さない git・一重の中の \'\'・空白を含むファイルの名前・\\" の文字の引用符）', () => {
  // 囲みの値の並び・壊さない操作は、駆動役の結果も会話の結果も今と同じ。
  assert.deepEqual(launchOf("Start-Process git -ArgumentList ('push','origin')").argv, ['git', 'push', 'origin']);
  assert.equal(commandViolation("Start-Process git -ArgumentList ('push','origin')", { shell: 'powershell' }), null);
  for (const [text, argv] of [
    ["Start-Process git -ArgumentList ('status')", ['git', 'status']],
    ["Start-Process git -ArgumentList ('it''s')", ['git', "it's"]],
    // 要素 x"y の " は、要素をつないだ後に Windows の規則で引用を開く（git は -C の値 "xy push" を受け取る。PowerShell は要素を引用しない）。
    ["Start-Process git -ArgumentList ('-C', \"x`\"y\", 'push')", ['git', '-C', 'xy push']],
    ["Start-Process git -ArgumentList '-C a\\\"b push'", ['git', '-C', 'a"b', 'push']],
  ]) assert.deepEqual(launchOf(text).argv, argv, text);
  for (const text of ["Start-Process git -ArgumentList ('status')", "Start-Process git -ArgumentList ('it''s')", "Start-Process git -ArgumentList 'it''s'",
    "Start-Process git -ArgumentList 'status','--short'", "Start-Process git -ArgumentList '-C \"C:\\My Repo\" status'"]) {
    assert.equal(commandViolation(text, DRIVE_GIT_PUSH), null, `駆動役: ${text}`);
    assert.equal(commandViolation(text, { shell: 'powershell' }), null, `会話: ${text}`);
  }
  // 規則の無いプログラムに空白を含むパスを渡す形は、駆動役（既定の deny）でも会話でも止めない。
  const notepad = "Start-Process notepad 'C:\\a b\\c.txt'";
  assert.equal(commandViolation(notepad, { shell: 'powershell', unattendedDeny: UNATTENDED_DENY_DEFAULT }), null, notepad);
  assert.equal(commandViolation(notepad, { shell: 'powershell' }), null, notepad);
  // 引用符の \" は文字の " で、引用を開かない（Windows の規則）。後ろの push は語として残る。
  assert.ok(commandViolation("Start-Process git -ArgumentList '-C a\\\"b push'", DRIVE_GIT_PUSH));
});

// 読み方を変えても緩めない形と、読み方しだいで規則に当たる形。[形, 会話で止まるか, 駆動役（git push）で止まるか]。
const CANDIDATE_BLOCK = [
  // 空の要素 '""' を捨てると -C・--profile が次の語を値に取る。空の語を残す読み方・引数をつないで割る簡単な読み方でも見る。
  ["Start-Process git -ArgumentList ('-C', '\"\"', 'reset', '--hard')", true, true],
  ["Start-Process git -ArgumentList ('-C', '\"\"', 'push', '-f')", true, true],
  ["Start-Process git -ArgumentList ('-C', '\"\"', 'push', 'origin', 'main')", false, true],
  ["Start-Process databricks -ArgumentList ('--profile', '\"\"', 'apps', 'deploy', 'a')", true, false],
  // ` の戻しは、その値の位置だけ（-ErrorVariable・-OutVariable の値の ` が -ArgumentList の語に及ばない）。
  ['Start-Process git -ArgumentList \'reset\',\'--hard\' -ErrorVariable "--h`ard"', true, false],
  ['Start-Process git -ArgumentList \'reset\',\'--hard\' -ev "--h`ard"', true, false],
  ['Start-Process databricks -ArgumentList \'bundle\',\'deploy\',\'-t\',\'prod\' -ErrorVariable "d`eploy"', true, false],
  ['Start-Process git -ArgumentList \'push\',\'--force\' -ev "--forc`e"', true, true],
  ['Start-Process git -ArgumentList \'push\',\'-f\' -OutVariable "-`f"', true, true],
  ['Start-Process git -ArgumentList \'push\',\'-f\' -ErrorVariable:"-`f"', true, true],
  // 引用した 1 つの値の中の , ; は PowerShell では 1 要素。分けない読み方でも見る。
  ["Start-Process git -ArgumentList '-C x,y push origin main'", false, true],
  ['Start-Process git -ArgumentList "-C x;y push origin main"', false, true],
  ["Start-Process git -ArgumentList '-c', 'a=b,c push origin main'", false, true],
  // 引用の中の "" は、引用に留まる読み方と、引用を閉じる読み方の両方で見る。
  ["Start-Process git -ArgumentList ('-c', '\"a.b=x\"\"', 'push', '-f')", true, true],
  ["Start-Process git -ArgumentList ('-c', '\"a.b=x\"\"', 'reset', '--hard')", true, false],
  ["Start-Process git -ArgumentList '-c \"a.b=x\"\" push origin main'", false, true],
  // 要素をつないで分ける読み方では -C a の後ろの b がサブコマンドになるが、要素ごとに 1 語とみなす読み方でも見る。
  ["Start-Process git -ArgumentList ('-C', 'a b', 'push')", false, true],
];

test('緩めない形は止まり、読み方の候補（空の語・` の戻しの位置・, ; で分けない・"" で引用を閉じる・引数をつないで割る簡単な読み方）のどれかが規則に当たれば止める', async (t) => {
  for (const [text, chat, drive] of CANDIDATE_BLOCK) {
    if (chat) assert.ok(commandViolation(text, { shell: 'powershell' }), `会話: ${text}`);
    if (drive) assert.ok(commandViolation(text, DRIVE_GIT_PUSH), `駆動役: ${text}`);
  }
  // 代表の読み方（startProcessLaunch・startProcessTarget）は 1 つ。-ErrorVariable の値の ` は -ArgumentList の語を変えない。
  assert.deepEqual(launchOf('Start-Process git -ArgumentList \'reset\',\'--hard\' -ErrorVariable "--h`ard"').argv, ['git', 'reset', '--hard']);
  // 止めすぎない: 引用した文の中の push・URL の , ;・JSON・空白を含むパス・'it''s'・空白を含む値の書式。
  for (const text of ["Start-Process git -ArgumentList 'commit','-m','\"fix push\"'", "Start-Process git -ArgumentList 'commit -m \"fix push\"'",
    "Start-Process git -ArgumentList ('commit', '-m', 'fix push')", "Start-Process chrome 'https://example.com/a?b=1,c=2;d'",
    "Start-Process node -ArgumentList 'x.js','{\"a\":\"git push\"}'", "Start-Process notepad 'C:\\a b\\c.txt'", "Start-Process git -ArgumentList 'it''s'",
    "Start-Process git -ArgumentList '-C \"C:\\My Repo\" status'", "Start-Process git -ArgumentList 'log','--format=\"%h, %s\"'"]) {
    assert.equal(commandViolation(text, DRIVE_GIT_PUSH), null, `駆動役: ${text}`);
    assert.equal(commandViolation(text, { shell: 'powershell', unattendedDeny: UNATTENDED_DENY_DEFAULT }), null, `既定の deny: ${text}`);
    assert.equal(commandViolation(text, { shell: 'powershell' }), null, `会話: ${text}`);
  }
  // hook（Claude Code の PowerShell・Copilot の powershell）でも止まる。
  const root = await fixture(t, { hook: true });
  for (const [provider, payloadOf] of HOSTS) {
    for (const text of [CANDIDATE_BLOCK[0][0], CANDIDATE_BLOCK[4][0], CANDIDATE_BLOCK[13][0]]) {
      assert.equal(hookDecision(root, provider, payloadOf(text), `${provider}: ${text}`).denied, true, `${provider}: ${text}`);
    }
  }
});

// ---- Start-Process の - で始まる位置引数を旗として読み飛ばさない ----
// 分解は引用の有無を出さないので、PowerShell では表に無い - の語を読み飛ばす読み方と位置引数として読む読み方の両方を候補にする。
// cmd・Git Bash の start は、プログラムより後ろの語を旗として読まない。
const launchIn = (text, shell) => startProcessLaunch(parseCommands(text, { shell }).find(item => /^(?:start-process|saps|start)$/.test(item.program)));
// 引用した - で始まる位置引数（1 つの文字列・カンマ区切り）。駆動役（git push を無人で禁じる）で止まる。
const QUOTED_DASH_PUSH = ["Start-Process git '-c x.y=1 push origin main'", "Start-Process -FilePath git '-c x.y=1 push origin main'", "Start-Process git '-C','.','push'"];

test('駆動役と会話で、引用した - で始まる位置引数の git push を読み飛ばさずに止める', async (t) => {
  for (const text of QUOTED_DASH_PUSH) {
    assert.ok(commandViolation(text, DRIVE_GIT_PUSH), `駆動役: ${text}`);
    // 別名（saps・start）と、後ろの switch（-Wait）が付いた形も同じ。
    for (const variant of [text.replace('Start-Process', 'saps'), text.replace('Start-Process', 'start'), `${text} -Wait`]) assert.ok(commandViolation(variant, DRIVE_GIT_PUSH), `駆動役: ${variant}`);
    // 会話: 壊さない push は、直接書いた git と同じく止めない。
    assert.equal(commandViolation(text, { shell: 'powershell' }), null, `会話: ${text}`);
  }
  // 会話: 引用した位置引数の強制 push は、直接書いた git と同じ理由で止まる。
  const force = "Start-Process git '-c x.y=1 push -f origin main'";
  assert.match(commandViolation(force, { shell: 'powershell' }) ?? '', /破壊的なGit操作/, force);
  assert.equal(commandViolation(force, { shell: 'powershell' }), commandViolation('git -c x.y=1 push -f origin main', { shell: 'powershell' }), force);
  // hook（Claude Code の PowerShell・Copilot の powershell）の会話でも止まる。
  const root = await fixture(t, { hook: true });
  for (const [provider, payloadOf] of HOSTS) assert.equal(hookDecision(root, provider, payloadOf(force), `${provider}: ${force}`).denied, true, `${provider}: ${force}`);
});

test('会話で、引用した - で始まる位置引数の本番の配備は決め事の有無にかかわらず止まり、git reset --hard は git の規則で止まる', async (t) => {
  const root = await fixture(t, { platform: true });
  const platform = await platformOf(root);
  const deploy = "Start-Process databricks '-t','prod','bundle','deploy'";
  assert.ok(commandViolation(deploy, { shell: 'powershell' }), `決め事なし: ${deploy}`);
  assert.ok(commandViolation(deploy, { shell: 'powershell', platform }), `決め事あり: ${deploy}`);
  assert.equal(deploymentIntents(deploy, { shell: 'powershell' }).wrapped, true, `包んだ形: ${deploy}`);
  const reset = "Start-Process git '-C','.','reset','--hard'";
  assert.match(commandViolation(reset, { shell: 'powershell' }) ?? '', /破壊的なGit操作/, reset);
  assert.equal(commandViolation(reset, { shell: 'powershell' }), commandViolation('git -C . reset --hard', { shell: 'powershell' }), reset);
  // hook でも止まる。
  const hooked = await fixture(t, { hook: true });
  for (const [provider, payloadOf] of HOSTS) {
    for (const text of [deploy, reset]) assert.equal(hookDecision(hooked, provider, payloadOf(text), `${provider}: ${text}`).denied, true, `${provider}: ${text}`);
  }
});

test('cmd・Git Bash の start の判定は今までどおり（プログラムより後ろの -t を読み飛ばす止めすぎは別に扱い、この変更では通す側に変えない）', async (t) => {
  const written = 'databricks bundle deploy -t dev --profile DEV';
  // 対照: 直接書いた形は決め事の無い案件の会話で通る。
  for (const shell of ['bash', 'cmd']) assert.equal(commandViolation(written, { shell }), null, `${shell}: ${written}`);
  for (const shell of ['bash', 'cmd']) {
    // プログラムより前の旗（/D の値・/WAIT・/B）と題名を読み飛ばし、プログラムより後ろの -t も今までどおり旗として読み飛ばす（組み立てに -t が残らない）。
    for (const text of [`start ${written}`, `start /WAIT ${written}`, `start "" ${written}`, `start "My Title" /WAIT ${written}`, `start /D apps/x /B ${written}`]) {
      assert.deepEqual(launchIn(text, shell).argv, ['databricks', 'bundle', 'deploy', 'dev', '--profile', 'DEV'], `${shell}: ${text}`);
      // 決め事の無い案件の会話で止まる（配備先を指定しない配備。前と同じ判定）。
      assert.match(commandViolation(text, { shell }) ?? '', /配備先を指定しない/, `${shell}: ${text}`);
    }
    // 本番の配備先・強制 push は止まる。
    for (const text of ['start databricks bundle deploy -t prod', 'start /WAIT databricks bundle deploy -t prod --profile PROD']) assert.ok(commandViolation(text, { shell }), `${shell}: ${text}`);
    assert.match(commandViolation('start git push -f', { shell }) ?? '', /破壊的なGit操作/, shell);
  }
  // cmd /c の中の start も同じ。
  assert.ok(commandViolation(`cmd /c start ${written}`, { shell: 'bash' }));
  assert.ok(commandViolation('cmd /c start databricks bundle deploy -t prod', { shell: 'bash' }));
  // hook（Claude Code の Bash）でも止まる。
  const root = await fixture(t, { hook: true });
  const bash = command => ({ tool_name: 'Bash', tool_input: { command } });
  assert.equal(hookDecision(root, 'claude', bash(`start ${written}`), `start ${written}`).denied, true);
  assert.equal(hookDecision(root, 'claude', bash('start databricks bundle deploy -t prod')).denied, true);
});

test('引用しない Start-Process の旗（-Wait・-NoNewWindow・-PassThru・-WorkingDirectory と省略形・別名）は旗として読み、普通の起動は止めない', () => {
  for (const text of ['Start-Process notepad -Wait', 'Start-Process code . -NoNewWindow', "Start-Process git -ArgumentList 'status' -Wait -NoNewWindow -PassThru -WorkingDirectory x"]) {
    assert.equal(commandViolation(text, { shell: 'powershell' }), null, `会話: ${text}`);
    assert.equal(commandViolation(text, { shell: 'powershell', unattendedDeny: UNATTENDED_DENY_DEFAULT }), null, `既定の deny: ${text}`);
    assert.equal(commandViolation(text, DRIVE_GIT_PUSH), null, `駆動役: ${text}`);
  }
  // 代表の読み方は今までどおり（旗は argv に入らない）。
  assert.deepEqual(launchOf('Start-Process notepad -Wait').argv, ['notepad']);
  assert.deepEqual(launchOf('Start-Process code . -NoNewWindow').argv, ['code', '.']);
  assert.deepEqual(launchOf("Start-Process git -ArgumentList 'status' -Wait -NoNewWindow -PassThru -WorkingDirectory x"), { argv: ['git', 'status'], workingDirectory: 'x', opaque: false });
  // switch を位置引数と読むと git branch x -Debug（-D の強制削除）になる。switch・その省略形・別名は旗として読むので止めない。
  assert.ok(commandViolation('git branch x -Debug', { shell: 'powershell' }), '対照: 直接書いた git branch x -Debug は止まる');
  for (const flag of ['-Debug', '-Debu', '-db', '-Confirm', '-PassThru', '-Pass', '-nnw', '-NoNew', '-Wait']) {
    const text = `Start-Process git -ArgumentList 'branch','x' ${flag}`;
    assert.equal(commandViolation(text, { shell: 'powershell' }), null, `会話: ${text}`);
  }
  // 表に無い語（-Dx）は位置引数として読む候補もあるので、git branch x -Dx として止まる。
  assert.match(commandViolation("Start-Process git -ArgumentList 'branch','x' -Dx", { shell: 'powershell' }) ?? '', /破壊的なGit操作/);
});
