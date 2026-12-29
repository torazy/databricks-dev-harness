// 番号の記録（衝突させない・大きい方で読む・上限）と、防ぐ側（ほかの枝・作業場所の番号の次から採る）の試験。
// git は、試験の中の一時フォルダーに作る使い捨てのリポジトリだけで動かす（tests/helpers/renumber-repo.mjs）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ID_RECORD_LIMIT, allocateIds, allocateRequirementIds, createRequirementDocument } from '../tools/lib/product-documents.mjs';
import { otherRecordsHighest, parseIdRecordText } from '../tools/lib/requirements-id-sources.mjs';
import { readDuplicateIds } from '../tools/lib/requirements-duplicates.mjs';
import { renumberRequirements } from '../tools/lib/requirements-renumber.mjs';
import { RECORD, SET, UNIT, addRequirement, clone, commitAll, git, gitOk, hasGit, hub, hubTakes, plainProject, quiet, recordOf, repository, scratch } from './helpers/renumber-repo.mjs';

test('番号の記録は、種類が違う採番でも同じ種類の採番でも衝突せず、大きい方で読まれ、次の採番できれいな形に戻る', { skip: !hasGit }, async t => {
  const shared = await hub(t);
  const a = clone(shared, 'a'), b = clone(shared, 'b');
  const base = (await recordOf(shared.root)).highest;
  await allocateRequirementIds(a, { kinds: 'ISS=1,AC=3' });
  commitAll(a, 'a: 採番');
  await allocateRequirementIds(b, { kinds: 'NF=2,AC=1' });
  commitAll(b, 'b: 採番');
  await hubTakes(shared, a);
  gitOk(b, 'fetch', '-q', 'origin');
  const merged = git(b, 'merge', '--no-edit', 'origin/main');
  assert.equal(merged.status, 0, `隣の行（種類が違う採番）でも衝突しない: ${merged.stdout}${merged.stderr}`);
  const text = await readFile(join(b, RECORD), 'utf8');
  assert.doesNotMatch(text, /^(<{7}|>{7})/m);
  const read = parseIdRecordText(text);
  assert.equal(read.error, undefined);
  assert.deepEqual({ AC: read.highest.AC, ISS: read.highest.ISS, NF: read.highest.NF }, { AC: base.AC + 3, ISS: base.ISS + 1, NF: base.NF + 2 }, '両側の大きい方');
  const next = await allocateRequirementIds(b, { kinds: 'AC=1,ISS=1' });
  assert.deepEqual(next.ids, { AC: [`AC-${base.AC + 4}`], ISS: [`ISS-${base.ISS + 2}`] });
  const clean = JSON.parse(await readFile(join(b, RECORD), 'utf8'));
  assert.deepEqual({ AC: clean.highest.AC, ISS: clean.highest.ISS, NF: clean.highest.NF }, { AC: base.AC + 4, ISS: base.ISS + 2, NF: base.NF + 2 }, '次の採番が、きれいな JSON に書き戻す');
  assert.equal((await readFile(join(b, RECORD), 'utf8')).match(/"AC"/g).length, 1);

  // .gitattributes の行が無いと、同じ場面で衝突する（行が効いている事の確かめ）。印が残った記録も、大きい方で読める。
  const plain = await hub(t, { attributes: false });
  const p = clone(plain, 'p'), q = clone(plain, 'q');
  await allocateRequirementIds(p, { kinds: 'ISS=1' });
  commitAll(p, 'p');
  await allocateRequirementIds(q, { kinds: 'NF=2' });
  commitAll(q, 'q');
  await hubTakes(plain, p);
  gitOk(q, 'fetch', '-q', 'origin');
  assert.notEqual(git(q, 'merge', '--no-edit', 'origin/main').status, 0, '行が無ければ衝突する');
  const marked = await readFile(join(q, RECORD), 'utf8');
  assert.match(marked, /^<{7}/m);
  const tolerant = parseIdRecordText(marked);
  assert.equal(tolerant.merged, true);
  assert.deepEqual({ ISS: tolerant.highest.ISS, NF: tolerant.highest.NF }, { ISS: base.ISS + 1, NF: base.NF + 2 });
  const found = await readDuplicateIds(q);
  assert.equal(found.recordMarkers, true);
  const rewritten = await renumberRequirements(q, { write: true });
  assert.equal(rewritten.record, 'rewritten');
  assert.deepEqual(JSON.parse(await readFile(join(q, RECORD), 'utf8')).highest.NF, base.NF + 2, 'renumber --write が、番号の記録をきれいな形で書き戻す');
});

test('1 行に書かれた番号の記録で同じ種類が 2 回ある時は、後の方ではなく大きい方を読む', () => {
  const one = parseIdRecordText('{"schemaVersion":1,"highest":{"AC":9,"REQ":3,"AC":5}}');
  assert.deepEqual([one.highest, one.merged], [{ AC: 9, REQ: 3 }, true]);
  const spread = parseIdRecordText('{ "schemaVersion": 1, "highest": { "AC": 5, "AC": 12,\n  "REQ": 3 } }\n');
  assert.deepEqual([spread.highest, spread.merged], [{ AC: 12, REQ: 3 }, true]);
  assert.deepEqual(parseIdRecordText('{"schemaVersion":1,"highest":{"AC":9,"REQ":3}}'), { highest: { AC: 9, REQ: 3 }, merged: false }, '同じ種類が 1 回ずつなら、今までどおり');
  assert.equal(parseIdRecordText('{"schemaVersion":2,"highest":{"AC":9,"AC":5}}').error, 'shape', '形の違う記録は、今までどおり止める');
});

test('防ぐ: 同じリポジトリの別の枝・別の作業場所で配った番号の次から採り、その事を 1 行で言う。git の無い案件では今のとおり', { skip: !hasGit }, async t => {
  const shared = await hub(t);
  const root = shared.root;
  const base = (await recordOf(root)).highest;
  gitOk(root, 'checkout', '-q', '-b', 'person-a');
  const first = await addRequirement(root, '売上の訂正を登録する');
  commitAll(root, 'a');
  gitOk(root, 'checkout', '-q', 'main');
  gitOk(root, 'checkout', '-q', '-b', 'person-b');
  assert.equal((await recordOf(root)).highest.REQ, base.REQ, '枝 b の手元の記録は、枝 a の採番を知らない');
  const lines = [];
  const second = await quiet(() => createRequirementDocument(root, { unit: UNIT, title: '月次の一覧を出力する' }), lines);
  assert.equal(first.id, `REQ-${base.REQ + 1}`);
  assert.equal(second.id, `REQ-${base.REQ + 2}`, '別の枝で配った番号の次から採る');
  assert.equal(second.acceptance, `AC-${base.AC + 2}`);
  assert.ok(lines.some(line => line === `ほかの枝か作業場所で ${first.id} まで使われているので、その次の番号から採りました。`), lines.join('\n'));
  commitAll(root, 'b');
  // ほかの作業場所の、commit の前の採番も見える。
  const other = join(shared.base, 'wt');
  gitOk(root, 'worktree', 'add', '-q', '-b', 'person-c', other, 'main');
  const inOther = await quiet(() => allocateRequirementIds(other, { kind: 'REQ' }));
  assert.deepEqual(inOther.ids, [`REQ-${base.REQ + 3}`]);
  const back = await quiet(() => allocateRequirementIds(root, { kind: 'REQ' }));
  assert.deepEqual(back.ids, [`REQ-${base.REQ + 4}`], 'ほかの作業場所のまだ commit していない記録も読む');
  const seen = otherRecordsHighest(root);
  assert.equal(seen.unread, null);
  assert.ok(seen.read >= 3);

  // ほかの枝の読みが時間切れの時: この作業場所の番号だけで採り、読めなかった事を 1 行で言う（時間の上限を 0 にして起こす）。
  const ahead = await quiet(() => allocateRequirementIds(other, { kind: 'REQ' }));
  assert.deepEqual(ahead.ids, [`REQ-${base.REQ + 5}`]);
  const late = [];
  const alone = await quiet(() => allocateIds(root, { REQ: 1 }, { othersTimeoutMs: 0 }), late);
  assert.deepEqual(alone.REQ, ahead.ids, '読めない時は、今のとおり手元の番号の次（ほかの作業場所の番号は見えていない）');
  assert.deepEqual(late, ['ほかの枝と作業場所の番号の記録を読めなかったので（時間切れ）、この作業場所の番号だけで採りました。合わせる時に番号が重なっていれば npm run harness:check が知らせます。']);
  assert.equal(otherRecordsHighest(root, { timeoutMs: 0 }).unread, '時間切れ');

  // git の無い案件（根に .git が無い）: 何も読まず、今のとおりの番号。stderr にも何も出さない。
  const bare = await plainProject(t);
  assert.deepEqual(otherRecordsHighest(bare), { highest: {}, read: 0, ignored: [], unread: null });
  const silent = [];
  const plain = await quiet(() => allocateRequirementIds(bare, { kind: 'REQ', count: 2 }), silent);
  assert.deepEqual(plain.ids, [`REQ-${base.REQ + 1}`, `REQ-${base.REQ + 2}`]);
  assert.deepEqual(silent, []);
  // 案件の根が git の根でない（上のフォルダーが別のリポジトリ）: 外のリポジトリを読まない。
  const inner = join(root, 'tmp-inner');
  await mkdir(join(inner, 'docs/product'), { recursive: true });
  await cp(join(repository, 'tests/fixtures/requirements-v3'), join(inner, SET), { recursive: true });
  assert.deepEqual(otherRecordsHighest(inner), { highest: {}, read: 0, ignored: [], unread: null });
});

test('番号の上限: ほかの枝の記録の値が上限ちょうど以上の時は採らずに 1 行で言い、上限を超える番号は配らずに断る', { skip: !hasGit }, async t => {
  const shared = await hub(t);
  const root = shared.root;
  const base = (await recordOf(root)).highest;
  // ほかの枝に、上限ちょうどの値を持つ記録がある。
  gitOk(root, 'checkout', '-q', '-b', 'broken');
  await writeFile(join(root, RECORD), `${JSON.stringify({ schemaVersion: 1, highest: { ...base, REQ: ID_RECORD_LIMIT, AC: base.AC + 7 } }, null, 2)}\n`);
  commitAll(root, '異常な値');
  gitOk(root, 'checkout', '-q', 'main');
  const lines = [];
  const got = await quiet(() => allocateRequirementIds(root, { kinds: 'REQ=1,AC=1' }), lines);
  assert.deepEqual(got.ids, { REQ: [`REQ-${String(base.REQ + 1).padStart(2, '0')}`], AC: [`AC-${String(base.AC + 8).padStart(2, '0')}`] }, '異常な値は採らず、ほかの種類は今までどおり次から採る');
  assert.equal(lines.filter(line => line.startsWith(`ほかの枝か作業場所の番号の記録に、上限（${ID_RECORD_LIMIT}）以上の番号（REQ）があるので、その値は採りませんでした。`)).length, 1, lines.join('\n'));
  assert.deepEqual(otherRecordsHighest(root).ignored, ['REQ']);
  const again = await quiet(() => allocateRequirementIds(root, { kind: 'REQ' }));
  assert.deepEqual(again.ids, [`REQ-${String(base.REQ + 2).padStart(2, '0')}`], '次の採番も止まらない（記録は読める形のまま）');
  assert.equal((await recordOf(root)).error, undefined);

  // 手元の記録が上限に届いている時: 配らずに断り、記録は 1 字も変えない。
  const full = `${JSON.stringify({ schemaVersion: 1, highest: { ...base, NF: ID_RECORD_LIMIT - 1 } }, null, 2)}\n`;
  await writeFile(join(root, RECORD), full);
  await assert.rejects(quiet(() => allocateRequirementIds(root, { kind: 'NF', count: 2 })), new RegExp(`番号の上限（${ID_RECORD_LIMIT}）を超えるため、NF の番号を配れません。`));
  assert.equal(await readFile(join(root, RECORD), 'utf8'), full);
  const edge = await quiet(() => allocateRequirementIds(root, { kind: 'NF' }));
  assert.deepEqual(edge.ids, [`NF-${ID_RECORD_LIMIT}`], '上限ちょうどまでは配る');
  assert.equal((await recordOf(root)).error, undefined, '書いた記録は読める');
});

test('依頼の作成（intake create から展開まで）を 2 人が別の枝で打つ: 後から打つ人の番号は、先の人の枝の番号の次から始まり、その事を 1 行で言う', { skip: !hasGit }, async t => {
  const { createThroughBrief } = await import('./helpers/intake-human.mjs');
  const { installWorkloadCatalog } = await import('./helpers/workloads.mjs');
  const root = join(await scratch(t), 'project');
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: '売上の業務' }));
  await writeFile(join(root, '.gitignore'), '*.lock\n.create/\n');
  gitOk(join(root, '..'), 'init', '-q', '-b', 'main', root);
  commitAll(root, 'base');
  const numbers = async () => (await readdir(join(root, SET, '要求'))).map(name => Number(/^REQ-(\d+)-/.exec(name)[1])).sort((x, y) => x - y);
  // 1 人目（枝 person-a）。
  gitOk(root, 'checkout', '-q', '-b', 'person-a');
  await quiet(() => createThroughBrief(root, { title: '売上訂正', summary: '売上訂正を登録でき、部門別の推移を分析できるアプリを作って', workload: ['api'], tier: '2' }));
  const first = { numbers: await numbers(), record: (await recordOf(root)).highest };
  assert.ok(first.numbers.length > 0);
  commitAll(root, 'a: 依頼');
  // 2 人目（main から切った枝 person-b。手元には 1 人目の物は無い）。
  gitOk(root, 'checkout', '-q', 'main');
  gitOk(root, 'checkout', '-q', '-b', 'person-b');
  assert.equal(git(root, 'ls-files', '--error-unmatch', RECORD).status, 1, '2 人目の枝には、まだ番号の記録が無い');
  const lines = [];
  await quiet(() => createThroughBrief(root, { title: '在庫照会', summary: '在庫の数を照会でき、倉庫別の推移を分析できるアプリを作って', workload: ['api'], tier: '2' }), lines);
  const second = { numbers: await numbers(), record: (await recordOf(root)).highest };
  assert.ok(second.numbers.length > 0 && second.numbers[0] > first.numbers.at(-1), `2 人目の要求の番号（${second.numbers}）は、1 人目（${first.numbers}）の次から`);
  assert.ok(second.record.REQ > first.record.REQ && second.record.AC > first.record.AC);
  assert.ok(lines.some(line => /^ほかの枝か作業場所で .* まで使われているので、その次の番号から採りました。$/.test(line)), lines.join('\n'));
});
