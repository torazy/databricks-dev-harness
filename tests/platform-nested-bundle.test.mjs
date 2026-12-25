// 入れ子のアプリ専用 Bundle の配備を、その Bundle の確認と指紋で照合する。
// 実物の databricks は起こさず、偽の run を差し込む。
import './helpers/real-node-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../tools/lib/shared.mjs';
import { deploymentIntents } from '../tools/lib/command-policy.mjs';
import {
  loadPlatformRules, bundleFiles, bundleLocator, deploymentFingerprint, verifyCheckRecord, enforceDeployment, platformCheck, resolveBundleOption,
  PLATFORM_REASON, CHECK_DIRECTORY, DEPLOYMENT_RECORDS,
} from '../tools/lib/platform.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_HOST = 'https://dev.cloud.databricks.com', PROD_HOST = 'https://prod.cloud.databricks.com';
const ROOT_YML = 'bundle:\n  name: smoke\ninclude:\n  - resources/*.yml\ntargets:\n  dev:\n    mode: development\n  prod:\n    mode: production\n';
// 入れ子の Bundle の dev は本番のワークスペースを向く（根の確認だけでは見つからない危険）。
const NESTED_YML = `bundle:\n  name: app-x\ninclude:\n  - resources/*.yml\ntargets:\n  dev:\n    mode: development\n    workspace:\n      host: ${PROD_HOST}\n`;
const DEPLOY = 'databricks bundle deploy -t dev --profile DEV';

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

// 根の Bundle（resources/ を include）と、入れ子の apps/x の Bundle（apps/x/resources/ を include）。apps/y は databricks.yml の無いフォルダー。
// parent: 案件を一時フォルダーの中の project に作る（案件の親も一時フォルダーの中にして、親にファイルを置けるようにする）。
async function fixture(t, { hook = false, parent = false } = {}) {
  const base = await realpath(tmpdir());
  const top = await mkdtemp(join(base, 'harness-nested-bundle-'));
  t.after(async () => { assert.ok(top.startsWith(`${base}${sep}`)); await rm(top, { recursive: true, force: true }); });
  const root = parent ? join(top, 'project') : top;
  await mkdir(root, { recursive: true });
  await mkdir(join(root, 'harness'), { recursive: true });
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  if (hook) {
    await mkdir(join(root, 'tools'), { recursive: true });
    await cp(join(repository, 'tools/agent-hook.mjs'), join(root, 'tools/agent-hook.mjs'));
    await cp(join(repository, 'tools/lib'), join(root, 'tools/lib'), { recursive: true });
  }
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ schemaVersion: 1, name: 'smoke', displayName: 'smoke', initializedAt: '2026-01-01T00:00:00Z' }));
  await writeFile(join(root, 'platform.config.json'), JSON.stringify(rules()));
  await writeFile(join(root, 'databricks.yml'), ROOT_YML);
  await mkdir(join(root, 'resources'), { recursive: true });
  await writeFile(join(root, 'resources/job.yml'), 'resources:\n  jobs:\n    j:\n      name: j\n');
  await mkdir(join(root, 'apps/x/resources'), { recursive: true });
  await writeFile(join(root, 'apps/x/databricks.yml'), NESTED_YML);
  await writeFile(join(root, 'apps/x/resources/app.yml'), 'resources:\n  apps:\n    x:\n      name: x\n');
  await mkdir(join(root, 'apps/y/src'), { recursive: true });
  await writeFile(join(root, 'apps/y/src/main.py'), 'print(1)\n');
  return root;
}
// 合格の記録を直接置く（偽の databricks を通さない時）。bundle は根なら省く。
async function passRecord(root, { target = 'dev', profile = 'DEV', vars = [], bundle = null } = {}) {
  const fingerprint = await deploymentFingerprint(root, { target, profile, vars, bundle });
  const record = {
    schemaVersion: 1, fingerprint, target, profile, vars, ...(bundle ? { bundle } : {}), environmentId: 'dev', role: 'development',
    observed: { workspaceHost: DEV_HOST, workspaceId: '1234', rootPath: '/Workspace/Users/a@x/.bundle/smoke/dev', mode: 'development', catalogs: ['dev_sales'], runAs: { kind: 'user', name: 'a@x' }, userName: 'a@x' },
    checkedAt: new Date().toISOString(), executableOverride: false, result: 'pass',
  };
  await mkdir(join(root, CHECK_DIRECTORY), { recursive: true });
  await writeFile(join(root, CHECK_DIRECTORY, `${fingerprint}.json`), JSON.stringify(record));
  return { fingerprint, record };
}
async function quiet(action) {
  const original = console.log;
  console.log = () => {};
  try { return await action(); } finally { console.log = original; }
}
// 偽の databricks: 引数の先頭2語で応答を選ぶ。通信も認証もしない。
function fakeDatabricks() {
  const calls = [];
  const responses = {
    'bundle validate': { bundle: { name: 'app-x', mode: 'development' }, workspace: { host: DEV_HOST, root_path: '/Workspace/Users/a@x/.bundle/app-x/dev' }, resources: { apps: { x: { name: 'x' } } }, variables: { catalog: { value: 'dev_sales' } } },
    'auth profiles': { profiles: [{ name: 'DEV', host: DEV_HOST }, { name: 'PROD', host: PROD_HOST }] },
    'auth describe': { status: 'success', details: { host: DEV_HOST } },
    'current-user me': { userName: 'a@x' },
    'api get': { workspace_id: 1234 },
    'grants get-effective': { privilege_assignments: [{ principal: 'a@x', privileges: [{ privilege: 'USE_CATALOG' }] }] },
    'catalogs get': { name: 'prod_sales', owner: 'platform-admins' },
  };
  const run = (program, args, options) => {
    calls.push({ program, args, options });
    const response = responses[args.slice(0, 2).join(' ')];
    if (response === undefined) return { ok: false, status: 1, stdout: '', stderr: `unknown ${args.slice(0, 2).join(' ')}` };
    return { ok: true, status: 0, stdout: JSON.stringify(response), stderr: '' };
  };
  return { run, calls };
}
function readers() {
  const isDirectory = (path) => { try { return statSync(String(path)).isDirectory(); } catch { return false; } };
  return { isDirectory, readScripts: () => ({ status: 'absent' }) };
}
// hook と同じ渡し方で、直接の配備の照合の入力を作る。
function intents(root, command, { shell = 'bash', cwd = root } = {}) {
  return deploymentIntents(command, { shell, cwd, ...readers(), bundleOf: bundleLocator(root) });
}
async function enforce(root, command, options = {}) {
  const platform = await loadPlatformRules(root);
  const { direct, wrapped } = intents(root, command, options);
  return enforceDeployment(root, { platform, contexts: direct, wrapped, text: command });
}

// ---- hook を通す（tests/hooks.test.mjs の起こし方に合わせる）----
function invoke(root, provider, payload, env = {}) {
  const result = spawnSync(process.execPath, [join(root, 'tools/agent-hook.mjs'), 'policy', '--provider', provider], {
    cwd: root, encoding: 'utf8', shell: false, timeout: 10_000, input: JSON.stringify(payload),
    env: { ...process.env, HARNESS_LOOP_ID: '', HARNESS_SESSION_ID: '', HARNESS_DRIVE_ID: '', HARNESS_DRIVE_TASK: '', DATABRICKS_CONFIG_PROFILE: '', DATABRICKS_HOST: '', ...env },
  });
  const text = result.stdout.trim();
  return { ...result, output: text ? JSON.parse(text) : {} };
}
const payloadOf = (tool, command, cwd) => (tool === 'Bash' ? { tool_name: 'Bash', tool_input: { command } } : { toolName: tool, toolArgs: { command } });
const reasonOf = (result) => result.output.permissionDecisionReason ?? result.output.hookSpecificOutput?.permissionDecisionReason ?? '';
function hookDecision(root, tool, command, cwd) {
  const provider = tool === 'Bash' ? 'claude' : 'copilot';
  const result = invoke(root, provider, { ...payloadOf(tool, command), ...(cwd ? { cwd } : {}) });
  assert.equal(result.status, 0, result.stderr);
  const denied = (result.output.permissionDecision ?? result.output.hookSpecificOutput?.permissionDecision) === 'deny';
  if (!denied) assert.deepEqual(result.output, {}, `${tool}: ${command}`);
  return { denied, reason: reasonOf(result) };
}

const NESTED_FORMS = [
  ['bash', 'cd apps/x && databricks bundle deploy -t dev --profile DEV'],
  ['bash', 'cd apps/x; databricks bundle deploy -t dev --profile DEV'],
  ['powershell', 'cd apps\\x; databricks bundle deploy -t dev --profile DEV'],
  ['powershell', 'Set-Location apps/x; databricks bundle deploy -t dev --profile DEV'],
  ['cmd', 'cd apps\\x && databricks bundle deploy -t dev --profile DEV'],
  ['cmd', 'cd /d apps\\x && databricks bundle deploy -t dev --profile DEV'],
];

test('根の確認だけの時、cd apps/x の後の配備（bash・PowerShell・cmd）と cwd が apps/x の素の配備は止まり、理由に --bundle apps/x が出る', async (t) => {
  const root = await fixture(t);
  await passRecord(root);
  for (const [shell, command] of NESTED_FORMS) {
    const { direct, wrapped } = intents(root, command, { shell });
    assert.equal(wrapped, false, `${shell}: ${command}`);
    assert.deepEqual(direct, [{ action: 'deploy', target: 'dev', profile: 'DEV', vars: [], bundle: 'apps/x' }], `${shell}: ${command}`);
    const result = await enforce(root, command, { shell });
    assert.match(result.deny ?? '', /platform check --target dev --profile DEV --bundle apps\/x/, `${shell}: ${command}`);
    assert.deepEqual(result.records, []);
  }
  // 作業フォルダー（hook の cwd）が apps/x、または apps/x の下のフォルダーなら、素の配備も apps/x の Bundle。
  for (const cwd of [join(root, 'apps/x'), join(root, 'apps/x/resources')]) {
    assert.deepEqual(intents(root, DEPLOY, { cwd }).direct[0].bundle, 'apps/x', cwd);
    assert.match((await enforce(root, DEPLOY, { cwd })).deny ?? '', /--bundle apps\/x/, cwd);
  }
  // 実行（bundle run）と apps deploy も同じ。
  for (const command of ['cd apps/x && databricks bundle run x -t dev --profile DEV', 'cd apps/x && databricks apps deploy -t dev --profile DEV']) {
    assert.match((await enforce(root, command)).deny ?? '', /--bundle apps\/x/, command);
  }
});

test('hook を通しても、根の確認だけでは cd apps/x の後の配備と cwd が apps/x の素の配備を deny にし、理由に --bundle apps/x を出す', async (t) => {
  const root = await fixture(t, { hook: true });
  await passRecord(root);
  for (const [tool, command, cwd] of [
    ['Bash', 'cd apps/x && databricks bundle deploy -t dev --profile DEV'],
    ['powershell', 'cd apps\\x; databricks bundle deploy -t dev --profile DEV'],
    ['cmd', 'cd apps\\x && databricks bundle deploy -t dev --profile DEV'],
    ['Bash', DEPLOY, join(root, 'apps/x')],
    ['powershell', DEPLOY, join(root, 'apps/x')],
  ]) {
    const decision = hookDecision(root, tool, command, cwd);
    assert.equal(decision.denied, true, `${tool}: ${command} (${cwd ?? 'root'})`);
    assert.match(decision.reason, /platform check --target dev --profile DEV --bundle apps\/x/, `${tool}: ${command}`);
  }
  // 止めすぎない: 根の配備は根の確認で通る。
  assert.equal(hookDecision(root, 'Bash', DEPLOY).denied, false);
  assert.equal(hookDecision(root, 'Bash', DEPLOY, root).denied, false);
});

test('platform check --bundle apps/x は databricks を apps/x で呼び、記録に bundle が入り、その後の配備が通る。apps/x の設定を変えると止まる', async (t) => {
  const root = await fixture(t);
  t.after(() => { process.exitCode = 0; });
  const fake = fakeDatabricks();
  const passed = await quiet(() => platformCheck(root, { target: 'dev', profile: 'DEV', bundle: 'apps/x' }, { run: fake.run }));
  assert.equal(passed.result, 'pass', passed.failures?.join('; '));
  assert.equal(passed.bundle, 'apps/x');
  assert.ok(fake.calls.length > 0);
  assert.ok(fake.calls.some((call) => call.args[0] === 'bundle' && call.args[1] === 'validate'));
  assert.ok(fake.calls.every((call) => call.program === 'databricks' && call.options.cwd === join(root, 'apps/x')), 'validate を含むすべての呼び出しを apps/x で行う');
  assert.equal(passed.fingerprint, await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars: [], bundle: 'apps/x' }));
  assert.notEqual(passed.fingerprint, await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars: [] }), '根の指紋とは別');
  const stored = JSON.parse(await readFile(join(root, CHECK_DIRECTORY, `${passed.fingerprint}.json`), 'utf8'));
  assert.equal(stored.bundle, 'apps/x');
  assert.equal((await verifyCheckRecord(root, passed.fingerprint)).ok, true, '記録が schema に合う');
  const evidence = (await readdir(join(root, DEPLOYMENT_RECORDS))).filter((name) => name.endsWith('-dev-check.json'));
  assert.equal(evidence.length, 1);
  assert.equal(JSON.parse(await readFile(join(root, DEPLOYMENT_RECORDS, evidence[0]), 'utf8')).bundle, 'apps/x');
  // 指紋は入れ子の Bundle の databricks.yml と include のファイル。
  assert.deepEqual(await bundleFiles(root, 'apps/x'), ['apps/x/databricks.yml', 'apps/x/resources/app.yml']);
  // 入れ子の Bundle の配備が通り、許可の記録に bundle が残る。
  for (const [shell, command] of NESTED_FORMS) {
    const allowed = await enforce(root, command, { shell });
    assert.equal(allowed.deny, null, `${shell}: ${command}`);
    assert.equal(allowed.records[0].record.bundle, 'apps/x');
    assert.equal(allowed.records[0].record.fingerprint, passed.fingerprint);
  }
  assert.equal((await enforce(root, DEPLOY, { cwd: join(root, 'apps/x') })).deny, null);
  // 入れ子の確認では根の配備は通らない（根の確認が要る）。
  assert.match((await enforce(root, DEPLOY)).deny ?? '', /platform check --target dev --profile DEV を実行/);
  // 入れ子の include のファイルや databricks.yml を変えると止まる（確認のやり直しを求める）。
  await writeFile(join(root, 'apps/x/resources/app.yml'), 'resources:\n  apps:\n    x:\n      name: x2\n');
  assert.match((await enforce(root, NESTED_FORMS[0][1])).deny ?? '', /--bundle apps\/x/);
  await writeFile(join(root, 'apps/x/resources/app.yml'), 'resources:\n  apps:\n    x:\n      name: x\n');
  assert.equal((await enforce(root, NESTED_FORMS[0][1])).deny, null, '元に戻せば同じ指紋');
  await writeFile(join(root, 'apps/x/databricks.yml'), NESTED_YML.replace('mode: development', 'mode: development\n    run_as:\n      user_name: b@x'));
  assert.match((await enforce(root, NESTED_FORMS[0][1])).deny ?? '', /platform check --target dev --profile DEV --bundle apps\/x/);
  // 記録の中身の bundle が今の配備と合わなければ無効（指紋が合っていても）。
  await writeFile(join(root, 'apps/x/databricks.yml'), NESTED_YML);
  const { fingerprint, record } = await passRecord(root, { bundle: 'apps/x' });
  await writeFile(join(root, CHECK_DIRECTORY, `${fingerprint}.json`), JSON.stringify({ ...record, bundle: 'apps/z' }));
  assert.equal((await enforce(root, NESTED_FORMS[0][1])).deny, PLATFORM_REASON.staleBundle('dev', 'DEV', 'apps/x'));
});

test('hook を通しても、platform check --bundle apps/x の後は cd apps/x の後の配備を通し、apps/x/databricks.yml を変えると deny にする', async (t) => {
  const root = await fixture(t, { hook: true });
  t.after(() => { process.exitCode = 0; });
  const passed = await quiet(() => platformCheck(root, { target: 'dev', profile: 'DEV', bundle: 'apps/x' }, { run: fakeDatabricks().run }));
  assert.equal(passed.result, 'pass');
  for (const [tool, command, cwd] of [['Bash', NESTED_FORMS[0][1]], ['powershell', NESTED_FORMS[2][1]], ['cmd', NESTED_FORMS[4][1]], ['Bash', DEPLOY, join(root, 'apps/x')]]) {
    assert.equal(hookDecision(root, tool, command, cwd).denied, false, `${tool}: ${command}`);
  }
  const allowances = (await readdir(join(root, DEPLOYMENT_RECORDS))).filter((name) => /-dev\.json$/.test(name));
  assert.ok(allowances.length >= 1);
  for (const name of allowances) assert.equal(JSON.parse(await readFile(join(root, DEPLOYMENT_RECORDS, name), 'utf8')).bundle, 'apps/x');
  await writeFile(join(root, 'apps/x/databricks.yml'), NESTED_YML + '# 変更\n');
  const after = hookDecision(root, 'Bash', NESTED_FORMS[0][1]);
  assert.equal(after.denied, true);
  assert.match(after.reason, /--bundle apps\/x/);
});

test('根の配備（cd 無し・cd .・根の cwd）は bundle を付けず、指紋・記録は今と同じで、--bundle の無い既存の記録で通る', async (t) => {
  const root = await fixture(t);
  t.after(() => { process.exitCode = 0; });
  // 今と同じ指紋の形（入れ子の Bundle を扱う前の deploymentFingerprint と同じ材料・順序）を独立に計算して比べる。
  const files = {};
  for (const path of ['databricks.yml', 'resources/job.yml']) files[path] = sha256(await readFile(join(root, path)));
  const legacy = sha256(JSON.stringify({ schemaVersion: 1, target: 'dev', profile: 'DEV', vars: [], files, rules: sha256(await readFile(join(root, 'platform.config.json'))) }));
  assert.equal(await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars: [] }), legacy);
  assert.equal(await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars: [], bundle: null }), legacy);
  assert.deepEqual(await bundleFiles(root), ['databricks.yml', 'resources/job.yml']);
  // 入れ子の Bundle の設定が変わっても、根の指紋は変わらない。
  await writeFile(join(root, 'apps/x/databricks.yml'), NESTED_YML + '# 変更\n');
  assert.equal(await deploymentFingerprint(root, { target: 'dev', profile: 'DEV', vars: [] }), legacy);
  // 根の配備の形は bundle を付けない（今の direct と同じ形）。
  const expected = [{ action: 'deploy', target: 'dev', profile: 'DEV', vars: [] }];
  for (const [shell, command, cwd] of [['bash', DEPLOY], ['bash', `cd . && ${DEPLOY}`], ['powershell', `cd .; ${DEPLOY}`], ['cmd', `cd . && ${DEPLOY}`], ['bash', DEPLOY, root],
    // databricks.yml の無いフォルダーは、上へたどって根の Bundle。
    ['bash', `cd apps/y && ${DEPLOY}`], ['bash', DEPLOY, join(root, 'apps/y/src')], ['bash', `cd apps/x && cd ../.. && ${DEPLOY}`]]) {
    assert.deepEqual(intents(root, command, { shell, cwd: cwd ?? root }).direct, expected, `${shell}: ${command} (${cwd ?? 'root'})`);
  }
  // 決め事のある案件で根の確認が無ければ、今と同じ理由（--bundle を含まない）で止まる。
  assert.equal((await enforce(root, DEPLOY)).deny, PLATFORM_REASON.check('dev', 'DEV'));
  assert.doesNotMatch(PLATFORM_REASON.check('dev', 'DEV'), /--bundle/);
  // --bundle を付けない既存の記録（bundle の鍵が無い）で通り、許可の記録にも bundle を入れない。
  const { fingerprint } = await passRecord(root);
  for (const command of [DEPLOY, `cd . && ${DEPLOY}`, `cd apps/y && ${DEPLOY}`]) {
    const allowed = await enforce(root, command);
    assert.equal(allowed.deny, null, command);
    assert.equal(allowed.records[0].record.fingerprint, fingerprint);
    assert.equal('bundle' in allowed.records[0].record, false);
  }
  // platform check の --bundle 省略・. は根で呼び、記録に bundle を入れない。
  for (const bundle of [undefined, '.']) {
    const fake = fakeDatabricks();
    const passed = await quiet(() => platformCheck(root, { target: 'dev', profile: 'DEV', ...(bundle ? { bundle } : {}) }, { run: fake.run }));
    assert.equal(passed.result, 'pass');
    assert.ok(fake.calls.every((call) => call.options.cwd === root), String(bundle));
    assert.equal('bundle' in passed, false);
    assert.equal(passed.fingerprint, legacy);
    assert.equal('bundle' in JSON.parse(await readFile(join(root, CHECK_DIRECTORY, `${legacy}.json`), 'utf8')), false);
  }
});

test('行き先の分からない cd（変数・候補が複数）の後の配備は、決め事のある案件では止まる', async (t) => {
  const root = await fixture(t);
  await passRecord(root);
  await passRecord(root, { bundle: 'apps/x' });
  for (const [shell, command] of [
    ['bash', `cd $X && ${DEPLOY}`],
    ['bash', `cd "$APP_DIR"; ${DEPLOY}`],
    ['bash', `cd && ${DEPLOY}`],
    ['bash', `cd ~/apps/x && ${DEPLOY}`],
    ['bash', `cd - && ${DEPLOY}`],
    ['bash', `cd $X && cd apps/x && ${DEPLOY}`],
    ['bash', `pushd apps/x && popd && ${DEPLOY}`],
    // 候補が複数: バックグラウンドの段の中の cd（元の場所と行き先の両方が候補）、存在を確かめられない行き先（cd が失敗すれば元の場所）。
    ['bash', `cd apps/x & ${DEPLOY}`],
    ['bash', `cd apps/new && ${DEPLOY}`],
    ['powershell', `Set-Location $env:APP_DIR; ${DEPLOY}`],
    ['powershell', `cd $dir; ${DEPLOY}`],
    ['cmd', `cd %APP_DIR% && ${DEPLOY}`],
  ]) {
    const { direct } = intents(root, command, { shell });
    assert.equal(direct.length, 1, `${shell}: ${command}`);
    assert.equal(direct[0].unresolvedBundle, true, `${shell}: ${command}`);
    assert.equal((await enforce(root, command, { shell })).deny, PLATFORM_REASON.bundleUnknown, `${shell}: ${command}`);
  }
  assert.match(PLATFORM_REASON.bundleUnknown, /platform check --target 配備先 --profile プロファイル --bundle 場所/);
  // 案件の外での配備（作業フォルダーが案件の外）も決められない。
  assert.deepEqual(bundleLocator(root)([dirname(root)]), { unresolvedBundle: true });
  assert.equal((await enforce(root, DEPLOY, { cwd: dirname(root) })).deny, PLATFORM_REASON.bundleUnknown);
  assert.equal((await enforce(root, `cd .. && ${DEPLOY}`)).deny, PLATFORM_REASON.bundleUnknown);
  // 行き先が文字どおり1つに決まる cd なら通る。
  assert.equal((await enforce(root, `cd apps/x && ${DEPLOY}`)).deny, null);
  // 絶対パスの行き先（bash では \ を区切りに使わないので / で書く）。
  assert.equal((await enforce(root, `cd '${join(root, 'apps', 'x').replaceAll('\\', '/')}' && ${DEPLOY}`)).deny, null);
});

test('hook を通しても、cd $X の後の配備を deny にする', async (t) => {
  const root = await fixture(t, { hook: true });
  await passRecord(root);
  for (const [tool, command] of [['Bash', `cd $X && ${DEPLOY}`], ['powershell', `Set-Location $env:APP_DIR; ${DEPLOY}`]]) {
    const decision = hookDecision(root, tool, command);
    assert.equal(decision.denied, true, `${tool}: ${command}`);
    assert.equal(decision.reason, PLATFORM_REASON.bundleUnknown, `${tool}: ${command}`);
  }
});

const CHDIR_FORMS = [
  `env -C apps/x ${DEPLOY}`, `env --chdir=apps/x ${DEPLOY}`, `env --chdir apps/x ${DEPLOY}`, `env -Capps/x ${DEPLOY}`, `env -i -C apps/x ${DEPLOY}`,
  `sudo -D apps/x ${DEPLOY}`, `sudo --chdir=apps/x ${DEPLOY}`, `sudo -u me -D apps/x ${DEPLOY}`, `FOO=1 env -C apps/x ${DEPLOY}`, `e\\nv -C apps/x ${DEPLOY}`,
  `nsenter --wd=apps/x ${DEPLOY}`, `unshare -w apps/x ${DEPLOY}`, `chroot /srv/app ${DEPLOY}`,
  // 旗の値が databricks の語（前置きの終わりを最初の databricks で切らない）。
  `sudo -u databricks -D apps/x ${DEPLOY}`, `env -u databricks -C apps/x ${DEPLOY}`, `wsl -d databricks --cd apps/x ${DEPLOY}`,
  // 長い旗の省略、sudo の根の差し替え、systemd-run の WorkingDirectory。
  `env --chd=apps/x ${DEPLOY}`, `env --c=apps/x ${DEPLOY}`, `sudo --chd=apps/x ${DEPLOY}`, `sudo --chroot=/ ${DEPLOY}`, `sudo -R/ ${DEPLOY}`,
  `systemd-run -p WorkingDirectory=apps/x ${DEPLOY}`, `systemd-run --property=WorkingDirectory=apps/x ${DEPLOY}`, `systemd-run --prop WorkingDirectory=apps/x ${DEPLOY}`,
  `systemd-run -pWorkingDirectory=apps/x ${DEPLOY}`, `env -u sudo -C apps/x ${DEPLOY}`,
];

test('作業フォルダーを変える前置きの旗（env -C・env --chdir・sudo -D・sudo --chdir など）の配備は、根の確認があっても止まり、許可の記録を書かない', async (t) => {
  const root = await fixture(t);
  await passRecord(root);
  await passRecord(root, { bundle: 'apps/x' });
  for (const command of CHDIR_FORMS) {
    const { direct } = intents(root, command);
    assert.equal(direct.length, 1, command);
    assert.equal(direct[0].unresolvedBundle, true, command);
    const result = await enforce(root, command);
    assert.equal(result.deny, PLATFORM_REASON.bundleUnknown, command);
    assert.deepEqual(result.records, [], command);
  }
  // 要件の 4 形は、どれも直接の配備として読まれ、場所が決まらないものになる。
  for (const command of CHDIR_FORMS.slice(0, 2).concat(CHDIR_FORMS.slice(5, 7))) assert.equal(intents(root, command).direct[0]?.unresolvedBundle, true, command);
  assert.equal(existsSync(join(root, DEPLOYMENT_RECORDS)), false, '許可の記録を書かない');
  // 止めすぎない: 作業フォルダーを変えない前置きと、配備の後ろの引数の -C などは今までどおり。
  for (const command of [`timeout 600 ${DEPLOY}`, `nice -n 5 ${DEPLOY}`, `env FOO=1 ${DEPLOY}`, `sudo -u me ${DEPLOY}`, `systemd-run -p MemoryMax=1G ${DEPLOY}`,
    `git -C apps/x status && ${DEPLOY}`, `echo env -C apps/x; ${DEPLOY}`, `databricks bundle run databricks -t dev --profile DEV`]) {
    const { direct } = intents(root, command);
    assert.equal(direct.length, 1, command);
    assert.equal(direct[0].unresolvedBundle, undefined, command);
    assert.equal((await enforce(root, command)).deny, null, command);
  }
});

test('hook を通しても、env -C・env --chdir=・sudo -D・sudo --chdir= の配備を deny にする', async (t) => {
  const root = await fixture(t, { hook: true });
  await passRecord(root);
  for (const command of [`env -C apps/x ${DEPLOY}`, `env --chdir=apps/x ${DEPLOY}`, `sudo -D apps/x ${DEPLOY}`, `sudo --chdir=apps/x ${DEPLOY}`,
    `sudo -u databricks -D apps/x ${DEPLOY}`, `env --chd=apps/x ${DEPLOY}`, `sudo --chroot=/ ${DEPLOY}`, `systemd-run -p WorkingDirectory=apps/x ${DEPLOY}`]) {
    const decision = hookDecision(root, 'Bash', command);
    assert.equal(decision.denied, true, command);
    assert.equal(decision.reason, PLATFORM_REASON.bundleUnknown, command);
  }
  assert.equal(existsSync(join(root, DEPLOYMENT_RECORDS)), false, '許可の記録を書かない');
});

const BUNDLE_ROOT_FORMS = [
  ['bash', `DATABRICKS_BUNDLE_ROOT=apps/x ${DEPLOY}`],
  ['bash', `BUNDLE_ROOT=apps/x ${DEPLOY}`],
  ['bash', `env DATABRICKS_BUNDLE_ROOT=apps/x ${DEPLOY}`],
  ['bash', `export DATABRICKS_BUNDLE_ROOT=apps/x; ${DEPLOY}`],
  ['bash', `export DATABRICKS_BUNDLE_ROOT=apps/x && cd . && ${DEPLOY}`],
  ['powershell', `$env:DATABRICKS_BUNDLE_ROOT='apps/x'; ${DEPLOY}`],
  ['powershell', `$env:BUNDLE_ROOT = "apps/x"; ${DEPLOY}`],
  ['cmd', `set DATABRICKS_BUNDLE_ROOT=apps\\x&& ${DEPLOY}`],
  ['cmd', `set "DATABRICKS_BUNDLE_ROOT=apps\\x" && ${DEPLOY}`],
  // 代入と export を分けた形・set -a・PowerShell の別の書き方。
  ['bash', `DATABRICKS_BUNDLE_ROOT=apps/x; export DATABRICKS_BUNDLE_ROOT; ${DEPLOY}`],
  ['bash', `set -a; DATABRICKS_BUNDLE_ROOT=apps/x; ${DEPLOY}`],
  ['powershell', `[Environment]::SetEnvironmentVariable('DATABRICKS_BUNDLE_ROOT','apps/x'); ${DEPLOY}`],
  ['powershell', `\${env:DATABRICKS_BUNDLE_ROOT}='apps/x'; ${DEPLOY}`],
  ['powershell', `New-Item -Path Env:DATABRICKS_BUNDLE_ROOT -Value apps/x; ${DEPLOY}`],
];

test('同じコマンドの中で DATABRICKS_BUNDLE_ROOT・BUNDLE_ROOT を設定した後の配備は止まり、限界が手引きにある', async (t) => {
  const root = await fixture(t);
  await passRecord(root);
  await passRecord(root, { bundle: 'apps/x' });
  for (const [shell, command] of BUNDLE_ROOT_FORMS) {
    const { direct } = intents(root, command, { shell });
    assert.equal(direct.length, 1, `${shell}: ${command}`);
    assert.equal(direct[0].unresolvedBundle, true, `${shell}: ${command}`);
    assert.equal((await enforce(root, command, { shell })).deny, PLATFORM_REASON.bundleUnknown, `${shell}: ${command}`);
  }
  // 止めすぎない: 別の名前の変数は今までどおり。
  assert.equal((await enforce(root, `MY_BUNDLE_ROOT_NOTE=1 ${DEPLOY}`)).deny, null);
  const platformRules = await readFile(join(repository, 'docs/harness/operations/PLATFORM_RULES.md'), 'utf8');
  assert.match(platformRules, /会話の外で設定済みの環境変数[^\n]*DATABRICKS_BUNDLE_ROOT[^\n]*判定しません/);
});

test('hook を通しても、DATABRICKS_BUNDLE_ROOT の差し替えの後の配備を deny にする', async (t) => {
  const root = await fixture(t, { hook: true });
  await passRecord(root);
  const toolOf = { bash: 'Bash', powershell: 'powershell', cmd: 'cmd' };
  for (const [shell, command] of [0, 2, 3, 5, 7, 9, 10, 11, 12, 13].map(index => BUNDLE_ROOT_FORMS[index])) {
    const decision = hookDecision(root, toolOf[shell], command);
    assert.equal(decision.denied, true, `${shell}: ${command}`);
    assert.equal(decision.reason, PLATFORM_REASON.bundleUnknown, `${shell}: ${command}`);
  }
  assert.equal(existsSync(join(root, DEPLOYMENT_RECORDS)), false, '許可の記録を書かない');
});

test('たどる途中のフォルダーに別名の Bundle のファイル（databricks.yaml・bundle.yml・bundle.yaml）があれば、databricks.yml と同じフォルダーでも止まる', async (t) => {
  const root = await fixture(t);
  await passRecord(root);
  await passRecord(root, { bundle: 'apps/x' });
  const nested = `cd apps/x && ${DEPLOY}`;
  for (const alias of ['databricks.yaml', 'bundle.yml', 'bundle.yaml']) {
    for (const [label, command, cwd, path] of [
      ['入れ子の Bundle と同じフォルダー', nested, root, join(root, 'apps/x', alias)],
      ['根の Bundle と同じフォルダー', DEPLOY, root, join(root, alias)],
      ['たどる途中のフォルダー（apps/y）', DEPLOY, join(root, 'apps/y/src'), join(root, 'apps/y', alias)],
    ]) {
      await writeFile(path, 'bundle:\n  name: alias\n');
      assert.equal(intents(root, command, { cwd }).direct[0].unresolvedBundle, true, `${alias}: ${label}`);
      assert.equal((await enforce(root, command, { cwd })).deny, PLATFORM_REASON.bundleUnknown, `${alias}: ${label}`);
      await rm(path);
    }
  }
  // 別名が無くなれば今までどおり。
  assert.equal((await enforce(root, nested)).deny, null);
  assert.equal((await enforce(root, DEPLOY)).deny, null);
});

test('根の上（案件の外の親）にある別名の Bundle のファイルは見ない（たどるのは根まで）', async (t) => {
  const root = await fixture(t, { parent: true });
  await passRecord(root);
  await passRecord(root, { bundle: 'apps/x' });
  const outside = dirname(root);
  for (const alias of ['databricks.yaml', 'bundle.yml', 'bundle.yaml']) await writeFile(join(outside, alias), 'bundle:\n  name: outside\n');
  assert.ok(existsSync(join(outside, 'bundle.yml')));
  assert.deepEqual(bundleLocator(root)([root]), {});
  assert.deepEqual(bundleLocator(root)([join(root, 'apps/x')]), { bundle: 'apps/x' });
  assert.equal((await enforce(root, DEPLOY)).deny, null);
  assert.equal((await enforce(root, `cd apps/x && ${DEPLOY}`)).deny, null);
});

test('--bundle は案件の外・絶対パス・存在しない場所・ファイル・databricks.yml の無い場所を拒み、記録を書かない', async (t) => {
  const root = await fixture(t);
  await mkdir(join(dirname(root), `${root.split(sep).pop()}-outside`), { recursive: true });
  t.after(async () => { await rm(join(dirname(root), `${root.split(sep).pop()}-outside`), { recursive: true, force: true }); });
  await writeFile(join(dirname(root), `${root.split(sep).pop()}-outside`, 'databricks.yml'), NESTED_YML);
  const cases = [
    ['案件の外（..）', '../x', /案件の外/],
    ['案件の外（兄弟のフォルダー）', `../${root.split(sep).pop()}-outside`, /案件の外/],
    ['案件の外（中から出る）', 'apps/x/../../..', /案件の外/],
    ['絶対パス', join(root, 'apps', 'x'), /絶対パス/],
    ['絶対パス（/）', '/apps/x', /絶対パス/],
    ['絶対パス（ドライブ）', 'C:/apps/x', /絶対パス/],
    ['存在しない場所', 'apps/nope', /ありません/],
    ['ファイル', 'apps/x/databricks.yml', /フォルダーを指定/],
    ['databricks.yml の無い場所', 'apps/y', /databricks\.yml がありません/],
    ['値が無い', true, /--bundle には/],
    ['2回指定', ['apps/x', 'apps/y'], /--bundle には/],
  ];
  for (const [label, bundle, pattern] of cases) {
    assert.throws(() => resolveBundleOption(root, bundle), pattern, label);
    const fake = fakeDatabricks();
    await assert.rejects(platformCheck(root, { target: 'dev', profile: 'DEV', bundle }, { run: fake.run }), pattern, label);
    assert.equal(fake.calls.length, 0, `${label}: databricks を呼ばない`);
    assert.equal(existsSync(join(root, CHECK_DIRECTORY)), false, `${label}: 判定用の記録を書かない`);
    assert.equal(existsSync(join(root, DEPLOYMENT_RECORDS)), false, `${label}: 証拠を書かない`);
  }
  // 受け付ける形: 案件の中の databricks.yml のあるフォルダー（区切りの違い・末尾の / も同じ場所）。根は null。
  assert.equal(resolveBundleOption(root, 'apps/x'), 'apps/x');
  assert.equal(resolveBundleOption(root, 'apps\\x'.replaceAll('\\', sep)), 'apps/x');
  assert.equal(resolveBundleOption(root, './apps/x/'), 'apps/x');
  assert.equal(resolveBundleOption(root, '.'), null);
  assert.equal(resolveBundleOption(root, undefined), null);
});

test('手引き（PLATFORM_RULES・CLI_REFERENCE・release-work）に --bundle の使い方があり、1 案件 1 Bundle が前提の限界の記述が無い', async () => {
  const read = (path) => readFile(join(repository, path), 'utf8');
  const platformRules = await read('docs/harness/operations/PLATFORM_RULES.md');
  const cli = await read('docs/harness/operations/CLI_REFERENCE.md');
  const skill = await read('harness/skills/release-work/SKILL.md');
  for (const [name, text] of [['PLATFORM_RULES', platformRules], ['CLI_REFERENCE', cli], ['release-work', skill]]) {
    assert.match(text, /platform check[^\n]*--bundle/, name);
    assert.doesNotMatch(text, /1\s*案件\s*1\s*Bundle\s*が前提/, name);
  }
  assert.match(platformRules, /入れ子の Bundle/);
  assert.match(platformRules, /Bundle を決められないので止めます[^\n]*行き先の分からない `cd`[^\n]*env -C[^\n]*DATABRICKS_BUNDLE_ROOT[^\n]*databricks\.yaml/);
  // 生成物（.claude/skills・.github/skills）も正本と同じ。
  for (const copy of ['.claude/skills/release-work/SKILL.md', '.github/skills/release-work/SKILL.md']) {
    if (existsSync(join(repository, copy))) assert.match(await read(copy), /--bundle apps\/x/, copy);
  }
  // CLI の使い方の行。
  assert.match(await read('tools/harness.mjs'), /platform check --target NAME --profile NAME[^\n]*\[--bundle PATH\]/);
});

// sudo -R / の / をプログラムと読むと配備が消え、Bundle の場所を決められないものとして止める道も抜けていた。
test('sudo -R・--chroot の後ろの配備は直接の 1 件として読み、Bundle の場所を決められないものとして止める（bash・PowerShell・cmd）', async (t) => {
  const root = await fixture(t);
  await passRecord(root);
  const prod = 'databricks bundle deploy -t prod --profile PROD';
  const forms = [`sudo -R / ${prod}`, `sudo --chroot / ${prod}`, `sudo -nR / ${prod}`, `sudo -R / -- ${prod}`, `sudo -R /mnt/ ${prod}`];
  for (const shell of ['bash', 'powershell', 'cmd']) {
    for (const command of [...forms, ...forms.map(form => form.replace(prod, DEPLOY))]) {
      const { direct } = intents(root, command, { shell });
      assert.equal(direct.length, 1, `${shell}: ${command}`);
      assert.equal(direct[0].unresolvedBundle, true, `${shell}: ${command}`);
      assert.notEqual((await enforce(root, command, { shell })).deny, null, `${shell}: ${command}`);
    }
  }
  // nsenter の値が任意の旗（単独の -w・-r）も、場所を変える旗として止める。付け書き（--wd=apps/x）は CHDIR_FORMS のとおり。
  for (const command of [`nsenter -t 1 -w ${DEPLOY}`, `nsenter -t 1 -r ${DEPLOY}`]) {
    const { direct } = intents(root, command);
    assert.equal(direct.length, 1, command);
    assert.equal(direct[0].unresolvedBundle, true, command);
    assert.equal((await enforce(root, command)).deny, PLATFORM_REASON.bundleUnknown, command);
  }
});
