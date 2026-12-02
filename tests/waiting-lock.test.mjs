// 待ち合わせ付きのlock（依頼の作成・作業の記録で使う）。異常終了で残ったlockを外す時も、同時に中へ入らない。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { BUSY_CODES, removeAbandonedLock, withFileLock, withWaitingLock } from '../tools/lib/shared.mjs';

async function directory(t) {
  const base = await realpath(tmpdir()), root = await mkdtemp(join(base, 'harness-waiting-lock-'));
  t.after(async () => { assert.ok(root.startsWith(base + sep)); await rm(root, { recursive: true, force: true }); });
  return root;
}
const abandoned = path => writeFile(`${path}.lock`, JSON.stringify({ pid: 999999, createdAt: new Date().toISOString() }));

test('持ち主のいない古いlockがあっても、同時に待つ処理は1つずつ中へ入る（同じプロセス）', async t => {
  const target = join(await directory(t), 'record');
  let inside = 0, overlap = 0, done = 0;
  for (let round = 0; round < 40; round += 1) {
    await abandoned(target);
    await Promise.all(Array.from({ length: 8 }, () => withWaitingLock(target, async () => {
      inside += 1; if (inside > 1) overlap += 1;
      await new Promise(resolve => setTimeout(resolve, 1));
      inside -= 1; done += 1;
    })));
  }
  assert.equal(overlap, 0);
  assert.equal(done, 320);
});

test('持ち主のいない古いlockがあっても、別プロセスの更新は失われない', async t => {
  const root = await directory(t), target = join(root, 'record'), worker = join(root, 'worker.mjs');
  const shared = new URL('../tools/lib/shared.mjs', import.meta.url).href;
  await writeFile(worker, `import { withWaitingLock } from ${JSON.stringify(shared)};
import { readFile, writeFile } from 'node:fs/promises';
const [target, counter] = process.argv.slice(2);
// 無いファイル（ENOENT）だけを 0 とする。Windowsの一時的な EPERM・EBUSY は短く再試行し、それ以外は例外で非0終了にする。
async function retrying(action) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await action(); }
    catch (error) {
      if (!['EPERM', 'EBUSY'].includes(error.code) || attempt >= 40) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}
await withWaitingLock(target, async () => {
  const text = await retrying(() => readFile(counter, 'utf8')).catch(error => { if (error.code === 'ENOENT') return '0'; throw error; });
  if (!/^\\d+$/.test(text)) throw new Error('counter is not a number: ' + JSON.stringify(text));
  const before = Number(text);
  await new Promise(resolve => setTimeout(resolve, 5));
  await retrying(() => writeFile(counter, String(before + 1)));
}, { waitMs: 20000 });
`);
  for (let round = 0; round < 3; round += 1) {
    const counter = join(root, `counter-${round}`);
    await abandoned(target);
    const codes = await Promise.all(Array.from({ length: 5 }, () => new Promise(done => spawn(process.execPath, [worker, target, counter], { stdio: 'ignore' }).on('exit', done))));
    assert.deepEqual(codes, [0, 0, 0, 0, 0]);
    assert.equal(await readFile(counter, 'utf8'), '5');
  }
});

test('生きている処理のlockは外さず、待っても空かなければ日本語で知らせる。自分のlockだけを外す', async t => {
  const target = join(await directory(t), 'record');
  await withFileLock(target, async () => {
    await assert.rejects(withWaitingLock(target, async () => {}, { waitMs: 200, label: '依頼の作成' }), /依頼の作成は別の処理が使用中です/);
    // 処理の途中でlockが別のものに置き換わっていても、それを外さない。
    await writeFile(`${target}.lock`, JSON.stringify({ pid: process.pid, token: 'someone-else' }));
  });
  assert.match(await readFile(`${target}.lock`, 'utf8'), /someone-else/);
  await rm(`${target}.lock`);
  // lockが既に無くても、処理は成功として終わる。
  assert.equal(await withFileLock(target, async () => { await rm(`${target}.lock`); return 'done'; }), 'done');
});

// 後片付けの読み直し・削除の判定は retryWhileBusy と同じ（Windowsだけ、EPERM・EACCES・EBUSY）。
const fsError = code => Object.assign(new Error(`${code}: simulated failure`), { code });
const noSleep = () => { const waits = []; return { sleep: async ms => { waits.push(ms); }, waits }; };
const lockExists = path => readFile(`${path}.lock`, 'utf8').then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
// 最初の failures 回は code で失敗し、その後は本物を呼ぶ差し替え。
function flaky(real, code, failures) {
  let calls = 0;
  return { fn: async (...args) => { calls += 1; if (calls <= failures) throw fsError(code); return real(...args); }, calls: () => calls };
}

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`Windowsの扱いでは、後片付けの読み直しが一時的に ${code} でも待って読み、自分のlockを外す`, async t => {
    const target = join(await directory(t), 'record');
    const read = flaky(readFile, code, 2), { sleep, waits } = noSleep();
    assert.equal(await withFileLock(target, async () => 'done', { readFile: read.fn, platform: 'win32', sleep }), 'done');
    assert.equal(read.calls(), 3);
    assert.deepEqual(waits, [10, 15]);
    assert.equal(await lockExists(target), false);
  });

  test(`Windowsの扱いでは、lock の削除が一時的に ${code} でも待って消す`, async t => {
    const target = join(await directory(t), 'record');
    const remove = flaky(unlink, code, 2), { sleep, waits } = noSleep();
    assert.equal(await withFileLock(target, async () => 'done', { unlink: remove.fn, platform: 'win32', sleep }), 'done');
    assert.equal(remove.calls(), 3);
    assert.equal(waits.length, 2);
    assert.equal(await lockExists(target), false);
  });
}

test('Windows以外の扱いでは、後片付けの読み直しが EPERM・EACCES・EBUSY でも待たず、例外にせず lock を残す（今と同じ）', async t => {
  const root = await directory(t);
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const target = join(root, `record-${code}`);
    const read = flaky(readFile, code, Infinity), { sleep, waits } = noSleep();
    assert.equal(await withFileLock(target, async () => 'done', { readFile: read.fn, platform: 'linux', sleep }), 'done', code);
    assert.equal(read.calls(), 1, code);
    assert.equal(waits.length, 0, code);
    assert.equal(await lockExists(target), true, code);
  }
});

test('Windowsの扱いで読み直しが上限まで使用中なら、例外にせず lock を残す（範囲外の今の挙動を保つ）', async t => {
  const target = join(await directory(t), 'record');
  const read = flaky(readFile, 'EBUSY', Infinity), { sleep, waits } = noSleep();
  assert.equal(await withFileLock(target, async () => 'done', { readFile: read.fn, platform: 'win32', sleep }), 'done');
  assert.equal(read.calls(), 40);
  assert.equal(waits.length, 39);
  assert.equal(await lockExists(target), true);
});

test('後片付けの読み直しが対象外の code なら、再試行せずに投げる', async t => {
  const target = join(await directory(t), 'record');
  const read = flaky(readFile, 'EISDIR', Infinity), { sleep, waits } = noSleep();
  await assert.rejects(withFileLock(target, async () => 'done', { readFile: read.fn, platform: 'win32', sleep }), { code: 'EISDIR' });
  assert.equal(read.calls(), 1);
  assert.equal(waits.length, 0);
});

test('Windows以外の扱いでは、lock の削除の EPERM を待たずにすぐ投げる', async t => {
  const target = join(await directory(t), 'record');
  const remove = flaky(unlink, 'EPERM', Infinity), { sleep, waits } = noSleep();
  await assert.rejects(withFileLock(target, async () => 'done', { unlink: remove.fn, platform: 'linux', sleep }), { code: 'EPERM' });
  assert.equal(remove.calls(), 1);
  assert.equal(waits.length, 0);
});

// 残ったlockを外す前の読み取りは再試行しない。見送る code は ENOENT・EPERM・EBUSY（OS を問わない）と、Windows の EACCES。
const exists = path => readFile(path, 'utf8').then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
// 毎回 code で失敗する readFile の差し替え。
function failingRead(code) {
  let calls = 0;
  return { fn: async () => { calls += 1; throw fsError(code); }, calls: () => calls };
}

test('残ったlockの読み取りの見送りは、使用中の共通の一覧（BUSY_CODES）と ENOENT にそろう', () => {
  assert.deepEqual([...BUSY_CODES].sort(), ['EACCES', 'EBUSY', 'EPERM']);
});

for (const code of ['ENOENT', ...BUSY_CODES]) {
  test(`残ったlockの読み取りが ${code} なら、Windowsの扱いでは再試行も例外もせずに次の機会へ回し、lock を残して引継ぎ用のlockを外す`, async t => {
    const target = join(await directory(t), 'record'), lock = `${target}.lock`;
    await abandoned(target);
    const read = failingRead(code);
    assert.equal(await removeAbandonedLock(lock, { readFile: read.fn, platform: 'win32' }), undefined);
    assert.equal(read.calls(), 1);
    assert.equal(await exists(lock), true);
    assert.equal(await exists(`${lock}.takeover`), false);
  });
}

test('Windows以外の扱いでは、残ったlockの読み取りの ENOENT・EPERM・EBUSY は今までどおり見送り、EACCES は権限の失敗として投げる', async t => {
  const root = await directory(t);
  for (const platform of ['linux', 'darwin']) {
    for (const code of ['ENOENT', 'EPERM', 'EBUSY']) {
      const target = join(root, `skip-${platform}-${code}`), lock = `${target}.lock`;
      await abandoned(target);
      const read = failingRead(code);
      assert.equal(await removeAbandonedLock(lock, { readFile: read.fn, platform }), undefined, `${platform} ${code}`);
      assert.equal(read.calls(), 1);
      assert.equal(await exists(lock), true);
      assert.equal(await exists(`${lock}.takeover`), false);
    }
    const target = join(root, `throw-${platform}`), lock = `${target}.lock`;
    await abandoned(target);
    const read = failingRead('EACCES');
    await assert.rejects(removeAbandonedLock(lock, { readFile: read.fn, platform }), error => error.code === 'EACCES');
    assert.equal(read.calls(), 1);
    assert.equal(await exists(lock), true);
    assert.equal(await exists(`${lock}.takeover`), false);
  }
});

test('残ったlockの読み取りがそれ以外の code（EISDIR・EMFILE・code なし）なら投げ、lock を残して引継ぎ用のlockを外す', async t => {
  const root = await directory(t);
  for (const code of ['EISDIR', 'EMFILE', undefined]) {
    const target = join(root, `record-${code}`), lock = `${target}.lock`;
    await abandoned(target);
    const read = failingRead(code);
    await assert.rejects(removeAbandonedLock(lock, { readFile: read.fn }), error => error.code === code);
    assert.equal(read.calls(), 1, String(code));
    assert.equal(await exists(lock), true, String(code));
    assert.equal(await exists(`${lock}.takeover`), false, String(code));
  }
});

test('差し替えが無ければ、持ち主のいない残ったlockを読んで外す（今と同じ）', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`;
  await abandoned(target);
  await removeAbandonedLock(lock);
  assert.equal(await exists(lock), false);
  assert.equal(await exists(`${lock}.takeover`), false);
});

// 通常の解放（自分のlockか比べて外す）と残ったlockの除去は、同じ引継ぎ用のlock（`${lock}.takeover`）の下で行う。
// 除去が lock を読んでから外すまでの間に、lock が入れ替わらない（読んだ持ち主が解放し、別の処理が取り直す ABA が起きない）。
const signal = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const readOrNull = path => readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });

// 除去の読み取りの差し替え。前の持ち主 A の lock（token で見分ける）だけを「プロセスは終わった」内容にして返し、
// at 回目の読み取りの後に、A の解放と別の処理 C の取り直しを起こす（1 回目は下見、2 回目は引継ぎ用のlockの下の読み直し）。
for (const [at, label] of [[1, '下見'], [2, '引継ぎ用のlockの下の読み直し']]) {
  test(`残ったlockの${label}の後に前の持ち主が解放し、別の処理がlockを取り直しても、その新しいlockを消さない（ABA）`, async t => {
    const target = join(await directory(t), 'record'), lock = `${target}.lock`;
    const enteredA = signal(), finishA = signal(), waitingA = signal(), enteredC = signal(), finishC = signal();
    // A: 今の持ち主。解放で引継ぎ用のlockを待つ時は、待ちに入ったことを知らせる。
    const doneA = withFileLock(target, async () => { enteredA.open(); await finishA.promise; }, { sleep: async () => { waitingA.open(); await pause(5); } });
    await enteredA.promise;
    const tokenA = JSON.parse(await readFile(lock, 'utf8')).token;
    let reads = 0, entered = false, contentC = null, doneC = null, refusedC = null;
    const read = async (path, encoding) => {
      reads += 1;
      const content = await readFile(path, encoding);
      if (reads === at) {
        // 読んだ後に A が仕事を終えて解放する（解放が待つなら、待ちに入るまで進める）。
        finishA.open();
        await Promise.race([doneA, waitingA.promise]);
        // 別の処理 C が lock を取りに来る。入れなかった時は、その理由を残す。
        doneC = withFileLock(target, async () => { entered = true; contentC = await readFile(lock, 'utf8'); enteredC.open(); await finishC.promise; });
        await Promise.race([enteredC.promise, doneC.catch(error => { refusedC = error.message; })]);
      }
      // 判断の時には、A のプロセスは終わっている（A の lock の pid を終わったものにして返す）。
      const holder = JSON.parse(content);
      return holder.token === tokenA ? JSON.stringify({ ...holder, pid: 999999 }) : content;
    };
    try {
      await removeAbandonedLock(lock, { readFile: read });
      assert.ok(reads >= at, `${label}まで進んだ（読み取り ${reads} 回）`);
      const after = await readOrNull(lock);
      if (entered) {
        // C が中に入れたなら、その lock は残っている（除去に消されていない）。
        assert.equal(after, contentC, `中にいる別の処理の lock が消えた（残り: ${after}）`);
      } else {
        // C が入れなかったなら、それは A の lock がまだ有ったから（使用中）で、別の理由ではない。
        assert.equal(refusedC, `Record is locked: ${target}`);
      }
    } finally {
      finishA.open(); finishC.open();
      await doneA;
      await doneC?.catch(() => {});
    }
    assert.equal(await exists(`${lock}.takeover`), false);
  });
}

test('持ち主が生きている lock なら、残ったlockの除去は引継ぎ用のlockを取らずに下見だけで見送る（ふだんの待ちが解放を遅らせない）', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`;
  let reads = 0, takeoverWhileReading = null;
  await withFileLock(target, async () => {
    await removeAbandonedLock(lock, { readFile: async (...args) => {
      reads += 1; takeoverWhileReading = await exists(`${lock}.takeover`); return readFile(...args);
    } });
    assert.equal(await exists(lock), true);
  });
  assert.equal(reads, 1);
  assert.equal(takeoverWhileReading, false);
  assert.equal(await exists(lock), false);
});

test('残ったlockの除去の途中なら、通常の解放は引継ぎ用のlockが空くのを待ってから自分のlockを読んで外す', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`;
  const reading = signal(), gate = signal(), events = [];
  let removal = null, reads = 0;
  const result = await withFileLock(target, async () => {
    removal = removeAbandonedLock(lock, { readFile: async (...args) => {
      reads += 1;
      // 下見では、持ち主が終わっているように見せて、引継ぎ用のlockを取らせる。
      if (reads === 1) return JSON.stringify({ pid: 999999 });
      events.push('除去の読み取り'); reading.open(); await gate.promise;
      const content = await readFile(...args); events.push('除去の読み終わり'); return content;
    } });
    await Promise.race([reading.promise, removal]);
    return 'done';
  }, {
    readFile: async (...args) => { events.push('解放の読み取り'); return readFile(...args); },
    sleep: async () => { events.push('解放の待ち'); gate.open(); await pause(5); },
  }).finally(() => gate.open());
  await removal;
  assert.equal(result, 'done');
  // 解放は、除去が引継ぎ用のlockの下で読んでいる間に待ちへ入り、除去が終わってから読む。
  assert.equal(events.indexOf('解放の待ち'), 1, events.join(' → '));
  assert.deepEqual(events.filter(event => event !== '解放の待ち'), ['除去の読み取り', '除去の読み終わり', '解放の読み取り']);
  assert.equal(await exists(lock), false);
  assert.equal(await exists(`${lock}.takeover`), false);
});

test('通常の解放の途中なら、残ったlockの除去は引継ぎ用のlockの下の読み直しをせず、lock を消さずに次の機会へ回す', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`;
  let removalReads = 0, checked = false, takeoverDuringRelease = null, lockAfterRemoval = null;
  assert.equal(await withFileLock(target, async () => 'done', { readFile: async (...args) => {
    if (!checked) {
      checked = true;
      takeoverDuringRelease = await exists(`${lock}.takeover`);
      // 下見では持ち主が終わっているように見せる（引継ぎ用のlockを取りに行かせる）。
      await removeAbandonedLock(lock, { readFile: async () => { removalReads += 1; return JSON.stringify({ pid: 999999 }); } });
      lockAfterRemoval = await exists(lock);
    }
    return readFile(...args);
  } }), 'done');
  assert.equal(takeoverDuringRelease, true);
  assert.equal(removalReads, 1, '下見だけで、引継ぎ用のlockの下の読み直しをしない');
  assert.equal(lockAfterRemoval, true);
  assert.equal(await exists(lock), false);
  assert.equal(await exists(`${lock}.takeover`), false);
});

test('引継ぎ用のlockが空かないまま上限（約 3 秒。hook の timeout 10 秒より十分短い）を過ぎたら、通常の解放は例外にせず lock を残す', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`;
  const { sleep, waits } = noSleep();
  let reads = 0;
  assert.equal(await withFileLock(target, async () => { await writeFile(`${lock}.takeover`, ''); return 'done'; }, {
    readFile: async (...args) => { reads += 1; return readFile(...args); }, sleep,
  }), 'done');
  assert.equal(reads, 0);
  assert.equal(await exists(lock), true);
  // ほかの処理の引継ぎ用のlock（新しいもの）は外さない。
  assert.equal(await exists(`${lock}.takeover`), true);
  const total = waits.reduce((sum, ms) => sum + ms, 0);
  assert.ok(total >= 3_000 && total < 5_000, `待ちの合計 ${total}ms`);
  // 後ろの解放は、引継ぎ用のlockが空けば自分のlockを外す（試験の後片付けと競わないよう、終わるまで待つ）。
  await rm(`${lock}.takeover`);
  for (let i = 0; i < 150 && (await exists(lock) || await exists(`${lock}.takeover`)); i += 1) await pause(20);
  assert.equal(await exists(lock), false);
  assert.equal(await exists(`${lock}.takeover`), false);
});

test('解放が上限で残した lock は、持ち主のプロセスが終わり、引継ぎ用のlockが古くなれば、待つ処理が外して中へ入れる', async t => {
  const root = await directory(t), target = join(root, 'record'), lock = `${target}.lock`, worker = join(root, 'worker.mjs');
  const shared = new URL('../tools/lib/shared.mjs', import.meta.url).href;
  // 別プロセス: 中で新しい引継ぎ用のlockを作り（ほかの処理が持っている状態）、解放は待ちを差し替えて上限まで進め、lock を残して終わる。
  await writeFile(worker, `import { withFileLock } from ${JSON.stringify(shared)};
import { writeFile } from 'node:fs/promises';
const [target] = process.argv.slice(2);
await withFileLock(target, async () => { await writeFile(target + '.lock.takeover', ''); }, { sleep: async () => {} });
`);
  const code = await new Promise(done => spawn(process.execPath, [worker, target], { stdio: 'ignore' }).on('exit', done));
  assert.equal(code, 0);
  assert.equal(await exists(lock), true, '上限で lock を残した');
  // 引継ぎ用のlockが古くなるまでの時間（10 秒）が過ぎたものとして、更新の時刻を戻す。
  const old = new Date(Date.now() - 60_000);
  await utimes(`${lock}.takeover`, old, old);
  assert.equal(await withWaitingLock(target, async () => 'ok', { waitMs: 2000 }), 'ok');
  assert.equal(await exists(lock), false);
  assert.equal(await exists(`${lock}.takeover`), false);
});

test('解放が上限で lock を残しても、同じプロセスが動き続けていれば、引継ぎ用のlockが空いた後に後ろで自分のlockを外し、同じ記録をまた使える', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`;
  const { sleep } = noSleep();
  assert.equal(await withFileLock(target, async () => { await writeFile(`${lock}.takeover`, ''); return 'first'; }, { sleep }), 'first');
  assert.equal(await exists(lock), true, '上限で lock を残した');
  // 持ち主（このプロセス）は生きているので、待つ処理の除去では外れない。引継ぎ用のlockが古くなった（10 秒）ものとして時刻を戻す。
  const old = new Date(Date.now() - 60_000);
  await utimes(`${lock}.takeover`, old, old);
  assert.equal(await withWaitingLock(target, async () => 'second', { waitMs: 3000 }), 'second');
  assert.equal(await exists(lock), false);
  assert.equal(await exists(`${lock}.takeover`), false);
});

test('引継ぎ用のlockが使用中なら、残ったlockの除去は下見だけで、例外にせず lock を残す', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`;
  await abandoned(target);
  await writeFile(`${lock}.takeover`, '');
  let reads = 0;
  assert.equal(await removeAbandonedLock(lock, { readFile: async (...args) => { reads += 1; return readFile(...args); } }), undefined);
  assert.equal(reads, 1);
  assert.equal(await exists(lock), true);
  assert.equal(await exists(`${lock}.takeover`), true);
});

test('引継ぎの途中で止まった古い引継ぎ用のlockは、通常の解放が外してから自分のlockを外す', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`;
  const { sleep, waits } = noSleep();
  assert.equal(await withFileLock(target, async () => {
    await writeFile(`${lock}.takeover`, '');
    const old = new Date(Date.now() - 60_000);
    await utimes(`${lock}.takeover`, old, old);
    return 'done';
  }, { sleep }), 'done');
  assert.equal(waits.length, 1);
  assert.equal(await exists(lock), false);
  assert.equal(await exists(`${lock}.takeover`), false);
});

// 古い引継ぎ用のlockの削除は、固定名のlock（`${lock}.takeover.lock`）を取った下で古さを確かめ直してから行う。
// 引継ぎ用のlockには持ち主の token を書き、外す時は自分の token の時だけ消す。
// どちらも、ほかの処理が古い残りを消して新しく取り直した引継ぎ用のlockを消さない（2 つの処理が同時に引継ぎ用のlockを持たない）ため。
const fsp = createRequire(import.meta.url)('node:fs/promises');
// fs/promises の関数を差し替え、shared.mjs の import にも反映する。戻す関数を返す。
function patchFs(name, replacement) {
  const real = fsp[name];
  fsp[name] = replacement(real);
  syncBuiltinESMExports();
  return () => { fsp[name] = real; syncBuiltinESMExports(); };
}
const makeOld = path => { const old = new Date(Date.now() - 60_000); return utimes(path, old, old); };
// 残ったlockの除去で、引継ぎ用のlockの下の読み直し（2 回目の読み取り）の後に止まる差し替え。止まった時の引継ぎ用のlockの中身を残す。
function pausingRemoval(lock) {
  const reached = signal(), go = signal();
  let reads = 0, takeoverContent = null;
  const readFile_ = async (...args) => {
    const content = await readFile(...args);
    reads += 1;
    if (reads === 2) { takeoverContent = await readOrNull(`${lock}.takeover`); reached.open(); await go.promise; }
    return content;
  };
  return { readFile: readFile_, reached: reached.promise, go: go.open, reads: () => reads, takeoverContent: () => takeoverContent };
}
const countingRead = () => { let reads = 0; return { readFile: async (...args) => { reads += 1; return readFile(...args); }, reads: () => reads }; };

test('古い引継ぎ用のlockの古さを判断した後に、ほかの処理が残りを消して新しく取り直しても、その新しい引継ぎ用のlockを消さない', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`, takeover = `${lock}.takeover`;
  await abandoned(target);
  await writeFile(takeover, '');
  await makeOld(takeover);
  // A の古さの判定（引継ぎ用のlockの 1 回目の stat）の後で止める。
  const statted = signal(), resumeA = signal();
  let pauseNext = true;
  const restore = patchFs('stat', real => async (path, ...rest) => {
    const result = await real(path, ...rest);
    if (path === takeover && pauseNext) { pauseNext = false; statted.open(); await resumeA.promise; }
    return result;
  });
  let removalA = null, removalB = null;
  const paused = pausingRemoval(lock);
  try {
    removalA = removeAbandonedLock(lock);
    await statted.promise;
    // B1: 古い残りを消すだけで、この回は中へ入らない。
    await removeAbandonedLock(lock);
    assert.equal(await exists(takeover), false, '古い残りは消えた');
    assert.equal(await exists(lock), true);
    // B2: 新しい引継ぎ用のlockを取り、その下で読み直したところで止まる。
    removalB = removeAbandonedLock(lock, { readFile: paused.readFile });
    await paused.reached;
    const fresh = paused.takeoverContent();
    assert.notEqual(fresh, null, 'B2 は引継ぎ用のlockを持っている');
    // A が続きを行っても、B2 の新しい引継ぎ用のlockは消えない。
    resumeA.open();
    await removalA;
    assert.equal(await readOrNull(takeover), fresh, 'B2 の引継ぎ用のlockが消えた');
    // ほかの処理 C は引継ぎ用のlockを取れず、下見だけで見送る（2 つの処理が同時に引継ぎ用のlockの下に入らない）。
    const readC = countingRead();
    await removeAbandonedLock(lock, { readFile: readC.readFile });
    assert.equal(readC.reads(), 1, 'C が引継ぎ用のlockの下に入った');
    assert.equal(await exists(lock), true);
  } finally {
    resumeA.open(); paused.go();
    await removalA?.catch(() => {}); await removalB?.catch(() => {});
    restore();
  }
  // B2 が持ち主の終わった lock を外し、自分の引継ぎ用のlockを外す。
  assert.equal(await exists(lock), false);
  assert.equal(await exists(takeover), false);
  assert.equal(await exists(`${takeover}.lock`), false);
});

test('引継ぎ用のlockを 10 秒より長く持った持ち主が外す時に、次の持ち主の引継ぎ用のlockを消さない', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`, takeover = `${lock}.takeover`;
  await abandoned(target);
  const realNow = Date.now;
  const paused = pausingRemoval(lock);
  let removalC = null, fresh = null, readD = null;
  try {
    // A: 引継ぎ用のlockの下で読み直した時に、20 秒たったことにする。その間に B が古い残りとして消し、C が新しく取って止まる。
    let readsA = 0;
    await removeAbandonedLock(lock, { readFile: async (...args) => {
      const content = await readFile(...args);
      readsA += 1;
      if (readsA === 2) {
        Date.now = () => realNow() + 20_000;
        await removeAbandonedLock(lock);
        assert.equal(await exists(takeover), false, 'B が A の古い引継ぎ用のlockを消した');
        removalC = removeAbandonedLock(lock, { readFile: paused.readFile });
        await paused.reached;
        fresh = paused.takeoverContent();
      }
      return content;
    } });
    assert.notEqual(fresh, null, 'C は引継ぎ用のlockを持っている');
    // A は外す時に C の引継ぎ用のlockを消さない。
    assert.equal(await readOrNull(takeover), fresh, 'A が C の引継ぎ用のlockを消した');
    // 時刻を戻し、持ち主の終わった lock をもう一度置く。ほかの処理 D は、C が持つ引継ぎ用のlockを取れずに下見だけで見送る。
    Date.now = realNow;
    await abandoned(target);
    readD = countingRead();
    await removeAbandonedLock(lock, { readFile: readD.readFile });
    assert.equal(readD.reads(), 1, 'D が引継ぎ用のlockの下に入った');
    assert.equal(await exists(lock), true);
  } finally {
    Date.now = realNow;
    paused.go();
    await removalC?.catch(() => {});
  }
  // C が持ち主の終わった lock を外し、自分の引継ぎ用のlockを外す。
  assert.equal(await exists(lock), false);
  assert.equal(await exists(takeover), false);
  assert.equal(await exists(`${takeover}.lock`), false);
});

test('引継ぎ用のlockを長く持った持ち主は、固定名のlockの下で自分のものか読み直して外す（その間、古い残りの削除は入れない）', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`, takeover = `${lock}.takeover`, guard = `${takeover}.lock`;
  await abandoned(target);
  const realNow = Date.now;
  let guardWhileReading = null, takeoverAfterB = null, readsTakeover = 0, restore = () => {};
  try {
    let readsA = 0;
    await removeAbandonedLock(lock, { readFile: async (...args) => {
      const content = await readFile(...args);
      readsA += 1;
      if (readsA === 2) {
        // A が引継ぎ用のlockを 20 秒持ったことにする。A が外す前に引継ぎ用のlockを読む時に、固定名のlockがあるかと、
        // ほかの処理 B が A の引継ぎ用のlockを古い残りとして消せるかを見る（B の時には時刻を戻し、引継ぎ用のlockの時刻だけを古くする）。
        Date.now = () => realNow() + 20_000;
        restore = patchFs('readFile', real => async (path, ...rest) => {
          const result = await real(path, ...rest);
          if (path === takeover && readsTakeover === 0) {
            readsTakeover += 1;
            Date.now = realNow;
            guardWhileReading = await exists(guard);
            await makeOld(takeover);
            await abandoned(target);
            await removeAbandonedLock(lock);
            takeoverAfterB = await exists(takeover);
          }
          return result;
        });
      }
      return content;
    } });
  } finally {
    restore();
    Date.now = realNow;
  }
  assert.equal(readsTakeover, 1, '外す前に引継ぎ用のlockを読んだ');
  assert.equal(guardWhileReading, true, '固定名のlockの下で読んだ');
  assert.equal(takeoverAfterB, true, 'A が読み直してから消すまでの間に、B が古い残りとして消した');
  // A は自分の引継ぎ用のlockと固定名のlockを外した。B のために置き直した持ち主の終わった lock は、次の除去が外す。
  assert.equal(await exists(takeover), false);
  assert.equal(await exists(guard), false);
  await removeAbandonedLock(lock);
  assert.equal(await exists(lock), false);
  assert.equal(await exists(takeover), false);
});

test('固定名のlockの残りが新しい間は、古い引継ぎ用のlockを消さない。固定名のlockの残りも古くなれば外れ、待つ処理が中へ入れる', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`, takeover = `${lock}.takeover`, guard = `${takeover}.lock`;
  await abandoned(target);
  await writeFile(takeover, '');
  await makeOld(takeover);
  // 古い残りの削除の途中で殺された処理の、固定名のlockの残り（まだ新しい）。
  await writeFile(guard, '');
  await removeAbandonedLock(lock);
  assert.equal(await exists(takeover), true, '固定名のlockが新しい間は消さない');
  assert.equal(await exists(lock), true);
  // 固定名のlockの残りが古くなった（10 秒）ものとして時刻を戻すと、順に外れて中へ入れる。
  await makeOld(guard);
  assert.equal(await withWaitingLock(target, async () => 'ok', { waitMs: 2000 }), 'ok');
  assert.equal(await exists(lock), false);
  assert.equal(await exists(takeover), false);
  assert.equal(await exists(guard), false);
});

test('古い引継ぎ用のlockが 1 つだけ残っていれば、待つ処理が外して中へ入れる（固定名のlockは残さない）', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`, takeover = `${lock}.takeover`;
  await abandoned(target);
  await writeFile(takeover, '');
  await makeOld(takeover);
  assert.equal(await withWaitingLock(target, async () => 'ok', { waitMs: 2000 }), 'ok');
  assert.equal(await exists(lock), false);
  assert.equal(await exists(takeover), false);
  assert.equal(await exists(`${takeover}.lock`), false);
});

test('引継ぎ用のlockには持ち主の token を書く。ふだんの解放は引継ぎ用のlockを読まず、固定名のlockも使わない', async t => {
  const target = join(await directory(t), 'record'), lock = `${target}.lock`, takeover = `${lock}.takeover`;
  let content = null, guardSeen = null, takeoverReads = 0, ownRead = false;
  const restoreUnlink = patchFs('unlink', real => async (path, ...rest) => {
    // 消される直前の中身をこの試験が読む（この読み取りは数えない）。
    if (path === takeover) { ownRead = true; content = await readOrNull(takeover); ownRead = false; guardSeen = await exists(`${takeover}.lock`); }
    return real(path, ...rest);
  });
  const restoreRead = patchFs('readFile', real => async (path, ...rest) => {
    if (path === takeover && !ownRead) takeoverReads += 1;
    return real(path, ...rest);
  });
  try { assert.equal(await withFileLock(target, async () => 'done'), 'done'); }
  finally { restoreRead(); restoreUnlink(); }
  assert.match(content ?? '', /^[0-9a-f-]{36}$/, `引継ぎ用のlockの中身: ${content}`);
  assert.equal(guardSeen, false);
  assert.equal(takeoverReads, 0, 'ふだんの解放で引継ぎ用のlockを読んだ');
  assert.equal(await exists(lock), false);
  assert.equal(await exists(takeover), false);
});
