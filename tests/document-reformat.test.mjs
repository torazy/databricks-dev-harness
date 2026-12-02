// 設計書の作り直しの計画と照合。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planReformat, checkReformat, documentInventory, renderCheck, parseMapping, itemLabel, cellText, KIND_LABELS, MAPPING_COLUMNS, PLAN_FORMAT } from '../tools/lib/document-reformat.mjs';
import { sha256 } from '../tools/lib/shared.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporaryBase = await realpath(tmpdir());
const REQ = 'docs/product/requirements/受注-要件定義.md';
const FN = 'docs/product/functions/受注-機能設計.md';
const TESTS = 'docs/product/tests/受注-テスト仕様.md';
const PLAN = 'work/evidence/2026-10-22-設計書の作り直し';
const NOW = new Date(2026, 9, 22, 10, 0, 0);

// 旧形式（doc_format: 2 より前の雛形相当）の要件定義。受入条件・質問・目印・表・日付付きの変更メモを含む。
const LEGACY_REQUIREMENT = `---
id: intake-1
title: 受注
status: draft
updated: 2026-10-01T00:00:00Z
---

# 受注 — 要件定義書

<!-- harness:item REQ-01 -->

> 文書ID: REQ-01。状態: たたき台（未承認）。

## 目的と利用者

- 改善したい業務と期待する効果: 未確定（Q-01）

## 業務利用

| 業務・利用場面 | 担当者 | 根拠 |
|---|---|---|
| 受注登録 | 営業 | Q-01 |
| 未確定 | 未確定 | 未確定 |
| 締め\\|訂正 | 経理 | Q-02 |

## 変更メモ

- 2026-10-05 締め日を月末から 20 日に変更した（Q-02）

## 受入条件

<!-- harness:item AC-01 -->
- AC-01: 受注を登録できる
<!-- harness:item AC-02 -->
- AC-02: 登録した受注を一覧で確かめられる（FN-01）

## 確認事項

- [ ] **Q-01 purpose** — 目的は何か
- [ ] **Q-02 cutoff** — 締め日はいつか
`;
const LEGACY_FUNCTIONS = `---
id: intake-1-functions
status: proposed
requirement: ${REQ}
---

# 受注 — 機能設計書

## 機能一覧

<!-- harness:item FN-01 -->

| 機能ID | 名前 | 受入ID |
|---|---|---|
| FN-01 | 受注登録 | AC-01 |
`;
const HISTORY = '## 変更の履歴\n\n| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |\n|---|---|---|---|\n| 2026-10-05 | 締め日を月末から 20 日に変更 | 回答（Q-02） | AC-01 |\n| 2026-10-22 | 新しい形に作り直し（内容の変更なし） | `work/evidence/2026-10-22-設計書の作り直し` | REQ-01 |\n';
const NEW_REQUIREMENT = `---
id: intake-1
title: 受注
status: draft
updated: 2026-10-22T00:00:00Z
doc_format: 2
---

# 受注 — 要件定義書

<!-- harness:item REQ-01 -->

> 文書ID: REQ-01。状態: たたき台（未承認）。

## 目的と利用者

- 改善したい業務と期待する効果: 受注の登録を早くする（Q-01）

## 業務利用

| 業務・利用場面 | 担当者 | 根拠 |
|---|---|---|
| 受注登録 | 営業 | Q-01 |
| 締め\\|訂正 | 経理 | 毎月 20 日に締める（Q-02） |

## 業務の流れ

\`\`\`mermaid
flowchart TD
  start([開始]) --> entry[受注登録]
\`\`\`

## 受入条件

<!-- harness:item AC-01 -->
- AC-01: 受注を登録できる
<!-- harness:item AC-02 -->
- AC-02: 登録した受注を一覧で確かめられる（FN-01）

## 確認事項

- [x] **Q-01 purpose** — 目的は何か
- [x] **Q-02 cutoff** — 締め日はいつか

${HISTORY}`;
const NEW_FUNCTIONS = `---
id: intake-1-functions
status: proposed
requirement: ${REQ}
doc_format: 2
---

# 受注 — 機能設計書

## 機能一覧

<!-- harness:item FN-01 -->

| 機能ID | 名前 | 受入ID |
|---|---|---|
| FN-01 | 受注登録 | AC-01 |

## 処理フロー

\`\`\`mermaid
flowchart TD
  a[登録] --> b[保存]
\`\`\`

## 状態遷移図

該当なし（受注に状態が無い）

## ディシジョンテーブル

該当なし（条件の組み合わせで結果が変わる規則が無い）

## 変更の履歴

| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |
|---|---|---|---|
| 2026-10-22 | 新しい形に作り直し（内容の変更なし） | 作り直し | FN-01 |
`;
const CURRENT_TESTS = `---
id: intake-1-tests
doc_format: 2
---

# 受注 — テスト仕様書

${HISTORY}`;

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-doc-reformat-'));
  t.after(async () => { assert.ok(root.startsWith(`${temporaryBase}${sep}`)); await rm(root, { recursive: true, force: true }); });
  await put(root, REQ, LEGACY_REQUIREMENT);
  await put(root, FN, LEGACY_FUNCTIONS);
  await put(root, TESTS, CURRENT_TESTS);
  await put(root, 'docs/product/README.md', '# 製品\n');
  await put(root, 'docs/product/decisions/ADR-0001-x.md', '# 判断\n');
  return root;
}
async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}
const read = (root, path) => readFile(join(root, path), 'utf8');
async function snapshot(root, directory = 'docs/product') {
  const result = {};
  for (const entry of await readdir(join(root, directory), { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    result[path.slice(root.length + 1).replaceAll('\\', '/')] = sha256(await readFile(path));
  }
  return result;
}

// inventory から対応表を埋める。decide(item, document) が [移した先, 扱い, 理由] を返す（既定は元の文書へ「移した」。見出しは同じ文字の節 path#節）。
const headingTarget = (item, document) => `${document.path}#${item.key.replace(/^#+\s+/, '')}`;
async function fillMapping(root, plan, decide = () => null) {
  const inventory = JSON.parse(await read(root, `${plan}/inventory.json`));
  const lines = ['# 設計書の作り直しの対応表', ''];
  for (const document of inventory.documents) {
    lines.push(`## \`${document.path}\``, '', `| ${MAPPING_COLUMNS.join(' | ')} |`, '|---|---|---|---|---|');
    for (const item of document.items) {
      const [target, disposition, reason] = decide(item, document) ?? [item.kind === 'heading' ? headingTarget(item, document) : document.path, '移した', ''];
      lines.push(`| ${cellText(itemLabel(item))} | ${KIND_LABELS[item.kind]} | ${target ? cellText(target) : ''} | ${disposition} | ${reason} |`);
    }
    lines.push('');
  }
  await put(root, `${plan}/対応表.md`, lines.join('\n'));
  return inventory;
}
// 旧の「## 変更メモ」は履歴の行にまとめた（path#節）。ほかは元の文書へ移した。
const historyMove = (item, document) => (item.key === '## 変更メモ' ? [`${document.path}#変更の履歴`, '移した', '日付の分かる経緯を履歴の 1 行にまとめた'] : null);

test('inventory: 見出し・目印・受入条件・ID・質問・表のキーを取り出し、同じ kind+key は 1 件にまとめる', () => {
  const items = documentInventory(LEGACY_REQUIREMENT, 'requirements');
  const by = kind => items.filter(item => item.kind === kind).map(item => item.key);
  assert.deepEqual(by('heading'), ['# 受注 — 要件定義書', '## 目的と利用者', '## 業務利用', '## 変更メモ', '## 受入条件', '## 確認事項']);
  assert.deepEqual(by('item-marker'), ['REQ-01', 'AC-01', 'AC-02']);
  assert.deepEqual(by('acceptance'), ['AC-01', 'AC-02']);
  assert.deepEqual(by('id'), ['FN-01'], '受入条件と目印の ID は ID として重ねない');
  assert.deepEqual(by('question'), ['Q-01', 'Q-02'], 'Q-01・Q-02 は何度出ても 1 件');
  assert.deepEqual(by('table-key'), ['受注登録', '締め|訂正'], '見出し行・区切り行・未確定は除き、\\| は | に戻す');
  assert.equal(items.find(item => item.kind === 'acceptance').text, '受注を登録できる');
  assert.deepEqual(items.map(item => item.id), items.map((_, index) => `I-${String(index + 1).padStart(4, '0')}`));
  for (const item of items) assert.deepEqual(Object.keys(item), ['id', 'kind', 'key', 'text']);
  // 要件定義でない文書の AC-xx は ID。テスト仕様の TC も ID。囲みの中は数えない。
  const functions = documentInventory(`${LEGACY_FUNCTIONS}\n\`\`\`text\nFN-99 と Q-99 は例\n\`\`\`\n| テストID |\n|---|\n| TC-01 |\n`, 'functions');
  assert.deepEqual(functions.filter(item => item.kind === 'id').map(item => item.key), ['AC-01', 'TC-01']);
  assert.ok(!functions.some(item => item.key === 'FN-99' || item.key === 'Q-99'));
});

test('plan: 旧形式だけを before/ に写し、inventory.json と対応表.md を書き、docs/product/ は変えない。既にあるフォルダーは拒否', async t => {
  const root = await project(t);
  const before = await snapshot(root);
  const report = await planReformat(root, { now: NOW });
  assert.equal(report.plan, PLAN, '既定はローカル日付の work/evidence/<YYYY-MM-DD>-設計書の作り直し');
  assert.deepEqual(report.documents.map(document => document.path), [FN, REQ], '形 2 のテスト仕様と README・decisions は対象外');
  assert.deepEqual(await snapshot(root), before, 'docs/product/ は変わらない');
  for (const path of [REQ, FN]) assert.equal(await read(root, `${PLAN}/before/${path}`), await read(root, path));
  const inventory = JSON.parse(await read(root, `${PLAN}/inventory.json`));
  assert.equal(inventory.format, PLAN_FORMAT);
  assert.match(inventory.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  for (const document of inventory.documents) {
    assert.equal(document.sha256, sha256(await readFile(join(root, document.path))));
    assert.deepEqual(document.items, documentInventory(await read(root, document.path), document.role));
  }
  assert.deepEqual(inventory.documents.map(document => document.role), ['functions', 'requirements']);
  const mapping = await read(root, `${PLAN}/対応表.md`);
  const parsed = parseMapping(mapping);
  assert.deepEqual(parsed.problems, []);
  for (const document of inventory.documents) {
    const rows = parsed.documents.get(document.path).rows;
    assert.equal(rows.length, document.items.length);
    assert.ok(rows.every(row => row.target === '未記入' && row.disposition === '未記入' && row.reason === '未記入'));
  }
  assert.match(mapping, /^\| `締め\\\|訂正` \| 表のキー \| 未記入 \| 未記入 \| 未記入 \|$/m, 'セルの | は \\| にする');
  assert.match(mapping, /^\| `AC-01 受注を登録できる` \| 受入条件 \|/m);

  // 既にあるフォルダーは上書きしない（大文字小文字だけが違う指定も、同じフォルダーを指す環境では拒否される）。
  const mappingBytes = await read(root, `${PLAN}/対応表.md`);
  await assert.rejects(planReformat(root, { now: NOW }), /既にあります/);
  await assert.rejects(planReformat(root, { out: PLAN }), /既にあります/);
  assert.equal(await read(root, `${PLAN}/対応表.md`), mappingBytes);
  // --doc の絞り込みと拒否。
  const one = await planReformat(root, { out: 'work/evidence/2026-10-22-受注の要件', docs: [REQ, `./${REQ}`] });
  assert.deepEqual(one.documents.map(document => document.path), [REQ]);
  await assert.rejects(planReformat(root, { out: 'work/evidence/x1', docs: [TESTS] }), /既に新しい形/);
  for (const doc of ['docs/product/README.md', 'docs/product/decisions/ADR-0001-x.md', 'docs/product/requirements/無い.md', '../outside.md']) {
    await assert.rejects(planReformat(root, { out: 'work/evidence/x2', docs: [doc] }), /役割のフォルダー|repo 相対/, doc);
  }
  for (const out of ['docs/product/plan', 'work/plan', 'work/evidence', '../outside', 'C:/outside']) await assert.rejects(planReformat(root, { out }), /--out/, out);
  assert.deepEqual(await snapshot(root), before);
});

test('plan: 旧形式が無ければ計画を作らない', async t => {
  const root = await project(t);
  await put(root, REQ, NEW_REQUIREMENT);
  await put(root, FN, NEW_FUNCTIONS);
  await assert.rejects(planReformat(root, { now: NOW }), /旧形式の設計書がありません/);
});

test('check: 作り直して対応表を埋めれば合格。未記入・旧形式のままは不合格', async t => {
  const root = await project(t);
  await planReformat(root, { now: NOW });
  const untouched = await checkReformat(root, { plan: PLAN });
  assert.equal(untouched.ok, false);
  assert.ok(untouched.problems.some(problem => problem.includes(`${REQ}: 旧形式のまま`)), untouched.problems.join('\n'));
  assert.ok(untouched.problems.some(problem => /扱いが「未記入」/.test(problem)));
  await put(root, REQ, NEW_REQUIREMENT);
  await put(root, FN, NEW_FUNCTIONS);
  await fillMapping(root, PLAN, historyMove);
  const passed = await checkReformat(root, { plan: PLAN });
  assert.deepEqual(passed.problems, []);
  assert.equal(passed.ok, true);
  assert.equal(passed.documents, 2);
  assert.equal(passed.moved, passed.items);
  assert.match(renderCheck(passed), /^設計書の作り直しの照合: 合格/);
});

test('check: 未対応の項目・ID の無い移した先・無い文書と節・削除の理由なし・before の改ざん・形 2 の error を一覧で出す', async t => {
  const root = await project(t);
  await planReformat(root, { now: NOW });
  await put(root, REQ, NEW_REQUIREMENT);
  await put(root, FN, NEW_FUNCTIONS);
  const failsWith = async (pattern, decide, setup = async () => {}, undo = async () => {}) => {
    await fillMapping(root, PLAN, decide);
    await setup();
    const report = await checkReformat(root, { plan: PLAN });
    await undo();
    assert.equal(report.ok, false, String(pattern));
    assert.ok(report.problems.some(problem => pattern.test(problem)), `${pattern}\n${report.problems.join('\n')}`);
    assert.match(renderCheck(report), /^設計書の作り直しの照合: 不合格（満たさない項目 \d+ 件/);
    return report;
  };
  // 対応表から 1 行を消す。
  await fillMapping(root, PLAN, historyMove);
  const mapping = await read(root, `${PLAN}/対応表.md`);
  await put(root, `${PLAN}/対応表.md`, mapping.replace(/^\| `Q-02` \| 質問 \|.*\n/m, ''));
  const missing = await checkReformat(root, { plan: PLAN });
  assert.ok(missing.problems.some(problem => problem === `${REQ}: 質問「Q-02」の行が対応表に無い`), missing.problems.join('\n'));
  // 移した先にその ID が無い（AC-02 を機能設計へ移したことにする）。
  await failsWith(/受入条件「AC-02 .*」: 移した先 .*受注-機能設計\.md に AC-02 が無い/, item => (item.kind === 'acceptance' && item.key === 'AC-02' ? [FN, '移した', ''] : historyMove(item, { path: REQ })));
  // 目印は行そのものが要る。
  await failsWith(/目印「FN-01」: 移した先 .* に <!-- harness:item FN-01 --> が無い/, (item, document) => (item.kind === 'item-marker' && item.key === 'FN-01' ? [REQ, '移した', ''] : historyMove(item, document)));
  // 履歴の行にしか無い ID は「移した」にならない（節を書かなければ履歴の外を探す）。
  await failsWith(/ID「AC-01」: 移した先 .*受注-テスト仕様\.md に AC-01 が無い（変更の履歴・質問台帳の節の外を探す）/, (item, document) => (item.kind === 'id' && item.key === 'AC-01' ? [TESTS, '移した', ''] : historyMove(item, document)));
  // 存在しない移した先・存在しない節・計画のフォルダーの中・未記入の移した先。
  await failsWith(/移した先の文書 docs\/product\/requirements\/無い\.md が無い/, (item, document) => (item.key === 'Q-01' ? ['docs/product/requirements/無い.md', '移した', ''] : historyMove(item, document)));
  await failsWith(/節「無い節」が無い/, (item, document) => (item.key === 'Q-01' ? [`${REQ}#無い節`, '移した', ''] : historyMove(item, document)));
  await failsWith(/移した先が計画のフォルダーの中/, (item, document) => (item.key === 'Q-01' ? [`${PLAN}/before/${REQ}`, '移した', ''] : historyMove(item, document)));
  await failsWith(/移した先が無い/, (item, document) => (item.key === 'Q-01' ? ['', '移した', ''] : historyMove(item, document)));
  // 削除の理由が無い・扱いが不正。
  await failsWith(/質問「Q-01」: 削除の理由が無い/, (item, document) => (item.key === 'Q-01' ? ['', '削除', ''] : historyMove(item, document)));
  await failsWith(/質問「Q-01」: 削除の理由が無い/, (item, document) => (item.key === 'Q-01' ? ['', '削除', '未記入'] : historyMove(item, document)));
  await failsWith(/扱いが「移動」/, (item, document) => (item.key === 'Q-01' ? [REQ, '移動', ''] : historyMove(item, document)));
  // 削除に理由があれば合格。
  await fillMapping(root, PLAN, (item, document) => (item.key === '受注登録' ? ['', '削除', '機能一覧の FN-01 と重複'] : historyMove(item, document)));
  const deleted = await checkReformat(root, { plan: PLAN });
  assert.deepEqual(deleted.problems, []);
  assert.equal(deleted.deleted, 1);
  // inventory に無い行・同じ項目の 2 行。
  await fillMapping(root, PLAN, historyMove);
  const filled = await read(root, `${PLAN}/対応表.md`);
  await put(root, `${PLAN}/対応表.md`, filled.replace(/^(\| `Q-01` \| 質問 \|.*)$/m, '$1\n$1\n| `Q-99` | 質問 | x.md | 移した | |'));
  const extra = await checkReformat(root, { plan: PLAN });
  assert.ok(extra.problems.some(problem => /質問「Q-01」の行が対応表に 2 行ある/.test(problem)), extra.problems.join('\n'));
  assert.ok(extra.problems.some(problem => /（質問「Q-99」）が inventory の項目に無い/.test(problem)), extra.problems.join('\n'));
  // before/ の改ざん。
  const copy = `${PLAN}/before/${REQ}`;
  await failsWith(new RegExp(`${REQ}: before/ の写しの hash が inventory\\.json と違う`), historyMove, () => put(root, copy, `${LEGACY_REQUIREMENT}改ざん\n`), () => put(root, copy, LEGACY_REQUIREMENT));
  await failsWith(new RegExp(`${REQ}: before/ の写しが無い`), historyMove, () => rm(join(root, copy)), () => put(root, copy, LEGACY_REQUIREMENT));
  // 作り直した文書が旧形式のまま・形 2 の error がある・無い。
  await failsWith(new RegExp(`${FN}: 旧形式のまま`), historyMove, () => put(root, FN, LEGACY_FUNCTIONS), () => put(root, FN, NEW_FUNCTIONS));
  await failsWith(new RegExp(`${REQ}: 役割（requirements）の節「## 業務の流れ」が無い`), historyMove, () => put(root, REQ, NEW_REQUIREMENT.replace('## 業務の流れ', '## 流れ')), () => put(root, REQ, NEW_REQUIREMENT));
  await failsWith(new RegExp(`${FN}: 作り直した文書が無い`), historyMove, () => rm(join(root, FN)), () => put(root, FN, NEW_FUNCTIONS));
  // 対応表に文書の節が無い。
  await fillMapping(root, PLAN, historyMove);
  const whole = await read(root, `${PLAN}/対応表.md`);
  await put(root, `${PLAN}/対応表.md`, whole.slice(0, whole.indexOf(`## \`${REQ}\``)));
  const noSection = await checkReformat(root, { plan: PLAN });
  assert.ok(noSection.problems.some(problem => problem.startsWith(`${REQ}: 対応表.md に文書の節が無い`)), noSection.problems.join('\n'));
  // 元に戻せば合格。
  await fillMapping(root, PLAN, historyMove);
  assert.deepEqual((await checkReformat(root, { plan: PLAN })).problems, []);
});

// 回答を台帳に移した要件定義（本文から Q-02 を消し、台帳にだけ残す）。
const LEDGER = '<!-- intake-answers:start -->\n## 確認済みの回答 — 正本の質問台帳\n\n### Q-01 purpose\n\n目的は何か\n\n受注の登録を早くする\n\n### Q-02 cutoff\n\n締め日はいつか\n\n毎月 20 日\n<!-- intake-answers:end -->\n';
const LEDGER_ONLY_REQUIREMENT = `${NEW_REQUIREMENT.replace(' 毎月 20 日に締める（Q-02） |', ' 毎月 20 日に締める |').replace('- [x] **Q-02 cutoff** — 締め日はいつか\n', '')}\n${LEDGER}`;

test('check: 見出し・表のキー・受入条件の本文・質問台帳の照合を締める', async t => {
  const root = await project(t);
  await planReformat(root, { now: NOW });
  await put(root, REQ, NEW_REQUIREMENT);
  await put(root, FN, NEW_FUNCTIONS);
  const check = async (decide, requirement = NEW_REQUIREMENT) => {
    await put(root, REQ, requirement);
    await fillMapping(root, PLAN, decide);
    const report = await checkReformat(root, { plan: PLAN });
    await put(root, REQ, NEW_REQUIREMENT);
    return report;
  };
  const fails = async (pattern, decide, requirement) => {
    const report = await check(decide, requirement);
    assert.equal(report.ok, false, String(pattern));
    assert.ok(report.problems.some(problem => pattern.test(problem)), `${pattern}\n${report.problems.join('\n')}`);
  };
  const passes = async (decide, requirement) => assert.deepEqual((await check(decide, requirement)).problems, []);
  const only = (key, row) => (item, document) => (item.key === key ? row : historyMove(item, document));

  // 見出し: path だけは不合格。節の文字が違えば理由・備考が要る（空・未記入は不合格、書けば合格）。
  await fails(/見出し「## 業務利用」: 見出しの移した先は path#節 で書く/, only('## 業務利用', [REQ, '移した', '']));
  await fails(/見出し「## 目的と利用者」: 移した先の節「業務利用」の文字が旧の見出しと違う/, only('## 目的と利用者', [`${REQ}#業務利用`, '移した', '']));
  await fails(/見出し「## 目的と利用者」: 移した先の節「業務利用」の文字が旧の見出しと違う/, only('## 目的と利用者', [`${REQ}#業務利用`, '移した', '未記入']));
  await passes(only('## 目的と利用者', [`${REQ}#業務利用`, '移した', '目的は業務利用の節の冒頭にまとめた']));
  // 同じ文字の見出しが複数ある節は指せない（一意な上位の節を指す）。
  const twice = NEW_REQUIREMENT.replace('## 業務利用\n', '### 補足\n\n- 受注は営業が登録する\n\n## 業務利用\n\n### 補足\n\n- 締めは経理\n');
  await fails(/質問「Q-01」: 移した先の文書 .* に節「補足」の見出しが 2 個ある（\d+ 行目・\d+ 行目）。一意な上位の節を指す/, only('Q-01', [`${REQ}#補足`, '移した', '']), twice);

  // 表のキー: 移した先（節・本文）にキーの文字列が要る。行を消した・別の節を指した時は不合格。
  await fails(/表のキー「受注登録」: 移した先 .*#業務利用 にキー「受注登録」が無い$/, only('受注登録', [`${REQ}#業務利用`, '移した', '']), NEW_REQUIREMENT.replace('| 受注登録 | 営業 | Q-01 |\n', ''));
  await fails(/表のキー「受注登録」: 移した先 .*#受入条件 にキー「受注登録」が無い$/, only('受注登録', [`${REQ}#受入条件`, '移した', '']));
  await fails(/表のキー「締め\|訂正」: 移した先 .*受注-要件定義\.md にキー「締め\|訂正」が無い（変更の履歴・質問台帳の節の外を探す）/, historyMove, NEW_REQUIREMENT.replace('| 締め\\|訂正 | 経理 |', '| 訂正 | 経理 |'));

  // 受入条件: ID が残っていても本文を書き換えたら不合格。空白の違いだけなら合格。
  await fails(/受入条件「AC-01 受注を登録できる」: 移した先 .* の AC-01 の本文が旧と違う（作り直しは形だけを変える/, historyMove, NEW_REQUIREMENT.replace('- AC-01: 受注を登録できる', '- AC-01: 受注を登録・訂正できる'));
  await fails(/受入条件「AC-02 .*」: 移した先 .*#受入条件 の AC-02 の本文が旧と違う/, only('AC-02', [`${REQ}#受入条件`, '移した', '']), NEW_REQUIREMENT.replace('一覧で確かめられる（FN-01）', '一覧で確かめられる（FN-01）。CSV にも出せる'));
  await passes(historyMove, NEW_REQUIREMENT.replace('- AC-01: 受注を登録できる', '- AC-01:   受注を登録できる  '));

  // 質問: 台帳にしか無い Q-xx は path だけでは不合格（台帳の節は探さない）。台帳の節を明示すれば合格。台帳を指せるのは質問だけ。
  await fails(/質問「Q-02」: 移した先 .*受注-要件定義\.md に Q-02 が無い（変更の履歴・質問台帳の節の外を探す）/, historyMove, LEDGER_ONLY_REQUIREMENT);
  await passes(only('Q-02', [`${REQ}#確認済みの回答 — 正本の質問台帳`, '移した', '回答は台帳に残し、本文は回答を反映した']), LEDGER_ONLY_REQUIREMENT);
  await passes(only('Q-02', [`${REQ}#Q-02 cutoff`, '移した', '']), LEDGER_ONLY_REQUIREMENT);
  await fails(/表のキー「受注登録」: 移した先が質問台帳の節（確認済みの回答 — 正本の質問台帳）。台帳を移した先にできるのは質問と、旧文書でも台帳の中にだけあった項目/, only('受注登録', [`${REQ}#確認済みの回答 — 正本の質問台帳`, '移した', '']), LEDGER_ONLY_REQUIREMENT);
  await fails(/ID「FN-01」: 移した先が質問台帳の節（Q-01 purpose）/, only('FN-01', [`${REQ}#Q-01 purpose`, '移した', '']), LEDGER_ONLY_REQUIREMENT);
  await fails(/見出し「## 業務利用」: 移した先が質問台帳の節（確認済みの回答 — 正本の質問台帳）/, only('## 業務利用', [`${REQ}#確認済みの回答 — 正本の質問台帳`, '移した', '業務利用は台帳にまとめた']), LEDGER_ONLY_REQUIREMENT);
});

// 0.13.0 までの tools/lib/intake.mjs が要件定義の末尾に書いた質問台帳のブロックの形（質問と回答を素の行で書く）。
// 今の台帳は「質問: 」「回答: 」で始まる行に写す。台帳の節の扱いはどちらの形でも同じ。
const intakeLedger = questions => `<!-- intake-answers:start -->\n## 確認済みの回答 — 正本の質問台帳\n\n${questions.map(([id, category, question, answer]) => `### ${id} ${category}\n\n${question}\n\n${answer}\n`).join('\n')}\n<!-- intake-answers:end -->`;

test('check: 文書の題（最初の ## より前の見出し）は path だけで移せる。旧文書の質問台帳の中にだけある項目は台帳の節を移した先にできる', async t => {
  const root = await project(t);
  // 旧の要件定義に intake が書いた台帳を付ける。FN-01 は台帳の外にもある。DATA-01 は台帳の中にだけある。
  const ledger = intakeLedger([['Q-01', 'purpose', '目的は何か', '受注の登録を早くする（FN-01）'], ['Q-02', 'cutoff', '締め日はいつか', '毎月 20 日（DATA-01 の締め日）']]);
  await put(root, REQ, `${LEGACY_REQUIREMENT}\n${ledger}\n`);
  await planReformat(root, { now: NOW });
  const inventory = documentInventory(await read(root, `${PLAN}/before/${REQ}`), 'requirements');
  const headings = inventory.filter(item => item.kind === 'heading').map(item => item.key);
  assert.deepEqual(headings.slice(-3), ['## 確認済みの回答 — 正本の質問台帳', '### Q-01 purpose', '### Q-02 cutoff'], '台帳の見出しも inventory に入る');
  assert.ok(inventory.some(item => item.kind === 'id' && item.key === 'DATA-01'));
  await put(root, FN, NEW_FUNCTIONS);
  // 作り直した要件定義も台帳を位置と中身を変えずに末尾（履歴の後ろ）に持つ。
  const rewritten = `${NEW_REQUIREMENT}\n${ledger}\n`;
  const check = async (decide, requirement = rewritten) => {
    await put(root, REQ, requirement);
    await fillMapping(root, PLAN, decide);
    return checkReformat(root, { plan: PLAN });
  };
  const fails = async (pattern, decide, requirement) => {
    const report = await check(decide, requirement);
    assert.equal(report.ok, false, String(pattern));
    assert.ok(report.problems.some(problem => pattern.test(problem)), `${pattern}\n${report.problems.join('\n')}`);
  };
  const passes = async (decide, requirement) => assert.deepEqual((await check(decide, requirement)).problems, []);
  const TITLES = ['# 受注 — 要件定義書', '# 受注 — 機能設計書'];
  // 既定: 題は path だけ、DATA-01 は台帳の Q-02 の節、ほかは今までどおり（見出しは同じ文字の節、変更メモは履歴）。
  const base = (item, document) => {
    if (TITLES.includes(item.key)) return [document.path, '移した', ''];
    if (item.key === 'DATA-01') return [`${REQ}#Q-02 cutoff`, '移した', ''];
    return historyMove(item, document);
  };
  const over = (key, row) => (item, document) => (item.key === key ? row : base(item, document));

  // 題は path だけで合格。台帳の見出し（## と ###）は台帳の節（同じ文字）へ移して合格。path#題 でも合格。
  await passes(base);
  await passes(over('# 受注 — 要件定義書', [`${REQ}#受注 — 要件定義書`, '移した', '']));
  // 題の改名: path だけでも path#節 でも、理由・備考が無ければ不合格、書けば合格。
  const renamed = rewritten.replace('# 受注 — 要件定義書', '# 受注 — 要件定義');
  await fails(/見出し「# 受注 — 要件定義書」: 移した先の文書 .*受注-要件定義\.md の冒頭（最初の ## より前）に見出し「受注 — 要件定義書」が無い。題の改名の理由を「理由・備考」に書く/, base, renamed);
  await passes(over('# 受注 — 要件定義書', [REQ, '移した', '題の「書」を省いた']), renamed);
  await fails(/見出し「# 受注 — 要件定義書」: 移した先の節「受注 — 要件定義」の文字が旧の見出しと違う/, over('# 受注 — 要件定義書', [`${REQ}#受注 — 要件定義`, '移した', '']), renamed);
  // 題を消して ## にした（冒頭に見出しが無い）時も理由が要る。
  await fails(/見出し「# 受注 — 要件定義書」: 移した先の文書 .* の冒頭（最初の ## より前）に見出し「受注 — 要件定義書」が無い/, base, rewritten.replace('# 受注 — 要件定義書\n', ''));
  // 最初の ## より後の見出しは今までどおり path だけでは不合格。
  await fails(/見出し「## 業務利用」: 見出しの移した先は path#節 で書く/, over('## 業務利用', [REQ, '移した', '']));
  // 台帳の見出しの改名（### Q-01 を台帳の ## の節へ）は他の見出しと同じく理由が要る。
  await fails(/見出し「### Q-01 purpose」: 移した先の節「確認済みの回答 — 正本の質問台帳」の文字が旧の見出しと違う/, over('### Q-01 purpose', [`${REQ}#確認済みの回答 — 正本の質問台帳`, '移した', '']));
  await passes(over('### Q-01 purpose', [`${REQ}#確認済みの回答 — 正本の質問台帳`, '移した', '台帳の節全体を指した']));
  // 台帳の中にだけある ID も、path だけ（台帳を探さない）では不合格。
  await fails(/ID「DATA-01」: 移した先 .*受注-要件定義\.md に DATA-01 が無い（変更の履歴・質問台帳の節の外を探す）/, over('DATA-01', [REQ, '移した', '']));
  // 台帳の外の見出し・表のキー・台帳の外にも出てくる ID は、今までどおり台帳を指せない。
  await fails(/見出し「## 業務利用」: 移した先が質問台帳の節（確認済みの回答 — 正本の質問台帳）。台帳を移した先にできるのは質問と、旧文書でも台帳の中にだけあった項目/, over('## 業務利用', [`${REQ}#確認済みの回答 — 正本の質問台帳`, '移した', '業務利用は台帳にまとめた']));
  await fails(/表のキー「受注登録」: 移した先が質問台帳の節（Q-01 purpose）/, over('受注登録', [`${REQ}#Q-01 purpose`, '移した', '']));
  await fails(/ID「FN-01」: 移した先が質問台帳の節（Q-01 purpose）/, over('FN-01', [`${REQ}#Q-01 purpose`, '移した', '']));
  // before/ の写しが書き換えられていれば、台帳・冒頭の扱いは使わない（題の path だけも不合格）。
  const copy = `${PLAN}/before/${REQ}`;
  await put(root, copy, `${await read(root, copy)}改ざん\n`);
  await fails(/見出し「# 受注 — 要件定義書」: 見出しの移した先は path#節 で書く/, base);
});

test('plan / check: 承認待ち（gate_status: pending）の作業記録があれば警告に一覧を出す。失敗にはしない（DOCUMENT_REFORMAT の前提）', async t => {
  const root = await project(t);
  const session = (id, status, gateStatus) => `---\nid: ${id}\ntitle: 受注\nstatus: ${status}\nintent: define\ngate: product-intent\ngate_status: ${gateStatus}\nrequirement: ${REQ}\nupdated: 2026-10-22T00:00:00Z\n---\n\n# 作業記録\n`;
  await put(root, 'work/sessions/S-pending.md', session('S-pending', 'active', 'pending'));
  await put(root, 'work/sessions/S-done.md', session('S-done', 'completed', 'pending'));
  await put(root, 'work/sessions/S-approved.md', session('S-approved', 'active', 'approved'));
  const plan = await planReformat(root, { now: NOW });
  assert.deepEqual(plan.pendingGates.map(entry => [entry.path, entry.gate]), [['work/sessions/S-pending.md', 'product-intent']], '終わった記録・承認済みの記録は数えない');
  assert.match(plan.summary, /\n警告: 承認待ち（gate_status: pending）の作業記録が 1 件ある。.*\n- work\/sessions\/S-pending\.md（承認待ちの工程: product-intent、要件: docs\/product\/requirements\/受注-要件定義\.md）$/);
  await put(root, REQ, NEW_REQUIREMENT);
  await put(root, FN, NEW_FUNCTIONS);
  await fillMapping(root, PLAN, historyMove);
  const report = await checkReformat(root, { plan: PLAN });
  assert.equal(report.ok, true, report.problems.join('\n'));
  assert.equal(report.warnings.length, 1);
  assert.match(renderCheck(report), /^設計書の作り直しの照合: 合格[^\n]*\n警告: 承認待ち[^\n]*\n- work\/sessions\/S-pending\.md/);
  // 承認待ちが無ければ警告は出ない。
  await rm(join(root, 'work/sessions/S-pending.md'));
  const clean = await checkReformat(root, { plan: PLAN });
  assert.deepEqual([clean.warnings, clean.pendingGates], [[], []]);
  assert.doesNotMatch(renderCheck(clean), /警告/);
});

test('CLI: docs reformat-plan / reformat-check は harness.mjs から動き、照合の合否を終了コード 0 / 1 で返す。--json で機械向けの出力', async t => {
  const root = await project(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'docs', ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 60_000 });
  const plan = run('reformat-plan', '--out', 'work/evidence/2026-10-22-cli', '--doc', REQ, '--doc', FN);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /work\/evidence\/2026-10-22-cli に作り直しの計画を書きました（設計書 2 件・項目 \d+ 件）/);
  const again = run('reformat-plan', '--out', 'work/evidence/2026-10-22-cli');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /既にあります/);
  const failed = run('reformat-check', '--plan', 'work/evidence/2026-10-22-cli');
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /^設計書の作り直しの照合: 不合格/);
  assert.match(failed.stdout, /^- docs\/product\/requirements\/受注-要件定義\.md: 旧形式のまま/m);
  await put(root, REQ, NEW_REQUIREMENT);
  await put(root, FN, NEW_FUNCTIONS);
  await fillMapping(root, 'work/evidence/2026-10-22-cli', historyMove);
  const passed = run('reformat-check', '--plan', 'work/evidence/2026-10-22-cli');
  assert.equal(passed.status, 0, passed.stdout);
  assert.match(passed.stdout, /^設計書の作り直しの照合: 合格/);
  const json = run('reformat-check', '--plan', 'work/evidence/2026-10-22-cli', '--json');
  assert.equal(json.status, 0);
  const report = JSON.parse(json.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.problems, []);
  for (const args of [['reformat-check'], ['reformat-plan', '--unknown', 'x'], ['other'], ['reformat-check', '--plan', 'work/evidence/none']]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Harness error:/);
  }
});
