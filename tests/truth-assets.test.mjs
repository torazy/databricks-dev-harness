import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,realpath,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve,sep} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test,{describe,before,after} from 'node:test';
import {freshTemplateFixture} from './helpers/initialization.mjs';
import {planScaffold,applyScaffold} from '../tools/lib/scaffold.mjs';

const repository=resolve(dirname(fileURLToPath(import.meta.url)),'..');
async function temporaryProject(){
  const base=await realpath(tmpdir()),parent=await mkdtemp(join(base,'truth-assets-'));
  return {root:join(parent,'project'),async remove(){assert.ok(parent.startsWith(base+sep));await rm(parent,{recursive:true,force:true});}};
}
async function fixture(t){
  const project=await temporaryProject(),root=project.root;
  t.after(()=>project.remove());
  await mkdir(join(root,'harness'),{recursive:true});await writeFile(join(root,'harness/toolchain.lock.json'),'{"appkitTemplateVersion":"v0.69.1"}');
  return root;
}
// 全回帰と並行の負荷で setup 1 回が 45 秒前後かかり、60 秒で切れた実例もあるので、更新の試験と同じ 300 秒にする。
const CLI_TIMEOUT_MS=300_000;
const cli=(root,...args)=>{const started=Date.now(),r=spawnSync(process.execPath,['tools/harness.mjs',...args],{cwd:root,encoding:'utf8',timeout:CLI_TIMEOUT_MS});r.elapsedMs=Date.now()-started;return r;};
function describeRun(r){
  const timedOut=r.error?.code==='ETIMEDOUT';
  return [
    timedOut?`時間切れ: 子プロセスが上限 ${CLI_TIMEOUT_MS}ms の内に終わらず止められた`:'',
    `status=${r.status} signal=${r.signal} error=${r.error?.code??'none'} 経過=${r.elapsedMs}ms`,
    `${r.stderr??''}${r.stdout??''}`
  ].filter(Boolean).join('\n');
}

describe('雛形と 1 回目の setup を共有する（読むだけの試験が先、手を加える試験が後）',()=>{
  // 準備の失敗は before で投げずに残し、各試験の assertPrepared で落とす（before で投げると試験は fail でなく cancelled になり、理由が試験の側に出ない）。
  let project,root,firstSetup,prepareError;
  before(async()=>{
    try{
      project=await temporaryProject();root=project.root;
      await freshTemplateFixture(repository,root);
      firstSetup=cli(root,'setup','--project-name','test','--skip-agent-skills');
    }catch(error){prepareError=error;}
  });
  after(async()=>{if(project)await project.remove();});
  function assertPrepared(){
    if(prepareError)throw new Error('共有の準備（雛形の作成と 1 回目の setup）が失敗: '+prepareError.message,{cause:prepareError});
    assert.equal(firstSetup.status,0,'共有の準備の 1 回目の setup が失敗:\n'+describeRun(firstSetup));
  }
  test('generated provider skill preserves existing Apps database resource type',async()=>{
    assertPrepared();
    for(const provider of ['.claude','.github']){
      const content=await readFile(join(root,provider,'skills/databricks-lakebase/SKILL.md'),'utf8');
      assert.doesNotMatch(content,/migrate to the `postgres` resource key/);
      assert.match(content,/HARNESS CORRECTION/);
      assert.match(content,/既存.*database/);
    }
  });
  test('re-setup refuses unknown skills in either provider before modifying either tree',async()=>{
    assertPrepared();
    const first=join(root,'.claude/skills/orchestrate-work/SKILL.md'),old=await readFile(first);
    const custom=join(root,'.github/skills/project-only/SKILL.md');await mkdir(dirname(custom),{recursive:true});await writeFile(custom,'# Synthetic custom instruction\n');
    const r=cli(root,'setup','--project-name','test','--skip-agent-skills');
    assert.ok(!r.error,describeRun(r));assert.notEqual(r.status,0,describeRun(r));assert.match(r.stderr+r.stdout,/unknown|独自|unmanaged/i,describeRun(r));
    assert.equal(await readFile(custom,'utf8'),'# Synthetic custom instruction\n');assert.deepEqual(await readFile(first),old);
  });
});
test('generated SQL embeds exactly the canonical metric YAML',async t=>{
  const root=await fixture(t),noExternal={run(){throw Error('no external execution');}};
  const plan=await planScaffold(root,{kind:'metric-view',name:'sales',description:'Profit $$ USD',source_table:'dev.test.orders',dimension:['地域$$=region'],measure:['Revenue$$=SUM(amount)']},noExternal);
  await applyScaffold(root,{plan:'work/scaffolds/'+plan.id+'.json',yes:true},noExternal);
  const yaml=await readFile(join(root,'src/metrics/sales.metric.yml'),'utf8');
  const sql=await readFile(join(root,'src/metrics/sales.draft.sql'),'utf8');
  assert.equal(sql.split('$$')[1],'\n'+yaml);assert.match(sql,/DRAFT ONLY/);
  assert.equal(sql.split('$$').length,3);
  assert.equal(JSON.parse(yaml.split('\n').find(l=>l.startsWith('comment: ')).slice(9)),'Profit $$ USD');
});
