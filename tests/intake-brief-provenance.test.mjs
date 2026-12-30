// 展開が依頼の記録に残す印（道具が「全体に関わること」の文書を最初に作った展開）の試験。
// 一時の案件で行う。会話の記録は合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { readAnswerImportRecordText } from '../tools/lib/requirements-views.mjs';
import { createThroughBrief } from './helpers/intake-human.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

async function project(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-brief-provenance-'));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: '売上の訂正' }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
const saved = async (root, id) => JSON.parse(await readFile(join(root, 'docs/product/intake', id, 'intake.json'), 'utf8'));
const isOverall = path => /(^|\/)02-[^/]+\.md$/.test(path);

test('展開: 道具が「全体に関わること」の文書を作った依頼の記録に印が付き、取り込みの記録を読む口がその印を渡す', async t => {
  const root = await project(t);
  const manifest = await createThroughBrief(root, { title: '売上の訂正', summary: '売上の訂正のアプリを作りたい。', workload: ['api'], tier: '2' });
  assert.ok(manifest.createdDocuments.some(isOverall), '材料の確かめ: 02 の文書を作った');
  assert.equal((await saved(root, manifest.id)).heavyProvenance, true);
  assert.equal(JSON.parse(await readAnswerImportRecordText(join(root, 'docs/product/requirements'))).heavyProvenance, true);
});

test('展開: 2 件目からの依頼（「全体に関わること」の文書が前からある）の記録には、印を付けない', async t => {
  const root = await project(t);
  const first = await createThroughBrief(root, { title: '売上の訂正', summary: '売上の訂正のアプリを作りたい。', workload: ['api'], tier: '2' });
  const second = await createThroughBrief(root, { title: '訂正の履歴の一覧', summary: '訂正の履歴を一覧で見たい。', workload: ['api'], tier: '2' });
  assert.equal(second.createdDocuments.some(isOverall), false, '材料の確かめ: 2 件目は 02 の文書を作らない');
  assert.equal('heavyProvenance' in await saved(root, second.id), false);
  assert.equal((await saved(root, first.id)).heavyProvenance, true, '1 件目の印は残る');
});
