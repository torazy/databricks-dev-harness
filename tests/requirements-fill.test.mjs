// requirements fill --file: 展開の直後の雛形の組に、1 つのファイルで渡した行を入れる入口の試験。
// 材料（tests/fixtures/requirements-fill/sales-correction.json）は、実際の AI が 1 回の依頼で書いた行（売上訂正の例）を、入口の形に書き直した物。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { FILL_BLOCKING_CODES, FILL_FILE_MAX_BYTES, FILL_RECORD_NAME, FILL_REQUIRED_TABLES, FILL_STATES, fillRequirements, isFillRefused } from '../tools/lib/requirements-fill.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { allocateRequirementIds } from '../tools/lib/product-documents.mjs';
import { approvalScopeStatus, requirementApprovalStatus } from '../tools/lib/requirements-approval.mjs';
import { AI_FILL_CODES, INTAKE_FILL, INTAKE_FILL_WITH, INTAKE_IDS, INTAKE_NEXT_STEP, VIEWS_AFTER_UPDATE_NOTE, expandOutputText, intakeFillExample, requirementsNextSteps } from '../tools/lib/requirements-next-steps.mjs';
import { requirementsStopMessage } from '../tools/lib/requirements-stop.mjs';
import { VIEW_RECORD_NAME, checkRequirementSet, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS, isAiAdded } from '../tools/lib/requirements-weight.mjs';
import { answerIntake } from '../tools/lib/intake.mjs';
import { atomicWrite } from '../tools/lib/shared.mjs';
import { answerAsHuman, approveAsHuman, createBriefIntake, createThroughBrief, fillRequirementTemplate } from './helpers/intake-human.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const SET = 'docs/product/requirements';
const temporaryBase = await realpath(tmpdir());
const FIXTURE = JSON.parse(await readFile(join(repository, 'tests/fixtures/requirements-fill/sales-correction.json'), 'utf8'));
const REQUEST = { title: '売上訂正', summary: '売上訂正を登録でき、部門別の推移を分析できるアプリを作って', workload: ['api'], tier: '2' };

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-fill-'));
  t.after(async () => { assert.ok(root.startsWith(temporaryBase + sep)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: '売上の業務' }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
const expanded = async (root, request = REQUEST) => createThroughBrief(root, request);
const fileOf = (manifest, name = 'fill.json') => `docs/product/intake/${manifest.id}/${name}`;
async function fill(root, manifest, input, options = {}) {
  await writeFile(join(root, fileOf(manifest)), typeof input === 'string' ? input : JSON.stringify(input));
  return fillRequirements(root, { file: join(root, fileOf(manifest)), ...options });
}
// フォルダーの下の全部のファイルの中身（パス → 文）。
async function snapshot(root, directory) {
  const found = {};
  const walk = async relative => {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(path); else found[path] = await readFile(join(root, path), 'utf8');
    }
  };
  if (existsSync(join(root, directory))) await walk(directory);
  return found;
}
const read = (root, name) => readFile(join(root, SET, name), 'utf8');
const refused = async promise => { try { await promise; } catch (error) { assert.ok(isFillRefused(error), `断りの形の失敗: ${error.stack}`); return error.message; } assert.fail('断られるはず'); };
const table = (text, heading) => {
  const lines = text.split('\n');
  const start = lines.indexOf(`## ${heading}`);
  const header = lines.findIndex((line, index) => index > start && line.startsWith('|'));
  const rows = [];
  for (let index = header + 2; index < lines.length && lines[index].startsWith('|'); index += 1) rows.push(lines[index].slice(1, -1).split('|').map(cell => cell.trim()));
  return { columns: lines[header].slice(1, -1).split('|').map(cell => cell.trim()), rows };
};

test('AC-1: 実測の行を 1 回で渡すと、番号が付き、表示ができ、点検の「AI が埋める物」が 0 件になる', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  const before = await checkRequirementSet(join(root, SET), { tier: 2 });
  assert.ok(before.errors.some(entry => AI_FILL_CODES.includes(entry.code)), '展開の直後は雛形が残る');
  const tools = await read(root, '30-未決.md');
  const heavyRows = (await read(root, '02-全体に関わること.md')).split('\n').filter(line => HEAVY_NON_FUNCTIONAL_ASPECTS.some(aspect => line.includes(`| ${aspect} |`)));
  const answers = await read(root, '01-回答の記録.md');
  const started = Date.now();
  const result = await fill(root, manifest, FIXTURE);
  t.diagnostic(`fill の 1 回の時間: ${Date.now() - started} ms、入力 ${JSON.stringify(FIXTURE).length} 字`);
  assert.equal(result.status, 'filled');
  assert.equal(result.check.aiFill, 0, JSON.stringify(result.check, null, 1));
  const after = await checkRequirementSet(join(root, SET), { tier: 2 });
  assert.deepEqual(after.errors.filter(entry => AI_FILL_CODES.includes(entry.code)), [], 'requirements check の AI が埋める物が 0 件');
  assert.deepEqual(after.errors.map(entry => `${entry.code} ${entry.id ?? ''} ${entry.detail}`), [], '実測の最後の形（機能とデータの対応まで書いた形）は点検の失敗が無い');
  assert.equal(result.check.errors, 0);
  // 番号: 仮の印が、種類ごとに続きの番号になる。行どうしの参照も同じ番号になる。
  assert.match(result.ids['@登録'], /^FN-\d+$/);
  const functions = table(await read(root, '21-機能と画面.md'), '機能');
  assert.deepEqual(functions.rows.map(row => row[0]).slice(0, 3), ['訂正の登録', '訂正の承認', '部門別推移の分析']);
  assert.equal(functions.rows[0][1], result.ids['@登録']);
  assert.equal(functions.rows[0][2], `依頼 ${manifest.id}`, '@依頼 は依頼の ID になる');
  assert.deepEqual(functions.rows[3].slice(2), ['AI の提案', '提案'], '書かなかった列は道具の決まった値');
  assert.ok(result.defaults.some(line => line.includes('出どころ=AI の提案')), '入れた決まった値が出力で分かる');
  const flow = table(await read(root, '20-業務フロー.md'), 'これからの業務の流れ');
  assert.equal(flow.rows[0][3], `訂正の登録（${result.ids['@登録']}）`);
  const text = Object.values(await snapshot(root, SET)).join('\n');
  assert.ok(!/(?<![A-Za-z0-9._%+-])@[\p{L}\p{N}_]/u.test(Object.entries(await snapshot(root, SET)).filter(([path]) => !path.includes('/表示/')).map(([, body]) => body).join('\n')), '正本に印が残らない');
  assert.ok(text.includes('回答-依頼した人'), '表示ができている');
  // 道具が付ける 2 つ: 受入条件の末尾の（要求: …）と、要求の文書の 機能 の欄。
  const requirementName = (await readdir(join(root, SET, '要求')))[0];
  const requirement = await read(root, `要求/${requirementName}`);
  const requirementId = /REQ-\d+/.exec(requirementName)[0];
  const acceptance = requirement.split('\n').filter(line => /^- AC-\d+: /.test(line));
  assert.equal(acceptance.length, 7);
  for (const line of acceptance) assert.ok(line.includes(`（要求: ${requirementId}）`), line);
  assert.ok(acceptance[0].endsWith(`（要求: ${requirementId}）（決まり: ${result.ids['@差額']}）`), acceptance[0]);
  assert.match(requirement, new RegExp(`^機能: ${['@登録', '@承認', '@分析', '@対応'].map(mark => result.ids[mark]).join(', ')}$`, 'm'));
  assert.match(requirement, new RegExp(`^目標: ${result.ids['@目標']}$`, 'm'));
  // 変えない物: 道具が立てた未決の行、重い観点の行、回答の記録。
  const issues = await read(root, '30-未決.md');
  assert.ok(issues.startsWith(tools.trimEnd()), '道具が立てた未決の行はそのままで、AI の未決は後ろに足される');
  assert.deepEqual((await read(root, '02-全体に関わること.md')).split('\n').filter(line => HEAVY_NON_FUNCTIONAL_ASPECTS.some(aspect => line.includes(`| ${aspect} |`))), heavyRows, '重い観点の行はそのまま');
  assert.equal(await read(root, '01-回答の記録.md'), answers);
  // 次の手: 回答の画面を渡す文（requirements views --write と同じ文）が 1 回の出力に入る。入力のファイルは消える。
  assert.match(result.tell, /^回答の画面ができました。次のファイルをブラウザーで開いてください: /);
  assert.match(result.next, /tell の文を人に伝えて止まる/);
  assert.equal(result.file.deleted, true);
  assert.ok(!existsSync(join(root, fileOf(manifest))));
});

test('AC-2: 知らない列・表・印を混ぜると、3 つとも 1 回で返り、文書も番号の記録も変わらない', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  const before = await snapshot(root, SET);
  const input = structuredClone(FIXTURE);
  input.tables.find(entry => entry.table === '機能').columns[2] = '出所';
  input.tables.find(entry => entry.table === '用語の一覧').table = '言葉の一覧';
  input.tables.find(entry => entry.table === '画面').rows[0][2] = '@無い機能';
  const message = await refused(fill(root, manifest, input));
  assert.match(message, /誤り 3 件/);
  assert.match(message, /知らない列「出所」/);
  assert.match(message, /「言葉の一覧」の表がありません/);
  assert.match(message, /知らない印 @無い機能/);
  assert.match(message, /文書も番号の記録も変えていません/);
  assert.deepEqual(await snapshot(root, SET), before, '全部の文書と番号の記録が元のまま');
  assert.ok(existsSync(join(root, fileOf(manifest))), '直せるように、入力のファイルは消さない');
  assert.ok(!existsSync(join(root, 'docs/product/intake', manifest.id, FILL_RECORD_NAME)));
  // 形の誤り（JSON でない・上の階の形・行の長さ）も文書を変えない。
  assert.match(await refused(fill(root, manifest, '{ "tables": [')), /JSON として読めません/);
  assert.match(await refused(fill(root, manifest, { rows: [] })), /知らない欄: rows/);
  assert.match(await refused(fill(root, manifest, { tables: [{ doc: '23', table: '用語の一覧', columns: ['言葉', '意味', '使う所'], rows: [['a', 'b']] }] })), /行 1: 行は columns と同じ数（3）/);
  assert.deepEqual(await snapshot(root, SET), before);
});

test('AC-3: 同じ入力の 2 回目は「済み」で、差分が無い', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  assert.equal((await fill(root, manifest, FIXTURE)).status, 'filled');
  const before = { ...await snapshot(root, SET), ...await snapshot(root, `docs/product/intake/${manifest.id}`) };
  const again = await fill(root, manifest, FIXTURE);
  assert.equal(again.status, 'already');
  delete before[fileOf(manifest)];
  assert.deepEqual({ ...await snapshot(root, SET), ...await snapshot(root, `docs/product/intake/${manifest.id}`) }, before);
  // 違う入力で雛形の行が無い表: 足す事を明示しないと断り、明示すると表の終わりに足す（前の行は変えない）。
  const more = { tables: [{ doc: '23', table: '用語の一覧', columns: ['言葉', '意味', '使う所'], rows: [['差し戻し', '承認せずに経理へ返すこと', '訂正の承認']] }] };
  assert.match(await refused(fill(root, manifest, more)), /雛形の行がありません.*"add": true を書きます。前に requirements fill で入れた行を入れ直す時は、add を付けません（同じ行が新しい番号でもう 1 回入ります/);
  const glossary = await read(root, '23-用語.md');
  more.tables[0].add = true;
  assert.equal((await fill(root, manifest, more)).status, 'filled');
  assert.equal(await read(root, '23-用語.md'), `${glossary.trimEnd()}\n| 差し戻し | 承認せずに経理へ返すこと | 訂正の承認 |\n`);
});

test('済みと記録: 前に入れた入力でも、今の文書に抜けがあれば残りと次の手を返す（入れ直さない）。読めない記録は、名前と次の手を示して断る', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  assert.equal((await fill(root, manifest, FIXTURE)).status, 'filled');
  const clean = await fill(root, manifest, FIXTURE);
  assert.deepEqual([clean.status, clean.check.errors, clean.next], ['already', 0, undefined]);
  // 入れた後に、文書に雛形の行が戻った（抜けができた）。
  await writeFile(join(root, SET, '23-用語.md'), `${(await read(root, '23-用語.md')).trimEnd()}\n| 未確定 | 未確定 | 未確定 |\n`);
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const before = await snapshot(root, SET);
  const again = await fill(root, manifest, FIXTURE);
  assert.equal(again.status, 'already');
  assert.equal(again.check.aiFill, 1);
  assert.deepEqual(again.check.remaining.map(entry => [entry.code, entry.document]), [['template-row-left', '23-用語.md']]);
  assert.equal(typeof again.check.remaining[0].line, 'number');
  assert.match(again.next, /次の手（template-row-left）/);
  assert.match(again.note, /行を入れ直していません/);
  assert.deepEqual(await snapshot(root, SET), before, '黙って入れ直さない');
  // 記録が JSON でない・形が違う。
  const recordPath = join(root, 'docs/product/intake', manifest.id, FILL_RECORD_NAME);
  const good = await readFile(recordPath, 'utf8');
  for (const broken of ['{ "fills": [', JSON.stringify({ schemaVersion: 1, fills: {} }), JSON.stringify({ schemaVersion: 2, fills: [] }), JSON.stringify([]), JSON.stringify({ schemaVersion: 1, fills: [1] })]) {
    await writeFile(recordPath, broken);
    const message = await refused(fill(root, manifest, FIXTURE));
    assert.match(message, new RegExp(`入れた入力の記録（docs/product/intake/${manifest.id}/${FILL_RECORD_NAME}）を読めないか、形が違います`));
    assert.match(message, /\n次の手: docs\/product\/intake\/[^ ]+\/fill-record\.json を git で戻してから（commit に無い時は消してから）、同じコマンドをもう一度実行する。$/);
    assert.doesNotMatch(message, /SyntaxError|Unexpected|is not a function|not iterable/);
  }
  await writeFile(recordPath, good);
  assert.deepEqual(await snapshot(root, SET), before);
});

// 1 件目を本当に承認する（依頼の問いに答え、雛形を試験の材料で埋め、人の言葉で承認）。keepFunction: 1 件目の機能の行を残した組にする。
async function approvedFirst(t, { keepFunction = false } = {}) {
  const root = await project(t);
  const first = await expanded(root);
  for (const question of first.questions) if (question.status !== 'answered') await answerAsHuman(root, { id: first.id, question: question.id, answer: `合成の回答（${question.id}）` });
  let functionId = null;
  if (keepFunction) {
    functionId = (await allocateRequirementIds(root, { kinds: 'FN=1' })).ids.FN[0];
    const path = join(root, SET, '21-機能と画面.md');
    await writeFile(path, (await readFile(path, 'utf8')).replace('| 機能 | ID | 出どころ | 状態 |\n|---|---|---|---|\n| 未確定 | 未確定 | 未確定 | 未確定 |', `| 機能 | ID | 出どころ | 状態 |\n|---|---|---|---|\n| 訂正の登録 | ${functionId} | 依頼 | 合意 |`));
  }
  await fillRequirementTemplate(root);
  if (keepFunction) {
    const name = (await readdir(join(root, SET, '要求')))[0];
    await writeFile(join(root, SET, '要求', name), (await read(root, `要求/${name}`)).replace(/^機能: —$/m, `機能: ${functionId}`));
    await writeRequirementViews(join(root, SET), { tier: 2 });
    assert.ok(table(await read(root, '21-機能と画面.md'), '機能').rows.some(row => row[1] === functionId), '1 件目の機能の行が残っている');
  }
  await approveAsHuman(root, { id: first.id });
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current', '1 件目は本当に承認済み');
  const second = await expanded(root, { ...REQUEST, title: '在庫照会', summary: '在庫を照会できる画面を作って' });
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current');
  return { root, first, second, functionId };
}

test('承認済みのまとまり: ほかの依頼のフォルダーから、1 件目のまとまりの文書・要求の文書には書けない。全体の文書に足す事は、1 件目の承認が変わらない時だけ通る', async t => {
  const { root, first, second } = await approvedFirst(t);
  const before = await snapshot(root, SET);
  const firstRequirement = (await readdir(join(root, SET, '要求'))).map(name => /^REQ-\d+/.exec(name)[0]).sort()[0];
  const unitRule = { tables: [{ doc: '10-売上訂正', table: '業務の決まり', add: true, columns: ['決まり'], rows: [['在庫は照会だけ']] }] };
  const expected = /10-売上訂正 は、ほかのまとまりの文書です（この入口で書けるまとまりの文書と要求の文書は、この依頼の物だけ）。次の手: 承認済みのまとまりなので、承認の後の変更は、変更\/ に 1 件 1 ファイルで記録して/;
  assert.match(await refused(fill(root, second, unitRule)), expected);
  assert.match(await refused(fill(root, second, { tables: [{ doc: firstRequirement, table: '受入条件', add: true, rows: [['品番を入れると在庫が出る']] }] })), /は、ほかのまとまりの文書です.*承認済みのまとまりなので/);
  assert.match(await refused(fill(root, second, { tables: [{ doc: '21', table: '機能', add: true, columns: ['機能', '要求'], rows: [['在庫の照会', firstRequirement]] }] })), /は、ほかのまとまりの文書です/);
  assert.match(await refused(fill(root, second, { fields: [{ doc: firstRequirement, 優先度: '高' }] })), /は、ほかのまとまりの文書です/);
  assert.deepEqual(await snapshot(root, SET), before);
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current', '断った後も 1 件目は承認のまま');
  // 全体の文書に足す（この依頼の機能）: 1 件目の承認は変わらない。
  const added = await fill(root, second, { tables: [{ doc: '21', table: '機能', add: true, columns: ['機能', '印'], rows: [['在庫の照会', '@照会']] }, { doc: '10', table: '業務の決まり', columns: ['決まり'], rows: [['在庫は照会だけで、変更しない']] }] });
  assert.equal(added.status, 'filled');
  assert.ok(added.documents.includes('21-機能と画面.md') && added.documents.includes('10-在庫照会.md'));
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current', '全体の文書に足しても 1 件目は承認のまま');
  assert.deepEqual((await snapshot(root, SET))[`${SET}/10-売上訂正.md`], before[`${SET}/10-売上訂正.md`]);
});

test('承認済みのまとまり（1 件目の機能の行が残る組）: 全体の文書に足す行が 1 件目の承認した範囲に掛かる時は、書かずに断る', async t => {
  const { root, first, second, functionId } = await approvedFirst(t, { keepFunction: true });
  const before = { ...await snapshot(root, SET), ...await snapshot(root, 'work/approvals') };
  // 1 件目の機能に画面を足す（1 件目の承認した範囲に行が増える）。
  const message = await refused(fill(root, second, { tables: [{ doc: '21', table: '画面', add: true, columns: ['画面', '印', '機能', '誰が使う'], rows: [['在庫の画面', '@在庫画面', functionId, '経理']] }] }));
  assert.match(message, /この入力を入れると、承認済みのまとまり（10-売上訂正）の承認が要確認になります（承認した範囲に掛かる ID: UI-\d+/);
  assert.match(message, /文書も番号の記録も変えていません。\n次の手: 承認した範囲に掛かる行を入力から外して、同じコマンドをもう一度実行する/);
  assert.deepEqual({ ...await snapshot(root, SET), ...await snapshot(root, 'work/approvals') }, before);
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current');
  // この依頼の機能と画面を足す時は通り、1 件目の機能の行は残る。
  const rows = table(await read(root, '21-機能と画面.md'), '機能').rows;
  const added = await fill(root, second, { tables: [{ doc: '21', table: '機能', add: true, columns: ['機能', '印'], rows: [['在庫の照会', '@照会']] }, { doc: '21', table: '画面', add: true, columns: ['画面', '機能', '誰が使う'], rows: [['在庫の画面', '@照会', '経理']] }] });
  assert.equal(added.status, 'filled');
  assert.deepEqual(table(await read(root, '21-機能と画面.md'), '機能').rows.slice(0, rows.length), rows, '1 件目の機能の行はそのまま');
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current');
});

test('消せない表と見本の字と表示の失敗: 目標・機能・受入条件は 0 件にできず、見本の括弧の文は断り、表示の書き込みの失敗には作り直す手を示す', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  const before = await snapshot(root, SET);
  assert.deepEqual([...FILL_REQUIRED_TABLES], ['目標と測り方', '機能', '受入条件']);
  for (const [doc, name] of [['00', '目標と測り方'], ['21', '機能'], ['要求', '受入条件']]) assert.match(await refused(fill(root, manifest, { tables: [{ doc, table: name, rows: [] }] })), new RegExp(`（${name}）: この表の行は 0 件にできません`));
  assert.match(INTAKE_FILL_WITH, /使わない表は "rows": \[\] と書く（道具が雛形の行を消す。書き忘れた表は点検が言う。目標と測り方・機能・受入条件の 3 つは 0 件にできない）/);
  // 見本の字（展開の出力の fillExample の括弧の文）がそのまま: 断る。括弧つきの普通の文は通す。
  const example = intakeFillExample({ intakeId: manifest.id, documents: ['00-目的と範囲.md', '10-売上訂正.md'] }).content;
  const left = await refused(fill(root, manifest, example));
  // 残っている見本の字は、表ごとに 1 回で全部返る（見本の全部の表・節の文・欄）。
  assert.equal(left.match(/見本の字が \d+ か所に残っています/g).length, example.tables.length + example.texts.length + example.fields.length);
  assert.match(left, /tables\[1\]（目標と測り方）: 見本の字が 2 か所に残っています（行 1「（何ができるようになるか）」、行 1「（どう測るか）」）。中身に書き替えるか、当てはまらない行を消します/);
  assert.match(left, /（受入条件）: 見本の字が 5 か所に残っています（行 1「（ふつうの流れ: [^」]+」、行 2「（権限の無い人が試した時: [^」]+」、行 3「（入力が抜けている・誤っている時: [^」]+」、行 4「（途中の状態の時: [^」]+」、行 5「（一覧や集計で見える物: [^」]+」）/);
  assert.match(left, /（機能とデータの対応）: 見本の字が 3 か所に残っています（columns「@データ （作るデータの名前）」、columns「@既存 （既にあるデータの名前）」、行 1「（機能の名前）（@機能）」）/);
  assert.match(left, /texts\[1\][^:\n]*: 見本の字が 1 か所に残っています（「（どう確かめて、誰が受け入れを判断するか）」）/);
  assert.match(left, /fields\[1\]: 見本の字が 1 か所に残っています（優先度「（高・中・低）」）/);
  assert.deepEqual(await snapshot(root, SET), before);
  // 表示の書き込みの途中で落ちる: 正本と番号の記録は戻り、表示を作り直す手が出る。
  const message = await refused(fill(root, manifest, FIXTURE, { writeViews: async dir => { await mkdir(join(dir, '表示'), { recursive: true }); await writeFile(join(dir, '表示', '点検の結果.md'), '作りかけ\n'); throw new Error('表示を書けない（試験）'); } }));
  assert.match(message, /書き込みの途中で失敗しました（表示を書けない（試験））。文書と番号の記録は元に戻しました。表示（表示\/）は作りかけで残っています。\n次の手: 原因を直して requirements views --tier 2 --write で表示を作り直してから、同じコマンドをもう一度実行する/);
  const after = await snapshot(root, SET);
  for (const path of Object.keys(before).filter(path => !path.includes('/表示/'))) assert.equal(after[path], before[path], path);
  assert.equal(after[`${SET}/表示/点検の結果.md`], '作りかけ\n');
  const ok = await fill(root, manifest, { tables: [{ doc: '23', table: '用語の一覧', columns: ['言葉', '意味', '使う所'], rows: [['推移', '（月ごとの）売上の移り変わり', '（推移の画面）']] }] });
  assert.equal(ok.status, 'filled', '括弧つきの普通の文は断らない');
});

test('AC-4: 承認を止める物・回答用紙の問い・回答の記録は、同じ行を手で入れた時と同じ', async t => {
  const byTool = await project(t);
  const first = await expanded(byTool);
  await fill(byTool, first, FIXTURE);
  // 同じ行を手で書く: 道具が書いた正本の文を、別の案件に 1 つずつ書く（依頼の ID だけを替える）。
  const byHand = await project(t);
  const second = await expanded(byHand);
  for (const [path, text] of Object.entries(await snapshot(byTool, SET))) {
    if (path.includes('/表示/') || !path.endsWith('.md')) continue;
    await writeFile(join(byHand, path), text.replaceAll(first.id, second.id));
  }
  await writeRequirementViews(join(byHand, SET), { tier: 2 });
  const summary = async root => {
    const set = await checkRequirementSet(join(root, SET), { tier: 2 });
    const sources = await readRequirementSources(join(root, SET));
    const record = JSON.parse(renderRequirementViews(sources, { tier: 2 }).get(VIEW_RECORD_NAME));
    const model = parseRequirementSet(sources);
    return { approval: set.approval, errors: set.errors.map(entry => entry.code), sheets: record.answerSheets.map(sheet => ({ answerer: sheet.answerer, questions: sheet.questions, held: sheet.held ?? false })),
      stopping: model.issues.filter(issue => issue.approval.stops).map(issue => issue.id), answers: sources.find(source => source.path === '01-回答の記録.md').text };
  };
  const tool = await summary(byTool), hand = await summary(byHand);
  assert.ok(tool.stopping.length >= 8, `承認を止める未決が残る（${tool.stopping.length} 件）`);
  assert.deepEqual(tool, hand);
});

test('AC-5: 書き込みの途中で失敗しても、文書と番号の記録が元のまま', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  const before = await snapshot(root, SET);
  let count = 0;
  const message = await refused(fill(root, manifest, FIXTURE, { write: async (path, text) => { count += 1; if (count === 4) throw new Error('書けない（試験）'); await atomicWrite(path, text); } }));
  assert.match(message, /書き込みの途中で失敗しました（書けない（試験））。文書と番号の記録は元に戻しました/);
  assert.equal(count, 4, '3 つ書いた後に失敗した');
  const after = await snapshot(root, SET);
  for (const path of Object.keys(before).filter(path => !path.includes('/表示/'))) assert.equal(after[path], before[path], path);
  assert.deepEqual(Object.keys(after).filter(path => !path.includes('/表示/')), Object.keys(before).filter(path => !path.includes('/表示/')));
  assert.ok(existsSync(join(root, fileOf(manifest))), '入力のファイルは消さない');
  // 戻した後は、同じ入力がそのまま通る。
  assert.equal((await fill(root, manifest, FIXTURE)).status, 'filled');
});

test('断る形: 状態・人の答え・重い観点・値のある行・使えない組は、文書を変えずに次の手を示す', async t => {
  const root = await project(t);
  const draft = await createBriefIntake(root, { ...REQUEST, title: '在庫照会' });
  const early = await refused(fill(root, draft, FIXTURE));
  assert.match(early, /骨子の合意と展開（intake expand）の前です/);
  assert.match(early, /\n次の手: /);
  assert.ok(!existsSync(join(root, SET)), '組を作らない');
  const other = await project(t);
  const manifest = await expanded(other);
  const before = await snapshot(other, SET);
  const one = (doc, name, columns, row, extra = {}) => ({ tables: [{ doc, table: name, columns, rows: [row], ...extra }] });
  assert.deepEqual([...FILL_STATES], ['提案', '合意待ち']);
  for (const state of ['合意', '確定', '合意済み', '決定']) assert.match(await refused(fill(other, manifest, one('21', '機能', ['機能', '状態'], ['一覧を見る', state]))), new RegExp(`状態「${state}」は書けません`));
  assert.match(await refused(fill(other, manifest, one('30', '未決の一覧', ['決めること', '承認', '戻せるか', '困ること', '状態'], ['x', '止めない', '戻せる', 'y', '決定'], { add: true }))), /状態「決定」は書けません/);
  assert.match(await refused(fill(other, manifest, one('24', '例の一覧', ['場面（数字の入った例）', '種類', '起きることの候補', '決まり', '人の答え'], ['x', '通常', 'A: a B: b', '—', 'A']))), /人の答えは「まだ聞いていない」だけ/);
  assert.match(await refused(fill(other, manifest, one('02', '非機能', ['観点', '値'], ['権限', '全員が見られる']))), /「権限」は重い観点です/);
  assert.match(await refused(fill(other, manifest, one('02', '非機能', ['観点', '値', '状態'], ['量', '月 10 件', '合意']))), /非機能の表に書ける列は 観点・値/);
  assert.match(await refused(fill(other, manifest, one('30', '未決の一覧', ['決めること', '承認', '戻せるか', '困ること'], ['x', '止めない', '戻せる', 'y']))), /雛形の行がありません/);
  assert.match(await refused(fill(other, manifest, one('21', '機能', ['機能', '印'], ['一覧を見る', 'FN 1']))), /ID は仮の印/);
  assert.match(await refused(fill(other, manifest, { texts: [{ doc: '00', section: '背景と目的', text: '書き換える' }] })), /「未確定」のままではありません/);
  assert.match(await refused(fill(other, manifest, { tables: [{ doc: '23', table: '用語の一覧', columns: ['言葉', '意味', '使う所'], rows: [['a', 'b', 'c']] }, { doc: '23', table: '用語の一覧', columns: ['言葉', '意味', '使う所'], rows: [['d', 'e', 'f']] }] })), /同じ表・節.*が 2 回/);
  assert.match(await refused(fillRequirements(other, { file: join(other, 'docs/product/requirements/23-用語.md') })), /依頼の記録のフォルダーの直下の \.json/);
  assert.ok(FILL_FILE_MAX_BYTES >= 3 * 12_000, '上限は実測（約 12 KB）の 3 倍より大きい');
  await writeFile(join(other, fileOf(manifest)), JSON.stringify({ texts: [{ section: '受け入れの方法', text: 'あ'.repeat(FILL_FILE_MAX_BYTES) }] }));
  assert.match(await refused(fillRequirements(other, { file: join(other, fileOf(manifest)) })), /ファイルが大きすぎます/);
  // メモリの点検で止める物（入力の形から来る失敗）: 無い番号への参照は、書く前に返す。
  assert.ok(FILL_BLOCKING_CODES.includes('undefined-reference'));
  assert.match(await refused(fill(other, manifest, one('21', '画面', ['画面', '機能', '誰が使う'], ['一覧', 'FN-99', '経理']))), /点検（undefined-reference）/);
  assert.deepEqual(await snapshot(other, SET), before, 'どの断りでも、文書と番号の記録は元のまま');
  // 承認済みのまとまり（依頼の記録に承認がある）には使えない。
  const intakePath = join(other, 'docs/product/intake', manifest.id, 'intake.json');
  const record = JSON.parse(await readFile(intakePath, 'utf8'));
  await writeFile(intakePath, JSON.stringify({ ...record, status: 'accepted', approval: { actor: '依頼した人', decidedAt: '2026-12-29T00:00:00.000Z' } }));
  assert.match(await refused(fill(other, manifest, FIXTURE)), /承認済みです.*\n次の手: 承認の後の変更は、変更\//);
  assert.deepEqual(await snapshot(other, SET), before);
});

test('AC-8: 前の名前（00-製品.md）の案件でも動く。2 件目の依頼は、1 件目の行と承認の記録を変えない', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  await rename(join(root, SET, '00-目的と範囲.md'), join(root, SET, '00-製品.md'));
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const result = await fill(root, manifest, FIXTURE);
  assert.equal(result.status, 'filled');
  assert.ok(result.documents.includes('00-製品.md'));
  assert.equal(result.check.aiFill, 0, JSON.stringify(result.check.remaining));
  assert.ok(!existsSync(join(root, SET, '00-目的と範囲.md')), '新しい名前の文書をもう 1 本作らない');
  // 2 件目の依頼（新しいまとまり）。
  const second = await expanded(root, { ...REQUEST, title: '在庫照会', summary: '在庫を照会できる画面を作って' });
  const firstDocuments = Object.fromEntries(Object.entries(await snapshot(root, SET)).filter(([path]) => path.endsWith('10-売上訂正.md') || /要求\/REQ-01-/.test(path)));
  assert.equal(Object.keys(firstDocuments).length, 2);
  const kept = { ...await snapshot(root, 'work/approvals'), ...await snapshot(root, `docs/product/intake/${manifest.id}`) };
  const shared = table(await read(root, '21-機能と画面.md'), '機能').rows;
  const input = { tables: [
    { doc: '10', table: '業務の決まり', columns: ['決まり', '印'], rows: [['在庫は照会だけで、変更しない', '@照会だけ']] },
    { doc: 'まとまり', table: '状態の移り変わり', rows: [] },
    { table: '受入条件', rows: [['品番を入れると、今の在庫の数が表示される']] },
    { doc: '21', table: '機能', add: true, columns: ['機能', '印'], rows: [['在庫の照会', '@照会']] },
  ] };
  // まとまりの文書は 10- で始まる物が 2 つ。「10」「まとまり」は、この依頼のまとまりを指す。要求の文書は、この依頼のまとまりの 1 つに決まる。
  const added = await fill(root, second, input);
  assert.deepEqual(added.documents.sort(), ['10-在庫照会.md', '21-機能と画面.md', (await readdir(join(root, SET, '要求'))).filter(name => name.includes('在庫')).map(name => `要求/${name}`)[0]].sort());
  const after = await snapshot(root, SET);
  for (const [path, text] of Object.entries(firstDocuments)) assert.equal(after[path], text, `1 件目の ${path} は変わらない`);
  assert.deepEqual({ ...await snapshot(root, 'work/approvals'), ...await snapshot(root, `docs/product/intake/${manifest.id}`) }, kept, '1 件目の依頼の記録と承認の記録は変わらない');
  const rows = table(await read(root, '21-機能と画面.md'), '機能').rows;
  assert.deepEqual(rows.slice(0, shared.length), shared, '1 件目の機能の行はそのまま');
  assert.deepEqual(rows.at(-1), ['在庫の照会', added.ids['@照会'], 'AI の提案', '提案']);
  assert.ok(Number(added.ids['@照会'].slice(3)) > Math.max(...shared.map(row => Number(row[1].slice(3)))), '番号は 1 件目の続き');
  // 承認の前のほかのまとまりの文書も、この入口では書けない（次の手は 1 つずつの編集）。
  assert.match(await refused(fill(root, second, { tables: [{ doc: '10-売上訂正', table: '業務の決まり', add: true, columns: ['決まり'], rows: [['x']] }] })), /10-売上訂正 は、ほかのまとまりの文書です.*次の手: その行を 1 つずつ編集する/);
  // 文書を省いて 2 つの文書にある節を指すと、どの文書かを聞き返す。
  assert.match(await refused(fill(root, second, { tables: [{ table: '業務の決まり', rows: [] }] })), /「業務の決まり」の節は .* にあります。doc で文書を指します/);
});

test('AC-9: | ・改行・引用符・バックスラッシュ・@ を含む文でも表を壊さず、メールの @ を印と取り違えない', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  const meaning = '区切りは a|b と書く\n2 行目 "引用" と \'引用\' と C:\\temp\\x と連絡先 tanaka.taro@example.co.jp と @@名前 と @用語の印';
  const result = await fill(root, manifest, { tables: [
    { doc: '21', table: '機能', columns: ['機能', '印'], rows: [['一覧を見る', '@用語の印']] },
    { doc: '23', table: '用語の一覧', columns: ['言葉', '意味', '使う所'], rows: [['区切り', meaning, '一覧 | 明細']] },
  ] });
  const glossary = table(await read(root, '23-用語.md'), '用語の一覧');
  assert.deepEqual(glossary.rows, [
    ['区切り', `区切りは a／b と書く 2 行目 "引用" と '引用' と C:\\temp\\x と連絡先 tanaka.taro@example.co.jp と @名前 と ${result.ids['@用語の印']}`, '一覧 ／ 明細'],
  ]);
  const model = parseRequirementSet(await readRequirementSources(join(root, SET)));
  assert.ok(model.definitions[result.ids['@用語の印']], '印の番号が定義として読める');
  // 空の欄は、道具が決められない列なら誤りにする（推測で足さない）。
  assert.match(await refused(fill(root, manifest, { tables: [{ doc: '22', table: 'データの例', columns: ['データ', '例'], rows: [['連絡先', ' \n ']] }] })), /列「例」がありません/);
  // メールの形でない @ で、定義の無い名前は、知らない印として返す（字の @ は @@ と書く）。
  assert.match(await refused(fill(root, manifest, { tables: [{ doc: '22', table: 'データの例', columns: ['データ', '例'], rows: [['連絡先', '担当は @tanaka です']] }] })), /知らない印 @tanaka.*字の @ は @@ と書きます/);
});

// 見本の字を、中身に書き替える（決まった値しか書けない欄は、その値にする）。
const EXAMPLE_VALUES = { '（作る順番。1 から）': '1', '（通常 か 境界）': '通常', '（止める（まとまりの名前） か 止めない）': '止めない', '（戻せる か 戻せない）': '戻せる', '（高・中・低）': '高', '既存（テーブルの名前）': '既存（sales.daily_sales）',
  'A: （候補） B: （候補）': 'A: 甲 B: 乙', '@データ （作るデータの名前）': '@データ 訂正の依頼', '@既存 （既にあるデータの名前）': '@既存 日次の売上', '（機能の名前）（@機能）': '一覧を見る（@機能）', '架空: （架空の 1 行）': '架空: 12 月 1 日の 1 行', '（置き場所。未定なら「設計で決める」）': '設計で決める', '（止める（まとまりの名前） か 止めない）': '止める（売上訂正）' };
function writeExample(example, overrides = {}) {
  const walk = value => (typeof value === 'string' ? (example.words.has(value) ? overrides[value] ?? EXAMPLE_VALUES[value] ?? `${value.replace(/^（|）$/g, '')} を書いた文` : value)
    : Array.isArray(value) ? value.map(walk) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)])) : value);
  return walk(example.content);
}
// 展開の出力の案内と見本（fillWith・fillExample・next・fill・skip・ids）の字の合計の上限（今の値に少しの余裕）。
const GUIDE_MAX = 5900;

test('見本と雛形: 見本の表と列は、雛形の見出しと列に一致する（AI が書く表は全部見本にあり、見本に無い列は道具が入れる列だけ）', async () => {
  const FILES = { '00': 'product.md', '02': 'overall.md', '10': 'unit.md', 要求: 'requirement.md', '20': 'business-flow.md', '21': 'functions-screens.md', '22': 'data.md', '23': 'glossary.md', '24': 'examples.md', '30': 'open-issues.md' };
  // 展開が骨子の文から書く表（AI は埋めない）と、道具が決まった値を入れる列。
  const TOOL_TABLES = { '00': ['利用者と関係者', '答える人', '範囲'] };
  const TOOL_COLUMNS = ['出どころ', '状態', '未決', '答える人', '人の答え', '決める時', '決める人', '仮の答え（おすすめ）と理由', 'いつまでに', '要求'];
  const example = intakeFillExample({ intakeId: 'x', documents: ['00-目的と範囲.md', '10-売上訂正.md'] }).content;
  const keyOf = doc => (doc === '要求' ? '要求' : doc.slice(0, 2));
  const tablesOf = text => {
    const found = new Map(); let heading = null;
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    lines.forEach((line, at) => {
      if (line.startsWith('## ')) heading = line.slice(3).trim();
      else if (heading && !found.has(heading) && line.startsWith('|') && /^\|[-| :]+\|\s*$/.test(lines[at + 1] ?? '')) found.set(heading, { columns: line.split('|').slice(1, -1).map(item => item.trim()), rows: [] });
      else if (heading && found.has(heading) && line.startsWith('|') && !/^\|[-| :]+\|\s*$/.test(line)) found.get(heading).rows.push(line.split('|').slice(1, -1).map(item => item.trim()));
    });
    return found;
  };
  for (const [key, file] of Object.entries(FILES)) {
    const text = await readFile(join(repository, 'harness/templates/requirements-v3', file), 'utf8');
    const templates = tablesOf(text);
    const mine = example.tables.filter(entry => keyOf(entry.doc) === key);
    const expected = [...templates.keys()].filter(name => !(TOOL_TABLES[key] ?? []).includes(name));
    assert.deepEqual(mine.map(entry => entry.table).filter(name => name !== '受入条件'), expected, `${file}: 雛形の表が全部、同じ並びで見本にある`);
    for (const entry of mine) {
      if (entry.table === '受入条件') { assert.match(text, /## 受入条件\r?\n\r?\n- \{\{acId\}\}: 未確定/); assert.deepEqual(entry.columns, ['受入条件', '決まり']); continue; }
      const template = templates.get(entry.table);
      if (entry.table === '機能とデータの対応') { assert.deepEqual(template.columns, ['機能', '未確定']); assert.equal(entry.columns[0], '機能'); continue; }
      const idColumn = template.columns.find(column => /^(?:例|未決)?ID$/.test(column));
      const columns = entry.columns.map(column => (column === '印' ? idColumn : column));
      for (const column of columns) assert.ok(template.columns.includes(column), `${file} ${entry.table}: 見本の列「${column}」が雛形にある`);
      if (entry.table === '非機能') {
        assert.deepEqual(entry.columns, ['観点', '値']);
        assert.deepEqual(entry.rows.map(row => row[0]), template.rows.map(row => row[template.columns.indexOf('観点')]).filter(aspect => !HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect)), '見本の観点は、雛形の観点の行のうち、軽い観点と同じ');
        assert.equal(entry.rows.length, 6);
        continue;
      }
      assert.deepEqual(template.columns.filter(column => !columns.includes(column) && !TOOL_COLUMNS.includes(column)), [], `${file} ${entry.table}: 見本に無い雛形の列は、道具が入れる列だけ`);
    }
  }
  assert.deepEqual([...new Set(example.tables.map(entry => keyOf(entry.doc)))].sort(), Object.keys(FILES).sort(), '見本の文書は、雛形の文書と同じ');
  const product = await readFile(join(repository, 'harness/templates/requirements-v3/product.md'), 'utf8');
  for (const entry of example.texts) assert.match(product, new RegExp(`^## ${entry.section}\\r?$`, 'm'));
  const requirement = await readFile(join(repository, 'harness/templates/requirements-v3/requirement.md'), 'utf8');
  for (const key of Object.keys(example.fields[0]).filter(key => key !== 'doc')) assert.match(requirement, new RegExp(`^${key}:`, 'm'), `要求の文書の欄 ${key}`);
  // 2 件目からの依頼の見本: 全体の文書の表は足す形（"add": true）で、製品に 1 回だけ書く所（作らない文書・非機能・受け入れの方法）は出さない。
  const later = intakeFillExample({ intakeId: 'x', documents: ['00-目的と範囲.md', '11-在庫.md'], shared: 'existing' }).content;
  for (const entry of later.tables) assert.equal(entry.add === true, !/^11-|^要求$/.test(entry.doc), `${entry.doc} ${entry.table}`);
  assert.deepEqual(later.tables.filter(entry => ['作らない文書と理由', '非機能'].includes(entry.table)), []);
  assert.equal(later.texts, undefined);
});

test('表の名前と使わない表: 頭だけ合う名前は 1 つに決まる時だけ受け、無い名前にはその文書の表を並べる。使わない表は "rows": [] と書いた時だけ消し、書き忘れた表は雛形のまま残して点検が言う', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  const before = await snapshot(root, SET);
  // 無い名前・2 つに取れる名前: その文書の表の名前を並べて断る。知らない列には、その表の列を並べる。
  const message = await refused(fill(root, manifest, { tables: [
    { doc: '23', table: '言葉', columns: ['言葉', '意味', '使う所'], rows: [['a', 'b', 'c']] },
    { doc: '21', table: '画', columns: ['画面'], rows: [['a']] },
    { doc: '20', table: '今とこれからの違い', columns: ['業務', '現状'], rows: [['a', 'b']] },
  ] }));
  assert.match(message, /誤り 3 件/);
  assert.match(message, /23-用語 に「言葉」の表がありません（この文書の表: 用語の一覧）/);
  assert.match(message, /21-機能と画面 に「画」の表がありません（この文書の表: 機能・画面・画面の移り変わり）/);
  assert.match(message, /知らない列「現状」があります。この表の列は 業務・今・これから・理由/);
  assert.deepEqual(await snapshot(root, SET), before);
  // 頭だけ合う名前（「用語」→「用語の一覧」）は受け、受けた事を defaults に出す。使わない表は "rows": [] と書いた時だけ消え、消した表は defaults に出る。
  const result = await fill(root, manifest, { tables: [
    { doc: '21', table: '機能', columns: ['機能', '印'], rows: [['一覧を見る', '@機能']] },
    { doc: '21', table: '画面', columns: ['画面', '印', '機能', '誰が使う'], rows: [['一覧', '@画面', '@機能', '経理']] },
    { doc: '23', table: '用語', columns: ['言葉', '意味', '使う所'], rows: [['訂正', '売上の数字を直すこと', '一覧']] },
    { doc: '10', table: '状態の移り変わり', rows: [] },
    { doc: '22', table: '機能とデータの対応', rows: [] },
  ] });
  assert.equal(result.status, 'filled');
  const defaults = JSON.stringify(result.defaults);
  assert.match(defaults, /23-用語: 表「用語」=用語の一覧/);
  assert.match(defaults, /10-売上訂正: 表「状態の移り変わり」=雛形の行を消した（\\"rows\\": \[\]）/);
  assert.match(defaults, /22-データ: 表「機能とデータの対応」=雛形の行を消した（\\"rows\\": \[\]）/);
  assert.deepEqual(table(await read(root, '23-用語.md'), '用語の一覧').rows, [['訂正', '売上の数字を直すこと', '一覧']]);
  assert.deepEqual(table(await read(root, '10-売上訂正.md'), '状態の移り変わり').rows, []);
  assert.doesNotMatch(await read(root, '22-データ.md'), /\| 機能 \| 未確定 \|/);
  assert.doesNotMatch((await read(root, '22-データ.md')).replace(/\r\n/g, '\n'), /\n\n\n/, '表を消した後に、空行が 2 つ並ばない');
  // 書き忘れた表（入力に無い表）は触らない: 雛形の行が残り、点検（template-row-left）がその表を言い、次の手が出し直し方を言う。
  assert.doesNotMatch(defaults, /画面の移り変わり|例の一覧/);
  assert.match(await read(root, '21-機能と画面.md'), /## 画面の移り変わり[\s\S]*\n\| 未確定 \| 未確定 \| 未確定 \| 未確定 \| 未確定 \|/);
  assert.match(await read(root, '24-確かめる例.md'), /^\| 未確定 \|/m);
  const leftAt = code => result.check.remaining.filter(entry => JSON.stringify(entry).includes(code));
  const transitionLine = (await read(root, '21-機能と画面.md')).replace(/\r\n/g, '\n').split('\n').findIndex(line => line === '| 未確定 | 未確定 | 未確定 | 未確定 | 未確定 |') + 1;
  assert.ok(leftAt('template-row-left').some(entry => /21-機能と画面/.test(JSON.stringify(entry)) && JSON.stringify(entry).includes(String(transitionLine))), `点検が 画面の移り変わり の雛形の行（21-機能と画面 の ${transitionLine} 行目）を言う: ${JSON.stringify(leftAt('template-row-left'))}`);
  assert.ok(result.next.includes('雛形の行が残る表（書き忘れた表）は、その表だけを書いた入力を、もう 1 回 requirements fill で渡せる（"add" は付けない）。使わない表は "rows": [] と書く。'), result.next);
  // 出し直しは 1 回で済む: まだ雛形の残る表だけを書いた 2 つ目の入力が、add なしで通る。
  const again = await fill(root, manifest, { tables: [
    { doc: '21', table: '画面の移り変わり', columns: ['操作', '元の画面', '行き先の画面', '条件'], rows: [['経理がアプリを開く', '（はじめ）', result.ids['@画面'], '']] },
    { doc: '24', table: '例の一覧', rows: [] },
  ] });
  assert.equal(again.status, 'filled');
  assert.doesNotMatch(await read(root, '21-機能と画面.md'), /^\| 未確定 \|/m);
  assert.doesNotMatch(await read(root, '24-確かめる例.md'), /^\| 未確定 \|/m);
  assert.ok(!again.check.remaining.some(entry => /template-row-left/.test(JSON.stringify(entry)) && /21-機能と画面|24-確かめる例/.test(JSON.stringify(entry))));
  // 見本のどの表にも同じ扱い: 見本の表を 1 つずつ抜いた入力では、その表の雛形の行が、どれも残る（消えない）。
  // 抜くのは、ほかの行から印で指されない表の全部（印を定義する表を抜くと、指す側の行が先に断られる）。
  const example = intakeFillExample({ intakeId: manifest.id, documents: ['00-目的と範囲.md', '10-売上訂正.md'] });
  const full = writeExample(example);
  const FILE_OF = { '00': '00-目的と範囲.md', '02': '02-全体に関わること.md', '10': '10-売上訂正.md', '20': '20-業務フロー.md', '21': '21-機能と画面.md', '22': '22-データ.md', '23': '23-用語.md', '24': '24-確かめる例.md' };
  const templateOf = Object.fromEntries(await Promise.all(Object.entries(FILE_OF).map(async ([key, file]) => [key, await read(await pristine(), file)])));
  const droppable = full.tables.filter(entry => entry.add !== true && entry.doc !== '要求' && (!entry.columns.includes('印') || entry.table === '例の一覧') && entry.table !== '非機能');
  assert.deepEqual(droppable.map(entry => entry.table), ['まとまりと順番', '作らない文書と理由', '状態の移り変わり', '今とこれからの違い', 'これからの業務の流れ', '画面の移り変わり', '機能とデータの対応', 'データの例', '用語の一覧', '例の一覧']);
  for (const dropped of droppable) {
    const fresh = await project(t);
    const made = await expanded(fresh);
    const output = await fill(fresh, made, { ...full, tables: full.tables.filter(entry => entry !== dropped) });
    const key = dropped.doc.slice(0, 2);
    assert.equal(sectionOf(await read(fresh, FILE_OF[key]), dropped.table), sectionOf(templateOf[key], dropped.table), `${dropped.table}: 入力に無い表は、雛形のまま残る`);
    assert.ok(output.check.codes.includes('template-row-left'), `${dropped.table}: 点検が言う`);
  }
  async function pristine() { const clean = await project(t); await expanded(clean); return clean; }
});
const sectionOf = (text, heading) => { const lines = text.replace(/\r\n/g, '\n').split('\n'); const start = lines.indexOf(`## ${heading}`); const end = lines.findIndex((line, at) => at > start && line.startsWith('## ')); return lines.slice(start, end < 0 ? undefined : end).join('\n'); };

// 展開の出力（最後に出た物）の見本。見本の字の集合（words）は、同じ引数で作った見本から取る。
const lastExpandOutput = () => JSON.parse(console.log.mock.calls.map(call => call.arguments[0]).filter(text => typeof text === 'string' && text.includes('"stage": "expanded"')).at(-1));
const printedExample = (output, shared) => { const example = { content: output.fillExample.content }; Object.defineProperty(example, 'words', { value: intakeFillExample({ intakeId: 'x', shared }).words }); return example; };

test('見本のとおりに書くと 1 回で通る: 新しい組でも、本当に展開した 2 件目（段 2・段 3・前の名前の組）でも、見本の字を中身に替えた入力が失敗 0 件で入る。人の言葉として入れた行は出力に並ぶ', async t => {
  // 新しい組: 失敗 0 件。権限の決まりは AI の提案・提案で入り（人の印を待つ）、@依頼 で入れた行は fromRequest に並ぶ。
  const root = await project(t);
  const manifest = await expanded(root);
  const first = await fill(root, manifest, writeExample(printedExample(lastExpandOutput(), 'new')));
  assert.equal(first.status, 'filled');
  assert.deepEqual([first.check.errors, first.check.remaining], [0, []], '新しい組の見本は、字を替えるだけで失敗 0 件');
  const rules = table(await read(root, '10-売上訂正.md'), '業務の決まり');
  const sourceAt = rules.columns.indexOf('出どころ'), stateAt = rules.columns.indexOf('状態');
  assert.deepEqual(rules.rows.map(row => [row[sourceAt], row[stateAt]]), [[`依頼 ${manifest.id}`, '合意待ち'], ['AI の提案', '提案'], ['AI の提案', '提案']], '人の言葉の行だけが依頼・合意待ち。権限の行と AI が足した行は、AI の提案・提案');
  assert.match(INTAKE_FILL_WITH, /出どころの @依頼 は、依頼か骨子に人の言葉がある行だけ。無ければ空のまま（人の印を待つ）/);
  assert.deepEqual(first.fromRequest.rows, [{ document: '10-売上訂正', table: '業務の決まり', id: first.ids['@決まり1'], text: '人の言葉から来た決まり を書いた文' }]);
  assert.match(first.fromRequest.note, /人の言葉が無い行は、出どころを「AI の提案」、状態を「提案」に直す/);
  // 2 件目（段 2）: 展開の出力の見本は足す形で、今ある「機能とデータの対応」に新しいデータの列を右に足す。1 件目の行の字は変わらない。
  const SECOND = { '（作る順番。1 から）': '2', '（止める（まとまりの名前） か 止めない）': '止める（在庫照会）', '@データ （作るデータの名前）': '@データ 在庫', '@既存 （既にあるデータの名前）': '@既存 在庫の元', '（機能の名前）（@機能）': '在庫の照会（@機能）', '既存（テーブルの名前）': '既存（inv.stock）' };
  for (const [label, tier, legacy] of [['段 2', '2', false], ['段 3', '3', false], ['前の名前の組・段 2', '2', true]]) {
    const other = await project(t);
    const one = await expanded(other);
    if (legacy) { await rename(join(other, SET, '00-目的と範囲.md'), join(other, SET, '00-製品.md')); await writeRequirementViews(join(other, SET), { tier: 2 }); }
    assert.equal((await fill(other, one, FIXTURE)).status, 'filled', label);
    const matrixBefore = table(await read(other, '22-データ.md'), '機能とデータの対応');
    const linesBefore = (await read(other, '22-データ.md')).split('\n').filter(line => line.startsWith('|'));
    const two = await expanded(other, { ...REQUEST, title: '在庫照会', summary: '在庫を照会できる画面を作って', tier });
    const output = lastExpandOutput();
    assert.equal(output.id, two.id, label);
    assert.deepEqual(output.fillExample, JSON.parse(JSON.stringify(intakeFillExample({ intakeId: two.id, documents: [legacy ? '00-製品.md' : '00-目的と範囲.md', two.artifacts.requirementPath], shared: 'existing' }))), `${label}: 2 件目の見本`);
    assert.match(two.artifacts.requirementPath, /1\d-在庫照会\.md$/);
    const result = await fill(other, two, writeExample(printedExample(output, 'existing'), SECOND), { tier: Number(tier) });
    assert.equal(result.status, 'filled', label);
    assert.deepEqual([result.check.errors, result.check.remaining], [0, []], `${label}: 2 件目の見本は、字を替えるだけで失敗 0 件`);
    const matrix = table(await read(other, '22-データ.md'), '機能とデータの対応');
    assert.deepEqual(matrix.columns, [...matrixBefore.columns, `${result.ids['@データ']} 在庫`, `${result.ids['@既存']} 在庫の元`], `${label}: 新しいデータの列は見出しの右`);
    assert.deepEqual(matrix.rows.slice(0, matrixBefore.rows.length), matrixBefore.rows.map(row => [...row, '', '']), `${label}: 前からの行は、新しい列が空欄`);
    assert.deepEqual(matrix.rows.at(-1), [`在庫の照会（${result.ids['@機能']}）`, ...matrixBefore.columns.slice(1).map(() => ''), '作 読', '読'], `${label}: 書かなかった今の列は空欄`);
    const linesAfter = (await read(other, '22-データ.md')).split('\n').filter(line => line.startsWith('|'));
    for (const line of linesBefore.filter(line => !/^\|[-| :]+\|\s*$/.test(line))) assert.ok(linesAfter.some(now => now === line || now.startsWith(line.trimEnd())), `${label}: 前からの行の字は変わらない（${line}）`);
  }
});

test('文書の題と文書の名前が違う依頼（--title と --name）でも、見本のまとまりの名前は文書の題で、未決の止める先と揃い、見本のとおりに書くと 1 回で通る', async t => {
  const root = await project(t);
  const title = '売上訂正の登録と部門別推移の分析';
  const manifest = await expanded(root, { ...REQUEST, title, name: '売上訂正' });
  assert.match(manifest.artifacts.requirementPath, /10-売上訂正\.md$/, '文書の名前は --name');
  const output = lastExpandOutput();
  const order = output.fillExample.content.tables.find(entry => entry.table === 'まとまりと順番');
  assert.deepEqual(order.rows[0].slice(0, 2), [title, '10-売上訂正.md'], '見本のまとまりは文書の題、文書は文書の名前');
  // 重い決まりに結ぶ未決を、見本のまとまりの名前で止める: 点検が「止めるまとまりが違う」と言わない。
  const result = await fill(root, manifest, writeExample(printedExample(output, 'new'), { '（止める（まとまりの名前） か 止めない）': `止める（${order.rows[0][0]}）` }));
  assert.equal(result.status, 'filled');
  assert.deepEqual([result.check.errors, result.check.remaining], [0, []]);
  assert.ok((await read(root, '30-未決.md')).split('\n').filter(line => /ISS-\d/.test(line) && line.includes('止める（')).every(line => line.includes(`止める（${title}）`)), '道具が書いた行と、見本で足した行の止める先が同じ');
});

test('機能とデータの対応に足す: 今の列は見出しの字・ID・名前で当てる。合わない列は、文書を変えずに次の手 1 つで断る。雛形の見出しに、データでない列を書き込まない', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  // 雛形の見出しを書き換える前に、列を確かめる。ほかの文書の表の名前そのもの（22 の「機能」）は、頭だけの一致で受けない。
  const untouched = await snapshot(root, SET);
  assert.match(await refused(fill(root, manifest, { tables: [{ doc: '22', table: '機能', columns: ['機能', '印'], rows: [['訂正の登録', '']] }] })), /22-データ に「機能」の表がありません（この文書の表: データの一覧・機能とデータの対応・データの例。「機能」の表は 21-機能と画面 にあります）/);
  assert.match(await refused(fill(root, manifest, { tables: [{ doc: '22', table: '機能とデータの対応', columns: ['機能', '印'], rows: [['訂正の登録', '']] }] })), /（機能とデータの対応）: データの列ではない列があります（印）。2 列目からは "@印 データの名前"/);
  assert.deepEqual(await snapshot(root, SET), untouched);
  await fill(root, manifest, FIXTURE);
  const before = await snapshot(root, SET);
  const matrix = table(await read(root, '22-データ.md'), '機能とデータの対応');
  const [header] = matrix.columns.slice(1);
  const id = /^DATA-\d+/.exec(header)[0], name = header.replace(/^DATA-\d+\s*/, '');
  const functionName = matrix.rows[0][0];
  // 今の見出しに無い列（印でない字）: 今の列を並べて断る。文書は変えない。
  const message = await refused(fill(root, manifest, { tables: [{ doc: '22', table: '機能とデータの対応', add: true, columns: ['機能', '無い列'], rows: [[functionName, '読']] }] }));
  assert.match(message, /文書も番号の記録も変えていません/);
  assert.ok(message.includes(`データの列ではない列があります（無い列）。今の見出しのデータの列は ${matrix.columns.slice(1).join('・')} です。新しいデータの列は "@印 データの名前" と書きます`), message);
  assert.equal(message.match(/次の手: /g).length, 1);
  assert.match(await refused(fill(root, manifest, { tables: [{ doc: '22', table: '機能とデータの対応', add: true, columns: ['機能', id, name], rows: [[functionName, '読', '読']] }] })), /今の見出しの同じ列を指す列が 2 つあります/);
  assert.deepEqual(await snapshot(root, SET), before);
  // ID だけ・名前だけで当てられる。書かなかった今の列は空欄。
  for (const column of [id, name, header]) {
    await fill(root, manifest, { tables: [{ doc: '22', table: '機能とデータの対応', add: true, columns: ['機能', column], rows: [[`${functionName} ${column === id ? '甲' : column === name ? '乙' : '丙'}`.replace(' ', '・'), '読']] }] });
  }
  const after = table(await read(root, '22-データ.md'), '機能とデータの対応');
  assert.deepEqual(after.columns, matrix.columns);
  assert.deepEqual(after.rows.slice(0, matrix.rows.length), matrix.rows);
  assert.deepEqual(after.rows.slice(matrix.rows.length).map(row => row.slice(1)), [1, 2, 3].map(() => ['読', ...matrix.columns.slice(2).map(() => '')]));
});

test('承認済みの 1 件目がある組: 2 件目が「機能とデータの対応」に新しいデータの列を足す時は、書く前の承認の範囲の点検に任せる', async t => {
  const { root, first, second, functionId } = await approvedFirst(t, { keepFunction: true });
  const input = { tables: [
    { doc: '21', table: '機能', add: true, columns: ['機能', '印'], rows: [['在庫の照会', '@機能']] },
    { doc: '22', table: 'データの一覧', add: true, columns: ['データ', '印', '中身', '機能', '置き場所'], rows: [['在庫', '@データ', '品目・数量', '@機能', '設計で決める']] },
    { doc: '22', table: '機能とデータの対応', add: true, columns: ['機能', '@データ 在庫'], rows: [['在庫の照会（@機能）', '作 読']] },
  ] };
  // 1 件目はデータを持たず、対応の表を消してある: 2 件目のデータで、節の終わりに表を作る。1 件目の承認は current のまま。
  assert.doesNotMatch(await read(root, '22-データ.md'), /^\| 機能 \|/m);
  const made = await fill(root, second, input);
  assert.equal(made.status, 'filled');
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current', '表を作っても、1 件目の承認は current');
  const matrix = table(await read(root, '22-データ.md'), '機能とデータの対応');
  assert.deepEqual([matrix.columns, matrix.rows], [['機能', `${made.ids['@データ']} 在庫`], [[`在庫の照会（${made.ids['@機能']}）`, '作 読']]]);
  // 今ある表に、新しいデータの列を足す（今の列は書かない）: 列は右に足され、前からの行は空欄。1 件目の承認は current のまま（外れる時は、書く前に断る決まり）。
  const more = await fill(root, second, { tables: [
    { doc: '22', table: 'データの一覧', add: true, columns: ['データ', '印', '中身', '機能', '置き場所'], rows: [['在庫の元', '@元', '品目・数量', made.ids['@機能'], '既存（inv.stock）']] },
    { doc: '22', table: '機能とデータの対応', add: true, columns: ['機能', '@元 在庫の元'], rows: [[`在庫の照会（${made.ids['@機能']}）`, '読']] },
  ] });
  assert.equal(more.status, 'filled');
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current', '列を足しても、1 件目の承認は current');
  const widened = table(await read(root, '22-データ.md'), '機能とデータの対応');
  assert.deepEqual(widened.columns, [...matrix.columns, `${more.ids['@元']} 在庫の元`]);
  assert.deepEqual(widened.rows, [[...matrix.rows[0], ''], [matrix.rows[0][0], '', '読']]);
  assert.ok(functionId);
});

test('fromRequest: 出どころを字で「依頼 <ID>」「依頼」と書いた行も並ぶ（点検が人の言葉と見る形と同じ）。括弧の中にあるだけの行は並ばない', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  const result = await fill(root, manifest, { tables: [
    { doc: '21', table: '機能', columns: ['機能', '印'], rows: [['一覧を見る', '@機能']] },
    { doc: '10', table: '業務の決まり', columns: ['決まり', '印', '出どころ', '状態'], rows: [
      ['印で書いた決まり', '@印', '@依頼', '合意待ち'],
      ['ID つきの字で書いた決まり', '@字', `依頼 ${manifest.id}`, '合意待ち'],
      ['字だけで書いた決まり', '@短', '依頼', '合意待ち'],
      ['括弧の中にあるだけの決まり', '@括弧', `AI の提案（依頼 ${manifest.id} から）`, '提案'],
      ['出どころを書かない決まり', '@空', '', ''],
    ] },
  ] });
  assert.deepEqual(result.fromRequest.rows.map(row => [row.id, row.text]), [[result.ids['@印'], '印で書いた決まり'], [result.ids['@字'], 'ID つきの字で書いた決まり'], [result.ids['@短'], '字だけで書いた決まり']]);
  // 並ぶ条件は、点検の見方（isAiAdded）と同じ: 入れた後の出どころで比べる。
  const rules = table(await read(root, '10-売上訂正.md'), '業務の決まり');
  const sourceAt = rules.columns.indexOf('出どころ');
  assert.deepEqual(rules.rows.filter(row => !isAiAdded(row[sourceAt])).map(row => row[1]), result.fromRequest.rows.map(row => row.id));
  assert.equal(rules.rows.length, 5);
});

test('承認済みの 1 件目の行が対応の表にある組: 新しいデータの列を足す入力は 1 回で入り、1 件目の承認は current のまま。承認済みの機能を書いた行を足す入力は、文書も承認も変えずに断る', async t => {
  const root = await project(t);
  const first = await expanded(root);
  const manifest = JSON.parse(await readFile(join(root, 'docs/product/intake', first.id, 'intake.json'), 'utf8'));
  for (const question of manifest.questions.filter(item => item.status !== 'answered')) {
    if (question.resolutionOwner === 'agent-investigation') await answerIntake(root, { id: first.id, question: question.id, answer: `資料で確かめた（${question.id}）`, via: 'agent' });
    else await answerAsHuman(root, { id: first.id, question: question.id, answer: `${question.id} は依頼のとおりにする` });
  }
  await fill(root, first, { tables: [
    { doc: '21', table: '機能', columns: ['機能', '印'], rows: [['訂正の登録', '@登録']] },
    { doc: '00', table: '目標と測り方', columns: ['目標', '印', '測り方'], rows: [['漏れを無くす', '@目標', '漏れ 0 件']] },
    { doc: '22', table: 'データの一覧', columns: ['データ', '印', '中身', '機能', '置き場所'], rows: [['売上訂正', '@訂正', '差額', '@登録', '設計で決める']] },
    { doc: '22', table: '機能とデータの対応', columns: ['機能', '@訂正 売上訂正'], rows: [['訂正の登録（@登録）', '作']] },
  ] });
  await fillRequirementTemplate(root, { tier: 2 });
  await approveAsHuman(root, { id: first.id });
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current', '1 件目は本当に承認済み');
  const approvedMatrix = table(await read(root, '22-データ.md'), '機能とデータの対応');
  assert.equal(approvedMatrix.rows.length, 1, '対応の表に 1 件目の行がある');
  const receiptPath = join(root, 'work/approvals', first.sessionId, 'product-intent.json');
  const receipt = await readFile(receiptPath, 'utf8');
  const matrixKey = Object.keys(JSON.parse(receipt).requirementScopes[0].rows).find(key => key.includes('#機能とデータの対応#'));
  assert.ok(matrixKey, '1 件目の対応の表の行は、承認した範囲にある');
  const second = await expanded(root, { ...REQUEST, title: '在庫照会', summary: '在庫を照会できる画面を作って' });
  const firstFunction = /（(FN-\d+)）/.exec(approvedMatrix.rows[0][0])[1];
  // まだ断る形: 承認済みの機能を書いた行を対応の表に足す（1 件目の承認した範囲に行が増える）。文書も承認も変えず、次の手に対応の表の決まりが出る。
  const before = await snapshot(root, SET);
  const message = await refused(fill(root, second, { tables: [
    { doc: '22', table: 'データの一覧', add: true, columns: ['データ', '印', '中身', '機能', '置き場所'], rows: [['在庫', '@データ', '品目・数量', '—', '既存（inv.stock）']] },
    { doc: '22', table: '機能とデータの対応', add: true, columns: ['機能', '@データ 在庫'], rows: [[`訂正の取り消し（${firstFunction}）`, '読']] },
  ] }));
  assert.match(message, /承認済みのまとまり（[^）]*売上訂正[^）]*）の承認が要確認になります/);
  assert.match(message, /次の手: 承認した範囲に掛かる行を入力から外して、同じコマンドをもう一度実行する（その行を入れる時は、承認の後の変更は、変更\/ に 1 件 1 ファイルで記録して、変更の承認を得てから正本の行を直す）。「機能とデータの対応」は、新しいデータの列を足すだけ（前からの行は空欄のまま）なら承認はそのままで入る。承認済みの機能を書いた行を足す時だけ、承認した範囲に掛かる。$/);
  assert.deepEqual(await snapshot(root, SET), before, '文書は変わらない');
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current', '承認は current のまま');
  // 2 件目が新しいデータの列を足す入力（機能・データの一覧・対応の表）は 1 回で入り、1 件目の行は空欄の列が増えるだけ。承認は current のまま。
  const made = await fill(root, second, { tables: [
    { doc: '21', table: '機能', add: true, columns: ['機能', '印'], rows: [['在庫の照会', '@機能']] },
    { doc: '22', table: 'データの一覧', add: true, columns: ['データ', '印', '中身', '機能', '置き場所'], rows: [['在庫', '@データ', '品目・数量', '@機能', '設計で決める']] },
    { doc: '22', table: '機能とデータの対応', add: true, columns: ['機能', '@データ 在庫'], rows: [['在庫の照会（@機能）', '作 読']] },
  ] });
  assert.equal(made.status, 'filled');
  const widened = table(await read(root, '22-データ.md'), '機能とデータの対応');
  assert.deepEqual(widened.columns, [...approvedMatrix.columns, `${made.ids['@データ']} 在庫`]);
  assert.deepEqual(widened.rows, [[...approvedMatrix.rows[0], ''], [`在庫の照会（${made.ids['@機能']}）`, '', '作 読']]);
  const status = await approvalScopeStatus(root, first.sessionId);
  assert.deepEqual([status.state, status.changed, status.added, status.removed], ['current', [], [], []], '列を足しても、1 件目の承認は current');
  assert.equal(await readFile(receiptPath, 'utf8'), receipt, '承認の受領証は書き換えない');
  // 手で 1 件目の行の新しい列に字を入れると、要確認になる（空欄の列だけを見逃す）。
  const dataPath = join(root, SET, '22-データ.md');
  const widenedText = await readFile(dataPath, 'utf8');
  const firstRow = widenedText.split('\n').find(line => line.startsWith(`| ${approvedMatrix.rows[0][0]} |`));
  await writeFile(dataPath, widenedText.replace(firstRow, firstRow.replace(/\|\s*\|$/, '| 読 |')));
  const touched = await approvalScopeStatus(root, first.sessionId);
  assert.deepEqual([touched.state, touched.changed], ['needs-review', [matrixKey]]);
});

test('AC-6: 展開の出力と手順書が「行は 1 つのファイルで渡す。埋めるプログラムは書かない」と言い、そのまま使える見本を出す', async t => {
  assert.match(INTAKE_FILL_WITH, /1 つのファイル/);
  assert.match(INTAKE_FILL_WITH, /requirements fill --file/);
  assert.match(INTAKE_FILL_WITH, /埋めるプログラムは書かない/);
  assert.match(INTAKE_FILL_WITH, /1 つずつの編集は、後の直しだけ/);
  assert.ok(INTAKE_FILL.every(line => typeof line === 'string'));
  assert.match(INTAKE_IDS, /requirements fill で渡す行の番号は、仮の印/);
  const skill = await readFile(join(repository, 'harness/skills/define-work/SKILL.md'));
  assert.ok(skill.length <= 63338, `define-work の SKILL.md は ${skill.length} バイト（上限 63,338）`);
  const text = skill.toString('utf8');
  assert.match(text, /requirements fill --file/);
  assert.match(text, /埋めるプログラムは書かない/);
  assert.match(text, /1 つずつの編集は、後の直しだけ/);
  for (const copy of ['.claude/skills/define-work/SKILL.md', '.github/skills/define-work/SKILL.md']) {
    if (existsSync(join(repository, copy))) assert.match(await readFile(join(repository, copy), 'utf8'), /requirements fill --file/, `${copy} も同じ`);
  }
  // 展開の出力の見本は、この案件の実際の文書の名前で作られ、そのまま入口に渡せる。
  const root = await project(t);
  const manifest = await expanded(root);
  const printed = console.log.mock.calls.at(-1).arguments[0];
  const output = JSON.parse(printed);
  assert.equal(output.fillWith, INTAKE_FILL_WITH);
  for (const phrase of ['文書を読み直さなくてよい（表の名前と列は fillExample にある。骨子の中身は会話にある）', '行の数は見本に合わせず、中身の数だけ書く', 'どの機能にも受入条件を 1 つ以上', '当てはまらない行は消す']) assert.ok(INTAKE_FILL_WITH.includes(phrase), phrase);
  assert.deepEqual(Object.keys(output).slice(-4), ['next', 'fill', 'skip', 'ids'], '今までの最後の 4 つの欄の並びは変わらない');
  assert.ok(output.fillExample.file.startsWith(`docs/product/intake/${manifest.id}/`));
  const own = intakeFillExample({ intakeId: manifest.id, documents: (await readdir(join(root, SET))).filter(name => name.endsWith('.md')) });
  assert.deepEqual(output.fillExample, JSON.parse(JSON.stringify(own)));
  // 見本は詰めて出す（表 1 つが 1 行。字下げをしない）。見本と案内（fillWith・fillExample・next・fill・skip・ids）の字の合計に上限を置く。
  const lines = printed.split('\n');
  for (const entry of own.content.tables) assert.ok(lines.includes(JSON.stringify(entry)) || lines.includes(`${JSON.stringify(entry)},`) || lines.some(line => line.startsWith(JSON.stringify(entry))), `${entry.table} は 1 行`);
  const guide = [...expandOutputText(Object.fromEntries(['fillWith', 'fillExample', 'next', 'fill', 'skip', 'ids'].map(key => [key, output[key]])))].length;
  assert.ok(guide <= GUIDE_MAX, `案内と見本の字の合計 ${guide} は ${GUIDE_MAX} 以下`);
  // 見本の括弧の文を中身に書き替えると、そのまま通る（括弧の文のままは断る: 別の試験）。
  const written = writeExample(own);
  const result = await fill(root, manifest, written);
  assert.equal(result.status, 'filled', '見本の形はそのまま通る');
  assert.deepEqual(result.check.aiFill, 0, 'AI が埋める物は残らない');
  // 展開の出力の next（最後に読む文）も、同じ入口を言う。手で直した後の views と check の案内は残る。
  assert.equal(output.next, INTAKE_NEXT_STEP.replaceAll('<段>', '2'));
  assert.match(output.next, /^要件の正本の組の雛形の行を requirements fill --file <依頼の記録のフォルダーの JSON> --tier 2 で 1 回で埋める/);
  assert.match(output.next, /その行だけを編集して requirements views --tier 2 --write → requirements check --tier 2 で、/);
  assert.match(output.next, /出力の tell のとおり、回答の画面を人に渡して止まる$/);
});

test('CLI: node tools/harness.mjs requirements fill --file が 1 回で埋め、表示を作り、次の手を返す。誤りは終了 1 で文書を変えない', async t => {
  const root = await project(t);
  const manifest = await expanded(root);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  const before = await snapshot(root, SET);
  await writeFile(join(root, fileOf(manifest)), JSON.stringify({ tables: [{ doc: '99', table: '機能', columns: ['機能'], rows: [['x']] }] }));
  const bad = run('requirements', 'fill', '--file', fileOf(manifest));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /requirements fill を実行できません/);
  assert.deepEqual(await snapshot(root, SET), before);
  assert.equal(run('requirements', 'fill', '--file', fileOf(manifest), '--write').status, 1, '知らない旗は断る');
  await writeFile(join(root, fileOf(manifest)), JSON.stringify(FIXTURE));
  const started = Date.now();
  const good = run('requirements', 'fill', '--file', fileOf(manifest));
  t.diagnostic(`CLI の 1 回の時間: ${Date.now() - started} ms`);
  assert.equal(good.status, 0, good.stderr);
  const output = JSON.parse(good.stdout);
  assert.equal(output.status, 'filled');
  assert.equal(output.check.errors, 0);
  assert.match(output.tell, /回答の画面ができました/);
  const check = run('requirements', 'check', '--tier', '2');
  assert.equal(check.status, 0, check.stderr);
  assert.match(run('--help').stdout, /requirements fill --file/);
  // 「済み」でも、今の文書に抜けがあれば、通常の抜けの時と同じ終了コード（1）。
  await writeFile(join(root, SET, '23-用語.md'), `${(await read(root, '23-用語.md')).trimEnd()}\n| 未確定 | 未確定 | 未確定 |\n`);
  run('requirements', 'views', '--tier', '2', '--write');
  await writeFile(join(root, fileOf(manifest)), JSON.stringify(FIXTURE));
  const again = run('requirements', 'fill', '--file', fileOf(manifest));
  assert.equal(again.status, 1, again.stderr);
  assert.equal(JSON.parse(again.stdout).status, 'already');
  assert.match(again.stderr, /行は入れ直していません。/);
});

test('承認済みの 1 件目がある組（製品全体の決まり）: 2 件目が範囲・利用者・目標・全体の決まりの行を足す入力は 1 回で入り、非機能の行を手で足しても、1 件目の承認は current のまま。承認した行と同じ名前の範囲の行を足す入力は、文書も承認も変えずに断る', async t => {
  const { root, first, second } = await approvedFirst(t);
  const receiptPath = join(root, 'work/approvals', first.sessionId, 'product-intent.json');
  const receipt = await readFile(receiptPath, 'utf8');
  const fixed = JSON.parse(receipt).requirementScopes[0].productRows;
  const scopeKey = Object.keys(fixed).find(key => key.includes('#範囲#'));
  assert.ok(scopeKey && Object.keys(fixed).some(key => /^NF-\d+$/.test(key)), '1 件目の承認は、製品全体の行を固定している');
  // 断る形: 承認した範囲の行と同じ名前の行を足して「作らない」と書く。
  const before = await snapshot(root, SET);
  const message = await refused(fill(root, second, { tables: [
    { doc: '00', table: '範囲', add: true, columns: ['範囲', '作る・作らない', '理由'], rows: [[scopeKey.split('#').pop(), '作らない', '2 件目の依頼']] },
  ] }));
  assert.match(message, /承認済みのまとまり（[^）]*売上訂正[^）]*）の承認が要確認になります/);
  assert.match(message, /製品全体の決まり（[^）]*）は、新しい行を足すだけなら承認はそのままで入る。承認した行を書き換える・消す入力と、承認した行と同じ名前の行（範囲・利用者）を足す入力は、承認した範囲に掛かる。$/);
  assert.deepEqual(await snapshot(root, SET), before, '文書は変わらない');
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current');
  // 足すだけの入力は 1 回で入る。
  const made = await fill(root, second, { tables: [
    { doc: '00', table: '目標と測り方', add: true, columns: ['目標', '印', '測り方'], rows: [['在庫切れを減らす', '@目標2', '月 1 件まで']] },
    { doc: '00', table: '範囲', add: true, columns: ['範囲', '作る・作らない', '理由'], rows: [['在庫を見る', '作る', '2 件目の依頼']] },
    { doc: '00', table: '利用者と関係者', add: true, columns: ['呼び名', '役割', '人数', '使う場面'], rows: [['倉庫の担当', '照会', '3 人', '毎朝']] },
    { doc: '02', table: '業務の決まり', add: true, columns: ['決まり', '印'], rows: [['在庫は見るだけで直さない', '@決まり2']] },
  ] });
  assert.equal(made.status, 'filled');
  // 非機能の行の追加は、この入口が受けない（値が「未確定」の行を埋めるだけ）ので、手で足す。
  const overallPath = join(root, SET, '02-全体に関わること.md');
  const overall = await readFile(overallPath, 'utf8');
  const lastAspect = overall.split('\n').filter(line => /^\| .* \| NF-\d+ \|/.test(line)).at(-1);
  await writeFile(overallPath, overall.replace(lastAspect, `${lastAspect}\n| 在庫の応答 | NF-99 | 応答 | 在庫の照会は 3 秒 | 依頼した人 | AI の提案 | 提案 | — |`));
  const status = await approvalScopeStatus(root, first.sessionId);
  assert.deepEqual([status.state, status.changed, status.added, status.removed], ['current', [], [], []], '足しただけなら 1 件目の承認は current');
  assert.ok(status.product.added.includes('NF-99') && status.product.added.some(key => key.endsWith('#範囲#在庫を見る')) && status.product.added.some(key => key.endsWith('#利用者と関係者#倉庫の担当')), `足した行は知らせに出る: ${status.product.added.join('、')}`);
  assert.ok(status.product.added.includes(made.ids['@目標2']));
  assert.equal(await readFile(receiptPath, 'utf8'), receipt, '承認の受領証は書き換えない');
});

// ---- 中身が 0 件の要件（目標・要求・受入条件）: 点検は知らせ（失敗にしない）、新しい承認は断る。本当の流れ（骨子 → 展開 → 埋める → 承認）で確かめる ----
const SCOPE_GAP_CODES = ['product-without-goal', 'unit-without-requirement', 'unit-without-acceptance', 'data-matrix-unknown-column', 'data-matrix-duplicate-column'];
const PRODUCT_NAME = '00-目的と範囲.md';
// 展開して、依頼の問いに人が答え、雛形を埋めた組（承認できる形）。
async function answeredSet(root, request = REQUEST) {
  const manifest = await expanded(root, request);
  for (const question of manifest.questions) if (question.status !== 'answered') await answerAsHuman(root, { id: manifest.id, question: question.id, answer: `合成の回答（${question.id}）` });
  await fillRequirementTemplate(root);
  return manifest;
}
// 正本の 1 つの文書を手で書き換えて、表示を作り直す。戻す関数を返す。
async function editByHand(root, name, change) {
  const path = join(root, SET, name);
  const before = await readFile(path, 'utf8');
  const after = change(before);
  assert.notEqual(after, before, `${name} を書き換えた`);
  await writeFile(path, after);
  await writeRequirementViews(join(root, SET), { tier: 2 });
  return async () => { await writeFile(path, before); await writeRequirementViews(join(root, SET), { tier: 2 }); };
}
const checked = async root => {
  const result = await checkRequirementSet(join(root, SET), { tier: 2 });
  return { errors: result.errors.map(entry => `${entry.code} ${entry.id ?? ''}`), gaps: result.notices.filter(entry => SCOPE_GAP_CODES.includes(entry.code)), approval: result.approval };
};
const approveRefusal = async (root, manifest) => { try { await approveAsHuman(root, { id: manifest.id }); } catch (error) { return error.message; } assert.fail('承認は断られるはず'); };
const receiptOf = (root, manifest) => join(root, 'work/approvals', manifest.sessionId, 'product-intent.json');
const GOAL_LINE = /^\| 依頼の業務を画面で行えるようにする \|[^\n]*\n/m;

test('中身が 0 件の要件: 目標・受入条件・要求の行を手で消すと、点検は失敗を増やさずに知らせ、intake approve は足りない物と次の手を言って断る。戻すと通る', async t => {
  const root = await project(t);
  const manifest = await answeredSet(root);
  const base = await checked(root);
  assert.deepEqual(base.gaps, [], '埋めた組に 0 件の知らせは無い');
  const requirementName = `要求/${(await readdir(join(root, SET, '要求')))[0]}`;
  const cases = [
    { label: '目標', name: PRODUCT_NAME, change: text => text.replace(GOAL_LINE, ''), code: 'product-without-goal', sameErrors: true,
      refusal: /承認を止める物が残っています: 製品の目標が 0 件（00-目的と範囲 の「目標と測り方」の表に行が無い[^\n]*\n次の手: AI が目的と範囲の文書の「目標と測り方」の表に、この製品で何ができるようになるかと、どう測るかを 1 行以上書く/ },
    { label: '受入条件', name: requirementName, change: text => text.replace(/^- AC-\d+: [^\n]*\n/gm, ''), code: 'unit-without-acceptance', sameErrors: false,
      refusal: /まとまり「売上訂正」の受入条件が 0 件（できたかを確かめる物が無い）[^\n]*\n(?:次の手: [^\n]*\n)*次の手: AI がこのまとまりの要求に、できたと確かめられる受入条件を 1 件以上書く/ },
    { label: '要求', name: requirementName, change: text => text.replace(/^状態: 合意待ち$/m, '状態: 不採用'), code: 'unit-without-requirement', sameErrors: false,
      refusal: /まとまり「売上訂正」の要求が 0 件（何を作るかが空）[^\n]*\n(?:次の手: [^\n]*\n)*次の手: AI がこのまとまりの要求を 1 件以上書く/ },
  ];
  for (const entry of cases) {
    const restore = await editByHand(root, entry.name, entry.change);
    const found = await checked(root);
    // 点検: 失敗にしない（目標の行を消しても、失敗の一覧は消す前と同じ）。知らせに足りない物と次の手が出る。
    if (entry.sameErrors) assert.deepEqual(found.errors, base.errors, `${entry.label}: 点検の失敗は消す前と同じ`);
    assert.ok(!found.errors.some(line => SCOPE_GAP_CODES.some(code => line.startsWith(code))), `${entry.label}: 0 件の code は失敗に出ない`);
    const notice = found.gaps.find(gap => gap.code === entry.code);
    assert.ok(notice, `${entry.label}: 知らせ ${entry.code}（出た物: ${found.gaps.map(gap => gap.code).join('、')}）`);
    assert.match(notice.detail, /このままでは、まとまりを承認できない（intake approve が断る）。次の手: AI が/);
    assert.deepEqual(found.approval.find(unit => unit.unit === '売上訂正').emptyScope.includes(entry.code), true, `${entry.label}: requirements check の approval に code が出る`);
    assert.equal(found.approval.find(unit => unit.unit === '売上訂正').canApprove, false);
    // 承認の 1 枚: まだ承認できないと言い、足りない物を出す。
    const sheet = await read(root, '表示/承認の1枚-売上訂正.md');
    assert.match(sheet, /まだ承認できません。/);
    assert.ok(sheet.includes(notice.detail.split('。このままでは')[0]), `${entry.label}: 承認の 1 枚に足りない物が出る`);
    // 承認: 断り、受領証を書かない。
    assert.match(await approveRefusal(root, manifest), entry.refusal, entry.label);
    assert.ok(!existsSync(receiptOf(root, manifest)), `${entry.label}: 受領証を書かない`);
    await restore();
  }
  assert.deepEqual(await checked(root), base, '戻すと、点検は元と同じ');
  await approveAsHuman(root, { id: manifest.id });
  assert.equal((await approvalScopeStatus(root, manifest.sessionId)).state, 'current', '戻すと承認できる');
});

test('止めすぎない: 2 件目の依頼（目標は 1 件目の物だけ）と、画面の無い依頼（パイプライン・ジョブ・分析だけ）は、0 件の点検で断られずに承認できる', async t => {
  // 2 件目: 目標の行は 1 件目が書いた物だけ。2 件目は自分の要求と受入条件だけを持つ。
  const { root, first, second } = await approvedFirst(t);
  for (const question of second.questions) if (question.status !== 'answered') await answerAsHuman(root, { id: second.id, question: question.id, answer: `合成の回答（${question.id}）` });
  await fillRequirementTemplate(root);
  assert.equal((await read(root, PRODUCT_NAME)).match(/^\| [^|\n]+ \| G-\d+ \|/gm).length, 1, '目標は 1 件目の 1 行だけ');
  assert.deepEqual((await checked(root)).gaps, []);
  await approveAsHuman(root, { id: second.id });
  assert.equal((await approvalScopeStatus(root, second.sessionId)).state, 'current', '2 件目を承認できる');
  assert.equal((await approvalScopeStatus(root, first.sessionId)).state, 'current', '1 件目は承認のまま');
  // 画面の無い依頼: 画面・画面の移り変わり・データの行が 0 件でも断らない（目標・要求・受入条件は 1 件ずつある）。
  for (const workload of [['data-pipeline'], ['automation'], ['analysis']]) {
    const other = await project(t);
    const manifest = await answeredSet(other, { title: '夜間の集計', summary: '売上を毎晩まとめる処理を作って', workload, tier: '2' });
    assert.deepEqual((await checked(other)).gaps, [], workload[0]);
    await approveAsHuman(other, { id: manifest.id });
    assert.equal((await approvalScopeStatus(other, manifest.sessionId)).state, 'current', `${workload[0]}: 承認できる`);
  }
});

test('止めすぎない: 画面の無い依頼を requirements fill で埋めた組（目標・機能・受入条件だけ。画面もデータも書かない）は、0 件の点検に何も出ない', async t => {
  const root = await project(t);
  const manifest = await expanded(root, { title: '夜間の集計', summary: '売上を毎晩まとめる処理を作って', workload: ['data-pipeline'], tier: '2' });
  const result = await fill(root, manifest, { tables: [
    { doc: '00', table: '目標と測り方', columns: ['目標', '印', '測り方'], rows: [['朝の会議の前に、前の日までの売上がまとまっている', '@目標', '朝 8 時に前の日の集計がある日の割合']] },
    { doc: '21', table: '機能', columns: ['機能', '印'], rows: [['夜間の集計', '@集計']] },
    { doc: '要求', table: '受入条件', columns: ['受入条件'], rows: [['夜間の処理の後に、前の日の売上の合計が支社ごとに 1 行ずつある']] },
  ] });
  assert.equal(result.status, 'filled');
  assert.deepEqual((await checked(root)).gaps, [], '0 件の知らせは無い');
  const status = await requirementApprovalStatus(root, manifest.artifacts.requirementPath);
  assert.deepEqual(status.emptyScope, [], '承認の止めに 0 件の物は無い');
  assert.ok(!status.reasons.some(reason => /が 0 件/.test(reason)), status.reasons.join(' / '));
});

test('前の承認: 承認した後に目標が採用でなくなっても（状態だけの変更）、承認は current のままで、点検は失敗を増やさずに知らせる', async t => {
  const root = await project(t);
  const manifest = await answeredSet(root);
  await approveAsHuman(root, { id: manifest.id });
  const before = await checked(root);
  await editByHand(root, PRODUCT_NAME, text => text.replace(/^(\| 依頼の業務を画面で行えるようにする \|[^\n]*\| )合意( \|)$/m, '$1不採用$2'));
  assert.equal((await approvalScopeStatus(root, manifest.sessionId)).state, 'current', '承認は要確認にならない');
  const after = await checked(root);
  assert.deepEqual(after.errors, before.errors, '点検の失敗は増えない');
  assert.deepEqual(after.gaps.map(gap => gap.code), ['product-without-goal']);
});

test('中身が 0 件の要件: 中身の無い行 1 つ（番号だけ・「—」・TODO・別の表の目標）では止めを抜けず、行はあるが中身が無いと番号を付けて断る。普通の短い文は通る', async t => {
  const root = await project(t);
  const manifest = await answeredSet(root);
  const requirementName = `要求/${(await readdir(join(root, SET, '要求')))[0]}`;
  const goal = /^\| 依頼の業務を画面で行えるようにする \|[^\n]*$/m;
  const cases = [
    { label: '番号だけの目標', name: PRODUCT_NAME, change: text => text.replace(goal, '|  | G-01 |  |  |  |'), code: 'product-without-goal', said: /の表に中身のある目標の行が無い。行はあるが、目標の欄に中身が無い: G-01。/ },
    { label: '「—」だけの目標', name: PRODUCT_NAME, change: text => text.replace(goal, '| — | G-01 | — | — | — |'), code: 'product-without-goal', said: /行はあるが、目標の欄に中身が無い: G-01。/ },
    { label: 'TODO の目標', name: PRODUCT_NAME, change: text => text.replace(goal, '| TODO | G-01 | TODO | AI の提案 | 仮 |'), code: 'product-without-goal', said: /行はあるが、目標の欄に中身が無い: G-01。/ },
    { label: '別の表の目標', name: PRODUCT_NAME, change: text => text.replace(GOAL_LINE, '').replace(/\n*$/, '\n\n## 確かめ方の控え\n\n| 確かめ方 | ID |\n|---|---|\n| 画面で見る | G-01 |\n'), code: 'product-without-goal', said: /「目標と測り方」でない表に書いた目標は数えない: G-01。/ },
    { label: '「—」の受入条件', name: requirementName, change: text => text.replace(/^(- AC-\d+: )[^\n（]*（要求:/m, '$1—（要求:'), code: 'unit-without-acceptance', said: /受入条件の行はあるが、本文に中身が無い: AC-\d+。/ },
    { label: 'TODO の受入条件', name: requirementName, change: text => text.replace(/^(- AC-\d+: )[^\n（]*（要求:/m, '$1TODO（要求:'), code: 'unit-without-acceptance', said: /受入条件の行はあるが、本文に中身が無い: AC-\d+。/ },
    { label: '題が TODO の要求', name: requirementName, change: text => text.replace(/^# [^\n]*$/m, '# TODO'), code: 'unit-without-requirement', said: /要求の行はあるが、題に中身が無い: REQ-\d+。/ },
  ];
  for (const entry of cases) {
    const restore = await editByHand(root, entry.name, entry.change);
    const found = await checked(root);
    assert.ok(!found.errors.some(line => SCOPE_GAP_CODES.some(code => line.startsWith(code))), `${entry.label}: 0 件の code は失敗に出ない`);
    const notice = found.gaps.find(gap => gap.code === entry.code);
    assert.ok(notice, `${entry.label}: 知らせ ${entry.code}（出た物: ${found.gaps.map(gap => gap.code).join('、')}）`);
    assert.match(notice.detail, entry.said, entry.label);
    assert.match(notice.id ?? '', /^(?:G|AC|REQ)-\d+$/, `${entry.label}: どの行かを番号で言う`);
    const refusal = await approveRefusal(root, manifest);
    assert.match(refusal, /承認を止める物が残っています: /, entry.label);
    assert.match(refusal, entry.said, entry.label);
    assert.ok(!existsSync(receiptOf(root, manifest)), `${entry.label}: 受領証を書かない`);
    await restore();
  }
  // 止めすぎない: 仮置きの語で始まる普通の短い文は中身がある（目標・受入条件・要求の題）。
  await editByHand(root, PRODUCT_NAME, text => text.replace(goal, '| 未定の受注を一覧で見られる | G-01 | 依頼した人が画面で確かめる | 依頼 | 合意 |'));
  await editByHand(root, requirementName, text => text.replace(/^(- AC-\d+: )[^\n（]*（要求:/m, '$1未定の受注が一覧に出る（要求:'));
  assert.deepEqual((await checked(root)).gaps, [], '普通の短い文に 0 件の知らせは出ない');
  await approveAsHuman(root, { id: manifest.id });
  assert.equal((await approvalScopeStatus(root, manifest.sessionId)).state, 'current', '普通の短い文は承認できる');
});

test('ハーネスを更新した後の表示の違い: 前の版の中身のままの表示が 1 つあると、点検は views-differ だけになり、文が更新の後にも出ると言う。作り直すと 0 件になり、承認は current のまま', async t => {
  const root = await project(t);
  const manifest = await answeredSet(root);
  await approveAsHuman(root, { id: manifest.id });
  const dir = join(root, SET);
  const before = await checkRequirementSet(dir, { tier: 2 });
  assert.deepEqual(before.errors, [], '承認した直後の点検は失敗 0 件');
  // 道具の版が変わって表示の中身が変わった形: 正本は触らず、表示の 1 ファイルだけが前の版の中身（今の道具が作る物と違う字面）。
  const view = join(dir, '表示/要求一覧.md');
  const current = await readFile(view, 'utf8');
  await writeFile(view, `${current}\n前の版の道具が出していた行\n`);
  const stale = await checkRequirementSet(dir, { tier: 2 });
  assert.deepEqual(stale.errors.map(entry => `${entry.code} ${entry.document}`), ['views-differ 表示/要求一覧.md'], '失敗は表示の違いだけ');
  assert.equal(stale.errors[0].detail, '表示が正本から作り直した物と違う（手で直したか、正本だけを直したか、ハーネスを更新した。更新の後なら作り直すだけでよく、承認は変わらない）');
  // 次の手と、会話の終わりの止めの文も、更新の後にも出る事と、作り直すだけでよい事を言う。
  assert.deepEqual(requirementsNextSteps(stale.errors.map(entry => entry.code), 2),
    [`次の手（views-differ）: 表示は正本から道具が作る物なので、requirements views --tier 2 --write で作り直す（表示を手で直さない）。${VIEWS_AFTER_UPDATE_NOTE}。`]);
  assert.equal(VIEWS_AFTER_UPDATE_NOTE, 'ハーネスを更新した後にも出る（その時は作り直すだけでよく、承認は変わらない）');
  assert.ok(requirementsStopMessage(stale.errors, 2).includes(`（表示を手で直さない。この失敗は${VIEWS_AFTER_UPDATE_NOTE}）`));
  assert.equal((await approvalScopeStatus(root, manifest.sessionId)).state, 'current', '表示が古い間も承認は current');
  // 作り直すだけで 0 件になる。正本は変わらず、承認はそのまま。
  const sources = await snapshot(root, SET);
  await writeRequirementViews(dir, { tier: 2 });
  assert.deepEqual((await checkRequirementSet(dir, { tier: 2 })).errors, [], '作り直すと失敗 0 件');
  assert.equal(await readFile(view, 'utf8'), current);
  const after = await snapshot(root, SET);
  assert.deepEqual(Object.keys(after).filter(path => !path.includes('/表示/') && after[path] !== sources[path]), [], '正本は変わらない');
  assert.equal((await approvalScopeStatus(root, manifest.sessionId)).state, 'current', '作り直しても承認は current');
});

test('前の承認と 2 件目: 目標が 0 件のまま承認が残る組に 2 件目を足すと、2 件目は断られ、目標を 1 行足すと通る。1 件目はずっと current', async t => {
  // 1 件目を承認した後に、目標を不採用にして 0 件にする（状態だけの変更なので、1 件目の承認は変わらない。目標が 0 件のまま承認が残る組になる）。
  const { root, first, second } = await approvedFirst(t);
  await editByHand(root, PRODUCT_NAME, text => text.replace(/^(\| 依頼の業務を画面で行えるようにする \|[^\n]*\| )合意( \|)$/m, '$1不採用$2'));
  const firstState = async () => (await approvalScopeStatus(root, first.sessionId)).state;
  assert.equal(await firstState(), 'current');
  for (const question of second.questions) if (question.status !== 'answered') await answerAsHuman(root, { id: second.id, question: question.id, answer: `合成の回答（${question.id}）` });
  await fillRequirementTemplate(root);
  assert.deepEqual((await checked(root)).gaps.map(gap => gap.code), ['product-without-goal']);
  // 2 件目: 断られる（受領証を書かない）。1 件目は current のまま。
  assert.match(await approveRefusal(root, second), /承認を止める物が残っています: [^\n]*製品の目標が 0 件（00-目的と範囲 の「目標と測り方」の表に行が無い/);
  assert.ok(!existsSync(receiptOf(root, second)), '2 件目の受領証を書かない');
  assert.equal(await firstState(), 'current', '2 件目が断られても 1 件目は current');
  // 目標を 1 行足す（番号は番号の記録から採る）と、2 件目が通る。1 件目は current のまま。
  const goalId = (await allocateRequirementIds(root, { kinds: 'G=1' })).ids.G[0];
  await editByHand(root, PRODUCT_NAME, text => text.replace(/^(\| 依頼の業務を画面で行えるようにする \|[^\n]*)$/m, `$1\n| 在庫をその場で答えられる | ${goalId} | 問い合わせに答えるまでの時間 | 依頼 | 合意 |`));
  assert.deepEqual((await checked(root)).gaps, []);
  assert.equal(await firstState(), 'current', '目標を足しても 1 件目は current');
  await approveAsHuman(root, { id: second.id });
  assert.equal((await approvalScopeStatus(root, second.sessionId)).state, 'current', '2 件目を承認できる');
  assert.equal(await firstState(), 'current', '1 件目はずっと current');
});
