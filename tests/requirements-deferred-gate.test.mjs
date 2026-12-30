// 期限の関門: 「決まらないまま作り始めてよい」の答えで後回しにした未決が、期限（決める時）を過ぎても開いたままなら、
// 画面の承認（ui-mock）と、使い始める前の確かめ（production-deploy）で断る。ほかの案件では何も変わらない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { approvalTargets } from '../tools/lib/approval.mjs';
import { baseFiles, importRecord, importSection, judge, pageOf, withSections } from './helpers/requirements-answer-set.mjs';

const SET = 'docs/product/requirements';
const base = await realpath(tmpdir());
const TITLE = '7 年を過ぎた記録の消し方';
const issue = ({ when = '試作を見て', status = '未決', id = 'ISS-01', title = TITLE } = {}) =>
  `| ${title} | ${id} | 止めない | 戻せる | 経理課長 | ${when} | 記録が残り続ける | A: 消す B: 残す | 経理部長 | 消さないで残す | 稼働の 1 か月前 | NF-10 | ${status} |`;
const yes = (when, id = 'ISS-01', title = TITLE, sha = 'eeeeeeeeeeee') => importSection('経理課長', sha, [[title, id, `分からない。決まらないまま作り始めてよい（いつまで: ${when}。決める人: 経理部長。それまでの扱い: 消さないで残す）`]]);
const PEOPLE = [['依頼した人', '依頼した本人', '—'], ['経理課長', '訂正を承認する人', '訂正'], ['経理部長', '決める人', '—']];

async function project(t, files) {
  const root = await mkdtemp(join(base, 'harness-deferred-gate-'));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); await rm(root, { recursive: true, force: true }); });
  for (const [name, text] of Object.entries(files ?? {})) {
    await mkdir(dirname(join(root, SET, name)), { recursive: true });
    await writeFile(join(root, SET, name), text);
  }
  if (files && files['01-回答の記録.md'].includes('画面からの取り込み')) await writeFile(join(root, SET, '取り込みの記録.json'), importRecord(files['01-回答の記録.md']));
  return root;
}
// 関門の確かめ（承認の頁を作る時と、承認を記録する時の両方が通る関数）。期限の断りでない時は、この関門の今までの結果になる。
const gate = (root, name) => approvalTargets(root, { gate: name, session: 'S-1', artifact: [] }, {}).then(() => 'ok', error => error.message);
const UI_MOCK_AS_BEFORE = /^Mock approval requires --artifact/;
const set = (issues, sections) => withSections(baseFiles({ answerers: PEOPLE, issues }), sections);

test('「試作を見て」に決めると答えた未決が開いたまま、画面の承認へ進むと断り、未決の ID・題・決める人・次の手を言う', async t => {
  const root = await project(t, set([issue()], [yes('試作を見て')]));
  const message = await gate(root, 'ui-mock');
  assert.match(message, /ISS-01/);
  assert.match(message, new RegExp(TITLE));
  assert.match(message, /決める人: 経理部長/);
  assert.match(message, /試作を見て/);
  assert.match(message, /requirements import/);
  // 本番の関門まで開いたまま残っていても断る（期限を過ぎている）。
  assert.match(await gate(root, 'production-deploy'), /ISS-01/);
});

test('「使い始める前」に決めると答えた未決は、画面の承認は今までどおりで、使い始める前の確かめで断る', async t => {
  const root = await project(t, set([issue({ when: '使い始める前' })], [yes('使い始める前')]));
  assert.match(await gate(root, 'ui-mock'), UI_MOCK_AS_BEFORE);
  const message = await gate(root, 'production-deploy');
  assert.match(message, /ISS-01/);
  assert.match(message, /使い始める前/);
});

test('画面の決まった答えで閉じると通る。後から「よくない」と答え直した未決も、この関門の相手でない', async t => {
  const decided = importSection('経理部長', 'dddddddddddd', [[TITLE, 'ISS-01', 'A: 消す', 'A']]);
  const closed = await project(t, set([issue({ status: '決定' })], [yes('試作を見て'), decided]));
  assert.match(await gate(closed, 'ui-mock'), UI_MOCK_AS_BEFORE);
  assert.equal(await gate(closed, 'production-deploy'), 'ok');
  // 決まった答えの後に、もう一度後回しにした時は、また止まる。
  const later = await project(t, set([issue()], [yes('試作を見て'), decided, yes('試作を見て', 'ISS-01', TITLE, 'cccccccccccc')]));
  assert.match(await gate(later, 'ui-mock'), /ISS-01/);
  const no = importSection('経理課長', 'ffffffffffff', [[TITLE, 'ISS-01', '分からない。決まらないまま作り始めるのはよくない（先に決めたい）']]);
  const again = await project(t, set([issue()], [yes('試作を見て'), no]));
  assert.equal(await gate(again, 'production-deploy'), 'ok');
});

test('何も変わらない案件: 要件の正本の組が無い・後回しの答えの無い組（前の版の案件）・読めない組では、2 つの関門は今までどおり', async t => {
  const none = await project(t, null);
  assert.match(await gate(none, 'ui-mock'), UI_MOCK_AS_BEFORE);
  assert.equal(await gate(none, 'production-deploy'), 'ok');
  // 前の版の案件: 後で決める未決はあるが、画面の「決まらないまま作り始めてよい」の答えは無い（印の ○ で確かめた形・欄だけの形）。
  const old = await project(t, set([issue(), issue({ when: '使い始める前', id: 'ISS-02', title: '別の問い' })], []));
  assert.match(await gate(old, 'ui-mock'), UI_MOCK_AS_BEFORE);
  assert.equal(await gate(old, 'production-deploy'), 'ok');
  // 形 3 でない文書だけのフォルダー（読めない組）でも、関門を新しく止めない。
  const broken = await project(t, { '01-回答の記録.md': '# 形の違う文書\n', 'メモ.md': 'ただのメモ\n' });
  assert.equal(await gate(broken, 'production-deploy'), 'ok');
});

// ---- 判断できない時は、通さずに断る（後回しの答えの跡がある時だけ） ----
// 組を読めなくする: 文書のフォルダーの階層を、読み手の上限（24）より深くする。
const deep = async root => { await mkdir(join(root, SET, ...Array.from({ length: 26 }, () => 'd')), { recursive: true }); };

test('後回しの答えの跡があるのに、要件の組を読めない時は、通さずに断り、次の手（requirements check）を言う。跡の無い読めない組は、今までどおり', async t => {
  const root = await project(t, set([issue()], [yes('試作を見て')]));
  await deep(root);
  for (const name of ['ui-mock', 'production-deploy']) {
    const message = await gate(root, name);
    assert.match(message, /後回しにした問いがあるのに、要件の組を読めない/, name);
    assert.match(message, /requirements check/, name);
  }
  const plain = await project(t, set([issue()], []));
  await deep(plain);
  assert.match(await gate(plain, 'ui-mock'), UI_MOCK_AS_BEFORE);
  assert.equal(await gate(plain, 'production-deploy'), 'ok');
});

test('後回しの答えのある取り込みの節が、取り込みの記録と合わない時（節の書き換え・記録の消し・回答の記録の頭の書き換え）は、通さずに断る', async t => {
  const files = set([issue()], [yes('試作を見て')]);
  const answers = join(SET, '01-回答の記録.md');
  // 節を書き換えた（決める人の名前を変えた）。記録は書き換える前の物。
  const edited = await project(t, files);
  await writeFile(join(edited, answers), files['01-回答の記録.md'].replace('決める人: 経理部長', '決める人: 依頼した人'));
  // 取り込みの記録を消した。
  const unrecorded = await project(t, files);
  await rm(join(unrecorded, SET, '取り込みの記録.json'));
  // 回答の記録の頭（文書の種類）を消して、節を読まれないようにした。
  const headless = await project(t, files);
  await writeFile(join(headless, answers), files['01-回答の記録.md'].replace(/^---[\s\S]*?---\n/, ''));
  for (const [label, root] of [['節の書き換え', edited], ['記録の消し', unrecorded], ['頭の書き換え', headless]]) {
    for (const name of ['ui-mock', 'production-deploy']) {
      const message = await gate(root, name);
      assert.match(message, /後回しにした問いの答えのある取り込みの節が、取り込みの記録と合いません/, `${label}・${name}: ${message}`);
      assert.match(message, /requirements check/, `${label}・${name}`);
    }
  }
});

test('後回しの答えの跡の無い節の照合の失敗では、この関門を新しく止めない（ここでは期限だけを見る）', async t => {
  const other = importSection('経理課長', 'dddddddddddd', [['別の問い', 'ISS-02', 'A: はい', 'A']]);
  const files = set([issue({ id: 'ISS-02', title: '別の問い', when: '作る前', status: '決定' })], [other]);
  const root = await project(t, files);
  await writeFile(join(root, SET, '01-回答の記録.md'), files['01-回答の記録.md'].replace('A: はい', 'B: いいえ'));
  assert.match(await gate(root, 'ui-mock'), UI_MOCK_AS_BEFORE);
  assert.equal(await gate(root, 'production-deploy'), 'ok');
});

test('期限は、照合の通った後回しの答えとその中の「いつまで」から数える。正本の行を消す・決める時を書き換える・答える人を書き換える・状態を「決定」にする・題を変える、のどれでも関門は外れない', async t => {
  const row = ({ answerer = '経理課長', ...rest } = {}) => issue(rest).replace('| 戻せる | 経理課長 |', `| 戻せる | ${answerer} |`);
  const shapes = {
    '決める時を「使い始める前」に書き換える': [row({ when: '使い始める前' })],
    '決める時を「作る前」に書き換える': [row({ when: '作る前' })],
    '決める時を「稼働の後」に書き換える': [row({ when: '稼働の後' })],
    '答える人を書き換える': [row({ answerer: '依頼した人' })],
    '画面の決まった答えの無いまま、状態を「決定」にする': [row({ status: '決定（AI が決めた）' })],
    '未決の行を消す': [],
    '題を変える': [row({ title: '別の題' })],
  };
  for (const [label, issues] of Object.entries(shapes)) {
    const root = await project(t, set(issues, [yes('試作を見て')]));
    const message = await gate(root, 'ui-mock');
    assert.match(message, /^画面の承認へ進めません。/, label);
    assert.match(message, /ISS-01/, label);
    assert.match(message, /いつまで: 試作を見て/, label);
    assert.match(await gate(root, 'production-deploy'), /ISS-01/, label);
  }
  // 断りの文は、どの問いを・誰の画面で・どう答えれば進めるかを言う。
  const gone = await gate(await project(t, set([], [yes('試作を見て')])), 'ui-mock');
  assert.match(gone, new RegExp(TITLE), '行が無くても、答えた時の問いの文を出す');
  assert.match(gone, /未決の行がありません/);
  assert.match(gone, /経理課長/);
  assert.match(gone, /回答の画面で.*決まった答え/);
  const shut = await gate(await project(t, set([row({ status: '決定（AI が決めた）' })], [yes('試作を見て')])), 'ui-mock');
  assert.match(shut, /画面の決まった答えの無いまま閉じてあります/);
});

test('後回しの答えの形でない答え（前の版の「分からない」だけ・印の ○ で後回しにした未決）では、関門を新しく止めない', async t => {
  const plain = importSection('経理課長', 'eeeeeeeeeeee', [[TITLE, 'ISS-01', '分からない']]);
  const mark = importSection('経理課長', 'ffffffffffff', [[TITLE, 'ISS-01', '—', '—', '○']]);
  for (const sections of [[plain], [mark]]) {
    const root = await project(t, set([issue()], sections));
    assert.match(await gate(root, 'ui-mock'), UI_MOCK_AS_BEFORE);
    assert.equal(await gate(root, 'production-deploy'), 'ok');
  }
});

test('後回しにした問いは、期限までは答える人の画面の「次に聞くこと」に並び、期限が来て決める時を「作る前」に直すと、問いとしてまた出る（決まった答えを画面で選べる）。断りの文がその手順を言う', async t => {
  const waiting = pageOf(judge(set([issue()], [yes('試作を見て')])), '経理課長');
  assert.deepEqual(waiting.sheet.next, ['ISS-01']);
  const asked = pageOf(judge(set([issue({ when: '作る前' })], [yes('試作を見て')])), '経理課長');
  assert.ok(asked.data.qs.some(question => question.id === 'ISS-01'), '決める時を「作る前」に直すと、問いとして出る');
  const message = await gate(await project(t, set([issue()], [yes('試作を見て')])), 'ui-mock');
  assert.match(message, /決める時を「作る前」に直して/);
});

test('後回しを終わらせるのは、後回しの時と同じ題への決まった答えで、答えた人が、後回しにした本人・今の答える人・答えの中の決める人の時だけ。ID を別の問いに使い回した行への答え・関係の無い人の答えでは、関門は外れない', async t => {
  const decidedBy = (person, title = TITLE, sha = 'dddddddddddd') => importSection(person, sha, [[title, 'ISS-01', 'A: 消す', 'A']]);
  // ID を使い回す: ISS-01 を別の問いに書き換え、依頼した人がその問いに答えた。
  const reused = await project(t, set([issue({ title: '別の軽い問い' }).replace('| 戻せる | 経理課長 |', '| 戻せる | 依頼した人 |')], [yes('試作を見て'), decidedBy('依頼した人', '別の軽い問い')]));
  assert.match(await gate(reused, 'ui-mock'), /^画面の承認へ進めません。/);
  assert.match(await gate(reused, 'production-deploy'), /ISS-01/);
  // 関係の無い人（答える人でも、決める人でも、後回しにした本人でもない）が、同じ題に決まった答え。
  const stranger = await project(t, set([issue()], [yes('試作を見て'), decidedBy('依頼した人')]));
  assert.match(await gate(stranger, 'ui-mock'), /^画面の承認へ進めません。/);
  // 後回しにした本人（今の答える人）・決める人の、同じ題への決まった答えでは外れる。
  for (const person of ['経理課長', '経理部長']) {
    const ended = await project(t, set([issue({ status: '決定' })], [yes('試作を見て'), decidedBy(person)]));
    assert.match(await gate(ended, 'ui-mock'), UI_MOCK_AS_BEFORE, person);
    assert.equal(await gate(ended, 'production-deploy'), 'ok', person);
  }
});
