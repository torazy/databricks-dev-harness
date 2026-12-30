// 道具が展開した組の印の守り: 印は 2 か所（依頼の記録と、取り込みの記録の expandedBy）にあり、片方だけの時は失敗（承認も止める）。
// 依頼した人の知っている名前は、依頼の記録の欄でなく、骨子の合意の受領証から組み直す。人が書いた文の行き先を求めるかは、節の形から出す。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as checks from '../tools/lib/requirements-checks.mjs';
import * as views from '../tools/lib/requirements-views.mjs';
import { briefReceiptPath, briefVersion } from '../tools/lib/intake-brief.mjs';
import { parseRequirementSet } from '../tools/lib/requirements-model.mjs';
import { baseFiles, importSection, issueRow, sourcesOf, withSections } from './helpers/requirements-answer-set.mjs';

const CODE = 'heavy-provenance-mismatch';
const RECORD = '取り込みの記録.json';
async function project(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'harness-provenance-marks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'docs', 'product', 'requirements');
  await mkdir(dir, { recursive: true });
  const put = async (path, value) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value), 'utf8'); };
  return { root, dir, put, intake: (name, value) => put(`docs/product/intake/${name}/intake.json`, value), record: value => put(`docs/product/requirements/${RECORD}`, value) };
}
const files = baseFiles({ issues: [issueRow({ id: 'ISS-01', title: '誰が承認しますか', answerer: '経理課長' })] });
const errorsOf = text => { const sources = sourcesOf(files); return checks.checkAnswerImports({ files: sources, model: parseRequirementSet(sources), recordText: text }).errors.filter(error => error.code === CODE); };

test('展開の印は 2 か所にある。両方にあれば失敗は無く、片方だけの時は、印のある組のまま点検が失敗し、どちらを戻すかを言う。失敗は承認も止める', async t => {
  const { dir, intake, record } = await project(t);
  // どちらにも無い: 今までどおり（中身のまま）。
  await intake('a', { id: 'INT-1' });
  const raw = '{"schemaVersion":1,"sections":[]}\n';
  await record(raw);
  assert.equal(await views.readAnswerImportRecordText(dir), raw);
  // 両方にある。
  await intake('a', { id: 'INT-1', heavyProvenance: true });
  await views.writeExpandMark(join(dir, RECORD), 'INT-1');
  assert.deepEqual(JSON.parse(await readFile(join(dir, RECORD), 'utf8')), { schemaVersion: 1, sections: [], expandedBy: ['INT-1'] });
  const both = await views.readAnswerImportRecordText(dir);
  assert.equal(JSON.parse(both).heavyProvenance, true);
  assert.equal('provenanceMismatch' in JSON.parse(both), false);
  assert.deepEqual(errorsOf(both), []);
  // 依頼の記録の印だけを消す。
  await intake('a', { id: 'INT-1' });
  const noIntake = await views.readAnswerImportRecordText(dir);
  assert.equal(JSON.parse(noIntake).heavyProvenance, true, '片方を消しても、印の無い組には戻らない');
  assert.match(errorsOf(noIntake).map(error => error.detail).join('\n'), /依頼 INT-1 .*依頼の記録（intake.json の heavyProvenance）に印が無い/);
  // 取り込みの記録の印だけを消す（ファイルごと消した時も）。
  await intake('a', { id: 'INT-1', heavyProvenance: true });
  for (const text of [raw, null]) {
    if (text === null) await rm(join(dir, RECORD)); else await record(text);
    const noRecord = await views.readAnswerImportRecordText(dir);
    assert.equal(JSON.parse(noRecord).heavyProvenance, true);
    assert.match(errorsOf(noRecord).map(error => error.detail).join('\n'), /取り込みの記録の expandedBy に無い.*expandedBy に "INT-1" を戻す/);
  }
  // 記録の中に手で書いた provenanceMismatch は使わない（道具が毎回数え直す）。
  await record({ schemaVersion: 1, sections: [], expandedBy: ['INT-1'], provenanceMismatch: [{ intake: 'X', missing: 'record' }] });
  assert.deepEqual(errorsOf(await views.readAnswerImportRecordText(dir)), []);
  assert.ok(checks.APPROVAL_STOPPING_CHECK_CODES.includes(CODE) && views.SET_CHECK_ERROR_CODES.includes(CODE));
  // 承認の 1 枚に、止めの理由として出る。
  await record(raw);
  const sheet = views.renderRequirementViews(sourcesOf(files), { tier: 2, answerImportRecord: await views.readAnswerImportRecordText(dir) }).get('承認の1枚-訂正.md');
  assert.match(sheet, /^まだ承認できません。$/m);
  assert.match(sheet, /承認の前に直す事: 依頼 INT-1 の記録/);
});

test('依頼した人の知っている名前は、依頼の記録の欄でなく、骨子の合意の受領証の「誰に確かめるか」から組み直す。取り消された受領証・受領証の無い依頼の分は数えない', async t => {
  const { root, dir, put, intake } = await project(t);
  const manifest = (id, sessionId, extra = {}) => ({ id, sessionId, title: '売上の訂正', summary: '売上の訂正のアプリ', brief: {}, heavyProvenance: true, ...extra });
  const receipt = (value, askTo, decision = 'approved') => ({ schemaVersion: 1, gate: 'brief', decision, sessionId: value.sessionId, intakeId: value.id, briefVersion: briefVersion(value), route: { via: 'chat' },
    briefSheet: { askTo } });
  const a = manifest('INT-1', '20261230-000001-a', { knownAnswerers: ['記録に手で足した人'] });
  await intake('a', a);
  await views.writeExpandMark(join(dir, RECORD), 'INT-1');
  assert.deepEqual(JSON.parse(await views.readAnswerImportRecordText(dir)).knownAnswerers, [], '受領証が無ければ、依頼の記録の欄の名前は数えない');
  await put(briefReceiptPath(a.sessionId), receipt(a, [{ who: '依頼した人', kind: 'requester' }, { who: '経理課長', kind: 'named' }, { who: '情報システムの田中さん', kind: 'other' }, { who: '依頼した人', kind: 'unknown' }]));
  assert.deepEqual(JSON.parse(await views.readAnswerImportRecordText(dir)).knownAnswerers, ['経理課長', '情報システムの田中さん']);
  // 取り込みの記録に手で書いた knownAnswerers も使わない。
  await put(`docs/product/requirements/${RECORD}`, { schemaVersion: 1, sections: [], expandedBy: ['INT-1'], knownAnswerers: ['記録に手で足した人'] });
  assert.deepEqual(JSON.parse(await views.readAnswerImportRecordText(dir)).knownAnswerers, ['経理課長', '情報システムの田中さん']);
  // 2 件目の依頼（印は無い）の受領証の名前も合わせる。取り消された受領証の名前は数えない。
  const b = manifest('INT-2', '20261230-000002-b', { heavyProvenance: undefined });
  await intake('b', b);
  await put(briefReceiptPath(b.sessionId), receipt(b, [{ who: '倉庫の鈴木さん', kind: 'other' }]));
  assert.deepEqual(JSON.parse(await views.readAnswerImportRecordText(dir)).knownAnswerers, ['経理課長', '情報システムの田中さん', '倉庫の鈴木さん']);
  await put(briefReceiptPath(b.sessionId), { ...receipt(b, [{ who: '倉庫の鈴木さん', kind: 'other' }], 'revoked'), revokedAt: '2026-12-30T00:00:00.000Z' });
  assert.deepEqual(JSON.parse(await views.readAnswerImportRecordText(dir)).knownAnswerers, ['経理課長', '情報システムの田中さん']);
  assert.ok(root);
});

test('人が書いた文の行き先を求めるかは、節の形（取り込みが節の頭に書く 1 文。節の sha256 が守る）から出す。取り込みの記録の linkRequired を消しても、求める事は変わらない', () => {
  const plain = importSection('経理課長', 'aaaaaaaaaaaa', [['誰が承認しますか', 'ISS-01', 'A: はい', 'A']]);
  const noted = plain.replace('）\n\n', `）\n\n${checks.WORDS_LINK_NOTE}\n\n`);
  assert.notEqual(noted, plain, '材料の確かめ: 節の頭に文を足した');
  for (const [section, expected] of [[plain, undefined], [noted, true]]) {
    const set = withSections(files, [section]);
    const sources = sourcesOf(set);
    const [found] = checks.answerImportSections(set['01-回答の記録.md']);
    const recordText = JSON.stringify({ schemaVersion: 1, sections: [{ document: '01-回答の記録.md', heading: found.heading, exportSha: 'aaaaaaaaaaaa', version: '0123456789ab', answerer: '経理課長', route: 'screen（file の控え）', sectionSha256: found.sha256 }] });
    const result = checks.checkAnswerImports({ files: sources, model: parseRequirementSet(sources), recordText });
    assert.deepEqual(result.errors.filter(error => error.code.startsWith('answer-import')), []);
    assert.equal(result.verified[0].linkRequired, expected);
  }
});

test('印がどちらにも無くても、新しい版の形の受領証（誰に確かめるかを持つ）があり、その依頼の展開が「全体に関わること」の文書を作っていれば、印のある組として失敗にする。合意だけで展開がまだの依頼・前の版の受領証・文書を作っていない依頼（2 件目から）では何も言わない', async t => {
  const { dir, put, intake } = await project(t);
  const OVERALL = 'docs/product/requirements/02-全体に関わること.md';
  const base = { id: 'INT-1', sessionId: '20261230-000001-a', title: '売上の訂正', summary: '売上の訂正のアプリ' };
  const receipt = (value, sheet) => ({ schemaVersion: 1, gate: 'brief', decision: 'approved', sessionId: value.sessionId, intakeId: value.id, briefVersion: briefVersion(value), route: { via: 'chat' }, briefSheet: sheet });
  const read = async value => { await intake('a', value); return views.readAnswerImportRecordText(dir); };
  const withAsk = { askTo: [{ who: '経理課長', kind: 'named' }] };
  // 合意しただけ（展開がまだ）。
  const agreed = { ...base, brief: {} };
  await put(briefReceiptPath(base.sessionId), receipt(agreed, withAsk));
  assert.equal(await read(agreed), null);
  // 展開が済み、全体に関わることの文書を作った。
  const expanded = { ...base, brief: { expandedAt: '2026-12-30T00:00:00.000Z' }, createdDocuments: [OVERALL] };
  await put(briefReceiptPath(base.sessionId), receipt(expanded, withAsk));
  const marked = JSON.parse(await read(expanded));
  assert.equal(marked.heavyProvenance, true);
  assert.deepEqual(marked.provenanceMismatch, [{ intake: 'INT-1', missing: 'both' }]);
  assert.match(errorsOf(JSON.stringify(marked)).map(error => error.detail).join('\n'), /依頼 INT-1 .*展開の印が、依頼の記録にも、取り込みの記録の expandedBy にも無い/);
  // 2 件目からの依頼（全体に関わることの文書は前からある）。
  assert.equal(await read({ ...expanded, createdDocuments: ['docs/product/requirements/10-訂正.md'] }), null);
  // 前の版の受領証（誰に確かめるかが無い）。
  await put(briefReceiptPath(base.sessionId), receipt(expanded, {}));
  assert.equal(await read(expanded), null);
});
