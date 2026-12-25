import './helpers/real-node-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { capturePolicyClosure, freshPolicyClosure } from '../tools/lib/project-policy.mjs';
import { policyFixture } from './fixtures/project-policy.mjs';

async function put(root,path,data) { await mkdir(dirname(join(root,path)),{recursive:true}); await writeFile(join(root,path),data); }
async function fixture(t) {
  const parent=await realpath(tmpdir()),root=await mkdtemp(join(parent,'harness-policy-'));
  t.after(async()=>{ assert.ok(root.startsWith(parent+sep)); assert.match(root.slice(parent.length+1),/^harness-policy-/); await rm(root,{recursive:true,force:true}); });
  await policyFixture(root); return root;
}
test('fixed policy inventory covers core and provider inputs, including optional additions and removals',async t=>{
  const root=await fixture(t),before=await freshPolicyClosure(root);
  for(const path of ['tools/helper.mjs','tools/lib/check.mjs','harness/skills/demo/SKILL.md','.claude/skills/demo/SKILL.md','.github/skills/demo/SKILL.md',
    '.claude/settings.json','.claude/rules/local.md','.github/hooks/harness.json','docs/product/standards/QUALITY.md','docs/harness/operations/RULE.md']) await put(root,path,'rule');
  const after=await freshPolicyClosure(root); assert.notDeepEqual(after,before);
  assert.equal(after.files.length,before.files.length+10);
  await rm(join(root,'.claude/settings.json')); const removed=await freshPolicyClosure(root);
  assert.notDeepEqual(removed,after); assert.ok(removed.absent.includes('.claude/settings.json'));
});
test('raw-byte changes invalidate even when UTF-8 decoding is identical',async t=>{
  const root=await fixture(t); await put(root,'tools/helper.mjs',Buffer.from([0xff])); const before=await freshPolicyClosure(root);
  await put(root,'tools/helper.mjs',Buffer.from([0xfe])); assert.notDeepEqual(await freshPolicyClosure(root),before);
});
test('work logs and application code are not policy inputs',async t=>{
  const root=await fixture(t),before=await freshPolicyClosure(root);
  await put(root,'work/tasks/T-1.md','progress'); await put(root,'apps/demo/src/Page.tsx','code');
  assert.deepEqual(await freshPolicyClosure(root),before);
});
for(const path of ['AGENTS.md','harness.config.json','tools/agent-hook.mjs','tools/harness.mjs'])
test('missing required policy blocks: '+path,async t=>{
  const root=await fixture(t); await rm(join(root,path)); await assert.rejects(freshPolicyClosure(root));
});
test('oversized policy fails instead of truncating',async t=>{
  const root=await fixture(t); await put(root,'tools/helper.mjs',Buffer.alloc(1024*1024+1)); await assert.rejects(freshPolicyClosure(root),/byte limit/);
});
test('policy file count is bounded',async t=>{
  const root=await fixture(t); await mkdir(join(root,'harness/evals'),{recursive:true});
  for(let n=0;n<1025;n++) await writeFile(join(root,`harness/evals/${n}.json`),'{}');
  await assert.rejects(freshPolicyClosure(root),/file count/);
});
test('total raw bytes are bounded',async t=>{
  const root=await fixture(t); for(let n=0;n<17;n++) await put(root,`harness/evals/${n}.json`,Buffer.alloc(1024*1024));
  await assert.rejects(freshPolicyClosure(root),/total byte/);
});
test('directory depth is bounded',async t=>{
  const root=await fixture(t); await put(root,'harness/evals/'+Array(17).fill('d').join('/')+'/rule.md','rule');
  await assert.rejects(freshPolicyClosure(root),/depth limit/);
});
test('provider directory junction is not followed',async t=>{
  const root=await fixture(t); await mkdir(join(root,'outside')); await put(root,'outside/policy.md','rule'); await mkdir(join(root,'.claude'));
  try { await symlink(join(root,'outside'),join(root,'.claude/rules'),process.platform==='win32'?'junction':'dir'); }
  catch(e) { if(['EPERM','EACCES'].includes(e.code)) {t.skip('symlink privilege unavailable');return;} throw e; }
  await assert.rejects(freshPolicyClosure(root),/links/);
});
test('missing optional child behind a junction is not treated as absent',async t=>{
  const root=await fixture(t); await mkdir(join(root,'outside'));
  try { await symlink(join(root,'outside'),join(root,'.claude'),process.platform==='win32'?'junction':'dir'); }
  catch(e) { if(['EPERM','EACCES'].includes(e.code)) {t.skip('symlink privilege unavailable');return;} throw e; }
  await assert.rejects(freshPolicyClosure(root),/links/);
});
test('changing installed input between uncached scans is rejected',async t=>{
  const root=await fixture(t);
  const run=spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/project-policy-race.mjs',import.meta.url)),root],{encoding:'utf8'});
  assert.equal(run.status,0,run.stderr); const result=JSON.parse(run.stdout);
  assert.equal(result.injected,true); assert.equal(result.rejected,true);
});
test('actual source closure can be scanned with measured bounded cost',async t=>{
  const root=fileURLToPath(new URL('../',import.meta.url)),start=performance.now(),closure=await capturePolicyClosure(root);
  const bytes=closure.files.reduce((n,f)=>n+f.bytes,0); assert.ok(closure.files.some(f=>f.path==='tools/lib/project-policy.mjs'));
  t.diagnostic(JSON.stringify({files:closure.files.length,bytes,milliseconds:Math.round(performance.now()-start),note:'read-only source measurement, not a latency SLA'}));
});
