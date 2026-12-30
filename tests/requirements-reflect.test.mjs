// 取り込み済みで、まだ正本に写していない答えの案内（requirements reflect）の試験。
// 取り込みの出力の reflect は 1 回しか出ないので、会話が切れた後・道具を更新した後でも、同じ案内をもう一度出せる事を確かめる。
// 一時の案件で行う。会話の記録・答えは合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { ANSWER_EXPORT_FORMAT, importAnswerExport } from '../tools/lib/requirements-import.mjs';
import { pendingReflect, pendingReflectNotice } from '../tools/lib/requirements-reflect.mjs';
import { VIEW_RECORD_NAME, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { createThroughBrief, fillRequirementTemplate } from './helpers/intake-human.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const run = promisify(execFile);
const temporaryBase = await realpath(tmpdir());
const SET = 'docs/product/requirements';
const REQUESTER = '依頼した人';

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-reflect-'));
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-reflect-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: '在庫の一覧' }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
const cellsOf = line => line.trim().slice(1, -1).split('|').map(cell => cell.trim());
// 案内の 1 件を、そのとおりに正本へ写す（AI の役の手）。
async function apply(root, item) {
  const path = join(root, SET, item.file), lines = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n').split('\n');
  let header = null, done = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith('|')) { header = null; continue; }
    if (header === null) { header = cellsOf(lines[index]); continue; }
    const cells = cellsOf(lines[index]), idAt = header.findIndex(column => /ID$/.test(column));
    if (idAt < 0 || cells[idAt] !== item.row) continue;
    const at = header.findIndex(column => column === item.column || column.startsWith(item.column));
    assert.ok(at >= 0, `列「${item.column}」が ${item.row} の表にある`);
    cells[at] = item.text;
    const source = header.indexOf('出どころ');
    if (item.source && source >= 0 && !cells[source].includes(item.source)) cells[source] = `${cells[source]}（${item.source}）`;
    lines[index] = `| ${cells.join(' | ')} |`;
    done += 1;
  }
  assert.equal(done, 1, `${item.row}（${item.file}）が 1 行`);
  await writeFile(path, lines.join('\n'));
}
async function screen(root) {
  const record = JSON.parse(await readFile(join(root, SET, '表示', VIEW_RECORD_NAME), 'utf8'));
  const sheet = record.answerSheets.find(entry => entry.answerer === REQUESTER);
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(await readFile(join(root, SET, '表示', sheet.page), 'utf8'))[1]);
  return { sheet, data };
}
// 展開 → AI が埋める → 依頼した人が画面の問いの全部に答える → 取り込み（正本には、まだ写さない）。
// 依頼した人が、今の画面の問いの全部に答えた書き出しを取り込む（pick は、問いごとに選ぶ候補。既定は最初の候補）。
// 「（…下に書く）」の候補は、下の欄に文を書かないと答えた事に数えないので、既定では選ばない。
// 「…は、使い始める前までに決める」の候補は、残りの 1 行を未決の一覧に足す別の道（通しの試験で確かめる）なので、ここの既定でも選ばない。
const SPECIAL_CHOICE = /(?:下に書く）|は、使い始める前までに決める（それまでは、[^（）]+）)$/;
const firstPlain = question => question.cands.find(choice => !SPECIAL_CHOICE.test(choice.text)) ?? null;
async function answerAll(root, name, second, pick = firstPlain) {
  const { sheet, data } = await screen(root);
  const questions = data.qs.map(question => {
    const picked = pick(question);
    return { id: question.id, n: question.n, heavy: question.heavy, choice: picked ? picked.label : 'free', text: picked ? '' : '依頼した人が決めた内容です', who: '', firstChoice: picked ? picked.label : 'free', sawAi: false, changedAfterAi: false };
  });
  const payload = { format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: `2026-12-08T00:00:${String(second).padStart(2, '0')}.000Z`, questions,
    marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: '○', note: '' })), figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })),
    figureNote: '', walks: [], walkNote: '', other: '', counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [] };
  const file = join(root, name);
  await writeFile(file, JSON.stringify(payload), 'utf8');
  const result = await importAnswerExport(root, { file, tier: 2 });
  assert.equal(result.status, 'imported');
  return { result, data };
}
async function imported(t) {
  const root = await project(t);
  await createThroughBrief(root, { title: '在庫の一覧', summary: '在庫の一覧を見るアプリを作りたい。', workload: ['rich-app'], tier: '2' });
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const { sheet, data } = await screen(root);
  assert.ok(data.qs.length >= 6, `依頼した人の問い: ${data.qs.length}`);
  const questions = data.qs.map(question => {
    const picked = firstPlain(question);
    return { id: question.id, n: question.n, heavy: question.heavy, choice: picked ? picked.label : 'free', text: picked ? '' : '依頼した人が決めた内容です', who: '', firstChoice: picked ? picked.label : 'free', sawAi: false, changedAfterAi: false };
  });
  const payload = { format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: '2026-12-08T00:00:01.000Z', questions,
    marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: '○', note: '' })), figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })),
    figureNote: '', walks: [], walkNote: '', other: '', counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [] };
  const file = join(root, 'export.json');
  await writeFile(file, JSON.stringify(payload), 'utf8');
  const result = await importAnswerExport(root, { file, tier: 2 });
  assert.equal(result.status, 'imported');
  assert.ok(result.reflect.length >= 6, `取り込みの案内: ${result.reflect.length}`);
  return { root, result, asked: data.qs.map(question => question.id) };
}
const keyOf = item => `${item.kind} ${item.row} ${item.column} ${item.text}`;

test('取り込んだ直後は、取り込みの出力の reflect と同じ案内を返す。半分だけ写した後は残りだけ、全部写した後は 0 件。写した後に画面を作り直すと、その問いは画面から消える', async t => {
  const { root, result, asked } = await imported(t);
  const first = await pendingReflect(root, { tier: 2 });
  assert.deepEqual(first, result.reflect, '取り込みの出力と同じ中身・同じ並び');
  assert.match(pendingReflectNotice(first.length, 2), /取り込み済みで、まだ正本に写していない答えが \d+ 件あります。画面を渡す前に requirements reflect --tier 2 のとおりに写してください/);
  assert.equal(pendingReflectNotice(0, 2), null);
  // 写さずに画面を作り直すと、同じ問いがもう一度出る（これを防ぐための案内）。
  await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.deepEqual((await screen(root)).data.qs.map(question => question.id).filter(id => asked.includes(id)).sort(), [...asked].sort(), '写す前は、同じ問いが残る');
  const half = first.slice(0, Math.floor(first.length / 2));
  for (const item of half) await apply(root, item);
  const rest = await pendingReflect(root, { tier: 2 });
  assert.deepEqual(rest.map(keyOf), first.slice(half.length).map(keyOf), '残りだけ');
  for (const item of rest) await apply(root, item);
  assert.deepEqual(await pendingReflect(root, { tier: 2 }), [], '全部写した後は 0 件');
  await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.deepEqual((await screen(root)).data.qs.map(question => question.id).filter(id => asked.includes(id)), [], '写した後は、答えた問いが画面から消える');
});

test('前の版で取り込んだ節（取り込みの記録に linkRequired が無く、依頼の記録に展開の印が無い組）でも、答えと重い観点の値の案内を返す', async t => {
  const { root, result } = await imported(t);
  const recordPath = join(root, SET, '取り込みの記録.json'), record = JSON.parse(await readFile(recordPath, 'utf8'));
  assert.ok(record.sections.length === 1 && record.sections[0].linkRequired === true);
  for (const section of record.sections) delete section.linkRequired;
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  for (const name of await readdir(join(root, 'docs/product/intake'))) {
    const path = join(root, 'docs/product/intake', name, 'intake.json');
    const manifest = await readFile(path, 'utf8').then(JSON.parse, () => null);
    if (!manifest) continue;
    delete manifest.heavyProvenance;
    await writeFile(path, JSON.stringify(manifest, null, 2));
  }
  const pending = await pendingReflect(root, { tier: 2 });
  const kinds = kind => pending.filter(item => item.kind === kind).map(item => `${item.row} ${item.column}`).sort();
  assert.deepEqual(kinds('heavy-answer'), result.reflect.filter(item => item.kind === 'heavy-answer').map(item => `${item.row} ${item.column}`).sort(), '重い観点の値');
  assert.deepEqual(kinds('answer'), result.reflect.filter(item => item.kind === 'answer').map(item => `${item.row} ${item.column}`).sort(), '重い観点でない問いの答え');
  for (const item of pending) await apply(root, item);
  assert.deepEqual(await pendingReflect(root, { tier: 2 }), []);
});

test('CLI: requirements reflect は読むだけで、案内を JSON で出す（0 件の時は、写していない答えはありません）。requirements check と views --write は、写していない答えがある時だけ知らせを足す', async t => {
  const { root, result } = await imported(t);
  // CLI は、自分の置き場所から案件の根を決めるので、道具を案件の中に置いて呼ぶ。
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  const cli = (...args) => run(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root }).then(done => ({ code: 0, ...done }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));
  const before = await readFile(join(root, SET, '30-未決.md'), 'utf8');
  const shown = await cli('requirements', 'reflect', '--tier', '2');
  assert.equal(shown.code, 0, shown.stderr);
  assert.deepEqual(JSON.parse(shown.stdout).reflect, result.reflect);
  assert.equal(JSON.parse(shown.stdout).count, result.reflect.length);
  assert.equal(await readFile(join(root, SET, '30-未決.md'), 'utf8'), before, '読むだけ');
  const notice = new RegExp(`取り込み済みで、まだ正本に写していない答えが ${result.reflect.length} 件あります。画面を渡す前に requirements reflect --tier 2 のとおりに写してください（写さずに画面を渡すと、同じ事をもう一度聞きます）`);
  const checked = await cli('requirements', 'check', '--tier', '2');
  assert.match(checked.stderr, notice);
  assert.equal(JSON.parse(checked.stdout).unreflected, result.reflect.length);
  assert.match(checked.stderr, /次の手（answer-not-reflected）: requirements reflect --tier 2 の案内のとおりに写す/);
  const written = await cli('requirements', 'views', '--tier', '2', '--write');
  assert.equal(written.code, 0, written.stderr);
  assert.match(written.stderr, notice);
  assert.equal(JSON.parse(written.stdout).unreflected, result.reflect.length);
  for (const item of result.reflect) await apply(root, item);
  const none = await cli('requirements', 'reflect', '--tier', '2');
  assert.deepEqual([JSON.parse(none.stdout).count, JSON.parse(none.stdout).reflect], [0, []]);
  assert.match(none.stderr, /写していない答えはありません/);
  const after = await cli('requirements', 'views', '--tier', '2', '--write');
  assert.doesNotMatch(after.stderr, /まだ正本に写していない答え/);
  assert.equal('unreflected' in JSON.parse(after.stdout), false);
});

test('後の取り込みで答えが変わった問いは、後の答えの案内だけを返す（前の答えの案内は返さない）。人の答えと違う決め方で閉じた問いは、閉じ直す案内を返さない', async t => {
  const { root, result, asked } = await imported(t);
  const dir = join(root, SET);
  // 写さずに画面を作り直し、同じ人が、候補が 2 つ以上ある問いの 1 つだけ、別の候補を選んで答え直す。
  await writeRequirementViews(dir, { tier: 2 });
  const again = (await screen(root)).data;
  const plain = question => question.cands.filter(choice => !SPECIAL_CHOICE.test(choice.text));
  const changed = again.qs.find(question => asked.includes(question.id) && plain(question).length >= 2);
  assert.ok(changed, '候補が 2 つ以上ある問い');
  const [before, after] = plain(changed);
  const second = await answerAll(root, 'export-2.json', 2, question => (question.id === changed.id ? after : firstPlain(question)));
  assert.deepEqual([second.result.rejected, second.result.conflicts], [[], []]);
  const pending = await pendingReflect(root, { tier: 2 });
  const forChanged = pending.filter(item => item.question === changed.id);
  assert.ok(forChanged.length >= 1 && forChanged.every(item => item.text.includes(after.text)), `後の答えの案内: ${JSON.stringify(forChanged.map(keyOf))}`);
  assert.deepEqual(pending.filter(item => item.question === changed.id && item.text.includes(before.text)).map(keyOf), [], '前の答えの案内は返さない');
  const places = pending.map(item => `${item.kind} ${item.row} ${item.column}`);
  assert.deepEqual(places.filter((place, index) => places.indexOf(place) !== index), [], '同じ行の同じ列に、案内は 1 件だけ');
  assert.ok(pending.length <= result.reflect.length, `2 回取り込んでも、案内は増えない（${pending.length} 件・1 回目 ${result.reflect.length} 件）`);
  // 後の答えの案内のとおりに写すと、その問いの案内は 0 件になる（前の答えを写せ、と言い直さない）。
  for (const item of forChanged) await apply(root, item);
  assert.deepEqual((await pendingReflect(root, { tier: 2 })).filter(item => item.question === changed.id).map(keyOf), [], '後の答えを写した後は、その問いの案内が残らない');
  // 別の問いを、人の答えと違う決め方で閉じる（状態を取り下げにする）。その問いの案内は返さない。
  const closed = pending.find(item => item.kind === 'answer' && item.question !== changed.id);
  assert.ok(closed, '閉じる問い');
  await apply(root, { ...closed, text: '取り下げ（今回の依頼から外した）', source: null });
  const rest = await pendingReflect(root, { tier: 2 });
  assert.deepEqual(rest.filter(item => item.kind === 'answer' && item.question === closed.question).map(keyOf), [], '閉じた問いを閉じ直す案内は返さない');
  // 今の動き: 閉じた問いが重い観点の問いで、観点の値がまだ空なら、値に写す案内（heavy-answer）は残る（人の答えは消えていないため）。
  assert.deepEqual(rest.filter(item => item.question === closed.question).map(item => item.kind), pending.filter(item => item.question === closed.question && item.kind === 'heavy-answer').map(item => item.kind), '閉じた問いに残るのは、観点の値に写す案内だけ');
  const others = item => item.question !== closed.question && item.question !== changed.id;
  assert.deepEqual(rest.filter(others).map(keyOf), pending.filter(others).map(keyOf), 'ほかの問いの案内は変わらない');
});
