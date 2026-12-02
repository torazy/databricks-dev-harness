import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { checkIntegration, FLOW_CHECKS } from '../tools/lib/integration-contract.mjs';
import { digest } from '../tools/lib/delivery-assurance.mjs';
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
async function fixture(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, 'harness-integration-'));
  t.after(async () => { assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-integration-/); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  await writeFile(join(root, 'work/evidence/result.md'), 'Synthetic evidence, NOT a real DB execution.');
  return root;
}
function contract() {
  const evidence = { path: 'work/evidence/result.md', sha256: digest('Synthetic evidence, NOT a real DB execution.') };
  const c = { schemaVersion: 1, session: 'S-1', stage: 'integration', producer: { actor: 'implementer', context: 'first' },
    features: [{ id: 'FN-01', consumer: 'ui', writes: true, backend: 'local-persistent',
      checks: [...FLOW_CHECKS, 'write', 'persisted-readback'].map(id => ({ id, status: 'pass', reason: '合成fixtureによる契約試験', evidence: [evidence] })) }],
    isolation: { testTarget: 'test-db:8100', previewTarget: 'preview-db:8101', processOwnership: 'fixture専用process', dataOwnership: 'fixture専用DB', evidence }, reviews: [] };
  const { reviews, ...basis } = c;
  c.reviews = [{ actor: 'verifier', context: 'second', independent: true, status: 'pass', reviewedSha256: digest(JSON.stringify(basis)), features: ['FN-01'], evidence }];
  return c;
}
async function check(root, c, options) {
  await writeFile(join(root, 'work/contract.json'), JSON.stringify(c));
  return checkIntegration(root, 'work/contract.json', options);
}
test('synthetic integrated contract checks declared evidence but never certifies live execution', async t => {
  const root = await fixture(t), c = contract();
  const result = await check(root, c, { requireIntegrated: true });
  assert.equal(result.valid, true); assert.equal(result.certifiesLiveExecution, false);
});
test('mock template is usable in layout but cannot complete an integration task', async t => {
  const root = await fixture(t), c = JSON.parse(await readFile(join(repository, 'harness/templates/integration-contract.json'), 'utf8'));
  assert.equal((await check(root, c)).valid, true);
  assert.equal((await check(root, c, { requireIntegrated: true })).valid, false);
});
for (const [name, mutate] of [
  ['missing write API', c => c.features[0].checks = c.features[0].checks.filter(r => r.id !== 'consumer-call')],
  ['save without persistent readback', c => c.features[0].checks = c.features[0].checks.filter(r => r.id !== 'persisted-readback')],
  ['fixture fallback', c => c.features[0].checks.find(r => r.id === 'no-fixture-fallback').status = 'fail'],
  ['not-run', c => c.features[0].checks[0].status = 'not-run'],
  ['fake backend', c => c.features[0].backend = 'fixture'],
  ['shared DB/preview', c => c.isolation.testTarget = c.isolation.previewTarget],
  ['self review', c => c.reviews[0].context = 'first'],
  ['missing review', c => c.reviews = []],
  ['unhashed result', c => c.features[0].checks[0].evidence = []],
  ['partial review', c => c.reviews[0].features = []],
]) test(name + ' refuses integrated claim', async t => {
  const root = await fixture(t), c = contract(); mutate(c);
  assert.equal((await check(root, c, { requireIntegrated: true })).valid, false);
});
test('API/job callers do not require a UI; changed evidence invalidates proof', async t => {
  const root = await fixture(t), c = contract(); c.features[0].consumer = 'api';
  const { reviews, ...basis } = c; c.reviews[0].reviewedSha256 = digest(JSON.stringify(basis));
  assert.equal((await check(root, c)).valid, true);
  await writeFile(join(root, 'work/evidence/result.md'), 'changed');
  assert.equal((await check(root, c)).valid, false);
});
