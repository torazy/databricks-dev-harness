// 形 3 の要件の正本の組から作る表示（tools/lib/requirements-views.mjs）の試験。
// 試験の材料（tests/fixtures/requirements-v3/）は、一時フォルダーの docs/product/requirements/ に写して使う（材料の下に 表示/ を作らない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIntake } from '../tools/lib/intake.mjs';
import { REQUIREMENTS_DIRECTORY } from '../tools/lib/product-documents.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import {
  ANSWER_SHEET_LIMITS, SET_CHECK_ERROR_CODES, SET_CHECK_NOTICE_CODES, checkRequirementSet, compareRequirementViews, extractRequirementScope,
  renderRequirementViews, writeRequirementViews,
} from '../tools/lib/requirements-views.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(repository, 'tests/fixtures/requirements-v3');
const temporaryBase = await realpath(tmpdir());
const SOURCES = await readRequirementSources(FIXTURES);
const MODEL = parseRequirementSet(SOURCES);

async function scratch(t, prefix = 'harness-views-') {
  const root = await mkdtemp(join(temporaryBase, prefix));
  t.after(async () => { assert.ok(root.startsWith(`${temporaryBase}${sep}`)); await rm(root, { recursive: true, force: true }); });
  return root;
}
// 材料を一時フォルダーの docs/product/requirements/ に写し、そのフォルダーを返す。
async function copiedSet(t) {
  const root = await scratch(t);
  const dir = join(root, 'docs/product/requirements');
  await cp(FIXTURES, dir, { recursive: true });
  return dir;
}
// 1 つの文書の文字列を 1 か所だけ置き換えた写し（置き換え元がちょうど 1 か所であることを確かめる）。
function replaced(sources, path, from, to) {
  return sources.map(source => {
    if (source.path !== path) return source;
    assert.equal(source.text.split(from).length - 1, 1, `${path} に「${from}」がちょうど 1 か所ある`);
    return { path, text: source.text.replace(from, to) };
  });
}
async function replaceInFile(file, from, to) {
  const text = await readFile(file, 'utf8');
  assert.equal(text.split(from).length - 1, 1, `${file} に「${from}」がちょうど 1 か所ある`);
  await writeFile(file, text.replace(from, to));
}
const pageData = page => {
  const match = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(page);
  assert.ok(match, '回答の画面にデータの script がある');
  return JSON.parse(match[1]);
};
const viewErrors = result => result.errors.filter(entry => entry.code === 'views-differ');

test('同じ正本から 2 回作るとバイト単位で一致し、入力の並びを逆にしても同じ', () => {
  const first = renderRequirementViews(SOURCES, { tier: 3 });
  const second = renderRequirementViews(SOURCES, { tier: 3 });
  const reversed = renderRequirementViews([...SOURCES].reverse(), { tier: 3 });
  for (const other of [second, reversed]) {
    assert.deepEqual([...other.keys()], [...first.keys()]);
    for (const [path, text] of first) assert.ok(Buffer.from(other.get(path), 'utf8').equals(Buffer.from(text, 'utf8')), path);
  }
  const keys = [...first.keys()];
  assert.deepEqual(keys, [...keys].sort((a, b) => { const left = [...a], right = [...b]; for (let index = 0; index < Math.min(left.length, right.length); index += 1) { const d = left[index].codePointAt(0) - right[index].codePointAt(0); if (d) return d; } return left.length - right.length; }), 'キーは符号位置の順');
  for (const [path, text] of first) {
    assert.ok(!text.includes('\r'), `${path} は LF だけ`);
    assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'), `${path} の末尾は改行 1 つ`);
  }
});

test('表示の種類が全部あり、答える人の数とまとまりの数だけ作る', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const count = pattern => [...views.keys()].filter(path => pattern.test(path)).length;
  assert.equal(MODEL.answerers.length, 5);
  assert.equal(MODEL.units.length, 5);
  assert.equal(count(/^回答用紙-.+\.md$/), MODEL.answerers.length);
  assert.equal(count(/^回答-.+\.html$/), MODEL.answerers.length);
  assert.equal(count(/^承認の1枚-.+\.md$/), MODEL.units.length);
  assert.equal(count(/^承認の1枚-.+\.html$/), MODEL.units.length);
  assert.equal(count(/^取り出し-.+\.md$/), MODEL.units.length);
  for (const name of ['要求一覧.md', '追跡表.md', '前提の台帳.md', '点検の結果.md', '作った記録.json']) assert.ok(views.has(name), name);
  assert.ok(count(/^図\/.+\.svg$/) >= 10);
  for (const answerer of MODEL.answerers) assert.ok(views.has(`回答用紙-${answerer.name}.md`) && views.has(`回答-${answerer.name}.html`), answerer.name);
  for (const unit of MODEL.units) assert.ok(views.has(`承認の1枚-${unit.name}.md`) && views.has(`取り出し-${unit.name}.md`), unit.name);
});

test('書いた後は段 2 と段 3 のどちらでも点検の失敗が 0 件で、回答の画面ごとに量の知らせが出る', async t => {
  const dir = await copiedSet(t);
  for (const tier of [2, 3]) {
    await writeRequirementViews(dir, { tier });
    const result = await checkRequirementSet(dir, { tier });
    assert.deepEqual(result.errors, [], `段 ${tier}: ${JSON.stringify(result.errors.slice(0, 3))}`);
    const sizes = result.notices.filter(entry => entry.code === 'answer-sheet-size');
    assert.equal(sizes.length, MODEL.answerers.length);
    for (const entry of sizes) assert.match(entry.detail, /^字数 \d+、問い \d+ 件、絵 \d+ 枚、目安 [\d.]+ 分/);
    for (const entry of [...result.errors, ...result.notices]) assert.ok([...SET_CHECK_ERROR_CODES, ...SET_CHECK_NOTICE_CODES].includes(entry.code), entry.code);
    assert.deepEqual(await compareRequirementViews(dir, { tier }), { missing: [], stale: [], extra: [] });
  }
});

test('表示を手で直す・正本だけを直す・余計なファイルを足す・表示を消すと、表示が正本と違うとして失敗する', async t => {
  const dir = await copiedSet(t);
  const viewDir = join(dir, '表示');
  await writeRequirementViews(dir, { tier: 3 });
  // 表示を手で直す。
  await writeFile(join(viewDir, '要求一覧.md'), `${await readFile(join(viewDir, '要求一覧.md'), 'utf8')}手で足した行\n`);
  let errors = viewErrors(await checkRequirementSet(dir, { tier: 3 }));
  assert.deepEqual(errors.map(entry => entry.document), ['表示/要求一覧.md']);
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(viewErrors(await checkRequirementSet(dir, { tier: 3 })), []);
  // 正本だけを直す。
  await replaceInFile(join(dir, '10-月次の売上一覧.md'), '管理者が月を選んで売上の一覧と合計を画面で見られる', '管理者が月を選んで売上の一覧と合計を画面で確かめられる');
  errors = viewErrors(await checkRequirementSet(dir, { tier: 3 }));
  assert.ok(errors.some(entry => entry.document === '表示/要求一覧.md'), JSON.stringify(errors));
  assert.ok((await compareRequirementViews(dir, { tier: 3 })).stale.includes('要求一覧.md'));
  await writeRequirementViews(dir, { tier: 3 });
  // 余計なファイルを足す。
  await writeFile(join(viewDir, 'メモ.md'), 'メモ\n');
  errors = viewErrors(await checkRequirementSet(dir, { tier: 3 }));
  assert.deepEqual(errors.map(entry => entry.document), ['表示/メモ.md']);
  assert.deepEqual((await compareRequirementViews(dir, { tier: 3 })).extra, ['メモ.md']);
  const { removed } = await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(removed, ['メモ.md'], '作る物に無いファイルは書く時に消す');
  // 表示を消す。
  await rm(join(viewDir, '追跡表.md'));
  errors = viewErrors(await checkRequirementSet(dir, { tier: 3 }));
  assert.deepEqual(errors.map(entry => entry.document), ['表示/追跡表.md']);
  assert.deepEqual((await compareRequirementViews(dir, { tier: 3 })).missing, ['追跡表.md']);
  // 表示/ の外（正本）は書く時に触らない。
  for (const source of await readRequirementSources(dir)) {
    if (source.path === '10-月次の売上一覧.md') continue;
    assert.equal(source.text, SOURCES.find(entry => entry.path === source.path).text, source.path);
  }
});

test('回答の画面と承認の 1 枚の HTML は外の資源を読まない（CSP があり、外への参照・読み込みが 0）', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const pages = [...views].filter(([path]) => path.endsWith('.html'));
  assert.equal(pages.length, MODEL.answerers.length + MODEL.units.length);
  for (const [path, page] of pages) {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(page);
    assert.ok(csp, `${path} に CSP の meta がある`);
    assert.match(csp[1], /default-src 'none'/, path);
    if (path.startsWith('承認の1枚-')) {
      assert.ok(!/script-src/.test(csp[1]), `${path} は script を許さない`);
      assert.ok(!/<script/i.test(page), `${path} は script を持たない`);
    }
    const urls = [...page.matchAll(/https?:\/\/[^\s"'<>)]*/g)].map(match => match[0]);
    assert.deepEqual(urls.filter(url => url !== 'http://www.w3.org/2000/svg'), [], `${path} の http の参照は SVG の xmlns だけ`);
    for (const pattern of [/<link/i, /\ssrc\s*=/i, /@import/i, /@font-face/i]) assert.ok(!pattern.test(page), `${path} に ${pattern} が無い`);
  }
});

test('回答の画面には、答える人の主に読むまとまりに関わる絵だけが載る', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const accounting = pageData(views.get('回答-経理.html'));
  const names = accounting.figs.map(figure => figure.name);
  assert.ok(names.includes('画面-UI-06.svg'), '月次の売上の画面は載る');
  assert.ok(!names.includes('画面-UI-01.svg'), '商品の管理だけの画面は載らない');
  assert.ok(!views.get('回答-経理.html').includes('id="fig-0"'));
  assert.equal((views.get('回答-経理.html').match(/<template id="fig-/g) ?? []).length, names.length);
  assert.deepEqual(pageData(views.get('回答-IT.html')).figs, [], '主に読むまとまりが無い人には絵を載せない');
});

test('正本のセルに </script> を入れても、回答の画面の JSON の外へ出ない', () => {
  const injected = '</script><script>alert(1)</script>';
  const sources = replaced(SOURCES, '00-製品.md', '月次の売上の CSV を受け取り、会社の売上を集計する人。', `月次の売上の CSV を受け取り、${injected}会社の売上を集計する人。`);
  const page = renderRequirementViews(sources, { tier: 3 }).get('回答-経理.html');
  assert.equal((page.match(/<\/script>/g) ?? []).length, 2, 'script の終わりは雛形の 2 つだけ');
  assert.equal((page.match(/<script/g) ?? []).length, 2, 'script の始まりは雛形の 2 つだけ');
  assert.ok(!page.includes(injected));
  assert.ok(pageData(page).head.some(line => line.includes(injected)), 'JSON の中では元の文字のまま');
});

test('正本の文字に雛形の差し込みの印（@@DATA@@ など）があっても、回答の画面の JSON が壊れず、印は文字として残る', () => {
  const marks = '@@DATA@@@@FIGS@@@@TITLE@@';
  let sources = replaced(SOURCES, '00-製品.md', '月次の売上の CSV を受け取り、会社の売上を集計する人。', `月次の売上の CSV を受け取り、${marks}会社の売上を集計する人。`);
  sources = replaced(sources, '30-未決.md', '| 売上をいつの月に入れるか（受付日か発送日か） | ISS-04 |', `| 売上をいつの月に入れるか（受付日か発送日か）${marks} | ISS-04 |`);
  const page = renderRequirementViews(sources, { tier: 3 }).get('回答-経理.html');
  assert.equal((page.match(/<script/g) ?? []).length, 2, 'script の始まりは雛形の 2 つだけ');
  const data = pageData(page);
  assert.ok(data.head.some(line => line.includes(marks)), '答える人の説明の印は文字のまま');
  assert.ok(data.qs.some(question => question.text.includes(marks)), '問いの題の印は文字のまま');
  assert.equal(data.title, '回答 — 経理');
});

test('候補が 10 個を超えても落とさず、正本の A〜Z の 26 個まで付け直しの記号を付ける', () => {
  const from = '| A: 受付日の月。B: 発送日の月 |';
  assert.ok(SOURCES.find(source => source.path === '30-未決.md').text.includes(`| ISS-04 |`));
  for (const count of [11, 26]) {
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].slice(0, count);
    const sources = replaced(SOURCES, '30-未決.md', from, `| ${letters.map(letter => `${letter}: 候補${letter}の文`).join('。')} |`);
    const views = renderRequirementViews(sources, { tier: 3 });
    const record = JSON.parse(views.get('作った記録.json')).answerSheets.find(sheet => sheet.answerer === '経理');
    assert.ok(record.questions.includes('ISS-04'));
    assert.deepEqual(Object.values(record.relabels['ISS-04']).sort(), letters, `${count} 個の全部を付け直す`);
    const question = pageData(views.get('回答-経理.html')).qs.find(entry => entry.id === 'ISS-04');
    assert.equal(question.cands.length, count);
    for (const letter of letters) assert.ok(views.get('回答用紙-経理.md').includes(`候補${letter}の文`), `${count} 個のうち ${letter}`);
  }
});

test('承認の列が読めない未決は「止めない」と書かず、承認の 1 枚で承認を止め、回答用紙にも読めないと書く', () => {
  const heavyRow = '| ISS-01 | 止める（商品の管理） |';
  for (const value of ['止める', '止めない（作った後で決める）', ' ']) {
    const views = renderRequirementViews(replaced(SOURCES, '30-未決.md', heavyRow, `| ISS-01 | ${value} |`), { tier: 3 });
    const sheet = views.get('承認の1枚-商品の管理.md');
    assert.match(sheet, /^- 承認の列が読めない未決: 1 件（ISS-01「/m, value);
    assert.match(sheet, /^まだ承認できません。$/m);
    const question = pageData(views.get('回答-依頼者.html')).qs.find(entry => entry.id === 'ISS-01');
    if (question) {
      assert.match(question.approval, /^承認の列が読めません/, value);
      assert.ok(!question.approval.startsWith('止めない'), value);
    }
  }
  const base = renderRequirementViews(SOURCES, { tier: 3 }).get('承認の1枚-商品の管理.md');
  assert.match(base, /^- 承認の列が読めない未決: 0 件$/m);
});

test('承認の 1 枚に、受入条件がまだ無い要求・業務の決まりの数と、承認を止めない未決を待つ物を出す', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const safety = views.get('承認の1枚-安全と運用.md');
  const line = /^- 受入条件がまだ無い要求・業務の決まり: (\d+) 件（([^）]*)）(.*)$/m.exec(safety);
  assert.ok(line, safety.slice(0, 600));
  assert.ok(line[2].split('、').includes('REQ-20') && line[2].split('、').includes('REQ-21'));
  assert.match(line[3], /承認を止めない未決を待つので、受入条件が無いまま承認になります/);
  assert.ok(!/REQ-21/.test(line[3]), 'REQ-21 は承認を止める未決 ISS-06 を待つ');
  const order = views.get('承認の1枚-注文の受付.md');
  assert.match(order, /^- 受入条件がまだ無い要求・業務の決まり: 2 件（REQ-13、REQ-14）$/m);
});

test('表示/ の下のファイルがリンクでも、リンクの先には書かず、リンクを外して書く', async t => {
  const dir = await copiedSet(t);
  const outside = await scratch(t, 'harness-views-outside-');
  await writeFile(join(outside, 'outside.md'), '外のファイル\n');
  await mkdir(join(dir, '表示'), { recursive: true });
  try { await symlink(join(outside, 'outside.md'), join(dir, '表示', '要求一覧.md'), 'file'); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip('この PC ではファイルのリンクを作れない。'); return; } throw error; }
  await writeRequirementViews(dir, { tier: 3 });
  assert.equal(await readFile(join(outside, 'outside.md'), 'utf8'), '外のファイル\n');
  assert.equal((await lstat(join(dir, '表示', '要求一覧.md'))).isSymbolicLink(), false);
  assert.deepEqual(await compareRequirementViews(dir, { tier: 3 }), { missing: [], stale: [], extra: [] });
});

test('表示/ の下のファイルが外のファイルへのハードリンクでも、外のファイルを書き換えず、一時ファイルも残さない', async t => {
  const dir = await copiedSet(t);
  const outside = await scratch(t, 'harness-views-outside-');
  await writeFile(join(outside, 'keep.md'), '外のファイル\n');
  await mkdir(join(dir, '表示'), { recursive: true });
  try { await link(join(outside, 'keep.md'), join(dir, '表示', '要求一覧.md')); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOSYS', 'EXDEV', 'ENOTSUP'].includes(error.code)) { t.skip('この PC ではハードリンクを作れない。'); return; } throw error; }
  await writeRequirementViews(dir, { tier: 3 });
  assert.equal(await readFile(join(outside, 'keep.md'), 'utf8'), '外のファイル\n');
  assert.notEqual(await readFile(join(dir, '表示', '要求一覧.md'), 'utf8'), '外のファイル\n');
  assert.deepEqual(await readdir(outside), ['keep.md']);
  assert.ok(!(await readdir(join(dir, '表示'))).some(name => /\.tmp-/.test(name)), '一時ファイルが残らない');
  assert.deepEqual(await compareRequirementViews(dir, { tier: 3 }), { missing: [], stale: [], extra: [] });
});

test('表示/ の下の 図 がフォルダーのリンクでも、リンクの先には書かず、リンクを外して書く', async t => {
  const dir = await copiedSet(t);
  const outside = await scratch(t, 'harness-views-outside-');
  await writeFile(join(outside, 'keep.txt'), '外のファイル\n');
  await mkdir(join(dir, '表示'), { recursive: true });
  try { await symlink(outside, join(dir, '表示', '図'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip('この PC ではフォルダーのリンクを作れない。'); return; } throw error; }
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(await readdir(outside), ['keep.txt'], 'リンクの先に絵を書かず、先のファイルも消さない');
  assert.equal((await lstat(join(dir, '表示', '図'))).isSymbolicLink(), false);
  assert.deepEqual(await compareRequirementViews(dir, { tier: 3 }), { missing: [], stale: [], extra: [] });
});

test('外への参照か script を含む絵になると、表示を作らずに例外になる', async t => {
  const transforms = [
    svg => svg.replace('<svg ', '<svg onload="alert(1)" '),
    svg => svg.replace('</svg>', '<image href="https://example.invalid/a.png"/></svg>'),
  ];
  for (const transform of transforms) {
    assert.throws(() => renderRequirementViews(SOURCES, { tier: 3, transform }), /外への参照か script/);
  }
  const dir = await copiedSet(t);
  await assert.rejects(writeRequirementViews(dir, { tier: 3, transform: transforms[0] }), /外への参照か script/);
  await assert.rejects(readdir(join(dir, '表示')), { code: 'ENOENT' }, '表示/ を作らない');
});

test('md の表示は正本のセルを切り詰めない（追跡表・前提の台帳・点検の結果）', () => {
  const longRequirement = `長い要求${'あ'.repeat(196)}`;
  const longRule = `長い決まり${'い'.repeat(195)}`;
  const longSource = `AI の提案。長い出どころ${'う'.repeat(189)}`;
  assert.equal([...longRequirement].length, 200);
  assert.equal([...longRule].length, 200);
  let sources = replaced(SOURCES, '10-注文の受付.md', '| 受注担当が注文（取引先・商品・数量）を受け付けられる | REQ-05 |', `| ${longRequirement} | REQ-05 |`);
  sources = replaced(sources, '10-月次の売上一覧.md', '| 画面と CSV は同じ決まりで集計する（別々に計算しない） | BR-15 | REQ-11, REQ-12 | 提案 | AI の提案（Q-04 の「合計が一致する」から） |',
    `| ${longRule} | BR-15 | REQ-11, REQ-12 | 合意 | ${longSource} |`);
  const views = renderRequirementViews(sources, { tier: 3 });
  assert.ok(views.get('追跡表.md').includes(longRequirement), '追跡表');
  assert.ok(views.get('要求一覧.md').includes(longRequirement), '要求一覧');
  assert.ok(views.get('前提の台帳.md').includes(longRule) && views.get('前提の台帳.md').includes(longSource), '前提の台帳');
  assert.ok(views.get('点検の結果.md').includes(longSource), '点検の結果（AI の提案だけなのに合意の失敗の中身）');
  assert.match(views.get('点検の結果.md'), /ai-proposal-agreed/);
});

test('作った記録は日時を持たず、版は回答用紙の中身の sha256 の頭 12 桁で、回答の画面の版と同じ', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const text = views.get('作った記録.json');
  assert.ok(!/\d{4}-\d{2}-\d{2}|T\d{2}:\d{2}/.test(text), '日付・時刻の形の文字が無い');
  const record = JSON.parse(text);
  assert.equal(record.answerSheets.length, MODEL.answerers.length);
  for (const sheet of record.answerSheets) {
    const version = createHash('sha256').update(views.get(sheet.sheet), 'utf8').digest('hex').slice(0, 12);
    assert.equal(sheet.version, version, sheet.sheet);
    assert.equal(pageData(views.get(sheet.page)).version, version, sheet.page);
    assert.ok(sheet.questions.length <= ANSWER_SHEET_LIMITS.questions, `${sheet.sheet} の問いは ${ANSWER_SHEET_LIMITS.questions} 件まで`);
    for (const [id, map] of Object.entries(sheet.relabels)) {
      const issue = MODEL.issues.find(row => row.id === id) ?? MODEL.examples.find(row => row.id === id);
      assert.deepEqual(Object.values(map).sort(), issue.candidates.choices.map(choice => choice.label).sort(), `${id} の付け直しは正本の記号の並べ替え`);
    }
    for (const id of sheet.hidden) {
      assert.ok(views.get(sheet.sheet).includes(`〔${id}〕`), `${id} は伏せた形で回答用紙にある`);
      assert.ok(!views.get(sheet.sheet).includes(MODEL.definitions[id].name), `${id} の文は回答用紙に出ない`);
    }
  }
  assert.ok(record.answerSheets.some(sheet => Object.keys(sheet.relabels).length), '付け直した候補がある');
  assert.ok(record.answerSheets.some(sheet => sheet.hidden.length), '伏せた行がある');
});

test('取り出しは、指定したまとまりの ID とたどった行を返し、関係の無いまとまりの行を含まない', () => {
  const unit = MODEL.units.find(entry => entry.name === '月次の売上一覧');
  const scope = extractRequirementScope(MODEL, unit.definitions);
  for (const id of unit.definitions) assert.ok(scope.ids.includes(id), id);
  assert.deepEqual(scope.units, ['月次の売上一覧']);
  assert.ok(scope.ids.some(id => id.startsWith('FN-') && MODEL.definitions[id].references.some(reference => reference.id === 'REQ-11')), 'REQ-11 を指す機能をたどる');
  for (const id of scope.ids) assert.ok([null, '月次の売上一覧'].includes(MODEL.definitions[id].unit), `${id} はほかのまとまりの定義でない`);
  const otherUnitDocuments = new Set(MODEL.units.filter(entry => entry.name !== '月次の売上一覧').map(entry => entry.path));
  assert.ok(scope.rows.length > 0);
  for (const row of scope.rows) assert.ok(!otherUnitDocuments.has(row.document), `${row.document} の ${row.line} 行目`);
  assert.deepEqual(extractRequirementScope(MODEL, ['REQ-11'], { depth: 0 }).ids, ['REQ-11']);
  const view = renderRequirementViews(SOURCES, { tier: 3 }).get('取り出し-月次の売上一覧.md');
  assert.ok(view.includes(SOURCES.find(source => source.path === unit.path).text.trim()), 'まとまりの文書の全文がある');
  assert.ok(!view.includes('| 受注担当が注文（取引先・商品・数量）を受け付けられる | REQ-05 |'), 'ほかのまとまりの要求の行は無い');
});

test('雛形から作った組（intake create --tier 2）でも表示を作れ、書いた後は表示の点検が通る', async t => {
  const root = await scratch(t, 'harness-views-intake-');
  await installWorkloadCatalog(root);
  t.mock.method(console, 'log', () => {});
  await createIntake(root, { title: '商品の管理', summary: '合成の依頼。実資源へのアクセスはしない。', workload: ['api'], tier: '2' });
  const dir = join(root, REQUIREMENTS_DIRECTORY);
  const views = renderRequirementViews(await readRequirementSources(dir), { tier: 2 });
  assert.ok(views.has('作った記録.json') && views.has('点検の結果.md'));
  await writeRequirementViews(dir, { tier: 2 });
  assert.deepEqual(viewErrors(await checkRequirementSet(dir, { tier: 2 })), []);
});
