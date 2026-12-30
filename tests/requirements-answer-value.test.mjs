// 重い観点の問いの答えの文をそのまま値に入れた行は、その人の ○ と数える（値だけを比べる）。中身の無い重い行は画面に出さない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { screenAnswerRows } from '../tools/lib/requirements-checks.mjs';
import { unseenStoppingRows } from '../tools/lib/requirements-views.mjs';
import { aiIds, baseFiles, ids as allIds, importSection, issueRow, judge as judgeSet, pageOf, withSections } from './helpers/requirements-answer-set.mjs';

// 見るのは、この試験が材料にする費用の行（NF-11）と、非機能でない行（印のある組では、ほかの重い観点の行は出どころが無いので止まる）。
const ids = list => allIds(list).filter(id => !id.startsWith('NF-') || id === 'NF-11');

// 値だけの一致で数えるのは、道具が展開した組（印のある組）で、観点の名前が題の頭にある問いへの答えだけ。
const judge = (files, options = {}) => judgeSet(files, { provenance: true, known: ['経理課長'], ...options });
const COST_TITLE = '非機能の観点「費用」: 月の費用の上限はいくらですか（非機能の観点）';

const COST_ISSUE = issueRow({ id: 'ISS-01', title: COST_TITLE, answerer: '経理課長', candidates: 'A: 月 5 万円まで B: 上限の決まりは無い', status: '決定', link: 'NF-11' });
const costRow = (value, source = '画面の答え aaaaaaaaaaaa ISS-01') => ({ 費用: { value, answerer: '経理課長', source: `AI の提案（${source}）`, status: '提案' } });
const costAnswer = (answer, label = 'A', person = '経理課長') => importSection(person, 'aaaaaaaaaaaa', [[COST_TITLE, 'ISS-01', answer, label]]);

test('重い観点の問いの答えの文を値にそのまま入れた行は、その人の ○ と数える（決めることの文は比べない）', () => {
  const judged = judge(withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('月 5 万円まで') }), [costAnswer('A: 月 5 万円まで')]));
  assert.deepEqual(judged.imports.errors, []);
  const rows = screenAnswerRows(judged.model, judged.model.definitions['NF-11'], judged.imports.verified);
  assert.deepEqual(rows.map(row => [row.counts, row.by]), [[true, 'value']]);
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), []);
  assert.ok(!aiIds(pageOf(judged, '経理課長')).includes('NF-11'), 'もう一度の ○ を聞かない');
});

test('直して書いた答え（補足つき）も、書いた文の全体が値と同じなら数える。全角と半角・空白の違いは同じと見る', () => {
  const judged = judge(withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('月 10 万円まで。超える時は社長が決める') }),
    [costAnswer('月 １０  万円まで。超える時は社長が決める。補足: 去年は 8 万円でした', '—')]));
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), []);
});

test('値を 1 字でも変えた行・別の問いの答え・別の人の答え・作り物の書き出しの印は数えない', () => {
  const stopped = (files, options) => ids(judge(files, options).blockers.unmarkedHeavy);
  const answered = [costAnswer('A: 月 5 万円まで')];
  // 1 字違い（値に 1 字足す・減らす）。
  assert.deepEqual(stopped(withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('月 5 万円までとする') }), answered)), ['NF-11']);
  assert.deepEqual(stopped(withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('月 5 万円') }), answered)), ['NF-11']);
  // 選ばなかった候補の文。
  assert.deepEqual(stopped(withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('上限の決まりは無い') }), answered)), ['NF-11']);
  // 別の問いの答え（出どころが指す問いに、その答えが無い）。
  const other = issueRow({ id: 'ISS-02', title: '訂正の上限はいくらですか', answerer: '経理課長', candidates: 'A: 月 5 万円まで B: 無い', status: '決定' });
  assert.deepEqual(stopped(withSections(baseFiles({ issues: [COST_ISSUE, other], aspects: costRow('月 5 万円まで') }),
    [importSection('経理課長', 'aaaaaaaaaaaa', [['訂正の上限はいくらですか', 'ISS-02', 'A: 月 5 万円まで', 'A']])])), ['NF-11']);
  // 別の観点の行に写した答え（問いが結ぶのは費用の行。保持と削除の行の値に同じ文を書いても数えない）。
  const generic = issueRow({ id: 'ISS-01', title: COST_TITLE, answerer: '経理課長', candidates: 'A: 月 5 万円まで B: 決まりは無い', status: '決定', link: 'NF-11' });
  assert.ok(allIds(judge(withSections(baseFiles({ issues: [generic], aspects: { 保持と削除: { value: '決まりは無い', answerer: '経理課長', source: 'AI の提案（画面の答え aaaaaaaaaaaa ISS-01）', status: '提案' } } }),
    [costAnswer('B: 決まりは無い', 'B')])).blockers.unmarkedHeavy).includes('NF-10'));
  // 別の人の答え（問いの答える人でない人）。
  assert.deepEqual(stopped(withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('月 5 万円まで') }), [costAnswer('A: 月 5 万円まで', 'A', '依頼した人')])), ['NF-11']);
  // 作り物の書き出しの印（取り込みに無い印）。
  assert.deepEqual(stopped(withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('月 5 万円まで', '画面の答え bbbbbbbbbbbb ISS-01') }), answered)), ['NF-11']);
  // 出どころに印を書いていない行（AI が値だけを書いた）。
  assert.deepEqual(stopped(withSections(baseFiles({ issues: [COST_ISSUE], aspects: { 費用: { value: '月 5 万円まで', answerer: '経理課長', source: 'AI の提案', status: '提案' } } }), answered)), ['NF-11']);
  // 「おすすめでよい」「分からない」は人の文でない。
  assert.deepEqual(stopped(withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('分からない') }), [costAnswer('分からない', '—')])), ['NF-11']);
});

test('取り込みの節を後から手で直して答えを合わせても数えない（取り込みの記録と合わない節）', () => {
  const before = withSections(baseFiles({ issues: [COST_ISSUE], aspects: costRow('上限の決まりは無い') }), [costAnswer('A: 月 5 万円まで')]);
  const after = { ...before, '01-回答の記録.md': before['01-回答の記録.md'].replace('A: 月 5 万円まで', 'B: 上限の決まりは無い').replace('| A |', '| B |') };
  const judged = judge(after, { recordFrom: before });
  assert.ok(judged.imports.errors.some(error => error.code === 'answer-import-changed'));
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), ['NF-11']);
});

test('中身の無い重い行（値が空で、開いた未決を指す行）は、印を付ける行として画面に出さない。問いは出る', () => {
  const open = issueRow({ id: 'ISS-01', title: COST_TITLE, answerer: '経理課長', candidates: 'A: 月 5 万円まで B: 上限の決まりは無い' });
  const judged = judge(baseFiles({ issues: [open], aspects: { 費用: { value: '—', answerer: '経理課長', source: 'AI の提案', status: '未決', issue: 'ISS-01' } } }));
  const page = pageOf(judged, '経理課長');
  assert.deepEqual(page.data.qs.map(question => question.id), ['ISS-01']);
  assert.ok(!aiIds(page).includes('NF-11'), '題だけの行を出さない');
  // 承認は、問いと行の両方で止まったまま（確かめを減らしていない）。
  assert.deepEqual(ids(judged.blockers.stopping), ['ISS-01']);
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), ['NF-11']);
  assert.deepEqual(unseenStoppingRows(judged.sources, judged.options), [], '問いが画面に出ているので、出ない止める行に数えない');
});

test('値が空でも、指す未決が閉じている重い行は、今までどおり印の行として出る', () => {
  const closed = issueRow({ id: 'ISS-01', title: COST_TITLE, answerer: '経理課長', status: '決定' });
  const judged = judge(baseFiles({ issues: [closed], aspects: { 費用: { value: '—', answerer: '経理課長', source: 'AI の提案', status: '提案', issue: 'ISS-01' } } }));
  assert.ok(aiIds(pageOf(judged, '経理課長')).includes('NF-11'));
});
