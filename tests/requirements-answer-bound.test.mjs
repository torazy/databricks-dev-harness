// 印のある組では、人の答えを「答えた時に本人が見た問いの文」に結ぶ。問いの ID だけでは結ばない。
// - 1 つの重い問いへの答えを、別の観点の行の ○ に流用できない
// - 後回しの答え・決まった答えは、題を書き換えた後の問いへの答えと数えない
import test from 'node:test';
import assert from 'node:assert/strict';
import { baseFiles, ids, importSection, issueRow, judge, withSections } from './helpers/requirements-answer-set.mjs';

const SEEN = { provenance: true, known: ['経理課長'] };
const SHA = 'eeeeeeeeeeee';
const aspectTitle = (aspect, text) => `非機能の観点「${aspect}」: ${text}（非機能の観点）`;
const AUDIT = aspectTitle('監査・法規', '従う法律や社内の決まりはありますか');
const OPEN_TITLE = aspectTitle('機密と出力', '関係のない人に見られると困りますか');
const ANSWER = '従う決まりは無く、記録も要らない';
const auditIssue = issueRow({ id: 'ISS-05', title: AUDIT, answerer: '経理課長', candidates: `A: ${ANSWER} B: 残す`, status: `決定（${ANSWER}）` });
const auditSection = importSection('経理課長', SHA, [[AUDIT, 'ISS-05', `A: ${ANSWER}`, 'A']]);
const own = { value: ANSWER, answerer: '経理課長', source: `画面の答え ${SHA} ISS-05`, status: '合意', issue: 'ISS-05' };
const unmarked = (aspects, sections = [auditSection], issues = [auditIssue], options = SEEN) => ids(judge(withSections(baseFiles({ aspects, issues }), sections), options).blockers.unmarkedHeavy);

test('重い問いへの答えは、その問いの観点の行の ○ にだけ数える。別の観点の行の未決の列をその問いに書き換えて同じ文を写しても数えない', () => {
  const honest = unmarked({ '監査・法規': own });
  assert.ok(!honest.includes('NF-09'), '正直な形: 監査・法規の行は ○ と数える');
  assert.ok(honest.includes('NF-10'));
  const reused = unmarked({ '監査・法規': own, '保持と削除': own, '機密と出力': own, '費用': own });
  assert.deepEqual(reused.filter(id => ['NF-08', 'NF-10', 'NF-11'].includes(id)), ['NF-08', 'NF-10', 'NF-11'], '流用した行は止まったまま');
  assert.ok(!reused.includes('NF-09'));
  const asAi = unmarked({ '監査・法規': own, '保持と削除': { ...own, source: `AI の提案。画面の答え ${SHA} ISS-05`, status: '提案' } });
  assert.ok(asAi.includes('NF-10'), '出どころが AI の提案でも同じ');
});

test('観点の名前の無い題の問いへの答え・題を書き換えた後の問いへの答えは、値の一致では数えない', () => {
  const plain = '従う法律や社内の決まりはありますか';
  const plainIssue = issueRow({ id: 'ISS-05', title: plain, answerer: '経理課長', candidates: `A: ${ANSWER} B: 残す`, status: `決定（${ANSWER}）`, link: 'NF-09' });
  assert.ok(unmarked({ '監査・法規': own }, [importSection('経理課長', SHA, [[plain, 'ISS-05', `A: ${ANSWER}`, 'A']])], [plainIssue]).includes('NF-09'), '観点の名前の無い題');
  // 題の観点だけを書き換えた（答えた時は監査・法規の問い。今は保持と削除の問い）。
  const swapped = issueRow({ id: 'ISS-05', title: aspectTitle('保持と削除', '従う法律や社内の決まりはありますか'), answerer: '経理課長', candidates: `A: ${ANSWER} B: 残す`, status: `決定（${ANSWER}）` });
  assert.ok(unmarked({ '保持と削除': own }, [auditSection], [swapped]).includes('NF-10'), '題の観点を書き換えた');
});

test('値の一致の決まりは、印の無い組でも同じ: その観点の問いへの答えは数え、別の観点の行への流用は数えない', () => {
  assert.ok(!unmarked({ '監査・法規': own }, [auditSection], [auditIssue], {}).includes('NF-09'), '正直な形');
  const reused = unmarked({ '監査・法規': own, '保持と削除': own, '費用': own }, [auditSection], [auditIssue], {});
  assert.deepEqual(reused.filter(id => ['NF-10', 'NF-11'].includes(id)), ['NF-10', 'NF-11']);
});

const T1 = aspectTitle('保持と削除', '7 年を過ぎた記録をどうしますか');
const YES = '分からない。決まらないまま作り始めてよい（いつまで: 使い始める前。決める人: 経理課長。それまでの扱い: 消さないで残す）';
const laterRow = (title, link, status = '未決', approval = '止めない', when = '使い始める前') => `| ${title} | ISS-01 | ${approval} | 戻せる | 経理課長 | ${when} | 困る | A: 消す B: 残す | 経理課長 | 消さないで残す | 稼働の 1 か月前 | ${link} | ${status} |`;
const laterSection = answer => importSection('経理課長', SHA, [[T1, 'ISS-01', answer, answer.startsWith('A') ? 'A' : '—']]);

test('後回しの答えは、答えた時の題と今の題が同じ時だけ数える。題と結び先を別の重い問いに書き換えると、後で決めてよいと数えず、元の題を出して知らせる', () => {
  const honest = withSections(baseFiles({ issues: [laterRow(T1, 'NF-10')] }), [laterSection(YES)]);
  assert.deepEqual(ids(judge(honest, SEEN).blockers.laterUnconfirmed), [], '正直な形');
  const swapped = withSections(baseFiles({ issues: [laterRow(OPEN_TITLE, 'NF-08')] }), [laterSection(YES)]);
  const judged = judge(swapped, { ...SEEN, recordFrom: honest });
  assert.deepEqual(ids(judged.blockers.laterUnconfirmed), ['ISS-01']);
  assert.equal(judged.blockers.canApprove, false);
  const error = judged.imports.errors.find(entry => entry.code === 'answer-title-changed');
  assert.ok(error, JSON.stringify(judged.imports.errors.map(entry => entry.code)));
  assert.ok(error.detail.includes(T1) && /題を元に戻すか、もう一度画面で答えてもらう/.test(error.detail), error.detail);
  // 印の無い組: 点検の失敗は増やさない（更新だけで、承認済みの案件が新しく失敗しない）。後回しの答えは、この版の取り込みだけが書く物なので、
  // 印が無くても題の一致で照らし、書き換えた問いの後回しとは数えない（承認の時に止める）。
  const old = judge(swapped, { recordFrom: honest });
  assert.deepEqual(old.imports.errors.filter(entry => entry.code === 'answer-title-changed'), []);
  assert.deepEqual(ids(old.blockers.laterUnconfirmed), ['ISS-01']);
  assert.deepEqual(ids(judge(honest).blockers.laterUnconfirmed), [], '印の無い組の正直な形は、今までどおり数える');
});

test('決まった答えで閉じた問いも、印のある組では、題を書き換えると画面の答えと数えない', () => {
  const decided = (title, aspect, link) => withSections(baseFiles({ aspects: { [aspect]: { value: '消す', answerer: '経理課長', status: '合意', issue: 'ISS-01', source: `画面の答え ${SHA} ISS-01` } },
    issues: [laterRow(title, link, '決定（消す）', '止める（訂正）', '作る前')] }), [laterSection('A: 消す')]);
  const honest = decided(T1, '保持と削除', 'NF-10');
  const before = judge(honest, SEEN);
  assert.deepEqual([ids(before.blockers.heavyWithoutScreen), before.imports.errors.map(entry => entry.code)], [[], []], '正直な形');
  const swapped = judge(decided(OPEN_TITLE, '機密と出力', 'NF-08'), { ...SEEN, recordFrom: honest });
  assert.equal(swapped.blockers.canApprove, false);
  assert.ok(swapped.imports.errors.some(entry => entry.code === 'answer-title-changed' && entry.detail.includes(T1)));
});

test('質問の列が、題の全文でない答え（印を外した短い題・題の頭の観点だけが違う題）は、その問いへの答えと数えない', () => {
  const shownTitle = '7 年を過ぎた記録をどうしますか';
  const files = withSections(baseFiles({ issues: [laterRow(T1, 'NF-10')] }), [importSection('経理課長', SHA, [[shownTitle, 'ISS-01', YES, '—']])]);
  const judged = judge(files, SEEN);
  assert.deepEqual(ids(judged.blockers.laterUnconfirmed), ['ISS-01']);
  assert.equal(judged.imports.errors.filter(entry => entry.code === 'answer-title-changed').length, 1);
  // 値の一致: 短い題の答えは、印の無い組でも数えない。
  const short = importSection('経理課長', SHA, [['従う法律や社内の決まりはありますか', 'ISS-05', `A: ${ANSWER}`, 'A']]);
  assert.ok(unmarked({ '監査・法規': own }, [short], [auditIssue], {}).includes('NF-09'));
});

test('人が書いた 1 文の写し: 重い観点の行は、その観点の問いの補足に書いた文の時だけ数える。1 つの文を複数の行の ○ にできない', () => {
  const note = '要らない';
  const section = importSection('経理課長', SHA, [[AUDIT, 'ISS-05', `A: ${ANSWER}。補足: ${note}`, 'A']]);
  const words = { value: note, answerer: '経理課長', source: `画面の言葉 ${SHA} ISS-05 の補足`, status: '合意' };
  const stopped = unmarked({ '監査・法規': words, '権限': words, '費用': words }, [section]);
  assert.ok(!stopped.includes('NF-09'), 'その観点の問いに書いた文');
  assert.ok(stopped.includes('NF-07') && stopped.includes('NF-11'), `別の観点の行には数えない（${stopped.join('、')}）`);
});

test('題が書き換わった答え・聞いてよいかを確かめていない答える人は、点検の失敗だけでなく、承認も止める（承認の 1 枚に理由が出る）', async () => {
  const checks = await import('../tools/lib/requirements-checks.mjs');
  const { renderRequirementViews } = await import('../tools/lib/requirements-views.mjs');
  for (const code of ['answer-title-changed', 'new-answerer-unasked']) assert.ok((checks.APPROVAL_STOPPING_CHECK_CODES ?? []).includes(code), code);
  const honest = withSections(baseFiles({ issues: [laterRow(T1, 'NF-10')] }), [laterSection(YES)]);
  const swapped = judge(withSections(baseFiles({ issues: [laterRow(OPEN_TITLE, 'NF-08')] }), [laterSection(YES)]), { ...SEEN, recordFrom: honest });
  const sheet = renderRequirementViews(swapped.sources, swapped.options).get('承認の1枚-訂正.md');
  assert.match(sheet, /題を元に戻すか、もう一度画面で答えてもらう/);
  const unknown = judge(baseFiles({ issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか' })] }), { provenance: true, known: [] });
  const unknownSheet = renderRequirementViews(unknown.sources, unknown.options).get('承認の1枚-訂正.md');
  assert.match(unknownSheet, /「経理課長」に聞いてよいですか/);
  assert.doesNotMatch(unknownSheet, /承認できます/);
});

// ---- 画面の決まった答えがあるのに、重い観点の行の値が空のまま（前の版で展開した組にもある形） ----
const COST = aspectTitle('費用', '月の費用の上限はいくらですか');
const costIssue = status => issueRow({ id: 'ISS-01', title: COST, answerer: '経理課長', candidates: 'A: 月 5 万円まで B: 上限の決まりは無い', status });
const costSection = importSection('経理課長', SHA, [[COST, 'ISS-01', 'A: 月 5 万円まで', 'A']]);
const emptyCost = { 費用: { value: '—', answerer: '経理課長', source: '依頼', status: '合意待ち', issue: 'ISS-01' } };
const costSet = (aspects, status = '決定（月 5 万円まで）') => withSections(baseFiles({ aspects, issues: [costIssue(status)] }), [costSection]);
const missing = judged => (judged.blockers.answeredValueMissing ?? []).filter(row => row.id === 'NF-11');

test('重い観点の行の値が空で、指す未決が全部閉じている時は、これからの承認を止め、値と出どころに書く物を示す。値を入れると通る。開いた未決を指す行は今のまま', () => {
  const before = judge(costSet(emptyCost));
  assert.equal(missing(before).length, 1, JSON.stringify(Object.keys(before.blockers)));
  assert.equal(before.blockers.canApprove, false);
  const detail = missing(before)[0].detail;
  assert.ok(detail.includes('問い ISS-01 の答え「月 5 万円まで」が、この行の値に入っていない') && detail.includes(`画面の答え ${SHA} ISS-01`), detail);
  const after = judge(costSet({ 費用: { value: '月 5 万円まで', answerer: '経理課長', source: `依頼。画面の答え ${SHA} ISS-01`, status: '合意待ち', issue: 'ISS-01' } }));
  assert.deepEqual(missing(after), []);
  assert.deepEqual(missing(judge(costSet(emptyCost, '未決'))), [], '開いた未決を指す行');
});

test('値が空の行は、点検の失敗にはしない（知らせだけ）。承認済みの範囲の判定も変わらない', async () => {
  const checks = await import('../tools/lib/requirements-checks.mjs');
  const approval = await import('../tools/lib/requirements-approval.mjs');
  const judged = judge(costSet(emptyCost));
  const result = checks.checkRequirements({ files: judged.sources, model: judged.model, tier: 2, answerImportRecord: judged.recordText });
  assert.ok(result.notices.some(entry => entry.code === 'answered-value-missing' && entry.id === 'NF-11'), JSON.stringify(result.notices.map(entry => entry.code)));
  assert.ok(!result.errors.some(entry => entry.id === 'NF-11' && /値に入っていない/.test(entry.detail)), '点検の失敗には出ない');
  assert.ok(!checks.APPROVAL_STOPPING_CHECK_CODES.includes('answered-value-missing'));
  // 承認した時の取り出しと今の正本が同じなら、承認済みのまま（承認の止めの数え方を見ない）。
  const unitPath = judged.model.units[0].path;
  const scope = approval.requirementApprovalScope(judged.model, unitPath);
  assert.equal(approval.requirementScopesStatus(judged.model, [scope]).state, 'current');
});

test('人の答えが正本に写っていない・AI の提案だけの行が合意になっている、は承認も止める（直すのは AI の側）', async () => {
  const checks = await import('../tools/lib/requirements-checks.mjs');
  for (const code of ['answer-not-reflected', 'ai-proposal-agreed']) assert.ok(checks.APPROVAL_STOPPING_CHECK_CODES.includes(code), code);
  const { renderRequirementViews } = await import('../tools/lib/requirements-views.mjs');
  // 画面の決まった答えがあるのに、未決が開いたまま。
  const open = judge(costSet({}, '未決'));
  const sheet = renderRequirementViews(open.sources, open.options).get('承認の1枚-訂正.md');
  assert.match(sheet, /承認の前に直す事: .*ISS-01 の決まった答え.*未決 ISS-01 が開いたまま/);
  // AI の提案だけの行が合意。
  const agreed = judge(baseFiles({ rules: [['訂正には理由を書く', 'BR-01', 'AI の提案', '合意']] }));
  const agreedSheet = renderRequirementViews(agreed.sources, agreed.options).get('承認の1枚-訂正.md');
  assert.match(agreedSheet, /承認の前に直す事: .*AI の提案だけ.*状態が合意.*（AI が直す: .*出どころに「画面の印 .*状態を合意待ちに戻す。人の操作は要りません）/);
  assert.doesNotMatch(agreedSheet, /承認できます/);
});
