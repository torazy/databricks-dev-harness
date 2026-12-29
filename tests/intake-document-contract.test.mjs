import './helpers/real-node-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createIntake, intakeWork } from '../tools/lib/intake.mjs';
import { answerAsHuman, approveAsHuman, expandBriefIntake } from './helpers/intake-human.mjs';
import { acceptanceIds } from '../tools/lib/acceptance.mjs';
import { inspectProject, documentItems, PROJECT_ROLES } from '../tools/lib/project-index.mjs';
import { createTask } from '../tools/lib/tasks.mjs';
import { uiCommand } from '../tools/lib/ui-contract.mjs';
import { parseFrontmatter, readJson, sha256 } from '../tools/lib/shared.mjs';
import { approveLoopGate, initLoop, setLoopGate } from '../tools/lib/loop.mjs';
import { designHeadings } from '../tools/lib/drive.mjs';
import { productDocumentShape } from '../tools/lib/document-shape.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

async function fixture(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, 'harness-doc-contract-'));
  t.after(async () => {
    assert.ok(root.startsWith(parent + sep)); assert.match(root.slice(parent.length + 1), /^harness-doc-contract-/);
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  return root;
}
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
const create = (root, title, extra = {}) => createIntake(root, { title, summary: '合成受付。実資源へのアクセスはしない。', workload: ['api'], ...extra });

test('new filenames retain Japanese meaning and case, include document kind and never overwrite another intake', async t => {
  const root = await fixture(t);
  for (const title of ['売上管理', '売上API', '在庫API', '予算管理2026', 'sales']) {
    const m = await create(root, title);
    assert.equal(m.artifacts.requirementPath, `docs/product/requirements/${title}-要件定義.md`);
    assert.equal(m.artifacts.functionsPath, `docs/product/functions/${title}-機能設計.md`);
    assert.equal(m.artifacts.testsPath, `docs/product/tests/${title}-テスト仕様.md`);
    assert.equal(m.artifacts.planPath, `work/plans/${title}-実行計画.md`);
    // 全体設計は製品に1つ。
    assert.equal(m.artifacts.architecturePath, 'docs/product/architecture/全体設計.md');
    const bytes = await readFile(join(root, m.artifacts.requirementPath));
    // 同じ題名は続きの依頼として案内し、同じ名前を明示しても上書きしない。
    await assert.rejects(create(root, title), /同じ題名の依頼が既にあります/);
    // 英数字だけの名前は、英数字だけの題名の時に使える（日本語の題名には日本語の名前）。
    await assert.rejects(create(root, JAPANESE.test(title) ? '別の題名' : 'another title', { name: title }), /上書き/);
    assert.deepEqual(await readFile(join(root, m.artifacts.requirementPath)), bytes);
  }
});

test('題名の「/」は名前の区切りに置き換え、--name の path区切りだけを拒否する', async t => {
  const root = await fixture(t);
  const m = await create(root, '売上/在庫の管理');
  assert.equal(m.artifacts.requirementPath, 'docs/product/requirements/売上-在庫の管理-要件定義.md');
  await assert.rejects(create(root, '題名', { name: '売上/在庫' }), /--name/);
});

test('unsafe, ambiguous and overlong names do not silently become work or truncated aliases', async t => {
  const root = await fixture(t);
  for (const name of ['...', '!!!', '../outside', 'a/b', 'a\\b', 'con', 'LPT1', 'a'.repeat(49), '売上'.repeat(25)]) {
    // 英数字だけの名前は英数字の題名で試す（日本語の題名では、別の理由（英字の名前）で止まるため）。
    await assert.rejects(create(root, JAPANESE.test(name) ? '題名' : 'title', { name }), /name|名前/i, name);
  }
  const m = await create(root, 'Ｓａｌｅｓ 管理');
  assert.match(m.artifacts.requirementPath, /\/Sales-管理-要件定義\.md$/);
  // 大文字小文字・全角半角だけが違う題名は同じ依頼として案内する。
  await assert.rejects(create(root, 'sales 管理'), /同じ題名/);
  // 大文字小文字だけが違う名前は、OSに関係なく同じ名前として衝突を検出する。
  await assert.rejects(create(root, '別の題名', { name: 'sales-管理' }), /上書き/);
});

test('2件目以降の依頼は製品に1つの文書を重複して作らず、既存の文書を変更しない', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ name: 'sales-operations', displayName: '売上オペレーション' }));
  const first = await create(root, '売上管理', { workload: ['rich-app', 'lakebase'] });
  const shared = ['architecturePath', 'dataPath', 'environmentsPath', 'runbooksPath'].map(key => first.artifacts[key]);
  assert.deepEqual(shared, ['docs/product/architecture/全体設計.md', 'docs/product/data/データ設計.md', 'docs/product/environments/環境設計.md', 'docs/product/runbooks/運用手順.md']);
  assert.match(await readFile(join(root, shared[0]), 'utf8'), /^# 売上オペレーション — 全体設計書$/m);
  const before = await Promise.all(shared.map(path => readFile(join(root, path))));
  const second = await create(root, '在庫API', { workload: ['api', 'lakebase'] });
  for (const [index, key] of ['architecturePath', 'dataPath', 'environmentsPath', 'runbooksPath'].entries()) {
    assert.equal(second.artifacts[key], shared[index]);
    assert.deepEqual(await readFile(join(root, shared[index])), before[index], key);
  }
  assert.deepEqual(second.createdDocuments.sort(), ['docs/product/functions/在庫API-機能設計.md', 'docs/product/interfaces/在庫API-外部インターフェース設計.md', 'docs/product/requirements/在庫API-ベンチマーク.md', 'docs/product/requirements/在庫API-要件定義.md', 'docs/product/tests/在庫API-テスト仕様.md']);
  for (const directory of ['architecture', 'data', 'environments', 'runbooks']) {
    assert.deepEqual((await readdir(join(root, 'docs/product', directory))).filter(name => name.endsWith('.md')).length, 1, directory);
  }
  // 画面の無いAPIの機能に画面設計は作らない。画面だけの機能に外部インターフェース設計は作らない。
  assert.equal(second.artifacts.uiPath, undefined);
  assert.equal(first.artifacts.interfacesPath, undefined);
  // 要件定義から関連する文書へたどれる。
  const requirement = await readFile(join(root, second.artifacts.requirementPath), 'utf8');
  assert.match(requirement, /\[在庫API-機能設計\]\(\.\.\/functions\/在庫API-機能設計\.md\)/);
  assert.match(requirement, /\[在庫API-テスト仕様\]\(\.\.\/tests\/在庫API-テスト仕様\.md\)/);
  assert.match(requirement, /\[全体設計\]\(\.\.\/architecture\/全体設計\.md\)/);
});

test('IDは製品内の連番で読みやすく、依頼をまたいで重複しない', async t => {
  const root = await fixture(t);
  const first = await create(root, '売上管理', { workload: ['rich-app', 'lakebase'] });
  const second = await create(root, '在庫API', { workload: ['api', 'lakebase'] });
  assert.deepEqual(first.documentIds, { REQ: ['REQ-01'], AC: ['AC-01', 'AC-02'], FN: ['FN-01'], TC: ['TC-01'], PLAN: ['PLAN-01'], UI: ['UI-01'], ARC: ['ARC-01'], DATA: ['DATA-01'], ENV: ['ENV-01'], OPS: ['OPS-01'] });
  assert.deepEqual(second.documentIds, { REQ: ['REQ-02'], AC: ['AC-03', 'AC-04'], FN: ['FN-02'], TC: ['TC-02'], PLAN: ['PLAN-02'], IF: ['IF-01'] });
  assert.deepEqual(acceptanceIds(await readFile(join(root, second.artifacts.requirementPath), 'utf8')), ['AC-03', 'AC-04']);
  for (const m of [first, second]) for (const path of m.createdDocuments) {
    for (const id of (await readFile(join(root, path), 'utf8')).matchAll(/harness:item ([A-Z0-9-]+)/g)) assert.match(id[1], /^[A-Z]+-\d{2,}$/, path);
  }
});

test('旧形式のプロジェクトでは、既存の設計書を製品に1つの文書として使い、変更しない', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'docs/product/architecture'), { recursive: true });
  await writeFile(join(root, 'docs/product/architecture/売上管理-全体設計.md'), '<!-- harness:item ARC-NOLDNAMESPACE01 -->\n# 旧形式の全体設計\n');
  const m = await create(root, '在庫API');
  assert.equal(m.artifacts.architecturePath, 'docs/product/architecture/売上管理-全体設計.md');
  assert.equal(await readFile(join(root, m.artifacts.architecturePath), 'utf8'), '<!-- harness:item ARC-NOLDNAMESPACE01 -->\n# 旧形式の全体設計\n');
  assert.deepEqual(await readdir(join(root, 'docs/product/architecture')), ['売上管理-全体設計.md']);
  // 旧形式の記号列のIDと、新しい連番は共存できる。
  assert.equal(m.documentIds.REQ[0], 'REQ-01');
});

test('legacy named artifacts cause a non-destructive collision rather than duplicate canonical docs', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'docs/product/requirements'), { recursive: true });
  await writeFile(join(root, 'docs/product/requirements/orders.md'), '旧正本。改名しない。');
  // 英数字の旧名（orders）は英数字の題名の依頼で照合する（日本語の題名に英字の --name は渡せない）。
  await assert.rejects(create(root, 'Orders', { name: 'orders' }), /上書き/);
  assert.deepEqual(await readdir(join(root, 'docs/product/requirements')), ['orders.md']);
});

test('old automatic filename alias is preserved when the old name is derived exactly from the title', async t => {
  const root = await fixture(t), path = `docs/product/architecture/product-${sha256('売上管理').slice(0, 10)}.md`;
  await mkdir(join(root, path, '..'), { recursive: true });
  await writeFile(join(root, path), '旧設計を勝手に移さない。');
  await assert.rejects(create(root, '売上管理'), /上書き/);
  assert.equal(await readFile(join(root, path), 'utf8'), '旧設計を勝手に移さない。');
});

test('英数字だけを残すと同じになる旧版の名前（売上API→api）では、別の機能を止めず、同じ題名の依頼だけを案内する', async t => {
  const root = await fixture(t);
  // 0.8.3が「売上API」に作った文書と依頼記録。
  for (const [path, text] of [['docs/product/requirements/api.md', '---\ntitle: 売上API\n---\n# 売上API — 要件定義書\n\n- AC-01: 旧契約。\n'], ['docs/product/architecture/api.md', '# 売上API — 設計\n'], ['work/plans/api.md', '# 計画\n']]) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await mkdir(join(root, 'docs/product/intake/20260901-000000-000-api'), { recursive: true });
  await writeFile(join(root, 'docs/product/intake/20260901-000000-000-api/intake.json'), JSON.stringify({ id: '20260901-000000-000-api', sessionId: '20260901-000000-000-api-delivery', title: '売上API', artifacts: {} }));
  const other = await create(root, '在庫API');
  assert.equal(other.artifacts.requirementPath, 'docs/product/requirements/在庫API-要件定義.md');
  await assert.rejects(create(root, '売上API'), /同じ題名の依頼が既にあります（20260901-000000-000-api）/);
  assert.equal(await readFile(join(root, 'docs/product/architecture/api.md'), 'utf8'), '# 売上API — 設計\n');
  // 旧版の AC-01 と重ならない番号を割り当てる（目印の行が無くても読む）。
  assert.deepEqual(other.documentIds.AC, ['AC-02', 'AC-03']);
});

test('表や本文に足したID（目印の行なし）とも重ならない番号を割り当てる', async t => {
  const root = await fixture(t);
  const first = await create(root, '売上管理', { workload: ['rich-app', 'lakebase'] });
  const functions = join(root, first.artifacts.functionsPath), requirement = join(root, first.artifacts.requirementPath);
  await writeFile(functions, (await readFile(functions, 'utf8')).replace(/(\| FN-01 \|[^\n]*\n)/, '$1| FN-02 | 売上の訂正 | 未確定 | 未確定 | 未確定 | AC-03 | 未確定 |\n'));
  await writeFile(requirement, (await readFile(requirement, 'utf8')).replace(/(- AC-02: [^\n]*\n)/, '$1- AC-03: 訂正の履歴が残る。\n'));
  const second = await create(root, '在庫API', { workload: ['api'] });
  assert.deepEqual(second.documentIds.FN, ['FN-03']);
  assert.deepEqual(second.documentIds.AC, ['AC-04', 'AC-05']);
});

test('intake が作った機能設計の「機能一覧と業務規則」の節に AC-01 と AC-02 があり、drive の見出しの選び方が AC-02 でその節を返す', async t => {
  const root = await fixture(t);
  const m = await create(root, '売上管理', { workload: ['rich-app', 'lakebase'] });
  assert.deepEqual(m.documentIds.AC, ['AC-01', 'AC-02']);
  const text = await readFile(join(root, m.artifacts.functionsPath), 'utf8');
  const section = h2Sections(text).find(candidate => candidate.title === '機能一覧と業務規則');
  assert.ok(section, '機能一覧と業務規則の節がある');
  assert.match(section.body, /^\| FN-01 \| 未確定 \| 未確定 \| 未確定 \| 未確定 \| AC-01, AC-02 \| 未確定 \|$/m);
  assert.deepEqual(designHeadings(text, ['AC-02']), ['機能一覧と業務規則']);
  assert.deepEqual(designHeadings(text, ['AC-01']), ['機能一覧と業務規則']);
});

test('テスト仕様書は機能ごとに作り、TC は表に足した番号とも重ならず、索引の役割・承認の対象は変えない', async t => {
  const root = await fixture(t);
  const first = await create(root, '売上管理', { workload: ['rich-app', 'lakebase'] });
  assert.equal(first.artifacts.testsPath, 'docs/product/tests/売上管理-テスト仕様.md');
  assert.ok(first.createdDocuments.includes(first.artifacts.testsPath));
  // 全体の索引（work/project.json）に tests の役割はまだ無いため、documentRoles には載せない（既存案件の索引の検査を止めない）。
  assert.equal(first.documentRoles.tests, undefined);
  assert.ok(!Object.keys(PROJECT_ROLES).includes('tests'));
  // 表に足した TC（目印の行なし）とも重ならない番号を割り当てる。
  const tests = join(root, first.artifacts.testsPath);
  await writeFile(tests, (await readFile(tests, 'utf8')).replace(/(\| TC-01 \|[^\n]*\n)/, '$1| TC-02 | 2 | AC-02 | local | 未確定 | 未確定 | 未確定 | 未確定 | 未作成 |\n'));
  const second = await create(root, '在庫API', { workload: ['api', 'lakebase'] });
  assert.deepEqual(second.documentIds.TC, ['TC-03']);
  assert.match(await readFile(join(root, second.artifacts.testsPath), 'utf8'), /^\| TC-03 \| 2 \| AC-03 \| local \| 未確定 \| 未確定 \| 未確定 \| 未確定 \| 未作成 \|$/m);
  // 全体設計の「設計文書の案内」からテスト仕様へたどれる。「機能の一覧」の列は増やさない。
  const overview = await readFile(join(root, first.artifacts.architecturePath), 'utf8');
  assert.match(overview, /^\| [^|]*テスト[^|]* \| `docs\/product\/tests\/<機能名>-テスト仕様\.md` \|$/m);
  assert.match(overview, /^\| 機能 \| 対象の種類 \| 要件定義 \| 機能設計 \|$/m);
  // 承認（product-intent）の対象は要件定義・機能設計・ベンチマーク（要件定義の一部）。テスト仕様は含めず、足しても古くならない。
  for (const q of second.questions) await answerAsHuman(root, { id: second.id, question: q.id, answer: '合成の回答', actor: 'fixture' });
  const approved = await approveAsHuman(root, { id: second.id, actor: 'fixture', evidence: '合成の判断' });
  assert.deepEqual(Object.keys(approved.approval.artifactHashes).sort(), [second.artifacts.functionsPath, second.artifacts.requirementPath, second.artifacts.benchmarkPath].sort());
  assert.ok(!Object.hasOwn(approved.approval.artifactHashes, second.artifacts.testsPath));
});

test('共有文書を分割・改名しても、ほかの依頼の回答・承認は止まらず、空の正本を作り直さない', async t => {
  const root = await fixture(t);
  const first = await create(root, '売上管理', { workload: ['rich-app', 'lakebase'] });
  const second = await create(root, '在庫API', { workload: ['api', 'lakebase'] });
  const data = join(root, 'docs/product/data');
  const text = await readFile(join(data, 'データ設計.md'), 'utf8');
  await writeFile(join(data, '売上データ.md'), text); await writeFile(join(data, '在庫データ.md'), text.replace('DATA-01', 'DATA-02'));
  await rm(join(data, 'データ設計.md'));
  await rename(join(root, first.artifacts.architecturePath), join(root, 'docs/product/architecture/売上オペレーション-全体設計.md'));
  for (const q of second.questions) await answerAsHuman(root, { id: second.id, question: q.id, answer: '合成の回答', actor: 'fixture' });
  const approved = await approveAsHuman(root, { id: second.id, actor: 'fixture', evidence: '合成の判断' });
  // 承認はこの機能の要件・機能設計・ベンチマークに結び付き、製品に1つの全体設計は含めない。
  assert.deepEqual(Object.keys(approved.approval.artifactHashes).sort(), [second.artifacts.functionsPath, second.artifacts.requirementPath, second.artifacts.benchmarkPath].sort());
  const third = await create(root, '発注', { workload: ['api', 'lakebase'] });
  assert.deepEqual((await readdir(data)).sort(), ['在庫データ.md', '売上データ.md']);
  assert.equal(third.artifacts.dataPath, undefined);
  assert.deepEqual(third.sharedCandidates.data, ['docs/product/data/在庫データ.md', 'docs/product/data/売上データ.md']);
  assert.equal(third.artifacts.architecturePath, 'docs/product/architecture/売上オペレーション-全体設計.md');
  const requirement = await readFile(join(root, third.artifacts.requirementPath), 'utf8');
  assert.match(requirement, /データ設計: \[在庫データ\]\(\.\.\/data\/在庫データ\.md\)、\[売上データ\]\(\.\.\/data\/売上データ\.md\)（複数あります/);
  assert.match(await readFile(join(root, third.artifacts.planPath), 'utf8'), /データ設計が複数あります/);
  // 新しいDATAの番号は、分割後の文書の番号とも重ならない。
  assert.equal(third.documentIds.DATA, undefined);
});

test('0.8系で機能ごとに作った設計書が複数ある場合は、全体設計を新しく作らず既存をすべて参照する', async t => {
  const root = await fixture(t);
  for (const name of ['product-cb71c78026', 'inventory-api']) {
    await mkdir(join(root, 'docs/product/architecture'), { recursive: true });
    await writeFile(join(root, `docs/product/architecture/${name}.md`), `# 旧設計 ${name}\n\n- AC-01: 旧契約。\n`);
  }
  const m = await create(root, '在庫照会');
  assert.deepEqual((await readdir(join(root, 'docs/product/architecture'))).sort(), ['inventory-api.md', 'product-cb71c78026.md']);
  assert.equal(m.artifacts.architecturePath, undefined);
  assert.deepEqual(m.sharedCandidates.architecture, ['docs/product/architecture/inventory-api.md', 'docs/product/architecture/product-cb71c78026.md']);
  assert.ok(!m.createdDocuments.some(path => path.includes('/architecture/')));
  // 作業記録の設計の参照は、この機能の機能設計。
  assert.match(await readFile(join(root, m.artifacts.sessionPath), 'utf8'), /^architecture: docs\/product\/functions\/在庫照会-機能設計\.md$/m);
  assert.match(await readFile(join(root, m.artifacts.planPath), 'utf8'), /全体設計が複数あります/);
});

test('依頼が作った作業記録と文書名のまま、画面の契約の下書きを作って検査できる（名前・IDで拒否されない）', async t => {
  const root = await fixture(t);
  for (const [title, name] of [['Sales', 'sales'], ['在庫管理', undefined]]) {
    const m = await create(root, title, { workload: ['rich-app', 'lakebase'], ...(name ? { name } : {}) });
    const contract = `docs/product/ui/${m.id}.json`;
    await uiCommand(root, 'ui-init', ['--contract', contract, '--session', m.sessionId, '--app-root', 'apps/demo']);
    const draft = JSON.parse(await readFile(join(root, contract), 'utf8'));
    assert.equal(draft.requirement.path, m.artifacts.requirementPath);
    assert.equal(draft.architecture.path, m.artifacts.functionsPath);
    // 下書きは未完成として止まるが、文書名・作業記録IDの形式では止まらない。
    await assert.rejects(uiCommand(root, 'ui-check', ['--contract', contract, '--phase', 'preview']), error => !/repository-relative path|invalid session/.test(error.message));
  }
});

test('旧版の依頼が1件の製品では、その機能の設計書を全体設計として扱わず、承認を古くしない', async t => {
  const root = await fixture(t);
  // 0.8.3が「Sales dashboard」に作った文書・依頼記録・作業記録（設計書に承認が結び付いている）。
  const legacy = { requirementPath: 'docs/product/requirements/sales-dashboard.md', architecturePath: 'docs/product/architecture/sales-dashboard.md', planPath: 'work/plans/sales-dashboard.md', sessionPath: 'work/sessions/legacy-delivery.md' };
  const design = '# Sales dashboard — 設計\n\n画面と集計の設計。\n';
  for (const [path, text] of [[legacy.requirementPath, '---\ntitle: Sales dashboard\n---\n# 要件\n\n## 受入条件\n\n- AC-01: 売上を表示する。\n'], [legacy.architecturePath, design], [legacy.planPath, '# 計画\n'],
    [legacy.sessionPath, `---\nid: legacy-delivery\nstatus: active\nrequirement: ${legacy.requirementPath}\narchitecture: ${legacy.architecturePath}\n---\n# 作業記録\n`]]) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await mkdir(join(root, 'docs/product/intake/legacy'), { recursive: true });
  await writeFile(join(root, 'docs/product/intake/legacy/intake.json'), JSON.stringify({ id: 'legacy', sessionId: 'legacy-delivery', title: 'Sales dashboard', artifacts: legacy, workloadSelection: { selectedIds: ['rich-app'] } }));
  const m = await create(root, '在庫API', { workload: ['api'] });
  // 旧版の設計書は変えず、製品全体の全体設計を新しく作る。
  assert.equal(m.artifacts.architecturePath, 'docs/product/architecture/全体設計.md');
  assert.equal(await readFile(join(root, legacy.architecturePath), 'utf8'), design);
  const overview = await readFile(join(root, m.artifacts.architecturePath), 'utf8');
  assert.match(overview, /\| Sales dashboard \| rich-app \| \[sales-dashboard\]\(\.\.\/requirements\/sales-dashboard\.md\) \| \[sales-dashboard\]\(sales-dashboard\.md\)（旧版の設計書） \|/);
  assert.match(overview, /\| 在庫API \| api \|/);
  const plan = await readFile(join(root, m.artifacts.planPath), 'utf8');
  assert.doesNotMatch(plan, /機能の一覧」に、この機能の行を足す/);
  assert.match(plan, /旧版の機能ごとの設計書（`docs\/product\/architecture\/sales-dashboard\.md`）は、その機能の承認に結び付いているため変更しない/);
});

test('全体の索引で対象外とした共有の役割は作らない', async t => {
  const root = await fixture(t);
  await mkdir(join(root, 'work'), { recursive: true });
  await writeFile(join(root, 'work/project.json'), JSON.stringify({ documents: [{ role: 'runbooks', path: null, reason: '試作のみで運用しない' }] }));
  const m = await create(root, '試算', { workload: ['analysis'] });
  assert.equal(m.artifacts.runbooksPath, undefined);
  await assert.rejects(readdir(join(root, 'docs/product/runbooks')), { code: 'ENOENT' });
  assert.match(await readFile(join(root, m.artifacts.requirementPath), 'utf8'), /運用手順: 対象外/);
});

test('two real generated document sets fit the existing project index without duplicate global IDs', async t => {
  const root = await fixture(t);
  const a = await create(root, '売上', { workload: ['rich-app', 'lakebase'] });
  const b = await create(root, '在庫API', { workload: ['api', 'lakebase'] });
  const documents = [], features = [], allIds = [];
  for (const m of [a, b]) {
    assert.ok(m.documentRoles, 'intake must expose semantic role/path mapping');
    for (const [role, path] of Object.entries(m.documentRoles)) {
      assert.ok(Object.values(m.artifacts).includes(path));
      // 製品に1つの文書は2件の依頼で共有されるため、索引には1回だけ登録する。
      if (documents.some(document => document.path === path)) continue;
      const content = await readFile(join(root, path), 'utf8');
      const ids = documentItems(content, role);
      assert.ok(ids.length, role); allIds.push(...ids);
      if (role === 'functions') features.push(...ids);
      documents.push({ role, path, reason: '' });
    }
    assert.match(await readFile(join(root, m.artifacts.requirementPath), 'utf8'), /status: draft/);
    assert.equal(m.approval, undefined);
    assert.equal(m.status, 'needs-answers');
    assert.equal(acceptanceIds(await readFile(join(root, m.artifacts.requirementPath), 'utf8')).length, 2);
  }
  assert.equal(new Set(allIds).size, allIds.length);
  for (const role of Object.keys(PROJECT_ROLES)) if (!documents.some(d => d.role === role)) {
    documents.push({ role, path: null, reason: '合成の未承認受付。判断・知見はまだ存在しない。' });
  }
  const index = { schemaVersion: 1, projectId: 'synthetic', workloads: ['rich-app', 'api', 'lakebase'], documents,
    releases: [{ id: 'draft', featureIds: features }], relations: [], taskLinks: [] };
  await writeFile(join(root, 'work/candidate.json'), JSON.stringify(index));
  const report = await inspectProject(root, { indexPath: 'work/candidate.json' });
  assert.equal(report.inventory.features.length, 2);
  assert.equal(report.certifiesCompletion, false);
  await assert.rejects(readFile(join(root, 'work/project.json')), { code: 'ENOENT' });
  assert.equal(b.documentRoles.ui, undefined);
  const ui = await readFile(join(root, a.documentRoles.ui), 'utf8');
  assert.match(ui, /Databricks Apps/); assert.match(ui, /AppKit/);
  assert.match(ui, /配置/); assert.match(ui, /画面遷移/);
});

test('a later intake does not mutate the existing project; its docs can be merged preserving tasks and relations', async t => {
  const root = await fixture(t), a = await create(root, '既存API');
  assert.ok(a.documentRoles);
  const documents = Object.entries(a.documentRoles).map(([role, path]) => ({ role, path, reason: '' }));
  for (const role of Object.keys(PROJECT_ROLES)) if (!documents.some(d => d.role === role)) documents.push({ role, path: null, reason: '未承認の合成案件で対象なし' });
  const fn = documentItems(await readFile(join(root, a.documentRoles.functions), 'utf8'), 'functions')[0];
  const data = documentItems(await readFile(join(root, a.documentRoles.data), 'utf8'), 'data')[0];
  await createTask(root, { id: 'EXISTING-01', title: '既存の未完作業', session: a.sessionId, done_when: '既存仕様を確認する' });
  const index = { schemaVersion: 1, projectId: 'existing', workloads: ['api'], documents,
    releases: [{ id: 'old-release', featureIds: [fn] }], relations: [{ from: fn, type: 'uses', to: data, sourceRef: fn }],
    taskLinks: [{ taskId: 'EXISTING-01', designIds: [fn] }] };
  const before = JSON.stringify(index);
  await writeFile(join(root, 'work/project.json'), before);
  const b = await create(root, '追加画面', { workload: ['rich-app'] });
  assert.equal(await readFile(join(root, 'work/project.json'), 'utf8'), before);
  // Agent-owned draft merge: only replace an omitted role when a real definition is added.
  const merged = { ...index, workloads: [...new Set([...index.workloads, ...b.workloadSelection.selectedIds])], documents: index.documents.filter(d => d.path !== null || !b.documentRoles[d.role]) };
  // 共有の文書（全体設計など）は既に登録済みなので、新しい機能の文書だけを加える。
  merged.documents.push(...Object.entries(b.documentRoles).filter(([, path]) => !merged.documents.some(d => d.path === path)).map(([role, path]) => ({ role, path, reason: '' })));
  await writeFile(join(root, 'work/merged.json'), JSON.stringify(merged));
  const report = await inspectProject(root, { indexPath: 'work/merged.json' });
  assert.equal(report.inventory.features.length, 2);
  assert.deepEqual(report.workloads, ['api', 'rich-app']);
  assert.equal(report.tasks[0].id, 'EXISTING-01');
  assert.deepEqual(merged.releases, index.releases);
  assert.deepEqual(merged.relations, index.relations);
  assert.deepEqual(merged.taskLinks, index.taskLinks);
  assert.equal(await readFile(join(root, 'work/project.json'), 'utf8'), before);
});

test('an old four-artifact manifest stays in place through answer, approval and revocation', async t => {
  const root = await fixture(t), id = 'legacy', sessionId = 'legacy-delivery';
  const artifacts = { requirementPath: 'docs/product/requirements/product-oldhash.md', architecturePath: 'docs/product/architecture/product-oldhash.md', planPath: 'work/plans/product-oldhash.md', sessionPath: 'work/sessions/legacy-delivery.md' };
  for (const [key, path] of Object.entries(artifacts)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), `---\nstatus: draft\nupdated: 2026-01-01\n---\n# 旧文書\n${key === 'requirementPath' ? '\n## 受入条件\n\n- AC-01: 旧契約を保つ。\n' : ''}`);
  }
  await mkdir(join(root, 'docs/product/intake/legacy'), { recursive: true });
  const manifest = { schemaVersion: 1, id, sessionId, artifacts, capabilities: { ui: false }, questions: [{ id: 'Q-01', category: 'scope', material: true, status: 'open', question: '合成の範囲' }] };
  await writeFile(join(root, 'docs/product/intake/legacy/intake.json'), JSON.stringify(manifest));
  const design = await readFile(join(root, artifacts.architecturePath));
  await answerAsHuman(root, { id, question: 'Q-01', answer: '合成のみ', actor: 'fixture' });
  const approved = await approveAsHuman(root, { id, actor: 'fixture', evidence: '合成の判断' });
  assert.deepEqual(approved.artifacts, artifacts);
  // benchmarkPath の無い旧形式は、承認の固定が要件と設計書の 2 件のまま。
  assert.deepEqual(Object.keys(approved.approval.artifactHashes).sort(), [artifacts.architecturePath, artifacts.requirementPath].sort());
  assert.deepEqual(Object.keys((await readJson(join(root, 'work/approvals', sessionId, 'product-intent.json'))).artifactHashes).sort(), [artifacts.architecturePath, artifacts.requirementPath].sort());
  assert.deepEqual(await readFile(join(root, artifacts.architecturePath)), design);
  assert.deepEqual(acceptanceIds(await readFile(join(root, artifacts.requirementPath), 'utf8')), ['AC-01']);
  const changed = await answerAsHuman(root, { id, question: 'Q-01', answer: '変更', actor: 'fixture' });
  assert.equal(changed.approval, undefined);
  assert.deepEqual(await readdir(join(root, 'docs/product/requirements')), ['product-oldhash.md']);
});

// 形 2 の設計書。形の検査の関数とは独立に、生成した文書の形を直接確かめる。
const HISTORY_HEADER = '| 日付 | 変更の要点 | 理由・判断記録 | 関連ID |';
const DIAGRAMS = {
  requirementPath: [['業務の流れ', 'flowchart']],
  functionsPath: [['処理フロー', 'flowchart'], ['状態遷移図', 'stateDiagram-v2']],
  uiPath: [['画面遷移図', 'flowchart']],
  interfacesPath: [['やりとりの流れ', 'sequenceDiagram']],
  architecturePath: [['構成図', 'flowchart']],
  dataPath: [['ER図', 'erDiagram']],
  testsPath: [], environmentsPath: [], runbooksPath: [],
  // 要件定義に添えるベンチマークも形 2。図の節は無く、履歴の関連ID は要件の REQ。
  benchmarkPath: [],
};
// 「## 」の節に分ける（囲みの中の行は見出しにしない）。
function h2Sections(text) {
  const sections = []; let fence = false;
  for (const line of text.split('\n')) {
    if (/^```/.test(line)) fence = !fence;
    if (!fence && /^## /.test(line)) sections.push({ title: line.slice(3).trim(), lines: [] });
    else if (sections.length) sections.at(-1).lines.push(line);
  }
  return sections.map(section => ({ title: section.title, body: section.lines.join('\n').trim() }));
}
// 節の中の Mermaid の囲みの、注釈（%%）を除いた 1 行目の種類と中身。
function mermaid(body) {
  const block = body.match(/^```mermaid\n([\s\S]*?)\n```$/m);
  if (!block) return null;
  const first = block[1].split('\n').map(line => line.trim()).find(line => line && !line.startsWith('%%'));
  return { kind: first?.split(/\s+/)[0], source: block[1] };
}

test('intake create（画面・外部IFあり）が作る全種の設計書は形 2: doc_format: 2・末尾の変更の履歴・役割ごとの図と表', async t => {
  const root = await fixture(t);
  const m = await create(root, '売上管理', { workload: ['rich-app', 'api', 'lakebase'] });
  const date = m.createdAt.slice(0, 10);
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  // 画面・外部IF・ベンチマークを含む 10 種をすべて作る。
  assert.deepEqual([...m.createdDocuments].sort(), Object.keys(DIAGRAMS).map(key => m.artifacts[key]).sort());
  const ids = Object.values(m.documentIds).flat();
  for (const [key, diagrams] of Object.entries(DIAGRAMS)) {
    const path = m.artifacts[key], text = await readFile(join(root, path), 'utf8');
    assert.match(text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '', /^doc_format: 2$/m, path);
    const sections = h2Sections(text);
    // 末尾の「##」は変更の履歴。固定の見出しの表と、初版の行（日付・依頼・この文書の ID）だけを持つ。
    assert.equal(sections.at(-1).title, '変更の履歴', path);
    const history = sections.at(-1).body.split('\n');
    assert.equal(history[0], HISTORY_HEADER, path);
    assert.equal(history[1], '|---|---|---|---|', path);
    assert.equal(history.length, 3, path);
    const row = history[2].match(/^\| (\d{4}-\d{2}-\d{2}) \| 初版（たたき台）を作成 \| 依頼 `([^`]+)` \| ([A-Z]+-\d{2}(?:, [A-Z]+-\d{2})*) \|$/);
    assert.ok(row, `${path}: ${history[2]}`);
    assert.equal(row[1], date, path); assert.equal(row[2], m.id, path);
    for (const id of row[3].split(', ')) assert.ok(ids.includes(id), `${path}: ${id}`);
    assert.equal(sections.filter(section => section.title === '変更の履歴').length, 1, path);
    // 役割ごとの図の節に、決まった種類の Mermaid の囲みがある。
    for (const [title, kind] of diagrams) {
      const section = sections.find(candidate => candidate.title === title);
      assert.ok(section, `${path}: ## ${title}`);
      assert.equal(mermaid(section.body)?.kind, kind, `${path}: ## ${title}`);
    }
    // 図の節の無い役割（テスト仕様・環境設計・運用手順）は履歴の節だけを足す。
    if (!diagrams.length) assert.doesNotMatch(text, /```mermaid/, path);
  }
  const read = key => readFile(join(root, m.artifacts[key]), 'utf8');
  // 要件定義の履歴の行は受入条件の ID を持ち、受入条件の解析は変わらない。
  const requirement = await read('requirementPath');
  assert.match(requirement, /^\| \d{4}-\d{2}-\d{2} \| 初版（たたき台）を作成 \| [^|]+ \| REQ-01, AC-01, AC-02 \|$/m);
  assert.deepEqual(acceptanceIds(requirement), ['AC-01', 'AC-02']);
  // 機能設計のディシジョンテーブル: 見出しに「条件」で始まる列と「結果」で始まる列、規則は表の中の番号（R1）。
  const decision = h2Sections(await read('functionsPath')).find(section => section.title === 'ディシジョンテーブル');
  const table = decision.body.split('\n').filter(line => line.startsWith('|'));
  const header = table[0].split('|').slice(1, -1).map(cell => cell.trim());
  assert.ok(header.some(cell => cell.startsWith('条件')), table[0]);
  assert.ok(header.some(cell => cell.startsWith('結果')), table[0]);
  assert.match(table[2], /^\| R1 \|/);
  // 全体設計の構成図は信頼の境界を subgraph で囲む。
  assert.match(mermaid(h2Sections(await read('architecturePath')).find(section => section.title === '構成図').body).source, /^\s*subgraph /m);
  // 画面遷移図のノードは、画面一覧の表と同じ画面ID。
  const ui = h2Sections(await read('uiPath'));
  const screenIds = [...ui.find(section => section.title === '画面一覧・画面遷移').body.matchAll(/^\| (UI-\d+) \|/gm)].map(match => match[1]);
  assert.deepEqual(screenIds, ['UI-01']);
  const flow = mermaid(ui.find(section => section.title === '画面遷移図').body).source;
  for (const id of screenIds) assert.ok(flow.includes(id), id);
  // 2 件目の画面のある機能では、割り当てた画面ID（UI-02）で表と図が作られる。
  const second = await create(root, '在庫管理', { workload: ['rich-app'] });
  const secondUi = h2Sections(await readFile(join(root, second.artifacts.uiPath), 'utf8'));
  assert.match(secondUi.find(section => section.title === '画面一覧・画面遷移').body, /^\| UI-02 \|/m);
  const secondFlow = mermaid(secondUi.find(section => section.title === '画面遷移図').body).source;
  assert.ok(secondFlow.includes('UI-02'), secondFlow);
  assert.ok(!secondFlow.includes('UI-01'), secondFlow);
});

// 入れた CLI で intake create を打つ（--tier の既定は CLI の層で決める）。
async function installedCli(t) {
  const root = await fixture(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const run = (title, ...extra) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), 'intake', 'create', '--title', title, '--summary', '合成API', '--workload', 'api', ...extra], { cwd: root, encoding: 'utf8' });
  return { root, run };
}

test('installed CLI creates readable semantic documents, not just imported helper output（--tier 1 は形 2 で、依頼の記録に段を書かず、承認は形 2 の道を通る）', async t => {
  const { root, run } = await installedCli(t);
  const result = run('商品管理', '--tier', '1');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.requirementPath, 'docs/product/requirements/商品管理-要件定義.md');
  const manifest = JSON.parse(await readFile(join(root, output.intake), 'utf8'));
  assert.equal(Object.hasOwn(manifest, 'tier'), false, '--tier 1 は段を書かない');
  assert.ok(manifest.documentRoles.functions);
  assert.match(await readFile(join(root, manifest.documentRoles.functions), 'utf8'), /機能設計/);
  assert.ok(!existsSync(join(root, 'docs/product/requirements/番号の記録.json')), '形 3 の正本の組を作らない');
  for (const q of manifest.questions) await answerAsHuman(root, { id: manifest.id, question: q.id, answer: `合成の回答（${q.id}）`, actor: 'fixture' });
  const approved = await approveAsHuman(root, { id: manifest.id, actor: 'owner', evidence: '合成の判断' });
  assert.equal(approved.status, 'accepted');
  assert.equal(Object.hasOwn(approved.approval ?? {}, 'requirementScopes'), false, '形 2 の承認（要件のまとまりの承認の止めを通らない）');
});

test('CLI の --tier の既定（AC-02）: 形 2・旧形式の要件定義が無い案件は段 2（形 3）で作り、ある案件は形 2 のまま形 3 へ移す提案の 1 行を出す', async t => {
  // CLI の intake create（段 2・3）は骨子の段で作る（要件の正本の組は骨子の合意の後の intake expand が作る）。
  // 作った依頼を、骨子を記録 → 合意 → expand まで進めてから、まとまりの文書のパスを今までと同じに確かめる。
  const expandedPath = async (root, result) => {
    const made = JSON.parse(result.stdout);
    assert.equal(made.stage, 'brief', '段 2・3 は骨子の段で作る');
    assert.equal(made.requirementPath, undefined, '骨子の合意の前は要件の文書を作らない');
    const manifest = JSON.parse(await readFile(join(root, made.intake), 'utf8'));
    return (await expandBriefIntake(root, manifest)).artifacts.requirementPath;
  };
  // 要件定義の無い新しい案件: 形 3。
  const fresh = await installedCli(t);
  const created = fresh.run('商品管理');
  assert.equal(created.status, 0, created.stderr);
  const output = JSON.parse(created.stdout);
  assert.equal(JSON.parse(await readFile(join(fresh.root, output.intake), 'utf8')).tier, 2);
  assert.equal(await expandedPath(fresh.root, created), 'docs/product/requirements/10-商品管理.md');
  assert.doesNotMatch(created.stderr, /形 3 へ移す/);
  // 形 3 の組が既にある案件の 2 件目も形 3（まとまりの文書は *-要件定義.md でない）。
  const again = fresh.run('在庫管理');
  assert.equal(again.status, 0, again.stderr);
  assert.equal(await expandedPath(fresh.root, again), 'docs/product/requirements/10-在庫管理.md');

  // 形 2 の要件定義がある案件と、旧形式（doc_format の無い）要件定義がある案件: 形 2 のまま、提案の 1 行。
  for (const [label, front] of [['形 2', '---\ndoc_format: 2\nstatus: draft\n---\n\n'], ['旧形式', '---\nstatus: draft\n---\n\n']]) {
    const old = await installedCli(t);
    await mkdir(join(old.root, 'docs/product/requirements'), { recursive: true });
    await writeFile(join(old.root, 'docs/product/requirements/受注-要件定義.md'), `${front}# 受注 要件定義\n`);
    const result = old.run('商品管理');
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const form2 = JSON.parse(result.stdout);
    assert.equal(form2.requirementPath, 'docs/product/requirements/商品管理-要件定義.md', label);
    assert.equal(Object.hasOwn(JSON.parse(await readFile(join(old.root, form2.intake), 'utf8')), 'tier'), false, label);
    const lines = result.stderr.split('\n').filter(line => /形 3 へ移す/.test(line));
    assert.equal(lines.length, 1, `${label}: 提案は 1 行`);
    assert.match(lines[0], /受注-要件定義\.md/);
    // --tier 2 を明示すれば、形 2 の要件定義がある案件でも形 3 で作る（移すかは利用者が決める）。
    const explicit = old.run('在庫管理', '--tier', '2');
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal(await expandedPath(old.root, explicit), 'docs/product/requirements/10-在庫管理.md', label);
  }
});

// ---- 正解付きの問い（ベンチマーク）を要件の承認で固定する ----

const answerAll = async (root, m, skip = []) => {
  for (const q of m.questions) if (!skip.includes(q.id)) await answerAsHuman(root, { id: m.id, question: q.id, answer: `合成の回答（${q.id}）`, actor: 'fixture' });
};

test('新しい依頼はベンチマーク文書を要件定義と同じフォルダーに作り、表の形と BM-01 の未記入の行を持ち、索引の requirements の役割は要件定義のまま', async t => {
  const root = await fixture(t);
  const m = await create(root, '売上分析', { workload: ['analysis'] });
  const path = m.artifacts.benchmarkPath;
  assert.equal(path, 'docs/product/requirements/売上分析-ベンチマーク.md');
  assert.ok(m.createdDocuments.includes(path));
  const text = await readFile(join(root, path), 'utf8');
  const frontmatter = parseFrontmatter(text);
  assert.equal(frontmatter.status, 'draft');
  assert.equal(frontmatter.requirement, m.artifacts.requirementPath);
  assert.match(text, /^# 売上分析 — ベンチマーク$/m);
  // 節の最初の表が benchmark run の 5 列 + 期待する結果。説明は表の後に置く（表の前に別の表やフェンスを置かない）。
  assert.match(text, /^## ベンチマーク\n\n\| ID \| 問い \| 正解の出し方 \| 対象の出し方 \| 言い換え \| 期待する結果 \|\n\|---\|---\|---\|---\|---\|---\|\n\| BM-01 \| 未確定 \| 未確定 \| 未確定 \| 未確定 \| 未確定 \|\n\n/m);
  for (const phrase of ['正解は人が書き', '`手動` の行は合格率の分母から外れます', '比較には使いません', '`\\|`', '`.sql` ファイルに分けて', 'バッククォートで囲みません']) assert.ok(text.includes(phrase), phrase);
  // 関連する文書: 要件定義からベンチマークへ、ベンチマークから要件定義へたどれる。全体設計の案内に行がある。
  assert.match(text, /^- 要件定義: \[売上分析-要件定義\]\(売上分析-要件定義\.md\)$/m);
  assert.match(await readFile(join(root, m.artifacts.requirementPath), 'utf8'), /^- ベンチマーク: \[売上分析-ベンチマーク\]\(売上分析-ベンチマーク\.md\)$/m);
  assert.match(await readFile(join(root, m.artifacts.architecturePath), 'utf8'), /^\| [^|]*正解付きの問い[^|]* \| `docs\/product\/requirements\/<機能名>-ベンチマーク\.md` \|$/m);
  // 全体の索引（work/project.json）の役割には載せない。requirements の役割は要件定義のまま。
  assert.match(await readFile(join(root, m.artifacts.planPath), 'utf8'), /^1\. 確認事項を解決し、作るものについて利用者の承認を得る。承認の前に、正解が未確定な部分（Q-07）の答えに応じて、`docs\/product\/requirements\/売上分析-ベンチマーク\.md` に正解付きの問いを人が書く（あり: 手動プロトタイプで見せてから書く。なし: 正解を書くだけ）。/m);
  assert.equal(m.documentRoles.requirements, m.artifacts.requirementPath);
  assert.ok(!Object.values(m.documentRoles).includes(path));
  assert.ok(!Object.keys(PROJECT_ROLES).includes('benchmark'));
  // 番号は文書ごとの BM-NN で、製品内の連番（harness:item の目印）にしない。
  assert.doesNotMatch(text, /harness:item/);
});

test('質問 Q-07（正解が未確定な部分）は人が判断する material な質問で、答えるまで承認できず、答えは要件定義の確認済みの回答に出る', async t => {
  const root = await fixture(t);
  const m = await create(root, '売上分析', { workload: ['analysis'] });
  const q07 = m.questions.find(q => q.id === 'Q-07');
  assert.deepEqual(q07, { id: 'Q-07', question: '正解が未確定な部分（指標の定義・画面の切り口・Genie の答え）はありますか。あれば、どれか。', material: true, category: 'ground-truth', resolutionOwner: 'human-decision', status: 'open', answer: null });
  assert.deepEqual(m.questions.slice(0, 7).map(q => q.id), ['Q-01', 'Q-02', 'Q-03', 'Q-04', 'Q-05', 'Q-06', 'Q-07']);
  assert.ok(intakeWork(m).humanDecisionTopics.some(q => q.id === 'Q-07'));
  assert.match(await readFile(join(root, m.artifacts.requirementPath), 'utf8'), /^- \[ \] \*\*Q-07 ground-truth\*\* — \[業務の判断\] 正解が未確定な部分/m);
  await answerAll(root, m, ['Q-07']);
  await assert.rejects(approveAsHuman(root, { id: m.id, actor: 'fixture', evidence: '合成の判断' }), /intake approve を記録できません: 大事な問いが 1 件、答えの無いまま開いています: Q-07「[^」]*」。承認は記録していません。$/m);
  const answer = '月次の粗利の定義が未確定。手動プロトタイプで決める。';
  await answerAsHuman(root, { id: m.id, question: 'Q-07', answer, actor: 'owner' });
  const requirement = await readFile(join(root, m.artifacts.requirementPath), 'utf8');
  assert.ok(requirement.includes(`### Q-07 ground-truth\n\n質問: ${q07.question}\n\n回答: ${answer}\n`));
  assert.match(requirement, /^- \[x\] \*\*Q-07 ground-truth\*\*/m);
  assert.equal((await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' })).status, 'accepted');
});

test('承認は要件定義・機能設計・ベンチマークの 3 件を依頼記録と承認の記録に固定し、ベンチマークを accepted にし、取り消しで draft に戻す', async t => {
  const root = await fixture(t);
  const m = await create(root, '売上分析', { workload: ['analysis'] });
  const benchmark = m.artifacts.benchmarkPath;
  await answerAll(root, m);
  const approved = await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' });
  const expected = [m.artifacts.requirementPath, m.designPath, benchmark].sort();
  assert.deepEqual(Object.keys(approved.approval.artifactHashes).sort(), expected);
  const receipt = await readJson(join(root, 'work/approvals', m.sessionId, 'product-intent.json'));
  assert.deepEqual(receipt.artifactHashes, approved.approval.artifactHashes);
  assert.deepEqual((await readJson(join(root, 'docs/product/intake', m.id, 'intake.json'))).approval.artifactHashes, approved.approval.artifactHashes);
  // 固定した sha256 は承認後（accepted にした後）の中身。
  for (const path of expected) assert.equal(receipt.artifactHashes[path], sha256(await readFile(join(root, path))), path);
  const accepted = parseFrontmatter(await readFile(join(root, benchmark), 'utf8'));
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.updated, approved.updatedAt);
  // 承認では表の中身を検査しない（未記入の行のままでも承認できる）。
  assert.match(await readFile(join(root, benchmark), 'utf8'), /^\| BM-01 \| 未確定 \|/m);
  // 回答を変えると承認が取り消され、ベンチマークは draft に戻る。
  const changed = await answerAsHuman(root, { id: m.id, question: 'Q-07', answer: '正解は決まっている', actor: 'owner' });
  assert.equal(changed.approval, undefined);
  assert.equal((await readJson(join(root, 'work/approvals', m.sessionId, 'product-intent.json'))).decision, 'revoked');
  assert.equal(parseFrontmatter(await readFile(join(root, benchmark), 'utf8')).status, 'draft');
  // 依頼記録にあるベンチマークが無くなったら、回答・承認は黙って続けずに止める。
  await rm(join(root, benchmark));
  await assert.rejects(approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' }), /依頼の文書が見つかりません: docs\/product\/requirements\/売上分析-ベンチマーク\.md/);
});

test('承認後にベンチマークを書き換えると、loop の承認の鮮度の確認が「Approval is stale」で止め、戻すと通る', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'AGENTS.md'), '# Fixture policy\n');
  await mkdir(join(root, 'tools'), { recursive: true });
  await writeFile(join(root, 'tools/agent-hook.mjs'), '// fixture hook\n');
  await writeFile(join(root, 'harness.config.json'), JSON.stringify({ loop: { maxIterations: 4, maxWallMinutes: 10, maxProcessMinutes: 1, checks: [['fixture-check']] } }));
  const m = await create(root, '売上分析', { workload: ['analysis'] });
  await answerAll(root, m);
  await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' });
  const success = stdout => ({ ok: true, status: 0, stdout, stderr: '' });
  const fakeGit = (_command, args) => success({ 'rev-parse --is-inside-work-tree': 'true', 'rev-parse --verify HEAD': 'a'.repeat(40), 'branch --show-current': 'fixture', 'status --porcelain': '' }[args.join(' ')]);
  const state = await initLoop(root, { session: m.sessionId, provider: 'claude', verifier_provider: 'copilot' }, { run: fakeGit });
  await setLoopGate(root, { id: state.id, gate: 'product-intent' });
  const evidence = `work/approvals/${m.sessionId}/product-intent.json`;
  const benchmark = join(root, m.artifacts.benchmarkPath), original = await readFile(benchmark, 'utf8');
  await writeFile(benchmark, original.replace('| BM-01 | 未確定 |', '| BM-01 | 承認の後に書き換えた |'));
  await assert.rejects(approveLoopGate(root, { id: state.id, evidence }), new RegExp(`Approval is stale: ${m.artifacts.benchmarkPath}`));
  await writeFile(benchmark, original);
  assert.equal((await approveLoopGate(root, { id: state.id, evidence })).gate.status, 'approved');
});

// 質問台帳は回答を「回答: 」の行に写す。回答が受入条件の定義（AC-01:）・見出し・一覧・HTML・コードの囲みに見える形でも、
// 回答は受入条件にならず、要件定義の解析と承認を止めない。検証器（acceptance.mjs）は緩めない。
const LEDGER = /<!-- intake-answers:start -->[\s\S]*?<!-- intake-answers:end -->/;
const ledgerOf = text => text.match(LEDGER)[0];
// 0.13.0 までの台帳の形（質問と回答を素の行で書く）。修正前に書かれた要件定義を合成する。
const legacyLedger = text => text.replace(LEDGER, block => block.replace(/^質問: /gm, '').replace(/^回答: /gm, ''));

test('Q-04 に「AC-01: …」と答えても intake approve は通り、受入条件の ID は増えず、回答は台帳に「回答: 」の行で原文のまま残る', async t => {
  const root = await fixture(t);
  const m = await create(root, '在庫API');
  const rp = m.artifacts.requirementPath;
  const ids = acceptanceIds(await readFile(join(root, rp), 'utf8'));
  await answerAll(root, m, ['Q-04']);
  const answer = 'AC-01: 在庫の引当は 1 秒以内に結果を返す';
  await answerAsHuman(root, { id: m.id, question: 'Q-04', answer, actor: 'owner' });
  const draft = await readFile(join(root, rp), 'utf8');
  assert.deepEqual(acceptanceIds(draft), ids, '答えた直後の要件定義も解析でき、回答は受入条件にならない');
  assert.equal((await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' })).status, 'accepted');
  const requirement = await readFile(join(root, rp), 'utf8');
  assert.deepEqual(acceptanceIds(requirement), ids);
  const q04 = m.questions.find(q => q.id === 'Q-04');
  assert.ok(ledgerOf(requirement).includes(`### Q-04 ${q04.category}\n\n質問: ${q04.question}\n\n回答: ${answer}\n`), ledgerOf(requirement));
  assert.equal(parseFrontmatter(requirement).status, 'accepted');
});

test('見出し・一覧・受入条件の節名・HTML・コードの囲み・置換の記号に見える回答も、承認を止めず、受入条件を変えず、原文のまま台帳に残る', async t => {
  const root = await fixture(t);
  const m = await create(root, '在庫API');
  const rp = m.artifacts.requirementPath;
  const ids = acceptanceIds(await readFile(join(root, rp), 'utf8'));
  const tricky = ['- AC-02: 一覧の形の受入条件', '## 受入条件', '```sql', '<b>重要</b> HTML の形', '1. 番号付きの一覧', 'UV-01: コロン付きの ID', '置換の記号 $& と $1 と $$ はそのまま'];
  const answers = new Map(m.questions.map((q, index) => [q.id, tricky[index % tricky.length]]));
  for (const [question, answer] of answers) await answerAsHuman(root, { id: m.id, question, answer, actor: 'owner' });
  assert.equal((await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' })).status, 'accepted');
  const requirement = await readFile(join(root, rp), 'utf8');
  assert.deepEqual(acceptanceIds(requirement), ids);
  const ledger = ledgerOf(requirement);
  for (const q of m.questions) assert.ok(ledger.includes(`### ${q.id} ${q.category}\n\n質問: ${q.question}\n\n回答: ${answers.get(q.id)}\n`), `${q.id}: ${ledger}`);
});

test('0.13.0 までの形の台帳に「AC-01: …」の回答があって止まっていた要件定義も、intake approve が台帳を新しい形に書き直して通る', async t => {
  const root = await fixture(t);
  const m = await create(root, '在庫API');
  const rp = m.artifacts.requirementPath;
  const ids = acceptanceIds(await readFile(join(root, rp), 'utf8'));
  await answerAll(root, m, ['Q-04']);
  await answerAsHuman(root, { id: m.id, question: 'Q-04', answer: 'AC-01: 在庫の引当は 1 秒以内に結果を返す', actor: 'owner' });
  const stuck = legacyLedger(await readFile(join(root, rp), 'utf8'));
  await writeFile(join(root, rp), stuck);
  // 修正前の不具合の状態: 素の行の回答が受入条件の節の外の定義と見なされる。
  assert.throws(() => acceptanceIds(stuck), /Invalid acceptance location/);
  assert.equal((await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' })).status, 'accepted');
  const requirement = await readFile(join(root, rp), 'utf8');
  assert.deepEqual(acceptanceIds(requirement), ids);
  assert.match(ledgerOf(requirement), /^回答: AC-01: 在庫の引当は 1 秒以内に結果を返す$/m);
  assert.doesNotMatch(ledgerOf(requirement), /^AC-01:/m);
});

// 台帳に写す質問と回答の中の HTML コメントの印（<!-- と -->）は退避して写す。回答に台帳の終わりの印があっても
// 置換が途中で切れず、描き直すたびに台帳の残りが重なって文書が育つことがない。依頼記録（intake.json）は原文のまま。
const END_MARK = '<!-- intake-answers:end -->', START_MARK = '<!-- intake-answers:start -->';
const countOf = (text, marker) => text.split(marker).length - 1;
const withoutUpdated = text => text.replace(/^updated: .*$/m, 'updated: X');
const markerAnswer = id => `前 ${END_MARK} 後（${id}）`;

test('全質問に台帳の終わりの印を含む回答で答えても印は 1 個ずつで、もう一度答えても文書は育たず、承認が通り、依頼記録は原文のまま', async t => {
  const root = await fixture(t);
  const m = await create(root, '在庫API');
  const rp = m.artifacts.requirementPath;
  const ids = acceptanceIds(await readFile(join(root, rp), 'utf8'));
  for (const q of m.questions) await answerAsHuman(root, { id: m.id, question: q.id, answer: markerAnswer(q.id), actor: 'owner' });
  const once = await readFile(join(root, rp), 'utf8');
  assert.equal(countOf(once, END_MARK), 1, once);
  assert.equal(countOf(once, START_MARK), 1);
  // 同じ質問にもう一度答えても、台帳は 1 つのままで、updated の値の違いを除いて文書は変わらない。
  const first = m.questions[0];
  await answerAsHuman(root, { id: m.id, question: first.id, answer: markerAnswer(first.id), actor: 'owner' });
  const twice = await readFile(join(root, rp), 'utf8');
  assert.equal(countOf(twice, END_MARK), 1, twice);
  assert.equal(countOf(twice, START_MARK), 1);
  assert.equal(withoutUpdated(twice).length, withoutUpdated(once).length);
  assert.equal(withoutUpdated(twice), withoutUpdated(once));
  assert.equal((await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' })).status, 'accepted');
  const requirement = await readFile(join(root, rp), 'utf8');
  assert.equal(countOf(requirement, END_MARK), 1);
  assert.deepEqual(acceptanceIds(requirement), ids);
  const ledger = ledgerOf(requirement);
  for (const q of m.questions) assert.ok(ledger.includes(`\n回答: 前 &lt;!-- intake-answers:end --&gt; 後（${q.id}）\n`), `${q.id}: ${ledger}`);
  // 依頼記録の回答は退避しない（台帳は表示用の写し）。
  const manifest = await readJson(join(root, 'docs/product/intake', m.id, 'intake.json'));
  for (const q of manifest.questions) assert.equal(q.answer, markerAnswer(q.id));
});

test('回答に隠れた受入条件のコメント・閉じない <!--・--> だけがあっても、承認が通り、受入条件は変わらず、台帳には退避した形で残る', async t => {
  const root = await fixture(t);
  const m = await create(root, '在庫API');
  const rp = m.artifacts.requirementPath;
  const ids = acceptanceIds(await readFile(join(root, rp), 'utf8'));
  const tricky = { 'Q-01': '<!-- AC-99: 隠れた条件 -->', 'Q-02': '<!-- 閉じない', 'Q-03': '--> だけ' };
  await answerAll(root, m, Object.keys(tricky));
  for (const [question, answer] of Object.entries(tricky)) await answerAsHuman(root, { id: m.id, question, answer, actor: 'owner' });
  assert.deepEqual(acceptanceIds(await readFile(join(root, rp), 'utf8')), ids, '答えた直後の要件定義も解析でき、隠れた AC-99 は出ない');
  assert.equal((await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' })).status, 'accepted');
  const requirement = await readFile(join(root, rp), 'utf8');
  assert.deepEqual(acceptanceIds(requirement), ids);
  assert.ok(!acceptanceIds(requirement).includes('AC-99'));
  assert.equal(countOf(requirement, END_MARK), 1);
  const ledger = ledgerOf(requirement);
  for (const line of ['回答: &lt;!-- AC-99: 隠れた条件 --&gt;', '回答: &lt;!-- 閉じない', '回答: --&gt; だけ']) assert.ok(ledger.includes(`\n${line}\n`), `${line}: ${ledger}`);
});

test('0.13.0 までの道具で終わりの印が重なった要件定義も、描き直し 1 回で台帳が 1 つに戻り、台帳より前の本文は bytes のまま', async t => {
  const root = await fixture(t);
  const m = await create(root, '在庫API');
  const rp = m.artifacts.requirementPath;
  const ids = acceptanceIds(await readFile(join(root, rp), 'utf8'));
  for (const q of m.questions) await answerAsHuman(root, { id: m.id, question: q.id, answer: markerAnswer(q.id), actor: 'owner' });
  const current = await readFile(join(root, rp), 'utf8');
  // 修正前の台帳（回答を退避せず素で写したもの）を、修正前の最短一致の置換で 3 回描き直した結果を合成する。
  const rawBlock = ledgerOf(current).replaceAll('&lt;!--', '<!--').replaceAll('--&gt;', '-->');
  let stacked = current.replace(LEDGER, () => rawBlock);
  for (let i = 0; i < 3; i += 1) stacked = stacked.replace(LEDGER, () => rawBlock);
  assert.ok(countOf(stacked, END_MARK) > m.questions.length * 2, '合成した文書は終わりの印が重なっている');
  assert.equal(countOf(stacked, START_MARK), 1);
  await writeFile(join(root, rp), stacked);
  const before = text => { const body = text.slice(text.indexOf('\n---\n', 4) + 5); return body.slice(0, body.indexOf(START_MARK)); };
  const frontmatterOf = text => withoutUpdated(text.slice(0, text.indexOf('\n---\n', 4) + 5));
  // 描き直しの 1 回目（回答）で台帳が 1 つに戻る。
  const first = m.questions[0];
  await answerAsHuman(root, { id: m.id, question: first.id, answer: markerAnswer(first.id), actor: 'owner' });
  const repaired = await readFile(join(root, rp), 'utf8');
  assert.equal(countOf(repaired, END_MARK), 1, repaired);
  assert.equal(countOf(repaired, START_MARK), 1);
  assert.equal(before(repaired), before(stacked));
  assert.equal(frontmatterOf(repaired), frontmatterOf(stacked));
  assert.ok(repaired.trimEnd().endsWith(END_MARK));
  assert.equal(withoutUpdated(repaired), withoutUpdated(current));
  assert.equal((await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' })).status, 'accepted');
  assert.deepEqual(acceptanceIds(await readFile(join(root, rp), 'utf8')), ids);
});

test('台帳の後ろに残骸と終わりの印が重なった文書は、intake approve の描き直しでも台帳が 1 つに戻る', async t => {
  const root = await fixture(t);
  const m = await create(root, '在庫API');
  const rp = m.artifacts.requirementPath;
  await answerAll(root, m);
  const current = await readFile(join(root, rp), 'utf8');
  const stacked = current.replace(LEDGER, block => `${block} 後（Q-01）\n\n### Q-02 残骸\n\n回答: 残骸\n${END_MARK}\n残骸の続き\n${END_MARK}`);
  assert.equal(countOf(stacked, END_MARK), 3);
  await writeFile(join(root, rp), stacked);
  const body = text => text.slice(text.indexOf('\n---\n', 4) + 5, text.indexOf(START_MARK));
  assert.equal((await approveAsHuman(root, { id: m.id, actor: 'owner', evidence: '合成の判断' })).status, 'accepted');
  const requirement = await readFile(join(root, rp), 'utf8');
  assert.equal(countOf(requirement, END_MARK), 1, requirement);
  assert.equal(countOf(requirement, START_MARK), 1);
  assert.equal(body(requirement), body(stacked));
  assert.doesNotMatch(requirement, /残骸/);
});

test('環境設計の表は 7 列で、操作の担当（AI／人）と配備の状態・確認日の列を持つ', async t => {
  const root = await fixture(t);
  const m = await create(root, '売上管理', { workload: ['rich-app'] });
  assert.equal(m.artifacts.environmentsPath, 'docs/product/environments/環境設計.md');
  const text = await readFile(join(root, m.artifacts.environmentsPath), 'utf8');
  const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  const lines = text.split('\n');
  const headerIndex = lines.findIndex(line => line.startsWith('| 環境 |'));
  assert.ok(headerIndex >= 0, '環境の表の見出しがある');
  const columns = ['環境', '操作の担当（AI／人）', 'データ・資格情報（プロファイル・target）', '確かめられること', '確かめられないこと', '配備の状態・確認日', '対象の機能・起動/停止の手順・証拠'];
  assert.deepEqual(cells(lines[headerIndex]), columns);
  assert.deepEqual(cells(lines[headerIndex + 1]), columns.map(() => '---'));
  const rows = [];
  for (let index = headerIndex + 2; index < lines.length && lines[index].startsWith('|'); index++) rows.push(cells(lines[index]));
  assert.deepEqual(rows.map(row => row[0]), ['fixture', 'local-persistent', 'databricks-dev', 'databricks-test', 'production']);
  const column = name => columns.indexOf(name);
  for (const row of rows) {
    assert.equal(row.length, 7, row[0]);
    const owner = row[column('操作の担当（AI／人）')], state = row[column('配備の状態・確認日')];
    if (row[0] === 'production') assert.match(owner, /人/, row[0]);
    else if (row[0] === 'databricks-test') assert.match(owner, /決め事|人/, row[0]);
    else assert.match(owner, /AI/, row[0]);
    if (['databricks-dev', 'databricks-test', 'production'].includes(row[0])) assert.equal(state, '未配備', row[0]);
    else assert.equal(state, '対象外', row[0]);
  }
  assert.doesNotMatch(text, /実行する主体/);
  assert.match(text, /^> [^\n]*確認日と証拠がある時だけ「dev 配備済み（確認日）」[^\n]*ハーネスの道具は配備の状態を判定しません/m);
  assert.deepEqual(productDocumentShape(text, 'environments'), []);
});

test('新しい案件の運用手順書に「リリース手順」の節（段・環境・担当・コマンド・期待する確認・戻し方・確認済み）ができ、文書の形の検査に通る', async t => {
  const root = await fixture(t);
  const m = await create(root, '売上管理', { workload: ['rich-app'] });
  assert.equal(m.artifacts.runbooksPath, 'docs/product/runbooks/運用手順.md');
  const text = await readFile(join(root, m.artifacts.runbooksPath), 'utf8');
  const lines = text.split('\n');
  const section = lines.indexOf('## リリース手順'), history = lines.indexOf('## 変更の履歴');
  assert.ok(section >= 0 && history > section, '「## リリース手順」の節が変更の履歴より前にある');
  const header = lines.findIndex((line, index) => index > section && line.startsWith('| 段 |'));
  assert.ok(header > section && header < history, 'リリース手順の表の見出しがある');
  const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  assert.deepEqual(cells(lines[header]), ['段', '環境', '担当（AI／人）', 'コマンド（databricks を直接）', '期待する確認', '戻し方', '確認済み（日付・版・配備の記録）']);
  const rows = [];
  for (let index = header + 2; index < history && lines[index].startsWith('|'); index++) rows.push(cells(lines[index]));
  assert.deepEqual(rows.map(row => row[1]), ['databricks-dev', 'databricks-test', 'production']);
  assert.ok(rows.every(row => row[6] === '未確認'), '新しい案件では全段が未確認');
  assert.doesNotMatch(text, /\{\{[^}]*\}\}/, '差し込みの残りが無い');
  assert.deepEqual(productDocumentShape(text, 'runbooks'), []);
});
