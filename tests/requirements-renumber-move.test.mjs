// 番号の重なりを直す道具が、決められない時に止まる事・--move で選ぶ事・範囲の書き方で止まる事・途中の失敗で元に戻る事・承認の知らせと、3 人の場面の試験。
// git を使うのは、remote の無いリポジトリの 1 本と 3 人の場面だけ（tests/helpers/renumber-repo.mjs）。ほかは、形 3 の正本の組の写しだけで確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renumberRequirements, renumberSummary } from '../tools/lib/requirements-renumber.mjs';
import { SET, addNote, addRequirement, addTwin, clone, commitAll, duplicateIds, gitOk, hasGit, hub, hubTakes, mergeIn, plainProject, quiet, recordOf, repository, scratch, snapshot } from './helpers/renumber-repo.mjs';

const numberOf = id => Number(id.split('-').pop());
const pad = number => String(number).padStart(2, '0');

test('道具が決められない時は 2 つの文書を見せて止まり、--move で選ぶ。書き込みの途中で失敗したら元に戻る。表の行の重なりは場所を出すだけ', { skip: !hasGit }, async t => {
  // 共有の枝が無いリポジトリ（remote なし）に、同じ番号の要求の文書が 2 つある。
  const shared = await hub(t);
  const root = shared.root;
  const first = await addRequirement(root, '売上の訂正を登録する');
  const text = await readFile(join(root, first.path), 'utf8');
  const twin = await addTwin(root, first, '売上の訂正を登録する', '月次の一覧を出力する');
  commitAll(root, '重なり');
  const before = await snapshot(root);
  const stopped = await renumberRequirements(root, { write: true });
  assert.equal(stopped.status, 'undecided');
  assert.deepEqual(stopped.shared, [], 'remote が無ければ、共有の枝は分からない');
  assert.deepEqual(stopped.undecided.map(entry => entry.id).sort(), [first.acceptance, first.id].sort());
  assert.deepEqual(stopped.undecided.find(entry => entry.id === first.id).places.map(place => place.document).sort(), [first.path, twin].sort(), '2 つの文書を見せる');
  assert.match(stopped.undecided[0].reason, /共有の枝（取得済みの remote の既定の枝）が分からないので、動かす側を道具が決められません。.*--move <文書> で選びます/);
  assert.deepEqual(await snapshot(root), before, '決められない時は何も書かない');
  await assert.rejects(renumberRequirements(root, { move: `${SET}/00-目的と範囲.md` }), /重なった番号を持つ要求の文書ではありません/);

  // 書き込みの途中の失敗: 2 つ目の書き込みで失敗させると、中身・名前・番号の記録が元に戻る。
  await mkdir(join(root, 'docs/product/tests'), { recursive: true });
  const twinStem = twin.split('/').pop().replace(/\.md$/, '');
  await writeFile(join(root, `docs/product/tests/${twinStem}-テスト仕様.md`), `# ${twinStem}\n\n${first.id} を確かめる。\n`);
  const prepared = await snapshot(root);
  let calls = 0;
  const { atomicWrite } = await import('../tools/lib/shared.mjs');
  const failing = async (path, content) => { calls += 1; if (calls === 2) throw new Error('試験の失敗'); return atomicWrite(path, content); };
  await assert.rejects(quiet(() => renumberRequirements(root, { write: true, move: twin, writeFile: failing })), /書き込みの途中で失敗しました（試験の失敗）。文書と番号の記録は元に戻しました。/);
  assert.equal(calls, 2);
  assert.deepEqual(await snapshot(root), prepared, '途中で失敗したら、全部のファイルの中身と名前が元に戻る');

  // --move で選ぶと書く。
  const moved = await quiet(() => renumberRequirements(root, { write: true, move: twin }));
  assert.equal(moved.status, 'written');
  assert.ok(moved.renumbered.every(entry => entry.document === twin));
  assert.equal(moved.renamed.length, 2);
  assert.equal(await readFile(join(root, first.path), 'utf8'), text, '選ばなかった側は変わらない');
  assert.deepEqual(await duplicateIds(root), []);

  // 表の行の重なり（同じ文書の中）: 道具は書き換えず、場所と理由を出す。
  const issues = join(root, SET, '30-未決.md');
  const issueText = await readFile(issues, 'utf8');
  const row = issueText.split('\n').find(line => /^\|.*\bISS-\d+\b/.test(line));
  await writeFile(issues, issueText.replace(`${row}\n`, `${row}\n${row}\n`));
  const tableBefore = await snapshot(root);
  const table = await renumberRequirements(root, { write: true });
  assert.equal(table.status, 'undecided');
  assert.match(table.undecided[0].reason, /表の行か、同じ文書の中の重なりです。道具は書き換えません/);
  assert.deepEqual(await snapshot(root), tableBefore);
});

test('同じ番号の要求の文書が 3 つある時: --move で選んだ 1 つだけを動かし、残りの重なりは、もう 1 回の --move で直す', async t => {
  const root = await plainProject(t);
  const first = await addRequirement(root, '売上の訂正を登録する');
  const second = await addTwin(root, first, '売上の訂正を登録する', '月次の一覧を出力する');
  const third = await addTwin(root, first, '売上の訂正を登録する', '在庫の警告を出す');
  const firstText = await readFile(join(root, first.path), 'utf8'), secondText = await readFile(join(root, second), 'utf8');
  const stopped = await renumberRequirements(root);
  assert.equal(stopped.status, 'undecided');
  assert.deepEqual(stopped.undecided.find(entry => entry.id === first.id).places.map(place => place.document).sort(), [first.path, second, third].sort(), '3 つの文書を見せる');
  const one = await quiet(() => renumberRequirements(root, { write: true, move: third }));
  assert.equal(one.status, 'written');
  assert.ok(one.renumbered.length === 2 && one.renumbered.every(entry => entry.document === third), '動かすのは、選んだ 1 つだけ');
  assert.deepEqual([await readFile(join(root, first.path), 'utf8'), await readFile(join(root, second), 'utf8')], [firstText, secondText], '選ばなかった 2 つは 1 字も変わらない');
  assert.deepEqual(await duplicateIds(root), [first.acceptance, first.id].sort(), '残りの 2 つの重なりは、まだある');
  const two = await quiet(() => renumberRequirements(root, { write: true, move: second }));
  assert.equal(two.status, 'written');
  assert.ok(two.renumbered.every(entry => entry.document === second));
  const used = [...one.renumbered, ...two.renumbered].map(entry => entry.to);
  assert.equal(new Set(used).size, 4, `2 回の新しい番号は重ならない: ${used}`);
  assert.equal(await readFile(join(root, first.path), 'utf8'), firstText);
  assert.deepEqual(await duplicateIds(root), []);
  assert.equal((await readdir(join(root, SET, '要求'))).filter(name => name.startsWith(`${first.id}-`)).length, 1);
});

test('範囲の書き方（両側とも番号の形・右が数字だけの形。〜・～・~・- でつなぐ）が動かす番号に掛かる時は、書く前に止めて文書と行を言う。掛からない範囲と、文書の名前の中の数字は止めない', async t => {
  const root = await plainProject(t);
  const first = await addRequirement(root, '売上の訂正を登録する');
  // 題が数字で始まる文書（名前が「番号-数字…」になる。範囲と見ない事を確かめる）。
  const twin = await addTwin(root, first, '売上の訂正を登録する', '3月の一覧を出力する');
  const twinStem = twin.split('/').pop().replace(/\.md$/, '');
  const base = await readFile(join(root, twin), 'utf8');
  const n = numberOf(first.acceptance);
  const ranges = {
    '両側とも番号の形（〜）': `${first.acceptance}〜AC-${pad(n + 3)}`,
    '右が数字だけの形（〜）': `${first.acceptance}〜${pad(n + 3)}`,
    '右が数字だけの形（全角の ～）': `${first.acceptance}～${pad(n + 3)}`,
    '右が数字だけの形（~）': `${first.acceptance} ~ ${pad(n + 3)}`,
    '右が数字だけの形（-）': `${first.acceptance}-${pad(n + 3)}`,
    '両側とも番号の形（-）': `${first.acceptance} - AC-${pad(n + 3)}`,
    '動かす番号が右の端': `AC-${pad(n - 2)}〜${pad(n)}`,
    '動かす番号が範囲の中': `AC-${pad(n - 2)}〜AC-${pad(n + 2)}`,
  };
  for (const [name, range] of Object.entries(ranges)) {
    await writeFile(join(root, twin), base);
    await addNote(join(root, twin), `確かめる範囲は ${range} です。`);
    const before = await snapshot(root);
    const line = before[twin].split('\n').findIndex(text => text.includes('確かめる範囲は')) + 1;
    const stopped = await renumberRequirements(root, { write: true, move: twin });
    assert.equal(stopped.status, 'undecided', name);
    assert.deepEqual(stopped.renumbered, [], name);
    const problem = stopped.undecided.find(entry => entry.id === null);
    assert.deepEqual(problem?.places, [{ document: twin, line }], `${name}: 文書と行を言う`);
    assert.ok(problem.reason.includes('範囲を 1 つずつの番号に書き直してから、もう一度実行します') && problem.reason.includes(range), `${name}: ${problem.reason}`);
    assert.deepEqual(await snapshot(root), before, `${name}: 1 字も書かない（幅の変わる書き換えをしない）`);
    assert.match(renumberSummary(stopped, { write: true }).join('\n'), /道具が決められない重なりが \d+ 件あります/);
  }
  // 掛からない範囲・文書の名前の中の「番号-数字」・相手の要求を指す引用・コードの塊: 止めずに書き、書き換えた行を一覧に出す。
  await writeFile(join(root, twin), base);
  await addNote(join(root, twin), `ほかの範囲 AC-${pad(n - 3)}〜AC-${pad(n - 1)} と AC-${pad(n + 10)}〜${pad(n + 14)} は関係しない。この文書は ${twinStem}.md。\n\n> 引用: 相手の ${first.id}（売上の訂正）とは別。\n\n\`\`\`\nSELECT '${first.id}' -- code\n\`\`\``);
  const written = await quiet(() => renumberRequirements(root, { write: true, move: twin }));
  assert.equal(written.status, 'written');
  const newId = written.renumbered.find(entry => entry.from === first.id).to;
  const movedPath = twin.replace(first.id, newId);
  const moved = await readFile(join(root, movedPath), 'utf8');
  assert.ok(moved.includes(`ほかの範囲 AC-${pad(n - 3)}〜AC-${pad(n - 1)} と AC-${pad(n + 10)}〜${pad(n + 14)} は関係しない。この文書は ${twinStem.replace(first.id, newId)}.md。`), '掛からない範囲は 1 字も変えず、文書の名前は新しい番号になる');
  const lines = moved.split('\n');
  for (const text of [`> 引用: 相手の ${newId}（売上の訂正）とは別。`, `SELECT '${newId}' -- code`]) {
    const entry = written.rewritten.find(found => found.after === text);
    assert.ok(entry && entry.document === movedPath && lines[entry.line - 1] === text && entry.before === text.replace(newId, first.id), `書き換えた行の一覧に、行番号と前後の文がある: ${text}`);
  }
  assert.ok(written.rewritten.every(entry => entry.document === movedPath && lines[entry.line - 1].trim() === entry.after && entry.before !== entry.after), '一覧の行番号は、書いた後の文書の行を指す');
  assert.equal(written.rewrittenOmitted, 0);
  assert.match(renumberSummary(written).join('\n'), /相手の要求を指して書いた古い番号（引用・コードの塊など）も新しい番号になるので、行を読んで確かめてください。/);
  assert.deepEqual(await duplicateIds(root), []);
});

test('承認済みの要求の文書を動かす時は、承認の取り直しが要る事を出力で言う（承認していない側を動かす時は言わない）', async t => {
  const { answerAsHuman, approveAsHuman, createThroughBrief, fillRequirementTemplate } = await import('./helpers/intake-human.mjs');
  const { installWorkloadCatalog } = await import('./helpers/workloads.mjs');
  const root = join(await scratch(t), 'project');
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: '売上の業務' }));
  const first = await createThroughBrief(root, { title: '売上訂正', summary: '売上訂正を登録でき、部門別の推移を分析できるアプリを作って', workload: ['api'], tier: '2' });
  for (const question of first.questions) if (question.status !== 'answered') await answerAsHuman(root, { id: first.id, question: question.id, answer: `合成の回答（${question.id}）` });
  await fillRequirementTemplate(root);
  await approveAsHuman(root, { id: first.id });
  // 承認済みの要求の文書と同じ番号で、別の題の文書が後から入った形。
  const name = (await readdir(join(root, SET, '要求')))[0];
  const approved = `${SET}/要求/${name}`;
  const id = /^REQ-\d+/.exec(name)[0];
  const twin = `${SET}/要求/${id}-後から足した要求.md`;
  await writeFile(join(root, twin), (await readFile(join(root, approved), 'utf8')).replace(/^# .*$/m, '# 後から足した要求'));
  const moveApproved = await renumberRequirements(root, { move: approved });
  assert.equal(moveApproved.status, 'planned');
  assert.deepEqual(moveApproved.approvals.map(entry => entry.session), [first.sessionId]);
  assert.ok(moveApproved.approvals[0].ids.includes(id));
  assert.match(renumberSummary(moveApproved).join('\n'), /承認の取り直しが要ります。/);
  const moveTwin = await renumberRequirements(root, { move: twin });
  assert.equal(moveTwin.status, 'planned');
  assert.deepEqual(moveTwin.approvals, [], '承認していない側を動かす時は言わない');
});

test('3 人の場面: 先に振り直した人の枝（取得済みの相手の枝）の番号も読むので、後から振り直す人の番号がまた重ならない', { skip: !hasGit }, async t => {
  const shared = await hub(t);
  const a = clone(shared, 'a'), b = clone(shared, 'b'), c = clone(shared, 'c');
  const first = await addRequirement(a, '売上の訂正を登録する');
  commitAll(a, 'a');
  await addRequirement(b, '月次の一覧を出力する');
  commitAll(b, 'b');
  const third = await addRequirement(c, '在庫の警告を出す');
  commitAll(c, 'c');
  assert.equal(third.id, first.id);
  await hubTakes(shared, a);
  // b が取り込んで振り直し、その枝を共有の場所に置く（main にはまだ入っていない）。
  gitOk(b, 'fetch', '-q', 'origin');
  await mergeIn(b, 'origin/main');
  const byB = await quiet(() => renumberRequirements(b, { write: true }));
  assert.equal(byB.status, 'written');
  commitAll(b, 'b: 振り直し');
  gitOk(shared.root, 'fetch', '-q', b, 'main:person-b');
  // c は、main だけを取り込む。b の枝は取得済みの相手の枝（origin/person-b）として手元にある。
  gitOk(c, 'fetch', '-q', 'origin');
  await mergeIn(c, 'origin/main');
  const byC = await quiet(() => renumberRequirements(c, { write: true }));
  assert.equal(byC.status, 'written');
  const toOf = result => result.renumbered.map(entry => entry.to).sort();
  assert.deepEqual(toOf(byB).filter(id => toOf(byC).includes(id)), [], `b と c の新しい番号が重ならない（b: ${toOf(byB)}、c: ${toOf(byC)}）`);
  commitAll(c, 'c: 振り直し');
  // 2 人の枝を共有の枝に入れても、重なりは 0 件。
  await mergeIn(shared.root, 'person-b');
  const last = await hubTakes(shared, c);
  t.diagnostic(`最後の取り込みでぶつかった表示: ${last.conflicted.length} 件（取り込みの途中で作り直して続けた）`);
  assert.deepEqual(await duplicateIds(shared.root), []);
  assert.ok(!(await recordOf(shared.root)).error, '番号の記録は読める');
});
