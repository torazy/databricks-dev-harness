import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { hashArtifacts } from '../tools/lib/artifact-hashes.mjs';
import { digest } from '../tools/lib/delivery-assurance.mjs';

async function fixture(t) {
  const base=await realpath(tmpdir()),root=await mkdtemp(join(base,'harness-hash-read-'));
  t.after(async()=>{assert.ok(root.startsWith(base+sep));assert.match(root.slice(base.length+1),/^harness-hash-read-/);await rm(root,{recursive:true,force:true});});
  await mkdir(join(root,'work'));
  await writeFile(join(root,'work/review.md'),'独立した根拠文書。');
  return root;
}
test('artifact hashing returns only digests and does not create control or approval records',async t=>{
  const root=await fixture(t),before=await readdir(root,{recursive:true});
  const result=await hashArtifacts(root,['work/review.md']);
  assert.deepEqual(result,{artifacts:[{path:'work/review.md',sha256:digest(await readFile(join(root,'work/review.md')))}],executionAuthorized:false,certifiesReview:false});
  assert.deepEqual(await readdir(root,{recursive:true}),before);
  assert.equal(await readFile(join(root,'work/review.md'),'utf8'),'独立した根拠文書。');
});
for(const [name,paths] of [
  ['missing',[]],['flag value',[true]],['too many',Array.from({length:65},(_,i)=>`work/${i}.md`)],
  ['duplicates',['work/review.md','work/review.md']],['case aliases',['work/review.md','work/REVIEW.md']],
  ['escape',['../outside.md']],['absolute',['/etc/passwd']],['windows absolute',['C:/outside.md']],
  ['backslash',['work\\review.md']],['hidden',['.env']],['hidden ancestor',['.harness/runtime.json']],
  ['directory',['work']],['absent',['work/missing.md']],
]) test('artifact hashing rejects '+name,async t=>{await assert.rejects(hashArtifacts(await fixture(t),paths));});
test('artifact hashing enforces empty, per-file and aggregate byte limits',async t=>{
  const root=await fixture(t);
  await writeFile(join(root,'work/empty.md'),'');await assert.rejects(hashArtifacts(root,['work/empty.md']),/byte limit/);
  await writeFile(join(root,'work/large.md'),Buffer.alloc(1024*1024+1,65));await assert.rejects(hashArtifacts(root,['work/large.md']),/byte limit/);
  const paths=[];for(let i=0;i<17;i++){paths.push(`work/part-${i}.md`);await writeFile(join(root,paths.at(-1)),Buffer.alloc(1024*1024,65));}
  await assert.rejects(hashArtifacts(root,paths),/byte budget/);
});
test('artifact hashing refuses a linked ancestor even inside the repository',async t=>{
  const root=await fixture(t);
  await symlink(join(root,'work'),join(root,'linked'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(hashArtifacts(root,['linked/review.md']),/link/);
});
