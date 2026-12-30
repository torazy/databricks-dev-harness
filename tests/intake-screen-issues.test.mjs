// intake create（段 2・3）が依頼の人の問いと重い非機能の観点を 30-未決 の行にし、回答の画面で聞くことと、
// 照合の通った画面からの取り込みで依頼の台帳の問いが閉じること（AC-09）の試験。一時の案件で行い、実資源には触れない。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { answerIntake, approveIntake, createIntake } from '../tools/lib/intake.mjs';
import { INTAKE_ASPECT_QUESTIONS, screenAnsweredQuestions } from '../tools/lib/intake-issues.mjs';
import { importAnswerExport } from '../tools/lib/requirements-import.mjs';
import { ANSWER_EXPORT_FORMAT } from '../tools/lib/requirements-import.mjs';
import { parseRequirementSet, readRequirementSources } from '../tools/lib/requirements-model.mjs';
import { VIEW_RECORD_NAME, renderRequirementViews, writeRequirementViews } from '../tools/lib/requirements-views.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS } from '../tools/lib/requirements-weight.mjs';
import { expandBriefIntake, fillRequirementTemplate, humanApprovalOptions } from './helpers/intake-human.mjs';
import { NEXT_STEPS } from '../tools/lib/requirements-approval.mjs';
import { AI_FILL_CODES, PREPARING_REQUEST } from '../tools/lib/requirements-next-steps.mjs';
import { spawnSync } from 'node:child_process';
import { repository, installWorkloadCatalog } from './helpers/workloads.mjs';

const SET = 'docs/product/requirements';
const ASKER = '依頼した人';
const temporaryBase = await realpath(tmpdir());

async function project(t) {
  const root = await mkdtemp(join(temporaryBase, 'harness-intake-issues-'));
  t.after(async () => { assert.ok(root.startsWith(temporaryBase + sep)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  t.mock.method(console, 'log', () => {});
  await installWorkloadCatalog(root);
  await cp(join(repository, 'harness/schemas'), join(root, 'harness/schemas'), { recursive: true });
  await writeFile(join(root, 'harness.config.json'), await readFile(join(repository, 'harness.config.json'), 'utf8'));
  await writeFile(join(root, 'product.config.json'), JSON.stringify({ displayName: '地域別の売り上げ分析' }));
  await mkdir(join(root, 'work/evidence'), { recursive: true });
  return root;
}
const create = root => createIntake(root, { title: '地域別の売り上げ分析', summary: '地域別の売り上げ分析アプリを作りたい。', workload: ['api'], tier: '2' });
const modelOf = async root => parseRequirementSet(await readRequirementSources(join(root, SET)));
const questionIdsOf = title => [...String(title).matchAll(/(?<![A-Za-z0-9])Q-\d+/g)].map(match => match[0]);
const aspectOf = title => /非機能の観点「([^」]+)」/.exec(String(title))?.[1] ?? null;

// 正本から作った 依頼した人 の回答用紙と、画面が埋めるデータ。
async function sheetFor(root) {
  const views = renderRequirementViews(await readRequirementSources(join(root, SET)), { tier: 2 });
  const record = JSON.parse(views.get(VIEW_RECORD_NAME));
  const sheet = record.answerSheets.find(entry => entry.answerer === ASKER);
  assert.ok(sheet, '依頼した人 の回答用紙がある');
  const data = JSON.parse(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(views.get(sheet.page))[1]);
  return { sheet, data };
}
// 画面の payload() と同じ形の書き出し（全部の問いに書いて答える）。
function exportAll({ sheet, data }) {
  const questions = data.qs.map(question => ({ id: question.id, n: question.n, heavy: question.heavy, choice: 'free', text: `${question.id} の答え（合成）`, who: '', firstChoice: 'free', sawAi: false, changedAfterAi: false }));
  return {
    format: ANSWER_EXPORT_FORMAT, sheet: data.sheet, person: data.person, version: sheet.version, exportedAt: '2026-12-08T00:00:00.000Z',
    questions, marks: data.ai.filter(row => row.markable).map(row => ({ id: row.id, heavy: row.heavy, mark: null, note: '' })), figures: data.figs.map(figure => ({ n: figure.n, title: figure.title, note: '' })),
    figureNote: '', walks: [], walkNote: '', other: '', counts: { unansweredHeavy: 0, unmarkedHeavy: 0, unconfirmedLight: 0 }, unconfirmed: [],
  };
}
// AI が調べる問いは --via agent で答える（人に回さない）。
async function answerAgentQuestions(root, manifest) {
  for (const question of manifest.questions.filter(item => item.resolutionOwner === 'agent-investigation')) {
    await answerIntake(root, { id: manifest.id, question: question.id, answer: `資料で確かめた（${question.id}）`, via: 'agent' });
  }
}

// 準備中の回答の画面（AI が埋める物が残る間）: 問い・書き出し・取り込みの口（画面のデータと script）を持たず、件数と人が AI に伝える 1 文を持つ。
async function assertPreparing(root) {
  const html = await readFile(join(root, SET, '表示/回答-依頼した人.html'), 'utf8');
  assert.match(html, /準備中/);
  assert.ok(html.includes(`「${PREPARING_REQUEST}」`), '人が AI に伝える 1 文');
  assert.match(html, /AI が埋める物が \d+ 件残っている/);
  assert.doesNotMatch(html, /<script/, '画面のデータ・書き出しの口（script）を持たない');
  assert.doesNotMatch(html, /〔ISS-\d+〕|問 1\./, '問いを含まない');
  const record = JSON.parse(await readFile(join(root, SET, `表示/${VIEW_RECORD_NAME}`), 'utf8'));
  const sheet = record.answerSheets.find(entry => entry.answerer === ASKER);
  assert.deepEqual(sheet.questions, [], '作った記録の問いは空');
  assert.equal(sheet.held.preparing, true);
  assert.ok(sheet.held.questions > 0, '止めた問いの数');
  assert.ok(Object.keys(sheet.held.reasons).length > 0, '止めた理由（点検の code）');
  return sheet;
}

test('AC-06: intake create（段 2）の直後の views --write では 回答-依頼した人.html が準備中で、AI が雛形を埋めた後の views --write で目的・範囲と重い非機能の観点が問いに出て、AI が調べる問いは出ない', async t => {
  const root = await project(t);
  const manifest = await create(root);
  await writeRequirementViews(join(root, SET), { tier: 2 });
  assert.ok(existsSync(join(root, SET, '表示/回答-依頼した人.html')), '回答-依頼した人.html');
  assert.equal(existsSync(join(root, SET, '表示/回答-未確定.html')), false, '回答-未確定.html は作らない');
  await assertPreparing(root);
  // AI が雛形を埋める（依頼の人の問い・重い観点の未決は人に聞くので残す）。埋めた後の表示を作り直す（助けの中で views を書く）。
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const model = await modelOf(root);
  const issues = model.issues.filter(issue => issue.answerer.name === ASKER);
  // 未決の行の文には依頼の問い ID を書かない（要件の組の参照の検査が未定義の ID と数える）。印は「（依頼の問い）」「（非機能の観点）」。
  for (const issue of issues) {
    assert.deepEqual(questionIdsOf(issue.title), [], `${issue.id} の文に問い ID が無い: ${issue.title}`);
    assert.match(issue.title, /（(?:依頼の問い|非機能の観点)）$/, `${issue.id} の文に道具の印がある`);
  }
  // 問いと未決の対応は依頼記録の questionIssues だけが持つ。目的・範囲と重い観点 6 つ（Q-03・Q-05 は観点の未決に結ぶ）。
  const byQuestion = id => manifest.questionIssues[id] ?? [];
  const issueIds = new Set(issues.map(issue => issue.id));
  for (const ids of Object.values(manifest.questionIssues)) for (const id of ids) assert.ok(issueIds.has(id), `${id} は依頼した人の未決`);
  for (const id of ['Q-01', 'Q-02', 'Q-04', 'Q-07']) assert.equal(byQuestion(id).length, 1, `${id} の未決は 1 行`);
  const aspectIds = names => issues.filter(issue => names.includes(aspectOf(issue.title))).map(issue => issue.id).sort();
  assert.deepEqual([...byQuestion('Q-03')].sort(), aspectIds(['権限', '機密と出力', '監査・法規']), 'Q-03 は 権限・機密と出力・監査・法規 の観点の未決に結ぶ');
  assert.deepEqual([...byQuestion('Q-05')].sort(), aspectIds(['費用', '配備先と実行の権限']), 'Q-05 は 費用・配備先と実行の権限 の観点の未決に結ぶ');
  for (const id of ['Q-06', 'Q-22', 'Q-50']) assert.deepEqual(byQuestion(id), [], `AI が調べる ${id} は人の未決にしない`);
  const aspects = issues.map(issue => aspectOf(issue.title)).filter(Boolean);
  assert.deepEqual([...aspects].sort(), [...HEAVY_NON_FUNCTIONAL_ASPECTS].sort(), '重い観点ごとに 1 行');
  // 「権限」の問いは、使う人によって見えるデータが違うかを聞き、4 つの候補から選べる（重い問いなので、おすすめは置かない）。
  // 「機密と出力」は外のサービス、「監査・法規」は後から確かめたい記録を聞く。問いの文と候補は、道具の 1 か所の定数。
  const aspectIssue = name => issues.find(issue => aspectOf(issue.title) === name);
  const permission = aspectIssue('権限');
  assert.equal(permission.title, `非機能の観点「権限」: ${INTAKE_ASPECT_QUESTIONS['権限'].text}（非機能の観点）`);
  assert.equal(INTAKE_ASPECT_QUESTIONS['権限'].text, 'このアプリで見えるデータは、使う人によって違いますか（誰がどのデータ・画面を使えるか）');
  assert.equal(permission.candidates.kind, 'choices', '候補は、要件の正本の読み取りが選択肢として読む形');
  assert.deepEqual(permission.candidates.choices, [
    { label: 'A', text: '全員が同じ物を見てよい' },
    { label: 'B', text: '役割・部署・担当によって、見える範囲（行）が違う' },
    { label: 'C', text: '見える範囲は同じだが、一部の項目（金額・個人の情報など）を見せない人がいる' },
    { label: 'D', text: '範囲も項目も、人によって違う' },
  ]);
  assert.deepEqual(permission.candidates.choices.map(choice => choice.text), [...INTAKE_ASPECT_QUESTIONS['権限'].candidates]);
  assert.equal(permission.columns['仮の答え（おすすめ）と理由'], '—', '重い問いに、おすすめ（仮の答え）を置かない');
  assert.equal(permission.recommendationLabel ?? null, null);
  assert.equal(permission.approval.stops, true, '権限の未決は承認を止める');
  // ほかの 5 つの重い観点も、普段の言葉の問いの文と、選んだ文をそのまま値に使える候補（1 文で言い切る形）を持つ。おすすめは置かない。
  const ASPECT_TEXTS = {
    '機密と出力': ['このアプリのデータを、関係のない人に見られると困りますか。ファイルや外のサービスへ出してよいですか',
      ['社内なら誰が見てもよく、ファイルに出してもよい', '使う人だけが見てよく、使う人はファイルに出してもよい', '使う人だけが画面で見てよく、ファイルや外のサービスには出さない', '会社の決まりは無いので、使う人だけが画面で見る形にする',
        '使う人だけが見てよい。ファイルや外のサービスへ出してよいかは、使い始める前までに決める（それまでは、出す機能を作らない）']],
    '監査・法規': ['誰がいつ変えたか・見たかの記録を残しますか（従う法律や社内の決まりがあれば、補足に書いてください）',
      ['記録は要らない', '誰がいつ何を変えたかを残す', '変えた記録と、見た記録の両方を残す', '誰がいつ何を変えたかを残す。見た記録も残すかは、使い始める前までに決める（それまでは、見た記録は残さない）',
        '従う決まりがある（どの決まりかと、残す記録を下に書く）']],
    '保持と削除': ['データと記録を、どのくらいの間残しますか。その後は消しますか',
      ['消さずに残し続ける', '1 年残して、その後に消す', '7 年残して、その後に消す', '使わなくなったら消す', '7 年残す。その後に消すかは、使い始める前までに決める（それまでは、消さない）']],
    '費用': ['動かすのにかかる費用は、毎月どのくらいまで使ってよいですか（だいたいでよい）',
      ['月 1 万円まで', '月 5 万円まで', '月 10 万円まで', '上限の決まりは無いので、増えそうな時に知らせてほしい']],
    '配備先と実行の権限': ['このアプリを、どの環境で動かしますか。元のデータは、誰の権限で読みますか',
      ['開発用と本番用の環境を分け、アプリ専用の権限で読む', '開発用と本番用を同じ環境で動かし、アプリ専用の権限で読む', '開発用と本番用の環境を分け、使う人それぞれの権限で読む',
        '開発用と本番用の環境を分ける。元のデータを誰の権限で読むかは、使い始める前までに決める（それまでは、開発用の環境だけで動かす）']],
  };
  assert.deepEqual(Object.keys(ASPECT_TEXTS).sort(), HEAVY_NON_FUNCTIONAL_ASPECTS.filter(aspect => aspect !== '権限').sort());
  for (const [name, [text, candidates]] of Object.entries(ASPECT_TEXTS)) {
    const issue = aspectIssue(name);
    assert.equal(issue.title, `非機能の観点「${name}」: ${text}（非機能の観点）`);
    assert.equal(issue.candidates.kind, 'choices', `${name}: 候補は選択肢として読める形`);
    assert.deepEqual(issue.candidates.choices.map(choice => choice.text), candidates);
    assert.deepEqual([...INTAKE_ASPECT_QUESTIONS[name].candidates], candidates);
    assert.equal(issue.columns['仮の答え（おすすめ）と理由'], '—', `${name}: おすすめを置かない`);
    assert.equal(issue.approval.stops, true);
  }
  // 観点でない未決は、ちょうど 1 つの問いに結ぶ（同じ問いの未決が 2 行無い）。
  for (const issue of issues.filter(item => !aspectOf(item.title))) {
    assert.equal(Object.values(manifest.questionIssues).filter(ids => ids.includes(issue.id)).length, 1, `${issue.id} は 1 つの問いに結ぶ`);
  }
  // 観点の行の未決の列にその未決の ID が入る。
  const overall = await readFile(join(root, SET, '02-全体に関わること.md'), 'utf8');
  for (const issue of issues.filter(item => aspectOf(item.title))) assert.match(overall, new RegExp(`\\| ${aspectOf(issue.title)} \\|.*\\| ${issue.id} \\|$`, 'm'));
  // 目的・範囲は仮の答えを置かない。
  for (const id of [...byQuestion('Q-01'), ...byQuestion('Q-02')]) {
    const row = (await readFile(join(root, SET, '30-未決.md'), 'utf8')).split('\n').find(line => line.includes(`| ${id} |`));
    assert.equal(row.split('|')[10].trim(), '—', `${id} の仮の答えは空`);
  }
  const { data } = await sheetFor(root);
  const asked = new Set(data.qs.map(question => question.id));
  for (const id of [...byQuestion('Q-01'), ...byQuestion('Q-02'), ...issues.filter(item => aspectOf(item.title)).map(item => item.id)]) assert.ok(asked.has(id), `${id} が問いに出る`);
  // 回答の画面の「権限」の問いは 1 回だけ出て、4 つの候補を選べる。
  const permissionShown = data.qs.filter(question => question.id === permission.id);
  assert.equal(permissionShown.length, 1, '権限の問いは 1 回だけ');
  for (const text of INTAKE_ASPECT_QUESTIONS['権限'].candidates) assert.ok(JSON.stringify(permissionShown[0]).includes(text), `回答の画面の権限の問いに候補がある: ${text}`);
  assert.ok(JSON.stringify(permissionShown[0]).includes('使う人によって違いますか'), '回答の画面の権限の問いの文');
  assert.ok(data.qs.filter(question => question.heavy).length >= 8, '重い問いは目的・範囲と重い観点 6 つ');
  // 作った直後の組の点検に、問い ID の未定義の参照が出ない。
  const { checkRequirementSet } = await import('../tools/lib/requirements-views.mjs');
  const errors = (await checkRequirementSet(join(root, SET), { tier: 2 })).errors;
  assert.deepEqual(errors.filter(entry => entry.code === 'undefined-reference').map(entry => entry.detail ?? entry.id), []);
});

// 回答の画面の止め: 実機（Copilot・hook なし）と同じ順の道具の流れを、入れた CLI で再生する。
async function installedProject(t) {
  const root = await project(t);
  await cp(join(repository, 'tools'), join(root, 'tools'), { recursive: true });
  await cp(join(repository, 'harness/templates'), join(root, 'harness/templates'), { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tools/harness.mjs'), ...args], { cwd: root, encoding: 'utf8', shell: false, timeout: 120_000 });
  return { root, run };
}
// CLI の intake create（段 2・3）は骨子の段で作る。作った依頼を、骨子を記録 → 合意 → expand まで進める
// （展開の後は、今までの intake create の直後と同じ正本の組がある）。返すのは展開の出力（stdout の JSON）。
async function expandCreated(root, created) {
  const output = JSON.parse(created.stdout);
  assert.equal(output.stage, 'brief', 'CLI の intake create --tier 2 は骨子の段で作る');
  assert.ok(output.next.includes('要件の文書はまだ書かない'), '骨子の段の次の手');
  await expandBriefIntake(root, JSON.parse(await readFile(join(root, output.intake), 'utf8')));
  return JSON.parse(console.log.mock.calls.at(-1).arguments[0]);
}

test('回答の画面の止め: intake create --tier 2 → 骨子の合意 → intake expand → requirements views --tier 2 --write → requirements check --tier 2 の順では回答の画面が準備中で問いを含まず、展開の next と views --write の stderr に次の手が出る', async t => {
  const { root, run } = await installedProject(t);
  const created = run('intake', 'create', '--title', '地域別の売り上げ分析', '--summary', '地域別の売り上げ分析アプリを作りたい。', '--workload', 'api', '--tier', '2');
  assert.equal(created.status, 0, created.stderr);
  // 雛形を埋める次の手は、骨子の合意の後の展開（intake expand）の出力に出る（前は intake create の出力）。
  const output = await expandCreated(root, created);
  assert.equal(typeof output.next, 'string', '展開の出力に next');
  assert.match(output.next, /雛形の行を requirements fill --file <依頼の記録のフォルダーの JSON> --tier 2 で 1 回で埋める（道具が番号・表示・点検まで行う）→ 出力の check に残りがあれば、その行だけを編集して requirements views --tier 2 --write → requirements check --tier 2 で、AI が埋める物/);
  assert.match(output.next, /回答の画面を人に渡して止まる$/);
  const views = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(views.status, 0, `views --write の終了コードは 0 のまま: ${views.stderr}`);
  assert.match(views.stderr, /回答の画面の止め: AI が埋める物が残るまとまりの問いを出していません（依頼した人 \d+ 件・準備中）/);
  assert.ok(views.stderr.includes(NEXT_STEPS.template.replaceAll('2|3', '2')), 'views --write の stderr に雛形を埋める次の手');
  assert.match(views.stderr, /回答の画面はまだ人に渡さない/);
  await assertPreparing(root);
  const check = run('requirements', 'check', '--tier', '2');
  assert.equal(check.status, 1);
  const codes = new Set(JSON.parse(check.stdout).errors.map(entry => entry.code));
  for (const code of ['template-row-left', 'non-functional-aspect-uncovered']) assert.ok(codes.has(code), `${code} が残る`);
  assert.match(check.stderr, /次の手（template-row-left・non-functional-aspect-uncovered[^）]*）: AI が雛形の「未確定」の行・節を中身で埋める/);
  assert.match(check.stderr, /回答の画面はまだ人に渡さない[^\n]*承認を止める重い問い（人に聞く問い）は残ってよく/);
});

test('回答の画面の止め: 同じ案件で雛形を埋めた後の views --write で問いの出る画面ができ、AI が埋める物が 0 件で、承認の止めの stopping が空でない（重い問いは人に残る）', async t => {
  const { root, run } = await installedProject(t);
  const created = run('intake', 'create', '--title', '地域別の売り上げ分析', '--summary', '地域別の売り上げ分析アプリを作りたい。', '--workload', 'api', '--tier', '2');
  assert.equal(created.status, 0);
  await expandCreated(root, created);
  assert.equal(run('requirements', 'views', '--tier', '2', '--write').status, 0);
  const before = (await sheetFor(root).catch(() => null));
  assert.equal(before, null, '埋める前は画面のデータが無い（準備中）');
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  const views = run('requirements', 'views', '--tier', '2', '--write');
  assert.equal(views.status, 0, views.stderr);
  assert.doesNotMatch(views.stderr, /回答の画面の止め/, '止めた問いが無ければ知らせない');
  const { sheet, data } = await sheetFor(root);
  assert.equal(sheet.held, undefined, '作った記録に止めが無い');
  assert.ok(data.qs.length > 0, '問いが出る');
  assert.ok(data.qs.some(question => question.heavy), '重い問いが出る');
  assert.equal(data.preparing, undefined);
  const check = run('requirements', 'check', '--tier', '2');
  const result = JSON.parse(check.stdout);
  assert.deepEqual(result.errors.filter(entry => AI_FILL_CODES.includes(entry.code)), [], 'AI が埋める物は 0 件');
  assert.ok(result.approval.some(entry => entry.stopping.length > 0), '承認を止める重い問いは人に残る');
});

test('AC-09: 照合の通った画面からの取り込みで依頼の人の問いが閉じ、intake answer 無しで intake approve の未回答の問いに数えない', async t => {
  const root = await project(t);
  const manifest = await create(root);
  // 回答の画面は AI が雛形を埋めた後に問いを出す。依頼の人の問いは人に聞くので残す。
  await fillRequirementTemplate(root, { tier: 2, keepIntakeIssues: true });
  await writeRequirementViews(join(root, SET), { tier: 2 });
  await answerAgentQuestions(root, manifest);
  const before = await screenAnsweredQuestions(root, JSON.parse(await readFile(join(root, `docs/product/intake/${manifest.id}/intake.json`), 'utf8')));
  assert.deepEqual([...before], [], '取り込みの前は閉じない');
  const exportPath = join(root, 'export.json');
  await writeFile(exportPath, JSON.stringify(exportAll(await sheetFor(root))), 'utf8');
  assert.equal((await importAnswerExport(root, { file: exportPath, tier: 2 })).status, 'imported');
  const current = JSON.parse(await readFile(join(root, `docs/product/intake/${manifest.id}/intake.json`), 'utf8'));
  const closed = await screenAnsweredQuestions(root, current);
  for (const id of ['Q-01', 'Q-02', 'Q-03', 'Q-04', 'Q-05', 'Q-07']) assert.ok(closed.has(id), `${id} は画面の取り込みで閉じる`);
  // 台帳の問いは intake answer で答えていない（open のまま）。承認は雛形の残りで止まるが、未回答の問い・人に聞く問いには数えない。
  assert.ok(current.questions.filter(item => item.resolutionOwner === 'human-decision').every(item => item.status !== 'answered'));
  await assert.rejects(approveIntake(root, await humanApprovalOptions(root, { id: manifest.id, actor: 'owner', evidence: '合成の判断' })), error => {
    assert.doesNotMatch(error.message, /答えの無いまま開いています/);
    assert.doesNotMatch(error.message, /人に聞く問い/);
    assert.match(error.message, /承認を止める物/);
    return true;
  });
});

test('AC-09: 取り込みの記録が無いまま未決の行の状態だけを「決定」に書き換えても、依頼の台帳の問いは閉じない', async t => {
  const root = await project(t);
  const manifest = await create(root);
  await answerAgentQuestions(root, manifest);
  const issuesPath = join(root, SET, '30-未決.md');
  const text = await readFile(issuesPath, 'utf8');
  await writeFile(issuesPath, text.replace(/^(\| [^|\n]*（(?:依頼の問い|非機能の観点)）[^\n]*\| )未決 \|$/gm, '$1決定 |'));
  assert.notEqual(await readFile(issuesPath, 'utf8'), text, '状態を書き換えた');
  await writeRequirementViews(join(root, SET), { tier: 2 });
  const current = JSON.parse(await readFile(join(root, `docs/product/intake/${manifest.id}/intake.json`), 'utf8'));
  assert.deepEqual([...await screenAnsweredQuestions(root, current)], []);
  await assert.rejects(approveIntake(root, await humanApprovalOptions(root, { id: manifest.id, actor: 'owner', evidence: '合成の判断' })),
    /大事な問いが \d+ 件、答えの無いまま開いています: .*Q-01/);
});
