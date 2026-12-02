// Lakeflow（DLT）expectations の検査: pipeline の event log から最新の update の
// data_quality.expectations を読み、failed_records の合計が --max-failed 以下なら 0、超えれば 1、
// update が無い・読めない・引数不足なら 2 を返す。読むだけで、pipeline の更新（start-update / bundle run）は発行しない。
// event log の列名と details の置き場（details:flow_progress.data_quality.expectations[]）は公式文書で未確認。
// canaryで確認するまで、結果 JSON の note にもその旨を書く。
import process from 'node:process';
import { cleanInline, commandResult, compactTimestamp, pathInside, slugify, timestamp, writeJson } from './shared.mjs';
import { profileEnvironment } from './databricks.mjs';
import { assertRelative } from './test-spec.mjs';
import { BenchmarkConnectionError, executeStatement } from './benchmark.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROFILE = /^[A-Za-z0-9_.-]{1,128}$/;
const WAREHOUSE = /^[A-Za-z0-9_-]{1,64}$/;
const NOTE = '列名（timestamp / origin.update_id / details:flow_progress.data_quality.expectations[]）は Databricks の実環境でまだ確認していない。';
const USAGE = 'expect run --pipeline 名前またはID --profile P --warehouse W [--max-failed 0] [--out PATH]';
const VALUED = ['--pipeline', '--profile', '--warehouse', '--max-failed', '--out'];

function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (Object.hasOwn(options, key)) throw new Error(`${key} が重複しています。使い方: ${USAGE}`);
    if (!VALUED.includes(key) || args[index + 1] === undefined || args[index + 1] === '') throw new Error(`使い方: ${USAGE}`);
    options[key] = args[index + 1]; index += 1;
  }
  for (const key of ['--pipeline', '--profile', '--warehouse']) if (!options[key]) throw new Error(`${key} を指定してください。使い方: ${USAGE}`);
  if (!PROFILE.test(options['--profile'])) throw new Error('--profile の形が不正です。');
  if (!WAREHOUSE.test(options['--warehouse'])) throw new Error('--warehouse の形が不正です。');
  return options;
}
function parseMaxFailed(value) {
  if (value === undefined) return 0;
  if (!/^\d{1,12}$/.test(String(value))) throw new Error('--max-failed は 0 以上の整数です。');
  return Number(value);
}
function parseJsonOutput(result, label) {
  if (!result.ok) throw new BenchmarkConnectionError(`${label} が失敗しました（exit ${result.status ?? 'unavailable'}）。CLI を手元で確かめてください。資格情報を含む出力は記録しません。`);
  try { return JSON.parse(result.stdout); } catch { throw new BenchmarkConnectionError(`${label} の応答が JSON ではありません。`); }
}

/** 名前か ID を pipeline ID に解決する。名前は list-pipelines の name の完全一致で 1 件だけを受け付ける。 */
export function resolvePipeline(input, { profile, root, run = commandResult }) {
  const value = cleanInline(input);
  if (!value || value.length > 256) throw new Error('--pipeline は pipeline の名前か ID です。');
  if (UUID.test(value)) return { id: value.toLowerCase(), name: null };
  const command = cleanInline(process.env.HARNESS_DATABRICKS_COMMAND, 'databricks');
  const payload = parseJsonOutput(run(command, ['pipelines', 'list-pipelines', '--profile', profile, '-o', 'json'], { cwd: root, env: profileEnvironment(), timeout: 120_000 }), 'databricks pipelines list-pipelines');
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.statuses) ? payload.statuses : null;
  if (!list) throw new BenchmarkConnectionError('list-pipelines の応答が一覧ではありません。');
  const matches = list.filter(item => item && item.name === value);
  if (matches.length !== 1) throw new Error(matches.length ? `名前 ${value} の pipeline が ${matches.length} 件あります。ID で指定してください。` : `名前 ${value} の pipeline がありません。`);
  const id = String(matches[0].pipeline_id ?? '');
  if (!UUID.test(id)) throw new BenchmarkConnectionError(`pipeline ${value} の ID を読めません。`);
  return { id: id.toLowerCase(), name: value };
}

const eventLogSql = id => `SELECT timestamp, origin.update_id, details FROM event_log('${id}') WHERE event_type = 'flow_progress' ORDER BY timestamp DESC LIMIT 500`;
function columnAt(columns, name, fallback) { const index = columns.findIndex(column => column === name || column.endsWith(`.${name}`)); return index >= 0 ? index : fallback; }

/** event log の行から最新の update の expectations を集計する（単独で試験できる形）。 */
export function summarizeExpectations({ columns, rows }) {
  const updateAt = columnAt(columns, 'update_id', 1), detailsAt = columnAt(columns, 'details', 2);
  const latest = rows.find(row => row[updateAt] !== null && row[updateAt] !== undefined && String(row[updateAt]).trim() !== '');
  if (!latest) return { updateId: null, expectations: [], unreadable: 0 };
  const updateId = String(latest[updateAt]);
  const byKey = new Map(); let unreadable = 0;
  for (const row of rows.filter(row => String(row[updateAt] ?? '') === updateId)) {
    let details = row[detailsAt];
    if (typeof details === 'string') { try { details = JSON.parse(details); } catch { unreadable += 1; continue; } }
    const list = details?.flow_progress?.data_quality?.expectations;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const key = `${item.dataset ?? ''}\u0000${item.name ?? ''}`;
      // 同じ expectation が同じ update で複数回出る場合（flow ごと・再試行）は、最新（DESC の先頭）だけを採る。形は未確認。
      if (byKey.has(key)) continue;
      byKey.set(key, { name: String(item.name ?? ''), dataset: String(item.dataset ?? ''), passed_records: Number(item.passed_records ?? 0) || 0, failed_records: Number(item.failed_records ?? 0) || 0 });
    }
  }
  return { updateId, expectations: [...byKey.values()], unreadable };
}

export async function runExpectations(root, { pipeline, profile, warehouse, maxFailed = 0, out } = {}, dependencies = {}) {
  const run = dependencies.run ?? commandResult;
  if (out !== undefined) pathInside(root, assertRelative(out, '--out'), '--out');
  const resolved = resolvePipeline(pipeline, { profile, root, run });
  const sql = eventLogSql(resolved.id);
  const now = dependencies.now ?? Date.now;
  const result = await executeStatement({ sql, profile, warehouse, root, run, sleep: dependencies.sleep, now, pollIntervalMs: dependencies.pollIntervalMs, deadline: now() + (dependencies.totalTimeoutMs ?? 10 * 60_000) });
  const summary = summarizeExpectations(result);
  if (!summary.updateId) throw new Error(`pipeline ${resolved.name ?? resolved.id} の event log に flow_progress の update がありません。`);
  if (!summary.expectations.length) throw new Error(`pipeline ${resolved.name ?? resolved.id} の最新の update ${summary.updateId} に expectations の記録が読めません（読めなかった details ${summary.unreadable} 件）。${NOTE}`);
  const totalFailed = summary.expectations.reduce((sum, item) => sum + item.failed_records, 0);
  const totalPassed = summary.expectations.reduce((sum, item) => sum + item.passed_records, 0);
  const status = totalFailed <= maxFailed ? 'pass' : 'fail';
  const outPath = out ? assertRelative(out, '--out') : `work/evidence/expectations/${slugify(resolved.name ?? resolved.id)}-${compactTimestamp()}.json`;
  const report = { schemaVersion: 1, pipeline: { input: cleanInline(pipeline), id: resolved.id, name: resolved.name }, updateId: summary.updateId, maxFailed, totalFailed, totalPassed, expectations: summary.expectations, unreadableDetails: summary.unreadable, status, sql, note: NOTE, certifiesAcceptance: false, generatedAt: timestamp() };
  await writeJson(pathInside(root, outPath, '--out'), report);
  const exitCode = status === 'pass' ? 0 : 1;
  const text = [`expectations: ${exitCode === 0 ? '合格' : '不合格'}。update ${summary.updateId} の failed_records 合計 ${totalFailed}（上限 ${maxFailed}、expectations ${summary.expectations.length} 件、passed_records 合計 ${totalPassed}）。`,
    `結果: ${outPath}（受入の証明ではない。${NOTE}）`].join('\n');
  return { report, text, exitCode, out: outPath };
}

/** tools/harness.mjs の expect 分岐。引数・解決・接続の失敗は例外（呼び出し側で終了 2）。pipeline の更新は発行しない。 */
export async function runExpectCommand(root, subcommand, rest = [], dependencies = {}) {
  if (subcommand !== 'run') throw new Error(`expect run を指定してください。使い方: ${USAGE}`);
  const o = parseArguments(rest);
  const { report, text, exitCode } = await runExpectations(root, { pipeline: o['--pipeline'], profile: o['--profile'], warehouse: o['--warehouse'], maxFailed: parseMaxFailed(o['--max-failed']), out: o['--out'] }, dependencies);
  return { report, text, exitCode };
}
