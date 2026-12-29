// 骨子の合意の前に書くことを止める（要件 2026-12-10 の決めること 8・受入条件 AC-06・AC-07）。
// - 点検の code written-before-brief（tools/lib/intake-brief.mjs の writtenBeforeBrief と requirements check）
// - requirements new・design new の断り
// - 道具の次の手の文（requirements-next-steps.mjs）
// - 展開の後は今までどおり（00-製品 の 3 節の数え方・準備中の回答の画面・AI が埋めた後の問い）
// 会話の終わりの点検（hook の stop）は tests/hooks.test.mjs。合成の案件だけを使い、実資源へは接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import process from 'node:process';
import { createIntake, expandIntake } from '../tools/lib/intake.mjs';
import { BRIEF_STEPS, intakeBeforeBriefForDesign, intakeBeforeBriefForUnit, intakesBeforeBrief, WRITTEN_BEFORE_BRIEF_CODE, writtenBeforeBrief } from '../tools/lib/intake-brief.mjs';
import { createRequirementDocument } from '../tools/lib/product-documents.mjs';
import { createDesignDocument } from '../tools/lib/design-documents.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { answerScreenHolds, PRODUCT_REQUIRED_SECTIONS, templateGaps } from '../tools/lib/requirements-checks.mjs';
import { checkRequirementSet, listAnswerPages, readAnswerImportRecordText, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { AI_FILL_CODES, AI_FILL_STEP, BEFORE_BRIEF_CODE, BEFORE_BRIEF_ONLY_NOTE, BEFORE_BRIEF_STEP, beforeBriefNextSteps, INTAKE_NEXT_STEP, intakeNextStep, PRODUCT_KEPT_STEP, requirementsNextSteps, BEFORE_BRIEF_REMOVE, SCREEN_NOT_YET, SET_WITHOUT_INTAKE_CODE, SET_WITHOUT_INTAKE_KNOWN, setWithoutIntakeLine, setWithoutIntakeStep, UNOWNED_LATER_NOTE, NO_SOURCE_NOTE, WRITING_FORMS } from '../tools/lib/requirements-next-steps.mjs';
import { requirementsStopMessage, requirementsStopReason } from '../tools/lib/requirements-stop.mjs';
import { agreeBriefAsHuman, BRIEF_ANSWERS, createBriefIntake, createThroughBrief, expandBriefIntake, fillRequirementTemplate, setBriefAsHuman } from './helpers/intake-human.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const SET = 'docs/product/requirements';
const TITLE = '地域別の売り上げ分析';
const SUMMARY = '営業責任者が地域別売上の異常を見つける分析アプリを作って';
const REQUEST = { title: TITLE, summary: SUMMARY, workload: ['api'], tier: '2' };
const SECOND = { title: '在庫の照会', summary: '在庫を照会する画面を作りたい。', workload: ['api'], tier: '2' };
const temporaryBase = await realpath(tmpdir());

// at を渡した時は、その場所（試験が作った一時フォルダーの下）に案件を作る。
async function project(t, { at = null } = {}) {
  if (at) await mkdir(at, { recursive: true });
  const root = at ?? await mkdtemp(join(temporaryBase, 'harness-brief-guard-'));
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-brief-guard-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: TITLE }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
// 入れた CLI を持つ案件（CLI の入口の試験）。
async function installedProject(t) {
  const root = await project(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !AUTONOMOUS_ENV_KEYS.includes(key)));
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env });
  return { root, run };
}
async function put(root, path, text) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}
// AI が骨子の合意の前に手で書いた文書（形 3 の雛形を写した形）。
const productText = '---\nid: PRODUCT\ntitle: 製品\ndoc_format: 3\npart: 製品\nstatus: draft\n---\n\n# 製品\n\n## 背景と目的\n\n想像で書いた目的。\n';
const unitText = title => `---\nid: UNIT\ntitle: ${title}\ndoc_format: 3\npart: まとまり\nstatus: draft\n---\n\n# ${title}\n\n依頼の要約: 想像で書いた要約。\n`;
const requirementText = (id, unit) => `---\nid: ${id}\ndoc_format: 3\npart: 要求\nまとまり: ${unit}\n種類: 機能\n---\n\n# 想像で書いた要求\n\n## 説明\n\n想像。\n`;
const codesOf = found => found.errors.map(entry => entry.code);
const pathsOf = found => found.errors.map(entry => entry.path).sort();
const setRequired = async (root, id) => { for (const item of ['B-01', 'B-02', 'B-03']) await setBriefAsHuman(root, { id, item, answer: BRIEF_ANSWERS[item] }); };

// ---- AC-06: 点検の code written-before-brief ----

test('AC-06: 製品の 1 件目で骨子の合意の前に、要件の正本の組へ製品の文書・まとまりの文書・要求の文書を手で書くと written-before-brief になり、合意の後は消える', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  // 文書を書いていない間は失敗が無く、骨子の合意の前の依頼と次の手（最初の応答）だけを返す。
  const clean = await writtenBeforeBrief(root);
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.first, true);
  assert.deepEqual(clean.intakes.map(entry => entry.id), [created.id]);
  assert.ok(clean.intakes[0].next.includes(BRIEF_STEPS.first), '骨子の台帳が空の時の次の手は、依頼の言い直しと最初の問い');
  assert.ok(clean.intakes[0].next.includes(BRIEF_STEPS.noDocuments), '要件の文書はまだ書かない');
  // 手で書く。まとまりの文書は、依頼の名前の物と、名前も題も違う物（AI が別の名前を付けた時）。
  await put(root, `${SET}/00-製品.md`, productText);
  await put(root, `${SET}/10-${created.briefStage.name}.md`, unitText(TITLE));
  await put(root, `${SET}/10-売上の見える化.md`, unitText('売上の見える化'));
  await put(root, `${SET}/要求/REQ-01-地域別に見る.md`, requirementText('REQ-01', TITLE));
  await put(root, `${SET}/要求/REQ-02-別の名前.md`, requirementText('REQ-02', '売上の見える化'));
  // 形 3 でない直下の文書（依頼の名前でない物）と、表示/ の下は数えない。
  await put(root, `${SET}/メモ.md`, '# メモ\n');
  await put(root, `${SET}/表示/要求一覧.md`, '# 要求一覧\n');
  const found = await writtenBeforeBrief(root);
  assert.deepEqual([...new Set(codesOf(found))], [WRITTEN_BEFORE_BRIEF_CODE]);
  assert.equal(WRITTEN_BEFORE_BRIEF_CODE, BEFORE_BRIEF_CODE, '点検の code は 1 つ（次の手の文と同じ名前）');
  assert.deepEqual(pathsOf(found), [`${SET}/00-製品.md`, `${SET}/10-${created.briefStage.name}.md`, `${SET}/10-売上の見える化.md`, `${SET}/要求/REQ-01-地域別に見る.md`, `${SET}/要求/REQ-02-別の名前.md`].sort());
  for (const entry of found.errors) {
    assert.equal(entry.intake, created.id);
    assert.equal(entry.document, entry.path.slice(SET.length + 1), 'document は正本の組のフォルダーからの相対パス');
    assert.match(entry.detail, /骨子の合意の前に書かれた文書/);
    assert.match(entry.detail, /消すか置き場の外へ移す/);
  }
  // 必須の項目を記録すると、次の手は骨子の 1 枚（合意はまだなので失敗は残る）。
  await setRequired(root, created.id);
  const recorded = await writtenBeforeBrief(root);
  assert.equal(recorded.errors.length, 5);
  assert.match(recorded.intakes[0].next, /approval page --session .*-delivery --gate brief --write で骨子の 1 枚を作り/);
  // 有効な骨子の合意があれば、その依頼は「書いてよい」になり、失敗は消える（canWriteDocuments と同じ判定）。
  await agreeBriefAsHuman(root, created);
  const agreed = await writtenBeforeBrief(root);
  assert.deepEqual(agreed.errors, []);
  assert.deepEqual(agreed.intakes, []);
  assert.deepEqual(await intakesBeforeBrief(root), []);
});

test('AC-06: 製品の 2 件目の依頼では、既にある 00-製品 と承認済み・展開済みの別のまとまりの文書を止めず、その依頼のまとまりの文書と要求の文書だけを written-before-brief にする', async t => {
  const root = await project(t);
  const first = await createThroughBrief(root, REQUEST);
  const second = await createBriefIntake(root, SECOND);
  const clean = await writtenBeforeBrief(root);
  assert.equal(clean.first, false, '組を作った依頼があるので、製品の 1 件目ではない');
  assert.deepEqual(clean.errors, [], '既にある 00-製品・1 件目のまとまりの文書・1 件目の要求の文書は止めない');
  assert.deepEqual(clean.intakes.map(entry => entry.id), [second.id]);
  // 1 件目のまとまりに要求を足すのは今までどおり（承認済み・展開済みのまとまりは止めない）。
  const added = await createRequirementDocument(root, { unit: TITLE, title: '地域ごとの前年比を見る' });
  assert.ok(existsSync(join(root, added.path)));
  assert.deepEqual((await writtenBeforeBrief(root)).errors, []);
  // 2 件目のまとまりの文書を手で書く（依頼の名前の物・題が同じ別の名前の物）と、その要求の文書。
  await put(root, `${SET}/10-${second.briefStage.name}.md`, unitText(SECOND.title));
  await put(root, `${SET}/11-在庫.md`, unitText(SECOND.title));
  await put(root, `${SET}/要求/REQ-90-在庫を見る.md`, requirementText('REQ-90', SECOND.title));
  // 題も名前も違うまとまりの文書は、2 件目からは見分けられないので数えない（見ない範囲）。
  await put(root, `${SET}/10-別のまとまり.md`, unitText('別のまとまり'));
  const found = await writtenBeforeBrief(root);
  assert.deepEqual(pathsOf(found), [`${SET}/10-${second.briefStage.name}.md`, `${SET}/11-在庫.md`, `${SET}/要求/REQ-90-在庫を見る.md`].sort());
  assert.ok(found.errors.every(entry => entry.intake === second.id));
  assert.ok(!pathsOf(found).includes(`${SET}/00-製品.md`), '既にある 00-製品 を止めない');
  assert.ok(!pathsOf(found).some(path => path === first.artifacts.requirementPath || path === added.path), '1 件目の文書を止めない');
});

test('AC-06: 骨子の台帳の無い前の依頼・形 2 の案件・段 1 の依頼では、何も当てない（written-before-brief も次の手も出さず、requirements new は今までどおり）', async t => {
  // 前の依頼（内部の createIntake の既定。骨子の台帳が無い）。
  const old = await project(t);
  const manifest = await createIntake(old, REQUEST);
  assert.equal(manifest.brief, undefined);
  assert.deepEqual(await writtenBeforeBrief(old), { errors: [], intakes: [], first: false, timedOut: false });
  const added = await createRequirementDocument(old, { unit: TITLE, title: '地域ごとの前年比を見る' });
  assert.ok(existsSync(join(old, added.path)), '前の依頼のまとまりには今までどおり要求を足せる');
  assert.equal(await intakeBeforeBriefForUnit(old, TITLE), null);
  assert.equal(await intakeBeforeBriefForDesign(old, { session: manifest.sessionId, units: [TITLE] }), null);
  const errors = (await checkRequirementSet(join(old, SET), { tier: 2 })).errors;
  assert.ok(errors.length > 0 && errors.every(entry => entry.code !== WRITTEN_BEFORE_BRIEF_CODE), '雛形のままの組の今の失敗だけが出る');
  const reason = await requirementsStopReason(old, { deadline: 30_000 });
  assert.match(reason ?? '', /template-row-left/);
  assert.doesNotMatch(reason ?? '', /written-before-brief|骨子の問いを人に出して止まる/);
  // 形 2 の案件・段 1 の依頼（段の無い依頼は形 2 の要件定義を作る）。
  const plain = await project(t);
  const small = await createIntake(plain, { title: '列幅の調整', summary: '一覧の列幅を広げる。', workload: ['api'] });
  assert.equal(small.tier, undefined);
  assert.equal(small.brief, undefined);
  assert.deepEqual(await writtenBeforeBrief(plain), { errors: [], intakes: [], first: false, timedOut: false });
  assert.equal(await requirementsStopReason(plain, { deadline: 30_000 }), null);
  // 形 2 の文書がある案件に骨子の段の依頼を足しても、前からある形 2 の文書は止めない。
  const later = await createBriefIntake(plain, REQUEST);
  const found = await writtenBeforeBrief(plain);
  assert.deepEqual(found.errors, [], '前からある形 2 の要件定義・設計書・実行計画は止めない');
  assert.deepEqual(found.intakes.map(entry => entry.id), [later.id]);
});

test('AC-06: 実行計画と設計の文書の置き場は、依頼の名前の物と、依頼が骨子の合意の前の物だけの案件の ID ごとの設計の文書を written-before-brief にする（製品に 1 つの設計は見ない）', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const name = created.briefStage.name;
  await put(root, `work/plans/${name}-実行計画.md`, '# 実行計画\n');
  await put(root, `docs/product/functions/${name}-機能設計.md`, '# 機能設計\n');
  await put(root, 'docs/product/functions/FN-01-地域別の集計.md', '# 地域別の集計\n');
  await put(root, 'docs/product/tests/REQ-01-地域別に見る-テスト仕様.md', '# テスト仕様\n');
  // 見ない範囲: 製品に 1 つの設計（前からある物と見分けられない）と、名前の違う実行計画。
  await put(root, 'docs/product/architecture/全体設計.md', '# 全体設計\n');
  await put(root, 'work/plans/別の計画-実行計画.md', '# 実行計画\n');
  const found = await writtenBeforeBrief(root);
  assert.deepEqual(pathsOf(found), ['docs/product/functions/FN-01-地域別の集計.md', `docs/product/functions/${name}-機能設計.md`, 'docs/product/tests/REQ-01-地域別に見る-テスト仕様.md', `work/plans/${name}-実行計画.md`].sort());
  assert.ok(found.errors.every(entry => entry.document === null && entry.code === WRITTEN_BEFORE_BRIEF_CODE), '組の外の文書は document を持たず、path で示す');
  // 会話の終わりの点検の理由にも、組の外の文書が場所つきで出る（形 3 の文書が 1 つも無くても止める）。
  const reason = await requirementsStopReason(root, { deadline: 30_000 });
  assert.match(reason ?? '', /written-before-brief（docs\/product\/functions\/FN-01-地域別の集計\.md）/);
});

// ---- AC-06: requirements new・design new の断り ----

test('AC-06: requirements new は、骨子の合意の無い依頼のまとまりでは断り、次の手を出して何も作らない。合意と展開の後は作れる', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  await assert.rejects(createRequirementDocument(root, { unit: TITLE, title: '地域別に見る' }),
    error => /requirements new を実行できません: まとまり「地域別の売り上げ分析」は、骨子の合意の前の依頼（/.test(error.message)
      && /文書は作っていません。\n次の手: 依頼の言い直しと最初の問いを会話に出して止まる/.test(error.message) && error.message.includes(BRIEF_STEPS.noDocuments));
  // 製品の 1 件目では、名前の違うまとまりでも断る（まとまりの文書を手で書いてから足す道を閉じる）。
  await put(root, `${SET}/10-売上の見える化.md`, unitText('売上の見える化'));
  await assert.rejects(createRequirementDocument(root, { unit: '売上の見える化', title: '地域別に見る' }), /requirements new を実行できません/);
  assert.equal(existsSync(join(root, SET, '要求')), false, '要求の文書を作っていない');
  assert.equal(existsSync(join(root, SET, '番号の記録.json')), false, '番号も採っていない');
  await rm(join(root, SET), { recursive: true, force: true });
  // 骨子を記録して合意し、展開した後は今までどおり作れる。
  await expandBriefIntake(root, created);
  const added = await createRequirementDocument(root, { unit: TITLE, title: '地域ごとの前年比を見る' });
  assert.ok(existsSync(join(root, added.path)));
  // 2 件目の依頼（骨子の合意の前）のまとまりでは断り、1 件目のまとまりは断らない。
  const second = await createBriefIntake(root, SECOND);
  await put(root, `${SET}/10-${second.briefStage.name}.md`, unitText(SECOND.title));
  await assert.rejects(createRequirementDocument(root, { unit: SECOND.title, title: '在庫を見る' }), /requirements new を実行できません: まとまり「在庫の照会」は、骨子の合意の前の依頼/);
  assert.ok(existsSync(join(root, (await createRequirementDocument(root, { unit: TITLE, title: '支社ごとの内訳を見る' })).path)));
});

test('AC-06: design new は、骨子の合意の無い依頼（製品の 1 件目・その作業記録・その依頼のまとまりの ID）では断り、次の手を出す。ほかのまとまりの ID は今までの確かめへ進む', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  // 製品の 1 件目: 要件の正本の組が無い断りより先に、骨子の段の断りを出す。
  await assert.rejects(createDesignDocument(root, { id: 'FN-01', title: '地域別の集計' }),
    error => /design new を実行できません: FN-01 は、骨子の合意の前の依頼（/.test(error.message) && /次の手: 依頼の言い直しと最初の問いを会話に出して止まる/.test(error.message));
  assert.equal(existsSync(join(root, 'docs/product/functions')), false, '設計の文書を作っていない');
  await expandBriefIntake(root, created);
  // 展開の後（承認の前）は、骨子の段の断りではなく、今までの断り（21 に無い・承認の取り出しに無い）。
  await assert.rejects(createDesignDocument(root, { id: 'FN-01', title: '地域別の集計' }), error => !/骨子の合意の前の依頼/.test(error.message) && /21（part: 機能と画面）の表の行にありません|承認済みの作るものの決定の取り出しにありません/.test(error.message));
  // 2 件目の依頼（骨子の合意の前）の作業記録を渡した時は断る。
  const second = await createBriefIntake(root, SECOND);
  await assert.rejects(createDesignDocument(root, { id: 'FN-01', title: '地域別の集計', session: second.sessionId }), /design new を実行できません: FN-01 は、骨子の合意の前の依頼（.*「在庫の照会」）/);
  assert.equal((await intakeBeforeBriefForDesign(root, { units: [SECOND.title] }))?.id, second.id, 'ID のまとまりが全部その依頼のまとまりなら断る');
  assert.equal(await intakeBeforeBriefForDesign(root, { units: [SECOND.title, TITLE] }), null, '展開済みのまとまりにも結ぶ ID は断らない');
  assert.equal(await intakeBeforeBriefForDesign(root, { units: [TITLE] }), null);
});

// ---- AC-06: CLI の requirements check ----

test('AC-06: CLI の requirements check は、骨子の合意の前に書かれた文書があると written-before-brief で失敗し、stderr の先頭の次の手に「骨子の問いを人に出して止まる」を出す。組がまだ無い時は断らずに骨子の段の次の手を出す', async t => {
  const { root, run } = await installedProject(t);
  const create = run('intake', 'create', '--tier', '2', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api');
  assert.equal(create.status, 0, create.stderr);
  const id = JSON.parse(create.stdout).intake.split('/').at(-2);
  // 組がまだ無い: 「組がありません」の断り（組を作らせる向き）ではなく、骨子の段の次の手を出して終了 0。
  const before = run('requirements', 'check', '--tier', '2');
  assert.equal(before.status, 0, before.stderr);
  assert.deepEqual(JSON.parse(before.stdout), { errors: [], notices: [] });
  assert.match(before.stderr, /要件の正本の組（docs\/product\/requirements）はまだありません（骨子の合意の後に intake expand が作る）/);
  assert.match(before.stderr, /次の手（骨子の合意の前の依頼がある）: 骨子の問いを人に出して止まる。/);
  assert.ok(before.stderr.includes(`- 依頼 ${id}「${TITLE}」: 依頼の言い直しと最初の問いを会話に出して止まる（問いは 3〜5 問`), before.stderr);
  assert.ok(before.stderr.includes('要件の文書はまだ書かない'));
  // 手で書くと失敗する。
  await put(root, `${SET}/00-製品.md`, productText);
  await put(root, `${SET}/10-${TITLE}.md`, unitText(TITLE));
  const failed = run('requirements', 'check', '--tier', '2');
  assert.equal(failed.status, 1, failed.stderr);
  const result = JSON.parse(failed.stdout);
  assert.deepEqual(result.errors.filter(entry => entry.code === 'written-before-brief').map(entry => entry.document).sort(), ['00-製品.md', `10-${TITLE}.md`]);
  assert.equal(result.errors[0].code, 'written-before-brief', '骨子の段の失敗を先頭に置く');
  assert.match(failed.stderr, /要件の正本の点検: 失敗 \d+ 件（written-before-brief/);
  const lines = failed.stderr.split(/\r?\n/).filter(Boolean);
  assert.match(lines[1], /^次の手（written-before-brief）: 骨子の問いを人に出して止まる。.*骨子の合意の前に書いた文書は、消すか置き場の外へ移す.*雛形を埋めて点検を通そうとしない。$/);
  assert.match(lines[2], /^- 依頼 .*「地域別の売り上げ分析」: 依頼の言い直しと最初の問いを会話に出して止まる/);
  // requirements new・design new も CLI の入口で断る。
  const requirement = run('requirements', 'new', '--unit', TITLE, '--title', '地域別に見る');
  assert.notEqual(requirement.status, 0);
  assert.match(requirement.stderr, /requirements new を実行できません: まとまり「地域別の売り上げ分析」は、骨子の合意の前の依頼/);
  const design = run('design', 'new', '--id', 'FN-01', '--title', '地域別の集計');
  assert.notEqual(design.status, 0);
  assert.match(design.stderr, /design new を実行できません: FN-01 は、骨子の合意の前の依頼/);
});

// ---- AC-06: 前からある形 3 の組（手で作った組・見本から写した組・依頼の記録が無い案件） ----

const FIXTURE_SET = join(repository, 'tests/fixtures/requirements-v3');
const EXISTING_UNIT = '商品の管理';
const BRIEF_STOP_WORDS = /written-before-brief|骨子の合意の前に書いた文書は、消すか置き場の外へ移す|骨子の問いを人に出して止まる/;

test('AC-06: 前からある形 3 の組（依頼の記録が無い案件）に骨子の段の依頼を足しても、作成の前からあった文書を written-before-brief にせず、既存のまとまりへの requirements new・design new を骨子の段で断らない。新しい依頼の名前のまとまりの文書を合意の前に書いた時は、その文書だけを止める', async t => {
  const root = await project(t);
  await cp(FIXTURE_SET, join(root, SET), { recursive: true });
  // 前からある ID ごとの設計の文書と実行計画（依頼の記録が消えた案件にも残っている物）。
  await put(root, 'docs/product/functions/FN-01-商品の登録.md', '# 商品の登録\n');
  await put(root, `work/plans/${EXISTING_UNIT}-実行計画.md`, '# 実行計画\n');
  const existing = (await readdir(join(root, SET))).filter(name => name.endsWith('.md')).map(name => `${SET}/${name}`);
  assert.equal(existing.length, 14, '前提: 見本の組の直下の文書は 14 本');
  const design = () => createDesignDocument(root, { id: 'FN-02', title: '商品の検索' }).then(() => null, error => error.message);
  const designBefore = await design();
  const created = await createBriefIntake(root, SECOND);
  // 作成の時に既にあった文書を、依頼の記録に残す。
  assert.equal(created.briefStage.existing.format3Set, true);
  for (const path of [...existing, 'docs/product/functions/FN-01-商品の登録.md', `work/plans/${EXISTING_UNIT}-実行計画.md`]) assert.ok(created.briefStage.existing.documents.includes(path), path);
  // (a) 前からある 14 本・設計の文書・実行計画を失敗にしない。製品の 1 件目とも数えない（組の点検は今までどおり走る）。
  const clean = await writtenBeforeBrief(root);
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.first, false, '前からある組は、この依頼が先に書いた物ではない');
  assert.deepEqual(clean.intakes.map(entry => entry.id), [created.id]);
  assert.doesNotMatch(await requirementsStopReason(root, { deadline: 30_000 }) ?? '', BRIEF_STOP_WORDS, '会話の終わりの点検も、前からある文書を消す案内を出さない');
  // 組を作った依頼の記録も承認の受領証も無いので、出どころの分からない組の印と知らせ（失敗ではない）が付く。Git の無い案件では数えず、印だけ。
  assert.equal(created.briefStage.existing.unowned, true);
  assert.equal(created.briefStage.existing.git.counted, false);
  assert.deepEqual(clean.unowned, { intake: created.id, count: existing.length }, '数えるのは要件の正本の組の文書（設計の文書・実行計画は数えない）');
  // 前からある正本への編集かもしれないので、会話の終わりの点検は直し方（表示の作り直し）を但し書きつきで出し、締めの文は条件つきにする
  // （人に聞く前に書いた文書には書き足さない。前からある正本への編集は直してよい）。無条件の「書き足さない」と消す案内は出さない。
  const stopReason = await requirementsStopReason(root, { deadline: 30_000 });
  assert.ok(stopReason?.includes(`次の手（views-differ）: 表示は正本から道具が作る物なので、requirements views --tier 2 --write で作り直す（表示を手で直さない）。ハーネスを更新した後にも出る（その時は作り直すだけでよく、承認は変わらない）。${UNOWNED_LATER_NOTE}。`), stopReason);
  assert.match(stopReason, /前からある正本への編集は、今までどおり点検の失敗を直してかまいません（表示だけが古い時は node tools\/harness\.mjs requirements views --tier 2 --write で作り直す。雛形の行を AI の案で埋めることは、骨子の合意の前にはしない）。この会話で人に聞く前に書いた文書には、書き足したり、雛形を埋めて点検を通そうとしたりしないでください。利用者にコマンドの実行を頼まないでください。$/);
  assert.ok(!stopReason.includes('要件の文書を書き足したり') && !stopReason.includes(BEFORE_BRIEF_REMOVE), stopReason);
  assert.doesNotMatch(stopReason, /AI が雛形の「未確定」の行・節を中身で埋める/);
  // (b) 既存のまとまりへの requirements new・design new は、骨子の段の断りを出さない（今までの確かめへ進む）。
  assert.equal(await intakeBeforeBriefForUnit(root, EXISTING_UNIT), null);
  assert.equal(await intakeBeforeBriefForDesign(root, {}), null);
  assert.equal(await intakeBeforeBriefForDesign(root, { units: [EXISTING_UNIT] }), null);
  const added = await createRequirementDocument(root, { unit: EXISTING_UNIT, title: '商品を色で絞り込む' });
  assert.ok(existsSync(join(root, added.path)));
  const designAfter = await design();
  assert.doesNotMatch(designAfter ?? '', /骨子の合意の前の依頼/);
  if (designBefore !== null) assert.equal(designAfter, designBefore, 'design new の結果は、依頼を足す前と同じ');
  assert.deepEqual((await writtenBeforeBrief(root)).errors, [], '既存のまとまりに足した要求の文書も止めない');
  // その依頼のまとまりへの requirements new と、その依頼の作業記録の design new は、今までどおり断る。
  await assert.rejects(createRequirementDocument(root, { unit: SECOND.title, title: '在庫を見る' }), /requirements new を実行できません: まとまり「在庫の照会」は、骨子の合意の前の依頼/);
  assert.equal((await intakeBeforeBriefForDesign(root, { session: created.sessionId }))?.id, created.id);
  // (c) 新しい依頼の名前のまとまりの文書と、その要求の文書を合意の前に手で書くと、その文書だけが失敗になる。
  await put(root, `${SET}/10-${created.briefStage.name}.md`, unitText(SECOND.title));
  await put(root, `${SET}/要求/REQ-90-在庫を見る.md`, requirementText('REQ-90', SECOND.title));
  await put(root, `work/plans/${created.briefStage.name}-実行計画.md`, '# 実行計画\n');
  const found = await writtenBeforeBrief(root);
  assert.deepEqual(pathsOf(found), [`${SET}/10-${created.briefStage.name}.md`, `${SET}/要求/REQ-90-在庫を見る.md`, `work/plans/${created.briefStage.name}-実行計画.md`].sort());
  assert.ok(found.errors.every(entry => entry.intake === created.id && entry.code === WRITTEN_BEFORE_BRIEF_CODE));
  assert.equal(found.first, false);
});

test('AC-06: 作成の時の記録（briefStage.existing）は、組の無い案件では「形 3 の組は無かった」になり、後から手で書いた 00-製品 は今までどおり失敗する。記録が無い・読めない依頼の記録では、前からある文書を止めない側に倒し、その依頼の名前・題の文書は今までどおり見る', async t => {
  // 組の無い案件の 1 件目: 作成の時に文書は無い。後から書いた製品の文書は、製品の 1 件目の失敗のまま。
  const empty = await project(t);
  const first = await createBriefIntake(empty, REQUEST);
  assert.deepEqual(first.briefStage.existing, { format3Set: false, documents: [] });
  await put(empty, `${SET}/00-製品.md`, productText);
  const written = await writtenBeforeBrief(empty);
  assert.equal(written.first, true);
  assert.deepEqual(pathsOf(written), [`${SET}/00-製品.md`]);
  // 1 件目が書いた 00-製品 が残ったまま 2 件目の骨子の段の依頼を足しても、1 件目の作成の時に無かった文書は失敗のまま（後の依頼の記録で消えない）。
  const second = await createBriefIntake(empty, SECOND);
  assert.equal(second.briefStage.existing.format3Set, true);
  const still = await writtenBeforeBrief(empty);
  assert.equal(still.first, true);
  assert.deepEqual(pathsOf(still), [`${SET}/00-製品.md`]);
  // 記録が無い・読めない: 前からある組を止めず、製品の 1 件目とも数えない。その依頼の名前の文書は見る。
  for (const broken of [undefined, 'yes', { format3Set: 'true', documents: [] }, { format3Set: false }]) {
    const root = await project(t);
    await cp(FIXTURE_SET, join(root, SET), { recursive: true });
    const created = await createBriefIntake(root, SECOND);
    const path = join(root, 'docs/product/intake', created.id, 'intake.json');
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    if (broken === undefined) delete manifest.briefStage.existing; else manifest.briefStage.existing = broken;
    await writeFile(path, JSON.stringify(manifest, null, 2));
    const clean = await writtenBeforeBrief(root);
    assert.deepEqual(clean.errors, [], JSON.stringify(broken));
    assert.equal(clean.first, false);
    assert.equal(await intakeBeforeBriefForUnit(root, EXISTING_UNIT), null);
    await put(root, `${SET}/10-${created.briefStage.name}.md`, unitText(SECOND.title));
    assert.deepEqual(pathsOf(await writtenBeforeBrief(root)), [`${SET}/10-${created.briefStage.name}.md`]);
  }
});

test('AC-06: CLI でも、前からある形 3 の組に intake create（段 2）を打った後の requirements check は打つ前と同じ結果で、既存のまとまりへの requirements new が通る。2 件目からと同じく、その依頼のまとまりの文書を書いた時は、骨子の行を先頭にして組の点検の失敗も出す', async t => {
  const { root, run } = await installedProject(t);
  await cp(FIXTURE_SET, join(root, SET), { recursive: true });
  assert.equal(run('requirements', 'views', '--tier', '2', '--write').status, 0);
  const before = run('requirements', 'check', '--tier', '2');
  assert.equal(before.status, 0, before.stderr);
  const create = run('intake', 'create', '--tier', '2', '--title', SECOND.title, '--summary', SECOND.summary, '--workload', 'api');
  assert.equal(create.status, 0, create.stderr);
  const after = run('requirements', 'check', '--tier', '2');
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(JSON.parse(after.stdout).errors, JSON.parse(before.stdout).errors, '前からある 14 本を失敗にしない');
  // 無条件の消す案内（BEFORE_BRIEF_REMOVE の全文）は出さない。条件つきの文（人に聞く前に書いた物なら…前からある正本なら…）は下で確かめる。
  assert.doesNotMatch(after.stderr, /written-before-brief/);
  assert.ok(!after.stderr.includes(BEFORE_BRIEF_REMOVE), after.stderr);
  assert.ok(!after.stderr.includes('骨子の合意の前に書いた文書は、消すか置き場の外へ移す'), after.stderr);
  assert.ok(BEFORE_BRIEF_REMOVE.startsWith('骨子の合意の前に書いた文書は、消すか置き場の外へ移す（'), '前提: 無条件の消す案内の文');
  assert.match(after.stderr, /次の手（骨子の合意の前の依頼がある）: 骨子の問いを人に出して止まる。/);
  // 組を作った依頼の記録も承認の受領証も無い組なので、知らせ（set-without-intake。失敗ではない）が notices と stderr の先頭に出る。
  assert.deepEqual(JSON.parse(after.stdout).notices.filter(entry => entry.code === SET_WITHOUT_INTAKE_CODE).map(entry => entry.document), [null]);
  assert.match(after.stderr.split(/\r?\n/)[0], /^次の手（set-without-intake）: 依頼の記録の無い要件の文書が \d+ 本あります。この会話で人に聞く前に書いた物なら、消すか置き場の外へ移してから、.*前からある正本なら、そのままにして人に確かめる。/);
  const requirement = run('requirements', 'new', '--unit', EXISTING_UNIT, '--title', '商品を色で絞り込む');
  assert.equal(requirement.status, 0, requirement.stderr);
  const design = run('design', 'new', '--id', 'FN-02', '--title', '商品の検索');
  assert.doesNotMatch(design.stderr, /骨子の合意の前の依頼/);
  // その依頼のまとまりの文書を合意の前に書く: 骨子の失敗と次の手が先頭で、組の点検の失敗と次の手も今までどおり出す。
  await put(root, `${SET}/10-${SECOND.title}.md`, unitText(SECOND.title));
  const failed = run('requirements', 'check', '--tier', '2');
  assert.equal(failed.status, 1, failed.stderr);
  const codes = JSON.parse(failed.stdout).errors.map(entry => entry.code);
  assert.deepEqual(JSON.parse(failed.stdout).errors.filter(entry => entry.code === 'written-before-brief').map(entry => entry.document), [`10-${SECOND.title}.md`]);
  assert.equal(codes[0], 'written-before-brief');
  assert.ok(new Set(codes).size > 1, `組の点検の失敗も出す: ${[...new Set(codes)].join('、')}`);
  // stderr は、出どころの分からない組の知らせの次の手（先頭）→ 失敗の件数 → 骨子の行 → 組の点検の次の手、の順。
  const lines = failed.stderr.split(/\r?\n/).filter(Boolean);
  assert.match(lines[0], /^次の手（set-without-intake）: 依頼の記録の無い要件の文書が \d+ 本あります。/);
  assert.match(lines[1], /^要件の正本の点検: 失敗 \d+ 件（written-before-brief、/);
  assert.match(lines[2], /^次の手（written-before-brief）: 骨子の問いを人に出して止まる。/);
  assert.ok(lines.filter(line => line.startsWith('次の手（') && !line.startsWith('次の手（set-without-intake）')).length > 1, '組の点検の次の手も出す');
  assert.doesNotMatch(failed.stderr, /ほかの点検は、その後に行う/);
});

// ---- AC-06: 出どころの分からない組（依頼を作る前に書かれた、組を作った依頼の記録も承認も無い形 3 の文書） ----

const FILL_WORDS = /AI が雛形の「未確定」の行・節を中身で埋める|回答の画面はまだ人に渡さない|失敗が 0 件になったことを確かめてください/;
const unownedLine = count => `次の手（set-without-intake）: 依頼の記録の無い要件の文書が ${count} 本あります。この会話で人に聞く前に書いた物なら、消すか置き場の外へ移してから、依頼の言い直しと最初の問いを会話に出して止まる。前からある正本なら、そのままにして人に確かめる。骨子の合意の前に、これらの文書の雛形の行を AI の案で埋めない。`;

test('AC-06: 依頼を作る前に手で書いた形 3 の文書（組を作った依頼の記録も承認も無い）がある時、intake create の next の先頭・requirements check の stderr の先頭・会話の終わりの点検の理由の先頭に同じ次の手を出し、雛形を埋める次の手と締めの文を出さない。展開は前からある 00-製品 を上書きせず、その次の手を出す', async t => {
  const { root, run } = await installedProject(t);
  // 依頼を作る前に、形 3 の雛形の形で手で書く（この時点では依頼の記録も組も無い）。
  await put(root, `${SET}/00-製品.md`, productText);
  await put(root, `${SET}/10-売上の見える化.md`, unitText('売上の見える化'));
  await put(root, `${SET}/要求/REQ-01-地域別に見る.md`, requirementText('REQ-01', '売上の見える化'));
  await put(root, 'docs/product/functions/FN-01-地域別の集計.md', '# 地域別の集計\n');
  const create = run('intake', 'create', '--tier', '2', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api');
  assert.equal(create.status, 0, create.stderr);
  const output = JSON.parse(create.stdout);
  assert.ok(output.next.startsWith(`${unownedLine(3).slice('次の手（set-without-intake）: '.length)}その後の順: 依頼の言い直しと最初の問いを会話に出して止まる`), output.next);
  const manifestPath = join(root, output.intake);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.briefStage.existing.unowned, true);
  assert.equal(manifest.briefStage.existing.documents.length, 4);
  assert.equal(manifest.briefStage.existing.git.counted, false, 'Git の無い案件では数えず、印だけ');
  // requirements check: 失敗の一覧と終了コードは組の点検のまま。stderr の先頭は新しい次の手で、雛形を埋める次の手は出さない。
  const checked = run('requirements', 'check', '--tier', '2');
  assert.equal(checked.status, 1, checked.stderr);
  const result = JSON.parse(checked.stdout);
  assert.ok(result.errors.some(entry => AI_FILL_CODES.includes(entry.code)), `前提: AI が埋める物の失敗がある（${[...new Set(result.errors.map(entry => entry.code))].join('、')}）`);
  assert.ok(result.errors.every(entry => entry.code !== 'written-before-brief'), 'Git の手掛かりが無い時は、前からある正本かもしれないので失敗にしない');
  assert.deepEqual(result.notices.filter(entry => entry.code === SET_WITHOUT_INTAKE_CODE).map(entry => [entry.intake, entry.detail]), [[manifest.id, setWithoutIntakeStep(3)]]);
  assert.equal(result.notices[0].code, SET_WITHOUT_INTAKE_CODE);
  const lines = checked.stderr.split(/\r?\n/).filter(Boolean);
  assert.equal(lines[0], unownedLine(3));
  assert.equal(lines[0], setWithoutIntakeLine({ count: 3 }));
  assert.match(lines[1], /^要件の正本の点検: 失敗 \d+ 件（/);
  assert.doesNotMatch(checked.stderr, FILL_WORDS);
  // 表示の作り直し（views-differ）と正本の行の直し（form3-grammar など）の次の手は、但し書きつきで出す（人に聞く前に書いた文書なら、骨子の合意と展開の後）。
  const fixLines = lines.filter(line => line.startsWith('次の手（') && !/^次の手（(?:set-without-intake|骨子の合意の前の依頼がある)）/.test(line));
  assert.ok(fixLines.some(line => line.startsWith('次の手（views-differ）: 表示は正本から道具が作る物なので、requirements views --tier 2 --write で作り直す（表示を手で直さない）。')), checked.stderr);
  assert.ok(fixLines.some(line => /^次の手（[^）]*form3-grammar[^）]*）: 表示\/点検の結果\.md の場所を読み、正本の行を直す。/.test(line)), checked.stderr);
  assert.ok(fixLines.length >= 2 && fixLines.every(line => line.endsWith(`。${UNOWNED_LATER_NOTE}。`)), checked.stderr);
  assert.equal(UNOWNED_LATER_NOTE, '前からある正本を直した時だけ今行い、この会話で人に聞く前に書いた文書なら、骨子の合意と展開（intake expand）の後に行う');
  // 会話の終わりの点検の理由: 先頭に同じ次の手、雛形を埋める手と「失敗が 0 件になったことを確かめて」の締めの文は無い。
  const reason = await requirementsStopReason(root, { deadline: 30_000 });
  assert.ok((reason ?? '').startsWith(`${unownedLine(3)}\n要件の正本の組（docs/product/requirements）がこの応答で変わり、点検に失敗が `), reason);
  assert.doesNotMatch(reason, FILL_WORDS);
  // 理由にも、同じ 2 つの次の手が但し書きつきで出る。締めの文は条件つき（人に聞く前に書いた文書には書き足さない。前からある正本への編集は直してよい）。
  const reasonFix = reason.split('\n').filter(line => line.startsWith('次の手（') && !line.startsWith('次の手（set-without-intake）'));
  assert.deepEqual(reasonFix, fixLines, '会話の終わりの点検の理由の次の手は、requirements check の stderr と同じ');
  assert.match(reason, /終了する前に、先頭の次の手のとおりにしてこの応答を終えてください（人に聞く前に書いた文書なら消すか置き場の外へ移し、依頼の言い直しと最初の問いを会話に出す。前からある正本なら、そのままにして人に確かめる）。前からある正本への編集は、今までどおり点検の失敗を直してかまいません（表示だけが古い時は node tools\/harness\.mjs requirements views --tier 2 --write で作り直す。雛形の行を AI の案で埋めることは、骨子の合意の前にはしない）。この会話で人に聞く前に書いた文書には、書き足したり、雛形を埋めて点検を通そうとしたりしないでください。利用者にコマンドの実行を頼まないでください。$/);
  // requirements views --write: 表示は作る（終了 0）。stderr の先頭は同じ次の手で、雛形を埋める手と「回答の画面はまだ人に渡さない」は出さない。
  const viewed = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(viewed.status, 0, viewed.stderr);
  assert.ok(JSON.parse(viewed.stdout).written > 0, '表示は今までどおり作る');
  const viewedLines = viewed.stderr.split(/\r?\n/).filter(Boolean);
  assert.equal(viewedLines[0], unownedLine(3));
  assert.doesNotMatch(viewed.stderr, FILL_WORDS);
  // 骨子の合意の後の展開は、前からある 00-製品 を上書きしない。3 節が骨子の文になっていないので、その次の手を next の先頭に出す。
  await setRequired(root, manifest.id);
  await agreeBriefAsHuman(root, manifest);
  await expandIntake(root, { id: manifest.id });
  const expanded = JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
  assert.equal(expanded.stage, 'expanded');
  assert.equal(expanded.next, `${PRODUCT_KEPT_STEP} → ${intakeNextStep(2)}`);
  assert.match(PRODUCT_KEPT_STEP, /^目的と範囲の文書の「背景と目的」「範囲」「利用者と関係者」は前からある文のままです（展開は既にある文書を上書きしない）。合意した骨子と違う時は、骨子の文に合わせて直す$/);
  assert.match(await readFile(join(root, SET, '00-製品.md'), 'utf8'), /想像で書いた目的。/, '前提: 展開は前からある 00-製品 を書き換えていない');
  // 合意・展開の後は、知らせも新しい次の手も出ない（展開の後の「雛形を埋める」の次の手は今までどおり）。
  assert.equal((await writtenBeforeBrief(root)).unowned, undefined);
  const after = run('requirements', 'check', '--tier', '2');
  assert.doesNotMatch(after.stderr + after.stdout, /set-without-intake|依頼の記録の無い要件の文書/);
  assert.ok(!after.stderr.includes(UNOWNED_LATER_NOTE), '展開の後の次の手に但し書きは付かない');
  const viewedAfter = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(viewedAfter.status, 0, viewedAfter.stderr);
  assert.doesNotMatch(viewedAfter.stderr, /set-without-intake|依頼の記録の無い要件の文書/);
});

test('AC-06: 出どころの分からない組が雛形のまま（AI が埋める物が残る）の時、requirements views --write は表示を作り（終了 0）、stderr の先頭に同じ次の手を出して、雛形を埋める手と「回答の画面はまだ人に渡さない」を出さない', async t => {
  // 雛形のままの形 3 の組（別の案件で道具が作った物）を、依頼の記録も承認も無い案件に置く（表示は置かない）。
  const source = await project(t);
  await createThroughBrief(source, REQUEST);
  const { root, run } = await installedProject(t);
  await cp(join(source, SET), join(root, SET), { recursive: true });
  await rm(join(root, SET, '表示'), { recursive: true, force: true });
  const documents = (await readdir(join(root, SET))).filter(name => name.endsWith('.md')).length + (await readdir(join(root, SET, '要求'))).filter(name => name.endsWith('.md')).length;
  // 前提: 印の無い時（依頼を作る前）は、今までの文のまま（止めの知らせ・雛形を埋める手・「回答の画面はまだ人に渡さない」）。
  const plain = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(plain.status, 0, plain.stderr);
  const plainLines = plain.stderr.split(/\r?\n/).filter(Boolean);
  assert.match(plainLines[0], /^回答の画面の止め: AI が埋める物が残るまとまりの問いを出していません（/);
  assert.ok(plainLines[1].startsWith('次の手（') && plainLines[1].endsWith(`: ${AI_FILL_STEP.replaceAll('2|3', '2')}。`), plain.stderr);
  // 雛形の行が残る時の次の手の後ろに、書き方の行（使わない表なら行を消す）と「ソースは読まない」の 1 行が付いた（今までの行は同じ）。
  assert.deepEqual(plainLines.slice(2), [`${SCREEN_NOT_YET}。`, `書き方（template-row-left）: ${WRITING_FORMS['template-row-left']}。`, NO_SOURCE_NOTE]);
  await rm(join(root, SET, '表示'), { recursive: true, force: true });
  const create = run('intake', 'create', '--tier', '2', '--title', SECOND.title, '--summary', SECOND.summary, '--workload', 'api');
  assert.equal(create.status, 0, create.stderr);
  assert.equal(JSON.parse(await readFile(join(root, JSON.parse(create.stdout).intake), 'utf8')).briefStage.existing.unowned, true);
  // 印のある依頼が骨子の合意・展開の前の間: 表示は作る。stderr は、先頭の次の手と止めの知らせの 2 行だけ。
  const viewed = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(viewed.status, plain.status, viewed.stderr);
  assert.deepEqual(JSON.parse(viewed.stdout), JSON.parse(plain.stdout), '作る表示は印の無い時と同じ');
  const lines = viewed.stderr.split(/\r?\n/).filter(Boolean);
  assert.deepEqual(lines, [unownedLine(documents), plainLines[0]], viewed.stderr);
  assert.doesNotMatch(viewed.stderr, FILL_WORDS);
  // requirements check の stderr も、雛形を埋める手を出さない（失敗の一覧には AI が埋める物が残る。終了コードは 1 のまま）。
  const checked = run('requirements', 'check', '--tier', '2');
  assert.equal(checked.status, 1, checked.stderr);
  assert.ok(JSON.parse(checked.stdout).errors.some(entry => AI_FILL_CODES.includes(entry.code)), '前提: AI が埋める物の失敗がある');
  assert.equal(checked.stderr.split(/\r?\n/)[0], unownedLine(documents));
  assert.doesNotMatch(checked.stderr, FILL_WORDS);
  // 骨子の合意と展開の後は、今までの文のまま（止めの知らせ・雛形を埋める手・「回答の画面はまだ人に渡さない」。新しい文と但し書きは出さない）。
  const manifest = JSON.parse(await readFile(join(root, JSON.parse(create.stdout).intake), 'utf8'));
  await expandBriefIntake(root, manifest);
  const expanded = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(expanded.status, 0, expanded.stderr);
  const expandedLines = expanded.stderr.split(/\r?\n/).filter(Boolean);
  assert.match(expandedLines[0], /^回答の画面の止め: AI が埋める物が残るまとまりの問いを出していません（/);
  assert.ok(expandedLines[1].startsWith('次の手（') && expandedLines[1].endsWith(`: ${AI_FILL_STEP.replaceAll('2|3', '2')}。`), expanded.stderr);
  // 展開の後は、雛形を埋める次の手の後ろに、書き方の行と「ソースは読まない」の 1 行が付く（今までの行は同じ）。
  assert.deepEqual(expandedLines.slice(2), [`${SCREEN_NOT_YET}。`, `書き方（template-row-left）: ${WRITING_FORMS['template-row-left']}。`, NO_SOURCE_NOTE]);
  assert.ok(!expanded.stderr.includes(UNOWNED_LATER_NOTE));
  assert.doesNotMatch(expanded.stderr, /set-without-intake|依頼の記録の無い要件の文書/);
});

test('AC-06: 出どころの分からない組の文書を消すか置き場の外へ移すと、知らせと新しい次の手は消える。組を作った・認めた記録（作るものの決定の承認の受領証、段 2・3 の依頼の記録）がある案件では、印も知らせも新しい文も出さない', async t => {
  // 文書を消すと、知らせは消える（製品の 1 件目とは数えないまま。作成の時に組があった）。
  const loose = await project(t);
  await put(loose, `${SET}/00-製品.md`, productText);
  const first = await createBriefIntake(loose, REQUEST);
  assert.deepEqual((await writtenBeforeBrief(loose)).unowned, { intake: first.id, count: 1 });
  await rm(join(loose, SET), { recursive: true, force: true });
  assert.deepEqual(await writtenBeforeBrief(loose), { errors: [], intakes: (await writtenBeforeBrief(loose)).intakes, first: false, timedOut: false });
  // 承認の受領証がある案件（依頼の記録は消えたが、組を認めた記録が残っている）。
  const owned = await project(t);
  await cp(FIXTURE_SET, join(owned, SET), { recursive: true });
  await put(owned, 'work/approvals/20261001-000000-000-商品の管理-delivery/product-intent.json', '{}\n');
  const created = await createBriefIntake(owned, SECOND);
  assert.deepEqual(Object.keys(created.briefStage.existing).sort(), ['documents', 'format3Set'], '印（unowned）と Git の欄を足さない');
  const output = JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
  assert.ok(output.next.startsWith('依頼の言い直しと最初の問いを会話に出して止まる'), output.next);
  const found = await writtenBeforeBrief(owned);
  assert.deepEqual(Object.keys(found).sort(), ['errors', 'first', 'intakes', 'timedOut']);
  assert.deepEqual(found.errors, []);
  // 段 2・3 の依頼の記録がある案件（普通の 2 件目）。
  const second = await project(t);
  await createThroughBrief(second, REQUEST);
  const later = await createBriefIntake(second, SECOND);
  assert.equal(later.briefStage.existing.format3Set, true);
  assert.equal(later.briefStage.existing.unowned, undefined);
  assert.doesNotMatch(JSON.parse(console.log.mock.calls.at(-1).arguments[0]).next, /依頼の記録の無い要件の文書/);
  assert.equal((await writtenBeforeBrief(second)).unowned, undefined);
  assert.doesNotMatch(await requirementsStopReason(second, { deadline: 30_000 }) ?? '', /set-without-intake|依頼の記録の無い要件の文書/);
  assert.deepEqual(requirementsNextSteps(['template-row-left'], 2, { unowned: null }), requirementsNextSteps(['template-row-left'], 2), '印が無い時の次の手は今までと同じ');
  assert.deepEqual(requirementsNextSteps(['template-row-left', 'views-differ'], 2, { unowned: { count: 1 } }),
    [`次の手（views-differ）: 表示は正本から道具が作る物なので、requirements views --tier 2 --write で作り直す（表示を手で直さない）。ハーネスを更新した後にも出る（その時は作り直すだけでよく、承認は変わらない）。${UNOWNED_LATER_NOTE}。`], '印がある間は、雛形を埋める手と「回答の画面はまだ渡さない」を出さず、表示の作り直しには但し書きを付ける');
});

// 試験の Git は利用者の設定・hook を持ち込まない（道具の側の読み取りも同じ環境で読む）。
function git(root, args) {
  const isolated = ['-c', 'user.name=Harness Test', '-c', 'user.email=harness-test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', `core.hooksPath=${join(root, '.git-test', 'hooks')}`, '-c', `init.templateDir=${join(root, '.git-test', 'hooks')}`, '-c', 'core.autocrlf=false'];
  const result = spawnSync('git', [...isolated, ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 60_000, env: process.env });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.error?.message}`);
  return result.stdout.trim();
}

test('AC-06: Git のある案件では、依頼を作った時に commit 済みで変わっていない形 3 の組は失敗にせず、未追跡の文書と HEAD から変わった文書だけを written-before-brief にする（Git は作成の時の 1 回だけ読み、記録に残す）', async t => {
  const root = await project(t);
  await cp(FIXTURE_SET, join(root, SET), { recursive: true });
  await put(root, `${SET}/要求/REQ-01-商品を登録する.md`, requirementText('REQ-01', EXISTING_UNIT));
  await mkdir(join(root, '.git-test', 'hooks'), { recursive: true });
  await writeFile(join(root, '.git-test', 'gitconfig'), '');
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(root, '.git-test', 'gitconfig');
  t.after(() => { if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedGlobal; });
  git(root, ['init', '-q']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', '初回（合成）']);
  const committed = [...(await readdir(join(root, SET))).filter(name => name.endsWith('.md')).map(name => `${SET}/${name}`),
    ...(await readdir(join(root, SET, '要求'))).filter(name => name.endsWith('.md')).map(name => `${SET}/要求/${name}`)];
  // commit の後に書いた物: 未追跡のまとまりの文書・要求の文書・設計の文書と、commit 済みの 00-目的と範囲 への書き足し。
  await put(root, `${SET}/10-売上の見える化.md`, unitText('売上の見える化'));
  await put(root, `${SET}/要求/REQ-90-地域別に見る.md`, requirementText('REQ-90', '売上の見える化'));
  await put(root, 'docs/product/functions/FN-90-地域別の集計.md', '# 地域別の集計\n');
  await writeFile(join(root, SET, '00-目的と範囲.md'), `${await readFile(join(root, SET, '00-目的と範囲.md'), 'utf8')}\n想像で書き足した文。\n`);
  const uncommitted = [`${SET}/00-目的と範囲.md`, `${SET}/10-売上の見える化.md`, `${SET}/要求/REQ-90-地域別に見る.md`, 'docs/product/functions/FN-90-地域別の集計.md'].sort();
  const created = await createBriefIntake(root, REQUEST);
  const { existing } = created.briefStage;
  assert.equal(existing.unowned, true);
  assert.equal(existing.git.counted, true);
  assert.deepEqual([...existing.git.uncommitted].sort(), uncommitted);
  assert.equal(existing.git.committed, committed.length - 1, 'commit 済みで変わっていない文書の数（書き足した 00-目的と範囲 を除く）');
  // 点検は記録だけを使う: 未追跡・変更ありの文書だけが失敗になり、commit 済みの組は失敗にならない。
  const found = await writtenBeforeBrief(root);
  assert.deepEqual(pathsOf(found), uncommitted);
  assert.ok(found.errors.every(entry => entry.code === WRITTEN_BEFORE_BRIEF_CODE && entry.intake === created.id && /Git で未追跡か変更ありだった/.test(entry.detail)));
  assert.equal(found.first, false);
  // 知らせの本数は、未追跡・変更ありの要件の文書だけ（00-目的と範囲・10-売上の見える化・要求/REQ-90）。commit 済みの物は「依頼の記録の無い文書」に数えない。
  assert.deepEqual(found.unowned, { intake: created.id, count: 3 });
  assert.deepEqual(existing.git.ignored, [], '無視の対象は無い');
  assert.ok(JSON.parse(console.log.mock.calls.at(-1).arguments[0]).next.startsWith(`${setWithoutIntakeStep(3)}。その後の順: `), 'intake create の next の本数も同じ');
  // 後から commit しても、点検の結果は変わらない（点検と hook の中では Git を読まない。時間と clone で変わる物を点検に入れない）。
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', '後から（合成）']);
  assert.deepEqual(pathsOf(await writtenBeforeBrief(root)), uncommitted);
  // 未追跡の文書を消し、00-目的と範囲 は残す: 残った 00-目的と範囲 だけが失敗のまま（前からある正本を直しただけの時は、人に確かめる）。
  for (const path of uncommitted.filter(entry => entry !== `${SET}/00-目的と範囲.md`)) await rm(join(root, path));
  assert.deepEqual(pathsOf(await writtenBeforeBrief(root)), [`${SET}/00-目的と範囲.md`]);
  assert.deepEqual((await writtenBeforeBrief(root)).unowned, { intake: created.id, count: 1 }, '残った未 commit の文書だけを数える');
});

// 試験の Git の設定を、利用者の設定から切り離す（道具の側の読み取りも同じ環境で読む）。
async function isolateGit(t, base) {
  await mkdir(join(base, '.git-test', 'hooks'), { recursive: true });
  await writeFile(join(base, '.git-test', 'gitconfig'), '');
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(base, '.git-test', 'gitconfig');
  t.after(() => { if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedGlobal; });
}

test('AC-06: Git で commit 済みの組だけの案件（組を作った依頼の記録が無い）では、知らせを「前からある組です」の弱い文にし、文書を消す・雛形を埋めないの文を出さず、次の手と締めの文は印の無い時と同じにする', async t => {
  const root = await project(t);
  await cp(FIXTURE_SET, join(root, SET), { recursive: true });
  await isolateGit(t, root);
  git(root, ['init', '-q']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', '初回（合成）']);
  const documents = (await readdir(join(root, SET))).filter(name => name.endsWith('.md')).length;
  const created = await createBriefIntake(root, SECOND);
  const { existing } = created.briefStage;
  assert.equal(existing.unowned, true, '組を作った依頼の記録が無いので、印は付く');
  assert.deepEqual(existing.git, { counted: true, committed: existing.documents.length, uncommitted: [], ignored: [] });
  assert.ok(existing.documents.length >= documents);
  // intake create の next の先頭は弱い知らせ（文書を消す・雛形を埋めないの文は無い）。
  const output = JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
  assert.ok(output.next.startsWith(`${SET_WITHOUT_INTAKE_KNOWN}。その後の順: 依頼の言い直しと最初の問いを会話に出して止まる`), output.next);
  assert.equal(SET_WITHOUT_INTAKE_KNOWN, '要件の正本の組は前からある組です（依頼を作った時に、どの文書も Git で commit 済みのまま変わっていなかった）。組を作った依頼の記録がありません。前からある正本として、今までどおり扱う');
  assert.doesNotMatch(output.next, /依頼の記録の無い要件の文書が|消すか置き場の外へ移し|AI の案で埋めない/);
  // 点検: 失敗は無く、知らせの本数は 0 本（弱い知らせ）。次の手は印の無い時と同じ（雛形を埋める手も、但し書きの無い直し方も今までどおり）。
  const found = await writtenBeforeBrief(root);
  assert.deepEqual(found.errors, []);
  assert.deepEqual(found.unowned, { intake: created.id, count: 0 });
  assert.equal(setWithoutIntakeLine(found.unowned), `知らせ（set-without-intake）: ${SET_WITHOUT_INTAKE_KNOWN}。`);
  const codes = ['template-row-left', 'views-differ', 'form3-grammar'];
  assert.deepEqual(requirementsNextSteps(codes, 2, { unowned: found.unowned }), requirementsNextSteps(codes, 2));
  // 会話の終わりの点検: 先頭に弱い知らせを 1 行足すだけで、その後ろは印の無い時の文と同じ（消す案内・条件つきの締めの文は無い）。
  const reason = await requirementsStopReason(root, { deadline: 30_000 });
  const [head, ...rest] = (reason ?? '').split('\n');
  assert.equal(head, `知らせ（set-without-intake）: ${SET_WITHOUT_INTAKE_KNOWN}。`);
  assert.match(rest[0], /^要件の正本の組（docs\/product\/requirements）がこの応答で変わり、点検に失敗が \d+ 件あります（/);
  assert.match(rest.at(-1), /requirements check --tier 2 で失敗が 0 件になったことを確かめてください（[^\n]*）。利用者にコマンドの実行を頼まないでください。$/);
  assert.ok(!reason.includes(BEFORE_BRIEF_REMOVE) && !reason.includes(UNOWNED_LATER_NOTE), reason);
  assert.doesNotMatch(reason, /消すか置き場の外へ移し|雛形を埋めて点検を通そうと|AI の案で埋めない|依頼の記録の無い要件の文書が/);
});

test('AC-06: 親のリポジトリの .gitignore に入るフォルダーの案件では、Git の記録の committed は追跡済みと確かめた数だけで、無視の対象は ignored に数える。無視の対象は失敗にせず（前からある正本か分からない）、知らせは出す', async t => {
  // 親のリポジトリ（tmp/ を無視する）の下の、無視されるフォルダーに案件を置く。
  const parent = await mkdtemp(join(temporaryBase, 'harness-brief-guard-'));
  t.after(async () => {
    assert.ok(parent.startsWith(temporaryBase + sep)); assert.match(parent.slice(temporaryBase.length + 1), /^harness-brief-guard-/);
    await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  await isolateGit(t, parent);
  await writeFile(join(parent, '.gitignore'), 'tmp/\n');
  await writeFile(join(parent, 'README.md'), '# 親（合成）\n');
  git(parent, ['init', '-q']);
  git(parent, ['add', '-A']);
  git(parent, ['commit', '-q', '-m', '親の初回（合成）']);
  const root = await project(t, { at: join(parent, 'tmp', 'projects', 'demo') });
  const written = [`${SET}/00-製品.md`, `${SET}/10-売上の見える化.md`, `${SET}/要求/REQ-01-地域別に見る.md`];
  await put(root, written[0], productText);
  await put(root, written[1], unitText('売上の見える化'));
  await put(root, written[2], requirementText('REQ-01', '売上の見える化'));
  assert.equal(git(root, ['ls-files', '--', SET]), '', '前提: 追跡済みの文書は無い');
  assert.equal(git(root, ['ls-files', '--others', '--exclude-standard', '--', SET]), '', '前提: 無視の対象なので、未追跡の一覧にも出ない');
  const created = await createBriefIntake(root, REQUEST);
  const { existing } = created.briefStage;
  assert.equal(existing.unowned, true);
  assert.deepEqual({ ...existing.git, ignored: [...existing.git.ignored].sort() }, { counted: true, committed: 0, uncommitted: [], ignored: [...written].sort() }, 'commit された物は 1 本も無い');
  // 無視の対象は失敗にしない。知らせ（文書を移すか人に確かめる・雛形を埋めない）は 3 本で出す。
  const found = await writtenBeforeBrief(root);
  assert.deepEqual(found.errors, []);
  assert.deepEqual(found.unowned, { intake: created.id, count: 3 });
  assert.ok(JSON.parse(console.log.mock.calls.at(-1).arguments[0]).next.startsWith(`${setWithoutIntakeStep(3)}。その後の順: `));
});

test('AC-06: 製品の 1 件目で合意の前に 00-製品 を書いた時の CLI の requirements check は、written-before-brief と骨子の次の手だけを出し、組の点検（雛形・表示・文法）の失敗と次の手を混ぜない（終了コードは 1）', async t => {
  const { root, run } = await installedProject(t);
  const create = run('intake', 'create', '--tier', '2', '--title', TITLE, '--summary', SUMMARY, '--workload', 'api');
  assert.equal(create.status, 0, create.stderr);
  const id = JSON.parse(create.stdout).intake.split('/').at(-2);
  await put(root, `${SET}/00-製品.md`, productText);
  const failed = run('requirements', 'check', '--tier', '2');
  assert.equal(failed.status, 1, failed.stderr);
  const result = JSON.parse(failed.stdout);
  assert.deepEqual(result.errors.map(entry => [entry.code, entry.document]), [['written-before-brief', '00-製品.md']], '組の点検の失敗を混ぜない');
  const lines = failed.stderr.split(/\r?\n/).filter(Boolean);
  assert.equal(lines[0], '要件の正本の点検: 失敗 1 件（written-before-brief）。');
  assert.match(lines[1], /^次の手（written-before-brief）: 骨子の問いを人に出して止まる。.*骨子の合意の前に書いた文書は、消すか置き場の外へ移す/);
  assert.ok(lines[2].startsWith(`- 依頼 ${id}「${TITLE}」: 依頼の言い直しと最初の問いを会話に出して止まる`), lines[2]);
  assert.equal(lines[3], BEFORE_BRIEF_ONLY_NOTE);
  assert.match(BEFORE_BRIEF_ONLY_NOTE, /合意の前に書いた文書を消すか置き場の外へ移してから、骨子の問いを人に出す。.*ほかの点検は、その後に行う/);
  assert.equal(lines.length, 4, failed.stderr);
  // 想像で埋める向きへ戻す次の手（雛形を埋める・回答の画面を作り直す・表示を作り直す・正本の行を直す）と、組の点検の code を出さない。
  for (const text of [failed.stderr, failed.stdout]) {
    assert.doesNotMatch(text, /AI が雛形の「未確定」の行・節を中身で埋める|中身で埋めるか消し|回答の画面を作り直す|回答の画面はまだ人に渡さない|views --tier|正本の行を直す/);
    assert.doesNotMatch(text, /form3-grammar|non-functional-aspect-uncovered|views-differ|template-row-left/);
  }
  assert.deepEqual(lines.filter(line => line.startsWith('次の手（')).map(line => /^次の手（([^）]*)）/.exec(line)[1]), ['written-before-brief'], '次の手は骨子の 1 つだけ');
});

// ---- 道具の次の手の文 ----

test('道具の次の手: 骨子の合意の前の依頼がある時は「骨子の問いを人に出して止まる」と依頼ごとの手を先に出し、無い時と展開の後は今の文のまま', () => {
  const brief = [{ id: 'R-1', title: '在庫の照会', next: '依頼の言い直しと最初の問いを会話に出して止まる（…）。要件の文書はまだ書かない（…）。' }];
  // 骨子の合意の前の依頼が無い時は、今までと同じ行（骨子の行を足さない）。
  const plain = requirementsNextSteps(['template-row-left', 'views-differ', 'undefined-reference'], 2);
  assert.deepEqual(plain, [
    `次の手（template-row-left）: ${AI_FILL_STEP.replaceAll('2|3', '2')}。`,
    `${SCREEN_NOT_YET}。`,
    '次の手（views-differ）: 表示は正本から道具が作る物なので、requirements views --tier 2 --write で作り直す（表示を手で直さない）。ハーネスを更新した後にも出る（その時は作り直すだけでよく、承認は変わらない）。',
    '次の手（undefined-reference）: 表示/点検の結果.md の場所を読み、正本の行を直す。',
    // 失敗の種類ごとの「次に書く物の形」の行と、「ソースは読まない」の 1 行が後ろに付いた（今までの 4 行は同じ文・同じ順）。
    `書き方（template-row-left）: ${WRITING_FORMS['template-row-left']}。`,
    `書き方（undefined-reference）: ${WRITING_FORMS['undefined-reference']}。`,
    NO_SOURCE_NOTE,
  ]);
  assert.deepEqual(requirementsNextSteps(['template-row-left', 'views-differ', 'undefined-reference'], 2, { brief: [] }), plain);
  assert.deepEqual(beforeBriefNextSteps([]), []);
  // 合意の前に書かれた文書がある時: 骨子の行が先頭で、written-before-brief を「正本の行を直す」に回さない。
  const written = requirementsNextSteps(['written-before-brief', 'template-row-left'], 2, { brief });
  assert.equal(written[0], `次の手（written-before-brief）: ${BEFORE_BRIEF_STEP}。骨子の合意の前に書いた文書は、消すか置き場の外へ移す（要件の正本の組は骨子の合意の後に intake expand が作り、同じ名前の文書があると上書きせずに止まる）。雛形を埋めて点検を通そうとしない。`);
  assert.equal(written[1], `- 依頼 R-1「在庫の照会」: ${brief[0].next}`);
  assert.ok(written[2].startsWith('次の手（template-row-left）: '), '展開の後の順（雛形を埋める → 回答の画面）は骨子の行の後ろ');
  assert.ok(!written.some(line => /次の手（[^）]*written-before-brief[^）]*）: 表示\/点検の結果\.md/.test(line)));
  // 文書は書かれていないが骨子の合意の前の依頼がある時: 知らせの行（code の名前を書かない）。
  assert.deepEqual(requirementsNextSteps([], 2, { brief }), [`次の手（骨子の合意の前の依頼がある）: ${BEFORE_BRIEF_STEP}。`, `- 依頼 R-1「在庫の照会」: ${brief[0].next}`]);
  // 言い回しは手順の文（define-work の「骨子の段」の節）の言葉。
  assert.match(BEFORE_BRIEF_STEP, /^骨子の問いを人に出して止まる。骨子の合意と展開（intake expand）の前は、要件の正本の組・設計の文書・実行計画を書かない$/);
  // 展開の後の順: 行は requirements fill で 1 回で渡し、残りを手で直した後だけ views と check を打つ（AI が埋める物の code は 4 つのまま）。
  assert.equal(INTAKE_NEXT_STEP, '要件の正本の組の雛形の行を requirements fill --file <依頼の記録のフォルダーの JSON> --tier <段> で 1 回で埋める（道具が番号・表示・点検まで行う）→ 出力の check に残りがあれば、その行だけを編集して requirements views --tier <段> --write → requirements check --tier <段> で、AI が埋める物（template-row-left・non-functional-aspect-uncovered・heavy-aspect-provisional・unknown-answerer）を 0 件にする → 出力の tell のとおり、回答の画面を人に渡して止まる');
  assert.match(intakeNextStep(3), /requirements views --tier 3 --write → requirements check --tier 3 /);
  assert.deepEqual([...AI_FILL_CODES], ['template-row-left', 'non-functional-aspect-uncovered', 'heavy-aspect-provisional', 'unknown-answerer']);
});

test('会話の終わりの点検の文: written-before-brief だけの時は、点検を 0 件にする手ではなく文書を消して問いを出して終える手を書き、ほかの失敗と一緒の時は今の文に骨子の手を足す', () => {
  const brief = [{ id: 'R-1', title: '在庫の照会', next: '出どころの無い項目を会話で人に聞いて止まる（…）: B-01 目的。' }];
  const error = { code: 'written-before-brief', document: '10-在庫の照会.md', line: null, detail: '骨子の合意の前に書かれた文書（docs/product/requirements/10-在庫の照会.md）: この依頼の名前の文書。' };
  const only = requirementsStopMessage([error], 2, { brief });
  assert.match(only, /点検に失敗が 1 件あります（written-before-brief）。/);
  assert.match(only, /- written-before-brief（10-在庫の照会\.md）: 骨子の合意の前に書かれた文書/);
  assert.match(only, /次の手（written-before-brief）: 骨子の問いを人に出して止まる。/);
  assert.ok(only.includes(`- 依頼 R-1「在庫の照会」: ${brief[0].next}`));
  assert.match(only, /終了する前に、骨子の合意の前に書いた文書を消すか置き場の外へ移し、骨子の問い（依頼の言い直しと、出どころの無い項目の問い）を会話に出してこの応答を終えてください。/);
  assert.match(only, /利用者にコマンドの実行を頼まないでください。$/);
  assert.doesNotMatch(only, /AI が雛形の「未確定」の行・節を中身で埋める|失敗が 0 件になったことを確かめてください/, '雛形を埋めて点検を通す向きの文を出さない');
  // ほかの失敗と一緒の時: 今の文（正本か表示を直す・AI が埋める物の手）はそのままで、骨子の手が先に来る。
  const mixed = requirementsStopMessage([error, { code: 'template-row-left', document: '10-商品の管理.md', line: 12, detail: '雛形の行が残っている' }], 2, { brief });
  assert.ok(mixed.indexOf('次の手（written-before-brief）') < mixed.indexOf('次の手（template-row-left）'));
  assert.match(mixed, /終了する前に正本か表示を直し、node tools\/harness\.mjs requirements check --tier 2 で失敗が 0 件になったことを確かめてください/);
  // 骨子の失敗が無い時の文は、今までと同じ（brief を渡しても足さない）。
  const plain = [{ code: 'views-differ', document: '表示/要求一覧.md', line: null, detail: '表示が無い' }];
  assert.equal(requirementsStopMessage(plain, 2, { brief }), requirementsStopMessage(plain, 2));
  assert.match(requirementsStopMessage(plain, 2), /^要件の正本の組（docs\/product\/requirements）がこの応答で変わり、点検に失敗が 1 件あります（views-differ）。\n- views-differ（表示\/要求一覧\.md）: 表示が無い\n失敗は表示が無いか正本と違うことだけです。/);
});

// ---- AC-07: 展開の後は今までどおり ----

const modelOf = async root => parseRequirementSet(await readRequirementSources(join(root, SET)));
const productSectionGaps = model => templateGaps(model).templateRows.filter(row => /^00-目的と範囲 の「/.test(row.detail));

test('AC-07: 00-目的と範囲 の「背景と目的」「範囲」「利用者と関係者」は、骨子を通って展開した組では骨子の文が入っているので AI が埋める物に数えず、骨子を通らない組では今までどおり 3 節とも数える（判定は同じ templateGaps）', async t => {
  const root = await project(t);
  await createThroughBrief(root, REQUEST);
  const expanded = await modelOf(root);
  assert.deepEqual(productSectionGaps(expanded), [], '展開した組: 3 節を雛形の残りに数えない');
  assert.ok(templateGaps(expanded).templateRows.length > 0, '展開した組でも、ほかの雛形の行（AI が埋める物）は今までどおり数える');
  // 骨子を通らない組（内部の createIntake の既定）は、今までどおり 3 節とも数える。
  const reference = await project(t);
  await createIntake(reference, REQUEST);
  assert.deepEqual(productSectionGaps(await modelOf(reference)).map(row => /「(.+?)」/.exec(row.detail)[1]), [...PRODUCT_REQUIRED_SECTIONS]);
  // 判定は緩めていない: 展開した組でも、節を雛形の「未確定」に戻せば数える（骨子に無い時は点検の失敗のまま）。
  const path = join(root, SET, '00-目的と範囲.md');
  const product = await readFile(path, 'utf8');
  const start = product.indexOf('## 背景と目的\n'), end = product.indexOf('\n## ', start + 1);
  await writeFile(path, `${product.slice(0, start)}## 背景と目的\n\n未確定\n${product.slice(end)}`);
  assert.deepEqual(productSectionGaps(await modelOf(root)).map(row => /「(.+?)」/.exec(row.detail)[1]), ['背景と目的']);
});

test('AC-07: 展開の後は 12-09 の止めが今までどおり（AI が埋める物が残る間は回答の画面が準備中で、埋めた後に問いが出る）。展開した組に written-before-brief は出ず、点検の code は今のまま', async t => {
  const root = await project(t);
  const created = await createBriefIntake(root, REQUEST);
  const expanded = await expandBriefIntake(root, created);
  assert.deepEqual(await writtenBeforeBrief(root), { errors: [], intakes: [], first: false, timedOut: false }, '展開の後は何も当てない');
  const dir = join(root, SET);
  const pages = async () => listAnswerPages(await readRequirementSources(dir), { tier: 2, answerImportRecord: await readAnswerImportRecordText(dir) });
  // 雛形のまま: 全部のまとまりが止まり、回答の画面は準備中（問いを出さない）。
  const holds = answerScreenHolds(await modelOf(root));
  assert.equal(holds.all, true);
  assert.ok(Object.keys(holds.counts).every(code => AI_FILL_CODES.includes(code)) && holds.total > 0);
  const preparing = await pages();
  assert.ok(preparing.length > 0 && preparing.every(page => page.preparing === true && page.questions === 0), '準備中の画面');
  await writeRequirementViews(dir, { tier: 2 });
  const template = (await checkRequirementSet(dir, { tier: 2 })).errors.map(entry => entry.code);
  assert.deepEqual([...new Set(template)].sort(), ['non-functional-aspect-uncovered', 'template-row-left'], '展開の直後の失敗は、今までと同じ AI が埋める物だけ');
  // 会話の終わりの点検も今までどおり（雛形を埋める手と「回答の画面はまだ渡さない」）。骨子の手は出さない。
  const reason = await requirementsStopReason(root, { deadline: 30_000 });
  assert.match(reason ?? '', /次の手（template-row-left・non-functional-aspect-uncovered）: AI が雛形の「未確定」の行・節を中身で埋める/);
  assert.match(reason ?? '', /回答の画面はまだ人に渡さない/);
  assert.doesNotMatch(reason ?? '', /written-before-brief|骨子の問いを人に出して止まる/);
  // AI が雛形を埋めた後: 準備中が外れ、人に聞く重い問いが回答の画面に出る。点検に通る。
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  const filled = await pages();
  assert.ok(filled.some(page => page.preparing === false && page.heavyQuestions > 0), 'AI が埋めた後の問い');
  assert.equal(answerScreenHolds(await modelOf(root)).total, 0);
  assert.equal(await requirementsStopReason(root, { deadline: 30_000 }), null);
  assert.equal(expanded.brief.expandedAt !== undefined, true);
});
