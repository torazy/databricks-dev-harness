// 承認した範囲の確かめを、要確認の依頼の全部について 1 枚の頁・人の 1 回の返事で行う道（approval page / create --gate requirement-scope --all）。
// 製品全体の決まりを 1 行直すと、承認済みの依頼の数だけ同じ差の頁と返事が要る事を、1 回にまとめる。1 件の道（--session）は変えない。
import './helpers/real-node-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { createApproval } from '../tools/lib/approval.mjs';
import { writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { requirementScopePlan as requirementScopePlanOf, scopeItemId } from '../tools/lib/requirement-scope.mjs';
import {
  buildScopeTogetherPage, createRequirementScopeTogetherApproval, renderScopeTogetherPageHtml, requirementScopeTogetherPlan, splitByApprover, writeScopeTogetherPage,
} from '../tools/lib/requirement-scope-together.mjs';
import { approvalScopeFindings, approvalScopeStatus, scopeTogetherNotice } from '../tools/lib/requirements-approval.mjs';
import { requirementsStopMessage, requirementsStopReason } from '../tools/lib/requirements-stop.mjs';
import { writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { validateSchema } from '../tools/lib/schema.mjs';
import { readJson } from '../tools/lib/shared.mjs';
import { claudeHuman, writeConversationPointer } from './helpers/human-route-fixture.mjs';
import { appendHumanTurn, chatTranscriptPath } from './helpers/intake-human.mjs';
import { approvedUnits, editPermissionRule, OVERALL, PERMISSION_VALUE, prepareProject, REQUIREMENT_SET, writeChangeRecord } from './helpers/scope-together.mjs';
import { repository } from './helpers/workloads.mjs';

const GATE = 'requirement-scope';
const SHOWN_AT = '2026-12-04T00:00:00.000Z';
const TOGETHER_PAGE = /--gate requirement-scope --all --write/;
const temporaryBase = await realpath(tmpdir());

// 一時の案件に、承認済みで完了した依頼を count 件作る（人の会話から CLI を打つ時の環境にする）。
async function approved(t, count, options) {
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const root = await mkdtemp(join(temporaryBase, 'harness-scope-together-'));
  t.after(async () => { assert.ok(root.startsWith(temporaryBase + sep)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  t.mock.method(console, 'log', () => {});
  await prepareProject(root);
  return approvedUnits(root, count, options);
}
const confirmationsOf = async (root, session) => (await readdir(join(root, 'work/approvals', session))).filter(name => name.startsWith(`${GATE}-`)).sort();
const allConfirmations = async (root, sessions) => Object.fromEntries(await Promise.all(sessions.map(async session => [session, await confirmationsOf(root, session)])));
const statesOf = async (root, sessions) => Promise.all(sessions.map(async session => (await approvalScopeStatus(root, session)).state));
const showTogether = root => writeScopeTogetherPage(root, { now: SHOWN_AT });
const checksOf = page => page.items.map(item => `${item.id}=ok`);
const pagesIn = async root => (await readdir(join(root, 'work/evidence/decision-pages')).catch(() => [])).filter(name => name.endsWith('.html'));
const rowFilesOf = async (root, session) => (await readdir(join(root, 'work/evidence/approvals')).catch(() => [])).filter(name => name.startsWith(`${session}-rows-`)).sort();
const evidenceIn = async root => (await readdir(join(root, 'work/evidence/approvals')).catch(() => [])).filter(name => name.startsWith('together-'));
async function speak(root, quote) { return appendHumanTurn(root, { shown: '確かめの頁を作りました。開いて確かめてください。', quote }); }
const togetherOptions = (page, quote) => ({ gate: GATE, all: true, via: 'chat', quote, check: checksOf(page) });
// まとめて確かめる（頁を見せ、人の 1 回の言葉で記録する）。
async function confirmTogether(root, quote) {
  const shown = await showTogether(root);
  await speak(root, quote);
  return { shown, result: await createApproval(root, togetherOptions(shown.page, quote)) };
}
// 1 件の道（作業記録を 1 つ指定する今までの道）で確かめる。
async function confirmSingle(root, session, quote, { spoken = true } = {}) {
  const shown = await writeDecisionPage(root, { session, gate: GATE }, { now: SHOWN_AT });
  if (spoken) await speak(root, quote);
  return createApproval(root, { session, gate: GATE, via: 'chat', quote, check: checksOf(shown.page) });
}
// 02 の業務の決まりの表に、要求に結ぶ決まりの行を足す（その要求のまとまりだけの差になる）。
async function addRuleFor(root, id, requirement, text = '月末の締めの後は直さない') {
  const path = join(root, OVERALL);
  const before = await readFile(path, 'utf8');
  const head = /^(\| 決まり \| ID \| 要求 \| 出どころ \| 状態 \| 未決 \|\n\|[-|]+\|\n)/m;
  assert.match(before, head, '材料の前提: 02 に業務の決まりの表がある');
  await writeFile(path, before.replace(head, (_, table) => `${table}| ${text} | ${id} | ${requirement} | 依頼 | 合意 | — |\n`));
  await writeRequirementViews(join(root, REQUIREMENT_SET), { tier: 2 });
}
const requirementOf = index => `REQ-${String(index + 1).padStart(2, '0')}`;
async function withCli(root) {
  for (const path of ['tools', 'package.json']) await cp(join(repository, path), join(root, path), { recursive: true });
  return (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000, env: { ...process.env, HARNESS_SESSION_ID: '', HARNESS_LOOP_ID: '' } });
}

test('まとめて確かめる（頁と記録）: 製品全体の決まりを 1 行直して要確認になった依頼 3 件を、共通の差を 1 回だけ出した 1 枚の頁と人の 1 回の返事で確かめ、3 件とも今までの形の受領証で有効に戻る。依頼ごとに違う差は分けて出す', async t => {
  const { root, sessions, permissionId } = await approved(t, 3);
  const intents = await Promise.all(sessions.map(session => readFile(join(root, 'work/approvals', session, 'product-intent.json'))));
  await editPermissionRule(root, permissionId);
  // 依頼 1 件目だけに関わる差（その要求に結ぶ業務の決まりの行）も足す。
  await addRuleFor(root, 'BR-91', requirementOf(0));
  await writeChangeRecord(root, '0002-締めの決まり', 'BR-91');
  assert.deepEqual(await statesOf(root, sessions), ['needs-review', 'needs-review', 'needs-review'], '材料の前提: 3 件とも要確認');
  const shown = await showTogether(root);
  const { page } = shown;
  // 共通の差は 1 回だけ。関わる依頼が並ぶ。違う差は、どの依頼の差かを書いて別に出す。
  const common = page.items.filter(item => item.common), apart = page.items.filter(item => !item.common);
  assert.deepEqual(common.map(item => item.id), [scopeItemId(permissionId)], '共通の差は 1 項目だけ');
  assert.match(common[0].facts.join('\n'), /関わる依頼: まとめて確かめる 3 件の全部/);
  assert.match(common[0].facts.join('\n'), /今の行: .*全社員が全部の売上を見られる/);
  assert.deepEqual(apart.map(item => [item.id, item.sessions]), [[scopeItemId('BR-91'), [sessions[0]]]], '違う差は、関わる依頼だけに結ぶ');
  assert.match(apart[0].facts.join('\n'), new RegExp(`関わる依頼: 依頼01（${sessions[0]}）$`));
  // 題は、行の名前と番号と変わり方。
  assert.deepEqual([common[0].label, apart[0].label], [`「権限」（${permissionId}）が変わった。中身を確かめた`, '「月末の締めの後は直さない」（BR-91）が増えた。中身を確かめた']);
  assert.deepEqual(page.members.map(member => member.session), sessions);
  assert.deepEqual(page.excluded, []);
  const html = await readFile(join(root, shown.path), 'utf8');
  assert.equal(html.split(`<code>${scopeItemId(permissionId)}</code>`).length - 1, 1, '共通の差の項目は、頁に 1 回だけ出る');
  for (const text of ['まとめて確かめる依頼（3 件）', 'どの依頼にも共通の差（1 件。1 回だけ出しています）', '依頼ごとに違う差（1 件）', 'この頁でまとめて確かめない依頼（0 件）', ...sessions]) assert.ok(html.includes(text), `頁に「${text}」がある`);
  assert.doesNotMatch(html, /<script/i, '控えの頁は script を持たない');
  // 人が読む所に、道具の内部の言葉を出さない。頁を見分ける番号は、表でなく終わりの小さな注記に置く。
  for (const word of ['<th>頁の版</th>', '<th>作業記録</th>', '見せる物（記録が固定するファイル）', 'この頁の版（', '記録は全部断られます']) assert.ok(!html.includes(word), `頁に「${word}」を出さない`);
  for (const text of ['<th>依頼の記録の名前</th>', '<h2>この確かめの元になる記録</h2>', 'この頁を作った後に、依頼・要件・変更の記録・未決のどれか 1 つでも変わると、答えは記録されません。その時は頁を作り直します。']) assert.ok(html.includes(text), `頁に「${text}」がある`);
  assert.equal(html.split(page.version).length - 1, 2, '頁を見分ける番号は、終わりの注記（属性と字）にだけある');
  assert.match(html, new RegExp(`<p class="footnote" data-page-version="${page.version}">[^<]*<code>${page.version}</code></p>\\n</main>`), '注記は頁の終わり');
  const order = ['まとめて確かめる依頼（', 'どの依頼にも共通の差（', '依頼ごとに違う差（', 'この頁でまとめて確かめない依頼（', 'この確かめの元になる記録'].map(text => html.indexOf(`<h2>${text}`));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), '表の並びは変えない');
  assert.ok(order.every(index => index >= 0));
  assert.deepEqual(await pagesIn(root), [shown.path.split('/').at(-1)], '頁は 1 枚');
  // 頁を見せる前の言葉・項目の答えの抜けでは書かない。
  await assert.rejects(createApproval(root, togetherOptions(page, 'まだ言っていない言葉です。')), /承認の言葉を照合できません/);
  const quote = '差を確かめました。3 件ともこの内容で承認します。';
  const spoken = await speak(root, quote);
  await assert.rejects(createApproval(root, { ...togetherOptions(page, quote), check: checksOf(page).slice(1) }), /答えの無い項目/);
  await assert.rejects(createApproval(root, { ...togetherOptions(page, quote), session: sessions[0] }), /--all.*--session.*一緒に指定できません/);
  assert.deepEqual(Object.values(await allConfirmations(root, sessions)).flat(), [], 'ここまで受領証を書いていない');
  // 人の 1 回の返事で、3 件の受領証を書く。
  const result = await createApproval(root, togetherOptions(page, quote));
  assert.equal(result.receipts.length, 3);
  const schema = await readJson(join(repository, 'harness/schemas/approval.schema.json'));
  const SINGLE_KEYS = ['actor', 'artifactHashes', 'basedOn', 'checks', 'confirmedKeys', 'decidedAt', 'decision', 'evidence', 'gate', 'pageVersion', 'previousConfirmation', 'provenance', 'requirementScopes', 'route', 'schemaVersion', 'scopeDiff', 'sessionId'];
  for (const [index, session] of sessions.entries()) {
    const [name, ...rest] = await confirmationsOf(root, session);
    assert.deepEqual(rest, []);
    assert.match(name, /^requirement-scope-\d{8}-\d{6}-\d{3}\.json$/);
    const stored = await readJson(join(root, 'work/approvals', session, name));
    assert.deepEqual(validateSchema(schema, stored), [], '受領証は今の schema に合う');
    assert.deepEqual(Object.keys(stored).sort(), SINGLE_KEYS, '受領証の欄は 1 件の道と同じ（欄を足していない）');
    assert.deepEqual([stored.sessionId, stored.gate, stored.decision, stored.route.via, stored.route.entryId, stored.pageVersion], [session, GATE, 'approved', 'chat', spoken.entryId, page.version]);
    assert.deepEqual(stored.scopeDiff.map(entry => entry.key).sort(), index === 0 ? ['BR-91', permissionId].sort() : [permissionId]);
    assert.deepEqual(stored.checks, stored.scopeDiff.map(entry => ({ id: entry.id, answer: 'ok' })));
    assert.deepEqual(await readFile(join(root, 'work/approvals', session, 'product-intent.json')), intents[index], '元の承認の記録は書き換えない');
    const status = await approvalScopeStatus(root, session);
    assert.deepEqual([status.state, status.confirmation], ['current', `work/approvals/${session}/${name}`]);
  }
  const [evidence] = await evidenceIn(root);
  const evidenceText = await readFile(join(root, 'work/evidence/approvals', evidence), 'utf8');
  for (const session of sessions) assert.ok(evidenceText.includes(session), '証拠のファイルに、まとめて確かめた依頼が全部ある');
  assert.ok(evidenceText.includes(quote));
  assert.ok(!evidenceText.includes('まとめて確かめた依頼'), '証拠のファイルは、書く前の一覧を「確かめた」と言わない');
  // 確かめた後は、まとめる物が無い。
  await assert.rejects(requirementScopeTogetherPlan(root), /要確認になっている依頼がありません/);
});

test('まとめて確かめる（元の中身が違う行）: 今の中身が同じでも、依頼を承認した時の中身が依頼によって違う行は 1 つにまとめず、「依頼ごとに違う差」に依頼を書いて分ける。承認の後に増えた行は、どの依頼にも元の中身が無いので 1 つにまとめる。答えは全部の項目に要り、受領証の答えは依頼ごとの差に合う', async t => {
  // 依頼 1・3 件目は初めの値の時に承認し、2 件目は値を 1 度直した後に承認する。その後にもう 1 度直す。
  const { root, sessions, permissionId, approveLater } = await approved(t, 3, { later: [1] });
  await editPermissionRule(root, permissionId, { value: '部長だけが見られる', record: '0001-権限を部長に' });
  await approveLater(1);
  assert.deepEqual(await statesOf(root, sessions), ['needs-review', 'current', 'needs-review'], '材料の前提: 2 件目は、直した後の値で承認した');
  await editPermissionRule(root, permissionId, { value: '全社員が見られる', record: '0002-権限を全社員に' });
  // 3 件とも承認した後に、重い観点（権限）の行を 1 つ足す（どの依頼にも、承認した時の中身が無い行）。
  const overall = await readFile(join(root, OVERALL), 'utf8');
  const row = new RegExp(`^\\| 権限の扱い \\| ${permissionId} \\| 権限 \\| 全社員が見られる \\|.*$`, 'm').exec(overall)?.[0];
  assert.ok(row, '材料の前提: 直した後の権限の行がある');
  await writeFile(join(root, OVERALL), overall.replace(row, `${row}\n${row.replace(permissionId, 'NF-90').replace('権限の扱い', '権限の追加の扱い').replace('全社員が見られる', '社外の人も見られる')}`));
  await writeChangeRecord(root, '0003-権限の行を足す', 'NF-90');
  assert.deepEqual(await statesOf(root, sessions), ['needs-review', 'needs-review', 'needs-review'], '材料の前提: 3 件とも要確認');
  const shown = await showTogether(root);
  const { page } = shown;
  const permission = scopeItemId(permissionId), added = scopeItemId('NF-90');
  // 増えた行は共通の 1 項目。値を直した行は、承認した時の中身が同じ依頼ごとに分かれる（1・3 件目と、2 件目）。
  assert.deepEqual(page.items.map(item => [item.id, item.common, item.sessions]), [
    [added, true, sessions],
    [permission, false, [sessions[0], sessions[2]]],
    [`${permission}-2`, false, [sessions[1]]],
  ]);
  const [, first, second] = page.items;
  assert.equal(first.label, second.label, '材料の前提: 今の中身と変わり方は同じ（違うのは承認した時の中身だけ）');
  assert.deepEqual(first.facts.filter(fact => !/^(承認した時の中身|関わる依頼|前 → 今（違う列）): /.test(fact)), second.facts.filter(fact => !/^(承認した時の中身|関わる依頼|前 → 今（違う列）): /.test(fact)));
  // それぞれの項目に、その依頼を承認した時の中身からの「前 → 今」が出る（1・3 件目は初めの値から、2 件目は 1 度直した値から）。
  assert.deepEqual(first.facts.filter(fact => fact.startsWith('前 → 今')), [`前 → 今（違う列）: 値: ${PERMISSION_VALUE} → 全社員が見られる`]);
  assert.deepEqual(second.facts.filter(fact => fact.startsWith('前 → 今')), ['前 → 今（違う列）: 値: 部長だけが見られる → 全社員が見られる']);
  assert.doesNotMatch([...first.facts, ...second.facts].join('\n'), /git の差分で見る/);
  assert.match(await readFile(join(root, shown.path), 'utf8'), /前 → 今（違う列）: 値: 部長だけが見られる → 全社員が見られる/, '頁の HTML にも出る');
  assert.match(first.facts.join('\n'), new RegExp(`^承認した時の中身: この行は、依頼を承認した時の中身が、ほかの依頼とは違います（今の中身が同じでも、何から変わったかが違います）。この項目は、依頼01（${sessions[0]}）、依頼03（${sessions[2]}） を承認した時の中身からの差です$`, 'm'));
  assert.match(second.facts.join('\n'), new RegExp(`^承認した時の中身: .*この項目は、依頼02（${sessions[1]}） を承認した時の中身からの差です\\n関わる依頼: 依頼02（${sessions[1]}）$`, 'm'));
  assert.doesNotMatch(page.items[0].facts.join('\n'), /承認した時の中身: /, '元の中身が依頼によって違わない行には書かない');
  const html = await readFile(join(root, shown.path), 'utf8');
  for (const text of ['どの依頼にも共通の差（1 件。1 回だけ出しています）', '依頼ごとに違う差（2 件）', `<code>${permission}-2</code>`, '承認した時の中身が依頼によって違う行を含む']) assert.ok(html.includes(text), `頁に「${text}」がある`);
  // 答えは全部の項目に要る（分けた 2 つ目の項目の答えが抜ければ書かない）。
  const quote = '差を確かめました。3 件ともこの内容で承認します。';
  await speak(root, quote);
  await assert.rejects(createApproval(root, { ...togetherOptions(page, quote), check: checksOf(page).filter(check => !check.startsWith(`${permission}-2=`)) }), new RegExp(`答えの無い項目 ${permission}-2`));
  await assert.rejects(createApproval(root, { ...togetherOptions(page, quote), check: checksOf(page).map(check => (check.startsWith(`${permission}-2=`) ? `${permission}-2=ng` : check)) }), /確かめた（ok）でない項目/);
  assert.deepEqual(Object.values(await allConfirmations(root, sessions)).flat(), [], 'ここまで受領証を書いていない');
  await createApproval(root, togetherOptions(page, quote));
  // 受領証の答えは、依頼ごとの差の行に、1 件の道と同じ項目 ID で残る（分けた項目の「-2」は頁の中だけの名前）。
  for (const session of sessions) {
    const [name] = await confirmationsOf(root, session);
    const stored = await readJson(join(root, 'work/approvals', session, name));
    assert.deepEqual(stored.scopeDiff.map(entry => entry.key).sort(), ['NF-90', permissionId].sort());
    assert.deepEqual(stored.checks, stored.scopeDiff.map(entry => ({ id: scopeItemId(entry.key), answer: 'ok' })));
    assert.equal(stored.pageVersion, page.version);
  }
  assert.deepEqual(await statesOf(root, sessions), ['current', 'current', 'current']);
  // まとめての確かめも、依頼ごとに固定した行の中身の控えを書く。もう一度直すと、3 件とも確かめた時の中身が前になり、元が同じなので 1 項目に戻る。
  for (const session of sessions) assert.equal((await readdir(join(root, 'work/evidence/approvals'))).filter(name => name.startsWith(`${session}-rows-`)).length, 2, '依頼の承認と、まとめての確かめの控え');
  await editPermissionRule(root, permissionId, { value: '担当者だけが見られる', record: '0004-権限を担当者に' });
  const again = (await showTogether(root)).page;
  assert.deepEqual(again.items.map(item => [item.id, item.common]), [[permission, true]]);
  assert.deepEqual(again.items[0].facts.filter(fact => fact.startsWith('前 → 今')), ['前 → 今（違う列）: 値: 全社員が見られる → 担当者だけが見られる']);
  // 1 件の控えを消しても、項目は 1 つのまま（元の指紋が同じなので、前の中身は組の中で控えのある依頼の物を出す）。頁の版も変わらない。
  for (const name of await rowFilesOf(root, sessions[1])) await rm(join(root, 'work/evidence/approvals', name));
  const partial = await requirementScopeTogetherPlan(root);
  assert.equal(partial.version, again.version, '頁の版は控えの有無で変わらない');
  assert.deepEqual(partial.members.map(member => member.session), sessions);
  assert.deepEqual(partial.items, again.items, '項目（ID・題・事実・関わる依頼）は、1 件の控えが無くなっても同じ');
});

test('まとめて確かめる（控えが無くなる・合わなくなる）: 前の中身の控えは、同じ差の束ね方に入れない。初めから 1 件の控えが無くても項目は 1 つで「前 → 今」が出る。頁を見せた後に控えを消す・書き換えても、項目の組・項目 ID・頁の版は変わらず、同じ答えで 3 件とも受領証が書かれる。組のどの依頼にも控えが無い時だけ、git の差分で見る文になる', async t => {
  const { root, sessions, permissionId } = await approved(t, 3);
  const permission = scopeItemId(permissionId);
  const pair = `前 → 今（違う列）: 値: ${PERMISSION_VALUE} → 全社員が全部の売上を見られる`;
  for (const session of sessions) assert.equal((await rowFilesOf(root, session)).length, 1, '材料の前提: 依頼の承認が控えを 1 つ書いている');
  // 初めから 1 件目の控えが無い（前の版で承認した依頼・控えを消した依頼）。
  for (const name of await rowFilesOf(root, sessions[0])) await rm(join(root, 'work/evidence/approvals', name));
  await editPermissionRule(root, permissionId);
  const shown = await showTogether(root);
  const { page } = shown;
  assert.deepEqual(page.items.map(item => [item.id, item.common, item.sessions]), [[permission, true, sessions]], '控えの無い依頼も同じ項目に入る');
  assert.equal(page.items[0].label, `「権限」（${permissionId}）が変わった。中身を確かめた`);
  assert.equal(page.items[0].facts[0], pair, '前の中身は、組の中で控えのある依頼の物を、一番上に出す');
  assert.doesNotMatch(page.items[0].facts.join('\n'), /git の差分で見る/);
  // 計画は、控えを使わない形の項目を別に持つ（束ね方が比べるのはこちら）。控えを使った印は、控えのある依頼だけ。
  const plans = await Promise.all(sessions.map(session => requirementScopePlanOf(root, session)));
  assert.deepEqual(plans.map(plan => plan.itemsWithoutSaved.map(item => item.saved)), [[false], [true], [true]]);
  for (const plan of plans) {
    assert.deepEqual(plan.itemsWithoutSaved.map(item => item.id), plan.items.map(item => item.id));
    assert.doesNotMatch(plan.itemsWithoutSaved[0].facts.join('\n'), /前 → 今|控えから/);
    assert.deepEqual(plan.itemsWithoutSaved[0].facts, plans[0].items[0].facts.map(fact => (fact.startsWith('まとまり: ') ? plan.items[0].facts.find(own => own.startsWith('まとまり: ')) : fact)), '控えを使わない形は、控えの無い依頼の項目と同じ');
  }
  // 頁を見せた後に、2 件目の控えを消し、3 件目の控えを書き換える（指紋が合わなくなる）。
  for (const name of await rowFilesOf(root, sessions[1])) await rm(join(root, 'work/evidence/approvals', name));
  const [third] = await rowFilesOf(root, sessions[2]);
  const thirdPath = join(root, 'work/evidence/approvals', third);
  const thirdText = await readFile(thirdPath, 'utf8');
  assert.ok(thirdText.includes(PERMISSION_VALUE), '材料の前提: 控えに前の値がある');
  await writeFile(thirdPath, thirdText.replaceAll(PERMISSION_VALUE, '書き換えた前の値'));
  const after = await requirementScopeTogetherPlan(root);
  assert.equal(after.version, page.version, '頁の版は変わらない');
  assert.deepEqual(after.items.map(item => [item.id, item.common, item.sessions]), [[permission, true, sessions]], '項目の組と項目 ID は変わらない');
  // 組のどの依頼にも控えが無い（合わない）: 偽の前は出さず、今までの文。
  assert.doesNotMatch(after.items[0].facts.join('\n'), /前 → 今|書き換えた前の値/);
  assert.match(after.items[0].facts.join('\n'), /前の中身は受領証に残らないので、git の差分で見る/);
  // 人が見た頁の答えのまま、3 件とも記録される。
  const quote = '差を確かめました。3 件ともこの内容で承認します。';
  await speak(root, quote);
  const result = await createApproval(root, togetherOptions(page, quote));
  assert.equal(result.receipts.length, 3);
  assert.equal(result.version, page.version);
  for (const session of sessions) {
    const [name, ...rest] = await confirmationsOf(root, session);
    assert.deepEqual(rest, []);
    const stored = await readJson(join(root, 'work/approvals', session, name));
    assert.deepEqual([stored.pageVersion, stored.checks], [page.version, [{ id: permission, answer: 'ok' }]]);
  }
  assert.deepEqual(await statesOf(root, sessions), ['current', 'current', 'current']);
});

test('まとめて確かめる（見た後に変わった）:頁の後に 1 件でも計画が変われば、何も書かずに断る。要確認の依頼が増えた時・止める未決が開いた時・書く直前（錠の中）の作り直しでも同じ', async t => {
  const { root, sessions: all, permissionId } = await approved(t, 4);
  await editPermissionRule(root, permissionId);
  // 4 件目は先に 1 件の道で確かめておく（頁には 3 件だけが入る）。
  const sessions = all.slice(0, 3), extra = all[3];
  await confirmSingle(root, extra, '四件目を確かめました。承認します。');
  const shown = await showTogether(root);
  assert.deepEqual(shown.page.members.map(member => member.session), sessions, '材料の前提: 頁は 3 件');
  const quote = '確かめました。まとめて承認します。';
  await speak(root, quote);
  const nothingWritten = async () => {
    assert.deepEqual(Object.values(await allConfirmations(root, sessions)).flat(), [], '何も書かない');
    assert.deepEqual(await evidenceIn(root), [], '証拠のファイルも書かない');
  };
  // 頁の後に、要確認の依頼が 1 件増える（4 件目の確かめの記録が無くなり、要確認に戻る。頁の 3 件の中身は変わらない）。
  const [extraName] = await confirmationsOf(root, extra);
  const extraPath = join(root, 'work/approvals', extra, extraName);
  const extraBytes = await readFile(extraPath);
  await rm(extraPath);
  assert.deepEqual((await requirementScopeTogetherPlan(root)).members.map(member => member.session), all, '材料の前提: 要確認が 4 件に増えた');
  await assert.rejects(createApproval(root, togetherOptions(shown.page, quote)), /見た後に変わった[\s\S]*--gate requirement-scope --all --write/);
  await nothingWritten();
  assert.deepEqual(await confirmationsOf(root, extra), [], '増えた依頼にも書かない');
  await writeFile(extraPath, extraBytes);
  assert.equal((await requirementScopeTogetherPlan(root)).version, shown.page.version, '材料の前提: 戻すと頁の版に戻る');
  // 頁の後に、2 件目を止める未決が開く。
  const issues = join(root, REQUIREMENT_SET, '30-未決.md');
  const issuesBefore = await readFile(issues, 'utf8');
  await writeFile(issues, `${issuesBefore.replace(/\n*$/, '\n')}| 箱の大きさ | ISS-97 | 止める（依頼02） | 戻せる | 依頼した人 | 作る前 | 箱が足りない | A: 大 B: 小 | 依頼した人 | A。いつもの箱 | 作る前 | ${requirementOf(1)} | 未決 |\n`);
  await writeChangeRecord(root, '0002-箱の未決', 'ISS-97');
  await assert.rejects(requirementScopePlanOf(root, sessions[1]), /承認を止める未決が 1 件あります（ISS-97）/, '材料の前提: 2 件目は止める未決で確かめられない');
  await assert.rejects(createApproval(root, togetherOptions(shown.page, quote)), /見た後に変わった[\s\S]*--gate requirement-scope --all --write/);
  await nothingWritten();
  await writeFile(issues, issuesBefore);
  await rm(join(root, REQUIREMENT_SET, '変更/0002-箱の未決.md'));
  await writeRequirementViews(join(root, REQUIREMENT_SET), { tier: 2 });
  assert.equal((await requirementScopeTogetherPlan(root)).version, shown.page.version, '材料の前提: 戻すと頁の版に戻る');
  const original = await readFile(join(root, OVERALL), 'utf8');
  // 頁の後に、依頼 2 件目だけに関わる行を足す（1 件の計画だけが変わる）。
  await addRuleFor(root, 'BR-92', requirementOf(1));
  await writeChangeRecord(root, '0002-二件目の決まり', 'BR-92');
  await assert.rejects(createApproval(root, togetherOptions(shown.page, quote)), /見た後に変わった[\s\S]*--gate requirement-scope --all --write/);
  assert.deepEqual(Object.values(await allConfirmations(root, sessions)).flat(), [], '何も書かない');
  assert.deepEqual(await evidenceIn(root), [], '証拠のファイルも書かない');
  await writeFile(join(root, OVERALL), original);
  await rm(join(root, REQUIREMENT_SET, '変更/0002-二件目の決まり.md'));
  await writeRequirementViews(join(root, REQUIREMENT_SET), { tier: 2 });
  assert.equal((await requirementScopeTogetherPlan(root)).version, shown.page.version, '材料の前提: 戻すと頁の版に戻る');
  // 書く直前: 最初の照らし合わせを通った後、錠を取った後に正本が変わる。
  let interrupted = 0;
  await assert.rejects(createRequirementScopeTogetherApproval(root, togetherOptions(shown.page, quote), { onLocked: async () => {
    interrupted += 1;
    await writeFile(join(root, OVERALL), (await readFile(join(root, OVERALL), 'utf8')).replace('全社員が全部の売上を見られる', '全社員が全部の売上と原価を見られる'));
  } }), /見た後に変わった/);
  assert.equal(interrupted, 1, '錠の中まで進んでから断った');
  assert.deepEqual(Object.values(await allConfirmations(root, sessions)).flat(), [], '錠の中の作り直しで変わっていれば、1 件も書かない');
  assert.deepEqual(await evidenceIn(root), []);
  assert.deepEqual(await statesOf(root, sessions), ['needs-review', 'needs-review', 'needs-review']);
});

test('まとめて確かめる（発言の使い回し）: 1 つの発言は 1 枚の頁で見せた依頼の 1 回だけに使え、別の頁・別のまとまり・1 件の道では「同じ発言で 2 度記録しません」', async t => {
  const { root, sessions, permissionId } = await approved(t, 3);
  await editPermissionRule(root, permissionId);
  // 1 件の道で使った発言は、まとめる道では使えない。
  const singleQuote = '一件目を確かめました。承認します。';
  await confirmSingle(root, sessions[0], singleQuote);
  const first = await showTogether(root);
  assert.deepEqual(first.page.members.map(member => member.session), sessions.slice(1), '残りの 2 件をまとめる');
  await assert.rejects(createApproval(root, togetherOptions(first.page, singleQuote)), /既に使いました。同じ発言で 2 度記録しません/);
  assert.deepEqual((await allConfirmations(root, sessions.slice(1))), { [sessions[1]]: [], [sessions[2]]: [] });
  // 同じ頁の 2 件は、同じ発言を共有する。
  const sharedQuote = '残りの二件をまとめて確かめました。承認します。';
  const spoken = await speak(root, sharedQuote);
  await createApproval(root, togetherOptions(first.page, sharedQuote));
  for (const session of sessions.slice(1)) {
    const [name] = await confirmationsOf(root, session);
    assert.equal((await readJson(join(root, 'work/approvals', session, name))).route.entryId, spoken.entryId);
  }
  assert.deepEqual(await statesOf(root, sessions), ['current', 'current', 'current']);
  // 次の変更: 別の頁（別のまとまり）には、前の頁で使った発言を使えない。1 件の道でも使えない。
  await editPermissionRule(root, permissionId, { value: '部長だけが売上を見られる', record: '0003-権限の見直し' });
  const second = await showTogether(root);
  assert.notEqual(second.page.version, first.page.version);
  const before = await allConfirmations(root, sessions);
  await assert.rejects(createApproval(root, togetherOptions(second.page, sharedQuote)), /既に使いました。同じ発言で 2 度記録しません[\s\S]*--gate requirement-scope --all --write/);
  await assert.rejects(confirmSingle(root, sessions[0], sharedQuote, { spoken: false }), /既に使いました。同じ発言で 2 度記録しません/);
  assert.deepEqual(await allConfirmations(root, sessions), before, '断った時は何も書かない');
  // 新しい頁を見た後の新しい言葉なら通る。
  const thirdQuote = '権限の見直しを確かめました。三件とも承認します。';
  await speak(root, thirdQuote);
  await createApproval(root, togetherOptions(second.page, thirdQuote));
  assert.deepEqual(await statesOf(root, sessions), ['current', 'current', 'current']);
});

test('まとめて確かめる（入れない依頼）: 依頼そのものの要件の差・変更の記録の無い差・止める未決のある依頼と、元の承認の人が違う依頼は入れず、頁に理由と別に確かめる手を出す。入れられる依頼はまとめて確かめられる', async t => {
  const { root, sessions, permissionId } = await approved(t, 6, { actors: ['owner', 'owner', 'owner', 'other', 'owner', 'owner'] });
  await editPermissionRule(root, permissionId);
  // 3 件目: まとまりの文書そのものの差（その依頼の要求の文書の出どころを直す）。
  const requirementDir = join(root, REQUIREMENT_SET, '要求');
  const third = (await readdir(requirementDir)).find(name => name.startsWith(`${requirementOf(2)}-`));
  const thirdText = await readFile(join(requirementDir, third), 'utf8');
  assert.match(thirdText, /^出どころ: .+$/m, '材料の前提: 要求の文書に出どころがある');
  await writeFile(join(requirementDir, third), thirdText.replace(/^出どころ: (.+)$/m, '出どころ: $1（承認の後に直した）'));
  // 5 件目: 変更の記録の無い差（その要求に結ぶ決まりの行を、記録を書かずに足す）。
  await addRuleFor(root, 'BR-95', requirementOf(4));
  // 6 件目: 止める未決（その依頼を止める未決の行。変更の記録は書く）。
  const issues = join(root, REQUIREMENT_SET, '30-未決.md');
  await writeFile(issues, `${(await readFile(issues, 'utf8')).replace(/\n*$/, '\n')}| 箱の大きさ | ISS-96 | 止める（依頼06） | 戻せる | 依頼した人 | 作る前 | 箱が足りない | A: 大 B: 小 | 依頼した人 | A。いつもの箱 | 作る前 | ${requirementOf(5)} | 未決 |\n`);
  await writeChangeRecord(root, '0002-箱の未決', 'ISS-96');
  const plan = await requirementScopeTogetherPlan(root);
  assert.deepEqual(plan.members.map(member => member.session), sessions.slice(0, 2), '入れられる 2 件だけをまとめる');
  const excluded = Object.fromEntries(plan.excluded.map(entry => [entry.session, entry]));
  assert.deepEqual(Object.keys(excluded).sort(), sessions.slice(2).sort());
  assert.match(excluded[sessions[2]].detail, /まとまりの文書の行が変わっています/);
  assert.match(excluded[sessions[2]].reason, /この依頼そのものの要件が変わっています/);
  assert.match(excluded[sessions[2]].next, /intake approve/);
  assert.match(excluded[sessions[3]].reason, /元の承認をした人（other）が、この頁でまとめて確かめる依頼の人（owner）と違います/);
  assert.match(excluded[sessions[3]].next, new RegExp(`approval page --session ${sessions[3]} --gate requirement-scope --write`));
  assert.match(excluded[sessions[4]].detail, /変更の記録に触れた ID が書かれていない差があります（BR-95）/);
  assert.match(excluded[sessions[4]].reason, /変更の記録がまだ書かれていません/);
  assert.match(excluded[sessions[5]].detail, /承認を止める未決が 1 件あります（ISS-96）/);
  assert.match(excluded[sessions[5]].reason, /まだ決まっていない事が残っています/);
  // 頁に、入れない依頼と理由と別の手が出る。
  const html = renderScopeTogetherPageHtml(await buildScopeTogetherPage(root));
  assert.ok(html.includes('この頁でまとめて確かめない依頼（4 件）'));
  for (const session of sessions.slice(2)) assert.ok(html.includes(session), `頁に入れない依頼 ${session} がある`);
  for (const reason of ['この依頼そのものの要件が変わっています', '元の承認をした人（other）', '変更の記録がまだ書かれていません', 'まだ決まっていない事が残っています']) assert.ok(html.includes(reason), `頁に理由「${reason}」がある`);
  // 人に見せる表は「依頼」と「理由」だけ。くわしい理由と AI が打つ命令は、表に出さず折りたたみの中に置く。
  const table = html.slice(html.indexOf('<h2>この頁でまとめて確かめない依頼'), html.indexOf('<details><summary>AI 向けの控え'));
  assert.ok(table.includes('<thead><tr><th>依頼</th><th>理由</th></tr></thead>'));
  for (const word of ['くわしい理由</th>', 'node tools/harness.mjs', 'まとまりの文書の行が変わっています', 'intake approve']) assert.ok(!table.includes(word), `人に見せる表に「${word}」を出さない`);
  const fold = html.slice(html.indexOf('<details><summary>AI 向けの控え'), html.indexOf('<h2>この確かめの元になる記録'));
  assert.ok(fold.includes('まとまりの文書の行が変わっています') && fold.includes(`approval page --session ${sessions[3]} --gate requirement-scope --write`), 'くわしい理由と命令は折りたたみの中にある');
  // 点検の知らせのまとめも、頁に入れられる依頼だけを数える:元の承認の人が違う依頼（4 件目）と、変更の記録の無い差のある依頼（5 件目）は
  // まとめに入れず、今までどおり依頼ごとの行で出す。止める未決（6 件目）は知らせでは見ない（まとまりごとの点検が要るため。頁が理由つきで外す）。
  const findings = await approvalScopeFindings(root);
  assert.deepEqual(findings.together.sessions, [sessions[0], sessions[1], sessions[5]]);
  assert.match(findings.together.summary, /^承認済みの依頼 3 件/);
  const notice = requirementsStopMessage(findings.errors.filter(error => error.session !== sessions[2]), 2, { together: findings.together }).split('\n').filter(line => line.startsWith('- '));
  assert.equal(notice.length, 3, 'まとめた 1 行と、まとめに入らない依頼ごとの 2 行');
  assert.match(notice[0], /^- approval-scope-changed: 承認済みの依頼 3 件/);
  assert.match(notice[1], new RegExp(`作業記録 ${sessions[3]} `));
  assert.match(notice[2], new RegExp(`作業記録 ${sessions[4]} `));
  // 入れられる 2 件は、まとめて確かめられる。入れない 4 件には書かない。
  await confirmTogether(root, '二件を確かめました。まとめて承認します。');
  const confirmations = await allConfirmations(root, sessions);
  assert.deepEqual(sessions.map(session => confirmations[session].length), [1, 1, 0, 0, 0, 0]);
  assert.deepEqual(await statesOf(root, sessions), ['current', 'current', 'needs-review', 'needs-review', 'needs-review', 'needs-review']);
  // 元の承認の人ごとの分け方（純粋な関数）: 人数の多い組をまとめ、同じ数なら先の組。
  const split = splitByApprover([{ session: 'a', approver: 'x' }, { session: 'b', approver: 'y' }, { session: 'c', approver: 'y' }]);
  assert.deepEqual([split.approver, split.members.map(entry => entry.session), split.others.map(entry => entry.session)], ['y', ['b', 'c'], ['a']]);
  assert.equal(splitByApprover([{ session: 'a', approver: 'x' }, { session: 'b', approver: 'y' }]).approver, 'x');
});

test('まとめて確かめる（1 件だけ）: 要確認が 1 件だけなら、まとめる頁は作らず今までの 1 件の道を案内し、点検もまとめる道を案内しない。1 件の道は今までどおり通る', async t => {
  const { root, sessions, permissionId } = await approved(t, 1);
  await editPermissionRule(root, permissionId);
  const [session] = sessions;
  await assert.rejects(writeScopeTogetherPage(root), new RegExp(`まとめて確かめられる依頼が 1 件だけです（${session}）[\\s\\S]*approval page --session ${session} --gate requirement-scope --write`));
  assert.deepEqual(await pagesIn(root), [], 'まとめる頁を作らない');
  const findings = await approvalScopeFindings(root);
  assert.equal(findings.together, null);
  assert.equal(findings.errors.length, 1);
  assert.match(findings.errors[0].detail, new RegExp(`approval page --session ${session} --gate requirement-scope --write`));
  assert.doesNotMatch(findings.errors[0].detail, /--all/);
  const receipt = await confirmSingle(root, session, '確かめました。承認します。');
  assert.equal(receipt.sessionId, session);
  assert.equal((await approvalScopeStatus(root, session)).state, 'current');
  // ほかの関門には、まとめる旗は無い。
  await assert.rejects(createApproval(root, { session, gate: 'verdict-contract', all: true, via: 'chat', quote: 'x' }), /--all は、承認した範囲の確かめ（--gate requirement-scope）だけで使います/);
});

test('まとめて確かめる（途中で書けなくなった時）: 書けた受領証は有効のまま残り、残りが断りの文で分かる。残りは新しい頁と新しい言葉で確かめる。1 件目から書けなければ何も残さない', async t => {
  const { root, sessions, permissionId } = await approved(t, 3);
  await editPermissionRule(root, permissionId);
  const shown = await showTogether(root);
  const quote = '確かめました。まとめて承認します。';
  await speak(root, quote);
  const { writeJson } = await import('../tools/lib/shared.mjs');
  // 1 件目から書けない: 受領証も証拠のファイルも残さない。
  await assert.rejects(createRequirementScopeTogetherApproval(root, togetherOptions(shown.page, quote), { writeJson: async () => { throw new Error('合成の書き込みの失敗'); } }), /合成の書き込みの失敗/);
  assert.deepEqual(Object.values(await allConfirmations(root, sessions)).flat(), []);
  assert.deepEqual(await evidenceIn(root), []);
  // 2 件目で書けなくなる。
  let calls = 0;
  const failing = async (path, value) => { calls += 1; if (calls >= 2) throw new Error('合成の書き込みの失敗'); return writeJson(path, value); };
  await assert.rejects(createRequirementScopeTogetherApproval(root, togetherOptions(shown.page, quote), { writeJson: failing }),
    new RegExp(`途中で止まりました（合成の書き込みの失敗）。書けた 1 件（${sessions[0]}）の確かめは有効です。残り 2 件（${sessions[1]}、${sessions[2]}）は、まだ確かめていません。[\\s\\S]*--gate requirement-scope --all --write`));
  assert.deepEqual(await statesOf(root, sessions), ['current', 'needs-review', 'needs-review'], '書けた 1 件は有効、残りは要確認のまま');
  // 証拠のファイルは、書けなかった受領証も指す。書けたと読めない言い方（書く予定）で、実際にあるかの確かめ方を書く。
  const [partial] = await evidenceIn(root);
  const partialText = await readFile(join(root, 'work/evidence/approvals', partial), 'utf8');
  assert.match(partialText, /^## まとめて確かめる依頼（作業記録ごとの版と、書く予定の記録）$/m);
  assert.match(partialText, /これから書く予定の物です。途中で書けなくなった時は、一部しかありません。実際にあるかは work\/approvals\/ で確かめてください。/);
  const planned = [...partialText.matchAll(/^- (\S+)（.*、書く予定の受領証 (\S+)$/gm)].map(match => [match[1], match[2]]);
  assert.deepEqual(planned.map(([session]) => session), sessions, '一覧は 3 件とも（書けなかった 2 件も）指す');
  assert.deepEqual(await Promise.all(planned.map(([, path]) => readFile(join(root, path)).then(() => true, () => false))), [true, false, false], '一覧にあっても、書けなかった受領証は無い');
  assert.doesNotMatch(partialText, /確かめた依頼|書いた受領証/);
  // 残りは、同じ言葉では確かめられない（頁も言葉も新しくする）。
  const rest = await showTogether(root);
  assert.deepEqual(rest.page.members.map(member => member.session), sessions.slice(1));
  await assert.rejects(createApproval(root, togetherOptions(rest.page, quote)), /既に使いました。同じ発言で 2 度記録しません/);
  const again = '残りの二件を確かめました。承認します。';
  await speak(root, again);
  await createApproval(root, togetherOptions(rest.page, again));
  assert.deepEqual(await statesOf(root, sessions), ['current', 'current', 'current']);
});

test('まとめて確かめる（点検と会話の終わりの知らせ）: 同じ差を依頼の数だけ並べずに 1 つにまとめ、まとめる命令を案内する。点検の JSON の形と件数は変えない', async t => {
  const { root, sessions, permissionId } = await approved(t, 3);
  await editPermissionRule(root, permissionId);
  const findings = await approvalScopeFindings(root);
  assert.equal(findings.errors.length, 3, '失敗は今までどおり依頼ごと');
  assert.deepEqual(Object.keys(findings.errors[0]).sort(), ['added', 'changed', 'code', 'detail', 'document', 'id', 'line', 'needsReview', 'removed', 'session', 'unit', 'unrecorded'], '失敗の 1 件の形は変えない');
  assert.deepEqual(findings.together.sessions, sessions);
  assert.deepEqual(findings.together.ids, [permissionId]);
  assert.match(findings.together.line, /approval page --gate requirement-scope --all --write[\s\S]*approval create --gate requirement-scope --all --via chat/);
  // 会話の終わりの知らせ: 依頼の数だけ並べない。
  const message = requirementsStopMessage(findings.errors, 2, { together: findings.together });
  assert.equal(message.split('\n').filter(line => line.startsWith('- approval-scope-changed')).length, 1, 'まとめた 1 行だけ');
  assert.match(message, /点検に失敗が 3 件あります/);
  assert.match(message, new RegExp(`- approval-scope-changed: 承認済みの依頼 3 件（${sessions.join('、')}）が、承認の後の変更で要確認（変わった行: ${permissionId}）`));
  assert.match(message, TOGETHER_PAGE);
  // 案内が無ければ今までどおり（依頼ごとに 1 行）。
  const plain = requirementsStopMessage(findings.errors, 2);
  assert.equal(plain.split('\n').filter(line => line.startsWith('- approval-scope-changed')).length, 3);
  assert.doesNotMatch(plain, /--all/);
  // まとめに入らない失敗は、今までどおり並ぶ。
  const mixed = requirementsStopMessage([{ code: 'views-differ', document: '表示/x.md', detail: '表示が違う' }, ...findings.errors], 2, { together: findings.together });
  assert.deepEqual(mixed.split('\n').filter(line => line.startsWith('- ')).map(line => line.split(/[（:]/)[0]), ['- views-differ', '- approval-scope-changed']);
  // 本物の終わりの点検（worker）も同じ。
  const reason = await requirementsStopReason(root, { deadline: 60_000, notify: () => {} });
  assert.equal(String(reason).split('\n').filter(line => line.startsWith('- approval-scope-changed')).length, 1);
  assert.match(reason, TOGETHER_PAGE);
  // 点検の CLI: JSON は依頼ごとの 3 件のままで、まとめの欄を足さない。stderr に 1 つにまとめた行と命令が出る。
  const run = await withCli(root);
  const checked = run('requirements', 'check', '--tier', '2');
  assert.equal(checked.status, 1);
  const json = JSON.parse(checked.stdout);
  assert.deepEqual(Object.keys(json).sort(), ['approval', 'errors', 'notices'], '点検の JSON の一番上の欄は今までと同じ（まとめの欄を足さない）');
  assert.equal(json.errors.filter(entry => entry.code === 'approval-scope-changed').length, 3);
  assert.equal(checked.stderr.split('\n').filter(line => line.startsWith('要確認のまとめ: ')).length, 1);
  assert.match(checked.stderr, /要確認のまとめ: 承認済みの依頼 3 件/);
  assert.match(checked.stderr, TOGETHER_PAGE);
  // CLI の頁: 人に伝える文は、普段の言葉で、1 回の答えで何件ぶんかを言う。
  const paged = run('approval', 'page', '--gate', GATE, '--all', '--write');
  assert.equal(paged.status, 0, paged.stderr);
  const output = JSON.parse(paged.stdout);
  assert.deepEqual([output.requests, output.excluded, output.items, output.written], [sessions, [], 1, true]);
  assert.match(output.tell, /同じ変更が、承認済みの依頼 3 件に関わっています。1 枚にまとめたので、次のファイルをブラウザーで開いて確かめてください: .*requirement-scope-together-[a-f0-9]{16}\.html\n.*1 回の答えで、3 件ぶんをまとめて確かめたことになります。/);
  assert.doesNotMatch(output.tell, /受領証|作業記録|束|版/, '人に伝える文に内部の言葉を出さない');
  assert.match(output.next, /approval create --gate requirement-scope --all --via chat/);
  const mixedFlags = run('approval', 'page', '--gate', GATE, '--all', '--session', sessions[0]);
  assert.notEqual(mixedFlags.status, 0);
  assert.match(mixedFlags.stderr, /--all（要確認の依頼をまとめて確かめる）は、--session・--artifact・--ui-contract と一緒に指定できません/);
  // 案内の関数（純粋）: 1 件以下なら案内しない。
  assert.equal(scopeTogetherNotice([{ session: 'a', ids: ['NF-01'] }]), null);
  assert.equal(scopeTogetherNotice([]), null);
  // 元の承認の人が分かれる時は、頁が選ぶ組（人数の多い組。同じ数なら先の組）だけを数える。どの組も 1 件なら案内しない。
  const entry = (session, approver) => ({ session, approver, ids: ['NF-01'] });
  assert.equal(scopeTogetherNotice([entry('a', 'x'), entry('b', 'y')]), null, '人が違う 1 件ずつは、まとめない');
  assert.deepEqual(scopeTogetherNotice([entry('a', 'x'), entry('b', 'y'), entry('c', 'y')]).sessions, ['b', 'c']);
  const tied = [entry('a', 'x'), entry('b', 'y'), entry('c', 'y'), entry('d', 'x')];
  assert.deepEqual(scopeTogetherNotice(tied).sessions, splitByApprover(tied).members.map(member => member.session), '同じ数の時も、頁と同じ組');
  assert.deepEqual(scopeTogetherNotice(tied).sessions, ['a', 'd']);
  assert.match(scopeTogetherNotice(tied).summary, /^承認済みの依頼 2 件（a、d）/);

  // CLI の引数からの通し: 頁（上の CLI で作った物）→ 人の発言 → 記録 → 点検で要確認が消える。
  const item = scopeItemId(permissionId);
  const create = (quote, ...checks) => run('approval', 'create', '--gate', GATE, '--all', '--via', 'chat', '--quote', quote, ...checks.flatMap(check => ['--check', check]));
  // 頁を作る前の時刻の発言では書かない。
  const early = '頁を見る前に言った言葉です。承認します。';
  await speak(root, early);
  const tooEarly = create(early, `${item}=ok`);
  assert.notEqual(tooEarly.status, 0);
  assert.match(tooEarly.stderr, /頁を見る前の言葉では承認しません/);
  // 頁を作った後の人の発言。
  const cliQuote = '頁を開いて確かめました。3 件ともこの内容で承認します。';
  await appendFile(chatTranscriptPath(root), `${JSON.stringify(claudeHuman(cliQuote, { timestamp: new Date(Date.now() + 2000).toISOString() }))}\n`);
  await writeConversationPointer(root, chatTranscriptPath(root), { provider: 'claude' });
  const unanswered = create(cliQuote);
  assert.notEqual(unanswered.status, 0);
  assert.match(unanswered.stderr, new RegExp(`答えの無い項目 ${item}`));
  const withSession = run('approval', 'create', '--gate', GATE, '--all', '--session', sessions[0], '--via', 'chat', '--quote', cliQuote, '--check', `${item}=ok`);
  assert.notEqual(withSession.status, 0);
  assert.match(withSession.stderr, /--all.*--session.*一緒に指定できません/);
  assert.deepEqual(Object.values(await allConfirmations(root, sessions)).flat(), [], 'ここまで受領証を書いていない');
  const created = create(cliQuote, `${item}=ok`);
  assert.equal(created.status, 0, created.stderr);
  const written = created.stdout.split(/\r?\n/).filter(Boolean);
  assert.equal(written.length, 3, '書いた受領証の場所を 3 行で出す');
  for (const [index, session] of sessions.entries()) {
    const [name, ...rest] = await confirmationsOf(root, session);
    assert.deepEqual(rest, []);
    assert.ok(written[index].replaceAll('\\', '/').endsWith(`work/approvals/${session}/${name}`));
    const stored = await readJson(join(root, 'work/approvals', session, name));
    assert.deepEqual([stored.pageVersion, stored.route.quote, stored.checks], [output.version, cliQuote, [{ id: item, answer: 'ok' }]]);
  }
  assert.deepEqual(await statesOf(root, sessions), ['current', 'current', 'current']);
  // 点検: 要確認が消え、まとめの行も出ない。
  const rechecked = run('requirements', 'check', '--tier', '2');
  assert.deepEqual(JSON.parse(rechecked.stdout).errors.filter(error => error.code === 'approval-scope-changed'), []);
  assert.doesNotMatch(rechecked.stderr, /要確認のまとめ/);
  assert.equal((await approvalScopeFindings(root)).together, null);
  // 同じ発言で、もう一度は記録できない（確かめる物が無い）。
  const again = create(cliQuote, `${item}=ok`);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /要確認になっている依頼がありません/);
});

test('まとめて確かめる（件数）: 承認済みの依頼 10 件でも、頁は 1 枚・人の返事は 1 回で、10 件とも有効に戻る', async t => {
  const { root, sessions, permissionId } = await approved(t, 10);
  await editPermissionRule(root, permissionId);
  assert.equal((await approvalScopeFindings(root)).errors.length, 10, '材料の前提: 10 件とも要確認');
  const { shown, result } = await confirmTogether(root, '確かめました。10 件ともまとめて承認します。');
  assert.equal(shown.page.items.length, 1, '確かめる項目は共通の差の 1 つ');
  assert.equal((await pagesIn(root)).length, 1, '頁は 1 枚');
  assert.equal(result.receipts.length, 10);
  assert.equal(new Set(result.receipts.map(receipt => receipt.route.entryId)).size, 1, '人の返事は 1 回');
  assert.deepEqual(await statesOf(root, sessions), sessions.map(() => 'current'));
});
