// 新しく聞く人: 道具が展開した組（印のある組）で、答える人の表に、依頼した人の知らない名前が足された時は、
// 「その人に聞いてよいか」を依頼した人に聞く未決の行が要る。行は、ふつうの未決として承認を止める。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as checks from '../tools/lib/requirements-checks.mjs';
import * as weight from '../tools/lib/requirements-weight.mjs';
import { baseFiles, importSection, issueRow, judge, pageOf, withSections } from './helpers/requirements-answer-set.mjs';

const CODE = 'new-answerer-unasked';
const MARK = '（新しく聞く人）';
const SHA = 'aaaaaaaaaaaa';
const SHA2 = 'bbbbbbbbbbbb';
const PEOPLE = [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '—']];
const NEW = ['経理部長', '決める人', '—'];
const ASK_TITLE = name => `「${name}」に聞いてよいですか（答える人の表に足された名前）${MARK}`;
const askRow = ({ id = 'ISS-09', name = '経理部長', answerer = '依頼した人', approval = '止める（全部）', status = '未決' } = {}) =>
  issueRow({ id, title: ASK_TITLE(name), approval, answerer, candidates: 'A: 聞いてよい B: 別の人に聞く', status });
const BASE = issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理部長' });
const set = ({ people = [...PEOPLE, NEW], issues = [BASE], sections = [] } = {}) => withSections(baseFiles({ answerers: people, issues }), sections);
// 印のある組。経理課長は、展開が依頼の記録に書いた名前（骨子の 1 枚で依頼した人が選んだ人）。
const SEEN = { provenance: true, known: ['経理課長'] };
const found = judged => judged.imports.errors.filter(entry => entry.code === CODE);
const parseOf = files => judge(files, SEEN).model;
const guide = judged => (checks.reflectGuide ? checks.reflectGuide(judged.model, judged.imports.verified) : []);

test('印の定数は、ほかの道具の印と同じ所にあり、画面では隠す', () => {
  assert.equal(weight.NEW_ANSWERER_MARK, MARK);
  assert.equal(weight.shownQuestionTitle(ASK_TITLE('経理部長')), '「経理部長」に聞いてよいですか（答える人の表に足された名前）');
  const page = pageOf(judge(set({ issues: [BASE, askRow()] }), SEEN), '依頼した人');
  assert.ok(page.data.qs.some(question => question.text === '「経理部長」に聞いてよいですか（答える人の表に足された名前）'), page.data.qs.map(question => question.text).join('／'));
});

test('印のある組で、答える人の表に知らない名前があり、その人を聞く未決の行が無い時は、点検が失敗し、足す行を 1 行そのまま貼れる形で示す。貼ると失敗が消え、その未決が承認を止める', () => {
  const before = judge(set(), SEEN);
  assert.equal(found(before).length, 1, JSON.stringify(before.imports.errors.map(entry => entry.code)));
  const detail = found(before)[0].detail;
  const row = /^\| 「経理部長」に聞いてよいですか.*\|$/m.exec(detail)?.[0];
  assert.ok(row, detail);
  assert.ok(row.includes(MARK) && row.includes('聞いてよい') && row.includes('別の人に聞く') && row.includes('| 依頼した人 |'), row);
  const after = judge(set({ issues: [BASE, row] }), SEEN);
  assert.deepEqual(found(after), []);
  const added = after.model.issues.find(issue => issue.title.endsWith(MARK));
  assert.equal(added.approval.stops, true);
  assert.equal(added.answerer.name, '依頼した人');
  assert.equal(after.blockers.canApprove, false, '開いた未決が、今ある仕組みで承認を止める');
});

test('印の無い組（前の版の記録・2 人目を人が足した案件）では何も変わらない。展開が書いた名前・依頼した人自身が「ほかの人に聞く」に書いた名前は、知っている名前', () => {
  assert.deepEqual(found(judge(set())), [], '印が無い');
  assert.deepEqual(found(judge(set(), { known: ['経理部長'] })), [], '印が無ければ、名前の一覧があっても見ない');
  assert.deepEqual(found(judge(set(), { provenance: true, known: ['経理課長', '経理部長'] })), [], '展開が書いた名前');
  assert.deepEqual(found(judge(set({ people: PEOPLE, issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長' })] }), { provenance: true, known: ['経理課長'] })), []);
  assert.equal(found(judge(set({ people: PEOPLE, issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長' })] }), { provenance: true, known: [] })).length, 1, '一覧に無い 2 人目');
  const own = importSection('依頼した人', SHA, [['月末の締めはいつですか', 'ISS-02', checks.askAnswer('経理部長')]]);
  const asked = set({ issues: [BASE, issueRow({ id: 'ISS-02', title: '月末の締めはいつですか', answerer: '経理部長' })], sections: [own] });
  const judged = judge(asked, SEEN);
  assert.deepEqual(found(judged), [], '依頼した人自身が書いた名前');
  assert.deepEqual(guide(judged).filter(item => item.table === '未決の一覧' && String(item.text).includes(MARK)), [], '案内も足さない（回数を増やさない）');
  // 節を手で足しただけ（照合の通らない書き出し）の名前は、知っている名前にしない。
  assert.equal(found(judge(asked, { ...SEEN, recordFrom: set({ issues: [BASE] }) })).length, 1);
});

test('題だけを書き換えて別の人の問いに見せる形・答える人が依頼した人でない行・承認を止めない行は通さない', () => {
  const other = ['営業部長', '決める人', '—'];
  const swapped = judge(set({ people: [...PEOPLE, other], issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '営業部長' }), askRow({ name: '経理部長' })] }), SEEN);
  assert.equal(found(swapped).length, 1);
  assert.match(found(swapped)[0].detail, /営業部長/);
  assert.equal(found(judge(set({ issues: [BASE, askRow({ answerer: '経理課長' })] }), { provenance: true, known: ['経理課長'] })).length, 1, '答える人が依頼した人でない');
  assert.equal(found(judge(set({ issues: [BASE, askRow({ approval: '止めない' })] }), SEEN)).length, 1, '承認を止めない');
});

test('行を閉じてよいのは、依頼した人の、照合の通った画面の答え「聞いてよい」がある時だけ。「別の人に聞く」の時は、その人を答える人にしている未決を依頼した人に戻す案内が出る', () => {
  const closed = askRow({ status: '決定（聞いてよい）' });
  assert.equal(found(judge(set({ issues: [BASE, closed] }), SEEN)).length, 1, 'AI が画面の答え無しで閉じた');
  const yes = importSection('依頼した人', SHA, [[ASK_TITLE('経理部長'), 'ISS-09', 'A: 聞いてよい', 'A']]);
  assert.deepEqual(found(judge(set({ issues: [BASE, closed], sections: [yes] }), SEEN)), []);
  // ほかの人が答えた「聞いてよい」は数えない。
  const byOther = importSection('経理課長', SHA, [[ASK_TITLE('経理部長'), 'ISS-09', 'A: 聞いてよい', 'A']]);
  assert.equal(found(judge(set({ issues: [BASE, closed], sections: [byOther] }), { provenance: true, known: ['経理課長'] })).length, 1);
  const NO = 'B: 別の人に聞く（誰に聞くかを下に書く）';
  const no = importSection('依頼した人', SHA2, [[ASK_TITLE('経理部長'), 'ISS-09', `${NO}。補足: 依頼した人`, 'B']]);
  const refused = judge(set({ issues: [BASE, askRow({ status: '決定（別の人に聞く）' })], sections: [no] }), SEEN);
  assert.equal(found(refused).length, 1, '「別の人に聞く」なのに、その人が表に残っている');
  const back = guide(refused).filter(item => item.kind === 'ask' && item.question === 'ISS-01');
  assert.deepEqual(back.map(item => [item.row, item.column, item.text, item.removePerson, item.addPerson, item.answerer]), [['ISS-01', '答える人', '依頼した人', '経理部長', null, '依頼した人']], '依頼した人の名前を書いた時は、元の問いが依頼した人に戻る');
});

test('「別の人に聞く（誰に聞くかを下に書く）」に書いた名前が、元の問いの答える人になる。依頼した人が自分で書いた名前なので、もう一度「聞いてよいか」は聞かず、その人の画面を作る。空の文・2 人以上の名前は結ばない', () => {
  const NO = 'B: 別の人に聞く（誰に聞くかを下に書く）';
  const section = (note, sha = SHA2) => importSection('依頼した人', sha, [[ASK_TITLE('経理部長'), 'ISS-09', note === null ? NO : `${NO}。補足: ${note}`, 'B']]);
  assert.match(checks.newAnswererRow(parseOf(set()), '経理部長', '答える人の表に足された名前'), /\| A: 聞いてよい B: 別の人に聞く（誰に聞くかを下に書く） \|/, '候補の文');
  // 表に無い人の名前を書いた: 案内は、外す人・足す人・元の問いの答える人を欄で持つ。
  const named = judge(set({ issues: [BASE, askRow()], sections: [section('総務の鈴木さん')] }), SEEN);
  const moved = guide(named).filter(item => item.kind === 'ask' && item.question === 'ISS-01');
  assert.deepEqual(moved.map(item => [item.row, item.column, item.text, item.removePerson, item.addPerson, item.answerer]), [['ISS-01', '答える人', '総務の鈴木さん', '経理部長', '総務の鈴木さん', '総務の鈴木さん']]);
  // 写した後: 鈴木さんは、依頼した人の知っている人（聞いてよいかの行は要らない・待たない）。
  const SUZUKI = ['総務の鈴木さん', '決める人', '—'];
  const after = judge(set({ people: [...PEOPLE, SUZUKI], issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '総務の鈴木さん' }), askRow({ status: '決定（別の人に聞く）' })], sections: [section('総務の鈴木さん')] }), SEEN);
  assert.deepEqual(found(after), []);
  assert.deepEqual(checks.waitingAnswerers(after.model, after.imports.verified), []);
  assert.ok(pageOf(after, '総務の鈴木さん').data.qs.some(question => question.id === 'ISS-01'), '書いた人の画面に、元の問いが出る');
  // 表に居る人（経理課長）の名前を書いた: 足す人は無い。
  const known = guide(judge(set({ issues: [BASE, askRow()], sections: [section('経理課長')] }), SEEN)).filter(item => item.kind === 'ask' && item.question === 'ISS-01');
  assert.deepEqual(known.map(item => [item.text, item.removePerson, item.addPerson, item.answerer]), [['経理課長', '経理部長', null, '経理課長']]);
  // 空の文: 答えた事に数えない（元の問いを動かす案内を出さない。閉じてあれば、聞き直す）。
  const empty = judge(set({ issues: [BASE, askRow({ status: '決定（別の人に聞く）' })], sections: [section(null)] }), SEEN);
  assert.deepEqual(guide(empty).filter(item => item.kind === 'ask' && item.question === 'ISS-01'), []);
  assert.match(found(empty).map(entry => entry.detail).join('\n'), /誰に聞くかが書かれていない/);
  // 2 人以上: 結ばずに、1 人だけ書いてもらう。
  // 名前の中の「と」は、2 人をつなぐ字と読まない。
  for (const name of ['総務のさとうさん', 'やまもとさん', '品質管理部のごとうさん']) {
    const one = guide(judge(set({ issues: [BASE, askRow()], sections: [section(name)] }), SEEN)).filter(item => item.kind === 'ask' && item.question === 'ISS-01');
    assert.deepEqual(one.map(item => [item.text, item.answerer]), [[name, name]], name);
  }
  for (const note of ['総務の鈴木さん、経理の田中さん', '総務の鈴木さんと経理の田中さん', '総務の鈴木さんとさとうさん', '鈴木と田中']) {
    const many = judge(set({ issues: [BASE, askRow({ status: '決定（別の人に聞く）' })], sections: [section(note)] }), SEEN);
    assert.deepEqual(guide(many).filter(item => item.kind === 'ask' && item.question === 'ISS-01'), [], note);
    assert.match(found(many).map(entry => entry.detail).join('\n'), /1 人だけ書いてください/, note);
    assert.match(guide(many).filter(item => item.question === 'ISS-09').map(item => item.todo).join('\n'), /1 人だけ書いてください/, note);
  }
});

test('「聞いてよい」と数えるのは、その人の名前を聞いた画面で、候補の「聞いてよい」を選んだ答えだけ。前の人への答えを、題の名前だけ書き換えて使い回せない', () => {
  const other = ['営業部長', '決める人', '—'];
  const yes = importSection('依頼した人', SHA, [[ASK_TITLE('経理部長'), 'ISS-09', 'A: 聞いてよい', 'A']]);
  const renamed = judge(set({ people: [...PEOPLE, other], issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '営業部長' }), askRow({ name: '営業部長', status: '決定（聞いてよい）' })], sections: [yes] }), SEEN);
  assert.equal(found(renamed).length, 1, '経理部長への「聞いてよい」を、営業部長への答えと数えない');
  assert.match(found(renamed)[0].detail, /営業部長/);
  const closed = askRow({ status: '決定（聞いてよい）' });
  for (const text of ['聞いてよいとは言えない', 'まだ聞いてよいか分からない', '聞いてよいが、部長の確認の後にする']) {
    const free = importSection('依頼した人', SHA2, [[ASK_TITLE('経理部長'), 'ISS-09', text, '—']]);
    assert.equal(found(judge(set({ issues: [BASE, closed], sections: [free] }), SEEN)).length, 1, `「${text}」は、選んだ「聞いてよい」ではない`);
  }
  const noted = importSection('依頼した人', SHA2, [[ASK_TITLE('経理部長'), 'ISS-09', 'A: 聞いてよい。補足: 早めに声をかける', 'A']]);
  assert.deepEqual(found(judge(set({ issues: [BASE, closed], sections: [noted] }), SEEN)), [], '候補を選び、補足を書いた答えは数える');
});

test('ほかの人が「ほかの人に聞く」に書いた、表に無い名前には、その人を聞く未決の行を足す案内が reflect に出る', () => {
  const ask = importSection('経理課長', SHA, [['誰が承認しますか', 'ISS-01', checks.askAnswer('監査の佐藤さん')]]);
  const judged = judge(set({ people: PEOPLE, issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長' })], sections: [ask] }), { provenance: true, known: ['経理課長'] });
  const rows = guide(judged).filter(item => item.kind === 'ask' && item.table === '未決の一覧');
  assert.equal(rows.length, 1, JSON.stringify(guide(judged)));
  assert.match(rows[0].text, /^\| 「監査の佐藤さん」に聞いてよいですか（経理課長が「ほかの人に聞く」に書いた名前）（新しく聞く人） \|/);
  assert.equal(rows[0].row, null);
});

// ---- 読む口: 依頼の記録の名前の一覧を、展開の印と同じ形で渡す ----
const { mkdtemp, mkdir, rm, writeFile, realpath } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const views = await import('../tools/lib/requirements-views.mjs');

test('取り込みの記録を読む口は、依頼の記録の knownAnswerers の欄を信じない（名前は骨子の合意の受領証から組み直す）。印の無い案件（前の版の記録）では、何も足さない', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-new-answerer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'docs', 'product', 'requirements');
  await mkdir(dir, { recursive: true });
  const intake = async (name, value) => { await mkdir(join(root, 'docs', 'product', 'intake', name), { recursive: true }); await writeFile(join(root, 'docs', 'product', 'intake', name, 'intake.json'), JSON.stringify(value), 'utf8'); };
  await intake('a', { knownAnswerers: ['経理課長'] });
  assert.equal(await views.readAnswerImportRecordText(dir), null, '印が無ければ、今までどおり');
  await intake('b', { heavyProvenance: true, knownAnswerers: ['情報システムの田中さん', '経理課長'] });
  await intake('c', { title: '一覧の無い依頼の記録' });
  const record = JSON.parse(await views.readAnswerImportRecordText(dir));
  assert.equal(record.heavyProvenance, true);
  assert.deepEqual(record.knownAnswerers, [], '受領証の無い依頼の、記録の欄の名前は数えない');
});

test('聞いてよいかの答えを待っている人には、回答の画面（HTML・md）を作らない。一覧に待ちの知らせを出し、「どの画面にも出ていない」と失敗にしない。「聞いてよい」の後に作り、「別の人に聞く」では作らない', () => {
  const render = (files, options = SEEN) => { const judged = judge(files, options); return { judged, built: views.renderRequirementViews(judged.sources, judged.options) }; };
  const names = built => [...built.keys()].filter(name => /^回答(用紙)?-/.test(name)).sort();
  // 未決が開いている間（依頼した人の答えを待っている）。
  const open = render(set({ issues: [BASE, askRow()] }));
  assert.deepEqual(names(open.built), ['回答-依頼した人.html', '回答-経理課長.html', '回答用紙-依頼した人.md', '回答用紙-経理課長.md'], '経理部長の画面は無い');
  assert.equal(pageOf(open.judged, '経理部長'), null, '画面のデータも作らない（書き出しを取り込めない）');
  assert.deepEqual(checks.waitingAnswerers(open.judged.model, open.judged.imports.verified), ['経理部長']);
  const record = JSON.parse(open.built.get('作った記録.json'));
  assert.deepEqual(record.answerSheets.map(sheet => sheet.answerer).sort(), ['依頼した人', '経理課長']);
  const unseen = views.unseenStoppingRows(open.judged.sources, open.judged.options);
  assert.deepEqual(unseen.filter(entry => entry.id === 'ISS-01'), [], '待っている人への問いは、行き詰まりでなく待ち');
  assert.equal(checks.waitingAnswererLine(open.judged.model, '経理部長'), '「経理部長」の画面は、依頼した人が「聞いてよい」と答えた後に作ります');
  // 「聞いてよい」の後は作る。
  const yes = importSection('依頼した人', SHA, [[ASK_TITLE('経理部長'), 'ISS-09', 'A: 聞いてよい', 'A']]);
  const allowed = render(set({ issues: [BASE, askRow({ status: '決定（聞いてよい）' })], sections: [yes] }));
  assert.ok(names(allowed.built).includes('回答-経理部長.html') && names(allowed.built).includes('回答用紙-経理部長.md'));
  assert.deepEqual(checks.waitingAnswerers(allowed.judged.model, allowed.judged.imports.verified), []);
  // 「別の人に聞く」では作らない。
  const no = importSection('依頼した人', SHA2, [[ASK_TITLE('経理部長'), 'ISS-09', 'B: 別の人に聞く', 'B']]);
  const refused = render(set({ issues: [BASE, askRow({ status: '決定（別の人に聞く）' })], sections: [no] }));
  assert.ok(!names(refused.built).some(name => name.includes('経理部長')));
  // 印の無い組・展開が書いた名前では、今までどおり作る。
  assert.ok(names(render(set({ issues: [BASE] }), {}).built).includes('回答-経理部長.html'));
  assert.ok(names(render(set({ issues: [BASE] }), { provenance: true, known: ['経理課長', '経理部長'] }).built).includes('回答-経理部長.html'));
});

test('待つ事になった人の、前に作った回答の画面のファイルは、表示の作り直しで消える。出力の next に待ちの文が出て、その人の書き出しの取り込みは、理由を言って断る', async t => {
  const { ANSWER_EXPORT_FORMAT, importAnswerExport, isImportRefused } = await import('../tools/lib/requirements-import.mjs');
  const { readRequirementSources } = await import('../tools/lib/requirements-model.mjs');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-new-answerer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'docs', 'product', 'requirements');
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(set({ issues: [BASE, askRow()] }))) await writeFile(join(dir, name), text, 'utf8');
  // 依頼の記録（印つき）と、取り込みの記録の印と、骨子の合意の受領証（誰に確かめるかで選んだ人）。
  const { briefReceiptPath, briefVersion } = await import('../tools/lib/intake-brief.mjs');
  const manifest = { id: 'a', sessionId: '20261230-000001-a', title: '売上の訂正', summary: '売上の訂正のアプリ', brief: {}, heavyProvenance: true };
  await mkdir(join(root, 'docs', 'product', 'intake', 'a'), { recursive: true });
  await writeFile(join(root, 'docs', 'product', 'intake', 'a', 'intake.json'), JSON.stringify(manifest), 'utf8');
  await views.writeExpandMark(join(dir, '取り込みの記録.json'), 'a');
  const intake = async known => {
    await mkdir(join(root, 'work', 'approvals', manifest.sessionId), { recursive: true });
    await writeFile(join(root, briefReceiptPath(manifest.sessionId)), JSON.stringify({ schemaVersion: 1, gate: 'brief', decision: 'approved', sessionId: manifest.sessionId, intakeId: 'a', briefVersion: briefVersion(manifest),
      route: { via: 'chat' }, briefSheet: { askTo: known.map(who => ({ who, kind: 'named' })) } }), 'utf8');
  };
  // 前: 経理部長は依頼した人の知っている人で、画面がある。その画面の書き出しを作っておく。
  await intake(['経理課長', '経理部長']);
  const first = await views.writeRequirementViews(dir, { tier: 2 });
  assert.ok(first.written.includes('回答-経理部長.html') && first.written.includes('回答用紙-経理部長.md'));
  const rendered = views.renderRequirementViews(await readRequirementSources(dir), { tier: 2, answerImportRecord: await views.readAnswerImportRecordText(dir) });
  const sheet = JSON.parse(rendered.get(views.VIEW_RECORD_NAME)).answerSheets.find(entry => entry.answerer === '経理部長');
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(rendered.get(sheet.page))[1]);
  const exported = {
    format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: '2026-12-06T00:00:00.000Z',
    questions: data.qs.map(question => ({ id: question.id, n: question.n, heavy: question.heavy, who: '', firstChoice: null, sawAi: false, changedAfterAi: false, choice: 'free', text: '試験の答え' })),
    marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: '○', note: '' })),
    figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })), figureNote: '', walks: [], walkNote: '', other: '',
    counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [], ...(data.prints ? { prints: data.prints } : {}),
  };
  assert.ok(exported.questions.some(question => question.id === 'ISS-01'), '書き出しに、その人への問いの答えがある');
  // 後: 経理部長は、依頼した人の知らない名前（聞いてよいかの答えを待つ）。
  await intake(['経理課長']);
  const second = await views.writeRequirementViews(dir, { tier: 2 });
  assert.deepEqual(second.removed.filter(name => name.includes('経理部長')).sort(), ['回答-経理部長.html', '回答用紙-経理部長.md']);
  assert.ok(!second.written.some(name => name.includes('経理部長')));
  const line = '「経理部長」の画面は、依頼した人が「聞いてよい」と答えた後に作ります';
  assert.deepEqual(second.guide.waiting, [line]);
  assert.ok(views.figureGuideMessages(second.guide, name => name).next.includes(`${line}（この人の回答の画面を、手で作らない・渡さない）。`));
  assert.equal(views.figureGuideMessages(first.guide, name => name).next?.includes('聞いてよい') ?? false, false, '待っている人が居なければ出さない');
  const path = join(root, 'export.json');
  await writeFile(path, JSON.stringify(exported), 'utf8');
  const refused = await importAnswerExport(root, { file: path, tier: 2 }).then(() => null, error => (isImportRefused(error) ? error.message : Promise.reject(error)));
  assert.match(refused ?? '', /「経理部長」の画面は、依頼した人が「聞いてよい」と答えた後に作ります。それまで、この人の書き出しは答えに数えません。/);
  assert.ok(!(await readRequirementSources(dir)).find(source => source.path === '01-回答の記録.md').text.includes('画面からの取り込み'), '回答の記録に何も足さない');
});
