// 道具が最初に展開した組（依頼の記録に印のある組）では、重い観点の行（値のある物も「該当なし」の物も）は、出どころの列に何と書いて
// あっても、骨子の合意か、画面の本人の答え・○ と照らせなければ、担当の人の ○ を求める。印の無い組は今までどおり。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { markRowFingerprint } from '../tools/lib/requirements-checks.mjs';
import * as views from '../tools/lib/requirements-views.mjs';
const { readAnswerImportRecordText, renderRequirementViews } = views;
const OWNER_CHECK_GROUP = views.OWNER_CHECK_GROUP ?? '（見出しが無い）';
import { HEAVY_NON_FUNCTIONAL_ASPECTS } from '../tools/lib/requirements-weight.mjs';
import { parseRequirementSet } from '../tools/lib/requirements-model.mjs';
import { IMPORT_COLUMNS, aiIds, baseFiles, ids, importSection, issueRow, judge, pageOf, sourcesOf, withSections } from './helpers/requirements-answer-set.mjs';
import { withMarkPrints } from './helpers/mark-prints.mjs';

const PEOPLE = [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '訂正']];
// 保持と削除（NF-10）の行の観点を軽い名前に書き換え、同じ観点を、出どころ「依頼」の「該当なし」の新しい行（NF-13）で覆い直した正本。
// 権限（NF-07）は、値のある行の出どころを「依頼」と書いた形。
function recovered(source = '依頼', status = '合意') {
  const files = baseFiles({ answerers: PEOPLE, aspects: { 権限: { value: '経理課だけが見られる', answerer: '経理課長', source: '依頼' } } });
  const text = files['02-全体に関わること.md']
    .replace('| 保持と削除の扱い | NF-10 | 保持と削除 | 該当なし（合成の試験の材料） |', '| 記録を 7 年残す | NF-10 | 記録の置き場 | 7 年残す |')
    .replace(/\n$/, `\n| 保持と削除の扱い | NF-13 | 保持と削除 | 該当なし（消さないので要らない） | 経理課長 | ${source} | ${status} | — |\n`);
  assert.ok(text.includes('| NF-13 |') && text.includes('記録の置き場'));
  return { ...files, '02-全体に関わること.md': text };
}
// 印の行の節（今の文の指紋つき）。marks は [ID, 印]。
function marked(files, person, exportSha, marks) {
  const model = parseRequirementSet(sourcesOf(files));
  const section = `\n## 画面からの取り込み（${person}、版 0123456789ab、書き出し ${exportSha}）\n\n${IMPORT_COLUMNS}${marks
    .map(([id, mark]) => `| 画面の問い | ${id} | ${mark} そのとおり | ${person} | — | 0123456789ab | ${exportSha} | screen（file の控え） | ${mark} | — |`).join('\n')}\n`;
  const added = withSections(files, [section]);
  return { ...added, '01-回答の記録.md': withMarkPrints(added['01-回答の記録.md'], { [exportSha]: Object.fromEntries(marks.map(([id]) => [id, markRowFingerprint(model.definitions[id])])) }) };
}
const unmarked = judged => ids(judged.blockers.unmarkedHeavy);

test('材料の確かめ: 保持と削除・権限は重い観点', () => {
  assert.ok(HEAVY_NON_FUNCTIONAL_ASPECTS.includes('保持と削除') && HEAVY_NON_FUNCTIONAL_ASPECTS.includes('権限'));
});

test('印のある組: 重い観点を、出どころ「依頼」の「該当なし」の行で覆い直しても、担当の人の ○ が無ければ承認できず、担当の人の画面に印の行が出る', () => {
  const judged = judge(recovered(), { provenance: true, known: ['経理課長'] });
  assert.ok(unmarked(judged).includes('NF-13'), JSON.stringify(unmarked(judged)));
  assert.equal(judged.blockers.canApprove, false);
  assert.ok(aiIds(pageOf(judged, '経理課長')).includes('NF-13'));
  assert.ok(!aiIds(pageOf(judged, '依頼した人')).includes('NF-13'), '担当でない人の画面には出ない');
});

test('印のある組: 値のある重い観点の行の出どころを「依頼」と書いても、出どころの字や状態を変えても、同じく止まる', () => {
  assert.ok(unmarked(judge(recovered(), { provenance: true, known: ['経理課長'] })).includes('NF-07'));
  for (const [source, status] of [['依頼（Q-01）', '合意'], ['Q-01', '合意'], ['依頼', '確認済み']]) {
    assert.ok(unmarked(judge(recovered(source, status), { provenance: true, known: ['経理課長'] })).includes('NF-13'), `${source}・${status}`);
  }
});

test('印のある組: 別の人の ○・別の行への ○ では通らず、担当の人が今の文に付けた ○ で通る。○ の後に行の文を書き換えると、また止まる', () => {
  const files = recovered();
  assert.ok(unmarked(judge(marked(files, '依頼した人', 'abababababab', [['NF-13', '○']]), { provenance: true, known: ['経理課長'] })).includes('NF-13'), '別の人');
  assert.ok(unmarked(judge(marked(files, '経理課長', 'abababababab', [['NF-10', '○']]), { provenance: true, known: ['経理課長'] })).includes('NF-13'), '別の行');
  const mine = marked(files, '経理課長', 'abababababab', [['NF-13', '○'], ['NF-07', '○']]);
  const passed = judge(mine, { provenance: true, known: ['経理課長'] });
  assert.deepEqual(passed.imports.errors, []);
  assert.ok(!unmarked(passed).includes('NF-13') && !unmarked(passed).includes('NF-07'), JSON.stringify(unmarked(passed)));
  assert.ok(!aiIds(pageOf(passed, '経理課長')).includes('NF-13'), 'もう一度の印を聞かない');
  const rewritten = { ...mine, '02-全体に関わること.md': mine['02-全体に関わること.md'].replace('該当なし（消さないので要らない）', '該当なし（3 年で消すので要らない）') };
  assert.ok(unmarked(judge(rewritten, { provenance: true, known: ['経理課長'], recordFrom: mine })).includes('NF-13'), '書き換えた後');
});

test('印の無い組（前の版で展開した組・手で作った組）は、今までどおり通る', () => {
  const judged = judge(recovered());
  assert.deepEqual(unmarked(judged), []);
  assert.ok(!aiIds(pageOf(judged, '経理課長')).includes('NF-13'));
});

test('取り込みの記録を読む口は、依頼の記録に印がある時だけ、印を足して渡す（印の無い案件では、ファイルの中身のまま）', async t => {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'harness-provenance-'));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); await rm(root, { recursive: true, force: true }); });
  const dir = join(root, 'docs/product/requirements');
  await mkdir(dir, { recursive: true });
  await mkdir(join(root, 'docs/product/intake/a'), { recursive: true });
  await writeFile(join(root, 'docs/product/intake/a/intake.json'), JSON.stringify({ id: 'a' }));
  assert.equal(await readAnswerImportRecordText(dir), null);
  const raw = '{"schemaVersion":1,"sections":[]}\n';
  await writeFile(join(dir, '取り込みの記録.json'), raw);
  assert.equal(await readAnswerImportRecordText(dir), raw);
  await writeFile(join(root, 'docs/product/intake/a/intake.json'), JSON.stringify({ id: 'a', heavyProvenance: true }));
  // 印は 2 か所（依頼の記録と、取り込みの記録の expandedBy）。両方にある時は、印を足して渡す。
  await writeFile(join(dir, '取り込みの記録.json'), '{"schemaVersion":1,"sections":[],"expandedBy":["a"]}\n');
  assert.deepEqual(JSON.parse(await readAnswerImportRecordText(dir)), { schemaVersion: 1, sections: [], expandedBy: ['a'], heavyProvenance: true, knownAnswerers: [] });
  // 取り込みの記録が無い（片方だけ）時も、印のある組として渡し、食い違いを添える（点検が失敗にする）。
  await rm(join(dir, '取り込みの記録.json'));
  assert.deepEqual(JSON.parse(await readAnswerImportRecordText(dir)), { schemaVersion: 1, sections: [], heavyProvenance: true, knownAnswerers: [], provenanceMismatch: [{ intake: 'a', missing: 'record' }] });
  assert.equal((await readFile(join(root, 'docs/product/intake/a/intake.json'), 'utf8')).includes('heavyProvenance'), true);
});

test('印のある組で出る、人の出どころの重い行は、「AI が足したこと」の種類の見出しと分け、確かめが要る決まりの見出しで出る（用紙の md にも同じ見出し）', () => {
  const judged = judge(recovered(), { provenance: true, known: ['経理課長'] });
  const page = pageOf(judged, '経理課長');
  const row = page.data.ai.find(entry => entry.id === 'NF-13');
  assert.equal(row.group, OWNER_CHECK_GROUP);
  assert.match(OWNER_CHECK_GROUP, /あなたの確かめが要る/);
  assert.doesNotMatch(OWNER_CHECK_GROUP, /AI/);
  assert.ok(row.markable && row.heavy);
  const sheet = renderRequirementViews(judged.sources, judged.options).get(page.sheet.sheet);
  assert.match(sheet, new RegExp(`\\*\\*${OWNER_CHECK_GROUP}\\*\\*`));
  // AI が足した行は、今までの種類の見出しのまま。
  const ai = judge(baseFiles({ answerers: PEOPLE, rules: [['訂正には理由を書く', 'BR-01', 'AI の提案', '提案']] }), { provenance: true, known: ['経理課長'] });
  assert.equal(pageOf(ai, '経理課長').data.ai.find(entry => entry.id === 'BR-01')?.group ?? pageOf(ai, '依頼した人').data.ai.find(entry => entry.id === 'BR-01').group, '業務の決まり');
});

test('？ で 1 人だけに回し、その人が未決の答えで決めた行は、回した本人にはもう一度聞かず、回された人の画面だけで ○ をもらう', () => {
  const RULE = [['推移には、前年の同じ月との差を出す', 'BR-01', 'AI の提案', '提案']];
  const issue = (status, answerer) => issueRow({ id: 'ISS-01', title: '前年の同じ月とも比べますか', answerer, status, link: 'BR-01、画面の印 aaaaaaaaaaaa' });
  const unsure = (files, note) => {
    const files2 = marked(files, '経理課長', 'aaaaaaaaaaaa', [['BR-01', '？']]);
    return { ...files2, '01-回答の記録.md': files2['01-回答の記録.md'].replace('？ そのとおり', `？ 分からない: ${note}`) };
  };
  const decided = person => importSection(person, 'bbbbbbbbbbbb', [['前年の同じ月とも比べますか', 'ISS-01', 'A: はい', 'A']]);
  const shown = (files, sections) => { const judged = judge(withSections(files, sections)); return [unmarked(judged), aiIds(pageOf(judged, '経理課長')), aiIds(pageOf(judged, '依頼した人'))]; };
  const files = (status, answerer = '依頼した人') => baseFiles({ answerers: PEOPLE, rules: RULE, issues: [issue(status, answerer)] });
  // 依頼した人が答えて閉じた: ○ はまだ要る（承認を止める）。聞くのは依頼した人だけ。
  assert.deepEqual(shown(unsure(files('決定'), '依頼した人に聞いてください'), [decided('依頼した人')]), [['BR-01'], [], ['BR-01']]);
  // 誰にも回していない ？ と、回された人が答えていない時は、今までどおり本人の画面に出る（どこにも出ない行を作らない）。
  assert.deepEqual(shown(unsure(files('決定'), 'まだ決めていない'), [decided('依頼した人')])[1], ['BR-01'], '名指しの無い ？');
  assert.deepEqual(shown(unsure(files('決定', '経理課長'), '依頼した人に聞いてください'), [decided('経理課長')])[1], ['BR-01'], '未決に答えたのが本人');
});
