// 回答の記録と依頼の質問台帳の答えの文言（取り込み・点検・承認・intake が共有する定数）。ほかのモジュールを読まない
// （intake.mjs と requirements-checks.mjs の両方から読むので、循環の import を作らない）。requirements-checks.mjs が同じ物を export する。

/** 取り込みが「どれでもない（直して書く）」を選んで文を書かなかった答えに書く文（決まっていない答え。選んだ答えの側の全体の一致で見る）。 */
export const NO_TEXT_ANSWER = 'どれでもない（書いた文は無い）';
/** 「ほかの人に聞く」の答えの前置き（取り込みは `分からない（ほかの人に聞く: 誰）` と書く）。 */
export const ASK_PREFIX = 'ほかの人に聞く';
/** 「分からない」の答え（取り込みの「分からない」と「ほかの人に聞く」の選んだ答えの側）。 */
export const UNKNOWN_ANSWER = '分からない';
/** 取り込みが「ほかの人に聞く」に書く選んだ答えの側（補足は後ろに「。補足: …」で足す）。 */
export const askAnswer = who => `${UNKNOWN_ANSWER}（${ASK_PREFIX}: ${who}）`;
/** 決まっていない答えの語（選んだ答えの側に含めば決まっていない。intake の台帳の答えは、この語だけの答えを未定と数える）。 */
export const UNDECIDED_ANSWER_TERMS = Object.freeze(['未定', UNKNOWN_ANSWER, 'わからない', '未確認']);
