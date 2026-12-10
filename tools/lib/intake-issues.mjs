// 段 2・3 の intake create が、依頼の固定の問いのうち人に聞く物（humanDecisionTopics）を 30-未決 の行にする。
// 答える人は 00-製品 の答える人の表の「依頼した人」。AI が調べる問い（agentInvestigations）は行にしない。
// - 目的・範囲（Q-01・Q-02）は重い問いで、仮の答えを置かない。承認の列は「止める（まとまり名）」、決める時は「作る前」。
// - 非機能の重い観点（権限・機密と出力・監査・法規・保持と削除・費用・配備先と実行の権限）は観点ごとに 1 行にし、02-全体に関わること の
//   観点の行の「未決」の列にその ID を書く。依頼の問いと重なる物（Q-03・Q-05）は別の未決を立てず、観点の未決を問いに結ぶ。
// - 未決の行の文には依頼の問い ID（Q-NN）を書かない（要件の組の参照の検査が未定義の ID と数えるため）。問いと未決の対応は
//   manifest.questionIssues（問い ID → 未決 ID の列）だけが持ち、行の文には道具が立てた印（依頼の問い・非機能の観点）だけを書く。
// - ほかの人の問いは軽い問いにし、仮の答え（おすすめ）を置く（承認の列は「止めない」。重さは道具の判定に従う）。
// 依頼の台帳の問いを閉じるのは、照合の通った画面からの取り込みに、その問いの未決への答える人の決まった答えがある時だけ
// （screenAnsweredQuestions。未決の行の状態を「決定」に書き換えただけでは閉じない）。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateIds, REQUIREMENTS_DIRECTORY } from './product-documents.mjs';
import { ANSWER_IMPORT_RECORD_NAME, checkAnswerImports, screenAnswerLookup } from './requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { HEAVY_NON_FUNCTIONAL_ASPECTS } from './requirements-weight.mjs';
import { atomicWrite, exists, pathInside } from './shared.mjs';

export const INTAKE_ANSWERER = '依頼した人';
const ISSUES_PATH = `${REQUIREMENTS_DIRECTORY}/30-未決.md`;
const OVERALL_PATH = `${REQUIREMENTS_DIRECTORY}/02-全体に関わること.md`;
// 雛形の未決の行（全部の列が「未確定」で、状態だけ「未決」）。
const TEMPLATE_ISSUE_ROW = /^\| 未確定 \| 未確定 \|[^\n]*\|[ \t]*$/m;

// 重い依頼の問い（仮の答えを置かない）。
const HEAVY_QUESTIONS = Object.freeze({
  'Q-01': { label: '依頼の目的', trouble: '何のために作るかが決まらず、作るものを決められない' },
  'Q-02': { label: '依頼の範囲', trouble: '作る物と作らない物の境が決まらず、作るものを決められない' },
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
export const INTAKE_QUESTION_MARK = '（依頼の問い）';
export const INTAKE_ASPECT_MARK = '（非機能の観点）';
const marked = text => [INTAKE_QUESTION_MARK, INTAKE_ASPECT_MARK].some(mark => String(text ?? '').includes(mark));

/**
 * intake create（段 2・3）の作成の中で呼ぶ。正本の組の未決の一覧が雛形のまま（雛形の未決の行がある）時だけ、依頼の人の問いと
 * 重い非機能の観点を未決の行にし、02-全体に関わること の観点の行の「未決」の列を埋める。manifest.questionIssues（問い ID → 未決 ID の列）を書く。
 * 既に未決の行がある組（2 件目の依頼など）は何もしない（製品に 1 組の観点を重ねて立てない）。
 * @param {string} root
 * @param {object} manifest  作成中の依頼記録（この後に書かれる）
 * @param {{ id: string, question: string }[]} humanQuestions  intakeWork の humanDecisionTopics
 */
export async function writeIntakeIssues(root, manifest, humanQuestions) {
  const issuesPath = pathInside(root, ISSUES_PATH);
  const overallPath = pathInside(root, OVERALL_PATH);
  if (!await exists(issuesPath) || !await exists(overallPath)) return;
  const issuesText = await readFile(issuesPath, 'utf8');
  if (!TEMPLATE_ISSUE_ROW.test(issuesText)) return;
  const unit = cell(manifest.title);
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
  if (!plan.length) return;
  const { ISS: ids } = await allocateIds(root, { ISS: plan.length });
  const rows = plan.map((entry, index) => `| ${cell(entry.title)} | ${ids[index]} | ${entry.stops ? `止める（${unit}）` : '止めない'} | 戻せる | ${INTAKE_ANSWERER} | 作る前 | ${cell(entry.trouble)} | — | ${INTAKE_ANSWERER} | ${cell(entry.recommendation)} | 作る前 | — | 未決 |`);
  await atomicWrite(issuesPath, issuesText.replace(TEMPLATE_ISSUE_ROW, rows.join('\n')));
  // 観点の行の「未決」の列（最後の列）に、その観点の未決の ID を書く（雛形の行の「未確定」の時だけ）。
  let overall = await readFile(overallPath, 'utf8');
  plan.forEach((entry, index) => {
    if (!entry.aspect) return;
    const row = new RegExp(`^(\\| [^|\\n]* \\| [^|\\n]* \\| ${entry.aspect.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\|(?:[^|\\n]*\\|){4})[^|\\n]*\\|[ \\t]*$`, 'm');
    overall = overall.replace(row, (_, head) => `${head} ${ids[index]} |`);
  });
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
