// 番号の重なりを直す向き（どちらの要求を動かすか）の試験。
// 「共有済み」は、取得済みの remote の既定の枝（<remote>/HEAD。無ければ <remote>/main、<remote>/master）にその文書がある事。
// 作業の枝の upstream は見ない。片方だけが共有済みなら、もう片方を動かす。決まらない時は止まる。
// git は、試験の中の一時フォルダーに作る使い捨てのリポジトリだけで動かす（tests/helpers/renumber-repo.mjs）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { renumberRequirements } from '../tools/lib/requirements-renumber.mjs';
import { addRequirement, checkErrors, clone, commitAll, duplicateIds, git, gitOk, hasGit, hub, hubTakes, mergeIn, quiet, settle, snapshot } from './helpers/renumber-repo.mjs';

test('自分の作業の枝を push 済みの人が、案内のとおり git pull --no-rebase origin main で取り込む: 動かすのは自分の側で、共有の枝に先にあった側は 1 字も変わらない（upstream は見ない）', { skip: !hasGit }, async t => {
  const shared = await hub(t);
  const a = clone(shared, 'a'), b = clone(shared, 'b');
  const first = await addRequirement(a, '売上の訂正を登録する');
  commitAll(a, 'a: 要求');
  await hubTakes(shared, a);
  gitOk(b, 'checkout', '-q', '-b', 'feat');
  const second = await addRequirement(b, '発送の取消を登録する');
  commitAll(b, 'b: 要求');
  gitOk(b, 'push', '-q', '-u', 'origin', 'feat');
  assert.equal(gitOk(b, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feat', '作業の枝の upstream は、自分の枝');
  await settle(b, git(b, 'pull', '--no-rebase', '--no-edit', 'origin', 'main'));
  assert.deepEqual(await duplicateIds(b), [first.acceptance, first.id].sort());
  const firstText = await readFile(join(b, first.path), 'utf8');
  const shown = await renumberRequirements(b);
  assert.equal(shown.status, 'planned');
  assert.deepEqual(shown.shared, ['origin/main'], '見るのは remote の既定の枝だけ');
  assert.ok(shown.renumbered.length === 2 && shown.renumbered.every(entry => entry.document === second.path), `動かすのは、共有の枝に無い自分の側: ${JSON.stringify(shown.renumbered)}`);
  // <remote>/HEAD が無い clone でも、<remote>/main を既定の枝として見る。
  gitOk(b, 'remote', 'set-head', 'origin', '-d');
  const withoutHead = await renumberRequirements(b);
  assert.deepEqual([withoutHead.status, withoutHead.shared, withoutHead.renumbered], ['planned', ['origin/main'], shown.renumbered]);
  const written = await quiet(() => renumberRequirements(b, { write: true }));
  assert.equal(written.status, 'written');
  assert.equal(await readFile(join(b, first.path), 'utf8'), firstText, '共有の枝に先にあった側は 1 字も変わらない');
  assert.equal(firstText, await readFile(join(shared.root, first.path), 'utf8'));
  assert.ok(!existsSync(join(b, second.path)), '自分の側の文書は、新しい番号の名前になる');
  assert.deepEqual(await duplicateIds(b), []);
  assert.deepEqual(await checkErrors(b), []);
});

test('既定の枝が main でない remote と、枝に居ない（detached）時: <remote>/HEAD が指す枝を共有の枝として見る', { skip: !hasGit }, async t => {
  const shared = await hub(t, { branch: 'trunk' });
  const a = clone(shared, 'a'), b = clone(shared, 'b');
  assert.equal(gitOk(b, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'), 'origin/trunk');
  const first = await addRequirement(a, '売上の訂正を登録する');
  commitAll(a, 'a: 要求');
  await hubTakes(shared, a, 'trunk');
  const second = await addRequirement(b, '発送の取消を登録する');
  commitAll(b, 'b: 要求');
  gitOk(b, 'fetch', '-q', 'origin');
  await mergeIn(b, 'origin/trunk');
  gitOk(b, 'checkout', '-q', '--detach');
  assert.notEqual(git(b, 'symbolic-ref', '-q', 'HEAD').status, 0, '枝に居ない');
  const firstText = await readFile(join(b, first.path), 'utf8');
  const written = await quiet(() => renumberRequirements(b, { write: true }));
  assert.equal(written.status, 'written');
  assert.deepEqual(written.shared, ['origin/trunk']);
  assert.ok(written.renumbered.every(entry => entry.document === second.path));
  assert.equal(await readFile(join(b, first.path), 'utf8'), firstText);
  assert.deepEqual(await duplicateIds(b), []);
});

test('remote が 2 つ（fork の形）で、2 つの文書がそれぞれの既定の枝にある時は、動かさずに 2 つの文書を見せて止まる', { skip: !hasGit }, async t => {
  const shared = await hub(t);
  // fork: 共有の場所の写し（bare）。b の origin は fork で、もとの共有の場所は upstream という名前の remote。
  const fork = join(shared.base, 'fork.git');
  gitOk(shared.base, 'clone', '-q', '--bare', shared.root, fork);
  const a = clone(shared, 'a'), b = clone(shared, 'b', fork);
  gitOk(b, 'remote', 'add', 'upstream', shared.root);
  const first = await addRequirement(a, '売上の訂正を登録する');
  commitAll(a, 'a: 要求');
  await hubTakes(shared, a);
  const second = await addRequirement(b, '発送の取消を登録する');
  commitAll(b, 'b: 要求');
  gitOk(b, 'push', '-q', 'origin', 'main');
  gitOk(b, 'fetch', '-q', 'upstream');
  await mergeIn(b, 'upstream/main');
  const before = await snapshot(b);
  const stopped = await renumberRequirements(b, { write: true });
  assert.equal(stopped.status, 'undecided');
  assert.deepEqual([...stopped.shared].sort(), ['origin/main', 'upstream/main']);
  assert.deepEqual(stopped.renumbered, []);
  assert.deepEqual(stopped.undecided.find(entry => entry.id === first.id).places.map(place => place.document).sort(), [first.path, second.path].sort(), '2 つの文書を見せる');
  assert.match(stopped.undecided[0].reason, /2 つ以上の文書が共有の枝（.*）にもうあるので、動かす側を道具が決められません。.*--move <文書> で選びます/);
  assert.deepEqual(await snapshot(b), before, '止まる時は 1 字も書かない');
  const chosen = await quiet(() => renumberRequirements(b, { write: true, move: second.path }));
  assert.equal(chosen.status, 'written');
  assert.ok(chosen.renumbered.every(entry => entry.document === second.path));
  assert.equal(await readFile(join(b, first.path), 'utf8'), before[first.path]);
});
