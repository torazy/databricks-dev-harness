// 形 3 の要件の正本の組を読むモデル（tools/lib/requirements-model.mjs）の試験。
// 試験の材料は tests/fixtures/requirements-v3/（架空の商品管理アプリの正本の組）。書く場所は mkdtemp の下だけ。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIntake } from '../tools/lib/intake.mjs';
import { REQUIREMENTS_DIRECTORY } from '../tools/lib/product-documents.mjs';
import { compareIds, parseRelationCell, parseRequirementSet, readRequirementSet } from '../tools/lib/requirements-model.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');
const temporaryBase = await realpath(tmpdir());
const UNIT_ORDER = ['商品の管理', '注文の受付', '発送の登録', '月次の売上一覧', '安全と運用'];

async function scratch(t, prefix = 'harness-model-') {
  const root = await mkdtemp(join(temporaryBase, prefix));
  t.after(async () => { assert.ok(root.startsWith(`${temporaryBase}${sep}`)); await rm(root, { recursive: true, force: true }); });
  return root;
}
async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}
// 材料の md を [{ path, text }] で読む（番号の記録.json は渡さない）。
async function fixtureSources(directory = FIXTURES, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await fixtureSources(join(directory, entry.name), path));
    else if (entry.name.endsWith('.md')) found.push({ path, text: await readFile(join(directory, entry.name), 'utf8') });
  }
  return found;
}
// 1 つの文書の文字列を置き換えた写し。置き換え元が無ければ止める（試験が黙って空振りしないため）。
function replaced(sources, path, from, to) {
  return sources.map(source => {
    if (source.path !== path) return source;
    assert.ok(source.text.includes(from), `${path} に ${from} が無い`);
    return { path, text: source.text.replace(from, to) };
  });
}
const ids = references => references.map(reference => reference.id);

test('材料: まとまりは 00-目的と範囲 の「まとまりと順番」の順に 5 つ並び、名前はまとまりの文書の題', async () => {
  const model = await readRequirementSet(FIXTURES);
  assert.deepEqual(model.units.map(unit => unit.name), UNIT_ORDER);
  assert.deepEqual(model.units.map(unit => unit.order), [0, 1, 2, 3, 4]);
  for (const unit of model.units) {
    assert.equal(model.documents.find(document => document.path === unit.path).unit, unit.name);
    assert.ok(unit.requirements.length > 0, unit.name);
    assert.ok(unit.acceptance.length > 0, unit.name);
  }
  // まとまりの文書は part で見分ける（共有の正本の unit は null）。変更/ の記録も文書に入る。
  assert.equal(model.documents.filter(document => document.unit !== null).length, 5);
  assert.ok(model.documents.some(document => document.path === '変更/0001-取扱終了の商品を一覧で隠す.md' && document.part === '変更'));
  assert.equal(model.definitions['BR-20'].unit, null);
  assert.equal(model.definitions['REQ-15'].unit, '安全と運用');
  assert.deepEqual(model.ignored, []);
});

test('材料: 重複・定義の無い参照・warnings が 0 件。未決の承認のまとまりと答える人は、まとまりと答える人の名前にある', async () => {
  const model = await readRequirementSet(FIXTURES);
  assert.deepEqual(model.duplicates, []);
  assert.deepEqual(model.undefinedReferences, []);
  assert.deepEqual(model.warnings, []);
  const units = new Set(model.units.map(unit => unit.name));
  const answerers = new Set(model.answerers.map(answerer => answerer.name));
  assert.deepEqual([...answerers], ['依頼者', '受注担当', '倉庫担当', '経理', 'IT']);
  for (const issue of model.issues) {
    assert.notEqual(issue.approval.scope, 'unknown', issue.id);
    for (const unit of issue.approval.units) assert.ok(units.has(unit), `${issue.id}: ${unit}`);
  }
  for (const row of [...model.issues, ...model.examples]) {
    assert.ok(answerers.has(row.answerer.name), `${row.id}: ${row.answerer.text}`);
    for (const name of row.answerer.consult) assert.ok(answerers.has(name), `${row.id}: ${name}`);
  }
  for (const answerer of model.answerers) for (const unit of answerer.units) assert.ok(units.has(unit) || unit === '全体に関わること', `${answerer.name}: ${unit}`);
});

test('材料: 受入条件 → 要求の関係を本文の「（要求: …）」「（決まり: …）」から読み、逆向きも作る', async () => {
  const model = await readRequirementSet(FIXTURES);
  const criteria = Object.values(model.definitions).filter(definition => definition.kind === 'AC');
  assert.equal(criteria.length, 46);
  const toRequirements = model.relations.filter(relation => relation.from.startsWith('AC-') && relation.to.startsWith('REQ-') && relation.column === '要求');
  assert.ok(toRequirements.length >= criteria.length, `受入条件 → 要求の関係が ${toRequirements.length} 本`);
  for (const criterion of criteria) assert.ok(criterion.requirements.length > 0, criterion.id);
  const ac02 = model.definitions['AC-02'];
  assert.deepEqual([ac02.requirements, ac02.rules, ac02.unit, ac02.document], [['REQ-01'], ['BR-08'], '商品の管理', '10-商品の管理.md']);
  assert.match(ac02.body, /^すでにある商品コード/);
  // 本文の未決への言及は本文の列の参照。
  assert.ok(model.definitions['AC-25'].references.some(reference => reference.id === 'ISS-30' && reference.column === '本文'));
  // 逆向き: 要求 REQ-01 を指す受入条件・機能・決まり。
  const incoming = model.incoming['REQ-01'];
  for (const [id, column] of [['AC-01', '要求'], ['AC-02', '要求'], ['FN-01', '要求'], ['BR-08', '要求']]) {
    assert.ok(incoming.some(entry => entry.id === id && entry.column === column), `${id} → REQ-01`);
  }
  // 画面 → 機能、機能 → 要求、要求 → 目標。
  assert.ok(model.relations.some(relation => relation.from === 'UI-01' && relation.to === 'FN-02' && relation.column === '機能'));
  assert.ok(model.relations.some(relation => relation.from === 'REQ-06' && relation.to === 'G-01' && relation.column === '目標'));
  // 定義の行の形: 見出し・列・名前・出どころ・状態。
  const fn12 = model.definitions['FN-12'];
  assert.deepEqual(fn12.section, { h2: '機能', h3: null });
  assert.equal(fn12.name, 'ログインと役割の判定');
  assert.equal(fn12.columns['管理者'], '○');
  assert.equal(fn12.status, '合意待ち');
  assert.equal(model.definitions['REQ-01'].source, '依頼、Q-02、Q-03。項目は AI の提案');
  // キーは ID の種類と番号の順。
  const keys = Object.keys(model.definitions);
  assert.deepEqual(keys, keys.slice().sort(compareIds));
  assert.ok(keys.indexOf('REQ-02') < keys.indexOf('REQ-10'));
});

test('関係のセルの読み方: 区切り「, 」「、」、範囲の展開、注記、「—」', () => {
  assert.deepEqual(parseRelationCell('REQ-01, REQ-02、REQ-05'), [{ id: 'REQ-01', note: null }, { id: 'REQ-02', note: null }, { id: 'REQ-05', note: null }]);
  assert.deepEqual(ids(parseRelationCell('REQ-01〜REQ-03')), ['REQ-01', 'REQ-02', 'REQ-03']);
  assert.deepEqual(ids(parseRelationCell('REQ-08〜REQ-10、REQ-13')), ['REQ-08', 'REQ-09', 'REQ-10', 'REQ-13']);
  assert.deepEqual(parseRelationCell('FN-12（判定だけ）'), [{ id: 'FN-12', note: '判定だけ' }]);
  for (const empty of ['—', '', '  ', '未確定']) assert.deepEqual(parseRelationCell(empty), [], JSON.stringify(empty));
  // 種類を渡すと、その種類だけ（UTF-8 のような語は拾わない）。範囲の向きが逆・種類が違う時は両端だけ。
  assert.deepEqual(ids(parseRelationCell('UTF-8 で ISS-04', ['ISS'])), ['ISS-04']);
  assert.deepEqual(ids(parseRelationCell('REQ-05〜REQ-03')), ['REQ-05', 'REQ-03']);
  assert.deepEqual(ids(parseRelationCell('REQ-01〜FN-02')), ['REQ-01', 'FN-02']);
});

test('材料: 画面の中身・状態の移り変わり・画面の移り変わり・業務の今とこれから・データの例の表を読む', async () => {
  const model = await readRequirementSet(FIXTURES);
  // 画面の中身（表の順）。
  assert.deepEqual(model.screenContents.filter(row => row.screen === 'UI-01').map(row => [row.order, row.part]),
    [[1, '見出し'], [2, '絞り込み'], [3, 'ボタン'], [4, '表'], [5, 'ボタン'], [6, '知らせ']]);
  assert.equal(model.screenContents[0].content, '商品の一覧');
  assert.deepEqual(model.screenContents.find(row => row.screen === 'UI-04' && row.order === 3).issues, ['ISS-35', 'ISS-61']);
  // 状態の移り変わり（注文の受付だけにある）。
  assert.deepEqual(model.stateTransitions.map(row => [row.unit, row.from, row.event.slice(0, 5), row.to, row.initial]), [
    ['注文の受付', '（はじめ）', '注文を保存', '受付済み', true],
    ['注文の受付', '受付済み', '変更して保', '受付済み', false],
    ['注文の受付', '受付済み', '取消にする', '取消', false],
    ['注文の受付', '受付済み', '発送を登録', '発送済み', false],
  ]);
  assert.deepEqual(model.stateTransitions[0].rules, ['BR-01', 'BR-02', 'BR-17']);
  // 画面の移り変わり（はじめの行と、画面から画面への行）。
  assert.equal(model.screenTransitions.length, 24);
  assert.deepEqual(model.screenTransitions.filter(row => row.initial).map(row => row.to), ['UI-03', 'UI-05', 'UI-01', 'UI-06', 'UI-08', 'UI-09']);
  const save = model.screenTransitions.find(row => row.from === 'UI-02' && row.action === '「保存」を押す');
  assert.deepEqual([save.to, save.issues], ['UI-01', ['ISS-51']]);
  // 業務の今とこれから（関連の範囲は展開する）。
  assert.equal(model.businessFlow.length, 8);
  assert.deepEqual(model.businessFlow[0].related, ['REQ-01', 'REQ-02', 'REQ-03']);
  assert.equal(model.businessFlow[0].nowLabel, '今（Excel と電話）');
  assert.match(model.businessFlow[0].now, /Excel の商品表/);
  assert.deepEqual(model.businessFlow[3].related, ['REQ-08', 'REQ-09', 'REQ-10']);
  // データの例（### ごと）と、機能とデータの対応。
  assert.deepEqual(model.dataExamples.map(example => example.name), [
    '商品', '注文と明細（1 つの注文に明細が 1 つ以上）', '発送', '取引先', '注文の一覧に出す行',
    '注文の受付で入れている明細（保存する前）', '発送待ちの一覧に出す行', '月次の売上の明細（12 月）', '在庫数の修正（保存する前）', '操作の記録',
  ]);
  assert.deepEqual(model.dataExamples[0].header, ['商品コード', '名前', '単価（今）', '在庫数', '状態']);
  assert.deepEqual(model.dataExamples[0].rows[0].cells, ['A100', '木のスプーン', '600', '8', '取扱中']);
  assert.equal(model.dataMatrix.columns.length, 7);
  assert.deepEqual(model.dataMatrix.columns[0], { id: 'DATA-01', label: '商品', header: 'DATA-01 商品' });
  const fn01 = model.dataMatrix.rows.find(row => row.function === 'FN-01');
  assert.deepEqual([fn01.label, fn01.cells['DATA-01'], fn01.cells['DATA-02']], ['商品の登録・変更・削除', ['作', '直', '消'], []]);
});

test('材料: 未決・確かめる例・回答の記録・答える人・変更の触れる ID を構造にする', async () => {
  const model = await readRequirementSet(FIXTURES);
  assert.equal(model.issues.length, 62);
  const issue = id => model.issues.find(row => row.id === id);
  assert.deepEqual(issue('ISS-17').approval, { stops: true, scope: 'all', units: [], text: '止める（全部）' });
  assert.deepEqual(issue('ISS-05').approval, { stops: false, scope: 'none', units: [], text: '止めない' });
  assert.deepEqual(issue('ISS-61').approval.units, ['商品の管理', '発送の登録', '安全と運用']);
  assert.deepEqual(issue('ISS-02').answerer, { name: '倉庫担当', consult: ['依頼者'], note: null, text: '倉庫担当（依頼者とも）' });
  assert.deepEqual(issue('ISS-04').candidates.choices, [{ label: 'A', text: '受付日の月' }, { label: 'B', text: '発送日の月' }]);
  assert.equal(issue('ISS-17').candidates.kind, 'free');
  assert.match(issue('ISS-17').candidates.example, /^決める人と承認する人は社長/);
  assert.deepEqual([issue('ISS-01').reversible, issue('ISS-01').when, issue('ISS-01').decider, issue('ISS-01').status], ['戻せない', '作る前', '管理者', '未決']);
  assert.deepEqual(issue('ISS-01').impact, ['AC-05', 'AC-06', 'AC-38']);
  assert.match(issue('ISS-01').recommendation, /^消さずに「取扱終了」/);

  assert.equal(model.examples.length, 20);
  const ex01 = model.examples.find(row => row.id === 'EX-01');
  assert.deepEqual(ex01.recommendation, { label: 'A', note: null });
  assert.deepEqual(ex01.candidates.choices.map(choice => choice.label), ['A', 'B', 'C']);
  assert.ok(!ex01.candidates.choices.at(-1).text.includes('おすすめ'));
  assert.deepEqual([ex01.answer.label, ex01.answer.answered, ex01.rules, ex01.issues], ['A', true, ['BR-01', 'BR-02'], []]);
  const ex02 = model.examples.find(row => row.id === 'EX-02');
  assert.deepEqual([ex02.answer.answered, ex02.answer.label, ex02.issues, ex02.answerer.name], [false, null, ['ISS-04'], '経理']);
  assert.deepEqual(model.examples.find(row => row.id === 'EX-11').recommendation, { label: 'A', note: '隠す理由が答えに無い' });

  assert.equal(model.answers.length, 11);
  assert.deepEqual([model.answers[0].id, model.answers[0].answeredBy, model.answers[0].issues], ['Q-01', '依頼者', []]);
  assert.deepEqual(model.answers.find(row => row.id === 'Q-05').issues, ['ISS-09']);

  const it = model.answerers.find(answerer => answerer.name === 'IT');
  assert.deepEqual([it.units, it.note], [[], '技術の非機能と未決だけを読む']);
  assert.deepEqual(model.answerers[0].units, ['安全と運用', '全体に関わること', '商品の管理']);

  assert.equal(model.changes.length, 1);
  const touches = model.changes[0].touches;
  assert.equal(touches.length, 12);
  assert.deepEqual(touches[0], { content: '要求の文に「ふだんは取扱中だけを出す」を足す', id: 'REQ-04', action: '変える', defined: true, line: touches[0].line });
  assert.deepEqual(touches.find(touch => touch.id === 'AC-36'), { content: '一覧で取扱終了を隠す・出す受入条件', id: 'AC-36', action: '足す', defined: false, line: touches[1].line });
  // 変更/ の記録の表は定義にしない（触れる ID の表の REQ-04 は重複にならない）。
  assert.equal(model.definitions['REQ-04'].document, '10-商品の管理.md');
});

test('検出: 同じ ID の定義が 2 か所（重複）と、定義の無い ID への参照（どの文書のどの行か）', async () => {
  const sources = await fixtureSources();
  const broken = replaced(
    replaced(sources, '21-機能と画面.md', '| 商品の検索・一覧 | FN-02 |', '| 商品の検索・一覧 | FN-01 |'),
    '23-用語.md', '要件・設計・画面・テストで使う言葉の意味を、', '要件・設計・画面・テスト（REQ-99）で使う言葉の意味を、',
  );
  const model = parseRequirementSet(broken);
  assert.equal(model.duplicates.length, 1);
  assert.equal(model.duplicates[0].id, 'FN-01');
  assert.deepEqual(model.duplicates[0].places.map(place => place.document), ['21-機能と画面.md', '21-機能と画面.md']);
  assert.notEqual(model.duplicates[0].places[0].line, model.duplicates[0].places[1].line);
  // FN-02 の定義が無くなり、画面 UI-01 の行と業務とアプリの対応の行と文が FN-02 を指す。
  const fn02 = model.undefinedReferences.filter(reference => reference.id === 'FN-02');
  assert.ok(fn02.some(reference => reference.document === '21-機能と画面.md' && reference.column === '機能'));
  assert.ok(fn02.some(reference => reference.document === '20-業務フロー.md' && reference.column === '機能'));
  assert.ok(fn02.some(reference => reference.document === '22-データ.md'));
  const uiRow = fn02.find(reference => reference.document === '21-機能と画面.md' && reference.column === '機能');
  const uiLine = broken.find(source => source.path === '21-機能と画面.md').text.split('\n')[uiRow.line - 1];
  assert.match(uiLine, /\| UI-01 \|/);
  // 表の外の文の参照は column: null。
  const req99 = model.undefinedReferences.filter(reference => reference.id === 'REQ-99');
  assert.deepEqual(req99.map(reference => [reference.document, reference.column]), [['23-用語.md', null]]);
  // 定義の無い ID への関係は relations に入れない。
  assert.ok(!model.relations.some(relation => relation.to === 'FN-02' || relation.to === 'REQ-99'));
});

test('warnings: 期待した表が無い時は黙って空にせず、文書と何が無いかを出す', async () => {
  const sources = await fixtureSources();
  const withoutTransitions = replaced(sources, '21-機能と画面.md', '| 操作 | 元の画面 | 行き先の画面 | 条件 | 未決 |', '| 動き | 元 | 先 | 条件 | 未決 |');
  let model = parseRequirementSet(withoutTransitions);
  assert.deepEqual(model.screenTransitions, []);
  assert.deepEqual(model.warnings.map(warning => [warning.document, warning.code]), [['21-機能と画面.md', 'screen-transitions-missing']]);
  assert.match(model.warnings[0].missing, /画面の移り変わり/);
  // まとまりの順の表に無いまとまりと、文書の無いまとまり。
  const renamed = replaced(sources, '10-発送の登録.md', '# 発送の登録\n', '# 発送\n');
  model = parseRequirementSet(renamed);
  assert.deepEqual(model.warnings.map(warning => [warning.document, warning.code]), [
    ['00-目的と範囲.md', 'unit-document-missing'], ['10-発送の登録.md', 'unit-not-ordered'],
  ]);
  assert.deepEqual(model.units.map(unit => [unit.name, unit.order]), [['商品の管理', 0], ['注文の受付', 1], ['発送の登録', 2], ['月次の売上一覧', 3], ['安全と運用', 4], ['発送', null]]);
  assert.equal(model.units[2].path, null);
  // 製品の文書が無い。
  model = parseRequirementSet(sources.filter(source => source.path !== '00-目的と範囲.md'));
  assert.ok(model.warnings.some(warning => warning.document === null && warning.code === 'product-missing'));
});

test('決定性: 同じ入力から 2 回作ったモデルは JSON で一致し、渡す順を変えても同じ', async () => {
  const sources = await fixtureSources();
  const first = JSON.stringify(parseRequirementSet(sources));
  assert.equal(JSON.stringify(parseRequirementSet(sources)), first);
  assert.equal(JSON.stringify(parseRequirementSet(sources.slice().reverse())), first);
  assert.equal(JSON.stringify(await readRequirementSet(FIXTURES)), first);
  // 入力を書き換えない。
  assert.deepEqual(sources, await fixtureSources());
});

test('readRequirementSet: 表示/ は読まず、変更/ は読む。形 3 でない md は ignored に入れる', async t => {
  const root = await scratch(t);
  await cp(FIXTURES, root, { recursive: true });
  // 表示に定義の形の行があっても、重複にも定義にもならない。
  await put(root, '表示/要求一覧.md', '---\ndoc_format: 3\npart: まとまり\n---\n\n# 表示\n\n## 要求\n\n| 要求 | 要求ID |\n|---|---|\n| 写し | REQ-01 |\n| 表示だけ | REQ-77 |\n');
  await put(root, '商品の管理-要件定義.md', '---\ndoc_format: 2\n---\n\n# 形 2 の要件定義\n\nREQ-88\n');
  const model = await readRequirementSet(root);
  assert.deepEqual(model.duplicates, []);
  assert.ok(!Object.hasOwn(model.definitions, 'REQ-77'));
  assert.deepEqual(model.ignored, ['商品の管理-要件定義.md']);
  assert.ok(model.documents.some(document => document.path.startsWith('変更/')));
  assert.ok(!model.documents.some(document => document.path.startsWith('表示/')));
  assert.deepEqual(model.undefinedReferences, []);
});

test('雛形から作った組（intake create --tier 2）を読んでも例外にならず、まとまりと要求・受入条件が入る', async t => {
  const root = await scratch(t, 'harness-model-intake-');
  await installWorkloadCatalog(root);
  t.mock.method(console, 'log', () => {});
  await createIntake(root, { title: '商品の管理', summary: '合成の依頼。実資源へのアクセスはしない。', workload: ['api'], tier: '2' });
  const model = await readRequirementSet(join(root, REQUIREMENTS_DIRECTORY));
  // 新しく作る組は、まとまりの文書のほかに最初の要求の文書（要求/REQ-01-<題>.md）を持つ。
  assert.equal(model.documents.length, 11);
  assert.ok(model.units.some(unit => unit.name === '商品の管理' && unit.path === '10-商品の管理.md' && unit.documents.includes('要求/REQ-01-合成の依頼.md')));
  assert.deepEqual(model.definitions['AC-01'].requirements, ['REQ-01']);
  assert.equal(model.definitions['AC-01'].document, '要求/REQ-01-合成の依頼.md');
  assert.equal(model.definitions['REQ-01'].unit, '商品の管理');
  assert.equal(model.definitions['REQ-01'].document, '要求/REQ-01-合成の依頼.md');
  assert.deepEqual(model.duplicates, []);
  // 雛形の表は「未確定」の行なので、定義は少なく、足りない表は warnings に出る（例外にはしない）。
  assert.ok(Array.isArray(model.warnings));
  assert.ok(model.warnings.every(warning => typeof warning.code === 'string' && typeof warning.missing === 'string'));
  assert.equal(JSON.stringify(await readRequirementSet(join(root, REQUIREMENTS_DIRECTORY))), JSON.stringify(model));
});

test('未決の仮の答えの先頭の候補の記号（「C。…」）を、記号を外した文と recommendationLabel に分ける。記号の無い書き方・候補に無い記号・書いて答える問いは文のまま', async () => {
  const sources = await fixtureSources();
  const issue = (model, id) => model.issues.find(row => row.id === id);
  const model = parseRequirementSet(sources);
  assert.equal(issue(model, 'ISS-01').recommendationLabel, 'C');
  assert.match(issue(model, 'ISS-01').recommendation, /^消さずに「取扱終了」/);
  assert.equal(issue(model, 'ISS-04').recommendationLabel, 'B');
  assert.match(issue(model, 'ISS-04').recommendation, /^発送日。/);
  // 記号の無い今の書き方。
  assert.equal(issue(model, 'ISS-02').recommendationLabel, null);
  assert.match(issue(model, 'ISS-02').recommendation, /^管理者と倉庫担当が在庫数を修正でき/);
  // 書いて答える問い。
  assert.deepEqual([issue(model, 'ISS-17').recommendationLabel, issue(model, 'ISS-17').recommendation], [null, 'おすすめは置かない（人しか知らないため）']);
  // 候補に無い記号は外さない。「B: 」の形も読む。
  const unknown = parseRequirementSet(replaced(sources, '30-未決.md', '| B。発送日。', '| Z。発送日。'));
  assert.deepEqual([issue(unknown, 'ISS-04').recommendationLabel, issue(unknown, 'ISS-04').recommendation.slice(0, 5)], [null, 'Z。発送日']);
  const colon = parseRequirementSet(replaced(sources, '30-未決.md', '| B。発送日。', '| B: 発送日。'));
  assert.deepEqual([issue(colon, 'ISS-04').recommendationLabel, issue(colon, 'ISS-04').recommendation.slice(0, 3)], ['B', '発送日']);
});

// 雛形の表（画面の移り変わり）を足したので、空欄の印だけの行を図にしない。
test('空欄の印だけの行（雛形の「未確定」の行・「該当なし（理由）| — | —」の行）は、画面の移り変わり・状態の移り変わり・今とこれからに入れない。ふつうの行は入る。片方だけ空欄の行は、移り変わりの行に数えず screenTransitionsOpen に入る', async () => {
  const sources = await fixtureSources();
  const base = parseRequirementSet(sources);
  assert.ok(base.screenTransitions.length > 0 && base.stateTransitions.length > 0 && base.businessFlow.length > 0, '材料に 3 つの表の行がある');
  const SCREEN = '| 操作 | 元の画面 | 行き先の画面 | 条件 | 未決 |\n|---|---|---|---|---|\n';
  const STATE = '| 元の状態 | 出来事 | 次の状態 | 誰が | 決まり | 未決 |\n|---|---|---|---|---|---|\n';
  const FLOW = '| 業務 | 今（Excel と電話） | これから | 関連 | 未決 |\n|---|---|---|---|---|\n';
  let changed = replaced(sources, '21-機能と画面.md', SCREEN, `${SCREEN}| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |\n| 該当なし（画面が無い） | — | — | — | — |\n`);
  changed = replaced(changed, '10-注文の受付.md', STATE, `${STATE}| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |\n`);
  changed = replaced(changed, '20-業務フロー.md', FLOW, `${FLOW}| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |\n| — | 今のやり方 | これからのやり方 | — | — |\n`);
  const model = parseRequirementSet(changed);
  assert.deepEqual(model.screenTransitions.map(row => row.action), base.screenTransitions.map(row => row.action), '画面の移り変わりは足す前と同じ行');
  assert.deepEqual(model.stateTransitions.map(row => row.event), base.stateTransitions.map(row => row.event), '状態の移り変わりは足す前と同じ行');
  assert.deepEqual(model.businessFlow.map(row => row.task), base.businessFlow.map(row => row.task), '今とこれからは足す前と同じ行');
  // 表はあるので、表が無い知らせは出ない。
  assert.ok(!model.warnings.some(warning => warning.code === 'screen-transitions-missing'));
  // 片方だけが空欄の印の行は、書きかけとして落とさないが、移り変わりの行には数えない（screenTransitionsOpen に入る。点検が知らせる）。
  const half = parseRequirementSet(replaced(sources, '21-機能と画面.md', SCREEN, `${SCREEN}| 月を選ぶ | UI-06 | — | — | — |\n`));
  assert.equal(half.screenTransitions.length, base.screenTransitions.length);
  assert.deepEqual(half.screenTransitionsOpen.map(row => [row.action, row.from, row.to, row.openSide]), [['月を選ぶ', 'UI-06', '—', 'to']]);
  assert.deepEqual(base.screenTransitionsOpen, []);
  // 表の行が雛形の行だけの時は、移り変わりは 0 行（図を作らない）。
  const only = sources.map(source => (source.path === '21-機能と画面.md'
    ? { path: source.path, text: source.text.replace(/(\| 操作 \| 元の画面 \| 行き先の画面 \| 条件 \| 未決 \|\n\|---\|---\|---\|---\|---\|\n)(?:\|[^\n]*\n)+/, '$1| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |\n') } : source));
  assert.deepEqual(parseRequirementSet(only).screenTransitions, []);
});
