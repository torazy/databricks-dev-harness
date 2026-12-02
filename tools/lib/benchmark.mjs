// ベンチマーク: 「## ベンチマーク」の表にある「正解の出し方」と「対象の出し方」を
// （表の置き場所は、新しい依頼はベンチマーク文書 docs/product/requirements/<機能名>-ベンチマーク.md を --spec で指定する。既存の案件のテスト仕様の節も読める）
// SQL warehouse で実行し、結果集合を比較して合格率を終了コードで返す（≥ --min-pass で 0、未満で 1、解析・接続・引数の失敗で 2）。
// --fixture DIR を付けると API を呼ばず <DIR>/<ID>.expected.csv と <DIR>/<ID>.actual.csv を比較する。
// Databricks の起動は databricks.mjs の作法（--profile 必須・資格情報の環境変数を子プロセスから除く・run の注入）に合わせる。
// 結果 JSON は証拠として書くが、合否の根拠は終了コードだけで、受入を証明しない（certifiesAcceptance: false）。
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import process from 'node:process';
import { cleanInline, commandResult, compactTimestamp, pathInside, timestamp, writeJson } from './shared.mjs';
import { profileEnvironment } from './databricks.mjs';
import { assertRelative, columnIndex, findTable, sections } from './test-spec.mjs';

export const BENCHMARK_COLUMNS = Object.freeze(['ID', '問い', '正解の出し方', '対象の出し方', '言い換え']);
const DEFAULT_SECTION = 'ベンチマーク';
const DEFAULT_MIN_PASS = 0.8;
const SIGNIFICANT_DIGITS = 4;
const SAMPLE = 5;
const MANUAL = '手動';
const STATEMENTS_PATH = '/api/2.0/sql/statements';
const POLL_INTERVAL_MS = 2_000;
const TOTAL_TIMEOUT_MS = 10 * 60_000;
const WAIT_TIMEOUT = '50s';
const PROFILE = /^[A-Za-z0-9_.-]{1,128}$/;
const WAREHOUSE = /^[A-Za-z0-9_-]{1,64}$/;
const STATEMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const TERMINAL_FAILURE = new Set(['FAILED', 'CANCELED', 'CLOSED']);

// 接続・CLI の失敗（問いの fail ではなく、コマンド全体の失敗 = 終了 2）。
export class BenchmarkConnectionError extends Error {}

// ---- CSV ------------------------------------------------------------------------

/** `,` 区切り・`"` の引用（引用内の `""` と改行）・CRLF・BOM を扱う。引用の無い空セルは null、`""` は空文字列。1 行目は見出し。 */
export function parseCsv(text) {
  const source = String(text).replace(/^﻿/, '');
  const records = []; let row = [], cell = '', quoted = false, wasQuoted = false, index = 0;
  const endCell = () => { row.push(wasQuoted ? cell : cell === '' ? null : cell); cell = ''; wasQuoted = false; };
  const endRow = () => { endCell(); if (!(row.length === 1 && row[0] === null)) records.push(row); row = []; };
  while (index < source.length) {
    const char = source[index];
    if (quoted) {
      if (char === '"') { if (source[index + 1] === '"') { cell += '"'; index += 2; continue; } quoted = false; index += 1; continue; }
      cell += char; index += 1; continue;
    }
    if (char === '"' && cell === '' && !wasQuoted) { quoted = true; wasQuoted = true; index += 1; continue; }
    if (char === ',') { endCell(); index += 1; continue; }
    if (char === '\r' && source[index + 1] === '\n') { endRow(); index += 2; continue; }
    if (char === '\n' || char === '\r') { endRow(); index += 1; continue; }
    cell += char; index += 1;
  }
  if (quoted) throw new Error('CSV の引用符が閉じていません。');
  if (cell !== '' || wasQuoted || row.length) endRow();
  const [header = [], ...rows] = records;
  return { columns: header.map(value => value ?? ''), rows };
}

// ---- 比較 ----------------------------------------------------------------------

function normalizeCell(value, digits) {
  if (value === null || value === undefined) return { kind: 'null', key: 'null' };
  if (typeof value === 'boolean') return { kind: 'string', key: `s:${String(value)}` };
  if (typeof value === 'number') return Number.isFinite(value) ? { kind: 'number', key: `n:${Number(value.toPrecision(digits))}` } : { kind: 'string', key: `s:${String(value)}` };
  const text = String(value).trim();
  if (NUMERIC.test(text)) { const number = Number(text); if (Number.isFinite(number)) return { kind: 'number', key: `n:${Number(number.toPrecision(digits))}` }; }
  return { kind: 'string', key: `s:${text}` };
}
const rowKey = (row, digits) => JSON.stringify(row.map(cell => normalizeCell(cell, digits).key));

/**
 * 結果集合の比較。expected / actual は { columns: string[], rows: any[][] }。
 * 行は多重集合（順不問）、列は位置で対応、列数が違えば fail、数値（数値に読める文字列を含む）は有効 4 桁に丸め、
 * 文字列は前後の空白を除き、null は null とだけ等しく、真偽値は文字列化して比べる。差分は先頭 5 行ずつ。
 */
export function compareResultSets(expected, actual, { significantDigits = SIGNIFICANT_DIGITS, sample = SAMPLE } = {}) {
  const expectedColumns = expected.columns.length, actualColumns = actual.columns.length;
  const base = { expectedColumns, actualColumns, expectedRows: expected.rows.length, actualRows: actual.rows.length, missing: [], unexpected: [], missingCount: 0, unexpectedCount: 0, reason: null };
  if (expectedColumns !== actualColumns) return { ...base, status: 'fail', reason: `列数が違います（正解 ${expectedColumns}、対象 ${actualColumns}）。` };
  const counts = new Map();
  for (const row of expected.rows) { const key = rowKey(row, significantDigits); counts.set(key, (counts.get(key) ?? 0) + 1); }
  const unexpected = [];
  for (const row of actual.rows) {
    const key = rowKey(row, significantDigits);
    const count = counts.get(key) ?? 0;
    if (count > 0) counts.set(key, count - 1); else unexpected.push(row);
  }
  const missing = [];
  for (const row of expected.rows) { const key = rowKey(row, significantDigits); const left = counts.get(key) ?? 0; if (left > 0) { missing.push(row); counts.set(key, left - 1); } }
  const status = missing.length || unexpected.length ? 'fail' : 'pass';
  return { ...base, status, missing: missing.slice(0, sample), unexpected: unexpected.slice(0, sample), missingCount: missing.length, unexpectedCount: unexpected.length,
    reason: status === 'pass' ? null : `正解にあって対象に無い行 ${missing.length}、対象にあって正解に無い行 ${unexpected.length}。` };
}

// ---- 仕様の表 ------------------------------------------------------------------

/** 仕様書の本文から「## <section>」の表を読み、問いの一覧を返す。列の不足・ID の重複は例外（終了 2）。 */
export function parseBenchmarkSpec(text, { section = DEFAULT_SECTION } = {}) {
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  const found = sections(lines).get(section);
  if (!found) throw new Error(`「## ${section}」の節がありません。`);
  const table = findTable(lines, found);
  if (!table) throw new Error(`「${section}」の表がありません。`);
  const problems = [];
  const at = columnIndex(table.header, BENCHMARK_COLUMNS, `「${section}」`, (code, message) => problems.push(`${code}: ${message}`));
  if (problems.length) throw new Error(problems.join(' '));
  const seen = new Set(), questions = [];
  for (const row of table.rows) {
    const value = column => row.cells[at[column]] ?? '';
    const id = value('ID');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) throw new Error(`${row.line} 行目: ID は英数字・_・-・. で書きます: ${id}`);
    if (seen.has(id)) throw new Error(`ID ${id} が重複しています（${row.line} 行目）。`);
    seen.add(id);
    questions.push({ id, question: value('問い'), expectedSource: value('正解の出し方'), actualSource: value('対象の出し方'), paraphrase: value('言い換え'), line: row.line });
  }
  if (!questions.length) throw new Error(`「${section}」の表に行がありません。`);
  return questions;
}

// 先頭の SQL コメント（-- 行と /* */）は飛ばして判定する。送る文はコメントを含めたまま。
const withoutLeadingComments = value => String(value).replace(/^(?:\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/))*\s*/, '');
const isSql = value => /^(select|with)\b/i.test(withoutLeadingComments(value));
const isManual = value => !value.trim() || value.trim() === MANUAL;
// 出し方は SELECT/WITH で始まる SQL か、案件内の .sql ファイルの path（外は拒否）。
async function resolveSource(root, value, label) {
  const text = value.trim();
  if (isSql(text)) return { sql: text, from: 'inline' };
  if (/\.sql$/i.test(text)) {
    const relative = assertRelative(text.replace(/^\.\//, ''), label);
    const sql = (await readFile(pathInside(root, relative, label), 'utf8')).replace(/^﻿/, '').trim();
    if (!isSql(sql)) throw new Error(`${label} の ${relative} は SELECT/WITH で始まる SQL ではありません。`);
    return { sql, from: relative };
  }
  throw new Error(`${label} は SELECT/WITH で始まる SQL か案件内の .sql ファイルの path で書きます: ${cleanInline(text).slice(0, 80)}`);
}

// ---- Statement Execution API -----------------------------------------------------

const executable = () => cleanInline(process.env.HARNESS_DATABRICKS_COMMAND, 'databricks');
function validateProfile(profile) {
  if (!profile) throw new Error('--profile を指定してください。ハーネスは Databricks の profile を自動で選びません。');
  if (!PROFILE.test(profile)) throw new Error('--profile の形が不正です。');
  return profile;
}
function validateWarehouse(warehouse) {
  if (!warehouse) throw new Error('--warehouse（SQL warehouse の ID）を指定してください。');
  if (!WAREHOUSE.test(warehouse)) throw new Error('--warehouse の形が不正です。');
  return warehouse;
}
function parseJsonOutput(result, label) {
  if (!result.ok) throw new BenchmarkConnectionError(`${label} が失敗しました（exit ${result.status ?? 'unavailable'}）。CLI を手元で確かめてください。資格情報を含む出力は記録しません。`);
  try { return JSON.parse(result.stdout); } catch { throw new BenchmarkConnectionError(`${label} の応答が JSON ではありません。`); }
}
const defaultSleep = ms => new Promise(done => setTimeout(done, ms));

/**
 * Statement Execution API で SQL を 1 つ実行し { columns, rows } を返す（expectations.mjs も使う。重複実装しない）。
 * 応答の形（status.state / manifest.schema.columns / result.data_array / 複数 chunk の next_chunk_index）は
 * 公式文書で未確認。canaryで確かめるまで「未確認」として扱う。
 * CLI の失敗・JSON でない応答は BenchmarkConnectionError、FAILED/CANCELED/CLOSED は Error（問いの fail）。
 */
export async function executeStatement({ sql, profile, warehouse, root, run = commandResult, sleep = defaultSleep, now = Date.now, pollIntervalMs = POLL_INTERVAL_MS, deadline = null }) {
  const command = executable();
  const execution = { cwd: root, env: profileEnvironment(), timeout: 120_000 };
  const body = JSON.stringify({ warehouse_id: warehouse, statement: sql, wait_timeout: WAIT_TIMEOUT, on_wait_timeout: 'CONTINUE', disposition: 'INLINE', format: 'JSON_ARRAY' });
  let payload = parseJsonOutput(run(command, ['api', 'post', STATEMENTS_PATH, '--profile', profile, '--json', body], execution), 'databricks api post sql/statements');
  const statementId = String(payload?.statement_id ?? '');
  for (;;) {
    const state = payload?.status?.state;
    if (state === 'SUCCEEDED') break;
    if (TERMINAL_FAILURE.has(state)) throw new Error(`statement が ${state} で終わりました: ${cleanInline(payload?.status?.error?.message ?? '理由の記録なし').slice(0, 300)}`);
    if (state !== 'PENDING' && state !== 'RUNNING') throw new BenchmarkConnectionError(`statement の状態を読めません: ${cleanInline(String(state))}`);
    if (!STATEMENT_ID.test(statementId)) throw new BenchmarkConnectionError('statement_id が応答にありません。');
    if (deadline !== null && now() >= deadline) throw new BenchmarkConnectionError(`statement の完了待ちが全体の上限（${TOTAL_TIMEOUT_MS / 60_000} 分）を超えました。`);
    await sleep(pollIntervalMs);
    payload = parseJsonOutput(run(command, ['api', 'get', `${STATEMENTS_PATH}/${statementId}`, '--profile', profile], execution), 'databricks api get sql/statements');
  }
  const columns = Array.isArray(payload?.manifest?.schema?.columns) ? payload.manifest.schema.columns.map(column => String(column?.name ?? '')) : null;
  if (!columns) throw new BenchmarkConnectionError('応答に manifest.schema.columns がありません。');
  const rows = [];
  let chunk = payload.result;
  for (;;) {
    if (!Array.isArray(chunk?.data_array)) throw new BenchmarkConnectionError('応答に result.data_array がありません。');
    for (const row of chunk.data_array) { if (!Array.isArray(row)) throw new BenchmarkConnectionError('data_array の行が配列ではありません。'); rows.push(row); }
    // 複数 chunk（INLINE でも大きい結果は分かれる）は next_chunk_index を辿る。形は未確認。
    if (!Number.isInteger(chunk.next_chunk_index)) break;
    chunk = parseJsonOutput(run(command, ['api', 'get', `${STATEMENTS_PATH}/${statementId}/result/chunks/${chunk.next_chunk_index}`, '--profile', profile], execution), 'databricks api get sql/statements result chunk');
  }
  return { columns, rows };
}

// ---- run -------------------------------------------------------------------------

const USAGE = 'benchmark run --spec PATH [--section ベンチマーク] --profile P --warehouse W [--min-pass 0.8] [--out PATH] [--fixture DIR]';
const VALUED = ['--spec', '--section', '--profile', '--warehouse', '--min-pass', '--out', '--fixture'];
function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (Object.hasOwn(options, key)) throw new Error(`${key} が重複しています。使い方: ${USAGE}`);
    if (!VALUED.includes(key) || args[index + 1] === undefined || args[index + 1] === '') throw new Error(`使い方: ${USAGE}`);
    options[key] = args[index + 1]; index += 1;
  }
  if (!options['--spec']) throw new Error(`使い方: ${USAGE}`);
  return options;
}
function parseMinPass(value) {
  if (value === undefined) return DEFAULT_MIN_PASS;
  const number = Number(value);
  if (!(typeof value === 'string' && value.trim() && Number.isFinite(number) && number >= 0 && number <= 1)) throw new Error('--min-pass は 0〜1 の数です。');
  return number;
}
async function readFixtureCsv(root, directory, id, kind) {
  const relative = `${directory}/${id}.${kind}.csv`;
  let text;
  try { text = await readFile(pathInside(root, relative, '--fixture'), 'utf8'); }
  catch (error) { throw new Error(`fixture ${relative} を読めません: ${error.code ?? error.message}`); }
  return parseCsv(text);
}

export async function runBenchmark(root, { spec: specPath, section = DEFAULT_SECTION, profile, warehouse, minPass = DEFAULT_MIN_PASS, out, fixture } = {}, dependencies = {}) {
  const specRelative = assertRelative(specPath, '--spec');
  let text;
  try { text = await readFile(pathInside(root, specRelative, '--spec'), 'utf8'); }
  catch (error) { throw new Error(`仕様書 ${specRelative} を読めません: ${error.code ?? error.message}`); }
  const questions = parseBenchmarkSpec(text, { section });
  // 書込み先は実行の前に確かめる（実行してから引数の誤りで止まらないように）。
  const outPath = out ? assertRelative(out, '--out') : `work/evidence/benchmark/${basename(specRelative).replace(/\.md$/i, '')}-${compactTimestamp()}.json`;
  pathInside(root, outPath, '--out');
  const fixtureDirectory = fixture === undefined ? null : assertRelative(fixture.replace(/^\.\//, ''), '--fixture');
  if (fixtureDirectory === null) { validateProfile(profile); validateWarehouse(warehouse); }
  // 出し方の解析は fixture の有無に関わらず行う（.sql の読取と案件外 path の拒否をここで確かめる）。
  const prepared = [];
  for (const question of questions) {
    if (isManual(question.actualSource)) { prepared.push({ ...question, manual: true }); continue; }
    if (isManual(question.expectedSource)) throw new Error(`${question.id}: 対象の出し方があるのに正解の出し方が空です（${question.line} 行目）。`);
    prepared.push({ ...question, manual: false, expected: await resolveSource(root, question.expectedSource, `${question.id} の正解の出し方`), actual: await resolveSource(root, question.actualSource, `${question.id} の対象の出し方`) });
  }
  const automatic = prepared.filter(question => !question.manual);
  if (!automatic.length) throw new Error('対象の出し方が書かれた問いが 1 つもありません（全部が手動）。機械で比べるものがありません。');
  const run = dependencies.run ?? commandResult, sleep = dependencies.sleep ?? defaultSleep, now = dependencies.now ?? Date.now;
  const deadline = now() + (dependencies.totalTimeoutMs ?? TOTAL_TIMEOUT_MS);
  const results = [];
  for (const question of prepared) {
    const entry = { id: question.id, question: question.question, status: 'manual', expectedRows: null, actualRows: null, missing: [], unexpected: [], reason: null };
    if (question.manual) { entry.reason = '対象の出し方が無いので手動で確かめる。'; results.push(entry); continue; }
    let expected, actual;
    if (fixtureDirectory !== null) {
      // fixture の欠け・壊れた CSV は入力の誤り（終了 2）。問いの fail にはしない。
      expected = await readFixtureCsv(root, fixtureDirectory, question.id, 'expected');
      actual = await readFixtureCsv(root, fixtureDirectory, question.id, 'actual');
    } else {
      try {
        const shared = { profile, warehouse, root, run, sleep, now, deadline, pollIntervalMs: dependencies.pollIntervalMs };
        expected = await executeStatement({ ...shared, sql: question.expected.sql });
        actual = await executeStatement({ ...shared, sql: question.actual.sql });
      } catch (error) {
        // statement の FAILED/CANCELED/CLOSED はその問いの fail。CLI・応答の形の失敗は全体の失敗（終了 2）。
        if (error instanceof BenchmarkConnectionError) throw error;
        results.push({ ...entry, status: 'fail', reason: error.message }); continue;
      }
    }
    const comparison = compareResultSets(expected, actual);
    results.push({ ...entry, status: comparison.status, expectedRows: comparison.expectedRows, actualRows: comparison.actualRows, missing: comparison.missing, unexpected: comparison.unexpected, missingCount: comparison.missingCount, unexpectedCount: comparison.unexpectedCount, reason: comparison.reason });
  }
  const manual = results.filter(result => result.status === 'manual').length;
  const passed = results.filter(result => result.status === 'pass').length;
  const failed = results.filter(result => result.status === 'fail').length;
  const passRate = Number((passed / automatic.length).toFixed(4));
  const report = { schemaVersion: 1, spec: specRelative, section, minPass, total: results.length, manual, passed, failed, passRate, mode: fixtureDirectory === null ? 'warehouse' : 'fixture', ...(fixtureDirectory === null ? {} : { fixture: fixtureDirectory }), results, certifiesAcceptance: false, generatedAt: timestamp() };
  await writeJson(pathInside(root, outPath, '--out'), report);
  const exitCode = passRate >= minPass ? 0 : 1;
  const summary = [`ベンチマーク: ${exitCode === 0 ? '合格' : '不合格'}。pass ${passed} / fail ${failed}（自動 ${automatic.length} 件、合格率 ${passRate}、基準 ${minPass}、手動 ${manual} 件、${report.mode}）。`,
    `結果: ${outPath}（受入の証明ではない）。`].join('\n');
  return { report, text: summary, exitCode, out: outPath };
}

/** tools/harness.mjs の benchmark 分岐。読取・書込みは repo 内に限る。引数・解析・接続の失敗は例外（呼び出し側で終了 2）。 */
export async function runBenchmarkCommand(root, subcommand, rest = [], dependencies = {}) {
  if (subcommand !== 'run') throw new Error(`benchmark run を指定してください。使い方: ${USAGE}`);
  const o = parseArguments(rest);
  const { report, text, exitCode } = await runBenchmark(root, { spec: o['--spec'], section: o['--section'] ?? DEFAULT_SECTION, profile: o['--profile'], warehouse: o['--warehouse'], minPass: parseMinPass(o['--min-pass']), out: o['--out'], fixture: o['--fixture'] }, dependencies);
  return { report, text, exitCode };
}
