// 画面に出た問いの全部に答え、AI が書いた行の全部に ○ を付けた書き出しを取り込んで、書いてある規則のとおりに正本へ写すと、
// 決めた回数の中で必ず承認できる事を、形の違う依頼で確かめる。骨子の頁の答えから承認まで、道具の本物の道を通す。
// 一時の案件で行う。会話の記録・答えは合成（本文は架空）。Databricks にもネットワークにも接続しない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import process from 'node:process';
import { createApproval } from '../tools/lib/approval.mjs';
import { writeDecisionPage } from '../tools/lib/decision-page.mjs';
import { AUTONOMOUS_ENV_KEYS } from '../tools/lib/human-route.mjs';
import { BRIEF_GATE } from '../tools/lib/intake-brief.mjs';
import { answerIntake, approvalRequestProblems, approveIntake, expandIntake, setIntakeBrief } from '../tools/lib/intake.mjs';
import { INTAKE_ASPECT_QUESTIONS } from '../tools/lib/intake-issues.mjs';
import { deferredIssuesDueAt, requirementApprovalStatus } from '../tools/lib/requirements-approval.mjs';
import { splitRestRow } from '../tools/lib/requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { ANSWER_EXPORT_FORMAT, importAnswerExport } from '../tools/lib/requirements-import.mjs';
import { allocateIds } from '../tools/lib/product-documents.mjs';
import { VIEW_RECORD_NAME, checkRequirementSet, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS, NON_FUNCTIONAL_ASPECTS } from '../tools/lib/requirements-weight.mjs';
import { answerAsHuman, appendHumanTurn, BRIEF_SHOWN_AT, createBriefIntake, createThroughBrief, fillRequirementTemplate, humanApprovalOptions, readIntakeManifest } from './helpers/intake-human.mjs';
import { answerSheet, recordOutline, sheetDom } from './helpers/intake-brief-sample.mjs';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const temporaryBase = await realpath(tmpdir());
const SET = 'docs/product/requirements';
const REQUESTER = '依頼した人';
const REQUEST = Object.freeze({ title: '売上の訂正を申請して承認するアプリ', summary: '営業担当が売上の訂正を申請し、経理が承認するアプリを作って', workload: ['rich-app'], tier: '2' });
const WORDS = Object.freeze([
  { item: 'B-01', quote: '売上の訂正を、今はメールと Excel でやり取りしていて、月末の締めに間に合わない訂正が毎月 10 件ほど出ます。申請から承認までを 1 か所で済ませたいです。' },
  { item: 'B-02', quote: '申請するのは営業担当の 20 人ほどで、気づいた時にその都度出します。承認するのは経理課長です。' },
  { item: 'B-03', quote: '訂正の申請と承認、それと訂正の履歴が見られれば足ります。請求書の出し直しは今回は要りません。' },
  { item: 'B-04', quote: '売上は Databricks の sales.orders というテーブルにあります。管理は情報システムの田中さんです。' },
]);
const OUTLINE = Object.freeze({
  headline: '営業担当が売上の訂正を申請し、経理課長が承認する画面です。メールと Excel のやり取りをやめて、月末の締めまでに訂正を済ませます。請求書の出し直しはしません。',
  flow: { who: '営業担当 20 人ほど\n経理課長', when: '訂正に気づいた時\n月末の締めの前', sees: '自分の申請の一覧と状態\n承認待ちの申請', decides: '訂正を申請するか\n承認するか差し戻すか' },
  sketch: { caption: '承認待ちの訂正の申請', columns: ['受注番号', '訂正前', '訂正後', '状態'], rows: [['A-1023', '120,000', '102,000', '承認待ち']] },
  scope: { in: ['売上の訂正の申請', '経理課長の承認と差し戻し', '訂正の履歴の一覧'], out: ['請求書の出し直し'] },
  writes: ['訂正の申請を登録する', '申請を承認する・差し戻す'],
  items: { 'B-01': 'メールと Excel でやり取りしている売上の訂正を 1 か所で申請・承認できるようにして、月末の締めに間に合わない訂正を無くす', 'B-04': '売上の元は sales.orders というテーブル（Databricks）。管理は情報システムの田中さん' },
  open: [{ text: 'どうなっていれば、うまくいったと言えるか', item: 'B-05', ask: REQUESTER }],
});
const SUCCESS = '月末の締めに間に合わない訂正が無くなっている';
// 見るだけの依頼（登録・変更が無い）。
const VIEW_ONLY = Object.freeze({ ...OUTLINE, headline: '営業担当が、売上の訂正の履歴を一覧で見る画面です。訂正の申請と承認は今までどおりメールで行います。',
  flow: { who: '営業担当 20 人ほど', when: '訂正の状況を知りたい時', sees: '訂正の履歴の一覧', decides: '問い合わせるかどうか' },
  scope: { in: ['訂正の履歴の一覧'], out: ['訂正の申請', '請求書の出し直し'] }, writes: [] });
const WITH_PEOPLE = Object.freeze({ ...OUTLINE, askTo: { people: ['情報システムの田中さん', '経理課長'] } });
// 人の直し（あら絵に「取り下げた申請も見たい」）を入れた骨子。
const SKETCH_FIX = '取り下げた申請も一覧で見たい';
const FIXED = Object.freeze({ ...WITH_PEOPLE, sketch: { ...OUTLINE.sketch, rows: [...OUTLINE.sketch.rows, ['A-1040', '58,000', '85,000', '取り下げ']] },
  scope: { in: [...OUTLINE.scope.in, '申請した人による取り下げ'], out: OUTLINE.scope.out }, amended: [{ item: 'S-02', fields: ['sketch', 'scope.in'] }] });
// まだ決まっていない事が多い依頼（重い問いが、1 回の画面の上限を超える）。
const MANY_OPEN = Object.freeze({ ...OUTLINE, open: [...OUTLINE.open, ...['訂正できる期間', '訂正の金額の上限', '差し戻しの回数の上限', '承認する人が休みの時の代わりの人', '訂正の理由の決まった言い方', '月をまたぐ訂正の扱い']
  .map(text => ({ text: `${text}はどうするか`, ask: REQUESTER }))] });
// 自由に書ける欄に書く文（読点・括弧・改行・全角の縦棒・斜線を含む）。
// 半角の縦棒・逆斜線・改行・<br> も入れる（表のセルにそのまま入れると列がずれる字）。
const FREE = place => `締めの前（毎月 25 日）までに、申請/承認を済ませる｜例外は課長が決める。部署は A|B の 2 通りで、置き場は C:\\share<br>の下にする\n${place}の 2 行目、ここも読んでほしい`;

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-brief-converge-'));
  const saved = Object.fromEntries(AUTONOMOUS_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of AUTONOMOUS_ENV_KEYS) delete process.env[key];
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    assert.ok(root.startsWith(temporaryBase + sep)); assert.match(root.slice(temporaryBase.length + 1), /^harness-brief-converge-/);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: REQUEST.title }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}

// ---- 正本の表の行を書き換える（AI の役の手） ----
// 逃がした縦棒（\|）はセルの中の字として読む（切らない）。
const cellsOf = line => line.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim());
const cellText = value => String(value).replace(/\r?\n/g, ' ').replaceAll('|', '｜');
async function documents(dir) {
  const names = (await readdir(dir)).filter(name => name.endsWith('.md'));
  const nested = await readdir(join(dir, '要求')).then(list => list.filter(name => name.endsWith('.md')).map(name => `要求/${name}`), () => []);
  return [...names, ...nested];
}
// ID の列（見出しが ID で終わる列）が id の行を探し、edit（見出しの名前 → 値 の表を書き換える）を当てる。見つけた数を返す。
async function editRow(dir, id, edit, { only = null } = {}) {
  let found = 0;
  for (const name of only ? [only] : await documents(dir)) {
    if (name.startsWith('01-')) continue; // 回答の記録は書き換えない（行き先の表は別の手で埋める）。
    const lines = (await readFile(join(dir, name), 'utf8')).replace(/\r\n/g, '\n').split('\n');
    let header = null, changed = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.startsWith('|')) { header = null; continue; }
      if (header === null) { header = cellsOf(line); continue; }
      const cells = cellsOf(line), idAt = header.findIndex(column => /ID$/.test(column));
      if (idAt < 0 || cells[idAt] !== id) continue;
      const row = Object.fromEntries(header.map((column, at) => [column, cells[at] ?? '']));
      edit(row);
      lines[index] = `| ${header.map(column => row[column]).join(' | ')} |`;
      found += 1; changed = true;
    }
    if (changed) await writeFile(join(dir, name), lines.join('\n'));
  }
  return found;
}
const sourced = (source, mark) => (source.includes(mark) ? source : /（[^（）]*）$/.test(source) ? source.replace(/）$/, `、${mark}）`) : `${source}（${mark}）`);

// ---- 取り込んだ答えを正本へ写す（1 つの手。取り込みの出力の reflect のとおりに写す。reflect に無いので手で足した物は byHand に数える） ----
// rule: 人が書いた文の最初の 1 つを、業務の決まりの行にする（reflect の words の道）。ほかの文は、行き先の表に入れない理由を書く。
async function reflectImport(root, dir, { result, payload, rule = false, link = true }) {
  // rule が 'answer' の時は、書いて答えた文（答えの本文）の 1 文を決まりにする。真の時は、補足などの人が書いた文（words の案内）の 1 文。
  const fromAnswer = rule === 'answer';
  const sha = result.exportSha, byHand = [], asRule = new Map();
  for (const item of result.reflect ?? []) {
    if (item.kind === 'brief-amend') continue; // 骨子の直しに「前のまま」「書き直す」と答えた時だけ出る（この試験の形には無い）。
    if (item.kind === 'answer' && item.ruleSource && fromAnswer && !asRule.size) {
      // 書いて答えた文の 1 文を決まりにする: その 1 文を 1 字も変えずに行の文にし、出どころに案内の印（ruleSource）を書く。未決は、下で案内のとおりに閉じる。
      const sentence = item.text.replace(/^決定（/, '').replace(/）$/, '').split('。')[0];
      const { BR: [id] } = await allocateIds(root, { BR: 1 });
      const path = join(dir, '02-全体に関わること.md'), text = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
      const table = /^\| 決まり \| ID \|[^\n]*\n\|[-| ]+\|\n/m.exec(text);
      assert.ok(table, '業務の決まりの表');
      const columns = cellsOf(table[0].split('\n')[0]);
      const made = { 決まり: sentence, ID: id, 出どころ: `AI の提案（${item.ruleSource}）`, 状態: '提案' };
      await writeFile(path, text.replace(table[0], `${table[0]}| ${columns.map(column => made[column] ?? '—').join(' | ')} |\n`));
      asRule.set(sentence, id);
    }
    // 印の横の文は、下の「人が書いた文の行き先」で、ほかの文と一緒に結ぶ。
    if (item.kind === 'mark-words') continue;
    if (item.kind === 'words') {
      if (!rule || fromAnswer || asRule.size) continue;
      // 決まりにする: この 1 文を 1 字も変えずに行の文にし、出どころに reflect の印を書く。
      const { BR: [id] } = await allocateIds(root, { BR: 1 });
      const path = join(dir, '02-全体に関わること.md'), text = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
      const table = /^\| 決まり \| ID \|[^\n]*\n\|[-| ]+\|\n/m.exec(text);
      assert.ok(table, '業務の決まりの表');
      const columns = cellsOf(table[0].split('\n')[0]);
      const made = { 決まり: item.text, ID: id, 出どころ: `AI の提案（${item.source}）`, 状態: '提案' };
      await writeFile(path, text.replace(table[0], `${table[0]}| ${columns.map(column => made[column] ?? '—').join(' | ')} |\n`));
      asRule.set(item.text, id);
      continue;
    }
    if (!item.row && typeof item.text === 'string' && /^\|.*\|$/.test(item.text.trim())) {
      // 行を指さない案内（未決の行を足す）: text の行を、1 字も変えずに、未決の一覧の表の終わりに足す。
      const path = join(dir, '30-未決.md'), lines = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n').split('\n');
      const last = lines.findLastIndex(line => /^\| [^|\n]* \| ISS-\d+ \|/.test(line));
      assert.ok(last >= 0, '未決の一覧の表');
      if (!lines.includes(item.text.trim())) await writeFile(path, [...lines.slice(0, last + 1), item.text.trim(), ...lines.slice(last + 1)].join('\n'));
      continue;
    }
    assert.ok(item.row && item.file, `reflect の行き先: ${JSON.stringify(item)}`);
    const done = await editRow(dir, item.row, row => {
      const name = Object.keys(row).find(key => key === item.column || key.startsWith(item.column));
      assert.ok(name, `reflect の列「${item.column}」が ${item.row} の表にある（${Object.keys(row).join('・')}）`);
      if (item.kind === 'ask') row[name] = `${item.text}（${payload.person}が書き出し ${sha} で「ほかの人に聞く」）`;
      else if (item.kind === 'defer' && /^仮の答え/.test(name)) row[name] = `${item.text}${row[name] && row[name] !== '—' ? `（前の案: ${row[name]}）` : ''}`;
      else row[name] = item.text;
      if (item.kind === 'defer' && item.column === '決める時') row['承認'] = '止めない';
      // 出どころの印は、出どころの列のある表にだけ書く（未決の一覧には列が無い）。
      if (item.source && '出どころ' in row) row['出どころ'] = sourced(row['出どころ'], item.source);
    }, { only: item.file });
    assert.equal(done, 1, `reflect の行 ${item.row}（${item.file}）が 1 つ見つかる`);
    // 「別の人に聞く」と答えられた人は、答える人の表から外す（reflect の欄 removePerson）。足す人は、欄 addPerson（無ければ足さない）。
    const dropped = item.kind === 'ask' ? item.removePerson ?? null : null;
    const toAdd = item.kind !== 'ask' ? null : dropped ? item.addPerson ?? null : item.text;
    if (dropped) {
      const path = join(dir, '00-目的と範囲.md'), text = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
      await writeFile(path, text.split('\n').filter(line => !line.startsWith(`| ${dropped} |`)).join('\n'));
    }
    if (toAdd) {
      // 答える人の表に無い名前は、表にも 1 行足す（reflect の todo）。
      const path = join(dir, '00-目的と範囲.md'), text = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
      const table = /^\| 呼び名 \| 答える範囲 \|[^\n]*\n\|[-| ]+\|\n(?:\|[^\n]*\n)*/m.exec(text);
      assert.ok(table, '答える人の表');
      if (!table[0].split('\n').some(line => line.startsWith(`| ${toAdd} |`))) {
        const columns = cellsOf(table[0].split('\n')[0]).length;
        const added = [toAdd, `${payload.person}が「この人に聞く」と答えた問い`, '回答の画面', ...Array(Math.max(0, columns - 3)).fill('—')].slice(0, columns);
        await writeFile(path, text.replace(table[0], `${table[0]}| ${added.join(' | ')} |\n`));
      }
    }
  }
  // 人が書いた文の行き先（道具が一覧を書く。AI は、入れた行か入れない理由だけを書く）。
  const recordPath = join(dir, '01-回答の記録.md'), record = (await readFile(recordPath, 'utf8')).replace(/\r\n/g, '\n');
  let words = 0;
  const linked = !link ? record : record.split('\n').map(line => {
    if (!line.startsWith(`| ${sha} |`)) return line;
    const cells = cellsOf(line);
    if (cells.length !== 5 || cells[3] !== '—' || cells[4] !== '—') return line;
    if (asRule.has(cells[2])) cells[3] = asRule.get(cells[2]); else cells[4] = '行にはせず、答えた人の補足として次の工程（機能の設計）で読む';
    words += 1;
    return `| ${cells.join(' | ')} |`;
  }).join('\n');
  if (linked !== record) await writeFile(recordPath, linked);
  return { byHand, words, rules: [...asRule.values()] };
}

// ---- 人の役: 回答の画面（道具が書いた物）のデータから、問いの全部に答え、AI が書いた行の全部に ○ を付けた書き出しを作る ----
async function screens(dir) {
  const record = JSON.parse(await readFile(join(dir, '表示', VIEW_RECORD_NAME), 'utf8'));
  const list = [];
  for (const sheet of record.answerSheets ?? []) {
    const html = await readFile(join(dir, '表示', sheet.page), 'utf8').catch(() => '');
    const found = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    list.push({ sheet, data: found ? JSON.parse(found[1]) : null });
  }
  return list;
}
// 既定の答え方: 骨子の直しは「後のとおり」、候補があれば最初の候補、無ければ書いて答える。
// 「（…下に書く）」の候補は、下の欄に文を書かないと答えた事に数えないので、既定では選ばない（ほかの候補の最初の物を選ぶ）。
const defaultAnswer = (question, person) => {
  const amended = question.amend === true ? question.cands.find(choice => choice.text.startsWith('後のとおり')) : null;
  const picked = amended ?? question.cands.find(choice => !/下に書く）$/.test(choice.text)) ?? question.cands[0] ?? null;
  return picked ? { choice: picked.label, text: '' } : { choice: 'free', text: `${person}が決めた内容です` };
};
let clock = 0;
function exportOf({ sheet, data }, { answer = defaultAnswer, free = false, round }) {
  const questions = data.qs.map(question => {
    const made = { who: '', ...answer(question, data.person, round) };
    if (free && made.choice !== 'unknown' && made.choice !== 'ask') made.text = FREE(`${question.id} の補足`);
    return { id: question.id, n: question.n, heavy: question.heavy, choice: made.choice, text: made.text ?? '', who: made.who, firstChoice: made.choice, sawAi: false, changedAfterAi: false, ...(made.defer ? { defer: made.defer } : {}) };
  });
  clock += 1;
  return { format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: new Date(Date.UTC(2026, 11, 8, 0, 0, clock)).toISOString(), questions,
    marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: '○', note: free ? FREE(`${row.id} の直し`) : '' })),
    figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: free ? FREE(`絵 ${figure.n}`) : '' })),
    figureNote: free ? FREE('絵の全体') : '', walks: [], walkNote: free ? FREE('たどった道') : '', other: free ? FREE('ほかに気づいたこと') : '',
    counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [],
    // 本物の頁と同じに、問い・印の行・絵ごとの指紋を書き出しに入れる（先に取り込んだ人の答えで正本が変わっても、変わっていない問いの答えは生きる）。
    ...(data.prints ? { prints: data.prints } : {}) };
}

// ---- 骨子の頁の答えから展開まで（道具の本物の道） ----
async function throughExpand(root, { request = REQUEST, outline = OUTLINE, fixed = null, sheet = {}, words = WORDS, success = SUCCESS }) {
  const created = await createBriefIntake(root, request);
  for (const { quote, ...row } of words) { await appendHumanTurn(root, { quote }); await setIntakeBrief(root, { id: created.id, ...row, via: 'chat', quote }); }
  await recordOutline(root, created.id, outline);
  const options = { session: created.sessionId, gate: BRIEF_GATE };
  const written = await writeDecisionPage(root, options, { now: BRIEF_SHOWN_AT });
  const reply = answerSheet(sheetDom(await readFile(join(root, written.path), 'utf8')), { keep: true, ...sheet, notes: { ...(success ? { 'B-05': success } : {}), ...sheet.notes } });
  await appendHumanTurn(root, { shown: '骨子の 1 枚を作りました。', quote: reply.text });
  const receipt = await createApproval(root, { ...options, via: 'chat', from_reply: true });
  assert.equal(receipt.decision, 'approved', '骨子の合意');
  if (fixed) await recordOutline(root, created.id, fixed);
  const expanded = await expandIntake(root, { id: created.id });
  // AI の役: AI が調べる問い（人の判断でない問い）は、資料を調べた答えとして AI の経路で記録する。
  for (const question of expanded.questions.filter(entry => entry.status !== 'answered' && entry.resolutionOwner !== 'human-decision')) {
    await answerIntake(root, { id: created.id, question: question.id, answer: '資料を調べた結果（合成）: 今の環境で足りる', via: 'agent' }).catch(error => { if (!/人の判断|human|chat/.test(error.message)) throw error; });
  }
  return { ...created, expanded };
}
// AI の役: 雛形の残りを埋める（人に聞く未決は残す）。軽い観点の行は AI の提案の値にして、画面で印を求める形にする。
async function aiFill(root, tier) {
  await fillRequirementTemplate(root, { tier, keepIntakeIssues: true });
  const path = join(root, SET, '02-全体に関わること.md'), text = await readFile(path, 'utf8');
  const light = NON_FUNCTIONAL_ASPECTS.filter(aspect => !HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect)).join('|');
  await writeFile(path, text.replace(new RegExp(`^\\| (${light})の扱い \\| (NF-\\d+) \\| \\1 \\| 該当なし（合成の試験の材料） \\| 依頼した人 \\| 依頼 \\| 合意 \\| — \\|$`, 'gm'), '| $1の扱い | $2 | $1 | $1は、今のメールと Excel のやり取りで困らない程度でよい | 依頼した人 | AI の提案 | 提案 | — |'));
  await writeRequirementViews(join(root, SET), { tier });
}

const blockersOf = status => Object.fromEntries(Object.entries(status).filter(([, value]) => Array.isArray(value) && value.length).map(([key, value]) => [key, value.map(entry => entry?.id ?? entry?.code ?? entry)]));
// 回答の画面 → 書き出し → 取り込み → 反映 → 画面の作り直し を、承認できるまで回す（limit 回まで）。回した回ごとの、答えた人と問いの数を返す。
async function converge(root, created, { tier = 2, limit, answer, free = false, rule = false, expectFirst = null, beforeApprove = null }) {
  const dir = join(root, SET);
  const manifest = await readIntakeManifest(root, created.id);
  const rounds = [], byHand = [], reflected = new Set(), rules = [];
  let words = 0;
  let status = await requirementApprovalStatus(root, manifest.artifacts.requirementPath);
  assert.equal(status.canApprove, false, '答える前は承認できない');
  // まとまりを承認できる状態でも、依頼の承認を断る物（答えの無い軽い問いなど）が残る間は、次の画面で答える（承認を頼む前の確かめと同じ物を見る）。
  while ((!status.canApprove || (await approvalRequestProblems(root)).length > 0) && rounds.length < limit) {
    const round = rounds.length + 1, answered = [];
    for (const screen of await screens(dir)) {
      if (!screen.data) assert.fail(`${round} 回目: ${screen.sheet.answerer} の画面に答える口が無い（準備中）。点検: ${JSON.stringify((await checkRequirementSet(dir, { tier })).errors.slice(0, 8).map(entry => `${entry.code} ${entry.document}:${entry.line} ${entry.id ?? ''} ${String(entry.detail).slice(0, 140)}`))}`);
      const marks = screen.data.ai.filter(row => row.markable).length;
      if (!screen.data.qs.length && !marks) continue;
      const payload = exportOf(screen, { answer, free, round });
      const file = join(root, `export-${round}-${answered.length + 1}.json`);
      await writeFile(file, JSON.stringify(payload), 'utf8');
      const result = await importAnswerExport(root, { file, tier });
      assert.equal(result.status, 'imported', `${round} 回目: ${screen.sheet.answerer}`);
      assert.deepEqual([result.rejected, result.conflicts], [[], []], `${round} 回目: ${screen.sheet.answerer} の答えを外さない`);
      for (const item of result.reflect ?? []) reflected.add(item.kind);
      const done = await reflectImport(root, dir, { result, payload, rule });
      byHand.push(...done.byHand); rules.push(...done.rules); words += done.words;
      answered.push({ person: screen.data.person, questions: screen.data.qs.length, heavy: screen.data.qs.filter(question => question.heavy).length, marks });
    }
    if (!answered.length) break; // 答える物のある画面が無い（下の承認の確かめで、止める物を出して落とす）。
    rounds.push(answered);
    if (round === 1 && expectFirst) expectFirst(answered);
    await writeRequirementViews(dir, { tier });
    status = await requirementApprovalStatus(root, manifest.artifacts.requirementPath);
  }
  const errors = (await checkRequirementSet(dir, { tier })).errors.map(entry => `${entry.code} ${entry.id ?? ''} ${String(entry.detail).slice(0, 160)}`);
  assert.equal(status.canApprove, true, `全員が ${limit} 回まで答えた後に承認できる。止める物: ${JSON.stringify(blockersOf(status))}。点検: ${JSON.stringify(errors)}。回: ${JSON.stringify(rounds)}`);
  if (beforeApprove) await beforeApprove();
  const approved = await approveIntake(root, await humanApprovalOptions(root, { id: created.id, actor: 'owner', evidence: '合成の判断' })).catch(async error => {
    const now = await readIntakeManifest(root, created.id);
    throw new Error(`まとまりは承認できる（canApprove が真）のに、依頼の承認が断られた。回: ${JSON.stringify(rounds)}。問いに結んだ未決: ${JSON.stringify(now.questionIssues ?? null)}。${error.message}`);
  });
  assert.equal(approved.status, 'accepted', '依頼の承認が記録される');
  // 手順書は「reflect のとおりに写す」とだけ言う。reflect に無いので手で足した物が 1 つでもあれば、AI が写し忘れる所になる。
  assert.deepEqual(byHand, [], 'reflect に無いので手で写した物');
  return { rounds, words, rules, reflected: [...reflected] };
}
const people = rounds => rounds.map(round => round.map(entry => entry.person));
// 画面の問いは、画面の文ではなく未決の ID で選ぶ（内輪の印は画面に出ない）。ID は、正本の未決の一覧の行の題から引く。
const idsOf = async (root, wanted) => (await issueRows(root)).map(cellsOf).filter(cells => wanted(cells[0])).map(cells => cells[1]);

test('形 1 一番小さい物（見るだけ・答える人は依頼した人 1 人）: 1 回の書き出しで承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: VIEW_ONLY });
  await aiFill(root, 2);
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.deepEqual(people(rounds), [[REQUESTER]]);
});

test('形 2 登録・変更あり、3 人に割り当て、骨子の直しを入れて進めた物: 3 人が 1 回ずつ答えた書き出しで承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.deepEqual(people(rounds).map(names => [...names].sort()), [[REQUESTER, '情報システムの田中さん', '経理課長'].sort()]);
});

test('形 3 重い観点の全部に「分からない」と答え、続けて「決まらないまま作り始めてよい」（決める時・決める人・仮の答え）で答えた物: 1 回の書き出しで承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const deferred = new Set(), aspects = await idsOf(root, title => title.endsWith('（非機能の観点）'));
  const answer = (question, person) => {
    if (!aspects.includes(question.id)) return defaultAnswer(question, person);
    deferred.add(question.id);
    return { choice: 'unknown', text: '', defer: { ok: true, when: '使い始める前', who: '経理課長', until: '今のメールと Excel のやり取りと同じ扱いにする' } };
  };
  const { rounds } = await converge(root, created, { limit: 1, answer });
  assert.equal(deferred.size, 6, `重い観点の問いは 6 つ: ${[...deferred].join('、')}`);
  assert.deepEqual(people(rounds), [[REQUESTER]]);
});

test('形 4 「ほかの人に聞く」で、答える人の表に無い名前を書いた物: 次の回にその人の画面ができ、その人が答えた後（2 回まで）に承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const OTHER = '総務の佐藤さん';
  const [kept] = await idsOf(root, title => title.startsWith('非機能の観点「保持と削除」'));
  assert.ok(kept, '保持と削除の未決');
  const answer = (question, person, round) => (round === 1 && question.id === kept ? { choice: 'ask', text: '', who: OTHER } : defaultAnswer(question, person));
  const { rounds } = await converge(root, created, { limit: 2, answer });
  assert.deepEqual(people(rounds), [[REQUESTER], [OTHER]]);
  assert.deepEqual(rounds[1].map(entry => entry.questions), [1], '次の回は、渡した問いの 1 つだけ');
});

test('形 5 2 件目からの依頼（「全体に関わること」の文書が前からある。印は付かない）: 1 回の書き出しで承認できる', async t => {
  const root = await project(t);
  await createThroughBrief(root, { title: '在庫の一覧', summary: '在庫の一覧を見るアプリを作りたい。', workload: ['rich-app'], tier: '2' });
  await fillRequirementTemplate(root, { tier: 2 });
  const created = await throughExpand(root, {});
  assert.notEqual((await readIntakeManifest(root, created.id)).heavyProvenance, true, '2 件目からの依頼に印は付かない');
  await aiFill(root, 2);
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.equal(rounds.length, 1);
});

test('形 6 段 3 の依頼: 1 回の書き出しで承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { request: { ...REQUEST, tier: '3' } });
  await aiFill(root, 3);
  const { rounds } = await converge(root, created, { tier: 3, limit: 1 });
  assert.deepEqual(people(rounds), [[REQUESTER]]);
});

test('形 7 重い問いが 1 回の画面の上限（10 問）を超える物: 残りは次の回に回り、2 回までで承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: MANY_OPEN });
  await aiFill(root, 2);
  const { rounds } = await converge(root, created, { limit: 2, expectFirst: answered => assert.deepEqual(answered.map(entry => [entry.person, entry.heavy]), [[REQUESTER, 10]], '1 回目の画面の重い問いは上限の 10 問') });
  assert.equal(rounds.length, 2, '上限を超えた分が次の回に回る');
  assert.ok(rounds[1][0].heavy >= 1 && rounds[1][0].heavy <= 10, JSON.stringify(rounds));
});

test('形 8 自由に書ける欄（問いの補足・行ごとの直し・絵の補足・たどった道・ほかに気づいたこと）の全部に、読点・括弧・改行・「｜」「/」を含む文を書いた物: 1 回の書き出しで承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  // 重い観点の問いの 1 つは「直して書く」で答える（書いた文が、観点の値になる道）。
  const [audit] = await idsOf(root, title => title.startsWith('非機能の観点「監査・法規」'));
  const answer = (question, person) => (question.id === audit ? { choice: 'free', text: '' } : defaultAnswer(question, person));
  const { rounds, words, rules, reflected } = await converge(root, created, { limit: 1, free: true, rule: true, answer });
  assert.deepEqual(people(rounds), [[REQUESTER]]);
  const value = cellsOf((await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8')).split('\n').find(line => /\| 監査・法規 \|/.test(line)).replaceAll('\\|', '\u0000'));
  assert.ok(value[3].includes('部署は A\u0000B の 2 通りで、置き場は C:\\share<br>の下にする'), `観点の値に、書いた文が列をずらさずに入る: ${JSON.stringify(value)}`);
  assert.ok(reflected.includes('heavy-answer'));
  assert.ok(words >= 1, '人が書いた文の行き先を埋めた');
  assert.ok(reflected.includes('words') && rules.length === 1, `人が書いた文の 1 つを、reflect のとおりに業務の決まりの行にした: ${JSON.stringify({ reflected, rules })}`);
});

// ---- 2 件目からの依頼（「全体に関わること」の文書が前からある） ----
const issueRows = async root => (await readFile(join(root, SET, '30-未決.md'), 'utf8')).replace(/\r\n/g, '\n').split('\n').filter(line => /^\| [^|]+ \| ISS-\d+ \|/.test(line));
const manifestPath = (root, created) => join(root, 'docs/product/intake', created.id, 'intake.json');
// firstOpen: 1 件目の依頼の重い観点の未決を、開いたまま残す。
async function secondRequest(t, { firstOpen = false } = {}) {
  const root = await project(t);
  await createThroughBrief(root, { title: '在庫の一覧', summary: '在庫の一覧を見るアプリを作りたい。', workload: ['rich-app'], tier: '2' });
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: firstOpen });
  const before = await issueRows(root);
  const created = await throughExpand(root, {});
  return { root, created, before };
}
const KEPT = '該当なし（合成の試験の材料）';
const CARRIED = Object.freeze([
  '前に決めた決まり（権限、機密と出力、監査・法規）は、今回もこのままでよいですか（依頼の問い）',
  '前に決めた決まり（費用、配備先と実行の権限）は、今回もこのままでよいですか（依頼の問い）',
]);

test('2 件目からの依頼の展開: 依頼の問いを普段の言葉の未決にして表の終わりに足し、問いと未決を結ぶ。重い観点は重ねて立てず、今の決まりを値つきで見せる重い問い 2 つにする。今ある行は変えない', async t => {
  const { root, created, before } = await secondRequest(t);
  const rows = await issueRows(root);
  assert.deepEqual(rows.slice(0, before.length), before, '今ある未決の行は変えない');
  const added = rows.slice(before.length).map(cellsOf);
  assert.deepEqual(added.map(cells => cells[0]).filter(title => title.endsWith('（依頼の問い）')), [
    '数え方や正しい答えが、まだ決まっていない物はありますか（例: 『売上』に返品を含めるか）（依頼の問い）', '主に何で使いますか（依頼の問い）', ...CARRIED]);
  assert.deepEqual(added.filter(cells => cells[0].endsWith('（非機能の観点）')), [], '製品に 1 組の重い観点を重ねて立てない');
  for (const title of CARRIED) {
    const cells = added.find(entry => entry[0] === title);
    assert.match(cells[2], /^止める（/, '重い問いとして承認を止める');
    assert.equal(cells[7], 'A: 今回もこのままでよい。B: 今回は違う（下に書く）');
  }
  assert.ok(added.find(entry => entry[0] === CARRIED[0])[6].endsWith(`【権限】${KEPT}【機密と出力】${KEPT}【監査・法規】${KEPT}`));
  const manifest = await readIntakeManifest(root, created.id);
  assert.deepEqual(Object.keys(manifest.questionIssues).sort(), ['Q-03', 'Q-05', 'Q-07', 'Q-20']);
  for (const [question, ids] of Object.entries(manifest.questionIssues)) assert.equal(ids.length, 1, question);
  assert.deepEqual(manifest.questionIssues['Q-03'], [added.find(entry => entry[0] === CARRIED[0])[1]]);
});

test('2 件目からの依頼の展開: 重い観点がまだ決まっていない時は、「このままでよいか」の問いも別の未決も作らず、今ある未決を問いに結ぶ', async t => {
  const { root, created, before } = await secondRequest(t, { firstOpen: true });
  const idOf = aspect => cellsOf(before.find(line => line.startsWith(`| 非機能の観点「${aspect}」`)) ?? assert.fail(`${aspect} の未決が 1 件目にある`))[1];
  const added = (await issueRows(root)).slice(before.length).map(cellsOf);
  assert.deepEqual(added.filter(cells => /^前に決めた決まり|（非機能の観点）$/.test(cells[0])), []);
  const manifest = await readIntakeManifest(root, created.id);
  assert.deepEqual(manifest.questionIssues['Q-03'], ['権限', '機密と出力', '監査・法規'].map(idOf));
  assert.deepEqual(manifest.questionIssues['Q-05'], ['費用', '配備先と実行の権限'].map(idOf));
});

test('2 件目からの依頼: 「今回は違う」に書いた文は、取り込みの出力の reflect と行き先の表に乗り、入れた行か入れない理由を結ぶまで承認を止める', async t => {
  const { root, created } = await secondRequest(t);
  await aiFill(root, 2);
  const dir = join(root, SET), DIFFERENT = '今回は、金額を見られるのを経理課長だけにする';
  const [carried] = await idsOf(root, title => title === CARRIED[0]);
  const answer = (question, person) => {
    const other = question.id === carried ? question.cands.find(choice => choice.text.startsWith('今回は違う')) : null;
    return other ? { choice: other.label, text: DIFFERENT } : defaultAnswer(question, person);
  };
  const [screen] = (await screens(dir)).filter(entry => entry.data?.qs.length);
  assert.ok(screen.data.qs.some(question => question.id === carried && question.heavy && question.text.startsWith('前に決めた決まり（権限、機密と出力、監査・法規）は、') && JSON.stringify(question).includes(KEPT)), '今の決まりの問いが、観点の名前だけの題と、値つきの困ることで、重い問いとして画面に出る');
  const payload = exportOf(screen, { answer, round: 1 });
  const file = join(root, 'export-different.json');
  await writeFile(file, JSON.stringify(payload), 'utf8');
  const result = await importAnswerExport(root, { file, tier: 2 });
  assert.ok(result.reflect.some(item => item.kind === 'words' && item.text === DIFFERENT), JSON.stringify(result.reflect.map(item => [item.kind, item.text])));
  const manifest = await readIntakeManifest(root, created.id);
  const judged = async () => { await writeRequirementViews(dir, { tier: 2 }); return [(await requirementApprovalStatus(root, manifest.artifacts.requirementPath)).canApprove,
    (await checkRequirementSet(dir, { tier: 2 })).errors.filter(entry => entry.code === 'human-words-unlinked' && String(entry.detail).includes(DIFFERENT)).length]; };
  await reflectImport(root, dir, { result, payload, link: false });
  assert.deepEqual(await judged(), [false, 1], '行き先を結ぶまで承認できない');
  await reflectImport(root, dir, { result: { ...result, reflect: [] }, payload });
  assert.deepEqual(await judged(), [true, 0], '入れない理由を書くと承認できる');
});

test('前の版で展開が済んでいる 2 件目の依頼（依頼の問いが未決になっていない）: 今までどおり会話で答えて、承認できる', async t => {
  const { root, created } = await secondRequest(t);
  // 前の版の展開の形に戻す: 問いと未決の結びが無く、依頼の問いの未決の行も無い。
  const manifest = await readIntakeManifest(root, created.id);
  const raised = new Set(Object.values(manifest.questionIssues).flat());
  delete manifest.questionIssues;
  await writeFile(manifestPath(root, created), `${JSON.stringify(manifest, null, 2)}\n`);
  const path = join(root, SET, '30-未決.md');
  await writeFile(path, (await readFile(path, 'utf8')).split('\n').filter(line => !raised.has(/^\| [^|]+ \| (ISS-\d+) \|/.exec(line)?.[1])).join('\n'));
  for (const question of manifest.questions.filter(item => item.status !== 'answered')) await answerAsHuman(root, { id: created.id, question: question.id, answer: `${question.id} は依頼のとおりにする` });
  await aiFill(root, 2);
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.equal(rounds.length, 1);
});

// ---- 骨子の合意で閉じた「何ができれば使えるか」の問いを、後から書き換えた時 ----
const refuses = async (root, created, pattern, label) => assert.rejects(approveIntake(root, await humanApprovalOptions(root, { id: created.id, actor: 'owner', evidence: '合成の判断' })), pattern, label);
test('骨子の 1 枚の成功の姿の欄で閉じた問い: 依頼の記録の答えか、受領証の成功の姿を書き換えると、承認を断る。戻すと承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: VIEW_ONLY });
  await aiFill(root, 2);
  await converge(root, created, { limit: 1, beforeApprove: async () => {
    const original = await readFile(manifestPath(root, created), 'utf8'), manifest = JSON.parse(original);
    const question = manifest.questions.find(item => item.id === 'Q-04');
    assert.deepEqual([question.status, question.answer, question.answeredVia], ['answered', SUCCESS, 'brief']);
    question.answer = '何でもよい';
    await writeFile(manifestPath(root, created), JSON.stringify(manifest, null, 2));
    await refuses(root, created, /Q-04[\s\S]*成功の姿の欄に人が書いた文（受領証）と違います/, '依頼の記録の答えを書き換えた');
    await writeFile(manifestPath(root, created), original);
    const receiptPath = join(root, question.closedBy.receipt), receiptText = await readFile(receiptPath, 'utf8'), receipt = JSON.parse(receiptText);
    assert.equal(receipt.briefSheet.success.text, SUCCESS);
    receipt.briefSheet.success.text = '別の姿';
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
    await refuses(root, created, /Q-04|骨子の合意/, '受領証の成功の姿を書き換えた');
    await writeFile(receiptPath, receiptText);
  } });
});

test('骨子の台帳の成功の姿（人の言葉）で閉じた問い: 台帳の成功の姿の答えか、依頼の記録の答えを書き換えると、承認を断る。戻すと承認できる', async t => {
  const root = await project(t);
  const SPOKEN = '月末の締めまでに、訂正の履歴を全部見られれば使えると言えます。';
  const { open: _open, ...rest } = VIEW_ONLY;
  const outline = { ...rest, items: { ...rest.items, 'B-05': '月末の締めまでに、訂正の履歴を全部見られれば「使える」と言える' } };
  const created = await throughExpand(root, { outline, words: [...WORDS, { item: 'B-05', quote: SPOKEN }], success: null });
  await aiFill(root, 2);
  await converge(root, created, { limit: 1, beforeApprove: async () => {
    const original = await readFile(manifestPath(root, created), 'utf8'), manifest = JSON.parse(original);
    const question = manifest.questions.find(item => item.id === 'Q-04');
    assert.deepEqual([question.status, question.answeredVia, question.closedBy?.item], ['answered', 'chat', 'B-05']);
    assert.ok(original.includes(question.answer));
    question.answer = '何でもよい';
    await writeFile(manifestPath(root, created), JSON.stringify(manifest, null, 2));
    await refuses(root, created, /Q-04/, '依頼の記録の答えを書き換えた');
    // 台帳の成功の姿の答え（と、それを写した問いの答え）を書き換える。
    await writeFile(manifestPath(root, created), original.replaceAll(JSON.stringify(JSON.parse(original).questions.find(item => item.id === 'Q-04').answer).slice(1, -1), '別の姿になっていればよい'));
    await refuses(root, created, /Q-04|骨子/, '台帳の成功の姿の答えを書き換えた');
    await writeFile(manifestPath(root, created), original);
  } });
});

// ---- 2 件目からの依頼: 観点の決まり方が混ざる時と、観点の行が空の時 ----
// 回答の画面の 1 回分（答える物のある画面の全部で、書き出し → 取り込み → reflect のとおりに反映 → 画面の作り直し）。
async function oneRound(root, { answer = defaultAnswer, round = 1 } = {}) {
  const dir = join(root, SET);
  let count = 0;
  for (const screen of await screens(dir)) {
    if (!screen.data || (!screen.data.qs.length && !screen.data.ai.some(row => row.markable))) continue;
    const payload = exportOf(screen, { answer, round });
    const file = join(root, `export-round-${clock}.json`);
    await writeFile(file, JSON.stringify(payload), 'utf8');
    const result = await importAnswerExport(root, { file, tier: 2 });
    assert.equal(result.status, 'imported');
    await reflectImport(root, dir, { result, payload });
    count += 1;
  }
  await writeRequirementViews(dir, { tier: 2 });
  return count;
}
const approving = async (root, created) => approveIntake(root, await humanApprovalOptions(root, { id: created.id, actor: 'owner', evidence: '合成の判断' }));

test('2 件目からの依頼: 同じ問いに、決まった観点・まだ決まっていない観点・後で決めるにした観点が混ざる時、決まった値だけを問いに出し、残りは今ある未決を結ぶ。開いた未決に答えが付くまで承認を断り、後で決めるの分は承認に数える', async t => {
  const root = await project(t);
  await createThroughBrief(root, { title: '在庫の一覧', summary: '在庫の一覧を見るアプリを作りたい。', workload: ['rich-app'], tier: '2' });
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const idOf = async aspect => (await idsOf(root, title => title.startsWith(`非機能の観点「${aspect}」`)))[0] ?? assert.fail(`${aspect} の未決`);
  const [permission, secrecy, audit] = [await idOf('権限'), await idOf('機密と出力'), await idOf('監査・法規')];
  // 1 件目の依頼の回答: 権限は決まった答え、機密と出力は「分からない」（開いたまま）、監査・法規は「決まらないまま作り始めてよい」（後で決める）。
  const first = (question, person) => (question.id === secrecy ? { choice: 'unknown', text: '' }
    : question.id === audit ? { choice: 'unknown', text: '', defer: { ok: true, when: '使い始める前', who: '依頼した人', until: '記録は残さないで始める' } } : defaultAnswer(question, person));
  assert.ok(await oneRound(root, { answer: first }) >= 1);
  const decided = cellsOf((await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8')).split('\n').find(line => line.includes('| 権限 |')))[3];
  assert.ok(decided && decided !== '—', `権限の値が入っている: ${decided}`);
  const before = await issueRows(root);
  const created = await throughExpand(root, {});
  const added = (await issueRows(root)).slice(before.length).map(cellsOf);
  const carried = added.find(cells => cells[0].startsWith('前に決めた決まり（権限'));
  assert.equal(carried[0], CARRIED[0]);
  assert.ok(carried[6].endsWith(`【権限】${decided}【機密と出力】まだ決まっていない（${secrecy}）【監査・法規】後で決める（${audit}）`), carried[6]);
  const manifest = await readIntakeManifest(root, created.id);
  assert.deepEqual(manifest.questionIssues['Q-03'], [carried[1], secrecy, audit]);
  await aiFill(root, 2);
  // 機密と出力に答えが付かない間は、依頼の承認を断る。
  const still = (question, person) => (question.id === secrecy ? { choice: 'unknown', text: '' } : defaultAnswer(question, person));
  await oneRound(root, { answer: still });
  await assert.rejects(approving(root, created), /大事な問いが 1 件、答えの無いまま開いています: Q-03/);
  // 機密と出力に決まった答えが付くと、承認できる（監査・法規は、後で決めるのまま数える）。
  assert.equal(await oneRound(root, { round: 2 }), 1);
  const issues = (await issueRows(root)).map(cellsOf);
  assert.match(issues.find(cells => cells[1] === audit).at(-1), /^未決/, '監査・法規は開いたまま（後で決める）');
  assert.equal((await approving(root, created)).status, 'accepted');
});

test('2 件目からの依頼: 重い観点の行に値も未決も無い時は、その観点の問いを、最初の依頼と同じ形の未決として立てて観点の行に結ぶ（題にも結びにも入らないまま承認まで通さない）', async t => {
  const root = await project(t);
  await createThroughBrief(root, { title: '在庫の一覧', summary: '在庫の一覧を見るアプリを作りたい。', workload: ['rich-app'], tier: '2' });
  await fillRequirementTemplate(root, { tier: 2 });
  // 費用の行を、値も未決も無い形にする（前の版で作った組や、人が値を消した組に当たる）。
  const overall = join(root, SET, '02-全体に関わること.md');
  const text = await readFile(overall, 'utf8');
  const emptied = text.replace(/^(\| [^|\n]* \| NF-\d+ \| 費用 \|) [^|\n]* \|/m, '$1  |');
  assert.notEqual(emptied, text);
  await writeFile(overall, emptied);
  const before = await issueRows(root);
  const created = await throughExpand(root, {});
  const added = (await issueRows(root)).slice(before.length).map(cellsOf);
  const cost = added.find(cells => cells[0].startsWith('非機能の観点「費用」'));
  assert.ok(cost, added.map(cells => cells[0]).join('／'));
  assert.match(cost[2], /^止める（/);
  const row = cellsOf((await readFile(overall, 'utf8')).split('\n').find(line => line.includes('| 費用 |')));
  assert.equal(row.at(-1), cost[1], '観点の行の未決の列が、立てた未決を指す');
  const manifest = await readIntakeManifest(root, created.id);
  assert.ok(manifest.questionIssues['Q-05'].includes(cost[1]), JSON.stringify(manifest.questionIssues));
  assert.ok(added.some(cells => cells[0] === '前に決めた決まり（配備先と実行の権限）は、今回もこのままでよいですか（依頼の問い）' && cells[6].endsWith(`【配備先と実行の権限】${KEPT}`)), added.map(cells => cells[0]).join('／'));
  await aiFill(root, 2);
  // 費用に答えが付かない間は承認を断り、答えが付くと承認できる。
  const still = (question, person) => (question.id === cost[1] ? { choice: 'unknown', text: '' } : defaultAnswer(question, person));
  await oneRound(root, { answer: still });
  await assert.rejects(approving(root, created), /Q-05|承認を止める/);
  await oneRound(root, { round: 2 });
  assert.equal((await approving(root, created)).status, 'accepted');
});

// ---- 守り: 答えた後の書き換えで、依頼の承認まで通らない事 ----
const outcome = async (root, created) => approveIntake(root, await humanApprovalOptions(root, { id: created.id, actor: 'owner', evidence: '合成の判断' })).then(() => '', error => error.message);

test('2 件目からの依頼: 「今回もこのままでよい」と答えた後に、その問いで見せた観点の値を書き換えると、依頼の承認を断る。戻すと承認できる', async t => {
  const { root, created } = await secondRequest(t);
  await aiFill(root, 2);
  await converge(root, created, { limit: 1, beforeApprove: async () => {
    const overall = join(root, SET, '02-全体に関わること.md'), original = await readFile(overall, 'utf8');
    const changed = original.replace(/^(\| [^|\n]* \| NF-\d+ \| 権限 \|) [^|\n]* \|/m, '$1 だれでも全部を見られる |');
    assert.notEqual(changed, original);
    await writeFile(overall, changed);
    await writeRequirementViews(join(root, SET), { tier: 2 });
    assert.match(await outcome(root, created), /Q-03: 「今回もこのままでよい」と答えた時に見せた権限の値「[^」]*」と、今の値「だれでも全部を見られる」が違います/, '値を書き換えた後は、承認を断る');
    await writeFile(overall, original);
    await writeRequirementViews(join(root, SET), { tier: 2 });
  } });
});

test('依頼の記録の問いと未決の結び（questionIssues）から ID を抜く・別の未決の ID に替える形と、依頼の問いに結ばれていない重い観点（保持と削除）の未決の行を消す形では、依頼の承認を断る。戻すと承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: VIEW_ONLY });
  await aiFill(root, 2);
  const [keep] = await idsOf(root, title => title.startsWith('非機能の観点「保持と削除」'));
  assert.ok(keep, '保持と削除の未決が立っている');
  await converge(root, created, { limit: 1, beforeApprove: async () => {
    const original = await readFile(manifestPath(root, created), 'utf8');
    const edit = async change => { const manifest = JSON.parse(original); change(manifest.questionIssues); await writeFile(manifestPath(root, created), JSON.stringify(manifest, null, 2)); };
    const links = JSON.parse(original).questionIssues;
    assert.ok(links['Q-03'].length >= 2 && links['Q-05'].length >= 1, JSON.stringify(links));
    await edit(map => { map['Q-03'] = map['Q-03'].slice(1); });
    assert.match(await outcome(root, created), /Q-03: 観点「権限」の未決[^\n]*が、問いに結ばれていません/, 'ID を 1 つ抜いた');
    await edit(map => { map['Q-03'] = [map['Q-05'][0]]; });
    assert.match(await outcome(root, created), /が、2 つの問い（Q-03・Q-05）に結ばれています[\s\S]*Q-03: 観点「権限」/, '別の未決の ID に替えた');
    await edit(map => { delete map['Q-03']; });
    assert.match(await outcome(root, created), /大事な問いが 1 件、答えの無いまま開いています: Q-03/, '問いの結びを消した');
    await writeFile(manifestPath(root, created), original);
    const issues = join(root, SET, '30-未決.md'), text = await readFile(issues, 'utf8');
    const without = text.split('\n').filter(line => !new RegExp(`^\\| [^|\\n]* \\| ${keep} \\|`).test(line)).join('\n');
    assert.notEqual(without, text);
    await writeFile(issues, without);
    await writeRequirementViews(join(root, SET), { tier: 2 });
    assert.match(await outcome(root, created), /承認を止める物が残っています: 印の無い重い前提 1 件/, '保持と削除の未決の行を消した');
    await writeFile(issues, text);
    await writeRequirementViews(join(root, SET), { tier: 2 });
  } });
});

test('観点を持たない依頼の問い（数え方の問い・端末の問い）の未決の題を、人に見せる前に書き換えると、人がその画面で答えても、依頼の承認を断る（題は、展開が作る文と照らす）', async t => {
  for (const question of ['Q-07', 'Q-20']) {
    const root = await project(t);
    const created = await throughExpand(root, { outline: VIEW_ONLY });
    await aiFill(root, 2);
    const manifest = await readIntakeManifest(root, created.id);
    assert.equal(manifest.heavyProvenance, true);
    const [linked] = manifest.questionIssues[question] ?? [];
    assert.ok(linked, `${question} の未決: ${JSON.stringify(manifest.questionIssues)}`);
    const issues = join(root, SET, '30-未決.md'), text = await readFile(issues, 'utf8');
    const line = text.split('\n').find(row => new RegExp(`^\\| [^|\\n]* \\| ${linked} \\|`).test(row));
    const rewritten = line.replace(/^\| [^|\n]* \|/, '| ほかに気になる事はありますか（依頼の問い） |');
    assert.notEqual(rewritten, line);
    await writeFile(issues, text.replace(line, rewritten));
    await writeRequirementViews(join(root, SET), { tier: 2 });
    assert.ok(await oneRound(root) >= 1);
    await assert.rejects(approving(root, created), new RegExp(`${question}: 結ばれた未決 ${linked} の題が、展開が書いた問いの文と違います`), question);
  }
});


test('形 9 依頼した人でない人（経理課長）が「ほかの人に聞く」で、答える人の表に無い名前を書いた物: 依頼した人が「聞いてよい」と答えた後に、その人の画面で答えてもらい、3 回までで承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const OTHER = '総務の佐藤さん', ASKER = '経理課長';
  // 1 回目: 経理課長が、自分の問いに「ほかの人に聞く」で、表に無い名前を書く。2 回目: 依頼した人が「聞いてよい」を選ぶ。3 回目: その人が答える。
  const answer = (question, person, round) => {
    if (round === 1 && person === ASKER && !question.amend) return { choice: 'ask', text: '', who: OTHER };
    const yes = /に聞いてよいですか/.test(question.text) ? question.cands.find(choice => choice.text.startsWith('聞いてよい')) : null;
    return yes ? { choice: yes.label, text: '' } : defaultAnswer(question, person);
  };
  const { rounds } = await converge(root, created, { limit: 3, answer });
  assert.equal(people(rounds)[0].includes(ASKER), true);
  assert.deepEqual(people(rounds).slice(1), [[REQUESTER], [OTHER]], '2 回目は依頼した人（聞いてよいか）、3 回目は新しく聞く人だけ');
  assert.deepEqual(rounds[1].map(entry => entry.questions), [1], '依頼した人に聞くのは、聞いてよいかの 1 つだけ');
});

test('形 10 依頼した人でない人（経理課長）が表に無い名前を書き、依頼した人が「別の人に聞く」と答えて別の人を選んだ物: 選ばれた人の画面で答えてもらって承認できる。断られた人の画面は一度もできない', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const REFUSED = '総務の佐藤さん', CHOSEN = '総務の鈴木さん', ASKER = '経理課長';
  const passed = new Set(), seen = new Set();
  // 1 回目: 経理課長が「ほかの人に聞く」で佐藤さんと書く。2 回目: 依頼した人が「別の人に聞く」を選び、鈴木さんと書く。3 回目: 鈴木さんが答える。
  const answer = (question, person, round) => {
    seen.add(person);
    if (round === 1 && person === ASKER && !question.amend) { passed.add(question.id); return { choice: 'ask', text: '', who: REFUSED }; }
    const no = /に聞いてよいですか/.test(question.text) ? question.cands.find(choice => choice.text.startsWith('別の人に聞く')) : null;
    if (no) return { choice: no.label, text: CHOSEN };
    return defaultAnswer(question, person);
  };
  const { rounds } = await converge(root, created, { limit: 3, answer, beforeApprove: async () => {
    // 断られた人の答えとして書いた書き出しは、取り込めない（その人の画面が無い）。
    const dir = join(root, SET);
    assert.equal((await screens(dir)).some(screen => screen.sheet.answerer === REFUSED), false, '断られた人の画面の記録が無い');
    const chosen = (await screens(dir)).find(screen => screen.sheet.answerer === CHOSEN);
    const forged = { format: ANSWER_EXPORT_FORMAT, sheet: chosen?.data?.sheet ?? '回答', person: REFUSED, version: chosen?.sheet.version ?? '0', exportedAt: '2026-12-09T00:00:00.000Z',
      questions: [{ id: [...passed][0], n: 1, heavy: true, choice: 'free', text: '総務の佐藤さんが決めた内容です', who: '', firstChoice: 'free', sawAi: false, changedAfterAi: false }],
      marks: [], figures: [], figureNote: '', walks: [], walkNote: '', other: '', counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [] };
    const file = join(root, 'export-forged.json');
    await writeFile(file, JSON.stringify(forged), 'utf8');
    const outcome = await importAnswerExport(root, { file, tier: 2 }).then(result => result.status, error => `断り: ${error.message}`);
    assert.match(outcome, /^断り: /, '断られた人の名前の書き出しは取り込まない');
  } });
  // 回数: 3 人 → 依頼した人（聞いてよいか。別の人の名前を書く）→ 書かれた人。
  assert.deepEqual(people(rounds).slice(1), [[REQUESTER], [CHOSEN]]);
  assert.deepEqual(rounds.slice(1).map(round => round.map(entry => entry.questions)), [[1], [1]], '2 回目からは、1 人に 1 問ずつ');
  assert.equal(seen.has(REFUSED), false, '断られた人の画面は一度もできない');
  assert.deepEqual(people(rounds).at(-1), [CHOSEN], '最後の回は、選ばれた人だけ');
  assert.equal(passed.size, 1);
});

// ---- 前に回した人へ戻ってきた問い（決められる人がいない問い）: 「ほかの人に聞く」を出さず、決めるか、後で決めるに進む ----
const { runAnswerPage } = await import('./helpers/fake-dom.mjs');
// その人の画面（道具が書いた物）で、問いのカードに出ている選び方（ラジオの value）と、カードの文。
async function cardOf(root, person, questionId) {
  const screen = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === person);
  const question = screen.data.qs.find(entry => entry.id === questionId);
  const dom = runAnswerPage(await readFile(join(root, SET, '表示', screen.sheet.page), 'utf8'));
  dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと')?.click();
  // 問いは 1 つずつ出るので、その問いのカードが出るまで「次の問い」で進める。
  const shownRadios = () => dom.findAll(dom.document.body, node => node.tagName === 'input' && node.getAttribute('type') === 'radio' && node.getAttribute('name') === `q-${questionId}`);
  for (let step = 0; step < screen.data.qs.length && !shownRadios().length; step += 1) dom.byText(dom.document.getElementById('s-qs'), 'button', '次の問い')?.click();
  const radios = dom.findAll(dom.document.body, node => node.tagName === 'input' && node.getAttribute('type') === 'radio' && node.getAttribute('name') === `q-${questionId}`).map(node => node.getAttribute('value'));
  const card = () => dom.document.getElementById('s-qs').textContent, radio = value => shownRadios().find(node => node.getAttribute('value') === value);
  return { question, radios, text: card(), dom, card, radio };
}

test('形 11 前に回した人へ戻ってきた問い（依頼した人 → 総務の佐藤さん → 依頼した人）: 戻ってきた画面には、前に誰に聞くと答えたかと、その人が戻した事を見せ、「ほかの人に聞く」を出さない。決めた答えで、3 回までで承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const OTHER = '総務の佐藤さん';
  const [kept] = await idsOf(root, title => title.startsWith('非機能の観点「保持と削除」'));
  const cards = [];
  const answer = (question, person, round) => {
    if (question.id !== kept) return defaultAnswer(question, person);
    if (round === 1 && person === REQUESTER) return { choice: 'ask', text: '', who: OTHER };
    if (person === OTHER) return { choice: 'ask', text: '', who: REQUESTER };
    cards.push({ round, person, noAsk: question.noAsk === true, returned: question.returned ?? null });
    return defaultAnswer(question, person);
  };
  const { rounds } = await converge(root, created, { limit: 3, answer });
  assert.deepEqual(people(rounds), [[REQUESTER], [OTHER], [REQUESTER]]);
  assert.deepEqual(cards, [{ round: 3, person: REQUESTER, noAsk: true, returned: { to: OTHER, from: OTHER } }], '戻ってきた問いの印');
});

test('前に回した人へ戻ってきた問いの画面: 1 回目の画面には「ほかの人に聞く」があり、戻ってきた画面には無い（決める・分からない は残る）。文は「前に「X」に聞くと答えた問いです。X は、あなたに聞いてほしいと答えました」', async t => {
  const root = await project(t);
  await throughExpand(root, {});
  await aiFill(root, 2);
  const dir = join(root, SET), OTHER = '総務の佐藤さん';
  const [kept] = await idsOf(root, title => title.startsWith('非機能の観点「保持と削除」'));
  const first = await cardOf(root, REQUESTER, kept);
  assert.ok(first.radios.includes('ask') && first.question.noAsk !== true, first.radios.join('・'));
  const pass = async (person, who) => {
    const screen = (await screens(dir)).find(entry => entry.sheet.answerer === person);
    const payload = exportOf(screen, { answer: (question, name) => (question.id === kept ? { choice: 'ask', text: '', who } : defaultAnswer(question, name)), round: 1 });
    const file = join(root, `export-pass-${person}.json`);
    await writeFile(file, JSON.stringify(payload), 'utf8');
    const result = await importAnswerExport(root, { file, tier: 2 });
    assert.equal(result.status, 'imported', person);
    await reflectImport(root, dir, { result, payload });
    await writeRequirementViews(dir, { tier: 2 });
  };
  await pass(REQUESTER, OTHER);
  const other = await cardOf(root, OTHER, kept);
  assert.ok(other.radios.includes('ask') && other.question.noAsk !== true, '初めて来た人には「ほかの人に聞く」がある');
  await pass(OTHER, REQUESTER);
  const back = await cardOf(root, REQUESTER, kept);
  assert.deepEqual([back.question.noAsk, back.question.returned], [true, { to: OTHER, from: OTHER }]);
  assert.equal(back.radios.includes('ask'), false, back.radios.join('・'));
  assert.ok(back.radios.includes('unknown') && back.radios.includes('free'), back.radios.join('・'));
  assert.ok(back.text.includes(`前に「${OTHER}」に聞くと答えた問いです。${OTHER}は、あなたに聞いてほしいと答えました。`), '戻ってきた事の文');
});

// ---- 守り: 道具が展開した組の印（依頼の記録と、取り込みの記録の expandedBy）を消しても、依頼の承認まで通らない事 ----
const MARK_FILES = (root, created) => [join(root, 'docs/product/intake', created.id, 'intake.json'), join(root, SET, '取り込みの記録.json')];
async function withoutMarks(t, drop, expected) {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  await converge(root, created, { limit: 1, beforeApprove: async () => {
    const [manifestPath, recordPath] = MARK_FILES(root, created);
    const originals = [await readFile(manifestPath, 'utf8'), await readFile(recordPath, 'utf8')];
    const [manifest, record] = originals.map(text => JSON.parse(text));
    assert.equal(manifest.heavyProvenance, true, '材料の確かめ: 展開が、依頼の記録に印を書いている');
    assert.deepEqual(record.expandedBy, [created.id], '材料の確かめ: 展開が、取り込みの記録に印を書いている');
    if (drop.includes('intake')) { delete manifest.heavyProvenance; await writeFile(manifestPath, JSON.stringify(manifest, null, 2)); }
    if (drop.includes('record')) { delete record.expandedBy; await writeFile(recordPath, JSON.stringify(record, null, 2)); }
    assert.match(await outcome(root, created), expected, '印を消した後は、承認を断る');
    await writeFile(manifestPath, originals[0]);
    await writeFile(recordPath, originals[1]);
  } });
}
test('展開の印を、依頼の記録からだけ消すと、依頼の承認を断り、どちらを戻すかを言う。戻すと承認できる', t =>
  withoutMarks(t, ['intake'], /取り込みの記録の expandedBy には、依頼 .* が展開した組の印があるのに、その依頼の記録（intake.json の heavyProvenance）に印が無い/));
test('展開の印を、取り込みの記録からだけ消すと、依頼の承認を断り、どちらを戻すかを言う。戻すと承認できる', t =>
  withoutMarks(t, ['record'], /道具が展開した組の印があるのに、取り込みの記録の expandedBy に無い/));
test('展開の印を両方消しても、骨子の合意の受領証（誰に確かめるかがあり、展開が済んでいる）を手がかりに、依頼の承認を断る。戻すと承認できる', t =>
  withoutMarks(t, ['intake', 'record'], /展開の印が、依頼の記録にも、取り込みの記録の expandedBy にも無い/));
// ---- 「（…下に書く）」の候補: 書いた文が答え。文が空なら、答えた事に数えない ----
const writesBelow = choice => /下に書く）$/.test(choice.text);
// 1 人の画面の書き出しを取り込んで、reflect のとおりに写し、画面を作り直す。
async function importOnce(root, person, answer, name) {
  const dir = join(root, SET);
  const screen = (await screens(dir)).find(entry => entry.sheet.answerer === person && entry.data?.qs.length);
  assert.ok(screen, `${person} の画面`);
  const payload = exportOf(screen, { answer, round: 1 });
  const file = join(root, `export-${name}.json`);
  await writeFile(file, JSON.stringify(payload), 'utf8');
  const result = await importAnswerExport(root, { file, tier: 2 });
  assert.equal(result.status, 'imported');
  assert.deepEqual([result.rejected, result.conflicts], [[], []], '答えを外さない');
  await reflectImport(root, dir, { result, payload });
  await writeRequirementViews(dir, { tier: 2 });
  return { screen, result };
}
const recordRowsOf = async (root, id) => (await readFile(join(root, SET, '01-回答の記録.md'), 'utf8')).replace(/\r\n/g, '\n').split('\n').filter(line => line.startsWith('|')).map(cellsOf).filter(cells => cells[1] === id);
const canApproveNow = async (root, created) => (await requirementApprovalStatus(root, (await readIntakeManifest(root, created.id)).artifacts.requirementPath)).canApprove;

test('重い観点の問いで「（…下に書く）」の候補を選んで文を書いた時: 取り込みの答えも reflect の値も、書いた文だけ（候補の文は値に入れない）。1 回で承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const RULE = '個人情報保護法に従い、申請の記録を 7 年残す';
  const [audit] = await idsOf(root, title => title.startsWith('非機能の観点「監査・法規」'));
  let picked = null;
  const answer = (question, person) => {
    const below = question.id === audit ? question.cands.find(writesBelow) : null;
    if (below) picked = below;
    return below ? { choice: below.label, text: RULE } : defaultAnswer(question, person);
  };
  const { result } = await importOnce(root, REQUESTER, answer, 'below');
  assert.ok(picked, '監査・法規の問いに「（…下に書く）」の候補がある');
  const guided = result.reflect.filter(item => item.kind === 'heavy-answer' && item.question === audit);
  assert.deepEqual(guided.map(item => item.text), [RULE], `reflect の値は書いた文だけ: ${JSON.stringify(result.reflect.map(item => [item.kind, item.question, item.text]))}`);
  const rows = await recordRowsOf(root, audit);
  assert.deepEqual(rows.map(cells => cells[2]), [RULE], '回答の記録の答えは書いた文だけ');
  const value = (await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8')).split('\n').map(cellsOf).find(cells => cells[2] === '監査・法規');
  assert.equal(value[3], RULE, '観点の行の値');
  assert.ok(!JSON.stringify([rows, value]).includes(picked.text), '候補の文は、答えにも値にも入らない');
  assert.equal(await canApproveNow(root, created), true, '1 回で承認できる');
});

test('重い観点の問いで「（…下に書く）」の候補を選んで文が空の時: 外さずに取り込むが、決まった答えに数えない。案内は出さず、問いは開いたまま次の画面に出る', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const [audit] = await idsOf(root, title => title.startsWith('非機能の観点「監査・法規」'));
  const answer = (question, person) => {
    const below = question.id === audit ? question.cands.find(writesBelow) : null;
    return below ? { choice: below.label, text: '   ' } : defaultAnswer(question, person);
  };
  const { result } = await importOnce(root, REQUESTER, answer, 'below-empty');
  assert.deepEqual(result.reflect.filter(item => item.question === audit), [], '写す案内は出ない');
  assert.equal(await canApproveNow(root, created), false, '承認できない');
  const next = (await screens(join(root, SET))).filter(entry => entry.data?.qs.length);
  assert.deepEqual(next.map(entry => [entry.sheet.answerer, entry.data.qs.map(question => question.id)]), [[REQUESTER, [audit]]], '次の画面に、その問いだけが出る');
});

test('2 件目からの依頼で「今回は違う（下に書く）」を選んで文が空の時: 決まった答えに数えない。問いは開いたまま次の画面に出る', async t => {
  const { root, created } = await secondRequest(t);
  await aiFill(root, 2);
  const [carried] = await idsOf(root, title => title === CARRIED[0]);
  const answer = (question, person) => {
    const other = question.id === carried ? question.cands.find(choice => choice.text.startsWith('今回は違う')) : null;
    return other ? { choice: other.label, text: '' } : defaultAnswer(question, person);
  };
  const { result } = await importOnce(root, REQUESTER, answer, 'different-empty');
  assert.deepEqual(result.reflect.filter(item => item.question === carried), [], '写す案内は出ない');
  assert.equal(await canApproveNow(root, created), false, '承認できない');
  const next = (await screens(join(root, SET))).filter(entry => entry.data?.qs.length);
  assert.deepEqual(next.map(entry => [entry.sheet.answerer, entry.data.qs.map(question => question.id)]), [[REQUESTER, [carried]]], '次の画面に、その問いだけが出る');
});

test('骨子の直しの問いで「書き直す（どう直すかを下に書く）」を選んで文が空の時: 決まった答えに数えない。どう直すかが分からないまま、AI に直させない', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' } } });
  await aiFill(root, 2);
  let rewritten = null;
  const answer = (question, person) => {
    const again = question.amend === true ? question.cands.find(choice => choice.text.startsWith('書き直す')) : null;
    if (!again || rewritten) return defaultAnswer(question, person);
    rewritten = question.id;
    return { choice: again.label, text: '' };
  };
  const { result } = await importOnce(root, REQUESTER, answer, 'rewrite-empty');
  assert.ok(rewritten, '骨子の直しの問いがある');
  assert.deepEqual(result.reflect.filter(item => item.question === rewritten), [], '写す案内は出ない');
  assert.equal(await canApproveNow(root, created), false, '承認できない');
  const next = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER);
  assert.ok(next?.data?.qs.some(question => question.id === rewritten), '次の画面に、その問いが出る');
});

test('骨子の直しの問いに「分からない」→「決まらないまま作り始めてよい」と答えた書き出しを取り込んだ時: 後で決めると数えず、次の画面でもう一度聞き、答えると依頼の承認まで進む', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' } } });
  await aiFill(root, 2);
  let amended = null;
  const answer = (question, person) => {
    if (question.amend !== true || (amended !== null && amended !== question.id)) return defaultAnswer(question, person);
    amended = question.id;
    return { choice: 'unknown', text: '', defer: { ok: true, when: '試作を見て', who: REQUESTER, until: '前のままの文で作る' } };
  };
  const { result } = await importOnce(root, REQUESTER, answer, 'amend-later');
  assert.ok(amended, '骨子の直しの問いがある');
  assert.deepEqual(result.reflect.filter(item => item.kind === 'defer'), [], '決める時を後ろへ動かす案内は出さない');
  assert.equal(await canApproveNow(root, created), false, '前と後を見ていないので、承認できない');
  const next = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER);
  assert.ok(next?.data?.qs.some(question => question.id === amended), '次の画面に、その問いが出る');
  const { rounds } = await converge(root, created, { limit: 2 });
  assert.ok(rounds.length <= 2);
});

test('骨子の直しの問いの画面: 「ほかの人に聞く」を出さず、「分からない」を選んでも「よい（後で決める）」を出さない。前と後のどちらかを選ぶ事を言い、自分で調べる時だけ次の画面に残す', async t => {
  const root = await project(t);
  await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' } } });
  await aiFill(root, 2);
  const screen = (await screens(join(root, SET))).find(entry => entry.data?.qs.some(question => question.amend === true));
  const question = screen.data.qs.find(entry => entry.amend === true);
  const { radios, dom, card, radio } = await cardOf(root, screen.sheet.answerer, question.id);
  assert.ok(!radios.includes('ask') && radios.includes('unknown'), radios.join('・'));
  const done = () => Number(/問い (\d+) \/ /.exec(dom.document.getElementById('status').textContent)[1]);
  const before = done();
  radio('unknown').click();
  assert.ok(!card().includes('よい（後で決める）') && !card().includes('誰に聞けば分かりますか'), card());
  assert.ok(card().includes('前と後のどちらの文で作るか'), card());
  assert.equal(done(), before, '「分からない」だけでは、答えた事に数えない');
  dom.byText(dom.document.getElementById('s-qs'), 'button', '自分で調べて、次の画面で答える').click();
  assert.equal(done(), before + 1);
  assert.ok(card().includes('この問いは、あなたの次の画面にもう一度出ます。'), card());
});

// 画面が出す選び方の種類ごとに、出る問いの全部でそれを選ぶ（1 回目だけ。2 回目からは既定の答え）。
// 骨子の直しの問いは「後で決める」「ほかの人に聞く」を出さないので、その種類では既定の答えにする。
const EVERY_WAY = Object.freeze([
  ['分からない → 後で決める（試作を見て・自分が決める）', 1, (question, person) => (question.amend ? null : { choice: 'unknown', defer: { ok: true, when: '試作を見て', who: person, until: '決まるまで作らない' } })],
  ['分からない → 後で決める（使い始める前・ほかの人が決める）', 1, (question, person) => (question.amend ? null : { choice: 'unknown', defer: { ok: true, when: '使い始める前', who: person === '経理課長' ? REQUESTER : '経理課長', until: '決まるまで見せない' } })],
  ['分からない だけ（続きを選ばないで書き出す）', 2, () => ({ choice: 'unknown' })],
  ['分からない → 自分で調べて、次の画面で答える', 2, () => ({ choice: 'unknown', defer: { ok: false, when: '', who: '', until: '' } })],
  ['ほかの人に聞く（表に無い名前）', 3, question => (question.amend ? null : { choice: 'ask', who: '総務の佐藤さん' })],
  ['ほかの人に聞く（ほかの答える人）', 3, (question, person) => (question.amend ? null : { choice: 'ask', who: person === '経理課長' ? REQUESTER : '経理課長' })],
  ['書いて答える', 1, question => (question.amend ? null : { choice: 'free', text: '月末の締めの 3 日前までとする。ただし経理課長が認めた時は当日まで' })],
]);
for (const [name, limit, way] of EVERY_WAY) test(`画面の問いの全部で「${name}」を選んだ時: 答えを外さず、決めた回数（${limit} 回）の中で、依頼の承認まで進む`, async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' } } });
  await aiFill(root, 2);
  let used = 0;
  const answer = (question, person, round) => {
    const made = round === 1 ? way(question, person) : null;
    if (!made) return defaultAnswer(question, person);
    used += 1;
    return { text: '', ...made };
  };
  const { rounds } = await converge(root, created, { limit, answer });
  assert.ok(used >= 8, `その選び方をした問いの数: ${used}`);
  assert.ok(rounds.length <= limit);
});

test('骨子の直しの問いの行を AI が「止めない」・後で決める・仮の答えつきに書き換えた時: 大事な問いのまま扱い、「AI のおすすめでよい」を出さず、前と後のどちらかを本人が選ぶまで、まとまりも依頼も承認できない', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' } } });
  await aiFill(root, 2);
  const dir = join(root, SET), moved = await idsOf(root, title => title.endsWith('（骨子の直し）'));
  assert.ok(moved.length >= 1, '骨子の直しの問いがある');
  for (const id of moved) await editRow(dir, id, row => { row['承認'] = '止めない'; row['決める時'] = '試作を見て'; row['仮の答え（おすすめ）と理由'] = '前のままの文で作る'; }, { only: '30-未決.md' });
  await writeRequirementViews(dir, { tier: 2 });
  const { question, radios } = await cardOf(root, REQUESTER, moved[0]);
  assert.deepEqual([question.heavy, question.rec, question.approval], [true, null, '答えるまで、承認できません']);
  assert.ok(!radios.includes('rec') && !radios.includes('ask'), radios.join('・'));
  // ほかの問いの全部に答えても、この問いが残る間は、まとまりの承認も止まる。
  await assert.rejects(importOnce(root, REQUESTER, (asked, person) => (moved.includes(asked.id) ? { choice: 'rec', text: '' } : defaultAnswer(asked, person)), 'amend-rec'), /重い問い .* に「AI のおすすめでよい」/);
  await importOnce(root, REQUESTER, (asked, person) => (moved.includes(asked.id) ? { choice: 'unknown', text: '' } : defaultAnswer(asked, person)), 'amend-left');
  assert.equal(await canApproveNow(root, created), false, 'まとまりの承認も止まる');
  const { rounds } = await converge(root, created, { limit: 2 });
  assert.ok(rounds.length <= 2);
});

test('依頼から立てた軽い問いの画面: 答えるまで依頼を承認できないので、「分からない」だけでは進めると言わず、続き（後で決めてよいか）を選ぶまで答えた事に数えない。まだの所にも出す', async t => {
  const root = await project(t);
  await throughExpand(root, { outline: WITH_PEOPLE });
  await aiFill(root, 2);
  const [light] = await idsOf(root, title => title.startsWith('主に何で使いますか'));
  const { question, dom, card, radio } = await cardOf(root, REQUESTER, light);
  assert.deepEqual([question.heavy, question.needed, question.approval], [false, true, '答えるまで、承認できません']);
  const done = () => Number(/問い (\d+) \/ /.exec(dom.document.getElementById('status').textContent)[1]);
  const before = done();
  radio('unknown').click();
  assert.ok(!card().includes('選ばなくても進めます'), card());
  assert.ok(card().includes('下の「決まらないまま作り始めてよいですか」も選んでください'), card());
  assert.equal(done(), before, '続きを選ぶまで数えない');
  dom.byText(dom.document.getElementById('nav'), 'button', '書き出す').click();
  assert.ok(dom.document.getElementById('s-out').textContent.includes(`問 ${question.n} ${question.text}（答えるまで、承認できません）`), dom.document.getElementById('s-out').textContent.slice(0, 600));
});

test('回答の画面で「（…下に書く）」の候補を選んだ時: 文が空の間は「書く欄に書いてください」と出し、答えた事に数えない。書くと数える。ほかの候補は文が空でも数える', async t => {
  const root = await project(t);
  await throughExpand(root, {});
  await aiFill(root, 2);
  const [audit] = await idsOf(root, title => title.startsWith('非機能の観点「監査・法規」'));
  const screen = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER);
  const question = screen.data.qs.find(entry => entry.id === audit);
  const below = question.cands.find(writesBelow), plain = question.cands.find(choice => !writesBelow(choice));
  const dom = runAnswerPage(await readFile(join(root, SET, '表示', screen.sheet.page), 'utf8'));
  dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと')?.click();
  const section = dom.document.getElementById('s-qs');
  const radio = value => dom.find(section, node => node.tagName === 'input' && node.getAttribute('type') === 'radio' && node.getAttribute('name') === `q-${audit}` && node.getAttribute('value') === value);
  for (let step = 0; step < screen.data.qs.length && !radio(below.label); step += 1) dom.byText(section, 'button', '次の問い')?.click();
  const left = () => Number(/◆ の問いの未回答 (\d+)/.exec(dom.document.getElementById('status').textContent)[1]);
  const ASK = '書く欄に書いてください';
  const before = left();
  radio(below.label).click();
  assert.ok(section.textContent.includes(ASK), '文が空の間は「書く欄に書いてください」');
  assert.ok(section.textContent.includes('まだ答えていない'), '札は「まだ答えていない」');
  assert.equal(left(), before, '答えた事に数えない');
  const area = dom.find(section, node => node.tagName === 'textarea');
  area.value = '個人情報保護法に従う';
  area.dispatch('input');
  assert.ok(!section.textContent.includes(ASK), '書くと消える');
  assert.equal(left(), before - 1, '書くと数える');
  area.value = '  ';
  area.dispatch('input');
  assert.ok(section.textContent.includes(ASK), '消すとまた出る');
  assert.equal(left(), before);
  radio(plain.label).click();
  assert.ok(!section.textContent.includes(ASK), 'ほかの候補では出ない');
  assert.equal(left(), before - 1, 'ほかの候補は文が空でも数える');
});

test('回答の画面で「どれでもない・直して書く」の文が空の時と、「ほかの人に聞く」の名前が空の時: 答えた事に数えない（取り込みでも決まっていない扱いなので、答えたつもりのまま 1 往復増える）。名前は、答える人の表から押して選べる', async t => {
  const root = await project(t);
  await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const screen = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER);
  const first = screen.data.qs[0];
  const dom = runAnswerPage(await readFile(join(root, SET, '表示', screen.sheet.page), 'utf8'));
  dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと')?.click();
  const section = dom.document.getElementById('s-qs');
  const radio = value => dom.find(section, node => node.tagName === 'input' && node.getAttribute('type') === 'radio' && node.getAttribute('name') === `q-${first.id}` && node.getAttribute('value') === value);
  const done = () => Number(/問い (\d+) \/ /.exec(dom.document.getElementById('status').textContent)[1]);
  // 書き出しの頁は、開いた時に作られる。
  const exported = () => { dom.byText(dom.document.getElementById('nav'), 'button', '書き出す').click(); return JSON.parse(dom.document.getElementById('export-json').value).questions[0]; };
  radio('free').click();
  assert.equal(done(), 0, '直して書く: 文が空の間は数えない');
  assert.ok(section.textContent.includes('書く欄に書いてください'));
  const area = dom.find(section, node => node.tagName === 'textarea');
  area.value = '経理だけが見る';
  area.dispatch('input');
  assert.equal(done(), 1, '書くと数える');
  radio('ask').click();
  assert.equal(done(), 0, '聞く人が空の間は数えない');
  assert.ok(section.textContent.includes('誰に聞くかを'), section.textContent);
  const names = screen.data.people.filter(name => name !== REQUESTER);
  assert.ok(names.length >= 2, '答える人の表に、ほかの人がいる');
  for (const name of names) assert.ok(dom.byText(section, 'button', name), `名前を押して選べる: ${name}`);
  assert.equal(dom.byText(section, 'button', REQUESTER) ?? null, null, '自分の名前は出さない');
  dom.byText(section, 'button', names[0]).click();
  assert.equal(done(), 1, '押すと数える');
  assert.deepEqual([exported().choice, exported().who], ['ask', names[0]]);
  const who = dom.find(section, node => node.tagName === 'input' && node.getAttribute('type') === 'text');
  assert.equal(who.value, names[0], '欄にも入る');
  who.value = '総務の鈴木さん';
  who.dispatch('input');
  assert.equal(exported().who, '総務の鈴木さん', '表に無い名前も書ける');
  who.value = '';
  who.dispatch('input');
  assert.equal(done(), 0, '消すと、また数えない');
});

// ---- 承認の 1 枚の「取り込んだ答え」の数 ----
test('承認の 1 枚の取り込んだ答えの数: 3 人がファイルで 1 回ずつ答えた後は「取り込んだ答え: 3 人分（ファイルで 3・board で 0）」と出る（まとまりに結ばれていない問いへの答えも数える）', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const shown = async () => {
    const names = (await readdir(join(root, SET, '表示'))).filter(name => /^承認の1枚-.*\.md$/.test(name));
    assert.ok(names.length >= 1, '承認の 1 枚がある');
    return Promise.all(names.map(async name => (await readFile(join(root, SET, '表示', name), 'utf8')).split('\n').filter(line => /^- (取り込んだ答え|画面からの答え（照合)/.test(line)).join('／')));
  };
  for (const line of await shown()) assert.equal(line, '- 取り込んだ答え: 0 人分（ファイルで 0・board で 0）', '答える前');
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.equal(rounds[0].length, 3, '3 人が答えた');
  for (const line of await shown()) assert.equal(line, '- 取り込んだ答え: 3 人分（ファイルで 3・board で 0）', '3 人が答えた後');
});

test('3 人で回って戻ってきた問い（依頼した人 → 経理課長 → 情報システムの田中さん → 依頼した人）: 戻ってきた画面には、前に誰に聞くと答えたかと、戻した人を見せ、「ほかの人に聞く」を出さない。決めた答えで承認できる', async t => {
  const root = await project(t);
  // 3 人とも、はじめから答える人の表にいる形（表に無い名前を書くと、依頼した人に「聞いてよいか」を聞く回が入るため）。
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const SECOND = '経理課長', THIRD = '情報システムの田中さん';
  const [kept] = await idsOf(root, title => title.startsWith('非機能の観点「保持と削除」'));
  const next = { [REQUESTER]: SECOND, [SECOND]: THIRD, [THIRD]: REQUESTER };
  const asked = [], cards = [];
  const answer = (question, person, round) => {
    if (question.id !== kept) return defaultAnswer(question, person);
    // 1 回目に、まだ取り込んでいない人（経理課長）へ回す。その人の書き出しは、問いが増える前の画面の物になる。
    asked.push([round, person]);
    if (question.noAsk !== true) return { choice: 'ask', text: '', who: next[person] };
    cards.push({ round, person, returned: question.returned ?? null, text: question.returnedText ?? null });
    return defaultAnswer(question, person);
  };
  const { rounds } = await converge(root, created, { limit: 4, answer });
  assert.deepEqual(asked, [[1, REQUESTER], [2, SECOND], [3, THIRD], [4, REQUESTER]], `その問いが出た回と人。回: ${JSON.stringify(rounds)}。戻り: ${JSON.stringify(cards)}`);
  assert.deepEqual(cards.map(({ text, ...card }) => card), [{ round: 4, person: REQUESTER, returned: { to: SECOND, from: THIRD } }], '戻ってきた問いの印は、最初に回した人の画面にだけ付く');
  assert.ok(cards[0].text.includes(`前に「${SECOND}」に聞くと答えた問いです。`) && cards[0].text.includes(`${THIRD}は、あなたに聞いてほしいと答えました。`), cards[0].text);
  assert.deepEqual(people(rounds).slice(1), [[SECOND], [THIRD], [REQUESTER]], '2 回目からは、問いを受けた人だけ');
});

// ---- 「分からない」→「よくない（先に決めたい）」の後に、聞く相手を選ぶ形 ----
test('形 12 重い観点の問いに「分からない」→「よくない（先に決めたい）」と答え、続けて聞く相手（経理課長）を画面で選んだ物: 問いは同じ人に戻らず、次の回に選んだ人の画面に出て、2 回までで承認できる。「先に決めたい」は回答の記録に残り、後回しにはならない', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const NEXT = '経理課長';
  const [kept] = await idsOf(root, title => title.startsWith('非機能の観点「保持と削除」'));
  assert.ok(kept, '保持と削除の未決');
  // 依頼した人の本物の画面で、その問いに答える（道具が書いた頁を動かす）。
  const screen = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER);
  const question = screen.data.qs.find(entry => entry.id === kept);
  assert.ok(question, '依頼した人の画面に、その問いがある');
  const dom = runAnswerPage(await readFile(join(root, SET, '表示', screen.sheet.page), 'utf8'));
  const section = dom.document.getElementById('s-qs');
  dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと').click();
  dom.find(section, node => node.tagName === 'button' && new RegExp(`^問 ${question.n}(?: |$)`).test(node.textContent)).click();
  const radio = (name, value) => dom.find(section, node => node.tagName === 'input' && node.getAttribute('type') === 'radio' && node.getAttribute('name') === name && node.getAttribute('value') === value);
  radio(`q-${kept}`, 'unknown').click();
  radio(`d-ok-${kept}`, 'false').click();
  assert.ok(section.textContent.includes('では、誰に聞けば分かりますか'), section.textContent);
  dom.byText(section, 'button', NEXT).click();
  dom.byText(dom.document.getElementById('nav'), 'button', '書き出す').click();
  const made = JSON.parse(dom.document.getElementById('export-json').value).questions.find(entry => entry.id === kept);
  assert.deepEqual([made.choice, made.who, made.text, Object.hasOwn(made, 'defer')], ['ask', NEXT, '先に決めたい。', false], '書き出しは「ほかの人に聞く」と同じ形');
  // その答えを、取り込み → 写す → 次の回 の本物の道に通す。
  const answer = (asked, person, round) => (round === 1 && asked.id === kept && person === REQUESTER ? { choice: made.choice, text: made.text, who: made.who } : defaultAnswer(asked, person));
  const { rounds } = await converge(root, created, { limit: 2, answer });
  assert.deepEqual(people(rounds).map(names => [...names].sort()), [[REQUESTER, '情報システムの田中さん', NEXT].sort(), [NEXT]], '2 回目は、選んだ人だけ');
  assert.deepEqual(rounds[1].map(entry => entry.questions), [1], '2 回目は、回した問いの 1 つだけ');
  const rows = await recordRowsOf(root, kept);
  assert.ok(rows.some(cells => cells[3] === REQUESTER && cells[2].includes('先に決めたい。')), `「先に決めたい」が回答の記録に残る: ${JSON.stringify(rows)}`);
  assert.ok(!rows.some(cells => cells[2].includes('決まらないまま作り始めてよい')), '後回しの答えは無い');
  const line = (await issueRows(root)).map(cellsOf).find(cells => cells[1] === kept);
  assert.ok(!/後回し|後で決める/.test(line.at(-1)), `未決の行は後回しになっていない: ${line.at(-1)}`);
});

// ---- 書いて答えた文を、そのまま決まりの行にする形 ----
test('形 13 重い観点でない問いに「書いて答える」で決まりを書き、AI がその 1 文を reflect のとおりに業務の決まりの行にした物: 書いた人の ○ と数え、その人の画面を 2 回開かずに（1 回の書き出しで）承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const [target] = await idsOf(root, title => !title.startsWith('非機能の観点'));
  assert.ok(target, '重い観点でない未決');
  const TEXT = '① 登録するのは経理の担当です。理由は必ず書きます';
  const answer = (question, person) => (question.id === target ? { choice: 'free', text: TEXT } : defaultAnswer(question, person));
  const { rounds, rules, reflected } = await converge(root, created, { limit: 1, answer, rule: 'answer' });
  assert.deepEqual(people(rounds), [[REQUESTER]]);
  assert.ok(rules.length === 1, `書いた答えの 1 文を、reflect の案内の印（ruleSource）のとおりに業務の決まりの行にした: ${JSON.stringify({ reflected, rules })}`);
  const text = (await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8')).replace(/\r\n/g, '\n');
  const line = text.split('\n').find(entry => entry.includes(`| ${rules[0]} |`));
  // 決まりにしたのは、書いて答えた問いのどれかの 1 文（reflect の案内の最初の 1 件。候補の無い問いにも「書いて答える」で答えている）。
  assert.match(line, /画面の言葉 [0-9a-f]{12} ISS-\d+ の答え/, line);
  assert.equal(cellsOf(line)[4], '提案', '状態は提案のまま（書いた人の ○ と数えるので、もう一度は聞かない）');
});

// ---- 半角の縦棒を含む答え: 案内の文は、表のセルにそのまま入れられる形で出る ----
test('半角の「|」を含む文を「直して書く」で答えた時と、「ほかの人に聞く」の名前に書いた時: 取り込みの案内も requirements reflect の案内も、表のセルにそのまま入れられる形（\\|）で出て、そのまま写して承認できる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const TEXT = '部署は A|B の 2 通りで、課長だけが見られる', NAME = '総務の佐藤|鈴木さん';
  const [access] = await idsOf(root, title => title.startsWith('非機能の観点「権限」'));
  const [kept] = await idsOf(root, title => title.startsWith('非機能の観点「保持と削除」'));
  const dir = join(root, SET);
  const screen = (await screens(dir)).find(entry => entry.sheet.answerer === REQUESTER);
  const payload = exportOf(screen, { round: 1, answer: (question, person) => (question.id === access ? { choice: 'free', text: TEXT } : question.id === kept ? { choice: 'ask', text: '', who: NAME } : defaultAnswer(question, person)) });
  const file = join(root, 'export-pipe.json');
  await writeFile(file, JSON.stringify(payload), 'utf8');
  const result = await importAnswerExport(root, { file, tier: 2 });
  const { pendingReflect } = await import('../tools/lib/requirements-reflect.mjs');
  assert.deepEqual(await pendingReflect(root, { tier: 2 }), result.reflect, 'requirements reflect の案内は、取り込みの出力と同じ');
  const textOf = (kind, question) => result.reflect.filter(item => item.kind === kind && item.question === question && item.row).map(item => item.text);
  assert.deepEqual(textOf('heavy-answer', access), ['部署は A\\|B の 2 通りで、課長だけが見られる'], '観点の値の案内');
  assert.deepEqual(textOf('answer', access), ['決定（部署は A\\|B の 2 通りで、課長だけが見られる）'], '未決を閉じる案内');
  assert.deepEqual(textOf('ask', kept), ['総務の佐藤\\|鈴木さん'], '答える人の案内');
  for (const item of result.reflect) assert.ok(!/(?<!\\)\|/.test(item.text) || /^\|.*\|$/.test(item.text.trim()), `表にそのまま入る: ${item.kind} ${item.text}`);
  await reflectImport(root, dir, { result, payload });
  await writeRequirementViews(dir, { tier: 2 });
  const errors = (await checkRequirementSet(dir, { tier: 2 })).errors.filter(entry => /unknown-answerer|stopping-row-unseen/.test(entry.code)).map(entry => `${entry.code} ${entry.id}`);
  assert.deepEqual(errors, [], '列がずれた時の失敗が出ない');
  const next = (await screens(dir)).filter(entry => entry.data?.qs.length).map(entry => [entry.sheet.answerer, entry.data.qs.map(question => question.id)]);
  assert.deepEqual(next, [[NAME, [kept]]], '次の画面は、名前を書かれた人だけ');
  void created;
});

// ---- 骨子で決まった聞く相手が、展開した未決の答える人になる ----
test('骨子の 1 枚で、気になった点に「分からない・ほかの人に聞く」と答えて補足に聞く相手を名指しした時と、まだ決まっていないことの聞く相手が骨子に出ている人の時: 展開した未決は、最初からその人の画面に（気になった点は候補つきで）出て、依頼した人の画面には出ない。1 回で承認できる', async t => {
  const root = await project(t);
  const CONCERN = '経理課長の承認は、このアプリの中で行いますか', OPEN = '売上のテーブルが更新される時刻はいつか';
  const KEIRI = '経理課長', TANAKA = '情報システムの田中さん';
  const outline = { ...WITH_PEOPLE, concerns: [{ question: CONCERN, options: [{ label: '中で承認する' }, { label: '外で承認する' }] }], open: [...OUTLINE.open, { text: OPEN, ask: TANAKA }] };
  // 気になった点の最後の選択肢が「分からない・ほかの人に聞く」。補足に、聞く相手を書く。
  const created = await throughExpand(root, { outline, sheet: { choices: { 'C-01': 2 }, notes: { 'C-01': `${KEIRI}に聞いてほしいです。` } } });
  const rows = (await issueRows(root)).map(cellsOf);
  const concern = rows.find(cells => cells[0].includes(CONCERN)), open = rows.find(cells => cells[0].includes(OPEN));
  assert.ok(concern && open, rows.map(cells => cells[0]).join('／'));
  assert.deepEqual([concern[4], open[4]], [KEIRI, TANAKA], '答える人');
  // 題は問いの文だけ。経緯（骨子で何と答えたか・聞く相手）は、困ることに残る。
  assert.deepEqual([concern[0], open[0]], [`${CONCERN}（骨子の未決）`, `${OPEN}（骨子の未決）`], '題');
  const HISTORY = `依頼した人は、骨子の 1 枚のこの点に『分からない・ほかの人に聞く。${KEIRI}に聞いてほしいです。』と答えました（聞く相手: ${KEIRI}）`;
  assert.ok(concern[6].includes(HISTORY), concern[6]);
  assert.ok(open[6].includes(`骨子の 1 枚の「まだ決まっていないこと」に出した事です（聞く相手: ${TANAKA}）`), open[6]);
  assert.ok(concern[7].includes('中で承認する') && concern[7].includes('外で承認する') && !concern[7].includes('分からない'), `候補: ${concern[7]}`);
  await aiFill(root, 2);
  const first = Object.fromEntries((await screens(join(root, SET))).filter(entry => entry.data).map(entry => [entry.sheet.answerer, entry.data.qs]));
  const shownTo = id => Object.entries(first).filter(([, qs]) => qs.some(question => question.id === id)).map(([person]) => person);
  assert.deepEqual([shownTo(concern[1]), shownTo(open[1])], [[KEIRI], [TANAKA]], '最初から、その人の画面にだけ出る');
  assert.deepEqual(first[KEIRI].find(question => question.id === concern[1]).cands.map(choice => choice.text).sort(), ['中で承認する', '外で承認する'].sort(), '候補つき');
  assert.ok(!Object.values(first).flat().some(question => /に聞いてよいですか/.test(question.text)), '聞いてよいかは聞かない（依頼した人が骨子で見て合意した人）');
  const card = first[KEIRI].find(question => question.id === concern[1]);
  assert.equal(card.text, CONCERN, '画面の問いの文は、問いだけ');
  assert.ok(JSON.stringify(card).includes(HISTORY), 'その人の画面で、依頼した人が骨子で何と答えたかが分かる');
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.deepEqual(people(rounds).map(names => [...names].sort()), [[REQUESTER, KEIRI, TANAKA].sort()]);
});

test('前の版の題（「骨子で気になった点「…」: 骨子の合意で「…」を選んだ（聞く相手: 未定）」「骨子でまだ決まっていないこと「…」（聞く相手: …）」）のままの未決の行でも、今までどおり読めて、1 回で承認できる', async t => {
  const root = await project(t);
  const CONCERN = '経理課長の承認は、このアプリの中で行いますか', OPEN = '売上のテーブルが更新される時刻はいつか';
  const outline = { ...OUTLINE, concerns: [{ question: CONCERN, options: [{ label: '中で承認する' }, { label: '外で承認する' }] }], open: [...OUTLINE.open, { text: OPEN, ask: REQUESTER }] };
  const created = await throughExpand(root, { outline, sheet: { choices: { 'C-01': 2 } } });
  // 前の版の展開が書いた題に戻す（題の終わりの印は同じ）。
  const path = join(root, SET, '30-未決.md');
  const OLD = { [CONCERN]: `骨子で気になった点「${CONCERN}」: 骨子の合意で「分からない・ほかの人に聞く」を選んだ（聞く相手: 未定）`, [OPEN]: `骨子でまだ決まっていないこと「${OPEN}」（聞く相手: ${REQUESTER}）` };
  let text = await readFile(path, 'utf8');
  for (const [now, old] of Object.entries(OLD)) { assert.ok(text.includes(`| ${now}（骨子の未決） |`), now); text = text.replace(`| ${now}（骨子の未決） |`, `| ${old}（骨子の未決） |`); }
  await writeFile(path, text);
  await aiFill(root, 2);
  const shown = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER).data.qs.map(question => question.text);
  for (const old of Object.values(OLD)) assert.ok(shown.includes(old), `前の版の題の問いが画面に出る: ${shown.join('／')}`);
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.deepEqual(people(rounds), [[REQUESTER]]);
});

test('2 件目からの依頼で、骨子で決まった新しい聞く相手が答える人の表に無い時: 展開の出力の askToAdd に出て、点検が unknown-answerer で止める。表にその人の行を足すと、その人の画面に問いが出て、聞いてよいかは聞かない', async t => {
  const root = await project(t);
  await createThroughBrief(root, { title: '在庫の一覧', summary: '在庫の一覧を見るアプリを作りたい。', workload: ['rich-app'], tier: '2' });
  await fillRequirementTemplate(root, { tier: 2 });
  const CONCERN = '経理課長の承認は、このアプリの中で行いますか', KEIRI = '経理課長';
  const outline = { ...WITH_PEOPLE, concerns: [{ question: CONCERN, options: [{ label: '中で承認する' }, { label: '外で承認する' }] }] };
  const created = await throughExpand(root, { outline, sheet: { choices: { 'C-01': 2 }, notes: { 'C-01': `${KEIRI}に聞いてほしいです。` } } });
  // 展開の出力（道具が画面に出す JSON）から、足す人の一覧を読む。
  const printed = console.log.mock.calls.map(call => String(call.arguments[0])).filter(text => text.includes('"askToAdd"')).at(-1) ?? '{}';
  const askToAdd = JSON.parse(printed.slice(printed.indexOf('{'))).askToAdd ?? [];
  assert.ok(askToAdd.some(entry => entry.name === KEIRI), `askToAdd: ${JSON.stringify(askToAdd)}`);
  const row = (await issueRows(root)).map(cellsOf).find(cells => cells[0] === `${CONCERN}（骨子の未決）`);
  assert.equal(row[4], KEIRI, '答える人');
  await aiFill(root, 2);
  const dir = join(root, SET);
  const unknown = async () => (await checkRequirementSet(dir, { tier: 2 })).errors.filter(entry => entry.code === 'unknown-answerer' && entry.id === row[1]).length;
  assert.equal(await unknown(), 1, '表に無い間は、点検が止める');
  // AI の役: askToAdd のとおりに、答える人の表にその人の行を足す。
  const path = join(dir, '00-目的と範囲.md'), text = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
  const table = /^\| 呼び名 \| 答える範囲 \|[^\n]*\n\|[-| ]+\|\n(?:\|[^\n]*\n)*/m.exec(text);
  assert.ok(table, '答える人の表');
  const columns = cellsOf(table[0].split('\n')[0]).length;
  await writeFile(path, text.replace(table[0], `${table[0]}| ${[KEIRI, askToAdd.find(entry => entry.name === KEIRI).asks.join('、'), '回答の画面', ...Array(Math.max(0, columns - 3)).fill('—')].slice(0, columns).join(' | ')} |\n`));
  await writeRequirementViews(dir, { tier: 2 });
  assert.equal(await unknown(), 0, '足した後');
  const shown = Object.fromEntries((await screens(dir)).filter(entry => entry.data).map(entry => [entry.sheet.answerer, entry.data.qs]));
  assert.ok(shown[KEIRI]?.some(question => question.id === row[1]), `その人の画面に出る: ${Object.keys(shown).join('・')}`);
  assert.ok(!Object.values(shown).flat().some(question => /に聞いてよいですか/.test(question.text)), '聞いてよいかは聞かない');
});

test('board の承認の一覧: 骨子の直しの残りの理由を渡すと、ほかに止める物が無いまとまりも「承認できる」と言わない（承認の 1 枚・まとまりの承認の判定と同じ）', async t => {
  const { listApprovalSheets, readAnswerImportRecordText } = await import('../tools/lib/requirements-views.mjs');
  const { readRequirementSources } = await import('../tools/lib/requirements-model.mjs');
  const { createRequirementAnswers } = await import('../tools/lib/project-board-answers.mjs');
  const root = await project(t);
  const created = await throughExpand(root, { outline: VIEW_ONLY });
  await aiFill(root, 2);
  await converge(root, created, { limit: 1, beforeApprove: async () => {
    const dir = join(root, SET);
    const options = { tier: 2, answerImportRecord: await readAnswerImportRecordText(dir) };
    const files = await readRequirementSources(dir);
    assert.deepEqual(listApprovalSheets(files, options).map(entry => entry.canApprove), [true], '止める物が無い時');
    assert.deepEqual(listApprovalSheets(files, { ...options, briefAmendStops: ['AI が直す事（人には聞き直しません）: 合成の理由'] }).map(entry => entry.canApprove), [false], '骨子の直しの残りがある時');
    // board の口は、案件の依頼の記録から残りを数えて渡す（この案件には残りが無いので、承認の 1 枚と同じ「承認できる」）。
    assert.deepEqual((await createRequirementAnswers(root).summary()).approvals.map(entry => entry.canApprove), [true]);
  } });
});

// ---- あら絵の直しの違い: 列の違いを先に出し、列の違いだけで変わった行は並べない ----
test('あら絵に列を 1 つ足しただけの時: 違いは「足した列」だけ（行は並べない）。中身の変わった行・足した行・消した行は、列が変わっていても今までどおり出す。前と後の全文は残る', async () => {
  const { outlineDifferences } = await import('../tools/lib/intake-brief-outline.mjs');
  const base = { ...OUTLINE, sketch: { caption: '承認待ちの訂正の申請', columns: ['受注番号', '訂正前', '訂正後'], rows: [['A-1023', '120,000', '102,000'], ['A-1040', '58,000', '85,000'], ['A-1051', '9,000', '9,900']] } };
  const sketchOf = (before, after) => outlineDifferences(before, after).differences.find(entry => entry.field === 'sketch');
  // 列を 1 つ足しただけ（どの行も、前からある列の値は同じ）。
  const wider = { ...base, sketch: { ...base.sketch, columns: [...base.sketch.columns, '前年の 6 月'], rows: base.sketch.rows.map((row, index) => [...row, `${index + 1}00`]) } };
  const added = sketchOf(base, wider);
  assert.deepEqual([added.shownAdded, added.shownRemoved], [['足した列: 前年の 6 月（値: 100・200・300）'], []]);
  assert.ok(added.before.includes('行: A-1023・120,000・102,000') && added.after.includes('行: A-1023・120,000・102,000・100'), '前と後の全文は残る');
  // 列を 1 つ消しただけ。
  assert.deepEqual([sketchOf(wider, base).shownAdded, sketchOf(wider, base).shownRemoved], [[], ['消した列: 前年の 6 月']]);
  // 列を足し、行の中身も 1 つ変え、行を 1 つ足し、行を 1 つ消した時: 列の違いに続けて、その行は全部出す。
  const mixed = { ...base, sketch: { ...base.sketch, columns: [...base.sketch.columns, '前年の 6 月'], rows: [['A-1023', '120,000', '99,000', '100'], ['A-1040', '58,000', '85,000', '200'], ['A-1077', '1,000', '2,000', '400']] } };
  const both = sketchOf(base, mixed);
  assert.deepEqual(both.shownAdded, ['足した列: 前年の 6 月（値: 100・200・400）', '行: A-1023・120,000・99,000・100', '行: A-1077・1,000・2,000・400']);
  assert.deepEqual(both.shownRemoved, ['行: A-1023・120,000・102,000', '行: A-1051・9,000・9,900']);
  // 列が変わっていない時は、今までどおり（変わった行だけ）。
  const changed = { ...base, sketch: { ...base.sketch, rows: [['A-1023', '120,000', '99,000'], ...base.sketch.rows.slice(1)] } };
  assert.deepEqual([sketchOf(base, changed).shownAdded, sketchOf(base, changed).shownRemoved], [['行: A-1023・120,000・99,000'], ['行: A-1023・120,000・102,000']]);
});

test('骨子の 1 枚の気になった点で、名前のボタンを押した時: 「分からない・ほかの人に聞く」が選ばれ、補足に「（名前）に聞いてほしい」が入り、展開した未決の答える人がその人になる', async t => {
  const root = await project(t);
  const CONCERN = '経理課長の承認は、このアプリの中で行いますか', KEIRI = '経理課長';
  const outline = { ...WITH_PEOPLE, concerns: [{ question: CONCERN, options: [{ label: '中で承認する' }, { label: '外で承認する' }] }] };
  // 先に 1 つ目の選択肢を選んでから、名前のボタンを押す（押すと、選択肢が替わる）。
  await throughExpand(root, { outline, sheet: { choices: { 'C-01': 0 }, press: [{ item: 'C-01', name: KEIRI }] } });
  const row = (await issueRows(root)).map(cellsOf).find(cells => cells[0] === `${CONCERN}（骨子の未決）`);
  assert.ok(row, '「分からない・ほかの人に聞く」が選ばれ、未決が立つ');
  assert.equal(row[4], KEIRI, '答える人');
  assert.ok(row[6].includes(`『分からない・ほかの人に聞く。${KEIRI}に聞いてほしい』と答えました（聞く相手: ${KEIRI}）`), row[6]);
});

test('骨子の直しに「書き直す」と答えて文を書いた時: 未決を閉じる案内の状態の文は「決定（書き直す: 書いた文）」で、取り込みの出力と requirements reflect で同じ。写すと、書いた文が未決の状態に残る', async t => {
  const { pendingReflect } = await import('../tools/lib/requirements-reflect.mjs');
  const root = await project(t);
  await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const WRITTEN = '取り下げは、承認の前の申請だけにする｜A|B';
  const dir = join(root, SET);
  const screen = (await screens(dir)).find(entry => entry.sheet.answerer === REQUESTER);
  const amended = screen.data.qs.filter(question => question.amend === true).map(question => question.id);
  assert.ok(amended.length >= 1);
  const answer = (question, person) => {
    const rewrite = question.amend === true ? question.cands.find(choice => choice.text.startsWith('書き直す')) : null;
    return rewrite ? { choice: rewrite.label, text: WRITTEN } : defaultAnswer(question, person);
  };
  const payload = exportOf(screen, { answer, round: 1 });
  const file = join(root, 'export-rewrite.json');
  await writeFile(file, JSON.stringify(payload), 'utf8');
  const result = await importAnswerExport(root, { file, tier: 2 });
  const closing = items => items.filter(item => item.kind === 'answer' && amended.includes(item.row)).map(item => [item.row, item.text]);
  const expected = amended.map(id => [id, `決定（書き直す: ${WRITTEN.replaceAll('|', '\\|')}）`]);
  assert.deepEqual(closing(result.reflect), expected, '取り込みの出力');
  assert.deepEqual(closing(await pendingReflect(root, { tier: 2 })), expected, 'requirements reflect');
  await reflectImport(root, dir, { result, payload });
  const rows = (await issueRows(root)).map(cellsOf).filter(cells => amended.includes(cells[1]));
  assert.deepEqual(rows.map(cells => cells.at(-1)), expected.map(([, text]) => text), '未決の状態に、書いた文が残る');
  assert.deepEqual(closing(await pendingReflect(root, { tier: 2 })), [], '写した後は、閉じる案内が残らない');
  assert.deepEqual((await checkRequirementSet(dir, { tier: 2 })).errors.filter(entry => entry.code === 'answer-not-reflected' && amended.includes(entry.id)), [], '点検も、写した物と数える');
});

// ---- 1 つの問いが 2 つの事を聞く観点: 片方を「使い始める前までに決める」と言い切る候補と、残りの 1 行 ----
const SPLIT_ASPECTS = ['機密と出力', '監査・法規', '保持と削除', '配備先と実行の権限'];
const SPLIT_END = /は、使い始める前までに決める（それまでは、[^（）]+）$/;
const splitOf = async root => Object.fromEntries(await Promise.all(SPLIT_ASPECTS.map(async aspect => [aspect, (await idsOf(root, title => title.startsWith(`非機能の観点「${aspect}」`)))[0]])));
// 4 つの観点の問いに「片方は、使い始める前までに決める」の候補で答える（ほかの問いは既定の答え）。only は、その候補で答える観点。
const splitAnswer = (ids, only = SPLIT_ASPECTS) => (question, person) => {
  const aspect = only.find(name => ids[name] === question.id);
  const later = aspect ? question.cands.find(choice => SPLIT_END.test(choice.text)) : null;
  return later ? { choice: later.label, text: '' } : defaultAnswer(question, person);
};
const restRows = async root => (await issueRows(root)).map(cellsOf).filter(cells => /の残り: .*（後で決める残り）$/.test(cells[0]));
const laterOf = async (root, created) => (await requirementApprovalStatus(root, (await readIntakeManifest(root, created.id)).artifacts.requirementPath));

test('4 つの観点とも「片方は、使い始める前までに決める」と答えた時: 選んだ文が値になり、残りは道具の文の 1 行で未決の一覧に入り、1 回の画面で承認できる。使い始める前の関門は、残りが決まるまで止まる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const ids = await splitOf(root);
  for (const aspect of SPLIT_ASPECTS) {
    assert.ok(ids[aspect], `${aspect} の問いがある`);
    assert.equal(INTAKE_ASPECT_QUESTIONS[aspect].candidates.filter(text => SPLIT_END.test(text)).length, 1, `${aspect}: 「片方は後で」の候補は 1 つ`);
  }
  const { result } = await importOnce(root, REQUESTER, splitAnswer(ids), 'split');
  const guided = result.reflect.filter(item => item.kind === 'split-rest');
  assert.deepEqual(guided.map(item => item.question).sort(), Object.values(ids).sort(), `残りの行の案内が、観点ごとに 1 件: ${JSON.stringify(result.reflect.map(item => [item.kind, item.question]))}`);
  const values = (await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8')).split('\n').map(cellsOf);
  for (const aspect of SPLIT_ASPECTS) {
    const candidate = INTAKE_ASPECT_QUESTIONS[aspect].candidates.find(text => SPLIT_END.test(text));
    assert.equal(values.find(cells => cells[2] === aspect)[3], candidate, `${aspect}: 選んだ文がそのまま値になる`);
  }
  const rows = await restRows(root);
  assert.equal(rows.length, 4, '残りの行が 4 つ');
  assert.equal(new Set(rows.map(cells => cells[1])).size, 4, '残りの行の ID は別々');
  for (const cells of rows) {
    assert.deepEqual([cells[2], cells[4], cells[5], cells.at(-1)], ['止めない', REQUESTER, '使い始める前', '未決'], `承認・答える人・決める時・状態: ${cells[0]}`);
    assert.match(cells[7], /^A: .+。B: .+/, '候補がある');
    assert.ok(guided.some(item => item.text.trim() === `| ${cells.join(' | ')} |`), '行は、案内の文のまま');
  }
  const status = await laterOf(root, created);
  assert.deepEqual([status.canApprove, status.laterUnconfirmed.length, status.reasons], [true, 0, []], '1 回の画面で承認できる（「後で決めてよいか」の ○ は求めない）');
  // それまでの扱いは、答えた人が候補の文で選んだ物なので、承認の 1 枚で AI の案と言わない（書き落とした答えの残りは、案と言う）。
  const approvalSheet = (await readdir(join(root, SET, '表示'))).find(name => /^承認の1枚-.*\.md$/.test(name));
  const openTable = (await readFile(join(root, SET, '表示', approvalSheet), 'utf8')).split('## まだ答えの無い問い')[1].split('\n## ')[0];
  for (const cells of rows) assert.ok(openTable.split('\n').some(line => line.includes(`| ${cells[1]} |`) && !line.includes('（AI か道具の案）')), `${cells[1]}: ${openTable}`);
  // 関門: 画面の承認（試作を見て）は止めず、使い始める前の確かめは、4 つとも止める。
  assert.deepEqual(await deferredIssuesDueAt(root, 'ui-mock'), []);
  const due = await deferredIssuesDueAt(root, 'production-deploy');
  assert.deepEqual(due.map(entry => [entry.id, entry.when, entry.row, entry.person]).sort(), rows.map(cells => [cells[1], '使い始める前', 'open', REQUESTER]).sort());
  // 残りの問いに画面で答えると、その 1 つは関門から外れる。
  const [first] = rows;
  const next = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER && entry.data?.qs.some(question => question.id === first[1]));
  assert.equal(next, undefined, '残りの問いは、使い始める前までは、答える所に出ない');
  // 使い始める前の関門の案内のとおり、AI が決める時を「作る前」に直すと、答えた人の画面に出る。
  assert.equal(await editRow(join(root, SET), first[1], cells => { cells['決める時'] = '作る前'; }, { only: '30-未決.md' }), 1);
  await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.ok((await screens(join(root, SET))).some(entry => entry.sheet.answerer === REQUESTER && entry.data?.qs.some(question => question.id === first[1])), '決める時を直すと、答えた人の画面に出る');
  await importOnce(root, REQUESTER, defaultAnswer, 'split-rest');
  assert.ok(!(await deferredIssuesDueAt(root, 'production-deploy')).some(entry => entry.id === first[1]), '答えた残りは、関門から外れる');
});

test('残りの行を写し忘れた時: 承認を止め、どの行を足すかを言う。足すと承認できる。行が無くても、使い始める前の関門は止まる', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const ids = await splitOf(root), dir = join(root, SET);
  const screen = (await screens(dir)).find(entry => entry.sheet.answerer === REQUESTER && entry.data?.qs.length);
  const payload = exportOf(screen, { answer: splitAnswer(ids, ['保持と削除']), round: 1 });
  const file = join(root, 'export-forgot.json');
  await writeFile(file, JSON.stringify(payload), 'utf8');
  const result = await importAnswerExport(root, { file, tier: 2 });
  const rest = result.reflect.filter(item => item.kind === 'split-rest');
  assert.equal(rest.length, 1, '残りの行の案内は 1 件');
  await reflectImport(root, dir, { result: { ...result, reflect: result.reflect.filter(item => item.kind !== 'split-rest') }, payload });
  await writeRequirementViews(dir, { tier: 2 });
  const status = await laterOf(root, created);
  assert.equal(status.canApprove, false, '残りの行が無い間は承認できない');
  assert.ok(status.reasons.some(reason => reason.includes('後で決める残り') && reason.includes(ids['保持と削除'])), `止めの文に、足す行がある: ${JSON.stringify(status.reasons)}`);
  const due = await deferredIssuesDueAt(root, 'production-deploy');
  assert.deepEqual(due.map(entry => [entry.row, entry.when]), [['missing', '使い始める前']], '行が無くても、関門は止まる');
  // requirements reflect も、同じ 1 行を案内する。
  const { pendingReflect } = await import('../tools/lib/requirements-reflect.mjs');
  const pending = (await pendingReflect(root, { tier: 2 })).filter(item => item.kind === 'split-rest');
  assert.deepEqual(pending.map(item => item.text), rest.map(item => item.text), 'requirements reflect の案内も同じ行');
  await reflectImport(root, dir, { result: { ...result, reflect: rest }, payload, link: false });
  await writeRequirementViews(dir, { tier: 2 });
  assert.equal(await canApproveNow(root, created), true, '行を足すと承認できる');
  assert.deepEqual((await pendingReflect(root, { tier: 2 })).filter(item => item.kind === 'split-rest'), [], '足した後は案内が消える');
});

test('残りの行の抜け道: 題・仮の答え・答える人を変えた行、答え直して消えた答え、候補を選んでいないのに足した行は、「後で決めてよいか」の ○ を求める', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const ids = await splitOf(root), dir = join(root, SET);
  await importOnce(root, REQUESTER, splitAnswer(ids, ['保持と削除']), 'hatch');
  const [row] = await restRows(root);
  const id = row[1];
  const laterIds = async () => (await laterOf(root, created)).laterUnconfirmed.map(entry => entry.id);
  // 重い問いにする（戻せない）。道具の文のままなら、○ を求めない。
  const set = async edit => { assert.equal(await editRow(dir, id, edit, { only: '30-未決.md' }), 1); await writeRequirementViews(dir, { tier: 2 }); };
  await set(cells => { cells['戻せるか'] = '戻せない'; });
  assert.deepEqual(await laterIds(), [], '道具の文のままの行は、○ を求めない');
  assert.equal(await canApproveNow(root, created), true);
  const column = '仮の答え（おすすめ）と理由';
  // 仮の答えの頭を変えた行。
  await set(cells => { cells[column] = `全部消す。${cells[column]}`; });
  assert.deepEqual(await laterIds(), [id], '仮の答えを変えた行は ○ を求める');
  await set(cells => { cells[column] = cells[column].replace(/^全部消す。/, ''); });
  assert.deepEqual(await laterIds(), []);
  // 別の人の答え（答える人を、答えていない人にした行）。
  await set(cells => { cells['答える人'] = '経理課長'; });
  assert.deepEqual(await laterIds(), [id], '答えていない人の行は ○ を求める');
  await set(cells => { cells['答える人'] = REQUESTER; });
  assert.deepEqual(await laterIds(), []);
  // 決める時を変えた行。
  await set(cells => { cells['決める時'] = '試作を見て'; });
  assert.deepEqual(await laterIds(), [id], '決める時を変えた行は ○ を求める');
  await set(cells => { cells['決める時'] = '使い始める前'; });
  // 題を変えた行。
  const title = row[0];
  await set(cells => { cells['決めること'] = cells['決めること'].replace('の残り: ', 'の残り: 念のため、'); });
  assert.deepEqual(await laterIds(), [id], '題を変えた行は ○ を求める');
  await set(cells => { cells['決めること'] = title; });
  assert.deepEqual(await laterIds(), []);
  // 答え直して、別の候補にした時（最も後の答えだけが答え）。
  await editRow(dir, ids['保持と削除'], cells => { cells['状態'] = '未決'; }, { only: '30-未決.md' });
  await writeRequirementViews(dir, { tier: 2 });
  const again = (await screens(dir)).find(entry => entry.sheet.answerer === REQUESTER && entry.data?.qs.some(question => question.id === ids['保持と削除']));
  assert.ok(again, '開き直した観点の問いが画面に出る');
  // 残りの行の印（後で決めてよいかの ○）は付けずに、観点の問いだけ答え直す。
  assert.ok(again.data.ai.some(row => row.id === id && row.markable), '重い残りの行は、画面で印を付けられる');
  const payload = exportOf(again, { answer: (question, person) => (question.id === ids['保持と削除'] ? { choice: question.cands.find(choice => !SPLIT_END.test(choice.text)).label, text: '' } : defaultAnswer(question, person)), round: 2 });
  payload.marks = payload.marks.map(mark => (mark.id === id ? { ...mark, mark: null } : mark));
  const file = join(root, 'export-hatch-again.json');
  await writeFile(file, JSON.stringify(payload), 'utf8');
  const result = await importAnswerExport(root, { file, tier: 2 });
  assert.deepEqual([result.status, result.rejected, result.conflicts], ['imported', [], []]);
  await reflectImport(root, dir, { result, payload });
  await writeRequirementViews(dir, { tier: 2 });
  assert.deepEqual(await laterIds(), [id], '答え直して消えた答えでは、○ を求める');
  assert.deepEqual(await deferredIssuesDueAt(root, 'production-deploy'), [], '答え直した後は、関門にも掛からない（最も後の答えだけ）');
});

test('候補を選んでいないのに、残りの行だけを足した時: 「後で決めてよいか」の ○ を求める', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const ids = await splitOf(root), dir = join(root, SET);
  await importOnce(root, REQUESTER, defaultAnswer, 'no-split');
  assert.equal(await canApproveNow(root, created), true, '候補を選ばなければ、今までどおり承認できる');
  assert.deepEqual(await restRows(root), [], '残りの行は足されない');
  const sources = await readRequirementSources(dir);
  const made = splitRestRow(parseRequirementSet(sources), '保持と削除', { answerer: REQUESTER, decider: REQUESTER }).replace('| 戻せる |', '| 戻せない |');
  const path = join(dir, '30-未決.md'), lines = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n').split('\n');
  const last = lines.findLastIndex(line => /^\| [^|\n]* \| ISS-\d+ \|/.test(line));
  await writeFile(path, [...lines.slice(0, last + 1), made, ...lines.slice(last + 1)].join('\n'));
  await writeRequirementViews(dir, { tier: 2 });
  const status = await laterOf(root, created);
  assert.deepEqual(status.laterUnconfirmed.map(entry => entry.id), [cellsOf(made)[1]], '○ を求める');
  assert.equal(status.canApprove, false);
  assert.ok(ids['保持と削除']);
});

test('2 つの事を聞く問いで、決まっている方が候補の文と違う時: 候補の文を写して、そこだけ直した答えが、そのまま値になり、残りは同じ 1 行で後に残る。残りの文も直した答えでは、残りの行を足さない', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const ids = await splitOf(root), K = '保持と削除';
  // 写した文から読点を落としても、残りの文と見る。
  const written = INTAKE_ASPECT_QUESTIONS[K].split.candidate.replace('7 年残す', '5 年残す').replace('は、使い始める前', 'は使い始める前');
  assert.match(written, /^5 年残す。.+は使い始める前までに決める（それまでは、消さない）$/, '材料の確かめ');
  const { result } = await importOnce(root, REQUESTER, (question, person) => (question.id === ids[K] ? { choice: 'free', text: written } : defaultAnswer(question, person)), 'edited');
  assert.equal(result.reflect.filter(item => item.kind === 'split-rest').length, 1, '残りの行の案内が 1 件');
  const values = (await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8')).split('\n').map(cellsOf);
  assert.equal(values.find(cells => cells[2] === K)[3], written, '直した文が値になる');
  assert.equal((await restRows(root)).length, 1);
  const status = await laterOf(root, created);
  assert.deepEqual([status.canApprove, status.reasons], [true, []], '1 回の画面で承認できる');
  assert.equal((await deferredIssuesDueAt(root, 'production-deploy')).length, 1, '使い始める前の確かめは、残りが決まるまで止める');
  assert.deepEqual(await deferredIssuesDueAt(root, 'ui-mock'), []);
});

test('回答の画面: 2 つの事を聞く観点の問いで「どれでもない・直して書く」か「片方は後で」の候補を選ぶと、片方だけ決まっている時の答え方を案内し、文を写すボタンを出す（ほかの問いには出さない）', async t => {
  const root = await project(t);
  await throughExpand(root, {});
  await aiFill(root, 2);
  const ids = await splitOf(root);
  const [cost] = await idsOf(root, title => title.startsWith('非機能の観点「費用」'));
  const screen = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER);
  const HINT = '2 つの事を聞いています。片方だけが決まっている時は、', COPY = 'この文を写して、決まっている方だけを直す';
  for (const [target, shown] of [[ids['配備先と実行の権限'], true], [cost, false]]) {
    const dom = runAnswerPage(await readFile(join(root, SET, '表示', screen.sheet.page), 'utf8'));
    dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと')?.click();
    const section = dom.document.getElementById('s-qs');
    const radio = value => dom.find(section, node => node.tagName === 'input' && node.getAttribute('type') === 'radio' && node.getAttribute('name') === `q-${target}` && node.getAttribute('value') === value);
    for (let step = 0; step < screen.data.qs.length && !radio('free'); step += 1) dom.byText(section, 'button', '次の問い')?.click();
    assert.ok(radio('free'), `問い ${target} が画面にある`);
    assert.ok(!section.textContent.includes(HINT), '選ぶ前は出さない');
    radio('free').click();
    assert.equal(section.textContent.includes(HINT), shown, `「直して書く」の案内: ${target}`);
    if (!shown) { assert.equal(dom.byText(section, 'button', COPY) ?? null, null); continue; }
    // 候補を選んだ時: その文のとおりの時だけ選ぶ事と、補足では直らない事を言う。
    const later = screen.data.qs.find(question => question.id === target).cands.find(choice => SPLIT_END.test(choice.text));
    radio(later.label).click();
    assert.match(section.textContent, /この文のとおりの時だけ、選んでください。.*補足に書いただけでは、答えは上の文のままです/);
    // ボタン: 「直して書く」に変わり、文が下の欄に入る。残りの文がある間は、残す事を案内する。
    dom.byText(section, 'button', COPY).click();
    const area = dom.find(section, node => node.tagName === 'textarea');
    assert.deepEqual([radio('free').checked, area.value], [true, later.text]);
    assert.match(section.textContent, /は、使い始める前までに決める（それまでは、.+）」は、そのまま残してください/);
  }
});

// ---- 2 人とも知らない問い: 前の人の「分からない」を見せ、決める人に出口を出す ----
const LONG_NOTE = `会社の決まりは、私は知りません。${'情報システムでは決めていない事で、経理か依頼した人に聞いてもらうのが早いと思います。'.repeat(3)}`;
const otherScreen = async root => (await screens(join(root, SET))).find(entry => entry.sheet.answerer !== REQUESTER && entry.data?.qs.some(question => question.kind === 'ISS' && !question.amend && !question.noAsk));
const pageOf = async (root, screen, id) => {
  const dom = runAnswerPage(await readFile(join(root, SET, '表示', screen.sheet.page), 'utf8'));
  dom.byText(dom.document.getElementById('nav'), 'button', '答えてほしいこと')?.click();
  const section = dom.document.getElementById('s-qs');
  const radio = value => dom.find(section, node => node.tagName === 'input' && node.getAttribute('type') === 'radio' && node.getAttribute('name') === `q-${id}` && node.getAttribute('value') === value);
  for (let step = 0; step < screen.data.qs.length && !radio('unknown'); step += 1) dom.byText(section, 'button', '次の問い')?.click();
  assert.ok(radio('unknown'), `問い ${id} が画面にある`);
  return { dom, section, radio };
};

test('2 人とも知らない形: A が「分からない」と答えて B を選ぶと、B の画面に A の答えと出口の文が出て、B が決めて 2 回で承認できる。名前のボタンには「分からない」と答えた人の印が付く', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const first = await otherScreen(root);
  assert.ok(first, '依頼した人でない人の画面に、未決の問いがある');
  const A = first.sheet.answerer, target = first.data.qs.find(question => question.kind === 'ISS' && !question.amend && !question.noAsk).id;
  assert.equal(first.data.qs.find(question => question.id === target).before, undefined, '誰も答えていない間は、これまでの答えは無い');
  await importOnce(root, A, (question, person) => (question.id === target ? { choice: 'ask', who: REQUESTER, text: LONG_NOTE } : defaultAnswer(question, person)), 'unknown-a');
  // B（依頼した人）の画面: A の答えと補足、出口の文。決まった答え・見立ては出さない。
  const second = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER && entry.data?.qs.some(question => question.id === target));
  assert.ok(second, 'B の画面にその問いが出る');
  const asked = second.data.qs.find(question => question.id === target);
  assert.deepEqual(asked.before, [{ person: A, said: `ほかの人に聞く（${REQUESTER}）`, note: LONG_NOTE, passed: true }]);
  assert.match(asked.exit ?? '', /後で決めるなら、「分からない」→「よい（後で決める）」を選びます/, '出口の文');
  for (const other of second.data.qs.filter(question => question.id !== target)) assert.deepEqual([other.before, other.exit], [undefined, undefined], `ほかの問い ${other.id} には出さない`);
  const { dom, section, radio } = await pageOf(root, second, target);
  assert.ok(section.textContent.includes(`${A}: ほかの人に聞く（${REQUESTER}）。「${LONG_NOTE.slice(0, 80)}…」`), '長い補足は 80 字で切る');
  assert.ok(!section.textContent.includes(LONG_NOTE), '切った先は、開くまで出さない');
  dom.byText(section, 'button', '続きを見る').click();
  assert.ok(section.textContent.includes(LONG_NOTE), '「続きを見る」で全部が出る');
  assert.ok(section.textContent.includes(asked.exit), '出口の文が頁に出る');
  // 名前のボタン: A には印が付き、選べる。選ぶと、もう一度聞く事になると出す。
  radio('ask').click();
  const MARKED = `${A}（前に、ほかの人に回しました）`, AGAIN = 'この人は、前にこの問いを決めていません。もう一度聞く事になります。';
  const button = dom.byText(section, 'button', MARKED);
  assert.ok(button, `名前のボタンに印が付く: ${MARKED}`);
  assert.ok(!section.textContent.includes(AGAIN), '選ぶ前は出さない');
  button.click();
  assert.ok(section.textContent.includes(AGAIN), '選ぶと出す');
  // B が決めて、あと 1 回（合わせて 2 回）で承認できる。
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.equal(rounds.length, 1);
  assert.equal(await canApproveNow(root, created), true, '2 回で承認できる');
});

test('知らない人どうしが互いを選び続けた時: どちらの画面にも、必ず出口（決める・後で決める）が出る', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const first = await otherScreen(root);
  const A = first.sheet.answerer, target = first.data.qs.find(question => question.kind === 'ISS' && !question.amend && !question.noAsk).id;
  const ask = who => (question, person) => (question.id === target ? { choice: 'ask', who, text: '私は知りません' } : defaultAnswer(question, person));
  await importOnce(root, A, ask(REQUESTER), 'loop-1');
  const onB = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === REQUESTER).data.qs.find(question => question.id === target);
  assert.ok(onB.exit, 'B の画面に出口の文');
  await importOnce(root, REQUESTER, ask(A), 'loop-2');
  const onA = (await screens(join(root, SET))).find(entry => entry.sheet.answerer === A).data.qs.find(question => question.id === target);
  assert.ok(onA, 'A の画面に戻る');
  assert.deepEqual(onA.before.map(entry => [entry.person, entry.said]), [[REQUESTER, `ほかの人に聞く（${A}）`]], 'B の答えが A の画面に出る');
  assert.equal(onA.noAsk, true, 'もう一度ほかの人には回せない');
  assert.match(onA.returnedText, /決めるか、「分からない」を選んで後で決めるに進んでくだ/, '出口が出る');
  assert.ok(created.id);
});

test('前の回に ？ を付けて、ほかの答える人を 1 人だけ名指しした行: 名指しした本人の画面には出さず、名指しされた人の画面に出す。互いに名指しした時は、依頼した人の画面に出す', async t => {
  const root = await project(t);
  const created = await throughExpand(root, { outline: WITH_PEOPLE, fixed: FIXED, sheet: { notes: { 'S-02': SKETCH_FIX }, how: { 'S-02': 'go' }, choices: { 'W-01': 2, 'W-03': 1 } } });
  await aiFill(root, 2);
  const dir = join(root, SET);
  const mine = (await screens(dir)).find(entry => entry.sheet.answerer === REQUESTER);
  const row = mine.data.ai.find(entry => entry.markable);
  assert.ok(row, '依頼した人の画面に、印を付ける行がある');
  const OTHER = '経理課長';
  const shownTo = async person => ((await screens(dir)).find(entry => entry.sheet.answerer === person)?.data?.ai ?? []).some(entry => entry.id === row.id && entry.markable);
  const before = await shownTo(OTHER);
  const send = async (screen, name, mark, note) => {
    const payload = exportOf(screen, { round: 1 });
    payload.marks = payload.marks.map(entry => (entry.id === row.id ? { ...entry, mark, note } : entry));
    const file = join(root, `export-${name}.json`);
    await writeFile(file, JSON.stringify(payload), 'utf8');
    const result = await importAnswerExport(root, { file, tier: 2 });
    assert.deepEqual([result.status, result.rejected, result.conflicts], ['imported', [], []]);
    // ？ を受けて未決を立てる案内（行を指さない mark）は、名指しされた人の印を待つ間は出ない（出た時は、ここでは写さずに返す）。
    const raise = result.reflect.filter(item => item.kind === 'mark' && !item.row);
    await reflectImport(root, dir, { result: { ...result, reflect: result.reflect.filter(item => !raise.includes(item)) }, payload });
    await writeRequirementViews(dir, { tier: 2 });
    return raise.map(item => item.question);
  };
  const unreflected = async () => (await checkRequirementSet(dir, { tier: 2 })).errors.filter(entry => entry.code === 'answer-not-reflected' && entry.id === row.id).length;
  assert.deepEqual(await send(mine, 'named-1', '？', `${OTHER}に聞いてほしい`), [], '名指しされた人の画面に出るので、未決を立てる案内は出ない（同じ事を、行と未決で 2 回聞かない）');
  assert.equal(await unreflected(), 0, '名指しされた人の印を待つ間は、反映の漏れの失敗にしない');
  assert.ok([...(await laterOf(root, created)).waitingMarks, ...(await laterOf(root, created)).unmarkedHeavy].some(entry => entry.id === row.id), '名指しされた人の印が付くまで、承認を止める');
  assert.deepEqual([await shownTo(REQUESTER), await shownTo(OTHER)], [false, true], `名指しした本人には出さず、名指しされた人に出す（前は ${OTHER} の画面に: ${before}）`);
  // 名指しされた人も ？ を付けて、依頼した人を名指しした時（互いに名指し）: 依頼した人の画面に出す。
  assert.ok((await send((await screens(dir)).find(entry => entry.sheet.answerer === OTHER), 'named-2', '？', `${REQUESTER}に聞いてほしい`)).includes(row.id), '互いに名指しした時は、未決にして決める（誰も知らない行を回し続けない）');
  assert.deepEqual([await shownTo(REQUESTER), await shownTo(OTHER)], [true, false], '互いに名指しした行は、依頼した人の画面に出す');
});

// ---- 道具が依頼から立てた問いの「決める時」を、AI が後ろへ動かした物 ----
// 答える人がまだ答えていないのに、AI が承認の列を「止めない」、決める時を「試作を見て」に書き換えた形にする。
async function movedLater(root, wanted) {
  const dir = join(root, SET), moved = await idsOf(root, wanted);
  for (const id of moved) await editRow(dir, id, row => { row['承認'] = '止めない'; row['決める時'] = '試作を見て'; }, { only: '30-未決.md' });
  await writeRequirementViews(dir, { tier: 2 });
  return moved;
}

test('依頼の問い（重い観点・軽い問い）の決める時を AI が後ろへ動かした時: 画面は「後で決めてよい」の印の行でなく、問いそのものを聞き、1 回の画面で依頼の承認まで進む', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const moved = await movedLater(root, title => title.endsWith('（非機能の観点）') || title.endsWith('（依頼の問い）'));
  assert.ok(moved.length > 6, `重い観点の問いと、軽い依頼の問いを動かした: ${moved.join('、')}`);
  const all = (await screens(join(root, SET))).filter(entry => entry.data);
  const asked = all.flatMap(entry => entry.data.qs.map(question => question.id));
  assert.deepEqual(moved.filter(id => !asked.includes(id)), [], '動かした問いは、どれも画面の問いに出る');
  assert.deepEqual(all.flatMap(entry => entry.data.ai.map(row => row.id)).filter(id => moved.includes(id)), [], '「決めてよい」の印の行は出さない（○ だけでは、依頼の承認が答えと数えない）');
  const { rounds } = await converge(root, created, { limit: 1 });
  assert.equal(rounds.length, 1);
});

test('依頼の問いの決める時を AI が後ろへ動かした後に、答える人が「分からない」の続きで後で決めるを選んだ時: 依頼の承認へ進み、その期限の関門が止める', async t => {
  const root = await project(t);
  const created = await throughExpand(root, {});
  await aiFill(root, 2);
  const [cost] = await movedLater(root, title => title.startsWith('非機能の観点「費用」'));
  await converge(root, created, { limit: 1, answer: (question, person) => (question.id === cost
    ? { choice: 'unknown', text: '', defer: { ok: true, when: '使い始める前', who: '経理課長', until: '有料の物は使わない' } } : defaultAnswer(question, person)) });
  assert.deepEqual((await deferredIssuesDueAt(root, 'ui-mock')).map(entry => entry.id), []);
  assert.deepEqual((await deferredIssuesDueAt(root, 'production-deploy')).map(entry => entry.id), [cost], '本人が選んだ期限で止まる');
});
