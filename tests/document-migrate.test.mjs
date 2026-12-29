// 既存の要件の文書（旧形式・形 2）を形 3 の正本の組へ移す道具（docs migrate-plan・migrate-check・migrate-apply）の試験。
// 計画（AC-1）・照合（AC-2）・確定（AC-3）を確かめる。
// 材料は tests/fixtures/document-migrate/（project/ は 0.9.1 の旧形式と形 2 の要件定義を持つ架空の案件、migrated/ は書き直し済みの形 3 の組と対応表の埋め方）。
// 一時のフォルダーに写して使い、材料は書き換えない。Databricks にも npm にも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPLY_RECORD_FILE, CONSENT_FILE, DRAFT_DIRECTORY, ID_MAP_FILE, MIGRATE_MAPPING_FILE, MIGRATE_PLAN_FORMAT, applyMigration, checkMigration, migrationSourceProblem, migrationWeightEstimate, planMigration, stripRelationNotes,
} from '../tools/lib/document-migrate.mjs';
import { allocateRequirementIds } from '../tools/lib/product-documents.mjs';
import { planReformat } from '../tools/lib/document-reformat.mjs';
import { harnessManagedPath } from '../tools/lib/distribution.mjs';
import { writeBoardDecision } from '../tools/lib/intake.mjs';
import { ANSWER_EXPORT_FORMAT } from '../tools/lib/requirements-import.mjs';
import { VIEW_RECORD_NAME } from '../tools/lib/requirements-views.mjs';
import { appendHumanTurn, answerAsHuman, fillRequirementTemplate } from './helpers/intake-human.mjs';
import { boardRouteArgs } from './helpers/approval-route.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(repository, 'tests/fixtures/document-migrate');
const temporaryBase = await realpath(tmpdir());
const STOCK = 'docs/product/requirements/在庫-要件定義.md';
const SHIP = 'docs/product/requirements/出荷-要件定義.md';
const STOCK_FN = 'docs/product/functions/在庫-機能設計.md';
const SHIP_FN = 'docs/product/functions/出荷-機能設計.md';
const STOCK_ID = '20261001-000000-000-在庫';
const STOCK_INTAKE = `docs/product/intake/${STOCK_ID}/intake.json`;
const OLD_SESSION = `work/sessions/${STOCK_ID}-delivery.md`;
const OLD_PLAN = 'work/plans/在庫-実行計画.md';
const OLD_RECEIPT = `work/approvals/${STOCK_ID}-delivery/product-intent.json`;
const SET = 'docs/product/requirements';
const PLAN = 'work/evidence/2026-12-06-要件の形3への移行';
const NOW = new Date(2026, 11, 6, 10, 0, 0);

async function scratch(t, prefix = 'harness-migrate-') {
  const root = await mkdtemp(join(temporaryBase, prefix));
  t.after(async () => { assert.ok(root.startsWith(temporaryBase + sep)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  return root;
}
async function project(t) {
  const root = await scratch(t);
  await cp(join(FIXTURE, 'project'), root, { recursive: true });
  return root;
}
const put = async (root, path, text) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
const read = (root, path) => readFile(join(root, path), 'utf8');
async function replaceIn(root, path, from, to) {
  const text = await read(root, path);
  assert.ok(text.includes(from), `${path} に「${from}」がある（材料の前提）`);
  await writeFile(join(root, path), text.replace(from, to));
}
// フォルダーの全部のファイルのバイト（相対パス → 中身）。
async function snapshot(root, directory = '') {
  const files = new Map();
  const base = directory ? join(root, directory) : root;
  if (!existsSync(base)) return files;
  for (const entry of await readdir(base, { withFileTypes: true })) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) for (const [key, value] of await snapshot(root, path)) files.set(key, value);
    else files.set(path, await readFile(join(root, path)));
  }
  return files;
}
const changedPaths = (before, after) => [...new Set([...before.keys(), ...after.keys()])].filter(path => !before.get(path)?.equals(after.get(path) ?? Buffer.alloc(0))).sort();

const plan = (root, options = {}) => planMigration(root, { docs: [STOCK], designs: [STOCK_FN], out: PLAN, now: NOW, ...options });
// AI の書き直しの代わり: 書き直し済みの形 3 の組を写し、対応表を材料の埋め方で埋める。
async function rewrite(root, planPath = PLAN) {
  await cp(join(FIXTURE, 'migrated/docs'), join(root, 'docs'), { recursive: true });
  const fill = JSON.parse(await readFile(join(FIXTURE, 'migrated/対応.json'), 'utf8')).rows;
  const path = join(root, planPath, MIGRATE_MAPPING_FILE);
  const text = (await readFile(path, 'utf8')).split('\n').map(line => {
    const match = /^\| (\d+) \| (.*?) \| (.*?) \| 未記入 \| 未記入 \| 未記入 \|$/.exec(line);
    if (!match || !fill[match[1]]) return line;
    const [target, disposition, reason] = fill[match[1]];
    return `| ${match[1]} | ${match[2]} | ${match[3]} | ${target} | ${disposition} | ${reason} |`;
  }).join('\n');
  await writeFile(path, text);
}
async function migrated(t) {
  const root = await project(t);
  await plan(root);
  await rewrite(root);
  return root;
}
const check = (root, tier = '2') => checkMigration(root, { plan: PLAN, tier });
const problemsOf = async (root, tier) => (await check(root, tier)).problems;

// ---- AC-1: 計画 ----

test('計画（承認した範囲の確かめの受領証）: 了承の一覧の古くなる承認に requirement-scope-*.json を並べず、作るものの決定は並べる', async t => {
  const root = await project(t);
  const scopePath = `work/approvals/${STOCK_ID}-delivery/requirement-scope-20261003-000000-000.json`;
  await put(root, scopePath, JSON.stringify({ schemaVersion: 1, sessionId: `${STOCK_ID}-delivery`, gate: 'requirement-scope', decision: 'approved', decidedAt: '2026-10-03T00:00:00Z' }));
  await plan(root);
  const consent = await read(root, `${PLAN}/${CONSENT_FILE}`);
  assert.match(consent, /## 古くなる承認と受領証[\s\S]*work\/approvals\/20261001-000000-000-在庫-delivery\/product-intent\.json`/);
  assert.ok(!consent.includes('requirement-scope-'), '確かめの受領証は並べない');
});

test('計画（旧形式）: 写し・台帳・対応表・ID の対応の表・了承の一覧を work/evidence/ に作り、docs/product/ を変えない', async t => {
  const root = await project(t);
  const before = await snapshot(root, 'docs/product');
  const report = await plan(root);
  assert.deepEqual(changedPaths(before, await snapshot(root, 'docs/product')), [], 'docs/product/ は変えない');
  assert.equal(report.plan, PLAN);
  assert.equal(report.round, 1, '最初の移行は第 1 回');
  const inventory = JSON.parse(await read(root, `${PLAN}/inventory.json`));
  assert.equal(inventory.format, MIGRATE_PLAN_FORMAT);
  assert.deepEqual(inventory.documents.map(document => [document.path, document.kind]), [[STOCK, 'requirement'], [STOCK_FN, 'design']]);
  assert.deepEqual(inventory.documents[0].docIds, ['REQ-01']);
  assert.equal((await read(root, `${PLAN}/before/${STOCK}`)), await read(root, STOCK), '要件定義の写し');
  assert.equal((await read(root, `${PLAN}/before/${STOCK_FN}`)), await read(root, STOCK_FN), '設計書の写し');
  assert.equal(inventory.set.exists, false);
  assert.ok(inventory.set.create.includes(`${SET}/00-目的と範囲.md`), '形 3 の組が無ければ雛形から作る物を一覧にする');
  // 受入条件（複数行の物は空白をまとめた本文）と、設計書の機能の ID が台帳にある。
  const acceptance = inventory.documents[0].items.filter(item => item.kind === 'acceptance').map(item => [item.key, item.text]);
  assert.deepEqual(acceptance, [['AC-01', '在庫が足りない注文を断る'], ['AC-02', '在庫の一覧で 商品ごとの残りの数を確かめられる']]);
  assert.deepEqual(inventory.documents[1].items.map(item => [item.kind, item.key]), [['id', 'FN-01']]);
  const mapping = await read(root, `${PLAN}/${MIGRATE_MAPPING_FILE}`);
  assert.match(mapping, /^\| 行 \| 旧の項目 \| 種類 \| 移した先 \| 扱い \| 理由・備考 \|$/m);
  assert.match(mapping, /^\| 2 \| `REQ-01` \| 目印 \| — \| 削除 \| 旧の目印/m, '目印は決まった理由で削除として先に書く');
  const ids = await read(root, `${PLAN}/${ID_MAP_FILE}`);
  assert.match(ids, /\| `docs\/product\/requirements\/在庫-要件定義\.md` \| REQ-01 \| `20261001-000000-000-在庫` \| 2026-10-02T00:00:00Z \| 未記入 \|/);
  assert.match(ids, /\| `20261001-000000-000-在庫` \| Q-02 \| answered \| 経路なし \|/);
  const consent = await read(root, `${PLAN}/${CONSENT_FILE}`);
  assert.match(consent, /## 古くなる承認と受領証[\s\S]*work\/approvals\/20261001-000000-000-在庫-delivery\/product-intent\.json`（product-intent、2026-10-02T00:00:00Z）/);
  assert.match(consent, /## 会話で記録し直す人の判断の問い[\s\S]*経路の無い答え Q-01、Q-02/);
  // 重い行の見込みは、業務利用の表の 2 行（要求）と業務の決まりの箇条書き 1 件で 3（書き直し済みの材料の重い行 REQ-03・REQ-04・BR-01 と同じ数）。
  assert.match(consent, /## 機能ごとの重い行と軽い行の見込み[\s\S]*\| `docs\/product\/requirements\/在庫-要件定義\.md` \| 3 \| 0 \| 2 \|/);
  assert.match(consent, /段のある依頼の記録が無い/);
  // 同じフォルダーには書かない。次の計画は第 2 回。
  await assert.rejects(plan(root), /既にあります/);
  assert.equal((await plan(root, { out: `${PLAN}-2` })).round, 2);
});

test('計画（形 2）: 形 2 の要件定義も移せる。--doc を省くと移せる物を全部入れ、形 3 の文書は外した理由に出す', async t => {
  const root = await project(t);
  await put(root, `${SET}/00-製品.md`, await readFile(join(FIXTURE, 'migrated', SET, '00-製品.md'), 'utf8'));
  const report = await planMigration(root, { out: PLAN, now: NOW });
  assert.deepEqual(report.documents.map(document => document.path), [SHIP, STOCK]);
  assert.deepEqual(report.excluded, [{ path: `${SET}/00-製品.md`, reason: '形 3 の文書（移行の対象は旧形式と形 2 の要件定義だけ）' }]);
  const inventory = JSON.parse(await read(root, `${PLAN}/inventory.json`));
  assert.equal(inventory.set.exists, true, '形 3 の組があれば写しを置く');
  assert.equal(await read(root, `${PLAN}/before/${SET}/00-製品.md`), await read(root, `${SET}/00-製品.md`));
  assert.deepEqual(inventory.documents.find(document => document.path === SHIP).docIds, ['REQ-02']);
});

// 移せない要件定義を 1 件ずつ作る（凍結中・進行中・依頼の記録の無い物）。
async function withExcluded(t) {
  const root = await project(t);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  // 凍結中: 出荷の作業記録に承認済みの審判。
  const ship = '20261101-000000-000-出荷-delivery';
  await put(root, `work/verdict/${ship}.json`, JSON.stringify({ schemaVersion: 1, session: ship, requirement: SHIP, requirementSha256: '0'.repeat(64), testSpecs: [], items: [{ ac: 'AC-03', task: null, checks: [], result: null }], baseline: null, createdAt: '2026-11-03T00:00:00Z', updatedAt: '2026-11-03T00:00:00Z' }));
  await put(root, `work/approvals/${ship}/verdict-contract.json`, JSON.stringify({ schemaVersion: 1, sessionId: ship, gate: 'verdict-contract', decision: 'approved', actor: 'owner', evidence: 'x', artifactHashes: {}, decidedAt: '2026-11-03T00:00:00Z' }));
  // 進行中: 在庫の作業記録が終わっていない。
  await replaceIn(root, OLD_SESSION, 'status: completed', 'status: active');
  // 依頼の記録の無い要件定義。
  await put(root, `${SET}/請求-要件定義.md`, '---\nid: x\nstatus: draft\n---\n\n# 請求 — 要件定義書\n\n## 受入条件\n\n- AC-09: 請求書を出せる\n');
  return root;
}

test('計画: --doc を省くと、凍結中・進行中・依頼の記録の無い要件定義を計画に入れず、外した理由を出す', async t => {
  const root = await withExcluded(t);
  await put(root, `${SET}/発注-要件定義.md`, '---\nid: y\nstatus: draft\n---\n\n# 発注\n');
  await put(root, 'docs/product/intake/20261201-000000-000-発注/intake.json', JSON.stringify({ schemaVersion: 1, id: '20261201-000000-000-発注', sessionId: 'S-発注', title: '発注', status: 'accepted', sources: [], questions: [], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', artifacts: { requirementPath: `${SET}/発注-要件定義.md`, sessionPath: 'work/sessions/S-発注.md', planPath: 'work/plans/発注.md' } }));
  const report = await planMigration(root, { out: PLAN, now: NOW });
  assert.deepEqual(report.documents.map(document => document.path), [`${SET}/発注-要件定義.md`]);
  const reasons = Object.fromEntries(report.excluded.map(entry => [entry.path, entry.reason]));
  assert.match(reasons[SHIP], /^凍結中/);
  assert.match(reasons[STOCK], /^進行中（作業記録 20261001-000000-000-在庫-delivery/);
  assert.match(reasons[`${SET}/請求-要件定義.md`], /^依頼の記録が無い/);
  assert.match(await read(root, `${PLAN}/${CONSENT_FILE}`), /- 外す: `docs\/product\/requirements\/出荷-要件定義\.md` — 凍結中/);
});

test('計画: 形 3 の文書・役割の外・凍結中・進行中・依頼の記録の無い要件定義を --doc で指定すると、何も書かずに失敗する', async t => {
  const root = await withExcluded(t);
  await put(root, `${SET}/00-製品.md`, await readFile(join(FIXTURE, 'migrated', SET, '00-製品.md'), 'utf8'));
  for (const [doc, pattern] of [
    [`${SET}/00-製品.md`, /形 3 の文書/], [STOCK_FN, /役割の外/], [SHIP, /凍結中/], [STOCK, /進行中/], [`${SET}/請求-要件定義.md`, /依頼の記録が無い/],
  ]) {
    await assert.rejects(planMigration(root, { docs: [doc], out: PLAN, now: NOW }), pattern, doc);
    assert.equal(existsSync(join(root, PLAN)), false, `${doc}: 計画のフォルダーを作らない`);
  }
});

test('計画: --out は work/evidence/ の直下の 1 段だけ。深いフォルダーは何も書かずに失敗し、回の番号は直下の計画から続く', async t => {
  const root = await project(t);
  assert.equal((await plan(root)).round, 1);
  for (const out of ['work/evidence/a/b', `${PLAN}/次`, 'work/evidence']) {
    await assert.rejects(plan(root, { out }), /--out は work\/evidence\/ の直下の新しいフォルダー/, out);
  }
  assert.equal(existsSync(join(root, 'work/evidence/a')), false, '深いフォルダーを作らない');
  assert.equal(existsSync(join(root, PLAN, '次')), false);
  assert.equal((await plan(root, { out: `${PLAN}-2` })).round, 2, '直下の次の計画は第 2 回');
});

test('計画: 審判の記録が読めない時は止めて verdict status を案内する', async t => {
  const root = await project(t);
  const ship = '20261101-000000-000-出荷-delivery';
  await put(root, `work/approvals/${ship}/verdict-contract.json`, JSON.stringify({ schemaVersion: 1, sessionId: ship, gate: 'verdict-contract', decision: 'approved' }));
  await assert.rejects(plan(root), /審判の記録が読めない作業記録があります（20261101-000000-000-出荷-delivery）[\s\S]*verdict status/);
  assert.equal(existsSync(join(root, PLAN)), false);
});

test('計画: 受入条件・機能・画面・データの番号が製品の中で重なる時と、受入条件の本文に定義の無くなる ID がある時は失敗して一覧を出す', async t => {
  const cases = [
    ['受入条件', async root => replaceIn(root, SHIP, '- AC-03: 出荷を登録すると', '- AC-01: 出荷を登録すると'), /受入条件の番号の重なり: AC-01（docs\/product\/requirements\/在庫-要件定義\.md と docs\/product\/requirements\/出荷-要件定義\.md）/],
    ['機能', async root => replaceIn(root, SHIP_FN, '| FN-02 | 出荷の登録', '| FN-01 | 出荷の登録'), /写す番号の重なり: FN-01（docs\/product\/functions\/在庫-機能設計\.md と docs\/product\/functions\/出荷-機能設計\.md）/],
    ['画面', async root => {
      await replaceIn(root, STOCK_FN, '| FN-01 | 在庫の引き当て | AC-01 |', '| FN-01 | 在庫の引き当て | AC-01 |\n\n画面: UI-01');
      await replaceIn(root, SHIP_FN, '| FN-02 | 出荷の登録 | AC-03 |', '| FN-02 | 出荷の登録 | AC-03 |\n\n画面: UI-01');
    }, /写す番号の重なり: UI-01/],
    ['データ', async root => {
      await replaceIn(root, STOCK_FN, '| FN-01 | 在庫の引き当て | AC-01 |', '| FN-01 | 在庫の引き当て | AC-01 |\n\nデータ: DATA-01');
      await replaceIn(root, SHIP, '## 受入条件', 'データ: DATA-01\n\n## 受入条件');
    }, /写す番号の重なり: DATA-01（docs\/product\/functions\/在庫-機能設計\.md と docs\/product\/requirements\/出荷-要件定義\.md）/],
    ['定義の無くなる ID', async root => replaceIn(root, STOCK, '- AC-01: 在庫が足りない注文を断る', '- AC-01: 在庫が足りない注文を断る（Q-01 の答え。REQ-01）'), /受入条件の本文に定義の無くなる ID: docs\/product\/requirements\/在庫-要件定義\.md の AC-01 に Q-01、REQ-01/],
  ];
  for (const [label, change, pattern] of cases) {
    await t.test(label, async t => {
      const root = await project(t);
      await change(root);
      await assert.rejects(plan(root), error => pattern.test(error.message) && /移行の外で人と決めてください/.test(error.message));
      assert.equal(existsSync(join(root, PLAN)), false);
    });
  }
});

test('計画: ベンチマークは「依頼の記録が無い」でなく、添える要件定義とその扱いを外した理由に出し、--doc で指定すると失敗する', async t => {
  const root = await project(t);
  const BENCH = `${SET}/出荷-ベンチマーク.md`;
  // 形 2 の依頼が作るベンチマーク（依頼の記録の benchmarkPath と front matter の requirement: が要件定義を指す）。
  await put(root, BENCH, `---\nid: 20261101-000000-000-出荷-benchmark\nstatus: draft\nrequirement: ${SHIP}\nupdated: 2026-11-01T00:00:00Z\ndoc_format: 2\n---\n\n# 出荷 — ベンチマーク\n\n## ベンチマーク\n`);
  await replaceIn(root, 'docs/product/intake/20261101-000000-000-出荷/intake.json', `"functionsPath": "${SHIP_FN}",`, `"benchmarkPath": "${BENCH}",\n    "functionsPath": "${SHIP_FN}",`);
  // 添える要件定義が進行中の時: 理由は進行中（通し試験で「依頼の記録が無い」と出た場合）。
  await replaceIn(root, 'work/sessions/20261101-000000-000-出荷-delivery.md', 'status: completed', 'status: active');
  const active = await planMigration(root, { out: PLAN, now: NOW });
  const reasons = Object.fromEntries(active.excluded.map(entry => [entry.path, entry.reason]));
  assert.match(reasons[SHIP], /^進行中/);
  assert.match(reasons[BENCH], /^ベンチマーク（docs\/product\/requirements\/出荷-要件定義\.md に添える正解付きの問い。形 3 にせず形 2 のまま置くので移さない）。添える要件定義は外す: 進行中（作業記録 20261101-000000-000-出荷-delivery/);
  assert.doesNotMatch(reasons[BENCH], /依頼の記録が無い/);
  assert.match(await read(root, `${PLAN}/${CONSENT_FILE}`), /- 外す: `docs\/product\/requirements\/出荷-ベンチマーク\.md` — ベンチマーク（/);
  await assert.rejects(planMigration(root, { docs: [BENCH], out: `${PLAN}-x`, now: NOW }), /--doc docs\/product\/requirements\/出荷-ベンチマーク\.md は移せません: ベンチマーク（/);
  assert.equal(existsSync(join(root, `${PLAN}-x`)), false);
  // 添える要件定義が移せる時も、ベンチマークは移さない（要件定義は移す）。
  await replaceIn(root, 'work/sessions/20261101-000000-000-出荷-delivery.md', 'status: active', 'status: completed');
  const movable = await planMigration(root, { out: `${PLAN}-2`, now: NOW });
  assert.ok(movable.documents.some(document => document.path === SHIP));
  assert.match(movable.excluded.find(entry => entry.path === BENCH).reason, /^ベンチマーク（.*）。添える要件定義は移せる$/);
});

// 通し試験の 0.9.1 の要件定義（受注の登録）と同じ書き方の材料。書き直した結果は重い 6（要求 3・業務の決まり 2・権限の非機能 1）・軽い 3（非機能）。
const ORDER_REQUIREMENT = `---
id: ${STOCK_ID}
title: 受注の登録
status: accepted
owner: 営業事務の課長
intake: ${STOCK_INTAKE}
created: 2026-10-01T00:00:00Z
updated: 2026-10-02T00:00:00Z
---

# 受注の登録 — 要件定義書

<!-- harness:item REQ-01 -->

> 文書ID: REQ-01。状態: たたき台（未承認）。

## 目的と利用者

- 改善したい業務と期待する効果: 注文を画面で登録し、在庫の引き当て漏れを無くす。登録から確定まで5分以内（Q-01）
- 使う人・役割・責任者・成功の測り方: 営業事務の担当が登録し、営業の課長が確定後の取消を行う

## 対象範囲と対象外

- 今回作る範囲 / 作らない範囲: 受注の登録・在庫の引き当て・確定まで（Q-02）

## 業務利用

| 業務・利用場面 | 担当者 | 始まり・入力 | 通常の流れと結果 | 例外・取消・やり直し | 根拠 |
|---|---|---|---|---|---|
| 受注の登録と確定 | 営業事務の担当 | 電話・メールの注文 | 画面で登録し、在庫を引き当てて確定する。在庫が減る | 在庫が足りない時は確定できず不足の数を出す。確定の後の取消は課長だけ | Q-01/Q-04 |

## 使う機能の候補

- **rich-app**: AppKitの画面とサーバーを分ける。
- **lakebase**: LakebaseのPostgreSQLトランザクション。

## データ・権限・品質・費用

- 入出力、正本、データの責任者、読む/更新する範囲: 受注と在庫の正本はLakebase。営業事務が受注を登録・訂正し、在庫は引き当てで減る
- 機密の区分、利用権限、監査、保存期間・削除、外部への送信: 取引先の名前と注文の内容は社外秘。営業事務と営業の課長だけが使う（Q-03）
- 応答時間・件数・鮮度・可用性・精度の目標と根拠: 確定の応答は3秒以内。1日30件
- クラウド・エディション、環境、費用の上限: AWS の Premium。開発と本番の2環境。費用は月5万円まで（Q-05）

## 受入条件

<!-- harness:item AC-01 -->
- AC-01: 在庫のある商品を3点登録して確定すると、受注の状態が確定になる。
<!-- harness:item AC-02 -->
- AC-02: 在庫が足りない商品を確定しようとすると確定できず、
  不足している数が画面に出る。

## 確認事項

- [x] **Q-01 product-outcome** — 営業事務が画面で登録し、引き当て漏れを無くす。
`;

test('計画: 重い行と軽い行の見込みは、業務利用の表の流れと例外の文・業務の決まりの箇条書き・非機能の箇条書きを数える（通し試験の書き方で重い 6・軽い 3）', async t => {
  assert.deepEqual(migrationWeightEstimate(ORDER_REQUIREMENT), { heavy: 6, light: 3, acceptance: 2 });
  // 雛形のまま（「未確定」だけ）の行と、使う機能の候補・確認事項は数えない。
  const template = (await readFile(join(repository, 'harness/templates/product-requirement.md'), 'utf8')).replace(/\{\{[a-zA-Z0-9]+\}\}/g, 'x');
  assert.deepEqual([migrationWeightEstimate(template).heavy, migrationWeightEstimate(template).light], [0, 0]);
  // 形 2 の材料（業務利用の 1 行。流れ 1 文・例外 1 文）は重い 2。
  assert.deepEqual(migrationWeightEstimate(await readFile(join(FIXTURE, 'project', SHIP), 'utf8')), { heavy: 2, light: 0, acceptance: 2 });
  // 了承の一覧に同じ数が出る。
  const root = await project(t);
  await writeFile(join(root, STOCK), ORDER_REQUIREMENT);
  await plan(root);
  assert.match(await read(root, `${PLAN}/${CONSENT_FILE}`), /\| `docs\/product\/requirements\/在庫-要件定義\.md` \| 6 \| 3 \| 2 \|/);
});

test('計画: 形 3 の組が無ければ、計画のフォルダーに雛形の置き換えを済ませた組の下書きと番号の記録を作り、写すと requirements id が旧の番号の次を配る。組があれば作らない', async t => {
  const root = await project(t);
  const before = await snapshot(root, 'docs/product');
  const report = await plan(root);
  assert.deepEqual(changedPaths(before, await snapshot(root, 'docs/product')), [], 'docs/product/ は変えない');
  const draft = `${PLAN}/${DRAFT_DIRECTORY}/${SET}`;
  assert.equal(report.draft, draft);
  const names = ['00-目的と範囲.md', '01-回答の記録.md', '02-全体に関わること.md', '20-業務フロー.md', '21-機能と画面.md', '22-データ.md', '23-用語.md', '24-確かめる例.md', '30-未決.md'];
  for (const name of names) {
    const text = await read(root, `${draft}/${name}`);
    assert.doesNotMatch(text, /\{\{/, `${name}: 雛形の置き換えが済んでいる`);
    assert.match(text, /^doc_format: 3$/m);
    assert.match(text, new RegExp(`^created: ${NOW.toISOString().replace(/\.\d{3}Z$/, 'Z')}$`, 'm'), `${name}: 作った時刻は計画の時刻`);
  }
  const product = await read(root, `${draft}/00-目的と範囲.md`);
  // 題は「<製品名> — 目的と範囲」（雛形の題を変えた。見ている中身は今までどおり、製品の名前が題に入ること）。
  assert.match(product, /^# 在庫 — 目的と範囲$/m, '製品の名前（product.config.json が無ければ移す依頼の題）');
  // 「答える人」の表は、読み取りがまとまりを読める列（材料の書き直し済みの 00-目的と範囲 と同じ列）。
  assert.match(product, /## 答える人\n\n\| 呼び名 \| 誰か \| 主に読むまとまり \|\n\|---\|---\|---\|/);
  assert.doesNotMatch(product, /\| 答える範囲 \| 答え方 \|/);
  // 番号の記録は、製品の文書に書かれた番号を使用済みとして載せる（要求 REQ-01・02、受入条件 AC-01〜04、機能 FN-01・02）。
  const record = JSON.parse(await read(root, `${draft}/番号の記録.json`));
  assert.deepEqual(record, { schemaVersion: 1, highest: { AC: 4, FN: 2, REQ: 2 } });
  const consent = await read(root, `${PLAN}/${CONSENT_FILE}`);
  assert.match(consent, /- 下書き: .*`work\/evidence\/2026-12-06-要件の形3への移行\/下書き\/docs\/product\/requirements\/`.*を `docs\/product\/requirements\/` へ写してから書き直す/);
  // 写すと requirements id が使え、旧の文書の番号を使い回さない。
  await cp(join(root, draft), join(root, SET), { recursive: true });
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'REQ' })).ids, ['REQ-03']);
  assert.deepEqual((await allocateRequirementIds(root, { kind: 'AC' })).ids, ['AC-05']);
  // 形 3 の組が既にある案件では下書きを作らない。
  const other = await project(t);
  await put(other, `${SET}/00-製品.md`, await readFile(join(FIXTURE, 'migrated', SET, '00-製品.md'), 'utf8'));
  const existing = await planMigration(other, { docs: [STOCK], out: PLAN, now: NOW });
  assert.equal(existing.draft, null);
  assert.equal(existsSync(join(other, PLAN, DRAFT_DIRECTORY)), false);
  assert.doesNotMatch(await read(other, `${PLAN}/${CONSENT_FILE}`), /- 下書き:/);
});

test('計画: --design を省くと、移す要件定義と同じ依頼か同じ名前の機能の設計書を「--design に足すとよい物」として了承の一覧に出す。指定した時は出さない', async t => {
  const root = await project(t);
  await put(root, 'docs/product/ui/在庫-画面設計.md', '---\nid: x\nstatus: draft\n---\n\n# 在庫 — 画面設計\n');
  const report = await planMigration(root, { docs: [STOCK], out: PLAN, now: NOW });
  assert.deepEqual(report.suggestedDesigns, [STOCK_FN, 'docs/product/ui/在庫-画面設計.md'], '出荷の設計書は勧めない');
  assert.match(report.summary, /--design に足す候補: docs\/product\/functions\/在庫-機能設計\.md、docs\/product\/ui\/在庫-画面設計\.md/);
  const consent = await read(root, `${PLAN}/${CONSENT_FILE}`);
  assert.match(consent, /## --design に足すとよい物[\s\S]*- `docs\/product\/functions\/在庫-機能設計\.md` — 依頼 20261001-000000-000-在庫 の設計書、同じ名前の機能（在庫）の設計書\n- `docs\/product\/ui\/在庫-画面設計\.md` — 同じ名前の機能（在庫）の設計書/);
  assert.doesNotMatch(consent, /出荷-機能設計/);
  const given = await plan(root, { out: `${PLAN}-2` });
  assert.deepEqual(given.suggestedDesigns, []);
  assert.doesNotMatch(await read(root, `${PLAN}-2/${CONSENT_FILE}`), /--design に足すとよい物/);
});

test('計画: --design の候補は機能・画面・外部 IF・データの役割の設計書に限り、同じ名前のテスト仕様・全体設計は勧めない', async t => {
  const root = await project(t);
  await put(root, 'docs/product/tests/在庫-テスト仕様.md', '---\nid: x\nstatus: draft\n---\n\n# 在庫 — テスト仕様\n');
  await put(root, 'docs/product/architecture/在庫-全体設計.md', '---\nid: x\nstatus: draft\n---\n\n# 在庫 — 全体設計\n');
  await put(root, 'docs/product/interfaces/在庫-外部IF.md', '---\nid: x\nstatus: draft\n---\n\n# 在庫 — 外部IF\n');
  await put(root, 'docs/product/data/在庫-データ設計.md', '---\nid: x\nstatus: draft\n---\n\n# 在庫 — データ設計\n');
  const report = await planMigration(root, { docs: [STOCK], out: PLAN, now: NOW });
  assert.deepEqual(report.suggestedDesigns, ['docs/product/data/在庫-データ設計.md', STOCK_FN, 'docs/product/interfaces/在庫-外部IF.md']);
  const consent = await read(root, `${PLAN}/${CONSENT_FILE}`);
  assert.doesNotMatch(consent, /テスト仕様|全体設計/);
});

test('計画: 下書きの番号の記録の上限を超える番号が製品の文書にあると、何も書かずに止めて一覧を出す', async t => {
  const root = await project(t);
  await replaceIn(root, STOCK_FN, '| FN-01 | 在庫の引き当て | AC-01 |', '| FN-01 | 在庫の引き当て | AC-01 |\n\n参考: REQ-1000001');
  await assert.rejects(planMigration(root, { docs: [STOCK], out: PLAN, now: NOW }),
    error => /番号の記録の上限（1000000）を超える番号: REQ-1000001（docs\/product\/functions\/在庫-機能設計\.md）/.test(error.message) && /移行の外で人と決めてください/.test(error.message));
  assert.equal(existsSync(join(root, PLAN)), false);
  // 上限ちょうどの番号は載せる（止めない）。
  const edge = await project(t);
  await replaceIn(edge, STOCK_FN, '| FN-01 | 在庫の引き当て | AC-01 |', '| FN-01 | 在庫の引き当て | AC-01 |\n\n参考: REQ-1000000');
  await planMigration(edge, { docs: [STOCK], out: PLAN, now: NOW });
  assert.equal(JSON.parse(await read(edge, `${PLAN}/${DRAFT_DIRECTORY}/${SET}/番号の記録.json`)).highest.REQ, 1000000);
});

test('計画: 形 3 の組が既にある案件でも、上限を超える番号を持つ旧の文書があれば、何も書かずに止めて一覧を出す', async t => {
  const root = await project(t);
  await put(root, `${SET}/00-製品.md`, await readFile(join(FIXTURE, 'migrated', SET, '00-製品.md'), 'utf8'));
  await replaceIn(root, STOCK, '- 在庫が足りない注文は受け付けない。', '- 在庫が足りない注文は受け付けない。\n\n参考: REQ-1000001');
  const before = await snapshot(root);
  await assert.rejects(planMigration(root, { docs: [STOCK], out: PLAN, now: NOW }),
    error => /番号の記録の上限（1000000）を超える番号: REQ-1000001（docs\/product\/requirements\/在庫-要件定義\.md）/.test(error.message) && /移行の外で人と決めてください/.test(error.message));
  assert.equal(existsSync(join(root, PLAN)), false, '計画のフォルダーを作らない');
  assert.deepEqual(changedPaths(before, await snapshot(root)), [], '何も書かない');
});

test('今の作り直しの道具は変わらない: 形 2 の要件定義は reformat-plan で断る', async t => {
  const root = await project(t);
  await assert.rejects(planReformat(root, { docs: [SHIP] }), /既に新しい形（doc_format: 2）です/);
});

// ---- AC-2: 照合 ----

test('照合: 本文の「道具」の照合の条件を全部満たす材料で成功する（受入条件の末尾に関係の注記を足しても成功）', async t => {
  const root = await migrated(t);
  const report = await check(root);
  assert.deepEqual(report.problems, []);
  assert.equal(report.ok, true);
  assert.deepEqual([report.round, report.tier, report.units, report.holes], [1, 2, ['在庫'], ['ISS-01']]);
  assert.match(await read(root, STOCK), /- AC-01: 在庫が足りない注文を断る（要求: REQ-03）（決まり: BR-01）/, '材料の前提: 末尾に関係の注記');
  assert.equal(stripRelationNotes('在庫が足りない注文を断る（要求: REQ-03）（決まり: BR-01）'), '在庫が足りない注文を断る');
});

test('関係の注記として外すのは ID の並び（区切り「、」「,」、範囲「〜」、半角の括弧も）だけで、ID でない文を含む注記から先は外さない', () => {
  assert.equal(stripRelationNotes('断る（要求: REQ-03、REQ-04）(決まり: BR-01, BR-02)'), '断る');
  assert.equal(stripRelationNotes('断る（要求: REQ-03〜REQ-05）'), '断る');
  assert.equal(stripRelationNotes('断る（要求: ただし予約注文は受け付ける）（要求: REQ-03）（決まり: BR-01）'), '断る（要求: ただし予約注文は受け付ける）');
  assert.equal(stripRelationNotes('断る（要求: REQ-03）（決まり: BR-01）（決まり: 当日の注文だけ）'), '断る（要求: REQ-03）（決まり: BR-01）（決まり: 当日の注文だけ）');
  assert.equal(stripRelationNotes('断る（決まり: BR-01 の場合だけ）'), '断る（決まり: BR-01 の場合だけ）');
  assert.equal(stripRelationNotes('断る（要求: ）'), '断る（要求: ）');
  assert.equal(stripRelationNotes('断る（要求: XYZ-01）'), '断る（要求: XYZ-01）', '形 3 の ID の種類でない語は外さない');
});

// 照合の条件を 1 つずつ外す。[名前, 材料の変え方, 期待する問題の文]
const BROKEN = [
  ['写しの hash が台帳と違う', root => replaceIn(root, `${PLAN}/before/${STOCK}`, '在庫の一覧を見る', '在庫の一覧をみる'), /before\/ の写しの hash が台帳（inventory\.json）と違う/],
  ['台帳の項目に対応表の行が無い', root => replaceIn(root, `${PLAN}/${MIGRATE_MAPPING_FILE}`, '| 16 | `FN-01` |', '| 99 | `FN-01` |'), /16 行目のID「FN-01」の行が対応表に無い/],
  ['移した先が実在しない', root => replaceIn(root, `${PLAN}/${MIGRATE_MAPPING_FILE}`, '| docs/product/requirements/21-機能と画面.md#機能 |', '| docs/product/requirements/21-無い.md#機能 |'), /移した先の文書 docs\/product\/requirements\/21-無い\.md が無い/],
  ['移した先が形 3 の組でも形 2 の設計書でもない', root => replaceIn(root, `${PLAN}/${MIGRATE_MAPPING_FILE}`, '| docs/product/requirements/21-機能と画面.md#機能 |', `| ${STOCK_FN} |`), /形 3 の正本の組（docs\/product\/requirements\/ の doc_format: 3）か形 2 の設計書でない/],
  ['削除に理由が無い', root => replaceIn(root, `${PLAN}/${MIGRATE_MAPPING_FILE}`, '| 削除 | 問いの一覧（- [ ] **Q-… **）は形 3 の文法に合わない。答えは依頼の記録に残る |', '| 削除 | 未記入 |'), /15 行目の見出し「## 確認事項」: 削除の理由が無い/],
  ['受入条件の ID が変わる', root => replaceIn(root, STOCK, '- AC-02: 在庫の一覧で', '- AC-12: 在庫の一覧で'), /#受入条件 に AC-02 が無い/],
  ['受入条件の本文を 1 字変える', root => replaceIn(root, STOCK, '在庫が足りない注文を断る（要求', '在庫が足りない注文を拒む（要求'), /AC-01 の本文が旧と違う/],
  ['旧に無い受入条件の ID を足す', root => replaceIn(root, STOCK, '- AC-02: 在庫の一覧で', '- AC-07: 在庫を数え直せる（要求: REQ-03）\n- AC-02: 在庫の一覧で'), /受入条件 AC-07（在庫-要件定義\.md）: 旧の一覧と移す前の形 3 の組に無い受入条件の ID/],
  ['出どころに ID の形の語', root => replaceIn(root, STOCK, '移行（第 1 回の 6 行目）', '移行（第 1 回の 6 行目。Q-01）'), /REQ-03（在庫-要件定義\.md）: 出どころ「移行（第 1 回の 6 行目。Q-01）」に ID の形の語がある/],
  ['出どころの括弧の外に「依頼」', root => replaceIn(root, STOCK, '移行（第 1 回の 6 行目）', '依頼。移行（第 1 回の 6 行目）'), /REQ-03（在庫-要件定義\.md）: 出どころ「依頼。移行（第 1 回の 6 行目）」の括弧の外に「依頼」がある/],
  ['出どころが移行の形でない', root => replaceIn(root, STOCK, '移行（第 1 回の 9 行目）', 'AI の提案'), /BR-01（在庫-要件定義\.md）: 出どころ「AI の提案」が「移行（第 1 回の M 行目）」の形でない/],
  ['出どころの回の番号が違う', root => replaceIn(root, STOCK, '移行（第 1 回の 9 行目）', '移行（第 2 回の 9 行目）'), /回の番号が計画の第 1 回と違う/],
  ['出どころの行が移した行でない', root => replaceIn(root, STOCK, '移行（第 1 回の 9 行目）', '移行（第 1 回の 2 行目）'), /行 2 が、対応表の「移した」の行に無い/],
  ['移した行の状態が合意', root => replaceIn(root, STOCK, '| 移行（第 1 回の 9 行目） | 合意待ち |', '| 移行（第 1 回の 9 行目） | 合意 |'), /BR-01（在庫-要件定義\.md）: 移した行の状態が「合意」/],
  // 閉じた状態は承認の止め（approvalBlockers）から外れるので、移した行には書かせない。
  ['移した業務の決まりの状態が取り下げ', root => replaceIn(root, STOCK, '| 移行（第 1 回の 9 行目） | 合意待ち |', '| 移行（第 1 回の 9 行目） | 取り下げ |'), /BR-01（在庫-要件定義\.md）: 移した行の状態が「取り下げ」（「合意待ち」にする/],
  ['移した要求の状態が不採用', root => replaceIn(root, STOCK, '| 移行（第 1 回の 6 行目） | 合意待ち |', '| 移行（第 1 回の 6 行目） | 不採用 |'), /REQ-03（在庫-要件定義\.md）: 移した行の状態が「不採用」（「合意待ち」にする/],
  // 受入条件の本文の変更を、末尾の関係の注記に見せかけても通さない（注記として外すのは ID の並びだけ）。
  ['ID でない文の注記を関係の注記の前に足す', root => replaceIn(root, STOCK, '在庫が足りない注文を断る（要求: REQ-03）', '在庫が足りない注文を断る（要求: ただし予約注文は受け付ける）（要求: REQ-03）'), /AC-01 の本文が旧と違う/],
  ['ID でない文の注記を関係の注記の後ろに足す', root => replaceIn(root, STOCK, '在庫が足りない注文を断る（要求: REQ-03）（決まり: BR-01）', '在庫が足りない注文を断る（要求: REQ-03）（決まり: BR-01）（決まり: 当日の注文だけ）'), /AC-01 の本文が旧と違う/],
  ['移した例の人の答えが空でない', root => replaceIn(root, `${SET}/24-確かめる例.md`, `|${' 未確定 |'.repeat(9)}`,
    '| 在庫 3 に数量 2 の注文が 2 件来た | EX-01 | 受注担当 | 場合分け | A: 2 件目を断る B: 入荷待ち（おすすめ A） | A | 移行（第 1 回の 9 行目） | BR-01 | — |'), /EX-01（24-確かめる例\.md）: 移した例の「人の答え」が空でない/],
  ['移した共有の行がまとまりの要求を指さない', root => replaceIn(root, `${SET}/02-全体に関わること.md`, '| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |', '| 取消は当日だけ | BR-02 | — | 移行（第 1 回の 9 行目） | 合意待ち | — |'), /BR-02（02-全体に関わること\.md）: 移した共有の行が、移したまとまり（在庫）の要求を指していない/],
  ['front matter が doc_format: 3 でない', root => replaceIn(root, STOCK, 'doc_format: 3', 'doc_format: 2'), /front matter が doc_format: 3 でない/],
  ['front matter が part: まとまり でない', root => replaceIn(root, STOCK, 'part: まとまり', 'part: 全体'), /front matter が part: まとまり でない/],
  ['front matter が status: draft でない', root => replaceIn(root, STOCK, 'status: draft', 'status: accepted'), /front matter が status: draft でない/],
  ['旧の文書の ID を残していない', root => replaceIn(root, STOCK, 'migrated_from: REQ-01 ', 'migrated_from: '), /migrated_from に旧の文書の ID とパスが無い（REQ-01）/],
  ['intake: が計画の依頼の記録と違う', root => replaceIn(root, STOCK, 'intake: docs/product/intake/20261001-000000-000-在庫/intake.json', 'intake: docs/product/intake/x/intake.json'), /front matter の intake: が計画の依頼の記録/],
  ['形の検査の error', root => replaceIn(root, `${SET}/23-用語.md`, '言葉の意味を書きます。', 'REQ-03: 言葉の意味を書きます。'), /点検 form3-grammar: 23-用語\.md/],
  ['点検の失敗が穴に結ばれていない', async root => {
    await replaceIn(root, STOCK, '| 必須 | ISS-01 |', '| 必須 | — |');
    await replaceIn(root, `${SET}/30-未決.md`, '| 承認の前 | REQ-04 | 未決 |', '| 承認の前 | — | 未決 |');
  }, /点検 requirement-without-function: .*REQ-04.*（移行で書いた穴の未決が指していない）/],
  ['穴が承認を止めていない', root => replaceIn(root, `${SET}/30-未決.md`, '| 止める（在庫） |', '| 止めない |'), /未決 ISS-01（30-未決\.md）: 移行で書いた穴が、移したまとまりの承認を止めていない/],
  ['回答の取り込みの照合の失敗', root => replaceIn(root, `${SET}/01-回答の記録.md`, '## 答えの原文', '## 答えの原文\n\n## 画面からの取り込み（受注担当、版 0123456789ab、書き出し abcdefabcdef）\n\n| 質問 | ID | 答え（原文） | 答えた人 | 未決 | 版 | 書き出し | 経路 | 印 |\n|---|---|---|---|---|---|---|---|---|\n| 問い | ISS-01 | A | 受注担当 | — | 0123456789ab | abcdefabcdef | screen（file の控え） | — |'), /取り込みの照合 answer-import-unrecorded/],
];

for (const [label, change, pattern] of BROKEN) {
  test(`照合: 条件を外すと失敗する — ${label}`, async t => {
    const root = await migrated(t);
    await change(root);
    const report = await check(root);
    assert.equal(report.ok, false);
    assert.ok(report.problems.some(problem => pattern.test(problem)), `期待: ${pattern}\n実際:\n${report.problems.join('\n')}`);
  });
}

test('照合: 段は段のある依頼の記録のうち作った時刻が最も新しい物と同じ。段の無い製品では --tier が要る', async t => {
  const root = await migrated(t);
  const none = await check(root, null);
  assert.ok(none.problems.some(problem => /段: 段のある依頼の記録が無い/.test(problem)), none.problems.join('\n'));
  // 新しい依頼（段 3）と古い依頼（段 2）があれば、新しい物の段に合わせる。
  const intake = (id, createdAt, tier) => put(root, `docs/product/intake/${id}/intake.json`, JSON.stringify({ schemaVersion: 1, id, title: id, status: 'draft', sources: [], questions: [], createdAt, updatedAt: createdAt, tier, artifacts: {} }));
  await intake('20261102-000000-000-古い', '2026-11-02T00:00:00Z', 2);
  await intake('20261203-000000-000-新しい', '2026-12-03T00:00:00Z', 3);
  const mismatch = await check(root, '2');
  assert.ok(mismatch.problems.some(problem => /段: 指定の段 2 が、段のある依頼の記録のうち作った時刻が最も新しい物の段 3 と違う/.test(problem)), mismatch.problems.join('\n'));
  const latest = await check(root, null);
  assert.equal(latest.tier, 3);
  assert.ok(!latest.problems.some(problem => problem.startsWith('段:')), latest.problems.join('\n'));
});

test('出どころの形: 「移行（第 N 回の M 行目）」だけを通し、ID の形の語と括弧の外の「依頼」を断る', () => {
  const context = { round: 2, movedRows: new Set([5]) };
  assert.equal(migrationSourceProblem('移行（第 2 回の 5 行目）', context), null);
  assert.equal(migrationSourceProblem('移行(第2回の5行目)', context), null);
  assert.match(migrationSourceProblem('移行（第 2 回の 5 行目、REQ-01）', context), /ID の形の語/);
  assert.match(migrationSourceProblem('移行（ISS-01）', context), /ID の形の語/);
  assert.match(migrationSourceProblem('依頼 移行（第 2 回の 5 行目）', context), /括弧の外に「依頼」/);
  assert.match(migrationSourceProblem('', context), /形でない/);
  assert.match(migrationSourceProblem('移行（依頼の 5 行目）', context), /形でない/);
});

test('CLI: docs migrate-plan・migrate-check は harness.mjs から動き、照合の合否を終了コード 0 / 1 で返す', async t => {
  const root = await project(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  // 形 3 の組の無い案件では、計画が雛形から組の下書きを作るので、案件と同じく雛形も置く。
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'docs', ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 60_000 });
  const planned = run('migrate-plan', '--out', PLAN, '--doc', STOCK, '--design', STOCK_FN);
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stdout, /形 3 への移行の計画（第 1 回）を書きました（要件定義 1 件・設計書 1 件/);
  const failed = run('migrate-check', '--plan', PLAN, '--tier', '2');
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /^形 3 への移行の照合: 不合格/);
  await rewrite(root);
  const passed = run('migrate-check', '--plan', PLAN, '--tier', '2', '--json');
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.equal(JSON.parse(passed.stdout).ok, true);
  const wrong = run('migrate-check', '--plan', PLAN, '--doc', STOCK);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /指定できない引数: --doc/);
});

// ---- AC-3: 確定 ----

const IMMUTABLE = [OLD_SESSION, OLD_PLAN];

test('確定: 照合が失敗する時は何も変えずに失敗する', async t => {
  const root = await migrated(t);
  await replaceIn(root, STOCK, '| 移行（第 1 回の 9 行目） | 合意待ち |', '| 移行（第 1 回の 9 行目） | 合意 |');
  const before = await snapshot(root);
  const result = await applyMigration(root, { plan: PLAN, tier: '2', now: NOW });
  assert.equal(result.ok, false);
  assert.deepEqual(changedPaths(before, await snapshot(root)), []);
});

test('確定: 成功すると依頼の記録の段・受領証の取り消しと履歴・状態・作業記録と計画の結びを変え、移行の作業記録と計画を作る。古い作業記録と計画のバイトは変えない', async t => {
  const root = await migrated(t);
  const old = Object.fromEntries(await Promise.all(IMMUTABLE.map(async path => [path, await readFile(join(root, path))])));
  const result = await applyMigration(root, { plan: PLAN, tier: '2', now: NOW });
  assert.equal(result.ok, true, result.report?.problems?.join('\n'));
  const manifest = JSON.parse(await read(root, STOCK_INTAKE));
  const session = `${STOCK_ID}-migrate-1`;
  assert.equal(manifest.tier, 2);
  assert.equal(manifest.status, 'ready-for-approval');
  assert.equal(manifest.sessionId, session);
  assert.equal(manifest.artifacts.sessionPath, `work/sessions/${session}.md`);
  assert.equal(manifest.artifacts.planPath, `work/plans/${STOCK_ID}-移行1-実行計画.md`);
  assert.equal(manifest.artifacts.requirementPath, STOCK, '要件のパスは元のまま');
  assert.equal(Object.hasOwn(manifest, 'approval'), false);
  assert.equal(manifest.approvalHistory.at(-1).decidedAt, '2026-10-02T00:00:00Z');
  assert.deepEqual(manifest.migrationHistory.map(entry => [entry.round, entry.sessionId, entry.sessionPath, entry.planPath, entry.status]),
    [[1, `${STOCK_ID}-delivery`, OLD_SESSION, OLD_PLAN, 'accepted']], '古い結びは履歴の欄');
  const receipt = JSON.parse(await read(root, OLD_RECEIPT));
  assert.equal(receipt.decision, 'revoked');
  assert.match(receipt.reason, /migrated to doc_format 3 \(round 1\)/);
  const created = await read(root, manifest.artifacts.sessionPath);
  assert.match(created, /^gate: product-intent$/m);
  assert.match(created, /^gate_status: pending$/m);
  assert.match(created, new RegExp(`^requirement: ${STOCK.replaceAll('/', '\\/')}$`, 'm'));
  assert.match(await read(root, manifest.artifacts.planPath), /^status: blocked-on-intent$/m);
  for (const path of IMMUTABLE) assert.ok((await readFile(join(root, path))).equals(old[path]), `${path} のバイトは変えない`);
  const record = JSON.parse(await read(root, `${PLAN}/${APPLY_RECORD_FILE}`));
  assert.equal(record.intakes[0].revokedReceipt, OLD_RECEIPT, '何をしたかを計画のフォルダーに残す');
  await assert.rejects(applyMigration(root, { plan: PLAN, tier: '2', now: NOW }), /確定済み/);
});

// ---- AC-3: 子のプロセスで、確定の後の承認の止めとやり直し、承認の後の harness check ----
// check 全体を動かすため、配布の管理対象のファイルだけを一時フォルダーに写す（document-shape.test.mjs の copyManaged と同じ考え方）。
const CHECK_ROOT_FILES = new Set(['README.md', 'package.json', 'package-lock.json']);
const CHECK_PLACEHOLDERS = ['docs/product/README.md', 'docs/product/standards/DATABRICKS.md', 'docs/product/standards/FRONTEND.md', 'docs/product/standards/QUALITY.md', 'docs/product/standards/SECURITY.md'];
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', '.venv', 'venv', '.databricks', '__pycache__', '.pytest_cache']);
const PROJECT_DIRECTORIES = new Set(['apps', 'work', '.harness', 'tmp', 'test-results', 'playwright-report', 'docs/product']);
const SKILL_TARGETS = ['.claude/skills/', '.github/skills/'];
const SKILL_SOURCES = ['harness/skills', 'vendor/databricks-skills'];
function generatedSkillWithoutSource(source, path) {
  const target = SKILL_TARGETS.find(prefix => path.startsWith(prefix));
  return Boolean(target) && !SKILL_SOURCES.some(base => existsSync(join(source, base, path.slice(target.length))));
}
async function copyManaged(source, target, directory = '') {
  for (const entry of await readdir(directory ? join(source, directory) : source, { withFileTypes: true })) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { if (!SKIPPED_DIRECTORIES.has(entry.name) && !PROJECT_DIRECTORIES.has(path)) await copyManaged(source, target, path); }
    else if (entry.isFile() && (harnessManagedPath(path) || CHECK_ROOT_FILES.has(path)) && !generatedSkillWithoutSource(source, path)) {
      await mkdir(dirname(join(target, path)), { recursive: true });
      await copyFile(join(source, path), join(target, path));
    }
  }
}

test('確定の後（子のプロセス）: verdict init と approval create --gate product-intent が止まり、まとまりの承認は印の無い間・穴の開いている間は失敗し、取り込みと反映の後に board のボタンと intake approve のどちらでも通って新しい作業記録に記録され、承認の後に harness check 全体が通る', { timeout: 240_000 }, async t => {
  const scratchRoot = await scratch(t, 'harness-migrate-cli-');
  await writeFile(join(scratchRoot, 'gitconfig'), '');
  const root = join(scratchRoot, 'project');
  await copyManaged(repository, root);
  for (const path of CHECK_PLACEHOLDERS) await put(root, path, '# 試験用の代わりの文書（check は存在だけを確かめる）\n');
  await cp(join(FIXTURE, 'project'), root, { recursive: true });
  t.mock.method(console, 'log', () => {});
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  const env = { ...Object.fromEntries(inherited), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratchRoot, 'gitconfig'), GIT_CEILING_DIRECTORIES: scratchRoot, HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '', HARNESS_DRIVE_ID: '', HARNESS_DRIVE_TASK: '', HARNESS_DRIVE_REVIEW: '' };
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env });
  const ok = (result, label) => assert.equal(result.status, 0, `${label}\n${result.stdout}\n${result.stderr}`);

  // 計画 → 書き直し → 確定（照合が失敗する間は何も書かない）。
  ok(run('docs', 'migrate-plan', '--out', PLAN, '--doc', STOCK, '--design', STOCK_FN), 'migrate-plan');
  await cp(join(FIXTURE, 'migrated/docs'), join(root, 'docs'), { recursive: true });
  const unfilled = await snapshot(root, 'docs/product');
  const refused = run('docs', 'migrate-apply', '--plan', PLAN, '--tier', '2');
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, /照合が不合格なので確定しませんでした（何も書いていません）/);
  assert.deepEqual(changedPaths(unfilled, await snapshot(root, 'docs/product')), []);
  await rewrite(root);
  const old = Object.fromEntries(await Promise.all(IMMUTABLE.map(async path => [path, await readFile(join(root, path))])));
  ok(run('docs', 'migrate-apply', '--plan', PLAN, '--tier', '2'), 'migrate-apply');
  const manifest = JSON.parse(await read(root, STOCK_INTAKE));
  const session = manifest.sessionId;
  assert.equal(session, `${STOCK_ID}-migrate-1`);

  // 確定の後は、審判の初期化と形 2 の道の作るものの承認が進まない。
  for (const target of [session, `${STOCK_ID}-delivery`]) {
    const init = run('verdict', 'init', '--session', target);
    assert.notEqual(init.status, 0, init.stdout);
    assert.match(init.stderr, /要件が accepted ではありません/);
  }
  await put(root, 'work/evidence/human.md', '人の判断の記録（試験）。\n');
  const intent = run('approval', 'create', '--session', session, '--gate', 'product-intent', '--actor', 'owner', '--evidence', 'work/evidence/human.md', ...await boardRouteArgs(root, { session, gate: 'product-intent' }));
  assert.notEqual(intent.status, 0, intent.stdout);
  assert.match(intent.stderr, /依頼（intake）から作った物なので、approval create では承認しません/);
  assert.match(intent.stderr, /次の手: [^\n]*intake approve --id /);
  assert.equal(existsSync(join(root, `work/approvals/${session}/product-intent.json`)), false);

  // 人の判断の問いを会話で記録し直す（保守の人の 1 回の了承に当たる合成の会話）。
  for (const question of manifest.questions) await answerAsHuman(root, { id: manifest.id, question: question.id, answer: question.answer, actor: 'fixture' });
  const approveChat = async () => {
    const quote = `移した在庫の要件をこの内容で承認します（${Date.now()}）。`;
    await appendHumanTurn(root, { quote });
    return run('intake', 'approve', '--id', manifest.id, '--via', 'chat', '--quote', quote);
  };
  // 印の無い間と穴の開いている間は、まとまりの承認が通らない。
  const unmarked = await approveChat();
  assert.notEqual(unmarked.status, 0, unmarked.stdout);
  assert.match(unmarked.stderr, /承認を止める物が残っています[\s\S]*承認を止める未決 1 件（ISS-01）[\s\S]*印の無い重い前提 3 件（BR-01、REQ-03、REQ-04）/);
  // 移した組の雛形の残りと非機能の観点は移行の照合で数えず、承認の前に AI が埋める。埋める前は承認を止め、回答の画面も準備中にする
  // （AI が埋める物が残るまとまりの問いは回答の画面に出さない）ので、回答の画面を渡す前に埋める。
  assert.match(unmarked.stderr, /覆っていない非機能の観点 12 件/);
  ok(run('requirements', 'views', '--tier', '2', '--write'), 'views（埋める前）');
  const preparing = JSON.parse(await read(root, `${SET}/表示/${VIEW_RECORD_NAME}`)).answerSheets.find(entry => entry.answerer === '受注担当');
  assert.equal(preparing.held?.preparing, true, '埋める前の回答の画面は準備中');
  await fillRequirementTemplate(root, { tier: 2 });

  // 表示を作り、業務の人の役が回答の画面で答えた書き出しを取り込む（回答の画面は子のプロセスが書いた表示/ から読む）。
  // answers は問いの ID → 正本の記号、marks は印を付ける行の ID。戻り値は取り込みの書き出しの印と、画面の印の行。
  const screen = async ({ answers = {}, marks = [] }, name) => {
    ok(run('requirements', 'views', '--tier', '2', '--write'), `views（${name}）`);
    const viewRecord = JSON.parse(await read(root, `${SET}/表示/${VIEW_RECORD_NAME}`));
    const sheet = viewRecord.answerSheets.find(entry => entry.answerer === '受注担当');
    const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(await read(root, `${SET}/表示/${sheet.page}`))[1]);
    const shown = id => Object.entries(sheet.relabels?.[id] ?? {}).find(([, canonical]) => canonical === answers[id])?.[0] ?? answers[id];
    const questions = data.qs.map(question => ({ id: question.id, n: question.n, heavy: question.heavy, choice: answers[question.id] ? shown(question.id) : null, text: '', who: '', firstChoice: answers[question.id] ? shown(question.id) : null, sawAi: false, changedAfterAi: false }));
    const rows = data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: marks.includes(row.id) ? '○' : null, note: '' }));
    const exported = {
      format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: '2026-12-06T00:00:00.000Z',
      questions, marks: rows, figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })), figureNote: '', walks: [], walkNote: '', other: '',
      counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 },
      unconfirmed: questions.filter(question => !question.choice).map(question => ({ kind: 'question', id: question.id, n: question.n, heavy: question.heavy })),
    };
    await writeFile(join(root, `${name}.json`), JSON.stringify(exported));
    const imported = run('requirements', 'import', '--tier', '2', '--file', `${name}.json`);
    ok(imported, `import（${name}）`);
    await rm(join(root, `${name}.json`));
    return { exportSha: JSON.parse(imported.stdout).exportSha, questions: data.qs.map(question => question.id), markable: rows.map(row => row.id) };
  };
  const agree = async (id, sha) => {
    const text = await read(root, STOCK);
    const next = text.replace(new RegExp(`(\\| ${id} \\|[^\\n]*?\\| 移行（第 1 回の \\d+ 行目）)( \\| )合意待ち( \\|)`), `$1。画面の印 ${sha}$2合意$3`);
    assert.notEqual(next, text, `${id} の行に印を反映する`);
    await writeFile(join(root, STOCK), next);
  };

  // 1 回目: 穴の問い（ISS-01）に答え、移した重い行のうち印を付けられる行（穴に結ばない REQ-03・BR-01）に ○ を付ける。
  const first = await screen({ answers: { 'ISS-01': 'A' }, marks: ['REQ-03', 'BR-01'] }, '1回目');
  assert.ok(first.questions.includes('ISS-01'), '穴は回答の画面の問い');
  assert.deepEqual([...first.markable].sort(), ['BR-01', 'REQ-03'], '移した重い行は回答の画面の印の行（穴に結ぶ行は穴の答えの後）');
  // 取り込んだだけ（穴が開いたまま）では、まだ通らない。
  const open = await approveChat();
  assert.notEqual(open.status, 0, open.stdout);
  assert.match(open.stderr, /承認を止める未決 1 件（ISS-01）/);
  // AI が穴の答えと印を正本に反映する（穴の答え A: 一覧の機能を新しく作る）。
  await agree('REQ-03', first.exportSha);
  await agree('BR-01', first.exportSha);
  await replaceIn(root, `${SET}/30-未決.md`, '| 承認の前 | REQ-04 | 未決 |', '| 承認の前 | REQ-04 | 決定（A。一覧の機能を新しく作る） |');
  await replaceIn(root, `${SET}/21-機能と画面.md`, '| 在庫の引き当て | FN-01 | REQ-03 | 前の機能設計書の一覧 | 合意待ち |', '| 在庫の引き当て | FN-01 | REQ-03 | 前の機能設計書の一覧 | 合意待ち |\n| 在庫の一覧 | FN-03 | REQ-04 | 画面の答え（ISS-01） | 合意待ち |');
  // 穴は閉じたが、REQ-04 に印が無い間はまだ通らない。
  ok(run('requirements', 'views', '--tier', '2', '--write'), 'views（1 回目の反映の後）');
  const unmarkedAgain = await approveChat();
  assert.notEqual(unmarkedAgain.status, 0, unmarkedAgain.stdout);
  assert.match(unmarkedAgain.stderr, /印の無い重い前提 1 件（REQ-04）/);
  assert.doesNotMatch(unmarkedAgain.stderr, /承認を止める未決/);
  // 2 回目: 残った重い行（REQ-04）に ○ を付けて取り込み、反映する。
  const second = await screen({ marks: ['REQ-04'] }, '2回目');
  assert.ok(second.markable.includes('REQ-04'));
  await agree('REQ-04', second.exportSha);
  ok(run('requirements', 'views', '--tier', '2', '--write'), 'views（反映の後）');
  ok(run('requirements', 'check', '--tier', '2'), 'requirements check（反映の後）');

  // board のボタン（board の受領を使う道）で承認が通り、新しい作業記録に記録される。
  const boardReceipt = await writeBoardDecision(root, { intakeId: manifest.id, session });
  ok(run('intake', 'approve', '--id', manifest.id, '--via', 'board', '--board-receipt', boardReceipt), 'intake approve --via board');
  const receiptPath = `work/approvals/${session}/product-intent.json`;
  let receipt = JSON.parse(await read(root, receiptPath));
  assert.deepEqual([receipt.decision, receipt.route.via, receipt.requirementScopes[0].unit], ['approved', 'board', STOCK]);
  assert.match(await read(root, `work/sessions/${session}.md`), /^gate_status: approved$/m);

  // 答えを記録し直して承認が外れた後、intake approve（会話の承認の言葉）でも通る。
  await answerAsHuman(root, { id: manifest.id, question: 'Q-01', answer: manifest.questions[0].answer, actor: 'fixture' });
  assert.equal(JSON.parse(await read(root, receiptPath)).decision, 'revoked');
  const approved = await approveChat();
  ok(approved, 'intake approve --via chat');
  receipt = JSON.parse(await read(root, receiptPath));
  assert.deepEqual([receipt.decision, receipt.route.via], ['approved', 'chat']);
  assert.equal(JSON.parse(await read(root, STOCK_INTAKE)).approval.via, 'chat');
  for (const path of IMMUTABLE) assert.ok((await readFile(join(root, path))).equals(old[path]), `${path} のバイトは変えない`);
  assert.equal(JSON.parse(await read(root, OLD_RECEIPT)).decision, 'revoked', '前の承認は取り消したまま');

  // 承認の後に、案件の harness check 全体が通る（受領証の schema を含む）。

  ok(run('requirements', 'views', '--tier', '2', '--write'), 'views（承認の後）');
  const checked = run('check');
  assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
  assert.match(checked.stdout, /Harness check passed\./);
});
