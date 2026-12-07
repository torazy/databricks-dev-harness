// 試作の画面へのリンクの記録（tools/lib/requirements-prototype.mjs と CLI の requirements prototype set・clear・show）の試験。
// 材料は tests/fixtures/requirements-v3/（架空の商品管理アプリの正本の組）を一時のフォルダーに写して使う。材料は書き換えない。
// ネットワークにも Databricks にも接続しない（URL は文字として確かめるだけで、開かない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exists } from '../tools/lib/shared.mjs';
import { PROTOTYPE_LINKS_PATH, PROTOTYPE_URL_MAX_LENGTH, prototypeScreens, prototypeUrlProblem, readPrototypeLinks, setPrototypeLink } from '../tools/lib/requirements-prototype.mjs';
import { readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { renderAnswerPageData, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { BOOTSTRAP_PATH } from '../tools/lib/project-creation.mjs';
import { ACCEPTED_PROTOTYPE_URLS, PROTOTYPE_URL_LIMIT, REFUSED_PROTOTYPE_URLS } from './helpers/prototype-urls.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');
const SET = 'docs/product/requirements';
const temporaryBase = await realpath(tmpdir());

async function scratch(t, prefix) {
  const root = await mkdtemp(join(temporaryBase, prefix));
  t.after(async () => { assert.ok(root.startsWith(`${temporaryBase}${sep}`)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return root;
}
// 形 3 の案件（材料の正本の組と表示）。tools が要る時は CLI を子のプロセスで呼べるよう tools・harness・package.json を写す。
async function format3Project(t, { tools = false } = {}) {
  const root = await scratch(t, 'harness-prototype-');
  await cp(FIXTURES, join(root, SET), { recursive: true });
  if (tools) for (const path of ['tools', 'harness', 'package.json']) await cp(join(repository, path), join(root, path), { recursive: true });
  await writeRequirementViews(join(root, SET), { tier: 3 });
  return root;
}
const cli = root => (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'requirements', 'prototype', ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
const readRecord = async root => ((await exists(join(root, PROTOTYPE_LINKS_PATH))) ? readFile(join(root, PROTOTYPE_LINKS_PATH), 'utf8') : null);
async function snapshot(root, relative) {
  const found = {};
  const walk = async path => {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else found[child] = (await readFile(join(root, child))).toString('base64');
    }
  };
  await walk(relative);
  return found;
}

// 断る形ごとの URL（AC-1 の断る形を 1 件以上ずつ）と通す URL。board の頁の JS の試験と同じ例を使う。
const REFUSED = REFUSED_PROTOTYPE_URLS;
const ACCEPTED = ACCEPTED_PROTOTYPE_URLS;
assert.equal(PROTOTYPE_URL_LIMIT, PROTOTYPE_URL_MAX_LENGTH);

test('URL の規則: http・https で host が localhost・127.0.0.1・[::1] の物だけを通し、ほかの host・scheme・利用者名・?・#・2,048 字超を断る（理由に URL の中身を入れない）', () => {
  for (const url of ACCEPTED) assert.equal(prototypeUrlProblem(url), null, url);
  assert.equal(ACCEPTED.at(-1).length, PROTOTYPE_URL_MAX_LENGTH, '2,048 字ちょうどは通す');
  for (const [label, url] of REFUSED) {
    const problem = prototypeUrlProblem(url);
    assert.equal(typeof problem, 'string', `${label}: ${url}`);
    for (const secret of ['abc', 'pass', 'example.com', 'alert']) assert.equal(problem.includes(secret), false, `${label}: 理由に URL の中身を入れない`);
  }
  for (const value of [undefined, null, 1, '', ['http://localhost/']]) assert.equal(typeof prototypeUrlProblem(value), 'string', String(value));
});

test('画面: 正本の「機能と画面」の画面 ID と名前を引く（機能 FN は画面ではない）', async () => {
  const screens = prototypeScreens(await readRequirementSources(FIXTURES));
  assert.equal(screens.get('UI-01'), '商品の一覧');
  assert.equal(screens.get('UI-10'), '商品の取り込み');
  assert.equal(screens.has('FN-01'), false);
  assert.ok([...screens.keys()].every(id => /^UI-\d+$/.test(id)));
});

test('CLI: requirements prototype set が規則に合う URL を画面ごとに .harness/runtime/prototype-links.json に書き、show・clear も動く。断る形はどれも終了コード 0 でなく、記録を変えない', async t => {
  const root = await format3Project(t, { tools: true });
  const run = cli(root);
  const set = run('set', '--screen', 'UI-01', '--url', 'http://localhost:5173/products');
  assert.equal(set.status, 0, set.stderr);
  const written = JSON.parse(set.stdout);
  assert.equal(written.screen, 'UI-01');
  assert.equal(written.name, '商品の一覧');
  assert.equal(written.path, PROTOTYPE_LINKS_PATH);
  assert.equal(run('set', '--screen', 'UI-03', '--url', 'http://[::1]:5173/orders').status, 0);
  const record = JSON.parse(await readRecord(root));
  assert.equal(record.schemaVersion, 1);
  assert.deepEqual(Object.keys(record.links), ['UI-01', 'UI-03']);
  assert.equal(record.links['UI-01'].url, 'http://localhost:5173/products');
  assert.ok(!Number.isNaN(Date.parse(record.links['UI-01'].recordedAt)), '記録した時刻');

  const before = await readRecord(root);
  const refusals = [
    ...REFUSED.map(([label, url]) => [label, ['set', '--screen', 'UI-02', '--url', url]]),
    ['形 3 の正本に無い画面 ID', ['set', '--screen', 'UI-99', '--url', 'http://localhost:5173/']],
    ['画面でない ID（機能）', ['set', '--screen', 'FN-01', '--url', 'http://localhost:5173/']],
    ['--url が無い', ['set', '--screen', 'UI-02']],
    ['--screen が無い', ['set', '--url', 'http://localhost:5173/']],
    ['知らない引数', ['set', '--screen', 'UI-02', '--url', 'http://localhost:5173/', '--tier', '3']],
    ['知らない動き', ['add', '--screen', 'UI-02', '--url', 'http://localhost:5173/']],
    ['動きが無い', []],
  ];
  for (const [label, args] of refusals) {
    const refused = run(...args);
    assert.notEqual(refused.status, 0, `${label}: ${refused.stdout}`);
    assert.match(refused.stderr, /Harness error: /, label);
    assert.equal(await readRecord(root), before, `${label}: 記録を変えない`);
  }

  const shown = run('show');
  assert.equal(shown.status, 0, shown.stderr);
  const view = JSON.parse(shown.stdout);
  assert.deepEqual(view.links.map(entry => [entry.screen, entry.name, entry.url]), [['UI-01', '商品の一覧', 'http://localhost:5173/products'], ['UI-03', '注文の一覧', 'http://[::1]:5173/orders']]);
  assert.deepEqual(view.excluded, []);
  assert.equal(await readRecord(root), before, 'show は書かない');

  const cleared = run('clear');
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).cleared, 2);
  assert.deepEqual(JSON.parse(run('show').stdout).links, []);
});

test('CLI: 形 3 の正本の組が無い案件（形 2 の要件定義だけ・要件のフォルダーが無い）では set・clear・show を理由を出して断り、記録を作らない', async t => {
  const root = await scratch(t, 'harness-prototype-form2-');
  for (const path of ['tools', 'harness', 'package.json']) await cp(join(repository, path), join(root, path), { recursive: true });
  const run = cli(root);
  for (const args of [['set', '--screen', 'UI-01', '--url', 'http://localhost:5173/'], ['show'], ['clear']]) {
    const refused = run(...args);
    assert.notEqual(refused.status, 0, `フォルダーが無い: ${args[0]}`);
    assert.match(refused.stderr, /形 3 の要件の正本の組/);
  }
  await mkdir(join(root, SET), { recursive: true });
  await writeFile(join(root, SET, '在庫-要件定義.md'), '---\nstatus: draft\n---\n# 在庫の要件定義\n\n## 画面\n\n| 画面 | 画面ID |\n|---|---|\n| 在庫の一覧 | UI-01 |\n');
  for (const args of [['set', '--screen', 'UI-01', '--url', 'http://localhost:5173/'], ['show'], ['clear']]) {
    const refused = run(...args);
    assert.notEqual(refused.status, 0, `形 2: ${args[0]}`);
    assert.match(refused.stderr, /形 2 の案件には回答の頁が無い/);
  }
  assert.equal(await exists(join(root, PROTOTYPE_LINKS_PATH)), false, '記録を作らない');
  assert.equal(await exists(join(root, '.harness')), false);
});

test('記録の有無で、requirements views の出力のバイトと回答用紙の版が変わらない（正本と表示に URL を入れない）', async t => {
  const root = await format3Project(t, { tools: true });
  const dir = join(root, SET);
  const people = ['倉庫担当', '経理', 'IT'];
  const versions = async () => {
    const sources = await readRequirementSources(dir);
    return Object.fromEntries(people.map(person => [person, renderAnswerPageData(sources, { tier: 3, person }).version]));
  };
  const rendered = async () => Object.fromEntries([...renderRequirementViews(await readRequirementSources(dir), { tier: 3 })].map(([name, text]) => [name, Buffer.from(text).toString('base64')]));
  const filesBefore = await snapshot(root, SET);
  const viewsBefore = await rendered();
  const versionsBefore = await versions();
  const run = cli(root);
  for (const [screen, url] of [['UI-01', 'http://localhost:5173/products'], ['UI-05', 'https://127.0.0.1:8443/shipping']]) assert.equal(run('set', '--screen', screen, '--url', url).status, 0);
  assert.ok(await readRecord(root), '記録がある');
  assert.deepEqual(await snapshot(root, SET), filesBefore, '正本と表示のファイルのバイトは変わらない');
  assert.deepEqual(await rendered(), viewsBefore, '作り直した表示のバイトは変わらない');
  assert.deepEqual(await versions(), versionsBefore, '回答用紙の版は変わらない');
  const views = spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'requirements', 'views', '--tier', '3'], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  assert.equal(views.status, 0, `表示は正本から作り直した物と同じ: ${views.stdout}${views.stderr}`);
  for (const text of Object.values(viewsBefore)) assert.equal(Buffer.from(text, 'base64').toString('utf8').includes('localhost:5173'), false, '表示に試作の URL が無い');
});

test('.harness/runtime/ は create-project が置く .gitignore（harness/project-bootstrap.json）で Git の外にある', async t => {
  const bootstrap = JSON.parse(await readFile(join(repository, BOOTSTRAP_PATH), 'utf8'));
  const gitignore = bootstrap.files['.gitignore'];
  assert.match(gitignore, /^\.harness\/runtime\/$/m);
  const root = await scratch(t, 'harness-prototype-git-');
  await writeFile(join(root, '.gitignore'), gitignore);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root, encoding: 'utf8' }).status, 0);
  const ignored = spawnSync('git', ['check-ignore', '-q', PROTOTYPE_LINKS_PATH], { cwd: root, encoding: 'utf8' });
  assert.equal(ignored.status, 0, `${PROTOTYPE_LINKS_PATH} は Git に無視される: ${ignored.stderr}`);
});

test('読む側: 手で書き換えた記録のうち、規則に外れる行・正本に無い画面・形の違う行は返さず、数と理由を返す', async t => {
  const root = await format3Project(t);
  await setPrototypeLink(root, { screen: 'UI-01', url: 'http://localhost:5173/products', now: new Date('2026-12-07T00:00:00.000Z') });
  const record = JSON.parse(await readRecord(root));
  record.links['UI-02'] = { url: 'http://example.com/', recordedAt: '2026-12-07T00:00:00.000Z' };
  record.links['UI-03'] = { url: 'javascript:alert(1)', recordedAt: '2026-12-07T00:00:00.000Z' };
  record.links['UI-04'] = { url: 'http://user:pass@localhost:5173/', recordedAt: '2026-12-07T00:00:00.000Z' };
  record.links['UI-99'] = { url: 'http://localhost:5173/', recordedAt: '2026-12-07T00:00:00.000Z' };
  record.links['UI-05'] = 'http://localhost:5173/';
  record.links['UI-06'] = { url: 'http://localhost:5173/', recordedAt: 'いつか' };
  await writeFile(join(root, PROTOTYPE_LINKS_PATH), JSON.stringify(record));
  const result = await readPrototypeLinks(root);
  assert.deepEqual(result.links, [{ screen: 'UI-01', name: '商品の一覧', url: 'http://localhost:5173/products', recordedAt: '2026-12-07T00:00:00.000Z' }]);
  assert.deepEqual(result.excluded.map(entry => entry.screen).sort(), ['UI-02', 'UI-03', 'UI-04', 'UI-05', 'UI-06', 'UI-99']);
  for (const entry of result.excluded) assert.equal(/example|alert|pass/.test(entry.reason), false, '理由に URL の中身を入れない');
  // 壊れた記録は使わず、set は上書きせずに断る。
  await writeFile(join(root, PROTOTYPE_LINKS_PATH), '{ 壊れた');
  assert.deepEqual((await readPrototypeLinks(root)).links, []);
  assert.match((await readPrototypeLinks(root)).problem, /JSON/);
  await assert.rejects(setPrototypeLink(root, { screen: 'UI-01', url: 'http://localhost:5173/' }), /clear/);
  assert.equal(await readRecord(root), '{ 壊れた');
});
