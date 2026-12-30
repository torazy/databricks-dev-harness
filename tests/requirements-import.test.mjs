// 回答の画面の書き出しの取り込み（tools/lib/requirements-import.mjs、CLI の requirements import・views・check）と、
// 回答の記録の取り込みの節の照合（checkAnswerImports）・前提の印の反映の点検の試験。
// 材料は tests/fixtures/requirements-v3/（架空の商品管理アプリの正本の組）を一時のフォルダーに写して使う。材料は書き換えない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSWER_IMPORT_ERROR_CODES, ANSWER_IMPORT_RECORD_NAME, MARK_PRINT_COLUMN, checkRequirements, markRowFingerprint } from '../tools/lib/requirements-checks.mjs';
import { ANSWER_EXPORT_FORMAT, ANSWER_EXPORT_LIMIT_BYTES, answerExportSha, importAnswerExport, parseAnswerExport } from '../tools/lib/requirements-import.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { SET_CHECK_ERROR_CODES, VIEW_RECORD_NAME, checkRequirementSet, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { runAnswerPage } from './helpers/fake-dom.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');
const SET = 'docs/product/requirements';
const ANSWERS = '01-回答の記録.md';
const temporaryBase = await realpath(tmpdir());

// 案件の根を一時のフォルダーに作り、材料の正本の組を docs/product/requirements に写して表示を書く。
async function project(t, { tools = false } = {}) {
  const root = await mkdtemp(join(temporaryBase, 'harness-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(FIXTURES, join(root, SET), { recursive: true });
  if (tools) {
    for (const path of ['tools', 'harness', 'package.json']) await cp(join(repository, path), join(root, path), { recursive: true });
  }
  await writeRequirementViews(join(root, SET), { tier: 3 });
  return { root, dir: join(root, SET) };
}

// 正本から作った回答用紙（答える人の分）と、画面が埋めるデータ。
async function sheetFor(dir, person) {
  const views = renderRequirementViews(await readRequirementSources(dir), { tier: 3 });
  const record = JSON.parse(views.get(VIEW_RECORD_NAME));
  const sheet = record.answerSheets.find(entry => entry.answerer === person);
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(views.get(sheet.page))[1]);
  return { sheet, data };
}

// 画面の payload() と同じ形の書き出し。answers は ID → 問いの答え、marks は ID → 印。
function exportOf({ sheet, data }, { answers = {}, marks = {}, version = sheet.version, other = '' } = {}) {
  const questions = data.qs.map(question => ({
    id: question.id, n: question.n, heavy: question.heavy, choice: null, text: '', who: '', firstChoice: null, sawAi: false, changedAfterAi: false, ...answers[question.id],
  }));
  const markRows = data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: null, note: '', ...marks[row.id] }));
  const figures = data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' }));
  return {
    format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version, exportedAt: '2026-12-06T00:00:00.000Z',
    questions, marks: markRows, figures, figureNote: '', walks: [], walkNote: '', other,
    counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 },
    unconfirmed: questions.filter(question => !question.choice).map(question => ({ kind: 'question', id: question.id, n: question.n, heavy: question.heavy })),
  };
}
async function putExport(root, value, name = 'export.json') {
  const path = join(root, name);
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  return path;
}
// 正本の組のフォルダーの全部のファイル（表示/ を除く）のバイト。
async function snapshot(dir, prefix = '') {
  const files = new Map();
  for (const entry of await readdir(prefix ? join(dir, prefix) : dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { if (path !== '表示') for (const [key, value] of await snapshot(dir, path)) files.set(key, value); }
    else files.set(path, await readFile(join(dir, path)));
  }
  return files;
}
async function replaceOnce(path, from, to) {
  const text = await readFile(path, 'utf8');
  assert.equal(text.split(from).length - 1, 1, `${path} に「${from}」がちょうど 1 か所ある`);
  await writeFile(path, text.replace(from, to), 'utf8');
}
const setCodes = async (dir, tier = 3) => [...new Set((await checkRequirementSet(dir, { tier })).errors.map(entry => entry.code))].sort();
const importRows = async dir => parseRequirementSet(await readRequirementSources(dir)).answers.filter(answer => answer.section.h2?.startsWith('画面からの取り込み'));

// 材料の 経理 の回答用紙で使う問いと行（重い問い ISS-04 は表示の ア・イ を正本の A・B に付け直す。BR-15 は AI が足した重い業務の決まり）。
const ISSUE = 'ISS-04', RULE = 'BR-15';
const RULE_ROW = '| BR-15 | REQ-11, REQ-12 | 提案 | AI の提案（Q-04 の「合計が一致する」から） |';

test('取り込みの点検の code は、正本の組の点検の code の一覧に入っている', () => {
  for (const code of ANSWER_IMPORT_ERROR_CODES) assert.ok(SET_CHECK_ERROR_CODES.includes(code), code);
  assert.deepEqual(ANSWER_IMPORT_ERROR_CODES, ['answer-import-changed', 'answer-import-unrecorded', 'answer-import-missing', 'heavy-mark-not-from-screen', 'heavy-answer-not-from-screen']);
});

test('材料の写しに表示を書くと、正本の組の点検は段 2・3 とも失敗 0 件（取り込みの記録が無い時）', async t => {
  const { dir } = await project(t);
  assert.deepEqual(await setCodes(dir, 3), []);
  await writeRequirementViews(dir, { tier: 2 });
  assert.deepEqual(await setCodes(dir, 2), []);
});

test('表示の記号を正本の記号に戻して候補の文を添え（最初の答えも）、経路に file の控えを残し、回答の記録と取り込みの記録と表示/ のほかは変えない', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const relabel = sheet.sheet.relabels[ISSUE];
  assert.deepEqual(relabel, { ア: 'A', イ: 'B' }, '材料の付け直し（変わったら試験の前提を見直す）');
  const before = await snapshot(dir);
  const exported = exportOf(sheet, { answers: { [ISSUE]: { choice: 'イ', firstChoice: 'ア', sawAi: true, changedAfterAi: true, text: '経理の締めに合わせる | 2 行目\nの補足' } } });
  const result = await importAnswerExport(root, { file: await putExport(root, exported), tier: 3 });
  assert.equal(result.status, 'imported');
  assert.equal(result.exportSha, answerExportSha(parseAnswerExport(JSON.stringify(exported))));
  assert.match(result.heading, new RegExp(`^画面からの取り込み（経理、版 ${sheet.sheet.version}、書き出し ${result.exportSha}）$`));

  const after = await snapshot(dir);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(path => !before.get(path)?.equals(after.get(path) ?? Buffer.alloc(0))).sort();
  assert.deepEqual(changed, [ANSWERS, ANSWER_IMPORT_RECORD_NAME].sort(), '回答の記録と取り込みの記録だけが変わる');
  assert.ok((await readFile(join(dir, ANSWERS), 'utf8')).startsWith(before.get(ANSWERS).toString('utf8')), '回答の記録は後ろに足すだけ');

  const rows = await importRows(dir);
  const row = rows.find(answer => answer.id === ISSUE);
  assert.equal(row.answer, 'B: 発送日の月。補足: 経理の締めに合わせる | 2 行目<br>の補足', '表示の イ は正本の B。セルの | と改行は逃がして読める');
  assert.equal(row.columns['正本の記号'], 'B');
  assert.equal(row.columns['最初の答え'], 'A', '最初の答えも正本の記号に戻す');
  assert.equal(row.columns['見立てを見た'], 'はい');
  assert.equal(row.columns['見た後に変えた'], 'はい');
  assert.equal(row.columns['経路'], 'screen（file の控え）');
  assert.equal(row.columns['版'], sheet.sheet.version);
  assert.equal(row.columns['書き出し'], result.exportSha);
  assert.equal(row.answeredBy, '経理');
  // 答えの無い問い・印の無い行・伏せた行は「確かめていない」の行（答えの列は空で、答えに数えない）。
  const unanswered = rows.find(answer => answer.id === 'ISS-11');
  assert.equal(unanswered.answer, '—', '答えの列は空（—）');
  assert.match(unanswered.question, /（確かめていない）$/);
  const hidden = rows.find(answer => answer.id === 'BR-07');
  assert.match(hidden.question, /答えの後に書きます/);
  assert.equal(hidden.answer, '—');
  assert.equal(rows.find(answer => answer.id === RULE).answer, '—', '印の無い行');
  assert.equal(rows.find(answer => answer.id === RULE).columns['印'], '—');

  const record = JSON.parse(await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'));
  assert.equal(record.sections.length, 1);
  assert.deepEqual(Object.keys(record.sections[0]).sort(), ['answerer', 'document', 'exportSha', 'heading', 'linkRequired', 'route', 'sectionSha256', 'version']);
  assert.equal(record.sections[0].route, 'screen（file の控え）');
  assert.doesNotMatch(JSON.stringify(record), /20\d\d-\d\d-\d\dT/, '作った日時を入れない');
  // 表示は作り直して書いてある（取り込みの記録の照合と表示の一致は通り、残るのは答えの反映の漏れと、
  // 人が書いた文の行き先（取り込んだ直後は、AI がまだ行き先を書いていない）だけ）。
  assert.deepEqual(await setCodes(dir), ['answer-not-reflected', 'human-words-unlinked']);
});

test('同じ書き出しを 2 回取り込んでも 1 回分だけ（2 回目は取り込み済み）。版の違う書き出しは断り、回答の記録を変えない', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const exported = exportOf(sheet, { answers: { [ISSUE]: { choice: 'ア', firstChoice: 'ア' } } });
  const file = await putExport(root, exported);
  const first = await importAnswerExport(root, { file, tier: 3 });
  const text = await readFile(join(dir, ANSWERS));
  const record = await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME));
  const second = await importAnswerExport(root, { file, tier: 3 });
  assert.equal(second.status, 'already');
  assert.equal(second.exportSha, first.exportSha);
  assert.ok((await readFile(join(dir, ANSWERS))).equals(text));
  assert.ok((await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME))).equals(record));
  assert.equal((await importRows(dir)).filter(answer => answer.id === ISSUE).length, 1);

  const stale = exportOf(sheet, { version: '0123456789ab', answers: { [ISSUE]: { choice: 'イ' } } });
  await assert.rejects(importAnswerExport(root, { file: await putExport(root, stale, 'stale.json'), tier: 3 }), /版 0123456789ab .*違う.*作り直し.*答え直/s);
  assert.ok((await readFile(join(dir, ANSWERS))).equals(text), '断った時は回答の記録を変えない');
});

test('形の違う書き出し・64 KiB を超える物・重い問いの「おすすめでよい」・用紙と合わない問いや答える人は断り、回答の記録を変えない', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const base = await readFile(join(dir, ANSWERS));
  const cases = [
    ['JSON でない', '【要件の回答】ISS-04: B', /JSON として読めない/],
    ['知らない鍵', { ...exportOf(sheet), extra: 1 }, /知らない鍵/],
    ['format が違う', { ...exportOf(sheet), format: 'requirements-answer/2' }, /format/],
    ['重い問いの rec', exportOf(sheet, { answers: { [ISSUE]: { choice: 'rec' } } }), /重い問い ISS-04/],
    ['用紙に無い記号', exportOf(sheet, { answers: { [ISSUE]: { choice: 'A' } } }), /記号/],
    ['問いの ID が違う', (() => { const value = exportOf(sheet); value.questions[0].id = 'ISS-99'; return value; })(), /合わない/],
    ['印の行の ID が違う', (() => { const value = exportOf(sheet); value.marks[0].id = 'BR-99'; return value; })(), /合わない/],
    ['知らない答える人', { ...exportOf(sheet), person: '社長' }, /答える人/],
    ['大きすぎる', { ...exportOf(sheet), other: 'あ'.repeat(ANSWER_EXPORT_LIMIT_BYTES) }, /バイトを超える/],
  ];
  for (const [label, value, pattern] of cases) {
    await assert.rejects(importAnswerExport(root, { file: await putExport(root, value, 'bad.json'), tier: 3 }), pattern, label);
  }
  assert.ok((await readFile(join(dir, ANSWERS))).equals(base));
  await assert.rejects(readFile(join(dir, ANSWER_IMPORT_RECORD_NAME)), { code: 'ENOENT' });
});

test('取り込みの節の 1 セルを書き換えると answer-import-changed、節を消すと answer-import-missing、版の列の行を手で足すと answer-import-unrecorded', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const result = await importAnswerExport(root, { file: await putExport(root, exportOf(sheet, { answers: { [ISSUE]: { choice: 'unknown' } } })), tier: 3 });
  const path = join(dir, ANSWERS);
  const original = await readFile(path, 'utf8');
  assert.deepEqual(await setCodes(dir), [], '「分からない」は決まった答えでないので反映の漏れにならない');

  await replaceOnce(path, `| ${ISSUE} | 分からない | 経理 |`, `| ${ISSUE} | B: 発送日の月 | 経理 |`);
  await writeRequirementViews(dir, { tier: 3 });
  assert.ok((await setCodes(dir)).includes('answer-import-changed'));

  const start = original.indexOf(`## ${result.heading}`);
  await writeFile(path, original.slice(0, start).replace(/\n+$/, '\n'), 'utf8');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), ['answer-import-missing']);

  const handRow = `\n## 手で書いた答え\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 |\n|---|---|---|---|---|---|\n| 売上の月 | ${ISSUE} | 分からない | 経理 | — | ${sheet.sheet.version} |\n`;
  await writeFile(path, `${original}${handRow}`, 'utf8');
  await writeRequirementViews(dir, { tier: 3 });
  const errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  assert.deepEqual([...new Set(errors.map(entry => entry.code))], ['answer-import-unrecorded']);
  assert.ok(errors.some(entry => entry.id === ISSUE));

  // 取り込みの記録に無い見出しの節も unrecorded。
  await writeFile(path, `${original}\n## 画面からの取り込み（経理、版 ${sheet.sheet.version}、書き出し 0123456789ab）\n\n本文\n`, 'utf8');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), ['answer-import-unrecorded']);
});

// 答えの後に出した伏せた行の印は、印の付けられる行の後ろに並ぶ。印があれば印の行として書き指紋を残し、
// 印が無ければ今までどおり確かめていない伏せた行。結ぶ問いに答えて見立てを見た書き出しでなければ断る。
test('答えの後に出した伏せた行の印は印の行として取り込み、節の表の文の指紋の列に行の文の指紋を書く。印の無い伏せた行は今までどおり。結ぶ問いの答えの無い印は断る', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const opened = sheet.data.ai.find(row => row.id === 'BR-14');
  assert.ok(opened && opened.hidden && opened.heavy, '材料の経理の BR-14 は伏せた重い行');
  assert.deepEqual(opened.after, ['ISS-04', 'ISS-29'], 'BR-14 は ISS-04 と ISS-29 の答えの後に出す（材料。変わったら試験の前提を見直す）');
  const answers = { 'ISS-04': { choice: 'ア', firstChoice: 'ア', sawAi: true }, 'ISS-29': { choice: 'unknown', firstChoice: 'unknown', sawAi: true } };
  const withOpened = (value, mark) => ({ ...value, marks: [...value.marks, { id: 'BR-14', heavy: true, mark, note: '' }] });
  const base = await readFile(join(dir, ANSWERS));
  // 断る: 結ぶ問いの一部に答えが無い・見立てを見ていない・用紙に無い行・並びの違う行。
  const refused = [
    ['結ぶ問いの答えが無い', withOpened(exportOf(sheet, { answers: { 'ISS-04': answers['ISS-04'] } }), '○'), /BR-14 は答えの後に出す行なのに、結ぶ問い ISS-29/],
    ['見立てを見ていない', withOpened(exportOf(sheet, { answers: { ...answers, 'ISS-29': { choice: 'unknown' } } }), '○'), /結ぶ問い ISS-29/],
    ['答えの後に出す行に無い', { ...exportOf(sheet, { answers }), marks: [...exportOf(sheet).marks, { id: 'BR-99', heavy: true, mark: '○', note: '' }] }, /BR-99.*答えの後に出す行にも無い/],
  ];
  for (const [label, value, pattern] of refused) await assert.rejects(importAnswerExport(root, { file: await putExport(root, value, 'bad.json'), tier: 3 }), pattern, label);
  assert.ok((await readFile(join(dir, ANSWERS))).equals(base), '断った時は回答の記録を変えない');
  // 取り込む: BR-14 に ○。BR-07（印の無い伏せた行）は今までどおり。
  const result = await importAnswerExport(root, { file: await putExport(root, withOpened(exportOf(sheet, { answers }), '○')), tier: 3 });
  assert.equal(result.status, 'imported');
  const rows = await importRows(dir);
  const model = parseRequirementSet(await readRequirementSources(dir));
  const marked = rows.find(answer => answer.id === 'BR-14');
  assert.equal(marked.question, `AI が足したこと: ${model.definitions['BR-14'].name}`, '出した行は印の行として書く');
  assert.equal(marked.answer, '○ そのとおり');
  assert.equal(marked.columns['印'], '○');
  const plain = rows.find(answer => answer.id === 'BR-07');
  assert.match(plain.question, /答えの後に書きます/, '印の無い伏せた行は今までどおり');
  assert.equal(plain.answer, '—');
  assert.equal(marked.columns[MARK_PRINT_COLUMN], markRowFingerprint(model.definitions['BR-14']), '出した行の印の指紋を節に書く');
  assert.equal(plain.columns[MARK_PRINT_COLUMN], '—');
  const record = JSON.parse(await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'));
  assert.equal(Object.hasOwn(record.sections[0], 'markedRows'), false, '指紋は取り込みの記録に置かない（節の sha256 が守る節の中に置く）');
});

test('答えの後に出した伏せた行で印の無い物は、今までどおり確かめていない伏せた行として取り込む（指紋を残さない）', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const answers = { 'ISS-04': { choice: 'ア', firstChoice: 'ア', sawAi: true }, 'ISS-29': { choice: 'unknown', firstChoice: 'unknown', sawAi: true } };
  const value = exportOf(sheet, { answers });
  value.marks.push({ id: 'BR-14', heavy: true, mark: null, note: '' });
  await importAnswerExport(root, { file: await putExport(root, value), tier: 3 });
  const rows = (await importRows(dir)).filter(answer => answer.id === 'BR-14');
  assert.equal(rows.length, 1, 'BR-14 は 1 行だけ');
  assert.match(rows[0].question, /答えの後に書きます/);
  assert.equal(rows[0].answer, '—');
  assert.equal(rows[0].columns[MARK_PRINT_COLUMN], '—', '印が無ければ指紋を書かない');
});

test('答えの後に出した伏せた行の文を、書き出しの後・取り込みの前に書き換えると、回答用紙の md は同じでも版が変わり、file・board とも取り込みを断る（人が見た文と今の文が違う）', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const opened = sheet.data.ai.find(row => row.id === 'BR-14');
  const OLD_TEXT = '売上を入れる月は、計上日の月。計上日は発送日とし、月は暦の 1 か月とする';
  assert.ok(opened.rowText.startsWith(OLD_TEXT), '材料の BR-14 の文（変わったら試験の前提を見直す）');
  const answers = { 'ISS-04': { choice: 'ア', firstChoice: 'ア', sawAi: true }, 'ISS-29': { choice: 'unknown', firstChoice: 'unknown', sawAi: true } };
  const value = exportOf(sheet, { answers });
  value.marks.push({ id: 'BR-14', heavy: true, mark: '○', note: '' });
  const markdownBefore = renderRequirementViews(await readRequirementSources(dir), { tier: 3 }).get(sheet.sheet.sheet);
  // 人が書き出した後に、AI が伏せた行 BR-14 の文を書き換える（伏せた行の文は回答用紙の md に出ない）。
  await replaceOnce(join(dir, '10-月次の売上一覧.md'), OLD_TEXT, '売上を入れる月は、受付日の月とする（発送日は見ない）');
  await writeRequirementViews(dir, { tier: 3 });
  const after = await sheetFor(dir, '経理');
  assert.equal(renderRequirementViews(await readRequirementSources(dir), { tier: 3 }).get(sheet.sheet.sheet), markdownBefore, '回答用紙の md は変わらない');
  assert.notEqual(after.sheet.version, sheet.sheet.version, '版は伏せた行の文も含めて作るので変わる');
  const base = await readFile(join(dir, ANSWERS));
  await assert.rejects(importAnswerExport(root, { file: await putExport(root, value), tier: 3 }), new RegExp(`書き出しの版 ${sheet.sheet.version} が、今の正本から作った 経理 の回答用紙の版 ${after.sheet.version} と違う（.*画面に出した文（答えの後に出す行の文を含む）が今の正本の文と違う`));
  const { file, receiptFile } = await putBoard(root, value, { name: 'swap' });
  await assert.rejects(importAnswerExport(root, { file, tier: 3, road: 'board', receipt: receiptFile }), new RegExp(`書き出しの版 ${sheet.sheet.version} が`));
  assert.ok((await readFile(join(dir, ANSWERS))).equals(base), '断った時は回答の記録を変えない');
  await assert.rejects(readFile(join(dir, ANSWER_IMPORT_RECORD_NAME)), { code: 'ENOENT' });
  // 今の文で答え直した書き出しは取り込め、その文の指紋を書く。
  const fresh = exportOf(after, { answers });
  fresh.marks.push({ id: 'BR-14', heavy: true, mark: '○', note: '' });
  assert.equal((await importAnswerExport(root, { file: await putExport(root, fresh, 'fresh.json'), tier: 3 })).status, 'imported');
  const model = parseRequirementSet(await readRequirementSources(dir));
  assert.equal((await importRows(dir)).find(answer => answer.id === 'BR-14').columns[MARK_PRINT_COLUMN], markRowFingerprint(model.definitions['BR-14']));
});

test('前提の印 ○ を反映しないと answer-not-reflected、合意にして出どころに画面の印を書くと通り、ai-proposal-agreed にも heavy-mark-not-from-screen にもならない', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  assert.ok(sheet.data.ai.some(row => row.id === RULE && row.markable && row.heavy), '材料の BR-15 は印を付ける重い行');
  const result = await importAnswerExport(root, { file: await putExport(root, exportOf(sheet, { marks: { [RULE]: { mark: '○' } } })), tier: 3 });
  const errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['answer-not-reflected', RULE]]);

  const rules = join(dir, '10-月次の売上一覧.md');
  const reflected = RULE_ROW.replace('| 提案 | AI の提案（Q-04 の「合計が一致する」から） |', `| 合意 | AI の提案（Q-04 の「合計が一致する」から）、画面の印 ${result.exportSha} |`);
  await replaceOnce(rules, RULE_ROW, reflected);
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), []);

  // 画面の印の参照が回答の記録に無い（違う書き出しの印）なら、AI の提案だけの合意として失敗する。
  await replaceOnce(rules, `画面の印 ${result.exportSha}`, '画面の印 0123456789ab');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), ['ai-proposal-agreed']);
  await replaceOnce(rules, '、画面の印 0123456789ab', '');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), ['ai-proposal-agreed'], '画面の印の参照が無い合意も同じ');
  // 取り込んだ節の印を書き換えると、照合が通らないので重い行の ○ に数えない。
  await replaceOnce(rules, `AI の提案（Q-04 の「合計が一致する」から） |`, `AI の提案（Q-04 の「合計が一致する」から）、画面の印 ${result.exportSha} |`);
  await replaceOnce(join(dir, ANSWERS), '| ○ そのとおり | 経理 |', '| ○ そのとおり。 | 経理 |');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), ['answer-import-changed', 'heavy-mark-not-from-screen']);
});

test('印を付けた行ごとに、画面に出した行の文（出どころを除く）の指紋を取り込みの節の表に書き、○ の後に文を書き換えると重い行の ○ を数えない（AC-2）', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const shown = sheet.data.ai.find(row => row.id === RULE);
  const result = await importAnswerExport(root, { file: await putExport(root, exportOf(sheet, { marks: { [RULE]: { mark: '○' } } })), tier: 3 });
  const name = '画面と CSV は同じ決まりで集計する（別々に計算しない）';
  assert.ok(shown.text.startsWith(`${name} — 出どころ: `), '画面の印の行の文は、行の文に出どころを添えた物');
  const printedRows = (await importRows(dir)).filter(answer => answer.columns[MARK_PRINT_COLUMN] !== '—');
  assert.deepEqual(printedRows.map(answer => [answer.id, answer.columns[MARK_PRINT_COLUMN]]), [[RULE, createHash('sha256').update(name, 'utf8').digest('hex')]], '印の無い行には書かない');
  const rules = join(dir, '10-月次の売上一覧.md');
  await replaceOnce(rules, RULE_ROW, RULE_ROW.replace('| 提案 | AI の提案（Q-04 の「合計が一致する」から） |', `| 合意 | AI の提案（Q-04 の「合計が一致する」から）、画面の印 ${result.exportSha} |`));
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), [], '出どころと状態を変えても文は同じ');
  await replaceOnce(rules, name, '画面と CSV は同じ決まりで集計し、端数は切り捨てる');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), ['ai-proposal-agreed', 'heavy-mark-not-from-screen'], '書き換えた文に前の ○ は数えない');
});

test('印 × は不採用か結ぶ未決が、？ は結ぶ開いた未決が無いと answer-not-reflected（印は答えた人ごとの最新の物で、取り込みの順でほかの人の印を上書きしない）', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const { exportSha } = await importAnswerExport(root, { file: await putExport(root, exportOf(sheet, { marks: { [RULE]: { mark: '×', note: '画面だけで集計する' } } })), tier: 3 });
  let errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  // 印の横に書いた文の行き先は、行が直ったかと別に求める。
  assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['answer-not-reflected', RULE], ['human-words-unlinked', null]]);
  await replaceOnce(join(dir, ANSWERS), `| ${exportSha} | ${RULE} の印の補足 | 画面だけで集計する | — | — |`, `| ${exportSha} | ${RULE} の印の補足 | 画面だけで集計する | ${RULE} | — |`);
  await writeRequirementViews(dir, { tier: 3 });
  errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['answer-not-reflected', RULE]]);
  assert.match(errors[0].detail, /不採用・取り下げでなく/);
  const row = (await importRows(dir)).find(answer => answer.id === RULE);
  assert.equal(row.answer, '× 違う: 画面だけで集計する');
  assert.equal(row.columns['印'], '×');
  await replaceOnce(join(dir, '10-月次の売上一覧.md'), RULE_ROW, RULE_ROW.replace('| 提案 |', '| 不採用 |'));
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), []);

  // 同じ人の印を ？ にすると、結ぶ開いた未決が要る。
  const later = await sheetFor(dir, '経理');
  assert.ok(!later.data.ai.some(row => row.id === RULE), '不採用の行は印を求めない');
  const sources = await readRequirementSources(dir);
  const model = parseRequirementSet(sources.map(source => source.path === ANSWERS
    ? { ...source, text: source.text.replace('| × | — | — | — | — |', '| ？ | — | — | — | — |') } : source));
  const pure = checkRequirements({ files: sources, model, tier: 3 }).errors.filter(entry => entry.code === 'answer-not-reflected');
  assert.deepEqual(pure.map(entry => entry.id), [RULE]);
  assert.match(pure[0].detail, /開いた未決が無い/);
  // ほかの人（受注担当）の ○ を、？ の前に置いても後に置いても、経理の ？ は残る（後の行が正、にしない。順に依らない）。
  const otherRow = `| AI が足したこと: 別の人 | ${RULE} | ○ そのとおり | 受注担当 | — | 0123456789ab | 0123456789ab | screen（file の控え） | ○ | — | — | — | — |`;
  const withOther = before => parseRequirementSet(sources.map(source => {
    if (source.path !== ANSWERS) return source;
    const text = source.text.replace('| × | — | — | — | — |', '| ？ | — | — | — | — |');
    const markRow = text.split('\n').find(line => line.includes(`| ${RULE} |`) && line.includes('| ？ |'));
    return { ...source, text: text.replace(markRow, before ? `${otherRow}\n${markRow}` : `${markRow}\n${otherRow}`) };
  }));
  const reflected = before => checkRequirements({ files: sources, model: withOther(before), tier: 3 }).errors.filter(entry => entry.code === 'answer-not-reflected').map(entry => [entry.id, /開いた未決が無い/.test(entry.detail)]);
  assert.deepEqual(reflected(true), [[RULE, true]], 'ほかの人の ○ が前');
  assert.deepEqual(reflected(false), [[RULE, true]], 'ほかの人の ○ が後');
});

test('AI が足した重い行が合意なのに、照合の通った取り込みの節に ○ が無ければ heavy-mark-not-from-screen（手で書いた ○ の行は数えない）', async t => {
  const { dir } = await project(t);
  const fake = '0123456789ab';
  await replaceOnce(join(dir, '10-月次の売上一覧.md'), RULE_ROW, RULE_ROW.replace('| 提案 | AI の提案（Q-04 の「合計が一致する」から） |', `| 合意 | AI の提案、画面の印 ${fake} |`));
  const handRow = `\n## 画面からの取り込み（経理、版 ${fake}、書き出し ${fake}）\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 |\n|---|---|---|---|---|---|---|---|---|\n| AI が足したこと | ${RULE} | ○ そのとおり | 経理 | — | ${fake} | ${fake} | screen（file の控え） | ○ |\n`;
  await writeFile(join(dir, ANSWERS), `${await readFile(join(dir, ANSWERS), 'utf8')}${handRow}`, 'utf8');
  await writeRequirementViews(dir, { tier: 3 });
  const errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  assert.deepEqual([...new Set(errors.map(entry => entry.code))].sort(), ['answer-import-unrecorded', 'heavy-mark-not-from-screen']);
  assert.ok(errors.some(entry => entry.code === 'heavy-mark-not-from-screen' && entry.id === RULE));
});

test('回答の画面の書き出す頁の JSON の欄の文字をそのままファイルにすると取り込める（偽の DOM で画面を動かす。たどった道の始まりは（はじめ））', async t => {
  const { root, dir } = await project(t);
  const { sheet, data } = await sheetFor(dir, '受注担当');
  // 人が開く 表示/ の画面を、偽の DOM で動かす。
  const dom = runAnswerPage(await readFile(join(dir, '表示', sheet.page), 'utf8'));
  const { document, find, byText } = dom;
  const nav = document.getElementById('nav');
  byText(nav, 'button', '答えてほしいこと').click();
  const questions = document.getElementById('s-qs');
  const example = data.qs.find(question => question.id === 'EX-05');
  find(questions, node => node.tagName === 'button' && new RegExp(`^問 ${example.n}(?: |$)`).test(node.textContent)).click();
  const shown = Object.keys(sheet.relabels['EX-05']).find(label => sheet.relabels['EX-05'][label] === 'A');
  find(questions, node => node.tagName === 'input' && node.type === 'radio' && node.value === shown).click();
  byText(nav, 'button', '画面をたどる').click();
  const walk = document.getElementById('s-walk');
  find(walk, node => node.tagName === 'button' && node.textContent.includes(' → ')).click();
  byText(walk, 'button', 'この道を残して最初から').click();
  byText(nav, 'button', '書き出す').click();
  const area = document.getElementById('export-json');
  const exported = JSON.parse(area.value);
  assert.equal(exported.format, ANSWER_EXPORT_FORMAT);
  assert.equal(exported.questions.find(question => question.id === 'EX-05').choice, shown);
  const result = await importAnswerExport(root, { file: await putExport(root, area.value, 'from-page.json'), tier: 3 });
  assert.equal(result.status, 'imported');
  assert.equal(result.exportSha, answerExportSha(exported));
  const rows = await importRows(dir);
  assert.match(rows.find(answer => answer.id === 'EX-05').answer, /^A: /, '表示の記号を正本の A に戻して取り込む');
  // ID の無い行は回答の記録の答えとして読まないので、節の文で確かめる。
  const walked = (await readFile(join(dir, ANSWERS), 'utf8')).split('\n').find(line => line.startsWith('| 画面をたどった道 |'));
  assert.ok(walked, '画面をたどった道の行がある');
  assert.match(walked, /^\| 画面をたどった道 \| — \| （はじめ） → UI-\d+ \| 受注担当 \|/, '始まりは（はじめ）（JSON の walks の中は start のまま）');
  assert.deepEqual(exported.walks[0][0], 'start');
});

test('例の問いの行の未決の列に、その問いにあわせた未決を書く。決まった答えを取り込むと、その未決が開いたままなら answer-not-reflected、決定にすると通る', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '受注担当');
  const example = sheet.data.qs.find(question => question.id === 'EX-05');
  assert.deepEqual(example.alsoIds, ['ISS-21'], '材料の EX-05 にあわせた未決は ISS-21');
  const shown = Object.keys(sheet.sheet.relabels['EX-05']).find(label => sheet.sheet.relabels['EX-05'][label] === 'A');
  const exported = exportOf(sheet, { answers: { 'EX-05': { choice: shown, firstChoice: shown } } });
  // 書き出しの中の自己申告に未決の ID は無い（取り込みは正本から作り直した用紙の alsoIds を使う）。
  assert.ok(!JSON.stringify(exported).includes('ISS-21'));
  await importAnswerExport(root, { file: await putExport(root, exported), tier: 3 });
  const row = (await importRows(dir)).find(answer => answer.id === 'EX-05');
  assert.equal(row.columns['未決'], 'ISS-21');
  assert.match(row.answer, /^A: /);
  // 例の人の答えを書いても、ISS-21 が開いたままなら失敗。
  const examples = join(dir, '24-確かめる例.md');
  await replaceOnce(examples, '（おすすめ A） | まだ聞いていない | AI の提案 | BR-05, BR-04 | ISS-21 |', '（おすすめ A） | A | AI の提案 | BR-05, BR-04 | ISS-21 |');
  await writeRequirementViews(dir, { tier: 3 });
  const errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['answer-not-reflected', 'EX-05']]);
  assert.match(errors[0].detail, /未決 ISS-21 が開いたまま/);
  // ISS-21 を決定にすると通る。
  await replaceOnce(join(dir, '30-未決.md'), '| 注文の受付の承認の前 | AC-16 | 未決 |', '| 注文の受付の承認の前 | AC-16 | 決定 |');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), []);
});

test('作る前に決める重い問いを、画面からの決まった答えの無いまま閉じると heavy-answer-not-from-screen（決定も取り下げも）。取り込んだ決まった答えがあれば通る', async t => {
  const { root, dir } = await project(t);
  const issues = join(dir, '30-未決.md');
  const open = '| 月次の売上一覧の承認の前 | AC-21, AC-22, AC-46 | 未決 |';
  const closed = status => open.replace('| 未決 |', `| ${status} |`);
  // 材料の EX-02 の人の答えの欄は「未定」の語を含み ISS-04 だけを指すので、ISS-04 を閉じると undecided-without-issue も出る（ここでは見ない）。
  const heavyAnswers = async (tier = 3) => (await checkRequirementSet(dir, { tier })).errors.filter(entry => entry.code === 'heavy-answer-not-from-screen').map(entry => entry.id);
  // 会話で聞いたとして、取り込み無しで決定にする。
  await replaceOnce(issues, open, closed('決定'));
  for (const tier of [2, 3]) {
    await writeRequirementViews(dir, { tier });
    assert.deepEqual(await heavyAnswers(tier), [ISSUE], `段 ${tier}`);
  }
  await replaceOnce(issues, closed('決定'), closed('取り下げ'));
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await heavyAnswers(), [ISSUE], '取り下げも、重い問いを関門から外すので人の画面の答えが要る');
  await replaceOnce(issues, closed('取り下げ'), open);
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), [], '開いている間は失敗にしない');

  // 画面で「分からない」と答えた取り込みでは、閉じられない。
  const sheet = await sheetFor(dir, '経理');
  await importAnswerExport(root, { file: await putExport(root, exportOf(sheet, { answers: { [ISSUE]: { choice: 'unknown' } } }), 'unknown.json'), tier: 3 });
  await replaceOnce(issues, open, closed('決定'));
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await heavyAnswers(), [ISSUE]);
  await replaceOnce(issues, closed('決定'), open);

  // 決まった答え（表示の イ = 正本の B）を取り込んでから決定にし、例の答えの欄を直すと通る。
  const again = await sheetFor(dir, '経理');
  await importAnswerExport(root, { file: await putExport(root, exportOf(again, { answers: { [ISSUE]: { choice: 'イ', firstChoice: 'イ' } } }), 'decided.json'), tier: 3 });
  await replaceOnce(issues, open, closed('決定'));
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await heavyAnswers(), []);
  await replaceOnce(join(dir, '24-確かめる例.md'), '| まだ聞いていない（Q-07 の答えは「受付日か発送日かは未定」） |', '| まだ聞いていない（ISS-04 は B に決まった） |');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), []);
});

test('印 × は、取り込みの前から結んでいた未決だけでは反映にならない。書き出しの印を持つ開いた未決を足すか、不採用にすると通る（？ も印を持つ開いた未決が要る）', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '依頼者');
  const markable = sheet.data.ai.filter(row => row.markable).map(row => row.id);
  assert.ok(markable.includes('REQ-20') && markable.includes('REQ-23'), '材料の REQ-20・REQ-23 は依頼者が印を付ける行');
  const model = parseRequirementSet(await readRequirementSources(dir));
  assert.ok(model.definitions['REQ-20'].references.some(reference => reference.id === 'ISS-05'), '材料の REQ-20 は前から ISS-05（開いた未決）に結ぶ');
  assert.ok(model.definitions['REQ-23'].references.some(reference => reference.id === 'ISS-07'), '材料の REQ-23 は前から ISS-07（開いた未決）に結ぶ');
  const result = await importAnswerExport(root, { file: await putExport(root, exportOf(sheet, { marks: { 'REQ-20': { mark: '×', note: '平日の夜も使う' }, 'REQ-23': { mark: '？' } } })), tier: 3 });
  let errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['answer-not-reflected', 'REQ-20'], ['answer-not-reflected', 'REQ-23'], ['human-words-unlinked', null]], '正本を何も直さなければ失敗');
  await replaceOnce(join(dir, ANSWERS), `| ${result.exportSha} | REQ-20 の印の補足 | 平日の夜も使う | — | — |`, `| ${result.exportSha} | REQ-20 の印の補足 | 平日の夜も使う | REQ-20 | — |`);
  assert.match(errors[0].detail, new RegExp(`画面の印 ${result.exportSha}`));

  // 前から結ぶ開いた未決に、その書き出しの印を足すと通る（× は新しい未決を立ててもよい）。
  const issues = join(dir, '30-未決.md');
  await replaceOnce(issues, '| 設計を始める前（見積もりと構成が変わるため） | AC-35 | 未決 |', `| 設計を始める前（見積もりと構成が変わるため） | AC-35、画面の印 ${result.exportSha} | 未決 |`);
  await writeRequirementViews(dir, { tier: 3 });
  errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['answer-not-reflected', 'REQ-23']]);
  // 違う書き出しの印では数えない。
  const iss07 = '直ったら受けた順に入力する | 使い始める前 |';
  await replaceOnce(issues, `${iss07} — | 未決 |`, `${iss07} 画面の印 0123456789ab | 未決 |`);
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual((await checkRequirementSet(dir, { tier: 3 })).errors.map(entry => entry.id), ['REQ-23']);
  await replaceOnce(issues, `${iss07} 画面の印 0123456789ab | 未決 |`, `${iss07} 画面の印 ${result.exportSha} | 未決 |`);
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), []);

  // 印を持つ未決を閉じると、× はまた反映の漏れ。行を不採用にすると通る。
  await replaceOnce(issues, `| AC-35、画面の印 ${result.exportSha} | 未決 |`, `| AC-35、画面の印 ${result.exportSha} | 決定 |`);
  await writeRequirementViews(dir, { tier: 3 });
  // （ISS-05 を閉じると REQ-20 の受入条件を待つ理由も消えるので、requirement-without-acceptance も出る。ここでは反映だけを見る）
  assert.deepEqual((await checkRequirementSet(dir, { tier: 3 })).errors.filter(entry => entry.code === 'answer-not-reflected').map(entry => entry.id), ['REQ-20']);
  await replaceOnce(join(dir, '10-安全と運用.md'), '| REQ-20 | 可用性 | 必須 | 1 | 提案 |', '| REQ-20 | 可用性 | 必須 | 1 | 不採用 |');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), []);
});

test('表示の点検の結果に取り込みの照合の失敗も入る（正本と取り込みの記録から毎回同じ表示になり、表示の一致の点検と循環しない）', async t => {
  const { root, dir } = await project(t);
  const report = async () => readFile(join(dir, '表示/点検の結果.md'), 'utf8');
  assert.match(await report(), /^失敗 0 件、/m);
  const sheet = await sheetFor(dir, '経理');
  await importAnswerExport(root, { file: await putExport(root, exportOf(sheet, { answers: { [ISSUE]: { choice: 'unknown' } } })), tier: 3 });
  assert.match(await report(), /^失敗 0 件、/m, '取り込みの道具が書いた表示');
  // 取り込みの節を書き換えて表示を作り直すと、点検の結果の表示に answer-import-changed が出て、点検の結果とも一致する。
  await replaceOnce(join(dir, ANSWERS), `| ${ISSUE} | 分からない | 経理 |`, `| ${ISSUE} | B: 発送日の月 | 経理 |`);
  await writeRequirementViews(dir, { tier: 3 });
  const text = await report();
  assert.match(text, /\| answer-import-changed \| 01-回答の記録\.md \|/);
  const errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  // （書き換えた答えは決まった答えなので answer-not-reflected も出る）
  assert.deepEqual([...new Set(errors.map(entry => entry.code))].sort(), ['answer-import-changed', 'answer-not-reflected'], '表示は正本と記録から作り直した物と一致する（views-differ が無い）');
  assert.match(text, new RegExp(`^失敗 ${errors.length} 件、`, 'm'));
  // 同じ正本と記録から 2 回書いても同じバイト。
  await writeRequirementViews(dir, { tier: 3 });
  assert.equal(await report(), text);
  // 純粋な関数に同じ記録を渡すと、書いた表示と同じ。記録を渡さないと（取り込みが無い扱い）違う。
  const sources = await readRequirementSources(dir);
  const recordText = await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8');
  assert.equal(renderRequirementViews(sources, { tier: 3, answerImportRecord: recordText }).get('点検の結果.md'), text);
  assert.notEqual(renderRequirementViews(sources, { tier: 3 }).get('点検の結果.md'), text);
  // 取り込みの記録だけを書き換えると、表示が記録と合わなくなるので views-differ（点検の結果.md）も出る。
  await writeFile(join(dir, ANSWER_IMPORT_RECORD_NAME), '{', 'utf8');
  const stale = (await checkRequirementSet(dir, { tier: 3 })).errors.filter(entry => entry.code === 'views-differ').map(entry => entry.document);
  assert.deepEqual(stale, ['表示/点検の結果.md']);
});

test('回答の記録の人の答えの「未定」は undecided-without-issue にしない（回答の記録は足すだけで直せない）', async t => {
  const { dir } = await project(t);
  await replaceOnce(join(dir, ANSWERS), '| 画面で登録・訂正・取消も行う。 | 依頼者 | — |', '| 画面で登録・訂正・取消も行う。取消の期限は未定。 | 依頼者 | — |');
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await setCodes(dir), []);
});

test('CLI: requirements views・check・import を子のプロセスで呼ぶ（--tier は必須。版の違う書き出しは終了コード 0 でなく、同じ書き出しの 2 回目は取り込み済み）', async t => {
  const { root, dir } = await project(t, { tools: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'requirements', ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  assert.notEqual(run('check').status, 0, '--tier が無い');
  assert.match(run('check').stderr, /--tier/);
  assert.notEqual(run('check', '--tier', '4').status, 0);
  assert.equal(run('views', '--tier', '3').status, 0, '表示は書いてあるので違いは無い');
  const checked = run('check', '--tier', '3');
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout).errors, []);

  // 表示を手で直すと views は違いを出して終了 1、--write で作り直すと戻る。
  await writeFile(join(dir, '表示/要求一覧.md'), '# 手で直した\n', 'utf8');
  const differs = run('views', '--tier', '3');
  assert.equal(differs.status, 1);
  assert.deepEqual(JSON.parse(differs.stdout).stale, ['要求一覧.md']);
  assert.equal(run('check', '--tier', '3').status, 1);
  assert.equal(run('views', '--tier', '3', '--write').status, 0);
  assert.equal(run('check', '--tier', '3').status, 0);

  const sheet = await sheetFor(dir, '経理');
  const before = await readFile(join(dir, ANSWERS));
  await putExport(root, exportOf(sheet, { version: 'ffffffffffff' }), 'stale.json');
  const refused = run('import', '--tier', '3', '--file', 'stale.json');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /画面を作り直し/);
  assert.ok((await readFile(join(dir, ANSWERS))).equals(before));
  assert.notEqual(run('import', '--tier', '3', '--file', 'stale.json', '--via', 'chat').status, 0, '--via は取らない');

  await putExport(root, exportOf(sheet, { answers: { [ISSUE]: { choice: 'イ', firstChoice: 'イ' } } }), 'answer.json');
  const imported = run('import', '--tier', '3', '--file', 'answer.json');
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(JSON.parse(imported.stdout).status, 'imported');
  const again = run('import', '--tier', '3', '--file', 'answer.json');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).status, 'already');
  assert.match(again.stderr, /取り込み済み/);
  // 答え（B: 発送日の月）を反映していないので、点検は失敗して終了 1。
  const after = run('check', '--tier', '3');
  assert.equal(after.status, 1);
  assert.deepEqual([...new Set(JSON.parse(after.stdout).errors.map(entry => entry.code))], ['answer-not-reflected']);
});

// ---- board の道（--board-receipt） ----

const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');
// 書き出しを書き、その本文のバイトに合う board の受領を案件の work/ の下に書く。change で受領の欄を変える。
async function putBoard(root, exported, { change = {}, name = 'board' } = {}) {
  const bytes = Buffer.from(JSON.stringify(exported), 'utf8');
  const file = join(root, `${name}.json`);
  await writeFile(file, bytes);
  const first = Object.fromEntries(exported.questions.filter(question => question.sawAi).map(question => [question.id, { choice: question.firstChoice, receivedAt: '2026-12-06T00:00:01.000Z' }]));
  const receipt = {
    schemaVersion: 1, person: exported.person, version: exported.version, sheet: exported.sheet, receivedAt: '2026-12-06T00:00:02.000Z', exportSha256: sha256Hex(bytes), first, ...change,
  };
  await mkdir(join(root, 'work', 'board'), { recursive: true });
  const receiptFile = join(root, 'work', 'board', `${name}-受領.json`);
  await writeFile(receiptFile, typeof receipt === 'string' ? receipt : JSON.stringify(receipt), 'utf8');
  return { file, receiptFile, bytes };
}

test('board の道: 受領と書き出しが合えば取り込み、経路は screen（board）、取り込みの記録に受領の相対パスと sha256 を足し、受領のファイルは残す。同じ書き出しは 2 回足さない', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const exported = exportOf(sheet, { answers: { [ISSUE]: { choice: 'イ', firstChoice: 'ア', sawAi: true, changedAfterAi: true } } });
  const { file, receiptFile } = await putBoard(root, exported);
  const result = await importAnswerExport(root, { file, tier: 3, road: 'board', receipt: receiptFile });
  assert.equal(result.status, 'imported');
  const row = (await importRows(dir)).find(answer => answer.id === ISSUE);
  assert.equal(row.columns['経路'], 'screen（board）');
  assert.equal(row.columns['最初の答え'], 'A');
  const record = JSON.parse(await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'));
  assert.equal(record.sections.length, 1);
  assert.deepEqual(Object.keys(record.sections[0]).sort(), ['answerer', 'document', 'exportSha', 'heading', 'linkRequired', 'receipt', 'receiptSha256', 'route', 'sectionSha256', 'version']);
  assert.equal(record.sections[0].route, 'screen（board）');
  assert.equal(record.sections[0].receipt, 'work/board/board-受領.json', '受領は案件の根からの相対パス（/ 区切り）');
  assert.equal(record.sections[0].receiptSha256, sha256Hex(await readFile(receiptFile)));
  assert.ok((await stat(receiptFile)).isFile(), '受領のファイルは消さない');
  assert.deepEqual(await setCodes(dir), ['answer-not-reflected'], '照合は通り、残るのは反映の漏れだけ');
  const text = await readFile(join(dir, ANSWERS));
  const again = await importAnswerExport(root, { file, tier: 3, road: 'board', receipt: receiptFile });
  assert.equal(again.status, 'already');
  assert.ok((await readFile(join(dir, ANSWERS))).equals(text), '2 回目は足さない');
  assert.equal((await importRows(dir)).filter(answer => answer.id === ISSUE).length, 1);
});

test('board の道: 受領の答える人・版・用紙・書き出しの sha256 が違う、見立てを見た重い問いの最初の答えが無い・違う、形が違う、案件の外の受領は断り、回答の記録を変えない', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const base = await readFile(join(dir, ANSWERS));
  const seen = exportOf(sheet, { answers: { [ISSUE]: { choice: 'イ', firstChoice: 'ア', sawAi: true, changedAfterAi: true } } });
  const cases = [
    ['答える人が違う', { person: '倉庫担当' }, /答える人/],
    ['版が違う', { version: '0123456789ab' }, /版 0123456789ab/],
    ['用紙が違う', { sheet: '回答用紙-倉庫担当.md' }, /用紙/],
    ['書き出しの sha256 が違う', { exportSha256: 'f'.repeat(64) }, /exportSha256/],
    ['最初の答えが無い', { first: {} }, /重い問い ISS-04 .*最初の答えが無い/],
    ['最初の答えが違う', { first: { [ISSUE]: { choice: 'イ', receivedAt: '2026-12-06T00:00:01.000Z' } } }, /重い問い ISS-04 の最初の答え「ア」が、board が受けた最初の答え「イ」と違う/],
    ['書き出しに無い問い', { first: { [ISSUE]: { choice: 'ア', receivedAt: 'x' }, 'ISS-99': { choice: 'ア', receivedAt: 'x' } } }, /書き出しに無い問い ISS-99/],
    ['知らない鍵', { extra: 1 }, /知らない鍵/],
    ['schemaVersion が違う', { schemaVersion: 2 }, /schemaVersion/],
  ];
  for (const [label, change, pattern] of cases) {
    const { file, receiptFile } = await putBoard(root, seen, { change, name: 'bad' });
    await assert.rejects(importAnswerExport(root, { file, tier: 3, road: 'board', receipt: receiptFile }), pattern, label);
  }
  // 案件の外の受領。
  const { file } = await putBoard(root, seen, { name: 'outside' });
  const outside = join(await realpath(tmpdir()), `harness-receipt-${process.pid}.json`);
  await writeFile(outside, '{}', 'utf8');
  t.after(() => rm(outside, { force: true }));
  await assert.rejects(importAnswerExport(root, { file, tier: 3, road: 'board', receipt: outside }), /案件の中に置いて/);
  // board の道に受領が無い・file の道に受領を渡す。
  await assert.rejects(importAnswerExport(root, { file, tier: 3, road: 'board' }), /受領/);
  await assert.rejects(importAnswerExport(root, { file, tier: 3, receipt: file }), /board の道でだけ/);
  assert.ok((await readFile(join(dir, ANSWERS))).equals(base), '断った時は回答の記録を変えない');
  await assert.rejects(readFile(join(dir, ANSWER_IMPORT_RECORD_NAME)), { code: 'ENOENT' });
});

test('board の道: 書き出しが見立てを見ていない（sawAi: false・firstChoice: null）重い問いでも、受領に最初の答えがあれば断らず、記録の最初の答え・見立てを見た・見た後に変えたを受領の値で書く', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const received = { [ISSUE]: { choice: 'ア', receivedAt: '2026-12-06T00:00:01.000Z' } };
  // 下書きが消えた後、最初と同じ答えのまま書き出した（画面が board の最初の答えを受け取れなかった時の形）。
  const same = exportOf(sheet, { answers: { [ISSUE]: { choice: 'ア', firstChoice: null, sawAi: false, changedAfterAi: false } } });
  const one = await putBoard(root, same, { change: { first: received }, name: 'same' });
  assert.equal((await importAnswerExport(root, { file: one.file, tier: 3, road: 'board', receipt: one.receiptFile })).status, 'imported');
  let row = (await importRows(dir)).find(answer => answer.id === ISSUE);
  assert.equal(row.columns['経路'], 'screen（board）');
  assert.equal(row.columns['正本の記号'], 'A');
  assert.equal(row.columns['最初の答え'], 'A', '受領の ア を正本の記号 A に戻す');
  assert.equal(row.columns['見立てを見た'], 'はい', 'board が見立てを返した（受領に最初の答えがある）');
  assert.equal(row.columns['見た後に変えた'], 'いいえ', '最終の答えが最初の答えと同じ');
  // 違う答えで書き出した: 見た後に変えた は はい（最終の答え イ = B が、最初の答え ア = A と違う）。
  const other = exportOf(sheet, { answers: { [ISSUE]: { choice: 'イ', firstChoice: null, sawAi: false, changedAfterAi: false } } });
  const two = await putBoard(root, other, { change: { first: received }, name: 'other' });
  assert.equal((await importAnswerExport(root, { file: two.file, tier: 3, road: 'board', receipt: two.receiptFile })).status, 'imported');
  const rows = (await importRows(dir)).filter(answer => answer.id === ISSUE);
  assert.equal(rows.length, 2);
  row = rows[1];
  assert.equal(row.columns['正本の記号'], 'B');
  assert.equal(row.columns['最初の答え'], 'A');
  assert.equal(row.columns['見立てを見た'], 'はい');
  assert.equal(row.columns['見た後に変えた'], 'はい');
  assert.deepEqual(await setCodes(dir), ['answer-not-reflected'], '照合は通り、残るのは反映の漏れだけ');
  // 受領の最初の答えが用紙の記号に無ければ断る（重い問いに rec は無い）。
  const base = await readFile(join(dir, ANSWERS));
  for (const choice of ['Z', 'rec']) {
    const bad = exportOf(sheet, { answers: { [ISSUE]: { choice: 'ア', firstChoice: null, sawAi: false, changedAfterAi: false } }, other: `bad-${choice}` });
    const three = await putBoard(root, bad, { change: { first: { [ISSUE]: { choice, receivedAt: '2026-12-06T00:00:01.000Z' } } }, name: `bad-${choice}` });
    await assert.rejects(importAnswerExport(root, { file: three.file, tier: 3, road: 'board', receipt: three.receiptFile }), new RegExp(`重い問い ${ISSUE} の最初の答え「${choice}」が回答用紙の記号`), choice);
  }
  assert.ok((await readFile(join(dir, ANSWERS))).equals(base), '断った時は回答の記録を変えない');
});

test('file の道: 書き出しが見立てを見ていない重い問いは、今のまま書き出しの値（最初の答え —・見立てを見た いいえ）で記録する', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const exported = exportOf(sheet, { answers: { [ISSUE]: { choice: 'ア', firstChoice: null, sawAi: false, changedAfterAi: false } } });
  assert.equal((await importAnswerExport(root, { file: await putExport(root, exported), tier: 3 })).status, 'imported');
  const row = (await importRows(dir)).find(answer => answer.id === ISSUE);
  assert.equal(row.columns['経路'], 'screen（file の控え）');
  assert.equal(row.columns['最初の答え'], '—');
  assert.equal(row.columns['見立てを見た'], 'いいえ');
  assert.equal(row.columns['見た後に変えた'], 'いいえ');
});

test('board の道: 受領と書き出しが合っていても、版が今の正本と違えば断り、回答の記録のバイトを変えない', async t => {
  const { root, dir } = await project(t);
  const sheet = await sheetFor(dir, '経理');
  const base = await readFile(join(dir, ANSWERS));
  const stale = exportOf(sheet, { version: '0123456789ab', answers: { [ISSUE]: { choice: 'イ', firstChoice: 'イ' } } });
  const { file, receiptFile } = await putBoard(root, stale);
  await assert.rejects(importAnswerExport(root, { file, tier: 3, road: 'board', receipt: receiptFile }), /版 0123456789ab .*違う.*作り直し/s);
  assert.ok((await readFile(join(dir, ANSWERS))).equals(base));
  await assert.rejects(readFile(join(dir, ANSWER_IMPORT_RECORD_NAME)), { code: 'ENOENT' });
});

test('CLI: requirements import --board-receipt で board の道になり、受領が合わなければ終了コード 0 でなく日本語の理由を出す', async t => {
  const { root, dir } = await project(t, { tools: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'requirements', ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  const sheet = await sheetFor(dir, '経理');
  const exported = exportOf(sheet, { answers: { [ISSUE]: { choice: 'ア', firstChoice: 'ア', sawAi: true } } });
  const before = await readFile(join(dir, ANSWERS));
  const bad = await putBoard(root, exported, { change: { first: {} }, name: 'cli-bad' });
  const refused = run('import', '--tier', '3', '--file', 'cli-bad.json', '--board-receipt', 'work/board/cli-bad-受領.json');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /最初の答えが無い/);
  assert.ok((await readFile(join(dir, ANSWERS))).equals(before));
  assert.ok(bad.receiptFile);
  assert.notEqual(run('import', '--tier', '3', '--file', 'cli-bad.json', '--board-receipt').status, 0, '--board-receipt にはパスが要る');
  await putBoard(root, exported, { name: 'cli' });
  const imported = run('import', '--tier', '3', '--file', 'cli.json', '--board-receipt', 'work/board/cli-受領.json');
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(JSON.parse(imported.stdout).status, 'imported');
  const record = JSON.parse(await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'));
  assert.equal(record.sections[0].route, 'screen（board）');
  assert.equal(record.sections[0].receipt, 'work/board/cli-受領.json');
});

test('取り込みの版の照合は表示と同じく取り込みの記録を使う: 会話だけの重い例に画面で答えた後、表示/ に書いた次の回の回答用紙の書き出しを断らない', async t => {
  const { root, dir } = await project(t);
  const person = '倉庫担当', example = 'EX-13';
  const first = await sheetFor(dir, person);
  const question = first.data.qs.find(entry => entry.id === example);
  assert.ok(question && question.heavy, `${example} は ${person} の今回の重い問い（会話だけの答えなので画面で確かめる）`);
  const label = question.cands[0].label;
  const one = await importAnswerExport(root, { file: await putExport(root, exportOf(first, { answers: { [example]: { choice: label, firstChoice: label } } }), 'one.json'), tier: 3 });
  assert.equal(one.status, 'imported');
  // 次の回: 人が見るのは表示/ に書いた回答用紙（取り込みの記録で作る）。画面で答えた重い例は問いから外れる。
  await writeRequirementViews(dir, { tier: 3 });
  const record = JSON.parse(await readFile(join(dir, '表示', VIEW_RECORD_NAME), 'utf8'));
  const sheet = record.answerSheets.find(entry => entry.answerer === person);
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(await readFile(join(dir, '表示', sheet.page), 'utf8'))[1]);
  assert.ok(!data.qs.some(entry => entry.id === example), `画面で答えた ${example} は次の回の問いに無い`);
  assert.notEqual(sheet.version, first.sheet.version, '次の回の用紙は版が変わる');
  const two = await importAnswerExport(root, { file: await putExport(root, exportOf({ sheet, data }), 'two.json'), tier: 3 });
  assert.equal(two.status, 'imported', '表示/ の用紙の書き出しは取り込める');
});

// ---- 回答の画面の止め: AI が埋める物が残るまとまりの問いを、回答の画面・board の回答の頁・取り込みで止める ----
const HOLD_UNIT_DOCUMENT = '10-発送の登録.md';
const HOLD_SHARED_DOCUMENT = '21-機能と画面.md';
// 文書の、ID を持つ行の直後に、同じ列の数の雛形の行（全部の列が「未確定」）を足す。
function withTemplateRowText(text, id) {
  const line = text.split('\n').find(entry => entry.includes(`| ${id} |`) && entry.startsWith('| '));
  assert.ok(line, `${id} の行がある`);
  const columns = line.split('|').length - 2;
  return text.replace(line, `${line}\n| ${Array(columns).fill('未確定').join(' | ')} |`);
}
const withTemplateRow = (sources, path, id) => sources.map(source => (source.path === path ? { ...source, text: withTemplateRowText(source.text, id) } : source));
const holdRecordOf = files => JSON.parse(renderRequirementViews(files, { tier: 3 }).get(VIEW_RECORD_NAME));

test('回答の画面の止め: AI が埋める物が 1 つのまとまりにだけ残る時はそのまとまりの問いだけを止め、ほかのまとまりの問いは出る。共有の文書に残る時は全部止まる', async () => {
  const { issueUnits, unitsOf } = await import('../tools/lib/requirements-weight.mjs');
  const sources = await readRequirementSources(FIXTURES);
  const model = parseRequirementSet(sources);
  const unitName = model.units.find(unit => unit.path === HOLD_UNIT_DOCUMENT)?.name;
  assert.ok(unitName, 'まとまりの文書');
  const base = holdRecordOf(sources);
  assert.ok(base.answerSheets.every(sheet => sheet.held === undefined), '材料の組は止めない');
  const touches = id => { const units = id.startsWith('ISS-') ? issueUnits(model, id) : unitsOf(model, id); return units.includes(unitName); };
  // まとまりを持たない問い（どのまとまりにも及ぶ未決）は、1 つのまとまりだけが止まる時は止めない。
  const unitless = id => !(id.startsWith('ISS-') ? issueUnits(model, id) : unitsOf(model, id)).length;
  const held = holdRecordOf(withTemplateRow(sources, HOLD_UNIT_DOCUMENT, 'REQ-08'));
  const views = renderRequirementViews(withTemplateRow(sources, HOLD_UNIT_DOCUMENT, 'REQ-08'), { tier: 3 });
  let mixed = 0;
  for (const before of base.answerSheets) {
    const after = held.answerSheets.find(entry => entry.answerer === before.answerer);
    const remaining = [...after.questions, ...after.next];
    for (const id of remaining) assert.equal(touches(id), false, `${before.answerer} の画面に残る ${id} は止まったまとまりに及ばない`);
    // 例の問いに「あわせて答えてください」で入れた未決も、画面に出ている問いに数える。
    const dataOf = page => JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? '{"qs":[]}');
    remaining.push(...dataOf(views.get(after.page)).qs.flatMap(question => question.alsoIds ?? []));
    if (!after.held) { assert.equal([...before.questions, ...before.next].some(touches), false, `${before.answerer} に止まる問いが無い`); continue; }
    for (const id of after.held.ids) assert.equal(touches(id), true, `${before.answerer} の止めた ${id} は止まったまとまりに及ぶ`);
    for (const id of [...before.questions, ...before.next]) assert.ok(remaining.includes(id) || after.held.ids.includes(id), `${id} は出るか止めたかのどちらか`);
    assert.equal(after.held.questions, after.held.ids.length);
    assert.deepEqual(after.held.units, [unitName]);
    assert.deepEqual(Object.keys(after.held.reasons), ['template-row-left']);
    if (remaining.length) {
      mixed += 1;
      assert.equal(after.held.preparing, false);
      const page = views.get(after.page);
      assert.match(page, /<script id="data"/, '一部だけ止まる画面は答えられる');
      assert.ok(page.includes(`準備中のまとまり: ${unitName}`), '止まったまとまりの案内');
      assert.ok(views.get(after.sheet).includes('雛形を埋めて回答の画面を作り直してください'), '人が AI に伝える 1 文');
      assert.ok(views.get(after.sheet).includes(`このまとまりの問い ${after.held.questions} 件をまだ出していません`), '案内の件数は止めた問いの数');
    } else {
      assert.equal(after.held.preparing, true);
    }
  }
  assert.ok(mixed > 0, '止まったまとまりの問いだけを止め、ほかのまとまりの問いは出る答える人がいる');
  // まとまりを持たない重い問い（止める（全部）の問いを含む）は、1 つのまとまりだけが止まる時も出る。
  const shownAfter = new Set(held.answerSheets.flatMap(sheet => [...sheet.questions, ...sheet.next]));
  const unitlessBefore = base.answerSheets.flatMap(sheet => [...sheet.questions, ...sheet.next]).filter(unitless);
  assert.ok(unitlessBefore.length > 0, '材料にまとまりを持たない問いがある');
  for (const id of ['ISS-16', 'ISS-17', 'ISS-57', 'ISS-62']) assert.ok(unitlessBefore.includes(id), `${id} はまとまりを持たない問い`);
  for (const id of unitlessBefore) assert.ok(shownAfter.has(id), `まとまりを持たない ${id} は止めない`);
  assert.ok(held.answerSheets.every(sheet => !sheet.held || sheet.held.ids.every(id => !unitless(id))), '止めた問いにまとまりを持たない物が無い');
  // 共有の文書（まとまりを持たない 21-機能と画面）に残る時は、全部のまとまりが止まり、どの答える人の画面も準備中。
  const shared = holdRecordOf(withTemplateRow(sources, HOLD_SHARED_DOCUMENT, 'FN-01'));
  for (const sheet of shared.answerSheets) {
    assert.equal(sheet.held?.preparing, true, `${sheet.answerer} は準備中`);
    assert.deepEqual([sheet.questions, sheet.next], [[], []]);
    assert.deepEqual(sheet.held.units, model.units.map(unit => unit.name));
  }
});

test('回答の画面の止め: board の回答の頁（answerPageData・renderAnswerPageData）が同じ止め方をし、requirements import が止まったまとまりの問いの答えを断り、何も書かない', async t => {
  const { answerPageData, renderAnswerPageData, listAnswerPages } = await import('../tools/lib/requirements-views.mjs');
  const sources = await readRequirementSources(FIXTURES);
  const unitHeld = withTemplateRow(sources, HOLD_UNIT_DOCUMENT, 'REQ-08');
  const sharedHeld = withTemplateRow(sources, HOLD_SHARED_DOCUMENT, 'FN-01');
  const record = holdRecordOf(unitHeld);
  // 一部だけ止まり、止まる前の画面で止めた問いを聞いていた答える人（その書き出しは止めた問いの答えを含む）。
  const baseRecord = holdRecordOf(sources);
  const person = record.answerSheets.find(sheet => sheet.held && !sheet.held.preparing
    && baseRecord.answerSheets.find(entry => entry.answerer === sheet.answerer).questions.some(id => sheet.held.ids.includes(id)))?.answerer;
  assert.ok(person, '一部だけ止まる答える人');
  const entry = record.answerSheets.find(sheet => sheet.answerer === person);
  // 一部だけ止まる: board の頁の問いは作った記録の問いと同じで、止めた問いを含まない。
  const partial = renderAnswerPageData(unitHeld, { tier: 3, person });
  assert.deepEqual(partial.data.qs.map(question => question.id), entry.questions);
  assert.ok(!partial.data.qs.some(question => entry.held.ids.includes(question.id)));
  assert.equal(partial.version, entry.version);
  assert.ok(partial.data.head.some(line => line.startsWith('準備中のまとまり: ')), 'board の頁にも止まったまとまりの案内');
  assert.deepEqual(answerPageData(unitHeld, { tier: 3, person }).sheet, entry);
  // 全部止まる: board の頁は準備中（問い・印の行・絵を持たず、件数と人が AI に伝える 1 文）。
  const preparing = renderAnswerPageData(sharedHeld, { tier: 3, person });
  assert.deepEqual([preparing.data.qs, preparing.data.ai, preparing.data.figs], [[], [], []]);
  assert.equal(preparing.data.preparing.request, '雛形を埋めて回答の画面を作り直してください');
  assert.ok(preparing.data.preparing.questions > 0);
  assert.ok(listAnswerPages(sharedHeld, { tier: 3 }).every(page => page.questions === 0));

  // 取り込み: 止まる前の画面の書き出しは、雛形の行が残る間は断り、正本・取り込みの記録・表示を変えない。
  const { root, dir } = await project(t);
  const exported = exportOf(await sheetFor(dir, person));
  const file = await putExport(root, exported);
  await writeFile(join(dir, HOLD_UNIT_DOCUMENT), withTemplateRowText(await readFile(join(dir, HOLD_UNIT_DOCUMENT), 'utf8'), 'REQ-08'));
  await writeRequirementViews(dir, { tier: 3 });
  const before = await snapshot(dir);
  const viewsBefore = await snapshot(join(dir, '表示'));
  await assert.rejects(importAnswerExport(root, { file, tier: 3 }), error => {
    assert.match(error.message, /AI が埋める物が残るまとまり（発送の登録）の問いで、回答の画面に出していない。取り込みません。/);
    assert.match(error.message, /次の手（template-row-left）: AI が雛形の「未確定」の行・節を中身で埋める/);
    return true;
  });
  assert.deepEqual(await snapshot(dir), before, '正本と取り込みの記録を書かない');
  assert.deepEqual(await snapshot(join(dir, '表示')), viewsBefore, '表示を書かない');
  // 共有の文書に残る時（準備中）も断る。
  await writeFile(join(dir, HOLD_SHARED_DOCUMENT), withTemplateRowText(await readFile(join(dir, HOLD_SHARED_DOCUMENT), 'utf8'), 'FN-01'));
  await writeRequirementViews(dir, { tier: 3 });
  const sharedBefore = await snapshot(dir);
  await assert.rejects(importAnswerExport(root, { file, tier: 3 }), /回答の画面は準備中です（AI が埋める物 \d+ 件が残り、問い \d+ 件を止めている）。取り込みません。/);
  assert.deepEqual(await snapshot(dir), sharedBefore, '準備中の時も何も書かない');
});
