// 取りこぼしの点検: 照合の通った書き出しの、人が書いた文（直して書いた答え・補足・絵の補足・気づいたこと・照らし合わせで外した答え・
// 食い違い）の 1 文ずつに、入れた行の ID か、入れない理由を結ぶ。結んでいない文があれば点検が失敗し、承認を止める。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as checks from '../tools/lib/requirements-checks.mjs';
import * as views from '../tools/lib/requirements-views.mjs';
import { WRITING_FORMS } from '../tools/lib/requirements-next-steps.mjs';
import { IMPORT_COLUMNS, baseFiles, importSection, issueRow, judge, withSections } from './helpers/requirements-answer-set.mjs';

const CODE = 'human-words-unlinked';
const SHA = 'cccccccccccc';
const ISSUE = issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長', candidates: 'A: 課長 B: 部長', status: '決定' });
// 経理課長の書き出し: 候補を選んだ答えの補足（1 文）と、ほかに気づいたこと（2 文）。
const SECTION = importSection('経理課長', SHA, [
  ['誰が承認しますか', 'ISS-01', 'A: 課長。補足: 本人が登録した訂正は本人が承認できない', 'A'],
  ['書かれていない仕事・ほかに気づいたこと', '—', '訂正には理由を必ず書く。課長が休みの時は分からないので聞いてください'],
]);
// 行き先の表が指す行（出どころは、道具が照らせない書き方。道具が自分で結ぶ形は下の試験で見る）。
const RULES = [['訂正には理由を必ず書く', 'BR-01', 'AI の提案', '提案']];
// 行き先の表（回答の記録の、取り込みの節の前に置く）。rows は [書き出し, 書いた所, 文, 入れた行, 入れない理由]。
const linkTable = rows => `\n## 人が書いた文の行き先\n\n| 書き出し | 書いた所 | 文 | 入れた行 | 入れない理由 |\n|---|---|---|---|---|\n${rows.map(row => `| ${row.join(' | ')} |`).join('\n')}\n`;
const ALL_LINKS = [
  [SHA, 'ISS-01 の補足', '本人が登録した訂正は本人が承認できない', '—', '次の回に、経理課長に決まりとして確かめる'],
  [SHA, 'ほかに気づいたこと', '訂正には理由を必ず書く', 'BR-01', '—'],
  [SHA, 'ほかに気づいたこと', '課長が休みの時は分からないので聞いてください', '—', '決まっていない事なので、未決にして依頼した人に聞く'],
];
const filesOf = (links = null, sections = [SECTION], rules = RULES, issues = [ISSUE]) => withSections(baseFiles({ issues, rules, answerers: [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '訂正']] }),
  [...(links ? [linkTable(links)] : []), ...sections]);
const unlinked = judged => checks.unlinkedHumanWords(judged.model, judged.imports.verified).map(entry => `${entry.place}: ${entry.sentence}`);

test('人が書いた 1 文ずつに行き先が無い時、点検が 1 文ずつ失敗し、承認を止める', () => {
  const judged = judge(filesOf(), { link: true });
  assert.deepEqual(unlinked(judged), ['ISS-01 の補足: 本人が登録した訂正は本人が承認できない', 'ほかに気づいたこと: 訂正には理由を必ず書く', 'ほかに気づいたこと: 課長が休みの時は分からないので聞いてください']);
  const errors = judged.imports.errors.filter(error => error.code === CODE);
  assert.equal(errors.length, 3);
  assert.match(errors[0].detail, /入れた行.*入れない理由/);
  assert.equal(judged.blockers.unlinkedWords.length, 3);
  assert.equal(judged.blockers.canApprove, false);
  assert.equal(checks.WORDS_LINK_ERROR_CODE, CODE);
  assert.ok(views.SET_CHECK_ERROR_CODES.includes(CODE));
  assert.match(WRITING_FORMS[CODE], /書き出し.*書いた所.*文.*入れた行.*入れない理由/);
  const sheet = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  assert.match(sheet, /行き先の無い、人が書いた文: 3 件/);
});

test('1 文ずつに、入れた行か入れない理由を結ぶと、失敗が消える', () => {
  const judged = judge(filesOf(ALL_LINKS), { link: true });
  assert.deepEqual(unlinked(judged), []);
  assert.deepEqual(judged.imports.errors.filter(error => error.code === CODE), []);
  assert.deepEqual(judged.blockers.unlinkedWords, []);
});

test('文を 1 字変えた行き先・別の書き出しの行き先・別の場所の行き先・無い ID・両方が空の行き先は、結んだと数えない', () => {
  const swap = (index, change) => ALL_LINKS.map((row, at) => (at === index ? change([...row]) : row));
  const left = links => unlinked(judge(filesOf(links), { link: true }));
  assert.deepEqual(left(swap(1, row => { row[2] = '訂正には理由を書く'; return row; })), ['ほかに気づいたこと: 訂正には理由を必ず書く'], '1 字違い');
  assert.deepEqual(left(swap(1, row => { row[0] = 'dddddddddddd'; return row; })), ['ほかに気づいたこと: 訂正には理由を必ず書く'], '別の書き出し');
  assert.deepEqual(left(swap(1, row => { row[1] = '絵の補足'; return row; })), ['ほかに気づいたこと: 訂正には理由を必ず書く'], '別の場所');
  assert.deepEqual(left(swap(1, row => { row[3] = 'BR-99'; return row; })), ['ほかに気づいたこと: 訂正には理由を必ず書く'], '無い ID');
  assert.deepEqual(left(swap(2, row => { row[4] = '—'; return row; })), ['ほかに気づいたこと: 課長が休みの時は分からないので聞いてください'], '両方が空');
});

test('直して書いた答えの本文・照らし合わせで外した答え・食い違いも、行き先が要る。選んだ候補の文と「分からない」は要らない', () => {
  const section = importSection('経理課長', SHA, [
    ['誰が承認しますか', 'ISS-01', '課長と部長の 2 人で承認する'],
    ['別の問い', 'ISS-02', '分からない'],
    ['食い違い（もう閉じた問いへの答え ISS-09）', '—', '選んだ記号 A'],
    ['照らし合わせで外した答え（ISS-08。問いの文か候補か AI のおすすめが、答えた時の画面と違う）', '—', '書いた文: 7 年は残す'],
  ]);
  const other = issueRow({ id: 'ISS-02', title: '別の問い', answerer: '経理課長' });
  const judged = judge(withSections(baseFiles({ issues: [ISSUE, other] }), [section]), { link: true });
  assert.deepEqual(unlinked(judged), ['ISS-01 の答え: 課長と部長の 2 人で承認する', '食い違い ISS-09: 選んだ記号 A', '外した答え ISS-08: 書いた文: 7 年は残す']);
});

test('前の版で取り込んだ節（行き先を求める印の無い節）には、行き先を求めない（承認が済んだ案件を新しく落とさない）', () => {
  const judged = judge(filesOf());
  assert.deepEqual(unlinked(judged), []);
  assert.deepEqual(judged.imports.errors.filter(error => error.code === CODE), []);
  assert.deepEqual(judged.blockers.unlinkedWords, []);
});

test('取り込みの節を手で直して文を消しても、行き先は要らなくならない（照合の通らない節は、取り込みの照合の失敗で止まる）', () => {
  const before = filesOf();
  const after = { ...before, '01-回答の記録.md': before['01-回答の記録.md'].replace('訂正には理由を必ず書く。課長が休みの時は分からないので聞いてください', '特に無い') };
  const judged = judge(after, { recordFrom: before, link: true });
  assert.ok(judged.imports.errors.some(error => error.code === 'answer-import-changed'));
});

test('入れない理由が「不要」「なし」「—」「対象外」のような 1 語だけの時は、空と同じに扱い、結んだと数えない', () => {
  const withReason = reason => ALL_LINKS.map((row, at) => (at === 2 ? [...row.slice(0, 4), reason] : row));
  const target = ['ほかに気づいたこと: 課長が休みの時は分からないので聞いてください'];
  for (const reason of ['不要', 'なし', '—', '対象外', '不要。', '特になし', 'N/A', '関係ない']) {
    assert.deepEqual(unlinked(judge(filesOf(withReason(reason)), { link: true })), target, reason);
  }
  assert.deepEqual(unlinked(judge(filesOf(withReason('要件に関係しない（休みの日の連絡先の話）')), { link: true })), []);
});

test('「画面の言葉 …」で、人の 1 文をそのまま行にした文は、道具が結んだと数え、行き先の記入を求めない。行の文が 1 字違えば求める', () => {
  const own = text => [[text, 'BR-01', `AI の提案（画面の言葉 ${SHA} ほかに気づいたこと）`, '提案']];
  const rest = ['ISS-01 の補足: 本人が登録した訂正は本人が承認できない', 'ほかに気づいたこと: 課長が休みの時は分からないので聞いてください'];
  assert.deepEqual(unlinked(judge(filesOf(null, [SECTION], own('訂正には理由を必ず書く')), { link: true })), rest);
  assert.deepEqual(unlinked(judge(filesOf(null, [SECTION], own('訂正には理由を書く')), { link: true })), [rest[0], 'ほかに気づいたこと: 訂正には理由を必ず書く', rest[1]]);
  // 別の書き出しの印・別の場所を指す行では結ばない。
  const elsewhere = [['訂正には理由を必ず書く', 'BR-01', `AI の提案（画面の言葉 ${SHA} 絵の補足）`, '提案']];
  assert.equal(unlinked(judge(filesOf(null, [SECTION], elsewhere), { link: true })).length, 3);
});

test('直して書いた答えの本文が、閉じたその未決の行にそのまま入っている時は、道具が結んだと数える。開いたまま・1 字違い・別の未決の行では求める', () => {
  const WORDS = '課長と部長の 2 人で承認する';
  const section = importSection('経理課長', SHA, [['誰が承認しますか', 'ISS-01', WORDS]]);
  const row = ({ id = 'ISS-01', status = '決定', decided = WORDS } = {}) => issueRow({ id, title: id === 'ISS-01' ? '誰が承認しますか' : '別の問い', answerer: '経理課長', status }).replace('おすすめは置かない', decided);
  const left = issues => unlinked(judge(filesOf(null, [section], [], issues), { link: true }));
  assert.deepEqual(left([row()]), []);
  assert.deepEqual(left([row({ decided: `${WORDS}（理由: 金額が大きいため）` })]), [], '後ろに理由を足してよい');
  assert.deepEqual(left([row({ status: '未決' })]), [`ISS-01 の答え: ${WORDS}`], '開いたまま');
  assert.deepEqual(left([row({ decided: '課長と部長で承認する' })]), [`ISS-01 の答え: ${WORDS}`], '1 字違い');
  assert.deepEqual(left([row({ decided: 'おすすめは置かない' }), row({ id: 'ISS-02' })]), [`ISS-01 の答え: ${WORDS}`], '別の未決の行');
});

test('「無し」だけの文は行き先を求めない。頭の「？1」の番号で文を切らない（文の終わりの「？」では切る）。前の切り方で書いた行き先の表は、今までどおり結んだと数える', () => {
  const section = importSection('経理課長', SHA, [
    ['誰が承認しますか', 'ISS-01', 'A: 課長', 'A'],
    ['書かれていない仕事・ほかに気づいたこと', '—', '？1 の所は、部長も承認できるようにしたい。特に無し<br>無し<br>なし。ありません。本当に要りますか？要らないと思う'],
  ]);
  const PLACE = 'ほかに気づいたこと', WHY = '次の回に、経理課長に決まりとして確かめる';
  assert.deepEqual(checks.humanSentences('？1 の所は直す。?2 も同じ<br>？3 は要らない。本当ですか？はい'), ['？1 の所は直す', '？2 も同じ', '？3 は要らない', '本当ですか？', 'はい']);
  // 行き先の表が無い時: 中身のある 3 文だけを求める（「無し」だけの文は求めない。「？1」は 1 文のまま）。
  assert.deepEqual(unlinked(judge(filesOf(null, [section]), { link: true })), [`${PLACE}: ？1 の所は、部長も承認できるようにしたい`, `${PLACE}: 本当に要りますか？`, `${PLACE}: 要らないと思う`]);
  const rest = [[SHA, PLACE, '本当に要りますか？', '—', WHY], [SHA, PLACE, '要らないと思う', '—', WHY]];
  // 今の切り方の行き先。
  const now = judge(filesOf([[SHA, PLACE, '？1 の所は、部長も承認できるようにしたい', '—', WHY], ...rest], [section]), { link: true });
  assert.deepEqual([unlinked(now), now.blockers.unlinkedWords], [[], []]);
  // 前の切り方の行き先（「？」と「1 の所は…」の 2 行と、「無し」だけの文の行）: 新しく止めない。
  const legacy = [[SHA, PLACE, '？', '—', WHY], [SHA, PLACE, '1 の所は、部長も承認できるようにしたい', '—', WHY],
    ...['特に無し', '無し', 'なし', 'ありません'].map(text => [SHA, PLACE, text, '—', WHY]), ...rest];
  const before = judge(filesOf(legacy, [section]), { link: true });
  assert.deepEqual([unlinked(before), before.blockers.unlinkedWords, before.imports.errors.filter(error => error.code === CODE)], [[], [], []]);
  // 前の切り方で書いた「入れない理由」も、承認の 1 枚の、入れなかった文の一覧に出る。
  assert.deepEqual(checks.leftOutWords(before.model, before.imports.verified).map(entry => [entry.sentence, entry.reason]), [['？1 の所は、部長も承認できるようにしたい', WHY], ['本当に要りますか？', WHY], ['要らないと思う', WHY]]);
  // 前の切り方でも、中身のある方の行が無ければ、落とさずに求める。
  assert.deepEqual(unlinked(judge(filesOf(legacy.filter(row => !row[2].startsWith('1 の所')), [section]), { link: true })), [`${PLACE}: ？1 の所は、部長も承認できるようにしたい`]);
});

// ---- 印（○ × ？）の横に書いた文 ----
const MARK_WORDS = { '○': 'そのとおり', '×': '違う', '？': '分からない' };
const markSection = (person, rows) => `\n## 画面からの取り込み（${person}、版 0123456789ab、書き出し ${SHA}）\n\n${IMPORT_COLUMNS}${rows
  .map(([name, id, mark, note]) => `| AI が足したこと: ${name} | ${id} | ${mark} ${MARK_WORDS[mark]}${note ? `: ${note}` : ''} | ${person} | — | 0123456789ab | ${SHA} | screen（file の控え） | ${mark} | — |`).join('\n')}\n`;
const markJudge = (links, rows, { person = '依頼した人', rules = RULES, aspects = {} } = {}) => judge(withSections(baseFiles({ rules, aspects, answerers: [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '訂正'], ['情報システムの田中さん', 'データを管理する人', 'データ']] }),
  [...(links ? [linkTable(links)] : []), markSection(person, rows)]), { link: true });
const FRESH = ['鮮度の扱い', 'NF-04', '？', '承認した訂正がすぐ数字に入るのは助かります。元の売上がいつ入るかは、私には分かりません。情報システムの田中さんに聞いてください。'];

test('印の横に書いた文も、行き先が無ければ点検が失敗し、承認が止まる。分からない・聞いてくださいだけの文は、？ の印が言っているので求めない', () => {
  const judged = markJudge(null, [FRESH]);
  assert.deepEqual(unlinked(judged), ['NF-04 の印の補足: 承認した訂正がすぐ数字に入るのは助かります']);
  assert.equal(judged.blockers.canApprove, false);
  assert.ok(judged.imports.errors.some(entry => entry.code === CODE));
  // ほかの事も言っている文は、分からないで終わっていても求める。○ と × の横の文は全部求める。印だけの行は求めない。
  assert.deepEqual(unlinked(markJudge(null, [['運用', 'NF-06', '？', '何日までの数字かが出るのは助かりますが、連絡の決まりは分かりません']])).length, 1);
  assert.deepEqual(unlinked(markJudge(null, [['量', 'NF-01', '○', 'ただし年度末は 2 倍'], ['応答', 'NF-03', '×', '5 秒でよい。急ぎません'], ['利用者', 'NF-02', '○']])),
    ['NF-01 の印の補足: ただし年度末は 2 倍', 'NF-03 の印の補足: 5 秒でよい', 'NF-03 の印の補足: 急ぎません']);
  // 語尾だけで外さない: 前に言った中身（読点の無い「…ですが」・理由・願い）と、答える人の表に無い人の名前は、求める。
  const said = text => unlinked(markJudge(null, [['運用', 'NF-06', '？', text]])).map(entry => entry.replace('NF-06 の印の補足: ', ''));
  for (const text of ['締めた月の分は取り消せないはずですが分かりません', '承認は部長もできるようにしたいので経理課長に聞いてください', '7 年残すべきですがいつ消すかは分かりません', '人事の高橋に聞いてください', '月末の締めも経理課長に聞いてください', '担当が替わるのでまだ決めていません', '締めは 25 日で、延ばすかは分かりません', '今は月末締め、変えるかは分かりません', '5 月始まりの経理課長に聞いてください']) assert.deepEqual(said(text), [text], text);
  for (const text of ['分かりません', 'よく分かりません', 'まだ決めていません', '私には分かりません', '連絡の決まりがどうなっているかは分かりません', '経理課長に聞いてください', 'これは、本社の経理課長に確認してください']) assert.deepEqual(said(text), [], text);
});

test('印の横の文を結んだ行が、ほかの人の答えに書き換わっていれば、書いた文と今の行の文が並んで承認の 1 枚に出る', () => {
  const link = [[SHA, 'NF-04 の印の補足', '承認した訂正がすぐ数字に入るのは助かります', 'NF-04', '—']];
  const judged = markJudge(link, [FRESH], { aspects: { 鮮度: { value: '元の売上は毎朝 6 時に入る' } } });
  assert.deepEqual(unlinked(judged), []);
  const sheet = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  assert.match(sheet, /^\| 承認した訂正がすぐ数字に入るのは助かります \| 依頼した人 \| 製品全体の決まり NF-04 \| 元の売上は毎朝 6 時に入る \|$/m);
  // 採らない事にした決まりに結んだ × の理由は、採らない事が分かる形で並ぶ。
  const refused = markJudge([[SHA, 'BR-01 の印の補足', '差し戻しは入れません', 'BR-01', '—']], [['差し戻せる', 'BR-01', '×', '差し戻しは入れません']], { person: '経理課長', rules: [['差し戻せる', 'BR-01', 'AI の提案', '不採用']] });
  assert.match(views.renderRequirementViews(refused.sources, refused.options).get('承認の1枚-訂正.md'), /^\| 差し戻しは入れません \| 経理課長 \| 業務の決まり BR-01 \| （採らない）差し戻せる \|$/m);
});

test('印の横の文の案内は、どの行のどの印かと、書き換える時に中身を落とさない事を言う。行き先を書けば出ない', () => {
  const guide = links => { const judged = markJudge(links, [FRESH]); return checks.reflectGuide(judged.model, judged.imports.verified).filter(item => item.kind === 'mark-words'); };
  const [item, ...rest] = guide(null);
  assert.equal(rest.length, 0);
  assert.deepEqual([item.question, item.row, item.text, item.source], ['NF-04', null, '承認した訂正がすぐ数字に入るのは助かります', null]);
  assert.match(item.todo, /依頼した人 が NF-04 の ？ の横に書いた文。.*ほかの人の答えに書き換える時も落とさない/);
  assert.deepEqual(guide([[SHA, 'NF-04 の印の補足', '承認した訂正がすぐ数字に入るのは助かります', 'NF-04', '—']]), []);
});
