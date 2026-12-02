// テストと検査スクリプトの一時 root は realpath を通した tmpdir() だけを使う。
// macOS では tmpdir() が /var → /private/var の symlink で、ツール側の安全装置
// （symlink を含む祖先を拒否する）がハーネスの自己試験を落とす。安全装置は変えず、
// テスト側を realpath(tmpdir()) に統一し、退行をこの静的検査で防ぐ。
// ファイルシステムの symlink は作らないので、symlink の作成権限が無い環境でも動く。
// 検査するのはハーネスの配布の管理対象（harnessManagedPath）だけ。この試験は案件にも配布されるので、
// 案件独自の試験の書き方は縛らない。ハーネス本体の試験の入れ忘れ（管理対象から漏れる）は
// tests/distribution.test.mjs の「every harness test, helper and fixture ... is part of the release」が検出する。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { harnessManagedPath } from '../tools/lib/distribution.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const self = basename(fileURLToPath(import.meta.url));

// 検出の規則: `tmpdir()` の直前が `realpath(` / `realpathSync(` でなければ、realpath なしの使用とみなす。
// 例（検出する）: mkdtemp(join(tmpdir(), 'x-'))、mkdtempSync(join(tmpdir(), 'x-'))、resolve(tmpdir())、join(tmpdir(), 'a')、tmpdir().replaceAll(...)
// 例（許す）: await realpath(tmpdir())、realpathSync(tmpdir())
const UNRESOLVED_TMPDIR = /(?<!\brealpath(?:Sync)?\()\btmpdir\(\)/g;

// 配布の管理対象（harnessManagedPath は `/` 区切りの相対パスで判定する）に限る。
async function listFiles(root, directory, matches) {
  const names = await readdir(join(root, directory));
  return names.filter(name => matches(name) && harnessManagedPath(`${directory}/${name}`)).sort().map(name => join(directory, name));
}

async function scannedFiles(root = repository) {
  return [
    ...await listFiles(root, 'tests', name => name.endsWith('.test.mjs') && name !== self),
    ...await listFiles(root, 'tests/helpers', name => name.endsWith('.mjs')),
    ...await listFiles(root, 'tools', name => name.startsWith('check-') && name.endsWith('.mjs')),
  ];
}

async function findOffenders(root, files) {
  const offenders = [];
  for (const file of files) {
    for (const hit of findUnresolved(await readFile(join(root, file), 'utf8'))) offenders.push(`${file}:${hit.line}: ${hit.text}`);
  }
  return offenders;
}

function findUnresolved(text) {
  const lines = text.split('\n');
  const hits = [];
  lines.forEach((line, index) => {
    if (line.match(UNRESOLVED_TMPDIR)) hits.push({ line: index + 1, text: line.trim() });
  });
  return hits;
}

test('検出の規則は realpath なしの tmpdir() の書き方を検出し、realpath(tmpdir()) / realpathSync(tmpdir()) は許す', () => {
  const detected = [
    "const root = await mkdtemp(join(tmpdir(), 'x-'));",
    "const root = mkdtempSync(join(tmpdir(), 'x-'));",
    'const base = resolve(tmpdir());',
    "const outside = join(tmpdir(), 'a', 'b.md');",
    "`echo x > ${tmpdir().replaceAll('\\\\', '/')}/probe.log`",
    'const root = await mkdtemp(join(resolve(tmpdir()), "x-"));',
    'const root = await mkdtemp(join(await realpath(join(tmpdir())), "x-"));',
  ];
  for (const sample of detected) assert.equal(findUnresolved(sample).length, 1, `検出されるべき: ${sample}`);
  const allowed = [
    'const base = await realpath(tmpdir());',
    'const base = realpathSync(tmpdir());',
    "const base=await realpath(tmpdir()),root=await mkdtemp(join(base,'x-'));",
    "const root = await mkdtemp(join(await realpath(tmpdir()), 'x-'));",
    'import { tmpdir } from "node:os";',
  ];
  for (const sample of allowed) assert.equal(findUnresolved(sample).length, 0, `許されるべき: ${sample}`);
});

test('tests/*.test.mjs・tests/helpers/*.mjs・tools/check-*.mjs に realpath なしの tmpdir() の使用が無い', async () => {
  const files = await scannedFiles();
  assert.ok(files.length >= 40, `検査対象が少なすぎる: ${files.length}`);
  assert.ok(files.includes(join('tests', 'hooks.test.mjs')) && files.includes(join('tests', 'helpers', 'workloads.mjs')) && files.includes(join('tools', 'check-release.mjs')));
  assert.ok(!files.some(file => basename(file) === self), '検査テスト自身は対象外');
  const offenders = await findOffenders(repository, files);
  assert.deepEqual(offenders, [], `一時 root は realpath(tmpdir()) か realpathSync(tmpdir()) を使う:\n${offenders.join('\n')}`);
});

test('案件独自の試験（配布の管理対象でない）は検査せず、管理対象の試験・helper・検査スクリプトの違反は引き続き検出する', async (t) => {
  // 案件独自の試験に tmpdir() が 1 行あるだけで、更新後の案件の試験が落ちないようにする。
  const root = await mkdtemp(join(await realpath(tmpdir()), 'temporary-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const unresolved = "const root = await mkdtemp(join(tmpdir(), 'x-'));\n";
  const resolved = "const root = await mkdtemp(join(await realpath(tmpdir()), 'x-'));\n";
  await mkdir(join(root, 'tests', 'helpers'), { recursive: true });
  await mkdir(join(root, 'tools'), { recursive: true });
  await writeFile(join(root, 'product.config.json'), '{}\n');
  await writeFile(join(root, 'tests', 'hooks.test.mjs'), unresolved);
  await writeFile(join(root, 'tests', 'acceptance.test.mjs'), resolved);
  await writeFile(join(root, 'tests', 'helpers', 'workloads.mjs'), unresolved);
  await writeFile(join(root, 'tools', 'check-release.mjs'), unresolved);
  await writeFile(join(root, 'tests', 'zz-product-only.test.mjs'), unresolved);
  await writeFile(join(root, 'tests', 'helpers', 'product-only.mjs'), unresolved);
  const files = await scannedFiles(root);
  assert.ok(!files.includes(join('tests', 'zz-product-only.test.mjs')), '案件独自の試験は対象外');
  assert.ok(!files.includes(join('tests', 'helpers', 'product-only.mjs')), '案件独自の helper は対象外');
  assert.deepEqual(await findOffenders(root, files), [
    `${join('tests', 'hooks.test.mjs')}:1: ${unresolved.trim()}`,
    `${join('tests', 'helpers', 'workloads.mjs')}:1: ${unresolved.trim()}`,
    `${join('tools', 'check-release.mjs')}:1: ${unresolved.trim()}`,
  ]);
});
