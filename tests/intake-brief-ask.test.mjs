// 骨子の 1 枚の「誰に確かめるか」（4 つの事ごとに、答える人を人が選ぶ）の試験。
// 一時の案件で行う。会話の記録は合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { createApproval } from '../tools/lib/approval.mjs';
import { writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { BRIEF_GATE, briefVersion } from '../tools/lib/intake-brief.mjs';
import { normalizeOutline } from '../tools/lib/intake-brief-outline.mjs';
import { BRIEF_REPLY_AGREE, judgeBriefReply, looksLikeBriefReply, parseBriefReply } from '../tools/lib/intake-brief-reply.mjs';
import { expandIntake, writeBoardDecision } from '../tools/lib/intake.mjs';
import { validateSchema } from '../tools/lib/schema.mjs';
import { appendHumanTurn, BRIEF_SHOWN_AT, chatTranscriptPath, createBriefIntake } from './helpers/intake-human.mjs';
import { answerSheet, recordOutline, recordSampleBrief, SAMPLE_OUTLINE, SAMPLE_REQUEST, SAMPLE_WORDS, sheetDom } from './helpers/intake-brief-sample.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const temporaryBase = await realpath(tmpdir());
const approvalSchema = JSON.parse(await readFile(new URL('../harness/schemas/approval.schema.json', import.meta.url), 'utf8'));
const TOPICS = ['W-01 細かい業務の決まり', 'W-02 記録を何年残すかと、守る社内の決まり', 'W-03 データの中身と、アプリを動かす場所', 'W-04 費用と、外に出してはいけない情報'];
const YOU = '依頼した人（あなた）', OTHER = 'ほかの人（名前を書く）', UNKNOWN = '分からない';
// 見本の会話に出る人（情報システムの田中さん・営業企画の佐藤さん）を、AI が仮に割り当てた整理した骨子。
const ASK_TO = Object.freeze({ people: ['情報システムの田中さん', '営業企画の佐藤さん'], assign: { rules: '営業企画の佐藤さん', data: '情報システムの田中さん' } });
const OUTLINE_ASK = Object.freeze({ ...SAMPLE_OUTLINE, askTo: ASK_TO });

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-brief-ask-'));
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-brief-ask-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: SAMPLE_REQUEST.title }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
async function sampleIntake(t, outline = SAMPLE_OUTLINE) {
  const root = await project(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  await recordSampleBrief(root, created, { outline });
  return { root, created, options: { session: created.sessionId, gate: BRIEF_GATE } };
}
async function shownSheet(root, options) {
  const written = await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  const html = await readFile(join(root, written.path), 'utf8');
  return { written, html, dom: sheetDom(html) };
}
const paste = (root, text) => appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。頁で選んで、答えをまとめて、会話に貼ってください。', quote: text });
const fromReply = (root, options) => createApproval(root, { ...options, via: 'chat', from_reply: true });
const manifestOf = async (root, id) => JSON.parse(await readFile(join(root, 'docs/product/intake', id, 'intake.json'), 'utf8'));
const lastLog = () => JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
const askBlocks = dom => dom.blocks.filter(block => block.name.startsWith('W-'));

test('整理した骨子の askTo: 形を確かめて正規の形にする。名前は 4 つまでで、割り当ては 4 つの事（rules・records・data・cost）に、people の名前だけを書ける', () => {
  const ok = normalizeOutline({ ...SAMPLE_OUTLINE, askTo: { people: [' 情報システムの田中さん ', '経理課長'], assign: { data: '情報システムの田中さん', cost: '経理課長' } } });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.outline.askTo, { people: ['情報システムの田中さん', '経理課長'], assign: { data: '情報システムの田中さん', cost: '経理課長' } });
  // 名前も割り当ても無い askTo は、欄ごと落とす（前の版の骨子と同じ形になる）。
  assert.equal('askTo' in normalizeOutline({ ...SAMPLE_OUTLINE, askTo: { people: [] } }).outline, false);
  const bad = (askTo, pattern) => assert.match(normalizeOutline({ ...SAMPLE_OUTLINE, askTo }).problems.join('\n'), pattern);
  bad({ people: ['a', 'b', 'c', 'd', 'e'] }, /askTo\.people[^\n]*4 件まで/);
  bad({ people: ['経理課長'], assign: { money: '経理課長' } }, /askTo\.assign: 知らない欄「money」/);
  bad({ people: ['経理課長'], assign: { cost: '経理部長' } }, /askTo\.assign\.cost[^\n]*people に書いた名前/);
  bad({ people: ['経理課長', '経理課長'] }, /askTo\.people[^\n]*同じ名前/);
  bad({ people: [YOU] }, /askTo\.people\[0\][^\n]*頁が出す選択肢と同じ文/);
  bad({ people: ['経理｜課長'] }, /askTo\.people\[0\][^\n]*全角の縦棒/);
});

test('整理した骨子の askTo の名前は、台帳の人の言葉か資料の行に字面で出る物だけを記録できる（AI が作った名前を断る）。版には askTo が入る', async t => {
  const { root, created } = await sampleIntake(t);
  const before = await manifestOf(root, created.id);
  await assert.rejects(recordOutline(root, created.id, { ...SAMPLE_OUTLINE, askTo: { people: ['経理課長'], assign: { cost: '経理課長' } } }),
    /intake brief outline を記録できません[\s\S]*台帳は変えていません[\s\S]*askTo\.people の「経理課長」は、台帳の人の言葉にも資料の行にも出ていません/);
  assert.deepEqual((await manifestOf(root, created.id)).brief.outline, before.brief.outline);
  await recordOutline(root, created.id, OUTLINE_ASK);
  const after = await manifestOf(root, created.id);
  assert.deepEqual(after.brief.outline.askTo, ASK_TO);
  assert.notEqual(briefVersion(after), briefVersion(before));
  // 割り当てだけを変えても、版が変わる（人が見た仮の割り当てと違う物に、前の答えを当てない）。
  assert.notEqual(briefVersion({ ...after, brief: { ...after.brief, outline: { ...after.brief.outline, askTo: { ...ASK_TO, assign: { rules: '営業企画の佐藤さん' } } } } }), briefVersion(after));
});

test('頁: askTo の無い骨子でも「誰に確かめるか」の 4 行が出て、4 つとも「依頼した人（あなた）」が先に選ばれている。答えの文に 4 行が入り、そのまま合意になる', async t => {
  const { root, options } = await sampleIntake(t);
  const { written, html, dom } = await shownSheet(root, options);
  assert.deepEqual(askBlocks(dom).map(block => [block.name, block.choice, block.values, block.preset]), TOPICS.map(name => [name, true, [YOU, OTHER, UNKNOWN], YOU]));
  assert.ok(html.includes('<h2>誰に確かめるか</h2>'));
  assert.ok(html.includes('次の事は、あなたに確かめます。ほかの人に聞く方がよい事だけ変えてください。'));
  assert.equal(html.includes('下の人に確かめます'), false);
  // 頁に項目の ID を見せない（ID は答えの文にだけ入る）。
  assert.equal(/>[^<]*W-0[1-4][^<]*</.test(html), false);
  assert.deepEqual(written.page.items.filter(item => item.id.startsWith('W-')).map(item => [item.id, item.kind, item.choices.map(choice => choice.label)]),
    ['W-01', 'W-02', 'W-03', 'W-04'].map(id => [id, 'choice', [YOU, OTHER, UNKNOWN]]));
  const built = answerSheet(dom, { keep: true });
  for (const name of TOPICS) assert.ok(built.text.includes(` ｜ ${name}: ${YOU}`), name);
  assert.ok(built.text.endsWith(BRIEF_REPLY_AGREE));
  assert.equal(looksLikeBriefReply(`${TOPICS[0]}: （未回答）`), true);
  const reply = parseBriefReply(built.text, written.page.items);
  assert.deepEqual(reply.problems, []);
  assert.equal(judgeBriefReply(reply, written.page.items).agreed, true);
});

test('頁: askTo のある骨子では、出た名前が選択肢に並び、AI の仮の割り当てが先に選ばれている。「ほかの人」は名前を書くまで未回答で、「分からない」は合意を止めない', async t => {
  const { root, options } = await sampleIntake(t, OUTLINE_ASK);
  const { written, html, dom } = await shownSheet(root, options);
  const all = [YOU, ...ASK_TO.people, OTHER, UNKNOWN];
  assert.deepEqual(askBlocks(dom).map(block => [block.values, block.preset]), [[all, '営業企画の佐藤さん'], [all, YOU], [all, '情報システムの田中さん'], [all, YOU]]);
  assert.ok(html.includes('次の事は、下の人に確かめます。違う所だけ変えてください。'));
  // 「ほかの人（名前を書く）」を選んで名前が空: 未回答として知らせ、合意の行を付けない。道具の判定も未回答。
  const nameless = answerSheet(dom, { keep: true, choices: { 'W-02': all.indexOf(OTHER) } });
  assert.match(nameless.state, /^未回答: W-02 記録を何年残すかと、守る社内の決まり/);
  assert.equal(nameless.text.includes(BRIEF_REPLY_AGREE), false);
  // 答えの文には、なぜ合意の文が付かないかが分かるように「（名前が未記入）」と出る。
  assert.ok(nameless.text.includes(` ｜ W-02 記録を何年残すかと、守る社内の決まり: ${OTHER} / （名前が未記入） ｜ `), nameless.text);
  // 頁の 4 行に、観点の名前（括弧の中）は出さない。
  assert.equal(/監査・法規|保持と削除|配備先と実行の権限|機密と出力/.test(html.slice(html.indexOf('<h2>誰に確かめるか</h2>'), html.indexOf('<h2>まだ決まっていないこと'))), false);
  assert.deepEqual(judgeBriefReply(parseBriefReply(nameless.text, written.page.items), written.page.items).unanswered, ['W-02']);
  // 名前を書けば答えになる。「分からない」も答えで、合意を止めない。
  const named = answerSheet(dom, { keep: true, choices: { 'W-02': all.indexOf(OTHER), 'W-04': all.indexOf(UNKNOWN) }, notes: { 'W-02': '総務の山田さん' } });
  assert.ok(named.text.includes(` ｜ W-02 記録を何年残すかと、守る社内の決まり: ${OTHER} / 総務の山田さん ｜ `));
  assert.ok(named.text.includes(` ｜ W-04 費用と、外に出してはいけない情報: ${UNKNOWN} ｜ `));
  assert.ok(named.text.endsWith(BRIEF_REPLY_AGREE));
  assert.equal(judgeBriefReply(parseBriefReply(named.text, written.page.items), written.page.items).agreed, true);
});

test('貼られた答えの合意: 選んだ人が受領証に「人が選んだ」として残る（仮の割り当てのまま・変えた人・ほかの人の名前・分からない）', async t => {
  const { root, created, options } = await sampleIntake(t, OUTLINE_ASK);
  const { dom } = await shownSheet(root, options);
  const all = [YOU, ...ASK_TO.people, OTHER, UNKNOWN];
  await paste(root, answerSheet(dom, { keep: true, choices: { 'W-02': all.indexOf(OTHER), 'W-03': all.indexOf(YOU), 'W-04': all.indexOf(UNKNOWN) }, notes: { 'W-02': '総務の山田さん' } }).text);
  const receipt = await fromReply(root, options);
  assert.deepEqual(validateSchema(approvalSchema, receipt), []);
  assert.deepEqual(receipt.briefSheet.askTo, [
    { id: 'W-01', topic: '細かい業務の決まり', who: '営業企画の佐藤さん', kind: 'named', chosen: '人が選んだ' },
    { id: 'W-02', topic: '記録を何年残すかと、守る社内の決まり', who: '総務の山田さん', kind: 'other', chosen: '人が選んだ' },
    { id: 'W-03', topic: 'データの中身と、アプリを動かす場所', who: '依頼した人', kind: 'requester', chosen: '人が選んだ' },
    { id: 'W-04', topic: '費用と、外に出してはいけない情報', who: '依頼した人', kind: 'unknown', chosen: '人が選んだ' }]);
  assert.equal((await manifestOf(root, created.id)).brief.confirmed.version, receipt.briefVersion);
});

test('会話の言葉の道（--check）: askTo の無い骨子では 4 つを省けて、省いた物は「依頼した人」（道具の既定）として残る。AI の仮の割り当てがある骨子では省けず、頁で答えてもらうように断る', async t => {
  const quote = '全部合っています。この骨子で合意します。';
  {
    const { root, options } = await sampleIntake(t);
    const { written } = await shownSheet(root, options);
    await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote });
    const checks = written.page.items.filter(item => !item.id.startsWith('W-')).map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`);
    const receipt = await createApproval(root, { ...options, via: 'chat', quote, check: [...checks, 'W-03=1'] });
    assert.deepEqual(validateSchema(approvalSchema, receipt), []);
    assert.deepEqual(receipt.checks.map(check => check.id).filter(id => id.startsWith('W-')), ['W-03']);
    assert.deepEqual(receipt.briefSheet.askTo.map(entry => [entry.id, entry.who, entry.kind, entry.chosen]), [
      ['W-01', '依頼した人', 'requester', '道具の既定（答えを省いた）'], ['W-02', '依頼した人', 'requester', '道具の既定（答えを省いた）'],
      ['W-03', '依頼した人', 'requester', '人が選んだ'], ['W-04', '依頼した人', 'requester', '道具の既定（答えを省いた）']]);
  }
  {
    const { root, options } = await sampleIntake(t, OUTLINE_ASK);
    const { written } = await shownSheet(root, options);
    await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote });
    const checks = written.page.items.filter(item => !item.id.startsWith('W-')).map(item => `${item.id}=${item.kind === 'choice' ? '1' : 'ok'}`);
    await assert.rejects(createApproval(root, { ...options, via: 'chat', quote, check: checks }),
      /誰に確かめるか（W-01・W-02・W-03・W-04）の答えがありません。この骨子には、AI が仮に割り当てた人がいるので、省けません[\s\S]*骨子の 1 枚（HTML の頁）で答えてもらい/);
  }
});

test('展開: 選んだ人が、答える人の表（役割の文と、主に読むまとまり）・重い観点の行と未決の「答える人」に入る。「分からない」は依頼した人のまま', async t => {
  const { root, created, options } = await sampleIntake(t, OUTLINE_ASK);
  const { dom } = await shownSheet(root, options);
  const all = [YOU, ...ASK_TO.people, OTHER, UNKNOWN];
  await paste(root, answerSheet(dom, { keep: true, choices: { 'W-02': all.indexOf(OTHER), 'W-04': all.indexOf(UNKNOWN) }, notes: { 'W-02': '総務の山田さん' } }).text);
  await fromReply(root, options);
  await expandIntake(root, { id: created.id });
  const read = name => readFile(join(root, 'docs/product/requirements', name), 'utf8');
  const product = await read('00-目的と範囲.md');
  const table = product.slice(product.indexOf('## 答える人'), product.indexOf('## 範囲'));
  assert.ok(table.includes('| 呼び名 | 答える範囲 | 答え方 | 主に読むまとまり |\n|---|---|---|---|\n| 依頼した人 |'), table);
  assert.match(table, new RegExp(`\\| 営業企画の佐藤さん \\| 細かい業務の決まり（骨子の合意で、依頼した人が「この人に確かめる」と選んだ） \\| 回答の画面 \\| ${SAMPLE_REQUEST.title} \\|`));
  // 依頼した人の行からは、ほかの人に渡した分（監査・法規、保持と削除、配備先と実行の権限）を外す。「分からない」とした費用と、外に出してはいけない情報は残る。
  assert.ok(table.includes('| 依頼した人 | 依頼の目的・範囲と、非機能の重い観点（権限・機密と出力・費用） | 回答の画面 | — |'), table);
  assert.match(table, /\| 総務の山田さん \| 記録を何年残すかと、守る社内の決まり（監査・法規、保持と削除）（骨子の合意で、依頼した人が「この人に確かめる」と選んだ） \| 回答の画面 \| — \|/);
  assert.match(table, /\| 情報システムの田中さん \| データの中身と、アプリを動かす場所（データの中身、配備先と実行の権限）（骨子の合意で、依頼した人が「この人に確かめる」と選んだ） \| 回答の画面 \| — \|/);
  // 重い観点の行（02）と、その未決（30）の「答える人」。権限と、「分からない」とした費用と、外に出してはいけない情報は、依頼した人のまま。
  const rows = text => text.split('\n').filter(line => line.startsWith('|')).map(line => line.split('|').map(part => part.trim()));
  const aspect = Object.fromEntries(rows(await read('02-全体に関わること.md')).filter(cells => /^NF-\d+$/.test(cells[2] ?? '')).map(cells => [cells[3], cells[5]]));
  assert.deepEqual([aspect['監査・法規'], aspect['保持と削除'], aspect['配備先と実行の権限'], aspect['費用'], aspect['機密と出力'], aspect['権限']],
    ['総務の山田さん', '総務の山田さん', '情報システムの田中さん', '依頼した人', '依頼した人', '依頼した人']);
  const issues = rows(await read('30-未決.md')).filter(cells => /^ISS-\d+$/.test(cells[2] ?? ''));
  const answerer = mark => issues.filter(cells => cells[1].startsWith(`非機能の観点「${mark}」`)).map(cells => cells[5]);
  assert.deepEqual([answerer('監査・法規'), answerer('保持と削除'), answerer('配備先と実行の権限'), answerer('費用')], [['総務の山田さん'], ['総務の山田さん'], ['情報システムの田中さん'], ['依頼した人']]);
  assert.equal(lastLog().id, created.id);
});

test('board の道も会話の道と同じ: 前の版の board が出した、誰に確かめるかの答えの無い受領は、仮の割り当ての無い骨子ではそのまま通り「道具の既定」と残る。仮の割り当てがある骨子では断る', async t => {
  const evidence = 'work/evidence/board-brief.md';
  {
    const { root, created, options } = await sampleIntake(t);
    await writeFile(join(root, evidence), '# board\n');
    const { written } = await shownSheet(root, options);
    const checks = written.page.items.filter(item => !item.id.startsWith('W-')).map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' }));
    const pressed = await writeBoardDecision(root, { gate: BRIEF_GATE, session: created.sessionId, pageVersion: written.page.version, checks });
    const receipt = await createApproval(root, { ...options, via: 'board', board_receipt: pressed, evidence, actor: '営業部長' });
    assert.deepEqual(validateSchema(approvalSchema, receipt), []);
    assert.deepEqual(receipt.briefSheet.askTo.map(entry => [entry.who, entry.chosen]), TOPICS.map(() => ['依頼した人', '道具の既定（答えを省いた）']));
  }
  {
    const { root, created, options } = await sampleIntake(t, OUTLINE_ASK);
    await writeFile(join(root, evidence), '# board\n');
    const { written } = await shownSheet(root, options);
    const checks = written.page.items.filter(item => !item.id.startsWith('W-')).map(item => ({ id: item.id, answer: item.kind === 'choice' ? '1' : 'ok' }));
    const pressed = await writeBoardDecision(root, { gate: BRIEF_GATE, session: created.sessionId, pageVersion: written.page.version, checks });
    await assert.rejects(createApproval(root, { ...options, via: 'board', board_receipt: pressed, evidence, actor: '営業部長' }), /誰に確かめるか（W-01・W-02・W-03・W-04）の答えがありません。この骨子には、AI が仮に割り当てた人がいるので、省けません/);
  }
});

test('展開: 目的と範囲の文書が前からある時（2 件目からの依頼）は、選ばれた人を黙って落とさず、答える人の表に足す人（名前と確かめる事）と次にする事を出力に出す（道具は書き換えない）', async t => {
  const { root, created, options } = await sampleIntake(t, OUTLINE_ASK);
  // 前からある目的と範囲の文書（1 件目の依頼が作った物の代わり）。
  const productPath = join(root, 'docs/product/requirements/00-目的と範囲.md');
  await mkdir(join(root, 'docs/product/requirements'), { recursive: true });
  const kept = (await readFile(join(repository, 'harness/templates/requirements-v3/product.md'), 'utf8')).replaceAll('{{product}}', '前からある製品');
  await writeFile(productPath, kept);
  const { dom } = await shownSheet(root, options);
  await paste(root, answerSheet(dom, { keep: true }).text);
  await fromReply(root, options);
  await expandIntake(root, { id: created.id });
  assert.equal(await readFile(productPath, 'utf8'), kept, '前からある文書は書き換えない');
  const output = lastLog();
  assert.deepEqual(output.askToAdd, [{ name: '営業企画の佐藤さん', asks: ['細かい業務の決まり'] }, { name: '情報システムの田中さん', asks: ['データの中身と、アプリを動かす場所（データの中身、配備先と実行の権限）'] }]);
  assert.match(output.askToAddNote, /骨子の 1 枚で、依頼した人が上の人に確かめると選びました。目的と範囲の文書は前からあるので、道具は答える人の表を書き換えていません。次にする事: .*00-目的と範囲\.md の「答える人」の表に、上の人の行を足し/);
});

// ---- 骨子で聞いて閉じる事（成功の姿・使う人・登録や変更） ----
// 成功の姿をまだ聞いていない見本（台帳に成功の姿の行が無く、整理した骨子が「まだ決まっていないこと」で言い直している）。
const WORDS_NO_SUCCESS = SAMPLE_WORDS.filter(row => row.item !== 'B-05');
const { 'B-05': droppedSuccess, ...ITEMS_NO_SUCCESS } = SAMPLE_OUTLINE.items;
const OUTLINE_NO_SUCCESS = Object.freeze({ ...SAMPLE_OUTLINE, items: ITEMS_NO_SUCCESS, open: [...SAMPLE_OUTLINE.open, { text: 'どうなっていれば、うまくいったと言えるか', item: 'B-05', ask: '依頼した人' }] });
async function intakeWith(t, { words = SAMPLE_WORDS, outline = SAMPLE_OUTLINE } = {}) {
  const root = await project(t);
  const created = await createBriefIntake(root, SAMPLE_REQUEST);
  await recordSampleBrief(root, created, { words, outline });
  return { root, created, options: { session: created.sessionId, gate: BRIEF_GATE } };
}
const requirementText = async (root, name) => readFile(join(root, 'docs/product/requirements', name), 'utf8');
const issueTitles = async root => (await requirementText(root, '30-未決.md')).split('\n').filter(line => /^\| [^|]+ \| ISS-\d+ \|/.test(line)).map(line => line.split('|')[1].trim());

test('成功の姿をまだ聞いていない骨子の 1 枚には、書いて答える欄が出る（空でもよい）。書いた文は「B-05 成功の姿: 文」として答えの文に入り、受領証に残り、展開は同じ問いの未決を立てない', async t => {
  assert.equal(typeof droppedSuccess, 'string');
  const { root, created, options } = await intakeWith(t, { words: WORDS_NO_SUCCESS, outline: OUTLINE_NO_SUCCESS });
  const { written, html, dom } = await shownSheet(root, options);
  const field = dom.blocks.find(block => block.name === 'B-05 成功の姿');
  assert.deepEqual([field?.text, field?.hasFix, field?.values], [true, true, []]);
  assert.ok(html.includes('書くと、そのまま要件に入ります。空のまま進めると、要件の回答の画面でもう一度聞きます。'));
  // 書く欄がある時は、下の「まだ決まっていないこと」（承認は止まります、の一覧）に、成功の姿の行を出さない（同じ事を 2 か所に出さない）。
  const openTable = html.slice(html.indexOf('まだ決まっていないこと（合意しても'));
  assert.ok(openTable.length > 0 && !/うまくいったと言えるか|成功の姿/.test(openTable.slice(0, openTable.indexOf('</table>') > 0 ? openTable.indexOf('</table>') : 600)), openTable.slice(0, 600));
  // 答える項目（○×・選ぶ）の一覧には入らない（board と会話の言葉の道は、今までどおり）。
  assert.equal(written.page.items.some(item => item.id === 'B-05'), false);
  // 空のまま: 行は出ず、合意になる。
  const blank = answerSheet(dom, { keep: true });
  assert.equal(blank.text.includes('B-05 成功の姿'), false);
  assert.ok(blank.text.endsWith(BRIEF_REPLY_AGREE));
  // 書いた時: 答えの文に 1 行入り、合意になる。
  const text = '会議の前の日に、落ちた支社の一覧が手元にある';
  const filled = answerSheet(dom, { keep: true, notes: { 'B-05': text } });
  assert.ok(filled.text.includes(` ｜ B-05 成功の姿: ${text} ｜ `));
  assert.ok(filled.text.endsWith(BRIEF_REPLY_AGREE));
  await paste(root, filled.text);
  const receipt = await fromReply(root, options);
  assert.equal(receipt.decision, 'approved');
  assert.deepEqual(validateSchema(approvalSchema, receipt), []);
  assert.deepEqual(receipt.briefSheet.success, { text, written: '人が骨子の 1 枚に書いた' });
  assert.ok(receipt.route.quote.includes(`B-05 成功の姿: ${text}`));
  await expandIntake(root, { id: created.id });
  assert.deepEqual((await issueTitles(root)).filter(title => title.includes('うまくいったと言えるか') || title.includes('成功の姿')), []);
  // 最初の要求の文書の説明に、成功の姿として入る。
  const documents = await Promise.all(lastLog().created.filter(path => path.endsWith('.md')).map(path => readFile(join(root, path), 'utf8')));
  assert.equal(documents.filter(document => document.includes(`- 成功の姿: ${text}（依頼した人が骨子の 1 枚に書いた）`)).length, 1);
});

test('成功の姿の欄を空のまま合意した時は、今までどおり、展開が成功の姿の未決を立てる', async t => {
  const { root, created, options } = await intakeWith(t, { words: WORDS_NO_SUCCESS, outline: OUTLINE_NO_SUCCESS });
  const { dom } = await shownSheet(root, options);
  await paste(root, answerSheet(dom, { keep: true }).text);
  const receipt = await fromReply(root, options);
  assert.equal('success' in receipt.briefSheet, false);
  await expandIntake(root, { id: created.id });
  assert.equal((await issueTitles(root)).filter(title => /『使える』と言えますか|うまくいったと言えるか/.test(title)).length, 1);
});

test('展開: 使う人の事は骨子の「使われ方」で閉じているので、立てる問いの文は端末と画面の状態だけ。writes のある骨子では、登録や変更をするかの問いを立てない（無い骨子では今までどおり立てる）', async t => {
  const user = '主利用者', write = '登録・訂正・取消も行いますか';
  {
    // writes の無い骨子（前の版の骨子と同じ形）。
    const { root, created, options } = await intakeWith(t);
    const { dom } = await shownSheet(root, options);
    await paste(root, answerSheet(dom, { keep: true }).text);
    await fromReply(root, options);
    await expandIntake(root, { id: created.id });
    const titles = await issueTitles(root);
    assert.deepEqual(titles.filter(title => title.includes(user)), []);
    assert.equal(titles.filter(title => title.startsWith('主に何で使いますか')).length, 1);
    assert.deepEqual(titles.filter(title => /画面状態|画面の状態/.test(title)), [], '画面の状態は人に聞かない');
    assert.equal(titles.filter(title => title.includes(write)).length, 1);
    assert.equal(lastLog().closedQuestions.includes('Q-21'), false);
  }
  {
    // 見るだけの骨子（writes が空）。範囲の節に「見るだけ」と出て、問いは立たない。
    const { root, created, options } = await intakeWith(t, { outline: { ...SAMPLE_OUTLINE, writes: [] } });
    const { html, dom } = await shownSheet(root, options);
    assert.ok(html.includes('<b>このアプリで登録・変更すること</b>'));
    assert.ok(html.includes('見るだけ（登録・変更はしません）'));
    await paste(root, answerSheet(dom, { keep: true }).text);
    await fromReply(root, options);
    await expandIntake(root, { id: created.id });
    assert.deepEqual((await issueTitles(root)).filter(title => title.includes(write) || title.includes('細かい決まり') || title.includes('の決まりを教えてください')), []);
    assert.equal(lastLog().closedQuestions.includes('Q-21'), true);
    const question = (await manifestOf(root, created.id)).questions.find(item => item.id === 'Q-21');
    assert.deepEqual([question.status, question.answer, question.answeredVia, question.closedBy.item], ['answered', '見るだけ（登録・変更はしない）', 'brief', 'B-03']);
  }
  {
    // 登録・変更のある骨子。するかどうかの問いは立てず、細かい決まりは、細かい業務の決まりの人（ここでは営業企画の佐藤さん）への問いにする。
    const { root, created, options } = await intakeWith(t, { outline: { ...OUTLINE_ASK, writes: ['対策の記録を登録する'] } });
    const { html, dom } = await shownSheet(root, options);
    assert.ok(html.includes('<li>対策の記録を登録する</li>'));
    await paste(root, answerSheet(dom, { keep: true }).text);
    await fromReply(root, options);
    await expandIntake(root, { id: created.id });
    const rows = (await requirementText(root, '30-未決.md')).split('\n').filter(line => line.includes('の決まりを教えてください')).map(line => line.split('|').map(part => part.trim()));
    assert.deepEqual(rows.map(cells => [cells[1] === '「対策の記録を登録する」の決まりを教えてください。① 誰ができますか ② いつまで直せますか ③ 取り消す時はどうしますか（例: ① 担当した本人 ② 承認されるまで ③ 本人が取り下げ、記録は残す）（骨子の未決）', cells[5]]), [[true, '営業企画の佐藤さん']]);
    assert.deepEqual((await issueTitles(root)).filter(title => title.includes(write)), []);
    assert.equal((await manifestOf(root, created.id)).questions.find(item => item.id === 'Q-21').answer, '登録・変更する: 対策の記録を登録する');
  }
});

test('整理した骨子の writes: 文の配列（空は「見るだけ」）で、版に入る', () => {
  const kept = normalizeOutline({ ...SAMPLE_OUTLINE, writes: [] });
  assert.deepEqual([kept.problems, kept.outline.writes], [[], []]);
  assert.deepEqual(normalizeOutline({ ...SAMPLE_OUTLINE, writes: [' 対策の記録を登録する '] }).outline.writes, ['対策の記録を登録する']);
  assert.equal('writes' in normalizeOutline(SAMPLE_OUTLINE).outline, false);
  assert.match(normalizeOutline({ ...SAMPLE_OUTLINE, writes: '登録する' }).problems.join('\n'), /writes[^\n]*配列/);
  const manifest = outline => ({ id: 'x', title: 't', summary: 's', brief: { items: {}, outline } });
  assert.notEqual(briefVersion(manifest({ ...kept.outline })), briefVersion(manifest(normalizeOutline(SAMPLE_OUTLINE).outline)));
});

// ---- 見せ直しの頁（前に書いた事を消さない・何を頼んで何が変わったかを出す） ----
const justAfterLastHuman = async root => new Date(Date.parse((await readFile(chatTranscriptPath(root), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(line => line.type === 'user').at(-1).timestamp) + 500).toISOString();

test('見せ直しの頁: 前に書いた成功の姿は欄に先に入り、合意した時に受領証に入る。開いた項目には、前に書いた直しと、足した物・消した物が出る。開いている項目が 3 つ以下なら目安は 1 分', async t => {
  const { root, created, options } = await intakeWith(t, { words: WORDS_NO_SUCCESS, outline: OUTLINE_NO_SUCCESS });
  const first = await shownSheet(root, options);
  assert.ok(first.html.includes('目安 3 分。'));
  assert.equal(first.html.includes('前の答え:'), false);
  const text = '会議の前の日に、落ちた支社の一覧が手元にある', fix = '対策の記録も入れたい';
  // 範囲に × と直し、成功の姿に文。
  await paste(root, answerSheet(first.dom, { keep: true, marks: { 'B-03': '×' }, notes: { 'B-03': fix, 'B-05': text } }).text);
  assert.equal((await fromReply(root, options)).agreed, false);
  await recordOutline(root, created.id, { ...OUTLINE_NO_SUCCESS, scope: { in: [...SAMPLE_OUTLINE.scope.in, '対策の記録'], out: ['支社長への連絡', '原因の分析'] } });
  const second = await shownSheet2(root, options);
  assert.equal(second.dom.blocks.find(block => block.name === 'B-05 成功の姿').presetNote, text, '前に書いた成功の姿が、欄に先に入っている');
  const scope = second.html.slice(second.html.indexOf('<h2>今回やること・やらないこと</h2>'), second.html.indexOf('<h2>AI の受け取りと、その根拠</h2>'));
  assert.ok(scope.includes(`前の答え: × 「${fix}」`), scope);
  assert.ok(scope.includes('今回やることに足した: 対策の記録'), scope);
  assert.ok(scope.includes('今回やらないことから消した: 対策の記録'), scope);
  assert.ok(second.html.includes('目安 1 分。') && !second.html.includes('目安 3 分。'));
  // 骨子の写しの無い前の記録（前の版の道具が残した答え）では、直しの文だけを出す。
  const manifestPath = join(root, 'docs/product/intake', created.id, 'intake.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const saved = manifest.brief.replies.at(-1).outline;
  assert.equal(typeof saved?.headline, 'string', '合意でない答えの記録に、その時の整理した骨子の写しが残る');
  delete manifest.brief.replies.at(-1).outline;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const plain = await shownSheet2(root, options);
  assert.ok(plain.html.includes(`前の答え: × 「${fix}」`) && !plain.html.includes('に足した:') && !plain.html.includes('から消した:'));
  // 先に入っている文のまま答えをまとめて貼ると、合意になり、成功の姿が受領証に入る。
  const again = answerSheet(plain.dom, { keep: true });
  assert.ok(again.text.includes(` ｜ B-05 成功の姿: ${text} ｜ `));
  await paste(root, again.text);
  const receipt = await fromReply(root, options);
  assert.equal(receipt.decision, 'approved');
  assert.deepEqual(receipt.briefSheet.success, { text, written: '人が骨子の 1 枚に書いた' });
});
async function shownSheet2(root, options) {
  const written = await writeDecisionPage(root, options, { now: await justAfterLastHuman(root) });
  const html = await readFile(join(root, written.path), 'utf8');
  return { written, html, dom: sheetDom(html) };
}
