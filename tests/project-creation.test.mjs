import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, link, symlink, mkdir, mkdtemp, readdir, readFile, realpath, writeFile, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { freshTemplateFixture } from './helpers/initialization.mjs';
import { createRelease, registerBaseline, planUpdate, applyUpdate } from '../tools/lib/distribution.mjs';
import { assertSetupEntry, buildProjectBootstrap, createProject, validateProjectBootstrap, BOOTSTRAP_PATH, GENERATION_MARKER } from '../tools/lib/project-creation.mjs';
import { isHarnessSource, PROJECT_MARKERS } from '../tools/lib/project-presence.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
async function fixture(t) {
  const base = await realpath(tmpdir()), parent = await mkdtemp(join(base, 'harness-create-project-'));
  t.after(async () => {
    const absolute = resolve(parent);
    assert.ok(absolute.startsWith(base + sep) && absolute.includes('harness-create-project-'));
    await rm(absolute, { recursive: true, force: true });
  });
  return parent;
}
// 全回帰と並行の負荷では setup 1 回が 60 秒を超えうる（truth-asset-boundaries で切れた実例がある）。同じ危険があるので truth-assetsと同じ 300 秒にする。
const CLI_TIMEOUT_MS = 300_000;
// create-project の CLI は引数を読んで拒むだけで書かないので、負荷の下でも余裕のある 60 秒にとどめる。
const ARGUMENT_CHECK_TIMEOUT_MS = 60_000;
function runNode(args, options, timeout) {
  const started = Date.now(), r = spawnSync(process.execPath, args, { ...options, encoding:'utf8', timeout });
  r.elapsedMs = Date.now() - started; r.timeoutMs = timeout;
  return r;
}
const run = (root, args) => runNode([join(root,'tools/harness.mjs'), ...args], { cwd: root }, CLI_TIMEOUT_MS);
function describeRun(r) {
  const timedOut = r.error?.code === 'ETIMEDOUT';
  return [
    timedOut ? `時間切れ: 子プロセスが上限 ${r.timeoutMs}ms の内に終わらず止められた` : '',
    `status=${r.status} signal=${r.signal} error=${r.error?.code ?? 'none'} 経過=${r.elapsedMs}ms`,
    `${r.stderr ?? ''}${r.stdout ?? ''}`,
  ].filter(Boolean).join('\n');
}

async function sourceFixture(t, full=false, bootstrap=true) {
  const parent=await fixture(t), source=join(parent,'source');
  // Unit fixture, deliberately includes old work. Real ZIP entry is a separate forward probe.
  if(full) {
    await freshTemplateFixture(repo,source);
    await cp(join(repo,'scripts'),join(source,'scripts'),{recursive:true});
    await cp(join(repo,'docs/site'),join(source,'docs/site'),{recursive:true});
  } else {
    await mkdir(join(source,'harness'),{recursive:true});
    for(const path of ['AGENTS.md','harness.config.json',...(bootstrap?[BOOTSTRAP_PATH]:[])]) await writeFile(join(source,path),await readFile(join(repo,path)));
  }
  await mkdir(join(source,'work/sessions'),{recursive:true});
  await writeFile(join(source,'work/sessions/source-history.md'),'retained source history\n');
  t.mock.method(console,'log',()=>{});
  const release=await createRelease(source,{});
  await writeFile(join(source,'harness/base-release.json'),JSON.stringify(release.manifest,null,2)+'\n');
  return {parent,source,packed:join(source,release.path),target:join(parent,'product')};
}

test('bootstrap equals source defaults, but never demands equality of downstream-owned files',async()=>{
  const actual=JSON.parse(await readFile(join(repo,BOOTSTRAP_PATH),'utf8'));
  validateProjectBootstrap(actual);
  // 案件（setup 前も含む）では package.json などが案件の持ち物なので、開発元のときだけ一致を求める。
  if(await isHarnessSource(repo)) assert.deepEqual(actual,await buildProjectBootstrap(repo));
});

test('isHarnessSource は案件の印（setup 前の create-project の印を含む）の有無で開発元かを決める',async t=>{
  // 印の名前が project-creation.mjs と食い違うと、setup 前の案件を開発元と取り違える。
  assert.ok(PROJECT_MARKERS.includes(GENERATION_MARKER));
  assert.ok(PROJECT_MARKERS.includes('product.config.json'));
  const parent=await fixture(t);
  const empty=join(parent,'empty'), generated=join(parent,'generated'), configured=join(parent,'configured');
  await mkdir(empty,{recursive:true});
  await mkdir(join(generated,dirname(GENERATION_MARKER)),{recursive:true});
  await writeFile(join(generated,GENERATION_MARKER),'{}\n');
  await mkdir(configured,{recursive:true});
  await writeFile(join(configured,'product.config.json'),'{}\n');
  assert.equal(await isHarnessSource(empty),true);
  assert.equal(await isHarnessSource(generated),false);
  assert.equal(await isHarnessSource(configured),false);
  // 実行中のリポジトリの根: 開発元（印が無い）なら true、配布先の案件なら false。どちらでも印の有無と一致する。
  const marked=[];
  for(const marker of PROJECT_MARKERS) if(await lstat(join(repo,marker)).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;})) marked.push(marker);
  assert.equal(await isHarnessSource(repo),marked.length===0,`根の印: ${marked.join(', ')||'なし'}`);
});

test('stamped source and fixed payload create clean products that can setup, intake, resume and keep user files',async t=>{
  const {parent,source,packed,target}=await sourceFixture(t,true);
  const before=await readFile(join(source,'work/sessions/source-history.md'));
  const result=await createProject({source,target,name:'sales-demo'});
  assert.match(result.status,/setup未実行/);
  await assert.rejects(lstat(join(target,'work')), {code:'ENOENT'});
  await assert.rejects(lstat(join(target,'product.config.json')), {code:'ENOENT'});
  assert.equal(JSON.parse(await readFile(join(target,'package.json'))).name,'sales-demo');
  let command=run(target,['setup','--project-name','sales-demo','--skip-agent-skills']);
  assert.equal(command.status,0,describeRun(command));
  command=run(target,['status','--all','--json']);
  assert.equal(command.status,0,describeRun(command));
  assert.doesNotMatch(command.stdout,/source-history/,describeRun(command));
  command=run(target,['intake','create','--title','売上確認','--summary','売上の分析','--workload','analysis']);
  assert.equal(command.status,0,describeRun(command));
  await writeFile(join(target,'docs/product/custom.md'),'案件の設計\n');
  const product=await readFile(join(target,'product.config.json'));
  command=run(target,['setup','--project-name','sales-demo','--skip-agent-skills']);
  assert.equal(command.status,0,describeRun(command));
  assert.deepEqual(await readFile(join(target,'product.config.json')),product);
  assert.equal(await readFile(join(target,'docs/product/custom.md'),'utf8'),'案件の設計\n');
  assert.deepEqual(await readFile(join(source,'work/sessions/source-history.md')),before);
  await assert.rejects(lstat(join(source,'product.config.json')), {code:'ENOENT'});
  const second=join(parent,'second');
  await createProject({source:packed,target:second,name:'second'});
  await assertSetupEntry(second);
  assert.equal(JSON.parse(await readFile(join(second,GENERATION_MARKER))).status,'complete');
});

test('creation refuses existing or overlapping destinations and concurrent writers without overwrite',async t=>{
  const {source,target}=await sourceFixture(t);
  for(const path of [source,join(source,'inside'),dirname(source)]) await assert.rejects(createProject({source,target:path,name:'demo'}),/overlap/);
  const outcomes=await Promise.allSettled([createProject({source,target,name:'demo'}),createProject({source,target,name:'demo'})]);
  assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);
  const before=await readFile(join(target,GENERATION_MARKER));
  await assert.rejects(createProject({source,target,name:'demo'}),/exists|EEXIST/);
  assert.deepEqual(await readFile(join(target,GENERATION_MARKER)),before);
});

test('incomplete marker wins over an existing product marker and setup preserves partial output',async t=>{
  const parent=await fixture(t), root=join(parent,'partial');
  await freshTemplateFixture(repo,root);
  await mkdir(join(root,'.harness'),{recursive:true});
  await writeFile(join(root,GENERATION_MARKER),JSON.stringify({schemaVersion:1,status:'preparing'}));
  await writeFile(join(root,'product.config.json'),'{}');
  const result=run(root,['setup','--skip-agent-skills']);
  // 時間切れ（status null）を期待どおりの失敗と取り違えない。
  assert.ok(!result.error,describeRun(result));
  assert.notEqual(result.status,0,describeRun(result));
  assert.match(result.stderr,/生成が未完了/,describeRun(result));
  assert.equal(await readFile(join(root,'product.config.json'),'utf8'),'{}');
  assert.equal(JSON.parse(await readFile(join(root,GENERATION_MARKER))).status,'preparing');
});

test('bootstrap rejects arbitrary paths, wrong types and oversized contents',async()=>{
  const seed=JSON.parse(await readFile(join(repo,BOOTSTRAP_PATH),'utf8'));
  for(const mutate of [s=>s.files['../escape']='x',s=>s.files['README.md']=42,s=>s.files['README.md']='x'.repeat(1024*1024+1),s=>delete s.files['docs/product/README.md'],s=>s.extra=true]) {
    const bad=structuredClone(seed); mutate(bad); assert.throws(()=>validateProjectBootstrap(bad),/Invalid/);
  }
});

test('modified source and hard-linked source payload stop before creating any target',async t=>{
  const {source,target,parent}=await sourceFixture(t);
  const input=join(source,'AGENTS.md'), before=await readFile(input);
  await writeFile(input,Buffer.concat([before,Buffer.from('\nchanged')]));
  await assert.rejects(createProject({source,target,name:'demo'}),/hash mismatch/);
  await assert.rejects(lstat(target),{code:'ENOENT'});
  await writeFile(input,before);
  await link(input,join(parent,'linked.txt'));
  await assert.rejects(createProject({source,target,name:'demo'}),/hard-linked/i);
  await assert.rejects(lstat(target),{code:'ENOENT'});
});

test('project names remain canonical and generation marker stays compact',async t=>{
  const {source,target,parent}=await sourceFixture(t);
  for(const name of ['sales-','Sales','-sales','con','a'.repeat(64),'']) {
    await assert.rejects(createProject({source,target,name}),/project name/);
    await assert.rejects(lstat(target),{code:'ENOENT'});
  }
  for(const name of ['a','a'.repeat(63),'sales--2026']) {
    const destination=join(parent,name);
    await createProject({source,target:destination,name});
    const marker=await readFile(join(destination,GENERATION_MARKER));
    assert.ok(marker.length<4096);
    const state=JSON.parse(marker);
    assert.equal(state.name,name);
    assert.equal(state.files,undefined);
    assert.match(state.outputSha256,/^[0-9a-f]{64}$/);
    assert.equal(JSON.parse(await readFile(join(destination,'package.json'))).name,name);
    assert.equal(JSON.parse(await readFile(join(destination,'package-lock.json'))).packages[''].name,name);
  }
});

test('CLI rejects unknown and duplicate arguments before writing',async t=>{
  const parent=await fixture(t), target=join(parent,'not-created');
  for(const args of [['--unknown','x'],['--source',repo,'--source',repo,'--target',target,'--name','demo']]) {
    const result=runNode([join(repo,'tools/create-project.mjs'),...args],{},ARGUMENT_CHECK_TIMEOUT_MS);
    assert.equal(result.status,2,describeRun(result));
    await assert.rejects(lstat(target),{code:'ENOENT'});
  }
});

test('old releases without bootstrap and absent target parents stop without creating output',async t=>{
  const {source,target,parent}=await sourceFixture(t,false,false);
  await assert.rejects(createProject({source,target,name:'demo'}),/no supported project bootstrap/);
  await assert.rejects(lstat(target),{code:'ENOENT'});
  await assert.rejects(createProject({source,target:join(parent,'missing','demo'),name:'demo'}),{code:'ENOENT'});
  await assert.rejects(lstat(join(parent,'missing')),{code:'ENOENT'});
});

test('source and target-parent directory links are rejected without writing through them',async t=>{
  const {source,target,parent}=await sourceFixture(t);
  const alias=join(parent,'alias');
  await symlink(source,alias,process.platform==='win32'?'junction':'dir');
  await assert.rejects(createProject({source:alias,target,name:'demo'}),/link|junction/i);
  await assert.rejects(createProject({source,target:join(alias,'child'),name:'demo'}),/link|junction/i);
  await assert.rejects(lstat(target),{code:'ENOENT'});
  await assert.rejects(lstat(join(source,'child')),{code:'ENOENT'});
});

test('updating bootstrap preserves downstream-owned package, standards, design and work',async t=>{
  const {source,target}=await sourceFixture(t);
  await createProject({source,target,name:'demo'});
  // Isolate update ownership; real setup performs this registration in the forward probe.
  await registerBaseline(target,{manifest:'harness/base-release.json'});
  const protectedFiles=['package.json','package-lock.json','README.md','docs/product/standards/FRONTEND.md','docs/product/画面設計.md','work/plans/全体計画.md'];
  const saved=new Map();
  for(const path of protectedFiles) {
    await mkdir(dirname(join(target,path)),{recursive:true});
    const bytes=Buffer.from(`案件で編集した正本: ${path}\n`);
    await writeFile(join(target,path),bytes); saved.set(path,bytes);
  }
  const bootstrap=JSON.parse(await readFile(join(source,BOOTSTRAP_PATH)));
  bootstrap.files['README.md']='新版の初回専用案内\n';
  await writeFile(join(source,BOOTSTRAP_PATH),JSON.stringify(bootstrap,null,2)+'\n');
  const config=JSON.parse(await readFile(join(source,'harness.config.json')));
  config.harnessVersion='99.0.0';
  await writeFile(join(source,'harness.config.json'),JSON.stringify(config,null,2)+'\n');
  const release=await createRelease(source,{});
  const plan=await planUpdate(target,{source:join(source,release.path)});
  await applyUpdate(target,{plan:plan.path,yes:true});
  assert.equal(JSON.parse(await readFile(join(target,BOOTSTRAP_PATH))).files['README.md'],'新版の初回専用案内\n');
  for(const [path,bytes] of saved) assert.deepEqual(await readFile(join(target,path)),bytes,path);
});

// tools/new-project.mjs（作成・setup・npm ci を 1 コマンドで）。取得先は script の 2 つ上なので、fixture の写しを起動する。
const NPM_OVERRIDE = 'HARNESS_NEW_PROJECT_NPM_CLI';
async function npmStub(parent, exitCode) {
  // 実の npm ci は回線と registry に左右されるので、試験では引数と cwd を記録して終わる差し替えを使う。
  const path = join(parent, `npm-stub-${exitCode}.mjs`), record = join(parent, `npm-stub-${exitCode}.json`);
  await writeFile(path, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\nprocess.exit(${exitCode});\n`);
  return { path, record };
}
function newProject(source, args, env = {}) {
  return runNode([join(source, 'tools/new-project.mjs'), ...args], { env: { ...process.env, ...env } }, CLI_TIMEOUT_MS);
}

test('new-project は作成・setup・npm ci を続けて行い、案件の場所と次にすることを示す。案件からの実行は書かずに止まる', async t => {
  const { parent, source, target } = await sourceFixture(t, true);
  const stub = await npmStub(parent, 0);
  const result = newProject(source, ['--target', target, '--name', 'sales-demo'], { [NPM_OVERRIDE]: stub.path });
  assert.equal(result.status, 0, describeRun(result));
  for (const stage of ['[1/3] 案件のファイルを作る', '[2/3] setup を実行する', '[3/3] 依存を導入する（npm ci）']) assert.ok(result.stdout.includes(stage), describeRun(result));
  assert.ok(result.stdout.includes(`案件を作りました: ${target}（案件名 sales-demo、ハーネス `), describeRun(result));
  assert.match(result.stdout, /次にすること/);
  // setup 自身の案内（1〜4）と new-project の「次にすること」が 2 組出るので、どちらを使うかを書く。
  assert.match(result.stdout, /上の setup が表示した 1〜4 の案内は setup だけを打った時のものです。new-project の後は、次の手順を使ってください。\n次にすること:/, describeRun(result));
  assert.match(result.stdout, /Claude Code か GitHub Copilot/);
  assert.match(result.stdout, /setup --project-name sales-demo --profile <プロファイル名> --host <ワークスペースのURL>/);
  assert.match(result.stdout, /SAFE_LOCAL_UPDATE\.md/);
  assert.equal(JSON.parse(await readFile(join(target, 'product.config.json'))).name, 'sales-demo');
  await lstat(join(target, '.harness/installed-release.json'));
  const npm = JSON.parse(await readFile(stub.record, 'utf8'));
  assert.deepEqual(npm.args, ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.equal(resolve(npm.cwd).toLowerCase(), resolve(target).toLowerCase());
  await assert.rejects(lstat(join(source, 'product.config.json')), { code: 'ENOENT' });
  // 作った案件の写しから実行すると、取得先が案件なので止まる（何も書かない）。
  const other = join(parent, 'other');
  const fromProject = newProject(target, ['--target', other]);
  assert.equal(fromProject.status, 2, describeRun(fromProject));
  assert.match(fromProject.stderr, /案件です。ハーネスを取得したフォルダーの tools\/new-project\.mjs を使ってください/, describeRun(fromProject));
  await assert.rejects(lstat(other), { code: 'ENOENT' });
});

test('new-project は引数・名前・既存のフォルダー・重なりの誤りを書かずに止め、npm の段の失敗では続きのコマンドを示す', async t => {
  const { parent, source } = await sourceFixture(t, true);
  const existing = join(parent, 'existing');
  await mkdir(existing);
  const upper = join(parent, 'Sales-Demo'), fresh = join(parent, 'fresh');
  // 親がファイルの時は、親を作らずに止まる（祖先がファイルの時も同じ）。
  const file = join(parent, 'a-file');
  await writeFile(file, 'ファイル\n');
  const cases = [
    { args: ['--target', join(file, 'product')], pattern: /a-file はフォルダーではなくファイルなので、案件のフォルダー .* の親に使えません/, untouched: [] },
    { args: ['--target', join(file, 'x', 'product')], pattern: /a-file はフォルダーではなくファイルなので/, untouched: [] },
    // 取得先の内側の、親の無い場所: 重なりの確認が先なので親を作らない。
    { args: ['--target', join(source, 'a', 'b', 'product')], pattern: /重なっています/, untouched: [join(source, 'a')] },
    { args: ['--target', existing], pattern: /既にあります（空でも使いません）/, untouched: [] },
    { args: ['--target', fresh, '--unknown', 'x'], pattern: /知らない引数です: --unknown/, untouched: [fresh] },
    { args: ['--target', fresh, '--target', fresh], pattern: /2 回あります/, untouched: [fresh] },
    { args: ['--target'], pattern: /値がありません/, untouched: [] },
    { args: ['--target', fresh, '--profile', 'harness-dev'], pattern: /--profile は受け付けません。Databricks への接続は、作った後に案件のフォルダーで setup を --profile・--host 付きで実行します/, untouched: [fresh] },
    { args: ['--target', fresh, '--host', 'https://your-workspace.example.invalid'], pattern: /--host は受け付けません/, untouched: [fresh] },
    { args: ['--target', upper], pattern: /フォルダー名 Sales-Demo は案件名に使えません。--name で英小文字・数字・ハイフンの名前を渡してください/, untouched: [upper] },
    { args: ['--target', fresh, '--name', 'Bad'], pattern: /案件名 Bad は使えません/, untouched: [fresh] },
    { args: ['--target', join(source, 'inside')], pattern: /重なっています/, untouched: [join(source, 'inside')] },
  ];
  for (const { args, pattern, untouched } of cases) {
    const result = newProject(source, args);
    assert.equal(result.status, 2, `${args.join(' ')}\n${describeRun(result)}`);
    assert.match(result.stderr, pattern, describeRun(result));
    assert.match(result.stderr, /何も書いていません/, describeRun(result));
    assert.doesNotMatch(result.stdout, /\[1\/3\]/, describeRun(result));
    for (const path of untouched) await assert.rejects(lstat(path), { code: 'ENOENT' }, path);
  }
  assert.deepEqual(await readdir(existing), []);
  assert.equal(await readFile(file, 'utf8'), 'ファイル\n');
  await assert.rejects(lstat(join(source, 'product.config.json')), { code: 'ENOENT' });
  const help = newProject(source, ['--help']);
  assert.equal(help.status, 0, describeRun(help));
  for (const text of ['--target <案件を作るフォルダー>', '<ハーネスを置くフォルダー>', '英小文字', 'npm ci --ignore-scripts', 'GitHub・Databricks には接続しません', 'ハーネスのフォルダーには書きません', '親のフォルダーが無ければ作ります']) assert.ok(help.stdout.includes(text), text);

  const stub = await npmStub(parent, 1), target = join(parent, 'npm-fails');
  const result = newProject(source, ['--target', target], { [NPM_OVERRIDE]: stub.path });
  assert.equal(result.status, 2, describeRun(result));
  assert.match(result.stderr, /作成と setup は済みです/, describeRun(result));
  assert.match(result.stderr, /済んだ段: \[1\/3\] 案件のファイルを作る、\[2\/3\] setup を実行する/, describeRun(result));
  assert.match(result.stderr, /止まった段: \[3\/3\]/, describeRun(result));
  assert.ok(result.stderr.includes(`cd "${target}"`), describeRun(result));
  assert.match(result.stderr, /npm ci --ignore-scripts/, describeRun(result));
  assert.doesNotMatch(result.stdout, /案件を作りました/, describeRun(result));
  assert.equal(JSON.parse(await readFile(join(target, 'product.config.json'))).name, 'npm-fails');
});

test('new-project は setup の段で止まったら、作成済みであることと setup・npm ci の続きのコマンドを示す', async t => {
  const { parent, source } = await sourceFixture(t, true);
  // 配る tools/harness.mjs を必ず失敗するものに替え、版を作り直して stamp を合わせる（作成の段は通り、案件の setup だけが失敗する）。
  await writeFile(join(source, 'tools/harness.mjs'), "console.error('試験: setup を失敗させる');\nprocess.exit(3);\n");
  const release = await createRelease(source, { output: '.harness/releases/broken-setup' });
  await writeFile(join(source, 'harness/base-release.json'), JSON.stringify(release.manifest, null, 2) + '\n');
  const stub = await npmStub(parent, 0), target = join(parent, 'setup-fails');
  const result = newProject(source, ['--target', target], { [NPM_OVERRIDE]: stub.path });
  assert.equal(result.status, 2, describeRun(result));
  assert.match(result.stderr, /案件のファイルは作成済みです/, describeRun(result));
  assert.match(result.stderr, /setup が失敗しました（終了コード 3）/, describeRun(result));
  assert.ok(result.stderr.includes(`cd "${target}"`), describeRun(result));
  assert.match(result.stderr, /node tools\/harness\.mjs setup --project-name setup-fails --skip-agent-skills/, describeRun(result));
  assert.match(result.stderr, /npm ci --ignore-scripts/, describeRun(result));
  assert.match(result.stderr, /同じ new-project\.mjs をやり直すと、フォルダーが既にあるので始める前の確認で止まります/, describeRun(result));
  // npm の段へは進まない。
  await assert.rejects(lstat(stub.record), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(join(target, GENERATION_MARKER))).status, 'complete');
  // 案内のとおり、やり直すと始める前の確認で止まり、作ったファイルに書かない。
  const configBefore = await readFile(join(target, GENERATION_MARKER));
  const again = newProject(source, ['--target', target], { [NPM_OVERRIDE]: stub.path });
  assert.equal(again.status, 2, describeRun(again));
  assert.match(again.stderr, /止まった段: 始める前の確認/, describeRun(again));
  assert.match(again.stderr, /既にあります（空でも使いません）/, describeRun(again));
  assert.deepEqual(await readFile(join(target, GENERATION_MARKER)), configBefore);
  await assert.rejects(lstat(stub.record), { code: 'ENOENT' });
});

test('new-project は配布物の形（<版>/files/tools/new-project.mjs）から起動しても <版> を取得先にし、無い親のフォルダーを 2 段作って案件を作る', async t => {
  const { parent, source, packed } = await sourceFixture(t, true);
  await lstat(join(packed, 'manifest.json'));
  const script = join(packed, 'files/tools/new-project.mjs');
  await lstat(script);
  const stub = await npmStub(parent, 0);
  const target = join(parent, 'a', 'b', 'product');
  const result = runNode([script, '--target', target], { env: { ...process.env, [NPM_OVERRIDE]: stub.path } }, CLI_TIMEOUT_MS);
  assert.equal(result.status, 0, describeRun(result));
  // 親は段 1 の行の後で作り、作ったことを示す。
  assert.ok(result.stdout.includes(`[1/3] 案件のファイルを作る\n  親のフォルダー ${join(parent, 'a', 'b')} を作りました（${join(parent, 'a')} から下を新しく作りました）。`), describeRun(result));
  assert.ok(result.stdout.includes(`案件を作りました: ${target}（案件名 product、ハーネス `), describeRun(result));
  assert.equal(JSON.parse(await readFile(join(target, 'product.config.json'))).name, 'product');
  assert.deepEqual(await readdir(join(parent, 'a')), ['b']);
  // 配布物にも取得元にも書かない。
  for (const root of [packed, join(packed, 'files'), source]) await assert.rejects(lstat(join(root, 'product.config.json')), { code: 'ENOENT' }, root);
});

test('new-project は配布物の形から起動した時も、<版> を置いた外側のハーネスと重なる場所や、案件の中の写しからは何も作らずに止まる', async t => {
  const { parent, source, packed } = await sourceFixture(t, true);
  const script = join(packed, 'files/tools/new-project.mjs');
  // packed は <source>/.harness/releases/<版>。外側のハーネス <source> の内側・<source> 自身・<source> の外側（親）は不可。
  const cases = [
    { target: join(source, 'new-a', 'product'), untouched: join(source, 'new-a') },
    { target: join(source, 'docs', 'new-product'), untouched: join(source, 'docs', 'new-product') },
    { target: source, untouched: null },
    { target: parent, untouched: null },
  ];
  for (const { target, untouched } of cases) {
    const result = runNode([script, '--target', target, '--name', 'product'], { env: process.env }, CLI_TIMEOUT_MS);
    assert.equal(result.status, 2, `${target}\n${describeRun(result)}`);
    assert.ok(result.stderr.includes(`ハーネスのフォルダー ${source} と案件のフォルダー ${target} が重なっています`), describeRun(result));
    assert.match(result.stderr, /止まった段: 始める前の確認/, describeRun(result));
    assert.match(result.stderr, /何も書いていません/, describeRun(result));
    assert.doesNotMatch(result.stdout, /\[1\/3\]/, describeRun(result));
    if (untouched) await assert.rejects(lstat(untouched), { code: 'ENOENT' }, untouched);
  }
  await assert.rejects(lstat(join(source, 'product.config.json')), { code: 'ENOENT' });

  // 案件の中の写し（setup 済みの案件の .harness/updates/sources/source-x に置いた配布物）から起動すると、案件の外の target でも止まる。
  const project = join(parent, 'project');
  await mkdir(project);
  await writeFile(join(project, 'product.config.json'), '{}\n');
  const copy = join(project, '.harness/updates/sources/source-x');
  await cp(packed, copy, { recursive: true });
  const before = await readdir(project);
  for (const target of [join(parent, 'from-copy'), join(parent, 'new-b', 'product')]) {
    const result = runNode([join(copy, 'files/tools/new-project.mjs'), '--target', target], { env: process.env }, CLI_TIMEOUT_MS);
    assert.equal(result.status, 2, describeRun(result));
    assert.match(result.stderr, /案件の中の写しからは作れません。ハーネスを取得したフォルダーの tools\/new-project\.mjs を使ってください/, describeRun(result));
    assert.match(result.stderr, /何も書いていません/, describeRun(result));
    assert.doesNotMatch(result.stdout, /\[1\/3\]/, describeRun(result));
  }
  for (const path of [join(parent, 'from-copy'), join(parent, 'new-b')]) await assert.rejects(lstat(path), { code: 'ENOENT' }, path);
  assert.deepEqual(await readdir(project), before);
  await assert.rejects(lstat(join(copy, 'product.config.json')), { code: 'ENOENT' });
});

test('new-project は作成の段の英語の拒否を日本語に包み、自分が作っていないフォルダーの削除を勧めない', async t => {
  const { parent, source } = await sourceFixture(t, true);
  // 事前の確認の後、createProject が target を作る直前に別のものが target を作る（mkdir が EEXIST になる）競合を再現する。
  const target = join(parent, 'raced');
  // 親のフォルダーを自分で作った後に競合した時（作った親を済んだこととして示す）。
  const raceParent = join(parent, 'race-parent'), nested = join(raceParent, 'raced');
  const preload = join(parent, 'race-preload.mjs');
  await writeFile(preload, [
    "import { createRequire, syncBuiltinESMExports } from 'node:module';",
    'const require = createRequire(import.meta.url);',
    "const fsp = require('node:fs/promises');",
    'const original = fsp.mkdir;',
    `const targets = ${JSON.stringify([target, nested])};`,
    'fsp.mkdir = async (path, options) => { if (targets.includes(path) && !options?.recursive) await original(path); return original(path, options); };',
    'syncBuiltinESMExports();',
    '',
  ].join('\n'));
  const raced = runNode(['--import', pathToFileURL(preload).href, join(source, 'tools/new-project.mjs'), '--target', target], { env: process.env }, CLI_TIMEOUT_MS);
  assert.equal(raced.status, 2, describeRun(raced));
  assert.match(raced.stdout, /\[1\/3\]/, describeRun(raced));
  assert.match(raced.stderr, /止まった段: \[1\/3\]/, describeRun(raced));
  assert.match(raced.stderr, /既にあります（空でも使いません）/, describeRun(raced));
  assert.match(raced.stderr, /何も書いていません/, describeRun(raced));
  assert.doesNotMatch(raced.stderr, /途中のファイル/, describeRun(raced));
  assert.deepEqual(await readdir(target), []);

  const racedNested = runNode(['--import', pathToFileURL(preload).href, join(source, 'tools/new-project.mjs'), '--target', nested], { env: process.env }, CLI_TIMEOUT_MS);
  assert.equal(racedNested.status, 2, describeRun(racedNested));
  assert.ok(racedNested.stdout.includes(`  親のフォルダー ${raceParent} を作りました。`), describeRun(racedNested));
  assert.match(racedNested.stderr, /止まった段: \[1\/3\]/, describeRun(racedNested));
  assert.match(racedNested.stderr, /既にあります（空でも使いません）/, describeRun(racedNested));
  assert.ok(racedNested.stderr.includes(`済んだこと: 親のフォルダー ${raceParent} は作りました（中の ${nested} は別のものが作りました）。`), describeRun(racedNested));
  assert.match(racedNested.stderr, /案件のファイルは書いていません/, describeRun(racedNested));
  assert.doesNotMatch(racedNested.stderr, /途中のファイル/, describeRun(racedNested));
  assert.deepEqual(await readdir(raceParent), ['raced']);
  assert.deepEqual(await readdir(nested), []);

  // 配布版の記録の大きさ（bytes）だけを食い違わせる（hash は合うので、大きさの確認で止まる）。親が無い場所に作ろうとする。
  // 取得先の検証は親のフォルダーを作る前に行うので、親も作らない。
  const stampPath = join(source, 'harness/base-release.json');
  const stamp = JSON.parse(await readFile(stampPath, 'utf8'));
  const item = stamp.managedFiles.find((entry) => Number.isInteger(entry.bytes));
  assert.ok(item, '大きさの記録のある管理ファイル');
  item.bytes += 1;
  await writeFile(stampPath, JSON.stringify(stamp, null, 2) + '\n');
  const newParent = join(parent, 'new-parent'), mismatched = join(newParent, 'product');
  const result = newProject(source, ['--target', mismatched]);
  assert.equal(result.status, 2, describeRun(result));
  assert.match(result.stderr, /理由: ハーネスのフォルダーの中身が配布版の記録（harness\/base-release\.json）と合いません。ハーネスを取得し直してから実行してください/, describeRun(result));
  assert.match(result.stderr, /理由（英語の原文）: Release payload size mismatch/, describeRun(result));
  assert.match(result.stderr, /止まった段: 始める前の確認/, describeRun(result));
  assert.match(result.stderr, /何も書いていません/, describeRun(result));
  assert.doesNotMatch(result.stderr, /済んだこと:/, describeRun(result));
  assert.doesNotMatch(result.stdout, /\[1\/3\]/, describeRun(result));
  assert.doesNotMatch(result.stderr, /途中のファイル/, describeRun(result));
  await assert.rejects(lstat(newParent), { code: 'ENOENT' });
});

test('raw template history stops first setup before product files are written', async t => {
  const parent = await fixture(t), source = join(parent,'raw-template');
  await freshTemplateFixture(repo, source);
  await mkdir(join(source,'work/sessions'),{recursive:true});
  const record = 'source maintenance history, not a product session\n';
  await writeFile(join(source,'work/sessions/old-maintenance.md'),record);
  const result = run(source,['setup','--project-name','new-product','--skip-agent-skills']);
  // 時間切れ（status null）を期待どおりの失敗と取り違えない。
  assert.ok(!result.error,describeRun(result));
  assert.notEqual(result.status,0,describeRun(result));
  assert.match(result.stderr,/create-project/,describeRun(result));
  await assert.rejects(lstat(join(source,'product.config.json')), {code:'ENOENT'});
  await assert.rejects(lstat(join(source,'databricks.yml')), {code:'ENOENT'});
  assert.equal(await readFile(join(source,'work/sessions/old-maintenance.md'),'utf8'),record);
});
