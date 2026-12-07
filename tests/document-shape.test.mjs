// 設計書の形の検査。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIAGRAM_SECTIONS, DOCUMENT_ROLES, HISTORY_COLUMNS, documentShapeRole, isCurrentDocumentFormat, productDocumentShape, productDocumentFiles, inspectProductDocuments, renderDocumentWarnings } from '../tools/lib/document-shape.mjs';
import { createIntake } from '../tools/lib/intake.mjs';
import { answerAsHuman } from './helpers/intake-human.mjs';
import { draftTestSpec } from '../tools/lib/test-spec.mjs';
import { harnessManagedPath } from '../tools/lib/distribution.mjs';
import { installWorkloadCatalog } from './helpers/workloads.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporaryBase = await realpath(tmpdir());

async function scratch(t, prefix = 'harness-doc-shape-') {
  const root = await mkdtemp(join(temporaryBase, prefix));
  t.after(async () => { assert.ok(root.startsWith(`${temporaryBase}${sep}`)); await rm(root, { recursive: true, force: true }); });
  return root;
}
async function put(root, path, content) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

const HISTORY = ['## 変更の履歴', '', `| ${HISTORY_COLUMNS.join(' | ')} |`, '|---|---|---|---|', '| 2026-10-22 | 初版（たたき台）を作成 | 依頼 `x` | REQ-01 |'].join('\n');
const DIAGRAM_BODY = {
  flowchart: '```mermaid\nflowchart TD\n  start([開始]) --> todo[未確定]\n```',
  'stateDiagram-v2': '```mermaid\nstateDiagram-v2\n  [*] --> todo\n```',
  sequenceDiagram: '```mermaid\nsequenceDiagram\n  a->>b: 要求\n```',
  erDiagram: '```mermaid\nerDiagram\n  DATA_01 {\n    string FIELD_01 "未確定"\n  }\n```',
  'decision-table': '| 規則 | 条件（在庫） | 結果（受付） |\n|---|---|---|\n| R1 | あり | 受け付ける |',
};
// 役割ごとに、図・表の節を全部持つ正しい形 2 の文書を作る。replace で節の中身を差し替える。
function documentFor(role, { replace = {}, body = '本文の説明。', history = HISTORY, after = '', frontMatter = 'id: x\nstatus: proposed\ndoc_format: 2' } = {}) {
  const sections = DIAGRAM_SECTIONS[role].map(({ heading, kind }) => `## ${heading}\n\n${replace[heading] ?? DIAGRAM_BODY[kind]}`);
  return [`---\n${frontMatter}\n---`, '', '# 題名', '', '## 概要', '', body, '', ...sections.flatMap(section => [section, '']), history, after ? `\n${after}` : '', ''].join('\n');
}
const codes = findings => findings.map(item => item.code);
const errors = findings => findings.filter(item => item.level === 'error').map(item => item.code);

test('図・表の節の表は要件（2026-10-22-設計書の最終の設計と変更の履歴）の表と同じ', () => {
  assert.deepEqual(DOCUMENT_ROLES, ['requirements', 'functions', 'ui', 'interfaces', 'tests', 'architecture', 'data', 'environments', 'runbooks']);
  const flat = Object.fromEntries(Object.entries(DIAGRAM_SECTIONS).map(([role, list]) => [role, list.map(({ heading, kind }) => `${heading}:${kind}`)]));
  assert.deepEqual(flat, {
    requirements: ['業務の流れ:flowchart'],
    functions: ['処理フロー:flowchart', '状態遷移図:stateDiagram-v2', 'ディシジョンテーブル:decision-table'],
    ui: ['画面遷移図:flowchart'], interfaces: ['やりとりの流れ:sequenceDiagram'], architecture: ['構成図:flowchart'], data: ['ER図:erDiagram'],
    tests: [], environments: [], runbooks: [],
  });
  assert.deepEqual(HISTORY_COLUMNS, ['日付', '変更の要点', '理由・判断記録', '関連ID']);
  assert.throws(() => productDocumentShape('x', 'decisions'), /役割が不明/);
});

test('正しい形 2 の文書は全役割で指摘 0（BOM・CRLF も可）', () => {
  for (const role of DOCUMENT_ROLES) {
    assert.deepEqual(productDocumentShape(documentFor(role), role), [], role);
    assert.deepEqual(productDocumentShape(`﻿${documentFor(role).replaceAll('\n', '\r\n')}`, role), [], `${role} BOM/CRLF`);
  }
});

test('旧形式の要件定義の警告は、形 2 への作り直しに加えて形 3 へ移す道と手順書を示す（設計書の警告には出さない）', () => {
  const legacy = '---\nid: x\nstatus: draft\n---\n# 受注\n';
  const [requirement] = productDocumentShape(legacy, 'requirements');
  assert.equal(requirement.code, 'legacy');
  assert.match(requirement.message, /DOCUMENT_REFORMAT\.md。要件定義は、形 2 への作り直しの代わりに形 3 の正本の組へ移す道もある（別の作業として提案する。手順: docs\/harness\/operations\/REQUIREMENTS_MIGRATION\.md）/);
  assert.doesNotMatch(productDocumentShape(legacy, 'functions')[0].message, /REQUIREMENTS_MIGRATION/);
  // check の stdout の警告: 旧形式の要件定義がある時だけ、一覧の後ろに 1 行足す（"- " で始めない）。
  const withRequirement = renderDocumentWarnings({ legacy: ['docs/product/functions/受注-機能設計.md', 'docs/product/requirements/受注-要件定義.md'], warnings: [], skipped: [] }).split('\n');
  assert.deepEqual(withRequirement, [
    '警告: 旧形式の設計書 2 件（作り直しの手順: docs/harness/operations/DOCUMENT_REFORMAT.md）',
    '  docs/product/functions/受注-機能設計.md',
    '  docs/product/requirements/受注-要件定義.md',
    '要件定義は、形 2 への作り直しの代わりに形 3 の正本の組へ移す道もある（別の作業として提案する。手順: docs/harness/operations/REQUIREMENTS_MIGRATION.md）。',
  ]);
  assert.doesNotMatch(renderDocumentWarnings({ legacy: ['docs/product/functions/受注-機能設計.md'], warnings: [], skipped: [] }), /REQUIREMENTS_MIGRATION/);
});

test('check の警告: 要件の役割のフォルダーの旧形式がベンチマークだけなら、形 3 への移行の案内の行を付けない', () => {
  const benchmarkOnly = renderDocumentWarnings({ legacy: ['docs/product/requirements/受注-ベンチマーク.md'], warnings: [], skipped: [] }).split('\n');
  assert.deepEqual(benchmarkOnly, [
    '警告: 旧形式の設計書 1 件（作り直しの手順: docs/harness/operations/DOCUMENT_REFORMAT.md）',
    '  docs/product/requirements/受注-ベンチマーク.md',
  ]);
  // ベンチマークと要件定義が両方あれば案内する。
  assert.match(renderDocumentWarnings({ legacy: ['docs/product/requirements/受注-ベンチマーク.md', 'docs/product/requirements/受注-要件定義.md'], warnings: [], skipped: [] }), /REQUIREMENTS_MIGRATION/);
});

test('旧形式（doc_format: 2 が無い）は legacy の warning を 1 件だけ返し、ほかの検査をしない', () => {
  for (const text of ['# 旧形式\n\n- 2026-10-01 変更した\n', '---\nid: x\nstatus: proposed\n---\n# 題名\n', '---\ndoc_format: 1\n---\n# 題名\n', '# 題名\n\n```mermaid\n']) {
    const findings = productDocumentShape(text, 'functions');
    assert.equal(findings.length, 1, text);
    assert.equal(findings[0].level, 'warning');
    assert.equal(findings[0].code, 'legacy');
    assert.match(findings[0].message, /DOCUMENT_REFORMAT\.md/);
  }
  // 本文中の doc_format: 2 は front matter ではないので旧形式。
  assert.deepEqual(codes(productDocumentShape('# 題名\n\ndoc_format: 2\n', 'tests')), ['legacy']);
  assert.deepEqual(productDocumentShape(documentFor('tests', { frontMatter: 'id: x\ndoc_format: "2"' }), 'tests'), []);
});

test('形 2 の端の形（引用符の食い違い・次の行の値）は今までどおり形 2 と読み、同じ形の 3 は形 3 と読まない', () => {
  for (const frontMatter of ['id: x\ndoc_format: "2\'', 'id: x\ndoc_format: \'2"', 'id: x\ndoc_format:\n2']) {
    const text = documentFor('tests', { frontMatter });
    assert.equal(isCurrentDocumentFormat(text), true, frontMatter);
    assert.deepEqual(productDocumentShape(text, 'tests'), [], frontMatter);
  }
  for (const frontMatter of ['id: x\ndoc_format: "3\'', 'id: x\ndoc_format:\n3']) {
    const text = documentFor('tests', { frontMatter });
    assert.equal(isCurrentDocumentFormat(text), false, frontMatter);
    assert.deepEqual(codes(productDocumentShape(text, 'tests')), ['legacy'], frontMatter);
  }
});

test('missing-history・history-header・history-date: 履歴の節・見出し・日付の誤りは error', () => {
  assert.deepEqual(errors(productDocumentShape(documentFor('tests', { history: '' }), 'tests')), ['missing-history']);
  assert.deepEqual(errors(productDocumentShape(documentFor('tests', { history: '## 変更履歴\n\n| 日付 |\n|---|\n| 2026-10-22 |' }), 'tests')), ['missing-history']);
  for (const header of ['| 日付 | 変更の要点 | 理由 | 関連ID |', '| 日付 | 変更の要点 | 理由・判断記録 |', '| 変更の要点 | 日付 | 理由・判断記録 | 関連ID |']) {
    const history = HISTORY.replace(`| ${HISTORY_COLUMNS.join(' | ')} |`, header);
    assert.deepEqual(errors(productDocumentShape(documentFor('runbooks', { history }), 'runbooks')), ['history-header'], header);
  }
  assert.deepEqual(errors(productDocumentShape(documentFor('runbooks', { history: '## 変更の履歴\n\n表はまだ無い。' }), 'runbooks')), ['history-header']);
  assert.deepEqual(errors(productDocumentShape(documentFor('runbooks', { history: HISTORY.replace('|---|---|---|---|\n', '') }), 'runbooks')), ['history-header'], '区切りの行が無い');
  for (const date of ['2026/10/22', '2026-10-2', '2026-02-30', '2026-13-01', '令和8年10月22日', '']) {
    const history = `${HISTORY}\n| ${date} | 書き換え | 判断 | FN-01 |`;
    assert.deepEqual(errors(productDocumentShape(documentFor('environments', { history }), 'environments')), ['history-date'], date);
  }
  assert.deepEqual(productDocumentShape(documentFor('environments', { history: `${HISTORY}\n| 2028-02-29 | うるう日 | 判断 | FN-01 |` }), 'environments'), []);
});

test('history-not-last: 履歴の後ろの節は error。要件定義だけは質問台帳が後ろに来てよい', () => {
  const ledger = '<!-- intake-answers:start -->\n## 確認済みの回答 — 正本の質問台帳\n\n### Q-01 purpose\n\n- 回答: 合成。2026-10-22 に確認。\n<!-- intake-answers:end -->';
  assert.deepEqual(productDocumentShape(documentFor('requirements', { after: ledger }), 'requirements'), []);
  assert.deepEqual(errors(productDocumentShape(documentFor('functions', { after: ledger }), 'functions')), ['history-not-last']);
  assert.deepEqual(errors(productDocumentShape(documentFor('requirements', { after: '## 補足\n\n本文。' }), 'requirements')), ['history-not-last']);
  assert.deepEqual(errors(productDocumentShape(documentFor('requirements', { after: `${ledger}\n\n## 補足\n\n本文。` }), 'requirements')), ['history-not-last']);
  assert.deepEqual(errors(productDocumentShape(documentFor('tests', { after: '# 付録' }), 'tests')), ['history-not-last']);
  // 履歴の中の ### は節の区切りに数えない。
  assert.deepEqual(productDocumentShape(documentFor('tests', { after: '### 補足\n\n履歴の補足。' }), 'tests'), []);
});

test('missing-section・diagram-kind: 役割の図の節が無い・種類が違う・図も該当なしも無いは error。graph と %% の注釈行は受け付ける', () => {
  const noUi = documentFor('ui').replace('## 画面遷移図', '## 画面の流れ');
  assert.deepEqual(errors(productDocumentShape(noUi, 'ui')), ['missing-section']);
  assert.deepEqual(errors(productDocumentShape(documentFor('ui', { replace: { 画面遷移図: '```mermaid\nsequenceDiagram\n  a->>b: x\n```' } }), 'ui')), ['diagram-kind']);
  assert.deepEqual(errors(productDocumentShape(documentFor('data', { replace: { ER図: '```mermaid\nflowchart TD\n  a --> b\n```' } }), 'data')), ['diagram-kind']);
  assert.deepEqual(errors(productDocumentShape(documentFor('functions', { replace: { 状態遷移図: '```mermaid\nstateDiagram\n  [*] --> a\n```' } }), 'functions')), ['diagram-kind'], 'v2 でない stateDiagram');
  assert.deepEqual(errors(productDocumentShape(documentFor('interfaces', { replace: { やりとりの流れ: '図は後で描く。' } }), 'interfaces')), ['diagram-kind']);
  assert.deepEqual(errors(productDocumentShape(documentFor('architecture', { replace: { 構成図: '```text\nflowchart LR\n```' } }), 'architecture')), ['diagram-kind'], 'mermaid でない囲み');
  assert.deepEqual(errors(productDocumentShape(documentFor('architecture', { replace: { 構成図: '```mermaid\n```' } }), 'architecture')), ['diagram-kind'], '空の図');
  // 正例: graph（flowchart の旧い書き方）・%% の注釈行と空行・Mermaid の設定ブロック・~~~ の囲み・2 つの図。
  for (const diagram of ['```mermaid\ngraph LR\n  a --> b\n```', '```mermaid\n%% 画面ID は表と同じ\n\nflowchart TD\n  a --> b\n```', '```mermaid\n---\ntitle: 構成\n---\nflowchart LR\n  a --> b\n```', '~~~mermaid\nflowchart TD\n  a --> b\n~~~', '```mermaid\nflowchart TD\n  a --> b\n```\n\n```mermaid\nflowchart LR\n  c --> d\n```']) {
    assert.deepEqual(productDocumentShape(documentFor('architecture', { replace: { 構成図: diagram } }), 'architecture'), [], diagram);
  }
  assert.deepEqual(errors(productDocumentShape(documentFor('architecture', { replace: { 構成図: '```mermaid\nflowchart TD\n  a --> b\n```\n\n```mermaid\nerDiagram\n```' } }), 'architecture')), ['diagram-kind'], '2 つ目の図の種類が違う');
});

test('unclosed-fence: 閉じていない囲みは error', () => {
  const text = documentFor('ui', { replace: { 画面遷移図: '```mermaid\nflowchart TD\n  a --> b' } });
  assert.ok(errors(productDocumentShape(text, 'ui')).includes('unclosed-fence'));
  const tests = documentFor('tests', { body: '```text\n例' });
  assert.ok(errors(productDocumentShape(tests, 'tests')).includes('unclosed-fence'));
  assert.deepEqual(productDocumentShape(documentFor('tests', { body: '````text\n```\n中の囲み\n```\n````' }), 'tests'), [], '長い囲みの中の短い囲み');
});

test('decision-table: 「条件」で始まる列と「結果」で始まる列が要る。該当なし（理由）は受け付ける', () => {
  for (const table of ['| 規則 | 在庫 | 結果 |\n|---|---|---|\n| R1 | あり | 受付 |', '| 規則 | 条件 | 処理 |\n|---|---|---|\n| R1 | あり | 受付 |', '表は後で書く。']) {
    assert.deepEqual(errors(productDocumentShape(documentFor('functions', { replace: { ディシジョンテーブル: table } }), 'functions')), ['decision-table'], table);
  }
  assert.deepEqual(productDocumentShape(documentFor('functions', { replace: { ディシジョンテーブル: '| 規則 | 条件1: 在庫 | 条件2: 会員 | 結果: 受付 | 結果: 通知 |\n|---|---|---|---|---|\n| R1 | あり | はい | する | しない |' } }), 'functions'), []);
  assert.deepEqual(productDocumentShape(documentFor('functions', { replace: { ディシジョンテーブル: '該当なし（条件の組み合わせで結果が変わる規則が無い）' } }), 'functions'), []);
});

test('not-applicable-reason: 理由の無い「該当なし」は error。「該当なし（理由）」は図の代わりに受け付ける', () => {
  for (const line of ['該当なし', '該当なし。', '該当なし（）', '- 該当なし', '該当なし（ ）']) {
    assert.ok(errors(productDocumentShape(documentFor('functions', { replace: { 状態遷移図: line } }), 'functions')).includes('not-applicable-reason'), line);
  }
  for (const line of ['該当なし（業務データに状態が無い）', '- 該当なし（状態を持たない）', '**該当なし（状態を持たない）**', '該当なし(状態を持たない)']) {
    assert.deepEqual(productDocumentShape(documentFor('functions', { replace: { 状態遷移図: line } }), 'functions'), [], line);
  }
  assert.deepEqual(productDocumentShape(documentFor('interfaces', { replace: { やりとりの流れ: '該当なし（外部とのやりとりが無い）' } }), 'interfaces'), []);
});

test('history-in-body: 本文の日付付きの箇条書き・「から変更」「変更前」は warning。履歴・質問台帳・囲み・表・今の設計の説明は拾わない', () => {
  for (const body of ['- 2026-10-22: 締め日を変更した', '- 2026/10/01 項目を追加', '1. 2026年10月1日 画面を分けた', '- **2026-10-22** 変更', '締め日は月末から 20 日に変更した。', '旧は一覧だったが、詳細画面から変更（10 月）。', '変更前は CSV で受け取っていた。']) {
    const findings = productDocumentShape(documentFor('tests', { body }), 'tests');
    assert.deepEqual(codes(findings), ['history-in-body'], body);
    assert.equal(findings[0].level, 'warning');
    assert.equal(findings[0].line, 11);
  }
  for (const body of ['一覧画面から変更できる。', '監査ログに変更前の値と変更後の値を残す。', '| 項目 | 説明 |\n|---|---|\n| 変更前の値 | 2026-10-22 から変更した値 |', '```text\n- 2026-10-22 例\n```', '> 2026-10-22 から変更した', '`- 2026-10-22 から変更した` は書かない。', '<!-- 2026-10-22 から変更した -->', '- 締め日: 毎月 20 日（2026-10-22 時点の運用）', '利用者が値を変更する。']) {
    assert.deepEqual(productDocumentShape(documentFor('tests', { body }), 'tests'), [], body);
  }
  const ledger = '<!-- intake-answers:start -->\n## 確認済みの回答 — 正本の質問台帳\n\n- 2026-10-22 締め日を月末から変更した\n<!-- intake-answers:end -->';
  assert.deepEqual(productDocumentShape(documentFor('requirements', { after: ledger }), 'requirements'), []);
  assert.deepEqual(productDocumentShape(documentFor('tests', { history: `${HISTORY}\n| 2026-10-23 | 締め日を月末から 20 日に変更した | 判断 | FN-01 |` }), 'tests'), []);
});

async function intakeProject(t) {
  const root = await scratch(t, 'harness-doc-shape-intake-');
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  const m = await createIntake(root, { name: '売上', title: '売上管理', summary: '商品を登録し売上を集計する', workload: ['rich-app', 'lakebase', 'api'] });
  return { root, m };
}

test('役割 benchmark: 形 2 の印と末尾の変更の履歴は求め、図の節は求めない。requirements 扱いだと missing-section になる（役割の切り分けが要る理由）', () => {
  const table = '## ベンチマーク\n\n| ID | 問い | 正解の出し方 | 対象の出し方 | 言い換え | 期待する結果 |\n|---|---|---|---|---|---|\n| BM-01 | 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |';
  const benchmark = ({ frontMatter = 'id: x\nstatus: proposed\ndoc_format: 2', history = HISTORY } = {}) => [`---\n${frontMatter}\n---`, '', '# 売上分析 — ベンチマーク', '', table, '', history, ''].join('\n');
  // 図の節が無くても、形 2 の印と履歴があれば指摘 0。
  assert.deepEqual(productDocumentShape(benchmark(), 'benchmark'), []);
  // 履歴の無い形 2 は missing-history の error。
  assert.deepEqual(errors(productDocumentShape(benchmark({ history: '' }), 'benchmark')), ['missing-history']);
  // doc_format の無いベンチマークは legacy の warning だけ。
  const legacy = productDocumentShape(benchmark({ frontMatter: 'id: x\nstatus: proposed' }), 'benchmark');
  assert.deepEqual(legacy.map(item => [item.level, item.code]), [['warning', 'legacy']]);
  // 同じ文書を requirements として検査すると、業務の流れの節が無いので missing-section になる。
  assert.deepEqual(errors(productDocumentShape(benchmark(), 'requirements')), ['missing-section']);
  // 役割の切り分けは path の末尾「-ベンチマーク.md」で決まる（「.」は任意の 1 文字ではない）。
  assert.equal(documentShapeRole('docs/product/requirements/売上分析-ベンチマーク.md', 'requirements'), 'benchmark');
  assert.equal(documentShapeRole('docs/product/requirements/売上分析-ベンチマークxmd', 'requirements'), 'requirements');
  assert.equal(documentShapeRole('docs/product/functions/売上分析-ベンチマーク.md', 'functions'), 'functions');
});

test('intake create（画面・外部IF あり）で作った全種の文書と testspec draft の出力は error 0・warning 0', async t => {
  const { root, m } = await intakeProject(t);
  const { files } = await productDocumentFiles(root);
  const roles = new Set(files.map(file => file.role));
  for (const role of ['requirements', 'functions', 'ui', 'interfaces', 'tests', 'architecture', 'data']) assert.ok(roles.has(role), `${role} の文書がある: ${files.map(f => f.path).join(', ')}`);
  for (const { path, role } of files) assert.deepEqual(productDocumentShape(await readFile(join(root, path), 'utf8'), documentShapeRole(path, role)), [], path);
  // 要件定義に添えるベンチマークも形 2 で作られ、図の節を求めない役割で検査される。
  const benchmark = files.find(file => file.path.endsWith('-ベンチマーク.md'));
  assert.ok(benchmark, 'ベンチマークがある');
  assert.equal(documentShapeRole(benchmark.path, benchmark.role), 'benchmark');
  assert.equal(documentShapeRole('docs/product/requirements/売上-要件定義.md', 'requirements'), 'requirements');
  assert.ok(isCurrentDocumentFormat(await readFile(join(root, benchmark.path), 'utf8')), 'ベンチマークは doc_format: 2');
  // 回答を記録した後（質問台帳が履歴の後ろに付く）も指摘 0。
  for (const q of m.questions) await answerAsHuman(root, { id: m.id, question: q.id, answer: '合成fixtureでの確認用回答', actor: 'test-user' });
  assert.deepEqual(productDocumentShape(await readFile(join(root, m.artifacts.requirementPath), 'utf8'), 'requirements'), []);
  await put(root, 'tests/stock.test.mjs', "test('在庫を読める', () => {});\n");
  const draft = await draftTestSpec(root, { feature: '在庫', requirement: m.artifacts.requirementPath, fromTests: ['tests'] });
  assert.deepEqual(productDocumentShape(await readFile(join(root, draft.path), 'utf8'), 'tests'), []);
  const report = await inspectProductDocuments(root);
  assert.deepEqual({ legacy: report.legacy, errors: report.errors, warnings: report.warnings }, { legacy: [], errors: [], warnings: [] });
  assert.equal(renderDocumentWarnings(report), null);
});

test('productDocumentFiles: 役割のフォルダーだけを数え、README.md・standards・intake・decisions とリンクは数えない', async t => {
  const root = await scratch(t);
  for (const path of ['docs/product/README.md', 'docs/product/standards/QUALITY.md', 'docs/product/intake/x.md', 'docs/product/decisions/ADR-0001.md', 'docs/product/requirements/README.md', 'docs/product/knowledge/k.md', 'docs/product/functions/memo.txt']) await put(root, path, '# x\n');
  await put(root, 'docs/product/requirements/a.md', '# a\n');
  await put(root, 'docs/product/functions/sub/b.md', '# b\n');
  const { files, skipped } = await productDocumentFiles(root);
  assert.deepEqual(files, [{ path: 'docs/product/functions/sub/b.md', role: 'functions' }, { path: 'docs/product/requirements/a.md', role: 'requirements' }]);
  assert.deepEqual(skipped, []);
  assert.deepEqual(await productDocumentFiles(await scratch(t)), { files: [], skipped: [] }, 'docs/product が無ければ 0 件');
});

// ---- 案件の check ----
// check 全体を動かすため、配布の管理対象のファイルだけを一時フォルダーに写す（git-state.test.mjs の harnessCopy と同じ考え方）。
const CHECK_ROOT_FILES = new Set(['README.md', 'package.json', 'package-lock.json']);
const CHECK_PLACEHOLDERS = ['docs/product/README.md', 'docs/product/standards/DATABRICKS.md', 'docs/product/standards/FRONTEND.md', 'docs/product/standards/QUALITY.md', 'docs/product/standards/SECURITY.md'];
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', '.venv', 'venv', '.databricks', '__pycache__', '.pytest_cache']);
const PROJECT_DIRECTORIES = new Set(['apps', 'work', '.harness', 'tmp', 'test-results', 'playwright-report', 'docs/product']);
// .claude/skills・.github/skills は階層ごと管理対象と判定されるが、案件独自の skill も置ける。写すのは正本（SKILL_SOURCES）に
// 同じ相対パスのファイルがある生成物だけにする（案件独自の skill を写すと、写しの check が「skill の一覧が正本と違う」で落ちる。
// git-state.test.mjs の copyManaged と同じ扱い）。
const SKILL_TARGETS = ['.claude/skills/', '.github/skills/'];
const SKILL_SOURCES = ['harness/skills', 'vendor/databricks-skills'];
function generatedSkillWithoutSource(source, path) {
  const target = SKILL_TARGETS.find((prefix) => path.startsWith(prefix));
  return Boolean(target) && !SKILL_SOURCES.some((base) => existsSync(join(source, base, path.slice(target.length))));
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
function runCheck(scratchRoot, root) {
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  const env = { ...Object.fromEntries(inherited), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratchRoot, 'gitconfig'), GIT_CEILING_DIRECTORIES: scratchRoot };
  return spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'check'], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env });
}

test('check: 形 2 の error は失敗（stderr の "- <path>: <内容>"・終了コード 1）。旧形式だけなら成功のまま stdout に警告。ハーネス本体では何も出ない', async t => {
  const scratchRoot = await scratch(t, 'harness-doc-shape-check-');
  await writeFile(join(scratchRoot, 'gitconfig'), '');
  const root = join(scratchRoot, 'harness');
  await copyManaged(repository, root);
  for (const path of CHECK_PLACEHOLDERS) await put(root, path, '# 試験用の代わりの文書（check は存在だけを確かめる）\n');

  // ハーネス本体の形（役割のフォルダーが無い）: 設計書の警告も指摘も出ない。
  const clean = runCheck(scratchRoot, root);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stdout.trim(), 'Harness check passed.');

  // 旧形式だけ: 成功のまま、stdout に件数と手順の警告。"- " 行にしない。
  await put(root, 'docs/product/requirements/受注-要件定義.md', '---\nid: x\nstatus: draft\n---\n# 受注\n\n- 2026-10-01 変更した\n');
  await put(root, 'docs/product/functions/受注-機能設計.md', '# 受注 — 機能設計書\n');
  const legacy = runCheck(scratchRoot, root);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.stderr, '');
  const lines = legacy.stdout.trim().split(/\r?\n/);
  assert.equal(lines[0], '警告: 旧形式の設計書 2 件（作り直しの手順: docs/harness/operations/DOCUMENT_REFORMAT.md）');
  assert.deepEqual(lines.slice(1, 3), ['  docs/product/functions/受注-機能設計.md', '  docs/product/requirements/受注-要件定義.md']);
  assert.equal(lines.at(-1), 'Harness check passed.');
  assert.ok(!lines.some(line => line.startsWith('- ')), legacy.stdout);

  // 形 2 の本文に経緯らしき記述: stdout の警告だけで成功。
  await put(root, 'docs/product/tests/受注-テスト仕様.md', documentFor('tests', { body: '- 2026-10-22 層 3 を追加した' }));
  const warned = runCheck(scratchRoot, root);
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stdout, /^警告: 設計書の本文に経緯らしき記述 1 件/m);
  assert.match(warned.stdout, /^ {2}docs\/product\/tests\/受注-テスト仕様\.md: 本文に経緯らしき記述/m);

  // 形 2 の error: 失敗。stderr の指摘の一覧に "- <path>: <内容>"。
  await put(root, 'docs/product/ui/受注-画面設計.md', documentFor('ui', { replace: { 画面遷移図: '該当なし' }, history: '' }));
  const failed = runCheck(scratchRoot, root);
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /^Harness check failed:/m);
  const problems = failed.stderr.split(/\r?\n/).filter(line => line.startsWith('- '));
  assert.ok(problems.some(line => /^- docs\/product\/ui\/受注-画面設計\.md: 末尾の「## 変更の履歴」の節が無い/.test(line)), problems.join('\n'));
  assert.ok(problems.some(line => /^- docs\/product\/ui\/受注-画面設計\.md: 「## 画面遷移図」の「該当なし」に理由が無い/.test(line)), problems.join('\n'));
  assert.ok(!problems.some(line => line.includes('受注-要件定義.md')), '旧形式は指摘にしない');
  assert.match(failed.stdout, /^警告: 旧形式の設計書 2 件/m);
  assert.doesNotMatch(failed.stdout, /Harness check passed/);
});

test('check の試験の写し: 案件独自の skill（.github/skills・.claude/skills にあり正本が無いもの）は写さず、写しの check が通る', async t => {
  const scratchRoot = await scratch(t, 'harness-doc-shape-skill-');
  await writeFile(join(scratchRoot, 'gitconfig'), '');
  const project = join(scratchRoot, 'project');
  await copyManaged(repository, project);
  for (const path of ['.github/skills/product-only/SKILL.md', '.claude/skills/product-only/SKILL.md']) await put(project, path, '---\nname: product-only\ndescription: 案件独自の skill\n---\n');
  const root = join(scratchRoot, 'harness');
  await copyManaged(project, root);
  for (const path of CHECK_PLACEHOLDERS) await put(root, path, '# 試験用の代わりの文書（check は存在だけを確かめる）\n');
  for (const path of ['.github/skills/product-only', '.claude/skills/product-only']) assert.ok(!existsSync(join(root, path)), `案件独自の skill を写さない: ${path}`);
  for (const path of ['.github/skills/build-work/SKILL.md', '.claude/skills/build-work/SKILL.md']) assert.ok(existsSync(join(root, path)), `正本のある skill の生成物は写す: ${path}`);
  const result = runCheck(scratchRoot, root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'Harness check passed.');
});
