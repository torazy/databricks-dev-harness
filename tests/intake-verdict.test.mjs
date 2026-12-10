// 審判（verdict-contract）の承認の後に intake を動かしても、審判が凍結した要件・ベンチマークを壊さない。
// 内容の変わらない再 approve は文書を書き換えない（冪等）。審判が承認済みなら、要件・ベンチマークを変える approve と answer を
// 「verdict revise」の案内付きで拒否し、何も書かない。Databricks にも npm にも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import process from 'node:process';
import { createIntake, answerIntake, approveIntake } from '../tools/lib/intake.mjs';
import { answerAsHuman, approveAsHuman, appendHumanTurn } from './helpers/intake-human.mjs';
import { runVerdictCommand } from '../tools/lib/verdict.mjs';
import { approveViaBoard } from './helpers/approval-route.mjs';
import { parseFrontmatter, readJson, sha256 } from '../tools/lib/shared.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const fail = [process.execPath, '-e', 'process.exit(1)'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// timestamp() は秒の精度。1 秒以上あけて、updated が変わりうる状況で再 approve する。
const PAUSE = 1100;

async function fixture(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, 'harness-intake-verdict-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-intake-verdict-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  await writeFile(join(root, 'work/evidence/human.md'), '人が検査の十分さを確かめた記録。\n');
  return root;
}

const create = root => createIntake(root, { title: '在庫API', summary: '合成受付。実資源へのアクセスはしない。', workload: ['api'] });
const answerAll = async (root, m) => {
  for (const q of m.questions) await answerAsHuman(root, { id: m.id, question: q.id, answer: `合成の回答（${q.id}）`, actor: 'fixture' });
};
const approve = (root, m) => approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' });
const verdict = (root, sub, ...rest) => runVerdictCommand(root, sub, rest);

// intake create → 全問 answer → approve → verdict init・check add・run --expect-fail・approval create --gate verdict-contract
async function approvedWithVerdict(t) {
  const root = await fixture(t);
  const m = await create(root);
  await answerAll(root, m);
  await approve(root, m);
  const session = m.sessionId;
  assert.equal((await verdict(root, 'init', '--session', session)).exitCode, 0);
  const items = (await readJson(join(root, 'work/verdict', `${session}.json`))).items;
  assert.ok(items.length > 0);
  for (const { ac } of items) await verdict(root, 'check', 'add', '--session', session, '--ac', ac, '--kind', 'bundle-validate', '--', ...fail);
  const baseline = await verdict(root, 'run', '--session', session, '--expect-fail');
  assert.equal(baseline.exitCode, 0, baseline.text);
  await approveViaBoard(root,{ session, gate: 'verdict-contract', actor: 'owner', evidence: 'work/evidence/human.md' });
  assert.equal(await sessionField(root, m, 'gate'), 'verdict-contract');
  return { root, m, session };
}

const sessionField = async (root, m, key) => parseFrontmatter(await readFile(join(root, m.artifacts.sessionPath), 'utf8'))[key];
const bytesOf = (root, paths) => Promise.all(paths.map(path => readFile(join(root, path))));

// 案件の全ファイルの sha256（lock の残りも検出する）。
async function snapshot(root, directory = root, out = {}) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await snapshot(root, path, out);
    else out[path.slice(root.length + 1).replaceAll('\\', '/')] = sha256(await readFile(path));
  }
  return out;
}

async function assertVerdictFresh(root, session) {
  const status = await verdict(root, 'status', '--session', session);
  assert.equal(status.report.stale, false, status.text);
  assert.deepEqual(status.report.drift, []);
  assert.equal(status.report.requirementChanged, false);
  assert.equal(status.report.approved, true);
  // run も stale・drift で止まらず、検査を回す（検査はわざと失敗する）。
  const run = await verdict(root, 'run', '--session', session);
  assert.equal(run.report.status, 'fail', run.text);
}

test('審判の承認後に内容を変えずに再 approve しても、要件・ベンチマークの bytes と session の gate は変わらず、審判は stale・drift にならない', async t => {
  const { root, m, session } = await approvedWithVerdict(t);
  const frozen = [m.artifacts.requirementPath, m.artifacts.benchmarkPath, m.artifacts.sessionPath, m.artifacts.planPath];
  const before = await bytesOf(root, frozen);
  await sleep(PAUSE);
  const again = await approve(root, m);
  assert.equal(again.status, 'accepted');
  assert.deepEqual(await bytesOf(root, frozen), before);
  assert.equal(await sessionField(root, m, 'gate'), 'verdict-contract');
  assert.equal(await sessionField(root, m, 'gate_status'), 'approved');
  assert.equal((await readJson(join(root, 'work/approvals', session, 'product-intent.json'))).decision, 'approved');
  await assertVerdictFresh(root, session);
});

test('審判の承認後に機能設計だけを変えて approve すると通り、product-intent の受領証は機能設計の sha だけが変わり、審判は stale にならない', async t => {
  const { root, m, session } = await approvedWithVerdict(t);
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  const previous = (await readJson(receiptPath)).artifactHashes;
  const frozen = [m.artifacts.requirementPath, m.artifacts.benchmarkPath, m.artifacts.sessionPath];
  const before = await bytesOf(root, frozen);
  const functions = join(root, m.designPath);
  await writeFile(functions, `${await readFile(functions, 'utf8')}\n<!-- 審判の承認の後に機能設計だけを直した -->\n`);
  await sleep(PAUSE);
  await approve(root, m);
  const receipt = await readJson(receiptPath);
  assert.equal(receipt.decision, 'approved');
  assert.deepEqual(Object.keys(receipt.artifactHashes).sort(), Object.keys(previous).sort());
  const changed = Object.keys(previous).filter(path => previous[path] !== receipt.artifactHashes[path]);
  assert.deepEqual(changed, [m.designPath]);
  assert.equal(receipt.artifactHashes[m.designPath], sha256(await readFile(functions)));
  assert.deepEqual(await bytesOf(root, frozen), before);
  assert.equal(await sessionField(root, m, 'gate'), 'verdict-contract');
  await assertVerdictFresh(root, session);
});

test('審判の承認後の intake answer と、要件の本文が変わる approve は「verdict revise」の案内で拒否し、どのファイルも書かない', async t => {
  const { root, m, session } = await approvedWithVerdict(t);
  // 前提: 人は会話で答えている（会話の記録への書き足しは、拒否で何も書かないことを確かめる前に済ませる）。
  const changeQuote = 'はい、承認の後に変えた回答でお願いします。';
  await appendHumanTurn(root, { shown: 'Q-01 の答えの案: 承認の後に変えた回答', quote: changeQuote });
  const before = await snapshot(root);
  await assert.rejects(answerIntake(root, { id: m.id, question: 'Q-01', answer: '承認の後に変えた回答', actor: 'owner', via: 'chat', quote: changeQuote }), /verdict revise/);
  assert.deepEqual(await snapshot(root), before);
  // 依頼記録（intake.json）の回答を直接書き換えた状況: approve は回答の欄を要件定義に描き直すので要件の本文が変わる。
  // 前提: 書き換えた回答も人が会話で了承している（照合の記録をその発言に合わせる。合わない時は照らし直しで断られる）。
  const editQuote = 'はい、依頼記録を直接書き換えた回答で。';
  const edit = await appendHumanTurn(root, { shown: 'Q-01 の答えの案: 依頼記録を直接書き換えた回答', quote: editQuote });
  const manifestPath = join(root, 'docs/product/intake', m.id, 'intake.json');
  const manifest = await readJson(manifestPath);
  Object.assign(manifest.questions.find(q => q.id === 'Q-01'), { answer: '依頼記録を直接書き換えた回答', quote: editQuote, humanEntryId: edit.entryId });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  const approveQuote = 'この内容で承認し直します。';
  await appendHumanTurn(root, { quote: approveQuote });
  const edited = await snapshot(root);
  await sleep(PAUSE);
  await assert.rejects(approveIntake(root, { id: m.id, actor: 'owner', evidence: '合成の判断', via: 'chat', quote: approveQuote }), /verdict revise/);
  assert.deepEqual(await snapshot(root), edited);
  await assertVerdictFresh(root, session);
  // 案内のとおり審判の承認を取り消せば、回答できる（審判の無い session と同じ動き）。
  await verdict(root, 'revise', '--session', session, '--reason', '要件を変えるため');
  const answered = await answerAsHuman(root, { id: m.id, question: 'Q-01', answer: '取り消しの後に変えた回答', actor: 'owner' });
  assert.equal(answered.approval, undefined);
  assert.equal(parseFrontmatter(await readFile(join(root, m.artifacts.requirementPath), 'utf8')).status, 'draft');
});

test('審判の無い session で内容を変えずに再 approve しても要件・ベンチマーク・計画の bytes は変わらず、session の gate は今までどおり product-intent に戻す', async t => {
  const root = await fixture(t);
  const m = await create(root);
  await answerAll(root, m);
  const first = await approve(root, m);
  const requirement = await readFile(join(root, m.artifacts.requirementPath), 'utf8');
  assert.equal(parseFrontmatter(requirement).status, 'accepted');
  assert.equal(parseFrontmatter(requirement).updated, first.updatedAt, '初回の approve は今までどおり書く');
  const stable = [m.artifacts.requirementPath, m.artifacts.benchmarkPath, m.artifacts.planPath, m.artifacts.sessionPath];
  const before = await bytesOf(root, stable);
  await sleep(PAUSE);
  const again = await approve(root, m);
  assert.notEqual(again.updatedAt, first.updatedAt);
  assert.deepEqual(await bytesOf(root, stable), before);
  // 審判の無い session では gate を product-intent に戻す動きを変えない。
  const sessionPath = join(root, m.artifacts.sessionPath);
  await writeFile(sessionPath, (await readFile(sessionPath, 'utf8')).replace(/^gate: .*$/m, 'gate: ui-mock'));
  await approve(root, m);
  assert.equal(await sessionField(root, m, 'gate'), 'product-intent');
  assert.equal(await sessionField(root, m, 'updated'), (await readJson(join(root, 'docs/product/intake', m.id, 'intake.json'))).updatedAt);
});

// 台帳の形を「質問: 」「回答: 」の行に変えた。0.13.0 までの形で承認し審判も承認した session は、
// 回答が変わっていなければ再 approve で台帳を書き換えない（審判が凍結した要件の bytes を保つ）。
const LEDGER = /<!-- intake-answers:start -->[\s\S]*?<!-- intake-answers:end -->/;
const legacyLedger = text => text.replace(LEDGER, block => block.replace(/^質問: /gm, '').replace(/^回答: /gm, ''));

// 0.13.0 で承認した状態を合成する: approve の後、審判の前に、台帳を旧い形に戻し、承認の記録の sha を合わせる。
async function approvedLegacyWithVerdict(t) {
  const root = await fixture(t);
  const m = await create(root);
  await answerAll(root, m);
  await approve(root, m);
  const rp = m.artifacts.requirementPath, session = m.sessionId;
  const legacy = legacyLedger(await readFile(join(root, rp), 'utf8'));
  assert.doesNotMatch(legacy.match(LEDGER)[0], /^(?:質問|回答): /m);
  await writeFile(join(root, rp), legacy);
  const sha = sha256(Buffer.from(legacy));
  const receiptPath = join(root, 'work/approvals', session, 'product-intent.json');
  const receipt = await readJson(receiptPath);
  receipt.artifactHashes[rp] = sha;
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
  const manifestPath = join(root, 'docs/product/intake', m.id, 'intake.json');
  const manifest = await readJson(manifestPath);
  manifest.approval.artifactHashes[rp] = sha;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  assert.equal((await verdict(root, 'init', '--session', session)).exitCode, 0);
  const items = (await readJson(join(root, 'work/verdict', `${session}.json`))).items;
  for (const { ac } of items) await verdict(root, 'check', 'add', '--session', session, '--ac', ac, '--kind', 'bundle-validate', '--', ...fail);
  const baseline = await verdict(root, 'run', '--session', session, '--expect-fail');
  assert.equal(baseline.exitCode, 0, baseline.text);
  await approveViaBoard(root,{ session, gate: 'verdict-contract', actor: 'owner', evidence: 'work/evidence/human.md' });
  return { root, m, session, legacy };
}

test('0.13.0 までの形の台帳で審判まで承認した session は、回答が同じなら再 approve で要件の bytes を変えず、審判は stale・drift にならない', async t => {
  const { root, m, session, legacy } = await approvedLegacyWithVerdict(t);
  const frozen = [m.artifacts.requirementPath, m.artifacts.benchmarkPath, m.artifacts.sessionPath, m.artifacts.planPath];
  const before = await bytesOf(root, frozen);
  await sleep(PAUSE);
  assert.equal((await approve(root, m)).status, 'accepted');
  assert.deepEqual(await bytesOf(root, frozen), before);
  assert.equal(await readFile(join(root, m.artifacts.requirementPath), 'utf8'), legacy);
  assert.equal(await sessionField(root, m, 'gate'), 'verdict-contract');
  await assertVerdictFresh(root, session);
});

test('旧い形の台帳を残すのは今の回答とちょうど一致する時だけ。依頼記録の回答が変わっていれば、審判の承認後の approve は今までどおり「verdict revise」で拒否し、何も書かない', async t => {
  const { root, m } = await approvedLegacyWithVerdict(t);
  // 前提: 書き換えた回答も人が会話で了承している（照合の記録をその発言に合わせる）。承認の言葉も先に会話の記録へ書く。
  const editQuote = 'はい、依頼記録を直接書き換えた回答で。';
  const edit = await appendHumanTurn(root, { shown: 'Q-01 の答えの案: 依頼記録を直接書き換えた回答', quote: editQuote });
  const manifestPath = join(root, 'docs/product/intake', m.id, 'intake.json');
  const manifest = await readJson(manifestPath);
  Object.assign(manifest.questions.find(q => q.id === 'Q-01'), { answer: '依頼記録を直接書き換えた回答', quote: editQuote, humanEntryId: edit.entryId });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  const approveQuote = 'この内容で承認し直します。';
  await appendHumanTurn(root, { quote: approveQuote });
  const edited = await snapshot(root);
  await sleep(PAUSE);
  await assert.rejects(approveIntake(root, { id: m.id, actor: 'owner', evidence: '合成の判断', via: 'chat', quote: approveQuote }), /verdict revise/);
  assert.deepEqual(await snapshot(root), edited);
});
