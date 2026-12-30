// 「分からない」の続き: 「決まらないまま作り始めてよい（いつまで・誰が決めるか・それまでの扱い）」の答えを、答える人の
// 「後で決めてよい」の ○ と同じに数える。未決の行の 決める時・決める人・仮の答えの列を、答えから道具が照らす（書き換えたら数えない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as checks from '../tools/lib/requirements-checks.mjs';
import * as imports from '../tools/lib/requirements-import.mjs';
import * as views from '../tools/lib/requirements-views.mjs';
import { aiIds, baseFiles, ids, importSection, issueRow, judge, pageOf, withSections } from './helpers/requirements-answer-set.mjs';

const TITLE = '7 年を過ぎた記録の消し方';
// 後で決める重い未決（保持と削除の行に結ぶ）。決める時・決める人・仮の答えの列を変えられる。
const deferredIssue = ({ when = '使い始める前', decider = '経理課長', until = '消さないで残す', approval = '止めない', answerer = '経理課長' } = {}) =>
  `| ${TITLE} | ISS-01 | ${approval} | 戻せる | ${answerer} | ${when} | 記録が残り続ける | A: 消す B: 残す | ${decider} | ${until} | 稼働の 1 か月前 | NF-10 | 未決 |`;
const YES = '分からない。決まらないまま作り始めてよい（いつまで: 使い始める前。決める人: 経理課長。それまでの扱い: 消さないで残す）';
const NO = '分からない。決まらないまま作り始めるのはよくない（先に決めたい）';
const answered = (answer = YES, person = '経理課長', exportSha = 'eeeeeeeeeeee') => importSection(person, exportSha, [[TITLE, 'ISS-01', answer]]);
const filesOf = (issue = {}, sections = [answered()]) => withSections(baseFiles({ issues: [deferredIssue(issue)] }), sections);
const later = judged => judged.blockers.laterUnconfirmed;

test('取り込みが書く「よい」の答えの文は、いつまで・決める人・それまでの扱いを人が読める形で持ち、道具が読み戻せる', () => {
  const text = checks.deferAnswer({ ok: true, when: '使い始める前', who: '経理課長', until: '消さないで残す' });
  assert.equal(text, YES);
  assert.equal(checks.deferAnswer({ ok: false, when: '', who: '', until: '' }), NO);
  assert.deepEqual(checks.parseDeferAnswer(`${YES}。補足: 来年の監査の後に決めます`), { ok: true, when: '使い始める前', who: '経理課長', until: '消さないで残す' });
  assert.deepEqual(checks.parseDeferAnswer(NO), { ok: false });
  assert.equal(checks.parseDeferAnswer('分からない'), null);
});

test('答える人の「よい」が、未決の行の 決める時・決める人・仮の答えの先頭と合う時、後で決めてよいの ○ と数え、もう一度の印を聞かない', () => {
  const judged = judge(filesOf());
  assert.deepEqual(judged.imports.errors, []);
  assert.deepEqual(ids(later(judged)), []);
  assert.ok(!aiIds(pageOf(judged, '経理課長')).includes('ISS-01'));
  // 仮の答えの列は、人の文が先頭に 1 字も変わらずあれば、後ろに AI の理由を足してよい。
  assert.deepEqual(ids(later(judge(filesOf({ until: '消さないで残す。理由: 監査で要るかもしれない' })))), []);
});

test('AI が、決める時・決める人・それまでの扱いのどれか 1 つを書き換えると数えず、どの列をどう直すかを言う', () => {
  const when = later(judge(filesOf({ when: '試作を見て' })));
  assert.deepEqual(ids(when), ['ISS-01']);
  assert.match(when[0].detail, /決める時の列を「使い始める前」に/);
  const who = later(judge(filesOf({ decider: '依頼した人' })));
  assert.deepEqual(ids(who), ['ISS-01']);
  assert.match(who[0].detail, /決める人の列を「経理課長」に/);
  const until = later(judge(filesOf({ until: '消す' })));
  assert.deepEqual(ids(until), ['ISS-01']);
  assert.match(until[0].detail, /仮の答えの列の先頭を「消さないで残す」に/);
  // 先頭でない所に人の文を置いても数えない（前に AI の文を足した形）。
  assert.deepEqual(ids(later(judge(filesOf({ until: '3 年で消す。または消さないで残す' })))), ['ISS-01']);
});

test('別の人の「よい」・「よくない」・画面の答えの無い欄だけの書き換え・手で直した節・後から「よくない」と答えた時は数えない', () => {
  assert.deepEqual(ids(later(judge(filesOf({}, [answered(YES, '依頼した人')])))), ['ISS-01'], '別の人');
  assert.deepEqual(ids(later(judge(filesOf({}, [answered(NO)])))), ['ISS-01'], 'よくない');
  assert.deepEqual(ids(later(judge(filesOf({}, [])))), ['ISS-01'], '欄だけ');
  assert.deepEqual(ids(later(judge(filesOf({}, [answered('分からない')])))), ['ISS-01'], '続きに答えていない「分からない」');
  const before = filesOf({}, [answered(NO)]);
  const edited = { ...before, '01-回答の記録.md': before['01-回答の記録.md'].replace(NO, YES) };
  assert.deepEqual(ids(later(judge(edited, { recordFrom: before }))), ['ISS-01'], '手で直した節');
  assert.deepEqual(ids(later(judge(filesOf({}, [answered(YES), answered(NO, '経理課長', 'ffffffffffff')])))), ['ISS-01'], '後から「よくない」');
  // 承認の列を止めるのままにした未決は、今までどおり止まる（「よい」で止めるを外すのは AI でなく、列の直しと照らし合わせ）。
  assert.deepEqual(ids(judge(filesOf({ approval: '止める（訂正）' })).blockers.stopping), ['ISS-01']);
});

// 後で決めると答えた、その観点の問いだけを待つ、値の空の重い観点の行（道具が展開した時の形: 出どころは AI の提案・状態は未決）。
const ASPECT_TITLE = '非機能の観点「保持と削除」: データと記録を、どのくらいの間残しますか（非機能の観点）';
const EMPTY_ROW = { value: '', answerer: '経理課長', source: 'AI の提案', status: '未決', issue: 'ISS-01' };
const hollowFiles = ({ row = {}, aspects = {}, issue = {}, title = ASPECT_TITLE, more = [], answer = YES, person = '経理課長' } = {}) => withSections(
  baseFiles({ aspects: { '保持と削除': { ...EMPTY_ROW, ...row }, ...aspects }, issues: [deferredIssue(issue).replace(TITLE, title), ...more] }),
  answer === null ? [] : [importSection(person, 'eeeeeeeeeeee', [[title, 'ISS-01', answer]])]);
test('その観点を後で決めると本人が答えた、値の空の重い観点の行は、承認を止めない（どの画面にも出ない行が、承認を止め続けない）。承認の 1 枚に、行の名前と ID を出す', () => {
  const judged = judge(hollowFiles());
  assert.deepEqual([ids(later(judged)), ids(judged.blockers.unmarkedHeavy), judged.blockers.canApprove], [[], [], true]);
  // 承認の 1 枚では、「確かめていないこと」でなく「後で決める重い問い」に、まだ値の無い行として出る。
  const sheet = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  const section = sheet.slice(sheet.indexOf(`## ${views.DEFERRED_SECTION_TITLE}`));
  assert.match(section, /データと記録を、どのくらいの間残しますか（この答えを待って、まだ決まっていない所: 保持と削除の扱い〔NF-10〕） \| ISS-01/);
  // 製品全体の決まりの表にも、まだ決まっていない行として出る。
  assert.match(sheet, /\| 保持と削除の扱い \| NF-10 \| （まだ決まっていない。ISS-01 の答えを待つ） \|/);
});

test('値の空の重い観点の行でも、本人の「よい」が無い時・答えと違う時・ほかの開いた問いも待つ時・AI が値を書いた時・合意と書いた時は、今までどおり承認を止める', () => {
  const stops = options => { const { blockers } = judge(hollowFiles(options)); return [ids(blockers.unmarkedHeavy).includes('NF-10'), blockers.canApprove]; };
  assert.deepEqual(stops({ answer: null }), [true, false], '答えが無い');
  assert.deepEqual(stops({ answer: NO }), [true, false], 'よくない');
  assert.deepEqual(stops({ person: '依頼した人' }), [true, false], '別の人の「よい」');
  assert.deepEqual(stops({ issue: { until: '消す' } }), [true, false], 'それまでの扱いを AI が変えた');
  const other = issueRow({ id: 'ISS-02', title: '記録を何年残すか', answerer: '経理課長', link: 'NF-10' });
  assert.deepEqual(stops({ row: { issue: 'ISS-01、ISS-02' }, more: [other] }), [true, false], '作る前に決める問いも待つ');
  assert.deepEqual(stops({ row: { value: '7 年で消す' } }), [true, false], 'AI が値を書いた');
  assert.deepEqual(stops({ row: { status: '合意' } }), [true, false], '値が空のまま合意と書いた');
});

test('後で決めると答えた問いに、AI がほかの重い観点の行を結んでも、その行は承認を止め続ける（本人は、その観点を後で決めるとは言っていない）', () => {
  const stopped = options => { const { blockers } = judge(hollowFiles(options)); return [ids(blockers.unmarkedHeavy), blockers.canApprove]; };
  assert.deepEqual(stopped({ aspects: { '機密と出力': EMPTY_ROW } }), [['NF-08'], false], '別の観点の空の行');
  assert.deepEqual(stopped({ aspects: { '機密と出力': EMPTY_ROW, 権限: EMPTY_ROW, '監査・法規': { ...EMPTY_ROW, source: '依頼' } } })[0].filter(id => id !== 'NF-09'), ['NF-07', 'NF-08'], 'いくつ結んでも');
  // 観点の問いでない問い（題に観点の名前が無い）の「後で決めてよい」では、どの行も外れない。
  assert.deepEqual(stopped({ title: TITLE }), [['NF-10'], false], '観点の問いでない問い');
  // 同じ観点の名前に書き換えた別の行（値を空にして結ぶ）は、2 つ目の行として止まる。
  const files = hollowFiles();
  const text = files['02-全体に関わること.md'].replace(/\n$/, '\n| 移すデータの扱い | NF-13 | 保持と削除 |  | 経理課長 | AI の提案 | 未決 | ISS-01 |\n');
  assert.ok(text.includes('NF-13'));
  assert.deepEqual(ids(judge({ ...files, '02-全体に関わること.md': text }).blockers.unmarkedHeavy), ['NF-13'], '観点を書き換えた別の行');
});

test('後で決めると答え済みの、別の事の問いだけを待つ空の行は、どの画面でも聞かないので、点検が直し方と一緒に失敗にする（黙って承認を止め続けない）', () => {
  const judged = judge(hollowFiles({ aspects: { '機密と出力': EMPTY_ROW } }));
  const errors = views.unseenStoppingRows(judged.sources, judged.options);
  assert.deepEqual(errors.map(entry => [entry.code, entry.id]), [['stopping-row-unseen', 'NF-08']]);
  assert.match(errors[0].detail, /非機能の観点「機密と出力」: /);
  const honest = judge(hollowFiles());
  assert.deepEqual(views.unseenStoppingRows(honest.sources, honest.options), []);
});

test('道具が展開した組では、出どころを人の言葉と書いた空の重い観点の行も、別の事の「後で決めてよい」だけでは承認を止めたままにする', () => {
  const human = { ...EMPTY_ROW, source: '依頼' };
  const unmarked = aspects => ids(judge(hollowFiles({ row: { source: '依頼' }, aspects }), { provenance: true, known: ['依頼した人', '経理課長'] }).blockers.unmarkedHeavy);
  const base = unmarked({});
  assert.ok(!base.includes('NF-10'), 'その観点を後で決めると答えた行は止めない');
  assert.ok(unmarked({ '機密と出力': human }).includes('NF-08'), '別の観点の空の行');
});

test('承認できる時の「まだ答えの無い問い」の表には、決まるまでの扱いも出る。まだ承認できない間は出さない', () => {
  const light = issueRow({ id: 'ISS-02', title: '見た記録も残すか', approval: '止めない', when: '使い始める前' }).replace('おすすめは置かない', '見た記録は残さない');
  const tableOf = judged => { const sheet = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md'); return sheet.slice(sheet.indexOf('## まだ答えの無い問い')).split('\n## ')[0]; };
  const ready = judge(hollowFiles({ more: [light] }));
  assert.equal(ready.blockers.canApprove, true);
  assert.match(tableOf(ready), /\| 承認を止めるか \| 決まるまでの扱い \|/);
  assert.match(tableOf(ready), /\| 見た記録も残すか \| ISS-02 \|.*\| 見た記録は残さない（AI か道具の案） \|/);
  assert.doesNotMatch(tableOf(judge(hollowFiles({ more: [light], answer: null }))), /決まるまでの扱い|見た記録は残さない/);
});

test('承認の 1 枚に、後で決める重い問いが、決める人・いつまでに・それまでの扱いと、本人が確かめたかと一緒に出る', () => {
  const judged = judge(filesOf());
  const sheet = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  const start = sheet.indexOf(`## ${views.DEFERRED_SECTION_TITLE}`);
  assert.ok(start >= 0, '節がある');
  const section = sheet.slice(start).split('\n## ')[0];
  assert.match(section, /\| 問い \| ID \| 決める人 \| いつまでに \| それまでの扱い \| 本人の確かめ \|/);
  assert.match(section, new RegExp(`\\| ${TITLE} \\| ISS-01 \\| 経理課長 \\| 使い始める前 \\| 消さないで残す \\| 経理課長 が回答の画面で「決まらないまま作り始めてよい」と答えた \\|`));
  const stopped = judge(filesOf({ until: '消す' }));
  const stoppedSheet = views.renderRequirementViews(stopped.sources, stopped.options).get('承認の1枚-訂正.md');
  assert.match(stoppedSheet.slice(stoppedSheet.indexOf(`## ${views.DEFERRED_SECTION_TITLE}`)), /\| ISS-01 \| 経理課長 \| 使い始める前 \| 消す \| まだ確かめていない/);
});

// ---- 書き出しの形 ----

const baseExport = question => ({
  format: imports.ANSWER_EXPORT_FORMAT, sheet: '回答用紙-x.md', person: 'x', version: '0123456789ab', exportedAt: '2026-12-30T00:00:00.000Z',
  questions: [{ id: 'ISS-01', n: 1, heavy: true, choice: 'unknown', text: '', who: '', firstChoice: null, sawAi: false, changedAfterAi: false, ...question }],
  marks: [], figures: [], figureNote: '', walks: [], walkNote: '', other: '', counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [],
});
const refused = value => { try { imports.validateAnswerExport(value); return null; } catch (error) { return error.message; } };

test('書き出しの問いの任意の欄 defer: 「分からない」の時だけ受け、「よい」は 3 つがそろわなければ断る。欄の無い前の書き出しは今までどおり通る', () => {
  assert.equal(refused(baseExport({})), null, '欄の無い書き出し');
  assert.equal(refused(baseExport({ defer: { ok: true, when: '使い始める前', who: '経理課長', until: '消さないで残す' } })), null);
  assert.equal(refused(baseExport({ defer: { ok: false, when: '', who: '', until: '' } })), null);
  assert.match(refused(baseExport({ defer: { ok: true, when: 'いつか', who: '経理課長', until: '消さないで残す' } })), /いつまで/);
  assert.match(refused(baseExport({ defer: { ok: true, when: '試作を見て', who: '', until: '消さないで残す' } })), /誰が決めるか/);
  assert.match(refused(baseExport({ defer: { ok: true, when: '試作を見て', who: '経理課長', until: ' ' } })), /それまでの扱い/);
  assert.match(refused(baseExport({ choice: 'free', text: '消す', defer: { ok: true, when: '試作を見て', who: '経理課長', until: '残す' } })), /「分からない」/);
});

test('取り込みの節の答えの文: 「分からない」に defer があれば、続きの答えを足す（補足はその後ろ）', () => {
  assert.equal(imports.unknownAnswerText({ choice: 'unknown', text: '', defer: { ok: true, when: '使い始める前', who: '経理課長', until: '消さないで残す' } }), YES);
  assert.equal(imports.unknownAnswerText({ choice: 'unknown', text: '来年決めます', defer: { ok: false, when: '', who: '', until: '' } }), `${NO}。補足: 来年決めます`);
  assert.equal(imports.unknownAnswerText({ choice: 'unknown', text: '' }), '分からない');
});

test('「よい（後で決める）」と答えた人が、後から「先に決めたい」と言ってほかの人に回した時（回答の画面の「よくない」→ 相手を選ぶ形の答え）: 前の「よい」は数えず、後回しのまま承認へ進めない', () => {
  const asked = `${checks.askAnswer('依頼した人')}。補足: 先に決めたい。`;
  assert.deepEqual(later(judge(filesOf({}, [answered(YES, '経理課長', 'eeeeeeeeeeee')]))), [], '「よい」だけなら、後回しを数える');
  assert.deepEqual(ids(later(judge(filesOf({}, [answered(YES, '経理課長', 'eeeeeeeeeeee'), answered(asked, '経理課長', 'ffffffffffff')])))), ['ISS-01'], '後の答えが「先に決めたい」なら、前の「よい」を数えない');
});

test('道具が依頼から立てた問い（題の終わりの印）は、決める時を後ろへ動かしただけなら、「決めてよい」の印の行でなく、問いそのものを画面で聞く', () => {
  const asked = `${TITLE}（非機能の観点）`, print = 'eeeeeeeeeeee';
  const issue = deferredIssue({ answerer: '経理課長' }).replace(`| ${TITLE} |`, `| ${asked} |`);
  const base = baseFiles({ issues: [issue] });
  const questions = page => page.data.qs.map(question => question.id);
  // 答えも ○ も無い時。
  const none = judge(base);
  assert.deepEqual(ids(later(none)), ['ISS-01']);
  assert.match(later(none)[0].detail, /経理課長 の画面の答えに、決まった答えも、後で決めてよいの答えも無い/);
  assert.ok(questions(pageOf(none, '経理課長')).includes('ISS-01'), '問いそのものが出る');
  assert.ok(!aiIds(pageOf(none, '経理課長')).includes('ISS-01'), '印の行は出さない');
  // 「分からない」の続きで後で決めるを選び、行の 3 列が合う時は、数えて、もう聞かない。
  const chosen = judge(withSections(base, [importSection('経理課長', print, [[asked, 'ISS-01', YES]])]));
  assert.deepEqual(ids(later(chosen)), []);
  assert.ok(!questions(pageOf(chosen, '経理課長')).includes('ISS-01'));
  // 答えた後に AI が行の列を変えた時は、「答えていない」でなく、どの列をどう直すかを言う。
  const moved = later(judge(withSections(baseFiles({ issues: [issue.replace('| 使い始める前 |', '| 試作を見て |')] }), [importSection('経理課長', print, [[asked, 'ISS-01', YES]])])));
  assert.match(moved[0].detail, /決める時の列を「使い始める前」に/);
  assert.doesNotMatch(moved[0].detail, /後で決めてよいの答えも無い/);
});

test('決める時を後ろへ動かしただけの観点の問いが、1 回の問いの数の上限で次の回に回った時: 次に聞く問いとして出て、待っている空の行を「どの画面でも聞かない」と失敗にしない', () => {
  const more = Array.from({ length: 12 }, (_, index) => issueRow({ id: `ISS-${String(index + 2).padStart(2, '0')}`, title: `先に決める事 ${index + 1}`, answerer: '経理課長' }));
  const judged = judge(hollowFiles({ answer: null, issue: { when: '試作を見て' }, more }));
  const { sheet, data } = pageOf(judged, '経理課長');
  assert.ok(!data.qs.some(question => question.id === 'ISS-01') && sheet.next.includes('ISS-01'), '次の回に回った');
  assert.deepEqual(views.unseenStoppingRows(judged.sources, judged.options), []);
  // 行の答える人の列が、問いの答える人と違う時も同じ（行はその人の画面で伏せないので、待っている問いから見分ける）。
  const apart = judge(hollowFiles({ answer: null, issue: { when: '試作を見て' }, row: { answerer: '依頼した人' }, more }));
  assert.deepEqual(views.unseenStoppingRows(apart.sources, apart.options), []);
  assert.match(views.renderRequirementViews(judged.sources, judged.options).get('回答用紙-経理課長.md'), /データと記録を、どのくらいの間残しますか（決める時: 作る前）/);
});
