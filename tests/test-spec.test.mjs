// テスト仕様書の道具（tools/lib/test-spec.mjs と harness.mjs の testspec 分岐）の確認。
// 一時フォルダーに最小の製品（要件定義・仕様書・品質契約・テストファイル）を作り、lib 関数と CLI の両方で確かめる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseTestSpec, checkTestSpec, generateContract, planTests, reportTests, coverageReport, draftTestSpec, testSpecCommand, testNames, automationPaths, LAYER_LEVELS, TEST_COLUMNS, LAYER_COLUMNS } from '../tools/lib/test-spec.mjs';
import { checkDelivery, digest, OPERATIONS } from '../tools/lib/delivery-assurance.mjs';
import { OWNED_FILES } from '../tools/lib/distribution.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const REQ_PATH = 'docs/product/requirements/売上.md';
const SPEC_PATH = 'docs/product/tests/売上-テスト仕様.md';
const CONTRACT_PATH = 'work/quality/売上.json';
const REQUIREMENT = '# 売上\n\n## 受入条件\n\n- AC-01: 売上を読める。\n- AC-02: 権限の無い人は読めない。\n';
const DEFAULT_ROWS = [
  ['TC-01', '2', 'AC-01, FN-01', 'local', '架空データ', '読む → 一致を確かめる', '一致する', 'tests/sales.test.mjs', '作成済み'],
  ['TC-02', '4', 'AC-02', 'dev', '権限の無い利用者', '要求する', '403', '手動', '未作成'],
  ['TC-03', '1 contract', 'AC-01', 'local', 'なし', 'lint を実行する', '指摘なし', 'npm run lint', '作成済み'],
];
const DEFAULT_LAYERS = [['1', '規約・lint', '適用する', 'lint がある'], ['2', 'unit', '適用する', '主要な処理'], ['3', 'データ品質', 'しない', 'データ処理が無い'], ['4', 'dev 結合', '適用する', '権限'], ['5', 'E2E', '未確定', '画面が未定']];
const table = (columns, body) => [`| ${columns.join(' | ')} |`, `|${columns.map(() => '---').join('|')}|`, ...body.map(row => `| ${row.join(' | ')} |`)];
function specText({ rows = DEFAULT_ROWS, layers = DEFAULT_LAYERS, requirement = REQ_PATH, header = TEST_COLUMNS, title = '売上' } = {}) {
  const frontmatter = ['---', `id: ${title}-tests`, 'status: proposed', ...(requirement ? [`requirement: ${requirement}`] : []), 'updated: 2026-10-21', '---'];
  return [...frontmatter, '', `# ${title} — テスト仕様書`, '', '## 関連する文書', '', '- 要件定義', '', '## 対象と層', '', ...table(LAYER_COLUMNS, layers), '', '## テスト一覧', '', '<!-- harness:item TC-01 -->', '', ...table(header, rows), ''].join('\n');
}
async function put(root, path, text) { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); return { path, sha256: digest(text) }; }
const read = (root, path) => readFile(join(root, path), 'utf8');
const readJson = async (root, path) => JSON.parse(await read(root, path));
function contractFor(refs) {
  const result = { status: 'pass', environment: 'local', basisSha256: 'synthetic-basis', evidence: [refs.evidence], command: 'synthetic; never executed', versions: 'fixture' };
  return { schemaVersion: 1, producer: { actor: 'builder', context: 'build-context' }, requirement: refs.requirement, artifacts: [refs.spec], requirements: ['AC-01', 'AC-02'],
    risks: [{ id: 'RISK-01', description: '権限漏れ', testIds: ['TC-02'] }], interfaces: [],
    testCases: [
      { id: 'TC-01', requirements: ['AC-01'], level: 'unit', environment: 'local', preconditions: '架空データ', steps: ['読む', '一致を確かめる'], expected: '一致する', result: { ...result } },
      { id: 'TC-02', requirements: ['AC-02'], level: 'integration', environment: 'dev', preconditions: '権限の無い利用者', steps: ['要求する'], expected: '401', result: { ...result, environment: 'dev' } },
      { id: 'TC-99', requirements: ['AC-01'], level: 'unit', environment: 'local', preconditions: '古い', steps: ['古い'], expected: '古い', result: null },
    ],
    operations: OPERATIONS.map(id => ({ id, status: 'not-applicable', reason: '合成の試験のみ', testIds: [], document: null })), reviews: [] };
}
async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-test-spec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const refs = {};
  refs.requirement = await put(root, REQ_PATH, REQUIREMENT);
  refs.spec = await put(root, SPEC_PATH, specText(overrides));
  refs.evidence = await put(root, 'work/evidence/run.md', '合成の記録。実行の証明ではない。\n');
  await put(root, 'tests/sales.test.mjs', "import test from 'node:test';\ntest('売上を読める', () => {});\ntest(\"権限が無いと読めない\", () => {});\n");
  await put(root, 'tests/orphan.test.mjs', "import test from 'node:test';\ntest('仕様に無い確認', () => {});\n");
  await put(root, 'tests/fixtures/data.mjs', 'export const rows = [];\n');
  await put(root, 'tests/helpers/setup.mjs', 'export function setup() {}\n');
  await put(root, CONTRACT_PATH, JSON.stringify(contractFor(refs), null, 2) + '\n');
  return { root, refs };
}
const codes = report => report.findings.map(finding => finding.code);

test('層は固定の対応表で level に写し、「2 contract」のような上書きを優先する', () => {
  assert.deepEqual(LAYER_LEVELS, { 1: 'contract', 2: 'unit', 3: 'integration', 4: 'integration', 5: 'e2e' });
  const spec = parseTestSpec(specText(), SPEC_PATH);
  assert.deepEqual(spec.problems, []);
  assert.equal(spec.feature, '売上');
  assert.deepEqual(spec.cases.map(tc => [tc.id, tc.layer, tc.level]), [['TC-01', 2, 'unit'], ['TC-02', 4, 'integration'], ['TC-03', 1, 'contract']]);
  assert.deepEqual(spec.cases[0].targets, ['AC-01', 'FN-01']);
  assert.deepEqual(spec.cases[0].acceptance, ['AC-01']);
  assert.deepEqual(spec.cases[0].steps, ['読む', '一致を確かめる']);
  assert.deepEqual(spec.cases.map(tc => tc.automationPaths), [['tests/sales.test.mjs'], [], []]);
  assert.deepEqual(spec.layers.map(row => [row.layer, row.applied]), [[1, '適用する'], [2, '適用する'], [3, 'しない'], [4, '適用する'], [5, '未確定']]);
  assert.deepEqual(automationPaths('node --test tests/a.test.mjs tests/b.test.mjs'), ['tests/a.test.mjs', 'tests/b.test.mjs']);
  assert.deepEqual(automationPaths('pytest ./tests/test_x.py::test_a'), ['tests/test_x.py']);
});

test('check: 指摘の無い仕様書は終了 0 で、常に advisory と certifiesAcceptance:false を付ける', async t => {
  const { root } = await fixture(t);
  const result = await testSpecCommand(root, 'check', ['--spec', SPEC_PATH]);
  assert.equal(result.exitCode, 0, JSON.stringify(result.report.findings));
  assert.deepEqual(result.report.findings, []);
  assert.equal(result.report.mode, 'advisory');
  assert.equal(result.report.certifiesAcceptance, false);
  assert.equal(result.report.cases, 3);
});

const rows = mutate => { const copy = DEFAULT_ROWS.map(row => [...row]); mutate(copy); return copy; };
const mutations = [
  ['列の不足', { header: TEST_COLUMNS.slice(0, 8), rows: DEFAULT_ROWS.map(row => row.slice(0, 8)) }, 'MISSING_COLUMN'],
  ['列の並び', { header: [...TEST_COLUMNS.slice(1), TEST_COLUMNS[0]], rows: DEFAULT_ROWS.map(row => [...row.slice(1), row[0]]) }, 'COLUMN_ORDER'],
  ['TC の重複', { rows: rows(r => { r[2][0] = 'TC-01'; }) }, 'DUPLICATE_TEST_ID'],
  ['テストID の形', { rows: rows(r => { r[0][0] = 'TC1'; }) }, 'INVALID_TEST_ID'],
  ['層の不正値', { rows: rows(r => { r[0][1] = '6'; }) }, 'INVALID_LAYER'],
  ['level の不正値', { rows: rows(r => { r[0][1] = '2 smoke'; }) }, 'INVALID_LEVEL'],
  ['環境の不正値', { rows: rows(r => { r[0][3] = 'staging'; }) }, 'INVALID_ENVIRONMENT'],
  ['要件定義に無い受入 ID', { rows: rows(r => { r[0][2] = 'AC-09'; }) }, 'UNKNOWN_ACCEPTANCE_ID'],
  ['作成済みなのに自動化の path が無い', { rows: rows(r => { r[0][7] = 'tests/missing.test.mjs'; }) }, 'MISSING_AUTOMATION'],
  ['TC を持たない受入 ID', { rows: rows(r => { r.splice(1, 1); }) }, 'UNCOVERED_ACCEPTANCE'],
  ['空の手順', { rows: rows(r => { r[0][5] = '→'; }) }, 'EMPTY_STEPS'],
  ['空の期待する結果', { rows: rows(r => { r[0][6] = ''; }) }, 'EMPTY_CELL'],
  ['状態の不正値', { rows: rows(r => { r[0][8] = '完了'; }) }, 'INVALID_STATUS'],
  ['対象と層の適用の不正値', { layers: [['1', 'lint', 'たぶん', '']] }, 'INVALID_APPLIED'],
  ['frontmatter に requirement が無い', { requirement: null }, 'MISSING_REQUIREMENT'],
];
for (const [name, overrides, code] of mutations) {
  test(`check: ${name} を ${code} として指摘し終了 1`, async t => {
    const { root } = await fixture(t, overrides);
    const result = await testSpecCommand(root, 'check', ['--spec', SPEC_PATH]);
    assert.equal(result.exitCode, 1);
    assert.ok(codes(result.report).includes(code), JSON.stringify(result.report.findings));
    for (const finding of result.report.findings) assert.match(finding.message, /[\u3040-\u30ff\u4e00-\u9fff]/, '指摘は日本語で書く');
  });
}

test('check（形 3）: 別のまとまりの受入条件を対象ID にしても UNKNOWN にならず、正本のどこにも無い ID は UNKNOWN のまま。網羅は自分の要件の AC だけで見る', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-test-spec-f3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const front = '---\ndoc_format: 3\npart: まとまり\nstatus: draft\n---\n\n';
  const unit = (title, req, ac, text) => `${front}# ${title}\n\n## 要求\n\n| 要求 | 要求ID | 種類 | 優先度 | 状態 | 出どころ | 未決 |\n|---|---|---|---|---|---|---|\n| ${title}をする | ${req} | 機能 | 必須 | 合意 | 依頼 | — |\n\n## 受入条件\n\n- ${ac}: ${text}（要求: ${req}）\n`;
  const stock = 'docs/product/requirements/10-在庫.md';
  await put(root, stock, unit('在庫', 'REQ-01', 'AC-01', '在庫を引き当てられる'));
  await put(root, 'docs/product/requirements/10-出荷.md', unit('出荷', 'REQ-02', 'AC-02', '出荷を登録できる'));
  await put(root, 'tests/sales.test.mjs', "import test from 'node:test';\ntest('x', () => {});\n");
  const specRows = [
    ['TC-01', '2', 'AC-01', 'local', '架空データ', '読む', '一致する', 'tests/sales.test.mjs', '作成済み'],
    ['TC-02', '2', 'AC-02', 'local', '架空データ', '読む', '一致する', 'tests/sales.test.mjs', '作成済み'],
  ];
  await put(root, SPEC_PATH, specText({ rows: specRows, requirement: stock }));
  const ok = await checkTestSpec(root, SPEC_PATH);
  assert.deepEqual(codes(ok), [], JSON.stringify(ok.findings));
  await put(root, SPEC_PATH, specText({ rows: [...specRows, ['TC-03', '2', 'AC-09', 'local', '架空データ', '読む', '一致する', 'tests/sales.test.mjs', '作成済み']], requirement: stock }));
  const unknown = await checkTestSpec(root, SPEC_PATH);
  assert.deepEqual(unknown.findings.filter(finding => finding.code === 'UNKNOWN_ACCEPTANCE_ID').map(finding => finding.id), ['TC-03']);
  // 網羅（UNCOVERED）は自分の要件（在庫）の AC だけ。出荷の AC-02 を対象にしない仕様でも、AC-02 の空きは出さない。
  await put(root, SPEC_PATH, specText({ rows: [specRows[0]], requirement: stock }));
  assert.deepEqual(codes(await checkTestSpec(root, SPEC_PATH)), []);
  await put(root, SPEC_PATH, specText({ rows: [specRows[1]], requirement: stock }));
  assert.deepEqual((await checkTestSpec(root, SPEC_PATH)).findings.map(finding => [finding.code, finding.id]), [['UNCOVERED_ACCEPTANCE', 'AC-01']]);
});

test('check: 未作成の TC は自動化の path が無くても指摘せず、「→」の無い 1 手順も受け付ける', async t => {
  const { root } = await fixture(t, { rows: rows(r => { r[1][7] = 'tests/todo.test.mjs'; }) });
  const report = await checkTestSpec(root, SPEC_PATH);
  assert.deepEqual(report.findings, []);
});

test('check: 引数・読取の失敗（..・絶対 path・無いファイル・引数不足・未知のサブコマンド）は例外（終了 2）', async t => {
  const { root } = await fixture(t);
  for (const args of [['--spec', '../outside.md'], ['--spec', 'D:/outside.md'], ['--spec', '/etc/passwd'], ['--spec', 'docs/product/tests/none.md'], [], ['--spec'], ['--spec', SPEC_PATH, '--spec', SPEC_PATH], ['--other', 'x']]) {
    await assert.rejects(testSpecCommand(root, 'check', args), undefined, args.join(' '));
  }
  await assert.rejects(testSpecCommand(root, 'unknown', []), /testspec check\|contract/);
});

test('contract: 仕様書から testCases を生成し、欄が一致する result だけ保持し、違えば null に戻して列挙する', async t => {
  const { root } = await fixture(t);
  const before = await readJson(root, CONTRACT_PATH);
  const report = await generateContract(root, { spec: SPEC_PATH, contract: CONTRACT_PATH });
  assert.equal(report.certifiesAcceptance, false);
  assert.equal(report.shape.ok, true, JSON.stringify(report.shape.findings));
  assert.deepEqual(report.kept, ['TC-01']);
  assert.deepEqual(report.resetResults, ['TC-02']);
  assert.deepEqual(report.added, ['TC-03']);
  assert.deepEqual(report.removed, ['TC-99']);
  const after = await readJson(root, CONTRACT_PATH);
  assert.deepEqual(after.testCases.map(tc => tc.id), ['TC-01', 'TC-02', 'TC-03']);
  assert.deepEqual(after.testCases.map(tc => tc.level), ['unit', 'integration', 'contract']);
  assert.deepEqual(after.testCases.map(tc => tc.environment), ['local', 'dev', 'local']);
  assert.deepEqual(after.testCases[0].requirements, ['AC-01'], 'FN-01 は受入 ID ではないので requirements に入れない');
  assert.deepEqual(after.testCases[0].steps, ['読む', '一致を確かめる']);
  assert.deepEqual(after.testCases[0].result, before.testCases[0].result);
  assert.equal(after.testCases[1].result, null);
  assert.equal(after.testCases[1].expected, '403');
  assert.equal(after.testCases[2].result, null);
  for (const key of ['schemaVersion', 'producer', 'requirement', 'artifacts', 'requirements', 'risks', 'interfaces', 'operations', 'reviews']) assert.deepEqual(after[key], before[key], `${key} は変えない`);
  assert.deepEqual(Object.keys(after), Object.keys(before));
  // 生成後の契約は delivery check --phase design の shape を通る（artifact の hash 一致などは別の指摘として残る）。
  const delivery = await checkDelivery(root, after, { phase: 'design' });
  assert.deepEqual(delivery.findings.filter(finding => finding.code === 'INVALID_SHAPE'), []);
  assert.ok(!delivery.findings.some(finding => finding.code === 'UNCOVERED_REQUIREMENT'));
  // もう一度生成しても result は保たれる。
  const again = await generateContract(root, { spec: SPEC_PATH, contract: CONTRACT_PATH });
  assert.deepEqual(again.kept, ['TC-01']);
  assert.deepEqual(again.resetResults, []);
});

test('contract: 契約が無ければ雛形から作るよう案内し、構造の指摘がある仕様書からは生成しない', async t => {
  const { root } = await fixture(t);
  await assert.rejects(generateContract(root, { spec: SPEC_PATH, contract: 'work/quality/none.json' }), /harness\/templates\/delivery-contract\.json/);
  await put(root, SPEC_PATH, specText({ rows: rows(r => { r[0][3] = 'staging'; }) }));
  await assert.rejects(generateContract(root, { spec: SPEC_PATH, contract: CONTRACT_PATH }), /INVALID_ENVIRONMENT/);
  assert.equal((await readJson(root, CONTRACT_PATH)).testCases.length, 3, '失敗時は契約を書き換えない');
  await assert.rejects(generateContract(root, { spec: SPEC_PATH, contract: '../other.json' }));
});

test('plan: 小は --id か --touch に一致する TC だけ、中は全 TC、大は空きを gaps に列挙して終了 1', async t => {
  const { root } = await fixture(t);
  await assert.rejects(planTests(root, { spec: SPEC_PATH, size: '小' }), /--id|--touch/);
  await assert.rejects(planTests(root, { spec: SPEC_PATH, size: '特大' }), /--size/);
  await assert.rejects(planTests(root, { spec: SPEC_PATH, size: '小', ids: ['TC-42'] }), /TC-42/);
  const small = await planTests(root, { spec: SPEC_PATH, size: '小', ids: ['TC-02'], touch: ['tests/sales.test.mjs'], out: 'work/quality/small.json' });
  assert.equal(small.exitCode, 0);
  assert.deepEqual(small.selected.map(item => item.id), ['TC-01', 'TC-02']);
  assert.deepEqual(small.skipped.map(item => item.id), ['TC-03']);
  assert.match(small.selected[0].reason, /tests\/sales\.test\.mjs/);
  assert.equal(small.selected[0].level, 'unit');
  const written = await readJson(root, 'work/quality/small.json');
  assert.equal(written.schemaVersion, 1); assert.equal(written.feature, '売上'); assert.equal(written.size, '小'); assert.equal(written.mode, 'advisory');
  assert.deepEqual(written.spec, { path: SPEC_PATH, sha256: digest(await readFile(join(root, SPEC_PATH))) });
  assert.ok(written.createdAt && Array.isArray(written.gaps));
  assert.match(await read(root, 'work/quality/small.md'), /# 売上 テスト計画（小）[\s\S]*TC-01[\s\S]*## 選ばなかったテスト[\s\S]*TC-03/);
  const medium = await planTests(root, { spec: SPEC_PATH, size: 'medium' });
  assert.equal(medium.exitCode, 0); assert.equal(medium.size, '中');
  assert.deepEqual(medium.selected.map(item => item.id), ['TC-01', 'TC-02', 'TC-03']);
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  assert.equal(medium.files.json, `work/quality/売上-テスト計画-${date}.json`);
  assert.ok(existsSync(join(root, medium.files.json)) && existsSync(join(root, medium.files.markdown)));
  const large = await planTests(root, { spec: SPEC_PATH, size: '大', out: 'work/quality/large.json' });
  assert.equal(large.exitCode, 0, JSON.stringify(large.gaps));
  assert.deepEqual(large.gaps, []);
  await assert.rejects(planTests(root, { spec: SPEC_PATH, size: '中', out: '../plan.json' }), /--out/);
});

test('plan 大: 受入 ID ごと 1 件以上と「適用する」層ごと 1 件以上を確かめ、空きがあっても JSON と Markdown は書く', async t => {
  const { root } = await fixture(t, { rows: rows(r => { r.splice(1, 1); }) });
  const large = await planTests(root, { spec: SPEC_PATH, size: '大', out: 'work/quality/large.json' });
  assert.equal(large.exitCode, 1);
  assert.deepEqual(large.gaps.map(gap => [gap.kind, gap.id ?? gap.layer]), [['acceptance', 'AC-02'], ['layer', 4]]);
  assert.deepEqual(large.selected.map(item => item.id), ['TC-01', 'TC-03']);
  assert.match(await read(root, 'work/quality/large.md'), /## 空き（gaps）\n\n- 受入条件 AC-02[\s\S]*層 4/);
  assert.equal((await readJson(root, 'work/quality/large.json')).gaps.length, 2);
});

test('report: 承認者向けと開発者向けの 2 節を持ち、計画にあって結果に無い TC は notRun、仕様に無いテストは newCases に載る', async t => {
  const { root } = await fixture(t);
  await planTests(root, { spec: SPEC_PATH, size: '中', out: 'work/quality/plan.json' });
  await put(root, 'work/evidence/review.md', '独立レビューの記録。\n');
  const results = [
    { id: 'TC-01', status: 'pass', command: 'node --test tests/sales.test.mjs', summaryLine: 'ℹ pass 2 / ℹ fail 0', evidence: ['work/evidence/run.md'], environment: 'local', versions: 'node 24' },
    { id: 'TC-03', status: 'not-run', summaryLine: 'lint の設定が未整備' },
    { id: 'TC-77', status: 'pass', summaryLine: '計画に無い' },
  ];
  await put(root, 'work/evidence/results.json', JSON.stringify(results));
  const report = await reportTests(root, { plan: 'work/quality/plan.json', results: 'work/evidence/results.json', reviewStatus: 'pass', reviewEvidence: 'work/evidence/review.md', decision: '残る未実行を次の改修で解消する前提で採用', newTests: ['tests/orphan.test.mjs'], out: 'work/evidence/result.md' });
  assert.equal(report.exitCode, 1, '未実行があるので 1');
  assert.equal(report.certifiesAcceptance, false);
  assert.equal(report.overall, 'incomplete');
  assert.deepEqual(report.notRun, [{ id: 'TC-02', status: 'missing', reason: '結果の記録なし' }, { id: 'TC-03', status: 'not-run', reason: 'lint の設定が未整備' }]);
  assert.deepEqual(report.newCases.map(item => item.path), ['tests/orphan.test.mjs']);
  assert.match(report.newCases[0].note, /仕様へ反映する候補/);
  assert.deepEqual(report.unplanned, ['TC-77']);
  assert.deepEqual(report.review, { layer: 6, status: 'pass', evidence: 'work/evidence/review.md', evidenceExists: true });
  assert.deepEqual(report.counts, { pass: 1, fail: 0, 'not-run': 1, blocked: 0, missing: 1 });
  const markdown = await read(root, 'work/evidence/result.md');
  const approver = markdown.split('## 開発者向け')[0];
  assert.match(approver, /## 承認者向け/);
  assert.match(approver, /合否の要約: 未実行あり。pass 1 \/ fail 0 \/ not-run 1/);
  assert.match(approver, /- TC-02: 結果の記録なし/);
  assert.match(approver, /層 6 独立レビュー: pass（証拠: `work\/evidence\/review.md`）/);
  assert.match(approver, /層 7 人の判断: 残る未実行/);
  assert.match(approver, /残るリスク:[\s\S]*TC-02 は未実行/);
  const developer = markdown.split('## 開発者向け')[1];
  assert.match(developer, /\| TC-01 \| pass \| node --test tests\/sales\.test\.mjs \| ℹ pass 2 \/ ℹ fail 0 \| `work\/evidence\/run\.md` \| local \| node 24 \|/);
  assert.match(developer, /### 仕様へ反映する候補（newCases）\n\n- `tests\/orphan\.test\.mjs`/);
  const json = await readJson(root, 'work/evidence/result.json');
  assert.equal(json.certifiesAcceptance, false);
  assert.equal(json.notRun.length, 2);
});

test('report: status は pass / fail / not-run / blocked 以外を拒み、全件 pass なら終了 0、既定の置き場は work/evidence/', async t => {
  const { root } = await fixture(t);
  await planTests(root, { spec: SPEC_PATH, size: '小', ids: ['TC-01'], out: 'work/quality/plan.json' });
  await put(root, 'work/evidence/bad.json', JSON.stringify([{ id: 'TC-01', status: 'ok' }]));
  await assert.rejects(reportTests(root, { plan: 'work/quality/plan.json', results: 'work/evidence/bad.json' }), /status は pass \/ fail \/ not-run \/ blocked/);
  await put(root, 'work/evidence/good.json', JSON.stringify([{ id: 'TC-01', status: 'pass', command: 'node --test', summaryLine: 'pass 1', evidence: [], environment: 'local', versions: 'v' }]));
  await assert.rejects(reportTests(root, { plan: 'work/quality/plan.json', results: 'work/evidence/good.json', reviewStatus: 'maybe' }), /--review-status/);
  await assert.rejects(reportTests(root, { plan: 'work/quality/plan.json', results: 'work/evidence/good.json', newTests: ['../x.mjs'] }), /--new-test/);
  const report = await reportTests(root, { plan: 'work/quality/plan.json', results: 'work/evidence/good.json' });
  assert.equal(report.exitCode, 0);
  assert.equal(report.overall, 'pass');
  assert.deepEqual(report.notRun, []);
  assert.equal(report.review, null);
  assert.ok(report.risks.includes('層 6 の独立レビューが未記録'));
  const date = new Date().toISOString().slice(0, 10);
  assert.equal(report.files.markdown, `work/evidence/${date}-売上-テスト結果.md`);
  assert.ok(existsSync(join(root, report.files.markdown)) && existsSync(join(root, report.files.json)));
});

test('coverage: 機能×層の空き・TC の無い受入 ID・未作成の TC・仕様に無いテストを集め、空きがあれば終了 1', async t => {
  const { root } = await fixture(t);
  await put(root, 'docs/product/requirements/在庫.md', '# 在庫\n\n## 受入条件\n\n- AC-01: 在庫を読める。\n- AC-02: 在庫を更新できる。\n');
  await put(root, 'docs/product/tests/在庫-テスト仕様.md', specText({ title: '在庫', requirement: 'docs/product/requirements/在庫.md', layers: [['1', 'lint', 'しない', '対象外'], ['2', 'unit', '適用する', '主要な処理']], rows: [['TC-10', '1', 'AC-01', 'local', 'なし', '確かめる', '読める', '手動', '未作成']] }));
  await put(root, 'docs/product/tests/README.md', '# 索引ではない\n');
  const report = await coverageReport(root, {});
  assert.equal(report.exitCode, 1);
  assert.equal(report.certifiesAcceptance, false);
  assert.deepEqual(report.features.map(item => item.feature), ['在庫', '売上']);
  const sales = report.features.find(item => item.feature === '売上');
  assert.deepEqual(sales.layers.map(layer => [layer.layer, layer.applied, layer.count, layer.gap]), [[1, '適用する', 1, false], [2, '適用する', 1, false], [3, 'しない', 0, false], [4, '適用する', 1, false], [5, '未確定', 0, false]]);
  assert.deepEqual(report.layerGaps, [{ feature: '在庫', layer: 2 }]);
  assert.deepEqual(report.uncoveredAcceptance, [{ feature: '在庫', id: 'AC-02' }]);
  assert.deepEqual(report.unprepared.map(item => [item.feature, item.id]), [['在庫', 'TC-10'], ['売上', 'TC-02']]);
  assert.deepEqual(report.unreferencedTests, ['tests/orphan.test.mjs'], 'fixtures と helpers は除く');
  assert.match(report.markdown, /# テスト網羅/);
  assert.match(report.markdown, /\| 在庫 \| 1（適用しない） \| 0（空き） \| 0 \| 0 \| 0 \| 1 \|/);
  assert.match(report.markdown, /## TC の無い受入 ID\n\n- 在庫: AC-02/);
  assert.match(report.markdown, /## 未作成の TC\n\n- 在庫: TC-10/);
  assert.match(report.markdown, /## 仕様に無いテスト（`tests\/`）\n\n- `tests\/orphan\.test\.mjs`/);
  const written = await coverageReport(root, { testsDirs: ['tests/fixtures'], out: 'work/evidence/coverage.md' });
  assert.deepEqual(written.unreferencedTests, ['tests/fixtures/data.mjs'], '--tests-dir を明示すれば除外の既定は掛からない');
  assert.ok(existsSync(join(root, 'work/evidence/coverage.md')) && existsSync(join(root, 'work/evidence/coverage.json')));
  await assert.rejects(coverageReport(root, { testsDirs: ['../tests'] }), /--tests-dir/);
  const json = await testSpecCommand(root, 'coverage', ['--json']);
  assert.equal(JSON.parse(json.text).gaps, report.gaps);
  assert.equal((await testSpecCommand(root, 'coverage', [])).text.split('\n')[0], `# テスト網羅（${report.date}）`);
});

test('check / plan / contract: UTF-8 BOM 付き（CRLF＋BOM も）の仕様書は BOM 無しと同じ結果になる', async t => {
  // PowerShell 5.1 の Out-File / Set-Content は既定で BOM を付ける。frontmatter の requirement を見失って MISSING_REQUIREMENT を誤検知しない。
  for (const [name, text] of [['BOM', '﻿' + specText()], ['BOM+CRLF', '﻿' + specText().replaceAll('\n', '\r\n')]]) {
    const { root } = await fixture(t);
    await put(root, SPEC_PATH, text);
    const check = await checkTestSpec(root, SPEC_PATH);
    assert.deepEqual(check.findings, [], name);
    assert.equal(check.cases, 3, name);
    const plan = await planTests(root, { spec: SPEC_PATH, size: '大', out: 'work/quality/bom.json' });
    assert.deepEqual(plan.gaps, [], name);
    assert.equal(plan.selected.length, 3, name);
    const contract = await generateContract(root, { spec: SPEC_PATH, contract: CONTRACT_PATH });
    assert.equal(contract.shape.ok, true, name);
    assert.deepEqual(contract.kept, ['TC-01'], name);
    assert.deepEqual(contract.resetResults, ['TC-02'], name);
  }
});

test('coverage: 指摘のある仕様書は受入 ID の網羅を「評価できず」として空きに数え、終了 1', async t => {
  // 他に空きが無い状態（TC-02 を作成済みにして tests/orphan.test.mjs を参照）で、指摘だけで exit 1 になることを見る。
  const sound = rows(r => { r[1][8] = '作成済み'; r[1][7] = 'tests/orphan.test.mjs'; });
  const { root } = await fixture(t, { rows: sound });
  assert.equal((await coverageReport(root, {})).exitCode, 0, '前提: 指摘が無ければ空きなし');
  await put(root, SPEC_PATH, specText({ rows: sound, requirement: 'docs/product/requirements/missing.md' }));
  const unreadable = await coverageReport(root, {});
  assert.equal(unreadable.exitCode, 1);
  assert.deepEqual(unreadable.unevaluated, [{ feature: '売上', spec: SPEC_PATH, problems: ['UNREADABLE_REQUIREMENT'] }]);
  assert.deepEqual(unreadable.uncoveredAcceptance, []);
  assert.equal(unreadable.gaps, 1);
  assert.match(unreadable.markdown, /## TC の無い受入 ID\n\n- 売上: 評価できず（UNREADABLE_REQUIREMENT）\n/);
  assert.doesNotMatch(unreadable.markdown, /## TC の無い受入 ID\n\n- なし/);
  await put(root, SPEC_PATH, specText({ rows: rows(r => { r[1][8] = '作成済み'; r[1][7] = 'tests/orphan.test.mjs'; r[2][0] = 'TC-01'; }) }));
  const duplicated = await coverageReport(root, {});
  assert.equal(duplicated.exitCode, 1);
  assert.deepEqual(duplicated.unevaluated.map(item => item.problems), [['DUPLICATE_TEST_ID']]);
  assert.match(duplicated.markdown, /- 売上: 評価できず（DUPLICATE_TEST_ID）/);
  assert.equal((await testSpecCommand(root, 'coverage', ['--json'])).exitCode, 1);
});

test('小さな点: --touch の ./ を正規化し、--feature の前後の空白を落とし、results の evidence は repo 相対 path だけを受け、計画後の仕様書の変更を risks に出す', async t => {
  const { root } = await fixture(t);
  const plan = await planTests(root, { spec: SPEC_PATH, size: '小', touch: ['./tests/sales.test.mjs'], out: 'work/quality/plan.json' });
  assert.deepEqual(plan.selected.map(item => item.id), ['TC-01']);
  const draft = await draftTestSpec(root, { feature: ' 在庫 ', requirement: REQ_PATH, fromTests: ['tests'] });
  assert.equal(draft.path, 'docs/product/tests/在庫-テスト仕様.md');
  await put(root, 'work/evidence/escape.json', JSON.stringify([{ id: 'TC-01', status: 'pass', evidence: ['../outside.md'] }]));
  await assert.rejects(reportTests(root, { plan: 'work/quality/plan.json', results: 'work/evidence/escape.json' }), /evidence/);
  await put(root, 'work/evidence/ok.json', JSON.stringify([{ id: 'TC-01', status: 'pass', evidence: ['work/evidence/run.md'] }]));
  const same = await reportTests(root, { plan: 'work/quality/plan.json', results: 'work/evidence/ok.json', out: 'work/evidence/same.md' });
  assert.equal(same.specChanged, false);
  assert.ok(!same.risks.some(risk => risk.includes('仕様書が変わった')));
  await put(root, SPEC_PATH, specText() + '\n<!-- 計画の後の変更 -->\n');
  const changed = await reportTests(root, { plan: 'work/quality/plan.json', results: 'work/evidence/ok.json', out: 'work/evidence/changed.md' });
  assert.equal(changed.specChanged, true);
  assert.match(changed.risks.find(risk => risk.includes('仕様書が変わった')), new RegExp(`計画 ${plan.spec.sha256.slice(0, 8)} → 現在 [0-9a-f]{8}`));
  assert.match(await read(root, 'work/evidence/changed.md'), /計画の後に仕様書が変わった/);
});

test('coverage: 空きが無ければ終了 0、仕様書が無ければ例外（終了 2）', async t => {
  const { root } = await fixture(t, { rows: rows(r => { r[1][8] = '作成済み'; r[1][7] = 'tests/orphan.test.mjs'; }) });
  const report = await coverageReport(root, {});
  assert.equal(report.exitCode, 0, JSON.stringify({ gaps: report.layerGaps, ua: report.uncoveredAcceptance, up: report.unprepared, ur: report.unreferencedTests }));
  await rm(join(root, 'docs/product/tests'), { recursive: true });
  await assert.rejects(coverageReport(root, {}), /テスト仕様書/);
});

test('draft: テストファイルからテスト名を拾い、製品内の連番で下書きを書き、同名があれば上書きしない', async t => {
  const { root } = await fixture(t);
  await put(root, 'work/plans/old.md', '- TC-07 を流用する\n');
  await put(root, 'docs/product/intake/x.md', 'TC-90 は数えない\n');
  await put(root, 'tests/test_stock.py', 'def test_read():\n    pass\n\nasync def test_write():\n    pass\n');
  await put(root, 'tests/sql/check_stock.sql', 'select 1;\n');
  await put(root, 'tests/notes.txt', 'テストではない\n');
  const report = await draftTestSpec(root, { feature: '在庫', requirement: REQ_PATH, fromTests: ['tests'] });
  assert.equal(report.path, 'docs/product/tests/在庫-テスト仕様.md');
  assert.equal(report.firstId, 'TC-08', '製品内の最大 TC-07 の次（intake は数えない）');
  assert.deepEqual(report.files, ['tests/orphan.test.mjs', 'tests/sales.test.mjs', 'tests/sql/check_stock.sql', 'tests/test_stock.py']);
  const text = await read(root, report.path);
  assert.match(text, /^---\nid: 在庫-tests\nstatus: draft\nrequirement: docs\/product\/requirements\/売上\.md\nupdated: \d{4}-\d\d-\d\d\ndoc_format: 2\n---\n/, '雛形と同じ欄（id / status / requirement / updated / doc_format）');
  // 雛形と同じ新しい形: 末尾の節は「変更の履歴」で、固定の見出しの表と初版の行を持つ。
  assert.match(text, /\n## 変更の履歴\n\n\| 日付 \| 変更の要点 \| 理由・判断記録 \| 関連ID \|\n\|---\|---\|---\|---\|\n\| \d{4}-\d\d-\d\d \| 初版[^\n]*\| TC-08〜TC-13 \|\n$/);
  assert.match(text, /# 在庫 — テスト仕様書/);
  assert.match(text, /<!-- harness:item TC-08 -->/);
  assert.doesNotMatch(text, /\]\(work\//);
  const spec = parseTestSpec(text, report.path);
  assert.deepEqual(spec.problems, []);
  assert.deepEqual(spec.cases.map(tc => tc.id), ['TC-08', 'TC-09', 'TC-10', 'TC-11', 'TC-12', 'TC-13']);
  assert.deepEqual(spec.cases.map(tc => tc.automation), ['tests/orphan.test.mjs', 'tests/sales.test.mjs', 'tests/sales.test.mjs', 'tests/sql/check_stock.sql', 'tests/test_stock.py', 'tests/test_stock.py']);
  assert.match(spec.cases[1].steps[0], /売上を読める/);
  assert.match(spec.cases[3].steps[0], /check_stock\.sql/);
  assert.match(spec.cases[5].steps[0], /test_write/);
  assert.ok(spec.cases.every(tc => tc.layer === 2 && tc.level === 'unit' && tc.status === '作成済み' && tc.environment === 'local' && tc.targets.length === 0 && tc.preconditions === '未確定' && tc.expected === '未確定'));
  assert.ok(spec.layers.length === 5 && spec.layers.every(row => row.applied === '未確定'));
  // 下書きは check で受入 ID の空きだけが残る（構造の指摘は無い）。
  const check = await checkTestSpec(root, report.path);
  assert.deepEqual([...new Set(codes(check))], ['UNCOVERED_ACCEPTANCE']);
  await assert.rejects(draftTestSpec(root, { feature: '在庫', requirement: REQ_PATH, fromTests: ['tests'] }), /既にあります/);
  await assert.rejects(draftTestSpec(root, { feature: '../在庫', requirement: REQ_PATH, fromTests: ['tests'] }), /--feature/);
  await assert.rejects(draftTestSpec(root, { feature: '出荷', requirement: REQ_PATH, fromTests: ['../tests'] }), /--from-tests/);
  await assert.rejects(draftTestSpec(root, { feature: '出荷', requirement: 'docs/none.md', fromTests: ['tests'] }));
  await assert.rejects(draftTestSpec(root, { feature: '出荷', requirement: REQ_PATH, fromTests: ['docs'] }), /テストファイル/);
  assert.deepEqual(testNames('a.test.ts', "describe('売上', () => { it(\"読む\", () => {}); test(`書く`, () => {}); });"), ['売上', '読む', '書く']);
  assert.deepEqual(testNames('a.test.mjs', 'export const x = 1;'), ['a.test.mjs']);
});

test('coverage と draft: ハーネスが配布する自身のテストは既定で除き、--include-harness-tests で含める', async t => {
  // 案件には OWNED_FILES の tests/… が配布される。案件のテストでないので、仕様に無いテストや逆起こしの対象にしない。
  const { root } = await fixture(t);
  assert.ok(OWNED_FILES.has('tests/acceptance.test.mjs') && OWNED_FILES.has('tests/hooks.test.mjs'));
  await put(root, 'tests/acceptance.test.mjs', "import test from 'node:test';\ntest('ハーネスの試験 1', () => {});\n");
  await put(root, 'tests/hooks.test.mjs', "import test from 'node:test';\ntest('ハーネスの試験 2', () => {});\n");
  const excluded = await coverageReport(root, {});
  assert.deepEqual(excluded.unreferencedTests, ['tests/orphan.test.mjs']);
  assert.equal(excluded.excludedHarnessTests, 2);
  assert.match(excluded.markdown, /ハーネスが配布する自身のテスト 2 件は除いた（含めるには `--include-harness-tests`）/);
  const included = await coverageReport(root, { includeHarnessTests: true });
  assert.deepEqual(included.unreferencedTests, ['tests/acceptance.test.mjs', 'tests/hooks.test.mjs', 'tests/orphan.test.mjs']);
  assert.equal(included.excludedHarnessTests, 0);
  const cli = await testSpecCommand(root, 'coverage', ['--json', '--include-harness-tests']);
  assert.equal(JSON.parse(cli.text).unreferencedTests.length, 3);
  const draft = await draftTestSpec(root, { feature: '在庫', requirement: REQ_PATH, fromTests: ['tests'] });
  assert.deepEqual(draft.files, ['tests/orphan.test.mjs', 'tests/sales.test.mjs']);
  assert.equal(draft.excludedHarnessTests, 2);
  assert.doesNotMatch(await read(root, draft.path), /ハーネスの試験/);
  const withHarness = await draftTestSpec(root, { feature: '出荷', requirement: REQ_PATH, fromTests: ['tests'], includeHarnessTests: true });
  assert.deepEqual(withHarness.files, ['tests/acceptance.test.mjs', 'tests/hooks.test.mjs', 'tests/orphan.test.mjs', 'tests/sales.test.mjs']);
  assert.equal(withHarness.excludedHarnessTests, 0);
  // ハーネスのテストしか無いフォルダーは「案件のテストが見つからない」と案内して終了 2。
  await rm(join(root, 'tests/orphan.test.mjs')); await rm(join(root, 'tests/sales.test.mjs'));
  await assert.rejects(draftTestSpec(root, { feature: '請求', requirement: REQ_PATH, fromTests: ['tests'] }), /案件のテストが見つかりません（ハーネスが配布する自身のテスト 2 件は除外しました）/);
  const onlyHarness = await testSpecCommand(root, 'draft', ['--feature', '請求', '--requirement', REQ_PATH, '--from-tests', 'tests', '--include-harness-tests']);
  assert.equal(onlyHarness.report.cases, 2);
});

test('CLI: harness.mjs の testspec 分岐は 0 / 1 / 2 を返し、JSON と Markdown を出す', async t => {
  const { root } = await fixture(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'testspec', ...args], { cwd: root, encoding: 'utf8' });
  let output = run('check', '--spec', SPEC_PATH);
  assert.equal(output.status, 0, output.stderr);
  const check = JSON.parse(output.stdout);
  assert.equal(check.mode, 'advisory'); assert.equal(check.certifiesAcceptance, false); assert.deepEqual(check.findings, []);
  await put(root, SPEC_PATH, specText({ rows: rows(r => { r.splice(1, 1); }) }));
  output = run('check', '--spec', SPEC_PATH);
  assert.equal(output.status, 1);
  assert.ok(JSON.parse(output.stdout).findings.some(finding => finding.code === 'UNCOVERED_ACCEPTANCE'));
  for (const args of [['check', '--spec', '../x.md'], ['check'], ['unknown'], ['plan', '--spec', SPEC_PATH, '--size', '小'], ['contract', '--spec', SPEC_PATH, '--contract', 'work/quality/none.json'], ['draft', '--feature', '売上', '--requirement', REQ_PATH, '--from-tests', 'tests']]) {
    output = run(...args);
    assert.equal(output.status, 2, args.join(' '));
    assert.match(output.stderr, /テスト仕様: /);
  }
  assert.match(run('contract', '--spec', SPEC_PATH, '--contract', 'work/quality/none.json').stderr, /delivery-contract\.json/);
  output = run('plan', '--spec', SPEC_PATH, '--size', '大', '--out', 'work/quality/cli.json');
  assert.equal(output.status, 1, output.stderr);
  assert.equal(JSON.parse(output.stdout).gaps.length, 2);
  assert.ok(existsSync(join(root, 'work/quality/cli.md')));
  output = run('contract', '--spec', SPEC_PATH, '--contract', CONTRACT_PATH);
  assert.equal(output.status, 0, output.stderr);
  assert.equal(JSON.parse(output.stdout).shape.ok, true);
  output = run('coverage');
  assert.equal(output.status, 1, output.stderr);
  assert.match(output.stdout, /^# テスト網羅/);
  output = run('coverage', '--json');
  assert.equal(JSON.parse(output.stdout).mode, 'advisory');
  output = run('draft', '--feature', '出荷', '--requirement', REQ_PATH, '--from-tests', 'tests');
  assert.equal(output.status, 0, output.stderr);
  assert.ok(existsSync(join(root, 'docs/product/tests/出荷-テスト仕様.md')));
});

// ---- 形 3 の要求ごとのテスト仕様（contract・plan はまとまりの要求のテスト仕様だけを使う） ----
// 材料は tests/fixtures/requirements-v3 の写し。まとまり「発送の登録」の REQ-09（AC-18。AC-19 はまとまりの文書に残す）と REQ-10（AC-20）、
// まとまり「注文の受付」の REQ-14（AC-90）を要求の文書へ移す。
const SET3 = 'docs/product/requirements';
const SHIPPING = `${SET3}/10-発送の登録.md`;
const SPEC09 = 'docs/product/tests/REQ-09-発送を登録できる-テスト仕様.md';
const SPEC10 = 'docs/product/tests/REQ-10-発送されていない注文が目立つ-テスト仕様.md';
const SPEC14 = 'docs/product/tests/REQ-14-取引先を登録できる-テスト仕様.md';
const SPEC99 = 'docs/product/tests/REQ-99-無い要求-テスト仕様.md';
const requirementDoc = (id, unit, title, ac) => ['---', 'doc_format: 3', 'part: 要求', `id: ${id}`, `まとまり: ${unit}`, '種類: 機能', '目標: G-02', '出どころ: AI の提案', '状態: 提案', '優先度: 重要', '未決: ISS-48', '答える人: 倉庫担当', '---', '',
  `# ${title}`, '', '## 説明', '', '試験の要求。', '', '## 受入条件', '', ac, ''].join('\n');
const requirementSpecText = (id, title, rows) => ['---', 'doc_format: 2', `id: ${id}`, `title: ${title}`, 'status: draft', 'updated: 2026-12-10', '---', '', `# ${title} — テスト仕様書`, '',
  '## 対象と層', '', ...table(LAYER_COLUMNS, [['2', 'unit', '適用する', '主要な処理']]), '', '## テスト一覧', '', ...table(TEST_COLUMNS, rows), ''].join('\n');
const tcRow = (id, targets, file) => [id, '2', targets, 'local', 'なし', '動かす', '一致する', file, '作成済み'];
async function moveOut(root, path, line) {
  const text = await read(root, path);
  assert.equal(text.split(line).length - 1, 1, `${path} に ${line.slice(0, 20)} がちょうど 1 か所ある`);
  await writeFile(join(root, path), text.replace(line, ''));
}
async function form3Fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-test-spec-form3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(join(repository, 'tests/fixtures/requirements-v3'), join(root, SET3), { recursive: true });
  const lines = (await read(root, SHIPPING)).split('\n');
  const line = prefix => lines.find(item => item.startsWith(prefix));
  const [ac18, ac20] = [line('- AC-18: '), line('- AC-20: ')];
  for (const value of [`${line('| 倉庫担当が発送を登録でき')}\n`, `${line('| 受付から日数がたっても')}\n`, `${ac18}\n`, `${ac20}\n`]) await moveOut(root, SHIPPING, value);
  await moveOut(root, `${SET3}/10-注文の受付.md`, `${(await read(root, `${SET3}/10-注文の受付.md`)).split('\n').find(item => item.includes('| REQ-14 |'))}\n`);
  await put(root, `${SET3}/要求/REQ-09-発送を登録できる.md`, requirementDoc('REQ-09', '発送の登録', '倉庫担当が発送を登録でき、注文が発送済みになる', ac18));
  await put(root, `${SET3}/要求/REQ-10-発送されていない注文が目立つ.md`, requirementDoc('REQ-10', '発送の登録', '受付から日数がたっても発送されていない注文が目立つ', ac20));
  await put(root, `${SET3}/要求/REQ-14-取引先を登録できる.md`, requirementDoc('REQ-14', '注文の受付', '取引先を登録できる', '- AC-90: 取引先を登録すると一覧に出る。確かめ方: 自動。（要求: REQ-14）'));
  await put(root, SPEC10, requirementSpecText('REQ-10', '発送されていない注文が目立つ', [tcRow('TC-60', 'AC-20, FN-05', 'tests/ac-20.test.mjs')]));
  // 別のまとまりの要求のテスト仕様。「発送の登録」の AC-18 を確かめる行を書いても、まとまりが違うので混ざらない。
  await put(root, SPEC14, requirementSpecText('REQ-14', '取引先を登録できる', [tcRow('TC-61', 'AC-90', 'tests/ac-90.test.mjs'), tcRow('TC-62', 'AC-18', 'tests/other.test.mjs')]));
  await put(root, CONTRACT_PATH, await readFile(join(repository, 'harness/templates/delivery-contract.json'), 'utf8'));
  for (const name of ['ac-18', 'ac-20', 'ac-90', 'other']) await put(root, `tests/${name}.test.mjs`, `// 案件のテスト ${name}\n`);
  return root;
}

test('形 3: check は要求ごとのテスト仕様をその要求の受入条件で見る。contract・plan はまとまりの要求のテスト仕様だけを使い、別のまとまりの仕様書を混ぜない', async t => {
  const root = await form3Fixture(t);
  // check: requirement の欄が無くても要求の文書から受入条件が決まる。別のまとまりの受入条件を対象ID にしても UNKNOWN にならない。
  assert.deepEqual((await checkTestSpec(root, SPEC10)).findings, []);
  assert.deepEqual((await checkTestSpec(root, SPEC14)).findings, []);
  // contract: まとまり「発送の登録」の要求のテスト仕様だけ（REQ-14 の TC-61・TC-62 は入らない）。
  let contract = await generateContract(root, { spec: SPEC10, contract: CONTRACT_PATH });
  assert.deepEqual([contract.unit, contract.specs], ['発送の登録', [SPEC10]]);
  assert.deepEqual((await readJson(root, CONTRACT_PATH)).testCases.map(tc => tc.id), ['TC-60']);
  // plan 大: 要求 REQ-09 のテスト仕様が無いことと、AC-18・AC-19 の TC が無いことを空きにする（別のまとまりの TC-62 は数えない）。
  let plan = await planTests(root, { spec: SPEC10, size: '大', out: 'work/quality/発送-計画.json' });
  assert.equal(plan.exitCode, 1);
  assert.deepEqual(plan.selected.map(item => item.id), ['TC-60']);
  assert.deepEqual(plan.gaps.map(gap => `${gap.kind}:${gap.id ?? gap.layer}`), ['requirement:REQ-09', 'acceptance:AC-18', 'acceptance:AC-19']);
  assert.deepEqual([plan.unit, plan.specs.map(item => item.path)], ['発送の登録', [SPEC10]]);
  await assert.rejects(planTests(root, { spec: SPEC10, size: '小', ids: ['TC-61'] }), /まとまり「発送の登録」の要求のテスト仕様にありません/);

  // 同じまとまりに REQ-09 のテスト仕様を足すと、REQ-10 の仕様書から作っても両方を使う（片方だけで差し替えて消さない）。
  await put(root, SPEC09, requirementSpecText('REQ-09', '発送を登録できる', [tcRow('TC-63', 'AC-18, AC-19', 'tests/ac-18.test.mjs')]));
  contract = await generateContract(root, { spec: SPEC10, contract: CONTRACT_PATH });
  assert.deepEqual([contract.specs, contract.removed], [[SPEC09, SPEC10], []]);
  assert.deepEqual((await readJson(root, CONTRACT_PATH)).testCases.map(tc => tc.id), ['TC-63', 'TC-60']);
  plan = await planTests(root, { spec: SPEC10, size: '大', out: 'work/quality/発送-計画.json' });
  assert.deepEqual([plan.exitCode, plan.gaps, plan.selected.map(item => item.id)], [0, [], ['TC-63', 'TC-60']]);
  assert.match(await read(root, 'work/quality/発送-計画.md'), /まとまり「発送の登録」の要求のテスト仕様/);
  // report: 計画の後に同じまとまりの別の仕様書が変わっても、計画の後の変更として出す。
  await put(root, 'work/quality/結果.json', JSON.stringify([{ id: 'TC-63', status: 'pass' }, { id: 'TC-60', status: 'pass' }]));
  await put(root, SPEC09, (await read(root, SPEC09)).replace('一致する', '一致する（直した）'));
  const report = await reportTests(root, { plan: 'work/quality/発送-計画.json', results: 'work/quality/結果.json', out: 'work/evidence/発送-結果.md' });
  assert.equal(report.specChanged, true);
  assert.ok(report.risks.some(risk => risk.includes(SPEC09)), report.risks.join('\n'));

  // 要求の文書の無い要求ごとのテスト仕様は、まとまりが決まらないので作らない（check は評価できないと指摘する）。
  await put(root, SPEC99, requirementSpecText('REQ-99', '無い要求', [tcRow('TC-64', 'AC-20', 'tests/ac-20.test.mjs')]));
  await assert.rejects(generateContract(root, { spec: SPEC99, contract: CONTRACT_PATH }), /属するまとまりが決まりません/);
  await assert.rejects(planTests(root, { spec: SPEC99, size: '中' }), /属するまとまりが決まりません/);
  assert.deepEqual(codes(await checkTestSpec(root, SPEC99)), ['UNREADABLE_REQUIREMENT']);
});
