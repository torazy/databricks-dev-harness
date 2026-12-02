// ベンチマークと expectations（tools/lib/benchmark.mjs・tools/lib/expectations.mjs）の確認。
// 一時フォルダーに最小の案件（product.config.json・仕様書・.sql・CSV fixture）を作り、Databricks には接続しない。
// Statement Execution API と list-pipelines は dependencies.run の注入で置き換え、想定外の呼び出しは assert.fail で止める。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BENCHMARK_COLUMNS, compareResultSets, parseBenchmarkSpec, parseCsv, runBenchmarkCommand } from '../tools/lib/benchmark.mjs';
import { runExpectCommand, summarizeExpectations } from '../tools/lib/expectations.mjs';
import { createIntake } from '../tools/lib/intake.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';
import { spawnSync } from 'node:child_process';

const repository = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = join(repository, 'tests/fixtures/benchmark');
const SPEC_PATH = 'docs/product/tests/売上-テスト仕様.md';
const FIXTURE_DIR = 'work/evidence/benchmark/fixture';
const RESPONSES = JSON.parse(await readFile(join(FIXTURES, 'statement-responses.json'), 'utf8'));
const DEFAULT_ROWS = [
  ['Q-01', '月別・地域別の売上', 'SELECT month, region, SUM(amount), note FROM sales GROUP BY ALL', 'sql/q01.sql', '月ごとの地域の売上'],
  ['Q-02', '地域別の合計', 'select region, sum(amount) as total from sales group by region', 'WITH s AS (SELECT * FROM sales_v2) SELECT region, SUM(amount) FROM s GROUP BY region', ''],
  ['Q-03', '画面で確かめる問い', 'SELECT 1', '', ''],
  ['Q-04', '旗と札', 'SELECT id, flag, label FROM items', 'SELECT id, flag, label FROM items_v2', ''],
];
const table = (columns, body) => [`| ${columns.join(' | ')} |`, `|${columns.map(() => '---').join('|')}|`, ...body.map(row => `| ${row.join(' | ')} |`)];
function specText({ rows = DEFAULT_ROWS, header = BENCHMARK_COLUMNS, section = 'ベンチマーク' } = {}) {
  return ['---', 'id: 売上-tests', 'status: proposed', 'requirement: docs/product/requirements/売上.md', '---', '', '# 売上 — テスト仕様書', '', '## テスト一覧', '', '| テストID | 層 |', '|---|---|', '| TC-01 | 2 |', '', `## ${section}`, '', '```sql', '-- コードブロックの中の | は表ではない', '```', '', ...table(header, rows), '', '## 補足', '', '表の後の文。', ''].join('\n');
}
async function put(root, path, text) { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), text); }
async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-benchmark-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await put(root, 'product.config.json', JSON.stringify({ schemaVersion: 1, name: 'bench' }));
  await put(root, SPEC_PATH, specText(overrides));
  await put(root, 'sql/q01.sql', '\uFEFF-- 月別・地域別\nSELECT month, region, SUM(amount) AS amount, note\nFROM sales_v2 GROUP BY ALL\n');
  await cp(FIXTURES, join(root, FIXTURE_DIR), { recursive: true });
  return root;
}
const readJson = async (root, path) => JSON.parse(await readFile(join(root, path), 'utf8'));
function envValue(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}
const success = payload => ({ ok: true, status: 0, stdout: JSON.stringify(payload), stderr: '' });
const withId = (payload, id) => JSON.parse(JSON.stringify(payload).replaceAll('STATEMENT_ID', id));
const resultSet = (columns, rows) => ({ columns, rows });

// Statement Execution API の偽物。statement ごとに応答の列（post の応答 → get の応答…）を返し、想定外の呼び出しは止める。
function warehouseRunner({ statements, pipelines = null }) {
  const calls = []; let sequence = 0; const queues = new Map();
  const run = (command, args, execution) => {
    calls.push({ command, args, execution });
    const key = args.slice(0, 2).join(' ');
    if (key === 'api post' && args[2] === '/api/2.0/sql/statements') {
      const body = JSON.parse(args[args.indexOf('--json') + 1]);
      const plan = statements(body.statement, body);
      if (!plan) assert.fail(`想定外の SQL: ${body.statement}`);
      const id = `stmt-${++sequence}`;
      const [first, ...later] = plan.map(payload => withId(payload, id));
      queues.set(id, later);
      return success(first);
    }
    if (key === 'api get' && args[2].startsWith('/api/2.0/sql/statements/')) {
      const id = args[2].split('/').at(-1);
      const queue = queues.get(id);
      if (!queue?.length) assert.fail(`想定外の polling: ${args[2]}`);
      return success(queue.shift());
    }
    if (key === 'pipelines list-pipelines' && pipelines) return success(pipelines);
    assert.fail(`想定外の外部操作: ${command} ${args.join(' ')}`);
  };
  return { run, calls };
}
const noSleep = { sleep: async () => {}, pollIntervalMs: 0 };

test('parseCsv: 見出し・引用・引用内の改行と ""・CRLF・BOM を扱い、引用の無い空セルは null、"" は空文字列', () => {
  const parsed = parseCsv('\uFEFFa,b,c\r\n1,"x, ""y""",\r\n"multi\nline",,""\r\n');
  assert.deepEqual(parsed.columns, ['a', 'b', 'c']);
  assert.deepEqual(parsed.rows, [['1', 'x, "y"', null], ['multi\nline', null, '']]);
  assert.deepEqual(parseCsv('a\n1\n\n2\n').rows, [['1'], ['2']], '空行は飛ばす');
  assert.deepEqual(parseCsv('a,b').rows, []);
  assert.throws(() => parseCsv('a\n"open'), /引用符/);
});

test('compareResultSets: 行は順不問の多重集合、数値は有効 4 桁、文字列は前後の空白を除き、null は null とだけ等しい', () => {
  const expected = resultSet(['m', 'v', 'n'], [['a', '1234.5678', null], ['b', 99.996, ' x '], ['a', '1234.5678', null]]);
  const actual = resultSet(['x', 'y', 'z'], [['b', '100.0', 'x'], ['a', 1234.6, null], [' a ', '1.2346E3', null]]);
  const same = compareResultSets(expected, actual);
  assert.equal(same.status, 'pass', JSON.stringify(same));
  assert.deepEqual([same.expectedRows, same.actualRows, same.missing, same.unexpected], [3, 3, [], []]);
  assert.equal(compareResultSets(resultSet(['a'], [[null]]), resultSet(['a'], [['']])).status, 'fail', 'null は空文字列と等しくない');
  assert.equal(compareResultSets(resultSet(['a'], [[null]]), resultSet(['a'], [['null']])).status, 'fail', 'null は文字列 null と等しくない');
  assert.equal(compareResultSets(resultSet(['a'], [[null]]), resultSet(['a'], [[null]])).status, 'pass');
  assert.equal(compareResultSets(resultSet(['a'], [[true]]), resultSet(['a'], [['true']])).status, 'pass', '真偽値は文字列化して比べる');
  assert.equal(compareResultSets(resultSet(['a'], [['1.0004']]), resultSet(['a'], [['1.0006']])).status, 'fail', '有効 4 桁目の違いは残る');
  assert.equal(compareResultSets(resultSet(['a'], [['1.00004']]), resultSet(['a'], [['1.00005']])).status, 'pass', '有効 4 桁より下は丸める');
  // 多重集合: 重複の数も一致させる。
  const duplicated = compareResultSets(resultSet(['a'], [['1'], ['1']]), resultSet(['a'], [['1']]));
  assert.equal(duplicated.status, 'fail');
  assert.deepEqual([duplicated.missing, duplicated.unexpected], [[['1']], []]);
  assert.match(duplicated.reason, /正解にあって対象に無い行 1、対象にあって正解に無い行 0/);
  // 列数の違いは行を見ずに fail。
  const columns = compareResultSets(resultSet(['a', 'b'], [['1', '2']]), resultSet(['a'], [['1']]));
  assert.equal(columns.status, 'fail');
  assert.match(columns.reason, /列数が違います（正解 2、対象 1）/);
  // 差分は先頭 5 行ずつ、件数は全部。
  const many = compareResultSets(resultSet(['a'], Array.from({ length: 8 }, (_, i) => [`e${i}`])), resultSet(['a'], Array.from({ length: 7 }, (_, i) => [`a${i}`])));
  assert.equal(many.status, 'fail');
  assert.deepEqual(many.missing, [['e0'], ['e1'], ['e2'], ['e3'], ['e4']]);
  assert.equal(many.unexpected.length, 5);
  assert.deepEqual([many.missingCount, many.unexpectedCount], [8, 7]);
  assert.equal(compareResultSets(resultSet(['a'], []), resultSet(['a'], [])).status, 'pass', '0 行同士は pass');
});

test('parseBenchmarkSpec: 「## ベンチマーク」の表を読み、列の不足・ID の重複・節や表の無い仕様書を拒む', () => {
  const questions = parseBenchmarkSpec(specText());
  assert.deepEqual(questions.map(q => [q.id, q.actualSource]), [['Q-01', 'sql/q01.sql'], ['Q-02', 'WITH s AS (SELECT * FROM sales_v2) SELECT region, SUM(amount) FROM s GROUP BY region'], ['Q-03', ''], ['Q-04', 'SELECT id, flag, label FROM items_v2']]);
  assert.equal(questions[0].question, '月別・地域別の売上');
  assert.equal(questions[0].paraphrase, '月ごとの地域の売上');
  assert.throws(() => parseBenchmarkSpec(specText({ header: BENCHMARK_COLUMNS.slice(0, 4), rows: DEFAULT_ROWS.map(row => row.slice(0, 4)) })), /MISSING_COLUMN.*言い換え/);
  assert.throws(() => parseBenchmarkSpec(specText({ rows: [DEFAULT_ROWS[0], DEFAULT_ROWS[0]] })), /Q-01 が重複/);
  assert.throws(() => parseBenchmarkSpec(specText({ section: '評価' })), /「## ベンチマーク」の節がありません/);
  assert.equal(parseBenchmarkSpec(specText({ section: '評価' }), { section: '評価' }).length, 4, '--section で節の名前を変えられる');
  assert.throws(() => parseBenchmarkSpec('# 題\n\n## ベンチマーク\n\n表が無い\n'), /表がありません/);
  assert.throws(() => parseBenchmarkSpec(specText({ rows: [] })), /行がありません/);
});

test('benchmark run --fixture: CSV の結果集合を比べ、合格率で 0 / 1 を返し、manual を分母から除き、結果 JSON を work/evidence/benchmark/ に書く', async t => {
  const root = await fixture(t);
  // Q-01 pass（順序違い・丸め・空白・null・BOM）、Q-02 fail、Q-03 manual、Q-04 pass → 自動 3 件中 2 件 = 0.6667。
  const passed = await runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR, '--min-pass', '0.6']);
  assert.equal(passed.exitCode, 0, passed.text);
  const report = passed.report;
  assert.equal(report.schemaVersion, 1);
  assert.deepEqual([report.total, report.manual, report.passed, report.failed, report.passRate, report.mode, report.minPass, report.certifiesAcceptance], [4, 1, 2, 1, 0.6667, 'fixture', 0.6, false]);
  assert.deepEqual(report.results.map(r => [r.id, r.status]), [['Q-01', 'pass'], ['Q-02', 'fail'], ['Q-03', 'manual'], ['Q-04', 'pass']]);
  assert.deepEqual([report.results[0].expectedRows, report.results[0].actualRows], [4, 4]);
  assert.deepEqual(report.results[1].missing, [['west', '20']]);
  assert.deepEqual(report.results[1].unexpected, [['west', '21']]);
  assert.match(report.results[1].reason, /正解にあって対象に無い行 1/);
  assert.match(report.results[2].reason, /手動/);
  assert.match(passed.text, /^ベンチマーク: 合格。pass 2 \/ fail 1（自動 3 件、合格率 0\.6667、基準 0\.6、手動 1 件、fixture）。\n結果: work\/evidence\/benchmark\/売上-テスト仕様-\d{8}-\d{6}-\d{3}\.json/);
  assert.ok(report.generatedAt);
  const written = await readJson(root, passed.text.match(/結果: (\S+?\.json)/)[1]);
  assert.deepEqual(written.results.map(r => r.status), ['pass', 'fail', 'manual', 'pass']);
  // 既定の --min-pass 0.8 では不合格（終了 1）。--out で置き場を変えられる。
  const failed = await runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR, '--out', 'work/evidence/benchmark/custom.json']);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.report.minPass, 0.8);
  assert.match(failed.text, /不合格/);
  assert.ok(existsSync(join(root, 'work/evidence/benchmark/custom.json')));
});

test('benchmark run: .sql は案件内のファイルを読み、案件外の path・SQL でも .sql でもない出し方・fixture の欠け・引数の誤りは例外（終了 2）', async t => {
  const rows = mutate => { const copy = DEFAULT_ROWS.map(row => [...row]); mutate(copy); return copy; };
  const root = await fixture(t);
  // .sql の読取: BOM 付きの sql/q01.sql が SELECT として読めたので Q-01 は比較まで進む（上の試験で pass）。中身が SELECT でなければ拒む。
  await put(root, 'sql/q01.sql', 'DROP TABLE sales\n');
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR]), /sql\/q01\.sql は SELECT\/WITH で始まる SQL ではありません/);
  for (const [name, source, pattern] of [['..', '../outside.sql', /repo 相対 path/], ['絶対 path', 'D:/outside.sql', /repo 相対 path/], ['/ 始まり', '/etc/x.sql', /repo 相対 path/], ['無いファイル', 'sql/none.sql', /ENOENT|none\.sql/], ['SQL でも .sql でもない', 'DELETE FROM sales', /SELECT\/WITH で始まる SQL か案件内の \.sql/]]) {
    await put(root, SPEC_PATH, specText({ rows: rows(r => { r[0][3] = source; }) }));
    await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR]), pattern, name);
  }
  await put(root, SPEC_PATH, specText({ rows: rows(r => { r[0][2] = ''; }) }));
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR]), /正解の出し方が空/);
  await put(root, SPEC_PATH, specText({ rows: rows(r => { for (const row of r) row[3] = '手動'; }) }));
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR]), /全部が手動/);
  await put(root, SPEC_PATH, specText({ header: BENCHMARK_COLUMNS.slice(0, 4), rows: DEFAULT_ROWS.map(row => row.slice(0, 4)) }));
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR]), /MISSING_COLUMN/);
  await put(root, SPEC_PATH, specText());
  await put(root, 'sql/q01.sql', '/* 先頭のブロックコメント */ SELECT month, region, SUM(amount) AS amount, note FROM sales_v2 GROUP BY ALL\n');
  await rm(join(root, FIXTURE_DIR, 'Q-04.actual.csv'));
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR]), /Q-04\.actual\.csv を読めません/);
  for (const args of [[], ['--spec'], ['--spec', '../x.md', '--fixture', FIXTURE_DIR], ['--spec', SPEC_PATH, '--fixture', '../fixtures'], ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR, '--min-pass', '1.5'], ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR, '--min-pass', 'abc'], ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR, '--spec', SPEC_PATH], ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR, '--other', 'x'], ['--spec', SPEC_PATH, '--fixture', FIXTURE_DIR, '--out', '../o.json'], ['--spec', 'docs/product/tests/none.md', '--fixture', FIXTURE_DIR]]) {
    await assert.rejects(runBenchmarkCommand(root, 'run', args), undefined, args.join(' '));
  }
  await assert.rejects(runBenchmarkCommand(root, 'status', []), /benchmark run/);
});

test('intake create が雛形から作ったベンチマーク文書を --spec で読み、未記入のままは終了 2、行を埋めて正解と対象の CSV が一致すれば終了 0、6 列目（期待する結果）があっても読める', async t => {
  const root = await fixture(t);
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const m = await createIntake(root, { title: '売上分析', summary: '地域別の売上を集計する。合成のみで実資源へは接続しない。', workload: ['analysis'] });
  const spec = m.artifacts.benchmarkPath;
  assert.equal(spec, 'docs/product/requirements/売上分析-ベンチマーク.md');
  const cli = args => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'benchmark', 'run', ...args], { cwd: root, encoding: 'utf8' });
  const BM_FIXTURE = 'work/evidence/benchmark/bm';
  await put(root, `${BM_FIXTURE}/BM-01.expected.csv`, 'region,total\neast,10\nwest,20\n');
  await put(root, `${BM_FIXTURE}/BM-01.actual.csv`, 'region,total\nwest,20.00\neast,10\n');
  // 雛形のまま（未確定の行）は形の誤り。ライブラリは例外、CLI は終了 2。
  const questions = parseBenchmarkSpec(await readFile(join(root, spec), 'utf8'));
  assert.deepEqual(questions.map(question => [question.id, question.expectedSource, question.actualSource]), [['BM-01', '未確定', '未確定']]);
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', spec, '--fixture', BM_FIXTURE]), /BM-01 の正解の出し方 は SELECT\/WITH で始まる SQL か/);
  const unfilled = cli(['--spec', spec, '--fixture', BM_FIXTURE, '--out', 'work/evidence/benchmark/unfilled.json']);
  assert.equal(unfilled.status, 2, unfilled.stderr);
  assert.equal(existsSync(join(root, 'work/evidence/benchmark/unfilled.json')), false);
  // 行を埋める（SQL で比べる BM-01 と、画面で確かめる手動の BM-02）。6 列目は人が読む要約で、比較に使わない。
  const text = await readFile(join(root, spec), 'utf8');
  const filled = text.replace('| BM-01 | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |', [
    '| BM-01 | 地域別の売上の合計 | SELECT region, SUM(amount) AS total FROM sales GROUP BY region | SELECT region, total FROM sales_by_region | 地域ごとの売上はいくら | east 10、west 20（この列は比べない） |',
    '| BM-02 | 画面で地域を選んで合計を答えられる | 手動 | 手動 | 地域の合計を画面で見る | 選んだ地域の合計が見える |',
  ].join('\n'));
  assert.notEqual(filled, text);
  await writeFile(join(root, spec), filled);
  const passed = await runBenchmarkCommand(root, 'run', ['--spec', spec, '--fixture', BM_FIXTURE]);
  assert.equal(passed.exitCode, 0, passed.text);
  assert.deepEqual([passed.report.total, passed.report.manual, passed.report.passed, passed.report.failed, passed.report.passRate], [2, 1, 1, 0, 1]);
  assert.deepEqual(passed.report.results.map(result => [result.id, result.status]), [['BM-01', 'pass'], ['BM-02', 'manual']]);
  const run = cli(['--spec', spec, '--fixture', BM_FIXTURE, '--out', 'work/evidence/benchmark/filled.json']);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /ベンチマーク: 合格。pass 1 \/ fail 0（自動 1 件、合格率 1、基準 0\.8、手動 1 件、fixture）/);
  // 対象の結果が正解と違えば不合格（終了 1）。
  await put(root, `${BM_FIXTURE}/BM-01.actual.csv`, 'region,total\neast,10\nwest,21\n');
  assert.equal(cli(['--spec', spec, '--fixture', BM_FIXTURE, '--out', 'work/evidence/benchmark/differ.json']).status, 1);
});

test('benchmark run（warehouse）: --profile 必須で自動選択せず、api post → api get の polling で結果を取り、子プロセスの環境から資格情報を除く', async t => {
  const root = await fixture(t);
  envValue(t, 'DATABRICKS_TOKEN', 'not-a-real-token');
  envValue(t, 'DATABRICKS_HOST', 'https://example.invalid');
  envValue(t, 'AWS_SECRET_ACCESS_KEY', 'not-a-real-secret');
  envValue(t, 'DATABRICKS_CONFIG_FILE', 'fixture-config');
  envValue(t, 'HARNESS_DATABRICKS_COMMAND', undefined);
  const succeeded = (columns, rows) => ({ ...RESPONSES.succeeded, manifest: { ...RESPONSES.succeeded.manifest, schema: { column_count: columns.length, columns: columns.map((name, position) => ({ name, type_name: 'STRING', position })) } }, result: { chunk_index: 0, row_offset: 0, row_count: rows.length, data_array: rows } });
  const fake = warehouseRunner({ statements: sql => {
    if (sql.startsWith('SELECT month, region, SUM(amount), note FROM sales')) return [RESPONSES.pending, RESPONSES.running, succeeded(['month', 'region', 'amount', 'note'], [['2026-01', 'east', '1234.5678', null], ['2026-01', 'west', '99.995', null]])];
    if (sql.startsWith('-- 月別・地域別')) return [succeeded(['m', 'r', 'a', 'n'], [['2026-01', 'west', '100', null], ['2026-01', 'east', '1234.6', null]])];
    if (sql.startsWith('select region, sum(amount)')) return [succeeded(['region', 'total'], [['east', '10'], ['west', '20']])];
    if (sql.startsWith('WITH s AS')) return [RESPONSES.pending, RESPONSES.failed];
    if (sql === 'SELECT id, flag, label FROM items') return [succeeded(['id', 'flag', 'label'], [['1', 'true', 'a'], ['2', 'false', null]])];
    if (sql === 'SELECT id, flag, label FROM items_v2') return [succeeded(['id', 'flag', 'label'], [['2', 'false', null], ['1', 'true', 'a']])];
    return null;
  } });
  // --profile が無ければ何も呼ばずに拒む。--warehouse も同じ。
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--warehouse', 'wh-1'], { run: fake.run, ...noSleep }), /--profile を指定/);
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--profile', 'DEV'], { run: fake.run, ...noSleep }), /--warehouse/);
  await assert.rejects(runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--profile', 'bad profile', '--warehouse', 'wh-1'], { run: fake.run, ...noSleep }), /--profile の形/);
  assert.equal(fake.calls.length, 0);

  const result = await runBenchmarkCommand(root, 'run', ['--spec', SPEC_PATH, '--profile', 'DEV', '--warehouse', 'wh-1', '--min-pass', '0.5'], { run: fake.run, ...noSleep });
  assert.equal(result.exitCode, 0, result.text);
  assert.equal(result.report.mode, 'warehouse');
  assert.deepEqual(result.report.results.map(r => [r.id, r.status]), [['Q-01', 'pass'], ['Q-02', 'fail'], ['Q-03', 'manual'], ['Q-04', 'pass']]);
  assert.match(result.report.results[1].reason, /FAILED.*TABLE_OR_VIEW_NOT_FOUND/, 'FAILED はその問いの fail と理由');
  // 呼び出し列: Q-01 正解 = post → get(RUNNING) → get(SUCCEEDED)、Q-01 対象 = post、Q-02 正解 = post、Q-02 対象 = post → get(FAILED)、Q-04 = post、post。
  const sequence = fake.calls.map(call => `${call.args[1]} ${call.args[2].replace(/^\/api\/2\.0\/sql\/statements\/?/, '') || 'statements'}`);
  assert.deepEqual(sequence, ['post statements', 'get stmt-1', 'get stmt-1', 'post statements', 'post statements', 'post statements', 'get stmt-4', 'post statements', 'post statements']);
  for (const call of fake.calls) {
    assert.equal(call.command, 'databricks');
    assert.equal(call.args[call.args.indexOf('--profile') + 1], 'DEV');
    assert.equal(call.execution.cwd, root);
    assert.equal(call.execution.env.DATABRICKS_TOKEN, undefined, '資格情報の環境変数は子プロセスに渡さない');
    assert.equal(call.execution.env.DATABRICKS_HOST, undefined);
    assert.equal(call.execution.env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(call.execution.env.DATABRICKS_CONFIG_FILE, 'fixture-config', 'DATABRICKS_CONFIG_FILE は残す');
    assert.equal(call.execution.env.PATH ?? call.execution.env.Path, process.env.PATH ?? process.env.Path);
  }
  const body = JSON.parse(fake.calls[0].args[fake.calls[0].args.indexOf('--json') + 1]);
  assert.deepEqual(body, { warehouse_id: 'wh-1', statement: 'SELECT month, region, SUM(amount), note FROM sales GROUP BY ALL', wait_timeout: '50s', on_wait_timeout: 'CONTINUE', disposition: 'INLINE', format: 'JSON_ARRAY' });
  assert.ok(!JSON.stringify(result.report).includes('not-a-real'), '結果 JSON に資格情報を書かない');
  assert.ok(existsSync(join(root, result.text.match(/結果: (\S+?\.json)/)[1])));
});

test('benchmark run（warehouse）: CLI の失敗・JSON でない応答・完了待ちの時間上限は接続の失敗として例外（終了 2）、複数 chunk は next_chunk_index を辿る', async t => {
  const root = await fixture(t, { rows: [DEFAULT_ROWS[3]] });
  const base = ['--spec', SPEC_PATH, '--profile', 'DEV', '--warehouse', 'wh-1'];
  const calls = [];
  const broken = (command, args, execution) => { calls.push(args); return { ok: false, status: 1, stdout: '', stderr: 'Error: cannot reach workspace' }; };
  await assert.rejects(runBenchmarkCommand(root, 'run', base, { run: broken, ...noSleep }), /api post sql\/statements が失敗しました/);
  assert.equal(calls.length, 1);
  const notJson = () => ({ ok: true, status: 0, stdout: 'not json', stderr: '' });
  await assert.rejects(runBenchmarkCommand(root, 'run', base, { run: notJson, ...noSleep }), /JSON ではありません/);
  // 時間上限: now を進める偽の時計で、PENDING のまま 10 分を超えたら接続の失敗。
  let clock = 0;
  const forever = warehouseRunner({ statements: () => [RESPONSES.pending, RESPONSES.pending, RESPONSES.pending] });
  await assert.rejects(runBenchmarkCommand(root, 'run', base, { run: forever.run, sleep: async () => { clock += 6 * 60_000; }, pollIntervalMs: 0, now: () => clock }), /全体の上限（10 分）/);
  assert.ok(forever.calls.length <= 3);
  // 複数 chunk。
  const chunked = warehouseRunner({ statements: sql => [{ ...RESPONSES.succeeded, result: { chunk_index: 0, row_count: 1, data_array: [['east', sql.endsWith('items') ? '10' : '10.0']], next_chunk_index: 1 } }, { chunk_index: 1, row_count: 1, data_array: [['west', '20']] }] });
  const chunkRun = (command, args, execution) => {
    if (args[1] === 'get' && /\/result\/chunks\/1$/.test(args[2])) { const id = args[2].split('/')[5]; return chunked.run(command, ['api', 'get', `/api/2.0/sql/statements/${id}`], execution); }
    return chunked.run(command, args, execution);
  };
  const result = await runBenchmarkCommand(root, 'run', base, { run: chunkRun, ...noSleep });
  assert.equal(result.exitCode, 0, result.text);
  assert.deepEqual([result.report.results[0].expectedRows, result.report.results[0].actualRows], [2, 2]);
});

// ---- expect run -----------------------------------------------------------------

const PIPELINE_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const detail = (dataset, expectations) => JSON.stringify({ flow_progress: { status: 'COMPLETED', data_quality: { dropped_records: 0, expectations: expectations.map(([name, passed, failed]) => ({ name, dataset, passed_records: passed, failed_records: failed })) } } });
const eventRow = (ts, updateId, details) => [ts, updateId, details];
function expectRunner(rows, pipelines = [{ pipeline_id: PIPELINE_ID, name: '売上集計', state: 'IDLE' }, { pipeline_id: '11111111-2222-4333-8444-555555555555', name: '在庫', state: 'IDLE' }, { pipeline_id: '11111111-2222-4333-8444-666666666666', name: '在庫', state: 'IDLE' }]) {
  const fake = warehouseRunner({ pipelines, statements: sql => (/^SELECT timestamp, origin\.update_id, details FROM event_log\('[0-9a-f-]{36}'\) WHERE event_type = 'flow_progress' ORDER BY timestamp DESC LIMIT 500$/.test(sql) ? [RESPONSES.pending, { ...RESPONSES.succeeded, manifest: { schema: { columns: [{ name: 'timestamp' }, { name: 'update_id' }, { name: 'details' }] } }, result: { data_array: rows } }] : null) });
  const run = (command, args, execution) => {
    // 更新を起こす操作は一切発行しない（start-update / bundle run / bundle deploy / jobs run-now）。
    assert.ok(!/^(pipelines (start-update|update|reset|delete)|bundle (run|deploy|destroy)|jobs run-now)/.test(args.slice(0, 2).join(' ')), `更新コマンドを発行した: ${args.join(' ')}`);
    return fake.run(command, args, execution);
  };
  return { run, calls: fake.calls };
}

test('summarizeExpectations: 最新の update の行だけを対象に、details の flow_progress.data_quality.expectations を dataset×name で集計する', () => {
  const summary = summarizeExpectations({ columns: ['timestamp', 'update_id', 'details'], rows: [
    eventRow('2026-11-04T10:00:03Z', null, '{}'),
    eventRow('2026-11-04T10:00:02Z', 'upd-2', detail('silver.orders', [['valid_amount', 90, 10], ['has_id', 100, 0]])),
    eventRow('2026-11-04T10:00:01Z', 'upd-2', detail('silver.orders', [['valid_amount', 1, 1]])),
    eventRow('2026-11-04T10:00:01Z', 'upd-2', 'broken json'),
    eventRow('2026-11-04T10:00:00Z', 'upd-2', detail('bronze.raw', [['not_null', 5, 2]])),
    eventRow('2026-11-04T09:00:00Z', 'upd-1', detail('silver.orders', [['valid_amount', 0, 999]])),
  ] });
  assert.equal(summary.updateId, 'upd-2');
  assert.deepEqual(summary.expectations, [{ name: 'valid_amount', dataset: 'silver.orders', passed_records: 90, failed_records: 10 }, { name: 'has_id', dataset: 'silver.orders', passed_records: 100, failed_records: 0 }, { name: 'not_null', dataset: 'bronze.raw', passed_records: 5, failed_records: 2 }]);
  assert.equal(summary.unreadable, 1);
  assert.deepEqual(summarizeExpectations({ columns: [], rows: [] }), { updateId: null, expectations: [], unreadable: 0 });
});

test('expect run: 注入した run の event log から failed_records を合計し、--max-failed 以下で 0、超えれば 1、update が無ければ 2。更新コマンドは発行しない', async t => {
  const root = await fixture(t);
  const base = ['--profile', 'DEV', '--warehouse', 'wh-1'];
  const clean = expectRunner([eventRow('2026-11-04T10:00:00Z', 'upd-9', detail('silver.orders', [['valid_amount', 100, 0], ['has_id', 100, 0]]))]);
  const passed = await runExpectCommand(root, 'run', ['--pipeline', '売上集計', ...base], { run: clean.run, ...noSleep });
  assert.equal(passed.exitCode, 0, passed.text);
  assert.deepEqual([passed.report.pipeline.id, passed.report.pipeline.name, passed.report.updateId, passed.report.totalFailed, passed.report.totalPassed, passed.report.maxFailed, passed.report.status, passed.report.certifiesAcceptance], [PIPELINE_ID, '売上集計', 'upd-9', 0, 200, 0, 'pass', false]);
  assert.match(passed.report.note, /実環境でまだ確認していない/);
  assert.match(passed.text, /^expectations: 合格。update upd-9 の failed_records 合計 0（上限 0、expectations 2 件、passed_records 合計 200）。\n結果: work\/evidence\/expectations\/売上集計-\d{8}-\d{6}-\d{3}\.json/);
  assert.ok(existsSync(join(root, passed.text.match(/結果: (\S+?\.json)/)[1])));
  assert.deepEqual(clean.calls.map(call => call.args.slice(0, 2).join(' ')), ['pipelines list-pipelines', 'api post', 'api get']);
  assert.deepEqual(clean.calls[0].args, ['pipelines', 'list-pipelines', '--profile', 'DEV', '-o', 'json']);
  const body = JSON.parse(clean.calls[1].args[clean.calls[1].args.indexOf('--json') + 1]);
  assert.equal(body.statement, `SELECT timestamp, origin.update_id, details FROM event_log('${PIPELINE_ID}') WHERE event_type = 'flow_progress' ORDER BY timestamp DESC LIMIT 500`);
  assert.equal(body.warehouse_id, 'wh-1');
  for (const call of clean.calls) assert.equal(call.execution.env.DATABRICKS_TOKEN, undefined);

  // failed_records の合計 3: 既定（0）では 1、--max-failed 3 では 0、--max-failed 2 では 1。ID 指定なら list-pipelines を呼ばない。
  const dirty = () => expectRunner([eventRow('2026-11-04T10:00:00Z', 'upd-10', detail('silver.orders', [['valid_amount', 97, 3]])), eventRow('2026-11-04T09:00:00Z', 'upd-8', detail('silver.orders', [['valid_amount', 0, 100]]))]);
  const failed = await runExpectCommand(root, 'run', ['--pipeline', PIPELINE_ID.toUpperCase(), ...base, '--out', 'work/evidence/expectations/dirty.json'], { run: dirty().run, ...noSleep });
  assert.equal(failed.exitCode, 1);
  assert.deepEqual([failed.report.totalFailed, failed.report.updateId, failed.report.pipeline.id, failed.report.pipeline.name], [3, 'upd-10', PIPELINE_ID, null]);
  assert.match(failed.text, /不合格/);
  assert.ok(existsSync(join(root, 'work/evidence/expectations/dirty.json')));
  const byId = dirty();
  assert.equal((await runExpectCommand(root, 'run', ['--pipeline', PIPELINE_ID, ...base, '--max-failed', '3'], { run: byId.run, ...noSleep })).exitCode, 0);
  assert.ok(!byId.calls.some(call => call.args[0] === 'pipelines'), 'ID 指定なら list-pipelines を呼ばない');
  assert.equal((await runExpectCommand(root, 'run', ['--pipeline', PIPELINE_ID, ...base, '--max-failed', '2'], { run: dirty().run, ...noSleep })).exitCode, 1);

  // update が無い（行 0）・expectations が読めない・名前が無い・名前が重複・引数不足は例外（終了 2）。
  await assert.rejects(runExpectCommand(root, 'run', ['--pipeline', '売上集計', ...base], { run: expectRunner([]).run, ...noSleep }), /update がありません/);
  await assert.rejects(runExpectCommand(root, 'run', ['--pipeline', '売上集計', ...base], { run: expectRunner([eventRow('2026-11-04T10:00:00Z', 'upd-11', '{"flow_progress":{"status":"RUNNING"}}')]).run, ...noSleep }), /expectations の記録が読めません.*実環境でまだ確認していない/);
  await assert.rejects(runExpectCommand(root, 'run', ['--pipeline', '出荷', ...base], { run: expectRunner([]).run, ...noSleep }), /名前 出荷 の pipeline がありません/);
  await assert.rejects(runExpectCommand(root, 'run', ['--pipeline', '在庫', ...base], { run: expectRunner([]).run, ...noSleep }), /2 件あります。ID で指定/);
  const untouched = expectRunner([]);
  for (const args of [[], ['--pipeline', '売上集計'], ['--pipeline', '売上集計', '--profile', 'DEV'], ['--pipeline', '売上集計', '--warehouse', 'wh-1'], ['--pipeline', '売上集計', ...base, '--max-failed', '-1'], ['--pipeline', '売上集計', ...base, '--max-failed', 'x'], ['--pipeline', '売上集計', ...base, '--out', '../o.json'], ['--pipeline', '売上集計', ...base, '--other', 'x']]) {
    await assert.rejects(runExpectCommand(root, 'run', args, { run: untouched.run, ...noSleep }), undefined, args.join(' '));
  }
  assert.ok(!untouched.calls.some(call => call.args[0] === 'api'), '引数が揃わなければ statement を発行しない');
  await assert.rejects(runExpectCommand(root, 'status', [], { run: untouched.run }), /expect run/);
});
