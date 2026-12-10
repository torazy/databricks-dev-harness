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

// intake create（形 3）の後の順。
export const INTAKE_NEXT_STEP = `要件の正本の組の雛形の行を AI の案で埋める → requirements views --tier <段> --write → requirements check --tier <段> の AI が埋める物（${AI_FILL_CODES.join('・')}）を 0 件にする → 回答の画面を人に渡して止まる`;

const withTier = (text, tier) => (tier === 2 || tier === 3 ? text.replaceAll('2|3', String(tier)).replaceAll('<段>', String(tier)) : text);

/** intake create の出力の next（段を入れた文）。 */
export const intakeNextStep = tier => withTier(INTAKE_NEXT_STEP, Number(tier));

/**
 * 点検の失敗の code のまとまりごとの次の手（行の配列。requirements check の stderr と Stop hook の文が使う）。
 * AI が埋める物が残る時は、雛形を埋める手と「回答の画面はまだ渡さない」を先に書く。
 * @param {string[]} codes  失敗の code（重なってよい）
 * @param {2|3|null} tier
 * @returns {string[]}
 */
export function requirementsNextSteps(codes, tier) {
  const set = new Set(codes);
  const has = list => list.some(code => set.has(code));
  const lines = [];
  const aiFill = AI_FILL_CODES.filter(code => set.has(code));
  if (aiFill.length) {
    lines.push(`次の手（${aiFill.join('・')}）: ${withTier(AI_FILL_STEP, tier)}。`);
    lines.push(`${SCREEN_NOT_YET}。`);
  }
  if (set.has('views-differ')) lines.push(`次の手（views-differ）: 表示は正本から道具が作る物なので、requirements views --tier ${tier ?? '2|3'} --write で作り直す（表示を手で直さない）。`);
  const imports = [...set].filter(code => code.startsWith('answer-import-'));
  if (imports.length) lines.push(`次の手（${imports.join('・')}）: 回答の記録の「画面からの取り込み」の節か取り込みの記録（取り込みの記録.json）の書き換えを git で戻す。`);
  const others = [...set].filter(code => !AI_FILL_CODES.includes(code) && code !== 'views-differ' && !code.startsWith('answer-import-'));
  if (others.length) lines.push(`次の手（${others.join('・')}）: 表示/点検の結果.md の場所を読み、正本の行を直す。`);
  return lines;
}
