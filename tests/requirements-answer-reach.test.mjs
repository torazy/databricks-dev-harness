// 承認を止める行は、必ず誰か 1 人の回答の画面に出る（割り当ての無い行は依頼した人の画面）。出ない時は点検が失敗する。
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRequirements } from '../tools/lib/requirements-checks.mjs';
import { SET_CHECK_ERROR_CODES, UNSEEN_STOP_ERROR_CODE, unseenStoppingRows, unseenStops } from '../tools/lib/requirements-views.mjs';
import { WRITING_FORMS } from '../tools/lib/requirements-next-steps.mjs';
import { ASPECTS, aiIds, baseFiles, ids, judge, pageOf } from './helpers/requirements-answer-set.mjs';

const RULE = '訂正には理由を必ず書く';

test('どの答える人のまとまりにも入らない、AI が足した重い決まりは、依頼した人の画面に出る', () => {
  const judged = judge(baseFiles({ rules: [[RULE, 'BR-01']] }));
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), ['BR-01']);
  assert.ok(aiIds(pageOf(judged, '依頼した人')).includes('BR-01'), '依頼した人の画面に出る');
  assert.ok(!aiIds(pageOf(judged, '経理課長')).includes('BR-01'), '割り当ての無い人の画面には出ない');
  assert.deepEqual(unseenStoppingRows(judged.sources, judged.options), []);
});

test('まとまりを読む人がいる行は、その人の画面にだけ出る（依頼した人には回さない）', () => {
  const judged = judge(baseFiles({ rules: [[RULE, 'BR-01']], answerers: [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '訂正']] }));
  assert.ok(aiIds(pageOf(judged, '経理課長')).includes('BR-01'));
  assert.ok(!aiIds(pageOf(judged, '依頼した人')).includes('BR-01'));
});

test('依頼した人が答える人の表に無い時は、表の最初の人の画面に出る', () => {
  const judged = judge(baseFiles({ rules: [[RULE, 'BR-01']], answerers: [['社長', '頼んだ人', '—'], ['経理課長', '訂正を承認する人', '—']],
    aspects: Object.fromEntries(ASPECTS.map(aspect => [aspect, { answerer: '社長' }])) }));
  assert.ok(aiIds(pageOf(judged, '社長')).includes('BR-01'));
  assert.deepEqual(unseenStoppingRows(judged.sources, judged.options), []);
});

test('答える人の列に、答える人の表に無い人を書いた重い行は、依頼した人に回さない（答える人の無い行として点検が失敗し、画面は準備中になる）', () => {
  const judged = judge(baseFiles({ aspects: { 費用: { value: '月 5 万円まで', answerer: '情報システム', source: 'AI の提案', status: '提案' } } }));
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), ['NF-11']);
  assert.ok(checkRequirements({ files: judged.sources, model: judged.model, tier: 2 }).errors.some(error => error.code === 'unknown-answerer' && error.id === 'NF-11'));
  assert.ok(!aiIds(pageOf(judged, '依頼した人')).includes('NF-11'));
});

test('承認を止める物がどの人の画面にも出ていない時、点検が失敗し、どの行を誰に割り当てるかを言う', () => {
  const judged = judge(baseFiles({ rules: [[RULE, 'BR-01'], ['締めた月の訂正は翌月に入れる', 'BR-02']] }));
  const summary = [{ unit: '訂正', stopping: [], heavyWithoutScreen: [], unmarkedHeavy: ids(judged.blockers.unmarkedHeavy), laterUnconfirmed: [] }];
  assert.deepEqual(summary[0].unmarkedHeavy, ['BR-01', 'BR-02']);
  const pages = ['依頼した人', '経理課長'].map(person => { const page = pageOf(judged, person); return { entry: page.sheet, data: page.data }; });
  // 今の決まりでは 2 行とも画面に出る（依頼した人の画面）。
  assert.deepEqual(unseenStops(judged.model, pages, summary), []);
  // 画面から行が落ちた形（出す相手の決まりが崩れた時）: 落ちた行ごとに失敗する。
  const dropped = pages.map(page => ({ entry: page.entry, data: { ...page.data, ai: [] } }));
  const unseen = unseenStops(judged.model, dropped, summary);
  assert.deepEqual(unseen.map(entry => [entry.code, entry.id]), [[UNSEEN_STOP_ERROR_CODE, 'BR-01'], [UNSEEN_STOP_ERROR_CODE, 'BR-02']]);
  for (const entry of unseen) assert.match(entry.detail, /どの人の回答の画面にも出ていない/);
  assert.match(unseen[0].detail, /答える人の表に書く/);
  assert.match(unseen[0].detail, new RegExp(RULE));
  // 合意にした印の無い重い行は、別の点検（heavy-mark-not-from-screen）が失敗にするので、ここでは数えない。
  const agreed = judge(baseFiles({ rules: [[RULE, 'BR-01', 'AI の提案', '合意']] }));
  assert.deepEqual(unseenStoppingRows(agreed.sources, agreed.options), []);
  assert.ok(agreed.imports.errors.some(error => error.code === 'heavy-mark-not-from-screen' && error.id === 'BR-01'));
  assert.ok(SET_CHECK_ERROR_CODES.includes(UNSEEN_STOP_ERROR_CODE));
  assert.equal(typeof WRITING_FORMS[UNSEEN_STOP_ERROR_CODE], 'string');
});

test('まとまりが 1 つ・答える人が 3 人・業務の決まり 4 行（答える人の列なし）: 4 行とも誰か 1 人の画面に出て、どの画面にも出ない行は 0', () => {
  const rules = [[RULE, 'BR-01'], ['締めた月の訂正は翌月に入れる', 'BR-02'], ['承認した人と申請した人は別の人にする', 'BR-03'], ['差し戻しは 2 回までにする', 'BR-04']];
  const answerers = [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '—'], ['情報システムの田中さん', '売上の元を管理する人', '—']];
  const judged = judge(baseFiles({ rules, answerers }));
  const ruleIds = rules.map(row => row[1]);
  const table = judged.sources.find(file => file.path === '02-全体に関わること.md').text.split('\n').find(line => line.startsWith('| 決まり |'));
  assert.ok(table && !table.includes('答える人'), '業務の決まりの表に、答える人の列は無い');
  assert.equal(judged.model.units.length, 1, 'まとまりは 1 つ');
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), ruleIds, '4 行とも承認を止める');
  const shown = answerers.map(([person]) => aiIds(pageOf(judged, person)).filter(id => ruleIds.includes(id)));
  assert.deepEqual(shown.flat().sort(), ruleIds, `4 行とも、誰か 1 人の画面に 1 回だけ出る: ${JSON.stringify(shown)}`);
  assert.deepEqual(unseenStoppingRows(judged.sources, judged.options), [], 'どの画面にも出ない行は 0');
  assert.ok(!checkRequirements({ files: judged.sources, model: judged.model, tier: 2 }).errors.some(error => error.code === UNSEEN_STOP_ERROR_CODE), '点検は、画面に出ない行の失敗を出さない');
});
