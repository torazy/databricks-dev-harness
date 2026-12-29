// 目的と範囲の文書（front matter の part: 製品）のファイルの名前の試験。
// 新しい案件では 00-目的と範囲.md で作る。前の版までに作った案件（00-製品.md を持つ）は、その名前のまま読み書きし、自動では改名しない
// （承認の受領証の行の指紋に文書の名前が入るため）。同じ役割の文書をもう 1 本作らない。2 本ある時は点検が失敗にする。
// 一時の案件で行う。会話の記録は合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { LEGACY_PRODUCT_DOCUMENT_NAME, PRODUCT_DOCUMENT_NAME, PRODUCT_DOCUMENT_PATHS, REQUIREMENTS_SET_FILES, productDocumentLayout, productDocumentPath } from '../tools/lib/product-documents.mjs';
import { isUnitDocumentPath, requirementApprovalScope, requirementScopeDigest, requirementScopesStatus } from '../tools/lib/requirements-approval.mjs';
import { checkRequirements, templateGaps } from '../tools/lib/requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { AI_FILL_STEP, INTAKE_FILL, PRODUCT_KEPT_STEP, intakeFillGuide } from '../tools/lib/requirements-next-steps.mjs';
import { requirementsStopMessage } from '../tools/lib/requirements-stop.mjs';
import { checkRequirementSet, renderRequirementViews } from '../tools/lib/requirements-views.mjs';
import { validateSchema } from '../tools/lib/schema.mjs';
import { createThroughBrief, readIntakeManifest } from './helpers/intake-human.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const SET = 'docs/product/requirements';
const [FRESH, LEGACY] = PRODUCT_DOCUMENT_PATHS;
const TITLE = '地域別の売り上げ分析';
const REQUEST = { title: TITLE, summary: '営業責任者が地域別売上の異常を見つける分析アプリを作って', workload: ['api'], tier: '2' };
const SECOND = [{ title: '在庫の照会', summary: '在庫を照会する画面を作りたい。', workload: ['api'], tier: '2' },
  { answers: { 'B-01': '倉庫の担当が欠品に早く気づく', 'B-02': '倉庫の担当 5 人が毎朝使う', 'B-03': '照会だけにして、発注はやらない' } }];
const BRIEF_TEXT = /出どころ: 骨子の合意 \d{4}-\d{2}-\d{2} で確かめた文/;
const temporaryBase = await realpath(tmpdir());
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-product-name-'));
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-product-name-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: TITLE }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
const put = async (root, path, text) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); };
const read = (root, path) => readFile(join(root, path), 'utf8');
const model = async root => parseRequirementSet(await readRequirementSources(join(root, SET)));
const productFiles = async root => (await readdir(join(root, SET))).filter(name => name.startsWith('00-')).sort();
// 前の版までに作った案件の形にする: 目的と範囲の文書を前の名前にし、依頼の記録の作った文書の一覧も前の名前にする。
async function toLegacyProject(root, manifest) {
  await rename(join(root, FRESH), join(root, LEGACY));
  const path = join(root, 'docs/product/intake', manifest.id, 'intake.json');
  const record = JSON.parse(await readFile(path, 'utf8'));
  record.createdDocuments = record.createdDocuments.map(entry => (entry === FRESH ? LEGACY : entry));
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

test('名前の定数: 新しく作る名前は 00-目的と範囲.md、前の名前は 00-製品.md。共有の正本の一覧は新しい名前だけを持つ', () => {
  assert.equal(PRODUCT_DOCUMENT_NAME, '00-目的と範囲.md');
  assert.equal(LEGACY_PRODUCT_DOCUMENT_NAME, '00-製品.md');
  assert.deepEqual(PRODUCT_DOCUMENT_PATHS, [`${SET}/00-目的と範囲.md`, `${SET}/00-製品.md`]);
  assert.equal(REQUIREMENTS_SET_FILES[0], FRESH);
  assert.ok(!REQUIREMENTS_SET_FILES.includes(LEGACY));
});

test('新しい案件: 依頼の作成 → 骨子の合意 → 展開で 00-目的と範囲.md だけができ、骨子の文がそこに入る', async t => {
  const root = await project(t);
  const expanded = await createThroughBrief(root, REQUEST);
  assert.deepEqual(await productFiles(root), [PRODUCT_DOCUMENT_NAME]);
  assert.ok(expanded.createdDocuments.includes(FRESH) && !expanded.createdDocuments.includes(LEGACY));
  const product = await read(root, FRESH);
  assert.match(product, /^part: 製品$/m, 'front matter の part の値は変えない');
  assert.match(product, BRIEF_TEXT);
  assert.doesNotMatch(product, /## 背景と目的\n\n未確定\n/);
  assert.equal((await model(root)).documents.find(document => document.part === '製品').path, PRODUCT_DOCUMENT_NAME);
  assert.equal(await productDocumentPath(root), FRESH);
});

test('前の名前の案件: 2 件目の依頼の作成と展開をしても新しい名前の文書はできず、前の名前の文書・答える人・まとまりの順番・承認の指紋・点検の結果が変わらない', async t => {
  const root = await project(t);
  const first = await createThroughBrief(root, REQUEST);
  await toLegacyProject(root, first);
  const filled = await read(root, LEGACY);
  const unitPath = first.artifacts.requirementPath;
  const before = await model(root);
  assert.equal(before.documents.find(document => document.part === '製品').path, LEGACY_PRODUCT_DOCUMENT_NAME);
  assert.deepEqual(before.answerers.map(answerer => answerer.name), ['依頼した人']);
  const digestBefore = requirementScopeDigest(before, unitPath);
  const productErrors = result => result.errors.filter(entry => entry.document === LEGACY_PRODUCT_DOCUMENT_NAME || entry.document === PRODUCT_DOCUMENT_NAME).map(entry => [entry.code, entry.document, entry.detail]);
  const checkBefore = await checkRequirementSet(join(root, SET), { tier: 2 });
  assert.equal(await productDocumentPath(root), LEGACY);

  const second = await createThroughBrief(root, ...SECOND);

  assert.deepEqual(await productFiles(root), [LEGACY_PRODUCT_DOCUMENT_NAME], '同じ役割の文書をもう 1 本作らない');
  assert.equal(await read(root, LEGACY), filled, '前の名前の文書は書き換えない');
  assert.ok(!second.createdDocuments.some(path => PRODUCT_DOCUMENT_PATHS.includes(path)), '2 件目の依頼は目的と範囲の文書を作った物に数えない');
  // 展開の出力（埋める所・骨子の文を入れた先）は、実際にある前の名前で言う。
  const output = console.log.mock.calls.map(call => { try { return JSON.parse(call.arguments[0]); } catch { return null; } }).filter(entry => entry?.stage === 'expanded').at(-1);
  assert.match(output.fill[0], /^00-製品: /);
  assert.doesNotMatch(JSON.stringify(output), /00-目的と範囲/, '無いファイルの名前を出力に出さない');
  assert.ok(existsSync(join(root, SET, '10-在庫の照会.md')));
  const after = await model(root);
  assert.equal(after.documents.filter(document => document.part === '製品').length, 1);
  assert.deepEqual(after.answerers.map(answerer => answerer.name), ['依頼した人'], '答える人は前の名前の文書から読める');
  assert.deepEqual(after.units.map(unit => unit.name).sort(), [TITLE, '在庫の照会'].sort());
  assert.deepEqual(requirementScopeDigest(after, unitPath), digestBefore, '1 件目のまとまりの承認の指紋（文書の名前を含む）は変わらない');
  const checkAfter = await checkRequirementSet(join(root, SET), { tier: 2 });
  assert.ok(!checkAfter.errors.some(entry => entry.code === 'product-duplicate'));
  assert.deepEqual(productErrors(checkAfter), productErrors(checkBefore), '目的と範囲の文書への点検の結果は同じ（文に出るのは実際の名前）');
  for (const [, document, detail] of productErrors(checkAfter)) { assert.equal(document, LEGACY_PRODUCT_DOCUMENT_NAME); assert.doesNotMatch(detail, /00-目的と範囲/); }
  // 1 件目の依頼の記録は前の名前のまま読める。
  assert.ok((await readIntakeManifest(root, first.id)).createdDocuments.includes(LEGACY));
});

test('前の名前の案件: 骨子を通る 1 件目の展開でも、前からある前の名前の文書を上書きせず、新しい名前の文書を作らない', async t => {
  const root = await project(t);
  const seed = await createThroughBrief(root, REQUEST);
  const text = await read(root, FRESH);
  // 別の案件へ、前の名前の文書だけを置く（依頼の記録の無い、前からある正本）。
  const other = await project(t);
  await put(other, LEGACY, text);
  assert.ok(seed.createdDocuments.includes(FRESH));
  const expanded = await createThroughBrief(other, ...SECOND);
  assert.deepEqual(await productFiles(other), [LEGACY_PRODUCT_DOCUMENT_NAME]);
  assert.equal(await read(other, LEGACY), text);
  assert.ok(!expanded.createdDocuments.some(path => PRODUCT_DOCUMENT_PATHS.includes(path)));
});

test('front matter が壊れた前の名前の文書がある案件でも、もう 1 本作らない（新しい名前の壊れた文書だけの時も同じ）', async t => {
  const brokenText = '---\ndoc_format: 3\npart 製品\n# 壊れた front matter（閉じる線が無い）\n\n## 答える人\n';
  for (const [name, path] of [[LEGACY_PRODUCT_DOCUMENT_NAME, LEGACY], [PRODUCT_DOCUMENT_NAME, FRESH]]) {
    const root = await project(t);
    await put(root, path, brokenText);
    assert.equal(await productDocumentPath(root), path, name);
    const layout = await productDocumentLayout(root, '在庫の照会', { ui: false, interfaces: false, format: 3 });
    assert.ok(!layout.requirementsSet.some(entry => entry.template === 'product'), `${name}: 作る物の一覧に目的と範囲の文書を入れない`);
    assert.equal(layout.requirementsSet.length, 8, `${name}: ほかの共有の正本は作る`);
    const expanded = await createThroughBrief(root, ...SECOND);
    assert.deepEqual(await productFiles(root), [name]);
    assert.equal(await read(root, path), brokenText, `${name}: 壊れた文書は書き換えない`);
    assert.ok(!expanded.createdDocuments.some(entry => PRODUCT_DOCUMENT_PATHS.includes(entry)));
  }
});

test('productDocumentPath: フォルダーが無ければ新しい名前、part: 製品 の文書があればその実際のパス（名前は問わない）、2 本ある時はモデルと同じ先の物、フォルダーを読めない時は止まる', async t => {
  const front = part => `---\ndoc_format: 3\npart: ${part}\n---\n\n# 題\n`;
  const empty = await project(t);
  assert.equal(await productDocumentPath(empty), FRESH, 'フォルダーが無い');
  await mkdir(join(empty, SET), { recursive: true });
  assert.equal(await productDocumentPath(empty), FRESH, 'フォルダーが空');
  await put(empty, `${SET}/10-在庫.md`, front('まとまり'));
  assert.equal(await productDocumentPath(empty), FRESH, 'まとまりの文書だけ');
  // 名前の違う part: 製品 の文書（名前でなく part で選ぶ）。
  await put(empty, `${SET}/製品の全体.md`, front('製品'));
  assert.equal(await productDocumentPath(empty), `${SET}/製品の全体.md`);
  // part を読める文書が、名前だけの文書より先。
  await put(empty, LEGACY, '# front matter の無い文書\n');
  assert.equal(await productDocumentPath(empty), `${SET}/製品の全体.md`);
  // 2 本ある時は、モデルが読む物（パスの順で先）と同じ。
  const both = await project(t);
  await put(both, LEGACY, front('製品'));
  await put(both, FRESH, front('製品'));
  assert.equal(await productDocumentPath(both), `${SET}/${(await model(both)).documents.find(document => document.part === '製品').path}`);
  assert.equal(await productDocumentPath(both), FRESH);
  // 形 2 の文書は part: 製品 と書いてあっても選ばない（名前が前の名前なら、名前で選ぶ）。
  const format2 = await project(t);
  await put(format2, `${SET}/別の文書.md`, '---\ndoc_format: 2\npart: 製品\n---\n');
  assert.equal(await productDocumentPath(format2), FRESH);
  // フォルダーの場所にファイルがある（読めない）: 名前を決めずに止まり、何も作らない。
  const blocked = await project(t);
  await put(blocked, SET, 'フォルダーでない');
  await assert.rejects(productDocumentPath(blocked), /docs\/product\/requirements を読めないため、目的と範囲の文書の場所を決められません/);
  await assert.rejects(productDocumentLayout(blocked, '在庫の照会', { ui: false, interfaces: false, format: 3 }), /目的と範囲の文書の場所を決められません/);
  assert.equal(await read(blocked, SET), 'フォルダーでない');
});

test('part: 製品 の文書が 2 本ある時: requirements check が product-duplicate で失敗し、2 つのパスと直し方が文に出る。会話の終わりの点検の文にも同じ行が出る', async t => {
  const root = await project(t);
  await cp(FIXTURES, join(root, SET), { recursive: true });
  const clean = await checkRequirementSet(join(root, SET), { tier: 3 });
  assert.ok(!clean.errors.some(entry => entry.code === 'product-duplicate'), '前提: 1 本の時は出ない');
  await writeFile(join(root, LEGACY), await read(root, FRESH));
  const result = await checkRequirementSet(join(root, SET), { tier: 3 });
  const duplicates = result.errors.filter(entry => entry.code === 'product-duplicate');
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].document, LEGACY_PRODUCT_DOCUMENT_NAME);
  assert.equal(duplicates[0].detail, '目的と範囲の文書（part: 製品）が 2 つある: 00-目的と範囲.md と 00-製品.md。中身を 1 つに合わせ、残りを消す（今は先の 00-目的と範囲.md だけを読んでいる）');
  assert.ok(!result.notices.some(entry => /product-duplicate/.test(entry.detail)), '知らせには出さない（失敗に上げた）');
  // 純粋な点検（checkRequirements）も同じ。
  const sources = await readRequirementSources(join(root, SET));
  assert.ok(checkRequirements({ files: sources, model: parseRequirementSet(sources), tier: 2 }).errors.some(entry => entry.code === 'product-duplicate'));
  // 会話の終わりの点検の文（先頭の数件に入るよう、この失敗だけを渡す。文は 160 字で切られても 2 つのパスが残る）。
  const message = requirementsStopMessage(duplicates, 3);
  assert.match(message, /点検に失敗が 1 件あります（product-duplicate）/);
  assert.match(message, /- product-duplicate（00-製品\.md）: 目的と範囲の文書（part: 製品）が 2 つある: 00-目的と範囲\.md と 00-製品\.md。中身を 1 つに合わせ、残りを消す/);
});

test('新しい名前も前の名前も、まとまりの文書として承認できない（isUnitDocumentPath と受領証の schema）', async () => {
  const schema = JSON.parse(await readFile(join(repository, 'harness/schemas/approval.schema.json'), 'utf8'));
  const receipt = unit => ({
    schemaVersion: 1, sessionId: '2026-12-29-受注', gate: 'product-intent', decision: 'approved', actor: '依頼者', evidence: '画面で承認', decidedAt: '2026-12-29T00:00:00.000Z',
    requirementScopes: [{ unit, method: 'requirements-scope/1', sha256: 'a'.repeat(64), rows: {} }],
  });
  for (const unit of PRODUCT_DOCUMENT_PATHS) {
    assert.equal(isUnitDocumentPath(unit), false, unit);
    assert.equal(isUnitDocumentPath(unit.replaceAll('/', '\\')), false, unit);
    assert.deepEqual(validateSchema(schema, receipt(unit)), ['$.requirementScopes[0].unit: pattern mismatch'], unit);
  }
  // 名前の似たまとまりの文書は今までどおり通る。
  for (const unit of [`${SET}/00-目的と範囲の整理.md`, `${SET}/10-製品.md`]) {
    assert.equal(isUnitDocumentPath(unit), true, unit);
    assert.deepEqual(validateSchema(schema, receipt(unit)), [], unit);
  }
});

test('案内の文: 道具の決まった文・雛形・手順書は、実在しないかもしれないファイルの名前を言い切らず、役割の名（目的と範囲の文書）で書く。名前を書くのは define-work の 1 か所だけで、新旧の両方を並べる', async () => {
  for (const text of [AI_FILL_STEP, PRODUCT_KEPT_STEP]) assert.doesNotMatch(text, /00-製品|00-目的と範囲/, text);
  // 展開の出力の「埋める所」は、案件に実際にある名前で言う（新しい案件は新しい名前、前の名前の案件は前の名前）。
  assert.match(INTAKE_FILL[0], /^00-目的と範囲: /);
  assert.deepEqual(intakeFillGuide().fill, [...INTAKE_FILL]);
  assert.match(intakeFillGuide(LEGACY).fill[0], /^00-製品: 目標と測り方/);
  assert.deepEqual(intakeFillGuide(LEGACY).fill.slice(1), INTAKE_FILL.slice(1));
  assert.ok(!intakeFillGuide(LEGACY).fill.some(line => line.includes('00-目的と範囲')));
  assert.match(AI_FILL_STEP, /目的と範囲の文書の答える人の表/);
  assert.match(PRODUCT_KEPT_STEP, /^目的と範囲の文書の「背景と目的」「範囲」「利用者と関係者」は前からある文のままです/);
  // 道具: 文字列の中に名前を書くのは、名前を決める所（product-documents.mjs の 2 つの定数）と、新しい案件の時の「埋める所」の名前だけ。注釈は数えない。
  const NAME = /00-製品|00-目的と範囲/;
  const library = join(repository, 'tools/lib');
  const named = [];
  for (const name of (await readdir(library)).filter(entry => entry.endsWith('.mjs')).sort()) {
    const lines = (await readFile(join(library, name), 'utf8')).split('\n').filter(line => NAME.test(line) && !/^\s*(?:\/\/|\/?\*)/.test(line));
    // 配布物の一覧（試験の材料のパス）は案内の文ではない。
    if (lines.length && name !== 'distribution.mjs') named.push([name, lines.length]);
  }
  assert.deepEqual(named, [['product-documents.mjs', 2], ['requirements-next-steps.mjs', 1]]);
  // 雛形。
  const templates = join(repository, 'harness/templates/requirements-v3');
  for (const name of await readdir(templates)) assert.doesNotMatch(await readFile(join(templates, name), 'utf8'), NAME, name);
  // 手順書: define-work は 1 か所だけ（新旧を並べる）。ほかの手順書には書かない。
  const skills = join(repository, 'harness/skills');
  for (const entry of await readdir(skills, { withFileTypes: true })) {
    if (!entry.isDirectory() || !existsSync(join(skills, entry.name, 'SKILL.md'))) continue;
    const text = await readFile(join(skills, entry.name, 'SKILL.md'), 'utf8');
    const found = text.match(/[^\n。]*(?:00-製品|00-目的と範囲)[^\n。]*/g) ?? [];
    if (entry.name !== 'define-work') { assert.deepEqual(found, [], entry.name); continue; }
    assert.equal(found.length, 1, 'define-work: 名前を書くのは 1 か所');
    assert.match(found[0], /`00-目的と範囲\.md`（0\.26\.0 までの案件は `00-製品\.md`）/);
  }
});

// ---- 前の名前の組: 表示/ に保存される文の字面と、承認の指紋 ----
// 材料の組（新しい名前）を、前の版（0.26.0）の材料と同じ形（00-製品.md。本文の中の名前も前の名前）に戻した物。
async function fixtureSources({ legacy }, directory = FIXTURES, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await fixtureSources({ legacy }, join(directory, entry.name), path));
    else if (entry.name.endsWith('.md')) {
      const text = await readFile(join(directory, entry.name), 'utf8');
      found.push(legacy ? { path: path === PRODUCT_DOCUMENT_NAME ? LEGACY_PRODUCT_DOCUMENT_NAME : path, text: text.replaceAll('00-目的と範囲', '00-製品') } : { path, text });
    }
  }
  return found;
}
// 文書の名前が文に出る失敗・知らせを 3 種類とも起こす: 背景と目的を雛形に戻す、順番の表に無いまとまりの文書を足す、未決の答える人を「未確定」にする。
function withNamedFindings(sources, productName) {
  const replaceOnce = (text, from, to, what) => { assert.equal(text.split(from).length - 1, 1, what); return text.replace(from, to); };
  const edited = sources.map(source => {
    if (source.path === productName) {
      const start = source.text.indexOf('## 背景と目的\n'), end = source.text.indexOf('\n## ', start + 1);
      assert.ok(start >= 0 && end > start, '前提: 背景と目的の節がある');
      return { path: source.path, text: `${source.text.slice(0, start)}## 背景と目的\n\n未確定\n${source.text.slice(end)}` };
    }
    if (source.path === '30-未決.md') return { path: source.path, text: replaceOnce(source.text, '| ISS-03 | 止める（注文の受付） | 戻せる | 受注担当 |', '| ISS-03 | 止める（注文の受付） | 戻せる | 未確定 |', '前提: ISS-03 の行') };
    return source;
  });
  return [...edited, { path: '10-余分のまとまり.md', text: '---\ndoc_format: 3\npart: まとまり\nstatus: draft\n---\n\n# 余分のまとまり\n' }];
}
const viewTexts = views => [...views].filter(([, value]) => typeof value === 'string');

test('前の名前の組: 表示/ に保存される文と点検の文の字面は、前の版（0.26.0）と 1 字も変わらない（文書の名前は拡張子を落として出す）。新しい名前の組は新しい名前で出る', async () => {
  // 前の版の道具が、同じ材料（前の名前の組に同じ 3 つの直しを入れた物）から作った 表示/ の行（材料として固定した字面）。
  const RELEASED_LINES = [
    '| model-warning | 10-余分のまとまり.md | — | — | unit-not-ordered: 00-製品 の「まとまりと順番」の表に、まとまり「余分のまとまり」の行 |',
    '| template-row-left | 00-製品.md | 45 | — | 00-製品 の「背景と目的」の節が「未確定」のまま（中身が無い） |',
    '| unknown-answerer | 30-未決.md | 29 | ISS-03 | 答える人が空 |',
    '### 00-製品.md — 目標と測り方',
    '00-製品.md の「承認した後の変更の扱い」から写しました。',
    '数値は例で、テストではこの数値をそのまま使います。確かめ方の言葉は 00-製品 の「受け入れの方法」にあります。',
  ];
  const legacy = withNamedFindings(await fixtureSources({ legacy: true }), LEGACY_PRODUCT_DOCUMENT_NAME);
  const legacyViews = viewTexts(renderRequirementViews(legacy, { tier: 2 }));
  assert.ok(legacyViews.length > 10, '前提: 表示の全部を作った');
  const legacyLines = new Set(legacyViews.flatMap(([, text]) => text.split('\n')));
  for (const line of RELEASED_LINES) assert.ok(legacyLines.has(line), `前の版と同じ行が無い: ${line}`);
  // 前の名前の組の表示のどこにも、新しい名前・役割の名・拡張子つきの「〜.md の「」の形（点検の文）を出さない。
  for (const [path, text] of legacyViews) {
    assert.doesNotMatch(text, /00-目的と範囲|目的と範囲の文書/, path);
    assert.doesNotMatch(text, /(?:unit-not-ordered: |\| )00-製品\.md の「/, path);
  }
  // 表示に出ない点検の文（承認の止め・CLI の出力）も同じ字面。
  const legacyModel = parseRequirementSet(legacy);
  const gaps = templateGaps(legacyModel);
  assert.deepEqual(gaps.answererMissing.map(row => row.detail), ['未決の答える人が「未確定」（00-製品 の答える人の表の人を書く）']);
  assert.ok(gaps.templateRows.some(row => row.detail === '00-製品 の「背景と目的」の節が「未確定」のまま（中身が無い）'));
  assert.deepEqual(legacyModel.warnings.filter(warning => warning.code === 'unit-not-ordered').map(warning => warning.missing), ['00-製品 の「まとまりと順番」の表に、まとまり「余分のまとまり」の行']);

  // 新しい名前の組: 同じ文が、新しい名前（拡張子なし）で出る。
  const fresh = withNamedFindings(await fixtureSources({ legacy: false }), PRODUCT_DOCUMENT_NAME);
  const freshLines = new Set(viewTexts(renderRequirementViews(fresh, { tier: 2 })).flatMap(([, text]) => text.split('\n')));
  for (const line of RELEASED_LINES) {
    const expected = line.replaceAll('00-製品', '00-目的と範囲');
    assert.ok(freshLines.has(expected), `新しい名前の行が無い: ${expected}`);
    if (expected !== line) assert.ok(!freshLines.has(line), line);
  }
  assert.deepEqual(templateGaps(parseRequirementSet(fresh)).answererMissing.map(row => row.detail), ['未決の答える人が「未確定」（00-目的と範囲 の答える人の表の人を書く）']);
});

test('前の名前の組（目標と全体の決まりを参照する行のあるまとまり）: 2 件目の依頼の作成と展開の前後で、承認の時に固定した指紋と今の指紋が同じで、承認の状態は current のまま', async t => {
  const root = await project(t);
  for (const source of await fixtureSources({ legacy: true })) await put(root, `${SET}/${source.path}`, source.text);
  await cp(join(FIXTURES, '番号の記録.json'), join(root, SET, '番号の記録.json'));
  const unitPath = `${SET}/10-商品の管理.md`;
  const before = await model(root);
  assert.equal(before.documents.find(document => document.part === '製品').path, LEGACY_PRODUCT_DOCUMENT_NAME);
  // 承認の時に受領証へ固定する形（requirementScopes の 1 件）。
  const approved = requirementApprovalScope(before, unitPath);
  const keys = Object.keys(approved.rows);
  assert.ok(keys.some(key => /^G-\d+$/.test(key)), `前提: 指紋に目標の行がある（${keys.slice(0, 8).join('、')}）`);
  assert.ok(keys.some(key => /^(?:BR|NF)-\d+$/.test(key)), '前提: 指紋に全体の決まり・非機能の行がある');
  assert.ok(keys.length >= 5, `前提: 空でない指紋（${keys.length} 行）`);
  // 指紋は文書の名前を含む: 目的と範囲の文書を新しい名前に替えただけで、目標の行の指紋が変わる（だから自動では改名しない）。
  const renamed = parseRequirementSet((await readRequirementSources(join(root, SET))).map(source => (source.path === LEGACY_PRODUCT_DOCUMENT_NAME ? { ...source, path: PRODUCT_DOCUMENT_NAME } : source)));
  const goal = keys.find(key => /^G-\d+$/.test(key));
  assert.notEqual(requirementScopeDigest(renamed, unitPath).rows[goal], approved.rows[goal]);
  assert.deepEqual(requirementScopesStatus(before, [approved]).units.map(unit => unit.state), ['current']);

  const second = await createThroughBrief(root, ...SECOND);

  assert.deepEqual(await productFiles(root), [LEGACY_PRODUCT_DOCUMENT_NAME]);
  assert.ok(!second.createdDocuments.some(path => PRODUCT_DOCUMENT_PATHS.includes(path)));
  const after = await model(root);
  const now = requirementScopeDigest(after, unitPath);
  assert.equal(now.sha256, approved.sha256, '共有の正本の取り出しの指紋は同じ');
  assert.deepEqual(now.rows, approved.rows, '行ごとの指紋（目標・全体の決まりを含む）は同じ');
  const status = requirementScopesStatus(after, [approved]);
  assert.deepEqual(status.units.map(unit => [unit.unit, unit.state]), [[unitPath, 'current']], '承認の状態は前後で同じ（要確認にならない）');
});
