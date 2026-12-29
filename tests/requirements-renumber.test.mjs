// 2 人以上が別々に要求を足した時の、番号の重なりを直す試験（台本と同じ形・まとめて入った後の続き・途中の取り込み）。
// git は、試験の中の一時フォルダーに作る使い捨てのリポジトリだけで動かす（tests/helpers/renumber-repo.mjs）。
// 動かす側の決め方は requirements-renumber-shared.test.mjs、番号の記録と防ぐ側は requirements-renumber-records.test.mjs、
// --move・失敗・承認・3 人の場面は requirements-renumber-move.test.mjs（同時に回せるように分けている）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NO_DUPLICATES_TEXT, renumberRequirements, renumberSummary } from '../tools/lib/requirements-renumber.mjs';
import { RECORD, SET, addNote, addRequirement, checkErrors, clone, commitAll, duplicateIds, git, gitOk, hasGit, hub, hubTakes, mergeIn, quiet, repository, snapshot } from './helpers/renumber-repo.mjs';

test('台本と同じ形（別々の clone で同じ番号・別の題）: 合わせても衝突せず重なりが両方入り、renumber が共有の枝にまだ無い側だけを振り直す（pull してから push する人の場面）', { skip: !hasGit }, async t => {
  const shared = await hub(t);
  const baseErrors = await checkErrors(shared.root);
  const a = clone(shared, 'a'), b = clone(shared, 'b');
  const first = await addRequirement(a, '売上の訂正を登録する', { views: true });
  commitAll(a, 'a: 要求');
  const second = await addRequirement(b, '月次の一覧を出力する', { views: true });
  assert.deepEqual([second.id, second.acceptance], [first.id, first.acceptance], '別々の clone では、2 人に同じ番号が配られる');
  // b の側には、要求ごとのテスト仕様（名前の頭が同じ番号で題も同じ）と、未決の表からの参照と、語の境を確かめる字がある。
  const stem = second.path.split('/').pop().replace(/\.md$/, '');
  await mkdir(join(b, 'docs/product/tests'), { recursive: true });
  const specTemplate = await readFile(join(repository, 'harness/templates/requirement-tests.md'), 'utf8');
  await writeFile(join(b, `docs/product/tests/${stem}-テスト仕様.md`), specTemplate.replaceAll('{{id}}', second.id).replaceAll('{{title}}', '月次の一覧を出力する').replaceAll('{{updated}}', '2026-12-29').replaceAll('{{createdDate}}', '2026-12-29')
    .replace('{{rows}}', `| TC-01 | 2 | ${second.acceptance} | ローカル | なし | 一覧を開く | 一覧に出る | 未 | 未着手 |`));
  const documentPath = join(b, second.path);
  await addNote(documentPath, `別の語: ${second.id}x と X${second.id} は別の番号。`);
  const issues = join(b, SET, '30-未決.md');
  await writeFile(issues, `${await readFile(issues, 'utf8')}\n補足: ${second.id} の出力の形は後で決める。\n`);
  commitAll(b, 'b: 要求');
  await hubTakes(shared, a);
  // b の人が、push の前に共有の枝を取り込む（自分の commit が先に来る形）。
  gitOk(b, 'fetch', '-q', 'origin');
  const merged = await mergeIn(b, 'origin/main');
  t.diagnostic(`合わせる時にぶつかったのは表示だけ: ${merged.conflicted.length} 件（正本と番号の記録は 0 件）`);
  assert.ok(merged.conflicted.length > 0, '2 人とも表示を作り直していれば、表示はぶつかる（取り込みの途中で作り直して続けた）');
  assert.deepEqual(await duplicateIds(b), [first.acceptance, first.id].sort(), '同じ番号の別の要求が、正本の衝突なしで両方入っている');

  // 見せるだけ（既定）: 何も書かない。
  const before = await snapshot(b);
  const shown = await renumberRequirements(b);
  assert.equal(shown.status, 'planned');
  assert.deepEqual(shown.shared, ['origin/main']);
  assert.deepEqual(shown.renumbered.map(entry => [entry.from, entry.document]), [[first.acceptance, second.path], [first.id, second.path]].sort((x, y) => (x[0] < y[0] ? -1 : 1)), '動かすのは、共有の枝にまだ無い b の文書');
  assert.deepEqual(await snapshot(b), before, '--write が無ければ 1 つも変えない');
  assert.match(renumberSummary(shown).join('\n'), /まだ書いていません.*書くには: node tools\/harness\.mjs requirements renumber --write/);

  // 書く。
  const written = await quiet(() => renumberRequirements(b, { write: true }));
  assert.equal(written.status, 'written');
  const map = new Map(written.renumbered.map(entry => [entry.from, entry.to]));
  const newId = map.get(first.id), newAc = map.get(first.acceptance);
  assert.notEqual(newId, first.id);
  const newPath = second.path.replace(first.id, newId);
  assert.ok(written.renamed.some(entry => entry.from === second.path && entry.to === newPath));
  assert.ok(!existsSync(join(b, second.path)) && existsSync(join(b, newPath)), '要求の文書の名前が新しい番号になる');
  const moved = await readFile(join(b, newPath), 'utf8');
  assert.match(moved, new RegExp(`^id: ${newId}$`, 'm'));
  assert.match(moved, new RegExp(`^- ${newAc}: `, 'm'), '受入条件の番号も新しくなる');
  assert.ok(moved.includes(`別の語: ${first.id}x と X${first.id} は別の番号。`), '語の境: 番号に似た別の語は変えない');
  assert.ok(!new RegExp(`(?<![A-Za-z0-9])${first.id}(?![A-Za-z0-9])`).test(moved), '文書の中に古い番号が残らない');
  const spec = await readFile(join(b, `docs/product/tests/${stem.replace(first.id, newId)}-テスト仕様.md`), 'utf8');
  assert.ok(spec.includes(`\nid: ${newId}\n`) && spec.includes(`| TC-01 | 2 | ${newAc} |`) && !spec.includes(first.id), 'テスト仕様（名前の頭が同じ番号で題も同じファイル）は、名前も中身も新しい番号を指す');
  assert.equal(await readFile(join(b, first.path), 'utf8'), await readFile(join(a, first.path), 'utf8'), '先に共有されていた a の要求は 1 字も変わらない');
  assert.ok(written.remaining.some(entry => entry.document === `${SET}/30-未決.md` && entry.id === first.id && entry.text.includes('出力の形は後で決める')), 'ほかの場所（未決）に残る古い番号は、文書と行の一覧に出る');
  assert.ok(!written.remaining.some(entry => entry.document === first.path), '動かさない側の文書は一覧に入れない');
  // 書き換えた行の一覧: 行番号と前後の文（人か AI が見直せる）。
  const movedLines = moved.split('\n');
  assert.ok(written.rewritten.length > 0 && written.rewritten.every(entry => [newPath, `docs/product/tests/${stem.replace(first.id, newId)}-テスト仕様.md`].includes(entry.document)));
  const idLine = written.rewritten.find(entry => entry.document === newPath && entry.before === `id: ${first.id}`);
  assert.deepEqual([idLine.after, movedLines[idLine.line - 1]], [`id: ${newId}`, `id: ${newId}`], '行番号は、書いた後の文書の行を指す');
  assert.match(renumberSummary(written).join('\n'), /書き換えた行は \d+ 行です（出力の rewritten に、行番号と前後の文）/);
  // 直した後: 重なり 0 件、点検の失敗は合わせる前と同じ（0 件）、番号の記録はきれいな形。
  assert.deepEqual(await duplicateIds(b), []);
  assert.deepEqual(await checkErrors(b), baseErrors);
  assert.deepEqual(baseErrors, [], '材料の組は、点検の失敗が 0 件');
  const record = JSON.parse(await readFile(join(b, RECORD), 'utf8'));
  assert.equal(record.highest.REQ, Number(newId.split('-')[1]));
  // 2 回目: 重なりはありません。何も変えない。
  const after = await snapshot(b);
  const again = await renumberRequirements(b, { write: true });
  assert.equal(again.status, 'none');
  assert.equal(renumberSummary(again)[0], NO_DUPLICATES_TEXT);
  assert.deepEqual(await snapshot(b), after);
});

test('まとめて入った後に同じ枝で続けた場面と、相手を途中で取り込んだ場面: 同じ文書の編集は重なりと見ず、枝の中の重なりは今の組から見つける', { skip: !hasGit }, async t => {
  const shared = await hub(t);
  // まとめて入った後の続き: 自分の要求が共有の枝に 1 つの commit で入り、同じ枝で文を直して取り込む。
  const b = clone(shared, 'b');
  gitOk(b, 'checkout', '-q', '-b', 'topic');
  const own = await addRequirement(b, '月次の一覧を出力する');
  commitAll(b, 'b: 要求');
  gitOk(shared.root, 'fetch', '-q', b, 'topic');
  gitOk(shared.root, 'merge', '-q', '--squash', 'FETCH_HEAD');
  gitOk(shared.root, 'commit', '-q', '-m', 'b の要求（まとめて）');
  const edited = await addNote(join(b, own.path), '補足: 出力は月の初めに行う。');
  commitAll(b, 'b: 続き');
  gitOk(b, 'fetch', '-q', 'origin');
  const merged = git(b, 'merge', '--no-edit', 'origin/main');
  if (merged.status !== 0) { await writeFile(join(b, own.path), edited); commitAll(b, 'b: 取り込み'); }
  const before = await snapshot(b);
  const result = await renumberRequirements(b, { write: true });
  assert.equal(result.status, 'none', '同じ文書（同じパス）の編集は、重なりではない');
  assert.deepEqual(result.renumbered, []);
  assert.deepEqual(await snapshot(b), before, '自分の要求を別の番号でもう 1 つ作らない');
  assert.equal((await readdir(join(b, SET, '要求'))).filter(name => name.startsWith(`${own.id}-`)).length, 1);

  // 途中の取り込み: 別の clone で、相手の要求（同じ番号）が入った共有の枝を途中で取り込み、その後も続ける。
  const c = clone(shared, 'c'), d = clone(shared, 'd');
  gitOk(d, 'checkout', '-q', '-b', 'topic');
  const theirs = await addRequirement(c, '在庫の警告を出す');
  commitAll(c, 'c: 要求');
  const mine = await addRequirement(d, '返品を受け付ける');
  commitAll(d, 'd: 要求');
  assert.equal(mine.id, theirs.id);
  await hubTakes(shared, c);
  gitOk(d, 'fetch', '-q', 'origin');
  await mergeIn(d, 'origin/main');
  await addNote(join(d, mine.path), '補足: 返品の理由を残す。');
  commitAll(d, 'd: 続き');
  await writeFile(join(shared.root, 'メモ.md'), '共有の枝が進む\n');
  commitAll(shared.root, 'hub: 進む');
  gitOk(d, 'fetch', '-q', 'origin');
  assert.ok((await duplicateIds(d)).includes(mine.id), '枝の中に、もう重なりがある');
  const fixed = await quiet(() => renumberRequirements(d, { write: true }));
  assert.equal(fixed.status, 'written');
  assert.ok(fixed.renumbered.every(entry => entry.document === mine.path), '動かすのは、共有の枝に無い自分の側');
  assert.deepEqual(await duplicateIds(d), []);
  assert.deepEqual(await checkErrors(d), []);
});
