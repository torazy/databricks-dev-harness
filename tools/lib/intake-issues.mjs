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
import { OUTLINE_ASK_TOPICS } from './intake-brief-outline.mjs';
import { allocateIds, PRODUCT_DOCUMENT_NAME, REQUIREMENTS_DIRECTORY } from './product-documents.mjs';
import { ANSWER_IMPORT_RECORD_NAME, ANSWER_IMPORT_RECORD_SCHEMA_VERSION, UNDECIDED_WORDS, checkAnswerImports, deferralState, parseAnswerImportRecord, screenAnswerLookup, screenDecidedAnswers, screenDeferrals } from './requirements-checks.mjs';
import { parseRequirementSet, readRequirementSources } from './requirements-model.mjs';
import { BRIEF_AMEND_MARK, BRIEF_CONCERN_ASPECTS, briefChoiceSource, BRIEF_UNKNOWN_MARK, HEAVY_NON_FUNCTIONAL_ASPECTS, INTAKE_ASPECT_MARK, INTAKE_HEAVY_QUESTION_LABELS, INTAKE_QUESTION_MARK, NON_FUNCTIONAL_ASPECTS, intakeAspectTitlePrefix } from './requirements-weight.mjs';
import { atomicWrite, exists, pathInside } from './shared.mjs';

export const INTAKE_ANSWERER = '依頼した人';
const ISSUES_PATH = `${REQUIREMENTS_DIRECTORY}/30-未決.md`;
export const OVERALL_PATH = `${REQUIREMENTS_DIRECTORY}/02-全体に関わること.md`;
// 雛形の未決の行（全部の列が「未確定」で、状態だけ「未決」）。
const TEMPLATE_ISSUE_ROW = /^\| 未確定 \| 未確定 \|[^\n]*\|[ \t]*$/m;

// 重い依頼の問い（仮の答えを置かない）。
const HEAVY_QUESTIONS = Object.freeze({
  'Q-01': { label: INTAKE_HEAVY_QUESTION_LABELS['Q-01'], trouble: '何のために作るかが決まらず、作るものを決められない' },
  'Q-02': { label: INTAKE_HEAVY_QUESTION_LABELS['Q-02'], trouble: '作る物と作らない物の境が決まらず、作るものを決められない' },
});
// 非機能の重い観点の問いの文と、重なる依頼の問い。人が読む文と候補は、ここ 1 か所で決める（直す時はここだけを直す）。
// 新しく立てる行にだけ使う。既にある未決の行と 02 の行の文は書き換えない（行を見分けるのは文ではなく、文の末尾の印と、02 の行の「未決」の列）。
// candidates は回答の画面で選ぶ候補（「A: …。B: …」の形で候補の列に書く。重い問いなので、おすすめは置かない）。
export const INTAKE_ASPECT_QUESTIONS = Object.freeze({
  '権限': {
    text: 'このアプリで見えるデータは、使う人によって違いますか（誰がどのデータ・画面を使えるか）', question: 'Q-03',
    trouble: '決まらないと、見せてはいけない人に見せてしまう作りになりうる',
    candidates: Object.freeze([
      '全員が同じ物を見てよい',
      '役割・部署・担当によって、見える範囲（行）が違う',
      '見える範囲は同じだが、一部の項目（金額・個人の情報など）を見せない人がいる',
      '範囲も項目も、人によって違う',
    ]),
  },
  // 下の 5 つの候補は、選ばれた文をそのまま非機能の行の値に使えるように、1 文で言い切る形にする（おすすめは付けない。
  // 「分からない」「ほかの人に聞く」「直して書く」は回答の頁が付ける）。
  // 2 つの事を聞く 4 つの観点には、片方だけが決まっている人のための候補（split.candidate。「…は、使い始める前までに決める（それまでは、…）」で終わる。それまでの扱いも
  // 候補の文に入れ、答える人が自分で選んだ物にする）を
  // 1 つ置く。選ばれた時に未決の一覧へ足す残りの 1 行の文（題・困ること・候補・決まるまでの扱い）は、split.rest に道具が持つ（AI は写すだけ）。
  '機密と出力': {
    text: 'このアプリのデータを、関係のない人に見られると困りますか。ファイルや外のサービスへ出してよいですか', question: 'Q-03',
    trouble: '決まらないと、外に出してはいけないデータが、ファイルや外のサービスに出てしまう作りになりうる',
    candidates: Object.freeze([
      '社内なら誰が見てもよく、ファイルに出してもよい',
      '使う人だけが見てよく、使う人はファイルに出してもよい',
      '使う人だけが画面で見てよく、ファイルや外のサービスには出さない',
      '会社の決まりは無いので、使う人だけが画面で見る形にする',
      '使う人だけが見てよい。ファイルや外のサービスへ出してよいかは、使い始める前までに決める（それまでは、出す機能を作らない）',
    ]),
    split: Object.freeze({ candidate: '使う人だけが見てよい。ファイルや外のサービスへ出してよいかは、使い始める前までに決める（それまでは、出す機能を作らない）',
      rest: Object.freeze({ title: 'ファイルや外のサービスへ出してよいですか', trouble: '決まらないまま使い始めると、出してはいけないデータが外に出るか、要る人がデータを持ち出せない',
        candidates: Object.freeze(['使う人はファイルに出してよい', 'ファイルにも外のサービスにも出さない']), provisional: '出さない' }) }),
  },
  '監査・法規': {
    text: '誰がいつ変えたか・見たかの記録を残しますか（従う法律や社内の決まりがあれば、補足に書いてください）', question: 'Q-03',
    trouble: '決まらないと、後から「誰がいつ変えたか」を聞かれた時に、確かめる記録が残っていない',
    candidates: Object.freeze([
      '記録は要らない',
      '誰がいつ何を変えたかを残す',
      '変えた記録と、見た記録の両方を残す',
      '誰がいつ何を変えたかを残す。見た記録も残すかは、使い始める前までに決める（それまでは、見た記録は残さない）',
      // 決まりのある人が選ぶ物（書いた文が値になる。終わりの字は「下に書く）」）。決まりの名前だけを書いて、残す記録が決まらないままに
      // ならないように、両方を書いてもらう。
      '従う決まりがある（どの決まりかと、残す記録を下に書く）',
    ]),
    split: Object.freeze({ candidate: '誰がいつ何を変えたかを残す。見た記録も残すかは、使い始める前までに決める（それまでは、見た記録は残さない）',
      rest: Object.freeze({ title: '誰がいつ見たかの記録も残しますか', trouble: '決まらないまま使い始めると、後から「誰が見たか」を聞かれた時に、確かめる記録が残っていない',
        candidates: Object.freeze(['見た記録も残す', '見た記録は残さない']), provisional: '見た記録は残さない・後から足せる作りにする' }) }),
  },
  '保持と削除': {
    text: 'データと記録を、どのくらいの間残しますか。その後は消しますか', question: null,
    trouble: '決まらないと、消すべきデータが残り続けるか、残すべき記録が消えてしまう',
    candidates: Object.freeze(['消さずに残し続ける', '1 年残して、その後に消す', '7 年残して、その後に消す', '使わなくなったら消す', '7 年残す。その後に消すかは、使い始める前までに決める（それまでは、消さない）']),
    split: Object.freeze({ candidate: '7 年残す。その後に消すかは、使い始める前までに決める（それまでは、消さない）',
      rest: Object.freeze({ title: '残す期間が過ぎたデータと記録を、消しますか', trouble: '決まらないまま使い始めると、消すべきデータが残り続けるか、残すべき記録が消えてしまう',
        candidates: Object.freeze(['残す期間が過ぎたら消す', '消さずに残し続ける']), provisional: '消さない' }) }),
  },
  '費用': {
    text: '動かすのにかかる費用は、毎月どのくらいまで使ってよいですか（だいたいでよい）', question: 'Q-05',
    trouble: '決まらないと、使い始めてから費用が思ったより増えても止められない',
    candidates: Object.freeze(['月 1 万円まで', '月 5 万円まで', '月 10 万円まで', '上限の決まりは無いので、増えそうな時に知らせてほしい']),
  },
  '配備先と実行の権限': {
    text: 'このアプリを、どの環境で動かしますか。元のデータは、誰の権限で読みますか', question: 'Q-05',
    trouble: '決まらないと、試している途中の物が本番のデータに触れてしまう作りになりうる',
    candidates: Object.freeze([
      '開発用と本番用の環境を分け、アプリ専用の権限で読む',
      '開発用と本番用を同じ環境で動かし、アプリ専用の権限で読む',
      '開発用と本番用の環境を分け、使う人それぞれの権限で読む',
      '開発用と本番用の環境を分ける。元のデータを誰の権限で読むかは、使い始める前までに決める（それまでは、開発用の環境だけで動かす）',
    ]),
    split: Object.freeze({ candidate: '開発用と本番用の環境を分ける。元のデータを誰の権限で読むかは、使い始める前までに決める（それまでは、開発用の環境だけで動かす）',
      rest: Object.freeze({ title: '元のデータを、誰の権限で読みますか', trouble: '決まらないまま使い始めると、見えてはいけないデータが見えるか、要るデータが読めない',
        candidates: Object.freeze(['アプリ専用の権限で読む', '使う人それぞれの権限で読む']), provisional: '開発用の環境だけで動かす' }) }),
  },
});
const ASPECTS = INTAKE_ASPECT_QUESTIONS;
const ASPECT_QUESTION_IDS = new Set(Object.values(ASPECTS).map(entry => entry.question).filter(Boolean));
// 候補の列の文（「A: …。B: …」。要件の正本の読み取りが候補として読む形）。候補が無い・形を壊す文がある時は「—」（書いて答える）。
const CANDIDATE_LABELS = 'ABCDEFGHIJ';
const candidateCell = labels => {
  const list = (Array.isArray(labels) ? labels : []).map(label => String(label ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '／').trim().replace(/。+$/, ''));
  if (list.length < 2 || list.length > CANDIDATE_LABELS.length || list.some(label => !label || /(?:^|[。．.\s])[A-Z][:：]/.test(label))) return '—';
  return list.map((label, index) => `${CANDIDATE_LABELS[index]}: ${label}`).join('。');
};
// 軽い依頼の問いの仮の答え（おすすめ）と理由。
const LIGHT_RECOMMENDATIONS = Object.freeze({
  'Q-04': '主な操作ごとに、架空のデータで画面の結果を確かめる受入の場面を 1 件ずつ置く（理由: 利用者の操作で成功を判定できる）',
  'Q-07': '指標の定義と画面の切り口は、試作を見て人が正解を書く（理由: 見てから決まることが多い）',
  'Q-20': '主な利用者は依頼した部署の担当者、端末は社内の PC のブラウザー、画面の状態は通常・空・読込・エラー・権限不足を持つ（理由: 業務アプリの既定）',
  'Q-21': '参照・集計だけにし、登録・訂正・取消は依頼に書かれた時だけ足す（理由: 書き込みは権限とデータの置き場が重くなる）',
});

// 依頼の問いを未決にする時の、回答の画面に出る題・候補・おすすめ（開発を知らない人が読んで答えられる文）。依頼の記録の問いの文は変えない。
// 行を見分けるのは題の文ではなく、題の終わりの印と、依頼の記録の問いと未決の結び（前の版が立てた、前の題のままの行も同じに数える）。
// 画面の状態（空・読込・エラー など）は人に聞かず、試作で見せる（画面の設計で書く）。
const ISSUE_WORDS = Object.freeze({
  'Q-04': { title: 'どうなったら『使える』と言えますか（例: 月末の締めまでに、訂正が全部済んでいる）', recommendation: '主な操作ごとに、画面で結果を確かめられれば「使える」とする（理由: 使う人の操作で確かめられる）' },
  'Q-07': { title: '数え方や正しい答えが、まだ決まっていない物はありますか（例: 『売上』に返品を含めるか）', candidates: ['無い', 'ある（下に書く）'], recommendation: 'A。今は無い物として進め、試作を見て出てきたら決める（理由: 見てから決まることが多い）' },
});
// 使う人の事を骨子の合意で閉じた後の、残り（何で使うか）。
const DEVICE_WORDS = Object.freeze({ title: '主に何で使いますか', candidates: ['パソコン', 'スマートフォン', '両方'], recommendation: 'A。社内のパソコンのブラウザーで使う（理由: 業務アプリの既定）' });
const issueWords = (id, brief) => (id === 'Q-20' ? (brief?.usersClosed === true ? DEVICE_WORDS : null) : ISSUE_WORDS[id] ?? null);

const USERS_CLOSED_RECOMMENDATION = '端末は社内の PC のブラウザー、画面の状態は通常・空・読込・エラー・権限不足を持つ（理由: 業務アプリの既定）';

const cell = value => String(value ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '／').trim() || '—';
// 道具が立てた未決の行の文の末尾の印。依頼の問いの行は「（依頼の問い）」、非機能の観点の行は「（非機能の観点）」。
// 骨子の合意で「分からない」とした項目から、展開（intake expand）が立てた未決の行の印は「（骨子の未決）」（定義は requirements-weight.mjs）。
export { BRIEF_UNKNOWN_MARK, INTAKE_ASPECT_MARK, INTAKE_QUESTION_MARK };
// 骨子の未決の印も数える（骨子の 1 枚で「分からない・ほかの人に聞く」とした印つきの点の行は、観点の未決を兼ね、依頼の問いに結ばれる）。
const marked = text => [INTAKE_QUESTION_MARK, INTAKE_ASPECT_MARK, BRIEF_UNKNOWN_MARK, BRIEF_AMEND_MARK].some(mark => String(text ?? '').includes(mark));
const briefUnknownName = entry => entry.name ?? `${entry.label}${entry.key ? `「${entry.key}」` : ''}`;
// 未決の一覧の表の見出しの行（雛形の未決の行が無い組で、行を表の終わりに足す時に探す）。
const ISSUE_TABLE_HEADER = /^\| 決めること \| 未決ID \|[^\n]*\n\|[-| :]+\|[ \t]*$/m;

// 2 件目からの依頼で、重い観点に重なる依頼の問いを聞く時の 2 問（今の決まりのままでよいか）。
const CARRIED_CANDIDATES = Object.freeze(['今回もこのままでよい', '今回は違う（下に書く）']);
const CLOSED_ISSUE_STATE = /^(?:決定|決まった|解決|取り下げ|不採用|対象外)/;
/**
 * 2 件目からの依頼の展開で立てる行。依頼の問い（questionPlan）と、重い観点に重なる問いごとの「今の決まりのままでよいか」の問い。
 * - 決まっている観点（値があり、開いた未決を指さない行）は、値を題と「困ること」（【観点】値 の形）に入れて見せる。題に値を入れるのは、
 *   答えを、その人が見た値に結ぶため。承認を止める重い問いにする（観点の行は ID で指さない。答えの文は観点の値に入れる物ではない）。
 * - まだ決まっていない観点（開いた未決を指す行）は、別の未決を作らず、その未決を問いに結ぶ（linked）。全部がまだ決まっていない時は、
 *   問いを立てずに、今ある未決だけを結ぶ（その未決の答えで、問いも閉じる）。
 * @returns {{ plan: object[], linked: Record<string, string[]> }}
 */
function carriedPlan({ asked, askedIds, questionPlan, issuesText, overallText }) {
  const plan = questionPlan(), linked = {};
  const cellsOf = line => line.trim().slice(1, -1).split('|').map(text => text.trim());
  const rows = new Map();
  let header = null;
  for (const line of overallText.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.startsWith('|')) { header = null; continue; }
    if (header === null) { header = cellsOf(line); continue; }
    if (!header.includes('観点') || !header.includes('値')) continue;
    const cells = cellsOf(line), at = name => cells[header.indexOf(name)] ?? '';
    if (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(at('観点')) && !rows.has(at('観点'))) rows.set(at('観点'), { value: at('値'), state: at('状態'), issue: /^ISS-\d+$/.exec(at('未決'))?.[0] ?? null, answerer: header.includes('答える人') ? at('答える人') : '' });
  }
  const issueHeader = cellsOf(ISSUE_TABLE_HEADER.exec(issuesText)?.[0].split('\n')[0] ?? '| |');
  const issueCells = id => { const line = issuesText.split('\n').find(text => new RegExp(`^\\| [^|\\n]* \\| ${id} \\|`).test(text)); return line ? cellsOf(line) : null; };
  const issueOpen = id => { const cells = issueCells(id); return Boolean(cells) && !CLOSED_ISSUE_STATE.test(cells.at(-1) ?? ''); };
  // 後で決めるにした未決（決める時が「作る前」でない、開いた未決）。問いには「後で決める」と出し、その未決を結ぶ（依頼の承認は、答える人の画面の
  // 「決まらないまま作り始めてよい」の答えを、ほかの問いと同じに数える）。
  const issueLater = id => { const when = issueCells(id)?.[issueHeader.indexOf('決める時')] ?? ''; return when !== '' && when !== '作る前'; };
  const usable = value => value !== '' && value !== '—' && !/^未確定/.test(value);
  for (const question of [...ASPECT_QUESTION_IDS].sort()) {
    if (!askedIds.has(question)) continue;
    const decided = [], open = [];
    for (const aspect of HEAVY_NON_FUNCTIONAL_ASPECTS.filter(name => ASPECTS[name]?.question === question)) {
      const row = rows.get(aspect);
      if (!row) continue;
      if (row.issue && issueOpen(row.issue)) open.push({ aspect, issue: row.issue, word: issueLater(row.issue) ? '後で決める' : 'まだ決まっていない' });
      else if (usable(row.value) && row.state !== '未決') decided.push({ aspect, value: row.value });
      // 値も、開いた未決も無い行: 決まった事として見せる物も、答えを待つ未決も無い。最初の依頼と同じ形の観点の未決を立てて、観点の行に結ぶ
      // （題にも結びにも入らないまま、依頼の承認まで通さない）。
      else plan.push({ question, aspect, title: `${intakeAspectTitlePrefix(aspect)}${ASPECTS[aspect].text}${INTAKE_ASPECT_MARK}`, stops: true, trouble: ASPECTS[aspect].trouble, recommendation: '—',
        candidates: candidateCell(ASPECTS[aspect].candidates), ...(row.answerer && row.answerer !== '—' ? { answerer: row.answerer } : {}) });
    }
    if (decided.length) {
      plan.push({ question, stops: true, recommendation: '—', candidates: candidateCell(CARRIED_CANDIDATES),
        // 題は観点の名前だけ（値は、困ることの【観点】値の並びにだけ置く。題と困ることで同じ値を 2 回読ませない）。
        title: `前に決めた決まり（${[...decided, ...open].map(entry => entry.aspect).join('、')}）は、今回もこのままでよいですか${INTAKE_QUESTION_MARK}`,
        trouble: `今回だけ違う決まりにしたい時に、前の決まりのまま作ってしまう${decided.map(entry => `【${entry.aspect}】${entry.value}`).join('')}${open.map(entry => `【${entry.aspect}】${entry.word}（${entry.issue}）`).join('')}` });
    }
    if (open.length) linked[question] = open.map(entry => entry.issue);
  }
  return { plan, linked };
}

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
  // 骨子の 1 枚の「誰に確かめるか」で、依頼した人のほかの人が選ばれた事（項目の ID → その人）。
  const topicWho = new Map((Array.isArray(brief?.askTo) ? brief.askTo : []).filter(entry => entry?.kind === 'named' || entry?.kind === 'other').map(entry => [entry.id, cell(entry.who)]));
  const asked = (Array.isArray(humanQuestions) ? humanQuestions : []).filter(item => typeof item?.id === 'string');
  const askedIds = new Set(asked.map(item => item.id));
  const briefPlan = (Array.isArray(brief?.briefUnknowns) ? brief.briefUnknowns : []).map(entry => ({
    // question のある物は、同じ事を聞く依頼の問いを兼ねる骨子の未決（成功の姿）。その問いの未決を別に立てず、この 1 件に結ぶ。
    question: entry.question && askedIds.has(entry.question) ? entry.question : null, brief: true, stops: true, recommendation: '—', aspect: entry.aspect ?? null, candidates: candidateCell(entry.candidates),
    // askTopic のある物は、骨子の 1 枚の「誰に確かめるか」のその事で選ばれた人が答える（選ばれていなければ、依頼した人）。
    // answerer のある物は、骨子の 1 枚で決まった聞く相手（依頼した人が書いたか、見て合意した人）が答える。
    ...(entry.answerer ? { answerer: cell(entry.answerer) } : entry.askTopic ? { answerer: topicWho.get(entry.askTopic) ?? INTAKE_ANSWERER } : {}),
    // title のある物は、骨子の 1 枚で「分からない・ほかの人に聞く」を選んだ気になった点と、整理した骨子の「まだ決まっていないこと」（展開が文を作る）。
    // amend のある物は、直しのある骨子の合意の後の、合意した骨子と直した骨子の違い 1 つ（印は「（骨子の直し）」。依頼した人が、前と後を見て答える）。
    title: entry.title ? `${entry.title}${entry.amend ? BRIEF_AMEND_MARK : BRIEF_UNKNOWN_MARK}`
      // 名前は、骨子の 1 枚の「まだ決まっていないこと」に出した名前と同じ（intake-brief.mjs の unknownName。台帳の言い回しのままにしない）。
      // 記録の無い項目（データ・成功の姿。台帳の状態の text が「記録なし」）は、人が「分からない」と答えた物ではないので、そう書かない。
      : `骨子の${briefUnknownName(entry)}: ${entry.text === '記録なし' ? '骨子ではまだ聞いていない' : '骨子の合意で「分からない」とした'}（聞く相手: ${entry.ask || '未定'}）${BRIEF_UNKNOWN_MARK}`,
    trouble: entry.trouble ?? `${briefUnknownName(entry)}が決まらないと、作るものを決められない`,
  }));
  // 骨子の 1 枚の「誰に確かめるか」で選ばれた人（依頼した人のほかの人）を、その事に当たる重い観点の行と未決の「答える人」に書く
  // （雛形のままの組に、最初に観点と未決を立てる時だけ。目的と範囲の文書の答える人の表にも、展開が同じ人を足している）。
  const askWho = new Map();
  for (const entry of (Array.isArray(brief?.askTo) ? brief.askTo : [])) {
    if (entry?.kind !== 'named' && entry?.kind !== 'other') continue;
    for (const aspect of OUTLINE_ASK_TOPICS.find(topic => topic.id === entry.id)?.aspects ?? []) askWho.set(aspect, cell(entry.who));
  }
  const answererOf = aspect => askWho.get(aspect) ?? INTAKE_ANSWERER;
  const issueRow = (entry, id) => `| ${cell(entry.title)} | ${id} | ${entry.stops ? `止める（${unit}）` : '止めない'} | 戻せる | ${entry.answerer ?? INTAKE_ANSWERER} | 作る前 | ${cell(entry.trouble)} | ${entry.candidates ?? '—'} | ${INTAKE_ANSWERER} | ${cell(entry.recommendation)} | 作る前 | — | 未決 |`;
  // 依頼の人の問い（観点の問いと、骨子の未決が兼ねる問いを除く）を未決にする時の行。最初の依頼でも 2 件目からの依頼でも同じ言葉にする。
  const tiedQuestions = new Set(briefPlan.map(entry => entry.question).filter(Boolean));
  const questionPlan = () => {
    const list = [];
    for (const item of asked) {
      if (ASPECT_QUESTION_IDS.has(item.id) || tiedQuestions.has(item.id)) continue;
      const heavy = HEAVY_QUESTIONS[item.id];
      const words = heavy ? null : issueWords(item.id, brief);
      if (words) { list.push({ question: item.id, title: `${words.title}${INTAKE_QUESTION_MARK}`, stops: false, trouble: '決めないと、作る中身と確かめ方がずれる', recommendation: words.recommendation ?? '—', candidates: candidateCell(words.candidates) }); continue; }
      list.push(heavy
        ? { question: item.id, title: `${heavy.label}: ${item.question}${INTAKE_QUESTION_MARK}`, stops: true, trouble: heavy.trouble, recommendation: '—' }
        : { question: item.id, title: `${item.question}${INTAKE_QUESTION_MARK}`, stops: false, trouble: '決めないと、作る中身と確かめ方がずれる',
          // 使う人の事を骨子の合意で閉じた時（展開）は、おすすめも、残り（端末・画面の状態）だけの文にする。
          recommendation: (brief?.usersClosed === true && item.id === 'Q-20' ? USERS_CLOSED_RECOMMENDATION : LIGHT_RECOMMENDATIONS[item.id]) ?? '—' });
    }
    return list;
  };
  // 展開の出力の知らせ（骨子の 1 枚で人が選んだ、印つきの点の答えを、道具がどう扱ったか。AI が読む）。
  const notes = [];
  if (!TEMPLATE_ISSUE_ROW.test(issuesText)) {
    // 既に未決の行がある組（2 件目からの依頼）。依頼の問いと観点は重ねて立てず、骨子の未決の行だけを表の終わりに足す。
    // 骨子の 1 枚で人が選んだ、印つきの点の答えは、02 の行を道具が書き換えない（既にある行は人と AI が決めた物）。黙って落とさず、
    // 「この答えを 02 のその観点の行に入れて、変更の記録に書く」と知らせる。
    const chosen = (Array.isArray(brief?.aspectAnswers) ? brief.aspectAnswers : []).filter(entry => BRIEF_CONCERN_ASPECTS.includes(entry?.aspect));
    if (chosen.length) {
      const overallRows = (await readFile(overallPath, 'utf8')).split('\n').map(line => line.split('|').map(text => text.trim()));
      for (const entry of chosen) {
        const row = overallRows.find(cells => cells[3] === entry.aspect && /^NF-\d+$/.test(cells[2] ?? '')) ?? [];
        const id = row[2] ?? null, value = cell(entry.value), place = `${OVERALL_PATH} の${entry.aspect}の行（${id ?? 'ID は文書で確かめる'}）`;
        const openIssue = /^ISS-\d+$/.exec(row[8] ?? '')?.[0] ?? null;
        // 今の行と同じ答えなら直す物は無い。行が未決を指す時は、その未決が承認を止めているので、行だけを直さず、回答の画面で人に閉じてもらう。
        if (row[4] === value) { notes.push(`骨子の 1 枚で人が選んだ${entry.aspect}の答え「${value}」は、今の${place}の値と同じです。行を直さず、聞き直しません。`); continue; }
        if (row[7] === '未決' && openIssue) { notes.push(`骨子の 1 枚で人が選んだ${entry.aspect}の答え「${value}」は、まだ要件の文書に入っていません。${place}は、承認を止める未決 ${openIssue} を指しています。行は直さず、回答の画面の ${openIssue} で、この答えでよいかを依頼した人に確かめてください。`); continue; }
        notes.push(`骨子の 1 枚で人が選んだ${entry.aspect}の答え「${value}」は、まだ要件の文書に入っていません。${place}の値に入れ、出どころを「依頼した人（骨子の合意${brief?.agreement?.date ? ` ${brief.agreement.date}` : ''}）」にして、変更の記録に書いてください（既にある行なので、道具は書き換えていません。骨子で答えた事なので、聞き直しません）。`);
      }
    }
    // 2 件目からの依頼の展開: 依頼の問いを、最初の依頼と同じ言葉で未決にして、依頼した人の回答の画面で聞く（会話でもう一度聞かない）。
    // 製品に 1 組の重い観点は重ねて立てず、今の決まりを値つきで見せて「今回もこのままでよいか」を聞く（carriedPlan）。
    // 答える人の表に「依頼した人」が無い前の組では立てない（答える人のいない未決になる。今までどおり会話で聞く）。
    const productText = brief ? await readFile(join(pathInside(root, REQUIREMENTS_DIRECTORY), PRODUCT_DOCUMENT_NAME), 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; }) : '';
    const carried = new RegExp(`^\\| ${INTAKE_ANSWERER} \\|`, 'm').test(productText)
      ? carriedPlan({ asked, askedIds, questionPlan, issuesText, overallText: await readFile(overallPath, 'utf8') }) : { plan: [], linked: {} };
    const added = [...carried.plan, ...briefPlan];
    const linkedOnly = () => { if (Object.keys(carried.linked).length) manifest.questionIssues = carried.linked; return { notes }; };
    if (!added.length) return linkedOnly();
    const header = ISSUE_TABLE_HEADER.exec(issuesText);
    if (!header) throw new Error(`未決の一覧（${ISSUES_PATH}）の表が見つからず、骨子の未決の行を足せません。`);
    const lines = issuesText.slice(header.index + header[0].length).split('\n');
    let count = 0;
    while (count + 1 < lines.length && lines[count + 1].startsWith('|')) count += 1;
    const end = header.index + header[0].length + lines.slice(0, count + 1).join('\n').length;
    const { ISS: addedIds } = await allocateIds(root, { ISS: added.length });
    await atomicWrite(issuesPath, `${issuesText.slice(0, end)}\n${added.map((entry, index) => issueRow(entry, addedIds[index])).join('\n')}${issuesText.slice(end)}`);
    if (briefPlan.length) manifest.briefIssues = added.map((entry, index) => (entry.brief ? addedIds[index] : null)).filter(Boolean);
    // 値も未決も無かった観点の行に、立てた未決を結ぶ（未決の列に ID、状態を未決に。値は空のまま、答える人の画面で聞く）。
    const raised = added.map((entry, index) => (entry.aspect && !entry.brief ? { aspect: entry.aspect, id: addedIds[index] } : null)).filter(Boolean);
    if (raised.length) {
      let header = null;
      const overallLines = (await readFile(overallPath, 'utf8')).replace(/\r\n/g, '\n').split('\n').map(line => {
        if (!line.startsWith('|')) { header = null; return line; }
        const cells = line.trim().slice(1, -1).split('|').map(text => text.trim());
        if (header === null) { header = cells; return line; }
        const found = header.includes('観点') && header.includes('未決') ? raised.find(entry => entry.aspect === cells[header.indexOf('観点')]) : null;
        if (!found || found.done) return line;
        found.done = true;
        cells[header.indexOf('未決')] = found.id;
        if (header.includes('状態')) cells[header.indexOf('状態')] = '未決';
        if (header.includes('値')) cells[header.indexOf('値')] = '';
        return `| ${cells.join(' | ')} |`;
      });
      await atomicWrite(overallPath, overallLines.join('\n'));
    }
    // 問いと未決の結び: 新しく立てた行と、まだ決まっていない観点の今ある未決（別の未決を作らず、その未決の答えを待つ）。
    const links = {};
    added.forEach((entry, index) => { if (entry.question) (links[entry.question] ??= []).push(addedIds[index]); });
    for (const [question, ids] of Object.entries(carried.linked)) links[question] = [...(links[question] ?? []), ...ids];
    if (Object.keys(links).length) manifest.questionIssues = links;
    return { notes };
  }
  const plan = questionPlan();
  let overall = await readFile(overallPath, 'utf8');
  const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const templateAspectRow = aspect => new RegExp(`^\\| 未確定 \\| 未確定 \\| ${escaped(aspect)} \\|(?:[^|\\n]*\\|){4}([^|\\n]*)\\|[ \\t]*$`, 'm');
  // 骨子の 1 枚で、印（aspect）の付いた気になった点に人が答えた観点。その観点は、展開の後にもう 1 回聞かない（未決を 2 件にしない）。
  // - 人が選んだ答え（brief.aspectAnswers）: 未決を立てず、02 の観点の行をその答えで埋める（下）。
  // - 「分からない・ほかの人に聞く」（briefUnknowns の aspect つきの物）: 観点の未決を別に立てず、骨子の未決の行 1 件を観点の行に結ぶ。
  // 使えるのは、印にできる観点で、02 の観点の行が雛形のまま（道具が埋める行）の時だけ。そうでない時は、今までどおり観点の未決を立てて聞く。
  const briefAspect = aspect => BRIEF_CONCERN_ASPECTS.includes(aspect) && HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect) && templateAspectRow(aspect).test(overall);
  const usableValue = value => { const text = cell(value); return text !== '—' && !/^(?:-|–|―|未確定|なし|無し|該当なし)/.test(text) && !UNDECIDED_WORDS.test(text); };
  const chosenAspects = new Map();
  for (const entry of (brief?.agreement && Array.isArray(brief?.aspectAnswers) ? brief.aspectAnswers : [])) {
    if (briefAspect(entry?.aspect) && !chosenAspects.has(entry.aspect) && usableValue(entry.value)) chosenAspects.set(entry.aspect, entry);
  }
  const unknownAspects = new Map();
  for (const entry of briefPlan) {
    if (entry.aspect && briefAspect(entry.aspect) && !chosenAspects.has(entry.aspect) && !unknownAspects.has(entry.aspect)) unknownAspects.set(entry.aspect, entry);
    else entry.aspect = null;
  }
  for (const aspect of HEAVY_NON_FUNCTIONAL_ASPECTS) {
    const entry = ASPECTS[aspect];
    const question = entry?.question && askedIds.has(entry.question) ? entry.question : null;
    if (chosenAspects.has(aspect)) continue;
    if (unknownAspects.has(aspect)) { unknownAspects.get(aspect).question = question; continue; }
    plan.push({ question, aspect, title: `${intakeAspectTitlePrefix(aspect)}${entry?.text ?? aspect}${INTAKE_ASPECT_MARK}`, stops: true, trouble: entry?.trouble ?? `${aspect}が決まらないと、作る前に決める非機能が埋まらない`, recommendation: '—', candidates: candidateCell(entry?.candidates), answerer: answererOf(aspect) });
  }
  plan.push(...briefPlan);
  if (!plan.length && !chosenAspects.size) return { notes };
  const { ISS: ids } = plan.length ? await allocateIds(root, { ISS: plan.length }) : { ISS: [] };
  const rows = plan.map((entry, index) => issueRow(entry, ids[index]));
  if (briefPlan.length) manifest.briefIssues = plan.map((entry, index) => (entry.brief ? ids[index] : null)).filter(Boolean);
  if (rows.length) await atomicWrite(issuesPath, issuesText.replace(TEMPLATE_ISSUE_ROW, rows.join('\n')));
  // 観点の行の「未決」の列（最後の列）に、その観点の未決の ID を書く（雛形の行の「未確定」の時だけ）。
  plan.forEach((entry, index) => {
    if (!entry.aspect) return;
    const row = new RegExp(`^(\\| [^|\\n]* \\| [^|\\n]* \\| ${entry.aspect.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\|(?:[^|\\n]*\\|){4})[^|\\n]*\\|[ \\t]*$`, 'm');
    overall = overall.replace(row, (_, head) => `${head} ${ids[index]} |`);
  });
  // 雛形のままの観点の行（決めること・ID の列が「未確定」）にだけ、番号・答える人・出どころ・状態を置く。
  // 軽い観点は値を「未確定」のまま残す（AI が値を書くまで non-functional-aspect-uncovered が止める）。重い観点は値を空にして未決にする。
  // AI や人が既に書いた行（ID の列が「未確定」でない行）は変えない。
  // 骨子の 1 枚で人が選んだ答えのある観点の行は、その答えで埋める（出どころは骨子の合意。状態は合意）。同じ事を骨子の合意の記録
  // （取り込みの記録の briefAgreements）と依頼の記録（briefAspects）に残し、点検と承認が行と照らす（出どころにそう書いただけの行は通らない）。
  const left = NON_FUNCTIONAL_ASPECTS.filter(aspect => templateAspectRow(aspect).test(overall));
  const agreed = [];
  if (left.length) {
    const { NF: nfIds } = await allocateIds(root, { NF: left.length });
    left.forEach((aspect, index) => {
      const chosen = chosenAspects.get(aspect);
      if (chosen) {
        const value = cell(chosen.value);
        agreed.push({ id: nfIds[index], aspect, value, intake: String(manifest.id), concern: String(chosen.concern ?? ''), briefVersion: String(brief.agreement.version), receipt: String(brief.agreement.receipt) });
        overall = overall.replace(templateAspectRow(aspect), () => `| ${cell(chosen.question ?? aspect)} | ${nfIds[index]} | ${aspect} | ${value} | ${INTAKE_ANSWERER} | ${briefChoiceSource(brief.agreement)} | 合意 | — |`);
        notes.push(`${OVERALL_PATH} の${aspect}の行（${nfIds[index]}）は、人が骨子の 1 枚で選んだ答え「${value}」で埋めました。書き直さず、聞き直しません（値や出どころを変えると、承認が止まります）。`);
        return;
      }
      overall = overall.replace(templateAspectRow(aspect), (_, issue) => (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect) && /^ISS-\d+$/.test(issue.trim())
        ? `| ${aspect} | ${nfIds[index]} | ${aspect} |  | ${answererOf(aspect)} | AI の提案 | 未決 | ${issue.trim()} |`
        : `| ${aspect} | ${nfIds[index]} | ${aspect} | 未確定 | ${answererOf(aspect)} | AI の提案 | 提案 | — |`));
    });
  }
  await atomicWrite(overallPath, overall);
  if (agreed.length) {
    const recordPath = join(pathInside(root, REQUIREMENTS_DIRECTORY), ANSWER_IMPORT_RECORD_NAME);
    let record = { schemaVersion: ANSWER_IMPORT_RECORD_SCHEMA_VERSION, sections: [] };
    try { record = parseAnswerImportRecord(await readFile(recordPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw new Error(`取り込みの記録（${ANSWER_IMPORT_RECORD_NAME}）が読めず、骨子の合意の記録を足せません: ${error.message}`); }
    record.briefAgreements = [...(Array.isArray(record.briefAgreements) ? record.briefAgreements : []), ...agreed];
    await atomicWrite(recordPath, `${JSON.stringify(record, null, 2)}\n`);
    manifest.briefAspects = agreed.map(({ id, aspect, value, concern, briefVersion }) => ({ id, aspect, value, concern, briefVersion }));
  }
  const map = {};
  plan.forEach((entry, index) => { if (entry.question) (map[entry.question] ??= []).push(ids[index]); });
  manifest.questionIssues = map;
  return { notes };
}

/**
 * 照合の通った画面からの取り込みで閉じた、依頼の台帳の人の問いの ID（形 3 の依頼だけ。ほかは空）。
 * 依頼の作成で道具が結んだ未決（manifest.questionIssues）の全部に、行の文に道具の印（依頼の問い・非機能の観点）を持ったまま、答える人の決まった答えが
 * 照合の通った取り込みの節にある時だけ数える。未決の行の状態を「決定」に書き換えただけでは数えない。
 * 答える人が画面で「分からない」に続けて「決まらないまま作り始めてよい」と答え、未決の行の 決める時・決める人・仮の答え がその答えの
 * とおりになっている未決も数える（まとまりの承認の判定が、その未決を後で決めてよいと数えるのと同じ照らし方）。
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
  const deferrals = screenDeferrals(model, verified);
  const later = issue => { const deferral = deferrals.get(issue.id); return Boolean(deferral) && deferral.ok === true && deferralState(issue, deferral).counts; };
  for (const [questionId, issueIds] of Object.entries(map)) {
    if (!Array.isArray(issueIds) || !issueIds.length) continue;
    const all = issueIds.every(issueId => {
      const issue = model.issues.find(row => row.id === issueId);
      return Boolean(issue) && marked(issue.title) && (answered(issueId, issue.answerer?.name ?? null) || later(issue));
    });
    if (all) closed.add(questionId);
  }
  return closed;
}

export const ISSUES_DOCUMENT_PATH = ISSUES_PATH;

async function screenModel(root) {
  const dir = pathInside(root, REQUIREMENTS_DIRECTORY);
  if (!await exists(dir)) return null;
  const sources = await readRequirementSources(dir);
  const model = parseRequirementSet(sources);
  let recordText = null;
  try { recordText = await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { verified } = checkAnswerImports({ files: sources, model, recordText });
  return { model, verified };
}

/**
 * 骨子の直しの問い（expected: 展開が書くのと同じ題・困ること・候補。違いの並び）ごとに、正本の未決の一覧の今の様子を返す（書かない）。
 * state: ok（同じ題と困ることの行があり、依頼した人の照合の通った画面の決まった答えがある）／unanswered（行はあるが、その答えが無い）／
 * answerer（行の答える人が依頼した人でない）／changed（記録の ID の行はあるが、題か困ることが違う）／missing（行が無い）。
 * row は、展開が書くのと同じ形の行（足し直す・戻す時に、そのまま貼れる）。行は、依頼の記録の ID ではなく、題と困ることの文で探す。
 */
export async function briefAmendRowStates(root, manifest, expected) {
  const loaded = await screenModel(root);
  const issues = loaded?.model.issues ?? [];
  const answered = loaded ? screenAnswerLookup(loaded.model, loaded.verified) : () => false;
  const norm = text => bareText(cell(text));
  const recorded = Array.isArray(manifest?.brief?.amended?.issues) ? manifest.brief.amended.issues : [];
  const used = new Set(issues.map(issue => issue.id));
  const taken = new Set();
  let last = Math.max(0, ...[...used].map(id => Number(/^ISS-(\d+)$/.exec(id)?.[1] ?? 0)));
  const unit = cell(manifest?.title);
  return expected.map((entry, index) => {
    const title = `${entry.title}${BRIEF_AMEND_MARK}`;
    const line = id => `| ${cell(title)} | ${id} | 止める（${unit}） | 戻せる | ${INTAKE_ANSWERER} | 作る前 | ${cell(entry.trouble)} | ${candidateCell(entry.candidates)} | ${INTAKE_ANSWERER} | — | 作る前 | — | 未決 |`;
    const match = issues.find(issue => !taken.has(issue.id) && norm(issue.title) === norm(title) && norm(issue.trouble) === norm(entry.trouble));
    if (match) {
      taken.add(match.id);
      const mine = (match.answerer?.name ?? null) === INTAKE_ANSWERER;
      return { state: !mine ? 'answerer' : answered(match.id, INTAKE_ANSWERER) ? 'ok' : 'unanswered', id: match.id, row: line(match.id) };
    }
    const known = typeof recorded[index] === 'string' && /^ISS-\d+$/.test(recorded[index]) ? recorded[index] : null;
    const there = known && !taken.has(known) ? issues.find(issue => issue.id === known && String(issue.title ?? '').trim().endsWith(BRIEF_AMEND_MARK)) : null;
    if (there) { taken.add(known); return { state: 'changed', id: known, row: line(known) }; }
    const id = known && !used.has(known) ? known : `ISS-${String(last += 1).padStart(2, '0')}`;
    used.add(id);
    return { state: 'missing', id, row: line(id) };
  });
}

/**
 * 依頼の記録の briefIssues（展開が立てた、骨子の未決・骨子の直しの未決の ID）のうち、正本の未決の一覧に、題の終わりの印のまま残っていない物の ID。
 * その記録の無い依頼・要件の正本の組が無い時は空。
 */
export async function briefIssueRowsMissing(root, manifest) {
  const ids = (Array.isArray(manifest?.briefIssues) ? manifest.briefIssues : []).filter(id => typeof id === 'string');
  if (!ids.length) return [];
  const loaded = await screenModel(root);
  if (!loaded) return [];
  const kept = new Set(loaded.model.issues.filter(issue => [BRIEF_UNKNOWN_MARK, BRIEF_AMEND_MARK].some(mark => String(issue.title ?? '').trim().endsWith(mark))).map(issue => issue.id));
  return ids.filter(id => !kept.has(id));
}

// 2 件目からの依頼の「今の決まり」の問いの題の頭と、見せた値のままでよいとする答え。
const CARRIED_TITLE_HEAD = '前に決めた決まり（';
const CARRIED_KEEP_ANSWER = '今回もこのままでよい';

/**
 * 回答の画面の答えで閉じたと数える依頼の問い（questionIds）の、問いと未決の結びの確かめ（書かない）。返すのは、人に見せる文の列。
 * - 1 つの未決は、1 つの問いにだけ結ぶ。
 * - 観点を持つ問い（権限・機密と出力・監査・法規／費用・配備先と実行の権限）は、観点ごとに、その観点の未決（題の頭と印）か、その観点の値を見せた
 *   「今の決まり」の問いか、観点の行の「未決」の列が指す未決が結ばれているか、骨子の 1 枚で人が選んだ答えで埋めた観点である事。
 * - ほかの問いに結ぶ未決は、題の終わりが「依頼の問い」か「骨子の未決」の印である事。
 * - 「今の決まり」の問いに「今回もこのままでよい」と答えた時は、困ることに見せた値（【観点】値）が、今の観点の行の値と同じである事。
 */
export async function questionLinkProblems(root, manifest, questionIds) {
  const map = manifest?.questionIssues;
  if (!map || typeof map !== 'object' || Array.isArray(map) || !questionIds.length) return [];
  const loaded = await screenModel(root);
  if (!loaded) return [];
  const { model, verified } = loaded;
  const byId = new Map(model.issues.map(issue => [issue.id, issue]));
  const titleOf = id => String(byId.get(id)?.title ?? '').trim();
  const norm = text => bareText(cell(text));
  let overallText = '';
  try { overallText = (await readFile(pathInside(root, OVERALL_PATH), 'utf8')).replace(/\r\n/g, '\n'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const rows = new Map();
  const cellsOf = line => line.trim().slice(1, -1).split('|').map(text => text.trim());
  let header = null;
  for (const line of overallText.split('\n')) {
    if (!line.startsWith('|')) { header = null; continue; }
    const cells = cellsOf(line);
    if (header === null) { header = cells; continue; }
    if (!header.includes('観点') || !header.includes('値')) continue;
    const aspect = cells[header.indexOf('観点')];
    if (HEAVY_NON_FUNCTIONAL_ASPECTS.includes(aspect) && !rows.has(aspect)) rows.set(aspect, { value: cells[header.indexOf('値')] ?? '', issue: header.includes('未決') ? /^ISS-\d+$/.exec(cells[header.indexOf('未決')] ?? '')?.[0] ?? null : null });
  }
  const problems = [];
  const owner = new Map();
  for (const [question, ids] of Object.entries(map)) {
    for (const id of Array.isArray(ids) ? ids : []) {
      if (owner.has(id) && owner.get(id) !== question) problems.push(`未決 ${id} が、2 つの問い（${owner.get(id)}・${question}）に結ばれています`);
      else owner.set(id, question);
    }
  }
  const chosen = new Set((Array.isArray(manifest.briefAspects) ? manifest.briefAspects : []).map(entry => entry?.aspect));
  const decided = screenDecidedAnswers(model, verified);
  const shownParts = new RegExp(`【(${HEAVY_NON_FUNCTIONAL_ASPECTS.map(aspect => aspect.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})】`, 'g');
  for (const question of questionIds) {
    const ids = Array.isArray(map[question]) ? map[question] : [];
    const carried = ids.filter(id => titleOf(id).startsWith(CARRIED_TITLE_HEAD) && titleOf(id).endsWith(INTAKE_QUESTION_MARK));
    const aspects = Object.entries(ASPECTS).filter(([, entry]) => entry.question === question).map(([aspect]) => aspect);
    if (!aspects.length) {
      // 展開の印のある依頼では、題を、展開が作る文と照らす（題は道具が作る文。人に見せる前に書き換えた問いへの答えを、依頼の問いの答えに数えない）。
      // 骨子の未決が兼ねる問い（題の終わりが「骨子の未決」。成功の姿）は、題に骨子の 1 枚の答えが入るので、ここでは照らさない。
      const item = (Array.isArray(manifest.questions) ? manifest.questions : []).find(entry => entry?.id === question);
      const heavy = HEAVY_QUESTIONS[question];
      const made = [ISSUE_WORDS[question]?.title, question === 'Q-20' ? DEVICE_WORDS.title : null, item?.question ? (heavy ? `${heavy.label}: ${item.question}` : item.question) : null]
        .filter(Boolean).map(text => norm(`${text}${INTAKE_QUESTION_MARK}`));
      for (const id of ids) {
        if (![INTAKE_QUESTION_MARK, BRIEF_UNKNOWN_MARK].some(mark => titleOf(id).endsWith(mark))) problems.push(`${question}: 結ばれた未決 ${id} が、依頼の問いの未決ではありません`);
        else if (manifest.heavyProvenance === true && titleOf(id).endsWith(INTAKE_QUESTION_MARK) && !made.includes(norm(titleOf(id)))) problems.push(`${question}: 結ばれた未決 ${id} の題が、展開が書いた問いの文と違います（今の題「${titleOf(id)}」）`);
      }
      continue;
    }
    for (const aspect of aspects) {
      const covered = chosen.has(aspect)
        || ids.some(id => titleOf(id).startsWith(intakeAspectTitlePrefix(aspect)) && titleOf(id).endsWith(INTAKE_ASPECT_MARK))
        || carried.some(id => String(byId.get(id)?.trouble ?? '').includes(`【${aspect}】`))
        || (rows.get(aspect)?.issue ? ids.includes(rows.get(aspect).issue) : false);
      if (!covered) problems.push(`${question}: 観点「${aspect}」の未決（または、その値を見せた「今の決まり」の問い）が、問いに結ばれていません`);
    }
    for (const id of carried) {
      const said = decided.filter(entry => entry?.id === id || (Array.isArray(entry?.issues) && entry.issues.includes(id))).at(-1);
      if (!said || !String(said.answer ?? '').trim().replace(/^[A-J][:：]\s*/, '').startsWith(CARRIED_KEEP_ANSWER)) continue;
      const trouble = String(byId.get(id)?.trouble ?? '');
      const marks = [...trouble.matchAll(shownParts)];
      marks.forEach((mark, index) => {
        const shown = trouble.slice(mark.index + mark[0].length, index + 1 < marks.length ? marks[index + 1].index : undefined).trim();
        // 「まだ決まっていない（ISS-NN）」「後で決める（ISS-NN）」は、値ではなく、結ばれた未決の答えを待つ。
        if (/（ISS-\d+）$/.test(shown)) return;
        const now = rows.get(mark[1])?.value ?? '';
        if (norm(now) !== norm(shown)) problems.push(`${question}: 「${CARRIED_KEEP_ANSWER}」と答えた時に見せた${mark[1]}の値「${shown}」と、今の値「${cell(now)}」が違います（${id}）`);
      });
    }
  }
  return problems;
}

// 骨子の直しの未決の候補のうち、展開が入れた文をそのまま使う答え。
const AMEND_KEEP_ANSWER = '後のとおり';
// 合意した骨子の文に戻す答え。
const AMEND_BACK_ANSWER = '前のまま';
const bareText = text => String(text ?? '').replace(/[\s　]+/gu, '');

/**
 * 骨子の直しの未決に、人が「後のとおり」でない決まった答えを付けたのに、展開が文書に入れた直した後の文が残っている所（書かない・純粋な関数）。
 * - amended: 依頼の記録の brief.amended（diffs の added が、直した後に足された文。issues が違いごとの未決の ID。同じ並び）
 * - answers: 照合の通った画面の取り込みの決まった答え（{ id, issues?, answer }。後の物が新しい）
 * - documents: 見る文書（{ path, text }）
 * 答えの無い未決は返さない（答えが付くまでは、未決そのものが承認を止めている）。空白の違いは見ない。
 * kind は left（直した後に足された文が paths の文書に残っている）か missing（「前のまま」と答えたのに、直しで消された文がどの文書にも戻っていない）。
 * @returns {{ issue: string, label: string, answer: string, kind: 'left'|'missing', text: string, paths: string[] }[]}
 */
export function briefAmendLeftovers({ amended, answers = [], documents = [] }) {
  const diffs = Array.isArray(amended?.diffs) ? amended.diffs : [];
  const issues = Array.isArray(amended?.issues) ? amended.issues : [];
  const texts = documents.map(document => ({ path: document.path, bare: bareText(document.text) }));
  const left = [];
  diffs.forEach((diff, index) => {
    const issue = issues[index];
    if (typeof issue !== 'string') return;
    const answer = answers.filter(entry => entry?.id === issue || (Array.isArray(entry?.issues) && entry.issues.includes(issue))).at(-1);
    if (!answer) return;
    const said = String(answer.answer ?? '').trim();
    if (said.replace(/^[A-J][:：]\s*/, '').startsWith(AMEND_KEEP_ANSWER)) return;
    const label = String(diff.label ?? diff.field ?? '');
    const found = part => { const wanted = bareText(part); return wanted ? texts.filter(document => document.bare.includes(wanted)).map(document => document.path) : []; };
    // 残っている後の文（kind: left）。
    for (const part of Array.isArray(diff?.added) ? diff.added : []) {
      const paths = found(part);
      if (paths.length) left.push({ issue, label, answer: said, kind: 'left', text: String(part), paths });
    }
    // 「前のまま」の時だけ: 直しで消された文が、どの文書にも戻っていない（kind: missing）。「書き直す」の時は、人が書いた文になるので見ない。
    if (!said.replace(/^[A-J][:：]\s*/, '').startsWith(AMEND_BACK_ANSWER)) return;
    for (const part of Array.isArray(diff?.removed) ? diff.removed : []) {
      if (bareText(part) && !found(part).length) left.push({ issue, label, answer: said, kind: 'missing', text: String(part), paths: [] });
    }
  });
  return left;
}

/**
 * 依頼の、骨子の直しの未決の答えと、展開が作った要件の文書を読んで、briefAmendLeftovers を返す（承認 intake approve が使う）。
 * 直しのある合意でない依頼・要件の正本の組が無い時は空。未決の一覧は見ない（未決の行の文そのものが、前と後の文を持つ）。
 */
export async function briefAmendProblems(root, manifest) {
  const amended = manifest?.brief?.amended;
  if (!amended || !Array.isArray(amended.diffs) || !amended.diffs.length) return [];
  const dir = pathInside(root, REQUIREMENTS_DIRECTORY);
  if (!await exists(dir)) return [];
  const sources = await readRequirementSources(dir);
  const model = parseRequirementSet(sources);
  let recordText = null;
  try { recordText = await readFile(join(dir, ANSWER_IMPORT_RECORD_NAME), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { verified } = checkAnswerImports({ files: sources, model, recordText });
  const answers = screenDecidedAnswers(model, verified).map(answer => ({ id: answer.id, issues: answer.issues ?? [], answer: answer.answer }));
  const documents = [];
  for (const path of (Array.isArray(manifest.createdDocuments) ? manifest.createdDocuments : []).filter(value => typeof value === 'string' && value.startsWith(`${REQUIREMENTS_DIRECTORY}/`) && /\.md$/i.test(value) && value !== ISSUES_PATH)) {
    try { documents.push({ path, text: await readFile(pathInside(root, path), 'utf8') }); } catch { /* 無い文書は見ない */ }
  }
  return briefAmendLeftovers({ amended, answers, documents });
}
