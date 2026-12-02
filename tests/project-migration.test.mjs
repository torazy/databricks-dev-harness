import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,realpath,mkdir,writeFile,readFile,rm,symlink } from 'node:fs/promises';
import { join,dirname,sep } from 'node:path';
import { tmpdir } from 'node:os';
import { indexedProject } from '../tools/lib/project-presence.mjs';
import { initializeProject,migrationStatus,migrationState } from '../tools/lib/project-migration.mjs';
import { digest } from '../tools/lib/delivery-assurance.mjs';
import { productEditDenial } from '../tools/lib/edit-records.mjs';
import { workState,renderWorkState } from '../tools/lib/work-state.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
async function fixture(t){
  const base=await realpath(tmpdir()),root=await mkdtemp(join(base,'harness-migration-'));
  t.after(async()=>{assert.ok(root.startsWith(base+sep)&&root.slice(base.length+1).startsWith('harness-migration-'));await rm(root,{recursive:true,force:true});});
  const put=async(p,c)=>{await mkdir(dirname(join(root,p)),{recursive:true});await writeFile(join(root,p),typeof c==='string'?c:JSON.stringify(c));};
  return {root,put};
}
test('全体の索引が無い既存プロジェクトも、索引作成を待たずに編集できる（索引は任意）',async t=>{
  const f=await fixture(t);await f.put('product.config.json',{name:'old-product'});
  assert.equal(await indexedProject(f.root),true);
  assert.equal(await productEditDenial(f.root,'write',['apps/demo/src/main.ts']),null);
  const rendered=renderWorkState(await workState(f.root));
  assert.match(rendered,/全体の索引: 未作成（任意/);
});
async function candidate(f){
  const roles={requirements:'REQ-01',architecture:'ARC-01',functions:'FN-01'};
  for(const [role,id]of Object.entries(roles))await f.put(`docs/product/${role}.md`,`<!-- harness:item ${id} -->\n${id} 合成の現仕様`);
  const index={schemaVersion:1,projectId:'old-product',workloads:['rich-app'],documents:['requirements','architecture','functions','ui','data','interfaces','environments','runbooks','decisions','knowledge'].map(role=>({role,path:roles[role]?`docs/product/${role}.md`:null,reason:roles[role]?'':'合成案件の対象外'})),releases:[{id:'dev',featureIds:['FN-01']}],relations:[],taskLinks:[]};
  await f.put('work/candidate.json',index);return digest(await readFile(join(f.root,'work/candidate.json')));
}
test('initialize adds only a draft index and leaves project artifacts unchanged',async t=>{
  const f=await fixture(t);await f.put('product.config.json',{name:'old-product'});const hash=await candidate(f);
  await f.put('work/evidence/old.json',{accepted:'old receipt kept as-is'});
  const before=await migrationStatus(f.root);assert.equal(before.status,'legacy-unverified');
  const receipt=await readFile(join(f.root,'work/evidence/old.json'),'utf8');
  const result=await initializeProject(f.root,{index:'work/candidate.json',expected_hash:hash});assert.equal(result.executionAuthorized,false);assert.equal(result.status,'index-created-needs-review');
  for(const file of before.files)assert.equal(digest(await readFile(join(f.root,file.path))),file.sha256);
  assert.equal(await readFile(join(f.root,'work/evidence/old.json'),'utf8'),receipt);
  assert.equal(digest(await readFile(join(f.root,'work/project.json'))),hash);
  await assert.rejects(initializeProject(f.root,{index:'work/candidate.json',expected_hash:hash}),/already exists/);
  assert.equal((await migrationState(f.root)).status,'index-present-review-not-assessed');
});
test('wrong hash and invalid candidate do not create an index',async t=>{
  const f=await fixture(t);const hash=await candidate(f);
  await assert.rejects(initializeProject(f.root,{index:'work/candidate.json',expected_hash:'0'.repeat(64)}),/hash changed/);
  await f.put('work/candidate.json',{});
  await assert.rejects(initializeProject(f.root,{index:'work/candidate.json',expected_hash:digest('{}')}),/project|field/i);
  await assert.rejects(readFile(join(f.root,'work/project.json')),/ENOENT/);
});
test('索引作成の案内は任意の手順として表示し、文書の編集も妨げない',async t=>{
  const f=await fixture(t);await f.put('product.config.json',{name:'old-product'});
  assert.equal(await productEditDenial(f.root,'write',['docs/product/functions.md']),null);
  assert.match(await productEditDenial(f.root,'write',['work/project-state/current.json']),/直接編集できません/);
  const state=await workState(f.root);assert.equal(state.projectControl.status,'legacy-unverified');assert.match(renderWorkState(state),/project migration-status/);
});
for(const mode of ['destination','candidate','write'])test('initialize preserves existing bytes on injected '+mode+' failure',async t=>{
  const f=await fixture(t),hash=await candidate(f);
  await f.put('work/evidence/old.json','unchanged previous receipt');
  const result=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('./fixtures/project-migration-race.mjs',import.meta.url)),f.root,hash,mode],{encoding:'utf8'}));
  assert.equal(result.injected,true);assert.equal(result.accepted,false);
  if(mode==='destination')assert.equal(await readFile(join(f.root,'work/project.json'),'utf8'),'concurrent writer bytes');
  else await assert.rejects(readFile(join(f.root,'work/project.json')),/ENOENT/);
  assert.equal(await readFile(join(f.root,'work/evidence/old.json'),'utf8'),'unchanged previous receipt');
});
for(const path of ['docs','work','docs/product'])test('migration inventory refuses empty junction at '+path,async t=>{
  const f=await fixture(t);await f.put('product.config.json',{name:'test'});
  await mkdir(join(f.root,'outside','product','private-empty-folder'),{recursive:true});
  await mkdir(dirname(join(f.root,path)),{recursive:true});
  await symlink(join(f.root,'outside'),join(f.root,path),process.platform==='win32'?'junction':'dir');
  await assert.rejects(migrationStatus(f.root),/links are forbidden/);
});
