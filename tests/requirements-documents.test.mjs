// 要求の 1 件 1 文書（docs/product/requirements/要求/REQ-NN-<題>.md）の試験。
// 材料は tests/fixtures/requirements-v3/ の写しで、まとまり「発送の登録」の要求 REQ-10 と受入条件 AC-20 を、表の行から要求の文書へ移した組。
// 移した組が、表の行の組と同じ定義・関係・まとまり・点検の結果に読まれること（受入条件 4 の土台）と、
// ファイル名の ID と front matter の id の不一致・表の行との重複が点検の失敗になること（受入条件 3）を確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalBlockers, checkRequirements, templateGaps } from '../tools/lib/requirements-checks.mjs';
import { parseRequirementSet } from '../tools/lib/requirements-model.mjs';
import { productDocumentShape } from '../tools/lib/document-shape.mjs';
import { ID_DOCUMENT_KINDS, idDocumentFileName, idDocumentKind, idFromDocumentName } from '../tools/lib/id-documents.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');

async function fixtureSources(directory = FIXTURES, prefix = '') {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await fixtureSources(join(directory, entry.name), path));
    else if (entry.name.endsWith('.md')) found.push({ path, text: await readFile(join(directory, entry.name), 'utf8') });
  }
  return found;
}
const SOURCES = await fixtureSources();
const UNIT = '10-発送の登録.md';
const REQ_ROW = '| 受付から日数がたっても発送されていない注文が目立つ | REQ-10 | 機能 | 重要 | 1 | 提案 | AI の提案 | G-02 | ISS-48 | 発送漏れに気づけるようにする |\n';
const AC_LINE = SOURCES.find(source => source.path === UNIT).text.split('\n').find(line => line.startsWith('- AC-20: '));
const REQ_PATH = '要求/REQ-10-発送されていない注文が目立つ.md';

function requirementDocument({ id = 'REQ-10' } = {}) {
  return `---
doc_format: 3
part: 要求
id: ${id}
まとまり: 発送の登録
種類: 機能
目標: G-02
出どころ: AI の提案
状態: 提案
優先度: 重要
未決: ISS-48
答える人: 倉庫担当
---

# 受付から日数がたっても発送されていない注文が目立つ

## 説明

発送漏れに気づけるようにする。受付から日数がたった発送待ちの注文を、倉庫担当が一覧の上で見分けられる。

## 業務での使われ方

| 場面 | 誰が | 何をする |
|---|---|---|
| 発送漏れに気づく | 倉庫担当 | 受付から 3 営業日を過ぎた注文の印を見て、先に確かめる |

## 受入条件

${AC_LINE}
`;
}

// REQ-10 の表の行と AC-20 の行をまとまりの文書から除き、要求の文書を足した組。
function moved({ path = REQ_PATH, id = 'REQ-10', keepRow = false } = {}) {
  const sources = SOURCES.map(source => {
    if (source.path !== UNIT) return source;
    let text = source.text;
    assert.equal(text.split(REQ_ROW).length - 1, 1);
    assert.equal(text.split(`${AC_LINE}\n`).length - 1, 1);
    if (!keepRow) text = text.replace(REQ_ROW, '');
    text = text.replace(`${AC_LINE}\n`, '');
    return { path: UNIT, text };
  });
  return [...sources, { path, text: requirementDocument({ id }) }];
}
const check = sources => checkRequirements({ files: sources, model: parseRequirementSet(sources), tier: 3 });
const codes = entries => [...new Set(entries.map(entry => entry.code))].sort();

test('種類の決まり: REQ は part 要求・置き場 要求/・ファイル名 REQ-NN-<題>.md。ファイル名から ID を読み、題からファイル名を作る', () => {
  const spec = idDocumentKind('要求');
  assert.equal(spec, ID_DOCUMENT_KINDS.REQ);
  assert.equal(idDocumentKind('REQ'), spec);
  assert.equal(idFromDocumentName(spec, '要求/REQ-07-売上を地域で見る.md'), 'REQ-07');
  assert.equal(idFromDocumentName(spec, 'REQ-07.md'), 'REQ-07');
  assert.equal(idFromDocumentName(spec, 'FN-07-売上.md'), null);
  assert.equal(idDocumentFileName(spec, 'REQ-03', '地域別の売り上げを/月ごとに見る'), 'REQ-03-地域別の売り上げを-月ごとに見る.md');
  assert.throws(() => idDocumentFileName(spec, 'FN-03', '題'));
});

test('要求の文書は表の行と同じ定義に読まれる: 種類・まとまり・関係・まとまりの要求と受入条件・受入条件の要求', () => {
  const table = parseRequirementSet(SOURCES), document = parseRequirementSet(moved());
  assert.deepEqual(document.duplicates, []);
  const definition = document.definitions['REQ-10'];
  assert.equal(definition.document, REQ_PATH);
  assert.equal(definition.kind, 'REQ');
  assert.equal(definition.unit, '発送の登録');
  assert.equal(definition.section.h2, '要求');
  assert.equal(definition.name, '受付から日数がたっても発送されていない注文が目立つ');
  assert.equal(definition.status, '提案');
  assert.equal(definition.source, 'AI の提案');
  const targets = model => model.relations.filter(relation => relation.from === 'REQ-10').map(relation => relation.to).sort();
  assert.deepEqual(targets(document), targets(table));
  const incoming = model => (model.incoming['REQ-10'] ?? []).map(entry => entry.id).sort();
  assert.deepEqual(incoming(document), incoming(table));
  assert.equal(document.definitions['AC-20'].document, REQ_PATH);
  assert.equal(document.definitions['AC-20'].unit, '発送の登録');
  assert.deepEqual(document.definitions['AC-20'].requirements, ['REQ-10']);
  const unitOf = model => model.units.find(unit => unit.name === '発送の登録');
  assert.deepEqual([...unitOf(document).requirements].sort(), [...unitOf(table).requirements].sort());
  assert.deepEqual([...unitOf(document).acceptance].sort(), [...unitOf(table).acceptance].sort());
  assert.deepEqual(unitOf(document).documents, [REQ_PATH]);
  assert.equal(document.documents.find(entry => entry.path === REQ_PATH).owner, '発送の登録');
  assert.deepEqual(document.warnings.filter(warning => warning.document === REQ_PATH), []);
});

test('要求の文書へ移した組の点検の結果は、表の行の組と同じ（失敗の code が増えない）', () => {
  const before = check(SOURCES), after = check(moved());
  assert.deepEqual(codes(after.errors), codes(before.errors), JSON.stringify(after.errors.filter(entry => !before.errors.some(other => other.code === entry.code)), null, 1));
  assert.deepEqual(after.errors.filter(entry => entry.document === REQ_PATH), []);
});

test('ファイル名の ID と front matter の id が違うと、形の検査と点検が失敗する（id-document-name-mismatch）', () => {
  const sources = moved({ path: '要求/REQ-11-発送されていない注文が目立つ.md' });
  const errors = check(sources).errors.filter(entry => entry.code === 'form3-grammar');
  assert.ok(errors.some(entry => /id-document-name-mismatch/.test(entry.detail)), JSON.stringify(errors));
  const shape = productDocumentShape(requirementDocument(), 'requirements', 'docs/product/requirements/要求/REQ-11-題.md');
  assert.deepEqual(shape.filter(item => item.level === 'error').map(item => item.code), ['id-document-name-mismatch']);
  assert.deepEqual(productDocumentShape(requirementDocument(), 'requirements', `docs/product/requirements/${REQ_PATH}`).filter(item => item.level === 'error'), []);
});

test('置き場が 要求/ の直下でない要求の文書と、名前の形の違う要求の文書は format3-location', () => {
  for (const path of ['docs/product/requirements/REQ-10-題.md', 'docs/product/requirements/要求/下/REQ-10-題.md', 'docs/product/requirements/要求/要求10.md']) {
    assert.deepEqual(productDocumentShape(requirementDocument(), 'requirements', path).filter(item => item.level === 'error').map(item => item.code), ['format3-location'], path);
  }
});

test('同じ ID が表の行と要求の文書の両方にあると重複で失敗する（duplicate-id）', () => {
  const result = check(moved({ keepRow: true }));
  assert.ok(result.errors.some(entry => entry.code === 'duplicate-id' && entry.id === 'REQ-10'), JSON.stringify(codes(result.errors)));
});

test('要求の文書の必須の節（説明・業務での使われ方・受入条件）が無いと missing-section。まとまりの文書は要求の表と受入条件の節をそろえて持つ', () => {
  const noExplanation = requirementDocument().replace('## 説明\n', '## 説明の文\n');
  assert.deepEqual(productDocumentShape(noExplanation, 'requirements', `docs/product/requirements/${REQ_PATH}`).filter(item => item.level === 'error').map(item => item.code), ['missing-section']);
  const unit = SOURCES.find(source => source.path === UNIT).text;
  const withoutAcceptance = unit.slice(0, unit.indexOf('## 受入条件')) + unit.slice(unit.indexOf('## このまとまりで決めないこと'));
  assert.ok(productDocumentShape(withoutAcceptance, 'requirements', `docs/product/requirements/${UNIT}`).some(item => item.code === 'unit-requirements-pair'));
});

test('受入条件の読み手（collectAcceptance）: まとまりの文書と、まとまりに結ぶ要求の文書の受入条件を 1 つの関数で集める。凍結の組に要求の文書が入る', async () => {
  const { collectAcceptance } = await import('../tools/lib/requirement-acceptance.mjs');
  const { verdictArtifacts } = await import('../tools/lib/verdict.mjs');
  const sources = moved();
  const unit = sources.find(source => source.path === UNIT);
  const requirement = sources.find(source => source.path === REQ_PATH);
  const other = { path: '要求/REQ-31-別のまとまり.md', text: requirementDocument({ id: 'REQ-31' }).replace('まとまり: 発送の登録', 'まとまり: 注文の受付').replaceAll('AC-20', 'AC-46') };
  const collected = collectAcceptance(unit, [requirement, other]);
  assert.deepEqual(collected.definitions.map(entry => entry.id), ['AC-17', 'AC-18', 'AC-19', 'AC-20']);
  assert.equal(collected.definitions.at(-1).document, REQ_PATH);
  assert.deepEqual(collected.documents, [REQ_PATH]);
  // 受入条件の節の無いまとまりの文書（要求を文書に書く組）でも、結ぶ要求の文書から読む。結ぶ物が無ければ今までどおり断る。
  const bare = { path: UNIT, text: unit.text.slice(0, unit.text.indexOf('## 受入条件')) };
  assert.deepEqual(collectAcceptance(bare, [requirement]).definitions.map(entry => entry.id), ['AC-20']);
  assert.throws(() => collectAcceptance(bare, []), /No acceptance criteria/);
  // 同じ AC がまとまりの文書と要求の文書の両方にあれば断る。
  assert.throws(() => collectAcceptance(SOURCES.find(source => source.path === UNIT), [requirement]), /Duplicate acceptance criterion AC-20/);
  const verdict = { requirement: 'docs/product/requirements/10-発送の登録.md', requirementDocuments: [`docs/product/requirements/${REQ_PATH}`], testSpecs: [], items: [] };
  assert.ok(verdictArtifacts(verdict).includes(`docs/product/requirements/${REQ_PATH}`));
});

test('回答の画面の伏せ: 答えで中身が決まる要求の文書は、答える人の画面で本文の全体を伏せ、結ぶ重い未決が決まった後は本文を出す', async () => {
  const { renderRequirementViews } = await import('../tools/lib/requirements-views.mjs');
  // 材料の受注担当の画面で伏せる要求 REQ-14（結ぶ重い未決 ISS-03 を受注担当が作る前に答える）を、表の行から要求の文書へ移す。
  const unitPath = '10-注文の受付.md';
  const row = '| 取引先（名前・住所）を登録・変更できる | REQ-14 | 機能 | 必須 | 1 | 提案 | AI の提案 | — | ISS-03 | 注文に取引先が要るが、登録する手段が依頼に無い |\n';
  const path = '要求/REQ-14-取引先を登録できる.md';
  const explanation = '取引先の名前と住所を一度だけ登録し、注文のたびに選べるようにする。';
  const usage = '新しい取引先から初めての注文が来た時に登録する';
  const document = `---\ndoc_format: 3\npart: 要求\nid: REQ-14\nまとまり: 注文の受付\n種類: 機能\n目標: —\n出どころ: AI の提案\n状態: 提案\n優先度: 必須\n未決: ISS-03\n答える人: 受注担当\n---\n\n# 取引先（名前・住所）を登録・変更できる\n\n## 説明\n\n${explanation}\n\n## 業務での使われ方\n\n| 場面 | 誰が | 何をする |\n|---|---|---|\n| ${usage} | 受注担当 | 取引先の一覧に足す |\n\n## 受入条件\n\n採ると決まってから書きます（ISS-03）。\n`;
  const sources = SOURCES.map(source => {
    if (source.path !== unitPath) return source;
    assert.equal(source.text.split(row).length - 1, 1, '材料の前提: REQ-14 の表の行');
    return { path: unitPath, text: source.text.replace(row, '') };
  }).concat([{ path, text: document }]);
  assert.equal(parseRequirementSet(sources).definitions['REQ-14'].document, path, '材料の前提: REQ-14 は要求の文書から読む');
  const pageOf = views => views.get('回答-受注担当.html');
  const dataOf = page => JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(page)[1]);
  // 伏せる: 画面の HTML（埋めたデータを含む）と回答用紙の md に、説明の節の文も業務での使われ方の文も出ない。
  const hiddenViews = renderRequirementViews(sources, { tier: 3 });
  const hiddenRow = dataOf(pageOf(hiddenViews)).ai.find(entry => entry.id === 'REQ-14');
  assert.ok(hiddenRow && hiddenRow.hidden && !hiddenRow.markable, JSON.stringify(hiddenRow));
  for (const text of [explanation, usage]) {
    assert.ok(!pageOf(hiddenViews).includes(text), `伏せた時は画面の HTML に本文が出ない: ${text}`);
    assert.ok(!hiddenViews.get('回答用紙-受注担当.md').includes(text), `伏せた時は回答用紙の md に本文が出ない: ${text}`);
  }
  // 結ぶ重い未決 ISS-03 が決まると（答えの後）、行を伏せず、本文の全体（説明・業務での使われ方）を出す。
  const answered = sources.map(source => {
    if (source.path !== '30-未決.md') return source;
    const next = source.text.replace(/^(\| 取引先（名前・住所）をどこで登録するか \| ISS-03 \|.*\| )未決 \|$/m, '$1決定 |');
    assert.notEqual(next, source.text, '材料の前提: ISS-03 の状態の列');
    return { path: source.path, text: next };
  });
  const shownViews = renderRequirementViews(answered, { tier: 3 });
  const shownRow = dataOf(pageOf(shownViews)).ai.find(entry => entry.id === 'REQ-14');
  assert.ok(shownRow && !shownRow.hidden && shownRow.markable, JSON.stringify(shownRow));
  for (const text of [explanation, usage]) {
    assert.ok(shownRow.text.includes(text), `答えの後は行の文に本文がある: ${text}`);
    assert.ok(pageOf(shownViews).includes(text), `答えの後は画面の HTML に本文が出る: ${text}`);
  }
  assert.equal(shownRow.text.split(' — 出どころ: ')[0], '取引先（名前・住所）を登録・変更できる', '行の名前（印の指紋の文）は今までどおり');
});

test('要求一覧（AC-05）: md と HTML ができ、要求ごとに定義のある文書へのリンク（文書の列）と、業務の決まり・非機能の一覧を持つ。HTML は script も外のリソースも持たない', async () => {
  const { renderRequirementViews } = await import('../tools/lib/requirements-views.mjs');
  const views = renderRequirementViews(moved(), { tier: 3 });
  const md = views.get('要求一覧.md'), page = views.get('要求一覧.html');
  assert.ok(md && page, [...views.keys()].filter(name => name.startsWith('要求')).join(','));
  const fileName = REQ_PATH.split('/').pop();
  assert.ok(md.includes(`[${fileName}](<../${REQ_PATH}>)`), '要求の文書へのリンク');
  assert.ok(md.includes('[10-注文の受付.md](<../10-注文の受付.md>)'), '表の行の要求はまとまりの文書へのリンク');
  assert.match(md, /^## 業務の決まりの一覧$/m);
  assert.match(md, /^## 非機能の一覧$/m);
  assert.match(md, /\| BR-03 \|/);
  assert.match(md, /\| NF-\d+ \|/);
  assert.ok(page.includes(`<a href="${encodeURI(`../${REQ_PATH}`)}">${fileName}</a>`), '頁の文書の列は <a>');
  assert.match(page, /<h2>業務の決まりの一覧<\/h2>/);
  assert.match(page, /<h2>非機能の一覧<\/h2>/);
  assert.doesNotMatch(page, /<script|<link|src=|https?:\/\//i);
});

// 移した組の要求の文書の文字列を 1 か所だけ置き換えた写し（置き換え元がちょうど 1 か所あることを確かめる）。
function movedWith(from, to) {
  return moved().map(source => {
    if (source.path !== REQ_PATH) return source;
    assert.equal(source.text.split(from).length - 1, 1, `${REQ_PATH} に「${from}」がちょうど 1 か所ある`);
    return { path: REQ_PATH, text: source.text.replace(from, to) };
  });
}
const lineOf = (sources, needle) => sources.find(source => source.path === REQ_PATH).text.split('\n').findIndex(line => line.startsWith(needle)) + 1;

test('要求の文書の欄に表の行と同じ「未決の語の点検」を当てる: 目標が未定で未決が — なら undecided-without-issue。開いた未決を指せば通る', () => {
  const undecided = movedWith('目標: G-02\n', '目標: 未定\n').map(source => (source.path === REQ_PATH ? { ...source, text: source.text.replace('未決: ISS-48\n', '未決: —\n') } : source));
  const errors = check(undecided).errors;
  assert.deepEqual(codes(errors), ['undecided-without-issue']);
  const [entry] = errors;
  assert.deepEqual([entry.document, entry.line, entry.id], [REQ_PATH, lineOf(undecided, '目標:'), 'REQ-10'], '場所は要求の文書の目標の欄');
  // 表の行で同じ物（目標が未定・未決が —）も失敗する（要求の文書と表の行で扱いがそろう）。
  const tableRow = SOURCES.map(source => (source.path === UNIT ? { ...source, text: source.text.replace(REQ_ROW, REQ_ROW.replace('| G-02 | ISS-48 |', '| 未定 | — |')) } : source));
  assert.deepEqual(codes(check(tableRow).errors), ['undecided-without-issue']);
  // 未決の欄が開いた未決（ISS-48）を指していれば、未定の目標は失敗にしない。
  assert.deepEqual(check(movedWith('目標: G-02\n', '目標: 未定\n')).errors, []);
});

test('要求の文書の欄と受入条件の本文に「雛形の残りの点検」を当てる: 目標・優先度・受入条件が「未確定」なら template-row-left', () => {
  const goal = movedWith('目標: G-02\n', '目標: 未確定\n');
  const goalErrors = check(goal).errors;
  assert.deepEqual(codes(goalErrors), ['template-row-left']);
  assert.deepEqual(goalErrors.map(entry => [entry.document, entry.line, entry.id]), [[REQ_PATH, lineOf(goal, '目標:'), 'REQ-10']]);
  const priority = movedWith('優先度: 重要\n', '優先度: 未確定\n');
  assert.deepEqual(check(priority).errors.map(entry => [entry.code, entry.line]), [['template-row-left', lineOf(priority, '優先度:')]]);
  const acceptance = movedWith(`${AC_LINE}\n`, '- AC-20: 未確定（要求: REQ-10）\n');
  const acceptanceErrors = check(acceptance).errors;
  assert.deepEqual(codes(acceptanceErrors), ['template-row-left']);
  assert.deepEqual(acceptanceErrors.map(entry => [entry.document, entry.line, entry.id]), [[REQ_PATH, lineOf(acceptance, '- AC-20:'), 'AC-20']]);
  // まとまりの文書の受入条件の本文が「未確定」のままでも同じ（表の行の組）。
  const unitAcceptance = SOURCES.map(source => (source.path === UNIT ? { ...source, text: source.text.replace(AC_LINE, '- AC-20: 未確定（要求: REQ-10）') } : source));
  assert.deepEqual(codes(check(unitAcceptance).errors), ['template-row-left']);
  // 承認の止め（templateGaps の templateRows）にも同じ物が入る。
  assert.deepEqual(templateGaps(parseRequirementSet(goal)).templateRows.map(row => row.id), ['REQ-10']);
});

test('要求の文書の雛形の残りは、属するまとまり（front matter の まとまり）の承認だけを止め、ほかのまとまりの承認は止めない', () => {
  const blockedUnits = sources => {
    const model = parseRequirementSet(sources);
    return model.units.map(unit => unit.name).filter(unit => approvalBlockers({ model, verified: [], unit }).templateRows.length > 0);
  };
  assert.deepEqual(blockedUnits(moved()), [], '書きかけの無い組はどのまとまりも止めない');
  // 欄・受入条件の本文・業務での使われ方の雛形の行のどれが「未確定」でも、止まるのは要求の文書の属する「発送の登録」だけ。
  for (const [from, to] of [
    ['目標: G-02\n', '目標: 未確定\n'],
    [`${AC_LINE}\n`, '- AC-20: 未確定（要求: REQ-10）\n'],
    ['| 発送漏れに気づく | 倉庫担当 | 受付から 3 営業日を過ぎた注文の印を見て、先に確かめる |', '| 未確定 | 未確定 | 未確定 |'],
  ]) {
    assert.deepEqual(blockedUnits(movedWith(from, to)), ['発送の登録'], to);
  }
});

test('属するまとまりの無い・空・一覧に無い名前の要求の文書の雛形の残りは、全部のまとまりの承認を止める（閉じる側）', () => {
  const blockedUnits = sources => {
    const model = parseRequirementSet(sources);
    return model.units.map(unit => unit.name).filter(unit => approvalBlockers({ model, verified: [], unit }).templateRows.length > 0);
  };
  const all = parseRequirementSet(moved()).units.map(unit => unit.name);
  assert.ok(all.length > 1, '材料の前提: まとまりが 2 つ以上');
  for (const owner of ['', 'まとまり: \n', 'まとまり: 発送登録\n']) {
    const sources = movedWith('まとまり: 発送の登録\n', owner).map(source => (source.path === REQ_PATH ? { ...source, text: source.text.replace('目標: G-02\n', '目標: 未確定\n') } : source));
    assert.deepEqual(blockedUnits(sources), all, JSON.stringify(owner));
  }
  // 一覧にある別のまとまりに属する時は、そのまとまりだけ。
  const other = movedWith('まとまり: 発送の登録\n', 'まとまり: 注文の受付\n').map(source => (source.path === REQ_PATH ? { ...source, text: source.text.replace('目標: G-02\n', '目標: 未確定\n') } : source));
  assert.deepEqual(blockedUnits(other), ['注文の受付']);
});

// ---- 雛形（21 の画面の移り変わりの表・00 の題と冒頭）と、決まりの置き場と、手順書の大きさ ----

const readRepository = path => readFile(join(repository, path), 'utf8').then(text => text.replaceAll('\r\n', '\n'));

test('雛形 functions-screens: 「画面の移り変わり」の表を「未確定」の行つきで持ち、その行は雛形の残り（template-row-left）に数えるが、図にはしない', async () => {
  const template = await readRepository('harness/templates/requirements-v3/functions-screens.md');
  assert.match(template, /\n## 画面の移り変わり\n\n[^\n]*画面が 1 つでも[^\n]*\n\n\| 操作 \| 元の画面 \| 行き先の画面 \| 条件 \| 未決 \|\n\|---\|---\|---\|---\|---\|\n\| 未確定 \| 未確定 \| 未確定 \| 未確定 \| 未確定 \|\n$/);
  for (const word of ['（はじめ）', '該当なし（理由）', '道具がこの表から図を作ります']) assert.ok(template.includes(word), word);
  const text = template.replace('{{created}}', '2026-12-25').replace('{{updated}}', '2026-12-25');
  const model = parseRequirementSet([{ path: '21-機能と画面.md', text }]);
  assert.deepEqual(model.screenTransitions, [], '雛形の行は移り変わりに入れない（「未確定 → 未確定」の図を作らない）');
  assert.ok(!model.warnings.some(warning => warning.code === 'screen-transitions-missing'), '表はあるので、表が無い知らせは出ない');
  const rows = templateGaps(model).templateRows.filter(row => row.document === '21-機能と画面.md');
  assert.equal(rows.length, 3, '機能・画面・画面の移り変わりの雛形の行');
  assert.ok(rows.some(row => /画面の移り変わり の表/.test(row.detail)), JSON.stringify(rows.map(row => row.detail)));
});

test('雛形 product: 題は「— 目的と範囲」、冒頭は何の文書かと図・一覧の場所で、AI 向けの書き方の決まり（手順書と逆の 2 行を含む）を持たない。展開が頼る 3 つの節の形は残る', async () => {
  const template = await readRepository('harness/templates/requirements-v3/product.md');
  assert.match(template, /^# \{\{product\}\} — 目的と範囲$/m);
  assert.doesNotMatch(template, /^# .* — 製品$/m);
  for (const gone of ['書き方の決まり:', '機能の行に要求', 'まとまりの文書（10-<機能名>.md）の「## 受入条件」', '表の外の行の行頭に ID を置きません']) assert.ok(!template.includes(gone), `「${gone}」が無い`);
  for (const word of ['最初に読む文書です', '図で全体を見る', '表示/承認の1枚-<まとまり>.html', '表示/要求一覧.html', 'DOCUMENTATION_STANDARD.md', '形 3 の要件の正本の書き方']) assert.ok(template.includes(word), word);
  // 題と最初の節の間は、説明の 2 段落だけ（箇条書きを置かない）。
  const intro = template.slice(template.indexOf('# {{product}}'), template.indexOf('## 背景と目的'));
  assert.doesNotMatch(intro, /^- /m);
  // 展開（intake expand）が骨子の文を入れる 3 つの節の形。
  assert.ok(template.includes('## 背景と目的\n\n未確定\n'));
  assert.ok(template.includes('## 利用者と関係者\n\n| 呼び名 | 役割 | 人数 | 使う場面 |\n|---|---|---|---|\n| 未確定 | 未確定 | 未確定 | 未確定 |'));
  assert.ok(template.includes('## 範囲\n\n| 範囲 | 作る・作らない | 理由 |\n|---|---|---|\n| 未確定 | 未確定 | 未確定 |'));
  assert.match(template, /^part: 製品$/m);
});

test('形 3 の要件の正本の書き方は、配る文書 DOCUMENTATION_STANDARD の 1 か所にあり、手順書（define-work）と同じ向きに書く', async () => {
  const standard = await readRepository('docs/harness/operations/DOCUMENTATION_STANDARD.md');
  assert.equal(standard.split('### 形 3 の要件の正本の書き方').length - 1, 1, '節は 1 か所');
  const section = standard.slice(standard.indexOf('### 形 3 の要件の正本の書き方'), standard.indexOf('\n## 書かないもの'));
  for (const word of [
    'ID は 2 列目に置く', '21 の機能の行に要求の列を持たない', '要求の文書（`要求/REQ-NN-<題>.md`）の「## 受入条件」の節に「- AC-NN: 本文」の行で書く',
    'requirements id --kind 種類', '近い行の「未決」の列にその ID を書く', '画面が 1 つでも書く', '入口の行の元の画面は「（はじめ）」', '道具が `表示/` に作る',
  ]) assert.ok(section.includes(word), word);
  // 手順書と逆の 2 行（前の雛形の文）を持たない。
  for (const gone of ['機能の行に要求、', 'まとまりの文書（10-<機能名>.md）の「## 受入条件」']) assert.ok(!section.includes(gone), gone);
  // 手順書は同じ向き（受入条件は要求の文書に。21 の機能の行に要求の列を持たない）。
  const skill = await readRepository('harness/skills/define-work/SKILL.md');
  assert.match(skill, /21 の機能の行に要求の列を持たない|機能の行には要求を書かない|機能の行に要求の列を持たない/);
});

test('手順書 define-work: 画面の移り変わりの表を書く 1 行と、図の場所（tell）を伝える 1 行があり、大きさは 63,338 バイト以下', async () => {
  const bytes = await readFile(join(repository, 'harness/skills/define-work/SKILL.md'));
  assert.ok(bytes.length <= 63338, `define-work の SKILL.md は ${bytes.length} バイト（上限 63,338）`);
  const skill = bytes.toString('utf8');
  assert.ok(skill.includes('  - 画面が 1 つでも、21 の「画面の移り変わり」の表を書く（画面は ID、入口の行の元の画面は「（はじめ）」）。表は消さない（道具が図にする）。'));
  assert.ok(skill.includes('- 図の場所: 回答の画面を渡す時は、`requirements views --write` の出力の `tell`（図のある頁）も伝える。'));
  // 引いた 3 文と同じ意味の文は、手順書の別の所に残っている。
  for (const kept of ['未決が 3 件以上、重い問いが 1 件でも、または流れ・画面を見比べる物がある時は、回答の画面', '展開の後の重い問いは会話で答えさせない']) assert.ok(skill.includes(kept), kept);
  assert.match(skill, /一覧・追跡表・絵・HTML を AI が書かず/);
});
