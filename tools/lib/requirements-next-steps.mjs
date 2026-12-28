// 要件の道具が出す「次の手」の文（依存の無い小さなモジュール）。
// 承認の断り（requirements-approval.mjs の NEXT_STEPS.template）、intake create の出力の next、requirements check の失敗の stderr、
// requirements views --write の止めの stderr、Stop hook の文（requirements-stop.mjs。hook から重い依存を読まずに使う）が同じ文を使う。

// AI が埋める物（点検の code）。どれかが残るまとまりの問いは、回答の画面に出さない（requirements-views.mjs の止め）。
// requirements-checks.mjs の templateGaps の 4 つの一覧に対応する（templateRows・uncoveredAspects・heavyAspectProvisional・answererMissing）。
export const AI_FILL_CODES = Object.freeze(['template-row-left', 'non-functional-aspect-uncovered', 'heavy-aspect-provisional', 'unknown-answerer']);

// 雛形の残りを埋める手（承認の断りの NEXT_STEPS.template の正本）。
export const AI_FILL_STEP = 'AI が雛形の「未確定」の行・節を中身で埋めるか消し、非機能の 12 の観点の行を値・「該当なし（理由）」・未決の ID のどれかで埋め（重い観点は値を空にして未決にする）、未決の答える人を 00-製品 の答える人の表の人にしてから、回答の画面を作り直す（requirements views --tier 2|3 --write）';

// AI が埋める物が残る間の注意（回答の画面を人に渡さない。人に聞く重い問いの承認の止めは残ってよい）。
export const SCREEN_NOT_YET = '回答の画面はまだ人に渡さない（AI が埋める物が残るまとまりの問いは、回答の画面に出ない）。承認を止める重い問い（人に聞く問い）は残ってよく、回答の画面で人に聞く';

// 画面の移り変わりの表が無い・行が無い時の手（点検の知らせ screen-transitions-missing の後ろ、承認の断りの NEXT_STEPS.screenTransitions、
// requirements views --write の出力の next が同じ文を使う。文はここ 1 か所）。
export const SCREEN_TRANSITIONS_STEP = '21-機能と画面 の「画面」の表の後ろに「画面の移り変わり」の表を足す（列は 操作・元の画面・行き先の画面。条件・未決の列は任意）。画面は画面の表の ID で書き、入口の行の元の画面は「（はじめ）」にする。画面が 1 つでも、入口の行と、同じ画面の中で表示が変わる操作を書く。書いたら requirements views --tier 2|3 --write で図（表示/図/画面の移り変わり.svg）を作り直す';
// 承認の 1 枚の「承認できるか」に出す、人が AI に伝える 1 文（画面があるのに移り変わりの行が無い時）。
export const SCREEN_TRANSITIONS_REQUEST = '21-機能と画面 に画面の移り変わりの表を書いて、表示を作り直してください';

// 人が AI に伝える 1 文（準備中の回答の画面に出す）。
export const PREPARING_REQUEST = '雛形を埋めて回答の画面を作り直してください';

// 骨子の合意の前に書かれた文書の失敗（点検の code。tools/lib/intake-brief.mjs の writtenBeforeBrief が探す）。
export const BEFORE_BRIEF_CODE = 'written-before-brief';
// 骨子の合意の前の依頼がある時の手（言葉は define-work の「骨子の段」の節と同じ: 骨子の台帳・骨子の 1 枚・骨子の合意・展開）。
export const BEFORE_BRIEF_STEP = '骨子の問いを人に出して止まる。骨子の合意と展開（intake expand）の前は、要件の正本の組・設計の文書・実行計画を書かない';
// 合意の前に書いた文書の扱い（雛形を埋めて点検を通す向きへ進ませない）。
export const BEFORE_BRIEF_REMOVE = '骨子の合意の前に書いた文書は、消すか置き場の外へ移す（要件の正本の組は骨子の合意の後に intake expand が作り、同じ名前の文書があると上書きせずに止まる）。雛形を埋めて点検を通そうとしない';
// 製品の 1 件目（要件の正本の組を作ってよい依頼がまだ無く、作成の時に組も無かった）で、合意の前に書いた文書がある時の 1 行。
// この時は、組の点検（雛形・表示・文法）の失敗と次の手を出さない（合意の前の文書を埋めて点検を通す向きへ進ませない）。
export const BEFORE_BRIEF_ONLY_NOTE = '合意の前に書いた文書を消すか置き場の外へ移してから、骨子の問いを人に出す。要件の正本の組のほかの点検は、その後に行う（今は結果を出していない）。';

// 出どころの分からない組（骨子の段の依頼を作った時に、形 3 の文書が既にあったのに、組を作った依頼の記録も作るものの決定の承認も
// 無かった）がある間の知らせ（失敗ではない。requirements check の stdout の notices と、stderr・会話の終わりの点検の先頭の次の手）。
// この間は「雛形を埋める」向きの次の手を出さない（人に聞く前に書いた文書を埋めて点検を通す向きへ進ませない）。
export const SET_WITHOUT_INTAKE_CODE = 'set-without-intake';
// 本数（count）は、前からある正本と確かめられなかった文書の数（Git で数えられなかった時は全部。数えられた時は、依頼を作った時に未追跡・
// 変更あり・無視の対象だった物）。0 本の時（全部が commit 済みで変わっていなかった）は、前からある組と分かるので、弱い知らせだけにする
// （文書を移す・雛形を埋めないの文を出さず、次の手も今までどおり）。
export const SET_WITHOUT_INTAKE_KNOWN = '要件の正本の組は前からある組です（依頼を作った時に、どの文書も Git で commit 済みのまま変わっていなかった）。組を作った依頼の記録がありません。前からある正本として、今までどおり扱う';
export const setWithoutIntakeStep = count => (count > 0
  ? `依頼の記録の無い要件の文書が ${count} 本あります。この会話で人に聞く前に書いた物なら、消すか置き場の外へ移してから、依頼の言い直しと最初の問いを会話に出して止まる。前からある正本なら、そのままにして人に確かめる。骨子の合意の前に、これらの文書の雛形の行を AI の案で埋めない`
  : SET_WITHOUT_INTAKE_KNOWN);
/** 出どころの分からない文書が残っているか（writtenBeforeBrief の unowned があり、本数が 1 本以上）。 */
export const unownedPending = unowned => Boolean(unowned) && unowned.count > 0;
/** @param {{ count: number }} unowned  writtenBeforeBrief の unowned */
export const setWithoutIntakeLine = unowned => `${unownedPending(unowned) ? '次の手' : '知らせ'}（${SET_WITHOUT_INTAKE_CODE}）: ${setWithoutIntakeStep(unowned.count)}。`;
// 出どころの分からない文書が残る間、組の点検の直し方（表示の作り直し・正本の行の直し）に付ける但し書き。
export const UNOWNED_LATER_NOTE = '前からある正本を直した時だけ今行い、この会話で人に聞く前に書いた文書なら、骨子の合意と展開（intake expand）の後に行う';
// 展開の時に、前からある 00-製品 を上書きしなかった時の次の手（出どころの分からない組の印がある依頼だけ。intake expand の next の先頭）。
export const PRODUCT_KEPT_STEP = '00-製品 の「背景と目的」「範囲」「利用者と関係者」は前からある文のままです（展開は既にある 00-製品 を上書きしない）。合意した骨子と違う時は、骨子の文に合わせて直す';

/**
 * 骨子の合意の前の依頼の次の手（行の配列）。依頼ごとの文は、骨子の台帳が空なら「依頼の言い直しと最初の問い…を会話に出して止まる」、
 * そうでなければ出どころの無い項目・骨子の 1 枚・展開の手（intake-brief.mjs の beforeBriefNextStep。呼ぶ側が渡す）。
 * @param {{ id: string, title: string, next: string }[]} intakes  骨子の合意の前の依頼（writtenBeforeBrief の intakes）
 * @param {{ written?: boolean }} [options]  written は、合意の前に書かれた文書（written-before-brief）がある時
 */
export function beforeBriefNextSteps(intakes = [], { written = false } = {}) {
  if (!intakes.length && !written) return [];
  return [
    `次の手（${written ? BEFORE_BRIEF_CODE : '骨子の合意の前の依頼がある'}）: ${BEFORE_BRIEF_STEP}。${written ? `${BEFORE_BRIEF_REMOVE}。` : ''}`,
    ...intakes.map(entry => `- 依頼 ${entry.id}「${entry.title}」: ${entry.next}`),
  ];
}

// intake expand（骨子の合意の後の展開）と、内部の作成（形 3）の後の順。骨子の合意の前の順は intake-brief.mjs の BRIEF_STEPS。
export const INTAKE_NEXT_STEP =`要件の正本の組の雛形の行を AI の案で埋める → requirements views --tier <段> --write → requirements check --tier <段> の AI が埋める物（${AI_FILL_CODES.join('・')}）を 0 件にする → 回答の画面を人に渡して止まる`;

const withTier = (text, tier) => (tier === 2 || tier === 3 ? text.replaceAll('2|3', String(tier)).replaceAll('<段>', String(tier)) : text);

// ---- 展開の出力の最後に出す 3 つの欄（AI が点検を先に打って埋める所を探す・要らない物を読む・番号を何度も採る、を無くす） ----
// 文は、前の版で展開した組（観点の行の ID が「未確定」のまま）でも事実と違わない形にする（「置いてある」と言い切らず、行の形で分ける）。
// fill: AI が埋める所（文書・表・列）と書き方の形。
export const INTAKE_FILL = Object.freeze([
  '00-製品: 目標と測り方・まとまりと順番・作らない文書と理由（背景と目的・範囲・利用者と関係者は合意した骨子の文のまま）',
  '02-全体に関わること の業務の決まり: 製品全体に効く決まりだけ（決まりは 02 かまとまりの文書のどちらか 1 か所に書く。同じ ID を 2 か所に書かない）',
  '02-全体に関わること の非機能: ID が NF-NN で値が「未確定」の行（軽い 6 観点）は、値の欄だけを置き換える（行を丸ごと書き直さない。決めることの欄は書き換えてよい）。値が空で状態が「未決」の行（重い 6 観点）は触らない。ID が「未確定」のままの行（前の版で展開した組）は、全部の列を書く',
  'まとまりの文書: 業務の決まり・状態の移り変わり',
  '要求の文書（要求/）: front matter の 目標・優先度・機能、業務での使われ方、受入条件（決まりを確かめる条件は文末に「（決まり: BR-NN）」。どの決まりにも、確かめる受入条件が 1 つ要る）',
  '20-業務フロー・21-機能と画面（画面の移り変わりを含む）・22-データ（「機能とデータの対応」を含む）・23-用語・24-確かめる例',
  '22-データ の「機能とデータの対応」: 見出しは「| 機能 | DATA-NN 名前 | …」、行の先頭は「機能の名前（FN-NN）」、欄は 作・読・直・消（空欄は触らない）。どのデータにも「作」が 1 つ要る',
  'AI が足した行は出どころ「AI の提案」・状態「提案」にする。人の言葉から来た行は、出どころの括弧の外に依頼・問いの ID を書く',
  '表の先頭の列は名前か文にする（ID で始めない）。「確認中」「未定」などの語を書く行は、未決の列に開いている未決の ID を書く（開いている未決の ID は 30-未決 で見る）',
  '30-未決: 道具が書いた行は直さない。AI が見つけた未決（人に聞かないと決まらない事）は、値を書いて済ませず、ここに行を足す（番号は requirements id --kinds の ISS で採る）',
  '使わない表の雛形の行（先頭が「未確定」の行）は消す（例: 状態を持たないまとまりの「状態の移り変わり」、まとまりだけの決まりが無い時の「業務の決まり」）。データを持たない製品では、22-データ の「機能とデータの対応」の表を、見出しの行（「| 機能 | 未確定 |」）と区切りの行ごと消す。画面の無い製品では、21-機能と画面 の「画面の移り変わり」の行の操作に「該当なし（理由）」と書き、元の画面と行き先の画面を「—」にする',
]);
// skip: この段（展開の後、回答の画面を渡すまで）で読まない物。
export const INTAKE_SKIP = Object.freeze([
  'docs/harness/operations/・docs/product/standards/・vendor/databricks-skills/（標準と公式の skill）',
  '画面・設計の skill と設計の文書（docs/product/functions/・docs/product/ui/・docs/product/interfaces/・docs/product/tests/）',
  '01-回答の記録（道具が書く。直す所が無い）',
  'tools/ のソース（書き方の形は、雛形の表の上の文と、点検の失敗の文にある）',
]);
// ids: 番号の採り方（1 回で採る）。
export const INTAKE_IDS = '番号は requirements id --kinds G=1,BR=2,FN=3,UI=2,DATA=2,EX=3,AC=4 の形で、要る種類と数を 1 回で採る（NF は観点の行に置いてあれば採らない。道具が立てた未決の ISS は採り直さない。AI が見つけた未決を 30-未決 に足す時は、ISS=数 も一緒に採る。手で振らない）';
/** 展開の出力の最後に足す欄（fill・skip・ids）。 */
export const intakeFillGuide = () => ({ fill: [...INTAKE_FILL], skip: [...INTAKE_SKIP], ids: INTAKE_IDS });

// ---- 人に伝える 1 文 ----
// 骨子の合意を記録した時（待つ前に伝える。秒や分の幅は言い切らない）。
export const BRIEF_AGREED_TELL = '骨子の合意を記録しました。これから要件の文書と回答の画面を作ります。数分かかります。できたら、開くファイルをお伝えします。';
export const BRIEF_AGREED_TELL_STEP = 'tell の文を先に人に伝えてから（文を変えない）、';
/** 会話に文で答えた道（approval create --gate brief --via chat --quote）で合意を記録した時に、stderr に出す 2 行（stdout は受領証のパスのまま）。 */
export const briefAgreedLines = intakeId => [
  `tell（人にそのまま伝える文）: ${BRIEF_AGREED_TELL}`,
  `次の手: ${BRIEF_AGREED_TELL_STEP}intake expand --id ${intakeId} で要件の正本の組を作る。`,
];
// ファイルで開いた回答の画面の、答えを保存する所の名前と押すボタンの文字（requirements-answer-page.js の区切りの名前と、
// requirements-answer-page.html の saveLabel と同じ語。試験が実物と照らす）。
export const ANSWER_PAGE_SAVE_SECTION = '書き出す';
export const ANSWER_PAGE_SAVE_LABEL = '答えを file に保存する';
/**
 * 回答の画面を渡す時に人に伝える文（tell）と AI への決まり（next）。人が答える物（問いか、印を付けられる行）が残っていて、
 * 止め（準備中）の無い時だけ作る。絵だけが残る頁（全部答え終えた後・承認の後に表示を作り直した時）では作らない。
 * AI は board を起動しない。ファイルで開いてもらい、答えた後の手（書き出して、保存したファイルの場所を伝える）まで言う。
 * @param {{ answerPages: { answerer: string, page: string, open: boolean, preparing: boolean }[], held: object[], tier?: 2|3|null }} guide  writeRequirementViews の返り値の guide
 * @param {(path: string) => string} absolute  表示/ からの相対パスを絶対パスにする関数
 * @returns {{ tell?: string, next?: string }}
 */
export function answerScreenMessages(guide, absolute) {
  const pages = (guide?.answerPages ?? []).filter(page => page.open === true && !page.preparing);
  if (!pages.length || guide.held?.length) return {};
  const places = pages.map(page => (pages.length > 1 ? `${page.answerer}: ` : '') + absolute(page.page));
  return {
    tell: [
      `回答の画面ができました。次のファイルをブラウザーで開いてください: ${places.length === 1 ? places[0] : ''}`.replace(/ $/, ''),
      ...(places.length > 1 ? places.map(place => `- ${place}`) : []),
      `答え終えたら、画面の「${ANSWER_PAGE_SAVE_SECTION}」の所で「${ANSWER_PAGE_SAVE_LABEL}」を押し、保存したファイルの場所をこの会話で伝えてください。`,
      'board を開いている時は、board の「要件の回答」から開くと、書き出したファイルの受け渡しが要りません。',
    ].join('\n'),
    next: `回答の画面を人に渡す時は、tell の文を人に伝えて止まる（文を変えない。渡した後に表示を作り直しただけの時は、伝え直さない）。回答の画面を渡すために、AI は board を起動しない。人が保存したファイルの場所を伝えたら requirements import --tier ${guide.tier === 2 || guide.tier === 3 ? guide.tier : '2|3'} --file <そのパス> で取り込む。`,
  };
}

// ---- 点検の失敗の code ごとの、次に書く物の形（ソースを読んで形を推し量らせない） ----
export const WRITING_FORMS = Object.freeze({
  'template-row-left': '残った雛形の行を中身で埋める。使わない表なら、その雛形の行を消す',
  'data-without-function': '22-データ の「機能とデータの対応」の表で、そのデータを作る機能の行に「作」を書く（見出し「| 機能 | DATA-NN 名前 | …」、行の先頭「機能の名前（FN-NN）」、欄は 作・読・直・消）',
  'form3-grammar': '表の先頭の列は名前か文にし、ID は 2 列目以降か、名前の後ろの括弧に書く（例: 機能の名前（FN-NN））',
  'rule-without-acceptance': 'その決まりを確かめる受入条件（要求の文書）の文末に「（決まり: BR-NN）」を足す',
  'ai-proposal-agreed': 'AI が足した行は状態を「提案」にする。人の言葉から来た行は、出どころの括弧の外に依頼・問いの ID を書く',
  'heavy-mark-not-from-screen': 'AI が足した行は出どころ「AI の提案」・状態「提案」にする（合意・決定にしない。印は人が回答の画面で付ける）',
  'undecided-without-issue': '未決の列に開いている未決の ID を書くか、「確認中」などの語を消して値を書く',
  'duplicate-id': '同じ ID の行を 1 か所にする（決まりは 02-全体に関わること かまとまりの文書のどちらか 1 か所）',
  'heavy-answer-not-from-screen': '重い未決の答えは AI が書かない。状態を「未決」に戻し、回答の画面で人に聞く',
  'heavy-issue-not-stopping': '重い未決の承認の列は「止める（まとまり名）」にする',
  'undefined-reference': '無い ID を書いた所を、正本にある ID に直すか、その ID の行を足す（番号は requirements id で採る）',
  'heavy-aspect-provisional': '重い観点の行は値を空にし、状態を「未決」、未決の列をその観点の未決の ID にする（仮の値を置かない）',
});
export const NO_SOURCE_NOTE = '書き方の形は上の文と、雛形の表の上の文にある。tools/ のソースは読まない。';
/**
 * 失敗の code ごとの書き方の行。template-row-left は、渡された失敗の行（errors）から、どの文書の何行目かを並べる。
 * @param {Set<string>} set  失敗の code
 * @param {{ code: string, document?: string|null, line?: number|null, detail?: string|null }[]} errors
 */
function writingFormLines(set, errors = []) {
  const lines = [];
  for (const [code, form] of Object.entries(WRITING_FORMS)) {
    if (!set.has(code)) continue;
    let where = '';
    if (code === 'template-row-left') {
      const rows = errors.filter(entry => entry?.code === code && entry.document);
      const places = [...new Set(rows.map(entry => `${entry.document}${entry.line ? ` ${entry.line} 行目` : ''}`))];
      if (places.length) where = `（残っている所: ${places.slice(0, 30).join('、')}${places.length > 30 ? ` ほか ${places.length - 30} か所` : ''}）`;
    }
    lines.push(`書き方（${code}）: ${form}${where}。`);
  }
  if (lines.length) lines.push(NO_SOURCE_NOTE);
  return lines;
}

/** intake create の出力の next（段を入れた文）。 */
export const intakeNextStep = tier => withTier(INTAKE_NEXT_STEP, Number(tier));

/**
 * 点検の失敗の code のまとまりごとの次の手（行の配列。requirements check の stderr と Stop hook の文が使う）。
 * AI が埋める物が残る時は、雛形を埋める手と「回答の画面はまだ渡さない」を先に書く。
 * 骨子の合意の前の依頼がある時（brief）は、その手を最初に書く（骨子の問いを人に出して止まる。展開の後の順はその後ろ）。
 * @param {string[]} codes  失敗の code（重なってよい）
 * @param {2|3|null} tier
 * 出どころの分からない文書が残る間（unownedPending）は、雛形を埋める手と「回答の画面はまだ渡さない」を出さない（その次の手 setWithoutIntakeLine は、
 * 呼ぶ側が先頭に出す）。表示の作り直しと正本の行の直しの手には、但し書き（UNOWNED_LATER_NOTE）を付ける。ほかの次の手は今までどおり。
 * @param {{ brief?: { id: string, title: string, next: string }[], unowned?: object|null, errors?: object[] }} [options]  brief は骨子の合意の前の依頼（writtenBeforeBrief の intakes）。
 *   errors は失敗の行（渡すと、雛形の行が残った所を書き方の行に並べる）。書き方の行（code ごとの次に書く物の形）は、出どころの分からない文書が残る間は出さない。
 * @returns {string[]}
 */
export function requirementsNextSteps(codes, tier, { brief = [], unowned = null, errors = [] } = {}) {
  const set = new Set(codes);
  const has = list => list.some(code => set.has(code));
  const lines = [...beforeBriefNextSteps(brief, { written: set.has(BEFORE_BRIEF_CODE) })];
  const pending = unownedPending(unowned);
  const later = pending ? `${UNOWNED_LATER_NOTE}。` : '';
  const aiFill = pending ? [] : AI_FILL_CODES.filter(code => set.has(code));
  if (aiFill.length) {
    lines.push(`次の手（${aiFill.join('・')}）: ${withTier(AI_FILL_STEP, tier)}。`);
    lines.push(`${SCREEN_NOT_YET}。`);
  }
  if (set.has('views-differ')) lines.push(`次の手（views-differ）: 表示は正本から道具が作る物なので、requirements views --tier ${tier ?? '2|3'} --write で作り直す（表示を手で直さない）。${later}`);
  const imports = [...set].filter(code => code.startsWith('answer-import-'));
  if (imports.length) lines.push(`次の手（${imports.join('・')}）: 回答の記録の「画面からの取り込み」の節か取り込みの記録（取り込みの記録.json）の書き換えを git で戻す。`);
  const others = [...set].filter(code => !AI_FILL_CODES.includes(code) && code !== BEFORE_BRIEF_CODE && code !== 'views-differ' && !code.startsWith('answer-import-'));
  if (others.length) lines.push(`次の手（${others.join('・')}）: 表示/点検の結果.md の場所を読み、正本の行を直す。${later}`);
  if (!pending && !set.has(BEFORE_BRIEF_CODE) && !brief.length) lines.push(...writingFormLines(set, errors));
  return lines;
}
