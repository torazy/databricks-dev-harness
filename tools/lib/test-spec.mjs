// テスト仕様書（docs/product/tests/<機能名>-テスト仕様.md）を正本として読み書きする道具。
// 読取は delivery-assurance.mjs の reader（repo 相対 path・サイズ上限・symlink 拒否）を再利用し、
// 書込みは shared.mjs の pathInside と原子的な書込みで行う。品質契約の shape・診断は変えず、import して使うだけ。
// どの出力も参考記録（mode: advisory）で、実行の事実や業務受入を証明しない（certifiesAcceptance: false）。
import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, posix } from 'node:path';
import { reader, digest, checkDelivery } from './delivery-assurance.mjs';
import { assertAcceptanceId } from './acceptance.mjs';
import { readRequirementAcceptance } from './requirement-acceptance.mjs';
import { documentFormat } from './document-format.mjs';
import { atomicWrite, writeJson, pathInside, parseFrontmatter, timestamp } from './shared.mjs';
import { OWNED_FILES } from './distribution.mjs';

export const LAYER_LEVELS = Object.freeze({ 1: 'contract', 2: 'unit', 3: 'integration', 4: 'integration', 5: 'e2e' });
export const LEVELS = Object.freeze(['unit', 'contract', 'integration', 'e2e', 'evaluation', 'recovery']);
export const ENVIRONMENTS = Object.freeze(['local', 'dev', 'prod']);
export const TEST_COLUMNS = Object.freeze(['テストID', '層', '対象ID', '環境', '前提', '手順', '期待する結果', '自動化', '状態']);
export const LAYER_COLUMNS = Object.freeze(['層', '確かめること', '適用', '理由']);
export const RESULT_STATUSES = Object.freeze(['pass', 'fail', 'not-run', 'blocked']);
export const TEST_EXTENSIONS = Object.freeze(['.mjs', '.js', '.ts', '.tsx', '.py', '.sql']);
const APPLIED = ['適用する', '適用しない', 'しない', '未確定'];
const CASE_STATUSES = ['未作成', '作成済み'];
const SKIP_DIRECTORIES = new Set(['fixtures', 'helpers', 'node_modules']);
const SPEC_DIRECTORY = 'docs/product/tests';
const SPEC_SUFFIX = '-テスト仕様.md';
const SIZES = { '小': '小', '中': '中', '大': '大', small: '小', medium: '中', large: '大' };
const MANUAL = '手動';
const UNDECIDED = '未確定';
const TREE_LIMIT = { depth: 24, files: 20000 };
const MAX_FILES = 4096;
// ハーネスが案件へ配布する自身のテスト（tests/…）。案件のテストではないので、網羅の (d) と逆起こしでは既定で除く。
const HARNESS_TESTS = new Set([...OWNED_FILES].filter(path => path.startsWith('tests/')));
function withoutHarnessTests(files, includeHarnessTests) {
  if (includeHarnessTests) return { files, excludedHarnessTests: 0 };
  const kept = files.filter(path => !HARNESS_TESTS.has(path));
  return { files: kept, excludedHarnessTests: files.length - kept.length };
}

// ---- path と読取の補助 --------------------------------------------------------

// reader と同じ約束の repo 相対 path。フォルダーや書込み先の検査に使う。
export function assertRelative(value, label = 'path') {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || value.includes('\\') || value.includes(':') || value.startsWith('/') || /[\x00-\x1f]/.test(value)
    || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`${label} は repo 相対 path で指定してください（絶対 path・..・\\ は使えません）: ${value}`);
  }
  return value.replace(/\/+$/, '');
}
async function fileExists(root, relativePath) {
  try { return (await lstat(pathInside(root, relativePath))).isFile(); } catch { return false; }
}
async function readText(read, path) { return (await read(path)).toString('utf8'); }
async function walkFiles(root, directory, { extensions, skip = SKIP_DIRECTORIES, label = 'directory' }, found = [], depth = 0) {
  if (depth > TREE_LIMIT.depth || found.length > TREE_LIMIT.files) throw new Error(`${directory} の階層またはファイルの数が多すぎます。対象のフォルダーを絞ってください。`);
  let entries;
  try { entries = await readdir(pathInside(root, directory, label), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return found; throw error; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) { if (!skip.has(entry.name)) await walkFiles(root, path, { extensions, skip, label }, found, depth + 1); }
    else if (entry.isFile() && extensions.some(extension => entry.name.toLowerCase().endsWith(extension))) found.push(path);
  }
  return found;
}
const today = () => timestamp().slice(0, 10);
const normalizePath = value => value.replace(/^\.\//, '').replace(/::.*$/, '');
export function featureName(specPath) {
  const name = basename(String(specPath));
  return name.endsWith(SPEC_SUFFIX) ? name.slice(0, -SPEC_SUFFIX.length) : name.replace(/\.md$/i, '');
}
const cell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

// ---- Markdown の表の読取 ----------------------------------------------------
// benchmark.mjsが「## ベンチマーク」の表を読むために export する。挙動はこのファイルの中と同じ。

export function splitRow(line) {
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = []; let current = '';
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '\\' && body[index + 1] === '|') { current += '|'; index += 1; }
    else if (char === '|') { cells.push(current.trim()); current = ''; }
    else current += char;
  }
  cells.push(current.trim());
  return cells;
}
export const isSeparator = line => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
export function sections(lines) {
  const found = new Map(); let fence = null, current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) { if (opening && opening[1][0] === fence[0] && opening[1].length >= fence.length) fence = null; continue; }
    if (opening) { fence = opening[1]; continue; }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!heading) continue;
    if (current) current.end = index;
    current = heading[1].length === 2 ? { title: heading[2].trim(), start: index + 1, end: lines.length } : null;
    if (current) found.set(current.title, current);
  }
  return found;
}
export function findTable(lines, section) {
  for (let index = section.start; index < section.end; index += 1) {
    if (!lines[index].trim().startsWith('|') || !isSeparator(lines[index + 1] ?? '')) continue;
    const header = splitRow(lines[index]), rows = [];
    for (let cursor = index + 2; cursor < section.end && lines[cursor].trim().startsWith('|'); cursor += 1) rows.push({ cells: splitRow(lines[cursor]), line: cursor + 1 });
    return { header, rows, line: index + 1 };
  }
  return null;
}
export function columnIndex(header, expected, label, add) {
  const missing = expected.filter(column => !header.includes(column));
  if (missing.length) add('MISSING_COLUMN', `${label}の表に列がありません: ${missing.join('、')}`);
  else if (expected.some((column, index) => header[index] !== column)) add('COLUMN_ORDER', `${label}の表の列の並びが違います。正しい順: ${expected.join(' | ')}`);
  return Object.fromEntries(expected.map(column => [column, header.indexOf(column)]));
}
function validId(id) { try { assertAcceptanceId(id); return true; } catch { return false; } }
export function automationPaths(value) {
  if (!value || value === MANUAL) return [];
  return [...new Set(value.split(/[\s,、]+/).map(normalizePath).filter(token => token && !token.startsWith('-') && (token.includes('/') || TEST_EXTENSIONS.some(extension => token.toLowerCase().endsWith(extension)))))];
}

// 仕様書の本文を読み、構造の指摘（problems）と一緒に返す。ファイルの読取や要件定義との照合はしない。
export function parseTestSpec(text, path = '') {
  const problems = []; const add = (code, message, extra = {}) => problems.push({ code, message, ...extra });
  // PowerShell の Out-File / Set-Content は UTF-8 BOM を付けることがある。frontmatter と表の解析はどちらも BOM を取った文字列で行う。
  const source = String(text).replace(/^﻿/, '');
  const frontmatter = parseFrontmatter(source);
  const lines = source.split(/\r?\n/);
  const found = sections(lines);
  const layers = [];
  const layerSection = found.get('対象と層');
  if (!layerSection) add('MISSING_SECTION', '「## 対象と層」の節がありません。');
  else {
    const table = findTable(lines, layerSection);
    if (!table) add('MISSING_TABLE', '「対象と層」の表がありません。');
    else {
      const at = columnIndex(table.header, LAYER_COLUMNS, '「対象と層」', add);
      for (const row of table.rows) {
        const value = column => at[column] >= 0 ? row.cells[at[column]] ?? '' : '';
        const layer = Number(value('層'));
        if (!(layer >= 1 && layer <= 5 && Number.isInteger(layer))) { add('INVALID_LAYER', `「対象と層」${row.line} 行目: 層は 1〜5 で書きます: ${value('層')}`, { line: row.line }); continue; }
        const applied = value('適用');
        if (at['適用'] >= 0 && !APPLIED.includes(applied)) add('INVALID_APPLIED', `「対象と層」${row.line} 行目: 適用は 適用する／しない／未確定 で書きます: ${applied}`, { line: row.line });
        layers.push({ layer, what: value('確かめること'), applied: applied === '適用しない' ? 'しない' : applied, reason: value('理由'), line: row.line });
      }
    }
  }
  const cases = [];
  const caseSection = found.get('テスト一覧');
  if (!caseSection) add('MISSING_SECTION', '「## テスト一覧」の節がありません。');
  else {
    const table = findTable(lines, caseSection);
    if (!table) add('MISSING_TABLE', '「テスト一覧」の表がありません。');
    else {
      const at = columnIndex(table.header, TEST_COLUMNS, '「テスト一覧」', add);
      const seen = new Map();
      for (const row of table.rows) {
        const has = column => at[column] >= 0;
        const value = column => has(column) ? row.cells[at[column]] ?? '' : '';
        const id = value('テストID');
        if (has('テストID') && (!/^TC-/.test(id) || !validId(id))) { add('INVALID_TEST_ID', `${row.line} 行目: テストID は TC-NN の形で書きます: ${id}`, { line: row.line }); continue; }
        if (seen.has(id)) add('DUPLICATE_TEST_ID', `${id} が重複しています（${seen.get(id)} 行目と ${row.line} 行目）。`, { id, line: row.line });
        seen.set(id, row.line);
        const layerMatch = value('層').match(/^(\S+)(?:\s+(\S+))?\s*$/);
        const layer = Number(layerMatch?.[1]);
        let level = null;
        if (has('層')) {
          if (!layerMatch || !(Number.isInteger(layer) && layer >= 1 && layer <= 5)) add('INVALID_LAYER', `${id}: 層は 1〜5（任意で level を添える）で書きます: ${value('層')}`, { id, line: row.line });
          else if (layerMatch[2] && !LEVELS.includes(layerMatch[2])) add('INVALID_LEVEL', `${id}: level は ${LEVELS.join(' / ')} のどれかです: ${layerMatch[2]}`, { id, line: row.line });
          else level = layerMatch[2] ?? LAYER_LEVELS[layer];
        }
        const targets = [];
        for (const token of value('対象ID').split(/[,、]/).map(item => item.trim()).filter(item => item && item !== UNDECIDED && item !== '-')) {
          if (validId(token)) targets.push(token); else add('INVALID_TARGET_ID', `${id}: 対象ID の形が不正です: ${token}`, { id, line: row.line });
        }
        const environment = value('環境');
        if (has('環境') && !ENVIRONMENTS.includes(environment)) add('INVALID_ENVIRONMENT', `${id}: 環境は ${ENVIRONMENTS.join(' / ')} のどれかです: ${environment}`, { id, line: row.line });
        for (const column of ['前提', '期待する結果', '自動化']) if (has(column) && !value(column)) add('EMPTY_CELL', `${id}: ${column} が空です。`, { id, line: row.line });
        const steps = value('手順').split('→').map(step => step.trim()).filter(Boolean);
        if (has('手順') && !steps.length) add('EMPTY_STEPS', `${id}: 手順が空です。「→」区切りで書きます。`, { id, line: row.line });
        const status = value('状態');
        if (has('状態') && !CASE_STATUSES.includes(status)) add('INVALID_STATUS', `${id}: 状態は ${CASE_STATUSES.join(' / ')} のどちらかです: ${status}`, { id, line: row.line });
        const automation = value('自動化');
        cases.push({ id, layer: Number.isInteger(layer) ? layer : null, level, targets, acceptance: targets.filter(target => target.startsWith('AC-')), environment, preconditions: value('前提'), steps, expected: value('期待する結果'), automation, automationPaths: automationPaths(automation), status, line: row.line });
      }
    }
  }
  return { path, feature: featureName(path), frontmatter, layers, cases, problems };
}

// ---- 形 3 の要求ごとのテスト仕様の範囲 ------------------------------------------

const REQUIREMENT_SET = 'docs/product/requirements';
/**
 * 要求ごとのテスト仕様（docs/product/tests/REQ-NN-<題>-テスト仕様.md）なら、要求の属するまとまりと、そのまとまりに属する要求のテスト仕様の組を返す。
 * 形 2 の機能ごとの仕様書（名前の末尾と front matter の requirement で結ぶ物）なら null。
 * 「属する」は審判と同じ規則（ファイル名の ID の要求の文書の まとまり が、まとまりの文書の題と同じ）。別のまとまりの仕様書は組に入れない。
 * まとまりが決まらない（要求の文書が無い・まとまりの欄が無いか知らないまとまり・ファイル名の ID と id が違う）時は例外。
 * @returns {Promise<null|{ id: string, unit: string, specs: string[], requirements: string[], acceptance: Record<string, string[]>, known: Set<string> }>}
 *   specs はまとまりの要求のテスト仕様（パスの順）、requirements はまとまりの要求の文書の要求、acceptance は要求 → その要求の受入条件、
 *   known は正本の組のまとまりの受入条件の全部（対象ID の照合用）
 */
async function requirementSpecScope(root, specPath, text) {
  const { designSource, readDesignSources, unitRequirementTestSpecs } = await import('./design-documents.mjs');
  const source = designSource(specPath, text);
  if (source?.role !== 'test') return null;
  const { parseRequirementSet, readRequirementSources } = await import('./requirements-model.mjs');
  let model, testSpecs;
  try {
    model = parseRequirementSet(await readRequirementSources(pathInside(root, REQUIREMENT_SET, 'requirement')));
    ({ testSpecs } = await readDesignSources(root));
  } catch (error) { throw new Error(`要求ごとのテスト仕様 ${specPath} の要件の正本の組（${REQUIREMENT_SET}）を読めません: ${error.message}`); }
  const unit = model.units.find(entry => unitRequirementTestSpecs(model, entry.name, testSpecs).some(spec => spec.path === specPath));
  if (!unit) throw new Error(`要求ごとのテスト仕様 ${specPath} の要求の属するまとまりが決まりません（ファイル名の ID と front matter の id が違う・要求の文書が無い・要求の文書の まとまり の欄が無いか知らないまとまり）。requirements check で直してください。`);
  const requirements = model.documents.filter(document => document.fieldLines && document.owner === unit.name && /^REQ-\d+$/.test(document.id ?? '') && model.definitions[document.id]?.document === document.path)
    .map(document => document.id);
  const acceptanceOf = id => [...new Set((model.incoming[id] ?? []).filter(entry => entry.id.startsWith('AC-') && entry.column === '要求').map(entry => entry.id))];
  const known = new Set(Object.entries(model.definitions).filter(([id, definition]) => id.startsWith('AC-') && definition.unit !== null).map(([id]) => id));
  return {
    id: source.fileId, unit: unit.name, specs: unitRequirementTestSpecs(model, unit.name, testSpecs).map(spec => spec.path),
    requirements, acceptance: Object.fromEntries(requirements.map(id => [id, acceptanceOf(id)])), known,
  };
}
// まとまりの要求のテスト仕様を全部読む（指定の仕様書は読んだ物を使う）。どれかに構造の指摘があれば止め、TC の ID が仕様書をまたいで重なれば止める。
async function loadScopeSpecs(read, scope, spec) {
  const specs = [];
  for (const path of scope.specs) specs.push(path === spec.path ? spec : parseTestSpec(await readText(read, path), path));
  for (const item of specs) requireSound(item);
  const seen = new Map();
  for (const item of specs) for (const tc of item.cases) {
    if (seen.has(tc.id)) throw new Error(`${tc.id} がまとまり「${scope.unit}」の 2 つのテスト仕様にあります（${seen.get(tc.id)} と ${item.path}）。TC の ID は仕様書をまたいで重ねません。`);
    seen.set(tc.id, item.path);
  }
  return specs;
}

async function loadAcceptance(root, read, spec, findings, scope = null) {
  // 形 3 の要求ごとのテスト仕様: その要求の受入条件（要求の文書の受入条件と、要求を（要求: …）で指す受入条件）。
  if (scope) return new Set(scope.acceptance[scope.id] ?? []);
  const requirement = spec.frontmatter.requirement;
  if (!requirement) { findings.push({ code: 'MISSING_REQUIREMENT', message: 'frontmatter に requirement（要件定義の repo 相対 path）がありません。' }); return null; }
  // 形 3 のまとまりの文書なら、結ぶ要求の文書の受入条件も、この仕様書の受入条件（照合と網羅の対象）にする。
  try { return new Set((await readRequirementAcceptance(root, requirement, { read: path => readText(read, path) })).definitions.map(entry => entry.id)); }
  catch (error) { findings.push({ code: 'UNREADABLE_REQUIREMENT', message: `要件定義 ${requirement} を読めないか受入条件の形が不正です: ${error.message}` }); return null; }
}
// 対象ID として知っている受入 ID。形 2 は要件の文書の受入条件だけ（own のまま）。形 3（doc_format: 3）は、正本の組の
// 全部のまとまりの受入条件の ID の和（別の依頼が足した受入条件もテストの対象にできる）。網羅（UNCOVERED）は own だけで見る。
// 正本の組が読めない時は own に戻す（知らない ID は UNKNOWN のまま。緩めない）。
async function knownAcceptance(root, read, spec, own) {
  if (!own) return own;
  const requirement = spec.frontmatter.requirement;
  let text;
  try { text = await readText(read, requirement); } catch { return own; }
  if (documentFormat(text) !== 3) return own;
  const { parseRequirementSet, readRequirementSources } = await import('./requirements-model.mjs');
  let model;
  try { model = parseRequirementSet(await readRequirementSources(pathInside(root, posix.dirname(requirement), 'requirement'))); } catch { return own; }
  const known = new Set(own);
  for (const [id, definition] of Object.entries(model.definitions)) if (id.startsWith('AC-') && definition.unit !== null) known.add(id);
  return known;
}
async function loadSpec(root, read, specPath) {
  const text = await readText(read, assertRelative(specPath, '--spec'));
  return Object.assign(parseTestSpec(text, specPath), { text });
}
function requireSound(spec) {
  if (spec.problems.length) throw new Error(`仕様書 ${spec.path} に構造の指摘があります。先に testspec check で直してください: ${[...new Set(spec.problems.map(p => p.code))].join(', ')}`);
}

// ---- check --------------------------------------------------------------------

export async function checkTestSpec(root, specPath) {
  const read = await reader(root);
  const spec = await loadSpec(root, read, specPath);
  const findings = [...spec.problems];
  // 形 3 の要求ごとのテスト仕様は、要求の受入条件で網羅を見て、正本の組のまとまりの受入条件で対象ID を照らす。範囲が決まらなければ評価しない。
  let scope = null, acceptance = null, known = null;
  try {
    scope = await requirementSpecScope(root, specPath, spec.text);
    acceptance = await loadAcceptance(root, read, spec, findings, scope);
    known = scope ? new Set([...acceptance, ...scope.known]) : await knownAcceptance(root, read, spec, acceptance);
  } catch (error) { findings.push({ code: 'UNREADABLE_REQUIREMENT', message: error.message }); }
  const source = scope ? `要件の正本の組（要求 ${scope.id}・まとまり「${scope.unit}」）` : `要件定義 ${spec.frontmatter.requirement}`;
  for (const tc of spec.cases) {
    if (known) for (const id of tc.acceptance) if (!known.has(id)) findings.push({ code: 'UNKNOWN_ACCEPTANCE_ID', id: tc.id, message: `${tc.id}: 対象ID ${id} は${source}の受入条件にありません。` });
    if (tc.status === '作成済み') for (const path of tc.automationPaths) if (!(await fileExists(root, path))) findings.push({ code: 'MISSING_AUTOMATION', id: tc.id, message: `${tc.id}: 状態が作成済みですが、自動化の path ${path} がありません。` });
  }
  if (acceptance) for (const id of acceptance) if (!spec.cases.some(tc => tc.acceptance.includes(id))) findings.push({ code: 'UNCOVERED_ACCEPTANCE', id, message: `受入条件 ${id} を確かめる TC がありません。` });
  return { mode: 'advisory', certifiesAcceptance: false, spec: specPath, feature: spec.feature, cases: spec.cases.length, findings,
    summary: findings.length ? 'テスト仕様書に指摘があります。表と要件定義を直してください。実行や受入の証明ではありません。' : '構造上の指摘はありません。実行や受入の証明ではありません。' };
}

// ---- contract -----------------------------------------------------------------

const GENERATED_FIELDS = ['requirements', 'level', 'environment', 'preconditions', 'steps', 'expected'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export async function generateContract(root, { spec: specPath, contract: contractPath }) {
  const read = await reader(root);
  const spec = await loadSpec(root, read, specPath);
  requireSound(spec);
  // 形 3 の要求ごとのテスト仕様なら、要求の属するまとまりの要求のテスト仕様を全部使う（別のまとまりの仕様書は混ぜない）。
  // testCases を丸ごと差し替えるので、1 本だけから作ると同じまとまりの他の要求の TC を消してしまうため。
  const scope = await requirementSpecScope(root, specPath, spec.text);
  const specs = scope ? await loadScopeSpecs(read, scope, spec) : [spec];
  assertRelative(contractPath, '--contract');
  if (!(await fileExists(root, contractPath))) throw new Error(`品質契約 ${contractPath} がありません。harness/templates/delivery-contract.json を写して作ってから実行してください。`);
  const contract = JSON.parse(await readText(read, contractPath));
  if (!contract || typeof contract !== 'object' || Array.isArray(contract) || !Array.isArray(contract.testCases)) throw new Error(`品質契約 ${contractPath} に testCases 配列がありません。`);
  const existing = new Map(contract.testCases.filter(tc => tc && typeof tc === 'object').map(tc => [tc.id, tc]));
  const added = [], kept = [], resetResults = [];
  const testCases = specs.flatMap(item => item.cases).map(tc => {
    const generated = { id: tc.id, requirements: tc.acceptance, level: tc.level, environment: tc.environment, preconditions: tc.preconditions, steps: tc.steps, expected: tc.expected, result: null };
    const previous = existing.get(tc.id);
    if (!previous) { added.push(tc.id); return generated; }
    const unchanged = GENERATED_FIELDS.every(field => same(previous[field], generated[field]));
    if (unchanged && previous.result !== undefined) { generated.result = previous.result ?? null; if (previous.result) kept.push(tc.id); }
    else if (previous.result) resetResults.push(tc.id);
    return generated;
  });
  const removed = [...existing.keys()].filter(id => !testCases.some(tc => tc.id === id));
  const updated = { ...contract, testCases };
  const shapeReport = await checkDelivery(root, updated, { phase: 'design' });
  const shapeFindings = shapeReport.findings.filter(finding => finding.code === 'INVALID_SHAPE');
  await writeJson(pathInside(root, contractPath, '--contract'), updated);
  return { mode: 'advisory', certifiesAcceptance: false, spec: specPath, contract: contractPath, feature: spec.feature, ...(scope ? { unit: scope.unit, specs: scope.specs } : {}), generated: testCases.length, added, kept, resetResults, removed,
    shape: { ok: !shapeFindings.length, findings: shapeFindings },
    summary: `testCases ${testCases.length} 件を${scope ? `まとまり「${scope.unit}」の要求のテスト仕様 ${scope.specs.length} 本` : '仕様書'}から生成して書き込みました（result 保持 ${kept.length}、リセット ${resetResults.length}、削除 ${removed.length}）。testCases 以外の欄は変えていません。実行や受入の証明ではありません。` };
}

// ---- plan ---------------------------------------------------------------------

const splitList = value => value === undefined ? [] : String(value).split(',').map(item => item.trim()).filter(Boolean);
export async function planTests(root, { spec: specPath, size, ids = [], touch = [], out } = {}) {
  const normalized = SIZES[size];
  if (!normalized) throw new Error('--size は 小 / 中 / 大（small / medium / large）のどれかです。');
  const read = await reader(root);
  const bytes = await read(assertRelative(specPath, '--spec'));
  const spec = parseTestSpec(bytes.toString('utf8'), specPath);
  requireSound(spec);
  // 形 3 の要求ごとのテスト仕様なら、要求の属するまとまりの要求のテスト仕様を全部使う（別のまとまりの仕様書は混ぜない）。
  const scope = await requirementSpecScope(root, specPath, bytes.toString('utf8'));
  const specs = scope ? await loadScopeSpecs(read, scope, spec) : [spec];
  const cases = specs.flatMap(item => item.cases);
  const known = new Set(cases.map(tc => tc.id));
  for (const id of ids) if (!known.has(id)) throw new Error(`--id の ${id} は${scope ? `まとまり「${scope.unit}」の要求のテスト仕様` : '仕様書'}にありません。`);
  const touched = touch.map(path => normalizePath(assertRelative(normalizePath(path), '--touch')));
  const selected = [], skipped = [], gaps = [];
  if (normalized === '小') {
    if (!ids.length && !touched.length) throw new Error('小では --id TC-01,… か --touch PATH,… のどちらかが必要です。');
    for (const tc of cases) {
      const hit = touched.filter(path => tc.automationPaths.includes(path));
      if (ids.includes(tc.id)) selected.push({ id: tc.id, level: tc.level, reason: '--id で指定' });
      else if (hit.length) selected.push({ id: tc.id, level: tc.level, reason: `--touch の path が自動化に一致: ${hit.join(', ')}` });
      else skipped.push({ id: tc.id, reason: '小: 触った箇所に関係しない' });
    }
    if (!selected.length) gaps.push({ kind: 'selection', message: '--id / --touch に一致する TC がありません。' });
  } else {
    for (const tc of cases) selected.push({ id: tc.id, level: tc.level, reason: normalized === '中' ? (scope ? '中: まとまりの一式' : '中: 機能の一式') : '大: 層一式' });
  }
  let acceptance = null;
  if (normalized === '大' && scope) {
    // まとまりの要求ごとに: テスト仕様があるか、要求の受入条件ごとに TC があるか、仕様書ごとに「適用する」の層に TC があるか。
    const covered = new Set(scope.specs.map(path => path.slice(path.lastIndexOf('/') + 1).match(/^REQ-\d+/)?.[0]));
    for (const id of scope.requirements) if (!covered.has(id)) gaps.push({ kind: 'requirement', id, message: `まとまり「${scope.unit}」の要求 ${id} のテスト仕様がありません（testspec draft --id ${id}）。` });
    acceptance = new Set(scope.requirements.flatMap(id => scope.acceptance[id] ?? []));
    for (const id of acceptance) if (!cases.some(tc => tc.acceptance.includes(id))) gaps.push({ kind: 'acceptance', id, message: `受入条件 ${id} を確かめる TC がありません。` });
    for (const item of specs) for (const row of item.layers) if (row.applied === '適用する' && !item.cases.some(tc => tc.layer === row.layer)) gaps.push({ kind: 'layer', layer: row.layer, spec: item.path, message: `${item.path}: 層 ${row.layer} は「適用する」ですが TC がありません。` });
  } else if (normalized === '大') {
    const findings = [];
    acceptance = await loadAcceptance(root, read, spec, findings);
    for (const finding of findings) gaps.push({ kind: 'requirement', message: finding.message });
    if (acceptance) for (const id of acceptance) if (!spec.cases.some(tc => tc.acceptance.includes(id))) gaps.push({ kind: 'acceptance', id, message: `受入条件 ${id} を確かめる TC がありません。` });
    for (const row of spec.layers) if (row.applied === '適用する' && !spec.cases.some(tc => tc.layer === row.layer)) gaps.push({ kind: 'layer', layer: row.layer, message: `層 ${row.layer} は「適用する」ですが TC がありません。` });
  }
  const date = today();
  const jsonPath = out ? assertRelative(out, '--out') : `work/quality/${spec.feature}-テスト計画-${date.replaceAll('-', '')}.json`;
  const markdownPath = jsonPath.replace(/\.json$/i, '') + '.md';
  // 形 3 では、まとまりの要求のテスト仕様の全部の hash を残す（report が計画の後の変更を見る）。
  const scoped = scope ? { unit: scope.unit, specs: await Promise.all(scope.specs.map(async path => ({ path, sha256: path === specPath ? digest(bytes) : digest(await read(path)) }))) } : {};
  const plan = { schemaVersion: 1, mode: 'advisory', certifiesAcceptance: false, feature: spec.feature, spec: { path: specPath, sha256: digest(bytes) }, ...scoped, size: normalized, selected, skipped, gaps, createdAt: timestamp(), files: { json: jsonPath, markdown: markdownPath } };
  await writeJson(pathInside(root, jsonPath, '--out'), plan);
  await atomicWrite(pathInside(root, markdownPath, '--out'), renderPlan(plan));
  return { ...plan, exitCode: gaps.length ? 1 : 0 };
}
function renderPlan(plan) {
  const lines = [`# ${plan.feature} テスト計画（${plan.size}）`, '', `- 仕様書: \`${plan.spec.path}\`（sha256 ${plan.spec.sha256}）`,
    ...(plan.unit ? [`- まとまり「${plan.unit}」の要求のテスト仕様: ${plan.specs.map(item => `\`${item.path}\``).join('、')}`] : []), `- 作成: ${plan.createdAt}`, '- 位置づけ: 参考記録。実行や受入の証明ではない。', '', '## 選んだテスト', '', '| テストID | level | 理由 |', '|---|---|---|'];
  for (const item of plan.selected) lines.push(`| ${item.id} | ${item.level ?? ''} | ${cell(item.reason)} |`);
  if (!plan.selected.length) lines.push('| （なし） | | |');
  lines.push('', '## 選ばなかったテスト', '', '| テストID | 理由 |', '|---|---|');
  for (const item of plan.skipped) lines.push(`| ${item.id} | ${cell(item.reason)} |`);
  if (!plan.skipped.length) lines.push('| （なし） | |');
  lines.push('', '## 空き（gaps）', '');
  for (const gap of plan.gaps) lines.push(`- ${gap.message}`);
  if (!plan.gaps.length) lines.push('- なし');
  return lines.join('\n') + '\n';
}

// ---- report -------------------------------------------------------------------

function validateResults(results) {
  if (!Array.isArray(results) || results.length > 1000) throw new Error('--results は [{id,status,command,summaryLine,evidence:[path],environment,versions}] の JSON 配列です。');
  return results.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.id !== 'string' || !entry.id.trim()) throw new Error(`--results の ${index + 1} 件目に id がありません。`);
    if (!RESULT_STATUSES.includes(entry.status)) throw new Error(`--results の ${entry.id}: status は ${RESULT_STATUSES.join(' / ')} のどれかです: ${entry.status}`);
    for (const key of ['command', 'summaryLine', 'environment', 'versions']) if (entry[key] !== undefined && entry[key] !== null && typeof entry[key] !== 'string') throw new Error(`--results の ${entry.id}: ${key} は文字列です。`);
    if (entry.environment && !ENVIRONMENTS.includes(entry.environment)) throw new Error(`--results の ${entry.id}: environment は ${ENVIRONMENTS.join(' / ')} のどれかです。`);
    if (entry.evidence !== undefined && (!Array.isArray(entry.evidence) || entry.evidence.some(path => typeof path !== 'string'))) throw new Error(`--results の ${entry.id}: evidence は path の配列です。`);
    for (const path of entry.evidence ?? []) assertRelative(path, `--results の ${entry.id} の evidence`);
    return { id: entry.id, status: entry.status, command: entry.command ?? null, summaryLine: entry.summaryLine ?? null, evidence: entry.evidence ?? [], environment: entry.environment ?? null, versions: entry.versions ?? null };
  });
}
export async function reportTests(root, { plan: planPath, results: resultsPath, reviewStatus, reviewEvidence, decision, newTests = [], out } = {}) {
  const read = await reader(root);
  const plan = JSON.parse(await readText(read, assertRelative(planPath, '--plan')));
  if (!plan || plan.schemaVersion !== 1 || !Array.isArray(plan.selected) || typeof plan.feature !== 'string') throw new Error('--plan は testspec plan が書いた JSON です。');
  const results = validateResults(JSON.parse(await readText(read, assertRelative(resultsPath, '--results'))));
  if (reviewStatus !== undefined && !['pass', 'fail', 'not-run'].includes(reviewStatus)) throw new Error('--review-status は pass / fail / not-run のどれかです。');
  if (reviewEvidence !== undefined) assertRelative(reviewEvidence, '--review-evidence');
  if (reviewEvidence !== undefined && reviewStatus === undefined) throw new Error('--review-evidence には --review-status が必要です。');
  const planned = new Set(plan.selected.map(item => item.id));
  const byId = new Map(results.map(entry => [entry.id, entry]));
  if (byId.size !== results.length) throw new Error('--results に同じ id が複数あります。');
  const notRun = [];
  for (const item of plan.selected) {
    const result = byId.get(item.id);
    if (!result) notRun.push({ id: item.id, status: 'missing', reason: '結果の記録なし' });
    else if (result.status === 'not-run' || result.status === 'blocked') notRun.push({ id: item.id, status: result.status, reason: result.summaryLine || '理由の記録なし' });
  }
  const unplanned = results.filter(entry => !planned.has(entry.id)).map(entry => entry.id);
  const counts = Object.fromEntries(RESULT_STATUSES.map(status => [status, results.filter(entry => planned.has(entry.id) && entry.status === status).length]));
  counts.missing = notRun.filter(entry => entry.status === 'missing').length;
  const overall = counts.fail ? 'fail' : notRun.length ? 'incomplete' : plan.selected.length ? 'pass' : 'empty';
  const newCases = newTests.map(path => ({ path: assertRelative(path, '--new-test'), note: '仕様へ反映する候補（仕様に無いテスト）' }));
  const review = reviewStatus === undefined ? null : { layer: 6, status: reviewStatus, evidence: reviewEvidence ?? null, evidenceExists: reviewEvidence ? await fileExists(root, reviewEvidence) : false };
  const risks = [];
  // 計画の後に仕様書が変わっていれば、結果は古い計画に対するものとして扱う（読めなければそれも残す）。
  let specChanged = null;
  if (typeof plan.spec?.path === 'string' && typeof plan.spec?.sha256 === 'string') {
    try { const current = digest(await read(plan.spec.path)); specChanged = current !== plan.spec.sha256; if (specChanged) risks.push(`計画の後に仕様書が変わった（計画 ${plan.spec.sha256.slice(0, 8)} → 現在 ${current.slice(0, 8)}）`); }
    catch { risks.push(`計画時の仕様書 ${plan.spec.path} を読めない`); }
  }
  // 形 3 の計画は、まとまりの要求のテスト仕様の全部を見る（指定の仕様書は上で見た）。
  for (const entry of Array.isArray(plan.specs) ? plan.specs : []) {
    if (typeof entry?.path !== 'string' || typeof entry?.sha256 !== 'string' || entry.path === plan.spec?.path) continue;
    try { const current = digest(await read(entry.path)); if (current !== entry.sha256) { specChanged = true; risks.push(`計画の後に仕様書 ${entry.path} が変わった（計画 ${entry.sha256.slice(0, 8)} → 現在 ${current.slice(0, 8)}）`); } }
    catch { risks.push(`計画時の仕様書 ${entry.path} を読めない`); }
  }
  for (const entry of results) if (planned.has(entry.id) && entry.status === 'fail') risks.push(`${entry.id} が fail: ${entry.summaryLine || '集計行の記録なし'}`);
  for (const entry of notRun) risks.push(`${entry.id} は未実行（${entry.reason}）`);
  for (const gap of plan.gaps ?? []) risks.push(`計画の空き: ${gap.message}`);
  if (!review) risks.push('層 6 の独立レビューが未記録');
  else if (review.status !== 'pass') risks.push(`層 6 の独立レビューが ${review.status}`);
  if (!decision) risks.push('層 7 の人の判断が未記録');
  if (newCases.length) risks.push(`仕様に無いテストが ${newCases.length} 件（仕様へ反映する）`);
  const date = today();
  const markdownPath = out ? assertRelative(out, '--out') : `work/evidence/${date}-${plan.feature}-テスト結果.md`;
  const jsonPath = markdownPath.replace(/\.md$/i, '') + '.json';
  const report = { schemaVersion: 1, mode: 'advisory', certifiesAcceptance: false, feature: plan.feature, date, plan: { path: planPath, size: plan.size, spec: plan.spec }, specChanged, overall, counts, results: results.filter(entry => planned.has(entry.id)), notRun, unplanned, newCases, review, decision: decision ?? null, risks, createdAt: timestamp(), files: { markdown: markdownPath, json: jsonPath } };
  await writeJson(pathInside(root, jsonPath, '--out'), report);
  await atomicWrite(pathInside(root, markdownPath, '--out'), renderReport(report));
  return { ...report, exitCode: overall === 'pass' ? 0 : 1 };
}
function renderReport(report) {
  const verdict = { pass: '計画した TC はすべて pass', fail: 'fail あり', incomplete: '未実行あり', empty: '計画に TC が無い' }[report.overall];
  const lines = [`# ${report.feature} テスト結果（${report.date}）`, '', `計画: \`${report.plan.path}\`（${report.plan.size}、仕様書 \`${report.plan.spec?.path ?? ''}\`）。この文書は参考記録で、受入・完了の証明ではない（certifiesAcceptance: false）。`, '', '## 承認者向け', '',
    `- 合否の要約: ${verdict}。pass ${report.counts.pass} / fail ${report.counts.fail} / not-run ${report.counts['not-run']} / blocked ${report.counts.blocked} / 記録なし ${report.counts.missing}（計画 ${report.results.length + report.counts.missing} 件）`,
    '- 未実行と理由:'];
  for (const entry of report.notRun) lines.push(`  - ${entry.id}: ${entry.reason}`);
  if (!report.notRun.length) lines.push('  - なし');
  lines.push(`- 層 6 独立レビュー: ${report.review ? `${report.review.status}（証拠: ${report.review.evidence ? `\`${report.review.evidence}\`${report.review.evidenceExists ? '' : '（ファイルが見つからない）'}` : '未記録'}）` : '未実施・未記録'}`);
  lines.push(`- 層 7 人の判断: ${report.decision ?? '未記録'}`);
  lines.push('- 残るリスク:');
  for (const risk of report.risks) lines.push(`  - ${risk}`);
  if (!report.risks.length) lines.push('  - なし');
  lines.push('', '## 開発者向け', '', '| テストID | 結果 | コマンド | 集計行 | 証拠 | 環境 | 版 |', '|---|---|---|---|---|---|---|');
  for (const entry of report.results) lines.push(`| ${entry.id} | ${entry.status} | ${cell(entry.command ?? '')} | ${cell(entry.summaryLine ?? '')} | ${entry.evidence.map(path => `\`${path}\``).join('<br>')} | ${entry.environment ?? ''} | ${cell(entry.versions ?? '')} |`);
  for (const entry of report.notRun.filter(item => item.status === 'missing')) lines.push(`| ${entry.id} | （記録なし） | | | | | |`);
  lines.push('', '### 仕様へ反映する候補（newCases）', '');
  for (const item of report.newCases) lines.push(`- \`${item.path}\` — ${item.note}`);
  if (!report.newCases.length) lines.push('- なし');
  lines.push('', '### 計画に無い結果', '');
  for (const id of report.unplanned) lines.push(`- ${id}`);
  if (!report.unplanned.length) lines.push('- なし');
  return lines.join('\n') + '\n';
}

// ---- coverage -----------------------------------------------------------------

export async function coverageReport(root, { testsDirs = ['tests'], out, includeHarnessTests = false } = {}) {
  const read = await reader(root, { maxFiles: MAX_FILES });
  const specPaths = (await walkFiles(root, SPEC_DIRECTORY, { extensions: [SPEC_SUFFIX], skip: new Set(), label: 'spec directory' })).filter(path => posix.dirname(path) === SPEC_DIRECTORY);
  if (!specPaths.length) throw new Error(`${SPEC_DIRECTORY}/ にテスト仕様書（*${SPEC_SUFFIX}）がありません。intake create か testspec draft で作ってください。`);
  const features = [], uncoveredAcceptance = [], unprepared = [], referenced = new Set(), problems = [], unevaluated = [];
  for (const path of specPaths) {
    const text = await readText(read, path);
    const spec = parseTestSpec(text, path);
    for (const problem of spec.problems) problems.push({ spec: path, ...problem });
    const findings = [];
    // 形 3 の要求ごとのテスト仕様は、その要求の受入条件で網羅を見る。
    let acceptance = null;
    try { acceptance = await loadAcceptance(root, read, spec, findings, await requirementSpecScope(root, path, text)); }
    catch (error) { findings.push({ code: 'UNREADABLE_REQUIREMENT', message: error.message }); }
    for (const finding of findings) problems.push({ spec: path, ...finding });
    // 構造の指摘や要件定義の読取の失敗がある仕様書は、受入 ID の網羅を評価できない。「空きなし」にせず空きとして数える。
    const codes = [...new Set([...spec.problems, ...findings].map(item => item.code))];
    if (codes.length) unevaluated.push({ feature: spec.feature, spec: path, problems: codes });
    const applied = Object.fromEntries(spec.layers.map(row => [row.layer, row.applied]));
    const layers = [1, 2, 3, 4, 5].map(layer => { const count = spec.cases.filter(tc => tc.layer === layer).length; return { layer, applied: applied[layer] ?? UNDECIDED, count, gap: applied[layer] === '適用する' && count === 0 }; });
    features.push({ feature: spec.feature, spec: path, requirement: spec.frontmatter.requirement ?? null, cases: spec.cases.length, layers });
    if (acceptance) for (const id of acceptance) if (!spec.cases.some(tc => tc.acceptance.includes(id))) uncoveredAcceptance.push({ feature: spec.feature, id });
    for (const tc of spec.cases) { if (tc.status === '未作成') unprepared.push({ feature: spec.feature, id: tc.id, automation: tc.automation }); for (const file of tc.automationPaths) referenced.add(file); }
  }
  const found = [];
  for (const directory of testsDirs) found.push(...await walkFiles(root, assertRelative(directory, '--tests-dir'), { extensions: TEST_EXTENSIONS, label: '--tests-dir' }));
  const { files: testFiles, excludedHarnessTests } = withoutHarnessTests(found, includeHarnessTests);
  const unreferencedTests = testFiles.filter(path => !referenced.has(path));
  const layerGaps = features.flatMap(item => item.layers.filter(layer => layer.gap).map(layer => ({ feature: item.feature, layer: layer.layer })));
  const gaps = layerGaps.length + uncoveredAcceptance.length + unevaluated.length + unprepared.length + unreferencedTests.length;
  const report = { schemaVersion: 1, mode: 'advisory', certifiesAcceptance: false, date: today(), testsDirs, features, layerGaps, uncoveredAcceptance, unevaluated, unprepared, unreferencedTests, excludedHarnessTests, problems, gaps, createdAt: timestamp() };
  const markdown = renderCoverage(report);
  if (out) {
    const markdownPath = assertRelative(out, '--out');
    await atomicWrite(pathInside(root, markdownPath, '--out'), markdown);
    await writeJson(pathInside(root, markdownPath.replace(/\.md$/i, '') + '.json', '--out'), report);
    report.files = { markdown: markdownPath, json: markdownPath.replace(/\.md$/i, '') + '.json' };
  }
  return { ...report, markdown, exitCode: gaps ? 1 : 0 };
}
function renderCoverage(report) {
  const lines = [`# テスト網羅（${report.date}）`, '', '参考記録。空き（適用する層に TC が無い・TC の無い受入 ID・未作成の TC・仕様に無いテスト）があれば終了コード 1。実行や受入の証明ではない。', '', '## 機能×層', '', '| 機能 | 層1 | 層2 | 層3 | 層4 | 層5 | TC |', '|---|---|---|---|---|---|---|'];
  for (const item of report.features) lines.push(`| ${cell(item.feature)} | ${item.layers.map(layer => layer.gap ? `${layer.count}（空き）` : layer.applied === 'しない' ? `${layer.count}（適用しない）` : String(layer.count)).join(' | ')} | ${item.cases} |`);
  lines.push('', '## TC の無い受入 ID', '');
  for (const item of report.uncoveredAcceptance) lines.push(`- ${item.feature}: ${item.id}`);
  for (const item of report.unevaluated) lines.push(`- ${item.feature}: 評価できず（${item.problems.join(', ')}）`);
  if (!report.uncoveredAcceptance.length && !report.unevaluated.length) lines.push('- なし');
  lines.push('', '## 未作成の TC', '');
  for (const item of report.unprepared) lines.push(`- ${item.feature}: ${item.id}（自動化: ${item.automation || '未記入'}）`);
  if (!report.unprepared.length) lines.push('- なし');
  lines.push('', `## 仕様に無いテスト（${report.testsDirs.map(directory => `\`${directory}/\``).join('、')}）`, '');
  for (const path of report.unreferencedTests) lines.push(`- \`${path}\``);
  if (!report.unreferencedTests.length) lines.push('- なし');
  lines.push('', `ハーネスが配布する自身のテスト ${report.excludedHarnessTests} 件は除いた（含めるには \`--include-harness-tests\`）。`);
  if (report.problems.length) { lines.push('', '## 仕様書の指摘', ''); for (const problem of report.problems) lines.push(`- \`${problem.spec}\`: ${problem.message}`); }
  return lines.join('\n') + '\n';
}

// ---- draft --------------------------------------------------------------------

export function testNames(path, text) {
  const lower = path.toLowerCase();
  if (lower.endsWith('.sql')) return [basename(path)];
  const names = [];
  if (lower.endsWith('.py')) for (const match of text.matchAll(/^\s*(?:async\s+)?def\s+(test_\w+)/gm)) names.push(match[1]);
  else for (const match of text.matchAll(/\b(?:test|it|describe)\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\r\n])*)\1/g)) names.push(match[2].replace(/\\(['"`])/g, '$1'));
  return names.length ? [...new Set(names)] : [basename(path)];
}
// 製品内の TC の最大番号。product-documents.mjs の allocateIds と同じ範囲（docs/product（intake を除く）と work/plans）を見る。
export async function highestTestCase(root) {
  const markdown = [...await walkFiles(root, 'docs/product', { extensions: ['.md'], skip: new Set(['intake', 'node_modules']), label: 'docs/product' }), ...await walkFiles(root, 'work/plans', { extensions: ['.md'], skip: new Set(['node_modules']), label: 'work/plans' })];
  let highest = 0;
  for (const path of markdown) {
    if (path.startsWith('docs/product/intake/')) continue;
    const text = await readFile(pathInside(root, path), 'utf8');
    for (const match of text.matchAll(/\bTC-(\d+)\b/g)) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}
// 日本語の文字（ひらがな・カタカナ・漢字）を含むか。
const JAPANESE_TEXT = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
export async function draftTestSpec(root,{ feature: rawFeature, requirement, fromTests = [], includeHarnessTests = false } = {}) {
  const feature = typeof rawFeature === 'string' ? rawFeature.trim() : rawFeature;
  if (typeof feature !== 'string' || !feature || feature.length > 48 || /[\\/:*?"<>|\x00-\x1f]/.test(feature) || feature.includes('..') || feature.startsWith('.')) throw new Error('--feature は 48 文字以内の機能名です（path 区切りや記号は使えません）。');
  // 機能名は仕様書のファイル名になる。英字・ローマ字の名前は、要件定義が既にその名前（旧案件の
  // `<機能名>-要件定義.md`）の時だけ受け付ける。それ以外は文書を作らずに止める。
  if (!JAPANESE_TEXT.test(feature) && posix.basename(String(requirement ?? '').replaceAll('\\', '/')) !== `${feature}-要件定義.md`) {
    throw new Error(`--feature には日本語の業務名（例: 売上訂正）を渡してください。英字やローマ字の名前（${feature}）は仕様書の名前になるため、要件定義のファイル名が「${feature}-要件定義.md」の時だけ使えます。要件定義のファイル名の機能名（「<機能名>-要件定義.md」の <機能名>）を --feature に渡してください。`);
  }
  if (!fromTests.length) throw new Error('--from-tests DIR,… を指定してください。');
  const read = await reader(root, { maxFiles: MAX_FILES });
  await read(assertRelative(requirement, '--requirement'));
  const found = [];
  for (const directory of fromTests) found.push(...await walkFiles(root, assertRelative(directory, '--from-tests'), { extensions: TEST_EXTENSIONS, label: '--from-tests' }));
  const { files, excludedHarnessTests } = withoutHarnessTests(found, includeHarnessTests);
  if (!files.length && excludedHarnessTests) throw new Error(`--from-tests に案件のテストが見つかりません（ハーネスが配布する自身のテスト ${excludedHarnessTests} 件は除外しました）。案件のテストのフォルダーを指定するか、--include-harness-tests を付けてください。`);
  if (!files.length) throw new Error(`--from-tests にテストファイル（${TEST_EXTENSIONS.join(' / ')}）がありません。`);
  const specPath = `${SPEC_DIRECTORY}/${feature}${SPEC_SUFFIX}`;
  if (await fileExists(root, specPath)) throw new Error(`${specPath} は既にあります。上書きしません。既存の仕様書に追記してください。`);
  let next = await highestTestCase(root);
  const rows = [];
  for (const path of files) for (const name of testNames(path, await readText(read, path))) rows.push({ id: `TC-${String(++next).padStart(2, '0')}`, name, path });
  const date = today();
  const relativeRequirement = posix.relative(SPEC_DIRECTORY, requirement);
  // 雛形（harness/templates/product-tests.md）と同じ新しい形（front matter の doc_format: 2 と末尾の「変更の履歴」の表）にする。
  const lines = ['---', `id: ${feature}-tests`, 'status: draft', `requirement: ${requirement}`, `updated: ${date}`, 'doc_format: 2', '---', '', `# ${feature} — テスト仕様書`, '',
    `<!-- harness:item ${rows[0].id} -->`, '', '> 既存のテストから逆起こしした下書き。「未確定」の欄（対象ID・前提・期待する結果・対象と層）を埋め、承認の対象にするときに status を変える。', '',
    '## 関連する文書', '', `- 要件定義: [${requirement}](${relativeRequirement})`, '', '## 対象と層', '', `| ${LAYER_COLUMNS.join(' | ')} |`, '|---|---|---|---|'];
  for (const [layer, what] of [[1, '規約・lint・型・schema・生成物'], [2, 'unit と contract'], [3, 'データ品質・冪等性'], [4, '隔離した dev での結合'], [5, 'ブラウザーの E2E']]) lines.push(`| ${layer} | ${what} | ${UNDECIDED} | ${UNDECIDED} |`);
  lines.push('', '## テスト一覧', '', `| ${TEST_COLUMNS.join(' | ')} |`, '|---|---|---|---|---|---|---|---|---|');
  for (const row of rows) lines.push(`| ${row.id} | 2 | ${UNDECIDED} | local | ${UNDECIDED} | ${cell(row.name)} を実行する | ${UNDECIDED} | ${row.path} | 作成済み |`);
  const related = rows.length > 1 ? `${rows[0].id}〜${rows.at(-1).id}` : rows[0].id;
  lines.push('', '## 変更の履歴', '', '| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |', '|---|---|---|---|',
    `| ${date} | 初版（既存のテストから逆起こしした下書き）を作成 | \`testspec draft\` | ${related} |`, '');
  await atomicWrite(pathInside(root, specPath, 'spec'), lines.join('\n'));
  return { mode: 'advisory', certifiesAcceptance: false, feature, path: specPath, requirement, files, excludedHarnessTests, cases: rows.length, firstId: rows[0].id, lastId: rows.at(-1).id,
    summary: `${specPath} に ${rows.length} 件の下書き TC（${rows[0].id}〜${rows.at(-1).id}）を書きました（ハーネスのテスト ${excludedHarnessTests} 件は除外）。未確定の欄を埋めてから testspec check を実行してください。` };
}

// ---- CLI（tools/harness.mjs の testspec 分岐） ------------------------------

const USAGE = {
  check: 'testspec check --spec PATH',
  contract: 'testspec contract --spec PATH --contract PATH',
  plan: 'testspec plan --spec PATH --size 小|中|大 [--id TC-01,…] [--touch PATH,…] [--out PATH]',
  report: 'testspec report --plan PATH --results PATH [--review-status pass|fail|not-run --review-evidence PATH] [--decision "…"] [--new-test PATH,…] [--out PATH]',
  coverage: 'testspec coverage [--tests-dir DIR,…] [--out PATH] [--json] [--include-harness-tests]',
  draft: 'testspec draft --feature 機能名 --requirement PATH --from-tests DIR,… [--include-harness-tests] | testspec draft --id REQ-NN',
};
const OPTIONS = {
  check: { valued: ['--spec'], required: ['--spec'] },
  contract: { valued: ['--spec', '--contract'], required: ['--spec', '--contract'] },
  plan: { valued: ['--spec', '--size', '--id', '--touch', '--out'], required: ['--spec', '--size'] },
  report: { valued: ['--plan', '--results', '--review-status', '--review-evidence', '--decision', '--new-test', '--out'], required: ['--plan', '--results'] },
  coverage: { valued: ['--tests-dir', '--out'], flags: ['--json', '--include-harness-tests'], required: [] },
  draft: { valued: ['--feature', '--requirement', '--from-tests', '--id'], flags: ['--include-harness-tests'], required: ['--feature', '--requirement', '--from-tests'] },
  // 要求ごとのテスト仕様（形 3 の組）。--id だけを受ける。
  'draft-id': { valued: ['--id'], required: ['--id'] },
};
function parseArguments(action, args) {
  // testspec draft --id REQ-NN は要求ごとのテスト仕様を作る別の形（--feature などと混ぜない）。
  if (action === 'draft' && args.includes('--id')) action = 'draft-id';
  const spec = OPTIONS[action];
  if (!spec) throw new Error(`testspec ${Object.keys(USAGE).join('|')} を指定してください。`);
  const usage = `使い方: ${USAGE[action] ?? USAGE.draft}`;
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (Object.hasOwn(options, key)) throw new Error(`${key} が重複しています。${usage}`);
    if (spec.flags?.includes(key)) { options[key] = true; continue; }
    if (!spec.valued.includes(key) || args[index + 1] === undefined || args[index + 1] === '') throw new Error(usage);
    options[key] = args[index + 1]; index += 1;
  }
  for (const key of spec.required) if (!options[key]) throw new Error(usage);
  return options;
}
/** 読取・書込みは repo 内に限る。引数・読取の失敗は例外（呼び出し側で終了コード 2）。 */
export async function testSpecCommand(root, action, args = []) {
  const o = parseArguments(action, args);
  if (action === 'check') { const report = await checkTestSpec(root, o['--spec']); return { report, text: JSON.stringify(report, null, 2), exitCode: report.findings.length ? 1 : 0 }; }
  if (action === 'contract') { const report = await generateContract(root, { spec: o['--spec'], contract: o['--contract'] }); return { report, text: JSON.stringify(report, null, 2), exitCode: report.shape.ok ? 0 : 1 }; }
  if (action === 'plan') { const { exitCode, ...report } = await planTests(root, { spec: o['--spec'], size: o['--size'], ids: splitList(o['--id']), touch: splitList(o['--touch']), out: o['--out'] }); return { report, text: JSON.stringify(report, null, 2), exitCode }; }
  if (action === 'report') {
    const { exitCode, ...report } = await reportTests(root, { plan: o['--plan'], results: o['--results'], reviewStatus: o['--review-status'], reviewEvidence: o['--review-evidence'], decision: o['--decision'], newTests: splitList(o['--new-test']), out: o['--out'] });
    return { report, text: JSON.stringify(report, null, 2), exitCode };
  }
  if (action === 'coverage') {
    const { exitCode, markdown, ...report } = await coverageReport(root, { testsDirs: o['--tests-dir'] ? splitList(o['--tests-dir']) : ['tests'], out: o['--out'], includeHarnessTests: Boolean(o['--include-harness-tests']) });
    return { report, text: o['--json'] ? JSON.stringify(report, null, 2) : markdown, exitCode };
  }
  if (o['--id']) {
    const { createRequirementTestSpec } = await import('./design-documents.mjs');
    const report = await createRequirementTestSpec(root, { id: o['--id'], highestTestCase });
    return { report, text: JSON.stringify(report, null, 2), exitCode: 0 };
  }
  const report = await draftTestSpec(root, { feature: o['--feature'], requirement: o['--requirement'], fromTests: splitList(o['--from-tests']), includeHarnessTests: Boolean(o['--include-harness-tests']) });
  return { report, text: JSON.stringify(report, null, 2), exitCode: 0 };
}
