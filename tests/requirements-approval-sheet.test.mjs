// 承認の 1 枚で、承認する人が、承認する物の中身（決まりの元・受入条件・製品全体の決まり・作らない物）を読めるか。承認を求める文の出し方。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as views from '../tools/lib/requirements-views.mjs';
import { approvedUnitPaths } from '../tools/lib/requirements-approval.mjs';
import { approvalRequestMessages } from '../tools/lib/requirements-next-steps.mjs';
import { baseFiles, importSection, issueRow, judge, withSections } from './helpers/requirements-answer-set.mjs';

const SHA = 'cccccccccccc';
const SAID = '訂正には理由を必ず書く。締めた月の訂正は翌月に入れる。';
const words = (text, id) => [text, id, `AI の提案（画面の言葉 ${SHA} ほかに気づいたこと）`, '合意'];
const files = ({ issues = [], rules = [] } = {}) => {
  const base = baseFiles({ answerers: [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '訂正']],
    rules: [words('訂正には理由を必ず書く', 'BR-01'), words('締めた月の訂正は翌月に入れる', 'BR-02'), ['承認は課長だけ', 'BR-03', '依頼', '合意待ち'], ['差し戻せる', 'BR-04', 'AI の提案', '不採用'], ...rules],
    aspects: { 権限: { value: '部門長は自分の部門だけを見られる' }, 量: { value: '月に 10 件', source: 'AI の提案', status: '提案' } }, issues });
  base['00-製品.md'] += '\n## 範囲\n\n| 範囲 | 作る・作らない | 理由 |\n|---|---|---|\n| 訂正の登録 | 作る | 依頼 |\n| 売上予測 | 作らない | 依頼 |\n| 予算との比較 | 次の版で考える | 依頼 |\n';
  base['10-訂正.md'] += '- AC-02: 理由が空なら登録できない（要求: REQ-01）（決まり: BR-01）\n';
  return withSections(base, [importSection('経理課長', SHA, [['書かれていない仕事・ほかに気づいたこと', '—', SAID]])]);
};
const sheetOf = options => { const judged = judge(files(options)); return { judged, text: views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md') }; };

test('承認できる時: 決まりの横に、元が誰か（答えた人の名前・依頼・AI の案）と受入条件の中身を出す', () => {
  const { judged, text } = sheetOf();
  assert.equal(judged.blockers.canApprove, true, JSON.stringify(judged.blockers));
  assert.match(text, /^\| 訂正には理由を必ず書く \| BR-01 \| 経理課長の答え \| 理由が空なら登録できない（AC-02） \|$/m);
  assert.match(text, /^\| 承認は課長だけ \| BR-03 \| 依頼の言葉から（AI がまとめた文） \| — \|$/m);
  assert.match(text, /^\| 売上を訂正する \| REQ-01 \| 依頼の言葉から（AI がまとめた文） \| 売上を訂正できる（AC-01） \|$/m, '決まりに結ばない受入条件は、要求の横に出す');
});

test('承認できる時: 承認と一緒に決まる製品全体の決まり（非機能の値・作らない物・目標）を出す。採らない決まりは、決まる物の表と分ける', () => {
  const { text } = sheetOf();
  assert.match(text, /^\| 権限の扱い \| NF-07 \| 部門長は自分の部門だけを見られる \| 依頼の言葉から（AI がまとめた文） \|$/m);
  assert.match(text, /^\| 量の扱い \| NF-01 \| 月に 10 件 \| AI の案（確かめていない） \|$/m);
  assert.match(text, /^作らない物: 売上予測、予算との比較（次の版で考える）$/m);
  assert.match(text, /^\| 売上の訂正の誤りを無くす \| G-01 \| 誤りの月の件数 \| 依頼の言葉から（AI がまとめた文） \|$/m);
  assert.match(text, /^## この承認で決まること（要求 1 件・業務の決まり 3 件）$/m);
  assert.match(text, /^採らないと決めた決まり（1 件。作りません）: 差し戻せる〔BR-04〕$/m);
});

test('出どころに本人の答えと書いただけの行は、本人の答えと言わない', () => {
  const lying = { rules: [['誤りは直す', 'BR-05', `AI の提案（画面の言葉 ${SHA} ほかに気づいたこと）`, '合意']] };
  const { judged, text } = sheetOf(lying);
  assert.equal(judged.blockers.canApprove, false);
  assert.doesNotMatch(text, /誤りは直す \| BR-05 \| [^|]*の答え/);
});

test('まだ承認できない間: 受入条件の中身と製品全体の決まりは出さず、後で出す事を言う（答える前の人に AI の案を見せない）', () => {
  const { judged, text } = sheetOf({ issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長', link: 'BR-03' })] });
  assert.equal(judged.blockers.canApprove, false);
  assert.doesNotMatch(text, /理由が空なら登録できない|部門長は自分の部門だけ|月に 10 件|作らない物: /);
  assert.match(text, /製品全体の決まり（[^）]*）と、受入条件の中身は、承認できるようになった時に、ここに出します。/);
});

test('1 つの答えから作った行は、書いた全文を 1 回だけ出して、行の ID をまとめる', () => {
  const { text } = sheetOf();
  const section = text.slice(text.indexOf(`### ${views.OWN_WORDS_LABEL}`)).split('\n### ')[1] ?? '';
  const rows = text.split('\n').filter(line => line.includes(SAID.slice(0, -1)));
  assert.equal(rows.length, 1, section);
  assert.match(rows[0], /\| 経理課長 \| ほかに気づいたこと \| BR-01、BR-02 \|$/);
});

test('業務の決まりの「説明」の列は、AI の説明と分かる形で決まりの横に出る', () => {
  const base = files();
  base['02-全体に関わること.md'] = base['02-全体に関わること.md'].replace('| 決まり | ID | 要求 | 出どころ | 状態 | 未決 |\n|---|', '| 決まり | ID | 要求 | 出どころ | 状態 | 未決 | 説明 |\n|---|---|')
    .replace(/^(\| 承認は課長だけ .*)$/m, '$1 休みの時は部長（BR-02） |').replace(/^(\| (?:訂正には理由|締めた月|差し戻せる).*)$/gm, '$1 — |');
  const judged = judge(base);
  const text = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  assert.match(text, /^\| 承認は課長だけ（AI の説明: 休みの時は部長（BR-02）） \| BR-03 \| 依頼の言葉から（AI がまとめた文）。説明は AI の読み方で、誰も確かめていない \|/m);
  assert.doesNotMatch(text, /AI の説明: —/, '説明の無い行には出さない');
});

test('承認を求める文: 承認できて、まだ承認していないまとまりがある時だけ出す。止めない確かめだけが画面に残る時も出し、残っている画面を添える', () => {
  const absolute = path => `/案件/${path}`;
  const guide = { answerPages: [{ open: false, preparing: false }], held: [], approvals: [{ unit: '訂正', html: '承認の1枚-訂正.html', canApprove: true, path: '10-訂正.md' }] };
  const told = approvalRequestMessages(guide, absolute);
  assert.match(told.tell, /^要件を承認できる状態になりました。次のファイルをブラウザーで開いて、上から読んでください: \/案件\/承認の1枚-訂正\.html\n/);
  assert.match(told.next, /AI が先に上から読む/);
  assert.match(told.next, /直した行がある時は、tell の後ろに、行の ID と前の文・後の文を 1 行ずつ並べる/);
  assert.ok(!told.tell.includes('図（') && approvalRequestMessages(guide, absolute, { figures: '画面の移り変わり' }).tell.includes('\n図（画面の移り変わり）も、同じファイルの「絵」の所にあります。\n'));
  assert.deepEqual(approvalRequestMessages(guide, absolute, { approved: new Set(['10-訂正.md']) }), {}, '承認済み');
  assert.deepEqual(approvalRequestMessages({ ...guide, approvals: [{ ...guide.approvals[0], canApprove: false }] }, absolute), {}, 'まだ承認できない');
  const optional = approvalRequestMessages({ ...guide, answerPages: [{ answerer: '経理課長', page: '回答-経理課長.html', open: true, preparing: false }, { answerer: '依頼した人', page: '回答-依頼した人.html', open: false, preparing: false }] }, absolute);
  assert.match(optional.tell, /\n承認を止めない確かめが、経理課長の回答の画面に残っています（答えなくても承認できます。.*）: \/案件\/回答-経理課長\.html\n/);
  assert.ok(!told.tell.includes('承認を止めない確かめ'));
  const blocked = { ...guide, answerPages: [{ answerer: '経理課長', page: '回答-経理課長.html', open: true, preparing: false }], approvals: [...guide.approvals, { unit: '推移', html: '承認の1枚-推移.html', canApprove: false, path: '11-推移.md' }] };
  assert.deepEqual(approvalRequestMessages(blocked, absolute), {}, 'まだ承認できないまとまりの答えが残る時は、先に答えをもらう');
  assert.match(approvalRequestMessages({ ...blocked, answerPages: [] }, absolute).tell, /承認の1枚-訂正\.html/);
  assert.deepEqual(approvalRequestMessages(blocked, absolute, { approved: new Set(['11-推移.md']) }), {}, '承認済みのまとまりに後から止めができた時も、残った答えを「止めない確かめ」と言わない');
  assert.match(told.next, /直してほしいと返事が来た時は、言われた所だけを直し/);
  assert.deepEqual(approvalRequestMessages({ ...guide, held: [{ answerer: '依頼した人' }] }, absolute), {}, '準備中');
  const two = approvalRequestMessages({ ...guide, approvals: [...guide.approvals, { unit: '推移', html: '承認の1枚-推移.html', canApprove: true, path: '11-推移.md' }] }, absolute).tell.split('\n');
  assert.deepEqual(two.slice(1, 3), ['- 訂正: /案件/承認の1枚-訂正.html', '- 推移: /案件/承認の1枚-推移.html']);
});

test('承認を求める文: 頼んでも道具が記録を断るまとまりは、人に頼まず、AI が先に済ませる事を出す。ほかのまとまりは頼む', () => {
  const absolute = path => `/案件/${path}`;
  const sheet = (unit, path) => ({ unit, html: `承認の1枚-${unit}.html`, canApprove: true, path });
  const guide = { answerPages: [{ answerer: '経理課長', page: '回答-経理課長.html', open: true, preparing: false }], held: [], approvals: [sheet('訂正', '10-訂正.md')] };
  const problems = [{ id: '20261230-訂正', path: '10-訂正.md', message: '大事な問いが 1 件、答えの無いまま開いています: Q-06。\n次の手（AI が調べる問い: Q-06）: 資料を調べる。' }];
  const only = approvalRequestMessages(guide, absolute, { problems, tier: 2 });
  assert.equal(only.tell, undefined, '人には何も頼まない');
  assert.match(only.next, /^次のまとまりの承認は、まだ人に頼まない（今頼むと、人が承認の言葉を書いた後に、道具が記録を断る）: 訂正。先に次を済ませる。\n訂正（依頼 20261230-訂正）: 大事な問いが 1 件[\s\S]*Q-06[\s\S]*requirements views --tier 2 --write を打ち直す/);
  assert.doesNotMatch(only.next, /承認の 1 枚を人に渡す前に/);
  const both = approvalRequestMessages({ ...guide, approvals: [...guide.approvals, sheet('推移', '11-推移.md')] }, absolute, { problems, tier: 2 });
  assert.ok(both.tell.includes('承認の1枚-推移.html') && !both.tell.includes('承認の1枚-訂正.html'), both.tell);
  assert.match(both.next, /^次のまとまりの承認は、まだ人に頼まない[^\n]*: 訂正。[\s\S]*\n承認の 1 枚を人に渡す前に、AI が先に上から読む。/);
  assert.match(approvalRequestMessages(guide, absolute, { problems, approved: new Set(['10-訂正.md']) }).next ?? 'なし', /^なし$/, '承認済みのまとまりの物は出さない');
  assert.match(approvalRequestMessages(guide, absolute, { problems: [{ ...problems[0], path: '99-別.md' }] }).tell, /承認の1枚-訂正/, 'ほかのまとまりの物では止めない');
});

test('承認済みのまとまりは、依頼の記録の承認か状態から読む。読めない記録は承認済みと数えない', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'approved-units-'));
  try {
    assert.deepEqual([...await approvedUnitPaths(root)], [], '依頼の記録が無い案件');
    const put = async (id, text) => { await mkdir(join(root, 'docs/product/intake', id), { recursive: true }); await writeFile(join(root, 'docs/product/intake', id, 'intake.json'), text, 'utf8'); };
    const unit = name => ({ artifacts: { requirementPath: `docs/product/requirements/${name}` } });
    await put('a', JSON.stringify({ ...unit('10-訂正.md'), approval: { decision: 'approved' } }));
    await put('b', JSON.stringify({ ...unit('11-推移.md'), status: 'accepted' }));
    await put('c', JSON.stringify({ ...unit('12-権限.md'), status: 'draft' }));
    await put('d', '{');
    assert.deepEqual([...await approvedUnitPaths(root)].sort(), ['10-訂正.md', '11-推移.md']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('AI の説明を足した行は、本人の答え・本人が ○ の行でも、説明は誰も確かめていないと出す。値の無い行の元は言わない。目標の AI の案は、件数で言う', () => {
  const base = files();
  base['02-全体に関わること.md'] = base['02-全体に関わること.md'].replace('| 決まり | ID | 要求 | 出どころ | 状態 | 未決 |\n|---|', '| 決まり | ID | 要求 | 出どころ | 状態 | 未決 | 説明 |\n|---|---|')
    .replace(/^(\| 訂正には理由.*)$/m, '$1 「必ず」は目安と読む |').replace(/^(\| (?:承認は課長|締めた月|差し戻せる).*)$/gm, '$1 — |');
  const judged = judge(base);
  const text = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  assert.match(text, /^\| 訂正には理由を必ず書く（AI の説明: 「必ず」は目安と読む） \| BR-01 \| 経理課長の答え。説明は AI の読み方で、誰も確かめていない \|/m);
  assert.match(text, /^\| 締めた月の訂正は翌月に入れる \| BR-02 \| 経理課長の答え \|/m);
  const goals = files();
  goals['00-製品.md'] = goals['00-製品.md'].replace(/^(\| [^\n]*G-01[^\n]*)$/m, line => line.replace(/\| 依頼 \|/, '| AI の提案 |'));
  assert.notEqual(goals['00-製品.md'], files()['00-製品.md']);
  const asked = judge(goals);
  const sheet = views.renderRequirementViews(asked.sources, asked.options).get('承認の1枚-訂正.md');
  assert.match(sheet, /^- 目標のうち AI の案: 1 件（回答の画面では聞いていません。/m);
  assert.doesNotMatch(text, /目標のうち AI の案/);
});
