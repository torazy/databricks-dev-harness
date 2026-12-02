import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, realpath, writeFile, cp, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { checkPublication, prePush, installGuard, guardStatus } from '../tools/lib/publication.mjs';
import { createRelease, assertPublicationUpgrade, planLocalUpdate, applyUpdate, registerBaseline } from '../tools/lib/distribution.mjs';
import { resolveRoute } from '../tools/lib/workloads.mjs';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const zero='0'.repeat(40);
async function put(root,path,value) { await mkdir(dirname(join(root,path)),{recursive:true}); await writeFile(join(root,path),typeof value==='string'?value:JSON.stringify(value,null,2)+'\n'); }
async function temp(t) { const base=await realpath(tmpdir()),root=await mkdtemp(join(base,'publication-test-')); t.after(async()=>{assert.ok(root.startsWith(base+sep+'publication-test-'));await rm(root,{recursive:true,force:true});});return root; }
function git(root,args,pass=true) {
  const r=spawnSync('git',['-C',root,'-c','core.autocrlf=false',...args],{encoding:'utf8',shell:false,timeout:30000});
  if(pass) assert.equal(r.status,0,r.stderr||r.stdout);return r;
}
function commit(root) { git(root,['add','--all']);git(root,['-c','user.name=Publication fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-qm','fixture']);return git(root,['rev-parse','HEAD']).stdout.trim(); }
async function version(root,v) {
  await put(root,'harness.config.json',{harnessVersion:v});
  await put(root,'package.json',{name:'harness-fixture',version:v});
  await put(root,'package-lock.json',{name:'harness-fixture',version:v,lockfileVersion:3,packages:{'':{name:'harness-fixture',version:v}}});
  await put(root,`docs/harness/releases/${v}.md`,'変更と移行: fixture。案件を上書きしない。\n');
}
async function stamp(root,v) { await version(root,v); const r=await createRelease(root,{version:v}); await put(root,'harness/base-release.json',r.manifest);return r; }
async function source(t) {
  t.mock.method(console,'log',()=>{});const root=await temp(t);
  await put(root,'AGENTS.md','Harness fixture\n');await put(root,'.gitignore','.harness/\n');
  for(const path of ['tools/harness-publication.mjs','tools/lib/publication.mjs','tools/lib/distribution.mjs','tools/lib/shared.mjs']) {await mkdir(dirname(join(root,path)),{recursive:true});await cp(join(repo,path),join(root,path));}
  await stamp(root,'1.0.0');return root;
}
test('discarded unpublished stamp candidates stay untracked and the procedure names the place',async t=>{
  // 公開の工程で作り直す前の未公開の stamp 候補は .harness/discarded-candidates/ へ移して残す。git add -A で commit に入らないよう .gitignore で除外する。
  const entry='.harness/discarded-candidates/';
  const bootstrap=JSON.parse(await readFile(join(repo,'harness/project-bootstrap.json'),'utf8')).files['.gitignore'].split('\n');
  assert.ok(bootstrap.includes(entry),'初回生成の .gitignore にも退避先の除外がある');
  // 退避先が公開の手順に書かれていることは、開発元だけの手順書を読むので tests/publication.source.test.mjs で確かめる。
  // 案件の .gitignore は案件のもので、更新では変わらない。開発元（product.config.json が無い）だけで実物の除外を確かめる。
  if(await readFile(join(repo,'product.config.json')).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;})) {t.diagnostic('案件では開発元の .gitignore を確かめない');return;}
  assert.ok((await readFile(join(repo,'.gitignore'),'utf8')).replace(/\r\n/g,'\n').split('\n').includes(entry),'開発元の .gitignore に退避先の除外がある');
  // ZIP の展開先など、開発元そのものが Git の作業ツリーの根でない時は、git の判定までは確かめない（親のリポジトリの除外を拾わないため）。
  const top=git(repo,['rev-parse','--show-toplevel'],false);
  if(top.status!==0 || await realpath(top.stdout.trim()).catch(()=>'')!==await realpath(repo)) {t.diagnostic('開発元が Git の作業ツリーの根ではないので check-ignore を省く');return;}
  const probe=git(repo,['check-ignore','--no-index','-v',`${entry}0.0.0-20260101-fixture/manifest.json`],false);
  assert.equal(probe.status,0,probe.stderr||probe.stdout);assert.match(probe.stdout,/^\.gitignore:\d+:\.harness\/discarded-candidates\//);
});

async function gitSource(t) {const root=await source(t);git(root,['init','-q','--initial-branch=work']);const sha=commit(root);return {root,sha};}

test('publication checks complete source without using cached payload',async t=>{
  const root=await source(t);const r=await checkPublication(root);assert.equal(r.version,'1.0.0');assert.equal(r.certifiesAcceptance,false);
  await put(root,'tools/added.mjs','new\n');await assert.rejects(checkPublication(root),/未収録/);
  await put(root,'AGENTS.md','changed\n');await assert.rejects(checkPublication(root),/hash mismatch/);
});
test('publication rejects missing stamp, deleted file and same-byte omitted file',async t=>{
  const root=await source(t);const stampPath=join(root,'harness/base-release.json');const original=await readFile(stampPath,'utf8');
  await unlink(stampPath);await assert.rejects(checkPublication(root));await writeFile(stampPath,original);
  const manifest=JSON.parse(original);manifest.managedFiles=manifest.managedFiles.filter(f=>f.path!=='AGENTS.md');await put(root,'harness/base-release.json',manifest);await assert.rejects(checkPublication(root),/未収録/);
  await writeFile(stampPath,original);await unlink(join(root,'AGENTS.md'));await assert.rejects(checkPublication(root));
});
test('package and lock versions and release notes are required',async t=>{
  for(const path of ['package.json','package-lock.json']) {
    const root=await source(t);const data=JSON.parse(await readFile(join(root,path)));data.version='2.0.0';await put(root,path,data);await assert.rejects(checkPublication(root),/版が不一致/);
  }
  const root=await source(t);const data=JSON.parse(await readFile(join(root,'package-lock.json')));data.packages[''].version='0.1.0';await put(root,'package-lock.json',data);await assert.rejects(checkPublication(root),/版が不一致/);
  const noNotes=await source(t);await unlink(join(noNotes,'docs/harness/releases/1.0.0.md'));const fresh=await createRelease(noNotes,{output:'.harness/releases/notes-candidate'});await put(noNotes,'harness/base-release.json',fresh.manifest);await assert.rejects(checkPublication(noNotes),/移行案内/);
});
test('immutable version compares files, migrations and executable attributes; rejects downgrade',async t=>{
  const root=await source(t);const m=JSON.parse(await readFile(join(root,'harness/base-release.json')));
  for(const mutate of [v=>v.managedFiles[0].sha256='a'.repeat(64),v=>v.managedFiles[0].executable=!v.managedFiles[0].executable,v=>v.migrations.push({description:'changed'})]) {const copy=structuredClone(m);mutate(copy);assert.throws(()=>assertPublicationUpgrade(copy,m),/同じ公開版/);}
  const older=structuredClone(m);older.version='0.9.0';assert.throws(()=>assertPublicationUpgrade(older,m),/戻す/);assertPublicationUpgrade(m,m);
});
test('source checker and hook reject product repositories and links',async t=>{
  const root=await source(t);await put(root,'product.config.json',{name:'product'});await assert.rejects(checkPublication(root),/開発元/);await assert.rejects(installGuard(root),/開発元/);
  const linked=await source(t),outside=await temp(t);await put(outside,'secret.md','outside\n');
  try {await symlink(outside,join(linked,'tools/outside'),process.platform==='win32'?'junction':'dir');}
  catch(e) {if(['EPERM','EACCES','ENOSYS'].includes(e.code)){t.skip('Host does not allow directory links');return;}throw e;}
  await assert.rejects(checkPublication(linked),/link|junction|Symlink/);
});
test('Git guard matches actual destination main and only committed HEAD',async t=>{
  const {root,sha}=await gitSource(t);
  assert.equal((await prePush(root,`refs/heads/work ${sha} refs/heads/main ${zero}\n`)).status,'checked');
  assert.equal((await prePush(root,`refs/heads/work ${sha} refs/heads/backup ${zero}\n`)).status,'not-main');
  await assert.rejects(prePush(root,`refs/heads/work ${zero} refs/heads/main ${sha}\n`),/削除/);
  await assert.rejects(prePush(root,`refs/heads/work ${'b'.repeat(40)} refs/heads/main ${zero}\n`),/HEAD/);
  await assert.rejects(checkPublication(root,{base:'a'.repeat(40)}),/Git確認/);
  await put(root,'package.json',{version:'1.0.0',name:'modified'});await assert.rejects(checkPublication(root,{committed:true}),/commit/);
});
test('Git guard refuses staged uncommitted publication even when source stamp is coherent',async t=>{
  const {root}=await gitSource(t);await put(root,'tools/new.mjs','new\n');await stamp(root,'1.1.0');git(root,['add','--all']);await assert.rejects(checkPublication(root,{committed:true}),/commit/);
});
test('Git guard refuses a deleted managed file still present in the pushed commit',async t=>{
  const {root,sha}=await gitSource(t);
  await unlink(join(root,'tools/harness-publication.mjs'));
  await stamp(root,'1.1.0');
  git(root,['add','harness/base-release.json','harness.config.json','package.json','package-lock.json','docs/harness/releases/1.1.0.md']);
  git(root,['-c','user.name=Publication fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-qm','forgot deletion']);
  await assert.rejects(checkPublication(root,{committed:true,base:sha}),/送信commitの管理file集合/);
  commit(root);
  assert.equal((await checkPublication(root,{committed:true,base:sha})).status,'stamp-valid');
});
test('hook install is idempotent and preserves existing hook and custom hooksPath',async t=>{
  const {root}=await gitSource(t);assert.equal((await guardStatus(root)).status,'not-installed');assert.equal((await installGuard(root)).status,'installed');assert.equal((await installGuard(root)).status,'installed');
  const other=await gitSource(t);await put(other.root,'.git/hooks/pre-push','#!/bin/sh\necho custom\n');await assert.rejects(installGuard(other.root),/既存pre-push/);assert.match(await readFile(join(other.root,'.git/hooks/pre-push'),'utf8'),/custom/);
  const custom=await gitSource(t);git(custom.root,['config','--local','core.hooksPath','custom-hooks']);await assert.rejects(installGuard(custom.root),/core.hooksPath/);assert.equal(git(custom.root,['config','--local','--get','core.hooksPath']).stdout.trim(),'custom-hooks');
});
test('real local Git push passes stamped main, blocks stale main and still allows backup',async t=>{
  const {root,sha}=await gitSource(t),remote=await temp(t);git(remote,['init','--bare','-q']);git(root,['remote','add','origin',remote]);await installGuard(root);
  git(root,['push','origin','HEAD:main']);assert.equal(git(remote,['rev-parse','refs/heads/main']).stdout.trim(),sha);
  await put(root,'AGENTS.md','unstamped\n');commit(root);
  const failed=git(root,['push','origin','HEAD:main'],false);assert.notEqual(failed.status,0);assert.match(failed.stderr,/公開を停止/);assert.equal(git(remote,['rev-parse','refs/heads/main']).stdout.trim(),sha);
  git(root,['push','origin','HEAD:backup']);
  await stamp(root,'1.1.0');const next=commit(root);git(root,['push','origin','HEAD:main']);assert.equal(git(remote,['rev-parse','refs/heads/main']).stdout.trim(),next);
  assert.notEqual(git(root,['push','origin',':main'],false).status,0);
});
test('cache-free source and immutable payload update preserve product files and stop conflicts',async t=>{
  const root=await source(t),old=join(root,'.harness/releases/1.0.0');const original=await readFile(join(old,'manifest.json'));
  await put(root,'AGENTS.md','new instructions\n');const next=await stamp(root,'1.1.0');const clean=await temp(t);
  await cp(root,clean,{recursive:true,filter:path=>!path.includes(`${sep}.harness`)});
  for(const selected of [clean,join(root,next.path)]) {
    const target=await temp(t);await cp(join(old,'files'),target,{recursive:true});await put(target,'original-manifest.json',original.toString());
    // Registration consumes the genuine old manifest, not a snapshot of edited product files.
    await registerBaseline(target,{manifest:'original-manifest.json'});await put(target,'product.config.json',{name:'fixture-product'});
    const owned={'docs/product/spec.md':'案件定義','apps/app.ts':'案件コード','package.json':'案件依存','.env':'FAKE_FIXTURE_ONLY','work/sessions/product.md':'進行中の記録'};
    for(const [path,bytes] of Object.entries(owned)) await put(target,path,bytes);
    const plan=await planLocalUpdate(target,{source:selected,quiet:true});assert.equal(plan.canApply,true);await applyUpdate(target,{plan:plan.path,yes:true,quiet:true});assert.equal(await readFile(join(target,'AGENTS.md'),'utf8'),'new instructions\n');
    for(const [path,bytes] of Object.entries(owned)) assert.equal(await readFile(join(target,path),'utf8'),bytes,path);
    const second=await planLocalUpdate(target,{source:selected,quiet:true});assert.ok(second.contract.operations.every(op=>op.action==='keep'));
  }
  const conflict=await temp(t);await cp(join(old,'files'),conflict,{recursive:true});await put(conflict,'original-manifest.json',original.toString());await registerBaseline(conflict,{manifest:'original-manifest.json'});await put(conflict,'product.config.json',{name:'fixture'});await put(conflict,'AGENTS.md','案件独自policy');
  const blocked=await planLocalUpdate(conflict,{source:clean,quiet:true});assert.equal(blocked.canApply,false);await assert.rejects(applyUpdate(conflict,{plan:blocked.path,yes:true,quiet:true}),/conflicts/);assert.equal(await readFile(join(conflict,'AGENTS.md'),'utf8'),'案件独自policy');assert.deepEqual(await readFile(join(old,'manifest.json')),original);
});
test('ハーネスの公開は配る依頼の振り分けに無く、main への公開の依頼を Databricks の配備とも取り違えない。調べる依頼の明示は保つ',async t=>{
  // この試験は案件にも配る。ハーネスの公開の手順は開発元だけにあり（skill として配らない）、振り分けにも置かない。
  const fixture=await temp(t);await cp(join(repo,'harness'),join(fixture,'harness'),{recursive:true});await cp(join(repo,'vendor'),join(fixture,'vendor'),{recursive:true});
  const router=JSON.parse(await readFile(join(repo,'harness/router.json'),'utf8'));
  assert.ok(!router.routes.some(route=>route.id==='publish-harness'||route.skill==='publish-harness'),'振り分けに公開の route を置かない');
  for(const route of router.routes) assert.ok(await readFile(join(repo,'harness/skills',route.skill,'SKILL.md')).then(()=>true,()=>false),`${route.id} の skill ${route.skill} が配る skill にある`);
  const prompts=['mainにpushしてください','mainに反映してください','ハーネスの新版を公開してください'];
  for(const product of [false,true]) {
    if(product) await put(fixture,'product.config.json',{name:'fixture'});
    for(const prompt of prompts) {const id=(await resolveRoute(fixture,prompt)).id;assert.notEqual(id,'publish-harness',prompt);assert.notEqual(id,'release',`${prompt}: Databricks の配備と取り違えない`);}
    assert.equal((await resolveRoute(fixture,'mainへの公開を調べて',{intent:'investigate'})).id,'investigate');
    await assert.rejects(resolveRoute(fixture,'公開',{intent:'publish-harness'}),/Unknown --intent/);
  }
});
test('committed check refuses tracked maintainer work records other than work/.gitignore',async t=>{
  // 配布元の作業記録（work/）は2026-09-29から公開しない。git add -f などで追跡に戻った記録を送らない。
  const {root,sha}=await gitSource(t);
  await put(root,'work/.gitignore','*\n!.gitignore\n');commit(root);
  assert.equal((await checkPublication(root,{committed:true,base:sha})).status,'stamp-valid');
  await put(root,'work/sessions/20260929-記録.md','配布元の作業記録\n');git(root,['add','-f','work/sessions/20260929-記録.md']);
  git(root,['-c','user.name=Publication fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-qm','record slipped in']);
  await assert.rejects(checkPublication(root,{committed:true,base:sha}),/配布元の作業記録/);
  // 追跡を外せば通る（このPCのファイルは残る）。
  git(root,['rm','-q','--cached','work/sessions/20260929-記録.md']);commit(root);
  assert.equal((await checkPublication(root,{committed:true,base:sha})).status,'stamp-valid');
});
test('harness CI verifies the release only for main pushes and main PRs while every PR runs checks and tests',async()=>{
  // 配布版の検査は stamp と一致する main 宛てだけで行う。next など他の枝宛ての PR は stamp 前なのでこの段だけ飛ばし、harness:check と test:harness は走らせる。
  const text=(await readFile(join(repo,'.github/workflows/harness-ci.yml'),'utf8')).replace(/\r\n/g,'\n');
  const on=text.match(/^on:\n((?:(?: .*)?\n)*)/m)?.[1];assert.ok(on,'on: が無い');
  assert.match(on,/^  pull_request:$/m);assert.match(on,/^  push:\n    branches: \[main\]$/m);
  assert.equal(on.match(/branches:/g).length,1,'push の対象は main だけで、PR は枝で絞らない');
  assert.doesNotMatch(on,/^  pull_request:\n    /m,'pull_request は paths・branches・types などで絞らない');
  const job=text.match(/^jobs:\n([\s\S]*?)^    steps:$/m)?.[1];assert.ok(job,'jobs: から steps: までが読めない');
  assert.doesNotMatch(job,/^    if:/m,'job（conformance）には if: を付けない');
  const steps=new Map(text.split(/^      - name: /m).slice(1).map(block=>{const [name,...rest]=block.split('\n');return [name.trim(),rest.join('\n')];}));
  const verify=steps.get('Verify installable harness source release');assert.ok(verify,'配布版の検査の段が無い');
  assert.equal(verify.match(/^        if: (.+)$/m)?.[1],"${{ hashFiles('product.config.json') == '' && ((github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'pull_request' && github.base_ref == 'main')) }}");
  assert.doesNotMatch(verify,/continue-on-error/,'配布版の検査の失敗を見逃さない');
  assert.equal(verify.match(/^          PUBLICATION_BASE: (.+)$/m)?.[1],"${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || github.event.before }}",'比較元は PR の base SHA か push の before SHA');
  assert.ok(verify.includes('node tools/harness-publication.mjs check --committed --base "$PUBLICATION_BASE"'),'base 付きの検査が無い');
  assert.match(verify,/^ +node tools\/harness-publication\.mjs check --committed$/m,'初回 main（zero SHA）の検査が無い');
  for(const [name,command] of [['Check harness structure and generated agent assets','npm run harness:check'],['Test routing and safety hooks','npm run test:harness']]) {
    const step=steps.get(name);assert.ok(step,`${name} の段が無い`);
    assert.match(step,new RegExp(`^        run: ${command.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}$`,'m'));assert.doesNotMatch(step,/^        if:/m,`${name} はどの PR でも走る`);
  }
});
test('harness CI gives only the Windows job a longer time limit',async()=>{
  // Windows の job は試験の増加で 30 分を越えて打ち切られた。Windows の時間は課金が 2 倍なので、Windows だけ 75 分にし、他の OS は 30 分のまま。
  const text=(await readFile(join(repo,'.github/workflows/harness-ci.yml'),'utf8')).replace(/\r\n/g,'\n');
  const job=text.match(/^jobs:\n([\s\S]*?)^    steps:$/m)?.[1];assert.ok(job,'jobs: から steps: までが読めない');
  const limits=job.match(/^    timeout-minutes: .+$/gm)??[];
  assert.equal(limits.length,1,'job の timeout-minutes はちょうど 1 つ');
  assert.equal(limits[0],"    timeout-minutes: ${{ matrix.os == 'windows-latest' && 75 || 30 }}");
  assert.match(job,/^        os: \[ubuntu-latest, windows-latest, macos-latest\]$/m,'式が見る matrix.os の値と一致する');
  const steps=text.split(/^    steps:$/m)[1];assert.ok(steps,'steps: が読めない');
  assert.doesNotMatch(steps,/timeout-minutes/,'上限は job に 1 つだけ置き、段ごとの timeout-minutes で縮めない');
});
test('copilot setup steps only prepare the cloud agent environment within its time limit',async()=>{
  // 全回帰は Harness conformance で回す。copilot-setup-steps は cloud agent の環境の準備だけで、10 分の上限で全回帰を回すと打ち切られる。
  const text=(await readFile(join(repo,'.github/workflows/copilot-setup-steps.yml'),'utf8')).replace(/\r\n/g,'\n');
  const job=text.match(/^jobs:\n  ([^\s:]+):\n([\s\S]*?)^    steps:$/m);assert.ok(job,'jobs: の job が読めない');
  assert.equal(job[1],'copilot-setup-steps','GitHub が読む job 名は copilot-setup-steps に固定');
  const minutes=Number(job[2].match(/^    timeout-minutes: (\d+)$/m)?.[1]);
  assert.ok(Number.isInteger(minutes)&&minutes>=1&&minutes<=59,`timeout-minutes は 59 以下の整数（今: ${minutes}）`);
  assert.doesNotMatch(text,/test:harness/,'全回帰は copilot-setup-steps で回さない');
  assert.match(text,/^      - run: npm ci --ignore-scripts$/m,'依存の導入が無い');
  assert.match(text,/^      - run: npm run harness:check$/m,'harness:check が無い');
  // jobs の下は copilot-setup-steps の 1 つだけ。
  const jobs=text.match(/^jobs:\n((?:(?: .*)?\n)*)/m)?.[1];assert.ok(jobs,'jobs: が読めない');
  assert.deepEqual([...jobs.matchAll(/^  ([^\s#][^:]*):\s*$/gm)].map(m=>m[1]),['copilot-setup-steps'],'job は copilot-setup-steps の 1 つだけ');
  // run: の段は、版の確認・依存の導入・harness:check だけ。試験（node --test など）を足すと落ちる。
  const runs=[...text.matchAll(/^ *(?:- )?run:(.*)$/gm)].map(m=>m[1].trim());
  const allowed=[/^python -c "import sys; assert sys\.version_info\[:2\] == \(3, 12\), sys\.version; print\(sys\.version\)"$/,/^npm ci --ignore-scripts$/,/^npm run harness:check$/];
  for(const run of runs) assert.ok(allowed.some(re=>re.test(run)),`許していない run: の段がある: ${run}`);
  for(const re of allowed) assert.ok(runs.some(run=>re.test(run)),`run: の段が足りない: ${re}`);
  // cloud agent には Python 3.12 を用意する。
  const setupPython=text.split(/^      - /m).find(step=>/^(?:        )?uses: actions\/setup-python@/m.test(step));
  assert.ok(setupPython,'actions/setup-python の段が無い');
  assert.match(setupPython,/^          python-version: '3\.12'$/m,'python-version は 3.12');
});
