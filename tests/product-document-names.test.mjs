// 製品の文書の名前: 設計書・テスト仕様書・知見の名前を、人が読んで中身が分かる名前にする。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { createIntake } from '../tools/lib/intake.mjs';
import { draftTestSpec } from '../tools/lib/test-spec.mjs';
import { addKnowledge } from '../tools/lib/memory.mjs';
import { parseFrontmatter } from '../tools/lib/shared.mjs';
import { buildProjectBootstrap, BOOTSTRAP_PATH } from '../tools/lib/project-creation.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

async function fixture(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, 'harness-doc-names-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-doc-names-/);
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  return root;
}
async function put(root, path, text) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}
// フォルダーの下のファイルの一覧（無ければ空）。
async function files(root, directory) {
  try { return (await readdir(join(root, directory), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => relative(root, join(entry.parentPath ?? entry.path, entry.name)).replaceAll('\\', '/')).sort(); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
const productFiles = async root => [...await files(root, 'docs/product'), ...await files(root, 'work/plans'), ...await files(root, 'work/sessions')];
const intake = (root, extra) => createIntake(root, { summary: '合成受付。実資源へのアクセスはしない。', workload: ['api'], ...extra });
const TIMESTAMP = /\d{8}-\d{6}|\d{8}T\d{6}/;

test('日本語の題名に英数字だけの --name を渡すと、文書を 1 つも作らずに止まる', async t => {
  const root = await fixture(t);
  for (const name of ['orders-api', 'juchu', 'ＡＰＩ', 'sales_2026']) {
    await assert.rejects(intake(root, { title: '受注API', name }), /題名が日本語のため、--name にも日本語の業務名[\s\S]*英字やローマ字の名前（例: orders-api）は文書の名前になるため使えません/, name);
  }
  assert.deepEqual(await productFiles(root), []);
});

test('--name を省いた日本語の題名は、日時の付かない「<機能名>-<種類>.md」で作る', async t => {
  const root = await fixture(t);
  const m = await intake(root, { title: '受注API' });
  assert.equal(m.artifacts.requirementPath, 'docs/product/requirements/受注API-要件定義.md');
  assert.equal(m.artifacts.functionsPath, 'docs/product/functions/受注API-機能設計.md');
  assert.equal(m.artifacts.testsPath, 'docs/product/tests/受注API-テスト仕様.md');
  assert.equal(m.artifacts.planPath, 'work/plans/受注API-実行計画.md');
  for (const path of m.createdDocuments) assert.doesNotMatch(path.split('/').pop(), TIMESTAMP, path);
  // 日時が付くのは道具の依頼記録（intake/）と作業記録だけ。
  for (const path of await files(root, 'docs/product')) if (!path.startsWith('docs/product/intake/')) assert.doesNotMatch(path, TIMESTAMP, path);
});

test('日本語の --name は通り、英数字だけの題名と英数字の --name は今までどおり通る', async t => {
  const root = await fixture(t);
  const japanese = await intake(root, { title: '受注の登録と訂正', name: '受注API' });
  assert.equal(japanese.artifacts.requirementPath, 'docs/product/requirements/受注API-要件定義.md');
  const ascii = await intake(root, { title: 'Orders API', name: 'orders-api' });
  assert.equal(ascii.artifacts.requirementPath, 'docs/product/requirements/orders-api-要件定義.md');
});

test('48 文字を超える名前のエラーは、日本語の短い業務名を案内する', async t => {
  const root = await fixture(t);
  await assert.rejects(intake(root, { title: '受注', name: '受注'.repeat(25) }), /日本語の短い業務名/);
  assert.deepEqual(await productFiles(root), []);
});

test('testspec draft は英数字だけの --feature を、要件定義のファイル名と同じ時だけ受け付ける', async t => {
  const root = await fixture(t);
  await put(root, 'tests/orders.test.mjs', "test('受注を登録できる', () => {});\n");
  const requirement = '- AC-01: 受注を登録できる。\n';
  await put(root, 'docs/product/requirements/受注-要件定義.md', requirement);
  await put(root, 'docs/product/requirements/orders-要件定義.md', requirement);
  const before = await files(root, 'docs/product');
  // 要件定義の名前と違う英字の機能名は、仕様書を作らずに止める。
  for (const feature of ['orders', 'juchu']) {
    await assert.rejects(draftTestSpec(root, { feature, requirement: 'docs/product/requirements/受注-要件定義.md', fromTests: ['tests'] }), /--feature には日本語の業務名[\s\S]*要件定義のファイル名の機能名/, feature);
  }
  await assert.rejects(draftTestSpec(root, { feature: 'Orders', requirement: 'docs/product/requirements/orders-要件定義.md', fromTests: ['tests'] }), /--feature/);
  assert.deepEqual(await files(root, 'docs/product'), before);
  // 旧案件の互換: 要件定義が「orders-要件定義.md」なら、同じ名前の英字の機能名で作る。
  const legacy = await draftTestSpec(root, { feature: 'orders', requirement: 'docs/product/requirements/orders-要件定義.md', fromTests: ['tests'] });
  assert.equal(legacy.path, 'docs/product/tests/orders-テスト仕様.md');
  // 日本語の機能名は今までどおり。
  const japanese = await draftTestSpec(root, { feature: '受注', requirement: 'docs/product/requirements/受注-要件定義.md', fromTests: ['tests'] });
  assert.equal(japanese.path, 'docs/product/tests/受注-テスト仕様.md');
});

const knowledge = { body: '開発用のプロファイルを使う。', source: 'https://docs.databricks.com/aws/en/dev-tools/cli/profiles', confidence: 'high', applies_to: 'ローカルの開発だけ', kind: 'pattern', review_after: '2027-01-15' };

test('knowledge add は日時の無い「<題>.md」を作り、同じ題の 2 回目は -2 を付け、索引はそれぞれを指す', async t => {
  const root = await fixture(t);
  const first = await addKnowledge(root, { ...knowledge, title: 'Warehouse の接続先' });
  assert.equal(relative(root, first.path).replaceAll('\\', '/'), 'docs/product/knowledge/Warehouse-の接続先.md');
  // 日時は名前ではなく front matter の recorded_at に残る。
  assert.match(parseFrontmatter(await readFile(first.path, 'utf8')).recorded_at, /^\d{4}-\d{2}-\d{2}T/);
  // 大文字小文字だけが違う題も同じ名前として扱い、上書きしない。
  const second = await addKnowledge(root, { ...knowledge, title: 'warehouse の接続先', body: '2 件目の本文。' });
  assert.equal(relative(root, second.path).replaceAll('\\', '/'), 'docs/product/knowledge/warehouse-の接続先-2.md');
  assert.match(await readFile(first.path, 'utf8'), /開発用のプロファイルを使う。/);
  const index = await readFile(join(root, 'docs/product/knowledge/INDEX.md'), 'utf8');
  assert.match(index, /\[Warehouse の接続先\]\(Warehouse-の接続先\.md\)/);
  assert.match(index, /\[warehouse の接続先\]\(warehouse-の接続先-2\.md\)/);
});

test('supersedes で同じ題を付けても前の文書を上書きせず、置き換えの印を残す', async t => {
  const root = await fixture(t);
  const prior = await addKnowledge(root, { ...knowledge, title: '接続の決まり' });
  const supersedes = relative(root, prior.path).replaceAll('\\', '/');
  const current = await addKnowledge(root, { ...knowledge, title: '接続の決まり', body: '新しい決まり。', supersedes });
  assert.equal(relative(root, current.path).replaceAll('\\', '/'), 'docs/product/knowledge/接続の決まり-2.md');
  const old = await readFile(prior.path, 'utf8');
  assert.equal(parseFrontmatter(old).status, 'superseded');
  assert.equal(parseFrontmatter(old).superseded_by, 'docs/product/knowledge/接続の決まり-2.md');
  assert.match(old, /開発用のプロファイルを使う。/);
  assert.equal(parseFrontmatter(await readFile(current.path, 'utf8')).supersedes, supersedes);
});

test('知見の名前は記号を「-」にし、60 文字までにし、予約名・索引・空の題を避ける', async t => {
  const root = await fixture(t);
  const name = async title => relative(join(root, 'docs/product/knowledge'), (await addKnowledge(root, { ...knowledge, title })).path).replaceAll('\\', '/');
  assert.equal(await name('売上/在庫: の「決まり」'), '売上-在庫-の-決まり.md');
  assert.equal(await name('ＡＰＩの上限'), 'APIの上限.md');
  assert.equal(await name('あ'.repeat(70)), `${'あ'.repeat(60)}.md`);
  assert.equal(await name('CON'), 'CON-知見.md');
  assert.equal(await name('index'), 'index-知見.md');
  assert.equal(await name('!!!'), '知見.md');
  assert.match(await readFile(join(root, 'docs/product/knowledge/INDEX.md'), 'utf8'), /^# product knowledge\n/);
});

test('新しい案件の docs/product/README.md に文書の名前の決まりがあり、配布の bootstrap と同じ文面', async t => {
  // bootstrap はハーネス本体でだけ作れる。案件では既存の README を書き換えないので確かめない。
  try { await readFile(join(repository, 'product.config.json')); t.skip('案件では新しい案件の bootstrap を確かめない'); return; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const built = (await buildProjectBootstrap(repository)).files['docs/product/README.md'];
  for (const phrase of ['`<役割>/<ID>-<題>.md`', '`tests/REQ-NN-<題>-テスト仕様.md`', '依頼のたびには作らず', '`<役割>/<機能名>-<種類>.md`','`ui/売上訂正-画面設計.md`', '`<種類>.md`', '`architecture/全体設計.md`', '日本語の業務名', '日時・ID・英字の略称を付けません', '`intake/` の日時付きのフォルダーは道具の依頼記録で、設計書ではありません']) {
    assert.ok(built.includes(phrase), phrase);
  }
  const shipped = JSON.parse(await readFile(join(repository, BOOTSTRAP_PATH), 'utf8')).files['docs/product/README.md'];
  assert.equal(shipped, built);
});
