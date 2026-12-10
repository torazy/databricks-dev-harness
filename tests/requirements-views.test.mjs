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
  ANSWER_SHEET_LIMITS, LEDGER_CATEGORIES, MIGRATION_SOURCE_TEXT, SET_CHECK_ERROR_CODES, SET_CHECK_NOTICE_CODES, checkRequirementSet, compareRequirementViews, extractRequirementScope,
  answerPageData, listAnswerPages, listApprovalSheets, readAnswerImportRecordText, relabelChoices, renderAnswerPageData, renderRequirementViews, writeRequirementViews,
} from '../tools/lib/requirements-views.mjs';
import { isAiAdded, isOpenIssue, issueUnits, issueWeight, rowWeight, unitsOf } from '../tools/lib/requirements-weight.mjs';
import { ANSWER_EXPORT_FORMAT, importAnswerExport } from '../tools/lib/requirements-import.mjs';
import { ANSWER_IMPORT_RECORD_SCHEMA_VERSION, answerImportSections, approvalBlockers, decidedBeforeBuild, isDeferredHeavyIssue, markRowFingerprint } from '../tools/lib/requirements-checks.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';
import { withMarkPrints } from './helpers/mark-prints.mjs';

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
  // 回答の画面（答える人ごと）、承認の 1 枚（まとまりごと）、要求一覧（1 枚）、設計一覧（1 枚）。
  assert.equal(pages.length, MODEL.answerers.length + MODEL.units.length + 2);
  assert.ok(views.has('要求一覧.html'));
  assert.ok(views.has('設計一覧.html'));
  for (const [path, page] of pages) {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(page);
    assert.ok(csp, `${path} に CSP の meta がある`);
    assert.match(csp[1], /default-src 'none'/, path);
    if (path.startsWith('承認の1枚-') || path === '要求一覧.html' || path === '設計一覧.html') {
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

// 出どころを移行に書き換えた材料（要求 2 件・業務の決まり 1 件・非機能 1 件）。
const MIGRATED_ROWS = [
  ['10-注文の受付.md', '| REQ-05 | 機能 | 必須 | 1 | 合意待ち | 依頼、Q-02、Q-03 |', '| REQ-05 | 機能 | 必須 | 1 | 合意待ち | 移行（第 1 回の 3 行目） |'],
  ['10-注文の受付.md', '| REQ-14 | 機能 | 必須 | 1 | 提案 | AI の提案 |', '| REQ-14 | 機能 | 必須 | 1 | 合意待ち | 移行（第 1 回の 4 行目） |'],
  ['10-注文の受付.md', '| BR-06 | REQ-05 | 提案 | AI の提案 |', '| BR-06 | REQ-05 | 合意待ち | 移行（第 1 回の 8 行目） |'],
  ['02-全体に関わること.md', '| NF-01 | 可用性 | 平日 8 時〜19 時 | 依頼者 | 提案 | AI の提案 |', '| NF-01 | 可用性 | 平日 8 時〜19 時 | 依頼者 | 合意待ち | 移行（第 1 回の 20 行目） |'],
];
const migratedSources = () => MIGRATED_ROWS.reduce((sources, [path, from, to]) => replaced(sources, path, from, to), SOURCES);
// 前提の台帳の md から、分類（## の見出しの名前）ごとの ID を読む。
function ledgerIds(text) {
  const found = new Map();
  let category = null;
  for (const line of text.split('\n')) {
    const heading = /^## (.+)（\d+ 件）$/.exec(line);
    if (heading) { category = heading[1]; found.set(category, new Set()); continue; }
    const row = /^\| .* \| ([A-Z]+-\d+) \| (?:◆ 重い|軽い) \|/.exec(line);
    if (row && category) found.get(category).add(row[1]);
  }
  return found;
}

test('前提の台帳: 出どころが移行の行は「移行」の分類で載り、要求・業務の決まり・非機能・例の AI の側の行は承認の止めの判定（isAiAdded）と一致する', () => {
  const sources = migratedSources();
  const model = parseRequirementSet(sources);
  const ledger = renderRequirementViews(sources, { tier: 3 }).get('前提の台帳.md');
  const ids = ledgerIds(ledger);
  assert.deepEqual([...ids.keys()], [...LEDGER_CATEGORIES], '分類は決まった 5 つ');
  assert.deepEqual([...ids.get('移行')].sort(), ['BR-06', 'NF-01', 'REQ-05', 'REQ-14']);
  // 移行の行の重さの理由は移行（範囲ではない）。
  assert.match(ledger, /\| REQ-05 \| ◆ 重い \| migration \|/);
  assert.match(ledger, /\| BR-06 \| ◆ 重い \| business-rule、migration \|/);
  assert.match(ledger, /\| NF-01 \| 軽い \| — \|/);
  // AI の側の分類（人の言葉に AI が足した部分がある 以外）に載る要求・業務の決まり・非機能・例 = isAiAdded が真の行。
  const aiSide = new Set(LEDGER_CATEGORIES.filter(category => category !== '人の言葉に AI が足した部分がある').flatMap(category => [...ids.get(category)]));
  const weighed = ['REQ', 'BR', 'NF', 'EX'];
  const sourceOf = id => (id.startsWith('EX-') ? model.examples.find(row => row.id === id).columns['出どころ'] : model.definitions[id].source);
  const expected = Object.keys(model.definitions).filter(id => weighed.includes(id.slice(0, id.indexOf('-'))) && isAiAdded(sourceOf(id))).sort();
  assert.deepEqual([...aiSide].filter(id => weighed.includes(id.slice(0, id.indexOf('-')))).sort(), expected);
  // 承認の止めが AI の側として数える要求・業務の決まり・非機能（印の無い重い前提と確かめていない軽い行）は、全部が台帳の AI の側にある。
  for (const unit of model.units) {
    const blockers = approvalBlockers({ model, unit: unit.name });
    for (const id of [...blockers.unmarkedHeavy.map(entry => entry.id), ...blockers.lightUnconfirmed].filter(id => !id.startsWith('EX-'))) assert.ok(aiSide.has(id), `${unit.name}: ${id}`);
  }
  const ordering = approvalBlockers({ model, unit: '注文の受付' });
  for (const id of ['REQ-05', 'REQ-14', 'BR-06']) assert.ok(ordering.unmarkedHeavy.some(entry => entry.id === id), `${id} は印の無い重い前提として承認を止める`);
  // 移す前の材料では、人の言葉の REQ-05 は台帳に無く、承認も止めない（移した後にだけ台帳と止めの両方に入る）。
  assert.ok(!ledgerIds(renderRequirementViews(SOURCES, { tier: 3 }).get('前提の台帳.md')).get('AI の提案').has('REQ-05'));
  assert.ok(!approvalBlockers({ model: MODEL, unit: '注文の受付' }).unmarkedHeavy.some(entry => entry.id === 'REQ-05'));
});

test('回答の画面と承認の 1 枚は、移した行の出どころを「前の文書から AI が書き直した行」と出し、「移行（第」の文字を出さない。表示の一致の点検は失敗 0', async t => {
  const views = renderRequirementViews(migratedSources(), { tier: 3 });
  const shown = [...views].filter(([path]) => /^(?:回答用紙-.+\.md|回答-.+\.html|承認の1枚-.+\.(?:md|html))$/.test(path));
  assert.ok(shown.length >= 4);
  for (const [path, text] of shown) assert.ok(!text.includes('移行（第'), `${path} に移行の回と行の番号が出ない`);
  assert.equal(MIGRATION_SOURCE_TEXT, '前の文書から AI が書き直した行');
  const sheet = views.get('承認の1枚-注文の受付.md');
  for (const id of ['REQ-05', 'BR-06']) assert.match(sheet, new RegExp(`\\| ${id} \\| ◆ 重い \\| ${MIGRATION_SOURCE_TEXT} \\|`), `承認の 1 枚の ${id}`);
  assert.ok(views.get('承認の1枚-注文の受付.html').includes(MIGRATION_SOURCE_TEXT));
  assert.ok(shown.some(([path, text]) => path.startsWith('回答用紙-') && text.includes(`出どころ: ${MIGRATION_SOURCE_TEXT}`)), '回答用紙のどれかに移した行がその言い方で出る');
  assert.ok(shown.some(([path, text]) => path.startsWith('回答-') && text.includes(`出どころ: ${MIGRATION_SOURCE_TEXT}`)), '回答の画面のどれかに移した行がその言い方で出る');
  // 前提の台帳（AI と保守の人が見る）と要求一覧は、出どころを正本のまま出す。
  assert.ok(views.get('前提の台帳.md').includes('移行（第 1 回の 3 行目）'));
  // 書いた表示と、正本から作り直した表示が一致する。
  const dir = await copiedSet(t);
  for (const [path, from, to] of MIGRATED_ROWS) await replaceInFile(join(dir, path), from, to);
  await writeRequirementViews(dir, { tier: 3 });
  assert.deepEqual(viewErrors(await checkRequirementSet(dir, { tier: 3 })), []);
  assert.deepEqual(await compareRequirementViews(dir, { tier: 3 }), { missing: [], stale: [], extra: [] });
});

test('移した行の出どころに画面の印を書き足しても、台帳の分類は移行・重さの理由は migration のままで、回答の画面と承認の 1 枚は先頭だけを言い換えて後ろを残す', () => {
  const MARK = '。画面の印 0123456789ab';
  let sources = migratedSources();
  for (const [path, , to] of MIGRATED_ROWS) {
    const from = to.replace(/ \|$/, '');
    sources = replaced(sources, path, to, `${from}${MARK} |`);
  }
  const model = parseRequirementSet(sources);
  assert.equal(model.definitions['REQ-05'].source, `移行（第 1 回の 3 行目）${MARK}`, '材料の前提: 出どころの後ろに画面の印');
  const views = renderRequirementViews(sources, { tier: 3 });
  const ledger = views.get('前提の台帳.md');
  assert.deepEqual([...ledgerIds(ledger).get('移行')].sort(), ['BR-06', 'NF-01', 'REQ-05', 'REQ-14'], '画面の印を足しても分類は移行');
  assert.match(ledger, /\| REQ-05 \| ◆ 重い \| migration \|/, '重さの理由は移行のまま（範囲に変わらない）');
  assert.match(ledger, /\| BR-06 \| ◆ 重い \| business-rule、migration \|/);
  const shown = [...views].filter(([path]) => /^(?:回答用紙-.+\.md|回答-.+\.html|承認の1枚-.+\.(?:md|html))$/.test(path));
  assert.ok(shown.length >= 4);
  for (const [path, text] of shown) assert.ok(!text.includes('移行（第'), `${path} に移行の回と行の番号が出ない`);
  const sheet = views.get('承認の1枚-注文の受付.md');
  assert.match(sheet, new RegExp(`\\| REQ-05 \\| ◆ 重い \\| ${MIGRATION_SOURCE_TEXT}${MARK} \\|`), '先頭の移行（…）だけを言い換え、画面の印は残す');
});

test('作った記録は日時を持たず、版は回答用紙の中身（と答えの後に出す伏せた行の文）の sha256 の頭 12 桁で、回答の画面の版と同じ', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const text = views.get('作った記録.json');
  assert.ok(!/\d{4}-\d{2}-\d{2}|T\d{2}:\d{2}/.test(text), '日付・時刻の形の文字が無い');
  const record = JSON.parse(text);
  assert.equal(record.answerSheets.length, MODEL.answerers.length);
  let withOpened = 0;
  for (const sheet of record.answerSheets) {
    // 答えの後に出す伏せた行の文は md に出ないので、[ID, 文] の並びを md の後ろに NUL で区切って足してから sha256 を取る。
    const opened = pageData(views.get(sheet.page)).ai.filter(row => row.hidden && typeof row.rowText === 'string').map(row => [row.id, row.rowText]);
    if (opened.length) withOpened += 1;
    const material = opened.length ? `${views.get(sheet.sheet)}\u0000${JSON.stringify(opened)}` : views.get(sheet.sheet);
    const version = createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 12);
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
  assert.ok(withOpened > 0, '答えの後に出す伏せた行のある用紙がある（版に伏せた行の文が入る場合を確かめる）');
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

// 正本の表の 1 行の 1 列を書き換えた写し（行は model の document と line で指す。列は表の見出しの名前）。
function setCell(sources, model, document, line, column, value) {
  const table = model.tables.find(entry => entry.document === document && entry.rows.some(row => row.line === line));
  assert.ok(table, `${document} の ${line} 行目の表がある`);
  const index = table.header.indexOf(column);
  assert.ok(index >= 0, `${document} の表に「${column}」の列がある`);
  return sources.map(source => {
    if (source.path !== document) return source;
    const lines = source.text.split('\n');
    const cells = lines[line - 1].split('|');
    assert.equal(cells.length, table.header.length + 2, `${document} の ${line} 行目のセルの数`);
    cells[index + 1] = ` ${value} `;
    lines[line - 1] = cells.join('|');
    return { path: source.path, text: lines.join('\n') };
  });
}
// 画面からの取り込みの節の 1 行（質問・ID・答え・答えた人・未決・版・書き出し・経路・印）。
const SCREEN_EXPORT = 'abcdefabcdef';
const screenRow = (id, answer, by, mark = '—') => ['画面の問い', id, answer || '—', by ?? '—', '—', '0123456789ab', SCREEN_EXPORT, 'screen（file の控え）', mark];
// 回答の記録の末尾に画面からの取り込みの節を足した写しと、その節の取り込みの記録（照合が通る sha256）。
function withScreenImport(sources, rows, markedRows = null) {
  const path = '01-回答の記録.md';
  const heading = `画面からの取り込み（試験、版 0123456789ab、書き出し ${SCREEN_EXPORT}）`;
  const plain = `\n## ${heading}\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 |\n|---|---|---|---|---|---|---|---|---|\n${rows.map(row => `| ${row.join(' | ')} |`).join('\n')}\n`;
  // 指紋（markedRows）は、取り込みの CLI と同じく節の表の列に書く。
  const section = markedRows ? withMarkPrints(plain, { [SCREEN_EXPORT]: markedRows }) : plain;
  const next = sources.map(source => (source.path === path ? { path, text: `${source.text.replace(/\n+$/, '\n')}${section}` } : source));
  const text = next.find(source => source.path === path).text;
  const found = answerImportSections(text).filter(entry => entry.heading === heading);
  assert.equal(found.length, 1, '取り込みの節が 1 つ');
  const record = JSON.stringify({ schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION, sections: [{
    document: path, heading, exportSha: SCREEN_EXPORT, version: '0123456789ab', answerer: '試験', route: 'screen（file の控え）', sectionSha256: found[0].sha256,
  }] });
  return { sources: next, record };
}
const sheetOf = (views, person) => JSON.parse(views.get('作った記録.json')).answerSheets.find(sheet => sheet.answerer === person);
const issueById = id => MODEL.issues.find(issue => issue.id === id);
const exampleById = id => MODEL.examples.find(example => example.id === id);
// 問いが今聞く物か・承認を止めるか・止める（全部）か・重いか（要件 3 節の並びの順を、表示の実装と別に正本から求める）。
function questionTraits(id) {
  if (id.startsWith('ISS-')) {
    const issue = issueById(id);
    const stops = issue.approval.stops === true;
    return { stops, stopsAll: stops && issue.approval.scope === 'all', heavy: issueWeight(MODEL, id).heavy, now: !/^(?:試作を見て|使い始める前)/.test(String(issue.when ?? '').trim()), answerer: issue.answerer.name };
  }
  const example = exampleById(id);
  const linked = example.issues.map(issueById).filter(issue => issue && isOpenIssue(issue));
  const stopping = linked.filter(issue => issue.approval.stops === true);
  return {
    stops: stopping.length > 0, stopsAll: stopping.some(issue => issue.approval.scope === 'all'), heavy: rowWeight(MODEL, id).heavy,
    now: rowWeight(MODEL, id).heavy || !linked.length || linked.some(issue => !/^(?:試作を見て|使い始める前)/.test(String(issue.when ?? '').trim())), answerer: example.answerer.name,
  };
}
const linksGoal = id => id.startsWith('ISS-') && ((MODEL.definitions[id]?.references ?? []).some(reference => reference.id.startsWith('G-')) || (MODEL.incoming[id] ?? []).some(entry => entry.id.startsWith('G-')));

test('重い問いの候補は問いの ID だけから決まる順に付け直し、材料の重い問いの全部で、おすすめが最初の記号になるのも最後の記号になるのも半分以下', () => {
  const positions = [];
  for (const issue of MODEL.issues) {
    if (!isOpenIssue(issue) || !issueWeight(MODEL, issue.id).heavy || issue.candidates.kind !== 'choices' || !issue.recommendationLabel) continue;
    positions.push({ id: issue.id, choices: issue.candidates.choices, recommended: issue.recommendationLabel });
  }
  // 重い例は、答えの無い物に加えて、会話で聞いた答えのある物も問いに戻る（材料には画面の取り込みが無いので、重い例の全部）。
  for (const example of MODEL.examples) {
    if (!rowWeight(MODEL, example.id).heavy || example.candidates.kind !== 'choices' || !example.recommendation) continue;
    positions.push({ id: example.id, choices: example.candidates.choices, recommended: example.recommendation.label });
  }
  let first = 0, last = 0;
  for (const entry of positions) {
    const { shown, map } = relabelChoices(entry.id, entry.choices);
    const index = shown.findIndex(choice => choice.source === entry.recommended);
    assert.ok(index >= 0, `${entry.id} のおすすめ ${entry.recommended} が候補にある`);
    if (index === 0) first += 1;
    if (index === shown.length - 1) last += 1;
    assert.deepEqual(Object.values(map).sort(), entry.choices.map(choice => choice.label).sort(), `${entry.id} は正本の記号の並べ替え`);
    // 並びは ID と候補の数だけで決まる（候補の文・並び・おすすめを変えても、正本の記号の並びは同じ）。
    const renamed = [...entry.choices].reverse().map(choice => ({ label: choice.label, text: `別の文${choice.label}` }));
    assert.deepEqual(relabelChoices(entry.id, renamed).shown.map(choice => choice.source), shown.map(choice => choice.source), `${entry.id} の並びは ID だけで決まる`);
  }
  // 材料の重い問い（開いた重い未決で、仮の答えに候補の記号がある物と、画面の答えの無い重い例でおすすめがある物）の数と、偏りの数を固定する。
  // 会話で聞いた答えのある重い例でおすすめがある物（材料では 3 件）も問いに戻るので、53 件・17・23 から 56 件・18・25 になった。
  assert.deepEqual({ total: positions.length, first, last }, { total: 56, first: 18, last: 25 });
  assert.ok(first * 2 <= positions.length && last * 2 <= positions.length, `最初 ${first}・最後 ${last}（全 ${positions.length}）はどちらも半分以下`);
  // 回答の画面と作った記録の付け直しは同じ関数の結果。
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  for (const sheet of JSON.parse(views.get('作った記録.json')).answerSheets) {
    for (const [id, map] of Object.entries(sheet.relabels)) {
      const choices = id.startsWith('ISS-') ? issueById(id).candidates.choices : exampleById(id).candidates.choices;
      assert.deepEqual(map, relabelChoices(id, choices).map, `${sheet.answerer} の ${id}`);
    }
  }
});

test('重い未決の AI の見立てには、仮の答えの先頭の候補の記号を、付け直した後の記号で入れる（記号の無い仮の答えは記号なし）', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  let checked = 0;
  for (const sheet of JSON.parse(views.get('作った記録.json')).answerSheets) {
    const data = pageData(views.get(sheet.page));
    for (const question of data.qs.filter(entry => entry.heavy && entry.id.startsWith('ISS-'))) {
      const issue = issueById(question.id);
      if (issue.candidates.kind !== 'choices') continue;
      if (issue.recommendationLabel) {
        assert.ok(question.ai && question.ai.label, `${question.id} の見立てに記号がある`);
        assert.equal(sheet.relabels[question.id][question.ai.label], issue.recommendationLabel, `${question.id} の見立ての記号は正本の ${issue.recommendationLabel}`);
        assert.ok(!/^[A-Z]。/.test(question.ai.text), `${question.id} の見立ての理由に正本の記号を残さない`);
        checked += 1;
      } else {
        assert.equal(question.ai?.label ?? null, null, `${question.id} は記号なし`);
      }
    }
  }
  assert.ok(checked >= 5, `記号のある重い未決の見立てを確かめた（${checked} 件）`);
  // 軽い未決は、おすすめに正本の記号を添える。
  const light = pageData(views.get('回答-IT.html')).qs.find(entry => entry.id === 'ISS-09');
  assert.match(light.rec, /^B。開発用とは別のワークスペース/);
});

// 伏せた行の「伏せた文を出力に含めない」の試験は、答えの後に同じ画面で伏せた行を出す作り
// （同じ回で印を取り往復を減らすため。答えを先に選ぶ決まりは保つ）で、
// 「答える前は画面に伏せた文が見えない」の確かめに変えた: file の道の HTML は、データの伏せた行の rowText（答えの後に出す文）にだけ
// 文を持ち、本文・データのほかの所・md・絵には出さない。答える前に画面（描いた DOM）に出ないことは requirements-answer-page.test.mjs で見る。
test('回答用紙と回答の画面で、伏せた行の文（名前・非機能の値）は md・HTML の本文・データの rowText のほか・その人の絵のどれにも出ず、rowText は答えの後に出す問いを持つ行だけにある', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const record = JSON.parse(views.get('作った記録.json'));
  let hiddenCount = 0, withText = 0;
  for (const sheet of record.answerSheets) {
    const page = views.get(sheet.page);
    const data = pageData(page);
    const outputs = {
      md: views.get(sheet.sheet),
      // HTML のうち、データの script の外（本文・画面の JS・絵の template）
      html: page.replace(/<script id="data" type="application\/json">[\s\S]*?<\/script>/, ''),
      // データから伏せた行の rowText を除いた物
      json: JSON.stringify({ ...data, ai: data.ai.map(({ rowText, ...rest }) => rest) }),
      svg: data.figs.map(figure => views.get(`図/${figure.name}`)).join('\n'),
    };
    for (const entry of data.ai.filter(row => row.hidden)) {
      if (entry.rowText === undefined) { assert.equal(entry.after, undefined, `${entry.id} は文が無ければ after も無い`); continue; }
      withText += 1;
      assert.ok(entry.rowText.startsWith(`${MODEL.definitions[entry.id].name}`), `${sheet.answerer} の ${entry.id} の rowText は行の文`);
      assert.ok(Array.isArray(entry.after) && entry.after.length > 0, `${entry.id} の after がある`);
      for (const id of entry.after) assert.ok(data.qs.some(question => question.id === id && question.heavy), `${entry.id} の after の ${id} はこの用紙の重い問い`);
    }
    for (const id of sheet.hidden) {
      hiddenCount += 1;
      const definition = MODEL.definitions[id];
      const texts = [definition.name];
      const value = definition.kind === 'NF' ? String(definition.columns['値'] ?? '').trim() : '';
      if (value && !/^(?:—|-|未確認|未定)$/.test(value)) {
        // 短い値は、ほかの文（候補など）にも出うるので、前後の文字を含めて当てる。長い値はそのまま当てる。
        texts.push(`${definition.name}: ${value}`, `: ${value} — `);
        if ([...value].length >= 12) texts.push(value);
      }
      for (const text of texts) for (const [kind, output] of Object.entries(outputs)) assert.ok(!output.includes(text), `${sheet.answerer} の ${kind} に、伏せた ${id} の「${text}」が出ない`);
      assert.ok(outputs.md.includes(`〔${id}〕`) && data.ai.some(entry => entry.id === id && entry.hidden && !entry.markable), `${id} は ID だけで並ぶ`);
    }
  }
  assert.ok(hiddenCount >= 10, `伏せた行を確かめた（${hiddenCount} 件）`);
  assert.ok(withText >= 1, `答えの後に出す文を持つ伏せた行がある（${withText} 件）`);
});

test('回答用紙の伏せ: 今回聞く重い問い（未決の問いと、例の問いに「あわせて」入れた未決）と、作る前に決めるので次の回に回した重い問いに結ぶ行を伏せ、決める時が後の重い問いに結ぶ行は印を付けられる', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const record = JSON.parse(views.get('作った記録.json'));
  const issueById = new Map(MODEL.issues.map(issue => [issue.id, issue]));
  const linked = id => {
    const ids = new Set();
    for (const reference of MODEL.definitions[id]?.references ?? []) if (reference.id.startsWith('ISS-')) ids.add(reference.id);
    for (const entry of MODEL.incoming[id] ?? []) if (entry.id.startsWith('ISS-')) ids.add(entry.id);
    return [...ids];
  };
  let shownForLater = 0, hiddenForNow = 0, hiddenForDeferred = 0;
  for (const sheet of record.answerSheets) {
    const data = pageData(views.get(sheet.page));
    const heavyMine = id => { const issue = issueById.get(id); return issue && isOpenIssue(issue) && issue.answerer.name === sheet.answerer && issueWeight(MODEL, id).heavy; };
    const askedNow = new Set(sheet.questions.flatMap(id => id.startsWith('ISS-') ? [id] : MODEL.examples.find(example => example.id === id).issues).filter(heavyMine));
    for (const entry of data.ai) {
      const mine = linked(entry.id).filter(heavyMine);
      if (!mine.length) continue;
      const asked = mine.some(id => askedNow.has(id));
      const deferredBeforeBuild = !asked && mine.some(id => decidedBeforeBuild(issueById.get(id)));
      const waits = asked || deferredBeforeBuild;
      assert.equal(entry.hidden, waits, `${sheet.answerer} の ${entry.id}（結ぶ重い問い ${mine.join('、')}）`);
      assert.equal(sheet.hidden.includes(entry.id), waits, `${sheet.answerer} の記録の伏せた行に ${entry.id}`);
      if (asked) hiddenForNow += 1;
      else if (deferredBeforeBuild) hiddenForDeferred += 1;
      else { shownForLater += 1; assert.ok(entry.markable, `${entry.id} は印を付けられる`); }
    }
  }
  // 今回と次の回の分かれ方は、問いの文の長さ（30 分の上限）で動くので、合計と両方が 1 件以上あることを数える。
  assert.ok(hiddenForNow + hiddenForDeferred >= 19 && hiddenForNow >= 1 && hiddenForDeferred >= 1 && shownForLater >= 1,
    `今回聞く問いで伏せた ${hiddenForNow} 件、作る前で次の回に回した問いで伏せた ${hiddenForDeferred} 件、後の回の問いで伏せない ${shownForLater} 件`);
  // 材料の受注担当: BR-02（足りなければ注文全体を受け付けない）は、上限で次の回に回った作る前の重い問い ISS-15 のおすすめと同じ中身なので、ISS-15 を聞く前は伏せる。
  const order = record.answerSheets.find(sheet => sheet.answerer === '受注担当');
  assert.ok(order.next.includes('ISS-15') && !order.questions.includes('ISS-15'), '材料で ISS-15 は次に聞くこと');
  assert.ok(order.hidden.includes('BR-02'), '受注担当の BR-02 は伏せる');
  const orderOutputs = [views.get(order.sheet), views.get(order.page)].join(' ');
  assert.ok(!orderOutputs.includes(MODEL.definitions['BR-02'].name), 'BR-02 の文は受注担当の回答用紙・画面に出ない');
});

test('回答用紙の伏せ: 今回聞く例の問いにあわせた、決める時が後の重い未決に結ぶ行も伏せる（材料の倉庫担当の EX-04 に試作を見て決める ISS-24 を結ぶ）', () => {
  const sources = replaced(SOURCES, '24-確かめる例.md', '| BR-05, BR-03 | ISS-22 |', '| BR-05, BR-03 | ISS-22, ISS-24 |');
  const model = parseRequirementSet(sources);
  const issue = model.issues.find(row => row.id === 'ISS-24');
  assert.ok(isOpenIssue(issue) && issueWeight(model, 'ISS-24').heavy && !decidedBeforeBuild(issue), 'ISS-24 は開いた重い未決で、決める時が後');
  const views = renderRequirementViews(sources, { tier: 3 });
  const sheet = JSON.parse(views.get('作った記録.json')).answerSheets.find(entry => entry.answerer === '倉庫担当');
  assert.ok(sheet.questions.includes('EX-04') && !sheet.questions.includes('ISS-24'), 'EX-04 を今回聞き、ISS-24 は問いそのものではない');
  const data = pageData(views.get(sheet.page));
  assert.deepEqual(data.qs.find(question => question.id === 'EX-04').alsoIds, ['ISS-24'], 'EX-04 に ISS-24 をあわせる（ISS-22 は同じ用紙の問いなのであわせない）');
  assert.ok(sheet.hidden.includes('BR-13'), 'ISS-24 に結ぶ BR-13 を伏せる');
  assert.ok(data.ai.some(entry => entry.id === 'BR-13' && entry.hidden && !entry.markable), 'BR-13 は ID だけで並ぶ');
  // 文は md と HTML の本文に出ず、HTML のデータでは答えの後に出す文（rowText）にだけあり、EX-04 の答えの後に出す。
  const body = views.get(sheet.page).replace(/<script id="data" type="application\/json">[\s\S]*?<\/script>/, '');
  for (const output of [views.get(sheet.sheet), body]) assert.ok(!output.includes(model.definitions['BR-13'].name), 'BR-13 の文は倉庫担当の回答用紙・画面の本文に出ない');
  const row = data.ai.find(entry => entry.id === 'BR-13');
  assert.deepEqual(row.after, ['EX-04'], 'BR-13 は EX-04 の答えの後に出す');
  assert.ok(row.rowText.startsWith(model.definitions['BR-13'].name), 'rowText は BR-13 の行の文');
  assert.ok(!JSON.stringify({ ...data, ai: data.ai.map(({ rowText, ...rest }) => rest) }).includes(model.definitions['BR-13'].name), 'データの rowText のほかに BR-13 の文は無い');
  // あわせなければ（材料のまま）BR-13 は印を付けられる。
  const plain = JSON.parse(renderRequirementViews(SOURCES, { tier: 3 }).get('作った記録.json')).answerSheets.find(entry => entry.answerer === '倉庫担当');
  assert.ok(!plain.hidden.includes('BR-13'), '材料のままでは BR-13 を伏せない');
});

test('回答用紙の重い例の問いの「承認」は、画面の答えが来るまで例が及ぶまとまりを止めると書き、結ぶ未決が止めない物でも「止めない」と書かない（承認の止めと同じ）', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const record = JSON.parse(views.get('作った記録.json'));
  let heavy = 0, light = 0;
  for (const sheet of record.answerSheets) {
    for (const question of pageData(views.get(sheet.page)).qs.filter(entry => entry.kind === 'EX')) {
      const units = unitsOf(MODEL, question.id);
      if (question.heavy) {
        heavy += 1;
        assert.ok(!question.approval.startsWith('止めない') && !question.approval.includes('止めない（答えを待たずに'), `${sheet.answerer} の ${question.id}: ${question.approval}`);
        // 止めるまとまりは 1 文にまとめる（例が及ぶまとまりと、結ぶ未決が止めるまとまりの和）。
        assert.equal(question.approval.split('答えるまで、').length - 1, 1, `${question.id}: ${question.approval}`);
        const stopped = question.approval.match(/答えるまで、(.+?)を作り始めません/)[1];
        assert.ok(stopped === 'どのまとまりも' || (units.length > 0 && units.every(unit => stopped.split('・').includes(unit))), `${question.id}: ${question.approval}`);
      } else light += 1;
    }
  }
  assert.ok(heavy >= 5, `重い例の問いを確かめた（${heavy} 件、軽い例 ${light} 件）`);
});

test('承認を止める重い例は、結ぶ未決が後で決める物だけでも、作る前に聞く物にする（今回の問いか、上限で次の回に回す物）', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const record = JSON.parse(views.get('作った記録.json'));
  // 材料の EX-09（倉庫担当の重い例）は、決める時が「試作を見て」の ISS-24 だけに結ぶ。
  const example = MODEL.examples.find(row => row.id === 'EX-09');
  const linked = example.issues.map(id => MODEL.issues.find(issue => issue.id === id)).filter(issue => issue && isOpenIssue(issue));
  assert.ok(rowWeight(MODEL, 'EX-09').heavy && linked.length > 0 && !linked.some(decidedBeforeBuild), 'EX-09 は重い例で、結ぶ開いた未決は後で決める物だけ');
  const sheet = record.answerSheets.find(entry => entry.answerer === example.answerer.name);
  // 材料では 30 分の上限で次の回に回るが、決める時は作る前（後で決める未決に引かれて「試作を見て」にしない）で、後で決める物より先に並ぶ。
  const text = views.get(sheet.sheet);
  assert.ok(sheet.questions.includes('EX-09') || text.includes('（決める時: 作る前）〔EX-09〕'), `EX-09 は作る前に聞く物（questions: ${sheet.questions.join(', ')}）`);
  assert.ok(!text.includes('（決める時: 試作を見て）〔EX-09〕'));
  const later = sheet.next.filter(id => id.startsWith('ISS-') && !decidedBeforeBuild(MODEL.issues.find(issue => issue.id === id)));
  if (sheet.next.includes('EX-09')) assert.ok(later.every(id => sheet.next.indexOf(id) > sheet.next.indexOf('EX-09')), `後で決める物より先（next: ${sheet.next.join(', ')}）`);
  // 承認の止めに入る重い例は、どれも答える人の用紙の今回の問いか、上限で次の回に回した物（後で決める未決だけを理由に回さない）。
  let checked = 0;
  for (const unit of MODEL.units) {
    for (const blocker of approvalBlockers({ model: MODEL, verified: [], unit: unit.name }).unmarkedHeavy.filter(entry => entry.id.startsWith('EX-'))) {
      const owner = MODEL.examples.find(row => row.id === blocker.id).answerer.name;
      const entry = record.answerSheets.find(row => row.answerer === owner);
      assert.ok(entry.questions.includes(blocker.id) || entry.next.includes(blocker.id), `${unit.name} の ${blocker.id}`);
      // 上限で次の回に回った物は、作る前に聞く物として出す（後で決める未決に引かれない）。
      if (entry.next.includes(blocker.id)) assert.ok(views.get(entry.sheet).includes(`（決める時: 作る前）〔${blocker.id}〕`), `${entry.answerer} の ${blocker.id} は作る前に聞く物`);
      checked += 1;
    }
  }
  assert.ok(checked >= 5, `承認を止める重い例を確かめた（${checked} 件）`);
});

test('承認の 1 枚は、まだ承認できない間だけ答えを待つ行を伏せ、承認できる時は中身に「答え待ち・AI の仮」と添えて出す', () => {
  const unit = '安全と運用';
  const base = renderRequirementViews(SOURCES, { tier: 3 }).get(`承認の1枚-${unit}.md`);
  assert.match(base, /^まだ承認できません。$/m);
  const nf04 = MODEL.definitions['NF-04'];
  assert.match(base, /^\| （答えの後に書きます） \| NF-04 \|/m, '承認できない間は伏せる');
  assert.ok(!base.includes(nf04.name));
  // 写しで、このまとまりの承認を止める未決を決定にし、重い前提に印を付け、NF-04 を承認を止めない重い未決 ISS-45 に結ぶ。
  let sources = SOURCES;
  for (const issue of MODEL.issues) {
    if (isOpenIssue(issue) && issue.approval.stops === true && (issue.approval.scope === 'all' || issue.approval.units.includes(unit))) sources = setCell(sources, MODEL, issue.document, issue.line, '状態', '決定');
  }
  for (const definition of Object.values(MODEL.definitions)) {
    if (['REQ', 'BR', 'NF'].includes(definition.kind) && isAiAdded(definition.source) && definition.status !== '合意' && unitsOf(MODEL, definition.id).includes(unit) && rowWeight(MODEL, definition.id).heavy) {
      sources = setCell(sources, MODEL, definition.document, definition.line, '状態', '合意');
    }
  }
  for (const example of MODEL.examples) {
    if (!example.answer.answered && isAiAdded(example.columns['出どころ']) && unitsOf(MODEL, example.id).includes(unit) && rowWeight(MODEL, example.id).heavy) sources = setCell(sources, MODEL, example.document, example.line, '人の答え', 'A');
  }
  sources = setCell(sources, MODEL, nf04.document, nf04.line, '未決', 'ISS-45');
  // 重い問いの答えと重い前提の印は、画面の取り込みでなければ数えない（要件 4 節・6 節）。写しのままでは承認できない。
  assert.match(renderRequirementViews(sources, { tier: 3 }).get(`承認の1枚-${unit}.md`), /^まだ承認できません。$/m, '会話・手で書いた答えと合意だけでは承認できない');
  // このまとまりに及ぶ重い未決の答える人の答え、AI が足した重い行の印 ○、重い例の答える人の答えを、画面からの取り込みの節（取り込みの記録つき）で足す。
  const edited = parseRequirementSet(sources);
  const reaches = id => { const units = issueUnits(edited, id); return !units.length || units.includes(unit); };
  const rows = [
    ...edited.issues.filter(issue => issueWeight(edited, issue.id).heavy && reaches(issue.id)).map(issue => screenRow(issue.id, 'A を選ぶ', issue.answerer.name)),
    ...Object.values(edited.definitions).filter(definition => ['REQ', 'BR', 'NF'].includes(definition.kind) && isAiAdded(definition.source) && !/^(?:不採用|取り下げ)/.test(definition.status ?? '')
      && unitsOf(edited, definition.id).includes(unit) && rowWeight(edited, definition.id).heavy).map(definition => screenRow(definition.id, '', '依頼者', '○')),
    ...edited.examples.filter(example => unitsOf(edited, example.id).includes(unit) && rowWeight(edited, example.id).heavy).map(example => screenRow(example.id, 'A を選ぶ', example.answerer.name)),
  ];
  // 後で決める重い問い（決める時が作る前でなく、承認の列が止めない）は、答える人の「決めてよい」の ○ が要る。
  // 指紋（決める時と題の文）つきの印を足す。
  const deferred = edited.issues.filter(issue => isDeferredHeavyIssue(edited, issue) && reaches(issue.id));
  rows.push(...deferred.map(issue => screenRow(issue.id, '○ そのとおり', issue.answerer.name, '○')));
  // 指紋のある節では、印を付けた行のすべてに今の文の指紋が要る（重い行の ○ と後で決める重い問いの ○）。
  const markedRows = Object.fromEntries(rows.filter(row => row[8] === '○').map(row => [row[1], markRowFingerprint(edited.definitions[row[1]])]));
  assert.ok(rows.length > 0, '材料に、画面で答える重い問い・印を付ける重い前提がある');
  const imported = withScreenImport(sources, rows, deferred.length ? markedRows : null);
  const approvable = renderRequirementViews(imported.sources, { tier: 3, answerImportRecord: imported.record }).get(`承認の1枚-${unit}.md`);
  assert.match(approvable, /^承認できます。$/m);
  sources = imported.sources;
  assert.ok(issueWeight(parseRequirementSet(sources), 'ISS-45').heavy, 'ISS-45 は開いた重い未決のまま');
  assert.ok(approvable.includes(`| ${nf04.name}（ISS-45 の答え待ち・AI の仮） | NF-04 |`), '承認できる時は中身を出し、答え待ちと添える');
  assert.ok(!approvable.includes('（答えの後に書きます）'), '承認できる時は伏せない');
});

test('1 枚の回答の画面は問い 10 問・目安 30 分まで。並びは目標に結ぶ問い（2 問まで）→ 止める（全部）→ 止める → 重い → ID で、入りきらない承認を止める問いは点検の知らせに出る', async t => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const record = JSON.parse(views.get('作った記録.json'));
  const compare = (a, b) => Number(b.stopsAll) - Number(a.stopsAll) || Number(b.stops) - Number(a.stops) || Number(b.heavy) - Number(a.heavy);
  for (const sheet of record.answerSheets) {
    assert.ok(sheet.questions.length <= ANSWER_SHEET_LIMITS.questions, `${sheet.answerer}: 問い ${sheet.questions.length}`);
    assert.ok(sheet.minutes <= ANSWER_SHEET_LIMITS.minutes, `${sheet.answerer}: 目安 ${sheet.minutes} 分`);
    // 字数は今回の問いの部分（「次に聞くこと」の見出しより前）だけ。
    const text = views.get(sheet.sheet);
    const head = text.slice(0, text.indexOf('\n## 次に聞くこと'));
    assert.equal(sheet.characters, [...head].length, `${sheet.answerer} の字数は次に聞くことより前`);
    // 並び。
    const goals = [];
    for (const id of sheet.questions) { if (goals.length < 2 && goals.length === sheet.questions.indexOf(id) && linksGoal(id)) goals.push(id); }
    const rest = sheet.questions.slice(goals.length).map(questionTraits);
    for (let index = 1; index < rest.length; index += 1) assert.ok(compare(rest[index - 1], rest[index]) <= 0, `${sheet.answerer} の問いの並び（${sheet.questions.join('、')}）`);
    for (const id of sheet.questions) assert.equal(questionTraits(id).now, true, `${id} は作る前に決める問い`);
    // 承認を止める今聞く問いは、次の回に回ったら nextStopping にあり、回った時は今回の問い（目標の問いを除く）が全部承認を止める物。
    const moved = sheet.next.filter(id => questionTraits(id).now && questionTraits(id).stops);
    assert.deepEqual(sheet.nextStopping, moved, `${sheet.answerer} の次に回った承認を止める問い`);
    if (moved.length) for (const id of sheet.questions.slice(goals.length)) assert.ok(questionTraits(id).stops, `${sheet.answerer}: ${id} より承認を止める問いを先に聞く`);
    // 業務の人の画面に、答える人が IT の問いは入らない。
    if (sheet.answerer !== 'IT') for (const id of [...sheet.questions, ...sheet.next]) assert.notEqual(questionTraits(id).answerer, 'IT', `${sheet.answerer} の画面に IT の問い ${id}`);
  }
  // 目標に結ぶ今聞く問いは、その人の画面の先頭に置く（材料では受注担当の ISS-55）。
  assert.equal(sheetOf(views, '受注担当').questions[0], 'ISS-55');
  assert.ok(record.answerSheets.some(sheet => sheet.nextStopping.length), '材料には入りきらない承認を止める問いがある');
  // 点検の知らせに、目安の分と、次の回に回った承認を止める問いが出る。
  const dir = await copiedSet(t);
  await writeRequirementViews(dir, { tier: 3 });
  const notices = (await checkRequirementSet(dir, { tier: 3 })).notices.filter(entry => entry.code === 'answer-sheet-size');
  for (const sheet of record.answerSheets) {
    const notice = notices.find(entry => entry.document === `表示/${sheet.page}`);
    assert.ok(notice, sheet.page);
    if (sheet.nextStopping.length) assert.ok(notice.detail.includes(`承認を止める問い ${sheet.nextStopping.length} 件が入りきらず次の回に回った（${sheet.nextStopping.join('、')}）`), notice.detail);
    else assert.ok(!notice.detail.includes('次の回に回った'), notice.detail);
  }
});

test('目安が 30 分を超える回答の画面は、点検の知らせに「30 分を超える」と出る', async t => {
  // 1 問でも 30 分を超えるように、経理の問いの題を長くした写し。
  const dir = await copiedSet(t);
  const long = 'とても長い説明'.repeat(1800);
  await replaceInFile(join(dir, '30-未決.md'), '| 売上をいつの月に入れるか（受付日か発送日か） | ISS-04 |', `| 売上をいつの月に入れるか（受付日か発送日か）${long} | ISS-04 |`);
  await writeRequirementViews(dir, { tier: 3 });
  const notice = (await checkRequirementSet(dir, { tier: 3 })).notices.find(entry => entry.code === 'answer-sheet-size' && entry.document === '表示/回答-経理.html');
  assert.match(notice.detail, /目安が 30 分を超える/);
});

test('決める時が空か — の未決は、点検（decidedBeforeBuild）と同じく作る前と見て、回答用紙で今聞く', () => {
  const issue = issueById('ISS-28');
  assert.equal(issue.when, '試作を見て');
  assert.ok(sheetOf(renderRequirementViews(SOURCES, { tier: 3 }), 'IT').next.includes('ISS-28'), '試作を見ての物は次の回');
  for (const value of ['', '—']) {
    const views = renderRequirementViews(setCell(SOURCES, MODEL, issue.document, issue.line, '決める時', value), { tier: 3 });
    const sheet = sheetOf(views, 'IT');
    assert.ok(sheet.questions.includes('ISS-28'), `決める時「${value}」は今聞く`);
    assert.ok(!sheet.next.includes('ISS-28'));
  }
});

test('例の問いに「あわせて答えてください」で入れた未決は、同じ用紙の「次に聞くこと」に並ばず、問いのデータに ID を持つ', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const record = JSON.parse(views.get('作った記録.json'));
  let checked = 0, overlapped = 0;
  for (const sheet of record.answerSheets) {
    const data = pageData(views.get(sheet.page));
    const text = views.get(sheet.sheet);
    const nextPart = text.slice(text.indexOf('\n## 次に聞くこと'), text.indexOf('\n## 言葉'));
    for (const question of data.qs) {
      assert.ok(Array.isArray(question.alsoIds), `${question.id} に alsoIds がある`);
      if (question.kind !== 'EX') { assert.deepEqual(question.alsoIds, [], `${question.id} は未決の問いなので空`); continue; }
      // あわせた未決は、その例に結ぶ開いた未決のうち、この人が答え、同じ用紙で未決そのものを問いにしていない物（文の〔ID〕と同じ並び）。
      const example = MODEL.examples.find(row => row.id === question.id);
      const expected = example.issues.filter(id => { const issue = issueById(id); return issue && isOpenIssue(issue) && issue.answerer.name === sheet.answerer && !sheet.questions.includes(id); });
      assert.deepEqual(question.alsoIds, expected, `${question.id} のあわせた未決`);
      assert.ok(!question.alsoIds.some(id => sheet.questions.includes(id)), `${sheet.answerer}: 問い ${question.id} は、同じ用紙で問いにした未決をあわせない`);
      overlapped += example.issues.filter(id => sheet.questions.includes(id) && issueById(id)?.answerer.name === sheet.answerer).length;
      assert.deepEqual([...question.also.matchAll(/〔(ISS-\d+)〕/g)].map(match => match[1]), expected, `${question.id} の文の ID と同じ`);
      for (const id of question.alsoIds) {
        assert.ok(!sheet.next.includes(id), `${sheet.answerer}: 問い ${question.id} にあわせた ${id} は次に聞くことに無い`);
        assert.ok(!nextPart.includes(`〔${id}〕`), `${sheet.answerer} の回答用紙の次に聞くことに ${id} が無い`);
        checked += 1;
      }
    }
    assert.ok(data.nextTitle.includes(`（${sheet.next.length} 件。`), `${sheet.answerer} の次に聞くことの件数は外した後の数`);
  }
  // 材料の受注担当: 今回の例の問いにあわせた ISS-21・38・60・51 は次に聞くことに無い。
  const order = sheetOf(views, '受注担当');
  const orderData = pageData(views.get(order.page));
  assert.deepEqual(orderData.qs.flatMap(question => question.alsoIds).sort(), ['ISS-21', 'ISS-38', 'ISS-51', 'ISS-60']);
  for (const id of ['ISS-21', 'ISS-38', 'ISS-51', 'ISS-60']) assert.ok(!order.next.includes(id), `受注担当の次に聞くことに ${id} が無い`);
  // 同じ用紙で問いにした未決はあわせないので、材料であわせる未決は 8 件（重ねていた物は overlapped で確かめる）。
  // overlapped は 5 → 4:後で決める重い問いの「決めてよい」の印の行（倉庫担当の ISS-24・ISS-45）が用紙に入り、
  // 目安の時間の 30 分の上限で ISS-22 が次の回に回るため。あわせない判定そのものは上のループで全件を確かめている。
  assert.ok(checked >= 8, `あわせた未決を確かめた（${checked} 件）`);
  assert.ok(overlapped >= 4, `同じ用紙で問いにした未決をあわせなかった例を確かめた（${overlapped} 件）`);
});

test('board の回答の頁のデータは見立て（重い問いの ai・軽い問いの rec）を含まず hasAi・hasRec だけを持ち、見立ては別の表で返す（材料の全部の見立ての文で確かめる）', () => {
  const texts = [];
  for (const answerer of MODEL.answerers) {
    const full = answerPageData(SOURCES, { tier: 3, person: answerer.name });
    const board = renderAnswerPageData(SOURCES, { tier: 3, person: answerer.name });
    assert.ok(full && board, answerer.name);
    assert.equal(board.person, answerer.name);
    assert.equal(board.version, full.sheet.version, '版は作った記録と同じ');
    assert.equal(board.page, full.sheet.page);
    assert.equal(board.sheet, full.data.sheet);
    assert.deepEqual(board.figures, full.data.figs.map(figure => figure.name));
    const views = renderRequirementViews(SOURCES, { tier: 3 });
    for (const name of board.figures) assert.equal(board.svgs[name], views.get(`図/${name}`), `${name} は表示/図/ と同じ`);
    const json = JSON.stringify(board.data);
    for (const question of full.data.qs) {
      const shown = board.data.qs.find(entry => entry.id === question.id);
      assert.ok(!Object.hasOwn(shown, 'ai') && !Object.hasOwn(shown, 'rec'), `${question.id} に ai・rec の鍵が無い`);
      assert.equal(shown.hasAi, question.ai !== null, `${question.id} の hasAi`);
      assert.equal(shown.hasRec, Boolean(question.rec), `${question.id} の hasRec`);
      assert.deepEqual(board.reveals[question.id], { ai: question.ai, rec: question.rec }, `${question.id} の見立ては別の表にある`);
      for (const text of [question.ai?.text, question.rec]) {
        if (typeof text !== 'string' || text.trim() === '') continue;
        texts.push(text);
        assert.ok(!json.includes(text), `${answerer.name} の ${question.id} の見立ての文「${text}」が board のデータに無い`);
      }
      // 問いの ai・rec のほかは file の控えの画面のデータと同じ。
      const { ai, rec, ...rest } = question;
      const { hasAi, hasRec, ...shownRest } = shown;
      assert.deepEqual(shownRest, rest, `${question.id} のほかの欄は同じ`);
    }
  }
  assert.ok(texts.length >= 5, `材料に見立ての文が十分ある（${texts.length} 件）`);
  assert.equal(renderAnswerPageData(SOURCES, { tier: 3, person: '居ない人' }), null);
});

test('答える人の一覧と承認の 1 枚の一覧を返す（board の一覧に使う）。承認できるかは承認の 1 枚の文と同じ', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const record = JSON.parse(views.get('作った記録.json'));
  const pages = listAnswerPages(SOURCES, { tier: 3 });
  assert.deepEqual(pages.map(page => page.person), MODEL.answerers.map(answerer => answerer.name));
  for (const page of pages) {
    const entry = record.answerSheets.find(sheet => sheet.answerer === page.person);
    assert.deepEqual([page.sheet, page.page, page.version, page.questions, page.figures], [entry.sheet, entry.page, entry.version, entry.questions.length, entry.figures]);
    assert.equal(page.heavyQuestions, pageData(views.get(page.page)).qs.filter(question => question.heavy).length);
  }
  const approvals = listApprovalSheets(SOURCES, { tier: 3 });
  assert.deepEqual(approvals.map(entry => entry.md), record.approvalSheets);
  for (const entry of approvals) {
    assert.ok(views.has(entry.html), entry.html);
    const text = views.get(entry.md);
    assert.ok(text.includes(entry.canApprove ? '\n承認できます。\n' : '\nまだ承認できません。\n'), `${entry.unit} の承認できるか`);
    assert.deepEqual(entry.screenAnswers, { board: 0, file: 0 }, '取り込みの記録を渡さなければ 0');
  }
});

test('承認の 1 枚（md・HTML）に、照合の通った取り込みの答えを board の受領あり・控えの道に分けて数えた行を出す。承認できるかの判定は変えない', async t => {
  const dir = await copiedSet(t);
  const root = resolve(dir, '../../..');
  await writeRequirementViews(dir, { tier: 3 });
  const line = counts => `画面からの答え（照合の通った取り込み）: board の受領あり ${counts.board} 件・控えの道 ${counts.file} 件`;
  const before = listApprovalSheets(await readRequirementSources(dir), { tier: 3, answerImportRecord: await readAnswerImportRecordText(dir) });
  for (const entry of before) assert.ok((await readFile(join(dir, '表示', entry.md), 'utf8')).includes(`- ${line({ board: 0, file: 0 })}\n`), `${entry.unit} は 0 件`);
  const exportFor = (person, answers) => {
    const { data } = answerPageData(SOURCES, { tier: 3, person });
    const questions = data.qs.map(question => ({ id: question.id, n: question.n, heavy: question.heavy, choice: null, text: '', who: '', firstChoice: null, sawAi: false, changedAfterAi: false, ...answers[question.id] }));
    return {
      format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person, version: data.version, exportedAt: '2026-12-06T00:00:00.000Z', questions,
      marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: null, note: '' })),
      figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })), figureNote: '', walks: [], walkNote: '', other: '',
      counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [],
    };
  };
  // 経理は file の控えの道で ISS-04 に答え、受注担当は board の道で EX-05 に答える。
  const accounting = join(root, 'accounting.json');
  await writeFile(accounting, JSON.stringify(exportFor('経理', { 'ISS-04': { choice: 'ア', firstChoice: 'ア' } })), 'utf8');
  await importAnswerExport(root, { file: accounting, tier: 3 });
  const { sheet: orderSheet } = answerPageData(SOURCES, { tier: 3, person: '受注担当' });
  const shown = Object.keys(orderSheet.relabels['EX-05']).find(label => orderSheet.relabels['EX-05'][label] === 'A');
  const orderBytes = Buffer.from(JSON.stringify(exportFor('受注担当', { 'EX-05': { choice: shown, firstChoice: shown } })), 'utf8');
  const order = join(root, 'order.json');
  await writeFile(order, orderBytes);
  await mkdir(join(root, 'work'), { recursive: true });
  const receipt = join(root, 'work', 'receipt.json');
  await writeFile(receipt, JSON.stringify({
    schemaVersion: 1, person: '受注担当', version: orderSheet.version, sheet: answerPageData(SOURCES, { tier: 3, person: '受注担当' }).data.sheet, receivedAt: '2026-12-06T00:00:00.000Z',
    exportSha256: createHash('sha256').update(orderBytes).digest('hex'), first: {},
  }), 'utf8');
  await importAnswerExport(root, { file: order, tier: 3, road: 'board', receipt });

  const sources = await readRequirementSources(dir);
  const after = listApprovalSheets(sources, { tier: 3, answerImportRecord: await readAnswerImportRecordText(dir) });
  const total = after.reduce((sum, entry) => ({ board: sum.board + entry.screenAnswers.board, file: sum.file + entry.screenAnswers.file }), { board: 0, file: 0 });
  assert.ok(total.board >= 1 && total.file >= 1, `board と file の両方が数えられる（${JSON.stringify(total)}）`);
  // まとまりごとの数を固定する（材料で、経理が控えの道で ISS-04、受注担当が board の道で EX-05 に答えた時）。
  // ISS-04 は 発送の登録・月次の売上一覧 に、EX-05 は 注文の受付 に及ぶ。答え 1 つはまとまりごとに 1 件と数える。
  assert.deepEqual(Object.fromEntries(after.map(entry => [entry.unit, entry.screenAnswers])), {
    商品の管理: { board: 0, file: 0 },
    注文の受付: { board: 1, file: 0 },
    発送の登録: { board: 0, file: 1 },
    月次の売上一覧: { board: 0, file: 1 },
    安全と運用: { board: 0, file: 0 },
  });
  const model = parseRequirementSet(sources);
  for (const unit of issueUnits(model, 'ISS-04')) assert.ok(after.find(entry => entry.unit === unit).screenAnswers.file >= 1, `ISS-04 のまとまり ${unit} に控えの道の答えがある`);
  for (const unit of unitsOf(model, 'EX-05')) assert.ok(after.find(entry => entry.unit === unit).screenAnswers.board >= 1, `EX-05 のまとまり ${unit} に board の答えがある`);
  for (const entry of after) {
    const md = await readFile(join(dir, '表示', entry.md), 'utf8');
    const page = await readFile(join(dir, '表示', entry.html), 'utf8');
    assert.ok(md.includes(`- ${line(entry.screenAnswers)}\n`), `${entry.unit} の md に数の行`);
    assert.ok(page.includes(`<li>${line(entry.screenAnswers)}</li>`), `${entry.unit} の HTML に数の行`);
    assert.equal(entry.canApprove, before.find(old => old.unit === entry.unit).canApprove, `${entry.unit} の承認できるかは変わらない`);
  }
  // 取り込みの記録を書き換えて照合が通らなくなった節は数えない。
  const recordPath = join(dir, '取り込みの記録.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  record.sections = record.sections.map(section => ({ ...section, sectionSha256: '0'.repeat(64) }));
  const broken = listApprovalSheets(sources, { tier: 3, answerImportRecord: JSON.stringify(record) });
  assert.ok(broken.every(entry => entry.screenAnswers.board === 0 && entry.screenAnswers.file === 0), '照合の通らない節は数えない');
});

test('まだ承認できない承認の 1 枚は、要求の表でも答え待ちの行の文を伏せる（回答用紙で伏せた行の文が出ない）', () => {
  const views = renderRequirementViews(SOURCES, { tier: 3 });
  const approvals = listApprovalSheets(SOURCES, { tier: 3 });
  let checked = 0;
  for (const page of listAnswerPages(SOURCES, { tier: 3 })) {
    const { sheet } = answerPageData(SOURCES, { tier: 3, person: page.person });
    assert.equal(page.hidden, sheet.hidden.length, `${page.person} の伏せた行の数`);
    for (const id of sheet.hidden) {
      const name = MODEL.definitions[id].name;
      for (const entry of approvals.filter(item => !item.canApprove)) {
        const md = views.get(entry.md);
        const html = views.get(entry.html);
        assert.equal(md.includes(name), false, `${entry.md} に ${page.person} の伏せた行 ${id} の文が無い`);
        assert.equal(html.includes(name), false, `${entry.html} に ${page.person} の伏せた行 ${id} の文が無い`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 0, '材料に、まだ承認できない承認の 1 枚と伏せた行がある');
  // 伏せた要求の行は、ID と状態は残し、文だけを伏せる。
  const sheet = views.get(approvals.find(entry => entry.unit === '安全と運用').md);
  assert.match(sheet, /\| （答えの後に書きます） \| REQ-21 \|/);
});
