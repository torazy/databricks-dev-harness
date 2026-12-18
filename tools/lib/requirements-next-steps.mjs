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
 * @param {{ brief?: { id: string, title: string, next: string }[], unowned?: object|null }} [options]  brief は骨子の合意の前の依頼（writtenBeforeBrief の intakes）
 * @returns {string[]}
 */
export function requirementsNextSteps(codes, tier, { brief = [], unowned = null } = {}) {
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
  return lines;
}
