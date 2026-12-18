// 答えのファイル（intake brief set --file・intake answer --file）の読み取りと形の検査（tools/lib/answer-input.mjs）。
// 読める場所・名前・大きさ・JSON・rows の形・行の欄を確かめる。台帳は使わない（読み取りの関数だけを呼ぶ）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { ANSWER_FILE_MAX_BYTES, ANSWER_JSON_HINT, ANSWER_ROWS_MAX, parseAnswerRows, readIntakeJsonFile, removeAnswerFile } from '../tools/lib/answer-input.mjs';

const ID = '20261217-000000-000-試験の依頼';
const DIRECTORY = `docs/product/intake/${ID}`;
const temporaryBase = await realpath(tmpdir());
const FIELDS = ['item', 'quote', 'answer', 'key', 'ask', 'via', 'source', 'actor'];
const destination = row => `${row.item}${row.key ? `「${row.key}」` : ''}`;

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-answer-input-'));
  t.after(async () => {
    assert.ok(root.startsWith(temporaryBase + sep));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  await mkdir(join(root, DIRECTORY, 'sub'), { recursive: true });
  await writeFile(join(root, DIRECTORY, 'intake.json'), '{}');
  return root;
}
const refuse = reason => new Error(`断り: ${reason}。台帳は変えていません。`);
// 答えのファイルの読み方（intake.mjs が渡すのと同じ決まり: 直下だけ・symlink を断る・記録済みの整理した骨子を断る）。
const read = (root, file, extra = {}) => readIntakeJsonFile(root, file, { intakeId: ID, label: '答えのファイル', pathLabel: 'answer file', refuse, direct: true, noLinks: true,
  reserved: { [`${DIRECTORY}/outline.json`]: '整理した骨子として記録済みのファイルは指定できません' }, jsonHint: `。${ANSWER_JSON_HINT}`, ...extra });
const put = async (root, name, content) => { await writeFile(join(root, DIRECTORY, name), content); return `${DIRECTORY}/${name}`; };
const parse = value => parseAnswerRows(value, { fields: FIELDS, required: ['item'], destination });
const ROWS = { rows: [{ item: 'B-04', quote: '売上は販売管理の表にあります。' }] };

test('答えのファイルは、依頼の記録のフォルダーの直下の .json だけを読む（外・下の階・.json でない・intake.json・記録済みの整理した骨子は断る）', async t => {
  const root = await project(t);
  await mkdir(join(root, 'work'), { recursive: true });
  await writeFile(join(root, 'work/answers.json'), JSON.stringify(ROWS));
  await assert.rejects(read(root, 'work/answers.json'), /答えのファイルは、依頼の記録のフォルダー（.+）の直下の \.json に書きます（指定: work\/answers\.json）/);
  await writeFile(join(root, DIRECTORY, 'sub/answers.json'), JSON.stringify(ROWS));
  await assert.rejects(read(root, `${DIRECTORY}/sub/answers.json`), /直下の \.json に書きます（下の階のフォルダーの中は読みません/);
  await assert.rejects(read(root, await put(root, 'answers.txt', JSON.stringify(ROWS))), /直下の \.json に書きます/);
  await assert.rejects(read(root, `${DIRECTORY}/intake.json`), /依頼の記録（intake\.json）そのものは指定できません/);
  await assert.rejects(read(root, `${DIRECTORY}/Intake.json`), /依頼の記録（intake\.json）そのものは指定できません/);
  await put(root, 'outline.json', JSON.stringify(ROWS));
  await assert.rejects(read(root, `${DIRECTORY}/outline.json`), /整理した骨子として記録済みのファイルは指定できません/);
  await assert.rejects(read(root, `${DIRECTORY}/OUTLINE.JSON`), /整理した骨子として記録済みのファイルは指定できません/, '大文字と小文字が違う書き方も断る');
});

test('無いファイル・フォルダー・64KB 超え・JSON でないファイル・秘密の形のある本文を断り、JSON の失敗の文に \\ と " の書き方を添える', async t => {
  const root = await project(t);
  await assert.rejects(read(root, `${DIRECTORY}/answers.json`), /ファイルが見つかりません（.+answers\.json）/);
  await mkdir(join(root, DIRECTORY, 'folder.json'));
  await assert.rejects(read(root, `${DIRECTORY}/folder.json`), /ファイルではありません/);
  const big = await put(root, 'big.json', JSON.stringify({ rows: [{ item: 'B-04', quote: 'あ'.repeat(ANSWER_FILE_MAX_BYTES) }] }));
  await assert.rejects(read(root, big), new RegExp(`ファイルが大きすぎます（\\d+ バイト。上限 ${ANSWER_FILE_MAX_BYTES} バイト）`));
  const broken = await put(root, 'broken.json', '{ "rows": [ { "item": "B-04", "quote": "C:\\work にあります" } ] }');
  await assert.rejects(read(root, broken), error => {
    assert.match(error.message, /JSON として読めません/);
    assert.ok(error.message.includes('人の言葉の中の \\ と " は、JSON の決まりで \\\\・\\" と書きます'), error.message);
    return true;
  });
  const secret = await put(root, 'secret.json', JSON.stringify({ rows: [{ item: 'B-04', quote: `接続は password=${'x'.repeat(12)} です。` }] }));
  await assert.rejects(read(root, secret), /Possible secret detected/);
});

test('symlink の答えのファイルは断る（作れない環境では飛ばす）', async t => {
  const root = await project(t);
  await mkdir(join(root, 'work'), { recursive: true });
  await writeFile(join(root, 'work/real.json'), JSON.stringify(ROWS));
  try { await symlink(join(root, 'work/real.json'), join(root, DIRECTORY, 'link.json'), 'file'); }
  catch (error) { t.skip(`symlink を作れない環境（${error.code}）`); return; }
  await assert.rejects(read(root, `${DIRECTORY}/link.json`), /symlink・junction は読みません/);
});

test('先頭の BOM と CRLF のあるファイルは読め、読んだバイト列の sha256 を返す。同じ中身の時だけ消す', async t => {
  const root = await project(t);
  const file = await put(root, 'answers.json', `\uFEFF{\r\n  "rows": [\r\n    { "item": "B-04", "quote": "売上は販売管理の表にあります。" }\r\n  ]\r\n}\r\n`);
  const result = await read(root, file);
  assert.deepEqual(result.parsed, ROWS);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.equal(result.relativePath, file);
  assert.deepEqual(parse(result.parsed), { rows: ROWS.rows, problems: [] });
  // 読んだ後に中身が変わっていたら消さない。
  await writeFile(join(root, file), JSON.stringify({ rows: [] }));
  const kept = await removeAnswerFile(result);
  assert.equal(kept.deleted, false);
  assert.match(kept.reason, /中身が変わっていたので、消していません/);
  assert.ok(existsSync(join(root, file)));
  const again = await read(root, file);
  assert.deepEqual(await removeAnswerFile(again), { path: file, deleted: true });
  assert.ok(!existsSync(join(root, file)));
  // 既に無いファイルでも例外にしない（記録は成功のまま）。
  assert.equal((await removeAnswerFile(again)).deleted, false);
});

test('rows の形: 上の階に rows 以外の欄・rows が無い・空の配列・41 行を断る', () => {
  assert.match(parse({ rows: ROWS.rows, note: 'x' }).problems.join('\n'), /上の階に書けるのは rows だけです（知らない欄: note）/);
  assert.match(parse({}).problems.join('\n'), /rows（行の配列）がありません/);
  assert.match(parse([ROWS.rows[0]]).problems.join('\n'), /上の階は \{ "rows": \[ … \] \} の形にします/);
  assert.match(parse({ rows: [] }).problems.join('\n'), /rows に行がありません/);
  const many = count => ({ rows: Array.from({ length: count }, (_, at) => ({ item: 'B-06', key: `語 ${at}`, quote: '引用。' })) });
  assert.equal(parse(many(ANSWER_ROWS_MAX)).rows.length, 40, '40 行までは通る');
  const over = parse(many(ANSWER_ROWS_MAX + 1));
  assert.equal(over.rows, null);
  assert.match(over.problems.join('\n'), /rows が 41 行あります（上限 40 行/);
});

test('行の形: 知らない欄・文字列でない値・必須の欄の無い行・同じ行き先の 2 行を断り、理由の文に行の番号（1 から）が入る', () => {
  const result = parse({ rows: [
    { item: 'B-04', quote: '引用。' },
    { item: 'B-05', quote: '引用。', note: 'x' },
    { item: 'B-06', key: '地域', answer: 3 },
    { item: 'B-07', key: '仮定', quote: ['a'] },
    { quote: '引用。' },
    { item: 'B-04', quote: '別の引用。' },
    'B-01',
  ] });
  assert.equal(result.rows, null);
  const text = result.problems.join('\n');
  assert.match(text, /行 2: 知らない欄があります（note）/);
  assert.match(text, /行 3: 値は文字列だけです（文字列でない欄: answer）/);
  assert.match(text, /行 4: 値は文字列だけです（文字列でない欄: quote）/);
  assert.match(text, /行 5: item が要ります/);
  assert.match(text, /行 6: 行 1 と同じ行き先（B-04）です/);
  assert.match(text, /行 7: 行は \{ "欄": "値" \} の形にします/);
  assert.ok(!/行 1:/.test(text), '合っている行は挙げない');
  // 行を複数持つ項目は、語（key）が違えば別の行き先。
  assert.equal(parse({ rows: [{ item: 'B-06', key: '地域', quote: 'a。' }, { item: 'B-06', key: '異常', quote: 'b。' }] }).rows.length, 2);
  assert.match(parse({ rows: [{ item: 'B-06', key: '地域', quote: 'a。' }, { item: 'B-06', key: '地域', quote: 'b。' }] }).problems.join('\n'), /行 2: 行 1 と同じ行き先（B-06「地域」）/);
});
