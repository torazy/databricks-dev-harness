// 補足・絵の補足・ほかに気づいたこと の 1 文をそのまま行の文にした行は、その人の ○ と数える（1 字違い・一部・別の人の文は数えない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as checks from '../tools/lib/requirements-checks.mjs';
import * as views from '../tools/lib/requirements-views.mjs';
import { IMPORT_COLUMNS, aiIds, baseFiles, ids, importSection, issueRow, judge, pageOf, withSections } from './helpers/requirements-answer-set.mjs';

const NOTE = '訂正には理由を必ず書く。締めた月の訂正は翌月に入れる\n課長が休みの時は分からないので聞いてください';
const noteSection = (person = '経理課長', exportSha = 'cccccccccccc', question = '書かれていない仕事・ほかに気づいたこと', answer = NOTE.replace(/\n/g, '<br>'), id = '—') =>
  importSection(person, exportSha, [[question, id, answer]]);
const wordsRule = (text, where = 'ほかに気づいたこと', exportSha = 'cccccccccccc', id = 'BR-01') => [text, id, `AI の提案（画面の言葉 ${exportSha} ${where}）`, '提案'];
const KACHO_UNIT = [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '訂正']];
const wordsFiles = (rule, sections = [noteSection()], extra = {}) => withSections(baseFiles({ answerers: KACHO_UNIT, rules: [rule], ...extra }), sections);

test('人が書いた文は、句点と改行で 1 文ずつに分ける（文末の句点は入れない）', () => {
  assert.deepEqual(checks.humanSentences('訂正には理由を必ず書く。締めた月の訂正は翌月に入れる<br>課長が休みの時は部長'), ['訂正には理由を必ず書く', '締めた月の訂正は翌月に入れる', '課長が休みの時は部長']);
  assert.deepEqual(checks.humanSentences('  。\n'), []);
});

test('ほかに気づいたこと の 1 文をそのまま文にした重い決まりは、その人の ○ と数え、もう一度の ○ を聞かない', () => {
  const judged = judge(wordsFiles(wordsRule('訂正には理由を必ず書く')));
  assert.deepEqual(judged.imports.errors, []);
  const rows = checks.screenSentenceRows(judged.model, judged.model.definitions['BR-01'], judged.imports.verified);
  assert.deepEqual(rows.map(row => [row.person, row.counts]), [['経理課長', true]]);
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), []);
  assert.ok(!aiIds(pageOf(judged, '経理課長')).includes('BR-01'));
  // 2 文目も、文末の句点の有無を問わず同じ。
  assert.deepEqual(ids(judge(wordsFiles(wordsRule('締めた月の訂正は翌月に入れる。'))).blockers.unmarkedHeavy), []);
});

test('問いの補足（。補足: の後）と、絵の補足の 1 文も同じに数える', () => {
  const issue = issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長', candidates: 'A: 課長 B: 部長', status: '決定' });
  const answer = noteSection('経理課長', 'cccccccccccc', '誰が承認しますか', 'A: 課長。補足: 本人が登録した訂正は本人が承認できない', 'ISS-01');
  assert.deepEqual(ids(judge(wordsFiles(wordsRule('本人が登録した訂正は本人が承認できない', 'ISS-01 の補足'), [answer], { issues: [issue] })).blockers.unmarkedHeavy), []);
  const figure = noteSection('経理課長', 'cccccccccccc', '絵 1. 訂正の流れ', '差し戻しの後は登録した人が直す');
  assert.deepEqual(ids(judge(wordsFiles(wordsRule('差し戻しの後は登録した人が直す', '絵の補足'), [figure])).blockers.unmarkedHeavy), []);
});

test('1 字違い・1 文の一部・2 文をつないだ文・別の人の文・決まっていない事を言う文は数えない', () => {
  const stopped = (rule, sections, extra) => ids(judge(wordsFiles(rule, sections, extra)).blockers.unmarkedHeavy);
  assert.deepEqual(stopped(wordsRule('訂正には理由を必ず書くこと')), ['BR-01'], '1 字違い');
  assert.deepEqual(stopped(wordsRule('理由を必ず書く')), ['BR-01'], '1 文の一部');
  assert.deepEqual(stopped(wordsRule('訂正には理由を必ず書く。締めた月の訂正は翌月に入れる')), ['BR-01'], '2 文をつないだ文');
  assert.deepEqual(stopped(wordsRule('課長が休みの時は分からないので聞いてください')), ['BR-01'], '決まっていない事を言う文');
  // 別の人（その行に ○ を付けられない人）の文は数えず、今までどおり担当の人の画面に印の行として出る。
  const other = judge(wordsFiles(wordsRule('訂正には理由を必ず書く'), [noteSection('依頼した人')]));
  assert.deepEqual(ids(other.blockers.unmarkedHeavy), ['BR-01'], '別の人の文');
  assert.deepEqual(checks.screenSentenceRows(other.model, other.model.definitions['BR-01'], other.imports.verified).map(row => [row.person, row.textMatches, row.audienceMatches, row.counts]), [['依頼した人', true, false, false]]);
  assert.ok(aiIds(pageOf(other, '経理課長')).includes('BR-01'), '担当の人の画面に出る');
  assert.ok(!aiIds(pageOf(other, '依頼した人')).includes('BR-01'), '書いた人の画面には出さない（印を付けられる人でない）');
  // 作り物の書き出しの印・出どころに印の無い行。
  assert.deepEqual(stopped(wordsRule('訂正には理由を必ず書く', 'ほかに気づいたこと', 'dddddddddddd')), ['BR-01'], '作り物の印');
  assert.deepEqual(stopped(['訂正には理由を必ず書く', 'BR-01', 'AI の提案', '提案']), ['BR-01'], '印の無い行');
  // 印の行の補足（○ × ？ の横の文）と、選んだ候補の文は、ここでは人の文に数えない。
  const mark = `\n## 画面からの取り込み（経理課長、版 0123456789ab、書き出し cccccccccccc）\n\n${IMPORT_COLUMNS}| AI が足したこと: 別の決まり | BR-02 | × 違う: 訂正には理由を必ず書く | 経理課長 | — | 0123456789ab | cccccccccccc | screen（file の控え） | × | — |\n`;
  assert.ok(stopped(wordsRule('訂正には理由を必ず書く'), [mark], { rules: [wordsRule('訂正には理由を必ず書く'), ['別の決まり', 'BR-02']] }).includes('BR-01'), '印の行の補足');
});

test('取り込みの節を後から手で直して文を合わせても数えない', () => {
  const before = wordsFiles(wordsRule('訂正の理由は任意'));
  const after = { ...before, '01-回答の記録.md': before['01-回答の記録.md'].replace('訂正には理由を必ず書く。', '訂正の理由は任意。') };
  const judged = judge(after, { recordFrom: before });
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), ['BR-01']);
});

test('数えなかった行は、その人の画面に印の行として出る。数えた行は、回答の画面のデータに「本人の言葉」として全文つきで出る', () => {
  const failed = judge(wordsFiles(wordsRule('訂正には理由を必ず書くこと')));
  assert.ok(aiIds(pageOf(failed, '経理課長')).includes('BR-01'));
  const judged = judge(wordsFiles(wordsRule('訂正には理由を必ず書く')));
  const words = pageOf(judged, '経理課長').data.words;
  assert.equal(words.title, views.OWN_WORDS_LABEL);
  assert.deepEqual(words.rows.map(row => [row.id, row.text, row.person]), [['BR-01', '訂正には理由を必ず書く', '経理課長']]);
  assert.equal(words.rows[0].full, NOTE);
  assert.equal(pageOf(judged, '依頼した人').data.words, undefined, 'ほかの人の画面には出さない');
  // 承認の 1 枚にも、行の文の横に本人の言葉と分かる印と、書いた全文が出る。
  const approval = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  assert.match(approval, new RegExp(views.OWN_WORDS_LABEL));
  assert.match(approval, /課長が休みの時は分からないので聞いてください/);
});

test('読みやすくした文は「説明」の列に置ける。比べる文に入らない', () => {
  const files = wordsFiles(wordsRule('訂正には理由を必ず書く'));
  const text = files['02-全体に関わること.md'].replace('| 決まり | ID | 要求 | 出どころ | 状態 | 未決 |\n|---|---|---|---|---|---|', '| 決まり | ID | 要求 | 出どころ | 状態 | 未決 | 説明 |\n|---|---|---|---|---|---|---|')
    .replace('| 提案 | — |', '| 提案 | — | 訂正を登録する時は、理由の欄を空にできない |');
  const judged = judge({ ...files, '02-全体に関わること.md': text });
  assert.equal(judged.model.definitions['BR-01'].columns['説明'], '訂正を登録する時は、理由の欄を空にできない');
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), []);
});

// ---- 直して書いた答えの本文の 1 文（出どころ「画面の言葉 <印> <問いの ID> の答え」） ----
const RULE_TITLE = '登録の決まり';
const WRITTEN = '① 登録するのは経理の担当です。理由は必ず書きます。② 承認する前なら、登録した人が自分で取り消せます。3 か月分までさかのぼれます。締めの日はまだ決めていません';
const ruleIssue = (title = RULE_TITLE) => issueRow({ id: 'ISS-01', title, answerer: '経理課長', status: '決定' });
const written = (text = WRITTEN, person = '経理課長', exportSha = 'cccccccccccc', title = RULE_TITLE, label = '—') => importSection(person, exportSha, [[title, 'ISS-01', text, label]]);
const answerRule = (text, id = 'BR-01', exportSha = 'cccccccccccc') => wordsRule(text, 'ISS-01 の答え', exportSha, id);
const answerFiles = (rules, sections = [written()], extra = {}) => withSections(baseFiles({ answerers: KACHO_UNIT, rules, issues: [ruleIssue()], ...extra }), sections);
const unmarked = (rules, sections, extra, options) => ids(judge(answerFiles(rules, sections, extra), options).blockers.unmarkedHeavy);

// 答えの全部の文を、それぞれ行にした組（BR-01 から順に）。決まっていない事を言う文は、行き先の表で未決 ISS-02 に結ぶ。
const SENTENCES = ['登録するのは経理の担当です', '理由は必ず書きます', '承認する前なら、登録した人が自分で取り消せます', '3 か月分までさかのぼれます'];
const DECIDED_ONLY = '① 登録するのは経理の担当です。理由は必ず書きます。② 承認する前なら、登録した人が自分で取り消せます。3 か月分までさかのぼれます';
const everyRule = (change = {}) => SENTENCES.map((text, index) => answerRule(change[index] ?? text, `BR-0${index + 1}`));
const placedAt = (sentence, row, reason = '—') => `\n## 人が書いた文の行き先\n\n| 書き出し | 書いた所 | 文 | 入れた行 | 入れない理由 |\n|---|---|---|---|---|\n| cccccccccccc | ISS-01 の答え | ${sentence} | ${row} | ${reason} |\n`;
test('直して書いた答えの本文の文を、全部そのまま文にした決まりは、書いた人の ○ と数え、もう一度の ○ を聞かない（頭の ① ② だけは外して比べる）', () => {
  const judged = judge(answerFiles(everyRule(), [written(DECIDED_ONLY)]));
  assert.deepEqual(judged.imports.errors, []);
  assert.deepEqual(checks.screenSentenceRows(judged.model, judged.model.definitions['BR-02'], judged.imports.verified).map(row => [row.person, row.place, row.counts]), [['経理課長', 'ISS-01 の答え', true]]);
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), []);
  assert.ok(!aiIds(pageOf(judged, '経理課長')).some(id => id.startsWith('BR-')), '書いた人の画面に、印の行として出さない');
  assert.deepEqual(unmarked(everyRule({ 0: '① 登録するのは経理の担当です', 2: '承認する前なら、登録した人が自分で取り消せます。' }), [written(DECIDED_ONLY)]), [], '頭の番号つき・句点つきの文');
  assert.deepEqual(unmarked([answerRule('理由は必ず書きます')], [written('理由は必ず書きます。')]), [], '1 文だけの答え');
  assert.deepEqual(unmarked([answerRule('か月分までさかのぼれます')], [written('3 か月分までさかのぼれます')]), ['BR-01'], '意味のある頭の数字は外さない');
});

test('直して書いた答えの本文: 前後の文を落として 1 文だけを決まりにした時は、本人の ○ と数えない（条件・否定・かぎ括弧の中の文）', () => {
  for (const [answer, picked] of [
    ['取り消しは誰でもできます。ただし、締めた月の分はできません', '取り消しは誰でもできます'],
    ['承認は要りません\nとは言えません', '承認は要りません'],
    ['理由は要りません。というのは誤りです', '理由は要りません'],
    ['前任は「理由は要らない。」と言っていましたが、違います', '前任は「理由は要らない'],
    ['締めた月の分に限ります。取り消しは誰でもできます', '取り消しは誰でもできます'],
  ]) assert.deepEqual(unmarked([answerRule(picked)], [written(answer.replace('\n', '<br>'))]), ['BR-01'], answer);
  // 落とした文を「不採用」の行にしても、落とした事に変わりはない。
  const dropped = [...answerRule('ただし、締めた月の分はできません', 'BR-02').slice(0, 3), '不採用'];
  assert.deepEqual(unmarked([answerRule('取り消しは誰でもできます'), dropped], [written('取り消しは誰でもできます。ただし、締めた月の分はできません')]), ['BR-01']);
  // 両方を行にすれば、どちらも本人の言葉（承認の 1 枚に両方が出る）。
  assert.deepEqual(unmarked([answerRule('取り消しは誰でもできます'), answerRule('ただし、締めた月の分はできません', 'BR-02')], [written('取り消しは誰でもできます。ただし、締めた月の分はできません')]), []);
});

test('直して書いた答えの本文: 決まっていない事を言う文が混じる答えは、その文を行き先の表で未決に結んだ時だけ、残りの文を本人の ○ と数える', () => {
  const issues = [ruleIssue(), issueRow({ id: 'ISS-02', title: '締めの日はいつですか', answerer: '経理課長', status: '未決' }).replace('決まらないと作れない', '締めの日はまだ決めていません（経理課長）'),
    issueRow({ id: 'ISS-03', title: '画面の色はどうしますか', approval: '止めない', status: '未決' })];
  const left = (...sections) => unmarked(everyRule(), [...sections, written()], { issues });
  assert.deepEqual(left(), ['BR-01', 'BR-02', 'BR-03', 'BR-04'], '結んでいない');
  assert.deepEqual(left(placedAt('締めの日はまだ決めていません', 'ISS-02')), [], 'その文が入った未決に結んだ');
  assert.deepEqual(left(placedAt('締めの日はまだ決めていません', 'ISS-03')), ['BR-01', 'BR-02', 'BR-03', 'BR-04'], '関係の無い未決に結んでも、数えない');
  assert.deepEqual(left(placedAt('締めの日はまだ決めていません', 'BR-01')), ['BR-01', 'BR-02', 'BR-03', 'BR-04'], '決まりの行に結んでも、数えない');
  assert.deepEqual(left(placedAt('締めの日はまだ決めていません', '—', '今回は入れないと AI が判断した')), ['BR-01', 'BR-02', 'BR-03', 'BR-04'], '入れない理由だけでは、数えない');
});

test('直して書いた答えの本文: 1 字違い・1 文の一部・2 文をつないだ文・別の人の文・決まっていない事を言う文・候補を選んだだけの答え・同じ文の 2 行目 は数えない', () => {
  assert.deepEqual(unmarked([answerRule('理由は必ず書く')]), ['BR-01'], '1 字違い');
  assert.deepEqual(unmarked([answerRule('必ず書きます')]), ['BR-01'], '1 文の一部');
  assert.deepEqual(unmarked([answerRule('登録するのは経理の担当です。理由は必ず書きます')]), ['BR-01'], '2 文をつないだ文');
  assert.deepEqual(unmarked([answerRule('締めの日はまだ決めていません')]), ['BR-01'], '決まっていない事を言う文');
  assert.deepEqual(unmarked([answerRule('理由は必ず書きます')], [written(WRITTEN, '依頼した人')]), ['BR-01'], '別の人（その行に印を付けられない人）が書いた文');
  assert.deepEqual(unmarked([answerRule('はい')], [written('はい', '経理課長', 'cccccccccccc', RULE_TITLE, 'A')]), ['BR-01'], '候補を選んだだけの答え');
  assert.deepEqual(unmarked([answerRule('分からない')], [written('分からない')]), ['BR-01'], '「分からない」');
  assert.deepEqual(unmarked([answerRule('理由は必ず書きます'), answerRule('理由は必ず書きます', 'BR-02')], [written('理由は必ず書きます')]), ['BR-02'], '1 つの文で数える行は 1 つだけ（ID の若い行）');
});

test('直して書いた答えの本文: 答え直して消えた文・題を書き換えた後の文・重い観点の行 は数えない', () => {
  // 同じ人が、同じ問いに後から答え直した。前の答えの文は、もう本人の言葉に数えない。
  const again = [written(), written('登録するのは営業の担当です', '経理課長', 'dddddddddddd')];
  assert.deepEqual(unmarked([answerRule('理由は必ず書きます')], again), ['BR-01'], '答え直して消えた文');
  assert.deepEqual(unmarked([answerRule('登録するのは営業の担当です', 'BR-01', 'dddddddddddd')], again), [], '後の答えの文は数える');
  // 道具が展開した組: 答えた時の題が、今の題と違う。
  const retitled = [written('理由は必ず書きます', '経理課長', 'cccccccccccc', '登録の決まり（前の題）')];
  const rows = (sections, options) => { const judged = judge(answerFiles([answerRule('理由は必ず書きます')], sections), options); return checks.screenSentenceRows(judged.model, judged.model.definitions['BR-01'], judged.imports.verified).map(row => row.counts); };
  assert.deepEqual(rows(retitled, { provenance: true }), [false], '題を書き換えた後の文');
  assert.deepEqual(rows([written('理由は必ず書きます')], { provenance: true }), [true], '題が同じなら数える');
  // 重い観点の行（◆ の非機能）は、この道では数えない（その観点の問いの答えは、今までどおり「画面の答え」の道）。
  const heavy = judge(answerFiles([], [written()], { aspects: { 保持と削除: { value: '理由は必ず書きます', answerer: '経理課長', source: 'AI の提案（画面の言葉 cccccccccccc ISS-01 の答え）', status: '提案' } } }));
  assert.deepEqual(checks.screenSentenceRows(heavy.model, heavy.model.definitions['NF-10'], heavy.imports.verified).map(row => row.counts), [false], '重い観点の行');
});

// ---- ほかの人が書いた文を、担当の人が「書いた人に聞いて」と返した時 ----
const passSection = (note, { person = '経理課長', mark = '？', word = '分からない', exportSha = 'eeeeeeeeeeee' } = {}) => `\n## 画面からの取り込み（${person}、版 0123456789ab、書き出し ${exportSha}）\n\n${IMPORT_COLUMNS}| AI が足したこと: 決まり | BR-01 | ${mark} ${word}${note ? `: ${note}` : ''} | ${person} | — | 0123456789ab | ${exportSha} | screen（file の控え） | ${mark} | — |\n`;
const THREE = [...KACHO_UNIT, ['田中さん', 'データを管理する人', '—']];
const handed = (sections, rule = wordsRule('訂正には理由を必ず書く'), options = {}) => judge(withSections(baseFiles({ answerers: THREE, rules: [rule] }), sections), options);

test('担当の人が、書いた本人を名指しして ？ を付けた行は、その本人の文をその人の ○ と数え、誰にももう一度は聞かない', () => {
  const judged = handed([noteSection('依頼した人'), passSection('私には分かりません。依頼した人に聞いてください。')]);
  assert.deepEqual(ids(judged.blockers.unmarkedHeavy), []);
  assert.deepEqual(ids(judged.blockers.waitingMarks), []);
  const state = checks.screenMarkState(judged.model, { verified: judged.imports.verified }).get('BR-01');
  assert.equal(state.confirmed, true);
  assert.deepEqual(state.people.map(row => [row.person, row.mark, row.via, row.resolved]), [['依頼した人', '○', 'answer', false], ['経理課長', '？', 'mark', true]]);
  // 合意にした後は、点検が通り、誰の画面にも出ない。
  const agreed = handed([noteSection('依頼した人'), passSection('私には分かりません。依頼した人に聞いてください。')], [...wordsRule('訂正には理由を必ず書く').slice(0, 3), '合意']);
  assert.deepEqual(agreed.imports.errors, []);
  assert.deepEqual(ids(agreed.blockers.unmarkedHeavy), []);
  for (const person of ['依頼した人', '経理課長', '田中さん']) assert.ok(!aiIds(pageOf(agreed, person)).includes('BR-01'), person);
});

test('書いた人でない人を名指しした・× を付けた・名指しが無い・文が 1 字違う・重い観点の行は、書いた人の文だけでは数えない', () => {
  const stopped = (sections, rule) => { const judged = handed(sections, rule); return [...ids(judged.blockers.unmarkedHeavy), ...ids(judged.blockers.waitingMarks)]; };
  const written = noteSection('依頼した人');
  const passed = handed([written, passSection('私には分かりません。田中さんに聞いてください。')]);
  assert.ok([...ids(passed.blockers.unmarkedHeavy), ...ids(passed.blockers.waitingMarks)].includes('BR-01'), '書いた人でない人');
  assert.ok(aiIds(pageOf(passed, '田中さん')).includes('BR-01'), '名指しされた人の画面に出る');
  assert.ok(stopped([written, passSection('理由は要らない', { mark: '×', word: '違う' })]).includes('BR-01'), '×');
  assert.ok(stopped([written, passSection('私には分かりません。')]).includes('BR-01'), '名指しなし');
  assert.ok(stopped([written]).includes('BR-01'), '？ がまだ無い');
  assert.ok(stopped([written, passSection('私には分かりません。依頼した人に聞いてください。')], wordsRule('訂正には理由を必ず書くこと')).includes('BR-01'), '1 字違い');
  assert.ok(stopped([noteSection('営業の高橋'), passSection('私には分かりません。営業の高橋に聞いてください。')]).includes('BR-01'), '答える人の表に居ない人の文');
  // 書いた本人が後で × を付ければ、× が勝つ。
  assert.ok(stopped([written, passSection('私には分かりません。依頼した人に聞いてください。'), passSection('やはり要らない', { person: '依頼した人', mark: '×', word: '違う', exportSha: 'ffffffffffff' })]).includes('BR-01'), '本人の後の ×');
  // 重い観点の非機能は、担当の人の ○ が要る（その観点の問いの補足に書いた文でも、書いた人の文では代えない）。
  const issue = issueRow({ id: 'ISS-01', title: '非機能の観点「保持と削除」: データと記録を、どのくらいの間残しますか（非機能の観点）', answerer: '依頼した人', candidates: 'A: 消さずに残し続ける B: 使わなくなったら消す', status: '決定' });
  const heavy = judge(withSections(baseFiles({ answerers: THREE, issues: [issue], aspects: { 保持と削除: { value: '7 年残した後に消します', source: 'AI の提案（画面の言葉 cccccccccccc ISS-01 の補足）', answerer: '経理課長', status: '提案' } } }),
    [noteSection('依頼した人', 'cccccccccccc', '非機能の観点「保持と削除」: データと記録を、どのくらいの間残しますか（非機能の観点）', 'A: 消さずに残し続ける。補足: 7 年残した後に消します', 'ISS-01'), passSection('私には分かりません。依頼した人に聞いてください。').replace('| BR-01 |', '| NF-10 |')]));
  assert.deepEqual(checks.screenSentenceRows(heavy.model, heavy.model.definitions['NF-10'], heavy.imports.verified).map(row => [row.person, row.textMatches, row.aspectMatches, row.saidByOther, row.counts]), [['依頼した人', true, true, false, false]]);
  assert.ok([...ids(heavy.blockers.unmarkedHeavy), ...ids(heavy.blockers.waitingMarks)].includes('NF-10'), '重い観点');
});

test('ほかの人が書いた文の行は、担当の人の画面に、書いた人の名前と書いた所を出す（英数字の印を出さない）', () => {
  const judged = handed([noteSection('依頼した人')]);
  const row = pageOf(judged, '経理課長').data.ai.find(entry => entry.id === 'BR-01');
  assert.match(row.text, /^訂正には理由を必ず書く — 出どころ: 依頼した人が画面に書いた文（ほかに気づいたこと）/);
  assert.equal(row.saidBy, '依頼した人');
  assert.doesNotMatch(row.text, /cccccccccccc/);
  // 1 字違いの行（本人の文のままでない）は、書いた人の文と言わない。
  const changed = pageOf(handed([noteSection('依頼した人')], wordsRule('訂正には理由を必ず書くこと')), '経理課長').data.ai.find(entry => entry.id === 'BR-01');
  assert.equal(changed.saidBy, undefined);
});

test('書いた本人に任せた行は、承認の 1 枚に、書いた全文と、任せた人が「分からない」とした事が出る。？ の横の文を「言い換えて入れた」に重ねない', () => {
  const full = '訂正には理由を必ず書く。というのは前のやり方で、新しい仕組みではやめたい';
  const link = `\n## ${checks.WORDS_LINK_HEADING}\n\n| ${checks.WORDS_LINK_COLUMNS.join(' | ')} |\n|---|---|---|---|---|\n| eeeeeeeeeeee | BR-01 の印の補足 | 訂正の事は、私には分かりません | BR-01 | — |\n| cccccccccccc | ほかに気づいたこと | というのは前のやり方で、新しい仕組みではやめたい | BR-01 | — |\n`;
  const judged = handed([noteSection('依頼した人', 'cccccccccccc', '書かれていない仕事・ほかに気づいたこと', full), passSection('訂正の事は、私には分かりません。依頼した人に聞いてください。'), link], [...wordsRule('訂正には理由を必ず書く').slice(0, 3), '合意'], { link: true });
  const sheet = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  const section = heading => new RegExp(`^### ${heading}[^\\n]*\\n([\\s\\S]*?)(?=^##)`, 'm').exec(`${sheet}\n## 終わり`)?.[1] ?? '';
  assert.match(section(views.HANDED_BACK_LABEL), /^\| 訂正には理由を必ず書く \| BR-01 \| 依頼した人（ほかに気づいたこと） \| 訂正には理由を必ず書く。というのは前のやり方で、新しい仕組みではやめたい \| 経理課長: 訂正の事は、私には分かりません。依頼した人に聞いてください。 \|$/m);
  assert.doesNotMatch(section(views.REWORDED_LABEL), /私には分かりません/);
  assert.match(section(views.REWORDED_LABEL), /新しい仕組みではやめたい/, 'ほかの文は、今までどおり並ぶ');
  assert.doesNotMatch(section(views.OWN_WORDS_LABEL), /BR-01/);
  assert.equal(judged.blockers.canApprove, true);
  assert.match(sheet, /\| 訂正には理由を必ず書く \| BR-01 \| 依頼した人の答え（経理課長は「分からない」とし、書いた本人に任せた） \|/);
  assert.match(section(views.HANDED_BACK_LABEL), /任せた人は、中身を確かめていません/);
  // 書いた本人が後で × を付けた行は、決まりに数えていないので、「本人の確かめと数えています」の表に出さない。
  const undone = handed([noteSection('依頼した人'), passSection('私には分かりません。依頼した人に聞いてください。'), passSection('やはり要らない', { person: '依頼した人', mark: '×', word: '違う', exportSha: 'ffffffffffff' })], wordsRule('訂正には理由を必ず書く'));
  assert.ok(!views.renderRequirementViews(undone.sources, undone.options).get('承認の1枚-訂正.md').includes(views.HANDED_BACK_LABEL));
  // 任せていない行（担当の人が自分で書いた文）では、節も添え書きも出ない。
  assert.ok(!views.renderRequirementViews(...(own => [own.sources, own.options])(handed([noteSection()], [...wordsRule('訂正には理由を必ず書く').slice(0, 3), '合意']))).get('承認の1枚-訂正.md').includes(views.HANDED_BACK_LABEL));
});

test('言い切っていない文（たぶん・かもしれない・仮）は、任せられても書いた人の ○ と数えず、書いた本人の画面に出す', () => {
  for (const text of ['たぶん訂正には理由を必ず書く', '訂正には理由が要るかもしれない', '訂正には理由を必ず書く（仮）', '訂正の理由は要るはずです', '訂正の理由は要ると思います', '仮に訂正には理由を必ず書く', '訂正の理由は要るでしょう', '訂正の理由は要る気がする', 'とりあえず訂正には理由を必ず書く', '訂正には確か理由が要る']) {
    const judged = handed([noteSection('依頼した人', 'cccccccccccc', '書かれていない仕事・ほかに気づいたこと', text), passSection('私には分かりません。依頼した人に聞いてください。')], wordsRule(text));
    assert.ok([...ids(judged.blockers.unmarkedHeavy), ...ids(judged.blockers.waitingMarks)].includes('BR-01'), text);
    assert.ok(aiIds(pageOf(judged, '依頼した人')).includes('BR-01'), text);
    const before = pageOf(handed([noteSection('依頼した人', 'cccccccccccc', '書かれていない仕事・ほかに気づいたこと', text)], wordsRule(text)), '経理課長').data.ai.find(row => row.id === 'BR-01');
    assert.match(before.text, /出どころ: 依頼した人が画面に書いた文/, '誰が書いたかは出す');
    assert.equal(before.saidBy, undefined, '「この文のまま使います」とは案内しない');
  }
});
