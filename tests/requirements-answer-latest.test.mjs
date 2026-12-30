// 答え直しの決まり: 同じ問い（同じ題）への、同じ人の答えは、最も後の物だけが答え。前の答えで、行の ○・閉じた重い問い・承認を通さない。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as checks from '../tools/lib/requirements-checks.mjs';
import * as views from '../tools/lib/requirements-views.mjs';
import { baseFiles, importSection, issueRow, judge, nfId, withSections } from './helpers/requirements-answer-set.mjs';

const HEAVY = ['権限', '機密と出力', '監査・法規', '保持と削除', '費用', '配備先と実行の権限'];
const title = aspect => `非機能の観点「${aspect}」: ${aspect}はどうしますか（非機能の観点）`;
const first = aspect => `${aspect}の決まりは無い`;
const idOf = aspect => `ISS-0${1 + HEAVY.indexOf(aspect)}`;
const A = '監査・法規', SHA1 = 'eeeeeeeeeeee', SHA2 = 'ffffffffffff';
const issueOf = (aspect, status = `決定（${first(aspect)}）`) => issueRow({ id: idOf(aspect), title: title(aspect), answerer: '経理課長', candidates: `A: ${first(aspect)} B: 7 年残す`, status, link: nfId(aspect) });
const aspectOf = (aspect, value = first(aspect), sha = SHA1, status = '合意') => ({ value, answerer: '経理課長', source: `画面の答え ${sha} ${idOf(aspect)}`, status, issue: idOf(aspect) });
const s1 = importSection('経理課長', SHA1, HEAVY.map(aspect => [title(aspect), idOf(aspect), `A: ${first(aspect)}`, 'A']));
const again = (text, label = '—', person = '経理課長') => importSection(person, SHA2, [[title(A), idOf(A), text, label]]);
const LATER = { decided: ['B: 7 年残す', 'B'], unknown: ['分からない'], no: ['分からない。決まらないまま作り始めるのはよくない（先に決めたい）'], ask: ['分からない（ほかの人に聞く: 経理部長）'], free: ['10 年は残す決まりがある'] };
const build = ({ sections, issues = HEAVY.map(aspect => issueOf(aspect)), aspects = Object.fromEntries(HEAVY.map(aspect => [aspect, aspectOf(aspect)])), marked = true, link = false }) => {
  const judged = judge(withSections(baseFiles({ aspects, issues }), sections), { link, ...(marked ? { provenance: true, known: ['経理課長'] } : {}) });
  const result = checks.checkRequirements({ files: judged.sources, model: judged.model, tier: 2, answerImportRecord: judged.recordText });
  const sheet = views.renderRequirementViews(judged.sources, judged.options).get('承認の1枚-訂正.md');
  return { judged, codes: [...judged.imports.errors, ...result.errors].map(error => `${error.code}:${error.id ?? ''}`).sort(), can: judged.blockers.canApprove, sheet: /承認できます。|まだ承認できません。/.exec(sheet)?.[0],
    text: sheet, guide: checks.reflectGuide(judged.model, judged.imports.verified) };
};

test('材料の確かめ: 1 回だけ答えた正直な形は、印のある組でも無い組でも承認できる', () => {
  for (const marked of [true, false]) {
    const honest = build({ sections: [s1], marked });
    assert.equal(honest.can, true, String(marked));
    assert.equal(honest.sheet, '承認できます。');
  }
});

test('同じ人が同じ問いに答え直すと、前の答えを値に入れた行は ○ と数えず、承認できない（後の答えが、決まった答え・分からない・よくない・ほかの人に聞く・書いた文のどれでも）', () => {
  const honest = build({ sections: [s1] });
  for (const [kind, [text, label]] of Object.entries(LATER)) {
    const got = build({ sections: [s1, again(text, label)] });
    assert.equal(got.can, false, kind);
    assert.equal(got.sheet, 'まだ承認できません。', kind);
    assert.notDeepEqual(got.codes, honest.codes, `${kind}: 点検も失敗にする`);
  }
});

test('後の答えが決まった答えの時: 案内は後の答えだけを出し、案内のとおりに値・出どころ・状態を写すと、失敗が消えて承認できる', () => {
  const got = build({ sections: [s1, again('B: 7 年残す', 'B')] });
  const heavy = got.guide.filter(item => item.kind === 'heavy-answer' && item.row === nfId(A));
  assert.deepEqual(heavy.map(item => [item.column, item.text, item.source]), [['値', '7 年残す', `画面の答え ${SHA2} ${idOf(A)}`]]);
  assert.ok(got.codes.some(code => code.startsWith('answer-not-reflected:') || code.startsWith('heavy-mark-not-from-screen:')), got.codes.join('、'));
  const fixed = build({ sections: [s1, again('B: 7 年残す', 'B')],
    issues: HEAVY.map(aspect => (aspect === A ? issueOf(A, '決定（7 年残す）') : issueOf(aspect))),
    aspects: Object.fromEntries(HEAVY.map(aspect => [aspect, aspect === A ? aspectOf(A, '7 年残す', SHA2) : aspectOf(aspect)])) });
  assert.equal(fixed.can, true, fixed.codes.join('、'));
  assert.equal(fixed.sheet, '承認できます。');
  assert.deepEqual(fixed.guide.filter(item => item.question === idOf(A)), []);
});

test('後の答えが決まっていない時: 閉じた問いを失敗にする。問いを開き直して値を空に戻すと、その失敗は消える（承認は、開いた問いが止める）', () => {
  for (const kind of ['unknown', 'no', 'ask']) {
    const got = build({ sections: [s1, again(LATER[kind][0])] });
    assert.ok(got.codes.includes(`heavy-answer-not-from-screen:${idOf(A)}`), `${kind}: ${got.codes.join('、')}`);
    const reopened = build({ sections: [s1, again(LATER[kind][0])],
      issues: HEAVY.map(aspect => (aspect === A ? issueOf(A, '未決') : issueOf(aspect))),
      aspects: Object.fromEntries(HEAVY.map(aspect => [aspect, aspect === A ? { value: '', answerer: '経理課長', source: 'AI の提案', status: '未決', issue: idOf(A) } : aspectOf(aspect)])) });
    assert.ok(!reopened.codes.includes(`heavy-answer-not-from-screen:${idOf(A)}`), kind);
    assert.equal(reopened.can, false, `${kind}: 開いた重い問いが承認を止める`);
  }
});

test('前の答えを残す時: 後の書き出しでその問いが未回答（答えが空）・別の人の答え・別の題への答え', () => {
  const blank = importSection('経理課長', SHA2, [[`${title(A)}（確かめていない）`, idOf(A), '—']]);
  assert.equal(build({ sections: [s1, blank] }).can, true, '未回答');
  const other = build({ sections: [s1, again('分からない', '—', '依頼した人')] });
  assert.equal(other.can, true, '別の人の答えは、その人の答えを終わらせない');
});

test('印の無い組（前の版で作った組）: 答え直しで点検の失敗を新しく増やさない。承認の時には止める', () => {
  const honest = build({ sections: [s1], marked: false });
  for (const [kind, [text, label]] of Object.entries(LATER)) {
    const got = build({ sections: [s1, again(text, label)], marked: false });
    assert.deepEqual(got.codes.filter(code => !code.startsWith('answer-not-reflected:')), honest.codes.filter(code => !code.startsWith('answer-not-reflected:')), `${kind}: 点検の失敗は前と同じ`);
    assert.equal(got.can, false, `${kind}: 承認は止める`);
    assert.equal(got.sheet, 'まだ承認できません。', kind);
  }
});

test('後回しの答えは、印の無い組でも、答えた時の題が今の題と同じ時だけ数える（題と結び先を別の重い問いに書き換えても、後回しとして通らない）', () => {
  const T1 = '7 年を過ぎた記録の消し方';
  const T2 = '非機能の観点「機密と出力」: このアプリのデータを、関係のない人に見られると困りますか（非機能の観点）';
  const YES = '分からない。決まらないまま作り始めてよい（いつまで: 使い始める前。決める人: 経理課長。それまでの扱い: 消さないで残す）';
  const row = (text, link) => `| ${text} | ISS-01 | 止めない | 戻せる | 経理課長 | 使い始める前 | 困る | A: 消す B: 残す | 経理課長 | 消さないで残す | 稼働の 1 か月前 | ${link} | 未決 |`;
  const section = importSection('経理課長', SHA1, [[T1, 'ISS-01', YES]]);
  const honest = withSections(baseFiles({ issues: [row(T1, 'NF-10')] }), [section]);
  const swapped = withSections(baseFiles({ issues: [row(T2, 'NF-08')] }), [section]);
  for (const options of [{}, { provenance: true, known: ['経理課長'] }]) {
    const kept = judge(honest, options);
    assert.deepEqual([...checks.screenDeferrals(kept.model, kept.imports.verified).keys()], ['ISS-01'], '正直な形は数える');
    const moved = judge(swapped, { recordFrom: honest, ...options });
    assert.deepEqual([...checks.screenDeferrals(moved.model, moved.imports.verified).keys()], [], '題を書き換えた問いの後回しには数えない');
    assert.equal(moved.blockers.canApprove, false);
  }
});

// ---- もう閉じた問いへの答え直し（取り込みが「食い違い」として残した物） ----
const late = (text, person = '経理課長') => importSection(person, SHA2, [[`食い違い（もう閉じた問いへの答え ${idOf(A)}）`, '—', text]]);
const placed = (text, { row = '—', reason = '—' } = {}) => `\n## 人が書いた文の行き先\n\n| 書き出し | 書いた所 | 文 | 入れた行 | 入れない理由 |\n|---|---|---|---|---|\n| ${SHA2} | 食い違い ${idOf(A)} | ${text} | ${row} | ${reason} |\n`;
const REASON = 'もう閉じた問いへの答えなので、入れない';
test('閉じた問いに、本人が後から違う答えを返した時: 入れない理由や、入れた行を書いても、承認できない。印のある組でも無い組でも', () => {
  for (const marked of [true, false]) {
    assert.equal(build({ sections: [s1], marked, link: true }).can, true, '材料の確かめ: 答え直しが無ければ承認できる');
    for (const words of ['B: 7 年残す', '10 年は残す決まりがある', '分からない。決まらないまま作り始めるのはよくない（先に決めたい）', '分からない（ほかの人に聞く: 経理部長）']) {
      for (const [how, sections] of Object.entries({ 何も書かない: [s1, late(words)], 入れない理由: [placed(words, { reason: REASON }), s1, late(words)], 入れた行: [placed(words, { row: nfId(A) }), s1, late(words)] })) {
        const got = build({ sections, marked, link: true });
        assert.equal(got.can, false, `${marked} ${how}: ${words}`);
        assert.equal(got.sheet, 'まだ承認できません。', `${marked} ${how}: ${words}`);
        const guide = got.guide.filter(item => item.kind === 'reopen');
        assert.deepEqual(guide.map(item => [item.row, item.column, item.text]), [[idOf(A), '状態', '未決']], how);
        assert.ok(guide[0].todo.includes(words), guide[0].todo);
        assert.ok(got.judged.blockers.unlinkedWords.some(row => row.detail.includes('入れない理由では片付けられない')), how);
      }
    }
  }
});

test('閉じた問いへの答え直しの後: 問いを開き直すと、その文の行き先は求めない（承認は開いた問いが止める）。本人がもう一度答えて写すと、承認できる', () => {
  const reopened = build({ sections: [s1, late('B: 7 年残す')], link: true, issues: HEAVY.map(aspect => (aspect === A ? issueOf(A, '未決') : issueOf(aspect))),
    aspects: Object.fromEntries(HEAVY.map(aspect => [aspect, aspect === A ? aspectOf(A, '—', SHA1, '提案') : aspectOf(aspect)])) });
  assert.deepEqual([reopened.can, reopened.judged.blockers.unlinkedWords, reopened.guide.filter(item => item.kind === 'reopen')], [false, [], []]);
  assert.ok(!reopened.codes.includes(`answer-not-reflected:${idOf(A)}`), `前の答えを、閉じろとは言わない: ${reopened.codes.join('、')}`);
  assert.ok(!reopened.guide.some(item => item.question === idOf(A) && String(item.text).includes(first(A))), '前の答えを写せとは言わない');
  const SHA3 = 'dddddddddddd';
  const settled = build({ sections: [s1, late('B: 7 年残す'), importSection('経理課長', SHA3, [[title(A), idOf(A), 'B: 7 年残す', 'B']])], link: true,
    issues: HEAVY.map(aspect => (aspect === A ? issueOf(A, '決定（7 年残す）') : issueOf(aspect))),
    aspects: Object.fromEntries(HEAVY.map(aspect => [aspect, aspect === A ? aspectOf(A, '7 年残す', SHA3) : aspectOf(aspect)])) });
  assert.equal(settled.can, true, settled.codes.join('、'));
});

test('答える人でない人の、閉じた問いへの答えは、入れない理由で結べる。理由は、書いた文・書いた人と並べて承認の 1 枚に全部出る', () => {
  const words = '税理士は 10 年と言っていました';
  const open = build({ sections: [s1, late(words, '依頼した人')], link: true });
  assert.equal(open.can, false, '行き先が無い間は承認できない');
  const got = build({ sections: [placed(words, { reason: '経理課長の答え（決まりは無い）で決めた' }), s1, late(words, '依頼した人')], link: true });
  assert.equal(got.can, true, got.codes.join('、'));
  assert.match(got.text, /### 決まりに入れなかった、人の言葉（1 件）/);
  assert.ok(got.text.split('\n').some(line => line.startsWith(`| ${words} | 依頼した人 |`) && line.includes('経理課長の答え（決まりは無い）で決めた')), got.text);
  assert.doesNotMatch(build({ sections: [s1], link: true }).text, /決まりに入れなかった、人の言葉/, '無い時は節を出さない');
});

// ---- 取り込みの節の並び（前後は並びで決まる） ----
test('取り込みの節の並びを入れ替えると、中身が同じでも点検の失敗になり、承認できない（後の答えを、前の答えにさせない）', () => {
  const options = { link: true, provenance: true, known: ['経理課長'] };
  const files = sections => withSections(baseFiles({ aspects: Object.fromEntries(HEAVY.map(aspect => [aspect, aspectOf(aspect)])), issues: HEAVY.map(aspect => issueOf(aspect)) }), sections);
  for (const [how, second] of Object.entries({ 開いた問いへの答え直し: again('B: 7 年残す', 'B'), 閉じた問いへの答え直し: late('B: 7 年残す') })) {
    const honest = files([s1, second]);
    assert.equal(judge(honest, options).imports.errors.filter(error => error.code === 'answer-import-changed').length, 0, `${how}: 取り込んだ順のまま`);
    const swapped = judge(files([second, s1]), { recordFrom: honest, ...options });
    const errors = swapped.imports.errors.filter(error => error.code === 'answer-import-changed');
    assert.equal(errors.length, 1, how);
    assert.match(errors[0].detail, /取り込んだ後に節の並びが変わった/, how);
    assert.match(views.renderRequirementViews(swapped.sources, swapped.options).get('承認の1枚-訂正.md'), /まだ承認できません。/, how);
  }
});

test('答え直して終わった、前の答えの本文は、行き先を求めない。補足に書いた文は、今までどおり求める', () => {
  const written = (sha, text) => importSection('経理課長', sha, [[title(A), idOf(A), text, '—']]);
  const linksOf = sections => { const got = judge(withSections(baseFiles({ issues: [issueOf(A, '未決')] }), sections), { link: true }); return checks.unlinkedHumanWords(got.model, got.imports.verified).map(entry => entry.sentence); };
  assert.deepEqual(linksOf([written(SHA1, '操作の記録は 5 年残します')]), ['操作の記録は 5 年残します'], '答え直す前');
  assert.deepEqual(linksOf([written(SHA1, '操作の記録は 5 年残します'), written(SHA2, '操作の記録は 7 年残します')]), ['操作の記録は 7 年残します']);
  assert.deepEqual(linksOf([importSection('経理課長', SHA1, [[title(A), idOf(A), `A: ${first(A)}。補足: 税理士にも見せます`, 'A']]), written(SHA2, '操作の記録は 7 年残します')]), ['税理士にも見せます', '操作の記録は 7 年残します']);
});

// ---- 言い換えて入れた文 ----
test('AI が「入れた行」の ID を書いたが、その行に文がそのまま入っていない文は、入れた行の文と並べて承認の 1 枚に出る。そのまま入っていれば出ない', () => {
  const words = 'ただし、締めた月の分はできません', PLACE = `${idOf(A)} の補足`;
  const section = importSection('経理課長', SHA1, HEAVY.map(aspect => [title(aspect), idOf(aspect), `A: ${first(aspect)}${aspect === A ? `。補足: ${words}` : ''}`, 'A']));
  const link = row => `\n## 人が書いた文の行き先\n\n| 書き出し | 書いた所 | 文 | 入れた行 | 入れない理由 |\n|---|---|---|---|---|\n| ${SHA1} | ${PLACE} | ${words} | ${row} | — |\n`;
  const other = build({ sections: [link('REQ-01'), section], link: true });
  assert.equal(other.can, true, other.codes.join('、'));
  assert.match(other.text, /### AI が言い換えて入れた、人の言葉（1 件）/);
  assert.ok(other.text.split('\n').some(line => line.startsWith(`| ${words} | 経理課長 | 要求 REQ-01 | 売上を訂正する |`)), other.text);
  const verbatim = build({ sections: [link(idOf(A)), section], link: true, issues: HEAVY.map(aspect => (aspect === A ? issueOf(A).replace('決まらないと作れない', words) : issueOf(aspect))) });
  assert.doesNotMatch(verbatim.text, /AI が言い換えて入れた/);
});

test('文を出どころの列に写しただけの行は、文がそのまま入った行と数えない（言い換えの一覧に出る）', () => {
  const words = 'ただし、締めた月の分はできません', PLACE = `${idOf(A)} の補足`;
  const section = importSection('経理課長', SHA1, HEAVY.map(aspect => [title(aspect), idOf(aspect), `A: ${first(aspect)}${aspect === A ? `。補足: ${words}` : ''}`, 'A']));
  const link = `\n## 人が書いた文の行き先\n\n| 書き出し | 書いた所 | 文 | 入れた行 | 入れない理由 |\n|---|---|---|---|---|\n| ${SHA1} | ${PLACE} | ${words} | BR-01 | — |\n`;
  const files = withSections(baseFiles({ rules: [['承認する', 'BR-01', words, '合意']] }), [link, section]);
  const { model, imports } = judge(files, { provenance: true, known: ['経理課長'], link: true });
  assert.equal(model.definitions['BR-01'].source, words);
  assert.deepEqual(checks.rewordedWords(model, imports.verified).map(row => [row.sentence, row.rows[0].id]), [[words, 'BR-01']]);
});

test('AI が問いの行だけに結んだ文は、問いごとに 1 行にまとめて、別の見出しで承認の 1 枚に出る', () => {
  const words = 'ただし、締めた月の分はできません', PLACE = `${idOf(A)} の補足`;
  const section = importSection('経理課長', SHA1, HEAVY.map(aspect => [title(aspect), idOf(aspect), `A: ${first(aspect)}${aspect === A ? `。補足: ${words}` : ''}`, 'A']));
  const link = `\n## 人が書いた文の行き先\n\n| 書き出し | 書いた所 | 文 | 入れた行 | 入れない理由 |\n|---|---|---|---|---|\n| ${SHA1} | ${PLACE} | ${words} | ${idOf(A)} | — |\n`;
  const { text } = build({ sections: [link, section], link: true });
  assert.match(text, /### 問いに結んだ、人の言葉（問い 1 件）/);
  assert.ok(text.split('\n').some(line => line.includes(`| ${idOf(A)} | ${words}（経理課長） |`)), text);
  assert.doesNotMatch(text, /AI が言い換えて入れた/);
});

// ---- 「片方は、使い始める前までに決める」の残りの行の関門 ----
test('残りの行の「決める人」を書き換えても、その人の答えでは、使い始める前の関門は外れない。答える人の決まった答えで外れる', async () => {
  const { INTAKE_ASPECT_QUESTIONS } = await import('../tools/lib/intake-issues.mjs');
  const K = '保持と削除', candidate = INTAKE_ASPECT_QUESTIONS[K].split.candidate, main = title(K);
  const mainIssue = issueRow({ id: 'ISS-01', title: main, answerer: '経理課長', candidates: `A: 消さない B: ${candidate}`, status: `決定（${candidate}）`, link: nfId(K) });
  const chose = importSection('経理課長', SHA1, [[main, 'ISS-01', `B: ${candidate}`, 'B']]);
  const model0 = judge(withSections(baseFiles({ issues: [mainIssue] }), [chose]), { provenance: true, known: ['経理課長'] }).model;
  const restOf = decider => checks.splitRestRow(model0, K, { answerer: '経理課長', decider });
  const answered = person => importSection(person, SHA2, [[checks.splitRestTitle(K), 'ISS-02', '期限が来たら消す']]);
  const due = (decider, sections) => {
    const judged = judge(withSections(baseFiles({ issues: [mainIssue, restOf(decider)] }), [chose, ...sections]), { provenance: true, known: ['経理課長'] });
    return checks.splitRestDue(judged.model, judged.imports.verified, ['使い始める前']).map(entry => entry.id);
  };
  assert.deepEqual(due('経理課長', []), ['ISS-02'], '答えが無い間は止まる');
  assert.deepEqual(due('依頼した人', [answered('依頼した人')]), ['ISS-02'], '決める人の列を書き換えても外れない');
  assert.deepEqual(due('経理課長', [answered('経理課長')]), [], '答える人の答えで外れる');
});

test('それまでの扱いの括弧は、書き落としても・半角でも・続けて文を書いても、残りの関門が掛かる。候補の文のままの時だけ、扱いを本人が選んだと数える', async () => {
  const { INTAKE_ASPECT_QUESTIONS } = await import('../tools/lib/intake-issues.mjs');
  const K = '保持と削除', candidate = INTAKE_ASPECT_QUESTIONS[K].split.candidate, main = title(K), core = candidate.replace(/（それまでは.*$/, '');
  for (const [written, chosen] of [[candidate, true], [candidate.replace('7 年', '5 年'), true], [core, false], [`${core}（それまでは、何もしない）`, false],
    [`${core}(それまでは、消さない)`, true], [`${candidate}ただし消してもよい`, false], [`${core}（それまでは、消さない）（部長も同じ）`, false]]) {
    const mainIssue = issueRow({ id: 'ISS-01', title: main, answerer: '経理課長', candidates: `A: 消さない B: ${candidate}`, status: `決定（${written}）`, link: nfId(K) });
    const sections = [importSection('経理課長', SHA1, [[main, 'ISS-01', written]])], of = issues => judge(withSections(baseFiles({ issues }), sections), { provenance: true, known: ['経理課長'] });
    const judged = of([mainIssue, checks.splitRestRow(of([mainIssue]).model, K, { answerer: '経理課長', decider: '経理課長' })]);
    assert.deepEqual(checks.splitRestDue(judged.model, judged.imports.verified, ['使い始める前']).map(entry => entry.id), ['ISS-02'], written);
    assert.equal(checks.splitRestHandlingChosen(judged.model, judged.imports.verified, judged.model.issues.find(issue => issue.id === 'ISS-02')), chosen, written);
  }
});

// ---- 本物の取り込み（requirements import）を 2 回通す ----
const { cp, mkdtemp, readFile, realpath, rm, writeFile } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const { dirname, join } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const { ANSWER_EXPORT_FORMAT, importAnswerExport, isImportRefused } = await import('../tools/lib/requirements-import.mjs');
const { parseRequirementSet, readRequirementSources } = await import('../tools/lib/requirements-model.mjs');
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'requirements-v3');
const SET = 'docs/product/requirements';
async function project(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-answer-latest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(FIXTURES, join(root, SET), { recursive: true });
  await views.writeRequirementViews(join(root, SET), { tier: 3 });
  return { root, dir: join(root, SET) };
}
async function sheetFor(dir, person) {
  const built = views.renderRequirementViews(await readRequirementSources(dir), { tier: 3, answerImportRecord: await views.readAnswerImportRecordText(dir) });
  const sheet = JSON.parse(built.get(views.VIEW_RECORD_NAME)).answerSheets.find(entry => entry.answerer === person);
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(built.get(sheet.page))[1]);
  return { sheet, data };
}
// 画面の書き出しと同じ形（only の問いだけに「直して書く」で答え、ほかは未回答。印は付けない）。
const exportOf = ({ sheet, data }, { answer, only = null, at }) => ({
  format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: at,
  questions: data.qs.map(question => ({ id: question.id, n: question.n, heavy: question.heavy, who: '', firstChoice: null, sawAi: false, changedAfterAi: false,
    ...(only === null || only === question.id ? { choice: 'free', text: `${answer}（${question.id}）` } : { choice: null, text: '' }) })),
  marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: null, note: '' })),
  figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })), figureNote: '', walks: [], walkNote: '', other: '',
  counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [], ...(data.prints ? { prints: data.prints } : {}),
});
async function importOf(root, value, name) {
  const path = join(root, `${name}.json`);
  await writeFile(path, JSON.stringify(value), 'utf8');
  try { return await importAnswerExport(root, { file: path, tier: 3 }); }
  catch (error) { if (isImportRefused(error)) return { status: 'refused', message: error.message }; throw error; }
}
async function judged(dir) {
  const sources = await readRequirementSources(dir);
  const model = parseRequirementSet(sources);
  const imports = checks.checkAnswerImports({ files: sources, model, recordText: await views.readAnswerImportRecordText(dir) });
  return { model, verified: imports.verified };
}
const PERSON = '依頼者';

test('本物の取り込みを 2 回: 1 回目を写す前に、同じ人が 1 問だけ答え直した書き出しを取り込むと、その問いは後の答えだけが答えで、未回答のままの問いは前の答えが残る', async t => {
  const { root, dir } = await project(t);
  const page = await sheetFor(dir, PERSON);
  const target = page.data.qs[0].id;
  assert.ok(page.data.qs.length >= 2, '材料の確かめ: 問いが 2 つ以上ある');
  assert.equal((await importOf(root, exportOf(page, { answer: '初めの答え', at: '2026-12-06T00:00:00.000Z' }), 'first')).status, 'imported');
  const second = await importOf(root, exportOf(await sheetFor(dir, PERSON), { answer: '答え直した答え', only: target, at: '2026-12-07T00:00:00.000Z' }), 'second');
  assert.equal(second.status, 'imported', second.message);
  const { model, verified } = await judged(dir);
  const gone = checks.supersededAnswers(model, verified);
  assert.deepEqual([...gone.keys()].map(answer => [answer.id, answer.answer]), [[target, `初めの答え（${target}）`]], '置き換わるのは、答え直した問いの前の答えだけ');
  assert.equal([...gone.values()][0].answer, `答え直した答え（${target}）`);
  // 案内は、後の答えだけ（前の答えを写せとは言わない）。
  const guide = (second.reflect ?? []).filter(item => item.question === target).map(item => String(item.text));
  assert.ok(!guide.some(text => text.includes('初めの答え')), guide.join(' / '));
});

test('本物の取り込みを 2 回: 1 回目を写して問いを閉じた後に、前の頁から来た 2 回目の書き出しは、答えの行にはならず、食い違いとして残り、問いを開き直すまで止める', async t => {
  const { root, dir } = await project(t);
  const page = await sheetFor(dir, PERSON);
  const target = page.data.qs[0].id;
  assert.match(target, /^ISS-\d+$/, '材料の確かめ: 1 問目は未決');
  assert.equal((await importOf(root, exportOf(page, { answer: '初めの答え', at: '2026-12-06T00:00:00.000Z' }), 'first')).status, 'imported');
  // 写す: 未決を閉じる（状態の列）。
  const issuePath = join(dir, (await judged(dir)).model.issues.find(issue => issue.id === target).document);
  const lines = (await readFile(issuePath, 'utf8')).replace(/\r\n/g, '\n').split('\n');
  const at = lines.findIndex(line => new RegExp(`^\\| [^|\\n]* \\| ${target} \\|`).test(line));
  assert.ok(at >= 0);
  const cells = lines[at].split('|');
  cells[cells.length - 2] = ` 決定（初めの答え（${target}）） `;
  lines[at] = cells.join('|');
  await writeFile(issuePath, lines.join('\n'), 'utf8');
  await views.writeRequirementViews(dir, { tier: 3 });
  // 前の頁（閉じる前に開いていた画面）からの書き出し。
  const second = await importOf(root, exportOf(page, { answer: '答え直した答え', only: target, at: '2026-12-07T00:00:00.000Z' }), 'second');
  const { model, verified } = await judged(dir);
  const rows = model.answers.filter(answer => answer.id === target && String(answer.answer).includes('答え直した答え'));
  const record = await readFile(join(dir, '01-回答の記録.md'), 'utf8');
  if (rows.length) {
    // 答えの行として書かれる作りなら、同じ決まり（後の答えだけ）が効く。
    assert.equal(checks.supersededAnswers(model, verified).size, 1);
  } else if (second.status === 'imported') {
    assert.match(record, /食い違い（[^）]*\) ?|食い違い（/, '閉じた問いへの答えは、食い違いとして残る');
    assert.ok(record.includes(`答え直した答え（${target}）`), '人が書いた文は捨てない');
    assert.deepEqual([...checks.supersededAnswers(model, verified).keys()].map(answer => answer.id), [target], '前の答えは終わる（本人が後から違う事を言った）');
  } else {
    assert.equal(second.status, 'refused');
  }
  assert.equal(second.status, 'imported', `今の作り: 取り込みは通る（${second.message ?? ''}）`);
  assert.equal(rows.length, 0, '今の作り: 閉じた問いへの後からの答えは、答えの行にならない');
  assert.deepEqual(second.conflicts.map(entry => entry.id), [target]);
  assert.deepEqual(second.reflect.filter(item => item.kind === 'reopen').map(item => [item.question, item.text]), [[target, '未決']], '問いを開き直す案内が出る');
  // 同じ頁を、答えを変えずにもう一度書き出しただけなら、食い違いにしない。
  const third = await importOf(root, exportOf(page, { answer: '初めの答え', at: '2026-12-08T00:00:00.000Z' }), 'third');
  assert.equal(third.status, 'imported', third.message);
  assert.ok(!third.conflicts.some(entry => entry.id === target), JSON.stringify(third.conflicts));
});

test('本物の取り込みを 2 回: 1 回目の記録だけが無い時（節を書いた後に止まった形）に取り込み直しても、記録の並びは節の並びと同じになり、点検は失敗しない', async t => {
  const { root, dir } = await project(t);
  const page = await sheetFor(dir, PERSON);
  const target = page.data.qs[0].id;
  assert.equal((await importOf(root, exportOf(page, { answer: '初めの答え', at: '2026-12-06T00:00:00.000Z' }), 'first')).status, 'imported');
  assert.equal((await importOf(root, exportOf(await sheetFor(dir, PERSON), { answer: '答え直した答え', only: target, at: '2026-12-07T00:00:00.000Z' }), 'second')).status, 'imported');
  const recordPath = join(dir, '取り込みの記録.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8')), order = record.sections.map(entry => entry.heading);
  assert.equal(order.length, 2);
  await writeFile(recordPath, `${JSON.stringify({ ...record, sections: record.sections.slice(1) }, null, 2)}\n`, 'utf8');
  const retry = await importOf(root, JSON.parse(await readFile(join(root, 'first.json'), 'utf8')), 'first');
  assert.equal(retry.status, 'already', retry.message);
  assert.deepEqual(JSON.parse(await readFile(recordPath, 'utf8')).sections.map(entry => entry.heading), order);
  const sources = await readRequirementSources(dir);
  const { errors } = checks.checkAnswerImports({ files: sources, model: parseRequirementSet(sources), recordText: await views.readAnswerImportRecordText(dir) });
  assert.deepEqual(errors.filter(error => error.code === 'answer-import-changed'), []);
});
