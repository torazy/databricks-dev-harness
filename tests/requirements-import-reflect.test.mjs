// 取り込みの出力の reflect（答え 1 件ごとの、入れる行と書き方）。案内は、照らす側（点検・承認の止め）と同じ関数から作る。
// reflect のとおりに機械的に写した組で、その項目の照合が通り、同じ案内がもう出ない事を確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as checks from '../tools/lib/requirements-checks.mjs';
import { IMPORT_COLUMNS, baseFiles, ids, importSection, issueRow, judge, judge as judgeSet, sourcesOf, withSections } from './helpers/requirements-answer-set.mjs';
import { withMarkPrints } from './helpers/mark-prints.mjs';
import { parseRequirementSet } from '../tools/lib/requirements-model.mjs';

// 取り込みと同じ順: 先に正本の組の点検を回し（答えの反映の漏れを、点検と同じ所から集める）、その後に案内を作る。
const unreflected = judged => checks.checkRequirements({ files: judged.sources, model: judged.model, tier: 2, answerImportRecord: judged.recordText }).errors.filter(error => error.code === 'answer-not-reflected');
const guide = judged => { unreflected(judged); return (checks.reflectGuide ?? (() => []))(judged.model, judged.imports.verified); };
const SHA = 'aaaaaaaaaaaa';
const PEOPLE = [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '訂正']];

test('重い観点の問いの答え: その問いを未決の列で指す非機能の行の「値」に、答えの文をそのまま入れる案内が出て、そのとおりに写すと ○ と数える', () => {
  // 値に写して ○ と数えるのは、道具が展開した組（印のある組）の、題の頭に観点の名前がある問いへの答え。
  const COST_TITLE = '非機能の観点「費用」: 月の費用の上限はいくらですか（非機能の観点）';
  const judge = files => judgeSet(files, { provenance: true, known: ['経理課長'] });
  const issue = status => issueRow({ id: 'ISS-01', title: COST_TITLE, answerer: '経理課長', candidates: 'A: 月 5 万円まで B: 上限の決まりは無い', status, link: 'NF-11' });
  const section = importSection('経理課長', SHA, [[COST_TITLE, 'ISS-01', 'A: 月 5 万円まで', 'A']]);
  const before = judge(withSections(baseFiles({ answerers: PEOPLE, issues: [issue('未決')], aspects: { 費用: { value: '—', answerer: '経理課長', source: 'AI の提案', status: '提案', issue: 'ISS-01' } } }), [section]));
  // 同じ答えで、未決を閉じる案内（kind: answer）も別に 1 件出る。
  const items = guide(before).filter(item => item.question === 'ISS-01' && item.kind === 'heavy-answer');
  assert.equal(items.length, 1, JSON.stringify(guide(before)));
  const [item] = items;
  assert.deepEqual(guide(before).filter(entry => entry.question === 'ISS-01' && entry.kind === 'answer').map(entry => [entry.row, entry.column]), [['ISS-01', '状態']]);
  assert.deepEqual([item.file, item.row, item.column, item.text, item.source], ['02-全体に関わること.md', 'NF-11', '値', '月 5 万円まで', `画面の答え ${SHA} ISS-01`]);
  assert.match(item.todo, /未決の ID は列に残す/);
  // 案内のとおりに写す（値と出どころ。未決の列はそのまま）。
  const after = judge(withSections(baseFiles({ answerers: PEOPLE, issues: [issue('決定')], aspects: { 費用: { value: item.text, answerer: '経理課長', source: `AI の提案（${item.source}）`, status: '提案', issue: 'ISS-01' } } }), [section]));
  assert.deepEqual(after.imports.errors, []);
  // 印の無い組でも同じ案内が出る。観点の名前の無い題の問いへの答えには、この案内を出さない（写しても ○ と数えないため）。
  const costRow = { 費用: { value: '—', answerer: '経理課長', source: 'AI の提案', status: '提案', issue: 'ISS-01' } };
  assert.equal(guide(judgeSet(withSections(baseFiles({ answerers: PEOPLE, issues: [issue('未決')], aspects: costRow }), [section]))).filter(entry => entry.kind === 'heavy-answer').length, 1);
  const plainIssue = issueRow({ id: 'ISS-01', title: '月の費用の上限はいくらですか', answerer: '経理課長', candidates: 'A: 月 5 万円まで B: 上限の決まりは無い', link: 'NF-11' });
  assert.deepEqual(guide(judgeSet(withSections(baseFiles({ answerers: PEOPLE, issues: [plainIssue], aspects: costRow }), [importSection('経理課長', SHA, [['月の費用の上限はいくらですか', 'ISS-01', 'A: 月 5 万円まで', 'A']])]))).filter(entry => entry.kind === 'heavy-answer'), []);
  assert.deepEqual(checks.screenAnswerRows(after.model, after.model.definitions['NF-11'], after.imports.verified).map(row => row.counts), [true]);
  assert.ok(!ids(after.blockers.unmarkedHeavy).includes('NF-11'));
  assert.deepEqual(guide(after).filter(entry => entry.question === 'ISS-01'), [], '写した後は、同じ案内を出さない');
});

test('人が書いた文: 1 文ずつ、そのまま行の文にする案内（出どころに貼る文つき）が出て、そのとおりに行を書くと、行き先を求めなくなる', () => {
  const issue = issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長', candidates: 'A: 課長 B: 部長', status: '決定' });
  const section = importSection('経理課長', SHA, [['誰が承認しますか', 'ISS-01', 'A: 課長', 'A'], ['書かれていない仕事・ほかに気づいたこと', '—', '訂正には理由を必ず書く']]);
  const files = rules => withSections(baseFiles({ answerers: PEOPLE, issues: [issue], rules }), [section]);
  const before = judge(files([]), { link: true });
  const items = guide(before).filter(item => item.text === '訂正には理由を必ず書く');
  assert.equal(items.length, 1, JSON.stringify(guide(before)));
  const [item] = items;
  assert.equal(item.source, `画面の言葉 ${SHA} ほかに気づいたこと`);
  assert.equal(item.row, null);
  assert.match(item.table, /業務の決まり/);
  assert.match(item.todo, /説明/);
  assert.match(item.todo, /未決/);
  assert.match(item.todo, /行き先の表/);
  const after = judge(files([[item.text, 'BR-01', `AI の提案（${item.source}）`, '提案']]), { link: true });
  assert.deepEqual(checks.unlinkedHumanWords(after.model, after.imports.verified).map(entry => entry.sentence), []);
  assert.deepEqual(guide(after).filter(entry => entry.text === item.text), []);
});

test('「決まらないまま作り始めてよい」: 決める時・決める人・仮の答えの先頭を答えのとおりにする案内が出て、そのとおりに写すと、後で決めてよいと数える', () => {
  const TITLE = '7 年を過ぎた記録の消し方';
  const row = ({ when, decider, until }) => `| ${TITLE} | ISS-01 | 止めない | 戻せる | 経理課長 | ${when} | 記録が残り続ける | A: 消す B: 残す | ${decider} | ${until} | 稼働の 1 か月前 | NF-10 | 未決 |`;
  const section = importSection('経理課長', SHA, [[TITLE, 'ISS-01', '分からない。決まらないまま作り始めてよい（いつまで: 使い始める前。決める人: 経理課長。それまでの扱い: 消さないで残す）']]);
  const files = cells => withSections(baseFiles({ answerers: PEOPLE, issues: [row(cells)] }), [section]);
  const before = judge(files({ when: '試作を見て', decider: '依頼した人', until: 'おすすめは置かない' }));
  assert.deepEqual(ids(before.blockers.laterUnconfirmed), ['ISS-01']);
  const items = guide(before).filter(item => item.question === 'ISS-01');
  assert.deepEqual(items.map(item => [item.row, item.column, item.text]), [['ISS-01', '決める時', '使い始める前'], ['ISS-01', '決める人', '経理課長'], ['ISS-01', '仮の答え（おすすめ）と理由', '消さないで残す']]);
  assert.ok(items.every(item => item.file === '30-未決.md'));
  assert.match(items[2].todo, /先頭/);
  const cell = column => items.find(item => item.column === column).text;
  const after = judge(files({ when: cell('決める時'), decider: cell('決める人'), until: cell('仮の答え（おすすめ）と理由') }));
  assert.deepEqual(ids(after.blockers.laterUnconfirmed), []);
  assert.deepEqual(guide(after).filter(item => item.question === 'ISS-01'), []);
});

test('写す物の無い取り込み（候補を選んだ答えと ○ だけ）は、空の配列', () => {
  const issue = issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長', candidates: 'A: 課長 B: 部長', status: '決定' });
  const judged = judge(withSections(baseFiles({ answerers: PEOPLE, issues: [issue] }), [importSection('経理課長', SHA, [['誰が承認しますか', 'ISS-01', 'A: 課長', 'A']])]), { link: true });
  assert.ok(typeof checks.reflectGuide === 'function', '案内を作る関数がある');
  assert.deepEqual(guide(judged), []);
});

test('骨子の直しの未決に「前のまま」「書き直す」と答えた後に、文書に残っている文・戻っていない文は、承認の守りと同じ一覧から 1 件ずつ案内にする', async () => {
  const imports = await import('../tools/lib/requirements-import.mjs');
  const toReflect = imports.briefAmendReflect ?? (() => []);
  const problems = [
    { issue: 'ISS-05', label: '今回やること', answer: 'B: 前のまま', kind: 'left', text: '申請した人による取り下げ', paths: ['docs/product/requirements/00-製品.md', 'docs/product/requirements/10-訂正.md'] },
    { issue: 'ISS-05', label: '今回やること', answer: 'B: 前のまま', kind: 'missing', text: '訂正の履歴の一覧', paths: [] },
  ];
  const items = toReflect(problems);
  assert.deepEqual(items.map(item => [item.kind, item.question, item.file, item.text, item.source]), [
    ['brief-amend', 'ISS-05', 'docs/product/requirements/00-製品.md', '申請した人による取り下げ', null],
    ['brief-amend', 'ISS-05', null, '訂正の履歴の一覧', null]]);
  assert.match(items[0].table, /00-製品\.md、.*10-訂正\.md/);
  assert.match(items[0].todo, /今回やること.*前のまま.*消すか、人の答えのとおりに書き直す/);
  assert.match(items[1].todo, /今回やること.*戻す/);
  assert.ok(items.every(entry => ['kind', 'question', 'file', 'row', 'table', 'column', 'text', 'source', 'todo'].every(key => Object.hasOwn(entry, key))));
  assert.deepEqual(toReflect([]), []);
});

// ---- 重い観点でない問いの答え・○ の付いた行・「ほかの人に聞く」も、AI が写す物として出す ----
const ASK_PEOPLE = [...PEOPLE, ['経理部長', '決める人', '—']];
const lightSet = ({ status1 = '未決', answerer2 = '経理課長', rule = ['訂正には理由を書く', 'BR-01', 'AI の提案', '提案'] } = {}) => {
  const files = baseFiles({ answerers: ASK_PEOPLE, rules: [rule], issues: [
    issueRow({ id: 'ISS-01', title: '誰が承認しますか', approval: '止めない', when: '試作を見て', answerer: '経理課長', candidates: 'A: 課長 B: 部長', status: status1 }),
    issueRow({ id: 'ISS-02', title: '月末の締めはいつですか', approval: '止めない', when: '試作を見て', answerer: answerer2 })] });
  const model = parseRequirementSet(sourcesOf(files));
  const section = `\n## 画面からの取り込み（経理課長、版 0123456789ab、書き出し ${SHA}）\n\n${IMPORT_COLUMNS}${[
    `| 誰が承認しますか | ISS-01 | A: 課長 | 経理課長 | — | 0123456789ab | ${SHA} | screen（file の控え） | — | A |`,
    `| 月末の締めはいつですか | ISS-02 | ${checks.askAnswer('経理部長')} | 経理課長 | — | 0123456789ab | ${SHA} | screen（file の控え） | — | — |`,
    `| 画面の問い | BR-01 | ○ そのとおり | 経理課長 | — | 0123456789ab | ${SHA} | screen（file の控え） | ○ | — |`].join('\n')}\n`;
  const added = withSections(files, [section]);
  return { ...added, '01-回答の記録.md': withMarkPrints(added['01-回答の記録.md'], { [SHA]: { 'BR-01': checks.markRowFingerprint(model.definitions['BR-01']) } }) };
};

test('重い観点でない問いの決まった答え・○ の付いた行・「ほかの人に聞く」も 1 件ずつ出る。案内の数は、点検の答えの反映の漏れを全部覆い、案内のとおりに写すと、漏れも案内も 0 になる', () => {
  const before = judge(lightSet());
  assert.deepEqual(before.imports.errors, []);
  const items = guide(before);
  const pick = kind => items.filter(item => item.kind === kind).map(item => [item.question, item.file, item.row, item.column, item.text, item.source]);
  // 未決の一覧に「出どころ」の列は無いので、出どころに貼る文は出さない。
  assert.deepEqual(pick('answer'), [['ISS-01', '30-未決.md', 'ISS-01', '状態', '決定（課長）', null]]);
  assert.deepEqual(pick('mark'), [['BR-01', '02-全体に関わること.md', 'BR-01', '状態', '合意', `画面の印 ${SHA}`]]);
  assert.deepEqual(pick('ask'), [['ISS-02', '30-未決.md', 'ISS-02', '答える人', '経理部長', null]]);
  // 点検の答えの反映の漏れは、どれも案内に出ている（同じ所から作る）。
  const missed = unreflected(before);
  assert.ok(missed.length >= 2, JSON.stringify(missed.map(error => error.id)));
  for (const error of missed) assert.ok(items.some(item => ['answer', 'mark'].includes(item.kind) && item.file === error.document && item.question === error.id), error.detail);
  // 案内のとおりに写す。
  const after = judge(lightSet({ status1: pick('answer')[0][4], answerer2: pick('ask')[0][4], rule: ['訂正には理由を書く', 'BR-01', `AI の提案（${pick('mark')[0][5]}）`, pick('mark')[0][4]] }));
  assert.deepEqual(after.imports.errors, []);
  assert.deepEqual(unreflected(after), []);
  assert.deepEqual(guide(after), []);
});

// 案内の「入れる列」と、出どころに貼る文がある時の「出どころ」の列が、案内の指す文書のその行の表に本当にある事。
const columnsExist = (judged, item) => {
  const table = (judged.model.tables ?? []).find(entry => entry.document === item.file && entry.rows.some(row => row.cells.some(cell => String(cell).trim() === item.row)));
  assert.ok(table, `${item.kind}: ${item.file} に ${item.row} の行のある表がある`);
  assert.ok(table.header.includes(item.column), `${item.kind}: 「${item.column}」の列が ${item.row} の表にある（${table.header.join('・')}）`);
  if (item.source !== null) assert.ok(table.header.includes('出どころ'), `${item.kind}: 出どころに貼る文があるのに、${item.row} の表に「出どころ」の列が無い`);
};

test('種類ごとに、行を指す案内の「入れる列」は、その行の表に本当にあり、出どころに貼る文は、その表に「出どころ」の列がある時だけ出す', () => {
  const light = judge(lightSet());
  const HEAVY_TITLE = '非機能の観点「費用」: 月の費用の上限はいくらですか（非機能の観点）';
  const heavyIssue = issueRow({ id: 'ISS-01', title: HEAVY_TITLE, answerer: '経理課長', candidates: 'A: 月 5 万円まで B: 上限の決まりは無い', link: 'NF-11' });
  const heavy = judgeSet(withSections(baseFiles({ answerers: PEOPLE, issues: [heavyIssue], aspects: { 費用: { value: '—', answerer: '経理課長', source: 'AI の提案', status: '提案', issue: 'ISS-01' } } }),
    [importSection('経理課長', SHA, [[HEAVY_TITLE, 'ISS-01', 'A: 月 5 万円まで', 'A']])]), { provenance: true, known: ['経理課長'] });
  const deferRow = '| 7 年を過ぎた記録の消し方 | ISS-01 | 止めない | 戻せる | 経理課長 | 試作を見て | 記録が残り続ける | A: 消す B: 残す | 依頼した人 | おすすめは置かない | 稼働の 1 か月前 | NF-10 | 未決 |';
  const defer = judge(withSections(baseFiles({ answerers: PEOPLE, issues: [deferRow] }),
    [importSection('経理課長', SHA, [['7 年を過ぎた記録の消し方', 'ISS-01', '分からない。決まらないまま作り始めてよい（いつまで: 使い始める前。決める人: 経理課長。それまでの扱い: 消さないで残す）']])]));
  const seen = new Set();
  for (const judged of [light, heavy, defer]) {
    for (const item of guide(judged)) {
      seen.add(item.kind);
      if (item.row !== null) columnsExist(judged, item);
    }
  }
  assert.deepEqual([...seen].sort(), ['answer', 'ask', 'defer', 'heavy-answer', 'mark']);
  // 未決の一覧に「出どころ」の列は無いので、未決の行を指す案内は、出どころに貼る文を出さない。
  for (const item of guide(light).filter(entry => entry.kind === 'answer' || entry.kind === 'ask')) assert.equal(item.source, null, item.kind);
});

test('骨子の直しの案内は、残っている文書のパスの全部を配列の欄 paths で渡す（文書の名前に「、」があっても、分けて無い文書にならない）', async () => {
  const imports = await import('../tools/lib/requirements-import.mjs');
  const toReflect = imports.briefAmendReflect ?? (() => []);
  const paths = ['docs/product/requirements/00-目的と範囲.md', 'docs/product/requirements/要求/REQ-01-営業担当が売上の訂正を申請し、経理が承認するアプリを作って.md'];
  const items = toReflect([
    { issue: 'ISS-10', label: '今回やること', answer: 'B: 前のまま', kind: 'left', text: '申請した人による取り下げ', paths },
    { issue: 'ISS-10', label: '今回やること', answer: 'B: 前のまま', kind: 'missing', text: '訂正の履歴の一覧', paths: [] }]);
  assert.deepEqual(items.map(item => item.paths), [paths, []]);
  assert.equal(items[0].table, paths.join('、'), '見せる用の欄は今のまま');
  assert.notEqual(items[0].paths, paths, '渡した配列そのものではない（写し）');
});
