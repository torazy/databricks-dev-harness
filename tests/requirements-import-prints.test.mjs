// 書き出しの照らし合わせを、問い・行・絵ごとの指紋で行う試験（取り込みの CLI `requirements import`）。
// - 回答の画面のデータに、問い・印の行・絵ごとの指紋がある。書き出しはそれを写す。
// - 用紙の全体の版が変わっていても（ほかの人の答えを先に取り込んだ時など）、指紋の合う答えだけを取り込み、合わない物は理由つきで出す。
// - もう閉じた問いへの答えは、捨てずに食い違いとして出す。指紋の無い前の版の書き出しは、今までどおり全体の版で照らす。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANSWER_EXPORT_FORMAT, importAnswerExport, isImportRefused } from '../tools/lib/requirements-import.mjs';
import { readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { BRIEF_AMEND_MARK } from '../tools/lib/requirements-weight.mjs';
import { VIEW_RECORD_NAME, checkRequirementSet, readAnswerImportRecordText, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';

const repository = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests', 'fixtures', 'requirements-v3');
const SET = 'docs/product/requirements';
const temporaryBase = await realpath(tmpdir());
const PEOPLE = ['依頼者', '受注担当', '倉庫担当'];

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-import-prints-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(FIXTURES, join(root, SET), { recursive: true });
  await writeRequirementViews(join(root, SET), { tier: 3 });
  return { root, dir: join(root, SET) };
}
// 今の正本（と取り込みの記録）から作った回答用紙と、画面が埋めるデータ。
async function sheetFor(dir, person) {
  const views = renderRequirementViews(await readRequirementSources(dir), { tier: 3, answerImportRecord: await readAnswerImportRecordText(dir) });
  const sheet = JSON.parse(views.get(VIEW_RECORD_NAME)).answerSheets.find(entry => entry.answerer === person);
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(views.get(sheet.page))[1]);
  return { sheet, data };
}
// 画面の payload() と同じ形の書き出し（全部の問いに「直して書く」で答え、印の行の全部に ○）。prints は画面のデータの指紋の写し。
function exportOf({ sheet, data }, { prints = data.prints, answer = '試験の答え', skip = [] } = {}) {
  const questions = data.qs.map(question => ({
    id: question.id, n: question.n, heavy: question.heavy, text: '', who: '', firstChoice: null, sawAi: false, changedAfterAi: false,
    ...(skip.includes(question.id) ? { choice: null } : { choice: 'free', text: `${answer}（${question.id}）` }),
  }));
  return {
    format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: '2026-12-06T00:00:00.000Z',
    questions, marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: '○', note: '' })),
    figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })), figureNote: '', walks: [], walkNote: '', other: '',
    counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [],
    ...(prints ? { prints } : {}),
  };
}
async function importOf(root, value, name) {
  const path = join(root, `${name}.json`);
  await writeFile(path, JSON.stringify(value), 'utf8');
  try { return await importAnswerExport(root, { file: path, tier: 3 }); }
  catch (error) { if (isImportRefused(error)) return { status: 'refused', message: error.message }; throw error; }
}
const importErrors = async dir => (await checkRequirementSet(dir, { tier: 3 })).errors.filter(error => error.code.startsWith('answer-import')).map(error => error.code);
async function replaceOnce(path, from, to) {
  const text = await readFile(path, 'utf8');
  assert.ok(text.includes(from), `材料に「${from}」がある`);
  await writeFile(path, text.replace(from, to), 'utf8');
}
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

test('回答の画面のデータに、問い・印の行・絵ごとの指紋がある（12 桁。問いの文か候補が違えば指紋が違う）', async t => {
  const { dir } = await project(t);
  for (const person of PEOPLE) {
    const { data } = await sheetFor(dir, person);
    assert.ok(data.prints, `${person}: prints がある`);
    for (const question of data.qs) assert.match(String(data.prints.qs[question.id]), /^[0-9a-f]{12}$/, `${person} ${question.id}`);
    for (const row of data.ai.filter(entry => entry.markable)) assert.match(String(data.prints.marks[row.id]), /^[0-9a-f]{12}$/, `${person} ${row.id}`);
    for (const figure of data.figs) assert.match(String(data.prints.figs[figure.title]), /^[0-9a-f]{12}$/, `${person} ${figure.title}`);
    assert.equal(new Set(Object.values(data.prints.qs)).size, data.qs.length, '問いごとに違う指紋');
  }
});

// 答える人の表の「誰か」の文（回答用紙の先頭の「読む人」に出る。問い・行・絵は変わらない）を変えて、3 人の用紙の全体の版を変える。
const WHO_CHANGES = [['| 依頼者 | 社長。', '| 依頼者 | 会長。'], ['| 受注担当 | 電話で', '| 受注担当 | 電話と FAX で'], ['| 倉庫担当 | 品物を出荷し', '| 倉庫担当 | 毎日、品物を出荷し']];

test('3 人の書き出しを、どの順に取り込んでも断られない（答えた後に用紙の全体の版が変わっても、問いと行の文が同じなら）', async t => {
  let versionMoved = 0;
  for (const order of ORDERS) {
    const { root, dir } = await project(t);
    const exportsOf = [];
    for (const person of PEOPLE) exportsOf.push(exportOf(await sheetFor(dir, person)));
    for (const [from, to] of WHO_CHANGES) await replaceOnce(join(dir, '00-目的と範囲.md'), from, to);
    await writeRequirementViews(dir, { tier: 3 });
    for (const index of order) {
      const person = PEOPLE[index];
      if ((await sheetFor(dir, person)).sheet.version !== exportsOf[index].version) versionMoved += 1;
      const result = await importOf(root, exportsOf[index], `export-${index}`);
      assert.equal(result.status, 'imported', `順 ${order.join('')} の ${person}: ${result.message ?? ''}`);
      assert.deepEqual(result.rejected ?? [], [], `順 ${order.join('')} の ${person}: 外した物が無い`);
    }
    assert.deepEqual(await importErrors(dir), [], `順 ${order.join('')}: 取り込みの照合の失敗が無い`);
  }
  assert.equal(versionMoved, ORDERS.length * PEOPLE.length, 'どの取り込みも、用紙の全体の版が書き出しの版と違う（版だけで照らすと断られる形）');
});

test('候補の文が変わった問いの答えだけを外し、理由を出す。ほかの答えは取り込む', async t => {
  const { root, dir } = await project(t);
  const before = await sheetFor(dir, '依頼者');
  const target = before.data.qs.find(question => question.cands.length > 0);
  assert.ok(target, '候補のある問いがある');
  const exported = exportOf(before);
  await replaceOnce(join(dir, '30-未決.md'), target.cands[0].text, `${target.cands[0].text}（書き換えた候補）`);
  await writeRequirementViews(dir, { tier: 3 });
  const result = await importOf(root, exported, 'export');
  assert.equal(result.status, 'imported', result.message ?? '');
  assert.deepEqual(result.rejected.map(entry => entry.id), [target.id]);
  assert.match(result.rejected[0].reason, /問いの文か候補か AI のおすすめが、答えた時の画面と違う/);
  const answers = await readFile(join(dir, '01-回答の記録.md'), 'utf8');
  const other = before.data.qs.find(question => question.id !== target.id);
  assert.match(answers, new RegExp(`試験の答え（${other.id}）`), '指紋の合う答えは入る');
  assert.doesNotMatch(answers, new RegExp(`\\| ${target.id} \\| 試験の答え（${target.id}）`), '外した答えは、問いの答えの行に入らない');
  assert.deepEqual(await importErrors(dir), []);
});

// 未決の一覧の 1 行の、決めること（1 列目）と困ること（7 列目）を書き換える。
async function editIssueRow(dir, id, change) {
  const path = join(dir, '30-未決.md');
  const lines = (await readFile(path, 'utf8')).split('\n');
  const at = lines.findIndex(line => line.startsWith('|') && line.split('|')[2]?.trim() === id);
  assert.ok(at >= 0, `未決の一覧に ${id} がある`);
  const cells = lines[at].split('|').map(cell => cell.trim());
  change(cells);
  lines[at] = cells.join(' | ').trim();
  await writeFile(path, lines.join('\n'), 'utf8');
}

for (const mark of [BRIEF_AMEND_MARK, '']) test(`困ることを分けて見せる問い（${mark ? '骨子の直しの問い' : '題に印の無い、【名前】値の並びのある問い'}）は、答えた後に値を書き換えると、その答えだけを外す。ふつうの問いは、困ることが変わっても取り込む`, async t => {
  const { root, dir } = await project(t);
  const [target, control] = (await sheetFor(dir, '依頼者')).data.qs.filter(question => question.kind === 'ISS');
  assert.ok(target && control, '未決の問いが 2 つある');
  const trouble = after => `あなたが見ていない文のまま作ると、作る物がずれる【前】月次の集計を出す【後】${after}【足した物】（なし）【消した物】（なし）`;
  await editIssueRow(dir, target.id, cells => { cells[1] = `${cells[1]}${mark}`; cells[7] = trouble('月次と週次の集計を出す'); });
  await writeRequirementViews(dir, { tier: 3 });
  const before = await sheetFor(dir, '依頼者');
  const exported = exportOf(before);
  // 人が見た後で、AI が「後」の文を書き換えた形。ふつうの問いの困ることも変える。
  await editIssueRow(dir, target.id, cells => { cells[7] = trouble('月次と週次と日次の集計を出す'); });
  await editIssueRow(dir, control.id, cells => { cells[7] = `${cells[7]}（言い直した）`; });
  await writeRequirementViews(dir, { tier: 3 });
  const result = await importOf(root, exported, 'export');
  assert.equal(result.status, 'imported', result.message ?? '');
  assert.deepEqual(result.rejected.map(entry => entry.id), [target.id]);
  const answers = await readFile(join(dir, '01-回答の記録.md'), 'utf8');
  assert.match(answers, new RegExp(`試験の答え（${control.id}）`), 'ふつうの問いの答えは入る');
  assert.doesNotMatch(answers, new RegExp(`\\| ${target.id} \\| 試験の答え（${target.id}）`), '外した答えは入らない');
});

test('道具が展開した案件（依頼の記録に印がある）の取り込みは、印のある組として案内を作る: 重い観点の問いの答えを値に写す案内が出て、承認の判定は、聞いてよいかを確かめていない答える人で止まる', async t => {
  const { root, dir } = await project(t);
  await mkdir(join(root, 'docs', 'product', 'intake', 'a'), { recursive: true });
  await writeFile(join(root, 'docs', 'product', 'intake', 'a', 'intake.json'), JSON.stringify({ id: 'a', heavyProvenance: true }), 'utf8');
  // 印の 2 つ目の置き場（取り込みの記録の expandedBy。展開が書く）。
  await (await import('../tools/lib/requirements-views.mjs')).writeExpandMark(join(dir, '取り込みの記録.json'), 'a');
  // 依頼者の画面に出る未決（ISS-17）を、保持と削除の行（NF-14）が未決の列で指す問いにし、展開が立てる題の形（頭に観点の名前）にする。
  const [issueId, rowId, aspect] = ['ISS-17', 'NF-14', '保持と削除'];
  await replaceOnce(join(dir, '02-全体に関わること.md'), '| ISS-13 | 保持と削除 |', '| ISS-17 | 保持と削除 |');
  let plainTitle = '';
  await editIssueRow(dir, issueId, cells => { plainTitle = cells[1]; cells[1] = `非機能の観点「${aspect}」: ${cells[1]}（非機能の観点）`; });
  await writeRequirementViews(dir, { tier: 3 });
  const before = await sheetFor(dir, '依頼者');
  const result = await importOf(root, exportOf(before), 'export');
  assert.equal(result.status, 'imported', result.message ?? '');
  const heavy = (result.reflect ?? []).filter(item => item.kind === 'heavy-answer');
  assert.deepEqual(heavy.map(item => [item.question, item.row, item.column, item.text]), [[issueId, rowId, '値', `試験の答え（${issueId}）`]]);
  // 取り込みの節の質問の列は、題の全文。
  assert.ok((await readFile(join(dir, '01-回答の記録.md'), 'utf8')).includes(`| 非機能の観点「${aspect}」: ${plainTitle}（非機能の観点） | ${issueId} |`));
  const { requirementApprovalStatus } = await import('../tools/lib/requirements-approval.mjs');
  const { parseRequirementSet } = await import('../tools/lib/requirements-model.mjs');
  const unit = parseRequirementSet(await readRequirementSources(dir)).units[0];
  const status = await requirementApprovalStatus(root, `${SET}/${unit.path}`);
  assert.equal(status.canApprove, false);
  assert.ok(status.reasons.some(reason => /聞いてよいですか/.test(reason)), status.reasons.join('／'));
});

// 軽い問いの「AI のおすすめでよい」。おすすめは、候補の記号の形と、候補の無い文の形の 2 つ。
for (const [shape, choices, seen, changed, recorded] of [
  ['候補の記号', 'A: 紙の表で受け取る。B: ファイルで受け取る', 'A。今の形のまま', 'B。今の形のまま', 'A: 紙の表で受け取る（AI のおすすめでよい）'],
  ['文', null, '実物を見て決める', '実物を見ずに決める', 'AI のおすすめでよい: 実物を見て決める'],
]) test(`「AI のおすすめでよい」と答えた後に、AI がおすすめ（${shape}）を替えると、その答えを外す。おすすめが同じなら、見たとおりに入る`, async t => {
  const person = '受注担当';
  const prepared = async () => {
    const { root, dir } = await project(t);
    const target = (await sheetFor(dir, person)).data.qs.find(question => question.kind === 'ISS' && !question.heavy);
    assert.ok(target, '軽い未決の問いがある');
    await editIssueRow(dir, target.id, cells => { if (choices) cells[8] = choices; cells[10] = seen; });
    await writeRequirementViews(dir, { tier: 3 });
    const before = await sheetFor(dir, person);
    const exported = exportOf(before);
    Object.assign(exported.questions.find(question => question.id === target.id), { choice: 'rec', text: '' });
    // どちらの形も、用紙の全体の版は変わっている（問いごとに照らす道を通る）。
    await replaceOnce(join(dir, '00-目的と範囲.md'), ...WHO_CHANGES[1]);
    return { root, dir, id: target.id, exported };
  };
  const kept = await prepared();
  await writeRequirementViews(kept.dir, { tier: 3 });
  const same = await importOf(kept.root, kept.exported, 'export');
  assert.equal(same.status, 'imported', same.message ?? '');
  assert.equal(same.matchedBy, 'prints');
  assert.deepEqual(same.rejected, []);
  assert.ok((await readFile(join(kept.dir, '01-回答の記録.md'), 'utf8')).includes(`| ${recorded} |`), '見たおすすめが答えになる');
  const moved = await prepared();
  await editIssueRow(moved.dir, moved.id, cells => { assert.equal(cells[10], seen); cells[10] = changed; });
  await writeRequirementViews(moved.dir, { tier: 3 });
  const result = await importOf(moved.root, moved.exported, 'export');
  assert.equal(result.status, 'imported', result.message ?? '');
  assert.deepEqual(result.rejected.map(entry => entry.id), [moved.id], '本人が見ていないおすすめを、本人の答えにしない');
  assert.match(result.rejected[0].reason, /おすすめ/);
  // 記録の表の行は、| 決めること | ID | 答え | … の並び。外した答えは ID の無い行に残り、行き先の表にも並ぶ（問いの答えには数えない）。
  const cells = (await readFile(join(moved.dir, '01-回答の記録.md'), 'utf8')).split('\n').filter(line => line.includes('AI のおすすめでよい')).map(line => line.split('|').map(cell => cell.trim()));
  assert.deepEqual(cells.filter(row => row[2] === moved.id), [], '見ていないおすすめが、問いの答えの行に入らない');
  assert.deepEqual(cells.map(row => [row[1].startsWith('照らし合わせで外した答え'), row[2], row[3]]), [[false, `外した答え ${moved.id}`, 'AI のおすすめでよい'], [true, '—', 'AI のおすすめでよい']]);
  assert.deepEqual(await importErrors(moved.dir), []);
});

test('別の問いの指紋を写した書き出し・指紋を書き換えた書き出しは、その問いを外す', async t => {
  const { root, dir } = await project(t);
  const before = await sheetFor(dir, '依頼者');
  const [first, second] = before.data.qs;
  const swapped = { ...before.data.prints, qs: { ...before.data.prints.qs, [first.id]: before.data.prints.qs[second.id] } };
  // 用紙の版を変える（ほかの人の答えを先に入れた時と同じく、全体の版では照らせない形にする）。
  const exported = { ...exportOf(before, { prints: swapped }), version: '000000000000' };
  const result = await importOf(root, exported, 'export');
  assert.equal(result.status, 'imported', result.message ?? '');
  assert.deepEqual(result.rejected.map(entry => entry.id), [first.id]);
});

test('もう閉じた問いへの答えは、捨てずに食い違いとして出す（問いの答えには数えない）', async t => {
  const { root, dir } = await project(t);
  const before = await sheetFor(dir, '依頼者');
  const target = before.data.qs.find(question => question.kind === 'ISS');
  const exported = exportOf(before);
  const issues = join(dir, '30-未決.md');
  const line = (await readFile(issues, 'utf8')).split('\n').find(row => row.includes(`| ${target.id} |`));
  assert.ok(line.trimEnd().endsWith('| 未決 |'), '材料の未決の行の最後の列が状態');
  await replaceOnce(issues, line, line.replace(/\| 未決 \|\s*$/, '| 取り下げ |'));
  await writeRequirementViews(dir, { tier: 3 });
  const result = await importOf(root, exported, 'export');
  assert.equal(result.status, 'imported', result.message ?? '');
  assert.deepEqual(result.conflicts.map(entry => entry.id), [target.id]);
  const answers = await readFile(join(dir, '01-回答の記録.md'), 'utf8');
  assert.match(answers, new RegExp(`食い違い（もう閉じた問いへの答え ${target.id}）[^\\n]*試験の答え（${target.id}）`), '答えの文を残す');
  assert.doesNotMatch(answers, new RegExp(`\\| ${target.id} \\| 試験の答え`), '問いの答えの行にはしない');
});

test('指紋の無い前の版の書き出しは、今までどおり全体の版で照らす（版が違えば断る。同じなら取り込む）', async t => {
  const { root, dir } = await project(t);
  const before = await sheetFor(dir, '依頼者');
  const old = exportOf(before, { prints: null });
  const moved = await importOf(root, { ...old, version: '000000000000' }, 'moved');
  assert.equal(moved.status, 'refused');
  assert.match(moved.message, /回答用紙の版/);
  assert.equal((await importOf(root, old, 'old')).status, 'imported');
});

// ---- 人が書いた文の行き先の表は、取り込みが書いて出す ----
const LINK_HEADING = '## 人が書いた文の行き先';
const linkRows = text => {
  const start = text.indexOf(LINK_HEADING);
  if (start < 0) return [];
  return text.slice(start + LINK_HEADING.length).split(/\n## /)[0].split('\n').filter(line => line.startsWith('|')).slice(2).map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
};

test('取り込みは、人が書いた文の行き先の表を、書き出し・書いた所・文まで書いて出す（入れた行と入れない理由は空）。点検は、その行の残りを埋めるまで失敗する', async t => {
  const { root, dir } = await project(t);
  const first = { ...exportOf(await sheetFor(dir, '依頼者')), other: '返品の時の扱いも要る。月末は締めの後に直せない' };
  const result = await importOf(root, first, 'first');
  const text = (await readFile(join(dir, '01-回答の記録.md'), 'utf8')).replace(/\r\n/g, '\n');
  const rows = linkRows(text);
  const other = rows.filter(row => row[1] === 'ほかに気づいたこと');
  assert.deepEqual(other, [[result.exportSha, 'ほかに気づいたこと', '返品の時の扱いも要る', '—', '—'], [result.exportSha, 'ほかに気づいたこと', '月末は締めの後に直せない', '—', '—']]);
  assert.ok(rows.some(row => / の答え$/.test(row[1])), '直して書いた答えの本文の行もある');
  const errors = (await checkRequirementSet(dir, { tier: 3 })).errors;
  assert.deepEqual(errors.filter(error => /^answer-import-/.test(error.code)), [], '節の照合は通ったまま');
  assert.equal(errors.filter(error => error.code === 'human-words-unlinked').length, rows.length, '表の行の数だけ、行き先を求める');
  // 入れない理由を埋めると、その文の失敗が消える。文の列を書き換えると、結んだと数えない。
  const filled = text.replace(`| ${result.exportSha} | ほかに気づいたこと | 返品の時の扱いも要る | — | — |`, `| ${result.exportSha} | ほかに気づいたこと | 返品の時の扱いも要る | — | 次の回に、依頼者に範囲として確かめる |`);
  await writeFile(join(dir, '01-回答の記録.md'), filled);
  assert.equal((await checkRequirementSet(dir, { tier: 3 })).errors.filter(error => error.code === 'human-words-unlinked').length, rows.length - 1);
  await writeFile(join(dir, '01-回答の記録.md'), filled.replace('| ほかに気づいたこと | 返品の時の扱いも要る |', '| ほかに気づいたこと | 返品の扱いも要る |'));
  assert.equal((await checkRequirementSet(dir, { tier: 3 })).errors.filter(error => error.code === 'human-words-unlinked').length, rows.length);
});

test('取り込みを重ねても、行き先の表は 1 つで、同じ文が二重に並ばず、前の節の照合も通ったまま', async t => {
  const { root, dir } = await project(t);
  const first = await importOf(root, { ...exportOf(await sheetFor(dir, '依頼者')), other: '返品の時の扱いも要る' }, 'first');
  const again = await importOf(root, { ...exportOf(await sheetFor(dir, '依頼者')), other: '返品の時の扱いも要る' }, 'first');
  assert.equal(again.status, 'already');
  const second = await importOf(root, { ...exportOf(await sheetFor(dir, '受注担当')), other: '返品の時の扱いも要る' }, 'second');
  const text = (await readFile(join(dir, '01-回答の記録.md'), 'utf8')).replace(/\r\n/g, '\n');
  assert.equal(text.split(LINK_HEADING).length, 2, '表は 1 つ');
  const other = linkRows(text).filter(row => row[1] === 'ほかに気づいたこと');
  assert.deepEqual(other.map(row => row[0]), [first.exportSha, second.exportSha], '書き出しごとに 1 行ずつ');
  assert.deepEqual((await checkRequirementSet(dir, { tier: 3 })).errors.filter(error => /^answer-import-/.test(error.code)), []);
});

test('取り込みの出力に reflect（AI が正本へ写す物の案内）があり、人が書いた 1 文ごとに、写す文と出どころに貼る文を持つ', async t => {
  const { root, dir } = await project(t);
  const result = await importOf(root, { ...exportOf(await sheetFor(dir, '依頼者')), other: '返品の時の扱いも要る' }, 'first');
  assert.ok(Array.isArray(result.reflect));
  const item = result.reflect.find(entry => entry.text === '返品の時の扱いも要る');
  assert.deepEqual([item.kind, item.source, item.row], ['words', `画面の言葉 ${result.exportSha} ほかに気づいたこと`, null]);
  assert.ok(result.reflect.every(entry => ['kind', 'question', 'file', 'row', 'table', 'column', 'text', 'source', 'todo'].every(key => Object.hasOwn(entry, key))));
});
