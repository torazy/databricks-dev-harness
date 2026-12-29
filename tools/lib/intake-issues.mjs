// 段 2・3 の intake create が、依頼の固定の問いのうち人に聞く物（humanDecisionTopics）を 30-未決 の行にする。
// 答える人は 目的と範囲の文書の答える人の表の「依頼した人」。AI が調べる問い（agentInvestigations）は行にしない。
// - 目的・範囲（Q-01・Q-02）は重い問いで、仮の答えを置かない。承認の列は「止める（まとまり名）」、決める時は「作る前」。
// - 非機能の重い観点（権限・機密と出力・監査・法規・保持と削除・費用・配備先と実行の権限）は観点ごとに 1 行にし、02-全体に関わること の
//   観点の行の「未決」の列にその ID を書く。依頼の問いと重なる物（Q-03・Q-05）は別の未決を立てず、観点の未決を問いに結ぶ。
// - 未決の行の文には依頼の問い ID（Q-NN）を書かない（要件の組の参照の検査が未定義の ID と数えるため）。問いと未決の対応は
//   manifest.questionIssues（問い ID → 未決 ID の列）だけが持ち、行の文には道具が立てた印（依頼の問い・非機能の観点）だけを書く。
// - ほかの人の問いは軽い問いにし、仮の答え（おすすめ）を置く（承認の列は「止めない」。重さは道具の判定に従う）。
// 依頼の台帳の問いを閉じるのは、照合の通った画面からの取り込みに、その問いの未決への答える人の決まった答えがある時だけ
// （screenAnsweredQuestions。未決の行の状態を「決定」に書き換えただけでは閉じない）。
// 骨子の段を通る依頼の目的・範囲（Q-01・Q-02）は、展開（intake expand）が骨子の合意で閉じてから渡すので、ここでは行にならない
// （humanQuestions に入らない。閉じ方と承認の時の確かめは intake.mjs）。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateIds, REQUIREMENTS_DIRECTORY } from './product-documents.mjs';
import { ANSWER_IMPORT_RECORD_NAME, checkAnswerImports, screenAnswerLookup } from './requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { BRIEF_UNKNOWN_MARK, HEAVY_NON_FUNCTIONAL_ASPECTS, INTAKE_ASPECT_MARK, INTAKE_HEAVY_QUESTION_LABELS, INTAKE_QUESTION_MARK, NON_FUNCTIONAL_ASPECTS } from './requirements-weight.mjs';
import { atomicWrite, exists, pathInside } from './shared.mjs';

export const INTAKE_ANSWERER = '依頼した人';
const ISSUES_PATH = `${REQUIREMENTS_DIRECTORY}/30-未決.md`;
const OVERALL_PATH = `${REQUIREMENTS_DIRECTORY}/02-全体に関わること.md`;
// 雛形の未決の行（全部の列が「未確定」で、状態だけ「未決」）。
const TEMPLATE_ISSUE_ROW = /^\| 未確定 \| 未確定 \|[^\n]*\|[ \t]*$/m;

// 重い依頼の問い（仮の答えを置かない）。
const HEAVY_QUESTIONS = Object.freeze({
  'Q-01': { label: INTAKE_HEAVY_QUESTION_LABELS['Q-01'], trouble: '何のために作るかが決まらず、作るものを決められない' },
  'Q-02': { label: INTAKE_HEAVY_QUESTION_LABELS['Q-02'], trouble: '作る物と作らない物の境が決まらず、作るものを決められない' },
});
// 非機能の重い観点の問いの文と、重なる依頼の問い。
const ASPECTS = Object.freeze({
  '権限': { text: '誰がどのデータ・画面を使えるか', question: 'Q-03' },
  '機密と出力': { text: '扱うデータの機密区分と、画面・ファイルへ出してよい範囲', question: 'Q-03' },
  '監査・法規': { text: '残す記録と、従う法規・社内の決まり', question: 'Q-03' },
  '保持と削除': { text: 'データと記録を残す期間と、消し方', question: null },
  '費用': { text: '使ってよい費用の上限', question: 'Q-05' },
  '配備先と実行の権限': { text: '使ってよい環境と、動かす時の権限', question: 'Q-05' },
});
const ASPECT_QUESTION_IDS = new Set(Object.values(ASPECTS).map(entry => entry.question).filter(Boolean));
// 軽い依頼の問いの仮の答え（おすすめ）と理由。
const LIGHT_RECOMMENDATIONS = Object.freeze({
  'Q-04': '主な操作ごとに、架空のデータで画面の結果を確かめる受入の場面を 1 件ずつ置く（理由: 利用者の操作で成功を判定できる）',
  'Q-07': '指標の定義と画面の切り口は、試作を見て人が正解を書く（理由: 見てから決まることが多い）',
  'Q-20': '主な利用者は依頼した部署の担当者、端末は社内の PC のブラウザー、画面の状態は通常・空・読込・エラー・権限不足を持つ（理由: 業務アプリの既定）',
  'Q-21': '参照・集計だけにし、登録・訂正・取消は依頼に書かれた時だけ足す（理由: 書き込みは権限とデータの置き場が重くなる）',
});

const cell = value => String(value ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '／').trim() || '—';
// 道具が立てた未決の行の文の末尾の印。依頼の問いの行は「（依頼の問い）」、非機能の観点の行は「（非機能の観点）」。
// 骨子の合意で「分からない」とした項目から、展開（intake expand）が立てた未決の行の印は「（骨子の未決）」（定義は requirements-weight.mjs）。
export { BRIEF_UNKNOWN_MARK, INTAKE_ASPECT_MARK, INTAKE_QUESTION_MARK };
const marked = text => [INTAKE_QUESTION_MARK, INTAKE_ASPECT_MARK].some(mark => String(text ?? '').includes(mark));
const briefUnknownName = entry => entry.name ?? `${entry.label}${entry.key ? `「${entry.key}」` : ''}`;
// 未決の一覧の表の見出しの行（雛形の未決の行が無い組で、行を表の終わりに足す時に探す）。
const ISSUE_TABLE_HEADER = /^\| 決めること \| 未決ID \|[^\n]*\n\|[-| :]+\|[ \t]*$/m;

/**
 * intake create（段 2・3）の作成の中で呼ぶ。正本の組の未決の一覧が雛形のまま（雛形の未決の行がある）時だけ、依頼の人の問いと
 * 重い非機能の観点を未決の行にし、02-全体に関わること の観点の行の「未決」の列を埋める。manifest.questionIssues（問い ID → 未決 ID の列）を書く。
 * 既に未決の行がある組（2 件目の依頼など）は何もしない（製品に 1 組の観点を重ねて立てない）。
 * @param {string} root
 * @param {object} manifest  作成中の依頼記録（この後に書かれる）
 * @param {{ id: string, question: string }[]} humanQuestions  intakeWork の humanDecisionTopics
 * @param {{ briefUnknowns?: { label?: string, name?: string, key?: string, ask?: string|null, title?: string, trouble?: string }[] }} [brief]  展開（intake expand）の時だけ。骨子で「分からない」と
 *   した項目を、承認を止める未決の行にする（雛形の未決の行が無い 2 件目からの依頼でも、表の終わりに足す）。manifest.briefIssues に未決 ID を書く。
 */
export async function writeIntakeIssues(root, manifest, humanQuestions, brief = undefined) {
  const issuesPath = pathInside(root, ISSUES_PATH);
  const overallPath = pathInside(root, OVERALL_PATH);
  if (!await exists(issuesPath) || !await exists(overallPath)) return;
  const issuesText = await readFile(issuesPath, 'utf8');
  const unit = cell(manifest.title);
  const briefPlan = (Array.isArray(brief?.briefUnknowns) ? brief.briefUnknowns : []).map(entry => ({
    question: null, brief: true, stops: true, recommendation: '—',
    // title のある物は、骨子の 1 枚で「分からない・ほかの人に聞く」を選んだ気になった点と、整理した骨子の「まだ決まっていないこと」（展開が文を作る）。
    title: entry.title ? `${entry.title}${BRIEF_UNKNOWN_MARK}`
      // 名前は、骨子の 1 枚の「まだ決まっていないこと」に出した名前と同じ（intake-brief.mjs の unknownName。台帳の言い回しのままにしない）。
      // 記録の無い項目（データ・成功の姿。台帳の状態の text が「記録なし」）は、人が「分からない」と答えた物ではないので、そう書かない。
      : `骨子の${briefUnknownName(entry)}: ${entry.text === '記録なし' ? '骨子ではまだ聞いていない' : '骨子の合意で「分からない」とした'}（聞く相手: ${entry.ask || '未定'}）${BRIEF_UNKNOWN_MARK}`,
    trouble: entry.trouble ?? `${briefUnknownName(entry)}が決まらないと、作るものを決められない`,
  }));
  const issueRow = (entry, id) => `| ${cell(entry.title)} | ${id} | ${entry.stops ? `止める（${unit}）` : '止めない'} | 戻せる | ${INTAKE_ANSWERER} | 作る前 | ${cell(entry.trouble)} | — | ${INTAKE_ANSWERER} | ${cell(entry.recommendation)} | 作る前 | — | 未決 |`;
  if (!TEMPLATE_ISSUE_ROW.test(issuesText)) {
    // 既に未決の行がある組（2 件目からの依頼）。依頼の問いと観点は重ねて立てず、骨子の未決の行だけを表の終わりに足す。
    if (!briefPlan.length) return;
    const header = ISSUE_TABLE_HEADER.exec(issuesText);
    if (!header) throw new Error(`未決の一覧（${ISSUES_PATH}）の表が見つからず、骨子の未決の行を足せません。`);
    const lines = issuesText.slice(header.index + header[0].length).split('\n');
    let count = 0;
    while (count + 1 < lines.length && lines[count + 1].startsWith('|')) count += 1;
    const end = header.index + header[0].length + lines.slice(0, count + 1).join('\n').length;
    const { ISS: briefIds } = await allocateIds(root, { ISS: briefPlan.length });
    await atomicWrite(issuesPath, `${issuesText.slice(0, end)}\n${briefPlan.map((entry, index) => issueRow(entry, briefIds[index])).join('\n')}${issuesText.slice(end)}`);
    manifest.briefIssues = briefIds;
    return;
  }
  const asked = (Array.isArray(humanQuestions) ? humanQuestions : []).filter(item => typeof item?.id === 'string');
  const askedIds = new Set(asked.map(item => item.id));
  const plan = [];
  for (const item of asked) {
    if (ASPECT_QUESTION_IDS.has(item.id)) continue;
    const heavy = HEAVY_QUESTIONS[item.id];
    plan.push(heavy
      ? { question: item.id, title: `${heavy.label}: ${item.question}${INTAKE_QUESTION_MARK}`, stops: true, trouble: heavy.trouble, recommendation: '—' }
      : { question: item.id, title: `${item.question}${INTAKE_QUESTION_MARK}`, stops: false, trouble: '決めないと、作る中身と確かめ方がずれる', recommendation: LIGHT_RECOMMENDATIONS[item.id] ?? '—' });
  }
  for (const aspect of HEAVY_NON_FUNCTIONAL_ASPECTS) {
    const entry = ASPECTS[aspect];
    const question = entry?.question && askedIds.has(entry.question) ? entry.question : null;
    plan.push({ question, aspect, title: `非機能の観点「${aspect}」: ${entry?.text ?? aspect}${INTAKE_ASPECT_MARK}`, stops: true, trouble: `${aspect}が決まらないと、作る前に決める非機能が埋まらない`, recommendation: '—' });
  }
  plan.push(...briefPlan);
  if (!plan.length) return;
  const { ISS: ids } = await allocateIds(root, { ISS: plan.length });
  const rows = plan.map((entry, index) => issueRow(entry, ids[index]));
  if (briefPlan.length) manifest.briefIssues = plan.map((entry, index) => (entry.brief ? ids[index] : null)).filter(Boolean);
  await atomicWrite(issuesPath, issuesText.replace(TEMPLATE_ISSUE_ROW, rows.join('\n')));
  // 観点の行の「未決」の列（最後の列）に、その観点の未決の ID を書く（雛形の行の「未確定」の時だけ）。
  let overall = await readFile(overallPath, 'utf8');
  plan.forEach((entry, index) => {
    if (!entry.aspect) return;
    const row = new RegExp(`^(\\| [^|\\n]* \\| [^|\\n]* \\| ${entry.aspect.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\|(?:[^|\\n]*\\|){4})[^|\\n]*\\|[ \\t]*$`, 'm');
    overall = overall.replace(row, (_, head) => `${head} ${ids[index]} |`);
  });
  // 雛形のままの観点の行（決めること・ID の列が「未確定」）にだけ、番号・答える人・出どころ・状態を置く。
  // 軽い観点は値を「未確定」のまま残す（AI が値を書くまで non-functional-aspect-uncovered が止める）。重い観点は値を空にして未決にする。
  // AI や人が既に書いた行（ID の列が「未確定」でない行）は変えない。
  const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const templateAspectRow = aspect => new RegExp(`^\\| 未確定 \\| 未確定 \\| ${escaped(aspect)} \\|(?:[^|\\n]*\\|){4}([^|\\n]*)\\|[ \\t]*$`, 'm');
  const left = NON_FUNCTIONAL_ASPECTS.filter(aspect => templateAspectRow(aspect).test(overall));
  if (left.length) {
    const { NF: nfIds } = await allocateIds(root, { NF: left.length });
    left.forEach((aspect, index) => {
      overall = overall.replace(templateAspectRow(aspect), (_, issue) => (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect) && /^ISS-\d+$/.test(issue.trim())
        ? `| ${aspect} | ${nfIds[index]} | ${aspect} |  | ${INTAKE_ANSWERER} | AI の提案 | 未決 | ${issue.trim()} |`
        : `| ${aspect} | ${nfIds[index]} | ${aspect} | 未確定 | ${INTAKE_ANSWERER} | AI の提案 | 提案 | — |`));
    });
  }
  await atomicWrite(overallPath, overall);
  const map = {};
  plan.forEach((entry, index) => { if (entry.question) (map[entry.question] ??= []).push(ids[index]); });
  manifest.questionIssues = map;
}

/**
 * 照合の通った画面からの取り込みで閉じた、依頼の台帳の人の問いの ID（形 3 の依頼だけ。ほかは空）。
 * 依頼の作成で道具が結んだ未決（manifest.questionIssues）の全部に、行の文に道具の印（依頼の問い・非機能の観点）を持ったまま、答える人の決まった答えが
 * 照合の通った取り込みの節にある時だけ数える。未決の行の状態を「決定」に書き換えただけでは数えない。
 * @returns {Promise<Set<string>>}
 */
export async function screenAnsweredQuestions(root, manifest) {
  const closed = new Set();
  if (manifest?.tier !== 2 && manifest?.tier !== 3) return closed;
  const map = manifest.questionIssues;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return closed;
  const dir = pathInside(root, REQUIREMENTS_DIRECTORY);
  if (!await exists(dir)) return closed;
  const sources = await readRequirementSources(dir);
  const model = parseRequirementSet(sources);
  let recordText = null;
  try { recordText = await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { verified } = checkAnswerImports({ files: sources, model, recordText });
  const answered = screenAnswerLookup(model, verified);
  for (const [questionId, issueIds] of Object.entries(map)) {
    if (!Array.isArray(issueIds) || !issueIds.length) continue;
    const all = issueIds.every(issueId => {
      const issue = model.issues.find(row => row.id === issueId);
      return Boolean(issue) && marked(issue.title) && answered(issueId, issue.answerer?.name ?? null);
    });
    if (all) closed.add(questionId);
  }
  return closed;
}
