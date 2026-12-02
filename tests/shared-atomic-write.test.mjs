// atomicWrite の置き換え（rename）は、Windowsで本来のファイルが一時的に使用中でも、待って書ける。
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { atomicWrite, renameWithRetry, retryWhileBusy, unlinkWithRetry } from '../tools/lib/shared.mjs';

async function directory(t) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, 'harness-atomic-write-'));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); await rm(root, { recursive: true, force: true }); });
  return root;
}
const fsError = code => Object.assign(new Error(`${code}: simulated rename failure`), { code });
// 最初の failures 回は code で失敗し、その後は本物の rename を呼ぶ差し替え。
function flakyRename(code, failures) {
  const calls = [];
  const fn = async (from, to) => {
    calls.push([from, to]);
    if (calls.length <= failures) throw fsError(code);
    return rename(from, to);
  };
  return { fn, calls };
}
const noSleep = () => {
  const waits = [];
  return { sleep: async ms => { waits.push(ms); }, waits };
};
const leftovers = async (root, name) => (await readdir(root)).filter(entry => entry.startsWith(`${name}.tmp-`));

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`Windowsの扱いでは、rename が一時的に ${code} で失敗しても再試行して書け、一時ファイルが残らない`, async t => {
    const root = await directory(t), target = join(root, 'S-1.json');
    await writeFile(target, 'old');
    const { fn, calls } = flakyRename(code, 3), { sleep, waits } = noSleep();
    await atomicWrite(target, 'new content', { rename: fn, platform: 'win32', sleep });
    assert.equal(await readFile(target, 'utf8'), 'new content');
    assert.equal(calls.length, 4);
    assert.equal(waits.length, 3);
    assert.deepEqual(await leftovers(root, 'S-1.json'), []);
  });
}

test('Windowsの扱いでも、失敗が続けば上限で元の例外（code はそのまま）を投げ、一時ファイルが残らない', async t => {
  const root = await directory(t), target = join(root, 'S-1.json');
  await writeFile(target, 'old');
  const { fn, calls } = flakyRename('EPERM', Infinity), { sleep, waits } = noSleep();
  await assert.rejects(atomicWrite(target, 'new', { rename: fn, platform: 'win32', sleep }), error => error.code === 'EPERM' && /simulated rename failure/.test(error.message));
  assert.equal(calls.length, 40);
  assert.equal(waits.length, 39);
  // 待ちは少しずつ延び、合計は数秒以内に収まる。
  assert.ok(waits.every((ms, index) => index === 0 || ms >= waits[index - 1]));
  const total = waits.reduce((sum, ms) => sum + ms, 0);
  assert.ok(total > 0 && total <= 5000, `合計の待ち ${total}ms`);
  assert.equal(await readFile(target, 'utf8'), 'old');
  assert.deepEqual(await leftovers(root, 'S-1.json'), []);
});

test('Windows以外の扱いでは、EPERM を再試行せずにすぐ投げる（rename は1回）', async t => {
  const root = await directory(t), target = join(root, 'S-1.json');
  await writeFile(target, 'old');
  const { fn, calls } = flakyRename('EPERM', 1), { sleep, waits } = noSleep();
  await assert.rejects(atomicWrite(target, 'new', { rename: fn, platform: 'linux', sleep }), { code: 'EPERM' });
  assert.equal(calls.length, 1);
  assert.equal(waits.length, 0);
  assert.equal(await readFile(target, 'utf8'), 'old');
  assert.deepEqual(await leftovers(root, 'S-1.json'), []);
});

test('Windowsの扱いでも、ENOENT など対象外のコードは再試行しない', async () => {
  for (const code of ['ENOENT', 'EEXIST', 'EISDIR']) {
    const { fn, calls } = flakyRename(code, 1), { sleep, waits } = noSleep();
    await assert.rejects(renameWithRetry('from', 'to', { rename: fn, platform: 'win32', sleep }), { code });
    assert.equal(calls.length, 1, code);
    assert.equal(waits.length, 0, code);
  }
});

// rename・unlink・readFile の再試行を retryWhileBusy にそろえる。
// 最初の failures 回は code で失敗し、その後は 'ok' を返す操作。
function flakyOperation(code, failures) {
  let calls = 0;
  const operation = async () => { calls += 1; if (calls <= failures) throw fsError(code); return 'ok'; };
  return { operation, calls: () => calls };
}

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`共通の再試行は、Windowsの扱いで ${code} を待って繰り返し、成功した値を返す`, async () => {
    const { operation, calls } = flakyOperation(code, 2), { sleep, waits } = noSleep();
    assert.equal(await retryWhileBusy(operation, { platform: 'win32', sleep }), 'ok');
    assert.equal(calls(), 3);
    assert.deepEqual(waits, [10, 15]);
  });
}

test('共通の再試行は、Windows以外の扱いでは EPERM・EACCES・EBUSY でもすぐ投げる（呼び出しは1回、待ちなし）', async () => {
  for (const platform of ['linux', 'darwin']) {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const { operation, calls } = flakyOperation(code, 1), { sleep, waits } = noSleep();
      await assert.rejects(retryWhileBusy(operation, { platform, sleep }), { code });
      assert.equal(calls(), 1, `${platform} ${code}`);
      assert.equal(waits.length, 0, `${platform} ${code}`);
    }
  }
});

test('共通の再試行は、Windowsの扱いでも対象外の code（ENOENT・EEXIST・EISDIR・code なし）はすぐ投げる', async () => {
  for (const code of ['ENOENT', 'EEXIST', 'EISDIR', undefined]) {
    const { operation, calls } = flakyOperation(code, 1), { sleep, waits } = noSleep();
    await assert.rejects(retryWhileBusy(operation, { platform: 'win32', sleep }), error => error.code === code);
    assert.equal(calls(), 1, String(code));
    assert.equal(waits.length, 0, String(code));
  }
});

test('共通の再試行は、上限で最後の例外を投げる。待ちは10msから5msずつ延び、100msで止まる', async () => {
  const { operation, calls } = flakyOperation('EBUSY', Infinity), { sleep, waits } = noSleep();
  await assert.rejects(retryWhileBusy(operation, { platform: 'win32', sleep }), { code: 'EBUSY' });
  assert.equal(calls(), 40);
  assert.equal(waits.length, 39);
  assert.deepEqual(waits.slice(0, 4), [10, 15, 20, 25]);
  assert.equal(Math.max(...waits), 100);
  assert.deepEqual(waits.slice(-3), [100, 100, 100]);
  // attempts を差し替えると、その回数で止まる。
  const short = flakyOperation('EPERM', Infinity), shortSleep = noSleep();
  await assert.rejects(retryWhileBusy(short.operation, { platform: 'win32', attempts: 3, sleep: shortSleep.sleep }), { code: 'EPERM' });
  assert.equal(short.calls(), 3);
  assert.deepEqual(shortSleep.waits, [10, 15]);
});

test('unlinkWithRetry は、Windowsの扱いで一時的な EBUSY を待って消し、Windows以外ではすぐ投げる', async t => {
  const root = await directory(t), target = join(root, 'gone.txt');
  await writeFile(target, 'x');
  const calls = [];
  const flaky = async path => { calls.push(path); if (calls.length <= 2) throw fsError('EBUSY'); return unlink(path); };
  const { sleep, waits } = noSleep();
  await unlinkWithRetry(target, { unlink: flaky, platform: 'win32', sleep });
  assert.equal(calls.length, 3);
  assert.equal(waits.length, 2);
  assert.deepEqual(await readdir(root), []);
  const linux = noSleep();
  let linuxCalls = 0;
  await assert.rejects(unlinkWithRetry(target, { unlink: async () => { linuxCalls += 1; throw fsError('EPERM'); }, platform: 'linux', sleep: linux.sleep }), { code: 'EPERM' });
  assert.equal(linuxCalls, 1);
  assert.equal(linux.waits.length, 0);
});

test('置き換え・削除の呼び出し元（distribution・harness・scaffold）は、素の rename・unlink を使わず再試行の関数を通る', async () => {
  const sources = {
    'tools/lib/distribution.mjs': ['renameWithRetry(temporary, path)', 'renameWithRetry(staging, output)', 'unlinkWithRetry(target)'],
    'tools/harness.mjs': ['renameWithRetry(stagingResolved, vendorResolved)'],
    'tools/lib/scaffold.mjs': ['renameWithRetry(bundle, quarantine)'],
  };
  for (const [path, expected] of Object.entries(sources)) {
    const text = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    for (const call of expected) assert.ok(text.includes(`await ${call}`), `${path} に ${call} が無い`);
    // 識別子としての rename( ・unlink( （fs の素の呼び出し）が残っていない。renameWithRetry・unlinkWithRetry・renameSync などは別の名前。
    assert.doesNotMatch(text, /(?<![\w.$])(?:rename|unlink)\s*\(/, `${path} に素の rename・unlink の呼び出しがある`);
    // fs.rename( ・promises.unlink( のような、名前空間を通した呼び出しも残っていない。
    assert.doesNotMatch(text, /\.\s*(?:rename|unlink)\s*\(/, `${path} に名前空間を通した rename・unlink の呼び出しがある`);
    // node:fs/promises・node:fs（node: の無い指定子も含む）から rename・unlink を import していない。
    for (const match of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?fs(?:\/promises)?["']/g)) {
      const names = match[1].split(',').map(name => name.trim().split(/\s+as\s+/)[0]);
      assert.ok(!names.includes('rename') && !names.includes('unlink'), `${path} が node:fs から rename・unlink を import している`);
    }
  }
});

// atomicWrite の一時ファイルの後片付けも unlinkWithRetry を通る。
// rename は対象外の EISDIR で1回だけ失敗させ（待ちなし）、後片付けの unlink の振る舞いだけを見る。
const failRename = async () => { throw fsError('EISDIR'); };
function flakyUnlink(code, failures) {
  const calls = [];
  const fn = async path => { calls.push(path); if (calls.length <= failures) throw fsError(code); return unlink(path); };
  return { fn, calls };
}

test('Windowsの扱いでは、atomicWrite の一時ファイルの後片付けが一時的に EBUSY でも待って消し、元の例外だけを投げる', async t => {
  const root = await directory(t), target = join(root, 'S-1.json');
  await writeFile(target, 'old');
  const remove = flakyUnlink('EBUSY', 2), { sleep, waits } = noSleep();
  await assert.rejects(atomicWrite(target, 'new', { rename: failRename, unlink: remove.fn, platform: 'win32', sleep }),
    error => error.code === 'EISDIR' && !/temporary cleanup failed/.test(error.message));
  assert.equal(remove.calls.length, 3);
  assert.ok(remove.calls.every(path => path.startsWith(`${target}.tmp-`)));
  assert.deepEqual(waits, [10, 15]);
  assert.equal(await readFile(target, 'utf8'), 'old');
  assert.deepEqual(await leftovers(root, 'S-1.json'), []);
});

test('Windowsの扱いで後片付けが上限まで使用中なら、元の例外（code はそのまま）の文に後片付けの失敗を足す', async t => {
  const root = await directory(t), target = join(root, 'S-1.json');
  await writeFile(target, 'old');
  const remove = flakyUnlink('EBUSY', Infinity), { sleep, waits } = noSleep();
  await assert.rejects(atomicWrite(target, 'new', { rename: failRename, unlink: remove.fn, platform: 'win32', sleep }),
    error => error.code === 'EISDIR' && /simulated rename failure/.test(error.message)
      && /; temporary cleanup failed \(.*S-1\.json\.tmp-.*\): EBUSY: simulated/.test(error.message));
  assert.equal(remove.calls.length, 40);
  assert.equal(waits.length, 39);
  assert.equal(await readFile(target, 'utf8'), 'old');
  // 消せなかった一時ファイルは残る（試験の後片付けで消える）。
  assert.equal((await leftovers(root, 'S-1.json')).length, 1);
});

test('Windows以外の扱いでは、後片付けの EPERM を待たずに元の例外の文へ足す。ENOENT は足さない', async t => {
  const root = await directory(t), target = join(root, 'S-1.json');
  await writeFile(target, 'old');
  const remove = flakyUnlink('EPERM', Infinity), { sleep, waits } = noSleep();
  await assert.rejects(atomicWrite(target, 'new', { rename: failRename, unlink: remove.fn, platform: 'linux', sleep }),
    error => error.code === 'EISDIR' && /temporary cleanup failed .*EPERM/.test(error.message));
  assert.equal(remove.calls.length, 1);
  assert.equal(waits.length, 0);
  const gone = flakyUnlink('ENOENT', Infinity), quiet = noSleep();
  await assert.rejects(atomicWrite(target, 'new', { rename: failRename, unlink: gone.fn, platform: 'win32', sleep: quiet.sleep }),
    error => error.code === 'EISDIR' && !/temporary cleanup failed/.test(error.message));
  assert.equal(gone.calls.length, 1);
  assert.equal(quiet.waits.length, 0);
});

test('lock・一時ファイルの後片付け（project-stages・project-migration・atomicWrite）は、素の unlink を使わず unlinkWithRetry を通り、ENOENT は成功とみなす', async () => {
  const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
  const callers = {
    'tools/lib/project-stages.mjs': 'unlinkWithRetry(lock)',
    'tools/lib/project-migration.mjs': 'unlinkWithRetry(temporary)',
  };
  for (const [path, call] of Object.entries(callers)) {
    const text = await read(path);
    // 再試行の呼び出しの直後で ENOENT だけを飲み込み、それ以外は投げ直す。
    const escaped = call.replace(/[()]/g, '\\$&');
    assert.match(text, new RegExp(`try\\s*\\{\\s*await ${escaped};\\s*\\}\\s*catch\\s*\\((\\w+)\\)\\s*\\{\\s*if\\s*\\(\\1\\.code\\s*!==\\s*'ENOENT'\\)\\s*throw \\1;?\\s*\\}`), `${path} に ${call} と ENOENT の扱いが無い`);
    assert.doesNotMatch(text, /(?<![\w.$])(?:rename|unlink)\s*\(/, `${path} に素の rename・unlink の呼び出しがある`);
    assert.doesNotMatch(text, /\.\s*(?:rename|unlink)\s*\(/, `${path} に名前空間を通した rename・unlink の呼び出しがある`);
    for (const match of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:node:)?fs(?:\/promises)?["']/g)) {
      const names = match[1].split(',').map(name => name.trim().split(/\s+as\s+/)[0]);
      assert.ok(!names.includes('rename') && !names.includes('unlink'), `${path} が node:fs から rename・unlink を import している`);
    }
  }
  // shared.mjs は unlinkWithRetry の既定の実装に unlink を使うので、atomicWrite の本体だけを見る。
  const shared = await read('tools/lib/shared.mjs');
  const body = shared.slice(shared.indexOf('export async function atomicWrite'), shared.indexOf('\n}\n', shared.indexOf('export async function atomicWrite')));
  assert.ok(body.includes('await unlinkWithRetry(temporary, options)'), 'atomicWrite の後片付けが unlinkWithRetry を通らない');
  assert.doesNotMatch(body, /(?<![\w.$])unlink\s*\(/, 'atomicWrite に素の unlink の呼び出しがある');
});

test('別のプロセスが本来のファイルを共有なしで開いている間に書いても、開放を待って書ける（Windowsだけ）', async t => {
  if (process.platform !== 'win32') { t.skip('Windows だけの試験'); return; }
  const root = await directory(t), target = join(root, 'S-1.json');
  await writeFile(target, 'old');
  // 本来のファイルを共有なし（FileShare.None）で開き、準備ができたら知らせ、少し後に閉じる。
  const script = "$f = [System.IO.File]::Open($env:HM_ATOMIC_TARGET, 'Open', 'Read', 'None'); [Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); Start-Sleep -Milliseconds 700; $f.Close()";
  const holder = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, HM_ATOMIC_TARGET: target }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((done, fail) => { holder.on('exit', done); holder.on('error', fail); });
  t.after(() => { if (holder.exitCode === null) holder.kill(); });
  let stderr = '';
  holder.stderr.on('data', chunk => { stderr += chunk; });
  await new Promise((done, fail) => {
    let stdout = '';
    holder.stdout.on('data', chunk => { stdout += chunk; if (stdout.includes('ready')) done(); });
    holder.on('exit', code => fail(new Error(`powershell が準備の前に終わった（${code}）: ${stderr}`)));
    holder.on('error', fail);
  });
  await atomicWrite(target, 'new content');
  assert.equal(await readFile(target, 'utf8'), 'new content');
  assert.deepEqual(await leftovers(root, 'S-1.json'), []);
  assert.equal(await exited, 0, stderr);
});
